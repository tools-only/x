import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { LayeredComponents } from "../packages/cognitive-harness/src/arc_layered_components.ts";
import { installPiHost, runNativePythonSubprocess, type PiHostOptions } from "../packages/cognitive-harness/src/kernel/host_pi.ts";

// Independent, end-to-end substrate graduation suite.
// Exercises same-process multi-unit execution, cross-process components/task-state carry-over
// (matching host_pi.ts:458 which forbids resuming an existing public-events.jsonl run),
// detector once-per-unit counting & pre-prune afterSettle capture, TASK-owned tried_history &
// tail-preserving rendering, isolated child reachability, preflight blocking, and explicit todo
// gates for the remaining unlanded freeze criteria.

async function withCleanEnv(run: () => Promise<void>) {
  const saved = { ...process.env };
  for (const key of Object.keys(process.env)) {
    if (/^(HARNESS_|FRONTIER_)/i.test(key) || key.toUpperCase() === "PYTHONPATH") delete process.env[key];
  }
  try {
    await run();
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  }
}

function makeGraduationHost(root: string, workspaceRoot: string) {
  const tools = new Map<string, any>();
  const hooks = new Map<string, any>();
  const commands = new Map<string, any>();
  const pi: any = {
    registerTool: (tool: any) => tools.set(tool.name, tool),
    on: (name: string, fn: any) => hooks.set(name, fn),
    registerCommand: (name: string, command: any) => commands.set(name, command),
  };
  const exportToolsDir = join(workspaceRoot, ".harness_tools");
  const statusOf = (raw: any) => (raw.receipt ?? raw).status;
  const options: PiHostOptions = {
    root,
    adapter: {
      domainId: "substrate_graduation",
      describe: () => ({
        taskPrompt: "optimize solver",
        nativeTools: [{ name: "submit_candidate" }],
        unitName: "unit",
        budgets: {},
        defaultEvolution: { mode: "on_events", onEvents: ["invalid"], maxRounds: 6 },
        wiredControlKeys: ["parentSelection", "unitTurnBudget", "phase"],
      }),
      onInput: (raw: any) => [{ unitId: (raw?.task ?? raw)?.iteration ?? 1, actor: "system", kind: "input", payload: { goalSummary: "optimize", ...raw } }],
      onReceipt: (raw: any) => [{
        unitId: (raw?.receipt ?? raw)?.iteration ?? 1,
        actor: "system",
        kind: "receipt",
        payload: { ...(raw.receipt ?? raw), valid: statusOf(raw) === "executed" },
      }],
      closeUnit: (raw: any) => ({
        unitId: (raw?.receipt ?? raw)?.iteration ?? 1,
        valid: statusOf(raw) === "executed",
        done: false,
        failures: statusOf(raw) === "executed" ? 0 : 1,
        provenance: "evaluator",
        summary: "settled",
      }),
    },
    reviewPrompt: "ADAPT review",
    prime: [true, true, true, true],
    evolutionEnabled: true,
    advisoryTrials: true,
    scopeTransitionMode: "same_scope_local_only",
    dossierMode: "compact_dual_track",
    submission: { name: "submit_candidate", detailsKey: "candidate" },
    queryMarker: "## Current task query",
    consultPolicy: { allowTransient: true, enableIsolatedWorkdir: true, maxPerUnit: 4 },
    workspacePolicy: {
      workspaceRoot,
      exportToolsDir,
      enableWorkTool: false,
      enablePythonTool: false,
    },
  };
  installPiHost(pi, options);
  return { root, workspaceRoot, exportToolsDir, tools, hooks, commands };
}

type GraduationHost = ReturnType<typeof makeGraduationHost>;

// Pi hands every command handler a session context (RegisteredCommand.handler: (args, ctx)); the
// second argument here is that context, which is how a sync that runs before any agent turn still
// has a model to dispatch an inner turn with.
async function syncEvent(host: GraduationHost, event: Record<string, unknown> & { sequence: number }, commandCtx?: unknown) {
  appendFileSync(join(host.root, "public-events.jsonl"), JSON.stringify(event) + "\n");
  await host.commands.get("_cognitive_sync").handler(String(event.sequence), commandCtx);
}

async function runUnit(
  host: GraduationHost,
  sequence: number,
  iteration: number,
  answer = "v",
  status: "executed" | "rejected" = "executed",
  commandCtx?: unknown,
) {
  await syncEvent(host, { sequence, type: "input", task: { prompt: "opt", iteration } }, commandCtx);
  const submitted = await host.tools.get("submit_candidate").execute(`call-${sequence}`, { action: { answer } });
  assert.equal(Boolean(submitted.isError), false, JSON.stringify(submitted));
  await syncEvent(host, {
    sequence: sequence + 1,
    type: "receipt",
    receipt: {
      status,
      valid: status === "executed",
      action_id: String(submitted.details.action_id),
      episode_complete: true,
      iteration,
    },
  }, commandCtx);
  return submitted;
}

async function publishComponents(host: GraduationHost, defines: Array<Record<string, unknown>>) {
  let step = 0;
  const call = (name: string, args: Record<string, unknown>) => ({
    role: "assistant",
    stopReason: "toolUse",
    usage: { input: 10, output: 10 },
    content: [{ type: "toolCall", id: `adapt_${step}`, name, arguments: args }],
  });
  await host.commands.get("_cognitive_adapt").handler("", {
    model: { id: "mock-model", provider: "mock" },
    thinkingLevel: "off",
    modelRegistry: {
      streamSimple: () => ({
        result: async () => {
          const define = defines[step++];
          return define
            ? call("reflect_component", { op: "define", ...define })
            : call("finish_evolution", { decision: "evolved", note: "published" });
        },
      }),
    },
  });
  const pubEvents = readJsonl(join(host.root, "process-evidence.jsonl"));
  for (const define of defines) {
    const hit = pubEvents.find(ev => ev.type === "component_change" && ev.kind === define.kind && ev.name === define.name);
    assert.ok(hit, `expected component ${define.kind}/${define.name} to be published; events=${JSON.stringify(pubEvents.slice(-8))}`);
  }
}

function readJsonl(path: string): Array<Record<string, any>> {
  if (!existsSync(path)) return [];
  const raw = readFileSync(path, "utf8").trim();
  if (!raw) return [];
  return raw.split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
}

function extractSharedStateBlock(systemPrompt: string): string {
  const start = systemPrompt.indexOf("[Shared Task State]");
  assert.ok(start >= 0, `expected [Shared Task State] block in systemPrompt:\n${systemPrompt}`);
  const rest = systemPrompt.slice(start);
  const episodesIdx = rest.indexOf("\nRECENT SETTLED EPISODES");
  if (episodesIdx >= 0) return rest.slice(0, episodesIdx);
  const nextSection = rest.indexOf("\n\n", 1);
  return nextSection >= 0 ? rest.slice(0, nextSection) : rest;
}

