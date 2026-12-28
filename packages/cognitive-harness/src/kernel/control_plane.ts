import { createHash } from "node:crypto";
import { DIAGNOSTIC_LENSES, type DiagnosticLens } from "./diagnostic_snapshot.ts";
import { VALID_FACT_KINDS, type FactKind } from "../fact_ledger.ts";
import type { EventLog } from "./event_log.ts";
import { resolveReasoningEffort, type ReasoningScope, type RuntimeReasoningOverride } from "./model_profiles.ts";

export type ControlPhase = "EXPLORE" | "VERIFY" | "EXPLOIT" | "REFRAME";

export interface ScientificControls {
  phase?: ControlPhase;
  verifyBeforeSubmit?: boolean;
  unitTurnBudget?: number;
  compactThresholdRatio?: number;
  diagnosticFocus?: DiagnosticLens[];
  factPriorityOrder?: FactKind[];
}

export interface ControlBudgets {
  maxModelCalls?: number;
  maxWallMs?: number;
  maxTotalTokens?: number;
  maxConsecutiveProviderErrors?: number;
  maxIdenticalToolRepeats?: number;
  maxConsecutiveDuplicates?: number;
  maxWorkflowOpsPerStep?: number;
}

export type ControlDecision = {
  action: "allow" | "block" | "pause" | "halt";
  reason?: string;
  reasoningEffort?: string;
  duplicateOf?: string;
  /** "duplicate:byte" is a hard guard on identical bytes; "duplicate:semantic" is a fact only. */
  duplicateKind?: "duplicate:byte" | "duplicate:semantic";
  checkpoint?: Record<string, unknown>;
};

const VALID_PHASES: readonly ControlPhase[] = ["EXPLORE", "VERIFY", "EXPLOIT", "REFRAME"];

function stableFingerprint(op: string, args: unknown): string {
  const serialized = JSON.stringify([op, args], (_key, value) => {
    if (value && typeof value === "object" && !Array.isArray(value)) {
      return Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)));
    }
    return value;
  });
  return createHash("sha256").update(serialized).digest("hex");
}

export class ControlPlane {
  private readonly budgets: ControlBudgets;
  private readonly startedAt: number;
  private readonly log?: EventLog;
  private controls: ScientificControls;
  private modelCalls = 0;
  private totalTokens = 0;
  private consecutiveProviderErrors = 0;
  private lastProviderErrorSig?: string;
  private localVerificationsThisUnit = 0;
  private readonly toolFingerprints = new Map<string, number>();
  private consecutiveDuplicates = 0;
  private lastDuplicateOf?: string;

  constructor(options: {
    budgets?: ControlBudgets;
    controls?: ScientificControls;
    startedAt?: number;
    log?: EventLog;
  } = {}) {
    this.budgets = { ...options.budgets };
    this.startedAt = options.startedAt ?? Date.now();
    this.log = options.log;
    this.controls = {};
    this.setControls(options.controls as Record<string, unknown> | undefined);
  }

  setControls(raw?: Record<string, unknown>): void {
    const next: ScientificControls = {};
    if (raw) {
      if (typeof raw.phase === "string" && VALID_PHASES.includes(raw.phase as ControlPhase)) {
        next.phase = raw.phase as ControlPhase;
      }
      if (typeof raw.verifyBeforeSubmit === "boolean") {
        next.verifyBeforeSubmit = raw.verifyBeforeSubmit;
      }
      if (typeof raw.unitTurnBudget === "number" && Number.isFinite(raw.unitTurnBudget) && raw.unitTurnBudget >= 1) {
        next.unitTurnBudget = raw.unitTurnBudget;
      }
      if (typeof raw.compactThresholdRatio === "number" && Number.isFinite(raw.compactThresholdRatio)) {
        next.compactThresholdRatio = Math.max(0.5, Math.min(0.95, raw.compactThresholdRatio));
      }
      if (Array.isArray(raw.diagnosticFocus)) {
        const valid = [...new Set(raw.diagnosticFocus.filter((lens): lens is DiagnosticLens =>
          typeof lens === "string" && (DIAGNOSTIC_LENSES as readonly string[]).includes(lens)))];
        if (valid.length > 0) next.diagnosticFocus = valid;
      }
      if (Array.isArray(raw.factPriorityOrder)) {
        const validOrder = [...new Set(raw.factPriorityOrder.filter((kind): kind is FactKind =>
          typeof kind === "string" && (VALID_FACT_KINDS as readonly string[]).includes(kind)))];
        if (validOrder.length > 0) next.factPriorityOrder = validOrder;
      }
    }
    this.controls = next;
  }

