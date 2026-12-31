import assert from "node:assert/strict";
import test from "node:test";
import { evaluateSuccessPredicate, normalizeSuccessPredicate, type TrialState } from "../packages/cognitive-harness/src/kernel/trial_controller.ts";

// Blueprint J0 / reproduction table one. `threshold` served as the comparison anchor and the minimum
// improvement at the same time, so a non-negative counter could never satisfy its own predicate, and
// a missing baseline was judged against the component instead of reported as missing evidence.
function trial(predicate: Record<string, unknown>, deltas: Array<Record<string, unknown>>, extra: Record<string, unknown> = {}): TrialState {
  return {
    kind: "tool", name: "t", version: 1, hash: "h", track: "tool", status: "trial",
    remaining: 0, invalidStreak: 0,
    predicate: normalizeSuccessPredicate(predicate),
    deltas: deltas.map(delta => ({ unitId: 1, valid: true, failures: 0, authoritative: true, invocationsManual: 1, ...delta })),
    ...extra,
  } as unknown as TrialState;
}

test("row 1: a non-negative counter can satisfy its own predicate", () => {
  // failures decrease threshold=1, observed 0 failures. Was rolled back: anchor 1 minus observed 0
  // is a delta of 1, which then had to exceed the same 1.
  const got = evaluateSuccessPredicate(trial({ metric: "failures", direction: "decrease", threshold: 1 },
    [{ failures: 0 }]));
  assert.equal(got.satisfied, true, JSON.stringify(got));
  assert.equal(got.inconclusive, false);
  assert.equal(got.target, 1);
  assert.equal(got.observed, 0);
});

test("row 2: a rate at 100% satisfies a 0.8 line", () => {
  const got = evaluateSuccessPredicate(trial({ metric: "valid_rate", direction: "increase", threshold: 0.8 },
    [{ valid: true }, { valid: true }]));
  assert.equal(got.satisfied, true, JSON.stringify(got));
  assert.equal(got.observed, 1);
  assert.equal(got.target, 0.8);
});

test("row 3: a missing baseline is inconclusive, not a rollback", () => {
  // Declares a bar, so the only thing missing is the anchor the host failed to supply.
  const got = evaluateSuccessPredicate(trial({ metric: "score", direction: "increase", compare: "vs_baseline", min_delta: 0.1 },
    [{ score: 1 }]));
  assert.equal(got.satisfied, false);
  assert.equal(got.inconclusive, true, JSON.stringify(got));
  assert.equal(got.anchor, null);
  assert.match(got.reason, /no_anchor_or_target/);

  // Declaring no bar at all is also inconclusive rather than a rollback, and says so first: the
  // declaration is incomplete whatever evidence arrives.
  const noBar = evaluateSuccessPredicate(trial({ metric: "score", direction: "increase", compare: "vs_baseline" },
    [{ score: 1 }]));
  assert.equal(noBar.satisfied, false);
  assert.equal(noBar.inconclusive, true, JSON.stringify(noBar));
  assert.equal(noBar.reason, "no_declared_bar");
});

test("row 4: window_end reads the last observation, not the most favourable one", () => {
  // scores 3 then 1 against `at_least 2`. Math.max promoted it on the 3 it no longer holds.
  const got = evaluateSuccessPredicate(trial({ metric: "score", direction: "at_least", threshold: 2, window: 2 },
    [{ score: 3 }, { score: 1 }]));
  assert.equal(got.compare, "window_end");
  assert.equal(got.observed, 1, JSON.stringify(got));
  assert.equal(got.satisfied, false);
  assert.equal(got.inconclusive, false, "the test ran and was failed, which is a verdict");
});

test("row 5: an at_least line is inclusive", () => {
  const got = evaluateSuccessPredicate(trial({ metric: "score", direction: "at_least", threshold: 1, window: 1 },
    [{ score: 1 }]));
  assert.equal(got.satisfied, true, JSON.stringify(got));
});

test("target and min_delta are orthogonal: one is a line, the other an improvement", () => {
  const scored = (score: number, baselineScore: number, predicate: Record<string, unknown>) =>
    evaluateSuccessPredicate(trial(predicate, [{ score }], { baselineScore }));

  // min_delta alone: 0.05 of improvement is not enough when 0.2 is demanded.
  assert.equal(scored(0.55, 0.5, { metric: "score", direction: "increase", min_delta: 0.2 }).satisfied, false);
  assert.equal(scored(0.75, 0.5, { metric: "score", direction: "increase", min_delta: 0.2 }).satisfied, true);

  // Unset min_delta used to mean "must actually improve", which promoted a 0.01 move on a 0.05-sd
  // metric. "It went up at all" is a coin flip at zero effect, so it is now no claim at all.
  assert.equal(scored(0.5, 0.5, { metric: "score", direction: "increase" }).satisfied, false);
  const unbarred = scored(0.51, 0.5, { metric: "score", direction: "increase" });
  assert.equal(unbarred.satisfied, false, JSON.stringify(unbarred));
  assert.equal(unbarred.inconclusive, true, "an unfalsifiable predicate is unjudged, not failed");
  assert.equal(unbarred.reason, "no_declared_bar");
  // The same move passes once a magnitude is named that it actually clears.
  assert.equal(scored(0.51, 0.5, { metric: "score", direction: "increase", min_delta: 0.01 }).satisfied, true);

  // target alone, with no baseline to improve on, is still judged rather than left inconclusive.
  const noBaseline = evaluateSuccessPredicate(trial({ metric: "score", direction: "increase", target: 0.9 }, [{ score: 0.95 }]));
  assert.equal(noBaseline.satisfied, true, JSON.stringify(noBaseline));
  assert.equal(noBaseline.inconclusive, false);
});

test("require_adoption failing is a verdict, while no observation at all is not", () => {
  const notAdopted = evaluateSuccessPredicate(trial({ metric: "score", direction: "at_least", threshold: 1, require_adoption: true },
    [{ score: 5, invocationsManual: 0, interventions: 0, reads: 0 }]));
  assert.equal(notAdopted.satisfied, false);
  assert.equal(notAdopted.inconclusive, false, "the component was available and went unused: that is a finding");
  assert.equal(notAdopted.reason, "not_adopted_in_window");

  const nothingSeen = evaluateSuccessPredicate(trial({ metric: "score", direction: "at_least", threshold: 1 }, []));
  assert.equal(nothingSeen.inconclusive, true);
  assert.equal(nothingSeen.reason, "insufficient_authoritative_observations");
});
