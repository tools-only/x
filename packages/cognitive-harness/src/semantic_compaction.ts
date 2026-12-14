export type ContinuityMessage = { role: string; content: string; cycle_id?: string };
export const SEMANTIC_COMPACTION_PROMPT = `Summarize the supplied history for continued work using these six sections:
1. Current State & Goal
2. Verified Facts & Mechanisms
3. Falsified Assumptions & Dead Ends
4. Open Questions & Next Test
5. Cross-Scope Knowledge
6. Active Artifacts & Verification Status
Preserve excluded explanations, their reasons, counterexamples, evidence references and unfinished experiments.
Distinguish observations from hypotheses. Do not invent evidence. Return concise plain text.`;

/** Character budget for complete exchanges. The caller supplies the current exchange separately. */
export function selectCompactionCut(messages: readonly ContinuityMessage[], keepRecentBudget: number): number {
  if (!messages.length || keepRecentBudget <= 0) return messages.length;
  let size = 0;
  let cut = messages.length;
  for (let index = messages.length - 1; index >= 0; index--) {
    size += messages[index].content.length;
    const cycle = messages[index].cycle_id;
    if (cycle ? messages[index - 1]?.cycle_id !== cycle : messages[index].role === "user") {
      if (size > keepRecentBudget) break;
      cut = index;
    }
  }
  return cut;
}

export async function compactSemanticHistory<M extends ContinuityMessage>(options: {
  messages: M[]; keepRecentBudget: number; evidence: string; episodes: string;
  continuity?: { anchors(): string };
  canSummarize: boolean; timeoutMs: number;
  summarize: (prompt: string, history: M[], signal: AbortSignal) => Promise<string>;
}) {
  const cut = selectCompactionCut(options.messages, options.keepRecentBudget);
  const fallback = ["Evidence and counterexamples (source logs remain authoritative):", options.evidence,
    "Settled episodes:", options.episodes, options.continuity?.anchors() ?? ""].join("\n");
  let summary = "";
  let failure = options.canSummarize ? "" : "summary budget unavailable";
  if (cut && options.canSummarize) {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    try {
      summary = await Promise.race([
        options.summarize(SEMANTIC_COMPACTION_PROMPT, options.messages.slice(0, cut), controller.signal),
        new Promise<never>((_, reject) => { timer = setTimeout(() => {
          controller.abort(); reject(Error("summary timed out"));
        }, options.timeoutMs); }),
      ]);
      if (!summary.trim()) failure = "empty summary";
    } catch (error) { failure = String(error); }
    finally { clearTimeout(timer!); }
  }
  return { cut, tail: options.messages.slice(cut), summary: [summary, fallback].filter(Boolean).join("\n\n"),
    mode: summary.trim() ? "semantic" as const : "structured" as const, failure };
}
