/** Admission for direct same-model child streams that bypass Pi's parent hooks. */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { appendReportedTokenBudget, reserveReportedTokenBudget } from "./pi_reported_token_ledger.ts";
import { reportedUsageTokens } from "./pi_reported_token_budget.ts";

export async function budgetedChildResult<T extends { usage?: Record<string, any> }>(
  options: { root: string; limit: number; outputTokens: number; context: unknown },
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
    appendReportedTokenBudget(path, { ...base, event: tokens === undefined || tokens === 0 ? "unmeasured_usage" : "reported_usage", tokens: tokens ?? null });
    settled = true;
    return reply;
  } catch (error) {
    if (!settled) appendReportedTokenBudget(path, { ...base, event: "unmeasured_usage", tokens: null });
    throw error;
  }
}
