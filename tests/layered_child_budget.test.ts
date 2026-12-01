import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { budgetedChildResult } from "../demo/layered_child_budget.ts";
import { readReportedTokenBudget } from "../demo/pi_reported_token_ledger.ts";

test("child requests reserve before dispatch, settle total cache-inclusive usage, and decline over budget", async () => {
  const root = mkdtempSync(join(tmpdir(), "child-budget-"));
  let calls = 0;
  const opts = { root, limit: 200, outputTokens: 20, context: { messages: [] } };
  await budgetedChildResult(opts, async () => { calls++; return { usage: { input: 5, output: 3, cacheRead: 7, cacheWrite: 2 } }; });
  const state = readReportedTokenBudget(join(root, "provider-token-budget.jsonl"), 200);
  assert.equal(state.reported, 17);
  assert.equal(state.reserved, 0);
  await assert.rejects(budgetedChildResult({ ...opts, outputTokens: 200 }, async () => { calls++; return {}; }), /reserve_exceeded/);
  assert.equal(calls, 1);
});

test("failed child with unknown usage stops shared admission", async () => {
  const root = mkdtempSync(join(tmpdir(), "child-unknown-"));
  const opts = { root, limit: 200, outputTokens: 20, context: {} };
  await assert.rejects(budgetedChildResult(opts, async () => { throw Error("transport failed"); }), /transport failed/);
  assert.equal(readReportedTokenBudget(join(root, "provider-token-budget.jsonl"), 200).unmeasured, true);
  await assert.rejects(budgetedChildResult(opts, async () => ({})), /usage_unknown/);
});

test("pending child remains reserved until the underlying result settles", async () => {
  const root = mkdtempSync(join(tmpdir(), "child-pending-"));
  let complete!: (value: any) => void;
  const pending = budgetedChildResult({ root, limit: 200, outputTokens: 20, context: {} }, () => new Promise(resolve => { complete = resolve; }));
  assert.ok(readReportedTokenBudget(join(root, "provider-token-budget.jsonl"), 200).reserved > 0);
  complete({ usage: { totalTokens: 8 } });
  await pending;
  assert.equal(readReportedTokenBudget(join(root, "provider-token-budget.jsonl"), 200).reserved, 0);
});
