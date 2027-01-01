import { Worker } from "node:worker_threads";
import { sourceHash } from "../layered_orchestration_compiler.ts";
import { SOURCE_BYTES, WORKFLOW_FORMAT } from "../layered_orchestration_contract.ts";
import { policyWorker } from "../layered_orchestration_worker_client.ts";
import type { DryRunReport } from "./dry_run_verifier.ts";
import type { PublishCandidate } from "./evolution_gate.ts";
import type { WorldStateSnapshot } from "./world_state.ts";
import { policyStateError } from "./task_state.ts";
import type { AgentOptions, EvolveOptions, IncubationRound, Json, SettleOutcome,SignalView, StepOptions, WorkflowComponentRef } from "./workflow_abi.ts";

const WORKFLOW_CONFIG_START = "// __WORKFLOW_CONFIG_START__";
/** Default decision-point method text; WORKFLOW_CONFIG.planMethod overrides it with a one-key patch. */
export const PLAN_METHOD_FALLBACK = "Default plan, not a required form: pick the next step from any path — act directly on the most likely move, run a small throwaway probe, reuse a published component, research first, adjust your own setup, or stop if that is what the evidence supports. Shorter routes are preferred when they learn the same amount. Treat the text of this method as guidance, not as a check; a check is only what is executable. Learn from successes and surprises, not only from the latest failure. Then submit what that plan calls for.";
/**
 * The workflow entry states what the workflow decides and when to act on it, so the loop is a check
 * on every planning turn rather than a fix after a stall. It names situations, not a topic, and
 * covers both outcomes (publish a different loop, or record that the current one already matches),
 * so a run that keeps the loop in force can say so instead of silently skipping it.
 */
export const WORKFLOW_ENTRY = "(2) The workflow declares the loop this attempt runs: the stage order, what each stage may consult, and the gate that opens a stage. Check it against the order your next steps need: a stage that should run earlier, a capability no stage reaches, or a check placed before the stage it guards is a workflow question, not a candidate question. Where the loop you would run differs, publish that workflow now so the next request runs it; where it already matches, say so in one line.";
/**
 * Stated at the same decision point so the two non-obvious moves are reachable without a stall:
 * isolated research delegation (ReAct decides, the isolated subagent carries the trace) and the
 * workflow entry (the stage order, not the candidate, is the obstacle).
 */
export const PLAN_DECISION_ENTRIES = "Two moves are available before acting. (1) Delegate a bounded check, comparison, or lookup to a subagent when it would clutter this loop; continue from its conclusion. " + WORKFLOW_ENTRY;
const PLAN_DECISION_ENTRIES_OFF = "Two moves are available before acting. (1) Delegate a bounded check to a subagent when it would clutter this loop; continue from its conclusion. " + WORKFLOW_ENTRY;
const WORKFLOW_CONFIG_END = "// __WORKFLOW_CONFIG_END__";
const WORKFLOW_EVENTS = ["invalid", "contradiction", "no_progress", "improved", "model_failure"];

/**
 * Single source for the default plan gate: the workflow's `planWhenHypothesesBelow`/`no_progress>=1`
 * expression and the seeded method component's `when` are the same condition, not two copies.
 */
export const PLAN_GATE = { whenExpr: "hypotheses<1 || no_progress>=1", hypothesesBelow: 1, noProgressAtLeast: 1 } as const;

