import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { EvolutionPolicyStore } from "../packages/cognitive-harness/src/kernel/evolution_policy.ts";
import { EvolutionEconomicsStore } from "../packages/cognitive-harness/src/kernel/evolution_economics.ts";
import { TrialController } from "../packages/cognitive-harness/src/kernel/trial_controller.ts";
import { LayeredComponents } from "../packages/cognitive-harness/src/arc_layered_components.ts";
import { installPiHost, normalizeAblationArm, resolveAblationPreset } from "../packages/cognitive-harness/src/kernel/host_pi.ts";
import { buildCompactDossier, COMPACT_DOSSIER_LIMITS } from "../packages/cognitive-harness/src/kernel/host_pi_compact_dossier.ts";
import type { DomainAdapter } from "../packages/cognitive-harness/src/kernel/domain_adapter.ts";

function makeFakePi() {
  const tools = new Map<string, any>();
  const commands = new Map<string, any>();
  const hooks = new Map<string, any>();
  const api = {
    registerTool: (tool: any) => tools.set(tool.name, tool),
    registerCommand: (name: string, command: any) => commands.set(name, command),
    on: (name: string, fn: any) => hooks.set(name, fn),
  } as any;
  return { api, tools, commands, hooks };
}

function makeAdapter(): DomainAdapter {
  let unit = 1;
  return {
    domainId: "test_domain",
    describe: () => ({ taskPrompt: "Solve.", nativeTools: [{ name: "submit" }], unitName: "unit", budgets: {} }),
    onInput: (raw: any) => [{ unitId: unit, actor: "system", kind: "input", payload: { goalSummary: String(raw.task?.prompt ?? ""), ...raw } }],
    onReceipt: (raw: any) => {
      const r = raw.receipt ?? raw;
      const status = String(r.status ?? "unknown");
      const graded = ["executed", "rejected", "environment_error"].includes(status);
      return [{ unitId: unit, actor: "system", kind: "receipt", provenance: graded ? "evaluator" : "host",
        payload: { ...r, status, ...(graded ? { valid: status === "executed" } : {}), summary: String(r.feedback ?? status) } }];
    },
    closeUnit: (raw: any) => {
      const r = raw.receipt ?? raw;
      const status = String(r.status ?? "unknown");
      const graded = ["executed", "rejected", "environment_error"].includes(status);
      const out: any = { unitId: unit++, valid: status === "executed", done: Boolean(r.run_complete),
        failures: Number(status === "rejected" || status === "environment_error"), provenance: graded ? "evaluator" : "host",
        score: typeof r.score === "number" ? r.score : undefined, summary: String(r.feedback ?? status) };
      if (!graded) delete out.valid;
      return out;
    },
  };
}

test("MWLE Hedge updates, floor, tri-valued neutrality, saturation escalation, and L4/L5 reset", () => {
  const dir = mkdtempSync(join(tmpdir(), "mwle-test-"));
  const store = new EvolutionPolicyStore(join(dir, "evolution-policy-state.json"));
  const snap0 = store.snapshotForDossier();
  assert.equal(snap0.mode, "normal");
  assert.equal(snap0.layer_weights.L1, 0.2);

  // Neutral unscored window keeps weights unchanged
  store.recordReviewCompleted({ sequence: 2, boundary: 1, changedLayers: ["L1"], decision: "evolved", window: 1, baselineErrorRate: 0, baselineUnitTokens: 1000 });
  const r0 = store.observeUnit({ sequence: 4, comparable: false, valid: true, unitErrors: 0, unitTokens: 1000, mutatedLayerInvoked: true, trialReverted: false });
  assert.equal(r0.settled, true);
  assert.equal(r0.reward, 0);
  assert.equal(r0.reason, "inconclusive_unscored");
  assert.equal(store.snapshotForDossier().layer_weights.L1, 0.2);

  // Two fast-reverts / harms on L1 decay L1 and escalate to higher layers
  store.recordReviewCompleted({ sequence: 6, boundary: 2, changedLayers: ["L1"], decision: "evolved", window: 2 });
  const r1 = store.observeUnit({ sequence: 8, comparable: true, improved: false, valid: false, unitErrors: 1, unitTokens: 1000, mutatedLayerInvoked: true, trialReverted: true, revertedLayers: ["L1"] });
  assert.equal(r1.reward, -1);
  assert.ok(r1.weights.L1 < 0.2);
  assert.ok(r1.weights.L4 > r1.weights.L1);

  store.recordReviewCompleted({ sequence: 10, boundary: 3, changedLayers: ["L1"], decision: "evolved", window: 2 });
  const r2 = store.observeUnit({ sequence: 12, comparable: true, improved: false, valid: false, unitErrors: 1, unitTokens: 1000, mutatedLayerInvoked: true, trialReverted: true, revertedLayers: ["L1"] });
  assert.equal(r2.mode, "escalate_higher");
  assert.deepEqual(store.snapshotForDossier().recommended_layers, ["L4", "L5"],
    "escalation must not let equal-weight lower layers displace higher-layer recommendations");
  assert.ok(r2.weights.L1 >= 0.04, "weight must obey non-starvation floor");

  // L4/L5 review resets escalation back to normal
  store.recordReviewCompleted({ sequence: 14, boundary: 4, changedLayers: ["L4"], decision: "evolved", window: 1 });
  assert.equal(store.mode, "normal");
  const r3 = store.observeUnit({ sequence: 16, comparable: true, improved: true, valid: true, unitErrors: 0, unitTokens: 800, mutatedLayerInvoked: true, trialReverted: false });
  assert.equal(r3.reward, 1);
  assert.ok(r3.weights.L4 > r2.weights.L4);
});

test("MWLE recommendations preserve normal ranking and allowed-layer boundaries", () => {
  const dir = mkdtempSync(join(tmpdir(), "mwle-ranking-"));
  const store = new EvolutionPolicyStore(join(dir, "policy.json"));
  assert.deepEqual(store.recommendedLayers(), ["L1", "L2"]);
  store.recordReviewCompleted({ sequence: 1, boundary: 1, changedLayers: ["L3"], decision: "evolved", window: 1 });
  store.observeUnit({ sequence: 2, comparable: true, improved: true, valid: true, unitErrors: 0, unitTokens: 100, mutatedLayerInvoked: true, trialReverted: false });
  assert.equal(store.recommendedLayers()[0], "L3", "unequal weights remain primary");
  for (let i = 0; i < 2; i++) {
    store.recordReviewCompleted({ sequence: 3 + i, boundary: 2 + i, changedLayers: ["L2"], decision: "evolved", window: 1 });
    store.observeUnit({ sequence: 4 + i, comparable: true, valid: false, unitErrors: 1, unitTokens: 100, mutatedLayerInvoked: true, trialReverted: true, revertedLayers: ["L2"] });
  }
  assert.equal(store.mode, "escalate_higher");
  assert.deepEqual(store.recommendedLayers(), ["L3", "L4"], "escalation resolves ties, not overriding higher learned weights");
  const restricted = new EvolutionPolicyStore(join(dir, "restricted.json"), { allowedLayers: ["L2", "L5"] });
  for (let i = 0; i < 2; i++) {
    restricted.recordReviewCompleted({ sequence: i, boundary: i, changedLayers: ["L2"], decision: "evolved", window: 1 });
    restricted.observeUnit({ sequence: i + 1, comparable: true, valid: false, unitErrors: 1, unitTokens: 100, mutatedLayerInvoked: true, trialReverted: true, revertedLayers: ["L2"] });
  }
  assert.equal(restricted.mode, "escalate_higher");
  assert.deepEqual(restricted.recommendedLayers(), ["L5", "L2"], "disallowed layers must not be introduced");
});

test("MWLE pending attribution requires the changed component version, not an old same-layer use", () => {
  const dir = mkdtempSync(join(tmpdir(), "mwle-identity-"));
  const path = join(dir, "policy.json");
  let store = new EvolutionPolicyStore(path);
  store.recordReviewCompleted({ sequence: 1, boundary: 1, changedLayers: ["L1"], decision: "evolved", window: 1,
    changedComponents: [{ kind: "tool", name: "new_helper", version: 2 }] });
  store = new EvolutionPolicyStore(path);
  assert.equal(store.wasChangedComponentUsed([{ kind: "tool", name: "old_helper", version: 2 }]), false);
  assert.equal(store.wasChangedComponentUsed([{ kind: "tool", name: "new_helper", version: 1 }]), false);
  assert.equal(store.wasChangedComponentUsed([{ kind: "tool", name: "new_helper", version: 3 }]), false);
  assert.equal(store.wasChangedComponentUsed([{ kind: "tool", name: "new_helper", version: 2 }]), true);
  const result = store.observeUnit({ sequence: 2, comparable: false, valid: true, unitErrors: 0, unitTokens: 50,
    mutatedLayerInvoked: store.wasChangedComponentUsed([{ kind: "tool", name: "old_helper", version: 2 }]), trialReverted: false });
  assert.notEqual(result.reason, "confirmed_win_efficiency");
});

