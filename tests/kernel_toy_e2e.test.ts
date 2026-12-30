import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import * as core from "../packages/cognitive-harness/src/index.ts";
import { createToyDriver } from "../tools/kernel_toy_driver.ts";


const adapter: core.DomainAdapter = {
  domainId: "toy",
  describe: () => ({ taskPrompt: "transform values", nativeTools: [], unitName: "item", budgets: {} }),
  onInput: () => [], onReceipt: () => [],
  closeUnit: raw => ({ unitId: Number(raw), valid: true, done: true, failures: 0, score: 1, provenance: "evaluator", summary: "ok" }),
};

test("the toy driver executes an agent-published tool in real Python and reuses it across runs", async () => {
  const root = mkdtempSync(join(tmpdir(), "toy-driver-"));
  const driver = createToyDriver(root);
  const first = driver.openRun("first");
  try {
    assert.deepEqual(first.store.list(), []);
    await first.input({ values: [2, 4] });
    assert.equal((await driver.submit(first, 1, [2, 4], [2, 4])).valid, false);
    assert.equal((await driver.submit(first, 2, [2, 4], [2, 4])).valid, false);
    const tool = await first.publish({ kind: "tool", name: "double", scope: "library",
      body: "def double(args):\n    return [value * 2 for value in args['values']]" });
    await first.publish({ kind: "memory", name: "method", scope: "library", body: "Double each input value" });
    const policy = await first.publish({ kind: "orchestration", name: "strategy", scope: "run", body:
      '// loop-policy-ts-v1\nimport type {PolicyResult} from "@harness/orchestration";\nexport function initialState(){return null;}\nexport function reduce():PolicyResult{return {state:null,policy:{use:{},flow:{onSettle:"stop"},evolution:{mode:"in_task"}}};}' });
    first.append([{ unitId: 3, actor: "task", kind: "input", payload: {} }]);
    await first.toolsCompleted({ id: 1 });
    const evaluated = await first.evaluatePolicy({ kind: "tools_completed", id: 2 });
    assert.equal(evaluated.effective.flow.onSettle, "stop");
    assert.equal(evaluated.effective.use.memory[0]?.name, "method");
    const output = await first.invokeTool("tool", "double", { values: [2, 4] }) as number[];
    assert.deepEqual(output, [4, 8]);
    assert.equal((await driver.submit(first, 3, [2, 4], output)).valid, true);
    assert.equal(first.trials.current()?.status, "promoted");
    first.store.promoteToLibrary(policy.kind, policy.name, policy.version, policy.hash,
      new core.LayeredComponents(join(root, "library", "components")));
    const second = driver.openRun("second", 3);
    assert.equal(second.store.current("tool", "double")?.hash, tool.hash);
    assert.equal(second.store.current("orchestration", "strategy")?.hash, policy.hash);
    assert.equal(second.log.list().filter(event => event.kind === "unit_outcome").length, 0);
    await second.toolsCompleted({ id: 1 });
    assert.deepEqual(second.trials.current()?.deltas, []);
    const reused = await second.invokeTool("tool", "double", { values: [5] }) as number[];
    assert.deepEqual(reused, [10]);
    await driver.submit(second, 1, [5], reused);
    const degraded = await second.publish({ kind: "orchestration", name: "strategy", scope: "run",
      body: policy.body.replace('onSettle:"stop"', 'onSettle:"continue"') });
    await second.toolsCompleted({ id: 2 });
    await driver.submit(second, 2, [5], [5]);
    await driver.submit(second, 3, [5], [5]);
    assert.equal(second.trials.current()?.status, "rolled_back");
    assert.equal(second.store.current("orchestration", "strategy")?.hash, policy.hash);
    assert.equal(second.store.lineageFor("orchestration", "strategy").find(item => item.version === degraded.version)?.verdict, "rolled_back");
  } finally { driver.close(); }
});

test("executable policy evaluation records an exact intervention only in its execution unit", async () => {
  const run = core.createSelfEvolutionSystem({ adapter, runDir: mkdtempSync(join(tmpdir(), "toy-policy-facts-")) });
  const policy = await run.publish({ kind: "orchestration", name: "strategy", body:
    '// loop-policy-ts-v1\nimport type {PolicyResult} from "@harness/orchestration";\nexport function initialState(){return null;}\nexport function reduce():PolicyResult{return {state:null,policy:{use:{},flow:{onSettle:"stop"},evolution:{mode:"in_task"}}};}' });
  run.activate();
  run.append([{ unitId: 1, actor: "task", kind: "input", payload: {} }]);
  await run.evaluatePolicy({ kind: "tools_completed", id: 1 });
  const facts = run.close(1).domainFacts?.components as Array<Record<string, unknown>>;
  assert.equal(facts.find(ref => ref.hash === policy.hash)?.interventions, 1);
  assert.equal(facts.find(ref => ref.hash === policy.hash)?.changed_action, true);
  assert.deepEqual(run.close(2).domainFacts?.components, []);
});

