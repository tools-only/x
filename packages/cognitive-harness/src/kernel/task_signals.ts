/** Pure receipt-derived signal helpers shared by the TASK projection, the Decision Brief,
 *  the ADAPT dossier and scheduler consumers.
 *
 * Every fact here is mechanically derivable from evaluator receipts. Missing scope is its
 * own `unknown` comparability group and is never compared with a scoped group. */
import { settlementOf } from "./unit_settlement.ts";

export type ReceiptLike = Record<string, unknown>;

export const finiteNumber = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

export const roundFinite = (value: number, digits = 6): number => Number(value.toFixed(digits));

const text = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value.trim() : undefined;

const nestedMetrics = (receipt: ReceiptLike): ReceiptLike => {
  const metrics = receipt.metrics;
  return metrics && typeof metrics === "object" && !Array.isArray(metrics) ? metrics as ReceiptLike : {};
};

/** Adapter-defined comparison scope (e.g. "public-set@v1"); absent means `unknown`. */
export const receiptScope = (receipt: ReceiptLike): string =>
  text(receipt.scope) ?? text(nestedMetrics(receipt).scope) ?? "unknown";

/** Metric definition paired with the scope in the comparability key. */
export const receiptMetricDefinition = (receipt: ReceiptLike): string =>
  text(receipt.metric_definition) ?? text(nestedMetrics(receipt).metric_definition)
  ?? text(receipt.metric) ?? text(nestedMetrics(receipt).metric) ?? "score";

export const receiptEvaluatorVersion = (receipt: ReceiptLike): string =>
  text(receipt.evaluator_version) ?? text(nestedMetrics(receipt).evaluator_version) ?? "unknown";

/** Comparable only when scope, metric definition and evaluator version all agree. */
export const receiptScopeKey = (receipt: ReceiptLike): string =>
  JSON.stringify([receiptScope(receipt), receiptMetricDefinition(receipt), receiptEvaluatorVersion(receipt)]);

export const receiptScore = (receipt: ReceiptLike): number | undefined => finiteNumber(receipt.score);

/** A valid, non-duplicate receipt carrying a finite score: the only record that can hold `best`. */
export const isScoredValidReceipt = (receipt: ReceiptLike): boolean => {
  if (receiptScore(receipt) === undefined) return false;
  const settlement = settlementOf(receipt);
  return settlement.settled && settlement.valid && !settlement.duplicate;
};

export const receiptRef = (receipt: ReceiptLike): string | undefined =>
  text(receipt.sha256) ?? text(receipt.action_id);

/** A receipt that merely replayed a cached result is not a new attempt or new evidence. */
export const isCacheHitReceipt = (receipt: ReceiptLike): boolean =>
  receipt.cache_hit === true
  || receipt.from_cache === true
  || receipt.source === "cache"
  || receipt.evaluation_source === "cache"
  || receipt.decision === "cache_hit"
  || receipt.status === "cache_hit";

/** Only the explicitly declared `public_breakdown` object counts as a component breakdown.
 *  Never fall back to scanning arbitrary numeric fields on the receipt (elapsed_ms etc.). */
export function extractPublicBreakdown(receipt: unknown): Record<string, number> | undefined {
  if (!receipt || typeof receipt !== "object" || Array.isArray(receipt)) return undefined;
  const raw = (receipt as ReceiptLike).public_breakdown;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const entries = Object.entries(raw as Record<string, unknown>)
    .filter((entry): entry is [string, number] => typeof entry[1] === "number" && Number.isFinite(entry[1]));
  return entries.length ? Object.fromEntries(entries.slice(0, 12)) : undefined;
}

/** Per-metric `latest - best` for keys present on both sides; only meaningful within one scope. */
export function breakdownDifference(
  latest: Record<string, number> | undefined,
  best: Record<string, number> | undefined,
): Record<string, number> | undefined {
  if (!latest || !best) return undefined;
  const out: Record<string, number> = {};
  for (const [key, value] of Object.entries(latest).slice(0, 8)) {
    if (!(key in best)) continue;
    out[key] = roundFinite(value - best[key]);
  }
  return Object.keys(out).length ? out : undefined;
}

export type ScoredReceiptEntry = {
  receipt: ReceiptLike;
  index: number;
  score: number;
  scopeKey: string;
};