test("Injected material without attributable semantic use remains neutral, not dangling or an efficiency win", () => {
  const dir = mkdtempSync(join(tmpdir(), "mwle-injection-neutral-"));
  const path = join(dir, "state.json");
  let store = new EvolutionPolicyStore(path);
  store.recordReviewCompleted({ sequence: 1, boundary: 1, changedLayers: ["L2"], decision: "evolved", window: 2,
    changedComponents: [{ kind: "memory", name: "note", version: 1 }], baselineUnitTokens: 1000 });
  store.observeUnit({ sequence: 2, comparable: false, valid: true, unitErrors: 0, unitTokens: 100,
    mutatedLayerInvoked: false, mutatedMaterialExposed: true, trialReverted: false });
  store = new EvolutionPolicyStore(path);
  const result = store.observeUnit({ sequence: 3, comparable: true, improved: false, valid: true, unitErrors: 0, unitTokens: 100,
    mutatedLayerInvoked: false, trialReverted: false });
  assert.equal(result.reward, 0, "exposure alone proves neither success nor non-use, even with a later comparable receipt");
  assert.equal(result.reason, "inconclusive_material_exposure");
});

test("An improving window earns a confirmed win only if the mutated layer was invoked", () => {
  const dir = mkdtempSync(join(tmpdir(), "mwle-improved-attribution-"));
  const settle = (name: string, invoked: boolean) => {
    const store = new EvolutionPolicyStore(join(dir, `${name}.json`));
    store.recordReviewCompleted({ sequence: 1, boundary: 1, changedLayers: ["L1"], decision: "evolved", window: 1 });
    return store.observeUnit({ sequence: 2, comparable: true, improved: true, valid: true, unitErrors: 0, unitTokens: 100,
      mutatedLayerInvoked: invoked, trialReverted: false });
  };

  const used = settle("used", true);
  assert.equal(used.reward, 1);
  assert.equal(used.reason, "confirmed_win");

  const unused = settle("unused", false);
  assert.deepEqual({ reward: unused.reward, reason: unused.reason },
    { reward: 0, reason: "inconclusive_improved_without_invocation" });
  assert.equal(unused.weights.L1, 0.2);
});

test("TrialController failFastOnError rolls back immediately on failing component error", () => {
  const dir = mkdtempSync(join(tmpdir(), "ff-trial-"));
  const components = new LayeredComponents(join(dir, "components"));
  const v1 = components.reflect("define", "tool", "helper", "def helper(a): return a", "v1");
  const v2 = components.reflect("redefine", "tool", "helper", "def helper(a): raise RuntimeError('boom')", "v2");
  const ctrl = new TrialController({ store: components, window: 4, advisoryOnly: true, failFastOnError: true });
  ctrl.activate(v2, 1, { baselineScore: 10 });
  const res = ctrl.record({ unitId: 2, valid: false, failures: 1, score: null, authoritative: true, interventions: 1, componentError: true }, "tool");
  assert.equal(res.verdict, "rolled_back");
  assert.equal(res.trial.fastReverted, true);
  assert.equal(components.current("tool", "helper")?.body, v1.body);
});

test("TrialController failFastOnError does not blame the component for an infra failure", () => {
  const dir = mkdtempSync(join(tmpdir(), "ff-infra-"));
  const components = new LayeredComponents(join(dir, "components"));
  components.reflect("define", "tool", "helper", "def helper(a): return a", "v1");
  const v2 = components.reflect("redefine", "tool", "helper", "def helper(a): raise RuntimeError('boom')", "v2");
  const ctrl = new TrialController({ store: components, window: 4, advisoryOnly: true, failFastOnError: true });
  ctrl.activate(v2, 1, { baselineScore: 10 });
  const res = ctrl.record({ unitId: 2, valid: false, failures: 1, score: null, authoritative: true, interventions: 1,
    componentError: true, infraError: true }, "tool");
  assert.equal(res.verdict, undefined);
  assert.equal(res.trial.fastReverted, undefined);
  assert.equal(components.current("tool", "helper")?.body, v2.body);
});

test("TrialController failFastOnError still reverts on a crash seen in a duplicate unit", () => {
  const dir = mkdtempSync(join(tmpdir(), "ff-dup-"));
  const components = new LayeredComponents(join(dir, "components"));
  const v1 = components.reflect("define", "tool", "helper", "def helper(a): return a", "v1");
  const v2 = components.reflect("redefine", "tool", "helper", "def helper(a): raise RuntimeError('boom')", "v2");
  const ctrl = new TrialController({ store: components, window: 4, advisoryOnly: true, failFastOnError: true });
  ctrl.activate(v2, 1, { baselineScore: 10 });
  const res = ctrl.record({ unitId: 2, valid: false, failures: 1, score: null, authoritative: true, interventions: 1,
    componentError: true, duplicate: true }, "tool");
  assert.equal(res.verdict, "rolled_back");
  assert.equal(components.current("tool", "helper")?.body, v1.body);
});

test("EvolutionEconomicsStore 4-bucket ledger, payback horizon decay, and context-tax demotion", () => {
  const dir = mkdtempSync(join(tmpdir(), "econ-test-"));
  const store = new EvolutionEconomicsStore(join(dir, "econ.json"), { tokenLambda: 0.4, maxUnits: 10 });
  store.recordTaskTokens(4000);
  store.recordAdaptTokens(8000);
  store.recordContextExposure([{ id: "memory/verbose", chars: 2000 }]);
  const ledger = store.ledger;
  assert.equal(ledger.exec_tokens, 4000);
  assert.equal(ledger.adapt_tokens, 8000);
  assert.equal(ledger.ctx_tax_tokens, 500);
  // ctx_tax_tokens is an estimated subset of exec_tokens, not additive provider spend.
  assert.equal(ledger.total_tokens, 12000);

  // Lambda=0.4 => K_idle = max(2, ceil(4 / 1.8)) = 3
  assert.equal(store.idleDemotionThreshold(), 3);
  assert.equal(store.settleUnit({ unitIndex: 1, shownComponentIds: ["memory/verbose"], usedComponentIds: [], unitTokens: 4000, valid: true }).demoted.length, 0);
  assert.equal(store.settleUnit({ unitIndex: 2, shownComponentIds: ["memory/verbose"], usedComponentIds: [], unitTokens: 4000, valid: true }).demoted.length, 0);
  const s3 = store.settleUnit({ unitIndex: 3, shownComponentIds: ["memory/verbose"], usedComponentIds: [], unitTokens: 4000, valid: true });
  assert.deepEqual(s3.demoted, ["memory/verbose"]);
  assert.equal(store.isDemoted("memory/verbose"), true);

  // Explicit use restores immediately
  store.markUsed("memory/verbose");
  assert.equal(store.isDemoted("memory/verbose"), false);

  // End-game horizon=1 cannot pay back expensive review at lambda=0.4
  store.recordReviewCompleted();
  const gate = store.evaluatePaybackGate({ unitIndex: 9, signals: ["milestone"] });
  assert.equal(gate.allow, false);
  assert.equal(gate.tier, "skip");
  assert.equal(gate.reason, "skipped_negative_voc");

  // Lambda=0 is always unconstrained pass-through
  const zeroStore = new EvolutionEconomicsStore(join(dir, "econ-zero.json"), { tokenLambda: 0, maxUnits: 10 });
  assert.equal(zeroStore.evaluatePaybackGate({ unitIndex: 9, signals: ["milestone"] }).allow, true);
  assert.equal(zeroStore.idleDemotionThreshold(), null);
});

test("context tax splits by carrier kind and sums to the ledger total", () => {
  const dir = mkdtempSync(join(tmpdir(), "econ-kind-"));
  const store = new EvolutionEconomicsStore(join(dir, "econ.json"));
  assert.deepEqual(store.snapshotForDossier().ctx_tax_tokens_by_kind, {});
  assert.deepEqual(store.snapshotForDossier().taxed_without_explicit_use, { count: 0, cum_tax_tokens: 0 });

  store.recordContextExposure([
    { id: "memory/a", chars: 400 }, { id: "memory/b", chars: 800 },
    { id: "prompt/p", chars: 200 }, { id: "skill/s", chars: 1200 }, { id: "skill/empty", chars: 0 },
  ]);
  store.recordContextExposure([{ id: "memory/a", chars: 400 }]);
  store.settleUnit({ unitIndex: 1, shownComponentIds: [], usedComponentIds: ["tool/t"], unitTokens: 100, valid: true });

  const snap = store.snapshotForDossier();
  assert.deepEqual(snap.ctx_tax_tokens_by_kind, { memory: 400, prompt: 50, skill: 300 });
  assert.equal(Object.values(snap.ctx_tax_tokens_by_kind).reduce((a, b) => a + b, 0), snap.ledger.ctx_tax_tokens);
  assert.deepEqual(snap.taxed_without_explicit_use, { count: 4, cum_tax_tokens: 750 });
});

