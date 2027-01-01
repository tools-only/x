import { existsSync, readFileSync, writeFileSync } from "node:fs";
import type { Json } from "./workflow_abi.ts";

export type TaskBottleneck = {
  id?: string;
  statement: string;
  evidence_refs?: string[];
  /** Host-derived from evidence_refs; never accepted from agent self-report. */
  basis?: string;
};

export type TaskClaimHistoryEntry = {
  text: string;
  status: "superseded" | "contradicted" | string;
  unit?: number;
  at?: string;
};

export type TaskProbeResult = {
  seq?: number;
  tool?: string;
  reason?: string;
  ref?: string;
  at?: string;
};

export type EvidenceBasisResolver = (refs: string[] | undefined, actor: TaskStateActor) => { basis: string; label: string };

export type CertificateStatusView = {
  status: string;
  verified?: boolean;
  target?: string;
  scope?: string;
  source?: string;
};

export type TaskTried = {
  strategy: string;
  outcome?: string;
  evidence_refs?: string[];
  /** Host-derived from evidence_refs; never accepted from agent self-report. */
  basis?: string;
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
  hypothesis_history?: TaskClaimHistoryEntry[];
  next_step?: string;
  working_set?: string[];
  active_proposal?: string;
  stale_after_unit?: number;
  unit?: number;
  last_orient?: TaskOrientRecord;
  probe_result?: TaskProbeResult;
  updated_at?: string;
};

export type TaskStateAdaptLayer = {
  bottlenecks?: TaskBottleneck[];
  bottleneck_history?: TaskClaimHistoryEntry[];
  tried?: TaskTried[];
  /** Strategies displaced by a later `tried` overwrite, with their outcome — the record of what did
   *  not work. Reached on demand through `ctx.task_state()`, which reads this file directly, so it
   *  is deliberately absent from `TaskStateView`: the ADAPT dossier spreads that view verbatim and
   *  would spend its budget on a history nobody asked for. */
  tried_history?: TaskClaimHistoryEntry[];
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
  /** Outer workflow code's own memory, written only by `ctx.remember` and stored uninterpreted. The
   *  inner agent reaches it through `ctx.task_state()`, which reads this file directly, so it is
   *  deliberately absent from `TaskStateView` and from every rendered block (see `tried_history`). */
  policy_state?: Json;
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
  last_orient?: TaskOrientRecord;
  probe_result?: TaskProbeResult;
  policy_state?: Json;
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
  hypothesis_history?: TaskClaimHistoryEntry[];
  next_step?: string;
  working_set?: string[];
  active_proposal?: string;
  stale_after_unit?: number;
  task_unit?: number;
  last_orient?: TaskOrientRecord;
  probe_result?: TaskProbeResult;
  task_updated_at?: string;
  bottlenecks?: TaskBottleneck[];
  bottleneck_history?: TaskClaimHistoryEntry[];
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
  certificate_ref?: string;
  search_result?: {
    result: string;
    attempts?: number;
    budget?: unknown;
    seeds?: unknown;
    scope?: string;
  };
  proof?: string;
  exhaustive?: boolean;
  budget?: unknown;
  proof_target?: string;
  proof_scope?: string;
  measures?: unknown;
  measures_summary?: string;
  linked_submissions?: Array<{ action_id: string; call_id?: string; sequence?: number }>;
  evidence_refs?: string[];
  track?: string;
  created_at?: string;
  evaluated_at?: string;
  expired_at?: string;
  superseded_by?: string;
  updated_at: string;
};

export const TASK_OWNED_FIELDS = ["hypothesis", "next_step", "working_set", "active_proposal", "stale_after_unit", "last_orient", "probe_result"] as const;
export const ADAPT_OWNED_FIELDS = ["bottlenecks", "tried", "observations"] as const;
export const HOST_OWNED_FIELDS = ["best", "last_receipt", "policy_state"] as const;
/** Written by whichever of TASK/ADAPT is active, never by the host. The field stays physically in the
 *  adapt layer, so every reader, view and dossier projection is unchanged. */
export const SHARED_OWNED_FIELDS = ["tried"] as const;

/** UTF-8 bytes of the compact JSON. Room for counters and short notes, not for a transcript. */
export const POLICY_STATE_MAX_BYTES = 4096;

