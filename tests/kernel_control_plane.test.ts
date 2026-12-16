import assert from "node:assert/strict";
import test from "node:test";
import * as core from "../packages/cognitive-harness/src/index.ts";

test("ControlPlane keeps session-initial effort despite agent controls and enforces budgets & provider circuit breaker", () => {
  const cp = new core.ControlPlane({
    budgets: { maxModelCalls: 3, maxTotalTokens: 1000, maxConsecutiveProviderErrors: 2 },
    controls: { phase: "VERIFY", effort: "high", verifyBeforeSubmit: true, compactThresholdRatio: 0.7 },
  });

  const glmDecision = cp.beforeModelCall({ model: "glm-5.3-flash", scope: "propose" });
  assert.equal(glmDecision.action, "allow");
  assert.equal(glmDecision.reasoningEffort, "low");
  assert.equal(cp.getControls().phase, "VERIFY");
  assert.equal("effort" in cp.getControls(), false);
  assert.equal(cp.beforeModelCall({ model: "glm-5.3-flash", scope: "propose", requestedEffort: "medium" }).reasoningEffort, "low");
  cp.setControls({ effort: "high", phase: "VERIFY" });
  assert.equal(cp.beforeModelCall({ model: "glm-5.3-flash", scope: "propose", requestedEffort: "low" }).reasoningEffort, "low");

  const qwenDecision = cp.beforeModelCall({ model: "qwen3.8-27B", scope: "propose" });
  assert.equal(qwenDecision.action, "allow");
  assert.equal(qwenDecision.reasoningEffort, undefined);

  cp.recordModelOutcome({ ok: false, tokens: 100, errorSignature: "HTTP 400" });
  cp.recordModelOutcome({ ok: false, tokens: 100, errorSignature: "HTTP 400" });
  const paused = cp.beforeModelCall({ model: "glm-5.3-flash", scope: "propose" });
  assert.equal(paused.action, "pause");
  assert.equal(paused.reason, "provider_error_circuit_breaker");

  // One success resets consecutive error streak, then third call hits maxModelCalls=3.
  cp.recordModelOutcome({ ok: true, tokens: 100 });
  const halted = cp.beforeModelCall({ model: "glm-5.3-flash", scope: "propose" });
  assert.equal(halted.action, "halt");
  assert.equal(halted.reason, "model call budget exhausted");
});

test("ControlPlane enforces verifyBeforeSubmit phase gate, duplicate guard, tool repeat breaker, and preCompact ratio", () => {
  const cp = new core.ControlPlane({
    budgets: { maxIdenticalToolRepeats: 2, maxConsecutiveDuplicates: 2 },
    controls: { phase: "VERIFY", verifyBeforeSubmit: true, compactThresholdRatio: 0.6 },
  });

  // Unverified submission blocked by phase gate.
  const blocked = cp.beforeToolCall({ name: "submit", isSubmission: true, artifactSha256: "abc" });
  assert.equal(blocked.action, "block");
  assert.match(blocked.reason ?? "", /verifyBeforeSubmit/);

  // A failed verification does not unlock submission; an ok verification does.
  cp.afterToolCall({ name: "python_eval", op: "python_eval", args: "bad()", isLocalVerification: true }, { ok: false, error: "fail" });
  assert.equal(cp.beforeToolCall({ name: "submit", isSubmission: true, artifactSha256: "abc" }).action, "block");

  cp.afterToolCall({ name: "python_eval", op: "python_eval", args: "ok()", isLocalVerification: true }, { ok: true });
  assert.equal(cp.beforeToolCall({ name: "submit", isSubmission: true, artifactSha256: "abc" }).action, "allow");

  // Duplicate hash blocked even after local verification.
  const dup = cp.beforeToolCall({
    name: "submit", isSubmission: true, artifactSha256: "abc", evaluatedArtifactHashes: { abc: "cand_000" },
  });
  assert.equal(dup.action, "block");
  assert.equal(dup.duplicateOf, "cand_000");

  // Identical non-submission tool repeat blocked at threshold 2.
  assert.equal(cp.beforeToolCall({ name: "read", op: "read_process_evidence", args: { source: "public", offset: 0 } }).action, "allow");
  cp.afterToolCall({ name: "read", op: "read_process_evidence", args: { source: "public", offset: 0 } }, { ok: true });
  assert.equal(cp.beforeToolCall({ name: "read", op: "read_process_evidence", args: { source: "public", offset: 0 } }).action, "allow");
  cp.afterToolCall({ name: "read", op: "read_process_evidence", args: { source: "public", offset: 0 } }, { ok: true });
  const repeatBlocked = cp.beforeToolCall({ name: "read", op: "read_process_evidence", args: { source: "public", offset: 0 } });
  assert.equal(repeatBlocked.action, "block");
  assert.equal(repeatBlocked.reason, "repeated_tool_call_circuit_breaker");

  // preCompact uses 0.6 * (1000 - 100 - 100) = 480.
  assert.equal(cp.preCompact({ estimatedTokens: 480, contextLimit: 1000, reserveTokens: 100, desiredOutputTokens: 100 }).shouldCompact, false);
  assert.equal(cp.preCompact({ estimatedTokens: 481, contextLimit: 1000, reserveTokens: 100, desiredOutputTokens: 100 }).shouldCompact, true);

  // Unit settle resets local verification & trips duplicate plateau breaker.
  assert.equal(cp.onUnitSettle({ unitId: 1, valid: true, duplicateOf: "c0", score: 1 }).action, "allow");
  assert.equal(cp.beforeToolCall({ name: "submit", isSubmission: true }).action, "block");
  const plateau = cp.onUnitSettle({ unitId: 2, valid: true, duplicateOf: "c0", score: 1 });
  assert.equal(plateau.action, "pause");
  assert.equal(plateau.reason, "duplicate_plateau_circuit_breaker");
});

test("ControlPlane sanitizes and deduplicates agent-steered diagnosticFocus lenses", () => {
  const cp = new core.ControlPlane();
  cp.setControls({
    phase: "REFRAME",
    diagnosticFocus: ["stagnation", "bogus_lens", "cognitiveProfile", "stagnation"],
  });
  assert.deepEqual(cp.getControls().diagnosticFocus, ["stagnation", "cognitiveProfile"]);

  cp.setControls({ diagnosticFocus: ["not_real"] });
  assert.equal(cp.getControls().diagnosticFocus, undefined);
});
