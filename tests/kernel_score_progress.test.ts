import assert from "node:assert/strict";
import test from "node:test";
import { deriveScoreProgress } from "../packages/cognitive-harness/src/kernel/task_signals.ts";
const receipt = (score: number, extra: object = {}) => ({ status: "executed", valid: true, score, ...extra });
test("progress uses the previous comparable best, not the newly updated best", () => {
  const p = deriveScoreProgress([receipt(99.141), receipt(99.4417)]);
  assert.equal(p.previousBestScore, 99.141);
  assert.equal(p.scoreProgress, 0.3007);
  assert.ok(p.relativeProgress! > 0);
  assert.equal(deriveScoreProgress([receipt(10), receipt(8)]).scoreProgress, -2);
  assert.equal(deriveScoreProgress([receipt(10), receipt(10)]).scoreProgress, 0);
});
test("progress is scoped, excludes non-evidence, and reads every score as higher-is-better", () => {
  for (const extra of [{ status: "rejected", valid: false }, { duplicate: true }, { cache_hit: true }, { infra_error: true }, { scope: "other" }]) {
    assert.equal(deriveScoreProgress([receipt(10), receipt(12, extra)]).scoreProgress, undefined);
  }
  assert.equal(deriveScoreProgress([receipt(12)]).scoreProgress, undefined);
  const zero = deriveScoreProgress([receipt(0), receipt(2)]);
  assert.equal(zero.scoreProgress, 2);
  assert.equal(zero.relativeProgress, undefined);
  // score_direction is not a supported field anywhere, so a receipt carrying it is read like any
  // other: 10 then 8 is a regression on both, and this reader cannot disagree with the trial anchors.
  assert.equal(deriveScoreProgress([receipt(10, { score_direction: "min" }), receipt(8, { score_direction: "min" })]).scoreProgress, -2);
  assert.equal(deriveScoreProgress([receipt(10), receipt(8, { score_direction: "min" })]).scoreProgress, -2);
  assert.equal(deriveScoreProgress([receipt(3, { scope: "a" }), receipt(100, { scope: "b" }), receipt(4, { scope: "a" })]).scoreProgress, 1);
});