/** Structural check only; what the value means is the program's business. An oversize value is
 *  refused rather than cut, because cut JSON no longer parses and the program would believe it
 *  stored something it did not. */
export function policyStateError(value: unknown): string | undefined {
  // An object, because that is what recall() promises to hand back; letting an array or a scalar
  // through would make that signature a lie the next entrypoint discovers.
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return "policy state must be a JSON object, as recall() returns; the previous value is kept";
  }
  let serialized: string | undefined;
  try { serialized = JSON.stringify(value); } catch { /* reported below */ }
  if (serialized === undefined) return "policy state is not JSON-serialisable; the previous value is kept";
  const bytes = Buffer.byteLength(serialized, "utf8");
  return bytes > POLICY_STATE_MAX_BYTES
    ? `policy state is ${bytes} bytes, over the ${POLICY_STATE_MAX_BYTES}-byte limit; the previous value is kept`
    : undefined;
}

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
    }));

const normalizeClaimHistory = (value: unknown): TaskClaimHistoryEntry[] =>
  (Array.isArray(value) ? value : [])
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object" && !Array.isArray(item)))
    .filter(item => typeof item.text === "string" && item.text.trim())
    .slice(-6)
    .map(item => ({
      text: clip(item.text, 240),
      status: typeof item.status === "string" && item.status.trim() ? clip(item.status, 24) : "superseded",
      ...(typeof item.unit === "number" && Number.isFinite(item.unit) ? { unit: Math.floor(item.unit) } : {}),
      ...(typeof item.at === "string" ? { at: item.at } : {}),
    }));

