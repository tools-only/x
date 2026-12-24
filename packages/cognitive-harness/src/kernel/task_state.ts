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

export type TaskStateActor = "task" | "adapt" | "host";

export type TaskOrientRecord = {
  decision: "continue" | "accept" | "reject" | "defer" | "probe" | string;
  reason?: string;
  proposal_id?: string;
  probe_tool?: string;
  unit?: number;
  at?: string;
};

export type TaskStateTaskLayer = {
  hypothesis?: string;
  next_step?: string;
  working_set?: string[];
  active_proposal?: string;
  stale_after_unit?: number;
  unit?: number;
  last_orient?: TaskOrientRecord;
  updated_at?: string;
};

export type TaskStateAdaptLayer = {
  bottlenecks?: TaskBottleneck[];
  tried?: TaskTried[];
  observations?: string[];
  updated_at?: string;
};

export type TaskStateBest = { score?: number; ref?: string };

export type TaskStateLastReceipt = {
  sequence?: number;
  status?: string;
  valid?: boolean;
  score?: number;
  improved?: boolean;
  ref?: string;
};

/**
 * Owner-layered shared task state.
 *
 * - `task` fields are TASK's own commitment (hypothesis / next_step / working_set / active_proposal).
 * - `adapt` fields are ADAPT-side observations (bottlenecks / tried / observations).
 * - host facts (`best`, `last_receipt`) come from official receipts, never from agent cognition.
 *
 * Legacy flat files (hypothesis/next_step/... at the root) are read by `normalizeTaskState`.
 */
export type TaskState = {
  unit?: number;
  updated_by?: TaskStateActor;
  updated_at?: string;
  best?: TaskStateBest;
  last_receipt?: TaskStateLastReceipt;
  task?: TaskStateTaskLayer;
  adapt?: TaskStateAdaptLayer;
};

export type TaskStatePatch = {
  hypothesis?: string;
  next_step?: string;
  working_set?: string[];
  active_proposal?: string;
  bottlenecks?: TaskBottleneck[];
  tried?: TaskTried[];
  observations?: string[];
  stale_after_unit?: number;
  best?: TaskStateBest;
  last_receipt?: TaskStateLastReceipt;
};

/** Flat projection used for rendering and the ADAPT dossier (backward compatible with the
 *  previous flat dossier shape). Ownership stays layered in the file itself. */
export type TaskStateView = {
  unit?: number;
  updated_by?: TaskStateActor;
  updated_at?: string;
  best?: TaskStateBest;
  last_receipt?: TaskStateLastReceipt;
  hypothesis?: string;
  next_step?: string;
  working_set?: string[];
  active_proposal?: string;
  stale_after_unit?: number;
  task_unit?: number;
  last_orient?: TaskOrientRecord;
  task_updated_at?: string;
  bottlenecks?: TaskBottleneck[];
  tried?: TaskTried[];
  observations?: string[];
  adapt_updated_at?: string;
};

export type TaskProposal = {
  id: string;
  boundary_sequence: number;
  status: "proposed" | "accepted" | "rejected" | "deferred" | "evaluated" | "expired" | "superseded";
  hypothesis: string;
  test: string;
  expected: string;
  falsifier?: string;
  recommended_components?: string[];
  ttl?: number;
  age?: number;
  reason?: string;
  response_reason?: string;
  responded_by?: "task";
  responded_at?: string;
  outcome?: "improved" | "no_improvement" | "unscored" | string;
  hypothesis_status?: "unverified" | "supported" | "contradicted" | "unknown";
  comparable?: boolean;
  comparator?: string;
  scope?: string;
  linked_submissions?: Array<{ action_id: string; call_id?: string; sequence?: number }>;
  evidence_refs?: string[];
  track?: string;
  created_at?: string;
  evaluated_at?: string;
  expired_at?: string;
  superseded_by?: string;
  updated_at: string;
};

export const TASK_OWNED_FIELDS = ["hypothesis", "next_step", "working_set", "active_proposal", "stale_after_unit", "last_orient"] as const;
export const ADAPT_OWNED_FIELDS = ["bottlenecks", "tried", "observations"] as const;
export const HOST_OWNED_FIELDS = ["best", "last_receipt"] as const;

const clip = (value: unknown, limit: number): string => {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  return text.length <= limit ? text : `${text.slice(0, Math.max(0, limit - 3))}...`;
};

const stringList = (value: unknown, limit = 6, maxChars = 160): string[] =>
  Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      .slice(0, limit).map(item => clip(item, maxChars))
    : [];

