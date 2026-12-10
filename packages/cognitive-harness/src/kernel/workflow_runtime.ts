import { Worker } from "node:worker_threads";
import { sourceHash } from "../layered_orchestration_compiler.ts";
import { SOURCE_BYTES, WORKFLOW_FORMAT } from "../layered_orchestration_contract.ts";
import { policyWorker } from "../layered_orchestration_worker_client.ts";
import type { DryRunReport } from "./dry_run_verifier.ts";
import type { PublishCandidate } from "./evolution_gate.ts";
import type { WorldStateSnapshot } from "./world_state.ts";
import type { AgentOptions, EvolveOptions, SettleOutcome, StepOptions, WorkflowComponentRef } from "./workflow_abi.ts";

const WORKFLOW_CONFIG_START = "// __WORKFLOW_CONFIG_START__";
const WORKFLOW_CONFIG_END = "// __WORKFLOW_CONFIG_END__";
const WORKFLOW_EVENTS = ["invalid", "contradiction", "no_progress", "improved", "model_failure"];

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
      || key === "stepEffort" && ["low", "high", null].includes(value as string | null)
      || key === "planWhenHypothesesBelow" && (value === null || Number.isInteger(value) && Number(value) >= 0 && Number(value) <= 5)
      || key === "evolveOn" && Array.isArray(value) && value.every(event => WORKFLOW_EVENTS.includes(event))) {
      current[key] = value;
    } else throw Error(`invalid workflow patch: ${key}`);
  }
  return baseSource.slice(0, start) + `${WORKFLOW_CONFIG_START}\nconst WORKFLOW_CONFIG: { maxRepairSteps: number; consultOnInvalid: boolean; consultOnNoProgress: boolean; adaptOnNoProgress: number; evolveOn: string[]; stepEffort: "low" | "high" | null; autoMountSkills: boolean; planWhenHypothesesBelow: number | null } = ${JSON.stringify(current)};\n` + baseSource.slice(end);
}

export type CompiledWorkflow = {
  sourceHash: string;
  artifactHash: string;
  abi: typeof WORKFLOW_FORMAT;
  compilerVersion: string;
  javascript: string;
  entrypoints: { solveStep: boolean; afterSettle: boolean };
};

export type WorkflowSnapshot = {
  state: WorldStateSnapshot;
  components: WorkflowComponentRef[];
  matched: { skill: string[]; prompt: string[] };
};

export type RpcHandlerResult = { ok: boolean; value?: unknown; error?: string };

