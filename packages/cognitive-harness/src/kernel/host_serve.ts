import { createSelfEvolutionSystem } from "./kernel_runtime.ts";
import { settlementOf } from "./unit_settlement.ts";
import { DIAGNOSTIC_LENSES, renderDiagnosticSummary, renderFocusedDiagnostics } from "./diagnostic_snapshot.ts";
import type { DomainAdapter } from "./domain_adapter.ts";
import type { EvidenceRecord } from "../layered_cognitive_core.ts";
import type { EffectivePolicy, Json, EvolutionControl } from "../layered_orchestration_contract.ts";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import * as http from "node:http";
import * as https from "node:https";
import { spawnSync } from "node:child_process";
import { createInterface } from "node:readline";
import { basename, join } from "node:path";
import { tmpdir } from "node:os";
import { LayeredComponents, admitSkill, type Component, type Kind, type VerifyRuleInput, type ProofResult } from "../arc_layered_components.ts";
import { compactSemanticHistory, selectCompactionCut, SEMANTIC_COMPACTION_PROMPT } from "../semantic_compaction.ts";
import { CAPABILITY_LAYERS, CARRIER_KINDS, defaultLayerForCarrier, isCapabilityLayer, renderCapabilityLayerGuide, resolveEvolutionLayer } from "../capability_model.ts";
import { actionContextStrip, settleEvidence } from "../layered_cognitive_core.ts";
import { projectServeHistory, type ServeMessage, type ServeProjectionState } from "./reasoning_projection.ts";
import { compactPriorMessages, extractWorkingTrace, type EpisodeWorkingTrace } from "./context_compiler.ts";
import { parseAgentStop, compileLoopGraph, effectiveLoopSpec, parseLoopSpec, type CompiledLoopGraph, type PassResult } from "../layered_loop.ts";
import { evaluateDomainPolicy, isExecutablePolicy } from "../domain_policy.ts";
import { POLICY_FORMAT, WORKFLOW_FORMAT, isInvariantRole, isSensorRole, isWorkflowSource, type ExactRef, type LoopView } from "../layered_orchestration_contract.ts";
import { renderWorldState } from "./world_state.ts";
import { EpisodeStore } from "../episodic_store.ts";
import { pageProcessEvidence, associateComponentOutcomes } from "../process_evidence.ts";
import { FactLedger } from "../fact_ledger.ts";
import { createWorkspaceKernel } from "./python_workspace.ts";
import { workspaceToolBindings } from "../workspace_tool_bridge.ts";
import { parseUnsupportedReasoningEffortError, resolveModelReasoningProfile, type ReasoningScope, type RuntimeReasoningOverride } from "./model_profiles.ts";
import { workflowBudgetMs } from "./workflow_runtime.ts";
import { formatMetadataSchemaHint, METADATA_FIELD_LIMITS } from "./evolution_gate.ts";

export type ServeRequest = {
  op: "propose" | "evolve" | "settle" | "refresh_policy" | "precheck";
  root: string;
  task: string;
  code?: string;
  history: string;
  candidate_evidence?: Record<string, unknown>;
  process_request_id?: string;
  feedback?: Record<string, unknown>;
  model: string;
  api_base: string;
  max_tokens: number | null;
  context_window_tokens?: number | null;
  reasoning_effort?: string;
  max_reasoning_chars?: number | null;
  json_response?: boolean;
  temperature?: number;
  timeout_ms?: number | null;
  stream_idle_timeout_ms?: number | null;
  retries?: number;
  retry_delay_ms?: number;
  reasoning_projection?: boolean;
  prime_p1?: boolean;
  prime_p2?: boolean;
  prime_p3?: boolean;
  prime_p4?: boolean;
  max_turns?: number;
  max_wall_ms?: number;
  remaining_model_calls?: number | null;
  max_consults_per_evolution?: number;
  allowed_evolution_layers?: string[];
  allowed_carriers?: Kind[];
  pass_result?: PassResult;
  allow_consult?: boolean;
  allow_agent_stop?: boolean;
  target_score?: number | null;
  precheck_tools?: string[];
  python_workspace?: boolean;
  python_wasi?: boolean;
  default_evolution?: EvolutionControl;
  review_available?: boolean;
  evaluated_artifact_hashes?: Record<string, string>;
  /** Bounded opt-in for an explicitly reasoned re-evaluation of an already eval
   *  uated artifact; reasonless duplicates stay blocked. */
  allow_artifact_retest?: boolean;
  /** Artifacts that already used their configured retest allowance. */
  retested_artifact_hashes?: string[];
  enforce_usage_for_revise?: "always" | "after_exposure" | "off";
  /** Opt in to non-advisory component trials: promotions/rollbacks and dormant marking take effect.
   *  Defaults to true (advisory-only) to preserve existing host behavior. */
  advisory_trials?: boolean;
  /** Bounded confirmation window for non-advisory trials (clamped 1..20); defaults to 2. */
  trial_window?: number;
  use_workflow?: boolean;
  /** Seeds the fixed method prior (L4 skill) once per run; pass false to run without it. */
  seed_method_skill?: boolean;
  model_failure?: { operation: string; error: string };
};
/** Upper bound on concurrently citable artifact refs; oldest citations expire first
 *  and an expired ref must fail closed instead of silently degrading to code submission. */
const MAX_ARTIFACT_REFS = 256;

export type ArtifactRefEntry = { sha256: string; bytes: number; firstTurn: number; code: string };

/** Host-owned, host-verifiable registry of submitted artifact bytes. Only the host mints
 *  refs (the model cannot forge one the registry would accept), and each ref stays
 *  immutable: the recorded sha256 can never be rewritten. */
export class ArtifactRefRegistry {
  private entries = new Map<string, ArtifactRefEntry>();
  private issued = 0;

  /** Mints a ref for exact candidate bytes; identical bytes return the same ref, so identity
   *  follows the bytes rather than the citation. The bytes are kept so a later ref-only citation
   *  can be materialized without the model re-transcribing the source. */
  issue(code: string, turn: number): { ref: string; sha256: string } {
    const sha256 = createHash("sha256").update(code, "utf8").digest("hex");
    for (const [existing, entry] of this.entries) {
      if (entry.sha256 === sha256) {
        this.entries.delete(existing);
        this.entries.set(existing, entry);
        return { ref: existing, sha256 };
      }
    }
    while (this.entries.size >= MAX_ARTIFACT_REFS) {
      const oldest = this.entries.keys().next().value as string;
      this.entries.delete(oldest);
    }
    this.issued++;
    const ref = `art_${sha256.slice(0, 12)}_${this.issued}`;
    this.entries.set(ref, { sha256, bytes: Buffer.byteLength(code, "utf8"), firstTurn: turn, code });
    return { ref, sha256 };
  }

  /** Resolves a citation or reports why it fails closed. `entry === undefined` means the
   *  ref resolved (citation recency refreshes so actively cited refs survive longer). */
  resolve(ref: unknown): { ref: string; entry: ArtifactRefEntry | undefined; error?: string } {
    if (typeof ref !== "string" || !ref.trim()) return { ref: String(ref ?? ""), entry: undefined, error: "artifact ref must be a non-empty string" };
    const entry = this.entries.get(ref);
    if (!entry) return { ref, entry: undefined, error: `unknown artifact ref ${ref}: it was never issued by the host or has expired; re-derive the artifact and submit it via code or a scratch file reference` };
    this.entries.delete(ref);
    this.entries.set(ref, entry);
    return { ref, entry };
  }
}

const artifactRefRegistries = new Map<string, ArtifactRefRegistry>();

/** Host-owned per-root registry. Refs are minted only here; models cite them. */
export function artifactRefRegistryFor(root: string): ArtifactRefRegistry {
  let registry = artifactRefRegistries.get(root);
  if (!registry) {
    while (artifactRefRegistries.size >= 16) {
      const oldest = artifactRefRegistries.keys().next().value as string;
      artifactRefRegistries.delete(oldest);
    }
    registry = new ArtifactRefRegistry();
    artifactRefRegistries.set(root, registry);
  }
  return registry;
}

/** Shape of a published consult outcome, shared by receipts, deferred diagnostics and tests. */
export type ConsultResult = {
  answer?: string;
  error?: string;
  trace_ref?: string;
  epistemic_status?: "empirically_verified" | "unverified_opinion";
  /** True only when the probe actually executed in the Python workspace; a probe request
   *  without a runnable verdict budget must never be misread as "probe ran". */
  probe_executed: boolean;
  probe_ref?: string;
  verification_receipt?: Record<string, unknown>;
  raw_preview?: string;
};
export type ReviewSchedule = { scheduled: boolean; due: boolean; source: string; matched_events: string[]; maxRounds: number };

/** One claim on the settle cycle's review schedule, built at one of the five write sites. */
export type ReviewIntent = {
  /** "agent_policy" | "events" | "periodic" | "in_task" | "workflow:x@vN" | "workflow:solveStep" | "review_continuation" | "action_exhausted" */
  source: string;
  scheduled: boolean;
  due: boolean;
  matched_events: string[];
  maxRounds: number;
  /** Settle cycle the intent belongs to; same (source, unitId) pairs are deduplicated. */
  unitId?: number;
  /** Terminal intents win outright: they reset the schedule instead of merging. */
  terminal?: boolean;
  /** Higher wins when several intents claim the cycle; equals merge. Default 0. */
  priority?: number;
  /** Explicit post-write state.reviewRoundsRemaining; default scheduled ? maxRounds : 0. */
  roundsRemaining?: number;
};

const REVIEW_INTENT_PRIORITY = {
  cadence: 10,
  workflowAfterSettle: 20,
  workflowSolveStep: 20,
  reviewContinuation: 30,
} as const;

/** Apply the winner's explicit roundsRemaining, or the default schedule rule. */
function reviewRoundsRemainingFor(winner: ReviewIntent, schedule: ReviewSchedule): number {
  return winner.roundsRemaining ?? (schedule.scheduled ? schedule.maxRounds : 0);
}

/**
 * Resolve one settle cycle's competing review intents into the single schedule
 * written to state.reviewSchedule. Terminal intents (action_exhausted) reset the
 * schedule outright; otherwise the highest priority wins outright, and intents
 * sharing the top priority merge (any/any/union/max, first-listed source).
 */
export function resolveReview(intents: ReviewIntent[]): ReviewSchedule {
  return resolveReviewOutcome(intents).schedule;
}

