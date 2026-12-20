import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { installPiHost, pageProcessEvidence, type PiHostOptions } from "../packages/cognitive-harness/src/kernel/host_pi.ts";
import { runEvolutionSession } from "../packages/cognitive-harness/src/evolution_session.ts";
import { TrialController } from "../packages/cognitive-harness/src/kernel/trial_controller.ts";
import { FrontierPiAdapter } from "../integrations/frontier_engineering/pi_extension.ts";

function makeHost(overrides: Partial<PiHostOptions> & { root: string; workspaceRoot?: string }) {
  const tools = new Map<string, any>();
  const hooks = new Map<string, any>();
  const commands = new Map<string, any>();
  const pi: any = {
    registerTool: (tool: any) => tools.set(tool.name, tool),
    on: (name: string, fn: any) => hooks.set(name, fn),
    registerCommand: (name: string, command: any) => commands.set(name, command),
  };
  const { root, workspaceRoot, ...rest } = overrides;
  const options: PiHostOptions = {
    root,
    adapter: {
      domainId: "closed_loop_test",
      describe: () => ({
        taskPrompt: "optimize objective",
        nativeTools: [{ name: "submit_candidate" }],
        unitName: "unit",
        budgets: {},
        defaultEvolution: {
          mode: "on_events",
          onEvents: ["invalid", "no_progress", "duplicate"],
          minNoProgressStreak: 2,
          noProgressCooldown: 1,
          milestoneEveryN: 4,
          strategyEveryN: 4,
          maxRounds: 6,
        },
        wiredControlKeys: ["parentSelection", "phase", "verifyBeforeSubmit", "precheckTools", "allowConsult", "unitTurnBudget"],
      }),
      onInput: (raw: any) => [{
        unitId: Number(raw?.task?.iteration ?? raw?.iteration ?? 1),
        actor: "system" as const,
        kind: "input" as const,
        payload: { goalSummary: String(raw?.task?.prompt ?? ""), task: raw?.task ?? {} },
      }],
      onReceipt: (raw: any) => {
        const r = raw?.receipt ?? raw ?? {};
        return [{
          unitId: Number(r?.iteration ?? raw?.iteration ?? 1),
          actor: "system" as const,
          kind: "receipt" as const,
          provenance: "evaluator" as const,
          payload: { ...raw },
        }];
      },
      closeUnit: (raw: any) => {
        const r = raw?.receipt ?? raw ?? {};
        return {
          unitId: Number(r?.iteration ?? raw?.iteration ?? 1),
          valid: r?.valid === true,
          done: Boolean(r?.episode_complete),
          failures: r?.valid === false ? 1 : 0,
          noProgress: r?.improved !== true,
          provenance: "evaluator" as const,
          score: typeof r?.score === "number" ? r.score : null,
          summary: String(r?.summary ?? ""),
          domainFacts: {
            ...(typeof r?.parent_score === "number" ? { parentScore: r.parent_score } : {}),
          },
        };
      },
      workspaceContext: () => ({
        candidate_code: workspaceRoot ? (() => {
          try { return readFileSync(join(workspaceRoot, "candidate.py"), "utf8"); } catch { return ""; }
        })() : "",
      }),
    },
    reviewPrompt: "ADAPT",
    reviewPrompts: { engineering_l1_l3: "ENG", strategy_l4_l5: "STRAT" },
    dossierMode: "compact_dual_track",
    prime: [true, true, true, true],
    projectionEnabled: false,
    settlementEnabled: true,
    evolutionEnabled: true,
    advisoryTrials: false,
    successPredicate: () => true,
    trialWindow: 2,
    allowRetireAnyKind: true,
    submission: {
      name: "submit_candidate",
      detailsKey: "candidate",
      description: "submit",
      parameters: { type: "object", properties: { action: { type: "object" } } },
      prepareSubmission: (args: any) => {
        const code = workspaceRoot ? (() => {
          try { return readFileSync(join(workspaceRoot, "candidate.py"), "utf8"); } catch { return ""; }
        })() : "";
        return { ok: true as const, action: args?.action ?? { code }, preflightArgs: { code } };
      },
    },
    workspacePolicy: workspaceRoot ? { workspaceRoot, allowWrite: true } : undefined,
    ...rest,
  };
  installPiHost(pi, options);
  return { tools, hooks, commands };
}

function makeAdaptCtx(step: (call: number) => any) {
  let n = 0;
  return {
    model: { id: "mock-model", provider: "mock" },
    thinkingLevel: "off",
    modelRegistry: {
      streamSimple: () => ({
        result: async () => step(++n),
      }),
    },
  };
}

