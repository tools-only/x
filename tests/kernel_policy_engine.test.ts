import assert from "node:assert/strict";
import test from "node:test";
import { defaultPolicy, PolicyEngine } from "../packages/cognitive-harness/src/index.ts";
import { validateResult } from "../packages/cognitive-harness/src/layered_orchestration_contract.ts";

test("policy engine rejects malformed policy results before activation", () => {
  assert.throws(() => validateResult({ state: null, policy: { use: {}, flow: { onSettle: "invalid" } } }), /onSettle/);
});

test("policy engine returns the default policy when evaluation fails", async () => {
  const engine = new PolicyEngine(defaultPolicy, async () => { throw new Error("bad policy"); });
  const result = await engine.evaluate({ kind: "activated", id: 1 });
  assert.equal(result.policy.flow.onSettle, "inherit");
  assert.equal(result.fallback, true);
});

test("policy engine validates evaluator output and falls back on malformed policy", async () => {
  const engine = new PolicyEngine(defaultPolicy, async () => ({
    ...defaultPolicy, flow: { onSettle: "invalid" as "inherit" },
  }));
  const result = await engine.evaluate({ kind: "activated", id: 1 });
  assert.equal(result.fallback, true);
  assert.equal(result.policy.flow.onSettle, "inherit");
});

test("evolution mode survives policy validation and invalid modes are rejected", () => {
  assert.equal(validateResult({ state: null, policy: { ...defaultPolicy, evolution: { mode: "in_task" } } }).policy.evolution?.mode, "in_task");
  assert.throws(() => validateResult({ state: null, policy: { ...defaultPolicy, evolution: { mode: "always" } } }), /evolution.mode/);
});

test("periodic review waits for a completed unit interval", async () => {
  const engine = new PolicyEngine({ ...defaultPolicy, evolution: { mode: "periodic", everyNUnits: 2, maxRounds: 1 } });
  assert.equal((await engine.evaluate({ kind: "activated", id: 1 })).reviewRounds, 0);
  assert.equal((await engine.evaluate({ kind: "unit_closed", id: 2 })).reviewRounds, 0);
  assert.equal((await engine.evaluate({ kind: "tools_completed", id: 3 })).reviewRounds, 0);
  assert.equal((await engine.evaluate({ kind: "unit_closed", id: 4 })).reviewRounds, 1);
});

test("event review only runs for requested outcome signals", async () => {
  const engine = new PolicyEngine({ ...defaultPolicy, evolution: { mode: "on_events", onEvents: ["invalid"], maxRounds: 2 } });
  assert.equal((await engine.evaluate({ kind: "unit_closed", id: 1 })).reviewRounds, 0);
  assert.equal((await engine.evaluate({ kind: "unit_closed", id: 2, signals: ["invalid"] })).reviewRounds, 2);
});

test("in task policy events do not schedule review rounds", async () => {
  const engine = new PolicyEngine({ ...defaultPolicy, evolution: { mode: "in_task", maxRounds: 0 } });
  assert.equal((await engine.evaluate({ kind: "unit_closed", id: 1 })).reviewRounds, 0);
});