function makeIsolatedPairCtx() {
  const probeOutputs: Array<{ child: string; raw: string; parsed: Record<string, any> }> = [];
  const childTurns = new Map<string, number>();

  const parseChildQuestion = (messages: any[]): { label: string; question: string } => {
    const text = messages
      .filter(m => m.role === "user")
      .map(m => typeof m.content === "string" ? m.content : JSON.stringify(m.content))
      .join("\n");
    if (text.includes("branch A")) return { label: "child_a", question: text };
    if (text.includes("branch B")) return { label: "child_b", question: text };
    return { label: "unknown", question: text };
  };

  const ctx = {
    model: { id: "mock-model", provider: "mock" },
    thinkingLevel: "off",
    modelRegistry: {
      streamSimple: (_model: any, request: any) => ({
        result: async () => {
          const { label } = parseChildQuestion(request.messages ?? []);
          const lastToolReply = (request.messages ?? []).filter((m: any) => m.role === "toolResult").at(-1);
          if (label === "child_a" && lastToolReply) {
            const raw = String(lastToolReply.content?.[0]?.text ?? "");
            if (raw.includes("stdout") && !probeOutputs.some(p => p.child === "child_a")) {
              const parsed = JSON.parse(raw);
              probeOutputs.push({ child: "child_a", raw, parsed });
            }
          }
          const turn = (childTurns.get(label) ?? 0) + 1;
          childTurns.set(label, turn);
          const wrap = (name: string, args: Record<string, unknown>) => ({
            role: "assistant",
            stopReason: "toolUse",
            usage: { input: 12, output: 8 },
            content: [{ type: "toolCall", id: `${label}_t${turn}`, name, arguments: args }],
          });
          if (label === "child_a") {
            if (turn === 1) {
              return wrap("python_probe", {
                code: [
                  "import json",
                  "import harness_ctx as ctx",
                  "ts = ctx.task_state()",
                  "adapt = ts.get('adapt', {})",
                  "print(json.dumps({",
                  "  'hypothesis': ts.get('task', {}).get('hypothesis'),",
                  "  'tried_len': len(adapt.get('tried', [])),",
                  "  'history_len': len(adapt.get('tried_history', [])),",
                  "}))",
                ].join("\n"),
              });
            }
            if (turn === 2) {
              return wrap("write_isolated_file", { path: "variant_a.py", content: "VALUE = 42\n" });
            }
            return wrap("finish_evolution", { decision: "no_change", note: "variant_a_done" });
          }
          if (label === "child_b") {
            if (turn === 1) {
              return wrap("write_isolated_file", { path: "variant_b.py", content: "VALUE = 99\n" });
            }
            return wrap("finish_evolution", { decision: "no_change", note: "variant_b_done" });
          }
          return { role: "assistant", stopReason: "stop", usage: { input: 1, output: 1 }, content: [{ type: "text", text: "unexpected" }] };
        },
      }),
    },
  };
  return { ctx, probeOutputs, childTurns };
}

const graduationWorkflowBody = [
  "// workflow-ts-v1",
  "export async function solveStep(ctx) {",
  "  const view = ctx.signals();",
  "  const sig = view.plateau_watch;",
  '  await ctx.step({ instruction: "grad step" });',
  '  await ctx.evolve({ trigger: JSON.stringify({ where: "solveStep", unit: ctx.state().unitId, sig: sig ?? null }) });',
  "  if (sig && sig.firedThisUnit && (sig.fires ?? 0) >= 2) {",
  '    const a = await ctx.runAgent("child_a", { question: "explore alt branch A", isolatedWorkdir: true, seedFiles: ["alt_branch.py"] });',
  '    const b = await ctx.runAgent("child_b", { question: "explore alt branch B", isolatedWorkdir: true, seedFiles: ["alt_branch.py"] });',
  '    await ctx.deliver({ a, b }, "isolated_pair");',
  "  }",
  "  return { ok: true };",
  "}",
  "export async function afterSettle(outcome, ctx) {",
  "  const view = ctx.signals();",
  "  const sig = view.plateau_watch ?? null;",
  '  await ctx.runTool("record_settle_signal", {',
  "    unitId: outcome.unitId,",
  "    valid: outcome.valid,",
  "    sig,",
  "    keys: Object.keys(view),",
  "  });",
  "  return { ok: true };",
  "}",
].join("\n");

const graduationComponentDefs = [
  {
    kind: "tool",
    name: "plateau_watch",
    role: "digest",
    summary: "fires from iteration 2 onward",
    body: [
      "def plateau_watch(args):",
      "    it = int((args.get('task') or {}).get('iteration') or 0)",
      "    return {'fired': it >= 2, 'iter': it}",
    ].join("\n"),
  },
  {
    kind: "tool",
    name: "record_settle_signal",
    summary: "append afterSettle signal observation to workspace trace",
    body: [
      "import json, os",
      "def record_settle_signal(args):",
      "    ws = os.environ['HARNESS_WORKSPACE']",
      "    path = os.path.join(ws, 'work', 'after_settle_trace.jsonl')",
      "    os.makedirs(os.path.dirname(path), exist_ok=True)",
      "    with open(path, 'a', encoding='utf-8') as f:",
      "        f.write(json.dumps(args) + '\\n')",
      "    return {'recorded': True}",
    ].join("\n"),
  },
  {
    kind: "tool",
    name: "guard_nonempty",
    role: "preflight",
    summary: "block INVALID_BLOCK candidates",
    body: [
      "def guard_nonempty(args):",
      "    draft = args.get('draft') or {}",
      "    ans = str(draft.get('answer', ''))",
      "    if 'INVALID_BLOCK' in ans:",
      "        return {'ok': False, 'reason': 'blocked_by_preflight'}",
      "    return {'ok': True}",
    ].join("\n"),
  },
  {
    kind: "subagent",
    name: "child_a",
    summary: "isolated explorer for branch A",
    body: "Explore alt branch A in isolated workspace.",
  },
  {
    kind: "subagent",
    name: "child_b",
    summary: "isolated explorer for branch B",
    body: "Explore alt branch B in isolated workspace.",
  },
  {
    kind: "orchestration",
    name: "grad_wf",
    summary: "graduation workflow",
    body: graduationWorkflowBody,
  },
];

