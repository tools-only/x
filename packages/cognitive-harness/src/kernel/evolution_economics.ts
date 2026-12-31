import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export type TokenLedger = {
  exec_tokens: number;
  ctx_tax_tokens: number;
  adapt_tokens: number;
  waste_tokens: number;
  failed_unit_tokens: number;
  total_tokens: number;
};

export type ComponentTaxEntry = {
  est_ctx_tokens: number;
  shown_units: number;
  used_units: number;
  unused_streak: number;
  cum_tax_tokens: number;
  demoted: boolean;
};

export type PaybackGateDecision = {
  allow: boolean;
  tier: "skip" | "light" | "deep";
  nav_light: number | null;
  nav_deep: number | null;
  lambda: number;
  effective_horizon: number;
  reason: string;
};

export type EvolutionEconomicsState = {
  version: 1;
  lambda: number;
  initial_lambda: number;
  token_budget: number | null;
  max_units: number | null;
  max_horizon: number;
  dual_eta: number;
  ref_unit_tokens: number;
  ref_samples: number[];
  avg_adapt_tokens: number;
  adapt_samples: number;
  gain_prior_n0: number;
  gain_obs_count: number;
  gain_obs_mean: number;
  consecutive_skips: number;
  last_unit_index: number;
  ledger: TokenLedger;
  components: Record<string, ComponentTaxEntry>;
  pending_adapt_tokens: number;
  last_settled_adapt_tokens?: number;
};

export type EvolutionEconomicsDossierSnapshot = {
  lambda: number;
  ref_unit_tokens: number;
  effective_horizon: number;
  avg_adapt_tokens: number;
  idle_demotion_threshold: number | null;
  ledger: TokenLedger;
  demoted_components: string[];
  ctx_tax_tokens_by_kind: Record<string, number>;
  taxed_without_explicit_use: { count: number; cum_tax_tokens: number };
};

const round4 = (n: number): number => Number(n.toFixed(4));
const DEFAULT_REF_TOKENS = 4000;

/**
 * Outer-loop token economics controller for the budget-constrained metalevel CMDP.
 * Tracks the four-bucket token ledger, applies shadow-priced Value-of-Computation (VoC)
 * payback gating, and demotes idle inline components to on-demand index entries to curb
 * context snowball tax. Inactive (pass-through) when lambda <= 0 and no hard budget is set.
 */
export class EvolutionEconomicsStore {
  private readonly filePath: string;
  private state: EvolutionEconomicsState;

  constructor(
    filePath: string,
    opts?: {
      tokenLambda?: number;
      tokenBudget?: number;
      maxUnits?: number;
      maxHorizon?: number;
      dualEta?: number;
    },
  ) {
    this.filePath = filePath;
    const rawLambda = typeof opts?.tokenLambda === "number" && Number.isFinite(opts.tokenLambda) && opts.tokenLambda >= 0
      ? opts.tokenLambda : 0;
    const tokenBudget = typeof opts?.tokenBudget === "number" && Number.isFinite(opts.tokenBudget) && opts.tokenBudget > 0
      ? Math.floor(opts.tokenBudget) : null;
    const maxUnits = typeof opts?.maxUnits === "number" && Number.isFinite(opts.maxUnits) && opts.maxUnits > 0
      ? Math.floor(opts.maxUnits) : null;
    const maxHorizon = typeof opts?.maxHorizon === "number" && Number.isFinite(opts.maxHorizon) && opts.maxHorizon >= 1
      ? Math.floor(opts.maxHorizon)
      : (maxUnits !== null ? 8 : 6);
    const dualEta = typeof opts?.dualEta === "number" && Number.isFinite(opts.dualEta) && opts.dualEta > 0
      ? opts.dualEta : 0.05;

    const loaded = this.tryLoad();
    if (loaded && loaded.version === 1) {
      this.state = {
        ...loaded,
        lambda: rawLambda > 0 || loaded.token_budget !== null ? loaded.lambda : rawLambda,
        initial_lambda: rawLambda,
        token_budget: tokenBudget ?? loaded.token_budget,
        max_units: maxUnits ?? loaded.max_units,
        max_horizon: maxHorizon,
        dual_eta: dualEta,
        ledger: {
          ...loaded.ledger,
          failed_unit_tokens: loaded.ledger.failed_unit_tokens ?? 0,
        },
      };
    } else {
      this.state = {
        version: 1,
        lambda: rawLambda,
        initial_lambda: rawLambda,
        token_budget: tokenBudget,
        max_units: maxUnits,
        max_horizon: maxHorizon,
        dual_eta: dualEta,
        ref_unit_tokens: DEFAULT_REF_TOKENS,
        ref_samples: [],
        avg_adapt_tokens: DEFAULT_REF_TOKENS,
        adapt_samples: 0,
        gain_prior_n0: 2,
        gain_obs_count: 0,
        gain_obs_mean: 0,
        consecutive_skips: 0,
        last_unit_index: 0,
        ledger: {
          exec_tokens: 0,
          ctx_tax_tokens: 0,
          adapt_tokens: 0,
          waste_tokens: 0,
          failed_unit_tokens: 0,
          total_tokens: 0,
        },
        components: {},
        pending_adapt_tokens: 0,
        last_settled_adapt_tokens: 0,
      };
    }
  }