export type ScoreSummary = {
  scored: ScoredReceiptEntry[];
  scopeBests: Map<string, ScoredReceiptEntry>;
  best?: ScoredReceiptEntry;
  latest?: ReceiptLike;
  latestIndex: number;
  latestScore?: number;
  latestScopeKey?: string;
  latestValidScored: boolean;
  comparable: boolean;
  deltaVsBest?: number;
  latestIsBest: boolean;
};

export type ImprovementOutcome = "improved" | "no_improvement" | "unscored";
export type ImprovementComparator = "evaluator_verdict" | "parent" | "prior_best" | "none";

export type ReceiptEvaluation = {
  /** true/false only when a comparable improvement verdict exists; undefined otherwise. */
  improved?: boolean;
  outcome: ImprovementOutcome;
  comparable: boolean;
  comparator: ImprovementComparator;
  scope: string;
  cacheHit: boolean;
};

/** Three-valued improvement judgment for one receipt.
 *
 * - invalid / error / duplicate / cache hit: no new evaluation, undefined (recorded separately).
 * - explicit boolean `improved` on a valid receipt: that verdict.
 * - explicit `delta_vs_parent`: comparison against a comparable parent.
 * - finite score with a same-scope prior valid scored receipt: `score > prior best`.
 * - otherwise (including a first score with no baseline): undefined — no comparable object. */
export function evaluateReceipt(receipt: ReceiptLike, priorReceipts: unknown[] = []): ReceiptEvaluation {
  const scope = receiptScope(receipt);
  const cacheHit = isCacheHitReceipt(receipt);
  if (cacheHit) {
    return { outcome: "unscored", comparable: false, comparator: "none", scope, cacheHit: true };
  }
  const settlement = settlementOf(receipt);
  if (!settlement.settled || !settlement.valid || settlement.duplicate) {
    return { outcome: "unscored", comparable: false, comparator: "none", scope, cacheHit: false };
  }
  if (typeof receipt.improved === "boolean") {
    const improved = receipt.improved === true;
    return { improved, outcome: improved ? "improved" : "no_improvement", comparable: true,
      comparator: "evaluator_verdict", scope, cacheHit: false };
  }
  const parentDelta = finiteNumber(receipt.delta_vs_parent);
  const parentScope = text(receipt.parent_scope);
  if (parentDelta !== undefined && (!parentScope || parentScope === scope)) {
    const improved = parentDelta > 0;
    return { improved, outcome: improved ? "improved" : "no_improvement", comparable: true,
      comparator: "parent", scope, cacheHit: false };
  }
  const score = receiptScore(receipt);
  if (score === undefined) {
    return { outcome: "unscored", comparable: false, comparator: "none", scope, cacheHit: false };
  }
  const key = receiptScopeKey(receipt);
  let priorBest: number | undefined;
  for (const raw of priorReceipts) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const prior = raw as ReceiptLike;
    if (prior === receipt || isCacheHitReceipt(prior)) continue;
    if (!isScoredValidReceipt(prior) || receiptScopeKey(prior) !== key) continue;
    const priorScore = receiptScore(prior)!;
    if (priorBest === undefined || priorScore > priorBest) priorBest = priorScore;
  }
  if (priorBest === undefined) {
    return { outcome: "unscored", comparable: false, comparator: "none", scope, cacheHit: false };
  }
  const improved = score > priorBest;
  return { improved, outcome: improved ? "improved" : "no_improvement", comparable: true,
    comparator: "prior_best", scope, cacheHit: false };
}

export type MeasureDirection = "min" | "max" | "target";

export type ReceiptMeasure = {
  value: number;
  reference?: number;
  direction?: MeasureDirection;
  gap?: number;
  weight?: number;
};

export type NormalizedMeasure = ReceiptMeasure & {
  /** latest value minus the best observed value for this metric in the same scope (0 when latest is best). */
  delta_vs_best?: number;
};

export type MeasuresSummary = {
  scope: string;
  source?: string;
  comparable: boolean;
  notable: boolean;
  regressions: string[];
  improvements: string[];
  metrics: Record<string, NormalizedMeasure>;
};

