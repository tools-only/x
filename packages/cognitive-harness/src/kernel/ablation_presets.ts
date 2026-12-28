import type { CapabilityLayer } from "../capability_model.ts";

export const CANONICAL_ABLATION_ARMS = [
  "full",
  "pure_reason",
  "static_matched",
  "l1_l3",
  "no_auto_binding",
  "periodic_adaptation",
  "rolling_summary",
  "unified_no_policy",
  "pure_meta",
  "mwle_frozen",
  "no_consistency",
] as const;

export type AblationArm = (typeof CANONICAL_ABLATION_ARMS)[number];

const ABLATION_ALIASES: Record<string, AblationArm> = {
  full: "full",
  pure_reason: "pure_reason",
  no_codeact: "pure_reason",
  static_matched: "static_matched",
  no_evolution: "static_matched",
  l1_l3: "l1_l3",
  l1_l3_only: "l1_l3",
  no_auto_binding: "no_auto_binding",
  manual_only: "no_auto_binding",
  periodic_adaptation: "periodic_adaptation",
  periodic: "periodic_adaptation",
  rolling_summary: "rolling_summary",
  no_continuity: "rolling_summary",
  unified_no_policy: "unified_no_policy",
  no_policy: "unified_no_policy",
  pure_meta: "pure_meta",
  arm_b: "pure_meta",
  mwle_frozen: "mwle_frozen",
  mwle_eta0: "mwle_frozen",
  policy_frozen: "mwle_frozen",
  no_consistency: "no_consistency",
  legacy_unverified: "no_consistency",
};

export type AblationPresetOptions = {
  periodicEveryN?: number;
  maxAdaptReviews?: number;
  continuityMaxChars?: number;
  tokenLambda?: number;
  policyEta?: number;
  enforceEscalationGuard?: boolean;
};

export type AblationPreset = {
  arm: AblationArm;
  evolutionEnabled: boolean;
  allowComponentPublication: boolean;
  allowedLayers: readonly CapabilityLayer[];
  autoBind: boolean;
  seedMethodSkill: boolean;
  starterPack?: boolean;
  disableHeuristicSchedule?: boolean;
  continuityMode: "structured" | "rolling_summary";
  continuityMaxChars?: number;
  lockPeriodic: boolean;
  periodicEveryN?: number;
  maxAdaptReviews?: number;
  evolutionPolicyMode?: "mwle" | "none";
  policyEta?: number;
  consistencyMode?: "full" | "legacy_unverified";
  tokenLambda?: number;
  enforceEscalationGuard?: boolean;
  failFastOnError?: boolean;
  enableCodeAct?: boolean;
  enablePython?: boolean;
};

export function normalizeAblationArm(raw?: string | null): AblationArm {
  const cleaned = String(raw ?? "").trim().toLowerCase();
  if (!cleaned) return "pure_meta";
  const resolved = ABLATION_ALIASES[cleaned];
  if (!resolved) {
    throw new Error(
      `unknown ablation arm: ${JSON.stringify(raw)} (expected one of ${CANONICAL_ABLATION_ARMS.join(", ")})`,
    );
  }
  return resolved;
}