test("repeated settlement does not activate a newly published component", async () => {
  const run = core.createSelfEvolutionSystem({ adapter, runDir: mkdtempSync(join(tmpdir(), "toy-repeat-close-")) });
  run.close(1);
  await run.publish({ kind: "prompt", name: "later", body: "later guidance" });
  const before = run.log.list().length;
  run.close(1);
  assert.equal(run.log.list().length, before);
  assert.equal(run.trials.current(), undefined);
});

test("trial attribution excludes component reads before activation", async () => {
  const run = core.createSelfEvolutionSystem({ adapter, runDir: mkdtempSync(join(tmpdir(), "toy-preactivation-")), trialWindow: 1 });
  const component = await run.publish({ kind: "prompt", name: "method", body: "guidance" });
  run.append([{ unitId: 1, actor: "task", kind: "component_read", payload: { component } }]);
  run.close(1);
  assert.equal(run.trials.current()?.status, "inconclusive");
});

test("toy receipts retain the evaluated unit identity", async () => {
  const driver = createToyDriver(mkdtempSync(join(tmpdir(), "toy-receipt-")));
  try {
    const run = driver.openRun("first");
    await driver.submit(run, 7, [3], [6]);
    assert.equal(run.log.list().find(event => event.kind === "receipt" && event.provenance === "evaluator")?.unitId, 7);
  } finally { driver.close(); }
});

test("a Python counterexample stays isolated with evidence pointing to its original run", async () => {
  const root = mkdtempSync(join(tmpdir(), "toy-python-counterexample-")), driver = createToyDriver(root);
  try {
    const first = driver.openRun("first");
    const checker = await first.publish({ kind: "tool", name: "positive", scope: "library",
      body: "def positive(args):\n    return {'status': 'supported' if all(value > 0 for value in args['values']) else 'counterexample', 'witness': str(args['values'])}" });
    await first.publish({ kind: "memory", name: "claim", scope: "library", body: "Inputs are positive", verify: { positive: "check:tool:positive" } });
    await driver.submit(first, 1, [1], [2]);
    assert.equal(first.store.current("memory", "claim")?.status, "confirmed");
    await driver.submit(first, 2, [-1], [-2]);
    const call = first.log.list().find(event => event.kind === "bound_use" && (event.payload.output as { status?: string })?.status === "counterexample")!;
    assert.equal((call.payload.component as core.Component).hash, checker.hash);
    const second = driver.openRun("second");
    const memory = second.store.current("memory", "claim")!;
    assert.equal(memory.status, "contradicted");
    assert.equal(second.live().some(item => item.name === "claim"), false);
    assert.deepEqual(memory._host?.proof?.counterexample?.evidenceRefs, [`${join(root, "first", "events.jsonl")}#${call.seq}`]);
    const [file, sequence] = memory._host!.proof!.counterexample!.evidenceRefs[0].split("#");
    const evidence = JSON.parse(readFileSync(file, "utf8").trim().split("\n")[Number(sequence) - 1]);
    assert.equal(evidence.payload.output.witness, "[-1]");
  } finally { driver.close(); }
});

test("library import keeps a restored head while retaining later failed versions", () => {
  const root = mkdtempSync(join(tmpdir(), "toy-restored-library-"));
  const library = new core.LayeredComponents(join(root, "library"));
  const parent = library.reflect("add", "prompt", "method", "trusted", "trusted");
  const failed = library.reflect("revise", "prompt", "method", "degraded", "degraded");
  library.updateLineageVerdict("prompt", "method", failed.version, "rolled_back");
  library.reflect("restore", "prompt", "method", undefined, "", parent.version);
  library.markLibrary("prompt", "method");
  const target = new core.LayeredComponents(join(root, "target"));
  library.exportLibraryTo(target);
  assert.equal(target.current("prompt", "method")?.hash, parent.hash);
  assert.equal(target.read("prompt", "method", failed.version).hash, failed.hash);
  assert.equal(target.lineageFor("prompt", "method").find(entry => entry.version === failed.version)?.verdict, "rolled_back");
});