async function runProcess1ThroughUnit2(root: string, workspaceRoot: string) {
  const host1 = makeGraduationHost(root, workspaceRoot);

  // Unit 1: TASK writes hypothesis + initial tried (A2).
  await syncEvent(host1, { sequence: 1, type: "input", task: { prompt: "opt", iteration: 1 } });
  const u1State = await host1.tools.get("update_task_state").execute("u1-state", {
    hypothesis: "H-process1-root",
    tried: [{ strategy: "seed_attempt_0", outcome: "baseline_only" }],
  });
  assert.equal(Boolean(u1State.isError), false, JSON.stringify(u1State));
  const afterU1 = JSON.parse(readFileSync(join(root, "task-state.json"), "utf8"));
  assert.equal(afterU1.task?.hypothesis, "H-process1-root");
  assert.equal(afterU1.adapt?.tried?.length, 1, "A2: TASK must be allowed to write tried");
  const sub1 = await host1.tools.get("submit_candidate").execute("call-1", { action: { answer: "v1" } });
  assert.equal(Boolean(sub1.isError), false, JSON.stringify(sub1));
  await syncEvent(host1, {
    sequence: 2,
    type: "receipt",
    receipt: { status: "rejected", valid: false, action_id: String(sub1.details.action_id), episode_complete: true, iteration: 1 },
  });

  // Publish detector, settle trace tool, preflight guard, and outer workflow.
  await publishComponents(host1, graduationComponentDefs);

  // Unit 2: overwrite tried 8 times to fill tried_history (cap 6) and saturate [Shared Task State].
  await syncEvent(host1, { sequence: 3, type: "input", task: { prompt: "opt", iteration: 2 } });
  for (let i = 1; i <= 8; i++) {
    const upd = await host1.tools.get("update_task_state").execute(`u2-tried-${i}`, {
      hypothesis: "H-process1-root",
      next_step: `next step ${"n".repeat(220)}`,
      working_set: Array.from({ length: 6 }, (_, k) => `work/mod_${k}_${"w".repeat(90)}.py`),
      stale_after_unit: 1,
      tried: [{
        strategy: `strategy_${i}_${"s".repeat(90)}`,
        outcome: `outcome_${i}_${"o".repeat(90)}`,
      }],
    });
    assert.equal(Boolean(upd.isError), false, JSON.stringify(upd));
  }
  const afterU2 = JSON.parse(readFileSync(join(root, "task-state.json"), "utf8"));
  assert.equal(afterU2.adapt?.tried_history?.length, 6, "A1: tried_history must retain displaced entries capped at 6");

  // Verify rendered [Shared Task State] obeys 1800-char cap and preserves tail / trim notice (A6).
  // Note: update_task_state just stamped task.unit during Unit 2, so the state is fresh (not stale).
  const u2Start = await host1.hooks.get("before_agent_start")({ systemPrompt: "BASE" }, {
    model: { id: "mock-model", provider: "mock" },
    thinkingLevel: "off",
    modelRegistry: { streamSimple: () => ({ result: async () => ({ role: "assistant", stopReason: "stop", usage: {}, content: [] }) }) },
  });
  const u2Block = extractSharedStateBlock(String(u2Start.systemPrompt ?? ""));
  assert.ok(u2Block.length <= 1800, `Shared Task State must stay <= 1800 chars, got ${u2Block.length}:\n${u2Block}`);
  assert.match(u2Block, /^\[Shared Task State\]/, u2Block);
  assert.match(u2Block, /adapt: tried/, `tried line must remain in [Shared Task State]:\n${u2Block}`);
  if (u2Block.includes("block trimmed:")) {
    assert.match(u2Block, /block trimmed: \d+ chars of the earlier sections omitted/, u2Block);
  }

  // Verify preflight blocks INVALID_BLOCK and accepts clean submission.
  const blockedSub = await host1.tools.get("submit_candidate").execute("call-block", { action: { answer: "INVALID_BLOCK" } });
  assert.equal(Boolean(blockedSub.isError), true, `preflight must reject INVALID_BLOCK: ${JSON.stringify(blockedSub)}`);
  assert.match(String(blockedSub.content?.[0]?.text ?? ""), /blocked_by_preflight/);

  const sub2 = await host1.tools.get("submit_candidate").execute("call-3", { action: { answer: "v2" } });
  assert.equal(Boolean(sub2.isError), false, JSON.stringify(sub2));
  await syncEvent(host1, {
    sequence: 4,
    type: "receipt",
    receipt: { status: "executed", valid: true, action_id: String(sub2.details.action_id), episode_complete: true, iteration: 2 },
  });

  // Confirm afterSettle saw pre-prune live detector output on Unit 2.
  const u2Trace = readJsonl(join(workspaceRoot, "work", "after_settle_trace.jsonl")).find(row => row.unitId === 2);
  assert.ok(u2Trace, "afterSettle must run for unit 2");
  assert.equal(u2Trace.sig?.fires, 1, JSON.stringify(u2Trace));
  assert.equal(u2Trace.sig?.output?.fired, true, `afterSettle must see pre-prune live output: ${JSON.stringify(u2Trace)}`);

  return host1;
}