test("publish-time smoke rejects broken checker contracts and accepts normalized {ok: bool} checkers", async () => {
  const root = mkdtempSync(join(tmpdir(), "cl-checker-"));
  const ws = join(root, "ws");
  mkdirSync(ws, { recursive: true });
  writeFileSync(join(ws, "candidate.py"), "def run():\n    return 1\n");
  const { tools, commands } = makeHost({ root, workspaceRoot: ws });

  // Unit 1 invalid triggers ADAPT
  appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 1, type: "input", task: { prompt: "opt", iteration: 1 } }) + "\n");
  await commands.get("_cognitive_sync").handler("1");
  const sub1 = await tools.get("submit_candidate").execute("s1", { action: { answer: "v1" } });
  appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({
    sequence: 2, type: "receipt",
    receipt: { action_id: sub1.details.action_id, status: "rejected", valid: false, episode_complete: true, iteration: 1 },
  }) + "\n");
  await commands.get("_cognitive_sync").handler("2");
  const sync2 = JSON.parse(readFileSync(join(root, "sync-2.json"), "utf8"));
  assert.equal(sync2.adapt_due, true);

  const toolReplies: Array<{ text: string; isError?: boolean }> = [];
  let stepIdx = 0;
  await commands.get("_cognitive_adapt").handler("", makeAdaptCtx(() => {
    stepIdx++;
    if (stepIdx === 1) {
      // Missing ok/done/valid -> rejected at publish time
      return {
        role: "assistant", stopReason: "toolUse", usage: { input: 5, output: 5 },
        content: [{
          type: "toolCall", id: "bad_keys", name: "reflect_component",
          arguments: { op: "define", kind: "tool", name: "bad_checker", role: "checker", body: "def bad_checker(args):\n    return {'score': 42}\n" },
        }],
      };
    }
    if (stepIdx === 2) {
      // Runtime exception -> rejected at publish time
      return {
        role: "assistant", stopReason: "toolUse", usage: { input: 5, output: 5 },
        content: [{
          type: "toolCall", id: "bad_crash", name: "reflect_component",
          arguments: { op: "define", kind: "tool", name: "crash_checker", role: "checker", body: "def crash_checker(args):\n    return {'ok': 1 / 0}\n" },
        }],
      };
    }
    if (stepIdx === 3) {
      // Returning {'ok': True} is normalized cleanly for checker role
      return {
        role: "assistant", stopReason: "toolUse", usage: { input: 5, output: 5 },
        content: [{
          type: "toolCall", id: "ok_chk", name: "reflect_component",
          arguments: { op: "define", kind: "tool", name: "ok_checker", role: "checker", body: "def ok_checker(args):\n    return {'ok': True}\n" },
        }],
      };
    }
    return {
      role: "assistant", stopReason: "toolUse", usage: { input: 5, output: 5 },
      content: [{ type: "toolCall", id: "fin", name: "finish_evolution", arguments: { decision: "evolved", note: "published ok_checker" } }],
    };
  }));

  // Verify publish failures were recorded for the two broken checkers
  const stats = JSON.parse(readFileSync(join(root, "components", "stats.json"), "utf8"));
  assert.ok((stats["tool/bad_checker"]?.consecutive_publish_failures ?? 0) >= 1);
  assert.ok((stats["tool/crash_checker"]?.consecutive_publish_failures ?? 0) >= 1);
  assert.equal(stats["tool/ok_checker"]?.consecutive_publish_failures ?? 0, 0);

  // Unit 2 submission runs ok_checker cleanly without invalid checker result
  appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 3, type: "input", task: { prompt: "opt", iteration: 2 } }) + "\n");
  await commands.get("_cognitive_sync").handler("3");
  await tools.get("submit_candidate").execute("s2", { action: { answer: "v2" } });

  const roleChecks = readFileSync(join(root, "role-checks.jsonl"), "utf8").trim().split("\n").map(l => JSON.parse(l));
  assert.equal(roleChecks.at(-1)?.tool, "ok_checker");
  assert.equal(roleChecks.at(-1)?.status, "ok");
  assert.equal(roleChecks.at(-1)?.output?.done, true);

  const events = readFileSync(join(root, "events.jsonl"), "utf8").trim().split("\n").map(l => JSON.parse(l));
  assert.ok(events.some(ev => ev.kind === "receipt" && ev.provenance === "agent_precheck"
    && ev.payload?.component?.name === "ok_checker" && ev.payload?.intervention === true));
  void toolReplies;
});

test("preflight rejection counts as ok + action_producing, and direct tool use records action evidence on submit", async () => {
  const root = mkdtempSync(join(tmpdir(), "cl-action-"));
  const ws = join(root, "ws");
  mkdirSync(ws, { recursive: true });
  writeFileSync(join(ws, "candidate.py"), "BAD_TOKEN\n");
  const { tools, commands } = makeHost({ root, workspaceRoot: ws });

  // Unit 1 triggers ADAPT
  appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 1, type: "input", task: { prompt: "opt", iteration: 1 } }) + "\n");
  await commands.get("_cognitive_sync").handler("1");
  const sub1 = await tools.get("submit_candidate").execute("s1", { action: { answer: "v1" } });
  appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({
    sequence: 2, type: "receipt",
    receipt: { action_id: sub1.details.action_id, status: "rejected", valid: false, episode_complete: true, iteration: 1 },
  }) + "\n");
  await commands.get("_cognitive_sync").handler("2");
  const sync2 = JSON.parse(readFileSync(join(root, "sync-2.json"), "utf8"));
  assert.equal(sync2.adapt_due, true);

  let stepIdx = 0;
  await commands.get("_cognitive_adapt").handler("", makeAdaptCtx(() => {
    stepIdx++;
    if (stepIdx === 1) {
      return {
        role: "assistant", stopReason: "toolUse", usage: { input: 5, output: 5 },
        content: [{
          type: "toolCall", id: "pub_pf", name: "reflect_component",
          arguments: {
            op: "define", kind: "tool", name: "no_bad_token", role: "preflight",
            body: "def no_bad_token(args):\n    if 'BAD_TOKEN' in args.get('code', ''):\n        return {'ok': False, 'error': 'blocked BAD_TOKEN'}\n    return {'ok': True}\n",
          },
        }],
      };
    }
    if (stepIdx === 2) {
      return {
        role: "assistant", stopReason: "toolUse", usage: { input: 5, output: 5 },
        content: [{
          type: "toolCall", id: "pub_probe", name: "reflect_component",
          arguments: {
            op: "define", kind: "tool", name: "size_probe",
            body: "def size_probe(args):\n    return {'len': len(args.get('text', ''))}\n",
          },
        }],
      };
    }
    return {
      role: "assistant", stopReason: "toolUse", usage: { input: 5, output: 5 },
      content: [{ type: "toolCall", id: "fin", name: "finish_evolution", arguments: { decision: "evolved", note: "pf + probe" } }],
    };
  }));

  // Unit 2: call size_probe, hit preflight block on BAD_TOKEN, then fix and submit
  appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 3, type: "input", task: { prompt: "opt", iteration: 2 } }) + "\n");
  await commands.get("_cognitive_sync").handler("3");

  const probeRes = await tools.get("size_probe").execute("p1", { args: { text: "hello" } });
  assert.match(probeRes.content[0].text, /5/);

  const blocked = await tools.get("submit_candidate").execute("s2_bad", { action: { answer: "bad" } });
  assert.equal(blocked.isError, true);
  assert.match(blocked.content[0].text, /blocked BAD_TOKEN/);

  writeFileSync(join(ws, "candidate.py"), "GOOD_TOKEN\n");
  const accepted = await tools.get("submit_candidate").execute("s2_ok", { action: { answer: "good" } });
  assert.equal(accepted.isError, undefined);

  const stats = JSON.parse(readFileSync(join(root, "components", "stats.json"), "utf8"));
  assert.equal(stats["tool/size_probe"]?.total?.invocations, 1);
  assert.equal(stats["tool/size_probe"]?.total?.action_producing, 1);
  assert.equal(stats["tool/no_bad_token"]?.total?.failures, 0);
  assert.equal(stats["tool/no_bad_token"]?.total?.action_producing, 1);

  const events = readFileSync(join(root, "events.jsonl"), "utf8").trim().split("\n").map(l => JSON.parse(l));
  assert.ok(events.some(ev => ev.kind === "receipt" && ev.payload?.component?.name === "size_probe"
    && ev.payload?.action_evidence === true && ev.payload?.changed_action === true));
});