test("library inheritance retains early rejected hypotheses after long evolution", async () => {
  const root = mkdtempSync(join(tmpdir(), "toy-long-lineage-")), storeDir = join(root, "library");
  const source = new core.LayeredComponents(join(root, "source"));
  let head: core.Component;
  for (let index = 0; index < 205; index++) {
    head = source.reflect(index ? "revise" : "add", "prompt", "method", `method ${index}`);
    source.updateLineageVerdict("prompt", "method", head.version, index ? "promoted" : "rolled_back");
  }
  source.promoteToLibrary("prompt", "method", head!.version, head!.hash, new core.LayeredComponents(join(storeDir, "components")));
  const fresh = core.createSelfEvolutionSystem({ adapter, runDir: join(root, "fresh"), storeDir });
  await assert.rejects(fresh.publish({ kind: "prompt", name: "method", body: "method 0", scope: "run" }), /previously rejected/);
  assert.equal(fresh.store.lineageFor("prompt", "method").find(entry => entry.version === 1)?.verdict, "rolled_back");
  assert.equal(fresh.store.read("prompt", "method", 1).body, "method 0");
});

test("divergent history is rejected before changing durable versions or the library head", () => {
  const root = mkdtempSync(join(tmpdir(), "toy-library-conflict-"));
  const library = new core.LayeredComponents(join(root, "library"));
  const first = new core.LayeredComponents(join(root, "first"));
  const seed = first.reflect("add", "prompt", "method", "seed");
  first.promoteToLibrary("prompt", "method", seed.version, seed.hash, library);
  const stale = new core.LayeredComponents(join(root, "stale"));
  library.exportLibraryTo(stale);
  first.reflect("revise", "prompt", "method", "accepted revision");
  const newest = first.reflect("revise", "prompt", "method", "newest revision");
  first.promoteToLibrary("prompt", "method", newest.version, newest.hash, library);
  const divergent = stale.reflect("revise", "prompt", "method", "conflicting revision");
  assert.throws(() => stale.promoteToLibrary("prompt", "method", divergent.version, divergent.hash, library), /version conflict/);
  const reopened = new core.LayeredComponents(library.root);
  assert.equal(reopened.current("prompt", "method")?.hash, newest.hash);
  assert.equal(reopened.read("prompt", "method", 2).body, "accepted revision");
});

test("library promotion returns the exact promoted component", () => {
  const root = mkdtempSync(join(tmpdir(), "toy-library-return-"));
  const store = new core.LayeredComponents(root);
  const candidate = store.reflect("add", "prompt", "method", "reusable method", "method");
  const promoted = store.markLibrary("prompt", "method");
  assert.equal(promoted.version, candidate.version);
  assert.equal(promoted.hash, candidate.hash);
  assert.equal(promoted.scope, "library");
  assert.equal(promoted.status, "provisional");
});

test("a shared library keeps run and local components out of a fresh working store", async () => {
  const root = mkdtempSync(join(tmpdir(), "toy-library-"));
  const storeDir = join(root, "library"), runDir = join(root, "run-one");
  const first = core.createSelfEvolutionSystem({ adapter, runDir, storeDir });
  await first.publish({ kind: "memory", name: "private", body: "run-only note", scope: "run" });
  await first.publish({ kind: "tool", name: "local", body: "def local(args):\n    return args", scope: "local" });
  assert.equal(first.store.root, join(runDir, "components"));
  const second = core.createSelfEvolutionSystem({ adapter, runDir: join(root, "run-two"), storeDir });
  assert.deepEqual(second.store.list(), []);
  assert.equal(second.log.list().length, 0);
  assert.equal(second.continuity.snapshot().operational.latestAuthoritativeOutcome, undefined);
});

test("digest and memory verification report actual intervention and state changes", async () => {
  const run = core.createSelfEvolutionSystem({ adapter: { ...adapter,
    onInput: () => [{ unitId: 1, actor: "task", kind: "input", payload: {} }] },
    runDir: mkdtempSync(join(tmpdir(), "toy-automatic-facts-")),
    runTool: async item => item.name === "digest" ? { summary: "folded" } : { status: "counterexample", witness: "negative" } });
  await run.publish({ kind: "tool", name: "digest", body: "def digest(args):\n    return {}", host: { auto_scope: { role: "digest" } } });
  await run.publish({ kind: "tool", name: "check", body: "def check(args):\n    return {}" });
  await run.publish({ kind: "memory", name: "claim", body: "positive", verify: { check: "check:tool:check" } });
  run.activate();
  await run.input({});
  await run.receipt({});
  const facts = run.close(1).domainFacts?.components as Array<Record<string, unknown>>;
  assert.equal(facts.find(ref => ref.name === "digest")?.interventions, 2);
  assert.equal(facts.find(ref => ref.name === "digest")?.changed_action, true);
  assert.equal(facts.find(ref => ref.name === "claim")?.interventions, 1);
  assert.equal(facts.find(ref => ref.name === "claim")?.changed_action, true);
});

