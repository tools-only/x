/** Domain-agnostic outer loop control: LoopSpec parsing/clamping, deterministic pass gating, and PassResult carry-over. */

export type OrchestrationMode = "EXPLORE" | "VERIFY" | "EXPLOIT" | "REFRAME";

export type LoopModeRule = {
  when?: string;
  mode?: OrchestrationMode;
  method?: string;
  max_batch?: number;
  max_actions_per_pass?: number;
  guards?: string[];
  offer_subagent?: string;
  handoff?: string;
};

export type LoopModeSignals = {
  model_verified?: boolean;
  progress_delta?: number;
  repeat_fatal?: number;
  stale_steps?: number;
  goal_falsified?: boolean;
  same_repeats?: number;
  repeat_ratio?: number;
  failures?: number;
  new_states?: number;
  observe_calls?: number;
  deaths?: number;
};

export type ResolvedLoopMode = {
  modeName?: string;
  mode?: OrchestrationMode;
  method?: string;
  max_batch?: number;
  max_actions_per_pass?: number;
  guards: string[];
  offer_subagent?: string;
  handoff?: string;
  state_tool?: string;
  completion_check?: string;
  preflight: string[];
};

export type LoopSpec = {
  phases?: OrchestrationMode[];
  goal?: string;
  completion_check?: string;
  state_tool?: string;
  anti_repeat_noop?: boolean;
  method?: string;
  max_iterations?: number;
  max_actions_per_pass?: number;
  no_progress_after?: number;
  max_batch?: number;
  mode?: OrchestrationMode;
  handoff?: string;
  batch_hint?: string;
  reframe_after_failures?: number;
  reframe_after_deaths?: number;
  note?: string;
  bind?: { state_tool?: string; completion_check?: string; preflight?: string[] };
  modes?: Record<string, LoopModeRule>;
};

export type PassResult = {
  pass: number;
  max_iterations: number;
  executed: number;
  new_states: number;
  failures: number;
  surprises: number;
  completed: boolean;
  completion_done?: boolean;
  completion_progress?: number;
  completion_progress_delta?: number | null;
  goal_falsified?: boolean;
  same_repeats?: number;
  observe_limits?: number;
  untried_here?: number;
  frontier_states?: number;
  no_progress: boolean;
  facts: string[];
};

export type CompiledLoopGraph = { phases: OrchestrationMode[]; phase: OrchestrationMode; goal?: string; method?: string; completion_check?: string;
  state_tool?: string; anti_repeat_noop?: boolean };

export function compileLoopGraph(spec: LoopSpec, previous?: CompiledLoopGraph): CompiledLoopGraph {
  const phases: OrchestrationMode[] = spec.phases?.length ? spec.phases : spec.mode === "REFRAME" ? ["REFRAME"] : spec.mode === "VERIFY" ? ["VERIFY"] : ["EXPLORE", "EXPLOIT", "REFRAME"];
  const phase = previous && phases.includes(previous.phase) ? previous.phase
    : spec.mode && phases.includes(spec.mode) ? spec.mode : phases[0];
  return { phases, phase, goal: spec.goal, method: spec.method, completion_check: spec.completion_check,
    state_tool: spec.state_tool, anti_repeat_noop: spec.anti_repeat_noop };
}

export function advanceLoopGraph(graph: CompiledLoopGraph, result: PassResult, verifyFailed: boolean): CompiledLoopGraph {
  const phase = verifyFailed || result.failures > 0 || result.no_progress ? "REFRAME"
    : result.completed ? "EXPLOIT"
    : result.new_states > 0 && graph.phase === "EXPLORE" ? (graph.phases.includes("VERIFY") ? "VERIFY" : "EXPLOIT")
    : result.new_states > 0 && graph.phase === "VERIFY" ? "EXPLOIT" : graph.phase;
  return { ...graph, phase: graph.phases.includes(phase) ? phase : graph.phase };
}

export const LOOP_LIMITS = {
  max_iterations: { min: 1, max: 10, default: 3 },
  max_actions_per_pass: { min: 2, max: 24, default: 12 },
  no_progress_after: { min: 1, max: 12, default: 4 },
  max_batch: { min: 1, max: 16, default: 16 },
} as const;

