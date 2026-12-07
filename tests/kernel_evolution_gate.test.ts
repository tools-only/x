import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as core from "../packages/cognitive-harness/src/index.ts";

test("batch tools retain executable workspace roles across revisions and restores", async () => {
  const root = join(mkdtempSync(join(tmpdir(), "gate-roles-")), "components");
  const store = new core.LayeredComponents(root);
  const gate = new core.EvolutionGate(store, { allowedLayers: ["L1"], allowedCarriers: ["tool"] });
  for (const role of ["preflight", "checker", "digest"]) {
    const body = `def ${role}(args):\n    return {"ok": True}`;
    await gate.applyChanges([{ op: "add", kind: "tool", name: role, body, role }]);
    const first = new core.LayeredComponents(root).current("tool", role)!;
    assert.equal(first._host?.auto_scope?.workspace, true);
    assert.equal(first._host?.auto_scope?.role, role);
    assert.equal(first._host?.binding_state, "bound");
    assert.ok(first._host?.binding_note);
    await gate.applyChanges([{ op: "revise", kind: "tool", name: role, body: body + "\n", role }]);
    assert.notEqual(store.current("tool", role)?._host?.binding_note, first._host?.binding_note);
    await gate.applyChanges([{ op: "restore", kind: "tool", name: role, version: 1 }]);
    assert.deepEqual(store.current("tool", role)?._host, first._host);
  }
  await assert.rejects(gate.applyChanges([{ op: "add", kind: "tool", name: "bad_role", body: "def bad_role(args):\n    return args", role: "unknown" }]), /invalid tool role/);
  assert.equal(store.current("tool", "bad_role"), undefined);
});

test("legacy orchestration controls reject the entire batch with executable policy guidance", async () => {
  const store = new core.LayeredComponents(join(mkdtempSync(join(tmpdir(), "gate-controls-")), "components"));
  const gate = new core.EvolutionGate(store, { allowedLayers: ["L2", "L5"], allowedCarriers: ["memory", "orchestration"] });
  await gate.applyChanges([{ op: "add", kind: "orchestration", name: "current", body: JSON.stringify({ mode: "VERIFY", adapt_every: 2 }) }]);
  await assert.rejects(gate.applyChanges([
    { op: "add", kind: "memory", name: "discarded", body: "must roll back" },
    { op: "revise", kind: "orchestration", name: "current", body: JSON.stringify({ controls: { precheckTools: ["check"] } }) },
  ]), /controls.*loop-policy-ts-v1/);
  assert.equal(store.current("memory", "discarded"), undefined);
  assert.equal(store.current("orchestration", "current")?.version, 1);
});

test("batch role edits preserve omitted roles and support clearing and restore overrides", async () => {
  const store = new core.LayeredComponents(join(mkdtempSync(join(tmpdir(), "gate-role-edit-")), "components"));
  const gate = new core.EvolutionGate(store, { allowedLayers: ["L1", "L2"], allowedCarriers: ["tool", "memory"] });
  const body = "def guard(args):\n    return args";
  await gate.applyChanges([{ op: "add", kind: "tool", name: "guard", body, role: "checker" }]);
  await gate.applyChanges([{ op: "revise", kind: "tool", name: "guard", body: body + "\n" }]);
  assert.equal(store.current("tool", "guard")?._host?.auto_scope?.role, "checker");
  await gate.applyChanges([{ op: "revise", kind: "tool", name: "guard", body, role: "" }]);
  assert.equal(store.current("tool", "guard")?._host?.auto_scope?.role, undefined);
  await gate.applyChanges([{ op: "restore", kind: "tool", name: "guard", version: 1, role: "preflight" }]);
  assert.equal(store.current("tool", "guard")?._host?.auto_scope?.role, "preflight");
  await gate.applyChanges([{ op: "revise", kind: "tool", name: "guard", body, role: null }]);
  assert.equal(store.current("tool", "guard")?._host?.auto_scope?.role, undefined);
  await assert.rejects(gate.applyChanges([{ op: "add", kind: "memory", name: "bad", body: "text", role: "checker" }]), /invalid tool role/);
  assert.equal(store.current("memory", "bad"), undefined);
});

test("legacy JSON rejects all executable policy fields without publishing", async () => {
  const store = new core.LayeredComponents(join(mkdtempSync(join(tmpdir(), "gate-fields-")), "components"));
  const gate = new core.EvolutionGate(store, { allowedLayers: ["L5"], allowedCarriers: ["orchestration"] });
  for (const key of ["controls", "guards", "use", "flow", "evolution"]) {
    await assert.rejects(gate.applyChanges([{ op: "add", kind: "orchestration", name: "policy", body: JSON.stringify({ [key]: {} }) }]), /loop-policy-ts-v1/);
    assert.equal(store.current("orchestration", "policy"), undefined);
  }
});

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

test("orchestration rejects max_iterations<=0 and unverified completion claims unless objective completion is verified", async () => {
  let completed = false;
  const store = new core.LayeredComponents(join(mkdtempSync(join(tmpdir(), "gate-completion-")), "components"));
  const gate = new core.EvolutionGate(store, {
    allowedLayers: ["L5"], allowedCarriers: ["orchestration"],
    objectiveCompleted: () => completed,
  });
  await assert.rejects(
    gate.applyChanges([{ op: "add", kind: "orchestration", name: "current", body: JSON.stringify({ max_iterations: 0, goal: "stop" }) }]),
    /max_iterations <= 0/,
  );
  await assert.rejects(
    gate.applyChanges([{ op: "add", kind: "orchestration", name: "current", body: JSON.stringify({ goal: "TASK COMPLETE, score 0.6 is maximum. No new candidates needed." }) }]),
    /local optimum hypothesis/,
  );
  assert.equal(store.current("orchestration", "current"), undefined);
  await gate.applyChanges([{ op: "add", kind: "orchestration", name: "current", body: JSON.stringify({ goal: "local optimum hypothesis at 0.6; switch exploration strategy", mode: "REFRAME" }) }]);
  assert.equal(store.current("orchestration", "current")?.version, 1);
  completed = true;
  await gate.applyChanges([{ op: "revise", kind: "orchestration", name: "current", body: JSON.stringify({ goal: "TASK COMPLETE" }) }]);
  assert.equal(store.current("orchestration", "current")?.version, 2);
});
