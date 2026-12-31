import { readFileSync, writeFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { installPiHost, normalizeAblationArm, resolveAblationPreset } from "../../packages/cognitive-harness/src/kernel/host_pi.ts";
import type { DomainAdapter, UnitOutcome } from "../../packages/cognitive-harness/src/kernel/domain_adapter.ts";

export class CLBenchAdapter implements DomainAdapter {
  readonly domainId = "continual_learning_bench";
  private unitId = 1;
  describe() { return { taskPrompt: "", nativeTools: [{ name: "submit_response" }], unitName: "instance", budgets: {} }; }
  onInput(raw: any) {
    return [{ unitId: this.unitId, actor: "system" as const, kind: "input" as const, payload: { goalSummary: String(raw.task?.prompt ?? ""), ...raw } }];
  }
  onReceipt(raw: any) {
    const receipt = raw.receipt ?? raw;
    const status = String(receipt.status ?? "unknown");
    // Only these three statuses carry a verdict. `proposed` and `unknown` keep their source status
    // and settle nothing, so a missing verdict is never read as success or failure (audit #05).
    const graded = ["executed", "rejected", "environment_error"].includes(status);
    return [{ unitId: this.unitId, actor: "system" as const, kind: "receipt" as const,
      provenance: graded ? "evaluator" as const : "host" as const,
      payload: { ...receipt, status, ...(graded ? { valid: status === "executed" } : {}),
        summary: String(receipt.feedback ?? status) } }];
  }
  closeUnit(raw: any): UnitOutcome {
    const receipt = raw.receipt ?? raw;
    const status = String(receipt.status ?? "unknown");
    const graded = ["executed", "rejected", "environment_error"].includes(status);
    const outcome: UnitOutcome = { unitId: this.unitId++, valid: status === "executed", done: Boolean(receipt.run_complete),
      failures: Number(["rejected", "environment_error"].includes(status)), provenance: graded ? "evaluator" : "host",
      score: typeof receipt.score === "number" ? receipt.score : undefined, summary: String(receipt.feedback ?? status) };
    // An ungraded unit settles its boundary without claiming success or failure.
    if (!graded) delete (outcome as { valid?: boolean }).valid;
    return outcome;
  }
}

export default function clBenchCognitiveExtension(pi: ExtensionAPI) {
  const root = process.env.CLBENCH_RUN_ROOT;
  if (!root) throw Error("CLBENCH_RUN_ROOT is required");
  if (process.env.CLBENCH_CODEMODE === "1") pi.on("session_start", async () => {
    const activeTools = pi.getActiveTools();
    writeFileSync(`${root}/runtime-preflight.json`, JSON.stringify({ activeTools, codemodeActive: activeTools.includes("codemode") }));
    if (!activeTools.includes("codemode")) throw Error("Requested codemode is not active");
  });
  const rawArm = process.env.CLBENCH_ABLATION_ARM?.trim();
  const hasExplicitArm = Boolean(rawArm);
  const preset = hasExplicitArm
    ? resolveAblationPreset(normalizeAblationArm(rawArm), {
        periodicEveryN: process.env.CLBENCH_PERIODIC_EVERY_N ? Number(process.env.CLBENCH_PERIODIC_EVERY_N) : 8,
        maxAdaptReviews: process.env.CLBENCH_MAX_ADAPT_REVIEWS ? Number(process.env.CLBENCH_MAX_ADAPT_REVIEWS) : 0,
        continuityMaxChars: process.env.CLBENCH_CONTINUITY_MAX_CHARS ? Number(process.env.CLBENCH_CONTINUITY_MAX_CHARS) : 4608,
        tokenLambda: process.env.CLBENCH_TOKEN_LAMBDA ? Number(process.env.CLBENCH_TOKEN_LAMBDA) : 0,
        ...(process.env.CLBENCH_POLICY_ETA !== undefined && process.env.CLBENCH_POLICY_ETA !== "" ? { policyEta: Number(process.env.CLBENCH_POLICY_ETA) } : {}),
        enforceEscalationGuard: process.env.CLBENCH_ENFORCE_ESCALATION_GUARD === "1",
      })
    : undefined;
  const policyEta = process.env.CLBENCH_POLICY_ETA !== undefined && process.env.CLBENCH_POLICY_ETA !== ""
    ? Number(process.env.CLBENCH_POLICY_ETA)
    : preset?.policyEta;
  const consistencyMode = (process.env.CLBENCH_CONSISTENCY_MODE?.trim() === "legacy_unverified"
    ? "legacy_unverified"
    : preset?.consistencyMode) ?? "full";
  const evolutionPolicyMode = (process.env.CLBENCH_EVOLUTION_POLICY_MODE?.trim() === "none"
    ? "none"
    : process.env.CLBENCH_EVOLUTION_POLICY_MODE?.trim() === "mwle"
      ? "mwle"
      : preset?.evolutionPolicyMode) ?? "none";
  const starterPack = process.env.CLBENCH_STARTER_PACK !== undefined
    ? process.env.CLBENCH_STARTER_PACK === "1"
    : (preset?.starterPack ?? false);
  const enableCodeAct = process.env.CLBENCH_CODEACT !== undefined
    ? process.env.CLBENCH_CODEACT === "1"
    : (preset?.enableCodeAct ?? false);
  const tokenLambda = process.env.CLBENCH_TOKEN_LAMBDA !== undefined && process.env.CLBENCH_TOKEN_LAMBDA !== ""
    ? Number(process.env.CLBENCH_TOKEN_LAMBDA)
    : preset?.tokenLambda ?? 0;
  const tokenBudget = process.env.CLBENCH_TOKEN_BUDGET ? Number(process.env.CLBENCH_TOKEN_BUDGET) : undefined;
  const enforceEscalationGuard = process.env.CLBENCH_ENFORCE_ESCALATION_GUARD === "1" || preset?.enforceEscalationGuard === true;
  const failFastOnError = process.env.CLBENCH_FAIL_FAST_ON_ERROR !== undefined
    ? process.env.CLBENCH_FAIL_FAST_ON_ERROR === "1"
    : preset?.failFastOnError ?? false;
  const lockThinking = process.env.CLBENCH_LOCK_THINKING === "1";
  const evolutionEnabled = preset ? preset.evolutionEnabled : process.env.CLBENCH_EVOLUTION === "1";
  const onEventsDefault = {
    mode: "on_events" as const,
    onEvents: ["invalid", "tool_error", "contradiction"],
    noProgressCooldown: Number(process.env.CLBENCH_EVENT_COOLDOWN ?? 8),
    warmupUnits: Number(process.env.CLBENCH_WARMUP_UNITS ?? 3),
    milestoneEveryN: Number(process.env.CLBENCH_MILESTONE_EVERY_N ?? 10),
    milestoneRequiresScoredFeedback: process.env.CLBENCH_MILESTONE_REQUIRES_SCORED_FEEDBACK !== "0"
      && process.env.CLBENCH_MILESTONE_REQUIRES_SCORED_FEEDBACK?.toLowerCase() !== "false",
    strategyEveryN: Number(process.env.CLBENCH_STRATEGY_EVERY_N ?? 30),
    maxRounds: Number(process.env.CLBENCH_ADAPT_MAX_ROUNDS ?? 4),
  };
  const defaultEvolution = preset
    ? preset.lockPeriodic
      ? {
          mode: "periodic" as const,
          everyNUnits: preset.periodicEveryN ?? 8,
          maxRounds: Number(process.env.CLBENCH_ADAPT_MAX_ROUNDS ?? 4),
          strategyEveryN: Number(process.env.CLBENCH_STRATEGY_EVERY_N ?? 30),
          lockPeriodic: true,
          ...(preset.maxAdaptReviews !== undefined ? { maxReviews: preset.maxAdaptReviews } : {}),
        }
      : preset.disableHeuristicSchedule
        ? (process.env.CLBENCH_PERIODIC_EVERY_N
            ? {
                mode: "periodic" as const,
                everyNUnits: Number(process.env.CLBENCH_PERIODIC_EVERY_N),
                maxRounds: Number(process.env.CLBENCH_ADAPT_MAX_ROUNDS ?? 4),
                ...(preset.maxAdaptReviews ? { maxReviews: preset.maxAdaptReviews } : {}),
              }
            : {
                mode: "on_events" as const,
                onEvents: [] as string[],
                maxRounds: Number(process.env.CLBENCH_ADAPT_MAX_ROUNDS ?? 4),
                ...(preset.maxAdaptReviews ? { maxReviews: preset.maxAdaptReviews } : {}),
              })
        : preset.maxAdaptReviews
          ? {
              mode: "periodic" as const,
              everyNUnits: 1,
              maxRounds: Number(process.env.CLBENCH_ADAPT_MAX_ROUNDS ?? 4),
              strategyEveryN: Number(process.env.CLBENCH_STRATEGY_EVERY_N ?? 30),
              maxReviews: preset.maxAdaptReviews,
            }
          : onEventsDefault
    : process.env.CLBENCH_EVOLUTION_MODE === "on_events"
      ? onEventsDefault
      : process.env.CLBENCH_PERIODIC_EVERY_N
        ? {
            mode: "periodic" as const,
            everyNUnits: Number(process.env.CLBENCH_PERIODIC_EVERY_N),
            maxRounds: Number(process.env.CLBENCH_ADAPT_MAX_ROUNDS ?? 4),
          }
        : {
            mode: "on_events" as const,
            onEvents: [] as string[],
            maxRounds: Number(process.env.CLBENCH_ADAPT_MAX_ROUNDS ?? 4),
          };
  return installPiHost(pi, { root, adapter: new CLBenchAdapter(), reviewPrompt: readFileSync(new URL("./adapt_prompt.md", import.meta.url), "utf8"),
    prime: [1, 2, 3, 4].map(number => process.env[`CLBENCH_PRIME_P${number}`] === "1"),
    projectionThreshold: Number(process.env.CLBENCH_REASONING_PROJECTION_THRESHOLD ?? 12000),
    projectionEnabled: process.env.CLBENCH_REASONING_PROJECTION === "1", settlementEnabled: process.env.CLBENCH_ACTION_CYCLE_SETTLEMENT === "1",
    evolutionEnabled,
    ...(defaultEvolution ? { defaultEvolution } : {}),
    ...(preset ? {
      allowComponentPublication: preset.allowComponentPublication,
      allowedLayers: preset.allowedLayers,
      autoBind: preset.autoBind,
      seedMethodSkill: preset.seedMethodSkill,
      continuityMode: preset.continuityMode,
      ...(preset.continuityMaxChars !== undefined ? { continuityMaxChars: preset.continuityMaxChars } : {}),
    } : {}),
    starterPack,
    enableCodeAct,
    consistencyMode,
    evolutionPolicyMode,
    ...(policyEta !== undefined && Number.isFinite(policyEta) && policyEta >= 0 ? { policyEta } : {}),
    enforceEscalationGuard,
    failFastOnError,
    tokenLambda,
    ...(tokenBudget !== undefined && Number.isFinite(tokenBudget) && tokenBudget > 0 ? { tokenBudget } : {}),
    submission: { name: "submit_response", detailsKey: "clbench_action" }, queryMarker: "## Current task query",
    // adapt_prompt.md is written against the legacy dossier JSON, so this integration pins the rollback
    // value explicitly now that the host default is compact_dual_track.
    dossierMode: "legacy",
    allowRetireAnyKind: true,
    validateControls(controls) {
      if (lockThinking && controls.effort !== undefined) {
        throw Error("invalid CL-Bench policy controls: effort is locked for this run");
      }
      if (Object.keys(controls).some(key => !["mode", "phase", "verifyBeforeSubmit", "effort", "compactThresholdRatio"].includes(key))
        || controls.mode !== undefined && !["EXPLORE", "EXPLOIT", "REFRAME"].includes(String(controls.mode))
        || controls.phase !== undefined && !["EXPLORE", "VERIFY", "EXPLOIT", "REFRAME"].includes(String(controls.phase))
        || controls.verifyBeforeSubmit !== undefined && typeof controls.verifyBeforeSubmit !== "boolean"
        || controls.effort !== undefined && !["low", "high"].includes(String(controls.effort))
        || controls.compactThresholdRatio !== undefined && (typeof controls.compactThresholdRatio !== "number" || controls.compactThresholdRatio < 0.5 || controls.compactThresholdRatio > 0.95))
        throw Error("invalid CL-Bench policy controls");
    } });
}