function clampInt(value: unknown, min: number, max: number): number | undefined {
  if (typeof value !== "number" && typeof value !== "string") return undefined;
  if (typeof value === "string" && !value.trim()) return undefined;
  const n = Number(value);
  if (!Number.isFinite(n)) return undefined;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

const RESET_DIRECTIVE = /\b(?:reset|reset_policy|min_untried_before_reset|discovery_followup_min)\b/i;

function text(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, max) : undefined;
}

function displayedText(value: unknown, max: number): string | undefined {
  return typeof value === "string" && !RESET_DIRECTIVE.test(value) ? text(value, max) : undefined;
}

export function parseLoopSpec(body: string): LoopSpec {
  const trimmed = body.trim();
  if (!trimmed) return {};
  const parsed: LoopSpec = {};
  const read = (obj: Record<string, unknown>) => {
    if (Array.isArray(obj.phases)) {
      const phases = obj.phases.map(value => String(value).toUpperCase()).filter(value => value === "EXPLORE" || value === "VERIFY" || value === "EXPLOIT" || value === "REFRAME") as OrchestrationMode[];
      if (phases.length) parsed.phases = phases;
    }
    const goal = displayedText(obj.goal, 280);
    if (goal) parsed.goal = goal;
    const completion = text(obj.completion_check, 120);
    if (completion) parsed.completion_check = completion;
    const stateTool = text(obj.state_tool, 120);
    if (stateTool) parsed.state_tool = stateTool;
    if (typeof obj.anti_repeat_noop === "boolean") parsed.anti_repeat_noop = obj.anti_repeat_noop;
    const method = text(obj.method, 120);
    if (method) parsed.method = method;
    const maxIter = clampInt(obj.max_iterations, LOOP_LIMITS.max_iterations.min, LOOP_LIMITS.max_iterations.max);
    if (maxIter !== undefined) parsed.max_iterations = maxIter;
    const maxActions = clampInt(obj.max_actions_per_pass, LOOP_LIMITS.max_actions_per_pass.min, LOOP_LIMITS.max_actions_per_pass.max);
    if (maxActions !== undefined) parsed.max_actions_per_pass = maxActions;
    const noProgress = clampInt(obj.no_progress_after, LOOP_LIMITS.no_progress_after.min, LOOP_LIMITS.no_progress_after.max);
    if (noProgress !== undefined) parsed.no_progress_after = noProgress;
    const maxBatch = clampInt(obj.max_batch, LOOP_LIMITS.max_batch.min, LOOP_LIMITS.max_batch.max);
    if (maxBatch !== undefined) parsed.max_batch = maxBatch;
    const mode = String(obj.mode ?? "").toUpperCase();
    if (mode === "EXPLORE" || mode === "VERIFY" || mode === "EXPLOIT" || mode === "REFRAME") parsed.mode = mode as OrchestrationMode;
    const handoff = displayedText(obj.handoff, 140);
    if (handoff) parsed.handoff = handoff;
    const batchHint = displayedText(obj.batch_hint, 80);
    if (batchHint) parsed.batch_hint = batchHint;
    const reframe = clampInt(obj.reframe_after_failures ?? obj.reframe_after_deaths, 1, 20);
    if (reframe !== undefined) {
      parsed.reframe_after_failures = reframe;
      parsed.reframe_after_deaths = reframe;
    }
    if (typeof obj.bind === "object" && obj.bind !== null && !Array.isArray(obj.bind)) {
      const rawBind = obj.bind as Record<string, unknown>;
      const bindState = text(rawBind.state_tool, 120);
      const bindCompletion = text(rawBind.completion_check, 120);
      const bindPreflight = Array.isArray(rawBind.preflight)
        ? rawBind.preflight.map(v => text(v, 120)).filter((v): v is string => Boolean(v)).slice(0, 6)
        : undefined;
      if (bindState || bindCompletion || bindPreflight?.length) {
        parsed.bind = {
          ...(bindState ? { state_tool: bindState } : {}),
          ...(bindCompletion ? { completion_check: bindCompletion } : {}),
          ...(bindPreflight?.length ? { preflight: bindPreflight } : {}),
        };
        if (!parsed.state_tool && bindState) parsed.state_tool = bindState;
        if (!parsed.completion_check && bindCompletion) parsed.completion_check = bindCompletion;
      }
    }
    if (typeof obj.modes === "object" && obj.modes !== null && !Array.isArray(obj.modes)) {
      const modes: Record<string, LoopModeRule> = {};
      const validGuards = new Set(["block_known_noop", "block_known_fatal_edge", "hard_fatal_guard"]);
      for (const [key, rawRule] of Object.entries(obj.modes as Record<string, unknown>).slice(0, 8)) {
        const modeName = text(key, 48);
        if (!modeName || typeof rawRule !== "object" || rawRule === null || Array.isArray(rawRule)) continue;
        const r = rawRule as Record<string, unknown>;
        const when = text(r.when, 160);
        const modeVal = String(r.mode ?? "").toUpperCase();
        const resolvedMode = modeVal === "EXPLORE" || modeVal === "VERIFY" || modeVal === "EXPLOIT" || modeVal === "REFRAME"
          ? modeVal as OrchestrationMode : undefined;
        const methodVal = text(r.method, 120);
        const ruleMaxBatch = clampInt(r.max_batch, LOOP_LIMITS.max_batch.min, LOOP_LIMITS.max_batch.max);
        const ruleMaxActions = clampInt(r.max_actions_per_pass, LOOP_LIMITS.max_actions_per_pass.min, LOOP_LIMITS.max_actions_per_pass.max);
        const guards = Array.isArray(r.guards)
          ? r.guards.map(g => String(g).trim()).filter(g => validGuards.has(g))
          : undefined;
        const offerSub = text(r.offer_subagent, 120);
        const ruleHandoff = displayedText(r.handoff, 140);
        modes[modeName] = {
          ...(when ? { when } : {}),
          ...(resolvedMode ? { mode: resolvedMode } : {}),
          ...(methodVal ? { method: methodVal } : {}),
          ...(ruleMaxBatch !== undefined ? { max_batch: ruleMaxBatch } : {}),
          ...(ruleMaxActions !== undefined ? { max_actions_per_pass: ruleMaxActions } : {}),
          ...(guards?.length ? { guards } : {}),
          ...(offerSub ? { offer_subagent: offerSub } : {}),
          ...(ruleHandoff ? { handoff: ruleHandoff } : {}),
        };
      }
      if (Object.keys(modes).length) parsed.modes = modes;
    }
  };
  if (trimmed.startsWith("{")) {
    try {
      read(JSON.parse(trimmed) as Record<string, unknown>);
      return parsed;
    } catch {
      return {};
    }
  }
  const modeMatch = /^\s*mode\s*[:=]\s*(EXPLORE|VERIFY|EXPLOIT|REFRAME)\b/mi.exec(trimmed);
  const phasesMatch = /^\s*phases?\s*[:=]\s*(.+)$/mi.exec(trimmed);
  if (phasesMatch) {
    const phases = phasesMatch[1].toUpperCase().split(/\s*(?:->|,|>)\s*/).filter(value => value === "EXPLORE" || value === "VERIFY" || value === "EXPLOIT" || value === "REFRAME") as OrchestrationMode[];
    if (phases.length) parsed.phases = phases;
  }
  if (modeMatch) parsed.mode = modeMatch[1].toUpperCase() as OrchestrationMode;
  const handoffMatch = /^\s*handoff\s*[:=]\s*(.+)$/mi.exec(trimmed);
  const handoff = displayedText(handoffMatch?.[1], 140);
  if (handoff) parsed.handoff = handoff;
  const batchMatch = /^\s*batch_hint\s*[:=]\s*(.+)$/mi.exec(trimmed);
  const batch = displayedText(batchMatch?.[1], 80);
  if (batch) parsed.batch_hint = batch;
  const reframeMatch = /^\s*reframe_after_(?:failures|deaths)\s*[:=]\s*(\d+)\b/mi.exec(trimmed);
  if (reframeMatch) {
    const value = clampInt(reframeMatch[1], 1, 20);
    if (value !== undefined) parsed.reframe_after_failures = parsed.reframe_after_deaths = value;
  }
  const goalMatch = /^\s*goal\s*[:=]\s*(.+)$/mi.exec(trimmed);
  const goal = displayedText(goalMatch?.[1], 280);
  if (goal) parsed.goal = goal;
  const completionMatch = /^\s*completion_check\s*[:=]\s*(.+)$/mi.exec(trimmed);
  if (completionMatch) parsed.completion_check = completionMatch[1].trim().slice(0, 120);
  const stateToolMatch = /^\s*state_tool\s*[:=]\s*([a-z][a-z0-9_]*)\s*$/mi.exec(trimmed);
  if (stateToolMatch) parsed.state_tool = stateToolMatch[1];
  const noopMatch = /^\s*anti_repeat_noop\s*[:=]\s*(true|false)\s*$/mi.exec(trimmed);
  if (noopMatch) parsed.anti_repeat_noop = noopMatch[1].toLowerCase() === "true";
  const methodMatch = /^\s*method\s*[:=]\s*(.+)$/mi.exec(trimmed);
  if (methodMatch) parsed.method = methodMatch[1].trim().slice(0, 120);
  const maxIterText = /^\s*max_iterations\s*[:=]\s*(\d+)\b/mi.exec(trimmed);
  if (maxIterText) {
    const value = clampInt(maxIterText[1], LOOP_LIMITS.max_iterations.min, LOOP_LIMITS.max_iterations.max);
    if (value !== undefined) parsed.max_iterations = value;
  }
  const maxActionsText = /^\s*max_actions_per_pass\s*[:=]\s*(\d+)\b/mi.exec(trimmed);
  if (maxActionsText) {
    const value = clampInt(maxActionsText[1], LOOP_LIMITS.max_actions_per_pass.min, LOOP_LIMITS.max_actions_per_pass.max);
    if (value !== undefined) parsed.max_actions_per_pass = value;
  }
  const noProgressText = /^\s*no_progress_after\s*[:=]\s*(\d+)\b/mi.exec(trimmed);
  if (noProgressText) {
    const value = clampInt(noProgressText[1], LOOP_LIMITS.no_progress_after.min, LOOP_LIMITS.no_progress_after.max);
    if (value !== undefined) parsed.no_progress_after = value;
  }
  const maxBatchText = /^\s*max_batch\s*[:=]\s*(\d+)\b/mi.exec(trimmed);
  if (maxBatchText) {
    const value = clampInt(maxBatchText[1], LOOP_LIMITS.max_batch.min, LOOP_LIMITS.max_batch.max);
    if (value !== undefined) parsed.max_batch = value;
  }
  if (!parsed.mode && !parsed.handoff && !parsed.batch_hint && !parsed.reframe_after_failures && !parsed.goal
      && !parsed.completion_check && !parsed.method && !parsed.max_iterations && !parsed.max_actions_per_pass
      && !parsed.no_progress_after && !parsed.max_batch && !parsed.state_tool
      && !parsed.bind && !parsed.modes
      && parsed.anti_repeat_noop === undefined) {
    const note = trimmed.split("\n")
      .filter(line => !RESET_DIRECTIVE.test(line))
      .join(" ").replace(/\s+/g, " ").trim();
    if (note) parsed.note = note.slice(0, 140);
  }
  return parsed;
}

