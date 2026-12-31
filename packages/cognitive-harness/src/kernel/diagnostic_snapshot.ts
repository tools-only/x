import { createHash } from "node:crypto";
import type { CapabilityLayer } from "../capability_model.ts";
import type { ContinuityState } from "./continuity_state.ts";
import type { EventLogView } from "./event_log.ts";

export const DIAGNOSTIC_LENSES = [
  "repetition",
  "stagnation",
  "epistemicGaps",
  "capabilityFriction",
  "cognitiveProfile",
  "resourceAndEvolution",
] as const;

export type DiagnosticLens = (typeof DIAGNOSTIC_LENSES)[number];

export const componentRef = (ref: { kind: string; name: string; version: number; hash: string }) => `${ref.kind}/${ref.name}@v${ref.version}:${ref.hash}`;

export interface DiagnosticSnapshot {
  unitId: number;
  repetition: {
    repeatedActionFingerprints: Array<{ fingerprint: string; count: number; totalElapsedMs: number; sampleSeqs: number[] }>;
    recentActions: Array<{ seq: number; action: string; elapsedMs?: number; errorPreview?: string; outputPreview?: string; published?: string[] }>;
  };
  stagnation: { noProgressStreak: number; consecutiveInvalidUnits: number; repeatedFailureSignatures: Array<{ signature: string; count: number; lastSeq: number }> };
  epistemicGaps: { unverifiedMemories: string[]; contradictedComponents: string[]; openQuestionCount: number };
  capabilityFriction: {
    unprecheckedExternalFailures: number; unusedShownComponents: Array<{ ref: string; shownRequests: number }>;
    failingTools: Array<{ ref: string; errors: number; attempts: number }>;
    precheckStats: Array<{ ref: string; attempts: number; accepted: number; elapsedMs: number }>;
  };
  resourceAndEvolution: {
    resourcesSinceLastReview: ReturnType<EventLogView["resourceBreakdown"]>;
    reviewsCompleted: number; consecutiveNoChangeReviews: number; rejectedLineageHashes: number; gateRejections: number;
  };
  cognitiveProfile: {
    activeByLayer: Record<CapabilityLayer, number>;
    toolOrchestrationOrSupportedMemoryCount: number;
    otherComponentCount: number;
    revisedUnsupportedMemories: string[];
  };
}

export function actionFingerprint(payload: Record<string, unknown>): string {
  const action = payload.action && typeof payload.action === "object" ? payload.action as Record<string, unknown> : undefined;
  // Support both structured action payloads (op/code/args) and Pi host tool payloads (tool/args).
  const opName = action?.op ?? (typeof payload.action === "string" ? payload.action : undefined) ?? payload.tool;
  const opCode = action?.code ?? payload.code;
  const opArgs = action?.args ?? payload.arguments ?? payload.args;
  return typeof payload.fingerprint === "string" ? payload.fingerprint : createHash("sha256")
    .update(JSON.stringify([opName, opCode, opArgs],
      (_key, value) => value && typeof value === "object" && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))) : value)).digest("hex");
}

