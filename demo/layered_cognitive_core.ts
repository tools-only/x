/** Domain-neutral event bookkeeping. Environment thresholds and rendering belong to an adapter. */
export type CognitiveBudgets = {
  correctiveMax: number;
  maxTimeoutsPerLevel: number;
  maxHostAutoConsultsPerLevel: number;
  deterministicGraphFriction?: boolean;
};

export type ToolBindingRole = 'state_tool' | 'completion_check' | 'preflight';
export type AutoBindMetadata = {
  validated: boolean;
  readOnly: boolean;
  requiredArgs: number;
  active: boolean;
  declaredRole?: string;
};

/** Binding is a mechanical consequence of an agent-authored, validated tool. */
export function inferAutoBindRole(meta: AutoBindMetadata, sampleOutput: unknown): ToolBindingRole | null {
  if (!meta.validated || !meta.readOnly || !meta.active ||
      !sampleOutput || typeof sampleOutput !== 'object' || Array.isArray(sampleOutput)) return null;
  const output = sampleOutput as Record<string, unknown>;
  if (meta.declaredRole === 'preflight' && meta.requiredArgs === 2 && typeof output.allow === 'boolean') {
    return 'preflight';
  }
  if (meta.requiredArgs !== 0) return null;
  if (typeof output.done === 'boolean') return 'completion_check';
  if ('done' in output || Object.keys(output).length === 0) return null;
  return 'state_tool';
}

export type EvolutionResult = { boundary: string; step: number; timedOut: boolean; mutations: number; finished: boolean; evidenceKey?: string };
export type PendingRecovery = { boundary: string; mode: 'fast_repair' };
export type EvolveBlockReason = 'quota' | 'same_step' | 'no_new_evidence' | 'no_progress_since_evolution';

export type StallTransition = 'recommend' | 'auto_consult' | null;

const CHURN_BOUNDARIES = new Set(['reset_churn', 'stall', 'stuck', 'method_drift', 'loop_brake']);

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
  private lastEvolutionEvidenceKey: string | null = null;
  private lastEvolutionMutated = false;
  private newStatesSinceLastEvolution = 0;
  lastEvolveBlockReason: EvolveBlockReason | null = null;

  constructor(readonly budgets: CognitiveBudgets) {}

  recordObservation(skeleton: string, hasActiveStateTool: boolean): boolean {
    if (hasActiveStateTool || this.observationSkeleton !== skeleton) {
      this.observationSkeleton = hasActiveStateTool ? null : skeleton;
      this.observationCount = 0;
      this.observationOffered = false;
    }
    if (hasActiveStateTool) return false;
    this.observationCount++;
    if (this.observationOffered || this.observationCount < 2) return false;
    this.observationOffered = true;
    return true;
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

  canEvolve(boundary: string, step: number, evidenceKey?: string): boolean {
    if (this.correctiveCommitted >= this.budgets.correctiveMax ||
        this.timeoutsThisLevel >= this.budgets.maxTimeoutsPerLevel) {
      this.lastEvolveBlockReason = 'quota';
      return false;
    }
    if (this.boundaryLastSuccessStep.get(boundary) === step) {
      this.lastEvolveBlockReason = 'same_step';
      return false;
    }
    if (evidenceKey !== undefined && this.lastEvolutionEvidenceKey !== null &&
        evidenceKey === this.lastEvolutionEvidenceKey) {
      this.lastEvolveBlockReason = 'no_new_evidence';
      return false;
    }
    if (this.lastEvolutionMutated && this.newStatesSinceLastEvolution === 0 &&
        CHURN_BOUNDARIES.has(boundary)) {
      this.lastEvolveBlockReason = 'no_progress_since_evolution';
      return false;
    }
    this.lastEvolveBlockReason = null;
    return true;
  }

  recordEvolutionResult(result: EvolutionResult): boolean {
    if (!result.timedOut && (result.finished || result.mutations > 0)) {
      this.correctiveCommitted++;
      this.boundaryLastSuccessStep.set(result.boundary, result.step);
      this.pendingRecovery = null;
      if (result.evidenceKey !== undefined) {
        this.lastEvolutionEvidenceKey = result.evidenceKey;
        this.lastEvolutionMutated = result.mutations > 0;
        this.newStatesSinceLastEvolution = 0;
      }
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
    if (hash && hash !== this.stallState) this.newStatesSinceLastEvolution++;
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
    this.lastEvolutionEvidenceKey = null;
    this.lastEvolutionMutated = false;
    this.lastEvolveBlockReason = null;
    this.newInteriorState('');
    this.newStatesSinceLastEvolution = 0;
  }
}
