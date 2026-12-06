import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as core from "../packages/cognitive-harness/src/index.ts";

test("diagnostics expose five mechanical friction groups without inventing semantics", () => {
  assert.equal(typeof core.diagnosticSnapshot, "function");
  const root = mkdtempSync(join(tmpdir(), "kernel-diag-"));
  const log = new core.EventLog(join(root, "events.jsonl"));
  const state = new core.ContinuityStateStore(join(root, "state.json"), {
    facts: new core.FactLedger(join(root, "facts.json")), episodes: new core.EpisodeStore(join(root, "episodes.json")) });
  state.updateQuestion({ id: "test_zero", statement: "Does zero fail?" });
  const ref = { kind: "tool", name: "normalize", version: 1, hash: "abc" };
  state.setCapabilities([{ ...ref, layer: "L1", status: "active" },
    { kind: "memory", name: "assumption", version: 1, hash: "def", layer: "L3", status: "contradicted", verification: "counterexample" },
    { kind: "memory", name: "guess", version: 1, hash: "ghi", layer: "L2", status: "active", verification: "unverified" }]);
  for (let unitId = 1; unitId <= 2; unitId++) {
    log.append({ unitId, actor: "task", kind: "action", payload: { action: "run_python", code: "print(1)", elapsed_ms: 10 } });
    log.append({ unitId, requestId: `r${unitId}`, actor: "system", kind: "component_exposure", payload: { components: [ref] } });
    log.append({ unitId, requestId: `r${unitId}`, actor: "task", kind: "bound_use", payload: { component: ref, ok: false } });
    log.append({ unitId, requestId: `r${unitId}`, actor: "system", kind: "unit_outcome", provenance: "evaluator",
      payload: { valid: false, noProgress: true, summary: "syntax error", failureSignature: "SyntaxError" } });
  }
  log.append({ unitId: 2, actor: "review", kind: "review", payload: { completed: true, changes: 0 } });
  log.append({ unitId: 2, actor: "task_child", kind: "usage", payload: {} });
  const result = core.diagnosticSnapshot({ log, continuity: state.snapshot(), rejectedLineageHashes: ["h1", "h1", "h2"] });
  assert.equal(result.repetition.repeatedActionFingerprints[0].count, 2);
  assert.equal(result.repetition.repeatedActionFingerprints[0].totalElapsedMs, 20);
  assert.equal(result.stagnation.noProgressStreak, 2);
  assert.equal(result.stagnation.consecutiveInvalidUnits, 2);
  assert.deepEqual(result.stagnation.repeatedFailureSignatures, [{ signature: "SyntaxError", count: 2, lastSeq: 8 }]);
  assert.deepEqual(result.epistemicGaps.unverifiedMemories, ["memory/guess@v1:ghi"]);
  assert.deepEqual(result.epistemicGaps.contradictedComponents, ["memory/assumption@v1:def"]);
  assert.equal(result.epistemicGaps.openQuestionCount, 1);
  assert.equal(result.capabilityFriction.unprecheckedExternalFailures, 2);
  assert.deepEqual(result.capabilityFriction.failingTools, [{ ref: "tool/normalize@v1:abc", errors: 2, attempts: 2 }]);
  assert.equal(result.capabilityFriction.unusedShownComponents[0].shownRequests, 2);
  assert.equal(result.resourceAndEvolution.reviewsCompleted, 1);
  assert.equal(result.resourceAndEvolution.consecutiveNoChangeReviews, 1);
  assert.equal(result.resourceAndEvolution.rejectedLineageHashes, 2);
  assert.equal(result.resourceAndEvolution.resourcesSinceLastReview.task_child.usage_complete, false);
});

test("successful outcomes reset streaks and prechecks do not become external failures", () => {
  assert.equal(typeof core.diagnosticSnapshot, "function");
  const root = mkdtempSync(join(tmpdir(), "kernel-diag-clean-"));
  const log = new core.EventLog(join(root, "events.jsonl"));
  const state = new core.ContinuityStateStore(join(root, "state.json"), {
    facts: new core.FactLedger(join(root, "facts.json")), episodes: new core.EpisodeStore(join(root, "episodes.json")) });
  const empty = core.diagnosticSnapshot({ log, continuity: state.snapshot() });
  assert.equal(core.renderDiagnosticSummary(empty), "");
  const ref = { kind: "tool", name: "guard", version: 1, hash: "xyz" };
  log.append({ unitId: 1, actor: "system", kind: "unit_outcome", provenance: "evaluator", payload: { valid: false, noProgress: true } });
  log.append({ unitId: 2, requestId: "r2", actor: "system", kind: "receipt", provenance: "agent_precheck", payload: { valid: false } });
  log.append({ unitId: 2, requestId: "r2", actor: "system", kind: "unit_outcome", provenance: "evaluator",
    payload: { valid: false, checks: [{ ...ref, ok: false, elapsed_ms: 7 }] } });
  log.append({ unitId: 3, actor: "system", kind: "unit_outcome", provenance: "evaluator", payload: { valid: true, noProgress: false } });
  const result = core.diagnosticSnapshot({ log, continuity: state.snapshot() });
  assert.equal(result.stagnation.noProgressStreak, 0);
  assert.equal(result.stagnation.consecutiveInvalidUnits, 0);
  assert.equal(result.capabilityFriction.unprecheckedExternalFailures, 1);
  assert.deepEqual(result.capabilityFriction.precheckStats, [{ ref: "tool/guard@v1:xyz", attempts: 1, accepted: 0, elapsedMs: 7 }]);
  assert.ok(core.renderDiagnosticSummary(result).length > 0);
});
