import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { LayeredComponents } from "../packages/cognitive-harness/src/arc_layered_components.ts";
import { normalizeAblationArm, resolveAblationPreset } from "../packages/cognitive-harness/src/kernel/host_pi.ts";
import installClBench from "../integrations/continual_learning_bench/extension.ts";
import { installFrontierPi, type FrontierPiConfig } from "../integrations/frontier_engineering/pi_extension.ts";

function makeFakePi() {
  const tools = new Map<string, any>();
  const commands = new Map<string, any>();
  const hooks = new Map<string, any>();
  const api = {
    registerTool: (tool: any) => tools.set(tool.name, tool),
    registerCommand: (name: string, command: any) => commands.set(name, command),
    on: (name: string, fn: any) => hooks.set(name, fn),
  } as any;
  return { api, tools, commands, hooks };
}

function withEnv(vars: Record<string, string | undefined>, fn: () => Promise<void> | void) {
  const previous = new Map<string, string | undefined>();
  for (const key of Object.keys(vars)) {
    previous.set(key, process.env[key]);
    const val = vars[key];
    if (val === undefined) delete process.env[key];
    else process.env[key] = val;
  }
  const restore = () => {
    for (const [key, val] of previous) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
  };
  try {
    const out = fn();
    if (out && typeof (out as Promise<void>).then === "function") {
      return (out as Promise<void>).finally(restore);
    }
    restore();
    return out;
  } catch (err) {
    restore();
    throw err;
  }
}

function readJsonl(path: string): any[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
}

function makeFrontierConfig(root: string, arm: FrontierPiConfig["evolution_arm"], extra: Partial<FrontierPiConfig> = {}): FrontierPiConfig {
  const ws = join(root, "workspace");
  const taskFiles = join(ws, "task_files");
  const archive = join(ws, ".archive");
  const harnessTools = join(ws, ".harness_tools");
  const outputDir = join(root, "output");
  for (const dir of [ws, taskFiles, archive, harnessTools, outputDir, join(outputDir, "candidates")]) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(join(ws, "solver.py"), "x = 1\n", "utf8");
  return {
    root,
    workspace_root: ws,
    task_files: taskFiles,
    archive,
    harness_tools: harnessTools,
    output_dir: outputDir,
    target_name: "solver.py",
    task_prompt: "Optimize solver.",
    candidate_ids: [],
    max_turns_per_iteration: 8,
    evolution_arm: arm,
    export_tools_dir: harnessTools,
    advisory_trials: true,
    trial_window: 2,
    enable_python_tool: true,
    enable_codemode: false,
    ...extra,
  };
}

test("ablation preset normalization and aliases", () => {
  assert.equal(normalizeAblationArm(undefined), "pure_meta");
  assert.equal(normalizeAblationArm(""), "pure_meta");
  assert.equal(normalizeAblationArm("full"), "full");
  assert.equal(normalizeAblationArm("arm_b"), "pure_meta");
  assert.equal(normalizeAblationArm("no_evolution"), "static_matched");
  assert.equal(normalizeAblationArm("l1_l3_only"), "l1_l3");
  assert.equal(normalizeAblationArm("manual_only"), "no_auto_binding");
  assert.equal(normalizeAblationArm("periodic"), "periodic_adaptation");
  assert.equal(normalizeAblationArm("no_continuity"), "rolling_summary");
  assert.throws(() => normalizeAblationArm("bogus_arm"), /unknown ablation arm/);
  assert.equal(resolveAblationPreset("static_matched").allowComponentPublication, false);
  assert.equal(resolveAblationPreset("l1_l3").seedMethodSkill, false);
  assert.equal(resolveAblationPreset("no_auto_binding").autoBind, false);
  assert.equal(resolveAblationPreset("periodic_adaptation", { periodicEveryN: 5 }).periodicEveryN, 5);
  assert.equal(resolveAblationPreset("rolling_summary", { continuityMaxChars: 1024 }).continuityMaxChars, 1024);
});