test("TrialController uses parent-relative baseline (no Winner's Curse) and rolls back crashing components", () => {
  // 1) Parent-relative gain promotes even when below all-time best (90.7)
  const promoted = new TrialController({ window: 2, advisoryOnly: false });
  promoted.activate({ kind: "orchestration", name: "branch_policy", version: 1, hash: "h1" }, 4, { baselineScore: 90.7 });
  const r1 = promoted.record({ unitId: 5, valid: true, failures: 0, score: 84.0, baselineScore: 80.0, authoritative: true, interventions: 1 });
  assert.equal(r1.verdict, undefined);
  const r2 = promoted.record({ unitId: 6, valid: true, failures: 0, score: 82.0, baselineScore: 80.0, authoritative: true, interventions: 1 });
  assert.equal(r2.verdict, "promoted");

  // 2) Two consecutive component failures roll back even when candidate submissions are valid
  const crashed = new TrialController({ window: 3, invalidStreak: 2, advisoryOnly: false });
  crashed.activate({ kind: "tool", name: "broken_guard", version: 1, hash: "h2" }, 1, { baselineScore: 50.0 });
  const c1 = crashed.record({ unitId: 2, valid: true, failures: 0, score: 55.0, componentFailures: 1, authoritative: true, interventions: 0 });
  assert.equal(c1.verdict, undefined);
  const c2 = crashed.record({ unitId: 3, valid: true, failures: 0, score: 56.0, componentFailures: 1, authoritative: true, interventions: 0 });
  assert.equal(c2.verdict, "rolled_back");
});

test("reflect_component exposes workflow-ts-v1 and @tool preflight smoke runs without kernel deadlock", async () => {
  const root = mkdtempSync(join(tmpdir(), "cl-wf-doc-"));
  const ws = join(root, "ws");
  mkdirSync(ws, { recursive: true });
  const { tools, hooks } = makeHost({
    root,
    workspaceRoot: ws,
    workspacePolicy: { workspaceRoot: ws, allowWrite: true, enablePythonTool: true },
  });
  try {
    const desc = String(tools.get("reflect_component").description ?? "");
    assert.match(desc, /workflow-ts-v1/);
    assert.match(desc, /solveStep\(ctx\)/);
    assert.match(desc, /afterSettle\(outcome,\s*ctx\)/);
    assert.match(desc, /ctx\.runTool/);
    assert.match(desc, /ctx\.step/);

    const py = tools.get("python");
    assert.ok(py, "python tool should be registered when enablePythonTool=true");
    const good = await py.execute("py1", {
      code: "@tool(role='preflight')\ndef cell_guard(args):\n    return {'ok': True}\n",
    });
    assert.equal(Boolean(good.isError), false, JSON.stringify(good));

    const bad = await py.execute("py2", {
      code: "@tool(role='preflight')\ndef bad_cell_guard(args):\n    return {'score': 1}\n",
    });
    assert.match(String(bad.content?.[0]?.text ?? ""), /failed publish contract smoke/);
  } finally {
    await hooks.get("session_shutdown")?.();
  }
});

test("auto-role tools auto-quarantine after 2 consecutive runtime/contract failures", async () => {
  const root = mkdtempSync(join(tmpdir(), "cl-quarantine-"));
  const ws = join(root, "ws");
  mkdirSync(ws, { recursive: true });
  writeFileSync(join(ws, "candidate.py"), "SAFE\n");
  const { tools, commands } = makeHost({ root, workspaceRoot: ws });

  // Unit 1 triggers ADAPT and publishes a preflight that passes smoke on SAFE, then crashes on BOOM
  appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 1, type: "input", task: { prompt: "opt", iteration: 1 } }) + "\n");
  await commands.get("_cognitive_sync").handler("1");
  const sub1 = await tools.get("submit_candidate").execute("s1", { action: { answer: "v1" } });
  appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({
    sequence: 2, type: "receipt",
    receipt: { action_id: sub1.details.action_id, status: "rejected", valid: false, episode_complete: true, iteration: 1 },
  }) + "\n");
  await commands.get("_cognitive_sync").handler("2");

  let stepIdx = 0;
  await commands.get("_cognitive_adapt").handler("", makeAdaptCtx(() => {
    stepIdx++;
    if (stepIdx === 1) {
      return {
        role: "assistant", stopReason: "toolUse", usage: { input: 5, output: 5 },
        content: [{
          type: "toolCall", id: "pub_pf", name: "reflect_component",
          arguments: {
            op: "define", kind: "tool", name: "flaky_guard", role: "preflight",
            body: "def flaky_guard(args):\n    if 'BOOM' in args.get('code', ''):\n        raise RuntimeError('guard exploded')\n    return {'ok': True}\n",
          },
        }],
      };
    }
    return {
      role: "assistant", stopReason: "toolUse", usage: { input: 5, output: 5 },
      content: [{ type: "toolCall", id: "fin", name: "finish_evolution", arguments: { decision: "evolved", note: "published flaky_guard" } }],
    };
  }));

  // Now switch candidate to BOOM: 2 consecutive crashes auto-quarantine flaky_guard, 3rd submit bypasses it
  appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 3, type: "input", task: { prompt: "opt", iteration: 2 } }) + "\n");
  await commands.get("_cognitive_sync").handler("3");
  writeFileSync(join(ws, "candidate.py"), "BOOM\n");

  const fail1 = await tools.get("submit_candidate").execute("b1", { action: { answer: "boom1" } });
  assert.equal(fail1.isError, true);
  assert.doesNotMatch(String(fail1.content?.[0]?.text ?? ""), /auto-quarantined/);

  const fail2 = await tools.get("submit_candidate").execute("b2", { action: { answer: "boom2" } });
  assert.equal(fail2.isError, true);
  assert.match(String(fail2.content?.[0]?.text ?? ""), /auto-quarantined after 2 consecutive failures/);

  const proc = readFileSync(join(root, "process-evidence.jsonl"), "utf8").trim().split("\n").map(l => JSON.parse(l));
  assert.ok(proc.some(ev => ev.type === "auto_quarantine" && ev.name === "flaky_guard" && ev.consecutive_failures === 2));

  const passed3 = await tools.get("submit_candidate").execute("b3", { action: { answer: "boom3" } });
  assert.equal(passed3.isError, undefined);
});