function resolveReviewOutcome(intents: ReviewIntent[]): { schedule: ReviewSchedule; roundsRemaining: number } {
  // One (source, unitId) pair may only claim a settle cycle once; later duplicates are dropped.
  const seen = new Set<string>();
  const unique: ReviewIntent[] = [];
  for (const intent of intents) {
    const key = `${intent.source}\u0000${intent.unitId ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(intent);
  }
  let winner: ReviewIntent | null = null;
  let schedule: ReviewSchedule;
  const terminal = unique.filter(intent => intent.terminal === true);
  if (terminal.length > 0) {
    winner = terminal[0];
    schedule = { scheduled: winner.scheduled, due: winner.due, source: winner.source, matched_events: winner.matched_events, maxRounds: winner.maxRounds };
  } else {
    const maxPriority = Math.max(...unique.map(intent => intent.priority ?? 0), 0);
    const top = unique.filter(intent => (intent.priority ?? 0) === maxPriority);
    if (top.length === 0) {
      schedule = { scheduled: false, due: false, source: "none", matched_events: [], maxRounds: 0 };
    } else if (top.length === 1) {
      winner = top[0];
      schedule = { scheduled: winner.scheduled, due: winner.due, source: winner.source, matched_events: winner.matched_events, maxRounds: winner.maxRounds };
    } else {
      // Same priority merge: any/any/union/max; source stays the first-listed intent's
      // (earliest construction in request order — keeps the result deterministic and
      // preserves the "first requester wins the label" reading of the old overwrite chain).
      winner = top[0];
      const matched = new Set<string>();
      for (const intent of top) for (const event of intent.matched_events) matched.add(event);
      schedule = {
        scheduled: top.some(intent => intent.scheduled),
        due: top.some(intent => intent.due),
        source: top[0].source,
        matched_events: [...matched],
        maxRounds: Math.max(...top.map(intent => intent.maxRounds)),
      };
    }
  }
  return { schedule, roundsRemaining: winner ? reviewRoundsRemainingFor(winner, schedule) : 0 };
}

function applyReviewSchedule(state: { reviewSchedule?: ReviewSchedule; reviewRoundsRemaining?: number }, intents: ReviewIntent[]): void {
  const outcome = resolveReviewOutcome(intents);
  state.reviewSchedule = outcome.schedule;
  state.reviewRoundsRemaining = outcome.roundsRemaining;
}

export type ServeHostOptions<Request extends ServeRequest = ServeRequest> = {
  adapter(request: Request): DomainAdapter;
  evidence(request: Request, improved: boolean): EvidenceRecord;
  domainFacts(request: Request, noProgress: number): Record<string, Json>;
  validateControls(controls: Record<string, Json>, effective: EffectivePolicy, request: Request): void;
  candidateFormat(request: Request): string;
  normalizeCandidate(request: Request, output: Record<string, unknown>): void;
  workspaceInstructions: string;
  policyInstructions?: string;
  latestFailure?(request: Request): unknown;
  additionalEvidence?(request: Request): Record<string, Array<Record<string, unknown>>>;
  checkerInputHint?(request: Request, name: string): string;
  baselineScore?(request: Request): number | undefined;
  proposeFacts?(request: Request): string | string[];
  wslDistro?: string;
};

const HOLLOW_LITERAL_SET = new Set(["{}", "[]", "null", "ok", "done", "success"]);
const HOLLOW_META_KEYS = new Set(["status", "ok", "reasoning_truncated", "done", "success", "empty", "truncated", "error"]);
const HOLLOW_TRIVIAL_VALUES = new Set(["", "ok", "done", "success", "true", "false", "null"]);

/** Single source of truth for the reasoning character cap (#16).
 *  Explicit `max_reasoning_chars` wins when it is a positive number;
 *  otherwise the safe per-operation defaults apply (evolve 20000, propose 48000).
 *  Both former hardcoded sites (:1326 cap selection, :1930 reasoning_budget_cap trace) call this. */
function reasoningCharCap(request: Pick<ServeRequest, "max_reasoning_chars" | "op">): number {
  if (typeof request.max_reasoning_chars === "number" && request.max_reasoning_chars > 0) {
    return request.max_reasoning_chars;
  }
  return request.op === "evolve" ? 20000 : 48000;
}

/** Structured budget-exhaustion error (#17): the human message stays byte-identical
 *  (consumers and tests match the string), while `error.budget` names which budget
 *  ran out: "model_calls" | "wall" | "local_actions" | "total". */
function budgetExhaustedError(budget: "model_calls" | "wall" | "local_actions" | "total", message: string): Error {
  const error = new Error(message) as Error & { budget: "model_calls" | "wall" | "local_actions" | "total" };
  error.budget = budget;
  return error;
}

export function isHollowSubcallAnswer(content: unknown): boolean {
  if (typeof content !== "string") return true;
  const trimmed = content.trim();
  if (!trimmed) return true;
  if (HOLLOW_LITERAL_SET.has(trimmed.toLowerCase())) return true;
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const entries = Object.entries(parsed as Record<string, unknown>);
        if (entries.length === 0) return true;
        return entries.every(([key, val]) => HOLLOW_META_KEYS.has(key) && (
          val === null || typeof val === "boolean" || typeof val === "number"
          || (typeof val === "string" && HOLLOW_TRIVIAL_VALUES.has(val.trim().toLowerCase()))
        ));
      }
    } catch { /* non-JSON text is substantive */ }
  }
  return false;
}

export async function serveHost<Request extends ServeRequest>(options: ServeHostOptions<Request>) {
const workspaces = new Map<string, ReturnType<typeof createWorkspaceKernel>>();
async function runRequest(request: Request) {
const runtimeStarted = Date.now();
/** Wall seconds remaining at report time, computed defensively for the
 *  context_report (which also fires on settle, before decisionFacts run). */
const reportWallRemainingSeconds = () => request.max_wall_ms == null ? null : Math.floor(Math.max(0, request.max_wall_ms - (Date.now() - runtimeStarted)) / 1000);
const modelCallLimit = request.remaining_model_calls === null ? Infinity : request.remaining_model_calls ?? 1;
const outputTokenLimit = request.max_tokens ?? Infinity;
const componentLimits = { limits: { memory: null, skill: null, prompt: null, subagent: null, tool: null, orchestration: null } };
let components = new LayeredComponents(join(request.root, "harness", "components"), componentLimits);
const pythonWorkspace = request.python_workspace === true;
const pythonWasi = request.python_wasi === true;
const workspaceKernel = pythonWorkspace || pythonWasi;
let legacySandboxReady: boolean | undefined;
const legacySandboxAvailable = () => {
  if (legacySandboxReady !== undefined) return legacySandboxReady;
  if (process.platform === "linux") {
    legacySandboxReady = spawnSync("bwrap", ["--version"], { encoding: "utf8", timeout: 3000, windowsHide: true }).status === 0;
  } else if (process.platform === "win32" && options.wslDistro) {
    legacySandboxReady = spawnSync("wsl.exe", ["-d", options.wslDistro, "--", "bwrap", "--version"],
      { encoding: "utf8", timeout: 5000, windowsHide: true }).status === 0;
  } else {
    legacySandboxReady = false;
  }
  return legacySandboxReady;
};
const isolatedPythonFailure = () => `isolated Python unavailable: ${process.platform === "win32" && !options.wslDistro
  ? "no native Windows sandbox is configured; set HARNESS_WINDOWS_SANDBOX and HARNESS_WINDOWS_PYTHON, configure wslDistro, or enable python_wasi"
  : "bwrap is not available; enable python_wasi or install a supported sandbox"}`;
const getWorkspace = () => {
  let workspace = workspaces.get(request.root);
  if (!workspace) {
    workspace = createWorkspaceKernel(join(request.root, "harness", "python-scratch"), options.wslDistro, request.python_wasi === true);
    workspaces.set(request.root, workspace);
  }
  return workspace;
};
const admitted = (item: Component) => !item.retired && !["dormant", "quarantined", "contradicted", "semantic_suspect", "variant_broken"].includes(item.status ?? "");
const prime = { p1: request.prime_p1 !== false, p2: request.prime_p2 !== false,
  p3: request.prime_p3 !== false, p4: request.prime_p4 !== false };
const enabled = (kind: Kind) => kind === "tool" ? prime.p1 : kind === "memory" || kind === "skill" ? prime.p2
  : kind === "orchestration" ? prime.p3 : prime.p4;
const allowedCarriers: Kind[] = CARRIER_KINDS.filter(
  kind => enabled(kind) && (!request.allowed_carriers || request.allowed_carriers.includes(kind)),
);
const carrierEnabled = (kind: Kind) => allowedCarriers.includes(kind);
const adapter = options.adapter(request);
const processPolicy = (() => {
  const declared = adapter.processPolicy?.() ?? {};
  const maxTimeoutMs = declared.maxTimeoutMs ?? 4000;
  return {
    executables: declared.executables ?? ["/usr/bin/g++"],
    maxTimeoutMs,
    promptHint: declared.promptHint ?? `The per-action process timeout is at most ${maxTimeoutMs} ms.`,
  };
})();
const targetScore = typeof request.target_score === "number" && Number.isFinite(request.target_score) ? request.target_score : undefined;
const latestFeedbackScore = typeof request.feedback?.score === "number" && Number.isFinite(request.feedback.score)
  ? request.feedback.score
  : typeof (request.feedback?.metrics as Record<string, unknown> | undefined)?.combined_score === "number"
    ? Number((request.feedback?.metrics as Record<string, unknown>).combined_score) : undefined;
const objectiveCompletion = (() => {
  if (request.pass_result?.completed === true || (request.feedback?.metrics as Record<string, unknown> | undefined)?.completed === true)
    return { verified: true, reason: "evaluator completed=true" };
  if (request.pass_result?.completion_done === true)
    return { verified: true, reason: "completion_check passed" };
  if (targetScore !== undefined && request.feedback?.valid === true && latestFeedbackScore !== undefined && latestFeedbackScore >= targetScore)
    return { verified: true, reason: `target_score reached (${latestFeedbackScore}>=${targetScore})` };
  return { verified: false, reason: targetScore !== undefined ? `evaluator completed=false; target_score=${targetScore} not met` : "evaluator completed=false; no target_score met" };
})();
const trialWindow = Math.min(20, Math.max(1, Math.trunc(Number.isFinite(Number(request.trial_window)) ? Number(request.trial_window) : 2)));
const systemOptions = { adapter, runDir: join(request.root, "harness"), allowedCarriers, trialWindow,
  onEventsSchedule: request.default_evolution?.mode === "on_events" ? request.default_evolution : undefined,
  advisoryTrials: request.advisory_trials !== false,
  enforceUsageForRevise: request.enforce_usage_for_revise ?? "off",
  trialBaselineScore: options.baselineScore?.(request),
  objectiveCompleted: () => objectiveCompletion.verified,
  allowedLayers: (request.allowed_evolution_layers ?? [...CAPABILITY_LAYERS]).filter(isCapabilityLayer) };
const evolutionSystem = createSelfEvolutionSystem({ ...systemOptions, components, runTool: runAutomaticTool,
  seedMethodSkill: request.seed_method_skill !== false,
  dryRun: { enabled: pythonWorkspace, buildToolArgs: sample => ({ code: typeof sample.input === "string" ? sample.input : JSON.stringify(sample.input) }) },
  controlBudgets: { maxIdenticalToolRepeats: 3 },
  toolAllowed: item => {
    if (!carrierEnabled("tool") || !admitted(item)) return false;
    const path = join(request.root, "harness", "runtime-state.json");
    const use = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")).activeUse : undefined;
    const head = use && components.current("orchestration", use.source.name);
    return !head || head.hash !== use.source.hash || head.version !== use.source.version
      || use.refs.some((ref: ExactRef) => ref.kind === "tool" && ref.name === item.name && ref.version === item.version && ref.hash === item.hash);
  } });
// Snapshot after the kernel seeds its fixed priors: the method prior is written during
// construction, so a snapshot taken earlier would hide it from the active panel.
const live = components.list().filter(admitted);
const orchestration = carrierEnabled("orchestration") ? live.find(item => item.kind === "orchestration" && item.status !== "probation") : undefined;
const loop = effectiveLoopSpec(orchestration && !isExecutablePolicy(orchestration.body) && !isWorkflowSource(orchestration.body) ? parseLoopSpec(orchestration.body) : undefined);
const visible = live.filter(item => carrierEnabled(item.kind) && (item.kind !== "skill" || admitSkill(item).surface === "active_panel")
  && item.status !== "probation");
const toolRunner = `import ast,json,sys
data=json.load(sys.stdin)
tree=ast.parse(data['source'])
functions=[node for node in tree.body if isinstance(node,(ast.FunctionDef,ast.AsyncFunctionDef))]
name=data['name'] if any(node.name==data['name'] for node in functions) else 'run'
if name not in [node.name for node in functions]: raise ValueError('tool entry function missing')
entry=next(node for node in functions if node.name==name)
if isinstance(entry,ast.AsyncFunctionDef) or len(entry.args.args)!=1 or entry.args.vararg or entry.args.kwarg or entry.args.kwonlyargs: raise ValueError('tool entry requires one argument')
namespace={}
imports=[]
if data.get('workspace'):
 namespace['tool']=lambda fn=None,**kwargs: fn if fn is not None else lambda decorated:decorated
 imports=[node for node in tree.body if isinstance(node,(ast.Import,ast.ImportFrom))]
exec(compile(ast.Module(body=imports+functions,type_ignores=[]),'<agent-tool>','exec'),namespace)
print(json.dumps(namespace[name](data['args']),default=str))`;
function runLegacyBwrapTool(item: Component, name: string, args: unknown) {
  if (!legacySandboxAvailable()) throw Error(isolatedPythonFailure());
  const sandbox = ["--unshare-net", "--unshare-pid", "--die-with-parent", "--ro-bind", "/usr", "/usr",
    "--ro-bind", "/bin", "/bin", "--ro-bind", "/lib", "/lib", "--ro-bind", "/lib64", "/lib64",
    "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp", "--chdir", "/tmp", "--", "/usr/bin/python3", "-I", "-c", toolRunner];
  const distro = process.platform === "win32" ? options.wslDistro : undefined;
  return spawnSync(distro ? "wsl.exe" : "bwrap", distro ? ["-d", distro, "--", "bwrap", ...sandbox] : sandbox,
    { input: JSON.stringify({ source: item.body, name, workspace: item._host?.auto_scope?.workspace === true, args }),
      encoding: "utf8", timeout: 5000, maxBuffer: 64 * 1024, windowsHide: true,
      env: { PATH: "/usr/bin:/bin", HOME: "/tmp" } });
}
async function runAutomaticTool(item: Component, args: unknown): Promise<unknown> {
  if (workspaceKernel) {
    const result = (await getWorkspace().kernel.run({ invoke: { name: item.name, source: item.body, args } },
      async () => ({ error: "host access disabled during automatic checks" }))).result;
    if (result.error) throw Error(result.error);
    return result.value;
  }
  const run = runLegacyBwrapTool(item, item.name, args);
  if (run.status !== 0) throw Error(String(run.error ?? run.stderr).slice(0, 500));
  return JSON.parse(run.stdout);
}
if (request.op === "precheck") {
  const requestId = randomUUID();
  let error = "";
  const checks: Array<Record<string, unknown>> = [];
  const policyStatePath = join(request.root, "harness", "runtime-state.json");
  const policyState = existsSync(policyStatePath) ? JSON.parse(readFileSync(policyStatePath, "utf8")) as {
    activeUse?: { source: ExactRef; refs: ExactRef[]; preflightTools?: ExactRef[]; ownsPrecheck?: boolean } } : {};
  const activePolicySource = policyState.activeUse?.source;
  const activePolicy = activePolicySource && components.current("orchestration", activePolicySource.name);
  const policySelected = Boolean(activePolicy && activePolicySource && activePolicy.hash === activePolicySource.hash && activePolicy.version === activePolicySource.version);
  const policyOwnsPrecheck = policySelected && policyState.activeUse?.ownsPrecheck === true;
  // Invariant tools the propose workflow already invoked for this candidate (bound_use via "workflow" on the same
  // proposal request) have run this turn; re-running them as automatic precheck would double the execution.
  const precheckProcessPath = join(request.root, "harness", "process-evidence.jsonl");
  const precheckProcessEvents: Array<Record<string, any>> = existsSync(precheckProcessPath)
    ? readFileSync(precheckProcessPath, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line) as Record<string, any>) : [];
  const workflowVerifiedNames = new Set(request.process_request_id
    ? precheckProcessEvents.filter(event => event.type === "bound_use" && event.operation === "propose" && event.via === "workflow"
      && event.request_id === request.process_request_id && event.ok === true && event.component?.kind === "tool"
      && isInvariantRole(components.current("tool", String(event.component.name))?._host?.auto_scope?.role))
      .map(event => String(event.component.name)) : []);
  const automatic = pythonWorkspace && !policyOwnsPrecheck && request.precheck_tools === undefined;
  const roleNames = automatic ? live.filter(item => carrierEnabled("tool") && item.kind === "tool" && item.status !== "contradicted"
    && item.status !== "probation" && item.status !== "variant_broken"
    && item._host?.auto_scope?.workspace === true && isInvariantRole(item._host?.auto_scope?.role)
    && (!policySelected || policyState.activeUse?.refs.some(ref => ref.kind === "tool" && ref.name === item.name && ref.version === item.version && ref.hash === item.hash))).map(item => item.name)
    : request.precheck_tools ?? [];
  const guardNames = policySelected
    ? (policyState.activeUse?.preflightTools ?? []).map(ref => ref.name) : [];
  const checkNames = [...new Set([...roleNames, ...guardNames])].filter(name => !workflowVerifiedNames.has(name));
  for (const name of checkNames) {
    const checkStarted = Date.now();
    const item = components.current("tool", name);
    if (!carrierEnabled("tool") || !item || item.retired || item.status === "dormant" || item.status === "quarantined" || item.status === "semantic_suspect"
      || !automatic && (!activePolicy || activePolicy.hash !== activePolicySource?.hash || activePolicy.version !== activePolicySource.version
      || !policyState.activeUse?.refs.some(ref => ref.kind === "tool" && ref.name === name && ref.version === item.version && ref.hash === item.hash))) {
      error = `precheck tool unavailable: ${name}`;
      break;
    }
    let completed = false;
    try {
      const result = await runAutomaticTool(item, { code: request.code }) as { ok?: boolean; error?: string };
      completed = true;
      if (result?.ok !== true) error = result?.error || `precheck ${name} failed`;
    } catch (caught) { error = String(caught).slice(0, 500); }
    evolutionSystem.append([{ unitId: evolutionSystem.continuity.snapshot().unitId, requestId, actor: "task", kind: "bound_use",
      payload: { component: item, proposalRequestId: request.process_request_id, ok: completed, error: completed ? undefined : error, elapsed_ms: Date.now() - checkStarted, via: "precheck", trigger: automatic ? "automatic" : "requested" } },
    { unitId: evolutionSystem.continuity.snapshot().unitId, requestId, actor: "system", kind: "receipt", provenance: "agent_precheck",
      payload: { component: item, valid: !error, intervention: false, changed_action: Boolean(error), error: error || undefined } }]);
    components.recordInvocation("tool", name, 0, 0, { ok: !error, witness: error || undefined });
    const check = { kind: "tool", name, version: item.version, hash: item.hash, requestId, proposalRequestId: request.process_request_id, ok: !error, elapsed_ms: Date.now() - checkStarted, error: error || undefined, trigger: automatic ? "automatic" : "requested", via: "precheck" };
    checks.push(check);
    appendFileSync(join(request.root, "harness", "model-trace.jsonl"), JSON.stringify({ kind: "precheck", ...check }) + "\n");
    if (error) break;
  }
  evolutionSystem.append([{ unitId: evolutionSystem.continuity.snapshot().unitId, requestId, actor: "system", kind: "receipt", provenance: "agent_precheck", payload: { valid: !error, error, checks, proposalRequestId: request.process_request_id, ...(workflowVerifiedNames.size ? { skipped_workflow_verified: [...workflowVerifiedNames] } : {}) } }]);
  process.stdout.write(JSON.stringify({ error, checks, automatic, precheck_request_id: requestId, ...(workflowVerifiedNames.size ? { skipped_workflow_verified: [...workflowVerifiedNames] } : {}) }));
  return;
}
const statePath = join(request.root, "harness", "runtime-state.json");
const episodeStore = new EpisodeStore(join(request.root, "harness", "episode-index.json"));
const factLedger = new FactLedger(join(request.root, "harness", "fact-ledger.json"));
const attemptPath = join(request.root, "harness", "runtime-attempt.json");
const state = existsSync(statePath) ? JSON.parse(readFileSync(statePath, "utf8")) as { graph?: CompiledLoopGraph; pass?: number; noProgress?: number; transcript?: any[]; settled?: any[]; settlement?: Record<string, unknown>; recovery?: string;
  histories?: { propose: ServeMessage[]; evolve: ServeMessage[] }; projections?: { propose?: ServeProjectionState; evolve?: ServeProjectionState };
  lastWorkingTrace?: EpisodeWorkingTrace;
  pendingWorkflowEvolve?: { unitId: number; trigger?: string; focus?: string[]; inquiry?: unknown };
  pendingEvolution?: { unitId: number; trigger?: string; focus?: string[]; deferredInquiry?: { name: string; question: string; memories?: string[]; skills?: string[]; tools?: string[]; readonlyVerify?: boolean } };
  cycle?: number; evolutionCycle?: number; evaluatedPass?: number; workflowSettledPass?: number;
  policyEvaluation?: { pass: number; hash: string; result?: Record<string, unknown> };
  reviewSchedule?: ReviewSchedule; reviewRoundsRemaining?: number; lastReviewUnit?: number; noProgressReviewStreak?: number;
  activeUse?: { source: ExactRef; refs: ExactRef[]; preflightTools?: ExactRef[]; ownsPrecheck?: boolean };
  lastEvolutionHandoff?: {
    unitId: number;
    diagnosis?: string;
    diagnosticFocus?: string[];
    changes: Array<{
      kind: string;
      name: string;
      version: number;
      role?: string;
      summary: string;
      rationale?: string;
      useWhen?: string;
      expectation?: string;
      retired?: boolean;
    }>;
  };
  contextTokensPerByte?: number;
  sessionReasoningEffort?: { requested?: string };
  modelReasoningOverrides?: Record<string, RuntimeReasoningOverride>; } : {};
// Freeze an actual initial host setting or model-profile default, not an empty
// placeholder: a model with no default can still accept the first explicit host value.
if ((request.op === "propose" || request.op === "evolve") && !state.sessionReasoningEffort) {
  const initialEffort = request.reasoning_effort ?? resolveModelReasoningProfile(request.model).defaultEffort[request.op];
  if (initialEffort) state.sessionReasoningEffort = { requested: initialEffort };
}
const requestId = randomUUID();
if (request.op === "settle" && request.model_failure) {
  const previous = state.lastWorkingTrace;
  state.lastWorkingTrace = extractWorkingTrace(request.pass_result?.pass ?? evolutionSystem.continuity.snapshot().unitId,
    previous?.decision, previous?.keyProbes.map(probe => ({ action: { op: probe.op }, receipt: { value: probe.summary,
      ...(probe.ok ? {} : { error: probe.summary }) } })) ?? [], previous?.usedComponents ?? [],
    { kind: "model_failure", detail: request.model_failure.error });
}
if (request.op === "propose") await evolutionSystem.input({ ...request,
  unitId: (state.evaluatedPass ?? 0) + 1, requestId });
const tracePath = join(request.root, "harness", "model-trace.jsonl");
const processPath = join(request.root, "harness", "process-evidence.jsonl");
const records = (path: string): Array<Record<string, any>> => existsSync(path)
  ? readFileSync(path, "utf8").split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line)) : [];
// Only these public sources are queryable. Never accept a host path from the model.
const evidenceEnabled = request.op === "evolve" || request.op === "propose";
const processEvents = evidenceEnabled ? records(processPath) : [];
let processSequence = 0;
const publicHistory = evidenceEnabled || request.op === "settle" ? records(join(request.root, "history.jsonl")) : [];
const componentOutcomes = associateComponentOutcomes(
  processEvents.filter(event => event.type === "exposure" && event.operation === "propose")
    .map(event => ({ requestId: event.request_id, components: event.components })),
  publicHistory.filter(event => typeof event.valid === "boolean" && Number.isInteger(event.iteration))
    .map(event => ({ requestId: event.process_request_id ?? `baseline-${event.iteration}`, artifactHash: event.sha256,
      valid: event.valid, score: event.score, used: event.components_used,
      checks: (event.precheck_checks ?? []).map((check: any) => ({ kind: "tool", ...check })) })),
  processEvents.filter(event => event.type === "bound_use" && event.operation === "propose")
    .map(event => ({ requestId: event.request_id, component: event.component, ok: event.ok })),
);
function candidateEvidenceRows(evidence: Record<string, unknown>) {
  return Object.entries(evidence).flatMap(([field, value]) => {
    if (typeof value !== "string") return [{ field, value }];
    const chunks = [];
    for (let start = 0; start < value.length; start += 3000)
      chunks.push({ field, char_offset: start, text: value.slice(start, start + 3000) });
    return chunks;
  });
}
const latestFailure = options.latestFailure?.(request);
const evidenceSources: Record<string, Array<Record<string, any>>> = {
  process: processEvents,
  public: publicHistory,
  feedback: request.feedback ? [request.feedback] : [],
  components: componentOutcomes,
  candidate: candidateEvidenceRows({ ...request.candidate_evidence, code: request.code ?? "" }),
  ...options.additionalEvidence?.(request),
};
const evidenceIndex = {
  component_outcomes: componentOutcomes.slice(-6),
  sources: Object.fromEntries(Object.entries(evidenceSources).map(([source, rows]) => [source, rows.length])),
  recent_actions: processEvents.filter(event => event.type === "action").slice(-3)
    .map(({ request_id, sequence, operation, elapsed_ms, action, receipt }) => ({
      request_id, sequence, operation, action: action?.op, elapsed_ms,
      error: receipt?.error ? String(receipt.error).slice(0, 240) : undefined,
      output: typeof receipt?.text === "string" ? receipt.text.slice(0, request.op === "propose" ? 160 : 600) : undefined,
      compute_ms: receipt?.metrics?.compute_ms,
      published: Array.isArray(receipt?.published) ? receipt.published.slice(0, 10) : undefined,
    })),
  recent: processEvents.slice(-4).map(({ request_id, sequence, type, operation, elapsed_ms, error, action, receipt }) =>
    ({ request_id, sequence, type, operation, elapsed_ms, error: (error ?? receipt?.error) ? String(error ?? receipt.error).slice(0, 240) : undefined, action: action?.op })),
  recent_failures: publicHistory.filter(row => ["model_failure", "protocol_failure"].includes(row.kind)).slice(-3)
    .map(({ kind, iteration, operation, error }) => ({ kind, iteration, operation, error: String(error ?? "").slice(0, 240) })),
  candidate: request.candidate_evidence ? Object.fromEntries(Object.entries(request.candidate_evidence).filter(([key]) => key !== "diff")) : null,
  interpretation: "Exposure, reading, successful invocation and task improvement are distinct. Correlation is not causal attribution.",
};
function recordProcess(event: Record<string, unknown>) {
  const entry = { ...event, sequence: ++processSequence, operation: request.op,
    request_id: requestId, time: new Date().toISOString() };
  appendFileSync(processPath, JSON.stringify(entry) + "\n");
  const kind = event.type === "bound_use" ? "bound_use" : event.type === "component_read" ? "component_read"
    : event.type === "action" ? "action" : event.type === "usage" ? "usage" : undefined;
  if (kind) evolutionSystem.append([{ unitId: evolutionSystem.continuity.snapshot().unitId, requestId,
    actor: request.op === "evolve" ? "review" : "task", kind, payload: { ...event } }]);
  if (event.type === "exposure") for (const component of event.components as ExactRef[] ?? []) evolutionSystem.append([
    { unitId: evolutionSystem.continuity.snapshot().unitId, requestId, actor: request.op === "evolve" ? "review" : "task", kind: "component_exposure", payload: { component } }]);
}
const histories = state.histories ?? { propose: [], evolve: [] };
if (!state.histories) {
  if (state.transcript || state.settled) appendFileSync(tracePath, JSON.stringify({ kind: "legacy_state", state }) + "\n");
  for (const [boundary, message] of (state.transcript ?? []).entries()) {
    const owner = message.action_id?.includes("-evolve-") ? "evolve"
      : message.action_id?.includes("-propose-") ? "propose"
      : (state.transcript ?? []).slice(0, boundary).reverse().find((entry: any) => entry.action_id)?.action_id?.includes("-evolve-") ? "evolve" : "propose";
    histories[owner].push({ ...message, cycle_id: "legacy-unsettled" });
  }
}
state.histories = histories;
delete state.transcript;
delete state.settled;
state.projections ??= {};
state.cycle ??= 1;
state.evolutionCycle ??= 1;
let graph = compileLoopGraph(loop, state.graph);
const used: string[] = [];
const requestPublishedTools = new Map<string, ExactRef>();
const receipts: Array<Record<string, unknown>> = [];
let modelCalls = 0;
let consults = 0;
let projectedChars = 0;
const usage: unknown[] = [];
type UsageTotals = { calls: number; prompt_tokens: number | null; completion_tokens: number | null; total_tokens: number | null };
type NormalizedUsage = { prompt_tokens: number | null; completion_tokens: number | null; total_tokens: number | null };
const actorUsages: Record<"parent" | "child", NormalizedUsage[]> = { parent: [], child: [] };
function normalizeUsage(value: unknown): NormalizedUsage | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const metric = (...keys: string[]) => {
    for (const key of keys) {
      const candidate = record[key];
      if (typeof candidate === "number" && Number.isFinite(candidate)) return candidate;
    }
    return null;
  };
  const prompt = metric("prompt_tokens", "input_tokens");
  const completion = metric("completion_tokens", "output_tokens");
  let total = metric("total_tokens");
  if (total === null && prompt !== null && completion !== null) total = prompt + completion;
  if (prompt === null && completion === null && total === null) return null;
  return { prompt_tokens: prompt, completion_tokens: completion, total_tokens: total };
}
function recordModelUsage(scope: string, value: unknown) {
  usage.push(value);
  recordProcess({ type: "usage", call: modelCalls, scope, usage: value ?? null });
  const normalized = normalizeUsage(value);
  if (normalized) actorUsages[scope === "consult" ? "child" : "parent"].push(normalized);
}
function costSummary(actor: "parent" | "child"): UsageTotals | null {
  const entries = actorUsages[actor];
  if (!entries.length) return null;
  const sum = (key: keyof NormalizedUsage) => entries.some(entry => entry[key] !== null)
    ? entries.reduce((total, entry) => total + (entry[key] ?? 0), 0) : null;
  return { calls: entries.length, prompt_tokens: sum("prompt_tokens"), completion_tokens: sum("completion_tokens"), total_tokens: sum("total_tokens") };
}
const autoAttached: Array<Record<string, unknown>> = [];
const autoAttachedSeen = new Set<string>();
function recordAutoAttached(kind: Kind, item: Component, trigger: string) {
  const key = `${kind}/${item.name}@v${item.version}`;
  if (autoAttachedSeen.has(key)) return;
  autoAttachedSeen.add(key);
  const ref = { kind, name: item.name, version: item.version, hash: item.hash };
  autoAttached.push({ ...ref, trigger, used: false });
  recordProcess({ type: "component_auto", trigger, via: trigger, component: ref, ok: true });
  const actor = request.op === "evolve" ? "review" as const : "task" as const;
  evolutionSystem.append([
    { unitId: evolutionSystem.continuity.snapshot().unitId, requestId, actor, kind: "component_exposure", payload: { component: ref } },
    { unitId: evolutionSystem.continuity.snapshot().unitId, requestId, actor, kind: "component_read",
      payload: { component: ref, automatic: true, via: trigger, trigger } },
  ]);
}
if (request.op !== "settle" && request.op !== "refresh_policy") writeFileSync(attemptPath, JSON.stringify({ model_calls: 0, usage }));
let settlement = state.settlement;
if (prime.p3 && request.op !== "propose" && request.op !== "refresh_policy" && request.feedback && Number(request.pass_result?.pass ?? -1) !== state.pass) {
  const feedback = request.feedback;
  const baseResult: PassResult = request.pass_result ?? { pass: Number(feedback.iteration ?? 0) + 1,
    max_iterations: loop.max_iterations ?? 3, executed: 1, new_states: feedback.improved === true ? 1 : 0,
    failures: feedback.valid === false ? 1 : 0, surprises: 0, completed: false, no_progress: feedback.improved !== true,
    facts: [`candidate=${String(feedback.candidate ?? "unknown")}`, `valid=${String(feedback.valid)}`, `score=${String(feedback.score)}`] };
  const evidence = options.evidence(request, baseResult.new_states > 0);
  const settleLoop = request.pass_result?.max_iterations != null
    ? { ...loop, max_iterations: Math.max(loop.max_iterations ?? 0, baseResult.max_iterations) } : loop;
  const settled = settleEvidence(evidence, baseResult.pass, settleLoop, graph, state.noProgress ?? 0);
  const streak = baseResult.executed ? settled.streak : state.noProgress ?? 0;
  const result: PassResult = { ...baseResult, no_progress: streak > 0 };
  graph = settled.graph;
  state.graph = graph;
  if (baseResult.executed > 0) state.pass = baseResult.pass;
  state.noProgress = streak;
  if (baseResult.new_states > 0) state.noProgressReviewStreak = 0;
  settlement = { result, decision: settled.decision, phase: graph.phase, evidence };
  state.settlement = settlement;
}

if (request.op !== "propose" && request.op !== "refresh_policy" && request.pass_result
    && request.pass_result.executed > 0 && state.evaluatedPass !== request.pass_result.pass) {
  const result = request.pass_result;
  const valid = request.feedback?.valid === true && result.failures === 0 && result.executed > 0;
  const pending = histories.propose.some(message => message.cycle_id === `candidate-${state.cycle}` && message.role === "assistant");
  if (pending) {
    histories.propose.push({ role: "cycleResult", cycle_id: `candidate-${state.cycle}`,
      valid, executed: valid ? result.executed : 0, content: JSON.stringify({ facts: result.facts }) });
    if (valid) state.cycle++;
  }
  if (request.feedback) {
    const candidate = String(request.feedback.candidate ?? "unknown");
    const diagnostic = typeof request.feedback.validation_diagnostic === "string"
      ? request.feedback.validation_diagnostic : "";
    const receipt = JSON.stringify({ candidate, valid: request.feedback.valid,
      score: request.feedback.score, metrics: request.feedback.metrics, diagnostic: diagnostic || undefined, facts: result.facts });
    episodeStore.append({ sequence: result.pass, inputSequence: result.pass * 2 - 1,
      receiptSequence: result.pass * 2, input: candidate, receipt,
      outcome: valid ? "valid" : "invalid", important: !valid });
    if (!valid) factLedger.record({ scope: "run", kind: "failure",
      key: `pass-${result.pass}`, step: result.pass,
      text: `${candidate}: ${diagnostic || "invalid candidate; no diagnostic provided"}` });
  }
  const beforeChecks = evolutionSystem.log.list().length;
  await evolutionSystem.receipt({ ...request, requestId });
  for (const event of evolutionSystem.log.list().slice(beforeChecks)) {
    if (!event.payload.proof) continue;
    const memory = event.payload.component as Component, proof = event.payload.proof as ProofResult;
    appendFileSync(tracePath, JSON.stringify({ kind: "memory_check", memory: memory.name, version: memory.version,
      pass: result.pass, receipt: request.feedback, ...proof }) + "\n");
    if (proof.outcome === "counterexample") factLedger.record({ scope: "run", kind: "refuted", key: `memory-${memory.name}`,
      text: proof.witness || "check returned a counterexample", step: result.pass, sourceRef: `events.jsonl#${event.seq}`,
      evidenceRefs: proof.evidenceRefs, refutes: [`memory/${memory.name}@v${memory.version}`] });
  }
  const outcome = evolutionSystem.close(request);
  settlement = { ...settlement, components: outcome.domainFacts?.components ?? [] };
  state.settlement = settlement;
  const settledComparison = computeComparisonFacts();
  if (settledComparison) {
    settlement = { ...settlement, comparison_facts: settledComparison };
    state.settlement = settlement;
    appendFileSync(tracePath, JSON.stringify({ kind: "comparison_facts", pass: result.pass, ...settledComparison }) + "\n");
    for (const delta of (settledComparison.sub_metric_delta as Array<{ metric: string; before: number; after: number; delta: number }> | undefined) ?? []) {
      if (typeof delta.delta !== "number") continue;
      factLedger.record({ scope: "run", kind: "constraint",
        key: `submetric-${delta.metric}`, step: result.pass,
        text: `${delta.metric}: parent=${delta.before} current=${delta.after} (delta=${delta.delta > 0 ? "+" : ""}${delta.delta})`,
        sourceRef: `history.jsonl#iteration-${result.pass}` });
    }
    const sameArtifact = request.feedback?.same_artifact_scores as { observations?: number; min?: number; max?: number } | undefined;
    if (sameArtifact && typeof sameArtifact.observations === "number" && sameArtifact.observations >= 2) {
      factLedger.record({ scope: "run", kind: "constraint",
        key: "same-artifact-volatility", step: result.pass,
        text: `${basename(String(request.feedback?.candidate ?? "artifact"))} (${String(request.feedback?.sha256 ?? "").slice(0, 12)}) observed ${sameArtifact.observations}x: min=${sameArtifact.min} max=${sameArtifact.max}`,
        sourceRef: `history.jsonl#iteration-${result.pass}` });
    }
  }
  recordProcess({ type: "settlement", unitId: outcome.unitId, components: outcome.domainFacts?.components ?? [] });
  for (const trial of evolutionSystem.trials.all()) {
    if (trial.status === "trial") continue;
    appendFileSync(tracePath, JSON.stringify({ kind: "orchestration_trial", verdict: trial.status, source: trial }) + "\n");
    if (trial.status === "rolled_back") {
      delete state.activeUse;
      delete state.policyEvaluation;
      if (trial.kind === "orchestration") {
        const fallbackOrch = components.list("orchestration").find(item => admitted(item) && item.status !== "probation");
        const fallbackLoop = effectiveLoopSpec(fallbackOrch && !isExecutablePolicy(fallbackOrch.body) && !isWorkflowSource(fallbackOrch.body) ? parseLoopSpec(fallbackOrch.body) : undefined);
        graph = compileLoopGraph(fallbackLoop);
        state.graph = graph;
      }
    }
  }
  state.evaluatedPass = result.pass;
}
writeFileSync(statePath, JSON.stringify(state));
if (request.op === "settle" || request.op === "refresh_policy") {
  let domainPolicy: Record<string, unknown> | undefined;
  const activeOrchestration = carrierEnabled("orchestration") ? evolutionSystem.live().find(item => item.kind === "orchestration" && item.status !== "probation" && isExecutablePolicy(item.body)) : undefined;
  if (request.pass_result) {
    const pass = request.pass_result.pass;
    const hash = activeOrchestration?.hash ?? "default";
    if (state.policyEvaluation?.pass === pass && state.policyEvaluation.hash === hash && state.reviewSchedule) domainPolicy = state.policyEvaluation.result;
    else {
      const diagnostics = evolutionSystem.diagnostics();
      const noProgress = diagnostics.stagnation.noProgressStreak;
      // Facts first, interpretation second: a unit that explicitly reports no_progress is an
      // event a policy may subscribe to; interpretation (stalled streak >= 2) adds budget_low.
      // The served host only ever sees a boolean verdict, so it is read through the same
      // settlement rule the Pi host uses (unit_settlement.ts) instead of a second local test.
      const fallback = settlementOf({ status: request.feedback?.valid === true ? "executed" : request.feedback?.valid === false ? "rejected" : "unknown", valid: request.feedback?.valid });
      const signals = [...(fallback.failed ? ["invalid" as const] : []),
        ...(request.feedback?.score_record_improved === true ? ["improved" as const] : []),
        ...(request.model_failure ? ["model_failure" as const] : []),
        ...(request.pass_result.no_progress === true && request.feedback?.valid !== false ? ["no_progress" as const] : []),
        ...((request.remaining_model_calls ?? Infinity) <= 2 ? ["budget_low" as const] : [])];
      const refs = evolutionSystem.live().filter(item => carrierEnabled(item.kind));
      const view: LoopView = { level: 0, pass, unitIndex: pass,
        lastPass: { failures: request.pass_result.failures, no_progress: request.pass_result.no_progress,
          new_states: request.pass_result.new_states, completed: request.pass_result.completed },
        budget: { actionsLeft: 0, passActionsLeft: 0, timeLeftMs: request.max_wall_ms ?? 0,
          callsLeft: request.remaining_model_calls ?? 0, wallLeftMs: request.max_wall_ms ?? 0 },
        components: refs, outputs: {},
        cadenceFacts: { reviewsCompleted: Number(state.evolutionCycle ?? 1) - 1,
          consecutiveReviewsWithoutChange: diagnostics.resourceAndEvolution.consecutiveNoChangeReviews,
          consecutiveFailures: diagnostics.stagnation.consecutiveInvalidUnits,
          openUncheckedFindings: diagnostics.epistemicGaps.openQuestionCount, noProgressStreak: noProgress },
        domainFacts: options.domainFacts(request, noProgress) };
      const evaluated = await evolutionSystem.evaluatePolicy({ kind: request.op === "refresh_policy" ? "scope_changed" : "unit_closed", id: pass, signals }, {
        source: activeOrchestration, view,
        bounds: { nativeAllowed: [], nativeRequired: [], componentsAllowed: refs.filter(ref => ref.kind === "tool").map(ref => ref.name),
          maxActionsPerPass: 0, maxActionsPerCall: 0, remainingPassActions: 0 },
        validate: effective => {
          if (request.allow_agent_stop === false && !objectiveCompletion.verified && effective.flow.onSettle === "stop")
            throw Error("orchestration cannot set onSettle='stop' when early stop is disabled and objective completion is unverified");
          options.validateControls(effective.controls ?? {}, effective, request);
        },
      }).catch((caught: unknown) => {
        throw caught;
      });
      const effective = evaluated.effective;
      if (activeOrchestration && !evaluated.fallback) {
        state.activeUse = { source: { kind: "orchestration", name: activeOrchestration.name, version: activeOrchestration.version, hash },
          refs: [...effective.use.memory, ...effective.use.skill, ...effective.use.prompt, ...effective.use.tools.componentAllow, ...effective.use.subagent.offer],
          preflightTools: effective.guards?.preflightTools,
          ownsPrecheck: effective.controls?.precheckTools !== undefined || Boolean(effective.guards?.preflightTools?.length) };
        domainPolicy = { flow: effective.flow, guards: effective.guards, evolution: effective.evolution, controls: effective.controls ?? {}, source: activeOrchestration.name, version: activeOrchestration.version };
        components.recordInvocation("orchestration", activeOrchestration.name, 0, pass, { ok: true });
      } else {
        delete state.activeUse;
        if (evaluated.fallback) {
          domainPolicy = { evolution: null, controls: {} };
          appendFileSync(tracePath, JSON.stringify({ kind: "orchestration_error", error: "policy evaluation or controls rejected" }) + "\n");
        }
      }
      const cadence = evaluated.policy.evolution;
      const explicitEvolution = activeOrchestration && effective.evolution !== undefined;
      const defaultEvents = !explicitEvolution && cadence?.mode === "on_events";
      // A policy that opts out of backoff (noProgressCooldown:false) opts out of the entire
      // cooldown state; otherwise stalled no_progress windows double 2,4,8,16... from the last
      // scheduled review unit.
      const backoffEnabled = defaultEvents && !(evaluated as { explicitOnEventsBackoffOff?: boolean }).explicitOnEventsBackoffOff
        && (cadence as { noProgressCooldown?: boolean } | undefined)?.noProgressCooldown !== false;
      const onSettleOp = request.op === "settle" || request.op === "refresh_policy";
      const scheduledAlready = state.reviewSchedule?.scheduled === true;
      const preCooldownMatched = signals.filter(signal => cadence?.onEvents?.includes(signal)
        && (!backoffEnabled || signal !== "no_progress" || !onSettleOp || scheduledAlready));
      const workflowScheduled = scheduledAlready && String(state.reviewSchedule?.source ?? "").startsWith("workflow:");
      if (onSettleOp && scheduledAlready && !backoffEnabled) {
        // A scheduled review turn is in progress; keep its continuation outcome authoritative.
      } else if (workflowScheduled && onSettleOp) {
        // A workflow (afterSettle / solveStep) already claimed this cycle's review. The cadence
        // intent must not override that claim, and it must not consume a no_progress cooldown.
      } else {
      const noProgressCooldown = 2 << Math.min(3, state.noProgressReviewStreak ?? 0);
      const sinceLastReview = onSettleOp ? pass - (state.lastReviewUnit ?? 1) : 0;
      const matched = signals.filter(signal => cadence?.onEvents?.includes(signal)
        && (!backoffEnabled || signal !== "no_progress" || (onSettleOp && !scheduledAlready && sinceLastReview >= noProgressCooldown)));
      const due = evaluated.due && (!defaultEvents || (request.model_failure || evolutionSystem.log.list().some(event => event.kind === "input")) && matched.length > 0);
      if (onSettleOp) {
        if (!backoffEnabled) state.noProgressReviewStreak = 0;
        else if (matched.includes("no_progress") && matched.filter(s => s !== "no_progress").length === 0)
          state.noProgressReviewStreak = Math.min(3, (state.noProgressReviewStreak ?? 0) + 1);
        else if (matched.length > 0) state.noProgressReviewStreak = 0;
      }
      const activeTrial = evolutionSystem.trials.all().some(trial => trial.status === "trial");
      const exceptional = request.model_failure || request.feedback?.valid === false;
      const reviewDue = due && (!activeTrial || Boolean(exceptional));
      const reviewRounds = defaultEvents
        ? (reviewDue && matched.length > 0 ? Math.max(1, Number(cadence?.maxRounds ?? 1)) : 0)
        : evaluated.reviewRounds;
      const scheduled = reviewDue && reviewRounds > 0 && request.review_available !== false
        && modelCallLimit > 0 && (request.max_wall_ms ?? 1) > 0 && allowedCarriers.length > 0 && systemOptions.allowedLayers.length > 0;
      if (request.op === "settle") {
        applyReviewSchedule(state, [{
          source: explicitEvolution ? "agent_policy" : cadence?.mode === "on_events" ? "events" : cadence?.mode ?? "periodic",
          scheduled, due: reviewDue, matched_events: matched, maxRounds: reviewRounds,
          unitId: pass, priority: REVIEW_INTENT_PRIORITY.cadence,
        }]);
        if (scheduled) state.lastReviewUnit = pass;
      }
      }
      state.policyEvaluation = { pass, hash, result: domainPolicy };
    }
  }
  const activeWf = evolutionSystem.activeWorkflow();
  if (request.op === "settle" && state.workflowSettledPass !== request.pass_result?.pass
      && !activeOrchestration && carrierEnabled("orchestration") && request.pass_result
      && ((!activeWf.isDefault || request.use_workflow === true) && request.default_evolution?.mode !== "in_task")) {
    const pass = request.pass_result.pass;
    const noProgress = evolutionSystem.diagnostics().stagnation.noProgressStreak;
    let wfEvolutionTrigger: { trigger?: string; focus?: string[]; inquiry?: unknown } | undefined;
    try {
      await evolutionSystem.runWorkflow("afterSettle", {
        requestId,
        timeoutMs: workflowBudgetMs({ timeoutMs: request.timeout_ms, maxTurns: request.max_turns, maxWallMs: request.max_wall_ms, elapsedMs: Date.now() - runtimeStarted, retries: request.retries }),
        outcome: {
          unitId: pass,
          valid: request.feedback?.valid !== false,
          score: latestFeedbackScore ?? null,
          noProgress: noProgress > 0 || request.pass_result.no_progress,
          improved: request.feedback?.score_record_improved === true,
          modelFailure: request.model_failure?.error,
          summary: String(request.feedback?.validation_diagnostic ?? ""),
        },
        noProgressStreak: noProgress,
        handlers: {
          runTool: async ({ name, args }) => {
            const item = components.current("tool", name);
            if (!item || !admitted(item)) return { ok: false, error: `tool unavailable: ${name}` };
            try { return { ok: true, value: await runAutomaticTool(item, args) }; }
            catch (err) { return { ok: false, error: String(err) }; }
          },
          runAgent: async opts => ({ ok: true, value: { deferred_to_evolve: true, ...opts } }),
          evolve: async opts => {
            wfEvolutionTrigger = { trigger: opts.trigger, focus: opts.focus, inquiry: opts.inquiry };
            return { ok: true, value: { scheduled: true, trigger: opts.trigger } };
          },
        },
      } as any);
      state.workflowSettledPass = pass;
      // A solveStep review was requested during the preceding proposal. Keep
      // that request (including its inquiry) ahead of an afterSettle trigger.
      if (wfEvolutionTrigger && request.op === "settle"
          && state.pendingWorkflowEvolve?.unitId !== pass) {
        const inquiry = wfEvolutionTrigger.inquiry;
        const deferredInquiry = inquiry && typeof inquiry === "object" && !Array.isArray(inquiry)
          && typeof (inquiry as { question?: unknown }).question === "string" && typeof (inquiry as { name?: unknown }).name === "string"
          ? inquiry as NonNullable<typeof state.pendingEvolution>["deferredInquiry"] : undefined;
        state.pendingEvolution = { unitId: pass, trigger: wfEvolutionTrigger.trigger,
          focus: wfEvolutionTrigger.focus, deferredInquiry };
        const canRunReview = request.review_available !== false && modelCallLimit > 0
          && (request.max_wall_ms ?? 1) > 0 && allowedCarriers.length > 0 && systemOptions.allowedLayers.length > 0;
        const rounds = Math.max(1, adapter.describe().defaultEvolution?.maxRounds ?? 1);
        // A workflow trigger must not force a review onto a settle cycle the cadence
        // did not already claim (it only escalates a due cycle to "workflow" source).
        // "Claimed" means the cycle's review schedule is scheduled, not merely flagged
        // due by an exhausted continuation (review_continuation_off leaves due=true
        // with scheduled=false, so a workflow follow-up must not be resurrected by it).
        const cadenceDue = state.reviewSchedule?.due === true && state.reviewSchedule?.scheduled !== false;
        applyReviewSchedule(state, [{
          source: `workflow:${activeWf.name}@v${activeWf.version}`,
          scheduled: canRunReview && rounds > 0 && cadenceDue,
          due: cadenceDue,
          matched_events: wfEvolutionTrigger.trigger ? [wfEvolutionTrigger.trigger] : [],
          maxRounds: canRunReview ? rounds : 0,
          unitId: pass, priority: REVIEW_INTENT_PRIORITY.workflowAfterSettle,
        }]);
      }
    } catch (err) {
      appendFileSync(tracePath, JSON.stringify({ kind: "workflow_settle_error", error: String(err) }) + "\n");
    }
  }
  if (request.op === "settle" && state.pendingWorkflowEvolve && state.pendingWorkflowEvolve.unitId <= Number(request.pass_result?.pass ?? -1)) {
    const pending = state.pendingWorkflowEvolve;
    delete state.pendingWorkflowEvolve;
    if (pending.unitId === request.pass_result?.pass && state.pendingEvolution?.unitId !== pending.unitId) {
      const inquiry = pending.inquiry;
      const deferredInquiry = inquiry && typeof inquiry === "object" && !Array.isArray(inquiry)
        && typeof (inquiry as { question?: unknown }).question === "string" && typeof (inquiry as { name?: unknown }).name === "string"
        ? inquiry as NonNullable<typeof state.pendingEvolution>["deferredInquiry"] : undefined;
      state.pendingEvolution = { unitId: pending.unitId, trigger: pending.trigger, focus: pending.focus, deferredInquiry };
      const canRunReview = request.review_available !== false && modelCallLimit > 0
        && (request.max_wall_ms ?? 1) > 0 && allowedCarriers.length > 0 && systemOptions.allowedLayers.length > 0;
      const rounds = Math.max(1, adapter.describe().defaultEvolution?.maxRounds ?? 1);
      applyReviewSchedule(state, [{
        source: "workflow:solveStep", scheduled: canRunReview && rounds > 0, due: true,
        matched_events: pending.trigger ? [pending.trigger] : [], maxRounds: canRunReview ? rounds : 0,
        unitId: pending.unitId, priority: REVIEW_INTENT_PRIORITY.workflowSolveStep,
      }]);
    }
  }
  writeFileSync(statePath, JSON.stringify(state));
  const settleContextReport = appendContextReport();
  process.stdout.write(JSON.stringify({ settlement, domain_policy: domainPolicy, review_schedule: state.reviewSchedule, model_calls: 0, context_report: settleContextReport }));
  return;
}