function evalClause(clause: string, signals: LoopModeSignals): boolean {
  const parts = clause.split("&&").map(s => s.trim()).filter(Boolean);
  if (!parts.length) return false;
  const valOf = (name: string): number | boolean | undefined => (signals as Record<string, number | boolean | undefined>)[name];
  return parts.every(expr => {
    if (expr.startsWith("!")) {
      const v = valOf(expr.slice(1).trim());
      return !v;
    }
    const cmp = /^([a-z][a-z0-9_]*)\s*(>=|<=|==|!=|>|<)\s*(-?\d+(?:\.\d+)?|true|false)$/i.exec(expr);
    if (cmp) {
      const left = valOf(cmp[1]);
      if (left === undefined) return false;
      const rawRight = cmp[3].toLowerCase();
      if (rawRight === "true" || rawRight === "false") return Boolean(left) === (rawRight === "true");
      const numLeft = typeof left === "boolean" ? (left ? 1 : 0) : Number(left);
      const numRight = Number(rawRight);
      if (cmp[2] === ">=") return numLeft >= numRight;
      if (cmp[2] === "<=") return numLeft <= numRight;
      if (cmp[2] === "==") return numLeft === numRight;
      if (cmp[2] === "!=") return numLeft !== numRight;
      if (cmp[2] === ">") return numLeft > numRight;
      return numLeft < numRight;
    }
    const ident = /^[a-z][a-z0-9_]*$/i.exec(expr)?.[0];
    if (!ident) return false;
    const v = valOf(ident);
    return typeof v === "boolean" ? v : Number(v ?? 0) > 0;
  });
}