test("outer-driver applied_controls and phase emit control_consumption intervention receipts", async () => {
  const root = mkdtempSync(join(tmpdir(), "cl-ctrl-"));
  const ws = join(root, "ws");
  mkdirSync(ws, { recursive: true });
  const { tools, commands } = makeHost({ root, workspaceRoot: ws });

  // Unit 1 triggers ADAPT and publishes a declarative L5 orchestration control
  appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 1, type: "input", task: { prompt: "opt", iteration: 1 } }) + "\n");
  await commands.get("_cognitive_sync").handler("1");
  const sub1 = await tools.get("submit_candidate").execute("s1", { action: { answer: "v1" } });
  appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({
    sequence: 2, type: "receipt",
    receipt: { action_id: sub1.details.action_id, status: "rejected", valid: false, episode_complete: true, iteration: 1 },
  }) + "\n");
  await commands.get("_cognitive_sync").handler("2");

  let stepIdx = 0;
  await commands.get("_cognitive_adapt").handler("", makeAdaptCtx(() => {
    stepIdx++;
    if (stepIdx === 1) {
      return {
        role: "assistant", stopReason: "toolUse", usage: { input: 5, output: 5 },
        content: [{
          type: "toolCall", id: "pub_orch", name: "reflect_component",
          arguments: {
            op: "define", kind: "orchestration", name: "l5_div",
            body: JSON.stringify({ policy: { controls: { parentSelection: "diverse", phase: "REFRAME" } } }),
          },
        }],
      };
    }
    return {
      role: "assistant", stopReason: "toolUse", usage: { input: 5, output: 5 },
      content: [{ type: "toolCall", id: "fin", name: "finish_evolution", arguments: { decision: "evolved", note: "published l5_div" } }],
    };
  }));

  // Unit 2 input reports parentSelection applied by outer driver
  appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({
    sequence: 3, type: "input",
    task: { prompt: "opt", iteration: 2, facts: { applied_controls: { parentSelection: "diverse" } } },
  }) + "\n");
  await commands.get("_cognitive_sync").handler("3");
  const sub2 = await tools.get("submit_candidate").execute("s2", { action: { answer: "v2" } });
  appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({
    sequence: 4, type: "receipt",
    receipt: { action_id: sub2.details.action_id, status: "executed", valid: true, score: 85.0, episode_complete: true, iteration: 2 },
  }) + "\n");
  await commands.get("_cognitive_sync").handler("4");

  const events = readFileSync(join(root, "events.jsonl"), "utf8").trim().split("\n").map(l => JSON.parse(l));
  assert.ok(events.some(ev => ev.kind === "receipt" && ev.payload?.control_consumption === true
    && ev.payload?.control === "phase" && ev.payload?.effective_value === "REFRAME" && ev.payload?.intervention === true));
  assert.ok(events.some(ev => ev.kind === "receipt" && ev.payload?.control_consumption === true
    && ev.payload?.control === "parentSelection" && ev.payload?.effective_value === "diverse" && ev.payload?.intervention === true));
  const trialEv = events.find(ev => ev.kind === "trial" && ev.payload?.name === "l5_div");
  assert.ok((trialEv?.payload?.interventions ?? 0) > 0, `expected interventions > 0, got ${JSON.stringify(trialEv?.payload)}`);
  const stats = JSON.parse(readFileSync(join(root, "components", "stats.json"), "utf8"));
  assert.ok((stats["orchestration/l5_div"]?.total?.action_producing ?? 0) >= 1,
    `expected orchestration/l5_div action_producing >= 1, got ${JSON.stringify(stats["orchestration/l5_div"])}`);
});

test("dangling precheckTools reference is rejected at publish time and accepted once tool exists", async () => {
  const root = mkdtempSync(join(tmpdir(), "cl-precheck-ref-"));
  const ws = join(root, "ws");
  mkdirSync(ws, { recursive: true });
  writeFileSync(join(ws, "candidate.py"), "x = 1\n");
  const { tools } = makeHost({ root, workspaceRoot: ws });
  const reflect = tools.get("reflect_component");

  const rejected = await reflect.execute("r1", {
    op: "define", kind: "orchestration", name: "bad_ref_orch",
    body: JSON.stringify({ policy: { controls: { precheckTools: ["missing_gate"] } } }),
  });
  assert.equal(rejected.isError, true);
  assert.match(String(rejected.content?.[0]?.text ?? ""), /unknown or inactive precheckTools.*missing_gate/i);

  const pubTool = await reflect.execute("r2", {
    op: "define", kind: "tool", name: "missing_gate", role: "preflight",
    body: "def missing_gate(args):\n    return {'ok': True}\n",
  });
  assert.equal(Boolean(pubTool.isError), false, JSON.stringify(pubTool));

  const accepted = await reflect.execute("r3", {
    op: "define", kind: "orchestration", name: "bad_ref_orch",
    body: JSON.stringify({ policy: { controls: { precheckTools: ["missing_gate"] } } }),
  });
  assert.equal(Boolean(accepted.isError), false, JSON.stringify(accepted));
});

test("sensor returning ok=false is rejected at publish smoke with input-contract hint", async () => {
  const root = mkdtempSync(join(tmpdir(), "cl-sensor-ok-false-"));
  const ws = join(root, "ws");
  mkdirSync(ws, { recursive: true });
  const { tools } = makeHost({ root, workspaceRoot: ws });
  const reflect = tools.get("reflect_component");

  const rejected = await reflect.execute("s1", {
    op: "define", kind: "tool", name: "bad_sensor", role: "sensor",
    body: "def bad_sensor(args):\n    return {'ok': False, 'error': \"pass bench stdout as args['code']\"}\n",
  });
  assert.equal(rejected.isError, true);
  const text = String(rejected.content?.[0]?.text ?? "");
  assert.match(text, /sensor returned ok=false/i);
  assert.match(text, /'task', 'receipt', 'sequence'/i);

  const ok = await reflect.execute("s2", {
    op: "define", kind: "tool", name: "good_sensor", role: "sensor",
    body: "def good_sensor(args):\n    return {'seen': args.get('sequence', 0)}\n",
  });
  assert.equal(Boolean(ok.isError), false, JSON.stringify(ok));
});