const normalizeProbeResult = (value: unknown): TaskProbeResult | undefined => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const probe: TaskProbeResult = {};
  if (typeof raw.seq === "number" && Number.isFinite(raw.seq)) probe.seq = Math.floor(raw.seq);
  if (typeof raw.tool === "string" && raw.tool.trim()) probe.tool = clip(raw.tool, 60);
  if (typeof raw.reason === "string" && raw.reason.trim()) probe.reason = clip(raw.reason, 200);
  if (typeof raw.ref === "string" && raw.ref.trim()) probe.ref = clip(raw.ref, 80);
  if (typeof raw.at === "string") probe.at = raw.at;
  return Object.keys(probe).length ? probe : undefined;
};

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
  if (obj.policy_state !== undefined) state.policy_state = obj.policy_state as Json;

  const taskSrc = obj.task && typeof obj.task === "object" && !Array.isArray(obj.task) ? obj.task : obj;
  const adaptSrc = obj.adapt && typeof obj.adapt === "object" && !Array.isArray(obj.adapt) ? obj.adapt : obj;
  const task: TaskStateTaskLayer = {};
  if (typeof taskSrc.hypothesis === "string" && taskSrc.hypothesis.trim()) task.hypothesis = clip(taskSrc.hypothesis, 240);
  const hypothesisHistory = normalizeClaimHistory(taskSrc.hypothesis_history);
  if (hypothesisHistory.length) task.hypothesis_history = hypothesisHistory;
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
  const probeResult = normalizeProbeResult(taskSrc.probe_result);
  if (probeResult) task.probe_result = probeResult;
  if (Object.keys(task).length) state.task = task;

  const adapt: TaskStateAdaptLayer = {};
  const bottlenecks = normalizeBottlenecks(adaptSrc.bottlenecks);
  if (Array.isArray(adaptSrc.bottlenecks)) adapt.bottlenecks = bottlenecks;
  const bottleneckHistory = normalizeClaimHistory(adaptSrc.bottleneck_history);
  if (bottleneckHistory.length) adapt.bottleneck_history = bottleneckHistory;
  const tried = normalizeTried(adaptSrc.tried);
  if (Array.isArray(adaptSrc.tried)) adapt.tried = tried;
  const triedHistory = normalizeClaimHistory(adaptSrc.tried_history);
  if (triedHistory.length) adapt.tried_history = triedHistory;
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
  if (raw.policy_state !== undefined) patch.policy_state = raw.policy_state as Json;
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
    ? [...TASK_OWNED_FIELDS, ...SHARED_OWNED_FIELDS]
    : actor === "adapt" ? [...ADAPT_OWNED_FIELDS, ...SHARED_OWNED_FIELDS] : HOST_OWNED_FIELDS;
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
  const pushHistory = (list: TaskClaimHistoryEntry[] | undefined, entry: TaskClaimHistoryEntry): TaskClaimHistoryEntry[] =>
    [...(list ?? []), entry].slice(-6);
  const now = new Date().toISOString();
  const atUnit = typeof unit === "number" && unit > 0 ? { unit } : {};
  /** `tried` is shared: TASK and ADAPT both write it, and it lands in the adapt layer either way. */
  const applyTried = (entries: TaskTried[]) => {
    const adapt: TaskStateAdaptLayer = { ...(next.adapt ?? {}) };
    const same = (left: TaskTried, right: TaskTried) =>
      left.outcome && right.outcome
        ? left.strategy === right.strategy && left.outcome === right.outcome
        : left.strategy === right.strategy;
    for (const prior of adapt.tried ?? []) {
      if (entries.some(item => same(prior, item))) continue;
      adapt.tried_history = pushHistory(adapt.tried_history, {
        text: prior.outcome ? `${prior.strategy} -> ${prior.outcome}` : prior.strategy,
        status: "superseded", ...atUnit, at: now,
      });
    }
    adapt.tried = entries;
    adapt.updated_at = now;
    next.adapt = adapt;
  };
  if (actor === "task") {
    const task: TaskStateTaskLayer = { ...(next.task ?? {}) };
    if (accepted.hypothesis !== undefined) {
      if (task.hypothesis && task.hypothesis !== accepted.hypothesis) {
        task.hypothesis_history = pushHistory(task.hypothesis_history, { text: task.hypothesis, status: "superseded", ...atUnit, at: now });
      }
      task.hypothesis = accepted.hypothesis;
    }
    if (accepted.next_step !== undefined) task.next_step = accepted.next_step;
    if (accepted.working_set !== undefined) task.working_set = accepted.working_set;
    if (accepted.active_proposal !== undefined) {
      if (accepted.active_proposal === "") delete task.active_proposal;
      else task.active_proposal = accepted.active_proposal;
    }
    if (accepted.stale_after_unit !== undefined) task.stale_after_unit = accepted.stale_after_unit;
    if (accepted.last_orient !== undefined) task.last_orient = { ...accepted.last_orient };
    if (accepted.probe_result !== undefined) task.probe_result = { ...accepted.probe_result };
    if (typeof unit === "number" && unit > 0) task.unit = unit;
    task.updated_at = now;
    next.task = task;
  } else if (actor === "adapt") {
    const adapt: TaskStateAdaptLayer = { ...(next.adapt ?? {}) };
    if (accepted.bottlenecks !== undefined) {
      const old = adapt.bottlenecks ?? [];
      const same = (left: TaskBottleneck, right: TaskBottleneck) =>
        left.id && right.id ? left.id === right.id && left.statement === right.statement : left.statement === right.statement;
      for (const prior of old) {
        if (accepted.bottlenecks.some(item => same(prior, item))) continue;
        adapt.bottleneck_history = pushHistory(adapt.bottleneck_history, { text: prior.statement, status: "superseded", ...atUnit, at: now });
      }
      adapt.bottlenecks = accepted.bottlenecks;
    }
    if (accepted.observations !== undefined) adapt.observations = accepted.observations;
    adapt.updated_at = now;
    next.adapt = adapt;
  } else {
    if (accepted.best !== undefined) next.best = { ...(next.best ?? {}), ...accepted.best };
    if (accepted.last_receipt !== undefined) next.last_receipt = { ...accepted.last_receipt };
    if (accepted.policy_state !== undefined) next.policy_state = accepted.policy_state;
    // The stamps below are projected into the dossier and say who last touched the shared facts; the
    // outer program saving its own notes is neither.
    if (acceptedFields.every(field => field === "policy_state")) return next;
  }
  if (accepted.tried !== undefined) applyTried(accepted.tried);
  next.updated_by = actor;
  next.updated_at = now;
  if (typeof unit === "number" && unit > 0) next.unit = unit;
  return next;
}

/** Flat read-only projection for rendering and dossiers. With a resolver, bottleneck/tried
 *  entries carry the host-derived basis from their evidence_refs (never self-reported). */
