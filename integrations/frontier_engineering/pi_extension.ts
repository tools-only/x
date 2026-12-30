import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { delimiter, isAbsolute, relative, resolve, sep } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { installPiHost, type PiSubmissionPrepResult, type PiWorkspacePolicy } from "../../packages/cognitive-harness/src/kernel/host_pi.ts";
import type { DomainAdapter, PublishCandidate, UnitOutcome } from "../../packages/cognitive-harness/src/kernel/domain_adapter.ts";
import { DEFAULT_ON_EVENTS } from "../../packages/cognitive-harness/src/kernel/unit_settlement.ts";
import { isPrecheckEvidence, normalizeFailureSignature, validateFrontierCheckerCandidate } from "./frontier_adapter.ts";

const MAX_CANDIDATE_BYTES = 1024 * 1024;
const ALLOWED_CONTROL_KEYS = ["parentSelection", "precheckTools", "allowConsult", "phase", "verifyBeforeSubmit", "compactThresholdRatio", "diagnosticFocus", "unitTurnBudget", "factPriorityOrder"];
const VALID_FACT_KINDS = ["refuted", "failure", "constraint", "confirmed", "hypothesis"];
/** parentSelection modes that are not candidate ids. */
const PARENT_SELECTION_MODES = ["best", "diverse", "root", "keep_draft", "latest", "clean_slate"];
const DIAGNOSTIC_LENSES = ["repetition", "stagnation", "epistemicGaps", "capabilityFriction", "cognitiveProfile", "resourceAndEvolution"];
const PHASES = ["EXPLORE", "VERIFY", "EXPLOIT", "REFRAME"];

/** Read the latest frontier-pi config from FRONTIER_PI_CONFIG (falling back to the given config). */
function readLatestFrontierConfig(fallback: FrontierPiConfig): FrontierPiConfig {
  const configPath = process.env.FRONTIER_PI_CONFIG;
  if (!configPath || !existsSync(configPath)) return fallback;
  try { return JSON.parse(readFileSync(configPath, "utf8")) as FrontierPiConfig; }
  catch { return fallback; }
}

export type FrontierPiConfig = {
  root: string;
  workspace_root: string;
  task_files: string;
  archive: string;
  harness_tools: string;
  output_dir: string;
  target_name: string;
  task_prompt: string;
  public_metrics?: Record<string, unknown>;
  evaluated_history?: string;
  latest_failure?: Record<string, unknown>;
  feedback?: Record<string, unknown>;
  enable_consult?: boolean;
  enable_isolated_consult?: boolean;
  candidate_ids: string[];
  max_turns_per_iteration: number;
  max_identical_tool_repeats?: number;
  max_wall_seconds?: number | null;
  max_model_calls?: number | null;
  max_consecutive_provider_errors?: number | null;
  bash_timeout_seconds?: number | null;
  max_bash_timeout_seconds?: number | null;
  enable_async_jobs?: boolean;
  max_concurrent_jobs?: number | null;
  max_job_wall_seconds?: number | null;
  max_job_wait_seconds?: number | null;
  block_long_sleep_seconds?: number | null;
  evolution_arm?:
    | "full"
    | "fixed"
    | "pure_reason"
    | "static_matched"
    | "l1_l3"
    | "l1_l4"
    | "l1_l5"
    | "no_auto_binding"
    | "periodic_adaptation"
    | "rolling_summary"
    | "unified_no_policy"
    | "pure_meta"
    | "mwle_frozen"
    | "no_consistency";
  allow_component_publication?: boolean;
  auto_bind?: boolean;
  continuity_mode?: "structured" | "rolling_summary";
  continuity_max_chars?: number;
  periodic_every_n?: number | null;
  max_adapt_reviews?: number | null;
  evolution_policy_mode?: "mwle" | "none";
  policy_eta?: number | null;
  enforce_escalation_guard?: boolean;
  fail_fast_on_error?: boolean;
  job_execution_facts?: boolean;
  historical_trace_replay?: boolean;
  token_lambda?: number;
  token_budget?: number | null;
  max_units?: number | null;
  consistency_mode?: "full" | "legacy_unverified";
  review_mode?: "dual_track" | "unified";
  export_tools_dir: string;
  advisory_trials: boolean;
  trial_window: number;
  enable_python_tool: boolean;
  enable_codemode: boolean;
  allow_agent_stop?: boolean;
  no_progress_stop_rounds?: number;
  reasoning_projection?: boolean;
  seed_method_skill?: boolean;
  starter_pack?: boolean;
  allowed_evolution_layers?: Array<"L1" | "L2" | "L3" | "L4" | "L5">;
  allowed_carriers?: Array<"memory" | "skill" | "prompt" | "tool" | "subagent" | "orchestration">;
  enforce_usage_for_revise?: "always" | "after_exposure" | "off";
  evaluated_hashes?: Record<string, string>;
  retested_hashes?: string[];
  state_file?: string;
  runtime_env?: Record<string, string>;
};

const SAFE_RUNTIME_ENV_PREFIXES = ["FRONTIER_", "HARNESS_"];
const SAFE_THREAD_CAP_VARS = new Set([
  "OMP_NUM_THREADS",
  "OPENBLAS_NUM_THREADS",
  "MKL_NUM_THREADS",
  "NUMEXPR_NUM_THREADS",
  "VECLIB_MAXIMUM_THREADS",
  "RAYON_NUM_THREADS",
]);
const BLOCKED_ENV_PATTERNS = /(_API_KEY|_API_TOKEN|_AUTH_TOKEN|_SECRET_KEY|_SECRET|PASSWORD|CREDENTIAL)$/i;
const BLOCKED_BENCHMARK_ENV_VARS = new Set([
  "FRONTIER_ENGINEERING_ROOT",
  "FRONTIER_EVAL_UNIFIED_SOURCE_BENCHMARK_DIR",
  "FRONTIER_EVAL_UNIFIED_BENCHMARK_DIR",
  "FRONTIER_EVAL_UNIFIED_CANDIDATE_PATH",
  "JOBSHOP_BENCHMARK_JSON",
]);

/** Synchronize dynamic FRONTIER_* / HARNESS_* task/evaluation environment variables
 *  (and safely merge PYTHONPATH) into the live Pi Node process so every subsequent
 *  bash/python subprocess reads fresh paths and imports harness_ctx directly. */
