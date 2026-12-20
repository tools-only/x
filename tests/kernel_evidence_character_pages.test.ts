import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { pageProcessEvidence, publicEvidenceValue } from "../packages/cognitive-harness/src/kernel/host_pi.ts";

test("oversized raw first record is bounded and losslessly recoverable with exact hash", () => {
  const record = { type: "workflow_tool_call", input_sequence: 3, workflow_call: 1, op_index: 2,
    args_public: { padding: "\u0001\\\"".repeat(10000) }, result_public: { padding: "x".repeat(20000), branch: "late-discriminant" } };
  let args: any = { source: "process", raw: true, offset: 0, limit: 1 };
  let full = "", pages = 0;
  do {
    const page = pageProcessEvidence([record], args, x => x);
    assert.ok(JSON.stringify(page).length <= 6000);
    assert.equal(page.records[0].truncated, true);
    full += page.records[0].json_fragment;
    args = page.recovery;
    pages++;
  } while (args);
  assert.ok(pages > 2);
  assert.deepEqual(JSON.parse(full), record);
  assert.equal(createHash("sha256").update(full).digest("hex"), createHash("sha256").update(JSON.stringify(record)).digest("hex"));
  assert.throws(() => pageProcessEvidence([record], { raw: true, record_sha256: "wrong", record_char_offset: 2 }, x => x), /changed/);
});

test("ordinary record pagination and tail pagination retain old offsets", () => {
  const rows = Array.from({ length: 80 }, (_, i) => ({ i }));
  const first = pageProcessEvidence(rows, { offset: 0, limit: 50 }, x => x);
  assert.equal(first.returned, 50); assert.equal(first.next_offset, 50);
  const tail = pageProcessEvidence(rows, { offset: 0, limit: 2, from_tail: true }, x => x);
  assert.deepEqual(tail.records, [{ i: 78 }, { i: 79 }]); assert.equal(tail.next_offset, 2);
});

test("medium records share a page without fragments and preserve forward and tail cursors", () => {
  const rows = Array.from({ length: 5 }, (_, id) => ({ id, result: "x".repeat(1600) }));
  const first = pageProcessEvidence(rows, { raw: true, limit: 5 }, x => x);
  assert.deepEqual(first.records, rows.slice(0, 3));
  assert.equal(first.next_offset, 3);
  assert.ok(JSON.stringify(first).length <= 6000);
  const rest = pageProcessEvidence(rows, { raw: true, offset: first.next_offset, limit: 5 }, x => x);
  assert.deepEqual(rest.records, rows.slice(3));
  assert.equal(rest.next_offset, null);
  const tail = pageProcessEvidence(rows, { raw: true, from_tail: true, limit: 5 }, x => x);
  assert.deepEqual(tail.records, [rows[4]]);
  assert.equal(tail.next_offset, 1);
  const previous = pageProcessEvidence(rows, { raw: true, from_tail: true, offset: 1, limit: 2 }, x => x);
  assert.deepEqual(previous.records, rows.slice(2, 4));
  assert.equal(previous.next_offset, 3);
});

test("oversized tail pagination does not skip records and keeps its cursor direction", () => {
  const rows = [{ id: 1 }, { id: 2, long: "x".repeat(15000) }, { id: 3, long: "y".repeat(15000) }];
  let args: any = { source: "process", raw: true, from_tail: true, offset: 0, limit: 3 };
  let full = "", next: number | null = null;
  do {
    const page = pageProcessEvidence(rows, args, x => x);
    assert.ok(JSON.stringify(page).length <= 6000);
    full += page.records[0].json_fragment;
    next = page.next_offset;
    args = page.recovery;
  } while (args);
  assert.equal(JSON.parse(full).id, 3); assert.equal(next, 1);
  const previous = pageProcessEvidence(rows, { raw: true, from_tail: true, offset: next, limit: 1 }, x => x);
  assert.ok(previous.records[0].json_fragment.startsWith('{"id":2,'));
});

test("public evidence excludes protected fields without changing original values", () => {
  const source = { value: "late", api_key: "secret", result: [{ type: "thinking", text: "hidden" }, { type: "text", text: "public" }] };
  assert.deepEqual(publicEvidenceValue(source), { value: "late", result: [{ type: "text", text: "public" }] });
  assert.equal(source.api_key, "secret");
  assert.equal(publicEvidenceValue({ type: "response.reasoning_text.delta", delta: "ROOT_SENTINEL" }), null);
  assert.deepEqual(publicEvidenceValue({ child: { type: "thinking_delta", delta: "NESTED_SENTINEL" }, channelData: { channel: "analysis", text: "CHANNEL_SENTINEL" }, reasoning_effort: "low" }), { reasoning_effort: "low" });
});