test("settlement reports exact component facts and excludes review reads and failed calls", async () => {
  const run = core.createSelfEvolutionSystem({ adapter, runDir: mkdtempSync(join(tmpdir(), "toy-interventions-")) });
  const component = await run.publish({ kind: "skill", name: "method", body: "Inspect values", scope: "run" });
  run.append([
    { unitId: 1, actor: "task", kind: "component_exposure", payload: { component } },
    { unitId: 1, actor: "review", kind: "component_read", payload: { component } },
    { unitId: 1, actor: "task", kind: "bound_use", payload: { component, ok: false } },
    { unitId: 2, actor: "task", kind: "component_read", payload: { component } },
    { unitId: 1, actor: "task", kind: "component_read", payload: { component: { ...component, hash: "other" } } },
    { unitId: 1, actor: "task", kind: "component_read", payload: { component } },
  ]);
  const outcome = run.close(1);
  const facts = outcome.domainFacts?.components as Array<Record<string, unknown>>;
  assert.ok(facts);
  // The expectation omitted `reads` and `invocations` altogether while naming interventions: 1, which
  // dates it to before the merged use counter was split into three (G-ATTR). The single event this
  // unit contributes for this exact hash is a task read, so the post-split truth is reads: 1 and no
  // intervention; the review read, the failed call, the unit-2 read and the other-hash read stay
  // excluded, which is what the title is about.
  assert.deepEqual(facts.find(ref => ref.hash === component.hash), {
    kind: "skill", name: "method", version: component.version, hash: component.hash,
    shown: true, reads: 1, invocations: 0, invocations_manual: 0, invocations_automatic: 0, invocations_standing: 0,
    interventions: 0, changed_action: false,
  });
  assert.deepEqual(run.close(1), outcome);
  assert.deepEqual(run.log.list().find(event => event.kind === "unit_outcome")?.payload.domainFacts, outcome.domainFacts);
});

test("automatic role runs count as use but not as interventions", async () => {
  const run = core.createSelfEvolutionSystem({ adapter, runDir: mkdtempSync(join(tmpdir(), "toy-automatic-interventions-")) });
  const component = await run.publish({ kind: "tool", name: "digest", body: "def digest(args):\n    return {}", scope: "run" });
  run.append([
    { unitId: 1, actor: "task", kind: "component_exposure", payload: { component } },
    { unitId: 1, actor: "task", kind: "bound_use", payload: { component, ok: true, automatic: true, via: "digest" } },
    { unitId: 1, actor: "task", kind: "bound_use", payload: { component, ok: true } },
  ]);
  const outcome = run.close(1);
  const facts = (outcome.domainFacts?.components as Array<Record<string, unknown>>).find(ref => ref.hash === component.hash);
  assert.ok(facts);
  // The automatic role run is still attribution usage, so the component is seen as used...
  assert.equal(run.componentUsage("tool", "digest").uses, 2);
  assert.equal(run.componentUsage("tool", "digest").automaticUses, 1);
  // ...and the counter that carries "the agent's own call" is invocations_manual, not interventions:
  // neither bound_use declares intervened/action_producing, and the title itself says an automatic run
  // is not an intervention. Before the split both were one merged counter, which is why the old
  // expectation read interventions: 1 (G-ATTR). invocations_manual is what the promotion gate now
  // treats as adoption, so the test's stated intent is preserved on the counter that carries it.
  assert.equal(facts!.invocations, 2);
  assert.equal(facts!.invocations_manual, 1);
  assert.equal(facts!.invocations_automatic, 1);
  assert.equal(facts!.interventions, 0);
  assert.equal(facts!.shown, true);
});

test("settlement attributes repeated-unit component use to the proposal and precheck requests", async () => {
  const run = core.createSelfEvolutionSystem({ adapter: {
    ...adapter,
    closeUnit: () => ({ unitId: 1, valid: true, done: false, failures: 0, score: 1,
      provenance: "evaluator", summary: "ok", domainFacts: { proposalRequestId: "good", precheckRequestId: "check" } }),
  }, runDir: mkdtempSync(join(tmpdir(), "toy-request-attribution-")) });
  const component = await run.publish({ kind: "skill", name: "method", body: "Compare the same object", scope: "run" });
  const revised = await run.publish({ kind: "skill", name: "method", body: "Check identity before comparison", scope: "run" });
  run.append([
    { unitId: 1, requestId: "failed", actor: "task", kind: "component_read", payload: { component } },
    { unitId: 1, requestId: "good", actor: "task", kind: "component_exposure", payload: { component } },
    { unitId: 2, requestId: "good", actor: "task", kind: "component_read", payload: { component } },
    { unitId: 2, requestId: "check", actor: "task", kind: "bound_use", payload: { component, ok: true } },
    { unitId: 2, requestId: "good", actor: "task", kind: "component_read", payload: { component: revised } },
    { unitId: 1, requestId: "other", actor: "task", kind: "component_read", payload: { component } },
  ]);
  const facts = run.close(1).domainFacts?.components as Array<Record<string, unknown>>;
  // Same staleness: the old interventions: 2 is the merged counter's view of one read plus one call.
  assert.deepEqual(facts.find(ref => ref.name === "method"), {
    kind: "skill", name: "method", version: component.version, hash: component.hash,
    shown: true, reads: 1, invocations: 1, invocations_manual: 1, invocations_automatic: 0, invocations_standing: 0,
    interventions: 0, changed_action: false,
  });
  assert.deepEqual(facts.find(ref => ref.version === revised.version), {
    kind: "skill", name: "method", version: revised.version, hash: revised.hash,
    shown: false, reads: 1, invocations: 0, invocations_manual: 0, invocations_automatic: 0, invocations_standing: 0,
    interventions: 0, changed_action: false,
  });
});

