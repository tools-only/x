import type { Component, LayeredComponents } from "../arc_layered_components.ts";

type Ref = Pick<Component, "kind" | "name" | "version" | "hash">;
export type TrialTrack = "tool" | "orchestration" | "prompt" | "other";
export type SuccessPredicateMetric =
  | "score"
  | "valid_rate"
  | "failures"
  | "interventions"
  | `metrics:${string}`
  | `breakdown:${string}`;
export type SuccessPredicateDirection = "increase" | "decrease" | "at_least" | "at_most";
export type SuccessPredicateCompare = "vs_baseline" | "vs_best" | "window_end";
export type SuccessPredicate = {
  metric: SuccessPredicateMetric;
  direction: SuccessPredicateDirection;
  compare?: SuccessPredicateCompare;
  threshold?: number;
  min_rel_delta?: number;
  window?: number;
  require_adoption?: boolean;
};
export type PredicateEvaluation = {
  satisfied: boolean;
  metric: SuccessPredicateMetric;
  direction: SuccessPredicateDirection;
  compare: SuccessPredicateCompare;
  observed: number | null;
  anchor: number | null;
  abs_delta: number | null;
  rel_delta: number | null;
  adopted: boolean;
  reason: string;
};
export type ProvisionalComparison = {
  provisional: true;
  basis: "task_metric_no_agent_predicate";
  baseline_score: number | null;
  best_before: number | null;
  window_best_score: number | null;
  window_last_score: number | null;
  abs_delta_vs_baseline: number | null;
  rel_delta_vs_baseline: number | null;
  abs_delta_vs_best: number | null;
  rel_delta_vs_best: number | null;
  valid_units: number;
  total_units: number;
  interventions: number;
};
export type TrialOutcome = {
  unitId: number;
  valid: boolean;
  failures: number;
  score?: number | null;
  authoritative?: boolean;
  interventions?: number;
  invocations?: number;
  /** Successful calls the agent made itself, as opposed to ones a hook or workflow made for it. */
  invocationsManual?: number;
  reads?: number;
  shown?: boolean;
  componentError?: boolean;
  receiptMetrics?: Record<string, number>;
  publicBreakdown?: Record<string, number>;
  noisy?: boolean;
};
export type TrialState = Ref & {
  status: "trial" | "superseded" | "promoted" | "rolled_back" | "inconclusive";
  remaining: number;
  invalidStreak: number;
  baselineScore?: number;
  bestBefore?: number;
  baselineMetrics?: Record<string, number>;
  baselineBreakdown?: Record<string, number>;
  predicate?: SuccessPredicate;
  predicateEvaluation?: PredicateEvaluation;
  provisionalComparison?: ProvisionalComparison;
  fastReverted?: boolean;
  deltas: TrialOutcome[];
  advisoryObservation?: "observed_improved" | "observed_regressed" | "observed_neutral" | "no_intervention";
};

const PREDICATE_FIXED_METRICS = new Set<string>(["score", "valid_rate", "failures", "interventions"]);
const PREDICATE_PATH_RE = /^(metrics|breakdown):[A-Za-z0-9_.-]{1,64}$/;
const PREDICATE_DIRECTIONS = new Set<SuccessPredicateDirection>(["increase", "decrease", "at_least", "at_most"]);
const PREDICATE_COMPARES = new Set<SuccessPredicateCompare>(["vs_baseline", "vs_best", "window_end"]);

export function isValidPredicateMetric(metric: unknown): metric is SuccessPredicateMetric {
  if (typeof metric !== "string") return false;
  return PREDICATE_FIXED_METRICS.has(metric) || PREDICATE_PATH_RE.test(metric);
}

const round6 = (value: number): number => Number(value.toFixed(6));
const relRatio = (delta: number, anchor: number): number | null => (anchor !== 0 ? round6(delta / Math.abs(anchor)) : null);