test("graduation 1: same-process multi-unit loop preserves tried_history, tail, afterSettle capture, preflight, and isolated child pair", async () => {
  await withCleanEnv(async () => {
    const root = mkdtempSync(join(tmpdir(), "substrate-grad-p1-"));
    const workspaceRoot = join(root, "ws");
    mkdirSync(join(workspaceRoot, "work"), { recursive: true });
    writeFileSync(join(workspaceRoot, "x.py"), "VALUE = 1\n", "utf8");
    writeFileSync(join(workspaceRoot, "alt_branch.py"), "VALUE = 10\n", "utf8");

    const host = await runProcess1ThroughUnit2(root, workspaceRoot);

    // --- Unit 3: prime consultContext, dispatch isolated pair on fires === 2 ---
    const { ctx: childCtx, probeOutputs, childTurns } = makeIsolatedPairCtx();
    await host.hooks.get("before_agent_start")({ systemPrompt: "BASE" }, childCtx);

    await syncEvent(host, { sequence: 5, type: "input", task: { prompt: "opt", iteration: 3 } });

    const u3PromptOut = await host.hooks.get("before_agent_start")({ systemPrompt: "BASE" }, childCtx);
    const u3Prompt = String(u3PromptOut.systemPrompt ?? "");
    assert.match(u3Prompt, /isolated_pair/, `delivered isolated_pair must appear in Unit 3 prompt:\n${u3Prompt}`);

    // Workflow solveStep saw detector fires=2, firedAt=[3, 5], firedThisUnit=true, sequence=5.
    const evolveReqs = readJsonl(join(root, "process-evidence.jsonl"))
      .filter(ev => ev.type === "workflow_evolve_request")
      .map(ev => JSON.parse(String(ev.trigger)));
    const u3Req = evolveReqs.find(req => req.where === "solveStep" && req.sig?.sequence === 5);
    assert.ok(u3Req, `expected solveStep evolve request for seq 5, got: ${JSON.stringify(evolveReqs)}`);
    assert.equal(u3Req.sig?.fires, 2, JSON.stringify(u3Req));
    assert.deepEqual(u3Req.sig?.firedAt, [3, 5], JSON.stringify(u3Req));
    assert.equal(u3Req.sig?.firedThisUnit, true, JSON.stringify(u3Req));
    assert.equal(u3Req.sig?.sequence, 5, JSON.stringify(u3Req));

    // child_a probe read parent task-state.json via harness_ctx.
    assert.equal(probeOutputs.length, 1, `expected child_a probe output, turns=${JSON.stringify([...childTurns.entries()])}, promptTail=${u3Prompt.slice(u3Prompt.indexOf("isolated_pair") - 20, u3Prompt.indexOf("isolated_pair") + 600)}`);
    assert.equal(probeOutputs[0]!.parsed.exit_code, 0, probeOutputs[0]!.raw);
    const childRead = JSON.parse(String(probeOutputs[0]!.parsed.stdout));
    assert.deepEqual(childRead, {
      hypothesis: "H-process1-root",
      tried_len: 1,
      history_len: 6,
    });

    // Both isolated dirs contain artifacts + seeded alt_branch.py, and parent files are untouched.
    const isolatedDirs = Array.from(u3Prompt.matchAll(/work\/_isolated_[A-Za-z0-9_-]+/g)).map(m => m[0]);
    const uniqueIsoDirs = [...new Set(isolatedDirs)];
    assert.equal(uniqueIsoDirs.length, 2, `expected 2 distinct isolated dirs in delivered prompt, got ${JSON.stringify(uniqueIsoDirs)}`);
    const isoA = uniqueIsoDirs.find(d => existsSync(join(workspaceRoot, d, "variant_a.py")));
    const isoB = uniqueIsoDirs.find(d => existsSync(join(workspaceRoot, d, "variant_b.py")));
    assert.ok(isoA, `variant_a.py missing across ${JSON.stringify(uniqueIsoDirs)}`);
    assert.ok(isoB, `variant_b.py missing across ${JSON.stringify(uniqueIsoDirs)}`);
    assert.equal(readFileSync(join(workspaceRoot, isoA, "variant_a.py"), "utf8"), "VALUE = 42\n");
    assert.equal(readFileSync(join(workspaceRoot, isoA, "alt_branch.py"), "utf8"), "VALUE = 10\n");
    assert.equal(readFileSync(join(workspaceRoot, isoB, "variant_b.py"), "utf8"), "VALUE = 99\n");
    assert.equal(readFileSync(join(workspaceRoot, isoB, "alt_branch.py"), "utf8"), "VALUE = 10\n");
    assert.equal(readFileSync(join(workspaceRoot, "x.py"), "utf8"), "VALUE = 1\n", "parent x.py must remain untouched");
    assert.equal(readFileSync(join(workspaceRoot, "alt_branch.py"), "utf8"), "VALUE = 10\n", "parent alt_branch.py must remain untouched");

    // child-usage.jsonl recorded both isolated runs.
    const childUsage = readJsonl(join(root, "child-usage.jsonl")).filter(row => row.kind === "consult_isolated");
    assert.ok(childUsage.length >= 2, `expected >= 2 consult_isolated usage rows, got ${JSON.stringify(childUsage)}`);

    // Submit v3 and settle Unit 3: afterSettle sees live pre-prune detector output with fires=2.
    const sub3 = await host.tools.get("submit_candidate").execute("call-5", { action: { answer: "v3" } });
    assert.equal(Boolean(sub3.isError), false, JSON.stringify(sub3));
    await syncEvent(host, {
      sequence: 6,
      type: "receipt",
      receipt: { status: "executed", valid: true, action_id: String(sub3.details.action_id), episode_complete: true, iteration: 3 },
    });

    const settleTrace = readJsonl(join(workspaceRoot, "work", "after_settle_trace.jsonl"));
    const u3Settle = settleTrace.find(row => row.unitId === 3);
    assert.ok(u3Settle, `afterSettle must run for unit 3; trace=${JSON.stringify(settleTrace)}`);
    assert.equal(u3Settle.sig?.fires, 2, JSON.stringify(u3Settle));
    assert.deepEqual(u3Settle.sig?.firedAt, [3, 5], JSON.stringify(u3Settle));
    assert.equal(u3Settle.sig?.output?.fired, true, `afterSettle must see pre-prune live output: ${JSON.stringify(u3Settle)}`);

    await host.hooks.get("session_shutdown")?.({});
  });
});

test("graduation 2: cross-process carry-over of components and task-state works in a fresh run dir without loopComponentName", async () => {
  await withCleanEnv(async () => {
    const root = mkdtempSync(join(tmpdir(), "substrate-grad-src-"));
    const workspaceRoot = join(root, "ws");
    mkdirSync(join(workspaceRoot, "work"), { recursive: true });
    writeFileSync(join(workspaceRoot, "x.py"), "VALUE = 1\n", "utf8");
    writeFileSync(join(workspaceRoot, "alt_branch.py"), "VALUE = 10\n", "utf8");

    const host1 = await runProcess1ThroughUnit2(root, workspaceRoot);
    await host1.hooks.get("session_shutdown")?.({});

    // Fresh run directory carrying over only components/ and task-state.json (host_pi.ts:458 forbids resuming public-events.jsonl).
    const carried = mkdtempSync(join(tmpdir(), "substrate-grad-carried-"));
    const carriedWs = join(carried, "ws");
    mkdirSync(join(carriedWs, "work"), { recursive: true });
    writeFileSync(join(carriedWs, "x.py"), "VALUE = 1\n", "utf8");
    cpSync(join(root, "components"), join(carried, "components"), { recursive: true });
    cpSync(join(root, "task-state.json"), join(carried, "task-state.json"));

    const host2 = makeGraduationHost(carried, carriedWs);

    // 1. Carried-over task-state.json keeps hypothesis and tried_history.
    const pre = await host2.hooks.get("before_agent_start")({ systemPrompt: "BASE" }, {
      model: { id: "mock-model", provider: "mock" },
      thinkingLevel: "off",
      modelRegistry: { streamSimple: () => ({ result: async () => ({ role: "assistant", stopReason: "stop", usage: {}, content: [] }) }) },
    });
    assert.match(String(pre.systemPrompt ?? ""), /H-process1-root/, "carried task-state hypothesis must survive in fresh run");
    const carriedState = JSON.parse(readFileSync(join(carried, "task-state.json"), "utf8"));
    assert.equal(carriedState.adapt?.tried_history?.length, 6, "carried tried_history must stay capped at 6");

    // 2. Carried-over preflight guard blocks INVALID_BLOCK in host2.
    const carriedGuard = JSON.parse(readFileSync(join(carried, "components", "tool", "guard_nonempty", "v1.json"), "utf8"));
    const blocked = await host2.tools.get("submit_candidate").execute("c2-block", { action: { answer: "INVALID_BLOCK" } });
    assert.equal(Boolean(blocked.isError), true, `carried preflight must reject INVALID_BLOCK (guard=${JSON.stringify({ status: carriedGuard.status, retired: carriedGuard.retired })}): ${JSON.stringify(blocked)}`);
    assert.match(String(blocked.content?.[0]?.text ?? ""), /blocked_by_preflight/);

    // 3. Running a unit on host2 executes carried-over grad_wf solveStep + afterSettle (81f2660).
    await runUnit(host2, 1, 2, "carried-v1", "executed");
    assert.ok(
      readJsonl(join(carried, "process-evidence.jsonl")).some(ev => ev.type === "workflow_solve_step"),
      "carried-over workflow solveStep must run",
    );
    const trace = readJsonl(join(carriedWs, "work", "after_settle_trace.jsonl"));
    assert.ok(trace.length >= 1, `carried-over afterSettle must execute without process-local loopComponentName; trace=${JSON.stringify(trace)}`);
    const last = trace.at(-1)!;
    assert.equal(last.sig?.output?.fired, true, `afterSettle must see pre-prune live detector output: ${JSON.stringify(last)}`);
    // detectorFires is process-local per run (host_pi.ts:631), so a fresh carried run starts at fires=1.
    assert.equal(last.sig?.fires, 1, JSON.stringify(last));

    await host2.hooks.get("session_shutdown")?.({});
  });
});

