import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as core from "../packages/cognitive-harness/src/index.ts";

const changeMetadata = {
  rationale: "Keep this fixture focused on gate behavior",
  use_when: "when exercising the corresponding gate case",
  expectation: "the gate should preserve the asserted behavior",
};
const withChangeMetadata = (changes: unknown[]) => changes.map(change => ({
  ...changeMetadata, ...(change as Record<string, unknown>),
}));
function createGate(store: core.LayeredComponents, options: ConstructorParameters<typeof core.EvolutionGate>[1]) {
  const gate = new core.EvolutionGate(store, options);
  const applyChanges = gate.applyChanges.bind(gate);
  const validateChanges = gate.validateChanges.bind(gate);
  gate.applyChanges = changes => applyChanges(withChangeMetadata(changes));
  gate.validateChanges = changes => validateChanges(withChangeMetadata(changes));
  return gate;
}

test("unique local edits revise a component atomically and reject ambiguous replacements", async () => {
  const store = new core.LayeredComponents(join(mkdtempSync(join(tmpdir(), "gate-edits-")), "components"));
  const gate = createGate(store, { allowedLayers: ["L2"], allowedCarriers: ["memory"] });
  await gate.applyChanges([{ op: "add", kind: "memory", name: "rule", body: "alpha beta alpha" }]);
  assert.match(JSON.stringify(await gate.validateChanges([{ op: "revise", kind: "memory", name: "rule", edits: [{ find: "alpha", replace: "x" }] }])), /exactly once/);
  await assert.rejects(gate.applyChanges([{ op: "revise", kind: "memory", name: "rule", edits: [{ find: "alpha", replace: "x" }] }]), /exactly once/);
  assert.equal(store.current("memory", "rule")?.body, "alpha beta alpha");
  await gate.applyChanges([{ op: "revise", kind: "memory", name: "rule", edits: [{ find: "beta", replace: "gamma" }] }]);
  assert.equal(store.current("memory", "rule")?.body, "alpha gamma alpha");
  await assert.rejects(gate.applyChanges([{ op: "revise", kind: "memory", name: "rule", body: "x", edits: [{ find: "alpha", replace: "x" }] }]), /mutually exclusive/);
});

test("local edits validate tool source and workflow activation rejects a new static LoopSpec", async () => {
  const store = new core.LayeredComponents(join(mkdtempSync(join(tmpdir(), "gate-workflow-edits-")), "components"));
  const gate = createGate(store, { allowedLayers: ["L1", "L5"], allowedCarriers: ["tool", "orchestration"] });
  await gate.applyChanges([{ op: "add", kind: "tool", name: "check", body: "def check(args):\n    return {'ok': True}", role: "invariant" }]);
  await assert.rejects(gate.applyChanges([{ op: "revise", kind: "tool", name: "check", edits: [{ find: "return {'ok': True}", replace: "return (" }] }]), /SyntaxError|invalid syntax/);
  assert.match(store.current("tool", "check")!.body, /'ok': True/);
  await gate.applyChanges([{ op: "revise", kind: "tool", name: "check", edits: [{ find: "True", replace: "False" }] }]);
  assert.match(store.current("tool", "check")!.body, /'ok': False/);
  await gate.applyChanges([{ op: "add", kind: "orchestration", name: "workflow", body: core.DEFAULT_WORKFLOW_V0 }]);
  await assert.rejects(gate.applyChanges([{ op: "add", kind: "orchestration", name: "legacy", body: '{"mode":"EXPLORE"}' }]), /static JSON LoopSpec/);
  await assert.rejects(gate.publish({ kind: "orchestration", name: "legacy_direct", body: '{"mode":"EXPLORE"}', scope: "run" }), /static JSON LoopSpec/);
  assert.equal(store.current("orchestration", "legacy"), undefined);
});

