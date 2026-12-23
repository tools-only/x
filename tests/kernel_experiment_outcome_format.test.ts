import assert from "node:assert/strict";
import test from "node:test";
import { formatExperimentOutcome } from "../packages/cognitive-harness/src/kernel/host_pi_compact_dossier.ts";

test("formatExperimentOutcome attributes a resolved outcome to the receipt that settled it", () => {
  const text = formatExperimentOutcome({
    id: "exp@26",
    status: "resolved",
    valid: true,
    score: 112.49860714704708,
    eval_s: 14.6,
    hypothesis: "planned hypothesis",
    test: "Build one candidate (diff >100 lines) implementing one big structural change",
    submitted_hypothesis: "structural rewrite FALSIFIED locally; restored anchor with a small change",
  });
  assert.equal(text, [
    "exp@26 [receipt: valid, score=112.49860714704708, eval=15s]",
    "Planned: Build one candidate (diff >100 lines) implementing one big structural change",
    "Submitted: structural rewrite FALSIFIED locally; restored anchor with a small change",
  ].join("\n"));
});

test("formatExperimentOutcome marks a resolved outcome without submission text", () => {
  const text = formatExperimentOutcome({ id: "exp@7", status: "resolved", valid: false, test: "planned" });
  assert.equal(text, [
    "exp@7 [receipt: invalid]",
    "Planned: planned",
    "Submitted: unknown (submitted=unknown)",
  ].join("\n"));
});

test("formatExperimentOutcome keeps expired and superseded pin status lines", () => {
  assert.equal(
    formatExperimentOutcome({ id: "exp@30", status: "expired", expiry_reason: "duplicate_submission_without_new_eval", test: "old test" }),
    "exp@30 [expired reason=duplicate_submission_without_new_eval]: old test",
  );
  assert.equal(
    formatExperimentOutcome({ id: "exp@8", status: "superseded", superseded_by: "exp@10", test: "old test" }),
    "exp@8 [superseded superseded_by=exp@10]: old test",
  );
});