export function diagnosticSnapshot(options: { log: Pick<EventLogView, "list" | "associateComponents" | "resourceBreakdown">; continuity: ContinuityState; rejectedLineageHashes?: readonly string[]; gateRejections?: number }): DiagnosticSnapshot {
  const events = options.log.list();
  const actions = events.filter(event => event.kind === "action");
  const groups = new Map<string, DiagnosticSnapshot["repetition"]["repeatedActionFingerprints"][number]>();
  for (const event of actions) {
    const payload = event.payload;
    const fingerprint = actionFingerprint(payload);
    const group = groups.get(fingerprint) ?? { fingerprint, count: 0, totalElapsedMs: 0, sampleSeqs: [] };
    group.count++;
    if (typeof payload.elapsed_ms === "number") group.totalElapsedMs += payload.elapsed_ms;
    if (group.sampleSeqs.length < 5) group.sampleSeqs.push(event.seq);
    groups.set(fingerprint, group);
  }
  const outcomes = [...new Map(events.filter(event => event.kind === "unit_outcome" && event.provenance === "evaluator")
    .map(event => [event.unitId, event])).values()];
  const streak = (predicate: (payload: Record<string, unknown>) => boolean) => {
    let count = 0;
    for (let i = outcomes.length - 1; i >= 0 && predicate(outcomes[i].payload); i--) count++;
    return count;
  };
  const failures = new Map<string, { signature: string; count: number; lastSeq: number }>();
  for (const event of outcomes) {
    const signature = event.payload.failureSignature;
    if (event.payload.valid !== false || typeof signature !== "string") continue;
    const group = failures.get(signature) ?? { signature, count: 0, lastSeq: 0 };
    group.count++; group.lastSeq = event.seq;
    failures.set(signature, group);
  }
  const calls = new Map<string, { ref: string; errors: number; attempts: number }>();
  for (const event of events.filter(event => event.kind === "bound_use")) {
    const ref = componentRef(event.payload.component as Parameters<typeof componentRef>[0]);
    const group = calls.get(ref) ?? { ref, errors: 0, attempts: 0 };
    group.attempts++;
    if (event.payload.ok === false) group.errors++;
    calls.set(ref, group);
  }
  const reviews = events.filter(event => event.kind === "review" && event.payload.completed === true);
  let noChangeReviews = 0;
  for (let i = reviews.length - 1; i >= 0 && reviews[i].payload.changes === 0; i--) noChangeReviews++;
  const associations = options.log.associateComponents();
  const active = options.continuity.capability.activeRefs;
  const defaultLayerByKind: Record<string, CapabilityLayer> = {
    tool: "L1",
    memory: "L2",
    prompt: "L3",
    skill: "L3",
    subagent: "L4",
    orchestration: "L5",
  };
  const activeByLayer: Record<CapabilityLayer, number> = { L1: 0, L2: 0, L3: 0, L4: 0, L5: 0 };
  let toolOrchestrationOrSupportedMemoryCount = 0;
  let otherComponentCount = 0;
  const revisedUnsupportedMemories: string[] = [];
  for (const ref of active) {
    const layer = (ref.layer && ref.layer in activeByLayer ? ref.layer : defaultLayerByKind[ref.kind] ?? "L2") as CapabilityLayer;
    activeByLayer[layer]++;
    const toolOrchestrationOrSupportedMemory = ref.kind === "tool"
      || ref.kind === "orchestration"
      || (ref.kind === "memory" && ref.verification === "supported");
    if (toolOrchestrationOrSupportedMemory) toolOrchestrationOrSupportedMemoryCount++;
    else otherComponentCount++;
    if (ref.kind === "memory" && ref.verification !== "supported" && Number(ref.version ?? 1) >= 2) {
      revisedUnsupportedMemories.push(componentRef(ref));
    }
  }
  return {
    unitId: events.at(-1)?.unitId ?? options.continuity.unitId,
    repetition: {
      repeatedActionFingerprints: [...groups.values()].filter(group => group.count > 1),
      recentActions: actions.slice(-8).map(event => {
        const payload = event.payload;
        const action = payload.action && typeof payload.action === "object" ? payload.action as Record<string, unknown> : undefined;
        const receipt = payload.receipt && typeof payload.receipt === "object" ? payload.receipt as Record<string, unknown> : {};
        const error = payload.error ?? receipt.error;
        const output = payload.output ?? receipt.text;
        const published = payload.published ?? receipt.published;
        return { seq: event.seq, action: String(action?.op ?? (typeof payload.action === "string" ? payload.action : undefined) ?? payload.tool ?? ""),
          elapsedMs: typeof payload.elapsed_ms === "number" ? payload.elapsed_ms : undefined,
          errorPreview: typeof error === "string" ? error.slice(0, 160) : undefined,
          outputPreview: typeof output === "string" ? output.slice(0, 160) : undefined,
          published: Array.isArray(published) ? published as string[] : undefined };
      }),
    },
    stagnation: { noProgressStreak: streak(payload => payload.noProgress === true), consecutiveInvalidUnits: streak(payload => payload.valid === false),
      repeatedFailureSignatures: [...failures.values()].filter(group => group.count > 1) },
    epistemicGaps: {
      unverifiedMemories: active.filter(ref => ref.kind === "memory" && (!ref.verification || ref.verification === "unverified")).map(componentRef),
      contradictedComponents: active.filter(ref => ref.status === "contradicted" || ref.verification === "counterexample").map(componentRef),
      openQuestionCount: options.continuity.epistemic.openQuestions.filter(question => question.status === "open").length,
    },
    capabilityFriction: {
      unprecheckedExternalFailures: outcomes.filter(event => event.payload.valid === false
        && (!Array.isArray(event.payload.checks) || !event.payload.checks.length)).length,
      unusedShownComponents: associations.filter(item => (item.settledShownRequests ?? 0) > 0 && item.explicitUseAttempts === 0)
        .map(item => ({ ref: componentRef(item), shownRequests: item.settledShownRequests! })),
      failingTools: [...calls.values()].filter(item => item.errors > 0),
      precheckStats: associations.filter(item => item.precheckAttempts > 0)
        .map(item => ({ ref: componentRef(item), attempts: item.precheckAttempts, accepted: item.acceptedChecks, elapsedMs: item.precheckElapsedMs })),
    },
    resourceAndEvolution: { resourcesSinceLastReview: options.log.resourceBreakdown(reviews.at(-1)?.seq ?? 0),
      reviewsCompleted: reviews.length, consecutiveNoChangeReviews: noChangeReviews,
      rejectedLineageHashes: new Set(options.rejectedLineageHashes ?? []).size, gateRejections: options.gateRejections ?? 0 },
    cognitiveProfile: {
      activeByLayer,
      toolOrchestrationOrSupportedMemoryCount,
      otherComponentCount,
      revisedUnsupportedMemories,
    },
  };
}