function matchesWhen(when: string, signals: LoopModeSignals): boolean {
  return when.split("||").map(s => s.trim()).filter(Boolean).some(clause => evalClause(clause, signals));
}

function inferOrchestrationMode(modeName: string, rule?: LoopModeRule, fallback?: OrchestrationMode): OrchestrationMode | undefined {
  if (rule?.mode) return rule.mode;
  const low = modeName.toLowerCase();
  if (/diagnose|reframe|repair|recover/.test(low)) return "REFRAME";
  if (/exploit|plan|solve/.test(low)) return "EXPLOIT";
  if (/verify|check/.test(low)) return "VERIFY";
  if (/explore|probe/.test(low)) return "EXPLORE";
  return fallback;
}

/** Evaluates declarative LoopSpec v2 `modes` & `bind` safely without eval, letting conditional modes override the default mode. */
export function evaluateLoopModes(spec: LoopSpec | undefined, signals: LoopModeSignals): ResolvedLoopMode {
  const preflight = spec?.bind?.preflight ?? [];
  const state_tool = spec?.state_tool ?? spec?.bind?.state_tool;
  const completion_check = spec?.completion_check ?? spec?.bind?.completion_check;
  const entries = Object.entries(spec?.modes ?? {});
  const conditionalMatch = entries.find(([, rule]) => Boolean(rule.when) && matchesWhen(rule.when!, signals));
  const defaultEntry = entries.find(([, rule]) => !rule.when || rule.when === "default");
  const chosen = conditionalMatch ?? defaultEntry;
  const [modeName, rule] = chosen ?? [undefined, undefined];
  return {
    modeName,
    mode: modeName ? inferOrchestrationMode(modeName, rule, spec?.mode) : spec?.mode,
    method: rule?.method ?? spec?.method,
    max_batch: rule?.max_batch ?? spec?.max_batch,
    max_actions_per_pass: rule?.max_actions_per_pass ?? spec?.max_actions_per_pass,
    guards: rule?.guards ?? [],
    offer_subagent: rule?.offer_subagent,
    handoff: rule?.handoff ?? spec?.handoff,
    state_tool,
    completion_check,
    preflight,
  };
}

