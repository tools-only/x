/** ARC `layered` profile: one python tool, state messages, context eviction/folding/compaction, carried note blocks, bounded continuation. */
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { crc32, deflateSync } from "node:zlib";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { BridgeClient, COLOR_LEGEND, LayeredPython, type ActionBatch, type ActiveGuardConfig, type GuardEvent, type LayeredState, type MemoryCheckStats, type PythonOutcome, type StepFact } from "./arc_layered_python.ts";
import { buildWinAnatomy, compactWinAnatomy } from "./arc_layered_win_anatomy.ts";
import { arcEnvAdapter } from './arc_env_adapter.ts';
import { CognitiveCore, inferAutoBindRole, type TrialVerdict } from './layered_cognitive_core.ts';
import type { LayeredEnvAdapter } from './layered_env_adapter.ts';
import { advanceLoopGraph, compileLoopGraph, effectiveLoopSpec, evaluateLoopChecks, evaluateLoopModes, formatPassResult, LOOP_LIMITS, parseLoopSpec, type CompiledLoopGraph, type LoopModeSignals, type LoopSpec, type PassResult } from './layered_loop.ts';
import { RequestTrace, usageRecord } from "./arc_request_trace.ts";
import { installProviderTelemetry } from "./pi_provider_telemetry.ts";
import { installReportedTokenBudget, reportedUsageTokens } from "./pi_reported_token_budget.ts";
import { budgetedChildResult } from "./layered_child_budget.ts";
import { LayeredComponents, admitSkill, normalizeVerifyExpr, type Component, type HostBindingMeta, type Kind, type ReflectOp, type VerifyRuleInput } from "./arc_layered_components.ts";
import { projectPolicy } from "./layered_orchestration_projection.ts";
import { createPolicyCoordinator, type PreparedPolicy } from "./layered_orchestration_coordinator.ts";
import { createPolicyPersistence } from "./layered_orchestration_persistence.ts";
import { sourceHash } from "./layered_orchestration_compiler.ts";
import { POLICY_FORMAT, type ExactRef, type LoopView, type LoopEvent } from "./layered_orchestration_contract.ts";
import { boardInventory, recordFrameColorChanges } from "./arc_layered_inventory.ts";

import { LayeredArchive, foldRecoverably } from "./arc_layered_archive.ts";
import { SettledReasoningProjection } from "./arc_layered_reasoning.ts";
import { continuitySnapshot, EpisodicMemoryStore, renderContinuitySnapshot, type CompactionWatermark, type ContinuityEvidence, type EpisodicPhase } from "./arc_layered_context.ts";

export const STATE_TYPE = "arc-layered-state";
export const MEMORY_TYPE = "arc-layered-memory";
export const NOTEBOOK_TYPE = "arc-layered-notebook";
export const TAGS = ["World model", "Goal model", "Action model", "Recent findings", "Open questions", "Plan", "Cross-level notes"];
export const NOTEBOOK_SECTIONS = ["controls", "entities", "rules", "goal_hypotheses", "levels", "open_questions", "dead_ends"];
const IMAGE_TOKENS = 1000;
const PROCEDURAL_TOOL_ANCHOR = 'Use the "python" tool; submit_actions is a Python function, not a standalone tool.\npython(code="submit_actions([\'UP\'])")';
const ACTION_TOOL_RECOVERY = '[RECOVERY] "submit_actions" is NOT a standalone tool. Call the "python" tool instead, e.g. python(code="submit_actions([\'UP\'])").';

function clipHeadTail(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const marker = "\n[... omitted for context ...]\n";
  const head = Math.max(0, Math.floor((limit - marker.length) / 2));
  return text.slice(0, head) + marker + text.slice(-(limit - marker.length - head));
}

/** Text for the summary request only; never mutate canonical messages or send image bytes. */
function sanitizeMessagesForCompaction(value: unknown, contextWindow: number): string {
  function clean(item: any): any {
    if (Array.isArray(item)) return item.map(clean);
    if (!item || typeof item !== "object") return item;
    if (item.type === "image") return { type: "text", text: "[image omitted]" };
    const result = Object.fromEntries(Object.entries(item).map(([key, child]) => [key, clean(child)]));
    if (item.type === "thinking") {
      for (const key of ["thinking", "text"]) if (typeof result[key] === "string") result[key] = clipHeadTail(result[key], 1600);
      delete result.thinkingSignature;
    }
    if (item.role === "toolResult") {
      const text = typeof result.content === "string" ? result.content : JSON.stringify(result.content ?? []);
      result.content = [{ type: "text", text: clipHeadTail(text, 1600) }];
    }
    return result;
  }
  return clipHeadTail(JSON.stringify(clean(value)), Math.max(1600, Math.min(60000, Math.floor(contextWindow * 1.5))));
}

/** Stable text history with hysteresis batch eviction for older images so recent prefix blocks stay cacheable. */
function latestImageOnly(messages: any[], keepWindow = 1): any[] {
  const imageIndices: number[] = [];
  for (let i = 0; i < messages.length; i += 1) {
    if (Array.isArray(messages[i]?.content) && messages[i].content.some((part: any) => part.type === "image")) {
      imageIndices.push(i);
    }
  }
  const win = Math.max(1, keepWindow);
  if (imageIndices.length <= win && win > 1) return messages;
  const keepFrom = win === 1
    ? imageIndices.length - 1
    : Math.floor((imageIndices.length - 1) / win) * win;
  const keepSet = new Set(imageIndices.slice(Math.max(0, keepFrom)));
  if (win > 1 && keepSet.size === imageIndices.length) return messages;
  const latest = imageIndices.at(-1) ?? -1;
  return messages.map((message, index) => {
    if (!Array.isArray(message.content) || !message.content.some((part: any) => part.type === "image")) return message;
    if (win > 1 && keepSet.has(index)) return message;
    let kept = false;
    const content = message.content.map((part: any) => {
      if (part.type !== "image") return part;
      if (index === latest && !kept) { kept = true; return part; }
      return { type: "text", text: "[earlier image omitted; see latest frame]" };
    });
    return { ...message, content };
  });
}
/** Settle a local deadline even if a provider fails to finish its aborted stream. */
function abortableChildResult<T>(dispatch: () => Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(Object.assign(new Error("child operation aborted"), { name: "AbortError" }));
    if (signal.aborted) { abort(); return; }
    signal.addEventListener("abort", abort, { once: true });
    Promise.resolve().then(dispatch).then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

/** Drain streamed provider events while resetting an idle watchdog on every chunk; supports mock { result() } streams. */
export async function consumeStreamWithIdleWatchdog<T>(
  stream: any,
  idleTimeoutMs: number,
  controller: AbortController,
  outerTimeoutMs?: number,
): Promise<T> {
  const effectiveIdle = Math.max(50, idleTimeoutMs);
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let outerTimer: ReturnType<typeof setTimeout> | undefined;
  const resetIdle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => controller.abort(new Error("evolution stream idle timeout")), effectiveIdle);
  };
  resetIdle();
  if (outerTimeoutMs && outerTimeoutMs > 0) {
    outerTimer = setTimeout(() => controller.abort(new Error("evolution wall timeout")), outerTimeoutMs);
  }
  try {
    return await abortableChildResult<T>(async () => {
      if (stream && typeof stream[Symbol.asyncIterator] === "function") {
        for await (const _event of stream) resetIdle();
      }
      return await stream.result();
    }, controller.signal);
  } finally {
    if (idleTimer) clearTimeout(idleTimer);
    if (outerTimer) clearTimeout(outerTimer);
  }
}

/** Conservative token estimate for child evolution requests including system prompt, tool schemas, images, and numeric JSON density. */
export function estimateEvoInputTokens(
  systemPrompt: string,
  tools: any[],
  messages: any[],
  calibratedRatio = 1,
  calibratedOverhead = 0,
  calibratedSamples = 0,
): number {
  const textTokens = (text: string) => Math.ceil(text.length / 2.6);
  const sysTokens = textTokens(systemPrompt);
  const toolsTokens = textTokens(JSON.stringify(tools));
  const msgTokens = messages.reduce((sum: number, msg: any) => {
    const parts = typeof msg?.content === "string" ? [{ type: "text", text: msg.content }] : msg?.content ?? [];
    return sum + parts.reduce((inner: number, part: any) => {
      if (part?.type === "image") return inner + 2048;
      const body = part?.type === "text" ? String(part.text ?? "")
        : part?.type === "thinking" ? String(part.thinking ?? "")
        : JSON.stringify(part?.arguments ?? "");
      return inner + textTokens(body);
    }, 8);
  }, 0);
  const ratio = Math.max(calibratedSamples > 0 ? calibratedRatio : 1.0, 1.25);
  return Math.ceil((sysTokens + toolsTokens + msgTokens) * ratio) + (calibratedSamples > 0 ? calibratedOverhead : 0);
}

const PALETTE: Array<[number, number, number, number]> = [
  [0xff, 0xff, 0xff, 0xff], [0xcc, 0xcc, 0xcc, 0xff], [0x99, 0x99, 0x99, 0xff], [0x66, 0x66, 0x66, 0xff],
  [0x33, 0x33, 0x33, 0xff], [0x00, 0x00, 0x00, 0xff], [0xe5, 0x3a, 0xa3, 0xff], [0xff, 0x7b, 0xcc, 0xff],
  [0xf9, 0x3c, 0x31, 0xff], [0x1e, 0x93, 0xff, 0xff], [0x88, 0xd8, 0xf1, 0xff], [0xff, 0xdc, 0x00, 0xff],
  [0xff, 0x85, 0x1b, 0xff], [0x92, 0x12, 0x31, 0xff], [0x4f, 0xcc, 0x30, 0xff], [0xa3, 0x56, 0xd6, 0xff],
];

export type LayeredOptions = { scale: number; gridLines: boolean; reminder: boolean; contextCap: number; contextTarget: number; diffImage: boolean;
  recoverableFold?: boolean;
  foldPreAction?: boolean;
  noImage?: boolean;
  harnessProfile?: boolean;
  compactionMode?: "legacy" | "semantic";
  orchestrationTs?: boolean;
  primeP1?: boolean;
  primeP2?: boolean;
  primeP3?: boolean;
  primeP4?: boolean;
  minimalBasePrompt?: boolean;
  promptV2?: boolean;
  consult?: boolean;
  evolution?: boolean;
  boardInventory?: boolean;
  maxLengthRecoveries?: number;
  idleContinuations: number; segmentSeconds: number; segmentTokens: number; maxActionsPerCall: number; outputTokens: number; root: string;
  stuckAfter: number; foldAfter: number; compactMargin: number; notebook: boolean; gradient?: boolean; rollAfter?: number;
  foldBand?: number;
  monotonicFold?: boolean;
  reasoningProjection?: boolean;
  maxObserveCallsPerTurn?: number;
  observeLimitPerCycle?: number;
  flags?: { expect?: boolean; graph?: boolean; work?: boolean; model?: boolean; tags?: boolean; claims?: boolean } };
type Python = Pick<LayeredPython, "init" | "run" | "state" | "close" | "takeMiniReview" | "setMaxActionsPerCall" | "runCompletionCheck">
  & Partial<Pick<LayeredPython, "gradient" | "capabilitySnapshot" | "syncMemoryChecks" | "validateMemoryChecks" | "memoryCheckStats" | "runtimeTypeCard" | "harnessEnabled" | "toolAvailable" | "setLoopSpec" | "setStateToolVersion" | "setPreflightTool" | "setActiveGuards" | "dryRunGuardReplay" | "dryRunCompletionCheck" | "setDeterministicGraphFriction" | "winTransitions" | "componentIdentity" | "setComponentPolicy">>;
type Content = Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>;
type AttemptMetrics = { py_calls: number; py_errors: number; truncated: number; observe_limits: number; errors: string[] };
type CycleMetrics = { python_calls: number; observation_calls: number; actions: number; frame_changes: number; errors: number };
const EDITABLE_SPACE = "Editable capability space: memory (L4 strategy card or L3 causal with verify), prompt, skills (reusable workflows/methods), tools (@tool or work/lib/), subagents (consult), orchestration (mode/handoff/rhythm).";
export type OrchestrationMode = "EXPLORE" | "VERIFY" | "EXPLOIT" | "REFRAME";
type ParsedOrchestration = LoopSpec;
/** Backward-compatible orchestration body parser; now delegates to the domain-agnostic LoopSpec parser. */
export function parseOrchestrationBody(body: string): ParsedOrchestration {
  return parseLoopSpec(body);
}
type DecisionTraceBlock = {
  decision: number;
  level: number;
  stepStart: number;
  stepEnd: number;
  reasoningTail: string;
  pythonCalls: Array<{ code: string; result: string; error?: string; acted: boolean }>;
  actions: string[];
  consults: Array<{ name: string; question: string; answer: string }>;
};

export function structuralSnapshot(state: Pick<LayeredState, "frame" | "valid_actions">) {
  const counts = new Map<number, number>();
  for (const row of state.frame) for (const symbol of row) counts.set(symbol, (counts.get(symbol) ?? 0) + 1);
  const background = [...counts].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0]?.[0];
  const seen = new Set<string>();
  let regions = 0;
  for (let y = 0; y < state.frame.length; y++) for (let x = 0; x < state.frame[y].length; x++) {
    const symbol = state.frame[y][x], key = `${x},${y}`;
    if (symbol === background || seen.has(key)) continue;
    regions++;
    const pending = [[x, y]]; seen.add(key);
    while (pending.length) {
      const [cx, cy] = pending.pop()!;
      for (const [nx, ny] of [[cx - 1, cy], [cx + 1, cy], [cx, cy - 1], [cx, cy + 1]]) {
        const next = `${nx},${ny}`;
        if (state.frame[ny]?.[nx] === symbol && !seen.has(next)) { seen.add(next); pending.push([nx, ny]); }
      }
    }
  }
  return { actions: [...state.valid_actions].sort(), rows: state.frame.length, columns: state.frame[0]?.length ?? 0,
    symbols: [...counts.keys()].sort((a, b) => a - b), nonModalSymbolRegions: regions };
}

export function renderDecisionWindow(blocks: DecisionTraceBlock[], maxChars: number): string {
  if (!blocks.length || maxChars <= 0) return "";
  const clip = (text: string, max: number) => text.length > max ? `${text.slice(0, max)}\u2026[+${text.length - max} chars]` : text;
  const formatted = blocks.map(b => {
    const parts: string[] = [`[d${b.decision} L${b.level} s${b.stepStart}..${b.stepEnd}]`];
    if (b.reasoningTail) parts.push(`Reasoning: ${clip(b.reasoningTail, 800)}`);
    for (const p of b.pythonCalls) {
      parts.push(`Python (${p.acted ? "acted" : "observe"}):\n${clip(p.code, 1200)}`);
      if (p.error) parts.push(`PyError: ${clip(p.error, 400)}`);
      else if (p.result) parts.push(`PyOut: ${clip(p.result, 800)}`);
    }
    if (b.actions.length) parts.push(`Actions: ${clip(b.actions.join(" | "), 600)}`);
    for (const c of b.consults) {
      parts.push(`Consult(${c.name}) Q: ${clip(c.question, 400)}\nA: ${clip(c.answer, 800)}`);
    }
    return parts.join("\n");
  });
  const kept: string[] = [];
  let used = 0;
  for (let i = formatted.length - 1; i >= 0; i -= 1) {
    const chunk = formatted[i];
    const add = (kept.length ? 2 : 0) + chunk.length;
    if (kept.length > 0 && used + add > maxChars) {
      const omitted = i + 1;
      const omittedChars = formatted.slice(0, omitted).reduce((s, x) => s + x.length, 0);
      return `[${omitted} earlier decision(s) (~${omittedChars} chars) omitted]\n\n${kept.reverse().join("\n\n")}`.slice(0, maxChars);
    }
    kept.push(kept.length === 0 && chunk.length > maxChars ? chunk.slice(-maxChars) : chunk);
    used += add;
  }
  return kept.reverse().join("\n\n");
}

const EVOLUTION_V2_SYSTEM_PROMPT = [
  "You are conducting a short, clean-context maintenance review between turns. submit_actions is disabled.",
  "Read recorded transitions, known facts/fatal transitions, active files/components, and the current frame. Decide whether a reusable capability needs adding, repairing, retiring, or no change.",
  "Prefer no_change when progress is steady or existing work suffices; do not revise prose merely to produce activity.",
  "Capability carriers: python_inspect authors & trial_at-tests read-only @tool helpers (state_tool summary, preflight guard, or scope='game' completion_check returning {'done': bool, 'progress': number}) and optional work/model.py; reflect_component manages verified memory, reusable workflow skills, subagents, and declarative JSON orchestration (bind/modes coordinating tools, skills, guards, and max_batch from progress/repeats/failures).",
  "Retire any component contradicted by live transitions; keep reusable artifacts coordinate-free unless explicitly level-scoped.",
  "A single review may pair at most one capability change with one orchestration binding update, verified in the same review; avoid mandatory gates on valid exploration actions.",
  "Manage your round budget and return control promptly with finish_evolution(decision='evolved'|'no_change', note='one concrete line').",
].join("\n");

const prompt = (name: string) => readFileSync(new URL(`./prompts/${name}`, import.meta.url), "utf8");

function pngChunk(name: string, data: Buffer) {
  const body = Buffer.concat([Buffer.from(name, "ascii"), data]), out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(crc32(body), body.length + 4);
  return out;
}

const DIGITS = ["111101101101111", "010110010010111", "111001111100111", "111001111001111", "101101111001001",
  "111100111001111", "111100111101111", "111001001001001", "111101111101111", "111101111001111"];

export function framePng(grid: number[][], scale: number, gridLines: boolean) {
  const dot = gridLines ? 2 : 0, left = dot * 8, top = dot * 6;
  const width = Math.ceil((left + grid[0].length * scale) / 16) * 16;
  const height = Math.ceil((top + grid.length * scale) / 16) * 16;
  const stride = 1 + width * 3, raw = Buffer.alloc(stride * height, 255);
  for (let y = 0; y < height; y += 1) raw[y * stride] = 0;
  const put = (x: number, y: number, color: number[]) => { for (let channel = 0; channel < 3; channel += 1) raw[y * stride + 1 + x * 3 + channel] = color[channel]; };
  for (let y = 0; y < grid.length * scale; y += 1) for (let x = 0; x < grid[0].length * scale; x += 1) {
    const color = PALETTE[grid[Math.floor(y / scale)][Math.floor(x / scale)]];
    const line = gridLines && (x % (scale * 8) === 0 || y % (scale * 8) === 0);
    put(left + x, top + y, line ? color.map(value => Math.round((value + 128) / 2)) : color);
  }
  const label = (text: string, x0: number, y0: number) => [...text].forEach((digit, index) => {
    for (let bit = 0; bit < 15; bit += 1) if (DIGITS[Number(digit)][bit] === "1")
      for (let dy = 0; dy < dot; dy += 1) for (let dx = 0; dx < dot; dx += 1)
        put(x0 + index * dot * 4 + (bit % 3) * dot + dx, y0 + Math.floor(bit / 3) * dot + dy, [0, 0, 0]);
  });
  if (dot) for (let cell = 0; cell < Math.max(grid.length, grid[0].length); cell += 8) {
    if (cell < grid[0].length) label(String(cell), left + cell * scale + 1, 1);
    if (cell < grid.length) label(String(cell), 1, top + cell * scale + 1);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0); header.writeUInt32BE(height, 4);
  header[8] = 8; header[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), pngChunk("IHDR", header),
    pngChunk("IDAT", deflateSync(raw)), pngChunk("IEND", Buffer.alloc(0))]);
}

export function extractTags(text: string): Record<string, string> {
  const heading = new RegExp(`^\\s*(?:#{1,6}\\s*|[-*]\\s+)?\\**(${TAGS.join("|")})\\**\\s*(?::\\**|$)\\s*(.*)$`, "i");
  const blocks: Record<string, string> = {};
  let current: string | undefined;
  for (const line of text.split(/\r?\n/)) {
    const match = heading.exec(line);
    if (match) {
      current = TAGS.find(tag => tag.toLowerCase() === match[1].toLowerCase())!;
      blocks[current] = match[2];
    } else if (current) blocks[current] += `\n${line}`;
  }
  return Object.fromEntries(Object.entries(blocks).map(([tag, body]) => [tag, body.trim()]).filter(([, body]) => body));
}

function readReviewCallback(root: string) {
  try {
    const text = readFileSync(join(root, "work", "REVIEW.md"), "utf8");
    const matches = [...text.matchAll(/^\s*(?:\*\*)?下一关看(?:\*\*)?\s*[:：]\s*(.+)$/gm)];
    return matches.at(-1)?.[1]?.trim() ?? "";
  } catch { return ""; }
}

function readCapabilityContext(root: string) {
  const work = join(root, "work"), lines: string[] = [];
  for (const relative of ["GUIDE.md", "WORKING.md", "REVIEW.md"]) {
    try { const text = readFileSync(join(work, relative), "utf8").trim(); if (text) lines.push(`${relative}: ${relative === "WORKING.md" ? text.slice(-1600) : text.slice(0, 2400)}`); } catch {}
  }
  for (const directory of ["claims", "lib"]) {
    try { const names = readdirSync(join(work, directory)).filter(name => name.endsWith(".py")).sort(); if (names.length) lines.push(`${directory}/: ${names.join(", ")}`); } catch {}
  }
  try { const model = readFileSync(join(work, "model.py"), "utf8"); lines.push(`model.py: ${["state_key", "predict", "is_fatal"].filter(name => new RegExp(`def\\s+${name}\\b|${name}\\s*=`).test(model)).join(", ") || "present"}`); } catch {}
  return lines.join("\n");
}

export function computeResetAudit(steps: StepFact[], level: number): {
  voluntaryResets: number; medianDepth: number; postResetSameBeforeNew: number; line: string;
} | null {
  const levelRows = steps.filter(f => f.level === level);
  let voluntaryResets = 0;
  const depths: number[] = [];
  let segmentDepth = 0;
  let postResetSameBeforeNew = 0;
  let watchingPostReset = false;
  let prevDeath = false;
  for (const fact of levelRows) {
    if (fact.action === "RESET") {
      const voluntary = fact.actor_origin
        ? fact.actor_origin === "solver_voluntary"
        : (!fact.is_replay_prefix && !prevDeath);
      if (voluntary) {
        voluntaryResets += 1;
        depths.push(segmentDepth);
        watchingPostReset = true;
      } else {
        watchingPostReset = false;
      }
      segmentDepth = 0;
      prevDeath = false;
      continue;
    }
    segmentDepth += 1;
    if (watchingPostReset) {
      if (fact.new) watchingPostReset = false;
      else if (fact.same) postResetSameBeforeNew += 1;
    }
    prevDeath = Boolean(fact.death);
  }
  if (!voluntaryResets) return null;
  const sorted = [...depths].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const medianDepth = sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
  return {
    voluntaryResets,
    medianDepth,
    postResetSameBeforeNew,
    line: `RESET_AUDIT (L${level}): voluntary_resets=${voluntaryResets}, median_depth=${medianDepth}, post_reset_same_before_new=${postResetSameBeforeNew}`,
  };
}

export function compressedTrajectory(steps: StepFact[]): string {
  const lines = steps.map(fact => `s${fact.step} ${fact.action} try${fact.tries}` +
    `${fact.attempt_id !== undefined ? ` [A${fact.attempt_id}]` : ""}` +
    `${fact.before_hash ? ` h:${fact.before_hash.slice(0, 6)}` : ""}` +
    `${fact.after_hash ? `→h:${fact.after_hash.slice(0, 6)}` : ""}` +
    `${fact.same ? " same" : ""}${fact.death ? " DEATH" : ""}${fact.level_up ? " LEVEL_UP" : ""}` +
    `${fact.changed ? " frame-change" : ""}${fact.new ? " new-interior" : ""}` +
    `${fact.changed_cells !== undefined ? ` diff=${fact.changed_cells}` : ""}${fact.change_box ? ` box=${JSON.stringify(fact.change_box)}` : ""}` +
    `${fact.obj_delta ? ` delta(mov=${fact.obj_delta.moved},app=${fact.obj_delta.appeared},dis=${fact.obj_delta.disappeared})` : ""}` +
    `${fact.source ? ` via ${fact.source}` : ""}${fact.predict_off !== null ? ` off:${fact.predict_off}` : ""}` +
    `${fact.claims_failed.length ? ` failed:${fact.claims_failed.join("/")}` : ""}` +
    `${fact.claims_held.length ? ` held:${fact.claims_held.join("/")}` : ""}`);
  const firstChange = steps.findIndex(fact => fact.changed || fact.new);
  const highInformation = steps.map((fact, i) => ({ fact, i })).filter(({ fact }) => fact.new || fact.level_up || fact.death)
    .sort((a, b) => Number(b.fact.level_up) - Number(a.fact.level_up) ||
      Number(b.fact.death) - Number(a.fact.death) ||
      Number(b.fact.new) - Number(a.fact.new) ||
      (b.fact.changed_cells ?? 0) - (a.fact.changed_cells ?? 0) || b.i - a.i)
    .slice(0, 10).map(({ i }) => i);
  const keep = new Set<number>([
    ...steps.flatMap((fact, i) => fact.action === "RESET" || fact.death || fact.level_up || i === firstChange || i >= steps.length - 4 ? [i] : []),
    ...highInformation,
  ]);
  let longest = { start: 0, length: 0 };
  for (let i = 0; i < steps.length;) {
    if (steps[i].action === "RESET" || steps[i].new || steps[i].death || steps[i].level_up) { i += 1; continue; }
    let j = i + 1;
    while (j < steps.length && steps[j].action !== "RESET" && !steps[j].new && !steps[j].death && !steps[j].level_up) j += 1;
    if (j - i > longest.length) longest = { start: i, length: j - i };
    i = j;
  }
  if (longest.length) keep.add(longest.start);
  const output: string[] = [];
  for (let i = 0; i < steps.length;) {
    if (keep.has(i)) { output.push(lines[i]); i += 1; continue; }
    let j = i + 1;
    while (j < steps.length && !keep.has(j)) j += 1;
    output.push(`s${steps[i].step}–s${steps[j - 1].step}: ${j - i} steps without a new state; ${steps.slice(i, j).filter(s => s.same).length} same-result repeats`);
    i = j;
  }
  const header = `steps ${steps.length}; same-result ${steps.filter(s => s.same).length}; no-new-interior-state ${steps.filter(s => !s.new).length}; unchanged-frame ${steps.filter(s => !s.changed).length}`;
  const joined = [header, ...output].join("\n");
  if (joined.length <= 3000) return joined;
  const critical = [...keep].sort((a, b) => a - b).map(i => lines[i]);
  const compact = [header, `Other steps: ${steps.length - keep.size}`, ...critical].join("\n");
  if (compact.length <= 3000) return compact;
  const priority = [...keep].sort((a, b) => a - b).filter(i => steps[i].death || steps[i].level_up || i === firstChange || i >= steps.length - 3);
  const prefix = [header, `Other steps omitted: ${steps.length - priority.length}`];
  const perLine = Math.max(12, Math.floor((3000 - prefix.join("\n").length - priority.length) / Math.max(1, priority.length)));
  return [...prefix, ...priority.map(i => lines[i].slice(0, perLine))].join("\n").slice(0, 3000);
}

function formatVerifySummary(memName: string, verify?: Record<string, string>, stats?: MemoryCheckStats): string {
  if (!verify || !Object.keys(verify).length) return "";
  const parts = Object.entries(verify).map(([rule]) => {
    const id = `${memName}/${rule}`;
    const st = stats?.[id];
    if (!st) return `${rule}: pending`;
    if (st.error) return `${rule}: err(${st.error.slice(0, 60)})`;
    if (st.unscoped) return `${rule}: unscoped (ignored)`;
    if (st.checked === 0) return `${rule}: 0 checked`;
    return `${rule}: ${st.support}/${st.checked} held${st.counter ? `, ${st.counter} failed${st.witness ? ` (${st.witness})` : ""}` : ""}`;
  });
  return ` [verify: ${parts.join("; ")}]`;
}

function writeLevelReview(
  root: string, level: number, state: LayeredState, steps: StepFact[], notes: string[],
  extra?: {
    components?: LayeredComponents;
    verifyStats?: MemoryCheckStats;
    consults?: number;
    attemptMetrics?: AttemptMetrics;
    unchangedSymbols?: string[];
  },
) {
  const trajectory = compressedTrajectory(steps);
  const directory = join(root, "work", "replay");
  mkdirSync(directory, { recursive: true });
  const path = join(directory, `level_${level}.md`);
  if (extra?.components) {
    const comps = extra.components;
    const compLines: string[] = [];
    for (const kind of ["memory", "prompt", "skill", "tool", "subagent", "orchestration"] as const) {
      const items = comps.list(kind);
      if (!items.length) {
        compLines.push(`- ${kind}: none`);
        continue;
      }
      for (const item of items) {
        const st = comps.stats(kind, item.name);
        const cur = st?.by_level[String(level)];
        if (kind === "memory") {
          const v = formatVerifySummary(item.name, item.verify, extra.verifyStats);
          compLines.push(`- memory/${item.name} v${item.version}${v}`);
        } else if (kind === "skill") {
          compLines.push(`- skill/${item.name} v${item.version}: L${level} reads=${cur?.reads ?? 0}, total=${st?.total.reads ?? 0} (${item.summary})`);
        } else if (kind === "tool" || kind === "subagent") {
          compLines.push(`- ${kind}/${item.name} v${item.version}: L${level} ${cur?.ok ?? 0}/${cur?.invocations ?? 0} ok, total ${st?.total.ok ?? 0}/${st?.total.invocations ?? 0} ok`);
        } else {
          compLines.push(`- ${kind}/${item.name} v${item.version}`);
        }
      }
    }
    const m = extra.attemptMetrics;
    const execLine = m
      ? `- python: calls=${m.py_calls}, errors=${m.py_errors}, truncated=${m.truncated}, observe_limits=${m.observe_limits}` +
        (m.errors.length ? `; recent errors: ${m.errors.slice(-2).join(" | ")}` : "")
      : "- python: n/a";
    const body = [
      `# Level ${level} review`, "",
      `Outcome: ${state.state}; actions used ${state.actions_used}; completed ${state.levels_completed}/${state.win_levels}.`,
      "", "## Layer 1: Task facts", "",
      trajectory || "- no transition facts",
      ...(extra.unchangedSymbols?.length ? ["", `Unchanged symbols: ${extra.unchangedSymbols.join(", ")}`] : []),
      "", "## Layer 2: Active capabilities & execution", "",
      ...compLines,
      `- consults on L${level}: ${extra.consults ?? 0}`,
      execLine,
      "", "## Editable capability space", "",
      EDITABLE_SPACE, "",
    ].join("\n");
    writeFileSync(path, body.slice(0, 4000), "utf8");
    return "work/replay/" + `level_${level}.md`;
  }
  const memory = [
    ...new Set(steps.flatMap(fact => [...fact.claims_failed, ...fact.claims_held].map(name => `claims/${name}`))),
    ...notes.filter(note => note.includes("claims/")).map(note => note.slice(0, 120))];
  const model = steps.filter(fact => fact.predict_off !== null).map(fact => `predict off ${fact.predict_off} at s${fact.step}`);
  const method = [...new Set(steps.filter(fact => fact.source).map(fact => fact.source!))];
  const tool = notes.filter(note => !note.includes("claims/")).map(note => note.slice(0, 120));
  const list = (name: string, values: string[]) => `## ${name}\n${values.length ? values.slice(-4).map(value => `- ${value}`).join("\n") : "- none"}`;
  const body = [
    `# Level ${level} review`, "",
    `Outcome: ${state.state}; actions used ${state.actions_used}; completed ${state.levels_completed}/${state.win_levels}.`,
    "", "## Compressed trajectory", "",
    trajectory || "- no transition facts", "", list("Memory (claims)", memory), "",
    list("Model", model), "", list("Method (lib)", method), "", list("Tool", tool), "",
    "## Three questions", "",
    "1. Which attribution actually caused the repeated or fatal transitions?",
    "2. What one executable artifact would prevent that failure or encode the successful pattern?",
    "3. What is the next safe probe, and what observation would falsify it?", ""].join("\n");
  writeFileSync(path, body.slice(0, 3000), "utf8");
  return "work/replay/" + `level_${level}.md`;
}

export function estimateTokens(message: any): number {
  const parts = typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content ?? [];
  return parts.reduce((sum: number, part: any) => sum + (part.type === "image" ? IMAGE_TOKENS
    : Math.ceil((part.type === "text" ? part.text : part.type === "thinking" ? part.thinking : JSON.stringify(part.arguments ?? "")).length / 4)), 4);
}

/** A block is a user-role message plus the assistant and tool turns after it, so a call never loses its result.
 * Hysteresis keeps the previous cut until the retained estimate passes cap, then drops whole blocks to target. */
export function evict(input: any[], cap: number, target: number, extraBlocks: number, anchor = 0) {
  const lastState = input.findLastIndex(message => message.role === "custom" && message.customType === STATE_TYPE);
  const messages = input.map((message, index) => index === lastState || message.role !== "custom" || message.customType !== STATE_TYPE ? message
    : { ...message, content: message.content.filter((part: any) => part.type !== "image") });
  const starts = messages.flatMap((message, index) => message.role === "user" || message.role === "custom" ? [index] : []);
  const sizes = messages.map(estimateTokens), before = sizes.reduce((sum, size) => sum + size, 0);
  let cut = Math.min(anchor, Math.max(0, messages.length - 1));
  let removed = sizes.slice(0, cut).reduce((sum, size) => sum + size, 0), blocks = 0;
  if (before - removed > cap || extraBlocks > 0)
    for (const next of starts.filter(start => start > cut && start <= lastState)) {
      if (before - removed <= target && blocks >= extraBlocks) break;
      removed = sizes.slice(0, next).reduce((sum, size) => sum + size, 0);
      cut = next;
      blocks += 1;
    }
  return { messages: messages.slice(cut), blocks, removed, before, cut };
}

/** Folding (context level 2): old tool results collapse to their `[env]` line; images are stripped. Pairing stays intact. */
export function fold(input: any[], keepBlocks: number, applied?: Map<string, any[]>) {
  const starts = input.flatMap((message, index) => message.role === "user" || message.role === "custom" ? [index] : []);
  const cutoff = keepBlocks > 0 && starts.length > keepBlocks ? starts[starts.length - keepBlocks] : 0;
  let folded = 0;
  if (!cutoff) return { messages: input, folded };
  const messages = input.map((message, index) => {
    if (index >= cutoff || message.role !== "toolResult" || !Array.isArray(message.content) || applied?.has(message.toolCallId)) return message;
    const previousCount = folded;
    const content = message.content.flatMap((part: any) => {
      if (part.type === "image") { folded += 1; return []; }
      if (part.type !== "text") return [part];
      const lines = part.text.split("\n");
      const kept = lines.filter((line: string) => line.startsWith("[env]") || line.trimStart().startsWith("[DISCOVERY")).join("\n") || lines[0] || "";
      if (kept === part.text) return [part];
      folded += 1;
      return [{ type: "text", text: `${kept}\n[folded ${part.text.length} chars]` }];
    });
    if (folded === previousCount) return message;
    if (typeof message.toolCallId === "string") applied?.set(message.toolCallId, content);
    return { ...message, content };
  });
  return { messages, folded };
}

/** Collapse pure-observation python toolResults (no `[env]` line) once a later acting toolResult exists.
 * Never folds consult, read_component, reflect_component, or other non-python tool results. */
export function foldPreActionObservations(input: any[], applied?: Map<string, any[]>) {
  const toolNames = new Map<string, string>();
  for (const m of input) {
    if (m.role === "assistant" && Array.isArray(m.content)) {
      for (const p of m.content) {
        if (p?.type === "toolCall" && typeof p.id === "string" && typeof p.name === "string")
          toolNames.set(p.id, p.name);
      }
    }
  }
  let lastActed = -1;
  for (let i = input.length - 1; i >= 0; i -= 1) {
    const m = input[i];
    if (m.role === "toolResult" && Array.isArray(m.content)
        && m.content.some((p: any) => p.type === "text" && /(?:^|\n)\[env\]/.test(p.text))) {
      lastActed = i;
      break;
    }
  }
  if (lastActed <= 0) return { messages: input, folded: 0 };
  const discoveryAt = input[lastActed].content.some((part: any) => part.type === "text" && part.text.includes("[DISCOVERY:"));
  const discoverySupport = discoveryAt
    ? input.findLastIndex((message, index) => index < lastActed && message.role === "toolResult" &&
      (message.toolName === "python" || toolNames.get(message.toolCallId) === "python"))
    : -1;
  let folded = 0;
  const messages = input.map((message, index) => {
    if (index >= lastActed || index === discoverySupport || message.role !== "toolResult" || !Array.isArray(message.content) || applied?.has(message.toolCallId)) return message;
    const toolName = message.toolName ?? (typeof message.toolCallId === "string" ? toolNames.get(message.toolCallId) : undefined);
    if (toolName !== undefined && toolName !== "python") return message;
    const texts = message.content.filter((p: any) => p.type === "text").map((p: any) => p.text);
    const joined = texts.join("\n");
    if (!joined || /(?:^|\n)\[env\]/.test(joined) || joined.includes("[folded ")) return message;
    folded += 1;
    const content = [{ type: "text", text: `[folded pre-action observe: ${joined.length} chars]` }];
    if (typeof message.toolCallId === "string") applied?.set(message.toolCallId, content);
    return { ...message, content };
  });
  return { messages, folded };
}

/** Compaction (context level 3): summarizes older blocks while keeping a sliding tail of recent blocks/tokens. */
export function compactHistoryWithCut(
  input: any[],
  summary: string,
  opts?: { targetTokens?: number; minKeepBlocks?: number; keepRecentTokens?: number },
): { messages: any[]; cut: number } | null {
  const starts = input.flatMap((message, index) => message.role === "user" || message.role === "custom" ? [index] : []);
  const last = starts.at(-1) ?? 0;
  if (last <= 0) return null;
  const sizes = input.map(estimateTokens);
  const summaryMsg = { role: "user", content: [{ type: "text", text: summary }] };
  const summaryTokens = estimateTokens(summaryMsg);
  const minKeepBlocks = Math.max(1, opts?.minKeepBlocks ?? 3);
  const keepRecentTokens = Math.max(0, opts?.keepRecentTokens ?? 16000);
  const targetTokens = opts?.targetTokens;
  let cut = last;
  let keptTokens = sizes.slice(cut).reduce((sum, n) => sum + n, 0);
  let keptBlocks = 1;
  for (let i = starts.length - 2; i >= 1; i -= 1) {
    if (keptBlocks >= minKeepBlocks && keptTokens >= keepRecentTokens) break;
    const candidate = starts[i];
    const blockTokens = sizes.slice(candidate, cut).reduce((sum, n) => sum + n, 0);
    if (targetTokens !== undefined && summaryTokens + keptTokens + blockTokens > targetTokens) break;
    cut = candidate;
    keptTokens += blockTokens;
    keptBlocks += 1;
  }
  return { messages: [summaryMsg, ...input.slice(cut)], cut };
}

export function compactHistory(
  input: any[],
  summary: string,
  opts?: { targetTokens?: number; minKeepBlocks?: number; keepRecentTokens?: number },
) {
  return compactHistoryWithCut(input, summary, opts)?.messages ?? null;
}

export function installLayered(pi: ExtensionAPI, python: Python, options: LayeredOptions, adapter: LayeredEnvAdapter = arcEnvAdapter) {
  const store = join(options.root, "harness");
  mkdirSync(store, { recursive: true });
  const episodicMemory = new EpisodicMemoryStore(join(store, "episodic-memory.json"));
  const write = (file: string, row: Record<string, unknown>) => appendFileSync(join(store, file), JSON.stringify(row) + "\n", "utf8");
  const log = (kind: string, row: Record<string, unknown>) => write("layered.jsonl", { t: new Date().toISOString(), kind, segment, ...row });
  const promptV2 = Boolean(options.harnessProfile && (options.promptV2 ?? process.env.ARC_LAYERED_PROMPT_V2 === "1"));
  const [, ...parts] = prompt(promptV2 ? "arc_layered_state_v2.md" : "arc_layered_state.md").split(/^## (\w+)\s*$/m);
  const template = Object.fromEntries(parts.flatMap((name, index) => index % 2 ? [] : [[name, parts[index + 1].trim()]])) as
    Record<"state" | "reminder" | "nudge", string>;
  const flags: Record<string, boolean> = { expect: false, graph: false, work: false, model: false, tags: false,
    claims: false, ...options.flags };
  flags.no_model = !flags.model;
  flags.prompt_v2 = promptV2;
  flags.active_harness = promptV2;
  flags.model_service = flags.model; // Integrated S3 APIs remain optional with the model capability.
  const system = options.harnessProfile && options.minimalBasePrompt && !promptV2
    ? readFileSync(new URL("./prompts/arc_layered_system_minimal.md", import.meta.url), "utf8")
        .replace(/\{\{\?(\w+)\}\}\n?([\s\S]*?)\{\{\/\1\}\}\n?/g, (_, flag, body) => flags[flag] ? body : "")
        .replaceAll("{{color_legend}}", COLOR_LEGEND)
        .replaceAll("{{max_actions_per_call}}", String(options.maxActionsPerCall))
    : adapter.systemPrompt(flags, options.maxActionsPerCall, Boolean(options.harnessProfile));
  let memory: Record<string, string> = {};
  const primeP1 = options.primeP1 ?? process.env.ARC_LAYERED_PRIME_P1 === "1";
  const primeP2 = options.primeP2 ?? process.env.ARC_LAYERED_PRIME_P2 === "1";
  const primeP3 = options.primeP3 ?? process.env.ARC_LAYERED_PRIME_P3 === "1";
  const primeP4 = options.primeP4 ?? process.env.ARC_LAYERED_PRIME_P4 === "1";
  const components = options.harnessProfile || primeP1 || primeP2 || primeP3 || primeP4
    ? new LayeredComponents(join(store, "components"))
    : undefined;
  const cognitiveCore = options.harnessProfile && adapter.policy ? new CognitiveCore(adapter.policy()) : undefined;
  const correctiveMax = adapter.policy?.().correctiveMax ?? Number(process.env.ARC_LAYERED_CORRECTIVE_MAX ?? 4);
  const tsEnabled = Boolean(options.harnessProfile && (options.orchestrationTs ?? process.env.ARC_LAYERED_ORCHESTRATION_TS === "1"));
  const exact = (item: Component): ExactRef => ({ kind: item.kind, name: item.name, version: item.version, hash: item.hash });
  const eligibleComponents = () => components?.list().filter(item => !item.retired && !["dormant", "variant_broken", "semantic_suspect", "quarantined"].includes(item.status ?? "")) ?? [];
  let policyCoordinator: ReturnType<typeof createPolicyCoordinator> | undefined;
  let policyEvent = 0, policyLevel = 0;
  let nativeBaseline: string[] = [];
  const policyProjectionParts = new WeakSet<object>();
  const activeHarnessMsgs = new WeakSet<object>();
  function policyView(): LoopView {
    const s = python.state();
    const modelSnap = python.capabilitySnapshot?.()?.model as any;
    const lvlKey = String(s.level);
    const curBucket = (modelSnap?.live?.[lvlKey]?.tested ?? 0) >= 3 ? modelSnap.live[lvlKey] : modelSnap?.by_level?.[lvlKey];
    const verified = Boolean(modelSnap && !modelSnap.error && !modelSnap.runtime_error &&
      (modelSnap.verified || (curBucket?.tested > 0 && curBucket.correct / Math.max(1, curBucket.tested) >= 0.7)));
    const repeatFatals = levelSteps.filter(f => f.level === s.level && f.death && f.same_death).length;
    const fatalCount = (fatalLedgerByLevel.get(s.level) ?? []).length;
    const rawFacts = readFactMemoryText(6000);
    const factsCount = rawFacts ? rawFacts.split(/\r?\n/).filter(l => l.trim().startsWith("- ")).length : 0;
    return { level: s.level, pass: loopPass,
      lastPass: lastPassResult
        ? {
            failures: lastPassResult.failures,
            new_states: lastPassResult.new_states,
            no_progress: lastPassResult.no_progress,
            completed: lastPassResult.completed,
            same_repeats: lastPassResult.same_repeats,
            observe_limits: lastPassResult.observe_limits,
            untried_here: lastPassResult.untried_here,
            frontier_states: lastPassResult.frontier_states,
            completion_done: lastPassResult.completion_done,
            completion_progress_delta: lastPassResult.completion_progress_delta,
            goal_falsified: lastPassResult.goal_falsified,
          }
        : { failures: 0, new_states: 0, no_progress: false, completed: false, same_repeats: 0, observe_limits: 0, untried_here: s.untried_here_count ?? 0, frontier_states: s.frontier_states_count ?? 0, goal_falsified: false },
      budget: { actionsLeft: s.budget_left ?? 0, passActionsLeft: Math.max(0, (currentLoopSpec.max_actions_per_pass ?? 12) - passActions), timeLeftMs: Math.max(0, options.segmentSeconds * 1000 - (Date.now() - segmentStart)) },
      components: eligibleComponents().map(exact), outputs: {},
      model: { exists: Boolean(modelSnap), verified, tested: Number(curBucket?.tested ?? modelSnap?.tested ?? 0), correct: Number(curBucket?.correct ?? modelSnap?.correct ?? 0) },
      factMemory: { factsCount, fatalCount, repeatFatals } };
  }
  function isConsultAllowedByPolicy(name: string): { allowed: boolean; reason?: string } {
    const effective = policyCoordinator?.current()?.effective;
    if (!effective) return { allowed: true };
    if (!effective.use.tools.nativeAllow.includes("consult")) {
      return { allowed: false, reason: "consult excluded by active orchestration policy" };
    }
    if (name === "reframer") return { allowed: true };
    const item = components?.current("subagent", name);
    if (!item || item.retired || ["dormant", "variant_broken", "semantic_suspect", "quarantined"].includes(item.status ?? "")) {
      return { allowed: false, reason: "unknown or inactive subagent" };
    }
    if (effective.use.subagent.offer.length > 0 && !effective.use.subagent.offer.some(ref => ref.name === name && ref.version === item.version && ref.hash === item.hash)) {
      return { allowed: false, reason: "subagent excluded or stale under active orchestration policy" };
    }
    return { allowed: true };
  }
  function syncGuardConfig() {
    const effective = policyCoordinator?.current()?.effective;
    const live = components?.list().filter(item => item.status !== "dormant" && item.status !== "variant_broken") ?? [];
    const loopSpec = deriveLoopSpec(live);
    const modeOverlay = evaluateLoopModes(loopSpec, computeModeSignals(safeState()));
    const activePreflights = [...new Set([
      ...(modeOverlay.preflight ?? []),
      ...(autoBindings.preflights?.length ? autoBindings.preflights : autoBindings.preflight ? [autoBindings.preflight] : []),
    ])].filter(name => {
      const item = components?.current("tool", name);
      return Boolean(item && !item.retired && !["probation", "semantic_suspect", "variant_broken", "dormant"].includes(item.status ?? ""));
    });
    const policyPreflights = effective?.guards?.preflightTools.map(ref => ref.name) ?? [];
    const mergedPreflights = [...new Set([...policyPreflights, ...activePreflights])];
    const config: ActiveGuardConfig = {
      block_known_noop: effective?.guards?.blockKnownNoop ?? (modeOverlay.guards.includes("block_known_noop") || loopSpec.anti_repeat_noop === true),
      block_known_fatal_edge: effective?.guards?.blockKnownFatalEdge ?? modeOverlay.guards.includes("block_known_fatal_edge"),
      hard_fatal_guard: effective?.guards?.hardFatalGuard ?? modeOverlay.guards.includes("hard_fatal_guard"),
      preflight_tools: mergedPreflights,
    };
    python.setActiveGuards?.(config);
    python.setPreflightTool?.(mergedPreflights[0]);
  }
  function syncPolicyTools() {
    const effective = policyCoordinator?.current()?.effective;
    const cap = effective ? Math.min(options.maxActionsPerCall, effective.flow.maxActionsPerPass - passActions, python.state().budget_left ?? options.maxActionsPerCall) : options.maxActionsPerCall;
    python.setComponentPolicy?.({ allow: effective?.use.tools.componentAllow ?? null, maxActionsPerCall: Math.max(0, cap) });
    if (nativeBaseline.length && pi.setActiveTools) pi.setActiveTools(effective
      ? [...effective.use.tools.nativeAllow, ...effective.use.tools.componentAllow.map(ref => ref.name)].filter(name => nativeBaseline.includes(name)) : nativeBaseline);
    syncGuardConfig();
  }
  function initializePolicy(ctx: any) {
    if (!tsEnabled || policyCoordinator) return;
    nativeBaseline = pi.getActiveTools?.() ?? [];
    const persistence = createPolicyPersistence({ entries: () => ctx?.sessionManager?.getEntries?.() ?? [], append: (kind, data) => pi.appendEntry(kind, data) });
    policyCoordinator = createPolicyCoordinator({ persistence,
      eligible: () => eligibleComponents().map(exact),
      sourceValid: (ref, level) => eligibleComponents().some(item => item.kind === ref.kind && item.name === ref.name && item.version === ref.version && item.hash === ref.hash && item.format === POLICY_FORMAT
        && sourceHash(`${POLICY_FORMAT}\0${item.body}`) === ref.hash
        && (item.scope === "game" || components?.stats(item.kind, item.name)?.updated_level === level)),
      bounds: () => ({ nativeAllowed: nativeBaseline, nativeRequired: ["reflect_component", "read_component"].filter(name => nativeBaseline.includes(name)), componentsAllowed: eligibleComponents().filter(item => item.kind === "tool").map(item => item.name), maxActionsPerPass: currentLoopSpec.max_actions_per_pass ?? 12, maxActionsPerCall: options.maxActionsPerCall, remainingPassActions: policyView().budget.passActionsLeft }),
      emit: log });
    policyEvent = policyCoordinator.eventCursor();
    policyLevel = python.state().level;
    syncPolicyTools();
  }
  async function consumePolicy(kind: LoopEvent["kind"]) {
    if (!policyCoordinator) return;
    const state = python.state();
    const stopped = Boolean((endReason && endReason !== "action") || lastStop === "error" || lastStop === "length" || state.state === "WIN" || state.budget_left === 0 || state.level_budget_left === 0);
    try { await policyCoordinator.consume({ id: ++policyEvent, kind: state.level !== policyLevel ? "level_changed" : kind }, policyView(), { safe: true, stopped, level: state.level }); }
    catch (error) { log("orchestration_boundary_error", { error: String(error) }); }
    policyLevel = state.level;
    syncPolicyTools();
  }
  if (tsEnabled) {
    python.componentIdentity = name => { const item = components?.current("tool", name); return item ? exact(item) : undefined; };
    pi.on("turn_end", async () => { await consumePolicy("tools_completed"); });
    pi.on("tool_call", event => {
      syncPolicyTools();
      const policy = policyCoordinator?.current()?.effective;
      if (policy && !policy.use.tools.nativeAllow.includes(event.toolName) && !policy.use.tools.componentAllow.some(ref => ref.name === event.toolName)) return { block: true, reason: "Tool excluded by active orchestration policy" };
    });
  }
  if (options.harnessProfile && adapter.policy?.().deterministicGraphFriction && process.env.ARC_LAYERED_GRAPH_FRICTION === "1") {
    python.setDeterministicGraphFriction?.(true);
  }
  const publicationJournal = join(store, "tool-publication-pending.json");
  function recoverToolPublication() {
    if (!components || !existsSync(publicationJournal)) return;
    const pending = JSON.parse(readFileSync(publicationJournal, "utf8")) as { files: Record<string, string>; heads: Record<string, number> };
    const dir = join(options.root, "work", "lib");
    mkdirSync(dir, { recursive: true });
    const names = new Set([...Object.keys(pending.files), ...readdirSync(dir).filter(name => /^[a-z][a-z0-9_]*\.py$/.test(name))]);
    for (const name of names) {
      if (!/^[a-z][a-z0-9_]*\.py$/.test(name)) continue;
      const path = join(dir, name), id = name.slice(0, -3), head = components.current("tool", id);
      const source = existsSync(path) ? readFileSync(path, "utf8") : undefined;
      const committed = head && head.version !== pending.heads[id] && head.body === source;
      if (committed) continue;
      const previous = pending.files[name];
      if (previous !== undefined) writeFileSync(path, previous, "utf8");
      else if (existsSync(path)) unlinkSync(path);
    }
    unlinkSync(publicationJournal);
  }
  recoverToolPublication();
  let notebook: Record<string, string> = {};
  let trail: string[] = [];
  let lastReviewCallback = "";
  let lastReviewPath = "";
  let capabilityContext = readCapabilityContext(options.root);
  let shownCapabilities = "", recoveryText = "", contextWarning = false, warningAnchor = -1, capabilitiesDirty = false;
  try { memory = JSON.parse(readFileSync(join(store, "memory.json"), "utf8")); } catch {}
  try { notebook = JSON.parse(readFileSync(join(store, "notebook.json"), "utf8")); } catch {}
  lastReviewCallback = readReviewCallback(options.root);
  const levelSteps: StepFact[] = [];
  const attemptSteps: StepFact[] = [];
  let lastFailedAttemptSteps: StepFact[] = [];
  const freshAttemptMetrics = (): AttemptMetrics => ({ py_calls: 0, py_errors: 0, truncated: 0, observe_limits: 0, errors: [] });
  const freshCycleMetrics = (): CycleMetrics => ({ python_calls: 0, observation_calls: 0, actions: 0, frame_changes: 0, errors: 0 });
  let attemptMetrics: AttemptMetrics = freshAttemptMetrics();
  let cycleMetrics = freshCycleMetrics();
  type EvolutionRecord = { kind: Kind | "consult" | "model"; name: string; version?: number; level: number; step: number;
    actionsSince: number; newStatesSince: number; deathsSince: number;
    baseline?: { unchecked: number; repeats: number; actions: number; loopPass?: number; loopBrakes?: number; loopCompleted?: number } };
  let lastEvolution: EvolutionRecord | null = null;
  let finishedLevelEvolution: EvolutionRecord | null = null;
  const WINDOW_SIZE = 12;
  const recentSteps: StepFact[] = [];
  const recentCalls: Array<{ errors: number; truncated: number; tools: number }> = [];
  let finishedLevelSteps: StepFact[] = [], finishedLevelNumber = 0;
  let finishedLevelMetrics: AttemptMetrics | null = null;
  const staleNoticed = new Set<string>();
  let lastStuckAuditStep = -1, stuckAuditsThisLevel = 0, lastDeathAuditStep = -1, lastAuditBoundary = "";
  let strategyReadinessAuditedLevel = -1, lastResetChurnAuditStep = -1;
  let started = false, segment = 0, segmentStart = 0, segmentTokens = 0, segmentActions = 0, idle = 0, decision = 0, extraBlocks = 0;
  let nonActingPythonCallsThisLevel = 0;
  let rawEstimate = 0, rollThreshold = 0, evictAnchorIndex = 0, foldEstimateAnchor = 0;
  let foldAnchorIndex = Number.NaN;
  const appliedFoldedResults = new Set<string>();
  const reasoningProjection = new SettledReasoningProjection();
  const appliedFolds = options.monotonicFold && !options.recoverableFold ? new Map<string, any[]>() : undefined;
  let actedThisTurn = false, observeCallsThisTurn = 0, observeLimitHitThisTurn = false, consecutiveObserveTurns = 0;
  let pendingObserveCheckpoint = 0, postCompact = false, postCompactRequestSeen = false;
  let semanticFallback: { anchor: any; key: string; summary: string } | undefined;
  const actionToolNames = new Map<string, string>(), loggedMisroutes = new Set<string>();
  const disabledChildLevels = new Map<string, number>();
  function disableChildService(service: string, level: number, reason: string) {
    if (disabledChildLevels.get(service) === level) return;
    disabledChildLevels.set(service, level);
    log("child_service_disabled", { service, level, reason });
  }
  function recoverActionTool(message: any, record = false): any {
    const toolName = message.toolName ?? actionToolNames.get(message.toolCallId);
    if (message.role !== "toolResult" || message.isError !== true || !/^submit_actions?$/i.test(toolName ?? "")) return message;
    const key = message.toolCallId ?? createHash("sha256").update(JSON.stringify(message)).digest("hex");
    if (record && !loggedMisroutes.has(key)) {
      loggedMisroutes.add(key);
      const state = python.state();
      log("native_submit_actions_misroute", { level: state.level, step: state.step, tool_name: toolName, post_compact: postCompact });
    }
    const content = Array.isArray(message.content) ? message.content : [{ type: "text", text: String(message.content ?? "") }];
    if (content.some((part: any) => part.type === "text" && part.text.includes(ACTION_TOOL_RECOVERY))) return message;
    return { ...message, content: [...content, { type: "text", text: ACTION_TOOL_RECOVERY }] };
  }
  const fatalLedgerByLevel = new Map<number, string[]>();
  let lastFactsHash = "";
  let pendingFactsInjectAfterCompact = false;

  function recordFatalStep(fact: StepFact) {
    if (!fact.death) return;
    const list = fatalLedgerByLevel.get(fact.level) ?? [];
    const boxPart = fact.change_box ? ` box=${JSON.stringify(fact.change_box)}` : "";
    const sig = `${fact.action}${boxPart}`;
    const entry = `s${fact.step} ${fact.action} try${fact.tries}${boxPart}${fact.same_death ? " [REPEAT_FATAL]" : ""}`;
    const next = list.filter(item => !item.includes(` ${sig}`));
    next.push(entry);
    fatalLedgerByLevel.set(fact.level, next.slice(-12));
  }

  function renderFatalLedger(level: number, limit = 8): string {
    const list = fatalLedgerByLevel.get(level) ?? [];
    if (!list.length) return "";
    return `KNOWN FATAL TRANSITIONS (L${level}):\n${list.slice(-limit).map(item => `- ${item}`).join("\n")}`;
  }

  function readFactMemoryText(limit = 3500): string {
    const factsPath = join(options.root, "work", "FACTS.md");
    if (!existsSync(factsPath)) return "";
    try {
      const raw = readFileSync(factsPath, "utf8").trim();
      return raw ? clipHeadTail(raw, limit) : "";
    } catch {
      return "";
    }
  }

  function renderLibSignatures(work: string, limit = 1500): string {
    const libDir = join(work, "lib");
    if (!existsSync(libDir)) return "";
    try {
      const lines: string[] = [];
      for (const name of (readdirSync(libDir) as string[]).filter(f => /^[a-z][a-z0-9_]*\.py$/.test(f)).sort()) {
        const src = readFileSync(join(libDir, name), "utf8");
        const defs = src.match(/^def\s+[a-zA-Z0-9_]+\([^)]*\).*$/gm) ?? [];
        const doc = src.match(/^\s*"""([^"\n]{1,120})/m)?.[1]?.trim() ?? "";
        lines.push(`work/lib/${name}: ${defs.slice(0, 3).join("; ") || "module"}${doc ? ` — ${doc}` : ""}`);
      }
      return lines.length ? `work/lib signatures:\n${clipHeadTail(lines.join("\n"), limit)}` : "";
    } catch {
      return "";
    }
  }

  function syncFactMemory(level: number, step: number) {
    const raw = readFactMemoryText(6000);
    if (!raw) return;
    const hash = createHash("sha256").update(raw).digest("hex");
    if (hash === lastFactsHash) return;
    lastFactsHash = hash;
    try { (pi as any).appendEntry?.("arc-fact-memory", { level, step, hash, facts: raw }); } catch {}
  }

  function extractSummaryFacts(summary: string): Array<{ kind: "confirmed" | "refuted"; text: string }> {
    const results: Array<{ kind: "confirmed" | "refuted"; text: string }> = [];
    let currentKind: "confirmed" | "refuted" | null = null;
    for (const rawLine of summary.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      if (/^(?:#+\s*)?(?:\d+\.\s*)?\*{0,2}Verified Mechanics\*{0,2}/i.test(line)) { currentKind = "confirmed"; continue; }
      if (/^(?:#+\s*)?(?:\d+\.\s*)?\*{0,2}Falsified Assumptions(?:\s*&\s*Dead Ends)?\*{0,2}/i.test(line)) { currentKind = "refuted"; continue; }
      if (/^(?:#{1,6}\s+|\d+\.\s+\*{2}|Current Position|Open Questions|Cross-Level Knowledge|Workspace Artifacts)/i.test(line)) {
        currentKind = null; continue;
      }
      if (!currentKind) continue;
      const cleaned = line.replace(/^[-*•]\s*/, "").replace(/\s+/g, " ").trim().slice(0, 240);
      if (cleaned.length < 6 || /^none$/i.test(cleaned)) continue;
      results.push({ kind: currentKind, text: cleaned });
      if (results.length >= 16) break;
    }
    return results;
  }

  function mergeFactsIntoWorkspace(entries: Array<{ kind: "confirmed" | "refuted"; text: string }>, level: number, step: number) {
    if (!entries.length) return;
    const workDir = join(options.root, "work");
    const factsPath = join(workDir, "FACTS.md");
    let existing = "";
    try { if (existsSync(factsPath)) existing = readFileSync(factsPath, "utf8"); } catch {}
    const byKey = new Map<string, string>();
    const order: string[] = [];
    for (const rawLine of existing.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      const key = (line.includes("] ") ? line.split("] ", 2)[1] : line).trim().toLowerCase();
      if (!byKey.has(key)) order.push(key);
      byKey.set(key, line);
    }
    for (const item of entries) {
      const key = item.text.toLowerCase();
      const formatted = `- [L${level} s${step} ${item.kind}] ${item.text}`;
      if (!byKey.has(key)) order.push(key);
      byKey.set(key, formatted);
    }
    const lines = order.slice(-60).map(key => byKey.get(key)!).filter(Boolean);
    try {
      mkdirSync(workDir, { recursive: true });
      writeFileSync(factsPath, lines.join("\n") + "\n", "utf8");
      syncFactMemory(level, step);
    } catch {}
  }

  function renderLevelContinuity(state: LayeredState): string {
    const rows = levelSteps.filter(f => f.level === state.level && f.action !== "RESET");
    if (!rows.length && !state.action_invariant) return "";
    const distinctStates = rows.filter(f => f.new).length;
    const sameRepeats = rows.filter(f => f.same).length;
    const deaths = rows.filter(f => f.death).length;
    const inv = state.action_invariant ? ` | invariant_drift: ${state.action_invariant}` : "";
    return `LEVEL CONTINUITY (L${state.level}): actions=${rows.length}, new_states=${distinctStates}, same_repeats=${sameRepeats}, deaths=${deaths}${inv}`;
  }

  function resumeSummary(summary: string): string {
    const state = python.state(), work = join(options.root, "work");
    const files = existsSync(work) ? (readdirSync(work, { recursive: true }) as string[])
      .filter(name => !name.startsWith(".")).slice(0, 24).map(name => `work/${name.replaceAll("\\", "/")}`) : [];
    const artifacts = [files.length ? files.join("\n") : "(no workspace files)"];
    const fatalBlock = renderFatalLedger(state.level, 8);
    if (fatalBlock) artifacts.push(fatalBlock);
    for (const name of ["FACTS.md", "WORKING.md", "model.py"]) {
      const path = join(work, name);
      if (existsSync(path)) artifacts.push(`work/${name}:\n${clipHeadTail(readFileSync(path, "utf8"), 6000)}`);
    }
    const libSigs = renderLibSignatures(work, 1500);
    if (libSigs) artifacts.push(libSigs);
    const [, ...parts] = prompt("arc_layered_compact.md").split(/^## (\w+)\s*$/m);
    const sections = Object.fromEntries(parts.flatMap((name, index) => index % 2 ? [] : [[name, parts[index + 1].trim()]]));
    const values: Record<string, string> = { summary, level: String(state.level), step: String(state.step),
      win_levels: String(state.win_levels), state: state.state, actions_used: String(state.actions_used),
      budget: (state.budget_left === undefined ? "" : ` | run budget left ${state.budget_left}`)
        + (state.level_budget_left === undefined ? "" : ` | level budget left ${state.level_budget_left}`),
      workspace_files_block: artifacts.join("\n\n") };
    return sections.resume_user.replace(/\{\{(\w+)\}\}/g, (_, key) => values[key] ?? "");
  }
  let hostReframerBriefing = "";
  const hostAutoConsultsByLevel = new Map<number, number>();
  let toolBuildFreeUsedThisTurn = false;
  let consecutiveLengthStops = 0, currentRequestOutputTokens = options.outputTokens;
  let activeHarnessCall: string | null = null;
  const maxLengthRecoveries = options.maxLengthRecoveries ?? Number(process.env.ARC_LAYERED_MAX_LENGTH_RECOVERIES ?? 2);
  let endReason: string | undefined, lastStop: string | undefined, pending: ActionBatch | null = null;
  let shownFrame: number[][] | null = null, shownLevel = 0;
  let lastStateDigest = "";
  const boardInventoryEnabled = options.boardInventory ?? Boolean(options.harnessProfile);
  const levelChangedColors = new Set<number>();
  let lastSkillIndex = "";
  const consultsByLevel = new Map<number, number>();
  const decisionTrace: DecisionTraceBlock[] = [];
  let currentTraceBlock: DecisionTraceBlock | null = null;
  let lastEvoTraceIndex = 0;
  let boundaryReviewsThisLevel: Array<{ step: number; boundary: string; decision: string; exit_reason: string; mutations: string[]; note: string }> = [];
  let lastConsultOnLevel: { name: string; step: number; question: string; answer: string } | null = null;
  const quarantinedStrategies = new Set<string>();
  const semanticLast = new Map<string, { hash: string; value: string }>();
  const semanticDriftAudited = new Set<string>();
  const pendingReadOnlyTools = new Set<string>();
  const observationScripts: Array<{ level: number; skeleton: string; code: string }> = [];
  let pendingObservationOffload: string | undefined;
  const observationOffloadAudited = new Set<number>();
  const autoBindingsPath = join(store, "auto-bindings.json");
  let autoBindings: { state_tool?: string; completion_check?: string; preflight?: string; preflights?: string[] } = {};
  try { autoBindings = JSON.parse(readFileSync(autoBindingsPath, "utf8")); } catch {}
  let liveProgress: { done: boolean; progress?: number; detail?: string } | undefined;
  async function bindPublishedOutputs(trials: NonNullable<PythonOutcome["trialCalls"]>,
    published: Array<{ name: string; version: number }>, signal?: AbortSignal,
    rejectedOut?: Record<string, string>, replayNotices?: Record<string, string>): Promise<Record<string, string>> {
    const boundRoles: Record<string, string> = {};
    if (!components) return boundRoles;
    for (const { name, version } of published) {
      const item = components.current("tool", name);
      const isZeroArg = Boolean(item?.summary.endsWith("()"));
      const isPreflight = Boolean(item && (item.summary.endsWith("(frame,action)") || /^\s*#\s*role:\s*preflight\b/mi.test(item.body)));
      if (!item || (!isZeroArg && !isPreflight) || item.retired ||
          ["dormant", "variant_broken", "semantic_suspect", "probation"].includes(item.status ?? "")) continue;
      if (/\b(?:submit_actions|arc_action|reflect_component)\s*\(/.test(item.body)) continue;
      let trial = trials.find(row => row.name === name && row.ok && row.output !== undefined);
      if (!trial) {
        const trialCode = isPreflight
          ? `trial_at(len(all_history) - 1, ${name}, current_frame, {"action": (valid_actions[0] if valid_actions else "UP")})`
          : `trial_at(len(all_history) - 1, ${name})`;
        // TASK cannot call trial_at itself. Reuse its isolated read-only evaluator at publication.
        const checked = await python.run(trialCode, signal,
          { forbidActions: true, parentReadonlyTools: true });
        trial = checked.trialCalls?.find(row => row.name === name && row.ok && row.output !== undefined);
        log("tool_auto_trial", { name, version, ok: Boolean(trial), error: checked.error ?? null,
          level: safeState().level, step: safeState().step, metrics: checked.metrics });
      }
      const role = inferAutoBindRole(
        isPreflight
          ? { validated: Boolean(trial), readOnly: true, requiredArgs: 2, active: true, declaredRole: "preflight" }
          : { validated: Boolean(trial), readOnly: true, requiredArgs: 0, active: true },
        trial?.output,
      );
      if (!role) continue;
      if (role === "preflight" && python.dryRunGuardReplay) {
        const replay = await python.dryRunGuardReplay({ preflight_name: name, level: safeState().level });
        if (replay.blocked_unconfirmed_steps?.length) {
          log("guard_replay_unconfirmed", { name, version, steps: replay.blocked_unconfirmed_steps });
          if (replayNotices) replayNotices[name] = `replay blocked steps with limited recorded continuation: ${replay.blocked_unconfirmed_steps.join(",")}`;
        }
        if (replay.blocked_progress_steps.length > 0 || replay.errors.length > 0) {
          const reason = replay.errors.length
            ? `replay errors: ${replay.errors[0]}`
            : `blocked historical progress steps ${replay.blocked_progress_steps.join(",")}`;
          components.markStatus("tool", name, "variant_broken");
          log("tool_precommit_rejected", { name, version, role: "preflight", blocked_progress_steps: replay.blocked_progress_steps, errors: replay.errors });
          if (rejectedOut) rejectedOut[name] = reason;
          continue;
        }
      }
      if (role === "completion_check" && python.dryRunCompletionCheck) {
        const cc = await python.dryRunCompletionCheck(name);
        if (cc.tested && !cc.valid) {
          const reason = cc.error
            ? `win replay error: ${cc.error}`
            : `pre_done=${cc.pre_done}, post_done=${cc.post_done} (expected false -> true)`;
          components.markStatus("tool", name, "variant_broken");
          log("tool_precommit_rejected", { name, version, role: "completion_check", pre_done: cc.pre_done, post_done: cc.post_done, error: cc.error });
          if (rejectedOut) rejectedOut[name] = reason;
          continue;
        }
      }
      autoBindings[role] = name;
      if (role === "preflight") {
        autoBindings.preflights = [...new Set([...(autoBindings.preflights ?? []), name])];
        syncGuardConfig();
      }
      boundRoles[name] = role;
      writeFileSync(autoBindingsPath, JSON.stringify(autoBindings), "utf8");
      log("tool_auto_bound", { name, version, role, level: safeState().level, step: safeState().step });
    }
    return boundRoles;
  }
  function verifiedOffload(live: Component[]) {
    return live.find(item => item.kind === "tool" && item._host?.offload_verified && !item.retired
      && !["probation", "semantic_suspect", "variant_broken", "dormant"].includes(item.status ?? ""));
  }
  function observationSkeleton(code: string): string {
    return code.replace(/#[^\n]*/g, "").replace(/\s+/g, "").slice(0, 300);
  }
  function isCurrentLevelModelWorking(modelSnap: any, level: number): boolean {
    if (!modelSnap || modelSnap.error) return false;
    const key = String(level);
    const liveCur = modelSnap.live?.[key];
    const backCur = modelSnap.by_level?.[key];
    const bucket = (liveCur?.tested ?? 0) >= 3 ? liveCur : backCur;
    if (!bucket || (bucket.tested ?? 0) <= 0) return false;
    return (bucket.correct / Math.max(1, bucket.tested)) >= 0.7;
  }
  function computeLowNoveltyChurn(state: LayeredState): boolean {
    const stepsOnLevel = levelSteps.filter(f => f.level === state.level && f.action !== "RESET");
    if (stepsOnLevel.length < 16) return false;
    const recent16 = stepsOnLevel.slice(-16);
    const recentSame = recent16.filter(f => f.same).length;
    const levelNew = stepsOnLevel.filter(f => f.new).length;
    const levelDeaths = stepsOnLevel.filter(f => f.death).length;
    return recentSame >= 6 || (stepsOnLevel.length >= 20 && (levelNew / stepsOnLevel.length) < 0.35) || levelDeaths >= 3;
  }

  function computeModeSignals(state: LayeredState): LoopModeSignals {
    const stepsOnLevel = levelSteps.filter(f => f.level === state.level && f.action !== "RESET");
    const sameRepeats = stepsOnLevel.filter(f => f.same).length;
    const deaths = stepsOnLevel.filter(f => f.death).length;
    const repeatFatals = stepsOnLevel.filter(f => f.death && f.same_death).length;
    const newStates = stepsOnLevel.filter(f => f.new).length;
    const modelSnap = python.capabilitySnapshot?.()?.model as any;
    return {
      model_verified: isCurrentLevelModelWorking(modelSnap, state.level),
      progress_delta: lastPassResult?.completion_progress_delta ?? 0,
      repeat_fatal: repeatFatals,
      stale_steps: state.stale_steps,
      goal_falsified: lastGoalFalsified,
      same_repeats: sameRepeats,
      repeat_ratio: stepsOnLevel.length ? Number((sameRepeats / stepsOnLevel.length).toFixed(3)) : 0,
      failures: lastPassResult?.failures ?? deaths,
      new_states: newStates,
      observe_calls: nonActingPythonCallsThisLevel,
      deaths,
    };
  }

  function deriveOrchestration(state: LayeredState, live: Component[], strategyBroken = false) {
    const orchItem = live.find(item => item.kind === "orchestration" && item.format !== POLICY_FORMAT);
    const parsed = orchItem ? parseOrchestrationBody(orchItem.body) : {};
    const parsedLoopSpec = orchItem ? parseLoopSpec(orchItem.body) : undefined;
    const modeOverlay = parsedLoopSpec?.modes ? evaluateLoopModes(parsedLoopSpec, computeModeSignals(state)) : undefined;
    const orchStats = orchItem ? components?.stats("orchestration", orchItem.name) : undefined;
    const orchUpdatedStep = orchStats && orchStats.updated_level === state.level ? orchStats.updated_step : -1;
    const deathsOnLevel = levelSteps.filter(f => f.level === state.level && f.death).length;
    const deathsSinceOrch = levelSteps.filter(f => f.level === state.level && f.death && f.step > orchUpdatedStep).length;
    const reframeThreshold = parsed.reframe_after_failures ?? parsed.reframe_after_deaths ?? 2;
    const inReframe = deathsSinceOrch >= reframeThreshold || strategyBroken || state.stale_steps >= 16 || modeOverlay?.mode === "REFRAME";
    const modelSnap = python.capabilitySnapshot?.()?.model as any;
    const hasWorkingModel = isCurrentLevelModelWorking(modelSnap, state.level);
    const hasStrategyCard = live.some(item => item.kind === "memory" && item.layer === "L4" && (item.scope ?? "level") === "level");
    const hasStableProgress = levelSteps.filter(f => f.level === state.level && (f.changed || f.new) && !f.death).length >= 2 && consecutiveSurprises === 0;
    const autoMode: OrchestrationMode = inReframe ? "REFRAME"
      : ((hasStrategyCard && !strategyBroken && hasStableProgress) || hasWorkingModel) ? "EXPLOIT"
      : "EXPLORE";
    const discovery = [...levelSteps].reverse().find(f => f.level === state.level && f.new && f.changed && f.action !== "RESET" && !f.death);
    const afterDiscovery = discovery ? levelSteps.filter(f => f.level === state.level && f.step > discovery.step) : [];
    const followed = afterDiscovery.filter(f => f.action !== "RESET").length;
    const activeDiscovery = discovery && !afterDiscovery.some(f => f.action === "RESET") && followed < 2 &&
      (!levelSteps.at(-1)?.after_hash || levelSteps.at(-1)?.after_hash === discovery.after_hash);
    const mode: OrchestrationMode = inReframe ? "REFRAME" : (modeOverlay?.mode ?? (activeDiscovery ? "EXPLOIT" : (primeP3 && compiledLoop ? compiledLoop.phase : (parsed.mode ?? autoMode))));
    const hasSkill = live.some(item => item.kind === "skill");
    const defaultHandoff = mode === "REFRAME"
      ? (options.consult !== false ? "consult(reframer/subagent) before repeating failing local tools; revise [STRATEGY]" : "stop repeating failing route; test alternative hypothesis in [STRATEGY]")
      : activeDiscovery
        ? `FOLLOW-THROUGH: stay in the newly reached state at step ${discovery!.step} and test 1–2 continuations from it before switching hypotheses`
      : mode === "EXPLOIT"
        ? "align with [STRATEGY] subgoal -> run goal-aligned tool/plan -> batch with tight expect="
        : (hasSkill ? "read matching SKILL if when fits -> 1-2 step discriminating probe with tight expect=" : "1-2 step discriminating probe with tight expect= to test [STRATEGY] hypotheses");
    const label = orchItem ? ` (${orchItem.name} v${orchItem.version})` : "";
    const batchPart = modeOverlay?.max_batch !== undefined
      ? ` | max_batch=${modeOverlay.max_batch}`
      : parsed.batch_hint ? ` | batch: ${parsed.batch_hint}` : "";
    const modeTag = modeOverlay?.modeName ? `${mode}/${modeOverlay.modeName}` : mode;
    const offerPart = modeOverlay?.offer_subagent ? ` | offer=${modeOverlay.offer_subagent}` : "";
    const line = `ORCHESTRATION [${modeTag}]${label}: ${modeOverlay?.handoff ?? parsed.handoff ?? parsed.note ?? defaultHandoff}${batchPart}${offerPart}`;
    return { mode, orchItem, parsed, deathsOnLevel, inReframe, line, modeOverlay,
      discovery: activeDiscovery ? { ...discovery!, followups: followed } : undefined };
  }
  function deriveLoopSpec(live: Component[]): LoopSpec {
    const orchItem = live.find(item => item.kind === "orchestration" && item.format !== POLICY_FORMAT);
    const parsed = orchItem ? parseLoopSpec(orchItem.body) : undefined;
    const overlay = parsed?.modes || parsed?.bind ? evaluateLoopModes(parsed, computeModeSignals(safeState())) : undefined;
    const merged: LoopSpec | undefined = parsed ? {
      ...parsed,
      ...(overlay?.method ? { method: overlay.method } : {}),
      ...(overlay?.max_batch !== undefined ? { max_batch: overlay.max_batch } : {}),
      ...(overlay?.max_actions_per_pass !== undefined ? { max_actions_per_pass: overlay.max_actions_per_pass } : {}),
      ...(overlay?.handoff ? { handoff: overlay.handoff } : {}),
      ...(overlay?.state_tool && !parsed.state_tool ? { state_tool: overlay.state_tool } : {}),
      ...(overlay?.completion_check && !parsed.completion_check ? { completion_check: overlay.completion_check } : {}),
    } : undefined;
    return effectiveLoopSpec(primeP3 && orchItem?._host?.binding_state === "invalid_fallback" && compiledLoop
      ? { ...merged, goal: compiledLoop.goal, method: compiledLoop.method, completion_check: compiledLoop.completion_check,
          state_tool: compiledLoop.state_tool, anti_repeat_noop: compiledLoop.anti_repeat_noop }
      : merged?.state_tool ? merged : { ...merged, state_tool: autoBindings.state_tool ?? verifiedOffload(live)?.name, completion_check: merged?.completion_check ?? autoBindings.completion_check });
  }
  let compiledLoop: CompiledLoopGraph | undefined;
  let consultContext: any;
  let consultTool: any;
  function refreshLoopBinding() {
    if (!primeP3 || !components) return;
    const item = components.list("orchestration").find(entry => entry.format !== POLICY_FORMAT && entry.status !== "dormant" && entry.status !== "variant_broken");
    if (!item) { compiledLoop = undefined; return; }
    const parsed = parseLoopSpec(item.body);
    const invalidJson = item.body.trim().startsWith("{") && Object.keys(parsed).length === 0;
    const completionIsFrameComparison = parsed.completion_check &&
      /^current_frame\.(?:state|level|step|levels_completed)\s*(?:==|!=)\s*(?:'[^']*'|"[^"]*"|\d+)$/.test(parsed.completion_check);
    const refs = [parsed.method, completionIsFrameComparison ? undefined : parsed.completion_check, parsed.state_tool].filter(Boolean).map(name => {
      const target = components.list().find(entry => (entry.kind === "tool" || entry.kind === "skill" || entry.kind === "subagent") && entry.name === name && entry.status !== "dormant" && entry.status !== "variant_broken" && entry.status !== "semantic_suspect");
      return { kind: target?.kind ?? "tool" as Kind, name: name!, version: target?.version, resolved: Boolean(target) };
    });
    const missing = refs.filter(ref => !ref.resolved);
    const fallback = invalidJson || missing.length > 0;
    if (fallback && !compiledLoop && item._host?.compiled)
      compiledLoop = item._host.compiled as CompiledLoopGraph;
    const meta: HostBindingMeta = { refs, binding_state: fallback ? "invalid_fallback" : "bound",
      binding_note: invalidJson ? "invalid LoopSpec JSON; previous valid graph retained" : missing.length ? `unresolved: ${missing.map(ref => ref.name).join(", ")}` : "compiled",
      compiled: fallback ? (compiledLoop ?? compileLoopGraph({})) : compileLoopGraph(parsed, compiledLoop) };
    if (JSON.stringify(item._host) !== JSON.stringify(meta)) components.refreshHostMeta("orchestration", item.name, meta);
    if (!fallback) compiledLoop = compileLoopGraph(parsed, item._host?.binding_state === "invalid_fallback" ? undefined : compiledLoop);
  }

  function computeLoopSignals(batch: ActionBatch | null, state: LayeredState) {
    return arcEnvAdapter.loopSignals?.({ batch, state: state.state, budget_left: state.budget_left, level_budget_left: state.level_budget_left }) ?? {
      executed: batch?.executed ?? 0,
      new_states: batch?.steps?.filter(f => f.new).length ?? 0,
      failures: batch?.steps?.filter(f => f.death).length ?? 0,
      surprises: batch?.surprise ? 1 : 0,
      completed: Boolean(batch?.level_changed) || state.state === "WIN",
      budget_exhausted: state.budget_left === 0 || state.level_budget_left === 0,
      time_exhausted: false,
      facts: [],
    };
  }

  function resetLoopCounters() {
    loopPass = 0;
    loopNoProgressStreak = 0;
    lastCompletionProgress = undefined;
    lastPassResult = undefined;
    compiledLoop = undefined;
    passActions = 0; passNewStates = 0; passFailures = 0; passSurprises = 0;
    passResets = 0; passSameRepeats = 0; passObserveLimits = 0;
    lastGoalFalsified = false;
    passFactsSnapshot = new Set();
    loopBrakeAuditedLevel = -1;
    loopGoalAuditedLevel = -1;
  }

  function collectPassFacts(): string[] {
    if (!components || !python.memoryCheckStats) return [];
    const facts: string[] = [];
    for (const item of components.list("memory")) {
      for (const [rule] of Object.entries(item.verify ?? {})) {
        const id = `${item.name}/${rule}`;
        const st = python.memoryCheckStats[id];
        if (!st || !st.checked) continue;
        const key = `${id}:${st.support}/${st.checked}/${st.counter}/${st.unscoped ? 1 : 0}`;
        if (passFactsSnapshot.has(key)) continue;
        passFactsSnapshot.add(key);
        facts.push(`${id} ${st.unscoped ? "unscoped" : st.counter ? `contradicted (${st.counter})` : `held ${st.support}/${st.checked}`}`);
      }
    }
    return facts.slice(0, 6);
  }

  async function closeLoopPass(state: LayeredState, ctx: any): Promise<void> {
    if (!components) return;
    const live = components.list().filter(item => item.status !== "dormant" && item.status !== "variant_broken");
    const spec = deriveLoopSpec(live);
    if (primeP3) { refreshLoopBinding(); compiledLoop ??= compileLoopGraph(spec); }
    const explicitLoop = Boolean(spec.goal || spec.completion_check || spec.method);
    const maxIter = spec.max_iterations ?? LOOP_LIMITS.max_iterations.default;
    const envSignals = computeLoopSignals(null, state);
    let completionResult: { done: boolean; progress?: number; detail?: string; error?: string } | undefined;
    if (spec.completion_check && python.runCompletionCheck) {
      completionResult = await python.runCompletionCheck(spec.completion_check);
    }
    const envCompleted = envSignals.completed || endReason === "level_change" || state.state === "WIN";
    const completed = completionResult ? completionResult.done === true : envCompleted;
    const goalFalsified = Boolean(completionResult && !completionResult.error && completionResult.done === true && !envCompleted);
    if (goalFalsified) {
      lastGoalFalsified = true;
      log("goal_hypothesis_falsified", { name: spec.completion_check ?? null, level: state.level, step: state.step, progress: completionResult?.progress ?? null, detail: completionResult?.detail ?? null });
    } else if (completionResult && !completionResult.error && completionResult.done === false) {
      lastGoalFalsified = false;
    }
    const prevProgress = lastCompletionProgress;
    let progressAdvanced = false;
    let completionProgressDelta: number | null = null;
    if (completionResult !== undefined && typeof completionResult.progress === "number") {
      if (prevProgress !== undefined) completionProgressDelta = completionResult.progress - prevProgress;
      progressAdvanced = completionResult.progress > (prevProgress ?? -Infinity);
      lastCompletionProgress = completionResult.progress;
    }
    if (passActions === 0) {
      // provider-timeout / observe-only pass: neither progress nor regress.
    } else if (completed || passNewStates > 0 || progressAdvanced) {
      loopNoProgressStreak = 0;
    } else {
      loopNoProgressStreak += 1;
    }
    const decision = evaluateLoopChecks({
      pass: loopPass,
      max_iterations: maxIter,
      budget_exhausted: envSignals.budget_exhausted,
      time_exhausted: envSignals.time_exhausted,
      no_progress_streak: loopNoProgressStreak,
      no_progress_after: spec.no_progress_after ?? LOOP_LIMITS.no_progress_after.default,
      completed,
    });
    loopBrakeCount += decision.kind === "brake" ? 1 : 0;
    loopCompletedCount += decision.kind === "completed" ? 1 : 0;
    const passResult: PassResult = {
      pass: loopPass,
      max_iterations: maxIter,
      executed: passActions,
      new_states: passNewStates,
      failures: passFailures,
      surprises: passSurprises,
      same_repeats: passSameRepeats,
      observe_limits: passObserveLimits,
      untried_here: state.untried_here_count ?? 0,
      frontier_states: state.frontier_states_count ?? 0,
      completed,
      completion_done: completionResult ? completionResult.done : undefined,
      completion_progress: completionResult?.progress,
      completion_progress_delta: completionProgressDelta,
      goal_falsified: goalFalsified,
      no_progress: decision.kind === "brake" && decision.reason === "no_progress",
      facts: collectPassFacts(),
    };
    lastPassResult = passResult;
    if (primeP3 && compiledLoop) compiledLoop = advanceLoopGraph(compiledLoop, passResult, passResult.facts.some(fact => fact.includes("contradicted")));
    log("loop_check", { pass: loopPass, level: state.level, step: state.step, decision: decision.kind,
      reason: decision.kind === "brake" ? decision.reason : null, no_progress_streak: loopNoProgressStreak,
      max_iterations: maxIter, completed, goal_falsified: goalFalsified });
    if (completionResult) log("completion_check", { pass: loopPass, level: state.level, step: state.step,
      check: spec.completion_check, done: completionResult.done,
      progress: completionResult.progress ?? null, detail: completionResult.detail ?? null, error: completionResult.error ?? null });
    log("pass_result", { ...passResult, resets: passResets });

    if (explicitLoop && decision.kind === "brake" && loopBrakeAuditedLevel !== state.level && evolutionEnabled && ctx?.model && ctx?.modelRegistry?.streamSimple) {
      if ((cognitiveCore ? cognitiveCore.canEvolve("loop_brake", state.step, computeEvidenceKey(state)) : correctiveAudits < correctiveMax) && state.state !== "WIN" && state.budget_left !== 0 && state.level_budget_left !== 0) {
        const receipt = await runCorrectiveEvolution("loop_brake", levelSteps, state, ctx,
          () => { loopBrakeAuditedLevel = state.level; });
        if (receipt) pendingLoopEvolutionReceipt = receipt;
      }
    } else if (explicitLoop && decision.kind === "completed" && spec.completion_check && loopGoalAuditedLevel !== state.level && evolutionEnabled && ctx?.model && ctx?.modelRegistry?.streamSimple) {
      if (cognitiveCore ? cognitiveCore.canEvolve("loop_goal_completed", state.step, computeEvidenceKey(state)) : correctiveAudits < correctiveMax) {
        const receipt = await runCorrectiveEvolution("loop_goal_completed", levelSteps, state, ctx,
          () => { loopGoalAuditedLevel = state.level; });
        if (receipt) pendingLoopEvolutionReceipt = receipt;
      }
    }

    const levelEnding = endReason === "level_change" || endReason === "win" || endReason === "budget" || endReason === "game_over";
    if (!levelEnding) loopPass += 1;
    passActions = 0; passNewStates = 0; passFailures = 0; passSurprises = 0;
    passResets = 0; passSameRepeats = 0; passObserveLimits = 0;
    await consumePolicy("pass_closed");
  }

  const ensureTraceBlock = (st?: LayeredState): DecisionTraceBlock => {
    if (!currentTraceBlock) {
      const s = st ?? safeState();
      currentTraceBlock = {
        decision: decision + 1, level: s.level, stepStart: s.step, stepEnd: s.step,
        reasoningTail: "", pythonCalls: [], actions: [], consults: [],
      };
      decisionTrace.push(currentTraceBlock);
      if (decisionTrace.length > 200) {
        const drop = decisionTrace.length - 200;
        decisionTrace.splice(0, drop);
        lastEvoTraceIndex = Math.max(0, lastEvoTraceIndex - drop);
      }
    }
    return currentTraceBlock;
  };
  try {
    for (const line of readFileSync(join(store, "layered.jsonl"), "utf8").split("\n")) {
      if (!line) continue;
      const row = JSON.parse(line);
      if (row.kind === "consult" && row.attempted === true) consultsByLevel.set(row.level, (consultsByLevel.get(row.level) ?? 0) + 1);
    }
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  const safeState = (): LayeredState => {
    try { return python.state(); }
    catch { return { level: 1, levels_completed: 0, win_levels: 0, state: "NOT_FINISHED", step: 0, actions_used: 0, valid_actions: [], frame: [], stale_steps: 0, unchecked_batches: 0, mini_review: null }; }
  };
  const collectMemoryChecks = () => components
    ? components.list("memory").filter(item => item.status !== "dormant").flatMap(item => Object.entries(item.verify ?? {}).map(([rule, expr]) => ({ id: `${item.name}/${rule}`, expr })))
    : [];
  const formatComponentLine = (item: Component) =>
    `${item.kind.toUpperCase()} ${item.name} v${item.version}: ${item.body}` +
    (item.kind === "memory" ? formatVerifySummary(item.name, item.verify, python.memoryCheckStats) : "");
  const registeredTools = new Set<string>();
  let activeBoundTool: string | null = null;
  const shownTurns = new Map<string, Set<number>>();
  const lastPublishError = new Map<string, string>();
  let pythonBin: string | undefined;
  function checkPythonSyntax(source: string, mode: "exec" | "eval" = "exec"): string | null {
    for (const bin of pythonBin ? [pythonBin] : ["python3", "python"]) {
      const res = spawnSync(bin, ["-c", `import ast,sys; ast.parse(sys.stdin.read(), mode='${mode}')`], { input: source, encoding: "utf8" });
      if (res.error && (res.error as NodeJS.ErrnoException).code === "ENOENT") continue;
      pythonBin = bin;
      return res.status === 0 ? null : (res.stderr?.trim().slice(0, 300) || `exit ${res.status}`);
    }
    return mode === "eval" ? "Python interpreter unavailable for verify validation" : null;
  }
  function linkSkillMeta(item: Component): HostBindingMeta {
    const tools = components ? components.list("tool").filter(tool => tool.status !== "dormant" && tool.status !== "variant_broken") : [];
    const names = new Set(tools.map(tool => tool.name));
    const mentions = [...new Set([...item.body.matchAll(/`([A-Za-z_][A-Za-z0-9_]*)`|\b([A-Za-z_][A-Za-z0-9_]*)\s*\(/g)]
      .map(match => match[1] ?? match[2]).filter(name => names.has(name)))];
    const refs = mentions.map(name => {
      const tool = tools.find(entry => entry.name === name)!;
      return { kind: "tool" as const, name, version: tool.version, callable: tool.summary, resolved: tool.status !== "variant_broken" };
    });
    const missing = item._host?.refs?.filter(ref => !refs.some(current => current.name === ref.name)) ?? [];
    return {
      ...(item._host?.auto_scope ? { auto_scope: item._host.auto_scope } : {}),
      ...((refs.length || missing.length) ? { refs: [...refs, ...missing.map(ref => ({ ...ref, resolved: false }))] } : {}),
      binding_state: missing.length ? "stale_ref"
        : refs.length === 1 ? "bound" : refs.length > 1 ? "partial" : "unbound",
      binding_note: missing.length ? `missing tool: ${missing.map(ref => ref.name).join(", ")}`
        : refs.length === 1 ? `run via harness.run_skill(${item.name})`
        : refs.length > 1 ? `multiple tools: ${refs.map(ref => ref.name).join(", ")}`
        : missing.length ? `missing tool: ${missing.map(ref => ref.name).join(", ")}`
        : "no matching active tool",
    };
  }
  function refreshSkills() {
    if (!components || !(primeP1 || primeP2)) return;
    for (const item of components.list("skill")) {
      const previous = item._host;
      const meta = linkSkillMeta(item);
      if (JSON.stringify(previous) === JSON.stringify(meta)) continue;
      components.refreshHostMeta("skill", item.name, meta);
      log("skill_binding", { name: item.name, state: meta.binding_state, tools: (meta.refs ?? []).map(ref => ref.name) });
    }
  }
  function updateMemoryProofs(state: LayeredState) {
    if (!components) return;
    for (const item of components.list("memory")) {
      const rules = Object.keys(item.verify ?? {}).map(rule => python.memoryCheckStats?.[`${item.name}/${rule}`]).filter(rule => rule && !rule.unscoped);
      const buckets: Record<string, { support: number; counter: number }> = {};
      for (const rule of rules) for (const [level, bucket] of Object.entries(rule.by_level ?? {})) {
        const total = buckets[level] ??= { support: 0, counter: 0 };
        total.support = Math.max(total.support, bucket.support); total.counter += bucket.counter;
      }
      const proof = components.updateProof(item.name, state.level, buckets);
      if (proof) log("component_proof", { name: item.name, status: proof.status, level: state.level, buckets });
    }
  }
  function applyCycleStepFacts(batch: ActionBatch | null, outcome: PythonOutcome) {
    for (const fact of outcome.steps ?? batch?.steps ?? []) {
      cycleMetrics.actions += 1;
      cycleMetrics.frame_changes += fact.new || fact.changed ? 1 : 0;
      if (fact.death) cycleMetrics.errors += 1;
    }
    if (outcome.error) cycleMetrics.errors += 1;
  }
  function searchComponents(query: string, kind?: string, limit = 5) {
    if (!components) return [];
    const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
    return components.list(kind as Kind | undefined).filter(item => item.status !== "dormant" && item.status !== "variant_broken")
      .map(item => ({ score: terms.reduce((sum, term) =>
        sum + (item.name.includes(term) ? 3 : 0) + (item.summary.toLowerCase().includes(term) ? 2 : 0) + (item.body.toLowerCase().includes(term) ? 1 : 0)), item }))
      .filter(row => row.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, Math.max(1, Math.min(20, limit)))
      .map(({ item }) => ({ kind: item.kind, name: item.name, version: item.version, summary: item.summary,
        status: item.status ?? "active", binding_state: item._host?.binding_state ?? "unbound" }));
  }
  async function handleHarnessRequest(request: Record<string, any>): Promise<{ result?: unknown; error?: string }> {
    if (!components) return { error: "components disabled" };
    if (activeHarnessCall) return { error: "nested harness calls are blocked" };
    const st = safeState();
    if (request.op === "overview") {
      return { result: {
        state: { level: st.level, step: st.step, mode: deriveOrchestration(st, components.list().filter(item => item.status !== "dormant" && item.status !== "variant_broken")).mode },
        components: components.list().filter(item => item.status !== "dormant" && item.status !== "variant_broken")
          .map(item => ({ kind: item.kind, name: item.name, version: item.version, summary: item.summary,
            status: item.status ?? "active", binding_state: item._host?.binding_state ?? "unbound" })),
      } };
    }
    if (request.op === "search") {
      const query = String(request.query ?? "");
      if (!query.trim()) return { error: "query is required" };
      return { result: searchComponents(query, request.kind, Number(request.limit ?? 5)) };
    }
    if (request.op === "get") {
      try {
        const item = components.current(request.kind as Kind, String(request.name ?? ""));
        if (!item) return { error: "no active component" };
        components.recordRead(item.kind, item.name, st.level, st.step);
        return { result: { kind: item.kind, name: item.name, version: item.version, summary: item.summary,
          status: item.status ?? "active", body: item.body, verify: item.verify ?? null, _host: item._host ?? null } };
      } catch (error) { return { error: String(error) }; }
    }
    if (request.op === "verify_stats") {
      return { result: python.memoryCheckStats ?? {} };
    }
    if (request.op === "loop_state") {
      if (!primeP3) return { error: "loop_state requires P3" };
      refreshLoopBinding();
      const spec = deriveLoopSpec(components.list());
      compiledLoop ??= compileLoopGraph(spec);
      const orchestration = components.list("orchestration")[0];
      return { result: { ...compiledLoop, binding_state: orchestration?._host?.binding_state ?? "unbound",
        binding_note: orchestration?._host?.binding_note ?? null, last_pass: lastPassResult ?? null } };
    }
    if (request.op === "consult") {
      if (!primeP4 || !consultTool) return { error: "consult requires P4" };
      if (!consultContext?.model) return { error: "consult model is unavailable" };
      const data = request.data == null ? "" : `\nAdditional data: ${JSON.stringify(request.data).slice(0, 1000)}`;
      const reply = await consultTool.execute("harness-consult", { name: String(request.name ?? ""),
        question: `${String(request.question ?? "").slice(0, 500)}${data}`, include_trajectory: true }, undefined, undefined, consultContext);
      const answer = reply.content?.filter((part: any) => part.type === "text").map((part: any) => part.text).join("\n") ?? "";
      return reply.isError ? { error: answer } : { result: answer };
    }
    if (request.op === "save_memory") {
      if (!primeP2) return { error: "save_memory requires P2" };
      const name = String(request.name ?? "");
      const body = String(request.body ?? "");
      if (!name.trim()) return { error: "name is required" };
      if (!body.trim()) return { error: "body is required" };
      const existing = components.current("memory", name);
      const op = existing ? "revise" : "add";
      const result = await executeReflectComponent({ op, kind: "memory", name, body,
        verify: request.verify ?? existing?.verify }, "parent");
      if (!result.ok) return { error: result.text };
      const item = components.current("memory", name);
      if (primeP1 || primeP2) {
        components.recordRefinement({ actor: "task", trigger: "inband_memory", target: `memory/${name}@v${item?.version ?? 0}`,
          op, prev_version: existing?.version ?? null, evidence: body.slice(0, 200) });
      }
      return { result: { name, version: item?.version ?? 0, status: item?.status ?? "active" } };
    }
    if (request.op === "run_skill") {
      const item = components.current("skill", String(request.name ?? ""));
      if (!item) return { error: "unknown skill" };
      const refs = item._host?.refs ?? [];
      const toolName = refs.length === 1 ? refs[0].name : undefined;
      if (item._host?.binding_state !== "bound" || !toolName) return { error: `skill is ${item._host?.binding_state ?? "unbound"}` };
      if (activeBoundTool === toolName) return { error: "recursive tool invocation is blocked" };
      activeHarnessCall = `skill/${item.name}`;
      try {
        const tool = components.current("tool", toolName);
        if (!tool || tool.retired || tool.status === "dormant" || tool.status === "variant_broken")
          return { error: `bound tool is unavailable: ${toolName}` };
        const fnName = tool.summary.endsWith("()") ? tool.summary.slice(0, -2) : tool.summary;
        const args = tool.summary.endsWith("()") ? "" : `__import__('json').loads(__import__('base64').b64decode('${Buffer.from(JSON.stringify(request.kwargs ?? {})).toString("base64")}').decode())`;
        activeBoundTool = toolName;
        const outcome = await python.run(`print(repr(${toolName}.${fnName}(${args})))`, undefined,
          { parentReadonlyTools: true, publishTools: false });
        const ok = !outcome.error;
        const text = outcome.text;
        const callState = safeState();
        components.recordInvocation("skill", item.name, callState.level, callState.step, { ok });
        components.recordInvocation("tool", toolName, callState.level, callState.step, { ok });
        log("run_skill", { skill: item.name, tool: toolName, ok, level: callState.level, step: callState.step });
        if (!ok) return { error: outcome.error ?? text.split("\n").at(-1) };
        const firstLine = text.split("\n")[0]?.replace(/^'|'$/g, "") ?? "";
        return { result: firstLine || text };
      } catch (error) { return { error: String(error) }; }
      finally { activeHarnessCall = null; activeBoundTool = null; }
    }
    return { error: `unknown harness op: ${request.op}` };
  }
  function publishTools(allowed?: ReadonlySet<string>, defaultScope?: "level" | "game"): { published: Array<{ name: string; version: number }>; failed: Array<{ name: string; error: string }> } {
    const published: Array<{ name: string; version: number }> = [];
    const failed: Array<{ name: string; error: string }> = [];
    if (!components) return { published, failed };
    const dir = join(options.root, "work", "lib");
    if (!existsSync(dir)) return { published, failed };
    const st = safeState();
    for (const file of readdirSync(dir).filter(name => /^[a-z][a-z0-9_]*\.py$/.test(name))) {
      const name = file.slice(0, -3);
      if (allowed && !allowed.has(name)) continue;
      const source = readFileSync(join(dir, file), "utf8");
      const match = new RegExp(`^def\\s+(${name}|run)\\s*\\(\\s*([^)\\n]*)\\)\\s*(?:->[^:\\n]+)?\\s*:`, "m").exec(source);
      if (!match) { failed.push({ name, error: "tool entry function not found or invalid signature" }); continue; }
      const [, fn, rawArgs] = match;
      const trimmedArgs = rawArgs.trim();
      const zeroArg = trimmedArgs === "";
      const singleArg = /^[a-zA-Z_]\w*(?:\s*:[^=]+)?(?:\s*=.*)?$/.test(trimmedArgs);
      const isPreflightRole = /^\s*#\s*role:\s*preflight\b/mi.test(source);
      const twoArgPreflight = isPreflightRole && /^[a-zA-Z_]\w*\s*,\s*[a-zA-Z_]\w*(?:\s*=.*)?$/.test(trimmedArgs);
      if (!zeroArg && !singleArg && !twoArgPreflight) { failed.push({ name, error: "tool entry function must take zero or one argument (or two with # role: preflight)" }); continue; }
      const syntaxErr = checkPythonSyntax(source);
      if (syntaxErr) {
        if (lastPublishError.get(name) !== `${source.length}:${syntaxErr}`) {
          lastPublishError.set(name, `${source.length}:${syntaxErr}`);
          components.recordPublishFailure(name, st.level, st.step, syntaxErr);
          log("tool_publish_failed", { name, error: syntaxErr });
        }
        failed.push({ name, error: syntaxErr });
        continue;
      }
      lastPublishError.delete(name);
      const entrySummary = zeroArg ? `${fn}()` : twoArgPreflight ? `${fn}(frame,action)` : fn;
      const active = components.current("tool", name);
      if (!active || active.body !== source || active.summary !== entrySummary) {
        const declaredScope = /^\s*#\s*scope:\s*(game|level)\s*$/m.exec(source)?.[1] as "game" | "level" | undefined;
        const scope = declaredScope ?? (active ? undefined : defaultScope);
        const layer = /^\s*#\s*layer:\s*(L[1-5])\s*$/m.exec(source)?.[1] as Component["layer"];
        const saved = components.reflect(active ? "redefine" : "define", "tool", name, source, entrySummary, undefined, undefined, { ...(scope ? { scope } : {}), ...(layer ? { layer } : {}) });
        if (active && policyCoordinator) policyCoordinator.invalidate(exact(active));
        components.recordChange("tool", name, st.level, st.step);
        if (primeP1) components.recordRefinement({ actor: "task", trigger: "inband_tool", target: `tool/${name}@v${saved.version}`, op: active ? "redefine" : "define", prev_version: active?.version ?? null, evidence: entrySummary });
        log("tool_published", { name, version: saved.version, hash: saved.hash, after_audit: lastAuditBoundary || null });
        lastEvolution = { kind: "tool", name, version: saved.version, level: st.level, step: st.step,
          actionsSince: 0, newStatesSince: 0, deathsSince: 0 };
        published.push({ name, version: saved.version });
      }
      if (twoArgPreflight || registeredTools.has(name)) continue;
      registeredTools.add(name);
      pi.registerTool({ name, label: name, executionMode: "sequential",
        description: zeroArg
          ? `Agent-authored Python function work/lib/${file} (${fn}()); pass {} or omit args.`
          : `Agent-authored Python function work/lib/${file} (${fn}(args)); pass one args object.`,
        parameters: Type.Object({ args: Type.Optional(Type.Object({})) }),
        async execute(_id, params, signal) {
          consecutiveLengthStops = 0;
          const current = components.current("tool", name)!;
          if (current.retired || current.status === "dormant" || current.status === "variant_broken") return { details: {}, isError: true, content: [{ type: "text", text: "tool unavailable in this level; await audit adaptation" }] };
          if (!existsSync(join(dir, file))) return { details: {}, isError: true, content: [{ type: "text", text: "tool source missing; restore the component version" }] };
          const latest = readFileSync(join(dir, file), "utf8");
          if (createHash("sha256").update(latest).digest("hex") !== current.hash)
            return { details: {}, isError: true, content: [{ type: "text", text: "tool source changed; wait for the next publication boundary" }] };
          const isZeroArg = current.summary.endsWith("()");
          const fnName = isZeroArg ? current.summary.slice(0, -2) : current.summary;
          const encoded = Buffer.from(JSON.stringify(params.args ?? {})).toString("base64");
          const callExpr = isZeroArg
            ? `${name}.${fnName}()`
            : `${name}.${fnName}(__import__('json').loads(__import__('base64').b64decode('${encoded}').decode()))`;
          activeBoundTool = name;
          let result: any;
          try {
            result = await pythonTool.execute(_id, { code: `print(repr(${callExpr}))` }, signal);
          } finally {
            activeBoundTool = null;
          }
          const acted = Boolean((result as any).details?.acted);
          const ok = !(result as any).isError && !(result as any).details?.error &&
            (!(result as any).terminate || acted);
          const callState = safeState();
          const firstLine = ((result as any).content?.find((p: any) => p.type === "text")?.text ?? "").split("\n")[0]?.slice(0, 120) || "error";
          const witness = ok ? undefined : `L${callState.level} s${callState.step} ${name}: ${firstLine}`;
          const stats = components.recordInvocation("tool", name, callState.level, callState.step, { ok, action_producing: acted, witness });
          recentCalls.push({ errors: ok ? 0 : 1, truncated: 0, tools: 1 });
          if (recentCalls.length > WINDOW_SIZE) recentCalls.shift();
          log("bound_invocation", { name, version: current.version, ok, action_producing: acted, level: callState.level, step: callState.step });
          if (ok) return result;
          const note = `\n[L${callState.level} s${callState.step} tool/${name} failed${stats.consecutive_failures >= 3 ? ` (${stats.consecutive_failures}x consecutive — fix or retire)` : ""}: ${firstLine}]`;
          const parts = Array.isArray((result as any).content) ? (result as any).content : [{ type: "text", text: firstLine }];
          return { ...result, isError: true, content: parts.map((p: any, idx: number) => idx === 0 && p.type === "text" ? { ...p, text: p.text + note } : p) };
        } });
    }
    if (primeP1 || primeP2) refreshSkills();
    return { published, failed };
  }
  if (primeP1 || primeP2) refreshSkills();
  python.harnessHandler = (primeP1 || primeP2 || primeP3 || primeP4) && components ? handleHarnessRequest : undefined;
  python.harnessEnabled = primeP1 || primeP2 || primeP3 || primeP4;
  if (components) python.toolAvailable = name => {
    const item = components.current("tool", name);
    return !item || (!item.retired && item.status !== "dormant" && item.status !== "variant_broken" && item.status !== "semantic_suspect");
  };
  const requests = new RequestTrace(row => write("request-events.jsonl", row), () => python.state().actions_used);
  let request: string | undefined;
  let latestContextEstimate: number | undefined;
  let requestContextEstimate: number | undefined;
  let calibratedRatio = 1.0;
  let calibratedOverhead = 0;
  let calibratedSamples = 0;
  const ratioWindow: number[] = [];
  const watermarkPath = join(store, "compaction-watermark.json");
  let watermark: CompactionWatermark = { compactedCutIndex: 0, compactedAtDecision: -100,
    compactedAtSegment: -1, triggerThreshold: 0, resumeTarget: 0, minDecisionsBetweenCompacts: 6, snapshot: null };
  if (existsSync(watermarkPath)) {
    try {
      const saved = JSON.parse(readFileSync(watermarkPath, "utf8"));
      if (Number.isInteger(saved.compactedCutIndex) && saved.compactedCutIndex >= 0) watermark = saved;
    } catch { /* A missing or partial checkpoint cannot replace the canonical session. */ }
  }

  const softLimit = () => Date.now() - segmentStart >= options.segmentSeconds * 1000 ? "soft_time"
    : segmentTokens >= options.segmentTokens ? "soft_tokens" : undefined;

  function effortProgressSummary(): string {
    const winSteps = recentSteps.slice(-WINDOW_SIZE);
    const winCalls = recentCalls.slice(-WINDOW_SIZE);
    if (!winSteps.length && !winCalls.length) return "";
    const newStates = winSteps.filter(f => f.new).length;
    const repeats = winSteps.filter(f => f.same).length;
    const mouseRegions = winSteps.filter(f => (f.region_tries ?? 0) >= 2).length;
    const tools = winCalls.reduce((s, c) => s + c.tools, 0);
    const errors = winCalls.reduce((s, c) => s + c.errors, 0);
    const truncated = winCalls.reduce((s, c) => s + c.truncated, 0);
    return `EFFORT/PROGRESS (last ${winSteps.length} actions): new_states=${newStates}, same_repeats=${repeats}, repeat_mouse_regions=${mouseRegions}, tool_uses=${tools}, py_errors=${errors}, truncated=${truncated}.`;
  }

  function formatEvolutionFeedback(evo: EvolutionRecord | null, auditLevel: number): string {
    if (!evo || evo.level !== auditLevel || !components) return "";
    const label = evo.kind === "consult"
      ? `consult/${evo.name}`
      : `${evo.kind}/${evo.name}${evo.version ? ` v${evo.version}` : ""}`;
    let detail = "";
    if (evo.kind === "tool") {
      const st = components.stats("tool", evo.name);
      if (st) detail = `used ${st.total.ok}/${st.total.invocations} ok, `;
    } else if (evo.kind === "prompt" || evo.kind === "skill") {
      if (evo.kind === "skill") {
        const st = components.stats("skill", evo.name);
        if (st) detail = `reads=${st.total.reads}, `;
      }
      if (evo.baseline) {
        const curUnchecked = safeState().unchecked_batches ?? 0;
        const curRepeats = levelSteps.filter(f => f.same).length;
        detail += `unchecked=${curUnchecked}(was ${evo.baseline.unchecked}), repeats_since=${Math.max(0, curRepeats - evo.baseline.repeats)}, `;
      }
    } else if (evo.kind === "memory") {
      const cur = components.current("memory", evo.name);
      const vs = cur ? formatVerifySummary(cur.name, cur.verify, python.memoryCheckStats).trim() : "";
      detail = vs ? `${vs}, ` : "verify=0 rules, ";
    } else if (evo.kind === "model") {
      const m = python.capabilitySnapshot?.()?.model as any;
      detail = m ? (m.error ? `error=${String(m.error).slice(0, 60)}, ` : `backtest=${m.correct ?? 0}/${m.tested ?? 0}, `) : "missing, ";
    } else if (evo.kind === "orchestration") {
      const before = evo.baseline ?? { unchecked: 0, repeats: 0, actions: 0 };
      detail += `loop pass ${before.loopPass ?? 0}->${loopPass}, brakes ${before.loopBrakes ?? 0}->${loopBrakeCount}, completed ${before.loopCompleted ?? 0}->${loopCompletedCount}, `;
    }
    return `Last evolution (L${evo.level} s${evo.step}): ${label} -> ${detail}+${evo.newStatesSince} new states, ${evo.deathsSince} deaths over ${evo.actionsSince} actions`;
  }

  function layer2Snapshot(auditLevel: number, metrics: AttemptMetrics = attemptMetrics, evo: EvolutionRecord | null = lastEvolution): string {
    if (!components) return "";
    const describeKind = (kind: Kind): string => {
      const items = components.list(kind);
      if (!items.length) return `${kind}=0`;
      const parts = items.map(item => {
        const st = components.stats(kind, item.name);
        const cur = st?.by_level[String(auditLevel)];
        if (kind === "memory") return `${item.name}@v${item.version}${formatVerifySummary(item.name, item.verify, python.memoryCheckStats)}`;
        if (kind === "skill") return `${item.name}@v${item.version}(L${auditLevel}:${cur?.reads ?? 0}r/${st?.total.reads ?? 0}r)`;
        if (kind === "tool" || kind === "subagent") return `${item.name}@v${item.version}(L${auditLevel}:${cur?.ok ?? 0}/${cur?.invocations ?? 0},tot:${st?.total.ok ?? 0}/${st?.total.invocations ?? 0})`;
        return `${item.name}@v${item.version}`;
      });
      return `${kind}=${items.length}[${parts.join(", ")}]`;
    };
    const pubFails = Object.entries(components.allStats())
      .filter(([key, st]) => key.startsWith("tool/") && st.consecutive_publish_failures > 0)
      .map(([key, st]) => `${key.slice(5)}(${st.consecutive_publish_failures}x:${st.last_publish_error?.slice(0, 60) ?? "err"})`);
    const consults = consultsByLevel.get(auditLevel) ?? 0;
    const compLine = [
      describeKind("memory"), describeKind("prompt"), describeKind("skill"), describeKind("tool"),
      describeKind("orchestration"),
      `${describeKind("subagent")}; consults L${auditLevel}=${consults}/2`,
      ...(pubFails.length ? [`publish_failed=[${pubFails.join(", ")}]`] : []),
    ].join(" | ");
    const recentErrs = [...new Set(metrics.errors)].slice(-2);
    const execLine = `python calls=${metrics.py_calls}, errors=${metrics.py_errors}, truncated=${metrics.truncated}, observe_limits=${metrics.observe_limits}` +
      (recentErrs.length ? `; recent_errors=[${recentErrs.join(" | ")}]` : "");
    const evoLine = formatEvolutionFeedback(evo, auditLevel);
    return [
      "Layer 2 (Active capabilities & execution):",
      `- Capabilities: ${compLine}`,
      `- Execution: ${execLine}`,
      ...(evoLine ? [`- ${evoLine}`] : []),
      `- Decision: adjust task actions only, or make 1 minimal update in the editable space (memory + optional verify, prompt, skills, tools via @tool or work/lib/, subagents via consult, orchestration) and verify it next.`,
    ].join("\n");
  }

  function dualAudit(
    boundary: "game_over" | "level_complete" | "stall" | "stuck" | "verify_contradiction" | "repeated_surprise" | "method_drift" | "strategy_readiness" | "reset_churn" | "loop_brake" | "loop_goal_completed",
    steps: StepFact[],
    state: LayeredState,
    auditLevel: number,
    opts?: { compact?: boolean; richWindow?: boolean; includeInventory?: boolean; metrics?: AttemptMetrics; evolution?: EvolutionRecord | null; emitLog?: boolean; limit?: number },
  ): string {
    const compact = Boolean(opts?.compact);
    const rich = Boolean(opts?.richWindow);
    const layer1: string[] = [];
    const atomicSource = auditLevel === finishedLevelNumber && finishedLevelSteps.length ? finishedLevelSteps : levelSteps;
    const atomic = atomicSource.filter(fact => fact.level === auditLevel);
    const top = new Map<number, StepFact>();
    for (const fact of [...atomic].sort((a, b) =>
      Number(b.level_up) * 10000 + Number(b.death) * 1000 + Number(b.new) * 100 + (b.causal_changed_cells ?? b.changed_cells ?? 0)
      - Number(a.level_up) * 10000 - Number(a.death) * 1000 - Number(a.new) * 100 - (a.causal_changed_cells ?? a.changed_cells ?? 0)).slice(0, 8)) top.set(fact.step, fact);
    for (const fact of atomic.slice(-4)) top.set(fact.step, fact);
    if (top.size) layer1.push("- Atomic Evidence Ledger (preserved across RESET):\n" +
      [...top.values()].sort((a, b) => a.step - b.step).map(fact => {
        const origin = fact.actor_origin ?? (fact.is_replay_prefix ? "replay_prefix" : "solver_voluntary");
        const envReset = fact.env_reset_detected ? " ENV_AUTO_RESET" : "";
        return `  s${fact.step} a${fact.attempt_id ?? 0} ${fact.before_hash ?? "?"} --${fact.action}--> ${fact.after_hash ?? "?"} origin=${origin} causal=${fact.causal_changed_cells ?? fact.changed_cells ?? 0}${fact.is_reset ? " RESET boundary" : ""}${envReset}${fact.level_up ? " LEVEL_UP" : ""}`;
      }).join("\n"));
    if (boundary === "game_over" && steps.length) {
      const dead = [...steps].reverse().find(f => f.death) ?? steps.at(-1)!;
      const tail = steps.slice(-4).map(f => `s${f.step} ${f.action}${f.death ? " DEATH" : ""}`).join(" -> ");
      const repeatNote = typeof dead.same_death === "number" ? ` (REPEATS death at step ${dead.same_death})`
        : dead.same_death ? " (REPEATS earlier death)" : "";
      const diffNote = dead.changed_cells !== undefined
        ? `, diff=${dead.changed_cells} cells${dead.change_box ? ` box=${JSON.stringify(dead.change_box)}` : ""}`
        : "";
      layer1.push(`- Fatal transition: step ${dead.step}, action ${dead.action}${repeatNote}${diffNote}; trail: ${tail}`);
    }
    if (steps.length) layer1.push(`- Trajectory:\n${compressedTrajectory(steps).slice(0, rich ? 3000 : compact ? 320 : 650)}`);
    if (state.causal_briefing) layer1.push(`- Causal summary:\n${state.causal_briefing.slice(0, rich ? 2000 : compact ? 220 : 350)}`);
    if (state.action_invariant) layer1.push(`- Invariant drift: ${state.action_invariant}`);
    if (boardInventoryEnabled && opts?.includeInventory) {
      const inv = boardInventory(state.frame, levelChangedColors);
      if (inv.line) layer1.push(`- ${inv.line}`);
      if (inv.unchanged.length) layer1.push(`- Unchanged symbols since attempt start: ${inv.unchanged.join(", ")}`);
    }
    const layer2 = layer2Snapshot(auditLevel, opts?.metrics ?? attemptMetrics, opts?.evolution !== undefined ? opts.evolution : lastEvolution);
    const legibilityLines: string[] = [];
    if (rich) {
      const strategy = components?.list("memory").find(item => item.layer === "L4" && (item.scope ?? "level") === "level" && item.status !== "dormant" && item.status !== "variant_broken");
      const strategyStep = strategy ? components?.stats("memory", strategy.name)?.updated_step ?? state.step : state.step;
      const sinceStrategy = levelSteps.filter(step => step.level === auditLevel && step.step > strategyStep);
      const skillReads = components?.list("skill").map(item => `${item.name}=${components?.stats("skill", item.name)?.total.reads ?? 0}`).join(",") || "none";
      legibilityLines.push(`- strategy_card=${strategy ? `present(v${strategy.version}, actions_since=${sinceStrategy.length}, new_states=${sinceStrategy.filter(step => step.new).length})` : "none"}; skill_reads=${skillReads}`);
      if (strategy) {
        const violations = Object.entries(python.memoryCheckStats ?? {}).filter(([key, stat]) => key.startsWith(`${strategy.name}/`) && !stat.unscoped)
          .reduce((sum, [, stat]) => sum + Number(stat.counter ?? 0), 0);
        const resets = sinceStrategy.filter(step => step.action === "RESET" && !step.is_replay_prefix && !step.death).length;
        legibilityLines.push(`- Last Strategy Compliance: violations=${violations}, voluntary_resets=${resets}, new_states=${sinceStrategy.filter(step => step.new).length}; consecutive_rewrites_without_progress=${(strategy._host?.auto_scope?.strategy_rewrites as { without_progress?: number } | undefined)?.without_progress ?? 0}`);
      }
      const surprises = decisionTrace.slice(-12).flatMap(turn => turn.pythonCalls.flatMap(call =>
        call.result.split("\n").filter(line => /SURPRISE/i.test(line)).map(line => line.slice(0, 160))));
      if (surprises.length) legibilityLines.push(`- SURPRISE: ${surprises.slice(-6).join("; ")}`);
      const witnesses = Object.entries(python.memoryCheckStats ?? {}).filter(([, stat]) => stat.counter > 0 && stat.witness);
      if (witnesses.length) legibilityLines.push(`- verify witness: ${witnesses.map(([id, stat]) => `${id}: ${stat.witness}; by_level=${JSON.stringify(stat.by_level)}`).join("; ")}`);
      const usage = components?.list().map(item => {
        const key = `${auditLevel}/${item.kind}/${item.name}`;
        const stats = components.stats(item.kind, item.name)?.by_level[String(auditLevel)];
        const mm = repeatMismatches.get(`${auditLevel}/${item.name}`) ?? 0;
        return `${item.kind}/${item.name}: shown_turns=${shownTurns.get(key)?.size ?? 0}, used_ok=${(stats?.ok ?? 0) + (stats?.reads ?? 0)}, action_aligned=${alignedUses.get(`${auditLevel}/${item.name}`) ?? 0}${mm ? `, repeat_mismatch=${mm}` : ""}`;
      });
      if (usage?.length) legibilityLines.push(`- Component use: ${usage.join("; ")}`);
      if (structuralDelta) legibilityLines.push(`- Cross-Level Structural Delta: ${structuralDelta}`);
      if (lastWinAnatomySummary) legibilityLines.push(`- Prior Win Anatomy: ${lastWinAnatomySummary}`);
      const resetAudit = computeResetAudit(atomicSource, auditLevel);
      if (resetAudit) legibilityLines.push(`- ${resetAudit.line}`);
      if (lastGoalFalsified && auditLevel === state.level) legibilityLines.push("- GOAL HYPOTHESIS FALSIFIED: bound completion_check returned done=True without level_up.");
      const observations = decisionTrace.slice(-12).flatMap(turn => turn.pythonCalls).filter(call => !call.acted);
      legibilityLines.push(`- Observation scripts: ${observations.length}; repeated structures: ${JSON.stringify(observations.map(call => call.code.replace(/\b[0-9]+\b/g, "#").replace(/\s+/g, " ").slice(0, 120)))}`);
      legibilityLines.push("- Diagnose the primary bottleneck across scales: L1 observation/delta, L2 state/progress metric, L3 causal rule/constraint, L4 high-level strategy (goal/progress criterion, frontier & continuation cost, combinatorial assumption synthesis), L5 outer loop policy (PassFacts phase transitions, completion_check, gate bounds, or component set). Cross-level contradictions require refine preconditions vs demote/retire.");
      const eff = effortProgressSummary();
      if (eff) legibilityLines.push(`- ${eff}`);
      const tail30 = levelSteps.slice(-30);
      const rep30 = tail30.filter(f => f.same).length;
      if (tail30.length) {
        const new30 = tail30.filter(f => f.new).length;
        const rst30 = tail30.filter(f => f.action === "RESET").length;
        legibilityLines.push(`- Branch reuse (last ${tail30.length}): repeats=${rep30}, new_states=${new30}, resets=${rst30}`);
      }
      const recentTrace = decisionTrace.slice(-12);
      const vacuousCalls = recentTrace.reduce((s, b) => s + b.pythonCalls.filter(p => p.result.includes("[vacuous expect=")).length, 0);
      if (vacuousCalls || (state.unchecked_batches ?? 0) > 0) {
        legibilityLines.push(`- Prediction quality: vacuous_expect_calls=${vacuousCalls} (last 12 decisions), unchecked_batches=${state.unchecked_batches ?? 0}`);
      }
      const actingDecisions = recentTrace.filter(b => b.actions.length > 0).length;
      const maxBatch = recentTrace.reduce((m, b) => Math.max(m, b.actions.length), 0);
      const largeBatches = recentTrace.filter(b => b.actions.length >= 4).length;
      legibilityLines.push(
        `- Process profile (last ${recentTrace.length} decisions): acting=${actingDecisions}, observed_max_batch=${maxBatch}, large_batches(>=4)=${largeBatches}, unchecked_batches=${state.unchecked_batches ?? 0}, vacuous_expect=${vacuousCalls}, repeats=${rep30}/${tail30.length}`,
      );
      const toolUsesTotal = components ? components.list("tool").reduce((s, t) => s + (components.stats("tool", t.name)?.total.invocations ?? 0), 0) : 0;
      legibilityLines.push(`- Tooling gap: python_calls=${(opts?.metrics ?? attemptMetrics).py_calls}, active_tools=${components?.list("tool").length ?? 0}, tool_invocations=${toolUsesTotal}`);
      const modelSnap = python.capabilitySnapshot?.()?.model as any;
      let modelStr = "world_model=none";
      if (modelSnap) {
        if (modelSnap.error) {
          modelStr = `world_model=error(${String(modelSnap.error).slice(0, 80)})`;
        } else {
          const lvlKey = String(auditLevel);
          const curBucket = modelSnap.by_level?.[lvlKey];
          const liveBucket = modelSnap.live?.[lvlKey];
          const lvlPart = curBucket ? ` (L${auditLevel}:${curBucket.correct}/${curBucket.tested})` : "";
          const livePart = (liveBucket?.tested ?? 0) > 0 ? ` L${auditLevel}_live=${liveBucket.correct}/${liveBucket.tested}` : "";
          const failPart = modelSnap.last_fail ? ` last_fail=s${modelSnap.last_fail.step} ${modelSnap.last_fail.action} off:${modelSnap.last_fail.off}` : "";
          const rtPart = modelSnap.runtime_error ? ` runtime_err=${String(modelSnap.runtime_error).slice(0, 70)}` : "";
          modelStr = `world_model=${(modelSnap.funcs ?? []).join("+") || "present"} backtest=${modelSnap.correct ?? 0}/${modelSnap.tested ?? 0}${lvlPart}${livePart}${failPart}${rtPart}`;
        }
      }
      const liveTools = components?.list("tool").filter(t => t.status !== "dormant" && t.status !== "variant_broken") ?? [];
      const l12Tools = liveTools.filter(t => t.layer === "L1" || t.layer === "L2").length;
      const l3Tools = liveTools.filter(t => t.layer === "L3").length;
      const l4Tools = liveTools.filter(t => t.layer === "L4").length;
      const otherTools = liveTools.length - l12Tools - l3Tools - l4Tools;
      const informativeTransitions = levelSteps.filter(f => f.changed || f.new).length;
      const recent12 = levelSteps.slice(-12);
      const guidedRecent = recent12.filter(f => Boolean(f.source) || f.predict_off !== null).length;
      legibilityLines.push(`- Epistemic status (L${auditLevel}): ${modelStr}; tools_by_layer=L1/L2:${l12Tools},L3:${l3Tools},L4:${l4Tools},other:${otherTools}; informative_transitions=${informativeTransitions}; guided_recent=${guidedRecent}/${recent12.length}`);
      if (components) {
        const liveNow = components.list().filter(item => item.status !== "dormant" && item.status !== "variant_broken");
        const stratCard = liveNow.find(item => item.kind === "memory" && item.layer === "L4" && (item.scope ?? "level") === "level");
        const stratContradicted = Boolean(stratCard && (stratCard.status === "contradicted" || Object.keys(stratCard.verify ?? {}).some(r => {
          const st = python.memoryCheckStats?.[`${stratCard.name}/${r}`];
          return Number(st?.counter ?? 0) > 0 && !st?.unscoped;
        })));
        const orch = deriveOrchestration(state, liveNow, stratContradicted);
        const skillReads = components.list("skill").reduce((s, sk) => s + (components.stats("skill", sk.name)?.total.reads ?? 0), 0);
        legibilityLines.push(`- Strategy & orchestration (L${auditLevel}): mode=${orch.mode}; strategy_card=${stratCard ? `${stratCard.name}@v${stratCard.version}` : "none"}; skills_reads=${skillReads}; deaths_L${auditLevel}=${orch.deathsOnLevel}; consults=${consultsByLevel.get(auditLevel) ?? 0}/2`);
      }
      if (boundaryReviewsThisLevel.length) {
        legibilityLines.push(`- Prior reviews on L${auditLevel}: ${boundaryReviewsThisLevel.map(r => `s${r.step} ${r.boundary}->${r.decision}(${r.exit_reason}${r.mutations.length ? `:${r.mutations.join(",")}` : ""}${r.note ? `:"${r.note}"` : ""})`).join("; ")}`);
      }
      if (lastConsultOnLevel) {
        legibilityLines.push(`- Last consult (${lastConsultOnLevel.name} at s${lastConsultOnLevel.step}): ${lastConsultOnLevel.answer.slice(0, 500)}`);
      }
      const lineageSummary = components?.renderLineageSummary(auditLevel);
      if (lineageSummary) legibilityLines.push(`- Search lineage (L${auditLevel}): ${lineageSummary}`);
    }
    lastAuditBoundary = boundary;
    if (opts?.emitLog !== false) log("dual_audit_shown", { boundary, level: auditLevel, step: state.step, steps: steps.length });
    const limit = opts?.limit ?? (rich ? 6000 : boundary === "level_complete" ? 1600 : boundary === "game_over" ? 1350 : 950);
    const taskBlock = [
      "Layer 1 (Task facts):",
      ...(layer1.length ? layer1 : ["- no transitions recorded yet"]),
    ].join("\n");
    const diagBlock = [layer2, ...legibilityLines].filter(Boolean).join("\n");
    if (rich) {
      const taskPart = taskBlock.slice(0, Math.max(400, Math.floor(limit * 0.6)));
      return [taskPart, diagBlock.slice(0, Math.max(0, limit - taskPart.length - 1))].filter(Boolean).join("\n");
    }
    return [taskBlock, diagBlock].filter(Boolean).join("\n").slice(0, limit);
  }

  const STUCK_BACKOFF = options.harnessProfile ? [16, 20, 28, 36, 48, 60] : [12, 16, 24, 36, 48, 60];
  const canRunStuckAudit = (actionsUsed: number) =>
    stuckAuditsThisLevel < STUCK_BACKOFF.length &&
    (lastStuckAuditStep < 0 || actionsUsed - lastStuckAuditStep >= STUCK_BACKOFF[stuckAuditsThisLevel]);

  function continuityEvidence(state: LayeredState): ContinuityEvidence {
    const verifiedConstraints: string[] = [], openContradictions: string[] = [];
    for (const item of components?.list("memory") ?? []) {
      if (item.retired || ["dormant", "variant_broken"].includes(item.status ?? "")) continue;
      for (const rule of Object.keys(item.verify ?? {})) {
        const stat = python.memoryCheckStats?.[`${item.name}/${rule}`];
        if (!stat || stat.unscoped || stat.checked <= 0) continue;
        const current = stat.by_level?.[String(state.level)];
        if (current?.counter) openContradictions.push(`${item.name}/${rule}: ${current.counter} failed${stat.witness ? ` (${stat.witness})` : ""}`);
        else if (current?.support && !stat.counter) verifiedConstraints.push(`${item.name}/${rule}: ${current.support} supported on L${state.level}`);
      }
    }
    const toolStatus = Object.fromEntries((components?.list("tool") ?? []).map(item => [item.name,
      item.retired ? "retired" : item.status === "confirmed" ? "confirmed" : item.status === "semantic_suspect" ? "semantic_suspect" : "unverified"]));
    return { verifiedConstraints, openContradictions, toolStatus,
      ...(lastStateDigest ? { workingDigestExcerpt: lastStateDigest } : {}) };
  }

  function content(batch: ActionBatch | null, nudge = false, evoOpts?: { evolutionReceipt?: string; boundaryHandled?: boolean; loopLine?: string; methodLine?: string; goalFalsifiedNote?: string }): Content {
    const state = python.state(), events: string[] = [];
    if (pendingObserveCheckpoint > 0) {
      events.push(`OBSERVE CHECKPOINT: ${pendingObserveCheckpoint} read-only calls without an action. Run one minimal probe via python(code="submit_actions([...])") or continue only if authoring work/model.py.`);
      pendingObserveCheckpoint = 0;
      cycleMetrics.observation_calls = 0;
    }
    const boundaryHandled = Boolean(evoOpts?.boundaryHandled);
    const isFreshBoard = !shownFrame || shownLevel !== state.level || Boolean(batch?.reset);
    if (isFreshBoard) levelChangedColors.clear();
    else if (shownFrame && state.frame !== shownFrame) recordFrameColorChanges(shownFrame, state.frame, levelChangedColors);
    if (consecutiveLengthStops > 0) {
      events.push(`LENGTH RECOVERY (${consecutiveLengthStops}/${maxLengthRecoveries}): the previous reply hit the output token limit before calling a tool. Keep reasoning concise; use python(code="submit_actions(['UP'])") for a warranted probe with a live valid action.`);
    }
    if (evoOpts?.evolutionReceipt) events.push(evoOpts.evolutionReceipt);
    if (evoOpts?.methodLine) events.push(evoOpts.methodLine);
    if (evoOpts?.loopLine) events.push(evoOpts.loopLine);
    if (evoOpts?.goalFalsifiedNote) events.push(evoOpts.goalFalsifiedNote);
    let inventoryShown = false;
    let dualAuditEmitted = boundaryHandled;
    const canStuckAudit = !boundaryHandled && canRunStuckAudit(state.actions_used);
    if (boardInventoryEnabled && isFreshBoard) {
      const inv = boardInventory(state.frame);
      if (inv.line) { events.push(inv.line); inventoryShown = true; }
    }
    if (components) {
      const regionStall = batch?.steps?.some(fact => (fact.region_tries ?? 0) >= 4 || (fact.same_death !== null && fact.same_death !== undefined && fact.same_death !== false));
      const lowNoveltyChurn = computeLowNoveltyChurn(state);
      const stallThreshold = options.harnessProfile ? Math.max(12, Math.min(16, options.stuckAfter > 0 ? Math.min(options.stuckAfter, 12) : 12)) : 12;
      const stalled = options.consult !== false && (state.stale_steps >= stallThreshold || regionStall || lowNoveltyChurn);
      if (stalled && !batch?.level_changed && state.state !== "GAME_OVER" && (canStuckAudit || promptV2)) {
        const consultsLeft = Math.max(0, 2 - (consultsByLevel.get(state.level) ?? 0));
        if (state.action_invariant && !events.some(e => e.startsWith("INVARIANT:"))) {
          events.push(`INVARIANT: ${state.action_invariant} — do not mistake background drift for action progress.`);
        }
        const reasonText = state.stale_steps >= stallThreshold
          ? `${state.stale_steps} steps without a new state`
          : regionStall ? "repeated failure/clicks" : "low-novelty repetition window";
        if (promptV2) {
          events.push(`STALL: ${reasonText}; consult("reframer", ...) is available (${consultsLeft}/2 left).`);
          if (canStuckAudit) {
            lastStuckAuditStep = state.actions_used;
            stuckAuditsThisLevel += 1;
          }
        } else if (canStuckAudit) {
          const ep = effortProgressSummary();
          if (ep) events.push(ep);
          const audit = dualAudit("stall", attemptSteps.length ? attemptSteps : levelSteps, state, state.level, {
            compact: true, includeInventory: !inventoryShown,
          });
          inventoryShown = true;
          dualAuditEmitted = true;
          lastStuckAuditStep = state.actions_used;
          stuckAuditsThisLevel += 1;
          events.push(`STALL: ${reasonText}; consult("reframer", ...) is available (${consultsLeft}/2 left).\n${audit}`);
        }
      }
      if (batch?.level_changed) {
        const carried: string[] = [];
        for (const item of components.list()) {
          const st = components.stats(item.kind, item.name);
          const cur = st?.by_level[String(state.level)];
          const curUsed = (cur?.invocations ?? 0) + (cur?.reads ?? 0);
          if (st && st.updated_level < state.level && curUsed === 0) {
            const past = item.kind === "skill" ? `${st.total.reads} past reads` : `${st.total.ok}/${st.total.invocations} past ok`;
            carried.push(`${item.kind}/${item.name} (${past})`);
          }
        }
        if (carried.length) events.push(`Carried from earlier levels (unverified on L${state.level}): ${carried.slice(0, 8).join(", ")}.`);
      }
      const notices: string[] = [];
      for (const item of components.list()) {
        const st = components.stats(item.kind, item.name);
        if (!st) continue;
        if (st.consecutive_failures >= 3) {
          notices.push(`COMPONENT NOTICE: ${item.kind}/${item.name} v${item.version} failed ${st.consecutive_failures} consecutive times (${st.last_failure_witness ?? "see logs"}). Revise, restore, or retire.`);
        } else if ((item.kind === "tool" || item.kind === "skill") && st.updated_level === state.level) {
          const cur = st.by_level[String(state.level)];
          const curCount = item.kind === "skill" ? (cur?.reads ?? 0) : (cur?.invocations ?? 0);
          const since = state.actions_used - (st.last_used_step ?? st.updated_step);
          const noticeKey = `${item.kind}/${item.name}@v${item.version}:L${state.level}`;
          if (curCount === 0 && since >= 12 && !staleNoticed.has(noticeKey)) {
            staleNoticed.add(noticeKey);
            notices.push(`COMPONENT NOTICE: ${item.kind}/${item.name} v${item.version} has 0 ${item.kind === "skill" ? "reads" : "uses"} across ${since} actions — keep if deliberate, or revise/retire.`);
          }
        }
      }
      for (const [key, st] of Object.entries(components.allStats())) {
        if (st.consecutive_publish_failures >= 3 && key.startsWith("tool/")) {
          const tName = key.slice(5);
          notices.push(`COMPONENT NOTICE: work/lib/${tName}.py failed syntax/publish ${st.consecutive_publish_failures}x (${st.last_publish_error ?? "syntax error"}).`);
        }
      }
      if (notices.length) events.push(...notices.slice(0, 2));
    }
    if (contextWarning) {
      events.push(options.harnessProfile
        ? "Context is near the configured limit. Keep the next probe focused."
        : "Context is near the configured limit. Save current findings in work/WORKING.md.");
      contextWarning = false;
    }
    if (batch?.level_changed) {
      if (options.harnessProfile) {
        if (boundaryHandled) {
          events.push(`LEVEL COMPLETE: ${state.levels_completed} of ${state.win_levels} levels are done.`);
        } else {
          const audit = dualAudit("level_complete", finishedLevelSteps, state, finishedLevelNumber || Math.max(1, state.level - 1), {
            compact: false, includeInventory: false, metrics: finishedLevelMetrics ?? attemptMetrics, evolution: finishedLevelEvolution,
          });
          dualAuditEmitted = true;
          events.push(`LEVEL COMPLETE: ${state.levels_completed} of ${state.win_levels} levels are done.\n${audit}`);
        }
        finishedLevelSteps = [];
        finishedLevelNumber = 0;
        finishedLevelMetrics = null;
        finishedLevelEvolution = null;
      } else {
        events.push(`LEVEL COMPLETE: ${state.levels_completed} of ${state.win_levels} levels are done. ` +
          "Write 2-3 lines of notes about what carries over. The latest frame is the starting board of the next level: carry the " +
          "mechanics you established forward as hypotheses, inspect unfamiliar elements (new elements often introduce the mechanic " +
          "this level needs), and reassess whether the goal is still the same.");
      }
    }
    if (state.state === "GAME_OVER") {
      if (options.harnessProfile) {
        if (!boundaryHandled && lastDeathAuditStep !== state.step) {
          lastDeathAuditStep = state.step;
          const failSteps = lastFailedAttemptSteps.length ? lastFailedAttemptSteps : attemptSteps;
          const audit = dualAudit("game_over", failSteps, state, state.level, {
            compact: false, includeInventory: !inventoryShown,
          });
          inventoryShown = true;
          dualAuditEmitted = true;
          events.push(`GAME_OVER: this attempt FAILED (only RESET is valid now).\n${audit}`);
        } else {
          events.push("GAME_OVER: this attempt FAILED (only RESET is valid now).");
        }
      } else {
        events.push("GAME_OVER: this attempt FAILED (a fatal action or a depleted budget); completed " +
          "levels are kept and only RESET is possible now. Before resetting, diagnose the cause: the latest frame is the death frame, " +
          "`history[-1].action` was the fatal action and `history[-2].frame` was the board just before it. The game is deterministic: " +
          "replaying the sequence that just failed will fail again, so change the plan before the fatal point and record the cause.");
      }
      const fatalBlock = renderFatalLedger(state.level, 8);
      if (fatalBlock) events.push(fatalBlock);
      const continuityLine = renderLevelContinuity(state);
      if (continuityLine) events.push(continuityLine);
    } else if (batch?.actions?.includes("RESET")) {
      const fatalBlock = renderFatalLedger(state.level, 8);
      if (fatalBlock) events.push(fatalBlock);
      const continuityLine = renderLevelContinuity(state);
      if (continuityLine) events.push(continuityLine);
    }
    if (pendingFactsInjectAfterCompact) {
      pendingFactsInjectAfterCompact = false;
      const factsText = readFactMemoryText(2400);
      if (factsText) events.push(`KNOWN FACTS (work/FACTS.md):\n${factsText}`);
      const fatalBlock = renderFatalLedger(state.level, 8);
      if (fatalBlock && !events.includes(fatalBlock)) events.push(fatalBlock);
      const continuityLine = renderLevelContinuity(state);
      if (continuityLine && !events.includes(continuityLine)) events.push(continuityLine);
    }
    if (state.state === "WIN") events.push("WIN: the game is finished.");
    if (state.budget_left !== undefined && state.budget_left <= Math.max(5, 0.1 * (state.actions_used + state.budget_left)))
      events.push(`BUDGET: ${state.budget_left} actions left.`);
    if (state.level_budget_left !== undefined && state.level_budget !== undefined
        && state.level_budget_left <= Math.max(3, 0.25 * state.level_budget))
      events.push(options.harnessProfile
        ? `LEVEL BUDGET: ${state.level_budget_left} of ${state.level_budget} actions left on this level. Run discriminating probes with expect=.`
        : `LEVEL BUDGET: ${state.level_budget_left} of ${state.level_budget} actions left on this level, and the run ` +
          "ends when they are gone. If the level looks lost, stop re-trying routes: spend the rest on deliberate probes and bank " +
          "what you learned as work/claims/ files - knowledge survives this level, unspent actions do not.");
    if (options.stuckAfter > 0 && state.stale_steps >= options.stuckAfter) {
      if (options.harnessProfile) {
        if (!dualAuditEmitted && canStuckAudit && !batch?.level_changed && state.state !== "GAME_OVER") {
          const ep = effortProgressSummary();
          if (ep && !events.includes(ep)) events.push(ep);
          if (state.action_invariant && !events.some(e => e.startsWith("INVARIANT:")))
            events.push(`INVARIANT: ${state.action_invariant} — do not mistake this drift for action-specific progress.`);
          const audit = dualAudit("stuck", attemptSteps.length ? attemptSteps : levelSteps, state, state.level, {
            compact: true, includeInventory: !inventoryShown,
          });
          inventoryShown = true;
          dualAuditEmitted = true;
          lastStuckAuditStep = state.actions_used;
          stuckAuditsThisLevel += 1;
          events.push(`STUCK: ${state.stale_steps} steps without a new state.\n${audit}`);
        }
      } else {
        const rounds = Math.floor(state.stale_steps / options.stuckAfter);
        events.push(rounds >= 4 ? `STUCK: ${state.stale_steps} steps without a new state. Stop and review in full: name the ` +
          "failing layer (action choice, rule hypothesis, goal reading or object representation), the evidence for it, the change " +
          "that follows, and a test that tells the new reading from the old. Move up (re-read the goal and overall structure) or " +
          "down (inspect transitions and intermediate frames) before acting again."
          : rounds >= 2 ? `STUCK: ${state.stale_steps} steps without a new state. Enumerate 2-3 alternative framings of the game, ` +
            "rule out the ones your recorded transitions already contradict, then act within the survivor."
          : `STUCK: ${state.stale_steps} steps without a new state. Before acting: which layer is failing — action choice, ` +
            "rule hypothesis, goal reading, or object representation? `harness_state` has the evidence.");
      }
    }
    if (flags.expect && (state.unchecked_batches ?? 0) >= 3) {
      events.push(`Unchecked: your last ${state.unchecked_batches} action batches carried no expect; without a prediction a ` +
        "wrong belief costs actions instead of becoming a signal.");
    }
    const miniReview = python.takeMiniReview();
    if (miniReview) events.push(options.harnessProfile
      ? `MINI REVIEW: ${miniReview}. ${EDITABLE_SPACE}`
      : `MINI REVIEW: ${miniReview}. Name the failing attribution (memory/model/method/tool), ` +
        "write the smallest executable fix or one-line decision rule into work/, then continue. Nothing is frozen.");
    if (batch?.steps?.some(fact => fact.claims_failed.length)) events.push(`Claims failed: ` +
      batch.steps.flatMap(fact => fact.claims_failed.map(name => {
        const stats = python.capabilitySnapshot?.().claims[name];
        const prior = Object.entries(stats?.by_level ?? {}).some(([level, row]) => Number(level) < fact.level && row.support > 0);
        return `${name} on L${fact.level}${prior ? " (held on an earlier level)" : ""}${stats?.witness ? `: ${stats.witness}` : ""}`;
      })).join(", ") + ".");
    if (batch?.steps?.some(fact => fact.claims_held.length)) events.push(`Claims held: ` +
      batch.steps.flatMap(fact => fact.claims_held).join(", ") + ".");
    if (!options.harnessProfile && batch?.level_changed && lastReviewPath) events.push(`LEVEL REVIEW: ${lastReviewPath}` +
      (lastReviewCallback ? `\nCarry forward: ${lastReviewCallback}` : "") +
      "\nBefore acting on the new level: which attribution failed, what artifact fixes it, and what probe proves that?");
    if (!options.harnessProfile && batch?.game_over && !batch.level_changed && lastReviewPath) events.push(`DEATH REVIEW: ${lastReviewPath}` +
      "\nBefore RESET: was this memory, model, method or tool failure? Write the one artifact that prevents a repeat.");
    if (batch?.surprise) events.push("SURPRISE: the last action did not match expect. Revisit the model before acting again.");
    if (batch?.expect_hits) events.push(`Expectations: ${batch.expect_hits} recent predictions held.`);
    if (batch?.notes?.length) events.push(...batch.notes);
    const evidence = python.capabilitySnapshot?.();
    if (batch?.level_changed && evidence) {
      const carried = Object.entries(evidence.claims).filter(([, claim]) => claim.checked > 0)
        .map(([name]) => `claims/${name} (0 checked on L${state.level})`);
      if (evidence.model?.tested) carried.push(`model.py (0 checked on L${state.level})`);
      if (carried.length) events.push(`Carried from earlier levels: ${carried.join(", ")}`);
    }
    capabilityContext = options.harnessProfile ? "" : readCapabilityContext(options.root);
    if (capabilityContext && (capabilityContext !== shownCapabilities || batch?.level_changed || capabilitiesDirty))
      events.push(`CAPABILITIES (loaded from work/, not enforced):\n${capabilityContext}`);
    shownCapabilities = capabilityContext;
    capabilitiesDirty = false;
    if (batch?.steps?.length) {
      const echoes = batch.steps.map(fact => `step ${fact.step}: ${fact.action}` +
        (fact.tries ? ` (repeat ${fact.tries})` : "") + (fact.predict_off ? ` (predict off ${fact.predict_off})` : "") +
        (fact.claims_failed.length ? ` (claims failed: ${fact.claims_failed.join(", ")})` : "") +
        (fact.claims_held.length ? ` (claims held: ${fact.claims_held.join(", ")})` : ""));
      events.push("Trajectory evidence:\n" + echoes.slice(-6).join("\n"));
    }
    if (options.gradient && python.gradient) {
      const g = python.gradient();
      events.push(`Gradient: ${g.actions_this_level} actions this level${g.level_budget_left !== undefined
          ? ` (level budget left ${g.level_budget_left} of ${g.level_budget})`
          : g.budget_left === undefined ? "" : ` (budget left ${g.budget_left})`}` +
        ` · surprises ${g.surprises} · unchecked batches ${g.unchecked_batches} · repeated routes ${g.repeated_sequences}` +
        `${g.expect_hits ? ` · expect hits ${g.expect_hits}` : ""}${g.model ? ` · model backtest ${g.model}` : ""}`);
    }
    const shown = batch?.actions.slice(0, 10).join(" ");
    const stateEvents = promptV2
      ? events.filter(event => /^(?:LEVEL COMPLETE|GAME_OVER|WIN|BUDGET|LEVEL BUDGET|SURPRISE|LENGTH RECOVERY|OBSERVE CHECKPOINT|WorldModelStop|PYTHON WORKSPACE|Python workspace|KNOWN FATAL TRANSITIONS|KNOWN FACTS|LEVEL CONTINUITY|STALL|INVARIANT)/i.test(event))
      : events;
    const values: Record<string, string> = { events: stateEvents.join("\n"),
      batch: batch ? `Last batch: ${batch.executed} executed: ${shown}${batch.executed > 10 ? ` (+${batch.executed - 10} more)` : ""}` +
        `${batch.stop_reason ? `; stopped: ${batch.stop_reason}` : ""}` : "",
      level: String(state.level), win_levels: String(state.win_levels), state: state.state, step: String(state.step),
      actions_used: String(state.actions_used),
      budget: (state.level_budget_left === undefined ? "" : ` | level budget left ${state.level_budget_left} of ${state.level_budget}`)
        + (state.budget_left === undefined ? "" : ` | run budget left ${state.budget_left}`),
      valid: state.valid_actions.join(" "), state_digest: "", active_context: "",
      action_context_strip: [adapter.renderActionContextStrip?.({
        stateDigest: batch?.executed ? lastStateDigest : undefined,
        graphFrontier: state.graph_frontier || undefined,
        knownEdgesHere: state.known_edges_here || undefined,
        ...(liveProgress ? { continuity: `PROGRESS: ${JSON.stringify(liveProgress)}` } : {}),
      }) ?? "", (() => {
        const model = python.capabilitySnapshot?.()?.model as any;
        return existsSync(join(options.root, "work", "model.py")) && model?.mode === "state" && model.verified
          && !model.error && !model.runtime_error ? "WORLD MODEL: passing (plan_with_model ready)" : "";
      })()].filter(Boolean).join("\n"),
      memory: options.harnessProfile ? "" : TAGS.filter(tag => memory[tag]).map(tag => `${tag}: ${memory[tag]}`).join("\n"),
      notebook: options.notebook ? NOTEBOOK_SECTIONS.filter(name => notebook[name]).map(name => `${name}: ${notebook[name]}`).join("\n") : "",
      revision: "",
      tags_hint: flags.tags ? " Start your reply with updated `World model:`, `Goal model:`, `Action model:` and `Plan:` blocks." : "" };
    const parts: Content = [];
    let diffNote = "";
    if (options.diffImage && !options.noImage && shownFrame && shownLevel === state.level && state.frame !== shownFrame) {
      const mask = state.frame.map((row, r) => row.map((cell, c) => shownFrame![r]?.[c] === cell ? 0 : cell));
      if (mask.some(row => row.some(cell => cell !== 0))) {
        diffNote = "\nThe second image shows only the cells that changed since the previous state message (unchanged cells are white).";
        parts.push({ type: "image", mimeType: "image/png", data: framePng(mask, options.scale, options.gridLines).toString("base64") });
      }
    }
    if (options.noImage && shownFrame && shownLevel === state.level && !batch?.reset) {
      const changed: string[] = [];
      const seeds: Array<[number, number]> = [];
      for (let y = 0; y < state.frame.length; y += 1) for (let x = 0; x < state.frame[y].length; x += 1)
        if (state.frame[y][x] !== shownFrame[y]?.[x]) { changed.push(`${x},${y}:${shownFrame[y]?.[x]}→${state.frame[y][x]}`); seeds.push([x, y]); }
      const visited = new Set<string>(), objects: string[] = [];
      for (const [x, y] of seeds) {
        const key = `${x},${y}`;
        if (visited.has(key)) continue;
        const color = state.frame[y][x], todo: Array<[number, number]> = [[x, y]];
        visited.add(key);
        let count = 0, left = x, right = x, top = y, bottom = y;
        while (todo.length) {
          const [cx, cy] = todo.pop()!;
          count += 1; left = Math.min(left, cx); right = Math.max(right, cx); top = Math.min(top, cy); bottom = Math.max(bottom, cy);
          for (const [nx, ny] of [[cx - 1, cy], [cx + 1, cy], [cx, cy - 1], [cx, cy + 1]]) {
            const next = `${nx},${ny}`;
            if (state.frame[ny]?.[nx] !== color || visited.has(next)) continue;
            visited.add(next); todo.push([nx, ny]);
          }
        }
        objects.push(`${color.toString(16)}:${count}@(${left},${top})–(${right},${bottom})`);
      }
      diffNote = `\nChanged cells (${changed.length}): ${changed.slice(0, 96).join(" ")}${changed.length > 96 ? " …" : ""}` +
        `\nTouched components (${objects.length}): ${objects.slice(0, 12).join(" ")}${objects.length > 12 ? " …" : ""}` +
        "\nFull board is available in python via current_frame.grid / .ascii.";
    }
    const sendFullTextFrame = Boolean(options.noImage && (!shownFrame || shownLevel !== state.level || batch?.reset));
    shownFrame = state.frame;
    shownLevel = state.level;
    const showReminder = Boolean(options.reminder) && (!promptV2 || state.step === 0 || nudge || postCompact);
    const text = [nudge ? template.nudge : "", template.state.replace(/\{\{(\w+)\}\}/g, (_, key) => values[key] ?? "") + diffNote,
      sendFullTextFrame ? `Frame ${state.frame[0]?.length ?? 0}x${state.frame.length}:\n${state.frame.map(row => row.map(cell => cell.toString(16)).join("")).join("\n")}` : "",
      showReminder ? template.reminder : ""].join("\n").replace(/\n{2,}/g, "\n").trim();
    const message = { type: "text" as const, text: text.replace(/\{\{(\w+)\}\}/g, (_, key) => values[key] ?? "")
      .replace(options.noImage ? "The image shows the latest frame." : "\0",
        sendFullTextFrame ? "The text frame below shows the latest frame." : "The delta above summarizes the latest frame.") };
    return options.noImage ? [message] : [message, { type: "image", mimeType: "image/png",
      data: framePng(state.frame, options.scale, options.gridLines).toString("base64") }, ...parts];
  }

  const pythonTool = { name: "python", label: "python", executionMode: "sequential" as const,
    description: "THE ONLY tool for inspection and acting. There is NO standalone submit_actions tool — always call submit_actions([...]) inside this python tool's code string. Run one persistent-kernel Python script. current_frame, previous_frame, history, last_transition, valid_actions, last_action_result and submit_actions are preloaded. history[-1].frame is the current frame; compare with previous_frame or last_transition. Inspect only the needed region or segmentation, compute/search/branch inside this one script, print a compact summary, and call submit_actions([...]) when ready. Variables refresh after actions, so the same script can check the result. Level changes, GAME_OVER and win automatically stop the batch.",
    parameters: Type.Object({ code: Type.String({ description: "Python code to run. To act, invoke submit_actions([...]) inside this Python code string." }) }),
    async execute(_id: string, params: { code: string }, signal?: AbortSignal, _onUpdate?: unknown) {
      consecutiveLengthStops = 0;
      if (observeLimitHitThisTurn) return { details: {}, terminate: true, content: [{ type: "text", text: "Not run: read-only checkpoint reached. Continue in a fresh turn." }] };
      if (actedThisTurn) return { details: {}, ...(endReason ? { terminate: true } : {}), content: [{ type: "text", text:
        "Not run: an earlier python call in this reply already acted. Read the new state message first." }] };
      if (activeHarnessCall) return { details: {}, isError: true, content: [{ type: "text", text:
        "Not run: a harness skill is already executing in this Python kernel." }] };
      const journalTaskTools = Boolean(components && primeP1 && /(?:^|\n)\s*@\s*tool\b/.test(params.code));
      if (journalTaskTools) {
        recoverToolPublication();
        const dir = join(options.root, "work", "lib");
        const files = existsSync(dir) ? readdirSync(dir).filter(name => /^[a-z][a-z0-9_]*\.py$/.test(name)) : [];
        writeFileSync(`${publicationJournal}.tmp`, JSON.stringify({
          files: Object.fromEntries(files.map(name => [name, readFileSync(join(dir, name), "utf8")])),
          heads: Object.fromEntries(components!.list("tool").map(item => [item.name, item.version])),
        }), "utf8");
        renameSync(`${publicationJournal}.tmp`, publicationJournal);
      }
      const modelPath = join(options.root, "work", "model.py");
      const modelRevision = () => {
        try { const entry = statSync(modelPath); return `${entry.size}:${entry.mtimeMs}:${entry.ctimeMs}`; } catch { return undefined; }
      };
      const previousModel = toolBuildFreeUsedThisTurn ? undefined : modelRevision();
      const previousActiveHarnessCall = activeHarnessCall;
      activeHarnessCall = null;
      const from = Date.now(), outcome = await python.run(params.code, signal, {
        parentReadonlyTools: options.harnessProfile,
        publishTools: primeP1,
      }).catch(async error => {
        activeHarnessCall = previousActiveHarnessCall;
        if (journalTaskTools) recoverToolPublication();
        throw error;
      }), batch = outcome.acted, state = python.state();
      activeHarnessCall = previousActiveHarnessCall;
      attemptMetrics.py_calls += 1;
      lastStateDigest = outcome.stateDigest ?? "";
      if (pendingReadOnlyTools.size && /\.segmentation\b|\bsegment\s*\(/.test(params.code)) {
        for (const name of pendingReadOnlyTools) {
          components?.recordToolUtility(name, state.level, state.step, { manualRescan: true });
          log("tool_manual_rescan", { name, level: state.level, step: state.step });
        }
      }
      if (batch?.executed && pendingReadOnlyTools.size) {
        const newState = Boolean(batch.steps?.some(fact => fact.new));
        for (const name of pendingReadOnlyTools) components?.recordToolUtility(name, state.level, state.step, { newState });
        pendingReadOnlyTools.clear();
      }
      for (const name of outcome.usedLibs ?? []) if (!batch?.executed) {
        pendingReadOnlyTools.add(name);
        if (/\.segmentation\b|\bsegment\s*\(/.test(params.code)) {
          components?.recordToolUtility(name, state.level, state.step, { manualRescan: true });
          log("tool_manual_rescan", { name, level: state.level, step: state.step });
        }
      }
      for (const sample of outcome.toolOutputs ?? []) {
        const item = components?.current("tool", sample.name);
        if (!item || item.scope !== "game" || item.status === "dormant") continue;
        const prior = semanticLast.get(sample.name);
        const zeroVariance = prior && prior.hash !== sample.state_hash && prior.value === sample.value;
        semanticLast.set(sample.name, { hash: sample.state_hash, value: sample.value });
        if (sample.empty || zeroVariance) {
          components?.markStatus("tool", item.name, "semantic_suspect");
          components?.recordToolUtility(item.name, state.level, state.step, { semanticAnomaly: true });
          log("tool_semantic_check", { name: item.name, level: state.level, verdict: "semantic_suspect",
            reason: sample.empty ? "empty_or_unknown" : "zero_variance_across_states", state_hash: sample.state_hash });
          if (currentLoopSpec.state_tool === item.name) lastStateDigest = "";
        } else if (item.status === "probation") {
          components?.markStatus("tool", item.name, "active");
          log("tool_semantic_check", { name: item.name, level: state.level, verdict: "pass", state_hash: sample.state_hash });
        }
      }
      cycleMetrics.python_calls += 1;
      if (outcome.error) {
        attemptMetrics.py_errors += 1;
        const errLine = outcome.error.trim().split("\n").at(-1)?.slice(0, 120) ?? "error";
        attemptMetrics.errors.push(errLine);
        if (attemptMetrics.errors.length > 4) attemptMetrics.errors.shift();
      }
      if (outcome.truncated) attemptMetrics.truncated += 1;
      if (!batch?.executed && !outcome.error && !outcome.environmentError && !(outcome.decoratedTools?.length)
        && !/\b(?:submit_actions|reflect_component|file_write|@tool)\b/.test(params.code)) {
        const skeleton = observationSkeleton(params.code);
        if (skeleton) {
          observationScripts.push({ level: state.level, skeleton, code: params.code });
          if (observationScripts.length > 12) observationScripts.shift();
          const name = currentLoopSpec.state_tool ?? autoBindings.state_tool;
          const active = name && components?.current("tool", name);
          const hasStateTool = Boolean(active && !active.retired &&
            !["dormant", "semantic_suspect", "variant_broken", "probation"].includes(active.status ?? ""));
          if (hasStateTool) pendingObservationOffload = undefined;
          if (cognitiveCore?.recordObservation(skeleton, hasStateTool)) pendingObservationOffload = skeleton;
        }
      }
      applyCycleStepFacts(batch, outcome);
      const pub = outcome.error ? { published: [], failed: [] }
        : (primeP1 || options.harnessProfile) ? publishTools(new Set(outcome.decoratedTools ?? []), primeP1 ? "level" : undefined) : publishTools();
      const rejectedOut: Record<string, string> = {};
      const replayNotices: Record<string, string> = {};
      const boundRoles = !outcome.error && pub.published.length
        ? await bindPublishedOutputs(outcome.trialCalls ?? [], pub.published, signal, rejectedOut, replayNotices)
        : {};
      if (journalTaskTools) {
        if (outcome.error || pub.failed.length) recoverToolPublication();
        else unlinkSync(publicationJournal);
      }
      if (primeP1) refreshSkills();
      for (const name of outcome.decoratedTools ?? []) {
        log("tool_decorated", { name, level: state.level, step: state.step, after_audit: lastAuditBoundary || null });
      }
      capabilitiesDirty ||= !!outcome.notes?.some(note => /^(?:loaded |claims\/|lib\/|model\.py)/.test(note));
      log("python", { ms: Date.now() - from, acted: !!batch, actions: batch?.executed ?? 0, stop_reason: batch?.stop_reason ?? null,
        truncated: outcome.truncated, error: outcome.error ?? null, kernel_restarted: !!outcome.kernelRestarted,
        level: state.level, step: state.step, images: outcome.images.length, metrics: outcome.metrics });
      const traceBlock = ensureTraceBlock(state);
      traceBlock.stepEnd = Math.max(traceBlock.stepEnd, state.step);
      traceBlock.pythonCalls.push({
        code: params.code.slice(0, 1000),
        result: outcome.text.slice(0, 600),
        ...(outcome.error ? { error: outcome.error.trim().slice(0, 200) } : {}),
        acted: !!batch,
      });
      let terminate = false;
      const currentModel = toolBuildFreeUsedThisTurn ? undefined : modelRevision();
      const freeToolBuild = !batch && !outcome.error && !toolBuildFreeUsedThisTurn &&
        (pub.published.some(item => !rejectedOut[item.name]) || (currentModel !== undefined && currentModel !== previousModel));
      if (freeToolBuild) toolBuildFreeUsedThisTurn = true;
      if (batch?.executed) {
        if (batch.steps?.some(fact => fact.new)) {
          hostReframerBriefing = "";
          const newest = batch.steps?.find(fact => fact.new);
          cognitiveCore?.newInteriorState(newest?.after_hash ?? String(state.step));
        }
        cognitiveCore?.recordStrategyAction({ newState: Boolean(batch.steps?.some(fact => fact.new)),
          violation: Boolean(batch.steps?.some(fact => fact.claims_failed?.length)) ||
            Object.values(python.memoryCheckStats ?? {}).some((stat: any) => Number(stat?.counter ?? 0) > 0), proseRewrite: false });
        actedThisTurn = true;
        consecutiveObserveTurns = 0;
        idle = 0;
        segmentActions += batch.executed;
        passActions += batch.executed;
        passNewStates += batch.steps?.filter(f => f.new).length ?? 0;
        passFailures += batch.steps?.filter(f => f.death).length ?? 0;
        passSurprises += batch.surprise ? 1 : 0;
        passSameRepeats += batch.steps?.filter(f => f.same).length ?? 0;
        {
          let prevDeath = Boolean(levelSteps.at(-1)?.death);
          for (const f of batch.steps ?? []) {
            if (f.action === "RESET" && !f.is_replay_prefix && !prevDeath) passResets += 1;
            prevDeath = Boolean(f.death);
          }
        }
        trail.push(...batch.lines.slice(-3));
        trail = trail.slice(-12);
        endReason = batch.win ? "win" : state.budget_left === 0 || state.level_budget_left === 0 ? "budget"
          : batch.level_changed ? "level_change" : batch.game_over ? "game_over" : "action";
        if (batch.executed > 0) cycleMetrics = freshCycleMetrics();
        pending = batch;
        terminate = true;
      } else if (!batch && !freeToolBuild && !outcome.error) {
        observeCallsThisTurn += 1;
        nonActingPythonCallsThisLevel += 1;
        cycleMetrics.observation_calls += 1;
      }
      if (outcome.environmentError) {
        endReason = "environment_error";
        terminate = true;
        log("environment_error", { error: outcome.environmentError, level: state.level, step: state.step });
      }
      let libCallsInRun = 0;
      const creditedActionLibs = new Set<string>();
      for (const fact of outcome.steps ?? []) {
        write("decisions.jsonl", { t: new Date().toISOString(), ...fact, notes: outcome.notes ?? [], error: outcome.error ?? null });
        if (fact.death) recordFatalStep(fact);
        traceBlock.actions.push(`s${fact.step} ${fact.action} try${fact.tries}${fact.changed_cells !== undefined ? ` diff=${fact.changed_cells}` : ""}${fact.new ? " new" : ""}${fact.same ? " same" : ""}${fact.death ? " DEATH" : ""}${fact.level_up ? " LEVEL_UP" : ""}`);
        levelSteps.push(fact);
        if (fact.action === "RESET") {
          if (attemptSteps.length > 0) {
            flushEpisodicPhase("attempt_end", attemptSteps, state, { guardEventsCount: outcome.guardEvents?.length ?? 0 });
          }
          attemptSteps.length = 0;
          lastFailedAttemptSteps = [];
          attemptMetrics = freshAttemptMetrics();
        } else {
          attemptSteps.push(fact);
          if (fact.new && !options.harnessProfile) lastStuckAuditStep = -1;
        }
        if (lastEvolution && lastEvolution.level === fact.level && fact.action !== "RESET") {
          lastEvolution.actionsSince += 1;
          if (fact.new) lastEvolution.newStatesSince += 1;
          if (fact.death) lastEvolution.deathsSince += 1;
        }
        recentSteps.push(fact);
        if (recentSteps.length > WINDOW_SIZE) recentSteps.shift();
        const m = fact.source && /^(?:direct_lib|assisted_lib)\/([a-z][a-z0-9_]*)$/.exec(fact.source);
        if (m && m[1] !== activeBoundTool) {
          libCallsInRun += 1;
          creditedActionLibs.add(m[1]);
          components?.recordInvocation("tool", m[1], fact.level, fact.step, { ok: !outcome.error, action_producing: true });
          log("lib_invocation", { name: m[1], ok: !outcome.error, action_producing: true, level: fact.level, step: fact.step });
        }
        for (const cid of fact.verify_failed ?? []) {
          log("memory_verify_failure", { check: cid, level: fact.level, step: fact.step, action: fact.action,
            witness: python.memoryCheckStats?.[cid]?.witness ?? null });
          const memName = cid.split("/")[0];
          const memItem = memName ? components?.current("memory", memName) : undefined;
          if (memItem && components) {
            const prior = components.lineageFor("memory", memItem.name).find(item => item.version === memItem.version && item.level === fact.level);
            const witnesses = [...new Set([...(prior?.failure_signature?.startsWith("verify_failed:") ? prior.witness_steps ?? [] : []), fact.step])];
            if (witnesses.length === 1 && process.env.ARC_LAYERED_VERIFY_WITNESSES !== "0") components.markStatus("memory", memItem.name, "semantic_suspect");
            components.updateLineageVerdict("memory", memItem.name, memItem.version,
              witnesses.length >= 2 || process.env.ARC_LAYERED_VERIFY_WITNESSES === "0" ? "epistemic_falsified" : "rejected", {
                level: fact.level, step: fact.step, failure_signature: `verify_failed:${cid}`, witness_steps: witnesses,
              });
          }
        }
        if (fact.branch_handoff?.aligned) alignedUses.set(`${fact.level}/${fact.branch_handoff.tool}`, (alignedUses.get(`${fact.level}/${fact.branch_handoff.tool}`) ?? 0) + 1);
        if (fact.branch_handoff?.repeat_mismatch) repeatMismatches.set(`${fact.level}/${fact.branch_handoff.tool}`, (repeatMismatches.get(`${fact.level}/${fact.branch_handoff.tool}`) ?? 0) + 1);
        if (fact.branch_handoff) log("branch_handoff", { ...fact.branch_handoff, level: fact.level, step: fact.step, upward_writeback: true });
      }
      for (const libName of outcome.usedLibs ?? []) {
        if (creditedActionLibs.has(libName) || libName === activeBoundTool) continue;
        libCallsInRun += 1;
        const ok = !outcome.error;
        const witness = ok ? undefined : `L${state.level} s${state.step} ${libName}: ${outcome.error!.trim().split("\n").at(-1)?.slice(0, 120)}`;
        components?.recordInvocation("tool", libName, state.level, state.step, { ok, action_producing: false, witness });
        log("lib_invocation", { name: libName, ok, action_producing: false, level: state.level, step: state.step });
      }
      if (activeBoundTool === null) {
        recentCalls.push({ errors: outcome.error ? 1 : 0, truncated: outcome.truncated ? 1 : 0, tools: libCallsInRun });
        if (recentCalls.length > WINDOW_SIZE) recentCalls.shift();
      }
      syncFactMemory(state.level, state.step);
      if (batch && (batch.level_changed || batch.game_over) && levelSteps.length) {
        const invUnchanged = boardInventoryEnabled && state.frame.length ? boardInventory(state.frame, levelChangedColors).unchanged : [];
        const reviewExtra = options.harnessProfile && components ? {
          components,
          verifyStats: python.memoryCheckStats,
          consults: consultsByLevel.get(levelSteps[0].level) ?? 0,
          attemptMetrics: { ...attemptMetrics, errors: [...attemptMetrics.errors] },
          unchangedSymbols: invUnchanged,
        } : undefined;
        if (batch.level_changed) {
          finishedLevelSteps = [...levelSteps];
          finishedLevelNumber = levelSteps[0].level;
          const old = previousLevelSnapshot;
          structuralDelta = JSON.stringify({ from: finishedLevelNumber, to: state.level,
            before: old ?? null,
            after: structuralSnapshot(state) });
          log("cross_level_delta", { delta: structuralDelta });
          lastGoalFalsified = false;
          if (python.winTransitions) {
            try {
              const wt = python.winTransitions(finishedLevelNumber);
              if (wt.length) {
                const pkt = buildWinAnatomy(finishedLevelNumber, wt, wt.length);
                lastWinAnatomySummary = JSON.stringify({
                  level: pkt.completedLevel,
                  actions: pkt.totalActionsOnLevel,
                  summary: pkt.winningAnimationSummary,
                  monotonic: pkt.monotonicFeatureCandidates,
                  excluded: pkt.invariantRegionsExcluded,
                }).slice(0, 600);
              } else lastWinAnatomySummary = "";
            } catch { lastWinAnatomySummary = ""; }
          }
          flushEpisodicPhase("level_complete", finishedLevelSteps, state, {
            levelOverride: finishedLevelNumber,
            guardEventsCount: outcome.guardEvents?.length ?? 0,
            winAnatomyCompact: lastWinAnatomySummary || undefined,
          });
          components?.onLevelTransition(finishedLevelNumber, state.level);
          healthCheckPending = true;
          shownTurns.clear();
          cognitiveAudits = correctiveAudits = 0; lastCognitiveStep = lastAnyAuditStep = -Infinity; surpriseSteps.length = 0; consecutiveSurprises = 0; lastPredictionStep = -1; promptRevisionsThisLevel.clear();
          timeoutsThisLevel = 0; degradedFastRepairNext = false; taskEmergencyDemoteEnabled = false;
          cognitiveCore?.resetLevel();
          finishedLevelMetrics = { ...attemptMetrics, errors: [...attemptMetrics.errors] };
          finishedLevelEvolution = lastEvolution ? { ...lastEvolution } : null;
          lastReviewPath = writeLevelReview(options.root, levelSteps[0].level, state, levelSteps, outcome.notes ?? [], reviewExtra);
          levelSteps.length = 0;
          nonActingPythonCallsThisLevel = 0;
          observationScripts.length = 0;
          pendingObservationOffload = undefined;
          attemptSteps.length = 0;
          lastFailedAttemptSteps = [];
          attemptMetrics = freshAttemptMetrics();
          lastEvolution = null;
          lastStuckAuditStep = -1;
          stuckAuditsThisLevel = 0;
          lastDeathAuditStep = -1;
          lastAuditBoundary = "";
          boundaryReviewsThisLevel = [];
          lastConsultOnLevel = null;
        } else if (batch.game_over) {
          lastFailedAttemptSteps = attemptSteps.length ? [...attemptSteps] : [...levelSteps];
          flushEpisodicPhase("attempt_end", lastFailedAttemptSteps, state, {
            guardEventsCount: outcome.guardEvents?.length ?? 0,
            note: "GAME_OVER",
          });
          lastReviewPath = writeLevelReview(options.root, levelSteps[0].level, state, levelSteps, outcome.notes ?? [], reviewExtra);
        }
        lastReviewCallback = readReviewCallback(options.root);
        capabilityContext = readCapabilityContext(options.root);
      }
      for (const inv of outcome.preflightInvocations ?? []) {
        components?.recordInvocation("tool", inv.name, state.level, state.step, { ok: inv.ok, action_producing: inv.blocked, witness: inv.error });
        log("bound_invocation", { name: inv.name, role: "preflight", ok: inv.ok, blocked: inv.blocked, level: state.level, step: state.step });
        if (!inv.ok && components) {
          components.markStatus("tool", inv.name, "semantic_suspect");
          if (autoBindings.preflight === inv.name) python.setPreflightTool?.(undefined);
        }
      }
      for (const ge of outcome.guardEvents ?? []) {
        const kind: Kind = ge.guard.endsWith("_guard") ? "orchestration" : "tool";
        const targetName = ge.guard.endsWith("_guard")
          ? (components?.list("orchestration").find(item => item.status !== "dormant")?.name ?? ge.guard)
          : ge.guard;
        if (components && (kind === "tool" ? components.current("tool", targetName) : components.current("orchestration", targetName))) {
          components.recordGuardEvent(kind, targetName, ge.level, ge.step, { outcome: ge.outcome, overrideResult: ge.override_result });
          if (kind === "tool" && ge.outcome === "overridden" && (ge.override_result === "new_state" || ge.override_result === "level_up")) {
            const toolItem = components.current("tool", targetName);
            if (toolItem?._host?.auto_scope?.cross_level_watch === ge.level) {
              components.markStatus("tool", targetName, "probation", { probation_level: ge.level, cross_level_watch: undefined });
              syncGuardConfig();
              log("guard_cross_level_demoted", { name: targetName, level: ge.level, step: ge.step, override_result: ge.override_result });
            }
          }
        }
        log("guard_event", ge);
      }
      if (batch?.executed && cognitiveCore?.hasActiveTrial()) {
        const steps = batch.steps ?? [];
        let prevDeath = Boolean(levelSteps.at(-(steps.length + 1))?.death);
        let voluntaryResets = 0;
        for (const f of steps) {
          const isVolReset = f.action === "RESET" && (f.actor_origin ? f.actor_origin === "solver_voluntary" : (!f.is_replay_prefix && !prevDeath));
          if (isVolReset) voluntaryResets += 1;
          prevDeath = Boolean(f.death);
        }
        cognitiveCore.recordTrialSteps({
          actions: batch.executed,
          levelUps: steps.filter(f => f.level_up).length + (batch.level_changed && !steps.some(f => f.level_up) ? 1 : 0),
          newStates: steps.filter(f => f.new).length,
          voluntaryResets,
          sameRepeats: steps.filter(f => f.same).length,
          deaths: steps.filter(f => f.death).length,
          guardBlocks: (outcome.guardEvents ?? []).filter(g => g.outcome === "blocked").length,
          guardOverrides: (outcome.guardEvents ?? []).filter(g => g.outcome === "overridden").length,
        });
        const trialVerdict = cognitiveCore.evaluateTrial(Boolean(batch.level_changed));
        if (trialVerdict) await settleTrialVerdict(trialVerdict, state.level, state.step);
      }
      let resultText = outcome.text;
      for (const fact of batch?.steps ?? []) for (const check of fact.verify_failed ?? [])
        resultText += `\n[VERIFY VIOLATION: ${check} — L${fact.level} s${fact.step} ${fact.action}; inspect the witness before reusing this rule]`;
      for (const p of pub.published) {
        const boundRole = boundRoles[p.name];
        const rejReason = rejectedOut[p.name];
        if (replayNotices[p.name]) resultText += `\n[${replayNotices[p.name]}]`;
        resultText += rejReason
          ? `\n[tool pre-commit verification rejected: ${p.name} v${p.version} — ${rejReason}]`
          : boundRole
          ? `\n[tool mounted & auto-bound (${boundRole}): ${p.name} v${p.version}]`
          : `\n[tool mounted: ${p.name} v${p.version} — passive helper (not auto-executed on actions); call in Python, or return a state dict / {"done": bool} / # role: preflight for automatic execution]`;
      }
      for (const f of pub.failed)
        resultText += `\n[tool publish failed: work/lib/${f.name}.py — ${f.error}]`;
      const observeLimit = options.maxObserveCallsPerTurn ?? 4;
      if (!batch && !freeToolBuild && !outcome.error && !outcome.environmentError && observeLimit > 0 && observeCallsThisTurn >= observeLimit) {
        observeLimitHitThisTurn = true;
        pendingObserveCheckpoint = observeCallsThisTurn;
        terminate = true;
        log("observe_turn_yield", { observe_calls: observeCallsThisTurn, level: state.level, step: state.step });
      }
      const parts: Content = [{ type: "text", text: resultText }];
      for (const image of options.noImage ? [] : outcome.images) parts.push({ type: "image", mimeType: "image/png",
        data: framePng(image.grid, image.scale ?? options.scale, options.gridLines).toString("base64") });
      return { content: parts, details: { acted: batch, error: outcome.error ?? null, ...(outcome.environmentError ? { environment_error: outcome.environmentError } : {}) },
        ...(outcome.error ? { isError: true } : {}), ...(terminate ? { terminate: true } : {}) };
    } };
  pi.registerTool(pythonTool);

  if (components && options.consult !== false) {
    consultTool = { name: "consult", label: "consult", executionMode: "sequential",
      description: "Ask a same-model, clean-context subagent to synthesize failures or inspect read-only Python evidence when stuck.",
      parameters: Type.Object({
        name: Type.String(),
        question: Type.String(),
        include_trajectory: Type.Optional(Type.Boolean()),
        allow_inspect: Type.Optional(Type.Boolean()),
      }),
      async execute(_id, params, signal, _onUpdate, ctx) {
        consecutiveLengthStops = 0;
        const consultPolicy = isConsultAllowedByPolicy(params.name);
        if (!consultPolicy.allowed) {
          const st = safeState();
          log("consult_blocked_policy", { name: params.name, level: st.level, step: st.step, reason: consultPolicy.reason });
          return { details: {}, isError: true, content: [{ type: "text", text: consultPolicy.reason ?? "consult excluded by active orchestration policy" }] };
        }
        const state = python.state(), used = consultsByLevel.get(state.level) ?? 0;
        if (disabledChildLevels.get("consult") === state.level) return { details: {}, isError: true, content: [{ type: "text", text: "Consult is unavailable for this level." }] };
        if (used >= 2) return { details: {}, isError: true, content: [{ type: "text", text: "consult limit: two per level" }] };
        const role = params.name === "reframer"
          ? promptV2 ? prompt("arc_layered_reframer_v2.md")
            : "You are a clean-context reframing specialist. Deliver <= 280 words in 3 parts: (1) Hidden Shared Assumption unexamined across prior failed attempts/strategies; (2) Two mutually exclusive combinatorial or win-criterion hypotheses (H1, H2) covering ordering/preconditions, multi-entity coupling, delayed/resource effects, or cross-level delta; (3) Optimal divergence state s_div (in-place or a cheaper known route) + exact minimal probe sequence and branch outcomes separating H1 vs H2. Cite only observed facts."
          : components.current("subagent", params.name)?.body;
        if (!role || !ctx.model) return { details: {}, isError: true, content: [{ type: "text", text: "unknown subagent or no model selected" }] };
        log("consult", { name: params.name, level: state.level, step: state.step, attempted: true, allow_inspect: Boolean(params.allow_inspect), after_audit: lastAuditBoundary || null });
        const consultOuterRaw = process.env.ARC_LAYERED_CONSULT_TIMEOUT_MS;
        const consultOuterMs = consultOuterRaw ? Math.max(1, Number(consultOuterRaw)) : undefined;
        const consultIdleMs = Math.max(1000, Number(process.env.ARC_LAYERED_CONSULT_IDLE_TIMEOUT_MS ?? 120000));
        const effectiveConsultIdleMs = Math.min(consultOuterMs ?? Infinity, consultIdleMs);
        const controller = new AbortController();
        const abort = () => controller.abort(); signal?.addEventListener("abort", abort, { once: true });
        const started = Date.now();
        let usageRecorded = false;
        const parentThinking = typeof (pi as any).getThinkingLevel === "function" ? (pi as any).getThinkingLevel() : undefined;
        const modelMax = Number((ctx.model as any)?.maxTokens ?? 4096);
        const consultMaxTokens = process.env.ARC_LAYERED_CONSULT_OUTPUT_TOKENS
          ? Number(process.env.ARC_LAYERED_CONSULT_OUTPUT_TOKENS)
          : Math.min(4096, options.outputTokens || 4096, modelMax);
        try {
          const memories = components.list("memory");
          const falsifiedParts = memories.flatMap(item => {
            const parts: string[] = [];
            if (item.status === "contradicted") {
              parts.push(`[${item.name} (epistemic_contradicted)] ${item.body.slice(0, 220)}`);
            } else {
              const match = /(?:^|\n)(?:#+\s*)?Falsified[^\n]*(?:\n(?!(?:#+\s*)?(?:Confirmed|Competing|Next)\b)[^\n]*)*/i.exec(item.body);
              if (match) parts.push(`[${item.name}] ${match[0].trim()}`);
            }
            for (const [rule] of Object.entries(item.verify ?? {})) {
              const stat = python.memoryCheckStats?.[`${item.name}/${rule}`];
              if (stat && stat.counter > 0 && !stat.unscoped) parts.push(`[verify ${item.name}/${rule} counter=${stat.counter}] ${stat.witness ?? ""}`);
            }
            return parts;
          });
          if (lastGoalFalsified) falsifiedParts.push("[goal_hypothesis_falsified] bound completion_check returned done=True without level_up");
          const complianceParts = Object.entries(components.allStats())
            .filter(([, st]) => st.compliance && (st.compliance.blocked > 0 || st.compliance.overridden > 0))
            .map(([id, st]) => `${id}: blocked=${st.compliance!.blocked}, overridden=${st.compliance!.overridden} (progress=${st.compliance!.override_progress}, neg=${st.compliance!.override_negative})`);
          const falsified = (falsifiedParts.join("\n") || "none").slice(0, 1200);
          const consultSteps = levelSteps.length ? levelSteps : (attemptSteps.length ? attemptSteps : lastFailedAttemptSteps);
          const trajectory = params.include_trajectory === false ? "" : compressedTrajectory(consultSteps).slice(-1400);
          const causal = state.causal_briefing ? `Causal evidence:\n${state.causal_briefing}\n` : "";
          const frontierLines = [
            state.graph_frontier && `Graph frontier: ${state.graph_frontier}`,
            state.known_edges_here && `Known edges here: ${state.known_edges_here}`,
          ].filter(Boolean).join("\n");
          const resetAudit = computeResetAudit(consultSteps, state.level);
          const levelTransferBlock = [
            state.level > 1 && lastWinAnatomySummary ? `Prior Win Anatomy: ${lastWinAnatomySummary}` : "",
            structuralDelta ? `Cross-Level Structural Delta: ${structuralDelta}` : "",
          ].filter(Boolean).join("\n");
          const useImage = !options.noImage && Array.isArray(state.frame) && state.frame.length > 0 && Array.isArray(state.frame[0]) && state.frame[0].length > 0;
          const textFrame = useImage ? "" : `Frame:\n${state.frame.map(row => row.map(cell => cell.toString(16)).join("")).join("\n")}`;
          const valid = (state.valid_actions ?? []).join(" ");
          const budget = [
            state.level_budget_left !== undefined && state.level_budget !== undefined ? `level budget ${state.level_budget_left}/${state.level_budget}` : "",
            state.budget_left !== undefined ? `run budget ${state.budget_left}` : "",
          ].filter(Boolean).join(", ");
          const stateLine = `State: level ${state.level}/${state.win_levels}, step ${state.step}, ${state.state}${budget ? `, ${budget}` : ""}\nValid actions (propose ONLY from this set): ${valid}`;
          const inv = boardInventoryEnabled ? boardInventory(state.frame, levelChangedColors) : null;
          const invBlock = inv?.line
            ? `${inv.line}${inv.unchanged.length ? `\nUnchanged symbols since attempt start: ${inv.unchanged.join(", ")}` : ""}\n`
            : "";
          const capBlock = layer2Snapshot(state.level);
          const briefing = [
            `Question: ${params.question.slice(0, 500)}`,
            stateLine,
            frontierLines,
            resetAudit?.line ?? "",
            invBlock.trimEnd(),
            levelTransferBlock,
            `Falsified: ${falsified}`,
            complianceParts.length ? `Compliance / Guard Ledger: ${complianceParts.join("; ")}` : "",
            `${causal}Trajectory: ${trajectory}${capBlock ? `\n${capBlock}` : ""}`,
            textFrame ? textFrame : "The attached image shows the current frame.",
          ].filter(Boolean).join("\n").slice(0, 9500);
          const userContent: Content = [{ type: "text", text: briefing }, ...(useImage ? [{
            type: "image" as const, mimeType: "image/png",
            data: framePng(state.frame, options.scale, options.gridLines).toString("base64"),
          }] : [])];
          const streamOpts: Record<string, unknown> = {
            signal: controller.signal,
            ...(consultMaxTokens ? { maxTokens: consultMaxTokens } : {}),
            ...(parentThinking && parentThinking !== "off" ? { reasoning: parentThinking } : {}),
          };
          const allowInspect = Boolean(params.allow_inspect);
          const childTools = allowInspect ? [{
            name: "python_inspect",
            description: "Run read-only Python to inspect transitions, graph_summary(), checkpoint_plan(), frames_of(), or mounted helpers (submit_actions disabled).",
            parameters: Type.Object({ code: Type.String() }),
          }] : [];
          const messages: any[] = [{ role: "user", content: userContent, timestamp: Date.now() }];
          const maxRounds = allowInspect ? 3 : 1;
          let answer = "", thinkingChars = 0, lastReply: any = null, inspectCalls = 0;
          for (let round = 1; round <= maxRounds; round += 1) {
            const roundTools = allowInspect && round < maxRounds ? childTools : [];
            const childContext = { systemPrompt: role, messages, tools: roundTools };
            const dispatch = () => consumeStreamWithIdleWatchdog(
              ctx.modelRegistry.streamSimple(ctx.model, childContext as any, streamOpts as any),
              effectiveConsultIdleMs,
              controller,
              consultOuterMs,
            );
            const reply: any = process.env.PI_PROVIDER_MAX_REPORTED_TOKENS
              ? await budgetedChildResult({ root: process.env.PI_PROVIDER_TOKEN_BUDGET_ROOT ?? store,
                  limit: Number(process.env.PI_PROVIDER_MAX_REPORTED_TOKENS), context: childContext,
                  outputTokens: consultMaxTokens ?? (ctx.model as any).maxTokens ?? 0,
                  onUnmeasured: reason => disableChildService("consult", state.level, reason) }, dispatch) : await dispatch();
            if (!reportedUsageTokens(reply.usage, true)) disableChildService("consult", state.level, "child_unmeasured_usage");
            lastReply = reply;
            thinkingChars += (reply.content ?? []).filter((part: any) => part.type === "thinking").map((part: any) => String(part.thinking ?? part.text ?? "")).join("").length;
            write("usage.jsonl", { decision, kind: "subagent", name: params.name, round, model: ctx.model.id,
              ...usageRecord(reply), ms: Date.now() - started, stop_reason: reply.stopReason });
            usageRecorded = true;
            if (reply.stopReason === "error" || reply.stopReason === "aborted") break;
            const roundText = (reply.content ?? []).filter((part: any) => part.type === "text").map((part: any) => part.text).join("\n").trim();
            if (roundText) answer = roundText;
            const toolCalls = allowInspect && round < maxRounds
              ? (reply.content ?? []).filter((part: any) => part.type === "toolCall" && part.name === "python_inspect")
              : [];
            if (!toolCalls.length) break;
            messages.push(reply);
            for (const tc of toolCalls) {
              inspectCalls += 1;
              const code = String((tc.arguments as any)?.code ?? "");
              const inspectOut = await python.run(code, controller.signal, { forbidActions: true, parentReadonlyTools: true, publishTools: false });
              const outText = [inspectOut.error ? `Error: ${inspectOut.error}` : "", inspectOut.text || "(empty)"]
                .filter(Boolean).join("\n").slice(0, 3000);
              messages.push({
                role: "toolResult",
                toolCallId: tc.id,
                toolName: tc.name,
                content: [{ type: "text", text: outText }],
                isError: Boolean(inspectOut.error),
                timestamp: Date.now(),
              });
            }
            if (round === maxRounds - 1) {
              messages.push({ role: "user", content: [{ type: "text", text: "Provide your concise 3-part reframing answer now (<= 280 words, no further tool calls)." }], timestamp: Date.now() });
            }
          }
          const ok = Boolean(lastReply && lastReply.stopReason !== "error" && lastReply.stopReason !== "aborted" && answer);
          components.recordInvocation("subagent", params.name, state.level, state.step,
            { ok, witness: ok ? undefined : `L${state.level} s${state.step} consult(${params.name}): ${lastReply?.errorMessage ?? (answer ? lastReply?.stopReason : `empty output (${lastReply?.stopReason ?? "error"})`)}` });
          log("consult", { name: params.name, level: state.level, step: state.step, ok, ms: Date.now() - started,
            stop_reason: lastReply?.stopReason ?? null, text_chars: answer.length, thinking_chars: thinkingChars,
            allow_inspect: allowInspect, inspect_calls: inspectCalls,
            max_tokens: consultMaxTokens ?? null, thinking: parentThinking ?? null, image: useImage,
            after_audit: lastAuditBoundary || null });
          if (!ok) throw Error(lastReply?.errorMessage ?? (answer ? String(lastReply?.stopReason) : `empty output at stopReason=${lastReply?.stopReason ?? "unknown"}`));
          consultsByLevel.set(state.level, (consultsByLevel.get(state.level) ?? 0) + 1);
          lastEvolution = { kind: "consult", name: params.name, level: state.level, step: state.step,
            actionsSince: 0, newStatesSince: 0, deathsSince: 0 };
          lastConsultOnLevel = { name: params.name, step: state.step, question: params.question.slice(0, 240), answer: answer.slice(0, 600) };
          ensureTraceBlock(state).consults.push({ name: params.name, question: params.question.slice(0, 240), answer: answer.slice(0, 500) });
          const finalAnswer = lastReply?.stopReason === "length" ? `${answer}\n[truncated at ${consultMaxTokens ?? "model"} tokens]` : answer;
          return { details: {}, content: [{ type: "text", text: finalAnswer.slice(0, 6000) }] };
        } catch (error) {
          if (!usageRecorded) {
            write("usage.jsonl", { decision, kind: "subagent", name: params.name, model: ctx.model?.id ?? null,
              ms: Date.now() - started, status: controller.signal.aborted ? "timeout_or_abort" : "error", reported_usage: null });
            components.recordInvocation("subagent", params.name, state.level, state.step,
              { ok: false, witness: `L${state.level} s${state.step} consult(${params.name}): ${String(error).slice(0, 100)}` });
          }
          log("consult", { name: params.name, level: state.level, step: state.step, ok: false, error: String(error) });
          return { details: {}, isError: true, content: [{ type: "text", text: `consult unavailable: ${String(error)}` }] };
        } finally { signal?.removeEventListener("abort", abort); }
      } };
    pi.registerTool(consultTool);
  }
  let cognitiveAudits = 0, correctiveAudits = 0, lastCognitiveStep = -Infinity, lastAnyAuditStep = -Infinity;
  let loopPass = 0, loopNoProgressStreak = 0, loopLevel = -1, loopBrakeAuditedLevel = -1, loopGoalAuditedLevel = -1;
  let loopBrakeCount = 0, loopCompletedCount = 0;
  let lastCompletionProgress: number | undefined;
  let lastPassResult: PassResult | undefined;
  let currentLoopSpec: LoopSpec = effectiveLoopSpec(undefined);
  let lastBatchLimit = "";
  let passActions = 0, passNewStates = 0, passFailures = 0, passSurprises = 0;
  let passResets = 0, passSameRepeats = 0, passObserveLimits = 0;
  let lastGoalFalsified = false;
  let lastWinAnatomySummary = episodicMemory.latestWinAnatomy();
  let passFactsSnapshot = new Set<string>();
  let pendingLoopEvolutionReceipt: string | undefined;
  let lastCommittedMutation: { kind: Kind; name: string; version: number; parentVersion: number | null; bodyHash: string; hypothesisTag: string } | null = null;
  let pendingTrialReceipt: string | undefined;
  const promptRevisionsThisLevel = new Map<string, number>();
  let lastAttemptEndFlushKey = "";
  let episodicSeq = 0;
  function flushEpisodicPhase(phase: EpisodicPhase, stepsSlice: StepFact[], state: LayeredState,
                              extra?: { levelOverride?: number; guardEventsCount?: number; winAnatomyCompact?: string; note?: string }) {
    const level = extra?.levelOverride ?? stepsSlice[0]?.level ?? state.level;
    const minStep = stepsSlice[0]?.step ?? state.step;
    const maxStep = stepsSlice.at(-1)?.step ?? state.step;
    if (phase === "attempt_end") {
      const dedupeKey = `${level}:${minStep}:${maxStep}`;
      if (dedupeKey === lastAttemptEndFlushKey) return;
      lastAttemptEndFlushKey = dedupeKey;
    }
    episodicSeq += 1;
    const hashes = new Set<string>();
    const transitions: string[] = [];
    let newStates = 0, voluntaryResets = 0, deaths = 0;
    let prevDeath = false;
    for (const f of stepsSlice) {
      if (f.before_hash) hashes.add(f.before_hash.slice(0, 8));
      if (f.after_hash) hashes.add(f.after_hash.slice(0, 8));
      if (f.action === "RESET") {
        if (f.actor_origin ? f.actor_origin === "solver_voluntary" : (!f.is_replay_prefix && !prevDeath)) voluntaryResets += 1;
        prevDeath = false;
        if (f.new || f.level_up) transitions.push(`s${f.step} RESET`);
        continue;
      }
      if (f.new) newStates += 1;
      if (f.death) deaths += 1;
      prevDeath = Boolean(f.death);
      if (f.level_up || f.death || (f.new && transitions.length < 4)) {
        transitions.push(`s${f.step} ${f.action}${f.new ? " +new" : ""}${f.death ? " DEATH" : ""}${f.level_up ? " LEVEL_UP" : ""}`);
      }
    }
    const falsifiedRules = [...new Set([
      ...stepsSlice.flatMap(f => f.verify_failed ?? []),
      ...(extra?.note ? [extra.note] : []),
    ])].slice(-4);
    const openQuestions: string[] = [];
    if (lastGoalFalsified) openQuestions.push("completion_check false-positive without level_up");
    if (components) {
      for (const item of components.list("memory")) {
        if (item.status === "contradicted" || item.status === "probation") {
          openQuestions.push(`${item.name}(${item.status})`);
          if (openQuestions.length >= 3) break;
        }
      }
    }
    const record = episodicMemory.append({
      id: `ep_${String(episodicSeq).padStart(4, "0")}`,
      level,
      phase,
      stepRange: [minStep, maxStep],
      stateHashes: [...hashes].slice(-6),
      actionCount: stepsSlice.length,
      newStates,
      voluntaryResets,
      deaths,
      guardEventsCount: extra?.guardEventsCount ?? 0,
      keyTransitions: transitions.slice(0, 4),
      falsifiedRules,
      openQuestions: openQuestions.slice(0, 3),
      ...(extra?.winAnatomyCompact ? { winAnatomyCompact: extra.winAnatomyCompact } : {}),
    });
    log("episodic_phase_recorded", { id: record.id, phase: record.phase, level: record.level, step_range: record.stepRange, actions: record.actionCount });
  }

  function baselineTrialRates(level: number) {
    const window = levelSteps.filter(f => f.level === level).slice(-8);
    if (!window.length) return { newStateRate: 0, churnRate: 0 };
    let prevDeath = false;
    let volResets = 0, sameRepeats = 0, deaths = 0, newStates = 0;
    for (const f of window) {
      if (f.action === "RESET") {
        if (f.actor_origin ? f.actor_origin === "solver_voluntary" : (!f.is_replay_prefix && !prevDeath)) volResets += 1;
        prevDeath = false;
        continue;
      }
      if (f.new) newStates += 1;
      if (f.same) sameRepeats += 1;
      if (f.death) deaths += 1;
      prevDeath = Boolean(f.death);
    }
    return {
      newStateRate: newStates / window.length,
      churnRate: (volResets + sameRepeats + deaths) / window.length,
    };
  }

  function openTrialForCommittedMutation(boundary: string, state: LayeredState) {
    if (!components || !lastCommittedMutation) return;
    const m = lastCommittedMutation;
    lastCommittedMutation = null;
    const base = baselineTrialRates(state.level);
    components.recordLineage({
      id: `${m.kind}/${m.name}@v${m.version}`,
      kind: m.kind,
      name: m.name,
      version: m.version,
      parent_version: m.parentVersion,
      level: state.level,
      step: state.step,
      body_hash: m.bodyHash,
      hypothesis_tag: m.hypothesisTag || `${boundary}:${m.kind}/${m.name}`,
      verdict: "trial",
      baseline_metrics: { new_state_rate: base.newStateRate, churn_rate: base.churnRate },
    });
    cognitiveCore?.startTrial({
      kind: m.kind,
      name: m.name,
      version: m.version,
      parentVersion: m.parentVersion,
      level: state.level,
      startStep: state.step,
      horizonActions: 8,
      baselineNewStateRate: base.newStateRate,
      baselineChurnRate: base.churnRate,
    });
  }

  async function settleTrialVerdict(tv: TrialVerdict, level: number, step: number) {
    if (!components) return;
    const t = tv.trial;
    const snapshot = {
      actions: t.actionsElapsed,
      level_ups: t.levelUps,
      new_states: t.newStates,
      voluntary_resets: t.voluntaryResets,
      same_repeats: t.sameRepeats,
      deaths: t.deaths,
      guard_blocks: t.guardBlocks,
      guard_overrides: t.guardOverrides,
    };
    if (tv.verdict === "rolled_back") {
      if (t.parentVersion !== null) {
        await executeReflectComponent({ op: "restore", kind: t.kind, name: t.name, version: t.parentVersion }, "parent");
      } else {
        await executeReflectComponent({ op: "retire", kind: t.kind, name: t.name }, "parent");
      }
      syncGuardConfig();
      syncPolicyTools();
      components.updateLineageVerdict(t.kind as Kind, t.name, t.version, "rolled_back", {
        failure_signature: tv.reason,
        trial_metrics: snapshot,
        witness_steps: [step],
      });
      log("evolution_auto_rollback", { component_kind: t.kind, name: t.name, version: t.version, restored_version: t.parentVersion, reason: tv.reason, score_delta: tv.scoreDelta, level, step, metrics: snapshot });
      pendingTrialReceipt = `AUTO-ROLLBACK: ${t.kind}/${t.name} v${t.version} (${tv.reason}, delta=${tv.scoreDelta}) -> ${t.parentVersion !== null ? `restored v${t.parentVersion}` : "retired"}`;
    } else if (tv.verdict === "promoted") {
      components.updateLineageVerdict(t.kind as Kind, t.name, t.version, "promoted", { trial_metrics: snapshot });
      log("evolution_promoted", { component_kind: t.kind, name: t.name, version: t.version, reason: tv.reason, score_delta: tv.scoreDelta, level, step, metrics: snapshot });
    } else {
      components.updateLineageVerdict(t.kind as Kind, t.name, t.version, "superseded", { failure_signature: tv.reason, trial_metrics: snapshot });
      log("evolution_trial_settled", { component_kind: t.kind, name: t.name, version: t.version, verdict: "inconclusive", reason: tv.reason, score_delta: tv.scoreDelta, level, step, metrics: snapshot });
    }
    const trialSteps = levelSteps.filter(f => f.level === level && f.step >= t.startStep && f.step <= step);
    flushEpisodicPhase("trial_closed", trialSteps.length ? trialSteps : levelSteps.filter(f => f.level === level).slice(-8), safeState(), {
      levelOverride: level,
      guardEventsCount: t.guardBlocks + t.guardOverrides,
      note: `${t.kind}/${t.name} v${t.version} -> ${tv.verdict} (${tv.reason}, delta=${tv.scoreDelta})`,
    });
  }
  const contradictionAudited = new Set<string>();
  const surpriseSteps: number[] = [];
  let consecutiveSurprises = 0, lastPredictionStep = -1;
  const alignedUses = new Map<string, number>();
  const repeatMismatches = new Map<string, number>();
  let structuralDelta = "";
  let healthCheckPending = existsSync(join(options.root, "transfer.json"));
  let previousLevelSnapshot: ReturnType<typeof structuralSnapshot> | undefined;
  const archive = options.recoverableFold ? new LayeredArchive(join(options.root, "harness", "archive")) : undefined;
  const archiveIfEnabled = () => options.recoverableFold
    ? new LayeredArchive(join(options.root, "harness", "archive"))
    : undefined;
  if (archive) pi.registerTool({ name: "read_archive", label: "read_archive", executionMode: "sequential",
    description: "Read immutable historical evidence by archive handle. Archived advice is not current guidance. Pagination offsets count serialized characters.",
    parameters: Type.Object({ id: Type.String(), offset: Type.Optional(Type.Number()), limit: Type.Optional(Type.Number()) }),
    async execute(_id, params) {
      try {
        const result = archive.read(params.id, params.offset, params.limit);
        log("archive_read", { id: params.id, offset: result.offset, chars: result.text.length });
        return { details: {}, content: [{ type: "text", text: JSON.stringify(result) }] };
      } catch (error) {
        return { details: {}, isError: true, content: [{ type: "text", text: String(error) }] };
      }
    } });
  const reflectSchema = Type.Object({ op: Type.Union([Type.Literal("add"), Type.Literal("revise"), Type.Literal("retire"), Type.Literal("restore"), Type.Literal("merge"), Type.Literal("promote"), Type.Literal("demote")]),
    kind: Type.Union([Type.Literal("memory"), Type.Literal("skill"), Type.Literal("prompt"), Type.Literal("subagent"), Type.Literal("tool"), Type.Literal("orchestration")]),
    sources: Type.Optional(Type.Array(Type.String())),
    scope: Type.Optional(Type.Union([Type.Literal("level"), Type.Literal("game")])),
    layer: Type.Optional(Type.Union([Type.Literal("L1"), Type.Literal("L2"), Type.Literal("L3"), Type.Literal("L4"), Type.Literal("L5")])),
    format: Type.Optional(Type.Literal("loop-policy-ts-v1")),
    name: Type.String(), body: Type.Optional(Type.String()), summary: Type.Optional(Type.String()), version: Type.Optional(Type.Number()),
    verify: Type.Optional(Type.Record(Type.String(), Type.Union([Type.String(), Type.Object({ when: Type.String(), assert: Type.String() })]),
      { description: "Optional verify rules: either {when, assert} (auto-formatted to '(assert) if (when) else None') or a 1-line Python expr over t returning True/False/None (return None for non-matching transitions)." })) });
  if (components && (tsEnabled || options.consult !== false)) pi.registerTool({
    name: "reflect_component", label: "reflect_component", executionMode: "sequential",
    description: "Add, revise, retire, restore, merge, promote or demote a versioned component (memory with optional verify, level-scoped L4 strategy memory <=900 chars, L5 prompt <=600 chars, L4 skill, subagent, L5 orchestration <=800 chars, or tool lifecycle) with scope=level|game and layer=L1..L5.",
    parameters: reflectSchema,
    async execute(_id, params) {
      consecutiveLengthStops = 0;
      const res = await executeReflectComponent(params as any, "parent");
      return { details: {}, ...(res.ok ? {} : { isError: true }), content: [{ type: "text", text: res.text }] };
    },
  });
  const readSchema = Type.Object({ kind: Type.Union([Type.Literal("memory"), Type.Literal("skill"), Type.Literal("prompt"), Type.Literal("subagent"), Type.Literal("orchestration")]),
    name: Type.String(), version: Type.Optional(Type.Number()) });
  if (components) pi.registerTool({ name: "read_component", label: "read_component", executionMode: "sequential",
    description: tsEnabled ? "Read a versioned component. Read orchestration/typescript_contract for the on-demand TypeScript native-loop ABI and publication contract." : "Read one versioned component body, especially a skill when its index is relevant.",
    parameters: readSchema,
    async execute(_id, params) {
      consecutiveLengthStops = 0;
      const res = executeReadComponent(params as any, "parent");
      return { details: {}, ...(res.ok ? {} : { isError: true }), content: [{ type: "text", text: res.text }] };
    } });
  const evolutionEnabled = options.evolution ?? (process.env.ARC_LAYERED_EVOLUTION === "1");
  const v2AuditedLevels = new Set<number>();

  async function executeReflectComponent(
    params: { op: ReflectOp; kind: string; name: string; format?: typeof POLICY_FORMAT; body?: string; summary?: string; version?: number; verify?: Record<string, VerifyRuleInput>; scope?: Component["scope"]; layer?: Component["layer"]; sources?: string[] },
    source: "parent" | "evolution",
  ): Promise<{ ok: boolean; text: string; label?: string }> {
    if (!components) return { ok: false, text: "components disabled" };

    if (!["memory", "skill", "prompt", "subagent", "tool", "orchestration"].includes(params.kind)) return { ok: false, text: "invalid component kind" };
    const existing = components.current(params.kind as Kind, params.name);
    let replayNotice = "";
    if (params.format && params.kind !== "orchestration") return { ok: false, text: "TypeScript format requires orchestration kind" };
    const restoredPolicy = params.kind === "orchestration" && params.op === "restore" && params.version
      ? components.read("orchestration", params.name, params.version) : undefined;
    const policyFormat = params.format ?? restoredPolicy?.format ?? existing?.format;
    if (policyFormat === POLICY_FORMAT) {
      if (!tsEnabled || !policyCoordinator) return { ok: false, text: "TypeScript orchestration is not enabled or initialized" };
      try {
        const publishes = !["retire", "demote"].includes(params.op);
        const body = restoredPolicy?.body ?? params.body ?? existing?.body;
        if (publishes && body) {
          if (source === "evolution" && ["add", "define", "revise", "redefine"].includes(params.op)) {
            const rejected = components.isCandidateRejected("orchestration", params.name, body, safeState().level, undefined, POLICY_FORMAT);
            if (rejected) return { ok: false, text: `Lineage gate rejected: ${rejected.id} was already ${rejected.verdict} on L${safeState().level} (${rejected.failure_signature ?? "no progress"}). Propose a distinct hypothesis.` };
          }
        }
        let prepared: PreparedPolicy | undefined;
        if (publishes) {
          if (!body) throw Error("TypeScript orchestration requires source");
          prepared = await policyCoordinator.prepare(body, policyView());
          if (prepared.initialGuards && python.dryRunGuardReplay) {
            const g = prepared.initialGuards;
            const replay = await python.dryRunGuardReplay({
              guards: {
                block_known_noop: g.blockKnownNoop,
                block_known_fatal_edge: g.blockKnownFatalEdge,
                hard_fatal_guard: g.hardFatalGuard,
              },
              level: safeState().level,
            });
            if (replay.blocked_unconfirmed_steps?.length) replayNotice = `; replay blocked steps with limited recorded continuation: ${replay.blocked_unconfirmed_steps.join(",")}`;
            if (replay.blocked_progress_steps.length > 0 || replay.errors.length > 0) {
              return { ok: false, text: `Pre-commit guard replay rejected orchestration: blocked historical progress steps ${replay.blocked_progress_steps.join(",")}${replay.errors.length ? `; errors: ${replay.errors.join("; ")}` : ""}` };
            }
          }
        }
        const item = components.reflect(params.op, "orchestration", params.name, params.body, params.summary, params.version, undefined,
          { format: POLICY_FORMAT, scope: params.scope ?? restoredPolicy?.scope ?? existing?.scope ?? "level", layer: "L5" });
        const st = safeState();
        components.recordChange(item.kind, item.name, st.level, st.step);
        if (existing) policyCoordinator.invalidate(exact(existing));
        if (prepared) policyCoordinator.stage(exact(item), prepared);
        syncPolicyTools();
        if (source === "evolution" && !["retire", "demote"].includes(params.op)) {
          lastCommittedMutation = {
            kind: item.kind, name: item.name, version: item.version,
            parentVersion: existing?.version ?? null, bodyHash: item.hash,
            hypothesisTag: `${lastAuditBoundary || "evolution"}:${item.kind}/${item.name}`,
          };
        }
        log("component_change", { op: params.op, component_kind: item.kind, name: item.name, version: item.version, format: item.format, level: st.level, step: st.step, source });
        return { ok: true, text: `orchestration/${item.name} v${item.version} ${prepared ? "staged for native boundary" : "inactive"}${replayNotice}`, label: `orchestration/${item.name} v${item.version}` };
      } catch (error) { return { ok: false, text: String(error) }; }
    }
    const strategyCard = params.kind === "memory" && (params.layer ?? existing?.layer) === "L4" && (params.scope ?? existing?.scope ?? "level") === "level";
    const currentState = safeState();
    const strategyStats = strategyCard && existing ? components.stats("memory", params.name) : undefined;
    const strategyUpdatedStep = strategyStats?.updated_level === currentState.level ? strategyStats.updated_step : currentState.step;
    const strategyNewStates = levelSteps.filter(step => step.level === currentState.level && step.step > strategyUpdatedStep && step.new).length;
    const rewriteHistory = existing?._host?.auto_scope?.strategy_rewrites as { level?: number; without_progress?: number } | undefined;
    const priorRewrites = rewriteHistory?.level === currentState.level ? rewriteHistory.without_progress ?? 0 : 0;
    const violations = strategyCard && existing ? Object.entries(python.memoryCheckStats ?? {})
      .filter(([key, stat]) => key.startsWith(`${params.name}/`) && !stat.unscoped)
      .reduce((sum, [, stat]) => sum + Number(stat.counter ?? 0), 0) : 0;
    const proseRewrite = strategyCard && existing && ["revise", "redefine"].includes(params.op) && params.body?.trim() !== existing.body.trim();
    if (proseRewrite && cognitiveCore?.proseRewriteBlocked)
      return { ok: false, text: "Strategy rewrite circuit breaker: no new state after the previous strategy action. Repair an executable component or retire the failing card." };
    if (strategyCard && params.body && params.body.length > 900) return { ok: false, text: "Strategy memory must be at most 900 characters." };
    if (strategyCard && !["retire", "demote"].includes(params.op) && components.list("memory").filter(item => item.name !== params.name && item.layer === "L4" && (item.scope ?? "level") === "level" && item.status !== "dormant" && item.status !== "variant_broken").length >= (process.env.ARC_LAYERED_PARALLEL_STRATEGIES === "0" ? 1 : 2))
      return { ok: false, text: "Two level strategy memories already exist; revise or retire one." };
    if (params.kind === "orchestration" && !["retire", "demote"].includes(params.op) && components.list("orchestration").some(item => item.name !== params.name && item.status !== "dormant" && item.status !== "variant_broken"))
      return { ok: false, text: "An active orchestration policy already exists; revise it." };
    if (params.kind === "prompt" && (params.layer ?? existing?.layer) === "L5" && (params.scope ?? existing?.scope) === "game" && params.body && params.body.length > 400)
      return { ok: false, text: "Game-level L5 prompt must be at most 400 characters." };
    if (params.kind === "tool" && !["promote", "demote", "retire", "restore"].includes(params.op)) return { ok: false, text: "Use python_inspect to author tools" };
    if (source === "evolution" && params.kind === "prompt" && (params.op === "revise" || params.op === "redefine")) {
      const used = promptRevisionsThisLevel.get(params.name) ?? 0;
      if (used >= 2) {
        return { ok: false, text: `Prompt '${params.name}' already revised ${used}x on this level; stop rewriting prose and instead author a read-only @tool via python_inspect, update Memory with verify, or call finish_evolution(decision='no_change', ...).` };
      }
    }
    let restoringTool = false;
    try {
      if (!["retire", "demote", "restore"].includes(params.op) && params.body) {
        if (source === "evolution" && ["add", "define", "revise", "redefine"].includes(params.op)) {
          const rejected = components.isCandidateRejected(params.kind as Kind, params.name, params.body, currentState.level, params.verify, policyFormat);
          if (rejected) return { ok: false, text: `Lineage gate rejected: ${rejected.id} was already ${rejected.verdict} on L${currentState.level} (${rejected.failure_signature ?? "no progress"}). Propose a distinct hypothesis.` };
        }
        if (params.kind === "orchestration" && python.dryRunGuardReplay) {
          const parsedLoop = parseLoopSpec(params.body);
          if (parsedLoop.anti_repeat_noop !== undefined) {
            const replay = await python.dryRunGuardReplay({
              guards: {
                block_known_noop: parsedLoop.anti_repeat_noop,
              },
              level: currentState.level,
            });
            if (replay.blocked_unconfirmed_steps?.length) replayNotice = `; replay blocked steps with limited recorded continuation: ${replay.blocked_unconfirmed_steps.join(",")}`;
            if (replay.blocked_progress_steps.length > 0 || replay.errors.length > 0) {
              return { ok: false, text: `Pre-commit guard replay rejected LoopSpec: blocked historical progress steps ${replay.blocked_progress_steps.join(",")}${replay.errors.length ? `; errors: ${replay.errors.join("; ")}` : ""}` };
            }
          }
        }
      }
      if (params.kind === "memory" && params.verify && Object.keys(params.verify).length === 2 &&
          typeof params.verify.when === "string" && typeof params.verify.assert === "string") {
        params.verify = { rule: { when: params.verify.when, assert: params.verify.assert } };
      }
      if (params.kind === "memory" && params.verify) {
        const checks: Array<{ id: string; expr: string }> = [];
        for (const [name, rule] of Object.entries(params.verify)) {
          const expr = normalizeVerifyExpr(rule);
          const error = checkPythonSyntax(expr, "eval");
          if (error) return { ok: false, text: `verify/${name}: ${error}` };
          checks.push({ id: `${params.name}/${name}`, expr });
        }
        if (python.validateMemoryChecks) {
          const stats = await python.validateMemoryChecks(checks);
          for (const check of checks) {
            const stat = stats[check.id];
            const error = stat?.error;
            if (error && /^(SyntaxError|NameError|AttributeError):/.test(error))
              return { ok: false, text: `verify/${check.id}: ${error} during historical validation` };
            if (stat && (stat.unscoped || (stat.checked >= 3 && stat.support === 0 && stat.counter === stat.checked))) {
              return { ok: false, text: `Pre-commit verify gate rejected: verify/${check.id} failed all ${stat.checked} historical transitions with 0 support; tighten 'when:' precondition or fix predicate before saving.` };
            }
          }
        }
      }
      if (params.kind === "tool" && params.op === "restore") {
        if (!params.version) throw Error("restore requires a version");
        const prior = components.read("tool", params.name, params.version);
        recoverToolPublication();
        const dir = join(options.root, "work", "lib");
        mkdirSync(dir, { recursive: true });
        const files = readdirSync(dir).filter(name => /^[a-z][a-z0-9_]*\.py$/.test(name));
        writeFileSync(`${publicationJournal}.tmp`, JSON.stringify({
          files: Object.fromEntries(files.map(name => [name, readFileSync(join(dir, name), "utf8")])),
          heads: { ...Object.fromEntries(components.list("tool").map(item => [item.name, item.version])),
            ...(existing ? { [params.name]: existing.version } : {}) },
        }), "utf8");
        renameSync(`${publicationJournal}.tmp`, publicationJournal);
        restoringTool = true;
        writeFileSync(join(dir, `${params.name}.py`), prior.body, "utf8");
      }
      const item = components.reflect(params.op, params.kind as Kind, params.name, params.body, params.summary, params.version, params.verify, { sources: params.sources, ...(params.scope ? { scope: params.scope } : {}), ...(params.layer ? { layer: params.layer } : {}), ...(params.op === "promote" ? { last_promoted_level: lastAuditBoundary === "level_complete" ? finishedLevelNumber : safeState().level } : {}) });
      if (existing && policyCoordinator) {
        policyCoordinator.invalidate(exact(existing));
        syncPolicyTools();
      }
      if (proseRewrite) {
        const rewrites = strategyNewStates > 0 ? 1 : priorRewrites + 1;
        components.refreshHostMeta("memory", item.name, { ...item._host, auto_scope: {
          ...item._host?.auto_scope, strategy_rewrites: { level: currentState.level, without_progress: rewrites },
        } });
      }
      if (restoringTool) {
        recoverToolPublication();
        restoringTool = false;
        if (!item.retired && item.status !== "dormant" && item.status !== "variant_broken")
          publishTools(new Set([item.name]));
      }
      if (primeP1 && item.kind === "tool") refreshSkills();
      if (primeP4 && item.kind === "prompt" && !item.retired) {
        const state = safeState();
        const mode = deriveOrchestration(state, components.list()).mode;
        components.refreshHostMeta("prompt", item.name, { ...item._host, binding_state: "bound",
          auto_scope: { level: item.scope === "game" ? null : state.level, mode }, binding_note: `active in ${mode}` });
      }
      if (primeP3 && (item.kind === "orchestration" || item.kind === "tool" || item.kind === "skill" || item.kind === "subagent")) refreshLoopBinding();
      if (source === "evolution" && item.kind === "prompt" && (params.op === "revise" || params.op === "redefine")) {
        promptRevisionsThisLevel.set(item.name, (promptRevisionsThisLevel.get(item.name) ?? 0) + 1);
      }
      const st = safeState();
      components.recordChange(item.kind, item.name, st.level, st.step);
      if (source === "evolution" && !["retire", "demote"].includes(params.op)) {
        lastCommittedMutation = {
          kind: item.kind, name: item.name, version: item.version,
          parentVersion: existing?.version ?? null, bodyHash: item.hash,
          hypothesisTag: `${lastAuditBoundary || "evolution"}:${item.kind}/${item.name}`,
        };
      }
      log("component_change", { op: params.op, component_kind: item.kind, layer: item.layer ?? null, scope: item.scope, status: item.status, name: item.name, version: item.version, level: st.level, step: st.step,
        verify_rules: item.verify ? Object.keys(item.verify) : [], after_audit: lastAuditBoundary || null, source });
      lastEvolution = { kind: item.kind, name: item.name, version: item.version, level: st.level, step: st.step,
        actionsSince: 0, newStatesSince: 0, deathsSince: 0,
        baseline: { unchecked: st.unchecked_batches ?? 0, repeats: levelSteps.filter(f => f.same).length, actions: st.actions_used,
          loopPass, loopBrakes: loopBrakeCount, loopCompleted: loopCompletedCount } };
      if (source === "evolution" && item.kind === "orchestration" && !item.retired) {
        resetLoopCounters();
        loopLevel = st.level;
        loopPass = 0;
      }
      let reply = `${item.kind}/${item.name} v${item.version} ${item.retired ? "retired" : "active"}${replayNotice}`;
      if (item.kind === "memory") {
        if (python.syncMemoryChecks) {
          const stats = await python.syncMemoryChecks(collectMemoryChecks());
          const rules = Object.keys(item.verify ?? {});
          const checkStats = Object.fromEntries(rules.map(r => [`${item.name}/${r}`, stats[`${item.name}/${r}`] ?? null]));
          log("memory_verify_sync", { name: item.name, version: item.version, rules, level: st.level, step: st.step, stats: checkStats, source });
          const summary = formatVerifySummary(item.name, item.verify, stats);
          if (summary) reply += `\n${summary.trim()}`;
          const unscopedNames = rules.filter(r => checkStats[`${item.name}/${r}`]?.unscoped);
          if (unscopedNames.length) {
            reply += `\n[verify fallback: ${unscopedNames.join(", ")} failed all historical transitions with 0 support — marked unscoped so memory stays active]`;
          }
        }
        if (source === "evolution" && !Object.keys(item.verify ?? {}).length) {
          reply += "\n[note: saved memory with 0 verify rules — if this addresses a repeatable check or falsifiable hypothesis, prefer adding a verify rule or authoring & testing a @tool via python_inspect before finish_evolution]";
        }
      }
      return { ok: true, text: reply, label: `${item.kind}/${item.name} v${item.version}` };
    } catch (error) {
      if (restoringTool) recoverToolPublication();
      return { ok: false, text: String(error) };
    }
  }

  function executeReadComponent(
    params: { kind: string; name: string; version?: number },
    source: "parent" | "evolution",
  ): { ok: boolean; text: string } {
    if (!components) return { ok: false, text: "components disabled" };
    if (tsEnabled && params.kind === "orchestration" && params.name === "typescript_contract" && params.version === undefined) {
      return { ok: true, text: readFileSync(new URL("./prompts/layered_orchestration_typescript.md", import.meta.url), "utf8")
        + "\n```typescript\n" + readFileSync(new URL("./layered_orchestration_abi.d.ts", import.meta.url), "utf8") + "\n```" };
    }
    try {
      const item = params.version ? components.read(params.kind as Kind, params.name, params.version)
        : components.current(params.kind as Kind, params.name);
      if (!item) throw Error("no active component");
      const st = safeState();
      components.recordRead(item.kind, item.name, st.level, st.step);
      log("read_component", { kind: item.kind, name: item.name, version: item.version, level: st.level, step: st.step, source });
      const verifyBlock = item.verify && Object.keys(item.verify).length
        ? `\nverify: ${JSON.stringify(item.verify)}${formatVerifySummary(item.name, item.verify, python.memoryCheckStats)}`
        : "";
      return { ok: true, text: `${item.kind}/${item.name} v${item.version}\n${item.body}${verifyBlock}` };
    } catch (error) {
      return { ok: false, text: String(error) };
    }
  }

  type EvolutionOutcome = { receipt?: string; committed: boolean; timedOut: boolean; mutations?: number };
  type EvolutionBoundary = "game_over" | "level_complete" | "stall" | "low_novelty_churn" | "stuck" | "verify_contradiction" | "repeated_surprise" | "method_drift" | "strategy_readiness" | "reset_churn" | "loop_brake" | "loop_goal_completed" | "semantic_drift" | "observation_offload";
  let timeoutsThisLevel = 0, degradedFastRepairNext = false, taskEmergencyDemoteEnabled = false;
  const evolutionFailuresByLevel = new Map<number, number>();
  const evolutionLastAttemptStepByLevel = new Map<number, number>();
  const evolutionAuditsByLevel = new Map<number, number>();
  const evolutionLastCommitStepByLevel = new Map<number, number>();
  const evolutionEvidenceByLevel = new Map<number, string>();
  async function runBoundaryEvolution(
    boundary: EvolutionBoundary,
    steps: StepFact[],
    state: LayeredState,
    auditLevel: number,
    ctx: any,
    opts?: { metrics?: AttemptMetrics; evolution?: EvolutionRecord | null; diagnostic?: string; degradedRetry?: boolean },
  ): Promise<EvolutionOutcome> {
    if (!components || !ctx?.model || !ctx?.modelRegistry?.streamSimple) return { committed: false, timedOut: false };
    const degradedRetry = Boolean(opts?.degradedRetry);
    const maxFailures = Math.max(1, Number(process.env.ARC_LAYERED_EVOLUTION_MAX_FAILURES ?? 2));
    const maxAuditsPerLevel = Math.max(1, Number(process.env.ARC_LAYERED_EVOLUTION_MAX_PER_LEVEL ?? 1));
    const auditsOnLevel = evolutionAuditsByLevel.get(auditLevel) ?? 0;
    const lastCommitStep = evolutionLastCommitStepByLevel.get(auditLevel) ?? -Infinity;
    const curEvidence = computeEvidenceKey(state);
    const lastEvidence = evolutionEvidenceByLevel.get(auditLevel);
    const levelFailures = evolutionFailuresByLevel.get(auditLevel) ?? 0;
    const lastAttemptStep = evolutionLastAttemptStepByLevel.get(auditLevel) ?? -Infinity;
    const retryCooldownOk = boundary === "level_complete" || degradedRetry || levelFailures === 0 || (state.step - lastAttemptStep) >= 4;
    const correctiveSpacingOk = boundary === "level_complete" || degradedRetry || auditsOnLevel === 0
      || ((state.step - lastCommitStep) >= 12 && curEvidence !== lastEvidence);
    const validBoundary = degradedRetry || boundary === "level_complete" || boundary === "low_novelty_churn"
      || boundary === "observation_offload" || (boundary === "stall" && state.stale_steps >= 24);
    if (!evolutionEnabled || v2AuditedLevels.has(auditLevel) || auditsOnLevel >= maxAuditsPerLevel
      || disabledChildLevels.get("evolution") === auditLevel || levelFailures >= maxFailures
      || !retryCooldownOk || !correctiveSpacingOk || !validBoundary)
      return { committed: false, timedOut: false };
    evolutionLastAttemptStepByLevel.set(auditLevel, state.step);
    const previousTrial = degradedRetry ? null : cognitiveCore?.evaluateTrial(true);
    if (previousTrial) await settleTrialVerdict(previousTrial, state.level, state.step);
    if (!degradedRetry) lastCommittedMutation = null;
    const fastRepair = degradedRetry || (degradedFastRepairNext && boundary !== "level_complete");
    const intent = degradedRetry
      ? (boundary === "level_complete" ? "completion_check" : "strategy_repair")
      : fastRepair ? "strategy_repair" : boundary === "observation_offload" ? "observation_offload"
      : boundary === "level_complete" ? "completion_check"
      : boundary === "stall" || boundary === "stuck" || boundary === "loop_brake" || boundary === "low_novelty_churn" ? "stall_reframe"
      : "strategy_repair";
    const taskPrompt = promptV2 ? undefined : adapter.evolutionPrompt?.(intent, { proseRewriteBlocked: cognitiveCore?.proseRewriteBlocked ?? false });
    const configuredTimeoutRaw = process.env.ARC_LAYERED_EVOLUTION_TIMEOUT_MS;
    const configuredTimeout = configuredTimeoutRaw ? Number(configuredTimeoutRaw) : undefined;
    const outerTimeoutMs = configuredTimeout && configuredTimeout > 0 ? configuredTimeout : undefined;
    const idleDefaultMs = fastRepair ? 120000 : 180000;
    const configuredIdle = Number(process.env.ARC_LAYERED_EVOLUTION_IDLE_TIMEOUT_MS ?? idleDefaultMs);
    const idleTimeoutMs = Math.min(outerTimeoutMs ?? Infinity, configuredIdle > 0 ? configuredIdle : idleDefaultMs);
    const maxRounds = fastRepair ? 2 : Math.max(1, Math.min(6, Number(process.env.ARC_LAYERED_EVOLUTION_MAX_ROUNDS ?? 4)));
    const contextWindow = Number((ctx.model as any)?.contextWindow ?? 102400);
    const maxDossierChars = Math.min(
      fastRepair ? 6000 : Number(process.env.ARC_LAYERED_EVOLUTION_CONTEXT_CHARS ?? 24000),
      Math.max(6000, Math.floor(contextWindow * 0.35 * 3)),
    );
    const controller = new AbortController();
    const started = Date.now();
    const mutations: string[] = [];
    const nonOrchMutations: string[] = [];
    const orchMutations: string[] = [];
    const offloadCandidates = new Map<string, number>();
    const verifiedOffloadTools = new Set<string>();
    const offloadTrialEvidence = new Map<string, Map<number, string>>();
    let verifiedToolSample = "";
    let evoDecision: "evolved" | "no_change" | "incomplete" = "incomplete";
    let claimedDecision: string | undefined;
    let exitReason: "finish_evolution" | "mutation_committed" | "max_rounds_exhausted" | "deadline_headroom" | "text_stop" | "error" = "max_rounds_exhausted";
    let note = "";
    let roundsRun = 0;
    let repairUsed = 0, effectiveMaxRounds = maxRounds, finalizationUsed = false;
    let modelMutatedThisAudit = false;
    const parentThinking = typeof (pi as any).getThinkingLevel === "function" ? (pi as any).getThinkingLevel() : undefined;
    const requestedEvoTokens = process.env.ARC_LAYERED_EVOLUTION_OUTPUT_TOKENS
      ? Number(process.env.ARC_LAYERED_EVOLUTION_OUTPUT_TOKENS)
      : (fastRepair ? 2048 : 4096);
    const evoMaxTokens = requestedEvoTokens > 0
      ? Math.min(requestedEvoTokens, Number((ctx.model as any)?.maxTokens ?? requestedEvoTokens))
      : undefined;
    const evoTools = [
      { name: "reflect_component", description: "Add, revise, retire, restore, merge, promote or demote a versioned component (memory with optional verify, level-scoped L4 strategy memory <=900 chars, L5 prompt <=600 chars, L4 skill, subagent, L5 orchestration <=800 chars, or tool lifecycle) with scope=level|game and layer=L1..L5.", parameters: reflectSchema },
      { name: "read_component", description: "Read an existing component body.", parameters: readSchema },
      { name: "python_inspect", description: "Run non-acting Python in the live kernel to inspect frames/transitions or author & test @tool helpers or work/model.py (submit_actions is disabled).",
        parameters: Type.Object({ code: Type.String({ description: "Non-acting Python code to run" }) }) },
      { name: "finish_evolution", description: "Finish this evolution review and return control to task play.",
        parameters: Type.Object({ decision: Type.Union([Type.Literal("evolved"), Type.Literal("no_change")]), note: Type.String() }) },
    ];
    try {
      const auditText = [dualAudit(boundary, steps, state, auditLevel, {
        compact: fastRepair, richWindow: !fastRepair, includeInventory: !fastRepair,
        metrics: opts?.metrics, evolution: opts?.evolution, emitLog: true, limit: fastRepair ? 1800 : 6000,
      }), opts?.diagnostic].filter(Boolean).join("\n\n");
      const allLive = components.list();
      const nonDormant = allLive.filter(item => item.status !== "dormant" && item.status !== "variant_broken");
      const modelPath = join(options.root, "work", "model.py");
      const hasModelFile = existsSync(modelPath);
      const modelSnap = python.capabilitySnapshot?.()?.model as any;
      const slotLine = `Harness slots (active): prompt=${nonDormant.filter(i => i.kind === "prompt").length}/1, skill=${nonDormant.filter(i => i.kind === "skill").length}/2, memory=${nonDormant.filter(i => i.kind === "memory").length}/6, tool=${nonDormant.filter(i => i.kind === "tool").length}, subagent=${nonDormant.filter(i => i.kind === "subagent").length}, orchestration=${nonDormant.filter(i => i.kind === "orchestration").length}/1, model=${hasModelFile ? 1 : 0}`;
      const metaTag = (item: Component) => `[layer=${item.layer ?? "?"} scope=${item.scope ?? "level"} status=${item.status ?? "active"}${item.when ? ` when=${item.when}` : ""}]`;
      const activeItems: string[] = [];
      if (hasModelFile) {
        let modelSrc = "";
        try { modelSrc = readFileSync(modelPath, "utf8").trim().slice(0, 1200); } catch {}
        const modelAcc = modelSnap ? (modelSnap.error ? `error: ${String(modelSnap.error).slice(0, 80)}` : `${modelSnap.correct ?? 0}/${modelSnap.tested ?? 0}`) : "untested";
        activeItems.push(`MODEL work/model.py (${modelAcc}):\n${modelSrc}`);
      }
      for (const item of allLive) {
        const tag = metaTag(item);
        if (item.status === "dormant" || item.status === "variant_broken") {
          activeItems.push(`${item.kind.toUpperCase()} ${item.name} v${item.version} ${tag} (not mounted in parent panel; summary: ${item.summary || item.body.slice(0, 80)})`);
        } else if (item.kind === "tool") {
          let src = "";
          try { src = readFileSync(join(options.root, "work", "lib", `${item.name}.py`), "utf8").trim().slice(0, 1200); } catch {}
          activeItems.push(`TOOL ${item.name} v${item.version} ${tag}:\n${src || item.body}`);
        } else if (item.kind === "skill") {
          const st = components.stats("skill", item.name);
          activeItems.push(`SKILL ${item.name} v${item.version} ${tag} (reads=${st?.total.reads ?? 0}, summary=${item.summary}):\n${item.body}`);
        } else if (item.kind === "subagent" || item.kind === "orchestration") {
          activeItems.push(`${item.kind.toUpperCase()} ${item.name} v${item.version} ${tag}:\n${item.body}`);
        } else {
          activeItems.push(`${tag} ${formatComponentLine(item)}`);
        }
      }
      const activeBudget = Math.min(fastRepair ? 1600 : 14000, Math.floor(maxDossierChars * 0.25));
      const activeText = [slotLine, ...(activeItems.length ? activeItems : ["none"])].join("\n\n").slice(0, activeBudget);
      const headerPart = `Boundary: ${boundary.toUpperCase()} | level ${state.level}/${state.win_levels}, step ${state.step}, state=${state.state}` +
        `${[state.level_budget_left !== undefined && state.level_budget !== undefined ? `level budget ${state.level_budget_left}/${state.level_budget}` : "", state.budget_left !== undefined ? `run budget ${state.budget_left}` : ""].filter(Boolean).join(", ") ? `, ${[state.level_budget_left !== undefined && state.level_budget !== undefined ? `level budget ${state.level_budget_left}/${state.level_budget}` : "", state.budget_left !== undefined ? `run budget ${state.budget_left}` : ""].filter(Boolean).join(", ")}` : ""} | valid: ${(state.valid_actions ?? []).join(" ")} | round budget: up to ${effectiveMaxRounds} (+1 finalization); end with finish_evolution`;
      const typeCardBlock = python.runtimeTypeCard ? `RUNTIME TYPE CARD (auto-introspected):\n${python.runtimeTypeCard}` : "";
      const episodicBlock = episodicMemory.renderForEvolution(auditLevel, 1600);
      const windowBudget = Math.max(2000, maxDossierChars - headerPart.length - auditText.length - activeText.length - typeCardBlock.length - episodicBlock.length - 200);
      const traceSlice = fastRepair ? decisionTrace.slice(-5) : decisionTrace.slice(lastEvoTraceIndex);
      const decisionWindowText = renderDecisionWindow(traceSlice, fastRepair ? Math.min(1200, windowBudget) : windowBudget);
      const levelCompleteRule = fastRepair
        ? "Boundary rule (FAST_REPAIR): The previous evolution failed or timed out. Use concise evidence and suspect component source to make at most one repair/binding update or finish no_change cleanly."
        : boundary === "level_complete"
        ? "Boundary rule (LEVEL_COMPLETE): inspect the final pre-win and post-action transitions in WIN ANATOMY PACKET to identify an observable win condition and progress measure. Priority 1 — author/update a coordinate-free scope='game' `completion_check` @tool returning {'done': bool, 'progress': number}, validated via trial_at on pre-win (done=False) and post-win (done=True). Priority 2 — consolidate invariant mechanics into coordinate-free L3/L4 memory/skill/@tool and optionally bind them in JSON orchestration; choose no_change only if existing game-scope capabilities already cover the win criterion and mechanics, then call finish_evolution."
        : boundary === "low_novelty_churn"
          ? "Boundary rule (LOW_NOVELTY_CHURN): repeated transitions or low new-state yield detected despite actions. Isolate the missing controllable variable or invariant drift via a discriminating rule/model/@tool or bind an explore/diagnose/exploit orchestration mode with tight max_batch and guards, then call finish_evolution."
        : boundary === "semantic_drift"
          ? "Boundary rule (SEMANTIC_DRIFT): a carried game-scope tool returned an empty or invariant result across states. Inspect its concrete output and current-level state, repair or retire the suspect version, then verify with trial_at before trusting it again."
        : boundary === "observation_offload"
          ? "Boundary rule (OBSERVATION_OFFLOAD): repeated read-only Python queries or errors occurred without a bound state tool. Consolidate the repeated queries into one compact zero-argument L2 read-only @tool, verify it on recorded states with trial_at, and bind it as LoopSpec.state_tool (optionally pairing 1 orchestration update)."
        : boundary === "strategy_readiness"
          ? "Boundary rule (STRATEGY_READINESS): enough informative transitions have been observed without a structured [STRATEGY] card, scoped L3/L4 decision @tool, or working current-level model. Prioritize maintaining a structured L4 [STRATEGY] memory card (Goal & Progress + provisional completion_check when an observable target exists / Frontier & Continuation Cost / Confirmed & Falsified / Action Delta & Combinatorial Switch) plus a bounded LoopSpec or TS policy over failure-avoidance-only prose; author work/model.py only when repeated forward trajectory prediction on the current level clearly warrants it."
        : boundary === "reset_churn"
          ? "Boundary rule (repeated attempts): inspect the recorded attempts and GRAPH FRONTIER for the first untested branch. Revise the goal or next probe when the existing route repeats without yielding evidence."
        : boundary === "loop_brake"
          ? "Boundary rule (LOOP_BRAKE): the outer loop hit no_progress, max_iterations, or GOAL HYPOTHESIS FALSIFIED. Do NOT tweak step counts of the same framing. Perform combinatorial failure synthesis across prior attempts to find the hidden shared assumption, derive a multi-mechanism or cross-level-delta hypothesis with optimal divergence state s_div (in-place or a cheaper known route), update [STRATEGY]/completion_check/orchestration, or offer clean-context reframer (allow_inspect=true)."
          : boundary === "loop_goal_completed"
          ? "Boundary rule (LOOP_GOAL_COMPLETED): a completion_check returned done=True. If level_up occurred, consolidate confirmed facts; if level_up did NOT occur (GOAL HYPOTHESIS FALSIFIED), treat that criterion as an insufficient milestone, synthesize what missing precondition separates done=True from true completion, and revise the goal/completion_check or strategy accordingly."
          : "";
      let winAnatomy = "";
      if (boundary === "level_complete" && python.winTransitions) {
        const transitions = python.winTransitions(auditLevel);
        const packet = buildWinAnatomy(auditLevel, transitions, transitions.length);
        const anatomyCap = Math.min(2400, Math.max(800, Math.floor(maxDossierChars * 0.25)));
        winAnatomy = `WIN ANATOMY PACKET\n${compactWinAnatomy(packet, anatomyCap)}`;
      }
      const factMemoryText = readFactMemoryText(2000);
      const fatalLedgerText = renderFatalLedger(auditLevel, 8);
      const factMemoryBlock = [factMemoryText ? `KNOWN FACTS (work/FACTS.md):\n${factMemoryText}` : "", fatalLedgerText].filter(Boolean).join("\n\n");
      const optional = [typeCardBlock, factMemoryBlock, auditText,
        decisionWindowText ? `DECISIONS SINCE LAST REVIEW:\n${decisionWindowText}` : ""].filter(Boolean);
      const baseParts = [winAnatomy, headerPart, episodicBlock, taskPrompt?.text, levelCompleteRule].filter(Boolean) as string[];
      const activeSection = `Current Active Components (full bodies):\n${activeText}`;
      const fixedLen = baseParts.join("\n\n").length;
      const activeBudgetLeft = Math.max(0, maxDossierChars - fixedLen - 4);
      const clippedActive = activeBudgetLeft > 0 ? activeSection.slice(0, activeBudgetLeft) : "";
      const remainingOptionalBudget = Math.max(0, maxDossierChars - fixedLen - clippedActive.length - 4);
      const clippedOptional = remainingOptionalBudget > 0 && optional.length ? optional.join("\n\n").slice(0, remainingOptionalBudget) : "";
      let dossier = [...baseParts, ...(clippedOptional ? [clippedOptional] : []), ...(clippedActive ? [clippedActive] : [])].filter(Boolean).join("\n\n");
      if (dossier.length > maxDossierChars) dossier = clipHeadTail(dossier, maxDossierChars);
      const useImage = !degradedRetry && !options.noImage && Array.isArray(state.frame) && state.frame.length > 0 && Array.isArray(state.frame[0]) && state.frame[0].length > 0;
      const userContent: Content = [{ type: "text", text: dossier }, ...(useImage ? [{
        type: "image" as const, mimeType: "image/png",
        data: framePng(state.frame, options.scale, options.gridLines).toString("base64"),
      }] : [])];
      const messages: any[] = [{ role: "user", content: userContent, timestamp: Date.now() }];
      let lengthRetries = 0;
      let done = false;
      let previousRoundStarted = started;
      for (let round = 1; round <= effectiveMaxRounds + 1 && !done; round += 1) {
        const isFinalizationRound = round > effectiveMaxRounds;
        if (isFinalizationRound) {
          if (finalizationUsed || controller.signal.aborted) break;
          finalizationUsed = true;
          messages.push({ role: "user", content: [{ type: "text", text:
            "Round budget reached. Do NOT call python_inspect. Make at most one reflect_component update if justified, then call finish_evolution(decision='evolved'|'no_change', note=...) now." }],
            timestamp: Date.now() });
        }
        const now = Date.now();
        const remainingMs = outerTimeoutMs !== undefined ? outerTimeoutMs - (now - started) : Infinity;
        if (mutations.length && remainingMs < Math.max(45000, now - previousRoundStarted)) {
          exitReason = "deadline_headroom";
          break;
        }
        previousRoundStarted = now;
        roundsRun = round;
        try { writeFileSync(join(store, "heartbeat"), String(Date.now())); } catch {}
        const roundStart = Date.now();
        const thinking = isFinalizationRound || degradedRetry ? "off" : fastRepair ? (timeoutsThisLevel >= 2 ? "off" : "low") : parentThinking;
        const useThinking = lengthRetries === 0 && thinking && thinking !== "off";
        const evolutionSystemPrompt = EVOLUTION_V2_SYSTEM_PROMPT;
        const activeEvoTools = isFinalizationRound
          ? evoTools.filter(tool => tool.name === "reflect_component" || tool.name === "finish_evolution")
          : boundary === "observation_offload"
          ? evoTools.filter(tool => tool.name === "python_inspect" || tool.name === "reflect_component" || tool.name === "finish_evolution")
          : evoTools;
        const fullEvoSystemPrompt = taskPrompt?.text ? `${evolutionSystemPrompt}\n\n${taskPrompt.text}` : evolutionSystemPrompt;
        const calcEvoEst = () => estimateEvoInputTokens(
          fullEvoSystemPrompt, activeEvoTools, messages, calibratedRatio, calibratedOverhead, calibratedSamples,
        );
        let evoEst = calcEvoEst();
        const reserveOutput = Math.min(evoMaxTokens ?? 2048, 2048);
        if (evoEst + reserveOutput > contextWindow - 512) {
          if (messages.length > 2) {
            for (let mi = 1; mi < messages.length - 1; mi += 1) {
              const msg = messages[mi];
              if (msg?.role === "toolResult" && Array.isArray(msg.content)) {
                msg.content = msg.content.map((p: any) =>
                  p.type === "text" && typeof p.text === "string" && p.text.length > 800
                    ? { ...p, text: `${p.text.slice(0, 800)}\n[trimmed for context budget]` }
                    : p
                );
              }
            }
            evoEst = calcEvoEst();
          }
          if (evoEst + reserveOutput > contextWindow - 512 && Array.isArray(messages[0]?.content)) {
            messages[0].content = messages[0].content.map((p: any) =>
              p?.type === "image" ? { type: "text", text: "[image omitted to fit evolution context budget]" } : p,
            );
            evoEst = calcEvoEst();
          }
          if (evoEst + reserveOutput > contextWindow - 512 && Array.isArray(messages[0]?.content)) {
            const firstText = messages[0].content.find((p: any) => p?.type === "text");
            if (firstText && typeof firstText.text === "string") {
              const maxAllowedChars = Math.max(1200, Math.floor((contextWindow - reserveOutput - 4096) * 2.0));
              if (firstText.text.length > maxAllowedChars) {
                firstText.text = clipHeadTail(firstText.text, maxAllowedChars);
                evoEst = calcEvoEst();
              }
            }
          }
        }
        const headroom = Math.max(512, contextWindow - evoEst - 1024);
        const roundMaxTokens = evoMaxTokens ? Math.min(evoMaxTokens, headroom) : headroom;
        const streamOpts: Record<string, unknown> = {
          signal: controller.signal,
          ...(roundMaxTokens ? { maxTokens: roundMaxTokens } : {}),
          ...(useThinking ? { reasoning: thinking } : {}),
        };
        const childContext = {
          systemPrompt: fullEvoSystemPrompt, messages,
          tools: activeEvoTools,
        };
        const dispatch = () => consumeStreamWithIdleWatchdog(
          ctx.modelRegistry.streamSimple(ctx.model, childContext as any, streamOpts as any),
          idleTimeoutMs,
          controller,
          outerTimeoutMs,
        );
        const result = process.env.PI_PROVIDER_MAX_REPORTED_TOKENS
          ? budgetedChildResult({ root: process.env.PI_PROVIDER_TOKEN_BUDGET_ROOT ?? store,
              limit: Number(process.env.PI_PROVIDER_MAX_REPORTED_TOKENS), context: childContext,
              outputTokens: roundMaxTokens ?? (ctx.model as any).maxTokens,
              onUnmeasured: reason => disableChildService("evolution", auditLevel, reason) }, dispatch) : dispatch();
        const reply: any = await result;
        write("usage.jsonl", { decision, kind: "evolution", boundary, round, model: ctx.model.id,
          ...usageRecord(reply), ms: Date.now() - roundStart, stop_reason: reply.stopReason });
        if (!reportedUsageTokens(reply.usage, true) || reply.stopReason === "error" || reply.stopReason === "aborted") {
          exitReason = "error";
          throw Error(reply.errorMessage ?? `evolution ${reply.stopReason}`);
        }
        messages.push(reply);
        const calls = (reply.content ?? []).filter((part: any) => part.type === "toolCall");
        const replyText = (reply.content ?? []).filter((part: any) => part.type === "text").map((part: any) => part.text).join("\n").trim();
        if (!calls.length) {
          if (reply.stopReason === "length" && !replyText && lengthRetries < 1) {
            lengthRetries += 1;
            messages.push({ role: "user", content: [{ type: "text", text: `Output concise tool call or finish_evolution now. [evolution round ${round}/${effectiveMaxRounds}]` }], timestamp: Date.now() });
            continue;
          }
          if (replyText) note = replyText.split("\n")[0].trim().slice(0, 160);
          exitReason = "text_stop";
          if (mutations.length > 0) evoDecision = "evolved";
          break;
        }
        const traceResults: Array<{ name: string; ok: boolean; preview: string }> = [];
        let turnHadError = false;
        for (let ci = 0; ci < calls.length; ci += 1) {
          const call = calls[ci];
          const args = (call.arguments ?? {}) as Record<string, any>;
          let text = "", isError = false;
          if (call.name === "reflect_component") {
            const blockedStrategyRewrite = cognitiveCore?.proseRewriteBlocked && args.kind === "memory"
              && (args.layer ?? components.current("memory", String(args.name))?.layer) === "L4"
              && ["revise", "redefine"].includes(String(args.op));
            const isOrch = String(args.kind ?? "") === "orchestration";
            const slotFull = isOrch ? orchMutations.length > 0 : nonOrchMutations.length > 0;
            const offloadBlocked = boundary === "observation_offload" && !isOrch;
            const res = offloadBlocked
              ? { ok: false, text: "Observation offload permits only python_inspect, orchestration binding, and finish_evolution." }
              : blockedStrategyRewrite
              ? { ok: false, text: "Strategy rewrite circuit breaker: repair an executable component or retire the failing card." }
              : slotFull
              ? { ok: false, text: isOrch ? "This audit already updated orchestration." : "This audit already changed one capability component (an orchestration update is still allowed)." }
              : await executeReflectComponent(args as any, "evolution");
            text = res.text; isError = !res.ok;
            if (res.ok && res.label) {
              mutations.push(res.label);
              if (isOrch) orchMutations.push(res.label);
              else nonOrchMutations.push(res.label);
            }
          } else if (call.name === "read_component") {
            const res = executeReadComponent(args as any, "evolution");
            text = res.text; isError = !res.ok;
          } else if (call.name === "python_inspect") {
            if (isFinalizationRound) {
              text = "python_inspect is disabled in the finalization round. Call finish_evolution or reflect_component.";
              isError = true;
              turnHadError = true;
              traceResults.push({ name: call.name, ok: false, preview: text.slice(0, 240) });
              messages.push({ role: "toolResult", toolCallId: call.id, toolName: call.name,
                content: [{ type: "text", text }], isError: true, timestamp: Date.now() });
              continue;
            }
            recoverToolPublication();
            const libDir = join(options.root, "work", "lib");
            const beforeLib = new Map((existsSync(libDir) ? readdirSync(libDir).filter(name => /^[a-z][a-z0-9_]*\.py$/.test(name)) : [])
              .map(name => [name, readFileSync(join(libDir, name), "utf8")]));
            const modelFilePath = join(options.root, "work", "model.py");
            const hadModelBefore = existsSync(modelFilePath);
            const beforeModel = hadModelBefore ? readFileSync(modelFilePath, "utf8") : undefined;
            writeFileSync(`${publicationJournal}.tmp`, JSON.stringify({ files: Object.fromEntries(beforeLib),
              heads: Object.fromEntries(components.list("tool").map(item => [item.name, item.version])) }), "utf8");
            renameSync(`${publicationJournal}.tmp`, publicationJournal);
            const outcome = await python.run(String(args.code ?? ""), controller.signal, {
              forbidActions: true, parentReadonlyTools: nonOrchMutations.length > 0, singleToolWrite: true,
            });
            const hasModelAfter = existsSync(modelFilePath);
            const afterModel = hasModelAfter ? readFileSync(modelFilePath, "utf8") : undefined;
            const modelChanged = hadModelBefore !== hasModelAfter || beforeModel !== afterModel;
            const priorToolHeads = Object.fromEntries(components.list("tool").map(item => [item.name, item.version]));
            const pub = nonOrchMutations.length || outcome.error
              ? { published: [], failed: [] }
              : publishTools(new Set(outcome.decoratedTools ?? []));
            for (const name of outcome.decoratedTools ?? []) {
              log("tool_decorated", { name, level: state.level, step: state.step, after_audit: boundary, source: "evolution" });
            }
            for (const p of pub.published) {
              mutations.push(`tool/${p.name} v${p.version}`);
              nonOrchMutations.push(`tool/${p.name} v${p.version}`);
              const publishedItem = components.current("tool", p.name);
              if (publishedItem && !lastCommittedMutation) {
                lastCommittedMutation = {
                  kind: "tool", name: p.name, version: p.version,
                  parentVersion: priorToolHeads[p.name] ?? null, bodyHash: publishedItem.hash,
                  hypothesisTag: `${boundary}:tool/${p.name}`,
                };
              }
            }
            if (boundary === "observation_offload") for (const p of pub.published) {
              const item = components.current("tool", p.name);
              if (item?.layer === "L2" && item.summary.endsWith("()")) offloadCandidates.set(p.name, p.version);
            }
            if (boundary === "observation_offload" && !outcome.error && !pub.failed.length) {
              for (const trial of outcome.trialCalls ?? []) {
                if (!trial.ok || typeof trial.name !== "string" || typeof trial.index !== "number" || trial.index < 0 || !trial.value || trial.value.length > 300) continue;
                const version = offloadCandidates.get(trial.name);
                if (version === undefined) continue;
                const key = `${trial.name}@${version}`;
                const samples = offloadTrialEvidence.get(key) ?? new Map<number, string>();
                samples.set(trial.index, trial.value);
                offloadTrialEvidence.set(key, samples);
                if (samples.size >= 2 && new Set(samples.values()).size >= 2) verifiedOffloadTools.add(key);
              }
            }
            text = outcome.text;
            if (pub.published.length && !outcome.error) {
              const firstLine = outcome.text.split("\n").map(l => l.trim()).find(Boolean) ?? "";
              if (firstLine) verifiedToolSample = firstLine.slice(0, 120);
            }
            let modelBlocked = false;
            if (modelChanged) {
              if ((nonOrchMutations.length > 0 && !modelMutatedThisAudit) || pub.published.length > 0) {
                modelBlocked = true;
                text += "\n[model publish blocked: at most one capability component or model may be updated per audit]";
              } else if (!outcome.error && pub.failed.length === 0) {
                const m = python.capabilitySnapshot?.()?.model as any;
                if (!m || m.error || !(m.funcs?.length)) {
                  modelBlocked = true;
                  text += `\n[model publish failed: work/model.py — ${m?.error ?? "must define at least one of predict, state_key, is_fatal"}]`;
                } else {
                  const acc = m.tested ? ` (${m.correct ?? 0}/${m.tested})` : "";
                  const label = `model/world_model${acc}`;
                  const existingIdx = mutations.findIndex(x => x.startsWith("model/world_model"));
                  if (existingIdx >= 0) mutations[existingIdx] = label;
                  else {
                    mutations.push(label);
                    nonOrchMutations.push(label);
                  }
                  modelMutatedThisAudit = true;
                  log("model_published", {
                    funcs: m.funcs, tested: m.tested ?? 0, correct: m.correct ?? 0, by_level: m.by_level ?? {},
                    level: state.level, step: state.step, after_audit: boundary, source: "evolution",
                  });
                  lastEvolution = { kind: "model", name: "world_model", level: state.level, step: state.step,
                    actionsSince: 0, newStatesSince: 0, deathsSince: 0 };
                  text += `\n[model mounted: work/model.py (${m.funcs.join(", ")})${m.tested ? ` — back-test ${m.correct ?? 0}/${m.tested}` : ""}]`;
                }
              }
            }
            isError = Boolean(outcome.error) || pub.failed.length > 0 || modelBlocked;
            const rejectedOut: Record<string, string> = {};
            const replayNotices: Record<string, string> = {};
            const boundRoles = !isError && pub.published.length
              ? await bindPublishedOutputs(outcome.trialCalls ?? [], pub.published, controller.signal, rejectedOut, replayNotices)
              : {};
            for (const p of pub.published) {
              const boundRole = boundRoles[p.name];
              const rejReason = rejectedOut[p.name];
              if (replayNotices[p.name]) text += `\n[${replayNotices[p.name]}]`;
              text += rejReason
                ? `\n[tool pre-commit verification rejected: ${p.name} v${p.version} — ${rejReason}]`
                : boundRole
                ? `\n[tool mounted & auto-bound (${boundRole}): ${p.name} v${p.version}]`
                : `\n[tool mounted: ${p.name} v${p.version} — passive helper (not auto-executed on actions); call in Python, or return a state dict / {"done": bool} / # role: preflight for automatic execution]`;
            }
            for (const f of pub.failed) text += `\n[tool publish failed: work/lib/${f.name}.py — ${f.error}]`;
            if (isError && existsSync(libDir)) {
              for (const name of readdirSync(libDir).filter(name => /^[a-z][a-z0-9_]*\.py$/.test(name))) {
                const previous = beforeLib.get(name);
                if (previous === undefined) unlinkSync(join(libDir, name));
                else if (readFileSync(join(libDir, name), "utf8") !== previous) writeFileSync(join(libDir, name), previous, "utf8");
              }
            }
            if (isError && modelChanged) {
              if (hadModelBefore && beforeModel !== undefined) writeFileSync(modelFilePath, beforeModel, "utf8");
              else if (existsSync(modelFilePath)) unlinkSync(modelFilePath);
              if (python.syncMemoryChecks) await python.syncMemoryChecks(collectMemoryChecks());
            }
            unlinkSync(publicationJournal);
          } else if (call.name === "finish_evolution") {
            claimedDecision = String(args.decision ?? "");
            const hasRemainingDeadline = outerTimeoutMs === undefined || outerTimeoutMs - (Date.now() - started) > 45000;
            if (turnHadError && (round < effectiveMaxRounds || (repairUsed < 1 && hasRemainingDeadline))) {
              text = "Blocked finish_evolution: an earlier tool call in this round failed. Fix the error or call finish_evolution(decision='no_change', ...) on the next round.";
              isError = true;
            } else if (args.decision === "evolved" && mutations.length === 0) {
              text = "No component was changed. Apply a change or finish with decision='no_change'.";
              isError = true;
            } else {
              evoDecision = args.decision === "evolved" || mutations.length > 0 ? "evolved" : "no_change";
              note = String(args.note ?? "").replace(/\s+/g, " ").trim().slice(0, 160);
              text = `evolution finished (${evoDecision})`;
              exitReason = "finish_evolution";
              done = true;
            }
          } else {
            text = `unknown evolution tool: ${call.name}`;
            isError = true;
          }
          if (isError) turnHadError = true;
          if (ci === calls.length - 1 && !done) {
            const hasRemainingDeadline = outerTimeoutMs === undefined || outerTimeoutMs - (Date.now() - started) > 45000;
            const granted = turnHadError && repairUsed < 1 && round === effectiveMaxRounds && hasRemainingDeadline;
            if (granted) { repairUsed += 1; effectiveMaxRounds += 1; }
            const roundNote = granted
              ? `\n[evolution round ${round}/${effectiveMaxRounds} — REPAIR round granted for tool error; fix & call finish_evolution]`
              : round === effectiveMaxRounds - 1
              ? `\n[evolution round ${round}/${effectiveMaxRounds} — FINAL round next: apply at most 1 update and call finish_evolution]`
              : `\n[evolution round ${round}/${effectiveMaxRounds}]`;
            text += roundNote;
          }
          traceResults.push({ name: call.name, ok: !isError, preview: text.slice(0, 240) });
          messages.push({ role: "toolResult", toolCallId: call.id, toolName: call.name,
            content: [{ type: "text", text }], isError, timestamp: Date.now() });
        }
        write("evolution-trace.jsonl", {
          t: new Date().toISOString(), boundary, level: auditLevel, step: state.step, round, repair_rounds: repairUsed,
          ...(round === 1 ? { dossier_chars: dossier.length, trace_blocks: traceSlice.length } : {}),
          calls: calls.map((c: any) => ({ name: c.name, args_preview: JSON.stringify(c.arguments ?? {}).slice(0, 240) })),
          results: traceResults,
          ...(replyText ? { text_preview: replyText.slice(0, 240) } : {}),
          ...(done ? { exit_reason: exitReason } : {}),
        });
      }
      if (mutations.length > 0) {
        evoDecision = "evolved";
        if (exitReason === "max_rounds_exhausted") exitReason = "mutation_committed";
      }
      const uniqueMutations = [...new Set(mutations)];
      if (boundary === "observation_offload") for (const [name, version] of offloadCandidates) {
        if (!verifiedOffloadTools.has(`${name}@${version}`)) continue;
        const item = components.current("tool", name);
        if (item?.version !== version || item.retired || ["probation", "semantic_suspect", "variant_broken", "dormant"].includes(item.status ?? "")) continue;
        components.refreshHostMeta("tool", name, { ...item._host, offload_verified: true });
        log("state_tool_bound", { name, version, level: state.level, step: state.step, source: "observation_offload" });
        break;
      }
      lastEvoTraceIndex = decisionTrace.length;
      if (boundary !== "level_complete") {
        boundaryReviewsThisLevel.push({ step: state.step, boundary, decision: evoDecision, exit_reason: exitReason, mutations: uniqueMutations, note });
      }
      log("evolution_round", { boundary, level: auditLevel, step: state.step, ok: true, decision: evoDecision, exit_reason: exitReason,
        mode: degradedRetry ? "degraded_retry" : fastRepair ? "fast_repair" : "standard", mutations: uniqueMutations, claimed_decision: claimedDecision,
        note, rounds: roundsRun, repair_rounds: repairUsed, dossier_chars: dossier.length, ms: Date.now() - started });
      if (evoDecision === "evolved" || evoDecision === "no_change") {
        const nextAudits = auditsOnLevel + 1;
        evolutionAuditsByLevel.set(auditLevel, nextAudits);
        evolutionLastCommitStepByLevel.set(auditLevel, state.step);
        evolutionEvidenceByLevel.set(auditLevel, curEvidence);
        if (nextAudits >= maxAuditsPerLevel) v2AuditedLevels.add(auditLevel);
        evolutionFailuresByLevel.delete(auditLevel);
      }
      if (evoDecision === "incomplete" && !uniqueMutations.length) return { committed: false, timedOut: false };
      const mutSummary = uniqueMutations.length ? ` [${uniqueMutations.join(", ")}]` : "";
      const samplePart = verifiedToolSample ? ` (verified output: ${verifiedToolSample})` : "";
      return { committed: true, timedOut: false, mutations: uniqueMutations.length,
        receipt: `EVOLUTION (${boundary}): ${evoDecision}${mutSummary}${samplePart}${note ? ` — ${note}` : ""}` };
    } catch (error) {
      const timedOut = controller.signal.aborted;
      const nextFailures = levelFailures + 1;
      evolutionFailuresByLevel.set(auditLevel, nextFailures);
      if (!timedOut || mutations.length > 0) lastEvoTraceIndex = decisionTrace.length;
      log("evolution_round", { boundary, level: auditLevel, step: state.step, ok: false,
        exit_reason: timedOut ? "timeout" : "error", mode: degradedRetry ? "degraded_retry" : fastRepair ? "fast_repair" : "standard",
        error: String(error).slice(0, 200), mutations: [...new Set(mutations)], rounds: roundsRun,
        repair_rounds: repairUsed, ms: Date.now() - started, failure_count: nextFailures });
      if (!degradedRetry && mutations.length === 0 && nextFailures < maxFailures && boundary === "level_complete"
        && disabledChildLevels.get("evolution") !== auditLevel) {
        return await runBoundaryEvolution(boundary, steps, state, auditLevel, ctx, { ...opts, degradedRetry: true });
      }
      if (nextFailures >= maxFailures) v2AuditedLevels.add(auditLevel);
      return { committed: mutations.length > 0, timedOut, mutations: new Set(mutations).size,
        ...(mutations.length ? { receipt: `EVOLUTION (${boundary}): partial [${[...new Set(mutations)].join(", ")}]` } : {}) };
    }
  }

  function computeEvidenceKey(state: LayeredState): string {
    const rows = levelSteps.filter(f => f.level === state.level);
    if (!rows.length) return `empty:${state.actions_used}:${state.stale_steps}:${state.state}`;
    const entries = [...new Set(
      rows.map(f => `${f.before_hash ?? String(f.step)}|${f.action}|${f.after_hash ?? String(f.step)}|${f.death ? 1 : 0}|${(f.verify_failed ?? []).join(",")}`),
    )].sort();
    return createHash("sha256").update(entries.join("\n")).digest("hex").slice(0, 16);
  }

  async function runCorrectiveEvolution(boundary: EvolutionBoundary, steps: StepFact[], state: LayeredState,
    ctx: any, onCommit?: () => void, onReviewed?: () => void, extraEvidence?: string): Promise<string | undefined> {
    const baseKey = computeEvidenceKey(state);
    const evidenceKey = extraEvidence ? `${baseKey}|${extraEvidence}` : baseKey;
    const outcome = await runBoundaryEvolution(boundary, steps, state, state.level, ctx);
    if (!outcome.timedOut) onReviewed?.();
    if (outcome.committed) {
      correctiveAudits += 1;
      cognitiveCore?.recordEvolutionResult({ boundary, step: state.step, timedOut: false, mutations: outcome.mutations ?? 0, finished: true, evidenceKey });
      if ((outcome.mutations ?? 0) > 0) openTrialForCommittedMutation(boundary, state);
      lastAnyAuditStep = state.step;
      timeoutsThisLevel = 0;
      degradedFastRepairNext = false;
      onCommit?.();
      log("evolution_quota", { boundary, level: state.level, step: state.step, committed: correctiveAudits });
    } else if (outcome.timedOut) {
      timeoutsThisLevel += 1;
      degradedFastRepairNext = true;
      taskEmergencyDemoteEnabled = true;
      cognitiveCore?.recordEvolutionResult({ boundary, step: state.step, timedOut: true, mutations: 0, finished: false });
      log("evolution_recovery", { boundary, level: state.level, step: state.step, timeouts_this_level: timeoutsThisLevel,
        fast_repair_next: true, task_emergency_demote_enabled: taskEmergencyDemoteEnabled });
    }
    return outcome.receipt;
  }

  if (options.notebook) pi.registerTool({ name: "notebook", label: "notebook", executionMode: "sequential",
    description: `Durable game notes, injected into every state message. Sections: ${NOTEBOOK_SECTIONS.join(", ")}.`,
    parameters: Type.Object({ op: Type.Union([Type.Literal("replace"), Type.Literal("append"), Type.Literal("delete")]),
      section: Type.String(), text: Type.Optional(Type.String()) }),
    async execute(_id, params) {
      if (!NOTEBOOK_SECTIONS.includes(params.section))
        return { details: {}, content: [{ type: "text", text: `Unknown section. Use one of: ${NOTEBOOK_SECTIONS.join(", ")}` }] };
      if (params.op === "delete") delete notebook[params.section];
      else notebook[params.section] = params.op === "append" && notebook[params.section]
        ? `${notebook[params.section]}\n${params.text ?? ""}` : params.text ?? "";
      pi.appendEntry(NOTEBOOK_TYPE, { ...notebook });
      writeFileSync(join(store, "notebook.json"), JSON.stringify(notebook, null, 1), "utf8");
      return { details: {}, content: [{ type: "text", text: `notebook ${params.section} ${params.op} ok` }] };
    } });

  pi.on("before_agent_start", async (_event, ctx) => {
    consultContext = ctx;
    if (!started) await python.init();
    if (components && python.syncMemoryChecks) {
      const checks = collectMemoryChecks();
      if (checks.length) await python.syncMemoryChecks(checks);
    }
    if (components && healthCheckPending) {
      healthCheckPending = false;
      for (const item of components.list("tool").filter(item => item.scope === "game" && item.status !== "dormant")) {
        const code = `import inspect\nimport ${item.name}\nf = ${item.name}.${item.name}\nsig = inspect.signature(f)\nrequired = [p for p in sig.parameters.values() if p.default is inspect.Parameter.empty and p.kind not in (p.VAR_POSITIONAL, p.VAR_KEYWORD)]\nif not required:\n    f()\nelif len(required) == 1 and required[0].kind in (inspect.Parameter.POSITIONAL_ONLY, inspect.Parameter.POSITIONAL_OR_KEYWORD):\n    f(current_frame)\nelse:\n    print('[health_check:requires_arguments]')`;
        const check = await python.run(code, undefined, { forbidActions: true, parentReadonlyTools: true });
        const symbols = structuralSnapshot(python.state()).symbols;
        const referenced = [...item.body.matchAll(/\b(?:cell|pixel|symbol|color)\s*(?:==|!=)\s*(\d+)\b/g)].map(match => Number(match[1]));
        const missing = referenced.filter(symbol => !symbols.includes(symbol));
        const requiresArguments = check.text?.includes("[health_check:requires_arguments]") ?? false;
        const result = check.toolOutputs?.find(row => row.name === item.name);
        const empty = Boolean(result?.empty) || (result ? /^(?:none|null|unknown|\{\}|\[\])$/i.test(result.value.trim()) : false);
        const verdict = check.error ? "variant_broken" : missing.length || empty ? "semantic_suspect" : requiresArguments || !result ? "probation_warn" : "pass";
        if (verdict !== "probation_warn") components.markStatus("tool", item.name, verdict === "pass" ? "active" : verdict);
        log("tool_health_check", { name: item.name, level: python.state().level, verdict,
          runtime_ok: !check.error && !requiresArguments, missing_referenced_symbols: missing,
          output_empty_or_null: empty, error: check.error ?? null });
      }
      if (primeP1 || primeP2) refreshSkills();
    }
    if (components && (primeP1 || primeP2)) updateMemoryProofs(python.state());
    previousLevelSnapshot = structuralSnapshot(python.state());
    started = true;
    segment += 1; segmentStart = Date.now(); segmentTokens = 0; segmentActions = 0; idle = 0;
    actedThisTurn = false; observeCallsThisTurn = 0; observeLimitHitThisTurn = false; toolBuildFreeUsedThisTurn = false;
    endReason = lastStop = undefined;
    initializePolicy(ctx);
    const batch = pending;
    let pendingHostBriefing = hostReframerBriefing;
    hostReframerBriefing = "";
    if (batch?.executed) {
      cycleMetrics = freshCycleMetrics();
      cycleMetrics.python_calls = 1;
    }
    pending = null;
    let evolutionReceipt: string | undefined;
    let boundaryHandled = false;
    if (components && evolutionEnabled && ctx?.model && ctx?.modelRegistry?.streamSimple) {
      const state = python.state();
      const liveForTrigger = components.list().filter(item => item.status !== "dormant" && item.status !== "variant_broken");
      const loopForTrigger = deriveLoopSpec(liveForTrigger);
      const hasBoundStateTool = Boolean(loopForTrigger.state_tool || autoBindings.state_tool);
      if (batch?.level_changed) {
        const previousLevel = finishedLevelNumber || Math.max(1, state.level - 1);
        evolutionReceipt = (await runBoundaryEvolution("level_complete", finishedLevelSteps, state, previousLevel, ctx,
          { metrics: finishedLevelMetrics ?? attemptMetrics, evolution: finishedLevelEvolution })).receipt;
        boundaryHandled = true;
      } else if (state.state !== "WIN" && state.budget_left !== 0 && state.level_budget_left !== 0) {
        if (batch?.executed && state.stale_steps >= 24) {
          evolutionReceipt = (await runBoundaryEvolution("stall", levelSteps, state, state.level, ctx)).receipt;
          boundaryHandled = true;
        } else if (batch?.executed && computeLowNoveltyChurn(state)) {
          evolutionReceipt = (await runBoundaryEvolution("low_novelty_churn", levelSteps, state, state.level, ctx)).receipt;
          boundaryHandled = true;
        } else if (nonActingPythonCallsThisLevel >= 6 && !hasBoundStateTool) {
          evolutionReceipt = (await runBoundaryEvolution("observation_offload", levelSteps, state, state.level, ctx)).receipt;
          boundaryHandled = true;
        }
      }
    }
    let loopLine: string | undefined;
    let methodLine: string | undefined;
    let goalFalsifiedNote: string | undefined;
    if (components) {
      const state = python.state();
      const live = components.list().filter(item => item.status !== "dormant" && item.status !== "variant_broken");
      currentLoopSpec = deriveLoopSpec(live);
      const completionItem = currentLoopSpec.completion_check && components.current("tool", currentLoopSpec.completion_check);
      if (batch?.executed && completionItem && !completionItem.retired && !["semantic_suspect", "variant_broken", "dormant"].includes(completionItem.status ?? "") && python.runCompletionCheck) {
        const result = await python.runCompletionCheck(completionItem.name);
        if (result.error) {
          components.markStatus("tool", completionItem.name, "semantic_suspect");
          liveProgress = undefined;
          log("tool_semantic_check", { name: completionItem.name, verdict: "semantic_suspect", reason: result.error, level: state.level, step: state.step });
        } else {
          liveProgress = result;
          log("tool_auto_read", { name: completionItem.name, role: "completion_check", done: result.done, level: state.level, step: state.step });
          if (result.done === true && !batch.level_changed && state.state !== "WIN") {
            lastGoalFalsified = true;
            log("goal_hypothesis_falsified", { name: completionItem.name, level: state.level, step: state.step, progress: result.progress ?? null, detail: result.detail ?? null });
            components.updateLineageVerdict("tool", completionItem.name, completionItem.version, "epistemic_falsified", {
              level: state.level, step: state.step, failure_signature: "goal_hypothesis_falsified", witness_steps: [state.step],
            });
            goalFalsifiedNote = `GOAL HYPOTHESIS FALSIFIED: completion_check(${completionItem.name}) returned done=True at step ${state.step} without level_up — current goal criterion is insufficient or wrong; revise the goal hypothesis or add missing preconditions.`;
          } else if (result.done === false) {
            lastGoalFalsified = false;
          }
        }
      }
      const stateToolItem = currentLoopSpec.state_tool && components.current("tool", currentLoopSpec.state_tool);
      if (batch?.executed && stateToolItem && !stateToolItem.retired
        && !["probation", "semantic_suspect", "variant_broken", "dormant"].includes(stateToolItem.status ?? "")
        && !lastStateDigest && python.runStateTool) {
        lastStateDigest = await python.runStateTool(stateToolItem.name, stateToolItem.version);
        if (lastStateDigest) log("tool_auto_read", { name: stateToolItem.name, role: "state_tool", level: state.level, step: state.step });
      }
      python.setLoopSpec?.(stateToolItem && ["probation", "semantic_suspect", "variant_broken", "dormant"].includes(stateToolItem.status ?? "")
        ? { ...currentLoopSpec, state_tool: undefined } : currentLoopSpec);
      syncGuardConfig();
      python.setStateToolVersion?.(stateToolItem && !stateToolItem.retired
        && !["probation", "semantic_suspect", "variant_broken", "dormant"].includes(stateToolItem.status ?? "")
        ? stateToolItem.version : undefined);
      let passActionCap = options.maxActionsPerCall;
      if (currentLoopSpec.max_batch !== undefined) passActionCap = Math.min(passActionCap, currentLoopSpec.max_batch);
      python.setMaxActionsPerCall(passActionCap);
      const batchLimit = { global_limit: options.maxActionsPerCall, loop_max_batch: currentLoopSpec.max_batch ?? null,
        effective_limit: passActionCap, source: passActionCap < options.maxActionsPerCall ? "LoopSpec.max_batch" : "global" };
      const batchLimitKey = JSON.stringify(batchLimit);
      if (lastBatchLimit !== batchLimitKey) {
        log("action_batch_limit", { ...batchLimit, level: state.level, step: state.step });
        lastBatchLimit = batchLimitKey;
      }
      if (loopLevel !== state.level) {
        loopLevel = state.level;
        resetLoopCounters();
      }
      if (loopPass === 0) loopPass = 1;
      const effective = currentLoopSpec;
      if (effective.method) {
        const skill = live.find(item => item.kind === "skill" && item.layer === "L4" && item.name === effective.method
          && admitSkill(item).admissible);
        if (skill && skill.body) {
          const body = skill.body.trim().slice(0, 400);
          components.recordRead("skill", skill.name, state.level, state.step);
          log("method_injected", { method: skill.name, version: skill.version, level: state.level, step: state.step, chars: body.length });
          methodLine = `METHOD [${skill.name} v${skill.version}]: ${body}`;
        }
      }
      const goalPart = effective.goal ? `Goal: ${effective.goal}` : "Goal: clear current level";
      const methodPart = effective.method ? ` | Method: ${effective.method}` : "";
      const checkPart = effective.completion_check ? ` | Completion: ${effective.completion_check}` : "";
      const carried = lastPassResult ? ` | last pass: ${formatPassResult(lastPassResult).split(" | ").slice(1).join(" | ")}` : "";
      loopLine = `LOOP PASS ${loopPass}/${effective.max_iterations ?? LOOP_LIMITS.max_iterations.default} | ${goalPart}${checkPart}${methodPart}${carried}`;
      if (pendingLoopEvolutionReceipt) {
        const receipt = pendingLoopEvolutionReceipt;
        pendingLoopEvolutionReceipt = undefined;
        evolutionReceipt = evolutionReceipt ? `${evolutionReceipt}\n${receipt}` : receipt;
        boundaryHandled = true;
      }
    }
    if (pendingTrialReceipt) {
      const receipt = pendingTrialReceipt;
      pendingTrialReceipt = undefined;
      evolutionReceipt = evolutionReceipt ? `${evolutionReceipt}\n${receipt}` : receipt;
    }
    currentTraceBlock = null;
    const stateMessage = content(batch, false, { evolutionReceipt, boundaryHandled, loopLine, methodLine, goalFalsifiedNote });
    if (pendingHostBriefing) stateMessage.unshift({ type: "text", text: `HOST REFRAMER BRIEFING: ${pendingHostBriefing}` });
    return { systemPrompt: system, message: { customType: STATE_TYPE, content: stateMessage, display: false } };
  });
  pi.on("turn_start", () => { actedThisTurn = false; observeCallsThisTurn = 0; observeLimitHitThisTurn = false; toolBuildFreeUsedThisTurn = false; });
  pi.on("session_before_compact", async (event, ctx) => {
    const level = python.state().level;
    if (options.compactionMode !== "semantic" || process.env.PI_ARC_NO_LEVEL_CHECKPOINT_SCOPE === "parent_provider_requests"
      || disabledChildLevels.get("compaction") === level) return { cancel: true };
    const configuredLimit = process.env.PI_PROVIDER_MAX_REPORTED_TOKENS;
    const limit = configuredLimit === undefined ? undefined : Number(configuredLimit);
    if ((limit !== undefined && (!Number.isSafeInteger(limit) || limit <= 0)) || !ctx.model || !ctx.modelRegistry?.streamSimple || event.signal?.aborted)
      return { cancel: true };
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    event.signal?.addEventListener("abort", onAbort, { once: true });
    const explicitTimeoutRaw = process.env.ARC_LAYERED_COMPACTION_TIMEOUT_MS;
    const explicitTimeout = explicitTimeoutRaw ? Math.max(1, Number(explicitTimeoutRaw)) : undefined;
    const idleTimeout = Math.max(1, Number(process.env.ARC_LAYERED_COMPACTION_IDLE_TIMEOUT_MS ?? 120000));
    const from = Date.now();
    try {
      const preparation = event.preparation;
      if (!preparation?.firstKeptEntryId || !Number.isFinite(preparation.tokensBefore) || !preparation.messagesToSummarize?.length)
        return { cancel: true };
      const [, ...compactParts] = prompt("arc_layered_compact.md").split(/^## (\w+)\s*$/m);
      const compactTemplate = Object.fromEntries(compactParts.flatMap((name, index) =>
        index % 2 ? [] : [[name, compactParts[index + 1].trim()]]));
      const sessionData = sanitizeMessagesForCompaction({ previousSummary: preparation.previousSummary,
        messages: preparation.messagesToSummarize, turnPrefixMessages: preparation.turnPrefixMessages, fileOps: preparation.fileOps }, ctx.model.contextWindow ?? 128000);
      const promptInput = { systemPrompt: compactTemplate.summarize_system,
        messages: [{ role: "user", content: [{ type: "text", text: compactTemplate.summarize_user + "\n\nSession data:\n" + sessionData }], timestamp: Date.now() }], tools: [] };
      const outputTokens = Math.min(4096, options.outputTokens || 2048, ctx.model.maxTokens ?? 2048);
      const dispatch = () => consumeStreamWithIdleWatchdog(
        ctx.modelRegistry.streamSimple(ctx.model, promptInput as any, { signal: controller.signal, maxTokens: outputTokens }),
        Math.min(idleTimeout, explicitTimeout ?? Infinity),
        controller,
        explicitTimeout,
      );
      const reply: any = limit !== undefined ? await budgetedChildResult({ root: process.env.PI_PROVIDER_TOKEN_BUDGET_ROOT ?? store,
        limit, context: promptInput, outputTokens,
        onUnmeasured: reason => disableChildService("compaction", level, reason) }, dispatch) : await dispatch();
      write("usage.jsonl", { decision, kind: "compaction", model: ctx.model.id, ...usageRecord(reply),
        ms: Date.now() - from, stop_reason: reply.stopReason });
      const summary = reply.content?.filter((part: any) => part.type === "text").map((part: any) => part.text).join("\n").trim();
      if (reply.stopReason !== "stop" || !summary || (limit !== undefined && !reportedUsageTokens(reply.usage, true)) || controller.signal.aborted) {
        disableChildService("compaction", level, reply.stopReason || "invalid_summary");
        return { cancel: true };
      }
      if (!reportedUsageTokens(reply.usage, true)) disableChildService("compaction", level, "child_unmeasured_usage");
      const snapState = python.state();
      mergeFactsIntoWorkspace(extractSummaryFacts(summary), level, snapState.step);
      log("semantic_compaction_summary", { level, step: snapState.step, session_chars: sessionData.length, ms: Date.now() - from });
      return { compaction: { summary: resumeSummary(summary), firstKeptEntryId: preparation.firstKeptEntryId,
        tokensBefore: preparation.tokensBefore, usage: reply.usage,
        details: { level, step: snapState.step, state: snapState.state, actions_used: snapState.actions_used,
          kept_from_entry: preparation.firstKeptEntryId, timestamp: Date.now() } } };
    } catch (error) {
      disableChildService("compaction", level, controller.signal.aborted ? "timeout_or_abort" : "provider_error");
      log("semantic_compaction_cancelled", { error: String(error), level, ms: Date.now() - from });
      return { cancel: true };
    } finally {
      event.signal?.removeEventListener("abort", onAbort);
    }
  });

  pi.on("session_compact", () => { postCompact = true; postCompactRequestSeen = false; pendingFactsInjectAfterCompact = true; semanticFallback = undefined; });
  pi.on("context", (event, ctx) => {
    for (const message of event.messages) if (message.role === "assistant")
      for (const part of message.content ?? []) if (part.type === "toolCall") actionToolNames.set(part.id, part.name);
    let messages = event.messages;
    if (options.compactionMode !== "semantic") {
    const window = (ctx.model?.contextWindow ?? 128000);
    const scale = calibratedSamples > 0 ? calibratedRatio : 1.0;
    const overhead = calibratedSamples > 0 ? calibratedOverhead : 0;
    const fallbackCap = window - 32000;
    const requestedCap = options.contextCap ?? fallbackCap;
    const cap = Math.min(requestedCap, window - options.outputTokens - 8192);
    const target = Math.min(options.contextTarget ?? Math.floor(cap / 2), cap);
    const recoveryReserve = recoveryText ? estimateTokens({ role: "user", content: [{ type: "text", text: recoveryText }] }) : 0;
    const effectiveCap = Math.max(2048, Math.floor((cap - overhead) / scale) - recoveryReserve);
    const effectiveTarget = Math.min(Math.floor(target / scale), effectiveCap);
    const projectReasoning = options.reasoningProjection;
    const cutIndex = watermark.compactedCutIndex < event.messages.length ? watermark.compactedCutIndex : 0;
    const sourceMessages = cutIndex ? event.messages.slice(cutIndex) : event.messages;
    const reasoning = projectReasoning ? reasoningProjection.project(sourceMessages) : { messages: sourceMessages, removedChars: 0, consecutiveNoopTurns: 0 };
    if (reasoning.removedChars) log("reasoning_projection", { removed_chars: reasoning.removedChars });
    if (reasoning.consecutiveNoopTurns === 3) log("reasoning_projection_noop", {
      detected_chars: "detectedChars" in reasoning ? reasoning.detectedChars : 0,
      completed_exchanges: "completedExchanges" in reasoning ? reasoning.completedExchanges : 0,
      provider: ctx.model?.provider, model: ctx.model?.id,
    });
    const preArchive = archiveIfEnabled();
    const preEvict = preArchive ? foldRecoverably(reasoning.messages, Number.POSITIVE_INFINITY, preArchive, appliedFoldedResults)
      : { messages: reasoning.messages, folded: 0 };
    if (preEvict.folded) log("archive_fold", { count: preEvict.folded, keep: "applied" });
      const evicted = evict(preEvict.messages, effectiveCap, effectiveTarget, extraBlocks, Math.max(0, evictAnchorIndex - cutIndex));
    evictAnchorIndex = cutIndex + evicted.cut;
    extraBlocks = Math.max(0, extraBlocks - evicted.blocks);
    if (evicted.cut > 0) for (const message of sourceMessages.slice(0, evicted.cut)) {
      if (message?.role === "toolResult" && typeof message.toolCallId === "string") {
        appliedFoldedResults.delete(message.toolCallId);
        appliedFolds?.delete(message.toolCallId);
      }
    }
    const result = evicted;
    if (result.cut > 0) {
      const state = python.state();
      const carry = options.harnessProfile && components
        ? components.list("tool").map(item => `tool/${item.name} v${item.version}`).join(", ")
        : readCapabilityContext(options.root);
      recoveryText = ["Earlier context was trimmed. Current work files and recent action results:",
        carry, `Level ${state.level}, step ${state.step}, ${state.state}.`, ...trail.slice(-6)].filter(Boolean).join("\n");
      if (result.blocks) warningAnchor = -1;
    } else if (result.before - result.removed >= effectiveCap * 0.85 && warningAnchor !== evictAnchorIndex) {
      contextWarning = true;
      warningAnchor = evictAnchorIndex;
    }
    rawEstimate = result.before;
    rollThreshold = (options.rollAfter ?? 0) > 0 ? (options.rollAfter ?? 0) * cap : 0;
    if (result.blocks) log("evict", { blocks: result.blocks, messages: event.messages.length - result.messages.length,
      tokens_removed: result.removed, estimate_before: result.before, cap: effectiveCap, target: effectiveTarget });
    let effectiveFoldAfter = options.harnessProfile && components && components.list("memory").length === 0 && options.foldAfter > 0
      ? Math.max(options.foldAfter, 10)
      : options.foldAfter;
    if (options.foldBand && options.foldBand > 0 && effectiveFoldAfter > 0) {
      const estimate = projectReasoning
        ? event.messages.slice(result.cut).reduce((sum, message) => sum + estimateTokens(message), 0)
        : result.messages.reduce((sum, message) => sum + estimateTokens(message), 0);
      if (estimate < foldEstimateAnchor) foldEstimateAnchor = estimate;
      if (estimate - foldEstimateAnchor < options.foldBand) {
        effectiveFoldAfter = 0;
      } else {
        foldEstimateAnchor = estimate;
      }
    }
    const projected = appliedFolds?.size ? result.messages.map(message => {
      if (message.role !== "toolResult") return message;
      const content = appliedFolds.get(message.toolCallId);
      return content ? { ...message, content } : message;
    }) : result.messages;
    const folding = archive ? { messages: projected, folded: 0 } : fold(projected, effectiveFoldAfter, appliedFolds);
    const archivedAgain = archive ? foldRecoverably(result.messages, effectiveFoldAfter > 0 ? options.foldAfter || 10 : 0, archive, appliedFoldedResults) : undefined;
    if (archivedAgain?.folded) log("archive_fold", { count: archivedAgain.folded });
    const preObs = archive || effectiveFoldAfter <= 0 || !options.foldPreAction
      ? { messages: archivedAgain?.messages ?? folding.messages, folded: 0 }
      : foldPreActionObservations(folding.messages, appliedFolds);
    if (folding.folded || preObs.folded) log("fold", { parts: folding.folded, pre_action_observe: preObs.folded, keep_blocks: effectiveFoldAfter });
    messages = recoveryText ? [{ role: "user", content: [{ type: "text", text: recoveryText }] }, ...preObs.messages] : preObs.messages;
    if (cutIndex && watermark.snapshot) messages = [{ role: "user", content: [{ type: "text", text: renderContinuitySnapshot(watermark.snapshot) }] }, ...messages];
    const estimate = messages.reduce((sum, message) => sum + estimateTokens(message), 0);
    const calibratedEstimate = Math.ceil(estimate * scale) + overhead;
    const hardTarget = (ctx.model?.contextWindow ?? 128000) - options.compactMargin;
    watermark.triggerThreshold = hardTarget;
    watermark.resumeTarget = Math.floor(hardTarget * 0.65);
    if (options.compactMargin > 0 && calibratedEstimate > hardTarget
      && (decision - watermark.compactedAtDecision >= watermark.minDecisionsBetweenCompacts || calibratedEstimate > window - 1024)) {
      const state = python.state();
      const snapshot = continuitySnapshot(state, levelSteps, event.messages, continuityEvidence(state));
      const episodicContinuity = episodicMemory.renderForContinuity(state.level, 900);
      const summary = [renderContinuitySnapshot(snapshot), episodicContinuity, "Earlier history was compacted away. What you know so far:",
        options.harnessProfile ? "" : TAGS.filter(tag => memory[tag]).map(tag => `${tag}: ${memory[tag]}`).join("\n"),
        options.notebook ? NOTEBOOK_SECTIONS.filter(name => notebook[name]).map(name => `${name}: ${notebook[name]}`).join("\n") : "",
        lastReviewCallback ? `Last review callback: ${lastReviewCallback}` : "",
        capabilityContext ? `Capabilities restored after eviction:\n${capabilityContext}` : "",
        `Progress: level ${state.level} of ${state.win_levels}, ${state.state}, ${state.actions_used} actions used` +
          `${state.budget_left === undefined ? "" : `, ${state.budget_left} budget left`}.`,
        trail.length ? `Recent action results:\n${trail.join("\n")}` : ""].filter(Boolean).join("\n\n");
      const compacted = compactHistory(messages, summary);
      if (compacted) {
        flushEpisodicPhase("compaction", levelSteps, state);
        log("compact", { messages_before: messages.length, messages_after: compacted.length, estimate_before: estimate, calibrated_estimate: calibratedEstimate, target: hardTarget });
        const retained = compacted.length - 1;
        watermark.compactedCutIndex = Math.max(cutIndex, cutIndex + evicted.cut + messages.length - retained - Number(Boolean(recoveryText)) - Number(Boolean(cutIndex && watermark.snapshot)));
        watermark.compactedAtDecision = decision;
        watermark.compactedAtSegment = segment;
        watermark.snapshot = snapshot;
        writeFileSync(watermarkPath + ".tmp", JSON.stringify(watermark), "utf8");
        renameSync(watermarkPath + ".tmp", watermarkPath);
        messages = compacted;
      }
    }
    } else {
      let source = event.messages;
      if (semanticFallback) {
        const anchor = source.findIndex((message: any) => message === semanticFallback!.anchor
          || createHash("sha256").update(JSON.stringify(message)).digest("hex") === semanticFallback!.key);
        if (anchor >= 0) source = [{ role: "user", content: [{ type: "text", text: semanticFallback.summary }] }, ...source.slice(anchor)];
        else semanticFallback = undefined; // Native compaction/session replacement retired this projection.
      }
      const imageKeepWindow = Math.max(1, Number(process.env.ARC_LAYERED_IMAGE_KEEP_WINDOW ?? 1));
      messages = latestImageOnly(source, imageKeepWindow);
      const estimate = messages.reduce((sum: number, message: any) => sum + estimateTokens(message), 0);
      rawEstimate = estimate;
      const calibratedEstimate = Math.ceil(estimate * (calibratedSamples > 0 ? calibratedRatio : 1)) + (calibratedSamples > 0 ? calibratedOverhead : 0);
      const hardTarget = (ctx.model?.contextWindow ?? 128000) - Math.min(options.outputTokens, ctx.model?.maxTokens ?? options.outputTokens) - 4096;
      if (calibratedEstimate > hardTarget) {
        const state = python.state();
        const snapshot = continuitySnapshot(state, levelSteps, event.messages, continuityEvidence(state));
        const summary = resumeSummary([renderContinuitySnapshot(snapshot), episodicMemory.renderForContinuity(state.level, 900),
          "Earlier history reached the context hard wall. Recover detailed evidence from the workspace.", ...trail.slice(-6)].filter(Boolean).join("\n\n"));
        const compacted = compactHistoryWithCut(messages, summary, {
          targetTokens: Math.floor(hardTarget * 0.72),
          minKeepBlocks: 3,
          keepRecentTokens: 16000,
        });
        if (compacted) {
          const anchorMsg = messages[compacted.cut];
          semanticFallback = { anchor: anchorMsg, key: createHash("sha256").update(JSON.stringify(anchorMsg)).digest("hex"), summary };
          messages = compacted.messages;
        } else {
          // A single oversized block cannot be split without breaking tool pairs.
          // Replace the completed block with current canonical facts and a recovery summary.
          messages = [{ role: "user", content: [{ type: "text", text: summary }] }, { role: "user", content: content(null) }];
        }
        log("semantic_compaction_fallback", { level: state.level, step: state.step, estimate_before: estimate,
          calibrated_estimate: calibratedEstimate, target: hardTarget, messages_before: event.messages.length, messages_after: messages.length });
      }
    }
    if (pendingObserveCheckpoint > 0) messages = [...messages, { role: "user", content: content(null, true) }];
    if (options.compactionMode === "semantic") {
      const imageKeepWindow = Math.max(1, Number(process.env.ARC_LAYERED_IMAGE_KEEP_WINDOW ?? 1));
      messages = latestImageOnly(messages, imageKeepWindow);
    }
    messages = messages.filter(m => !activeHarnessMsgs.has(m));
    if (components && messages.length > 0 && !policyCoordinator?.current()) {
      const lastIdx = messages.length - 1;
      const lastMsg = messages[lastIdx];
      if (lastMsg && Array.isArray(lastMsg.content)) {
        const current = lastMsg.content.filter((part: any) => part.type === "text").map((part: any) => part.text).join("\n");
        const allLive = components.list().filter(item => item.status !== "dormant" && item.status !== "variant_broken");
        const live = allLive.filter(item => item.kind !== "skill" || admitSkill(item).admissible);
        const state = python.state();
        const reviewDue = Boolean(lastEvolution && lastEvolution.level === state.level && lastEvolution.actionsSince >= 15 && lastEvolution.newStatesSince === 0);
        if (primeP4 && reviewDue && lastEvolution?.kind === "prompt") {
          const prompt = live.find(item => item.kind === "prompt" && item.name === lastEvolution.name);
          if (prompt && prompt.status !== "review_due") {
            const marked = components.markReviewDue("prompt", prompt.name);
            live[live.indexOf(prompt)] = marked;
            log("prompt_review_due", { name: prompt.name, version: prompt.version, level: state.level,
              actions_since: lastEvolution.actionsSince, new_states_since: lastEvolution.newStatesSince });
          }
        }
        const memories = live.filter(item => item.kind === "memory")
          .sort((a, b) => Number(!(a.layer === "L4" && a.scope === "level")) - Number(!(b.layer === "L4" && b.scope === "level")) || ((a.scope ?? "level") === "level" ? 0 : 1) - ((b.scope ?? "level") === "level" ? 0 : 1))
          .slice(0, 6)
          .map(item => {
            const contradicted = Object.keys(item.verify ?? {}).some(rule => {
              const stat = python.memoryCheckStats?.[`${item.name}/${rule}`];
              return Number(stat?.counter ?? 0) > 0 && !stat?.unscoped;
            });
            const strategyCard = item.layer === "L4" && (item.scope ?? "level") === "level";
            if (contradicted && strategyCard && item.status !== "quarantined") {
              components.markStatus("memory", item.name, "quarantined");
              log("strategy_quarantined", { name: item.name, version: item.version, level: state.level, verify_failures: 1 });
            }
            if (contradicted && strategyCard || item.status === "quarantined" && strategyCard)
              return { item, line: `[QUARANTINED STRATEGY: ${item.name} v${item.version} — verify counterexample; rely on live transitions until revised]` };
            if (contradicted || item.status === "contradicted") {
              return { item, line: `${strategyCard ? "[STRATEGY] " : ""}[CONTRADICTED] ${item.name} v${item.version}` };
            }
            const statusTag = item.status === "probation" ? `[PROVISIONAL_ON_L${state.level}] `
              : item.status && item.status !== "active" ? `[${item.status.toUpperCase()}] ` : "";
            const since = levelSteps.filter(step => step.level === state.level && step.step > (components.stats(item.kind, item.name)?.updated_step ?? state.step));
            const voluntaryResets = since.filter(step => step.action === "RESET" && (step.actor_origin ? step.actor_origin === "solver_voluntary" : !step.is_replay_prefix && !step.death)).length;
            const verifyFailures = since.filter(step => (step.verify_failed?.length ?? 0) > 0).length;
            const newStates = since.filter(step => step.new).length;
            const surprises = surpriseSteps.filter(step => step > (components.stats(item.kind, item.name)?.updated_step ?? state.step)).length;
            const epistemicBroken = item.layer === "L4" && (item.scope ?? "level") === "level"
              && (verifyFailures >= 1 || (since.length >= 8 && newStates === 0 && voluntaryResets === 0) || surprises >= 2);
            const complianceGap = item.layer === "L4" && (item.scope ?? "level") === "level"
              && !epistemicBroken && voluntaryResets >= 2 && newStates === 0;
            if (epistemicBroken) quarantinedStrategies.add(`${state.level}:${item.name}:v${item.version}`);
            const quarantined = quarantinedStrategies.has(`${state.level}:${item.name}:v${item.version}`);
            if (quarantined && item.status !== "quarantined") {
              components.markStatus("memory", item.name, "quarantined");
              log("strategy_quarantined", { name: item.name, version: item.version, level: state.level,
                verify_failures: verifyFailures, voluntary_resets: voluntaryResets, actions_since: since.length, new_states: newStates, surprises });
            }
            if (complianceGap) {
              log("strategy_compliance_gap", { name: item.name, version: item.version, level: state.level, voluntary_resets: voluntaryResets, new_states: newStates });
            }
            const dueTag = epistemicBroken || (reviewDue && lastEvolution?.kind === "memory" && lastEvolution?.name === item.name) ? " [REVIEW_DUE]" : "";
            const complianceTag = complianceGap ? ` [COMPLIANCE_GAP: solver issued ${voluntaryResets} voluntary RESETs without new states; reassess the next branch against the recorded evidence]` : "";
            return { item, line: quarantined
              ? `[QUARANTINED STRATEGY: ${item.name} v${item.version} — live evidence contradicted or stalled; revise before use]`
              : `${item.layer === "L4" && (item.scope ?? "level") === "level" ? "[STRATEGY] " : ""}${statusTag}${formatComponentLine(item)}${dueTag}${complianceTag}` };
          });
        const prompts = live.filter(item => item.kind === "prompt")
          .filter(item => !primeP4 || ((item._host?.auto_scope?.level == null || item._host.auto_scope.level === state.level)
            && (item._host?.auto_scope?.mode == null || item._host.auto_scope.mode === deriveOrchestration(state, live).mode)))
          .slice(0, 1).map(item => ({
            item,
            line: `${item.status && item.status !== "active" ? `[${item.status.toUpperCase()}] ` : ""}${formatComponentLine(item)}`,
          }));
        const strategies = memories.filter(entry => entry.item.layer === "L4" && (entry.item.scope ?? "level") === "level");
        const strategy = strategies[0];
        const strategyBroken = Boolean(strategy && (strategy.line.includes("[CONTRADICTED]") || strategy.line.includes("[REVIEW_DUE]") || strategy.line.includes("[QUARANTINED STRATEGY")));
        const orch = deriveOrchestration(state, live, strategyBroken);
        const skillEntries = live.filter(item => item.kind === "skill").slice(0, 2).map(item => ({
          item, line: `SKILL ${item.name} v${item.version} [when: ${item.when ?? "as applicable"}] — ${item.summary} (read_component)`,
        }));
        const toolEntries = live.filter(item => item.kind === "tool")
          .sort((a, b) => (repeatMismatches.get(`${state.level}/${a.name}`) ?? 0) - (repeatMismatches.get(`${state.level}/${b.name}`) ?? 0))
          .map(item => {
            const mm = repeatMismatches.get(`${state.level}/${item.name}`) ?? 0;
            const mmTag = mm > 0 ? ` [repeat_mismatch=${mm}]` : "";
            const health = item.status === "semantic_suspect" ? "[SEMANTIC_SUSPECT: repair or retire before trusting] "
              : item.status === "probation" ? "[PROBATION] " : "";
            const stats = components.stats("tool", item.name)?.by_level[String(state.level)];
            const lowUtility = (stats?.invocations ?? 0) >= 3 && (stats?.action_producing ?? 0) === 0
              && ((stats?.post_call_manual_rescans ?? 0) >= 2 || (stats?.post_call_new_states ?? 0) === 0)
              ? " [LOW_UTILITY / NEEDS_SEMANTIC_FIX]" : "";
            return { item, line: `${health}TOOL ${item.name}() v${item.version}${mmTag}${lowUtility} — when: ${item.when ?? "inspect current state"}; out/branch: ${item.out_branch ?? item.summary}` };
          });
        const l3Memories = memories.filter(entry => !strategies.includes(entry));
        const ordered = [...strategies, ...prompts, ...skillEntries, ...l3Memories, ...toolEntries];
        const modelSnap = python.capabilitySnapshot?.()?.model as any;
        const customAgents = live.filter(item => item.kind === "subagent").map(item => `${item.name}: ${item.summary}`);
        const showConsults = orch.mode === "REFRAME" || state.stale_steps >= 16 || cognitiveAudits > 0;
        const builtInReframer = orch.mode === "REFRAME" && options.consult !== false && !live.some(item => item.kind === "subagent" && item.name === "reframer")
          ? ["reframer: clean-context reframing — 2 mutually exclusive explanations (mechanism or missing win/progress) + 1 single-variable probe"]
          : [];
        const agents = showConsults ? [...builtInReframer, ...customAgents].join("; ") : "";
        let block = "## ACTIVE HARNESS";
        if (taskEmergencyDemoteEnabled) block += "\nEMERGENCY REPAIR: two Evolution timeouts; the task Agent may use reflect_component(op='demote'|'retire') to disable a proven misleading component, or consult('reframer') before more probes.";
        const emitOrch = live.length > 0 || Boolean(modelSnap) || (orch.mode === "REFRAME" && options.consult !== false);
        if (emitOrch) {
          const orchText = orch.line;
          if (block.length + orchText.length + 1 <= 2500) {
            block += `\n${orchText}`;
            if (orch.discovery?.followups === 0) {
              const discoveryKey = `${state.level}/discovery/${orch.discovery.step}`;
              if (!shownTurns.has(discoveryKey)) {
                block += `\nDISCOVERY LATCH: step ${orch.discovery.step} (${orch.discovery.action}) reached state ${orch.discovery.after_hash?.slice(0, 6) ?? "unknown"} (diff=${orch.discovery.changed_cells ?? "?"} cells); 0 follow-up probes tested from this state yet.`;
                shownTurns.set(discoveryKey, new Set([decision + 1]));
              }
            }
            if (orch.orchItem) {
              const oKey = `${state.level}/orchestration/${orch.orchItem.name}`;
              for (const bucket of [oKey, `${oKey}/${orch.orchItem.version}`]) {
                const turns = shownTurns.get(bucket) ?? new Set<number>();
                turns.add(decision + 1);
                shownTurns.set(bucket, turns);
              }
            }
          }
        }
        let consultAdded = false;
        const appendConsult = () => {
          if (!consultAdded && agents && block.length + agents.length + 21 <= 2500) {
            block += `\nSUBAGENTS (consult): ${agents}`;
            consultAdded = true;
          }
        };
        if (orch.mode === "REFRAME" && !strategy) appendConsult();
        for (const entry of ordered) {
          const { item } = entry;
          const versionKey = `${state.level}/${item.kind}/${item.name}/${item.version}`;
          const line = entry.line;
          if (block.length + line.length + 1 <= 2500) {
            block += `\n${line}`;
            const key = `${state.level}/${item.kind}/${item.name}`;
            for (const bucket of [key, `${key}/${item.version}`]) {
              const turns = shownTurns.get(bucket) ?? new Set<number>();
              turns.add(decision + 1);
              shownTurns.set(bucket, turns);
            }
          }
          if (orch.mode === "REFRAME" && entry === strategy) appendConsult();
        }
        const modelLine = modelSnap
          ? (modelSnap.error
              ? `MODEL work/model.py [ERROR]: ${String(modelSnap.error).slice(0, 100)}`
              : (() => {
                  const lvlKey = String(state.level);
                  const cur = modelSnap.by_level?.[lvlKey];
                  const liveCur = modelSnap.live?.[lvlKey];
                  const liveTag = (liveCur?.tested ?? 0) > 0 ? ` [L${state.level} live: ${liveCur.correct}/${liveCur.tested}]` : "";
                  return `MODEL work/model.py (${(modelSnap.funcs ?? []).join("+") || "present"}): backtest ${modelSnap.correct ?? 0}/${modelSnap.tested ?? 0}${cur ? ` (L${state.level}: ${cur.correct}/${cur.tested})` : ""}${liveTag}${modelSnap.runtime_error ? ` [runtime_err: ${String(modelSnap.runtime_error).slice(0, 60)}]` : ""}`;
                })())
          : "";
        if (modelLine && block.length + modelLine.length + 1 <= 2500) {
          block += `\n${modelLine}`;
        }
        appendConsult();
        if (block !== "## ACTIVE HARNESS" && !messages.some(m => Array.isArray(m?.content) && m.content.some((p: any) => p.type === "text" && typeof p.text === "string" && p.text.includes(block)))) {
          const trailingHarness = { role: "user", content: [{ type: "text", text: block }] };
          activeHarnessMsgs.add(trailingHarness);
          messages = [...messages, trailingHarness];
        }
      }
      const active = components.list().filter(item => item.kind === "memory" || item.kind === "prompt" || item.kind === "orchestration");
      const visible = messages.map(message => Array.isArray(message.content)
        ? message.content.filter((part: any) => part.type === "text").map((part: any) => part.text).join("\n") : "").join("\n");
      for (const item of active) {
        const matched = item.kind === "orchestration"
          ? visible.includes(`(${item.name} v${item.version})`)
          : visible.includes(`${item.kind.toUpperCase()} ${item.name} v${item.version}: ${item.body}`);
        if (matched) log("live_injected", { component_kind: item.kind, layer: item.layer ?? null, scope: item.scope, status: item.status, name: item.name, version: item.version, decision: decision + 1 });
      }
    }
    // Context hooks may receive their previous output. Replace only our dedicated
    // text parts, never canonical observation or user-authored text.
    if (tsEnabled) messages = messages.map(message => Array.isArray(message.content) ? { ...message,
      content: message.content.filter((part: any) => !policyProjectionParts.has(part)) } : message);
    const policyRecord = policyCoordinator?.current();
    if (components && policyRecord && messages.length) {
      try {
        const projected = projectPolicy({ policy: policyRecord.effective,
          read: ref => { const item = components.read(ref.kind, ref.name, ref.version); if (item.hash !== ref.hash) throw Error("Policy projection reference mismatch"); return item.body; },
          maxChars: 6000, statusLine: `## ORCHESTRATION TS ${policyRecord.source.name}@${policyRecord.source.version} revision=${policyRecord.revision}` });
        const last = messages.length - 1, message = messages[last];
        const part = { type: "text", text: projected.text };
        policyProjectionParts.add(part);
        messages = messages.map((row, i) => i === last
          ? { ...row, content: [...(Array.isArray(message.content) ? message.content : [{ type: "text", text: String(message.content ?? "") }]), part] } : row);
      } catch (error) {
        policyCoordinator?.disable(`projection failed: ${String(error)}`);
        syncPolicyTools();
        log("orchestration_projection_error", { error: String(error) });
      }
    }
    messages = messages.map(message => recoverActionTool(message));
    latestContextEstimate = messages.reduce((sum, message) => sum + estimateTokens(message), 0);
    write("context.jsonl", { t: new Date().toISOString(), segment, decision: decision + 1,
      total_estimate: latestContextEstimate,
      messages: messages.map(message => ({ role: message.role, type: message.customType,
        tokens: estimateTokens(message), image: Array.isArray(message.content) && message.content.some((part: any) => part.type === "image") })) });
    return { messages };
  });
  pi.on("before_provider_request", (event, ctx) => {
    if (postCompactRequestSeen) postCompact = false;
    if (postCompact) postCompactRequestSeen = true;
    if (request) requests.finish(request);
    request = requests.start("parent", decision += 1);
    const currentEst = latestContextEstimate;
    requestContextEstimate = currentEst;
    latestContextEstimate = undefined;
    const payload = event.payload as Record<string, any>;
    const policyRecord = policyCoordinator?.current();
    if (policyRecord) {
      const serialized = JSON.stringify(payload.messages ?? payload.input ?? []);
      const marker = `## ORCHESTRATION TS ${policyRecord.source.name}@${policyRecord.source.version} revision=${policyRecord.revision}`;
      log("orchestration_provider_request", { revision: policyRecord.revision, source: policyRecord.source,
        projected: serialized.includes(marker), stage: "before_provider_request",
        tools: (payload.tools ?? []).map((tool: any) => tool.function?.name ?? tool.name).filter(Boolean) });
    }
    if (!options.outputTokens) return;
    const key = ctx.model?.api?.includes("responses") ? "max_output_tokens" : "max_completion_tokens" in payload ? "max_completion_tokens" : "max_tokens";
    for (const name of ["max_tokens", "max_completion_tokens", "max_output_tokens"]) delete payload[name];
    let limit = Math.min(options.outputTokens, ctx.model?.maxTokens ?? options.outputTokens);
    if (consecutiveLengthStops >= 1) {
      if ("enable_thinking" in payload) payload.enable_thinking = false;
      if ("reasoning_effort" in payload) payload.reasoning_effort = "none";
      const bumped = Math.max(options.outputTokens, Math.min(16384, options.outputTokens * 2));
      limit = Math.min(bumped, ctx.model?.maxTokens ?? bumped);
      log("length_recovery", { attempt: consecutiveLengthStops, output_tokens: limit });
    }
    if (ctx.model?.contextWindow && currentEst !== undefined) {
      const estInput = Math.ceil(currentEst * (calibratedSamples > 0 ? calibratedRatio : 1.0)) + (calibratedSamples > 0 ? calibratedOverhead : 0);
      if (estInput + limit > ctx.model.contextWindow - 1024) {
        limit = Math.min(limit, Math.max(512, ctx.model.contextWindow - estInput - 1024));
      }
    }
    currentRequestOutputTokens = limit;
    payload[key] = limit;
    return payload;
  });
  pi.on("after_provider_response", event => { if (request) requests.headers(request, event.status); });

  pi.on("message_end", event => {
    const message: any = event.message;
    if (message.role === "toolResult") {
      const repaired = recoverActionTool(message, true);
      return repaired === message ? undefined : { message: repaired };
    }
    if (message.role !== "assistant") return;
    for (const part of message.content ?? []) if (part.type === "toolCall") actionToolNames.set(part.id, part.name);
    const usage = usageRecord(message);
    if (request && requestContextEstimate !== undefined && usage.input !== null && usage.cache_read !== null && usage.cache_write !== null) {
      const reported = usage.input + usage.cache_read + usage.cache_write;
      if (requestContextEstimate > 0 && reported > 0) {
        calibratedSamples += 1;
        if (requestContextEstimate < 4000) {
          calibratedOverhead = Math.max(calibratedOverhead, Math.min(12000, Math.max(0, reported - requestContextEstimate)));
        } else {
          const rawRatio = Math.max(1.0, Math.min(2.2, (reported - calibratedOverhead) / requestContextEstimate));
          ratioWindow.push(rawRatio);
          if (ratioWindow.length > 8) ratioWindow.shift();
          const sorted = [...ratioWindow].sort((a, b) => a - b);
          const middle = Math.floor(sorted.length / 2);
          const median = sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
          calibratedRatio = calibratedRatio * 0.6 + median * 0.4;
        }
      }
      write("context-calibration.jsonl", { t: new Date().toISOString(), request_id: request, decision,
        message_estimate: requestContextEstimate, reported_input_with_cache: reported,
        ratio: requestContextEstimate > 0 ? reported / requestContextEstimate : null,
        scope: "estimate excludes system and tool schemas; reported input includes them and image accounting" });
    }
    if (request) requests.finish(request, message);
    request = undefined;
    lastStop = message.stopReason;
    segmentTokens += (message.usage?.input ?? 0) + (message.usage?.output ?? 0);
    write("usage.jsonl", { decision, kind: "agent", ...usageRecord(message), model: message.model, request_id: requests.idFor(message) ?? null });
    if (message.stopReason === "length") {
      consecutiveLengthStops += 1;
      log("length_truncation", { consecutive: consecutiveLengthStops, output_tokens: currentRequestOutputTokens, max_recoveries: maxLengthRecoveries });
    } else if (message.stopReason === "stop") {
      consecutiveLengthStops = 0;
    }
    if (message.stopReason === "error" && /context (window|length)|maximum context|too long|too many tokens/i.test(message.errorMessage ?? "")) {
      extraBlocks += 1;
      lastStop = "context_overflow";
      log("context_overflow", { error: message.errorMessage, extra_blocks: extraBlocks });
    }
    const msgText = (message.content ?? []).filter((part: any) => part.type === "text" || part.type === "thinking")
      .map((part: any) => String(part.type === "thinking" ? (part.thinking ?? part.text ?? "") : (part.text ?? ""))).join("\n").trim();
    if (msgText) {
      const tb = ensureTraceBlock();
      tb.reasoningTail = `${tb.reasoningTail ? `${tb.reasoningTail}\n` : ""}${msgText}`.slice(-800);
    }
    const found = options.harnessProfile ? {} : extractTags(message.content.filter((part: any) => part.type === "text").map((part: any) => part.text).join("\n"));
    if (Object.keys(found).length) {
      pi.appendEntry(MEMORY_TYPE, memory = { ...memory, ...found });
      writeFileSync(join(store, "memory.json"), JSON.stringify(memory, null, 1), "utf8");
    }
  });

  pi.on("agent_before_settle", async (event, ctx) => {
    if (event.outcome !== "completed" || lastStop === "length" || lastStop === "error") return;
    const state: LayeredState = python.state();
    const acted = segmentActions > 0;
    if (!endReason) {
      endReason = state.state === "WIN" ? "win" : state.budget_left === 0 || state.level_budget_left === 0 ? "budget" : softLimit();
    }
    if (!endReason && idle >= options.idleContinuations) endReason = "idle";
    if (acted) {
      const cap = policyCoordinator?.current()?.effective.flow.maxActionsPerPass ?? currentLoopSpec.max_actions_per_pass ?? LOOP_LIMITS.max_actions_per_pass.default;
      const terminal = endReason === "win" || endReason === "budget" || endReason === "level_change" || endReason === "game_over";
      if (passActions >= cap || terminal) await closeLoopPass(state, ctx);
    }
    if (endReason) return;
    if (pendingObserveCheckpoint > 0) return { continue: true };
    if (policyCoordinator?.current()?.effective.flow.onSettle === "settle") return;
    idle += 1;
    return { continue: true, entries: [...event.entries, { type: "custom_message", customType: STATE_TYPE,
      content: content(null, true), display: false }] };
  });
  pi.on("agent_settled", () => log("segment_end", {
    reason: endReason ?? (lastStop === "length" && consecutiveLengthStops >= maxLengthRecoveries ? "length_exhausted" : lastStop ?? "aborted"),
    actions: segmentActions, tokens: segmentTokens,
    raw_estimate: rawEstimate, ...(rollThreshold > 0 ? { roll_threshold: rollThreshold, session_oversized: rawEstimate > rollThreshold } : {}) }));
  pi.on("session_shutdown", () => {
    if (levelSteps.length) {
      const st = safeState();
      const invUnchanged = boardInventoryEnabled && st.frame.length ? boardInventory(st.frame, levelChangedColors).unchanged : [];
      writeLevelReview(options.root, levelSteps[0].level, st, levelSteps, [], options.harnessProfile && components ? {
        components,
        verifyStats: python.memoryCheckStats,
        consults: consultsByLevel.get(levelSteps[0].level) ?? 0,
        attemptMetrics: { ...attemptMetrics, errors: [...attemptMetrics.errors] },
        unchangedSymbols: invUnchanged,
      } : undefined);
    }
    python.close();
  });
}

export default function arcLayeredExtension(pi: ExtensionAPI) {
  const env = process.env, root = env.ARC_RUN_ROOT ?? process.cwd(), local = env.ARC_LAYERED_CONFIG === "kaggle-local";
  const harnessProfile = env.ARC_LAYERED_PROFILE === "qwen27b-harness";
  const qwen27b = env.ARC_LAYERED_PROFILE === "qwen27b" || harnessProfile;
  const maxActionsPerCall = 16;
  const stuckAfter = Number(env.ARC_LAYERED_STUCK_AFTER ?? (harnessProfile ? 16 : 8));
  if (env.PI_PROVIDER_MAX_REPORTED_TOKENS) {
    const store = join(root, "harness");
    mkdirSync(store, { recursive: true });
    installReportedTokenBudget(pi, store, { countCache: env.ARC_LAYERED_COUNT_CACHE === "1" });
    installProviderTelemetry(pi, { root: store, scope: "arc-layered" });
  }
  const python = new LayeredPython(new BridgeClient(env.PI_ARC_BRIDGE_URL!, env.PI_ARC_ACTION_TOKEN!), {
    numericGrid: env.ARC_LAYERED_NUMERIC_GRID !== "0",
    undo: env.ARC_LAYERED_UNDO === "1", timeoutMs: Number(env.ARC_LAYERED_PYTHON_TIMEOUT_MS ?? 45000), outputChars: 4096, maxActionsPerCall, workDir: join(root, "work"),
    skipNoops: env.ARC_LAYERED_SKIP_NOOPS === "1",
    expect: env.ARC_LAYERED_EXPECT !== "0", graph: env.ARC_LAYERED_GRAPH === "1",
    miniReview: { maxPerLevel: Number(env.ARC_LAYERED_MINI_REVIEWS_PER_LEVEL ?? 2) } });
  const outputTokens = Number(env.ARC_LAYERED_OUTPUT_TOKENS ?? 12000);
  installLayered(pi, python, { scale: Number(env.ARC_LAYERED_SCALE ?? 8), gridLines: !local, reminder: env.ARC_LAYERED_REMINDER !== "0", root, maxActionsPerCall,
    outputTokens,
    contextCap: Number(env.ARC_LAYERED_CONTEXT_CAP ?? (harnessProfile ? 80000 : qwen27b ? 40960 : 131072)),
    contextTarget: Number(env.ARC_LAYERED_CONTEXT_TARGET ?? (harnessProfile ? 48000 : qwen27b ? 20480 : 57344)),
    diffImage: env.ARC_LAYERED_DIFF_IMAGE === "1" || (!qwen27b && env.ARC_LAYERED_DIFF_IMAGE !== "0"),
    noImage: env.ARC_LAYERED_NO_IMAGE === "1",
    harnessProfile, minimalBasePrompt: env.ARC_LAYERED_MINIMAL_BASE_PROMPT === "1", consult: env.ARC_LAYERED_CONSULT !== "0",
    primeP4: env.ARC_LAYERED_PRIME_P4 === "1",
    recoverableFold: env.ARC_LAYERED_RECOVERABLE_FOLD === "1",
    foldPreAction: env.ARC_LAYERED_FOLD_PRE_ACTION === "1",
    evolution: harnessProfile && env.ARC_LAYERED_EVOLUTION === "1",
    boardInventory: harnessProfile && env.ARC_LAYERED_BOARD_INVENTORY !== "0",
    idleContinuations: Number(env.ARC_LAYERED_IDLE_CONTINUATIONS ?? 3),
    segmentSeconds: Number(env.ARC_LAYERED_SEGMENT_SECONDS ?? 1_000_000), segmentTokens: Number(env.ARC_LAYERED_SEGMENT_TOKENS ?? 100_000_000),
    stuckAfter, foldAfter: Number(env.ARC_LAYERED_FOLD_AFTER ?? 0), foldBand: Number(env.ARC_LAYERED_FOLD_BAND ?? 2048),
    monotonicFold: env.ARC_LAYERED_MONOTONIC_FOLD === "1",
    reasoningProjection: env.ARC_LAYERED_REASONING_PROJECTION === "1",
    compactionMode: env.ARC_LAYERED_COMPACTION_MODE === "semantic" ? "semantic" : "legacy",
    compactMargin: Number(env.ARC_LAYERED_COMPACT_MARGIN ?? (qwen27b ? Math.max(outputTokens + 8192, 16384) : 0)), notebook: env.ARC_LAYERED_NOTEBOOK === "1" && !local,
    gradient: env.ARC_LAYERED_GRADIENT === "1", rollAfter: Number(env.ARC_LAYERED_ROLL_AFTER ?? 0),
    maxObserveCallsPerTurn: Number(env.ARC_LAYERED_MAX_OBSERVE_CALLS ?? 4),
    observeLimitPerCycle: Number(env.ARC_LAYERED_MAX_OBSERVE_CALLS_PER_ACTION ?? (harnessProfile ? 8 : 2)),
    flags: { expect: env.ARC_LAYERED_EXPECT !== "0", graph: env.ARC_LAYERED_GRAPH === "1",
      work: env.ARC_LAYERED_WORK !== "0", model: env.ARC_LAYERED_MODEL !== "0", tags: env.ARC_LAYERED_TAGS === "1",
      claims: env.ARC_LAYERED_CLAIMS !== "0" } });
}
