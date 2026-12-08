import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as core from "../packages/cognitive-harness/src/index.ts";

test("continuity retains evaluator provenance, open experiments and exact anchors after raw history is discarded", async () => {
  assert.equal(typeof core.ContinuityStateStore, "function");
  const root = mkdtempSync(join(tmpdir(), "kernel-state-"));
  const log = new core.EventLog(join(root, "events.jsonl"));
  const facts = new core.FactLedger(join(root, "facts.json"));
  const episodes = new core.EpisodeStore(join(root, "episodes.json"));
  for (let i = 0; i < 7; i++) facts.record({ scope: "run", kind: i === 0 ? "refuted" : "failure", key: `fact_${i}`,
    text: i === 0 ? "Negative input excludes monotonicity" : `Failure ${i}: ${"details ".repeat(70)}`, step: i + 1, sourceRef: `events.jsonl#${i + 1}` });
  episodes.append({ sequence: 1, inputSequence: 1, receiptSequence: 2, input: "negative value", receipt: "failed", outcome: "counterexample", important: true });
  const store = new core.ContinuityStateStore(join(root, "continuity-state.json"), { facts, episodes });
  store.fold(log.append({ unitId: 1, actor: "system", kind: "receipt", provenance: "evaluator", payload: { valid: false, summary: "negative input failed", artifactRef: "scratch/bad.py" } }));
  store.fold(log.append({ unitId: 1, actor: "system", kind: "receipt", provenance: "agent_precheck", payload: { valid: true, score: 99, summary: "self check passed" } }));
  store.updateQuestion({ id: "negative_case", statement: "Does zero also fail?", evidenceRefs: ["events.jsonl#1"], nextCheck: "test zero" });
  store.setCapabilities([{ kind: "memory", name: "monotonic", version: 1, hash: "exact_hash", layer: "L3", status: "probation", verification: "counterexample" }]);
  store.recordDigest("tool/summarize@v1:abc", "two cases tried", 2);
  const restored = new core.ContinuityStateStore(join(root, "continuity-state.json"), { facts, episodes });
  assert.equal(restored.snapshot().operational.latestAuthoritativeOutcome?.provenance, "evaluator");
  assert.equal(restored.snapshot().operational.latestFailure?.artifactRef, "scratch/bad.py");
  const view = restored.render(2400);
  for (const text of ["Negative input excludes monotonicity", "Does zero also fail?", "scratch/bad.py", "exact_hash"])
    assert.ok(view.includes(text), `compact view lost ${text}`);
  assert.ok(view.length <= 2400);
  const retained = restored.snapshot();
  retained.epistemic.openQuestions[0].statement = "mutated";
  assert.equal(restored.snapshot().epistemic.openQuestions[0].statement, "Does zero also fail?");
  for (const variant of ["success", "timeout", "budget"]) {
    const compacted = await core.compactSemanticHistory({ messages: [{ role: "user", content: "raw code".repeat(10000) }],
      keepRecentBudget: 0, evidence: "", episodes: "", continuity: restored,
      canSummarize: variant !== "budget", timeoutMs: 5,
      summarize: async () => variant === "success" ? "Continue" : await new Promise<string>(() => {}) });
    assert.equal(compacted.tail.length, 0);
    for (const text of ["refuted", "Negative input excludes monotonicity", "failure", "events.jsonl#7", "Does zero also fail?", "test zero", "exact_hash", "counterexample", "scratch/bad.py", "two cases tried"])
      assert.ok(compacted.summary.includes(text), `${variant}: lost ${text}`);
    assert.equal(compacted.mode, variant === "success" ? "semantic" : "structured");
  }
  assert.throws(() => restored.updateQuestion({ id: "negative_case", status: "closed" }), /reason/);
  restored.updateQuestion({ id: "negative_case", status: "closed", closeReason: "zero passed" });
  assert.equal(restored.snapshot().epistemic.openQuestions[0].status, "closed");
});

