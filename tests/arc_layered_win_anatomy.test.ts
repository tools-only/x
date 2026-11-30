import assert from "node:assert/strict";
import test from "node:test";
import { buildWinAnatomy } from "../demo/arc_layered_win_anatomy.ts";

const frame = (components: number, border = 0): number[][] => {
  const grid = Array.from({ length: 12 }, () => Array(12).fill(0));
  for (let i = 0; i < components; i++) grid[3 + i * 2][3] = 1;
  grid[0][0] = border;
  grid[0][1] = border;
  return grid;
};

test("win anatomy reports monotonic interior regions and excludes repeated border pixels", () => {
  const values = [4, 3, 2, 1, 0, 0];
  const transitions = values.slice(1).map((count, i) => ({
    step: i + 1, level: 1, action: i % 2 ? "RIGHT" : "UP",
    before: frame(values[i], i % 2), after: frame(count, (i + 1) % 2),
  }));
  const packet = buildWinAnatomy(1, transitions, 5);
  assert.equal(packet.completedLevel, 1);
  assert.equal(packet.totalActionsOnLevel, 5);
  assert.equal(packet.finalTransitions.length, 5);
  assert.deepEqual(packet.finalTransitions.at(-1)?.after, frame(0, 1));
  assert.deepEqual(packet.invariantRegionsExcluded, ["tile(0,0): 2 recurring positions"]);
  assert.ok(packet.monotonicFeatureCandidates.some(candidate =>
    candidate.feature === "non_modal_regions" && candidate.startValue === 4
      && candidate.preWinValue === 0 && candidate.postWinValue === 0 && candidate.direction === "decreasing"));
});

test("win anatomy ignores pre-reset evidence and rejects incomplete frames", () => {
  const transitions = [
    { step: 1, level: 2, action: "UP", before: frame(3), after: frame(2) },
    { step: 2, level: 2, action: "RESET", before: frame(2), after: frame(3) },
    { step: 3, level: 2, action: "UP", before: frame(3), after: frame(2) },
    { step: 4, level: 2, action: "RIGHT", before: frame(2), after: frame(1) },
  ];
  assert.equal(buildWinAnatomy(2, transitions, 4).monotonicFeatureCandidates[0]?.startValue, 3);
  assert.equal(buildWinAnatomy(2, transitions.map(t => ({ ...t, before: [] })), 4).monotonicFeatureCandidates.length, 0);
});

test("win anatomy derives a trend from continuous evidence after the last reset", () => {
  const counts = [4, 3, 4, 3, 2, 1, 0];
  const actions = ["UP", "RESET", "UP", "RIGHT", "UP", "RIGHT"];
  const transitions = actions.map((action, i) => ({
    step: i + 1, level: 2, action, before: frame(counts[i]), after: frame(counts[i + 1]),
  }));
  const packet = buildWinAnatomy(2, transitions, actions.length);
  assert.deepEqual(packet.finalTransitions.map(t => t.step), [2, 3, 4, 5, 6]);
  assert.ok(packet.monotonicFeatureCandidates.some(candidate =>
    candidate.startValue === 4 && candidate.preWinValue === 1 && candidate.postWinValue === 0));
});

test("win anatomy summarizes the final frame sequence without naming a win condition", () => {
  const transitions = [{ step: 1, level: 1, action: "UP", before: frame(2), after: frame(1) }];
  const packet = buildWinAnatomy(1, transitions, 1);
  assert.match(packet.winningAnimationSummary ?? "", /1 frame transition/);
  assert.match(packet.winningAnimationSummary ?? "", /changed cells/);
});
