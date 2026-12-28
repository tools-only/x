import { createHash } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import type { Component } from "../arc_layered_components.ts";
import { evaluateDomainPolicy, isExecutablePolicy } from "../domain_policy.ts";
import { isInvariantRole, type EffectivePolicy, type ExactRef, type HostBounds, type LoopView } from "../layered_orchestration_contract.ts";
import type { EventLogView, KernelEvent } from "./event_log.ts";
import type { PublishCandidate } from "./evolution_gate.ts";
export { dryRunWorkflowCandidate } from "./workflow_runtime.ts";

export type DryRunSample = {
  unitId: number;
  valid: boolean;
  input: unknown;
  artifactHash?: string;
  summary?: string;
  sourceRef?: string;
};

export type DryRunCounterexample = {
  kind: "false_positive" | "missed_failure" | "runtime_error" | "policy_error";
  unitId: number;
  summary?: string;
  output?: unknown;
  error?: string;
};

export type DryRunReport = {
  ok: boolean;
  samplesTested: number;
  falsePositives: number;
  missedFailures: number;
  positivesTested?: number;
  negativesTested?: number;
  caughtFailures?: number;
  latencyMs?: number;
  advisory?: string;
  counterexample?: DryRunCounterexample;
  reason?: string;
};

function hasUsableArtifact(value: unknown): boolean {
  if (typeof value === "string") return value.trim().length > 0;
  return Boolean(value && typeof value === "object");
}

export function extractHistoricalSamples(
  log: EventLogView,
  maxPerClass = 2,
): { positives: DryRunSample[]; negatives: DryRunSample[] } {
  const events = log.list();
  const inputByUnit = new Map<number, KernelEvent>();
  const evaluatedByUnit = new Map<number, unknown>();
  for (const event of events) {
    if (event.kind === "input") {
      const artifact = event.payload.artifact ?? event.payload.raw;
      if (hasUsableArtifact(artifact)) inputByUnit.set(event.unitId, event);
    } else if ((event.kind === "receipt" && event.provenance === "evaluator") || event.kind === "unit_outcome") {
      if (hasUsableArtifact(event.payload.evaluatedArtifact)) {
        evaluatedByUnit.set(event.unitId, event.payload.evaluatedArtifact);
      }
    }
  }
  const positives: DryRunSample[] = [];
  const negatives: DryRunSample[] = [];
  const seenKeys = new Set<string>();
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (event.kind !== "unit_outcome" || event.provenance !== "evaluator") continue;
    if (positives.length >= maxPerClass && negatives.length >= maxPerClass) break;
    const artifactHash = typeof event.payload.artifactHash === "string" ? event.payload.artifactHash : undefined;
    let artifact = evaluatedByUnit.get(event.unitId);
    if (!hasUsableArtifact(artifact)) {
      const inputEvent = inputByUnit.get(event.unitId);
      const fallbackArt = inputEvent?.payload.artifact ?? inputEvent?.payload.raw;
      if (!hasUsableArtifact(fallbackArt)) continue;
      if (artifactHash && /^[0-9a-f]{64}$/i.test(artifactHash) && typeof fallbackArt === "string") {
        const computed = createHash("sha256").update(fallbackArt).digest("hex");
        if (computed !== artifactHash.toLowerCase()) continue;
      }
      artifact = fallbackArt;
    }
    const dedupKey = artifactHash ?? `unit:${event.unitId}`;
    if (seenKeys.has(dedupKey)) continue;
    const valid = event.payload.valid === true;
    if (valid && positives.length >= maxPerClass) continue;
    if (!valid && negatives.length >= maxPerClass) continue;
    seenKeys.add(dedupKey);
    const sample: DryRunSample = {
      unitId: event.unitId,
      valid,
      input: artifact,
      artifactHash,
      summary: typeof event.payload.summary === "string" ? event.payload.summary : undefined,
      sourceRef: `events.jsonl#${event.seq}`,
    };
    if (valid) positives.push(sample);
    else negatives.push(sample);
  }
  return { positives, negatives };
}

