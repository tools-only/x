/** Agent-authored loop policy ABI. No runtime imports or host objects. */
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type ComponentKind = "memory" | "skill" | "prompt" | "tool" | "subagent" | "orchestration";
export type ExactRef = { kind: ComponentKind; name: string; version: number; hash: string };
export type LoopEvent = { id: number; kind: "activated" | "tools_completed" | "pass_closed" | "level_changed" };
export type PassFacts = {
  failures: number; no_progress: boolean; new_states: number; completed: boolean;
  resets?: number; same_repeats?: number; observe_limits?: number;
  untried_here?: number; frontier_states?: number;
  completion_done?: boolean; completion_progress_delta?: number | null;
  goal_falsified?: boolean;
};
export type LoopView = {
  level: number; pass: number; lastPass: PassFacts;
  budget: { actionsLeft: number; passActionsLeft: number; timeLeftMs: number | null;
    callsLeft?: number; wallLeftMs?: number; unitsLeft?: number };
  unitIndex?: number;
  cadenceFacts?: { reviewsCompleted: number; consecutiveReviewsWithoutChange: number;
    consecutiveFailures: number; openUncheckedFindings: number; noProgressStreak: number };
  domainFacts?: Record<string, Json>;
  components: ExactRef[]; outputs: Record<string, Json>;
};
export type EvolutionControl = { everyNUnits?: number; onEvents?: ("invalid" | "contradiction" | "no_progress" | "stage_shift" | "budget_low")[]; maxRounds?: number };
export type ActionGuards = {
  resetPolicy?: "normal" | "confirm_only" | "avoid_unless_dead";
  minUntriedBeforeReset?: number;
  minDiscoveryFollowups?: number;
  blockKnownNoop?: boolean;
  blockKnownFatalEdge?: boolean;
  preflightTools?: string[];
  hardFatalGuard?: boolean;
};
export type StageDirective = { name: string; directive: string };
export type PipelineHooks = {
  precheck?: { tools: string[]; maxRepairs?: 0 | 1 };
  beforeUnit?: { kind: "tool" | "skill"; name: string }[];
  consult?: { name: string; question?: string };
};
export type Policy = {
  stage?: StageDirective;
  pipeline?: PipelineHooks;
  use: {
    prompt?: string[]; skill?: string[]; memory?: string[];
    tools?: { nativeAllow?: string[]; componentAllow?: string[]; prefer?: string[] };
    subagent?: { offer?: string[] };
  };
  flow: { onSettle: "inherit" | "continue" | "settle"; maxActionsPerPass?: number };
  guards?: ActionGuards;
  evolution?: EvolutionControl;
  controls?: Record<string, Json>;
};
export type PolicyResult<S = Json> = { state: S; policy: Policy };