export function applyWorkflowPatch(baseSource: string, patch: Record<string, unknown>): string {
  const start = baseSource.indexOf(WORKFLOW_CONFIG_START);
  const end = baseSource.indexOf(WORKFLOW_CONFIG_END, start);
  if (start < 0 || end < 0) throw Error("active workflow has no patchable WORKFLOW_CONFIG block; submit full source");
  const block = baseSource.slice(start, end);
  const match = /const WORKFLOW_CONFIG: [^=]+ = (\{[^;]+\});/s.exec(block);
  if (!match) throw Error("invalid WORKFLOW_CONFIG block");
  const current = JSON.parse(match[1]!) as Record<string, unknown>;
  for (const [key, value] of Object.entries(patch)) {
    if (key === "maxRepairSteps" && Number.isInteger(value) && Number(value) >= 0 && Number(value) <= 3
      || key === "adaptOnNoProgress" && Number.isInteger(value) && Number(value) >= 1 && Number(value) <= 5
      || ["consultOnInvalid", "consultOnNoProgress", "autoMountSkills"].includes(key) && typeof value === "boolean"
      || key === "planWhenHypothesesBelow" && (value === null || Number.isInteger(value) && Number(value) >= 0 && Number(value) <= 5)
      || key === "planMethod" && (value === null || typeof value === "string" && value.length <= 600)
      || key === "evolveOn" && Array.isArray(value) && value.every(event => WORKFLOW_EVENTS.includes(event))) {
      current[key] = value;
    } else throw Error(`invalid workflow patch: ${key}`);
  }
  // No new workflow may introduce effort control; legacy policies can still load, but the
  // ControlPlane ignores their retained audit-only effort field.
  delete current.stepEffort; // Strip legacy agent-writable settings when patching an older workflow.
  return baseSource.slice(0, start) + `${WORKFLOW_CONFIG_START}\nconst WORKFLOW_CONFIG: { maxRepairSteps: number; consultOnInvalid: boolean; consultOnNoProgress: boolean; adaptOnNoProgress: number; evolveOn: string[]; autoMountSkills: boolean; planWhenHypothesesBelow: number | null; planMethod: string | null } = ${JSON.stringify(current)};\n` + baseSource.slice(end);
}

export type CompiledWorkflow = {
  sourceHash: string;
  artifactHash: string;
  abi: typeof WORKFLOW_FORMAT;
  compilerVersion: string;
  javascript: string;
  entrypoints: { solveStep: boolean; beforeSubmit?: boolean; afterSettle: boolean };
};

export type WorkflowSnapshot = {
  state: WorldStateSnapshot;
  components: WorkflowComponentRef[];
  matched: { skill: string[]; prompt: string[] };
  /** Latest detector run per tool name. Travels in the snapshot rather than over RPC, so reading a
   *  signal costs neither an op from the budget nor a round trip. */
  signals?: Record<string, SignalView>;
  /** Completed isolated consult rounds, newest last. Travels in the snapshot for the same reason
   *  signals does: reading it costs neither an op nor a round trip. */
  incubations?: IncubationRound[];
  /** What the program last stored with remember(). Absent when never written; null is a stored value. */
  policyState?: Json;
};

export type RpcHandlerResult = { ok: boolean; value?: unknown; error?: string };

export type WorkflowHandlers = {
  step?: (options: StepOptions, signal?: AbortSignal) => Promise<RpcHandlerResult> | RpcHandlerResult;
  runTool?: (input: { name: string; args: Record<string, unknown> }) => Promise<RpcHandlerResult> | RpcHandlerResult;
  runAgent?: (input: AgentOptions & { name: string }, signal?: AbortSignal) => Promise<RpcHandlerResult> | RpcHandlerResult;
  evolve?: (options: EvolveOptions) => Promise<RpcHandlerResult> | RpcHandlerResult;
  submit?: (payload: unknown) => Promise<RpcHandlerResult> | RpcHandlerResult;
  deliver?: (input: { value?: unknown; label?: unknown }) => Promise<RpcHandlerResult> | RpcHandlerResult;
  remember?: (value: unknown) => Promise<RpcHandlerResult> | RpcHandlerResult;
};

export type WorkflowOpRecord = {
  op: string;
  ok: boolean;
  error?: string;
  elapsedMs: number;
};

