export type { Json, ComponentKind, ExactRef, LoopEvent, PassFacts, LoopView, ActionGuards, EvolutionControl, Policy, PolicyResult } from "./layered_orchestration_abi.js";
import type { Json, ExactRef, ActionGuards, EvolutionControl, Policy, PolicyResult } from "./layered_orchestration_abi.js";

export const POLICY_FORMAT = "loop-policy-ts-v1";
export const WORKFLOW_FORMAT = "workflow-ts-v1";
export const TOOL_ROLES = ["digest", "checker", "preflight", "sensor", "invariant", "probe", "library"] as const;
export type ToolRole = (typeof TOOL_ROLES)[number];
export function isWorkflowSource(body: string): boolean { return body.trimStart().startsWith(`// ${WORKFLOW_FORMAT}`); }
export function isSensorRole(role: unknown): boolean { return role === "sensor" || role === "digest"; }
export function isInvariantRole(role: unknown): boolean { return role === "invariant" || role === "preflight" || role === "checker"; }
export function isProbeRole(role: unknown): boolean { return !role || role === "probe"; }
export function isAutoRole(role: unknown): boolean { return isSensorRole(role) || isInvariantRole(role); }
export const SOURCE_BYTES = 12 * 1024;
export const STATE_BYTES = 8 * 1024;
const NAME = /^[a-z][a-z0-9_]{0,40}$/;
const NATIVE_NAME = /^[A-Za-z0-9_-]{1,128}$/;
const invalid = (field: string): never => { throw Error(`Invalid orchestration ${field}`); };

// Read descriptors so checking the output does not invoke accessors.
function json(value: unknown, seen = new Set<object>(), depth = 0): Json {
  if (depth > 64) return invalid("JSON depth");
  if (value === null || typeof value === "boolean" || typeof value === "string") return value as Json;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "object" || seen.has(value)) return invalid("JSON value");
  const array = Array.isArray(value);
  const proto = Object.getPrototypeOf(value);
  if (array ? proto !== Array.prototype : proto !== Object.prototype && proto !== null) return invalid("JSON prototype");
  seen.add(value);
  const descriptors = Object.getOwnPropertyDescriptors(value);
  const keys = Reflect.ownKeys(descriptors);
  const result: Json[] | Record<string, Json> = array ? [] : {};
  if (array && keys.length !== value.length + 1) return invalid("JSON array");
  for (const key of keys) {
    if (typeof key !== "string" || ["__proto__", "constructor", "prototype"].includes(key)) return invalid("JSON key");
    if (array && key === "length") continue;
    if (array && key !== String((result as Json[]).length)) return invalid("JSON array index");
    const entry = descriptors[key];
    if (!entry.enumerable || !("value" in entry)) return invalid("JSON property");
    (result as Record<string, Json>)[key] = json(entry.value, seen, depth + 1);
  }
  seen.delete(value);
  return result;
}

function fields(value: Json | undefined, label: string, keys: string[]): Record<string, Json> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return invalid(label);
  const extra = Object.keys(value).filter(key => !keys.includes(key));
  if (extra.length) return invalid(`${label} (unexpected: ${extra.join(", ")}; allowed: ${keys.join(", ")})`);
  return value;
}

function names(value: Json | undefined, label: string, pattern = NAME) {
  if (value === undefined) return;
  if (!Array.isArray(value) || value.length > 128 || value.some(name => typeof name !== "string" || !pattern.test(name)) || new Set(value).size !== value.length) invalid(label);
}

export function validateResult(raw: unknown): PolicyResult {
  const result = fields(json(raw), "result", ["state", "policy"]);
  if (!Object.hasOwn(result, "state")) return invalid("state");
  if (Buffer.byteLength(JSON.stringify(result.state)) > STATE_BYTES) return invalid(`state over ${STATE_BYTES} UTF-8 bytes`);
  const policy = fields(result.policy, "policy", ["use", "flow", "guards", "evolution", "controls"]);
  const use = fields(policy.use, "use", ["prompt", "skill", "memory", "tools", "subagent"]);
  const flow = fields(policy.flow, "flow", ["onSettle", "maxActionsPerPass"]);
  if (!["inherit", "continue", "settle", "stop"].includes(String(flow.onSettle))) return invalid("onSettle");
  const cap = flow.maxActionsPerPass;
  if (cap !== undefined && (typeof cap !== "number" || !Number.isSafeInteger(cap) || cap < 1)) return invalid("maxActionsPerPass");
  for (const key of ["prompt", "skill", "memory"]) names(use[key], key);
  if (use.tools !== undefined) {
    const tools = fields(use.tools, "tools", ["nativeAllow", "componentAllow", "prefer"]);
    names(tools.nativeAllow, "nativeAllow", NATIVE_NAME);
    names(tools.componentAllow, "componentAllow");
    names(tools.prefer, "prefer");
  }
  if (use.subagent !== undefined) names(fields(use.subagent, "subagent", ["offer"]).offer, "offer");
  if (policy.guards !== undefined) {
    const guards = fields(policy.guards, "guards", [
      "resetPolicy", "minUntriedBeforeReset", "minDiscoveryFollowups",
      "blockKnownNoop", "blockKnownFatalEdge", "preflightTools", "hardFatalGuard",
    ]);
    if (guards.resetPolicy !== undefined && !["normal", "confirm_only", "avoid_unless_dead"].includes(String(guards.resetPolicy))) return invalid("guards.resetPolicy");
    for (const [k, hi] of [["minUntriedBeforeReset", 16], ["minDiscoveryFollowups", 5]] as const) {
      const v = guards[k];
      if (v !== undefined && (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0 || v > hi)) return invalid(`guards.${k}`);
    }
    for (const k of ["blockKnownNoop", "blockKnownFatalEdge", "hardFatalGuard"] as const) {
      if (guards[k] !== undefined && typeof guards[k] !== "boolean") return invalid(`guards.${k}`);
    }
    names(guards.preflightTools, "guards.preflightTools");
  }
  if (policy.evolution !== undefined) {
    const evolution = fields(policy.evolution, "evolution", ["mode", "everyNUnits", "onEvents", "maxRounds", "noProgressCooldown"]);
    if (evolution.mode !== undefined && !["in_task", "on_events", "periodic"].includes(String(evolution.mode))) return invalid("evolution.mode");
    for (const key of ["everyNUnits", "maxRounds"] as const) {
      const value = evolution[key];
      if (value !== undefined && (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > 10000)) return invalid(`evolution.${key}`);
    }
    names(evolution.onEvents, "evolution.onEvents", /^(invalid|contradiction|no_progress|duplicate|milestone|stage_shift|budget_low|improved|model_failure)$/);
  }
  if (policy.controls !== undefined) fields(policy.controls, "controls", Object.keys(policy.controls as object));
  return { state: result.state, policy: policy as unknown as Policy };
}

