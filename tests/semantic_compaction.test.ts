import assert from "node:assert/strict";
import test from "node:test";
import { compactSemanticHistory, selectCompactionCut } from "../packages/cognitive-harness/src/semantic_compaction.ts";

test("cut retains the recent complete exchange within its budget", () => {
  const messages = [
    { role: "user", content: "old" }, { role: "assistant", content: "excluded hypothesis" },
    { role: "user", content: "next" }, { role: "assistant", content: "new" },
  ];
  assert.equal(selectCompactionCut(messages, 100), 0);
  assert.equal(selectCompactionCut(messages, 7), 2);
});

test("summary keeps counterevidence even when the summarizer omits it", async () => {
  const result = await compactSemanticHistory({ messages: [{ role: "user", content: "old experiment" }],
    keepRecentBudget: 0, evidence: "REFUTED: monotonicity failed at receipt#3", episodes: "negative input",
    canSummarize: true, timeoutMs: 100, summarize: async () => "Current State & Goal\nContinue testing" });
  assert.match(result.summary, /REFUTED: monotonicity failed at receipt#3/);
  assert.match(result.summary, /Continue testing/);
  assert.equal(result.mode, "semantic");
});

test("budget exhaustion, failed summary and timeout preserve structured evidence", async () => {
  for (const variant of ["budget", "failure", "timeout"]) {
    const result = await compactSemanticHistory({ messages: [{ role: "user", content: "old" }],
      keepRecentBudget: 0, evidence: "counterexample receipt#2", episodes: "failed experiment",
      canSummarize: variant !== "budget", timeoutMs: 5,
      summarize: async () => { if (variant === "failure") throw Error("unavailable"); return await new Promise<string>(() => {}); } });
    assert.equal(result.mode, "structured");
    assert.match(result.summary, /counterexample receipt#2/);
    assert.match(result.summary, /failed experiment/);
  }
});
