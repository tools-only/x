import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as core from "../packages/cognitive-harness/src/index.ts";

test("evolution gate preserves the component head when validation rejects a candidate", async () => {
  const store = new core.LayeredComponents(join(mkdtempSync(join(tmpdir(), "gate-validation-")), "components"));
  const gate = new core.EvolutionGate(store, { allowedLayers: ["L1"], allowedCarriers: ["tool"] });
  const original = await gate.publish({ kind: "tool", name: "run", body: "def run(args):\n    return args", layer: "L1", scope: "run" });
  const rejecting = new core.EvolutionGate(store, { allowedLayers: ["L1"], allowedCarriers: ["tool"], validate: () => ({ ok: false, reason: "domain replay failed" }) });
  await assert.rejects(() => rejecting.publish({ kind: "tool", name: "run", body: "def run(args):\n    return None", layer: "L1", scope: "run" }), /domain replay failed/);
  assert.equal(store.current("tool", "run")?.hash, original.item.hash);
});

test("Python syntax and entry-contract rejection leave the published tool intact", async () => {
  const store = new core.LayeredComponents(join(mkdtempSync(join(tmpdir(), "gate-python-")), "components"));
  const gate = new core.EvolutionGate(store, { allowedLayers: ["L1"], allowedCarriers: ["tool"] });
  const original = await gate.publish({ kind: "tool", name: "helper", body: "def helper(args):\n    return args", scope: "run" });
  for (const body of ["def helper(args):\n  return (", "def helper(a, b):\n    return a", "async def helper(args):\n    return args"]) {
    await assert.rejects(gate.publish({ kind: "tool", name: "helper", body, scope: "library" }), /Python|function|argument|SyntaxError/);
    assert.equal(store.current("tool", "helper")?.hash, original.item.hash);
    assert.equal(store.lineageFor("tool", "helper").length, 1);
  }
});

test("evolution gate rejects invalid candidates without changing the component head", async () => {
  const store = new core.LayeredComponents(join(mkdtempSync(join(tmpdir(), "gate-")), "components"));
  const gate = new core.EvolutionGate(store, { allowedLayers: ["L1", "L2", "L3", "L4", "L5"], allowedCarriers: ["tool", "memory", "skill", "prompt", "subagent", "orchestration"] });
  await assert.rejects(() => gate.publish({ kind: "tool", name: "bad_tool", body: "", layer: "L1", scope: "run" }), /body/);
  assert.equal(store.current("tool", "bad_tool"), undefined);
});

test("evolution gate compiles orchestration before changing the component head", async () => {
  const store = new core.LayeredComponents(join(mkdtempSync(join(tmpdir(), "gate-policy-")), "components"));
  const gate = new core.EvolutionGate(store, { allowedLayers: ["L5"], allowedCarriers: ["orchestration"] });
  await assert.rejects(() => gate.publish({ kind: "orchestration", name: "scheduler",
    body: "// loop-policy-ts-v1\nexport const initialState = null;", layer: "L5", scope: "run" }));
  assert.equal(store.current("orchestration", "scheduler"), undefined);
});

test("evolution gate applies batches atomically and keeps the live store synchronized", async () => {
  const root = join(mkdtempSync(join(tmpdir(), "gate-batch-")), "components");
  const store = new core.LayeredComponents(root);
  const gate = new core.EvolutionGate(store, { allowedLayers: ["L2"], allowedCarriers: ["memory"] });
  await gate.publish({ kind: "memory", name: "rule", body: "baseline", layer: "L2", scope: "run" });
  await assert.rejects(() => gate.applyChanges([
    { op: "revise", kind: "memory", name: "rule", body: "discarded", layer: "L2" },
    { op: "add", kind: "memory", name: "empty", body: "", layer: "L2" },
  ]), /body/);
  assert.equal(new core.LayeredComponents(root).current("memory", "rule")?.version, 1);
  assert.equal(store.current("memory", "empty"), undefined);
  assert.equal(store.lineageFor("memory", "rule").length, 1);
  await gate.applyChanges([{ op: "revise", kind: "memory", name: "rule", body: "accepted", layer: "L2" }]);
  assert.equal(store.current("memory", "rule")?.body, "accepted");
  assert.equal(store.current("memory", "rule")?.version, 2);
  await gate.applyChanges([{ op: "restore", kind: "memory", name: "rule", version: 1, layer: "L2" }]);
  assert.equal(store.current("memory", "rule")?.body, "baseline");
  assert.equal(store.current("memory", "rule")?.version, 3);
});

test("evolution gate rejects a previously rolled back body and publishes a valid candidate", async () => {
  const store = new core.LayeredComponents(join(mkdtempSync(join(tmpdir(), "gate-lineage-")), "components"));
  const gate = new core.EvolutionGate(store, { allowedLayers: ["L1"], allowedCarriers: ["tool"] });
  const body = "def run(value):\n    return value";
  const first = await gate.publish({ kind: "tool", name: "run", body, layer: "L1", scope: "run" });
  store.recordLineage({ id: `tool/run@v${first.item.version}`, kind: "tool", name: "run", version: first.item.version,
    parent_version: null, level: 1, step: 0, body_hash: first.item.hash, hypothesis_tag: "tool/run", verdict: "rolled_back" });
  await assert.rejects(() => gate.publish({ kind: "tool", name: "run", body, layer: "L1", scope: "run" }), /rejected/);
});