export type HostBounds = {
  nativeAllowed: string[]; nativeRequired: string[]; componentsAllowed: string[];
  maxActionsPerPass: number; maxActionsPerCall: number; remainingPassActions: number;
};
export type EffectiveGuards = {
  resetPolicy: NonNullable<ActionGuards["resetPolicy"]>;
  minUntriedBeforeReset: number;
  minDiscoveryFollowups: number;
  blockKnownNoop: boolean;
  blockKnownFatalEdge: boolean;
  preflightTools: ExactRef[];
  hardFatalGuard: boolean;
};
export type EffectivePolicy = {
  use: { prompt: ExactRef[]; skill: ExactRef[]; memory: ExactRef[];
    tools: { nativeAllow: string[]; componentAllow: ExactRef[]; prefer: ExactRef[] };
    subagent: { offer: ExactRef[] } };
  flow: { onSettle: Policy["flow"]["onSettle"]; maxActionsPerPass: number; maxActionsPerCall: number };
  guards?: EffectiveGuards;
  evolution?: EvolutionControl;
  controls?: Record<string, Json>;
  warnings: string[];
};

export function resolvePolicy(policy: Policy, index: ExactRef[], bounds: HostBounds): EffectivePolicy {
  const { use, flow, guards } = validateResult({ state: null, policy }).policy;
  const warnings: string[] = [];
  if (bounds.nativeRequired.some(name => !bounds.nativeAllowed.includes(name))) return invalid("host required tools");
  for (const cap of [bounds.maxActionsPerPass, bounds.maxActionsPerCall, bounds.remainingPassActions]) {
    if (!Number.isSafeInteger(cap) || cap < 0) return invalid("host action bounds");
  }
  const refs = new Map<string, ExactRef>();
  for (const ref of index) {
    const key = `${ref.kind}/${ref.name}`;
    if (refs.has(key)) return invalid(`ambiguous reference ${key}`);
    refs.set(key, ref);
  }
  const resolve = (kind: ExactRef["kind"], selected: string[] = [], soft = false) => selected.flatMap(name => {
    const ref = refs.get(`${kind}/${name}`);
    if (ref) return [{ ...ref }];
    if (!soft) return invalid(`reference ${kind}/${name}`);
    warnings.push(`Unavailable ${kind}/${name}`);
    return [];
  });
  const componentAllow = resolve("tool", use.tools?.componentAllow ?? bounds.componentsAllowed)
    .filter(ref => bounds.componentsAllowed.includes(ref.name));
  const nativeAllow = bounds.nativeAllowed.filter(name => use.tools?.nativeAllow?.includes(name)
    || use.tools?.nativeAllow === undefined || bounds.nativeRequired.includes(name));
  const maxActionsPerPass = Math.min(bounds.maxActionsPerPass, flow.maxActionsPerPass ?? bounds.maxActionsPerPass);
  const spent = Math.max(0, bounds.maxActionsPerPass - bounds.remainingPassActions);
  const resolvedGuards: EffectiveGuards | undefined = guards ? {
    resetPolicy: guards.resetPolicy ?? "normal",
    minUntriedBeforeReset: guards.minUntriedBeforeReset ?? 0,
    minDiscoveryFollowups: guards.minDiscoveryFollowups ?? 1,
    blockKnownNoop: guards.blockKnownNoop ?? false,
    blockKnownFatalEdge: guards.blockKnownFatalEdge ?? false,
    preflightTools: resolve("tool", guards.preflightTools ?? []).filter(ref => bounds.componentsAllowed.includes(ref.name)),
    hardFatalGuard: guards.hardFatalGuard ?? false,
  } : undefined;
  return {
    use: {
      prompt: resolve("prompt", use.prompt), skill: resolve("skill", use.skill), memory: resolve("memory", use.memory),
      tools: { nativeAllow, componentAllow, prefer: resolve("tool", use.tools?.prefer, true).filter(ref => componentAllow.some(tool => tool.name === ref.name)) },
      subagent: { offer: resolve("subagent", use.subagent?.offer, true) },
    },
    flow: { onSettle: flow.onSettle, maxActionsPerPass, maxActionsPerCall: Math.max(0, Math.min(bounds.maxActionsPerCall, bounds.remainingPassActions, maxActionsPerPass - spent)) },
    ...(resolvedGuards ? { guards: resolvedGuards } : {}),
    ...(policy.evolution ? { evolution: policy.evolution } : {}),
    ...(policy.controls ? { controls: policy.controls } : {}),
    warnings,
  };
}