/** Optional adapter/evaluator-declared measures on an existing receipt. Invalid entries are dropped. */
export function extractReceiptMeasures(receipt: unknown): Record<string, ReceiptMeasure> | undefined {
  if (!receipt || typeof receipt !== "object" || Array.isArray(receipt)) return undefined;
  const raw = (receipt as ReceiptLike).measures;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, ReceiptMeasure> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>).slice(0, 8)) {
    const name = key.trim();
    if (!name || !value || typeof value !== "object" || Array.isArray(value)) continue;
    const m = value as Record<string, unknown>;
    const val = finiteNumber(m.value);
    if (val === undefined) continue;
    const reference = finiteNumber(m.reference);
    const gap = finiteNumber(m.gap);
    const weight = finiteNumber(m.weight);
    const direction = m.direction === "min" || m.direction === "max" || m.direction === "target" ? m.direction : undefined;
    out[name] = {
      value: val,
      ...(reference !== undefined ? { reference } : {}),
      ...(direction ? { direction } : {}),
      ...(gap !== undefined ? { gap } : {}),
      ...(weight !== undefined ? { weight } : {}),
    };
  }
  return Object.keys(out).length ? out : undefined;
}

/** Adapter-normalized gap when present; otherwise a mechanical gap only with an explicit direction
 *  and reference. Without a direction no gap or relative difference is invented (reference 0 is safe). */
export function measureGap(measure: ReceiptMeasure): number | undefined {
  if (measure.gap !== undefined) return measure.gap;
  if (!measure.direction || measure.reference === undefined) return undefined;
  if (measure.direction === "target") return roundFinite(Math.abs(measure.value - measure.reference));
  if (measure.direction === "min") return roundFinite(measure.value - measure.reference);
  return roundFinite(measure.reference - measure.value);
}

const betterMetric = (direction: MeasureDirection, left: { value: number; gap?: number }, right: { value: number; gap?: number }): boolean => {
  if (direction === "min") return left.value < right.value;
  if (direction === "max") return left.value > right.value;
  if (left.gap !== undefined && right.gap !== undefined) return left.gap < right.gap;
  return false;
};

/** Display-only per-metric summary for the latest valid receipt carrying `measures`.
 *  Core never sums weights or picks a "main bottleneck"; metrics with different receipt scope
 *  are never compared. */
export function summarizeReceiptMeasures(receipts: unknown[]): MeasuresSummary | undefined {
  const measured: Array<{ receipt: ReceiptLike; scopeKey: string; measures: Record<string, ReceiptMeasure> }> = [];
  for (const raw of receipts) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const receipt = raw as ReceiptLike;
    if (isCacheHitReceipt(receipt)) continue;
    const settlement = settlementOf(receipt);
    if (!settlement.settled || !settlement.valid || settlement.duplicate) continue;
    const measures = extractReceiptMeasures(receipt);
    if (!measures) continue;
    measured.push({ receipt, scopeKey: receiptScopeKey(receipt), measures });
  }
  const latestEntry = measured.at(-1);
  if (!latestEntry) return undefined;
  const sameScope = measured.filter(entry => entry.scopeKey === latestEntry.scopeKey);
  const priorSameScope = sameScope.filter(entry => entry !== latestEntry);
  const metrics: Record<string, NormalizedMeasure> = {};
  const regressions: string[] = [];
  const improvements: string[] = [];
  for (const [key, measure] of Object.entries(latestEntry.measures)) {
    const gap = measureGap(measure);
    const normalized: NormalizedMeasure = {
      value: measure.value,
      ...(measure.reference !== undefined ? { reference: measure.reference } : {}),
      ...(measure.direction ? { direction: measure.direction } : {}),
      ...(gap !== undefined ? { gap } : {}),
      ...(measure.weight !== undefined ? { weight: measure.weight } : {}),
    };
    if (measure.direction) {
      const priorEntries = priorSameScope
        .map(entry => entry.measures[key])
        .filter((item): item is ReceiptMeasure => Boolean(item && item.direction === measure.direction));
      if (priorEntries.length) {
        const all = [...priorEntries.map(item => ({ value: item.value, gap: measureGap(item) })), { value: measure.value, gap }];
        let best: { value: number; gap?: number } | undefined;
        for (const item of all) {
          if (!best) { best = item; continue; }
          if (betterMetric(measure.direction, item, best)) best = item;
        }
        if (best) {
          normalized.delta_vs_best = roundFinite(measure.value - best.value);
          if (measure.direction === "target") {
            if (gap !== undefined && best.gap !== undefined && gap > best.gap) regressions.push(key);
            const priorGaps = priorEntries.map(item => measureGap(item)).filter((value): value is number => value !== undefined);
            if (gap !== undefined && priorGaps.length && gap < Math.min(...priorGaps)) improvements.push(key);
          } else {
            if (measure.direction === "min" && measure.value > best.value) regressions.push(key);
            if (measure.direction === "max" && measure.value < best.value) regressions.push(key);
            const priorBest = measure.direction === "min"
              ? Math.min(...priorEntries.map(item => item.value))
              : Math.max(...priorEntries.map(item => item.value));
            if ((measure.direction === "min" && measure.value < priorBest) || (measure.direction === "max" && measure.value > priorBest)) {
              improvements.push(key);
            }
          }
        }
      }
    }
    metrics[key] = normalized;
  }
  const scope = receiptScope(latestEntry.receipt);
  const source = text(latestEntry.receipt.source);
  const comparable = sameScope.length > 1;
  const notable = regressions.length > 0 || improvements.length > 0
    || Object.values(metrics).some(metric => metric.delta_vs_best !== undefined && metric.delta_vs_best !== 0);
  return {
    scope,
    ...(source ? { source } : {}),
    comparable,
    notable,
    regressions,
    improvements,
    metrics,
  };
}