export function taskStateView(
  state: TaskState,
  opts: { resolveBasis?: EvidenceBasisResolver } = {},
): TaskStateView {
  const view: TaskStateView = {};
  if (state.unit !== undefined) view.unit = state.unit;
  if (state.updated_by !== undefined) view.updated_by = state.updated_by;
  if (state.updated_at !== undefined) view.updated_at = state.updated_at;
  if (state.best) view.best = { ...state.best };
  if (state.last_receipt) view.last_receipt = { ...state.last_receipt };
  const task = state.task ?? {};
  if (task.hypothesis !== undefined) view.hypothesis = task.hypothesis;
  if (task.hypothesis_history?.length) view.hypothesis_history = task.hypothesis_history.map(item => ({ ...item }));
  if (task.next_step !== undefined) view.next_step = task.next_step;
  if (task.working_set !== undefined) view.working_set = [...task.working_set];
  if (task.active_proposal !== undefined) view.active_proposal = task.active_proposal;
  if (task.stale_after_unit !== undefined) view.stale_after_unit = task.stale_after_unit;
  if (task.unit !== undefined) view.task_unit = task.unit;
  if (task.last_orient !== undefined) view.last_orient = { ...task.last_orient };
  if (task.probe_result !== undefined) view.probe_result = { ...task.probe_result };
  if (task.updated_at !== undefined) view.task_updated_at = task.updated_at;
  const adapt = state.adapt ?? {};
  if (adapt.bottlenecks !== undefined) {
    view.bottlenecks = adapt.bottlenecks.map(item => ({
      ...item,
      ...(opts.resolveBasis ? { basis: opts.resolveBasis(item.evidence_refs, "adapt").basis } : {}),
    }));
  }
  if (adapt.bottleneck_history?.length) view.bottleneck_history = adapt.bottleneck_history.map(item => ({ ...item }));
  if (adapt.tried !== undefined) {
    view.tried = adapt.tried.map(item => ({
      ...item,
      ...(opts.resolveBasis ? { basis: opts.resolveBasis(item.evidence_refs, "adapt").basis } : {}),
    }));
  }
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
  add("previous_best", summary.previous_best_score);
  add("score_progress", summary.score_progress);
  add("no_progress_streak", summary.no_progress_streak);
  add("small_positive_gain_streak", summary.small_positive_gain_streak);
  add("plateau", summary.plateau_active);
  add("duplicates_recent", summary.duplicates_recent);
  add("invalids_recent", summary.invalids_recent);
  if (typeof summary.grounding === "object" && summary.grounding !== null
    && typeof (summary.grounding as Record<string, unknown>).summary === "string") {
    add("grounding", (summary.grounding as Record<string, unknown>).summary);
  }
  if (typeof summary.measures_summary === "string" && summary.measures_summary) add("measures", summary.measures_summary);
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

const actorWord = (actor: TaskStateActor): string => actor === "task" ? "task" : actor === "adapt" ? "adapt" : "host";

const basisFor = (
  refs: string[] | undefined,
  actor: TaskStateActor,
  resolveBasis?: EvidenceBasisResolver,
): { basis: string; label: string } => {
  if (resolveBasis) return resolveBasis(refs, actor);
  const list = (refs ?? []).map(ref => String(ref).trim()).filter(Boolean);
  const probeRef = list.find(ref => /^(?:probe|local|local_probe|local_result)[:@]/i.test(ref));
  if (probeRef) {
    const labelRef = probeRef.startsWith("probe:") ? probeRef.slice("probe:".length) : probeRef;
    return { basis: "local_probe", label: `local_probe ${labelRef}` };
  }
  return { basis: `assertion (by ${actorWord(actor)})`, label: `${actorWord(actor)} assertion` };
};

const renderBottleneckLine = (
  item: TaskBottleneck,
  opts: { resolveBasis?: EvidenceBasisResolver } = {},
): string => {
  const resolved = basisFor(item.evidence_refs, "adapt", opts.resolveBasis);
  return `bottleneck${item.id ? ` ${item.id}` : ""} [${resolved.label}]: ${clip(item.statement, 160)}`;
};

const renderProposalLine = (
  proposal: TaskProposal,
  opts: { certificateStatus?: (ref: string) => CertificateStatusView } = {},
): string => {
  const parts = [`[Proposal ${proposal.id}] status=${proposal.status}`,
    `hypothesis: ${clip(proposal.hypothesis, 140)}`,
    `test: ${clip(proposal.test, 160)}`,
    `expected: ${clip(proposal.expected, 120)}`];
  if (proposal.falsifier) parts.push(`falsifier: ${clip(proposal.falsifier, 100)}`);
  if (proposal.recommended_components?.length) parts.push(`recommended_components: ${proposal.recommended_components.join(", ")}`);
  if (proposal.outcome || proposal.hypothesis_status) {
    const outcomeWord = proposal.outcome === "no_improvement" ? "no improvement"
      : proposal.outcome === "unscored" ? "unscored" : String(proposal.outcome ?? "unknown");
    const budgetPart = (proposal as { budget?: unknown }).budget !== undefined
      ? ` budget=${clip(JSON.stringify((proposal as { budget?: unknown }).budget), 40)}` : "";
    parts.push(`attempt result under scope=${proposal.scope ?? "unknown"}${budgetPart} vs ${proposal.comparator ?? "unknown"}: ${outcomeWord}; hypothesis ${proposal.hypothesis_status ?? "unverified"}`);
  }
  if (proposal.search_result) {
    const sr = proposal.search_result;
    const extras = [
      sr.attempts !== undefined ? `attempts=${sr.attempts}` : "",
      sr.budget !== undefined ? `budget=${clip(JSON.stringify(sr.budget), 40)}` : "",
      sr.seeds !== undefined ? `seeds=${clip(JSON.stringify(sr.seeds), 40)}` : "",
      sr.scope !== undefined ? `scope=${sr.scope}` : "",
    ].filter(Boolean);
    parts.push(`search_result=${sr.result}${extras.length ? `(${extras.join(",")})` : ""}`);
  }
  if (proposal.measures_summary) parts.push(`measures: ${clip(proposal.measures_summary, 280)}`);
  if (proposal.certificate_ref) {
    const cert = opts.certificateStatus?.(proposal.certificate_ref)
      ?? { status: "certificate artifact (unverified)", verified: false };
    if (cert.verified) {
      parts.push(`certificate=${proposal.certificate_ref} [verified bound target=${clip(cert.target ?? "unknown", 40)} scope=${clip(cert.scope ?? "unknown", 40)}]`);
      parts.push("proof=verified bound");
      parts.push("exhaustive=true");
    } else {
      parts.push(`certificate=${proposal.certificate_ref} [certificate artifact (unverified)]`);
      parts.push("proof=none");
      parts.push("exhaustive=false");
    }
  } else if (proposal.proof !== undefined) {
    const verifiedBound = proposal.proof === "verified_bound" && Boolean(proposal.proof_target) && Boolean(proposal.proof_scope);
    parts.push(`proof=${verifiedBound ? `verified bound (target=${proposal.proof_target}, scope=${proposal.proof_scope})` : "none"}`);
    parts.push(`exhaustive=${verifiedBound ? true : false}`);
  }
  if (proposal.reason) parts.push(`agent reason: ${clip(proposal.reason, 100)}`);
  if (proposal.linked_submissions?.length) parts.push(`linked_submissions=${proposal.linked_submissions.map(item => item.action_id).join(",")}`);
  return parts.join("; ");
};

// `tried_history` is deliberately absent: its call point is the on-demand SDK read `ctx.task_state()`,
// which reads the raw state file, so the agent can reach it the moment it is written without spending
// any of this block's char budget (AGENTS.md "no dangling artifacts").
const claimHistoryEntries = (view: TaskStateView) => [
  ...(view.hypothesis_history ?? []).map(item => ({ kind: "hypothesis", ...item })),
  ...(view.bottleneck_history ?? []).map(item => ({ kind: "bottleneck", ...item })),
];

/** Fit the block prefix into `budget`, keeping its strict line order, and state the cut as a fact.
 *  The count is resolved by iteration because the notice itself consumes budget. */
const fitTaskStatePrefix = (text: string, budget: number): string => {
  if (!text) return "";
  if (text.length <= budget) return text;
  const noticeFor = (omitted: number) => `block trimmed: ${omitted} chars of the earlier sections omitted`;
  let omitted = text.length;
  for (let pass = 0; pass < 4; pass += 1) {
    const notice = noticeFor(omitted);
    if (notice.length > budget) return "";
    const room = budget - notice.length - 1;
    const kept = room > 0 ? text.slice(0, room) : "";
    const nextOmitted = text.length - kept.length;
    if (nextOmitted === omitted) return kept ? `${kept}\n${notice}` : notice;
    omitted = nextOmitted;
  }
  const notice = noticeFor(omitted);
  return notice.length <= budget ? notice : "";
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
    resolveBasis?: EvidenceBasisResolver;
    certificateStatus?: (ref: string) => CertificateStatusView;
    charLimit?: number;
  } = {},
): string {
  // `lines` is the prefix (state the agent reads); `tail` is what asks the agent to act and must
  // survive the char limit intact — the prefix is trimmed for it, never the other way round.
  const lines: string[] = [];
  const tail: string[] = [];
  const view = taskStateView(state, opts.resolveBasis ? { resolveBasis: opts.resolveBasis } : {});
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
  lines.push("owners: TASK owns hypothesis/next_step/working_set/active_proposal (update_task_state); ADAPT owns bottlenecks/observations (update_task_state during ADAPT); tried is written by whichever of TASK/ADAPT is active; host owns best/last_receipt facts from official receipts. ADAPT proposes, TASK decides with respond_proposal.");
  if (facts.length) lines.push(`facts: ${facts.join("; ")}`.slice(0, 900));
  const taskParts: string[] = [];
  if (view.hypothesis) taskParts.push(`hypothesis: ${clip(view.hypothesis, 200)}`);
  if (view.next_step) taskParts.push(`next_step: ${clip(view.next_step, 200)}`);
  if (view.working_set?.length) taskParts.push(`working_set: ${view.working_set.join(", ")}`);
  if (view.active_proposal) {
    const match = proposals.find(item => item.id === view.active_proposal);
    taskParts.push(`active_proposal: ${view.active_proposal}${match ? ` (${match.status})` : ""}`);
  }
  if (view.probe_result) {
    const pr = view.probe_result;
    const probeRef = pr.ref ?? (pr.seq !== undefined ? `seq:${pr.seq}` : undefined);
    taskParts.push(`probe_result: ${[
      pr.tool ? `tool=${pr.tool}` : "local_probe",
      probeRef ? `[local_probe ${probeRef}]` : "[local_probe]",
      pr.reason ? `agent reason: ${clip(pr.reason, 100)}` : "",
    ].filter(Boolean).join(" ")}`);
  }
  if (taskParts.length) lines.push(`task: ${taskParts.join("; ")}`.slice(0, 700));
  const adaptParts: string[] = [];
  for (const item of (view.bottlenecks ?? []).slice(0, 3)) {
    adaptParts.push(renderBottleneckLine(item, opts));
  }
  for (const item of (view.tried ?? []).slice(-3)) {
    const resolved = basisFor(item.evidence_refs, "adapt", opts.resolveBasis);
    adaptParts.push(`tried [${resolved.label}]: ${clip(item.strategy, 100)}${item.outcome ? ` -> ${clip(item.outcome, 80)}` : ""}`);
  }
  for (const item of (view.observations ?? []).slice(-3)) {
    adaptParts.push(`observation [adapt assertion]: ${clip(item, 140)}`);
  }
  if (adaptParts.length) lines.push(`adapt: ${adaptParts.join("; ")}`.slice(0, 700));
  const history = claimHistoryEntries(view);
  if (history.length) {
    lines.push(`claim_history: ${history.map(item => `${item.kind} "${clip(item.text, 90)}" [${item.status}]`).join("; ")}`.slice(0, 400));
  }
  if (opts.activeExperiment) {
    const exp = opts.activeExperiment;
    const attempt = (typeof exp.age === "number" ? exp.age : 0) + 1;
    tail.push(`active_experiment: ${exp.id} (proposal ${exp.proposal_id ?? "?"}, attempt ${attempt}/${exp.ttl ?? "?"}): hypothesis: ${clip(exp.hypothesis, 140)}; test: ${clip(exp.test, 160)}; expected: ${clip(exp.expected, 120)}${exp.falsifier ? `; falsifier: ${clip(exp.falsifier, 100)}` : ""}`);
    tail.push("the next submission is linked to this accepted experiment; only its settled receipt evaluates the proposal");
  }
  for (const proposal of active) {
    tail.push(renderProposalLine(proposal, opts));
    if (proposal.status === "proposed" || proposal.status === "deferred") {
      tail.push(`respond with respond_proposal(id="${proposal.id}", decision="accept"|"reject"|"defer", reason=...)`);
    }
  }
  for (const proposal of recentlySettled) {
    tail.push(renderProposalLine(proposal, opts));
  }
  if (opts.experimentOutcomeLines?.length) {
    tail.push("recent_experiments:");
    for (const line of opts.experimentOutcomeLines) tail.push(line);
  }
  const taskUnit = view.task_unit ?? view.unit;
  if (typeof view.stale_after_unit === "number" && typeof taskUnit === "number"
    && opts.currentUnit !== undefined && opts.currentUnit - taskUnit >= view.stale_after_unit) {
    tail.push(`state stale: TASK state last updated at unit ${taskUnit}; review/update before continuing`);
  }
  const limit = opts.charLimit ?? 1800;
  const prefixText = lines.join("\n");
  const tailText = tail.join("\n");
  const whole = prefixText && tailText ? `${prefixText}\n${tailText}` : prefixText || tailText;
  if (whole.length <= limit) return whole;
  if (!tailText) return fitTaskStatePrefix(prefixText, limit);
  const fittedPrefix = fitTaskStatePrefix(prefixText, limit - tailText.length - 1);
  if (fittedPrefix) return `${fittedPrefix}\n${tailText}`;
  return tailText.length <= limit ? tailText : `${tailText.slice(0, Math.max(0, limit - 3))}...`;
}

