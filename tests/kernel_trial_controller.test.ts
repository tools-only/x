import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as core from "../packages/cognitive-harness/src/index.ts";

test("trial controller supersedes an active slot and rolls back after invalid units", () => {
  const controller = new core.TrialController({ window: 3, invalidStreak: 2 });
  controller.activate({ kind: "tool", name: "one", version: 2, hash: "a" }, 1);
  const superseded = controller.activate({ kind: "tool", name: "two", version: 1, hash: "b" }, 2);
  assert.equal(superseded.status, "superseded");
  controller.record({ unitId: 1, valid: false, failures: 1 });
  const result = controller.record({ unitId: 2, valid: false, failures: 1 });
  assert.equal(result.verdict, "rolled_back");
});

test("trial rollback restores the parent body and records the rejected exact hash", () => {
  const store = new core.LayeredComponents(join(mkdtempSync(join(tmpdir(), "trial-rollback-")), "components"));
  const parent = store.reflect("add", "prompt", "method", "Use verified values", "baseline");
  const candidate = store.reflect("revise", "prompt", "method", "Use guessed values", "candidate", undefined, undefined, { status: "probation" });
  const controller = new core.TrialController({ store, window: 3 });
  controller.activate(candidate, 1);
  controller.record({ unitId: 1, valid: false, failures: 1 });
  controller.record({ unitId: 2, valid: false, failures: 1 });
  assert.equal(store.current("prompt", "method")?.body, parent.body);
  assert.ok(store.isRejectedHash("prompt", "method", candidate.hash, 1));
});

test("a trial without valid evidence remains probation instead of being promoted", () => {
  const store = new core.LayeredComponents(join(mkdtempSync(join(tmpdir(), "trial-inconclusive-")), "components"));
  const candidate = store.reflect("add", "prompt", "method", "candidate", "candidate", undefined, undefined, { status: "probation" });
  const controller = new core.TrialController({ store, window: 1 });
  controller.activate(candidate, 1);
  assert.equal(controller.record({ unitId: 1, valid: false, failures: 1 }).verdict, "inconclusive");
  assert.equal(store.current("prompt", "method")?.status, "probation");
});

test("trial rollback follows the recorded parent after a restore", () => {
  const store = new core.LayeredComponents(join(mkdtempSync(join(tmpdir(), "trial-parent-")), "components"));
  const parent = store.reflect("add", "prompt", "method", "baseline", "baseline");
  store.reflect("revise", "prompt", "method", "rejected", "rejected");
  const candidate = store.reflect("revise", "prompt", "method", "candidate", "candidate");
  store.recordLineage({ id: "prompt/method@v3", kind: "prompt", name: "method", version: 3, parent_version: 1,
    level: 1, step: 0, body_hash: candidate.hash, hypothesis_tag: "method", verdict: "trial" });
  const controller = new core.TrialController({ store, invalidStreak: 1 });
  controller.activate(candidate, 1);
  controller.record({ unitId: 1, valid: false, failures: 1 });
  assert.equal(store.current("prompt", "method")?.body, parent.body);
});

test("inconclusive trial lineage survives reopening the component store", () => {
  const root = join(mkdtempSync(join(tmpdir(), "trial-lineage-")), "components");
  const store = new core.LayeredComponents(root);
  const candidate = store.reflect("add", "prompt", "method", "candidate", "candidate");
  const controller = new core.TrialController({ store, window: 1 });
  controller.activate(candidate, 1);
  controller.record({ unitId: 1, valid: true, failures: 0, authoritative: false });
  assert.equal(new core.LayeredComponents(root).lineageFor("prompt", "method").at(-1)?.verdict, "inconclusive");
});

test("scored trials roll back valid regressions against their activation baseline", () => {
  const store = new core.LayeredComponents(join(mkdtempSync(join(tmpdir(), "trial-score-")), "components"));
  const parent = store.reflect("add", "prompt", "method", "baseline", "baseline");
  const candidate = store.reflect("revise", "prompt", "method", "regression", "candidate");
  const controller = new core.TrialController({ store, window: 2 });
  controller.activate(candidate, 1, { baselineScore: 1 });
  controller.record({ unitId: 2, valid: true, failures: 0, score: 0.7 });
  assert.equal(controller.record({ unitId: 3, valid: true, failures: 0, score: 0.8 }).verdict, "rolled_back");
  assert.equal(store.current("prompt", "method")?.body, parent.body);
});

