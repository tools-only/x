import { createHash } from "node:crypto";

export type WorkflowReplaySample = {
  id: string;
  artifactHash: string;
  input: unknown;
  expectedValid: boolean;
  expectedScore?: number;
  provenance: string;
};

export type WorkflowReplayResult = { valid: boolean; score: number };

export type WorkflowTrialDecision = {
  decision: "promoted" | "rejected" | "inconclusive" | "no_change";
  sampleVersion: string;
  baselineHash: string;
  candidateHash?: string;
  baseline: Array<{ sampleId: string; valid: boolean; score: number }>;
  candidate?: Array<{ sampleId: string; valid: boolean; score: number }>;
  reason?: string;
};

export async function compareWorkflowCandidate(options: {
  baselineSource: string;
  candidateSource?: string;
  sampleVersion: string;
  samples: WorkflowReplaySample[];
  replay: (source: string, sample: WorkflowReplaySample) => Promise<WorkflowReplayResult>;
}): Promise<WorkflowTrialDecision> {
  const hash = (source: string) => createHash("sha256").update(source).digest("hex");
  const baselineHash = hash(options.baselineSource);
  if (!options.candidateSource || options.candidateSource === options.baselineSource) return {
    decision: "no_change", sampleVersion: options.sampleVersion, baselineHash, baseline: [],
  };
  if (!options.sampleVersion.trim()) throw new Error("sample version is required");
  const ids = new Set<string>();
  const artifactHashes = new Set<string>();
  for (const sample of options.samples) {
    if (!sample.id.trim() || !sample.artifactHash.trim() || !sample.provenance.trim()) throw new Error("invalid replay sample");
    if (ids.has(sample.id) || artifactHashes.has(sample.artifactHash)) throw new Error("duplicate replay sample");
    ids.add(sample.id);
    artifactHashes.add(sample.artifactHash);
  }
  const candidateHash = hash(options.candidateSource);
  const result: WorkflowTrialDecision = {
    decision: "inconclusive", sampleVersion: options.sampleVersion, baselineHash, candidateHash, baseline: [], candidate: [],
  };
  try {
    for (const sample of options.samples) {
      const outcome = await options.replay(options.baselineSource, sample);
      if (!outcome || typeof outcome.valid !== "boolean" || !Number.isFinite(outcome.score)) throw new Error("invalid replay outcome");
      result.baseline.push({ sampleId: sample.id, ...outcome });
    }
    for (const sample of options.samples) {
      const outcome = await options.replay(options.candidateSource, sample);
      if (!outcome || typeof outcome.valid !== "boolean" || !Number.isFinite(outcome.score)) throw new Error("invalid replay outcome");
      result.candidate!.push({ sampleId: sample.id, ...outcome });
    }
  } catch (error) {
    result.reason = error instanceof Error ? error.message : String(error);
    return result;
  }
  if (result.baseline.length === 0) {
    result.reason = "replay sample is empty";
    return result;
  }
  const baselineMatchesExpected = result.baseline.every((outcome, index) => outcome.valid === options.samples[index].expectedValid);
  if (!baselineMatchesExpected) {
    result.reason = "baseline validity does not match expected validity";
    return result;
  }
  if (result.candidate!.some((outcome, index) => outcome.valid !== options.samples[index].expectedValid)) {
    result.decision = "rejected";
    result.reason = "candidate regresses expected correctness";
    return result;
  }
  const base = result.baseline.reduce((sum, outcome) => sum + outcome.score, 0);
  const next = result.candidate!.reduce((sum, outcome) => sum + outcome.score, 0);
  const preservesValidity = result.candidate!.every((outcome, index) => !result.baseline[index].valid || outcome.valid);
  if (!preservesValidity) {
    result.decision = "rejected";
    result.reason = "candidate regresses correctness";
  } else if (next <= base) {
    result.decision = "rejected";
    result.reason = "candidate does not improve aggregate score";
  } else {
    result.decision = "promoted";
  }
  return result;
}