test("python tool signature mismatch fails before smoke and stray print stdout is isolated", async () => {
  const root = mkdtempSync(join(tmpdir(), "cl-py-stdout-"));
  const ws = join(root, "ws");
  mkdirSync(ws, { recursive: true });
  const { tools } = makeHost({ root, workspaceRoot: ws });
  const reflect = tools.get("reflect_component");

  const wrongName = await reflect.execute("p1", {
    op: "define", kind: "tool", name: "right_name", role: "preflight",
    body: "def wrong_name(args):\n    return {'ok': True}\n",
  });
  assert.equal(wrongName.isError, true);
  const msg = String(wrongName.content?.[0]?.text ?? "");
  assert.match(msg, /invalid Python tool/i);
  assert.doesNotMatch(msg, /KeyError/i);

  const noisy = await reflect.execute("p2", {
    op: "define", kind: "tool", name: "noisy_gate", role: "preflight",
    body: "def noisy_gate(args):\n    print('noisy stdout line')\n    return {'ok': True}\n",
  });
  assert.equal(Boolean(noisy.isError), false, JSON.stringify(noisy));
});

test("runEvolutionSession removes read-only inspection tools on the final round", async () => {
  const seenToolNames: string[][] = [];
  let calls = 0;
  const result = await runEvolutionSession({
    systemPrompt: "ADAPT",
    dossier: "review",
    model: { id: "mock", provider: "mock" },
    modelRegistry: {
      streamSimple: (_model: any, req: any) => {
        seenToolNames.push(req.tools.map((t: any) => t.name));
        calls++;
        return {
          result: async () => calls === 1
            ? {
                role: "assistant", stopReason: "toolUse", usage: { input: 1, output: 1 },
                content: [{ type: "toolCall", id: "r1", name: "read_process_evidence", arguments: {} }],
              }
            : {
                role: "assistant", stopReason: "toolUse", usage: { input: 1, output: 1 },
                content: [{ type: "toolCall", id: "f1", name: "finish_evolution", arguments: { decision: "no_change", note: "done" } }],
              },
        };
      },
    },
    tools: [
      { name: "read_process_evidence", description: "read", parameters: {}, execute: async () => ({ content: [{ type: "text", text: "ok" }] }) },
      { name: "read_workspace_file", description: "read", parameters: {}, execute: async () => ({ content: [{ type: "text", text: "ok" }] }) },
      { name: "reflect_component", description: "reflect", parameters: {}, execute: async () => ({ content: [{ type: "text", text: "ok" }] }) },
    ],
    maxRounds: 2,
    record: () => {},
  });
  assert.equal(result.decision, "no_change");
  assert.equal(result.termination_reason, "explicit_finish");
  assert.equal(seenToolNames.length, 2);
  assert.ok(seenToolNames[0].includes("read_process_evidence"));
  assert.ok(!seenToolNames[1].includes("read_process_evidence"));
  assert.ok(!seenToolNames[1].includes("read_workspace_file"));
  assert.ok(seenToolNames[1].includes("reflect_component"));
  assert.ok(seenToolNames[1].includes("finish_evolution"));
});

test("kernel_runtime trial activation uses historical best evaluator score rather than lower valid rejected score", async () => {
  const root = mkdtempSync(join(tmpdir(), "cl-best-baseline-"));
  const ws = join(root, "ws");
  mkdirSync(ws, { recursive: true });
  const { tools, commands } = makeHost({ root, workspaceRoot: ws });

  // Unit 1: best score 97.7676
  appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 1, type: "input", task: { prompt: "opt", iteration: 1 } }) + "\n");
  await commands.get("_cognitive_sync").handler("1");
  const sub1 = await tools.get("submit_candidate").execute("s1", { action: { answer: "v1" } });
  appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({
    sequence: 2, type: "receipt",
    receipt: { action_id: sub1.details.action_id, status: "executed", valid: true, improved: true, score: 97.7676, episode_complete: true, iteration: 1 },
  }) + "\n");
  await commands.get("_cognitive_sync").handler("2");

  // Unit 2: valid but lower rejected score 96.2716
  appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 3, type: "input", task: { prompt: "opt", iteration: 2 } }) + "\n");
  await commands.get("_cognitive_sync").handler("3");
  const sub2 = await tools.get("submit_candidate").execute("s2", { action: { answer: "v2" } });
  appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({
    sequence: 4, type: "receipt",
    receipt: { action_id: sub2.details.action_id, status: "executed", valid: true, improved: false, score: 96.2716, episode_complete: true, iteration: 2 },
  }) + "\n");
  await commands.get("_cognitive_sync").handler("4");

  // Unit 3: second non-improving valid score triggers ADAPT via minNoProgressStreak=2
  appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 5, type: "input", task: { prompt: "opt", iteration: 3 } }) + "\n");
  await commands.get("_cognitive_sync").handler("5");
  const sub3 = await tools.get("submit_candidate").execute("s3", { action: { answer: "v3" } });
  appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({
    sequence: 6, type: "receipt",
    receipt: { action_id: sub3.details.action_id, status: "executed", valid: true, improved: false, score: 96.2716, episode_complete: true, iteration: 3 },
  }) + "\n");
  await commands.get("_cognitive_sync").handler("6");

  // Publish an orchestration component during ADAPT; trial baseline must be 97.7676 (not 96.2716)
  let stepIdx = 0;
  await commands.get("_cognitive_adapt").handler("", makeAdaptCtx(() => {
    stepIdx++;
    if (stepIdx === 1) {
      return {
        role: "assistant", stopReason: "toolUse", usage: { input: 5, output: 5 },
        content: [{
          type: "toolCall", id: "pub_orch", name: "reflect_component",
          arguments: {
            op: "define", kind: "orchestration", name: "l5_best_base",
            body: JSON.stringify({ policy: { controls: { phase: "EXPLOIT" } } }),
          },
        }],
      };
    }
    return {
      role: "assistant", stopReason: "toolUse", usage: { input: 5, output: 5 },
      content: [{ type: "toolCall", id: "fin", name: "finish_evolution", arguments: { decision: "evolved", note: "published" } }],
    };
  }));

  const trialState = JSON.parse(readFileSync(join(root, "trial-state.json"), "utf8"));
  const trial = (trialState.trials ?? []).find((t: any) => t.name === "l5_best_base");
  assert.ok(trial, `expected trial for l5_best_base, got ${JSON.stringify(trialState)}`);
  assert.equal(trial.baselineScore, 97.7676);
});