test("batch tools retain executable workspace roles across revisions and restores", async () => {
  const root = join(mkdtempSync(join(tmpdir(), "gate-roles-")), "components");
  const store = new core.LayeredComponents(root);
  const gate = createGate(store, { allowedLayers: ["L1"], allowedCarriers: ["tool"] });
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
  const gate = createGate(store, { allowedLayers: ["L2", "L5"], allowedCarriers: ["memory", "orchestration"] });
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
  const gate = createGate(store, { allowedLayers: ["L1", "L2"], allowedCarriers: ["tool", "memory"] });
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
  const gate = createGate(store, { allowedLayers: ["L5"], allowedCarriers: ["orchestration"] });
  for (const key of ["controls", "guards", "use", "flow", "evolution"]) {
    await assert.rejects(gate.applyChanges([{ op: "add", kind: "orchestration", name: "policy", body: JSON.stringify({ [key]: {} }) }]), /loop-policy-ts-v1/);
    assert.equal(store.current("orchestration", "policy"), undefined);
  }
});

test("evolution gate preserves the component head when validation rejects a candidate", async () => {
  const store = new core.LayeredComponents(join(mkdtempSync(join(tmpdir(), "gate-validation-")), "components"));
  const gate = createGate(store, { allowedLayers: ["L1"], allowedCarriers: ["tool"] });
  const original = await gate.publish({ kind: "tool", name: "run", body: "def run(args):\n    return args", layer: "L1", scope: "run" });
  const rejecting = createGate(store, { allowedLayers: ["L1"], allowedCarriers: ["tool"], validate: () => ({ ok: false, reason: "domain replay failed" }) });
  await assert.rejects(() => rejecting.publish({ kind: "tool", name: "run", body: "def run(args):\n    return None", layer: "L1", scope: "run" }), /domain replay failed/);
  assert.equal(store.current("tool", "run")?.hash, original.item.hash);
});

test("Python syntax and entry-contract rejection leave the published tool intact", async () => {
  const store = new core.LayeredComponents(join(mkdtempSync(join(tmpdir(), "gate-python-")), "components"));
  const gate = createGate(store, { allowedLayers: ["L1"], allowedCarriers: ["tool"] });
  const original = await gate.publish({ kind: "tool", name: "helper", body: "def helper(args):\n    return args", scope: "run" });
  for (const body of ["def helper(args):\n  return (", "def helper(a, b):\n    return a", "async def helper(args):\n    return args"]) {
    await assert.rejects(gate.publish({ kind: "tool", name: "helper", body, scope: "library" }), /Python|function|argument|SyntaxError/);
    assert.equal(store.current("tool", "helper")?.hash, original.item.hash);
    assert.equal(store.lineageFor("tool", "helper").length, 1);
  }
});

test("evolution gate rejects invalid candidates without changing the component head", async () => {
  const store = new core.LayeredComponents(join(mkdtempSync(join(tmpdir(), "gate-")), "components"));
  const gate = createGate(store, { allowedLayers: ["L1", "L2", "L3", "L4", "L5"], allowedCarriers: ["tool", "memory", "skill", "prompt", "subagent", "orchestration"] });
  await assert.rejects(() => gate.publish({ kind: "tool", name: "bad_tool", body: "", layer: "L1", scope: "run" }), /body/);
  assert.equal(store.current("tool", "bad_tool"), undefined);
});

test("evolution gate compiles orchestration before changing the component head", async () => {
  const store = new core.LayeredComponents(join(mkdtempSync(join(tmpdir(), "gate-policy-")), "components"));
  const gate = createGate(store, { allowedLayers: ["L5"], allowedCarriers: ["orchestration"] });
  await assert.rejects(() => gate.publish({ kind: "orchestration", name: "scheduler",
    body: "// loop-policy-ts-v1\nexport const initialState = null;", layer: "L5", scope: "run" }));
  assert.equal(store.current("orchestration", "scheduler"), undefined);
});