const allowedLayers = (request.allowed_evolution_layers ?? [...CAPABILITY_LAYERS]).filter(isCapabilityLayer);
const evolutionReview = request.seed_method_skill === false
  ? allowedLayers.map(layer => `${layer}: ${layer === "L4" ? "Subagent-assisted decisions and experiment strategy." : layer === "L5" ? "Workflow and budget control across attempts." : layer === "L3" ? "Reusable procedures and constraints." : layer === "L2" ? "State and progress across attempts." : "Perception and extraction from feedback."}`).join("\n")
  : renderCapabilityLayerGuide(allowedLayers);
const activeUse = orchestration && state.activeUse?.source.hash === orchestration.hash
  && state.activeUse.source.version === orchestration.version ? state.activeUse.refs : undefined;
if (orchestration && state.policyEvaluation?.hash === orchestration.hash) {
  evolutionSystem.control.setControls(
    (state.policyEvaluation.result as { controls?: Record<string, unknown> } | undefined)?.controls,
  );
}
const activeControls = evolutionSystem.control.getControls();
const effectivePhase = activeControls.phase ?? graph.phase;
const currentDiagnostics = evolutionSystem.diagnostics();
const handoffFocus = Array.isArray(state.lastEvolutionHandoff?.diagnosticFocus) ? state.lastEvolutionHandoff!.diagnosticFocus : [];
const effectiveDiagnosticFocus = [...new Set([...(activeControls.diagnosticFocus ?? []), ...handoffFocus])];
// Fixed-structure factual diagnostic inventory (no filtering, no ordering, no prescriptions):
// every tracked fact category appears exactly once with its current value, including zero
// values; sources and expansion entry points are named so the reviewing agent decides what,
// if anything, to do. Agent-set focus is reported as a fact without host interpretation.
const diagnosticFactInventory = [
  `lenses=${DIAGNOSTIC_LENSES.join(",")} (full snapshot: read_process_evidence source=feedback or focused JSON in the settled-evidence index)`,
  `repetition: repeated_action_fingerprints=${currentDiagnostics.repetition.repeatedActionFingerprints.length} (top: ${currentDiagnostics.repetition.repeatedActionFingerprints.slice(0, 3).map(g => `${g.fingerprint}x${g.count}`).join(", ") || "none"})`,
  `stagnation: no_progress_streak=${currentDiagnostics.stagnation.noProgressStreak}; consecutive_invalid_units=${currentDiagnostics.stagnation.consecutiveInvalidUnits}; repeated_failure_signatures=${currentDiagnostics.stagnation.repeatedFailureSignatures.length} (unit outcomes)`,
  `epistemic_gaps: unverified_memories=${currentDiagnostics.epistemicGaps.unverifiedMemories.length} (${currentDiagnostics.epistemicGaps.unverifiedMemories.slice(0, 5).join(", ") || "none"}); contradicted_components=${currentDiagnostics.epistemicGaps.contradictedComponents.length} (${currentDiagnostics.epistemicGaps.contradictedComponents.slice(0, 5).join(", ") || "none"}); open_questions=${currentDiagnostics.epistemicGaps.openQuestionCount} (continuity epistemic state)`,
  `capability_friction: unprechecked_external_failures=${currentDiagnostics.capabilityFriction.unprecheckedExternalFailures}; unused_shown_components=${currentDiagnostics.capabilityFriction.unusedShownComponents.length} (${currentDiagnostics.capabilityFriction.unusedShownComponents.slice(0, 5).map(item => `${item.ref} shown ${item.shownRequests}x`).join(", ") || "none"}); failing_tools=${currentDiagnostics.capabilityFriction.failingTools.length} (${currentDiagnostics.capabilityFriction.failingTools.map(item => `${item.ref} ${item.errors}/${item.attempts}`).join(", ") || "none"}); prechecked_tools=${currentDiagnostics.capabilityFriction.precheckStats.length} (component association over process evidence)`,
  `cognitive_profile: active_by_layer=${JSON.stringify(currentDiagnostics.cognitiveProfile.activeByLayer)}; tools_orchestrations_or_supported_memories=${currentDiagnostics.cognitiveProfile.toolOrchestrationOrSupportedMemoryCount}; other_components=${currentDiagnostics.cognitiveProfile.otherComponentCount}; revised_unsupported_memories=${currentDiagnostics.cognitiveProfile.revisedUnsupportedMemories.length} (${currentDiagnostics.cognitiveProfile.revisedUnsupportedMemories.slice(0, 5).join(", ") || "none"}) (active component versions)`,
  `resource_and_evolution: reviews_completed=${currentDiagnostics.resourceAndEvolution.reviewsCompleted}; consecutive_no_change_reviews=${currentDiagnostics.resourceAndEvolution.consecutiveNoChangeReviews}; rejected_lineage_hashes=${currentDiagnostics.resourceAndEvolution.rejectedLineageHashes}; resources_since_last_review=${JSON.stringify(currentDiagnostics.resourceAndEvolution.resourcesSinceLastReview)} (process-evidence resource log)`,
  ...(effectiveDiagnosticFocus.length > 0 ? [`agent_diagnostic_focus=${effectiveDiagnosticFocus.join(",")} (agent-set lens selection for the focused JSON)`] : []),
];
const strategyReview = request.seed_method_skill === false
  ? request.feedback?.valid === false ? "The last candidate was invalid. Use the evaluator diagnostic to choose the next change."
    : request.feedback?.improved === false ? "The last valid candidate did not improve the comparable score. Review the outcome before choosing the next change."
    : "Review the latest outcome before choosing the next change."
  : request.feedback?.valid === false
  ? "The last candidate was invalid. Use the evaluator diagnostic to separate a correctness repair from a search-strategy change; do not treat its score as evidence of progress."
  : request.feedback?.improved === false
  ? "The last valid candidate did not improve the comparable score. State competing explanations and choose a next experiment whose possible outcomes distinguish them before rewriting strategy prose."
  : "Check which observed result supports the next candidate choice; preserve uncertainty when timing or other changes confound the comparison.";
const carrierGuide = ([
  { kind: "prompt", layer: "L3", use: "Put guidance that applies across turns in system context. The body is text that joins later model instructions.",
    name: "describe_expected_evidence", body: request.seed_method_skill === false ? "Summarize the current task constraints." : "Frame each candidate around the evidence its result would provide.", summary: "Frame candidate proposals" },
  { kind: "memory", layer: "L2", use: "Carry observations, hypotheses, or decisions into later attempts. The body appears in the active harness context and can be read by name.",
    name: "score_fields", body: "The evaluator reports validity and score separately.", summary: "Record score fields" },
  { kind: "skill", layer: "L3", use: "Package a procedure or a local strategy for a focused part of the task. The index is shown in context; read the body by name when needed, then apply it to a concrete decision.",
    name: "compare_trials", body: request.seed_method_skill === false ? "Summarize the results of valid trials." : "Compare valid trials under comparable conditions. During improvement, vary one factor when attributing a gain; after sustained no-progress, test a structural or algorithm-family hypothesis switch or reopen a non-best/root branch instead of repeating a small edit.", summary: "Compare trials and choose a follow-up" },
  { kind: "tool", layer: "L1", use: 'Executable Python function from a JSON object to a JSON value. Set optional "role":"invariant" (or "preflight"/"checker") to auto-run before submission with {"code":...}->{"ok":bool,"error"?:str}, "role":"sensor" (or "digest") to auto-write observations on inputs/receipts, or "role":"probe" (with optional "readonly":true) for callable tools.',
    name: "sample_count", body: 'def sample_count(args):\n    return len(args["samples"])', summary: "Count samples" },
  { kind: "subagent", layer: "L4", use: 'Delegate a focused epistemic question to an isolated subagent in a separate context. Body describes analysis approach. consult accepts optional Harness slices {"memories":[],"skills":[],"tools":[],"readonly_verify":true} and may issue one bounded read-only {"python_eval":"..."} empirical check.',
    name: "reviewer", body: request.seed_method_skill === false ? "Review the evaluation history and suggest a next step." : "Develop competing explanations from the evaluation history and propose an experiment with a different predicted outcome for each.", summary: "Independently compare hypotheses" },
  { kind: "orchestration", layer: "L5", use: "Self-modifying TypeScript workflow (// workflow-ts-v1 defining solveStep(ctx) and/or afterSettle(outcome, ctx) using 5 primitives: ctx.state(), ctx.components(), ctx.matched(), ctx.step(), ctx.runTool(), ctx.runAgent(), ctx.evolve(), ctx.submit()) OR executable // loop-policy-ts-v1 policy (initialState/reduce). Never declare completion without objective evidence.",
    name: "current", body: `// workflow-ts-v1\nimport type { WorkflowCtx } from "@harness/workflow";\nexport async function solveStep(ctx: WorkflowCtx) { return ctx.submit((await ctx.step({ skills: ctx.matched("skill") })).value); }`, summary: "Run a solving step and submit its draft" },
] as const).flatMap(({ kind, use, name, body, summary }) => {
  if (!carrierEnabled(kind)) return [];
  const exampleLayer = defaultLayerForCarrier(kind, allowedLayers);
  const example = exampleLayer
    ? `\n${JSON.stringify({ changes: [{ op: "add", kind, name, body, summary, layer: exampleLayer }] })}`
    : "";
  return [`${kind}: ${use}${example}`];
}).join("\n\n");
const readableKinds = (["memory", "skill", "tool", "prompt", "subagent", "orchestration"] as const).filter(carrierEnabled);
const allowedActionOps = [
  "reflect_component",
  ...(evidenceEnabled ? ["read_process_evidence"] : []),
  ...(readableKinds.length ? ["read_component"] : []),
  ...(request.op === "propose" && carrierEnabled("tool") && (workspaceKernel || legacySandboxAvailable()) ? ["run_tool"] : []),
  ...(pythonWorkspace && carrierEnabled("tool") ? ["python_eval", ...(pythonWasi !== true ? ["run_process"] : [])] : []),
  ...(request.op === "propose" && carrierEnabled("skill") ? ["run_skill"] : []),
  ...(carrierEnabled("subagent") && request.allow_consult !== false ? ["consult"] : []),
];
const actionExamples = [
  'Change components during this task or review: {"action":{"op":"reflect_component","changes":[{"op":"add|revise|retire|restore","kind":"memory|skill|prompt|tool|subagent|orchestration","name":"component_name","body":"...","summary":"...","layer":"L1..L5","role":"invariant|sensor|probe|preflight|checker|digest","when":"invalid_streak>=1","readonly":true}]}}. For revise, "edits":[{"find":"unique old text","replace":"new text"}] replaces body. A revise of the active orchestration may instead pass "workflow_patch":{"planMethod":"...","planWhenHypothesesBelow":1,"maxRepairSteps":1,"evolveOn":[...]} to change one WORKFLOW_CONFIG key (planMethod is the plan-stage method text). "role"/"readonly" are optional for tools, "when" is optional for skills/prompts, and restore requires version.',
  ...(evidenceEnabled ? ['Read public run evidence: {"action":{"op":"read_process_evidence","source":"process","offset":0,"limit":5}}. Sources: process (actions, receipts, exposures, publications, requests), public (evaluations and failures), feedback (complete latest receipt including action_receipts), candidate (source and parent diff chunks; failed_candidate when present), components (exact version/result associations, not causal effects). Offsets address expanded records; next_offset continues the page. Optional where selects exact top-level scalar fields before paging (all conditions must match); omit it to read all records. No arbitrary file access.'] : []),
  ...(readableKinds.length ? [`Read an active component by kind (${readableKinds.join(", ")}) and name: ${JSON.stringify({
    action: { op: "read_component", kind: readableKinds[0], name: "component_name" },
  })}.`] : []),
  ...(request.op === "propose" && carrierEnabled("tool") && (workspaceKernel || legacySandboxAvailable())
    ? ['Run a tool for a calculation: {"action":{"op":"run_tool","name":"sample_count","args":{"samples":[10,20]}}}.'] : []),
  ...(pythonWorkspace && carrierEnabled("tool") && pythonWasi !== true && processPolicy.executables.length
    ? [`Run a program in the same isolated /scratch workspace: {"action":{"op":"run_process","argv":[${JSON.stringify(processPolicy.executables[0])},"-O2","/scratch/candidate.cpp","-o","/scratch/candidate"],"timeout_ms":${processPolicy.maxTimeoutMs}}}. Pass argv as an array, without a shell. ${processPolicy.promptHint} stdout, stderr and exit code return in the receipt.`] : []),
  ...(request.op === "propose" && carrierEnabled("skill")
    ? [`Apply a published skill directly (0 extra model calls): {"action":{"op":"run_skill","name":"skill_name"}} (returns its procedure for this turn; add "input":"..." only when you want a focused subcall).`] : []),
  ...(carrierEnabled("subagent") && request.allow_consult !== false
    ? [`Consult a read-only isolated analyst for spec/logic review, failure diagnosis, or a self-contained check: {"action":{"op":"consult","question":"..."}}. Its ephemeral sandbox cannot read or modify your /scratch files or publish tools; put needed snippets in question (or optional memories/skills/tools slices), and make persistent edits via python_eval. Omit name for a one-time investigation, or pass an existing subagent name; readonly_verify is optional. Use its conclusion to decide the next action.`] : []),
].join("\n");
const actionGuide = actionExamples
  ? `\n\nOptional intermediate actions (allowed action.op: ${allowedActionOps.join(", ")}; do NOT wrap final ${request.op === "propose" ? "candidate submission" : "changes array"} in "action"):\n${actionExamples}`
  : "";
const policyExample = `Minimal L5 source (patch the active // workflow-ts-v1 shown below, OR use // loop-policy-ts-v1):
// workflow-ts-v1
import type { WorkflowCtx } from "@harness/workflow";
export async function solveStep(ctx: WorkflowCtx) {
  const draft = await ctx.step({ skills: ctx.matched("skill") });
  return await ctx.submit(draft.value);
}
${request.seed_method_skill === false ? (options.policyInstructions ?? "").replace("universal scientific controls", "workflow controls") : options.policyInstructions ?? ""}`;
const candidateFormat = options.candidateFormat(request);
const wallRemainingMs = request.max_wall_ms == null ? null : Math.max(0, request.max_wall_ms - (Date.now() - runtimeStarted));
const plannedActionTurns = modelCalls >= modelCallLimit
  ? 0
  : Math.max(1, Math.min(8, request.max_turns ?? 1, modelCallLimit - modelCalls));
const decisionFacts = [
  `pass=${state.pass ?? 0}/${(settlement as any)?.result?.max_iterations ?? loop.max_iterations ?? 3}`,
  `phase=${effectivePhase}`,
  `no_progress_streak=${state.noProgress ?? 0}`,
  ...(activeControls.verifyBeforeSubmit ? ["verify_before_submit=true"] : []),
  ...(activeControls.compactThresholdRatio != null ? [`compact_ratio=${activeControls.compactThresholdRatio}`] : []),
  `remaining_model_calls=${request.remaining_model_calls === null ? "unmetered" : request.remaining_model_calls ?? 1}`,
  `remaining_wall_seconds=${wallRemainingMs == null ? "unmetered" : Math.floor(wallRemainingMs / 1000)}`,
  `remaining_local_actions=${plannedActionTurns}`,
  `submit_chances=${request.op === "propose" ? 1 : 0}`,
  `parent_cost=${JSON.stringify(costSummary("parent"))}`,
  `child_cost=${JSON.stringify(costSummary("child"))}`,
  `completion_verified=${objectiveCompletion.verified} (${objectiveCompletion.reason})`,
].join("; ");
const evolutionCooperation = allowedLayers.length > 0 && allowedCarriers.length > 0
  ? request.seed_method_skill === false
    ? "\nYou and the self-evolution review share one goal: higher-quality, more reliable solutions with less repeated effort. L1-L5 components and the plan-stage method (WORKFLOW_CONFIG.planMethod) remain editable."
    : "\nYou and the self-evolution review share one goal: higher-quality, more reliable solutions with less repeated effort. Ground hypotheses in L2 WorldState, encode repeatable checks as L1 invariant/sensor/probe tools, mount L3 skills via `when`, slice L4 subagents with evidence, and treat the plan-stage method (WORKFLOW_CONFIG.planMethod) and the stage order (L5 workflow) as editable when the method, not the candidate, is what fails."
  : "";
const system = request.op === "propose"
  ? `You are optimizing a candidate program that implements the task interface.${evolutionCooperation}\n${candidateFormat}${actionGuide}\n${allowedLayers.length && allowedCarriers.length ? 'When diagnosing regressions, competing hypotheses, or unfamiliar constraints, invoke relevant published skills/tools (`run_skill`/`run_tool`) or delegate an isolated check via `consult`. If feedback on this candidate should prompt a deeper review of your method, add "review_after_settle":true to the final candidate JSON. Otherwise omit it and continue directly after feedback.' : ''}\n${request.seed_method_skill === false ? "When the Python workspace is available, you may check the current candidate against public metrics before submitting." : "Before submitting, test a falsifiable expectation against the current candidate and public metrics, compare observed results, and use that evidence to choose the next edit: vary one factor when attributing an improvement, while after sustained no-progress consider reopening a non-best/root branch or switching the structural/algorithm-family hypothesis instead of repeating small edits."}`
  : `${request.seed_method_skill === false ? `Goal:
Review the L1-L5 harness after a scored attempt. Choose a concrete modification only when it is likely to help later task action. Keep L4 subagent and L5 workflow editing available. Completion requires objective evidence (completed=true, completion_check passed, or target_score met).

Focus on the evaluator feedback and process facts. If a repeatable gap is worth changing, choose a small, executable change that enters the next attempt's active loop.
A trigger is a solving situation: "use_when" must name when this change acts.

Review inputs: task, evaluator feedback, settlement, decision facts, WorldState, working trace, active harness and active workflow (L5).` : `Goal:
Review your own L1-L5 harness and working method after a scored attempt. Inspect how the attempt was produced—missing perception/measurement tools, unbalanced sub-metrics, confounded multi-factor edits, unverified assumptions, unused workspace/verification capabilities, or workflow gaps. Change the harness when a concrete improvement is likely to help a later task action; otherwise continue with the current method. Completion requires objective evidence (completed=true, completion_check passed, or target_score met); treat gains and plateaus alike as hypotheses.

Focus on the trigger, process facts, and sub-metric breakdown in the user briefing. Prefer small, low-friction, directly testable changes (such as a focused @tool sensor/checker, a concise WorldState law/hypothesis, a conditional skill, or a targeted workflow/edit revision) over speculative rewrites.
A trigger is a solving situation, not a topic: "use_when" must name the moment in the next attempt where this change acts (e.g. "when two consecutive invalid submissions fail the same check"), not the subject it describes.
A named component usually beats prose: prefer a tool or skill the next attempt can invoke or copy over a paragraph in always-on memory; a paragraph in always-on text is paid for on every run and travels badly.
When revising memory, replace/distill superseded iteration data rather than append (target <= 600 chars); retire obsolete or closed memories.
When evidence supports multiple coupled pieces, submit one atomic batch, e.g. [{"op":"add","kind":"tool","name":"boundary_check","role":"invariant","body":"def boundary_check(args): ..."},{"op":"add","kind":"memory","name":"boundary_law","verify":{"rule":"check:tool:boundary_check"},"body":"..."},{"op":"add","kind":"skill","name":"boundary_repair","when":"invalid_streak>=1","body":"..."}]. Supply real executable source and evidence; this is a shape example.

