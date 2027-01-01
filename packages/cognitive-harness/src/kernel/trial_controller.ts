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
  /** Legacy single knob. It used to serve as the comparison anchor AND the minimum improvement at
   *  once, which made non-negative counters unsatisfiable (`failures decrease threshold=1` demanded a
   *  reduction strictly greater than 1 from an anchor of 1). It is now read as `target` alone. */
  threshold?: number;
  /** The absolute line the observation must reach. */
  target?: number;
  /** The minimum improvement over the anchor. Orthogonal to `target`: one says "at least this good",
   *  the other says "at least this much better than before". */
  min_delta?: number;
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
  valid_observations?: number;
  verdict_observations?: number;
  anchor: number | null;
  /** How many prior observations the anchor was built from. Equal to the number of window
   *  observations `observed` used, or 0 when there was no baseline to compare against. */
  anchor_observations?: number;
  target: number | null;
  min_delta: number | null;
  abs_delta: number | null;
  rel_delta: number | null;
  adopted: boolean;
  /** The evidence needed to judge was absent, which is not the same as judging against. A caller must
   *  not roll a component back on this: it never got its test. */
  inconclusive: boolean;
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
  /** Successful calls the host made because the component is installed, not because anything chose to call it. */
  invocationsStanding?: number;
  reads?: number;
  shown?: boolean;
  componentError?: boolean;
  receiptMetrics?: Record<string, number>;
  publicBreakdown?: Record<string, number>;
  noisy?: boolean;
  duplicate?: boolean;
  infraError?: boolean;
  submitted?: boolean;
  evaluated?: boolean;
};
export type TrialState = Ref & {
  status: "trial" | "superseded" | "promoted" | "rolled_back" | "inconclusive";
  remaining: number;
  invalidStreak: number;
  baselineScore?: number;
  /** Prior valid scores in order. The anchor is built from the tail of this, sized to the window, so
   *  that both sides of the comparison are the same statistic over the same number of samples. */
  baselineScores?: number[];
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

// The one statement of what a predicate may say. The host advertises this set to the model; a field
// present in only one of the two is a bar the agent can declare and the kernel will never apply.
export const SUCCESS_PREDICATE_FIELDS = ["metric", "direction", "compare", "threshold", "target",
  "min_delta", "min_rel_delta", "window", "require_adoption"] as const;

export function normalizeSuccessPredicate(raw: unknown): SuccessPredicate | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("success_predicate must be an object");
  }
  const record = raw as Record<string, unknown>;
  const unknown = Object.keys(record).filter(key => !(SUCCESS_PREDICATE_FIELDS as readonly string[]).includes(key));
  if (unknown.length > 0) {
    throw new Error(`success_predicate has unknown field(s): ${unknown.join(", ")}; allowed: ${SUCCESS_PREDICATE_FIELDS.join(", ")}`);
  }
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
  for (const field of ["target", "min_delta"] as const) {
    if (record[field] !== undefined && record[field] !== null
      && (typeof record[field] !== "number" || !Number.isFinite(record[field] as number))) {
      throw new Error(`success_predicate.${field} must be a finite number`);
    }
  }
  const target = record.target as number | undefined ?? undefined;
  const minDelta = record.min_delta as number | undefined ?? undefined;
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
    ...(target !== undefined ? { target } : {}),
    ...(minDelta !== undefined ? { min_delta: minDelta } : {}),
    ...(minRelDelta !== undefined ? { min_rel_delta: minRelDelta } : {}),
    ...(window !== undefined ? { window } : {}),
    ...(requireAdoption !== undefined ? { require_adoption: requireAdoption } : {}),
  };
}

// A verdict is a row that actually judged the trialed component's content: authoritative, and
// not a duplicate, an infra error, an unsubmitted unit, or one nothing was evaluated for.
export function isVerdictObservation(outcome: TrialOutcome): boolean {
  return outcome.authoritative !== false
    && outcome.duplicate !== true
    && outcome.infraError !== true
    && outcome.submitted !== false
    && outcome.evaluated !== false;
}