test("graduation 3: detector firing count is once-per-unit and clock fields advance cleanly", async () => {
  await withCleanEnv(async () => {
    const root = mkdtempSync(join(tmpdir(), "substrate-grad-clock-"));
    const workspaceRoot = join(root, "ws");
    mkdirSync(join(workspaceRoot, "work"), { recursive: true });

    const clockWf = [
      "// workflow-ts-v1",
      "export async function solveStep(ctx) {",
      "  const sig = ctx.signals().iter2_only ?? null;",
      '  await ctx.step({ instruction: "clock check" });',
      '  await ctx.evolve({ trigger: JSON.stringify({ unit: ctx.state().unitId, sig }) });',
      "  return { ok: true };",
      "}",
    ].join("\n");

    const host = makeGraduationHost(root, workspaceRoot);
    await runUnit(host, 1, 1, "v", "rejected");
    await publishComponents(host, [
      {
        kind: "tool",
        name: "iter2_only",
        role: "digest",
        summary: "fires only on iteration 2 (both input and receipt)",
        body: "def iter2_only(args):\n    return {'fired': int((args.get('task') or {}).get('iteration') or 0) == 2}\n",
      },
      { kind: "orchestration", name: "clock_wf", summary: "record signal clocks", body: clockWf },
    ]);
    await runUnit(host, 3, 2, "v", "rejected");
    await runUnit(host, 5, 3, "v", "rejected");
    await host.hooks.get("session_shutdown")?.({});

    const seen = readJsonl(join(root, "process-evidence.jsonl"))
      .filter(ev => ev.type === "workflow_evolve_request")
      .map(ev => JSON.parse(String(ev.trigger)));
    assert.equal(seen.length, 2, JSON.stringify(seen));
    assert.deepEqual(seen[0], {
      unit: 2,
      sig: {
        role: "digest",
        version: 1,
        sequence: 3,
        status: "ok",
        output: { fired: true },
        fires: 1,
        firedAt: [3],
        firedThisUnit: true,
      },
    });
    assert.deepEqual(seen[1], {
      unit: 3,
      sig: {
        role: "digest",
        version: 1,
        sequence: 5,
        status: "ok",
        output: { fired: false },
        fires: 1,
        firedAt: [3],
        firedThisUnit: false,
      },
    });
  });
});

const policyStateWorkflowBody = [
  "// workflow-ts-v1",
  "export async function solveStep(ctx) {",
  '  await ctx.step({ instruction: "policy step" });',
  '  await ctx.evolve({ trigger: JSON.stringify({ where: "solveStep", recalled: ctx.recall() }) });',
  "  return { ok: true };",
  "}",
  "export async function afterSettle(_outcome, ctx) {",
  "  const prev = ctx.recall();",
  '  const round = typeof prev.round === "number" ? prev.round : 0;',
  '  await ctx.remember({ branch: "B", round: round + 1, nested: { list: [1, 2, "x"], flag: true, nil: null } });',
  "  return { ok: true };",
  "}",
].join("\n");

const solveStepRecalls = (root: string) =>
  readJsonl(join(root, "process-evidence.jsonl"))
    .filter(ev => ev.type === "workflow_evolve_request" && typeof ev.trigger === "string")
    .map(ev => JSON.parse(String(ev.trigger)))
    .filter(req => req.where === "solveStep")
    .map(req => req.recalled);

test("[C2] ctx.remember(json) in afterSettle persists across carry-over and returns verbatim via ctx.recall() in next unit solveStep", async () => {
  await withCleanEnv(async () => {
    const root = mkdtempSync(join(tmpdir(), "substrate-grad-policy-"));
    const workspaceRoot = join(root, "ws");
    mkdirSync(join(workspaceRoot, "work"), { recursive: true });

    const host1 = makeGraduationHost(root, workspaceRoot);
    await runUnit(host1, 1, 1, "v", "rejected");
    await publishComponents(host1, [
      { kind: "orchestration", name: "policy_wf", summary: "remember/recall across units", body: policyStateWorkflowBody },
    ]);

    // Unit 2: solveStep recalls nothing yet, afterSettle writes round 1.
    await runUnit(host1, 3, 2, "v", "executed");
    const remembered = { branch: "B", round: 1, nested: { list: [1, 2, "x"], flag: true, nil: null } };
    const state1 = JSON.parse(readFileSync(join(root, "task-state.json"), "utf8"));
    assert.deepEqual(state1.policy_state, remembered,
      `afterSettle's remember() must land in task-state.json: ${JSON.stringify(state1.policy_state)}`);
    assert.deepEqual(solveStepRecalls(root), [{}], "the first solveStep must recall an empty object, not undefined");
    await host1.hooks.get("session_shutdown")?.({});

    // Fresh run directory carrying over only components/ and task-state.json.
    const carried = mkdtempSync(join(tmpdir(), "substrate-grad-policy-carried-"));
    const carriedWs = join(carried, "ws");
    mkdirSync(join(carriedWs, "work"), { recursive: true });
    cpSync(join(root, "components"), join(carried, "components"), { recursive: true });
    cpSync(join(root, "task-state.json"), join(carried, "task-state.json"));

    const host2 = makeGraduationHost(carried, carriedWs);
    await runUnit(host2, 1, 3, "v", "executed");

    // The next run's solveStep reads back exactly what the previous run's afterSettle stored.
    assert.deepEqual(solveStepRecalls(carried), [remembered],
      "a carried-over run's solveStep must recall the stored policy state verbatim");
    const state2 = JSON.parse(readFileSync(join(carried, "task-state.json"), "utf8"));
    assert.deepEqual(state2.policy_state, { ...remembered, round: 2 },
      "remember() replaces the whole state, so the counter advances on the carried run too");

    // The state is the outer program's; a TASK patch must not be able to write it (host-owned).
    const patched = await host2.tools.get("update_task_state").execute("u-policy", { policy_state: { branch: "HIJACK" } });
    assert.equal(Boolean(patched.isError), false, JSON.stringify(patched));
    const state3 = JSON.parse(readFileSync(join(carried, "task-state.json"), "utf8"));
    assert.deepEqual(state3.policy_state, { ...remembered, round: 2 }, "TASK must not be able to overwrite policy_state");

    await host2.hooks.get("session_shutdown")?.({});
  });
});