export function normalizeSuccessPredicate(raw: unknown): SuccessPredicate | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("success_predicate must be an object");
  }
  const record = raw as Record<string, unknown>;
  const metric = record.metric as SuccessPredicateMetric;
  const direction = record.direction as SuccessPredicateDirection;
  if (!isValidPredicateMetric(metric)) {
    throw new Error(`success_predicate.metric must be one of: ${[...PREDICATE_FIXED_METRICS].join(", ")}, metrics:<key>, or breakdown:<key>`);
  }
  if (!PREDICATE_DIRECTIONS.has(direction)) {
    throw new Error(`success_predicate.direction must be one of: ${[...PREDICATE_DIRECTIONS].join(", ")}`);
  }
  if (metric === "failures" && (direction === "increase" || direction === "at_least")) {
    throw new Error("success_predicate for metric 'failures' must use direction 'decrease' or 'at_most'");
  }
  let compare: SuccessPredicateCompare | undefined;
  if (record.compare !== undefined && record.compare !== null) {
    if (!PREDICATE_COMPARES.has(record.compare as SuccessPredicateCompare)) {
      throw new Error(`success_predicate.compare must be one of: ${[...PREDICATE_COMPARES].join(", ")}`);
    }
    compare = record.compare as SuccessPredicateCompare;
  } else {
    const isBaselineMetric = metric === "score" || metric.startsWith("metrics:") || metric.startsWith("breakdown:");
    compare = isBaselineMetric && (direction === "increase" || direction === "decrease") ? "vs_baseline" : "window_end";
  }
  let threshold: number | undefined;
  if (record.threshold !== undefined && record.threshold !== null) {
    if (typeof record.threshold !== "number" || !Number.isFinite(record.threshold)) {
      throw new Error("success_predicate.threshold must be a finite number");
    }
    threshold = record.threshold;
  }
  let minRelDelta: number | undefined;
  if (record.min_rel_delta !== undefined && record.min_rel_delta !== null) {
    if (typeof record.min_rel_delta !== "number" || !Number.isFinite(record.min_rel_delta)) {
      throw new Error("success_predicate.min_rel_delta must be a finite number");
    }
    minRelDelta = record.min_rel_delta;
  }
  let window: number | undefined;
  if (record.window !== undefined && record.window !== null) {
    if (typeof record.window !== "number" || !Number.isFinite(record.window)) {
      throw new Error("success_predicate.window must be a finite number");
    }
    window = Math.min(10, Math.max(1, Math.floor(record.window)));
  }
  let requireAdoption: boolean | undefined;
  if (record.require_adoption !== undefined && record.require_adoption !== null) {
    if (typeof record.require_adoption !== "boolean") {
      throw new Error("success_predicate.require_adoption must be a boolean");
    }
    requireAdoption = record.require_adoption;
  }
  return {
    metric,
    direction,
    compare,
    ...(threshold !== undefined ? { threshold } : {}),
    ...(minRelDelta !== undefined ? { min_rel_delta: minRelDelta } : {}),
    ...(window !== undefined ? { window } : {}),
    ...(requireAdoption !== undefined ? { require_adoption: requireAdoption } : {}),
  };
}

export function buildProvisionalComparison(trial: TrialState): ProvisionalComparison {
  const auth = trial.deltas.filter(delta => delta.authoritative !== false);
  const valid = auth.filter(delta => delta.valid);
  const scores = valid.flatMap(delta => typeof delta.score === "number" && Number.isFinite(delta.score) ? [delta.score] : []);
  const baseline = typeof trial.baselineScore === "number" && Number.isFinite(trial.baselineScore) ? trial.baselineScore : null;
  const bestBefore = typeof trial.bestBefore === "number" && Number.isFinite(trial.bestBefore) ? trial.bestBefore : null;
  const windowBest = scores.length > 0 ? Math.max(...scores) : null;
  const windowLast = scores.length > 0 ? scores.at(-1)! : null;
  const absVsBaseline = windowBest !== null && baseline !== null ? round6(windowBest - baseline) : null;
  const absVsBest = windowBest !== null && bestBefore !== null ? round6(windowBest - bestBefore) : null;
  const interventions = trial.deltas.reduce((sum, delta) => sum + (delta.interventions ?? 0), 0);
  return {
    provisional: true,
    basis: "task_metric_no_agent_predicate",
    baseline_score: baseline,
    best_before: bestBefore,
    window_best_score: windowBest,
    window_last_score: windowLast,
    abs_delta_vs_baseline: absVsBaseline,
    rel_delta_vs_baseline: absVsBaseline !== null && baseline !== null ? relRatio(absVsBaseline, baseline) : null,
    abs_delta_vs_best: absVsBest,
    rel_delta_vs_best: absVsBest !== null && bestBefore !== null ? relRatio(absVsBest, bestBefore) : null,
    valid_units: valid.length,
    total_units: auth.length,
    interventions,
  };
}