export function buildProvisionalComparison(trial: TrialState): ProvisionalComparison {
  const auth = trial.deltas.filter(isVerdictObservation);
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
  const auth = trial.deltas.filter(isVerdictObservation);
  const valid = auth.filter(delta => delta.valid);
  const scores = valid.flatMap(delta => typeof delta.score === "number" && Number.isFinite(delta.score) ? [delta.score] : []);
  const wantLow = predicate.direction === "decrease" || predicate.direction === "at_most";
  // Three orthogonal inputs where there used to be one `threshold` doing two jobs (J0):
  //   anchor    — what the observation is compared against (a baseline or a previous best)
  //   target    — the absolute line it must reach
  //   minDelta  — how much better than the anchor it must be
  const target = predicate.target ?? predicate.threshold ?? null;
  const minDelta = predicate.min_delta ?? null;
  // window_end asks whether the component still holds at the end of its window, so it reads the last
  // observation. Taking Math.max let a trial that scored 3 then 1 pass `at_least 2` on the 3.
  const pick = (values: number[]) => values.length === 0 ? null
    : compare === "window_end" ? values[values.length - 1]
    : wantLow ? Math.min(...values) : Math.max(...values);
  // `pick` takes an extremum, and an extremum's expectation grows with how many samples it is taken
  // over. Scoring it against a single prior observation is therefore biased before any effect
  // exists: at zero effect the window wins with probability n/(n+1) — measured 74.6% at n=3 and
  // 91.1% at n=10. Equal-sized samples make it exactly 1/2 for any continuous distribution, since
  // the overall maximum is equally likely to fall on either side. That argument needs no sigma.
  const priorScores = (trial.baselineScores
    ?? (typeof trial.baselineScore === "number" ? [trial.baselineScore] : []))
    .filter(value => typeof value === "number" && Number.isFinite(value));
  let observed: number | null = null;
  let anchor: number | null = null;
  let anchorObservations: number | undefined;
  if (predicate.metric === "score") {
    if (compare === "vs_baseline") {
      const matched = Math.min(scores.length, priorScores.length);
      anchorObservations = matched;
      // matched === 0 leaves the anchor absent rather than the observation, so a predicate carrying
      // an absolute target is still judged on it when no baseline exists.
      observed = matched > 0 ? pick(scores.slice(-matched)) : pick(scores);
      anchor = matched > 0 ? pick(priorScores.slice(-matched)) : null;
    } else {
      observed = pick(scores);
      // vs_best anchors on the all-time best, which is conservative in the other direction: it is a
      // maximum over more samples than the window, never fewer.
      anchor = compare === "vs_best"
        ? (typeof trial.bestBefore === "number" && Number.isFinite(trial.bestBefore) ? trial.bestBefore : (trial.baselineScore ?? null))
        : null;
    }
  } else if (predicate.metric.startsWith("metrics:") || predicate.metric.startsWith("breakdown:")) {
    const isBreakdown = predicate.metric.startsWith("breakdown:");
    const key = predicate.metric.slice(isBreakdown ? "breakdown:".length : "metrics:".length);
    const vals = valid.flatMap(delta => {
      const map = isBreakdown ? delta.publicBreakdown : delta.receiptMetrics;
      const v = map?.[key];
      return typeof v === "number" && Number.isFinite(v) ? [v] : [];
    });
    observed = pick(vals);
    const baseMap = isBreakdown ? trial.baselineBreakdown : trial.baselineMetrics;
    const baseVal = baseMap?.[key];
    anchor = compare === "window_end"
      ? null
      : (typeof baseVal === "number" && Number.isFinite(baseVal)
        ? baseVal
        : (vals.length >= 2 ? vals[0] : null));
  } else if (predicate.metric === "valid_rate") {
    observed = auth.length > 0 ? round6(valid.length / auth.length) : null;
  } else if (predicate.metric === "failures") {
    // Counting metrics have no baseline to anchor against; the declared line is a target.
    observed = auth.length > 0 ? auth.reduce((sum, delta) => sum + (delta.failures ?? 0), 0) : null;
  } else if (predicate.metric === "interventions") {
    observed = trial.deltas.length > 0 ? trial.deltas.reduce((sum, delta) => sum + (delta.interventions ?? 0), 0) : null;
  }
  const countingMetric = predicate.metric === "valid_rate" || predicate.metric === "failures" || predicate.metric === "interventions";
  const effectiveTarget = target ?? (countingMetric
    ? (predicate.metric === "valid_rate" ? 1 : predicate.metric === "failures" ? 0 : 1)
    : null);
  const absDelta = observed !== null && anchor !== null
    ? round6(predicate.direction === "decrease" ? (anchor - observed) : (observed - anchor))
    : null;
  const relDelta = absDelta !== null && anchor !== null ? relRatio(absDelta, anchor) : null;
  const base = {
    metric: predicate.metric,
    direction: predicate.direction,
    compare,
    observed,
    anchor,
    ...(anchorObservations !== undefined ? { anchor_observations: anchorObservations } : {}),
    target: effectiveTarget,
    min_delta: minDelta,
    abs_delta: absDelta,
    rel_delta: relDelta,
    adopted,
    ...(predicate.metric === "valid_rate" ? { valid_observations: valid.length, verdict_observations: auth.length } : {}),
  };
  if (predicate.require_adoption === true && !adopted) {
    // Declared and not met: a judgement, not missing evidence.
    return { ...base, satisfied: false, inconclusive: false, reason: "not_adopted_in_window" };
  }
  let satisfied = false;
  let failReason = "predicate_unsatisfied";
  if (observed === null) {
    return { ...base, satisfied: false, inconclusive: true, reason: "insufficient_authoritative_observations" };
  }
  if (predicate.direction === "increase" || predicate.direction === "decrease") {
    // "it went up at all" is not a falsifiable claim: with a fair anchor it is a coin flip at zero
    // effect, so promoting on it registers noise as learning. Pre-registration only binds when the
    // predicate names a magnitude, so one that names none is left unjudged instead of promoted.
    if (minDelta === null && predicate.min_rel_delta === undefined && effectiveTarget === null) {
      return { ...base, satisfied: false, inconclusive: true, reason: "no_declared_bar" };
    }
    if (anchor !== null && absDelta !== null) {
      // minDelta unset means "must actually move in the declared direction"; set, it is the bar.
      const absOk = minDelta !== null ? absDelta >= minDelta : absDelta > 0;
      const relOk = predicate.min_rel_delta === undefined
        || (anchor !== 0 ? (relDelta !== null && relDelta >= predicate.min_rel_delta) : absDelta > 0);
      // target composes with the anchor-delta test rather than replacing it: an agent can demand both
      // "better than the anchor" and "at least this absolute line" at once.
      const targetOk = effectiveTarget === null
        || (predicate.direction === "decrease" ? observed <= effectiveTarget : observed >= effectiveTarget);
      satisfied = absOk && relOk && targetOk;
      failReason = !targetOk ? "target_not_reached" : "predicate_unsatisfied";
    } else if (effectiveTarget !== null) {
      // No anchor to improve on — a counting metric, or window_end. The declared line still decides.
      satisfied = predicate.direction === "decrease" ? observed <= effectiveTarget : observed >= effectiveTarget;
    } else {
      return { ...base, satisfied: false, inconclusive: true, reason: "no_anchor_or_target" };
    }
  } else {
    const line = effectiveTarget ?? anchor;
    if (line === null) {
      return { ...base, satisfied: false, inconclusive: true, reason: "no_anchor_or_target" };
    }
    satisfied = predicate.direction === "at_least" ? observed >= line : observed <= line;
  }
  return { ...base, satisfied, inconclusive: false,
    reason: satisfied ? "predicate_satisfied" : failReason };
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
    baselineScores?: number[];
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
      ...(options.baselineScores?.length ? { baselineScores: [...options.baselineScores] } : {}),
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
    const isVerdict = isVerdictObservation(outcome);
    const invalidStreak = !isVerdict ? active.invalidStreak : outcome.valid ? 0 : active.invalidStreak + 1;
    const hasPredicate = Boolean(active.predicate);
    const trial: TrialState = {
      ...active,
      remaining: active.remaining - ((hasPredicate || this.options.advisoryOnly) && !isVerdict ? 0 : 1),
      invalidStreak,
      deltas: [...active.deltas, outcome],
    };
    // Not isVerdictObservation: a crash observed during a duplicate or unscored unit is still the
    // component crashing. Only infra failure breaks the link between the crash and the component.
    if (this.options.failFastOnError === true && outcome.componentError === true && !outcome.valid
      && outcome.infraError !== true) {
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
        // Missing evidence is not a failed test: rolling back here banned the component's hash for a
        // verdict it never received (J0).
        verdict = predicateEvaluation.satisfied ? "promoted"
          : predicateEvaluation.inconclusive ? "inconclusive" : "rolled_back";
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
    const valid = trial.deltas.filter(delta => isVerdictObservation(delta) && delta.valid);
    const scores = valid.flatMap(delta => typeof delta.score === "number" && Number.isFinite(delta.score) ? [delta.score] : []);
    const improved = trial.baselineScore !== undefined && scores.length > 0 && Math.max(...scores) > trial.baselineScore;
    const regressed = trial.baselineScore !== undefined && scores.length > 0 && Math.max(...scores) < trial.baselineScore;
    const shouldRollback = invalidStreak >= (this.options.invalidStreak ?? 2);
    // Promotion used to require `interventions > 0`, which the manual call path never produces
    // (host_pi hardcodes intervened:false there), so a tool the agent called itself could not be
    // promoted however well it worked. Adoption is now the same notion evaluateSuccessPredicate
    // already uses: the agent's own successful call for an executable carrier, a read for a passive
    // one. Exposure stays excluded — being shown is not being used (G-ATTR). An automatic carrier
    // is never called by the agent, so for it adoption is the standing call the host makes because
    // the component is installed; a workflow's call to a tool is not standing and does not count.
    const adopted = trial.deltas.some(delta => (delta.interventions ?? 0) > 0
      || (delta.invocationsManual ?? 0) > 0
      || (delta.invocationsStanding ?? 0) > 0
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
    // A lease lapses on an invocation fact, not on a score. `advisoryOnly` withholds verdict
    // authority while outcomes are unverified, which is no reason to hold a lease open.
    if (status === "dormant" && head?.version === ref.version && head.hash === ref.hash)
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