test("runEvolutionSession closes read-only tools including python_inspect on penultimate round and forces finish_evolution on final round after mutation", async () => {
  const seenToolNames: string[][] = [];
  let calls = 0;
  const result = await runEvolutionSession({
    systemPrompt: "ADAPT",
    dossier: "review",
    model: { id: "mock", provider: "mock" },
    modelRegistry: {
      streamSimple: (_model: any, req: any) => {
        seenToolNames.push(req.tools.map((t: any) => t.name));
        calls++;
        return {
          result: async () => {
            if (calls === 1 || calls === 2) {
              return {
                role: "assistant", stopReason: "toolUse", usage: { input: 1, output: 1 },
                content: [{ type: "toolCall", id: `r${calls}`, name: "python_inspect", arguments: {} }],
              };
            }
            if (calls === 3) {
              return {
                role: "assistant", stopReason: "toolUse", usage: { input: 1, output: 1 },
                content: [{ type: "toolCall", id: "m1", name: "reflect_component", arguments: {} }],
              };
            }
            return {
              role: "assistant", stopReason: "toolUse", usage: { input: 1, output: 1 },
              content: [{ type: "toolCall", id: "f1", name: "finish_evolution", arguments: { decision: "evolved", note: "closed cleanly" } }],
            };
          },
        };
      },
    },
    tools: [
      { name: "read_process_evidence", description: "read", parameters: {}, execute: async () => ({ content: [{ type: "text", text: "ok" }] }) },
      { name: "python_inspect", description: "inspect", parameters: {}, execute: async () => ({ content: [{ type: "text", text: "ok" }] }) },
      { name: "reflect_component", description: "reflect", parameters: {}, execute: async () => ({ content: [{ type: "text", text: "published" }], mutated: true }) },
    ],
    maxRounds: 4,
    record: () => {},
  });
  assert.equal(result.decision, "evolved");
  assert.equal(result.termination_reason, "explicit_finish");
  assert.equal(seenToolNames.length, 4);
  assert.ok(seenToolNames[1].includes("python_inspect"));
  assert.ok(!seenToolNames[2].includes("python_inspect"));
  assert.ok(!seenToolNames[2].includes("read_process_evidence"));
  assert.ok(seenToolNames[2].includes("reflect_component"));
  assert.deepEqual(seenToolNames[3], ["finish_evolution"]);
});

test("declarative orchestration precheckTools executes probation preflight tool and blocks submission", async () => {
  const root = mkdtempSync(join(tmpdir(), "cl-decl-precheck-"));
  const ws = join(root, "ws");
  mkdirSync(ws, { recursive: true });
  writeFileSync(join(ws, "candidate.py"), "x = 1\n");
  const { tools } = makeHost({ root, workspaceRoot: ws });
  const reflect = tools.get("reflect_component");

  const pubGate = await reflect.execute("g1", {
    op: "define", kind: "tool", name: "block_gate", role: "preflight",
    body: "def block_gate(args):\n    return {'ok': False, 'reason': 'blocked_by_declared_precheck'}\n",
  });
  assert.equal(Boolean(pubGate.isError), false, JSON.stringify(pubGate));

  const pubOrch = await reflect.execute("o1", {
    op: "define", kind: "orchestration", name: "decl_gate_orch",
    body: JSON.stringify({ policy: { controls: { precheckTools: ["block_gate"] } } }),
  });
  assert.equal(Boolean(pubOrch.isError), false, JSON.stringify(pubOrch));

  const sub = await tools.get("submit_candidate").execute("s1", { action: { answer: "v1" } });
  assert.equal(sub.isError, true, JSON.stringify(sub));
  assert.match(String(sub.content?.[0]?.text ?? ""), /blocked_by_declared_precheck/i);
});

test("explore-track trial does not prematurely roll back on valid score dips below global best, while invalidStreak still rolls back", () => {
  const store = undefined;
  const explore = new TrialController({ window: 2, invalidStreak: 2, store });
  explore.activate({ kind: "orchestration", name: "exp_orch", version: 1, hash: "h1" }, 1, { baselineScore: 97.77, mode: "explore" });
  explore.record({ unitId: 1, valid: true, failures: 0, score: 91.0, interventions: 1 });
  const settled = explore.record({ unitId: 2, valid: true, failures: 0, score: 93.5, interventions: 1 });
  assert.equal(settled.verdict, "inconclusive");

  const inv = new TrialController({ window: 3, invalidStreak: 2, store });
  inv.activate({ kind: "orchestration", name: "exp_orch2", version: 1, hash: "h2" }, 1, { baselineScore: 97.77, mode: "explore" });
  inv.record({ unitId: 1, valid: false, failures: 1, interventions: 1 });
  const invSettled = inv.record({ unitId: 2, valid: false, failures: 1, interventions: 1 });
  assert.equal(invSettled.verdict, "rolled_back");
});