  getControls(): ScientificControls {
    return { ...this.controls };
  }

  /** Stable economy numbers the host renders into its self-view (no policy decisions). */
  scientificControlStatus(now: number = Date.now()): {
    modelCalls: number; totalTokens: number; elapsedMs: number;
    localVerificationsThisUnit: number; budgets: ControlBudgets;
  } {
    return {
      modelCalls: this.modelCalls,
      totalTokens: this.totalTokens,
      elapsedMs: Math.max(0, now - this.startedAt),
      localVerificationsThisUnit: this.localVerificationsThisUnit,
      budgets: { ...this.budgets },
    };
  }

  beforeModelCall(input: {
    model: string;
    scope: ReasoningScope;
    requestedEffort?: string;
    recovery?: boolean;
    runtimeOverride?: RuntimeReasoningOverride;
    now?: number;
  }): ControlDecision {
    const now = input.now ?? Date.now();
    if (this.budgets.maxModelCalls !== undefined && Number.isFinite(this.budgets.maxModelCalls)
        && this.modelCalls >= this.budgets.maxModelCalls) {
      return { action: "halt", reason: "model call budget exhausted" };
    }
    if (this.budgets.maxWallMs !== undefined && Number.isFinite(this.budgets.maxWallMs)
        && now - this.startedAt >= this.budgets.maxWallMs) {
      return { action: "halt", reason: "wall time budget exhausted" };
    }
    if (this.budgets.maxTotalTokens !== undefined && Number.isFinite(this.budgets.maxTotalTokens)
        && this.totalTokens >= this.budgets.maxTotalTokens) {
      return { action: "halt", reason: "token budget exhausted" };
    }
    if (this.budgets.maxConsecutiveProviderErrors !== undefined
        && this.consecutiveProviderErrors >= this.budgets.maxConsecutiveProviderErrors) {
      return {
        action: "pause",
        reason: "provider_error_circuit_breaker",
        checkpoint: {
          consecutiveProviderErrors: this.consecutiveProviderErrors,
          lastProviderErrorSig: this.lastProviderErrorSig,
        },
      };
    }
    const reasoningEffort = resolveReasoningEffort({
      model: input.model,
      scope: input.scope,
      requested: input.requestedEffort,
      recovery: input.recovery,
      runtimeOverride: input.runtimeOverride,
    });
    return { action: "allow", reasoningEffort };
  }

  recordModelOutcome(outcome: { ok: boolean; tokens?: number; errorSignature?: string }): void {
    this.modelCalls++;
    if (typeof outcome.tokens === "number" && Number.isFinite(outcome.tokens) && outcome.tokens > 0) {
      this.totalTokens += outcome.tokens;
    }
    if (outcome.ok) {
      this.consecutiveProviderErrors = 0;
      this.lastProviderErrorSig = undefined;
    } else {
      this.consecutiveProviderErrors++;
      if (outcome.errorSignature) this.lastProviderErrorSig = outcome.errorSignature;
    }
  }

