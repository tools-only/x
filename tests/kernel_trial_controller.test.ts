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

test("advisory withholds verdict authority but not lease expiry", () => {
  const store = new core.LayeredComponents(join(mkdtempSync(join(tmpdir(), "trial-advisory-unused-")), "components"));
  const item = store.reflect("add", "skill", "playbook", "Use when relevant", "playbook");
  const controller = new core.TrialController({ store, window: 2, dormantAfter: 2, advisoryOnly: true });
  controller.observeOnDemand(item, { shown: true, used: false });
  assert.equal(controller.observeOnDemand(item, { shown: true, used: false }).status, "dormant");
  assert.equal(store.current("skill", "playbook")?.status, "dormant");

  // The same controller still refuses to promote on an unverified outcome, however good it looks.
  const winner = store.reflect("add", "tool", "winner", "def winner(a): return {'ok': True}", "winner");
  controller.activate(winner, 1, { baselineScore: 0.1 });
  controller.record({ unitId: 1, valid: true, failures: 0, score: 9, interventions: 3 });
  assert.equal(controller.record({ unitId: 2, valid: true, failures: 0, score: 9.5, interventions: 3 }).verdict, "inconclusive");
  assert.equal(store.current("tool", "winner")?.status, "active");
});

test("a lease is renewed by invocation before it lapses", () => {
  const store = new core.LayeredComponents(join(mkdtempSync(join(tmpdir(), "trial-lease-renew-")), "components"));
  const item = store.reflect("add", "tool", "helper", "def helper(a): return {}", "helper");
  const controller = new core.TrialController({ store, dormantAfter: 2, advisoryOnly: true });
  controller.observeOnDemand(item, { shown: true, used: false });
  controller.observeOnDemand(item, { shown: true, used: true });
  assert.equal(controller.observeOnDemand(item, { shown: true, used: false }).status, "active");
  assert.equal(store.current("tool", "helper")?.status, "active");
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

test("the same improvement with no declared bar is unjudged, and promotes once a bar names it", () => {
  const run = (predicate: Record<string, unknown>) => {
    const controller = new core.TrialController({ window: 1 });
    controller.activate({ kind: "prompt" as const, name: "method", version: 1, hash: "a" }, 1,
      { baselineScore: 0.5, predicate });
    return controller.record({ unitId: 2, valid: true, failures: 0, score: 0.51 });
  };
  // 0.51 against 0.5 used to promote on "it went up". Nothing was declared, so nothing was tested.
  const unbarred = run({ metric: "score", direction: "increase", compare: "vs_baseline" });
  assert.equal(unbarred.verdict, "inconclusive");
  assert.equal(unbarred.trial.predicateEvaluation?.reason, "no_declared_bar");

  const barred = run({ metric: "score", direction: "increase", compare: "vs_baseline", min_delta: 0.01 });
  assert.equal(barred.verdict, "promoted");
  assert.equal(barred.trial.predicateEvaluation?.reason, "predicate_satisfied");
});

test("the anchor is the same statistic over the same number of samples as the window", () => {
  // An extremum's expectation grows with how many samples it is taken over, so max-of-window against
  // one prior point is biased before any effect exists. Both sides must be sized alike.
  const run = (baseline: { baselineScore?: number; baselineScores?: number[] }) => {
    const controller = new core.TrialController({ window: 3 });
    controller.activate({ kind: "prompt" as const, name: "method", version: 1, hash: "a" }, 1, {
      ...baseline,
      predicate: { metric: "score", direction: "increase", compare: "vs_baseline", min_delta: 0.05, window: 3 },
    });
    let last: any;
    for (const [i, score] of [0.62, 0.61, 0.60].entries()) {
      last = controller.record({ unitId: i + 2, valid: true, failures: 0, score });
    }
    return last;
  };

  const symmetric = run({ baselineScore: 0.90, baselineScores: [0.50, 0.52, 0.90] });
  assert.equal(symmetric.trial.predicateEvaluation?.anchor_observations, 3);
  assert.equal(symmetric.trial.predicateEvaluation?.anchor, 0.90, "max of the last three priors");
  assert.equal(symmetric.trial.predicateEvaluation?.observed, 0.62, "max of the three window scores");
  assert.equal(symmetric.verdict, "rolled_back");

  // With a single prior the window must shrink to match it, so the extremum cannot inflate: the
  // comparison is one sample against one, not the best of three against one.
  const single = run({ baselineScore: 0.52 });
  assert.equal(single.trial.predicateEvaluation?.anchor_observations, 1);
  assert.equal(single.trial.predicateEvaluation?.anchor, 0.52);
  assert.equal(single.trial.predicateEvaluation?.observed, 0.60, "the matched sample, not the window max 0.62");
});

test("at zero effect the window wins half the time, whatever the window length", () => {
  // Equal-sized samples from one distribution are exchangeable, so the overall maximum falls on
  // either side with probability 1/2 — no noise estimate required. The old single-point anchor gave
  // n/(n+1) instead, which got *worse* as the window grew: 74.6% at n=3, 91.1% at n=10.
  let seed = 0x2f6e2b1;
  const rand = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
  const promotionRate = (window: number) => {
    const runs = 2000;
    let promoted = 0;
    for (let i = 0; i < runs; i++) {
      const controller = new core.TrialController({ window });
      controller.activate({ kind: "prompt" as const, name: "m", version: 1, hash: "a" }, 1, {
        baselineScores: Array.from({ length: window }, rand),
        // A bar is required for any verdict at all; make it negligible so this measures the anchor.
        predicate: { metric: "score", direction: "increase", compare: "vs_baseline", min_delta: 1e-9, window },
      });
      let last: any;
      for (let u = 0; u < window; u++) last = controller.record({ unitId: u + 2, valid: true, failures: 0, score: rand() });
      if (last.verdict === "promoted") promoted++;
    }
    return promoted / runs;
  };
  for (const window of [3, 10]) {
    const rate = promotionRate(window);
    assert.ok(rate > 0.42 && rate < 0.58,
      `window ${window}: zero-effect promotion rate ${rate.toFixed(3)} should sit at ~0.5, not ${(window / (window + 1)).toFixed(3)}`);
  }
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