test("A1 static_matched blocks publication & ADAPT while keeping python, tools, and continuity", async () => {
  const root = mkdtempSync(join(tmpdir(), "lh-a1-"));
  const { api, tools, commands, hooks } = makeFakePi();
  await withEnv({
    CLBENCH_RUN_ROOT: root,
    CLBENCH_ABLATION_ARM: "static_matched",
    CLBENCH_PRIME_P1: "1",
    CLBENCH_PRIME_P2: "1",
    CLBENCH_PRIME_P3: "1",
    CLBENCH_PRIME_P4: "1",
  }, async () => {
    try {
      installClBench(api);
      assert.equal(new LayeredComponents(join(root, "components")).current("skill", "method_loop"), undefined);
      const pub = await tools.get("reflect_component").execute("r1", {
        op: "define", kind: "skill", name: "helper", body: "hi", summary: "s", scope: "run",
      });
      assert.equal(pub.isError, true);
      assert.match(pub.content[0].text, /online evolution is disabled/);

      const pyPub = await tools.get("python").execute("p1", {
        code: '@tool\ndef blocked_fn(args):\n    return 1\n',
      });
      assert.equal(pyPub.isError, true);
      assert.match(JSON.stringify(pyPub), /online evolution is disabled/);

      const pyCompute = await tools.get("python").execute("p2", { code: "print(21 * 2)" });
      assert.equal(pyCompute.isError, false);
      assert.match(JSON.stringify(pyCompute), /42/);

      appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 1, type: "input", task: { prompt: "q1" } }) + "\n");
      await commands.get("_cognitive_sync").handler("1");
      const sub = await tools.get("submit_response").execute("s1", { action: { answer: 42 } });
      appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({
        sequence: 2, type: "receipt", receipt: { action_id: sub.details.action_id, status: "rejected", episode_complete: true, run_complete: false },
      }) + "\n");
      await commands.get("_cognitive_sync").handler("2");
      const sync = JSON.parse(readFileSync(join(root, "sync-2.json"), "utf8"));
      assert.equal(sync.adapt_due, false);
      assert.ok(existsSync(join(root, "continuity-state.json")));
    } finally {
      hooks.get("session_shutdown")?.();
    }
  });
});

test("A1 Frontier static_matched differs cleanly from legacy fixed", async () => {
  const rootStatic = mkdtempSync(join(tmpdir(), "fe-a1-"));
  const rootFixed = mkdtempSync(join(tmpdir(), "fe-fixed-"));
  const s = makeFakePi();
  const f = makeFakePi();
  try {
    installFrontierPi(s.api, makeFrontierConfig(rootStatic, "static_matched"));
    installFrontierPi(f.api, makeFrontierConfig(rootFixed, "fixed"));
    // static_matched keeps python tool available for computation while blocking @tool publication
    const pyCalc = await s.tools.get("python").execute("c1", { code: "print(6 * 7)" });
    assert.equal(pyCalc.isError, false);
    assert.match(JSON.stringify(pyCalc), /42/);
    const pyBlocked = await s.tools.get("python").execute("c2", { code: "@tool\ndef nope(args):\n    return 0\n" });
    assert.equal(pyBlocked.isError, true);
    // legacy fixed still enforces P1 gating error as before
    const fixedRef = await f.tools.get("reflect_component").execute("r1", {
      op: "define", kind: "tool", name: "t", body: "def t(args):\n    return {'ok': True}", summary: "t", scope: "run",
    });
    assert.equal(fixedRef.isError, true);
    assert.match(fixedRef.content[0].text, /requires P1/);
  } finally {
    s.hooks.get("session_shutdown")?.();
    f.hooks.get("session_shutdown")?.();
  }
});