test("a taxed component leaves taxed_without_explicit_use once a settled unit records explicit use", () => {
  const dir = mkdtempSync(join(tmpdir(), "econ-first-use-"));
  const store = new EvolutionEconomicsStore(join(dir, "econ.json"));
  for (let unit = 1; unit <= 3; unit++) {
    store.recordContextExposure([{ id: "skill/s", chars: 400 }]);
    store.settleUnit({ unitIndex: unit, shownComponentIds: ["skill/s"], usedComponentIds: [], unitTokens: 100, valid: true });
  }
  assert.deepEqual(store.snapshotForDossier().taxed_without_explicit_use, { count: 1, cum_tax_tokens: 300 });

  // markUsed only resets the idle streak; used_units advances at settlement.
  store.markUsed("skill/s");
  assert.deepEqual(store.snapshotForDossier().taxed_without_explicit_use, { count: 1, cum_tax_tokens: 300 });

  store.settleUnit({ unitIndex: 4, shownComponentIds: ["skill/s"], usedComponentIds: ["skill/s"], unitTokens: 100, valid: true });
  const snap = store.snapshotForDossier();
  assert.deepEqual(snap.taxed_without_explicit_use, { count: 0, cum_tax_tokens: 0 });
  assert.deepEqual(snap.ctx_tax_tokens_by_kind, { skill: 300 });
});

test("lambda=0 payback gate and demotion stay pass-through with unused context tax on record", () => {
  const dir = mkdtempSync(join(tmpdir(), "econ-zero-gate-"));
  const store = new EvolutionEconomicsStore(join(dir, "econ.json"), { tokenLambda: 0, maxUnits: 10 });
  store.recordContextExposure([{ id: "memory/verbose", chars: 40000 }]);
  for (let unit = 1; unit <= 6; unit++) {
    assert.deepEqual(store.settleUnit({ unitIndex: unit, shownComponentIds: ["memory/verbose"], usedComponentIds: [], unitTokens: 4000, valid: true }).demoted, []);
  }
  assert.equal(store.idleDemotionThreshold(), null);
  assert.deepStrictEqual(store.evaluatePaybackGate({ unitIndex: 9, signals: ["milestone"], estCtxAddChars: 40000 }), {
    allow: true,
    tier: "deep",
    nav_light: null,
    nav_deep: null,
    lambda: 0,
    effective_horizon: 1,
    reason: "lambda_zero_unconstrained",
  });
});

test("a state file written before the context-tax breakdown reloads with it derived from component entries", () => {
  const dir = mkdtempSync(join(tmpdir(), "econ-legacy-"));
  const path = join(dir, "econ.json");
  const entry = (used: number, tax: number) =>
    ({ est_ctx_tokens: 100, shown_units: 2, used_units: used, unused_streak: 0, cum_tax_tokens: tax, demoted: false });
  writeFileSync(path, JSON.stringify({
    version: 1, lambda: 0, initial_lambda: 0, token_budget: null, max_units: null, max_horizon: 6, dual_eta: 0.05,
    ref_unit_tokens: 4000, ref_samples: [], avg_adapt_tokens: 4000, adapt_samples: 0, gain_prior_n0: 2,
    gain_obs_count: 0, gain_obs_mean: 0, consecutive_skips: 0, last_unit_index: 2,
    ledger: { exec_tokens: 1000, ctx_tax_tokens: 300, adapt_tokens: 0, waste_tokens: 0, total_tokens: 1000 },
    components: { "memory/old": entry(0, 200), "skill/read": entry(1, 100) },
    pending_adapt_tokens: 0,
  }), "utf8");

  const store = new EvolutionEconomicsStore(path);
  assert.deepEqual(store.snapshotForDossier().ctx_tax_tokens_by_kind, { memory: 200, skill: 100 });
  assert.deepEqual(store.snapshotForDossier().taxed_without_explicit_use, { count: 1, cum_tax_tokens: 200 });
  assert.equal(store.ledger.failed_unit_tokens, 0);

  store.recordContextExposure([{ id: "prompt/new", chars: 400 }]);
  const snap = new EvolutionEconomicsStore(path).snapshotForDossier();
  assert.deepEqual(snap.ctx_tax_tokens_by_kind, { memory: 200, skill: 100, prompt: 100 });
  assert.equal(snap.ledger.ctx_tax_tokens, 400);
});

test("EvolutionEconomicsStore VoC gate reaches deep, light, and skip under lambda>0 and E1 dual includes ADAPT burn", () => {
  const dir = mkdtempSync(join(tmpdir(), "econ-voc-tiers-"));

  // deep: lambda=0.15, horizon=6, tool_error (g0=0.14), avgAdaptNorm=1 => navDeep=0.69 > navLight=0.429 > 0
  const deepStore = new EvolutionEconomicsStore(join(dir, "deep.json"), { tokenLambda: 0.15, maxUnits: 10 });
  const deepGate = deepStore.evaluatePaybackGate({ unitIndex: 1, signals: ["tool_error"] });
  assert.equal(deepGate.allow, true);
  assert.equal(deepGate.tier, "deep");
  assert.equal(deepGate.reason, "positive_voc_deep");
  assert.ok(deepGate.nav_deep! > deepGate.nav_light!);

  // light: lambda=0.4, horizon=6 (maxUnits=10, unitIndex=4), no_progress (g0=0.09), avg_adapt_tokens=6000 (ref=4000, avgAdaptNorm=1.5)
  // navLight = 0.6 * 6 * 0.09 - 0.4 * 0.75 = 0.324 - 0.3 = 0.024 > 0
  // navDeep  = 1.0 * 6 * 0.09 - 0.4 * 1.50 = 0.54 - 0.6 = -0.06 < 0
  const lightStore = new EvolutionEconomicsStore(join(dir, "light.json"), { tokenLambda: 0.4, maxUnits: 10 });
  lightStore.recordAdaptTokens(6000);
  lightStore.recordReviewCompleted();
  const lightGate = lightStore.evaluatePaybackGate({ unitIndex: 4, signals: ["no_progress"] });
  assert.equal(lightGate.allow, true);
  assert.equal(lightGate.tier, "light");
  assert.equal(lightGate.reason, "positive_voc_light");
  assert.ok(lightGate.nav_light! > 0 && lightGate.nav_deep! < 0);

  // skip: end-game horizon=1, milestone (g0=0.04) => both negative
  const skipGate = lightStore.evaluatePaybackGate({ unitIndex: 9, signals: ["milestone"] });
  assert.equal(skipGate.allow, false);
  assert.equal(skipGate.tier, "skip");
  assert.equal(skipGate.reason, "skipped_negative_voc");

  // E1 hard-budget dual update includes ADAPT tokens since previous settlement
  // budget=20000, maxUnits=4 => unitTokens=2000 alone is below targetPerUnit=4000,
  // but unitTokens(2000) + adaptBurn(6000) = 8000 exceeds remaining targetPerUnit => lambda rises > 0.
  const dualStore = new EvolutionEconomicsStore(join(dir, "dual.json"), { tokenLambda: 0, tokenBudget: 20000, maxUnits: 4 });
  dualStore.recordTaskTokens(2000);
  dualStore.recordAdaptTokens(6000);
  dualStore.recordReviewCompleted();
  const settled = dualStore.settleUnit({ unitIndex: 1, shownComponentIds: [], usedComponentIds: [], unitTokens: 2000, valid: true });
  assert.ok(settled.lambda > 0, `expected lambda > 0 when TASK+ADAPT burn exceeds target, got ${settled.lambda}`);
});