const normalizeBottlenecks = (value: unknown): TaskBottleneck[] =>
  (Array.isArray(value) ? value : [])
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object" && !Array.isArray(item)))
    .filter(item => typeof item.statement === "string" && item.statement.trim())
    .slice(0, 5)
    .map(item => ({
      ...(typeof item.id === "string" && item.id.trim() ? { id: clip(item.id, 32) } : {}),
      statement: clip(item.statement, 180),
      ...(Array.isArray(item.evidence_refs) ? { evidence_refs: stringList(item.evidence_refs, 4, 48) } : {}),
      ...(item.confidence === "observed" || item.confidence === "hypothesis" ? { confidence: item.confidence } : {}),
    }));

const normalizeTried = (value: unknown): TaskTried[] =>
  (Array.isArray(value) ? value : [])
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object" && !Array.isArray(item)))
    .filter(item => typeof item.strategy === "string" && item.strategy.trim())
    .slice(0, 6)
    .map(item => ({
      strategy: clip(item.strategy, 120),
      ...(typeof item.outcome === "string" && item.outcome.trim() ? { outcome: clip(item.outcome, 120) } : {}),
      ...(Array.isArray(item.evidence_refs) ? { evidence_refs: stringList(item.evidence_refs, 4, 48) } : {}),
    }));

const normalizeBest = (value: unknown): TaskStateBest | undefined => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const best: TaskStateBest = {};
  if (typeof raw.score === "number" && Number.isFinite(raw.score)) best.score = raw.score;
  if (typeof raw.ref === "string" && raw.ref.trim()) best.ref = clip(raw.ref, 96);
  return Object.keys(best).length ? best : undefined;
};

const normalizeLastReceipt = (value: unknown): TaskStateLastReceipt | undefined => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const last: TaskStateLastReceipt = {};
  if (typeof raw.sequence === "number" && Number.isFinite(raw.sequence)) last.sequence = Math.floor(raw.sequence);
  if (typeof raw.status === "string" && raw.status.trim()) last.status = clip(raw.status, 32);
  if (typeof raw.valid === "boolean") last.valid = raw.valid;
  if (typeof raw.score === "number" && Number.isFinite(raw.score)) last.score = raw.score;
  if (typeof raw.improved === "boolean") last.improved = raw.improved;
  if (typeof raw.ref === "string" && raw.ref.trim()) last.ref = clip(raw.ref, 96);
  return Object.keys(last).length ? last : undefined;
};

/** Read a task-state value in either the layered (current) or flat (legacy) shape. */
export function normalizeTaskState(raw: unknown): TaskState {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const obj = raw as Record<string, any>;
  const state: TaskState = {};
  if (typeof obj.unit === "number" && Number.isFinite(obj.unit)) state.unit = obj.unit;
  if (obj.updated_by === "task" || obj.updated_by === "adapt" || obj.updated_by === "host") state.updated_by = obj.updated_by;
  if (typeof obj.updated_at === "string") state.updated_at = obj.updated_at;
  const best = normalizeBest(obj.best);
  if (best) state.best = best;
  const lastReceipt = normalizeLastReceipt(obj.last_receipt);
  if (lastReceipt) state.last_receipt = lastReceipt;

  const taskSrc = obj.task && typeof obj.task === "object" && !Array.isArray(obj.task) ? obj.task : obj;
  const adaptSrc = obj.adapt && typeof obj.adapt === "object" && !Array.isArray(obj.adapt) ? obj.adapt : obj;
  const task: TaskStateTaskLayer = {};
  if (typeof taskSrc.hypothesis === "string" && taskSrc.hypothesis.trim()) task.hypothesis = clip(taskSrc.hypothesis, 240);
  if (typeof taskSrc.next_step === "string" && taskSrc.next_step.trim()) task.next_step = clip(taskSrc.next_step, 240);
  if (Array.isArray(taskSrc.working_set)) task.working_set = stringList(taskSrc.working_set, 6, 120);
  if (typeof taskSrc.active_proposal === "string" && taskSrc.active_proposal.trim()) task.active_proposal = clip(taskSrc.active_proposal, 64);
  if (typeof taskSrc.stale_after_unit === "number" && Number.isFinite(taskSrc.stale_after_unit)) {
    task.stale_after_unit = Math.max(1, Math.floor(taskSrc.stale_after_unit));
  } else if (typeof obj.stale_after_unit === "number" && Number.isFinite(obj.stale_after_unit)) {
    task.stale_after_unit = Math.max(1, Math.floor(obj.stale_after_unit));
  }
  if (typeof taskSrc.unit === "number" && Number.isFinite(taskSrc.unit)) task.unit = taskSrc.unit;
  else if (typeof obj.unit === "number" && Number.isFinite(obj.unit) && !obj.task) task.unit = obj.unit;
  if (typeof taskSrc.updated_at === "string") task.updated_at = taskSrc.updated_at;
  if (taskSrc.last_orient && typeof taskSrc.last_orient === "object" && !Array.isArray(taskSrc.last_orient)) {
    const raw = taskSrc.last_orient as Record<string, unknown>;
    if (typeof raw.decision === "string" && raw.decision.trim()) {
      task.last_orient = {
        decision: clip(raw.decision, 24),
        ...(typeof raw.reason === "string" && raw.reason.trim() ? { reason: clip(raw.reason, 200) } : {}),
        ...(typeof raw.proposal_id === "string" && raw.proposal_id.trim() ? { proposal_id: clip(raw.proposal_id, 64) } : {}),
        ...(typeof raw.probe_tool === "string" && raw.probe_tool.trim() ? { probe_tool: clip(raw.probe_tool, 60) } : {}),
        ...(typeof raw.unit === "number" && Number.isFinite(raw.unit) ? { unit: Math.floor(raw.unit) } : {}),
        ...(typeof raw.at === "string" ? { at: raw.at } : {}),
      };
    }
  }
  if (Object.keys(task).length) state.task = task;

  const adapt: TaskStateAdaptLayer = {};
  const bottlenecks = normalizeBottlenecks(adaptSrc.bottlenecks);
  if (Array.isArray(adaptSrc.bottlenecks)) adapt.bottlenecks = bottlenecks;
  const tried = normalizeTried(adaptSrc.tried);
  if (Array.isArray(adaptSrc.tried)) adapt.tried = tried;
  const observations = stringList(adaptSrc.observations, 6, 180);
  if (Array.isArray(adaptSrc.observations)) adapt.observations = observations;
  if (typeof adaptSrc.updated_at === "string" && obj.adapt) adapt.updated_at = adaptSrc.updated_at;
  if (Object.keys(adapt).length) state.adapt = adapt;
  return state;
}