export const DEFAULT_WORKFLOW_V0 = `// ${WORKFLOW_FORMAT}
import type { SettleOutcome, WorkflowCtx } from "@harness/workflow";

// __WORKFLOW_CONFIG_START__
const WORKFLOW_CONFIG: { maxRepairSteps: number; consultOnInvalid: boolean; consultOnNoProgress: boolean; adaptOnNoProgress: number; evolveOn: string[]; autoMountSkills: boolean; planWhenHypothesesBelow: number | null; planMethod: string | null } = {"maxRepairSteps":1,"consultOnInvalid":true,"consultOnNoProgress":true,"adaptOnNoProgress":2,"evolveOn":["invalid","no_progress","improved","model_failure"],"autoMountSkills":true,"planWhenHypothesesBelow":${PLAN_GATE.hypothesesBelow},"planMethod":null};
// __WORKFLOW_CONFIG_END__

export async function solveStep(ctx: WorkflowCtx) {
  const st = ctx.state();

  // Stage P: when the evidence base carries no usable hypothesis, or progress stalled, plan first.
  // The stage is a workflow decision (L5), not agent discretion; its method text is the single
  // patchable slot WORKFLOW_CONFIG.planMethod, and mounted L4 method components elaborate it.
  const planBelow = WORKFLOW_CONFIG.planWhenHypothesesBelow;
  const needsPlan = planBelow !== null && (st.hypothesisIds.length < planBelow || st.noProgressStreak >= ${PLAN_GATE.noProgressAtLeast});
  // Skills mount by their own declared when clause (the matched set), nothing else: the default method
  // skill carries the plan gate as its when clause, so it rides exactly the plan stage, and a replaced
  // method appears when its author's condition holds. Skills whose when clause does not match stay
  // discoverable in the component index for direct selection; they are not hidden.
  const skills = WORKFLOW_CONFIG.autoMountSkills ? [...new Set(ctx.matched("skill"))] : [];
  const prompts = ctx.matched("prompt");
  const plateau = st.noProgressStreak >= WORKFLOW_CONFIG.adaptOnNoProgress;
  const plateauInstruction = plateau
    ? "\\nPlateau evidence: progress has stalled for " + st.noProgressStreak + " rounds. Reopen a non-best/root branch or test a structural/algorithm-family hypothesis switch rather than another local edit; resume local attribution after an improvement."
    : "";
  const planInstruction = "Plan stage. " + (WORKFLOW_CONFIG.planMethod ?? ${JSON.stringify(PLAN_METHOD_FALLBACK)}) + "\\n" + ${JSON.stringify(PLAN_DECISION_ENTRIES)} + plateauInstruction;

  let draft = needsPlan
    ? await ctx.step({ skills, prompts, instruction: planInstruction })
    : await ctx.step({ skills, prompts });
  if (!draft.ok) return draft;

  const invariants = ctx.components("tool", { role: "invariant" });
  for (let repair = 0; repair <= WORKFLOW_CONFIG.maxRepairSteps; repair++) {
    const failed: Array<{ name: string; error?: string; value?: unknown }> = [];
    for (const inv of invariants) {
      const r = await ctx.runTool(inv.name, { draft: draft.value, state: st });
      const v = r.value as Record<string, unknown> | null | undefined;
      // An invariant passes only on ok === true, the way host_pi's native pre-submission guard reads
      // it; an answer carrying no boolean ok is a broken invariant, not consent. A transport fault
      // stays non-vetoing on purpose, so one flaky tool cannot deadlock the attempt; it is in ops.
      // Absent fields are left off rather than set to undefined: the worker's strict-JSON copy
      // rejects undefined, which crashed this block's own invariant_failed return.
      if (r.ok && v?.ok !== true) {
        const entry: { name: string; error?: string; value?: unknown } = { name: inv.name };
        if (r.error) entry.error = r.error;
        if (v !== undefined && v !== null) entry.value = v;
        failed.push(entry);
      }
    }
    if (!failed.length) break;
    if (repair === WORKFLOW_CONFIG.maxRepairSteps) return { ok: false, error: "invariant_failed", failed };
    const fixed = await ctx.step({
      skills,
      prompts,
      feedback: { kind: "invariant_failed", failed },
    });
    if (!fixed.ok) return fixed;
    draft = fixed;
  }
  return await ctx.submit(draft.value);
}

export async function afterSettle(outcome: SettleOutcome, ctx: WorkflowCtx) {
  const st = ctx.state();
  const needsAdapt = Boolean(outcome.modelFailure) || outcome.improved === true || !outcome.valid || st.contradictions > 0 || st.noProgressStreak >= WORKFLOW_CONFIG.adaptOnNoProgress;
  if (!needsAdapt) return { adapt: false };

  const agents = (!outcome.valid && WORKFLOW_CONFIG.consultOnInvalid || st.noProgressStreak >= WORKFLOW_CONFIG.adaptOnNoProgress && WORKFLOW_CONFIG.consultOnNoProgress)
    ? ctx.components("subagent") : [];
  // Consult the subagent whose declared when clause matches this settle's world state;
  // components without a when clause keep their index order as the fallback pool.
  // Same numeric clause vocabulary as world_state.ts; unparsable clauses match nothing
  // so an author's mistake never silently claims the consult slot.
  const evalWhen = (expr: string, world: Record<string, number>): boolean => {
    const text = expr.trim();
    if (!text) return false;
    if (text === "always") return true;
    if (text === "never") return false;
    if (text.length > 120) return false;
    const compare = (name: string, op: string, right: string): boolean | null => {
      const l = Number.isFinite(world[name]) ? world[name]! : NaN;
      const r = Number(right);
      if (!Number.isFinite(l) || !Number.isFinite(r)) return null;
      if (op === ">=") return l >= r;
      if (op === "<=") return l <= r;
      if (op === ">") return l > r;
      if (op === "<") return l < r;
      if (op === "==" || op === "=") return l === r;
      if (op === "!=") return l !== r;
      return null;
    };
    return text.split("||").some(group => group.split("&&").every(clause => {
      const part = clause.trim();
      if (!part) return false;
      const match = /^(\\w+)\\s*(>=|<=|!=|==|=|>|<)\\s*(-?\\d+)$/.exec(part);
      if (!match) return part === "always";
      return compare(match[1]!, match[2]!, match[3]!) === true;
    }));
  };
  const world = { invalid_streak: st.invalidStreak, no_progress: st.noProgressStreak, contradictions: st.contradictions, unit: st.unitId, hypotheses: st.hypothesisIds.length, supported_laws: st.supportedLaws.length };
  const whenMatched = agents.filter(agent => agent.when && evalWhen(agent.when, world));
  // Selection: agents whose declared when matches the world first; otherwise the
  // always-applicable agents with no when claim at all (a stale when is a narrower
  // contract than no when, so unmatched when-declared agents sit behind them); the
  // full list is only the last resort. Within each tier the original order stands.
  const unconditioned = agents.filter(agent => !agent.when);
  const pool = whenMatched.length > 0 ? whenMatched : unconditioned.length > 0 ? unconditioned : agents;
  const inquiry = pool.length > 0
    ? await ctx.runAgent(pool[0].name, {
        question: "Diagnose the latest failure or plateau with empirical evidence.",
        memories: st.refutedIds.concat(st.hypothesisIds.slice(0, 4)),
        tools: ctx.components("tool", { readonly: true }).map(t => t.name),
        readonlyVerify: true,
      })
    : undefined;

  const trigger = outcome.modelFailure ? "model_failure" : outcome.improved ? "improved" : !outcome.valid ? "invalid" : st.contradictions > 0 ? "contradiction" : "no_progress";
  if (!WORKFLOW_CONFIG.evolveOn.includes(trigger)) return { adapt: false };
  const plateau = st.noProgressStreak >= WORKFLOW_CONFIG.adaptOnNoProgress;
  return await ctx.evolve({
    trigger,
    inquiry: inquiry && inquiry.ok ? inquiry.value : undefined,
    ...(plateau ? { focus: ["plateau", "structural_or_algorithm_family_switch", "reopen_non_best_or_root_branch"] } : {}),
  });
}
`;

