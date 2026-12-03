/** Admission for direct same-model child streams that bypass Pi's parent hooks. */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { appendReportedTokenBudget, reserveReportedTokenBudget } from "./pi_reported_token_ledger.ts";
import { reportedUsageTokens } from "./pi_reported_token_budget.ts";

export async function budgetedChildResult<T extends { usage?: Record<string, any> }>(
  options: {
    root: string; limit: number; outputTokens: number; context: unknown;
    // Called after settlement so the caller can disable this child service for the level.
    onUnmeasured?: (reason: "child_abort_pessimistic" | "child_unmeasured_usage") => void;
  },
  dispatch: () => Promise<T>,
): Promise<T> {
  mkdirSync(options.root, { recursive: true });
  const path = join(options.root, "provider-token-budget.jsonl");
  // Include schemas and image bytes: deliberately over-reserve rather than use
  // the parent's heuristic or assume native hooks cover this direct stream.
  const reserve = Buffer.byteLength(JSON.stringify(options.context), "utf8") + options.outputTokens;
  const admission = reserveReportedTokenBudget(path, options.limit, reserve);
  if (admission.reason) throw Error(admission.reason);
  const base = { reservation_id: admission.reservation_id, scope: "child", process_id: process.pid };
  let settled = false;
  try {
    const reply = await dispatch();
    const tokens = reportedUsageTokens(reply.usage, true);
    const unmeasured = tokens === undefined || tokens === 0;
    // A completed reply without usable counters costs the full reservation.
    // This is a pessimistic charge, not provider-measured usage.
    appendReportedTokenBudget(path, { ...base, event: unmeasured ? "child_unmeasured_usage" : "reported_usage",
      tokens: unmeasured ? reserve : tokens });
    settled = true;
    if (unmeasured) options.onUnmeasured?.("child_unmeasured_usage");
    return reply;
  } catch (error) {
    if (!settled) {
      const name = (error as { name?: unknown } | null)?.name;
      const aborted = name === "AbortError" || name === "TimeoutError";
      // Only explicit cancellation/deadline errors get the bounded pessimistic
      // charge. Other transport failures still have genuinely unknown cost.
      appendReportedTokenBudget(path, { ...base, ...(aborted
        ? { event: "reported_usage", tokens: reserve, settlement: "child_abort_pessimistic" }
        : { event: "unmeasured_usage", tokens: null }) });
      if (aborted) options.onUnmeasured?.("child_abort_pessimistic");
    }
    throw error;
  }
}
