import { test } from "node:test";
import { strict as assert } from "node:assert";
import { actionContextStrip, CognitiveCore, inferAutoBindRole, settleEvidence, settleLoopPass } from "../demo/layered_cognitive_core.ts";

test("settlement routes objective evidence into the same loop used by ARC", () => {
  const first = settleEvidence({ scopeId: "task", contextKey: "candidate-0", actionLabel: "candidate-1",
    valid: true, progressed: true, completed: false, failed: false, facts: ["score=2"] }, 1,
    { max_iterations: 4, no_progress_after: 2 });
  assert.equal(first.streak, 0);
  const second = settleEvidence({ scopeId: "task", contextKey: "candidate-1", actionLabel: "candidate-2",
    valid: false, progressed: false, completed: false, failed: true, facts: ["invalid"] }, 2,
    { max_iterations: 4, no_progress_after: 2 }, first.graph, first.streak);
  assert.equal(second.graph.phase, "REFRAME");
  assert.equal(second.result.failures, 1);
  assert.equal(settleLoopPass(second.result, { no_progress_after: 2 }, second.graph, 2).decision.kind, "brake");
});

test("context strip excludes absent slots", () => {
  assert.equal(actionContextStrip({ check: "score=2", focus: "inspect next candidate" }),
    "CHECK / PROGRESS: score=2\nFOCUS: inspect next candidate");
});

test("cognitive core tracks observation, strategy, recovery and bounded consult transitions", () => {
  const core = new CognitiveCore({ correctiveMax: 2, maxTimeoutsPerLevel: 2, maxHostAutoConsultsPerLevel: 1 });
  assert.equal(core.recordObservation("same query", false), false);
  assert.equal(core.recordObservation("same query", false), true);
  assert.equal(core.recordObservation("same query", false), false);
  core.recordStrategyAction({ newState: false, violation: true, proseRewrite: false });
  assert.equal(core.proseRewriteBlocked, true);
  core.recordStrategyAction({ newState: true, violation: false, proseRewrite: false });
  assert.equal(core.proseRewriteBlocked, false);
  assert.equal(core.recordStall("state", false), "recommend");
  assert.equal(core.recordStall("state", false), "auto_consult");
  assert.equal(core.recordStall("state", false), null);
  assert.equal(core.recordEvolutionResult({ boundary: "stall", step: 1, timedOut: true, mutations: 0, finished: false }), false);
  assert.deepEqual(core.takePendingRecovery(), { boundary: "stall", mode: "fast_repair" });
  assert.equal(core.canEvolve("stall", 1), true);
  assert.equal(core.recordEvolutionResult({ boundary: "stall", step: 1, timedOut: false, mutations: 1, finished: false }), true);
  assert.equal(core.canEvolve("stall", 1), false);
  assert.equal(inferAutoBindRole({ validated: true, readOnly: true, requiredArgs: 0, active: true }, { done: false }), "completion_check");
});