test("a high-scoring trial without intervention remains inconclusive", () => {
  const controller = new core.TrialController({ window: 2 });
  const ref = { kind: "prompt" as const, name: "method", version: 1, hash: "a" };
  controller.activate(ref, 1, { baselineScore: 1 });
  controller.record({ unitId: 2, valid: true, failures: 0, score: 1.1, interventions: 0 });
  assert.equal(controller.record({ unitId: 3, valid: true, failures: 0, score: 1.2, interventions: 0 }).verdict, "inconclusive");
});

test("promoting an intervening trial does not mark it as library scope", () => {
  const store = new core.LayeredComponents(join(mkdtempSync(join(tmpdir(), "trial-local-")), "components"));
  const candidate = store.reflect("add", "prompt", "method", "candidate", "candidate");
  const controller = new core.TrialController({ store, window: 1 });
  controller.activate(candidate, 1);
  assert.equal(controller.record({ unitId: 2, valid: true, failures: 0, interventions: 1 }).verdict, "promoted");
  assert.notEqual(store.current("prompt", "method")?.scope, "library");
});

test("an intervening trial can be promoted", () => {
  const controller = new core.TrialController({ window: 1 });
  const ref = { kind: "prompt" as const, name: "method", version: 1, hash: "a" };
  controller.activate(ref, 1);
  assert.equal(controller.record({ unitId: 2, valid: true, failures: 0, score: 1, interventions: 1 }).verdict, "promoted");
});

test("scored trials ignore precheck scores and keep an improving valid result", () => {
  const controller = new core.TrialController({ window: 2 });
  const ref = { kind: "prompt" as const, name: "method", version: 1, hash: "a" };
  controller.activate(ref, 1, { baselineScore: 1 });
  controller.record({ unitId: 2, valid: true, failures: 0, score: 1.1, interventions: 1 });
  assert.equal(controller.record({ unitId: 3, valid: true, failures: 0, score: 0.8 }).verdict, "promoted");
  controller.activate(ref, 3, { baselineScore: 1 });
  controller.record({ unitId: 4, valid: true, failures: 0, score: 10, authoritative: false });
  assert.equal(controller.record({ unitId: 5, valid: true, failures: 0, score: 20, authoritative: false }).verdict, "inconclusive");
});

test("unused observations do not make a newer component version dormant", () => {
  const store = new core.LayeredComponents(join(mkdtempSync(join(tmpdir(), "trial-dormant-")), "components"));
  const old = store.reflect("add", "tool", "helper", "first", "baseline");
  store.reflect("revise", "tool", "helper", "second", "revision");
  const controller = new core.TrialController({ store, dormantAfter: 1 });
  controller.observeOnDemand(old, { shown: true, used: false });
  assert.notEqual(store.current("tool", "helper")?.status, "dormant");
});

test("trial rollback does not overwrite a newer component head", () => {
  const store = new core.LayeredComponents(join(mkdtempSync(join(tmpdir(), "trial-stale-")), "components"));
  store.reflect("add", "prompt", "method", "baseline", "baseline");
  const candidate = store.reflect("revise", "prompt", "method", "candidate", "candidate");
  const controller = new core.TrialController({ store, invalidStreak: 1 });
  controller.activate(candidate, 1);
  const newer = store.reflect("revise", "prompt", "method", "newer", "newer");
  controller.record({ unitId: 1, valid: false, failures: 1 });
  assert.equal(store.current("prompt", "method")?.hash, newer.hash);
});

test("trial controller makes unused on-demand components dormant after repeated shown units", () => {
  const controller = new core.TrialController({ dormantAfter: 2 });
  controller.observeOnDemand({ kind: "tool", name: "unused", version: 1, hash: "u" }, { shown: true, used: false });
  const result = controller.observeOnDemand({ kind: "tool", name: "unused", version: 1, hash: "u" }, { shown: true, used: false });
  assert.equal(result.status, "dormant");
});

test("advisory observations do not disable an agent-retained component", () => {
  const store = new core.LayeredComponents(join(mkdtempSync(join(tmpdir(), "trial-advisory-unused-")), "components"));
  const item = store.reflect("add", "skill", "playbook", "Use when relevant", "playbook");
  const controller = new core.TrialController({ store, dormantAfter: 2, advisoryOnly: true });
  controller.observeOnDemand(item, { shown: true, used: false });
  assert.equal(controller.observeOnDemand(item, { shown: true, used: false }).status, "dormant");
  assert.equal(store.current("skill", "playbook")?.status, "active");
});