test("workflow execution receipt carries the proposal request identity into settlement", async () => {
  const run = core.createSelfEvolutionSystem({ adapter: {
    ...adapter,
    closeUnit: () => ({ unitId: 1, valid: true, done: false, failures: 0, score: 1,
      provenance: "evaluator", summary: "ok", domainFacts: { proposalRequestId: "proposal" } }),
  }, runDir: mkdtempSync(join(tmpdir(), "toy-workflow-request-")) });
  const workflow = await run.publish({ kind: "orchestration", name: "method", scope: "run",
    body: core.DEFAULT_WORKFLOW_V0 });
  run.activate();
  await run.runWorkflow("solveStep", { requestId: "proposal", handlers: {
    step: async () => ({ ok: true, value: { code: "return 1" } }),
    submit: async payload => ({ ok: true, value: payload }),
  } });
  const receipt = run.log.list().find(event => event.kind === "receipt" &&
    (event.payload.component as { name?: string } | undefined)?.name === workflow.name);
  assert.equal(receipt?.requestId, "proposal");
  const facts = run.close(1).domainFacts?.components as Array<Record<string, unknown>>;
  // What this test is about is the requestId routing: with proposalRequestId set, settlement scopes
  // its facts by request rather than by unit, so the workflow's row must be present at all. The old
  // interventions: 1 had no producer even before the split — the workflow's own execution receipt
  // declares intervention:false and changed_action:false (kernel_runtime.ts:704) — so the row is
  // asserted on presence and on the zero it honestly carries (G-ATTR).
  const workflowFacts = facts.find(item => item.name === "method");
  assert.ok(workflowFacts, `the proposal request must route the workflow row into settlement: ${JSON.stringify(facts)}`);
  assert.equal(workflowFacts.interventions, 0);
  assert.equal(workflowFacts.changed_action, false);
});

test("successful local trials stay out of the shared library without recorded intervention", async () => {
  const root = mkdtempSync(join(tmpdir(), "toy-local-trial-library-")), storeDir = join(root, "library");
  const run = core.createSelfEvolutionSystem({ adapter, runDir: join(root, "run"), storeDir, trialWindow: 1 });
  const candidate = await run.publish({ kind: "prompt", name: "method", body: "local candidate", scope: "run" });
  run.close(1);
  assert.equal(run.trials.current()?.status, "inconclusive");
  assert.equal(run.store.current("prompt", "method")?.hash, candidate.hash);
  assert.equal(new core.LayeredComponents(join(storeDir, "components")).current("prompt", "method"), undefined);
});

test("successful local trials do not export their exact component to the library", async () => {
  const root = mkdtempSync(join(tmpdir(), "toy-trial-library-")), storeDir = join(root, "library");
  const first = core.createSelfEvolutionSystem({ adapter, runDir: join(root, "run-one"), storeDir, trialWindow: 2 });
  const candidate = await first.publish({ kind: "prompt", name: "method", body: "reusable method", scope: "run" });
  first.activate();
  first.append([{ unitId: 1, actor: "task", kind: "component_read", payload: { component: candidate } }]);
  first.close(1);
  first.close(2);
  assert.equal(first.trials.current()?.status, "promoted");
  assert.equal(first.store.current("prompt", "method")?.status, "active");
  assert.notEqual(first.store.current("prompt", "method")?.scope, "library");
  const second = core.createSelfEvolutionSystem({ adapter, runDir: join(root, "run-two"), storeDir });
  assert.equal(second.store.current("prompt", "method"), undefined);
});