export const DEFAULT_WORKFLOW_WITHOUT_METHOD = DEFAULT_WORKFLOW_V0
  .replace(JSON.stringify(PLAN_METHOD_FALLBACK), JSON.stringify("Choose a next step and submit its result."))
  .replace(JSON.stringify(PLAN_DECISION_ENTRIES), JSON.stringify(PLAN_DECISION_ENTRIES_OFF));

const compiledCache = new Map<string, CompiledWorkflow>();

/**
 * How long a workflow may run before its lifecycle timer fires.
 *
 * The timer is a safety net, not a policy: it must never preempt work the request
 * already paid for. One model call may run for `timeoutMs`, and each attempt of
 * that call (attempts = `retries` + 1) can itself run the full `timeoutMs` before
 * the host retries it, so one turn's worst case is `timeoutMs * attempts`. A
 * workflow can take several turns (`maxTurns`), so the allowance is the per-turn
 * product times the turn count plus slack for tool and agent work. The remaining
 * wall budget, when finite, is the outer bound.
 * `Infinity` means the request set no per-call limit, so no timer either.
 */
export function workflowBudgetMs(options: { timeoutMs?: number | null; maxTurns?: number | null; maxWallMs?: number | null; elapsedMs?: number; retries?: number | null } = {}) {
  const perCall = options.timeoutMs === null ? Infinity : options.timeoutMs ?? 60_000;
  const turns = Math.max(1, options.maxTurns ?? 1);
  const attempts = Math.max(0, options.retries ?? 0) + 1;
  const allowance = Number.isFinite(perCall) ? perCall * attempts * turns + 60_000 : Infinity;
  if (options.maxWallMs == null) return allowance;
  const wallLeft = Math.max(1_000, options.maxWallMs - (options.elapsedMs ?? 0));
  return Math.min(allowance, wallLeft);
}

