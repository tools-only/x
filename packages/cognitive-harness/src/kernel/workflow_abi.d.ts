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
  effort?: "low" | "high";
  feedback?: unknown;
  instruction?: string;
};

export type AgentOptions = {
  question: string;
  memories?: string[];
  skills?: string[];
  tools?: string[];
  readonlyVerify?: boolean;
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

export interface WorkflowCtx {
  state(): WorldStateSnapshot;
  components(kind?: ComponentKind, filter?: { role?: string; readonly?: boolean }): WorkflowComponentRef[];
  matched(kind: "skill" | "prompt"): string[];
  step(options?: StepOptions): Promise<RpcResult>;
  runTool(name: string, args?: Record<string, unknown>): Promise<RpcResult>;
  runAgent(name: string, options: AgentOptions): Promise<RpcResult>;
  evolve(options?: EvolveOptions): Promise<RpcResult>;
  submit(payload: unknown): Promise<RpcResult>;
}
