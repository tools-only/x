import assert from "node:assert/strict";
import test from "node:test";
import { validateResult, resolvePolicy } from "../demo/layered_orchestration_contract.ts";

const flow = { onSettle: "inherit" } as const;
const bounds = { nativeAllowed: ["python_inspect", "read_component"], nativeRequired: ["read_component"],
  componentsAllowed: ["sample_a"], maxActionsPerPass: 12, maxActionsPerCall: 8, remainingPassActions: 3 };
const tool = { kind: "tool", name: "sample_a", version: 1, hash: "a".repeat(64) } as const;

test("stop flow survives policy validation and host resolution", () => {
  const result = validateResult({ state: null, policy: { use: {}, flow: { onSettle: "stop" } } });
  assert.equal(resolvePolicy(result.policy, [tool], bounds).flow.onSettle, "stop");
  assert.throws(() => validateResult({ state: null, policy: { use: {}, flow: { onSettle: "terminate" } } }), /onSettle/);
});

test("omitted allowances inherit and empty allowances keep only required native tools", () => {
  const inherited = resolvePolicy({ use: {}, flow }, [tool], bounds);
  assert.deepEqual(inherited.use.tools.nativeAllow, ["python_inspect", "read_component"]);
  assert.deepEqual(inherited.use.tools.componentAllow, [tool]);
  const narrowed = resolvePolicy({ use: { tools: { nativeAllow: [], componentAllow: [], prefer: ["sample_a"] } },
    flow: { ...flow, maxActionsPerPass: 99 } }, [tool], bounds);
  assert.deepEqual(narrowed.use.tools.nativeAllow, ["read_component"]);
  assert.deepEqual(narrowed.use.tools.componentAllow, []);
  assert.deepEqual(narrowed.use.tools.prefer, []);
  assert.equal(narrowed.flow.maxActionsPerPass, 12);
  assert.equal(narrowed.flow.maxActionsPerCall, 3);
});

test("a smaller policy window accounts for actions already executed", () => {
  const r = resolvePolicy({ use: {}, flow: { ...flow, maxActionsPerPass: 8 } }, [tool], bounds);
  assert.equal(r.flow.maxActionsPerCall, 0);
});

test("strong missing references reject, while missing offers warn", () => {
  assert.throws(() => resolvePolicy({ use: { skill: ["absent"] }, flow }, [tool], bounds), /skill.*absent/);
  const r = resolvePolicy({ use: { subagent: { offer: ["absent"] } }, flow }, [tool], bounds);
  assert.deepEqual(r.use.subagent.offer, []);
  assert.match(r.warnings.join(), /subagent.*absent/);
});

test("state cap uses serialized UTF-8 bytes", () => {
  const state = "界".repeat(2730);
  assert.equal(validateResult({ state, policy: { use: {}, flow } }).state, state);
  assert.throws(() => validateResult({ state: state + "x", policy: { use: {}, flow } }), /8192/);
});

test("rejects non-JSON values and accessors without invoking them", () => {
  let accessed = false;
  const accessor = { get value() { accessed = true; return 1; } };
  const cycle: Record<string, unknown> = {}; cycle.self = cycle;
  for (const state of [Infinity, undefined, { f: () => 1 }, accessor, cycle, new Date(), [, 1], JSON.parse('{"__proto__":1}')]) {
    assert.throws(() => validateResult({ state, policy: { use: {}, flow } }));
  }
  assert.equal(accessed, false);
});

test("rejects undeclared policy fields and duplicate selections", () => {
  for (const use of [{ subagent: { schedule: [] } }, { prompt: ["same", "same"] }]) {
    assert.throws(() => validateResult({ state: null, policy: { use, flow } }));
  }
  assert.throws(() => validateResult({ state: null, policy: { use: {}, flow: { ...flow, maxActionsPerPass: 0 } } }));
});

test("resolves optional ActionGuards and rejects invalid guard fields", () => {
  const withGuards = resolvePolicy({
    use: {},
    flow,
    guards: { resetPolicy: "avoid_unless_dead", minUntriedBeforeReset: 2, blockKnownFatalEdge: true, hardFatalGuard: true, preflightTools: ["sample_a"] },
  }, [tool], bounds);
  assert.equal(withGuards.guards?.resetPolicy, "avoid_unless_dead");
  assert.equal(withGuards.guards?.minUntriedBeforeReset, 2);
  assert.equal(withGuards.guards?.blockKnownFatalEdge, true);
  assert.equal(withGuards.guards?.hardFatalGuard, true);
  assert.deepEqual(withGuards.guards?.preflightTools, [tool]);
  assert.throws(() => resolvePolicy({ use: {}, flow, guards: { preflightTools: ["missing_tool"] } }, [tool], bounds), /tool.*missing_tool/);
  assert.throws(() => validateResult({ state: null, policy: { use: {}, flow, guards: { minUntriedBeforeReset: 99 } as any } }));
});

test("evolution.onEvents accepts duplicate and milestone and errors list unexpected keys", () => {
  const valid = validateResult({
    state: null,
    policy: {
      use: {},
      flow,
      evolution: { mode: "on_events", onEvents: ["invalid", "duplicate", "milestone", "no_progress"], maxRounds: 4 },
    },
  });
  assert.deepEqual(valid.policy.evolution?.onEvents, ["invalid", "duplicate", "milestone", "no_progress"]);
  assert.throws(
    () => validateResult({ state: null, policy: { use: {}, flow, note: "extra" } as any }),
    /Invalid orchestration policy \(unexpected: note; allowed: use, flow, guards, evolution, controls\)/,
  );
});