Review inputs:
- Task, Latest evaluator feedback (including sub-metrics and usage), Pass settlement, Decision facts, WorldState (Facts, SupportedLaws, unverified Hypotheses, Refuted counterexamples), Working trace, Active harness, and Active workflow (L5).`}
${policyExample}

Strategy review:
${strategyReview}

Output:
Evolution reply: JSON object with a "changes" array; [] means no additional change after this review. Use "continue":true only if another review turn is worth its cost. Include concise handoff metadata when useful:
- top-level "diagnosis": what capability or ${request.seed_method_skill === false ? "workflow" : "methodological"} gap in the current harness produced the observed limitation or uncertainty;
- optional "diagnostic_focus" (subset of ["repetition","stagnation","epistemicGaps","capabilityFriction","cognitiveProfile","resourceAndEvolution"]);
- per-change "rationale", "use_when", and an explicit ${request.seed_method_skill === false ? "expected outcome" : "falsifiable expectation"} (which next-attempt behavior, sub-metric, validity, or cost metric should improve so you can decide whether to keep, revise, or restore it after feedback).
${formatMetadataSchemaHint()}
${carrierEnabled("memory") && carrierEnabled("tool") ? '\nMemory can include "verify":{"rule":"check:tool:checker_name"} returning {status:"supported"|"counterexample"|"unknown", witness}.' : ""}${actionGuide}

Optimization targets:
A layer names the cognitive capability being improved (L1-L5). A carrier (kind) is how that capability is stored or executed. Any enabled carrier may implement any allowed layer.
${evolutionReview}
${request.seed_method_skill === false ? "Use Decision facts and process telemetry to locate a useful change, including when the latest candidate improved." : "Use Decision facts and process telemetry to locate where the solving process lacked measurement, hypothesis discipline, local verification, or control—even when the latest candidate improved."}

Component carriers (kind):
${carrierGuide}

Evolution path:
Trace a concrete process or deliverable-quality gap to a specific harness layer/carrier, apply the smallest sufficient change that enters the next attempt's active loop, and state how subsequent evaluator feedback will confirm or refute it. During a sustained plateau, prefer a structural or algorithm-family switch or reopening a non-best branch over another local edit; return to one-factor attribution once improvements resume.
The workflow (L5) declares the loop: the stage order, what each stage may consult, and the gate that opens a stage. Routing a capability into the stage that acts on it, moving a check before the stage it guards, or dropping a stage the attempt does not need are all workflow edits — patch the active workflow when the loop you would run differs from the one in force, and say so in one line when it already matches. Use read_component on the active orchestration for its complete source and WorkflowCtx API. A method can be carried by a skill passed to ctx.step or ctx.runAgent; the workflow can run a named subagent, inspect its returned evidence, and pass that evidence to the next ctx.step through instruction. Define a missing subagent with reflect_component before calling it. Change the full workflow source when the order or evidence flow changes; workflow_patch.planMethod changes only the plan instruction. A component no stage of the active workflow can reach is a shelf component; state which stage ("plan", "execute", "verify", "after settle") its "use_when" names.

Effect review:
Compare candidate validity, sub-metric and primary score gains (paired relative scores when available), component adoption (shown -> invoked -> changed action), and total effort to verify whether prior harness changes helped or should be revised/restored.`;
const worldStateSnapshot = evolutionSystem.worldState({ noProgressStreak: state.noProgress ?? 0 });
const matchedSkills = evolutionSystem.matchedComponents("skill", worldStateSnapshot);
const matchedSkillSet = new Set(matchedSkills.map(s => `${s.kind}/${s.name}`));
const selected = request.op === "propose" && activeUse
  ? visible.filter(item => item.kind === "orchestration" || matchedSkillSet.has(`${item.kind}/${item.name}`) || activeUse.some(ref => ref.kind === item.kind
    && ref.name === item.name && ref.version === item.version && ref.hash === item.hash)) : visible;
/** Read-only observation report appended to the event log before each request
 *  returns (#T5-Observe). Every field is built from already-recorded facts; a
 *  field with no data source is `null`, never interpolated. Carrier counts read
 *  `visible` (declared before the settle branch runs) so the report is complete
 *  for every operation. */
function buildContextReport(): Record<string, unknown> {
  // All six CARRIER_KINDS (including prompt, subagent, orchestration) can appear in `visible`
  // when published, enabled, and admitted.
  const carrierCounts: Record<string, number> = { memory: 0, skill: 0, prompt: 0, tool: 0, subagent: 0, orchestration: 0 };
  for (const item of visible) {
    const kind = String(item.kind ?? "");
    if (kind in carrierCounts) carrierCounts[kind]++;
  }
  const compactionCount = records(tracePath).filter(row => row.kind === "compaction" && row.request_id === requestId).length;
  const reviewSchedule = (state.reviewSchedule ?? null) as { scheduled?: boolean; source?: string; maxRounds?: number } | null;
  const defaultEvolution = adapter.describe().defaultEvolution;
  const settlementPass = (settlement as { result?: { pass?: number } } | undefined)?.result?.pass;
  return {
    unitId: evolutionSystem.continuity.snapshot().unitId,
    // Settles without feedback carry the pass in state.evaluatedPass (the
    // feedback-driven settlement result is absent there).
    pass: settlementPass ?? state.pass ?? state.evaluatedPass ?? null,
    activeWorkflow: (() => { const wf = evolutionSystem.activeWorkflow(); return wf ? { name: wf.name, version: wf.version, isDefault: wf.isDefault } : null; })(),
    evolution: {
      mode: reviewSchedule?.source ?? null,
      maxRounds: reviewSchedule?.maxRounds ?? defaultEvolution?.maxRounds ?? null,
      scheduled: reviewSchedule?.scheduled ?? false,
      source: reviewSchedule?.source ?? null,
    },
    carrierCounts,
    budgets: {
      remainingModelCalls: request.remaining_model_calls === null ? null : Math.max(0, (request.remaining_model_calls ?? 1) - modelCalls),
      remainingWallSeconds: reportWallRemainingSeconds(),
      parentCost: costSummary("parent"),
      childCost: costSummary("child"),
      submitChances: request.op === "propose" ? 1 : 0,
    },
    projectedChars,
    contextLimitTokens: request.context_window_tokens ?? null,
    compactionCount,
  };
}
function appendContextReport(): Record<string, unknown> {
  const payload = buildContextReport();
  evolutionSystem.append([{ unitId: evolutionSystem.continuity.snapshot().unitId, requestId, actor: request.op === "evolve" ? "review" : "task", kind: "context_report", payload }]);
  return payload;
}
if (request.op === "propose") {
  for (const item of matchedSkills) {
    if (!selected.some(s => s.kind === item.kind && s.name === item.name)) continue;
    components.recordRead(item.kind, item.name, 0, Number(state.pass ?? 0));
    evolutionSystem.append([{ unitId: worldStateSnapshot.unitId, requestId, actor: "task", kind: "receipt", payload: { component: item, injected: true, intervention: true } }]);
  }
}
const method = carrierEnabled("orchestration") && loop.method ? selected.find(item => item.kind === "skill" && item.name === loop.method && admitSkill(item).admissible) : undefined;
const memoryEvidence = (item: Component) => item.kind === "memory" ? {
  verification: item._host?.proof?.counterexample ? "counterexample"
    : item._host?.proof?.outcome ?? (Object.keys(item.verify ?? {}).length ? "pending" : "unverified"),
  verify: item.verify,
  proof: item._host?.proof,
} : {};
const mountTag = (item: Component) => {
  const role = item._host?.auto_scope?.role;
  if (item.kind === "tool") {
    if (isInvariantRole(role)) return `auto-runs before submission; callable as ${item.name}({"code": ...}) in python_eval or run_tool`;
    if (isSensorRole(role)) return "auto-runs on inputs/receipts -> WorldState facts";
    return `callable as ${item.name}(args) in python_eval or run_tool${item._host?.auto_scope?.readonly ? " [readonly]" : ""}`;
  }
  if (item.kind === "skill") {
    return matchedSkillSet.has(`${item.kind}/${item.name}`)
      ? `auto-mounted [when=${item.when}]`
      : item.when ? `index only [when=${item.when}]; read_component or run_skill on demand` : "index only; read_component or run_skill on demand";
  }
  if (item.kind === "prompt") return item.when ? `active when=${item.when}` : "active in system instructions";
  if (item.kind === "memory") return "active in context";
  if (item.kind === "subagent") return "available via consult (supports memories/skills/tools slices)";
  if (item.kind === "orchestration") return isWorkflowSource(item.body) ? "active self-modifying workflow" : "active loop policy";
  return "";
};
const memoryVerificationTag = (item: Component) => {
  if (item.kind !== "memory") return "";
  const v = memoryEvidence(item).verification;
  const churnHint = request.op === "evolve" && v === "unverified" && item.version >= 2
    ? `; revisions=${item.version} (unverified - verify via check:tool or leave unchanged)`
    : "";
  if (v === "unverified") return `; verification=unverified; hypothesis only - check against objective evidence${churnHint}`;
  if (v === "supported") return "; verification=supported; evidence-backed";
  return `; verification=${v}`;
};
const usageTag = (item: Component) => {
  if (request.op !== "evolve" || !["skill", "subagent", "tool"].includes(item.kind)) return "";
  const stats = evolutionSystem.componentUsage(item.kind, item.name);
  return stats.uses === 0
    ? `; uses=0 (unexercised; shown=${stats.shown})`
    : `; uses=${stats.uses} (v${item.version}=${stats.currentUses}; shown=${stats.shown})`;
};
const componentText = selected.map(item => `[${item.layer ?? item.kind} ${item.kind}/${item.name} v${item.version}; ${item.kind === "memory" ? `${item.body.length} chars; ` : ""}${item.status ?? "active"}${usageTag(item)}${memoryVerificationTag(item)}${mountTag(item) ? `; ${mountTag(item)}` : ""}] ${item.status === "contradicted" ? `COUNTEREXAMPLE: ${JSON.stringify(item._host?.proof?.counterexample)}\nClaim requiring revision: ` : ""}${item.kind === "orchestration" || request.op === "evolve" && item.kind === "tool" ? `${item.summary ?? ""} [read_component for source]` : item.kind === "skill" && !matchedSkillSet.has(`${item.kind}/${item.name}`) ? `${item.summary ?? ""} [hash=${item.hash}]` : item.body}`).join("\n\n");
const pendingEvolution = request.op === "evolve" && state.pendingEvolution?.unitId === Number(state.pass)
  ? state.pendingEvolution : undefined;
const trialStates = evolutionSystem.trials.all();
const indexedComponents = live.filter(item => carrierEnabled(item.kind));
const alwaysOnChars = indexedComponents.filter(item => ["memory", "prompt", "orchestration"].includes(item.kind))
  .reduce((total, item) => total + item.body.length, 0);
const componentCensus = `census: tools=${indexedComponents.filter(item => item.kind === "tool").length}, memories=${indexedComponents.filter(item => item.kind === "memory").length} (always-on ~${alwaysOnChars} chars), skills=${indexedComponents.filter(item => item.kind === "skill").length}, prompts=${indexedComponents.filter(item => item.kind === "prompt").length}, subagents=${indexedComponents.filter(item => item.kind === "subagent").length}, orchestration=${indexedComponents.filter(item => item.kind === "orchestration").length}`;
const componentIndex = [componentCensus, ...indexedComponents.map(item => {
  const usage = evolutionSystem.componentUsage(item.kind, item.name);
  const trial = trialStates.find(t => t.kind === item.kind && t.name === item.name && t.version === item.version && t.hash === item.hash);
  const cue = state.lastEvolutionHandoff?.changes.find(change => change.kind === item.kind && change.name === item.name && change.version === item.version)?.useWhen;
  const expanded = item.kind !== "orchestration" && (item.status === "contradicted"
    || Boolean(pendingEvolution?.focus?.some(focus => `${item.kind}/${item.name}`.includes(focus))));
  return `[${item.layer ?? item.kind} ${item.kind}/${item.name}@v${item.version}; role=${item._host?.auto_scope?.role ?? "-"}; when=${item.when ?? "-"}; cue=${cue ?? "-"}; uses=${usage.uses}; shown=${usage.shown}; trial_status=${trial?.status ?? "none"}; status=${item.status ?? "active"}] ${item.summary ?? ""}${expanded ? `\n${item.body}` : " [read_component for source]"}`;
})].join("\n");
const currentUnit = Number(state.pass ?? evolutionSystem.continuity.snapshot().unitId ?? 0);
const handoffAge = state.lastEvolutionHandoff ? Math.max(0, currentUnit - state.lastEvolutionHandoff.unitId) : 0;
const handoffItems = request.op === "propose" && state.lastEvolutionHandoff
  ? state.lastEvolutionHandoff.changes.filter(change => (change.retired && handoffAge <= 1)
    || selected.some(item => item.kind === change.kind && item.name === change.name && item.version === change.version))
  : [];
const handoffRenderedItems = handoffItems.map(change => {
  const autoMounted = ["prompt", "memory", "orchestration"].includes(change.kind)
    || (change.kind === "tool" && (isInvariantRole(change.role) || isSensorRole(change.role)));
  const uses = autoMounted ? 0 : evolutionSystem.componentUsage(change.kind as Kind, change.name).uses;
  const statusTag = change.retired ? "retired"
    : autoMounted ? "auto-mounted"
    : uses > 0 ? `exercised ${uses}x`
    : "uses=0 (not yet exercised)";
  return { change, autoMounted, uses, statusTag };
});
const hasUnexercisedOnDemand = handoffRenderedItems.some(entry => !entry.change.retired && !entry.autoMounted && entry.uses === 0);
const retainHandoff = request.op === "propose" && Boolean(state.lastEvolutionHandoff)
  && (handoffAge <= 2 || hasUnexercisedOnDemand)
  && (handoffRenderedItems.length > 0 || Boolean(state.lastEvolutionHandoff?.diagnosis));
const handoffBlock = retainHandoff
  ? `Latest evolution handoff (unit ${state.lastEvolutionHandoff!.unitId}; strategic intent from self-evolution):\n${state.lastEvolutionHandoff!.diagnosis ? `Strategy/Diagnosis: ${state.lastEvolutionHandoff!.diagnosis}\n` : ""}${handoffRenderedItems.map(({ change, statusTag }) => `- ${change.kind}/${change.name}@v${change.version}${change.role ? ` [role=${change.role}]` : ""}${change.retired ? " (retired)" : ""}: ${change.summary || "no summary"} [${statusTag}]${change.rationale ? ` | why: ${change.rationale}` : ""}${change.useWhen ? ` | use_when: ${change.useWhen}` : ""}${change.expectation ? ` | falsifiable expectation: ${change.expectation}` : ""}`).join("\n")}\n\n`
  : "";
const settledContext = [
  `latestAuthoritativeOutcome: ${JSON.stringify(evolutionSystem.continuity.snapshot().operational.latestAuthoritativeOutcome ?? null).slice(0, 500)}`,
  renderWorldState(worldStateSnapshot).slice(0, request.op === "evolve" ? 2000 : 1600),
  renderFocusedDiagnostics(currentDiagnostics, effectiveDiagnosticFocus, request.op === "evolve" ? undefined : "task").slice(0, request.op === "evolve" ? 1200 : 800),
  ...(request.op === "evolve" ? [factLedger.render({ scope: "run", maxChars: 500 }).slice(0, 500), episodeStore.render(300, "history.jsonl").slice(0, 300)] : []),
].filter(Boolean).join("\n");
// Host-computed comparison facts (zero agent burden): sub-metric deltas/spread vs the
// last valid parent, and structural coupling of the last edit. Derived only from public
// evaluator rows; no domain knowledge, no agent-provided analysis.
function numericSubMetrics(metrics: unknown): Record<string, number> {
  if (!metrics || typeof metrics !== "object" || Array.isArray(metrics)) return {};
  const out: Record<string, number> = {};
  for (const [key, value] of Object.entries(metrics as Record<string, unknown>)) {
    if (typeof value === "number" && Number.isFinite(value)) out[key] = value;
  }
  return out;
}
function priorValidMetrics(iteration: number): { metrics: Record<string, number>; record: Record<string, unknown> | null } {
  const rows = publicHistory.filter(row => typeof row.iteration === "number"
    && Number.isInteger(Number(row.iteration)) && Number(row.iteration) < Number(iteration)
    && row.valid === true);
  for (let i = rows.length - 1; i >= 0; i--) {
    const metrics = numericSubMetrics(rows[i].metrics);
    if (Object.keys(metrics).length) return { metrics, record: rows[i] };
  }
  return { metrics: {}, record: null };
}
function comparisonIdentity(record: Record<string, unknown> | null | undefined) {
  const iteration = typeof record?.iteration === "number" && Number.isInteger(record.iteration) ? record.iteration : null;
  return { iteration,
    sha256: typeof record?.sha256 === "string" && /^[a-f0-9]{64}$/i.test(record.sha256) ? record.sha256 : null,
    sourceRef: iteration === null ? null : `history.jsonl#iteration-${iteration}` };
}
function computeComparisonFacts(): Record<string, unknown> | null {
  const feedback = request.feedback as Record<string, unknown> | undefined;
  const metrics = numericSubMetrics(feedback?.metrics);
  const iteration = Number(feedback?.iteration ?? request.pass_result?.pass ?? -1);
  const previous = priorValidMetrics(iteration);
  const parent = previous.metrics;
  const reserved = new Set(["valid", "improved", "completed", ...(adapter.reservedMetricKeys?.() ?? [])]);
  const deltas: Array<{ metric: string; before: number; after: number; delta: number;
    ratio?: number | string; relative_gap?: number }> = Object.entries(metrics)
    .filter(([key]) => !reserved.has(key))
    .flatMap<{ metric: string; before: number; after: number; delta: number; ratio?: number | string;
      relative_gap?: number }>(([key, current]) => {
      if (!(key in parent)) return [];
      const before = parent[key];
      if (before === 0) return [{ metric: key, before, after: current, delta: current - before,
        ratio: current > 0 ? "undefined (parent=0)" : undefined }];
      return [{ metric: key, before, after: current, delta: current - before,
        ratio: Math.abs(current / before), relative_gap: current / before - 1 }];
    });
  const spread = deltas.length ? (() => {
    const gaps = deltas.map(d => Math.abs(Number(d.ratio)) === 0 ? Infinity : Math.abs(Number(d.ratio)))
      .filter(v => Number.isFinite(v));
    return gaps.length >= 2 ? { min_ratio: Math.min(...gaps), max_ratio: Math.max(...gaps),
      imbalance_ratio: Math.max(...gaps) / Math.max(1e-9, Math.min(...gaps)) } : null;
  })() : null;
  const weakest = deltas.filter(d => Number(d.ratio) < 1 || (d.before === 0 && Number(d.after) === 0))
    .sort((a, b) => Number(a.ratio) - Number(b.ratio)).slice(0, 3)
    .map(d => `${d.metric}: ${d.before} -> ${d.after}`);
  const candidate = feedback?.candidate ? publicHistory.find(row => row.candidate === feedback.candidate) : undefined;
  const coupling: Record<string, unknown> = {};
  const evidence = (request.candidate_evidence ?? {}) as Record<string, unknown>;
  const diff = typeof evidence.diff === "string" ? evidence.diff : typeof candidate?.diff === "string" ? candidate.diff : "";
  if (diff) {
    const hunks = diff.split("\n").filter(line => line.startsWith("@@"));
    const added = diff.split("\n").filter(line => line.startsWith("+") && !line.startsWith("+++"));
    const removed = diff.split("\n").filter(line => line.startsWith("-") && !line.startsWith("---"));
    coupling.hunks = hunks.length;
    coupling.added_lines = added.length;
    coupling.removed_lines = removed.length;
    coupling.multi_region = hunks.length > 1;
    coupling.changed_regions = hunks.slice(0, 5).map(hunk => hunk.slice(0, 80));
  }
  const declaredEdits = (request as ServeRequest & { edits?: unknown }).edits;
  const edits = Array.isArray(declaredEdits) ? declaredEdits.length : undefined;
  if (edits !== undefined) coupling.declared_edits = edits;
  if (!deltas.length && !Object.keys(coupling).length) return null;
  return {
    ...(deltas.length ? { comparison_source: { basis: "previous_valid", before: comparisonIdentity(previous.record), after: comparisonIdentity(feedback) } } : {}),
    ...(deltas.length ? { sub_metric_delta: deltas.slice(0, 12), ...(spread ? { spread } : {}), ...(weakest.length ? { weakest_metrics: weakest } : {}) } : {}),
    ...(Object.keys(coupling).length ? { change_coupling: { ...coupling, note: coupling.multi_region || (Number(coupling.declared_edits) ?? 0) > 1 ? "multi-factor edit: single-factor comparison with parent is confounded" : "single-region edit" } } : {}),
  };
}
const comparisonFacts = request.op === "propose" || request.op === "evolve" ? computeComparisonFacts() : null;
const comparisonFactsBlock = comparisonFacts
  ? `\nComparison facts (host-computed from evaluator history; descriptive, not causal): ${JSON.stringify(comparisonFacts).slice(0, 1400)}`
  : "";
const reviewFeedback = request.feedback ? Object.fromEntries(Object.entries(request.feedback)
  .filter(([key]) => key !== "action_receipts" && key !== "receipts" && !(request.op === "propose" && key === "latest_failure"))
  .map(([key, value]) => typeof value === "string" && value.length > 1500
    ? [key, `${value.slice(0, 1500)} ... [truncated; query read_process_evidence source=feedback]`] : [key, value])) : undefined;
const loopSpecView = orchestration && !isExecutablePolicy(orchestration.body) && !isWorkflowSource(orchestration.body)
  ? loop : { mode: effectivePhase, ...(Object.keys(activeControls).length ? { controls: activeControls } : {}) };
const controlTags = [
  activeControls.verifyBeforeSubmit ? "verifyBeforeSubmit=true" : "",
].filter(Boolean);
const attentionBlock = request.op === "evolve"
  ? `\n\nDiagnostic fact inventory (host-computed counts and identities at review time; zero values shown as 0; the host draws no conclusions and every L1-L5 carrier stays available; the focused JSON of agent-selected lenses is in the settled-evidence index):\n${diagnosticFactInventory.join("\n")}`
  : "";
const activeWorkflow = evolutionSystem.activeWorkflow();
// The loop is a decision the attempt can act on, so its identity and opening stages are resident in
// both requests; the full source stays one read_component away instead of being paid on every turn.
const defaultWorkflowConfigLine = activeWorkflow.isDefault
  ? activeWorkflow.body.split("\n").find(line => line.includes("const WORKFLOW_CONFIG"))
  : undefined;
const workflowConfigMatch = /const WORKFLOW_CONFIG: [^=]+ = (\{[^;]+\});/s.exec(activeWorkflow.body);
const workflowConfig = workflowConfigMatch ? JSON.parse(workflowConfigMatch[1]!) as Record<string, unknown> : null;
if (workflowConfig) delete workflowConfig.stepEffort;
const workflowConfigLine = workflowConfig ? `WORKFLOW_CONFIG: ${JSON.stringify(workflowConfig)}` : "WORKFLOW_CONFIG unavailable; read_component for full source";
const workflowHead = request.op === "evolve"
  ? `Active workflow (L5 ${activeWorkflow.name}@v${activeWorkflow.version}${activeWorkflow.isDefault ? " [default]" : ""}; editable via // ${WORKFLOW_FORMAT}; read_component for full source):\n${workflowConfigLine}\nworkflow_patch example: {"workflow_patch":{"planMethod":"..."}}. consultOnInvalid/consultOnNoProgress automatically invoke published subagent components when present.\n${activeWorkflow.body.slice(0, 4000)}${activeWorkflow.body.length > 4000 ? "\n[read_component for full source]" : ""}`
  : request.op === "propose" && activeWorkflow.isDefault && defaultWorkflowConfigLine
  ? `Active workflow (L5 ${activeWorkflow.name}@v${activeWorkflow.version} [default]; editable via // ${WORKFLOW_FORMAT}; read_component for full source):\n${defaultWorkflowConfigLine}\n[read_component for full source]`
  : `Active workflow (L5 ${activeWorkflow.name}@v${activeWorkflow.version}${activeWorkflow.isDefault ? " [default]" : ""}; editable via // ${WORKFLOW_FORMAT}; read_component for full source):\n${activeWorkflow.body.slice(0, request.op === "propose" ? 1400 : 4000)}${activeWorkflow.body.length > (request.op === "propose" ? 1400 : 4000) ? "\n[read_component for full source]" : ""}`;
const workflowBlock = request.op === "evolve" ? `\n\n${workflowHead}` : "";
const workingTraceBlock = request.op === "evolve" && state.lastWorkingTrace
  ? `\n\nLatest solving trace (hot context from propose):\n${JSON.stringify(state.lastWorkingTrace)}` : "";
function compactEvaluatedHistory(rawHistory: string, latestFeedback?: Record<string, unknown>,
  historyRecords?: Array<Record<string, unknown>>): string {
  let parsed: Array<Record<string, unknown>>;
  if (historyRecords && historyRecords.length > 0) {
    parsed = historyRecords;
  } else {
    const lines = rawHistory.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    if (!lines.length) return "";
    parsed = [];
    for (const line of lines) {
      if (!line.startsWith("{")) return rawHistory.slice(-3500);
      try {
        const row = JSON.parse(line);
        if (!row || typeof row !== "object" || Array.isArray(row)) return rawHistory.slice(-3500);
        parsed.push(row as Record<string, unknown>);
      } catch { return rawHistory.slice(-3500); }
    }
  }
  const latestIter = typeof latestFeedback?.iteration === "number" ? latestFeedback.iteration : undefined;
  const latestReqId = typeof latestFeedback?.process_request_id === "string" ? latestFeedback.process_request_id : undefined;
  const priorRows = parsed.filter(row => {
    if (row.kind === "review_schedule") return false;
    if (latestIter !== undefined && row.iteration === latestIter && row.kind === undefined) return false;
    if (latestReqId && row.process_request_id === latestReqId && row.kind === undefined) return false;
    return true;
  });
  if (!priorRows.length) return "(covered by latest feedback below)";
  const compactRows = priorRows.map(row => {
    if (row.kind) {
      const applied = Array.isArray(row.applied)
        ? row.applied.map((item: unknown) => {
          const entry = item as Record<string, unknown> | null;
          return entry && typeof entry === "object"
            ? `${String(entry.kind ?? "?")}/${String(entry.name ?? "?")}@v${String(entry.version ?? "?")}${entry.retired ? " (retired)" : ""}`
            : String(item);
        })
        : undefined;
      return JSON.stringify({
        kind: row.kind,
        ...(row.iteration !== undefined ? { iteration: row.iteration } : {}),
        ...(row.after_iteration !== undefined ? { after_iteration: row.after_iteration } : {}),
        ...(row.operation !== undefined ? { operation: row.operation } : {}),
        ...(applied?.length ? { applied } : {}),
        ...(typeof row.error === "string" && row.error ? { error: row.error.slice(0, 200) } : {}),
      });
    }
    const {
      metrics: _metrics,
      paired: _paired,
      submission: _submission,
      precheck_checks: _checks,
      precheck_request_id: _precheckReqId,
      process_request_id: _procReqId,
      action_receipts: _receipts,
      receipts: _r,
      proposal_usage: _proposalUsage,
      usage: _usage,
      projected_reasoning_chars: _projectedReasoning,
      components_shown: _componentsShown,
      ...summary
    } = row;
    if (typeof summary.candidate === "string") summary.candidate = basename(summary.candidate);
    if (typeof summary.parent === "string") summary.parent = basename(summary.parent);
    if (typeof summary.sha256 === "string") summary.sha256 = summary.sha256.slice(0, 12);
    if (typeof summary.validation_diagnostic === "string") {
      if (summary.validation_diagnostic) summary.validation_diagnostic = summary.validation_diagnostic.slice(0, 200);
      else delete summary.validation_diagnostic;
    }
    if (typeof summary.decision === "string") {
      if (summary.decision) summary.decision = summary.decision.slice(0, 300);
      else delete summary.decision;
    }
    return JSON.stringify(summary);
  });
  const kept: string[] = [];
  let chars = 0;
  for (let i = compactRows.length - 1; i >= 0; i--) {
    const entry = compactRows[i]!;
    if (kept.length && chars + entry.length + 1 > 2500) break;
    kept.push(entry);
    chars += entry.length + 1;
  }
  return kept.reverse().join("\n");
}
const compactHistory = request.op === "propose"
  ? compactEvaluatedHistory(request.history, request.feedback as Record<string, unknown> | undefined, publicHistory.length > 0 ? publicHistory : undefined)
  : "";
