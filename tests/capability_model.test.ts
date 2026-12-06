import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  CAPABILITY_LAYERS,
  CARRIER_KINDS,
  DEFAULT_LAYER_BY_CARRIER,
  LayeredComponents,
  admitSkill,
  defaultLayerForCarrier,
  normalizeScope,
  renderCapabilityLayerGuide,
  resolveEvolutionLayer,
  toCanonicalScope,
} from "../packages/cognitive-harness/src/index.ts";

test("generic tool checks retain counterexamples across restart and unknown evidence", () => {
  const root = mkdtempSync(join(tmpdir(), "cap-proof-"));
  const store = new LayeredComponents(root);
  store.reflect("add", "memory", "claim", "All candidates satisfy the constraint", "constraint", undefined,
    { valid: { kind: "tool_check", tool: "validate" } }, { scope: "run", layer: "L3" });
  assert.equal(store.current("memory", "claim")?.verify?.valid, "check:tool:validate");
  store.recordProof("claim", { outcome: "counterexample", evidenceRefs: ["history.jsonl#3"], witness: "negative input failed" });
  const restored = new LayeredComponents(root);
  restored.recordProof("claim", { outcome: "unknown", evidenceRefs: ["history.jsonl#4"] });
  const item = restored.current("memory", "claim");
  assert.equal(item?.status, "contradicted");
  assert.equal(item?._host?.proof?.counterexample?.witness, "negative input failed");
  assert.deepEqual(item?._host?.proof?.counterexample?.evidenceRefs, ["history.jsonl#3"]);
});

test("resolveEvolutionLayer allows any enabled carrier to implement any allowed capability layer", () => {
  const crossLayerPairs = [
    ["tool", "L3"],
    ["tool", "L4"],
    ["memory", "L3"],
    ["memory", "L4"],
    ["prompt", "L5"],
    ["skill", "L4"],
    ["subagent", "L2"],
  ] as const;

  for (const [kind, layer] of crossLayerPairs) {
    const resolved = resolveEvolutionLayer({ kind, requestedLayer: layer });
    assert.deepEqual(resolved, { ok: true, kind, layer });
  }
});

test("resolveEvolutionLayer enforces allowedCarriers and allowedLayers independently", () => {
  const carrierBlocked = resolveEvolutionLayer({
    kind: "tool",
    requestedLayer: "L3",
    allowedLayers: CAPABILITY_LAYERS,
    allowedCarriers: ["memory", "skill"],
  });
  assert.deepEqual(carrierBlocked, { ok: false, error: "component carrier disabled: tool" });

  const layerBlocked = resolveEvolutionLayer({
    kind: "memory",
    requestedLayer: "L4",
    allowedLayers: ["L1", "L2", "L3"],
    allowedCarriers: CARRIER_KINDS,
  });
  assert.deepEqual(layerBlocked, { ok: false, error: "evolution layer disabled: L4" });

  const invalidLayer = resolveEvolutionLayer({ kind: "memory", requestedLayer: "L9" });
  assert.deepEqual(invalidLayer, { ok: false, error: "invalid evolution layer: L9" });

  const invalidKind = resolveEvolutionLayer({ kind: "macro", requestedLayer: "L1" });
  assert.deepEqual(invalidKind, { ok: false, error: "invalid component kind" });
});

test("defaultLayerForCarrier prefers carrier default when allowed and falls back to first allowed layer", () => {
  assert.equal(defaultLayerForCarrier("tool"), DEFAULT_LAYER_BY_CARRIER.tool);
  assert.equal(defaultLayerForCarrier("subagent", ["L1", "L2", "L3"]), "L1");
  assert.equal(defaultLayerForCarrier("orchestration", []), undefined);

  const fallback = resolveEvolutionLayer({
    kind: "subagent",
    allowedLayers: ["L1", "L2", "L3"],
    allowedCarriers: ["subagent"],
  });
  assert.deepEqual(fallback, { ok: true, kind: "subagent", layer: "L1" });
});

test("renderCapabilityLayerGuide describes cognitive layers without binding carriers", () => {
  const guide = renderCapabilityLayerGuide(["L1", "L4"]);
  assert.match(guide, /^L1 \(Perception & Extraction\):/m);
  assert.match(guide, /^L4 \(Decision & Experiment Strategy\):/m);
  assert.doesNotMatch(guide, /\b(tool|memory|skill|prompt|subagent|orchestration)\b/);
});

test("normalizeScope and toCanonicalScope map domain-neutral and legacy scope names", () => {
  assert.equal(normalizeScope("local"), "level");
  assert.equal(normalizeScope("episode"), "level");
  assert.equal(normalizeScope("level"), "level");
  assert.equal(normalizeScope("run"), "game");
  assert.equal(normalizeScope("game"), "game");
  assert.equal(toCanonicalScope("level"), "local");
  assert.equal(toCanonicalScope("game"), "run");
  assert.equal(toCanonicalScope("run"), "run");
  assert.equal(normalizeScope("library" as any), "library");
  assert.equal(toCanonicalScope("library" as any), "library");
  const store = new LayeredComponents(mkdtempSync(join(tmpdir(), "cap-library-")));
  store.reflect("add", "memory", "persistent", "Reusable observation", "observation", undefined, undefined, { scope: "library" as any });
  store.onScopeTransition(1, 2);
  assert.equal(store.current("memory", "persistent")?.scope, "library");
});

test("onScopeTransition puts run-scoped items into probation by default without ARC coordinate heuristics", () => {
  const root = mkdtempSync(join(tmpdir(), "cap-scope-"));
  const store = new LayeredComponents(root);
  store.reflect("add", "memory", "abstract_rule", "Use binary search over scalar threshold", "Scalar search", undefined, undefined, {
    scope: "run",
    layer: "L4",
    status: "confirmed",
  });
  store.reflect("add", "memory", "local_note", "Temporary hypothesis", "Local note", undefined, undefined, {
    scope: "local",
    layer: "L2",
  });

  store.onScopeTransition(1, 2);
  assert.equal(store.current("memory", "abstract_rule")?.status, "probation");
  assert.equal(store.current("memory", "local_note")?.status, "dormant");

  store.onScopeTransition(2, 3, {
    keepActiveOnTransfer: item => item.name === "abstract_rule",
  });
  assert.equal(store.current("memory", "abstract_rule")?.status, "active");
});

test("admitSkill skips ARC RESET heuristics when no reset policy or strategy is passed", () => {
  const skill = {
    kind: "skill" as const,
    name: "reset_study",
    version: 1,
    body: "Always RESET immediately in another domain.",
    summary: "test",
    hash: "h",
    status: "active" as const,
  };
  assert.equal(admitSkill(skill).admissible, true);
  assert.equal(admitSkill(skill, "confirm_only").admissible, false);
  assert.equal(
    admitSkill(skill, undefined, undefined, item => (item.name === "reset_study" ? "custom conflict" : null)).reason,
    "custom conflict",
  );
});