test("compaction anchors remain bounded while retaining latest failure and open question", () => {
  const root = mkdtempSync(join(tmpdir(), "kernel-bounded-anchors-"));
  const facts = new core.FactLedger(join(root, "facts.json"), 200);
  for (let i = 0; i < 120; i++) facts.record({ scope: "run", kind: "failure", key: `failure_${i}`,
    text: `old failure ${i} ${"details ".repeat(100)}`, step: i, sourceRef: `events.jsonl#${i}` });
  const store = new core.ContinuityStateStore(join(root, "state.json"), { facts, episodes: new core.EpisodeStore(join(root, "episodes.json")) });
  store.fold(new core.EventLog(join(root, "events.jsonl")).append({ unitId: 121, actor: "system", kind: "unit_outcome",
    provenance: "evaluator", payload: { valid: false, summary: "latest authoritative failure" } }));
  store.updateQuestion({ id: "next_trial", statement: "Check boundary case", nextCheck: "run isolated probe" });
  const anchors = store.anchors();
  assert.ok(anchors.length <= 6000, `anchors expanded to ${anchors.length} characters`);
  assert.match(anchors, /latest authoritative failure/);
  assert.match(anchors, /Check boundary case/);
  assert.match(anchors, /events.jsonl#119/);
});


test("long-running continuity keeps priority evidence and recovery references within budget", () => {
  const root = mkdtempSync(join(tmpdir(), "kernel-long-state-"));
  const facts = new core.FactLedger(join(root, "facts.json"), 200);
  facts.record({ scope: "run", kind: "refuted", key: "negative", text: "Negative input refutes monotonicity", step: 1, sourceRef: "events.jsonl#1" });
  for (let i = 0; i < 120; i++) facts.record({ scope: "run", kind: "failure", key: `failure_${i}`,
    text: `Failure ${i}`, step: i + 2, sourceRef: `events.jsonl#${i + 2}` });
  const store = new core.ContinuityStateStore(join(root, "state.json"), { facts, episodes: new core.EpisodeStore(join(root, "episodes.json")) });
  store.fold(new core.EventLog(join(root, "events.jsonl")).append({ unitId: 120, actor: "system", kind: "unit_outcome",
    provenance: "evaluator", payload: { valid: false, summary: "latest evaluation failed" } }));
  store.updateQuestion({ id: "zero", statement: "Does zero fail?", nextCheck: "test zero" });
  store.setCapabilities([{ kind: "memory", name: "claim", version: 1, hash: "exact_hash", layer: "L3", status: "probation" }]);
  const view = store.render();
  assert.ok(view.length > 0 && view.length <= 2400);
  for (const text of ["latest evaluation failed", "Negative input refutes monotonicity", "events.jsonl#1", "Does zero fail?", "exact_hash"])
    assert.ok(view.includes(text), `long continuity lost ${text}`);
  assert.equal(JSON.parse(view.split("\n")[0].slice("state ".length)).stateRef, store.filePath);
});

test("budgeted fact rendering includes more than four facts without corrupting exact references", () => {
  const facts = new core.FactLedger(join(mkdtempSync(join(tmpdir(), "kernel-facts-")), "facts.json"));
  for (let i = 0; i < 7; i++) facts.record({ scope: "run", kind: "refuted", key: `counter_${i}`, text: `counterexample ${i}`, step: i, sourceRef: `events.jsonl#${i}` });
  const complete = facts.render({ maxChars: 10000 });
  assert.match(complete, /events.jsonl#0/);
  assert.match(complete, /events.jsonl#6/);
  assert.ok(facts.render({ maxChars: 100 }).length <= 100);
});

test("one failed unit records one fact across receipt and settlement", () => {
  const root = mkdtempSync(join(tmpdir(), "kernel-failure-dedup-"));
  const facts = new core.FactLedger(join(root, "facts.json"));
  const store = new core.ContinuityStateStore(join(root, "state.json"), { facts, episodes: new core.EpisodeStore(join(root, "episodes.json")) });
  const log = new core.EventLog(join(root, "events.jsonl"));
  for (const kind of ["receipt", "unit_outcome"] as const)
    store.fold(log.append({ unitId: 1, actor: "system", kind, provenance: "evaluator", payload: { valid: false, summary: "unique failure" } }));
  assert.equal(facts.list().filter(fact => fact.kind === "failure").length, 1);
  assert.equal(store.snapshot().operational.latestFailure?.summary, "unique failure");
  const rendered = store.render(10000);
  assert.equal(rendered.includes('"latestFailure"'), false);
});

test("continuity clears obsolete failure only on authoritative success and ignores duplicate folds", () => {
  assert.equal(typeof core.ContinuityStateStore, "function");
  const root = mkdtempSync(join(tmpdir(), "kernel-receipt-"));
  const log = new core.EventLog(join(root, "events.jsonl"));
  const store = new core.ContinuityStateStore(join(root, "state.json"), {
    facts: new core.FactLedger(join(root, "facts.json")), episodes: new core.EpisodeStore(join(root, "episodes.json")) });
  const failure = log.append({ unitId: 1, actor: "system", kind: "receipt", provenance: "evaluator", payload: { valid: false, summary: "failed" } });
  store.fold(failure);
  store.fold(log.append({ unitId: 1, actor: "system", kind: "receipt", provenance: "agent_precheck", payload: { valid: true, summary: "local pass" } }));
  assert.ok(store.snapshot().operational.latestFailure);
  store.fold(log.append({ unitId: 2, actor: "system", kind: "receipt", provenance: "evaluator", payload: { valid: true, summary: "passed" } }));
  store.fold(failure);
  assert.equal(store.snapshot().operational.latestFailure, undefined);
  assert.equal(store.snapshot().lastEventSeq, 3);
});