test("passive prompt trial without score gain over baseline remains inconclusive while active tool can promote", () => {
  const store = new core.LayeredComponents(join(mkdtempSync(join(tmpdir(), "trial-prompt-gain-")), "components"));
  const promptItem = store.reflect("add", "prompt", "note", "Try harder", "note");
  const controller = new core.TrialController({ store, window: 2 });
  controller.activate(promptItem, 1, { baselineScore: 0.6 });
  controller.record({ unitId: 2, valid: true, failures: 0, score: 0.6, interventions: 1 });
  assert.equal(controller.record({ unitId: 3, valid: true, failures: 0, score: 0.6, interventions: 1 }).verdict, "inconclusive");
  assert.equal(store.current("prompt", "note")?.status, "probation");

  const toolItem = store.reflect("add", "tool", "guard", "def guard(a): return {'ok': True}", "guard");
  controller.activate(toolItem, 3, { baselineScore: 0.6 });
  controller.record({ unitId: 4, valid: true, failures: 0, score: 0.6, interventions: 1 });
  assert.equal(controller.record({ unitId: 5, valid: true, failures: 0, score: 0.6, interventions: 1 }).verdict, "promoted");
  assert.equal(store.current("tool", "guard")?.status, "active");

  const orchItem = store.reflect("add", "orchestration", "policy", "// loop-policy-ts-v1", "policy");
  controller.activate(orchItem, 5, { baselineScore: 0.6 });
  controller.record({ unitId: 6, valid: true, failures: 0, score: 0.6, interventions: 1 });
  assert.equal(controller.record({ unitId: 7, valid: true, failures: 0, score: 0.6, interventions: 1 }).verdict, "inconclusive");
  assert.equal(store.current("orchestration", "policy")?.status, "probation");
});

test("revising an unused component preserves its lineage unused count across versions and export/hydrate", () => {
  const store = new core.LayeredComponents(join(mkdtempSync(join(tmpdir(), "trial-lineage-unused-")), "components"));
  const v1 = store.reflect("add", "skill", "playbook", "Step 1", "Playbook v1");
  const firstController = new core.TrialController({ store, dormantAfter: 2 });
  assert.equal(firstController.observeOnDemand(v1, { shown: true, used: false }).status, "active");
  const exported = firstController.exportUnused();
  assert.deepEqual(exported, { "skill/playbook": 1 });

  const v2 = store.reflect("revise", "skill", "playbook", "Step 1 and 2", "Playbook v2");
  const secondController = new core.TrialController({ store, dormantAfter: 2 });
  secondController.hydrateUnused(exported);
  assert.equal(secondController.observeOnDemand(v2, { shown: true, used: false }).status, "dormant");
  assert.equal(store.current("skill", "playbook")?.status, "dormant");

  secondController.observeOnDemand(v2, { shown: true, used: true });
  assert.deepEqual(secondController.exportUnused(), {});
  secondController.hydrateUnused({ "tool/helper": 2 });
  secondController.resetUnused("tool", "helper");
  assert.deepEqual(secondController.exportUnused(), {});
});

test("a declared target floor blocks promotion even when the anchor-delta test passes", () => {
  const controller = new core.TrialController({ window: 1 });
  const ref = { kind: "prompt" as const, name: "method", version: 1, hash: "a" };
  controller.activate(ref, 1, {
    baselineScore: 0.5,
    predicate: { metric: "score", direction: "increase", compare: "vs_baseline", threshold: 0.9 },
  });
  const result = controller.record({ unitId: 2, valid: true, failures: 0, score: 0.51 });
  assert.equal(result.verdict, "rolled_back");
  assert.equal(result.trial.predicateEvaluation?.reason, "target_not_reached");
  assert.equal(result.trial.predicateEvaluation?.observed, 0.51);
  assert.equal(result.trial.predicateEvaluation?.target, 0.9);
});

test("without a declared target, the same anchor-delta improvement still promotes", () => {
  const controller = new core.TrialController({ window: 1 });
  const ref = { kind: "prompt" as const, name: "method", version: 1, hash: "a" };
  controller.activate(ref, 1, {
    baselineScore: 0.5,
    predicate: { metric: "score", direction: "increase", compare: "vs_baseline" },
  });
  const result = controller.record({ unitId: 2, valid: true, failures: 0, score: 0.51 });
  assert.equal(result.verdict, "promoted");
  assert.equal(result.trial.predicateEvaluation?.reason, "predicate_satisfied");
});