test("[E-2 / A3] provider failure in isolated child returns structured termination_reason and error_detail, never silently ok:true", async () => {
  await withCleanEnv(async () => {
    const root = mkdtempSync(join(tmpdir(), "substrate-grad-childfail-"));
    const workspaceRoot = join(root, "ws");
    mkdirSync(join(workspaceRoot, "work"), { recursive: true });
    const host = makeGraduationHost(root, workspaceRoot);

    const defined = await host.tools.get("reflect_component").execute("s1",
      { op: "define", kind: "subagent", name: "failing_scout", body: "Explore one variant and report." });
    assert.equal(Boolean(defined.isError), false, JSON.stringify(defined));

    const explodingCtx = {
      model: { id: "mock-model", provider: "mock" },
      thinkingLevel: "off",
      modelRegistry: { streamSimple: () => { throw new Error("provider 503 upstream_unavailable"); } },
    };
    const failed = await host.tools.get("consult").execute("c1",
      { name: "failing_scout", question: "explore", isolated_workdir: true }, undefined, undefined, explodingCtx);
    assert.equal(Boolean(failed.isError), false, JSON.stringify(failed));
    const payload = JSON.parse(failed.content[0].text);

    // The whole point: a provider failure is not reported with the same words as a clean finish.
    assert.equal(payload.termination_reason, "error", JSON.stringify(payload));
    assert.match(String(payload.error_detail), /provider 503 upstream_unavailable/);
    assert.equal(payload.answer, "isolated consult finished: incomplete");

    // ... and it is not booked as a successful use of the named subagent.
    const stats = new LayeredComponents(join(root, "components")).stats("subagent", "failing_scout")!;
    assert.equal(stats.total.invocations, 1, JSON.stringify(stats));
    assert.equal(stats.total.ok, 0, "a failed child session must not count as a successful subagent use");
    assert.match(String(stats.last_failure_witness), /consult error/);

    const errorRows = readJsonl(join(root, "process-evidence.jsonl")).filter(row => row.type === "consult_child_error");
    assert.equal(errorRows.length, 1, JSON.stringify(errorRows));
    assert.equal(errorRows[0]!.termination_reason, "error");
    assert.equal(errorRows[0]!.actor, "task_child");

    // A clean finish over the same wire keeps its own distinct shape.
    const cleanCtx = {
      model: { id: "mock-model", provider: "mock" },
      thinkingLevel: "off",
      modelRegistry: {
        streamSimple: () => ({ result: async () => ({ role: "assistant", stopReason: "toolUse", usage: { input: 1, output: 1 },
          content: [{ type: "toolCall", id: "fin", name: "finish_evolution", arguments: { decision: "no_change", note: "nothing there" } }] }) }),
      },
    };
    const clean = await host.tools.get("consult").execute("c2",
      { name: "failing_scout", question: "explore again", isolated_workdir: true }, undefined, undefined, cleanCtx);
    const cleanPayload = JSON.parse(clean.content[0].text);
    assert.equal(cleanPayload.termination_reason, "explicit_finish");
    assert.equal(cleanPayload.error_detail, undefined);
    assert.equal(cleanPayload.answer, "nothing there");

    await host.hooks.get("session_shutdown")?.({});
  });
});

const firstTurnWorkflowBody = [
  "// workflow-ts-v1",
  "export async function solveStep(ctx) {",
  '  await ctx.step({ instruction: "first turn" });',
  '  const r = await ctx.runAgent("first_turn_scout", { question: "probe before any agent turn", isolatedWorkdir: true });',
  "  await ctx.evolve({ trigger: JSON.stringify({ ok: r.ok, error: r.error ?? null, value: r.value ?? null }) });",
  "  return { ok: true };",
  "}",
].join("\n");

function finishingChildCtx(note: string) {
  return {
    model: { id: "mock-model", provider: "mock" },
    thinkingLevel: "off",
    modelRegistry: {
      streamSimple: () => ({ result: async () => ({ role: "assistant", stopReason: "toolUse", usage: { input: 7, output: 3 },
        content: [{ type: "toolCall", id: "fin", name: "finish_evolution", arguments: { decision: "no_change", note } }] }) }),
    },
  };
}

/** Publishes the first-turn workflow, then carries it into a fresh run dir whose very first sync
 *  happens before any agent turn — the real ordering in which solveStep precedes before_agent_start. */
async function carryFirstTurnWorkflow(label: string) {
  const root = mkdtempSync(join(tmpdir(), `substrate-grad-${label}-src-`));
  const workspaceRoot = join(root, "ws");
  mkdirSync(join(workspaceRoot, "work"), { recursive: true });
  const host1 = makeGraduationHost(root, workspaceRoot);
  await runUnit(host1, 1, 1, "v", "rejected");
  await publishComponents(host1, [
    { kind: "subagent", name: "first_turn_scout", summary: "probe at unit start", body: "Probe one thing and report." },
    { kind: "orchestration", name: "first_turn_wf", summary: "dispatch an inner turn at unit start", body: firstTurnWorkflowBody },
  ]);
  await host1.hooks.get("session_shutdown")?.({});

  const carried = mkdtempSync(join(tmpdir(), `substrate-grad-${label}-`));
  const carriedWs = join(carried, "ws");
  mkdirSync(join(carriedWs, "work"), { recursive: true });
  cpSync(join(root, "components"), join(carried, "components"), { recursive: true });
  return { carried, carriedWs, host: makeGraduationHost(carried, carriedWs) };
}