export type WorkflowHandlers = {
  step?: (options: StepOptions) => Promise<RpcHandlerResult> | RpcHandlerResult;
  runTool?: (input: { name: string; args: Record<string, unknown> }) => Promise<RpcHandlerResult> | RpcHandlerResult;
  runAgent?: (input: AgentOptions & { name: string }) => Promise<RpcHandlerResult> | RpcHandlerResult;
  evolve?: (options: EvolveOptions) => Promise<RpcHandlerResult> | RpcHandlerResult;
  submit?: (payload: unknown) => Promise<RpcHandlerResult> | RpcHandlerResult;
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
const WORKFLOW_CONFIG: { maxRepairSteps: number; consultOnInvalid: boolean; consultOnNoProgress: boolean; adaptOnNoProgress: number; evolveOn: string[]; stepEffort: "low" | "high" | null; autoMountSkills: boolean; planWhenHypothesesBelow: number | null } = {"maxRepairSteps":1,"consultOnInvalid":true,"consultOnNoProgress":true,"adaptOnNoProgress":2,"evolveOn":["invalid","no_progress","improved","model_failure"],"stepEffort":null,"autoMountSkills":true,"planWhenHypothesesBelow":1};
// __WORKFLOW_CONFIG_END__

export async function solveStep(ctx: WorkflowCtx) {
  const st = ctx.state();
  const skills = WORKFLOW_CONFIG.autoMountSkills ? ctx.matched("skill") : [];
  const prompts = ctx.matched("prompt");

  // Stage P: when the evidence base carries no usable hypothesis, or progress stalled, plan first.
  // The stage is a workflow decision (L5), not agent discretion; the plan content itself comes from
  // mounted L4 method components, so this line only states the output contract.
  const planBelow = WORKFLOW_CONFIG.planWhenHypothesesBelow;
  const needsPlan = planBelow !== null && (st.hypothesisIds.length < planBelow || st.noProgressStreak >= 1);

  let draft = needsPlan
    ? await ctx.step({ skills, prompts, effort: "high", instruction: "Plan stage. Late acceptance is not evidence: state the competing explanations the observed evidence still allows, the one observation that separates them now, and the result you expect from this step as a single line starting with EXPECTING:. Then submit what that plan calls for." })
    : await ctx.step({ skills, prompts, effort: WORKFLOW_CONFIG.stepEffort ?? undefined });
  if (!draft.ok) return draft;

  const invariants = ctx.components("tool", { role: "invariant" });
  for (let repair = 0; repair <= WORKFLOW_CONFIG.maxRepairSteps; repair++) {
    const failed: Array<{ name: string; error?: string; value?: unknown }> = [];
    for (const inv of invariants) {
      const r = await ctx.runTool(inv.name, { draft: draft.value, state: st });
      const v = r.value as Record<string, unknown> | null | undefined;
      if (r.ok && v && v.ok === false) failed.push({ name: inv.name, error: r.error, value: r.value });
    }
    if (!failed.length) break;
    if (repair === WORKFLOW_CONFIG.maxRepairSteps) return { ok: false, error: "invariant_failed", failed };
    const fixed = await ctx.step({
      skills,
      prompts,
      effort: WORKFLOW_CONFIG.stepEffort ?? undefined,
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
  const inquiry = agents.length > 0
    ? await ctx.runAgent(agents[0].name, {
        question: "Diagnose the latest failure or plateau with empirical evidence.",
        memories: st.refutedIds.concat(st.hypothesisIds.slice(0, 4)),
        tools: ctx.components("tool", { readonly: true }).map(t => t.name),
        readonlyVerify: true,
      })
    : undefined;

  const trigger = outcome.modelFailure ? "model_failure" : outcome.improved ? "improved" : !outcome.valid ? "invalid" : st.contradictions > 0 ? "contradiction" : "no_progress";
  if (!WORKFLOW_CONFIG.evolveOn.includes(trigger)) return { adapt: false };
  return await ctx.evolve({
    trigger,
    inquiry: inquiry && inquiry.ok ? inquiry.value : undefined,
  });
}
`;

const compiledCache = new Map<string, CompiledWorkflow>();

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
  entrypoint: "solveStep" | "afterSettle";
  snapshot: WorkflowSnapshot;
  outcome?: SettleOutcome;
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

  const dispatchRpc = async (op: string, args: Record<string, unknown>): Promise<RpcHandlerResult> => {
    if (ops.length >= maxOps) {
      return { ok: false, error: `workflow op budget exceeded (${maxOps})` };
    }
    const started = Date.now();
    let res: RpcHandlerResult;
    try {
      if (op === "step") {
        res = options.handlers.step ? await options.handlers.step((args ?? {}) as StepOptions) : { ok: false, error: "step handler unavailable" };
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
          ? await options.handlers.runAgent({ ...(args as AgentOptions), name })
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

  const value = await new Promise<unknown>((resolve, reject) => {
    if (options.signal?.aborted) return reject(Error("workflow aborted"));
    const worker = new Worker(new URL("../layered_orchestration_worker.ts", import.meta.url), {
      workerData: {
        op: "run_workflow",
        input: {
          compiled,
          entrypoint: options.entrypoint,
          snapshot: options.snapshot,
          outcome: options.outcome ?? null,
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
      void worker.terminate().then(() => (error ? reject(error) : resolve(result)));
    };
    const abort = () => finish(Error("workflow aborted"));
    const timer = setTimeout(() => finish(Error("workflow timeout")), timeoutMs);
    options.signal?.addEventListener("abort", abort, { once: true });
    worker.once("error", error => finish(error instanceof Error ? error : Error(String(error))));
    worker.once("exit", code => { if (!done) finish(Error(`workflow worker exited ${code}`)); });
    worker.on("message", (msg: { type?: string; callId?: number; op?: string; args?: Record<string, unknown>; value?: unknown; error?: string }) => {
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
      step: () => ({ ok: true, value: { stub: true } }),
      runTool: () => ({ ok: true, value: { ok: true } }),
      runAgent: () => ({ ok: true, value: { verdict: "stub" } }),
      evolve: opts => ({ ok: true, value: { scheduled: true, ...opts } }),
      submit: payload => ({ ok: true, value: payload ?? null }),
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
      if (!res.ops.some(op => op.op === "step" || op.op === "submit")) {
        return {
          ok: false,
          samplesTested: tested,
          falsePositives: 0,
          missedFailures: 0,
          counterexample: { kind: "policy_error", unitId: options.snapshot.state.unitId, error: "solveStep made no step or submit calls" },
          reason: `dry-run rejected orchestration/${options.candidate.name}: solveStep must issue at least one ctx.step or ctx.submit call`,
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