export function syncFrontierEnv(config: FrontierPiConfig): void {
  for (const existingKey of Object.keys(process.env)) {
    if (BLOCKED_BENCHMARK_ENV_VARS.has(existingKey.toUpperCase())) {
      delete process.env[existingKey];
    }
  }
  const entries = config.runtime_env;
  if (entries && typeof entries === "object") {
    for (const [key, value] of Object.entries(entries)) {
      if (typeof value !== "string" || BLOCKED_ENV_PATTERNS.test(key)) continue;
      if (key === "FRONTIER_PI_CONFIG" || BLOCKED_BENCHMARK_ENV_VARS.has(key.toUpperCase())) continue;
      if (key === "PYTHONPATH") {
        const incoming = value.split(delimiter).filter(Boolean);
        const existing = (process.env.PYTHONPATH ?? "").split(delimiter).filter(Boolean);
        const merged = [...new Set([...incoming, ...existing])];
        if (merged.length) process.env.PYTHONPATH = merged.join(delimiter);
        continue;
      }
      if (!SAFE_RUNTIME_ENV_PREFIXES.some(prefix => key.startsWith(prefix)) && !SAFE_THREAD_CAP_VARS.has(key)) continue;
      process.env[key] = value;
    }
  }
  if (config.export_tools_dir) {
    const toolDir = resolve(config.export_tools_dir);
    const existing = (process.env.PYTHONPATH ?? "").split(delimiter).filter(Boolean);
    if (!existing.includes(toolDir)) {
      process.env.PYTHONPATH = [toolDir, ...existing].join(delimiter);
    }
  }
}

function matchesCandidateSelection(value: string, candidateIds: readonly string[]): boolean {
  if (PARENT_SELECTION_MODES.includes(value) || candidateIds.includes(value)) return true;
  if (value.length >= 7 && /^[0-9a-zA-Z_-]+$/.test(value)) {
    const prefixMatches = candidateIds.filter(id => id.startsWith(value));
    if (prefixMatches.length === 1) return true;
  }
  return false;
}

/** Shared control validation for the Frontier family: permissive on the L5 universal
 *  controls, strict on the Frontier selection controls. Pi never exposes `effort`. */
export function validateFrontierPiControls(
  controls: Record<string, unknown>, componentAllow: readonly string[] | null, candidateIds: readonly string[],
): void {
  const unknown = Object.keys(controls).filter(key => !ALLOWED_CONTROL_KEYS.includes(key));
  if (unknown.length) {
    throw Error(`invalid Frontier policy controls: unknown key(s) ${unknown.join(", ")} (allowed: ${ALLOWED_CONTROL_KEYS.join(", ")})`);
  }
  if (controls.parentSelection !== undefined) {
    if (typeof controls.parentSelection !== "string" || !matchesCandidateSelection(controls.parentSelection, candidateIds)) {
      const idsHint = candidateIds.length ? `, or sha prefix (>=7 chars) of [${candidateIds.slice(0, 6).map(id => id.slice(0, 8)).join(", ")}]` : "";
      throw Error(`invalid Frontier policy controls: invalid parentSelection ${JSON.stringify(controls.parentSelection)} (expected one of ${PARENT_SELECTION_MODES.join(", ")}${idsHint})`);
    }
  }
  if (controls.allowConsult !== undefined && typeof controls.allowConsult !== "boolean") {
    throw Error("invalid Frontier policy controls: allowConsult must be a boolean");
  }
  if (controls.precheckTools !== undefined) {
    const badTool = !Array.isArray(controls.precheckTools) || controls.precheckTools.find(name =>
      typeof name !== "string" || (componentAllow !== null && !componentAllow.includes(name)));
    if (badTool !== undefined || !Array.isArray(controls.precheckTools)) {
      throw Error(`invalid Frontier policy controls: invalid precheckTools ${JSON.stringify(controls.precheckTools)}`);
    }
  }
  if (controls.phase !== undefined && !PHASES.includes(String(controls.phase))) {
    throw Error(`invalid Frontier policy controls: invalid phase ${JSON.stringify(controls.phase)} (allowed: ${PHASES.join(", ")})`);
  }
  if (controls.verifyBeforeSubmit !== undefined && typeof controls.verifyBeforeSubmit !== "boolean") {
    throw Error("invalid Frontier policy controls: verifyBeforeSubmit must be a boolean");
  }
  if (controls.compactThresholdRatio !== undefined && (typeof controls.compactThresholdRatio !== "number"
    || !Number.isFinite(controls.compactThresholdRatio)
    || controls.compactThresholdRatio < 0.5 || controls.compactThresholdRatio > 0.95)) {
    throw Error("invalid Frontier policy controls: compactThresholdRatio must be a number in [0.5, 0.95]");
  }
  if (controls.diagnosticFocus !== undefined) {
    const validFocus = Array.isArray(controls.diagnosticFocus) && controls.diagnosticFocus.every(lens =>
      typeof lens === "string" && DIAGNOSTIC_LENSES.includes(lens));
    if (!validFocus) {
      throw Error(`invalid Frontier policy controls: diagnosticFocus must be an array from [${DIAGNOSTIC_LENSES.join(", ")}]`);
    }
  }
  if (controls.unitTurnBudget !== undefined && (typeof controls.unitTurnBudget !== "number"
    || !Number.isInteger(controls.unitTurnBudget) || controls.unitTurnBudget < 1)) {
    throw Error("invalid Frontier policy controls: unitTurnBudget must be an integer >= 1");
  }
  if (controls.factPriorityOrder !== undefined) {
    const validOrder = Array.isArray(controls.factPriorityOrder) && controls.factPriorityOrder.every(kind =>
      typeof kind === "string" && VALID_FACT_KINDS.includes(kind));
    if (!validOrder) {
      throw Error(`invalid Frontier policy controls: factPriorityOrder must be an array from [${VALID_FACT_KINDS.join(", ")}]`);
    }
  }
}

const withinDir = (root: string, target: string) => {
  const rel = relative(root, target);
  return rel === "" || (!rel.startsWith(".." + sep) && rel !== ".." && !isAbsolute(rel));
};

/** Resolve a path inside the workspace, rejecting escapes (including symlink escapes). */
function withinWorkspace(workspaceRoot: string, rawPath: string): string | null {
  const root = resolve(workspaceRoot);
  const target = resolve(root, rawPath);
  if (!withinDir(root, target)) return null;
  try {
    const realRoot = realpathSync(root);
    const realTarget = realpathSync(target);
    if (!withinDir(realRoot, realTarget)) return null;
    return target;
  } catch { return target; }
}