test("scored degradation restores the inherited exact parent", async () => {
  const root = mkdtempSync(join(tmpdir(), "toy-library-rollback-")), storeDir = join(root, "library");
  const setup = core.createSelfEvolutionSystem({ adapter, runDir: join(root, "seed"), storeDir, trialWindow: 1 });
  const trusted = await setup.publish({ kind: "prompt", name: "method", body: "trusted method", scope: "run" });
  setup.close(1);
  setup.store.promoteToLibrary(trusted.kind, trusted.name, trusted.version, trusted.hash, new core.LayeredComponents(join(storeDir, "components")));
  const secondAdapter: core.DomainAdapter = { ...adapter,
    closeUnit: raw => ({ unitId: Number(raw), valid: true, done: true, failures: 0,
      score: Number(raw) === 1 ? 1 : 0, provenance: "evaluator", summary: "settled" }) };
  const second = core.createSelfEvolutionSystem({ adapter: secondAdapter, runDir: join(root, "second"), storeDir, trialWindow: 1 });
  assert.equal(second.store.current("prompt", "method")?.hash, trusted.hash);
  second.close(1);
  const degraded = await second.publish({ kind: "prompt", name: "method", body: "degraded method", scope: "run" });
  second.close(2);
  assert.equal(second.trials.current()?.status, "rolled_back");
  assert.equal(second.store.current("prompt", "method")?.hash, trusted.hash);
  assert.equal(second.store.current("prompt", "method")?.scope, "library");
  assert.equal(second.store.lineageFor("prompt", "method").find(entry => entry.version === degraded.version)?.verdict, "rolled_back");
  const third = core.createSelfEvolutionSystem({ adapter, runDir: join(root, "third"), storeDir });
  assert.equal(third.store.current("prompt", "method")?.hash, trusted.hash);
  assert.equal(third.store.lineageFor("prompt", "method").find(entry => entry.version === degraded.version)?.verdict, "rolled_back");
  assert.equal(third.store.read("prompt", "method", degraded.version).hash, degraded.hash);
  await assert.rejects(third.publish({ kind: "prompt", name: "method", body: "degraded method", scope: "run" }), /previously rejected/);
  const revised = await third.publish({ kind: "prompt", name: "method", body: "revised method", scope: "run" });
  assert.ok(revised.version > degraded.version);
  assert.equal(third.store.read("prompt", "method", degraded.version).hash, degraded.hash);
});

test("advisory trial reports regression without changing the agent's active version", async () => {
  const root = mkdtempSync(join(tmpdir(), "toy-advisory-trial-"));
  const scoredAdapter: core.DomainAdapter = { ...adapter,
    closeUnit: raw => ({ unitId: Number(raw), valid: true, done: false, failures: 0,
      score: Number(raw) === 1 ? 10 : 5, provenance: Number(raw) === 2 ? "agent_precheck" : "evaluator",
      summary: "settled" }) };
  const run = core.createSelfEvolutionSystem({ adapter: scoredAdapter, runDir: root,
    trialWindow: 1, advisoryTrials: true });
  run.close(1);
  const candidate = await run.publish({ kind: "prompt", name: "method", body: "new method", scope: "run" });
  run.close(2);
  assert.equal(run.trials.current()?.status, "trial");
  assert.equal(run.trials.current()?.remaining, 1);
  const outcome = run.close(3);
  assert.equal(run.trials.current()?.status, "inconclusive");
  assert.equal(run.store.current("prompt", "method")?.hash, candidate.hash);
  assert.equal(run.store.current("prompt", "method")?.status, "active");
  assert.equal(outcome.domainFacts?.components instanceof Array, true);
  assert.equal(run.log.list().filter(event => event.kind === "trial").at(-1)?.payload.verdict, "inconclusive");
});

for (const hasParent of [true, false]) test(`rejected inherited probation cannot return in a later run; parent=${hasParent}`, async () => {
  const root = mkdtempSync(join(tmpdir(), "toy-inherited-rejection-")), storeDir = join(root, "library");
  const seed = core.createSelfEvolutionSystem({ adapter, runDir: join(root, "seed"), storeDir, trialWindow: 1 });
  const parent = hasParent ? await seed.publish({ kind: "prompt", name: "method", body: "trusted parent", scope: "run" }) : undefined;
  if (parent) {
    seed.close(1);
    seed.store.promoteToLibrary(parent.kind, parent.name, parent.version, parent.hash, new core.LayeredComponents(join(storeDir, "components")));
  }
  const candidate = await seed.publish({ kind: "prompt", name: "method", body: "transfer-sensitive method", scope: "run" });
  seed.close(2);
  seed.store.promoteToLibrary(candidate.kind, candidate.name, candidate.version, candidate.hash, new core.LayeredComponents(join(storeDir, "components")));
  const rejecting: core.DomainAdapter = { ...adapter, closeUnit: raw => ({ unitId: Number(raw), valid: false, done: true,
    failures: 1, score: 0, provenance: "evaluator", summary: "invalid after transfer" }) };
  const second = core.createSelfEvolutionSystem({ adapter: rejecting, runDir: join(root, "second"), storeDir, trialWindow: 2 });
  second.close(1);
  second.close(2);
  assert.equal(second.trials.current()?.status, "rolled_back");
  const third = core.createSelfEvolutionSystem({ adapter, runDir: join(root, "third"), storeDir });
  assert.equal(third.store.current("prompt", "method")?.hash, parent?.hash);
  assert.equal(third.store.lineageFor("prompt", "method").find(entry => entry.version === candidate.version)?.verdict, "rolled_back");
  await assert.rejects(third.publish({ kind: "prompt", name: "method", body: candidate.body, scope: "run" }), /previously rejected/);
});

