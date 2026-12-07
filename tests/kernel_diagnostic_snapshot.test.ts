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

test("diagnostics normalize object actions and provider usage without losing receipt previews", () => {
  const root = mkdtempSync(join(tmpdir(), "kernel-diag-provider-"));
  const log = new core.EventLog(join(root, "events.jsonl"));
  const state = new core.ContinuityStateStore(join(root, "state.json"), {
    facts: new core.FactLedger(join(root, "facts.json")), episodes: new core.EpisodeStore(join(root, "episodes.json")) });
  for (const action of [{ op: "python_eval", code: "print(1)", args: { x: 1 } }, { code: "print(1)", args: { x: 1 }, op: "python_eval" }])
    log.append({ unitId: 1, actor: "task", kind: "action", payload: { action, receipt: { error: "bad input", text: "output", published: ["tool/helper@v1"] } } });
  log.append({ unitId: 1, actor: "task", kind: "usage", payload: { usage: { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17, prompt_tokens_details: { cached_tokens: 3 } } } });
  log.append({ unitId: 1, actor: "task_child", kind: "usage", payload: { usage: { input_tokens: 7, output_tokens: 2, cache_read_input_tokens: 1 } } });
  const result = core.diagnosticSnapshot({ log, continuity: state.snapshot() });
  assert.equal(result.repetition.repeatedActionFingerprints[0]?.count, 2);
  assert.equal(result.repetition.recentActions[0].action, "python_eval");
  assert.equal(result.repetition.recentActions[0].errorPreview, "bad input");
  assert.equal(result.repetition.recentActions[0].outputPreview, "output");
  assert.deepEqual(result.repetition.recentActions[0].published, ["tool/helper@v1"]);
  const resources = result.resourceAndEvolution.resourcesSinceLastReview;
  assert.equal(resources.task.input_tokens, 12);
  assert.equal(resources.task.output_tokens, 5);
  assert.equal(resources.task.cached_input_tokens, 3);
  assert.equal(resources.task.total_tokens, 17);
  assert.equal(resources.task.usage_complete, true);
  assert.equal(resources.task_child.total_tokens, 9);
  assert.equal(resources.task_child.cached_input_tokens, 1);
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
