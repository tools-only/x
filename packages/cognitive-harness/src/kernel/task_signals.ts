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
  const latestScore = latest ? receiptScore(latest) : undefined;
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