  private tryLoad(): EvolutionEconomicsState | undefined {
    if (!existsSync(this.filePath)) return undefined;
    try {
      return JSON.parse(readFileSync(this.filePath, "utf8")) as EvolutionEconomicsState;
    } catch {
      return undefined;
    }
  }

  private persist(): void {
    mkdirSync(dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.state, null, 2), "utf8");
    renameSync(tmp, this.filePath);
  }

  get lambda(): number {
    return this.state.lambda;
  }

  get ledger(): TokenLedger {
    return { ...this.state.ledger };
  }

  idleDemotionThreshold(): number | null {
    if (this.state.lambda <= 0) return null;
    return Math.max(2, Math.ceil(4 / (1 + 2 * this.state.lambda)));
  }

  effectiveHorizon(unitIndex: number): number {
    const cap = this.state.max_horizon;
    if (this.state.max_units !== null) {
      return Math.max(0, Math.min(this.state.max_units - unitIndex, cap));
    }
    if (this.state.token_budget !== null) {
      const remaining = Math.max(0, this.state.token_budget - this.state.ledger.total_tokens);
      const ref = Math.max(1, this.state.ref_unit_tokens);
      return Math.max(0, Math.min(Math.floor(remaining / ref), cap));
    }
    return cap;
  }

  recordTaskTokens(tokens: number, opts?: { waste?: boolean }): void {
    const n = Math.max(0, Math.floor(Number(tokens) || 0));
    if (n <= 0) return;
    if (opts?.waste) this.state.ledger.waste_tokens += n;
    else this.state.ledger.exec_tokens += n;
    this.state.ledger.total_tokens += n;
    this.persist();
  }

  reclassifyTaskWaste(tokens: number): number {
    // Transfer only already-accounted execution tokens; total and ADAPT cost do not change.
    const n = Math.min(this.state.ledger.exec_tokens, Math.max(0, Math.floor(Number(tokens) || 0)));
    if (n <= 0) return 0;
    this.state.ledger.exec_tokens -= n;
    this.state.ledger.waste_tokens += n;
    this.persist();
    return n;
  }

  recordFailedUnitTokens(tokens: number): number {
    // Objective sub-attribution of already-accounted execution tokens for failed units.
    // Does not label informative failures as waste and does not double-count total_tokens.
    const n = Math.max(0, Math.floor(Number(tokens) || 0));
    if (n <= 0) return 0;
    this.state.ledger.failed_unit_tokens = (this.state.ledger.failed_unit_tokens ?? 0) + n;
    this.persist();
    return n;
  }

  recordAdaptTokens(tokens: number): void {
    const n = Math.max(0, Math.floor(Number(tokens) || 0));
    if (n <= 0) return;
    this.state.ledger.adapt_tokens += n;
    this.state.ledger.total_tokens += n;
    this.state.pending_adapt_tokens += n;
    this.persist();
  }

  recordReviewCompleted(): void {
    const spent = this.state.pending_adapt_tokens;
    this.state.pending_adapt_tokens = 0;
    if (spent > 0) {
      const k = this.state.adapt_samples;
      this.state.avg_adapt_tokens = Math.round((this.state.avg_adapt_tokens * k + spent) / (k + 1));
      this.state.adapt_samples = k + 1;
      this.persist();
    }
  }

  recordEvolutionGain(normalizedGain: number): void {
    if (!Number.isFinite(normalizedGain)) return;
    const clamped = Math.max(-1, Math.min(1, normalizedGain));
    const k = this.state.gain_obs_count;
    this.state.gain_obs_mean = round4((this.state.gain_obs_mean * k + clamped) / (k + 1));
    this.state.gain_obs_count = k + 1;
    this.persist();
  }

  recordContextExposure(items: readonly { id: string; chars: number }[]): void {
    if (items.length === 0) return;
    let totalAdded = 0;
    for (const item of items) {
      if (!item.id) continue;
      const est = Math.max(0, Math.ceil(Math.max(0, item.chars) / 4));
      const existing = this.state.components[item.id] ?? {
        est_ctx_tokens: est,
        shown_units: 0,
        used_units: 0,
        unused_streak: 0,
        cum_tax_tokens: 0,
        demoted: false,
      };
      existing.est_ctx_tokens = est;
      existing.cum_tax_tokens += est;
      totalAdded += est;
      this.state.components[item.id] = existing;
    }
    // ctx_tax_tokens is an estimated context-snowball sub-attribution of exec_tokens,
    // NOT additive provider spend; ledger.total_tokens tracks exact provider spend
    // (exec_tokens + adapt_tokens + waste_tokens).
    this.state.ledger.ctx_tax_tokens += totalAdded;
    this.persist();
  }

  isDemoted(componentId: string): boolean {
    return this.state.components[componentId]?.demoted === true;
  }

  markUsed(componentId: string): void {
    const entry = this.state.components[componentId];
    if (!entry) return;
    entry.unused_streak = 0;
    entry.demoted = false;
    this.persist();
  }

  settleUnit(obs: {
    unitIndex: number;
    usedComponentIds: readonly string[];
    shownComponentIds: readonly string[];
    unitTokens: number;
    valid: boolean;
    scoreRelDelta?: number | null;
  }): { demoted: string[]; lambda: number } {
    this.state.last_unit_index = obs.unitIndex;
    const unitTokens = Math.max(0, Math.floor(Number(obs.unitTokens) || 0));
    if (unitTokens > 0 && this.state.ref_samples.length < 2) {
      this.state.ref_samples.push(unitTokens);
      const sum = this.state.ref_samples.reduce((a, b) => a + b, 0);
      this.state.ref_unit_tokens = Math.max(100, Math.round(sum / this.state.ref_samples.length));
    }

    const usedSet = new Set(obs.usedComponentIds);
    const shownSet = new Set(obs.shownComponentIds);
    const threshold = this.idleDemotionThreshold();
    const newlyDemoted: string[] = [];

    for (const id of usedSet) {
      const entry = this.state.components[id] ?? {
        est_ctx_tokens: 0,
        shown_units: 0,
        used_units: 0,
        unused_streak: 0,
        cum_tax_tokens: 0,
        demoted: false,
      };
      entry.used_units += 1;
      entry.unused_streak = 0;
      entry.demoted = false;
      this.state.components[id] = entry;
    }

    for (const id of shownSet) {
      const entry = this.state.components[id] ?? {
        est_ctx_tokens: 0,
        shown_units: 0,
        used_units: 0,
        unused_streak: 0,
        cum_tax_tokens: 0,
        demoted: false,
      };
      entry.shown_units += 1;
      if (!usedSet.has(id)) {
        entry.unused_streak += 1;
        // A tool has no on-demand form to fall back to, so a demoted flag would report something that never happens.
        if (threshold !== null && !entry.demoted && !id.startsWith("tool/") && entry.unused_streak >= threshold) {
          entry.demoted = true;
          newlyDemoted.push(id);
        }
      }
      this.state.components[id] = entry;
    }

    if (typeof obs.scoreRelDelta === "number" && Number.isFinite(obs.scoreRelDelta)) {
      this.recordEvolutionGain(obs.scoreRelDelta);
    }

    const adaptBurn = Math.max(0, this.state.ledger.adapt_tokens - (this.state.last_settled_adapt_tokens ?? 0));
    this.state.last_settled_adapt_tokens = this.state.ledger.adapt_tokens;

    if (this.state.token_budget !== null) {
      const remainingTokens = Math.max(1, this.state.token_budget - this.state.ledger.total_tokens);
      const remainingUnits = this.state.max_units !== null
        ? Math.max(1, this.state.max_units - obs.unitIndex)
        : Math.max(1, this.state.max_horizon);
      const targetPerUnit = Math.max(1, remainingTokens / remainingUnits);
      const totalBurn = unitTokens + adaptBurn;
      const burn = totalBurn > 0 ? totalBurn : this.state.ref_unit_tokens;
      const err = (burn - targetPerUnit) / targetPerUnit;
      this.state.lambda = round4(Math.max(0, Math.min(1.0, this.state.lambda + this.state.dual_eta * err)));
    }

    this.persist();
    return { demoted: newlyDemoted, lambda: this.state.lambda };
  }

  private signalPrior(signals: readonly string[]): number {
    if (signals.some(s => s === "invalid" || s === "tool_error" || s === "contradiction")) return 0.14;
    if (signals.some(s => s === "no_progress" || s === "duplicate" || s === "progress_slowing")) return 0.09;
    return 0.04;
  }

  evaluatePaybackGate(req: {
    unitIndex: number;
    signals: readonly string[];
    hasBlockingFailure?: boolean;
    estCtxAddChars?: number;
  }): PaybackGateDecision {
    const horizon = this.effectiveHorizon(req.unitIndex);
    if (this.state.lambda <= 0) {
      this.state.consecutive_skips = 0;
      return {
        allow: true,
        tier: "deep",
        nav_light: null,
        nav_deep: null,
        lambda: this.state.lambda,
        effective_horizon: horizon,
        reason: "lambda_zero_unconstrained",
      };
    }

    const ref = Math.max(1, this.state.ref_unit_tokens);
    const avgAdaptNorm = Math.max(0.25, this.state.avg_adapt_tokens / ref);
    const ctxAddNorm = Math.max(0, (req.estCtxAddChars ?? 0) / 4) / ref;
    const g0 = this.signalPrior(req.signals);
    const n0 = this.state.gain_prior_n0;
    const n = this.state.gain_obs_count;
    const gStep = (n0 * g0 + n * this.state.gain_obs_mean) / (n0 + n);

    const LIGHT_GAIN_FACTOR = 0.6;
    const navLight = round4(LIGHT_GAIN_FACTOR * horizon * gStep - this.state.lambda * (0.5 * avgAdaptNorm + horizon * ctxAddNorm));
    const navDeep = round4(horizon * gStep - this.state.lambda * (1.0 * avgAdaptNorm + horizon * ctxAddNorm));

    if (navDeep > 0 && navDeep >= navLight) {
      this.state.consecutive_skips = 0;
      this.persist();
      return {
        allow: true,
        tier: "deep",
        nav_light: navLight,
        nav_deep: navDeep,
        lambda: this.state.lambda,
        effective_horizon: horizon,
        reason: "positive_voc_deep",
      };
    }
    if (navLight > 0) {
      this.state.consecutive_skips = 0;
      this.persist();
      return {
        allow: true,
        tier: "light",
        nav_light: navLight,
        nav_deep: navDeep,
        lambda: this.state.lambda,
        effective_horizon: horizon,
        reason: "positive_voc_light",
      };
    }
    if (req.hasBlockingFailure && this.state.consecutive_skips >= 1) {
      this.state.consecutive_skips = 0;
      this.persist();
      return {
        allow: true,
        tier: "light",
        nav_light: navLight,
        nav_deep: navDeep,
        lambda: this.state.lambda,
        effective_horizon: horizon,
        reason: "safety_exemption_light",
      };
    }

    this.state.consecutive_skips += 1;
    this.persist();
    return {
      allow: false,
      tier: "skip",
      nav_light: navLight,
      nav_deep: navDeep,
      lambda: this.state.lambda,
      effective_horizon: horizon,
      reason: "skipped_negative_voc",
    };
  }

  snapshotForDossier(): EvolutionEconomicsDossierSnapshot {
    const demoted = Object.entries(this.state.components)
      .filter(([, entry]) => entry.demoted)
      .map(([id]) => id);
    const taxByKind: Record<string, number> = {};
    const taxedWithoutUse = { count: 0, cum_tax_tokens: 0 };
    for (const [id, entry] of Object.entries(this.state.components)) {
      if (entry.cum_tax_tokens <= 0) continue;
      const kind = id.split("/")[0];
      taxByKind[kind] = (taxByKind[kind] ?? 0) + entry.cum_tax_tokens;
      // Not a net value: for inline prompt/memory, no explicit use record does not mean zero benefit (AGENTS.md:28); it says more about skills and tools, which need read_component or a run.
      if (entry.used_units === 0) {
        taxedWithoutUse.count += 1;
        taxedWithoutUse.cum_tax_tokens += entry.cum_tax_tokens;
      }
    }
    return {
      lambda: this.state.lambda,
      ref_unit_tokens: this.state.ref_unit_tokens,
      effective_horizon: this.effectiveHorizon(this.state.last_unit_index),
      avg_adapt_tokens: this.state.avg_adapt_tokens,
      idle_demotion_threshold: this.idleDemotionThreshold(),
      ledger: { ...this.state.ledger },
      demoted_components: demoted,
      ctx_tax_tokens_by_kind: taxByKind,
      taxed_without_explicit_use: taxedWithoutUse,
    };
  }
}
