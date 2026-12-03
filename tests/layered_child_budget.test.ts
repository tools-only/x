import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { budgetedChildResult } from "../demo/layered_child_budget.ts";
import { readReportedTokenBudget, reserveReportedTokenBudget } from "../demo/pi_reported_token_ledger.ts";

test("child requests reserve before dispatch, settle total cache-inclusive usage, and decline over budget", async () => {
  const root = mkdtempSync(join(tmpdir(), "child-budget-"));
  const path = join(root, "provider-token-budget.jsonl");
  let calls = 0;
  const reasons: string[] = [];
  const opts = { root, limit: 200, outputTokens: 20, context: { messages: [] },
    onUnmeasured: (reason: "child_abort_pessimistic" | "child_unmeasured_usage") => { reasons.push(reason); } };
  const reply = { usage: { input: 5, output: 3, cacheRead: 7, cacheWrite: 2 } };
  assert.equal(await budgetedChildResult(opts, async () => {
    calls++;
    assert.equal(readReportedTokenBudget(path, 200).reserved, 35);
    return reply;
  }), reply);
  const state = readReportedTokenBudget(path, 200);
  assert.equal(state.reported, 17);
  assert.equal(state.reserved, 0);
  assert.equal(state.unmeasured, false);
  assert.deepEqual(reasons, []);
  const rows = readFileSync(path, "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.equal(rows[1].event, "reported_usage");
  assert.equal(rows[1].tokens, 17);
  assert.equal(rows[1].settlement, undefined);
  await assert.rejects(budgetedChildResult({ ...opts, outputTokens: 200 }, async () => { calls++; return {}; }), /reserve_exceeded/);
  assert.equal(calls, 1);
  assert.equal(reserveReportedTokenBudget(path, 200, 183).reason, null);
});

test("non-abort transport errors retain unknown-cost fail-closed admission", async () => {
  const root = mkdtempSync(join(tmpdir(), "child-unknown-"));
  const path = join(root, "provider-token-budget.jsonl");
  const reasons: string[] = [];
  const opts = { root, limit: 200, outputTokens: 20, context: {},
    onUnmeasured: (reason: "child_abort_pessimistic" | "child_unmeasured_usage") => { reasons.push(reason); } };
  // Text mentioning a timeout is insufficient evidence of a local cancellation.
  const failure = Error("transport timeout with unknown provider state");
  await assert.rejects(budgetedChildResult(opts, async () => { throw failure; }), error => error === failure);
  const state = readReportedTokenBudget(path, 200);
  assert.equal(state.unmeasured, true);
  assert.equal(state.reserved, 0);
  assert.deepEqual(reasons, []);
  assert.equal(reserveReportedTokenBudget(path, 200, 1).reason, "reported_usage_unknown");
  await assert.rejects(budgetedChildResult(opts, async () => ({})), /usage_unknown/);
});

for (const name of ["AbortError", "TimeoutError"]) {
  test(`${name} pessimistically charges the UTF-8 reserve before real parent admission`, async () => {
    const root = mkdtempSync(join(tmpdir(), "child-abort-"));
    const path = join(root, "provider-token-budget.jsonl");
    const notices: Array<{ reason: string; reported: number; reserved: number; unmeasured: boolean }> = [];
    const controller = new AbortController();
    controller.abort();
    const failure = name === "AbortError" ? controller.signal.reason : new DOMException("local deadline", name);
    const opts = { root, limit: 100, outputTokens: 20, context: { text: "é" },
      onUnmeasured: (reason: "child_abort_pessimistic" | "child_unmeasured_usage") => {
        const { reported, reserved, unmeasured } = readReportedTokenBudget(path, 100);
        notices.push({ reason, reported, reserved, unmeasured });
      } };
    await assert.rejects(budgetedChildResult(opts, async () => { throw failure; }), error => error === failure);
    // JSON context is 13 UTF-8 bytes, plus the 20-token output allowance.
    const state = readReportedTokenBudget(path, 100);
    assert.equal(state.reported, 33);
    assert.equal(state.reserved, 0);
    assert.equal(state.unmeasured, false);
    const rows = readFileSync(path, "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.equal(rows.length, 2);
    assert.equal(rows[1].event, "reported_usage");
    assert.equal(rows[1].settlement, "child_abort_pessimistic");
    assert.equal(rows[1].tokens, 33);
    assert.equal(rows[1].scope, "child");
    assert.equal(rows[1].reservation_id, rows[0].reservation_id);
    assert.deepEqual(notices, [{ reason: "child_abort_pessimistic", reported: 33, reserved: 0, unmeasured: false }]);
    const parent = reserveReportedTokenBudget(path, 100, 67);
    assert.equal(parent.reason, null);
    assert.ok(parent.reservation_id);
    assert.equal(reserveReportedTokenBudget(path, 100, 1).reason, "reported_request_reserve_exceeded");
  });
}

for (const [label, usage, stopReason] of [
  ["absent", undefined, "stop"], ["empty", {}, "stop"], ["zero total", { totalTokens: 0 }, "stop"],
  ["zero counters", { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, "stop"],
  ["string total", { totalTokens: "7" }, "stop"], ["negative total", { totalTokens: -1 }, "stop"],
  ["fractional total", { totalTokens: 1.5 }, "stop"], ["unsafe total", { totalTokens: Number.MAX_SAFE_INTEGER + 1 }, "stop"],
  ["invalid cache", { input: 4, output: 2, cacheRead: "1" }, "stop"],
  ["aborted with absent", undefined, "aborted"], ["aborted with zero", { totalTokens: 0 }, "aborted"],
] as const) {
  test(`${label} child usage charges the reserve and preserves parent admission`, async () => {
    const root = mkdtempSync(join(tmpdir(), "child-unmeasured-"));
    const path = join(root, "provider-token-budget.jsonl");
    const reasons: string[] = [];
    const opts = { root, limit: 100, outputTokens: 20, context: {},
      onUnmeasured: (reason: "child_abort_pessimistic" | "child_unmeasured_usage") => { reasons.push(reason); } };
    const reply = { usage, stopReason };
    assert.equal(await budgetedChildResult(opts, async () => reply), reply);
    const state = readReportedTokenBudget(path, 100);
    assert.equal(state.reported, 22);
    assert.equal(state.reserved, 0);
    assert.equal(state.unmeasured, false);
    const rows = readFileSync(path, "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.equal(rows.length, 2);
    assert.equal(rows[1].event, "child_unmeasured_usage");
    assert.equal(rows[1].tokens, 22);
    assert.equal(rows[1].scope, "child");
    assert.equal(rows[1].reservation_id, rows[0].reservation_id);
    assert.deepEqual(reasons, ["child_unmeasured_usage"]);
    assert.equal(reserveReportedTokenBudget(path, 100, 78).reason, null);
  });
}

for (const aborted of [false, true]) {
  test(`a full ${aborted ? "aborted" : "unmeasured"} child reserve still exhausts the budget`, async () => {
    const root = mkdtempSync(join(tmpdir(), "child-exhausted-"));
    const path = join(root, "provider-token-budget.jsonl");
    const opts = { root, limit: 22, outputTokens: 20, context: {} };
    const pending = budgetedChildResult(opts, async () => {
      if (aborted) throw new DOMException("cancelled", "AbortError");
      return {};
    });
    if (aborted) await assert.rejects(pending, { name: "AbortError" });
    else await pending;
    const state = readReportedTokenBudget(path, 22);
    assert.equal(state.reported, 22);
    assert.equal(state.reserved, 0);
    assert.equal(state.unmeasured, false);
    assert.equal(state.exhausted, true);
    assert.equal(reserveReportedTokenBudget(path, 22, 1).reason, "reported_request_reserve_exceeded");
  });
}

test("pending child remains reserved until the underlying result settles", async () => {
  const root = mkdtempSync(join(tmpdir(), "child-pending-"));
  let complete!: (value: any) => void;
  const pending = budgetedChildResult({ root, limit: 200, outputTokens: 20, context: {} }, () => new Promise(resolve => { complete = resolve; }));
  assert.ok(readReportedTokenBudget(join(root, "provider-token-budget.jsonl"), 200).reserved > 0);
  complete({ usage: { totalTokens: 8 } });
  await pending;
  assert.equal(readReportedTokenBudget(join(root, "provider-token-budget.jsonl"), 200).reserved, 0);
});