test("Pi consult silently receives objective task state without changing caller arguments", async () => {
  const root = mkdtempSync(join(tmpdir(), "cl-consult-brief-"));
  const ws = join(root, "ws");
  mkdirSync(ws, { recursive: true });
  const { tools } = makeHost({
    root,
    workspaceRoot: ws,
    consultPolicy: { allowTransient: true, maxPerUnit: 4, enableReadonlyVerify: true, maxVerifyRounds: 2 },
    adapter: {
      domainId: "closed_loop_test",
      describe: () => ({
        taskPrompt: "optimize runtime objective under 600s cap",
        nativeTools: [{ name: "submit_candidate" }],
        unitName: "unit",
        budgets: {},
        defaultEvolution: { mode: "on_events", onEvents: ["invalid", "no_progress"], minNoProgressStreak: 2, maxRounds: 6 },
      }),
      onInput: (raw: any) => [{ unitId: Number(raw?.iteration ?? 1), actor: "system" as const, kind: "input" as const, payload: { task: raw } }],
      onReceipt: () => [],
      closeUnit: () => ({ unitId: 1, valid: true, done: true, failures: 0, provenance: "evaluator" as const, summary: "ok" }),
      reviewBrief: () => ({
        budget_facts: { iteration: 4, remaining_units: 6, remaining_wall_s: 1200, eval_timeout_s: 600 },
        search_topology: { pareto_anchors: [{ label: "it2(sha=1111aaaa, score=96.5, eval=40s, n=2, maxΔ=+1.20)" }] },
        trajectory_ledger: ["it1 | root | aaaa1111 | valid | 80.5 | 12s", "it2 | it1 | 1111aaaa | valid | 96.5 (+16) | 40s"],
      }),
    },
  });

  const capturedRequests: any[] = [];
  const ctx = {
    model: { id: "mock", provider: "mock" },
    thinkingLevel: "off",
    modelRegistry: {
      streamSimple: (_model: any, req: any) => {
        capturedRequests.push(req);
        return {
          result: async () => ({
            role: "assistant", stopReason: "stop", usage: { input: 1, output: 1 },
            content: [{ type: "text", text: "independent finding" }],
          }),
        };
      },
    },
  };

  await tools.get("consult").execute("c1", { question: "why plateau?" }, undefined, undefined, ctx);
  await tools.get("consult").execute("c2", { question: "verify bottleneck", readonly_verify: true }, undefined, undefined, ctx);
  assert.equal(capturedRequests.length, 2);

  const plainText = String(capturedRequests[0].messages[0].content[0].text ?? "");
  assert.match(plainText, /optimize runtime objective under 600s cap/);
  assert.match(plainText, /eval_timeout_s=600/);
  assert.match(plainText, /it2\(sha=1111aaaa/);
  assert.match(plainText, /recent_trajectory:/);

  const verifyDossier = JSON.parse(String(capturedRequests[1].messages[0].content[0].text ?? "{}"));
  assert.equal(verifyDossier.question, "verify bottleneck");
  assert.match(String(verifyDossier.context ?? ""), /eval_timeout_s=600/);
  assert.match(String(verifyDossier.context ?? ""), /it2 \| it1 \| 1111aaaa/);
});

test("FrontierPiAdapter appends compact branch stats to pareto_anchors labels and classifies explore trialMode", () => {
  const root = mkdtempSync(join(tmpdir(), "cl-frontier-adapter-"));
  const statePath = join(root, "state.json");
  writeFileSync(statePath, JSON.stringify({
    iteration: 4,
    iterations: 10,
    remaining_units: 6,
    eval_timeout_s: 600,
    trajectory_rows: [
      { iter: 1, parent: "root", sha8: "aaaa1111", valid: true, score: 80.5, eval_s: 12 },
      { iter: 2, parent: "aaaa1111", sha8: "bbbb2222", valid: true, score: 96.5, eval_s: 40 },
      { iter: 3, parent: "bbbb2222", sha8: "cccc3333", valid: true, score: 97.7, eval_s: 146 },
      { iter: 4, parent: "bbbb2222", sha8: "dddd4444", valid: true, score: 96.2, eval_s: 180 },
    ],
    pareto_anchors: [
      { iter: 3, sha: "cccc3333", score: 97.7, eval_s: 146, code_kb: 12.0, label: "best_score" },
      { iter: 2, sha: "bbbb2222", score: 96.5, eval_s: 40, code_kb: 10.0, label: "fast_high_score" },
    ],
  }));
  const adapter = new FrontierPiAdapter({
    root, output_dir: root, workspace_root: root, target_name: "init.py",
    task_prompt: "opt", state_file: statePath,
  } as any);
  const brief = adapter.reviewBrief("strategy_l4_l5");
  const anchors = (brief.search_topology as any).pareto_anchors as Array<{ label: string }>;
  assert.equal(anchors.length, 2);
  assert.match(anchors[1].label, /n=2, maxΔ=\+1\.20/);
  assert.doesNotMatch(anchors[0].label, /n=/);
  assert.equal(adapter.trialMode({ kind: "orchestration", name: "o1", body: JSON.stringify({ policy: { controls: { parentSelection: "diverse" } } }) }), "explore");
  assert.equal(adapter.trialMode({ kind: "orchestration", name: "o2", body: JSON.stringify({ policy: { controls: { phase: "REFRAME" } } }) }), "explore");
  assert.equal(adapter.trialMode({ kind: "orchestration", name: "o3", body: JSON.stringify({ policy: { controls: { parentSelection: "best", phase: "EXPLOIT" } } }) }), undefined);
});

test("list_workspace_files reports accurate truncated flag and pageProcessEvidence warns on incomplete fragments", async () => {
  const root = mkdtempSync(join(tmpdir(), "cl-trunc-flags-"));
  const ws = join(root, "ws");
  mkdirSync(ws, { recursive: true });
  writeFileSync(join(ws, "a.py"), "1\n");
  writeFileSync(join(ws, "b.py"), "2\n");
  writeFileSync(join(ws, "c.py"), "3\n");
  const { tools, commands } = makeHost({ root, workspaceRoot: ws });
  appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 1, type: "input", task: { prompt: "opt", iteration: 1 } }) + "\n");
  await commands.get("_cognitive_sync").handler("1");
  const sub1 = await tools.get("submit_candidate").execute("s1", { action: { answer: "v1" } });
  const sub = { action_id: sub1.details.action_id, status: "rejected", valid: false, episode_complete: true, iteration: 1 };
  appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 2, type: "receipt", receipt: sub }) + "\n");
  await commands.get("_cognitive_sync").handler("2");

  const listReplies: any[] = [];
  let round = 0;
  await commands.get("_cognitive_adapt").handler("", {
    model: { id: "mock-model", provider: "mock" },
    thinkingLevel: "off",
    modelRegistry: {
      streamSimple: (_model: any, req: any) => ({
        result: async () => {
          round++;
          if (round === 1) {
            return {
              role: "assistant", stopReason: "toolUse", usage: { input: 1, output: 1 },
              content: [
                { type: "toolCall", id: "l1", name: "list_workspace_files", arguments: { max_entries: 2 } },
                { type: "toolCall", id: "l2", name: "list_workspace_files", arguments: { max_entries: 5 } },
              ],
            };
          }
          for (const msg of req.messages ?? []) {
            if (msg?.role === "toolResult" && msg.toolName === "list_workspace_files") {
              listReplies.push(JSON.parse(String(msg.content?.[0]?.text ?? "{}")));
            }
          }
          return {
            role: "assistant", stopReason: "toolUse", usage: { input: 1, output: 1 },
            content: [{ type: "toolCall", id: "fin", name: "finish_evolution", arguments: { decision: "no_change", note: "checked" } }],
          };
        },
      }),
    },
  });
  assert.equal(listReplies.length, 2);
  assert.equal(listReplies[0].files.length, 2);
  assert.equal(listReplies[0].truncated, true);
  assert.equal(listReplies[1].truncated, false);

  const big = { type: "tool", payload: "z".repeat(6000) };
  const page = pageProcessEvidence([big], { offset: 0, limit: 10, raw: true }, x => x);
  assert.ok(JSON.stringify(page).length <= 6000);
  assert.equal(page.records[0].truncated, true);
  assert.match(String(page.records[0].warning ?? ""), /INCOMPLETE_FRAGMENT/);
});