test("multi-track trial controller runs tool, orchestration, and prompt trials concurrently without superseding across tracks", () => {
  const store = new core.LayeredComponents(join(mkdtempSync(join(tmpdir(), "trial-multitrack-")), "components"));
  const toolV1 = store.reflect("add", "tool", "guard", "def guard(a): return {'ok': True}", "guard", undefined, undefined, { status: "probation" });
  const orchV1 = store.reflect("add", "orchestration", "policy", "// loop-policy-ts-v1", "policy", undefined, undefined, { status: "probation" });
  const promptV1 = store.reflect("add", "prompt", "focus", "Verify bounds", "focus", undefined, undefined, { status: "probation" });

  const controller = new core.TrialController({ store, window: 2 });
  const actTool = controller.activate(toolV1, 1, { baselineScore: 10 });
  const actOrch = controller.activate(orchV1, 1, { baselineScore: 10 });
  const actPrompt = controller.activate(promptV1, 1, { baselineScore: 10 });

  assert.equal(actTool.status, "trial");
  assert.equal(actOrch.status, "trial");
  assert.equal(actPrompt.status, "trial");
  assert.equal(controller.all().length, 3);

  // Re-activating another tool supersedes only the tool track, leaving orchestration and prompt intact.
  const toolV2 = store.reflect("revise", "tool", "guard", "def guard(a): return {'ok': len(a.get('code',''))>0}", "guard v2", undefined, undefined, { status: "probation" });
  const supersededTool = controller.activate(toolV2, 1, { baselineScore: 10 });
  assert.equal(supersededTool.status, "superseded");
  assert.equal(supersededTool.kind, "tool");
  assert.equal(controller.current("orchestration")?.status, "trial");
  assert.equal(controller.current("prompt")?.status, "trial");

  // Persisted export/hydrate preserves all tracks independently.
  const restored = new core.TrialController({ store, window: 2 });
  restored.hydrate(controller.exportTrials());
  assert.equal(restored.all().length, 3);

  restored.recordAll(() => ({ unitId: 2, valid: true, failures: 0, score: 11, interventions: 1 }));
  const settled = restored.recordAll(() => ({ unitId: 3, valid: true, failures: 0, score: 12, interventions: 1 }));
  assert.equal(settled.length, 3);
  assert.ok(settled.every(entry => entry.verdict === "promoted"));
});

for (const [kind, flags] of [
  ["duplicate", { duplicate: true }],
  ["infra error", { infraError: true }],
  ["unsubmitted", { submitted: false }],
] as const) {
  test(`${kind} observation: neither consumes the window nor enters the valid_rate denominator`, () => {
    const controller = new core.TrialController({ window: 2 });
    const ref = { kind: "prompt" as const, name: "method", version: 1, hash: "a" };
    controller.activate(ref, 1, { predicate: { metric: "valid_rate", direction: "at_least", target: 1 } });
    assert.equal(controller.record({ unitId: 2, valid: true, failures: 0 }).trial.remaining, 1);
    assert.equal(controller.record({ unitId: 3, valid: false, failures: 1, ...flags }).trial.remaining, 1);
    const result = controller.record({ unitId: 4, valid: true, failures: 0 });
    assert.equal(result.trial.predicateEvaluation?.verdict_observations, 2);
    assert.equal(result.trial.predicateEvaluation?.valid_observations, 2);
    assert.equal(result.trial.predicateEvaluation?.observed, 1);
    assert.equal(result.verdict, "promoted");
  });

  test(`${kind} observation: its score does not feed the verdict when no predicate is declared`, () => {
    const controller = new core.TrialController({ window: 2 });
    const ref = { kind: "prompt" as const, name: "method", version: 1, hash: "a" };
    controller.activate(ref, 1, { baselineScore: 1 });
    controller.record({ unitId: 2, valid: true, failures: 0, score: 5, interventions: 1, ...flags });
    assert.equal(controller.record({ unitId: 3, valid: true, failures: 0, score: 0.8, interventions: 1 }).verdict, "rolled_back");
  });

  test(`${kind} observation: its score does not feed the advisory observation or comparison`, () => {
    const controller = new core.TrialController({ window: 2, advisoryOnly: true });
    const ref = { kind: "prompt" as const, name: "method", version: 1, hash: "a" };
    controller.activate(ref, 1, { baselineScore: 1 });
    controller.record({ unitId: 2, valid: true, failures: 0, score: 0.9, interventions: 1 });
    controller.record({ unitId: 3, valid: true, failures: 0, score: 5, interventions: 1, ...flags });
    const { trial } = controller.record({ unitId: 4, valid: true, failures: 0, score: 0.8, interventions: 1 });
    assert.equal(trial.advisoryObservation, "observed_regressed");
    assert.equal(trial.provisionalComparison?.window_best_score, 0.9);
    assert.equal(trial.provisionalComparison?.valid_units, 2);
    assert.equal(trial.provisionalComparison?.total_units, 2);
  });
}