export function formatMeasuresSummary(summary: MeasuresSummary): string {
  const header = [
    `scope=${summary.scope}`,
    ...(summary.source ? [`source=${summary.source}`] : []),
    `comparable=${summary.comparable}`,
    ...(summary.regressions.length ? [`regressions=${summary.regressions.join(",")}`] : []),
    ...(summary.improvements.length ? [`improvements=${summary.improvements.join(",")}`] : []),
  ].join(" ");
  const metrics = Object.entries(summary.metrics).slice(0, 6).map(([key, metric]) => {
    const bits = [`${key}=${metric.value}`];
    if (metric.reference !== undefined) bits.push(`ref=${metric.reference}`);
    if (metric.direction) bits.push(`dir=${metric.direction}`);
    if (metric.gap !== undefined) bits.push(`gap=${metric.gap}`);
    if (metric.delta_vs_best !== undefined) bits.push(`delta_vs_best=${metric.delta_vs_best}`);
    return bits.join(" ");
  }).join("; ");
  return `${header}: ${metrics}`;
}

export type ReceiptGrounding = {
  executed: number;
  scored: number;
  comparable: number;
  invalid: number;
  duplicates: number;
  cache_hits: number;
  summary: string;
};

/** Separate executed/scored/comparable units from invalid, duplicate and cache-hit receipts. */
export function summarizeReceiptGrounding(receipts: unknown[]): ReceiptGrounding {
  let executed = 0, scored = 0, comparable = 0, invalid = 0, duplicates = 0, cacheHits = 0;
  const prior: unknown[] = [];
  for (const raw of receipts) {
    prior.push(raw);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const receipt = raw as ReceiptLike;
    if (isCacheHitReceipt(receipt)) { cacheHits++; continue; }
    const settlement = settlementOf(receipt);
    if (settlement.duplicate) { duplicates++; continue; }
    if (settlement.failed) { invalid++; continue; }
    if (!settlement.settled || !settlement.valid) continue;
    executed++;
    const score = receiptScore(receipt);
    if (score === undefined) continue;
    scored++;
    // prior excludes the receipt itself because it was appended above.
    if (evaluateReceipt(receipt, prior.slice(0, -1)).comparable) comparable++;
  }
  const summary = `executed=${executed} scored=${scored} comparable=${comparable} invalid=${invalid} duplicates=${duplicates} cache_hits=${cacheHits}`;
  return { executed, scored, comparable, invalid, duplicates, cache_hits: cacheHits, summary };
}

/** Attribution for best / latest / delta.
 *
 * - `best` is the highest-scoring valid receipt (earliest on ties), with per-scope bests kept
 *   alongside so scope-local consumers do not rank across scopes.
 * - `latest` is the last receipt regardless of score.
 * - `deltaVsBest` is emitted only when latest and best share the comparability key and both
 *   carry finite scores; otherwise `comparable=false` and no numeric delta is produced. */