export function readTaskState(path: string): TaskState {
  if (!existsSync(path)) return {};
  try {
    return normalizeTaskState(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    return {};
  }
}

export function writeTaskState(path: string, state: TaskState): void {
  writeFileSync(path, JSON.stringify(state, null, 2));
}

export function normalizeTaskStatePatch(raw: Record<string, unknown>): TaskStatePatch {
  const patch: TaskStatePatch = {};
  if (typeof raw.hypothesis === "string" && raw.hypothesis.trim()) patch.hypothesis = clip(raw.hypothesis, 240);
  if (typeof raw.next_step === "string" && raw.next_step.trim()) patch.next_step = clip(raw.next_step, 240);
  if (Array.isArray(raw.working_set)) patch.working_set = stringList(raw.working_set, 6, 120);
  if (typeof raw.active_proposal === "string") {
    const trimmed = raw.active_proposal.trim();
    patch.active_proposal = trimmed ? clip(trimmed, 64) : "";
  }
  if (Array.isArray(raw.bottlenecks)) patch.bottlenecks = normalizeBottlenecks(raw.bottlenecks);
  if (Array.isArray(raw.tried)) patch.tried = normalizeTried(raw.tried);
  if (Array.isArray(raw.observations)) patch.observations = stringList(raw.observations, 6, 180);
  if (typeof raw.stale_after_unit === "number" && Number.isFinite(raw.stale_after_unit)) {
    patch.stale_after_unit = Math.max(1, Math.floor(raw.stale_after_unit));
  }
  const best = normalizeBest(raw.best);
  if (best) patch.best = best;
  const lastReceipt = normalizeLastReceipt(raw.last_receipt);
  if (lastReceipt) patch.last_receipt = lastReceipt;
  if (raw.last_orient && typeof raw.last_orient === "object" && !Array.isArray(raw.last_orient)) {
    const orient = raw.last_orient as Record<string, unknown>;
    if (typeof orient.decision === "string" && orient.decision.trim()) {
      patch.last_orient = {
        decision: clip(orient.decision, 24),
        ...(typeof orient.reason === "string" && orient.reason.trim() ? { reason: clip(orient.reason, 200) } : {}),
        ...(typeof orient.proposal_id === "string" && orient.proposal_id.trim() ? { proposal_id: clip(orient.proposal_id, 64) } : {}),
        ...(typeof orient.probe_tool === "string" && orient.probe_tool.trim() ? { probe_tool: clip(orient.probe_tool, 60) } : {}),
        ...(typeof orient.unit === "number" && Number.isFinite(orient.unit) ? { unit: Math.floor(orient.unit) } : {}),
        ...(typeof orient.at === "string" ? { at: orient.at } : {}),
      };
    }
  }
  return patch;
}

/** Split a normalized patch into what the actor owns and what it may not overwrite. */
export function filterTaskStatePatch(
  patch: TaskStatePatch,
  actor: TaskStateActor,
): { accepted: TaskStatePatch; acceptedFields: string[]; ignoredFields: string[] } {
  const allowed: readonly string[] = actor === "task"
    ? TASK_OWNED_FIELDS
    : actor === "adapt" ? ADAPT_OWNED_FIELDS : HOST_OWNED_FIELDS;
  const accepted: TaskStatePatch = {};
  const acceptedFields: string[] = [];
  const ignoredFields: string[] = [];
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (allowed.includes(key)) {
      (accepted as Record<string, unknown>)[key] = value;
      acceptedFields.push(key);
    } else {
      ignoredFields.push(key);
    }
  }
  return { accepted, acceptedFields, ignoredFields };
}

