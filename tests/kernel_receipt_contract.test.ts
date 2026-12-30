import assert from "node:assert/strict";
import test from "node:test";
import * as core from "../packages/cognitive-harness/src/index.ts";

function freshTrial(): { controller: core.TrialController; ref: { kind: "tool"; name: "x"; version: 1; hash: "a" } } {
  const controller = new core.TrialController({ invalidStreak: 100 });
  const ref = { kind: "tool" as const, name: "x", version: 1, hash: "a" };
  // A predicate-backed trial is what actually exercises the remaining-window sparing path
  // (trial_controller.ts only spares `remaining` on a non-verdict when hasPredicate or advisoryOnly).
  controller.activate(ref, 1, { predicate: { metric: "valid_rate", direction: "at_least", target: 1, window: 10 } });
  return { controller, ref };
}

test("receipt contract: valid evaluated submission decrements the window and resets the streak", () => {
  const { controller } = freshTrial();
  const before = controller.current()!;
  const { trial } = controller.record({ unitId: 2, valid: true, failures: 0, authoritative: true, submitted: true, evaluated: true });
  assert.equal(trial.remaining, before.remaining - 1);
  assert.equal(trial.invalidStreak, 0);
});

test("receipt contract: invalid evaluated submission (content failure) decrements the window and advances the streak", () => {
  const { controller } = freshTrial();
  const before = controller.current()!;
  const { trial } = controller.record({ unitId: 2, valid: false, failures: 1, authoritative: true, submitted: true, evaluated: true });
  assert.equal(trial.remaining, before.remaining - 1);
  assert.equal(trial.invalidStreak, before.invalidStreak + 1);
});

test("receipt contract: evaluator exception (infra) spares both the window and the streak", () => {
  const { controller } = freshTrial();
  const before = controller.current()!;
  const { trial } = controller.record({ unitId: 2, valid: false, failures: 0, authoritative: true, submitted: true, evaluated: false, infraError: true });
  assert.equal(trial.remaining, before.remaining);
  assert.equal(trial.invalidStreak, before.invalidStreak);
});

test("receipt contract: evaluator timeout behaves like a content failure, not like an infra error", () => {
  const { controller } = freshTrial();
  const before = controller.current()!;
  const { trial } = controller.record({ unitId: 2, valid: false, failures: 1, authoritative: true, submitted: true, evaluated: true });
  assert.equal(trial.remaining, before.remaining - 1);
  assert.equal(trial.invalidStreak, before.invalidStreak + 1);
});

test("receipt contract: no submission, not infra, spares both the window and the streak", () => {
  const { controller } = freshTrial();
  const before = controller.current()!;
  const { trial } = controller.record({ unitId: 2, valid: false, failures: 0, authoritative: true, submitted: false, evaluated: false });
  assert.equal(trial.remaining, before.remaining);
  assert.equal(trial.invalidStreak, before.invalidStreak);
});

test("receipt contract: no submission, provider infra, spares both the window and the streak", () => {
  const { controller } = freshTrial();
  const before = controller.current()!;
  const { trial } = controller.record({ unitId: 2, valid: false, failures: 0, authoritative: true, submitted: false, evaluated: false, infraError: true });
  assert.equal(trial.remaining, before.remaining);
  assert.equal(trial.invalidStreak, before.invalidStreak);
});

test("receipt contract: a duplicate spares both the window and the streak", () => {
  const { controller } = freshTrial();
  const before = controller.current()!;
  const { trial } = controller.record({ unitId: 2, valid: false, failures: 0, authoritative: true, submitted: true, evaluated: false, duplicate: true });
  assert.equal(trial.remaining, before.remaining);
  assert.equal(trial.invalidStreak, before.invalidStreak);
});

test("receipt contract: a noisy valid evaluation still decrements the window and the noisy flag survives to the trial outcome", () => {
  const { controller } = freshTrial();
  const before = controller.current()!;
  const { trial } = controller.record({ unitId: 2, valid: true, failures: 0, authoritative: true, submitted: true, evaluated: true, noisy: true });
  assert.equal(trial.remaining, before.remaining - 1);
  assert.equal(trial.invalidStreak, 0);
  assert.equal(trial.deltas.at(-1)?.noisy, true);
});