test("a first-generation failed candidate remains rejected without a promoted library head", async () => {
  const root = mkdtempSync(join(tmpdir(), "toy-first-rejection-")), storeDir = join(root, "library");
  const failing: core.DomainAdapter = { ...adapter, closeUnit: raw => ({ unitId: Number(raw), valid: false, done: true,
    failures: 1, provenance: "evaluator", summary: "failed" }) };
  const first = core.createSelfEvolutionSystem({ adapter: failing, runDir: join(root, "first"), storeDir, trialWindow: 2 });
  const candidate = await first.publish({ kind: "prompt", name: "method", body: "failed first method", scope: "run" });
  first.close(1);
  first.close(2);
  const second = core.createSelfEvolutionSystem({ adapter, runDir: join(root, "second"), storeDir });
  assert.equal(second.live().length, 0);
  assert.equal(second.store.lineageFor("prompt", "method").find(entry => entry.version === candidate.version)?.verdict, "rolled_back");
  await assert.rejects(second.publish({ kind: "prompt", name: "method", body: candidate.body, scope: "run" }), /previously rejected/);
});

test("automatic digest still executes after its revision is rolled back", async () => {
  const driver = createToyDriver(mkdtempSync(join(tmpdir(), "toy-restore-role-")));
  try {
    const run = driver.openRun("first", 2);
    await run.publish({ kind: "tool", name: "digest", scope: "run", host: { auto_scope: { role: "digest" } },
      body: "def digest(args):\n    return {'values': args.get('values')}" });
    await run.publish({ kind: "tool", name: "digest", scope: "run", host: { auto_scope: { role: "digest" } },
      body: "def digest(args):\n    return {'wrong': True}" });
    await driver.submit(run, 1, [1], [1]);
    await driver.submit(run, 2, [1], [1]);
    assert.equal(run.trials.current()?.status, "rolled_back");
    await run.input({ values: [7] });
    assert.equal(run.continuity.snapshot().operational.digests.at(-1)?.output, '{"values":[7]}');
  } finally { driver.close(); }
});

test("library import preserves counterexample evidence and isolates contradicted memory", () => {
  const root = mkdtempSync(join(tmpdir(), "toy-library-counterexample-")), storeDir = join(root, "library");
  const library = new core.LayeredComponents(join(storeDir, "components"));
  library.reflect("add", "memory", "claim", "Unsafe reusable claim", "claim", undefined, { rule: "check:tool:check" },
    { scope: "library", status: "contradicted", _host: { proof: { outcome: "counterexample", evidenceRefs: ["old/events#4"], witness: "negative witness",
      counterexample: { outcome: "counterexample", evidenceRefs: ["old/events#4"], witness: "negative witness" } } } });
  const item = library.current("memory", "claim")!;
  library.updateLineageVerdict("memory", "claim", 1, "epistemic_falsified", { body_hash: item.hash });
  const system = core.createSelfEvolutionSystem({ adapter, runDir: join(root, "new-run"), storeDir });
  const imported = system.store.current("memory", "claim");
  assert.equal(imported?.status, "contradicted");
  assert.equal(imported?._host?.proof?.counterexample?.witness, "negative witness");
  assert.deepEqual(imported?._host?.proof?.counterexample?.evidenceRefs, ["old/events#4"]);
  assert.equal(system.live().some(component => component.kind === "memory" && component.name === "claim"), false);
  assert.equal(system.store.lineageFor("memory", "claim")[0]?.verdict, "epistemic_falsified");
  const third = core.createSelfEvolutionSystem({ adapter, runDir: join(root, "third-run"), storeDir });
  assert.equal(third.live().some(component => component.name === "claim"), false);
});