test("Host suppresses Decision Brief under rolling_summary and disables GCCP under legacy_unverified", async () => {
  assert.equal(normalizeAblationArm("no_codeact"), "pure_reason");
  assert.equal(normalizeAblationArm("no_policy"), "unified_no_policy");
  assert.equal(resolveAblationPreset("no_consistency").consistencyMode, "legacy_unverified");

  const runArm = async (opts: { continuityMode?: "structured" | "rolling_summary"; consistencyMode?: "full" | "legacy_unverified" }) => {
    const root = mkdtempSync(join(tmpdir(), "host-gccp-"));
    const { api, tools, commands, hooks } = makeFakePi();
    installPiHost(api, {
      root, adapter: makeAdapter(), reviewPrompt: "review",
      prime: [true, true, true, true], evolutionEnabled: true, starterPack: true,
      submission: { name: "submit", detailsKey: "ans" }, queryMarker: "## Query",
      continuityMode: opts.continuityMode,
      consistencyMode: opts.consistencyMode,
      defaultEvolution: { mode: "on_events", onEvents: ["invalid"], maxRounds: 2 },
    });
    try {
      // Define an unverified plain-text memory and a pending proposal trigger via task state
      await tools.get("reflect_component").execute("m1", {
        op: "define", kind: "memory", name: "plain_note", body: "unverified claim text", summary: "plain", scope: "run",
      });
      await tools.get("update_task_state").execute("u1", { hypothesis: "H1" });
      appendFileSync(join(root, "proposals.jsonl"), JSON.stringify({
        id: "prop@1", source_boundary: 0, track: "unified", status: "proposed",
        hypothesis: "Try alternative approach", test: "run unit", expected: "improve",
        ttl: 3, age: 0, created_at: new Date().toISOString(),
      }) + "\n");
      appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 1, type: "input", task: { prompt: "go" } }) + "\n");
      await commands.get("_cognitive_sync").handler("1");
      const out = await hooks.get("before_agent_start")({ systemPrompt: "Task" }, {});
      return out;
    } finally {
      hooks.get("session_shutdown")?.();
    }
  };

  const fullOut = await runArm({ continuityMode: "structured", consistencyMode: "full" });
  assert.match(fullOut.systemPrompt, /\[Shared Task State\]/);
  assert.match(fullOut.systemPrompt, /on-demand: read_component, unverified/);
  assert.ok(fullOut.message?.customType === "decision_brief");

  const rollingOut = await runArm({ continuityMode: "rolling_summary", consistencyMode: "full" });
  assert.equal(rollingOut.message, undefined, "rolling_summary must suppress Decision Brief");

  const legacyOut = await runArm({ continuityMode: "structured", consistencyMode: "legacy_unverified" });
  assert.doesNotMatch(legacyOut.systemPrompt, /\[Shared Task State\]/);
  assert.equal(legacyOut.message, undefined, "legacy_unverified must suppress Decision Brief");
  assert.match(legacyOut.systemPrompt, /MEMORY plain_note v1: unverified claim text/, "legacy_unverified allows unverified L2 memory inline");
});

test("Host writes evolution-policy-state.json and evolution-economics-state.json and exposes them in dossier", async () => {
  const root = mkdtempSync(join(tmpdir(), "host-econ-wire-"));
  const { api, tools, commands, hooks } = makeFakePi();
  installPiHost(api, {
    root, adapter: makeAdapter(), reviewPrompt: "review",
    prime: [true, true, true, true], evolutionEnabled: true,
    evolutionPolicyMode: "mwle", enforceEscalationGuard: true, tokenLambda: 0.4, maxUnits: 10,
    dossierMode: "legacy",
    submission: { name: "submit", detailsKey: "ans" }, queryMarker: "## Query",
    defaultEvolution: { mode: "on_events", onEvents: ["invalid"], maxRounds: 2 },
  });
  try {
    appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 1, type: "input", task: { prompt: "q1" } }) + "\n");
    await commands.get("_cognitive_sync").handler("1");
    await hooks.get("message_end")({ message: { role: "assistant", usage: { total_tokens: 2000 } } });
    const sub = await tools.get("submit").execute("s1", { action: { x: 1 } });
    appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({
      sequence: 2, type: "receipt", receipt: { action_id: sub.details.action_id, status: "executed", episode_complete: true, run_complete: false },
    }) + "\n");
    await commands.get("_cognitive_sync").handler("2");
    assert.ok(existsSync(join(root, "evolution-economics-state.json")));
    const econ = JSON.parse(readFileSync(join(root, "evolution-economics-state.json"), "utf8"));
    assert.equal(econ.ledger.exec_tokens, 2000);
    assert.equal(econ.lambda, 0.4);
  } finally {
    hooks.get("session_shutdown")?.();
  }
});

test("Host attributes a review window to the changed skill, not another skill in its layer", async () => {
  for (const usedName of ["older_skill", "changed_skill"]) {
    const root = mkdtempSync(join(tmpdir(), "host-exact-credit-"));
    const components = new LayeredComponents(join(root, "components"));
    components.reflect("define", "skill", "older_skill", "Old reusable procedure.", "old");
    const { api, tools, commands, hooks } = makeFakePi();
    installPiHost(api, { root, adapter: makeAdapter(), reviewPrompt: "review", prime: [true, true, true, true],
      evolutionEnabled: true, evolutionPolicyMode: "mwle", tokenLambda: 0, reviewMode: "unified", dossierMode: "legacy",
      submission: { name: "submit", detailsKey: "ans" }, queryMarker: "## Query",
      defaultEvolution: { mode: "on_events", onEvents: ["invalid"], milestoneEveryN: 1, maxRounds: 1 } });
    const settle = async (unit: number) => {
      const sequence = 2 * unit - 1;
      appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence, type: "input", task: { prompt: "q" } }) + "\n");
      await commands.get("_cognitive_sync").handler(String(sequence));
      if (unit > 1) await tools.get("read_component").execute(`read-${unit}`, { kind: "skill", name: usedName });
      const sub = await tools.get("submit").execute(`s-${unit}`, { action: { x: unit } });
      appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: sequence + 1, type: "receipt", receipt: {
        action_id: sub.details.action_id, status: "executed", episode_complete: true, run_complete: false } }) + "\n");
      await commands.get("_cognitive_sync").handler(String(sequence + 1));
    };
    try {
      await settle(1);
      await commands.get("_cognitive_adapt").handler("", { model: { id: "fixture", provider: "fixture" }, modelRegistry: {
        streamSimple: () => ({ result: async () => ({ stopReason: "toolUse", usage: {}, content: [
          { type: "toolCall", id: "define", name: "reflect_component", arguments: { op: "define", kind: "skill", name: "changed_skill", body: "New reusable procedure.", summary: "new" } },
          { type: "toolCall", id: "finish", name: "finish_evolution", arguments: { decision: "evolved", note: "defined skill" } }
        ] }) })
      } });
      const pending = JSON.parse(readFileSync(join(root, "evolution-policy-state.json"), "utf8")).pending;
      assert.deepEqual(pending.changed_components.map((c: any) => c.name), ["changed_skill"]);
      await settle(2);
      const next = JSON.parse(readFileSync(join(root, "evolution-policy-state.json"), "utf8"));
      assert.equal(next.pending.window_invoked, usedName === "changed_skill", "host must pass exact read identity, not layer membership");
      await settle(3);
      const final = JSON.parse(readFileSync(join(root, "evolution-policy-state.json"), "utf8"));
      assert.equal(final.last_reward.reason, usedName === "changed_skill" ? "confirmed_win_efficiency" : "stale_or_dangling");
    } finally { hooks.get("session_shutdown")?.(); }
  }
});

test("Host credits L5 only when its exact control version is consumed", async () => {
  for (const consumed of [false, true]) {
    const root = mkdtempSync(join(tmpdir(), "host-l5-credit-"));
    const components = new LayeredComponents(join(root, "components"));
    const component = components.reflect("define", "orchestration", "control_policy", JSON.stringify({ policy: { controls: { phase: "VERIFY" } } }), "control");
    const policy = new EvolutionPolicyStore(join(root, "evolution-policy-state.json"));
    policy.recordReviewCompleted({ sequence: 0, boundary: 0, changedLayers: ["L5"], decision: "evolved", window: 2,
      changedComponents: [{ kind: "orchestration", name: component.name, version: component.version }] });
    const { api, tools, commands, hooks } = makeFakePi();
    installPiHost(api, { root, adapter: makeAdapter(), reviewPrompt: "review", prime: [true, true, true, true],
      evolutionEnabled: true, evolutionPolicyMode: "mwle", tokenLambda: 0,
      submission: { name: "submit", detailsKey: "ans" }, queryMarker: "## Query" });
    try {
      appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 1, type: "input", task: { prompt: "q" },
        ...(consumed ? { control_consumptions: [{ control: "phase", effective_value: "VERIFY", changed: false }] } : {}) }) + "\n");
      await commands.get("_cognitive_sync").handler("1");
      const sub = await tools.get("submit").execute("s", { action: { x: 1 } });
      appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 2, type: "receipt", receipt: {
        action_id: sub.details.action_id, status: "executed", episode_complete: true, run_complete: false } }) + "\n");
      await commands.get("_cognitive_sync").handler("2");
      // The first receipt restores declarative controls; consume the live source on the next input.
      appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 3, type: "input", task: { prompt: "q2" },
        ...(consumed ? { control_consumptions: [{ control: "phase", effective_value: "VERIFY", changed: false }] } : {}) }) + "\n");
      await commands.get("_cognitive_sync").handler("3");
      const second = await tools.get("submit").execute("s2", { action: { x: 2 } });
      appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 4, type: "receipt", receipt: {
        action_id: second.details.action_id, status: "executed", episode_complete: true, run_complete: false } }) + "\n");
      await commands.get("_cognitive_sync").handler("4");
      const state = JSON.parse(readFileSync(join(root, "evolution-policy-state.json"), "utf8"));
      assert.equal(state.last_reward.reason, consumed ? "inconclusive_unscored" : "stale_or_dangling", "publication alone must not count as control consumption");
    } finally { hooks.get("session_shutdown")?.(); }
  }
});

