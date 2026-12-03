/** Agent-authored loop policy ABI. No runtime imports or host objects. */
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type ComponentKind = "memory" | "skill" | "prompt" | "tool" | "subagent" | "orchestration";
export type ExactRef = { kind: ComponentKind; name: string; version: number; hash: string };
export type LoopEvent = { id: number; kind: "activated" | "tools_completed" | "pass_closed" | "level_changed" };
export type PassFacts = {
  failures: number; no_progress: boolean; new_states: number; completed: boolean;
  same_repeats?: number; observe_limits?: number;
  untried_here?: number; frontier_states?: number;
  completion_done?: boolean; completion_progress_delta?: number | null;
  goal_falsified?: boolean;
};
export type LoopView = {
  level: number; pass: number; lastPass: PassFacts;
  budget: { actionsLeft: number; passActionsLeft: number; timeLeftMs: number };
  components: ExactRef[]; outputs: Record<string, Json>;
  model?: { exists: boolean; verified: boolean; tested: number; correct: number };
  factMemory?: { factsCount: number; fatalCount: number; repeatFatals: number };
};
export type ActionGuards = {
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
  flow: { onSettle: "inherit" | "continue" | "settle"; maxActionsPerPass?: number };
  guards?: ActionGuards;
};
export type PolicyResult<S = Json> = { state: S; policy: Policy };
