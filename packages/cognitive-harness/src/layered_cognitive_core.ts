/** Domain-neutral event bookkeeping. Environment thresholds and rendering belong to an adapter. */
import { advanceLoopGraph, compileLoopGraph, effectiveLoopSpec, evaluateLoopChecks, type CompiledLoopGraph, type LoopSpec, type PassResult } from "./layered_loop.ts";
import { SettledReasoningProjection } from "./arc_layered_reasoning.ts";

export type CognitiveBudgets = {
  correctiveMax: number;
  maxTimeoutsPerLevel: number;
  maxHostAutoConsultsPerLevel: number;
  deterministicGraphFriction?: boolean;
  /** Opt-in progress credit and bounded trial extension; selected by the adapter. */
  progressEvolution?: boolean;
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
export type EvolveBlockReason = 'quota' | 'same_step' | 'no_new_evidence' | 'no_progress_since_evolution' | 'trial_window_active';

export type StallTransition = 'recommend' | 'auto_consult' | null;

export type ActiveTrial = {
  kind: string;
  name: string;
  version: number;
  parentVersion: number | null;
  level: number;
  startStep: number;
  horizonActions: number;
  extended: boolean;
  actionsElapsed: number;
  levelUps: number;
  newStates: number;
  voluntaryResets: number;
  sameRepeats: number;
  deaths: number;
  guardBlocks: number;
  guardOverrides: number;
  baselineNewStateRate: number;
  baselineChurnRate: number;
};

export type TrialStepDelta = {
  actions: number;
  levelUps: number;
  newStates: number;
  voluntaryResets: number;
  sameRepeats: number;
  deaths: number;
  guardBlocks: number;
  guardOverrides: number;
};

export type TrialVerdict = {
  trial: ActiveTrial;
  verdict: 'promoted' | 'rolled_back' | 'inconclusive';
  reason: string;
  scoreDelta: number;
};

const CHURN_BOUNDARIES = new Set(['reset_churn', 'stall', 'stuck', 'method_drift', 'loop_brake']);
const STRUCTURAL_TRIAL_OVERRIDES = new Set(['level_complete', 'guard_or_tool_error', 'semantic_drift', 'game_over', 'observation_offload']);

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
  private activeTrial: ActiveTrial | null = null;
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
    if ((this.correctiveCommitted >= this.budgets.correctiveMax &&
         (!this.budgets.progressEvolution || this.newStatesSinceLastEvolution === 0)) ||
        this.timeoutsThisLevel >= this.budgets.maxTimeoutsPerLevel) {
      this.lastEvolveBlockReason = 'quota';
      return false;
    }
    if (this.trialBlocksEvolution() && !STRUCTURAL_TRIAL_OVERRIDES.has(boundary)) {
      this.lastEvolveBlockReason = 'trial_window_active';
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

  trialBlocksEvolution(): boolean {
    return this.activeTrial !== null && (!this.budgets.progressEvolution ||
      this.activeTrial.actionsElapsed < Math.ceil(this.activeTrial.horizonActions / 2));
  }
  hasActiveTrial(): boolean { return this.activeTrial !== null; }
  getActiveTrial(): ActiveTrial | null { return this.activeTrial ? { ...this.activeTrial } : null; }

  startTrial(input: {
    kind: string; name: string; version: number; parentVersion: number | null;
    level: number; startStep: number; horizonActions?: number;
    baselineNewStateRate: number; baselineChurnRate: number;
  }): ActiveTrial {
    this.activeTrial = {
      kind: input.kind,
      name: input.name,
      version: input.version,
      parentVersion: input.parentVersion,
      level: input.level,
      startStep: input.startStep,
      horizonActions: Math.max(4, Math.min(16, Math.floor(input.horizonActions ?? 8))),
      extended: false,
      actionsElapsed: 0,
      levelUps: 0,
      newStates: 0,
      voluntaryResets: 0,
      sameRepeats: 0,
      deaths: 0,
      guardBlocks: 0,
      guardOverrides: 0,
      baselineNewStateRate: input.baselineNewStateRate,
      baselineChurnRate: input.baselineChurnRate,
    };
    return { ...this.activeTrial };
  }

  recordTrialSteps(delta: TrialStepDelta): void {
    if (!this.activeTrial) return;
    this.activeTrial.actionsElapsed += delta.actions;
    this.activeTrial.levelUps += delta.levelUps;
    this.activeTrial.newStates += delta.newStates;
    this.activeTrial.voluntaryResets += delta.voluntaryResets;
    this.activeTrial.sameRepeats += delta.sameRepeats;
    this.activeTrial.deaths += delta.deaths;
    this.activeTrial.guardBlocks += delta.guardBlocks;
    this.activeTrial.guardOverrides += delta.guardOverrides;
  }

  evaluateTrial(forceClose = false): TrialVerdict | null {
    const t = this.activeTrial;
    if (!t) return null;
    if (t.levelUps > 0) {
      this.activeTrial = null;
      return { trial: { ...t }, verdict: 'promoted', reason: 'level_up', scoreDelta: 1 };
    }
    if ((t.deaths >= 2 && t.newStates === 0 && t.actionsElapsed >= 3) || (t.voluntaryResets >= 3 && t.newStates === 0)) {
      const reason = t.deaths >= 2 ? 'early_death_regression' : 'early_reset_churn';
      this.activeTrial = null;
      return { trial: { ...t }, verdict: 'rolled_back', reason, scoreDelta: -1 };
    }
    if (!forceClose && t.actionsElapsed < t.horizonActions) return null;
    const actions = Math.max(1, t.actionsElapsed);
    const newStateRate = t.newStates / actions;
    const churnRate = (t.voluntaryResets + t.sameRepeats + t.deaths) / actions;
    if (this.budgets.progressEvolution && !forceClose && !t.extended && t.newStates > 0 && churnRate <= t.baselineChurnRate) {
      t.horizonActions += 8;
      t.extended = true;
      return null;
    }
    const scoreDelta = Number(((newStateRate - t.baselineNewStateRate) - (churnRate - t.baselineChurnRate)).toFixed(3));
    this.activeTrial = null;
    if (t.newStates > 0 && (newStateRate >= t.baselineNewStateRate * 0.8 || churnRate <= t.baselineChurnRate)) {
      return { trial: { ...t }, verdict: 'promoted', reason: 'new_states_progress', scoreDelta };
    }
    if ((t.newStates === 0 && (churnRate > t.baselineChurnRate || t.voluntaryResets > 0 || t.deaths > 0))
        || (newStateRate < t.baselineNewStateRate * 0.5 && churnRate > t.baselineChurnRate + 0.15)) {
      return { trial: { ...t }, verdict: 'rolled_back', reason: 'no_progress_or_churn_regression', scoreDelta };
    }
    return { trial: { ...t }, verdict: 'inconclusive', reason: 'neutral_window', scoreDelta };
  }

  recordEvolutionResult(result: EvolutionResult): boolean {
    if (!result.timedOut && (result.finished || result.mutations > 0)) {
      this.correctiveCommitted++;
      this.boundaryLastSuccessStep.set(result.boundary, result.step);
      this.pendingRecovery = null;
      if (result.evidenceKey !== undefined) this.lastEvolutionEvidenceKey = result.evidenceKey;
      this.lastEvolutionMutated = result.mutations > 0;
      this.newStatesSinceLastEvolution = 0;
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
    this.activeTrial = null;
    this.newInteriorState('');
    this.newStatesSinceLastEvolution = 0;
  }
}

export type EvidenceRecord = {
  scopeId: string;
  contextKey: string;
  actionLabel: string;
  valid: boolean;
  progressed: boolean;
  completed: boolean;
  failed: boolean;
  facts: string[];
};

export type EvidenceContextStripData = {
  digest?: string;
  check?: string;
  deadEnds?: string[];
  focus?: string;
};

export function actionContextStrip(data: EvidenceContextStripData): string {
  return [data.digest && `DIGEST: ${data.digest}`, data.check && `CHECK / PROGRESS: ${data.check}`,
    data.deadEnds?.length && `KNOWN DEAD-ENDS: ${data.deadEnds.join("; ")}`, data.focus && `FOCUS: ${data.focus}`]
    .filter(Boolean).join("\n");
}

export function settleEvidence(
  evidence: EvidenceRecord,
  pass: number,
  spec: LoopSpec,
  graph?: CompiledLoopGraph,
  noProgressStreak = 0,
  limits: { budgetExhausted?: boolean; timeExhausted?: boolean } = {},
) {
  const loop = effectiveLoopSpec(spec);
  const result: PassResult = {
    pass, max_iterations: loop.max_iterations!, executed: 1,
    new_states: Number(evidence.progressed), failures: Number(evidence.failed), surprises: 0,
    completed: evidence.completed, no_progress: !evidence.progressed, facts: evidence.facts,
  };
  const streak = evidence.progressed ? 0 : noProgressStreak + 1;
  const decision = evaluateLoopChecks({
    pass, max_iterations: loop.max_iterations!,
    budget_exhausted: Boolean(limits.budgetExhausted), time_exhausted: Boolean(limits.timeExhausted),
    no_progress_streak: streak, no_progress_after: loop.no_progress_after!, completed: evidence.completed,
  });
  return { result, streak, decision, graph: advanceLoopGraph(graph ?? compileLoopGraph(loop), result, false) };
}

export function projectSettledReasoning(messages: any[], threshold?: number) {
  return new SettledReasoningProjection().project(messages, threshold);
}

export function settleLoopPass(
  result: PassResult,
  spec: LoopSpec,
  graph: CompiledLoopGraph | undefined,
  streak: number,
  limits: { budgetExhausted?: boolean; timeExhausted?: boolean } = {},
) {
  const loop = effectiveLoopSpec(spec);
  const decision = evaluateLoopChecks({
    pass: result.pass, max_iterations: result.max_iterations,
    budget_exhausted: Boolean(limits.budgetExhausted), time_exhausted: Boolean(limits.timeExhausted),
    no_progress_streak: streak, no_progress_after: loop.no_progress_after!, completed: result.completed,
  });
  return {
    decision,
    graph: advanceLoopGraph(graph ?? compileLoopGraph(loop), result, result.facts.some(fact => fact.includes("contradicted"))),
  };
}
