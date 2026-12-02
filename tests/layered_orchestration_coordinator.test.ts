import assert from "node:assert/strict";
import test from "node:test";
import { createPolicyCoordinator, type PolicyRecord } from "../demo/layered_orchestration_coordinator.ts";
import { sourceHash } from "../demo/layered_orchestration_compiler.ts";
import type { LoopView } from "../demo/layered_orchestration_contract.ts";
const source = `import type {LoopEvent,LoopView,PolicyResult} from "@harness/orchestration";
export function initialState(){return {count:0};}
export function reduce(e:LoopEvent,s:{count:number},v:LoopView):PolicyResult{return {state:{count:s.count+1},policy:{use:{},flow:{onSettle:"inherit"}}};}`;
function harness(body = source) {
  let saved: PolicyRecord | null = null, fail = false;
  const view: LoopView = { level: 1, pass: 0, lastPass: { failures: 0, new_states: 0, no_progress: false, completed: false }, budget: { actionsLeft: 20, passActionsLeft: 12, timeLeftMs: 1000 }, components: [], outputs: {} };
  const ports = { persistence: { load: () => structuredClone(saved), commit: (revision: number, next: PolicyRecord) => { if (fail || revision !== (saved?.revision ?? 0)) throw Error("CAS failed"); saved = structuredClone(next); } }, eligible: () => [], bounds: () => ({ nativeAllowed: ["read_component"], nativeRequired: ["read_component"], componentsAllowed: [], maxActionsPerPass: 12, maxActionsPerCall: 8, remainingPassActions: 12 }), emit: () => {} };
  const coordinator = createPolicyCoordinator(ports);
  const consume = (id: number, safe = true, stopped = false) => coordinator.consume({ id, kind: "pass_closed" }, view, { safe, stopped, level: 1 });
  const stage = async () => { const prepared = await coordinator.prepare(body, view); coordinator.stage({ kind: "orchestration", name: "policy", version: 1, hash: sourceHash(`loop-policy-ts-v1\0${body}`) }, prepared); };
  return { coordinator, ports, view, consume, stage, fail: () => { fail = true; } };
}
test("activation waits for safe boundary and hard stop never activates", async () => {
  const h = harness(); await h.stage();
  await h.consume(1, false); assert.equal(h.coordinator.current(), null);
  await h.consume(2, true, true); assert.equal(h.coordinator.current(), null);
  await h.consume(3); assert.deepEqual(h.coordinator.current()?.state, { count: 1 });
});
test("durable commit failure cannot publish candidate or change saved semantic state", async () => {
  const h = harness(); await h.stage(); await h.consume(1);
  const previous = h.ports.persistence.load(); h.fail();
  await assert.rejects(h.consume(2), /CAS/);
  assert.equal(h.coordinator.current(), null);
  assert.deepEqual(h.ports.persistence.load(), previous);
});
test("reconstruction consumes duplicate event only once", async () => {
  const h = harness(); await h.stage(); await h.consume(1); await h.consume(2);
  const previous = h.coordinator.current();
  const recovered = createPolicyCoordinator(h.ports);
  await recovered.consume({ id: 2, kind: "pass_closed" }, h.view, { safe: true, stopped: false, level: 1 });
  assert.deepEqual(recovered.current(), previous);
});
test("three failed events preserve state and disable, with consumed error cursor", async () => {
  const h = harness(source.replace("return {state:", 'if(s.count>0)throw Error("failure");return {state:'));
  await h.stage(); await h.consume(1);
  for (let id = 2; id <= 4; id++) await assert.rejects(h.consume(id), /failure/);
  const saved = h.ports.persistence.load()!;
  assert.deepEqual(saved.state, { count: 1 });
  assert.equal(saved.failures, 3); assert.equal(saved.disabled, true); assert.equal(saved.eventId, 4);
  await h.consume(5); assert.equal(h.ports.persistence.load()?.eventId, 4);
});
test("stage rejects a source version paired with different compiled text", async () => {
  const h = harness(); const prepared = await h.coordinator.prepare(source, h.view);
  assert.throws(() => h.coordinator.stage({ kind: "orchestration", name: "wrong", version: 1, hash: "0".repeat(64) }, prepared), /mismatch/);
});
test("dependencies remain pinned even after leaving and reentering a branch", async () => {
  const conditional = source.replace("use:{}", 'use:{memory:s.count%2===0?["memo"]:[]}');
  const h = harness(conditional);
  let version = 1;
  h.ports.eligible = () => [{ kind: "memory" as const, name: "memo", version, hash: String(version).repeat(64) }];
  await h.stage(); await h.consume(1); // selected
  await h.consume(2); // unselected
  version = 2;
  await assert.rejects(h.consume(3), /revoked/);
  assert.equal(h.coordinator.current(), null);
});
test("disable survives reconstruction instead of reviving saved policy", async () => {
  const h = harness(); await h.stage(); await h.consume(1);
  h.coordinator.disable("withdrawn");
  const recovered = createPolicyCoordinator(h.ports);
  assert.equal(recovered.current(), null);
});
test("revocation survives reconstruction", async () => {
  const h = harness(); await h.stage(); await h.consume(1);
  h.coordinator.invalidate(h.coordinator.current()!.source);
  assert.equal(createPolicyCoordinator(h.ports).current(), null);
});
test("newly selected dependencies resolve against the post-evaluation index", async () => {
  const h = harness(source.replace("use:{}", 'use:{memory:s.count===0?[]:["memo"]}'));
  let reads = 0;
  h.ports.eligible = () => { reads++; return reads <= 4 ? [{ kind: "memory" as const, name: "memo", version: 1, hash: "a".repeat(64) }] : []; };
  await h.stage(); await h.consume(1);
  await assert.rejects(h.consume(2), /reference|revoked/);
  assert.equal(h.coordinator.current(), null);
});
test("recovery rejects corrupted effective policy and source metadata", async () => {
  const h = harness(); await h.stage(); await h.consume(1);
  const original = h.ports.persistence.load()!;
  for (const corrupt of [
    { ...original, source: { ...original.source, kind: "memory" } },
    { ...original, failures: -1 },
    { ...original, effective: { ...original.effective, flow: { ...original.effective.flow, maxActionsPerCall: -1 } } },
    { ...original, dependencies: [{ kind: "memory", name: "memo", version: 0, hash: "bad" }] },
  ]) {
    const recovered = createPolicyCoordinator({ ...h.ports, persistence: { ...h.ports.persistence, load: () => corrupt as any } });
    assert.equal(recovered.current(), null);
  }
});
test("source revocation is checked on recovery and before another evaluation", async () => {
  const h = harness(); await h.stage(); await h.consume(1);
  const revoked = { ...h.ports, sourceValid: () => false };
  assert.equal(createPolicyCoordinator(revoked).current(), null);
});
test("level-scoped source expires while game-scoped source reinitializes", async () => {
  const h = harness(); await h.stage(); await h.consume(1); await h.consume(2);
  const expired = createPolicyCoordinator({ ...h.ports, sourceValid: (_ref: unknown, level: number) => level === 1 });
  await assert.rejects(expired.consume({ id: 3, kind: "level_changed" }, { ...h.view, level: 2 }, { safe: true, stopped: false, level: 2 }), /source|scope/);
  assert.equal(expired.current(), null);
  const game = createPolicyCoordinator({ ...h.ports, sourceValid: () => true });
  await game.consume({ id: 4, kind: "level_changed" }, { ...h.view, level: 2 }, { safe: true, stopped: false, level: 2 });
  assert.deepEqual(game.current()?.state, { count: 1 });
});
test("recovery rejects revoked dependencies before exposing effective state", async () => {
  const h = harness(source.replace("use:{}", 'use:{memory:["memo"]}'));
  h.ports.eligible = () => [{ kind: "memory" as const, name: "memo", version: 1, hash: "a".repeat(64) }];
  await h.stage(); await h.consume(1);
  h.ports.eligible = () => [];
  assert.equal(createPolicyCoordinator(h.ports).current(), null);
});