test("runEvolutionSession caps read-only rounds at 4 when maxRounds is 8", async () => {
  const seenToolNames: string[][] = [];
  let calls = 0;
  const result = await runEvolutionSession({
    systemPrompt: "ADAPT",
    dossier: "review",
    model: { id: "mock", provider: "mock" },
    modelRegistry: {
      streamSimple: (_model: any, req: any) => {
        seenToolNames.push(req.tools.map((t: any) => t.name));
        calls++;
        return {
          result: async () => calls <= 4
            ? {
                role: "assistant", stopReason: "toolUse", usage: { input: 1, output: 1 },
                content: [{ type: "toolCall", id: `r${calls}`, name: "read_process_evidence", arguments: {} }],
              }
            : {
                role: "assistant", stopReason: "toolUse", usage: { input: 1, output: 1 },
                content: [{ type: "toolCall", id: "f1", name: "finish_evolution", arguments: { decision: "no_change", note: "done" } }],
              },
        };
      },
    },
    tools: [
      { name: "read_process_evidence", description: "read", parameters: {}, execute: async () => ({ content: [{ type: "text", text: "ok" }] }) },
      { name: "python_inspect", description: "inspect", parameters: {}, execute: async () => ({ content: [{ type: "text", text: "ok" }] }) },
      { name: "reflect_component", description: "reflect", parameters: {}, execute: async () => ({ content: [{ type: "text", text: "ok" }] }) },
    ],
    maxRounds: 8,
    record: () => {},
  });
  assert.equal(result.decision, "no_change");
  assert.equal(seenToolNames.length, 5);
  assert.ok(seenToolNames[3].includes("read_process_evidence"));
  assert.ok(!seenToolNames[4].includes("read_process_evidence"));
  assert.ok(!seenToolNames[4].includes("python_inspect"));
  assert.ok(seenToolNames[4].includes("reflect_component"));
});

test("buildConsultBrief preserves hard runtime facts, newest trajectory, refuted facts, and explicit truncation markers", async () => {
  const root = mkdtempSync(join(tmpdir(), "cl-consult-nodrop-"));
  const ws = join(root, "ws");
  mkdirSync(ws, { recursive: true });
  writeFileSync(join(root, "facts.json"), JSON.stringify([
    { scope: "run", kind: "refuted", key: "r1", text: "refuted: thread pool regressed latency and score", step: 3 },
  ]));
  const longGoal = "optimize scheduling objective under strict limits ".repeat(15).trim();
  const longLedger = [1, 2, 3, 4, 5, 6].map(i => (
    `it${i} | parent${i - 1} | sha0000${i} | valid | ${80 + i}.5 (+1.0) | ${20 * i}s | ` + "detail ".repeat(35)
  ));
  const { tools } = makeHost({
    root,
    workspaceRoot: ws,
    consultPolicy: { allowTransient: true, maxPerUnit: 4, enableReadonlyVerify: true, maxVerifyRounds: 2 },
    adapter: {
      domainId: "closed_loop_test",
      describe: () => ({
        taskPrompt: longGoal,
        nativeTools: [{ name: "submit_candidate" }],
        unitName: "unit",
        budgets: {},
        defaultEvolution: { mode: "on_events", onEvents: ["invalid", "no_progress"], minNoProgressStreak: 2, maxRounds: 6 },
      }),
      onInput: (raw: any) => [{ unitId: Number(raw?.iteration ?? 1), actor: "system" as const, kind: "input" as const, payload: { task: raw } }],
      onReceipt: () => [],
      closeUnit: () => ({ unitId: 1, valid: true, done: true, failures: 0, provenance: "evaluator" as const, summary: "ok" }),
      reviewBrief: () => ({
        budget_facts: { iteration: 6, remaining_units: 14, remaining_wall_s: 2400, eval_timeout_s: 600, candidate_timeout_s: 240 },
        search_topology: { pareto_anchors: [{ label: "it6(sha=sha00006, score=86.5, eval=120s, n=1)" }] },
        trajectory_ledger: longLedger,
      }),
    },
  });

  const capturedRequests: any[] = [];
  const ctx = {
    model: { id: "mock", provider: "mock" },
    thinkingLevel: "off",
    modelRegistry: {
      streamSimple: (_model: any, req: any) => {
        capturedRequests.push(req);
        return {
          result: async () => ({
            role: "assistant", stopReason: "stop", usage: { input: 1, output: 1 },
            content: [{ type: "text", text: "ok" }],
          }),
        };
      },
    },
  };

  await tools.get("consult").execute("c1", { question: "what next?" }, undefined, undefined, ctx);
  const text = String(capturedRequests[0].messages[0].content[0].text ?? "");
  assert.match(text, /goal: .*…\[truncated \d+c\]/);
  assert.match(text, /eval_timeout_s=600/);
  assert.match(text, /candidate_timeout_s=240/);
  assert.match(text, /recent_trajectory: \(\+\d+ earlier rows omitted\)/);
  assert.match(text, /it6 \| parent5 \| sha00006/);
  assert.match(text, /refuted: refuted: thread pool regressed latency and score/);
});
