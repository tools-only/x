import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { installPiHost, type PiSubmissionPrepResult, type PiWorkspacePolicy } from "../../packages/cognitive-harness/src/kernel/host_pi.ts";
import type { DomainAdapter, PublishCandidate, UnitOutcome } from "../../packages/cognitive-harness/src/kernel/domain_adapter.ts";
import { isPrecheckEvidence, normalizeFailureSignature, validateFrontierCheckerCandidate } from "./frontier_adapter.ts";

const MAX_CANDIDATE_BYTES = 1024 * 1024;
const ALLOWED_CONTROL_KEYS = ["parentSelection", "precheckTools", "allowConsult", "phase", "verifyBeforeSubmit", "compactThresholdRatio", "diagnosticFocus"];
const DIAGNOSTIC_LENSES = ["repetition", "stagnation", "epistemicGaps", "capabilityFriction", "cognitiveProfile", "resourceAndEvolution"];
const PHASES = ["EXPLORE", "VERIFY", "EXPLOIT", "REFRAME"];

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
  evolution_arm: "full" | "fixed";
  export_tools_dir: string;
  advisory_trials: boolean;
  trial_window: number;
  enable_python_tool: boolean;
  enable_codemode: boolean;
  allow_agent_stop?: boolean;
  no_progress_stop_rounds?: number;
  reasoning_projection?: boolean;
  seed_method_skill?: boolean;
  allowed_evolution_layers?: Array<"L1" | "L2" | "L3" | "L4" | "L5">;
  allowed_carriers?: Array<"memory" | "skill" | "prompt" | "tool" | "subagent" | "orchestration">;
  enforce_usage_for_revise?: "always" | "after_exposure" | "off";
  evaluated_hashes?: Record<string, string>;
  retested_hashes?: string[];
};

/** Shared control validation for the Frontier family: permissive on the L5 universal
 *  controls, strict on the Frontier selection controls. Pi never exposes `effort`. */