test("library proof transfer clears support but preserves isolation even without a contradicted status", () => {
  const root = mkdtempSync(join(tmpdir(), "toy-proof-transfer-")), storeDir = join(root, "library");
  const library = new core.LayeredComponents(join(storeDir, "components"));
  library.reflect("add", "memory", "claim", "Claim", "claim", undefined, { rule: "check:tool:check" },
    { scope: "library", status: "confirmed", _host: { proof: { outcome: "supported", evidenceRefs: ["old#2"] } } });
  const first = core.createSelfEvolutionSystem({ adapter, runDir: join(root, "first"), storeDir });
  assert.equal(first.store.current("memory", "claim")?._host?.proof, undefined);
  library.recordProof("claim", { outcome: "counterexample", evidenceRefs: ["old#3"], witness: "counterexample" });
  library.markStatus("memory", "claim", "active");
  const second = core.createSelfEvolutionSystem({ adapter, runDir: join(root, "second"), storeDir });
  second.activate();
  assert.equal(second.live().some(item => item.name === "claim"), false);
});

test("restarting a fresh run does not overwrite its local revision with library metadata", async () => {
  const root = mkdtempSync(join(tmpdir(), "toy-restart-")), storeDir = join(root, "library");
  const first = core.createSelfEvolutionSystem({ adapter, runDir: join(root, "seed"), storeDir, trialWindow: 1 });
  await first.publish({ kind: "prompt", name: "method", body: "library method", scope: "run" });
  first.close(1);
  const runDir = join(root, "second");
  const second = core.createSelfEvolutionSystem({ adapter, runDir, storeDir });
  second.activate();
  await second.publish({ kind: "prompt", name: "method", body: "new local method", scope: "local" });
  const restored = core.createSelfEvolutionSystem({ adapter, runDir, storeDir });
  assert.equal(restored.store.current("prompt", "method")?.body, "new local method");
  assert.equal(restored.store.current("prompt", "method")?.scope, "level");
});

test("explicit library tools and memories remain on-demand rather than superseding an automatic trial", async () => {
  const root = mkdtempSync(join(tmpdir(), "toy-on-demand-")), storeDir = join(root, "library");
  const first = core.createSelfEvolutionSystem({ adapter, runDir: join(root, "first"), storeDir });
  const tool = await first.publish({ kind: "tool", name: "check", scope: "library", body: "def check(args):\n    return args" });
  await first.publish({ kind: "memory", name: "claim", scope: "library", body: "Check values before reuse" });
  const second = core.createSelfEvolutionSystem({ adapter, runDir: join(root, "second"), storeDir });
  assert.equal(second.store.current("tool", "check")?.hash, tool.hash);
  second.activate();
  assert.equal(second.trials.current(), undefined);
  assert.equal(second.live().length, 2);
});

test("a fresh run retains a counterexample found after library publication", async () => {
  const root = mkdtempSync(join(tmpdir(), "toy-new-counterexample-")), storeDir = join(root, "library");
  const first = core.createSelfEvolutionSystem({ adapter, runDir: join(root, "first"), storeDir,
    runTool: async () => ({ status: "counterexample", witness: "new negative witness" }) });
  await first.publish({ kind: "tool", name: "check", scope: "library", body: "def check(args):\n    return args" });
  await first.publish({ kind: "memory", name: "claim", scope: "library", body: "All values are positive", verify: { rule: "check:tool:check" } });
  await first.receipt(false);
  const second = core.createSelfEvolutionSystem({ adapter, runDir: join(root, "second"), storeDir });
  assert.equal(second.store.current("memory", "claim")?.status, "contradicted");
  assert.equal(second.store.current("memory", "claim")?._host?.proof?.counterexample?.witness, "new negative witness");
});

test("unused streak persists across run restarts to retire unexercised skills while keeping exposed memory active", async () => {
  const root = mkdtempSync(join(tmpdir(), "toy-unused-persist-"));
  const r1 = core.createSelfEvolutionSystem({ adapter, runDir: root });
  const skill = await r1.publish({ kind: "skill", name: "playbook", body: "Do step 1", summary: "Playbook", scope: "run" });
  const memory = await r1.publish({ kind: "memory", name: "fact", body: "Passive fact", scope: "run" });
  r1.activate();
  for (const unitId of [1, 2]) {
    r1.append([
      { unitId, actor: "task", kind: "component_exposure", payload: { component: skill } },
      { unitId, actor: "task", kind: "component_exposure", payload: { component: memory } },
    ]);
    r1.close(unitId);
  }
  assert.equal(r1.store.current("skill", "playbook")?.status, "active");

  const r2 = core.createSelfEvolutionSystem({ adapter, runDir: root });
  assert.deepEqual(r2.trials.exportUnused(), { "skill/playbook": 2 });
  r2.append([
    { unitId: 3, actor: "task", kind: "component_exposure", payload: { component: skill } },
    { unitId: 3, actor: "task", kind: "component_exposure", payload: { component: memory } },
  ]);
  r2.close(3);
  assert.equal(r2.store.current("skill", "playbook")?.status, "dormant");
  assert.equal(r2.store.current("memory", "fact")?.status, "active");
});