test("[E-3] first-turn solveStep before before_agent_start can dispatch runAgent({ isolatedWorkdir: true })", async () => {
  await withCleanEnv(async () => {
    const { carried, host } = await carryFirstTurnWorkflow("firstturn");

    // No before_agent_start anywhere in this process: the only context the host has ever seen is the
    // one the sync command itself carries.
    await runUnit(host, 1, 1, "v", "executed", finishingChildCtx("scouted at unit start"));

    const dispatched = readJsonl(join(carried, "process-evidence.jsonl"))
      .filter(ev => ev.type === "workflow_evolve_request" && typeof ev.trigger === "string")
      .map(ev => JSON.parse(String(ev.trigger)));
    assert.equal(dispatched.length, 1, JSON.stringify(dispatched));
    const [first] = dispatched;
    assert.equal(first.ok, true, `first-turn runAgent must dispatch, got ${JSON.stringify(first)}`);
    assert.equal(first.error, null, JSON.stringify(first));
    assert.equal(first.value?.answer, "scouted at unit start", JSON.stringify(first));
    assert.equal(first.value?.termination_reason, "explicit_finish", JSON.stringify(first));
    assert.match(String(first.value?.isolated_dir), /^work\/_isolated_/, JSON.stringify(first));
    assert.ok(existsSync(join(carried, "ws", String(first.value.isolated_dir))), "the isolated directory must exist on disk");

    await host.hooks.get("session_shutdown")?.({});
  });
});

test("graduation 4: an inner turn records which entrypoint dispatched it, or that the agent called it directly", async () => {
  await withCleanEnv(async () => {
    const { carried, host } = await carryFirstTurnWorkflow("via");
    const childCtx = finishingChildCtx("scouted");

    await runUnit(host, 1, 1, "v", "executed", childCtx);
    const direct = await host.tools.get("consult").execute("c-direct",
      { question: "a turn the agent asked for itself", isolated_workdir: true }, undefined, undefined, childCtx);
    assert.equal(Boolean(direct.isError), false, JSON.stringify(direct));

    const rows = readJsonl(join(carried, "child-usage.jsonl")).filter(row => row.kind === "consult_isolated");
    assert.equal(rows.length, 2, JSON.stringify(rows));
    // Same kind, same model, same isolated machinery: `via` is the only thing that tells the outer
    // program's dispatch apart from a turn the agent called itself.
    assert.equal(rows[0]!.via, "workflow_solveStep", JSON.stringify(rows[0]));
    assert.equal(rows[1]!.via, "agent_tool", JSON.stringify(rows[1]));
    assert.notEqual(rows[0]!.via, rows[1]!.via);
    assert.equal(rows[0]!.kind, rows[1]!.kind, "kind cannot carry this distinction; both rows are consult_isolated");

    await host.hooks.get("session_shutdown")?.({});
  });
});

test("[Fail-Loud] unknown role fails; checker surfaces post-submit; @ctx.tool/log_experiment raise in isolated child; afterSettle forwards evolve payload", async () => {
  await withCleanEnv(async () => {
    const root = mkdtempSync(join(tmpdir(), "substrate-grad-failloud-"));
    const workspaceRoot = join(root, "ws");
    mkdirSync(join(workspaceRoot, "work"), { recursive: true });

    const evolvePayloadWf = [
      "// workflow-ts-v1",
      "export async function solveStep(ctx) {",
      '  await ctx.step({ instruction: "fail-loud step" });',
      "  return { ok: true };",
      "}",
      "export async function afterSettle(_outcome, ctx) {",
      '  await ctx.evolve({ trigger: "stall_detected", focus: ["switch_family"], inquiry: { reason: "plateau" } });',
      "  return { ok: true };",
      "}",
    ].join("\n");

    const host = makeGraduationHost(root, workspaceRoot);
    await runUnit(host, 1, 1, "v1", "rejected");
    await publishComponents(host, [
      {
        kind: "tool",
        name: "grad_checker",
        role: "checker",
        summary: "post-submit observation checker",
        body: "def grad_checker(args):\n    return {'done': False, 'violations': ['CHECK_OBS_MARKER']}\n",
      },
      {
        kind: "orchestration",
        name: "failloud_wf",
        summary: "forward afterSettle evolve payload",
        body: evolvePayloadWf,
      },
    ]);

    // 1. Unknown @ctx.tool role fails loudly in parent python_probe.
    const bogusFile = join(root, "bogus_src.py");
    const bogusCode = "import harness_ctx as ctx\n@ctx.tool(role='bogus')\ndef bad_fn(args):\n    return {'ok': True}\n";
    writeFileSync(bogusFile, bogusCode, "utf8");
    const badRoleRes = await runNativePythonSubprocess(bogusCode, {
      cwd: workspaceRoot,
      env: {
        ...process.env,
        HARNESS_PUBLISH_REQUESTS_FILE: join(root, "probe-publish-requests.jsonl"),
        HARNESS_PROBE_SOURCE_FILE: bogusFile,
      },
    });
    assert.notEqual(badRoleRes.exit_code, 0, `expected bogus role to fail loudly: ${badRoleRes.stdout}`);
    assert.match(badRoleRes.stderr, /invalid @tool role/);

    // 2. role="checker" runs post-submit and surfaces CHECKER observation in next unit prompt.
    await runUnit(host, 3, 2, "v2", "executed");
    const nextStart = await host.hooks.get("before_agent_start")({ systemPrompt: "BASE" }, {
      model: { id: "mock-model", provider: "mock" },
      thinkingLevel: "off",
      modelRegistry: { streamSimple: () => ({ result: async () => ({ role: "assistant", stopReason: "stop", usage: {}, content: [] }) }) },
    });
    assert.match(String(nextStart.systemPrompt ?? ""), /CHECKER at public event 3: grad_checker ok: .*CHECK_OBS_MARKER/);

    // 3. afterSettle ctx.evolve({ trigger, focus, inquiry }) forwards payload into process-evidence.jsonl and orchestration-decisions.jsonl.
    const settleReq = readJsonl(join(root, "process-evidence.jsonl"))
      .filter(ev => ev.type === "workflow_evolve_request" && ev.entrypoint === "afterSettle")
      .at(-1);
    assert.ok(settleReq, "expected workflow_evolve_request with entrypoint=afterSettle");
    assert.equal(settleReq.trigger, "stall_detected");
    assert.deepEqual(settleReq.focus, ["switch_family"]);
    assert.deepEqual(settleReq.inquiry, { reason: "plateau" });
    assert.equal(settleReq.consumed, true);

    const decisionRow = readJsonl(join(root, "orchestration-decisions.jsonl"))
      .filter(ev => ev.boundary === 2 && ev.adapt_due === true)
      .at(-1);
    assert.ok(decisionRow, "expected boundary 2 decision row with adapt_due=true");
    assert.deepEqual(decisionRow.agent_request, {
      source: "workflow_after_settle",
      trigger: "stall_detected",
      focus: ["switch_family"],
      inquiry: { reason: "plateau" },
    });

    // 4. Inside isolated consult, @ctx.tool and ctx.log_experiment() fail loudly with RuntimeError.
    let childProbeText = "";
    let childTurn = 0;
    const childCtx = {
      model: { id: "mock-model", provider: "mock" },
      thinkingLevel: "off",
      modelRegistry: {
        streamSimple: (_model: any, req: any) => ({
          result: async () => {
            const reply = (req.messages ?? []).filter((m: any) => m.role === "toolResult").at(-1);
            if (reply && !childProbeText) childProbeText = String(reply.content?.[0]?.text ?? "");
            childTurn++;
            if (childTurn === 1) {
              return {
                role: "assistant",
                stopReason: "toolUse",
                usage: { input: 4, output: 4 },
                content: [{
                  type: "toolCall",
                  id: "fl-probe",
                  name: "python_probe",
                  arguments: {
                    code: [
                      "import json, harness_ctx as ctx",
                      "def fn(args): return 1",
                      "errs = {}",
                      "for k, f in [('tool', lambda: ctx.tool(fn)), ('log_experiment', lambda: ctx.log_experiment(hypothesis='h', verdict='refuted'))]:",
                      "    try: f(); errs[k] = None",
                      "    except Exception as e: errs[k] = f'{type(e).__name__}: {e}'",
                      "print(json.dumps(errs))",
                    ].join("\n"),
                  },
                }],
              };
            }
            return {
              role: "assistant",
              stopReason: "toolUse",
              usage: { input: 2, output: 2 },
              content: [{ type: "toolCall", id: "fl-fin", name: "finish_evolution", arguments: { decision: "no_change", note: "checked" } }],
            };
          },
        }),
      },
    };
    const iso = await host.tools.get("consult").execute("fl-iso", { question: "fail-loud check", isolated_workdir: true }, undefined, undefined, childCtx);
    assert.equal(Boolean(iso.isError), false, JSON.stringify(iso));
    const parsedProbe = JSON.parse(childProbeText);
    assert.equal(parsedProbe.exit_code, 0, childProbeText);
    const errs = JSON.parse(String(parsedProbe.stdout));
    assert.match(errs.tool, /^RuntimeError: @ctx\.tool/);
    assert.match(errs.log_experiment, /^RuntimeError: ctx\.log_experiment\(\)/);

    await host.hooks.get("session_shutdown")?.({});
  });
});