test("A2 l1_l3 allows L1-L3 publication, blocks L4/L5, and omits method_loop seed", async () => {
  const root = mkdtempSync(join(tmpdir(), "lh-a2-"));
  const { api, tools, hooks } = makeFakePi();
  await withEnv({
    CLBENCH_RUN_ROOT: root,
    CLBENCH_ABLATION_ARM: "l1_l3",
    CLBENCH_PRIME_P1: "1",
    CLBENCH_PRIME_P2: "1",
    CLBENCH_PRIME_P3: "1",
    CLBENCH_PRIME_P4: "1",
  }, async () => {
    try {
      installClBench(api);
      assert.equal(new LayeredComponents(join(root, "components")).current("skill", "method_loop"), undefined);

      const okSkill = await tools.get("reflect_component").execute("s1", {
        op: "define", kind: "skill", name: "basic_rule", body: "Check inputs.", summary: "L3 skill", scope: "run",
      });
      assert.equal(okSkill.isError, false, JSON.stringify(okSkill));

      const blockedL4 = await tools.get("reflect_component").execute("s2", {
        op: "define", kind: "skill", name: "meta_plan", body: "High level.", summary: "L4 skill", layer: "L4", scope: "run",
      });
      assert.equal(blockedL4.isError, true);

      const blockedOrch = await tools.get("reflect_component").execute("s3", {
        op: "define", kind: "orchestration", name: "sched", body: "adapt_every: 2", summary: "L5", scope: "run",
      });
      assert.equal(blockedOrch.isError, true);
    } finally {
      hooks.get("session_shutdown")?.();
    }
  });
});

test("A3 no_auto_binding skips automatic hooks while allowing manual tool calls and host guards", async () => {
  const root = mkdtempSync(join(tmpdir(), "lh-a3-"));
  const { api, tools, commands, hooks } = makeFakePi();
  await withEnv({
    CLBENCH_RUN_ROOT: root,
    CLBENCH_ABLATION_ARM: "no_auto_binding",
    CLBENCH_PRIME_P1: "1",
    CLBENCH_PRIME_P2: "1",
    CLBENCH_PRIME_P3: "1",
    CLBENCH_PRIME_P4: "1",
  }, async () => {
    try {
      installClBench(api);
      const pf = await tools.get("reflect_component").execute("t1", {
        op: "define", kind: "tool", name: "reject_all", role: "preflight",
        body: "def reject_all(args):\n    return {'ok': False, 'error': 'blocked_by_preflight'}",
        summary: "Preflight that would block", scope: "run",
      });
      assert.equal(pf.isError, false, JSON.stringify(pf));

      const dig = await tools.get("reflect_component").execute("t2", {
        op: "define", kind: "tool", name: "my_digest", role: "digest",
        body: "def my_digest(args):\n    return {'seen': True}",
        summary: "Digest tool", scope: "run",
      });
      assert.equal(dig.isError, false, JSON.stringify(dig));

      // Tool stays manually callable!
      const manual = await tools.get("my_digest").execute("m1", { args: { value: 1 } });
      assert.equal(manual.isError, false, JSON.stringify(manual));
      assert.match(JSON.stringify(manual), /seen/);

      // System prompt labels role-tagged tools as manual-only.
      const ctx = await hooks.get("before_agent_start")({ systemPrompt: "Task" }, {});
      assert.match(ctx.systemPrompt, /manual call only \(auto-binding disabled\)/);

      // On submit, agent preflight is SKIPPED (not blocking submission), while event is logged.
      appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 1, type: "input", task: { prompt: "go" } }) + "\n");
      await commands.get("_cognitive_sync").handler("1");
      const sub = await tools.get("submit_response").execute("sub1", { action: { answer: 1 } });
      assert.equal(sub.isError, undefined);
      assert.equal(sub.terminate, true);

      const processEvents = readJsonl(join(root, "process-evidence.jsonl"));
      assert.ok(processEvents.some(e => e.type === "auto_binding_skipped" && e.hook === "preflight"));
      assert.ok(processEvents.some(e => e.type === "auto_binding_skipped" && e.hook === "digest"));
    } finally {
      hooks.get("session_shutdown")?.();
    }
  });
});