const sameArtifactFeedback = request.feedback?.same_artifact_scores as { observations?: number; min?: number; max?: number } | undefined;
const rawProposeFacts = request.op === "propose" && options.proposeFacts ? options.proposeFacts(request) : [];
const proposeExtraFacts = (Array.isArray(rawProposeFacts) ? rawProposeFacts : [rawProposeFacts]).filter((fact): fact is string => typeof fact === "string" && fact.length > 0);
const proposeSessionProgress = [
  `pass=${state.pass ?? 0}/${(settlement as any)?.result?.max_iterations ?? loop.max_iterations ?? 3}`,
  `no_progress_streak=${state.noProgress ?? 0}`,
  `remaining_model_calls=${request.remaining_model_calls === null ? "unmetered" : request.remaining_model_calls ?? 1}`,
  `remaining_wall_seconds=${wallRemainingMs == null ? "unmetered" : Math.floor(wallRemainingMs / 1000)}`,
  `remaining_local_actions=${plannedActionTurns}`,
  `submit_chances=1`,
  `parent_cost=${JSON.stringify(costSummary("parent"))}`,
  `child_cost=${JSON.stringify(costSummary("child"))}`,
  ...(sameArtifactFeedback && typeof sameArtifactFeedback.observations === "number" && sameArtifactFeedback.observations >= 2
    ? [`same_artifact_scores=${JSON.stringify(sameArtifactFeedback)}`] : []),
  ...proposeExtraFacts,
].join("; ");
let user = request.op === "propose"
  ? `Task:
${request.task}\n\nCurrent edit base ${JSON.stringify(request.candidate_evidence ?? {})} (edits apply to this source; reviewed failures may be a different version):\n${request.code}\n\nEvaluated history:\n${compactHistory}\n\n${settledContext ? `Settled evidence index:\n${settledContext}\n\n` : ""}${comparisonFactsBlock}${handoffBlock}Active harness:\n${componentText.slice(0, 5000)}\n\n${workflowHead}\n\n${actionContextStrip({ check: String((settlement as any)?.result?.facts?.join("; ") ?? "initial candidate"), focus: graph.goal ?? "improve valid score" })}\nSession progress: ${proposeSessionProgress}.\nCurrent phase: ${effectivePhase}${controlTags.length ? ` (${controlTags.join(", ")})` : ""}; bound method: ${method ? `skill/${method.name}@v${method.version}` : "none"}.`
  : `Evolve Briefing\nTrigger and focus: ${JSON.stringify({ trigger: pendingEvolution?.trigger ?? (request.feedback?.valid === false ? "invalid" : request.model_failure ? "model_failure" : request.feedback?.score_record_improved ? "improved" : "no_progress"), focus: pendingEvolution?.focus })}\nTask: ${request.task}\nAuthoritative evaluator: ${JSON.stringify(reviewFeedback)}\nSettlement and baseline: ${JSON.stringify({ result: (settlement as any)?.result, decision: (settlement as any)?.decision, components: (settlement as any)?.components, trials: evolutionSystem.trials.all().map(({ kind, name, version, status, remaining, baselineScore, deltas }) => ({ kind, name, version, status, remaining, baselineScore, deltas })), baseline: options.baselineScore?.(request), score: latestFeedbackScore, ...(adapter.evolutionBaseline?.() ?? {}) })}${comparisonFacts ? `\nComparison facts (host-computed from evaluator history; descriptive, not causal): ${JSON.stringify(comparisonFacts).slice(0, 1400)}` : ""}\nComponent attribution (shown -> used -> subsequent evaluator score/time change; descriptive, not causal): ${JSON.stringify(request.op === "evolve" ? evolutionSystem.componentAttribution(8) : []).slice(0, 1600)}\nWorldStateSnapshot: ${JSON.stringify(worldStateSnapshot)}\nWorking trace: ${JSON.stringify(state.lastWorkingTrace ?? null)}\nComponent index (read_component for full sources):\n${componentIndex}${workflowBlock}\nDecision facts: ${decisionFacts}${attentionBlock}${state.recovery ? `\nPrevious review outcome: ${state.recovery}` : ""}`;
if (request.op === "propose" && method) user += `\n\nBound method skill/${method.name}@v${method.version}:\n${method.body}`;

if (request.op === "propose" && request.feedback)
  user += `\n\nLatest authoritative evaluator feedback:\n${JSON.stringify(reviewFeedback)}`;
if (latestFailure && request.op === "propose") {
    const duplicateEvolveFailure = request.feedback?.valid === false
    && Number((latestFailure as Record<string, unknown>).iteration ?? -1) === Number(request.feedback.iteration ?? -2);
  if (!duplicateEvolveFailure) {
    user += `\n\nLatest failed evaluation (may differ from the current edit base):\n${JSON.stringify(latestFailure)}${evidenceSources.failed_candidate ? "\nQuery source failed_candidate for the exact submitted source." : ""}`;
  }
  const failedSource = evidenceSources.failed_candidate?.filter(row => row.field === "code")
    .sort((a, b) => Number(a.char_offset) - Number(b.char_offset)).map(row => row.text).join("");
  if (failedSource) user += `\n\nFailed candidate source:\n${failedSource.length <= 4000 ? failedSource : failedSource.slice(0, 2500) + "\n[Source truncated; read source failed_candidate for the complete submitted bytes.]"}`;
}
if (evidenceEnabled) user += `\n\nprocess_evidence:\n${JSON.stringify(request.op === "evolve" ? evidenceIndex : {
  sources: evidenceIndex.sources,
  component_outcomes: evidenceIndex.component_outcomes,
  recent_actions: evidenceIndex.recent_actions,
  recent_failures: evidenceIndex.recent_failures,
})}`;
recordProcess({ type: "exposure", components: selected.map(item => ({ kind: item.kind, name: item.name, version: item.version, hash: item.hash })),
  candidate: evidenceIndex.candidate });
const apiBase = request.api_base.replace(/\/+$/, "");
const promptComponents = carrierEnabled("prompt") ? selected.filter(item => item.kind === "prompt") : [];
const owner = request.op;
const transcript = histories[owner];
// Request-local control is retained in the audit history but never instructs a later request.
// The prefix checks migrate histories written before request_control was recorded.
const reusableHistory = transcript.flatMap(message => {
  if (message.request_control === "final_submission" || message.request_control === "thinking_cap_recovery"
    || message.request_control === "format_recovery"
    || message.role === "user" && message.content.startsWith("One final submission call remains.")) return [];
  if (message.request_control === "budgeted_receipt" || message.role === "user" && message.content.startsWith("Action receipt: ") && message.content.includes("\nRemaining budget: "))
    return [{ ...message, content: message.content.split("\nRemaining budget: ")[0]! }];
  return [message];
});
const projection = projectServeHistory(reusableHistory, state.projections[owner], request.reasoning_projection === true);
state.projections[owner] = projection.state;
projectedChars = projection.metrics.removedChars;
if (projection.metrics.warning) process.stderr.write(`${projection.metrics.warning}\n`);
const cycleId = owner === "propose" ? `candidate-${state.cycle}` : `evolution-${state.evolutionCycle}`;
const allowAgentStop = request.allow_agent_stop !== false;
const thinkingGuidance = request.op === "evolve"
  ? request.seed_method_skill === false
    ? "Keep internal thinking concise and focused on the harness or workflow rather than solving the task in your head. Do not hand-write full candidate implementations or derive numeric constants in thought. Change the method only when the evidence suggests it will help later task action."
    : 'Keep internal thinking concise and focused on harness, measurement, method, or workflow improvements rather than solving the task in your head. Do not hand-write full candidate implementations or derive numeric constants in thought. If evidence supports a repeatable improvement, commit one focused, verifiable change batch; otherwise return changes: [].'
  : request.seed_method_skill === false
    ? "Keep internal thinking concise and decisive. Do not hand-simulate large algorithms or compute constants in thought; use python_eval or available tools early for small checks, then submit the candidate."
    : "Keep internal thinking concise and decisive. Do not hand-simulate large algorithms or compute constants in thought; obtain evidence for small verified steps, then commit cleanly. Carry key hypotheses, excluded alternatives, and the next expected result in one or two visible sentences or in memory, skills, or tools.";
