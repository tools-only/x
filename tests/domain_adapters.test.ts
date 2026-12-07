import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { advanceDomainTrial } from "../packages/cognitive-harness/src/domain_trial.ts";
import * as core from "../packages/cognitive-harness/src/index.ts";
import { EpisodeStore } from "../packages/cognitive-harness/src/episodic_store.ts";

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
