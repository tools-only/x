import assert from "node:assert/strict";
import test from "node:test";
import { appendFileSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as core from "../packages/cognitive-harness/src/index.ts";

test("event log recovers valid prefix after a truncated trailing record", () => {
  const path = join(mkdtempSync(join(tmpdir(), "kernel-log-recovery-")), "events.jsonl");
  const log = new core.EventLog(path);
  log.append({ unitId: 1, actor: "task", kind: "action", payload: { step: 1 } });
  log.append({ unitId: 1, actor: "system", kind: "receipt", payload: { step: 2 } });
  appendFileSync(path, '{"seq":3,"ts":"');
  const recovered = new core.EventLog(path);
  assert.equal(recovered.list().length, 2);
  assert.equal(recovered.append({ unitId: 1, actor: "system", kind: "observation", payload: { step: 3 } }).seq, 3);
});

test("event log allocates durable sequences and pages oversized records without loss", () => {
  assert.equal(typeof core.EventLog, "function");
  const path = join(mkdtempSync(join(tmpdir(), "kernel-log-")), "events.jsonl");
  const log = new core.EventLog(path);
  const first = log.append({ unitId: 1, actor: "task", kind: "action", payload: { code: "α".repeat(9000) } });
  assert.equal(first.seq, 1);
  first.payload.code = "mutated";
  const restored = new core.EventLog(path);
  assert.equal(restored.append({ unitId: 1, actor: "system", kind: "receipt", provenance: "evaluator", payload: { valid: false } }).seq, 2);
  const fragments: any[] = [];
  let offset: number | null = 0;
  do {
    const page = restored.page("events", { offset, limit: 2 });
    fragments.push(...page.records);
    offset = page.next_offset;
  } while (offset !== null);
  const recovered = JSON.parse(fragments.filter(item => item.record_index === 0).map(item => item.json_fragment).join(""));
  assert.equal(recovered.payload.code, "α".repeat(9000));
  assert.equal(readFileSync(path, "utf8").trim().split("\n").length, 2);
  assert.throws(() => restored.page("events", { offset: -1, limit: 1 }));
});

test("event resources keep missing usage unknown and exact hashes separate in outcome association", () => {
  assert.equal(typeof core.EventLog, "function");
  const log = new core.EventLog(join(mkdtempSync(join(tmpdir(), "kernel-cost-")), "events.jsonl"));
  log.append({ unitId: 1, actor: "task", kind: "usage", payload: { usage: { input: 20, output: 3 } } });
  log.append({ unitId: 1, actor: "task_child", kind: "usage", payload: {} });
  log.append({ unitId: 1, actor: "review", kind: "review", payload: { elapsed_ms: 12 } });
  const ref = { kind: "tool", name: "normalize", version: 1, hash: "abc" };
  log.append({ unitId: 1, requestId: "r1", actor: "system", kind: "component_exposure", payload: { components: [ref] } });
  log.append({ unitId: 1, requestId: "r1", actor: "task", kind: "bound_use", payload: { component: ref, ok: true } });
  log.append({ unitId: 1, requestId: "r1", actor: "system", kind: "receipt", provenance: "evaluator", payload: { valid: true, score: 2 } });
  const costs = log.resourceBreakdown();
  assert.equal(costs.task.input_tokens, 20);
  assert.equal(costs.task.usage_complete, true);
  assert.equal(costs.task_child.input_tokens, null);
  assert.equal(costs.task_child.missing_usage_events, 1);
  assert.equal(costs.task_child.usage_complete, false);
  assert.equal(costs.review.review_elapsed_ms, 12);
  assert.equal(log.resourceBreakdown(1).task.input_tokens, null);
  assert.deepEqual(log.associateComponents().map(item => [item.hash, item.explicitUseAttempts, item.scoreRange]), [["abc", 1, [2, 2]]]);
});

test("precheck attempts retain exact hashes and timing without overwriting authoritative evaluator results", () => {
  const log = new core.EventLog(join(mkdtempSync(join(tmpdir(), "kernel-precheck-")), "events.jsonl"));
  const ref = { kind: "tool", name: "guard", version: 2, hash: "exact" };
  log.append({ unitId: 1, requestId: "r", actor: "system", kind: "receipt", provenance: "agent_precheck",
    payload: { valid: false, score: 100, checks: [{ ...ref, ok: false, elapsed_ms: 17 }] } });
  log.append({ unitId: 1, requestId: "r", actor: "system", kind: "receipt", provenance: "evaluator", payload: { valid: false, score: -2 } });
  const associated = log.associateComponents();
  assert.equal(associated.length, 1);
  assert.equal(associated[0].precheckAttempts, 1);
  assert.equal(associated[0].precheckElapsedMs, 17);
  assert.deepEqual(associated[0].scoreRange, [-2, -2]);
  assert.equal(associated[0].hash, "exact");
});

test("concurrent log instances over one file allocate unique contiguous sequences", () => {
  const path = join(mkdtempSync(join(tmpdir(), "kernel-log-shared-")), "events.jsonl");
  const first = new core.EventLog(path);
  const second = new core.EventLog(path);
  assert.equal(first.append({ unitId: 1, actor: "task", kind: "usage", payload: { call: 1 } }).seq, 1);
  assert.equal(second.append({ unitId: 1, actor: "task", kind: "action", payload: { call: 2 } }).seq, 2);
  assert.equal(first.append({ unitId: 1, actor: "task", kind: "usage", payload: { call: 3 } }).seq, 3);
  const reloaded = new core.EventLog(path);
  assert.deepEqual(reloaded.list().map(event => event.seq), [1, 2, 3]);
});

test("precheck receipts with proposalRequestId merge with the proposal exposure and evaluator outcome", () => {
  const log = new core.EventLog(join(mkdtempSync(join(tmpdir(), "kernel-precheck-link-")), "events.jsonl"));
  const ref = { kind: "tool", name: "guard", version: 1, hash: "h1" };
  log.append({ unitId: 1, requestId: "propose-1", actor: "system", kind: "component_exposure", payload: { components: [ref] } });
  log.append({ unitId: 1, requestId: "precheck-1", actor: "task", kind: "bound_use",
    payload: { component: ref, proposalRequestId: "propose-1", ok: true } });
  log.append({ unitId: 1, requestId: "precheck-1", actor: "system", kind: "receipt", provenance: "agent_precheck",
    payload: { proposalRequestId: "propose-1", valid: true, checks: [{ ...ref, ok: true, elapsed_ms: 9 }] } });
  log.append({ unitId: 1, requestId: "propose-1", actor: "system", kind: "receipt", provenance: "evaluator",
    payload: { valid: true, score: 1.5 } });
  const associated = log.associateComponents();
  assert.equal(associated.length, 1);
  assert.equal(associated[0].shownRequests, 1);
  assert.equal(associated[0].exposedAttempts, 1);
  assert.equal(associated[0].explicitUseAttempts, 1);
  assert.equal(associated[0].precheckAttempts, 1);
  assert.equal(associated[0].acceptedChecks, 1);
  assert.deepEqual(associated[0].scoreRange, [1.5, 1.5]);
});