export function validateFrontierPiControls(
  controls: Record<string, unknown>, componentAllow: readonly string[] | null, candidateIds: readonly string[],
): void {
  const invalid = Object.keys(controls).some(key => !ALLOWED_CONTROL_KEYS.includes(key))
    || controls.parentSelection !== undefined && (typeof controls.parentSelection !== "string"
      || !["best", "diverse", "root", ...candidateIds].includes(controls.parentSelection))
    || controls.allowConsult !== undefined && typeof controls.allowConsult !== "boolean"
    || controls.precheckTools !== undefined && (!Array.isArray(controls.precheckTools) || controls.precheckTools.some(name =>
      typeof name !== "string" || (componentAllow !== null && !componentAllow.includes(name))))
    || controls.phase !== undefined && !PHASES.includes(String(controls.phase))
    || controls.verifyBeforeSubmit !== undefined && typeof controls.verifyBeforeSubmit !== "boolean"
    || controls.compactThresholdRatio !== undefined && (typeof controls.compactThresholdRatio !== "number"
      || controls.compactThresholdRatio < 0.5 || controls.compactThresholdRatio > 0.95)
    || controls.diagnosticFocus !== undefined && (!Array.isArray(controls.diagnosticFocus) || controls.diagnosticFocus.some(lens =>
      typeof lens !== "string" || !DIAGNOSTIC_LENSES.includes(lens)));
  if (invalid) throw Error("invalid Frontier policy controls");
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
  private iterationOf(raw: any): number {
    const feedback = raw?.feedback ?? raw ?? {};
    const value = raw?.iteration ?? feedback.iteration ?? raw?.task?.iteration;
    const n = Number(value);
    if (Number.isFinite(n) && n > 0) return n;
    return this.currentUnit + 1;
  }
  constructor(protected config: FrontierPiConfig) {}
  candidatePaths(): string[] {
    const paths = [resolve(this.config.workspace_root, this.config.target_name)];
    if (this.config.output_dir) paths.push(resolve(this.config.output_dir, "candidates", this.config.target_name));
    return paths;
  }
  describe() {
    return { taskPrompt: this.config.task_prompt, nativeTools: [{ name: "submit_candidate" }], unitName: "candidate", budgets: {},
      defaultEvolution: { mode: "on_events" as const, onEvents: ["invalid", "improved", "no_progress"], maxRounds: 4, noProgressCooldown: 1 },
      wiredControlKeys: ["parentSelection", "phase", "verifyBeforeSubmit", "precheckTools", "allowConsult"] };
  }
  onInput(raw: any) {
    const unitId = this.iterationOf(raw);
    this.currentUnit = unitId;
    const task = raw?.task ?? {};
    return [{ unitId, requestId: raw?.requestId, actor: "system" as const, kind: "input" as const,
      payload: { goalSummary: String(task.prompt ?? task.goal ?? this.config.task_prompt), task, iteration: unitId } }];
  }
  onReceipt(raw: any) {
    const feedback = raw?.feedback ?? {};
    const unitId = this.iterationOf(raw);
    this.currentUnit = unitId;
    const precheck = isPrecheckEvidence(feedback.evaluation_source);
    return [{ unitId, requestId: raw?.requestId, actor: "system" as const, kind: "receipt" as const,
      provenance: precheck ? "agent_precheck" as const : "evaluator" as const,
      payload: { ...feedback, status: raw?.status, summary: String(feedback.validation_diagnostic ?? raw?.summary ?? ""),
        ...(raw?.summary !== undefined ? { feedback_summary: raw.summary } : {}), ...(raw?.metrics ? { metrics: raw.metrics } : {}) } }];
  }
  closeUnit(raw: any): UnitOutcome {
    const feedback = raw?.feedback ?? {};
    const source = feedback.evaluation_source;
    const unitId = this.iterationOf(raw);
    this.currentUnit = unitId;
    const evaluatorVerdict = !isPrecheckEvidence(source) && typeof feedback.valid === "boolean";
    return { unitId, valid: feedback.valid === true && raw?.status !== "rejected", done: Boolean(raw?.pass_result?.completed ?? raw?.done),
      failures: Number(raw?.pass_result?.failures ?? (feedback.valid === false || raw?.status === "rejected" ? 1 : 0)),
      noProgress: raw?.pass_result?.no_progress === true,
      provenance: isPrecheckEvidence(source) ? "agent_precheck" : evaluatorVerdict ? "evaluator" : "host",
      score: typeof feedback.relative_score === "number" ? feedback.relative_score : typeof feedback.score === "number" ? feedback.score : null,
      summary: String(feedback.validation_diagnostic ?? raw?.summary ?? raw?.pass_result?.facts?.join("; ") ?? ""),
      artifactHash: typeof feedback.sha256 === "string" ? feedback.sha256 : undefined,
      checks: Array.isArray(feedback.precheck_checks) ? feedback.precheck_checks : [],
      failureSignature: (feedback.valid === false || raw?.status === "rejected") && !isPrecheckEvidence(source) && source !== "infra_fault"
        ? normalizeFailureSignature(feedback.validation_diagnostic ?? raw?.diagnostic) : undefined,
      domainFacts: { proposalRequestId: feedback.process_request_id, artifactRef: typeof feedback.submission?.ref === "string" ? feedback.submission.ref : undefined } };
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
  validateCandidate(candidate: PublishCandidate) { return validateFrontierCheckerCandidate(candidate); }
  private readWorkspaceTarget(): string {
    const target = resolve(this.config.workspace_root, this.config.target_name);
    return existsSync(target) ? readFileSync(target, "utf8") : "";
  }
}

export function buildWorkspacePolicy(config: FrontierPiConfig): PiWorkspacePolicy {
  return {
    workspaceRoot: config.workspace_root,
    readonlyPaths: [config.task_files, config.archive, config.harness_tools].filter(Boolean),
    denyPaths: [config.root, resolve(config.output_dir, "candidates")].filter(Boolean),
    localVerificationTools: ["bash", "powershell", "python"],
    enableWorkTool: false,
    enablePythonTool: config.enable_python_tool !== false,
    maxToolCallsPerUnit: config.max_turns_per_iteration,
    exportToolsDir: config.export_tools_dir,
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
  installPiHost(wrappedPi, {
    root: config.root,
    adapter,
    reviewPrompt: readFileSync(new URL("./pi_adapt_prompt.md", import.meta.url), "utf8"),
    prime: [1, 2, 3, 4].map(() => full),
    projectionThreshold: 12000,
    projectionEnabled: config.reasoning_projection === true,
    settlementEnabled: true,
    evolutionEnabled: full,
    allowedLayers: config.allowed_evolution_layers,
    allowedCarriers: config.allowed_carriers,
    seedMethodSkill: config.seed_method_skill !== false,
    enforceUsageForRevise: config.enforce_usage_for_revise ?? "off",
    // Frontier's default cadence is event-driven (invalid / improved / no_progress)
    // rather than periodic; a review can also run immediately after a settled
    // unit when the host reports adapt_due on the sync receipt.
    defaultEvolution: { mode: "on_events" as const, onEvents: ["invalid", "improved", "no_progress"], maxRounds: 4, noProgressCooldown: 1 },
    advisoryTrials: config.advisory_trials !== false,
    trialWindow: config.trial_window ?? 2,
    allowRetireAnyKind: true,
    earlyStop: config.allow_agent_stop
      ? { enabled: true, toolName: "stop_search", minNoProgressStreak: config.no_progress_stop_rounds ?? 0 }
      : undefined,
    submission: {
      name: "submit_candidate",
      detailsKey: "frontier_pi_candidate",
      description: "Submit the complete candidate target file for the official external evaluation (slow). Preflight/invariant tools run automatically on the candidate code. Verify locally with bash/python first; pass allow_retest=true only to re-check evaluation noise.",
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
        const requested = typeof args?.path === "string" && args.path.trim() ? resolve(config.workspace_root, args.path) : paths[0];
        const read = readCandidateFile(requested, paths);
        if (!read.ok) return { ok: false, error: read.error };
        const sha256 = createHash("sha256").update(Buffer.from(read.code, "utf8")).digest("hex");
        const action: Record<string, unknown> = { path: requested, code: read.code, sha256,
          ...(typeof args?.decision === "string" ? { decision: args.decision } : {}) };
        const prepared: PiSubmissionPrepResult = { ok: true, action, artifactSha256: sha256, preflightArgs: { code: read.code },
          allowRetest: args?.allow_retest === true ? true : undefined };
        return prepared;
      },
    },
    queryMarker: "## Current task query",
    validateControls(controls) {
      validateFrontierPiControls(controls, null, config.candidate_ids ?? []);
      if (config.enable_consult === false && controls.allowConsult === true) throw Error("invalid Frontier policy controls");
    },
    workspacePolicy: buildWorkspacePolicy(config),
    consultPolicy: { allowTransient: true, maxPerUnit: 4, enableReadonlyVerify: true, maxVerifyRounds: 4 },
  });
  const registerWrapper = (name: string, file: string) => {
    pi.registerCommand?.(name, {
      description: `Cognitive host command bridge for ${name}.`,
      handler: async (rawArgs: unknown, ctx: unknown) => {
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
