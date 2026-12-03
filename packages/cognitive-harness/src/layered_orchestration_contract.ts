export type { Json, ComponentKind, ExactRef, LoopEvent, PassFacts, LoopView, ActionGuards, EvolutionControl, PipelineHooks, StageDirective, Policy, PolicyResult } from "./layered_orchestration_abi.js";
import type { Json, ExactRef, ActionGuards, EvolutionControl, PipelineHooks, StageDirective, Policy, PolicyResult } from "./layered_orchestration_abi.js";

export const POLICY_FORMAT = "loop-policy-ts-v1";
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
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some(key => !keys.includes(key))) return invalid(label);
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
  const policy = fields(result.policy, "policy", ["use", "flow", "guards", "evolution", "controls", "stage", "pipeline"]);
  if (policy.stage !== undefined) {
    const stage = fields(policy.stage, "stage", ["name", "directive"]);
    if (typeof stage.name !== "string" || !stage.name.trim() || stage.name.length > 40 ||
        typeof stage.directive !== "string" || !stage.directive.trim() || stage.directive.length > 300) invalid("stage");
  }
  if (policy.pipeline !== undefined) {
    const pipeline = fields(policy.pipeline, "pipeline", ["precheck", "beforeUnit", "consult"]);
    if (pipeline.precheck !== undefined) {
      const check = fields(pipeline.precheck, "precheck", ["tools", "maxRepairs"]);
      names(check.tools, "precheck.tools");
      if (!Array.isArray(check.tools) || !check.tools.length || check.tools.length > 2 ||
          check.maxRepairs !== undefined && check.maxRepairs !== 0 && check.maxRepairs !== 1) invalid("precheck");
    }
    if (pipeline.beforeUnit !== undefined) {
      if (!Array.isArray(pipeline.beforeUnit) || pipeline.beforeUnit.length > 2) return invalid("beforeUnit");
      const keys = pipeline.beforeUnit.map(value => {
        const item = fields(value, "beforeUnit item", ["kind", "name"]);
        if (item.kind !== "tool" && item.kind !== "skill" || typeof item.name !== "string" || !NAME.test(item.name)) invalid("beforeUnit item");
        return `${item.kind}/${item.name}`;
      });
      if (new Set(keys).size !== keys.length) invalid("duplicate beforeUnit item");
    }
    if (pipeline.consult !== undefined) {
      const item = fields(pipeline.consult, "consult", ["name", "question"]);
      if (typeof item.name !== "string" || !NAME.test(item.name) ||
          item.question !== undefined && (typeof item.question !== "string" || item.question.length > 500)) invalid("consult");
    }
  }
  const use = fields(policy.use, "use", ["prompt", "skill", "memory", "tools", "subagent"]);
  const flow = fields(policy.flow, "flow", ["onSettle", "maxActionsPerPass"]);
  if (flow.onSettle !== "inherit" && flow.onSettle !== "continue" && flow.onSettle !== "settle") return invalid("onSettle");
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
    const evolution = fields(policy.evolution, "evolution", ["everyNUnits", "onEvents", "maxRounds"]);
    for (const key of ["everyNUnits", "maxRounds"] as const) {
      const value = evolution[key];
      if (value !== undefined && (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > 10000)) return invalid(`evolution.${key}`);
    }
    names(evolution.onEvents, "evolution.onEvents", /^(invalid|contradiction|no_progress|stage_shift|budget_low)$/);
  }
  if (policy.controls !== undefined) fields(policy.controls, "controls", Object.keys(policy.controls as object));
  return { state: result.state, policy: policy as unknown as Policy };
}

export type HostBounds = {
  domainHooks?: { stage?: boolean; precheck?: boolean; beforeUnit?: boolean; consult?: boolean };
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
  stage?: StageDirective;
  pipeline?: { precheck?: { tools: ExactRef[]; maxRepairs: 0 | 1 }; beforeUnit?: ExactRef[]; consult?: { ref: ExactRef; question?: string } };
  warnings: string[];
};

export function resolvePolicy(policy: Policy, index: ExactRef[], bounds: HostBounds): EffectivePolicy {
  const { use, flow, guards, stage, pipeline } = validateResult({ state: null, policy }).policy;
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
  const offer = resolve("subagent", use.subagent?.offer, true);
  const skill = resolve("skill", use.skill);
  const selected = (refs: ExactRef[], name: string) => refs.find(ref => ref.name === name) ?? invalid(`unselected pipeline reference ${name}`);
  if (stage && !bounds.domainHooks?.stage) invalid("unsupported stage");
  for (const key of ["precheck", "beforeUnit", "consult"] as const) {
    if (pipeline?.[key] !== undefined && !bounds.domainHooks?.[key]) invalid(`unsupported pipeline.${key}`);
  }
  const effectivePipeline = pipeline && {
    ...(pipeline.precheck && { precheck: { tools: pipeline.precheck.tools.map(name => selected(componentAllow, name)), maxRepairs: pipeline.precheck.maxRepairs ?? 1 } }),
    ...(pipeline.beforeUnit && { beforeUnit: pipeline.beforeUnit.map(item => selected(item.kind === "tool" ? componentAllow : skill, item.name)) }),
    ...(pipeline.consult && { consult: { ref: selected(offer, pipeline.consult.name), question: pipeline.consult.question } }),
  };
  return {
    use: {
      prompt: resolve("prompt", use.prompt), skill, memory: resolve("memory", use.memory),
      tools: { nativeAllow, componentAllow, prefer: resolve("tool", use.tools?.prefer, true).filter(ref => componentAllow.some(tool => tool.name === ref.name)) },
      subagent: { offer },
    },
    flow: { onSettle: flow.onSettle, maxActionsPerPass, maxActionsPerCall: Math.max(0, Math.min(bounds.maxActionsPerCall, bounds.remainingPassActions, maxActionsPerPass - spent)) },
    ...(resolvedGuards ? { guards: resolvedGuards } : {}),
    ...(policy.evolution ? { evolution: policy.evolution } : {}),
    ...(policy.controls ? { controls: policy.controls } : {}),
    ...(stage && { stage }),
    ...(effectivePipeline && { pipeline: effectivePipeline }),
    warnings,
  };
}
