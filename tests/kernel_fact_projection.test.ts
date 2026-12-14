import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import * as core from "../packages/cognitive-harness/src/index.ts";

const fact = (key: string, text: string, step: number, scope = "run") => ({
  scope, kind: "confirmed", key, text, step, sourceRef: `events.jsonl#${step}`, refutes: [], evidenceRefs: [`events.jsonl#${step}`],
});

// These fixtures deliberately give both stores the same key. The real writers never collide: the
// kernel keys facts as `unit_<unitId>_<provenance>` (continuity_state.ts) and the host as
// `pass-<n>` (host_serve.ts), and no run appends to `<runDir>/episodes.json`. On 27 real run dirs
// the projection therefore reports zero shared ids and zero conflicts, so the alignment and
// conflict paths below are exercised only here — this is a capability, not a repaired defect.
const episode = (receiptSequence: number, input: string, receipt: string, outcome: string) =>
  ({ sequence: receiptSequence, inputSequence: receiptSequence - 1, receiptSequence, input, receipt, outcome, important: outcome !== "valid" });

test("both evidence stores project to the same identity and coverage without writing", () => {
  const runDir = mkdtempSync(join(tmpdir(), "fact-projection-"));
  const kernelFacts = [fact("claim-1", "validated once", 4)];
  const hostFacts = [fact("claim-1", "validated once", 4), fact("claim-2", "validated twice", 8)];
  const episodes = [episode(2, "a", "valid", "valid")];
  const projected = core.projectRunEvidence({ kernelFacts, hostFacts, hostEpisodes: episodes, rootEpisodes: episodes });
  const ids = projected.records.map(record => record.id);
  assert.deepEqual(new Set(ids), new Set(["fact:run/claim-1", "fact:run/claim-2", "episode:2"]));
  // The same fact written by both stores keeps one id and reports both writers.
  const claim = projected.consistency.find(row => row.id === "fact:run/claim-1");
  assert.deepEqual(claim?.copies, ["host", "kernel"]);
  assert.equal(claim?.conflict, false);
  const claimRecord = projected.records.find(record => record.id === "fact:run/claim-1" && record.source === "host");
  assert.deepEqual(claimRecord?.coverage, { evidenceRefs: ["events.jsonl#4"], refutes: [], complete: true });
  // The episode appears twice because two root layouts carry it; identical content is not a conflict.
  const episodeRows = projected.records.filter(record => record.kind === "episode");
  assert.equal(episodeRows.length, 2);
  assert.equal(projected.consistency.find(row => row.id === "episode:2")?.conflict, false);
});

test("divergent copies keep both records and are reported, not resolved destructively", () => {
  const projected = core.projectRunEvidence({
    kernelFacts: [fact("claim-1", "old text", 2)],
    hostFacts: [fact("claim-1", "new text", 6)],
  });
  const copies = projected.records.filter(record => record.id === "fact:run/claim-1");
  assert.equal(copies.length, 2);
  assert.deepEqual(copies.map(copy => copy.source), ["host", "kernel"]);
  assert.equal(projected.consistency.find(row => row.id === "fact:run/claim-1")?.conflict, true);
  assert.equal(projected.consistency.filter(row => row.conflict).length, 1);
});

test("recovery reads partial or missing stores without resetting what exists", () => {
  const runDir = mkdtempSync(join(tmpdir(), "fact-projection-read-"));
  // host_serve layout: <root>/harness/{fact-ledger,episode-index}.json
  mkdirSync(join(runDir, "harness"), { recursive: true });
  writeFileSync(join(runDir, "harness", "fact-ledger.json"), JSON.stringify([fact("claim-1", "validated once", 4)]));
  writeFileSync(join(runDir, "harness", "episode-index.json"), JSON.stringify([episode(2, "a", "valid", "valid")]));
  const store = core.readProjectedRunStorage(join(runDir, "harness"));
  assert.deepEqual(store.present, { kernelFacts: false, kernelEpisodes: false, hostFacts: true, hostEpisodes: true, rootEpisodes: false });
  assert.deepEqual(store.records.map(record => record.id).sort(), ["episode:2", "fact:run/claim-1"]);
  // An unreadable store degrades to "absent" instead of discarding the readable one.
  writeFileSync(join(runDir, "harness", "facts.json"), "not json");
  const recovered = core.readProjectedRunStorage(join(runDir, "harness"));
  assert.equal(recovered.present.kernelFacts, false);
  assert.equal(recovered.records.some(record => record.id === "fact:run/claim-1"), true);
  // Reading is read-only.
  assert.deepEqual(JSON.parse(JSON.stringify(core.readProjectedRunStorage(join(runDir, "harness")))), JSON.parse(JSON.stringify(recovered)));
});

test("a kernel-side fact and its host mirror share identity even when scope prefixes differ", () => {
  const projected = core.projectRunEvidence({
    kernelFacts: [{ ...fact("memory-claim", "checked", 3), kind: "refuted" }],
    hostFacts: [{ ...fact("memory-claim", "checked", 3), kind: "refuted" }],
  });
  const row = projected.consistency.find(entry => entry.id === "fact:run/memory-claim");
  assert.equal(row?.conflict, false);
  assert.deepEqual(row?.copies, ["host", "kernel"]);
  assert.equal(projected.records.find(record => record.id === "fact:run/memory-claim")?.kind, "fact");
});