/** Backward-compatible wrapper for callers of the old single-block renderer. */
export function renderTaskStateBlock(
  state: TaskState,
  proposals: TaskProposal[],
  opts: { currentUnit?: number; charLimit?: number; resolveBasis?: EvidenceBasisResolver; certificateStatus?: (ref: string) => CertificateStatusView } = {},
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
  resolveBasis?: EvidenceBasisResolver;
  certificateStatus?: (ref: string) => CertificateStatusView;
  charLimit?: number;
  /** false renders the objective layer only: the facts the host computed and the claims the agent and
   *  the review made themselves, without the trigger labels, the orientation instruction, the
   *  recommended components or the respond_proposal call-to-action. Those steer what to do next and
   *  stay behind the Starter Pack; the facts are a basic cognitive condition (V-1 / G-V1). */
  guidance?: boolean;
}): string {
  const lines: string[] = [];
  const { state, proposals } = input;
  const view = taskStateView(state, input.resolveBasis ? { resolveBasis: input.resolveBasis } : {});
  const briefKeys = ["best", "last", "delta_vs_best", "comparable", "latest_is_best", "best_ref", "delta_vs_parent", "no_progress_streak", "small_positive_gain_streak",
    "plateau", "duplicates_recent", "invalids_recent", "local_ok_official_failed", "grounding", "measures", "recent_scores"];
  const facts = input.signalSummary ? signalFacts(input.signalSummary).filter(fact => briefKeys.includes(fact.split("=")[0])) : [];
  const pending = proposals.filter(item => item.status === "proposed" || item.status === "deferred");
  const accepted = proposals.filter(item => item.status === "accepted");
  const guidance = input.guidance !== false;
  lines.push(guidance ? `[Decision Brief] triggers=${input.triggers.join(",")}` : "[Decision Brief]");
  if (guidance) lines.push("(decision-point view of the same state as [Shared Task State]; orientation is optional — continue, accept, reject, defer, or probe are all valid. Use orient_next_step to record a decision, or just act.)");
  if (facts.length) lines.push(`objective facts: ${facts.join("; ")}`.slice(0, 500));
  const commitment: string[] = [];
  if (view.hypothesis) commitment.push(`hypothesis: ${clip(view.hypothesis, 180)}`);
  if (view.next_step) commitment.push(`next_step: ${clip(view.next_step, 180)}`);
  if (view.working_set?.length) commitment.push(`working_set: ${view.working_set.join(", ")}`);
  if (view.active_proposal) commitment.push(`active_proposal: ${view.active_proposal}`);
  if (view.probe_result) {
    const pr = view.probe_result;
    const probeRef = pr.ref ?? (pr.seq !== undefined ? `seq:${pr.seq}` : undefined);
    commitment.push(`probe_result: ${pr.tool ? `tool=${pr.tool} ` : ""}[local_probe${probeRef ? ` ${probeRef}` : ""}]`);
  }
  lines.push(`TASK commitment: ${commitment.length ? commitment.join("; ") : "(none recorded)"}`);
  const adaptLines: string[] = [];
  for (const item of (view.bottlenecks ?? []).slice(0, 2)) {
    adaptLines.push(renderBottleneckLine(item, { resolveBasis: input.resolveBasis }));
  }
  for (const item of (view.observations ?? []).slice(-2)) adaptLines.push(`observation [adapt assertion]: ${clip(item, 120)}`);
  if (adaptLines.length) lines.push(`ADAPT view: ${adaptLines.join("; ")}`.slice(0, 500));
  const history = claimHistoryEntries(view);
  const contradictedClaims = history.filter(item => item.status === "contradicted");
  const staleMarker = input.triggers.includes("stale_state");
  if (history.length || contradictedClaims.length || staleMarker) {
    const openClaims: string[] = [];
    if (view.hypothesis) openClaims.push(`hypothesis: ${clip(view.hypothesis, 90)}`);
    for (const item of (view.bottlenecks ?? []).slice(0, 2)) openClaims.push(`bottleneck${item.id ? ` ${item.id}` : ""}: ${clip(item.statement, 70)}`);
    lines.push(`claims: open=${openClaims.length ? openClaims.join(" | ") : "(none)"}; contradictions=${contradictedClaims.length ? contradictedClaims.map(item => `${item.kind} "${clip(item.text, 60)}"`).join(" | ") : "none"}; stale=${staleMarker ? `yes${typeof view.stale_after_unit === "number" ? ` stale_after_unit=${view.stale_after_unit}` : ""}` : "no"}`);
    if (history.length) {
      lines.push(`claim_history: ${history.map(item => `${item.kind} "${clip(item.text, 70)}" [${item.status}]`).join("; ")}`.slice(0, 300));
    }
  }
  if (input.activeExperiment) {
    const exp = input.activeExperiment;
    const attempt = (typeof exp.age === "number" ? exp.age : 0) + 1;
    lines.push(`current experiment: ${exp.id} (proposal ${exp.proposal_id ?? "?"}, attempt ${attempt}/${exp.ttl ?? "?"}) — ${clip(exp.test, 160)}; hypothesis: ${clip(exp.hypothesis, 120)}; expected: ${clip(exp.expected, 100)}${exp.falsifier ? `; falsifier: ${clip(exp.falsifier, 80)}` : ""}; the next submission is linked to this experiment`);
  }
  for (const proposal of pending.slice(-2)) {
    // The proposal itself is the review's own output, like the ADAPT handoff; the recommended
    // components and the call-to-action are what steer, so only those two are withheld.
    lines.push(`pending proposal ${proposal.id} [${proposal.status}]${guidance && proposal.recommended_components?.length ? ` recommended_components: ${proposal.recommended_components.join(", ")}` : ""}: hypothesis: ${clip(proposal.hypothesis, 120)}; test: ${clip(proposal.test, 140)}; expected: ${clip(proposal.expected, 100)}${proposal.falsifier ? `; falsifier: ${clip(proposal.falsifier, 80)}` : ""}`);
    if (guidance) lines.push(`  decide with respond_proposal(id="${proposal.id}", decision="accept"|"reject"|"defer", reason=...) or orient_next_step(decision=...)`);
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
    lines.push(`last orient decision: ${input.recentOrient.decision}${input.recentOrient.reason ? `; agent reason: ${clip(input.recentOrient.reason, 100)}` : ""}${input.recentOrient.proposal_id ? ` (proposal ${input.recentOrient.proposal_id})` : ""}${input.recentOrient.unit !== undefined ? ` at unit ${input.recentOrient.unit}` : ""}`);
  }
  const text = lines.join("\n");
  const limit = input.charLimit ?? 1400;
  return text.length <= limit ? text : `${text.slice(0, Math.max(0, limit - 3))}...`;
}