test("Host injection alone keeps a changed prompt neutral instead of rewarding or penalizing unseen use", async () => {
  const root = mkdtempSync(join(tmpdir(), "host-material-neutral-"));
  const components = new LayeredComponents(join(root, "components"));
  const item = components.reflect("define", "prompt", "material_note", "A generic task note.", "note");
  const policy = new EvolutionPolicyStore(join(root, "evolution-policy-state.json"));
  policy.recordReviewCompleted({ sequence: 0, boundary: 0, changedLayers: ["L3"], changedComponents: [item], decision: "evolved", window: 1, baselineUnitTokens: 1000 });
  const { api, tools, commands, hooks } = makeFakePi();
  installPiHost(api, { root, adapter: makeAdapter(), reviewPrompt: "review", prime: [true, true, true, true],
    evolutionEnabled: true, evolutionPolicyMode: "mwle", submission: { name: "submit", detailsKey: "ans" }, queryMarker: "## Query" });
  try {
    appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 1, type: "input", task: { prompt: "q" } }) + "\n");
    await commands.get("_cognitive_sync").handler("1");
    const injected = await hooks.get("before_agent_start")({ systemPrompt: "Task" }, {});
    assert.match(injected.systemPrompt, /A generic task note/);
    const sub = await tools.get("submit").execute("s", { action: { x: 1 } });
    appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 2, type: "receipt", receipt: {
      action_id: sub.details.action_id, status: "executed", episode_complete: true, run_complete: false } }) + "\n");
    await commands.get("_cognitive_sync").handler("2");
    const state = JSON.parse(readFileSync(join(root, "evolution-policy-state.json"), "utf8"));
    assert.equal(state.last_reward.reward, 0);
    assert.equal(state.last_reward.reason, "inconclusive_material_exposure");
  } finally { hooks.get("session_shutdown")?.(); }
});

test("Reading executable component source is not a successful invocation", async () => {
  const root = mkdtempSync(join(tmpdir(), "host-read-not-use-"));
  const components = new LayeredComponents(join(root, "components"));
  const helper = components.reflect("define", "tool", "helper", "def helper(): return 1", "helper");
  const policy = new EvolutionPolicyStore(join(root, "evolution-policy-state.json"));
  policy.recordReviewCompleted({ sequence: 0, boundary: 0, changedLayers: ["L1"], changedComponents: [helper], decision: "evolved", window: 2 });
  const { api, tools, commands, hooks } = makeFakePi();
  installPiHost(api, { root, adapter: makeAdapter(), reviewPrompt: "review", prime: [true, true, true, true],
    evolutionEnabled: true, evolutionPolicyMode: "mwle", submission: { name: "submit", detailsKey: "ans" }, queryMarker: "## Query" });
  try {
    appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 1, type: "input", task: { prompt: "q" } }) + "\n");
    await commands.get("_cognitive_sync").handler("1");
    const read = await tools.get("read_component").execute("read", { kind: "tool", name: "helper" });
    assert.equal(Boolean(read.isError), false);
    const sub = await tools.get("submit").execute("s", { action: { x: 1 } });
    appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 2, type: "receipt", receipt: {
      action_id: sub.details.action_id, status: "executed", episode_complete: true, run_complete: false } }) + "\n");
    await commands.get("_cognitive_sync").handler("2");
    assert.equal(JSON.parse(readFileSync(join(root, "evolution-policy-state.json"), "utf8")).pending.window_invoked, false);
  } finally { hooks.get("session_shutdown")?.(); }
});

test("Host tracks failed-unit execution objectively in failed_unit_tokens without misclassifying as waste or double counting", async () => {
  const root = mkdtempSync(join(tmpdir(), "host-waste-"));
  const { api, tools, commands, hooks } = makeFakePi();
  installPiHost(api, { root, adapter: makeAdapter(), reviewPrompt: "review", prime: [true, true, true, true],
    evolutionEnabled: false, tokenLambda: 0, submission: { name: "submit", detailsKey: "ans" }, queryMarker: "## Query" });
  try {
    appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 1, type: "input", task: { prompt: "q" } }) + "\n");
    await commands.get("_cognitive_sync").handler("1");
    await hooks.get("message_end")({ message: { role: "assistant", usage: { totalTokens: 1000 } } });
    await hooks.get("message_end")({ message: { role: "assistant", stopReason: "error", errorMessage: "upstream", usage: { totalTokens: 200 } } });
    const sub = await tools.get("submit").execute("s", { action: { x: 1 } });
    appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 2, type: "receipt", receipt: {
      action_id: sub.details.action_id, status: "rejected", episode_complete: true, run_complete: false } }) + "\n");
    await commands.get("_cognitive_sync").handler("2");
    const readLedger = () => JSON.parse(readFileSync(join(root, "evolution-economics-state.json"), "utf8")).ledger;
    assert.equal(readLedger().exec_tokens, 1000);
    assert.equal(readLedger().failed_unit_tokens, 1000);
    assert.equal(readLedger().waste_tokens, 200);
    assert.equal(readLedger().total_tokens, 1200);
    await commands.get("_cognitive_sync").handler("2");
    assert.equal(readLedger().failed_unit_tokens, 1000, "receipt replay must not double record");
    assert.equal(readLedger().waste_tokens, 200, "receipt replay must not double transfer");
    appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 3, type: "input", task: { prompt: "q2" } }) + "\n");
    await commands.get("_cognitive_sync").handler("3");
    await hooks.get("message_end")({ message: { role: "assistant", usage: { totalTokens: 500 } } });
    const next = await tools.get("submit").execute("s2", { action: { x: 2 } });
    appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 4, type: "receipt", receipt: {
      action_id: next.details.action_id, status: "executed", episode_complete: true, run_complete: false } }) + "\n");
    await commands.get("_cognitive_sync").handler("4");
    assert.equal(readLedger().exec_tokens, 1500, "unscored valid exploration stays in exec_tokens");
    assert.equal(readLedger().failed_unit_tokens, 1000);
    assert.equal(readLedger().waste_tokens, 200);
    assert.equal(readLedger().total_tokens, 1700);
  } finally { hooks.get("session_shutdown")?.(); }
});

test("child ADAPT usage reaches economics once without charging TASK execution", async () => {
  const root = mkdtempSync(join(tmpdir(), "adapt-accounting-"));
  const { api, tools, commands, hooks } = makeFakePi();
  installPiHost(api, { root, adapter: makeAdapter(), reviewPrompt: "review",
    prime: [true, true, true, true], evolutionEnabled: true, tokenLambda: 0,
    reviewMode: "unified", dossierMode: "legacy",
    submission: { name: "submit", detailsKey: "ans" }, queryMarker: "## Query",
    defaultEvolution: { mode: "on_events", onEvents: ["invalid"], milestoneEveryN: 1, maxRounds: 1 } });
  try {
    appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 1, type: "input", task: { prompt: "q" } }) + "\n");
    await commands.get("_cognitive_sync").handler("1");
    const sub = await tools.get("submit").execute("a", { action: { x: 1 } });
    appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 2, type: "receipt", receipt: { action_id: sub.details.action_id, status: "executed", episode_complete: true, run_complete: false } }) + "\n");
    await commands.get("_cognitive_sync").handler("2");
    let calls = 0;
    await commands.get("_cognitive_adapt").handler("", { model: { id: "fixture", provider: "fixture" }, modelRegistry: {
      streamSimple: () => { calls++; return { result: async () => ({ stopReason: "toolUse", usage: { totalTokens: 1234 }, content: [
        { type: "toolCall", id: "finish", name: "finish_evolution", arguments: { decision: "no_change", note: "done" } }
      ] }) }; }
    } });
    assert.equal(calls, 1, "must exercise the actual child review path");
    const econ = JSON.parse(readFileSync(join(root, "evolution-economics-state.json"), "utf8"));
    assert.equal(econ.ledger.adapt_tokens, 1234);
    assert.equal(econ.ledger.exec_tokens, 0);
    assert.equal(econ.avg_adapt_tokens, 1234);
    assert.equal(econ.adapt_samples, 1);
  } finally { hooks.get("session_shutdown")?.(); }
});

