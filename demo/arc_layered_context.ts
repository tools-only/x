import type { LayeredState, StepFact } from "./arc_layered_python.ts";

export interface ContextCalibrationState {
  samples: number; ratioWindow: number[]; ratio: number; overhead: number; maxWindow: number;
}
export interface PinnedToolEvidence {
  toolName: string; version: number; step: number; stateHash: string; ok: boolean;
  semanticStatus: string; compactOutput: string;
}
export interface AtomicTransitionSummary {
  attemptId: number; step: number; beforeHash: string; action: string; afterHash: string;
  changedCells: number; causalChangedCells: number; bbox: [number, number, number, number] | null;
  newInterior: boolean; death: boolean; levelUp: boolean;
}
export interface ContinuitySnapshot {
  level: number; step: number; stateHash: string; topAtomicTransitions: AtomicTransitionSummary[];
  currentStateKnownNoops: string[]; pinnedToolEvidence: PinnedToolEvidence[];
  verifiedConstraints: string[]; openContradictions: string[]; workingDigestExcerpt?: string;
  renderedChars: number;
}
export interface CompactionWatermark {
  compactedCutIndex: number; compactedAtDecision: number; compactedAtSegment: number;
  triggerThreshold: number; resumeTarget: number; minDecisionsBetweenCompacts: number;
  snapshot: ContinuitySnapshot | null;
}
/** Evidence already checked by the caller. Text in an assistant message is not proof. */
export interface ContinuityEvidence {
  verifiedConstraints?: readonly string[];
  openContradictions?: readonly string[];
  workingDigestExcerpt?: string;
  toolStatus?: Readonly<Record<string, string>>;
}

function compactFacts(facts: readonly string[] | undefined): string[] {
  return [...new Set((facts ?? []).map(fact => fact.replace(/\s+/g, " ").trim().slice(0, 180)).filter(Boolean))].slice(0, 4);
}

export function calibrateContext(state: ContextCalibrationState, reported: number, estimate: number): ContextCalibrationState {
  if (estimate <= 0 || reported <= 0) return state;
  const overhead = estimate < 4000 ? Math.max(state.overhead, Math.min(12000, Math.max(0, reported - estimate))) : state.overhead;
  const raw = Math.max(1, Math.min(2.2, (reported - overhead) / estimate));
  const ratioWindow = [...state.ratioWindow, raw].slice(-state.maxWindow);
  const sorted = [...ratioWindow].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  return { ...state, samples: state.samples + 1, overhead, ratioWindow,
    ratio: state.ratio * 0.6 + median * 0.4 };
}

export function continuitySnapshot(state: LayeredState, steps: StepFact[], messages: any[], evidence: ContinuityEvidence = {}): ContinuitySnapshot {
  const levelSteps = steps.filter(step => step.level === state.level);
  const chosen = new Map<number, StepFact>();
  for (const step of [...levelSteps].sort((a, b) =>
    Number(b.level_up) * 10000 + Number(b.death) * 1000 + Number(b.new) * 100 + (b.causal_changed_cells ?? b.changed_cells ?? 0)
    - Number(a.level_up) * 10000 - Number(a.death) * 1000 - Number(a.new) * 100 - (a.causal_changed_cells ?? a.changed_cells ?? 0)).slice(0, 8)) chosen.set(step.step, step);
  for (const step of levelSteps.slice(-4)) chosen.set(step.step, step);
  const topAtomicTransitions = [...chosen.values()].sort((a, b) => a.step - b.step).map(step => ({
    attemptId: step.attempt_id ?? 0, step: step.step, beforeHash: step.before_hash ?? "", action: step.action,
    afterHash: step.after_hash ?? "", changedCells: step.changed_cells ?? 0,
    causalChangedCells: step.causal_changed_cells ?? step.changed_cells ?? 0, bbox: step.change_box ?? null,
    newInterior: step.new, death: step.death, levelUp: step.level_up,
  }));
  const stateHash = levelSteps.at(-1)?.after_hash ?? "";
  const currentStateKnownNoops = [...new Set(levelSteps.filter(step => step.before_hash === stateHash
    && (step.causal_changed_cells ?? step.changed_cells ?? 0) === 0).map(step => step.action))].slice(-8);
  const calls = new Map<string, { name: string; version: number }>();
  for (const message of messages) if (message.role === "assistant" && Array.isArray(message.content))
    for (const part of message.content) if (part.type === "toolCall" && typeof part.id === "string")
      calls.set(part.id, { name: String(part.name ?? "tool"), version: Number(part.version ?? 0) });
  const pinnedToolEvidence = messages.filter(message => message.role === "toolResult" && !message.isError)
    .slice(-3).map(message => {
      const call = calls.get(message.toolCallId) ?? { name: "tool", version: 0 };
      const body = Array.isArray(message.content) ? message.content.filter((part: any) => part.type === "text").map((part: any) => part.text).join(" ") : "";
      return { toolName: call.name, version: call.version, step: state.step, stateHash, ok: true,
        semanticStatus: evidence.toolStatus?.[call.name]?.replace(/\s+/g, " ").slice(0, 40) || "unverified",
        compactOutput: body.replace(/\s+/g, " ").slice(0, 240) };
    });
  const snapshot: ContinuitySnapshot = { level: state.level, step: state.step, stateHash, topAtomicTransitions,
    currentStateKnownNoops, pinnedToolEvidence,
    verifiedConstraints: compactFacts(evidence.verifiedConstraints),
    openContradictions: compactFacts(evidence.openContradictions),
    ...(evidence.workingDigestExcerpt?.trim() ? { workingDigestExcerpt: evidence.workingDigestExcerpt.replace(/\s+/g, " ").trim().slice(0, 240) } : {}),
    renderedChars: 0 };
  snapshot.renderedChars = renderContinuitySnapshot(snapshot).length;
  return snapshot;
}

export function renderContinuitySnapshot(snapshot: ContinuitySnapshot): string {
  return ["CONTINUITY SNAPSHOT", `level=${snapshot.level} step=${snapshot.step} state_hash=${snapshot.stateHash}`,
    ...snapshot.verifiedConstraints.map(row => `Verified: ${row}`),
    ...snapshot.openContradictions.map(row => `Open contradiction: ${row}`),
    snapshot.workingDigestExcerpt ? `Working digest: ${snapshot.workingDigestExcerpt}` : "",
    snapshot.currentStateKnownNoops.length ? `Known no-ops at current hash: ${snapshot.currentStateKnownNoops.join(", ")}` : "",
    ...snapshot.pinnedToolEvidence.map(row => `Tool evidence ${row.toolName} v${row.version} status=${row.semanticStatus} s${row.step} hash=${row.stateHash}: ${row.compactOutput}`),
    ...snapshot.topAtomicTransitions.map(row => `s${row.step} a${row.attemptId} ${row.beforeHash} --${row.action}--> ${row.afterHash} causal=${row.causalChangedCells} new=${row.newInterior} death=${row.death} level_up=${row.levelUp}`),
  ].filter(Boolean).join("\n").slice(0, 2500);
}
