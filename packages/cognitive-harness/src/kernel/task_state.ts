import { existsSync, readFileSync, writeFileSync } from "node:fs";

export type TaskBottleneck = {
  id?: string;
  statement: string;
  evidence_refs?: string[];
  confidence?: "observed" | "hypothesis";
};

export type TaskTried = {
  strategy: string;
  outcome?: string;
  evidence_refs?: string[];
};

export type TaskState = {
  unit?: number;
  updated_by?: "task" | "adapt";
  updated_at?: string;
  best?: { score?: number; ref?: string };
  hypothesis?: string;
  next_step?: string;
  working_set?: string[];
  bottlenecks?: TaskBottleneck[];
  tried?: TaskTried[];
  stale_after_unit?: number;
};

export type TaskProposal = {
  id: string;
  boundary_sequence: number;
  status: "proposed" | "accepted" | "rejected" | "deferred" | "evaluated" | "expired" | "superseded";
  hypothesis: string;
  test: string;
  expected: string;
  falsifier?: string;
  ttl?: number;
  age?: number;
  reason?: string;
  outcome?: string;
  evidence_refs?: string[];
  updated_at: string;
};

const clip = (value: unknown, limit: number): string => {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  return text.length <= limit ? text : `${text.slice(0, Math.max(0, limit - 3))}...`;
};

const stringList = (value: unknown, limit = 6, maxChars = 160): string[] =>
  Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      .slice(0, limit).map(item => clip(item, maxChars))
    : [];

export function readTaskState(path: string): TaskState {
  if (!existsSync(path)) return {};
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as TaskState : {};
  } catch {
    return {};
  }
}

export function writeTaskState(path: string, state: TaskState): void {
  writeFileSync(path, JSON.stringify(state, null, 2));
}

export function normalizeTaskStatePatch(raw: Record<string, unknown>): Partial<TaskState> {
  const patch: Partial<TaskState> = {};
  if (typeof raw.hypothesis === "string" && raw.hypothesis.trim()) patch.hypothesis = clip(raw.hypothesis, 240);
  if (typeof raw.next_step === "string" && raw.next_step.trim()) patch.next_step = clip(raw.next_step, 240);
  if (Array.isArray(raw.working_set)) patch.working_set = stringList(raw.working_set, 6, 120);
  if (Array.isArray(raw.bottlenecks)) {
    patch.bottlenecks = raw.bottlenecks
      .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object" && !Array.isArray(item)))
      .filter(item => typeof item.statement === "string" && item.statement.trim())
      .slice(0, 5)
      .map(item => ({
        ...(typeof item.id === "string" && item.id.trim() ? { id: clip(item.id, 32) } : {}),
        statement: clip(item.statement, 180),
        ...(Array.isArray(item.evidence_refs) ? { evidence_refs: stringList(item.evidence_refs, 4, 48) } : {}),
        ...(item.confidence === "observed" || item.confidence === "hypothesis" ? { confidence: item.confidence } : {}),
      }));
  }
  if (Array.isArray(raw.tried)) {
    patch.tried = raw.tried
      .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object" && !Array.isArray(item)))
      .filter(item => typeof item.strategy === "string" && item.strategy.trim())
      .slice(0, 6)
      .map(item => ({
        strategy: clip(item.strategy, 120),
        ...(typeof item.outcome === "string" && item.outcome.trim() ? { outcome: clip(item.outcome, 120) } : {}),
        ...(Array.isArray(item.evidence_refs) ? { evidence_refs: stringList(item.evidence_refs, 4, 48) } : {}),
      }));
  }
  if (typeof raw.stale_after_unit === "number" && Number.isFinite(raw.stale_after_unit)) {
    patch.stale_after_unit = Math.max(1, Math.floor(raw.stale_after_unit));
  }
  return patch;
}

export function mergeTaskState(current: TaskState, patch: Partial<TaskState>, actor: "task" | "adapt", unit?: number): TaskState {
  const next: TaskState = { ...current, ...patch, updated_by: actor, updated_at: new Date().toISOString() };
  if (typeof unit === "number" && unit > 0) next.unit = unit;
  if (patch.bottlenecks) next.bottlenecks = patch.bottlenecks;
  if (patch.tried) next.tried = patch.tried;
  if (patch.working_set) next.working_set = patch.working_set;
  return next;
}

export function readProposals(path: string): TaskProposal[] {
  if (!existsSync(path)) return [];
  const rows: TaskProposal[] = [];
  try {
    for (const line of readFileSync(path, "utf8").split(/\r?\n/).filter(Boolean)) {
      try {
        const parsed = JSON.parse(line);
        if (parsed && typeof parsed === "object" && typeof parsed.id === "string") rows.push(parsed as TaskProposal);
      } catch { /* skip malformed line */ }
    }
  } catch { /* ignore */ }
  const latest = new Map<string, TaskProposal>();
  for (const row of rows) latest.set(row.id, row);
  return [...latest.values()];
}