/** `surface: "task"` omits the unused-shown lens, which is review material only. */
export function renderDiagnosticSummary(snapshot: DiagnosticSnapshot, surface?: "task"): string {
  const signals = [
    ["repeated_actions", snapshot.repetition.repeatedActionFingerprints.length],
    ["no_progress", snapshot.stagnation.noProgressStreak], ["invalid_units", snapshot.stagnation.consecutiveInvalidUnits],
    ["failure_signatures", snapshot.stagnation.repeatedFailureSignatures.length],
    ["unverified_memories", snapshot.epistemicGaps.unverifiedMemories.length], ["contradicted", snapshot.epistemicGaps.contradictedComponents.length],
    ["revised_unsupported_memories", snapshot.cognitiveProfile.revisedUnsupportedMemories.length],
    ["open_questions", snapshot.epistemicGaps.openQuestionCount], ["unprechecked_failures", snapshot.capabilityFriction.unprecheckedExternalFailures],
    ["unused_shown", snapshot.capabilityFriction.unusedShownComponents.length], ["failing_tools", snapshot.capabilityFriction.failingTools.length],
    ["gate_rejections", snapshot.resourceAndEvolution.gateRejections],
  ];
  return `Diagnostics: ${signals.filter(([name]) => surface !== "task" || name !== "unused_shown").map(([name, count]) => `${name}=${count}`).join(" ")}`;
}

export function renderFocusedDiagnostics(snapshot: DiagnosticSnapshot, focus?: readonly string[], surface?: "task"): string {
  const summary = renderDiagnosticSummary(snapshot, surface);
  const validFocus = Array.isArray(focus)
    ? [...new Set(focus.filter((lens): lens is DiagnosticLens => (DIAGNOSTIC_LENSES as readonly string[]).includes(String(lens))))]
    : [];
  if (!validFocus.length) return summary;
  const { unusedShownComponents: _reviewOnly, ...taskFriction } = snapshot.capabilityFriction;
  const picked = Object.fromEntries(validFocus.map(lens => [lens,
    surface === "task" && lens === "capabilityFriction" ? taskFriction : snapshot[lens]]));
  const focused = `Focused diagnostics (${validFocus.join(",")}): ${JSON.stringify(picked).slice(0, 1400)}`;
  return [summary, focused].filter(Boolean).join("\n");
}
