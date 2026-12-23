/** Agent-authored loop policy ABI. No runtime imports or host objects. */
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type ComponentKind = "memory" | "skill" | "prompt" | "tool" | "subagent" | "orchestration";
export type ExactRef = { kind: ComponentKind; name: string; version: number; hash: string };
export type LoopEvent = { id: number; kind: "activated" | "tools_completed" | "pass_closed" | "level_changed" | "unit_closed" | "scope_changed" };
export type PassFacts = {
  failures: number; no_progress: boolean; new_states: number; completed: boolean;
  resets?: number; same_repeats?: number; observe_limits?: number;
  untried_here?: number; frontier_states?: number;
  completion_done?: boolean; completion_progress_delta?: number | null;
  goal_falsified?: boolean;
};
export type LoopView = {
  level: number; pass: number; lastPass: PassFacts;
  budget: { actionsLeft: number; passActionsLeft: number; timeLeftMs: number;
    callsLeft?: number; wallLeftMs?: number; unitsLeft?: number };
  unitIndex?: number;
  cadenceFacts?: { reviewsCompleted: number; consecutiveReviewsWithoutChange: number;
    consecutiveFailures: number; openUncheckedFindings: number; noProgressStreak: number };
  domainFacts?: Record<string, Json>;
  components: ExactRef[]; outputs: Record<string, Json>;
};
export type EvolutionControl = { mode?: "in_task" | "on_events" | "periodic"; everyNUnits?: number; onEvents?: ("invalid" | "contradiction" | "no_progress" | "progress_slowing" | "duplicate" | "milestone" | "stage_shift" | "budget_low" | "improved" | "model_failure")[]; maxRounds?: number; noProgressCooldown?: boolean };
export type ActionGuards = {
  resetPolicy?: "normal" | "confirm_only" | "avoid_unless_dead";
  minUntriedBeforeReset?: number;
  minDiscoveryFollowups?: number;
  blockKnownNoop?: boolean;
  blockKnownFatalEdge?: boolean;
  preflightTools?: string[];
  hardFatalGuard?: boolean;
};
export type Policy = {
  use: {
    prompt?: string[]; skill?: string[]; memory?: string[];
    tools?: { nativeAllow?: string[]; componentAllow?: string[]; prefer?: string[] };
    subagent?: { offer?: string[] };
  };
  flow: { onSettle: "inherit" | "continue" | "settle" | "stop"; maxActionsPerPass?: number };
  guards?: ActionGuards;
  evolution?: EvolutionControl;
  controls?: Record<string, Json>;
};
export type PolicyResult<S = Json> = { state: S; policy: Policy };
