import assert from "node:assert/strict";
import test from "node:test";
import { reviewEvidence, reviseFinding } from "../packages/cognitive-harness/src/kernel/review_evidence.ts";

test("version evidence keeps publication, task adoption and author checks separate", () => {
  const events = [
    { sequence: 1, actor: "adapt", type: "component_change", kind: "tool", name: "measure", version: 1 },
    { sequence: 3, actor: "task", type: "tool", tool: "measure", component_version: 1, ok: true },
    { sequence: 4, actor: "adapt", type: "component_change", kind: "tool", name: "measure", version: 2 },
    { sequence: 5, actor: "task", type: "component_exposure", kind: "tool", name: "measure", version: 2 },
    { sequence: 7, actor: "adapt", type: "component_read", kind: "tool", name: "measure", version: 2 },
  ];
  const checks = [{ sequence: 4, tool: "measure", version: 1, status: "unknown" }];
  const summary = reviewEvidence(events, checks, [], [], 8);
  assert.equal(summary.component_versions.length, 2);
  assert.equal(summary.component_versions[0].task_invocations, 1);
  assert.equal(summary.component_versions[0].checks[0].status, "unknown");
  assert.equal(summary.component_versions[1].task_invocations, 0);
  assert.equal(summary.component_versions[1].task_exposures, 1);
  assert.equal(summary.component_versions[1].task_reads, 0);
  assert.equal(summary.component_versions[1].semantic_effect, "unverified");
  const legacy = reviewEvidence(events, [{ sequence: 6, tool: "measure", status: "supported" }], [], [], 8);
  assert.ok(legacy.component_versions.every(entry => entry.check_count === 0));
});

test("reported tool outcomes stay separate from invocation failures and stage counts", () => {
  const summary = reviewEvidence([
    { sequence: 1, actor: "task", type: "tool", tool: "preflight", component_version: 1, ok: true, reported_ok: false, reported_stage: "empty_source" },
    { sequence: 2, actor: "task", type: "tool", tool: "preflight", component_version: 1, ok: true, reported_ok: false, reported_stage: " compile " },
    { sequence: 3, actor: "task", type: "tool", tool: "preflight", component_version: 1, ok: true, reported_ok: true, reported_stage: "empty_source" },
    { sequence: 4, actor: "task", type: "tool", tool: "preflight", component_version: 1, ok: false },
  ], [], [], [], 4);
  const version = summary.component_versions[0];
  assert.equal(version.task_invocations, 4);
  assert.equal(version.task_invocation_errors, 1);
  assert.equal(version.reported_ok_false, 2);
  assert.deepEqual(version.reported_stage, { empty_source: 2, compile: 1 });
  assert.equal(version.last_task_invocation?.ok, false);
});

test("resource accounting retains missing usage and separates TASK from ADAPT", () => {
  const summary = reviewEvidence([
    { sequence: 1, actor: "task", type: "usage", usage: { input: 10, output: 2, cacheRead: 3 } },
    { sequence: 1, actor: "task", type: "tool", elapsed_ms: 8 },
    { sequence: 2, actor: "adapt", type: "usage", usage: { input: 5 } },
    { sequence: 2, actor: "adapt", type: "usage", usage: {}, incomplete: true },
  ], [], [{ sequence: 2, elapsed_ms: 15 }], [], 2);
  assert.equal(summary.resources.task.input_tokens, 10);
  assert.equal(summary.resources.task.cached_input_tokens, 3);
  assert.equal(summary.resources.task.tool_elapsed_ms, 8);
  assert.equal(summary.resources.adapt.output_tokens, null);
  assert.equal(summary.resources.adapt.missing_usage_events, 1);
  assert.equal(summary.resources.adapt.review_elapsed_ms, 15);
  assert.equal(summary.resources.adapt.usage_complete, false);
});

test("open authored findings survive old windows, carry evidence, and close only explicitly", () => {
  const finding = reviseFinding([], { id: "check_association", statement: "Association remains uncertain", evidence_sequences: [1], next_check: "Compare a later observation" }, 2);
  const summary = reviewEvidence([], [], [], finding, 100);
  assert.equal(summary.open_findings[0].version, 1);
  assert.equal(summary.open_findings[0].followup_checks.length, 0);
  assert.equal(summary.open_findings[0].assessment, "agent_judgment_pending");
  assert.throws(() => reviseFinding(finding, { id: "check_association", close_reason: "", status: "closed" }, 100), /reason/);
  const closed = reviseFinding(finding, { id: "check_association", status: "closed", close_reason: "No longer applicable", evidence_sequences: [99] }, 100);
  assert.equal(closed[0].version, 2);
  assert.equal(reviewEvidence([], [], [], closed, 101).open_findings.length, 0);
  assert.throws(() => reviseFinding(finding, { id: "other", statement: "future", evidence_sequences: [999] }, 3), /synchronized/);
  assert.equal(finding[0].status, "open");
  const linked = reviseFinding([], { id: "linked_check", statement: "Still uncertain", component: "memory/evidence", evidence_sequences: [1] }, 2);
  const observed = reviewEvidence([], [{ sequence: 3, memory: "evidence", version: 1, status: "supported" }], [], linked, 100);
  assert.equal(observed.open_findings[0].followup_checks[0].status, "supported");
  assert.equal(observed.open_findings[0].status, "open");
});

test("reviseFinding accepts hyphenated IDs and reports clear separate validation errors", () => {
  const opened = reviseFinding([], { id: "finding-unscored-iou", statement: "IoU remains unscored", evidence_sequences: [1] }, 2);
  assert.equal(opened[0].id, "finding-unscored-iou");
  assert.equal(opened[0].status, "open");
  const closed = reviseFinding(opened, { id: "finding-unscored-iou", status: "closed", close_reason: "Score arrived" }, 5);
  assert.equal(closed[0].status, "closed");
  assert.equal(closed[0].version, 2);
  assert.throws(() => reviseFinding([], { id: "finding-empty", statement: "   " }, 2), /non-empty statement/);
  assert.throws(() => reviseFinding([], { id: "Bad_ID!", statement: "invalid id" }, 2), /finding id must match/);
});