const systemMessage = { role: "system", content: `${workspaceKernel && carrierEnabled("tool") ? options.workspaceInstructions : ""}${system}${allowAgentStop ? '\nYou may end the whole search with {"stop":true,"reason":"...","evidence":["reference"]} instead of a candidate or changes. This differs from ending only this review.' : ""}\n${thinkingGuidance}` };
// Preserve cycle_id and settled_content across projectServeHistory (whose own output strips them)
// so compactPriorMessages compacts older turns cleanly without evicting prior cycles.
const priorMessages = compactPriorMessages(
  projection.messages.map(({ action_id, request_control, ...message }, index) => ({
    ...message,
    ...(reusableHistory[index]?.cycle_id ? { cycle_id: reusableHistory[index]!.cycle_id } : {}),
    ...(reusableHistory[index]?.settled_content !== undefined ? { settled_content: reusableHistory[index]!.settled_content } : {}),
  })),
  request.op === "evolve" ? 6000 : 12000,
).map(({ cycle_id: _cycleId, settled_content: _settled, ...message }) => message);
const messages: ServeMessage[] = [systemMessage, ...priorMessages, { role: "user", content: user }];
let historyStart = messages.length - 1;
let savedMessages = historyStart + 1;
function checkpointHistory() {
  transcript.push(...messages.slice(savedMessages).map(message => ({ ...message, cycle_id: cycleId })));
  savedMessages = messages.length;
  writeFileSync(statePath, JSON.stringify(state));
}
let recoverySubmission = false;
let activeWorkflowAbort: AbortSignal | undefined;
type ConsultToolCall = { id: string; type: string; function: { name: string; arguments: string } };
type ModelMessage = ServeMessage & { tool_calls?: ConsultToolCall[]; tool_call_id?: string };
async function callModel(input: ModelMessage[], scope: string = owner, signal?: AbortSignal, offerPython = false) {
  signal = signal ?? activeWorkflowAbort;
  if (signal?.aborted) throw Error("workflow aborted");
  checkpointHistory();
  let response: { status: number; text: string };
  const retryCount = scope === "compaction" ? 0 : Math.max(0, request.retries ?? 0);
  const started = Date.now();
  // The byte estimate is a starting point. Successful usage and context errors
  // calibrate it for this provider across the cold-started operations.
  const contextLimit = request.context_window_tokens;
  const reserve = contextLimit == null ? 0 : Math.min(Math.max(8192, Math.ceil(contextLimit / 10)), Math.floor(contextLimit / 4));
  const tokensPerByte = Math.max(1 / 3, state.contextTokensPerByte ?? 0);
  const desiredOutput = request.max_tokens === null ? 2048 : Math.min(outputTokenLimit, Math.max(2048, Math.floor(outputTokenLimit * 0.75)));
  let providerInput = input;
  const compactCurrent = (ratio: number) => {
    const keep = (text: string, label: string) => text.length <= ratio ? text
      : `${text.slice(0, Math.max(0, Math.floor(ratio * 0.65)))}\n[${label} indexed; consult the available evidence tools for complete source]\n${text.slice(-Math.max(0, Math.floor(ratio * 0.2)))}`;
    const core = `Task:\n${request.task}\n\nLatest authoritative evaluator feedback:\n${JSON.stringify(reviewFeedback ?? {})}\n\nLatest failed evaluation:\n${JSON.stringify(latestFailure ?? {})}\n\nComparison facts:\n${JSON.stringify(comparisonFacts ?? {})}\n\nOpen questions:\n${JSON.stringify(evolutionSystem.continuity.snapshot().epistemic.openQuestions.filter(q => q.status === "open"))}`;
    const details = request.op === "propose"
      ? `\n\nCurrent edit base ${JSON.stringify(request.candidate_evidence ?? {})}:\n${keep(request.code ?? "", "candidate source")}\n\nHistory:\n${keep(request.history, "history")}`
      : `\n\nPass settlement:\n${JSON.stringify((settlement as any)?.result ?? {})}\n\nWorking trace:\n${JSON.stringify(state.lastWorkingTrace ?? null)}`;
    const continuityExcerpt = input.slice(1, -1).filter(message => message.role === "user")
      .map(message => message.content).slice(-2).join("\n").slice(-1000);
    const context = request.op === "evolve" ? `\n\nRecent continuity:\n${continuityExcerpt.slice(0, 300)}`
      : `\n\nActive harness:\n${keep(componentText, "component details")}\n\nSettled evidence:\n${keep(settledContext, "settled evidence")}\n\nRecent continuity:\n${continuityExcerpt}`;
    providerInput = [input[0], { role: "user", content: core + details + context }];
  };
  const estimateInputBytes = (view: typeof input) => Buffer.byteLength(JSON.stringify(view.map((msg, idx) => {
    if (idx === view.length - 1 || msg.signature || msg.encrypted_content || msg.redacted) return msg;
    const { reasoning_content: _rc, reasoning: _r, thinking: _t, ...rest } = msg;
    return rest;
  })), "utf8");
  const fitsWindow = (view: typeof input) => contextLimit == null ||
    Math.ceil(estimateInputBytes(view) * tokensPerByte) + 8 * view.length + desiredOutput + reserve <= contextLimit;
  let omittedExchanges = 0;
  let compactedSources = 0;
  if (contextLimit != null && input === messages) {
    const older = input.slice(1, historyStart);
    const current = input.slice(historyStart);
    const fits = () => {
      const view = [input[0], ...older, ...current];
      const estimatedTokens = Math.ceil(estimateInputBytes(view) * tokensPerByte) + 8 * view.length;
      return !evolutionSystem.control.preCompact({
        estimatedTokens,
        contextLimit,
        reserveTokens: reserve,
        desiredOutputTokens: desiredOutput,
      }).shouldCompact;
    };
    if (!fits()) for (let index = 0; index < older.length; index++) {
      const saved = transcript[index];
      if (saved?.role === "assistant" && saved.settled_content !== undefined
          && ![saved.signature, saved.encrypted_content, saved.redacted].some(Boolean)
          && older[index].content !== saved.settled_content) {
        older[index] = { ...older[index], content: saved.settled_content };
        compactedSources++;
      }
    }
    if (older.length && !fits()) {
      const tailBudget = Math.max(0, Math.floor((contextLimit - reserve - desiredOutput) / tokensPerByte)
        - estimateInputBytes([input[0], ...current]) - 7000);
      const grouped = older.map((message, index) => ({ ...message, cycle_id: transcript[index]?.cycle_id }));
      const cut = selectCompactionCut(grouped, tailBudget);
      const prefix = older.slice(0, cut);
      const decisions = prefix.flatMap(message => {
        if (message.role === "assistant" && message.settled_content) return [message.settled_content];
        if (message.role === "assistant") {
          try {
            const value = JSON.parse(message.content);
            return typeof value.decision === "string" ? [value.decision] : [];
          } catch { return []; }
        }
        return message.role === "user" && message.content.includes("Evidence and counterexamples (source logs remain authoritative):") ? [message.content] : [];
      }).join("\n");
      const latestSettlement = [...prefix].reverse().find(message => message.content.startsWith("Settlement receipt:"));
      const evidence = [factLedger.render({ scope: "run", maxChars: 2000 }), decisions,
        latestSettlement?.content.slice(0, 220)].filter(Boolean).join("\n");
      const episodes = episodeStore.render(1200, "history.jsonl");
      const summaryInput = [{ role: "system", content: SEMANTIC_COMPACTION_PROMPT },
        { role: "user", content: JSON.stringify(prefix.map(({ role, content }) => ({ role, content }))) }];
      const canSummarize = modelCalls + 2 <= modelCallLimit
        && Math.ceil(Buffer.byteLength(JSON.stringify(summaryInput)) * tokensPerByte) + 2048 + reserve <= contextLimit;
      const compacted = await compactSemanticHistory({ messages: prefix, keepRecentBudget: 0, evidence, episodes,
        canSummarize, continuity: evolutionSystem.continuity, timeoutMs: Math.min(60000, request.timeout_ms ?? 60000),
        summarize: async (_prompt, _history, signal) => (await callModel(summaryInput, "compaction", signal)).content ?? "" });
      const continuity = { role: "user", content: compacted.summary };
      appendFileSync(tracePath, JSON.stringify({ kind: "compaction", owner, mode: compacted.mode,
        failure: compacted.failure, cut: compacted.cut, summary: continuity.content }) + "\n");
      if (latestSettlement && !continuity.content.includes("Settlement receipt:"))
        continuity.content += `\n${latestSettlement.content.slice(0, 220)}`;
      older.splice(0, cut, continuity);
      omittedExchanges = cut;
      transcript.splice(0, cut, continuity);
      input.splice(1, cut, continuity);
      savedMessages += 1 - cut;
      historyStart += 1 - cut;
      writeFileSync(statePath, JSON.stringify(state));
    }
    if ((compactedSources || omittedExchanges) && providerInput === input) providerInput = [input[0], ...older, ...current];
  }
  let inputBytes = estimateInputBytes(providerInput);
  let inputEstimate = Math.ceil(inputBytes * tokensPerByte) + 8 * providerInput.length;
  let outputLimit = contextLimit == null ? outputTokenLimit : Math.min(outputTokenLimit,
    Math.max(0, contextLimit - inputEstimate - reserve));
  if (scope === "compaction") outputLimit = Math.min(outputLimit, 1024);
  const minOutput = Math.min(256, outputTokenLimit);
  if (outputLimit < minOutput && input === messages && contextLimit != null) {
    compactCurrent(Math.max(256, Math.floor((contextLimit - reserve - minOutput) / tokensPerByte / 4)));
    inputBytes = estimateInputBytes(providerInput);
    inputEstimate = Math.ceil(inputBytes * tokensPerByte) + 8 * providerInput.length;
    outputLimit = Math.min(outputTokenLimit, Math.max(0, contextLimit - inputEstimate - reserve));
  }
  if (outputLimit < minOutput)
    throw Error(`model input exceeds configured context window: estimated_input_tokens=${inputEstimate}, context_window_tokens=${contextLimit}`);
  const rawMaxReasoningChars = reasoningCharCap(request);
  const maxReasoningChars = scope === owner && !recoverySubmission && typeof rawMaxReasoningChars === "number" && rawMaxReasoningChars > 0
    ? rawMaxReasoningChars : 0;
  let contextRetried = false;
  let emptyRetried = false;
  let effortRetried = false;
  for (let attempt = 0; ; attempt++) {
    if (modelCalls >= modelCallLimit) throw budgetExhaustedError("model_calls", "model call budget exhausted");
    const wallLeft = request.max_wall_ms == null ? Infinity : request.max_wall_ms - (Date.now() - runtimeStarted);
    if (wallLeft <= 0) throw budgetExhaustedError("wall", "wall time budget exhausted");
    const wireInput = providerInput.map(({ request_control: _control, cycle_id: _cycleId, ...message }) => message);
    modelCalls++;
    const reasoningEffort = evolutionSystem.control.beforeModelCall({
      model: request.model,
      scope: scope as ReasoningScope,
      requestedEffort: state.sessionReasoningEffort?.requested,
      recovery: recoverySubmission && scope === owner,
      runtimeOverride: state.modelReasoningOverrides?.[request.model],
    }).reasoningEffort;
    appendFileSync(tracePath, JSON.stringify({ kind: "request", request_id: requestId, call: modelCalls,
      scope, op: request.op, cycle: cycleId, time: new Date().toISOString(), model: request.model,
      reasoning_effort: reasoningEffort,
      messages: wireInput, max_tokens: outputLimit, estimated_input_tokens: inputEstimate,
      omitted_exchanges: omittedExchanges, compacted_sources: compactedSources,
      projection: projection.metrics }) + "\n");
    writeFileSync(attemptPath, JSON.stringify({ model_calls: modelCalls, usage }));
    recordProcess({ type: "model_request", call: modelCalls, scope, estimated_input_tokens: inputEstimate });
    const started = Date.now();
    try {
      const url = new URL(`${apiBase}/chat/completions`);
      const transport = url.protocol === "https:" ? https : url.protocol === "http:" ? http : undefined;
      if (!transport) throw new Error(`unsupported model API protocol: ${url.protocol}`);
      const defaultTimeoutMs = scope === "compaction" ? 60000 : 300000;
      const configuredTimeoutMs = typeof request.timeout_ms === "number" && request.timeout_ms > 0 ? request.timeout_ms : defaultTimeoutMs;
      const timeoutMs = Math.min(configuredTimeoutMs, wallLeft);
      const idleTimeoutMs = Math.min(timeoutMs, typeof request.stream_idle_timeout_ms === "number" && request.stream_idle_timeout_ms > 0 ? request.stream_idle_timeout_ms : 120000);
      const body = JSON.stringify({ model: request.model, messages: wireInput, stream: true,
          ...(scope === "consult" && offerPython ? { tools: [{ type: "function", function: {
            name: "python_eval", description: "Request one isolated read-only Python check; the host returns its receipt.",
            parameters: { type: "object", properties: { code: { type: "string" } }, required: ["code"], additionalProperties: false },
          } }], tool_choice: "auto", parallel_tool_calls: false } : {}),
          ...(request.max_tokens !== null || scope === "compaction" || contextRetried ? { max_tokens: outputLimit } : {}),
          temperature: request.temperature ?? 0.7,
          ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
          ...(request.json_response && scope === owner ? { response_format: { type: "json_object" } } : {}) });
      response = await new Promise((resolve, reject) => {
        let settled = false;
        let done = false;
        let idleTimer: NodeJS.Timeout | undefined;
        let timer: NodeJS.Timeout | undefined;
        const clearIdle = () => { if (idleTimer) { clearTimeout(idleTimer); idleTimer = undefined; } };
        let req: ReturnType<typeof transport.request>;
        const finish = (value: { status: number; text: string }) => {
          if (settled) return;
          settled = true;
          done = true;
          clearTimeout(timer);
          clearIdle();
          resolve(value);
        };
        const fail = (error: Error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          clearIdle();
          reject(error);
          req?.destroy();
        };
        req = transport.request(url, { method: "POST", agent: false, signal, headers: {
          "Content-Type": "application/json", Authorization: `Bearer ${process.env.COGNITIVE_MODEL_API_KEY ?? ""}`,
          "Content-Length": Buffer.byteLength(body),
          Connection: "close",
        } }, res => {
          const status = res.statusCode ?? 0;
          const streaming = status >= 200 && status < 300 && res.headers["content-type"]?.includes("text/event-stream");
          const tracePhase = (kind: string) => appendFileSync(tracePath, JSON.stringify({ kind, request_id: requestId,
            call: modelCalls, scope, status, elapsed_ms: Date.now() - started }) + "\n");
          tracePhase("response_headers");
          const message: Partial<ModelMessage> = {};
          const streamedCalls = new Map<number, ConsultToolCall>();
          let pending = "", finishReason: string | undefined, streamUsage: unknown, received = false;
          const armIdle = () => {
            clearIdle();
            if (settled || !Number.isFinite(idleTimeoutMs) || idleTimeoutMs <= 0) return;
            idleTimer = setTimeout(() => {
              const error = new Error(`model stream idle for ${idleTimeoutMs}ms without data`);
              error.name = "TimeoutError";
              fail(error);
            }, idleTimeoutMs);
          };
          armIdle();
          res.setEncoding("utf8");
          res.on("error", fail);
          res.on("data", (chunk: string) => {
            armIdle();
            if (!received) { received = true; tracePhase("response_first_byte"); }
            pending += chunk;
            if (!streaming || done) return;
            const lines = pending.split("\n");
            pending = lines.pop()!;
            try {
              for (const line of lines) {
                if (!line.startsWith("data:")) continue;
                const data = line.slice(5).trim();
                if (data === "[DONE]") {
                  finish({ status, text: JSON.stringify({ choices: [{ message, finish_reason: finishReason }], usage: streamUsage }) });
                  res.destroy();
                  return;
                }
                const event = JSON.parse(data);
                if (event.error) throw Error("model returned a streaming error");
                if (event.usage != null) streamUsage = event.usage;
                const choice = event.choices?.find((item: { index?: number }) => (item.index ?? 0) === 0);
                if (choice?.finish_reason != null) finishReason = choice.finish_reason;
                if (scope === "consult" && Array.isArray(choice?.delta?.tool_calls)) {
                  for (const fragment of choice.delta.tool_calls) {
                    if (!Number.isInteger(fragment.index) || fragment.index < 0 || fragment.index > 8) throw Error("invalid streamed tool call index");
                    const call = streamedCalls.get(fragment.index) ?? { id: "", type: "", function: { name: "", arguments: "" } };
                    if (typeof fragment.id === "string" && fragment.id) {
                      if (call.id && call.id !== fragment.id) throw Error("streamed tool call changed identity");
                      call.id = fragment.id;
                    }
                    if (typeof fragment.type === "string") call.type = fragment.type;
                    if (typeof fragment.function?.name === "string") call.function.name += fragment.function.name;
                    if (typeof fragment.function?.arguments === "string") call.function.arguments += fragment.function.arguments;
                    if (call.function.arguments.length > 100000 || call.id.length > 1024 || call.function.name.length > 256) throw Error("tool call exceeds transport limits");
                    streamedCalls.set(fragment.index, call);
                  }
                  message.tool_calls = [...streamedCalls.entries()].sort(([a], [b]) => a - b).map(([, call]) => call);
                }
                for (const [key, value] of Object.entries(choice?.delta ?? {})) {
                  if (["content", "reasoning_content", "reasoning", "thinking", "signature", "encrypted_content", "redacted"].includes(key)
                    && typeof value === "string") {
                    const field = key as "content" | "reasoning_content" | "reasoning" | "thinking" | "signature" | "encrypted_content" | "redacted";
                    message[field] = (message[field] ?? "") + value;
                  }
                }
                if (maxReasoningChars > 0 && !(message.content && message.content.length > 0)) {
                  const reasoningLen = (message.reasoning_content?.length ?? 0) + (message.reasoning?.length ?? 0) + (message.thinking?.length ?? 0);
                  if (reasoningLen >= maxReasoningChars) {
                    finish({ status, text: JSON.stringify({ choices: [{ message, finish_reason: "reasoning_budget" }], usage: streamUsage }) });
                    res.destroy();
                    req.destroy();
                    return;
                  }
                }
              }
            } catch (error) { fail(error as Error); }
          });
          res.on("end", () => {
            clearTimeout(timer);
            clearIdle();
            if (streaming && !done) { fail(Error("model stream ended before [DONE]")); return; }
            if (!streaming) finish({ status, text: pending });
          });
        });
        timer = Number.isFinite(timeoutMs) ? setTimeout(() => {
          const error = new Error(`model request timed out after ${timeoutMs}ms`);
          error.name = "TimeoutError";
          fail(error);
        }, timeoutMs) : undefined;
        req.on("error", error => {
          clearTimeout(timer);
          if (idleTimer) { clearTimeout(idleTimer); idleTimer = undefined; }
          if (!settled) { settled = true; reject(error); }
        });
        req.end(body);
      });
      appendFileSync(tracePath, JSON.stringify({ kind: "response", request_id: requestId, call: modelCalls,
        scope, status: response.status, elapsed_ms: Date.now() - started, body: response.text }) + "\n");
      recordProcess({ type: "model_response", call: modelCalls, scope, status: response.status, elapsed_ms: Date.now() - started,
        trace_ref: `model-trace.jsonl:${requestId}:${modelCalls}` });
      if (response.status === 400 && /context.{0,30}(length|window)/i.test(response.text)) {
        const maxCtxMatch = response.text.match(/maximum\s+context\s+(?:length|window)\s+(?:is\s+)?(\d{3,})/i);
        const reportedContext = maxCtxMatch ? Number(maxCtxMatch[1]) : NaN;
        const effectiveContextLimit = Number.isFinite(reportedContext) && reportedContext > 0
          ? Math.min(contextLimit ?? Infinity, reportedContext) : contextLimit;
        const promptMatch = response.text.match(/(\d{3,})\s+tokens?\s+in\s+(?:the\s+)?(?:messages|prompt|input)/i)
          ?? response.text.match(/(?:prompt|input|messages)\s+contains\s+(?:at\s+least\s+)?(\d{3,})\s+(?:input\s+)?tokens?/i)
          ?? response.text.match(/(\d{3,})\s+input\s+tokens?/i);
        const promptTokens = Number(promptMatch?.[1]);
        if (effectiveContextLimit != null && Number.isFinite(promptTokens) && promptTokens > 0) {
          state.contextTokensPerByte = Math.max(state.contextTokensPerByte ?? 0, promptTokens / inputBytes * 1.02);
          writeFileSync(statePath, JSON.stringify(state));
          const effectiveReserve = Math.min(Math.max(8192, Math.ceil(effectiveContextLimit / 10)), Math.floor(effectiveContextLimit / 4));
          const nextLimit = Math.min(outputTokenLimit, Math.max(0, effectiveContextLimit - promptTokens - effectiveReserve));
          if (!contextRetried && modelCalls < modelCallLimit
              && (request.max_wall_ms == null || request.max_wall_ms > Date.now() - runtimeStarted)) {
            if (nextLimit >= minOutput && (nextLimit < outputLimit || request.max_tokens === null)) {
              outputLimit = nextLimit;
              contextRetried = true;
              continue;
            }
            if (nextLimit < minOutput && input === messages) {
              compactCurrent(Math.max(256, Math.min(Math.floor(inputBytes / 12),
                Math.floor(Math.max(1024, effectiveContextLimit - effectiveReserve - minOutput) / (state.contextTokensPerByte ?? tokensPerByte) / 4))));
              inputBytes = estimateInputBytes(providerInput);
              inputEstimate = Math.ceil(inputBytes * (state.contextTokensPerByte ?? tokensPerByte)) + 8 * providerInput.length;
              const trimmedLimit = Math.min(outputTokenLimit, Math.max(0, effectiveContextLimit - inputEstimate - effectiveReserve));
              if (trimmedLimit >= minOutput) {
                outputLimit = trimmedLimit;
                contextRetried = true;
                recoverySubmission = true;
                continue;
              }
            }
          }
        } else if (!contextRetried && input === messages && modelCalls < modelCallLimit
            && (request.max_wall_ms == null || request.max_wall_ms > Date.now() - runtimeStarted)) {
          compactCurrent(Math.max(256, Math.floor(inputBytes / 12)));
          inputBytes = estimateInputBytes(providerInput);
          inputEstimate = Math.ceil(inputBytes * Math.max(tokensPerByte, state.contextTokensPerByte ?? 0)) + 8 * providerInput.length;
          outputLimit = contextLimit == null ? outputTokenLimit : Math.min(outputTokenLimit, Math.max(minOutput, contextLimit - inputEstimate - reserve));
          contextRetried = true;
          recoverySubmission = true;
          continue;
        }
      }
      if (response.status === 400 && reasoningEffort && !effortRetried && modelCalls < modelCallLimit
          && (request.max_wall_ms == null || request.max_wall_ms > Date.now() - runtimeStarted)) {
        const parsed = parseUnsupportedReasoningEffortError(response.status, response.text);
        if (parsed.matched) {
          state.modelReasoningOverrides = {
            ...(state.modelReasoningOverrides ?? {}),
            [request.model]: parsed.allowed ? { supported: parsed.allowed } : { disabled: true },
          };
          writeFileSync(statePath, JSON.stringify(state));
          recordProcess({ type: "reasoning_effort_adapted", model: request.model, rejected: reasoningEffort, allowed: parsed.allowed ?? null });
          effortRetried = true;
          continue;
        }
      }
      if (response.status >= 200 && response.status < 300 && !emptyRetried && input === messages && modelCalls < modelCallLimit
          && (request.max_wall_ms == null || request.max_wall_ms > Date.now() - runtimeStarted)) {
        let first: { choices?: Array<{ finish_reason?: string; message?: Partial<ModelMessage> }>; usage?: unknown } | undefined;
        try { first = JSON.parse(response.text); } catch { /* handled by the normal response decoder */ }
        const firstChoice = first?.choices?.[0];
        if (firstChoice && !(scope === "consult" && firstChoice.message?.tool_calls?.length) && firstChoice.finish_reason !== "length" && firstChoice.finish_reason !== "reasoning_budget"
            && (firstChoice.message?.content === "" || firstChoice.message?.content == null)) {
          if (first?.usage !== undefined) recordModelUsage(scope, first.usage);
          compactCurrent(Math.max(256, Math.floor(inputBytes / 12)));
          inputBytes = estimateInputBytes(providerInput);
          inputEstimate = Math.ceil(inputBytes * tokensPerByte) + 8 * providerInput.length;
          emptyRetried = true;
          contextRetried = true;
          recoverySubmission = true;
          continue;
        }
      }
      if ((response.status === 429 || response.status >= 500) && attempt < retryCount
          && modelCalls < modelCallLimit
          && (request.max_wall_ms == null || request.max_wall_ms - (Date.now() - runtimeStarted) > 0)) {
        await new Promise(resolve => setTimeout(resolve, Math.max(0, request.retry_delay_ms ?? 5000)));
        continue;
      }
      break;
    } catch (error) {
      const cause = error instanceof Error ? (error as Error & { cause?: unknown }).cause : undefined;
      const code = error && typeof error === "object" && "code" in error && typeof error.code === "string"
        ? error.code : cause && typeof cause === "object" && "code" in cause && typeof cause.code === "string"
        ? cause.code : "unknown";
      const message = error instanceof Error ? error.message : String(error ?? "");
      const retryable = ["UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "ECONNRESET", "EPIPE", "ETIMEDOUT"].includes(code)
        || /socket hang up|econnreset/i.test(message)
        || error instanceof Error && error.name === "TimeoutError";
      appendFileSync(tracePath, JSON.stringify({ kind: "request_error", request_id: requestId, call: modelCalls,
        scope, elapsed_ms: Date.now() - started, name: error instanceof Error ? error.name : "unknown", code, message }) + "\n");
      if (retryable && attempt < retryCount && modelCalls < modelCallLimit
          && (request.max_wall_ms == null || request.max_wall_ms - (Date.now() - runtimeStarted) > 0)) {
        await new Promise(resolve => setTimeout(resolve, Math.max(0, request.retry_delay_ms ?? 5000)));
        continue;
      }
      recordProcess({ type: "model_error", call: modelCalls, scope, code, elapsed_ms: Date.now() - started });
      throw Error(`model ${request.op} request failed after ${Date.now() - started}ms (${error instanceof Error ? error.name : "unknown"}, cause_code=${code}); input_chars=${JSON.stringify(input).length}`);
    }
  }
  if (response.status < 200 || response.status >= 300) throw Error(`model HTTP ${response.status}: ${response.text.slice(0, 500)}`);
  const reply = JSON.parse(response.text) as { choices?: Array<{ finish_reason?: string; message?: Partial<ModelMessage> }>; usage?: unknown };
  if (scope === "propose") for (const item of promptComponents)
    evolutionSystem.append([{ unitId: evolutionSystem.continuity.snapshot().unitId, requestId, actor: "task", kind: "receipt",
      payload: { component: item, intervention: true, injected: true } }]);
  recordModelUsage(scope, reply.usage);
  const promptTokens = (reply.usage as { prompt_tokens?: unknown } | undefined)?.prompt_tokens;
  if (typeof promptTokens === "number" && Number.isFinite(promptTokens) && promptTokens > 0 && inputBytes > 0)
    state.contextTokensPerByte = Math.max(state.contextTokensPerByte ?? 0, promptTokens / inputBytes * 1.01);
  writeFileSync(attemptPath, JSON.stringify({ model_calls: modelCalls, usage }));
  if (!reply.choices?.[0]?.message?.content && !(scope === "consult" && reply.choices?.[0]?.message?.tool_calls?.length) && (!["length", "reasoning_budget"].includes(String(reply.choices?.[0]?.finish_reason ?? "")) || input !== messages)) {
    const choice = reply.choices?.[0];
    throw Error(`model ${request.op} returned no content (finish_reason=${choice?.finish_reason ?? "unknown"}, reasoning_chars=${choice?.message?.reasoning_content?.length ?? 0}, input_chars=${JSON.stringify(input).length}, elapsed_ms=${Date.now() - started})`);
  }
  return { ...reply.choices[0].message, finish_reason: reply.choices[0].finish_reason };
}
type HandoffChange = NonNullable<typeof state.lastEvolutionHandoff>["changes"][number];
const evolveHandoffChanges: HandoffChange[] = [];
const evolveAppliedChanges: Array<{ kind: Component["kind"]; name: string; version: number; retired?: boolean }> = [];
let evolveRepairFailedRaw: unknown[] | undefined;
const boundedMeta = (value: unknown, limit: number) =>
  typeof value === "string" && value.trim() ? value.trim().slice(0, limit) : undefined;
function collectChangeMeta(changes: unknown[]) {
  const changeMeta = new Map<string, { rationale?: string; useWhen?: string; expectation?: string }>();
  for (const raw of changes) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const entry = raw as Record<string, unknown>;
    if (typeof entry.kind === "string" && typeof entry.name === "string") {
      const rationale = boundedMeta(entry.rationale ?? entry.why, METADATA_FIELD_LIMITS.rationale);
      const useWhen = boundedMeta(entry.use_when ?? entry.when_to_use, METADATA_FIELD_LIMITS.use_when);
      const expectation = boundedMeta(entry.expectation, METADATA_FIELD_LIMITS.expectation);
      if (rationale || useWhen || expectation) changeMeta.set(`${entry.kind}:${entry.name}`, { rationale, useWhen, expectation });
    }
  }
  return changeMeta;
}
function recordPublishedComponents(published: Array<{ item: { kind: Component["kind"]; name: string; version: number; retired?: boolean; summary?: string; _host?: Component["_host"] } } | { kind: Component["kind"]; name: string; version: number; retired?: boolean; summary?: string; _host?: Component["_host"] }>, changeSource: unknown[]) {
  const changeMeta = collectChangeMeta(changeSource);
  const items = published.map(entry => ("item" in entry ? entry.item : entry));
  const applied = items.map(({ kind, name, version, retired }) => ({ kind, name, version, ...(retired ? { retired: true } : {}) }));
  if (request.op === "evolve") {
    for (const entry of applied) {
      const index = evolveAppliedChanges.findIndex(existing => existing.kind === entry.kind && existing.name === entry.name);
      if (index >= 0) evolveAppliedChanges[index] = entry;
      else evolveAppliedChanges.push(entry);
    }
    for (const item of items) {
      const meta = changeMeta.get(`${item.kind}:${item.name}`);
      const change: HandoffChange = {
        kind: item.kind, name: item.name, version: item.version,
        ...(item._host?.auto_scope?.role ? { role: String(item._host.auto_scope.role) } : {}),
        summary: item.summary ?? "",
        ...(meta?.rationale ? { rationale: meta.rationale } : {}),
        ...(meta?.useWhen ? { useWhen: meta.useWhen } : {}),
        ...(meta?.expectation ? { expectation: meta.expectation } : {}),
        ...(item.retired ? { retired: true } : {}),
      };
      const index = evolveHandoffChanges.findIndex(existing => existing.kind === change.kind && existing.name === change.name && existing.version === change.version);
      if (index >= 0) evolveHandoffChanges[index] = change;
      else evolveHandoffChanges.push(change);
    }
  }
  evolutionSystem.activate();
  const current = components.list("orchestration").find(item => admitted(item) && item.status !== "probation");
  const nextLoop = effectiveLoopSpec(current && !isExecutablePolicy(current.body) && !isWorkflowSource(current.body) ? parseLoopSpec(current.body) : undefined);
  if (applied.some(item => item.kind === "orchestration")) { delete state.activeUse; delete state.policyEvaluation; }
  state.graph = compileLoopGraph(nextLoop, applied.some(item => item.kind === "orchestration" && nextLoop.mode) ? undefined : state.graph);
  recordProcess({ type: "publication", components: applied });
  writeFileSync(statePath, JSON.stringify(state));
  return { applied, nextLoop };
}
async function applyComponentChanges(changes: unknown[]) {
  const published = await evolutionSystem.applyChanges(changes);
  return recordPublishedComponents(published, changes);
}
async function runConsultSlice(opts: {
  name: string;
  question: string;
  memories?: string[];
  skills?: string[];
  tools?: string[];
  readonlyVerify?: boolean;
  consultView?: "parent_context" | "public_only";
}, signal?: AbortSignal): Promise<Record<string, unknown>> {
  const item = opts.name ? components.current("subagent", String(opts.name)) : undefined;
  // Wave 1 moved these four gates into `rejectConsult` so a refusal also leaves a trace; the
  // signatures below carry both Wave 1's settlement `outcome` and Serve-Consult's probe facts.
  const recordConsult = (ok: boolean, error?: string, outcome?: string, probe?: { executed: boolean; ref?: string }) => {
    if (item) {
      components.recordInvocation("subagent", item.name, 0, Number(state.pass ?? 0), { ok });
      recordProcess({ type: "bound_use", component: { kind: item.kind, name: item.name, version: item.version, hash: item.hash }, ok, ...(error ? { error } : {}) });
      if (ok) used.push(`subagent/${item.name}@v${item.version}`);
    } else {
      recordProcess({ type: "consult_result", transient: true, question: String(opts.question).slice(0, 500), ok,
        ...(outcome ? { outcome } : {}), probe_executed: probe?.executed ?? false, ...(probe?.ref ? { probe_ref: probe.ref } : {}), ...(error ? { error } : {}) });
      if (ok) used.push("consult/transient");
    }
  };
  // A rejected consult must leave the same kind of process-evidence trace as a completed one,
  // carrying the gate reason code; otherwise process-evidence.jsonl only shows successful consults.
  const rejectConsult = (error: string) => {
    recordConsult(false, error);
    return { error };
  };
  if (!carrierEnabled("subagent") || request.allow_consult === false) return rejectConsult("subagent consult disabled");
  if (opts.name && (!item || item.retired || item.status === "dormant" || item.status === "quarantined")) return rejectConsult("subagent unavailable");
  // The active-use policy binds named consults to the exact offered subagent version; an unnamed
  // one-time consult publishes nothing and is decided by the policy gates above, not this check.
  if (activeUse && item && !activeUse.some(ref => ref.kind === "subagent" && ref.name === item.name && ref.version === item.version && ref.hash === item.hash)) {
    return rejectConsult("subagent is not offered by the active policy");
  }
  if (consults >= (request.max_consults_per_evolution ?? 1)) return rejectConsult("subagent consult limit reached for this evolution review");
  if (modelCalls + 2 > modelCallLimit) return rejectConsult("model call budget exhausted");
  const procedure = item?.body ?? "Investigate the parent's question using the supplied public evidence. Return findings and limitations; the parent decides the next task action.";
  const slicedContext: string[] = [];
  for (const mName of opts.memories ?? []) {
    const m = components.current("memory", String(mName));
    if (m && admitted(m)) {
      components.recordRead("memory", m.name, 0, Number(state.pass ?? 0));
      slicedContext.push(`[SLICED L2 memory/${m.name}@v${m.version}]:\n${m.body}`);
    }
  }
  for (const sName of opts.skills ?? []) {
    const s = components.current("skill", String(sName));
    if (s && admitted(s)) {
      components.recordRead("skill", s.name, 0, Number(state.pass ?? 0));
      slicedContext.push(`[SLICED L3 skill/${s.name}@v${s.version}]:\n${s.body}`);
    }
  }

  const codeSnippet = request.op === "propose" && typeof request.code === "string" && request.code.trim()
    ? `\nCandidate code:\n${request.code.length <= 6000 ? request.code : request.code.slice(0, 6000) + "\n[truncated]"}` : "";
  // One affordability decision for the whole slice: a probe plus its verdict call must fit the
  // remaining budget, so the probe interface is only offered when it can actually complete.
  const probeAffordable = pythonWorkspace && carrierEnabled("tool") && modelCalls + 3 <= modelCallLimit;
  const requestedToolSet = new Set((opts.tools ?? []).map(String));
  const readonlyTools = components.list("tool").filter(t => admitted(t)
    && t._host?.auto_scope?.readonly === true && requestedToolSet.has(t.name)
    && (selected.some(ref => ref.kind === "tool" && ref.id === t.id)
      || requestPublishedTools.get(t.name)?.hash === t.hash));
  const consultIsolation = "You are a read-only analyst in an ephemeral isolated sandbox: you cannot access the parent's /scratch files, persist edits for the parent, or publish tools. Any Python check must be self-contained using supplied context or snippets, not opening or writing parent /scratch paths.";
  const consultSystem = probeAffordable
    ? `${procedure}\n\n${consultIsolation}\n\nYou use a host-executed text protocol. Either answer the delegated question directly from the supplied evidence, or request ONE bounded read-only Python check by returning ONLY {"python_eval":"<python_code>"}. This JSON is an execution request, not a claim that you have already run code: the host executes it in an isolated Python workspace and returns a receipt before your final answer. Tool publication is disabled. Additional published read-only tools: ${readonlyTools.map(t => `${t.name}(args): ${t.summary ?? "JSON object -> JSON value"}`).join("; ") || "none; the Python request interface remains available"}.`
    : `${procedure}\n\n${consultIsolation}`;
  const sliceBlock = slicedContext.length ? `\n\nProvided Harness slices:\n${slicedContext.join("\n\n")}` : "";
  const consultMessages: ModelMessage[] = [
    { role: "system", content: consultSystem },
    { role: "user", content: `${request.task}${codeSnippet}${sliceBlock}\nObjective evaluator history: ${JSON.stringify(publicHistory.slice(-8).map(({ valid, score, metrics, validation_diagnostic, error, kind }) => ({ valid, score, metrics, validation_diagnostic, error, kind })))}\nLatest objective feedback: ${JSON.stringify({ valid: request.feedback?.valid, score: request.feedback?.score, metrics: request.feedback?.metrics, validation_diagnostic: request.feedback?.validation_diagnostic, model_failure: request.model_failure })}\nQuestion: ${String(opts.question).slice(0, 500)}\nOutput: answer the delegated question with findings and limitations, distinguishing observations from proposed tests. If requesting Python execution, return only the execution-request JSON instead; wait for its receipt before reporting measured findings.` },
  ];
  let answer = await callModel(consultMessages, "consult", signal, Boolean(probeAffordable));
  consults++;
  let verificationReceipt: Record<string, unknown> | undefined;
  let probeArtifactRef: string | undefined;
  // consult_view (#T5-Observe): public_only without an adapter publicContext() degrades
  // to an empty view; the receipt must say so even when no probe runs.
  const consultViewDegraded = opts.consultView === "public_only"
    && typeof (adapter as { publicContext?: unknown }).publicContext !== "function";
  if (consultViewDegraded) verificationReceipt = { consult_view_degraded: true };
  const nativeCalls = answer.tool_calls;
  let nativeCall: ConsultToolCall | undefined;
  let nativeCode: string | undefined;
  if (nativeCalls?.length) {
    try {
      if (!probeAffordable || nativeCalls.length !== 1) throw Error("expected one permitted Python request");
      const call = nativeCalls[0];
      if (call.type !== "function" || call.function?.name !== "python_eval" || typeof call.id !== "string" || !call.id.trim()) throw Error("unknown or invalid tool request");
      const args = JSON.parse(call.function.arguments);
      if (!args || typeof args !== "object" || Array.isArray(args) || Object.keys(args).some(key => key !== "code")
          || typeof args.code !== "string" || !args.code.trim() || args.code.length > 16000) throw Error("invalid Python arguments");
      nativeCall = call;
      nativeCode = args.code;
    } catch {
      recordConsult(false, "invalid_consult_tool_request");
      return { error: "invalid consult tool request; expected one python_eval with non-empty code of at most 16000 characters" };
    }
  }
  if (probeAffordable) {
    let probeCode: string | undefined = nativeCode;
    const rawReply = String(answer.content ?? "").trim();
    const jsonCandidate = rawReply.startsWith("```")
      ? rawReply.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim()
      : rawReply;
    if (!nativeCall && jsonCandidate.startsWith("{") && jsonCandidate.endsWith("}")) {
      try {
        const parsedProbe = JSON.parse(jsonCandidate) as { python_eval?: unknown };
        if (typeof parsedProbe?.python_eval === "string" && parsedProbe.python_eval.trim() && parsedProbe.python_eval.length <= 16_000) {
          probeCode = parsedProbe.python_eval;
        }
      } catch {}
    }
    if (probeCode) {
      if (modelCalls + 2 > modelCallLimit) {
        verificationReceipt = { skipped: true, reason: "model call budget reserved for parent submission" };
      } else {
        // Keep the probe source as a citable artifact: the parent reads the conclusion, but the
        // program that produced it must outlive the isolated context that wrote it.
        try {
          const probeDir = join(request.root, "harness", "consult_probes");
          mkdirSync(probeDir, { recursive: true });
          probeArtifactRef = join("harness", "consult_probes", `${requestId}-${consults}.py`);
          writeFileSync(join(request.root, probeArtifactRef), probeCode);
        } catch { probeArtifactRef = undefined; }
        try {
          // Keep the child probe away from the parent's persistent scratch and Python namespace.
          const scratch = mkdtempSync(join(tmpdir(), "harness-consult-"));
          let evaluated;
          try {
            const { kernel } = createWorkspaceKernel(scratch, options.wslDistro, request.python_wasi === true);
            const bindings = workspaceToolBindings(readonlyTools);
            // consult_view (#T5-Observe): "parent_context" keeps the current objectiveContext();
            // "public_only" prefers an adapter-provided publicContext() and otherwise degrades to
            // an empty context, flagged in the receipt (never silently falls back to parent view).
            let objectiveContext: Record<string, unknown> = {};
            if (opts.consultView !== "public_only") {
              objectiveContext = adapter.objectiveContext?.() ?? adapter.workspaceContext?.() ?? {};
            } else {
              const publicProvider = (adapter as { publicContext?: () => Record<string, unknown> | undefined }).publicContext;
              if (typeof publicProvider === "function") {
                objectiveContext = publicProvider.call(adapter) ?? {};
              } else {
                objectiveContext = {};
              }
            }
            try {
              evaluated = await kernel.run(
                { code: probeCode, bindings, context: objectiveContext },
                async () => ({ error: "consult cannot publish or mutate tools" }),
              );
            } finally {
              kernel.close();
            }
          } finally {
            rmSync(scratch, { recursive: true, force: true });
          }
          verificationReceipt = { ...evaluated.result, metrics: evaluated.metrics, ...(probeArtifactRef ? { probe_ref: probeArtifactRef } : {}) };
          evolutionSystem.control.afterToolCall(
            { name: `consult:${item?.name ?? "transient"}:python_eval`, op: "python_eval", isLocalVerification: true },
            { ok: !evaluated.result.error, error: evaluated.result.error ? String(evaluated.result.error) : undefined },
          );
        } catch (error) {
          verificationReceipt = { error: String(error) };
        }
        if (nativeCall) {
          consultMessages.push(
            { role: "assistant", content: rawReply, tool_calls: [nativeCall] },
            { role: "tool", tool_call_id: nativeCall.id, content: JSON.stringify(verificationReceipt) },
          );
        } else {
          consultMessages.push({ role: "assistant", content: rawReply });
        }
        consultMessages.push(
          { role: "user", content: `Read-only python_eval verification receipt:\n${JSON.stringify(verificationReceipt)}\n\n${typeof verificationReceipt.error === "string" && /SyntaxError|IndentationError|unterminated|unexpected EOF/.test(verificationReceipt.error) && modelCalls + 3 <= modelCallLimit ? "The probe did not parse. You may submit ONE corrected python_eval request, or return the failure conclusion now. After the correction, no more probes are available." : "Return the conclusion only and do not request another tool call."} In the conclusion report (1) the question and what was measured; (2) the observation; (3) limitations; (4) the probe reference. The parent decides whether a hypothesis is settled.` },
        );
        const repairable = typeof verificationReceipt.error === "string"
          && /SyntaxError|IndentationError|unterminated|unexpected EOF/.test(verificationReceipt.error)
          && modelCalls + 3 <= modelCallLimit;
        answer = await callModel(consultMessages, "consult", signal, repairable);
        const repairReply = String(answer.content ?? "").trim();
        let repairRequest = answer.tool_calls?.[0];
        if (repairable && !repairRequest && repairReply.startsWith("{")) {
          try {
            const parsed = JSON.parse(repairReply);
            if (typeof parsed.python_eval === "string") repairRequest = { id: `repair-${consults}`, type: "function", function: { name: "python_eval", arguments: JSON.stringify({ code: parsed.python_eval }) } };
          } catch { /* Treat malformed repair as a conclusion. */ }
        }
        if (repairable && repairRequest && (!answer.tool_calls || answer.tool_calls.length === 1) && repairRequest.function?.name === "python_eval") {
          const repairCall = repairRequest;
          let repairCode: unknown;
          try { repairCode = JSON.parse(repairCall.function.arguments).code; } catch { repairCode = undefined; }
          if (typeof repairCode === "string" && repairCode.trim() && repairCode.length <= 16000) {
            const repairRef = join("harness", "consult_probes", `${requestId}-${consults}-repair.py`);
            writeFileSync(join(request.root, repairRef), repairCode);
            const scratch = mkdtempSync(join(tmpdir(), "harness-consult-"));
            try {
              const { kernel } = createWorkspaceKernel(scratch, options.wslDistro, request.python_wasi === true);
              try {
                const publicProvider = (adapter as { publicContext?: () => Record<string, unknown> | undefined }).publicContext;
                const objectiveContext = opts.consultView !== "public_only"
                  ? (adapter.objectiveContext?.() ?? adapter.workspaceContext?.() ?? {})
                  : (typeof publicProvider === "function" ? (publicProvider.call(adapter) ?? {}) : {});
                const evaluated = await kernel.run({ code: repairCode, bindings: workspaceToolBindings(readonlyTools), context: objectiveContext },
                  async () => ({ error: "consult cannot publish or mutate tools" }));
                verificationReceipt = { ...evaluated.result, metrics: evaluated.metrics, probe_ref: repairRef };
              } finally { kernel.close(); }
            } catch (error) { verificationReceipt = { error: String(error), probe_ref: repairRef }; }
            finally { rmSync(scratch, { recursive: true, force: true }); }
            consultMessages.push({ role: "assistant", content: "", tool_calls: [repairCall] },
              { role: "tool", tool_call_id: repairCall.id, content: JSON.stringify(verificationReceipt) },
              { role: "user", content: `Repair probe receipt: ${JSON.stringify(verificationReceipt)}\nReturn the conclusion with observations and limitations. Do not request another tool call.` });
            answer = await callModel(consultMessages, "consult", signal);
          }
        }
        if (answer.tool_calls?.length) {
          recordConsult(false, "consult_probe_limit_reached", undefined, { executed: true, ...(probeArtifactRef ? { ref: probeArtifactRef } : {}) });
          return { error: "consult requested another tool after its single probe", verification_receipt: verificationReceipt };
        }
      }
    }
  }
  const epistemicStatus = verificationReceipt && !verificationReceipt.error && !verificationReceipt.skipped
    ? "empirically_verified"
    : "unverified_opinion";
  const probeExecuted = Boolean(verificationReceipt && !verificationReceipt.skipped);
  if (verificationReceipt?.skipped) {
    // Defensive: the probe interface is only offered when a probe plus verdict fit the budget.
    // If a request still slips through, keep the paid answer instead of discarding it as an error.
    recordConsult(true, undefined, undefined, { executed: false });
    return {
      answer: String(answer.content ?? "").slice(0, 2500),
      epistemic_status: epistemicStatus,
      probe_executed: false,
      verification_receipt: verificationReceipt,
    };
  }
  if (isHollowSubcallAnswer(answer.content)) {
    recordConsult(false, "hollow_subcall_reply", undefined, probeExecuted ? { executed: true, ...(probeArtifactRef ? { ref: probeArtifactRef } : {}) } : undefined);
    return {
      error: "subagent returned no substantive content",
      epistemic_status: epistemicStatus,
      raw_preview: String(answer.content ?? "").slice(0, 200),
      ...(verificationReceipt ? { verification_receipt: verificationReceipt } : {}),
    };
  }
  const outcome = verificationReceipt?.error ? "probe_failed" : verificationReceipt ? "probe_completed" : "answer_only";
  recordConsult(true, undefined, outcome, { executed: probeExecuted, ...(probeArtifactRef ? { ref: probeArtifactRef } : {}) });
  const fullAnswer = String(answer.content);
  const traceRef = fullAnswer.length > 2500 ? `process:${requestId}:consult:${consults}` : undefined;
  if (traceRef) recordProcess({ type: "consult_answer", trace_ref: traceRef, answer: fullAnswer });
  return {
    answer: fullAnswer.slice(0, 2500),
    delivered: true,
    outcome,
    ...(traceRef ? { trace_ref: traceRef } : {}),
    epistemic_status: epistemicStatus,
    probe_executed: probeExecuted,
    ...(probeArtifactRef ? { probe_ref: probeArtifactRef } : {}),
    ...(verificationReceipt ? { verification_receipt: verificationReceipt } : {}),
    ...(consultViewDegraded ? { consult_view_degraded: true } : {}),
  };
}