function readCandidateFile(path: string, allow: string[]): { ok: true; code: string } | { ok: false; error: string } {
  const target = resolve(path);
  if (!allow.includes(target)) return { ok: false, error: `candidate path must be one of: ${allow.join(", ")}` };
  if (!existsSync(target)) return { ok: false, error: `candidate file does not exist: ${target}` };
  if (!statSync(target).isFile()) return { ok: false, error: `candidate path is not a file: ${target}` };
  const bytes = readFileSync(target);
  if (bytes.length === 0) return { ok: false, error: `candidate file is empty: ${target}` };
  if (bytes.length > MAX_CANDIDATE_BYTES) return { ok: false, error: `candidate file exceeds 1 MiB (${bytes.length} bytes): ${target}` };
  let code: string;
  try { code = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch { return { ok: false, error: `candidate file is not valid UTF-8: ${target}` }; }
  return { ok: true, code };
}

export class FrontierPiAdapter implements DomainAdapter {
  readonly domainId = "frontier_engineering_pi";
  /** One unit per iteration: input and receipt of the same iteration share the unit id. */
  private currentUnit = 0;
  private iterationOf(raw: any, advance = false): number {
    const feedback = raw?.feedback ?? raw ?? {};
    const value = raw?.iteration ?? feedback.iteration ?? raw?.task?.iteration ?? raw?.receipt?.iteration;
    const n = Number(value);
    if (Number.isFinite(n) && n > 0) return n;
    return advance ? this.currentUnit + 1 : Math.max(1, this.currentUnit);
  }
  constructor(protected config: FrontierPiConfig) {}
  candidatePaths(): string[] {
    const paths = [resolve(this.config.workspace_root, this.config.target_name)];
    if (this.config.output_dir) paths.push(resolve(this.config.output_dir, "candidates", this.config.target_name));
    return paths;
  }
  describe() {
    const arm = this.config.evolution_arm || "pure_meta";
    const defaultEvolution = arm === "pure_meta"
      ? { mode: "on_events" as const, onEvents: [] as string[], maxRounds: 6 }
      : { mode: "on_events" as const, onEvents: [...DEFAULT_ON_EVENTS], minNoProgressStreak: 2, noProgressCooldown: 2, noGainBackoffAfter: 2, noGainCooldownUnits: 3, milestoneEveryN: 4, strategyEveryN: 8, maxRounds: 6 };
    return { taskPrompt: this.config.task_prompt, nativeTools: [{ name: "submit_candidate" }], unitName: "candidate", budgets: {},
      defaultEvolution,
      wiredControlKeys: ["parentSelection", "phase", "verifyBeforeSubmit", "precheckTools", "allowConsult", "unitTurnBudget", "factPriorityOrder"] };
  }
  /** The receipt may arrive as a top-level public event (pi_algorithm emits
   *  `{...receipt, sequence, type}`) or wrapped as `{feedback: {...}}`. Normalize
   *  once so onReceipt/closeUnit agree on status, validity, score and iteration. */
  private feedbackOf(raw: any): Record<string, any> {
    return (raw?.feedback ?? raw ?? {}) as Record<string, any>;
  }
  onInput(raw: any) {
    const unitId = this.iterationOf(raw, true);
    this.currentUnit = unitId;
    const task = raw?.task ?? {};
    return [{ unitId, requestId: raw?.requestId, actor: "system" as const, kind: "input" as const,
      payload: { goalSummary: String(task.prompt ?? task.goal ?? this.config.task_prompt), task, iteration: unitId } }];
  }
  onReceipt(raw: any) {
    const feedback = this.feedbackOf(raw);
    const unitId = this.iterationOf(raw, false);
    this.currentUnit = unitId;
    const precheck = isPrecheckEvidence(feedback.evaluation_source);
    return [{ unitId, requestId: raw?.requestId, actor: "system" as const, kind: "receipt" as const,
      provenance: precheck ? "agent_precheck" as const : "evaluator" as const,
      payload: { ...feedback, status: raw?.status ?? feedback.status,
        summary: String(feedback.validation_diagnostic ?? raw?.summary ?? feedback.summary ?? ""),
        ...(raw?.summary !== undefined ? { feedback_summary: raw.summary } : {}),
        ...(raw?.metrics ?? feedback.metrics ? { metrics: raw?.metrics ?? feedback.metrics } : {}) } }];
  }
  closeUnit(raw: any): UnitOutcome {
    const feedback = this.feedbackOf(raw);
    const source = feedback.evaluation_source;
    const unitId = this.iterationOf(raw, false);
    this.currentUnit = unitId;
    const status = raw?.status ?? feedback.status;
    const evaluatorVerdict = !isPrecheckEvidence(source) && typeof feedback.valid === "boolean";
    const rejected = feedback.valid === false || status === "rejected";
    const numericMap = (raw: unknown): Record<string, number> | undefined => {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
      const entries = Object.entries(raw as Record<string, unknown>)
        .filter((e): e is [string, number] => typeof e[1] === "number" && Number.isFinite(e[1]));
      return entries.length > 0 ? Object.fromEntries(entries) : undefined;
    };
    const rawMetrics = numericMap(feedback.metrics) ?? {};
    if (rawMetrics.elapsed_s === undefined && typeof feedback.elapsed_ms === "number" && Number.isFinite(feedback.elapsed_ms)) {
      rawMetrics.elapsed_s = feedback.elapsed_ms / 1000;
    }
    const rawBreakdown = numericMap(feedback.public_breakdown);
    const isDuplicate = status === "duplicate" || feedback.duplicate === true;
    const isInfra = status === "environment_error" || source === "infra_fault" || feedback.infra_error === true;
    const failureKind: "content_invalid" | "duplicate" | "infra_error" | undefined = isDuplicate
      ? "duplicate"
      : isInfra
        ? "infra_error"
        : (rejected && !isPrecheckEvidence(source) ? "content_invalid" : undefined);
    return { unitId, valid: feedback.valid === true && status !== "rejected", done: Boolean(raw?.pass_result?.completed ?? raw?.done ?? feedback.episode_complete),
      failures: Number(raw?.pass_result?.failures ?? (rejected ? 1 : 0)),
      noProgress: raw?.pass_result?.no_progress === true,
      provenance: isPrecheckEvidence(source) ? "agent_precheck" : evaluatorVerdict ? "evaluator" : "host",
      score: typeof feedback.relative_score === "number" ? feedback.relative_score : typeof feedback.score === "number" ? feedback.score : null,
      ...(Object.keys(rawMetrics).length > 0 ? { receiptMetrics: rawMetrics } : {}),
      ...(rawBreakdown ? { publicBreakdown: rawBreakdown } : {}),
      ...(feedback.noise === true ? { noisy: true } : {}),
      ...(isDuplicate ? { duplicate: true } : {}),
      ...(isInfra ? { infraError: true } : {}),
      ...(typeof feedback.submitted === "boolean" ? { submitted: feedback.submitted } : {}),
      ...(typeof feedback.evaluated === "boolean" ? { evaluated: feedback.evaluated } : {}),
      ...(failureKind ? { failureKind } : {}),
      summary: String(feedback.validation_diagnostic ?? raw?.summary ?? feedback.summary ?? raw?.pass_result?.facts?.join("; ") ?? ""),
      artifactHash: typeof feedback.sha256 === "string" ? feedback.sha256 : typeof raw?.sha256 === "string" ? raw.sha256 : undefined,
      checks: Array.isArray(feedback.precheck_checks) ? feedback.precheck_checks : [],
      failureSignature: rejected && !isPrecheckEvidence(source) && !isInfra && !isDuplicate
        ? normalizeFailureSignature(feedback.validation_diagnostic ?? feedback.diagnostic ?? raw?.diagnostic) : undefined,
      domainFacts: { proposalRequestId: feedback.process_request_id, artifactRef: typeof feedback.submission?.ref === "string" ? feedback.submission.ref : undefined } };
  }
  resolveArtifact(artifactHash: string): string | undefined {
    const want = String(artifactHash ?? "").trim().toLowerCase();
    if (!want || !/^[0-9a-f]{6,64}$/.test(want)) return undefined;
    const searchDirs = [
      this.config.archive,
      this.config.output_dir ? resolve(this.config.output_dir, "candidates") : undefined,
    ].filter((dir): dir is string => Boolean(dir && existsSync(dir)));
    const readIfMatch = (filePath: string): string | undefined => {
      try {
        const st = statSync(filePath);
        if (!st.isFile() || st.size === 0 || st.size > MAX_CANDIDATE_BYTES) return undefined;
        const bytes = readFileSync(filePath);
        const sha = createHash("sha256").update(bytes).digest("hex");
        if (sha === want || sha.startsWith(want)) {
          return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        }
      } catch { /* ignore unreadable/non-UTF8 entries */ }
      return undefined;
    };
    const scanDir = (dir: string, depth = 0): string | undefined => {
      if (depth > 2) return undefined;
      let entries: string[];
      try { entries = readdirSync(dir); } catch { return undefined; }
      for (const name of entries) {
        const full = resolve(dir, name);
        if (!withinDir(dir, full)) continue;
        let st;
        try { st = statSync(full); } catch { continue; }
        if (st.isFile()) {
          const hit = readIfMatch(full);
          if (hit !== undefined) return hit;
        } else if (st.isDirectory()) {
          const hit = scanDir(full, depth + 1);
          if (hit !== undefined) return hit;
        }
      }
      return undefined;
    };
    for (const dir of searchDirs) {
      const hit = scanDir(dir);
      if (hit !== undefined) return hit;
    }
    return undefined;
  }
  workspaceContext() {
    return { candidate_code: this.readWorkspaceTarget(), public_metrics: this.config.public_metrics ?? {},
      evaluated_history: this.config.evaluated_history ?? "", latest_failure: this.config.latest_failure ?? {} };
  }
  objectiveContext() { const { evaluated_history: _history, ...rest } = this.workspaceContext(); return rest; }
  reservedMetricKeys() { return ["best_score", "relative_score", "paired", "score"]; }
  evolutionBaseline() {
    const feedback = this.config.feedback ?? {};
    return { relative_score: feedback.relative_score, measurement_interval: feedback.measurement_interval ?? "unreported" };
  }
  /** Slice 3: compact, domain-specific briefing facts for ADAPT tracks (read live from the state snapshot). */
  reviewBrief(track: "engineering_l1_l3" | "strategy_l4_l5" | "unified"): Record<string, unknown> {
    const readJson = (path: string | undefined): Record<string, any> | undefined => {
      if (!path || !existsSync(path)) return undefined;
      try { return JSON.parse(readFileSync(path, "utf8")) as Record<string, any>; } catch { return undefined; }
    };
    const latest = readLatestFrontierConfig(this.config);
    const state = readJson(this.config.state_file) ?? {};
    const candidateIds: string[] = Array.isArray(latest.candidate_ids) ? latest.candidate_ids.map(String)
      : Array.isArray(state.candidate_ids) ? state.candidate_ids.map(String) : [];
    const maxToolCalls = Number(latest.max_turns_per_iteration ?? this.config.max_turns_per_iteration ?? 8);
    const brief: Record<string, unknown> = {
      budget_facts: {
        iteration: state.iteration, iterations: state.iterations,
        remaining_units: state.remaining_units, remaining_model_calls: state.remaining_model_calls,
        remaining_wall_s: state.remaining_wall_s, eval_timeout_s: state.eval_timeout_s ?? latest.eval_timeout_s,
      },
      ...(state.run_health && typeof state.run_health === "object" ? { run_health: state.run_health } : {}),
      ...(state.official_eval_budget && typeof state.official_eval_budget === "object" ? { official_eval_budget: state.official_eval_budget } : {}),
      ...(Array.isArray(state.recent_score_deltas) && state.recent_score_deltas.length ? { recent_score_deltas: state.recent_score_deltas.slice(-5) } : {}),
      ...(state.recent_trajectory_stats && typeof state.recent_trajectory_stats === "object" ? { recent_trajectory_stats: state.recent_trajectory_stats } : {}),
      ...(state.last_eval && typeof state.last_eval === "object" && state.last_eval.public_breakdown && typeof state.last_eval.public_breakdown === "object" && Object.keys(state.last_eval.public_breakdown).length
        ? { latest_public_breakdown: state.last_eval.public_breakdown } : {}),
      ...(state.best_public_breakdown && typeof state.best_public_breakdown === "object" && Object.keys(state.best_public_breakdown).length
        ? { best_public_breakdown: state.best_public_breakdown } : {}),
      ...(track !== "unified" && Array.isArray(state.task_demands) && state.task_demands.length ? { task_demands: state.task_demands.slice(0, 6) } : {}),
    };
    if ((track === "engineering_l1_l3" || track === "unified") && state.artifact_digest && typeof state.artifact_digest === "object") {
      const ad = state.artifact_digest as Record<string, any>;
      brief.artifact_digest = {
        path: ad.path, lines: ad.lines, bytes: ad.bytes, sha12: ad.sha12,
        ...(Array.isArray(ad.imports) ? { imports: ad.imports.slice(0, 8) } : {}),
        ...(Array.isArray(ad.symbols) ? { symbols: ad.symbols.slice(0, 12) } : {}),
        ...(ad.parse_error ? { parse_error: ad.parse_error } : {}),
      };
    }
    if (track !== "strategy_l4_l5" && track !== "unified") return brief;
    const rows: Array<Record<string, any>> = Array.isArray(state.trajectory_rows) ? state.trajectory_rows : [];
    const anchors: Array<Record<string, any>> = Array.isArray(state.pareto_anchors) ? state.pareto_anchors : [];
    const fmtAnchor = (anchor: Record<string, any>) => ({
      ...anchor,
      label: `it${anchor.iter}(sha=${anchor.sha ?? anchor.sha8 ?? "?"}, score=${anchor.score}, eval=${anchor.eval_s ?? "?"}s, ${anchor.code_kb ?? "?"}KB)`,
    });
    const anchorShas = anchors.map(anchor => String(anchor.sha ?? "")).filter(sha => sha.length >= 7);
    const recentPrefixes = candidateIds.slice(-8).map(id => id.slice(0, 8));
    const shaPrefixes = [...new Set([...anchorShas, ...recentPrefixes])].filter(prefix => /^[0-9a-f]{7,8}$/.test(prefix));
    const valid = rows.filter(row => row.valid === true && typeof row.score === "number");
    const earlyRows = valid.slice(0, 4);
    const earlyGain = earlyRows.length >= 2 ? Number((earlyRows.at(-1)!.score - earlyRows[0].score).toFixed(4)) : null;
    const lateRows = valid.slice(-4);
    const lateGain = lateRows.length >= 2 ? Number((lateRows.at(-1)!.score - lateRows[0].score).toFixed(4)) : null;
    const fmtNum = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : null);
    // Single structured source of truth: the dossier formats each row itself (formatLedgerRow).
    // Legacy `trajectory_ledger` string lines are still parsed by buildCompactDossier when present,
    // but we no longer duplicate the same data in both fields.
    brief.trajectory_rows = rows;
    const solutions: Array<Record<string, any>> = Array.isArray(state.solutions)
      ? state.solutions.map((sol: Record<string, any>) => ({
          ...sol,
          ...(typeof sol.archive_file === "string" && sol.archive_file
            ? { archive_file: sol.archive_file.split(/[\\/]/).pop() }
            : {}),
        }))
      : [];
    const radar = state.radar_frontier && typeof state.radar_frontier === "object" ? state.radar_frontier as Record<string, any> : {};
    const editMix = state.edit_mix && typeof state.edit_mix === "object" ? state.edit_mix : undefined;
    // Count the already-recorded structure deltas without assigning a direction or selecting a parent.
    const structureCounts: Record<string, number> = {};
    for (const row of rows) {
      if (typeof row.change_kind === "string" && row.change_kind) {
        structureCounts[row.change_kind] = (structureCounts[row.change_kind] ?? 0) + 1;
      }
    }
    const recentStructure = rows.slice(-4).filter(row => row.change_kind).map(row => ({
      iter: row.iter, kind: row.change_kind,
      ...(row.structure_delta_summary ? { delta: String(row.structure_delta_summary).slice(0, 80) } : {}),
    }));
    const recentEvalBudget = rows
      .filter(row => typeof row.eval_budget_pct === "number")
      .slice(-4)
      .map(row => ({
        iter: row.iter,
        eval_s: typeof row.eval_s === "number" ? row.eval_s : null,
        budget_pct: row.eval_budget_pct,
        host_load: row.eval_host_load ?? null,
      }));
    const costGainSummary = {
      late_gain: lateGain,
      latest_budget_pct: typeof radar.top_budget_pct === "number" ? radar.top_budget_pct : null,
      headroom_s: typeof radar.headroom_s === "number" ? radar.headroom_s : null,
      eval_s_trend: recentEvalBudget.map(item => item.eval_s),
    };
    const evidenceAndNoise = {
      eval_host_load_recent: recentEvalBudget.slice(-2).map(item => item.host_load).filter(Boolean),
      public_breakdown_summary: (solutions.slice(-1)[0]?.public_breakdown ?? undefined) ?? undefined,
    };
    brief.search_topology = {
      ...(anchors.length ? { pareto_anchors: anchors.map(fmtAnchor) } : {}),
      branches_explored: state.branches_explored,
      recent_4_outcomes: rows.slice(-4).map(row => ({ iter: row.iter, valid: row.valid, score: row.score })),
      early_vs_late_gain: { early: earlyGain, late: lateGain },
      workspace_draft_differs_from_best: state.workspace_draft_differs_from_best,
      plateau_active: Boolean(state.plateau_active),
      plateau_switch_after: state.plateau_switch_after,
      plateau_switches: state.plateau_switches,
      keep_draft_no_improve_streak: state.keep_draft_no_improve_streak,
      ...(state.plateau_keep_draft_released ? { plateau_keep_draft_released: true } : {}),
      ...(state.plateau_suppressed_by ? { plateau_suppressed_by: state.plateau_suppressed_by } : {}),
      ...(editMix ? { edit_mix: editMix } : {}),
      ...(Object.keys(structureCounts).length ? { structure_counts: structureCounts, recent_structure: recentStructure } : {}),
      cost_gain_summary: costGainSummary,
      evidence_and_noise: evidenceAndNoise,
      ...(Object.keys(radar).length ? { radar_frontier: radar } : {}),
    };
    brief.control_valid_domains = {
      parentSelection: ["best", "diverse", "root", "keep_draft", "latest", "clean_slate", ...shaPrefixes],
      phase: ["EXPLORE", "VERIFY", "EXPLOIT", "REFRAME"],
      unitTurnBudget: [maxToolCalls, 2 * maxToolCalls],
      factPriorityOrder: [...VALID_FACT_KINDS],
      allowConsult: (latest.enable_consult ?? this.config.enable_consult) !== false,
    };
    return brief;
  }
  validateCandidate(candidate: PublishCandidate) { return validateFrontierCheckerCandidate(candidate); }
  private readWorkspaceTarget(): string {
    const target = resolve(this.config.workspace_root, this.config.target_name);
    return existsSync(target) ? readFileSync(target, "utf8") : "";
  }
}

