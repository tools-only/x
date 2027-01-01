/** Agent-authored self-modifying workflow ABI. No runtime imports or host objects. */
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type ComponentKind = "memory" | "skill" | "prompt" | "tool" | "subagent" | "orchestration";

export type WorldStateSnapshot = {
  unitId: number;
  phase: string;
  invalidStreak: number;
  noProgressStreak: number;
  contradictions: number;
  facts: Array<{ key: string; text: string; sourceRef?: string; seq?: number }>;
  supportedLaws: Array<{ name: string; version: number; summary: string; status: "supported"; revisions: number; witness?: string }>;
  hypotheses: Array<{ name: string; version: number; summary: string; status: "hypothesis"; revisions: number }>;
  refuted: Array<{ name: string; version: number; summary: string; status: "refuted"; revisions: number; witness?: string }>;
  refutedIds: string[];
  hypothesisIds: string[];
};

export type WorkflowComponentRef = {
  kind: ComponentKind;
  name: string;
  version: number;
  hash: string;
  layer?: string;
  role?: string;
  readonly?: boolean;
  when?: string;
  summary?: string;
};

export type RpcResult<T = unknown> = {
  ok: boolean;
  value?: T;
  error?: string;
};

export type StepOptions = {
  skills?: string[];
  prompts?: string[];
  memories?: string[];
  tools?: string[];
  phase?: string;
  feedback?: unknown;
  instruction?: string;
};

export type AgentOptions = {
  question: string;
  memories?: string[];
  skills?: string[];
  tools?: string[];
  readonlyVerify?: boolean;
  /** Run the agent in its own writable directory under work/, with the main target files read-only.
   *  The result then carries isolated_dir, seeded_files and written_files alongside the answer, which
   *  is what lets outer code dispatch several inner turns and compare the artifacts they produced.
   *  Both this mode and readonlyVerify also carry termination_reason (and error_detail, partial_findings,
   *  next_experiment when present), so a timeout is distinguishable from a clean finish. */
  isolatedWorkdir?: boolean;
  seedFiles?: string[];
};

export type EvolveOptions = {
  trigger?: string;
  inquiry?: unknown;
  focus?: string[];
};

export type SettleOutcome = {
  unitId: number;
  valid: boolean;
  score?: number | null;
  noProgress?: boolean;
  improved?: boolean;
  modelFailure?: string;
  summary?: string;
};

/**
 * One agent-authored detector's latest run. A detector is an ordinary sensor/digest tool: the host
 * runs it on every event and keeps the last result per tool. Exposing it here is what lets outer
 * policy code branch on the agent's own predicate instead of the six numeric counters the `when`
 * clause offers — and `when` only gates skill/prompt prose injection, never executable work.
 */
export type SignalView = {
  role: string;
  /** Component version of the latest run. Absent when no latest run is held. */
  version?: number;
  /** Public event sequence of the latest run. Absent when no latest run is held. */
  sequence?: number;
  status: "ok" | "error";
  output?: Json;
  error?: string;
  /** How many units this detector declared `fired: true` on. A raw count, not a rate: whether
   *  "4 of the last 5" means a bottleneck is the program's reading, not the host's. Counted once per
   *  unit, not once per event, so input and receipt do not double it. */
  fires?: number;
  /** Unit input sequences of those units: the public event that opened each one. A different series
   *  from `sequence`, which also advances on receipts, and not unit ids; do not compare them. */
  firedAt?: number[];
  /** True when the last element of `firedAt` is the input sequence of the unit currently in flight.
   *  Absent, like `fires` and `firedAt`, when no firing is recorded. */
  firedThisUnit?: boolean;
};

/**
 * One completed isolated consult round: where it ran and which files it seeded and wrote. Quantities
 * only — the host records that the round happened and says nothing about whether another one is
 * worth running, which is the program's reading to make.
 */
export type IncubationRound = {
  /** Input sequence of the unit the round ran on; the same clock as SignalView.firedAt. */
  input_sequence: number;
  /** Workspace-relative isolated directory, which stays on disk and can be seeded from again. */
  dir: string;
  seeded: string[];
  wrote: string[];
};

export interface WorkflowCtx {
  state(): WorldStateSnapshot;
  components(kind?: ComponentKind, filter?: { role?: string; readonly?: boolean }): WorkflowComponentRef[];
  matched(kind: "skill" | "prompt"): string[];
  /** Every detector's latest run, keyed by tool name. Read from the snapshot, so it costs no op. */
  signals(): Record<string, SignalView>;
  /** Convenience over signals(): true only when the detector ran cleanly and set `fired: true`.
   *  A detector that never sets `fired` is still readable through signals(); it simply never
   *  makes this return true, so the host is matching a declared flag rather than guessing. */
  signal(name: string): boolean;
  /** The isolated consult rounds this run has completed, newest last, most recent 8. Empty when
   *  there have been none. Read from the snapshot, so it costs no op. */
  incubations(): IncubationRound[];
  /** The policy state as last written by remember(), in any entrypoint of any unit; an empty object
   *  when never written. Read from the snapshot, so it costs no op. An object rather than bare Json
   *  so that `ctx.recall().myCounter` type-checks under the strict compile every body goes through;
   *  narrow each value yourself, e.g. `const n = typeof s.tries === "number" ? s.tries : 0`. */
  recall(): Record<string, Json>;
  /** Replace the whole policy state (no merge); the host stores it without reading it, and the inner agent can
   *  read it as ctx.task_state()["policy_state"]. Costs one op. Pi host only. Must be a JSON object, matching
   *  what recall() returns; a non-object, a value that is not JSON, or JSON over 4096 UTF-8 bytes returns
   *  ok:false and leaves the previous state in place. */
  remember(value: Record<string, Json>): Promise<RpcResult>;
  /** In the Pi host solveStep this stages material for the next TASK prompt without calling the model, and the value is
   *  { staged, skills, prompts, memories, instruction?, feedback? }, the last two as { offered_chars, accepted_chars }. */
  step(options?: StepOptions): Promise<RpcResult>;
  runTool(name: string, args?: Record<string, unknown>): Promise<RpcResult>;
  runAgent(name: string, options: AgentOptions): Promise<RpcResult>;
  evolve(options?: EvolveOptions): Promise<RpcResult>;
  submit(payload: unknown): Promise<RpcResult>;
  /** Pi host solveStep only (ok:false elsewhere). Puts a value the workflow computed into the next TASK prompt.
   *  The whole plan block has one budget, spent in call order. */
  deliver(value: unknown, label?: string): Promise<RpcResult>;
}