export function appendProposal(path: string, proposal: TaskProposal): void {
  writeFileSync(path, JSON.stringify(proposal) + "\n", { flag: "a" });
}

export function transitionProposal(path: string, id: string, patch: Partial<TaskProposal>): TaskProposal | undefined {
  const current = readProposals(path).find(item => item.id === id);
  if (!current) return undefined;
  const next: TaskProposal = { ...current, ...patch, id, updated_at: new Date().toISOString() };
  appendProposal(path, next);
  return next;
}

export function activeProposals(proposals: TaskProposal[]): TaskProposal[] {
  return proposals
    .filter(item => item.status === "proposed" || item.status === "accepted" || item.status === "deferred")
    .slice(-3);
}

export function renderTaskStateBlock(
  state: TaskState,
  proposals: TaskProposal[],
  opts: { currentUnit?: number; charLimit?: number } = {},
): string {
  const lines: string[] = [];
  const active = activeProposals(proposals);
  const stale = typeof state.stale_after_unit === "number" && typeof state.unit === "number"
    && opts.currentUnit !== undefined && opts.currentUnit - state.unit >= state.stale_after_unit;
  if (Object.keys(state).length > 0) {
    lines.push("[Task State] shared by TASK and ADAPT; update with update_task_state");
    if (state.hypothesis) lines.push(`hypothesis: ${clip(state.hypothesis, 200)}`);
    if (state.next_step) lines.push(`next_step: ${clip(state.next_step, 200)}`);
    if (state.working_set?.length) lines.push(`working_set: ${state.working_set.join(", ")}`);
    for (const item of (state.bottlenecks ?? []).slice(0, 3)) {
      lines.push(`bottleneck${item.id ? ` ${item.id}` : ""}: ${clip(item.statement, 160)}${item.confidence ? ` [${item.confidence}]` : ""}${item.evidence_refs?.length ? ` (${item.evidence_refs.join(",")})` : ""}`);
    }
    for (const item of (state.tried ?? []).slice(-3)) {
      lines.push(`tried: ${clip(item.strategy, 100)}${item.outcome ? ` -> ${clip(item.outcome, 80)}` : ""}`);
    }
    if (stale) lines.push(`state stale: last updated at unit ${state.unit}; review/update before continuing`);
  }
  for (const proposal of active) {
    lines.push(`[Proposal ${proposal.id}] status=${proposal.status} hypothesis: ${clip(proposal.hypothesis, 140)}; test: ${clip(proposal.test, 160)}; expected: ${clip(proposal.expected, 120)}${proposal.falsifier ? `; falsifier: ${clip(proposal.falsifier, 100)}` : ""}`);
    if (proposal.status === "proposed" || proposal.status === "deferred") {
      lines.push(`respond with respond_proposal(id="${proposal.id}", decision="accept"|"reject"|"defer", reason=...)`);
    }
  }
  const text = lines.join("\n");
  const limit = opts.charLimit ?? 1200;
  return text.length <= limit ? text : `${text.slice(0, Math.max(0, limit - 3))}...`;
}

export function renderSignalSummary(summary: Record<string, unknown>): string {
  const facts: string[] = [];
  const add = (label: string, value: unknown) => {
    if (value !== undefined && value !== null && value !== "") facts.push(`${label}=${typeof value === "object" ? JSON.stringify(value) : String(value)}`);
  };
  add("best", summary.best_score);
  add("last", summary.last_score);
  add("delta_vs_parent", summary.last_delta_vs_parent);
  add("no_progress_streak", summary.no_progress_streak);
  add("small_positive_gain_streak", summary.small_positive_gain_streak);
  add("plateau", summary.plateau_active);
  add("duplicates_recent", summary.duplicates_recent);
  add("invalids_recent", summary.invalids_recent);
  add("local_ok_official_failed", summary.local_ok_official_failed);
  add("recent_scores", summary.recent_scores);
  add("recent_deltas", summary.recent_deltas);
  add("latest_breakdown", summary.latest_breakdown);
  add("best_breakdown", summary.best_breakdown);
  if (typeof summary.breakdown_delta === "string" && summary.breakdown_delta) add("breakdown_delta", summary.breakdown_delta);
  else if (Array.isArray(summary.breakdown_delta) && summary.breakdown_delta.length) add("breakdown_delta", summary.breakdown_delta);
  return facts.length ? `[Task Signals] ${facts.join("; ")}`.slice(0, 1100) : "";
}
