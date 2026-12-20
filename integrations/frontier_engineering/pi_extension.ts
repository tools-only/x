import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { installPiHost, type PiSubmissionPrepResult, type PiWorkspacePolicy } from "../../packages/cognitive-harness/src/kernel/host_pi.ts";
import type { DomainAdapter, PublishCandidate, UnitOutcome } from "../../packages/cognitive-harness/src/kernel/domain_adapter.ts";
import { DEFAULT_ON_EVENTS } from "../../packages/cognitive-harness/src/kernel/unit_settlement.ts";
import { isPrecheckEvidence, normalizeFailureSignature, validateFrontierCheckerCandidate } from "./frontier_adapter.ts";

const MAX_CANDIDATE_BYTES = 1024 * 1024;
const ALLOWED_CONTROL_KEYS = ["parentSelection", "precheckTools", "allowConsult", "phase", "verifyBeforeSubmit", "compactThresholdRatio", "diagnosticFocus", "unitTurnBudget"];
/** parentSelection modes that are not candidate ids. */
const PARENT_SELECTION_MODES = ["best", "diverse", "root", "keep_draft", "latest"];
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
  candidate_ids: string[];
  max_turns_per_iteration: number;
  max_wall_seconds?: number | null;
  max_model_calls?: number | null;
  evolution_arm: "full" | "fixed";
  export_tools_dir: string;
  advisory_trials: boolean;
  trial_window: number;
  enable_python_tool: boolean;
  enable_codemode: boolean;
  experiment_audit?: boolean;
  allow_agent_stop?: boolean;
  no_progress_stop_rounds?: number;
  reasoning_projection?: boolean;
  seed_method_skill?: boolean;
  allowed_evolution_layers?: Array<"L1" | "L2" | "L3" | "L4" | "L5">;
  allowed_carriers?: Array<"memory" | "skill" | "prompt" | "tool" | "subagent" | "orchestration">;
  enforce_usage_for_revise?: "always" | "after_exposure" | "off";
  evaluated_hashes?: Record<string, string>;
  retested_hashes?: string[];
  state_file?: string;
  runtime_env?: Record<string, string>;
};

const SAFE_RUNTIME_ENV_PREFIX = "FRONTIER_";
const BLOCKED_ENV_PATTERNS = /(_API_KEY|_API_TOKEN|_AUTH_TOKEN|_SECRET_KEY|_SECRET|PASSWORD|CREDENTIAL)$/i;

/** Synchronize dynamic FRONTIER_* task/evaluation environment variables into the
 *  live Pi Node process so every subsequent bash/python subprocess reads fresh
 *  task paths and official evaluation feedback directly via os.environ. */