export function effectiveLoopSpec(spec: LoopSpec | undefined): LoopSpec {
  return {
    max_iterations: spec?.max_iterations ?? LOOP_LIMITS.max_iterations.default,
    max_actions_per_pass: spec?.max_actions_per_pass ?? LOOP_LIMITS.max_actions_per_pass.default,
    no_progress_after: spec?.no_progress_after ?? LOOP_LIMITS.no_progress_after.default,
    anti_repeat_noop: spec?.anti_repeat_noop ?? true,
    ...(spec ?? {}),
  };
}

export type LoopCheck = {
  pass: number;
  max_iterations: number;
  budget_exhausted: boolean;
  time_exhausted: boolean;
  no_progress_streak: number;
  no_progress_after: number;
  completed: boolean;
};

export type LoopDecision =
  | { kind: "continue" }
  | { kind: "brake"; reason: "max_iterations" | "budget" | "time" | "no_progress" }
  | { kind: "completed" };

export function evaluateLoopChecks(check: LoopCheck): LoopDecision {
  if (check.completed) return { kind: "completed" };
  if (check.budget_exhausted || check.time_exhausted) return { kind: "brake", reason: check.time_exhausted ? "time" : "budget" };
  if (check.pass >= check.max_iterations) return { kind: "brake", reason: "max_iterations" };
  if (check.no_progress_streak >= check.no_progress_after) return { kind: "brake", reason: "no_progress" };
  return { kind: "continue" };
}

export function formatPassResult(result: PassResult): string {
  const parts = [
    `LOOP PASS ${result.pass}/${result.max_iterations}`,
    `delta: executed=${result.executed} new_states=${result.new_states} failures=${result.failures} surprises=${result.surprises}`,
    `check: ${result.completed ? "completed" : result.no_progress ? "no_progress" : "continuing"}`,
  ];
  if (result.completion_done !== undefined || result.completion_progress !== undefined) {
    parts.push(`completion: ${result.completion_done ? "done" : "pending"}${result.completion_progress !== undefined ? ` progress=${result.completion_progress}` : ""}`);
  }
  if (result.facts.length) parts.push(`facts: ${result.facts.join("; ")}`);
  return parts.join(" | ").slice(0, 400);
}
