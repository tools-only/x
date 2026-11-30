import assert from "node:assert/strict";
import test from "node:test";
import { calibrateContext, continuitySnapshot, renderContinuitySnapshot } from "../demo/arc_layered_context.ts";
import type { LayeredState, StepFact } from "../demo/arc_layered_python.ts";

test("compaction carries confirmed constraints and current contradictions with their source status", () => {
  const state = { level: 2, step: 13 } as LayeredState;
  const steps = [
    { level: 1, step: 2, action: "LEFT", before_hash: "old", after_hash: "old2", changed_cells: 4, new: true, death: false, level_up: false },
    { level: 2, step: 12, action: "UP", before_hash: "h1", after_hash: "h2", changed_cells: 3, new: true, death: false, level_up: false },
    { level: 2, step: 13, action: "DOWN", before_hash: "h2", after_hash: "h3", changed_cells: 0, new: false, death: false, level_up: false },
  ] as StepFact[];
  const messages = [
    { role: "assistant", content: [{ type: "toolCall", id: "t1", name: "state_probe", version: 3 }] },
    { role: "toolResult", toolCallId: "t1", content: [{ type: "text", text: "observed progress=2" }] },
  ];
  const snapshot = continuitySnapshot(state, steps, messages, {
    verifiedConstraints: ["guard_a v2: observed on L2", " guard_a v2: observed on L2 ", ""],
    openContradictions: ["guard_b v1: counterexample at s13"],
    workingDigestExcerpt: "Next probe: compare the prior state",
    toolStatus: { state_probe: "confirmed" },
  });
  assert.deepEqual(snapshot.verifiedConstraints, ["guard_a v2: observed on L2"]);
  assert.deepEqual(snapshot.openContradictions, ["guard_b v1: counterexample at s13"]);
  assert.equal(snapshot.workingDigestExcerpt, "Next probe: compare the prior state");
  assert.equal(snapshot.pinnedToolEvidence[0].semanticStatus, "confirmed");
  assert.equal(snapshot.pinnedToolEvidence[0].version, 3);
  assert.deepEqual(snapshot.topAtomicTransitions.map(row => row.step), [12, 13]);
  const rendered = renderContinuitySnapshot(snapshot);
  assert.match(rendered, /Verified: guard_a v2: observed on L2/);
  assert.match(rendered, /Open contradiction: guard_b v1: counterexample at s13/);
  assert.match(rendered, /Tool evidence state_probe v3.*confirmed.*h3/);
  assert.doesNotMatch(rendered, /old2/);
});

test("context calibration forgets old high ratios when recent provider samples are lower", () => {
  let calibration = { samples: 0, ratioWindow: [] as number[], ratio: 1.8, overhead: 0, maxWindow: 4 };
  for (let i = 0; i < 4; i += 1) calibration = calibrateContext(calibration, 22000, 10000);
  for (let i = 0; i < 8; i += 1) calibration = calibrateContext(calibration, 10000, 10000);
  assert.deepEqual(calibration.ratioWindow, [1, 1, 1, 1]);
  assert.ok(calibration.ratio < 1.3, `ratio remained high: ${calibration.ratio}`);
});

test("compaction does not infer verified facts from a successful tool result", () => {
  const state = { level: 1, step: 1 } as LayeredState;
  const snapshot = continuitySnapshot(state, [], [{ role: "toolResult", toolCallId: "t1", content: [{ type: "text", text: "ok=true" }] }]);
  assert.deepEqual(snapshot.verifiedConstraints, []);
  assert.deepEqual(snapshot.openContradictions, []);
  assert.equal(snapshot.pinnedToolEvidence[0].semanticStatus, "unverified");
});