export function syncFrontierEnv(config: FrontierPiConfig): void {
  const entries = config.runtime_env;
  if (!entries || typeof entries !== "object") return;
  for (const [key, value] of Object.entries(entries)) {
    if (!key.startsWith(SAFE_RUNTIME_ENV_PREFIX) || BLOCKED_ENV_PATTERNS.test(key)) continue;
    if (key === "FRONTIER_PI_CONFIG") continue;
    if (typeof value === "string") process.env[key] = value;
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
    return { taskPrompt: this.config.task_prompt, nativeTools: [{ name: "submit_candidate" }], unitName: "candidate", budgets: {},
      defaultEvolution: { mode: "on_events" as const, onEvents: [...DEFAULT_ON_EVENTS], minNoProgressStreak: 2, noProgressCooldown: 1, milestoneEveryN: 4, strategyEveryN: 4, maxRounds: 8 },
      wiredControlKeys: ["parentSelection", "phase", "verifyBeforeSubmit", "precheckTools", "allowConsult", "unitTurnBudget"] };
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
    return { unitId, valid: feedback.valid === true && status !== "rejected", done: Boolean(raw?.pass_result?.completed ?? raw?.done ?? feedback.episode_complete),
      failures: Number(raw?.pass_result?.failures ?? (rejected ? 1 : 0)),
      noProgress: raw?.pass_result?.no_progress === true,
      provenance: isPrecheckEvidence(source) ? "agent_precheck" : evaluatorVerdict ? "evaluator" : "host",
      score: typeof feedback.relative_score === "number" ? feedback.relative_score : typeof feedback.score === "number" ? feedback.score : null,
      summary: String(feedback.validation_diagnostic ?? raw?.summary ?? feedback.summary ?? raw?.pass_result?.facts?.join("; ") ?? ""),
      artifactHash: typeof feedback.sha256 === "string" ? feedback.sha256 : typeof raw?.sha256 === "string" ? raw.sha256 : undefined,
      checks: Array.isArray(feedback.precheck_checks) ? feedback.precheck_checks : [],
      failureSignature: rejected && !isPrecheckEvidence(source) && source !== "infra_fault"
        ? normalizeFailureSignature(feedback.validation_diagnostic ?? feedback.diagnostic ?? raw?.diagnostic) : undefined,
      domainFacts: {
        proposalRequestId: feedback.process_request_id,
        artifactRef: typeof feedback.submission?.ref === "string" ? feedback.submission.ref : undefined,
        ...(typeof feedback.parent_score === "number" && Number.isFinite(feedback.parent_score) ? { parentScore: feedback.parent_score } : {}),
      } };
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
  reviewBrief(track: "engineering_l1_l3" | "strategy_l4_l5"): Record<string, unknown> {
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
        remaining_wall_s: state.remaining_wall_s,
        eval_timeout_s: state.eval_timeout_s ?? latest.eval_timeout_s,
        candidate_timeout_s: state.candidate_timeout_s ?? latest.candidate_timeout_s,
      },
    };
    if (track !== "strategy_l4_l5") return brief;
    const rows: Array<Record<string, any>> = Array.isArray(state.trajectory_rows) ? state.trajectory_rows : [];
    const anchors: Array<Record<string, any>> = Array.isArray(state.pareto_anchors) ? state.pareto_anchors : [];
    const fmtAnchor = (anchor: Record<string, any>) => {
      const aSha = String(anchor.sha ?? "");
      const aIterTag = `it${anchor.iter}`;
      const children = rows.filter(row => {
        const p = String(row.parent ?? "").trim();
        return Boolean(p) && (p === aIterTag || (aSha.length >= 6 && p.startsWith(aSha.slice(0, 6))));
      });
      const validDeltas = children.flatMap(child => (
        child.valid === true && typeof child.score === "number" && typeof anchor.score === "number"
          ? [child.score - anchor.score] : []
      ));
      const maxDelta = validDeltas.length ? Math.max(...validDeltas) : null;
      const tail = children.length > 0
        ? `, n=${children.length}${maxDelta !== null ? `, maxΔ=${maxDelta >= 0 ? "+" : ""}${maxDelta.toFixed(2)}` : ""}`
        : "";
      return {
        ...anchor,
        label: `it${anchor.iter}(sha=${anchor.sha}, score=${anchor.score}, eval=${anchor.eval_s}s, ${anchor.code_kb}KB${tail})`,
      };
    };
    const anchorShas = anchors.map(anchor => String(anchor.sha ?? "")).filter(sha => sha.length >= 7);
    const recentPrefixes = candidateIds.slice(-8).map(id => id.slice(0, 8));
    const shaPrefixes = [...new Set([...anchorShas, ...recentPrefixes])].filter(prefix => /^[0-9a-f]{7,8}$/.test(prefix));
    const valid = rows.filter(row => row.valid === true && typeof row.score === "number");
    const earlyRows = valid.slice(0, 4);
    const earlyGain = earlyRows.length >= 2 ? Number((earlyRows.at(-1)!.score - earlyRows[0].score).toFixed(4)) : null;
    const lateRows = valid.slice(-4);
    const lateGain = lateRows.length >= 2 ? Number((lateRows.at(-1)!.score - lateRows[0].score).toFixed(4)) : null;
    const fmtNum = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : null);
    brief.trajectory_rows = rows;
    brief.trajectory_ledger = rows.map(row => {
      const validFlag = row.valid === true;
      const status = validFlag ? "valid" : (row.decision === "duplicate_submission" ? "dup" : "inv");
      const score = fmtNum(row.score);
      const delta = fmtNum(row.delta_best);
      const evalS = fmtNum(row.eval_s);
      const codeKb = typeof row.code_bytes === "number" ? (row.code_bytes / 1024).toFixed(1) : null;
      const diff = row.diff_added !== undefined || row.diff_removed !== undefined
        ? ` +${Number(row.diff_added ?? 0)}/-${Number(row.diff_removed ?? 0)}` : "";
      const hyp = row.hypothesis ? ` | hyp:${String(row.hypothesis).slice(0, 80)}` : "";
      return `it${row.iter} | ${row.parent ?? "-"} | ${row.sha8 ?? "-"} | ${status} | `
        + `${score === null ? "-" : score}${delta === null ? "" : ` (${delta >= 0 ? "+" : ""}${delta})`} | `
        + `${evalS === null ? "-" : `${evalS}s`} | ${codeKb === null ? "-" : `${codeKb}KB`}${diff}${hyp}`;
    });
    brief.search_topology = {
      pareto_anchors: anchors.map(fmtAnchor),
      branches_explored: state.branches_explored,
      recent_4_outcomes: rows.slice(-4).map(row => ({ iter: row.iter, valid: row.valid, score: row.score })),
      early_vs_late_gain: { early: earlyGain, late: lateGain },
      workspace_draft_differs_from_best: state.workspace_draft_differs_from_best,
    };
    brief.control_valid_domains = {
      parentSelection: ["best", "diverse", "root", "keep_draft", "latest", ...shaPrefixes],
      phase: ["EXPLORE", "VERIFY", "EXPLOIT", "REFRAME"],
      unitTurnBudget: [maxToolCalls, 2 * maxToolCalls],
      allowConsult: (latest.enable_consult ?? this.config.enable_consult) !== false,
    };
    return brief;
  }
  trialMode(component: { kind: string; name: string; body: string }): "exploit" | "explore" | undefined {
    if (component.kind !== "orchestration") return undefined;
    try {
      const parsed = JSON.parse(component.body) as Record<string, any>;
      const controls = (parsed?.policy?.controls ?? parsed?.controls ?? parsed) as Record<string, any> | undefined;
      if (!controls || typeof controls !== "object") return undefined;
      if (controls.phase === "EXPLORE" || controls.phase === "REFRAME") return "explore";
      if (typeof controls.parentSelection === "string" && controls.parentSelection.trim() && controls.parentSelection.trim() !== "best") {
        return "explore";
      }
    } catch { /* non-JSON orchestration */ }
    return undefined;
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
    denyPaths: [config.root, resolve(config.output_dir, "candidates")].filter(Boolean),
    // 只有直接执行命令的工具本身算本地验证。`codemode` 是批处理包装：它的成功只说明脚本跑完，
    // 不能说明做过验证。脚本内经 ctx.executeTool 呼叫的 bash/powershell 仍会各自产生
    // tool_execution_end（toolName 就是 bash/powershell），照常计入，无需在这里列包装工具。
    localVerificationTools: ["bash", "powershell"],
    enableWorkTool: false,
    enablePythonTool: config.enable_python_tool === true,
    codemodeActive: config.enable_codemode === true,
    maxToolCallsPerUnit: config.max_turns_per_iteration,
    exportToolsDir: config.export_tools_dir,
    runtimeEnvHint: "Live os.environ vars are available directly in Python: FRONTIER_TARGET_FILE, FRONTIER_TARGET_SHA, FRONTIER_TASK_FILES_DIR, FRONTIER_BEST_FILE, FRONTIER_STATE_FILE (read-only JSON snapshot with last_eval/history_tail/ledger_lines/staged_files/host_cpus), FRONTIER_LAST_EVAL_JSON, FRONTIER_HOST_CPUS, and FRONTIER_ENGINEERING_ROOT (when set on host).",
    onBeforeToolCall({ toolName, input }) {
      if (toolName !== "bash" || typeof input.command !== "string") return;
      // Catch whole-root or out-of-workspace filesystem searches before spawning Bash.
      const broadFind = /(?:^|[\s;&|(`])(?:\/usr\/bin\/|\/bin\/)?find\s+(?:-[HLP]\s+)*(?:\/|"\/"|'\/'|\.\.(?:\/[^\s;&|)]*)?|~(?:\/[^\s;&|)]*)?|\/(?:home|root|workspace|usr|var|opt|etc|tmp)(?:\/)?)(?=\s|[;&|)]|$)/;
      if (broadFind.test(input.command)) {
        const hasHostRoot = Boolean(process.env.FRONTIER_ENGINEERING_ROOT);
        const hint = hasHostRoot
          ? "Read os.environ['FRONTIER_ENGINEERING_ROOT'] or check ./task_files/ directly (os.environ['FRONTIER_TASK_FILES_DIR']) instead of scanning the filesystem."
          : "Search only inside ./task_files/ (find ./task_files -name '<filename>'). Files outside this workspace and ./task_files/ are not accessible; do not scan external directories.";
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
  const full = config.evolution_arm !== "fixed";
  const wrappedPi = { ...pi } as ExtensionAPI;
  const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<unknown> | unknown }>();
  const originalRegister = pi.registerCommand?.bind(pi);
  if (originalRegister) {
    wrappedPi.registerCommand = ((name: string, command: { handler: (args: string, ctx: unknown) => Promise<unknown> | unknown }) => {
      commands.set(name, command);
      return originalRegister(name, command);
    }) as typeof pi.registerCommand;
  }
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
    experimentAudit: full && config.experiment_audit !== false,
    experimentRunId: config.output_dir,
    reviewPrompts: {
      engineering_l1_l3: readFileSync(new URL("./pi_adapt_prompt_engineering.md", import.meta.url), "utf8"),
      strategy_l4_l5: readFileSync(new URL("./pi_adapt_prompt_strategy.md", import.meta.url), "utf8"),
    },
    prime: [1, 2, 3, 4].map(() => full),
    projectionThreshold: 12000,
    projectionEnabled: config.reasoning_projection === true,
    settlementEnabled: true,
    evolutionEnabled: full,
    allowedLayers: config.allowed_evolution_layers,
    allowedCarriers: config.allowed_carriers,
    seedMethodSkill: config.seed_method_skill !== false,
    enforceUsageForRevise: config.enforce_usage_for_revise ?? "off",
    // Frontier's default cadence is event-driven rather than periodic; a review can also run
    // immediately after a settled unit when the host reports adapt_due on the sync receipt.
    // The subscription is the one list the harness reads for that default (unit_settlement.ts),
    // so a signal added there reaches this arm without a second place to edit.
    defaultEvolution: { mode: "on_events" as const, onEvents: [...DEFAULT_ON_EVENTS], minNoProgressStreak: 2, noProgressCooldown: 1, milestoneEveryN: 4, strategyEveryN: 4, maxRounds: 8 },
    advisoryTrials: config.advisory_trials === true,
    successPredicate: () => config.advisory_trials !== true,
    trialWindow: config.trial_window ?? 2,
    controlBudgets: (() => {
      const maxWallMs = typeof config.max_wall_seconds === "number" && Number.isFinite(config.max_wall_seconds) && config.max_wall_seconds > 0
        ? Math.floor(config.max_wall_seconds * 1000) : undefined;
      const maxModelCalls = typeof config.max_model_calls === "number" && Number.isFinite(config.max_model_calls) && config.max_model_calls > 0
        ? Math.floor(config.max_model_calls) : undefined;
      return (maxWallMs !== undefined || maxModelCalls !== undefined)
        ? { ...(maxWallMs !== undefined ? { maxWallMs } : {}), ...(maxModelCalls !== undefined ? { maxModelCalls } : {}) }
        : undefined;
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
        const prepared: PiSubmissionPrepResult = { ok: true, action, artifactSha256: sha256, preflightArgs: { code: read.code, path: requested },
          allowRetest: args?.allow_retest === true ? true : undefined };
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
    consultPolicy: { allowTransient: true, maxPerUnit: 4, enableReadonlyVerify: true, maxVerifyRounds: 4 },
  });
  const registerWrapper = (name: string, file: string) => {
    pi.registerCommand?.(name, {
      description: `Cognitive host command bridge for ${name}.`,
      handler: async (rawArgs: unknown, ctx: unknown) => {
        if (name === "_cognitive_sync") syncFrontierEnv(readLatestConfig());
        const inner = commands.get(name);
        if (!inner) throw Error(`unknown cognitive command: ${name}`);
        await inner.handler(String(rawArgs ?? ""), ctx);
        const path = resolve(config.root, file === "adapt" ? "adapt-ack.json" : `sync-${String(rawArgs ?? "").trim()}.json`);
        return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : { ok: true };
      },
    });
  };
  registerWrapper("_cognitive_sync", "sync");
  registerWrapper("_cognitive_adapt", "adapt");
  return;
}

export default function frontierPiExtension(pi: ExtensionAPI) {
  const configPath = process.env.FRONTIER_PI_CONFIG;
  if (!configPath) throw Error("FRONTIER_PI_CONFIG is required");
  const config = JSON.parse(readFileSync(configPath, "utf8")) as FrontierPiConfig;
  installFrontierPi(pi, config);
}
