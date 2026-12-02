import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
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
  newInterior: boolean; death: boolean; levelUp: boolean; actorOrigin?: string;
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
    ...(step.actor_origin ? { actorOrigin: step.actor_origin } : {}),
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
    ...snapshot.topAtomicTransitions.map(row => `s${row.step} a${row.attemptId} ${row.beforeHash} --${row.action}--> ${row.afterHash} causal=${row.causalChangedCells} new=${row.newInterior} death=${row.death} level_up=${row.levelUp}${row.actorOrigin ? ` origin=${row.actorOrigin}` : ""}`),
  ].filter(Boolean).join("\n").slice(0, 2500);
}

export type EpisodicPhase = "attempt_end" | "trial_closed" | "compaction" | "level_complete";

export interface EpisodicPhaseRecord {
  id: string;
  level: number;
  phase: EpisodicPhase;
  stepRange: [number, number];
  stateHashes: string[];
  actionCount: number;
  newStates: number;
  voluntaryResets: number;
  deaths: number;
  guardEventsCount: number;
  keyTransitions: string[];
  falsifiedRules: string[];
  openQuestions: string[];
  winAnatomyCompact?: string;
}

const MAX_EPISODIC_RECORDS = process.env.ARC_LAYERED_EPISODIC_CAPACITY === "0" ? 24 : 32;
const MAX_EPISODIC_WIN_RECORDS = 12;

/** Runtime-maintained short-term/episodic/cross-level long-term transition store. */
export class EpisodicMemoryStore {
  private records: EpisodicPhaseRecord[] = [];
  readonly filePath: string;

  constructor(filePath: string) {
    this.filePath = filePath;
    if (existsSync(filePath)) {
      try {
        const parsed = JSON.parse(readFileSync(filePath, "utf8"));
        if (Array.isArray(parsed)) this.records = parsed;
      } catch {
        this.records = [];
      }
    }
  }

  private save() {
    mkdirSync(dirname(this.filePath), { recursive: true });
    const temp = `${this.filePath}.tmp`;
    writeFileSync(temp, JSON.stringify(this.records, null, 2), "utf8");
    renameSync(temp, this.filePath);
  }

  append(record: EpisodicPhaseRecord): EpisodicPhaseRecord {
    const next = [...this.records, record];
    const winIndices: number[] = [];
    for (let i = 0; i < next.length; i += 1) if (next[i].phase === "level_complete") winIndices.push(i);
    const keptWins = new Set(winIndices.slice(-MAX_EPISODIC_WIN_RECORDS));
    const nonWinBudget = Math.max(0, MAX_EPISODIC_RECORDS - keptWins.size);
    const nonWinIndices: number[] = [];
    for (let i = 0; i < next.length; i += 1) if (next[i].phase !== "level_complete") nonWinIndices.push(i);
    const keptNonWins = new Set(nonWinBudget > 0 ? nonWinIndices.slice(-nonWinBudget) : []);
    this.records = next.filter((_, idx) => keptWins.has(idx) || keptNonWins.has(idx));
    this.save();
    return record;
  }

  list(): EpisodicPhaseRecord[] {
    return this.records.slice();
  }

  forLevel(level: number): EpisodicPhaseRecord[] {
    return this.records.filter(r => r.level === level);
  }

  latestWinAnatomy(): string {
    for (let i = this.records.length - 1; i >= 0; i -= 1) {
      const rec = this.records[i];
      if (rec.phase === "level_complete" && rec.winAnatomyCompact) return rec.winAnatomyCompact;
    }
    return "";
  }

  renderForEvolution(level: number, maxChars = 1600): string {
    const parts: string[] = [];
    const latestWin = this.records.slice().reverse().find(r => r.phase === "level_complete" && r.winAnatomyCompact);
    if (level > 1 && latestWin?.winAnatomyCompact && latestWin.level !== level) {
      parts.push(`LTM Prior Win Anatomy (L${latestWin.level}): ${latestWin.winAnatomyCompact}`);
    }
    const levelRecs = this.forLevel(level);
    const recent = (levelRecs.length ? levelRecs : this.records).slice(-6);
    if (!recent.length && !parts.length) return "";
    const lines = recent.map(r => {
      const head = `- [L${r.level} ${r.phase} s${r.stepRange[0]}..${r.stepRange[1]}] acts=${r.actionCount} new=${r.newStates} vol_resets=${r.voluntaryResets} deaths=${r.deaths} guards=${r.guardEventsCount}`;
      const details = [
        r.keyTransitions.length ? `key=[${r.keyTransitions.slice(0, 3).join("; ")}]` : "",
        r.falsifiedRules.length ? `falsified=[${r.falsifiedRules.slice(0, 2).join("; ")}]` : "",
        r.openQuestions.length ? `open=[${r.openQuestions.slice(0, 2).join("; ")}]` : "",
      ].filter(Boolean).join(" ");
      return details ? `${head} ${details}` : head;
    });
    const header = parts.length ? `${parts.join("\n")}\n` : "";
    const body = lines.length ? `EPISODIC MEMORY (STM/LTM, structured):\n${lines.join("\n")}` : "";
    return `${header}${body}`.trim().slice(0, maxChars);
  }

  renderForContinuity(level: number, maxChars = 900): string {
    const levelRecs = this.forLevel(level).slice(-4);
    const latestWin = this.records.slice().reverse().find(r => r.phase === "level_complete" && r.winAnatomyCompact);
    if (!levelRecs.length && !(level > 1 && latestWin?.winAnatomyCompact)) return "";
    const lines = [
      level > 1 && latestWin?.winAnatomyCompact ? `Prior Win (L${latestWin.level}): ${latestWin.winAnatomyCompact}` : "",
      ...levelRecs.map(r =>
        `${r.phase} s${r.stepRange[0]}..${r.stepRange[1]}: acts=${r.actionCount} new=${r.newStates} vol_resets=${r.voluntaryResets} deaths=${r.deaths}` +
        (r.keyTransitions.length ? ` | ${r.keyTransitions.slice(0, 2).join("; ")}` : "") +
        (r.falsifiedRules.length ? ` | falsified: ${r.falsifiedRules.slice(0, 2).join("; ")}` : "")
      ),
    ].filter(Boolean);
    return `EPISODIC MEMORY:\n${lines.join("\n")}`.slice(0, maxChars);
  }
}