test("evolution gate applies batches atomically and keeps the live store synchronized", async () => {
  const root = join(mkdtempSync(join(tmpdir(), "gate-batch-")), "components");
  const store = new core.LayeredComponents(root);
  const gate = createGate(store, { allowedLayers: ["L2"], allowedCarriers: ["memory"] });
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
  const gate = createGate(store, { allowedLayers: ["L1"], allowedCarriers: ["tool"] });
  const body = "def run(value):\n    return value";
  const first = await gate.publish({ kind: "tool", name: "run", body, layer: "L1", scope: "run" });
  store.recordLineage({ id: `tool/run@v${first.item.version}`, kind: "tool", name: "run", version: first.item.version,
    parent_version: null, level: 1, step: 0, body_hash: first.item.hash, hypothesis_tag: "tool/run", verdict: "rolled_back" });
  await assert.rejects(() => gate.publish({ kind: "tool", name: "run", body, layer: "L1", scope: "run" }), /rejected/);
});

test("orchestration rejects max_iterations<=0 and unverified completion claims unless objective completion is verified", async () => {
  let completed = false;
  const store = new core.LayeredComponents(join(mkdtempSync(join(tmpdir(), "gate-completion-")), "components"));
  const gate = createGate(store, {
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

test("evolution gate blocks revising unexercised on-demand components while allowing hook binding, retire, restore, add, and used revisions", async () => {
  const usage = new Map<string, { uses: number; shown: number }>([
    ["skill/playbook", { uses: 0, shown: 2 }],
    ["subagent/reviewer", { uses: 0, shown: 1 }],
    ["tool/lint", { uses: 0, shown: 0 }],
    ["memory/note", { uses: 0, shown: 3 }],
  ]);
  const store = new core.LayeredComponents(join(mkdtempSync(join(tmpdir(), "gate-unexercised-")), "components"));
  const alwaysGate = createGate(store, {
    allowedLayers: ["L1", "L2", "L3", "L4"],
    allowedCarriers: ["tool", "memory", "skill", "subagent"],
    enforceUsageForRevise: "always",
    componentUsage: (kind, name) => usage.get(`${kind}/${name}`) ?? { uses: 0, shown: 0 },
  });
  await alwaysGate.applyChanges([
    { op: "add", kind: "skill", name: "playbook", body: "Step 1", summary: "Playbook", layer: "L3" },
    { op: "add", kind: "subagent", name: "reviewer", body: "Check", summary: "Reviewer", layer: "L4" },
    { op: "add", kind: "tool", name: "lint", body: "def lint(args):\n    return {'ok': True}", summary: "Lint", layer: "L1" },
    { op: "add", kind: "memory", name: "note", body: "Initial hypothesis", summary: "Note", layer: "L2" },
  ]);
  await assert.rejects(alwaysGate.applyChanges([{ op: "revise", kind: "skill", name: "playbook", body: "Step 2", summary: "Playbook v2" }]), /cannot revise unexercised skill\/playbook/);
  await assert.rejects(alwaysGate.applyChanges([{ op: "revise", kind: "subagent", name: "reviewer", body: "Check 2", summary: "Reviewer v2" }]), /cannot revise unexercised subagent\/reviewer/);
  await assert.rejects(alwaysGate.applyChanges([{ op: "revise", kind: "tool", name: "lint", body: "def lint(args):\n    return {'ok': False}" }]), /cannot revise unexercised tool\/lint/);

  // Passive memory revisions remain allowed, and adding a new component remains allowed.
  await alwaysGate.applyChanges([
    { op: "revise", kind: "memory", name: "note", body: "Refined hypothesis", summary: "Note v2" },
    { op: "add", kind: "skill", name: "new_method", body: "Step A", summary: "New skill", layer: "L3" },
  ]);

  // Attaching an automatic role hook to an unexercised manual tool is allowed so it enters the loop.
  await alwaysGate.applyChanges([{ op: "revise", kind: "tool", name: "lint", body: "def lint(args):\n    return {'ok': 'bad' not in args.get('code', '')}", role: "preflight" }]);
  assert.equal(store.current("tool", "lint")?._host?.auto_scope?.role, "preflight");

  // Once exercised, revising the skill succeeds; retiring and restoring unexercised components also remain allowed.
  usage.set("skill/playbook", { uses: 1, shown: 2 });
  await alwaysGate.applyChanges([
    { op: "revise", kind: "skill", name: "playbook", body: "Step 1 refined from feedback", summary: "Playbook v2" },
    { op: "retire", kind: "subagent", name: "reviewer" },
  ]);
  assert.equal(store.current("skill", "playbook")?.version, 2);
  await alwaysGate.applyChanges([{ op: "restore", kind: "skill", name: "playbook", version: 1 }]);
  assert.equal(store.current("skill", "playbook")?.version, 3);

  // after_exposure mode permits same-turn revisions when shown=0, but blocks once shown without use.
  const exposureGate = createGate(store, {
    allowedLayers: ["L1", "L3"],
    allowedCarriers: ["tool", "skill"],
    enforceUsageForRevise: "after_exposure",
    componentUsage: (kind, name) => usage.get(`${kind}/${name}`) ?? { uses: 0, shown: 0 },
  });
  await exposureGate.applyChanges([{ op: "add", kind: "tool", name: "draft_tool", body: "def draft_tool(args):\n    return args" }]);
  await exposureGate.applyChanges([{ op: "revise", kind: "tool", name: "draft_tool", body: "def draft_tool(args):\n    return {'x': args}" }]);
  usage.set("tool/draft_tool", { uses: 0, shown: 1 });
  await assert.rejects(exposureGate.applyChanges([{ op: "revise", kind: "tool", name: "draft_tool", body: "def draft_tool(args):\n    return {'y': args}" }]), /cannot revise unexercised tool\/draft_tool/);
});

test("retire, restore, and an empty changes batch legally omit use_when and expectation, while add and revise still require them", async () => {
  const store = new core.LayeredComponents(join(mkdtempSync(join(tmpdir(), "gate-metadata-narrow-")), "components"));
  const rawGate = new core.EvolutionGate(store, { allowedLayers: ["L1", "L2"], allowedCarriers: ["memory", "skill"] });
  const rationale = { rationale: "stop paying for a rule the evidence outgrew" };

  // add/revise keep the full metadata contract.
  await rawGate.applyChanges([{ op: "add", kind: "memory", name: "law", body: "value", layer: "L2" }]).then(() => { throw new Error("unreachable"); }, (error: unknown) => {
    assert.match(String(error), /missing required change metadata: rationale, use_when, expectation/);
  });
  await rawGate.applyChanges([{ op: "add", kind: "memory", name: "law", body: "value", layer: "L2",
    rationale: "records the observed bound", use_when: "when the bound is checked", expectation: "the bound holds on the next attempt" }]);
  assert.equal(store.current("memory", "law")?.version, 1);
  await assert.rejects(
    rawGate.applyChanges([{ op: "revise", kind: "memory", name: "law", body: "value2", layer: "L2", rationale: "tighten" }]),
    /missing required change metadata: use_when, expectation/,
  );
  await assert.rejects(
    rawGate.applyChanges([{ op: "add", kind: "memory", name: "law2", body: "x", layer: "L2", use_when: "when needed", expectation: "it works" }]),
    /missing required change metadata: rationale/,
  );

  // retire needs only a rationale.
  await rawGate.applyChanges([{ op: "retire", kind: "memory", name: "law", ...rationale }]);
  assert.equal(store.current("memory", "law")?.retired, true);

  // restore needs only a rationale.
  await rawGate.applyChanges([{ op: "restore", kind: "memory", name: "law", version: 1, rationale: "the bound was lifted for a different reason" }]);
  assert.ok(!store.current("memory", "law")?.retired, "restored head is active again");

  // An empty changes batch stays legal without any metadata.
  await rawGate.applyChanges([]);

  // Validation strength is untouched: retire still rejects edits and unknown ops still fail.
  await assert.rejects(
    rawGate.applyChanges([{ op: "retire", kind: "memory", name: "law", edits: [{ find: "v", replace: "x" }], ...rationale }]),
    /edits require revise/,
  );
  await assert.rejects(
    rawGate.applyChanges([{ op: "replace", kind: "memory", name: "law", ...rationale }]),
    /invalid component operation|missing required change metadata/,
  );
});

test("validateChanges collects all per-item errors non-destructively without mutating the store", async () => {
  const root = join(mkdtempSync(join(tmpdir(), "gate-validate-batch-")), "components");
  const store = new core.LayeredComponents(root);
  const gate = createGate(store, {
    allowedLayers: ["L1", "L2", "L3"],
    allowedCarriers: ["tool", "memory", "skill"],
  });
  await gate.applyChanges([{ op: "add", kind: "memory", name: "base_fact", body: "Initial fact", layer: "L2" }]);
  const beforeHash = store.current("memory", "base_fact")?.hash;

  const issues = await gate.validateChanges([
    { op: "revise", kind: "memory", name: "base_fact", body: "Updated fact", layer: "L2" },
    { op: "revise", kind: "skill", name: null, body: "Missing name", summary: "No name", layer: "L3" },
    { op: "add", kind: "tool", name: "bad_role", body: "def bad_role(args):\n    return args", role: "unknown" },
    { op: "add", kind: "memory", name: "valid_after_errors", body: "Should roll back", layer: "L2" },
  ]);

  assert.equal(issues.length, 2);
  assert.equal(issues[0]?.index, 1);
  assert.equal(issues[0]?.kind, "skill");
  assert.match(issues[0]?.error ?? "", /component name is required/);
  assert.equal(issues[1]?.index, 2);
  assert.equal(issues[1]?.name, "bad_role");
  assert.match(issues[1]?.error ?? "", /invalid tool role/);

  // Live store must remain completely untouched after validateChanges.
  assert.equal(store.current("memory", "base_fact")?.version, 1);
  assert.equal(store.current("memory", "base_fact")?.hash, beforeHash);
  assert.equal(store.current("memory", "valid_after_errors"), undefined);
});

test("unverified memory revisions are capped at v3 unless verified or contradicted", async () => {
  const root = join(mkdtempSync(join(tmpdir(), "gate-mem-cap-")), "components");
  const store = new core.LayeredComponents(root);
  const gate = createGate(store, {
    allowedLayers: ["L1", "L2"],
    allowedCarriers: ["tool", "memory"],
    enforceUsageForRevise: "always",
  });
  await gate.applyChanges([{ op: "add", kind: "memory", name: "diary", body: "v1", layer: "L2" }]);
  await gate.applyChanges([{ op: "revise", kind: "memory", name: "diary", body: "v2", layer: "L2" }]);
  await gate.applyChanges([{ op: "revise", kind: "memory", name: "diary", body: "v3", layer: "L2" }]);
  assert.equal(store.current("memory", "diary")?.version, 3);

  await assert.rejects(
    gate.applyChanges([{ op: "revise", kind: "memory", name: "diary", body: "v4", layer: "L2" }]),
    /cannot revise unverified memory\/diary beyond v3/,
  );

  // Attaching a verify rule or contradicting the memory unlocks further revision.
  await gate.applyChanges([
    { op: "add", kind: "tool", name: "check_diary", body: "def check_diary(args):\n    return {'status': 'supported', 'witness': 'ok'}", layer: "L1" },
    { op: "revise", kind: "memory", name: "diary", body: "v4 verified", layer: "L2", verify: { rule: "check:tool:check_diary" } },
  ]);
  assert.equal(store.current("memory", "diary")?.version, 4);

  await gate.applyChanges([{ op: "add", kind: "memory", name: "refuted", body: "c1", layer: "L2" }]);
  await gate.applyChanges([{ op: "revise", kind: "memory", name: "refuted", body: "c2", layer: "L2" }]);
  await gate.applyChanges([{ op: "revise", kind: "memory", name: "refuted", body: "c3", layer: "L2" }]);
  store.markStatus("memory", "refuted", "contradicted");
  await gate.applyChanges([{ op: "revise", kind: "memory", name: "refuted", body: "c4 repaired", layer: "L2" }]);
  assert.equal(store.current("memory", "refuted")?.version, 4);
});

test("loop-policy-json-v1 lowers declarative JSON policies into executable loop-policy-ts-v1 while untagged JSON stays rejected", async () => {
  const storeRoot = join(mkdtempSync(join(tmpdir(), "gate-json-policy-")), "components");
  const store = new core.LayeredComponents(storeRoot);
  const gate = createGate(store, { allowedLayers: ["L5"], allowedCarriers: ["orchestration"] });
  const declarative = [
    "// loop-policy-json-v1",
    JSON.stringify({
      controls: { phase: "VERIFY", verifyBeforeSubmit: true, diagnosticFocus: ["capabilityFriction"] },
      evolution: { mode: "on_events", onEvents: ["invalid", "no_progress"], maxRounds: 1 },
    }),
  ].join("\n");
  const applied = await gate.applyChanges([
    { op: "add", kind: "orchestration", name: "verify_policy", body: declarative, layer: "L5", summary: "Verify before submit" },
  ]);
  assert.equal(applied.length, 1);
  const saved = store.current("orchestration", "verify_policy");
  assert.ok(saved);
  assert.match(saved.body, /^\/\/ loop-policy-ts-v1/);
  assert.equal(saved.format, "loop-policy-ts-v1");

  const effective = await core.evaluateDomainPolicy({
    body: saved.body,
    source: { kind: "orchestration", name: saved.name, version: saved.version, hash: saved.hash },
    eventId: 1,
    statePath: join(storeRoot, "policy-eval.json"),
    eligible: [],
    bounds: { nativeAllowed: [], nativeRequired: [], componentsAllowed: [], maxActionsPerPass: 0, maxActionsPerCall: 0, remainingPassActions: 0 },
    view: { level: 0, pass: 1, lastPass: { failures: 1, no_progress: false, new_states: 0, completed: false }, budget: { actionsLeft: 0, passActionsLeft: 0, timeLeftMs: 0 }, components: [], outputs: {} },
  });
  assert.equal(effective.controls?.phase, "VERIFY");
  assert.equal(effective.controls?.verifyBeforeSubmit, true);
  assert.deepEqual(effective.controls?.diagnosticFocus, ["capabilityFriction"]);

  await assert.rejects(
    gate.applyChanges([{ op: "add", kind: "orchestration", name: "bad_json_policy", body: '{"unknownField":123}', format: "loop-policy-json-v1", layer: "L5" }]),
    /unsupported loop-policy-json-v1 field/,
  );
  await assert.rejects(
    gate.applyChanges([{ op: "add", kind: "orchestration", name: "legacy_untagged", body: JSON.stringify({ controls: { phase: "VERIFY" } }), layer: "L5" }]),
    /use \/\/ loop-policy-ts-v1/,
  );
});

test("W3-4: REQUIRED_METADATA drives actionable per-op field guidance and exempts retire/restore/[]", async () => {
  const storeRoot = join(mkdtempSync(join(tmpdir(), "gate-meta-guidance-")), "components");
  const store = new core.LayeredComponents(storeRoot);
  const rawGate = new core.EvolutionGate(store, { allowedLayers: ["L2", "L3"], allowedCarriers: ["memory", "skill"] });

  assert.deepEqual(core.REQUIRED_METADATA.add, ["rationale", "use_when", "expectation"]);
  assert.deepEqual(core.REQUIRED_METADATA.revise, ["rationale", "use_when", "expectation"]);
  assert.deepEqual(core.REQUIRED_METADATA.retire, ["rationale"]);
  assert.deepEqual(core.REQUIRED_METADATA.restore, ["rationale"]);
  assert.match(core.formatMetadataSchemaHint(), /add\/revise require/);

  // 1. add missing rationale only -> lists rationale + semantic description
  const missingOne = await rawGate.validateChanges([
    { op: "add", kind: "memory", name: "m1", body: "fact", layer: "L2", use_when: "always", expectation: "helps" },
  ]);
  assert.equal(missingOne.length, 1);
  assert.match(missingOne[0]!.error, /rationale \(why this component exists\)/);
  assert.match(missingOne[0]!.error, /Resubmit the same change with this field/);

  // 2. add missing all three -> lists all three at once
  const missingAll = await rawGate.validateChanges([
    { op: "add", kind: "memory", name: "m1", body: "fact", layer: "L2" },
  ]);
  assert.equal(missingAll.length, 1);
  assert.match(missingAll[0]!.error, /rationale \(why this component exists\)/);
  assert.match(missingAll[0]!.error, /use_when \(when the model should reach for it\)/);
  assert.match(missingAll[0]!.error, /expectation \(what observable outcome it predicts\)/);
  assert.match(missingAll[0]!.error, /Resubmit the same change with these fields/);

  // 3. add with all three fields -> passes
  const applied = await rawGate.applyChanges([
    { op: "add", kind: "memory", name: "m1", body: "fact", layer: "L2", rationale: "r", use_when: "u", expectation: "e" },
  ]);
  assert.equal(applied.length, 1);

  // 4. revise missing fields -> lists missing fields with descriptions
  const reviseMissing = await rawGate.validateChanges([
    { op: "revise", kind: "memory", name: "m1", body: "fact2", layer: "L2", rationale: "r2" },
  ]);
  assert.equal(reviseMissing.length, 1);
  assert.match(reviseMissing[0]!.error, /use_when \(when the model should reach for it\)/);
  assert.match(reviseMissing[0]!.error, /expectation \(what observable outcome it predicts\)/);

  // 5. [] / retire / restore do not require all three fields
  assert.deepEqual(await rawGate.validateChanges([]), []);
  assert.deepEqual(await rawGate.validateChanges([{ op: "retire", kind: "memory", name: "m1", rationale: "done" }]), []);
  assert.deepEqual(await rawGate.validateChanges([{ op: "restore", kind: "memory", name: "m1", version: 1, rationale: "needed" }]), []);
});

test("partial batch apply commits valid cognitive entries even when a sibling tool fails dry-run", async () => {
  const store = new core.LayeredComponents(join(mkdtempSync(join(tmpdir(), "gate-partial-")), "components"));
  const gate = new core.EvolutionGate(store, {
    allowedLayers: ["L1", "L2", "L3"],
    allowedCarriers: ["memory", "skill", "tool"],
    validate: candidate => candidate.kind === "tool"
      ? { ok: false, reason: "dry-run rejected tool/sha256_hotpath_check: false positive on historical valid unit #1" }
      : { ok: true },
  });
  const result = await gate.applyChangesPartial(withChangeMetadata([
    { op: "add", kind: "memory", name: "sha256_submetric_law", body: "Compare hard submetrics before trusting totals.", layer: "L2" },
    { op: "add", kind: "skill", name: "small_stream_first", summary: "Stream small inputs before large ones.", body: "Measure small streams first.", layer: "L3" },
    { op: "add", kind: "tool", name: "sha256_hotpath_check", role: "invariant", body: "def sha256_hotpath_check(args):\n    return {'ok': True}", layer: "L1" },
  ]));
  assert.deepEqual(result.applied.map(entry => [entry.index, entry.item.kind, entry.item.name]), [
    [0, "memory", "sha256_submetric_law"],
    [1, "skill", "small_stream_first"],
  ]);
  assert.equal(result.issues.length, 1);
  assert.equal(result.issues[0].index, 2);
  assert.match(result.issues[0].error, /dry-run rejected tool\/sha256_hotpath_check/);
  assert.equal(store.current("memory", "sha256_submetric_law")?.version, 1);
  assert.equal(store.current("skill", "small_stream_first")?.version, 1);
  assert.equal(store.current("tool", "sha256_hotpath_check"), undefined);
});

test("gate rejections persist in lineage past the validation rollback without blocking a corrected resubmission", async () => {
  const root = join(mkdtempSync(join(tmpdir(), "gate-rejections-")), "components");
  const store = new core.LayeredComponents(root);
  const gate = new core.EvolutionGate(store, { allowedLayers: ["L2"], allowedCarriers: ["memory"] });
  const reopened = () => new core.LayeredComponents(root);
  const unnamed = { op: "add", kind: "memory", name: null, body: "no name", layer: "L2", ...changeMetadata };
  const bare = { op: "add", kind: "memory", name: "law", body: "fact", layer: "L2" };
  const missing = "missing required change metadata: rationale, use_when, expectation — rationale (why this component exists), use_when (when the model should reach for it), expectation (what observable outcome it predicts). Resubmit the same change with these fields.";

  assert.deepEqual(await gate.validateChanges([unnamed, 7]), [
    { index: 0, op: "add", kind: "memory", error: "component name is required" },
    { index: 1, error: "invalid component change" },
  ]);
  assert.deepEqual(reopened().rejectedCandidates().map(entry => entry.note), ["add: component name is required", "invalid component change"]);

  const partial = await gate.applyChangesPartial([bare]);
  assert.deepEqual(partial, { applied: [], issues: [{ index: 0, op: "add", kind: "memory", name: "law", error: missing }] });
  assert.equal(reopened().rejectedCandidates().at(-1)?.note, `add: ${missing}`);

  const corrected = await gate.applyChangesPartial([{ ...bare, ...changeMetadata }]);
  assert.equal(corrected.applied.length, 1);
  assert.equal(reopened().rejectedCandidates().length, 3);
  assert.deepEqual(reopened().lineageFor("memory", "law").map(entry => entry.version), [1]);
  assert.equal(reopened().lineageFor().find(entry => entry.body_hash === corrected.applied[0]!.item.hash)?.version, 1);
  assert.doesNotMatch(reopened().renderLineageSummary(1), /rejected/);
});

test("a direct publish rejection rethrows unchanged, persists, and does not block resubmission", async () => {
  const root = join(mkdtempSync(join(tmpdir(), "gate-publish-rejected-")), "components");
  const store = new core.LayeredComponents(root);
  const failure = new Error("domain replay failed");
  let failing = true;
  const gate = createGate(store, { allowedLayers: ["L1"], allowedCarriers: ["tool"],
    validate: () => { if (failing) throw failure; return { ok: true }; } });
  const candidate = { kind: "tool" as const, name: "run", body: "def run(args):\n    return args", scope: "run" as const };

  await assert.rejects(gate.publish(candidate), error => error === failure);
  const reopened = new core.LayeredComponents(root);
  assert.equal(reopened.rejectedCandidates().length, 1);
  assert.equal(reopened.rejectedCandidates()[0]?.name, "run");
  assert.equal(reopened.rejectedCandidates()[0]?.note, "domain replay failed");
  assert.equal(reopened.current("tool", "run"), undefined);

  failing = false;
  assert.equal((await gate.publish(candidate)).item.version, 1);
  assert.equal(new core.LayeredComponents(root).rejectedCandidates().length, 1);

  store.recordLineage = () => { throw new Error("disk full"); };
  failing = true;
  await assert.rejects(gate.publish(candidate), error => error === failure);
});