test("MWLE-Frozen (eta=0) preserves uniform weights while recording formal reward and stats", () => {
  assert.equal(normalizeAblationArm("mwle_eta0"), "mwle_frozen");
  assert.equal(normalizeAblationArm("policy_frozen"), "mwle_frozen");
  const preset = resolveAblationPreset("mwle_frozen");
  assert.equal(preset.evolutionPolicyMode, "mwle");
  assert.equal(preset.policyEta, 0);
  assert.equal(preset.enforceEscalationGuard, false);
  assert.equal(preset.failFastOnError, true);
  assert.equal(preset.tokenLambda, 0);

  const dir = mkdtempSync(join(tmpdir(), "mwle-frozen-"));
  const store = new EvolutionPolicyStore(join(dir, "policy.json"), { eta: 0 });
  store.recordReviewCompleted({ sequence: 2, boundary: 1, changedLayers: ["L1"], decision: "evolved", window: 1 });
  const r1 = store.observeUnit({ sequence: 4, comparable: true, improved: false, valid: false, unitErrors: 1, unitTokens: 1000, mutatedLayerInvoked: true, trialReverted: true, revertedLayers: ["L1"] });
  assert.equal(r1.settled, true);
  assert.equal(r1.reward, -1);
  assert.equal(r1.mode, "normal");
  assert.deepEqual(r1.weights, { L1: 0.2, L2: 0.2, L3: 0.2, L4: 0.2, L5: 0.2 });

  store.recordReviewCompleted({ sequence: 6, boundary: 2, changedLayers: ["L1"], decision: "evolved", window: 1 });
  const r2 = store.observeUnit({ sequence: 8, comparable: true, improved: false, valid: false, unitErrors: 1, unitTokens: 1000, mutatedLayerInvoked: true, trialReverted: true, revertedLayers: ["L1"] });
  assert.equal(r2.mode, "normal");
  assert.deepEqual(r2.weights, { L1: 0.2, L2: 0.2, L3: 0.2, L4: 0.2, L5: 0.2 });
  const snap = store.snapshotForDossier();
  assert.equal(snap.last_reward?.reward, -1);
  assert.equal(snap.layer_stats.L1.tries, 2);
  assert.equal(snap.layer_stats.L1.reverts, 2);
  assert.equal(snap.layer_stats.L1.stale_streak, 2);
  assert.equal(snap.low_stale_streak, 2);

  store.recordReviewCompleted({ sequence: 10, boundary: 3, changedLayers: ["L4"], decision: "evolved", window: 1 });
  const r3 = store.observeUnit({ sequence: 12, comparable: true, improved: true, valid: true, unitErrors: 0, unitTokens: 900, mutatedLayerInvoked: true, trialReverted: false });
  assert.equal(r3.reward, 1);
  assert.deepEqual(r3.weights, { L1: 0.2, L2: 0.2, L3: 0.2, L4: 0.2, L5: 0.2 });
  assert.equal(store.snapshotForDossier().layer_stats.L4.wins, 1);
});

test("Unverified memory indexed on-demand stays neutral when unscored and penalizes when comparable", async () => {
  for (const comparable of [false, true]) {
    const dir = mkdtempSync(join(tmpdir(), "mwle-indexed-unit-"));
    const store = new EvolutionPolicyStore(join(dir, "policy.json"), { eta: 0.7 });
    store.recordReviewCompleted({
      sequence: 2,
      boundary: 1,
      changedLayers: ["L2"],
      changedComponents: [{ kind: "memory", name: "unverified_mem", version: 1 }],
      decision: "evolved",
      window: 1,
    });
    const res = store.observeUnit({
      sequence: 4,
      comparable,
      improved: comparable ? false : undefined,
      valid: true,
      unitErrors: 0,
      unitTokens: 1000,
      mutatedLayerInvoked: false,
      mutatedMaterialExposed: false,
      mutatedMaterialIndexed: true,
      trialReverted: false,
    });
    assert.equal(res.settled, true);
    if (!comparable) {
      assert.equal(res.reward, 0);
      assert.equal(res.reason, "inconclusive_material_indexed");
    } else {
      assert.equal(res.reward, -0.5);
      assert.equal(res.reason, "stale_or_dangling");
    }
  }

  // Host integration: full consistencyMode keeps unverified memory in on-demand index, not inline injected.
  const root = mkdtempSync(join(tmpdir(), "host-indexed-neutral-"));
  const components = new LayeredComponents(join(root, "components"));
  const mem = components.reflect("define", "memory", "unverified_note", "An unverified run note.", "note");
  const policy = new EvolutionPolicyStore(join(root, "evolution-policy-state.json"));
  policy.recordReviewCompleted({ sequence: 0, boundary: 0, changedLayers: ["L2"], changedComponents: [mem], decision: "evolved", window: 1, baselineUnitTokens: 1000 });
  const { api, tools, commands, hooks } = makeFakePi();
  installPiHost(api, {
    root, adapter: makeAdapter(), reviewPrompt: "review", prime: [true, true, true, true],
    evolutionEnabled: true, evolutionPolicyMode: "mwle", consistencyMode: "full",
    submission: { name: "submit", detailsKey: "ans" }, queryMarker: "## Query",
  });
  try {
    appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 1, type: "input", task: { prompt: "q" } }) + "\n");
    await commands.get("_cognitive_sync").handler("1");
    const started = await hooks.get("before_agent_start")({ systemPrompt: "Task" }, {});
    assert.doesNotMatch(started.systemPrompt, /MEMORY unverified_note v1:/);
    assert.match(started.systemPrompt, /memory\/unverified_note@v1 \[on-demand: read_component, unverified\]/);
    const sub = await tools.get("submit").execute("s", { action: { x: 1 } });
    appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 2, type: "receipt", receipt: {
      action_id: sub.details.action_id, status: "executed", episode_complete: true, run_complete: false } }) + "\n");
    await commands.get("_cognitive_sync").handler("2");
    const state = JSON.parse(readFileSync(join(root, "evolution-policy-state.json"), "utf8"));
    assert.equal(state.last_reward.reward, 0);
    assert.equal(state.last_reward.reason, "inconclusive_material_indexed");
  } finally { hooks.get("session_shutdown")?.(); }
});

test("Legacy unified dossier gives neutral L1-L5 guidance, surfaces evolution_policy first, notes unverified memory, and allows skill retire", async () => {
  const root = mkdtempSync(join(tmpdir(), "host-legacy-unified-"));
  const components = new LayeredComponents(join(root, "components"));
  components.reflect("define", "skill", "idle_skill", "Unused skill body.", "idle");
  const { api, tools, commands, hooks } = makeFakePi();
  installPiHost(api, {
    root, adapter: makeAdapter(), reviewPrompt: "review", prime: [true, true, true, true],
    evolutionEnabled: true, evolutionPolicyMode: "mwle", consistencyMode: "full",
    allowRetireAnyKind: true, tokenLambda: 0, reviewMode: "unified", dossierMode: "legacy",
    submission: { name: "submit", detailsKey: "ans" }, queryMarker: "## Query",
    defaultEvolution: { mode: "on_events", onEvents: ["invalid"], milestoneEveryN: 1, maxRounds: 2 },
  });
  let capturedDossierText = "";
  let toolOutputs: string[] = [];
  let adaptCall = 0;
  try {
    appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 1, type: "input", task: { prompt: "q1" } }) + "\n");
    await commands.get("_cognitive_sync").handler("1");
    const sub = await tools.get("submit").execute("s1", { action: { x: 1 } });
    appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 2, type: "receipt", receipt: {
      action_id: sub.details.action_id, status: "executed", episode_complete: true, run_complete: false } }) + "\n");
    await commands.get("_cognitive_sync").handler("2");
    await commands.get("_cognitive_adapt").handler("", {
      model: { id: "fixture", provider: "fixture" },
      modelRegistry: {
        streamSimple: (_model: any, request: any) => {
          adaptCall += 1;
          if (adaptCall === 1) {
            capturedDossierText = request.messages[0].content[0].text;
            return { result: async () => ({ stopReason: "toolUse", usage: {}, content: [
              { type: "toolCall", id: "def-mem", name: "reflect_component", arguments: { op: "define", kind: "memory", name: "draft_note", body: "No check tool here.", summary: "draft" } },
              { type: "toolCall", id: "ret-skill", name: "reflect_component", arguments: { op: "retire", kind: "skill", name: "idle_skill" } },
            ] }) };
          }
          const lastMsg = request.messages[request.messages.length - 1];
          toolOutputs = request.messages.filter((m: any) => m.role === "toolResult").map((m: any) => m.content?.[0]?.text ?? "");
          assert.ok(lastMsg);
          return { result: async () => ({ stopReason: "toolUse", usage: {}, content: [
            { type: "toolCall", id: "fin", name: "finish_evolution", arguments: { decision: "evolved", note: "done" } },
          ] }) };
        },
      },
    });
    const dossier = JSON.parse(capturedDossierText);
    assert.doesNotMatch(dossier.reflect_track_guidance, /Focus this pass on task-specific engineering reuse and objective evidence \(L1-L3\)/);
    assert.match(dossier.reflect_track_guidance, /L1-L5/);
    assert.ok(dossier.evolution_policy);
    const keys = Object.keys(dossier);
    assert.ok(keys.indexOf("evolution_policy") < keys.indexOf("process_evidence"));
    assert.ok(toolOutputs.some(text => text.includes("unverified memory is offered only as a candidate to verify")));
    assert.ok(toolOutputs.some(text => text.includes("skill/idle_skill") && text.includes("retired")));
  } finally { hooks.get("session_shutdown")?.(); }
});

