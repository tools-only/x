/** Domain-neutral event bookkeeping. Environment thresholds and rendering belong to an adapter. */
export type CognitiveBudgets = {
  correctiveMax: number;
  maxTimeoutsPerLevel: number;
  maxHostAutoConsultsPerLevel: number;
};

export type ToolBindingRole = 'state_tool' | 'completion_check';
export type AutoBindMetadata = {
  validated: boolean;
  readOnly: boolean;
  requiredArgs: number;
  active: boolean;
};

/** Binding is a mechanical consequence of an agent-authored, validated tool. */
export function inferAutoBindRole(meta: AutoBindMetadata, sampleOutput: unknown): ToolBindingRole | null {
  if (!meta.validated || !meta.readOnly || !meta.active || meta.requiredArgs !== 0 ||
      !sampleOutput || typeof sampleOutput !== 'object' || Array.isArray(sampleOutput)) return null;
  const output = sampleOutput as Record<string, unknown>;
  if (typeof output.done === 'boolean') return 'completion_check';
  if ('done' in output || Object.keys(output).length === 0) return null;
  return 'state_tool';
}

export type EvolutionResult = { boundary: string; step: number; timedOut: boolean; mutations: number; finished: boolean };
export type PendingRecovery = { boundary: string; mode: 'fast_repair' };

export type StallTransition = 'recommend' | 'auto_consult' | null;

export class CognitiveCore {
  correctiveCommitted = 0;
  timeoutsThisLevel = 0;
  hostAutoConsults = 0;
  proseRewriteBlocked = false;
  private boundaryLastSuccessStep = new Map<string, number>();
  private pendingRecovery: PendingRecovery | null = null;
  private observationSkeleton: string | null = null;
  private observationCount = 0;
  private observationOffered = false;
  private stallState: string | null = null;
  private consecutiveStalls = 0;
  private stallEscalated = false;
  private strategyViolations = 0;

  constructor(readonly budgets: CognitiveBudgets) {}

  /** Counts consecutive equivalent observations; offers offload once per skeleton while no state tool is active. */
  recordObservation(skeleton: string, hasActiveStateTool: boolean): { offload: boolean; repeats: number } {
    if (this.observationSkeleton !== skeleton) {
      this.observationSkeleton = skeleton;
      this.observationCount = 0;
      this.observationOffered = false;
    }
    this.observationCount++;
    const repeats = this.observationCount;
    if (hasActiveStateTool || this.observationOffered || this.observationCount < 2) return { offload: false, repeats };
    this.observationOffered = true;
    return { offload: true, repeats };
  }

  recordStrategyAction(event: { newState: boolean; violation: boolean; proseRewrite: boolean }): void {
    if (event.newState) {
      this.strategyViolations = 0;
      this.proseRewriteBlocked = false;
      return;
    }
    if (event.violation) this.strategyViolations++;
    this.proseRewriteBlocked = true;
  }

  canEvolve(boundary: string, step: number): boolean {
    return this.correctiveCommitted < this.budgets.correctiveMax &&
      this.timeoutsThisLevel < this.budgets.maxTimeoutsPerLevel &&
      this.boundaryLastSuccessStep.get(boundary) !== step;
  }

  recordEvolutionResult(result: EvolutionResult): boolean {
    if (!result.timedOut && (result.finished || result.mutations > 0)) {
      this.correctiveCommitted++;
      this.boundaryLastSuccessStep.set(result.boundary, result.step);
      this.pendingRecovery = null;
      return true;
    }
    if (result.timedOut) {
      this.timeoutsThisLevel++;
      this.pendingRecovery = { boundary: result.boundary, mode: 'fast_repair' };
    }
    return false;
  }

  /** Consumed at the next actual action boundary, not by a poll or status render. */
  takePendingRecovery(): PendingRecovery | null {
    const pending = this.pendingRecovery;
    this.pendingRecovery = null;
    return pending;
  }

  newInteriorState(hash: string): void {
    this.stallState = hash;
    this.consecutiveStalls = 0;
    this.stallEscalated = false;
  }

  /** First repeated stall recommends an agent consult; a second may use the host quota. */
  recordStall(hash: string, agentConsulted: boolean): StallTransition {
    if (hash !== this.stallState) this.newInteriorState(hash);
    if (agentConsulted) {
      this.stallEscalated = true;
      return null;
    }
    if (this.stallEscalated) return null;
    this.consecutiveStalls++;
    if (this.consecutiveStalls === 1) return 'recommend';
    this.stallEscalated = true;
    if (this.hostAutoConsults >= this.budgets.maxHostAutoConsultsPerLevel) return null;
    this.hostAutoConsults++;
    return 'auto_consult';
  }

  resetLevel(): void {
    this.correctiveCommitted = 0;
    this.timeoutsThisLevel = 0;
    this.hostAutoConsults = 0;
    this.boundaryLastSuccessStep.clear();
    this.pendingRecovery = null;
    this.observationSkeleton = null;
    this.observationCount = 0;
    this.observationOffered = false;
    this.newInteriorState('');
  }
}