export function buildWorkspacePolicy(config: FrontierPiConfig): PiWorkspacePolicy {
  return {
    workspaceRoot: config.workspace_root,
    readonlyPaths: [config.task_files, config.archive, config.harness_tools, config.state_file].filter(Boolean) as string[],
    protectedTargetFiles: config.target_name ? [resolve(config.workspace_root, config.target_name)] : [],
    denyPaths: [config.root, resolve(config.output_dir, "candidates")].filter(Boolean),
    localVerificationTools: ["bash", "powershell", "codemode"],
    enableWorkTool: false,
    enablePythonTool: config.enable_python_tool === true,
    codemodeActive: config.enable_codemode === true,
    maxToolCallsPerUnit: config.max_turns_per_iteration,
    ...(typeof config.bash_timeout_seconds === "number" && config.bash_timeout_seconds > 0
      ? { defaultShellTimeoutSeconds: config.bash_timeout_seconds } : {}),
    ...(typeof config.max_bash_timeout_seconds === "number" && config.max_bash_timeout_seconds > 0
      ? { maxShellTimeoutSeconds: config.max_bash_timeout_seconds } : {}),
    ...(config.enable_async_jobs !== false ? {
      asyncJobs: {
        executionFacts: config.job_execution_facts ?? ((config.evolution_arm || "pure_meta") === "pure_meta"),
        enabled: true,
        ...(typeof config.max_concurrent_jobs === "number" && config.max_concurrent_jobs > 0 ? { maxConcurrentJobs: Math.floor(config.max_concurrent_jobs) } : {}),
        ...(typeof config.max_job_wall_seconds === "number" && config.max_job_wall_seconds > 0 ? { maxJobWallSeconds: Math.floor(config.max_job_wall_seconds) } : {}),
        ...(typeof config.max_job_wait_seconds === "number" && config.max_job_wait_seconds > 0 ? { maxWaitSeconds: Math.floor(config.max_job_wait_seconds) } : {}),
        ...(typeof config.block_long_sleep_seconds === "number" && config.block_long_sleep_seconds > 0 ? { blockLongSleepSeconds: Math.floor(config.block_long_sleep_seconds) } : {}),
      },
    } : {}),
    exportToolsDir: config.export_tools_dir,
    experimentLedgerPath: resolve(config.workspace_root, "work", "experiment_ledger.jsonl"),
    branchesDir: resolve(config.workspace_root, "work"),
    cacheDir: resolve(config.workspace_root, ".harness_cache"),
    stateFilePath: config.state_file,
    compactMemoryInlineMaxChars: 600,
    runtimeEnvHint: (() => {
      const arm = config.evolution_arm || "pure_meta";
      const starterPack = config.starter_pack ?? !(arm === "static_matched" || arm === "pure_reason" || arm === "fixed" || arm === "pure_meta");
      const envVars = "Live os.environ vars: FRONTIER_TARGET_FILE, FRONTIER_TARGET_SHA, FRONTIER_TASK_FILES_DIR, FRONTIER_BEST_FILE, FRONTIER_STATE_FILE, FRONTIER_LAST_EVAL_JSON, FRONTIER_EVAL_PYTHON, FRONTIER_HOST_CPUS, HARNESS_LEDGER_FILE, HARNESS_BRANCHES_DIR, HARNESS_CACHE_DIR.";
      return starterPack
        ? `Use \`import harness_ctx as ctx\` (on PYTHONPATH) for raw ledger/storage: ctx.state()/official_ledger()/local_ledger()/log_experiment()/solutions()/diff_solutions()/extract_symbol()/run_bench()/profile()/cache_put/get/list()/task_state()/proposals()/note_need() (HARNESS_CACHE_DIR persists across parent switches). ${envVars}`
        : `Use \`import harness_ctx as ctx\` (on PYTHONPATH) for raw objective data and storage primitives: ctx.state()/official_ledger()/local_ledger()/run_health()/solutions()/read_solution()/cache_put/get/list() (HARNESS_CACHE_DIR persists across parent switches). ${envVars}`;
    })(),
    onBeforeToolCall({ toolName, input }) {
      if (toolName !== "bash" || typeof input.command !== "string") return;
      // Catch whole-root or out-of-workspace filesystem searches before spawning Bash.
      const broadFind = /(?:^|[\s;&|(`])(?:\/usr\/bin\/|\/bin\/)?find\s+(?:-[HLP]\s+)*(?:\/|"\/"|'\/'|\.\.(?:\/[^\s;&|)]*)?|~(?:\/[^\s;&|)]*)?|\/(?:home|root|workspace|usr|var|opt|etc|tmp)(?:\/)?)(?=\s|[;&|)]|$)/;
      if (broadFind.test(input.command)) {
        const hint = "Search only inside ./task_files/ (find ./task_files -name '<filename>'). Files outside this workspace and ./task_files/ are not accessible; do not scan external directories.";
        return { block: true, reason: `Out-of-workspace find was skipped. ${hint}` };
      }
    },
  };
}

export function installFrontierPi(pi: ExtensionAPI, config: FrontierPiConfig): void {
  if (!config.root || !config.workspace_root) throw Error("FRONTIER_PI_CONFIG requires root and workspace_root");
  const adapter = new FrontierPiAdapter(config);
  // Pi RPC bridge: the Python runner drives the two host commands by sending
  // a `prompt` whose message starts with `/<name> <json-arg>`; Pi executes a
  // registered extension command inline (no model turn) and returns the RPC
  // response. The wrapper below captures the host's commands so it can route
  // the payload to the right implementation and surface the file result.
  // Pi's extension loader hands the runner's own ExtensionAPI object to every
  // extension, so wrapping installPiHost's `pi` would miss the command
  // handler; register the bridge directly on the real API instead.
  const arm = config.evolution_arm || "pure_meta";
  const legacyFixed = arm === "fixed";
  const isPureReason = arm === "pure_reason";
  const isStaticMatched = arm === "static_matched";
  const isL1L3 = arm === "l1_l3";
  const isNoAutoBinding = arm === "no_auto_binding";
  const isPeriodic = arm === "periodic_adaptation";
  const isRollingSummary = arm === "rolling_summary";
  const isUnifiedNoPolicy = arm === "unified_no_policy";
  const isPureMeta = arm === "pure_meta";
  const isMwleFrozen = arm === "mwle_frozen";
  const isNoConsistency = arm === "no_consistency";
  const full = !legacyFixed;
  const evolutionEnabled = !legacyFixed && !isStaticMatched && !isPureReason;
  const allowComponentPublication = config.allow_component_publication ?? (legacyFixed ? true : evolutionEnabled);
  const autoBind = config.auto_bind ?? (legacyFixed || isStaticMatched || isPureReason || isNoAutoBinding ? false : true);
  const continuityMode = config.continuity_mode ?? (isRollingSummary ? "rolling_summary" : "structured");
  const continuityMaxChars = config.continuity_max_chars ?? 4608;
  const consistencyMode = config.consistency_mode ?? (isNoConsistency ? "legacy_unverified" : "full");
  const evolutionPolicyMode = config.evolution_policy_mode ?? (isUnifiedNoPolicy || isPureMeta || !evolutionEnabled ? "none" : "mwle");
  const policyEta = typeof config.policy_eta === "number" && Number.isFinite(config.policy_eta) && config.policy_eta >= 0
    ? config.policy_eta
    : (isMwleFrozen ? 0 : undefined);
  const enforceEscalationGuard = isPureMeta ? false : config.enforce_escalation_guard === true;
  const failFastOnError = config.fail_fast_on_error ?? (evolutionPolicyMode === "mwle");
  const tokenLambda = typeof config.token_lambda === "number" && Number.isFinite(config.token_lambda) && config.token_lambda >= 0
    ? config.token_lambda : 0;
  const tokenBudget = typeof config.token_budget === "number" && Number.isFinite(config.token_budget) && config.token_budget > 0
    ? Math.floor(config.token_budget) : undefined;
  const maxUnits = typeof config.max_units === "number" && Number.isFinite(config.max_units) && config.max_units > 0
    ? Math.floor(config.max_units) : undefined;
  const allowedLayers = config.allowed_evolution_layers
    ?? (isStaticMatched || isPureReason || legacyFixed ? [] : isL1L3 ? ["L1", "L2", "L3"] : undefined);
  const starterPack = config.starter_pack ?? !(isStaticMatched || isPureReason || legacyFixed || isPureMeta);
  const seedMethodSkill = config.seed_method_skill ?? (starterPack && !isL1L3);
  const maxReviews = config.max_adapt_reviews ?? undefined;
  const periodicEveryN = Math.max(1, Number(config.periodic_every_n ?? 4) || 4);
  const defaultEvolution = isPeriodic
    ? {
        mode: "periodic" as const,
        everyNUnits: periodicEveryN,
        maxRounds: 6,
        strategyEveryN: 8,
        lockPeriodic: true,
        ...(maxReviews !== undefined ? { maxReviews } : {}),
      }
    : isPureMeta
      ? (config.periodic_every_n
          ? {
              mode: "periodic" as const,
              everyNUnits: periodicEveryN,
              maxRounds: 6,
              ...(maxReviews !== undefined ? { maxReviews } : {}),
            }
          : {
              mode: "on_events" as const,
              onEvents: [] as string[],
              maxRounds: 6,
              ...(maxReviews !== undefined ? { maxReviews } : {}),
            })
      : {
          mode: "on_events" as const,
          onEvents: [...DEFAULT_ON_EVENTS],
          minNoProgressStreak: 2,
          noProgressCooldown: 2,
          noGainBackoffAfter: 2,
          noGainCooldownUnits: 3,
          milestoneEveryN: 4,
          strategyEveryN: 8,
          maxRounds: 6,
          ...(maxReviews !== undefined ? { maxReviews } : {}),
        };
  const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<unknown> | unknown }>();
  const originalRegister = pi.registerCommand?.bind(pi);
  const wrappedPi = new Proxy(pi, {
    get(target, prop, receiver) {
      if (prop === "registerCommand" && originalRegister) {
        return (name: string, command: { handler: (args: string, ctx: unknown) => Promise<unknown> | unknown }) => {
          commands.set(name, command);
          return originalRegister(name, command);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as ExtensionAPI;
  const readLatestConfig = (): FrontierPiConfig => {
    const configPath = process.env.FRONTIER_PI_CONFIG;
    if (!configPath || !existsSync(configPath)) return config;
    try { return JSON.parse(readFileSync(configPath, "utf8")) as FrontierPiConfig; }
    catch { return config; }
  };
  syncFrontierEnv(config);
  installPiHost(wrappedPi, {
    root: config.root,
    adapter,
    reviewPrompt: readFileSync(new URL("./pi_adapt_prompt.md", import.meta.url), "utf8"),
    dossierMode: "compact_dual_track",
    reviewMode: config.review_mode === "dual_track" ? "dual_track" : "unified",
    reviewPrompts: {
      engineering_l1_l3: readFileSync(new URL("./pi_adapt_prompt_engineering.md", import.meta.url), "utf8"),
      strategy_l4_l5: readFileSync(new URL("./pi_adapt_prompt_strategy.md", import.meta.url), "utf8"),
      unified: readFileSync(new URL(isPureMeta ? "./pi_adapt_prompt_pure_meta.md" : "./pi_adapt_prompt_unified.md", import.meta.url), "utf8"),
    },
    prime: [1, 2, 3, 4].map(() => full),
    projectionThreshold: 12000,
    projectionEnabled: config.reasoning_projection === true,
    settlementEnabled: true,
    evolutionEnabled,
    historicalTraceReplay: config.historical_trace_replay ?? isPureMeta,
    allowComponentPublication,
    autoBind,
    continuityMode,
    continuityMaxChars,
    consistencyMode,
    evolutionPolicyMode,
    ...(policyEta !== undefined ? { policyEta } : {}),
    enforceEscalationGuard,
    failFastOnError,
    tokenLambda,
    ...(tokenBudget !== undefined ? { tokenBudget } : {}),
    ...(maxUnits !== undefined ? { maxUnits } : {}),
    allowedLayers,
    allowedCarriers: config.allowed_carriers,
    seedMethodSkill,
    starterPack,
    enforceUsageForRevise: config.enforce_usage_for_revise ?? "off",
    // Frontier's default cadence is event-driven rather than periodic; a review can also run
    // immediately after a settled unit when the host reports adapt_due on the sync receipt.
    // The subscription is the one list the harness reads for that default (unit_settlement.ts),
    // so a signal added there reaches this arm without a second place to edit.
    defaultEvolution,
    advisoryTrials: config.advisory_trials !== false,
    trialWindow: config.trial_window ?? 2,
    controlBudgets: (() => {
      const maxWallMs = typeof config.max_wall_seconds === "number" && Number.isFinite(config.max_wall_seconds) && config.max_wall_seconds > 0
        ? Math.floor(config.max_wall_seconds * 1000) : undefined;
      const maxModelCalls = typeof config.max_model_calls === "number" && Number.isFinite(config.max_model_calls) && config.max_model_calls > 0
        ? Math.floor(config.max_model_calls) : undefined;
      const maxIdenticalToolRepeats = typeof config.max_identical_tool_repeats === "number" && Number.isFinite(config.max_identical_tool_repeats) && config.max_identical_tool_repeats > 0
        ? Math.floor(config.max_identical_tool_repeats) : 4;
      const maxConsecutiveProviderErrors = config.max_consecutive_provider_errors === 0
        ? undefined
        : typeof config.max_consecutive_provider_errors === "number"
          && Number.isFinite(config.max_consecutive_provider_errors)
          && config.max_consecutive_provider_errors > 0
          ? Math.floor(config.max_consecutive_provider_errors)
          : 5;
      return {
        ...(maxWallMs !== undefined ? { maxWallMs } : {}),
        ...(maxModelCalls !== undefined ? { maxModelCalls } : {}),
        ...(maxConsecutiveProviderErrors !== undefined ? { maxConsecutiveProviderErrors } : {}),
        maxIdenticalToolRepeats,
      };
    })(),
    scopeTransitionMode: "same_scope_local_only",
    allowRetireAnyKind: true,
    earlyStop: config.allow_agent_stop
      ? { enabled: true, toolName: "stop_search", minNoProgressStreak: config.no_progress_stop_rounds ?? 0 }
      : undefined,
    submission: {
      name: "submit_candidate",
      detailsKey: "frontier_pi_candidate",
      description: "Submit a workspace candidate file for the slow external evaluation. Verify locally with bash first; pass allow_retest=true only to re-check evaluation noise.",
      parameters: {
        type: "object", additionalProperties: false,
        properties: {
          path: { type: "string", description: "Candidate file path relative to the workspace (defaults to the target file)." },
          decision: { type: "string", description: "Short hypothesis carried with this candidate." },
          allow_retest: { type: "boolean", description: "Request a retest of already-evaluated artifact bytes." },
        },
      },
      getEvaluatedHashes: () => {
        const latest = readLatestConfig();
        return {
          evaluated: latest.evaluated_hashes ?? {},
          retested: latest.retested_hashes ?? [],
        };
      },
      prepareSubmission: async (args: Record<string, unknown>) => {
        const paths = adapter.candidatePaths();
        let requested = paths[0];
        if (typeof args?.path === "string" && args.path.trim()) {
          const raw = args.path.trim();
          // Default candidate slots keep their exact-path rule; any other path must be an
          // existing file inside the writable workspace (e.g. a sibling draft family), and
          // never inside the archive/task_files/harness_tools read-only areas or the
          // denied state/output roots.
          const resolved = withinWorkspace(config.workspace_root, raw);
          if (resolved && paths.includes(resolved)) {
            requested = resolved;
          } else {
            const inside = resolved ?? null;
            // The run root itself must stay denied, but the writable workspace may live
            // under the run root (the Pi launcher places it there); an op will use a
            // relative path inside the workspace, while absolute paths stay blocked there.
            const rootInside = resolve(String(config.root));
            const relativeWorkspace = inside !== null && withinDir(resolve(config.workspace_root), inside)
              && withinDir(rootInside, inside);
            const stateEntry = (dir: string) => {
              try {
                const realDir = realpathSync(resolve(dir));
                const realInside = realpathSync(resolve(String(inside)));
                return withinDir(realDir, realInside);
              } catch { return withinDir(resolve(dir), resolve(String(inside))); }
            };
            const blocked = inside === null
              || (withinDir(rootInside, inside) && !relativeWorkspace)
              || [config.archive, config.task_files, config.harness_tools, config.state_file, resolve(config.output_dir, "candidates")]
                .filter(Boolean).some(entry => stateEntry(String(entry)));
            if (blocked) return { ok: false, error: `candidate path must be one of: ${paths.join(", ")} or a file inside the workspace (${config.workspace_root})` };
            requested = inside;
          }
        }
        const allow = paths.includes(requested) ? paths : [requested];
        const read = readCandidateFile(requested, allow);
        if (!read.ok) return { ok: false, error: read.error };
        const sha256 = createHash("sha256").update(Buffer.from(read.code, "utf8")).digest("hex");
        const action: Record<string, unknown> = { path: requested, code: read.code, sha256,
          ...(typeof args?.decision === "string" ? { decision: args.decision } : {}) };
        const prepared: PiSubmissionPrepResult = {
          ok: true,
          action,
          artifactSha256: sha256,
          preflightArgs: { code: read.code, sha256, target_sha256: sha256 },
          allowRetest: args?.allow_retest === true ? true : undefined,
        };
        return prepared;
      },
    },
    queryMarker: "## Current task query",
    validateControls(controls) {
      const latest = readLatestConfig();
      validateFrontierPiControls(controls, null, latest.candidate_ids ?? config.candidate_ids ?? []);
      const consultEnabled = latest.enable_consult ?? config.enable_consult;
      if (consultEnabled === false && controls.allowConsult === true) {
        throw Error("invalid Frontier policy controls: allowConsult=true is unavailable when enable_consult=false");
      }
    },
    workspacePolicy: buildWorkspacePolicy(config),
    consultPolicy: {
      allowTransient: true,
      maxPerUnit: 4,
      enableReadonlyVerify: true,
      maxVerifyRounds: 10,
      enableIsolatedWorkdir: (config.enable_isolated_consult ?? true) && config.enable_consult !== false,
      maxIsolatedRounds: 10,
      isolatedTimeoutMs: 240_000,
    },
  });
  const registerWrapper = (name: string, file: string) => {
    pi.registerCommand?.(name, {
      description: `Cognitive host command bridge for ${name}.`,
      handler: async (rawArgs: unknown, ctx: unknown) => {
        if (name === "_cognitive_sync") syncFrontierEnv(readLatestConfig());
        const inner = commands.get(name);
        if (!inner) throw Error(`unknown cognitive command: ${name}`);
        await inner.handler(String(rawArgs ?? ""), ctx);
        const path = resolve(
          config.root,
          file === "adapt" || file === "adapt_end"
            ? "adapt-ack.json"
            : file === "adapt_begin"
              ? "adapt-begin.json"
              : `sync-${String(rawArgs ?? "").trim()}.json`,
        );
        return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : { ok: true };
      },
    });
  };
  registerWrapper("_cognitive_sync", "sync");
  registerWrapper("_cognitive_adapt", "adapt");
  registerWrapper("_cognitive_adapt_begin", "adapt_begin");
  registerWrapper("_cognitive_adapt_end", "adapt_end");
  return;
}

export default function frontierPiExtension(pi: ExtensionAPI) {
  const configPath = process.env.FRONTIER_PI_CONFIG;
  if (!configPath) throw Error("FRONTIER_PI_CONFIG is required");
  const config = JSON.parse(readFileSync(configPath, "utf8")) as FrontierPiConfig;
  installFrontierPi(pi, config);
}
