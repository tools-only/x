// Slice 3: dual-track compact ADAPT dossier projection (engineering_l1_l3 <= 8 KB, strategy_l4_l5 <= 6 KB).
// Pure projection helpers; no host state is mutated here. All facts come from the host snapshot.
import { readFileSync, statSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { defaultLayerForCarrier, type CarrierKind } from "../capability_model.ts";
import type { ComponentAttribution } from "./kernel_runtime.ts";

export type Track = "engineering_l1_l3" | "strategy_l4_l5";
export const COMPACT_DOSSIER_LIMITS: Record<Track, number> = { engineering_l1_l3: 36000, strategy_l4_l5: 34000 };

const ZERO_OMIT_KEYS = new Set(["repeated_ops", "failures", "failure_signatures", "local_ok_official_failed",
  "open_findings", "prior_strategy_trials", "refuted_directions"]);

/** Drop undefined/null/""/[]/{} (and zero values of known zero-omit counters). */
export function omitEmpty<T = unknown>(value: T, key?: string): T | undefined {
  if (value === null || value === undefined) return undefined;
  if (typeof value === "number") return key && ZERO_OMIT_KEYS.has(key) && value === 0 ? undefined : value;
  if (typeof value !== "object") return (value === "" ? undefined : value) as T | undefined;
  if (Array.isArray(value)) {
    const cleaned = value.map(item => omitEmpty(item)).filter(item => item !== undefined) as unknown[];
    return (cleaned.length ? cleaned : undefined) as T | undefined;
  }
  const cleaned: Record<string, unknown> = {};
  for (const [childKey, childValue] of Object.entries(value as Record<string, unknown>)) {
    const next = omitEmpty(childValue, childKey);
    if (next !== undefined) cleaned[childKey] = next;
  }
  return (Object.keys(cleaned).length ? cleaned : undefined) as T | undefined;
}

const clip = (value: unknown, max: number) => {
  const text = typeof value === "string" ? value : value === undefined || value === null ? "" : (() => { try { return JSON.stringify(value); } catch { return String(value); } })();
  return text.length > max ? `${text.slice(0, Math.max(0, max - 1))}…` : text;
};

export function buildComponentRegistry(input: {
  live: Array<Record<string, any>>;
  attribution: ComponentAttribution[];
  componentVersions: Array<Record<string, any>> | undefined;
  roleOf: (item: Record<string, any>) => unknown;
}): { components: Array<Record<string, unknown>>; attrById: Map<string, ComponentAttribution> } {
  const versions = new Map<string, Record<string, any>>();
  for (const version of input.componentVersions ?? []) {
    const raw = String(version.component ?? "");
    const versionNo = Number(version.version);
    versions.set(`${raw}@v${versionNo}`, version);
  }
  const attrById = new Map<string, ComponentAttribution>();
  for (const attr of input.attribution) attrById.set(attr.ref, attr);
  const seen = new Set<string>();
  const anyActivity = (attr: ComponentAttribution | undefined) =>
    Boolean(attr && (attr.shown > 0 || attr.used_explicit > 0 || attr.used_automatic > 0 || attr.trial_status));
  const build = (item: Record<string, any>): Record<string, unknown> => {
    const id = `${item.kind}/${item.name}@v${item.version}`;
    const attr = attrById.get(id);
    const ver = versions.get(id);
    const role = input.roleOf(item);
    return omitEmpty({
      id,
      layer: item.layer ?? defaultLayerForCarrier(item.kind as CarrierKind),
      role: role ? String(role) : undefined,
      when: item.when,
      scope: item.scope,
      status: item.status,
      verification: item.kind === "memory" ? (item._host?.proof?.outcome ?? "unverified") : undefined,
      trial_status: attr?.trial_status,
      publication_sequence: ver?.publication_sequence,
      shown: attr?.shown ?? 0,
      used: (attr?.used_explicit ?? 0) + (attr?.used_automatic ?? 0),
      errors: ver?.task_invocation_errors ?? 0,
      used_units: attr?.used_units?.length ? attr.used_units : undefined,
      summary: clip(item.summary, 110),
    }) as Record<string, unknown>;
  };
  const components: Array<Record<string, unknown>> = [];
  for (const item of input.live) {
    const id = `${item.kind}/${item.name}@v${item.version}`;
    if (seen.has(id)) continue;
    if (item.retired) {
      // Retired historical versions only take space in the first package when they carry activity/errors.
      const attr = attrById.get(id);
      const ver = versions.get(id);
      if (!anyActivity(attr) && !(ver?.task_invocation_errors > 0)) continue;
    }
    seen.add(id);
    components.push(build(item));
  }
  // Attributed/errored historical versions absent from the live list (bounded).
  for (const attr of input.attribution) {
    if (seen.has(attr.ref) || !anyActivity(attr)) continue;
    const ver = versions.get(attr.ref);
    const [kindName, versionPart] = attr.ref.split("@v");
    const slash = kindName.lastIndexOf("/");
    if (slash < 0) continue;
    seen.add(attr.ref);
    components.push(omitEmpty({
      id: attr.ref, layer: defaultLayerForCarrier(kindName.slice(0, slash) as CarrierKind), status: "historical",
      trial_status: attr.trial_status, shown: attr.shown, used: attr.used_explicit + attr.used_automatic,
      errors: ver?.task_invocation_errors ?? 0, used_units: attr.used_units?.length ? attr.used_units.slice(-1) : undefined,
      v: Number(versionPart),
    }) as Record<string, unknown>);
  }
  return { components, attrById };
}

/** Short human-readable command/argument preview for repeated_ops (hashes are opaque to the model). */
export function toolArgPreview(args: unknown): string {
  let raw: string;
  if (typeof args === "string") raw = args;
  else {
    try { raw = args === undefined ? "" : JSON.stringify(args); } catch { raw = ""; }
  }
  return clip(raw.replace(/\s+/g, " ").trim(), 72);
}

/** Rebuild per-unit tool friction from the process evidence stream. */
export function unitFrictionFrom(events: Array<Record<string, any>>) {
  const totals = new Map<string, number>();
  const argCounts = new Map<string, { tool: string; arg_key: string; preview: string; count: number; elapsed: number; failure?: string; firstSeq: number }>();
  const calls: Array<{ seq: number; tool: string; elapsed: number; ok: boolean; error?: string }> = [];
  for (const event of events) {
    if (event.type !== "tool" || event.actor !== "task") continue;
    const tool = String(event.tool ?? "unknown");
    totals.set(tool, (totals.get(tool) ?? 0) + 1);
    const elapsed = typeof event.elapsed_ms === "number" ? event.elapsed_ms : 0;
    const ok = event.ok !== false;
    const key = `${tool}|${event.arg_key ?? ""}`;
    if (event.arg_key) {
      const entry = argCounts.get(key) ?? {
        tool, arg_key: String(event.arg_key), preview: toolArgPreview(event.args), count: 0, elapsed: 0, firstSeq: Number(event.sequence ?? 0),
      };
      entry.count++;
      entry.elapsed += elapsed;
      if (!ok && !entry.failure) entry.failure = clip(event.error_text ?? "", 160);
      argCounts.set(key, entry);
    }
    calls.push({ seq: Number(event.sequence ?? 0), tool, elapsed, ok, error: ok ? undefined : clip(event.error_text ?? "", 160) });
  }
  const repeated_ops = [...argCounts.values()].filter(entry => entry.count > 1)
    .sort((a, b) => b.count - a.count || b.elapsed - a.elapsed).slice(0, 3)
    .map(entry => ({ tool: entry.tool, preview: entry.preview, count: entry.count, elapsed_ms: entry.elapsed }));
  const failures = calls.filter(call => !call.ok).sort((a, b) => b.seq - a.seq).slice(0, 5)
    .map(call => ({ seq: call.seq, tool: call.tool, error: call.error }));
  const slow = calls.slice().sort((a, b) => b.elapsed - a.elapsed).slice(0, 5)
    .filter(call => call.elapsed > 0).map(call => ({ seq: call.seq, tool: call.tool, elapsed_ms: call.elapsed }));
  const tool_totals = [...totals.entries()].sort((a, b) => b[1] - a[1]).map(([tool, count]) => `${tool}:${count}`).join(" ");
  return { tool_totals, repeated_ops, failures, slow_calls: slow };
}

/** Compact listing of the workspace: .harness_tools + scripts (<=12) + directory counts. */
export function workspaceDelta(wsRoot: string | undefined, list: (subdir: string, limit: number) => string[]) {
  if (!wsRoot) return undefined;
  const files = list("", 400);
  const byDir = new Map<string, number>();
  for (const rel of files) {
    const dir = rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : ".";
    byDir.set(dir, (byDir.get(dir) ?? 0) + 1);
  }
  const scripts = files.filter(rel => /\.(py|sh|ps1|js|ts)$/.test(rel) && !rel.startsWith(".harness_tools/")).slice(0, 12);
  const harnessTools = existsSync(resolve(wsRoot, ".harness_tools"))
    ? (list(".harness_tools", 40)).filter(rel => rel.endsWith(".py")).map(rel => rel.replace(/^\.harness_tools\//, "").replace(/\.py$/, "")) : [];
  let total_bytes = 0;
  for (const rel of files) { try { total_bytes += statSync(resolve(wsRoot, rel)).size; } catch { /* deleted */ } }
  return {
    total_files: files.length,
    by_directory: [...byDir.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([dir, count]) => `${dir}:${count}`).join(" "),
    scripts,
    harness_tools: harnessTools,
  };
}

/** Best-effort parse of a single pre-formatted ledger line
 *  ("it<N> | <parent> | <sha8> | <status> | <score> (<delta>) | <eval>s | <kb>KB <+a/-r> | hyp:... | dec:... | ctrl=... c=N"). */
export function parseLedgerLine(entry: string): Record<string, any> {
  const parts = entry.split("|").map(part => part.trim());
  const iter = Number(String(parts[0] ?? "").replace(/^it/, ""));
  const status = String(parts[3] ?? "");
  // score field: "0.42 (+0.22)" or "0.42" or "n/a"
  const scoreField = String(parts[4] ?? "");
  const scoreMatch = /-?\d+(?:\.\d+)?\s*\(\s*([+-]?\d+(?:\.\d+)?)\s*\)/.exec(scoreField);
  const score = Number.parseFloat(scoreField);
  const evalS = Number.parseFloat(String(parts[5] ?? ""));
  const size = String(parts[6] ?? "");
  const sizeMatch = /([0-9.]+)KB(?:\s*\+(\d+)\/-(\d+))?/.exec(size);
  const hypIndex = parts.findIndex(part => part.startsWith("hyp:"));
  const decIndex = parts.findIndex(part => part.startsWith("dec:"));
  const hyp = hypIndex >= 0 ? parts[hypIndex].replace(/^hyp:/, "").trim() : "";
  const dec = decIndex >= 0 ? parts[decIndex].replace(/^dec:/, "").trim() : "";
  return {
    iter, parent: parts[1], sha8: parts[2],
    valid: status === "valid" || status === "ok" || status === "valid*",
    duplicate: status === "dup",
    score: Number.isFinite(score) ? score : null,
    delta_best: scoreMatch ? Number(scoreMatch[1]) : null,
    eval_s: Number.isFinite(evalS) ? evalS : null,
    code_bytes: sizeMatch ? Math.round(Number(sizeMatch[1]) * 1024) : null,
    diff_added: sizeMatch?.[2] != null ? Number(sizeMatch[2]) : null,
    diff_removed: sizeMatch?.[3] != null ? Number(sizeMatch[3]) : null,
    hypothesis: hyp || null,
    decision: dec || (/^(valid|inv|dup|other)$/.test(status) ? "" : status),
  };
}

function formatLedgerRow(row: Record<string, any>, meta?: { controls: Record<string, unknown>; consults: number }): string {
  const status = row.valid === true ? "valid" : row.valid === false ? "inv" : row.duplicate ? "dup" : "other";
  const score = typeof row.score === "number" ? row.score.toFixed(4).replace(/0+$/, "").replace(/\.$/, "") : "n/a";
  const delta = typeof row.delta_best === "number" ? ` (${row.delta_best >= 0 ? "+" : ""}${row.delta_best.toFixed(3).replace(/0+$/, "").replace(/\.$/, "")})` : "";
  const evalS = typeof row.eval_s === "number" ? `${Math.round(row.eval_s)}s` : "?s";
  const kb = typeof row.code_bytes === "number" ? `${(row.code_bytes / 1024).toFixed(1)}KB` : "?KB";
  const diff = (row.diff_added !== undefined || row.diff_removed !== undefined) ? ` +${row.diff_added ?? 0}/-${row.diff_removed ?? 0}` : "";
  const hyp = row.hypothesis ? ` | hyp:${clip(row.hypothesis, 48)}` : "";
  const decision = row.decision ? ` | dec:${clip(row.decision, 32)}` : "";
  const ctrlKeys = meta ? Object.keys(meta.controls ?? {}).filter(key => meta.controls[key] !== undefined) : [];
  const ctrl = ctrlKeys.length ? ` ctrl=${ctrlKeys.map(key => `${key}=${clip(meta.controls[key], 24)}`).join(",")}` : "";
  const consults = meta && meta.consults > 0 ? ` c=${meta.consults}` : "";
  return `it${row.iter} | ${row.parent ?? "?"} | ${row.sha8 ?? "?"} | ${status} | ${score}${delta} | ${evalS} | ${kb}${diff}${hyp}${decision}${ctrl}${consults}`;
}

/**
 * One cross-track alarm line (Slice 4). Each pass keeps its own scale, but a cause in the other
 * layer is often the real one: a plateau can come from a local checker that no longer matches the
 * official evaluator, and repeated invalid edits can mean the current best needs an ancestor from
 * the L4/L5 surface. One factual line — no advice, no interpretation — keeps the other layer
 * visible without giving up the focus that splitting the tracks bought.
 */
export function crossTrackAlert(input: Record<string, any>): string | undefined {
  const stagnation = input.diagnostics?.stagnation ?? {};
  const noProgress = Number(stagnation.noProgressStreak ?? 0);
  const invalid = Number(stagnation.consecutiveInvalidUnits ?? 0);
  const localOfficialGap = Number(input.localOkOfficialFailedCount ?? 0);
  if (input.passTrack === "strategy_l4_l5") {
    const facts: string[] = [];
    if (localOfficialGap > 0) facts.push(`local_ok_official_failed=${localOfficialGap}`);
    if (invalid >= 2) facts.push(`consecutive_invalid_units=${invalid}`);
    return facts.length ? facts.join(" ") : undefined;
  }
  const policy = input.boundary?.policy ?? {};
  const rounds = Number(policy.adapt_rounds ?? 0);
  const facts: string[] = [];
  if (noProgress >= 3) facts.push(`no_progress_streak=${noProgress}`);
  if (rounds > 0 && rounds <= 2) facts.push(`adapt_rounds_left<=${rounds}`);
  return facts.length ? facts.join(" ") : undefined;
}

export function formatExperimentOutcome(outcome: Record<string, any>): string {
  const text = (value: unknown) => {
    const raw = String(value ?? "").trim();
    return raw.length > 1024 ? `${raw.slice(0, 1024)}…[truncated; recover original public record]` : raw || "?";
  };
  const receipt = [outcome.receipt_status ?? "unknown",
    outcome.valid === true ? "valid" : outcome.valid === false ? "invalid" : "validity unknown",
    typeof outcome.score === "number" && Number.isFinite(outcome.score) ? `score=${outcome.score}` : "",
    typeof outcome.eval_s === "number" && Number.isFinite(outcome.eval_s) ? `eval=${Math.round(outcome.eval_s)}s` : ""].filter(Boolean).join(" ");
  const submitted = typeof outcome.submitted_hypothesis === "string" && outcome.submitted_hypothesis.trim()
    ? outcome.submitted_hypothesis : "execution unconfirmed";
  // Partition the budget: a long plan must never erase the submitter's contrary statement.
  return `${text(outcome.id ?? "exp")} [${text(outcome.status)}] plan:${text(outcome.test)}; submitter:${text(submitted)}; receipt:${text(receipt)}; hypothesis:${text(outcome.hypothesis)}; expected:${text(outcome.expected)}; falsifier:${text(outcome.falsifier)}`;
}


export function buildCompactDossier(input: Record<string, any>): string {
  const passTrack: Track = input.passTrack;
  const limit = COMPACT_DOSSIER_LIMITS[passTrack];
  const { boundary, brief, system, evidence, reviews, checks, processEvents, findings, activePolicy, activeDeclaredControls,
    unitMetaByIndex, unitMetaByUnit, unitToolSummary, lastEvalElapsed, diagnostics, evidence_ } = input;
  const effectiveControls = { ...system.control.getControls(), ...(activeDeclaredControls ?? {}), ...(activePolicy?.controls ?? {}) } as Record<string, unknown>;
  const { components, attrById } = buildComponentRegistry({
    live: system.store.list(),
    attribution: system.componentAttribution(20),
    componentVersions: evidence?.component_versions,
    roleOf: input.roleOf,
  });
  // Recent per-unit metadata aligned by unit index (itN).
  const metaForIter = (iter: number) => unitMetaByIndex.get(iter) ?? unitMetaByUnit?.get(iter);
  // ---- shared base ----
  const budget = brief?.budget_facts ?? {};
  const unit_turn_budget = input.maxToolCallsPerUnit !== undefined
    ? { default: input.maxToolCallsPerUnit, effective: input.effectiveMaxToolCalls(), range: [input.minToolCallsPerUnit ?? input.maxToolCallsPerUnit, input.maxToolCallsPerUnit * 2] }
    : undefined;
  const tokensByActor = (() => {
    // Usage events live in the process evidence stream (process-evidence.jsonl), not the public
    // event history; adapt-pass records carry actor "adapt" (or "review" in older logs).
    const byActor = new Map<string, { tokens: number }>();
    for (const event of processEvents ?? []) {
      if (event.type !== "usage" && event.type !== "usage_summary") continue;
      const actor = event.actor === "task_child" ? "child" : event.actor === "adapt" || event.actor === "review" ? "adapt" : "task";
      const usage = event.usage ?? event;
      const total = Number(usage.total_tokens ?? usage.totalTokens ?? usage.total ?? 0);
      const inputT = Number(usage.input ?? usage.input_tokens ?? 0);
      const outputT = Number(usage.output ?? usage.output_tokens ?? 0);
      const entry = byActor.get(actor) ?? { tokens: 0 };
      entry.tokens += Number.isFinite(total) && total > 0 ? total : (Number.isFinite(inputT) ? inputT : 0) + (Number.isFinite(outputT) ? outputT : 0);
      byActor.set(actor, entry);
    }
    return [...byActor.entries()].filter(([, stat]) => stat.tokens > 0).map(([actor, stat]) => `${actor}:${stat.tokens}tok`).join(" ");
  })();
  const openFindings = (findings ?? []).filter((finding: Record<string, any>) => finding.status !== "closed")
    .slice(-4).map((finding: Record<string, any>) => ({ id: finding.id, statement: clip(finding.statement, 110),
      ...(finding.next_check ? { next_check: clip(finding.next_check, 60) } : {}) }));
  const latestReview = (reviews ?? []).slice(-1).map((review: Record<string, any>) => ({
    sequence: review.sequence, reflect_track: review.reflect_track, decision: review.decision, note: clip(review.note, 160),
  }))[0];
  // B (feedback): one replace-in-place line answering "what did the last preparation actually do,
  // what executed it, and how did the consequence settle?". Loses pin/experiment detail that
  // pinned_experiment and recent_experiments already carry, so nothing is said twice.
  const workflowUse = (() => {
    const events = (processEvents ?? []) as Array<Record<string, any>>;
    const steps = events.filter(event => event.type === "workflow_solve_step");
    if (!steps.length) return undefined;
    const step = steps[steps.length - 1];
    const hash = typeof step.hash === "string" ? step.hash.slice(0, 8) : undefined;
    // A component hash is stable across units: do not attach a prior receipt to a later
    // preparation of the same version. Legacy records without an input identity stay unknown.
    const completeIdentity = typeof step.component === "string" && step.component.length > 0
      && Number.isSafeInteger(step.version) && step.version > 0 && typeof step.hash === "string" && /^[0-9a-f]{64}$/.test(step.hash)
      && Number.isSafeInteger(step.input_sequence) && step.input_sequence > 0
      && Number.isSafeInteger(step.workflow_call) && step.workflow_call > 0
      && typeof step.run_id === "string" && step.run_id.trim().length > 0
      && typeof step.process_instance === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(step.process_instance);
    const samePreparation = (event: Record<string, any>) => completeIdentity && event.component === step.component
      && event.version === step.version && event.hash === step.hash
      && event.run_id === step.run_id && event.process_instance === step.process_instance
      && step.input_sequence !== undefined && event.input_sequence === step.input_sequence
      && step.workflow_call !== undefined && event.workflow_call === step.workflow_call;
    const outcome = [...events].reverse().find(event => event.type === "workflow_unit_outcome"
      && samePreparation(event));
    // The settlement hook may run a different version from the unit's preparation.
    // Match by the closed boundary and report the hook's own identity, never assign it
    // to the prepared component merely because names or hashes happen to agree.
    const schedule = outcome?.settled && [...events].reverse().find(event => event.type === "workflow_schedule"
      && event.sequence === outcome.sequence && event.boundary === outcome.boundary);
    const tools = Array.isArray(step.tools) ? step.tools as Array<Record<string, any>> : [];
    const materials = Array.isArray(outcome?.materials) ? outcome.materials as Array<Record<string, any>>
      : Array.isArray(step.materials) ? step.materials as Array<Record<string, any>> : [];
    const mounted = materials.filter(material => material.status === "mounted")
      .map(material => `${material.kind}/${material.name}@v${material.version}`);
    const unavailable = materials.filter(material => material.status !== "mounted")
      .map(material => `${material.kind}/${material.name}:${material.status}`);
    // Material status is the richer skill fact; do not repeat its name in a skills list.
    const materialSkills = new Set(materials.filter(material => material.kind === "skill").map(material => material.name));
    const skills = [...new Set(Array.isArray(step.skills) ? step.skills as string[] : [])]
      .filter(skill => !materialSkills.has(skill));
    const prepared = clip([
      tools.length ? `tools ${tools.map(tool => `${tool.tool}${tool.ok === false ? "(err)" : ""}`).join(",")}` : "",
      mounted.length ? `mounted ${mounted.join(",")}` : "",
      unavailable.length ? `unavailable ${unavailable.join(",")}` : "",
      skills.length ? `skills ${skills.join(",")}` : "",
    ].filter(Boolean).join("; "), 480);
    return omitEmpty({
      component: `${clip(step.component, 200)}@v${clip(step.version, 24)}${hash ? `#${hash}` : ""}`,
      prepared: prepared || undefined,
      executed: outcome ? clip(outcome.executed ?? "unknown", 80) : "unknown",
      settlement: outcome
        ? clip(`${outcome.settled ? "settled" : "unsettled"} ${outcome.verdict ?? "?"}${outcome.duplicate ? " duplicate" : ""}`, 120)
        : undefined,
      experiment: clip(outcome?.experiment_id ?? step.pin_id, 120),
      last_boundary: Number.isSafeInteger(step.input_sequence) ? step.input_sequence : undefined,
      // read_process_evidence filters before paging; this is the actual step's position
      // in the boundary-capped process stream, not a sequence number used as an offset.
      recovery: { tool: "read_process_evidence", source: "process", event_type: "workflow_solve_step",
        offset: steps.length - 1, limit: 1, raw: true },
      tool_evidence: { tool: "read_process_evidence", source: "process", event_type: "workflow_tool_call",
        identity_status: completeIdentity ? "complete" : "legacy incomplete; not unique",
        run_id: step.run_id, process_instance: step.process_instance,
        input_sequence: step.input_sequence, workflow_call: step.workflow_call, raw: true,
        note: "Complete public args/results per op_index; follow hashed character recovery for oversized records." },
      schedule: schedule ? clip(`${schedule.component}@v${schedule.version}${typeof schedule.hash === "string" ? `#${schedule.hash.slice(0, 8)}` : ""} due=${String(schedule.due)} after_settle=${String(schedule.after_settle)}`, 240) : undefined,
    });
  })();
  const recentExperiments = Array.isArray(input.experimentOutcomes) && input.experimentOutcomes.length
    ? input.experimentOutcomes.slice(-4).map(formatExperimentOutcome)
    : undefined;
  const experimentPlanEvidence = recentExperiments ? input.experimentOutcomes.slice(-4).map((outcome: Record<string, any>) => {
    const pins = processEvents.filter((event: Record<string, any>) => event.sequence <= boundary.sequence && event.type === "experiment_pinned");
    const matches = pins.flatMap((event: Record<string, any>, offset: number) =>
      typeof outcome.id === "string" && outcome.id.length > 0 && event.id === outcome.id ? [{ event, offset }] : []);
    const planTextTruncated = [outcome.hypothesis, outcome.test, outcome.expected, outcome.falsifier].some(value => String(value ?? "").trim().length > 1024);
    if (matches.length !== 1) return { id: outcome.id, plan_text_truncated: planTextTruncated, status: "unknown" };
    return { id: outcome.id, plan_text_truncated: planTextTruncated, status: "recoverable",
      recovery: { tool: "read_process_evidence", source: "process", event_type: "experiment_pinned",
        offset: matches[0].offset, limit: 1, raw: true },
      ...(Number.isSafeInteger(outcome.receipt_sequence) && input.historyEvents ? (() => {
        const receipts = input.historyEvents.filter((event: Record<string, any>) => event.sequence <= boundary.sequence && event.type === "receipt");
        const found = receipts.flatMap((event: Record<string, any>, offset: number) => event.sequence === outcome.receipt_sequence ? [offset] : []);
        return found.length === 1 ? { submitter_recovery: { tool: "read_process_evidence", source: "public", event_type: "receipt", offset: found[0], limit: 1, raw: true } } : {};
      })() : {}) };
  }) : undefined;
  const settledInputSequence = input.historyEvents?.filter((event: Record<string, any>) => event.type === "input"
    && Number.isSafeInteger(event.sequence) && event.sequence > 0 && event.sequence < boundary.sequence).at(-1)?.sequence;
  const submissionEvidence = (() => {
    const receipt = boundary.receipt;
    if (!receipt) return undefined;
    const inputSequence = settledInputSequence;
    const actionId = receipt.action_id;
    if (typeof actionId !== "string" || !actionId.trim() || inputSequence === undefined)
      return { status: "unknown", reason: "missing receipt action_id or input event identity" };
    // This order and filtering exactly match the existing reader's process source.
    const tools = processEvents.filter((event: Record<string, any>) => event.sequence <= boundary.sequence
      && event.type === "tool" && event.input_sequence === inputSequence);
    const matches = tools.flatMap((event: Record<string, any>, offset: number) =>
      event.submission === true && event.ok === true && event.result?.isError !== true
        && event.result?.details?.action_id === actionId ? [{ event, offset }] : []);
    if (matches.length !== 1) return { status: "unknown", reason: matches.length ? "ambiguous successful submission records" : "no matching successful submission record" };
    const { event, offset } = matches[0];
    return { status: "unique", action_id: actionId, input_event_sequence: inputSequence, receipt_event_sequence: boundary.sequence,
      call_id: event.call_id,
      recovery: { tool: "read_process_evidence", source: "process", event_type: "tool", input_sequence: inputSequence,
        offset, limit: 1, raw: true },
      note: "Actual submission args/result; follow hashed character recovery for oversized records. Submission is not evidence that a proposed experiment ran." };
  })();
  const settledToolCalls = (() => {
    if (!boundary.receipt) return undefined;
    if (settledInputSequence === undefined) return { status: "unknown", reason: "missing synchronized input event identity" };
    const tools = processEvents.filter((event: Record<string, any>) => event.sequence <= boundary.sequence
      && event.type === "tool" && event.input_sequence === settledInputSequence);
    const counts = new Map<string, { tool: string; calls: number; succeeded: number; failed: number; unknown: number }>();
    for (const event of tools) {
      const name = typeof event.tool === "string" && event.tool ? event.tool : "[unknown name]";
      const row = counts.get(name) ?? { tool: name, calls: 0, succeeded: 0, failed: 0, unknown: 0 };
      row.calls++;
      if (event.ok === false || event.result?.isError === true) row.failed++;
      else if (event.ok === true) row.succeeded++;
      else row.unknown++;
      counts.set(name, row);
    }
    const nestedBoundCalls = tools.flatMap((event: Record<string, any>, offset: number) => {
      if (event.tool !== "python") return [];
      const text = event.result?.content?.find((part: any) => part.type === "text")?.text;
      if (typeof text !== "string") return [];
      let payload;
      try { payload = JSON.parse(text); } catch { return []; }
      if (!Array.isArray(payload?.invocations)) return [];
      return payload.invocations.flatMap((call: any, index: number) => {
        if (!call || typeof call.name !== "string" || typeof call.ok !== "boolean") return [];
        return [{ tool: call.name, ok: call.ok, source_sha256: call.source_sha256, error: call.error,
          result_text: call.result_text, result_chars: call.result_chars, result_truncated: call.result_truncated,
          parent_call_id: event.call_id, invocation_index: index,
          recovery: { tool: "read_process_evidence", source: "process", event_type: "tool",
            input_sequence: settledInputSequence, offset, limit: 1, raw: true } }];
      });
    });
    return { status: tools.length ? "observed" : "unknown", input_event_sequence: settledInputSequence,
      receipt_event_sequence: boundary.sequence, observed_calls: tools.length, by_tool: [...counts.values()],
      nested_bound_calls: nestedBoundCalls,
      nested_counting: "Nested bound invocations are included inside outer Python calls, not additional outer calls. ok means the function returned JSON without raising, not application success; inspect result_text. Missing legacy results are unknown; truncated results are incomplete. Their receipt can fail even when surrounding Python succeeds.",
      coverage: "Observed process tool records only; logging completeness unknown. Absence is not proof of no call or no equivalent validation inside Python. Success is a tool receipt, not plan execution.",
      recovery: { tool: "read_process_evidence", source: "process", event_type: "tool", input_sequence: settledInputSequence,
        offset: 0, limit: 20, raw: true } };
  })();
  const shared: Record<string, unknown> = {
    decision_facts: input.decisionFacts,
    settled_tool_calls: settledToolCalls,
    experiment_plan_evidence: experimentPlanEvidence,
    submission_evidence: submissionEvidence,
    experiment_facts: recentExperiments ? "resolved=settled only; plan=proposed test; submitter=verbatim self-report (possibly clipped); receipt=submission status, not evidence that plan ran or hypothesis held" : undefined,
    reflect_track: passTrack,
    trigger_signals: input.passSignals,
    kernel_cadence: boundary.cadenceSnapshot,
    cadence_and_budget: omitEmpty({
      ...budget,
      unit_turn_budget,
      last_official_eval_s: lastEvalElapsed,
      last_task_execution: boundary.receipt?.task_execution,
      ...(unitToolSummary ? { last_task_tool_wall_s: unitToolSummary.task_tool_wall_s,
        last_task_tool_calls: unitToolSummary.calls,
        unknown_duration_tools: unitToolSummary.unknown_duration_tools } : {}),
      tokens_by_actor: tokensByActor,
    }),
    task_anchor: clip(boundary.task?.prompt ?? boundary.task?.goalSummary ?? "", 300),
    candidate_portfolio: brief?.candidate_portfolio,
    cross_track_alert: crossTrackAlert(input),
    components,
    open_findings: openFindings,
    workflow_use: workflowUse,
    pass1_handoff: input.pass1Handoff,
    last_review: latestReview,
  };
  let dossier: Record<string, unknown> = shared;
  const diagnosticsSnapshot = diagnostics;
  if (passTrack === "engineering_l1_l3") {
    const latestTaskEvents = processEvents.filter((event: Record<string, any>) => event.sequence >= input.lastTaskSequence && event.sequence < input.boundary.sequence);
    const friction = unitFrictionFrom(latestTaskEvents.length ? latestTaskEvents : processEvents.slice(-40));
    const latestReceipt = (() => {
      const receipt = boundary.receipt as Record<string, any> | undefined;
      const task = boundary.task as Record<string, any> | undefined;
      if (!receipt) return undefined;
      const metrics = (receipt.metrics ?? receipt.result ?? {}) as Record<string, any>;
      const receiptIter = typeof receipt.iteration === "number" && Number.isFinite(receipt.iteration)
        ? receipt.iteration
        : boundary.cadenceSnapshot?.review_boundary !== undefined ? Number(boundary.cadenceSnapshot.review_boundary) : undefined;
      const sha = typeof receipt.sha256 === "string" ? receipt.sha256 : undefined;
      const diff = receipt.diff_added !== undefined || receipt.diff_removed !== undefined
        ? `${receipt.diff_added ?? 0}/-${receipt.diff_removed ?? 0}` : undefined;
      return omitEmpty({
        iter: receiptIter,
        input_event_sequence: input.historyEvents?.filter((event: Record<string, any>) => event.type === "input"
          && Number.isSafeInteger(event.sequence) && event.sequence < boundary.sequence).at(-1)?.sequence,
        receipt_event_sequence: Number.isSafeInteger(boundary.sequence) ? boundary.sequence : undefined,
        parent: receipt.parent ?? boundary.cadenceSnapshot?.parent ?? task?.facts?.parent,
        sha8: sha ? sha.slice(0, 8) : undefined,
        valid: receipt.valid, score: receipt.score ?? (receipt as Record<string, unknown>)["relative" + "_score"] ?? metrics.score ?? receipt.official_score,
        submitter_report: omitEmpty({ decision: receipt.decision, hypothesis: receipt.hypothesis ?? task?.hypothesis }),
        submitter_report_status: receipt.decision !== undefined || receipt.hypothesis !== undefined || task?.hypothesis !== undefined
          ? "Verbatim self-report; not verified execution or accounting. Compare observed calls and task_execution." : undefined,
        task_execution: receipt.task_execution,
        eval_s: lastEvalElapsed,
        code_bytes: metrics.code_bytes ?? receipt.code_bytes ?? receipt.code_size,
        diff,
        diagnostic: clip(receipt.error ?? receipt.diagnostic ?? receipt.failure ?? receipt.message ?? metrics.error, 400),
      });
    })();
    const repeatedFailureSignatures = (diagnosticsSnapshot?.stagnation?.repeatedFailureSignatures ?? []).map((item: Record<string, any>) =>
      ({ signature: clip(item.signature, 80), count: item.count })).slice(0, 5);
    const recentChecks = (checks ?? []).filter((check: Record<string, any>) => check.status !== "supported" && check.status !== "ok");
    const flaggedChecks = recentChecks.slice(-5);
    const compactPinned = input.pinnedExperiment && typeof input.pinnedExperiment === "object"
      ? omitEmpty({
          id: input.pinnedExperiment.id,
          age: input.pinnedExperiment.age,
          ttl: input.pinnedExperiment.ttl,
          hypothesis: clip(input.pinnedExperiment.hypothesis, 120),
          test: clip(input.pinnedExperiment.test, 140),
          expected: clip(input.pinnedExperiment.expected, 100),
        })
      : undefined;
    dossier = {
      ...shared,
      latest_receipt: latestReceipt,
      pinned_experiment: compactPinned,
      recent_experiments: recentExperiments,
      unit_friction: omitEmpty({
        tool_totals: unitToolSummary && unitToolSummary.calls ? unitToolSummary.by_tool.map((entry: Record<string, any>) => `${entry.tool}:${entry.calls}${entry.failures ? `(${entry.failures}fail)` : ""}`).join(" ") : friction.tool_totals,
        repeated_ops: friction.repeated_ops,
        failures: friction.failures,
        slow_calls: friction.slow_calls,
      }),
      recent_failures_and_checks: omitEmpty({
        failure_signatures: repeatedFailureSignatures,
        recent_checks: flaggedChecks.length ? flaggedChecks.slice(-5).map((check: Record<string, any>) => ({ sequence: check.sequence, memory: check.memory, status: check.status, witness: clip(check.witness, 80) })) : undefined,
        local_ok_official_failed: input.localOkOfficialFailedCount,
      }),
      workspace_delta: input.workspacePolicy ? workspaceDelta(input.workspaceRoot, input.listWorkspaceFiles) : undefined,
    };
  } else {
    const strategyBrief = brief ?? {};
    // reviewBrief returns structured rows (`trajectory_rows`), kept intact so delta_best and the
    // decision survive; `trajectory_ledger` may also be a pre-formatted string list (one line per
    // row) or a single newline-joined ledger, parsed by parseLedgerLine as a best-effort fallback.
    const rawRows: Array<Record<string, any>> = Array.isArray(strategyBrief.trajectory_rows)
      ? strategyBrief.trajectory_rows as Array<Record<string, any>>
      : Array.isArray(strategyBrief.trajectory_ledger) ? strategyBrief.trajectory_ledger as Array<Record<string, any>>
      : typeof strategyBrief.trajectory_ledger === "string"
        ? String(strategyBrief.trajectory_ledger).split("\n").filter(Boolean) as Array<Record<string, any>>
        : [];
    const rows: Array<Record<string, any>> = rawRows.map(entry => {
      if (typeof entry !== "string") return entry;
      return parseLedgerLine(entry);
    });
    const topology = strategyBrief.search_topology ?? {};
    const anchors: Array<Record<string, any>> = Array.isArray(topology.pareto_anchors) ? topology.pareto_anchors : [];
    const anchorIters = new Set(anchors.map(anchor => Number(anchor.iter)));
    const fullLedger = rows.map(row => formatLedgerRow(row, metaForIter(Number(row.iter))));
    // Fold middle non-anchor rows when the ledger is large: keep first 2 + anchor rows + last 12.
    const foldNonAnchor = (keepIndex: (index: number) => boolean): string[] => rows.map((row, index) => keepIndex(index) ? fullLedger[index] : `it${row.iter} | (folded)`);
    let ledger = fullLedger;
    if (fullLedger.join("\n").length > 1600 && rows.length > 16) {
      ledger = foldNonAnchor(index => index < 2 || anchorIters.has(Number(rows[index].iter)) || index >= rows.length - 12);
    }
    const l4Components = components.filter(component => component.layer === "L4" || component.layer === "L5");
    const continuity = system.continuity.snapshot();
    const facts = system.facts?.list?.({}) ?? [];
    const confirmed = facts.filter((fact: Record<string, any>) => fact.kind === "confirmed").slice(-4).map((fact: Record<string, any>) => clip(fact.text, 120));
    const refuted = facts.filter((fact: Record<string, any>) => fact.kind === "refuted").slice(-4).map((fact: Record<string, any>) => clip(fact.text, 120));
    const consultsTotal = [...unitMetaByIndex.values()].reduce((sum, meta) => sum + (meta.consults ?? 0), 0);
    const orchestrationSummary = (() => {
      const active = system.store.list("orchestration").filter((item: Record<string, any>) => !item.retired && (item.status === "active" || item.status === "probation"));
      return active.map((item: Record<string, any>) => ({ id: `${item.kind}/${item.name}@v${item.version}`, status: item.status, summary: clip(item.summary, 100) }));
    })();
    const priorStrategyTrials = priorTrials(input);
    const compactPinnedStrategy = input.pinnedExperiment && typeof input.pinnedExperiment === "object"
      ? omitEmpty({
          id: input.pinnedExperiment.id,
          age: input.pinnedExperiment.age,
          ttl: input.pinnedExperiment.ttl,
          hypothesis: clip(input.pinnedExperiment.hypothesis, 120),
          test: clip(input.pinnedExperiment.test, 140),
          expected: clip(input.pinnedExperiment.expected, 100),
        })
      : undefined;
    dossier = {
      ...shared,
      trajectory_ledger: ledger,
      // Domains without a search genealogy still have public settled outcomes.
      // Preserve scores verbatim; independent tasks do not imply progress deltas.
      recent_public_outcomes: rows.length ? undefined : (input.historyEvents ?? [])
        .filter((event: Record<string, any>) => event.type === "receipt" && event.sequence <= boundary.sequence)
        .slice(-6).map((event: Record<string, any>) => {
          const receipt = event.receipt ?? event;
          const priorInput = (input.historyEvents ?? []).filter((item: Record<string, any>) =>
            item.type === "input" && item.sequence < event.sequence).at(-1);
          return omitEmpty({ input_event_sequence: priorInput?.sequence, receipt_event_sequence: event.sequence,
            iteration: receipt.iteration, action_id: receipt.action_id, artifact_hash: receipt.sha256,
            progress_comparable: receipt.progress_comparable, valid: receipt.valid, score: receipt.score,
            task_execution: receipt.task_execution,
            diagnostic: clip(receipt.error ?? receipt.diagnostic ?? receipt.metrics?.error, 400),
            submitter_report: clip(receipt.decision ?? receipt.hypothesis, 800),
            recovery: { tool: "read_process_evidence", source: "public", event_type: "receipt", raw: true,
              offset: (input.historyEvents ?? []).filter((item: Record<string, any>) => item.type === "receipt" && item.sequence < event.sequence).length, limit: 1,
              note: "Submitter report is not verified execution." } });
        }),
      search_topology: omitEmpty({
        pareto_anchors: anchors.map((anchor: Record<string, any>) => anchor.label ?? anchor),
        branches_explored: topology.branches_explored,
        recent_4_outcomes: topology.recent_4_outcomes,
        early_vs_late_gain: topology.early_vs_late_gain,
        workspace_draft_differs_from_best: topology.workspace_draft_differs_from_best,
      }),
      control_surface: omitEmpty({
        wired_keys: input.wiredControlKeys,
        effective: effectiveControls,
        valid_domains: strategyBrief.control_valid_domains,
        active_orchestration: orchestrationSummary,
        prior_strategy_trials: priorStrategyTrials,
        review_policy: boundary.policy,
      }),
      l4_and_continuity: omitEmpty({
        consults_total: consultsTotal,
        l4_components: l4Components.map(component => ({ id: component.id, layer: component.layer, status: component.status, used: component.used, errors: component.errors })),
        confirmed_facts: confirmed,
        refuted_directions: refuted,
        pinned_experiment: compactPinnedStrategy,
        recent_experiments: recentExperiments,
        active_trial_summary: continuity?.capability?.activeTrialSummary,
      }),
    };
  }
  // Drop keys whose value is entirely empty (e.g. an all-empty recent_failures_and_checks or search_topology).
  for (const key of Object.keys(dossier)) {
    const value = dossier[key];
    if (value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length > 0
      && Object.values(value).every(child => child === undefined || child === null || child === "")) {
      delete dossier[key];
    }
  }
  // ---- hard budget guard: trim in order diagnostic -> fold non-anchor ledger -> truncate used_units ----
  const clean = () => omitEmpty(dossier) ?? {};
  const serialize = (value: unknown) => JSON.stringify(value);
  let output = serialize(clean());
  if (output.length <= limit) return output;
  // 1. trim the latest_receipt diagnostic to 120 chars
  if (dossier.latest_receipt && typeof (dossier.latest_receipt as Record<string, unknown>).diagnostic === "string") {
    (dossier.latest_receipt as Record<string, unknown>).diagnostic = clip((dossier.latest_receipt as Record<string, unknown>).diagnostic, 120);
    output = serialize(clean());
  }
  // 2. fold the middle non-anchor ledger lines of the strategy track (ledger is a string[] array)
  if (output.length > limit && Array.isArray(dossier.trajectory_ledger)) {
    const lines = dossier.trajectory_ledger as string[];
    const anchorIters = new Set<number>(((dossier.search_topology as any)?.pareto_anchors ?? [])
      .map((label: unknown) => Number(/(?:^|[\s,(])it(\d+)/.exec(String(label))?.[1] ?? NaN)).filter(Number.isFinite));
    const keep = new Set<number>([0, 1, lines.length - 2, lines.length - 1].filter(index => index >= 0 && index < lines.length));
    lines.forEach((line, index) => { const match = /^it(\d+)/.exec(line); if (match && anchorIters.has(Number(match[1]))) keep.add(index); });
    const last14 = Math.max(0, lines.length - 14);
    dossier.trajectory_ledger = lines.map((line, index) => keep.has(index) || index >= last14 ? line : `it${/^it(\d+)/.exec(line)?.[1] ?? "?"} | (folded)`);
    output = serialize(clean());
  }
  // 3. truncate used_units in components (keep the last 2 per component)
  if (output.length > limit) {
    for (const component of (dossier.components as Array<Record<string, any>>) ?? []) {
      if (Array.isArray(component.used_units) && component.used_units.length > 2) component.used_units = component.used_units.slice(-2);
    }
    output = serialize(clean());
  }
  // 4. last resort: drop summaries / task_anchor tail so the invariant can never be exceeded
  if (output.length > limit) {
    for (const component of (dossier.components as Array<Record<string, any>>) ?? []) delete component.summary;
    dossier.task_anchor = clip(dossier.task_anchor, 160);
    output = serialize(clean());
  }
  if (output.length > limit) {
    (dossier as Record<string, unknown>).components = ((dossier.components as Array<Record<string, any>>) ?? []).slice(0, 10);
    output = serialize(clean());
  }
  // Keep the factual feedback spine recoverable even when optional sections swamp the
  // global budget. Its strings are locally bounded above; no global allowance is added.
  if (output.length > limit && workflowUse) {
    const { component, executed, settlement, last_boundary, recovery, tool_evidence } = workflowUse;
    dossier.workflow_use = omitEmpty({ component, executed, settlement, last_boundary, recovery, tool_evidence });
    output = serialize(clean());
  }
  if (output.length > limit && recentExperiments) {
    if (dossier.l4_and_continuity) dossier.l4_and_continuity = { recent_experiments: recentExperiments, other_fields_omitted: "dossier budget" };
    output = serialize(clean());
  }
  // 5. last resort: drop whole top-level sections (largest first) until the serialized dossier fits.
  //    Never byte-slice the JSON — a truncated object is not parseable by the ADAPT pass.
  if (output.length > limit) {
    const keepOrder = ["reflect_track", "trigger_signals", "kernel_cadence", "cadence_and_budget", "components", "trajectory_ledger"];
    for (const key of Object.keys(clean()).sort((a, b) => serialize((clean() as any)[b]).length - serialize((clean() as any)[a]).length)) {
      if (output.length <= limit) break;
      if (["settled_tool_calls", "workflow_use", "recent_experiments", "experiment_plan_evidence", "submission_evidence", "experiment_facts", "l4_and_continuity"].includes(key)) continue;
      if (keepOrder.includes(key) && Object.keys(clean()).length <= keepOrder.length + 2) continue;
      const candidate = clean() as Record<string, unknown>;
      delete candidate[key];
      const next = serialize(candidate);
      if (next.length < output.length) { dossier = candidate; output = next; }
    }
  }
  if (output.length > limit) {
    // Last resort: the top-level sections are still too large. Drop the largest sections first (so a
    // faithful trajectory_ledger survives over components/cadence), then bound what remains; the
    // JSON object stays parseable — it is never byte-sliced.
    const minimal = clean() as Record<string, unknown>;
    for (const key of Object.keys(minimal).sort((a, b) => serialize(minimal[b]).length - serialize(minimal[a]).length)) {
      if (serialize(minimal).length <= limit) break;
      if (["settled_tool_calls", "workflow_use", "recent_experiments", "experiment_plan_evidence", "submission_evidence", "experiment_facts", "l4_and_continuity"].includes(key)) continue;
      delete minimal[key];
    }
    dossier = minimal;
    output = serialize(minimal);
  }
  if (output.length > limit && recentExperiments) {
    const bounded = recentExperiments.map(line => line.length > 800
      ? `${line.slice(0, 800)}…[truncated by dossier budget; recover original pin/public receipt]` : line);
    if (dossier.recent_experiments) dossier.recent_experiments = bounded;
    if (dossier.l4_and_continuity) (dossier.l4_and_continuity as Record<string, unknown>).recent_experiments = bounded;
    output = serialize(clean());
  }
  return output;
}

/** Strategy attempts already settled/retired: trial controller state + orchestration decision history. */
export function priorTrials(input: { system: any; root: string; records: (path: string) => any[]; boundary: any }): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  const trials = input.system.trials?.all?.() ?? [];
  for (const trial of trials) {
    if (trial.kind !== "orchestration") continue;
    const deltas = Array.isArray(trial.deltas) ? trial.deltas : [];
    const lastScore = [...deltas].reverse().find((delta: any) => typeof delta.score === "number")?.score;
    out.push(omitEmpty({ ref: `orchestration/${trial.name}@v${trial.version}`, status: trial.status, deltas_count: deltas.length,
      note: lastScore !== undefined ? `last_score=${lastScore}` : undefined }) as Record<string, unknown>);
  }
  // Orchestration decisions reference the orchestration component version; collapsed to the latest switch per ref.
  try {
    const decisions = input.records(resolve(input.root, "orchestration-decisions.jsonl"))
      .filter(event => event.sequence <= input.boundary.sequence && event.component)
      .slice(-6);
    const latestByRef = new Map<string, Record<string, any>>();
    for (const decision of decisions) {
      const ref = `orchestration/${decision.component}@v${decision.version}`;
      if (!out.some(item => item.ref === ref)) latestByRef.set(ref, decision);
    }
    for (const [ref, decision] of latestByRef) {
      out.push(omitEmpty({ ref, status: "seen", deltas_count: 0,
        note: clip(decision.policy?.adapt_every !== undefined ? `adapt_every=${decision.policy.adapt_every}` : decision.settlement, 40) }) as Record<string, unknown>);
    }
  } catch { /* decision history is best-effort */ }
  return out.slice(-3);
}