test("A4 periodic_adaptation ignores event triggers and respects interval & maxReviews cap", async () => {
  const root = mkdtempSync(join(tmpdir(), "lh-a4-"));
  const { api, tools, commands, hooks } = makeFakePi();
  await withEnv({
    CLBENCH_RUN_ROOT: root,
    CLBENCH_ABLATION_ARM: "periodic_adaptation",
    CLBENCH_PERIODIC_EVERY_N: "2",
    CLBENCH_MAX_ADAPT_REVIEWS: "2",
    CLBENCH_PRIME_P1: "1",
    CLBENCH_PRIME_P2: "1",
    CLBENCH_PRIME_P3: "1",
    CLBENCH_PRIME_P4: "1",
  }, async () => {
    try {
      installClBench(api);
      // Even an author orchestration requesting adapt_on_failure cannot override lockPeriodic.
      await tools.get("reflect_component").execute("o1", {
        op: "define", kind: "orchestration", name: "eager", body: "adapt_every: 1\nadapt_on_failure: true", summary: "s", scope: "run",
      });
      const settle = async (seq: number, status = "rejected") => {
        const action = await tools.get("submit_response").execute(`a-${seq}`, { action: { answer: seq } });
        appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({
          sequence: seq, type: "receipt", receipt: { action_id: action.details.action_id, status, episode_complete: true, run_complete: false },
        }) + "\n");
        await commands.get("_cognitive_sync").handler(String(seq));
        return JSON.parse(readFileSync(join(root, `sync-${seq}.json`), "utf8"));
      };
      assert.equal((await settle(1, "rejected")).adapt_due, false); // boundary 1 skipped
      assert.equal((await settle(2, "executed")).adapt_due, true);  // boundary 2 due (#1)
      assert.equal((await settle(3, "rejected")).adapt_due, false); // boundary 3 skipped
      assert.equal((await settle(4, "executed")).adapt_due, true);  // boundary 4 due (#2)
      assert.equal((await settle(5, "rejected")).adapt_due, false); // boundary 5 skipped
      assert.equal((await settle(6, "executed")).adapt_due, false); // boundary 6 hits maxReviews cap

      const decisions = readJsonl(join(root, "orchestration-decisions.jsonl"));
      assert.equal(decisions[0].schedule_reason, "skipped_periodic_interval");
      assert.equal(decisions[1].schedule_reason, "periodic_due");
      assert.equal(decisions[3].schedule_reason, "periodic_due");
      assert.equal(decisions[5].schedule_reason, "skipped_max_reviews");
    } finally {
      hooks.get("session_shutdown")?.();
    }
  });
});

test("A5 rolling_summary replaces structured continuity with bounded FIFO summary", async () => {
  const root = mkdtempSync(join(tmpdir(), "lh-a5-"));
  const { api, tools, commands, hooks } = makeFakePi();
  await withEnv({
    CLBENCH_RUN_ROOT: root,
    CLBENCH_ABLATION_ARM: "rolling_summary",
    CLBENCH_CONTINUITY_MAX_CHARS: "260",
    CLBENCH_PRIME_P1: "1",
    CLBENCH_PRIME_P2: "1",
    CLBENCH_PRIME_P3: "1",
    CLBENCH_PRIME_P4: "1",
  }, async () => {
    try {
      installClBench(api);
      for (let i = 1; i <= 4; i++) {
        const inSeq = i * 2 - 1;
        const rcSeq = i * 2;
        appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({
          sequence: inSeq, type: "input", task: { prompt: `long prompt number ${i} ` + "x".repeat(120) },
        }) + "\n");
        await commands.get("_cognitive_sync").handler(String(inSeq));
        const sub = await tools.get("submit_response").execute(`r-${i}`, { action: { answer: i } });
        appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({
          sequence: rcSeq, type: "receipt", receipt: { action_id: sub.details.action_id, status: "executed", feedback: `done ${i}`, episode_complete: true, run_complete: false },
        }) + "\n");
        await commands.get("_cognitive_sync").handler(String(rcSeq));
      }
      const ctx = await hooks.get("before_agent_start")({ systemPrompt: "BASE" }, {});
      assert.match(ctx.systemPrompt, /\[Rolling Task Summary\]/);
      assert.doesNotMatch(ctx.systemPrompt, /continuity-state\.json/);
      const processEvents = readJsonl(join(root, "process-evidence.jsonl"));
      const delivery = processEvents.findLast((e: any) => e.type === "continuity_delivery");
      assert.equal(delivery.mode, "rolling_summary");
      assert.ok(delivery.chars <= 260, `expected <= 260 chars, got ${delivery.chars}`);
      assert.ok(existsSync(join(root, "rolling-summary.jsonl")));
    } finally {
      hooks.get("session_shutdown")?.();
    }
  });
});

