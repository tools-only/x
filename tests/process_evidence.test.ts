import assert from "node:assert/strict";
import test from "node:test";
import { pageProcessEvidence, associateComponentOutcomes } from "../packages/cognitive-harness/src/process_evidence.ts";

test("large evidence is recoverable across bounded pages with stable offsets", () => {
  const original = { type: "action", code: "??\n".repeat(7000), receipt: "complete" };
  let offset = 0;
  const fragments: string[] = [];
  do {
    const page = pageProcessEvidence([original], { offset, limit: 20 });
    assert.ok(JSON.stringify(page).length < 14000);
    fragments.push(...page.records.map((row: any) => row.json_fragment));
    if (page.next_offset === null) break;
    assert.ok(page.next_offset > offset);
    offset = page.next_offset;
  } while (true);
  assert.deepEqual(JSON.parse(fragments.join("")), original);
  assert.throws(() => pageProcessEvidence([], { offset: -1, limit: 1 }), /offset/);
  assert.throws(() => pageProcessEvidence([], { offset: 0, limit: 0 }), /limit/);
  assert.deepEqual(pageProcessEvidence([], { offset: 0, limit: 5 }).records, []);
});

test("evidence equality selection preserves original fragment indices and duplicate matches", () => {
  const rows = [{ id: "other", text: "x".repeat(9000) },
    { id: "wanted", valid: true, text: "y".repeat(5000) },
    { id: "wanted", valid: false }, { id: "wanted", valid: true, value: 7 }];
  const fragments: string[] = [];
  let offset = 0;
  do {
    const page = pageProcessEvidence(rows, { offset, limit: 2, where: { id: "wanted", valid: true } });
    for (const row of page.records as any[]) {
      if (row.json_fragment) { assert.equal(row.record_index, 1); fragments.push(row.json_fragment); }
      else assert.deepEqual(row, rows[3]);
    }
    if (page.next_offset === null) break;
    offset = page.next_offset;
  } while (true);
  assert.deepEqual(JSON.parse(fragments.join("")), rows[1]);
  assert.deepEqual(pageProcessEvidence(rows, { offset: 0, limit: 20, where: { id: "absent" } }).records, []);
  assert.equal(pageProcessEvidence([{ value: 0 }, { value: false }, { value: null }, {}],
    { offset: 0, limit: 20, where: { value: null } }).records.length, 1);
  assert.equal(pageProcessEvidence([Object.create({ id: "wanted" })],
    { offset: 0, limit: 20, where: { id: "wanted" } }).records.length, 0);
  for (const where of [null, [], {}, { id: {} }, { id: [] }, { id: Infinity },
    { constructor: "x" }, { id: "x".repeat(1025) }, Object.fromEntries(Array.from({ length: 9 }, (_, i) => [String(i), i]))]) {
    assert.throws(() => pageProcessEvidence(rows, { offset: 0, limit: 1, where }), /where/);
  }
});

test("component outcomes keep exact versions, duplicates and unscored exposure separate", () => {
  const first = { kind: "tool", name: "validate", version: 1, hash: "hash1" };
  const timedCheck = { ...first, ok: true, elapsed_ms: 13 };
  const next = { ...first, version: 2, hash: "hash2" };
  const rows = associateComponentOutcomes([
    { requestId: "a", components: [first] }, { requestId: "b", components: [next] },
    { requestId: "unscored", components: [first] },
    { requestId: "duplicate", components: [first] },
  ], [
    { requestId: "a", artifactHash: "same", valid: true, score: 10, used: ["tool/validate@v1"] },
    { requestId: "b", artifactHash: "same", valid: false, score: 0, used: [] },
    { requestId: "c", artifactHash: "other", valid: true, score: 12, used: [], checks: [timedCheck] },
    { requestId: "duplicate", artifactHash: "same", valid: true, score: 11, used: [] },
    { requestId: "missing", valid: true, score: 99, used: ["tool/validate@v1"] },
  ]);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0], { ...first, shownRequests: 3, unscoredRequests: 1,
    evaluatedAttempts: 3, exposedAttempts: 2, explicitUseAttempts: 1, precheckAttempts: 1,
    acceptedChecks: 1, timedChecks: 1, precheckElapsedMs: 13,
    validAttempts: 3, uniqueArtifacts: 2, scoreRange: [10,12] });
  assert.equal(rows[1].evaluatedAttempts, 1);
  assert.equal(rows[1].validAttempts, 0);
  assert.deepEqual(rows[1].scoreRange, [0,0]);
});


test("newly bound use joins an outcome without inventing exposure or crediting failed versions", () => {
  const ref = { kind: "tool", name: "check", version: 2, hash: "exact-v2" };
  const failed = { ...ref, version: 3, hash: "exact-v3" };
  const rows = associateComponentOutcomes([], [{ requestId: "attempt", valid: true, score: 12, artifactHash: "candidate" }], [
    { requestId: "attempt", component: ref, ok: true },
    { requestId: "attempt", component: ref, ok: true },
    { requestId: "attempt", component: failed, ok: false },
  ]);
  assert.deepEqual(rows, [{ ...ref, shownRequests: 0, unscoredRequests: 0,
    evaluatedAttempts: 1, exposedAttempts: 0, explicitUseAttempts: 1, precheckAttempts: 0,
    acceptedChecks: 0, timedChecks: 0, precheckElapsedMs: 0,
    validAttempts: 1, uniqueArtifacts: 1, scoreRange: [12,12] }]);
  const unscored = associateComponentOutcomes([], [], [{ requestId: "unfinished", component: ref, ok: true }]);
  assert.equal(unscored[0].evaluatedAttempts, 0);
  assert.equal(unscored[0].explicitUseAttempts, 0);
  assert.equal(unscored[0].scoreRange, null);
});

test("checker costs include rejection while legacy untimed checks remain distinguishable", () => {
  const ref = { kind: "tool", name: "validate", version: 1, hash: "exact" };
  const rows = associateComponentOutcomes([], [
    { requestId: "rejected", valid: false, checks: [{ ...ref, ok: false, elapsed_ms: 17 }] },
    { requestId: "accepted", valid: true, checks: [{ ...ref, ok: true, elapsed_ms: 0 }] },
    { requestId: "legacy", valid: true, checks: [{ ...ref, ok: true }] },
  ]);
  assert.equal(rows[0].precheckAttempts, 3);
  assert.equal(rows[0].acceptedChecks, 2);
  assert.equal(rows[0].timedChecks, 2);
  assert.equal(rows[0].precheckElapsedMs, 17);
  assert.equal(rows[0].explicitUseAttempts, 0);
  assert.equal(rows[0].scoreRange, null);
  assert.equal("elapsed_ms" in rows[0], false);
});