export function deriveScoreSummary(receipts: unknown[]): ScoreSummary {
  const scored: ScoredReceiptEntry[] = [];
  const scopeBests = new Map<string, ScoredReceiptEntry>();
  let best: ScoredReceiptEntry | undefined;
  receipts.forEach((raw, index) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
    const receipt = raw as ReceiptLike;
    if (isCacheHitReceipt(receipt)) return; // cached replay is not new evidence
    const score = receiptScore(receipt);
    if (score === undefined) return;
    const entry: ScoredReceiptEntry = { receipt, index, score, scopeKey: receiptScopeKey(receipt) };
    scored.push(entry);
    if (!isScoredValidReceipt(receipt)) return;
    const groupBest = scopeBests.get(entry.scopeKey);
    if (!groupBest || score > groupBest.score) scopeBests.set(entry.scopeKey, entry);
    // Strictly greater keeps the earliest receipt on ties.
    if (!best || score > best.score) best = entry;
  });
  const latestIndex = receipts.length - 1;
  const latestRaw = latestIndex >= 0 ? receipts[latestIndex] : undefined;
  const latest = latestRaw && typeof latestRaw === "object" && !Array.isArray(latestRaw) ? latestRaw as ReceiptLike : undefined;
  const latestScore = latest && !isCacheHitReceipt(latest) ? receiptScore(latest) : undefined;
  const latestScopeKey = latest ? receiptScopeKey(latest) : undefined;
  const latestValidScored = Boolean(latest && latestScore !== undefined && isScoredValidReceipt(latest));
  const comparable = Boolean(best && latest && latestValidScored && latestScopeKey === best.scopeKey);
  const deltaVsBest = comparable ? roundFinite(latestScore! - best!.score) : undefined;
  const latestIsBest = Boolean(best && latest && best.index === latestIndex && latestValidScored);
  return {
    scored,
    scopeBests,
    ...(best ? { best } : {}),
    ...(latest ? { latest } : {}),
    latestIndex,
    ...(latestScore !== undefined ? { latestScore } : {}),
    ...(latestScopeKey !== undefined ? { latestScopeKey } : {}),
    latestValidScored,
    comparable,
    ...(deltaVsBest !== undefined ? { deltaVsBest } : {}),
    latestIsBest,
  };
}

export type ScoreProgress = {
  previousBestScore?: number;
  previousBestRef?: string;
  scoreProgress?: number;
  relativeProgress?: number;
};

/** Improvement against the best evidence available before the latest receipt.
 * Independent of deltaVsBest, whose anchor intentionally includes the latest receipt. */
export function deriveScoreProgress(receipts: unknown[]): ScoreProgress {
  const latest = receipts.at(-1) as ReceiptLike | undefined;
  const eligible = (r: ReceiptLike) => isScoredValidReceipt(r) && !isCacheHitReceipt(r) && r.infra_error !== true;
  if (!latest || typeof latest !== "object" || !eligible(latest)) return {};
  // Higher is better, here and everywhere. A receipt's score_direction used to be honored in this one
  // reader while the trial anchors stayed max-based, so on a minimization run the progress line and
  // the promotion decision disagreed about whether anything had improved. Supporting minimization
  // starts at those anchors; until then one stated convention beats a reader that diverges from them.
  let previous: ReceiptLike | undefined;
  for (const raw of receipts.slice(0, -1)) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const prior = raw as ReceiptLike;
    if (!eligible(prior) || receiptScopeKey(prior) !== receiptScopeKey(latest)) continue;
    if (!previous || receiptScore(prior)! > receiptScore(previous)!) previous = prior;
  }
  if (!previous) return {};
  const previousBestScore = receiptScore(previous)!;
  const scoreProgress = roundFinite(receiptScore(latest)! - previousBestScore);
  const previousBestRef = receiptRef(previous);
  return { previousBestScore, scoreProgress,
    ...(previousBestRef ? { previousBestRef } : {}),
    ...(previousBestScore !== 0 ? { relativeProgress: scoreProgress / Math.abs(previousBestScore) } : {}),
  };
}