/** Per-owner merge: an owner's fields are merged into its layer and never erase the other layer. */
export function mergeTaskState(current: TaskState, patch: TaskStatePatch, actor: TaskStateActor, unit?: number): TaskState {
  const next: TaskState = {
    ...current,
    ...(current.task ? { task: { ...current.task } } : {}),
    ...(current.adapt ? { adapt: { ...current.adapt } } : {}),
  };
  const { accepted, acceptedFields } = filterTaskStatePatch(patch, actor);
  if (acceptedFields.length === 0) return next;
  const now = new Date().toISOString();
  if (actor === "task") {
    const task: TaskStateTaskLayer = { ...(next.task ?? {}) };
    if (accepted.hypothesis !== undefined) task.hypothesis = accepted.hypothesis;
    if (accepted.next_step !== undefined) task.next_step = accepted.next_step;
    if (accepted.working_set !== undefined) task.working_set = accepted.working_set;
    if (accepted.active_proposal !== undefined) {
      if (accepted.active_proposal === "") delete task.active_proposal;
      else task.active_proposal = accepted.active_proposal;
    }
    if (accepted.stale_after_unit !== undefined) task.stale_after_unit = accepted.stale_after_unit;
    if (accepted.last_orient !== undefined) task.last_orient = { ...accepted.last_orient };
    if (typeof unit === "number" && unit > 0) task.unit = unit;
    task.updated_at = now;
    next.task = task;
  } else if (actor === "adapt") {
    const adapt: TaskStateAdaptLayer = { ...(next.adapt ?? {}) };
    if (accepted.bottlenecks !== undefined) adapt.bottlenecks = accepted.bottlenecks;
    if (accepted.tried !== undefined) adapt.tried = accepted.tried;
    if (accepted.observations !== undefined) adapt.observations = accepted.observations;
    adapt.updated_at = now;
    next.adapt = adapt;
  } else {
    if (accepted.best !== undefined) next.best = { ...(next.best ?? {}), ...accepted.best };
    if (accepted.last_receipt !== undefined) next.last_receipt = { ...accepted.last_receipt };
  }
  next.updated_by = actor;
  next.updated_at = now;
  if (typeof unit === "number" && unit > 0) next.unit = unit;
  return next;
}

