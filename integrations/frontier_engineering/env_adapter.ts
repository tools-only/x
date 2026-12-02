import type { EvidenceRecord } from "../../packages/cognitive-harness/src/layered_cognitive_core.ts";

export function frontierEvidence(feedback: Record<string, unknown>, improved: boolean): EvidenceRecord {
  return { scopeId: String(feedback.task ?? "current_task"),
    contextKey: String(feedback.parent_candidate ?? feedback.candidate ?? "initial"),
    actionLabel: String(feedback.candidate ?? "initial"), valid: feedback.valid !== false,
    progressed: improved, completed: feedback.completed === true, failed: feedback.valid === false,
    facts: [`candidate=${String(feedback.candidate ?? "initial")}`, `valid=${String(feedback.valid)}`,
      `score=${String(feedback.score)}`] };
}