test("Compact unified dossier protects l4_and_continuity, bounds parentSelection hashes, surfaces evolution_policy first with escalation_note", () => {
  const hashes = Array.from({ length: 25 }, (_, i) => (0xa0000000 + i).toString(16));
  const rows = Array.from({ length: 20 }, (_, i) => ({
    iter: i + 1, parent: i === 0 ? "root" : `it${i}`, sha8: `sha${String(i).padStart(5, "0")}`,
    valid: true, score: 90 + i * 0.2, delta_best: 0.2, eval_s: 15,
    code_bytes: 12000, diff_added: 12, diff_removed: 4, hypothesis: `hyp_${i}_${"H".repeat(48)}`,
  }));
  const live = [
    { kind: "skill", name: "method_loop", version: 1, layer: "L4", status: "active", summary: "Default prior", body: "body" },
    ...Array.from({ length: 14 }, (_, i) => ({
      kind: "memory", name: `mem_${i}`, version: 1, layer: "L2", status: "active", summary: `Note ${i} ${"S".repeat(80)}`, body: "text",
    })),
  ];
  const output = buildCompactDossier({
    passTrack: "unified",
    passSignals: ["no_progress"],
    boundary: {
      sequence: 40,
      task: { prompt: "T".repeat(1200) },
      receipt: { valid: true, score: 94.0, diagnostic: "D".repeat(900) },
      cadenceSnapshot: { review_boundary: 20, no_progress_streak: 3 },
      policy: { adapt_rounds: 6 },
    },
    brief: {
      trajectory_rows: rows,
      control_valid_domains: {
        parentSelection: ["best", "diverse", "root", "keep_draft", "latest", "clean_slate", ...hashes],
        phase: ["EXPLORE", "VERIFY", "EXPLOIT", "REFRAME"],
      },
      search_topology: { pareto_anchors: [{ iter: 1, label: "it1 best" }] },
    },
    system: {
      control: { getControls: () => ({ phase: "EXPLORE" }) },
      store: { list: () => live },
      componentAttribution: () => live.map(c => ({ ref: `${c.kind}/${c.name}@v${c.version}`, shown: 2, used_explicit: 0, used_automatic: 0, invocations: 0, action_producing: 0 })),
      diagnostics: () => [],
      continuity: { snapshot: () => ({ unitId: 20, capability: { activeTrialSummary: "none" } }) },
      trials: { all: () => [] },
    },
    roleOf: () => undefined,
    effectiveMaxToolCalls: () => 25,
    unitMetaByIndex: new Map(),
    evidence: { component_versions: [], open_findings: [], resources: {} },
    reviews: [],
    checks: [],
    processEvents: [],
    findings: [],
    lastTaskSequence: 39,
    wiredControlKeys: ["parentSelection", "phase", "allowConsult"],
    evolutionPolicy: {
      mode: "escalate_higher",
      eta: 0.7,
      floor: 0.04,
      low_stale_streak: 3,
      layer_weights: { L1: 0.22, L2: 0.12, L3: 0.22, L4: 0.22, L5: 0.22 },
      recommended_layers: ["L4", "L5"],
      last_reward: { sequence: 38, boundary: 19, reward: -0.5, reason: "stale_no_improvement", layers: ["L2"] },
      pending_layers: [],
      layer_stats: {
        L1: { weight: 0.22, tries: 0, wins: 0, reverts: 0, stale_streak: 0 },
        L2: { weight: 0.12, tries: 3, wins: 0, reverts: 0, stale_streak: 3 },
        L3: { weight: 0.22, tries: 0, wins: 0, reverts: 0, stale_streak: 0 },
        L4: { weight: 0.22, tries: 0, wins: 0, reverts: 0, stale_streak: 0 },
        L5: { weight: 0.22, tries: 0, wins: 0, reverts: 0, stale_streak: 0 },
      },
    },
  });
  assert.ok(output.length <= COMPACT_DOSSIER_LIMITS.unified, `dossier exceeded unified limit: ${output.length}`);
  const parsed = JSON.parse(output);
  const keys = Object.keys(parsed);
  assert.ok(keys.indexOf("evolution_policy") < keys.indexOf("components"), "evolution_policy must appear near top of unified dossier");
  assert.match(String(parsed.evolution_policy?.escalation_note ?? ""), /low_stale_streak=3/);
  assert.match(String(parsed.evolution_policy?.escalation_note ?? ""), /L4,L5/);
  assert.ok(parsed.l4_and_continuity, "l4_and_continuity must remain protected in unified compact dossier");
  const ps = parsed.control_surface?.valid_domains?.parentSelection ?? [];
  assert.ok(ps.includes("clean_slate") && ps.includes("best"));
  assert.equal(ps.length, 10, "6 semantic keys + at most 4 dynamic candidate hashes");
  assert.equal(parsed.control_surface?.valid_domains?.parentSelection_more_hashes, 21);
});

test("native_turn ADAPT activates python_probe during review, strips it on end, and writes adapt-requests.jsonl audit", async () => {
  const root = mkdtempSync(join(tmpdir(), "host-native-probe-audit-"));
  const wsDir = join(root, "ws");
  mkdirSync(wsDir, { recursive: true });
  const targetFile = join(wsDir, "solver.py");
  writeFileSync(targetFile, "def solve(): return 1\n", "utf8");
  const tools = new Map<string, any>();
  const commands = new Map<string, any>();
  const hooks = new Map<string, any>();
  let activeTools = ["read", "grep", "bash", "submit", "read_component", "search_components", "reflect_component", "update_task_state"];
  const api = {
    registerTool: (tool: any) => tools.set(tool.name, tool),
    registerCommand: (name: string, command: any) => commands.set(name, command),
    on: (name: string, fn: any) => hooks.set(name, fn),
    getActiveTools: () => [...activeTools],
    setActiveTools: (next: string[]) => { activeTools = [...next]; },
  } as any;
  installPiHost(api, {
    root,
    adapter: makeAdapter(),
    reviewPrompt: "review",
    prime: [true, true, true, true],
    evolutionEnabled: true,
    evolutionPolicyMode: "mwle",
    reviewMode: "unified",
    dossierMode: "compact_dual_track",
    workspacePolicy: {
      workspaceRoot: wsDir,
      protectedTargetFiles: [targetFile],
      pythonCommand: "python",
      pythonTimeoutMs: 10000,
      enablePythonTool: false,
    },
    submission: { name: "submit", detailsKey: "ans" },
    queryMarker: "## Query",
    defaultEvolution: { mode: "on_events", onEvents: ["invalid"], milestoneEveryN: 1, maxRounds: 2 },
  });
  try {
    assert.ok(tools.has("python_probe"));
    const blockedOutside = await tools.get("python_probe").execute("p0", { code: "print(1)" });
    assert.equal(blockedOutside.isError, true);

    appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 1, type: "input", task: { prompt: "q1" } }) + "\n");
    await commands.get("_cognitive_sync").handler("1");
    const sub = await tools.get("submit").execute("s1", { action: { x: 1 } });
    appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({
      sequence: 2, type: "receipt", receipt: { action_id: sub.details.action_id, status: "executed", episode_complete: true, run_complete: false },
    }) + "\n");
    await commands.get("_cognitive_sync").handler("2");

    await commands.get("_cognitive_adapt_begin").handler("2");
    assert.ok(activeTools.includes("python_probe"), "python_probe must be active during native_turn ADAPT");
    const probeRes = await tools.get("python_probe").execute("p1", { code: "print('probe_ok')" });
    assert.equal(probeRes.isError, false);
    assert.match(probeRes.content[0].text, /probe_ok/);

    const reqLines = readFileSync(join(root, "adapt-requests.jsonl"), "utf8").trim().split(/\r?\n/);
    assert.equal(reqLines.length, 1);
    const req = JSON.parse(reqLines[0]);
    assert.equal(req.mode, "native_turn");
    assert.equal(req.boundary_sequence, 2);
    assert.ok(Array.isArray(req.sections_present) && req.sections_present.includes("evolution_policy"));
    assert.ok(req.evolution_policy && req.evolution_policy.mode === "normal");

    await commands.get("_cognitive_adapt_end").handler(JSON.stringify({}));
    assert.equal(activeTools.includes("python_probe"), false, "python_probe must be stripped after ADAPT ends");
  } finally { hooks.get("session_shutdown")?.(); }
});