/** Flat read-only projection for rendering and dossiers. */
export function taskStateView(state: TaskState): TaskStateView {
  const view: TaskStateView = {};
  if (state.unit !== undefined) view.unit = state.unit;
  if (state.updated_by !== undefined) view.updated_by = state.updated_by;
  if (state.updated_at !== undefined) view.updated_at = state.updated_at;
  if (state.best) view.best = { ...state.best };
  if (state.last_receipt) view.last_receipt = { ...state.last_receipt };
  const task = state.task ?? {};
  if (task.hypothesis !== undefined) view.hypothesis = task.hypothesis;
  if (task.next_step !== undefined) view.next_step = task.next_step;
  if (task.working_set !== undefined) view.working_set = [...task.working_set];
  if (task.active_proposal !== undefined) view.active_proposal = task.active_proposal;
  if (task.stale_after_unit !== undefined) view.stale_after_unit = task.stale_after_unit;
  if (task.unit !== undefined) view.task_unit = task.unit;
  if (task.last_orient !== undefined) view.last_orient = { ...task.last_orient };
  if (task.updated_at !== undefined) view.task_updated_at = task.updated_at;
  const adapt = state.adapt ?? {};
  if (adapt.bottlenecks !== undefined) view.bottlenecks = adapt.bottlenecks.map(item => ({ ...item }));
  if (adapt.tried !== undefined) view.tried = adapt.tried.map(item => ({ ...item }));
  if (adapt.observations !== undefined) view.observations = [...adapt.observations];
  if (adapt.updated_at !== undefined) view.adapt_updated_at = adapt.updated_at;
  return view;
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

const signalFacts = (summary: Record<string, unknown>): string[] => {
  const facts: string[] = [];
  const add = (label: string, value: unknown) => {
    if (value !== undefined && value !== null && value !== "") facts.push(`${label}=${typeof value === "object" ? JSON.stringify(value) : String(value)}`);
  };
  add("best", summary.best_score);
  add("last", summary.last_score);
  if (typeof summary.delta_vs_best === "number" && Number.isFinite(summary.delta_vs_best)) add("delta_vs_best", summary.delta_vs_best);
  if (summary.comparable === false) add("comparable", false);
  if (summary.latest_is_best === true) add("latest_is_best", true);
  if (summary.best_ref !== undefined) add("best_ref", summary.best_ref);
  if (summary.best_scope !== undefined) add("best_scope", summary.best_scope);
  add("delta_vs_parent", summary.last_delta_vs_parent);
  add("no_progress_streak", summary.no_progress_streak);
  add("small_positive_gain_streak", summary.small_positive_gain_streak);
  add("plateau", summary.plateau_active);
  add("duplicates_recent", summary.duplicates_recent);
  add("invalids_recent", summary.invalids_recent);
  if (summary.grounding && typeof summary.grounding === "object" && typeof (summary.grounding as Record<string, unknown>).summary === "string") {
    add("grounding", (summary.grounding as Record<string, unknown>).summary);
  }
  add("local_ok_official_failed", summary.local_ok_official_failed);
  add("recent_scores", summary.recent_scores);
  add("recent_deltas", summary.recent_deltas);
  add("latest_breakdown", summary.latest_breakdown);
  add("best_breakdown", summary.best_breakdown);
  if (typeof summary.breakdown_delta === "string" && summary.breakdown_delta) add("breakdown_delta", summary.breakdown_delta);
  else if (Array.isArray(summary.breakdown_delta) && summary.breakdown_delta.length) add("breakdown_delta", summary.breakdown_delta);
  else if (summary.breakdown_delta && typeof summary.breakdown_delta === "object" && Object.keys(summary.breakdown_delta).length) add("breakdown_delta", summary.breakdown_delta);
  return facts;
};

export function renderSignalSummary(summary: Record<string, unknown>): string {
  const facts = signalFacts(summary);
  return facts.length ? `[Task Signals] ${facts.join("; ")}`.slice(0, 1100) : "";
}

export type ActiveExperimentView = {
  id: string;
  proposal_id?: string;
  age?: number;
  ttl?: number;
  hypothesis: string;
  test: string;
  expected: string;
  falsifier?: string;
};

const renderProposalLine = (proposal: TaskProposal): string => {
  const parts = [`[Proposal ${proposal.id}] status=${proposal.status}`,
    `hypothesis: ${clip(proposal.hypothesis, 140)}`,
    `test: ${clip(proposal.test, 160)}`,
    `expected: ${clip(proposal.expected, 120)}`];
  if (proposal.falsifier) parts.push(`falsifier: ${clip(proposal.falsifier, 100)}`);
  if (proposal.recommended_components?.length) parts.push(`recommended_components: ${proposal.recommended_components.join(", ")}`);
  if (proposal.outcome) parts.push(`outcome=${proposal.outcome}`);
  if (proposal.hypothesis_status) parts.push(`hypothesis_status=${proposal.hypothesis_status}`);
  if (proposal.reason) parts.push(`reason=${clip(proposal.reason, 100)}`);
  if (proposal.linked_submissions?.length) parts.push(`linked_submissions=${proposal.linked_submissions.map(item => item.action_id).join(",")}`);
  return parts.join("; ");
};

/** One bounded TASK-side projection: facts/signals, TASK commitment, ADAPT bottlenecks,
 *  active experiment, proposals and recent experiment outcomes. */
export function renderSharedTaskStateBlock(
  state: TaskState,
  proposals: TaskProposal[],
  opts: {
    currentUnit?: number;
    activeExperiment?: ActiveExperimentView;
    experimentOutcomeLines?: string[];
    signalSummary?: Record<string, unknown>;
    charLimit?: number;
  } = {},
): string {
  const lines: string[] = [];
  const view = taskStateView(state);
  const facts = opts.signalSummary ? signalFacts(opts.signalSummary) : [];
  const active = activeProposals(proposals);
  const activeIds = new Set(active.map(item => item.id));
  const recentlySettled = proposals
    .filter(item => !activeIds.has(item.id) && ["evaluated", "expired", "rejected", "superseded"].includes(item.status))
    .slice(-3);
  const hasContent = Object.keys(view).length > 0 || proposals.length > 0 || Boolean(opts.activeExperiment)
    || (opts.experimentOutcomeLines?.length ?? 0) > 0 || facts.length > 0;
  if (!hasContent) return "";
  lines.push("[Shared Task State]");
  lines.push("owners: TASK owns hypothesis/next_step/working_set/active_proposal (update_task_state); ADAPT owns bottlenecks/observations/tried (update_task_state during ADAPT); host owns best/last_receipt facts from official receipts. ADAPT proposes, TASK decides with respond_proposal.");
  if (facts.length) lines.push(`facts: ${facts.join("; ")}`.slice(0, 900));
  const taskParts: string[] = [];
  if (view.hypothesis) taskParts.push(`hypothesis: ${clip(view.hypothesis, 200)}`);
  if (view.next_step) taskParts.push(`next_step: ${clip(view.next_step, 200)}`);
  if (view.working_set?.length) taskParts.push(`working_set: ${view.working_set.join(", ")}`);
  if (view.active_proposal) {
    const match = proposals.find(item => item.id === view.active_proposal);
    taskParts.push(`active_proposal: ${view.active_proposal}${match ? ` (${match.status})` : ""}`);
  }
  if (taskParts.length) lines.push(`task: ${taskParts.join("; ")}`);
  const adaptParts: string[] = [];
  for (const item of (view.bottlenecks ?? []).slice(0, 3)) {
    adaptParts.push(`bottleneck${item.id ? ` ${item.id}` : ""}: ${clip(item.statement, 160)}${item.confidence ? ` [${item.confidence}]` : ""}${item.evidence_refs?.length ? ` (${item.evidence_refs.join(",")})` : ""}`);
  }
  for (const item of (view.tried ?? []).slice(-3)) {
    adaptParts.push(`tried: ${clip(item.strategy, 100)}${item.outcome ? ` -> ${clip(item.outcome, 80)}` : ""}`);
  }
  for (const item of (view.observations ?? []).slice(-3)) {
    adaptParts.push(`observation: ${clip(item, 140)}`);
  }
  if (adaptParts.length) lines.push(`adapt: ${adaptParts.join("; ")}`.slice(0, 700));
  if (opts.activeExperiment) {
    const exp = opts.activeExperiment;
    const attempt = (typeof exp.age === "number" ? exp.age : 0) + 1;
    lines.push(`active_experiment: ${exp.id} (proposal ${exp.proposal_id ?? "?"}, attempt ${attempt}/${exp.ttl ?? "?"}): hypothesis: ${clip(exp.hypothesis, 140)}; test: ${clip(exp.test, 160)}; expected: ${clip(exp.expected, 120)}${exp.falsifier ? `; falsifier: ${clip(exp.falsifier, 100)}` : ""}`);
    lines.push("the next submission is linked to this accepted experiment; only its settled receipt evaluates the proposal");
  }
  for (const proposal of active) {
    lines.push(renderProposalLine(proposal));
    if (proposal.status === "proposed" || proposal.status === "deferred") {
      lines.push(`respond with respond_proposal(id="${proposal.id}", decision="accept"|"reject"|"defer", reason=...)`);
    }
  }
  for (const proposal of recentlySettled) {
    lines.push(renderProposalLine(proposal));
  }
  if (opts.experimentOutcomeLines?.length) {
    lines.push("recent_experiments:");
    for (const line of opts.experimentOutcomeLines) lines.push(line);
  }
  const taskUnit = view.task_unit ?? view.unit;
  if (typeof view.stale_after_unit === "number" && typeof taskUnit === "number"
    && opts.currentUnit !== undefined && opts.currentUnit - taskUnit >= view.stale_after_unit) {
    lines.push(`state stale: TASK state last updated at unit ${taskUnit}; review/update before continuing`);
  }
  const text = lines.join("\n");
  const limit = opts.charLimit ?? 1800;
  return text.length <= limit ? text : `${text.slice(0, Math.max(0, limit - 3))}...`;
}

/** Backward-compatible wrapper for callers of the old single-block renderer. */
export function renderTaskStateBlock(
  state: TaskState,
  proposals: TaskProposal[],
  opts: { currentUnit?: number; charLimit?: number } = {},
): string {
  return renderSharedTaskStateBlock(state, proposals, opts);
}

export type ProposalFunnel = {
  counts: {
    created: number;
    proposed: number;
    deferred: number;
    accepted: number;
    rejected: number;
    evaluated: number;
    expired: number;
    superseded: number;
  };
  responded: Array<{ id: string; actor?: string; decision?: string; reason?: string; sequence?: number }>;
  linked_submissions: Array<{ proposal_id: string; action_id?: string; call_id?: string; experiment_id?: string; sequence?: number }>;
  evaluated: Array<{ id: string; outcome?: string; hypothesis_status?: string; evidence_refs?: string[] }>;
  expired: Array<{ id: string; reason?: string }>;
};

export function summarizeProposalFunnel(
  proposals: TaskProposal[],
  processEvents: Array<Record<string, any>> = [],
): ProposalFunnel {
  const counts = { created: proposals.length, proposed: 0, deferred: 0, accepted: 0, rejected: 0, evaluated: 0, expired: 0, superseded: 0 };
  for (const proposal of proposals) {
    if (proposal.status in counts) counts[proposal.status as keyof typeof counts]++;
  }
  const events = processEvents.filter(event => typeof event?.type === "string" && event.type.startsWith("proposal_"));
  const responded = events.filter(event => event.type === "proposal_responded" || event.type === "proposal_response")
    .map(event => ({
      id: String(event.id ?? ""),
      ...(typeof event.actor === "string" ? { actor: event.actor } : {}),
      ...(typeof event.decision === "string" ? { decision: event.decision } : {}),
      ...(typeof event.reason === "string" ? { reason: clip(event.reason, 120) } : {}),
      ...(typeof event.sequence === "number" ? { sequence: event.sequence } : {}),
    }));
  const linked_submissions = events.filter(event => event.type === "proposal_linked_submission")
    .map(event => ({
      proposal_id: String(event.proposal_id ?? event.id ?? ""),
      ...(typeof event.action_id === "string" ? { action_id: event.action_id } : {}),
      ...(typeof event.call_id === "string" ? { call_id: event.call_id } : {}),
      ...(typeof event.experiment_id === "string" ? { experiment_id: event.experiment_id } : {}),
      ...(typeof event.sequence === "number" ? { sequence: event.sequence } : {}),
    }));
  return {
    counts,
    responded,
    linked_submissions,
    evaluated: proposals.filter(item => item.status === "evaluated").map(item => ({
      id: item.id,
      ...(item.outcome ? { outcome: item.outcome } : {}),
      ...(item.hypothesis_status ? { hypothesis_status: item.hypothesis_status } : {}),
      ...(item.evidence_refs?.length ? { evidence_refs: item.evidence_refs } : {}),
    })),
    expired: proposals.filter(item => item.status === "expired").map(item => ({
      id: item.id,
      ...(item.reason ? { reason: item.reason } : {}),
    })),
  };
}

export type OrientTrigger = "pending_proposal" | "active_experiment" | "stale_state" | "no_progress_signal";

export function orientTriggers(
  state: TaskState,
  proposals: TaskProposal[],
  opts: { currentUnit?: number; signalSummary?: Record<string, unknown>; activeExperiment?: boolean } = {},
): OrientTrigger[] {
  const triggers: OrientTrigger[] = [];
  if (proposals.some(item => item.status === "proposed" || item.status === "deferred")) triggers.push("pending_proposal");
  if (proposals.some(item => item.status === "accepted") || opts.activeExperiment) triggers.push("active_experiment");
  const view = taskStateView(state);
  const taskUnit = view.task_unit ?? view.unit;
  if (typeof view.stale_after_unit === "number" && typeof taskUnit === "number"
    && opts.currentUnit !== undefined && opts.currentUnit - taskUnit >= view.stale_after_unit) triggers.push("stale_state");
  const summary = opts.signalSummary ?? {};
  const noProgress = typeof summary.no_progress_streak === "number" && summary.no_progress_streak > 0;
  const duplicates = typeof summary.duplicates_recent === "number" && summary.duplicates_recent > 0;
  const plateau = summary.plateau_active === true;
  if (noProgress || duplicates || plateau) triggers.push("no_progress_signal");
  return triggers;
}

export type BriefComponent = {
  ref: string;
  call: string;
  purpose: string;
  status?: string;
};

/** One bounded Decision Brief for TASK's user-side input at a triggered unit boundary. */
export function renderDecisionBrief(input: {
  triggers: OrientTrigger[];
  signalSummary?: Record<string, unknown>;
  state: TaskState;
  proposals: TaskProposal[];
  activeExperiment?: ActiveExperimentView;
  recentOrient?: TaskOrientRecord;
  components?: BriefComponent[];
  charLimit?: number;
}): string {
  const lines: string[] = [];
  const { state, proposals } = input;
  const view = taskStateView(state);
  const briefKeys = ["best", "last", "delta_vs_best", "comparable", "latest_is_best", "best_ref", "delta_vs_parent", "no_progress_streak", "small_positive_gain_streak",
    "plateau", "duplicates_recent", "invalids_recent", "local_ok_official_failed", "grounding", "recent_scores"];
  const facts = input.signalSummary ? signalFacts(input.signalSummary).filter(fact => briefKeys.includes(fact.split("=")[0])) : [];
  const pending = proposals.filter(item => item.status === "proposed" || item.status === "deferred");
  const accepted = proposals.filter(item => item.status === "accepted");
  lines.push(`[Decision Brief] triggers=${input.triggers.join(",")}`);
  lines.push("(decision-point view of the same state as [Shared Task State]; orientation is optional — continue, accept, reject, defer, or probe are all valid. Use orient_next_step to record a decision, or just act.)");
  if (facts.length) lines.push(`objective facts: ${facts.join("; ")}`.slice(0, 500));
  const commitment: string[] = [];
  if (view.hypothesis) commitment.push(`hypothesis: ${clip(view.hypothesis, 180)}`);
  if (view.next_step) commitment.push(`next_step: ${clip(view.next_step, 180)}`);
  if (view.working_set?.length) commitment.push(`working_set: ${view.working_set.join(", ")}`);
  if (view.active_proposal) commitment.push(`active_proposal: ${view.active_proposal}`);
  lines.push(`TASK commitment: ${commitment.length ? commitment.join("; ") : "(none recorded)"}`);
  const adaptLines: string[] = [];
  for (const item of (view.bottlenecks ?? []).slice(0, 2)) {
    adaptLines.push(`bottleneck${item.id ? ` ${item.id}` : ""}: ${clip(item.statement, 140)}${item.confidence ? ` [${item.confidence}]` : ""}${item.evidence_refs?.length ? ` (${item.evidence_refs.join(",")})` : ""}`);
  }
  for (const item of (view.observations ?? []).slice(-2)) adaptLines.push(`observation: ${clip(item, 120)}`);
  if (adaptLines.length) lines.push(`ADAPT view: ${adaptLines.join("; ")}`.slice(0, 500));
  if (input.activeExperiment) {
    const exp = input.activeExperiment;
    const attempt = (typeof exp.age === "number" ? exp.age : 0) + 1;
    lines.push(`current experiment: ${exp.id} (proposal ${exp.proposal_id ?? "?"}, attempt ${attempt}/${exp.ttl ?? "?"}) — ${clip(exp.test, 160)}; hypothesis: ${clip(exp.hypothesis, 120)}; expected: ${clip(exp.expected, 100)}${exp.falsifier ? `; falsifier: ${clip(exp.falsifier, 80)}` : ""}; the next submission is linked to this experiment`);
  }
  for (const proposal of pending.slice(-2)) {
    lines.push(`pending proposal ${proposal.id} [${proposal.status}]${proposal.recommended_components?.length ? ` recommended_components: ${proposal.recommended_components.join(", ")}` : ""}: hypothesis: ${clip(proposal.hypothesis, 120)}; test: ${clip(proposal.test, 140)}; expected: ${clip(proposal.expected, 100)}${proposal.falsifier ? `; falsifier: ${clip(proposal.falsifier, 80)}` : ""}`);
    lines.push(`  decide with respond_proposal(id="${proposal.id}", decision="accept"|"reject"|"defer", reason=...) or orient_next_step(decision=...)`);
  }
  for (const proposal of accepted.slice(-2)) {
    lines.push(`accepted proposal ${proposal.id}: ${clip(proposal.test, 140)} (awaiting its linked submission receipt)`);
  }
  if (input.components?.length) {
    lines.push("relevant resources:");
    for (const component of input.components.slice(0, 6)) {
      lines.push(`- ${component.ref}${component.status && component.status !== "active" ? ` [${component.status}]` : ""} — ${clip(component.purpose, 90)}; call: ${clip(component.call, 120)}`);
    }
  }
  if (input.recentOrient) {
    lines.push(`last orient decision: ${input.recentOrient.decision}${input.recentOrient.reason ? ` — ${clip(input.recentOrient.reason, 100)}` : ""}${input.recentOrient.proposal_id ? ` (proposal ${input.recentOrient.proposal_id})` : ""}${input.recentOrient.unit !== undefined ? ` at unit ${input.recentOrient.unit}` : ""}`);
  }
  const text = lines.join("\n");
  const limit = input.charLimit ?? 1400;
  return text.length <= limit ? text : `${text.slice(0, Math.max(0, limit - 3))}...`;
}