export async function dryRunToolCandidate(options: {
  candidate: PublishCandidate;
  log: EventLogView;
  runTool: (item: Component, args: unknown) => Promise<unknown>;
  buildArgs?: (sample: DryRunSample) => unknown;
  maxPerClass?: number;
}): Promise<DryRunReport> {
  const started = Date.now();
  const elapsed = () => Math.max(0, Date.now() - started);
  const role = String(options.candidate.host?.auto_scope?.role ?? "");
  if (options.candidate.kind !== "tool" || !isInvariantRole(role)) {
    return { ok: true, samplesTested: 0, falsePositives: 0, missedFailures: 0, positivesTested: 0, negativesTested: 0, caughtFailures: 0, latencyMs: elapsed() };
  }
  const { positives, negatives } = extractHistoricalSamples(options.log, options.maxPerClass ?? 2);
  if (positives.length + negatives.length === 0) {
    return { ok: true, samplesTested: 0, falsePositives: 0, missedFailures: 0, positivesTested: 0, negativesTested: 0, caughtFailures: 0, latencyMs: elapsed() };
  }
  const candidate = options.candidate;
  const ephemeral: Component = {
    id: `dry_run:${candidate.kind}:${candidate.name}`,
    kind: "tool",
    name: candidate.name,
    version: 0,
    hash: "dry_run",
    body: candidate.body,
    summary: candidate.summary ?? "",
    layer: candidate.layer ?? "L1",
    scope: "level",
    status: "active",
    _host: candidate.host,
  };
  const toArgs = options.buildArgs ?? ((sample: DryRunSample) => ({
    code: typeof sample.input === "string" ? sample.input : JSON.stringify(sample.input),
  }));
  let tested = 0;
  for (const sample of positives) {
    tested++;
    try {
      const output = await options.runTool(ephemeral, toArgs(sample));
      if ((output as { ok?: unknown } | undefined)?.ok !== true) {
        return {
          ok: false,
          samplesTested: tested,
          falsePositives: 1,
          missedFailures: 0,
          positivesTested: tested,
          negativesTested: 0,
          caughtFailures: 0,
          latencyMs: elapsed(),
          counterexample: { kind: "false_positive", unitId: sample.unitId, summary: sample.summary, output },
          reason: `dry-run rejected tool/${candidate.name}: false positive on historical valid unit #${sample.unitId} (output=${JSON.stringify(output).slice(0, 200)}); narrow the check so valid artifacts pass`,
        };
      }
    } catch (error) {
      const errStr = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        samplesTested: tested,
        falsePositives: 0,
        missedFailures: 0,
        positivesTested: tested,
        negativesTested: 0,
        caughtFailures: 0,
        latencyMs: elapsed(),
        counterexample: { kind: "runtime_error", unitId: sample.unitId, error: errStr },
        reason: `dry-run rejected tool/${candidate.name}: runtime error on historical valid unit #${sample.unitId} (${errStr.slice(0, 200)})`,
      };
    }
  }
  let caught = 0;
  let negTested = 0;
  let lastNegOutput: unknown;
  for (const sample of negatives) {
    tested++;
    negTested++;
    try {
      const output = await options.runTool(ephemeral, toArgs(sample));
      lastNegOutput = output;
      if ((output as { ok?: unknown } | undefined)?.ok === false) caught++;
    } catch (error) {
      const errStr = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        samplesTested: tested,
        falsePositives: 0,
        missedFailures: negatives.length - caught,
        positivesTested: positives.length,
        negativesTested: negTested,
        caughtFailures: caught,
        latencyMs: elapsed(),
        counterexample: { kind: "runtime_error", unitId: sample.unitId, error: errStr },
        reason: `dry-run rejected tool/${candidate.name}: runtime error on historical failure unit #${sample.unitId} (${errStr.slice(0, 200)})`,
      };
    }
  }
  const missed = negatives.length - caught;
  if (negatives.length > 0 && caught === 0) {
    const sample = negatives[0];
    return {
      ok: true,
      samplesTested: tested,
      falsePositives: 0,
      missedFailures: negatives.length,
      positivesTested: positives.length,
      negativesTested: negatives.length,
      caughtFailures: 0,
      latencyMs: elapsed(),
      counterexample: { kind: "missed_failure", unitId: sample.unitId, summary: sample.summary, output: lastNegOutput },
      advisory: `replay_advisory: tool/${candidate.name} passed all historical valid samples but caught 0/${negatives.length} historical failure(s) (e.g. unit #${sample.unitId}); published without veto as a future-facing check`,
    };
  }
  return {
    ok: true,
    samplesTested: tested,
    falsePositives: 0,
    missedFailures: missed,
    positivesTested: positives.length,
    negativesTested: negatives.length,
    caughtFailures: caught,
    latencyMs: elapsed(),
  };
}

