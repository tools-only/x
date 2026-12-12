import { compilePolicy, artifactHash, type CompiledPolicy, sourceHash } from "./layered_orchestration_compiler.ts";
import { evaluatePolicy } from "./layered_orchestration_evaluator.ts";
import { POLICY_FORMAT, resolvePolicy, validateResult, type ExactRef, type Json, type EffectivePolicy, type LoopEvent, type LoopView, type HostBounds } from "./layered_orchestration_contract.ts";
export type PolicyRecord = { revision: number; eventId: number; level: number; source: ExactRef; compiled: CompiledPolicy; state: Json; effective: EffectivePolicy; dependencies: ExactRef[]; failures: number; disabled: boolean };
export type PolicyPersistence = { load(): PolicyRecord | null; commit(expectedRevision: number, next: PolicyRecord): void };
export type Boundary = { safe: boolean; stopped: boolean; level: number };
export type CoordinatorPorts = { persistence: PolicyPersistence; eligible(): ExactRef[]; sourceValid?(source: ExactRef, level: number): boolean; bounds(): HostBounds; emit(kind: string, data: Record<string, Json>): void };
export type PreparedPolicy = { compiled: CompiledPolicy; dependencies: ExactRef[]; sourceDigest: string; initialGuards?: EffectivePolicy["guards"] };
const key = (ref: ExactRef) => `${ref.kind}/${ref.name}`;
const same = (a: ExactRef, b: ExactRef) => key(a) === key(b) && a.version === b.version && a.hash === b.hash;
function dependencies(effective: EffectivePolicy): ExactRef[] {
  return [...new Map([
    ...effective.use.prompt, ...effective.use.skill, ...effective.use.memory,
    ...effective.use.tools.componentAllow, ...effective.use.tools.prefer, ...effective.use.subagent.offer,
    ...(effective.guards?.preflightTools ?? []),
  ].map(ref => [key(ref), ref])).values()];
}
function validateRecord(record: PolicyRecord) {
  const integer = (value: number, floor = 0) => Number.isSafeInteger(value) && value >= floor;
  const ref = (value: ExactRef) => value && ["memory", "skill", "prompt", "tool", "subagent", "orchestration"].includes(value.kind)
    && /^[a-z][a-z0-9_]{0,40}$/.test(value.name) && integer(value.version, 1) && /^[a-f0-9]{64}$/.test(value.hash);
  if (!integer(record.revision, 1) || !integer(record.eventId) || !integer(record.level)
    || !integer(record.failures) || typeof record.disabled !== "boolean" || !ref(record.source)
    || record.source.kind !== "orchestration" || record.compiled.abi !== POLICY_FORMAT
    || artifactHash(record.compiled) !== record.compiled.artifactHash
    || !Array.isArray(record.dependencies) || !record.dependencies.every(ref)
    || new Set(record.dependencies.map(key)).size !== record.dependencies.length) throw Error("invalid orchestration persisted record");
  const effective = record.effective, use = effective.use;
  const selections: [ExactRef[], ExactRef["kind"]][] = [[use.prompt, "prompt"], [use.skill, "skill"], [use.memory, "memory"],
    [use.tools.componentAllow, "tool"], [use.tools.prefer, "tool"], [use.subagent.offer, "subagent"],
    ...(effective.guards ? [[effective.guards.preflightTools, "tool"] as [ExactRef[], ExactRef["kind"]]] : [])];
  for (const [items, kind] of selections) {
    if (!Array.isArray(items) || items.some(item => !ref(item) || item.kind !== kind
      || !record.dependencies.some(pinned => same(pinned, item)))) throw Error("invalid persisted dependency");
  }
  if (![effective.flow.maxActionsPerPass, effective.flow.maxActionsPerCall].every(value => integer(value))
    || effective.flow.maxActionsPerCall > effective.flow.maxActionsPerPass
    || !Array.isArray(effective.warnings) || effective.warnings.some(value => typeof value !== "string")) throw Error("invalid persisted effective policy");
  validateResult({ state: record.state, policy: {
    use: { prompt: use.prompt.map(item => item.name), skill: use.skill.map(item => item.name), memory: use.memory.map(item => item.name),
      tools: { nativeAllow: use.tools.nativeAllow, componentAllow: use.tools.componentAllow.map(item => item.name), prefer: use.tools.prefer.map(item => item.name) },
      subagent: { offer: use.subagent.offer.map(item => item.name) } },
    flow: { onSettle: effective.flow.onSettle },
    ...(effective.guards ? { guards: {
      resetPolicy: effective.guards.resetPolicy,
      minUntriedBeforeReset: effective.guards.minUntriedBeforeReset,
      minDiscoveryFollowups: effective.guards.minDiscoveryFollowups,
      blockKnownNoop: effective.guards.blockKnownNoop,
      blockKnownFatalEdge: effective.guards.blockKnownFatalEdge,
      preflightTools: effective.guards.preflightTools.map(item => item.name),
      hardFatalGuard: effective.guards.hardFatalGuard,
    } } : {}),
    ...(effective.evolution ? { evolution: effective.evolution } : {}),
    ...(effective.controls ? { controls: effective.controls } : {}),
  } });
}
export function createPolicyCoordinator(ports: CoordinatorPorts) {
  let saved: PolicyRecord | null = null, active: PolicyRecord | null = null;
  let pending: { source: ExactRef; prepared: PreparedPolicy } | null = null;
  let blocked = false, epoch = 0, queue = Promise.resolve();
  try {
    saved = ports.persistence.load();
    if (saved) {
      validateRecord(saved);
      if (ports.sourceValid && !ports.sourceValid(saved.source, saved.level)) throw Error("orchestration source revoked or out of scope");
      if (!saved.disabled) eligible(saved.dependencies);
      active = saved.disabled ? null : saved;
    }
  } catch (error) { blocked = true; ports.emit("orchestration_recovery_error", { error: String(error) }); }
  const commit = (next: PolicyRecord) => {
    try { ports.persistence.commit(saved?.revision ?? 0, next); }
    catch (error) { active = null; blocked = true; pending = null; throw error; }
    saved = structuredClone(next);
  };
  function eligible(pinned: ExactRef[]) {
    const index = ports.eligible();
    for (const ref of pinned) if (!index.some(item => same(item, ref))) throw Error(`orchestration dependency revoked: ${key(ref)}`);
    return index.map(ref => pinned.find(item => key(item) === key(ref)) ?? ref);
  }
  async function prepare(body: string, view: LoopView, signal?: AbortSignal): Promise<PreparedPolicy> {
    const compiled = await compilePolicy(body, signal);
    const evaluation = await evaluatePolicy({ compiled, event: { id: 0, kind: "activated" }, state: null, initialize: true, view }, signal);
    const effective = resolvePolicy(evaluation.result.policy, ports.eligible(), ports.bounds());
    return { compiled, dependencies: dependencies(effective), sourceDigest: sourceHash(`${POLICY_FORMAT}\0${body}`), ...(effective.guards ? { initialGuards: effective.guards } : {}) };
  }
  function stage(source: ExactRef, prepared: PreparedPolicy) {
    if (source.kind !== "orchestration" || source.hash !== prepared.sourceDigest || artifactHash(prepared.compiled) !== prepared.compiled.artifactHash) throw Error("orchestration source/artifact mismatch");
    pending = structuredClone({ source, prepared }); epoch++;
  }
  async function consumeOne(event: LoopEvent, view: LoopView, boundary: Boundary, signal?: AbortSignal) {
    if (blocked || !boundary.safe || boundary.stopped || event.id <= (saved?.eventId ?? -1)) return;
    const candidate = pending;
    const previous = saved;
    if (!candidate && (!previous || previous.disabled)) return;
    const token = epoch;
    const compiled = candidate?.prepared.compiled ?? previous!.compiled;
    const source = candidate?.source ?? previous!.source;
    const pinned = candidate?.prepared.dependencies ?? previous!.dependencies;
    const checkSource = () => {
      if (ports.sourceValid && !ports.sourceValid(source, boundary.level)) throw Error("orchestration source revoked or out of scope");
    };
    try {
      checkSource();
      eligible(pinned);
      const initialize = !!candidate || previous!.level !== boundary.level;
      const evaluation = await evaluatePolicy({ compiled, event, state: initialize ? null : previous!.state, initialize, view }, signal);
      if (token !== epoch || signal?.aborted) return;
      checkSource();
      const index = eligible(pinned); // resolve new references from the current post-await index
      const effective = resolvePolicy(evaluation.result.policy, index, ports.bounds());
      const next: PolicyRecord = { revision: (saved?.revision ?? 0) + 1, eventId: event.id, level: boundary.level,
        source, compiled, state: evaluation.result.state, effective, dependencies: [...new Map([...pinned, ...dependencies(effective)].map(ref => [key(ref), ref])).values()], failures: 0, disabled: false };
      commit(next); active = saved; pending = null;
      ports.emit("orchestration_applied", { revision: next.revision, eventId: event.id, elapsedMs: evaluation.elapsedMs });
    } catch (error) {
      active = null;
      if (!blocked && previous) {
        const failures = previous.failures + 1;
        commit({ ...previous, revision: previous.revision + 1, eventId: event.id, failures, disabled: failures >= 3 });
      }
      if (candidate) pending = null;
      ports.emit("orchestration_error", { eventId: event.id, error: String(error) });
      throw error;
    }
  }
  function deactivate() {
    active = null; pending = null; epoch++;
    if (!blocked && saved && !saved.disabled) commit({ ...saved, revision: saved.revision + 1, disabled: true });
  }
  return {
    prepare, stage,
    consume(event: LoopEvent, view: LoopView, boundary: Boundary, signal?: AbortSignal) {
      const run = queue.then(() => consumeOne(event, view, boundary, signal));
      queue = run.catch(() => {}); return run;
    },
    current: () => active ? structuredClone(active) : null,
    eventCursor: () => saved?.eventId ?? 0,
    invalidate(ref: ExactRef) {
      if (saved && !saved.disabled && (same(saved.source, ref) || saved.dependencies.some(item => same(item, ref)))) {
        deactivate();
        ports.emit("orchestration_invalidated", { ref: key(ref) });
      } else if (pending && (same(pending.source, ref) || pending.prepared.dependencies.some(item => same(item, ref)))) {
        pending = null; epoch++;
      }
    },
    disable(reason: string) { deactivate(); ports.emit("orchestration_disabled", { reason }); },
  };
}