test("graduation 5: thin M-track logs SDK reads without nested double-counting and joins isolated artifact sha256 to submission", async () => {
  await withCleanEnv(async () => {
    const root = mkdtempSync(join(tmpdir(), "substrate-grad-mtrack-"));
    const workspaceRoot = join(root, "ws");
    mkdirSync(join(workspaceRoot, "work"), { recursive: true });
    writeFileSync(join(workspaceRoot, "x.py"), "VALUE = 1\n", "utf8");
    const stateFile = join(workspaceRoot, ".frontier_state.json");
    writeFileSync(stateFile, JSON.stringify({ iteration: 1, solutions: [{ iter: 1, sha8: "deadbeef", valid: true, score: 1.0 }] }), "utf8");

    const host = makeGraduationHost(root, workspaceRoot);
    process.env.HARNESS_STATE_FILE = stateFile;

    // 1. Parent calls ctx.solutions() (which calls state() internally) -> log ONLY "solutions" with actor="task".
    const parentCall = await runNativePythonSubprocess(
      "import harness_ctx as ctx\nrows = ctx.solutions()\nassert len(rows) == 1\n",
      { cwd: workspaceRoot, env: { ...process.env } },
    );
    assert.equal(parentCall.exit_code, 0, parentCall.stderr);

    // 2. Isolated child reads ctx.task_state() and writes variant_m.py ("VALUE = 777\n").
    const artifactContent = "VALUE = 777\n";
    const expectedSha = createHash("sha256").update(artifactContent, "utf8").digest("hex");
    let turn = 0;
    const childCtx = {
      model: { id: "mock-model", provider: "mock" },
      thinkingLevel: "off",
      modelRegistry: {
        streamSimple: () => ({
          result: async () => {
            turn++;
            const wrap = (name: string, args: Record<string, unknown>) => ({
              role: "assistant",
              stopReason: "toolUse",
              usage: { input: 5, output: 5 },
              content: [{ type: "toolCall", id: `m-${turn}`, name, arguments: args }],
            });
            if (turn === 1) return wrap("python_probe", { code: "import harness_ctx as ctx\n_ = ctx.task_state()\nprint('ok')\n" });
            if (turn === 2) return wrap("write_isolated_file", { path: "variant_m.py", content: artifactContent });
            return wrap("finish_evolution", { decision: "no_change", note: "m_done" });
          },
        }),
      },
    };
    await syncEvent(host, { sequence: 1, type: "input", task: { prompt: "opt", iteration: 1 } });
    const iso = await host.tools.get("consult").execute("m-iso", { question: "m-track test", isolated_workdir: true }, undefined, undefined, childCtx);
    assert.equal(Boolean(iso.isError), false, JSON.stringify(iso));
    const isoBody = JSON.parse(String(iso.content?.[0]?.text ?? "{}"));

    // Verify sdk-use.jsonl (M1): no double-counted nested state(), actor separated cleanly.
    const sdkRows = readJsonl(join(root, "sdk-use.jsonl"));
    assert.deepEqual(
      sdkRows.map(r => [r.fn, r.actor]),
      [["solutions", "task"], ["task_state", "task_child"]],
      JSON.stringify(sdkRows),
    );

    // Verify isolated-artifacts.jsonl and consult_child_write sha256 (M2).
    const isoArtifacts = readJsonl(join(root, "isolated-artifacts.jsonl"));
    assert.equal(isoArtifacts.length, 1, JSON.stringify(isoArtifacts));
    assert.equal(isoArtifacts[0]!.sha256, expectedSha);
    assert.equal(isoArtifacts[0]!.isolated_dir, isoBody.isolated_dir);
    assert.equal(isoArtifacts[0]!.path, `${isoBody.isolated_dir}/variant_m.py`);

    const childWrite = readJsonl(join(root, "process-evidence.jsonl"))
      .find(ev => ev.type === "consult_child_write");
    assert.ok(childWrite, "expected consult_child_write process event");
    assert.equal(childWrite.sha256, expectedSha);

    // 3. Parent submits the exact artifact content -> process-evidence.jsonl joins submission_from_isolated.
    const sub = await host.tools.get("submit_candidate").execute("m-sub", { action: { code: artifactContent } });
    assert.equal(Boolean(sub.isError), false, JSON.stringify(sub));
    const joined = readJsonl(join(root, "process-evidence.jsonl"))
      .find(ev => ev.type === "submission_from_isolated");
    assert.ok(joined, "expected submission_from_isolated join event");
    assert.equal(joined.sha256, expectedSha);
    assert.equal(joined.isolated_dir, isoBody.isolated_dir);
    assert.equal(joined.path, `${isoBody.isolated_dir}/variant_m.py`);
    assert.equal(joined.action_id, String(sub.details.action_id));

    await host.hooks.get("session_shutdown")?.({});
  });
});