if (request.op === "evolve" && state.pendingEvolution && state.pendingEvolution.unitId < Number(state.pass)) {
  delete state.pendingEvolution;
  writeFileSync(statePath, JSON.stringify(state));
}
if (pendingEvolution) {
  if (pendingEvolution.deferredInquiry && request.allow_consult !== false && modelCalls + 2 <= modelCallLimit) {
    const inquiry = pendingEvolution.deferredInquiry;
    const consulted = await runConsultSlice(inquiry);
    messages[messages.length - 1]!.content = `Blind consult diagnostic: ${JSON.stringify(consulted)}\n\n${messages[messages.length - 1]!.content}`;
  }
  delete state.pendingEvolution;
  writeFileSync(statePath, JSON.stringify(state));
}
let output: Record<string, unknown> = {};
let truncationRecovered = false;
let compactEvolveRetried = false;
let duplicateGuardWarned = false;
let phaseGateWarned = false;
let finalizationGranted = false;
let artifactRef: string | undefined;
async function executeModelTurnLoop(): Promise<void> {
  output = {};
  artifactRef = undefined;
  let formatTurnRefunds = 0;
  let maxTurns = modelCalls >= modelCallLimit ? 0 : Math.max(1, Math.min(8, request.max_turns ?? 1, modelCallLimit - modelCalls));
  if (maxTurns === 0) throw budgetExhaustedError("model_calls", "model call budget exhausted");
  for (let turn = 0; turn < maxTurns; turn++) {
  let reply = await callModel(messages);
  let content = reply.content ?? "";
  const { reasoning_content, reasoning, thinking, signature, encrypted_content, redacted } = reply;
  messages.push({ role: "assistant", content, reasoning_content, reasoning, thinking, signature, encrypted_content, redacted });
  checkpointHistory();
  const reasoningCapped = reply.finish_reason === "reasoning_budget";
  if (request.op === "evolve" && reply.finish_reason === "length"
      && !reply.content && !compactEvolveRetried && modelCalls < modelCallLimit) {
    compactEvolveRetried = true;
    appendFileSync(tracePath, JSON.stringify({ kind: "compact_evolve_retry", request_id: requestId, call: modelCalls }) + "\n");
    recoverySubmission = true;
    const indexOnly = selected.map(item => `${item.kind}/${item.name}@v${item.version}: ${item.summary}`).join("\n").slice(0, 1000);
    const retryMessages: ServeMessage[] = [systemMessage, { role: "user", content:
      `Task:\n${request.task.slice(0, 500)}\nLatest evaluator feedback:\n${JSON.stringify(reviewFeedback).slice(0, 600)}\nLatest solving trace:\n${JSON.stringify(state.lastWorkingTrace ?? {}).slice(0, 600)}\nActive harness index:\n${indexOnly.slice(0, 300)}\nReturn concise JSON with a changes array; [] is valid when no further change is justified.` }];
    reply = await callModel(retryMessages, owner);
    content = reply.content ?? "";
  }
  if ((reply.finish_reason === "length" || reasoningCapped) && !content && !truncationRecovered && modelCalls < modelCallLimit) {
    if (reasoningCapped && maxTurns < 8) maxTurns++;
    if (turn + 1 < maxTurns) {
      const thoughtText = String(reasoning_content ?? reasoning ?? thinking ?? "");
      if (reasoningCapped) {
        appendFileSync(tracePath, JSON.stringify({ kind: "reasoning_budget_cap", request_id: requestId, call: modelCalls,
          scope: owner, reasoning_chars: thoughtText.length, max_reasoning_chars: reasoningCharCap(request) }) + "\n");
      }
      truncationRecovered = true;
      recoverySubmission = true;
      const tailExcerpt = thoughtText ? `\nRecent reasoning tail:\n${thoughtText.slice(-1000)}` : "";
      const promptMsg = reasoningCapped
        ? request.op === "propose"
          ? (turn + 2 < maxTurns
              ? `Your internal thinking reached its exploration budget before producing an action or submission.${tailExcerpt}\nStop simulating in thought: immediately return EITHER one concise verification action (python_eval/run_tool/read_component/consult) OR a direct candidate submission.${candidateFormat ? `\n${candidateFormat}` : ""}`
              : `Your internal thinking reached its exploration budget before completing the submission.${tailExcerpt}\n${pythonWorkspace ? "Return directly a complete submission using the current source and action receipts. If the candidate bytes are unchanged, cite the host-issued artifact ref (from receipts or feedback submission.ref); otherwise use minimal find/replace edits." : "Return directly a minimal edits JSON with only the necessary find/replace edits."} Keep the decision brief; do not request another action.\n${candidateFormat}`)
          : `Your internal thinking reached its review budget without a decision.${tailExcerpt}\nStop analyzing candidate code and immediately output a concise JSON object with a changes array; [] is valid when no further change is justified.`
        : request.op === "propose"
          ? `The previous response reached its output token budget before completing the submission. ${pythonWorkspace ? "Return directly a complete submission using the current source and action receipts. If the candidate bytes are unchanged, cite the host-issued artifact ref (from receipts or feedback submission.ref); otherwise use minimal find/replace edits." : "Return directly a minimal edits JSON with only the necessary find/replace edits, using the current source and action receipts."} Keep the decision brief; do not request another action.\n${candidateFormat}`
          : 'The previous response reached its output token budget before completing the review. Return directly a minimal JSON object with a changes array; [] is valid when no further change is justified.';
      const lastMsg = messages.at(-1);
      if (lastMsg?.role === "assistant" && !lastMsg.content) lastMsg.request_control = "thinking_cap_recovery";
      const lastSaved = transcript.at(-1);
      if (lastSaved?.role === "assistant" && !lastSaved.content && lastSaved.cycle_id === cycleId) {
        lastSaved.request_control = "thinking_cap_recovery";
      }
      messages.push({ role: "user", request_control: "thinking_cap_recovery", content: promptMsg });
      continue;
    }
  }
  if (!content) {
    const truncated = reply.finish_reason === "length";
    const error = truncated
      ? `model output truncated (finish_reason=length, model_calls_remaining=${Math.max(0, modelCallLimit - modelCalls)}, reasoning_chars=${reply.reasoning_content?.length ?? 0})`
      : `model ${request.op} returned no content (finish_reason=${reply.finish_reason ?? "unknown"}, reasoning_chars=${reply.reasoning_content?.length ?? 0})`;
    recordProcess({ type: "protocol_error", reason: truncated ? "output_truncated" : "empty_content",
      error, call: modelCalls, model_calls_remaining: Math.max(0, modelCallLimit - modelCalls) });
    throw Error(error);
  }
  output = {};
  let formatError = "";
  let jsonParsed = false;
  try {
    const jsonStart = content.indexOf("{");
    const jsonEnd = content.lastIndexOf("}");
    if (jsonStart < 0 || jsonEnd <= jsonStart) throw Error("model returned no JSON object");
    output = JSON.parse(content.slice(jsonStart, jsonEnd + 1)) as Record<string, unknown>;
    jsonParsed = true;
    options.normalizeCandidate(request, output);
    const stopping = parseAgentStop(output);
    if (stopping && !allowAgentStop) throw Error("early search stop is disabled for this run");
    if (request.op === "propose" && !output.action && output.stop !== true && (typeof output.code === "string" || output.artifact_ref !== undefined)) {
      const registry = artifactRefRegistryFor(request.root);
      const cited = output.artifact_ref === undefined ? undefined : registry.resolve(output.artifact_ref);
      if (cited && cited.error !== undefined) {
        recordProcess({ type: "artifact_ref_rejected", ref: cited.ref, reason: cited.error, turn });
        throw Error(`artifact ref rejected: ${cited.error}`);
      }
      const candidateCode = cited && typeof output.code !== "string" ? cited.entry!.code : output.code as string;
      const artifactSha = createHash("sha256").update(candidateCode, "utf8").digest("hex");
      if (cited && cited.entry!.sha256 !== artifactSha) {
        const reason = `artifact ref ${cited.ref} was issued for other bytes (sha256=${cited.entry!.sha256.slice(0, 12)}), not this submission's (sha256=${artifactSha.slice(0, 12)})`;
        recordProcess({ type: "artifact_ref_rejected", ref: cited.ref, reason, turn });
        throw Error(`artifact ref rejected: ${reason}; cite the ref issued for these exact bytes or submit code directly`);
      }
      if (cited && typeof output.code !== "string") output.code = candidateCode;
      artifactRef = registry.issue(candidateCode, turn).ref;
      const canRetrySubmissionGate = turn + 1 < maxTurns
        || (!finalizationGranted && maxTurns < 8 && (request.max_wall_ms == null || request.max_wall_ms > Date.now() - runtimeStarted));
      const retestReason = typeof output.retest_reason === "string" ? output.retest_reason.trim().slice(0, 500) : "";
      const alreadyRetested = Boolean(artifactSha && request.retested_artifact_hashes?.includes(artifactSha));
      const retestAllowed = request.allow_artifact_retest === true && retestReason.length > 0 && !alreadyRetested;
      const decision = evolutionSystem.control.beforeToolCall({
        name: "submit",
        isSubmission: true,
        artifactSha256: artifactSha,
        evaluatedArtifactHashes: request.evaluated_artifact_hashes,
        allowDuplicateRetest: retestAllowed,
      });
      if (decision.action === "block" && canRetrySubmissionGate && modelCalls < modelCallLimit) {
        if (decision.duplicateOf && !duplicateGuardWarned) {
          duplicateGuardWarned = true;
          recordProcess({ type: "duplicate_submission_blocked", sha256: artifactSha, duplicate_of: decision.duplicateOf, turn });
          const retestHint = request.allow_artifact_retest === true && !alreadyRetested
            ? " or supply retest_reason to request an explicitly reasoned re-evaluation"
            : alreadyRetested ? "; this artifact already used its configured retest allowance" : "";
          throw Error(`duplicate submission blocked: identical bytes (sha256=${artifactSha!.slice(0, 12)}) were already evaluated as ${decision.duplicateOf}; modify the artifact or finish fixing your scratch implementation before submitting${retestHint}`);
        }
        if (!decision.duplicateOf && !phaseGateWarned) {
          phaseGateWarned = true;
          recordProcess({ type: "phase_gate_blocked", reason: decision.reason, turn });
          throw Error(decision.reason ?? "submission blocked by phase gate");
        }
      }
      if (typeof output.submission !== "object" || output.submission === null || Array.isArray(output.submission)) output.submission = {};
      const submissionEcho = output.submission as Record<string, unknown>;
      submissionEcho.ref = artifactRef;
      submissionEcho.sha256 = artifactSha;
      submissionEcho.bytes = Buffer.byteLength(candidateCode, "utf8");
      if (retestAllowed && artifactSha && request.evaluated_artifact_hashes?.[artifactSha]) {
        submissionEcho.retested = true;
        submissionEcho.retest_reason = retestReason;
        recordProcess({ type: "duplicate_submission_retest", sha256: artifactSha, duplicate_of: request.evaluated_artifact_hashes[artifactSha], retest_reason: retestReason, turn });
      }
    }
    const submissionRecord = output.submission as Record<string, unknown> | undefined;
    if (submissionRecord && submissionRecord.path !== undefined)
      recordProcess({ type: "scratch_submission", ...submissionRecord });
    if (request.op === "evolve" && !output.action && !stopping) {
      if (!Array.isArray(output.changes)) throw Error("evolution must return a changes array");
      try {
        const applied = await evolutionSystem.applyChanges(output.changes);
        if (applied.length > 0) recordPublishedComponents(applied, output.changes);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const canRepair = (turn + 1 < maxTurns || (maxTurns > 1 && !finalizationGranted && maxTurns < 8))
          && modelCalls < modelCallLimit
          && (request.max_wall_ms == null || request.max_wall_ms > Date.now() - runtimeStarted);
        if (canRepair) {
          evolveRepairFailedRaw = output.changes;
          throw Error(`invalid component changes: ${message}. Nothing was applied (changes publish atomically); repair or drop the rejected entries (empty changes array is valid).`);
        }
        throw Error(`invalid component changes: ${message}`);
      }
    }
  } catch (error) {
    formatError = error instanceof Error ? error.message : "invalid reply format";
    if (output.submit_scratch !== undefined) recordProcess({ type: "scratch_submission", validation: "rejected",
      declared: output.submit_scratch, error: formatError });
  }
  if (formatError && reply.finish_reason === "length" && !truncationRecovered
      && turn + 1 < maxTurns && modelCalls < modelCallLimit) {
    truncationRecovered = true;
    recoverySubmission = true;
    messages.push({ role: "user", content: `The previous JSON submission was truncated. Submit a complete ${request.op === "propose" ? (pythonWorkspace ? "submission JSON citing the host-issued artifact ref when the candidate bytes are unchanged, otherwise minimal edits using the current source; keep the decision brief and do not request another action" : "minimal edits JSON using the current source; keep the decision brief and do not request another action") : "minimal JSON object with a changes array"}.` });
    continue;
  }
  const action = output.action as Record<string, unknown> | undefined;
  if (formatError) {
    if (!jsonParsed && reply.finish_reason === "length" && (modelCalls >= modelCallLimit
        || (turn + 1 >= maxTurns && (finalizationGranted || maxTurns >= 8)))) {
      const remaining = Math.max(0, modelCallLimit - modelCalls);
      const error = `model output truncated (finish_reason=length, model_calls_remaining=${remaining}, reasoning_chars=${reply.reasoning_content?.length ?? 0})`;
      recordProcess({ type: "protocol_error", reason: "output_truncated", error, parse_error: formatError, call: modelCalls,
        model_calls_remaining: remaining });
      throw Error(error);
    }
    recordProcess({ type: "protocol_error", error: formatError, call: modelCalls });
    const emptyJsonReply = isHollowSubcallAnswer(content);
    if (emptyJsonReply && formatTurnRefunds < 2 && maxTurns < 8
        && modelCalls < modelCallLimit
        && (request.max_wall_ms == null || request.max_wall_ms > Date.now() - runtimeStarted)) {
      formatTurnRefunds++;
      maxTurns++;
    } else if (turn + 1 === maxTurns && !finalizationGranted && maxTurns < 8
        && modelCalls < modelCallLimit
        && (request.max_wall_ms == null || request.max_wall_ms > Date.now() - runtimeStarted)) {
      finalizationGranted = true;
      maxTurns++;
    }
    if (turn + 1 >= maxTurns || modelCalls >= modelCallLimit) throw Error(formatError);
    const lastMsg = messages.at(-1);
    if (lastMsg?.role === "assistant") {
      lastMsg.request_control = "format_recovery";
      if (emptyJsonReply && !lastMsg.signature && !lastMsg.encrypted_content && !lastMsg.redacted) {
        lastMsg.content = "[previous reply contained empty JSON without action or candidate]";
        delete lastMsg.reasoning_content;
        delete lastMsg.reasoning;
        delete lastMsg.thinking;
      } else if (evolveRepairFailedRaw) {
        lastMsg.content = JSON.stringify({ ...output, changes: evolveRepairFailedRaw });
      }
    }
    const lastSaved = transcript.at(-1);
    if (lastSaved?.role === "assistant" && lastSaved.cycle_id === cycleId) {
      lastSaved.request_control = "format_recovery";
      if (evolveRepairFailedRaw) lastSaved.content = JSON.stringify({ ...output, changes: evolveRepairFailedRaw });
    }
    evolveRepairFailedRaw = undefined;
    if (messages.length >= 3 && messages.at(-2)?.request_control === "format_recovery"
        && messages.at(-3)?.request_control === "format_recovery") {
      messages.splice(messages.length - 3, 2);
      savedMessages = Math.max(0, savedMessages - 2);
    }
    messages.push({ role: "user", request_control: "format_recovery", content: request.op === "propose"
      ? `Candidate format feedback: ${formatError}.\n${candidateFormat}`
      : `Evolution format feedback: ${formatError}. Return one JSON object with a changes array. Each nonempty change needs an op, an allowed kind, name, and appropriate body/layer.` });
    output = {};
    continue;
  }
  if (!action) {
    transcript[transcript.length - 1].settled_content = JSON.stringify(output.stop === true
      ? { stop: true, reason: output.reason, evidence: output.evidence }
      : request.op === "propose"
      ? { submitted: "candidate", decision: output.decision }
      : { submitted: "component changes", changes: (output.changes as unknown[]).map(raw => {
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
        const { body: _body, ...change } = raw as Record<string, unknown>;
        return change;
      }) });
    checkpointHistory();
    break;
  }
  const actionStarted = Date.now();
  const usedBeforeAction = used.length;
  let receipt: Record<string, unknown>;
  const repeatableOp = ["read_process_evidence", "run_tool", "python_eval", "run_process"].includes(String(action.op));
  const controlCall = repeatableOp ? {
    name: String(action.name ?? action.op),
    op: String(action.op),
    args: action.op === "python_eval" ? action.code
      : action.op === "run_process" ? { argv: action.argv, timeout_ms: action.timeout_ms }
      : action.op === "run_tool" ? action.args
      : { source: action.source, offset: action.offset, limit: action.limit },
    isLocalVerification: action.op === "python_eval" || action.op === "run_process" || action.op === "run_tool",
  } : undefined;
  const toolDecision = controlCall ? evolutionSystem.control.beforeToolCall(controlCall) : undefined;
  if (toolDecision?.action === "block") {
    receipt = { error: "repeated tool call blocked by circuit breaker; change arguments or proceed to submission" };
  } else if (action.op === "read_process_evidence" && evidenceEnabled) {
    const source = typeof action.source === "string" && Object.hasOwn(evidenceSources, action.source)
      ? evidenceSources[action.source] : undefined;
    if (!source) receipt = { error: "unknown evidence source" };
    else {
      try { receipt = { source: action.source, ...pageProcessEvidence(source, { offset: action.offset, limit: action.limit, where: action.where }) }; }
      catch (error) { receipt = { error: String(error) }; }
    }
  } else if (action.op === "reflect_component") {
    if (!Array.isArray(action.changes) || !action.changes.length || action.changes.length > 20)
      receipt = { error: "reflect_component needs 1-20 changes" };
    else {
      try {
        const { applied } = await applyComponentChanges(action.changes);
        const activated = applied.flatMap(change => {
          if (!carrierEnabled(change.kind)) return [];
          const item = components.current(change.kind, change.name);
          if (!item || !admitted(item) || item.retired) return [];
          if (item.kind === "skill" && admitSkill(item).surface !== "active_panel") return [];
          if (activeUse && !activeUse.some(ref => ref.kind === item.kind && ref.name === item.name
              && ref.version === item.version && ref.hash === item.hash)) return [];
          if (item.kind === "orchestration" && (item.format === POLICY_FORMAT || item.format === WORKFLOW_FORMAT)) return [];
          return [{ kind: item.kind, name: item.name, version: item.version, hash: item.hash,
            ...(item.kind === "skill" ? { summary: item.summary } : { body: item.body }),
            status: item.status ?? "active", ...memoryEvidence(item) }];
        });
        if (activated.length) recordProcess({ type: "exposure", source: "reflect_component",
          components: activated.map(({ kind, name, version, hash }) => ({ kind, name, version, hash })) });
        for (const item of activated) {
          if (item.kind === "tool") requestPublishedTools.set(item.name,
            { kind: "tool", name: item.name, version: item.version, hash: item.hash });
          if (item.kind === "memory" || item.kind === "prompt") used.push(`${item.kind}/${item.name}@v${item.version}`);
        }
        receipt = { applied, activated, activation: "Returned active definition for explicit consideration in this request. Activated tools are callable now; automatic selections refresh next request." };
      } catch (error) { receipt = { error: String(error) }; }
    }
  } else if (action.op === "read_component") {
    const kind = String(action.kind);
    if (!["memory", "skill", "prompt", "subagent", "tool", "orchestration"].includes(kind)) receipt = { error: "invalid component kind" };
    else if (!carrierEnabled(kind as Kind)) receipt = { error: "component layer disabled" };
    else {
      const item = components.current(kind as Kind, String(action.name));
      if (!item && kind === "orchestration" && activeWorkflow.isDefault && String(action.name) === activeWorkflow.name) {
        // The built-in workflow has no store entry, but is the source currently executing.
        // Reading it must not manufacture a publication or an adopted component.
        receipt = { kind, name: activeWorkflow.name, version: activeWorkflow.version,
          body: activeWorkflow.body, builtin: true,
          api: readFileSync(new URL("./workflow_abi.d.ts", import.meta.url), "utf8") };
        recordProcess({ type: "workflow_source_read", name: activeWorkflow.name, version: activeWorkflow.version, builtin: true });
      } else if (!item || item.retired || item.status === "dormant" || item.status === "quarantined") receipt = { error: "component unavailable" };
      else {
        components.recordRead(item.kind, item.name, 0, Number(state.pass ?? 0));
        recordProcess({ type: "component_read", component: { kind: item.kind, name: item.name, version: item.version, hash: item.hash } });
        used.push(`${item.kind}/${item.name}@v${item.version}`);
        receipt = { kind: item.kind, name: item.name, version: item.version, body: item.body,
          status: item.status ?? "active", ...memoryEvidence(item),
          ...(item.kind === "orchestration" && isWorkflowSource(item.body)
            ? { api: readFileSync(new URL("./workflow_abi.d.ts", import.meta.url), "utf8") } : {}) };
      }
    }
  } else if (action.op === "consult" && (request.op === "evolve" || request.op === "propose") && carrierEnabled("subagent") && request.allow_consult !== false) {
    const consultView = action.consult_view === undefined ? "parent_context" : action.consult_view;
    if (consultView !== "parent_context" && consultView !== "public_only") {
      receipt = { error: `invalid consult_view: expected "parent_context" or "public_only", got ${JSON.stringify(consultView)}` };
    } else {
    receipt = await runConsultSlice({
      name: String(action.name ?? ""),
      question: String(action.question ?? ""),
      memories: Array.isArray(action.memories) ? action.memories.map(String) : undefined,
      skills: Array.isArray(action.skills) ? action.skills.map(String) : undefined,
      tools: Array.isArray(action.tools) ? action.tools.map(String) : undefined,
      readonlyVerify: action.readonly_verify === true,
      consultView,
    });
    }
  } else if (action.op === "run_skill" && request.op === "propose" && carrierEnabled("skill")) {
    const item = components.current("skill", String(action.name));
    if (!item || !admitted(item) || admitSkill(item).surface !== "active_panel") receipt = { error: "skill unavailable" };
    else if (typeof action.input !== "string" || !action.input.trim()) {
      components.recordInvocation("skill", item.name, 0, Number(state.pass ?? 0), { ok: true });
      recordProcess({ type: "bound_use", component: { kind: item.kind, name: item.name, version: item.version, hash: item.hash }, ok: true });
      used.push(`skill/${item.name}@v${item.version}`);
      receipt = { kind: item.kind, name: item.name, version: item.version, body: item.body, applied: true };
    } else if (modelCalls + 2 > modelCallLimit) receipt = { error: "model call budget exhausted" };
    else {
      const answer = await callModel([{ role: "system", content: item.body },
        { role: "user", content: `${request.task}\nCurrent candidate:\n${request.code}\n${String(action.input).slice(0, 1000)}` }], "run_skill");
      if (isHollowSubcallAnswer(answer.content)) {
        components.recordInvocation("skill", item.name, 0, Number(state.pass ?? 0), { ok: false });
        recordProcess({ type: "bound_use", component: { kind: item.kind, name: item.name, version: item.version, hash: item.hash }, ok: false, error: "hollow_subcall_reply" });
        receipt = { error: "skill returned no substantive content", raw_preview: String(answer.content ?? "").slice(0, 200) };
      } else {
        components.recordInvocation("skill", item.name, 0, Number(state.pass ?? 0), { ok: true });
        recordProcess({ type: "bound_use", component: { kind: item.kind, name: item.name, version: item.version, hash: item.hash }, ok: true });
        used.push(`skill/${item.name}@v${item.version}`);
        receipt = { answer: answer.content };
      }
    }
  } else if (action.op === "run_tool" && request.op === "propose" && carrierEnabled("tool")) {
    const name = String(action.name);
    const item = components.current("tool", name);
    const published = requestPublishedTools.get(name);
    const selectedTool = selected.find(ref => ref.kind === "tool" && ref.name === name
      && ref.version === item?.version && ref.hash === item?.hash);
    if (!item || !admitted(item) || (!selectedTool &&
        !(published && published.version === item.version && published.hash === item.hash))) receipt = { error: "tool unavailable" };
    else if (typeof action.args !== "object" || action.args === null || Array.isArray(action.args)) receipt = { error: "args must be a JSON object" };
    else if (item._host?.auto_scope?.role === "checker" && typeof (action.args as Record<string, unknown>).code !== "string")
      receipt = { error: `checker expects args.code to be a string.${options.checkerInputHint?.(request, name) ?? ""}` };
    else {
      if (workspaceKernel) {
        try {
          const outcome = await getWorkspace().kernel.run({ invoke: { name, source: item.body, args: action.args } }, async () => ({ error: "unsupported workspace request" }));
          const error = outcome.result.error;
          components.recordInvocation("tool", name, 0, Number(state.pass ?? 0), { ok: !error, witness: error });
          recordProcess({ type: "bound_use", component: { kind: "tool", name, version: item.version, hash: item.hash }, ok: !error, ...(error ? { error: String(error) } : {}) });
          if (!error) used.push(`tool/${name}@v${item.version}`);
          receipt = outcome.result;
          appendFileSync(tracePath, JSON.stringify({ kind: "tool_invocation", source: "run_tool", name, version: item.version, ok: !error }) + "\n");
        } catch (error) {
          receipt = { error: String(error) };
          components.recordInvocation("tool", name, 0, Number(state.pass ?? 0), { ok: false, witness: String(error) });
          recordProcess({ type: "bound_use", component: { kind: "tool", name, version: item.version, hash: item.hash }, ok: false, error: String(error) });
        }
      } else if (!legacySandboxAvailable()) {
        receipt = { error: isolatedPythonFailure() };
        components.recordInvocation("tool", name, 0, Number(state.pass ?? 0), { ok: false, witness: isolatedPythonFailure() });
        recordProcess({ type: "bound_use", component: { kind: "tool", name, version: item.version, hash: item.hash }, ok: false, error: isolatedPythonFailure() });
      } else {
        const run = runLegacyBwrapTool(item, name, action.args);
        let value: unknown;
        let failure = run.status === 0 ? "" : (run.stderr || String(run.error || `exit ${run.status}`)).slice(0, 500);
        if (!failure) {
          try { value = JSON.parse(run.stdout); }
          catch { failure = "tool returned invalid JSON"; }
        }
        components.recordInvocation("tool", name, 0, Number(state.pass ?? 0), { ok: !failure, witness: failure || undefined });
        if (failure) receipt = { error: failure };
        else receipt = { value };
      }
      const ok = !receipt.error;
      if (ok) used.push(`tool/${name}@v${item.version}`);
      recordProcess({ type: "bound_use", component: { kind: "tool", name, version: item.version, hash: item.hash }, ok });
    }
  } else if (action.op === "run_process" && pythonWorkspace && !pythonWasi && carrierEnabled("tool")) {
    const argv = action.argv;
    const requestedTimeout = action.timeout_ms;
    const requestedStdin = action.stdin;
    if (!Array.isArray(argv) || !argv.length || argv.length > 64 || argv.some(arg => typeof arg !== "string" || !arg || arg.length > 4096))
      receipt = { error: "run_process argv must contain 1..64 nonempty string arguments" };
    else if (!(processPolicy.executables.includes(argv[0]) || /^\/scratch\/[A-Za-z0-9_.+-]+$/.test(argv[0])))
      receipt = { error: `run_process executable must be ${[...processPolicy.executables, "a direct /scratch file"].join(" or ")}` };
    else if (requestedTimeout !== undefined && (typeof requestedTimeout !== "number" || !Number.isInteger(requestedTimeout) || requestedTimeout < 1 || requestedTimeout > processPolicy.maxTimeoutMs))
      receipt = { error: `run_process timeout_ms must be an integer between 1 and ${processPolicy.maxTimeoutMs}` };
    else if (requestedStdin !== undefined && (typeof requestedStdin !== "string" || requestedStdin.length > 64_000))
      receipt = { error: "run_process stdin must be a string up to 64000 characters" };
    else {
      try {
        const { kernel } = getWorkspace();
        const remaining = request.max_wall_ms == null ? 30000 : Math.max(0, request.max_wall_ms - (Date.now() - runtimeStarted));
        if (!remaining) receipt = { error: "wall time budget exhausted" };
        else {
          // Never let the child inherit the kernel's protocol stdin: a reader such as `g++ -`
          // could consume the next cell JSON line and wedge the session. Run in its own process
          // group so a timeout can kill grandchildren that would otherwise keep the pipes open.
          const timeoutSeconds = Math.min(typeof requestedTimeout === "number" ? requestedTimeout : processPolicy.maxTimeoutMs, processPolicy.maxTimeoutMs, remaining) / 1000;
          const input = typeof requestedStdin === "string" ? requestedStdin : null;
          const runner = [
            "import subprocess, json, os, signal",
            `_argv = ${JSON.stringify(argv)}`,
            `_input = ${input === null ? "None" : JSON.stringify(input)}`,
            "_proc = subprocess.Popen(_argv, cwd='/scratch', stdin=(subprocess.PIPE if _input is not None else subprocess.DEVNULL), stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=True)",
            "try:",
            `    _out, _err = _proc.communicate(input=(_input.encode() if _input is not None else None), timeout=${timeoutSeconds})`,
            "except subprocess.TimeoutExpired:",
            "    try: os.killpg(_proc.pid, signal.SIGKILL)",
            "    except ProcessLookupError: pass",
            "    _out, _err = _proc.communicate()",
            "    raise",
            "print(json.dumps({'exit_code': _proc.returncode, 'stdout': _out[:8192].decode('utf-8', 'replace'), 'stderr': _err[:8192].decode('utf-8', 'replace')}))",
          ].join("\n");
          const evaluated = await kernel.run({ code: runner }, async () => ({ error: "run_process cannot publish tools" }));
          const output = String(evaluated.result.text ?? "").trim();
          receipt = evaluated.result.error ? { error: evaluated.result.error, metrics: evaluated.metrics }
            : { ...JSON.parse(output), metrics: evaluated.metrics };
          if (typeof receipt.exit_code === "number" && receipt.exit_code !== 0)
            receipt.error = `process exited with code ${receipt.exit_code}`;
          if (!receipt.error && receipt.exit_code === 0) used.push("tool/workspace_process");
        }
      } catch (error) { receipt = { error: String(error) }; }
    }
  } else if (action.op === "python_eval" && pythonWorkspace && carrierEnabled("tool")) {
    if (typeof action.code !== "string" || action.code.length > 32_000) receipt = { error: "python_eval code must be a bounded string" };
    else {
      try {
        const { kernel, runtime } = getWorkspace();
        const bindings = workspaceToolBindings(components.list("tool").filter(item =>
          selected.some(ref => ref.kind === "tool" && ref.id === item.id)
          || requestPublishedTools.get(item.name)?.hash === item.hash
            && requestPublishedTools.get(item.name)?.version === item.version));
        const invokedDefinitions = new Map(components.list("tool").map(item =>
          [`${item.name}:${createHash("sha256").update(item.body).digest("hex")}`, item]));
        const evaluated = await kernel.run({ code: action.code, bindings, context: adapter.workspaceContext?.() ?? {} }, async frame => {
          if (frame.t !== "publish_tool") return { error: "unsupported workspace request" };
          try {
            const resolved = resolveEvolutionLayer({ kind: "tool", requestedLayer: frame.layer, allowedLayers, allowedCarriers });
            if ("error" in resolved) throw Error(resolved.error);
            const previous = components.current("tool", String(frame.name));
            const item = await evolutionSystem.publishWorkspace({ ...frame, layer: resolved.layer }, runtime);
            const unchanged = previous?.version === item.version;
            invokedDefinitions.set(`${item.name}:${createHash("sha256").update(item.body).digest("hex")}`, item);
            requestPublishedTools.set(item.name, { kind: "tool", name: item.name, version: item.version, hash: item.hash });
            recordProcess({ type: "publication", component: `tool/${item.name}`, version: item.version, layer: item.layer });
            appendFileSync(tracePath, JSON.stringify({ kind: "workspace_publication", name: item.name, version: item.version, layer: item.layer, unchanged }) + "\n");
            return { result: { version: item.version }, unchanged };
          }
          catch (error) { return { error: String(error) }; }
        });
        receipt = { ...evaluated.result, kernel_fresh: evaluated.fresh, previous_exit: evaluated.previousExit, metrics: evaluated.metrics };
        for (const invocation of evaluated.result.invocations ?? []) {
          const item = invokedDefinitions.get(`${invocation.name}:${invocation.source_sha256}`);
          if (!item) continue;
          if (components.current("tool", item.name)?.version === item.version)
            components.recordInvocation("tool", item.name, 0, Number(state.pass ?? 0), { ok: invocation.ok, witness: invocation.error });
          recordProcess({ type: "bound_use", component: { kind: "tool", name: item.name, version: item.version, hash: item.hash }, ok: invocation.ok });
          if (invocation.ok) used.push(`tool/${item.name}@v${item.version}`);
          appendFileSync(tracePath, JSON.stringify({ kind: "tool_invocation", source: "python_eval", name: item.name, version: item.version, ok: invocation.ok }) + "\n");
        }
        if (!evaluated.result.error) used.push("tool/workspace_python");
      } catch (error) { receipt = { error: String(error) }; }
    }
  } else receipt = {
    error: "unsupported action",
    unsupported_op: typeof action.op === "string" ? action.op : null,
    allowed_ops: allowedActionOps,
    hint: request.op === "propose"
      ? 'To submit a candidate, return a top-level JSON object without "action" (submit_scratch, edits, or code).'
      : 'To finish review, return a top-level JSON object with a "changes" array without "action".',
  };
  if (controlCall && toolDecision?.action !== "block") {
    evolutionSystem.control.afterToolCall(controlCall, {
      ok: !receipt.error,
      error: receipt.error ? String(receipt.error) : undefined,
      elapsedMs: Date.now() - actionStarted,
    });
  }
  evolutionSystem.activate();
  recordProcess({ type: "action", action, receipt: action.op === "read_process_evidence" ? { error: receipt.error, next_offset: receipt.next_offset } : receipt,
    elapsed_ms: Date.now() - actionStarted, used: used.slice(usedBeforeAction) });
  receipts.push({ action, receipt });
  const modelCallsLeft = Math.max(0, modelCallLimit - modelCalls);
  const actionTurnsLeft = Math.max(0, Math.min(maxTurns - turn - 1, modelCallsLeft));
  const submissionCallsLeft = !finalizationGranted && maxTurns < 8 && modelCallsLeft > actionTurnsLeft
    && (request.max_wall_ms == null || request.max_wall_ms > Date.now() - runtimeStarted) ? 1 : 0;
  messages.push({ role: "user", request_control: "budgeted_receipt", content: `Action receipt: ${JSON.stringify(receipt)}\nRemaining budget: ${JSON.stringify({ model_calls_left: modelCallsLeft, action_turns_left: actionTurnsLeft, submission_calls_left: submissionCallsLeft, consult_cost: { model_calls: consults, affordable: consults < (request.max_consults_per_evolution ?? 1), probe: pythonWorkspace && carrierEnabled("tool") && modelCalls + 3 <= modelCallLimit } })}` });
  if (turn + 1 === maxTurns && !finalizationGranted && maxTurns < 8
      && modelCalls < modelCallLimit
      && (request.max_wall_ms == null || request.max_wall_ms > Date.now() - runtimeStarted)) {
    finalizationGranted = true;
    maxTurns++;
    messages.push({ role: "user", request_control: "final_submission", content: request.op === "propose"
      ? `One final submission call remains. ${pythonWorkspace ? "Cite the host-issued artifact ref if the candidate bytes are unchanged (preferred), otherwise submit edits or code" : "Submit candidate edits or code now"}; do not request another action. ${candidateFormat}`
      : 'One final submission call remains. Submit the changes array now; [] is valid when no further change is justified. Do not request another action.' });
  }
  checkpointHistory();
}
}