test("RQ5 CLBENCH_LOCK_THINKING blocks agent effort overrides", async () => {
  const root = mkdtempSync(join(tmpdir(), "lh-rq5-"));
  const { api, tools, hooks } = makeFakePi();
  await withEnv({
    CLBENCH_RUN_ROOT: root,
    CLBENCH_LOCK_THINKING: "1",
    CLBENCH_PRIME_P3: "1",
  }, async () => {
    try {
      installClBench(api);
      const denied = await tools.get("reflect_component").execute("e1", {
        op: "define", kind: "orchestration", name: "try_high",
        body: JSON.stringify({ policy: { controls: { effort: "high" } } }),
        summary: "Attempt self effort mutation", scope: "run",
      });
      assert.equal(denied.isError, true);
      assert.match(denied.content[0].text, /effort is locked/);

      const allowed = await tools.get("reflect_component").execute("e2", {
        op: "define", kind: "orchestration", name: "try_phase",
        body: JSON.stringify({ policy: { controls: { phase: "REFRAME" } } }),
        summary: "Non-effort control allowed", scope: "run",
      });
      assert.equal(allowed.isError, false, JSON.stringify(allowed));
    } finally {
      hooks.get("session_shutdown")?.();
    }
  });
});


test("CLBench full arm uses on_events cadence (milestone every 10), not adapt_every=1", async () => {
  const root = mkdtempSync(join(tmpdir(), "lh-f-cadence-"));
  const { api, tools, commands, hooks } = makeFakePi();
  await withEnv({
    CLBENCH_RUN_ROOT: root,
    CLBENCH_ABLATION_ARM: "full",
    CLBENCH_EVOLUTION: "1",
    CLBENCH_MILESTONE_EVERY_N: "10",
    CLBENCH_MILESTONE_REQUIRES_SCORED_FEEDBACK: "0",
    CLBENCH_PRIME_P1: "1",
    CLBENCH_PRIME_P2: "1",
    CLBENCH_PRIME_P3: "1",
    CLBENCH_PRIME_P4: "1",
  }, async () => {
    try {
      installClBench(api);
      const settle = async (seq: number, status: string) => {
        const action = await tools.get("submit_response").execute(`a-${seq}`, { action: { answer: seq } });
        appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({
          sequence: seq, type: "receipt",
          receipt: { action_id: action.details.action_id, status, episode_complete: true, run_complete: false },
        }) + "\n");
        await commands.get("_cognitive_sync").handler(String(seq));
        return JSON.parse(readFileSync(join(root, `sync-${seq}.json`), "utf8"));
      };
      // Valid units with no milestone must NOT trigger ADAPT on every boundary.
      for (let seq = 1; seq <= 8; seq++) {
        const sync = await settle(seq, "executed");
        assert.equal(sync.adapt_due, false, `unexpected adapt_due at boundary ${seq}`);
      }
      // boundary 10 hits milestoneEveryN=10.
      for (let seq = 9; seq <= 10; seq++) {
        const sync = await settle(seq, "executed");
        if (seq === 10) assert.equal(sync.adapt_due, true);
      }
    } finally {
      hooks.get("session_shutdown")?.();
    }
  });
});

