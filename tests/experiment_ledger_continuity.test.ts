import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderExperimentStateCard, summarizeExperimentLedger } from "../packages/cognitive-harness/src/kernel/experiment_ledger.ts";

test("card preserves actionable cache key and Agent-authored continuity", () => {
  const root = mkdtempSync(join(tmpdir(), "ledger-continuity-"));
  const work = join(root, "work");
  const nsDir = join(root, ".harness_cache", "results");
  mkdirSync(work, { recursive: true });
  mkdirSync(nsDir, { recursive: true });
  const ledgerPath = join(work, "experiment_ledger.jsonl");
  const key = "0123456789abcdef".repeat(4);
  writeFileSync(join(nsDir, `${key}.json`), JSON.stringify({
    ns: "results", key, value: { private_content: "DO_NOT_INLINE" }, meta: {}, scope: "run",
    provenance: {}, updated_at: new Date().toISOString(), updated_epoch: Date.now() / 1000, ttl_s: 3600,
  }));
  writeFileSync(ledgerPath, [
    JSON.stringify({ experiment_id: "loc-1", verdict: "inconclusive", hypothesis: "try a variant", next_step: "compare the saved candidate" }),
    JSON.stringify({ entry_type: "task_need", id: "need-1", iteration: 1, summary: "Agent-authored unresolved friction" }),
  ].join("\n") + "\n");
  const card = renderExperimentStateCard({ ledgerPath, branchesDir: work, cacheDir: join(root, ".harness_cache") });
  assert.ok(card.length <= 850);
  assert.match(card, /next_step: compare the saved candidate/);
  assert.match(card, /agent_need\(need-1\): Agent-authored unresolved friction/);
  assert.ok(card.includes(`results/${key}`), "reference must be usable with cache_get, never a clipped key");
  assert.ok(!card.includes("DO_NOT_INLINE"));
  assert.equal(summarizeExperimentLedger({ ledgerPath }).recent_local[0]?.next_step, "compare the saved candidate");
});

test("crowded plateau card keeps whole references and Agent-authored continuity", () => {
  const root = mkdtempSync(join(tmpdir(), "ledger-crowded-"));
  const work = join(root, "work");
  const nsDir = join(root, ".harness_cache", "results");
  mkdirSync(work, { recursive: true });
  mkdirSync(nsDir, { recursive: true });
  const key = "a".repeat(64);
  writeFileSync(join(nsDir, `${key}.json`), JSON.stringify({
    ns: "results", key, value: 1, meta: {}, scope: "run", provenance: {},
    updated_at: new Date().toISOString(), updated_epoch: Date.now() / 1000, ttl_s: 3600,
  }));
  const ledgerPath = join(work, "experiment_ledger.jsonl");
  writeFileSync(ledgerPath, [
    JSON.stringify({ experiment_id: "loc-1", verdict: "inconclusive", hypothesis: "h".repeat(150), next_step: "revisit saved work" }),
    JSON.stringify({ entry_type: "task_need", id: "need-1", iteration: 1, summary: "unresolved work" }),
  ].join("\n") + "\n");
  const stateFilePath = join(root, "state.json");
  writeFileSync(stateFilePath, JSON.stringify({ plateau_active: true, no_progress_streak: 4,
    radar_frontier: { overview: "r".repeat(200) }, solutions: [{ id: "s".repeat(80) }],
    last_overwritten_draft: "d".repeat(180),
  }));
  const card = renderExperimentStateCard({ ledgerPath, branchesDir: work, cacheDir: join(root, ".harness_cache"), stateFilePath, maxChars: 560 });
  assert.ok(card.length <= 560, card);
  assert.match(card, /next_step: revisit saved work/);
  assert.match(card, /agent_need\(need-1\): unresolved work/);
  assert.match(card, /PLATEAU\(/);
  const reference = `results/${key}`;
  assert.equal(card.includes(reference), card.includes("reusable:"), card);
  assert.ok(!card.includes("- results/") || card.includes(reference), card);
});

test("long reference is omitted rather than truncated at card boundary", () => {
  const root = mkdtempSync(join(tmpdir(), "ledger-long-ref-"));
  const nsDir = join(root, ".harness_cache", "results");
  mkdirSync(nsDir, { recursive: true });
  const key = "z".repeat(245);
  writeFileSync(join(nsDir, `${key}.json`), JSON.stringify({
    ns: "results", key, value: 1, meta: {}, scope: "run", provenance: {},
    updated_at: new Date().toISOString(), updated_epoch: Date.now() / 1000, ttl_s: 3600,
  }));
  const card = renderExperimentStateCard({ cacheDir: join(root, ".harness_cache"), maxChars: 180 });
  assert.ok(card.length <= 180);
  assert.ok(!card.includes(key.slice(0, 100)), "never expose a key fragment that cannot be recovered");
});
