import { Worker } from "node:worker_threads";
import { sourceHash } from "../layered_orchestration_compiler.ts";
import { SOURCE_BYTES, WORKFLOW_FORMAT } from "../layered_orchestration_contract.ts";
import { policyWorker } from "../layered_orchestration_worker_client.ts";
import type { DryRunReport } from "./dry_run_verifier.ts";
import type { PublishCandidate } from "./evolution_gate.ts";
import type { WorldStateSnapshot } from "./world_state.ts";
import type { AgentOptions, EvolveOptions, SettleOutcome, StepOptions, WorkflowComponentRef } from "./workflow_abi.ts";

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

export async function solveStep(ctx: WorkflowCtx) {
  const st = ctx.state();
  const skills = ctx.matched("skill");
  const prompts = ctx.matched("prompt");

  let draft = await ctx.step({ skills, prompts });
  if (!draft.ok) return draft;

  const invariants = ctx.components("tool", { role: "invariant" });
  const failed: Array<{ name: string; error?: string; value?: unknown }> = [];
  for (const inv of invariants) {
    const r = await ctx.runTool(inv.name, { draft: draft.value, state: st });
    const v = r.value as Record<string, unknown> | null | undefined;
    if (!r.ok || (v && v.ok === false)) {
      failed.push({ name: inv.name, error: r.error, value: r.value });
    }
  }

  if (failed.length > 0) {
    const fixed = await ctx.step({
      skills,
      prompts,
      feedback: { kind: "invariant_failed", failed },
    });
    if (fixed.ok) draft = fixed;
  }
  return await ctx.submit(draft.value);
}

export async function afterSettle(outcome: SettleOutcome, ctx: WorkflowCtx) {
  const st = ctx.state();
  const needsAdapt = !outcome.valid || st.contradictions > 0 || st.noProgressStreak >= 2;
  if (!needsAdapt) return { adapt: false };

  const agents = ctx.components("subagent");
  const inquiry = agents.length > 0
    ? await ctx.runAgent(agents[0].name, {
        question: "Diagnose the latest failure or plateau with empirical evidence.",
        memories: st.refutedIds.concat(st.hypothesisIds.slice(0, 4)),
        tools: ctx.components("tool", { readonly: true }).map(t => t.name),
        readonlyVerify: true,
      })
    : undefined;

  const trigger = !outcome.valid ? "invalid" : st.contradictions > 0 ? "contradiction" : "no_progress";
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