test("unified compact dossier compacts oversized protected sections internally instead of shedding components and latest_receipt", () => {
  const rows = Array.from({ length: 30 }, (_, i) => ({
    iter: i + 1, valid: true, score: 90 + i * 0.05, delta_vs_best: i === 29 ? 0.1 : -0.02, decision: "kept", hypothesis: `H${i} ${"h".repeat(40)}`,
  }));
  const live = Array.from({ length: 12 }, (_, i) => ({
    kind: i === 0 ? "tool" : "memory",
    name: `comp_${i}`,
    version: 1,
    layer: i === 0 ? "L1" : "L2",
    status: i < 8 ? "active" : "historical",
    summary: `Summary ${i} ${"S".repeat(90)}`,
    body: "text",
  }));
  const trials = Array.from({ length: 6 }, (_, i) => ({
    kind: i === 0 ? "orchestration" : "tool",
    name: `trial_${i}`,
    version: i + 1,
    status: i === 0 ? "trial" : "promoted",
    remaining: i === 0 ? 2 : 0,
    provisionalComparison: {
      provisional: true, basis: "task_metric_no_agent_predicate",
      baseline_score: 90, best_before: 91, window_best_score: 91.2, window_last_score: 91.1,
      abs_delta_vs_baseline: 1.2, rel_delta_vs_baseline: 0.013, abs_delta_vs_best: 0.2, rel_delta_vs_best: 0.002,
      valid_units: 2, total_units: 2, interventions: 1,
    },
    predicateEvaluation: {
      satisfied: true, metric: "score", direction: "increase", compare: "vs_best",
      observed: 91.2, anchor: 91.0, abs_delta: 0.2, rel_delta: 0.002, adopted: true, reason: "predicate_satisfied",
    },
  }));
  const output = buildCompactDossier({
    passTrack: "unified",
    passSignals: ["no_progress"],
    boundary: {
      sequence: 60,
      task: { prompt: "T".repeat(1200) },
      receipt: {
        valid: true, score: 91.5, decision: "accepted", hypothesis: "X".repeat(200),
        diagnostic: "D".repeat(900),
        public_breakdown: { case_a: "A".repeat(180), case_b: "B".repeat(180), case_c: "C".repeat(180) },
      },
      cadenceSnapshot: { review_boundary: 30, no_progress_streak: 4 },
      policy: { adapt_rounds: 6 },
    },
    brief: {
      trajectory_rows: rows,
      search_topology: { pareto_anchors: [{ iter: 1, label: "it1 base" }, { iter: 30, label: "it30 best" }] },
    },
    system: {
      control: { getControls: () => ({ phase: "EXPLORE" }) },
      store: { list: () => live },
      componentAttribution: () => live.map(c => ({ ref: `${c.kind}/${c.name}@v${c.version}`, shown: 3, used_explicit: 1, used_automatic: 0, invocations: 1, action_producing: 1 })),
      diagnostics: () => [],
      continuity: { snapshot: () => ({ unitId: 30, capability: { activeTrialSummary: "trial_0 remaining=2" } }) },
      trials: { all: () => trials },
    },
    roleOf: () => undefined,
    effectiveMaxToolCalls: () => 25,
    unitMetaByIndex: new Map(),
    evidence: { component_versions: [], open_findings: [], resources: {} },
    reviews: [],
    checks: [],
    processEvents: [],
    findings: [],
    lastTaskSequence: 59,
    experimentOutcomes: Array.from({ length: 6 }, (_, i) => ({
      id: `exp_${i}`, status: "resolved", valid: true, score: 91 + i * 0.1,
      test: `Plan ${i} ${"P".repeat(120)}`, submitted_hypothesis: `Sub ${i} ${"Q".repeat(140)}`,
    })),
    evolutionPolicy: {
      mode: "escalate_higher", eta: 0.7, floor: 0.04, low_stale_streak: 3,
      layer_weights: { L1: 0.15, L2: 0.15, L3: 0.2, L4: 0.25, L5: 0.25 },
      recommended_layers: ["L4", "L5"], pending_layers: [],
      layer_stats: {
        L1: { weight: 0.15, tries: 3, wins: 0, reverts: 0, stale_streak: 3 },
        L2: { weight: 0.15, tries: 3, wins: 0, reverts: 0, stale_streak: 3 },
        L3: { weight: 0.2, tries: 0, wins: 0, reverts: 0, stale_streak: 0 },
        L4: { weight: 0.25, tries: 0, wins: 0, reverts: 0, stale_streak: 0 },
        L5: { weight: 0.25, tries: 0, wins: 0, reverts: 0, stale_streak: 0 },
      },
    },
  });
  assert.ok(output.length <= COMPACT_DOSSIER_LIMITS.unified, `dossier exceeded unified limit: ${output.length}`);
  const parsed = JSON.parse(output);
  assert.ok(parsed.components, "components must be preserved");
  assert.ok(parsed.latest_receipt, "latest_receipt must be preserved");
  assert.ok(parsed.l4_and_continuity, "l4_and_continuity must be preserved");
  assert.ok(parsed.evolution_policy, "evolution_policy must be preserved");
  assert.ok(!(parsed.omitted_sections ?? []).includes("components"));
  assert.ok(!(parsed.omitted_sections ?? []).includes("latest_receipt"));
});

test("native_turn ADAPT gives L5 mutations a 4-unit MWLE window and L1/L2 mutations a 2-unit window", async () => {
  for (const [label, args, expectedWindow] of [
    ["L5", { op: "define", kind: "orchestration", name: "turn_cap", body: JSON.stringify({ policy: { controls: { unitTurnBudget: 40 } } }), summary: "cap" }, 4],
    ["L2", { op: "define", kind: "memory", name: "fact_note", body: "Fact note", summary: "note" }, 2],
  ] as const) {
    const root = mkdtempSync(join(tmpdir(), `host-mwle-window-${label}-`));
    const wsDir = join(root, "ws");
    mkdirSync(wsDir, { recursive: true });
    const tools = new Map<string, any>();
    const commands = new Map<string, any>();
    const hooks = new Map<string, any>();
    const api = {
      registerTool: (tool: any) => tools.set(tool.name, tool),
      registerCommand: (name: string, command: any) => commands.set(name, command),
      on: (name: string, fn: any) => hooks.set(name, fn),
    } as any;
    installPiHost(api, {
      root, adapter: makeAdapter(), reviewPrompt: "review", prime: [true, true, true, true],
      evolutionEnabled: true, evolutionPolicyMode: "mwle", reviewMode: "unified",
      workspacePolicy: { workspaceRoot: wsDir, pythonCommand: "python", enablePythonTool: false },
      submission: { name: "submit", detailsKey: "ans" }, queryMarker: "## Query",
      defaultEvolution: { mode: "on_events", onEvents: ["invalid"], milestoneEveryN: 1, maxRounds: 2 },
    });
    try {
      appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 1, type: "input", task: { prompt: "q1" } }) + "\n");
      await commands.get("_cognitive_sync").handler("1");
      const sub = await tools.get("submit").execute("s1", { action: { x: 1 } });
      appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({
        sequence: 2, type: "receipt", receipt: { action_id: sub.details.action_id, status: "executed", episode_complete: true, run_complete: false },
      }) + "\n");
      await commands.get("_cognitive_sync").handler("2");
      await commands.get("_cognitive_adapt_begin").handler("2");
      const refRes = await tools.get("reflect_component").execute("r1", args);
      assert.equal(Boolean(refRes.isError), false, refRes.content?.[0]?.text);
      await commands.get("_cognitive_adapt_end").handler(JSON.stringify({ decision: "evolved", note: label }));
      const state = JSON.parse(readFileSync(join(root, "evolution-policy-state.json"), "utf8"));
      assert.equal(state.pending.window_remaining, expectedWindow, `${label} should use window=${expectedWindow}`);
    } finally { hooks.get("session_shutdown")?.(); }
  }
});
