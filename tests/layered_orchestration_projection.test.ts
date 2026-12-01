import assert from "node:assert/strict";
import test from "node:test";
import { projectPolicy } from "../demo/layered_orchestration_projection.ts";
import { resolvePolicy } from "../demo/layered_orchestration_contract.ts";
const ref = { kind: "memory" as const, name: "memo", version: 1, hash: "a".repeat(64) };
const policy = resolvePolicy({ use: { memory: ["memo"] }, flow: { onSettle: "inherit" } }, [ref], { nativeAllowed: [], nativeRequired: [], componentsAllowed: [], maxActionsPerPass: 12, maxActionsPerCall: 8, remainingPassActions: 12 });
test("projection is repeatable and preserves negative evidence", () => {
  const input = { policy, read: () => "Counterevidence: unresolved", maxChars: 1000, statusLine: "policy v1" };
  const first = projectPolicy(input);
  assert.deepEqual(first, projectPolicy(input));
  assert.match(first.text, /Counterevidence: unresolved/);
  assert.deepEqual(first.refs, [ref]);
});
test("small working set emits exact retrieval reference instead of truncated evidence", () => {
  const result = projectPolicy({ policy, read: () => "x".repeat(1000), maxChars: 200, statusLine: "policy v1" });
  assert.deepEqual(result.omitted, [ref]);
  assert.deepEqual(result.refs, []);
  assert.match(result.text, /memory\/memo@1/);
  assert.ok(result.text.length <= 200);
});
