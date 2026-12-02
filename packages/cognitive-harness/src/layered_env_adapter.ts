/** Environment-owned text and rendering at the layered Pi boundary. */
import type { CognitiveBudgets } from './layered_cognitive_core.ts';
import type { LayeredComponentsOptions } from './arc_layered_components.ts';

export type EvolutionIntent = 'observation_offload' | 'strategy_repair' | 'completion_check' | 'stall_reframe';
export type EvolutionTaskPrompt = { intent: EvolutionIntent; text: string; proseRewriteBlocked: boolean };
export type ActionContextStripData = {
  stateDigest?: string;
  continuity?: string;
  graphFrontier?: string;
  knownEdgesHere?: string;
  pendingRecovery?: string;
  reframerBriefing?: string;
};
export type AdapterBudgets = CognitiveBudgets;


/**
 * Domain-agnostic signals the outer Loop needs to evaluate its four gates.
 * Adapters map their environment state (actions, frame changes, failures,
 * completion conditions, budget/time exhaustion) into this shape.
 */
export type LoopSignals = {
  /** number of environment actions executed during the measured pass */
  executed: number;
  /** number of distinct new states observed during the measured pass */
  new_states: number;
  /** number of failures (deaths / lost attempts) during the measured pass */
  failures: number;
  /** number of SURPRISE / expectation misses during the measured pass */
  surprises: number;
  /** true when the pass's success criterion is satisfied (e.g. level cleared / task done) */
  completed: boolean;
  /** true when the environment's action or level budget is exhausted */
  budget_exhausted: boolean;
  /** true when the wall-clock segment/time budget is exhausted */
  time_exhausted: boolean;
  /** compact labels for facts newly confirmed/falsified this pass (may be empty) */
  facts: string[];
};

export type LayeredEnvAdapter = {
  systemPrompt(flags: Record<string, boolean>, maxActionsPerCall: number, harnessProfile: boolean): string;
  /** Optional: map current environment state into Loop gate signals. */
  loopSignals?(state: unknown): LoopSignals;
  /** Environment-specific quotas; no empirical thresholds live in the cognitive core. */
  policy?(): AdapterBudgets;
  componentOptions?(): LayeredComponentsOptions;
  evolutionPrompt?(intent: EvolutionIntent, context: { proseRewriteBlocked: boolean }): EvolutionTaskPrompt;
  renderActionContextStrip?(data: ActionContextStripData): string;
};