export function resolveAblationPreset(arm: AblationArm, opts: AblationPresetOptions = {}): AblationPreset {
  const fullLayers: readonly CapabilityLayer[] = ["L1", "L2", "L3", "L4", "L5"];
  const lowerLayers: readonly CapabilityLayer[] = ["L1", "L2", "L3"];
  const tokenLambda = typeof opts.tokenLambda === "number" && Number.isFinite(opts.tokenLambda) && opts.tokenLambda >= 0
    ? opts.tokenLambda : 0;
  switch (arm) {
    case "full":
      return {
        arm,
        evolutionEnabled: true,
        allowComponentPublication: true,
        allowedLayers: fullLayers,
        autoBind: true,
        seedMethodSkill: true,
        starterPack: true,
        continuityMode: "structured",
        lockPeriodic: false,
        evolutionPolicyMode: "mwle",
        ...(opts.policyEta !== undefined ? { policyEta: opts.policyEta } : {}),
        consistencyMode: "full",
        tokenLambda,
        enforceEscalationGuard: opts.enforceEscalationGuard === true,
        failFastOnError: true,
      };
    case "mwle_frozen":
      return {
        arm,
        evolutionEnabled: true,
        allowComponentPublication: true,
        allowedLayers: fullLayers,
        autoBind: true,
        seedMethodSkill: true,
        starterPack: true,
        continuityMode: "structured",
        lockPeriodic: false,
        evolutionPolicyMode: "mwle",
        policyEta: 0,
        consistencyMode: "full",
        tokenLambda: 0,
        enforceEscalationGuard: false,
        failFastOnError: true,
      };
    case "pure_reason":
      return {
        arm,
        evolutionEnabled: false,
        allowComponentPublication: false,
        allowedLayers: [],
        autoBind: false,
        seedMethodSkill: false,
        starterPack: false,
        continuityMode: "structured",
        lockPeriodic: false,
        evolutionPolicyMode: "none",
        consistencyMode: "full",
        tokenLambda: 0,
        enableCodeAct: false,
        enablePython: false,
      };
    case "unified_no_policy":
      return {
        arm,
        evolutionEnabled: true,
        allowComponentPublication: true,
        allowedLayers: fullLayers,
        autoBind: true,
        seedMethodSkill: true,
        starterPack: true,
        continuityMode: "structured",
        lockPeriodic: false,
        evolutionPolicyMode: "none",
        consistencyMode: "full",
        tokenLambda: 0,
        enforceEscalationGuard: false,
        failFastOnError: false,
      };
    case "pure_meta":
      return {
        arm,
        evolutionEnabled: true,
        allowComponentPublication: true,
        allowedLayers: fullLayers,
        autoBind: true,
        seedMethodSkill: false,
        starterPack: false,
        disableHeuristicSchedule: true,
        continuityMode: "structured",
        lockPeriodic: false,
        evolutionPolicyMode: "none",
        consistencyMode: "full",
        tokenLambda: 0,
        enforceEscalationGuard: false,
        failFastOnError: false,
      };
    case "no_consistency":
      return {
        arm,
        evolutionEnabled: true,
        allowComponentPublication: true,
        allowedLayers: fullLayers,
        autoBind: true,
        seedMethodSkill: true,
        starterPack: true,
        continuityMode: "structured",
        lockPeriodic: false,
        evolutionPolicyMode: "mwle",
        consistencyMode: "legacy_unverified",
        tokenLambda,
        enforceEscalationGuard: opts.enforceEscalationGuard === true,
        failFastOnError: true,
      };
    case "static_matched":
      return {
        arm,
        evolutionEnabled: false,
        allowComponentPublication: false,
        allowedLayers: [],
        autoBind: false,
        seedMethodSkill: false,
        starterPack: false,
        continuityMode: "structured",
        lockPeriodic: false,
      };
    case "l1_l3":
      return {
        arm,
        evolutionEnabled: true,
        allowComponentPublication: true,
        allowedLayers: lowerLayers,
        autoBind: true,
        seedMethodSkill: false,
        starterPack: true,
        continuityMode: "structured",
        lockPeriodic: false,
      };
    case "no_auto_binding":
      return {
        arm,
        evolutionEnabled: true,
        allowComponentPublication: true,
        allowedLayers: fullLayers,
        autoBind: false,
        seedMethodSkill: true,
        starterPack: true,
        continuityMode: "structured",
        lockPeriodic: false,
      };
    case "periodic_adaptation":
      return {
        arm,
        evolutionEnabled: true,
        allowComponentPublication: true,
        allowedLayers: fullLayers,
        autoBind: true,
        seedMethodSkill: true,
        starterPack: true,
        continuityMode: "structured",
        lockPeriodic: true,
        periodicEveryN: Math.max(1, Math.floor(opts.periodicEveryN ?? 4)),
        maxAdaptReviews: Math.max(0, Math.floor(opts.maxAdaptReviews ?? 0)),
      };
    case "rolling_summary":
      return {
        arm,
        evolutionEnabled: true,
        allowComponentPublication: true,
        allowedLayers: fullLayers,
        autoBind: true,
        seedMethodSkill: true,
        starterPack: true,
        continuityMode: "rolling_summary",
        continuityMaxChars: Math.max(64, Math.floor(opts.continuityMaxChars ?? 8192)),
        lockPeriodic: false,
      };
  }
}