test("CLBench full arm: warmup filters milestone, tool_error triggers review within cooldown, unified review at milestone", async () => {
  const root = mkdtempSync(join(tmpdir(), "lh-f-signals-"));
  const { api, tools, commands, hooks } = makeFakePi();
  await withEnv({
    CLBENCH_RUN_ROOT: root,
    CLBENCH_ABLATION_ARM: "full",
    CLBENCH_EVOLUTION: "1",
    CLBENCH_MILESTONE_EVERY_N: "2",
    CLBENCH_MILESTONE_REQUIRES_SCORED_FEEDBACK: "0",
    CLBENCH_WARMUP_UNITS: "3",
    CLBENCH_EVENT_COOLDOWN: "5",
    CLBENCH_STRATEGY_EVERY_N: "6",
    CLBENCH_PRIME_P1: "1",
    CLBENCH_PRIME_P2: "1",
    CLBENCH_PRIME_P3: "1",
    CLBENCH_PRIME_P4: "1",
  }, async () => {
    try {
      installClBench(api);
      let seq = 0;
      const settle = async (status = "executed", failedTool = false) => {
        seq += 1;
        appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: seq, type: "input", task: { prompt: `task ${seq}` } }) + "\n");
        await commands.get("_cognitive_sync").handler(String(seq));
        if (failedTool) {
          appendFileSync(join(root, "process-evidence.jsonl"), JSON.stringify({
            sequence: seq, actor: "task", type: "tool", tool: "python", ok: false, input_sequence: seq,
          }) + "\n");
        }
        const action = await tools.get("submit_response").execute(`a-${seq}`, { action: { answer: seq } });
        seq += 1;
        appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({
          sequence: seq, type: "receipt",
          receipt: { action_id: action.details.action_id, status, episode_complete: true, run_complete: false },
        }) + "\n");
        await commands.get("_cognitive_sync").handler(String(seq));
        return JSON.parse(readFileSync(join(root, `sync-${seq}.json`), "utf8"));
      };
      // boundaries 1..2: milestone at 2 is suppressed by warmupUnits=3
      assert.equal((await settle()).adapt_due, false);
      assert.equal((await settle()).adapt_due, false);
      // boundary 3: failed task tool inside warmup still triggers tool_error
      const s3 = await settle("executed", true);
      assert.equal(s3.adapt_due, true);
      assert.ok((s3.trigger_signals ?? []).includes("tool_error"));
      // boundary 4: milestone due (outside warmup); under tesla native semantics immediate tool_error still fires at boundary 5
      const s4 = await settle();
      assert.equal(s4.adapt_due, true);
      assert.ok((s4.trigger_signals ?? []).includes("milestone"));
      const s5 = await settle("executed", true);
      assert.equal(s5.adapt_due, true);
      assert.ok((s5.trigger_signals ?? []).includes("tool_error"));
      // boundary 6: milestone due; under tesla's default unified review the single L1-L5 pass runs
      const s6 = await settle();
      assert.equal(s6.adapt_due, true);
      assert.equal(s6.reflect_track, "unified");
      assert.notEqual(s6.extra_strategy_pass, true);
    } finally {
      hooks.get("session_shutdown")?.();
    }
  });
});