export function evaluateSuccessPredicate(trial: TrialState): PredicateEvaluation {
  const predicate = trial.predicate;
  if (!predicate) throw new Error("trial has no declared success_predicate");
  const isBaselineMetric = predicate.metric === "score"
    || predicate.metric.startsWith("metrics:")
    || predicate.metric.startsWith("breakdown:");
  const compare: SuccessPredicateCompare = predicate.compare
    ?? (isBaselineMetric && (predicate.direction === "increase" || predicate.direction === "decrease") ? "vs_baseline" : "window_end");
  const isExecutableCarrier = trial.kind === "tool" || trial.kind === "subagent" || trial.kind === "orchestration";
  const adopted = isExecutableCarrier
    ? trial.deltas.some(delta => (delta.interventions ?? 0) > 0 || (delta.invocations ?? 0) > 0)
    : trial.deltas.some(delta => (delta.interventions ?? 0) > 0 || (delta.reads ?? 0) > 0 || delta.shown === true);
  const auth = trial.deltas.filter(delta => delta.authoritative !== false);
  const valid = auth.filter(delta => delta.valid);
  const scores = valid.flatMap(delta => typeof delta.score === "number" && Number.isFinite(delta.score) ? [delta.score] : []);
  const wantLow = predicate.direction === "decrease" || predicate.direction === "at_most";
  let observed: number | null = null;
  let anchor: number | null = null;
  if (predicate.metric === "score") {
    observed = scores.length > 0 ? (wantLow ? Math.min(...scores) : Math.max(...scores)) : null;
    anchor = compare === "vs_best"
      ? (typeof trial.bestBefore === "number" && Number.isFinite(trial.bestBefore) ? trial.bestBefore : (trial.baselineScore ?? null))
      : compare === "window_end"
        ? (predicate.threshold ?? null)
        : (typeof trial.baselineScore === "number" && Number.isFinite(trial.baselineScore) ? trial.baselineScore : null);
  } else if (predicate.metric.startsWith("metrics:") || predicate.metric.startsWith("breakdown:")) {
    const isBreakdown = predicate.metric.startsWith("breakdown:");
    const key = predicate.metric.slice(isBreakdown ? "breakdown:".length : "metrics:".length);
    const vals = valid.flatMap(delta => {
      const map = isBreakdown ? delta.publicBreakdown : delta.receiptMetrics;
      const v = map?.[key];
      return typeof v === "number" && Number.isFinite(v) ? [v] : [];
    });
    observed = vals.length > 0 ? (wantLow ? Math.min(...vals) : Math.max(...vals)) : null;
    const baseMap = isBreakdown ? trial.baselineBreakdown : trial.baselineMetrics;
    const baseVal = baseMap?.[key];
    anchor = compare === "window_end"
      ? (predicate.threshold ?? null)
      : (typeof baseVal === "number" && Number.isFinite(baseVal)
        ? baseVal
        : (vals.length >= 2 ? vals[0] : (predicate.threshold ?? null)));
  } else if (predicate.metric === "valid_rate") {
    observed = auth.length > 0 ? round6(valid.length / auth.length) : null;
    anchor = predicate.threshold ?? 1;
  } else if (predicate.metric === "failures") {
    observed = auth.reduce((sum, delta) => sum + (delta.failures ?? 0), 0);
    anchor = predicate.threshold ?? 0;
  } else if (predicate.metric === "interventions") {
    observed = trial.deltas.reduce((sum, delta) => sum + (delta.interventions ?? 0), 0);
    anchor = predicate.threshold ?? 1;
  }
  const absDelta = observed !== null && anchor !== null
    ? round6(predicate.direction === "decrease" ? (anchor - observed) : (observed - anchor))
    : null;
  const relDelta = absDelta !== null && anchor !== null ? relRatio(absDelta, anchor) : null;
  if (predicate.require_adoption === true && !adopted) {
    return {
      satisfied: false,
      metric: predicate.metric,
      direction: predicate.direction,
      compare,
      observed,
      anchor,
      abs_delta: absDelta,
      rel_delta: relDelta,
      adopted,
      reason: "not_adopted_in_window",
    };
  }
  let satisfied = false;
  let reason = "insufficient_authoritative_observations";
  if (predicate.direction === "increase" || predicate.direction === "decrease") {
    if (observed !== null && anchor !== null && absDelta !== null) {
      const minAbs = predicate.threshold ?? 0;
      const absOk = absDelta > minAbs;
      const relOk = predicate.min_rel_delta === undefined
        || (anchor !== 0 ? (relDelta !== null && relDelta >= predicate.min_rel_delta) : absDelta > 0);
      satisfied = absOk && relOk;
      reason = satisfied ? "predicate_satisfied" : "predicate_unsatisfied";
    }
  } else if (predicate.direction === "at_least") {
    const target = predicate.threshold ?? anchor;
    if (observed !== null && target !== null) {
      satisfied = observed >= target;
      reason = satisfied ? "predicate_satisfied" : "predicate_unsatisfied";
    }
  } else if (predicate.direction === "at_most") {
    const target = predicate.threshold ?? anchor;
    if (observed !== null && target !== null) {
      satisfied = observed <= target;
      reason = satisfied ? "predicate_satisfied" : "predicate_unsatisfied";
    }
  }
  return {
    satisfied,
    metric: predicate.metric,
    direction: predicate.direction,
    compare,
    observed,
    anchor,
    abs_delta: absDelta,
    rel_delta: relDelta,
    adopted,
    reason,
  };
}

