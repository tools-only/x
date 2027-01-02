import { createHash } from "node:crypto";
import { buildCompactDossier, formatExperimentOutcome, omitEmpty } from "./host_pi_compact_dossier.ts";
import { summarizeToolWaits, type ToolWait } from "./host_pi_tool_time.ts";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { basename, delimiter, dirname, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type, type TSchema } from "typebox";
import { validateToolArguments } from "@earendil-works/pi-ai";
import { LayeredComponents, normalizeComponentName, type Component, type CompositionCaller, type Kind } from "../arc_layered_components.ts";
import { createSelfEvolutionSystem, normalizeCheckVerdict } from "./kernel_runtime.ts";
import { normalizeSuccessPredicate, type SuccessPredicate } from "./trial_controller.ts";
import { DEFAULT_ON_EVENTS, isReceiptStatus, settlementOf } from "./unit_settlement.ts";
import { renderDiagnosticSummary } from "./diagnostic_snapshot.ts";
import { validatePythonTool, workspacePythonSource, type WorkspaceToolRequest } from "../workspace_tool_bridge.ts";
import { defaultLayerForCarrier, type CapabilityLayer, type CarrierKind } from "../capability_model.ts";
import { SettledReasoningProjection } from "../arc_layered_reasoning.ts";
import { compileLoopGraph, parseLoopSpec, type CompiledLoopGraph } from "../layered_loop.ts";
import { TASK_PYTHON_FORMAT, taskPythonLimits, taskPythonRuntimeIdentity } from "../pi_task_python.ts";
import { PythonKernel, type KernelRequest } from "../pi_task_python_kernel.ts";
import { runEvolutionSession, type PinnedExperimentInput } from "../evolution_session.ts";
import { reviewPolicy, type ReviewPolicy } from "./legacy_review_policy.ts";
import { reviewEvidence, reviseFinding } from "./review_evidence.ts";
import { compilePolicy } from "../layered_orchestration_compiler.ts";
import { evaluateDomainPolicy, isExecutablePolicy } from "../domain_policy.ts";
import { POLICY_FORMAT, WORKFLOW_FORMAT, TOOL_ROLES, isSensorRole, isInvariantRole, isWorkflowSource, type EffectivePolicy, type ExactRef, type LoopView, type Policy } from "../layered_orchestration_contract.ts";
import { renderWorldState } from "./world_state.ts";
import type { IncubationRound, Json, SignalView } from "./workflow_abi.ts";
import { dryRunPolicyCandidate } from "./dry_run_verifier.ts";
import { EpisodeStore } from "../episodic_store.ts";
import { VALID_FACT_KINDS, type FactKind } from "../fact_ledger.ts";
import { renderDerivedCacheIndex, renderExperimentStateCard, summarizeDerivedCache, summarizeExperimentLedger } from "./experiment_ledger.ts";
import { RollingSummaryStore } from "./rolling_summary.ts";
import { EvolutionPolicyStore, type EvolutionLayer } from "./evolution_policy.ts";
import { EvolutionEconomicsStore } from "./evolution_economics.ts";
import { StateIntegrity, type StateFact } from "./state_integrity.ts";
export { normalizeAblationArm, resolveAblationPreset, CANONICAL_ABLATION_ARMS, type AblationArm, type AblationPreset, type AblationPresetOptions } from "./ablation_presets.ts";
export { EvolutionPolicyStore, ALL_EVOLUTION_LAYERS, type EvolutionLayer, type EvolutionPolicyMode, type EvolutionPolicyDossierSnapshot } from "./evolution_policy.ts";
export { EvolutionEconomicsStore, type TokenLedger, type PaybackGateDecision, type EvolutionEconomicsDossierSnapshot } from "./evolution_economics.ts";
import {
  activeProposals, appendProposal, filterTaskStatePatch, mergeTaskState, normalizeTaskStatePatch, orientTriggers, policyStateError,
  readProposals, readTaskState, renderDecisionBrief, renderSharedTaskStateBlock, summarizeProposalFunnel, taskStateView,
  transitionProposal, writeTaskState, type TaskProposal, type TaskState, type TaskStateActor, type TaskStatePatch,
} from "./task_state.ts";
import {
  breakdownDifference, deriveScoreProgress, deriveScoreSummary, evaluateReceipt, extractPublicBreakdown, extractReceiptMeasures,
  formatMeasuresSummary, isCacheHitReceipt, receiptRef, receiptScope, receiptScore, summarizeReceiptGrounding,
  summarizeReceiptMeasures,
} from "./task_signals.ts";
import {
  executionIdentityOf, readReuseEntry, reuseKeyOf, reuseResultRef, writeReuseEntry,
} from "./computation_reuse.ts";
import {
  detectLongBlockingSleep,
  formatBackgroundJobsBlock,
  formatJobCompletionNotice,
  normalizeToolArgsForRepeat,
  type AsyncJobPolicy,
} from "./async_job_contract.ts";
import { ManagedJobManager } from "./host_pi_jobs.ts";
import { MAX_TRACE_SAMPLES, replayTrace, traceFacts, type TraceSample } from "./historical_trace_replay.ts";

const WORK_LIMIT = 128 * 1024;
const FILE_LIMIT = 16 * 1024;
const PROBE_OUTPUT_LIMIT = 8 * 1024;
const HOST_MIRRORED_PY = ["workspace_tool_ast.py", "harness_ctx.py"];

/** Run a standalone Python file in a real child process with its own process
 *  group, bounded by a wall timeout and with truncated stdout/stderr. This
 *  replaces the in-process/long-lived kernel for one-shot probes so standard
 *  library facilities that require a real main thread (signals, subprocess,
 *  multiprocessing) work and a runaway probe cannot leak grandchildren. */
export function runNativePythonSubprocess(source: string, args: { cwd?: string; timeoutMs?: number; python?: string; env?: NodeJS.ProcessEnv } = {}): Promise<{ stdout: string; stderr: string; exit_code: number | null; timed_out: boolean }> {
  const python = args.python ?? process.env.PYTHON ?? (process.platform === "win32" ? "python" : "python3");
  const timeoutMs = Math.max(1, args.timeoutMs ?? 60_000);
  return new Promise(outerResolve => {
    let stdout = "", stderr = "", settled = false, timedOut = false;
    const child = spawn(python, ["-"], {
      cwd: args.cwd, env: args.env ?? process.env, stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true, detached: process.platform !== "win32",
    });
    const killGroup = () => {
      if (child.pid === undefined) return;
      try { process.kill(-child.pid, "SIGKILL"); } catch { /* already gone */ }
      try { child.kill("SIGKILL"); } catch { /* already gone */ }
    };
    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      outerResolve({ stdout: stdout.slice(0, PROBE_OUTPUT_LIMIT), stderr: stderr.slice(0, PROBE_OUTPUT_LIMIT), exit_code: code, timed_out: timedOut });
    };
    const timer = setTimeout(() => { timedOut = true; killGroup(); }, timeoutMs);
    child.stdout.on("data", chunk => { if (stdout.length < PROBE_OUTPUT_LIMIT * 2) stdout += chunk.toString(); });
    child.stderr.on("data", chunk => { if (stderr.length < PROBE_OUTPUT_LIMIT * 2) stderr += chunk.toString(); });
    child.on("error", error => { stderr += String(error); finish(null); });
    child.on("close", code => finish(code));
    child.stdin.on("error", () => { /* process may exit before reading stdin */ });
    child.stdin.end(source);
  });
}
export type PiWorkspacePolicy = {
  /** Agent 读写工作区根目录（绝对路径）。 */
  workspaceRoot: string;
  /** 允许只读但禁止写入/编辑的路径列表（绝对路径）。 */
  readonlyPaths?: string[];
  /** Files whose bytes must remain unchanged during read-only ADAPT probes. */
  protectedTargetFiles?: string[];
  /** 禁止读写与 shell 引用的路径列表（绝对路径，如状态目录与外部候选目录）。 */
  denyPaths?: string[];
  /** 成功执行后计入 localVerificationsThisUnit 的工具名，默认 ["python"]。 */
  localVerificationTools?: string[];
  /** 是否注册内置 python 持久工具，默认 true。 */
  enablePythonTool?: boolean;
  /** 是否在本次会话启用了 Pi codemode 批处理工具。 */
  codemodeActive?: boolean;
  pythonCwd?: string;
  pythonTimeoutMs?: number;
  /** 是否注册原有仅限 .md 的 work 工具，默认 true；启用原生 read/write/edit 时设为 false。 */
  enableWorkTool?: boolean;
  /** 单次提交周期内的最大非提交工具调用软上限（不设则不限）。 */
  maxToolCallsPerUnit?: number;
  /** Default wall timeout (seconds) injected into bash/powershell calls that omit timeout. */
  defaultShellTimeoutSeconds?: number;
  /** Maximum allowed wall timeout (seconds) for bash/powershell calls; also clamped to remaining run wall time. */
  maxShellTimeoutSeconds?: number;
  /** Optional host-managed background job primitives (start_job/wait_job/get_job/cancel_job). */
  asyncJobs?: AsyncJobPolicy;
  /** 可选只读镜像目录：自动同步活跃 L1 tool 源码与 __init__.py 供终端脚本 import。 */
  exportToolsDir?: string;
  /** Optional append-only local experiment ledger JSONL path (CodeAct harness_ctx). */
  experimentLedgerPath?: string;
  /** Optional persistent workspace branches directory (e.g. <workspace>/work). */
  branchesDir?: string;
  /** Optional read-only host state snapshot JSON path (read by harness_ctx & state card). */
  stateFilePath?: string;
  /** Optional persistent derived cache directory (HARNESS_CACHE_DIR; defaults to <workspace>/.harness_cache). */
  cacheDir?: string;
  /** Optional cap for inline memory/state blocks in before_agent_start (reduces plain-text tax). */
  compactMemoryInlineMaxChars?: number;
  /** 真实子进程执行器（python_probe 等）使用的 Python 解释器命令，默认 PYTHON 环境变量或宿主机 python3/python。 */
  pythonCommand?: string;
  /** 可选只读环境变量契约简述，注入到 L4 consult / python_probe 入口提示中（领域无关）。 */
  runtimeEnvHint?: string;
  /** 领域扩展自定义的 tool_call 拦截钩子。 */
  onBeforeToolCall?: (event: { toolName: string; input: Record<string, unknown> }) => { block: true; reason: string } | void;
};
export type PiSubmissionPrepResult =
  | {
      ok: true;
      action: Record<string, unknown>;
      artifactSha256?: string;
      /** Alias for artifactSha256 for adapters that name the byte hash artifactHash. */
      artifactHash?: string;
      /** Optional semantic identity for reuse: executionIdentity = equivalenceKey ?? artifactSha256. */
      equivalenceKey?: string;
      equivalence_key?: string;
      inputVersion?: string | number;
      input_version?: string | number;
      params?: unknown;
      seed?: string | number;
      envVersion?: string;
      env_version?: string;
      evaluatorVersion?: string;
      evaluator_version?: string;
      scope?: string;
      allowRetest?: boolean;
      preflightArgs?: Record<string, unknown>;
      details?: Record<string, unknown>;
    }
  | { ok: false; error: string };
export type PiHostOptions = {
  root: string; adapter: import("./domain_adapter.ts").DomainAdapter; reviewPrompt: string;
  historicalTraceReplay?: boolean;
  prime: boolean[]; projectionThreshold?: number; projectionEnabled?: boolean; settlementEnabled?: boolean; evolutionEnabled?: boolean;
  allowComponentPublication?: boolean;
  /** Selects the action language rather than the mechanism: on this arm the evolution operations are
   *  reached by writing code (harness_ctx) and the JSON form is not offered. Off by default, so the
   *  arm that keeps the form stays the comparison it is supposed to be. */
  enableCodeAct?: boolean;
  autoBind?: boolean;
  continuityMode?: "structured" | "rolling_summary";
  continuityMaxChars?: number;
  evolutionPolicyMode?: "mwle" | "none";
  policyEta?: number;
  enforceEscalationGuard?: boolean;
  failFastOnError?: boolean;
  tokenLambda?: number;
  tokenBudget?: number;
  maxUnits?: number;
  consistencyMode?: "full" | "legacy_unverified";
  submission: {
    name: string; detailsKey: string; description?: string; parameters?: TSchema;
    prepareSubmission?: (
      args: Record<string, unknown>,
      ctx: { syncedSequence: number; lastTask: Record<string, unknown> },
    ) => Promise<PiSubmissionPrepResult> | PiSubmissionPrepResult;
    getEvaluatedHashes?: () => {
      evaluated: Record<string, string>;
      retested?: readonly string[];
      evaluatedIdentities?: Record<string, string>;
      evaluated_identities?: Record<string, string>;
      evaluatedExecutionIdentities?: Record<string, string>;
    };
  }; queryMarker: string;
  validateControls?: (controls: Record<string, unknown>) => void;
  /** Pi declares no success predicate of its own. Without this, every settled outcome counts as
   *  provisional evidence: it never grades a component, so ordinary rejections cannot roll one back
   *  (audit #02). The Serve host reaches the same effect through its `objectiveCompleted` gate. */
  successPredicate?: () => boolean;
  allowedLayers?: readonly CapabilityLayer[];
  allowedCarriers?: readonly Kind[];
  advisoryTrials?: boolean;
  trialWindow?: number;
  enforceUsageForRevise?: "always" | "after_exposure" | "off";
  seedMethodSkill?: boolean;
  starterPack?: boolean;
  allowRetireAnyKind?: boolean;
  defaultEvolution?: {
    mode: "periodic" | "on_events";
    everyNUnits?: number;
    onEvents?: string[];
    maxRounds?: number;
    warmupUnits?: number;
    noProgressCooldown?: boolean | number;
    minNoProgressStreak?: number;
    milestoneEveryN?: number;
    strategyEveryN?: number;
    noGainBackoffAfter?: number;
    noGainCooldownUnits?: number;
    lockPeriodic?: boolean;
    maxReviews?: number;
    /** When true, the periodic milestone floor requires at least one scored receipt
     *  (feedback_grounding.scored_units > 0); blind executed receipts stay quiet unless a
     *  failure signal or an explicit agent-declared schedule wakes ADAPT. Default false. */
    milestoneRequiresScoredFeedback?: boolean;
  };
  workspacePolicy?: PiWorkspacePolicy;
  earlyStop?: {
    enabled: boolean;
    toolName?: string;
    minNoProgressStreak?: number;
  };
  consultPolicy?: {
    allowTransient?: boolean;
    maxPerUnit?: number;
    enableReadonlyVerify?: boolean;
    maxVerifyRounds?: number;
    enableIsolatedWorkdir?: boolean;
    maxIsolatedRounds?: number;
    isolatedTimeoutMs?: number;
  };
  /** Lifecycle budget for one workflow entrypoint. Defaults below the runner's sync RPC ceiling;
   *  raise only together with that ceiling, since the sync cannot reply until the entrypoint drains. */
  workflowEntryTimeoutMs?: number;
  /** L5 control keys surfaced in the self-view; the domain policy supplies them. */
  wiredControlKeys?: readonly string[];
  /** Dossier projection mode: compact_dual_track (default, so the workflow-use feedback line is visible without opt-in) or legacy (rollback knob). */
  dossierMode?: "legacy" | "compact_dual_track";
  /** Review dispatch mode: unified (default single unbiased L1-L5 view) or dual_track (explicit fallback comparator). */
  reviewMode?: "dual_track" | "unified";
  /** Optional per-track review prompts keyed by reflect track. */
  reviewPrompts?: Partial<Record<"engineering_l1_l3" | "strategy_l4_l5" | "unified", string>>;
  scopeTransitionMode?: "cross_scope" | "same_scope_local_only";
  /** Optional per-kind body length caps for this Pi host. */
  componentLimits?: Partial<Record<Kind, number | null>>;
  /** Optional runtime budget limits surfaced to control plane and turn wrap-up warnings. */
  controlBudgets?: import("./control_plane.ts").ControlBudgets;
  /** Optional intra-episode folding for older large tool outputs (batched to preserve KV-cache hits). */
  intraEpisodeToolFold?: {
    enabled?: boolean;
    keepRecent?: number;
    minChars?: number;
    batchChars?: number;
  };
};

// Slice 3: on-demand minimal templates for invalid reflect_component bodies (progressive disclosure).
const MINIMAL_TOOL_TEMPLATE = `

[Minimal valid tool template]
def <name>(args):
    # args is a dict; for role="preflight" or "invariant", return {"ok": True} or {"ok": False, "error": "..."}
    return {"ok": True}`;
/**
 * The `// workflow-ts-v1` call surface, mirrored from `workflow_abi.d.ts` and the bindings built in
 * `layered_orchestration_worker.ts`. It is returned from reflect_component results (the failure hint
 * and a successful orchestration publish), never injected into a prompt: without it the only ctx
 * members an agent on this host ever sees are `step` and `deliver` from the template below, so the
 * rest of the wire is built but undiscoverable.
 */
const WORKFLOW_CTX_REFERENCE = `

[WorkflowCtx surface for // workflow-ts-v1 bodies; types are pre-bound, imports are rejected]
Entrypoints, export any of: solveStep(ctx) | beforeSubmit(candidate, ctx) | afterSettle(outcome, ctx)
Reads from the snapshot (no op charged):
  ctx.state() -> {unitId, phase, invalidStreak, noProgressStreak, contradictions, facts, supportedLaws, hypotheses, refuted, refutedIds, hypothesisIds}
  ctx.components(kind?, {role?, readonly?}) -> [{kind, name, version, hash, layer?, role?, when?, summary?}]
  ctx.matched("skill"|"prompt") -> string[]
  ctx.signals() -> {toolName: {role, version?, sequence?, status, output?, error?, fires?, firedAt?, firedThisUnit?}}, every detector's latest run
  ctx.signal(name) -> boolean, true only when that detector last ran ok and set output.fired === true
  ctx.incubations() -> [{input_sequence, dir, seeded, wrote}], the last 8 isolated consult rounds
  ctx.recall() -> Record<string, Json>, what remember() last stored; {} when never written
Awaited ops, 16 per entrypoint call, each -> {ok, value?, error?}:
  ctx.remember(obj) replaces the whole policy state (no merge); JSON object only, <=4096 UTF-8 bytes, otherwise ok:false and the old value stays
  ctx.step({instruction?, feedback?, skills?, prompts?, memories?, tools?, phase?}) stages material for the next TASK prompt; solveStep only
  ctx.deliver(value, label?) puts a value this code computed into the next TASK prompt; solveStep only
  ctx.runTool(name, args?) invokes one of your published tools
  ctx.runAgent(name, {question, isolatedWorkdir?, seedFiles?, readonlyVerify?, memories?, skills?, tools?}); value has {answer, termination_reason, error_detail?, partial_findings?, next_experiment?} plus {isolated_dir, seeded_files, written_files} when isolated
  ctx.evolve({trigger?, focus?}) requests an ADAPT review round
  ctx.submit(payload) is recorded only; the native submission tool still makes the action
Publish gate: a solveStep that makes no step, deliver or submit call is rejected by the dry run.
Gotcha: SignalView.output is typed Json, so s.output.fired does not type-check and the publish is rejected (TS2339). Read "did it fire" through ctx.signal(name), and narrow any other output field yourself.`;
const MINIMAL_ORCHESTRATION_TEMPLATES = `

[Minimal valid orchestration templates]
1) Declarative controls-only JSON (keeps default cadence):
{"policy":{"controls":{"phase":"REFRAME","unitTurnBudget":24}}}
2) Executable // loop-policy-ts-v1:
// loop-policy-ts-v1
export function initialState(){return null;}
export function reduce(_event,state,_view){return {state,policy:{use:{},flow:{onSettle:"inherit"},evolution:{everyNUnits:0,maxRounds:6},controls:{}}};}
3) Executable // workflow-ts-v1 (ABI types are pre-bound by runtime; no imports needed):
// workflow-ts-v1
export async function solveStep(ctx){await ctx.step({instruction:"..."});return await ctx.deliver("what this step computed","note");}${WORKFLOW_CTX_REFERENCE}`;
/** Who asked for an inner turn: one of the three workflow entrypoints, or the agent itself. */
type ChildUsageVia = "workflow_solveStep" | "workflow_afterSettle" | "workflow_beforeSubmit" | "agent_tool" | "agent_probe";
const WIRED_CONTROL_KEYS = ["phase", "verifyBeforeSubmit", "unitTurnBudget"];
/**
 * Slice 4 (format grace): a rejection is a *format* slip when it is about how the request was
 * spelled or enveloped — the name, the role word, the required fields — rather than about what the
 * component would do. Those are the cases the host itself could have normalized, so they cost no
 * thinking round (bounded by formatGraceRounds). Semantic rejections (policy invalid, candidate
 * rolled back, wrong phase) still cost a round: they are real information about the design.
 */
const FORMAT_FAILURE = /^(?:error:\s*)?(invalid tool role|reserved tool name|component name is required|invalid component name|component name must be|body is required|missing (op|kind|name)|unknown op|invalid op)\b/i;
const isFormatFailure = (failure: string) => FORMAT_FAILURE.test(failure.trim());

/** Slice 3 (compact dossier): flatten a pi tool result into bounded plain text. */
function toolText(result: unknown): string {
  if (result == null) return "";
  if (typeof result === "string") return result;
  if (Array.isArray(result)) return result.map(item => (typeof item === "string" ? item : (item as { text?: unknown })?.text != null ? String((item as { text?: unknown }).text) : "")).filter(Boolean).join(" ");
  if (typeof result === "object") {
    const content = (result as { content?: unknown }).content;
    if (content !== undefined) return toolText(content);
    try { return JSON.stringify(result); } catch { return String(result); }
  }
  return String(result);
}

export function installPiHost(pi: ExtensionAPI, options: PiHostOptions) {
  const root = options.root;
  const ADAPT_PROMPT = options.reviewPrompt;
  const workRoot = resolve(root, "work");
  mkdirSync(workRoot, { recursive: true });
  // Per-adapter default evolution cadence can travel through DomainAdapter.describe().
  // The declared type predates defaultEvolution, so read it structurally here.
  const adapterDefaultEvolution = () => {
    const described = options.adapter.describe() as unknown as {
      defaultEvolution?: PiHostOptions["defaultEvolution"]; wiredControlKeys?: readonly string[];
    };
    return { evolution: described.defaultEvolution, wiredControlKeys: described.wiredControlKeys };
  };
  const verifiedOutcome = () => options.successPredicate?.() === true;
  // Objective provenance stays on the outcome (an evaluator receipt keeps `provenance: "evaluator"`);
  // whether the host may auto-dispose of components is gated separately by `advisoryTrials`. When
  // no success predicate is supplied, `!verifiedOutcome()` keeps trials advisory: the outcome keeps
  // its original status, and the trial controller never rolls a component back over a failure the
  // agent never adopted as its own target (audit #02).
  const baseAdapter = options.adapter;
  const adapter: typeof baseAdapter = {
    domainId: baseAdapter.domainId,
    describe: () => baseAdapter.describe(),
    onInput: raw => baseAdapter.onInput(raw),
    onReceipt: raw => baseAdapter.onReceipt(raw),
    closeUnit: raw => {
      const outcome = baseAdapter.closeUnit(raw);
      if (!system.log.list().some(event => event.kind === "unit_outcome" && event.unitId === outcome.unitId)) {
        const requestId = outcome.domainFacts?.proposalRequestId;
        for (const fact of pendingControlConsumption.filter(fact => fact.unitId === outcome.unitId)) {
          system.append([{ unitId: outcome.unitId, ...(typeof requestId === "string" ? { requestId } : {}),
            actor: "task", kind: "receipt", provenance: "host", payload: fact.payload }]);
        }
      }
      pendingControlConsumption = pendingControlConsumption.filter(fact => fact.unitId !== outcome.unitId);
      return outcome;
    },
    ...(baseAdapter.workspaceContext ? { workspaceContext: () => baseAdapter.workspaceContext!() } : {}),
    ...(baseAdapter.objectiveContext ? { objectiveContext: () => baseAdapter.objectiveContext!() } : {}),
    ...(baseAdapter.reviewBrief
      ? { reviewBrief: (track: "engineering_l1_l3" | "strategy_l4_l5" | "unified") => (baseAdapter.reviewBrief as any)(track) }
      : {}),
    ...(baseAdapter.validateCandidate
      ? { validateCandidate: (candidate: any, log: any) => baseAdapter.validateCandidate!(candidate, log) }
      : {}),
    ...(baseAdapter.resolveArtifact
      ? { resolveArtifact: (artifactHash: string) => baseAdapter.resolveArtifact!(artifactHash) }
      : {}),
  };
  const episodes = new EpisodeStore(resolve(root, "episode-index.json"));
  const starterPackEnabled = options.starterPack === true;
  let runToolForKernel: ((item: Component, args: unknown) => Promise<unknown>) | undefined;
  // Guarded files are first read before recordProcess exists, so integrity facts are held until it does.
  const earlyStateFacts: StateFact[] = [];
  let onStateFact = (fact: StateFact) => { earlyStateFacts.push(fact); };
  const stateIntegrity = new StateIntegrity(resolve(root, "state-integrity.json"), fact => onStateFact(fact));
  const system = createSelfEvolutionSystem({ adapter, runDir: root,
    episodes,
    hostOwnsSensorRoles: true, // runRole("digest") below is this host's sensor hook; see the option's note
    stateIntegrity,
    controlBudgets: options.controlBudgets,
    components: new LayeredComponents(resolve(root, "components"), {
      limits: { prompt: 2000, subagent: 4000, orchestration: 2400, ...options.componentLimits },
    }),
    allowedLayers: options.allowedLayers as CapabilityLayer[] | undefined,
    allowedCarriers: options.allowedCarriers as CarrierKind[] | undefined,
    advisoryTrials: options.advisoryTrials === true || !verifiedOutcome(), trialWindow: options.trialWindow,
    failFastOnError: options.failFastOnError === true,
    enforceUsageForRevise: options.enforceUsageForRevise, seedMethodSkill: options.starterPack === false ? false : (options.seedMethodSkill ?? starterPackEnabled),
    runTool: async (item, args) => {
      if (!runToolForKernel) throw Error("tool runner unavailable");
      return await runToolForKernel(item, args);
    },
    dryRun: { enabled: true } });
  const components = system.store;
  const historyPath = resolve(root, "public-events.jsonl");
  const processPath = resolve(root, "process-evidence.jsonl");
  const reviewsPath = resolve(root, "evolution-reviews.jsonl");
  const findingsPath = resolve(root, "review-findings.jsonl");
  const pinnedExperimentPath = resolve(root, "pinned-experiment.json");
  const experimentOutcomesPath = resolve(root, "experiment-outcomes.jsonl");
  const reviewContinuationPath = resolve(root, "review-continuation.json");
  const taskStatePath = resolve(root, "task-state.json");
  const proposalsPath = resolve(root, "proposals.jsonl");
  const probePublishRequestsPath = resolve(root, "probe-publish-requests.jsonl");
  let probePublishRequestReadBytes = 0;
  const probeReflectRequestsPath = resolve(root, "probe-reflect-requests.jsonl");
  let probeReflectRequestReadBytes = 0;
  process.env.HARNESS_TASK_STATE_FILE = taskStatePath;
  process.env.HARNESS_PROPOSALS_FILE = proposalsPath;
  const readTaskStateSafe = () => readTaskState(taskStatePath);
  const readProposalsSafe = () => readProposals(proposalsPath);
  const currentUnitNumber = () => Number(system.continuity.snapshot().unitId ?? 0) || undefined;
  const readReviewContinuation = (): Record<string, unknown> | undefined => {
    if (!existsSync(reviewContinuationPath)) return undefined;
    try {
      const parsed = JSON.parse(readFileSync(reviewContinuationPath, "utf8"));
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined;
    } catch { return undefined; }
  };
  const writeReviewContinuation = (payload: Record<string, unknown>) => {
    try { writeFileSync(reviewContinuationPath, JSON.stringify(payload)); } catch { /* best effort */ }
  };
  const clearReviewContinuation = () => {
    try { if (existsSync(reviewContinuationPath)) unlinkSync(reviewContinuationPath); } catch { /* best effort */ }
  };
  type PinnedExperiment = PinnedExperimentInput & {
    id: string;
    proposal_id?: string;
    pinned_at_sequence: number;
    pinned_at_boundary: number;
    track: string;
    ttl: number;
    age: number;
  };
  const readPinnedExperiment = (): PinnedExperiment | undefined => {
    if (!existsSync(pinnedExperimentPath)) return undefined;
    try {
      const parsed = JSON.parse(readFileSync(pinnedExperimentPath, "utf8")) as PinnedExperiment;
      return parsed && typeof parsed.hypothesis === "string" && typeof parsed.test === "string" ? parsed : undefined;
    } catch { return undefined; }
  };
  const writePinnedExperiment = (pin: PinnedExperiment) => {
    writeFileSync(pinnedExperimentPath, JSON.stringify(pin));
  };
  const clearPinnedExperiment = () => {
    try { if (existsSync(pinnedExperimentPath)) unlinkSync(pinnedExperimentPath); } catch { /* best effort */ }
  };
  const readExperimentOutcomes = (): Array<Record<string, any>> => records(experimentOutcomesPath);
  const appendExperimentOutcome = (outcome: Record<string, any>) => {
    writeFileSync(experimentOutcomesPath, JSON.stringify(outcome) + "\n", { flag: "a" });
  };
  const records = (path: string) => existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
  const history = () => existsSync(historyPath) ? readFileSync(historyPath, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
  const startupHistory = history();
  if (startupHistory.length && (startupHistory.length > 1 || startupHistory[0]?.sequence !== 1 || startupHistory[0]?.type !== "input"))
    throw new Error("domain extension cannot resume an existing run");
  const workspacePolicy = options.workspacePolicy;
  const earlyStop = options.earlyStop;
  const earlyStopTool = earlyStop?.toolName ?? "stop_search";
  const consultPolicy = options.consultPolicy ?? {};
  const consultCallsThisUnit = { count: 0 };
  const pythonTimeoutMs = workspacePolicy?.pythonTimeoutMs ?? 10000;
  const pythonLimits = taskPythonLimits({ timeout_ms: pythonTimeoutMs });
  const python = new PythonKernel({ format: TASK_PYTHON_FORMAT,
    source: workspacePythonSource(),
    limits: { timeout_ms: pythonTimeoutMs }, effective_limits: pythonLimits, runtime: taskPythonRuntimeIdentity() },
    undefined, false, workspacePolicy?.pythonCwd);
  const kernelEnabled = () => workspacePolicy?.enablePythonTool !== false;
  const projection = new SettledReasoningProjection();
  const projectionThreshold = options.projectionThreshold ?? 12000;
  if (!Number.isSafeInteger(projectionThreshold) || projectionThreshold < 1) throw new Error("invalid reasoning projection threshold");
  const projectionEnabled = options.projectionEnabled;
  const settlementEnabled = options.settlementEnabled;
  const allowComponentPublication = options.allowComponentPublication !== false;
  // ctx.revise/restore/retire reach the handler through the probe's request file, so withdrawing the
  // JSON form where no probe will be registered would leave the arm unable to evolve at all. Refused
  // at install rather than discovered as a mute agent halfway through a run.
  const codeActOnly = options.enableCodeAct === true;
  if (codeActOnly && !(workspacePolicy && !kernelEnabled() && options.evolutionEnabled && typeof pi.setActiveTools === "function")) {
    throw new Error("enableCodeAct requires the python_probe path: a workspacePolicy, enablePythonTool=false, evolutionEnabled, and setActiveTools");
  }
  const autoBindEnabled = options.autoBind !== false;
  const continuityMode = options.continuityMode ?? "structured";
  const continuityMaxChars = Math.max(64, Math.floor(options.continuityMaxChars ?? 8192));
  const consistencyMode = options.consistencyMode ?? "full";
  const evolutionPolicyMode = options.evolutionPolicyMode ?? "none";
  const rollingSummary = new RollingSummaryStore(resolve(root, "rolling-summary.json"), continuityMaxChars);
  const evolutionPolicy = evolutionPolicyMode === "mwle" && options.evolutionEnabled
    ? new EvolutionPolicyStore(resolve(root, "evolution-policy-state.json"), {
        allowedLayers: options.allowedLayers,
        eta: options.policyEta,
      })
    : undefined;
  const evolutionEconomics = new EvolutionEconomicsStore(resolve(root, "evolution-economics-state.json"), {
    tokenLambda: options.tokenLambda ?? 0,
    tokenBudget: options.tokenBudget,
    maxUnits: options.maxUnits,
    integrity: stateIntegrity,
  });
  let adaptReviewsTriggered = 0;
  const prime = options.prime;
  let cycle = 0;
  let proposalSequence = 0;
  let syncedSequence = 0;
  let lastTask: Record<string, unknown> = {};
  let lastTaskSequence = 0;
  const publicReceipts: unknown[] = [];
  let kernelGeneration = 0;
  let pendingAction: { id: string; cycle: number; toolCallId: string; proposal_id?: string } | undefined;
  const beforeSubmitCalls = new Set<string>();
  const completedActions = new Map<string, { id: string; cycle: number; toolCallId: string; proposal_id?: string }>();
  /** Mechanical action_id -> accepted proposal id link set at submission time. */
  const actionProposalLinks = new Map<string, string>();
  /** Explicit adapter-evaluator reuse metadata for submissions (executionIdentity != byte hash). */
  type SubmissionReuseMeta = {
    artifactHash?: string;
    equivalenceKey?: string;
    executionIdentity?: string;
    reuseKey?: string;
    reuseActive: boolean;
    inputVersion?: string | number;
    params?: unknown;
    seed?: string | number;
    envVersion?: string;
    evaluatorVersion?: string;
    scope?: string;
    proposalId?: string;
    fromIsolated?: { sha256: string; isolated_dir: string; path: string; input_sequence: number };
  };
  const submissionReuseById = new Map<string, SubmissionReuseMeta>();
  const isolatedArtifactsPath = resolve(root, "isolated-artifacts.jsonl");
  const isolatedArtifactsBySha = new Map<string, { sha256: string; isolated_dir: string; path: string; input_sequence: number }>();
  if (existsSync(isolatedArtifactsPath)) {
    for (const row of records(isolatedArtifactsPath)) {
      if (typeof row?.sha256 === "string" && typeof row?.isolated_dir === "string" && typeof row?.path === "string") {
        isolatedArtifactsBySha.set(row.sha256, {
          sha256: row.sha256,
          isolated_dir: row.isolated_dir,
          path: row.path,
          input_sequence: typeof row.input_sequence === "number" ? row.input_sequence : 0,
        });
      }
    }
  }
  const evaluatedExecutionIdentities = new Map<string, { ref: string; artifactHash?: string; reuseKey?: string; resultRef?: string }>();
  let lastBriefEmittedKey: string | undefined;
  const settledToolCalls = new Set<string>();
  let loop: CompiledLoopGraph | undefined;
  let loopComponentName: string | undefined;
  const orchestrationOrder: string[] = [];
  type ControlConflict = {
    key: string;
    previous_source: string;
    previous_value: unknown;
    effective_source: string;
    effective_value: unknown;
  };
  let controlSourcesByKey = new Map<string, NonNullable<ReturnType<typeof components.current>>>();
  let activeControlConflicts: ControlConflict[] = [];
  let providerCircuitTripped = false;
  let reviewBoundary = 0;
  let unitsSinceStrategyReview = 0;
  let unitsSinceL4L5Action = 0;
  const l4L5Enabled = () => Boolean((prime[2] || prime[3])
    && (!options.allowedLayers || options.allowedLayers.includes("L4") || options.allowedLayers.includes("L5")));
  let activePolicy: EffectivePolicy | undefined;
  let activeRawPolicy: Policy | undefined;
  let activeDeclaredControls: Record<string, unknown> | undefined;
  let defaultEvolutionEvents: string[] = [];
  let lastAdaptReviewBoundary = -Infinity;
  let reviewsSinceLastImprovement = 0;
  let consecutiveIncompleteReviews = 0;
  let noProgressStreak = 0;
  let smallPositiveGainStreak = 0;
  let slowingSignalSent = false;
  // Slice 3: hypothesis-grade statistic. A unit whose local verification commands all
  // succeeded before settlement but whose official eval receipt still rejected it.
  let unitHadCleanLocalVerify = false;
  let unitToolExecutions: Array<{ tool: string; command?: string; ok: boolean; target_sha256?: string }> = [];
  let unitControlChanged = false;
  let localOkOfficialFailedCount = 0;
  let unitTokensAccum = 0;
  let unitExecTokensAccum = 0;
  let unitToolErrorsAccum = 0;
  const unitUsedComponents = new Set<string>();
  const unitUsedVersions = new Map<string, { kind: string; name: string; version: number }>();
  const markExactComponentUsed = (item: { kind: string; name: string; version: number }) => {
    if (isAdaptActive()) return;
    const id = `${item.kind}/${item.name}`;
    unitUsedComponents.add(id);
    unitUsedVersions.set(`${id}@v${item.version}`, { kind: item.kind, name: item.name, version: item.version });
    evolutionEconomics.markUsed(id);
  };
  const unitShownComponents = new Set<string>();
  const unitShownMaterialVersions = new Map<string, { kind: string; name: string; version: number }>();
  const unitIndexedMaterialVersions = new Map<string, { kind: string; name: string; version: number }>();
  let totalSettledUnitsForEcon = 0;
  let totalErrorsForEcon = 0;
  const onAdaptReviewFinished = (info: {
    sequence: number;
    boundary: number;
    decision: string;
    changedComponents: Array<{ kind: string; name: string; version: number; layer?: string; retired?: boolean }>;
  }) => {
    evolutionEconomics.recordReviewCompleted();
    if (!evolutionPolicy) return;
    const changedLayers = info.changedComponents
      .filter(ch => !ch.retired)
      .map(ch => {
        const live = components.current(ch.kind as Kind, ch.name);
        const layer = ch.layer ?? live?.layer ?? defaultLayerForCarrier(ch.kind as CarrierKind);
        return layer as EvolutionLayer;
      });
    if (changedLayers.length > 0) {
      const avgErr = totalSettledUnitsForEcon > 0 ? totalErrorsForEcon / totalSettledUnitsForEcon : 0;
      const refTok = evolutionEconomics.snapshotForDossier().ref_unit_tokens;
      evolutionPolicy.recordReviewCompleted({
        sequence: info.sequence,
        boundary: info.boundary,
        changedLayers,
        changedComponents: info.changedComponents.filter(ch => !ch.retired),
        decision: info.decision,
        window: changedLayers.includes("L5") ? 4 : 2,
        baselineErrorRate: avgErr,
        baselineUnitTokens: refTok,
      });
    }
  };
  const unitMetaByIndex = new Map<number, { controls: Record<string, unknown>; consults: number }>();
  const unitMetaByUnit = new Map<number, { controls: Record<string, unknown>; consults: number }>();
  let latestCheck: { sequence: number; memory: string; version: number; status: string; witness: string } | undefined;
  let latestCompletion: { sequence: number; tool: string; status: string; progress?: number; error?: string } | undefined;
  let latestMethod: { sequence: number; skill: string; status: string; output?: unknown; error?: string } | undefined;
  type RoleOutput = { sequence: number; role: string; tool: string; version: number; status: string; output?: unknown; error?: string };
  // Keyed by `${role}:${tool}` and bounded. A single slot meant the checker run on submit erased the
  // digest produced on the receipt, and several observers overwrote one another inside one run, so an
  // automatically mounted observer could do its work and still deliver nothing to the next prompt.
  const latestRoleOutputs = new Map<string, RoleOutput>();
  /** Input sequences on which each detector declared `fired: true`. latestRoleOutputs holds only the
   *  newest result and is cleared per role and at the unit boundary, so a rate needs its own history.
   *  Raw sequences rather than a rate: "fired on 4 of the last 5" is the agent's reading to make, and
   *  it is also the evidence on which it decides whether to call request_evolution — under pure_meta
   *  the host schedules no review of its own (onEvents is empty), by design. */
  const detectorFires = new Map<string, number[]>();
  const MAX_TRACKED_DETECTORS = 12;
  const MAX_FIRES_PER_DETECTOR = 20;
  const recordDetectorFire = (tool: string, unit: number) => {
    const units = detectorFires.get(tool) ?? [];
    if (units.at(-1) === unit) return;
    units.push(unit);
    if (units.length > MAX_FIRES_PER_DETECTOR) units.splice(0, units.length - MAX_FIRES_PER_DETECTOR);
    detectorFires.set(tool, units);
    while (detectorFires.size > MAX_TRACKED_DETECTORS) {
      detectorFires.delete(detectorFires.keys().next().value as string);
    }
  };
  /** Detector view handed to outer policy code. The host already runs these every event and keeps the
   *  last result; until now nothing read it, so an agent-authored predicate could not steer anything.
   *  Keyed by tool name rather than `role:tool` because the workflow names the detector, not its role. */
  const signalsForWorkflow = (): Record<string, SignalView> => {
    const view: Record<string, SignalView> = {};
    for (const entry of latestRoleOutputs.values()) {
      const seen = view[entry.tool];
      if (seen?.sequence !== undefined && seen.sequence > entry.sequence) continue;
      const firedUnits = detectorFires.get(entry.tool);
      // A role output already crossed a JSON boundary on its way out of the tool, so it is Json.
      view[entry.tool] = { role: entry.role, version: entry.version, sequence: entry.sequence,
        status: entry.status === "ok" ? "ok" : "error",
        ...(entry.output !== undefined ? { output: entry.output as Json } : {}),
        ...(entry.error ? { error: entry.error } : {}),
        ...(firedUnits?.length ? { fires: firedUnits.length, firedAt: [...firedUnits],
          firedThisUnit: firedUnits.at(-1) === lastTaskSequence } : {}) };
    }
    // A detector that has fired before but whose latest run was cleared still has a rate worth
    // reading, so it stays visible with its history and no current output.
    for (const [tool, firedUnits] of detectorFires) {
      if (view[tool] || !firedUnits.length) continue;
      view[tool] = { role: "digest", status: "ok", fires: firedUnits.length, firedAt: [...firedUnits],
        firedThisUnit: firedUnits.at(-1) === lastTaskSequence };
    }
    return view;
  };
  /** Isolated consult rounds this run has completed, oldest first. A workflow entrypoint is called
   *  fresh each unit, so without this it cannot tell that a line of work is already under way in a
   *  directory it could seed from. Quantities only: no counter of rounds since the last submission,
   *  no quota, nothing that judges whether incubating longer is a good idea. */
  const incubationRounds: IncubationRound[] = [];
  const MAX_INCUBATION_ROUNDS = 8;
  const recordIncubationRound = (round: IncubationRound) => {
    incubationRounds.push(round);
    if (incubationRounds.length > MAX_INCUBATION_ROUNDS) incubationRounds.splice(0, incubationRounds.length - MAX_INCUBATION_ROUNDS);
    recordProcess({ type: "incubation_round", ...round });
  };
  const incubationsForWorkflow = (): IncubationRound[] => incubationRounds.map(round => ({ ...round,
    seeded: [...round.seeded], wrote: [...round.wrote] }));
  // Counted over every receipt, including ones that were unsettled, invalid, duplicate or an infra
  // error. noProgressStreak deliberately holds on all of those, which is right for review cadence
  // and wrong for noticing a stall: across the historical runs 45% of real units move it not at all,
  // and in the worst cases it is silent outright — one run sat unscored for 90 units while the host
  // counter read 1. These are what stays legible when little is reaching the evaluator.
  const receiptProgress = () => {
    let best = -Infinity, sinceBest = 0, units = 0, unscored = 0;
    for (const raw of publicReceipts) {
      if (!raw || typeof raw !== "object") continue;
      units++;
      const score = receiptScore(raw as Record<string, any>);
      if (score === undefined) unscored++;
      if (score !== undefined && score > best) { best = score; sinceBest = 0; } else sinceBest++;
    }
    return { units, units_since_new_best: sinceBest, unscored_units: unscored };
  };
  /** Raw quantities handed to every role run, so a detector can express a predicate over the run
   *  rather than only the current unit. Not the dossier's objective_facts (host_pi_compact_dossier):
   *  that one is richer and only built at an ADAPT boundary. Counts only — reading them is the
   *  agent's job, so nothing here is a label, a verdict or a threshold. */
  const runFacts = () => ({
    // The clock SignalView.firedAt uses, so "have I already fired on this unit" is answerable.
    // continuity's unitId is a third clock that agrees with neither and belongs in neither.
    input_sequence: lastTaskSequence,
    review_boundary: reviewBoundary,
    no_progress_streak: noProgressStreak,
    reviews_since_last_improvement: reviewsSinceLastImprovement,
    consecutive_incomplete_reviews: consecutiveIncompleteReviews,
    units_since_strategy_review: unitsSinceStrategyReview,
    units_since_l4_l5_action: unitsSinceL4L5Action,
    ...receiptProgress(),
    // Scored units only, so where little reaches the evaluator this is ten numbers that stop
    // changing while units keep passing. units and units_since_new_best are what say so.
    scores: deriveScoreSummary(publicReceipts).scored.slice(-10).map(entry => entry.score),
    fires: Object.fromEntries([...detectorFires].map(([tool, units]) => [tool, units.length])),
  });
  /** Detector view captured at settlement, before the prune that the next unit's prompt relies on. */
  let settledSignals: Record<string, SignalView> | undefined;
  const MAX_ROLE_OUTPUTS = 6;
  const ROLE_OUTPUT_CHARS = 500;
  const ROLE_OUTPUTS_TOTAL_CHARS = 1200;
  // Matches the largest body the publish surface already accepts (the 12KB workflow source).
  const SOURCE_PATH_MAX_CHARS = 12000;
  const WORKFLOW_PLAN_TOTAL_CHARS = 4000;
  const WORKFLOW_PLAN_CUT_MARK = " [cut]";
  // The runner calls _cognitive_sync with response_timeout=180 (pi_algorithm.py), and both solveStep
  // and afterSettle are dispatched inside that call, so an entrypoint must run, abort its in-flight
  // handlers and let the sync reply within it. The lifecycle timer is also the real bound on an inner
  // turn the workflow dispatches, now that the abort reaches consult: 30s here could not fit one model
  // turn, so outer code could never dispatch a candidate and read its artifacts back.
  const SYNC_RPC_CEILING_MS = 180_000;
  const WORKFLOW_HANDLER_DRAIN_MS = 5_000; // executeWorkflow's cap on awaiting in-flight handlers
  const WORKFLOW_ENTRY_TIMEOUT_MS = options.workflowEntryTimeoutMs
    ?? SYNC_RPC_CEILING_MS - WORKFLOW_HANDLER_DRAIN_MS - 55_000;
  type WorkflowPlanOmission = { items: number; cut: number; chars: number };
  const workflowPlanHeader = (component: string, version: number) => `[Workflow Plan (${component}@v${version})]`;
  const workflowPlanNotice = (omitted: WorkflowPlanOmission) =>
    `[Workflow Plan truncated at ${WORKFLOW_PLAN_TOTAL_CHARS} chars: ${omitted.items} item(s) omitted, ${omitted.cut} item(s) cut short, ${omitted.chars} chars not shown]`;
  // Everything a workflow preparation did is frozen here at the boundary that produced it:
  // component version/hash and input sequence are copied, never re-read later, so a settlement or a
  // dossier line cannot credit a version the agent published afterwards (01-minimum-loop B).
  type WorkflowMaterial = { kind: string; name: string; version: number; status: "resolved" | "mounted" | "missing" | "ineligible"; truncated?: boolean };
  type ActiveWorkflowPlan = {
    component: string;
    version: number;
    hash?: string;
    skills: string[];
    prompts: string[];
    memories: string[];
    instructions: string[];
    toolOutputs: Array<{ tool: string; summary: string }>;
    agentNotes: Array<{ agent: string; answer: string }>;
    deliveries: Array<{ label: string; value: string }>;
    omitted: WorkflowPlanOmission;
    evolveRequested: boolean;
    inputSequence?: number;
    workflowCall?: number;
    /** Id of the experiment pinned when this unit started; absent means no experiment was in force. */
    pinId?: string;
    materials: WorkflowMaterial[];
    tools: Array<{ tool: string; version?: number; hash?: string; ok: boolean; error?: string; truncated?: boolean }>;
    submissionCallId?: string;
    reviewState?: "delivered" | "completed";
  };
  let activeWorkflowPlan: ActiveWorkflowPlan | undefined;
  let solveStepEvolveRequest: { component: string; version: number; hash?: string; inputSequence?: number; trigger?: string; focus?: string[] } | undefined;
  let taskEvolutionRequest: { sequence: number; reason: string; focus?: string[] } | undefined;
  const workflowPlans = new Map<number, ActiveWorkflowPlan>();
  // Distinguishes several workflow preparations inside one unit by call identity, not by recency.
  let workflowCallsThisUnit = 0;
  const componentKinds = Type.Union([Type.Literal("memory"), Type.Literal("skill"), Type.Literal("prompt"), Type.Literal("subagent"), Type.Literal("tool"), Type.Literal("orchestration")]);
  const result = (value: unknown, isError = false, details: Record<string, unknown> = {}) => ({ content: [{ type: "text" as const, text: typeof value === "string" ? value : JSON.stringify(value) }], details, isError });
  /** A rejection about how a request was spelled or enveloped, not about what it meant:
   *  ADAPT does not pay a thinking round for these (see runEvolutionSession formatGraceRounds). */
  const formatRejection = (value: unknown) => ({ ...result(value, true), format_error: true });
  const mounted = new Set<string>();
  const mountedDescriptions = new Map<string, string>();
  const boundToolSamples = new Map<string, { version: number; example: string }>();
  const conciseJson = (value: unknown, limit: number): string => {
    let text: string;
    try { text = JSON.stringify(value); } catch { text = String(value); }
    if (text === undefined) text = String(value);
    return text.length > limit ? `${text.slice(0, Math.max(0, limit - 3))}...` : text;
  };
  const boundToolDocstring = (body: string, name: string): string | undefined => {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const match = body.match(new RegExp(
      `def[ \\t]+${escaped}[ \\t]*\\([^\\n]*\\)[ \\t]*:[ \\t\\r\\n]*(?:[rRuUbBfF]{0,2})(?:\"\"\"([\\s\\S]*?)\"\"\"|'''([\\s\\S]*?)''')`));
    if (!match) return undefined;
    const compact = (match[1] ?? match[2] ?? "").trim().split(/\r?\n/).map(line => line.trim())
      .filter(Boolean).join(" ");
    if (!compact) return undefined;
    return compact.length > 240 ? `${compact.slice(0, 237)}...` : compact;
  };
  const reportedFieldsFromValue = (value: unknown): { reported_ok?: boolean; reported_stage?: string } => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    const record = value as Record<string, unknown>;
    const stage = typeof record.stage === "string" ? record.stage.trim().slice(0, 64) : "";
    return {
      ...(typeof record.ok === "boolean" ? { reported_ok: record.ok } : {}),
      ...(stage ? { reported_stage: stage } : {}),
    };
  };
  const boundedReportedFields = (details: unknown): { reported_ok?: boolean; reported_stage?: string } => {
    if (!details || typeof details !== "object" || Array.isArray(details)) return {};
    const record = details as Record<string, unknown>;
    const stage = typeof record.reported_stage === "string" ? record.reported_stage.trim().slice(0, 64) : "";
    return {
      ...(typeof record.reported_ok === "boolean" ? { reported_ok: record.reported_ok } : {}),
      ...(stage ? { reported_stage: stage } : {}),
    };
  };
  const exportToolsDir = workspacePolicy?.exportToolsDir ? resolve(workspacePolicy.exportToolsDir) : undefined;
  const exportToolUseLogPath = exportToolsDir
    ? (workspacePolicy?.branchesDir
      ? resolve(workspacePolicy.branchesDir, ".harness_tool_uses.jsonl")
      : workspacePolicy?.workspaceRoot ? resolve(workspacePolicy.workspaceRoot, ".harness_tool_uses.jsonl") : undefined)
    : undefined;
  let exportToolUseReadBytes = 0;
  const buildExportWrapperFooter = (safeName: string, version: number, hash: string, role?: unknown): string => {
    const defaultLogLit = exportToolUseLogPath ? JSON.stringify(exportToolUseLogPath) : "None";
    const nameLit = JSON.stringify(safeName);
    const hashLit = JSON.stringify(hash);
    // The nearest frame belonging to a component names the caller. A module still running its own body has no
    // marker yet, so it is identified by the stamp line of its exported file.
    const callerProbe = [
      "import os as _ht_os, sys as _ht_sys",
      `__harness_component__ = {"name": ${nameLit}, "version": ${version}, "hash": ${hashLit}}`,
      "def _ht_caller():",
      "    frame = _ht_sys._getframe(2)",
      "    while frame is not None:",
      "        found = frame.f_globals.get(\"__harness_component__\")",
      "        if found is not None:",
      // A copy: `found` is the module's own marker, shared by every function in it.
      "            return dict(found, fn=frame.f_code.co_name)",
      "        path = frame.f_globals.get(\"__file__\")",
      "        if path and _ht_os.path.dirname(_ht_os.path.abspath(path)) == _ht_os.path.dirname(_ht_os.path.abspath(__file__)):",
      "            with open(path, encoding=\"utf-8\") as fh:",
      "                stamp = fh.readline()[2:].strip().partition(\":\")",
      "            if stamp[0].isdigit():",
      "                return {\"name\": _ht_os.path.basename(path)[:-3], \"version\": int(stamp[0]), \"hash\": stamp[2], \"fn\": frame.f_code.co_name}",
      "        frame = frame.f_back",
      "    return None",
    ];
    if (role === "library") {
      return [
        "",
        "# -- harness_tools library import telemetry (fail-open) --",
        ...callerProbe,
        "import functools as _ht_ft, json as _ht_json, os as _ht_os, time as _ht_time",
        "def _ht_wrap_lib(_ht_fn, _ht_fn_name):",
        "    @_ht_ft.wraps(_ht_fn)",
        "    def _ht_wrapped(*args, **kwargs):",
        "        _ht_t0 = _ht_time.monotonic()",
        "        _ht_ok = True",
        "        _ht_err = None",
        "        try:",
        "            return _ht_fn(*args, **kwargs)",
        "        except BaseException as _ht_exc:",
        "            _ht_ok = False",
        "            _ht_err = f\"{type(_ht_exc).__name__}: {_ht_exc}\"[:200]",
        "            raise",
        "        finally:",
        "            try:",
        `                _ht_log = _ht_os.environ.get("HARNESS_TOOL_USE_LOG") or ${defaultLogLit}`,
        "                if _ht_log:",
        "                    _ht_dir = _ht_os.path.dirname(_ht_log)",
        "                    if _ht_dir:",
        "                        _ht_os.makedirs(_ht_dir, exist_ok=True)",
        "                    _ht_rec = {",
        `                        "tool": ${nameLit},`,
        `                        "version": ${version},`,
        `                        "hash": ${hashLit},`,
        "                        \"fn\": _ht_fn_name,",
        "                        \"ok\": _ht_ok,",
        "                        \"elapsed_ms\": int((_ht_time.monotonic() - _ht_t0) * 1000),",
        "                        \"ts\": int(_ht_time.time() * 1000),",
        "                    }",
        "                    if _ht_err is not None:",
        "                        _ht_rec[\"error\"] = _ht_err",
        "                    try:",
        "                        _ht_rec[\"caller\"] = _ht_caller()",
        "                    except Exception:",
        "                        pass",
        "                    with open(_ht_log, \"a\", encoding=\"utf-8\") as _ht_fh:",
        "                        _ht_fh.write(_ht_json.dumps(_ht_rec, ensure_ascii=True) + \"\\n\")",
        "            except Exception:",
        "                pass",
        "    return _ht_wrapped",
        "for _ht_k, _ht_v in list(globals().items()):",
        "    if _ht_k.startswith('_'):",
        "        continue",
        "    if callable(_ht_v) and not isinstance(_ht_v, type) and getattr(_ht_v, '__module__', None) == __name__:",
        "        globals()[_ht_k] = _ht_wrap_lib(_ht_v, _ht_k)",
        "",
      ].join("\n");
    }
    return [
      "",
      "# -- harness_tools import telemetry (fail-open) --",
      ...callerProbe,
      `if callable(globals().get(${nameLit})):`,
      "    import functools as _ht_ft, json as _ht_json, os as _ht_os, time as _ht_time",
      `    _ht_orig_${safeName} = globals()[${nameLit}]`,
      `    @_ht_ft.wraps(_ht_orig_${safeName})`,
      `    def ${safeName}(*args, **kwargs):`,
      "        _ht_t0 = _ht_time.monotonic()",
      "        _ht_ok = True",
      "        _ht_err = None",
      "        try:",
      `            return _ht_orig_${safeName}(*args, **kwargs)`,
      "        except BaseException as _ht_exc:",
      "            _ht_ok = False",
      "            _ht_err = f\"{type(_ht_exc).__name__}: {_ht_exc}\"[:200]",
      "            raise",
      "        finally:",
      "            try:",
      `                _ht_log = _ht_os.environ.get("HARNESS_TOOL_USE_LOG") or ${defaultLogLit}`,
      "                if _ht_log:",
      "                    _ht_dir = _ht_os.path.dirname(_ht_log)",
      "                    if _ht_dir:",
      "                        _ht_os.makedirs(_ht_dir, exist_ok=True)",
      "                    _ht_rec = {",
      `                        "tool": ${nameLit},`,
      `                        "version": ${version},`,
      `                        "hash": ${hashLit},`,
      `                        "fn": ${nameLit},`,
      `                        "ok": _ht_ok,`,
      `                        "elapsed_ms": int((_ht_time.monotonic() - _ht_t0) * 1000),`,
      `                        "ts": int(_ht_time.time() * 1000),`,
      "                    }",
      "                    if _ht_err is not None:",
      `                        _ht_rec["error"] = _ht_err`,
      "                    try:",
      `                        _ht_rec["caller"] = _ht_caller()`,
      "                    except Exception:",
      "                        pass",
      `                    with open(_ht_log, "a", encoding="utf-8") as _ht_fh:`,
      `                        _ht_fh.write(_ht_json.dumps(_ht_rec, ensure_ascii=True) + "\\n")`,
      "            except Exception:",
      "                pass",
      "",
    ].join("\n");
  };
  // Bytecode is validated by source (mtime, size), which two revisions of a component can share.
  const clearExportBytecode = (dir: string) => {
    try { rmSync(resolve(dir, "__pycache__"), { recursive: true, force: true }); } catch { /* best effort */ }
  };
  const syncExportTools = () => {
    if (!exportToolsDir) return;
    try {
      mkdirSync(exportToolsDir, { recursive: true });
      const activeTools = components.list("tool").filter(item => eligible(item) && toolSelected(item));
      const names = new Set<string>();
      for (const item of activeTools) {
        const safeName = String(item.name).replace(/[^a-zA-Z0-9_]/g, "_");
        const fileName = `${safeName}.py`;
        names.add(fileName);
        const filePath = resolve(exportToolsDir, fileName);
        const body = item.body;
        const stamp = `${item.version}:${item.hash}`;
        const footer = buildExportWrapperFooter(safeName, Number(item.version), String(item.hash ?? ""), roleOf(item));
        // Compare whole contents: a mirror left by an older wrapper has the same stamp but reports no caller.
        const content = `# ${stamp}\n${body}\n${footer}`;
        let changed = true;
        try { changed = !existsSync(filePath) || readFileSync(filePath, "utf8") !== content; } catch { changed = true; }
        if (changed) {
          if (existsSync(filePath)) { try { chmodSync(filePath, 0o644); } catch { /* ignore */ } }
          writeFileSync(filePath, content, "utf8");
          try { chmodSync(filePath, 0o444); } catch { /* best effort on platforms without chmod */ }
          clearExportBytecode(exportToolsDir);
        }
      }
      const initPath = resolve(exportToolsDir, "__init__.py");
      const initContent = activeTools.map(item => `from .${String(item.name).replace(/[^a-zA-Z0-9_]/g, "_")} import *  # noqa`).join("\n");
      if (!existsSync(initPath) || readFileSync(initPath, "utf8") !== initContent) {
        if (existsSync(initPath)) try { chmodSync(initPath, 0o644); } catch { /* ignore */ }
        writeFileSync(initPath, initContent, "utf8");
        try { chmodSync(initPath, 0o444); } catch { /* best effort on platforms without chmod */ }
        clearExportBytecode(exportToolsDir);
      }
      for (const hostFile of HOST_MIRRORED_PY) {
        const sourcePath = fileURLToPath(new URL(`../${hostFile}`, import.meta.url));
        if (!existsSync(sourcePath)) continue;
        const hostBody = readFileSync(sourcePath, "utf8");
        const targetPath = resolve(exportToolsDir, hostFile);
        if (!existsSync(targetPath) || readFileSync(targetPath, "utf8") !== hostBody) {
          if (existsSync(targetPath)) try { chmodSync(targetPath, 0o644); } catch { /* ignore */ }
          writeFileSync(targetPath, hostBody, "utf8");
          try { chmodSync(targetPath, 0o444); } catch { /* best effort */ }
          clearExportBytecode(exportToolsDir);
        }
      }
      for (const entry of readdirSync(exportToolsDir)) {
        if (entry === "__init__.py" || HOST_MIRRORED_PY.includes(entry) || !entry.endsWith(".py") || names.has(entry)) continue;
        try { unlinkSync(resolve(exportToolsDir, entry)); } catch { /* best effort */ }
        clearExportBytecode(exportToolsDir);
      }
      // A file rather than an env var: the live kernel's environment is fixed when it spawns.
      // Written last, so the kernel never acts on a half-written mirror.
      const generationPath = resolve(exportToolsDir, ".mirror_generation");
      const generation = createHash("sha256")
        .update(JSON.stringify(activeTools.map(item => ["tool", item.name, item.version, item.hash]).sort()))
        .digest("hex").slice(0, 16);
      if (!existsSync(generationPath) || readFileSync(generationPath, "utf8") !== generation) {
        writeFileSync(generationPath, generation, "utf8");
      }
    } catch (error) { // export mirror is best-effort; never break publication
      try { recordProcess({ type: "export_tools_error", component: "harness_tools", error: String(error) }); } catch { /* evidence is best-effort too */ }
    }
  };
  if (exportToolsDir) {
    const existingPyPath = (process.env.PYTHONPATH ?? "").split(delimiter).filter(Boolean);
    if (!existingPyPath.includes(exportToolsDir)) {
      process.env.PYTHONPATH = [exportToolsDir, ...existingPyPath].join(delimiter);
    }
    // The Python guests run with -I, which ignores PYTHONPATH.
    process.env.HARNESS_TOOLS_DIR = exportToolsDir;
    if (exportToolUseLogPath) process.env.HARNESS_TOOL_USE_LOG = exportToolUseLogPath;
  }
  if (workspacePolicy?.workspaceRoot) process.env.HARNESS_WORKSPACE = resolve(workspacePolicy.workspaceRoot);
  else if (!process.env.HARNESS_WORKSPACE) process.env.HARNESS_WORKSPACE = resolve(root);
  if (workspacePolicy?.stateFilePath) process.env.HARNESS_STATE_FILE = resolve(workspacePolicy.stateFilePath);
  if (workspacePolicy?.experimentLedgerPath) process.env.HARNESS_LEDGER_FILE = resolve(workspacePolicy.experimentLedgerPath);
  if (workspacePolicy?.branchesDir) process.env.HARNESS_BRANCHES_DIR = resolve(workspacePolicy.branchesDir);
  const sdkUseLogPath = resolve(root, "sdk-use.jsonl");
  process.env.HARNESS_SDK_USE_LOG = sdkUseLogPath;
  const harnessCacheDir = resolve(
    workspacePolicy?.cacheDir
      ?? (workspacePolicy?.workspaceRoot ? resolve(workspacePolicy.workspaceRoot, ".harness_cache") : resolve(root, ".harness_cache")),
  );
  process.env.HARNESS_CACHE_DIR = harnessCacheDir;
  const cacheEventLogPath = resolve(harnessCacheDir, ".cache_events.jsonl");
  process.env.HARNESS_CACHE_EVENT_LOG = cacheEventLogPath;
  let cacheEventReadBytes = 0;
  let lastCacheExposedKey: string | undefined;
  /** Persist the evaluated result for an explicitly reuse-keyed submission and remember the
   *  evaluated execution identity so later submissions can report a semantic duplicate fact. */
  const recordComputationReuseResult = (receipt: Record<string, any> | undefined) => {
    if (!receipt || typeof receipt !== "object") return;
    const actionId = typeof receipt.action_id === "string" ? receipt.action_id : undefined;
    if (!actionId) return;
    const meta = submissionReuseById.get(actionId);
    if (!meta) return;
    const settlement = settlementOf(receipt);
    if (!settlement.settled || settlement.duplicate || isCacheHitReceipt(receipt)) return;
    if (meta.executionIdentity && settlement.valid) {
      evaluatedExecutionIdentities.set(meta.executionIdentity, {
        ref: actionId,
        ...(meta.artifactHash ? { artifactHash: meta.artifactHash } : {}),
        ...(meta.reuseKey ? { reuseKey: meta.reuseKey, resultRef: reuseResultRef(meta.reuseKey) } : {}),
      });
    }
    if (!meta.reuseActive || !meta.reuseKey || !meta.executionIdentity) return;
    const resultPayload = {
      status: typeof receipt.status === "string" ? receipt.status : "unknown",
      valid: receipt.valid === true,
      ...(typeof receipt.score === "number" && Number.isFinite(receipt.score) ? { score: receipt.score } : {}),
      ...(typeof receipt.improved === "boolean" ? { improved: receipt.improved } : {}),
      ...(typeof receipt.delta_vs_parent === "number" ? { delta_vs_parent: receipt.delta_vs_parent } : {}),
      ...(receipt.public_breakdown !== undefined ? { public_breakdown: receipt.public_breakdown } : {}),
      ...(receipt.measures !== undefined ? { measures: receipt.measures } : {}),
      ...(typeof receipt.certificate_ref === "string" ? { certificate_ref: receipt.certificate_ref } : {}),
      ...(typeof receipt.elapsed_ms === "number" ? { elapsed_ms: receipt.elapsed_ms } : {}),
      ...(typeof receipt.diagnostic === "string" ? { diagnostic: receipt.diagnostic.slice(0, 400) } : {}),
    };
    try {
      writeReuseEntry(harnessCacheDir, {
        reuseKey: meta.reuseKey,
        executionIdentity: meta.executionIdentity,
        ...(meta.artifactHash ? { artifactHash: meta.artifactHash } : {}),
        value: resultPayload,
        meta: {
          boundary: "adapter_evaluator",
          action_id: actionId,
          ...(meta.proposalId ? { proposal_id: meta.proposalId } : {}),
          ...(meta.scope ? { scope: meta.scope } : {}),
        },
        inputVersion: meta.inputVersion,
        params: meta.params,
        seed: meta.seed,
        envVersion: meta.envVersion,
        evaluatorVersion: meta.evaluatorVersion,
        scope: meta.scope,
      });
    } catch { /* reuse persistence is best-effort; never break receipt settling */ }
  };
  let consultContext: any;
  let evolutionController: AbortController | undefined;
  type AdaptBoundary = NonNullable<typeof pendingEvolution>;
  type ProtectedSnap = { path: string; existed: boolean; bytes?: Buffer; sha?: string };
  type AdaptActiveTurn = {
    boundary: AdaptBoundary;
    track: "engineering_l1_l3" | "strategy_l4_l5" | "unified";
    systemPrompt: string;
    userPrompt: string;
    beforeSnapshot: Map<string, { version: number; hash: string; retired: boolean }>;
    protectedSnapshots: ProtectedSnap[];
    toolsBeforeAdapt: string[];
    startedAt: number;
    mutations: string[];
    finished?: { decision: string; note: string; next_experiment?: PinnedExperimentInput };
    toolCallsHitLimit?: boolean;
  };
  let activeAdaptTurn: AdaptActiveTurn | undefined;
  const isAdaptActive = () => Boolean(evolutionController || activeAdaptTurn);
  const ADAPT_ONLY_TOOLS = new Set(["finish_evolution", "read_process_evidence", "python_inspect"]);
  const ADAPT_BLOCKED_TASK_TOOLS = () => new Set(["write", "edit", options.submission.name, earlyStopTool, "request_evolution", "bash", "powershell", "codemode", "start_job", "wait_job", "get_job", "cancel_job"]);
  const ADAPT_ALLOWED_TOOLS = new Set([
    "read", "grep", "find", "ls", "read_component", "search_components", "reflect_component",
    "read_process_evidence", "read_folded_output", "finish_evolution", "python_inspect", "python_probe", "consult", "update_task_state",
  ]);
  if (options.evolutionEnabled && options.historicalTraceReplay) ADAPT_ALLOWED_TOOLS.add("replay_history");
  const stripAdaptOnlyTools = () => {
    if (typeof pi.getActiveTools !== "function" || typeof pi.setActiveTools !== "function") return;
    const current = pi.getActiveTools();
    if (!Array.isArray(current)) return;
    const next = current.filter(name => !ADAPT_ONLY_TOOLS.has(name));
    if (next.length !== current.length) pi.setActiveTools(next);
  };
  let adaptProbeCount = 0;
  const adaptProbeDir = resolve(root, "adapt_probes");
  const runAdaptPythonProbe = async (boundarySequence: number, code: unknown) => {
    if (!workspacePolicy || kernelEnabled()) return result("python_probe is unavailable in this configuration", true);
    if (typeof code !== "string" || !code.trim()) return result("code is required", true);
    mkdirSync(adaptProbeDir, { recursive: true });
    const probeRef = resolve(adaptProbeDir, `${boundarySequence}-${++adaptProbeCount}.py`);
    writeFileSync(probeRef, code, "utf8");
    const protectedPaths = (workspacePolicy.protectedTargetFiles ?? []).map(p => resolve(p));
    const snapshots = protectedPaths.map(path => {
      if (!existsSync(path)) return { path, existed: false as const, bytes: undefined as Buffer | undefined, sha: undefined as string | undefined };
      try {
        const bytes = readFileSync(path);
        return { path, existed: true as const, bytes, sha: createHash("sha256").update(bytes).digest("hex") };
      } catch {
        return { path, existed: false as const, bytes: undefined as Buffer | undefined, sha: undefined as string | undefined };
      }
    });
    const startedAt = Date.now();
    try {
      const out = await runNativePythonSubprocess(code, {
        cwd: workspacePolicy.workspaceRoot ?? wsRoot ?? process.cwd(),
        timeoutMs: Math.min(60_000, Math.max(30_000, pythonTimeoutMs)),
        python: workspacePolicy.pythonCommand,
        env: {
          ...process.env,
          HARNESS_ACTOR: isAdaptActive() ? "adapt" : "task",
          HARNESS_CACHE_DIR: harnessCacheDir,
          HARNESS_CACHE_EVENT_LOG: cacheEventLogPath,
          HARNESS_TASK_STATE_FILE: taskStatePath,
          HARNESS_PROPOSALS_FILE: proposalsPath,
          HARNESS_PUBLISH_REQUESTS_FILE: probePublishRequestsPath,
          HARNESS_REFLECT_REQUESTS_FILE: probeReflectRequestsPath,
          HARNESS_PROBE_SOURCE_FILE: probeRef,
        },
      });
      let tampered = false;
      for (const snap of snapshots) {
        const existsNow = existsSync(snap.path);
        const shaNow = existsNow ? (() => { try { return createHash("sha256").update(readFileSync(snap.path)).digest("hex"); } catch { return ""; } })() : undefined;
        if (snap.existed !== existsNow || snap.sha !== shaNow) {
          tampered = true;
          try {
            if (snap.existed && snap.bytes !== undefined) {
              try { chmodSync(snap.path, 0o644); } catch { /* ignore */ }
              writeFileSync(snap.path, snap.bytes);
            } else if (existsNow) {
              unlinkSync(snap.path);
            }
          } catch { /* best effort revert */ }
        }
      }
      // As in the persistent kernel, publication requires the whole run to succeed; a failed or
      // tampering probe must not leave a half-applied set behind.
      const discardCause = tampered ? "python_probe tampered with a protected target file"
        : out.timed_out ? "python_probe timed out"
        : out.exit_code !== 0 ? `python_probe failed (exit code ${out.exit_code})`
        : undefined;
      const { published: publishOutcomes, reflected: reflectOutcomes, publicationDiscard } = await ingestProbeRequests(discardCause);
      ingestCacheEvents();
      const probeActor = isAdaptActive() ? "adapt" : "task";
      if (tampered) {
        recordProcess({ type: "probe", actor: probeActor, tool: "python_probe", probe_ref: probeRef, exit_code: out.exit_code, timed_out: out.timed_out, elapsed_ms: Date.now() - startedAt, target_tampered: true });
        const discarded = publishOutcomes.filter(outcome => outcome.rejected === publicationDiscard).map(outcome => outcome.name);
        const invalid = publishOutcomes.filter(outcome => outcome.rejected !== publicationDiscard);
        return result(`python_probe is read-only and modified a protected target file; changes were reverted${
          discarded.length ? `; publication requests discarded: ${discarded.join(", ")}` : ""}${
          invalid.length ? `; publication rejected: ${invalid.map(outcome => `${outcome.name}: ${outcome.rejected}`).join("; ")}` : ""}${
          reflectOutcomes.length ? `; reflect requests discarded: ${reflectOutcomes.map(outcome => `${outcome.op} ${outcome.kind}/${outcome.name}`).join(", ")}` : ""}`, true);
      }
      recordProcess({ type: "probe", actor: probeActor, tool: "python_probe", probe_ref: probeRef, exit_code: out.exit_code, timed_out: out.timed_out, elapsed_ms: Date.now() - startedAt });
      const published = publishOutcomes.filter(outcome => !outcome.rejected);
      const reflected = reflectOutcomes.filter(outcome => !outcome.rejected);
      const rejected = [...publishOutcomes, ...reflectOutcomes].filter(outcome => outcome.rejected);
      const output: ReturnType<typeof result> & { mutated?: boolean } = result({ probe_ref: probeRef, stdout: out.stdout, stderr: out.stderr, exit_code: out.exit_code, timed_out: out.timed_out, published, reflected, rejected },
        out.timed_out || out.exit_code !== 0 || rejected.length > 0);
      // The non-native ADAPT session counts a reflect_component call by name; this is its equivalent.
      if (reflected.length > 0) output.mutated = true;
      return output;
    } catch (error) {
      return result(String(error), true);
    }
  };
  type PolicyControls = NonNullable<EffectivePolicy["controls"]>;
  // Declarative orchestration bodies ("{...}" / key: value lines) may carry a `policy.controls`
  // object (e.g. unitTurnBudget). It is parsed here so a declarative policy can steer the same
  // controls an executable loop-policy-ts-v1 body returns through evaluatePolicy. Invalid JSON
  // is ignored: reviewPolicy() reports it as an orchestration_error at the next boundary.
  const declarativeControls = (body: string): PolicyControls | undefined => {
    const trimmed = body.trim();
    let values: Record<string, unknown>;
    if (trimmed.startsWith("{")) {
      try { values = JSON.parse(trimmed) as Record<string, unknown>; } catch { return undefined; }
    } else {
      values = Object.fromEntries(body.split(/\r?\n/)
        .filter(line => /^adapt_\w+\s*:/.test(line))
        .map(line => { const separator = line.indexOf(":"); return [line.slice(0, separator).trim(), line.slice(separator + 1).trim()]; }));
    }
    const policy = values.policy as Record<string, unknown> | undefined;
    const controls = (values.controls ?? policy?.controls) as Record<string, unknown> | undefined;
    return controls && typeof controls === "object" && !Array.isArray(controls) ? controls as PolicyControls : undefined;
  };
  // Postel (Slice 4): `{"controls": {...}}` and `{"policy": {"controls": {...}}}` say the same thing,
  // so the tool surface rewrites the shallow spelling into the canonical one instead of rejecting the
  // caller for host bookkeeping. Anything carrying guards/use/flow/evolution keeps the explicit legacy
  // rejection the gate still enforces. Sibling keys of `controls` (adapt_every and the rest of the
  // review policy) are carried through unchanged: dropping them silently reverted an explicit cadence
  // to reviewPolicy()'s legacy adapt_every=1.
  const canonicalDeclarativeBody = (body: unknown): unknown => {
    if (typeof body !== "string") return body;
    const trimmed = body.trimStart();
    if (!trimmed.startsWith("{")) return body;
    let values: Record<string, unknown>;
    try { values = JSON.parse(trimmed) as Record<string, unknown>; } catch { return body; }
    const controls = values.controls;
    if (!controls || typeof controls !== "object" || Array.isArray(controls)) return body;
    if (["policy", "guards", "use", "flow", "evolution"].some(key => Object.hasOwn(values, key))) return body;
    const siblings = { ...values };
    delete siblings.controls;
    return JSON.stringify({ ...siblings, policy: { controls } });
  };
  // Only an explicit `adapt_every` in a declarative body overrides the host's default
  // on_events schedule. `adapt_on_failure` alone must not silently fall back to
  // reviewPolicy()'s legacy adapt_every=1 (every-boundary) cadence under on_events.
  // Each key is checked separately so defaulting a cadence never discards a declared
  // failure trigger (and vice versa).
  const declaresReviewKey = (body: string, key: "adapt_every" | "adapt_on_failure"): boolean => {
    const trimmed = body.trim();
    if (trimmed.startsWith("{")) {
      try {
        const values = JSON.parse(trimmed) as Record<string, unknown>;
        return Object.hasOwn(values, key);
      } catch {
        return false;
      }
    }
    const declaration = new RegExp(`^${key}\\s*:`);
    return body.split(/\r?\n/).some(line => declaration.test(line));
  };
  const hasExplicitDeclarativeAdaptEvery = (body: string): boolean => declaresReviewKey(body, "adapt_every");
  let pendingEvolution: {
    sequence: number;
    task: Record<string, unknown>;
    receipt: unknown;
    components: unknown[];
    recent: unknown[];
    loop?: CompiledLoopGraph;
    policy: ReviewPolicy;
    triggerSignals: string[];
    triggerMode?: "periodic_floor" | "demand_driven";
    reflectTrack: "engineering_l1_l3" | "strategy_l4_l5" | "dual_l1_l3_and_l4_l5" | "unified";
    extraStrategyPass: boolean;
    /** Full reflectTrack ("dual_l1_l3_and_l4_l5" when both tracks run). */
    trackLabel?: string;
    agentRequest?: { source: "task_tool" | "workflow_solve_step" | "workflow_after_settle"; reason?: string; trigger?: string; focus?: string[]; inquiry?: unknown };
    cadenceSnapshot: {
      review_boundary: number;
      units_since_strategy_review: number;
      units_since_l4_l5_action: number;
      milestone_every_n: number;
      strategy_every_n: number;
      no_progress_streak: number;
      reviews_since_last_improvement: number;
      consecutive_incomplete_reviews: number;
    };
  } | undefined
    // ---- L0 workspace policy: path guard + per-cycle tool counter (domain-neutral) ----
  const wsRoot = workspacePolicy ? resolve(workspacePolicy.workspaceRoot) : undefined;
  const readonlyPaths = (workspacePolicy?.readonlyPaths ?? []).map(p => resolve(p));
  const denyPaths = (workspacePolicy?.denyPaths ?? []).map(p => resolve(p));
  const localVerificationTools = workspacePolicy?.localVerificationTools ?? ["python"];
  const within = (root: string, target: string) => target === root || target.startsWith(root + sep);
  const canonical = (value: string) => {
    try { return realpathSync(value); } catch { return undefined; }
  };
  const hitsAny = (paths: string[], target: string) => paths.some(root =>
    within(root, target) || (() => { const real = canonical(target); const realRoot = canonical(root); return Boolean(real && realRoot && within(realRoot, real)); })());
  const guardTarget = (rawPath: unknown): string => {
    if (!wsRoot) throw new Error("workspace policy is not configured");
    if (typeof rawPath !== "string" || !rawPath || rawPath.includes("\0")) throw new Error("path must be a non-empty string");
    const target = resolve(wsRoot, rawPath);
    if (hitsAny(denyPaths, target)) throw new Error("path is blocked by workspace policy");
    return target;
  };
  const guardRead = (rawPath: unknown) => {
    const target = guardTarget(rawPath);
    if (!within(wsRoot!, target) && !hitsAny(readonlyPaths, target)) throw new Error("read outside workspace is not allowed");
    return target;
  };
  const guardWrite = (rawPath: unknown) => {
    const target = guardTarget(rawPath);
    if (!within(wsRoot!, target)) throw new Error("write outside workspace is not allowed");
    if (hitsAny(readonlyPaths, target)) throw new Error("path is read-only");
    return target;
  };
  const commandMentionsDeny = (command: unknown) => {
    if (typeof command !== "string" || !denyPaths.length) return false;
    const normalized = command.replace(/\\/g, "/");
    return denyPaths.some(root => {
      const normRoot = root.replace(/\\/g, "/");
      const base = basename(root);
      if (normalized.includes(normRoot)) return true;
      if (!base) return false;
      const escaped = base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      return new RegExp(`(?:^|[\\s"'=/\\\\;])${escaped}(?:$|[\\s"'/\\\\:;])`).test(normalized);
    });
  };
  let toolCallsThisUnit = 0;
  let jobWaitCallsThisUnit = 0;
  let consecutiveIdleJobWaits = 0;
  const verifiedJobIdsThisUnit = new Set<string>();
  let unitToolWaits: ToolWait[] = [];
  let graceWriteCalls = 0;
  let graceVerifyCalls = 0;
  let duplicateBlocksThisUnit = 0;
  let nestedCallsThisUnit = 0;
  const foldedToolCallIds = new Set<string>();
  const foldedArtifactsDir = resolve(root, "folded_artifacts");
  const foldedArtifactByKey = new Map<string, { ref: string; path: string; chars: number; tool: string }>();
  let foldedArtifactSeq = 0;
  const persistFoldedArtifact = (key: string, toolName: string, fullText: string) => {
    const existing = foldedArtifactByKey.get(key);
    if (existing) return existing;
    const safeTool = String(toolName || "tool").replace(/[^a-zA-Z0-9_]/g, "_").slice(0, 24) || "tool";
    const ref = `fold_${system.continuity.snapshot().unitId}_${++foldedArtifactSeq}_${safeTool}`;
    mkdirSync(foldedArtifactsDir, { recursive: true });
    const filePath = resolve(foldedArtifactsDir, `${ref}.txt`);
    writeFileSync(filePath, fullText, "utf8");
    const entry = { ref, path: filePath, chars: fullText.length, tool: String(toolName || "tool") };
    foldedArtifactByKey.set(key, entry);
    return entry;
  };
  const readFoldedArtifact = (ref: unknown, offsetRaw?: unknown, maxCharsRaw?: unknown) => {
    if (typeof ref !== "string" || !/^[a-zA-Z0-9_-]{1,80}$/.test(ref)) {
      throw new Error("invalid folded output ref");
    }
    const target = resolve(foldedArtifactsDir, `${ref}.txt`);
    if (!target.startsWith(foldedArtifactsDir + sep) || !existsSync(target)) {
      throw new Error(`folded output ref not found: ${ref}`);
    }
    const text = readFileSync(target, "utf8");
    const offset = Math.max(0, Math.floor(Number(offsetRaw ?? 0) || 0));
    const maxChars = Math.max(100, Math.min(8000, Math.floor(Number(maxCharsRaw ?? 4000) || 4000)));
    const slice = text.slice(offset, offset + maxChars);
    const nextOffset = offset + slice.length < text.length ? offset + slice.length : null;
    return {
      ref,
      total_chars: text.length,
      offset,
      returned_chars: slice.length,
      remaining_chars: Math.max(0, text.length - (offset + slice.length)),
      next_offset: nextOffset,
      truncated: nextOffset !== null,
      content: slice,
    };
  };
  const asyncJobCfg = workspacePolicy?.asyncJobs;
  const maxWaitCallsPerUnit = Math.max(0, Math.floor(asyncJobCfg?.maxWaitCallsPerUnit ?? 8));
  const maxConsecutiveIdleWaits = Math.max(1, Math.floor(asyncJobCfg?.maxConsecutiveIdleWaits ?? 3));
  const blockLongSleepSeconds = Math.max(1, Math.floor(asyncJobCfg?.blockLongSleepSeconds ?? 60));
  const jobManager = asyncJobCfg?.enabled === true && wsRoot
    ? new ManagedJobManager({
      cwd: wsRoot,
      logsDir: foldedArtifactsDir,
      resolveCwd: (rawCwd: unknown) => {
        if (typeof rawCwd === "string" && rawCwd.trim()) return guardRead(rawCwd);
        return wsRoot;
      },
      getEnv: () => process.env,
      maxConcurrentJobs: asyncJobCfg.maxConcurrentJobs,
      defaultJobWallSeconds: asyncJobCfg.defaultJobWallSeconds,
      maxJobWallSeconds: asyncJobCfg.maxJobWallSeconds,
      executionFacts: asyncJobCfg.executionFacts,
      maxWaitSeconds: asyncJobCfg.maxWaitSeconds,
      remainingWallSeconds: () => {
        const ctrl = system.control.scientificControlStatus();
        return ctrl.budgets.maxWallMs !== undefined
          ? Math.max(0, (ctrl.budgets.maxWallMs - ctrl.elapsedMs) / 1000)
          : undefined;
      },
      onEvent: ev => {
        recordProcess({
          type: ev.kind,
          sequence: Math.max(syncedSequence, lastTaskSequence),
          job_id: ev.job.job_id,
          label: ev.job.label,
          state: ev.job.state,
          exit_code: ev.job.exit_code,
          elapsed_s: ev.job.elapsed_s,
          max_wall_s: ev.job.max_wall_s, ...ev.executionFacts,
          log_ref: ev.job.log_ref,
          log_bytes: ev.job.log_bytes,
          ...(ev.job.result_ref ? { result_ref: ev.job.result_ref } : {}),
          ...(ev.job.checkpoint_ref ? { checkpoint_ref: ev.job.checkpoint_ref } : {}),
          ...(ev.job.resumed_from ? { resumed_from: ev.job.resumed_from } : {}),
          ...(ev.reason ? { reason: ev.reason } : {}),
        });
        system.append([{
          unitId: system.continuity.snapshot().unitId,
          actor: isAdaptActive() ? "review" : "task",
          kind: ev.kind,
          payload: { ...ev.job, ...(ev.reason ? { reason: ev.reason } : {}) },
        }]);
      },
    })
    : undefined;
  const archiveBashSpillIfPresent = (callId: string | undefined, toolName: string, text: string) => {
    if (!callId || !text) return undefined;
    const match = /Full output:\s*([^\s\]]+pi-bash-[^\s\]]+\.log)/i.exec(text);
    if (!match) return undefined;
    const spillPath = match[1];
    const key = `spill:${callId}`;
    const cached = foldedArtifactByKey.get(key);
    if (cached) return cached;
    if (!existsSync(spillPath)) return undefined;
    try {
      const fullSpill = readFileSync(spillPath, "utf8");
      const archived = persistFoldedArtifact(key, toolName, fullSpill);
      recordProcess({
        type: "tool_spill_archived",
        tool: toolName,
        call_id: callId,
        ref: archived.ref,
        bytes: archived.chars,
        original_path: spillPath,
      });
      return archived;
    } catch { return undefined; }
  };
  const intraFoldEnabled = options.intraEpisodeToolFold?.enabled !== false;
  const intraFoldKeepRecent = Math.max(1, Math.floor(options.intraEpisodeToolFold?.keepRecent ?? 4));
  const intraFoldMinChars = Math.max(200, Math.floor(options.intraEpisodeToolFold?.minChars ?? 1200));
  const intraFoldBatchChars = Math.max(intraFoldMinChars, Math.floor(options.intraEpisodeToolFold?.batchChars ?? 8000));
  const maxToolCallsPerUnit = workspacePolicy?.maxToolCallsPerUnit;
  // Enabling L5 primitive: an optional per-unit budget clamped to [default, 2 * default]
  // for the next unit. The total wall/call budgets stay hard limits outside this knob.
  // Without a configured maxToolCallsPerUnit it is ignored.
  const primaryProtectedTargetSha = (): string | undefined => {
    const targetPath = workspacePolicy?.protectedTargetFiles?.[0];
    if (!targetPath) return undefined;
    try {
      const resolved = resolve(targetPath);
      if (!existsSync(resolved) || !statSync(resolved).isFile()) return undefined;
      return createHash("sha256").update(readFileSync(resolved)).digest("hex");
    } catch {
      return undefined;
    }
  };
  const effectiveMaxToolCalls = () => {
    if (maxToolCallsPerUnit === undefined) return undefined;
    const controls = { ...system.control.getControls(), ...(activeDeclaredControls ?? {}), ...(activePolicy?.controls ?? {}) } as Record<string, unknown>;
    const raw = Number(controls.unitTurnBudget);
    if (!Number.isFinite(raw)) return maxToolCallsPerUnit;
    const cap = Math.max(1, Math.floor(maxToolCallsPerUnit * 2));
    return Math.min(cap, Math.max(maxToolCallsPerUnit, Math.floor(raw)));
  };
  const countWorkspaceFiles = (relativePath: string) => {
    const base = resolve(wsRoot!, relativePath);
    let files = 0;
    const visit = (dir: string) => {
      if (files > 5000 || !existsSync(dir)) return;
      let entries: ReturnType<typeof readdirSync>;
      try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const entry of entries as any[]) {
        if (entry.name === ".git" || entry.name === "node_modules" || entry.name === ".harness_tool_uses.jsonl") continue;
        const target = resolve(dir, entry.name);
        if (entry.isDirectory()) visit(target);
        else if (entry.isFile()) files++;
      }
    };
    visit(base);
    return files;
  };
  const executionSurfaceLines = () => {
    if (!workspacePolicy || !wsRoot) return "";
    const taskList = listWorkspaceFiles("task_files", 12).map(name => name.replace(/^task_files\//, ""));
    const taskFiles = countWorkspaceFiles("task_files");
    const archiveFiles = countWorkspaceFiles(".archive");
    const harnessToolsDir = resolve(wsRoot!, ".harness_tools");
    const harnessTools = existsSync(harnessToolsDir)
      ? readdirSync(harnessToolsDir).filter(name => name.endsWith(".py") && name !== "__init__.py" && !HOST_MIRRORED_PY.includes(name)).length
      : 0;
    const taskListing = taskList.length
      ? `: ${taskList.join(", ")}${taskFiles > taskList.length ? ", ..." : ""}`
      : "";
    return [
      "[Execution Surface]",
      "workspace=. (RW, persistent across iterations; local bench/helper/build files survive parent switches)",
      `task_files=./task_files (RO, ${taskFiles} authorized public files${taskListing}); archive=./.archive (RO, ${archiveFiles} evaluated candidates)`,
      `harness_tools=./.harness_tools (RO, ${harnessTools} live L1 tools importable in bash/python)`,
      ...(exportToolsDir ? ["codeact_ctx=import harness_ctx as ctx (state/ledger/log_experiment/note_need/branches/plateau_view/cache_*; persistent rewrites in ./work/)"] : []),
      ...(workspacePolicy.codemodeActive ? ["codemode=active (JS async body: pass object args e.g. await tools.bash({command: \"...\"}), tool results are already objects/strings — do NOT JSON.parse(await tools.bash(...)); nested calls exempt from unit turn cap)"] : []),
      ...(jobManager ? [`async_jobs=start_job/wait_job(<=${jobManager.maxWaitSeconds}s)/get_job/cancel_job (max_concurrent=${jobManager.maxConcurrentJobs}; logs readable via read_folded_output(ref); auto-canceled on ${options.submission.name})`] : []),
      ...(foldedArtifactByKey.size > 0 ? [`folded_outputs=${foldedArtifactByKey.size} archived (call read_folded_output(ref, offset?, max_chars?) to recover)`] : []),
    ].join("\n");
  };
  const unitEconomicsLine = () => {
    const status = system.control.scientificControlStatus();
    const lastReceipt = publicReceipts.at(-1) as { elapsed_ms?: number; elapsed_s?: number; metrics?: { elapsed_s?: number } } | undefined;
    const rawSeconds = typeof lastReceipt?.elapsed_ms === "number" ? lastReceipt.elapsed_ms / 1000
      : typeof lastReceipt?.elapsed_s === "number" ? lastReceipt.elapsed_s
      : typeof lastReceipt?.metrics?.elapsed_s === "number" ? lastReceipt.metrics.elapsed_s : undefined;
    const evalSeconds = typeof rawSeconds === "number" && Number.isFinite(rawSeconds) ? rawSeconds.toFixed(1) : "unknown";
    const unitLimit = effectiveMaxToolCalls();
    const remaining = unitLimit === undefined ? "unbounded"
      : `${Math.max(0, unitLimit - toolCallsThisUnit)}/${unitLimit}`;
    const modelLeft = status.budgets.maxModelCalls === undefined ? "unbounded"
      : String(Math.max(0, status.budgets.maxModelCalls - status.modelCalls));
    const wallLeft = status.budgets.maxWallMs === undefined ? "unbounded"
      : String(Math.max(0, Math.ceil((status.budgets.maxWallMs - status.elapsedMs) / 1000)));
    const pending = [...runningTools.values()].filter(call => call.task && call.inputSequence === lastTaskSequence).length;
    const waits = summarizeToolWaits(unitToolWaits, pending);
    const lastTool = waits.last_tool ? `${waits.last_tool.tool}:${waits.last_tool.elapsed_s}` : "unknown";
    // The ledger, unlike the control plane counter, is persisted and includes ADAPT child usage.
    const ledger = evolutionEconomics.snapshotForDossier().ledger;
    const tokenLimit = options.tokenBudget || status.budgets.maxTotalTokens;
    const cumulativeTokens = tokenLimit === undefined ? String(ledger.total_tokens) : `${ledger.total_tokens}/${tokenLimit}`;
    const adaptShare = ledger.total_tokens > 0
      ? `${(100 * ledger.adapt_tokens / ledger.total_tokens).toFixed(1)}%` : "no_tokens_recorded";
    return ["[Unit Economics]",
      `last_official_eval_s=${evalSeconds}; unit_tool_calls_left=${remaining}; model_calls_left=${modelLeft}; wall_left_s=${wallLeft}`,
      `task_tool_wall_s=${waits.task_tool_wall_s}; last_tool_s=${lastTool}; pending_tools=${waits.pending_tools}; unknown_duration_tools=${waits.unknown_duration_tools}`,
      `unit_tokens=${unitTokensAccum}; cumulative_tokens=${cumulativeTokens}; adapt_token_share=${adaptShare}`].join("\n");
  };
  const readOnlyWorkspaceFile = (rawPath: unknown, startLine?: unknown, endLine?: unknown) => {
    const target = guardRead(rawPath);
    if (!existsSync(target) || !statSync(target).isFile()) throw new Error("workspace file not found");
    const text = readFileSync(target, "utf8");
    const lines = text.split("\n");
    const from = typeof startLine === "number" && startLine > 0 ? Math.floor(startLine) : undefined;
    const to = typeof endLine === "number" && endLine > 0 ? Math.floor(endLine) : (from ? from + 199 : undefined);
    const actualStartLine = from ?? 1;
    let body: string;
    let actualEndLine: number;
    let truncated: boolean;
    if (from !== undefined) {
      const slice = lines.slice(from - 1, to);
      body = slice.join("\n");
      actualEndLine = slice.length ? from + slice.length - 1 : from - 1;
      truncated = actualEndLine < lines.length;
    } else if (text.length <= 4000) {
      body = text;
      actualEndLine = lines.length;
      truncated = false;
    } else {
      const head = text.slice(0, 4000);
      body = `${head}\n[Truncated; request start_line/end_line for more]`;
      actualEndLine = head.split("\n").length;
      truncated = true;
    }
    const rel = relative(wsRoot!, target).replace(/\\/g, "/");
    return {
      path: rel,
      bytes: Buffer.byteLength(text, "utf8"),
      lines: lines.length,
      start_line: actualStartLine,
      end_line: actualEndLine,
      remaining_lines: Math.max(0, lines.length - actualEndLine),
      truncated,
      content: body,
    };
  };
  const listWorkspaceFiles = (subdir: string, maxEntries: number) => {
    const base = subdir ? guardRead(subdir) : wsRoot!;
    if (!existsSync(base)) return [] as string[];
    const files: string[] = [];
    const visit = (dir: string) => {
      if (files.length >= maxEntries) return;
      let entries: ReturnType<typeof readdirSync>;
      try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const entry of entries as any[]) {
        if (entry.name === ".git" || entry.name === "node_modules" || entry.name === ".harness_tool_uses.jsonl") continue;
        const target = resolve(dir, entry.name);
        if (entry.isDirectory()) visit(target);
        else if (entry.isFile()) files.push(relative(wsRoot!, target).replace(/\\/g, "/"));
        if (files.length >= maxEntries) return;
      }
    };
    visit(base);
    return files;
  };
  const workspaceFileSummary = () => {
    const top = listWorkspaceFiles("", 200);
    const byDir = new Map<string, { files: number; bytes: number }>();
    for (const rel of top) {
      const dir = rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : ".";
      const entry = byDir.get(dir) ?? { files: 0, bytes: 0 };
      entry.files++;
      try { entry.bytes += statSync(resolve(wsRoot!, rel)).size; } catch { /* deleted between listing and stat */ }
      byDir.set(dir, entry);
    }
    return {
      total_files: top.length,
      truncated: top.length >= 200,
      by_directory: [...byDir.entries()].sort((a, b) => b[1].files - a[1].files).slice(0, 20)
        .map(([dir, stat]) => ({ dir, files: stat.files, bytes: stat.bytes })),
      files: top.slice(0, 60),
      files_truncated: top.length > 60,
    };
  };
  const blockReasonOf = (error: unknown) => {
    const message = String((error as Error)?.message ?? error);
    return { block: true as const, reason: message };
  };
  pi.on?.("tool_call", (event: any) => {
    const name = String(event?.toolName ?? "");
    const input = (event?.input ?? {}) as Record<string, unknown>;
    const isStop = earlyStop?.enabled && name === earlyStopTool;
    const isSubmit = name === options.submission.name;
    const isFinishAdapt = Boolean(activeAdaptTurn && name === "finish_evolution");
    if (activeAdaptTurn && (ADAPT_BLOCKED_TASK_TOOLS().has(name) || !ADAPT_ALLOWED_TOOLS.has(name))) {
      return {
        block: true as const,
        reason: "ADAPT review is a bounded read/reflect pass: task workspace mutation and general shell/codemode/job execution are disabled; use read/read_component/read_process_evidence/reflect_component/respond_proposal/finish_evolution",
      };
    }
    if (!isAdaptActive() && providerCircuitTripped && !isStop) {
      return {
        block: true as const,
        reason: "provider_error_circuit_breaker: consecutive upstream provider errors exceeded threshold; stop issuing tools in this unit",
      };
    }
    if (workspacePolicy) {
      try {
        if (["read", "grep", "find", "ls"].includes(name)) {
          for (const key of ["path", "file", "filePath", "dir", "directory"]) {
            if (typeof input[key] === "string") guardRead(input[key]);
          }
        } else if (["write", "edit"].includes(name)) {
          for (const key of ["path", "file", "filePath"]) {
            if (typeof input[key] === "string") guardWrite(input[key]);
          }
        } else if (["bash", "powershell"].includes(name)) {
          // Wave 1 (bash-denylist-removal): a denylist over shell command text only blocks
          // legitimate work while never stopping a determined command, so shell calls are
          // recorded instead of refused.  read/write/edit remain guarded above.
          if (jobManager) {
            const sleepCheck = detectLongBlockingSleep(String(input.command ?? ""), blockLongSleepSeconds);
            if (sleepCheck.detected) {
              recordProcess({
                type: "blocking_sleep_blocked",
                tool: name,
                max_sleep_s: sleepCheck.maxSeconds,
                limit_s: blockLongSleepSeconds,
                command_preview: String(input.command ?? "").slice(0, 160),
              });
              return {
                block: true as const,
                reason: `blocking sleep (${sleepCheck.maxSeconds}s > ${blockLongSleepSeconds}s) is disabled when managed async jobs are active. Use start_job(command=...) to run long computations in the background and wait_job(job_ids=[...], timeout_s<=${jobManager.maxWaitSeconds}) or get_job(job_id=...) to check progress.`,
              };
            }
          }
          let timeoutPatched = false;
          const defaultSec = workspacePolicy.defaultShellTimeoutSeconds;
          const maxSec = workspacePolicy.maxShellTimeoutSeconds;
          const hasDefault = typeof defaultSec === "number" && Number.isFinite(defaultSec) && defaultSec > 0;
          const hasMax = typeof maxSec === "number" && Number.isFinite(maxSec) && maxSec > 0;
          if (hasDefault || hasMax) {
            const rawTimeout = input.timeout;
            const hasExplicit = typeof rawTimeout === "number" && Number.isFinite(rawTimeout) && rawTimeout > 0;
            let effective: number | undefined = hasExplicit ? rawTimeout : (hasDefault ? defaultSec : maxSec);
            if (effective !== undefined) {
              if (hasMax) effective = Math.min(effective, maxSec!);
              const ctrl = system.control.scientificControlStatus();
              if (ctrl.budgets.maxWallMs !== undefined) {
                const wallCapSec = Math.max(5, Math.floor((ctrl.budgets.maxWallMs - ctrl.elapsedMs) / 1000) - 10);
                effective = Math.min(effective, wallCapSec);
              }
              effective = Math.max(5, Math.round(effective));
              if (!hasExplicit || input.timeout !== effective) {
                input.timeout = effective;
                timeoutPatched = true;
              }
            }
          }
          writeFileSync(processPath, JSON.stringify({ sequence: syncedSequence, actor: isAdaptActive() ? "adapt" : "task", timestamp: Date.now(),
            type: "bash_audit", tool: name, command: String(input.command ?? ""), mentions_denied_path: commandMentionsDeny(input.command),
            ...(input.timeout !== undefined ? { timeout_s: input.timeout } : {}),
            ...(timeoutPatched ? { timeout_patched: true } : {}) }) + "\n", { flag: "a" });
        }
      } catch (error) { return blockReasonOf(error); }
    }
    let consumedExtendedBudget: number | undefined;
    if (!isSubmit && !isStop && !isFinishAdapt) {
      const isNested = Boolean(event?.parentToolCallId);
      if (isNested) {
        // Nested tool calls inside codemode share the outer codemode turn's budget
        // (path guards, bash_audit, and custom hooks still run above); cap only runaway loops.
        if (nestedCallsThisUnit >= 64) {
          return { block: true as const, reason: "nested tool call cap reached (64) for this submission cycle" };
        }
        nestedCallsThisUnit++;
      } else {
        const isJobPollTool = Boolean(jobManager && (name === "wait_job" || name === "get_job"));
        const repeatGate = !isAdaptActive() && !isJobPollTool
          ? system.control.beforeToolCall({ name, op: name, args: normalizeToolArgsForRepeat(name, input) })
          : undefined;
        if (repeatGate?.action === "block") {
          recordProcess({ type: "repeated_tool_call_blocked", tool: name, reason: repeatGate.reason });
          return {
            block: true as const,
            reason: `${repeatGate.reason}: identical ${name} call repeated too many times in this unit; change arguments/approach or inspect state instead of repeating the same command`,
          };
        }
        if (isJobPollTool && jobWaitCallsThisUnit < maxWaitCallsPerUnit) {
          jobWaitCallsThisUnit++;
        } else {
          const limit = effectiveMaxToolCalls();
          if (limit !== undefined && maxToolCallsPerUnit !== undefined && toolCallsThisUnit >= maxToolCallsPerUnit
              && toolCallsThisUnit < limit && !["write", "edit"].includes(name)
              && !(graceWriteCalls > 0 && graceVerifyCalls < 1 && ["read", "bash", "powershell"].includes(name)))
            consumedExtendedBudget = limit;
          if (limit !== undefined && toolCallsThisUnit >= limit) {
            if (activeAdaptTurn) {
              activeAdaptTurn.toolCallsHitLimit = true;
              return { block: true as const, reason: `tool call limit reached (${limit}) for this review; call finish_evolution to conclude` };
            }
            // Reserve up to 2 grace write/edit calls plus 1 follow-up read/bash verification
            // so the agent can finalize and verify its target file instead of deadlocking or submitting unmodified bytes.
            if (["write", "edit"].includes(name) && graceWriteCalls < 2) {
              graceWriteCalls++;
            } else if (["read", "bash", "powershell"].includes(name) && graceWriteCalls > 0 && graceVerifyCalls < 1) {
              graceVerifyCalls++;
            } else {
              return { block: true as const, reason: `tool call limit reached (${limit}) for this submission cycle; finalize your edit if needed and call ${options.submission.name}` };
            }
          } else {
            toolCallsThisUnit++;
          }
        }
      }
    }
    const custom = workspacePolicy?.onBeforeToolCall?.({ toolName: name, input });
    if (custom?.block) return { block: true as const, reason: custom.reason };
    if (consumedExtendedBudget !== undefined) recordControlConsumption("unitTurnBudget", consumedExtendedBudget, true);
    return undefined;
  });
  pi.on?.("tool_result", (event: any) => {
    const name = String(event?.toolName ?? "");
    const isStop = earlyStop?.enabled && name === earlyStopTool;
    const isSubmit = name === options.submission.name;
    if (isSubmit || isStop || event?.parentToolCallId) return undefined;
    const limit = effectiveMaxToolCalls();
    const remaining = limit !== undefined ? limit - toolCallsThisUnit : 0;
    const warnAt = limit !== undefined ? Math.min(5, Math.max(3, Math.floor(limit * 0.2))) : 0;
    const turnTight = limit !== undefined && remaining > 0 && remaining <= warnAt;
    const ctrl = system.control.scientificControlStatus();
    const wallLeftMs = ctrl.budgets.maxWallMs !== undefined ? Math.max(0, ctrl.budgets.maxWallMs - ctrl.elapsedMs) : undefined;
    const wallTight = wallLeftMs !== undefined && wallLeftMs <= 300_000;
    if (!Array.isArray(event?.content)) return undefined;
    const extras: Array<{ type: "text"; text: string }> = [];
    const resultText = toolText(event.content);
    const archivedSpill = archiveBashSpillIfPresent(event?.toolCallId, name, resultText);
    if (archivedSpill) {
      extras.push({
        type: "text",
        text: `\n[archived full output ref=${archivedSpill.ref}; call read_folded_output(ref="${archivedSpill.ref}", offset=0, max_chars=4000) to inspect without re-running]`,
      });
    }
    if (jobManager && name !== "wait_job" && name !== "get_job" && name !== "cancel_job"
        && (!asyncJobCfg?.executionFacts || (!isAdaptActive() && name !== options.submission.name))) {
      const newlyCompleted = jobManager.drainUnreadCompleted(asyncJobCfg?.executionFacts ? 2 : undefined);
      if (newlyCompleted.length > 0) {
        if (asyncJobCfg?.executionFacts) recordProcess({ type: "job_feedback_delivered", via: "task_tool_result", job_ids: newlyCompleted.map(job => job.job_id) });
        extras.push({ type: "text", text: formatJobCompletionNotice(newlyCompleted) });
      }
    }
    if (turnTight || wallTight) {
      const runningNote = jobManager?.hasRunningJobs() ? " running background jobs remain (cancel_job or finalize before submitting);" : "";
      const budgetText = wallTight
        ? `\n[budget: ${turnTight ? `${remaining}/${limit} unit turns left, ` : ""}wall_left_s=${Math.ceil(wallLeftMs! / 1000)}s;${runningNote} wrap up edits and call ${options.submission.name}]`
        : `\n[budget: ${remaining}/${limit} unit turns left;${runningNote} wrap up edits and call ${options.submission.name}]`;
      extras.push({ type: "text", text: budgetText });
    }
    if (extras.length > 0) {
      return { content: [...event.content, ...extras] };
    }
    return undefined;
  });
  const recordProcess = (event: Record<string, unknown>) => {
    const unitId = event.unit_id !== undefined ? event.unit_id : system.continuity.snapshot().unitId;
    writeFileSync(processPath, JSON.stringify({ sequence: syncedSequence, unit_id: unitId, actor: isAdaptActive() ? "adapt" : "task", timestamp: Date.now(), ...event }) + "\n", { flag: "a" });
    const kind = event.type === "usage" ? "usage" : event.type === "tool" ? "action"
      : event.type === "component_read" ? "component_read" : event.type === "component_exposure" ? "component_exposure"
      : event.type === "component_injection" ? "receipt" : undefined;
    if (kind) {
      const component = event.kind && event.name && event.version ? components.read(event.kind as Kind, String(event.name), Number(event.version)) : undefined;
      system.append([{ unitId: system.continuity.snapshot().unitId, actor: event.actor === "task_child" ? "task_child" : isAdaptActive() ? "review" : "task",
        kind, payload: { ...event, ...(component ? { component } : {}) } }]);
    }
  };
  onStateFact = fact => recordProcess({ actor: "host", ...fact });
  // An integrity fact must not be able to fail host setup; later facts are caught inside the checker.
  try { earlyStateFacts.forEach(onStateFact); } catch { /* evidence is best-effort */ }
  syncExportTools();
  let controlSource: ReturnType<typeof components.current>;
  let pendingControlConsumption: Array<{ unitId: number; payload: Record<string, unknown> }> = [];
  const consumedControlKeys = new Set<string>();
  const recomputeControls = (opts?: {
    execPolicy?: EffectivePolicy;
    execSource?: ReturnType<typeof components.current>;
    recordEvent?: boolean;
  }) => {
    const merged: Record<string, unknown> = {};
    const nextSources = new Map<string, NonNullable<ReturnType<typeof components.current>>>();
    const conflicts: ControlConflict[] = [];
    const activeDecl = components.list("orchestration")
      .filter(item => eligible(item) && !isExecutablePolicy(item.body) && !isWorkflowSource(item.body));
    const orderIdx = (name: string) => orchestrationOrder.indexOf(name);
    activeDecl.sort((a, b) => {
      const ia = orderIdx(a.name);
      const ib = orderIdx(b.name);
      if (ia === -1 && ib === -1) return a.name.localeCompare(b.name);
      if (ia === -1) return -1;
      if (ib === -1) return 1;
      return ia - ib;
    });
    let lastDeclSource: ReturnType<typeof components.current>;
    for (const item of activeDecl) {
      const declared = declarativeControls(item.body);
      if (!declared) continue;
      try {
        options.validateControls?.(declared);
      } catch (error) {
        recordProcess({ type: "orchestration_error", component: item.name, error: String(error) });
        continue;
      }
      for (const [key, val] of Object.entries(declared)) {
        const prev = nextSources.get(key);
        if (prev && prev.name !== item.name) {
          conflicts.push({
            key,
            previous_source: `orchestration/${prev.name}@v${prev.version}`,
            previous_value: merged[key],
            effective_source: `orchestration/${item.name}@v${item.version}`,
            effective_value: val,
          });
        }
        merged[key] = val;
        nextSources.set(key, item);
      }
      lastDeclSource = item;
    }
    activeDeclaredControls = Object.keys(merged).length > 0 ? merged : undefined;
    const effective: Record<string, unknown> = { ...merged };
    const execControls = opts?.execPolicy?.controls as Record<string, unknown> | undefined;
    if (execControls && opts?.execSource) {
      for (const [key, val] of Object.entries(execControls)) {
        const prev = nextSources.get(key);
        if (prev && prev.name !== opts.execSource.name) {
          conflicts.push({
            key,
            previous_source: `orchestration/${prev.name}@v${prev.version}`,
            previous_value: effective[key],
            effective_source: `orchestration/${opts.execSource.name}@v${opts.execSource.version}`,
            effective_value: val,
          });
        }
        effective[key] = val;
        nextSources.set(key, opts.execSource);
      }
    }
    controlSourcesByKey = nextSources;
    activeControlConflicts = conflicts;
    controlSource = opts?.execSource ?? lastDeclSource;
    system.control.setControls(Object.keys(effective).length > 0 ? effective : undefined);
    if (opts?.recordEvent) {
      const sources = Object.fromEntries(
        [...nextSources.entries()].map(([k, v]) => [k, `orchestration/${v.name}@v${v.version}`]),
      );
      recordProcess({
        type: "control_merge",
        effective,
        sources,
        ...(conflicts.length > 0 ? { conflicts } : {}),
      });
    }
    return effective;
  };
  const recordControlConsumption = (key: string, value: unknown, changed: boolean) => {
    const source = controlSourcesByKey.get(key) ?? controlSource;
    if (isAdaptActive() || !source || !eligible(source) || isWorkflowSource(source.body)) return;
    const identity = `${syncedSequence}:${source.name}:${source.version}:${source.hash}:${key}:${JSON.stringify(value)}`;
    if (consumedControlKeys.has(identity)) return;
    consumedControlKeys.add(identity);
    markExactComponentUsed(source);
    if (changed) unitControlChanged = true;
    const payload = { component: source, control_consumption: true, control: key, effective_value: value,
      intervention: changed, changed_action: changed };
    payload.component = { kind: source.kind, name: source.name, version: source.version, hash: source.hash } as typeof source;
    pendingControlConsumption.push({ unitId: system.continuity.snapshot().unitId, payload });
    recordProcess({ type: "control_consumption", ...payload,
      component: { kind: source.kind, name: source.name, version: source.version, hash: source.hash } });
  };
  const recordBoundUses = (output: { invocations?: Array<{ name: string; source_sha256?: string; ok: boolean }> }) => {
    for (const call of output.invocations ?? []) {
      const entry = components.lineageFor("tool", call.name).find(item => item.body_hash === call.source_sha256);
      const component = entry ? components.read("tool", call.name, entry.version) : undefined;
      if (component) {
        if (call.ok) markExactComponentUsed(component);
        system.append([{ unitId: system.continuity.snapshot().unitId, actor: isAdaptActive() ? "review" : "task", kind: "bound_use",
          payload: { component, ok: call.ok, invoked: true, invocation_mode: "manual", intervened: false } }]);
      }
    }
  };
  // A bound Python tool invoked directly (native tool call) or automatically (sensor/checker
  // role) must leave a bound_use event: otherwise the ADAPT dossier's components table shows
  // used=0 / no used_units for a tool that actually ran, and can retire it as unused.
  const recordBoundUse = (component: unknown, ok: boolean, extra: Record<string, unknown> = {}) => {
    if (!component || typeof component !== "object") return;
    const compRec = component as { kind?: string; name?: string; version?: number };
    if (ok && compRec.kind && compRec.name && typeof compRec.version === "number") {
      markExactComponentUsed({ kind: compRec.kind, name: compRec.name, version: compRec.version });
    }
    const intervened = extra.intervened !== undefined ? Boolean(extra.intervened) : extra.action_producing === true;
    const invocationMode = extra.automatic === true ? "automatic" : "manual";
    system.append([{ unitId: system.continuity.snapshot().unitId,
      actor: isAdaptActive() ? "review" : "task", kind: "bound_use",
      payload: { component, ok, invoked: true, invocation_mode: invocationMode, intervened,
        ...(intervened ? { action_producing: true } : {}), ...extra } }]);
  };
  const usageTokens = (usage: unknown) => {
    if (!usage || typeof usage !== "object") return 0;
    const raw = usage as Record<string, unknown>;
    const pick = (...keys: string[]) => {
      for (const key of keys) {
        const value = raw[key];
        if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
      }
      return undefined;
    };
    const total = pick("totalTokens", "total_tokens");
    if (total !== undefined) return total;
    return (pick("input", "input_tokens", "prompt_tokens") ?? 0) + (pick("output", "output_tokens", "completion_tokens") ?? 0);
  };
  const runningTools = new Map<string, { started: number; args: unknown; version?: number; inputSequence: number; task: boolean; plan?: ActiveWorkflowPlan }>();
  pi.on("tool_execution_start", event => {
    runningTools.set(event.toolCallId, { started: Date.now(), args: event.args,
      version: components.current("tool", event.toolName)?.version, plan: activeWorkflowPlan,
      inputSequence: lastTaskSequence, task: !isAdaptActive() });
  });
  pi.on("tool_execution_end", event => {
    const started = runningTools.get(event.toolCallId);
    runningTools.delete(event.toolCallId);
    const endedAt = Date.now();
    const toolOk = !event.isError && !event.result?.isError;
    if (!toolOk && !isAdaptActive()) unitToolErrorsAccum += 1;
    if (!isAdaptActive() && event.toolName !== options.submission.name
      && (!started || (started.task && started.inputSequence === lastTaskSequence))) {
      unitToolWaits.push({ tool: event.toolName, start_ms: started?.started ?? null, end_ms: endedAt });
    }
    // B (execution): a tool call made in a unit a non-default workflow prepared is attributable to
    // that frozen workflow identity. The experiment id is the one pinned when the unit started,
    // never one inferred from a later file read.
    const callPlan = started?.plan;
    const workflow = callPlan
      ? { component: callPlan.component, version: callPlan.version, hash: callPlan.hash,
          input_sequence: callPlan.inputSequence, workflow_call: callPlan.workflowCall }
      : undefined;
    const isSubmission = Boolean(options.submission?.name) && event.toolName === options.submission.name;
    if (isSubmission && toolOk && callPlan) callPlan.submissionCallId = event.toolCallId;
    if (toolOk && !isSubmission && callPlan && started?.task && started.inputSequence === lastTaskSequence && !isAdaptActive()) {
      // Preparation is not use: credit the frozen workflow only after a successful TASK call.
      markExactComponentUsed({ kind: "orchestration", name: callPlan.component, version: callPlan.version });
    }
    const archivedSpill = archiveBashSpillIfPresent(event.toolCallId, event.toolName, toolText(event.result));
    recordProcess({ type: "tool", tool: event.toolName, call_id: event.toolCallId,
      args: started?.args, result: event.result, ok: toolOk,
      ...boundedReportedFields(event.result?.details),
      component_version: started?.version,
      elapsed_ms: started ? Math.max(0, endedAt - started.started) : null,
      start_ms: started?.started ?? null, end_ms: started ? endedAt : null,
      input_sequence: started?.inputSequence ?? lastTaskSequence,
      // Slice 3 (compact dossier): bounded arg hash + error text so unit_friction can be
      // rebuilt without retaining full tool args/results in the process stream read.
      arg_key: started
        ? createHash("sha256").update(JSON.stringify([event.toolName, started.args ?? null])).digest("hex").slice(0, 16)
        : null,
      ...(archivedSpill ? { archived_ref: archivedSpill.ref } : {}),
      ...(workflow ? { workflow } : {}),
      ...(isSubmission ? { submission: true, ...(callPlan?.pinId ? { experiment_id: callPlan.pinId } : {}) } : {}),
      ...(toolOk ? {} : { error_text: toolText(event.result).slice(0, 200) }) });
    // Slice 3: "clean" means every local verification command in the unit succeeded, so a
    // failing verification resets the flag rather than leaving an earlier success standing.
    const isStopCall = Boolean(earlyStop?.enabled && event.toolName === earlyStopTool);
    const isLocalVer = localVerificationTools.includes(event.toolName);
    if (isLocalVer) unitHadCleanLocalVerify = toolOk;
    if (!isAdaptActive() && !isSubmission && !isStopCall) {
      const rawCmd = (started?.args as Record<string, unknown> | undefined)?.command;
      const targetSha = primaryProtectedTargetSha();
      unitToolExecutions.push({
        tool: event.toolName,
        ...(typeof rawCmd === "string" && rawCmd.trim() ? { command: rawCmd.trim().slice(0, 240) } : {}),
        ok: toolOk,
        ...(targetSha ? { target_sha256: targetSha } : {}),
      });
      if (unitToolExecutions.length > 32) unitToolExecutions = unitToolExecutions.slice(-32);
    }
    if (!isAdaptActive() && !isSubmission && !isStopCall && !(jobManager && (event.toolName === "wait_job" || event.toolName === "get_job"))) {
      system.control.afterToolCall(
        { name: event.toolName, op: event.toolName, args: normalizeToolArgsForRepeat(event.toolName, started?.args), isLocalVerification: isLocalVer },
        { ok: toolOk },
      );
    }
  });
  pi.on("message_end", event => {
    if (event.message.role === "assistant") {
      const msg = event.message as Record<string, any>;
      const stopReason = typeof msg.stopReason === "string"
        ? msg.stopReason
        : typeof msg.stop_reason === "string" ? msg.stop_reason : undefined;
      const errorMessage = typeof msg.errorMessage === "string"
        ? msg.errorMessage
        : typeof msg.error_message === "string" ? msg.error_message : undefined;
      const isError = stopReason === "error" || Boolean(errorMessage && errorMessage.trim());
      if (isError) {
        const errorSignature = String(errorMessage?.trim() || stopReason || "assistant_error").slice(0, 120);
        const errTok = usageTokens(event.message.usage);
        if (isAdaptActive()) evolutionEconomics.recordAdaptTokens(errTok);
        else { evolutionEconomics.recordTaskTokens(errTok, { waste: true }); unitTokensAccum += errTok; }
        recordProcess({
          type: "provider_error",
          stop_reason: stopReason ?? "error",
          error_message: errorSignature,
          usage: event.message.usage ?? null,
        });
        system.control.recordModelOutcome({
          ok: false,
          tokens: errTok,
          errorSignature,
        });
        const gate = system.control.beforeModelCall({
          model: String(msg.model ?? "unknown"),
          scope: "task",
        });
        if (gate.action === "pause" && gate.reason === "provider_error_circuit_breaker") {
          providerCircuitTripped = true;
          recordProcess({
            type: "provider_error_circuit_breaker",
            checkpoint: gate.checkpoint ?? null,
          });
        }
      } else {
        providerCircuitTripped = false;
        const okTok = usageTokens(event.message.usage);
        if (isAdaptActive()) evolutionEconomics.recordAdaptTokens(okTok);
        else { evolutionEconomics.recordTaskTokens(okTok); unitTokensAccum += okTok; unitExecTokensAccum += okTok; }
        recordProcess({ type: "usage", usage: event.message.usage ?? null });
        system.control.recordModelOutcome({ ok: true, tokens: okTok });
      }
    }
  });
  let pythonTool: any;
  let reflectTool: any;
  let readTool: any;
  const eligible = (item: { retired?: boolean; status?: string } | undefined) => Boolean(item && !item.retired && !["dormant", "contradicted", "quarantined", "semantic_suspect"].includes(item.status ?? ""));
  const toolSelected = (item: { name: string; version: number; hash: string }) => !activePolicy ||
    activePolicy.use.tools.componentAllow.some(ref => ref.name === item.name && ref.version === item.version && ref.hash === item.hash);
  // `probation` means "cross-instance, unverified, not auto-mounted", not "unreachable". When the
  // agent names a component itself, current version, policy selection and scope still decide;
  // retired, dormant, contradicted, quarantined and suspect components stay refused by `eligible`.
  const invokable = (item: { retired?: boolean; status?: string } | undefined) => eligible(item);
  const pythonBindings = () => prime[0] ? components.list("tool").filter(item => invokable(item) && toolSelected(item))
    .map(item => ({ name: item.name, source: item.body })) : [];
  const roleOf = (item: { _host?: { auto_scope?: Record<string, unknown> } }) => item._host?.auto_scope?.role;
  // Slice 3: shared brief mode label for a tool component (used by the component index and ADAPT handoff).
  const toolModeLabel = (item: { name: string }, role: unknown): string =>
    !autoBindEnabled && (isSensorRole(role) || role === "digest" || isInvariantRole(role) || role === "preflight" || role === "checker")
      ? "manual call only (auto-binding disabled)"
      : isSensorRole(role) || role === "digest" ? "auto on eval receipt"
      : isInvariantRole(role) || role === "preflight" ? `auto before ${options.submission.name}`
      : role === "probe" ? "callable in python"
      : role === "library" ? `Python module: import ${item.name} from .harness_tools`
      : `direct tool + .harness_tools/${item.name}.py`;
  const buildExecutablePolicyView = (failedFlag: boolean, completedFlag: boolean): { refs: ExactRef[]; view: LoopView } => {
    const refs: ExactRef[] = components.list().filter(item => eligible(item)).map(item => ({
      kind: item.kind, name: item.name, version: item.version, hash: item.hash,
    }));
    const reviews = records(reviewsPath);
    const checks = records(resolve(root, "memory-checks.jsonl"));
    const failures = publicReceipts.slice().reverse().findIndex(item => !settlementOf(item).failed);
    const controlStatus = system.control.scientificControlStatus();
    const unitCap = effectiveMaxToolCalls();
    const remainingUnitActions = unitCap === undefined ? 0 : Math.max(0, unitCap - toolCallsThisUnit);
    const wallLeftMs = controlStatus.budgets.maxWallMs === undefined
      ? 0
      : Math.max(0, controlStatus.budgets.maxWallMs - controlStatus.elapsedMs);
    const boundarySeq = Math.max(syncedSequence, 0);
    const openFindings = [...new Map(records(findingsPath).filter(item => item.sequence <= boundarySeq).map(item => [item.id, item])).values()]
      .filter(item => item.status === "open");
    const evidenceSnap = reviewEvidence(records(processPath).filter(event => event.sequence <= boundarySeq), checks, reviews, openFindings, boundarySeq);
    const view: LoopView = {
      level: 0,
      pass: reviewBoundary,
      unitIndex: reviewBoundary,
      lastPass: { failures: Number(failedFlag), no_progress: noProgressStreak > 0, new_states: 0, completed: completedFlag },
      budget: { actionsLeft: remainingUnitActions, passActionsLeft: remainingUnitActions, timeLeftMs: wallLeftMs },
      components: refs,
      outputs: {},
      cadenceFacts: {
        reviewsCompleted: reviews.length,
        consecutiveReviewsWithoutChange: reviews.slice().reverse().findIndex(item => item.decision === "evolved") < 0
          ? reviews.length
          : reviews.slice().reverse().findIndex(item => item.decision === "evolved"),
        consecutiveFailures: failures < 0 ? publicReceipts.length : failures,
        openUncheckedFindings: evidenceSnap.open_findings.filter(item => item.followup_check_count === 0).length,
        noProgressStreak,
      },
      domainFacts: {
        contradictionCount: checks.filter(item => item.status === "counterexample").length,
        digestActive: components.list("tool").some(item => eligible(item) && isSensorRole(roleOf(item))),
      },
    };
    return { refs, view };
  };
  const refreshActivePolicyRef = (item: { kind: Kind; name: string; version: number; hash: string }, retired: boolean) => {
    if (!activePolicy) return;
    const nextRef: ExactRef = { kind: item.kind, name: item.name, version: item.version, hash: item.hash };
    const upsertOrRemove = (list: ExactRef[], allowAdd: boolean): ExactRef[] => {
      const without = list.filter(ref => ref.name !== item.name);
      if (!retired && (list.some(ref => ref.name === item.name) || allowAdd)) {
        return [...without, nextRef];
      }
      return without;
    };
    if (item.kind === "prompt") {
      activePolicy.use.prompt = upsertOrRemove(activePolicy.use.prompt, activeRawPolicy?.use.prompt === undefined);
    } else if (item.kind === "memory") {
      activePolicy.use.memory = upsertOrRemove(activePolicy.use.memory, activeRawPolicy?.use.memory === undefined);
    } else if (item.kind === "skill") {
      activePolicy.use.skill = upsertOrRemove(activePolicy.use.skill, activeRawPolicy?.use.skill === undefined);
    } else if (item.kind === "subagent") {
      activePolicy.use.subagent.offer = upsertOrRemove(activePolicy.use.subagent.offer, activeRawPolicy?.use.subagent?.offer === undefined);
    } else if (item.kind === "tool") {
      const exists = activePolicy.use.tools.componentAllow.some(ref => ref.name === item.name);
      if (retired) {
        activePolicy.use.tools.componentAllow = activePolicy.use.tools.componentAllow.filter(ref => ref.name !== item.name);
        activePolicy.use.tools.prefer = activePolicy.use.tools.prefer.filter(ref => ref.name !== item.name);
      } else if (!exists && activeRawPolicy?.use.tools?.componentAllow === undefined) {
        activePolicy.use.tools.componentAllow = [...activePolicy.use.tools.componentAllow, nextRef];
      }
    }
  };
  // Wave 1 (python-subprocess): when the persistent native python tool is not offered,
  // L1 tool invocations (automatic checks and bound tools) run as one real subprocess each
  // instead of in the long-lived kernel.  The bridge source is executed against a stub
  // `_rpc` that refuses host access and prints the single `_cell` result as JSON.
  const pythonSubprocessInvoke = async (name: string, source: string, args: Record<string, unknown>): Promise<{ value?: unknown; error?: string }> => {
    const request = JSON.stringify({ invoke: { name, source, args } });
    const requestB64 = Buffer.from(request, "utf8").toString("base64");
    // `python -` consumes the whole stdin as its script, so the bridge source cannot also
    // arrive on stdin. Embed the same workspace Python source the kernel uses (ast helpers
    // plus the bridge) through its request-driven `_cell` entry point.
    const bridgePy = workspacePythonSource();
    const driver = [
      "import base64, json",
      "def _rpc(frame):",
      "    raise RuntimeError(\"host access is disabled during tool invocation\")",
      `bridge = base64.b64decode("${Buffer.from(bridgePy, "utf8").toString("base64")}").decode("utf-8")`,
      "ns = {\"__name__\": \"__main__\", \"_rpc\": _rpc}",
      "prefix = bridge.split(\"_request = input\")[0]",
      "exec(compile(prefix, \"<workspace-tool-bridge>\", \"exec\"), ns)",
      `request = json.loads(base64.b64decode("${requestB64}").decode("utf-8"))`,
      "print(json.dumps(ns[\"_cell\"](request), ensure_ascii=True), flush=True)",
    ].join("\n");
    // The bridge's `while _request is not None` loop reads stdin after printing the result, so
    // without this sentinel the driver would wait for a second request until the timeout.
    const out = await runNativePythonSubprocess(`${driver}\nNone\n`, {
      cwd: workspacePolicy?.workspaceRoot ?? wsRoot ?? process.cwd(),
      timeoutMs: pythonTimeoutMs,
      python: workspacePolicy?.pythonCommand,
    });
    if (out.timed_out) return { error: `python tool ${name} timed out after ${pythonTimeoutMs}ms` };
    const lines = out.stdout.split("\n").map(line => line.trim()).filter(Boolean);
    for (let index = lines.length - 1; index >= 0; index--) {
      try {
        const parsed = JSON.parse(lines[index]);
        if (parsed && typeof parsed === "object" && ("value" in parsed || "error" in parsed)) {
          const reply = parsed as { value?: unknown; error?: string };
          if (reply.error && !("value" in reply)) return reply;
          return { value: reply.value, error: reply.error ?? undefined, ...(parsed as Record<string, unknown>) };
        }
      } catch { /* keep scanning earlier lines */ }
    }
    return { error: out.stderr.trim() || (out.exit_code !== 0 ? `python exited with code ${out.exit_code}` : "no result from python tool") };
  };
  runToolForKernel = async (item, args) => {
    const toolArgs = (args && typeof args === "object" && !Array.isArray(args) ? args : { value: args }) as Record<string, unknown>;
    const reply = !kernelEnabled()
      ? await pythonSubprocessInvoke(item.name, item.body, toolArgs)
      : (await restorePythonState(), (await python.run({ invoke: { name: item.name, source: item.body, args: toolArgs } },
        async () => ({ error: "host access is disabled during dry-run" }))).result);
    if (reply.error) throw new Error(reply.error);
    return reply.value;
  };
  const ingestCacheEvents = () => {
    if (!existsSync(cacheEventLogPath)) return;
    let buf: Buffer;
    try {
      const size = statSync(cacheEventLogPath).size;
      if (size < cacheEventReadBytes) cacheEventReadBytes = 0;
      if (size === cacheEventReadBytes) return;
      buf = readFileSync(cacheEventLogPath).subarray(cacheEventReadBytes, size);
    } catch { return; }
    const lastNl = buf.lastIndexOf(0x0a);
    if (lastNl < 0) return;
    const chunk = buf.subarray(0, lastNl + 1).toString("utf8");
    cacheEventReadBytes += lastNl + 1;
    for (const line of chunk.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let rec: Record<string, unknown>;
      try { rec = JSON.parse(trimmed) as Record<string, unknown>; } catch { continue; }
      const op = String(rec.op ?? "");
      const actor = String(rec.actor ?? "task");
      const ns = String(rec.ns ?? "");
      const key = String(rec.key ?? "");
      if (op === "put") {
        recordProcess({
          type: "cache_put",
          actor,
          ns,
          key,
          ...(typeof rec.bytes === "number" ? { bytes: rec.bytes } : {}),
        });
      } else if (op === "get") {
        recordProcess({
          type: "cache_read",
          actor,
          ns,
          key,
          hit: rec.hit === true,
          ...(rec.expired === true ? { expired: true } : {}),
        });
      }
    }
  };
  /** `undefined` means the record makes no usable claim about its caller, so no edge is written. A bound
   *  execution reports only name and source hash; code matching no published version is outside the set. */
  const compositionCaller = (raw: unknown): CompositionCaller | undefined => {
    const external = { kind: "external", name: null, version: null } as const;
    if (raw === null) return external;
    if (!raw || typeof raw !== "object") return undefined;
    const claim = raw as Record<string, unknown>;
    const name = typeof claim.name === "string" ? claim.name : "";
    const entry = typeof claim.fn === "string" && claim.fn ? { fn: claim.fn } : {};
    const published = (version: number) => {
      try {
        const item = components.read("tool", name, version);
        return item.hash === claim.hash ? item : undefined;
      } catch { return undefined; }
    };
    if (claim.version !== undefined) {
      const item = published(Number(claim.version));
      return item ? { kind: "tool", name, version: item.version, ...entry } : undefined;
    }
    for (let version = components.current("tool", name)?.version ?? 0; version >= 1; version--) {
      const item = published(version);
      if (item && !item.retired) return { kind: "tool", name, version, ...entry };
    }
    return external;
  };
  const ingestExportedToolUses = () => {
    if (!exportToolUseLogPath || !existsSync(exportToolUseLogPath)) return;
    let buf: Buffer;
    try {
      const size = statSync(exportToolUseLogPath).size;
      if (size < exportToolUseReadBytes) exportToolUseReadBytes = 0;
      if (size === exportToolUseReadBytes) return;
      buf = readFileSync(exportToolUseLogPath).subarray(exportToolUseReadBytes, size);
    } catch { return; }
    const lastNl = buf.lastIndexOf(0x0a);
    if (lastNl < 0) return;
    const chunk = buf.subarray(0, lastNl + 1).toString("utf8");
    exportToolUseReadBytes += lastNl + 1;
    for (const line of chunk.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let rec: Record<string, unknown>;
      try { rec = JSON.parse(trimmed) as Record<string, unknown>; } catch { continue; }
      const name = typeof rec.tool === "string" ? rec.tool : "";
      const version = Number(rec.version);
      if (!name || !Number.isSafeInteger(version) || version < 1) continue;
      let item: ReturnType<typeof components.read> | undefined;
      try { item = components.read("tool", name, version); } catch { continue; }
      if (!item) continue;
      if (typeof rec.hash === "string" && rec.hash && item.hash !== rec.hash) continue;
      const ok = rec.ok !== false;
      const errText = rec.error ? String(rec.error).slice(0, 200) : undefined;
      const elapsedMs = typeof rec.elapsed_ms === "number" && Number.isFinite(rec.elapsed_ms) && rec.elapsed_ms >= 0 ? rec.elapsed_ms : undefined;
      system.append([{
        unitId: system.continuity.snapshot().unitId,
        actor: "task",
        kind: "bound_use",
        payload: {
          component: item,
          ok,
          via: "harness_tools_import",
          automatic: false,
          invoked: true,
          invocation_mode: "manual",
          intervened: false,
          ...(elapsedMs !== undefined ? { elapsed_ms: elapsedMs } : {}),
          ...(errText ? { error: errText } : {}),
        },
      }]);
      try {
        components.recordInvocation("tool", item.name, cycle, cycle, { ok, action_producing: false, ...(errText ? { witness: errText } : {}) });
      } catch { /* best-effort mirror */ }
      try {
        const caller = compositionCaller(rec.caller);
        const entry = typeof rec.fn === "string" && rec.fn ? { fn: rec.fn } : {};
        // A component calling itself is recursion or a library's internal call, not composition.
        if (caller && caller.name !== item.name) components.recordCompositionEdge(caller, { kind: "tool", name: item.name, version: item.version, ...entry }, ok);
      } catch { /* best-effort measurement */ }
      try {
        writeFileSync(processPath, JSON.stringify({
          sequence: syncedSequence,
          actor: "task",
          timestamp: Date.now(),
          type: "tool_import_use",
          tool: item.name,
          version: item.version,
          ok,
          ...(elapsedMs !== undefined ? { elapsed_ms: elapsedMs } : {}),
          ...(errText ? { error: errText } : {}),
        }) + "\n", { flag: "a" });
      } catch { /* best-effort audit */ }
    }
  };
  const readNewRequestLines = (path: string, readBytes: number) => {
    const lines: Array<{ text: string; end: number }> = [];
    if (!existsSync(path)) return { lines, readBytes };
    let buf: Buffer;
    try {
      const size = statSync(path).size;
      if (size < readBytes) readBytes = 0;
      if (size === readBytes) return { lines, readBytes };
      buf = readFileSync(path).subarray(readBytes, size);
    } catch { return { lines, readBytes }; }
    let start = 0;
    for (let newline = buf.indexOf(0x0a); newline >= 0; newline = buf.indexOf(0x0a, start)) {
      lines.push({ text: buf.toString("utf8", start, newline).trim(), end: readBytes + newline + 1 });
      start = newline + 1;
    }
    return { lines, readBytes: readBytes + start };
  };
  type PublishOutcome = { name: string; version?: number; unchanged?: boolean; rejected?: string };
  type ReflectOutcome = { op: string; kind: string; name: string; result?: string; rejected?: string };
  /** Drain the records a python_probe wrote through `harness_ctx`. publish_tool requests run through the
   *  same gate and bookkeeping the persistent kernel's @tool publication path uses (host_pi.ts publish_tool
   *  handler): prime[0]/allowComponentPublication guards, reserved-name rejection, publishWorkspace,
   *  recordChange, the component_change process record, mountTool, syncExportTools, recordPublishFailure
   *  on error. publish_rejected records keep the decorator's own reason. reflect requests run through
   *  reflectComponent. With a `discardCause` every request is rejected unapplied.
   *
   *  Both files drain as one sequence in the order the probe issued the calls (a reflect record carries the
   *  publish file's size at its call), and the first gate rejection stops the rest, as the kernel bridge
   *  raises on the first one. What gets applied is therefore always a prefix of the program's own calls;
   *  draining one file and then the other could retire what the program had just republished. */
  const ingestProbeRequests = async (discardCause: string | undefined) => {
    const published: PublishOutcome[] = [];
    const reflected: ReflectOutcome[] = [];
    const publications = readNewRequestLines(probePublishRequestsPath, probePublishRequestReadBytes);
    probePublishRequestReadBytes = publications.readBytes;
    const reflections = readNewRequestLines(probeReflectRequestsPath, probeReflectRequestReadBytes);
    probeReflectRequestReadBytes = reflections.readBytes;
    const parse = (line: { text: string }): any => { try { return JSON.parse(line.text); } catch { return undefined; } };
    const records: any[] = [];
    let next = 0;
    for (const line of reflections.lines) {
      const rec = parse(line);
      if (rec?.t !== "reflect") continue;
      while (next < publications.lines.length && publications.lines[next]!.end <= rec.after_publish) records.push(parse(publications.lines[next++]!));
      records.push(rec);
    }
    records.push(...publications.lines.slice(next).map(parse));
    const publicationDiscard = discardCause && `${discardCause}; publication was discarded`;
    const reflectDiscard = discardCause && `${discardCause}; reflect request was discarded`;
    let stoppedBy: string | undefined;
    for (const rec of records) {
      if (rec?.t === "reflect") {
        const op = String(rec.args?.op), kind = String(rec.args?.kind), name = normalizeComponentName(rec.args?.name);
        const reject = (reason: string) => reflected.push({ op, kind, name, rejected: reason });
        if (reflectDiscard !== undefined) {
          if (kind === "tool") components.recordPublishFailure(name, cycle, cycle, reflectDiscard);
          reject(reflectDiscard);
          continue;
        }
        if (stoppedBy !== undefined) {
          reject(`not attempted: requests stopped when ${stoppedBy} was rejected`);
          continue;
        }
        try {
          // Pi validates arguments against the schema before execute, and the host policy hook can refuse
          // the tool by name; calling the handler directly would skip both.
          const args = validateToolArguments(reflectTool, { type: "toolCall", id: "probe-reflect", name: "reflect_component", arguments: rec.args });
          const blocked = workspacePolicy?.onBeforeToolCall?.({ toolName: "reflect_component", input: args }) as { block: true; reason: string } | undefined;
          if (blocked?.block) throw new Error(blocked.reason);
          const outcome = await reflectComponent(args);
          const text = outcome.content[0]!.text;
          if (!outcome.isError) { reflected.push({ op, kind, name, result: text }); continue; }
          reject(text);
        } catch (error) { reject(String(error)); }
        stoppedBy = `${op} ${kind}/${name}`;
        continue;
      }
      if (rec?.t !== "publish_tool" && rec?.t !== "publish_rejected") continue;
      const name = String(rec.name ?? "");
      const refusal = rec.t === "publish_rejected" ? String(rec.error) : publicationDiscard;
      if (refusal !== undefined) {
        components.recordPublishFailure(name, cycle, cycle, refusal);
        published.push({ name, rejected: refusal });
        continue;
      }
      if (stoppedBy !== undefined) {
        published.push({ name, rejected: `not attempted: publication stopped when ${stoppedBy} was rejected` });
        continue;
      }
      try {
        if (!prime[0]) throw new Error("automatic tool publication requires P1");
        if (!allowComponentPublication) throw new Error("online evolution is disabled: @tool publication is blocked in this arm");
        if (reserved.includes(name)) throw new Error("reserved tool name");
        const previous = components.current("tool", name);
        // The rule the ADAPT kernel entry already enforces: a revision during ADAPT goes through the
        // reflect path, which is where the trial and its predicate get registered.
        if (previous && isAdaptActive()) throw new Error("revise existing tools with ctx.revise or reflect_component in ADAPT");
        const item = await system.publishWorkspace(rec);
        if (previous?.version === item.version) { published.push({ name, version: item.version, unchanged: true }); continue; }
        components.recordChange("tool", name, cycle, cycle);
        recordProcess({ type: "component_change", kind: "tool", name, version: item.version, op: previous ? "redefine" : "define" });
        mountTool(name);
        syncExportTools();
        published.push({ name, version: item.version });
      } catch (error) {
        components.recordPublishFailure(name, cycle, cycle, String(error));
        published.push({ name, rejected: String(error) });
        stoppedBy = name;
      }
    }
    return { published, reflected, publicationDiscard };
  };
  const runRole = async (role: "digest" | "sensor" | "checker" | "invariant", args: Record<string, unknown>, sequence: number) => {
    if (!prime[0]) return;
    // Only this hook's entries are refreshed; another role's observation must survive. Clearing them
    // up front also drops entries for tools that no longer match (retired, ineligible, policy-denied).
    for (const key of [...latestRoleOutputs.keys()]) if (key.startsWith(`${role}:`)) latestRoleOutputs.delete(key);
    const wantSensor = isSensorRole(role);
    const matching = components.list("tool").filter(tool => eligible(tool)
      && (wantSensor ? isSensorRole(roleOf(tool)) : roleOf(tool) === "checker")
      && (!activePolicy || activePolicy.use.tools.componentAllow.some(ref => ref.name === tool.name && ref.version === tool.version)));
    if (!autoBindEnabled) {
      if (matching.length > 0) recordProcess({ type: "auto_binding_skipped", hook: role, count: matching.length });
      return;
    }
    for (const item of matching) {
      const roleResult = !kernelEnabled()
        ? await pythonSubprocessInvoke(item.name, item.body, args)
        : (await python.run({ invoke: { name: item.name, source: item.body, args } },
          async () => ({ error: "host access is disabled during automatic tool checks" }))).result;
      const output = roleResult.value;
      const valid = !roleResult.error && (wantSensor ? output && typeof output === "object" && !Array.isArray(output)
        : output && typeof output === "object" && typeof output.done === "boolean"
          && (output.progress === undefined || typeof output.progress === "number" && Number.isFinite(output.progress))
          && (output.violations === undefined || Array.isArray(output.violations) && output.violations.every((value: unknown) => typeof value === "string")));
      const error = valid ? "" : String(roleResult.error ?? `invalid ${role} result`);
      // Nothing reads `done` or `violations` and the submission proceeds either way, so a checker's
      // verdict is an observation, not a block or a rewrite of the action.
      const checkerReported = !wantSensor && Boolean(valid && (output.done === true || (Array.isArray(output.violations) && output.violations.length > 0)));
      // The same declared flag ctx.signal() reads, counted here so a rate exists at all. Keyed by the
      // unit's input sequence, not by the public event: a detector runs on both the input and the
      // receipt of one unit, and counting both would report two occurrences where there was one.
      if (valid && output && typeof output === "object" && !Array.isArray(output) && output.fired === true) {
        recordDetectorFire(item.name, lastTaskSequence);
      }
      components.recordInvocation("tool", item.name, cycle, cycle, { ok: Boolean(valid), action_producing: false, witness: error });
      // Automatic role runs happen on the input/receipt sync itself, so this records against
      // the live unitId and actor "task"; no separate event payload fold is needed.
      recordBoundUse(item, Boolean(valid), {
        via: role,
        automatic: true,
        standing: true,
        intervened: false,
        ...(checkerReported ? { observed: true } : {}),
        ...(valid ? {} : { error: error.slice(0, 300) }),
      });
      if (!valid && item.status === "probation") components.markStatus("tool", item.name, "semantic_suspect");
      else if (item.status === "probation") components.markStatus("tool", item.name, "confirmed");
      if (valid && wantSensor) {
        const lastSeq = system.log.list().at(-1)?.seq ?? 0;
        system.continuity.recordDigest(`tool/${item.name}@v${item.version}:${item.hash}`, JSON.stringify(output), lastSeq);
        system.append([{ unitId: system.continuity.snapshot().unitId, actor: "system", kind: "observation", payload: { component: item, output } }]);
      }
      const roleEntry: RoleOutput = { sequence, role, tool: item.name, version: item.version, status: valid ? "ok" : "error",
        ...(valid ? { output } : { error }) };
      latestRoleOutputs.set(`${role}:${item.name}`, roleEntry);
      while (latestRoleOutputs.size > MAX_ROLE_OUTPUTS) {
        latestRoleOutputs.delete(latestRoleOutputs.keys().next().value as string);
      }
      writeFileSync(resolve(root, "role-checks.jsonl"), JSON.stringify(roleEntry) + "\n", { flag: "a" });
    }
  };
  const compactPreview = (value: unknown, limit = 160): string | undefined => {
    if (value === undefined || value === null) return undefined;
    const raw = typeof value === "string" ? value : JSON.stringify(value);
    if (!raw) return undefined;
    return raw.length <= limit ? raw : `${raw.slice(0, limit)}...(${raw.length} chars)`;
  };
  const compactProcessEvent = (event: Record<string, any>) => {
    const { args, arguments: arguments_, result: rawResult, ...rest } = event;
    if (event.type !== "tool") return rest;
    const resObj = rawResult && typeof rawResult === "object" ? rawResult as Record<string, any> : undefined;
    const contentText = Array.isArray(resObj?.content)
      ? resObj.content.map((part: any) => (typeof part?.text === "string" ? part.text : "")).filter(Boolean).join("\n")
      : typeof rawResult === "string" ? rawResult : undefined;
    const argsCompact = (() => {
      if (!args || typeof args !== "object") return compactPreview(args, 120);
      const slim: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(args as Record<string, unknown>)) {
        if (k === "content" || k === "code" || k === "oldText" || k === "newText") {
          const s = typeof v === "string" ? v : JSON.stringify(v ?? "");
          slim[`${k}_bytes`] = Buffer.byteLength(s, "utf8");
        } else {
          slim[k] = typeof v === "string" && v.length > 140 ? compactPreview(v, 140) : v;
        }
      }
      return slim;
    })();
    const rawResultBytes = rawResult !== undefined ? Buffer.byteLength(JSON.stringify(rawResult), "utf8") : 0;
    return {
      ...rest,
      ...(argsCompact !== undefined ? { args_summary: argsCompact } : {}),
      ...(contentText ? { result_preview: compactPreview(contentText, 180) } : {}),
      ...(rawResultBytes > 0 ? { result_bytes: rawResultBytes } : {}),
    };
  };
  const replayEnabled = options.evolutionEnabled && options.historicalTraceReplay === true;
  let replaysThisUnit = 0;
  const replayParams = Type.Object({
    source: Type.Union([Type.Literal("receipts"), Type.Literal("jobs")]),
    from_sequence: Type.Optional(Type.Integer({ minimum: 1 })),
    through_sequence: Type.Optional(Type.Integer({ minimum: 1 })),
    predicate: Type.String({ minLength: 1, maxLength: 2000 }),
  }, { additionalProperties: false });
  const replayDescription = "Check synchronized historical facts in isolated JS, without host access. predicate: r => true (holds), false (counterexample), or null (not applicable). receipts: status, valid, score, scope; jobs: state, job_id, elapsed_s, requested_wall_s, max_wall_s, exit_code, end_reason. Up to 8 recent samples and 2 calls per unit. Retrospective, not counterfactual.";
  const executeReplay = async (boundary: number, args: Record<string, any>) => {
    const { source, predicate } = args;
    const from = args.from_sequence ?? 1;
    const through = args.through_sequence ?? boundary;
    if ((source !== "receipts" && source !== "jobs") || typeof predicate !== "string" || !predicate.trim() || predicate.length > 2000
        || !Number.isSafeInteger(from) || !Number.isSafeInteger(through) || from < 1 || through < from || through > boundary) {
      return result("expected a supported source, nonempty JS predicate and sequence range within synchronized history", true);
    }
    const remainingMs = () => {
      const ctrl = system.control.scientificControlStatus();
      return ctrl.budgets.maxWallMs === undefined ? 2000 : ctrl.budgets.maxWallMs - ctrl.elapsedMs;
    };
    if (remainingMs() < 100 || replaysThisUnit >= 2) return result("history replay budget unavailable", true);
    replaysThisUnit++;
    const started = performance.now();
    try {
      const path = source === "receipts" ? historyPath : processPath;
      if (existsSync(path) && statSync(path).size > 8 * 1024 * 1024) return result("history exceeds the replay scan limit", true);
      const samples = new Map<string | number, TraceSample>();
      let excluded = 0;
      for (const row of records(path)) {
        if (!Number.isSafeInteger(row.sequence) || row.sequence < from || row.sequence > through) continue;
        if (source === "receipts" && row.type === "receipt") {
          const r = row.receipt ?? row;
          if (!settlementOf(r).settled || settlementOf(r).duplicate || isCacheHitReceipt(r) || r.infra_error === true || r.status === "environment_error") { excluded++; continue; }
          const key = receiptRef(r) ?? row.sequence;
          if (samples.has(key)) { excluded++; continue; }
          samples.set(key, { ref: row.sequence, facts: traceFacts(r, ["status", "valid", "score", "scope", "metric_definition", "evaluator_version"]) });
        } else if (source === "jobs" && (row.type === "job_completed" || row.type === "job_canceled") && typeof row.job_id === "string") {
          const key = row.job_id;
          if (samples.has(key)) { excluded++; continue; }
          samples.set(key, { ref: key, facts: traceFacts(row, ["job_id", "state", "exit_code", "elapsed_s", "requested_wall_s", "max_wall_s", "end_reason"]) });
        }
      }
      const selected = [...samples.values()].slice(-MAX_TRACE_SAMPLES);
      const replay = await replayTrace(selected, predicate, Math.min(remainingMs(), 2000 - (performance.now() - started)));
      const report = { mode: "retrospective", source, from_sequence: from, through_sequence: through, total: samples.size, excluded,
        sampled: selected.length, unselected: samples.size - selected.length,
        verdict: replay.passed + replay.counterexamples === 0 ? "unknown" : "observed",
        ...replay, elapsed_ms: Math.ceil(performance.now() - started) };
      recordProcess({ type: "historical_trace_replay", ...report });
      return result(report);
    } catch {
      return result("history replay unavailable; no result inferred", true);
    }
  };
  const readProcessEvidenceParams = Type.Object({
    source: Type.Union([Type.Literal("process"), Type.Literal("reviews"), Type.Literal("checks"), Type.Literal("public"), Type.Literal("findings")]),
    offset: Type.Optional(Type.Number()), limit: Type.Optional(Type.Number()), event_type: Type.Optional(Type.String()),
    actor: Type.Optional(Type.String()), from_tail: Type.Optional(Type.Boolean()), raw: Type.Optional(Type.Boolean()),
  });
  const readProcessEvidenceDesc = "Read synchronized records from source in {process, reviews, checks, public, findings}. Common event_type values — process: tool, bash_audit, usage, control_consumption, component_change, probe, experiment_pinned, experiment_resolved, experiment_expired, experiment_superseded, tool_import_use, workflow_solve_step, workflow_unit_outcome; public: input, receipt. Supports filtering by event_type/actor, from_tail, and raw; returns at most 50 records (<=6000 chars).";
  const executeReadProcessEvidence = async (boundarySequence: number, args: Record<string, any>) => {
    const offset = Number.isSafeInteger(args.offset) ? Number(args.offset) : 0;
    const limit = Number.isSafeInteger(args.limit) ? Number(args.limit) : 20;
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1)
      return result("offset must be nonnegative and limit positive integers", true);
    const rawSource = args.source === "process" ? records(processPath).filter(event => event.sequence <= boundarySequence)
      : args.source === "reviews" ? records(reviewsPath).filter(event => event.sequence < boundarySequence
          || (event.sequence === boundarySequence && (event.pass === 1 || event.pass === 2)))
      : args.source === "checks" ? ["memory-checks.jsonl", "role-checks.jsonl", "loop-methods.jsonl", "loop-checks.jsonl", "orchestration-decisions.jsonl"]
          .flatMap(file => records(resolve(root, file)).filter(event => event.sequence <= boundarySequence).map(event => ({ source: file, ...event })))
          .sort((left, right) => left.sequence - right.sequence)
      : args.source === "findings" ? records(findingsPath).filter(item => item.sequence <= boundarySequence)
      : args.source === "public" ? history().filter(event => event.sequence <= boundarySequence)
      : undefined;
    if (!rawSource) return result("unknown evidence source", true);
    const filtered = rawSource.filter((item: any) => {
      if (typeof args.event_type === "string" && args.event_type && String(item?.type ?? "") !== args.event_type) return false;
      if (typeof args.actor === "string" && args.actor && String(item?.actor ?? "") !== args.actor) return false;
      return true;
    });
    if (filtered.length === 0 && (args.event_type || args.actor)) {
      const available_event_types = [...new Set(rawSource.map((item: any) => String(item?.type ?? "")).filter(Boolean))].sort().slice(0, 20);
      const available_actors = [...new Set(rawSource.map((item: any) => String(item?.actor ?? "")).filter(Boolean))].sort().slice(0, 10);
      return result({
        total: 0,
        returned: 0,
        next_offset: null,
        records: [],
        available_event_types,
        available_actors,
        hint: "No records matched event_type/actor filter; use one of available_event_types or omit event_type.",
      });
    }
    const cappedLimit = Math.min(limit, 50);
    const sliceStart = args.from_tail === true
      ? Math.max(0, filtered.length - offset - cappedLimit)
      : offset;
    const sliceEnd = args.from_tail === true
      ? Math.max(0, filtered.length - offset)
      : offset + cappedLimit;
    const picked: any[] = [];
    let chars = 0;
    const MAX_CHARS = 6000;
    const MAX_RECORD_CHARS = 1200;
    for (const rec of filtered.slice(sliceStart, sliceEnd)) {
      let view = args.raw === true ? rec : args.source === "process" ? compactProcessEvent(rec) : rec;
      let serialized = JSON.stringify(view);
      if (serialized.length > MAX_RECORD_CHARS) {
        const capped: any = { ...view, truncated: true };
        if (typeof capped.task?.prompt === "string") capped.task = { ...capped.task, prompt: capped.task.prompt.slice(0, MAX_RECORD_CHARS) };
        if (typeof capped.receipt?.observation === "string") capped.receipt = { ...capped.receipt, observation: capped.receipt.observation.slice(0, MAX_RECORD_CHARS) };
        if (typeof capped.text === "string") capped.text = capped.text.slice(0, MAX_RECORD_CHARS);
        view = capped;
        serialized = JSON.stringify(view);
      }
      if (picked.length === 0 && serialized.length > MAX_CHARS) {
        view = {
          sequence: (view as any)?.sequence,
          type: (view as any)?.type,
          actor: (view as any)?.actor,
          truncated: true,
          full_chars: serialized.length,
          preview: serialized.slice(0, MAX_CHARS - 200),
        };
        serialized = JSON.stringify(view);
      }
      if (picked.length > 0 && chars + serialized.length > MAX_CHARS) break;
      picked.push(view);
      chars += serialized.length;
    }
    const nextOffset = args.from_tail === true
      ? (sliceStart > 0 ? offset + picked.length : null)
      : (sliceStart + picked.length < filtered.length ? sliceStart + picked.length : null);
    return result({ total: filtered.length, returned: picked.length, next_offset: nextOffset, records: picked });
  };
  const executePythonInspect = async (args: Record<string, any>, signal?: AbortSignal) => {
    const before = components.list().map(item => `${item.kind}/${item.name}@${item.version}`).join("|");
    await restorePythonState();
    const cell = await python.run({ code: args.code, bindings: pythonBindings() }, async (request: KernelRequest) => {
      if (request.t === "publish_tool") {
        if (!allowComponentPublication) return { error: "online evolution is disabled: @tool publication is blocked in this arm" };
        if (!prime[0]) return { error: "automatic tool publication requires P1" };
        const name = String(request.name);
        try {
          if (reserved.includes(name)) throw new Error("reserved tool name");
          const previous = components.current("tool", name);
          if (previous) throw new Error("revise existing tools with reflect_component in ADAPT");
          const role = request.role == null ? undefined : String(request.role);
          if (role && !(TOOL_ROLES as readonly string[]).includes(role)) throw new Error("invalid tool role");
          const item = await system.publishWorkspace(request);
          components.recordChange("tool", name, cycle, cycle);
          recordProcess({ type: "component_change", kind: "tool", name, version: item.version, op: "define" });
          mountTool(name);
          syncExportTools();
          return { result: { version: item.version } };
        } catch (error) {
          components.recordPublishFailure(name, cycle, cycle, String(error));
          return { error: String(error) };
        }
      }
      if (request.t === "harness" && ["overview", "search", "get"].includes(String(request.op)))
        return handleHarness(request);
      return { error: "host mutation and consult are disabled during ADAPT" };
    }, signal);
    recordBoundUses(cell.result);
    system.activate();
    const output: ReturnType<typeof result> & { mutated?: boolean } = result(cell.result, Boolean(cell.result.error));
    if (before !== components.list().map(item => `${item.kind}/${item.name}@${item.version}`).join("|")) {
      output.content[0].text += "\n[ADAPT component publication recorded]";
      output.mutated = true;
    }
    return output;
  };
  const snapshotProtectedTargets = (): ProtectedSnap[] => {
    const protectedPaths = (workspacePolicy?.protectedTargetFiles ?? []).map(p => resolve(p));
    return protectedPaths.map(path => {
      if (!existsSync(path)) return { path, existed: false };
      try {
        const bytes = readFileSync(path);
        return { path, existed: true, bytes, sha: createHash("sha256").update(bytes).digest("hex") };
      } catch {
        return { path, existed: false };
      }
    });
  };
  const verifyAndRevertProtectedTargets = (snapshots: ProtectedSnap[]): boolean => {
    let tampered = false;
    for (const snap of snapshots) {
      const existsNow = existsSync(snap.path);
      const shaNow = existsNow ? (() => { try { return createHash("sha256").update(readFileSync(snap.path)).digest("hex"); } catch { return ""; } })() : undefined;
      if (snap.existed !== existsNow || snap.sha !== shaNow) {
        tampered = true;
        try {
          if (snap.existed && snap.bytes !== undefined) {
            try { chmodSync(snap.path, 0o644); } catch { /* ignore */ }
            writeFileSync(snap.path, snap.bytes);
          } else if (existsNow) {
            unlinkSync(snap.path);
          }
        } catch { /* best effort revert */ }
      }
    }
    return tampered;
  };
  const diffChangedComponents = (beforeSnapshot: Map<string, { version: number; hash: string; retired: boolean }>) =>
    components.list().flatMap(item => {
      const prior = beforeSnapshot.get(`${item.kind}/${item.name}`);
      if (prior && prior.version === item.version && prior.hash === item.hash && prior.retired === Boolean(item.retired)) return [];
      const role = roleOf(item);
      return [{ kind: item.kind, name: item.name, version: item.version,
        ...(role ? { role: String(role) } : {}),
        summary: (item.summary ?? "").slice(0, 120),
        ...(item.retired ? { retired: true } : {}) }];
    });
  const parseNextExperiment = (rawExp: unknown): PinnedExperimentInput | undefined => {
    if (!rawExp || typeof rawExp !== "object" || Array.isArray(rawExp)) return undefined;
    const obj = rawExp as Record<string, unknown>;
    const hypothesis = String(obj.hypothesis ?? "").trim();
    const test = String(obj.test ?? "").trim();
    const expected = String(obj.expected ?? "").trim();
    if (!hypothesis || !test || !expected) return undefined;
    const rawFalsifier = typeof obj.falsifier === "string" ? obj.falsifier.trim() : "";
    const hasExplicitTtl = obj.ttl !== undefined && obj.ttl !== null && Number.isFinite(Number(obj.ttl));
    const ttl = hasExplicitTtl ? Math.min(6, Math.max(1, Math.floor(Number(obj.ttl)))) : undefined;
    const recommended = Array.isArray(obj.recommended_components)
      ? obj.recommended_components.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
        .slice(0, 6).map(item => item.trim().slice(0, 80))
      : [];
    return {
      hypothesis, test, expected,
      ...(rawFalsifier ? { falsifier: rawFalsifier } : {}),
      ...(ttl !== undefined ? { ttl } : {}),
      ...(recommended.length ? { recommended_components: recommended } : {}),
    };
  };
  const refreshActivePolicyAfterAdapt = async () => {
    if (!prime[2]) return;
    const currentOrch = loopComponentName ? components.current("orchestration", loopComponentName) : undefined;
    if (currentOrch && eligible(currentOrch) && isExecutablePolicy(currentOrch.body)) {
      const { refs, view } = buildExecutablePolicyView(false, false);
      const evaluated = await system.evaluatePolicy({ kind: "activated", id: 0 }, {
        source: currentOrch,
        view,
        bounds: {
          nativeAllowed: [], nativeRequired: [],
          componentsAllowed: refs.filter(ref => ref.kind === "tool").map(ref => ref.name),
          maxActionsPerPass: 0, maxActionsPerCall: 0, remainingPassActions: 0,
        },
      });
      activePolicy = evaluated.effective;
      activeRawPolicy = evaluated.policy;
      recomputeControls({ execPolicy: activePolicy, execSource: currentOrch });
    } else {
      activePolicy = undefined;
      activeRawPolicy = undefined;
      recomputeControls();
    }
  };
  const proposalIdForPin = (pinId: string) => pinId.replace(/^exp@/, "prop@");
  const pinIdForProposal = (proposalId: string) => proposalId.replace(/^prop@/, "exp@");
  const activeProposalStatuses = new Set(["proposed", "accepted", "deferred"]);
  const transitionProposalWith = (id: string, patch: Partial<TaskProposal>) =>
    transitionProposal(proposalsPath, id, patch);
  const recordStateUpdate = (actor: TaskStateActor, acceptedFields: string[], ignoredFields: string[] = [], evidenceRefs: string[] = []) => {
    recordProcess({
      type: "state_update",
      actor,
      fields: acceptedFields,
      ...(ignoredFields.length ? { ignored_fields: ignoredFields } : {}),
      ...(evidenceRefs.length ? { evidence_refs: evidenceRefs.slice(0, 8) } : {}),
    });
  };
  const recordTaskStateFromTask = (
    patch: TaskStatePatch,
    actor: TaskStateActor = "task",
    opts: { evidence_refs?: string[]; record?: boolean } = {},
  ) => {
    const { accepted, acceptedFields, ignoredFields } = filterTaskStatePatch(patch, actor);
    const merged = mergeTaskState(readTaskStateSafe(), accepted, actor, currentUnitNumber());
    if (acceptedFields.length > 0) writeTaskState(taskStatePath, merged);
    if (opts.record !== false) recordStateUpdate(actor, acceptedFields, ignoredFields, opts.evidence_refs ?? []);
    const ownerHint = actor === "adapt"
      ? "ADAPT owns bottlenecks, tried, observations (propose experiments via finish_evolution)"
      : "TASK owns hypothesis, next_step, working_set, active_proposal, stale_after_unit";
    return {
      state: merged,
      accepted_fields: acceptedFields,
      ignored_fields: ignoredFields,
      ...(ignoredFields.length > 0 ? { note: `ignored non-${actor}-owned field(s): ${ignoredFields.join(", ")}; ${ownerHint}` } : {}),
    };
  };
  const policyStateForWorkflow = () => readTaskStateSafe().policy_state;
  const rememberPolicyState = (value: unknown) => {
    const error = policyStateError(value);
    if (error) return { ok: false, error };
    // Not a state_update event: the ADAPT dossier lists those, and the outer program's own notes
    // must not spend an arm's prompt budget. Its own type keeps the write auditable in process
    // evidence while staying out of every projection — size only, never the contents.
    recordTaskStateFromTask({ policy_state: value as Json }, "host", { record: false });
    // Byte length, the measure the size guard refuses on; .length is UTF-16 code units and would
    // disagree with the limit the program was told about for anything non-ASCII.
    recordProcess({ type: "policy_state_write", bytes: Buffer.byteLength(JSON.stringify(value ?? null), "utf8") });
    return { ok: true, value: { stored: true } };
  };
  const createProposalFromAdapt = (boundarySequence: number, exp: PinnedExperimentInput | undefined, track: string) => {
    if (!exp) return undefined;
    const defaultTtl = Math.max(2, Number(options.defaultEvolution?.noProgressCooldown ?? 2) || 2);
    const ttl = Math.min(6, Math.max(1, Math.floor(Number(exp.ttl ?? defaultTtl) || defaultTtl)));
    const id = `prop@${boundarySequence}`;
    for (const prior of readProposalsSafe()) {
      if (prior.id !== id && (prior.status === "proposed" || prior.status === "deferred")) {
        transitionProposalWith(prior.id, { status: "superseded", reason: `superseded_by ${id}`, superseded_by: id });
        recordProcess({ type: "proposal_superseded", id: prior.id, superseded_by: id, proposal_id: prior.id });
      }
    }
    const proposer = activeAdaptTurn ? "adapt" : "adapt";
    const existing = readProposalsSafe().find(item => item.id === id);
    const proposal: TaskProposal = {
      id,
      boundary_sequence: boundarySequence,
      status: "proposed",
      hypothesis: exp.hypothesis,
      test: exp.test,
      expected: exp.expected,
      ...(exp.falsifier ? { falsifier: exp.falsifier } : {}),
      ...(exp.recommended_components?.length ? { recommended_components: exp.recommended_components.slice(0, 6) } : {}),
      ttl,
      age: 0,
      track,
      ...(existing?.reason ? { reason: existing.reason } : {}),
      ...(existing?.outcome ? { outcome: existing.outcome } : {}),
      ...(existing?.evidence_refs ? { evidence_refs: existing.evidence_refs } : {}),
      ...(existing?.created_at ? { created_at: existing.created_at } : {}),
      created_at: existing?.created_at ?? new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    appendProposal(proposalsPath, proposal);
    recordProcess({
      type: "proposal_created",
      proposal_id: id,
      id,
      proposer,
      track,
      hypothesis: proposal.hypothesis,
      test: proposal.test,
      expected: proposal.expected,
      ...(proposal.recommended_components ? { recommended_components: proposal.recommended_components } : {}),
      ttl,
    });
    return proposal;
  };
  /** ADAPT's next_experiment only records a `proposed` proposal. TASK's explicit
   *  respond_proposal(accept) is what activates an experiment (pinned-experiment.json). */
  const applyPinnedExperiment = (boundarySequence: number, exp: PinnedExperimentInput | undefined, track: string) =>
    createProposalFromAdapt(boundarySequence, exp, track);
  const activePinForProposal = (id: string, pin = readPinnedExperiment()) => {
    if (!pin) return undefined;
    const pinProposal = pin.proposal_id ?? proposalIdForPin(pin.id);
    return pinProposal === id ? pin : undefined;
  };
  const retirePin = (
    pin: PinnedExperiment,
    status: "superseded" | "expired",
    detail: { superseded_by?: string; receipt_status?: string; expiry_reason?: string; atBoundary: number },
  ) => {
    appendExperimentOutcome({
      ...pin,
      settled_at_boundary: detail.atBoundary,
      status,
      ...(detail.superseded_by ? { superseded_by: detail.superseded_by } : {}),
      ...(detail.receipt_status ? { receipt_status: detail.receipt_status } : {}),
      ...(detail.expiry_reason ? { expiry_reason: detail.expiry_reason } : {}),
    });
    clearPinnedExperiment();
  };
  const readTaskSignals = (): Record<string, unknown> => {
    const receipts = publicReceipts;
    const summary = deriveScoreSummary(receipts);
    const latest = summary.latest;
    const recentScores = summary.scored.slice(-5).map(entry => entry.score);
    const recentDeltas = receipts.slice(-5).map(item => typeof (item as Record<string, any>)?.delta_vs_parent === "number" ? (item as Record<string, any>).delta_vs_parent
      : (typeof (item as Record<string, any>)?.improved === "boolean" ? ((item as Record<string, any>).improved ? "improved" : "no_gain") : undefined)).filter(item => item !== undefined);
    const latestBreakdown = extractPublicBreakdown(latest);
    const bestBreakdown = extractPublicBreakdown(summary.best?.receipt);
    const breakdownDelta = summary.comparable ? breakdownDifference(latestBreakdown, bestBreakdown) : undefined;
    const bestRef = summary.best ? receiptRef(summary.best.receipt) : undefined;
    const bestScope = summary.best ? receiptScope(summary.best.receipt) : undefined;
    const historyEvents = history().filter(item => item.type === "receipt");
    const recent = historyEvents.slice(-5).map(item => item.receipt ?? item);
    const duplicatesRecent = recent.filter(item => Boolean(item.duplicate || item.decision === "duplicate_submission")).length;
    const invalidsRecent = recent.filter(item => item.valid === false && !item.duplicate).length;
    const grounding = summarizeReceiptGrounding(receipts);
    const measureSummary = summarizeReceiptMeasures(receipts);
    const latestReceipt = summary.latest as Record<string, any> | undefined;
    const latestActionId = typeof latestReceipt?.action_id === "string" ? latestReceipt.action_id : undefined;
    const linkedToExperiment = Boolean(latestReceipt && (
      (latestActionId && (actionProposalLinks.has(latestActionId)
        || readProposalsSafe().some(proposal => (proposal.linked_submissions ?? []).some(item => item.action_id === latestActionId))))
      || latestReceipt.proposal_id || latestReceipt.experiment_id
    ));
    const showMeasures = measureSummary && (measureSummary.notable || linkedToExperiment);
    return {
      best_score: summary.best?.score,
      last_score: summary.latestScore,
      last_delta_vs_parent: typeof (latest as Record<string, any> | undefined)?.delta_vs_parent === "number" ? (latest as Record<string, any>).delta_vs_parent : undefined,
      no_progress_streak: noProgressStreak,
      small_positive_gain_streak: smallPositiveGainStreak,
      plateau_active: typeof (latest as Record<string, any> | undefined)?.plateau_active === "boolean" ? (latest as Record<string, any>).plateau_active : undefined,
      duplicates_recent: duplicatesRecent,
      invalids_recent: invalidsRecent,
      local_ok_official_failed: localOkOfficialFailedCount,
      recent_scores: recentScores,
      recent_deltas: recentDeltas,
      ...(latestBreakdown ? { latest_breakdown: latestBreakdown } : {}),
      ...(bestBreakdown ? { best_breakdown: bestBreakdown } : {}),
      ...(breakdownDelta ? { breakdown_delta: breakdownDelta } : {}),
      ...(bestRef ? { best_ref: bestRef } : {}),
      ...(bestScope ? { best_scope: bestScope } : {}),
      ...(summary.deltaVsBest !== undefined ? { delta_vs_best: summary.deltaVsBest } : {}),
      ...(() => {
        const p = deriveScoreProgress(publicReceipts);
        return { ...(p.previousBestScore !== undefined ? { previous_best_score: p.previousBestScore } : {}),
          ...(p.previousBestRef ? { previous_best_ref: p.previousBestRef } : {}),
          ...(p.scoreProgress !== undefined ? { score_progress: p.scoreProgress } : {}),
          ...(p.relativeProgress !== undefined ? { relative_progress: p.relativeProgress } : {}) };
      })(),
      latest_is_best: summary.latestIsBest,
      comparable: summary.comparable,
      grounding,
      ...(showMeasures && measureSummary ? {
        measures: measureSummary,
        measures_summary: formatMeasuresSummary(measureSummary),
      } : {}),
    };
  };
  const experimentOutcomeLines = (limit = 2) =>
    readExperimentOutcomes().slice(-limit).map((outcome: Record<string, any>) => formatExperimentOutcome(outcome));
  const activeExperimentView = () => {
    const pin = readPinnedExperiment();
    if (!pin) return undefined;
    return {
      id: pin.id,
      proposal_id: pin.proposal_id ?? proposalIdForPin(pin.id),
      age: pin.age,
      ttl: pin.ttl,
      hypothesis: pin.hypothesis,
      test: pin.test,
      expected: pin.expected,
      ...(pin.falsifier ? { falsifier: pin.falsifier } : {}),
    };
  };
  const TRUSTED_VERIFICATION_SOURCES = new Set(["evaluator", "checker"]);
  type CertificateAssessment = { status: string; verified: boolean; target?: string; scope?: string; source?: string };
  const certificateVerificationOf = (record: Record<string, any>, ref: string): { target: string; scope: string; source: string } | undefined => {
    if (!record || typeof record !== "object") return undefined;
    const directRef = typeof record.certificate_ref === "string" ? record.certificate_ref.trim()
      : typeof record.cert_ref === "string" ? record.cert_ref.trim() : "";
    const explicit = Boolean(ref) && directRef === ref;
    const eventRef = Boolean(ref) && !directRef && typeof record.ref === "string" && record.ref.trim() === ref
      && ["certificate_verification", "checker_verification", "verification"].includes(String(record.type ?? ""));
    if (!explicit && !eventRef) return undefined;
    const verification = record.verification && typeof record.verification === "object" && !Array.isArray(record.verification)
      ? record.verification as Record<string, any>
      : record.certificate_verification && typeof record.certificate_verification === "object" && !Array.isArray(record.certificate_verification)
        ? record.certificate_verification as Record<string, any> : undefined;
    const statusWord = String(verification?.status ?? "").toLowerCase();
    const verified = verification?.verified === true || record.certificate_verified === true || record.verified === true
      || statusWord === "verified" || statusWord === "proven" || statusWord === "supported";
    const source = String(verification?.source ?? record.source ?? record.provenance ?? "").toLowerCase();
    const rawTarget = verification?.target ?? record.target;
    const rawScope = verification?.scope ?? record.scope;
    const target = typeof rawTarget === "string" ? rawTarget.trim() : "";
    const scope = typeof rawScope === "string" ? rawScope.trim() : "";
    if (!verified || !TRUSTED_VERIFICATION_SOURCES.has(source) || !target || !scope) return undefined;
    return { target, scope, source };
  };
  /** A certificate_ref is only a verified bound when a trusted evaluator/checker verification
   *  names a target and scope; otherwise it stays an unverified artifact. */
  const certificateAssessment = (ref: string, extra?: Record<string, any>): CertificateAssessment => {
    const candidates: Array<Record<string, any>> = [];
    if (extra) candidates.push(extra);
    for (const raw of publicReceipts) if (raw && typeof raw === "object") candidates.push(raw as Record<string, any>);
    for (const event of history()) {
      if (!event || typeof event !== "object") continue;
      candidates.push(event.type === "receipt" ? ((event as any).receipt ?? event) : event as Record<string, any>);
    }
    for (const event of records(processPath)) if (event && typeof event === "object") candidates.push(event as Record<string, any>);
    for (const candidate of candidates) {
      const verification = certificateVerificationOf(candidate, ref);
      if (verification) return { status: "verified bound", verified: true, ...verification };
    }
    return { status: "certificate artifact (unverified)", verified: false };
  };
  const certificateSummary = () => {
    const refs = new Set<string>();
    for (const proposal of readProposalsSafe()) {
      if (typeof proposal.certificate_ref === "string" && proposal.certificate_ref.trim()) refs.add(proposal.certificate_ref.trim());
    }
    for (const outcome of readExperimentOutcomes()) {
      if (typeof outcome?.certificate_ref === "string" && outcome.certificate_ref.trim()) refs.add(outcome.certificate_ref.trim());
    }
    for (const raw of publicReceipts) {
      const receipt = raw as Record<string, any>;
      if (typeof receipt?.certificate_ref === "string" && receipt.certificate_ref.trim()) refs.add(receipt.certificate_ref.trim());
    }
    return [...refs].map(ref => ({ ref, ...certificateAssessment(ref) }));
  };
  const taskStateForView = () => taskStateView(readTaskStateSafe(), { resolveBasis: evidenceBasisFor });
  type BasisResolution = { basis: string; label: string };
  /** Derive evidence strength from cited refs instead of trusting an agent's self-report. */
  const evidenceBasisFor = (refs: string[] | undefined, actor: TaskStateActor): BasisResolution => {
    const actorLabel = actor === "task" ? "task" : actor === "adapt" ? "adapt" : "host";
    const list = (refs ?? []).map(ref => String(ref).trim()).filter(Boolean).slice(0, 4);
    if (!list.length) return { basis: `assertion (by ${actorLabel})`, label: `${actorLabel} assertion` };
    type Candidate = { rank: number; kind: "verified" | "measured" | "local_probe"; ref?: string; scope?: string; target?: string };
    let best: Candidate | undefined;
    const consider = (rank: number, kind: Candidate["kind"], ref?: string, scope?: string, target?: string) => {
      if (!best || rank > best.rank) best = { rank, kind, ...(ref ? { ref } : {}), ...(scope ? { scope } : {}), ...(target ? { target } : {}) };
    };
    const historyEvents = history();
    const processEvents = records(processPath);
    const memoryChecks = records(resolve(root, "memory-checks.jsonl"));
    const roleChecks = records(resolve(root, "role-checks.jsonl"));
    const receiptBasis = (receipt: Record<string, any>, ref: string) => {
      const settlement = settlementOf(receipt);
      if (!settlement.settled || !settlement.valid || settlement.duplicate || isCacheHitReceipt(receipt)) return;
      const source = String(receipt.source ?? receipt.provenance ?? "").toLowerCase();
      const certRef = typeof receipt.certificate_ref === "string" ? receipt.certificate_ref.trim() : "";
      const verification = certRef ? certificateVerificationOf(receipt, certRef) : undefined;
      if (verification) consider(4, "verified", ref, verification.scope, verification.target);
      else if (source === "checker" && receipt.verified === true && typeof receipt.target === "string" && receipt.target.trim() && typeof receipt.scope === "string" && receipt.scope.trim()) {
        consider(4, "verified", ref, receipt.scope.trim(), receipt.target.trim());
      } else consider(2, "measured", ref, receiptScope(receipt));
    };
    for (const ref of list) {
      if (/^(?:probe|local|local_probe|local_result)[:@]/i.test(ref)) {
        consider(3, "local_probe", ref.startsWith("probe:") ? ref.slice("probe:".length) : ref);
        continue;
      }
      const certMatch = /^(?:certificate_ref|certificate|cert)[:@](.+)$/i.exec(ref);
      if (certMatch) {
        const assessment = certificateAssessment(certMatch[1]);
        if (assessment.verified) consider(4, "verified", ref, assessment.scope, assessment.target);
        continue;
      }
      const checkMatch = /^(?:checker|check)[:@](.+)$/i.exec(ref);
      if (checkMatch) {
        const name = checkMatch[1].toLowerCase();
        const verified = memoryChecks.some(rec => String(rec.status ?? "") === "supported" && String(rec.memory ?? "").toLowerCase().includes(name))
          || roleChecks.some(rec => String(rec.role ?? "") === "checker" && String(rec.status ?? "") === "ok" && String(rec.tool ?? "").toLowerCase().includes(name))
          || processEvents.some(ev => (ev.type === "checker_verification" || ev.type === "certificate_verification")
            && ev.verified === true && TRUSTED_VERIFICATION_SOURCES.has(String(ev.source ?? "").toLowerCase())
            && typeof ev.target === "string" && String(ev.target).trim() && typeof ev.scope === "string" && String(ev.scope).trim()
            && String(ev.name ?? ev.component ?? ev.check ?? "").toLowerCase().includes(name));
        if (verified) consider(4, "verified", ref);
        continue;
      }
      const seqMatch = /^(?:seq:|#)?(\d+)$/i.exec(ref);
      if (seqMatch) {
        const seq = Number(seqMatch[1]);
        const publicEvent = historyEvents.find(ev => ev.sequence === seq);
        if (publicEvent?.type === "receipt") receiptBasis((publicEvent.receipt ?? publicEvent) as Record<string, any>, ref);
        const proc = processEvents.filter(ev => ev.sequence === seq);
        if (proc.some(ev => ev.type === "probe" && ev.target_tampered !== true)) consider(3, "local_probe", ref);
        if (proc.some(ev => ev.type === "local_evidence" || ev.type === "probe_result")) consider(3, "local_probe", ref);
        if (proc.some(ev => ev.type === "orient_decision" && ev.decision === "probe")) consider(3, "local_probe", ref);
        const verifiedEvent = proc.find(ev => (ev.type === "checker_verification" || ev.type === "certificate_verification")
          && ev.verified === true && TRUSTED_VERIFICATION_SOURCES.has(String(ev.source ?? "").toLowerCase())
          && typeof ev.target === "string" && String(ev.target).trim() && typeof ev.scope === "string" && String(ev.scope).trim());
        if (verifiedEvent) consider(4, "verified", ref, String(verifiedEvent.scope), String(verifiedEvent.target));
        if (memoryChecks.some(rec => rec.sequence === seq && rec.status === "supported")) consider(4, "verified", ref);
        if (roleChecks.some(rec => rec.sequence === seq && rec.role === "checker" && rec.status === "ok")) consider(4, "verified", ref);
        continue;
      }
      const actionMatch = /^action:(.+)$/i.exec(ref);
      if (actionMatch) {
        const id = actionMatch[1];
        const event = historyEvents.find(ev => ev.type === "receipt" && String(((ev.receipt ?? ev) as Record<string, any>).action_id ?? "") === id);
        if (event) receiptBasis((event.receipt ?? event) as Record<string, any>, ref);
      }
    }
    if (!best) return { basis: `assertion (by ${actorLabel})`, label: `${actorLabel} assertion` };
    const resolved: Candidate = best;
    if (resolved.kind === "verified") {
      return { basis: "verified", label: `verified${resolved.ref ? ` ${resolved.ref}` : ""}${resolved.target ? ` target=${resolved.target}` : ""}${resolved.scope ? ` scope=${resolved.scope}` : ""}` };
    }
    if (resolved.kind === "measured") {
      const scope = resolved.scope ?? "unknown";
      return { basis: `measured (scope=${scope})`, label: `measured (scope=${scope})${resolved.ref ? ` ${resolved.ref}` : ""}` };
    }
    return { basis: "local_probe", label: `local_probe${resolved.ref ? ` ${resolved.ref}` : ""}` };
  };
  const readDecisionSnapshot = () => {
    const state = readTaskStateSafe();
    const proposals = readProposalsSafe();
    const signals = readTaskSignals();
    const activeExperiment = activeExperimentView();
    const outcomeLines = experimentOutcomeLines(2);
    return { state, proposals, signals, activeExperiment, outcomeLines };
  };
  type DecisionSnapshot = ReturnType<typeof readDecisionSnapshot>;
  const taskStateBlock = (
    snapshot: DecisionSnapshot = readDecisionSnapshot(),
    opts: { charLimit?: number; includeSignals?: boolean } = {},
  ) => {
    return renderSharedTaskStateBlock(snapshot.state, snapshot.proposals, {
      currentUnit: currentUnitNumber(),
      charLimit: opts.charLimit,
      activeExperiment: snapshot.activeExperiment,
      experimentOutcomeLines: snapshot.outcomeLines,
      signalSummary: opts.includeSignals === false ? undefined : snapshot.signals,
      resolveBasis: evidenceBasisFor,
      certificateStatus: certificateAssessment,
    });
  };
  const recordOrientDecision = (
    args: Record<string, any>,
    opts: { proposalId?: string; experimentId?: string; proposalStatus?: string },
  ) => {
    const decision = String(args?.decision ?? "").trim().toLowerCase();
    const reason = typeof args?.reason === "string" ? args.reason.trim().slice(0, 240) : "";
    const at = new Date().toISOString();
    const unit = currentUnitNumber();
    const probeTool = args?.probe_tool ? String(args.probe_tool).slice(0, 60) : undefined;
    const probeRef = decision === "probe" ? `probe:seq:${syncedSequence}` : undefined;
    recordProcess({
      type: "orient_decision",
      actor: "task",
      decision,
      reason,
      ...(opts.proposalId ? { proposal_id: opts.proposalId } : {}),
      ...(opts.experimentId ? { experiment_id: opts.experimentId } : {}),
      ...(probeTool ? { probe_tool: probeTool } : {}),
      ...(probeRef ? { probe_ref: probeRef, evidence_kind: "local_probe" } : {}),
    });
    recordTaskStateFromTask({
      last_orient: {
        decision, reason, at,
        ...(opts.proposalId ? { proposal_id: opts.proposalId } : {}),
        ...(probeTool ? { probe_tool: probeTool } : {}),
        ...(unit !== undefined ? { unit } : {}),
      },
      ...(decision === "probe" ? {
        probe_result: {
          seq: syncedSequence,
          ...(probeTool ? { tool: probeTool } : {}),
          ...(reason ? { reason } : {}),
          ...(probeRef ? { ref: probeRef } : {}),
          at,
        },
      } : {}),
      ...(decision === "continue" && reason ? { next_step: reason } : {}),
    }, "task", { evidence_refs: opts.proposalId ? [`proposal:${opts.proposalId}`] : [] });
    return {
      ok: true,
      decision,
      reason,
      ...(opts.proposalId ? { proposal_id: opts.proposalId } : {}),
      ...(opts.experimentId ? { experiment_id: opts.experimentId, active: true } : {}),
      ...(opts.proposalStatus ? { proposal_status: opts.proposalStatus } : {}),
      ...(probeRef ? { probe_ref: probeRef, evidence_kind: "local_probe" } : {}),
    };
  };
  const decisionBriefComponents = (proposals: TaskProposal[], workingSet: string[] = []) => {
    const relevantProposals = proposals.filter(item => activeProposalStatuses.has(item.status));
    const recommended = [...relevantProposals.flatMap(item => item.recommended_components ?? []), ...workingSet];
    const names = new Set(recommended.map(ref => String(ref).replace(/@v\d+$/, "")));
    const activeItems = components.list().filter(item => eligible(item)
      && ["tool", "skill", "subagent", "orchestration"].includes(item.kind));
    const relevant = activeItems.filter(item => names.has(`${item.kind}/${item.name}`));
    return relevant.slice(0, 4).map(item => {
      const role = roleOf(item);
      const call = item.kind === "tool" ? `call ${item.name}${role === "library" || role === "probe" ? " (python import)" : ""}`
        : item.kind === "skill" ? `read_component(kind="skill", name="${item.name}")`
          : item.kind === "subagent" ? `consult(name="${item.name}", question=...)`
            : "active orchestration control";
      return { ref: `${item.kind}/${item.name}@v${item.version}`, call, purpose: item.summary ?? "", ...(item.status ? { status: item.status } : {}) };
    });
  };
  const respondToProposal = (args: Record<string, any>, actor: "task" = "task") => {
    const id = String(args.id ?? "").trim();
    const decision = String(args.decision ?? "").trim().toLowerCase();
    if (!id) throw new Error("proposal id is required");
    if (!["accept", "reject", "defer"].includes(decision)) throw new Error("decision must be accept, reject, or defer");
    const current = readProposalsSafe().find(item => item.id === id);
    if (!current) throw new Error(`unknown proposal: ${id}`);
    if (!activeProposalStatuses.has(current.status)) throw new Error(`proposal ${id} is already ${current.status}`);
    if (decision === "accept" && current.status === "accepted" && activePinForProposal(id)) throw new Error(`proposal ${id} is already accepted with an active experiment`);
    const nextStatus = decision === "accept" ? "accepted" : decision === "reject" ? "rejected" : "deferred";
    const reason = typeof args.reason === "string" && args.reason.trim() ? args.reason.trim().slice(0, 240) : undefined;
    const now = new Date().toISOString();
    const updated = transitionProposal(proposalsPath, id, {
      status: nextStatus,
      ...(reason ? { reason, response_reason: reason } : {}),
      responded_by: actor,
      responded_at: now,
    });
    const existingPin = readPinnedExperiment();
    const matchingPin = existingPin && (existingPin.proposal_id ?? proposalIdForPin(existingPin.id)) === id ? existingPin : undefined;
    if (nextStatus === "accepted") {
      if (matchingPin) {
        writePinnedExperiment({ ...matchingPin, age: matchingPin.age, pinned_at_boundary: reviewBoundary });
      } else {
        if (existingPin) {
          const oldProposal = existingPin.proposal_id ?? proposalIdForPin(existingPin.id);
          retirePin(existingPin, "superseded", { superseded_by: `exp@${current.boundary_sequence}`, atBoundary: reviewBoundary });
          recordProcess({ type: "experiment_superseded", id: existingPin.id, superseded_by: `exp@${current.boundary_sequence}`, age: existingPin.age, ttl: existingPin.ttl });
          if (oldProposal !== id) {
            const oldTracked = readProposalsSafe().find(item => item.id === oldProposal);
            if (oldTracked && activeProposalStatuses.has(oldTracked.status)) {
              transitionProposalWith(oldProposal, { status: "superseded", reason: `superseded_by ${id}`, superseded_by: id });
              recordProcess({ type: "proposal_superseded", id: oldProposal, superseded_by: id, proposal_id: oldProposal });
            }
          }
        }
        const pinId = pinIdForProposal(id);
        const ttl = Math.max(1, Math.min(6, Math.floor(Number(current.ttl ?? 2) || 2)));
        writePinnedExperiment({
          id: pinId,
          proposal_id: id,
          pinned_at_sequence: current.boundary_sequence,
          pinned_at_boundary: reviewBoundary,
          track: current.track ?? "task_accept",
          hypothesis: current.hypothesis,
          test: current.test,
          expected: current.expected,
          ...(current.falsifier ? { falsifier: current.falsifier } : {}),
          ttl,
          age: 0,
        });
        recordProcess({ type: "experiment_activated", id: pinId, proposal_id: id, track: current.track ?? "task_accept", ttl });
      }
      const nextWorkingSet = [...new Set([...(readTaskStateSafe().task?.working_set ?? []), ...(current.recommended_components ?? [])])].slice(0, 6);
      recordTaskStateFromTask({
        active_proposal: id,
        ...(nextWorkingSet.length ? { working_set: nextWorkingSet } : {}),
      }, "task", { evidence_refs: [`proposal:${id}`] });
    } else if (nextStatus === "rejected") {
      if (matchingPin) {
        retirePin(matchingPin, "expired", { expiry_reason: "rejected_by_task", atBoundary: reviewBoundary });
        recordProcess({ type: "experiment_expired", id: matchingPin.id, proposal_id: id, age: matchingPin.age, reason: "rejected_by_task" });
      }
      if (readTaskStateSafe().task?.active_proposal === id) recordTaskStateFromTask({ active_proposal: "" }, "task", { evidence_refs: [`proposal:${id}`] });
    }
    recordProcess({
      type: "proposal_responded",
      actor,
      id,
      proposal_id: id,
      decision: nextStatus,
      status: nextStatus,
      ...(reason ? { reason } : {}),
      ...(nextStatus === "accepted" ? { experiment_id: pinIdForProposal(id) } : {}),
    });
    return updated;
  };
  const priorReceiptsFor = (receipt: Record<string, unknown>) =>
    publicReceipts.length && publicReceipts[publicReceipts.length - 1] === receipt
      ? publicReceipts.slice(0, -1)
      : publicReceipts.filter(item => item !== receipt);
  const evaluationFor = (settledReceipt: Record<string, unknown>) =>
    evaluateReceipt(settledReceipt, priorReceiptsFor(settledReceipt));
  const resolveExperimentPin = (
    pin: PinnedExperiment,
    proposal: TaskProposal | undefined,
    settledReceipt: Record<string, unknown>,
    settlement: { valid: boolean },
    settledStatus: string,
    sequence: number,
    actionId: string | undefined,
  ) => {
    const rawScore = settledReceipt.score;
    const score = typeof rawScore === "number" && Number.isFinite(rawScore) ? rawScore : null;
    const rawMs = settledReceipt.elapsed_ms;
    const rawS = (settledReceipt as { elapsed_s?: unknown; metrics?: { elapsed_s?: unknown } }).elapsed_s
      ?? (settledReceipt as { metrics?: { elapsed_s?: unknown } }).metrics?.elapsed_s;
    const evalS = typeof rawMs === "number" && Number.isFinite(rawMs) ? rawMs / 1000
      : typeof rawS === "number" && Number.isFinite(rawS) ? rawS : undefined;
    const submittedHyp = typeof settledReceipt.hypothesis === "string" ? settledReceipt.hypothesis.slice(0, 120) : undefined;
    const diag = typeof settledReceipt.diagnostic === "string" ? settledReceipt.diagnostic.slice(0, 180) : undefined;
    const evaluation = evaluationFor(settledReceipt);
    const improved = evaluation.improved;
    const outcome = evaluation.outcome;
    const certificateRef = typeof settledReceipt.certificate_ref === "string" && settledReceipt.certificate_ref.trim()
      ? settledReceipt.certificate_ref.trim() : undefined;
    const certAssessment = certificateRef ? certificateAssessment(certificateRef, settledReceipt) : undefined;
    const verifiedBound = Boolean(certAssessment?.verified);
    const receiptMetrics = (settledReceipt as { metrics?: Record<string, unknown> }).metrics;
    const receiptBudget = (settledReceipt as { budget?: unknown }).budget ?? receiptMetrics?.budget;
    const receiptSeeds = (settledReceipt as { seeds?: unknown }).seeds ?? receiptMetrics?.seeds;
    const searchResult = outcome === "no_improvement" ? {
      result: "no_better_found",
      attempts: (proposal?.linked_submissions?.length ?? 0) || 1,
      ...(receiptBudget !== undefined ? { budget: receiptBudget } : {}),
      ...(receiptSeeds !== undefined ? { seeds: receiptSeeds } : {}),
      scope: evaluation.scope,
    } : undefined;
    const proof = certificateRef ? (verifiedBound ? "verified_bound" : "none")
      : outcome === "no_improvement" ? "none" : undefined;
    const exhaustive = proof !== undefined ? verifiedBound : undefined;
    const measureSummary = extractReceiptMeasures(settledReceipt) ? summarizeReceiptMeasures(publicReceipts) : undefined;
    const measureSummaryText = measureSummary ? formatMeasuresSummary(measureSummary) : undefined;
    appendExperimentOutcome({
      id: pin.id,
      ...(proposal ? { proposal_id: proposal.id } : {}),
      pinned_at_boundary: pin.pinned_at_boundary,
      settled_at_boundary: reviewBoundary + 1,
      status: "resolved",
      hypothesis: pin.hypothesis,
      test: pin.test,
      expected: pin.expected,
      ...(pin.falsifier ? { falsifier: pin.falsifier } : {}),
      receipt_status: settledStatus,
      valid: settlement.valid,
      score,
      outcome,
      ...(improved !== undefined ? { improved } : {}),
      comparable: evaluation.comparable,
      comparator: evaluation.comparator,
      scope: evaluation.scope,
      ...(receiptBudget !== undefined ? { budget: receiptBudget } : {}),
      ...(certificateRef ? { certificate_ref: certificateRef } : {}),
      ...(searchResult ? { search_result: searchResult } : {}),
      ...(proof !== undefined ? { proof, exhaustive: Boolean(exhaustive) } : {}),
      ...(measureSummary ? { measures: measureSummary, measures_summary: measureSummaryText } : {}),
      ...(evalS !== undefined ? { eval_s: evalS } : {}),
      ...(submittedHyp ? { submitted_hypothesis: submittedHyp } : {}),
      ...(diag ? { diagnostic: diag } : {}),
    });
    clearPinnedExperiment();
    recordProcess({
      type: "experiment_resolved", id: pin.id, ...(proposal ? { proposal_id: proposal.id } : {}),
      ...(actionId ? { action_id: actionId } : {}), valid: settlement.valid, score,
      outcome, ...(improved !== undefined ? { improved } : {}),
      comparable: evaluation.comparable, comparator: evaluation.comparator, scope: evaluation.scope,
      ...(certificateRef ? { certificate_ref: certificateRef, certificate_status: certAssessment?.status ?? "certificate artifact (unverified)" } : {}),
      ...(searchResult ? { search_result: searchResult } : {}),
      ...(proof !== undefined ? { proof, exhaustive: Boolean(exhaustive) } : {}),
      ...(measureSummary ? { measures: measureSummary, measures_summary: measureSummaryText } : {}),
    });
    if (proposal) {
      const now = new Date().toISOString();
      transitionProposalWith(proposal.id, {
        status: "evaluated",
        outcome,
        hypothesis_status: "unverified",
        comparable: evaluation.comparable,
        comparator: evaluation.comparator,
        scope: evaluation.scope,
        ...(receiptBudget !== undefined ? { budget: receiptBudget } : {}),
        ...(certificateRef ? { certificate_ref: certificateRef } : {}),
        ...(searchResult ? { search_result: searchResult } : {}),
        ...(proof !== undefined ? { proof, exhaustive: Boolean(exhaustive) } : {}),
        ...(measureSummary ? { measures: measureSummary, measures_summary: measureSummaryText } : {}),
        ...(verifiedBound && certAssessment?.target ? { proof_target: certAssessment.target } : {}),
        ...(verifiedBound && certAssessment?.scope ? { proof_scope: certAssessment.scope } : {}),
        evaluated_at: now,
        reason: `resolved at unit receipt (${settledStatus})`,
        evidence_refs: [`seq:${sequence}`, ...(actionId ? [`action:${actionId}`] : [])],
      });
      recordProcess({
        type: "proposal_evaluated",
        proposal_id: proposal.id,
        id: proposal.id,
        ...(actionId ? { action_id: actionId } : {}),
        sequence,
        outcome,
        hypothesis_status: "unverified",
        comparable: evaluation.comparable,
        comparator: evaluation.comparator,
        scope: evaluation.scope,
        ...(certificateRef ? { certificate_ref: certificateRef, certificate_status: certAssessment?.status ?? "certificate artifact (unverified)" } : {}),
        ...(searchResult ? { search_result: searchResult } : {}),
        ...(proof !== undefined ? { proof, exhaustive: Boolean(exhaustive) } : {}),
        ...(measureSummary ? { measures: measureSummary, measures_summary: measureSummaryText } : {}),
        ...(improved !== undefined ? { improved } : {}),
        score,
        receipt_status: settledStatus,
      });
      if (readTaskStateSafe().task?.active_proposal === proposal.id) {
        recordTaskStateFromTask({ active_proposal: "" }, "task", { evidence_refs: [`proposal:${proposal.id}`] });
      }
    }
  };
  const expireProposal = (proposal: TaskProposal, reason: string, sequence: number) => {
    const now = new Date().toISOString();
    transitionProposalWith(proposal.id, {
      status: "expired",
      reason,
      expired_at: now,
      evidence_refs: [`seq:${sequence}`],
    });
    recordProcess({
      type: "proposal_expired",
      proposal_id: proposal.id,
      id: proposal.id,
      reason,
      age: proposal.age ?? 0,
      ttl: proposal.ttl,
      sequence,
    });
    if (readTaskStateSafe().task?.active_proposal === proposal.id) {
      recordTaskStateFromTask({ active_proposal: "" }, "task", { evidence_refs: [`proposal:${proposal.id}`] });
    }
  };
  /** Advance proposal state on one unit receipt. Only a receipt for a submission linked to
   *  an accepted proposal evaluates it; unrelated settled receipts never do. */
  const advanceProposalsOnReceipt = (
    sequence: number,
    settledReceipt: Record<string, unknown>,
    settlement: { settled: boolean; valid: boolean; duplicate: boolean },
    settledStatus: string,
  ) => {
    const proposals = readProposalsSafe();
    const actionId = typeof settledReceipt.action_id === "string" ? settledReceipt.action_id : undefined;
    const linkedProposalId = actionId ? actionProposalLinks.get(actionId) : undefined;
    const cacheHit = isCacheHitReceipt(settledReceipt);
    const hasNewEvaluation = settlement.settled && !settlement.duplicate && !cacheHit && settledStatus !== "unknown";
    const activePin = readPinnedExperiment();
    const pinProposalId = activePin ? (activePin.proposal_id ?? proposalIdForPin(activePin.id)) : undefined;
    const legacyPin = activePin && !proposals.some(item => item.id === pinProposalId) ? activePin : undefined;
    if (legacyPin) {
      if (hasNewEvaluation) {
        resolveExperimentPin(legacyPin, undefined, settledReceipt, settlement, settledStatus, sequence, actionId);
      } else {
        const nextAge = legacyPin.age + 1;
        if (nextAge >= legacyPin.ttl) {
          const expiryReason = cacheHit ? "cache_hit_without_new_eval"
            : settlement.duplicate ? "duplicate_submission_without_new_eval"
              : settledStatus === "unknown" ? "ungraded_or_no_submission" : "unsettled_before_ttl";
          retirePin(legacyPin, "expired", { receipt_status: settledStatus, expiry_reason: expiryReason, atBoundary: reviewBoundary });
          recordProcess({ type: "experiment_expired", id: legacyPin.id, age: nextAge, reason: expiryReason });
        } else writePinnedExperiment({ ...legacyPin, age: nextAge });
      }
    }
    for (const proposal of proposals) {
      if (!activeProposalStatuses.has(proposal.status)) continue;
      if (proposal.status === "accepted") {
        const pin = activePin && pinProposalId === proposal.id ? activePin : readPinnedExperiment();
        const matchingPin = pin && (pin.proposal_id ?? proposalIdForPin(pin.id)) === proposal.id ? pin : undefined;
        const isLinkedSettlement = matchingPin && linkedProposalId === proposal.id && hasNewEvaluation;
        if (isLinkedSettlement) {
          resolveExperimentPin(matchingPin, proposal, settledReceipt, settlement, settledStatus, sequence, actionId);
          continue;
        }
        const ttl = Math.max(1, Math.floor(Number(proposal.ttl ?? matchingPin?.ttl ?? 2) || 2));
        const nextAge = (proposal.age ?? 0) + 1;
        if (nextAge >= ttl) {
          const hasLinked = (proposal.linked_submissions?.length ?? 0) > 0;
          const expiryReason = cacheHit ? "cache_hit_without_new_eval"
            : settlement.duplicate ? "duplicate_submission_without_new_eval"
              : !hasLinked ? "not_attempted"
                : settledStatus === "unknown" ? "ungraded_or_no_submission" : "unsettled_before_ttl";
          if (matchingPin) {
            retirePin(matchingPin, "expired", { receipt_status: settledStatus, expiry_reason: expiryReason, atBoundary: reviewBoundary });
            recordProcess({ type: "experiment_expired", id: matchingPin.id, proposal_id: proposal.id, age: nextAge, reason: expiryReason });
          }
          expireProposal({ ...proposal, age: nextAge }, expiryReason, sequence);
        } else {
          if (matchingPin) writePinnedExperiment({ ...matchingPin, age: nextAge });
          transitionProposalWith(proposal.id, { age: nextAge });
        }
        continue;
      }
      const ttl = Math.max(1, Math.floor(Number(proposal.ttl ?? 2) || 2));
      const nextAge = (proposal.age ?? 0) + 1;
      if (nextAge >= ttl) {
        expireProposal({ ...proposal, age: nextAge }, "unanswered", sequence);
      } else {
        transitionProposalWith(proposal.id, { age: nextAge });
      }
    }
  };
  const currentControls = () => ({ ...system.control.getControls(), ...(activeDeclaredControls ?? {}), ...(activePolicy?.controls ?? {}) });
  const feedbackGroundingOf = (receiptEvents: Array<Record<string, any>>) => {
    let scoredUnits = 0;
    let rejectedOrErrorUnits = 0;
    let executedUnscoredUnits = 0;
    for (const ev of receiptEvents) {
      const rec = (ev.receipt ?? ev) as Record<string, unknown>;
      const status = settlementOf(rec);
      const hasScore = typeof rec.score === "number" && Number.isFinite(rec.score);
      if (status.failed) rejectedOrErrorUnits++;
      else if (hasScore) scoredUnits++;
      else if (status.valid) executedUnscoredUnits++;
    }
    return {
      scored_units: scoredUnits,
      rejected_or_error_units: rejectedOrErrorUnits,
      executed_unscored_units: executedUnscoredUnits,
    };
  };
  const buildBoundaryDossier = (
    boundary: AdaptBoundary,
    passTrack: "engineering_l1_l3" | "strategy_l4_l5" | "unified",
    passSignals: string[],
    passIndex: number,
    pass1Handoff?: {
      pass: number;
      reflect_track: string;
      decision: string;
      note: string;
      changed_components: Array<{ kind: string; name: string; version: number; role?: string; summary?: string; retired?: boolean }>;
    },
  ) => {
    // The dossier is the ADAPT counterpart of the TASK system prompt and carries the same gap V-2
    // named there: adapt-requests.jsonl records a total size and the list of section names, but no
    // section has a measured size, so an assembly budget and a drop order have nothing to be designed
    // against. Sections are top-level JSON keys, so they can be sized exactly instead of enumerated
    // by hand. Measurement only: nothing here drops or reorders a section.
    const measureDossier = (text: string, mode: "compact" | "legacy") => {
      const parsed = (() => {
        try {
          const value = JSON.parse(text) as unknown;
          return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
        } catch { return undefined; }
      })();
      const sections = parsed ? Object.entries(parsed).map(([key, value]) => [key, JSON.stringify(value)?.length ?? 0] as const) : [];
      // Braces, one colon per key, and the commas between pairs: what is left over after the keys
      // and values are counted. A non-zero residual means a section escaped the accounting.
      const punctuation = 2 + Math.max(0, sections.length - 1)
        + sections.reduce((sum, [key]) => sum + JSON.stringify(key).length + 1, 0);
      recordProcess({
        type: "adapt_dossier_assembly",
        // Built before evolutionController is set, so the actor cannot be inferred from isAdaptActive().
        actor: "adapt",
        boundary_sequence: boundary.sequence, reflect_track: passTrack, pass: passIndex, mode,
        total_chars: text.length,
        ...(parsed ? {
          section_chars: Object.fromEntries(sections),
          residual_chars: text.length - punctuation - sections.reduce((sum, [, chars]) => sum + chars, 0),
        } : {}),
      });
      return text;
    };
    ingestExportedToolUses();
    ingestCacheEvents();
    const processEvents = records(processPath).filter(event => event.sequence <= boundary.sequence);
    const reviews = records(reviewsPath).filter(event => event.sequence < boundary.sequence
      || (Boolean(pass1Handoff) && event.sequence === boundary.sequence && event.pass === 1));
    const checks = ["memory-checks.jsonl", "role-checks.jsonl", "loop-methods.jsonl", "loop-checks.jsonl", "orchestration-decisions.jsonl"]
      .flatMap(file => records(resolve(root, file)).filter(event => event.sequence <= boundary.sequence).map(event => ({ source: file, ...event })))
      .sort((left, right) => left.sequence - right.sequence);
    const findingsSnap = [...new Map(records(findingsPath).filter(item => item.sequence <= boundary.sequence).map(item => [item.id, item])).values()];
    const evidence = reviewEvidence(processEvents, checks, reviews, findingsSnap, boundary.sequence);
    let reviewNoChangeStreak = 0;
    for (let index = reviews.length - 1; index >= 0 && reviews[index].decision !== "evolved"; index--) reviewNoChangeStreak++;
    const pastReceipts = history().filter(event => event.type === "receipt" && event.sequence <= boundary.sequence);
    let failedReceiptStreak = 0;
    for (let index = pastReceipts.length - 1; index >= 0; index--) {
      const status = settlementOf(pastReceipts[index].receipt ?? pastReceipts[index]);
      if (status.failed) failedReceiptStreak++;
      else break;
    }
    const feedbackGrounding = feedbackGroundingOf(pastReceipts);
    const cacheState = summarizeDerivedCache(harnessCacheDir);
    const decisionFacts = {
      reviews_completed: reviews.filter(review => review.decision !== "incomplete").length,
      reviews_with_changes: reviews.filter(review => review.decision === "evolved").length,
      consecutive_reviews_without_change: reviewNoChangeStreak,
      consecutive_failed_public_receipts: failedReceiptStreak,
      open_findings_without_followup_check: evidence.open_findings.filter(item => item.followup_check_count === 0).length,
      feedback_grounding: feedbackGrounding,
      cache_state: cacheState,
      ...(() => {
        const changes = processEvents.filter(event => event.type === "component_change" && event.kind === "memory");
        const last = changes.at(-1);
        if (!last) return {};
        const revisions = changes.slice().reverse().findIndex(event => event.name !== last.name);
        const consecutive = revisions < 0 ? changes.length : revisions;
        const otherMechanisms = processEvents.some(event => event.sequence >= (changes.at(-consecutive)?.sequence ?? 0)
          && event.type === "component_change" && event.kind !== "memory");
        return consecutive >= 3 && !otherMechanisms ? { repeated_state_churn: { name: last.name, revisions_without_mechanism: consecutive } } : {};
      })(),
    };
    const unitToolSummary = (() => {
      const since = Number(pastReceipts.at(-2)?.sequence ?? 0);
      const receiptInput = Number((history().filter(event => event.type === "input").at(-1) as { sequence?: number } | undefined)?.sequence ?? 0);
      const unitTools = processEvents.filter(event => event.type === "tool" && event.actor === "task"
        && event.tool !== options.submission.name
        && event.sequence > since && event.sequence <= boundary.sequence && event.sequence >= receiptInput
        && (event.input_sequence === undefined || event.input_sequence === receiptInput));
      const toolTime = summarizeToolWaits(unitTools);
      const byTool = new Map<string, { calls: number; elapsed_ms: number; failures: number }>();
      for (const event of unitTools) {
        const name = String(event.tool ?? "unknown");
        const entry = byTool.get(name) ?? { calls: 0, elapsed_ms: 0, failures: 0 };
        entry.calls++;
        entry.elapsed_ms += Number(event.elapsed_ms ?? 0);
        if (!event.ok) entry.failures++;
        byTool.set(name, entry);
      }
      return { calls: unitTools.length, by_tool: [...byTool.entries()].map(([tool, stat]) => ({ tool, ...stat })), ...toolTime };
    })();
    const lastEvalElapsed = (() => {
      const receipt = boundary.receipt as { elapsed_ms?: unknown; elapsed_s?: unknown } | undefined;
      if (typeof receipt?.elapsed_ms === "number") return receipt.elapsed_ms / 1000;
      if (typeof receipt?.elapsed_s === "number") return receipt.elapsed_s;
      const metrics = (receipt?.metrics ?? receipt?.result) as Record<string, unknown> | undefined;
      if (metrics && typeof metrics.elapsed_s === "number") return metrics.elapsed_s;
      return null;
    })();
    const wiredControls = currentControls();
    if (options.dossierMode !== "legacy") {
      const brief = (() => {
        try { return (system.adapter as { reviewBrief?: (track: "engineering_l1_l3" | "strategy_l4_l5" | "unified") => Record<string, unknown> }).reviewBrief?.(passTrack) ?? {}; }
        catch { return {}; }
      })();
      const described = adapterDefaultEvolution();
      return measureDossier(buildCompactDossier({
        passTrack, passSignals, pass1Handoff, boundary, brief, system, evidence,
        triggerMode: boundary.triggerMode,
        reviews, checks, processEvents, findings: findingsSnap,
        activePolicy, activeDeclaredControls,
        effectiveControlSources: controlSourcesByKey.size > 0
          ? Object.fromEntries([...controlSourcesByKey.entries()].map(([k, v]) => [k, `orchestration/${v.name}@v${v.version}`]))
          : undefined,
        controlConflicts: activeControlConflicts.length > 0 ? activeControlConflicts : undefined,
        unitMetaByIndex,
        unitMetaByUnit,
        unitToolSummary, lastEvalElapsed,
        feedbackGrounding,
        cacheState,
        diagnostics: system.diagnostics(),
        historyEvents: history(),
        lastTaskSequence,
        roleOf,
        maxToolCallsPerUnit, effectiveMaxToolCalls: () => effectiveMaxToolCalls(),
        localOkOfficialFailedCount,
        workspacePolicy, workspaceRoot: wsRoot, listWorkspaceFiles,
        experimentLedger: (workspacePolicy?.experimentLedgerPath || workspacePolicy?.branchesDir || existsSync(resolve(root, "work", "experiment_ledger.jsonl")))
          ? summarizeExperimentLedger({
            ledgerPath: workspacePolicy?.experimentLedgerPath ?? resolve(root, "work", "experiment_ledger.jsonl"),
            branchesDir: workspacePolicy?.branchesDir ?? resolve(root, "work"),
            stateFilePath: workspacePolicy?.stateFilePath,
            cacheDir: harnessCacheDir,
          })
          : undefined,
        wiredControlKeys: described.wiredControlKeys ?? WIRED_CONTROL_KEYS,
        pinnedExperiment: readPinnedExperiment(),
        experimentOutcomes: readExperimentOutcomes().slice(-4),
        taskState: taskStateForView(),
        proposals: readProposalsSafe(),
        proposalFunnel: summarizeProposalFunnel(readProposalsSafe(), processEvents),
        taskSignals: readTaskSignals(),
        evolutionPolicy: evolutionPolicy?.snapshotForDossier(),
        evolutionEconomics: evolutionEconomics.snapshotForDossier(),
        certificates: certificateSummary(),
        recentStateUpdates: processEvents
          .filter(event => event.type === "state_update" || event.type === "task_state_update")
          .slice(-8)
          .map(event => ({
            sequence: event.sequence,
            actor: event.actor,
            fields: event.fields,
            ...(Array.isArray(event.ignored_fields) && event.ignored_fields.length ? { ignored_fields: event.ignored_fields } : {}),
            ...(Array.isArray(event.evidence_refs) && event.evidence_refs.length ? { evidence_refs: event.evidence_refs } : {}),
          })),
        reviewContinuation: readReviewContinuation(),
        records, root,
      }), "compact");
    }
    const liveComponents = components.list().map(item => ({
      kind: item.kind, name: item.name, version: item.version, summary: item.summary, scope: item.scope, status: item.status,
    }));
    const trackGuidance = passTrack === "strategy_l4_l5"
      ? "Focus this pass on general decision methodology, experiment design, and meta-control/orchestration (L4-L5): inspect the multi-unit trajectory and kernel_cadence; choose among declarative controls, L4 subagents/consult for deep hypothesis testing, L4 method priors, or executable workflow/policy orchestration rather than small L2 bookkeeping edits. Exit with no_change if progress is healthy."
      : passTrack === "unified"
        ? "Review all enabled cognitive capability layers (L1-L5): tools, memories, skills, subagents/experiment strategy, and orchestration/controls. Weigh objective trajectory, component attribution, and evolution_policy (when present) before choosing a layer or exiting with no_change."
        : "Focus this pass on task-specific engineering reuse and objective evidence (L1-L3): executable verification or sensor tools, falsifiable check:tool memories, targeted skills, and retiring unused or noisy components.";
    const taskRecent = processEvents
      .filter(event => event.sequence >= lastTaskSequence && event.type !== "bash_audit")
      .map(compactProcessEvent);
    const recentEvents = processEvents
      .filter(event => event.sequence < lastTaskSequence && event.type !== "bash_audit")
      .slice(-24)
      .map(({ args, arguments: arguments_, result, ...facts }) => facts);
    const currentPromptText = typeof (boundary.task as any)?.prompt === "string" ? String((boundary.task as any).prompt) : "";
    const compactPublicEvents = boundary.recent.map((ev: any) => {
      if (ev?.type === "input" && ev?.task && typeof ev.task.prompt === "string") {
        const p = ev.task.prompt as string;
        if (p.length > 300 && p === currentPromptText) {
          const { prompt: _omitted, ...restTask } = ev.task;
          return { ...ev, task: { ...restTask, prompt_omitted: "same_as_completed_task" } };
        }
      }
      return ev;
    });
    return measureDossier(JSON.stringify({ completed_task: boundary.task, public_receipt: boundary.receipt,
      trigger_signals: passSignals,
      reflect_track: passTrack,
      pass_index: passIndex,
      reflect_track_guidance: trackGuidance,
      ...(evolutionPolicy ? { evolution_policy: evolutionPolicy.snapshotForDossier() } : {}),
      kernel_cadence: boundary.cadenceSnapshot,
      component_attribution: system.componentAttribution(), diagnostics: system.diagnostics(),
      ...(workspacePolicy ? { workspace_files: workspaceFileSummary() } : {}),
      last_eval_elapsed_s: lastEvalElapsed, last_official_eval_s: lastEvalElapsed,
      unit_tool_summary: unitToolSummary,
      wired_controls: wiredControls, wired_l5_controls: wiredControls,
      active_components: liveComponents, current_loop: boundary.loop, review_policy: boundary.policy,
      decision_facts: decisionFacts, recent_public_events: compactPublicEvents,
      ...(Object.keys(readTaskStateSafe()).length ? { task_state: taskStateForView() } : {}),
      ...(readProposalsSafe().length ? { proposals: readProposalsSafe().slice(-8) } : {}),
      ...(certificateSummary().length ? { certificates: certificateSummary() } : {}),
      ...(() => {
        const funnel = summarizeProposalFunnel(readProposalsSafe(), processEvents);
        const orient = processEvents.filter(event => event.type === "orient_decision").slice(-6)
          .map(event => ({ sequence: event.sequence, actor: event.actor, decision: event.decision,
            reason: event.reason ? String(event.reason).slice(0, 120) : undefined, proposal_id: event.proposal_id, experiment_id: event.experiment_id, probe_tool: event.probe_tool }));
        const probeEvents = processEvents.filter(event => event.type === "probe" && event.actor !== "adapt")
          .map(event => ({ sequence: event.sequence, via: "probe", tool: event.tool, exit_code: event.exit_code, timed_out: event.timed_out }));
        const orientProbes = processEvents.filter(event => event.type === "orient_decision" && event.decision === "probe")
          .map(event => ({ sequence: event.sequence, via: "orient_next_step", tool: event.probe_tool, reason: event.reason ? String(event.reason).slice(0, 80) : undefined }));
        const probes = [...probeEvents, ...orientProbes].sort((a, b) => Number(a.sequence ?? 0) - Number(b.sequence ?? 0)).slice(-4);
        return {
          proposal_funnel: funnel,
          ...(orient.length ? { orient_decisions: orient } : {}),
          ...(probes.length ? { probe_usage: { count: probeEvents.length + orientProbes.length, recent: probes } } : {}),
        };
      })(),
      recent_state_updates: processEvents
        .filter(event => event.type === "state_update" || event.type === "task_state_update").slice(-8)
        .map(event => ({ sequence: event.sequence, actor: event.actor, fields: event.fields,
          ...(Array.isArray(event.ignored_fields) && event.ignored_fields.length ? { ignored_fields: event.ignored_fields } : {}),
          ...(Array.isArray(event.evidence_refs) && event.evidence_refs.length ? { evidence_refs: event.evidence_refs } : {}) })),
      task_signals: readTaskSignals(),
      evolution_economics: evolutionEconomics.snapshotForDossier(),
      ...(pass1Handoff ? { pass1_handoff: pass1Handoff } : {}),
      process_evidence: { task_recent: taskRecent,
        ...evidence,
        recent_events: recentEvents, recent_reviews: reviews.slice(-8), recent_checks: checks.slice(-24),
        totals: { process_events: processEvents.length, reviews: reviews.length, checks: checks.length },
        history_access: "read_process_evidence(source, offset, limit, event_type, actor, from_tail, raw); compact views by default, raw:true for full records; bounded to ~6000 chars per call",
        limitations: "Exposure is not semantic use; author checks are not benchmark scores; unmeasured progress and costs are unknown." },
      previous_review: existsSync(resolve(root, "evolution-latest.json"))
        ? JSON.parse(readFileSync(resolve(root, "evolution-latest.json"), "utf8")) : null }), "legacy");
  };
  const runPendingEvolution = async (ctx: any): Promise<{ ok: boolean; error?: string; controls?: Record<string, unknown> }> => {
    const boundary = pendingEvolution;
    pendingEvolution = undefined;
    if (!boundary) return { ok: false, error: "no pending evolution boundary" };
    if (!ctx?.modelRegistry?.streamSimple || !ctx?.model) {
      const error = "missing model or modelRegistry.streamSimple for ADAPT";
      writeFileSync(resolve(root, "evolution.jsonl"), JSON.stringify({ boundary_sequence: boundary.sequence, type: "error", error }) + "\n", { flag: "a" });
      writeFileSync(reviewsPath, JSON.stringify({ sequence: boundary.sequence, decision: "error", error }) + "\n", { flag: "a" });
      return { ok: false, error };
    }
    const auditModel = ctx.model;
    const trace = resolve(root, "evolution.jsonl");
    const record = (item: Record<string, unknown>) => {
      writeFileSync(trace, JSON.stringify({ boundary_sequence: boundary.sequence, ...item }) + "\n", { flag: "a" });
      recordProcess({ actor: "adapt", ...item });
      if (item.type === "usage") evolutionEconomics.recordAdaptTokens(usageTokens(item.usage));
      if (item.type === "usage") writeFileSync(resolve(root, "child-usage.jsonl"),
        JSON.stringify({ model: auditModel.id, provider: auditModel.provider, usage: item.usage ?? {} }) + "\n", { flag: "a" });
    };
    const buildDossier = (
      passTrack: "engineering_l1_l3" | "strategy_l4_l5" | "unified",
      passSignals: string[],
      passIndex: number,
      pass1Handoff?: {
        pass: number;
        reflect_track: string;
        decision: string;
        note: string;
        changed_components: Array<{ kind: string; name: string; version: number; role?: string; summary?: string; retired?: boolean }>;
      },
    ) => buildBoundaryDossier(boundary, passTrack, passSignals, passIndex, pass1Handoff);
    let findings = [...new Map(records(findingsPath).filter(item => item.sequence <= boundary.sequence).map(item => [item.id, item])).values()];
    const tools = [
      ...(replayEnabled ? [{ name: "replay_history", description: replayDescription, parameters: replayParams,
        execute: async (args: Record<string, any>) => executeReplay(boundary.sequence, args) }] : []),
      { name: "review_finding", description: "Create or revise your own unresolved finding, or explicitly close it with a reason. Open findings persist across reviews; observations never automatically close them.",
        parameters: Type.Object({ id: Type.String(), statement: Type.Optional(Type.String()),
          status: Type.Optional(Type.Union([Type.Literal("open"), Type.Literal("closed")])),
          evidence_sequences: Type.Optional(Type.Array(Type.Number())), component: Type.Optional(Type.String()),
          next_check: Type.Optional(Type.String()), close_reason: Type.Optional(Type.String()) }),
        execute: async (args: Record<string, any>) => {
          const references = args.evidence_sequences ?? [];
          const sequences = new Set(history().filter(event => event.sequence <= boundary.sequence).map(event => event.sequence));
          if (references.some((sequence: number) => !sequences.has(sequence))) return result("finding evidence must reference synchronized public events", true);
          findings = reviseFinding(findings, args as { id: string }, boundary.sequence);
          const finding = findings.find(item => item.id === args.id)!;
          system.continuity.updateQuestion({ id: finding.id, statement: finding.statement, status: finding.status,
            evidenceRefs: finding.evidence_sequences.map(sequence => `${historyPath}#${sequence}`),
            nextCheck: finding.next_check, componentRef: finding.component, closeReason: finding.close_reason });
          writeFileSync(findingsPath, JSON.stringify(finding) + "\n", { flag: "a" });
          return result(finding);
        } },
      { name: "read_process_evidence", description: readProcessEvidenceDesc,
        parameters: readProcessEvidenceParams,
        execute: async (args: Record<string, any>) => executeReadProcessEvidence(boundary.sequence, args) },
      { name: "read_folded_output", description: "Read archived full text of a folded or spilled tool output by its opaque ref (paginated via offset/max_chars <= 8000).",
        parameters: Type.Object({ ref: Type.String(), offset: Type.Optional(Type.Number()), max_chars: Type.Optional(Type.Number()) }),
        execute: async (args: Record<string, any>) => {
          try { return result(readFoldedArtifact(args.ref, args.offset, args.max_chars)); }
          catch (error) { return result(String(error), true); }
        } },
      { name: "read_component", description: readTool.description, parameters: readTool.parameters,
        execute: (args: Record<string, any>) => readTool.execute("adapt-read", args) },
      { name: "reflect_component", description: reflectTool.description, parameters: reflectTool.parameters,
        execute: (args: Record<string, any>) => reflectTool.execute("adapt-reflect", args) },
      ...(workspacePolicy ? [
        { name: "list_workspace_files", description: "List files inside the read-only workspace view (excluding denied paths). Use it to see what local scripts the task agent wrote; you cannot modify the workspace.",
          parameters: Type.Object({ subdir: Type.Optional(Type.String()), max_entries: Type.Optional(Type.Number()) }),
          execute: async (args: Record<string, any>) => {
            try {
              const limit = Math.max(1, Math.min(500, Math.floor(Number(args.max_entries ?? 100))));
              const found = listWorkspaceFiles(args.subdir ? String(args.subdir) : "", limit + 1);
              const truncated = found.length > limit;
              const files = truncated ? found.slice(0, limit) : found;
              return result({
                files,
                returned: files.length,
                limit,
                truncated,
                ...(truncated ? { hint: "More files exist; pass subdir or a larger max_entries (up to 500)." } : {}),
              });
            } catch (error) { return result(String(error), true); }
          } },
        { name: "read_workspace_file", description: "Read a file from the read-only workspace view (path, optional start_line/end_line, truncated when large). You cannot write the workspace or change solver code.",
          parameters: Type.Object({ path: Type.String(), start_line: Type.Optional(Type.Number()), end_line: Type.Optional(Type.Number()) }),
          execute: async (args: Record<string, any>) => {
            try { return result(readOnlyWorkspaceFile(args.path, args.start_line, args.end_line)); }
            catch (error) { return result(String(error), true); }
          } },
      ] : []),
      ...(kernelEnabled() ? [
      { name: "python_inspect", description: "Analyze synchronized inputs and receipts in persistent Python via public_events. Define @tool to publish reusable computation when justified. Environment actions are disabled.",
        parameters: Type.Object({ code: Type.String() }),
        execute: async (args: Record<string, any>) => executePythonInspect(args, evolutionController?.signal) },
      ] : []),
      { name: "update_task_state", description: "Update the shared task state's ADAPT-owned fields (bottlenecks, tried, observations). TASK-owned fields (hypothesis, next_step, working_set) are ignored for ADAPT; propose experiments with finish_evolution(next_experiment) instead.",
        parameters: Type.Object({
          hypothesis: Type.Optional(Type.String()), next_step: Type.Optional(Type.String()),
          working_set: Type.Optional(Type.Array(Type.String())),
          bottlenecks: Type.Optional(Type.Array(Type.Object({
            id: Type.Optional(Type.String()), statement: Type.String(),
            evidence_refs: Type.Optional(Type.Array(Type.String())),
          }))),
          tried: Type.Optional(Type.Array(Type.Object({
            strategy: Type.String(), outcome: Type.Optional(Type.String()),
            evidence_refs: Type.Optional(Type.Array(Type.String())),
          }))),
          observations: Type.Optional(Type.Array(Type.String())),
          evidence_refs: Type.Optional(Type.Array(Type.String())),
          stale_after_unit: Type.Optional(Type.Number()),
        }),
        execute: async (args: Record<string, any>) => {
          try {
            const evidenceRefs = Array.isArray(args?.evidence_refs)
              ? args.evidence_refs.filter((item: unknown): item is string => typeof item === "string" && item.trim().length > 0).slice(0, 8)
              : [];
            return result(recordTaskStateFromTask(normalizeTaskStatePatch(args as Record<string, unknown>), "adapt", { evidence_refs: evidenceRefs }));
          } catch (error) { return result(String(error), true); }
        } },
    ];
    const adaptProbeTool = workspacePolicy && !kernelEnabled()
      ? {
          name: "python_probe",
          description: `Run a bounded Python verification/consolidation probe (<= 60s, target files read-only) in a real subprocess to verify candidate L1 tool logic, run cross-unit diagnostics/benchmarks, or persist reusable structured diagnostics into .harness_cache/ via harness_ctx.cache_put(ns, key, value, meta={"summary": ...}). 'import harness_ctx as ctx' then @ctx.tool (or @ctx.tool(scope=..., layer=..., role=...)) on a top-level def publishes it as a reusable versioned tool the same way the persistent kernel's @tool does; the result reports published/rejected with the rejection reason. ctx.revise(kind, name, body=..., success_predicate=..., ...) (defines or redefines), ctx.restore(kind, name, version) and ctx.retire(kind, name) are the reflect_component operations as calls: applied after the probe exits, in call order, through the same gates and trial registration; the result reports reflected/rejected. Do not modify target files or hardcode instance-specific lookup solutions.${workspacePolicy.runtimeEnvHint ? ` ${workspacePolicy.runtimeEnvHint}` : ""}`,
          parameters: Type.Object({ code: Type.String() }),
          execute: async (args: Record<string, any>) => runAdaptPythonProbe(boundary.sequence, args?.code),
        }
      : undefined;
    const runOnePass = async (
      passTrack: "engineering_l1_l3" | "strategy_l4_l5" | "unified",
      passSignals: string[],
      passIndex: number,
      totalPasses: number,
      pass1Handoff?: PassHandoff,
    ) => {
      const beforeSnapshot = new Map(components.list().map(item => [`${item.kind}/${item.name}`, { version: item.version, hash: item.hash, retired: Boolean(item.retired) }]));
      const passDossier = buildDossier(passTrack, passSignals, passIndex, pass1Handoff);
      const passPrompt = options.reviewPrompts?.[passTrack] ?? ADAPT_PROMPT;
      const passTools = (passTrack === "engineering_l1_l3" || passTrack === "unified") && adaptProbeTool ? [...tools, adaptProbeTool] : tools;
      evolutionController = new AbortController();
      const started = Date.now();
      let review: Awaited<ReturnType<typeof runEvolutionSession>>;
      const feedback = (() => { try { return JSON.parse(passDossier).workflow_use; } catch { return undefined; } })();
      const reviewedPlan = workflowPlans.get(feedback?.last_boundary);
      const includesPlan = reviewedPlan && feedback?.last_boundary === reviewedPlan.inputSequence;
      const passDemandCount = (() => {
        try {
          const parsed = JSON.parse(passDossier) as { task_demands?: unknown };
          return Array.isArray(parsed.task_demands) ? parsed.task_demands.length : 0;
        } catch { return 0; }
      })();
      const passMaxRounds = (passTrack !== "unified" && boundary.triggerMode === "periodic_floor" && passDemandCount === 0 && boundary.policy.adapt_rounds > 1)
        ? Math.max(2, Math.min(boundary.policy.adapt_rounds, Math.ceil(boundary.policy.adapt_rounds / 2)))
        : boundary.policy.adapt_rounds;
      try {
        review = await runEvolutionSession({ model: auditModel, modelRegistry: ctx.modelRegistry,
          thinking: ctx.thinkingLevel && ctx.thinkingLevel !== "off" ? ctx.thinkingLevel : undefined,
          captureRequest: snapshot => {
            // Audit only the public conversation; omit provider reasoning/signature blocks.
            const captured = snapshot as any;
            for (const message of captured.request.messages) {
              if (Array.isArray(message.content)) message.content = message.content.filter((part: any) =>
                ["text", "toolCall", "image"].includes(part.type));
            }
            writeFileSync(resolve(root, "adapt-requests.jsonl"), JSON.stringify({
              boundary_sequence: boundary.sequence, pass: passIndex, reflect_track: passTrack,
              capture_scope: "modelRegistry input; reasoning blocks omitted; not HTTP wire capture",
              ...captured,
            }) + "\n", { flag: "a", mode: 0o600 });
          },
          systemPrompt: passPrompt, dossier: passDossier, tools: passTools, timeoutMs: boundary.policy.adapt_timeout_seconds * 1000, maxRounds: passMaxRounds, signal: evolutionController.signal,
          // The native ADAPT turn already folds older large tool results through pi.on("context");
          // this path builds its own message array and never reached that hook, so nothing bounded
          // what it resent. Same fold, same recoverable refs (G-FOLD). Tool call ids are namespaced
          // for folding only: the artifact store memoizes by id, and an id the TASK path already
          // folded would otherwise resolve to that other tool's text.
          ...(intraFoldEnabled ? { foldMessages: (messages: any[]) => {
            const tagged = messages.map(message => message?.role === "toolResult" && typeof message.toolCallId === "string"
              ? { ...message, toolCallId: `adapt:${boundary.sequence}:${message.toolCallId}` } : message);
            return foldIntraEpisodeToolResults(tagged).messages.map((message: any, index: number) =>
              message?.role === "toolResult" && typeof messages[index]?.toolCallId === "string"
                ? { ...message, toolCallId: messages[index].toolCallId } : message);
          } } : {}),
          // Rounds restart at 1 in every pass, so without the pass a dual-track review's records
          // cannot be told apart and its cost cannot be attributed to a track.
          record: item => record({ ...item, pass: passIndex, reflect_track: passTrack }) });
      } finally { evolutionController = undefined; }
      if (includesPlan && reviewedPlan && !["error", "timeout", "abort"].includes(review.termination_reason)) {
        reviewedPlan.reviewState = review.decision === "incomplete" ? "delivered" : "completed";
        recordProcess({ type: "workflow_feedback_review", component: reviewedPlan.component,
          version: reviewedPlan.version, hash: reviewedPlan.hash, input_sequence: reviewedPlan.inputSequence,
          workflow_call: reviewedPlan.workflowCall, review_state: reviewedPlan.reviewState,
          decision: review.decision });
      }
      const changedComponents = components.list().flatMap(item => {
        const prior = beforeSnapshot.get(`${item.kind}/${item.name}`);
        if (prior && prior.version === item.version && prior.hash === item.hash && prior.retired === Boolean(item.retired)) return [];
        const role = roleOf(item);
        return [{ kind: item.kind, name: item.name, version: item.version,
          ...(role ? { role: String(role) } : {}),
          summary: (item.summary ?? "").slice(0, 120),
          ...(item.retired ? { retired: true } : {}) }];
      });
      writeFileSync(reviewsPath, JSON.stringify({
        sequence: boundary.sequence, unit_id: system.continuity.snapshot().unitId, pass: passIndex, total_passes: totalPasses,
        reflect_track: passTrack, trigger_signals: passSignals,
        elapsed_ms: Date.now() - started, ...review,
      }) + "\n", { flag: "a" });
      system.append([{
        unitId: system.continuity.snapshot().unitId,
        actor: "review",
        kind: "review",
        payload: {
          completed: review.decision !== "incomplete",
          sequence: boundary.sequence,
          pass: passIndex,
          total_passes: totalPasses,
          reflect_track: passTrack,
          decision: review.decision,
          mutations_committed: changedComponents.length > 0,
          changes: changedComponents.length,
        },
      }]);
      return { review, changedComponents };
    };

    if (boundary.extraStrategyPass) {
      const pass1Signals = boundary.triggerSignals.filter(sig => sig !== "strategy_l4_l5_overdue");
      const pass1 = await runOnePass("engineering_l1_l3", pass1Signals.length ? pass1Signals : ["milestone"], 1, 2);
      const pass1Handoff: PassHandoff = {
        pass: 1,
        reflect_track: "engineering_l1_l3",
        decision: pass1.review.decision === "incomplete" ? "incomplete" : (pass1.changedComponents.length > 0 ? "evolved" : pass1.review.decision),
        note: pass1.review.note,
        changed_components: pass1.changedComponents,
      };
      const pass2Signals = boundary.triggerSignals.filter(sig => ["no_progress", "progress_slowing", "duplicate", "task_demand", "strategy_l4_l5_overdue"].includes(sig));
      const pass2 = await runOnePass("strategy_l4_l5", pass2Signals.length ? pass2Signals : ["strategy_l4_l5_overdue"], 2, 2, pass1Handoff);
      applyPinnedExperiment(boundary.sequence, pass2.review.next_experiment ?? pass1.review.next_experiment, pass2.review.next_experiment ? "strategy_l4_l5" : "engineering_l1_l3");
      const mergedChanged = [...new Map([...pass1.changedComponents, ...pass2.changedComponents].map(item => [`${item.kind}/${item.name}@${item.version}`, item])).values()];
      const mergedMutations = [...pass1.review.mutations, ...pass2.review.mutations];
      const mergedNote = [pass1.review.note, pass2.review.note].filter(Boolean).join(" | ");
      const pass1CompletedEvolved = pass1.review.decision !== "incomplete" && (pass1.changedComponents.length > 0 || pass1.review.decision === "evolved");
      const pass2CompletedEvolved = pass2.review.decision !== "incomplete" && (pass2.changedComponents.length > 0 || pass2.review.decision === "evolved");
      const incompleteTracks = [
        ...(pass1.review.decision === "incomplete" ? ["engineering_l1_l3"] : []),
        ...(pass2.review.decision === "incomplete" ? ["strategy_l4_l5"] : []),
      ];
      const mergedDecision = (pass1CompletedEvolved || pass2CompletedEvolved)
        ? "evolved"
        : (incompleteTracks.length > 0 ? "incomplete" : (pass2.review.decision || pass1.review.decision || "no_change"));
      writeFileSync(resolve(root, "evolution-latest.json"), JSON.stringify({
        sequence: boundary.sequence,
        decision: mergedDecision,
        mutations: mergedMutations,
        note: mergedNote,
        reflect_track: boundary.reflectTrack,
        tracks_run: ["engineering_l1_l3", "strategy_l4_l5"],
        trigger_signals: boundary.triggerSignals,
        changed_components: mergedChanged,
        incomplete_tracks: incompleteTracks,
        incomplete_with_mutations: incompleteTracks.length > 0 && mergedChanged.length > 0,
      }));
      reviewsSinceLastImprovement++;
      consecutiveIncompleteReviews = incompleteTracks.length > 0 ? consecutiveIncompleteReviews + 1 : 0;
      if (incompleteTracks.length > 0) {
        const evidenceRefs = [...new Set([...(pass1.review.evidence_refs ?? []), ...(pass2.review.evidence_refs ?? [])])].slice(0, 8);
        const partialFindings = [...new Set([...(pass1.review.partial_findings ?? []), ...(pass2.review.partial_findings ?? [])])].slice(0, 4);
        writeReviewContinuation({
          sequence: boundary.sequence,
          incomplete_tracks: incompleteTracks,
          decision: mergedDecision,
          committed_mutations: mergedMutations,
          changed_components: mergedChanged.slice(0, 6),
          ...(evidenceRefs.length ? { evidence_refs: evidenceRefs } : {}),
          ...(partialFindings.length ? { partial_findings: partialFindings } : {}),
        });
      } else {
        clearReviewContinuation();
      }
      onAdaptReviewFinished({
        sequence: boundary.sequence,
        boundary: Number(boundary.cadenceSnapshot?.review_boundary ?? reviewBoundary),
        decision: mergedDecision,
        changedComponents: mergedChanged,
      });
    } else {
      const singleTrack: "engineering_l1_l3" | "strategy_l4_l5" | "unified" = boundary.reflectTrack === "unified"
        ? "unified"
        : boundary.reflectTrack === "strategy_l4_l5" ? "strategy_l4_l5" : "engineering_l1_l3";
      const pass = await runOnePass(singleTrack, boundary.triggerSignals, 1, 1);
      applyPinnedExperiment(boundary.sequence, pass.review.next_experiment, singleTrack);
      writeFileSync(resolve(root, "evolution-latest.json"), JSON.stringify({
        sequence: boundary.sequence,
        ...pass.review,
        reflect_track: singleTrack,
        trigger_signals: boundary.triggerSignals,
        changed_components: pass.changedComponents,
        incomplete_with_mutations: pass.review.decision === "incomplete" && pass.changedComponents.length > 0,
      }));
      reviewsSinceLastImprovement++;
      consecutiveIncompleteReviews = pass.review.decision === "incomplete" ? consecutiveIncompleteReviews + 1 : 0;
      if (pass.review.decision === "incomplete") {
        const evidenceRefs = (pass.review.evidence_refs ?? []).slice(0, 8);
        const partialFindings = (pass.review.partial_findings ?? []).slice(0, 4);
        writeReviewContinuation({
          sequence: boundary.sequence,
          reflect_track: singleTrack,
          termination_reason: pass.review.termination_reason,
          decision: "incomplete",
          committed_mutations: pass.review.committed_mutations,
          changed_components: pass.changedComponents.slice(0, 6),
          ...(evidenceRefs.length ? { evidence_refs: evidenceRefs } : {}),
          ...(partialFindings.length ? { partial_findings: partialFindings } : {}),
        });
      } else {
        clearReviewContinuation();
      }
      onAdaptReviewFinished({
        sequence: boundary.sequence,
        boundary: Number(boundary.cadenceSnapshot?.review_boundary ?? reviewBoundary),
        decision: pass.review.decision,
        changedComponents: pass.changedComponents,
      });
    }
    await refreshActivePolicyAfterAdapt();
    return { ok: true, controls: currentControls() };
  };
  const restorePythonState = async () => {
    if (!kernelEnabled() || python.alive || !syncedSequence) return false;
    const restored = await python.run({ sync: { sequence: syncedSequence, task: lastTask,
      history: publicReceipts, public_events: history().filter(event => event.sequence <= syncedSequence), components: components.list() } }, async () => ({ error: "host access is disabled during restore" }));
    if (restored.result.error || restored.result.synced !== syncedSequence)
      throw new Error(restored.result.error ?? "kernel restore failed");
    if (restored.fresh) kernelGeneration++;
    return Boolean(restored.previousExit);
  };
  const reserved = ["python", "work", options.submission.name, "reflect_component", "read_component", "search_components", "consult",
    "read", "write", "edit", "bash", "powershell", "grep", "find", "ls", earlyStopTool];
  const active = (kind: Kind, name: string) => {
    if (kind === "memory" && !prime[1]) throw new Error("memory requires P2");
    const item = components.current(kind, name);
    if (kind === "tool" && item && !toolSelected(item)) throw new Error("tool is not selected by the active policy");
    if (!invokable(item)) throw new Error(`${kind}/${name} is not active`);
    return item;
  };
  const consult = async (
    name: string | undefined,
    question: string,
    signal?: AbortSignal,
    ctx: any = consultContext,
    slices?: { memories?: string[]; skills?: string[]; tools?: string[] },
    readonlyVerify?: boolean,
    isolatedWorkdir?: boolean,
    seedFiles?: string[],
    via?: ChildUsageVia,
  ) => {
    if (!prime[3]) throw new Error("consult requires P4");
    if ((activePolicy?.controls ?? activeDeclaredControls)?.allowConsult === false) {
      recordControlConsumption("allowConsult", false, true);
      throw new Error("consult disabled by active controls");
    }
    const useIsolated = isolatedWorkdir === true;
    if (useIsolated) {
      if (isAdaptActive()) throw new Error("consult(isolated_workdir=true) is disabled during ADAPT review; use TASK context");
      if (consultPolicy.enableIsolatedWorkdir !== true || !workspacePolicy || !wsRoot) {
        throw new Error("consult(isolated_workdir=true) is unavailable in this configuration");
      }
    }
    if (consultPolicy.maxPerUnit !== undefined && consultCallsThisUnit.count >= consultPolicy.maxPerUnit)
      throw new Error(`consult limit reached (${consultPolicy.maxPerUnit}) for this unit`);
    consultCallsThisUnit.count++;
    const transient = !name;
    if (transient && !consultPolicy.allowTransient) throw new Error("consult requires a subagent name unless transient consults are allowed");
    let role: any = undefined;
    if (!transient) {
      if (activePolicy && !activePolicy.use.subagent.offer.some(ref => ref.name === name)) throw new Error("subagent is not offered by the active policy");
      role = active("subagent", name!);
    }
    if (!ctx?.model) throw new Error("no selected model for consult");
    const consultantName = transient ? "transient" : String(name);
    const sliceTexts: string[] = [];
    for (const mName of slices?.memories ?? []) {
      const m = components.current("memory", mName);
      if (eligible(m) && m) {
        components.recordRead("memory", m.name, cycle, cycle);
        sliceTexts.push(`[SLICED L2 memory/${m.name}@v${m.version}]\n${m.body}`);
      }
    }
    for (const sName of slices?.skills ?? []) {
      const s = components.current("skill", sName);
      if (eligible(s) && s) {
        components.recordRead("skill", s.name, cycle, cycle);
        sliceTexts.push(`[SLICED L3 skill/${s.name}@v${s.version}]\n${s.body}`);
      }
    }
    const basePrompt = transient
      ? (useIsolated
        ? "You are operating inside an isolated writable directory with read-only access to the workspace. Write files strictly via write_isolated_file and run checks via python_probe. Inside python_probe you may `import harness_ctx as ctx` and read the parent run's state with ctx.task_state(), ctx.solutions() and ctx.refuted_directions(). You cannot publish from here: @ctx.tool does nothing and ctx.revise/restore/retire fail. Never call ctx.log_experiment(): the probe inherits the parent's real ledger file, so the entry would land in the parent's official ledger. Return a concise factual summary of your work and outputs."
        : "You are a clean-context independent reviewer/researcher. Challenge assumptions with concrete evidence, read workspace files, or run verification probes when useful.")
      : role.body;
    const slicedPrompt = sliceTexts.length ? `${basePrompt}\n\n${sliceTexts.join("\n\n")}` : basePrompt;
    const verifyEnabled = !useIsolated && readonlyVerify === true && consultPolicy.enableReadonlyVerify === true && Boolean(workspacePolicy);
    const usageKind = useIsolated ? "consult_isolated" : verifyEnabled ? "consult_verify" : "consult";
    const recordChildUsage = (usage: unknown, incomplete = false) => {
      writeFileSync(resolve(root, "child-usage.jsonl"), JSON.stringify({ model: ctx.model.id,
        provider: ctx.model.provider, kind: usageKind,
        // `kind` says what sort of child session this was; `via` says who asked for it, which is the
        // only way to tell outer-program dispatch apart from a turn the agent called itself. Threaded
        // from each call site: an unlabelled row means a caller we have not taught to say, not a
        // direct agent call.
        ...(via ? { via } : {}),
        ...(verifyEnabled ? { max_rounds: consultPolicy.maxVerifyRounds ?? 4 } : {}),
        ...(useIsolated ? { max_rounds: consultPolicy.maxIsolatedRounds ?? 10 } : {}),
        usage: usage ?? {}, ...(incomplete ? { incomplete: true } : {}) }) + "\n", { flag: "a" });
    };
    let usageRecorded = false;
    // A timeout, an exhausted round budget and a clean finish are three different outcomes; without
    // these fields the caller sees the same "finished: incomplete" string for all three.
    let childFailure: string | undefined;
    const childOutcome = (session: Awaited<ReturnType<typeof runEvolutionSession>>) => {
      if (session.termination_reason === "timeout" || session.termination_reason === "abort" || session.termination_reason === "error") {
        childFailure = `consult ${session.termination_reason}${session.error_detail ? `: ${session.error_detail}` : ""}`;
      }
      return {
        termination_reason: session.termination_reason,
        ...(session.error_detail ? { error_detail: session.error_detail } : {}),
        ...(session.partial_findings?.length ? { partial_findings: session.partial_findings } : {}),
        ...(session.next_experiment ? { next_experiment: session.next_experiment } : {}),
      };
    };
    try {
      let answer: any = "";
      if (useIsolated) {
        const isolatedDir = resolve(wsRoot!, "work", `_isolated_${syncedSequence}_${consultCallsThisUnit.count}`);
        mkdirSync(isolatedDir, { recursive: true });
        const seededFiles: string[] = [];
        for (const rawSeed of (seedFiles ?? []).slice(0, 16)) {
          if (typeof rawSeed !== "string" || !rawSeed.trim()) continue;
          const src = guardRead(rawSeed.trim());
          if (!existsSync(src) || !statSync(src).isFile()) {
            throw new Error(`seed_file not found: ${rawSeed}`);
          }
          const relSeed = relative(wsRoot!, src);
          const safeRel = relSeed && !relSeed.startsWith(".." + sep) && relSeed !== ".." && !/^[a-zA-Z]:/.test(relSeed)
            ? relSeed
            : basename(src);
          const dest = resolve(isolatedDir, safeRel);
          mkdirSync(dirname(dest), { recursive: true });
          writeFileSync(dest, readFileSync(src));
          seededFiles.push(relative(wsRoot!, dest).replace(/\\/g, "/"));
        }
        const writtenFiles = new Set<string>();
        const realIsoRoot = realpathSync(isolatedDir);
        const withinIsolated = (rawPath: string): string => {
          const candidate = resolve(isolatedDir, rawPath);
          const rel = relative(isolatedDir, candidate);
          if (rel.startsWith(".." + sep) || rel === ".." || rel.startsWith("/") || /^[a-zA-Z]:/.test(rel)) {
            throw new Error(`write_isolated_file path escapes isolated directory: ${rawPath}`);
          }
          let probeParent = dirname(candidate);
          while (!existsSync(probeParent) && probeParent !== dirname(probeParent)) {
            probeParent = dirname(probeParent);
          }
          if (existsSync(probeParent)) {
            const realParent = realpathSync(probeParent);
            const relReal = relative(realIsoRoot, realParent);
            if (relReal.startsWith(".." + sep) || relReal === "..") {
              throw new Error(`write_isolated_file symlink escapes isolated directory: ${rawPath}`);
            }
          }
          return candidate;
        };
        let probeCount = 0;
        const envHint = workspacePolicy?.runtimeEnvHint ? ` ${workspacePolicy.runtimeEnvHint}` : "";
        const isoRel = relative(wsRoot!, isolatedDir).replace(/\\/g, "/");
        const isoTools = [
          { name: "list_workspace_files", description: "List files inside the read-only workspace view (excluding denied paths).",
            parameters: Type.Object({ subdir: Type.Optional(Type.String()), max_entries: Type.Optional(Type.Number()) }),
            execute: async (args: Record<string, any>) => {
              try {
                const limit = Math.max(1, Math.min(500, Math.floor(Number(args.max_entries ?? 100))));
                const found = listWorkspaceFiles(args.subdir ? String(args.subdir) : "", limit + 1);
                const truncated = found.length > limit;
                const files = truncated ? found.slice(0, limit) : found;
                return result({ files, returned: files.length, limit, truncated });
              } catch (error) { return result(String(error), true); }
            } },
          { name: "read_workspace_file", description: "Read a file from the read-only workspace view (path, start_line?, end_line?). Never writes.",
            parameters: Type.Object({ path: Type.String(), start_line: Type.Optional(Type.Number()), end_line: Type.Optional(Type.Number()) }),
            execute: async (args: Record<string, any>) => {
              try { return result(readOnlyWorkspaceFile(args.path, args.start_line, args.end_line)); }
              catch (error) { return result(String(error), true); }
            } },
          { name: "write_isolated_file", description: `Write a file strictly inside the isolated directory (${isoRel}).`,
            parameters: Type.Object({ path: Type.String(), content: Type.String() }),
            execute: async (args: Record<string, any>) => {
              try {
                if (typeof args.path !== "string" || !args.path.trim()) return result("path is required", true);
                if (typeof args.content !== "string") return result("content must be a string", true);
                const dest = withinIsolated(args.path.trim());
                mkdirSync(dirname(dest), { recursive: true });
                writeFileSync(dest, args.content, "utf8");
                const relOut = relative(wsRoot!, dest).replace(/\\/g, "/");
                const contentSha = createHash("sha256").update(args.content, "utf8").digest("hex");
                const contentBytes = Buffer.byteLength(args.content, "utf8");
                writtenFiles.add(relOut);
                const artifactOrigin = { sha256: contentSha, isolated_dir: isoRel, path: relOut, input_sequence: lastTaskSequence };
                isolatedArtifactsBySha.set(contentSha, artifactOrigin);
                writeFileSync(isolatedArtifactsPath, JSON.stringify(artifactOrigin) + "\n", { flag: "a" });
                recordProcess({ type: "consult_child_write", actor: "task_child", kind: "consult_isolated",
                  isolated_dir: isoRel, path: relOut, sha256: contentSha, bytes: contentBytes });
                return result({ ok: true, path: relOut, sha256: contentSha, bytes: contentBytes });
              } catch (error) { return result(String(error), true); }
            } },
          { name: "python_probe", description: `Run a short Python probe (<= 60s) with cwd=isolated directory (HARNESS_ISOLATED_DIR set). Main protected target files remain read-only.${envHint}`,
            parameters: Type.Object({ code: Type.String() }),
            execute: async (args: Record<string, any>) => {
              if (typeof args.code !== "string" || !args.code.trim()) return result("code is required", true);
              const probeRef = resolve(isolatedDir, `_probe_${++probeCount}.py`);
              writeFileSync(probeRef, args.code, "utf8");
              const snapshots = snapshotProtectedTargets();
              try {
                const out = await runNativePythonSubprocess(args.code, {
                  cwd: isolatedDir,
                  timeoutMs: 60_000,
                  python: workspacePolicy?.pythonCommand,
                  env: { ...process.env, HARNESS_ISOLATED_DIR: isolatedDir },
                });
                if (verifyAndRevertProtectedTargets(snapshots)) {
                  recordProcess({ type: "probe", tool: "python_probe", kind: "consult_isolated", probe_ref: probeRef, exit_code: out.exit_code, timed_out: out.timed_out, target_tampered: true });
                  return result("isolated python_probe modified a protected target file; changes were reverted", true);
                }
                recordProcess({ type: "probe", tool: "python_probe", kind: "consult_isolated", probe_ref: probeRef, exit_code: out.exit_code, timed_out: out.timed_out });
                return result({ probe_ref: relative(wsRoot!, probeRef).replace(/\\/g, "/"), stdout: out.stdout, stderr: out.stderr, exit_code: out.exit_code, timed_out: out.timed_out },
                  out.timed_out || out.exit_code !== 0);
              } catch (error) { return result(String(error), true); }
            } },
        ];
        const maxIsolatedRounds = consultPolicy.maxIsolatedRounds ?? 10;
        const isolatedTimeoutMs = consultPolicy.isolatedTimeoutMs ?? 240_000;
        // The same refuted set the parent reads, bounded: a child that re-walks a ruled-out path
        // spends its whole budget reproducing a known negative.
        const refutedForChild = (() => {
          const ledgerPath = workspacePolicy?.experimentLedgerPath ?? resolve(root, "work", "experiment_ledger.jsonl");
          if (!workspacePolicy?.experimentLedgerPath && !workspacePolicy?.branchesDir && !existsSync(ledgerPath)) return [];
          try {
            return summarizeExperimentLedger({
              ledgerPath,
              branchesDir: workspacePolicy?.branchesDir ?? resolve(root, "work"),
              stateFilePath: workspacePolicy?.stateFilePath,
              cacheDir: harnessCacheDir,
            }).refuted_directions.slice(-3).map(item => ({
              hypothesis: item.hypothesis,
              ...(item.lever_class ? { lever_class: item.lever_class } : {}),
              ...(item.conclusion ? { conclusion: item.conclusion } : {}),
            }));
          } catch { return []; }
        })();
        const session = await runEvolutionSession({
          model: ctx.model, modelRegistry: ctx.modelRegistry,
          thinking: ctx.thinkingLevel && ctx.thinkingLevel !== "off" ? ctx.thinkingLevel : undefined,
          systemPrompt: slicedPrompt,
          dossier: JSON.stringify({ question, isolated_dir: isoRel, seeded_files: seededFiles,
            ...(refutedForChild.length ? { refuted_directions: refutedForChild } : {}) }),
          tools: isoTools, signal, timeoutMs: isolatedTimeoutMs, maxRounds: maxIsolatedRounds,
          record: item => {
            if (item.type === "usage") {
              recordChildUsage(item.usage);
              recordProcess({ type: "usage", actor: "task_child", kind: "consult_isolated", usage: item.usage ?? {} });
              usageRecorded = true;
            } else if (item.type === "tool") {
              // Names, counts and refs only: the child's own output is its context, not the parent's log.
              recordProcess({ type: "consult_child_tool", actor: "task_child", kind: "consult_isolated",
                isolated_dir: isoRel, tool: String(item.name ?? ""), round: item.round, ok: item.ok !== false,
                ...(typeof item.result_chars === "number" ? { result_chars: item.result_chars } : {}) });
            } else if (item.type === "finish") {
              recordProcess({ type: "consult_child_finish", actor: "task_child", kind: "consult_isolated",
                isolated_dir: isoRel, decision: item.decision, termination_reason: item.termination_reason,
                written_files: writtenFiles.size, probes: probeCount });
            } else if (item.type === "error") {
              recordProcess({ type: "consult_child_error", actor: "task_child", kind: "consult_isolated",
                isolated_dir: isoRel, termination_reason: item.termination_reason, error: String(item.error ?? "").slice(0, 200) });
            }
          },
        });
        answer = {
          isolated_dir: isoRel,
          seeded_files: seededFiles,
          written_files: [...writtenFiles],
          answer: session.note?.trim() || `isolated consult finished: ${session.decision}`,
          ...childOutcome(session),
        };
        recordIncubationRound({ input_sequence: lastTaskSequence, dir: isoRel,
          seeded: [...seededFiles], wrote: [...writtenFiles] });
      } else if (verifyEnabled) {
        const probeDir = resolve(root, "consult_probes");
        mkdirSync(probeDir, { recursive: true });
        let probeCount = 0;
        const envHint = workspacePolicy?.runtimeEnvHint ? ` ${workspacePolicy.runtimeEnvHint}` : "";
        const verifyTools = [
          { name: "list_workspace_files", description: "List files inside the read-only workspace view (excluding denied paths).",
            parameters: Type.Object({ subdir: Type.Optional(Type.String()), max_entries: Type.Optional(Type.Number()) }),
            execute: async (args: Record<string, any>) => {
              try {
                const limit = Math.max(1, Math.min(500, Math.floor(Number(args.max_entries ?? 100))));
                const found = listWorkspaceFiles(args.subdir ? String(args.subdir) : "", limit + 1);
                const truncated = found.length > limit;
                const files = truncated ? found.slice(0, limit) : found;
                return result({ files, returned: files.length, limit, truncated });
              } catch (error) { return result(String(error), true); }
            } },
          { name: "read_workspace_file", description: "Read a file from the read-only workspace view (path, start_line?, end_line?). Never writes.",
            parameters: Type.Object({ path: Type.String(), start_line: Type.Optional(Type.Number()), end_line: Type.Optional(Type.Number()) }),
            execute: async (args: Record<string, any>) => {
              try { return result(readOnlyWorkspaceFile(args.path, args.start_line, args.end_line)); }
              catch (error) { return result(String(error), true); }
            } },
          { name: "read_process_evidence", description: readProcessEvidenceDesc,
            parameters: readProcessEvidenceParams,
            execute: async (args: Record<string, any>) => executeReadProcessEvidence(syncedSequence, args) },
          { name: "python_probe", description: `Run a short Python probe (<= 60s, read-only) in a real subprocess for a counterexample check or small comparison. Return a concise result; source is persisted and referenced by probe_ref.${envHint}`,
            parameters: Type.Object({ code: Type.String() }),
            execute: async (args: Record<string, any>) => {
              if (typeof args.code !== "string" || !args.code.trim()) return result("code is required", true);
              const probeRef = resolve(probeDir, `${syncedSequence}-${++probeCount}.py`);
              writeFileSync(probeRef, args.code, "utf8");
              const snapshots = snapshotProtectedTargets();
              try {
                const out = await runNativePythonSubprocess(args.code, {
                  cwd: workspacePolicy?.workspaceRoot ?? wsRoot ?? process.cwd(),
                  timeoutMs: 60_000,
                  python: workspacePolicy?.pythonCommand,
                });
                if (verifyAndRevertProtectedTargets(snapshots)) {
                  recordProcess({ type: "probe", tool: "python_probe", probe_ref: probeRef, exit_code: out.exit_code, timed_out: out.timed_out, target_tampered: true });
                  return result("python_probe is read-only and modified a protected target file; changes were reverted", true);
                }
                recordProcess({ type: "probe", tool: "python_probe", probe_ref: probeRef, exit_code: out.exit_code, timed_out: out.timed_out });
                return result({ probe_ref: probeRef, stdout: out.stdout, stderr: out.stderr, exit_code: out.exit_code, timed_out: out.timed_out },
                  out.timed_out || out.exit_code !== 0);
              } catch (error) { return result(String(error), true); }
            } },
        ];
        const maxVerifyRounds = consultPolicy.maxVerifyRounds ?? 4;
        const verifyTimeoutMs = Math.min(300_000, Math.max(120_000, maxVerifyRounds * 30_000));
        const session = await runEvolutionSession({
          model: ctx.model, modelRegistry: ctx.modelRegistry,
          thinking: ctx.thinkingLevel && ctx.thinkingLevel !== "off" ? ctx.thinkingLevel : undefined,
          systemPrompt: slicedPrompt,
          dossier: JSON.stringify({ question }),
          tools: verifyTools, signal, timeoutMs: verifyTimeoutMs, maxRounds: maxVerifyRounds,
          record: item => {
            if (item.type === "usage") {
              recordChildUsage(item.usage);
              recordProcess({ type: "usage", actor: "task_child", usage: item.usage ?? {} });
              usageRecorded = true;
            }
          },
        });
        answer = {
          answer: session.note?.trim() || `consult finished: ${session.decision}`,
          ...childOutcome(session),
        };
      } else {
        const reply: any = await ctx.modelRegistry.streamSimple(ctx.model, {
          systemPrompt: slicedPrompt, messages: [{ role: "user", content: [{ type: "text", text: question }], timestamp: Date.now() }], tools: [],
        } as any, { signal } as any).result();
        answer = (reply.content ?? []).filter((part: any) => part.type === "text").map((part: any) => part.text).join("\n").trim();
        const ok = Boolean(answer) && !["error", "aborted"].includes(reply.stopReason);
        recordChildUsage(reply.usage ?? {});
        recordProcess({ type: "usage", actor: "task_child", usage: reply.usage ?? {} });
        usageRecorded = true;
        if (!ok) throw new Error(reply.errorMessage ?? "consult returned no answer");
      }
      unitsSinceL4L5Action = 0;
      if (!transient && name) {
        // A child session that timed out, aborted or errored returned no usable review; counting it
        // as a successful invocation is what made a timed-out subagent look healthy.
        components.recordInvocation("subagent", name, cycle, cycle,
          childFailure ? { ok: false, witness: childFailure } : { ok: true });
        if (role) recordBoundUse(role, !childFailure);
      }
      return answer;
    } catch (error) {
      if (!usageRecorded) {
        recordChildUsage({}, true);
        recordProcess({ type: "usage", actor: "task_child", usage: {}, incomplete: true });
      }
      if (!transient && name) {
        components.recordInvocation("subagent", name, cycle, cycle, { ok: false, witness: String(error) });
        if (role) recordBoundUse(role, false);
      }
      throw error;
    }
  };
  const handleHarness = async (request: KernelRequest) => {
    try {
      const name = String(request.name ?? "");
      if (request.op === "overview") return { result: { cycle, components: components.list().filter(item => eligible(item))
        .map(item => ({ kind: item.kind, name: item.name, version: item.version, summary: item.summary })) } };
      if (request.op === "search") {
        if (!prime[1]) throw new Error("component search requires P2");
        const query = String(request.query ?? "").toLowerCase().trim();
        if (!query) throw new Error("query is required");
        const kind = request.kind ? String(request.kind) as Kind : undefined;
        return { result: components.list(kind).filter(item => eligible(item) &&
          `${item.name} ${item.summary} ${item.body}`.toLowerCase().includes(query)).slice(0, Math.max(1, Math.min(20, Number(request.limit ?? 5))))
          .map(item => ({ kind: item.kind, name: item.name, version: item.version, summary: item.summary })) };
      }
      if (request.op === "get") {
        const item = active(String(request.kind) as Kind, name);
        components.recordRead(item.kind, name, cycle, cycle);
        recordProcess({ type: "component_read", kind: item.kind, name, version: item.version });
        return { result: item };
      }
      if (request.op === "skill_binding") {
        if (!prime[2]) throw new Error("skill execution requires P3");
        const skill = active("skill", name);
        const refs = [...skill.body.matchAll(/\btool:([a-z][a-z0-9_]*)\b/g)].map(match => match[1]);
        if (refs.length !== 1) throw new Error("skill needs exactly one tool:name binding");
        const tool = active("tool", refs[0]);
        return { result: { tool: tool.name, version: tool.version, source: tool.body } };
      }
      if (request.op === "skill_result") {
        const skill = active("skill", name);
        const tool = active("tool", String(request.tool));
        const refs = [...skill.body.matchAll(/\btool:([a-z][a-z0-9_]*)\b/g)].map(match => match[1]);
        if (tool.version !== request.version || refs.length !== 1 || refs[0] !== tool.name) throw new Error("skill binding changed during call");
        const ok = request.ok === true;
        components.recordInvocation("skill", name, cycle, cycle, { ok, witness: String(request.error ?? "").slice(0, 300) });
        components.recordInvocation("tool", tool.name, cycle, cycle, { ok });
        recordProcess({ type: "tool", tool: tool.name, component_version: tool.version, ok, via: "harness.run_skill" });
        recordProcess({ type: "tool", tool: name, component_id: `skill/${name}`, component_version: skill.version, ok, via: "harness.run_skill" });
        return { result: { recorded: true } };
      }
      if (request.op === "consult") {
        if (!prime[3]) throw new Error("consult requires P4");
        const data = request.data == null ? "" : `\nAdditional data: ${JSON.stringify(request.data).slice(0, 1000)}`;
        return { result: await consult(name || undefined, `${String(request.question ?? "").slice(0, 500)}${data}`, undefined, consultContext, {
          memories: Array.isArray(request.memories) ? request.memories.map(String) : undefined,
          skills: Array.isArray(request.skills) ? request.skills.map(String) : undefined,
          tools: Array.isArray(request.tools) ? request.tools.map(String) : undefined,
        }, request.readonly_verify === true, undefined, undefined, "agent_probe") };
      }
      throw new Error(`unknown harness op: ${request.op}`);
    } catch (error) { return { error: String(error) }; }
  };
  const pureToolReuse = (item: Component, args: unknown) => {
    const auto = item._host?.auto_scope as Record<string, unknown> | undefined;
    if (auto?.pure !== true) return undefined;
    const reuseMeta = auto.reuse && typeof auto.reuse === "object" && !Array.isArray(auto.reuse)
      ? auto.reuse as Record<string, unknown> : {};
    const artifactHash = item.hash;
    const equivalenceRaw = auto.equivalence_key ?? reuseMeta.equivalence_key ?? reuseMeta.equivalenceKey;
    const equivalenceKey = typeof equivalenceRaw === "string" && equivalenceRaw.trim() ? equivalenceRaw.trim() : undefined;
    const executionIdentity = executionIdentityOf({ artifactHash, equivalenceKey });
    if (!executionIdentity) return undefined;
    const rawInputVersion = reuseMeta.input_version ?? reuseMeta.inputVersion;
    const inputVersion = typeof rawInputVersion === "string" || typeof rawInputVersion === "number" ? rawInputVersion : undefined;
    const rawSeed = reuseMeta.seed;
    const seed = typeof rawSeed === "string" || typeof rawSeed === "number" ? rawSeed : undefined;
    const rawEnv = reuseMeta.env_version ?? reuseMeta.envVersion ?? process.env.HARNESS_ENV_VERSION;
    const envVersion = typeof rawEnv === "string" && rawEnv.trim() ? rawEnv.trim() : undefined;
    const rawEvaluator = reuseMeta.evaluator_version ?? reuseMeta.evaluatorVersion ?? process.env.HARNESS_EVALUATOR_VERSION;
    const evaluatorVersion = typeof rawEvaluator === "string" && rawEvaluator.trim() ? rawEvaluator.trim() : undefined;
    const rawScope = reuseMeta.scope ?? item.scope ?? "run";
    const scope = typeof rawScope === "string" && rawScope.trim() ? rawScope.trim() : "run";
    const reuseKey = reuseKeyOf({
      executionIdentity,
      inputVersion,
      params: args,
      seed,
      envVersion,
      evaluatorVersion,
      scope,
    });
    return { artifactHash, equivalenceKey, executionIdentity, inputVersion, params: args, seed, envVersion, evaluatorVersion, scope, reuseKey };
  };
  const mountTool = (name: string) => {
    const current = components.current("tool", name);
    if (roleOf(current ?? {}) === "library") return;
    const base = `Agent-authored Python tool ${name}(args). Takes one JSON object and returns a JSON-compatible value.`;
    const doc = current?.body ? boundToolDocstring(current.body, name) : undefined;
    const sampleEntry = current ? boundToolSamples.get(name) : undefined;
    const sample = sampleEntry && current && sampleEntry.version === current.version ? sampleEntry.example : undefined;
    const description = doc ? `${base} Docstring: ${doc}` : sample ? `${base} Example: ${sample}` : base;
    if (mounted.has(name) && mountedDescriptions.get(name) === description) return;
    mounted.add(name);
    mountedDescriptions.set(name, description);
    pi.registerTool({
      name, label: name, executionMode: "sequential",
      description,
      parameters: Type.Object({ args: Type.Record(Type.String(), Type.Any()) }),
      async execute(_id, args, signal) {
        let item: ReturnType<typeof components.current> | undefined;
        let reuse: ReturnType<typeof pureToolReuse>;
        try {
          if (!prime[0]) throw new Error("bound Python tools require P1");
          item = components.current("tool", name);
          if (!invokable(item)) throw new Error("tool is not active");
          if (!toolSelected(item)) throw new Error("tool is not selected by the active policy");
          reuse = pureToolReuse(item!, args.args);
          let boundResult: { value?: unknown; error?: string };
          let reuseHit = false;
          let cachedResultRef: string | undefined;
          if (reuse) {
            const lookup = readReuseEntry(harnessCacheDir, reuse.reuseKey);
            if (lookup.hit) {
              reuseHit = true;
              cachedResultRef = lookup.result_ref ?? reuseResultRef(reuse.reuseKey);
              boundResult = { value: lookup.value };
            } else {
              boundResult = !kernelEnabled()
                ? await pythonSubprocessInvoke(name, item.body, args.args)
                : (await restorePythonState(), (await python.run({ invoke: { name, source: item.body, args: args.args } },
                  async () => ({ error: "bound tools cannot call the host" }), signal)).result);
              if (!boundResult.error) {
                try {
                  writeReuseEntry(harnessCacheDir, {
                    reuseKey: reuse.reuseKey,
                    executionIdentity: reuse.executionIdentity,
                    artifactHash: reuse.artifactHash,
                    value: boundResult.value,
                    meta: { boundary: "pure_component", component: `tool/${item.name}@v${item.version}`, version: item.version },
                    inputVersion: reuse.inputVersion,
                    params: reuse.params,
                    seed: reuse.seed,
                    envVersion: reuse.envVersion,
                    evaluatorVersion: reuse.evaluatorVersion,
                    scope: reuse.scope,
                  });
                } catch { /* reuse persistence is best-effort */ }
              }
            }
            recordProcess({
              type: "computation_reuse",
              boundary: "pure_component",
              component: `tool/${item.name}@v${item.version}`,
              reuse_hit: reuseHit,
              reuse_key: reuse.reuseKey,
              execution_identity: reuse.executionIdentity,
              artifact_hash: reuse.artifactHash,
              ...(reuse.equivalenceKey ? { equivalence_key: reuse.equivalenceKey } : {}),
              ...(reuseHit && cachedResultRef ? { result_ref: cachedResultRef } : {}),
            });
          } else {
            boundResult = !kernelEnabled()
              ? await pythonSubprocessInvoke(name, item.body, args.args)
              : (await restorePythonState(), (await python.run({ invoke: { name, source: item.body, args: args.args } },
                async () => ({ error: "bound tools cannot call the host" }), signal)).result);
          }
          if (boundResult.error) throw new Error(boundResult.error);
          const reported = reportedFieldsFromValue(boundResult.value);
          const reuseInfo = reuse ? {
            reuse_hit: reuseHit,
            reuse_key: reuse.reuseKey,
            ...(reuse.equivalenceKey ? { equivalence_key: reuse.equivalenceKey } : {}),
            ...(reuseHit && cachedResultRef ? { result_ref: cachedResultRef } : {}),
          } : {};
          components.recordInvocation("tool", name, cycle, cycle, { ok: true, action_producing: false });
          recordBoundUse(item, true, { ...reported, ...reuseInfo });
          if (reported.reported_ok !== false && item) {
            if (!reuseHit) boundToolSamples.set(name, { version: item.version,
              example: `${name}(${conciseJson({ args: args.args }, 120)}) -> ${conciseJson(boundResult.value, 120)}` });
            mountTool(name);
          }
          system.control.afterToolCall({ name, op: "run_tool", isLocalVerification: true }, { ok: true });
          return result(boundResult.value, false, { ...reported, ...reuseInfo });
        } catch (error) {
          components.recordInvocation("tool", name, cycle, cycle, { ok: false, witness: String(error).slice(0, 300) });
          recordBoundUse(item, false, { error: String(error).slice(0, 300) });
          system.control.afterToolCall({ name, op: "run_tool", isLocalVerification: true }, { ok: false, error: String(error) });
          return result(String(error), true);
        }
      },
    });
  };
  for (const item of components.list("tool")) mountTool(item.name);

  pythonTool = { name: "python", label: "python", executionMode: "sequential",
    description: "Run Python in the shared task workspace (cwd = workspace). Variables survive cells and task instances. A `@tool` function publishes a reusable versioned tool that is mounted as a native callable tool and mirrored to `.harness_tools/<name>.py` for `import` in bash/python.",
    parameters: Type.Object({ code: Type.String() }),
    async execute(_id, args, signal) {
      try {
        const restarted = await restorePythonState();
        const output = await python.run({ code: args.code, bindings: pythonBindings() }, async (request: KernelRequest) => {
          if (request.t === "harness") return handleHarness(request);
          if (request.t !== "publish_tool") return { error: "unsupported kernel request" };
          try {
            if (!prime[0]) throw new Error("automatic tool publication requires P1");
            if (!allowComponentPublication) throw new Error("online evolution is disabled: @tool publication is blocked in this arm");
            const name = String(request.name);
            if (reserved.includes(name))
              throw new Error("reserved tool name");
            const previous = components.current("tool", name);
            const item = await system.publishWorkspace(request);
            if (previous?.version === item.version) return { result: { unchanged: true, version: item.version }, unchanged: true };
            components.recordChange("tool", name, cycle, cycle);
            recordProcess({ type: "component_change", kind: "tool", name, version: item.version, op: previous ? "redefine" : "define" });
            mountTool(name);
            syncExportTools();
            return { result: { version: item.version } };
          } catch (error) {
            components.recordPublishFailure(String(request.name), cycle, cycle, String(error));
            return { error: String(error) };
          }
        }, signal);
        recordBoundUses(output.result);
        system.control.afterToolCall(
          { name: "python", op: "python", isLocalVerification: true },
          { ok: !output.result.error, error: output.result.error ? String(output.result.error) : undefined },
        );
        system.activate();
        if (output.fresh) kernelGeneration++;
        return result({ ...output.result, kernel_generation: kernelGeneration,
          kernel_restarted: restarted || output.fresh && Boolean(output.previousExit) }, Boolean(output.result.error));
      } catch (error) { return result(String(error), true); }
    },
  };
  // Wave 1 (no-agent-python-default / python-subprocess): when workspacePolicy sets
  // enablePythonTool=false, L1 tools run per-invocation in real subprocesses
  // (pythonSubprocessInvoke) and the host never starts the long-lived kernel.
  if (kernelEnabled()) pi.registerTool(pythonTool);
  else python.close();

  pi.registerCommand?.("_cognitive_sync", {
    description: "Apply a committed public task event without starting a model turn.",
    handler: async (args: string, commandCtx?: any) => {
      // The outer program's solveStep runs inside this sync, before the first agent turn of the run
      // and therefore before `before_agent_start` ever hands us a context. A command context is the
      // same session context with the same selected model, so adopt it rather than leaving the
      // first unit's ctx.runAgent() with nothing to dispatch into.
      if (!consultContext?.model && commandCtx?.model) consultContext = commandCtx;
      const sequence = Number(args.trim());
      try {
      const events = history();
      const event = events.find(item => item.sequence === sequence);
      if (!event) throw new Error("unknown public event sequence");
      if (sequence !== syncedSequence + 1) throw new Error("public events must sync in sequence");
      if (event.type === "input") {
        beforeSubmitCalls.clear();
        replaysThisUnit = 0;
        // Left unawaited, the kernel's own automatic work (memory verification, the only writer of
        // recordProof on this path) landed at an arbitrary point in this sync and raced the host's
        // memory-check block below, which mutates the same component statuses.
        await system.input(event);
        rollingSummary.recordInput(system.continuity.snapshot().unitId, String(event.task?.prompt ?? ""));
        lastTask = event.task ?? {};
        lastTaskSequence = sequence;
        toolCallsThisUnit = 0;
        jobWaitCallsThisUnit = 0;
        consecutiveIdleJobWaits = 0;
        verifiedJobIdsThisUnit.clear();
        providerCircuitTripped = false;
        jobManager?.cancelAllRunning("new_unit_started");
        unitToolWaits = [];
        unitToolExecutions = [];
        graceWriteCalls = 0;
        graceVerifyCalls = 0;
        duplicateBlocksThisUnit = 0;
        nestedCallsThisUnit = 0;
        foldedToolCallIds.clear();
        unitHadCleanLocalVerify = false;
        unitTokensAccum = 0;
        unitExecTokensAccum = 0;
        unitToolErrorsAccum = 0;
        unitUsedComponents.clear();
        unitUsedVersions.clear();
        unitShownComponents.clear();
        unitShownMaterialVersions.clear();
        unitIndexedMaterialVersions.clear();
        consultCallsThisUnit.count = 0;
        const hostConsumptions = Array.isArray(event.control_consumptions)
          ? event.control_consumptions
          : Array.isArray(event.task?.control_consumptions)
            ? event.task.control_consumptions
            : [];
        for (const entry of hostConsumptions) {
          if (entry && typeof entry === "object" && typeof entry.control === "string" && entry.control) {
            recordControlConsumption(entry.control, entry.effective_value, Boolean(entry.changed));
          }
        }
      }
      if (event.type === "input" && prime[1]) {
        const query = String(event.task?.prompt ?? "").toLowerCase();
        const matches = components.list("memory").filter(item => eligible(item) && item.status !== "probation" &&
          item.body.toLowerCase().split(/\W+/).filter(Boolean).some((term: string) => term.length > 3 && query.includes(term)));
        for (const item of matches.slice(0, 4)) components.recordRead("memory", item.name, cycle, cycle);
      }
      if (event.type === "receipt") {
        const receipt = event.receipt ?? event;
        const isUncommittedDuplicate = Boolean((receipt as { duplicate?: unknown }).duplicate) && !receipt.action_id && !pendingAction;
        const isUncommittedInfraError = (receipt as { infra_error?: unknown }).infra_error === true
          && receipt.status === "environment_error" && !receipt.action_id && !pendingAction;
        const proposal = [...completedActions.values()].find(item => item.id === receipt.action_id);
        if (!proposal && (pendingAction || (receipt.status !== "unknown" && !isUncommittedDuplicate && !isUncommittedInfraError))) throw new Error("receipt does not match a submitted proposal");
        if (pendingAction && receipt.action_id !== pendingAction.id) throw new Error("receipt does not match the pending proposal");
        if (!isReceiptStatus(receipt.status)) throw new Error("unknown receipt status");
        if (receipt.status === "executed" && proposal) {
          if (settlementEnabled) settledToolCalls.add(proposal.toolCallId);
          cycle++;
        }
        if (proposal) {
          completedActions.delete(proposal.toolCallId);
          if (pendingAction?.toolCallId === proposal.toolCallId) pendingAction = undefined;
        }
        publicReceipts.push(receipt);
        recordComputationReuseResult(receipt as Record<string, any>);
        await system.receipt(event);
        const receiptSettlement = settlementOf(receipt);
        if (receiptSettlement.settled || receipt.episode_complete) {
          rollingSummary.recordReceipt(system.continuity.snapshot().unitId, {
            status: String(receipt.status ?? "unknown"),
            valid: receiptSettlement.valid,
            score: typeof receipt.score === "number" ? receipt.score : null,
            feedback: String(receipt.feedback ?? receipt.diagnostic ?? receipt.summary ?? ""),
          });
        }
      }
      const publicEvents = events.filter(item => item.sequence <= sequence);
      const sync = kernelEnabled()
        ? await python.run({ sync: { sequence, task: lastTask, history: publicReceipts,
          public_events: publicEvents, components: components.list() } },
          async () => ({ error: "host access is disabled during sync" }))
        : { result: { synced: sequence, fresh: false }, fresh: false };
      if (event.type === "input") {
        activeWorkflowPlan = undefined;
        solveStepEvolveRequest = undefined;
        taskEvolutionRequest = undefined;
        workflowCallsThisUnit = 0;
        await runRole("digest", { task: lastTask, sequence, run_facts: runFacts() }, sequence);
        if (prime[2]) {
          const wf = system.activeWorkflow();
          if (!wf.isDefault && wf.component) {
            if (!autoBindEnabled) {
              recordProcess({ type: "auto_binding_skipped", hook: "workflow_solve_step", component: wf.component.name });
            } else {
            const plan: ActiveWorkflowPlan = {
              component: wf.component.name,
              version: wf.component.version,
              hash: wf.component.hash,
              skills: [],
              prompts: [],
              memories: [],
              instructions: [],
              toolOutputs: [],
              agentNotes: [],
              deliveries: [],
              omitted: { items: 0, cut: 0, chars: 0 },
              evolveRequested: false,
              inputSequence: sequence,
              workflowCall: ++workflowCallsThisUnit,
              pinId: readPinnedExperiment()?.id,
              materials: [],
              tools: [],
            };
            const pushUnique = (list: string[], items: unknown) => {
              const accepted: string[] = [];
              if (!Array.isArray(items)) return accepted;
              for (const raw of items) {
                const name = String(raw ?? "").trim();
                if (!name || accepted.includes(name)) continue;
                accepted.push(name);
                if (!list.includes(name)) list.push(name);
              }
              return accepted;
            };
            // The notice and the cut mark are reserved up front, so a truncated block stays within budget.
            let planRoom = WORKFLOW_PLAN_TOTAL_CHARS - workflowPlanHeader(plan.component, plan.version).length - WORKFLOW_PLAN_CUT_MARK.length
              - 1 - workflowPlanNotice({ items: Number.MAX_SAFE_INTEGER, cut: 1, chars: Number.MAX_SAFE_INTEGER }).length;
            // Strict tail cut: the first line that does not fit closes the plan. Letting a later, shorter
            // line into the leftover space would be the host choosing what survives.
            const admit = (prefix: string, content: string): { text?: string; chars: number } => {
              const space = plan.omitted.items || plan.omitted.cut ? -1 : planRoom - 1 - prefix.length;
              if (content.length <= space) {
                planRoom -= 1 + prefix.length + content.length;
                return { text: content, chars: content.length };
              }
              if (space > 0) {
                plan.omitted.cut++;
                plan.omitted.chars += content.length - space;
                return { text: content.slice(0, space) + WORKFLOW_PLAN_CUT_MARK, chars: space };
              }
              plan.omitted.items++;
              plan.omitted.chars += content.length;
              return { chars: 0 };
            };
            // The budget is spent in call order, not completion order: `turn` resolves once every call
            // made before this one is done with the plan.
            let earlierCalls: Promise<unknown> = Promise.resolve();
            const inCallOrder = <R>(run: (turn: Promise<unknown>) => Promise<R>): Promise<R> => {
              const turn = earlierCalls;
              const done = run(turn);
              earlierCalls = Promise.allSettled([turn, done]);
              return done;
            };
            try {
              const wfRes = await system.runWorkflow("solveStep", {
                optional: true,
                noProgressStreak,
                timeoutMs: WORKFLOW_ENTRY_TIMEOUT_MS,
                signals: signalsForWorkflow(),
                incubations: incubationsForWorkflow(),
                policyState: policyStateForWorkflow(),
                handlers: {
                  remember: rememberPolicyState,
                  step: stepOpts => inCallOrder(async turn => {
                    await turn;
                    const skills = pushUnique(plan.skills, stepOpts.skills);
                    const prompts = pushUnique(plan.prompts, stepOpts.prompts);
                    const memories = pushUnique(plan.memories, stepOpts.memories);
                    let instruction: { offered_chars: number; accepted_chars: number } | undefined;
                    let feedback: { offered_chars: number; accepted_chars: number } | undefined;
                    const offered = typeof stepOpts.instruction === "string" ? stepOpts.instruction.trim() : "";
                    if (offered) {
                      const { text, chars } = admit("instruction: ", offered.slice(0, 400));
                      if (text !== undefined) plan.instructions.push(text);
                      instruction = { offered_chars: offered.length, accepted_chars: chars };
                    }
                    if (stepOpts.feedback !== undefined) {
                      const serialized = JSON.stringify(stepOpts.feedback);
                      const { text, chars } = admit("instruction: feedback: ", serialized.slice(0, 300));
                      if (text !== undefined) plan.instructions.push(`feedback: ${text}`);
                      feedback = { offered_chars: serialized.length, accepted_chars: chars };
                    }
                    const staged = skills.length > 0 || prompts.length > 0 || memories.length > 0
                      || Boolean(instruction?.accepted_chars) || Boolean(feedback?.accepted_chars);
                    return { ok: true, value: { staged, skills, prompts, memories,
                      ...(instruction ? { instruction } : {}), ...(feedback ? { feedback } : {}) } };
                  }),
                  deliver: ({ value, label }) => inCallOrder(async turn => {
                    await turn;
                    if (value === undefined) return { ok: false, error: "deliver requires a value" };
                    const content = typeof value === "string" ? value.trim() : JSON.stringify(value);
                    const tag = typeof label === "string" ? label.replace(/\s+/g, " ").trim().slice(0, 40) : "";
                    let accepted = 0;
                    if (content) {
                      const { text, chars } = admit(tag ? `result(${tag}): ` : "result: ", content);
                      if (text !== undefined) plan.deliveries.push({ label: tag, value: text });
                      accepted = chars;
                    }
                    return { ok: true, value: { staged: accepted > 0, offered_chars: content.length, accepted_chars: accepted } };
                  }),
                  runTool: ({ name, args }) => inCallOrder(async turn => {
                    const tool = components.current("tool", name);
                    if (!eligible(tool) || !tool) {
                      plan.tools.push({ tool: name, ok: false, error: `tool unavailable: ${name}` });
                      return { ok: false, error: `tool unavailable: ${name}` };
                    }
                    const checked = !kernelEnabled()
                      ? await pythonSubprocessInvoke(tool.name, tool.body, args)
                      : (await python.run({ invoke: { name: tool.name, source: tool.body, args } },
                        async () => ({ error: "host access disabled during workflow step" }))).result;
                    const errText = checked.error ? String(checked.error) : "";
                    components.recordInvocation("tool", tool.name, cycle, cycle, { ok: !errText, witness: errText });
                    system.append([{
                      unitId: system.continuity.snapshot().unitId,
                      actor: "system",
                      kind: "bound_use",
                      payload: { component: tool, via: "workflow_step", trigger: "automatic", automatic: true, ok: !errText,
                        workflow: { component: plan.component, version: plan.version, hash: plan.hash, workflow_call: plan.workflowCall } },
                    }]);
                    const rendered = errText ? `error: ${errText}` : JSON.stringify(checked.value ?? null);
                    // "Returned successfully", "the tool reported an error" and "the material was
                    // truncated at the call site" are three different facts (01-minimum-loop B).
                    plan.tools.push({ tool: name, version: tool.version, hash: tool.hash, ok: !errText, ...(errText ? { error: errText.slice(0, 200) } : {}),
                      ...(rendered.length > 300 ? { truncated: true } : {}) });
                    await turn;
                    const { text } = admit(`tool(${name}): `, rendered.slice(0, 300));
                    if (text !== undefined) plan.toolOutputs.push({ tool: name, summary: text });
                    return errText ? { ok: false, error: errText } : { ok: true, value: checked.value };
                  }),
                  runAgent: (opts, signal) => inCallOrder(async turn => {
                    if (!prime[3] || !consultContext) return { ok: false, error: "consult unavailable at unit start" };
                    try {
                      // The workflow's lifecycle timer is the only thing bounding this inner turn. Dropped,
                      // the turn keeps its own far larger budget and runs on after the workflow that asked
                      // for it timed out and the sync returned, spending tokens nothing is waiting for.
                      const ans = await consult(opts.name, opts.question, signal, consultContext, {
                        memories: opts.memories, skills: opts.skills, tools: opts.tools,
                      }, opts.readonlyVerify, opts.isolatedWorkdir, opts.seedFiles, "workflow_solveStep");
                      await turn;
                      // An isolated consult answers with an object whose artifact paths are the part
                      // outer code compares across inner turns, so the value travels whole and only
                      // the plan note is flattened to text.
                      const detailed = ans !== null && typeof ans === "object";
                      const note = detailed ? String((ans as { answer?: unknown }).answer ?? "") : String(ans);
                      const { text } = admit(`agent(${opts.name}): `, note.slice(0, 350));
                      if (text !== undefined) plan.agentNotes.push({ agent: opts.name, answer: text });
                      return { ok: true, value: detailed ? ans : { answer: ans } };
                    } catch (err) {
                      return { ok: false, error: String(err) };
                    }
                  }),
                  evolve: async (evolveOpts?: { trigger?: unknown; focus?: unknown }) => {
                    const defaultEvoNow = options.defaultEvolution ?? adapterDefaultEvolution().evolution;
                    const evolveAllowed = Boolean(options.evolutionEnabled && !defaultEvoNow?.lockPeriodic);
                    if (!evolveAllowed) {
                      const blockedReason = !options.evolutionEnabled ? "evolution_disabled" : "locked_periodic";
                      recordProcess({
                        type: "workflow_evolve_request",
                        component: plan.component,
                        version: plan.version,
                        hash: plan.hash,
                        entrypoint: "solveStep",
                        input_sequence: plan.inputSequence,
                        consumed: false,
                        blocked_reason: blockedReason,
                      });
                      return { ok: false, error: "evolution scheduling is disabled or locked to periodic cadence" };
                    }
                    plan.evolveRequested = true;
                    const trigger = typeof evolveOpts?.trigger === "string" && evolveOpts.trigger.trim() ? evolveOpts.trigger.trim() : undefined;
                    const focus = Array.isArray(evolveOpts?.focus)
                      ? evolveOpts.focus.map(item => String(item).trim()).filter(Boolean)
                      : undefined;
                    solveStepEvolveRequest = {
                      component: plan.component,
                      version: plan.version,
                      hash: plan.hash,
                      inputSequence: plan.inputSequence,
                      ...(trigger ? { trigger } : {}),
                      ...(focus?.length ? { focus } : {}),
                    };
                    recordProcess({
                      type: "workflow_evolve_request",
                      component: plan.component,
                      version: plan.version,
                      hash: plan.hash,
                      entrypoint: "solveStep",
                      input_sequence: plan.inputSequence,
                      ...(trigger ? { trigger } : {}),
                      ...(focus?.length ? { focus } : {}),
                      pending: true,
                      consumed: false,
                    });
                    return { ok: true, value: { scheduled: true, deferred_to_settle: true } };
                  },
                  submit: async () => ({ ok: true, value: { deferred_to_native_submission: true } }),
                },
              });
              if (!wfRes.skipped) {
                activeWorkflowPlan = plan;
                workflowPlans.set(sequence, plan);
                // B (prepare): resolve every material the workflow named against the version live at
                // this boundary, so "the preparation asked for it" never silently becomes "the unit
                // used it". Missing and ineligible materials are recorded, not dropped.
                const materialStatus = (kind: "skill" | "prompt" | "memory", name: string): WorkflowMaterial => {
                  const item = components.current(kind, name);
                  if (!item) return { kind, name, version: 0, status: "missing" };
                  const truncated = item.kind === "memory" && item.body.length > 1800;
                  if (!eligible(item)) return { kind, name, version: item.version, status: "ineligible", ...(truncated ? { truncated } : {}) };
                  return { kind, name, version: item.version, status: "resolved", ...(truncated ? { truncated } : {}) };
                };
                plan.materials = [
                  ...plan.skills.map(name => materialStatus("skill", name)),
                  ...plan.prompts.map(name => materialStatus("prompt", name)),
                  ...plan.memories.map(name => materialStatus("memory", name)),
                ];
                recordProcess({
                  type: "workflow_solve_step",
                  component: wf.component.name,
                  version: wf.component.version,
                  hash: plan.hash,
                  input_sequence: plan.inputSequence,
                  workflow_call: plan.workflowCall,
                  boundary: reviewBoundary,
                  pin_id: plan.pinId,
                  skills: plan.skills,
                  prompts: plan.prompts,
                  memories: plan.memories,
                  materials: plan.materials,
                  tools: plan.tools,
                  tools_run: plan.tools.filter(item => item.version !== undefined).length,
                  ops: wfRes.ops.length,
                });
                if (plan.omitted.items || plan.omitted.cut) {
                  recordProcess({
                    type: "workflow_plan_truncated",
                    component: plan.component,
                    version: plan.version,
                    hash: plan.hash,
                    input_sequence: plan.inputSequence,
                    workflow_call: plan.workflowCall,
                    budget_chars: WORKFLOW_PLAN_TOTAL_CHARS,
                    dropped_items: plan.omitted.items,
                    cut_items: plan.omitted.cut,
                    dropped_chars: plan.omitted.chars,
                  });
                }
              }
            } catch (error) {
              recordProcess({ type: "orchestration_error", entrypoint: "solveStep", component: wf.component.name, error: String(error) });
            }
            }
          }
        }
      }
      if (event.type === "receipt") await runRole("digest", { task: lastTask, receipt: event.receipt ?? event, sequence, run_facts: runFacts() }, sequence);
      if (event.type === "receipt" && prime[1]) for (const item of components.list("memory").filter(item => eligible(item))) {
        const binding = /(?:^|[\s`"'(-])check:tool:([a-z][a-z0-9_]*)\b/.exec(item.body);
        if (!binding) continue;
        if (!autoBindEnabled) {
          recordProcess({ type: "auto_binding_skipped", hook: "memory_check", memory: item.name, tool: binding[1] });
          continue;
        }
        const tool = components.current("tool", binding[1]);
        let status = "error", witness = `tool/${binding[1]} is not active`;
        if (eligible(tool) && tool?.status !== "probation") {
          const memoryArgs = {
            task: lastTask,
            receipt: publicReceipts[publicReceipts.length - 1],
            sequence,
            body: item.body,
            summary: item.summary,
            memory: { name: item.name, version: item.version, body: item.body, summary: item.summary, status: item.status },
          };
          const memoryResult = !kernelEnabled()
            ? await pythonSubprocessInvoke(tool.name, tool.body, memoryArgs)
            : (await python.run({ invoke: { name: tool.name, source: tool.body, args: memoryArgs } },
              async () => ({ error: "host access is disabled during memory check" }))).result;
          if (memoryResult.error) witness = memoryResult.error;
          else {
            const verdict = normalizeCheckVerdict(memoryResult.value);
            if (verdict.explicit) {
              status = verdict.status;
              witness = String(verdict.witness ?? "");
            } else {
              const expected = 'check must return {"status":"supported"|"counterexample"|"unknown","witness":"..."}';
              witness = verdict.witness ? `${verdict.witness}; ${expected}` : expected;
            }
          }
        }
        const record = { sequence, memory: item.name, version: item.version, status, witness: witness.slice(0, 500) };
        if (status === "counterexample" || latestCheck?.sequence !== sequence) latestCheck = record;
        writeFileSync(resolve(root, "memory-checks.jsonl"), JSON.stringify(record) + "\n", { flag: "a" });
        components.recordInvocation("memory", item.name, cycle, cycle, { ok: status === "supported", action_producing: status === "supported" || status === "counterexample", witness: `${status}: ${witness}` });
        if (status === "counterexample") components.markStatus("memory", item.name, "contradicted");
        else if (status === "supported" && item.status === "probation") components.markStatus("memory", item.name, "confirmed");
      }
      if (event.type === "receipt" && prime[2] && loop) {
        const receipt = event.receipt ?? event;
        const verified = latestCheck?.sequence === sequence && latestCheck.status === "counterexample";
        let completionDone: boolean | undefined;
        let completionProgress: number | undefined;
        if (loop.method?.startsWith("skill:")) {
          if (!autoBindEnabled) {
            recordProcess({ type: "auto_binding_skipped", hook: "loop_method", skill: loop.method });
          } else {
          const skillName = /^skill:([a-z][a-z0-9_]*)$/.exec(loop.method)?.[1];
          const skill = skillName && components.current("skill", skillName);
          const refs = skill?.body.match(/\btool:([a-z][a-z0-9_]*)\b/g) ?? [];
          const toolName = refs.length === 1 ? refs[0].slice(5) : undefined;
          const tool = toolName && components.current("tool", toolName);
          let error = !eligible(skill) || skill?.status === "probation" ? `skill/${skillName} is not active`
            : !toolName ? "method skill needs exactly one tool:name binding"
            : !eligible(tool) || tool?.status === "probation" ? `tool/${toolName} is not active` : "";
          let output: unknown;
          if (!error && tool) {
            const methodArgs = { task: lastTask, receipt, sequence };
            const run = !kernelEnabled()
              ? await pythonSubprocessInvoke(tool.name, tool.body, methodArgs)
              : (await python.run({ invoke: { name: tool.name, source: tool.body, args: methodArgs } },
                async () => ({ error: "host access is disabled during orchestration method" }))).result;
            if (run.error) error = run.error;
            else output = run.value;
            components.recordInvocation("tool", tool.name, cycle, cycle, { ok: !error, witness: error });
          }
          if (skillName && skill) components.recordInvocation("skill", skillName, cycle, cycle, { ok: !error, witness: error });
          latestMethod = { sequence, skill: loop.method, status: error ? "error" : "ok",
            ...(error ? { error } : { output }) };
          writeFileSync(resolve(root, "loop-methods.jsonl"), JSON.stringify({ ...latestMethod,
            component_id: skill ? `skill/${skill.name}` : undefined, version: skill?.version,
            tool: tool ? tool.name : undefined, tool_version: tool ? tool.version : undefined }) + "\n", { flag: "a" });
          }
        }
        if (loop.completion_check) {
          if (!autoBindEnabled) {
            recordProcess({ type: "auto_binding_skipped", hook: "loop_completion_check", tool: loop.completion_check });
          } else {
          const binding = /^tool:([a-z][a-z0-9_]*)$/.exec(loop.completion_check);
          const tool = binding && components.current("tool", binding[1]);
          let status = "error";
          let error = binding ? `tool/${binding[1]} is not active` : "completion_check must be tool:<name>";
          if (eligible(tool) && tool?.status !== "probation") {
            const completionArgs = { task: lastTask, receipt, sequence };
            const checked = !kernelEnabled()
              ? await pythonSubprocessInvoke(tool.name, tool.body, completionArgs)
              : (await python.run({ invoke: { name: tool.name, source: tool.body, args: completionArgs } },
                async () => ({ error: "host access is disabled during completion check" }))).result;
            if (checked.error) error = checked.error;
            else if (checked.value && typeof checked.value.done === "boolean" &&
              (checked.value.progress === undefined || typeof checked.value.progress === "number" && Number.isFinite(checked.value.progress))) {
              completionDone = checked.value.done;
              completionProgress = checked.value.progress;
              status = completionDone ? "done" : "pending";
              error = "";
            } else error = "completion check must return {done: boolean, progress?: finite number}";
            components.recordInvocation("tool", tool.name, cycle, cycle, { ok: status !== "error", witness: error });
          }
          latestCompletion = { sequence, tool: loop.completion_check, status,
            ...(completionProgress === undefined ? {} : { progress: completionProgress }), ...(error ? { error } : {}) };
          writeFileSync(resolve(root, "loop-checks.jsonl"), JSON.stringify({ ...latestCompletion,
            component_id: tool ? `tool/${tool.name}` : undefined, version: tool ? tool.version : undefined }) + "\n", { flag: "a" });
          }
        }
        const failed = verified || settlementOf(receipt).failed
          || latestMethod?.sequence === sequence && latestMethod.status === "error"
          || latestCompletion?.sequence === sequence && latestCompletion.status === "error";
        const nextPhase = failed ? "REFRAME" : completionDone === true ? "EXPLOIT" : loop.phase;
        recordProcess({ type: "loop_transition", sequence, from: loop.phase,
          to: loop.phases.includes(nextPhase) ? nextPhase : loop.phase,
          environment_episode_complete: Boolean(receipt.episode_complete),
          author_completion: completionDone ?? null, author_progress: completionProgress ?? null,
          no_progress: null, new_states: null, surprises: null });
        if (loop.phases.includes(nextPhase)) loop = { ...loop, phase: nextPhase };
      }
      if (event.type === "receipt" && latestCheck && components.current("memory", latestCheck.memory)?.version !== latestCheck.version)
        latestCheck = undefined;
      if (event.type === "receipt" && (event.receipt ?? event).episode_complete) {
        const settledReceipt = event.receipt ?? event;
        const settledStatus = String(settledReceipt.status ?? "unknown");
        const isInfraError = (settledReceipt as { infra_error?: unknown }).infra_error === true;
        // One reading of the receipt, shared with the served host (unit_settlement.ts). A status
        // the bridge understands is a verdict by itself; `unknown` is only a verdict when the
        // receipt says so with an explicit `valid` (a `turn ended without a submission` receipt
        // reports `valid: false`); a bare `unknown` still ends the instance reporting no success,
        // no failure and no unit verification (audit #05).
        const settlement = settlementOf(settledReceipt);
        const settled = settlement.settled;
        const hadCleanLocalVerify = unitHadCleanLocalVerify;
        const validUnit = settlement.valid;
        const duplicateReceipt = settlement.duplicate;
        const activePin = readPinnedExperiment();
        advanceProposalsOnReceipt(sequence, settledReceipt as Record<string, unknown>, settlement, settledStatus);
        void activePin;
        if (unitHadCleanLocalVerify && settlement.failed && !duplicateReceipt) {
          localOkOfficialFailedCount++;
          recordProcess({ type: "local_ok_official_failed", sequence, tool_count: unitToolWaits.length });
        }
        {
          const settledRecord = settledReceipt as Record<string, unknown>;
          const receiptScore = typeof settledRecord.score === "number" && Number.isFinite(settledRecord.score)
            ? Number(settledRecord.score) : undefined;
          const signals = readTaskSignals();
          const bestScore = typeof signals.best_score === "number" && Number.isFinite(signals.best_score)
            ? signals.best_score : undefined;
          const bestRef = typeof signals.best_ref === "string" && signals.best_ref ? signals.best_ref : undefined;
          recordTaskStateFromTask({
            ...(bestScore !== undefined ? {
              best: {
                score: bestScore,
                ...(bestRef ? { ref: bestRef } : {}),
              },
            } : {}),
            last_receipt: {
              sequence,
              status: settledStatus,
              valid: settlement.valid,
              ...(receiptScore !== undefined ? { score: receiptScore } : {}),
              ...(typeof settledRecord.improved === "boolean" ? { improved: settledRecord.improved } : {}),
            },
          }, "host", { evidence_refs: [`seq:${sequence}`] });
        }
        // consultCallsThisUnit is reset per unit; the consult cap would already stop the agent,
        // so the count at receipt time equals consults made in this unit.
        const receiptConsults = consultCallsThisUnit.count;
        // B (settlement): defer closing the workflow outcome until after `due` is computed so
        // `evolve_request_consumed` reflects whether the request actually scheduled a review.
        const settleWorkflowPlan = activeWorkflowPlan;
        let workflowOutcomeEmitted = false;
        const emitWorkflowOutcome = (reviewScheduled: boolean, unconsumedReason?: string) => {
          if (!settleWorkflowPlan || workflowOutcomeEmitted) return;
          workflowOutcomeEmitted = true;
          const plan = settleWorkflowPlan;
          const consumed = Boolean(plan.evolveRequested && reviewScheduled);
          recordProcess({
            type: "workflow_unit_outcome",
            component: plan.component,
            version: plan.version,
            hash: plan.hash,
            input_sequence: plan.inputSequence,
            workflow_call: plan.workflowCall,
            boundary: reviewBoundary,
            executed: plan.submissionCallId ? "submitted" : "unknown",
            submission_call_id: plan.submissionCallId,
            experiment_id: plan.pinId,
            settled,
            verdict: settledStatus,
            duplicate: duplicateReceipt,
            evolve_requested: plan.evolveRequested,
            evolve_request_consumed: consumed,
            tools: plan.tools,
            materials: plan.materials,
          });
          if (plan.evolveRequested) {
            recordProcess({
              type: consumed ? "workflow_evolve_consumed" : "workflow_evolve_unconsumed",
              component: plan.component,
              version: plan.version,
              hash: plan.hash,
              input_sequence: plan.inputSequence,
              settled,
              verdict: settledStatus,
              ...(consumed ? {} : { reason: unconsumedReason ?? "not_due" }),
            });
          }
        };
        ingestExportedToolUses();
        ingestCacheEvents();
        let orchestrationRolledBack = false;
        let toolRolledBack = false;
        if (!isInfraError) {
          const beforeTrials = new Map(system.trials.all().map(t => [`${t.kind}/${t.name}@v${t.version}`, t.status]));
          system.close(event, [...beforeSubmitCalls]);
          beforeSubmitCalls.clear();
          const revertedLayersThisUnit: EvolutionLayer[] = [];
          for (const trial of system.trials.all()) {
            const ref = `${trial.kind}/${trial.name}@v${trial.version}`;
            if (beforeTrials.get(ref) !== "trial" || trial.status === "trial") continue;
            recordProcess({ type: "orchestration_trial", verdict: trial.status,
              kind: trial.kind, name: trial.name, version: trial.version });
            if (trial.predicate) {
              recordProcess({
                type: "predicate_window_settled",
                component: ref,
                verdict: trial.status,
                ...(trial.fastReverted ? { fast_reverted: true } : {}),
                evaluation: trial.predicateEvaluation ?? null,
              });
            } else if (trial.provisionalComparison) {
              recordProcess({
                type: "provisional_window_settled",
                component: ref,
                verdict: trial.status,
                ...(trial.fastReverted ? { fast_reverted: true } : {}),
                provisional_comparison: trial.provisionalComparison,
              });
            } else if (trial.fastReverted) {
              recordProcess({
                type: "trial_fast_reverted",
                component: ref,
                verdict: trial.status,
              });
            }
            if (trial.status === "rolled_back") {
              const comp = components.read(trial.kind, trial.name, trial.version);
              const rLayer = (comp?.layer ?? defaultLayerForCarrier(trial.kind as CarrierKind)) as EvolutionLayer;
              if (!revertedLayersThisUnit.includes(rLayer)) revertedLayersThisUnit.push(rLayer);
              if (trial.kind === "orchestration") {
                orchestrationRolledBack = true;
                if (loopComponentName === trial.name) {
                  activePolicy = undefined;
                  activeRawPolicy = undefined;
                }
              } else if (trial.kind === "tool") {
                toolRolledBack = true;
              }
            }
          }
          if (settled) {
            if (settlement.failed && unitExecTokensAccum > 0) {
              const recorded = evolutionEconomics.recordFailedUnitTokens(unitExecTokensAccum);
              recordProcess({ type: "failed_unit_tokens_recorded", tokens: recorded, reason: "failed_unit" });
            }
            unitExecTokensAccum = 0;
            totalSettledUnitsForEcon += 1;
            totalErrorsForEcon += unitToolErrorsAccum + (settlement.failed ? 1 : 0);
            const econSignals = readTaskSignals();
            const econScoreRelDelta = typeof econSignals.relative_progress === "number" ? econSignals.relative_progress : null;
            const econSettle = evolutionEconomics.settleUnit({
              unitIndex: reviewBoundary + 1,
              usedComponentIds: [...unitUsedComponents],
              shownComponentIds: [...unitShownComponents],
              unitTokens: unitTokensAccum,
              valid: settlement.valid,
              scoreRelDelta: econScoreRelDelta,
            });
            for (const cid of econSettle.demoted) {
              recordProcess({ type: "context_tax_demoted", component: cid, lambda: econSettle.lambda, boundary: reviewBoundary + 1 });
            }
            if (evolutionPolicy) {
              const mutatedLayerInvoked = evolutionPolicy.wasChangedComponentUsed([...unitUsedVersions.values()]);
              const evalForPolicy = evaluationFor(settledReceipt as Record<string, unknown>);
              const policyUpdate = evolutionPolicy.observeUnit({
                sequence,
                improved: evalForPolicy.improved,
                noisy: settledReceipt.noise === true,
                comparable: evalForPolicy.comparable,
                valid: settlement.valid,
                unitErrors: unitToolErrorsAccum + (settlement.failed ? 1 : 0),
                unitTokens: unitTokensAccum,
                mutatedLayerInvoked,
                mutatedMaterialExposed: evolutionPolicy.wasChangedComponentUsed([...unitShownMaterialVersions.values()]),
                mutatedMaterialIndexed: evolutionPolicy.wasChangedComponentUsed([...unitIndexedMaterialVersions.values()]),
                trialReverted: revertedLayersThisUnit.length > 0,
                revertedLayers: revertedLayersThisUnit,
              });
              if (policyUpdate.settled) {
                recordProcess({
                  type: "evolution_policy_update",
                  boundary: reviewBoundary + 1,
                  reward: policyUpdate.reward,
                  reason: policyUpdate.reason,
                  layers: policyUpdate.layers,
                  weights: policyUpdate.weights,
                  mode: policyUpdate.mode,
                });
              }
            }
          }
          if (orchestrationRolledBack) recomputeControls({ recordEvent: true });
          if (toolRolledBack) syncExportTools();
          if (settled) {
            const settledControls = { ...system.control.getControls(), ...(activeDeclaredControls ?? {}), ...(activePolicy?.controls ?? {}) } as Record<string, unknown>;
            unitMetaByIndex.set(reviewBoundary + 1, { controls: settledControls, consults: Math.max(0, receiptConsults) });
            unitMetaByUnit.set(system.continuity.snapshot().unitId, { controls: settledControls, consults: Math.max(0, receiptConsults) });
            if (hadCleanLocalVerify && !validUnit && !duplicateReceipt) localOkOfficialFailedCount++;
            unitHadCleanLocalVerify = false;
          }
          if (settled) system.control.onUnitSettle({
            unitId: system.continuity.snapshot().unitId,
            valid: settlement.valid,
          });
        }
        const episodeIndex = reviewBoundary + 1;
        episodes.append({ sequence: episodeIndex, inputSequence: lastTaskSequence, receiptSequence: sequence,
          input: JSON.stringify(lastTask).slice(0, 180), receipt: JSON.stringify(settledReceipt).slice(0, 240),
          outcome: String(settledReceipt.status ?? "unknown"),
          important: settlement.failed || latestCheck?.status === "counterexample" });
        components.onScopeTransition(
          cycle,
          cycle + 1,
          options.scopeTransitionMode === "same_scope_local_only" ? { sameScopeLocalOnly: true } : undefined,
        );
        // afterSettle runs later in this same sync, and the prune below would otherwise hand it a view
        // with this unit's detectors already removed — the one moment it most needs them. Captured
        // here rather than moving the prune, which the next unit's prompt depends on.
        settledSignals = signalsForWorkflow();
        // The checker runs at submit, so the next unit's prompt is the first that can show its verdict.
        for (const [key, entry] of latestRoleOutputs) if (entry.role !== "checker") latestRoleOutputs.delete(key);
        if (loopComponentName && components.current("orchestration", loopComponentName)?.status === "dormant") {
          const deadIdx = orchestrationOrder.indexOf(loopComponentName);
          if (deadIdx !== -1) orchestrationOrder.splice(deadIdx, 1);
          loop = undefined;
          latestCompletion = undefined;
          latestMethod = undefined;
          const remaining = orchestrationOrder.slice().reverse()
            .find(name => eligible(components.current("orchestration", name)));
          loopComponentName = remaining
            ?? components.list("orchestration").filter(item => eligible(item)).at(-1)?.name;
        }
        const candidate = prime[2] && loopComponentName ? components.current("orchestration", loopComponentName) : undefined;
        let orchestration = candidate && eligible(candidate) ? candidate : undefined;
        // Workflow dispatch and its evidence must select the same live object. solveStep reaches the
        // workflow through activeWorkflow() alone, but afterSettle used to reach it through
        // loopComponentName, which is only ever assigned by a reflect pass in this process and is
        // never hydrated from disk — so on any resumed run afterSettle silently stopped firing while
        // solveStep kept working. Fall back to the dispatched object rather than the remembered name.
        const selectedWorkflow = prime[2] ? system.activeWorkflow() : undefined;
        if (selectedWorkflow?.component && (!orchestration || isWorkflowSource(orchestration.body)))
          orchestration = selectedWorkflow.component;
        const receipt = event.receipt ?? event;
        const failed = settlement.failed;
        const contradicted = latestCheck?.sequence === sequence && latestCheck.status === "counterexample";
        const policy = reviewPolicy(orchestration && !isExecutablePolicy(orchestration.body) && !isWorkflowSource(orchestration.body) ? orchestration.body : "");
        const defaultEvo = options.defaultEvolution ?? adapterDefaultEvolution().evolution;
        let scheduledRounds: number | undefined;
        let policyDue = false;
        // A1/A2: "the entrypoint did not run" is not "it ran and asked for nothing". `missing`
        // (no such entrypoint) and `error` (it threw) both defer to the default event/cooldown path;
        // only `executed` lets a custom hook's silence suppress the default review.
        let afterSettleState: "missing" | "error" | "executed" | undefined;
        let afterSettleEvolveRequest: { trigger?: string; focus?: string[]; inquiry?: unknown } | undefined;
        let due = false;
        let scheduleReason: string | undefined;
        let pendingAgentRequest: { source: "task_tool" | "workflow_solve_step" | "workflow_after_settle"; reason?: string; trigger?: string; focus?: string[]; inquiry?: unknown } | undefined;
        let triggerSignals: string[] = [];
        let triggerMode: "periodic_floor" | "demand_driven" = "periodic_floor";
        let stateDemands: Array<Record<string, any>> = [];
        let urgentDemands: Array<Record<string, any>> = [];
        let adaptThrottled = false;
        let throttleReason: string | undefined;
        let effectiveCooldownValue: number | undefined;
        let reflectTrack: "engineering_l1_l3" | "strategy_l4_l5" | "dual_l1_l3_and_l4_l5" | "unified" = "engineering_l1_l3";
        let extraStrategyPass = false;
        let cadenceSnapshot = {
          review_boundary: reviewBoundary,
          units_since_strategy_review: unitsSinceStrategyReview,
          units_since_l4_l5_action: unitsSinceL4L5Action,
          milestone_every_n: 0,
          strategy_every_n: 0,
          no_progress_streak: noProgressStreak,
          reviews_since_last_improvement: reviewsSinceLastImprovement,
          consecutive_incomplete_reviews: consecutiveIncompleteReviews,
        };
        if (!settled) {
          recordProcess({ type: "orchestration_settle_skipped", status: settledStatus, reason: "receipt carries no verdict" });
        } else if (isInfraError) {
          due = false;
          adaptThrottled = true;
          throttleReason = "infra_error_isolated";
          recordProcess({
            type: "infra_error_isolated",
            sequence,
            status: settledStatus,
            summary: String((receipt as { summary?: unknown }).summary ?? ""),
          });
        } else {
          reviewBoundary++;
          unitsSinceStrategyReview++;
          unitsSinceL4L5Action++;
          const receiptStreak = (receipt as { no_progress_streak?: unknown }).no_progress_streak;
          const isDuplicate = settlement.duplicate;
          const evaluation = evaluationFor(receipt as Record<string, unknown>);
          const improvement = evaluation.improved;
          const cacheHit = evaluation.cacheHit;
          const invalidSignal = !isDuplicate && !cacheHit && failed;
          recordProcess({
            type: "unit_verdict",
            sequence,
            outcome: evaluation.outcome,
            comparable: evaluation.comparable,
            comparator: evaluation.comparator,
            scope: evaluation.scope,
            ...(improvement !== undefined ? { improved: improvement } : {}),
            ...(cacheHit ? { cache_hit: true } : {}),
          });
          // Three-valued progress: only an explicit/comparable non-improvement raises the streak;
          // a true verdict resets it; missing comparability holds it unchanged (comparable=false).
          if (improvement === true) {
            noProgressStreak = 0;
          } else if (improvement === false) {
            const reported = typeof receiptStreak === "number" && Number.isFinite(receiptStreak) && receiptStreak >= 0
              ? Math.floor(receiptStreak) : undefined;
            noProgressStreak = reported !== undefined
              ? Math.max(noProgressStreak + 1, reported)
              : noProgressStreak + 1;
          }
          if (improvement === true) {
            reviewsSinceLastImprovement = 0;
            consecutiveIncompleteReviews = 0;
          }
          // Evaluator-supplied gain against the selected parent, not a host interpretation
          // of the task: only an explicit delta_vs_parent updates this streak; otherwise hold.
          const parentDelta = (receipt as { delta_vs_parent?: unknown }).delta_vs_parent;
          if (settlement.valid && !isDuplicate && !cacheHit && typeof parentDelta === "number" && Number.isFinite(parentDelta)) {
            smallPositiveGainStreak = parentDelta > 0 && parentDelta <= 0.05 ? smallPositiveGainStreak + 1 : 0;
            if (smallPositiveGainStreak === 0) slowingSignalSent = false;
          }
          const readStateTaskDemands = (): Array<Record<string, any>> => {
            const statePath = workspacePolicy?.stateFilePath;
            if (!statePath || !existsSync(statePath)) return [];
            try {
              const parsed = JSON.parse(readFileSync(statePath, "utf8")) as { task_demands?: unknown };
              return Array.isArray(parsed.task_demands)
                ? parsed.task_demands.filter((item): item is Record<string, any> => Boolean(item && typeof item === "object"))
                : [];
            } catch { return []; }
          };
          stateDemands = readStateTaskDemands();
          urgentDemands = stateDemands.filter(d => d.urgent === true);
          if (defaultEvo?.mode === "on_events") {
            const onEvents = (defaultEvo.onEvents ?? DEFAULT_ON_EVENTS) as readonly string[];
            const minNoProgressStreak = Math.max(1, Number(defaultEvo.minNoProgressStreak ?? 1) || 1);
            const milestoneEveryN = Math.max(0, Number(defaultEvo.milestoneEveryN ?? 0) || 0);
            const cooldown = typeof defaultEvo.noProgressCooldown === "number"
              ? Math.max(0, defaultEvo.noProgressCooldown)
              : defaultEvo.noProgressCooldown === false ? 0 : Math.max(1, defaultEvo.everyNUnits ?? 1);
            const cooled = lastAdaptReviewBoundary < 0 || reviewBoundary - lastAdaptReviewBoundary >= cooldown;
            const noGainBackoffAfter = Math.max(0, Number(defaultEvo.noGainBackoffAfter ?? 0) || 0);
            const noGainCooldownUnits = Math.max(1, Number(defaultEvo.noGainCooldownUnits ?? 3) || 3);
            const backoffActive = noGainBackoffAfter > 0 && reviewsSinceLastImprovement >= noGainBackoffAfter;
            const incompletePenalty = consecutiveIncompleteReviews >= 2 ? 1 : 0;
            const effectiveCooldown = backoffActive ? Math.max(cooldown, noGainCooldownUnits + incompletePenalty) : cooldown;
            const backoffCooled = lastAdaptReviewBoundary < 0 || reviewBoundary - lastAdaptReviewBoundary >= effectiveCooldown;
            const throttledByBackoff = backoffActive && !backoffCooled;
            // Periodic safety floor stretches under backoff instead of shutting off completely.
            const effectiveMilestoneEveryN = milestoneEveryN > 0
              ? (backoffActive ? Math.max(milestoneEveryN * 2, milestoneEveryN + 2) : milestoneEveryN)
              : 0;
            const warmupUnits = Math.max(0, Number(defaultEvo.warmupUnits ?? 0) || 0);
            const inWarmup = warmupUnits > 0 && reviewBoundary <= warmupUnits;
            // Blind feedback (executed receipts without any numeric score) cannot ground a
            // periodic boundary review when the adapter opts in; failure signals or an
            // agent-declared schedule may still wake ADAPT until a scored receipt exists.
            const boundaryGrounding = feedbackGroundingOf(events.filter(item => item.type === "receipt" && item.sequence <= sequence));
            const milestoneGrounded = defaultEvo.milestoneRequiresScoredFeedback !== true || boundaryGrounding.scored_units > 0;
            const unstretchedMilestoneDue = milestoneGrounded && milestoneEveryN > 0 && reviewBoundary > 0 && reviewBoundary % milestoneEveryN === 0;
            const milestoneDue = milestoneGrounded && effectiveMilestoneEveryN > 0 && reviewBoundary > 0 && reviewBoundary % effectiveMilestoneEveryN === 0;
            const reviewMode = options.reviewMode ?? "unified";
            const demandDue = reviewMode !== "unified" && urgentDemands.length > 0 && cooled && !throttledByBackoff;
            const unitToolFailures = onEvents.includes("tool_error")
              ? (() => {
                const hist = history();
                const prevReceiptSeq = Number(hist.filter(ev => ev.type === "receipt" && ev.sequence < sequence).at(-1)?.sequence ?? 0);
                const currentInputSeq = Number(hist.filter(ev => ev.type === "input" && ev.sequence <= sequence).at(-1)?.sequence ?? 0);
                return records(processPath).filter(ev => {
                  if (ev.type !== "tool" || ev.actor !== "task" || ev.ok !== false) return false;
                  if (typeof ev.input_sequence === "number" && currentInputSeq > 0) return ev.input_sequence === currentInputSeq;
                  return ev.sequence > prevReceiptSeq && ev.sequence <= sequence;
                }).length;
              })()
              : 0;
            const rawImmediate = [
              ...(invalidSignal && onEvents.includes("invalid") ? ["invalid"] : []),
              ...(isDuplicate && onEvents.includes("duplicate") ? ["duplicate"] : []),
              ...(contradicted && onEvents.includes("contradiction") ? ["contradiction"] : []),
              ...(unitToolFailures > 0 && onEvents.includes("tool_error") ? ["tool_error"] : []),
              ...(improvement === true && onEvents.includes("improved") ? ["improved"] : []),
              ...(milestoneDue ? ["milestone"] : []),
            ];
            const rawNoProgress = improvement === false && !invalidSignal && !isDuplicate
              && noProgressStreak >= minNoProgressStreak && onEvents.includes("no_progress") && cooled;
            const rawProgressSlowing = onEvents.includes("progress_slowing") && evaluation.improved === true
              && smallPositiveGainStreak >= 2 && !slowingSignalSent && noProgressStreak === 0 && cooled;
            const failureSignals = new Set(["invalid", "contradiction", "tool_error"]);
            if (throttledByBackoff) {
              const wouldHaveFired = rawNoProgress || rawProgressSlowing
                || rawImmediate.some(sig => sig === "invalid" || sig === "duplicate")
                || (unstretchedMilestoneDue && !milestoneDue)
                || (reviewMode !== "unified" && urgentDemands.length > 0);
              if (wouldHaveFired) {
                adaptThrottled = true;
                throttleReason = consecutiveIncompleteReviews >= 2 ? "incomplete_review_backoff" : "no_official_gain_backoff";
                effectiveCooldownValue = effectiveCooldown;
              }
              defaultEvolutionEvents = rawImmediate.filter(sig => sig !== "invalid" && sig !== "duplicate");
            } else if (inWarmup) {
              defaultEvolutionEvents = rawImmediate.filter(sig => failureSignals.has(sig));
            } else {
              defaultEvolutionEvents = [...rawImmediate, ...(rawNoProgress ? ["no_progress"] : []),
                ...(rawProgressSlowing ? ["progress_slowing"] : []), ...(demandDue ? ["task_demand"] : [])];
              if (rawProgressSlowing) slowingSignalSent = true;
            }
          } else {
            defaultEvolutionEvents = [];
          }
          if (orchestration && isWorkflowSource(orchestration.body)) {
            if (!autoBindEnabled) {
              afterSettleState = "missing";
              recordProcess({ type: "auto_binding_skipped", hook: "workflow_after_settle", component: orchestration.name });
            } else try {
              let wfEvolve = false;
              afterSettleEvolveRequest = undefined;
              const wfRes = await system.runWorkflow("afterSettle", {
                timeoutMs: WORKFLOW_ENTRY_TIMEOUT_MS,
                signals: settledSignals ?? signalsForWorkflow(),
                incubations: incubationsForWorkflow(),
                policyState: policyStateForWorkflow(),
                outcome: {
                  unitId: system.continuity.snapshot().unitId,
                  valid: !failed && !contradicted,
                  score: typeof receipt.score === "number" ? receipt.score : null,
                  summary: String(receipt.status ?? ""),
                  // The default afterSettle branches on both of these; leaving them unset made those
                  // branches unreachable on the live path. Three-valued like the streak above: absent
                  // means the receipt was not comparable, which is not the same as no improvement.
                  ...(improvement !== undefined ? { improved: improvement, noProgress: improvement === false } : {}),
                },
                handlers: {
                  remember: rememberPolicyState,
                  runTool: async ({ name, args }) => {
                    const tool = components.current("tool", name);
                    if (!eligible(tool) || !tool) return { ok: false, error: `tool unavailable: ${name}` };
                    const checked = !kernelEnabled()
                      ? await pythonSubprocessInvoke(tool.name, tool.body, args)
                      : (await python.run({ invoke: { name: tool.name, source: tool.body, args } },
                        async () => ({ error: "host access disabled during workflow check" }))).result;
                    return checked.error ? { ok: false, error: checked.error } : { ok: true, value: checked.value };
                  },
                  runAgent: async (opts, signal) => {
                    if (!prime[3]) return { ok: false, error: "consult requires P4" };
                    try {
                      const ans = await consult(opts.name, opts.question, signal, consultContext, {
                        memories: opts.memories, skills: opts.skills, tools: opts.tools,
                      }, opts.readonlyVerify, opts.isolatedWorkdir, opts.seedFiles, "workflow_afterSettle");
                      return { ok: true, value: ans !== null && typeof ans === "object" ? ans : { answer: ans } };
                    } catch (err) {
                      return { ok: false, error: String(err) };
                    }
                  },
                  evolve: async (evolveOpts?: { trigger?: unknown; focus?: unknown; inquiry?: unknown }) => {
                    wfEvolve = true;
                    const trigger = typeof evolveOpts?.trigger === "string" && evolveOpts.trigger.trim() ? evolveOpts.trigger.trim() : undefined;
                    const focus = Array.isArray(evolveOpts?.focus)
                      ? evolveOpts.focus.map(item => String(item).trim()).filter(Boolean)
                      : undefined;
                    const inquiry = evolveOpts?.inquiry;
                    if (trigger || focus?.length || inquiry !== undefined) {
                      afterSettleEvolveRequest = {
                        ...(trigger ? { trigger } : {}),
                        ...(focus?.length ? { focus } : {}),
                        ...(inquiry !== undefined ? { inquiry } : {}),
                      };
                    }
                    recordProcess({
                      type: "workflow_evolve_request",
                      component: orchestration!.name,
                      version: orchestration!.version,
                      hash: orchestration!.hash,
                      entrypoint: "afterSettle",
                      input_sequence: lastTaskSequence,
                      ...(trigger ? { trigger } : {}),
                      ...(focus?.length ? { focus } : {}),
                      ...(inquiry !== undefined ? { inquiry } : {}),
                      consumed: true,
                    });
                    return { ok: true, value: { scheduled: true } };
                  },
                },
              });
              if (wfRes.source) orchestration = wfRes.source;
              if (wfRes.skipped) {
                // The component has no afterSettle entrypoint: the default event/cooldown path
                // still owns the review decision (01-minimum-loop A1/A2).
                afterSettleState = "missing";
              } else {
                afterSettleState = "executed";
                scheduledRounds = wfEvolve ? 1 : 0;
              }
            } catch (error) {
              afterSettleState = "error";
              recordProcess({ type: "orchestration_error", entrypoint: "afterSettle", component: orchestration.name, error: String(error) });
            }
          } else if (orchestration && isExecutablePolicy(orchestration.body)) {
            try {
              const { refs, view } = buildExecutablePolicyView(failed, Boolean(receipt.run_complete));
              const evaluated = await system.evaluatePolicy({ kind: "unit_closed", id: sequence,
                signals: [...(failed ? ["invalid" as const] : []), ...(contradicted ? ["contradiction" as const] : [])] },
                { source: orchestration, view, bounds: { nativeAllowed: [], nativeRequired: [], componentsAllowed: refs.filter(ref => ref.kind === "tool").map(ref => ref.name),
                  maxActionsPerPass: 0, maxActionsPerCall: 0, remainingPassActions: 0 } });
              activePolicy = evaluated.effective;
              activeRawPolicy = evaluated.policy;
              policyDue = Boolean(evaluated.due);
              scheduledRounds = evaluated.reviewRounds;
              recomputeControls({ execPolicy: activePolicy, execSource: orchestration });
              const mode = activePolicy.controls?.phase ?? activePolicy.controls?.mode;
              options.validateControls?.(activePolicy.controls ?? {});
              const evolution = activePolicy.evolution;
              if (evolution) {
                policy.adapt_every = evolution.everyNUnits ?? policy.adapt_every;
                policy.adapt_rounds = evolution.maxRounds ?? scheduledRounds ?? policy.adapt_rounds;
                policy.adapt_on_failure = evolution.onEvents?.includes("invalid") ?? policy.adapt_on_failure;
              }
              if (mode === "EXPLORE" || mode === "VERIFY" || mode === "EXPLOIT" || mode === "REFRAME") {
                if (loop?.phases.includes(mode)) loop = { ...loop, phase: mode };
                recordProcess({ type: "domain_mode", mode, component: orchestration.name });
              }
            } catch (error) {
              activePolicy = undefined;
              activeRawPolicy = undefined;
              policyDue = false;
              recomputeControls();
              recordProcess({ type: "orchestration_error", component: orchestration.name, error: String(error) });
            }
          } else if (orchestration) {
            // Declarative orchestration body: reviewPolicy() parsed adapt_* fields above; merge all
            // active declarative orchestrations field-by-field so sibling controls are preserved.
            activePolicy = undefined;
            activeRawPolicy = undefined;
            const declared = !isWorkflowSource(orchestration.body) ? declarativeControls(orchestration.body) : undefined;
            const mergedControls = recomputeControls();
            if (declared) recordProcess({ type: "control_set", sequence, component: orchestration.name, controls: mergedControls });
          } else {
            activePolicy = undefined;
            activeRawPolicy = undefined;
            recomputeControls();
          }
          // A periodic host default must not inherit the legacy every-boundary/failure policy.
          // Scheduling ownership follows an explicit schedule claim, not the body format: a
          // controls-only declarative body says nothing about cadence, so the host floor still
          // applies. Executable policies, executed workflows and bodies declaring adapt_every keep
          // ownership.
          const isExecPolicy = Boolean(orchestration && isExecutablePolicy(orchestration.body));
          const execEvo = isExecPolicy ? activePolicy?.evolution : undefined;
          const execClaimsSchedule = Boolean(
            execEvo && (execEvo.mode !== undefined || execEvo.everyNUnits !== undefined || execEvo.onEvents !== undefined),
          );
          if (defaultEvo?.mode === "periodic" && !defaultEvo.lockPeriodic) {
            const periodicEveryN = Math.max(1, Number(defaultEvo.everyNUnits ?? 4) || 4);
            const periodicOnFailure = defaultEvo.onEvents?.includes("invalid") ?? false;
            if (!orchestration || isWorkflowSource(orchestration.body)
                || (!isExecPolicy && !hasExplicitDeclarativeAdaptEvery(orchestration.body))) {
              policy.adapt_every = periodicEveryN;
              if (!orchestration || !declaresReviewKey(orchestration.body, "adapt_on_failure")) {
                policy.adapt_on_failure = periodicOnFailure;
              }
            } else if (isExecPolicy) {
              if (execEvo?.mode === undefined && execEvo?.everyNUnits === undefined) {
                policy.adapt_every = periodicEveryN;
              }
              if (execEvo?.mode === undefined && execEvo?.onEvents === undefined) {
                policy.adapt_on_failure = periodicOnFailure;
              }
            }
          }
          const maxReviews = Math.max(0, Number(defaultEvo?.maxReviews ?? 0) || 0);
          if (!receipt.run_complete && options.evolutionEnabled) {
            if (defaultEvo?.lockPeriodic) {
              const periodicEveryN = Math.max(1, Number(defaultEvo.everyNUnits ?? 4) || 4);
              const intervalHit = reviewBoundary > 0 && reviewBoundary % periodicEveryN === 0;
              if (!intervalHit) {
                due = false;
                scheduleReason = "skipped_periodic_interval";
              } else if (maxReviews > 0 && adaptReviewsTriggered >= maxReviews) {
                due = false;
                scheduleReason = "skipped_max_reviews";
              } else {
                due = true;
                scheduleReason = "periodic_due";
              }
              if (due && (!policy.adapt_rounds || policy.adapt_rounds < 1) && defaultEvo.maxRounds !== undefined) {
                policy.adapt_rounds = defaultEvo.maxRounds;
              }
            } else {
              const defaultDue = () => defaultEvo?.mode === "on_events"
                ? defaultEvolutionEvents.length > 0
                : (policy.adapt_every > 0 && reviewBoundary % policy.adapt_every === 0) || (policy.adapt_on_failure && failed);
              if (orchestration && isWorkflowSource(orchestration.body)) {
                // A2: an executed hook owns the schedule; a missing or throwing one falls back to the
                // default event/cooldown decision instead of silently cancelling the review.
                due = afterSettleState === "executed" ? (scheduledRounds ?? 0) > 0 : defaultDue();
                if (due && (!policy.adapt_rounds || policy.adapt_rounds < 1)) policy.adapt_rounds = defaultEvo?.maxRounds ?? 6;
              } else if (isExecPolicy) {
                if (policyDue || (scheduledRounds ?? 0) > 0) due = true;
                else if (!execClaimsSchedule && defaultEvo?.mode === "periodic") {
                  due = (policy.adapt_every > 0 && reviewBoundary % policy.adapt_every === 0) || (policy.adapt_on_failure && failed);
                } else if (execEvo?.everyNUnits === 0 && !execEvo?.onEvents?.length && defaultEvo?.mode === "on_events") {
                  due = defaultEvolutionEvents.length > 0;
                }
              } else if (orchestration) {
                if (hasExplicitDeclarativeAdaptEvery(orchestration.body)) {
                  due = (policy.adapt_every > 0 && reviewBoundary % policy.adapt_every === 0) || (policy.adapt_on_failure && failed);
                } else if (defaultEvo?.mode === "on_events") {
                  due = defaultEvolutionEvents.length > 0;
                } else {
                  due = (policy.adapt_every > 0 && reviewBoundary % policy.adapt_every === 0) || (policy.adapt_on_failure && failed);
                }
              } else if (defaultEvo?.mode === "on_events") {
                due = defaultEvolutionEvents.length > 0;
              } else {
                due = (policy.adapt_every > 0 && reviewBoundary % policy.adapt_every === 0) || (policy.adapt_on_failure && failed);
              }
              if (due && maxReviews > 0 && adaptReviewsTriggered >= maxReviews) {
                due = false;
                scheduleReason = "skipped_max_reviews";
              } else {
                scheduleReason = due ? "event_due" : "not_due";
              }
            }
          } else if (!options.evolutionEnabled) {
            scheduleReason = "evolution_disabled";
          } else if (receipt.run_complete) {
            scheduleReason = "run_complete";
          }
          const pendingSolveEvolve = solveStepEvolveRequest;
          const pendingTaskEvolve = taskEvolutionRequest;
          let activeAgentRequest: { source: "task_tool" | "workflow_solve_step" | "workflow_after_settle"; reason?: string; trigger?: string; focus?: string[]; inquiry?: unknown } | undefined;
          if (!receipt.run_complete && options.evolutionEnabled && !defaultEvo?.lockPeriodic) {
            if (pendingTaskEvolve) {
              if (maxReviews > 0 && adaptReviewsTriggered >= maxReviews) {
                due = false;
                scheduleReason = "skipped_max_reviews";
              } else {
                due = true;
                scheduleReason = "agent_requested";
                activeAgentRequest = {
                  source: "task_tool",
                  reason: pendingTaskEvolve.reason,
                  ...(pendingTaskEvolve.focus?.length ? { focus: pendingTaskEvolve.focus } : {}),
                };
              }
            } else if (afterSettleState !== "executed" && pendingSolveEvolve) {
              if (maxReviews > 0 && adaptReviewsTriggered >= maxReviews) {
                due = false;
                scheduleReason = "skipped_max_reviews";
              } else {
                due = true;
                scheduleReason = "workflow_evolve_request";
                activeAgentRequest = {
                  source: "workflow_solve_step",
                  ...(pendingSolveEvolve.trigger ? { trigger: pendingSolveEvolve.trigger } : {}),
                  ...(pendingSolveEvolve.focus?.length ? { focus: pendingSolveEvolve.focus } : {}),
                };
              }
            } else if (afterSettleState === "executed" && due && afterSettleEvolveRequest) {
              activeAgentRequest = {
                source: "workflow_after_settle",
                ...(afterSettleEvolveRequest.trigger ? { trigger: afterSettleEvolveRequest.trigger } : {}),
                ...(afterSettleEvolveRequest.focus?.length ? { focus: afterSettleEvolveRequest.focus } : {}),
                ...(afterSettleEvolveRequest.inquiry !== undefined ? { inquiry: afterSettleEvolveRequest.inquiry } : {}),
              };
            }
          }
          if (due && policy.adapt_rounds <= 0 && defaultEvo?.maxRounds !== undefined) {
            policy.adapt_rounds = defaultEvo.maxRounds;
          }
          if (due && !defaultEvo?.lockPeriodic && evolutionEconomics.lambda > 0) {
            const gateSignals = defaultEvolutionEvents.length ? [...defaultEvolutionEvents] : ["periodic"];
            const hasBlocking = gateSignals.some(s => s === "invalid" || s === "tool_error");
            const gate = evolutionEconomics.evaluatePaybackGate({
              unitIndex: reviewBoundary,
              signals: gateSignals,
              hasBlockingFailure: hasBlocking,
            });
            recordProcess({
              type: "payback_gate",
              boundary: reviewBoundary,
              ...gate,
            });
            if (!gate.allow) {
              due = false;
              scheduleReason = gate.reason;
            } else if (gate.tier === "light") {
              policy.adapt_rounds = policy.adapt_rounds > 0 ? Math.min(policy.adapt_rounds, 2) : 2;
            }
          }
          emitWorkflowOutcome(
            due,
            !due && afterSettleState === "executed" && (!scheduleReason || scheduleReason === "not_due")
              ? "after_settle_override"
              : (scheduleReason ?? "not_due"),
          );
          solveStepEvolveRequest = undefined;
          taskEvolutionRequest = undefined;
          const milestoneEveryN = Math.max(0, Number(defaultEvo?.milestoneEveryN ?? 0) || 0);
          const strategyEveryN = Math.max(0, Number(defaultEvo?.strategyEveryN ?? 0) || 0);
          if (due) {
            adaptReviewsTriggered++;
            triggerSignals = defaultEvo?.lockPeriodic
              ? ["periodic"]
              : defaultEvolutionEvents.length
                ? [...defaultEvolutionEvents]
                : activeAgentRequest ? [activeAgentRequest.source === "task_tool" ? "agent_requested" : "workflow_evolve_request"]
                : orchestration ? ["orchestration_scheduled"]
                : (policy.adapt_on_failure && failed ? ["invalid"] : ["periodic"]);
            if (activeAgentRequest) {
              const reqSignal = activeAgentRequest.source === "task_tool" ? "agent_requested" : "workflow_evolve_request";
              if (!triggerSignals.includes(reqSignal)) triggerSignals.push(reqSignal);
            }
            const hasNonPeriodicSignal = triggerSignals.some(sig => !["milestone", "periodic", "strategy_l4_l5_overdue"].includes(sig));
            if ((options.reviewMode ?? "unified") === "unified") {
              triggerMode = hasNonPeriodicSignal ? "demand_driven" : "periodic_floor";
              reflectTrack = "unified";
              extraStrategyPass = false;
            } else {
              triggerMode = (hasNonPeriodicSignal || stateDemands.length > 0) ? "demand_driven" : "periodic_floor";
              const hasEngineeringDemand = triggerSignals.includes("task_demand") && urgentDemands.some(d => d.scope === "engineering");
              const hasStrategyDemand = triggerSignals.includes("task_demand") && urgentDemands.some(d => d.scope === "strategy");
              const hasStrategySignal = triggerSignals.some(sig => sig === "no_progress" || sig === "duplicate" || sig === "progress_slowing") || hasStrategyDemand;
              const hasRoutineOrEngSignal = triggerSignals.some(sig =>
                sig === "milestone" || sig === "invalid" || sig === "periodic" || sig === "orchestration_scheduled" || sig === "task_demand");
              const strategyOverdue = l4L5Enabled() && strategyEveryN > 0 && unitsSinceStrategyReview >= strategyEveryN
                && !hasStrategySignal && hasRoutineOrEngSignal;
              if (hasStrategySignal && hasEngineeringDemand && l4L5Enabled()) {
                reflectTrack = "dual_l1_l3_and_l4_l5";
                extraStrategyPass = true;
              } else if (strategyOverdue) {
                reflectTrack = "dual_l1_l3_and_l4_l5";
                extraStrategyPass = true;
                if (!triggerSignals.includes("strategy_l4_l5_overdue")) triggerSignals.push("strategy_l4_l5_overdue");
              } else if (hasStrategySignal && l4L5Enabled()) {
                reflectTrack = "strategy_l4_l5";
              } else {
                reflectTrack = "engineering_l1_l3";
              }
            }
          }
          cadenceSnapshot = {
            review_boundary: reviewBoundary,
            units_since_strategy_review: unitsSinceStrategyReview,
            units_since_l4_l5_action: unitsSinceL4L5Action,
            milestone_every_n: milestoneEveryN,
            strategy_every_n: strategyEveryN,
            no_progress_streak: noProgressStreak,
            reviews_since_last_improvement: reviewsSinceLastImprovement,
            consecutive_incomplete_reviews: consecutiveIncompleteReviews,
          };
          if (due && (reflectTrack === "unified" || reflectTrack === "strategy_l4_l5" || extraStrategyPass)) {
            unitsSinceStrategyReview = 0;
          }
          if (due) {
            pendingAgentRequest = activeAgentRequest;
          }
        }
        emitWorkflowOutcome(due, scheduleReason ?? "not_due");
        solveStepEvolveRequest = undefined;
        taskEvolutionRequest = undefined;
        const decision = { sequence, cycle, boundary: reviewBoundary, component: orchestration?.name ?? null, version: orchestration?.version ?? null,
          lambda: evolutionEconomics.lambda, default_evolution: defaultEvo,
          policy, adapt_due: due, settlement: settled ? settledStatus : `skipped:${settledStatus}`,
          ...(scheduleReason ? { schedule_reason: scheduleReason } : {}),
          ...(pendingAgentRequest ? { agent_request: pendingAgentRequest } : {}),
          adapt_reviews_triggered: adaptReviewsTriggered,
          ...(due ? { trigger_signals: triggerSignals, trigger_mode: triggerMode, reflect_track: reflectTrack, extra_strategy_pass: extraStrategyPass } : {}),
          task_demands_count: stateDemands.length,
          units_since_strategy_review: unitsSinceStrategyReview,
          reviews_since_last_improvement: reviewsSinceLastImprovement,
          consecutive_incomplete_reviews: consecutiveIncompleteReviews,
          ...(adaptThrottled ? { adapt_throttled: true, throttle_reason: throttleReason, effective_cooldown: effectiveCooldownValue } : {}),
        };
        writeFileSync(resolve(root, "orchestration-decisions.jsonl"), JSON.stringify(decision) + "\n", { flag: "a" });
        // A3: for a Workflow the Kernel already records the real entrypoint invocation; counting one
        // more Host-side success here would double-credit a preparation that may not have run. The
        // Host records only the scheduling decision.
        if (orchestration && isWorkflowSource(orchestration.body)) {
          recordProcess({ type: "workflow_schedule", component: orchestration.name, version: orchestration.version,
            hash: orchestration.hash, boundary: reviewBoundary, after_settle: afterSettleState ?? "absent", due });
        } else if (orchestration) {
          components.recordInvocation("orchestration", orchestration.name, cycle, cycle, { ok: true, action_producing: unitControlChanged, witness: JSON.stringify(decision) });
        }
        unitControlChanged = false;
        pendingEvolution = undefined;
        if (due) {
          lastAdaptReviewBoundary = reviewBoundary;
          pendingEvolution = { sequence, task: lastTask, receipt: event.receipt ?? event,
            policy,
            triggerSignals,
            triggerMode,
            reflectTrack,
            trackLabel: reflectTrack,
            extraStrategyPass,
            ...(pendingAgentRequest ? { agentRequest: pendingAgentRequest } : {}),
            cadenceSnapshot,
            recent: publicEvents.slice(-8).filter(item => item.sequence !== lastTaskSequence && item.sequence !== sequence), loop,
            components: components.list().map(item => ({ kind: item.kind, name: item.name, version: item.version, summary: item.summary, scope: item.scope, status: item.status })) };
        }
      }
      if (sync.fresh) kernelGeneration++;
      syncedSequence = sequence;
      writeFileSync(resolve(root, `sync-${sequence}.json`), JSON.stringify({
        sequence, ok: true, adapt_due: Boolean(pendingEvolution),
        ...(pendingEvolution ? {
          adapt_mode: (!pendingEvolution.extraStrategyPass && typeof pi.setActiveTools === "function" && typeof pi.getActiveTools === "function") ? "native_turn" : "command",
          adapt_timeout_seconds: pendingEvolution.policy.adapt_timeout_seconds,
          trigger_signals: pendingEvolution.triggerSignals,
          trigger_mode: pendingEvolution.triggerMode,
          reflect_track: pendingEvolution.reflectTrack,
          extra_strategy_pass: pendingEvolution.extraStrategyPass,
        } : {}),
        controls: { ...system.control.getControls(), ...(activeDeclaredControls ?? {}), ...(activePolicy?.controls ?? {}) },
        no_progress_streak: noProgressStreak,
        reviews_since_last_improvement: reviewsSinceLastImprovement,
        consecutive_incomplete_reviews: consecutiveIncompleteReviews,
        units_since_strategy_review: unitsSinceStrategyReview,
        units_since_l4_l5_action: unitsSinceL4L5Action,
        fresh: Boolean(sync.fresh),
      }));
      } catch (error) {
        writeFileSync(resolve(root, `sync-${sequence}.json`), JSON.stringify({ sequence, ok: false, error: String(error) }));
      }
    },
  });

  pi.on("session_shutdown", () => {
    // B (exit): a version whose units had no later review opportunity is recorded as unverified
    // rather than silently credited. Completed experiments already left the pin.
    for (const plan of workflowPlans.values()) {
      recordProcess({
        type: "workflow_use_archived",
        component: plan.component,
        version: plan.version,
        hash: plan.hash,
        input_sequence: plan.inputSequence,
        workflow_call: plan.workflowCall,
        experiment_id: plan.pinId,
        verified: false,
        reason: plan.reviewState === "completed" ? "review_completed"
          : plan.reviewState === "delivered" ? "review_incomplete" : "no_followup_opportunity",
      });
      activeWorkflowPlan = undefined;
    }
    workflowPlans.clear();
    jobManager?.cancelAllRunning("session_shutdown");
    evolutionController?.abort();
    python.close();
  });
  pi.registerCommand?.("_cognitive_adapt", {
    description: "Review a completed public episode before the next task input.",
    handler: async (_args: string, ctx: any) => {
      try {
        const outcome = await runPendingEvolution(ctx);
        writeFileSync(resolve(root, "adapt-ack.json"), JSON.stringify(outcome));
      } catch (error) {
        writeFileSync(resolve(root, "adapt-ack.json"), JSON.stringify({ ok: false, error: String(error) }));
      }
    },
  });
  pi.registerCommand?.("_cognitive_adapt_begin", {
    description: "Enter a native Pi agent turn for ADAPT review using default Pi tools and budgets.",
    handler: async () => {
      try {
        const boundary = pendingEvolution;
        pendingEvolution = undefined;
        if (!boundary) {
          writeFileSync(resolve(root, "adapt-begin.json"), JSON.stringify({ ok: false, error: "no pending evolution boundary" }));
          return;
        }
        const singleTrack: "engineering_l1_l3" | "strategy_l4_l5" | "unified" = boundary.reflectTrack === "unified"
          ? "unified"
          : boundary.reflectTrack === "strategy_l4_l5" ? "strategy_l4_l5" : "engineering_l1_l3";
        const passDossier = buildBoundaryDossier(boundary, singleTrack, boundary.triggerSignals, 1);
        const passPrompt = options.reviewPrompts?.[singleTrack] ?? ADAPT_PROMPT;
        const beforeSnapshot = new Map(components.list().map(item => [`${item.kind}/${item.name}`, { version: item.version, hash: item.hash, retired: Boolean(item.retired) }]));
        const protectedSnapshots = snapshotProtectedTargets();
        toolCallsThisUnit = 0;
        nestedCallsThisUnit = 0;
        graceWriteCalls = 0;
        graceVerifyCalls = 0;
        jobWaitCallsThisUnit = 0;
        foldedToolCallIds.clear();
        const toolsBeforeAdapt = typeof pi.getActiveTools === "function" ? [...(pi.getActiveTools() ?? [])] : [];
        if (typeof pi.setActiveTools === "function" && toolsBeforeAdapt.length > 0) {
          const adaptSet = new Set(toolsBeforeAdapt.filter(name => ADAPT_ALLOWED_TOOLS.has(name)));
          adaptSet.delete("respond_proposal");
          adaptSet.add("read_process_evidence");
          adaptSet.add("finish_evolution");
          if (kernelEnabled()) adaptSet.add("python_inspect");
          if (workspacePolicy && !kernelEnabled()) adaptSet.add("python_probe");
          adaptSet.add("update_task_state");
          pi.setActiveTools([...adaptSet]);
        }
        activeAdaptTurn = {
          boundary,
          track: singleTrack,
          systemPrompt: passPrompt,
          userPrompt: passDossier,
          beforeSnapshot,
          protectedSnapshots,
          toolsBeforeAdapt,
          startedAt: Date.now(),
          mutations: [],
        };
        writeFileSync(resolve(root, "adapt-begin.json"), JSON.stringify({
          ok: true,
          sequence: boundary.sequence,
          reflect_track: singleTrack,
          trigger_signals: boundary.triggerSignals,
          prompt_message: passDossier,
        }));
        try {
          const parsedDossier = (() => { try { return JSON.parse(passDossier) as Record<string, any>; } catch { return null; } })();
          writeFileSync(resolve(root, "adapt-requests.jsonl"), JSON.stringify({
            boundary_sequence: boundary.sequence,
            pass: 1,
            reflect_track: singleTrack,
            round: 1,
            mode: "native_turn",
            capture_scope: "native_turn adapt-begin dossier audit; reasoning omitted",
            dossier_chars: passDossier.length,
            sections_present: parsedDossier ? Object.keys(parsedDossier) : [],
            omitted_sections: Array.isArray(parsedDossier?.omitted_sections) ? parsedDossier.omitted_sections : [],
            l4_and_continuity_present: Boolean(parsedDossier?.l4_and_continuity),
            evolution_policy: parsedDossier?.evolution_policy ?? null,
            request: { messages: [{ role: "user", content: [{ type: "text", text: passDossier }] }] },
          }) + "\n", { flag: "a", mode: 0o600 });
        } catch { /* best effort audit */ }
      } catch (error) {
        activeAdaptTurn = undefined;
        writeFileSync(resolve(root, "adapt-begin.json"), JSON.stringify({ ok: false, error: String(error) }));
      }
    },
  });
  pi.registerCommand?.("_cognitive_adapt_end", {
    description: "Finalize a native Pi ADAPT review turn and restore Task tools.",
    handler: async (rawArgs: string) => {
      try {
        const turn = activeAdaptTurn;
        if (!turn) {
          writeFileSync(resolve(root, "adapt-ack.json"), JSON.stringify({ ok: true, decision: "no_change", controls: currentControls() }));
          return;
        }
        let meta: { error?: string; timed_out?: boolean; assistant_text?: string } = {};
        if (rawArgs && rawArgs.trim()) {
          try { meta = JSON.parse(rawArgs) as typeof meta; } catch { /* ignore malformed meta */ }
        }
        const tampered = verifyAndRevertProtectedTargets(turn.protectedSnapshots);
        if (tampered) {
          recordProcess({ type: "adapt_target_tampered", actor: "adapt", sequence: turn.boundary.sequence, target_tampered: true });
        }
        const changedComponents = diffChangedComponents(turn.beforeSnapshot);
        const hasMutations = turn.mutations.length > 0 || changedComponents.length > 0;
        let decision: string;
        let terminationReason: string;
        let note: string;
        let nextExperiment: PinnedExperimentInput | undefined;
        if (turn.finished) {
          terminationReason = "explicit_finish";
          decision = hasMutations ? "evolved" : "no_change";
          note = turn.finished.note;
          nextExperiment = turn.finished.next_experiment;
        } else {
          decision = "incomplete";
          terminationReason = meta.timed_out ? "timeout"
            : meta.error ? "error"
            : turn.toolCallsHitLimit ? "round_budget"
            : "text_exit";
          note = String(meta.assistant_text ?? meta.error ?? "");
        }
        const reviewSummary: Record<string, unknown> = {
          sequence: turn.boundary.sequence,
          decision,
          mutations: [...turn.mutations],
          committed_mutations: [...turn.mutations],
          note,
          termination_reason: terminationReason,
          reflect_track: turn.track,
          trigger_signals: turn.boundary.triggerSignals,
          changed_components: changedComponents,
          incomplete_with_mutations: decision === "incomplete" && changedComponents.length > 0,
          mode: "native_turn",
          ...(nextExperiment ? { next_experiment: nextExperiment } : {}),
          ...(meta.error ? { error_detail: String(meta.error).slice(0, 500) } : {}),
        };
        applyPinnedExperiment(turn.boundary.sequence, nextExperiment, turn.track);
        writeFileSync(resolve(root, "evolution-latest.json"), JSON.stringify(reviewSummary));
        writeFileSync(reviewsPath, JSON.stringify({
          sequence: turn.boundary.sequence,
          pass: 1,
          total_passes: 1,
          elapsed_ms: Date.now() - turn.startedAt,
          trigger_mode: turn.boundary.triggerMode,
          reflect_track: turn.track,
          trigger_signals: turn.boundary.triggerSignals,
          decision,
          termination_reason: terminationReason,
          mutations: [...turn.mutations],
          changed_components: changedComponents,
          incomplete_with_mutations: decision === "incomplete" && changedComponents.length > 0,
          mode: "native_turn",
          ...(meta.error ? { error_detail: String(meta.error).slice(0, 500) } : {}),
        }) + "\n", { flag: "a" });
        reviewsSinceLastImprovement++;
        consecutiveIncompleteReviews = decision === "incomplete" ? consecutiveIncompleteReviews + 1 : 0;
        if (decision === "incomplete") {
          writeReviewContinuation({
            sequence: turn.boundary.sequence,
            reflect_track: turn.track,
            termination_reason: terminationReason,
            decision: "incomplete",
            committed_mutations: [...turn.mutations],
            changed_components: changedComponents.slice(0, 6),
          });
        } else {
          clearReviewContinuation();
        }
        onAdaptReviewFinished({
          sequence: turn.boundary.sequence,
          boundary: Number(turn.boundary.cadenceSnapshot?.review_boundary ?? reviewBoundary),
          decision,
          changedComponents,
        });
        await refreshActivePolicyAfterAdapt();
        if (typeof pi.setActiveTools === "function" && turn.toolsBeforeAdapt.length > 0) {
          const restored = new Set(turn.toolsBeforeAdapt.filter(name => !ADAPT_ONLY_TOOLS.has(name)));
          for (const ch of changedComponents) {
            if (ch.kind === "tool" && !ch.retired && !ch.role) restored.add(ch.name);
          }
          pi.setActiveTools([...restored]);
        }
        activeAdaptTurn = undefined;
        writeFileSync(resolve(root, "adapt-ack.json"), JSON.stringify({ ok: true, decision, controls: currentControls() }));
      } catch (error) {
        const turn = activeAdaptTurn;
        if (turn && typeof pi.setActiveTools === "function" && turn.toolsBeforeAdapt.length > 0) {
          pi.setActiveTools(turn.toolsBeforeAdapt.filter(name => !ADAPT_ONLY_TOOLS.has(name)));
        }
        activeAdaptTurn = undefined;
        writeFileSync(resolve(root, "adapt-ack.json"), JSON.stringify({ ok: false, error: String(error) }));
      }
    },
  });
  if (replayEnabled) pi.registerTool({
    name: "replay_history", label: "replay_history", description: replayDescription, parameters: replayParams,
    executionMode: "sequential", execute: async (_id, args) => executeReplay(activeAdaptTurn?.boundary.sequence ?? syncedSequence, args),
  });
  if (options.evolutionEnabled && typeof pi.setActiveTools === "function") {
    pi.on("session_start", () => {
      if (!activeAdaptTurn) stripAdaptOnlyTools();
    });
    pi.registerTool({
      name: "read_process_evidence",
      label: "read_process_evidence",
      executionMode: "sequential",
      description: readProcessEvidenceDesc,
      parameters: readProcessEvidenceParams,
      execute: async (_id: string, args: Record<string, any>) =>
        executeReadProcessEvidence(activeAdaptTurn?.boundary.sequence ?? syncedSequence, args),
    });
    if (kernelEnabled()) {
      pi.registerTool({
        name: "python_inspect",
        label: "python_inspect",
        executionMode: "sequential",
        description: "Analyze synchronized inputs and receipts in persistent Python via public_events. Define @tool to publish reusable computation when justified. Environment actions are disabled.",
        parameters: Type.Object({ code: Type.String() }),
        execute: async (_id: string, args: Record<string, any>) => executePythonInspect(args),
      });
    }
    pi.registerTool({
      name: "finish_evolution",
      label: "finish_evolution",
      executionMode: "sequential",
      description: "End the current ADAPT review and return to the task.",
      parameters: Type.Object({
        decision: Type.Union([Type.Literal("evolved"), Type.Literal("no_change"), Type.Literal("applied")]),
        note: Type.String(),
        mutations: Type.Optional(Type.Array(Type.String())),
        changed_components: Type.Optional(Type.Array(Type.String())),
        next_experiment: Type.Optional(Type.Object({
          hypothesis: Type.String(),
          test: Type.String(),
          expected: Type.String(),
          falsifier: Type.Optional(Type.String()),
          ttl: Type.Optional(Type.Number()),
          recommended_components: Type.Optional(Type.Array(Type.String())),
        })),
      }),
      execute: async (_id: string, args: Record<string, any>) => {
        if (!activeAdaptTurn) {
          return result("finish_evolution is only valid during an active ADAPT review", true);
        }
        const nextExperiment = parseNextExperiment(args?.next_experiment);
        const decision = (activeAdaptTurn.mutations.length > 0) ? "evolved" : "no_change";
        activeAdaptTurn.finished = {
          decision,
          note: String(args?.note ?? ""),
          ...(nextExperiment ? { next_experiment: nextExperiment } : {}),
        };
        // finish_evolution only records a proposal. It must never rewrite TASK's fields:
        // TASK decides with respond_proposal(accept|reject|defer).
        return {
          content: [{ type: "text", text: `review finished: ${decision}${nextExperiment ? " (proposed next_experiment for TASK decision; not active until TASK accepts)" : ""}` }],
          details: { arc_action_boundary: true, finish_evolution: true },
          evidence: { arc_action_boundary: true },
          terminate: true,
        };
      },
    });
    if (workspacePolicy && !kernelEnabled()) {
      pi.registerTool({
        name: "python_probe",
        label: "python_probe",
        executionMode: "sequential",
        description: `Run a bounded Python verification/consolidation probe (<= 60s, target files read-only) in a real subprocess to verify candidate L1 tool logic, run cross-unit diagnostics/benchmarks, or persist reusable structured diagnostics into .harness_cache/ via harness_ctx.cache_put(ns, key, value, meta={"summary": ...}). 'import harness_ctx as ctx' then @ctx.tool (or @ctx.tool(scope=..., layer=..., role=...)) on a top-level def publishes it as a reusable versioned tool the same way the persistent kernel's @tool does; the result reports published/rejected with the rejection reason. ctx.revise(kind, name, body=..., success_predicate=..., ...) (defines or redefines), ctx.restore(kind, name, version) and ctx.retire(kind, name) are the reflect_component operations as calls: applied after the probe exits, in call order, through the same gates and trial registration; the result reports reflected/rejected. Do not modify target files or hardcode instance-specific lookup solutions.${workspacePolicy.runtimeEnvHint ? ` ${workspacePolicy.runtimeEnvHint}` : ""}`,
        parameters: Type.Object({ code: Type.String() }),
        execute: async (_id: string, args: Record<string, any>) => {
          // `sequence` is not bound in this scope, so the fallback threw a ReferenceError whenever
          // evolutionController was set without activeAdaptTurn — the non-native ADAPT path, on which
          // this tool is the only probe available (it registers only when the Python kernel is off).
          // TASK calls it outside any ADAPT turn, so both branches of the fallback are live.
          return runAdaptPythonProbe(activeAdaptTurn?.boundary.sequence ?? syncedSequence, args?.code);
        },
      });
    }
  }

  reflectTool = { name: "reflect_component", label: "reflect_component", executionMode: "sequential",
    description: "Define, revise, restore, or retire a versioned component (names: lowercase snake_case, folded automatically). "
      + "op may be upsert: the host picks define or redefine from whether the component exists. "
      + "tool: def <name>(args) returning JSON (or role='library' for a reusable multi-function/class Python module exported to .harness_tools/<name>.py); optional test_args runs a real pre-publish verification call (for role='library': {code} or {fn, args?, kwargs?}); preflight/invariant-> {'ok': bool}; checker-> {'done': bool}; sensor/digest runs on input ({task,sequence}, use args.get('receipt')) & receipt; others mount natively + .harness_tools/. "
      + "Optional pure=true marks a deterministic tool component whose results may be reused by execution identity; equivalence_key and reuse={input_version, seed, env_version, evaluator_version, scope} supply optional reuse-key metadata. "
      + "source_path: instead of body, pass a workspace-relative path to a file you already wrote and ran (define/redefine/upsert only); the host reads it as the body, so a script that worked can be promoted without re-typing it. "
      + "diagnostic_ref: the observation this change answers, as failure:<signature> or component:<kind>/<name>; resolved against the host's diagnostics and recorded with the proposal. Advisory: a missing or unresolved reference is recorded, never rejected. "
      + "memory: <=2000 chars; check:tool:<name> receives {task, receipt, sequence, body, summary, memory} and returns {\"status\":\"supported\"|\"counterexample\"|\"unknown\",\"witness\":\"...\"} (common synonyms accepted). "
      + "skill: when= supports invalid_streak, no_progress, contradictions, unit, hypotheses, supported_laws, phase==<NAME>, always, never. "
      + "subagent: <=4000 chars via consult. "
      + "orchestration: {'controls':{...}} or {'policy':{'controls':{...}}} (<=2400B) or // loop-policy-ts-v1 (<=12KB) or // workflow-ts-v1 (exporting optional solveStep(ctx), beforeSubmit(candidate, ctx), afterSettle(outcome, ctx)); the body may also be the object itself rather than a JSON string. Validated immediately, effective next iteration; retire resumes defaults. Invalid bodies return minimal templates. "
      + "Optional success_predicate: {metric: 'score'|'valid_rate'|'failures'|'interventions'|'metrics:<key>'|'breakdown:<key>', direction: 'increase'|'decrease'|'at_least'|'at_most', compare?: 'vs_baseline'|'vs_best'|'window_end', threshold?, target?, min_delta?, min_rel_delta?, window?, require_adoption?} — three orthogonal knobs: compare picks the anchor (what the observation is compared against: the baseline, the best-before score, or nothing for window_end); target is an absolute floor the observation must also reach, independent of the anchor; min_delta is how much better than the anchor is required. threshold is a legacy alias for target. All declared bars must hold; auto-retains if satisfied or auto-restores/retires if unsatisfied at window end.", parameters: Type.Object({ op: Type.Union([Type.Literal("define"), Type.Literal("redefine"), Type.Literal("upsert"), Type.Literal("restore"), Type.Literal("retire")]),
      kind: componentKinds, name: Type.String(), body: Type.Optional(Type.Union([Type.String(), Type.Record(Type.String(), Type.Any())])), summary: Type.Optional(Type.String()),
      source_path: Type.Optional(Type.String()),
      version: Type.Optional(Type.Number()),
      role: Type.Optional(Type.Union([
        Type.Literal("digest"), Type.Literal("checker"), Type.Literal("preflight"),
        Type.Literal("sensor"), Type.Literal("invariant"), Type.Literal("probe"),
        Type.Literal("library"), Type.Literal(""), Type.Null(),
      ])),
      readonly: Type.Optional(Type.Boolean()),
      pure: Type.Optional(Type.Boolean()),
      equivalence_key: Type.Optional(Type.String()),
      reuse: Type.Optional(Type.Record(Type.String(), Type.Any())),
      when: Type.Optional(Type.String()),
      test_args: Type.Optional(Type.Record(Type.String(), Type.Any())),
      success_predicate: Type.Optional(Type.Object({
        metric: Type.String(),
        direction: Type.Union([Type.Literal("increase"), Type.Literal("decrease"), Type.Literal("at_least"), Type.Literal("at_most")]),
        compare: Type.Optional(Type.Union([Type.Literal("vs_baseline"), Type.Literal("vs_best"), Type.Literal("window_end")])),
        threshold: Type.Optional(Type.Number()),
        target: Type.Optional(Type.Number()),
        min_delta: Type.Optional(Type.Number()),
        min_rel_delta: Type.Optional(Type.Number()),
        window: Type.Optional(Type.Number()),
        require_adoption: Type.Optional(Type.Boolean()),
      })),
      layer: Type.Optional(Type.Union([Type.Literal("L1"), Type.Literal("L2"), Type.Literal("L3"), Type.Literal("L4"), Type.Literal("L5")])),
      diagnostic_ref: Type.Optional(Type.String()),
      scope: Type.Optional(Type.Union([Type.Literal("local"), Type.Literal("run"), Type.Literal("level"), Type.Literal("game")])) }),
    execute: (_id: string, rawArgs: Record<string, any>) => reflectComponent(rawArgs),
  };
  // A proposal should name the observation it answers. Resolved against the host's own aggregates so
  // the reference is checkable without asking the agent to be believed, and recorded either way
  // without refusing: a new guard runs advisory until the record shows it never fires on a good
  // proposal. `would_block` is what the toothed version would have done, not a verdict on the change.
  const resolveDiagnosticRef = (raw: unknown) => {
    const ref = typeof raw === "string" ? raw.trim() : "";
    if (!ref) return { diagnostic_ref: null, resolution: "missing", would_block: true };
    const failure = /^failure:(.+)$/s.exec(ref);
    const component = /^component:([a-z_]+)\/([a-z0-9_]+)$/.exec(ref);
    if (!failure && !component) return { diagnostic_ref: ref, resolution: "unparsed", would_block: true };
    const diagnostics = system.diagnostics();
    if (failure) {
      // Signatures are clipped before the agent sees them, so a prefix of a live signature resolves.
      const needle = failure[1].trim();
      const hit = diagnostics.stagnation.repeatedFailureSignatures.find(item =>
        item.signature === needle || item.signature.startsWith(needle) || needle.startsWith(item.signature));
      return { diagnostic_ref: ref, resolution: hit ? "resolved" : "unresolved", would_block: !hit,
        ...(hit ? { observed: { signature: hit.signature, count: hit.count, last_sequence: hit.lastSeq } } : {}) };
    }
    const prefix = `${component![1]}/${component![2]}@`;
    const hit = diagnostics.capabilityFriction.failingTools.find(item => item.ref.startsWith(prefix));
    return { diagnostic_ref: ref, resolution: hit ? "resolved" : "unresolved", would_block: !hit,
      ...(hit ? { observed: { ref: hit.ref, errors: hit.errors, attempts: hit.attempts } } : {}) };
  };
  const reflectComponent = async (rawArgs: any) => {
    if (!allowComponentPublication) {
      return result("online evolution is disabled: component publication is blocked in this arm", true);
    }
    if (options.enforceEscalationGuard === true && evolutionPolicy?.mode === "escalate_higher" && isAdaptActive()) {
      const opCheck = String(rawArgs.op ?? "").toLowerCase();
      const kindCheck = String(rawArgs.kind ?? "");
      const resolvedLayer = String(rawArgs.layer ?? components.current(kindCheck as Kind, normalizeComponentName(rawArgs.name))?.layer ?? defaultLayerForCarrier(kindCheck as CarrierKind));
      const isLow = resolvedLayer === "L1" || resolvedLayer === "L2" || resolvedLayer === "L3";
      if (isLow && opCheck !== "retire" && opCheck !== "restore") {
        return result(
          `MWLE escalate_higher active: low layers (${resolvedLayer}) are saturated after consecutive non-improving revisions. Only retire/restore is allowed on L1-L3 this review; consider L4-L5 interventions or finish_evolution(decision="no_change").`,
          true,
        );
      }
    }
    // Postel (Slice 4): the host knows what is bookkeeping. `upsert` (and either of define/redefine
    // used on the wrong side of existence) routes to the real operation; a body given as an object
    // is serialized here instead of forcing the caller to escape JSON by hand; the name is folded
    // to the canonical spelling before any lookup so a lookup and a publish agree.
    const exists = (kind: string, name: string) => Boolean(components.current(kind as Kind, normalizeComponentName(name)));
    const args: any = { ...rawArgs };
    args.name = normalizeComponentName(rawArgs.name);
    if (args.op === "upsert") args.op = exists(args.kind, args.name) ? "redefine" : "define";
    else if (args.op === "define" && exists(args.kind, args.name)) args.op = "redefine";
    else if (args.op === "redefine" && !exists(args.kind, args.name)) args.op = "define";
    try {
      // Promote a file the task already wrote and ran instead of making the caller re-type it as an
      // escaped JSON string. It reuses the read tool's own guard, so this grants no access the agent
      // does not already have: it removes transcription cost, not a restriction.
      if (args.source_path !== undefined) {
        if (args.op !== "define" && args.op !== "redefine") throw new Error("source_path is only valid for define, redefine or upsert");
        if (args.body !== undefined) throw new Error("pass either body or source_path, not both");
        const target = guardRead(args.source_path);
        if (!existsSync(target) || !statSync(target).isFile()) throw new Error(`source_path is not a readable file: ${args.source_path}`);
        const source = readFileSync(target, "utf8");
        if (!source.trim()) throw new Error(`source_path is empty: ${args.source_path}`);
        if (source.length > SOURCE_PATH_MAX_CHARS)
          throw new Error(`source_path is ${source.length} characters; a component body must stay under ${SOURCE_PATH_MAX_CHARS}`);
        args.body = source;
        recordProcess({ type: "component_source_promoted", kind: args.kind, name: args.name,
          path: String(args.source_path), chars: source.length });
      }
      if (args.body !== undefined && typeof args.body !== "string") args.body = JSON.stringify(args.body);
      if (args.kind === "orchestration" && args.body !== undefined) args.body = canonicalDeclarativeBody(args.body);
      if (!args.name) throw new Error("component name is required");
      if (Object.hasOwn(args, "role") && (args.kind !== "tool" || ![null, "", ...TOOL_ROLES].includes(args.role)))
        throw new Error("invalid tool role" + MINIMAL_TOOL_TEMPLATE);
      if (args.op === "retire" && args.kind !== "orchestration" && !options.allowRetireAnyKind) throw new Error("retire is only available for orchestration");
      if (args.kind === "tool" && !prime[0]) throw new Error("Python tool publication requires P1");
      if (args.kind === "tool" && reserved.includes(args.name))
        throw new Error("reserved tool name");
      if (args.kind === "orchestration") {
        if (!prime[2]) throw new Error("orchestration requires P3");
        if (args.op === "retire" && !eligible(components.current("orchestration", args.name))) throw new Error("orchestration is not active");
        if (args.op !== "retire") {
          const body = args.op === "restore" ? components.read("orchestration", args.name, args.version!).body : args.body ?? "";
          if (isWorkflowSource(body)) {
            await import("./workflow_runtime.ts").then(m => m.compileWorkflow(body));
          } else if (isExecutablePolicy(body)) {
            await compilePolicy(body);
            const { refs } = buildExecutablePolicyView(false, false);
            const policyBounds = {
              nativeAllowed: [], nativeRequired: [],
              componentsAllowed: refs.filter(ref => ref.kind === "tool").map(ref => ref.name),
              maxActionsPerPass: 0, maxActionsPerCall: 0, remainingPassActions: 0,
            };
            const dryRun = await dryRunPolicyCandidate({
              candidate: { kind: "orchestration", name: args.name, body, scope: args.scope ?? "run" },
              log: system.log,
              eligible: refs,
              bounds: policyBounds,
              tempDir: root,
              validateEffective: effective => options.validateControls?.(effective.controls ?? {}),
            });
            if (!dryRun.ok) throw new Error(dryRun.reason ?? "invalid orchestration policy");
          } else {
            reviewPolicy(body);
            options.validateControls?.(declarativeControls(body) ?? {});
          }
          const rejectFormat = isWorkflowSource(body) ? WORKFLOW_FORMAT : isExecutablePolicy(body) ? POLICY_FORMAT : undefined;
          if (args.op !== "restore" && components.isCandidateRejected("orchestration", args.name, body, 1, undefined, rejectFormat))
            throw new Error("orchestration candidate previously rolled back");
        }
      }
      if (args.kind === "tool") {
        const body = args.op === "restore" ? components.read("tool", args.name, args.version!).body : args.body ?? "";
      }
      const nextLoop = args.kind === "orchestration" && prime[2] && args.op !== "restore" && !isExecutablePolicy(args.body ?? "") && !isWorkflowSource(args.body ?? "")
        ? compileLoopGraph(parseLoopSpec(args.body ?? ""), loop) : undefined;
      const previousOrchestration = args.kind === "orchestration" ? components.current("orchestration", args.name) : undefined;
      const previousTool = args.kind === "tool" ? components.current("tool", args.name) : undefined;
      const restoredTool = args.kind === "tool" && args.op === "restore"
        ? components.read("tool", args.name, args.version!) : undefined;
      const restored = args.op === "restore" ? components.read(args.kind as Kind, args.name, args.version!) : undefined;
      const rawOrchBody = restored?.body ?? args.body ?? "";
      let cleanSummary = String(restored?.summary ?? args.summary ?? "").replace(/\s+/g, " ").trim();
      if (args.kind === "skill" && !cleanSummary) {
        cleanSummary = rawOrchBody.split(/\r?\n/).map(line => line.trim()).find(Boolean)?.slice(0, 120) || args.name;
      }
      const toolPreviousHost = args.kind === "tool" ? (restoredTool ?? previousTool)?._host : undefined;
      const toolRole = args.kind === "tool"
        ? (Object.hasOwn(args, "role") ? args.role || undefined : roleOf(restoredTool ?? previousTool ?? {}))
        : undefined;
      const toolReadonly = args.kind === "tool"
        ? (Object.hasOwn(args, "readonly") ? (args.readonly === true ? true : undefined) : toolPreviousHost?.auto_scope?.readonly)
        : undefined;
      const toolPure = args.kind === "tool"
        ? (Object.hasOwn(args, "pure") ? (args.pure === true ? true : undefined) : toolPreviousHost?.auto_scope?.pure)
        : undefined;
      const toolEquivalenceKey = args.kind === "tool"
        ? (Object.hasOwn(args, "equivalence_key")
          ? (typeof args.equivalence_key === "string" && args.equivalence_key.trim() ? args.equivalence_key.trim() : undefined)
          : toolPreviousHost?.auto_scope?.equivalence_key)
        : undefined;
      const toolReuse = args.kind === "tool"
        ? (args.reuse && typeof args.reuse === "object" && !Array.isArray(args.reuse)
          ? args.reuse as Record<string, unknown>
          : toolPreviousHost?.auto_scope?.reuse)
        : undefined;
      const { role: _prevRole, readonly: _prevReadonly, pure: _prevPure, equivalence_key: _prevEquivalenceKey, reuse: _prevReuse, ...restToolAutoScope } = (toolPreviousHost?.auto_scope ?? {}) as Record<string, unknown>;
      const normalizedPredicate: SuccessPredicate | undefined = args.op !== "retire"
        ? normalizeSuccessPredicate(args.success_predicate)
        : undefined;
      const baseHost = args.kind === "tool"
        ? { ...toolPreviousHost, auto_scope: {
          ...restToolAutoScope,
          ...(toolRole ? { role: toolRole } : {}),
          ...(toolReadonly ? { readonly: true } : {}),
          ...(toolPure ? { pure: true } : {}),
          ...(toolEquivalenceKey ? { equivalence_key: toolEquivalenceKey } : {}),
          ...(toolReuse && typeof toolReuse === "object" && !Array.isArray(toolReuse) && Object.keys(toolReuse).length ? { reuse: toolReuse } : {}),
        } }
        : restored?._host;
      const publishHost = normalizedPredicate
        ? { ...(baseHost ?? {}), success_predicate: normalizedPredicate }
        : baseHost;
      let verifiedWithTestArgs = false;
      if (args.kind === "tool" && args.op !== "retire" && args.test_args !== undefined) {
        validatePythonTool(args.name, rawOrchBody, toolRole);
        if (toolRole === "library") {
          const ta = args.test_args as Record<string, unknown>;
          let testScript: string;
          if (typeof ta.code === "string" && ta.code.trim()) {
            testScript = `${rawOrchBody}\n\n${ta.code}\n`;
          } else if (typeof ta.fn === "string" && /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(ta.fn)) {
            const fnArgs = Array.isArray(ta.args) ? ta.args : [];
            const fnKwargs = ta.kwargs && typeof ta.kwargs === "object" && !Array.isArray(ta.kwargs) ? ta.kwargs : {};
            testScript = [
              rawOrchBody,
              "import json as _lib_json",
              `_lib_res = ${ta.fn}(*_lib_json.loads(${JSON.stringify(JSON.stringify(fnArgs))}), **_lib_json.loads(${JSON.stringify(JSON.stringify(fnKwargs))}))`,
              "print(_lib_json.dumps(_lib_res, default=str))",
            ].join("\n");
          } else {
            throw new Error("library pre-publish test_args must specify either {code: '...'} or {fn: '<name>', args?: [...], kwargs?: {...}}");
          }
          const out = await runNativePythonSubprocess(testScript, {
            cwd: workspacePolicy?.workspaceRoot ?? wsRoot ?? process.cwd(),
            timeoutMs: Math.min(30_000, pythonTimeoutMs),
            python: workspacePolicy?.pythonCommand,
          });
          if (out.timed_out || out.exit_code !== 0) {
            throw new Error(`library pre-publish test_args failed: ${(out.stderr || out.stdout || "non-zero exit").trim().slice(0, 400)}`);
          }
        } else {
          const probe = !kernelEnabled()
            ? await pythonSubprocessInvoke(args.name, rawOrchBody, args.test_args as Record<string, unknown>)
            : (await restorePythonState(), (await python.run({ invoke: { name: args.name, source: rawOrchBody, args: args.test_args } },
              async () => ({ error: "host access is disabled during pre-publish test_args" }))).result);
          if (probe.error) throw new Error(`tool pre-publish test_args failed: ${probe.error}`);
          if (probe.value === undefined) throw new Error("tool pre-publish test_args failed: tool returned undefined (expected JSON-serializable value)");
          try {
            const encoded = JSON.stringify(probe.value);
            if (encoded === undefined) throw new Error("value is not JSON-serializable");
          } catch (serErr) {
            throw new Error(`tool pre-publish test_args failed: result not JSON-serializable (${String(serErr)})`);
          }
          if ((toolRole === "preflight" || toolRole === "invariant") && typeof (probe.value as Record<string, unknown> | null)?.ok !== "boolean") {
            throw new Error("tool pre-publish test_args failed: preflight/invariant must return {'ok': bool}");
          }
          if (toolRole === "checker" && typeof (probe.value as Record<string, unknown> | null)?.done !== "boolean") {
            throw new Error("tool pre-publish test_args failed: checker must return {'done': bool}");
          }
        }
        verifiedWithTestArgs = true;
      }
      const item = args.op === "retire" ? components.reflect("retire", args.kind as Kind, args.name)
        : await system.publish({ kind: args.kind as Kind, name: args.name, body: rawOrchBody,
          summary: cleanSummary, layer: args.layer ?? restored?.layer ?? defaultLayerForCarrier(args.kind as Kind),
          scope: restored?.scope ?? args.scope ?? "run", when: args.when ?? restored?.when, host: publishHost,
          legacyOrchestration: args.kind === "orchestration" && !isExecutablePolicy(rawOrchBody) && !isWorkflowSource(rawOrchBody) });
      system.activate();
      if (item.kind === "tool") {
        const previousHost = (restoredTool ?? previousTool)?._host;
        const role = Object.hasOwn(args, "role") ? args.role || undefined : roleOf(restoredTool ?? previousTool ?? {});
        const readonlyFlag = Object.hasOwn(args, "readonly")
          ? (args.readonly === true ? true : undefined)
          : previousHost?.auto_scope?.readonly;
        components.refreshHostMeta("tool", item.name, { ...previousHost,
          ...(normalizedPredicate ? { success_predicate: normalizedPredicate } : {}),
          binding_state: "bound",
          binding_note: `${item.body}\0${taskPythonRuntimeIdentity().python_version}`,
          auto_scope: {
            ...previousHost?.auto_scope,
            role,
            ...(readonlyFlag ? { readonly: true } : {}),
            ...(toolPure ? { pure: true } : {}),
            ...(toolEquivalenceKey ? { equivalence_key: toolEquivalenceKey } : {}),
            ...(toolReuse && typeof toolReuse === "object" && !Array.isArray(toolReuse) && Object.keys(toolReuse).length ? { reuse: toolReuse } : {}),
          } });
      }
      components.recordChange(item.kind, item.name, cycle, cycle);
      if (args.op !== "retire" && (item.layer === "L4" || item.layer === "L5" || item.kind === "orchestration" || item.kind === "subagent")) {
        unitsSinceL4L5Action = 0;
      }
      recordProcess({ type: "component_change", kind: item.kind, name: item.name, version: item.version, op: args.op });
      if (args.op === "define" || args.op === "redefine") {
        recordProcess({ type: "diagnostic_ref_check", component: `${item.kind}/${item.name}@v${item.version}`,
          ...resolveDiagnosticRef(args.diagnostic_ref) });
      }
      if (normalizedPredicate && args.op !== "retire") {
        recordProcess({
          type: "predicate_declared",
          component: `${item.kind}/${item.name}@v${item.version}`,
          predicate: normalizedPredicate,
        });
      }
      if (item.kind === "memory" && latestCheck?.memory === item.name) latestCheck = undefined;
      if (item.kind === "orchestration") {
        const prevIdx = orchestrationOrder.indexOf(item.name);
        if (item.retired) {
          if (prevIdx !== -1) orchestrationOrder.splice(prevIdx, 1);
          if (loopComponentName === item.name) {
            latestCompletion = undefined;
            latestMethod = undefined;
            activePolicy = undefined;
            activeRawPolicy = undefined;
            const remaining = orchestrationOrder.slice().reverse()
              .find(name => eligible(components.current("orchestration", name)));
            loopComponentName = remaining
              ?? components.list("orchestration").filter(orch => eligible(orch)).at(-1)?.name;
            const nextOrch = loopComponentName ? components.current("orchestration", loopComponentName) : undefined;
            loop = nextOrch && !isExecutablePolicy(nextOrch.body) && !isWorkflowSource(nextOrch.body)
              ? compileLoopGraph(parseLoopSpec(nextOrch.body), undefined) : undefined;
          }
          const activeExecOrch = activePolicy && loopComponentName ? components.current("orchestration", loopComponentName) : undefined;
          recomputeControls({ execPolicy: activePolicy, execSource: activeExecOrch, recordEvent: true });
        } else {
          if (prevIdx !== -1) orchestrationOrder.splice(prevIdx, 1);
          orchestrationOrder.push(item.name);
          latestCompletion = undefined;
          latestMethod = undefined;
          if (isWorkflowSource(item.body) || !isExecutablePolicy(item.body)) {
            if (loopComponentName === item.name) {
              activePolicy = undefined;
              activeRawPolicy = undefined;
            }
            loop = isWorkflowSource(item.body) ? loop : nextLoop ?? compileLoopGraph(parseLoopSpec(item.body), loop);
            loopComponentName = item.name;
            recomputeControls({ recordEvent: true });
          } else {
            loopComponentName = item.name;
          }
        }
      } else {
        refreshActivePolicyRef(item, Boolean(item.retired));
      }
      if (item.kind === "tool") mountTool(item.name);
      if (item.kind === "tool") syncExportTools();
      if (activeAdaptTurn) activeAdaptTurn.mutations.push("reflect_component");
      const unverifiedMemoryNotice = (() => {
        if (item.retired || item.kind !== "memory" || consistencyMode === "legacy_unverified") return "";
        if (item.status === "confirmed") return "";
        const hasCheckTool = /(?:^|[\s`"'(-])check:tool:([a-z][a-z0-9_]*)\b/.test(String(item.body ?? ""));
        if (hasCheckTool) {
          const latestCheckForItem = [...records(resolve(root, "memory-checks.jsonl"))].reverse()
            .find(rec => rec.memory === item.name && rec.version === item.version);
          if (latestCheckForItem?.status === "supported") return "";
        }
        const promotedByTrial = (typeof system.trials?.all === "function" ? system.trials.all() : []).some((t: any) =>
          t?.kind === "memory" && t?.name === item.name && t?.version === item.version
          && t?.status === "promoted" && Boolean(t?.predicate));
        return promotedByTrial
          ? ""
          : " (unverified memory is offered only as a candidate to verify, not injected as established fact, until check:tool:<name> returns supported or the memory is confirmed)";
      })();
      const dryRunReport = args.op === "retire" ? undefined : system.lastDryRunReport(item.kind, item.name);
      if (dryRunReport && dryRunReport.samplesTested > 0) {
        recordProcess({
          type: "dry_run_replay",
          component: `${item.kind}/${item.name}@v${item.version}`,
          report: dryRunReport,
        });
      }
      const dryRunNote = dryRunReport && dryRunReport.samplesTested > 0
        ? ` | replay: tested=${dryRunReport.samplesTested}, caught=${dryRunReport.caughtFailures ?? 0}/${dryRunReport.negativesTested ?? 0}, fp=${dryRunReport.falsePositives}, ms=${dryRunReport.latencyMs ?? 0}${dryRunReport.advisory ? ` (${dryRunReport.advisory})` : ""}`
        : "";
      // An orchestration that published cleanly is the one moment we know the agent is writing outer
      // code, so the call surface travels back with the receipt instead of only with a rejection.
      const ctxReference = item.kind === "orchestration" && !item.retired ? WORKFLOW_CTX_REFERENCE : "";
      return result(`${item.kind}/${item.name} v${item.version} ${item.retired ? "retired" : "active"}${verifiedWithTestArgs ? " (verified with test_args)" : ""}${unverifiedMemoryNotice}${dryRunNote}${ctxReference}`);
    } catch (error) {
      const failure = String(error);
      if (args.kind === "tool") components.recordPublishFailure(args.name, cycle, cycle, failure);
      const hint = failure.includes("[Minimal valid") ? "" : args.kind === "tool" ? MINIMAL_TOOL_TEMPLATE : args.kind === "orchestration" ? MINIMAL_ORCHESTRATION_TEMPLATES : "";
      return isFormatFailure(failure) ? formatRejection(failure + hint) : result(failure + hint, true);
    }
  };
  // Built either way: the probe's drain validates against this schema and calls this handler, so the
  // two action languages stay one mechanism. Only the offer to the model is withdrawn. The
  // command-mode strategy pass keeps its own copy, because that pass has no probe to call instead.
  if (!codeActOnly) pi.registerTool(reflectTool);
  // earlyStop: the Agent may stop searching when it judges the plateau settled.
  // Validated against minNoProgressStreak; evidence is attached to a terminating tool result.
  if (earlyStop?.enabled) {
    pi.registerTool({
      name: earlyStopTool, label: earlyStopTool, executionMode: "sequential",
      description: "Stop searching: end the run with a reason and evidence when further attempts are not worthwhile (for example after repeated plateaus). Requires the configured no-progress evidence threshold.",
      parameters: Type.Object({ reason: Type.String(), evidence: Type.Optional(Type.String()) }),
      async execute(_id, args) {
        const minStreak = earlyStop.minNoProgressStreak ?? 0;
        if (minStreak > 0 && noProgressStreak < minStreak) {
          return result(`early stop not allowed yet: no_progress_streak=${noProgressStreak} < required ${minStreak}`, true);
        }
        const evidence = typeof args.evidence === "string" ? args.evidence : "";
        jobManager?.cancelAllRunning("early_stop");
        recordProcess({ type: "early_stop", reason: args.reason, evidence, no_progress_streak: noProgressStreak });
        return { content: [{ type: "text", text: `Stopped: ${args.reason}` }],
          details: { early_stop: { reason: args.reason, evidence } },
          evidence: { arc_action_boundary: true }, terminate: true };
      },
    });
  }
  pi.registerTool({ name: "search_components", label: "search_components", executionMode: "sequential",
    description: "Find Agent-authored components by terms in their name, summary, and body; read a match for full details.",
    parameters: Type.Object({ query: Type.String(), kind: Type.Optional(componentKinds) }),
    async execute(_id, args) {
      const terms = args.query.toLowerCase().split(/\s+/).filter(Boolean);
      return result(components.list(args.kind as Kind | undefined).filter(item =>
        (prime[1] || item.kind !== "memory") &&
        terms.every(term => `${item.name} ${item.summary} ${item.body}`.toLowerCase().includes(term)))
        .slice(0, 8).map(item => ({ kind: item.kind, name: item.name, version: item.version, summary: item.summary, status: item.status })));
    },
  });
  readTool = { name: "read_component", label: "read_component", executionMode: "sequential",
    description: "Read an active or historical component version, including the full body of a skill. Historical reads do not reactivate dormant components.",
    parameters: Type.Object({ kind: componentKinds, name: Type.String(), version: Type.Optional(Type.Number()) }),
    async execute(_id, args) {
      try {
        if (args.kind === "memory" && !prime[1]) throw new Error("memory requires P2");
        const item = args.version ? components.read(args.kind as Kind, args.name, args.version) : components.current(args.kind as Kind, args.name);
        if (!item || item.retired) throw new Error("component not found");
        components.recordRead(item.kind, item.name, cycle, cycle);
        if (!isAdaptActive() && (item.kind === "skill" || item.kind === "memory" || item.kind === "prompt")) {
          markExactComponentUsed(item);
        }
        recordProcess({ type: "component_read", kind: item.kind, name: item.name, version: item.version });
        return result(item);
      } catch (error) { return result(String(error), true); }
    },
  };
  pi.registerTool(readTool);
  pi.registerTool({
    name: "update_task_state",
    label: "update_task_state",
    executionMode: "sequential",
    description: "Update owner-layered shared task state. During TASK: only TASK-owned fields (hypothesis, next_step, working_set, active_proposal, stale_after_unit) are accepted. During ADAPT: only ADAPT-owned fields (bottlenecks, tried, observations) are accepted — TASK-owned fields are ignored (propose experiments via finish_evolution(next_experiment)). Keep updates short and evidence-linked via evidence_refs.",
    parameters: Type.Object({
      hypothesis: Type.Optional(Type.String()),
      next_step: Type.Optional(Type.String()),
      working_set: Type.Optional(Type.Array(Type.String())),
      active_proposal: Type.Optional(Type.String()),
      bottlenecks: Type.Optional(Type.Array(Type.Object({
        id: Type.Optional(Type.String()),
        statement: Type.String(),
        evidence_refs: Type.Optional(Type.Array(Type.String())),
      }))),
      tried: Type.Optional(Type.Array(Type.Object({
        strategy: Type.String(),
        outcome: Type.Optional(Type.String()),
        evidence_refs: Type.Optional(Type.Array(Type.String())),
      }))),
      observations: Type.Optional(Type.Array(Type.String())),
      evidence_refs: Type.Optional(Type.Array(Type.String())),
      stale_after_unit: Type.Optional(Type.Number()),
    }),
    async execute(_id, args) {
      try {
        const patch = normalizeTaskStatePatch(args as Record<string, unknown>);
        const evidenceRefs = Array.isArray(args?.evidence_refs)
          ? args.evidence_refs.filter((item: unknown): item is string => typeof item === "string" && item.trim().length > 0).slice(0, 8)
          : [];
        return result(recordTaskStateFromTask(patch, isAdaptActive() ? "adapt" : "task", { evidence_refs: evidenceRefs }));
      } catch (error) { return result(String(error), true); }
    },
  });
  pi.registerTool({
    name: "respond_proposal",
    label: "respond_proposal",
    executionMode: "sequential",
    description: "Accept, reject, or defer an ADAPT proposal in the shared proposal state machine. accept activates one experiment bound to the proposal and links the next submission to it; reject clears a matching active experiment; defer keeps it pending. A rejected/deferred proposal is a valid result; include a short reason.",
    parameters: Type.Object({
      id: Type.String(),
      decision: Type.Union([Type.Literal("accept"), Type.Literal("reject"), Type.Literal("defer")]),
      reason: Type.Optional(Type.String()),
    }),
    async execute(_id, args) {
      try {
        if (activeAdaptTurn) return result("respond_proposal is a TASK-side decision; ADAPT may propose but not accept or reject its own proposal", true);
        return result(respondToProposal(args as Record<string, any>));
      } catch (error) { return result(String(error), true); }
    },
  });
  pi.registerTool({
    name: "request_evolution",
    label: "request_evolution",
    executionMode: "sequential",
    description: "Request an isolated global self-review pass at the end of the current unit. Fails cleanly when evolution scheduling is disabled or locked to a periodic cadence.",
    parameters: Type.Object({
      reason: Type.String(),
      focus: Type.Optional(Type.Array(Type.String())),
    }),
    async execute(_id, args) {
      if (isAdaptActive()) return result("request_evolution is a TASK-side tool; finish the active review instead", true);
      const defaultEvoNow = options.defaultEvolution ?? adapterDefaultEvolution().evolution;
      if (!options.evolutionEnabled || defaultEvoNow?.lockPeriodic) {
        const blockedReason = !options.evolutionEnabled ? "evolution_disabled" : "locked_periodic";
        recordProcess({ type: "task_evolution_request_blocked", sequence: syncedSequence, reason: blockedReason });
        return result({ ok: false, scheduled: false, reason: "evolution scheduling is disabled or locked to periodic cadence", blocked_reason: blockedReason }, true);
      }
      const reason = String(args?.reason ?? "").trim();
      if (!reason) return result("reason is required", true);
      const focus = Array.isArray(args?.focus)
        ? args.focus.map((item: unknown) => String(item ?? "").trim()).filter(Boolean)
        : undefined;
      taskEvolutionRequest = { sequence: syncedSequence, reason, ...(focus?.length ? { focus } : {}) };
      recordProcess({
        type: "task_evolution_requested",
        sequence: syncedSequence,
        reason,
        ...(focus?.length ? { focus } : {}),
      });
      return result({ ok: true, scheduled: true, deferred_to_settle: true });
    },
  });
  if (starterPackEnabled) {
    pi.registerTool({
      name: "orient_next_step",
      label: "orient_next_step",
      executionMode: "sequential",
      description: "TASK's optional unit-boundary orientation decision when a Decision Brief is present (pending proposal, active experiment, stale state, or no-progress/duplicate/plateau signals). Choose continue (short reason), accept/reject/defer a proposal, or probe (read-only/local check before a formal submit). Never required on normal units; a plain submit remains valid.",
      parameters: Type.Object({
        decision: Type.Union([Type.Literal("continue"), Type.Literal("accept"), Type.Literal("reject"), Type.Literal("defer"), Type.Literal("probe")]),
        proposal_id: Type.Optional(Type.String()),
        reason: Type.String(),
        probe_tool: Type.Optional(Type.String()),
      }),
      async execute(_id, args) {
        try {
          if (isAdaptActive()) return result("orient_next_step is a TASK-side decision; ADAPT cannot orient TASK's next action", true);
          const decision = String(args?.decision ?? "").trim().toLowerCase();
          const reason = typeof args?.reason === "string" ? args.reason.trim() : "";
          if (!["continue", "accept", "reject", "defer", "probe"].includes(decision)) {
            return result("decision must be continue, accept, reject, defer, or probe", true);
          }
          if (!reason) return result("reason is required", true);
          let proposalId = typeof args?.proposal_id === "string" && args.proposal_id.trim() ? args.proposal_id.trim() : undefined;
          if (decision === "accept" || decision === "reject" || decision === "defer") {
            if (!proposalId) {
              proposalId = activeProposals(readProposalsSafe())
                .filter(item => item.status === "proposed" || item.status === "deferred").at(-1)?.id;
            }
            if (!proposalId) return result("proposal_id is required (no pending proposal exists)", true);
            const response = respondToProposal({ id: proposalId, decision, reason }, "task");
            return result(recordOrientDecision(args, {
              proposalId,
              ...(decision === "accept" ? { experimentId: pinIdForProposal(proposalId) } : {}),
              proposalStatus: response?.status,
            }));
          }
          return result(recordOrientDecision(args, proposalId ? { proposalId } : {}));
        } catch (error) { return result(String(error), true); }
      },
    });
  }
  pi.registerTool({ name: "consult", label: "consult", executionMode: "sequential",
    description: "Ask the selected model for a clean-context review, read-only verification (`readonly_verify=true`), or an isolated writable workspace (`isolated_workdir=true`, optional `seed_files=[...]`). Isolated mode writes strictly inside `./work/_isolated_*`, keeps main target files read-only, runs local `python_probe`, and returns `{isolated_dir, seeded_files, written_files, answer}`. Both session modes also return `termination_reason` (explicit_finish|text_exit|round_budget|error|timeout|abort) plus `error_detail`, `partial_findings` and `next_experiment` when present.",
    parameters: Type.Object({
      name: Type.Optional(Type.String()),
      question: Type.String(),
      readonly_verify: Type.Optional(Type.Boolean()),
      isolated_workdir: Type.Optional(Type.Boolean()),
      seed_files: Type.Optional(Type.Array(Type.String())),
      memories: Type.Optional(Type.Array(Type.String())),
      skills: Type.Optional(Type.Array(Type.String())),
      tools: Type.Optional(Type.Array(Type.String())),
    }),
    async execute(_id, args, signal, _update, ctx) {
      try {
        return result(await consult(args.name, args.question, signal, ctx, {
          memories: args.memories, skills: args.skills, tools: args.tools,
        }, args.readonly_verify === true, args.isolated_workdir === true, args.seed_files, "agent_tool"));
      } catch (error) { return result(String(error), true); }
    },
  });
  pi.on("before_agent_start", async (event, ctx) => {
    consultContext = ctx;
    if (activeAdaptTurn) {
      return { systemPrompt: activeAdaptTurn.systemPrompt };
    }
    stripAdaptOnlyTools();
    const active = components.list();
    const ws = system.worldState();
    const matchedSkills = autoBindEnabled ? system.matchedComponents("skill", ws) : [];
    const matchedPrompts = autoBindEnabled ? system.matchedComponents("prompt", ws) : [];
    const matchedIds = new Set([...matchedSkills, ...matchedPrompts].map(item => `${item.kind}/${item.name}`));
    const memoryChecksAll = records(resolve(root, "memory-checks.jsonl"));
    const trialListAll = typeof system.trials?.all === "function" ? system.trials.all() : [];
    const isVerifiedMemory = (item: any): boolean => {
      if (item.kind !== "memory") return false;
      if (item.status === "confirmed") return true;
      const hasCheckTool = /(?:^|[\s`"'(-])check:tool:([a-z][a-z0-9_]*)\b/.test(String(item.body ?? ""));
      if (hasCheckTool) {
        const latestForItem = [...memoryChecksAll].reverse().find(rec => rec.memory === item.name && rec.version === item.version);
        if (latestForItem?.status === "supported") return true;
      }
      return trialListAll.some((t: any) =>
        t?.kind === "memory" && t?.name === item.name && t?.version === item.version
        && t?.status === "promoted" && Boolean(t?.predicate));
    };
    const baseInjected = active.filter(item =>
      (item.kind === "prompt" || (prime[1] && item.kind === "memory"))
      && eligible(item)
      && item.status !== "probation"
      && !item.when
      && (consistencyMode === "legacy_unverified" || item.kind !== "memory" || isVerifiedMemory(item) || Boolean(activePolicy && activePolicy.use.memory.some(ref => ref.name === item.name && ref.version === item.version && ref.hash === item.hash)))
      && (!activePolicy || (item.kind === "memory" ? activePolicy.use.memory : activePolicy.use.prompt)
        .some(ref => ref.name === item.name && ref.version === item.version && ref.hash === item.hash)));
    const injectedMap = new Map([...baseInjected, ...matchedSkills, ...matchedPrompts].map(item => [`${item.kind}/${item.name}`, item]));
    const contextDemotedIds = new Set<string>();
    if (evolutionEconomics.lambda > 0) {
      for (const key of [...injectedMap.keys()]) {
        if (evolutionEconomics.isDemoted(key)) {
          injectedMap.delete(key);
          contextDemotedIds.add(key);
        }
      }
    }
    const workflowMountedIds = new Set<string>();
    if (activeWorkflowPlan) {
      // Resolve at actual injection time; preparation only establishes requested materials.
      const plan = activeWorkflowPlan;
      plan.materials = [];
      const mountPlanned = (kind: "skill" | "prompt" | "memory", names: string[]) => {
        for (const name of names) {
          const item = components.current(kind, name);
          if (!item || !eligible(item)) {
            plan.materials.push({ kind, name, version: item?.version ?? 0, status: item ? "ineligible" : "missing" });
            continue;
          }
          plan.materials.push({ kind, name, version: item.version, status: "mounted",
            ...(kind === "memory" && item.body.length > 1800 ? { truncated: true } : {}) });
          const key = `${item.kind}/${item.name}`;
          injectedMap.set(key, item);
          workflowMountedIds.add(key);
        }
      };
      mountPlanned("skill", plan.skills);
      mountPlanned("prompt", plan.prompts);
      mountPlanned("memory", plan.memories);
    }
    const memCap = workspacePolicy?.compactMemoryInlineMaxChars && workspacePolicy.compactMemoryInlineMaxChars > 0
      ? Math.floor(workspacePolicy.compactMemoryInlineMaxChars)
      : 1800;
    const stateCap = workspacePolicy?.compactMemoryInlineMaxChars && workspacePolicy.compactMemoryInlineMaxChars > 0
      ? Math.min(600, Math.max(400, memCap))
      : 1200;
    const injected = [...injectedMap.values()];
    const inline = injected
      .map(item => {
        const key = `${item.kind}/${item.name}`;
        const tag = workflowMountedIds.has(key)
          ? " [workflow-mounted]"
          : matchedIds.has(key) && item.when ? ` [auto-mounted when=${item.when}]` : "";
        const body = item.kind === "memory" && item.body.length > memCap ? `${item.body.slice(0, memCap)}\n[Truncated; read_component for full body]` : item.body;
        return `${item.kind.toUpperCase()} ${item.name} v${item.version}${tag}: ${body}`;
      }).join("\n");
    const candidates = prime[1] ? active.filter(item => item.kind === "memory" && item.status === "probation")
      .map(item => `MEMORY ${item.name} v${item.version} (candidate, verify against current public evidence before use): ${item.body.slice(0, memCap)}${item.body.length > memCap ? "\n[Truncated; read_component for full body]" : ""}`).join("\n") : "";
    const autoActiveRoles = new Set(["preflight", "invariant", "sensor", "digest", "checker"]);
    const nonPromptActive = active.filter(item => item.kind !== "memory" && item.kind !== "prompt" && eligible(item));
    const autoActiveList: string[] = [];
    const callableLines: string[] = [];
    if (prime[1]) {
      for (const item of active) {
        if (item.kind !== "memory" || !eligible(item) || item.status === "probation") continue;
        const key = `${item.kind}/${item.name}`;
        if (injectedMap.has(key)) continue;
        const reasonTag = contextDemotedIds.has(key) ? "context-tax demoted" : "unverified";
        if (!isAdaptActive() && reasonTag === "unverified") {
          unitIndexedMaterialVersions.set(`${key}@v${item.version}`, { kind: item.kind, name: item.name, version: item.version });
        }
        callableLines.push(`memory/${item.name}@v${item.version} [on-demand: read_component, ${reasonTag}]: ${item.summary}`);
      }
    }
    for (const item of nonPromptActive) {
      const role = String(roleOf(item) ?? "");
      const key = `${item.kind}/${item.name}`;
      const probation = item.status === "probation" ? " [probation: cross-instance, unverified; name it to try it]" : "";
      if (item.kind === "orchestration" || (item.kind === "tool" && autoActiveRoles.has(role))) {
        const mode = item.kind === "tool" ? toolModeLabel(item, role) : "active control/schedule";
        autoActiveList.push(`${item.kind}/${item.name}@v${item.version}[${mode}]${probation}`);
      } else if (item.kind === "tool" && role === "library") {
        callableLines.push(`tool/${item.name}@v${item.version} [${toolModeLabel(item, role)}]${probation}: ${item.summary}`);
      } else if (item.kind === "tool") {
        callableLines.push(`tool/${item.name}@v${item.version} [${toolModeLabel(item, role)}] (call ${item.name} or import ${item.name})${probation}: ${item.summary}`);
      } else if (item.kind === "skill") {
        const mode = contextDemotedIds.has(key) ? " [on-demand: read_component, context-tax demoted]"
          : workflowMountedIds.has(key) ? " [workflow-mounted]"
          : matchedIds.has(key) ? ` [auto-mounted when=${item.when}]` : " [on-demand: read_component]";
        callableLines.push(`${item.kind}/${item.name}@v${item.version}${mode}${probation}: ${item.summary}`);
      } else {
        callableLines.push(`${item.kind}/${item.name}@v${item.version}${probation}: ${item.summary}`);
      }
    }
    const autoActiveSummary = autoActiveList.join("; ");
    const index = callableLines.join("\n");
    const latestAdaptPath = resolve(root, "evolution-latest.json");
    const latestAdapt = existsSync(latestAdaptPath) ? JSON.parse(readFileSync(latestAdaptPath, "utf8")) as {
      sequence?: number; decision?: string; note?: string; mutations?: string[];
      changed_components?: Array<{ kind: string; name: string; version: number; role?: string; summary?: string; retired?: boolean }>;
    } : undefined;
    const adaptChanges = (latestAdapt?.changed_components ?? []).filter(change => change.retired
      || active.some(item => item.kind === change.kind && item.name === change.name && item.version === change.version && eligible(item)));
    // Slice 3: each changed component carries its layer and trigger/control mode, so the TASK
    // agent sees how a new component is wired (auto-before-submit, eval receipt, controls=...).
    type HandoffChange = { kind: string; name: string; version: number; role?: string; summary?: string; retired?: boolean };
    const handoffChangeLabel = (change: HandoffChange) => {
      const liveItem = active.find(item => item.kind === change.kind && item.name === change.name && item.version === change.version);
      const layer = (liveItem as { layer?: string } | undefined)?.layer ?? defaultLayerForCarrier(change.kind as CarrierKind);
      const role = change.role ?? roleOf(liveItem ?? {});
      const parts: string[] = [layer];
      if (change.kind === "tool") parts.push(toolModeLabel(change, role));
      else if (change.kind === "orchestration") {
        const declared = liveItem && !isExecutablePolicy(liveItem.body) && !isWorkflowSource(liveItem.body) ? declarativeControls(liveItem.body) : undefined;
        const effective = liveItem && liveItem.version === change.version
          ? (() => {
            const executable = isExecutablePolicy(liveItem.body) && activePolicy && loopComponentName === change.name
              && components.current("orchestration", loopComponentName)?.version === change.version ? activePolicy.controls : undefined;
            const merged = { ...(declared ?? {}), ...(executable ?? {}) };
            return Object.keys(merged).length ? merged : undefined;
          })() : undefined;
        if (effective) parts.push(`controls=${JSON.stringify(effective).slice(0, 120)}`);
        else if (declared === undefined && liveItem && isExecutablePolicy(liveItem.body)) parts.push("executable policy, validated on activation");
        else parts.push("default cadence");
      }
      if (role && change.kind !== "tool") parts.push(`role=${role}`);
      return `${change.kind}/${change.name}@v${change.version}[${parts.join(", ")}]${change.retired ? "(retired)" : ""}${change.summary ? `: ${change.summary}` : ""}`;
    };
    // The handoff carries nothing a human authored: it is the review's own note and the list of what
    // the review itself changed. Gating it on starter_pack meant a review's conclusions had no way to
    // reach the task on exactly the arms the experiment compares, so the only review output with a
    // delivery channel was a component — which is the mechanical half of failure mode B (V-1). The
    // guidance layer (orient triggers, recommended components, the Decision Brief message) stays gated.
    const adaptHandoff = latestAdapt && (adaptChanges.length > 0 || (latestAdapt.mutations?.length ?? 0) > 0 || Boolean(latestAdapt.note?.trim()))
      ? `Latest ADAPT handoff (event ${latestAdapt.sequence ?? "?"}): ${[
        latestAdapt.note ? `note=${latestAdapt.note.slice(0, 240)}` : "",
        ...adaptChanges.map(handoffChangeLabel),
      ].filter(Boolean).join("; ")}`
      : "";
    const review = active.filter(item => item.status === "probation" || item.status === "contradicted" || item.status === "semantic_suspect")
      .map(item => `${item.kind}/${item.name}@v${item.version}: ${item.status}; read_component for evidence or revision`).join("\n");
    const exposedTaxItems: Array<{ id: string; chars: number }> = [];
    for (const item of injected) {
      const cid = `${item.kind}/${item.name}`;
      unitShownComponents.add(cid);
      if (!isAdaptActive() && (item.kind === "memory" || item.kind === "prompt" || item.kind === "skill")) {
        unitShownMaterialVersions.set(`${cid}@v${item.version}`, { kind: item.kind, name: item.name, version: item.version });
      }
      exposedTaxItems.push({ id: cid, chars: Math.min(item.body.length, item.kind === "memory" ? memCap : item.body.length) });
      components.recordRead(item.kind, item.name, cycle, cycle);
      recordProcess({ type: "component_exposure", kind: item.kind, name: item.name, version: item.version });
      recordProcess({
        type: "component_injection",
        kind: item.kind,
        name: item.name,
        version: item.version,
        injected: true,
        exposed: true,
        intervention: false,
        ...(workflowMountedIds.has(`${item.kind}/${item.name}`) && activeWorkflowPlan
          ? { via: "workflow_step", workflow: { component: activeWorkflowPlan.component, version: activeWorkflowPlan.version,
              hash: activeWorkflowPlan.hash, workflow_call: activeWorkflowPlan.workflowCall } }
          : {}),
      });
    }
    if (exposedTaxItems.length > 0) evolutionEconomics.recordContextExposure(exposedTaxItems);
    const controls = { ...system.control.getControls(), ...(activeDeclaredControls ?? {}), ...(activePolicy?.controls ?? {}) } as Record<string, unknown>;
    const factPriorityOrder: FactKind[] = Array.isArray(controls.factPriorityOrder)
      ? [...new Set(controls.factPriorityOrder.filter((kind): kind is FactKind =>
          typeof kind === "string" && (VALID_FACT_KINDS as readonly string[]).includes(kind)))]
      : [];
    const effectiveFactOrder = factPriorityOrder.length > 0
      ? [...new Set<FactKind>([...factPriorityOrder, ...VALID_FACT_KINDS])]
      : [];
    const factOrderChanged = factPriorityOrder.length > 0
      && JSON.stringify(effectiveFactOrder) !== JSON.stringify(VALID_FACT_KINDS);
    if (factPriorityOrder.length > 0) {
      recordControlConsumption("factPriorityOrder", factPriorityOrder, factOrderChanged);
    }
    if (typeof controls.phase === "string" && controls.phase) {
      recordControlConsumption("phase", controls.phase, false);
    }
    const controlHints = [
      controls.phase ? `phase=${controls.phase}` : "",
      controls.verifyBeforeSubmit ? "verifyBeforeSubmit=true" : "",
      controls.unitTurnBudget !== undefined ? `unitTurnBudget=${JSON.stringify(controls.unitTurnBudget)}` : "",
      factOrderChanged ? `factPriorityOrder=${factPriorityOrder.join(",")}` : "",
    ].filter(Boolean);
    const executionSurface = executionSurfaceLines();
    const unitEconomics = executionSurface ? unitEconomicsLine() : "";
    const backgroundJobsBlock = jobManager
      ? formatBackgroundJobsBlock(jobManager.listSummaries(), asyncJobCfg?.executionFacts ? [] : jobManager.peekUnreadCompleted())
      : "";
    const decisionSnapshot = readDecisionSnapshot();
    const sharedStateBlock = consistencyMode === "legacy_unverified" ? "" : taskStateBlock(decisionSnapshot);
    const experimentStateBlock = (workspacePolicy?.experimentLedgerPath || workspacePolicy?.branchesDir || existsSync(resolve(root, "work", "experiment_ledger.jsonl")))
      ? renderExperimentStateCard({
        ledgerPath: workspacePolicy?.experimentLedgerPath ?? resolve(root, "work", "experiment_ledger.jsonl"),
        branchesDir: workspacePolicy?.branchesDir ?? resolve(root, "work"),
        stateFilePath: workspacePolicy?.stateFilePath,
        cacheDir: harnessCacheDir,
      })
      : "";
    const workflowPlanLines = activeWorkflowPlan
      ? [
          ...activeWorkflowPlan.instructions.map(line => `instruction: ${line}`),
          ...activeWorkflowPlan.toolOutputs.map(item => `tool(${item.tool}): ${item.summary}`),
          ...activeWorkflowPlan.agentNotes.map(item => `agent(${item.agent}): ${item.answer}`),
          ...activeWorkflowPlan.deliveries.map(item => `result${item.label ? `(${item.label})` : ""}: ${item.value}`),
          ...(activeWorkflowPlan.omitted.items || activeWorkflowPlan.omitted.cut ? [workflowPlanNotice(activeWorkflowPlan.omitted)] : []),
        ]
      : [];
    const workflowPlanBlock = activeWorkflowPlan && workflowPlanLines.length > 0
      ? [workflowPlanHeader(activeWorkflowPlan.component, activeWorkflowPlan.version), ...workflowPlanLines].join("\n")
      : "";
    // The other two conditions are unrelated to the Starter Pack and still suppress the block whole:
    // rolling_summary has its own aggregate budget, and legacy_unverified must not gain a view its
    // comparator never had. starter_pack now decides only which layer is rendered (V-1 / G-V1).
    const suppressBrief = continuityMode === "rolling_summary" || consistencyMode === "legacy_unverified";
    const briefState = decisionSnapshot.state;
    const briefProposals = decisionSnapshot.proposals;
    const briefSignals = decisionSnapshot.signals;
    const briefTriggers = suppressBrief ? [] : orientTriggers(briefState, briefProposals, {
      currentUnit: currentUnitNumber(),
      signalSummary: briefSignals,
      activeExperiment: Boolean(decisionSnapshot.activeExperiment),
    });
    const decisionBrief = !suppressBrief && briefTriggers.length > 0
      ? renderDecisionBrief({
        guidance: starterPackEnabled,
        triggers: briefTriggers,
        signalSummary: briefSignals,
        state: briefState,
        proposals: briefProposals,
        activeExperiment: decisionSnapshot.activeExperiment,
        recentOrient: taskStateView(briefState).last_orient,
        components: decisionBriefComponents(briefProposals, taskStateView(briefState).working_set ?? []),
        resolveBasis: evidenceBasisFor,
        certificateStatus: certificateAssessment,
      })
      : "";
    const briefKey = decisionBrief
      ? createHash("sha256").update(`${syncedSequence}:${decisionBrief}`).digest("hex").slice(0, 16)
      : undefined;
    const freshBrief = Boolean(decisionBrief && briefKey && briefKey !== lastBriefEmittedKey);
    if (freshBrief) {
      lastBriefEmittedKey = briefKey;
      recordProcess({
        // `decision_briefs_shown=0` is a declared pure-meta hygiene criterion
        // (config/ablations/phase3_pure_meta.json), so the objective layer reports under its own type
        // rather than widening what that criterion counts.
        type: starterPackEnabled ? "decision_brief_shown" : "objective_brief_shown",
        triggers: briefTriggers,
        chars: decisionBrief.length,
        active_experiment: Boolean(activeExperimentView()),
        proposals: activeProposals(briefProposals).map(item => `${item.id}:${item.status}`),
      });
    }
    const derivedCacheIndex = renderDerivedCacheIndex(harnessCacheDir);
    if (derivedCacheIndex.refs.length > 0) {
      const exposedKey = `${syncedSequence}:${derivedCacheIndex.refs.join(",")}`;
      if (exposedKey !== lastCacheExposedKey) {
        lastCacheExposedKey = exposedKey;
        recordProcess({ type: "cache_exposed", refs: derivedCacheIndex.refs, count: derivedCacheIndex.refs.length });
      }
    }
    const continuitySegments: Array<[string, string]> = continuityMode === "rolling_summary"
      ? [["rolling_summary", rollingSummary.render(continuityMaxChars)]]
      : [
          ["background_jobs", backgroundJobsBlock],
          ["shared_state", sharedStateBlock],
          ["experiment_state", experimentStateBlock],
          ["derived_cache", derivedCacheIndex.text],
          ["workflow_plan", workflowPlanBlock],
          ["episodes", episodes.render()],
          ["continuity", system.continuity.render(stateCap, factPriorityOrder.length ? { priorityOrder: factPriorityOrder } : undefined)],
          ["world_state", renderWorldState(ws, stateCap)],
          ["diagnostics", renderDiagnosticSummary(system.diagnostics())],
        ];
    const continuityBlock = continuitySegments.map(([, text]) => text).filter(Boolean).join("\n");
    // The structured block has no aggregate cap: stateCap bounds only the two renderers it is passed
    // to, so reporting it as the block's max_chars (previously a hardcoded 2400) made the recorded
    // context pressure unreadable. Per-segment sizes are the input the assembly budget needs.
    recordProcess({
      type: "continuity_delivery",
      mode: continuityMode,
      chars: continuityBlock.length,
      ...(continuityMode === "rolling_summary" ? { max_chars: continuityMaxChars } : { state_cap: stateCap }),
      segment_chars: Object.fromEntries(continuitySegments.filter(([, text]) => text).map(([name, text]) => [name, text.length])),
    });
    const renderedContinuity = continuityMode === "rolling_summary"
      ? `\n${continuityBlock}`
      : `\n${continuityBlock}`;
    const selfViewBlock = options.evolutionEnabled && allowComponentPublication
      ? (() => {
          const countByKind = (k: string) => active.filter(item => item.kind === k).length;
          return [
            "[Self-View]",
            `mounted_components=${active.length} (tool=${countByKind("tool")}, workflow=${countByKind("orchestration")}, memory=${countByKind("memory")}, skill=${countByKind("skill")}, subagent=${countByKind("subagent")}, prompt=${countByKind("prompt")}) | auto_bind=${autoBindEnabled}`,
            "writable_surface: reflect_component(op=\"upsert\"|\"define\"|\"redefine\"|\"restore\"|\"retire\") for tool (def <name>(args), optional role=\"preflight\"|\"invariant\"|\"checker\"|\"digest\"|\"sensor\"|\"library\"), memory (optional check:tool:<name>), skill, prompt, subagent (via consult), orchestration ({\"controls\":{...}}, // loop-policy-ts-v1, or // workflow-ts-v1 exporting solveStep/beforeSubmit/afterSettle).",
            "reflection_window: call request_evolution(reason, focus?) to schedule an isolated global reflection pass with full trajectory evidence at unit settlement.",
          ].join("\n");
        })()
      : "";
    // Every live observer's latest output is delivered, newest first, under a definite per-entry and
    // total cap. Entries whose tool is no longer live are dropped here, so a retired observer stops
    // being quoted without needing a hook on every retire path.
    const roleObservations = (() => {
      const liveOutputs = [...latestRoleOutputs.values()].filter(entry => active.some(item =>
        item.kind === "tool" && item.name === entry.tool && item.version === entry.version && eligible(item)));
      const kept: string[] = [];
      let total = 0;
      for (const entry of liveOutputs.reverse()) {
        const line = `${entry.role.toUpperCase()} at public event ${entry.sequence}: ${entry.tool} ${entry.status}`
          + (entry.error ? `: ${entry.error.slice(0, ROLE_OUTPUT_CHARS)}` : `: ${JSON.stringify(entry.output).slice(0, ROLE_OUTPUT_CHARS)}`);
        if (total + line.length + 1 > ROLE_OUTPUTS_TOTAL_CHARS) break;
        total += line.length + 1;
        kept.push(line);
      }
      return kept.length ? `\n${kept.join("\n")}` : "";
    })();
    // Reported apart from the latest outputs above, which are cleared at the unit boundary: a rate is
    // only useful if it survives the unit that produced it. Counts and sequences, not a verdict — and
    // under pure_meta the host schedules no review, so acting on this is request_evolution's job.
    const detectorFireSummary = (() => {
      const rows = [...detectorFires.entries()].filter(([, units]) => units.length > 0).slice(-6);
      if (!rows.length) return "";
      return `\nDetector fires: ${rows.map(([tool, units]) => `${tool} ${units.length}x at ${units.slice(-6).join(",")}`).join("; ")}`;
    })();
    const systemPrompt = `${event.systemPrompt}${executionSurface ? `\n${executionSurface}` : ""}${unitEconomics ? `\n${unitEconomics}` : ""}${selfViewBlock ? `\n${selfViewBlock}` : ""}${renderedContinuity}\n${inline}${candidates ? `\n${candidates}` : ""}${adaptHandoff ? `\n${adaptHandoff}` : ""}${autoActiveSummary ? `\nAuto-active components: ${autoActiveSummary}` : ""}\n${index ? `Callable/on-demand components:\n${index}` : ""}${review ? `\nComponents needing review (not active):\n${review}` : ""}${prime[2] && loop ? `\nCurrent loop phase: ${controls.phase ?? loop.phase}${loop.goal ? `; goal: ${loop.goal}` : ""}${loop.method ? `; method: ${loop.method}` : ""}` : controls.phase ? `\nCurrent loop phase: ${controls.phase}` : ""}${controlHints.length ? `\nActive loop controls: ${controlHints.join(", ")}` : ""}${latestCheck ? `\nLatest memory check at public event ${latestCheck.sequence}: ${latestCheck.memory}@v${latestCheck.version} ${latestCheck.status}: ${latestCheck.witness}` : ""}${latestMethod ? `\nAuthor method at public event ${latestMethod.sequence}: ${latestMethod.skill} ${latestMethod.status}${latestMethod.error ? `: ${latestMethod.error}` : `: ${JSON.stringify(latestMethod.output).slice(0, 500)}`}` : ""}${latestCompletion ? `\nAuthor completion check at public event ${latestCompletion.sequence}: ${latestCompletion.tool} ${latestCompletion.status}${latestCompletion.error ? `: ${latestCompletion.error}` : ""}` : ""}${roleObservations}${detectorFireSummary}`;
    // The TASK system prompt is assembled from independently bounded segments with no aggregate cap.
    // Sizing each one is the input an assembly budget and an explicit drop order need; the residual
    // covers the loop phase, control hints and latest-* lines that the template renders inline.
    const promptSegmentChars: Record<string, number> = {
      base: (event.systemPrompt || "").length,
      execution_surface: (executionSurface || "").length,
      unit_economics: (unitEconomics || "").length,
      self_view: selfViewBlock.length,
      continuity: renderedContinuity.length,
      inline_materials: inline.length,
      candidates: candidates.length,
      adapt_handoff: adaptHandoff.length,
      auto_active: autoActiveSummary.length,
      callable_index: index.length,
      needs_review: review.length,
      role_observations: roleObservations.length,
    };
    recordProcess({
      type: "task_prompt_assembly",
      total_chars: systemPrompt.length,
      segment_chars: promptSegmentChars,
      residual_chars: systemPrompt.length - Object.values(promptSegmentChars).reduce((sum, chars) => sum + chars, 0),
    });
    const completions = asyncJobCfg?.executionFacts ? jobManager?.drainUnreadCompleted(2) ?? [] : [];
    if (completions.length) recordProcess({ type: "job_feedback_delivered", via: "task_prompt", job_ids: completions.map(job => job.job_id) });
    const taskSystemPrompt = systemPrompt + formatJobCompletionNotice(completions);
    return freshBrief
      ? { systemPrompt: taskSystemPrompt, message: { customType: "decision_brief", content: decisionBrief, display: false } }
      : { systemPrompt: taskSystemPrompt };
  });
  const foldIntraEpisodeToolResults = (inputMessages: any[]) => {
    const toolIndices: number[] = [];
    for (let i = 0; i < inputMessages.length; i++) {
      if (inputMessages[i]?.role === "toolResult") toolIndices.push(i);
    }
    const cutoff = Math.max(0, toolIndices.length - intraFoldKeepRecent);
    const toolText = (msg: any) => typeof msg?.content === "string"
      ? msg.content
      : Array.isArray(msg?.content)
        ? msg.content.filter((part: any) => part?.type === "text" && typeof part.text === "string").map((part: any) => part.text).join("\n")
        : "";
    const foldKey = (msg: any, idx: number) =>
      typeof msg?.toolCallId === "string" && msg.toolCallId ? msg.toolCallId : `idx:${idx}`;
    const newlyEligible: Array<{ key: string; len: number }> = [];
    let newChars = 0;
    for (const idx of toolIndices.slice(0, cutoff)) {
      const msg = inputMessages[idx];
      const key = foldKey(msg, idx);
      if (foldedToolCallIds.has(key)) continue;
      const len = toolText(msg).length;
      if (len > intraFoldMinChars) {
        newlyEligible.push({ key, len });
        newChars += len;
      }
    }
    const batchTriggered = newChars >= intraFoldBatchChars || newlyEligible.length >= 4;
    const newlyFoldedKeys = new Set<string>();
    if (batchTriggered) {
      for (const item of newlyEligible) {
        foldedToolCallIds.add(item.key);
        newlyFoldedKeys.add(item.key);
      }
    }
    if (foldedToolCallIds.size === 0) return { messages: inputMessages, changed: false };
    let changed = false;
    let batchRemovedChars = 0;
    const newlyFoldedRefs: string[] = [];
    const foldedMessages = inputMessages.map((msg, idx) => {
      if (msg?.role !== "toolResult") return msg;
      const key = foldKey(msg, idx);
      if (!foldedToolCallIds.has(key)) return msg;
      const full = toolText(msg);
      if (full.length <= intraFoldMinChars) return msg;
      let refNote = "";
      try {
        const saved = persistFoldedArtifact(key, String(msg.toolName ?? "tool"), full);
        refNote = `; ref=${saved.ref}; call read_folded_output(ref="${saved.ref}", offset=0, max_chars=4000) to recover`;
        if (newlyFoldedKeys.has(key)) newlyFoldedRefs.push(saved.ref);
      } catch {
        refNote = "; re-read file or re-run if full text needed";
      }
      const head = full.slice(0, 300);
      const tail = full.slice(-400);
      const removed = Math.max(0, full.length - head.length - tail.length);
      if (newlyFoldedKeys.has(key)) batchRemovedChars += removed;
      const foldedText = `${head}\n... [folded ${removed} chars of older ${String(msg.toolName ?? "tool")} output (${full.length} chars total)${refNote}] ...\n${tail}`;
      changed = true;
      if (typeof msg.content === "string") return { ...msg, content: foldedText };
      const nonText = Array.isArray(msg.content) ? msg.content.filter((part: any) => part?.type !== "text") : [];
      return { ...msg, content: [{ type: "text", text: foldedText }, ...nonText] };
    });
    if (batchTriggered && newlyEligible.length > 0) {
      recordProcess({
        type: "intra_episode_tool_fold",
        folded_count: newlyEligible.length,
        removed_chars: batchRemovedChars,
        total_folded_ids: foldedToolCallIds.size,
        ...(newlyFoldedRefs.length > 0 ? { refs: newlyFoldedRefs } : {}),
      });
    }
    return { messages: foldedMessages, changed };
  };
  pi.on("context", event => {
    if (activeAdaptTurn) {
      const marker = activeAdaptTurn.userPrompt;
      const idx = event.messages.findLastIndex(message => message.role === "user" &&
        (typeof message.content === "string" ? message.content === marker
          : Array.isArray(message.content) && message.content.some(part =>
            part.type === "text" && part.text === marker)));
      const adaptSource = idx > 0 ? event.messages.slice(idx) : event.messages;
      const folded = intraFoldEnabled ? foldIntraEpisodeToolResults(adaptSource) : { messages: adaptSource, changed: false };
      return (idx > 0 || folded.changed) ? { messages: folded.messages } : undefined;
    }
    // Only trim at a known public episode boundary. The current query contains the
    // last feedback; the episode index and component evidence remain in the system prompt.
    const settled = episodes.list().at(-1);
    const currentQuery = settled && lastTaskSequence > settled.receiptSequence
      ? event.messages.findLastIndex(message => message.role === "user" &&
          (typeof message.content === "string" ? message.content.includes(options.queryMarker)
            : Array.isArray(message.content) && message.content.some(part =>
              part.type === "text" && part.text.includes(options.queryMarker)))) : -1;
    const source = currentQuery > 0 ? event.messages.slice(currentQuery) : event.messages;
    if (currentQuery > 0) recordProcess({ type: "episode_context_fold", before: event.messages.length,
      after: source.length, settled_receipt: settled?.receiptSequence });
    const folded = intraFoldEnabled ? foldIntraEpisodeToolResults(source) : { messages: source, changed: false };
    if (!projectionEnabled) return (currentQuery > 0 || folded.changed) ? { messages: folded.messages } : undefined;
    const messages = folded.messages.map(message => {
      const details = message.role === "toolResult" && message.details && typeof message.details === "object"
        && !Array.isArray(message.details) ? message.details : {};
      return message.role === "toolResult" && settledToolCalls.has(message.toolCallId)
        && !message.isError && !("error" in details && details.error)
        && !("environment_error" in details && details.environment_error)
        ? { ...message, details: { ...details, acted: { executed: 1 } } } : message;
    });
    const projected = projection.project(messages, projectionThreshold);
    if (projected.removedChars) writeFileSync(resolve(root, "projection.jsonl"),
      JSON.stringify({ cycle, removed_chars: projected.removedChars }) + "\n", { flag: "a" });
    return { messages: projected.messages };
  });


  const resolveWorkFile = (path: string) => {
    if (typeof path !== "string" || !path || path.includes("\0")) throw new Error("path must be a non-empty work file path");
    const target = resolve(workRoot, path);
    if (target !== workRoot && !target.startsWith(workRoot + sep)) throw new Error("path must stay inside work/");
    if (basename(target).startsWith(".")) throw new Error("hidden work files are not supported");
    return target;
  };

  const workFiles = () => {
    const files: string[] = [];
    const visit = (directory: string) => {
      if (!existsSync(directory)) return;
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const target = resolve(directory, entry.name);
        if (entry.isDirectory()) visit(target);
        else if (entry.isFile() && target.endsWith(".md")) files.push(relative(workRoot, target).replace(/\\/g, "/"));
      }
    };
    visit(workRoot);
    return files.sort();
  };

  pi.registerTool({
    name: "read_folded_output",
    label: "read_folded_output",
    description: "Recover full text of a folded or spilled tool output stored in this run by its opaque ref (paginated via offset/max_chars <= 8000).",
    executionMode: "sequential",
    parameters: Type.Object({
      ref: Type.String(),
      offset: Type.Optional(Type.Number()),
      max_chars: Type.Optional(Type.Number()),
    }, { additionalProperties: false }),
    execute: async (_id: string, args: any) => {
      try { return result(readFoldedArtifact(args.ref, args.offset, args.max_chars)); }
      catch (error) { return result(String(error), true); }
    },
  });

  if (jobManager) {
    pi.registerTool({
      name: "start_job",
      label: "start_job",
      description: `Start a managed background shell job instead of using nohup/sleep. Returns job_id and log_ref immediately (max_concurrent=${jobManager.maxConcurrentJobs}${asyncJobCfg?.executionFacts ? `, default_wall_s=${jobManager.defaultJobWallSeconds}, configured_max_wall_s=${jobManager.maxJobWallSeconds}; effective limit also respects remaining run time` : ""}, logs readable via read_folded_output). On completion a small JSON result is persisted and exposed as result_ref (readable via read_folded_output); optional checkpoint_ref/resumed_from record lineage only. Auto-canceled when submitting.`,
      executionMode: "sequential",
      parameters: Type.Object({
        command: Type.String(),
        label: Type.Optional(Type.String()),
        max_wall_s: Type.Optional(Type.Number()),
        cwd: Type.Optional(Type.String()),
        checkpoint_ref: Type.Optional(Type.String()),
        resumed_from: Type.Optional(Type.String()),
      }, { additionalProperties: false }),
      execute: async (_id: string, args: any) => {
        try {
          recordProcess({
            type: "job_audit",
            command: String(args.command ?? ""),
            label: typeof args.label === "string" ? args.label : null,
            mentions_denied_path: commandMentionsDeny(args.command),
          });
          const summary = jobManager.startJob({
            command: args.command,
            label: args.label,
            max_wall_s: args.max_wall_s,
            cwd: args.cwd,
            unitId: system.continuity.snapshot().unitId,
            checkpoint_ref: typeof args.checkpoint_ref === "string" ? args.checkpoint_ref : undefined,
            resumed_from: typeof args.resumed_from === "string" ? args.resumed_from : undefined,
          });
          return result(summary);
        } catch (error) {
          return result(String(error), true);
        }
      },
    });
    pi.registerTool({
      name: "wait_job",
      label: "wait_job",
      description: `Wait up to ${jobManager.maxWaitSeconds}s for one or more background jobs to finish (timeout returns state="running" without killing the job).`,
      executionMode: "sequential",
      parameters: Type.Object({
        job_ids: Type.Optional(Type.Array(Type.String())),
        timeout_s: Type.Optional(Type.Number()),
      }, { additionalProperties: false }),
      execute: async (_id: string, args: any) => {
        try {
          const outcome = await jobManager.waitJobs({
            job_ids: args.job_ids,
            timeout_s: args.timeout_s,
          });
          if (outcome.timed_out_wait && outcome.new_bytes_total === 0) {
            consecutiveIdleJobWaits++;
          } else {
            consecutiveIdleJobWaits = 0;
          }
          const shellIsLocalVerify = localVerificationTools.some(t => t === "bash" || t === "powershell");
          const newlyVerifiedJobs = shellIsLocalVerify
            ? outcome.completed_now.filter(job => job.state === "succeeded" && !verifiedJobIdsThisUnit.has(job.job_id))
            : [];
          if (newlyVerifiedJobs.length > 0) {
            for (const job of newlyVerifiedJobs) verifiedJobIdsThisUnit.add(job.job_id);
            unitHadCleanLocalVerify = true;
            system.control.afterToolCall(
              { name: "wait_job", op: "wait_job", args: { completed: true }, isLocalVerification: true },
              { ok: true },
            );
          }
          const payload = consecutiveIdleJobWaits >= maxConsecutiveIdleWaits
            ? {
              ...outcome,
              idle_wait_warning: `${consecutiveIdleJobWaits} consecutive wait_job calls returned no new output; inspect progress or consider cancel_job to free CPU and turn budget.`,
            }
            : outcome;
          return result(payload);
        } catch (error) {
          return result(String(error), true);
        }
      },
    });
    pi.registerTool({
      name: "get_job",
      label: "get_job",
      description: "Non-blocking status check for one managed background job (with tail_lines) or all jobs when job_id is omitted.",
      executionMode: "sequential",
      parameters: Type.Object({
        job_id: Type.Optional(Type.String()),
        tail_lines: Type.Optional(Type.Number()),
      }, { additionalProperties: false }),
      execute: async (_id: string, args: any) => {
        try {
          const info = jobManager.getJob({
            job_id: args.job_id,
            tail_lines: args.tail_lines,
          });
          const shellIsLocalVerify = localVerificationTools.some(t => t === "bash" || t === "powershell");
          if (shellIsLocalVerify && info.job?.state === "succeeded" && !verifiedJobIdsThisUnit.has(info.job.job_id)) {
            verifiedJobIdsThisUnit.add(info.job.job_id);
            unitHadCleanLocalVerify = true;
            system.control.afterToolCall(
              { name: "get_job", op: "get_job", args: { job_id: info.job.job_id }, isLocalVerification: true },
              { ok: true },
            );
          }
          return result(info);
        } catch (error) {
          return result(String(error), true);
        }
      },
    });
    pi.registerTool({
      name: "cancel_job",
      label: "cancel_job",
      description: "Terminate a managed background job and its process tree, immediately freeing its concurrency slot and CPU.",
      executionMode: "sequential",
      parameters: Type.Object({
        job_id: Type.String(),
        reason: Type.Optional(Type.String()),
      }, { additionalProperties: false }),
      execute: async (_id: string, args: any) => {
        try {
          return result(jobManager.cancelJob(args.job_id, args.reason));
        } catch (error) {
          return result(String(error), true);
        }
      },
    });
  }

  if (workspacePolicy?.enableWorkTool !== false) pi.registerTool({
    name: "work",
    label: "work",
    description: "Manage your rollout-local cognitive workspace. Use list/read/write/delete for Markdown files under work/. This material survives later task instances in this rollout and is cleared on reset. No files are loaded from the benchmark checkout.",
    executionMode: "sequential",
    parameters: Type.Object({
      op: Type.String({ enum: ["list", "read", "write", "delete"] }),
      path: Type.Optional(Type.String()),
      content: Type.Optional(Type.String()),
    }, { additionalProperties: false }),
    execute: async (_id: string, args: any) => {
      if (args.op === "list") return result({ files: workFiles() });
      const path = resolveWorkFile(args.path);
      if (!path.endsWith(".md")) throw new Error("work files must use the .md extension");
      if (args.op === "read") {
        if (!existsSync(path)) throw new Error("work file not found");
        return result(readFileSync(path, "utf8"));
      }
      if (args.op === "delete") {
        if (!existsSync(path)) throw new Error("work file not found");
        unlinkSync(path);
        return result(`Deleted work/${relative(workRoot, path).replace(/\\/g, "/")}`);
      }
      if (args.op !== "write" || typeof args.content !== "string") throw new Error("write needs string content");
      if (Buffer.byteLength(args.content, "utf8") > FILE_LIMIT) throw new Error(`one work file is limited to ${FILE_LIMIT} bytes`);
      const total = workFiles().reduce((sum, name) => sum + statSync(resolveWorkFile(name)).size, 0);
      const previous = existsSync(path) ? statSync(path).size : 0;
      if (total - previous + Buffer.byteLength(args.content, "utf8") > WORK_LIMIT) throw new Error(`work/ is limited to ${WORK_LIMIT} bytes`);
      mkdirSync(resolve(path, ".."), { recursive: true });
      writeFileSync(path, args.content, "utf8");
      return result(`Saved work/${relative(workRoot, path).replace(/\\/g, "/")}`);
    },
  });

  pi.registerTool({
    name: options.submission.name,
    label: options.submission.name,
    description: options.submission.description
      ?? "Submit exactly one structured action matching the current task response schema. The task environment executes and scores it. Local verification with python should come first; pass allow_retest=true only to re-check evaluation noise.",
    executionMode: "sequential",
    parameters: options.submission.parameters
      ?? Type.Object({ action: Type.Record(Type.String(), Type.Any()) }, { additionalProperties: false }),
    execute: async (toolCallId: string, rawArgs: any) => {
      if (pendingAction) throw new Error("previous action is awaiting a benchmark receipt");
      const args = rawArgs && typeof rawArgs === "object" ? rawArgs : {};
      let action: Record<string, unknown> = (args.action && typeof args.action === "object" && !Array.isArray(args.action))
        ? args.action as Record<string, unknown> : args;
      let artifactSha256: string | undefined;
      let equivalenceKey: string | undefined;
      let reuseInputVersion: string | number | undefined;
      let reuseParams: unknown;
      let reuseSeed: string | number | undefined;
      let reuseEnvVersion: string | undefined;
      let reuseEvaluatorVersion: string | undefined;
      let reuseScope: string | undefined;
      let allowRetest = args.allow_retest === true;
      let preflightArgs: Record<string, unknown> = { task: lastTask, draft: action, sequence: syncedSequence };
      let prepDetails: Record<string, unknown> = {};
      if (options.submission.prepareSubmission) {
        let prepared: PiSubmissionPrepResult;
        try {
          prepared = await options.submission.prepareSubmission(args, { syncedSequence, lastTask: lastTask as Record<string, unknown> });
        } catch (error) {
          return result(`submission preparation failed: ${String(error)}`, true);
        }
        if (!prepared.ok) return result((prepared as { ok: false; error: string }).error, true);
        action = prepared.action;
        artifactSha256 = prepared.artifactSha256 ?? prepared.artifactHash;
        const rawEquivalenceKey = prepared.equivalenceKey ?? prepared.equivalence_key;
        equivalenceKey = typeof rawEquivalenceKey === "string" && rawEquivalenceKey.trim()
          ? rawEquivalenceKey.trim() : undefined;
        reuseInputVersion = prepared.inputVersion ?? prepared.input_version;
        reuseParams = prepared.params;
        reuseSeed = prepared.seed;
        reuseEnvVersion = prepared.envVersion ?? prepared.env_version;
        reuseEvaluatorVersion = prepared.evaluatorVersion ?? prepared.evaluator_version;
        reuseScope = typeof prepared.scope === "string" && prepared.scope.trim() ? prepared.scope.trim() : undefined;
        if (prepared.allowRetest === true) allowRetest = true;
        if (prepared.preflightArgs) preflightArgs = prepared.preflightArgs;
        if (prepared.details) prepDetails = prepared.details;
      }
      const executionIdentity = executionIdentityOf({ artifactHash: artifactSha256, equivalenceKey });
      const reuseActive = Boolean(executionIdentity && (equivalenceKey
        || reuseInputVersion !== undefined || reuseParams !== undefined || reuseSeed !== undefined
        || reuseEnvVersion !== undefined || reuseEvaluatorVersion !== undefined || reuseScope !== undefined));
      const reuseKey = reuseActive && executionIdentity
        ? reuseKeyOf({
          executionIdentity,
          inputVersion: reuseInputVersion,
          params: reuseParams,
          seed: reuseSeed,
          envVersion: reuseEnvVersion,
          evaluatorVersion: reuseEvaluatorVersion,
          scope: reuseScope,
        })
        : undefined;
      const reuseLookup = reuseKey ? readReuseEntry(harnessCacheDir, reuseKey) : undefined;
      const reuseHit = Boolean(reuseLookup?.hit);
      const reuseResultReference = reuseLookup?.result_ref ?? (reuseKey ? reuseResultRef(reuseKey) : undefined);
      const hashInfo = options.submission.getEvaluatedHashes?.() ?? { evaluated: {} as Record<string, string>, retested: [] as readonly string[] };
      const executionIdentitiesForGate: Record<string, string> = {};
      for (const [id, ref] of Object.entries(hashInfo.evaluatedIdentities ?? {})) executionIdentitiesForGate[id] = String(ref);
      for (const [id, ref] of Object.entries(hashInfo.evaluated_identities ?? {})) executionIdentitiesForGate[id] = String(ref);
      for (const [id, ref] of Object.entries(hashInfo.evaluatedExecutionIdentities ?? {})) executionIdentitiesForGate[id] = String(ref);
      for (const [id, record] of evaluatedExecutionIdentities) {
        if (!(id in executionIdentitiesForGate)) executionIdentitiesForGate[id] = record.ref;
      }
      const submissionGate = system.control.beforeToolCall({
        name: options.submission.name,
        op: "submit",
        isSubmission: true,
        ...(artifactSha256 ? { artifactSha256 } : {}),
        ...(executionIdentity ? { executionIdentity } : {}),
        ...(options.submission.getEvaluatedHashes || artifactSha256 ? { evaluatedArtifactHashes: hashInfo.evaluated } : {}),
        ...(Object.keys(executionIdentitiesForGate).length ? { evaluatedExecutionIdentities: executionIdentitiesForGate } : {}),
        ...(hashInfo.retested?.length ? { retestedArtifactHashes: hashInfo.retested } : {}),
        allowDuplicateRetest: allowRetest,
      });
      if (submissionGate.action === "block") {
        if (submissionGate.reason === "duplicate_submission") {
          const duplicateKind = submissionGate.duplicateKind ?? "duplicate:byte";
          duplicateBlocksThisUnit++;
          recordProcess({
            type: "duplicate_submission_blocked",
            duplicate_of: submissionGate.duplicateOf ?? null,
            duplicate_kind: duplicateKind,
            attempt: duplicateBlocksThisUnit,
            ...(artifactSha256 ? { sha256: artifactSha256 } : {}),
            ...(executionIdentity ? { execution_identity: executionIdentity } : {}),
            ...(reuseKey ? { reuse_key: reuseKey } : {}),
          });
          const unitLimit = effectiveMaxToolCalls();
          let recoveryHint = "";
          if (unitLimit !== undefined && toolCallsThisUnit >= unitLimit && graceWriteCalls >= 2 && duplicateBlocksThisUnit === 1) {
            graceWriteCalls = 1;
            recoveryHint = " One recovery write/edit slot has been unlocked so you can modify the target file before resubmitting.";
          }
          const breakerNote = duplicateBlocksThisUnit >= 2
            ? ` [duplicate_breaker: blocked ${duplicateBlocksThisUnit}x in this unit; do not retry submit_candidate without changing target file bytes]`
            : "";
          return result(
            `duplicate_submission [${duplicateKind}]: candidate bytes match already-evaluated artifact (${submissionGate.duplicateOf ?? "previous"}). `
            + `Your edit did not change the target file; edit the target file first or pass allow_retest=true.${recoveryHint}${breakerNote}`,
            true,
            { duplicate_kind: duplicateKind, ...(submissionGate.duplicateOf ? { duplicate_of: submissionGate.duplicateOf } : {}),
              ...(artifactSha256 ? { sha256: artifactSha256 } : {}), ...(executionIdentity ? { execution_identity: executionIdentity } : {}) },
          );
        }
        recordControlConsumption("verifyBeforeSubmit", true, true);
        return result(submissionGate.reason ?? "verifyBeforeSubmit control requires local verification (bash/powershell) before submission", true);
      }
      let duplicateKind: "duplicate:byte" | "duplicate:semantic" | undefined = submissionGate.action === "allow"
        ? submissionGate.duplicateKind : undefined;
      let duplicateOf = submissionGate.action === "allow" ? submissionGate.duplicateOf : undefined;
      if (!duplicateKind && reuseHit && equivalenceKey && reuseLookup?.hit) {
        duplicateKind = "duplicate:semantic";
        duplicateOf = (typeof reuseLookup.entry?.meta?.action_id === "string" ? reuseLookup.entry.meta.action_id : undefined)
          ?? reuseLookup.entry?.artifact_hash ?? reuseResultReference;
      }
      if (reuseActive || duplicateKind) {
        recordProcess({
          type: "computation_reuse",
          boundary: "adapter_evaluator",
          ...(reuseKey ? { reuse_key: reuseKey } : {}),
          ...(executionIdentity ? { execution_identity: executionIdentity } : {}),
          ...(equivalenceKey ? { equivalence_key: equivalenceKey } : {}),
          artifact_hash: artifactSha256 ?? null,
          reuse_hit: reuseHit,
          ...(reuseHit && reuseResultReference ? { result_ref: reuseResultReference } : {}),
          ...(reuseHit && typeof reuseLookup?.entry?.meta?.action_id === "string" ? { reused_from: reuseLookup.entry.meta.action_id } : {}),
          ...(duplicateKind ? { duplicate_kind: duplicateKind, duplicate_of: duplicateOf ?? null } : {}),
        });
      }
      if (duplicateKind === "duplicate:semantic") {
        recordProcess({
          type: "duplicate_submission_semantic",
          duplicate_kind: duplicateKind,
          duplicate_of: duplicateOf ?? null,
          ...(artifactSha256 ? { sha256: artifactSha256 } : {}),
          ...(executionIdentity ? { execution_identity: executionIdentity } : {}),
          ...(reuseKey ? { reuse_key: reuseKey } : {}),
          reuse_hit: reuseHit,
        });
      }
      const reuseDetails = (reuseActive || duplicateKind) ? {
        ...(reuseKey ? { reuse_key: reuseKey } : {}),
        ...(executionIdentity ? { execution_identity: executionIdentity } : {}),
        ...(equivalenceKey ? { equivalence_key: equivalenceKey } : {}),
        ...(artifactSha256 ? { artifact_hash: artifactSha256 } : {}),
        reuse_hit: reuseHit,
        ...(reuseHit && reuseResultReference ? { result_ref: reuseResultReference } : {}),
        ...(reuseHit && typeof reuseLookup?.entry?.meta?.action_id === "string" ? { reused_from: reuseLookup.entry.meta.action_id } : {}),
        ...(duplicateKind ? { duplicate_kind: duplicateKind, duplicate_of: duplicateOf ?? null } : {}),
      } : {};
      const guards = [...components.list("tool").filter(item => (roleOf(item) === "preflight" || roleOf(item) === "invariant") && eligible(item) && item.status !== "probation" && toolSelected(item)),
        ...(activePolicy?.guards?.preflightTools ?? []).map(ref => components.read(ref.kind, ref.name, ref.version))];
      if (!autoBindEnabled) {
        if (guards.length > 0) recordProcess({ type: "auto_binding_skipped", hook: "preflight", count: guards.length });
      } else {
      if (guards.length && !prime[0]) return result("preflight requires P1", true);
      const currentTargetSha = primaryProtectedTargetSha();
      const guardArgs: Record<string, unknown> = {
        ...preflightArgs,
        ...(artifactSha256 ? { sha256: artifactSha256 } : {}),
        ...(currentTargetSha ? { target_sha256: currentTargetSha } : {}),
        unit_executions: [...unitToolExecutions],
      };
      for (const guard of [...new Map(guards.map(item => [`${item.kind}/${item.name}@v${item.version}:${item.hash}`, item])).values()]) {
        const current = components.current("tool", guard.name);
        if (!eligible(current) || current.version !== guard.version || current.hash !== guard.hash || !toolSelected(guard))
          return result("preflight tool is not available under the active policy", true);
        const guardResult = !kernelEnabled()
          ? await pythonSubprocessInvoke(guard.name, guard.body, guardArgs)
          : (await python.run({ invoke: { name: guard.name, source: guard.body, args: guardArgs } },
            async () => ({ error: "host access is disabled during preflight" }))).result;
        const output = guardResult.value as { ok?: boolean; reason?: string; error?: string } | undefined;
        const valid = !guardResult.error && output?.ok === true;
        // A preflight that crashes/times out is a preflight failure, not a candidate
        // rejection: say so explicitly so the author knows to revise or retire it.
        const guardFailure = guardResult.error
          ? `preflight_error (candidate not evaluated; revise or retire preflight ${guard.name}): ${String(guardResult.error).slice(0, 300)}`
          : String(output?.reason ?? output?.error ?? "preflight rejected");
        system.append([{ unitId: system.continuity.snapshot().unitId, actor: "system", kind: "bound_use",
          payload: { component: guard, ok: !guardResult.error, via: "precheck", automatic: true, standing: true, trigger: "automatic", invoked: true, invocation_mode: "automatic", intervened: !valid, action_producing: !valid, output, error: guardResult.error } },
          { unitId: system.continuity.snapshot().unitId, actor: "system", kind: "receipt", provenance: "agent_precheck", payload: { component: guard, valid } }]);
        components.recordInvocation("tool", guard.name, cycle, cycle, { ok: valid, action_producing: !valid, witness: guardFailure });
        if (!valid) return result(guardFailure, true);
      }
      if (prime[2]) {
        const activeWf = system.activeWorkflow();
        if (activeWf.component) {
          try {
            const wfBefore = await system.runWorkflow("beforeSubmit", {
              optional: true,
              signals: signalsForWorkflow(),
              incubations: incubationsForWorkflow(),
              policyState: policyStateForWorkflow(),
              candidate: guardArgs,
              requestId: `beforeSubmit:${lastTaskSequence}:${toolCallId}`,
              timeoutMs: 60_000,
              handlers: {
                remember: rememberPolicyState,
                runTool: async ({ name, args }) => {
                  const tool = components.current("tool", name);
                  if (!eligible(tool) || !tool) return { ok: false, error: `tool unavailable: ${name}` };
                  const checked = !kernelEnabled()
                    ? await pythonSubprocessInvoke(tool.name, tool.body, args)
                    : (await python.run({ invoke: { name: tool.name, source: tool.body, args } },
                      async () => ({ error: "host access disabled during workflow beforeSubmit" }))).result;
                  const errText = checked.error ? String(checked.error) : "";
                  components.recordInvocation("tool", tool.name, cycle, cycle, { ok: !errText, action_producing: false, witness: errText });
                  recordBoundUse(tool, !errText, {
                    via: "workflow_before_submit",
                    automatic: true,
                    intervened: false,
                    ...(errText ? { error: errText.slice(0, 300) } : {}),
                  });
                  return errText ? { ok: false, error: errText } : { ok: true, value: checked.value };
                },
                runAgent: async (opts, signal) => {
                  if (!prime[3]) return { ok: false, error: "consult requires P4" };
                  try {
                    const ans = await consult(opts.name, opts.question, signal, consultContext, {
                      memories: opts.memories, skills: opts.skills, tools: opts.tools,
                    }, opts.readonlyVerify, opts.isolatedWorkdir, opts.seedFiles, "workflow_beforeSubmit");
                    return { ok: true, value: ans !== null && typeof ans === "object" ? ans : { answer: ans } };
                  } catch (err) {
                    return { ok: false, error: String(err) };
                  }
                },
                evolve: async (evolveOpts?: { trigger?: unknown; focus?: unknown }) => {
                  const defaultEvoNow = options.defaultEvolution ?? adapterDefaultEvolution().evolution;
                  if (!options.evolutionEnabled || defaultEvoNow?.lockPeriodic) {
                    return { ok: false, error: "evolution scheduling is disabled or locked to periodic cadence" };
                  }
                  const trigger = typeof evolveOpts?.trigger === "string" && evolveOpts.trigger.trim() ? evolveOpts.trigger.trim() : "workflow_before_submit";
                  const focus = Array.isArray(evolveOpts?.focus)
                    ? evolveOpts.focus.map(item => String(item).trim()).filter(Boolean)
                    : undefined;
                  taskEvolutionRequest = { sequence: syncedSequence, reason: trigger, ...(focus?.length ? { focus } : {}) };
                  return { ok: true, value: { scheduled: true, deferred_to_settle: true } };
                },
              },
            });
            if (!wfBefore.skipped) {
              const out = wfBefore.value as { ok?: boolean; reason?: string; feedback?: unknown } | undefined;
              const rejected = out?.ok === false;
              const requestId = `beforeSubmit:${lastTaskSequence}:${toolCallId}`;
              beforeSubmitCalls.add(requestId);
              system.append([{
                requestId,
                unitId: system.continuity.snapshot().unitId,
                actor: "system",
                kind: "bound_use",
                payload: {
                  component: activeWf.component,
                  ok: true,
                  via: "workflow_before_submit",
                  automatic: true,
                  trigger: "automatic",
                  invoked: true,
                  invocation_mode: "automatic",
                  intervened: rejected,
                   changed_action: rejected,
                  ...(rejected ? { action_producing: true } : {}),
                  ops: wfBefore.ops.length,
                },
              }]);
              if (rejected) {
                const msg = String(out?.reason ?? (out?.feedback !== undefined ? JSON.stringify(out.feedback) : "workflow beforeSubmit rejected"));
                return result(msg, true);
              }
            }
          } catch (error) {
            const errMsg = String(error);
            recordProcess({ type: "orchestration_error", entrypoint: "beforeSubmit", component: activeWf.component.name, error: errMsg });
            return result(`beforeSubmit_error (revise or retire workflow ${activeWf.component.name}): ${errMsg.slice(0, 300)}`, true);
          }
        }
      }
      }
      await runRole("checker", { task: lastTask, draft: action, sequence: syncedSequence, run_facts: runFacts() }, syncedSequence);
      jobManager?.cancelAllRunning("unit_submitted");
      const linkedPin = readPinnedExperiment();
      const linkedProposal = linkedPin ? (linkedPin.proposal_id ?? proposalIdForPin(linkedPin.id)) : undefined;
      pendingAction = { id: `action-${++proposalSequence}`, cycle, toolCallId, ...(linkedProposal ? { proposal_id: linkedProposal } : {}) };
      completedActions.set(toolCallId, pendingAction);
      const submittedSha = artifactSha256
        ?? (typeof action.code === "string"
          ? createHash("sha256").update(action.code, "utf8").digest("hex")
          : typeof action.answer === "string"
            ? createHash("sha256").update(action.answer, "utf8").digest("hex")
            : undefined);
      const isolatedOrigin = submittedSha ? isolatedArtifactsBySha.get(submittedSha) : undefined;
      if (isolatedOrigin && submittedSha) {
        recordProcess({
          type: "submission_from_isolated",
          action_id: pendingAction.id,
          call_id: toolCallId,
          sha256: submittedSha,
          isolated_dir: isolatedOrigin.isolated_dir,
          path: isolatedOrigin.path,
          origin_input_sequence: isolatedOrigin.input_sequence,
        });
      }
      submissionReuseById.set(pendingAction.id, {
        ...(artifactSha256 ? { artifactHash: artifactSha256 } : {}),
        ...(isolatedOrigin ? { fromIsolated: isolatedOrigin } : {}),
        ...(equivalenceKey ? { equivalenceKey } : {}),
        ...(executionIdentity ? { executionIdentity } : {}),
        ...(reuseKey ? { reuseKey } : {}),
        reuseActive,
        ...(reuseInputVersion !== undefined ? { inputVersion: reuseInputVersion } : {}),
        ...(reuseParams !== undefined ? { params: reuseParams } : {}),
        ...(reuseSeed !== undefined ? { seed: reuseSeed } : {}),
        ...(reuseEnvVersion !== undefined ? { envVersion: reuseEnvVersion } : {}),
        ...(reuseEvaluatorVersion !== undefined ? { evaluatorVersion: reuseEvaluatorVersion } : {}),
        ...(reuseScope !== undefined ? { scope: reuseScope } : {}),
        ...(linkedProposal ? { proposalId: linkedProposal } : {}),
      });
      if (linkedProposal) {
        if (linkedPin && linkedPin.proposal_id === undefined) writePinnedExperiment({ ...linkedPin, proposal_id: linkedProposal });
        actionProposalLinks.set(pendingAction.id, linkedProposal);
        const proposal = readProposalsSafe().find(item => item.id === linkedProposal);
        if (proposal) {
          transitionProposalWith(linkedProposal, {
            linked_submissions: [...(proposal.linked_submissions ?? []), { action_id: pendingAction.id, call_id: toolCallId, sequence: syncedSequence }].slice(-8),
          });
        }
        recordProcess({
          type: "proposal_linked_submission",
          proposal_id: linkedProposal,
          id: linkedProposal,
          action_id: pendingAction.id,
          call_id: toolCallId,
          ...(linkedPin ? { experiment_id: linkedPin.id } : {}),
        });
      }
      toolCallsThisUnit = 0;
      jobWaitCallsThisUnit = 0;
      consecutiveIdleJobWaits = 0;
      verifiedJobIdsThisUnit.clear();
      graceWriteCalls = 0;
      graceVerifyCalls = 0;
      duplicateBlocksThisUnit = 0;
      nestedCallsThisUnit = 0;
      consultCallsThisUnit.count = 0;
      return { content: [{ type: "text", text: "Response submitted. Wait for the next task query and its feedback." }],
        details: { [options.submission.detailsKey]: action, ...prepDetails, action_id: pendingAction.id, acted: { proposed: true }, ...(linkedProposal ? { proposal_id: linkedProposal } : {}), ...reuseDetails },
        evidence: { arc_action_boundary: true }, terminate: true };
    },
  });
}