export async function dryRunPolicyCandidate(options: {
  candidate: PublishCandidate;
  log: EventLogView;
  eligible: ExactRef[];
  bounds: HostBounds;
  tempDir: string;
  validateEffective?: (effective: EffectivePolicy) => void;
}): Promise<DryRunReport> {
  if (options.candidate.kind !== "orchestration" || !isExecutablePolicy(options.candidate.body)) {
    return { ok: true, samplesTested: 0, falsePositives: 0, missedFailures: 0 };
  }
  const outcomes = options.log.list().filter(event => event.kind === "unit_outcome" && event.provenance === "evaluator");
  const recentOutcomes = outcomes.slice(-3);
  const snapshots: LoopView[] = recentOutcomes.length
    ? recentOutcomes.map(event => ({
      level: event.unitId,
      pass: event.unitId,
      unitIndex: event.unitId,
      lastPass: {
        failures: Number(event.payload.failures ?? (event.payload.valid === false ? 1 : 0)),
        no_progress: event.payload.noProgress === true,
        new_states: event.payload.valid === true && event.payload.noProgress !== true ? 1 : 0,
        completed: event.payload.done === true,
      },
      budget: {
        actionsLeft: options.bounds.remainingPassActions,
        passActionsLeft: options.bounds.remainingPassActions,
        timeLeftMs: 60000,
        callsLeft: 4,
      },
      cadenceFacts: {
        reviewsCompleted: 0,
        consecutiveReviewsWithoutChange: 0,
        consecutiveFailures: event.payload.valid === false ? 1 : 0,
        openUncheckedFindings: 0,
        noProgressStreak: event.payload.noProgress === true ? 1 : 0,
      },
      components: options.eligible,
      outputs: {},
    }))
    : [{
      level: 1,
      pass: 1,
      unitIndex: 1,
      lastPass: { failures: 1, no_progress: true, new_states: 0, completed: false },
      budget: { actionsLeft: 10, passActionsLeft: 10, timeLeftMs: 60000, callsLeft: 4 },
      cadenceFacts: {
        reviewsCompleted: 0,
        consecutiveReviewsWithoutChange: 0,
        consecutiveFailures: 1,
        openUncheckedFindings: 0,
        noProgressStreak: 2,
      },
      components: options.eligible,
      outputs: {},
    }];

  const statePath = join(options.tempDir, `dry-run-policy-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
  const source: ExactRef = {
    kind: "orchestration",
    name: options.candidate.name,
    version: 0,
    hash: `dry_run_${Date.now()}`,
  };
  let tested = 0;
  try {
    let eventId = 0;
    for (const view of snapshots) {
      tested++;
      try {
        const effective = await evaluateDomainPolicy({
          body: options.candidate.body,
          source,
          eventId: ++eventId,
          eventKind: eventId === 1 ? "activated" : "unit_closed",
          view,
          statePath,
          eligible: options.eligible,
          bounds: options.bounds,
        });
        options.validateEffective?.(effective);
      } catch (error) {
        const errStr = error instanceof Error ? error.message : String(error);
        return {
          ok: false,
          samplesTested: tested,
          falsePositives: 0,
          missedFailures: 0,
          counterexample: { kind: "policy_error", unitId: view.unitIndex ?? view.pass, error: errStr },
          reason: `dry-run rejected orchestration/${options.candidate.name} on replay snapshot unit #${view.unitIndex ?? view.pass}: ${errStr}`,
        };
      }
    }
    return { ok: true, samplesTested: tested, falsePositives: 0, missedFailures: 0 };
  } finally {
    rmSync(statePath, { force: true });
    rmSync(`${statePath}.tmp`, { force: true });
  }
}