test("prepare records source identity without advancing live state", async () => {
  const h = harness(); const prepared = await h.coordinator.prepare(source, h.view);
  assert.equal(prepared.compiled.sourceHash, sourceHash(source));
  assert.equal(h.coordinator.current(), null); assert.equal(h.ports.persistence.load(), null);
});

test("guards.preflightTools pins tool dependencies and invalidates on tool update", async () => {
  const guardPolicy = source.replace("flow:{onSettle:\"inherit\"}}", 'flow:{onSettle:"inherit"},guards:{preflightTools:["guard_a"],hardFatalGuard:true}}');
  const h = harness(guardPolicy);
  let version = 1;
  h.ports.eligible = () => [{ kind: "tool" as const, name: "guard_a", version, hash: String(version).repeat(64) }];
  h.ports.bounds = () => ({ nativeAllowed: ["read_component"], nativeRequired: ["read_component"], componentsAllowed: ["guard_a"], maxActionsPerPass: 12, maxActionsPerCall: 8, remainingPassActions: 12 });
  await h.stage();
  await h.consume(1);
  assert.equal(h.coordinator.current()?.effective.guards?.hardFatalGuard, true);
  assert.equal(h.coordinator.current()?.effective.guards?.preflightTools[0]?.name, "guard_a");
  version = 2;
  await assert.rejects(h.consume(2), /revoked/);
  assert.equal(h.coordinator.current(), null);
});
