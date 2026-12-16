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
  const source = core.applyWorkflowPatch(core.DEFAULT_WORKFLOW_V0, { maxRepairSteps: 2 });
  assert.match(source, /"maxRepairSteps":2/);
  assert.doesNotMatch(source, /stepEffort/);
  assert.equal((await core.compileWorkflow(source)).entrypoints.solveStep, true);
  assert.throws(() => core.applyWorkflowPatch(source, { maxRepairSteps: 20 }), /invalid workflow patch/);
  assert.throws(() => core.applyWorkflowPatch(source, { stepEffort: "high" }), /invalid workflow patch: stepEffort/);
  const store = new core.LayeredComponents(join(mkdtempSync(join(tmpdir(), "patch-gate-")), "components"));
  const gate = createGate(store, { allowedLayers: ["L5"], allowedCarriers: ["orchestration"] });
  await gate.applyChanges([{ op: "add", kind: "orchestration", name: "flow", workflow_patch: { maxRepairSteps: 2 } }]);
  assert.doesNotMatch(store.current("orchestration", "flow")!.body, /stepEffort/);
  await assert.rejects(gate.applyChanges([{ op: "revise", kind: "orchestration", name: "flow", workflow_patch: { stepEffort: "high" } }]), /invalid workflow patch: stepEffort/);
});

test("compactPriorMessages compacts older messages even when cycle_id is omitted", () => {
  const projected = core.compactPriorMessages([
    { role: "assistant", content: "early-script-" + "a".repeat(2000), reasoning_content: "secret thinking" },
    { role: "user", content: "Action receipt: " + "r".repeat(2000) },
    { role: "assistant", content: "latest-turn-verbatim" },
  ], 12000);
  assert.equal(projected.length, 3);
  assert.ok(projected[0]!.content.length <= 300);
  assert.equal("reasoning_content" in projected[0]!, false);
  assert.match(projected[1]!.content, /^\[prior receipt:/);
  assert.equal(projected[2]!.content, "latest-turn-verbatim");
});

test("compactPriorMessages compacts intermediate turns of oversized lastCycle before evicting older cycles", () => {
  const messages: Array<{ role: string; content: string; cycle_id: string; settled_content?: string }> = [];
  for (let cycle = 0; cycle < 3; cycle++) {
    messages.push({ role: "assistant", cycle_id: `candidate-${cycle}`, content: `CYCLE${cycle}_WORK ` + "a".repeat(500),
      settled_content: JSON.stringify({ submitted: "candidate", decision: `CYCLE${cycle}_KEPT` }) });
    messages.push({ role: "user", cycle_id: `candidate-${cycle}`, content: `Settlement receipt: iter ${cycle} ok` });
  }
  // Oversized action-heavy lastCycle (cycle 3) exceeding budgetChars if left completely verbatim.
  for (let probe = 0; probe < 3; probe++) {
    messages.push({ role: "assistant", cycle_id: "candidate-3", content: `python_eval probe ${probe} ` + "p".repeat(3200) });
    messages.push({ role: "user", cycle_id: "candidate-3", content: `Action receipt: probe ${probe} ` + "r".repeat(1200) });
  }
  messages.push({ role: "assistant", cycle_id: "candidate-3", content: JSON.stringify({ decision: "CYCLE3_FINAL_SUBMIT", code: "x" }),
    settled_content: JSON.stringify({ submitted: "candidate", decision: "CYCLE3_FINAL_SUBMIT" }) });
  messages.push({ role: "user", cycle_id: "candidate-3", content: "Settlement receipt: iter 3 valid=true score=60" });

  const projected = core.compactPriorMessages(messages, 12000);
  const wire = JSON.stringify(projected);
  assert.doesNotMatch(wire, /older messages omitted/);
  assert.ok(projected.some(m => m.role === "user" && m.content.includes("CYCLE0_KEPT") && m.content.includes("iter 0")));
  assert.ok(projected.some(m => m.role === "user" && m.content.includes("CYCLE1_KEPT") && m.content.includes("iter 1")));
  assert.equal(projected.filter(m => m.cycle_id === "candidate-0").length, 1);
  assert.equal(projected.filter(m => m.cycle_id === "candidate-1").length, 1);
  assert.match(wire, /CYCLE2_KEPT/);
  assert.match(wire, /CYCLE3_FINAL_SUBMIT/);
  assert.match(wire, /Settlement receipt: iter 3 valid=true score=60/);
  assert.ok(projected.some(m => m.role === "assistant" && m.content.startsWith("python_eval probe 0") && m.content.length <= 320));
});