export function trialTrackOf(kind: Component["kind"]): TrialTrack {
  if (kind === "tool") return "tool";
  if (kind === "orchestration") return "orchestration";
  if (kind === "prompt") return "prompt";
  return "other";
}

export class TrialController {
  private readonly slots = new Map<TrialTrack, TrialState>();
  private lastTrack?: TrialTrack;
  private readonly unused = new Map<string, number>();
  constructor(private readonly options: { window?: number; invalidStreak?: number; dormantAfter?: number; store?: LayeredComponents;
    advisoryOnly?: boolean; failFastOnError?: boolean } = {}) {}
  activate(ref: Ref, _unitId: number, options: {
    baselineScore?: number;
    bestBefore?: number;
    baselineMetrics?: Record<string, number>;
    baselineBreakdown?: Record<string, number>;
    predicate?: SuccessPredicate;
  } = {}): TrialState {
    const track = trialTrackOf(ref.kind);
    const existing = this.slots.get(track);
    const superseded = existing && existing.status === "trial" ? { ...existing, status: "superseded" as const } : undefined;
    if (superseded) this.options.store?.updateLineageVerdict(superseded.kind, superseded.name, superseded.version, "superseded");
    const next: TrialState = {
      ...ref,
      status: "trial" as const,
      remaining: options.predicate?.window ?? this.options.window ?? 3,
      invalidStreak: 0,
      baselineScore: options.baselineScore,
      ...(typeof options.bestBefore === "number" && Number.isFinite(options.bestBefore) ? { bestBefore: options.bestBefore } : {}),
      ...(options.baselineMetrics && Object.keys(options.baselineMetrics).length > 0 ? { baselineMetrics: { ...options.baselineMetrics } } : {}),
      ...(options.baselineBreakdown && Object.keys(options.baselineBreakdown).length > 0 ? { baselineBreakdown: { ...options.baselineBreakdown } } : {}),
      ...(options.predicate ? { predicate: options.predicate } : {}),
      deltas: [],
    };
    this.slots.set(track, next);
    this.lastTrack = track;
    this.options.store?.updateLineageVerdict(next.kind, next.name, next.version, "trial");
    return superseded ?? next;
  }
  current(track?: TrialTrack): TrialState | undefined {
    if (track) {
      const slot = this.slots.get(track);
      return slot ? { ...slot, deltas: [...slot.deltas] } : undefined;
    }
    const last = this.lastTrack ? this.slots.get(this.lastTrack) : undefined;
    if (last && last.status === "trial") return { ...last, deltas: [...last.deltas] };
    const active = [...this.slots.values()].filter(slot => slot.status === "trial").at(-1);
    const selected = active ?? last ?? [...this.slots.values()].at(-1);
    return selected ? { ...selected, deltas: [...selected.deltas] } : undefined;
  }
  all(): TrialState[] {
    return [...this.slots.values()].map(slot => ({ ...slot, deltas: [...slot.deltas] }));
  }
  exportTrials(): TrialState[] {
    return this.all();
  }
  hydrate(state?: TrialState | TrialState[]) {
    this.slots.clear();
    this.lastTrack = undefined;
    const list = Array.isArray(state) ? state : state ? [state] : [];
    for (const item of list) {
      const track = trialTrackOf(item.kind);
      this.slots.set(track, structuredClone(item));
      this.lastTrack = track;
    }
  }
  private resolveActiveTrack(track?: TrialTrack): TrialTrack | undefined {
    if (track) return track;
    if (this.lastTrack && this.slots.get(this.lastTrack)?.status === "trial") return this.lastTrack;
    return [...this.slots.entries()].find(([, slot]) => slot.status === "trial")?.[0];
  }
  record(outcome: TrialOutcome, track?: TrialTrack): { trial: TrialState; verdict?: TrialState["status"] } {
    const targetTrack = this.resolveActiveTrack(track);
    const active = targetTrack ? this.slots.get(targetTrack) : undefined;
    if (!targetTrack || !active || active.status !== "trial") throw new Error("no active trial");
    const invalidStreak = outcome.authoritative === false ? active.invalidStreak : outcome.valid ? 0 : active.invalidStreak + 1;
    const hasPredicate = Boolean(active.predicate);
    const trial: TrialState = {
      ...active,
      remaining: active.remaining - ((hasPredicate || this.options.advisoryOnly) && outcome.authoritative === false ? 0 : 1),
      invalidStreak,
      deltas: [...active.deltas, outcome],
    };
    if (this.options.failFastOnError === true && outcome.componentError === true && !outcome.valid) {
      const updated: TrialState = { ...trial, status: "rolled_back", fastReverted: true };
      this.slots.set(targetTrack, updated);
      if (this.options.store) {
        this.options.store.updateLineageVerdict(trial.kind, trial.name, trial.version, "rolled_back");
        const parent = this.options.store.lineageFor(trial.kind, trial.name).find(entry => entry.version === trial.version)?.parent_version;
        const head = this.options.store.current(trial.kind, trial.name);
        if (head?.version === trial.version && head.hash === trial.hash) {
          if (parent) this.options.store.reflect("restore", trial.kind, trial.name, undefined, "", parent);
          else this.options.store.reflect("retire", trial.kind, trial.name);
        }
      }
      return { trial: { ...updated, deltas: [...updated.deltas] }, verdict: "rolled_back" };
    }
    if (hasPredicate) {
      let verdict: TrialState["status"] | undefined;
      let predicateEvaluation: PredicateEvaluation | undefined;
      if (trial.remaining <= 0) {
        predicateEvaluation = evaluateSuccessPredicate(trial);
        verdict = predicateEvaluation.satisfied ? "promoted" : "rolled_back";
      }
      const updated: TrialState = verdict
        ? { ...trial, status: verdict, ...(predicateEvaluation ? { predicateEvaluation } : {}) }
        : trial;
      this.slots.set(targetTrack, updated);
      if (verdict && this.options.store) {
        this.options.store.updateLineageVerdict(trial.kind, trial.name, trial.version, verdict);
        const parent = this.options.store.lineageFor(trial.kind, trial.name).find(entry => entry.version === trial.version)?.parent_version;
        const head = this.options.store.current(trial.kind, trial.name);
        if (verdict === "rolled_back" && head?.version === trial.version && head.hash === trial.hash) {
          if (parent) this.options.store.reflect("restore", trial.kind, trial.name, undefined, "", parent);
          else this.options.store.reflect("retire", trial.kind, trial.name);
        } else if (verdict === "promoted" && head?.version === trial.version && head.hash === trial.hash) {
          this.options.store.markStatus(trial.kind, trial.name, "active");
        }
      }
      return { trial: { ...updated, deltas: [...updated.deltas] }, ...(verdict ? { verdict } : {}) };
    }
    const valid = trial.deltas.filter(delta => delta.authoritative !== false && delta.valid);
    const scores = valid.flatMap(delta => typeof delta.score === "number" && Number.isFinite(delta.score) ? [delta.score] : []);
    const improved = trial.baselineScore !== undefined && scores.length > 0 && Math.max(...scores) > trial.baselineScore;
    const regressed = trial.baselineScore !== undefined && scores.length > 0 && Math.max(...scores) < trial.baselineScore;
    const shouldRollback = invalidStreak >= (this.options.invalidStreak ?? 2);
    // Promotion used to require `interventions > 0`, which the manual call path never produces
    // (host_pi hardcodes intervened:false there), so a tool the agent called itself could not be
    // promoted however well it worked. Adoption is now the same notion evaluateSuccessPredicate
    // already uses: the agent's own successful call for an executable carrier, a read for a passive
    // one. Exposure stays excluded — being shown is not being used (G-ATTR).
    const adopted = trial.deltas.some(delta => (delta.interventions ?? 0) > 0
      || (delta.invocationsManual ?? 0) > 0
      || (trial.kind !== "tool" && trial.kind !== "subagent" && trial.kind !== "orchestration" && (delta.reads ?? 0) > 0));
    const verdict: TrialState["status"] | undefined = this.options.advisoryOnly
      ? trial.remaining <= 0 ? "inconclusive" : undefined
      : shouldRollback || trial.remaining <= 0 && regressed ? "rolled_back" : trial.remaining <= 0
      ? adopted && valid.length > 0
        && (trial.baselineScore === undefined || (trial.kind === "prompt" || trial.kind === "orchestration" ? improved : scores.length > 0))
        ? "promoted" : "inconclusive" : undefined;
    const advisoryObservation: TrialState["advisoryObservation"] = this.options.advisoryOnly && verdict === "inconclusive"
      ? (valid.every(delta => (delta.interventions ?? 0) <= 0)
        ? "no_intervention"
        : trial.baselineScore !== undefined && scores.length > 0
          ? Math.max(...scores) > trial.baselineScore ? "observed_improved"
            : Math.max(...scores) < trial.baselineScore ? "observed_regressed" : "observed_neutral"
          : valid.length > 0 ? "observed_neutral" : undefined)
      : undefined;
    const provisionalComparison: ProvisionalComparison | undefined = this.options.advisoryOnly && verdict === "inconclusive"
      ? buildProvisionalComparison(trial)
      : undefined;
    const updated: TrialState = verdict
      ? {
          ...trial,
          status: verdict,
          ...(advisoryObservation ? { advisoryObservation } : {}),
          ...(provisionalComparison ? { provisionalComparison } : {}),
        }
      : trial;
    this.slots.set(targetTrack, updated);
    if (verdict && this.options.store) {
      this.options.store.updateLineageVerdict(trial.kind, trial.name, trial.version, verdict);
      if (this.options.advisoryOnly) return { trial: { ...updated, deltas: [...updated.deltas] }, verdict };
      const parent = this.options.store.lineageFor(trial.kind, trial.name).find(entry => entry.version === trial.version)?.parent_version;
      const head = this.options.store.current(trial.kind, trial.name);
      if (verdict === "rolled_back" && head?.version === trial.version && head.hash === trial.hash) {
        if (parent) this.options.store.reflect("restore", trial.kind, trial.name, undefined, "", parent);
        else this.options.store.reflect("retire", trial.kind, trial.name);
      } else if (verdict === "inconclusive" && head?.version === trial.version && head.hash === trial.hash) {
        this.options.store.markStatus(trial.kind, trial.name, "probation");
      } else if (verdict === "promoted" && head?.version === trial.version && head.hash === trial.hash) {
        this.options.store.markStatus(trial.kind, trial.name, "active");
      }
    }
    return { trial: { ...updated, deltas: [...updated.deltas] }, ...(verdict ? { verdict } : {}) };
  }
  recordAll(outcomeFor: (trial: TrialState) => TrialOutcome): Array<{ trial: TrialState; verdict?: TrialState["status"] }> {
    const results: Array<{ trial: TrialState; verdict?: TrialState["status"] }> = [];
    for (const [track, slot] of [...this.slots.entries()]) {
      if (slot.status !== "trial") continue;
      results.push(this.record(outcomeFor({ ...slot, deltas: [...slot.deltas] }), track));
    }
    return results;
  }
  observeOnDemand(ref: Ref, observation: { shown: boolean; used: boolean }): { status: "active" | "dormant" } {
    const head = this.options.store?.current(ref.kind, ref.name);
    if (this.options.store && (!head || head.version !== ref.version || head.hash !== ref.hash))
      return { status: "active" };
    const key = `${ref.kind}/${ref.name}`;
    const prev = this.unused.get(key) ?? 0;
    const count = observation.used ? 0 : observation.shown ? prev + 1 : prev;
    if (count > 0) this.unused.set(key, count);
    else this.unused.delete(key);
    const status = count >= (this.options.dormantAfter ?? 3) ? "dormant" : "active";
    if (status === "dormant" && !this.options.advisoryOnly && head?.version === ref.version && head.hash === ref.hash)
      this.options.store!.markStatus(ref.kind, ref.name, "dormant");
    return { status };
  }
  exportUnused(): Record<string, number> {
    return Object.fromEntries([...this.unused.entries()].filter(([, count]) => count > 0));
  }
  hydrateUnused(saved?: Record<string, number>): void {
    this.unused.clear();
    for (const [key, value] of Object.entries(saved ?? {})) {
      if (typeof value === "number" && Number.isFinite(value) && value > 0)
        this.unused.set(key, Math.trunc(value));
    }
  }
  resetUnused(kind: Component["kind"], name: string): void {
    this.unused.delete(`${kind}/${name}`);
  }
}
