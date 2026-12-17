import assert from "node:assert/strict";
import { mkdirSync as mkdirSyncFs, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { advanceDomainTrial } from "../packages/cognitive-harness/src/domain_trial.ts";
import * as core from "../packages/cognitive-harness/src/index.ts";
import { EpisodeStore } from "../packages/cognitive-harness/src/episodic_store.ts";
import { FrontierPiAdapter, type FrontierPiConfig } from "../integrations/frontier_engineering/pi_extension.ts";

test("shared trial settles scored, failed, and unscored domain units", () => {
  const base = { source: { kind: "orchestration" as const, name: "policy", version: 2 }, parentVersion: 1, remaining: 2, deltas: [] };
  assert.equal(advanceDomainTrial(advanceDomainTrial(base, { valid: true, failures: 0, contradictions: 0, costCalls: 0 }).trial,
    { valid: true, failures: 0, contradictions: 0, costCalls: 0 }).verdict, "inconclusive");
  assert.equal(advanceDomainTrial({ ...base, baseline: 1 }, { valid: true, progress: 0.5, failures: 0, contradictions: 0, costCalls: 0 }).trial.remaining, 1);
  assert.equal(advanceDomainTrial(advanceDomainTrial({ ...base, baseline: 1 }, { valid: false, failures: 1, contradictions: 0, costCalls: 0 }).trial,
    { valid: false, failures: 1, contradictions: 0, costCalls: 0 }).verdict, "rolled_back");
  const improved = advanceDomainTrial({ ...base, baseline: 1 },
    { valid: true, progress: 1.1, failures: 0, contradictions: 0, costCalls: 0 }).trial;
  assert.equal(advanceDomainTrial(improved,
    { valid: true, progress: 0.6, failures: 0, contradictions: 0, costCalls: 0 }).verdict, "promoted");
  assert.equal(advanceDomainTrial(advanceDomainTrial({ ...base, baseline: 1 },
    { valid: true, progress: 0.7, failures: 0, contradictions: 0, costCalls: 0 }).trial,
    { valid: true, progress: 0.8, failures: 0, contradictions: 0, costCalls: 0 }).verdict, "rolled_back");
});

test("kernel adapter folds authoritative receipts into persistent continuity", () => {
  const root = mkdtempSync(join(tmpdir(), "kernel-runtime-"));
  const adapter: core.DomainAdapter = {
    domainId: "toy",
    describe: () => ({ taskPrompt: "transform values", nativeTools: [], unitName: "item", budgets: {} }),
    onInput: raw => [{ unitId: 1, actor: "system", kind: "input", payload: { goalSummary: String(raw) } }],
    onReceipt: raw => [{ unitId: 1, actor: "system", kind: "receipt", provenance: "evaluator", payload: { valid: raw === true } }],
    closeUnit: raw => ({ unitId: 1, valid: raw === true, done: true, failures: raw === true ? 0 : 1, provenance: "evaluator", summary: "settled" }),
  };
  const system = core.createSelfEvolutionSystem({ adapter, runDir: root });
  system.input("current goal");
  system.receipt(false);
  assert.equal(system.continuity.snapshot().operational.latestAuthoritativeOutcome?.valid, false);
  assert.equal(system.close(true).valid, true);
  assert.equal(system.log.list().at(-1)?.kind, "unit_outcome");
  assert.equal(system.continuity.snapshot().operational.latestFailure, undefined);
  const restored = core.createSelfEvolutionSystem({ adapter, runDir: root });
  assert.equal(restored.continuity.snapshot().operational.goalSummary, "current goal");
  assert.equal(restored.log.list().length, 3);
});

test("kernel publication and unit settlement drive component rollback", async () => {
  const root = mkdtempSync(join(tmpdir(), "kernel-lifecycle-"));
  const adapter: core.DomainAdapter = {
    domainId: "toy", describe: () => ({ taskPrompt: "transform", nativeTools: [], unitName: "item", budgets: {} }),
    onInput: () => [], onReceipt: () => [],
    closeUnit: raw => ({ unitId: Number(raw), valid: false, done: false, failures: 1, provenance: "evaluator", summary: "invalid" }),
  };
  const system = core.createSelfEvolutionSystem({ adapter, runDir: root });
  await system.publish({ kind: "prompt", name: "method", body: "Use verified values", scope: "run" });
  await system.publish({ kind: "prompt", name: "method", body: "Use guessed values", scope: "run" });
  system.close(1);
  system.close(2);
  assert.equal(system.store.current("prompt", "method")?.body, "Use verified values");
  assert.equal(system.log.list().filter(event => event.kind === "publication").length, 2);
  assert.equal(system.log.list().filter(event => event.kind === "trial").at(-1)?.payload.verdict, "rolled_back");
});

test("kernel records no-evidence trial expiration as inconclusive without promoting", async () => {
  const root = mkdtempSync(join(tmpdir(), "kernel-inconclusive-"));
  const adapter: core.DomainAdapter = {
    domainId: "toy", describe: () => ({ taskPrompt: "transform", nativeTools: [], unitName: "item", budgets: {} }),
    onInput: () => [], onReceipt: () => [],
    closeUnit: raw => ({ unitId: Number(raw), valid: false, done: false, failures: 0, provenance: "host", summary: "unscored" }),
  };
  const system = core.createSelfEvolutionSystem({ adapter, runDir: root });
  await system.publish({ kind: "prompt", name: "method", body: "candidate", scope: "run" });
  system.close(1);
  system.close(2);
  system.close(3);
  assert.equal(system.log.list().filter(event => event.kind === "trial").at(-1)?.payload.verdict, "inconclusive");
  assert.equal(system.store.current("prompt", "method")?.status, "probation");
});

test("host lifecycle activates policies at batch boundaries and enforces their settlement", async () => {
  const handlers: Record<string, any> = {};
  const host = {
    registerTools: (tools: any[]) => { handlers.tools = tools; },
    onContext: (handler: any) => { handlers.context = handler; },
    onBeforeTool: (handler: any) => { handlers.before = handler; },
    onToolsCompleted: (handler: any) => { handlers.completed = handler; },
    onBeforeSettle: (handler: any) => { handlers.settle = handler; },
    callModelForReview: async () => { throw new Error("in_task must not call review"); },
  };
  const adapter: core.DomainAdapter = {
    domainId: "toy", describe: () => ({ taskPrompt: "transform", nativeTools: [], unitName: "item", budgets: {} }),
    onInput: () => [], onReceipt: () => [],
    closeUnit: raw => ({ unitId: Number(raw), valid: true, done: true, failures: 0, provenance: "evaluator", summary: "ok" }),
  };
  const root = mkdtempSync(join(tmpdir(), "kernel-host-"));
  const system = core.createSelfEvolutionSystem({ adapter, host, runDir: root });
  await system.publish({ kind: "prompt", name: "method", body: "Check values", scope: "run" });
  assert.equal(system.trials.current(), undefined);
  await system.publish({ kind: "orchestration", name: "scheduler", scope: "run", body:
    '// loop-policy-ts-v1\nimport type {PolicyResult} from "@harness/orchestration";\nexport function initialState() { return null; }\nexport function reduce():PolicyResult { return {state:null, policy: {use: {}, flow: {onSettle: "stop"}, evolution: {mode: "in_task"}}}; }' });
  await handlers.completed({ id: 1 });
  assert.equal(await handlers.settle({ id: 2 }), "stop");
  const context = await handlers.context({ messages: [] });
  assert.match(context.systemPrompt, /Check values/);
  const injectedPrompt = system.log.list().filter(event => event.kind === "receipt" && event.payload.injected === true);
  assert.equal(injectedPrompt.length, 1);
  assert.equal((injectedPrompt[0].payload.component as any).name, "method");
  assert.equal(injectedPrompt[0].payload.intervention, true);
  assert.equal((system.close(system.continuity.snapshot().unitId).domainFacts?.components as any[]).find(item => item.name === "method")?.interventions, 1);
  assert.ok(handlers.tools.some((tool: any) => tool.name === "reflect_component"));
  const restored = core.createSelfEvolutionSystem({ adapter, runDir: root });
  assert.equal(restored.trials.current()?.name, "scheduler");
});

test("shared input and receipt hooks run exact digests and isolate verified counterexamples", async () => {
  const root = mkdtempSync(join(tmpdir(), "kernel-hooks-"));
  const limits = core.taskPythonLimits({ timeout_ms: 3000 });
  const kernel = new core.PythonKernel({ format: core.TASK_PYTHON_FORMAT, source: core.workspacePythonSource(),
    limits, effective_limits: limits, runtime: core.taskPythonRuntimeIdentity() });
  const adapter: core.DomainAdapter = {
    domainId: "toy", describe: () => ({ taskPrompt: "transform", nativeTools: [], unitName: "item", budgets: {} }),
    onInput: raw => [{ unitId: 1, actor: "system", kind: "input", payload: { goalSummary: String(raw) } }],
    onReceipt: () => [{ unitId: 1, actor: "system", kind: "receipt", provenance: "evaluator", payload: { valid: false, summary: "negative witness" } }],
    closeUnit: () => ({ unitId: 1, valid: false, done: false, failures: 1, provenance: "evaluator", summary: "negative witness" }),
  };
  const system = core.createSelfEvolutionSystem({ adapter, runDir: root, runTool: async (item, args) => {
    const result = (await kernel.run({ invoke: { name: item.name, source: item.body, args } }, async () => ({ error: "host access disabled" }))).result;
    if (result.error) throw Error(result.error);
    return result.value;
  } });
  try {
    const digest = await system.publish({ kind: "tool", name: "digest", scope: "run", layer: "L2",
      body: 'def digest(args):\n    return {"remembered": args["raw"]}', host: { auto_scope: { role: "digest" } } });
    await system.publish({ kind: "tool", name: "check", scope: "run",
      body: 'def check(args):\n    return {"status": "counterexample", "witness": "negative witness"}' });
    await system.publish({ kind: "memory", name: "claim", scope: "run", body: "all values are positive", verify: { rule: "check:tool:check" } });
    system.activate();
    await system.input("fresh value");
    assert.deepEqual(JSON.parse(system.continuity.snapshot().operational.digests[0]?.output ?? "{}"), { remembered: "fresh value" });
    assert.ok(system.log.list().some(event => event.kind === "bound_use" && (event.payload.component as any)?.hash === digest.hash));
    await system.receipt(false);
    assert.equal(system.store.current("memory", "claim")?.status, "contradicted");
    assert.equal(system.diagnostics().epistemicGaps.contradictedComponents.length, 1);
    assert.match(system.continuity.anchors(), /negative witness/);
    assert.equal(system.live().some(item => item.kind === "memory" && item.name === "claim"), false);
  } finally { kernel.close(); }
});

test("automatic preflight binds the exact tool and obeys the L5 working set", async () => {
  const limits = core.taskPythonLimits({ timeout_ms: 3000 });
  const kernel = new core.PythonKernel({ format: core.TASK_PYTHON_FORMAT, source: core.workspacePythonSource(),
    limits, effective_limits: limits, runtime: core.taskPythonRuntimeIdentity() });
  let before: any;
  const adapter: core.DomainAdapter = { domainId: "toy",
    describe: () => ({ taskPrompt: "transform", nativeTools: ["submit"], unitName: "item", budgets: {} }),
    onInput: () => [], onReceipt: () => [],
    closeUnit: () => ({ unitId: 1, valid: true, done: true, failures: 0, provenance: "evaluator", summary: "ok" }) };
  const system = core.createSelfEvolutionSystem({ adapter, runDir: mkdtempSync(join(tmpdir(), "kernel-preflight-")),
    host: { registerTools() {}, onContext() {}, onBeforeTool: handler => { before = handler; }, onToolsCompleted() {}, onBeforeSettle() {},
      callModelForReview: async () => { throw Error("no reviews expected"); } },
    runTool: async (item, args) => {
      const result = (await kernel.run({ invoke: { name: item.name, source: item.body, args } }, async () => ({ error: "host disabled" }))).result;
      if (result.error) throw Error(result.error);
      return result.value;
    } });
  try {
    const guard = await system.publish({ kind: "tool", name: "guard", scope: "run", layer: "L4",
      host: { auto_scope: { role: "preflight" } }, body: 'def guard(args):\n    return {"ok": args["value"] >= 0, "reason": "negative value"}' });
    system.activate();
    assert.deepEqual(await before({ name: "submit", args: { value: -1 } }), { block: true, reason: "negative value" });
    assert.equal(await before({ name: "submit", args: { value: 1 } }), undefined);
    assert.equal(system.log.list().filter(event => event.kind === "bound_use" && (event.payload.component as any)?.hash === guard.hash).length, 2);
    await system.publish({ kind: "orchestration", name: "selection", scope: "run", body:
      '// loop-policy-ts-v1\nimport type {PolicyResult} from "@harness/orchestration";\nexport function initialState(){return null;}\nexport function reduce():PolicyResult{return {state:null,policy:{use:{tools:{componentAllow:[]}},flow:{onSettle:"inherit"},evolution:{mode:"in_task"}}};}' });
    await system.toolsCompleted({ id: 1 });
    assert.equal(await before({ name: "submit", args: { value: -1 } }), undefined);
    assert.equal(system.log.list().filter(event => event.kind === "bound_use").length, 2);
    await system.publish({ kind: "orchestration", name: "selection", scope: "run", body:
      '// loop-policy-ts-v1\nimport type {PolicyResult} from "@harness/orchestration";\nexport function initialState(){return null;}\nexport function reduce():PolicyResult{return {state:null,policy:{use:{},guards:{preflightTools:["guard"]},flow:{onSettle:"inherit"},evolution:{mode:"in_task"}}};}' });
    await system.toolsCompleted({ id: 2 });
    await system.publish({ kind: "tool", name: "guard", scope: "run", body: 'def guard(args):\n    return {"ok": False, "reason": "revised guard"}' });
    const stale = await before({ name: "submit", args: { value: 1 } });
    assert.equal(stale?.block, true);
    const attempt = system.log.list().filter(event => event.kind === "bound_use").at(-1);
    assert.equal(attempt?.payload.ok, false);
  } finally { kernel.close(); }
});

test("shared episode index remains bounded and preserves source references", () => {
  const file = join(mkdtempSync(join(tmpdir(), "episodes-")), "index.json");
  const store = new EpisodeStore(file, 8);
  for (let n = 1; n <= 25; n++) store.append({ sequence: n, inputSequence: 2*n-1, receiptSequence: 2*n,
    input: `input ${n}`, receipt: `receipt ${n}`, outcome: "executed", important: false });
  store.append({ sequence: 25, inputSequence: 49, receiptSequence: 50, input: "duplicate", receipt: "duplicate", outcome: "executed", important: false });
  assert.equal(store.list().length, 8);
  assert.equal(new EpisodeStore(file, 8).list().at(-1)?.receiptSequence, 50);
  assert.match(store.render(800), /receipt@50/);
  assert.ok(readFileSync(file, "utf8").length < 3000);
});

/** The receiver emits receipts flat ({sequence, type, ...receipt}) while the
 *  synthetic fixtures wrap them ({receipt: {...}}). The Frontier adapter must
 *  read both shapes the same so the kernel folds each unit's real outcome. */
test("frontier adapter reads flat and wrapped receipts identically", () => {
  const root = mkdtempSync(join(tmpdir(), "frontier-adapter-"));
  const config: FrontierPiConfig = { root, workspace_root: join(root, "ws"), task_files: join(root, "task_files"),
    archive: join(root, ".archive"), harness_tools: join(root, ".harness_tools"), output_dir: join(root, "out"),
    target_name: "x.py", task_prompt: "task", candidate_ids: [], max_turns_per_iteration: 5, evolution_arm: "full",
    export_tools_dir: join(root, ".harness_tools"), advisory_trials: false, trial_window: 3,
    enable_python_tool: true, enable_codemode: true };
  const adapter = new FrontierPiAdapter(config);
  const ok = { iteration: 2, status: "executed", valid: true, score: 0.7, sha256: "abc", summary: "improved",
    evaluation_source: "frontier_evaluator", class_name: "x" };
  const wrapped = { iteration: 2, feedback: ok };
  const bad = { iteration: 3, status: "rejected", valid: false, diagnostic: "ValueError: bad output",
    evaluation_source: "frontier_evaluator" };
  assert.equal(adapter.onInput({ iteration: 2, task: { prompt: "p" } })[0].unitId, 2);
  for (const raw of [ok, wrapped]) {
    const events = adapter.onReceipt(raw);
    assert.equal(events.length, 1);
    assert.equal(events[0].unitId, 2);
    assert.equal(events[0].provenance, "evaluator");
    assert.equal(events[0].payload.status, "executed");
    assert.equal(events[0].payload.score, 0.7);
    assert.equal(events[0].payload.summary, "improved");
    const outcome = adapter.closeUnit(raw);
    assert.equal(outcome.unitId, 2);
    assert.equal(outcome.valid, true);
    assert.equal(outcome.provenance, "evaluator");
    assert.equal(outcome.score, 0.7);
    assert.equal(outcome.artifactHash, "abc");
    assert.equal(outcome.failureSignature, undefined);
  }
  for (const raw of [bad, { iteration: 3, feedback: bad }]) {
    const events = adapter.onReceipt(raw);
    assert.equal(events[0].unitId, 3);
    assert.equal(events[0].payload.status, "rejected");
    const outcome = adapter.closeUnit(raw);
    assert.equal(outcome.unitId, 3);
    assert.equal(outcome.valid, false);
    assert.equal(outcome.failures, 1);
    assert.equal(outcome.provenance, "evaluator");
    assert.match(String(outcome.failureSignature), /ValueError/);
  }
  // Full-chain through the kernel: events from the adapter settle unit 2,
  // not unit 1 (which the old default-to-1 bug produced).
  const system = core.createSelfEvolutionSystem({ adapter, runDir: root });
  system.input({ iteration: 2, task: { prompt: "p" } });
  system.receipt(ok);
  system.close(ok);
  const outcomes = system.log.list().filter(event => event.kind === "unit_outcome");
  assert.equal(outcomes.at(-1)?.unitId, 2);
  assert.equal(outcomes.at(-1)?.payload.valid, true);
  assert.equal(system.continuity.snapshot().operational.latestAuthoritativeOutcome?.valid, true);
  // Regression guard (B1): when iteration is omitted from receipt/close, reuse currentUnit rather than incrementing.
  const noIterAdapter = new FrontierPiAdapter(config);
  assert.equal(noIterAdapter.onInput({ task: { prompt: "p" } })[0].unitId, 1);
  assert.equal(noIterAdapter.onReceipt({ valid: true, score: 1 })[0].unitId, 1);
  assert.equal(noIterAdapter.closeUnit({ valid: true, score: 1 }).unitId, 1);
});

test("Frontier stops direct whole-filesystem searches and points to staged inputs", async () => {
  const { buildWorkspacePolicy, syncFrontierEnv } = await import("../integrations/frontier_engineering/pi_extension.ts");
  const prevRoot = process.env.FRONTIER_ENGINEERING_ROOT;
  delete process.env.FRONTIER_ENGINEERING_ROOT;
  try {
    const policy = buildWorkspacePolicy({ workspace_root: "ws", output_dir: "out" } as FrontierPiConfig);
    assert.match(String(policy.runtimeEnvHint ?? ""), /FRONTIER_STATE_FILE.*FRONTIER_LAST_EVAL_JSON.*FRONTIER_ENGINEERING_ROOT/);
    const check = (command: string) => policy.onBeforeToolCall!({ toolName: "bash", input: { command } });
    for (const command of [
      "find / -name benchmark_instances.json",
      'echo start; /usr/bin/find -L "/" -name input.json',
      "find .. -name benchmark_instances.json",
      "find /home -name benchmark_instances.json",
      "find ~ -name benchmark_instances.json",
    ]) {
      assert.match(check(command)?.reason ?? "", /find \.\/task_files/);
    }
    assert.equal(check("find ./task_files -name benchmark_instances.json"), undefined);
    assert.equal(check("find . -name '*.py'"), undefined);
    assert.equal(check("python compare.py"), undefined);
    // syncFrontierEnv updates safe FRONTIER_* variables while refusing secrets and FRONTIER_PI_CONFIG.
    syncFrontierEnv({
      runtime_env: {
        FRONTIER_ITERATION: "3",
        FRONTIER_LAST_EVAL_JSON: '{"valid":true,"score":95.5}',
        FRONTIER_API_KEY: "should-not-set",
        FRONTIER_PI_CONFIG: "should-not-overwrite",
        OTHER_VAR: "ignored",
      },
    } as FrontierPiConfig);
    assert.equal(process.env.FRONTIER_ITERATION, "3");
    assert.equal(process.env.FRONTIER_LAST_EVAL_JSON, '{"valid":true,"score":95.5}');
    assert.equal(process.env.FRONTIER_API_KEY, undefined);
    assert.equal(process.env.OTHER_VAR, undefined);
  } finally {
    delete process.env.FRONTIER_ITERATION;
    delete process.env.FRONTIER_LAST_EVAL_JSON;
    if (prevRoot !== undefined) process.env.FRONTIER_ENGINEERING_ROOT = prevRoot;
  }
});

test("Frontier policy accepts keep_draft/latest parents and a bounded unitTurnBudget", async () => {
  const { validateFrontierPiControls } = await import("../integrations/frontier_engineering/pi_extension.ts");
  assert.doesNotThrow(() => validateFrontierPiControls({
    parentSelection: "keep_draft", unitTurnBudget: 3, phase: "EXPLORE", allowConsult: true,
  }, null, []));
  assert.doesNotThrow(() => validateFrontierPiControls({ parentSelection: "latest", unitTurnBudget: 1 }, null, []));
  assert.doesNotThrow(() => validateFrontierPiControls({ unitTurnBudget: 2 }, ["checker"], ["cand-a"]));
  for (const bad of [
    { unitTurnBudget: 0 }, { unitTurnBudget: 0.5 }, { unitTurnBudget: 1.5 },
    { unitTurnBudget: "3" }, { unitTurnBudget: Number.NaN }, { unitTurnBudget: -1 },
    { parentSelection: "workspace" }, { parentSelection: 3 },
  ]) {
    assert.throws(() => validateFrontierPiControls(bad, null, []), /invalid Frontier policy controls/, JSON.stringify(bad));
  }
  const adapter = new FrontierPiAdapter({ root: mkdtempSync(join(tmpdir(), "frontier-budget-")), workspace_root: "ws",
    task_files: "task_files", archive: ".archive", harness_tools: ".harness_tools", output_dir: "out",
    target_name: "x.py", task_prompt: "task", candidate_ids: [], max_turns_per_iteration: 5, evolution_arm: "full",
    export_tools_dir: ".harness_tools", advisory_trials: false, trial_window: 3, enable_python_tool: true,
    enable_codemode: true });
  assert.ok(adapter.describe().wiredControlKeys?.includes("unitTurnBudget"));
});

test("submit_candidate accepts a workspace draft path with an exact content hash and rejects protected paths", async () => {
  const { installFrontierPi } = await import("../integrations/frontier_engineering/pi_extension.ts");
  const { createHash } = await import("node:crypto");
  const root = mkdtempSync(join(tmpdir(), "frontier-draft-"));
  const workspaceRoot = join(root, "ws");
  const archive = join(root, "archive");
  const taskFiles = join(root, "task_files");
  const harnessTools = join(root, "harness_tools");
  const outputDir = join(root, "out");
  for (const dir of [workspaceRoot, archive, taskFiles, harnessTools, outputDir]) mkdirSyncFs(dir, { recursive: true });
  writeFileSync(join(workspaceRoot, "x.py"), "def solve():\n    return 0\n");
  writeFileSync(join(workspaceRoot, "draft_v2.py"), "def solve():\n    return 42\n");
  writeFileSync(join(archive, "best.py"), "def solve():\n    return 1\n");
  writeFileSync(join(taskFiles, "spec.txt"), "spec");
  writeFileSync(join(harnessTools, "local.py"), "print(1)");
  writeFileSync(join(outputDir, "notes.txt"), "notes");
  const register: Array<{ name: string; execute: any }> = [];
  const pi: any = { registerTool: (t: any) => register.push(t), on: () => {}, registerCommand: () => {} };
  installFrontierPi(pi, { root, workspace_root: workspaceRoot, task_files: taskFiles, archive, harness_tools: harnessTools,
    output_dir: outputDir, target_name: "x.py", task_prompt: "task", candidate_ids: [], max_turns_per_iteration: 5,
    evolution_arm: "full", export_tools_dir: join(workspaceRoot, ".harness_tools"), advisory_trials: false,
    trial_window: 3, enable_python_tool: true, enable_codemode: true });
  const submit = register.find(t => t.name === "submit_candidate")!;
  assert.ok(submit, "submit_candidate tool must be registered");
  const draftCode = "def solve():\n    return 42\n";
  const ok = await submit.execute("c1", { path: join(workspaceRoot, "draft_v2.py"), decision: "try 42" });
  assert.equal(Boolean(ok.isError), false, JSON.stringify(ok));
  assert.equal(ok.terminate, true);
  assert.equal(ok.details.frontier_pi_candidate.path, join(workspaceRoot, "draft_v2.py"));
  assert.equal(ok.details.frontier_pi_candidate.code, draftCode);
  assert.equal(ok.details.frontier_pi_candidate.sha256, createHash("sha256").update(Buffer.from(draftCode, "utf8")).digest("hex"));

  // Secondary host: relative workspace paths, the default target, and rejection of protected paths.
  const register2: Array<{ name: string; execute: any }> = [];
  const pi2: any = { registerTool: (t: any) => register2.push(t), on: () => {}, registerCommand: () => {} };
  installFrontierPi(pi2, { root, workspace_root: workspaceRoot, task_files: taskFiles, archive, harness_tools: harnessTools,
    output_dir: outputDir, target_name: "x.py", task_prompt: "task", candidate_ids: [], max_turns_per_iteration: 5,
    evolution_arm: "full", export_tools_dir: join(workspaceRoot, ".harness_tools"), advisory_trials: false,
    trial_window: 3, enable_python_tool: true, enable_codemode: true });
  const submit2 = register2.find(t => t.name === "submit_candidate")!;
  const rel = await submit2.execute("r1", { path: "draft_v2.py" });
  assert.equal(Boolean(rel.isError), false, JSON.stringify(rel));
  assert.equal(rel.details.frontier_pi_candidate.path, join(workspaceRoot, "draft_v2.py"));
  assert.equal(rel.details.frontier_pi_candidate.sha256, createHash("sha256").update(Buffer.from(draftCode, "utf8")).digest("hex"));
  // The same relative path without a pending action would be blocked as a duplicate of an evaluated hash;
  // here there is no evaluated hash, so a fresh host accepts it and the default path reads the workspace target.
  const register3: Array<{ name: string; execute: any }> = [];
  const pi3: any = { registerTool: (t: any) => register3.push(t), on: () => {}, registerCommand: () => {} };
  installFrontierPi(pi3, { root, workspace_root: workspaceRoot, task_files: taskFiles, archive, harness_tools: harnessTools,
    output_dir: outputDir, target_name: "x.py", task_prompt: "task", candidate_ids: [], max_turns_per_iteration: 5,
    evolution_arm: "full", export_tools_dir: join(workspaceRoot, ".harness_tools"), advisory_trials: false,
    trial_window: 3, enable_python_tool: true, enable_codemode: true });
  const submit3 = register3.find(t => t.name === "submit_candidate")!;
  const target = await submit3.execute("d1", {});
  assert.equal(Boolean(target.isError), false, JSON.stringify(target));
  assert.equal(target.details.frontier_pi_candidate.path, join(workspaceRoot, "x.py"));
  assert.equal(target.details.frontier_pi_candidate.sha256, createHash("sha256").update(Buffer.from("def solve():\n    return 0\n", "utf8")).digest("hex"));
  const register4: Array<{ name: string; execute: any }> = [];
  const pi4: any = { registerTool: (t: any) => register4.push(t), on: () => {}, registerCommand: () => {} };
  installFrontierPi(pi4, { root, workspace_root: workspaceRoot, task_files: taskFiles, archive, harness_tools: harnessTools,
    output_dir: outputDir, target_name: "x.py", task_prompt: "task", candidate_ids: [], max_turns_per_iteration: 5,
    evolution_arm: "full", export_tools_dir: join(workspaceRoot, ".harness_tools"), advisory_trials: false,
    trial_window: 3, enable_python_tool: true, enable_codemode: true });
  const submit4 = register4.find(t => t.name === "submit_candidate")!;
  for (const blocked of ["../escape.py", join(archive, "best.py"), join(taskFiles, "spec.txt"),
    join(harnessTools, "local.py"), join(outputDir, "notes.txt"), join(root, "public-events.jsonl")]) {
    const r = await submit4.execute("c3", { path: blocked });
    assert.equal(Boolean(r.isError), true, JSON.stringify(r));
    assert.equal(r.terminate, undefined);
  }
});