let workflowOps: unknown[] | undefined;
const useProposeWorkflow = request.op === "propose" && (request.use_workflow === true || !activeWorkflow.isDefault);
if (useProposeWorkflow) {
  // A workflow that times out must not leave a step still writing receipts and
  // events into this request's log after the request itself has replied; the
  // model calls it makes carry the abort signal and refuse to start once set.
  const wfRes = await evolutionSystem.runWorkflow("solveStep", {
    requestId,
    noProgressStreak: state.noProgress ?? 0,
    timeoutMs: workflowBudgetMs({ timeoutMs: request.timeout_ms, maxTurns: request.max_turns, maxWallMs: request.max_wall_ms, elapsedMs: Date.now() - runtimeStarted, retries: request.retries }),
    handlers: {
      step: async (stepOpts, signal) => {
        // Without this, a timed-out workflow's step would keep calling the model
        // and writing receipts after the request replied, corrupting the log.
        activeWorkflowAbort = signal ?? undefined;
        const extraBlocks: string[] = [];
        for (const sName of stepOpts.skills ?? []) {
          const item = components.current("skill", sName);
          if (item && admitted(item)) {
            recordAutoAttached("skill", item, "workflow_step");
            if (!matchedSkillSet.has(`skill/${item.name}`)) {
              components.recordRead("skill", item.name, 0, Number(state.pass ?? 0));
              extraBlocks.push(`[WORKFLOW-MOUNTED ${item.layer ?? "L3"} skill/${item.name} v${item.version}]\n${item.body}`);
            }
          }
        }
        for (const pName of stepOpts.prompts ?? []) {
          const item = components.current("prompt", pName);
          if (item && admitted(item) && !selected.some(s => s.kind === "prompt" && s.name === item.name)) {
            recordAutoAttached("prompt", item, "workflow_step");
            extraBlocks.push(`[WORKFLOW-MOUNTED L3 prompt/${item.name} v${item.version}]\n${item.body}`);
          }
        }
        for (const mName of stepOpts.memories ?? []) {
          const item = components.current("memory", mName);
          if (item && admitted(item)) {
            components.recordRead("memory", item.name, 0, Number(state.pass ?? 0));
            recordAutoAttached("memory", item, "workflow_step");
            extraBlocks.push(`[WORKFLOW-SLICED L2 memory/${item.name} v${item.version}]\n${item.body}`);
          }
        }
        if (stepOpts.feedback !== undefined) {
          messages.push({ role: "user", content: `Workflow verification feedback before submission:\n${JSON.stringify(stepOpts.feedback)}\nRepair the candidate and return a valid submission.\n${candidateFormat}` });
        } else if (stepOpts.instruction || extraBlocks.length > 0) {
          const text = [stepOpts.instruction, ...extraBlocks].filter(Boolean).join("\n\n");
          if (text) messages.push({ role: "user", content: text });
        }
        try {
          await executeModelTurnLoop();
          if (output.action) return { ok: false, error: "action_exhausted" };
          return { ok: true, value: output };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      },
      runTool: async ({ name, args }) => {
        const item = components.current("tool", name);
        if (!item || !admitted(item)) return { ok: false, error: `tool unavailable: ${name}` };
        try {
          const toolArgs = isInvariantRole(item._host?.auto_scope?.role)
            && args.code === undefined && args.draft && typeof (args.draft as Record<string, unknown>).code === "string"
            ? { ...args, code: (args.draft as Record<string, unknown>).code }
            : args;
          const value = await runAutomaticTool(item, toolArgs);
          components.recordInvocation("tool", name, 0, Number(state.pass ?? 0), { ok: true });
          recordProcess({ type: "bound_use", component: { kind: "tool", name, version: item.version, hash: item.hash }, ok: true, via: "workflow", trigger: "automatic" });
          used.push(`tool/${name}@v${item.version}`);
          return { ok: true, value };
        } catch (err) {
          components.recordInvocation("tool", name, 0, Number(state.pass ?? 0), { ok: false, witness: String(err) });
          return { ok: false, error: String(err) };
        }
      },
      runAgent: async (opts, signal) => {
        activeWorkflowAbort = signal ?? activeWorkflowAbort;
        const res = await runConsultSlice(opts, signal);
        return res.error ? { ok: false, error: String(res.error), value: res } : { ok: true, value: res };
      },
      evolve: async opts => {
        state.pendingWorkflowEvolve = { unitId: Number(state.pass ?? 0) + 1,
          trigger: opts.trigger, focus: opts.focus, inquiry: opts.inquiry };
        writeFileSync(statePath, JSON.stringify(state));
        return { ok: true, value: { scheduled: true, ...opts } };
      },
      submit: async payload => {
        if (payload && typeof payload === "object" && !Array.isArray(payload)) {
          output = payload as Record<string, unknown>;
        } else if (typeof payload === "string") {
          output = { code: payload };
        }
        return { ok: true, value: output };
      },
    },
  });
  workflowOps = wfRes.ops;
  // The workflow's lifecycle controller aborts once it settles, so drop the
  // stale signal; later model calls in this request must not inherit it.
  activeWorkflowAbort = undefined;
  if (wfRes.value && typeof wfRes.value === "object" && (wfRes.value as { ok?: boolean }).ok === false) {
    const failure = String((wfRes.value as { error?: unknown }).error ?? "workflow rejected submission");
    state.lastWorkingTrace = extractWorkingTrace(evolutionSystem.continuity.snapshot().unitId, output.decision,
      receipts, used, { kind: "invalid", detail: failure });
    checkpointHistory();
    process.stdout.write(JSON.stringify({ code: null, error: failure, shown: selected.map(item => item.id),
      used, receipts, model_calls: modelCalls, projected_chars: projectedChars, usage, workflow_ops: workflowOps,
      ...(autoAttached.length ? { auto_attached: autoAttached } : {}) }));
    return;
  }
  if (!output.action && output.code === undefined && !output.submission && !output.stop && wfRes.value && typeof wfRes.value === "object") {
    output = wfRes.value as Record<string, unknown>;
  }
} else {
  try { await executeModelTurnLoop(); }
  catch (error) {
    if (request.op === "propose") {
      state.lastWorkingTrace = extractWorkingTrace(evolutionSystem.continuity.snapshot().unitId,
        output.decision, receipts, used, { kind: "model_failure", detail: String(error) });
      checkpointHistory();
      writeFileSync(statePath, JSON.stringify(state));
    }
    throw error;
  }
}
if (output.action) {
  if (request.op === "propose") state.lastWorkingTrace = extractWorkingTrace(
    evolutionSystem.continuity.snapshot().unitId, output.decision, receipts, used,
    { kind: "protocol_failure", detail: "action_exhausted" });
  if (request.op === "evolve") {
    applyReviewSchedule(state, [{
      source: "action_exhausted", scheduled: false, due: false, matched_events: [], maxRounds: 0,
      unitId: request.pass_result?.pass, terminal: true, priority: Number.POSITIVE_INFINITY,
    }]);
    evolutionSystem.append([{ unitId: evolutionSystem.continuity.snapshot().unitId, actor: "review", kind: "review",
      payload: { completed: false, error: "action_exhausted", changes: 0 } }]);
  }
  checkpointHistory();
  process.stdout.write(JSON.stringify({ ...(request.op === "propose" ? { code: null }
    : { applied: [], continue_evolution: false, review_schedule: state.reviewSchedule }),
    error: "action_exhausted", budget: "local_actions", features: prime, shown: selected.map(item => item.id), used, receipts,
    model_calls: modelCalls, projected_chars: projectedChars, usage,
    ...(autoAttached.length ? { auto_attached: autoAttached } : {}) }));
  return;
}
checkpointHistory();
if (request.op === "propose") state.lastWorkingTrace = extractWorkingTrace(
  evolutionSystem.continuity.snapshot().unitId, output.decision, receipts, used);

const stopped = allowAgentStop ? parseAgentStop(output) : null;
if (stopped) {
  delete state.recovery;
  appendFileSync(tracePath, JSON.stringify({ kind: "agent_stop", op: request.op, ...stopped }) + "\n");
  writeFileSync(statePath, JSON.stringify(state));
  process.stdout.write(JSON.stringify({ stop: true, reason: stopped.reason, evidence: stopped.evidence,
    shown: selected.map(item => item.id), used, receipts, model_calls: modelCalls, usage }));
  return;
}
if (request.op === "propose" && output.review_after_settle === true && allowedLayers.length > 0 && allowedCarriers.length > 0)
  state.pendingWorkflowEvolve = { unitId: (state.evaluatedPass ?? 0) + 1, trigger: "agent_request" };
if (request.op === "evolve") {
  const changes = output.changes;
  if (!Array.isArray(changes)) throw Error("evolution must return a changes array");
  const applied = [...evolveAppliedChanges];
  const activeOrchestration = components.list("orchestration").find(item => admitted(item) && item.status !== "probation");
  const nextLoop = effectiveLoopSpec(activeOrchestration && !isExecutablePolicy(activeOrchestration.body) && !isWorkflowSource(activeOrchestration.body) ? parseLoopSpec(activeOrchestration.body) : undefined);
  for (const ref of requestPublishedTools.values()) {
    if (evolveHandoffChanges.some(c => c.kind === "tool" && c.name === ref.name && c.version === ref.version)) continue;
    const item = components.current("tool", ref.name);
    if (item && item.version === ref.version) {
      evolveHandoffChanges.push({
        kind: item.kind, name: item.name, version: item.version,
        ...(item._host?.auto_scope?.role ? { role: String(item._host.auto_scope.role) } : {}),
        summary: item.summary ?? "",
      });
    }
  }
  const rawDiagnosis = output.diagnosis ?? output.rationale ?? output.strategy ?? output.decision;
  const diagnosis = boundedMeta(rawDiagnosis, 400);
  const diagnosticFocus = Array.isArray(output.diagnostic_focus)
    ? [...new Set(output.diagnostic_focus.filter((lens): lens is string =>
      typeof lens === "string" && (DIAGNOSTIC_LENSES as readonly string[]).includes(lens)))]
    : [];
  const evolveUnitId = request.pass_result?.pass ?? evolutionSystem.continuity.snapshot().unitId;
  if (evolveHandoffChanges.length > 0) {
    state.lastEvolutionHandoff = {
      unitId: evolveUnitId,
      ...(diagnosis ? { diagnosis } : {}),
      ...(diagnosticFocus.length ? { diagnosticFocus } : {}),
      changes: evolveHandoffChanges,
    };
  } else if (diagnosis || diagnosticFocus.length > 0) {
    const prior = state.lastEvolutionHandoff;
    const retainedPriorChanges = prior && Math.max(0, evolveUnitId - prior.unitId) <= 2
      ? prior.changes.filter(c => !c.retired && ["tool", "skill", "subagent"].includes(c.kind)
        && evolutionSystem.componentUsage(c.kind as Kind, c.name).uses === 0)
      : [];
    state.lastEvolutionHandoff = {
      unitId: evolveUnitId,
      ...(diagnosis ? { diagnosis } : {}),
      ...(diagnosticFocus.length ? { diagnosticFocus } : {}),
      changes: retainedPriorChanges,
    };
  }
  if (output.continue !== true) {
    transcript.push({ role: "cycleResult", cycle_id: cycleId, valid: true, executed: 1,
      content: JSON.stringify({ applied }) });
    state.evolutionCycle++;
  }
  delete state.recovery;
  state.lastReviewUnit = request.pass_result?.pass ?? evolutionSystem.continuity.snapshot().unitId;
  const remainingAfterReview = Math.max(0, (state.reviewRoundsRemaining ?? adapter.describe().defaultEvolution?.maxRounds ?? 10000) - 1);
  const continuing = output.continue === true && remainingAfterReview > 0
    && request.review_available !== false
    && (request.remaining_model_calls == null || request.remaining_model_calls > 1)
    && modelCalls < modelCallLimit && (request.max_wall_ms == null || request.max_wall_ms > Date.now() - runtimeStarted);
  // Explicit agent continuation outranks a workflow-scheduled follow-up for this settle
  // cycle: the agent asked to keep evolving, so the continuation must win the intent
  // merge instead of being overwritten by the workflow's own schedule.
  const cycleIntents: ReviewIntent[] = [{ source: "review_continuation", scheduled: continuing, due: output.continue === true,
    matched_events: [], maxRounds: remainingAfterReview, roundsRemaining: remainingAfterReview,
    unitId: state.lastReviewUnit, priority: REVIEW_INTENT_PRIORITY.reviewContinuation }];
  if (output.continue === true && !continuing) {
    cycleIntents.push({ source: "review_continuation_off", scheduled: false, due: false,
      matched_events: [], maxRounds: 0, roundsRemaining: 0, unitId: state.lastReviewUnit,
      terminal: true, priority: REVIEW_INTENT_PRIORITY.reviewContinuation + 1 });
  }
  applyReviewSchedule(state, cycleIntents);
  evolutionSystem.append([{ unitId: state.lastReviewUnit, actor: "review", kind: "review", payload: { completed: true, changes: applied.length, elapsed_ms: Date.now() - runtimeStarted } }]);
  const evolveContextReport = appendContextReport();
  process.stdout.write(JSON.stringify({ applied, continue_evolution: continuing, review_schedule: state.reviewSchedule, loop: nextLoop, settlement, features: prime, shown: selected.map(item => item.id), used, receipts, model_calls: modelCalls, projected_chars: projectedChars, usage, context_report: evolveContextReport,
    ...(autoAttached.length ? { auto_attached: autoAttached } : {}) }));
} else {
  const proposeContextReport = appendContextReport();
  process.stdout.write(JSON.stringify({ code: output.code, submission: output.submission, artifact_ref: artifactRef, process_request_id: requestId, decision: typeof output.decision === "string" ? output.decision : undefined, features: prime, shown: selected.map(item => item.id), used, receipts, model_calls: modelCalls, projected_chars: projectedChars, usage, ...(workflowOps ? { workflow_ops: workflowOps } : {}), ...(autoAttached.length ? { auto_attached: autoAttached } : {}), context_report: proposeContextReport }));
}
writeFileSync(statePath, JSON.stringify(state));

}
if (process.argv.includes("--serve")) {
  const lines = createInterface({ input: process.stdin });
  try {
    for await (const line of lines) {
      try { await runRequest(JSON.parse(line)); }
      catch (error) {
        // #17: surface which budget ran out when the error carries a structured marker;
        // the message string itself is unchanged for existing consumers.
        const budget = error && typeof error === "object" && "budget" in error ? (error as { budget: string }).budget : undefined;
        process.stdout.write(JSON.stringify({ runtime_error: String(error), ...(budget ? { budget } : {}) }));
      }
      process.stdout.write("\n");
    }
  } finally { for (const { kernel } of workspaces.values()) kernel.close(); }
} else {
  try {
    await runRequest(JSON.parse(readFileSync(0, "utf8")));
  } catch (error) {
    // Non-serve single-request mode: keep the process exit non-zero and the error on
    // stderr (historical contract, py tests grep stderr), while the runtime_error
    // envelope keeps structured budget kinds observable on stdout (#17).
    const budget = error && typeof error === "object" && "budget" in error ? (error as { budget: string }).budget : undefined;
    process.stdout.write(JSON.stringify({ runtime_error: String(error), ...(budget ? { budget } : {}) }));
    console.error(String(error));
    process.exitCode = 1;
  } finally { for (const { kernel } of workspaces.values()) kernel.close(); }
}
}
