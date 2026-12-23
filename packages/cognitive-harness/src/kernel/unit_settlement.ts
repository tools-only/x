/** One reading of "what did this receipt say about the unit it closes".
 *
 * Two hosts served the same bridge receipts and disagreed about them. The HTTP host
 * (`host_serve.ts`) called a unit invalid whenever `feedback.valid === false`; the Pi host
 * (`host_pi.ts`) only looked at `status`, so a receipt that reported
 * `{"status": "unknown", "summary": "turn ended without a submission", "valid": false}`
 * — a failure the bridge states outright — settled nothing, produced no `invalid` signal
 * and left the review streak at zero. Five runs of one arm never scheduled a
 * review for that reason. The status list was also spelled out literally in a dozen
 * places, so each site drifted independently.
 *
 * This module is the only place the receipt vocabulary and its reading are written down.
 */

/** Every receipt status the bridges emit. A receipt outside this set is a protocol error. */
export const RECEIPT_STATUSES = ["executed", "rejected", "environment_error", "unknown"] as const;
export type ReceiptStatus = (typeof RECEIPT_STATUSES)[number];
export const isReceiptStatus = (value: unknown): value is ReceiptStatus =>
  typeof value === "string" && (RECEIPT_STATUSES as readonly string[]).includes(value);

/** `on_events` signals a review schedule may subscribe to, in report order.
 * A launcher written in another language cannot import this file, so it restates the list;
 * `tests/kernel_unit_settlement.test.ts` fails if the copies diverge. */
export const UNIT_SIGNALS = ["invalid", "improved", "no_progress", "progress_slowing", "duplicate", "model_failure"] as const;
export type UnitSignal = (typeof UNIT_SIGNALS)[number];
/** The default event-driven subscription: a failed unit, a stalled streak, a repeated
 * submission, or a model failure are each worth a review; score improvements keep running
 * until milestone or stall rather than interrupting momentum. */
export const DEFAULT_ON_EVENTS: readonly UnitSignal[] = ["invalid", "no_progress", "duplicate", "model_failure"];
// `progress_slowing` is opt-in: review cost is not incurred by existing schedules.

export type Settlement = {
  /** Receipt status, with unrecognized spellings folded to `unknown`. */
  status: ReceiptStatus;
  /** The receipt declared a verdict, so the unit has an outcome to settle on. */
  settled: boolean;
  /** The unit succeeded. */
  valid: boolean;
  /** The unit failed: it settled and did not succeed. */
  failed: boolean;
  /** The unit resubmitted something already evaluated; it says nothing new about progress. */
  duplicate: boolean;
};

/** Read one receipt as a settlement.
 *
 * A status the bridge understands is a verdict by itself. `unknown` is the bridge's word for
 * "this turn produced no evaluated artifact", so it is only a verdict when the receipt says
 * so explicitly with a boolean `valid`; a bare `unknown` stays the ungraded receipt audit #05
 * requires (no success, no failure, no unit verification, boundary still closes).
 * An `executed` or `rejected` status outranks the flag when the two disagree, because the
 * bridge derives that status from the same evaluation.
 */
export function settlementOf(value: unknown): Settlement {
  const record = (value && typeof value === "object" && !Array.isArray(value) ? value : {}) as Record<string, unknown>;
  const raw = typeof record.status === "string" ? record.status.trim().toLowerCase() : "unknown";
  const status: ReceiptStatus = isReceiptStatus(raw) ? raw : "unknown";
  const declaredValid = typeof record.valid === "boolean" ? record.valid : undefined;
  const duplicate = record.duplicate === true || record.decision === "duplicate_submission";
  const settled = status !== "unknown" || declaredValid !== undefined;
  const valid = !settled ? false
    : status === "executed" ? true
      : status === "unknown" ? declaredValid === true
        : false;
  return { status, settled, valid, failed: settled && !valid, duplicate };
}
