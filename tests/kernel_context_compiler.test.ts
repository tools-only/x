import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import * as core from "../packages/cognitive-harness/src/index.ts";

const changeMetadata = {
  rationale: "Keep this fixture focused on context behavior",
  use_when: "when exercising the corresponding context case",
  expectation: "the context behavior should remain correct",
};
const withChangeMetadata = (changes: unknown[]) => changes.map(change => ({
  ...changeMetadata, ...(change as Record<string, unknown>),
}));
function createGate(store: core.LayeredComponents, options: ConstructorParameters<typeof core.EvolutionGate>[1]) {
  const gate = new core.EvolutionGate(store, options);
  const applyChanges = gate.applyChanges.bind(gate);
  const validateChanges = gate.validateChanges.bind(gate);
  gate.applyChanges = changes => applyChanges(withChangeMetadata(changes));
  gate.validateChanges = changes => validateChanges(withChangeMetadata(changes));
  return gate;
}

test("eight settled cycles stay bounded and the hot trace carries only receipts and Agent text", () => {
  const messages: Array<{ role: string; content: string; cycle_id: string }> = [];
  const sizes: number[] = [];
  for (let cycle = 0; cycle < 8; cycle++) {
    messages.push({ role: "user", cycle_id: `candidate-${cycle}`, content: `python_eval ${"x".repeat(10000)}` });
    messages.push({ role: "assistant", cycle_id: `candidate-${cycle}`,
      content: JSON.stringify({ decision: "check boundary", code: "x".repeat(10000) }) });
    messages.push({ role: "user", cycle_id: `candidate-${cycle}`, content: `Settlement receipt: ${"bad".repeat(1000)}` });
    const projected = core.compactPriorMessages(messages, 12000);
    sizes.push(JSON.stringify(projected).length);
    assert.ok(sizes.at(-1)! < 26000);
  }
  assert.ok(sizes[7]! < sizes[0]! * 1.5);
  const trace = core.extractWorkingTrace(8, "Agent chose this conclusion", [
    { action: { op: "python_eval" }, receipt: { stdout: "raw boundary 42 " + "z".repeat(2000) } },
  ], ["tool/check@v1"]);
  assert.ok(JSON.stringify(trace).length <= 1500);
  assert.equal(trace.decision, "Agent chose this conclusion");
  assert.match(trace.keyProbes[0]!.summary, /raw boundary 42/);
});

test("one validated batch mounts invariant, initial proof, and conditional skill atomically", async () => {
  const store = new core.LayeredComponents(join(mkdtempSync(join(tmpdir(), "batch-proof-")), "components"));
  const proof = { outcome: "supported" as const, witness: "two historical samples", evidenceRefs: ["events.jsonl#1", "events.jsonl#2"] };
  const gate = createGate(store, {
    allowedLayers: ["L1", "L2", "L3"], allowedCarriers: ["tool", "memory", "skill"],
    validate: candidate => ({ ok: true, ...(candidate.kind === "tool" ? { dryRunProof: proof } : {}) }),
  });
  const changes = [
    { op: "add", kind: "tool", name: "check", role: "invariant", body: "def check(args):\n    return {'ok': bool(args['code'])}" },
    { op: "add", kind: "memory", name: "law", body: "checked law", verify: { rule: "check:tool:check" } },
    { op: "add", kind: "skill", name: "repair", body: "repair when invalid", summary: "Repair invalid attempts", when: "invalid_streak>=1" },
  ];
  assert.deepEqual(await gate.validateChanges(changes), []);
  assert.equal(store.current("memory", "law"), undefined);
  await gate.applyChanges(changes);
  assert.equal(store.current("memory", "law")?._host?.proof?.outcome, "supported");
  assert.equal(store.current("skill", "repair")?.when, "invalid_streak>=1");
  await assert.rejects(gate.applyChanges([
    { op: "add", kind: "tool", name: "second", role: "invariant", body: "def second(args):\n    return {'ok': True}" },
    { op: "add", kind: "memory", name: "rolled_back", body: "law", verify: { rule: "check:tool:second" } },
    { op: "add", kind: "skill", name: "broken", body: "x", when: "unknown>=1" },
  ]));
  assert.equal(store.current("memory", "rolled_back"), undefined);
});

test("workflow patch produces compiled source and rejects invalid configuration", async () => {
  const source = core.applyWorkflowPatch(core.DEFAULT_WORKFLOW_V0, { stepEffort: "low", maxRepairSteps: 2 });
  assert.match(source, /"stepEffort":"low"/);
  assert.equal((await core.compileWorkflow(source)).entrypoints.solveStep, true);
  assert.throws(() => core.applyWorkflowPatch(source, { maxRepairSteps: 20 }), /invalid workflow patch/);
  const store = new core.LayeredComponents(join(mkdtempSync(join(tmpdir(), "patch-gate-")), "components"));
  const gate = createGate(store, { allowedLayers: ["L5"], allowedCarriers: ["orchestration"] });
  await gate.applyChanges([{ op: "add", kind: "orchestration", name: "flow", workflow_patch: { stepEffort: "low" } }]);
  assert.match(store.current("orchestration", "flow")!.body, /"stepEffort":"low"/);
});