  beforeToolCall(call: {
    name: string;
    op?: string;
    args?: unknown;
    isSubmission?: boolean;
    artifactSha256?: string;
    evaluatedArtifactHashes?: Record<string, string>;
    /** Semantic reuse identity: equivalenceKey ?? artifactHash. */
    executionIdentity?: string;
    /** Previously evaluated execution identities (independent of byte hash). */
    evaluatedExecutionIdentities?: Record<string, string>;
    /** True only when the caller supplied an explicit, bounded retest reason. */
    allowDuplicateRetest?: boolean;
  }): ControlDecision {
    if (call.isSubmission) {
      if (this.controls.verifyBeforeSubmit === true && this.localVerificationsThisUnit === 0) {
        return {
          action: "block",
          reason: "phase gate (verifyBeforeSubmit): run at least one local verification action before submitting",
        };
      }
      if (call.artifactSha256 && call.evaluatedArtifactHashes?.[call.artifactSha256] && call.allowDuplicateRetest !== true) {
        return {
          action: "block",
          reason: "duplicate_submission",
          duplicateOf: call.evaluatedArtifactHashes[call.artifactSha256],
          duplicateKind: "duplicate:byte",
        };
      }
      // A semantic duplicate (same execution identity, different bytes) is recorded as a fact,
      // not blocked: explicit retests, random seeds and noisy observations remain valid.
      const identity = call.executionIdentity ?? call.artifactSha256;
      if (identity && call.evaluatedExecutionIdentities?.[identity]) {
        return {
          action: "allow",
          duplicateOf: call.evaluatedExecutionIdentities[identity],
          duplicateKind: "duplicate:semantic",
        };
      }
      return { action: "allow" };
    }
    const maxRepeats = this.budgets.maxIdenticalToolRepeats;
    if (maxRepeats !== undefined && maxRepeats > 0) {
      const fp = stableFingerprint(call.op ?? call.name, call.args);
      if ((this.toolFingerprints.get(fp) ?? 0) >= maxRepeats) {
        return { action: "block", reason: "repeated_tool_call_circuit_breaker" };
      }
    }
    return { action: "allow" };
  }

  afterToolCall(
    call: { name: string; op?: string; args?: unknown; isLocalVerification?: boolean },
    receipt: {
      ok: boolean; error?: string; elapsedMs?: number;
      /** Inner verdict of the attempt; an inner failure is not a local verification even if `ok`. */
      outcome?: "ok" | "inner_failure" | "outer_failure";
      failure?: "none" | "compile" | "validation" | "timeout" | "runtime";
      diagnostic?: string;
    },
  ): void {
    const fp = stableFingerprint(call.op ?? call.name, call.args);
    this.toolFingerprints.set(fp, (this.toolFingerprints.get(fp) ?? 0) + 1);
    // A local verification needs an explicit clean run: neither an inner compile/validation failure
    // nor an outer kernel/transport failure may stand in for one just because `ok` is true.
    const clean = receipt.ok && (receipt.outcome ?? "ok") === "ok" && (receipt.failure ?? "none") === "none";
    if (call.isLocalVerification && clean) {
      this.localVerificationsThisUnit++;
    }
  }

  preCompact(input: {
    estimatedTokens: number;
    contextLimit: number;
    reserveTokens: number;
    desiredOutputTokens: number;
  }): { shouldCompact: boolean; triggerTokens: number; ratio: number } {
    const ratio = this.controls.compactThresholdRatio ?? 0.65;
    const capacity = Math.max(0, input.contextLimit - input.reserveTokens - input.desiredOutputTokens);
    const triggerTokens = Math.floor(capacity * ratio);
    return {
      shouldCompact: input.estimatedTokens > triggerTokens,
      triggerTokens,
      ratio,
    };
  }

  onUnitSettle(outcome: {
    unitId: number;
    valid: boolean;
    duplicateOf?: string;
    score?: number | null;
  }): ControlDecision {
    this.localVerificationsThisUnit = 0;
    this.toolFingerprints.clear();
    if (outcome.duplicateOf) {
      this.consecutiveDuplicates++;
      this.lastDuplicateOf = outcome.duplicateOf;
    } else {
      this.consecutiveDuplicates = 0;
      this.lastDuplicateOf = undefined;
    }
    if (this.budgets.maxConsecutiveDuplicates !== undefined
        && this.consecutiveDuplicates >= this.budgets.maxConsecutiveDuplicates) {
      return {
        action: "pause",
        reason: "duplicate_plateau_circuit_breaker",
        checkpoint: {
          unitId: outcome.unitId,
          consecutiveDuplicates: this.consecutiveDuplicates,
          duplicateOf: this.lastDuplicateOf,
          score: outcome.score,
        },
      };
    }
    return { action: "allow" };
  }

  getMaxWorkflowOpsPerStep(): number {
    return this.budgets.maxWorkflowOpsPerStep ?? 16;
  }

  getEventCount(): number {
    return this.log ? this.log.list().length : 0;
  }
}
