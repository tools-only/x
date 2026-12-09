import assert from "node:assert/strict";
import test from "node:test";
import { compareWorkflowCandidate } from "../packages/cognitive-harness/src/kernel/workflow_trial.ts";
import type { WorkflowReplaySample } from "../packages/cognitive-harness/src/kernel/workflow_trial.ts";

const samples: WorkflowReplaySample[] = [
  { id: "s1", artifactHash: "h1", input: { task: 1 }, expectedValid: true, provenance: "recorded" },
  { id: "s2", artifactHash: "h2", input: { task: 2 }, expectedValid: false, provenance: "recorded" },
];
const base = "workflow baseline";
const candidate = "workflow candidate";
const compare = (replay: (source: string, sample: WorkflowReplaySample) => Promise<{ valid: boolean; score: number }>) =>
  compareWorkflowCandidate({ baselineSource: base, candidateSource: candidate, sampleVersion: "v1", samples, replay });

test("returns no_change without replay for absent or identical candidate source", async () => {
  let calls = 0;
  for (const candidateSource of [undefined, base]) {
    const decision = await compareWorkflowCandidate({ baselineSource: base, candidateSource, sampleVersion: "v1", samples,
      replay: async () => { calls++; return { valid: true, score: 1 }; } });
    assert.equal(decision.decision, "no_change");
  }
  assert.equal(calls, 0);
});

test("promotes correctness-preserving candidate with a higher aggregate score", async () => {
  const decision = await compare(async (source, sample) => ({
    valid: sample.expectedValid,
    score: source === base ? 2 : 3,
  }));
  assert.equal(decision.decision, "promoted");
  assert.deepEqual(decision.baseline.map(item => item.sampleId), ["s1", "s2"]);
  assert.deepEqual(decision.candidate?.map(item => item.sampleId), ["s1", "s2"]);
});

test("rejects candidate correctness regressions and non-improving scores", async () => {
  const regressed = await compare(async (source, sample) => ({ valid: source === base ? sample.expectedValid : sample.id !== "s1", score: source === base ? 2 : 4 }));
  assert.equal(regressed.decision, "rejected");
  const unchangedScore = await compare(async (source, sample) => ({ valid: sample.expectedValid, score: source === base ? 2 : 2 }));
  assert.equal(unchangedScore.decision, "rejected");
});

test("marks invalid scores and thrown replay as inconclusive", async () => {
  const invalidScore = await compare(async () => ({ valid: true, score: Number.NaN }));
  assert.equal(invalidScore.decision, "inconclusive");
  const thrown = await compare(async () => { throw new Error("replay failed"); });
  assert.equal(thrown.decision, "inconclusive");
});

test("requires candidate validity to match pinned expected correctness", async () => {
  const decision = await compareWorkflowCandidate({ baselineSource: base, candidateSource: candidate, sampleVersion: "v1", samples,
    replay: async source => ({ valid: source === base, score: source === base ? 1 : 10 }) });
  assert.equal(decision.decision, "inconclusive");
  assert.match(decision.reason ?? "", /expected validity/);
});

test("rejects duplicate sample identities and artifact hashes", async () => {
  const duplicateId = [samples[0], { ...samples[1], id: "s1" }];
  const duplicateHash = [samples[0], { ...samples[1], artifactHash: "h1" }];
  for (const pinned of [duplicateId, duplicateHash]) {
    await assert.rejects(compareWorkflowCandidate({ baselineSource: base, candidateSource: candidate,
      sampleVersion: "v1", samples: pinned, replay: async () => ({ valid: true, score: 1 }) }));
  }
});