export async function compileWorkflow(source: string, timeoutMs = 15000, signal?: AbortSignal): Promise<CompiledWorkflow> {
  if (!source.trim() || Buffer.byteLength(source, "utf8") > SOURCE_BYTES) {
    throw Error(`workflow source must have 1-${SOURCE_BYTES} UTF-8 bytes`);
  }
  if (!source.trimStart().startsWith(`// ${WORKFLOW_FORMAT}`)) {
    throw Error(`workflow source must start with // ${WORKFLOW_FORMAT}`);
  }
  const key = sourceHash(source);
  const cached = compiledCache.get(key);
  if (cached) return cached;
  const compiled = await policyWorker<CompiledWorkflow>({ op: "compile_workflow", source }, timeoutMs, signal);
  compiledCache.set(key, compiled);
  return compiled;
}

export async function executeWorkflow(options: {
  source?: string;
  compiled?: CompiledWorkflow;
  entrypoint: "solveStep" | "beforeSubmit" | "afterSettle";
  snapshot: WorkflowSnapshot;
  outcome?: SettleOutcome;
  candidate?: Record<string, unknown>;
  handlers: WorkflowHandlers;
  maxOps?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<{ value: unknown; ops: WorkflowOpRecord[]; compiled: CompiledWorkflow }> {
  const compiled = options.compiled ?? await compileWorkflow(options.source ?? DEFAULT_WORKFLOW_V0, 15000, options.signal);
  const maxOps = options.maxOps ?? 16;
  const timeoutMs = options.timeoutMs ?? 120_000;
  const ops: WorkflowOpRecord[] = [];
  let submittedPayload: unknown = undefined;
  let hasSubmitted = false;
  const lifecycle = new AbortController();
  const inflight = new Set<Promise<unknown>>();

  const dispatchRpc = (op: string, args: Record<string, unknown>): Promise<RpcHandlerResult> => {
    if (ops.length >= maxOps) {
      return Promise.resolve({ ok: false, error: `workflow op budget exceeded (${maxOps})` });
    }
    const started = Date.now();
    const run = async (): Promise<RpcHandlerResult> => {
      let res: RpcHandlerResult;
      try {
        if (op === "step") {
          res = options.handlers.step
            ? await options.handlers.step((args ?? {}) as StepOptions, lifecycle.signal)
            : { ok: false, error: "step handler unavailable" };
        } else if (op === "runTool") {
          const name = String(args?.name ?? "");
          const toolArgs = (args?.args && typeof args.args === "object" && !Array.isArray(args.args))
            ? (args.args as Record<string, unknown>) : {};
          res = options.handlers.runTool
            ? await options.handlers.runTool({ name, args: toolArgs })
            : { ok: false, error: "runTool handler unavailable" };
        } else if (op === "runAgent") {
          const name = String(args?.name ?? "");
          res = options.handlers.runAgent
            ? await options.handlers.runAgent({ ...(args as AgentOptions), name }, lifecycle.signal)
            : { ok: false, error: "runAgent handler unavailable" };
        } else if (op === "evolve") {
          res = options.handlers.evolve
            ? await options.handlers.evolve((args ?? {}) as EvolveOptions)
            : { ok: true, value: { scheduled: true, ...args } };
        } else if (op === "submit") {
          hasSubmitted = true;
          submittedPayload = args?.payload;
          res = options.handlers.submit
            ? await options.handlers.submit(args?.payload)
            : { ok: true, value: args?.payload ?? null };
        } else if (op === "deliver") {
          res = options.handlers.deliver
            ? await options.handlers.deliver(args ?? {})
            : { ok: false, error: "deliver handler unavailable" };
        } else if (op === "remember") {
          res = options.handlers.remember
            ? await options.handlers.remember(args?.value)
            : { ok: false, error: "remember handler unavailable" };
        } else {
          res = { ok: false, error: `unsupported workflow op: ${op}` };
        }
      } catch (error) {
        res = { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
      const normalized: RpcHandlerResult = {
        ok: Boolean(res?.ok),
        ...(res?.value !== undefined ? { value: res.value } : {}),
        ...(res?.error ? { error: String(res.error) } : {}),
      };
      ops.push({ op, ok: normalized.ok, ...(normalized.error ? { error: normalized.error } : {}), elapsedMs: Date.now() - started });
      return normalized;
    };
    const pending = run();
    inflight.add(pending);
    void pending.finally(() => inflight.delete(pending));
    return pending;
  };

  const value = await new Promise<unknown>((resolvePromise, rejectPromise) => {
    if (options.signal?.aborted) return rejectPromise(Error("workflow aborted"));
    const worker = new Worker(new URL("../layered_orchestration_worker.ts", import.meta.url), {
      workerData: {
        op: "run_workflow",
        input: {
          compiled,
          entrypoint: options.entrypoint,
          snapshot: options.snapshot,
          outcome: options.outcome ?? null,
          candidate: options.candidate ?? null,
        },
      },
      resourceLimits: { maxOldGenerationSizeMb: 128, stackSizeMb: 4 },
    });
    let done = false;
    const finish = (error?: Error, result?: unknown) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", abort);
      // Stop in-flight handlers before replying: a stale step/probe that keeps
      // running after the workflow settles would keep mutating shared run state
      // (event log, receipts) while the next request is already underway.
      lifecycle.abort();
      const settle = () => { if (error) rejectPromise(error); else resolvePromise(result); };
      const pending = Promise.allSettled([...inflight]);
      const drainCap = setTimeout(settle, 5000);
      void pending.then(() => { clearTimeout(drainCap); settle(); });
      void worker.terminate();
    };
    const abort = () => finish(Error("workflow aborted"));
    const timer = Number.isFinite(timeoutMs) ? setTimeout(() => finish(Error("workflow timeout")), timeoutMs) : undefined;
    options.signal?.addEventListener("abort", abort, { once: true });
    worker.once("error", error => finish(error instanceof Error ? error : Error(String(error))));
    worker.once("exit", code => { if (!done) finish(Error(`workflow worker exited ${code}`)); });
    worker.on("message", (msg: { type?: string; callId?: number; op?: string; args?: Record<string, unknown>; value?: unknown; error?: string }) => {
      if (done) return;
      if (options.signal?.aborted) return abort();
      if (msg?.type === "rpc" && typeof msg.callId === "number") {
        void dispatchRpc(String(msg.op ?? ""), msg.args ?? {}).then(rpcResult => {
          if (!done) worker.postMessage({ type: "rpc_result", callId: msg.callId, ...rpcResult });
        });
        return;
      }
      if (msg?.type === "done") finish(undefined, msg.value);
      else if (msg?.type === "error") finish(Error(msg.error || "workflow worker error"));
    });
    if (options.signal?.aborted) abort();
  });

  return {
    value: hasSubmitted && value === null ? { submitted: submittedPayload } : value,
    ops,
    compiled,
  };
}

export async function dryRunWorkflowCandidate(options: {
  candidate: PublishCandidate;
  snapshot: WorkflowSnapshot;
}): Promise<DryRunReport> {
  try {
    const compiled = await compileWorkflow(options.candidate.body, 5000);
    const stubHandlers: WorkflowHandlers = {
      // Mirrors the live receipt shape, so a program that reads it is not rejected at publication.
      step: opts => ({ ok: true, value: { stub: true, staged: true,
        skills: opts.skills ?? [], prompts: opts.prompts ?? [], memories: opts.memories ?? [],
        instruction: { offered_chars: 0, accepted_chars: 0 }, feedback: { offered_chars: 0, accepted_chars: 0 } } }),
      runTool: () => ({ ok: true, value: { ok: true } }),
      runAgent: () => ({ ok: true, value: { verdict: "stub" } }),
      evolve: opts => ({ ok: true, value: { scheduled: true, ...opts } }),
      submit: payload => ({ ok: true, value: payload ?? null }),
      deliver: () => ({ ok: true, value: { staged: true, offered_chars: 0, accepted_chars: 0 } }),
      remember: value => {
        const error = policyStateError(value);
        return error ? { ok: false, error } : { ok: true, value: { stored: true } };
      },
    };
    let tested = 0;
    if (compiled.entrypoints.solveStep) {
      tested++;
      const res = await executeWorkflow({
        compiled,
        entrypoint: "solveStep",
        snapshot: options.snapshot,
        handlers: stubHandlers,
        maxOps: 16,
        timeoutMs: 3000,
      });
      if (!res.ops.some(op => op.op === "step" || op.op === "submit" || op.op === "deliver")) {
        return {
          ok: false,
          samplesTested: tested,
          falsePositives: 0,
          missedFailures: 0,
          counterexample: { kind: "policy_error", unitId: options.snapshot.state.unitId, error: "solveStep made no step, submit, or deliver calls" },
          reason: `dry-run rejected orchestration/${options.candidate.name}: solveStep must issue at least one ctx.step or ctx.submit call (ctx.deliver also counts)`,
        };
      }
      if (res.ops.some(op => op.error?.includes("op budget exceeded"))) {
        return {
          ok: false,
          samplesTested: tested,
          falsePositives: 0,
          missedFailures: 0,
          counterexample: { kind: "policy_error", unitId: options.snapshot.state.unitId, error: "op budget exceeded during dry-run" },
          reason: `dry-run rejected orchestration/${options.candidate.name}: solveStep exceeded workflow op budget`,
        };
      }
    }
    if (compiled.entrypoints.beforeSubmit) {
      tested++;
      const res = await executeWorkflow({
        compiled,
        entrypoint: "beforeSubmit",
        snapshot: options.snapshot,
        candidate: { code: "", sha256: "" },
        handlers: stubHandlers,
        maxOps: 16,
        timeoutMs: 3000,
      });
      if (res.ops.some(op => op.error?.includes("op budget exceeded"))) {
        return {
          ok: false,
          samplesTested: tested,
          falsePositives: 0,
          missedFailures: 0,
          counterexample: { kind: "policy_error", unitId: options.snapshot.state.unitId, error: "beforeSubmit op budget exceeded during dry-run" },
          reason: `dry-run rejected orchestration/${options.candidate.name}: beforeSubmit exceeded workflow op budget`,
        };
      }
    }
    if (compiled.entrypoints.afterSettle) {
      tested++;
      const res = await executeWorkflow({
        compiled,
        entrypoint: "afterSettle",
        snapshot: options.snapshot,
        outcome: { unitId: options.snapshot.state.unitId, valid: false, noProgress: true, summary: "dry-run invalid sample" },
        handlers: stubHandlers,
        maxOps: 16,
        timeoutMs: 3000,
      });
      if (res.ops.some(op => op.error?.includes("op budget exceeded"))) {
        return {
          ok: false,
          samplesTested: tested,
          falsePositives: 0,
          missedFailures: 0,
          counterexample: { kind: "policy_error", unitId: options.snapshot.state.unitId, error: "afterSettle op budget exceeded during dry-run" },
          reason: `dry-run rejected orchestration/${options.candidate.name}: afterSettle exceeded workflow op budget`,
        };
      }
    }
    return { ok: true, samplesTested: tested, falsePositives: 0, missedFailures: 0 };
  } catch (error) {
    const errStr = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      samplesTested: 1,
      falsePositives: 0,
      missedFailures: 0,
      counterexample: { kind: "policy_error", unitId: options.snapshot.state.unitId, error: errStr },
      reason: `dry-run rejected orchestration/${options.candidate.name}: ${errStr}`,
    };
  }
}