test("A4 periodic_adaptation CL arm uses periodicEveryN default 8 and maxRounds 4", async () => {
  const root = mkdtempSync(join(tmpdir(), "lh-a4-defaults-"));
  const { api, tools, commands, hooks } = makeFakePi();
  await withEnv({
    CLBENCH_RUN_ROOT: root,
    CLBENCH_ABLATION_ARM: "periodic_adaptation",
    CLBENCH_PERIODIC_EVERY_N: undefined,
    CLBENCH_ADAPT_MAX_ROUNDS: undefined,
    CLBENCH_STRATEGY_EVERY_N: undefined,
    CLBENCH_PRIME_P1: "1",
    CLBENCH_PRIME_P2: "1",
    CLBENCH_PRIME_P3: "1",
    CLBENCH_PRIME_P4: "1",
  }, async () => {
    try {
      installClBench(api);
      let seq = 0;
      const settle = async () => {
        seq += 1;
        appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: seq, type: "input", task: { prompt: `task ${seq}` } }) + "\n");
        await commands.get("_cognitive_sync").handler(String(seq));
        const action = await tools.get("submit_response").execute(`a-${seq}`, { action: { answer: seq } });
        seq += 1;
        appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({
          sequence: seq, type: "receipt",
          receipt: { action_id: action.details.action_id, status: "executed", episode_complete: true, run_complete: false },
        }) + "\n");
        await commands.get("_cognitive_sync").handler(String(seq));
        return JSON.parse(readFileSync(join(root, `sync-${seq}.json`), "utf8"));
      };
      for (let i = 1; i <= 7; i++) assert.equal((await settle()).adapt_due, false, `unexpected due at boundary ${i}`);
      const s8 = await settle();
      assert.equal(s8.adapt_due, true);
      const decisions = readJsonl(join(root, "orchestration-decisions.jsonl"));
      const dueDecision = decisions.find((d: any) => d.adapt_due === true);
      assert.equal(dueDecision.policy.adapt_rounds, 4);
      assert.equal(dueDecision.schedule_reason, "periodic_due");
    } finally {
      hooks.get("session_shutdown")?.();
    }
  });
});

test("CLBench defaults to pure_meta neutral path when CLBENCH_ABLATION_ARM is unset or pure_meta", async () => {
  for (const armEnv of [undefined, "pure_meta"]) {
    const root = mkdtempSync(join(tmpdir(), "lh-cl-default-"));
    const { api, tools, commands, hooks } = makeFakePi();
    await withEnv({
      CLBENCH_RUN_ROOT: root,
      CLBENCH_ABLATION_ARM: armEnv,
      CLBENCH_EVOLUTION: "1",
      CLBENCH_EVOLUTION_MODE: undefined,
      CLBENCH_EVOLUTION_POLICY_MODE: undefined,
      CLBENCH_STARTER_PACK: undefined,
      CLBENCH_PERIODIC_EVERY_N: undefined,
      CLBENCH_PRIME_P1: "1",
      CLBENCH_PRIME_P2: "1",
      CLBENCH_PRIME_P3: "1",
      CLBENCH_PRIME_P4: "1",
    }, async () => {
      try {
        installClBench(api);
        const action = await tools.get("submit_response").execute("a-1", { action: { answer: 1 } });
        appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({
          sequence: 1, type: "receipt",
          receipt: { action_id: action.details.action_id, status: "rejected", episode_complete: true, run_complete: false },
        }) + "\n");
        await commands.get("_cognitive_sync").handler("1");
        const sync = JSON.parse(readFileSync(join(root, "sync-1.json"), "utf8"));
        assert.equal(sync.adapt_due, false, `unexpected heuristic adapt_due for arm=${String(armEnv)}`);
        assert.equal(existsSync(join(root, "evolution-policy-state.json")), false, "default/pure_meta must not enable MWLE");
        const started = await hooks.get("before_agent_start")({ systemPrompt: "BASE" }, {});
        assert.match(started.systemPrompt, /^BASE/);
        // Was asserted through the ADAPT handoff, which no longer belongs to the Starter Pack: it
        // carries only the review's own note and changes, so gating it denied these very arms any
        // channel for a review's conclusions (G-V1). The Starter Pack proper is witnessed by the
        // guidance layer, which is what "pure_meta hygiene" is about in the first place. The brief is
        // delivered as a message rather than prompt text, so it is checked there and not by a
        // substring of systemPrompt, which would hold whatever the gate did.
        assert.equal(started.message, undefined, "default/pure_meta must not deliver the Starter Pack decision brief");
        assert.equal(tools.has("orient_next_step"), false, "default/pure_meta must not register the Starter Pack orientation tool");
      } finally {
        hooks.get("session_shutdown")?.();
      }
    });
  }
});
