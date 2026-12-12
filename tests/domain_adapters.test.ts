import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { advanceDomainTrial } from "../packages/cognitive-harness/src/domain_trial.ts";
import { EpisodeStore } from "../packages/cognitive-harness/src/episodic_store.ts";

test("shared trial settles scored, failed, and unscored domain units", () => {
  const base = { source: { kind: "orchestration" as const, name: "policy", version: 2 }, parentVersion: 1, remaining: 2, deltas: [] };
  assert.equal(advanceDomainTrial(advanceDomainTrial(base, { valid: true, failures: 0, contradictions: 0, costCalls: 0 }).trial,
    { valid: true, failures: 0, contradictions: 0, costCalls: 0 }).verdict, "inconclusive");
  assert.equal(advanceDomainTrial({ ...base, baseline: 1 }, { valid: true, progress: 0.5, failures: 0, contradictions: 0, costCalls: 0 }).trial.remaining, 1);
  assert.equal(advanceDomainTrial(advanceDomainTrial({ ...base, baseline: 1 }, { valid: false, failures: 1, contradictions: 0, costCalls: 0 }).trial,
    { valid: false, failures: 1, contradictions: 0, costCalls: 0 }).verdict, "rolled_back");
  const improved = advanceDomainTrial({ ...base, baseline: 1 },
    { valid: true, progress: 1.1, failures: 0, contradictions: 0, costCalls: 0 }).trial;
  assert.equal(advanceDomainTrial(improved,
    { valid: true, progress: 0.6, failures: 0, contradictions: 0, costCalls: 0 }).verdict, "promoted");
  assert.equal(advanceDomainTrial(advanceDomainTrial({ ...base, baseline: 1 },
    { valid: true, progress: 0.7, failures: 0, contradictions: 0, costCalls: 0 }).trial,
    { valid: true, progress: 0.8, failures: 0, contradictions: 0, costCalls: 0 }).verdict, "rolled_back");
});

test("shared episode index remains bounded and preserves source references", () => {
  const file = join(mkdtempSync(join(tmpdir(), "episodes-")), "index.json");
  const store = new EpisodeStore(file, 8);
  for (let n = 1; n <= 25; n++) store.append({ sequence: n, inputSequence: 2*n-1, receiptSequence: 2*n,
    input: `input ${n}`, receipt: `receipt ${n}`, outcome: "executed", important: false });
  store.append({ sequence: 25, inputSequence: 49, receiptSequence: 50, input: "duplicate", receipt: "duplicate", outcome: "executed", important: false });
  assert.equal(store.list().length, 8);
  assert.equal(new EpisodeStore(file, 8).list().at(-1)?.receiptSequence, 50);
  assert.match(store.render(800), /receipt@50/);
  assert.ok(readFileSync(file, "utf8").length < 3000);
});
