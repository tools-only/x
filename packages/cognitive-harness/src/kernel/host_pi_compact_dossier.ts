// Slice 3: dual-track compact ADAPT dossier projection (engineering_l1_l3 <= 8 KB, strategy_l4_l5 <= 6 KB).
// Pure projection helpers; no host state is mutated here. All facts come from the host snapshot.
import { readFileSync, statSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { defaultLayerForCarrier, type CarrierKind } from "../capability_model.ts";
import type { ComponentAttribution } from "./kernel_runtime.ts";

export type Track = "engineering_l1_l3" | "strategy_l4_l5" | "unified";
export const COMPACT_DOSSIER_LIMITS: Record<Track, number> = { engineering_l1_l3: 8000, strategy_l4_l5: 6000, unified: 12000 };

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

/** Format one experiment outcome as runtime facts shared by TASK and ADAPT.
 *  A resolved outcome is attributed to the receipt that settled it: its header
 *  carries the receipt verdict/score, and the submitted hypothesis text is shown
 *  beside the pinned plan. Whether the hypothesis held stays the reader's call.
 *  Expired/superseded pins keep their existing single-line status form. */
export function formatExperimentOutcome(o: Record<string, any>): string {
  const id = o.id ?? "exp";
  const status = o.status ?? "?";
  const evalPart = typeof o.eval_s === "number" ? ` eval=${Math.round(o.eval_s)}s` : "";
  if (status !== "resolved") {
    const extra = status === "expired" && o.expiry_reason
      ? ` reason=${clip(o.expiry_reason, 40)}`
      : status === "superseded" && o.superseded_by
        ? ` superseded_by=${clip(o.superseded_by, 24)}`
        : "";
    return `${id} [${status}${o.valid === true ? " valid" : o.valid === false ? " invalid" : ""}${typeof o.score === "number" ? ` score=${o.score}` : ""}${evalPart}${extra}]: ${clip(o.test ?? "", 90)}`;
  }
  const valid = o.valid === true ? "valid" : o.valid === false ? "invalid" : "unknown";
  const scorePart = typeof o.score === "number" ? `, score=${o.score}` : "";
  const planned = typeof o.test === "string" && o.test.trim() ? clip(o.test, 90) : "(not recorded)";
  const submitted = typeof o.submitted_hypothesis === "string" && o.submitted_hypothesis.trim()
    ? clip(o.submitted_hypothesis, 120)
    : "unknown (submitted=unknown)";
  return [
    `${id} [receipt: ${valid}${scorePart}${typeof o.eval_s === "number" ? `, eval=${Math.round(o.eval_s)}s` : ""}]`,
    `Planned: ${planned}`,
    `Submitted: ${submitted}`,
  ].join("\n");
}

export function buildComponentRegistry(input: {
  live: Array<Record<string, any>>;
  attribution: ComponentAttribution[];
  componentVersions: Array<Record<string, any>> | undefined;
  roleOf: (item: Record<string, any>) => unknown;
  omitLifecycleFlags?: boolean;
}): { components: Array<Record<string, unknown>>; attrById: Map<string, ComponentAttribution> } {
  const versions = new Map<string, Record<string, any>>();
  for (const version of input.componentVersions ?? []) {
    const raw = String(version.component ?? "");
    const versionNo = Number(version.version);
    versions.set(`${raw}@v${versionNo}`, version);
  }
  const reportedFields = (ver: Record<string, any> | undefined): {
    reported_ok_false?: number; reported_stage?: Record<string, number>;
  } => {
    const reportedOkFalse = Number(ver?.reported_ok_false ?? 0) || 0;
    const stageCounts: Record<string, number> = {};
    if (ver?.reported_stage && typeof ver.reported_stage === "object" && !Array.isArray(ver.reported_stage)) {
      for (const [stage, count] of Object.entries(ver.reported_stage)) {
        if (typeof count === "number" && Number.isFinite(count) && count > 0) stageCounts[stage] = count;
      }
    }
    return {
      ...(reportedOkFalse > 0 ? { reported_ok_false: reportedOkFalse } : {}),
      ...(Object.keys(stageCounts).length ? { reported_stage: stageCounts } : {}),
    };
  };
  const attrById = new Map<string, ComponentAttribution>();
  for (const attr of input.attribution) attrById.set(attr.ref, attr);
  const seen = new Set<string>();
  const anyActivity = (attr: ComponentAttribution | undefined) =>
    Boolean(attr && (attr.shown > 0 || (attr.reads ?? 0) > 0 || (attr.invocations ?? 0) > 0 || attr.used_explicit > 0 || attr.used_automatic > 0 || attr.trial_status));
  const lifecycleFlagFor = (kind: string, shown: number, reads: number, invocations: number, actionProducing: number, errors: number): string | undefined => {
    if (errors >= 2) return "failing";
    if (kind !== "memory" && ((shown >= 3 && invocations === 0) || ((kind === "skill" || kind === "tool") && reads >= 2 && invocations === 0))) {
      return "read_only_unused";
    }
    if ((kind === "orchestration" || kind === "tool") && invocations >= 2 && actionProducing === 0) {
      return "no_action_effect";
    }
    return undefined;
  };
  const build = (item: Record<string, any>): Record<string, unknown> => {
    const id = `${item.kind}/${item.name}@v${item.version}`;
    const attr = attrById.get(id);
    const ver = versions.get(id);
    const role = input.roleOf(item);
    const shown = attr?.shown ?? 0;
    const reads = attr?.reads ?? 0;
    const invocations = attr?.invocations ?? 0;
    const actionProducing = attr?.action_producing ?? 0;
    const errors = ver?.task_invocation_errors ?? 0;
    const scoreDelta = typeof attr?.score_delta === "number" && Number.isFinite(attr.score_delta)
      ? Number(attr.score_delta.toFixed(4)) : undefined;
    const bestDelta = typeof attr?.best_delta === "number" && Number.isFinite(attr.best_delta)
      ? Number(attr.best_delta.toFixed(4)) : undefined;
    const relBestDelta = typeof attr?.rel_best_delta === "number" && Number.isFinite(attr.rel_best_delta)
      ? Number(attr.rel_best_delta.toFixed(6)) : undefined;
    const lifecycleFlag = input.omitLifecycleFlags
      ? undefined
      : lifecycleFlagFor(String(item.kind), shown, reads, invocations, actionProducing, errors);
    return omitEmpty({
      id,
      layer: item.layer ?? defaultLayerForCarrier(item.kind as CarrierKind),
      role: role ? String(role) : undefined,
      when: item.when,
      scope: item.scope,
      status: item.status,
      verification: item.kind === "memory" ? (item._host?.proof?.outcome ?? "unverified") : undefined,
      trial_status: attr?.trial_status,
      ...(attr?.predicate_declared ? { predicate_declared: true } : {}),
      ...(attr?.provisional_comparison ? { provisional: true } : {}),
      shown,
      used: (attr?.used_explicit ?? 0) + (attr?.used_automatic ?? 0),
      ...(reads > 0 ? { reads } : {}),
      ...(item.kind !== "memory" || invocations > 0 ? { invocations } : {}),
      ...(invocations > 0 || actionProducing > 0 ? { action_producing: actionProducing } : {}),
      errors,
      ...reportedFields(ver),
      ...(scoreDelta !== undefined ? { score_delta: scoreDelta } : {}),
      ...(bestDelta !== undefined ? { best_delta: bestDelta } : {}),
      ...(relBestDelta !== undefined ? { rel_best_delta: relBestDelta } : {}),
      ...(lifecycleFlag ? { lifecycle_flag: lifecycleFlag } : {}),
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
      if (!anyActivity(attr) && !(ver?.task_invocation_errors > 0) && !reportedFields(ver).reported_ok_false) continue;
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
    const kind = kindName.slice(0, slash);
    const reads = attr.reads ?? 0;
    const invocations = attr.invocations ?? 0;
    const actionProducing = attr.action_producing ?? 0;
    const errors = ver?.task_invocation_errors ?? 0;
    const scoreDelta = typeof attr.score_delta === "number" && Number.isFinite(attr.score_delta)
      ? Number(attr.score_delta.toFixed(4)) : undefined;
    const bestDelta = typeof attr.best_delta === "number" && Number.isFinite(attr.best_delta)
      ? Number(attr.best_delta.toFixed(4)) : undefined;
    const relBestDelta = typeof attr.rel_best_delta === "number" && Number.isFinite(attr.rel_best_delta)
      ? Number(attr.rel_best_delta.toFixed(6)) : undefined;
    const lifecycleFlag = input.omitLifecycleFlags
      ? undefined
      : lifecycleFlagFor(kind, attr.shown, reads, invocations, actionProducing, errors);
    seen.add(attr.ref);
    components.push(omitEmpty({
      id: attr.ref, layer: defaultLayerForCarrier(kind as CarrierKind), status: "historical",
      trial_status: attr.trial_status,
      ...(attr.predicate_declared ? { predicate_declared: true } : {}),
      ...(attr.provisional_comparison ? { provisional: true } : {}),
      shown: attr.shown,
      used: attr.used_explicit + attr.used_automatic,
      ...(reads > 0 ? { reads } : {}),
      ...(kind !== "memory" || invocations > 0 ? { invocations } : {}),
      ...(invocations > 0 || actionProducing > 0 ? { action_producing: actionProducing } : {}),
      errors,
      ...reportedFields(ver),
      ...(scoreDelta !== undefined ? { score_delta: scoreDelta } : {}),
      ...(bestDelta !== undefined ? { best_delta: bestDelta } : {}),
      ...(relBestDelta !== undefined ? { rel_best_delta: relBestDelta } : {}),
      ...(lifecycleFlag ? { lifecycle_flag: lifecycleFlag } : {}),
      used_units: attr.used_units?.length ? attr.used_units.slice(-1) : undefined,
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
    ? (list(".harness_tools", 40))
      .filter(rel => rel.endsWith(".py") && !rel.endsWith("/__init__.py") && !rel.endsWith("/harness_ctx.py"))
      .map(rel => rel.replace(/^\.harness_tools\//, "").replace(/\.py$/, ""))
    : [];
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
  const archive = parts.find(part => /\.archive\/[^\s|]+\.\w+/.test(part));
  const kindMatch = /\[([a-z_]+)/.exec(parts[7] ?? parts[6] ?? "");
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
    ...(archive ? { archive_file: archive.trim() } : {}),
    ...(kindMatch ? { change_kind: kindMatch[1] } : {}),
  };
}

function formatLedgerRow(row: Record<string, any>, meta?: { controls: Record<string, unknown>; consults: number }): string {
  const status = row.valid === true ? "valid" : row.valid === false ? "inv" : row.duplicate ? "dup" : "other";
  const score = typeof row.score === "number" ? row.score.toFixed(4).replace(/0+$/, "").replace(/\.$/, "") : "n/a";
  const delta = typeof row.delta_best === "number" ? ` (${row.delta_best >= 0 ? "+" : ""}${row.delta_best.toFixed(3).replace(/0+$/, "").replace(/\.$/, "")})` : "";
  const evalS = typeof row.eval_s === "number" ? `${Math.round(row.eval_s)}s` : "?s";
  const budgetPct = typeof row.eval_budget_pct === "number" ? `/${Math.round(row.eval_budget_pct)}%` : "";
  const kb = typeof row.code_bytes === "number" ? `${(row.code_bytes / 1024).toFixed(1)}KB` : "?KB";
  const diff = (row.diff_added !== undefined || row.diff_removed !== undefined) ? ` +${row.diff_added ?? 0}/-${row.diff_removed ?? 0}` : "";
  const kind = typeof row.change_kind === "string" && row.change_kind
    ? ` [${clip(row.change_kind.replace(/^initial$/, "initial"), 24)}]` : "";
  const deltaNote = row.structure_delta_summary && kind && !kind.includes(String(row.structure_delta_summary))
    ? clip(String(row.structure_delta_summary).replace(/^\w+: /, ""), 40) : "";
  const hyp = row.hypothesis ? ` | hyp:${clip(row.hypothesis, 48)}` : "";
  const decision = row.decision ? ` | dec:${clip(row.decision, 32)}` : "";
  const archive = typeof row.archive_file === "string" && row.archive_file
    ? ` ${clip(row.archive_file.replace(/^\.archive\//, ""), 32)}` : "";
  const ctrlKeys = meta ? Object.keys(meta.controls ?? {}).filter(key => meta.controls[key] !== undefined) : [];
  const ctrl = ctrlKeys.length ? ` ctrl=${ctrlKeys.map(key => `${key}=${clip(meta.controls[key], 24)}`).join(",")}` : "";
  const consults = meta && meta.consults > 0 ? ` c=${meta.consults}` : "";
  return `it${row.iter} | ${row.parent ?? "?"} | ${row.sha8 ?? "?"} | ${status} | ${score}${delta} | ${evalS}${budgetPct} | ${kb}${diff}${kind}${archive}${hyp}${decision}${ctrl}${consults}`;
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

/** The latest rows only; the count of the rest is stated so the list does not read as complete. */
export function frictionSection(system: { frictionCounts?: () => unknown[] }): Record<string, unknown> {
  const rows = system.frictionCounts?.() ?? [];
  if (!rows.length) return {};
  return { friction_counts: { rows: rows.slice(-6), ...(rows.length > 6 ? { older_rows_not_listed: rows.length - 6 } : {}) } };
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
    omitLifecycleFlags: passTrack === "unified",
  });
  // Recent per-unit metadata aligned by unit index (itN).
  const metaForIter = (iter: number) => unitMetaByIndex.get(iter) ?? unitMetaByUnit?.get(iter);
  // ---- shared base ----
  const budget = brief?.budget_facts ?? {};
  const unit_turn_budget = input.maxToolCallsPerUnit !== undefined
    ? { default: input.maxToolCallsPerUnit, effective: input.effectiveMaxToolCalls(), range: [input.maxToolCallsPerUnit, input.maxToolCallsPerUnit * 2] }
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
  const latestReview = (reviews ?? []).slice(-1).map((review: Record<string, any>) => {
    const rawNote = String(review.note ?? "");
    return {
      sequence: review.sequence, reflect_track: review.reflect_track, decision: review.decision, note: clip(rawNote, 160),
      ...(rawNote.length > 160 ? { note_truncated: true } : {}),
    };
  })[0];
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
    const samePreparation = (event: Record<string, any>) => event.component === step.component
      && event.version === step.version && event.hash === step.hash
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
      schedule: schedule ? clip(`${schedule.component}@v${schedule.version}${typeof schedule.hash === "string" ? `#${schedule.hash.slice(0, 8)}` : ""} due=${String(schedule.due)} after_settle=${String(schedule.after_settle)}`, 240) : undefined,
    });
  })();
  const rawTaskPrompt = String(boundary.task?.prompt ?? "");
  const allTrials: Array<Record<string, any>> = typeof system.trials?.all === "function" ? system.trials.all() : [];
  const rawProcEvents: Array<Record<string, any>> = Array.isArray(processEvents) ? processEvents : [];
  const rawHistoryEvents: Array<Record<string, any>> = Array.isArray(input.historyEvents) ? input.historyEvents : [];
  const receiptEvents = rawHistoryEvents.filter(ev => ev && ev.type === "receipt" && ev.sequence <= boundary.sequence);
  const runHealthObj = (brief?.run_health && typeof brief.run_health === "object") ? brief.run_health as Record<string, any> : {};
  const recentDeltasRaw: Array<Record<string, any>> = Array.isArray(brief?.recent_score_deltas)
    ? brief.recent_score_deltas as Array<Record<string, any>>
    : [];
  const objectiveFacts = {
    process: {
      tool_calls: rawProcEvents.filter(ev => ev.type === "tool" && ev.actor === "task").length,
      tool_failures: rawProcEvents.filter(ev => ev.type === "tool" && ev.actor === "task" && ev.ok === false).length,
      repeated_tool_blocks: rawProcEvents.filter(ev => ev.type === "repeated_tool_call_blocked").length,
      blocking_sleep_blocks: rawProcEvents.filter(ev => ev.type === "blocking_sleep_blocked").length,
      provider_errors: rawProcEvents.filter(ev => ev.type === "provider_error").length,
      folded_outputs: rawProcEvents.filter(ev => ev.type === "intra_episode_tool_fold" || ev.type === "tool_spill_archived").length,
    },
    deliverable: {
      valid_units: Number(runHealthObj.valid_evals ?? receiptEvents.filter(ev => (ev.receipt ?? ev).valid === true).length),
      invalid_units: Number(runHealthObj.invalid_evals ?? receiptEvents.filter(ev => (ev.receipt ?? ev).valid === false && !(ev.receipt ?? ev).duplicate).length),
      timeout_invalids: Number(runHealthObj.timeout_invalids ?? receiptEvents.filter(ev => (ev.receipt ?? ev).failure_kind === "timeout" || (ev.receipt ?? ev).timed_out === true).length),
      duplicate_units: Number(runHealthObj.duplicates ?? receiptEvents.filter(ev => Boolean((ev.receipt ?? ev).duplicate)).length),
      last_eval_s: typeof lastEvalElapsed === "number" && Number.isFinite(lastEvalElapsed) ? Number(lastEvalElapsed.toFixed(2)) : null,
      eval_timeout_s: typeof budget.eval_timeout_s === "number" && Number.isFinite(budget.eval_timeout_s) ? budget.eval_timeout_s : null,
      recent_abs_deltas: recentDeltasRaw.slice(-5).map(d => (typeof d?.abs_delta === "number" ? d.abs_delta : null)),
      recent_rel_deltas: recentDeltasRaw.slice(-5).map(d => (typeof d?.rel_delta === "number" ? d.rel_delta : null)),
      recent_distinct_scores: Number((brief?.recent_trajectory_stats as Record<string, any> | undefined)?.distinct_scores ?? 0),
      recent_score_span: Number((brief?.recent_trajectory_stats as Record<string, any> | undefined)?.score_span ?? 0),
      recent_median_diff_lines: Number((brief?.recent_trajectory_stats as Record<string, any> | undefined)?.median_diff_lines ?? 0),
    },
    trials: {
      active_with_predicate: allTrials.filter(t => t.status === "trial" && Boolean(t.predicate)).length,
      active_provisional: allTrials.filter(t => t.status === "trial" && !t.predicate).length,
      promoted: allTrials.filter(t => t.status === "promoted").length,
      rolled_back: allTrials.filter(t => t.status === "rolled_back").length,
      provisional_inconclusive: allTrials.filter(t => t.status === "inconclusive" && !t.predicate).length,
    },
    ...(input.feedbackGrounding ? { feedback_grounding: input.feedbackGrounding } : {}),
    ...(input.cacheState ? { cache_state: input.cacheState } : {}),
  };
  const trialWindows = [
    ...allTrials.filter(t => t.status === "trial"),
    ...allTrials.filter(t => t.status !== "trial").slice(-3),
  ].map(t => omitEmpty({
    ref: `${t.kind}/${t.name}@v${t.version}`,
    status: t.status,
    remaining: t.status === "trial" ? t.remaining : undefined,
    ...(t.predicate ? { predicate: t.predicate } : { provisional: true }),
    ...(t.predicateEvaluation ? { evaluation: t.predicateEvaluation } : {}),
    ...(t.provisionalComparison ? { comparison: t.provisionalComparison } : {}),
  })).filter(Boolean);
  const shared: Record<string, unknown> = {
    reflect_track: passTrack,
    trigger_signals: input.passSignals,
    ...(typeof input.triggerMode === "string" && input.triggerMode ? { trigger_mode: input.triggerMode } : {}),
    ...(input.evolutionPolicy ? {
      evolution_policy: input.evolutionPolicy.mode === "escalate_higher"
        ? {
          ...input.evolutionPolicy,
          escalation_note: `low_stale_streak=${input.evolutionPolicy.low_stale_streak}; low layers (L1-L3) saturated; prioritize recommended_layers=${(input.evolutionPolicy.recommended_layers ?? []).join(",")} or no_change`,
        }
        : input.evolutionPolicy,
    } : {}),
    ...(passTrack !== "unified" && Array.isArray(brief?.task_demands) && brief.task_demands.length ? { task_demands: brief.task_demands.slice(0, 6) } : {}),
    kernel_cadence: boundary.cadenceSnapshot,
    cadence_and_budget: omitEmpty({
      ...budget,
      unit_turn_budget,
      last_official_eval_s: lastEvalElapsed,
      ...(unitToolSummary ? { last_task_tool_wall_s: unitToolSummary.task_tool_wall_s,
        last_task_tool_calls: unitToolSummary.calls,
        unknown_duration_tools: unitToolSummary.unknown_duration_tools } : {}),
      tokens_by_actor: tokensByActor,
      ...(Number(boundary.cadenceSnapshot?.reviews_since_last_improvement ?? 0) > 0
        ? { reviews_since_last_improvement: Number(boundary.cadenceSnapshot.reviews_since_last_improvement) } : {}),
      ...(Number(boundary.cadenceSnapshot?.consecutive_incomplete_reviews ?? 0) > 0
        ? { consecutive_incomplete_reviews: Number(boundary.cadenceSnapshot.consecutive_incomplete_reviews) } : {}),
    }),
    task_anchor: clip(rawTaskPrompt, 300),
    ...(rawTaskPrompt.length > 300 ? {
      task_anchor_recovery: {
        truncated: true,
        full_chars: rawTaskPrompt.length,
        recovery: "read_process_evidence(source='public', limit=4, from_tail=true, raw=true)",
      },
    } : {}),
    ...(passTrack !== "unified" ? { cross_track_alert: crossTrackAlert(input) } : {}),
    objective_facts: objectiveFacts,
    ...(trialWindows.length > 0 ? { trial_windows: trialWindows } : {}),
    ...frictionSection(system),
    components,
    open_findings: openFindings,
    workflow_use: workflowUse,
    review_continuation: input.reviewContinuation ? omitEmpty(input.reviewContinuation) : undefined,
    run_health: brief?.run_health ? omitEmpty(brief.run_health) : undefined,
    official_eval_budget: brief?.official_eval_budget ? omitEmpty(brief.official_eval_budget) : undefined,
    pass1_handoff: input.pass1Handoff,
    last_review: latestReview,
    ...(input.taskState && Object.keys(input.taskState).length ? { task_state: input.taskState } : {}),
    ...(Array.isArray(input.proposals) && input.proposals.length ? { proposals: input.proposals.slice(-6) } : {}),
    ...(Array.isArray(input.certificates) && input.certificates.length ? { certificates: input.certificates } : {}),
    ...(input.proposalFunnel ? { proposal_funnel: input.proposalFunnel } : {}),
    ...(Array.isArray(input.recentStateUpdates) && input.recentStateUpdates.length
      ? { recent_state_updates: input.recentStateUpdates.slice(-8) } : {}),
    ...(() => {
      const events = Array.isArray(processEvents) ? processEvents as Array<Record<string, any>> : [];
      const orient = events.filter(event => event.type === "orient_decision").slice(-6)
        .map(event => omitEmpty({
          sequence: event.sequence,
          actor: event.actor,
          decision: event.decision,
          reason: clip(event.reason, 120),
          proposal_id: event.proposal_id,
          experiment_id: event.experiment_id,
          probe_tool: event.probe_tool,
        }));
      const probes = events.filter(event => event.type === "probe" && event.actor !== "adapt")
        .map(event => omitEmpty({ sequence: event.sequence, via: "probe", tool: event.tool, exit_code: event.exit_code, timed_out: event.timed_out }));
      const orientProbes = events.filter(event => event.type === "orient_decision" && event.decision === "probe")
        .map(event => omitEmpty({ sequence: event.sequence, via: "orient_next_step", tool: event.probe_tool, reason: clip(event.reason, 80) }));
      const allProbes = [...probes, ...orientProbes].sort((a, b) => Number(a.sequence ?? 0) - Number(b.sequence ?? 0)).slice(-4);
      // Without the signal that triggered it, a diagnosis-driven request reaches the reviewer
      // indistinguishable from a free-roaming one; resolved=false is the host's own verdict on it.
      const evolutionRequests = events.filter(event => event.type === "task_evolution_requested").slice(-2)
        .map(event => omitEmpty({
          sequence: event.sequence,
          reason: clip(event.reason, 120),
          diagnostic_ref: event.diagnostic_ref,
          diagnostic_ref_resolved: event.diagnostic_ref_resolved,
        }));
      // Every trigger path (periodic included) carries the Diagnostics summary from the moment it
      // was judged due, so a clock tick does not reach the reviewer looking indistinguishable from a
      // named bottleneck -- or disguised as one. Counts only, same line TASK already sees.
      const diagnosticContext = typeof boundary.diagnosticContext === "string" && boundary.diagnosticContext
        ? boundary.diagnosticContext : undefined;
      if (!orient.length && !allProbes.length && !evolutionRequests.length && !diagnosticContext) return {};
      return {
        orient_decisions: orient.length ? orient : undefined,
        probe_usage: allProbes.length ? { count: probes.length + orientProbes.length, recent: allProbes } : undefined,
        evolution_requests: evolutionRequests.length ? evolutionRequests : undefined,
        diagnostic_context: diagnosticContext,
      };
    })(),
    ...(input.taskSignals && Object.keys(input.taskSignals).length ? { task_signals: input.taskSignals } : {}),
    ...(input.evolutionEconomics ? { evolution_economics: input.evolutionEconomics } : {}),
  };
  let dossier: Record<string, unknown> = shared;
  const diagnosticsSnapshot = diagnostics;
  const buildEngineeringFields = () => {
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
      const compactBreakdown = (raw: unknown, maxChars = 600): Record<string, unknown> | undefined => {
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
        const entries = Object.entries(raw as Record<string, unknown>);
        if (!entries.length) return undefined;
        const out: Record<string, unknown> = {};
        let used = 0;
        for (const [k, v] of entries) {
          const piece = JSON.stringify({ [k]: v });
          if (Object.keys(out).length > 0 && used + piece.length > maxChars) {
            out.truncated = true;
            break;
          }
          if (typeof v === "string") out[k] = clip(v, 80);
          else out[k] = v;
          used += piece.length;
        }
        return Object.keys(out).length ? out : undefined;
      };
      const rawDiagnostic = String(receipt.error ?? receipt.diagnostic ?? receipt.failure ?? receipt.message ?? metrics.error ?? "");
      return omitEmpty({
        iter: receiptIter,
        parent: receipt.parent ?? boundary.cadenceSnapshot?.parent ?? task?.facts?.parent,
        sha8: sha ? sha.slice(0, 8) : undefined,
        valid: receipt.valid, score: receipt.score ?? (receipt as Record<string, unknown>)["relative" + "_score"] ?? metrics.score ?? receipt.official_score,
        decision: receipt.decision,
        failure_kind: receipt.failure_kind ?? metrics.failure_kind,
        timed_out: receipt.timed_out === true || metrics.timed_out === true ? true : undefined,
        eval_s: lastEvalElapsed,
        code_bytes: metrics.code_bytes ?? receipt.code_bytes ?? receipt.code_size,
        diff,
        public_breakdown: compactBreakdown(receipt.public_breakdown ?? brief?.latest_public_breakdown, 600),
        hypothesis: receipt.hypothesis ?? task?.hypothesis,
        diagnostic: clip(rawDiagnostic, 400),
        ...(rawDiagnostic.length > 400 ? {
          diagnostic_recovery: {
            truncated: true,
            full_chars: rawDiagnostic.length,
            recovery: "read_process_evidence(source='process', event_type='receipt', from_tail=true, raw=true)",
          },
        } : {}),
      });
    })();
    const repeatedFailureSignatures = (diagnosticsSnapshot?.stagnation?.repeatedFailureSignatures ?? []).map((item: Record<string, any>) =>
      ({ signature: clip(item.signature, 80), count: item.count })).slice(0, 5);
    const recentChecks = (checks ?? []).filter((check: Record<string, any>) => typeof check.status === "string" && check.status !== "supported" && check.status !== "ok");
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
    return {
      latest_receipt: latestReceipt,
      pinned_experiment: compactPinned,
      unit_friction: omitEmpty({
        tool_totals: unitToolSummary && unitToolSummary.calls ? unitToolSummary.by_tool.map((entry: Record<string, any>) => `${entry.tool}:${entry.calls}${entry.failures ? `(${entry.failures}fail)` : ""}`).join(" ") : friction.tool_totals,
        repeated_ops: friction.repeated_ops,
        failures: friction.failures,
        slow_calls: friction.slow_calls,
      }),
      recent_failures_and_checks: omitEmpty({
        failure_signatures: repeatedFailureSignatures,
        recent_checks: flaggedChecks.length ? flaggedChecks.map((check: Record<string, any>) => ({ sequence: check.sequence, memory: check.memory, status: check.status, witness: clip(check.witness, 80) })) : undefined,
        local_ok_official_failed: input.localOkOfficialFailedCount,
      }),
      workspace_delta: input.workspacePolicy ? workspaceDelta(input.workspaceRoot, input.listWorkspaceFiles) : undefined,
      artifact_digest: brief?.artifact_digest ? omitEmpty(brief.artifact_digest) : undefined,
      task_experiments: input.experimentLedger && (
        input.experimentLedger.local_count > 0
        || (input.experimentLedger.active_branches?.length ?? 0) > 0
        || (input.experimentLedger.refuted_directions?.length ?? 0) > 0
        || (input.experimentLedger.agent_requests?.length ?? 0) > 0
      ) ? omitEmpty(input.experimentLedger) : undefined,
    };
  };
  if (passTrack === "engineering_l1_l3") {
    dossier = {
      ...shared,
      ...buildEngineeringFields(),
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
    const activeWorkflow = typeof system.activeWorkflow === "function"
      ? (() => {
          const wf = system.activeWorkflow();
          return wf ? { name: wf.name, version: wf.version, is_default: Boolean(wf.isDefault) } : undefined;
        })()
      : undefined;
    const allLiveItems: Array<Record<string, any>> = system.store.list();
    const availableSubagents = allLiveItems
      .filter((item: Record<string, any>) => item.kind === "subagent" && !item.retired && (item.status === "active" || item.status === "probation"))
      .map((item: Record<string, any>) => ({ id: `subagent/${item.name}@v${item.version}`, summary: clip(item.summary, 80) }));
    const methodPriors = allLiveItems
      .filter((item: Record<string, any>) => item.kind === "skill" && item.layer === "L4" && !item.retired && (item.status === "active" || item.status === "probation"))
      .map((item: Record<string, any>) => ({ id: `skill/${item.name}@v${item.version}`, ...(item.when ? { when: item.when } : {}), summary: clip(item.summary, 80) }));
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
    const recentExperiments = Array.isArray(input.experimentOutcomes) && input.experimentOutcomes.length
      ? input.experimentOutcomes.slice(-4).map((o: Record<string, any>) => formatExperimentOutcome(o))
      : undefined;
    const activeOrchTrial = (input.system.trials?.all?.() ?? []).find(
      (trial: any) => trial?.kind === "orchestration" && trial?.status === "trial" && Number(trial?.remaining ?? 0) > 0,
    );
    const unsettledHypothesis = omitEmpty({
      ...(compactPinnedStrategy ? { pinned_experiment: `${compactPinnedStrategy.id} (age ${compactPinnedStrategy.age ?? 0}/${compactPinnedStrategy.ttl ?? "?"})` } : {}),
      ...(activeOrchTrial ? { active_trial: `orchestration/${activeOrchTrial.name}@v${activeOrchTrial.version} (remaining=${activeOrchTrial.remaining})` } : {}),
    });
    dossier = {
      ...shared,
      ...(passTrack === "unified" ? buildEngineeringFields() : {}),
      trajectory_ledger: ledger,
      domain_strategy_brief: strategyBrief.domain_strategy_brief ? omitEmpty(strategyBrief.domain_strategy_brief) : undefined,
      search_topology: omitEmpty({
        pareto_anchors: anchors.map((anchor: Record<string, any>) => anchor.label ?? anchor),
        branches_explored: topology.branches_explored,
        recent_4_outcomes: topology.recent_4_outcomes,
        early_vs_late_gain: topology.early_vs_late_gain,
        workspace_draft_differs_from_best: topology.workspace_draft_differs_from_best,
        edit_mix: topology.edit_mix,
        structure_counts: topology.structure_counts,
        recent_structure: topology.recent_structure,
        cost_gain_summary: topology.cost_gain_summary,
        evidence_and_noise: topology.evidence_and_noise,
        plateau_active: topology.plateau_active,
        plateau_suppressed_by: topology.plateau_suppressed_by,
        best_public_breakdown: (() => {
          const raw = brief?.best_public_breakdown;
          if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
          const entries = Object.entries(raw as Record<string, unknown>);
          if (!entries.length) return undefined;
          const out: Record<string, unknown> = {};
          let used = 0;
          for (const [k, v] of entries) {
            const piece = JSON.stringify({ [k]: v });
            if (Object.keys(out).length > 0 && used + piece.length > 600) {
              out.truncated = true;
              break;
            }
            out[k] = typeof v === "string" ? clip(v, 80) : v;
            used += piece.length;
          }
          return Object.keys(out).length ? out : undefined;
        })(),
      }),
      control_surface: omitEmpty({
        wired_keys: input.wiredControlKeys,
        effective: effectiveControls,
        effective_sources: input.effectiveControlSources,
        control_conflicts: input.controlConflicts,
        valid_domains: (() => {
          const raw = strategyBrief.control_valid_domains;
          if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
          const out: Record<string, unknown> = {};
          for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
            if (Array.isArray(val) && val.length > 10) {
              const isHashLike = (v: unknown) => typeof v === "string" && /^[0-9a-f]{7,64}$/i.test(v);
              const semantic = val.filter(v => !isHashLike(v));
              const hashes = val.filter(isHashLike);
              if (hashes.length > 4) {
                out[key] = [...semantic, ...hashes.slice(0, 4)];
                out[`${key}_more_hashes`] = hashes.length - 4;
                continue;
              }
            }
            out[key] = val;
          }
          return out;
        })(),
        active_orchestration: orchestrationSummary,
        active_workflow: activeWorkflow,
        unsettled_hypothesis: unsettledHypothesis,
        prior_strategy_trials: priorStrategyTrials,
        review_policy: boundary.policy,
      }),
      l4_and_continuity: omitEmpty({
        consults_total: consultsTotal,
        available_subagents: availableSubagents,
        method_priors: methodPriors,
        l4_components: l4Components.map(component => ({ id: component.id, layer: component.layer, status: component.status, used: component.used, errors: component.errors })),
        confirmed_facts: confirmed,
        refuted_directions: refuted,
        pinned_experiment: compactPinnedStrategy,
        recent_experiments: recentExperiments,
        active_trial_summary: continuity?.capability?.activeTrialSummary,
      }),
      task_experiments: input.experimentLedger && (
        input.experimentLedger.local_count > 0
        || (input.experimentLedger.active_branches?.length ?? 0) > 0
        || (input.experimentLedger.refuted_directions?.length ?? 0) > 0
        || (input.experimentLedger.agent_requests?.length ?? 0) > 0
      ) ? omitEmpty(input.experimentLedger) : undefined,
    };
  }
  // Drop keys whose value is entirely empty (e.g. an all-empty recent_failures_and_checks or search_topology).
  for (const key of Object.keys(dossier)) {
    if (key === "objective_facts") continue;
    const value = dossier[key];
    if (value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length > 0
      && Object.values(value).every(child => child === undefined || child === null || child === "")) {
      delete dossier[key];
    }
  }
  // ---- hard budget guard: trim in order diagnostic -> fold non-anchor ledger -> truncate used_units ----
  // Preserve objective_facts verbatim (including zero-valued categories per Constitution Article 4).
  const clean = () => {
    const out = (omitEmpty(dossier) ?? {}) as Record<string, unknown>;
    if (dossier.objective_facts !== undefined) out.objective_facts = dossier.objective_facts;
    return out;
  };
  const serialize = (value: unknown) => JSON.stringify(value);
  let output = serialize(clean());
  if (output.length <= limit) return output;
  // 1. trim the latest_receipt diagnostic to 120 chars
  if (dossier.latest_receipt && typeof (dossier.latest_receipt as Record<string, unknown>).diagnostic === "string") {
    const lr = dossier.latest_receipt as Record<string, unknown>;
    const curDiag = String(lr.diagnostic);
    if (curDiag.length > 120) {
      lr.diagnostic = clip(curDiag, 120);
      if (!lr.diagnostic_recovery) {
        lr.diagnostic_recovery = {
          truncated: true,
          full_chars: curDiag.length,
          recovery: "read_process_evidence(source='process', event_type='receipt', from_tail=true, raw=true)",
        };
      }
    }
    output = serialize(clean());
  }
  // 2. fold the middle non-anchor ledger lines of the strategy track (ledger is a string[] array)
  const collapseLedger = (lines: string[], keepFn: (line: string, index: number) => boolean): string[] => {
    const out: string[] = [];
    let foldedRun = 0;
    const flush = () => {
      if (foldedRun > 0) {
        out.push(`... (${foldedRun} middle rows folded)`);
        foldedRun = 0;
      }
    };
    lines.forEach((line, index) => {
      if (keepFn(line, index)) {
        flush();
        out.push(line);
      } else {
        foldedRun++;
      }
    });
    flush();
    return out;
  };
  const isAnchorLine = (line: string, anchorIters: Set<number>) => {
    const match = /^it(\d+)/.exec(line);
    return Boolean(match && anchorIters.has(Number(match[1])));
  };
  if (output.length > limit && Array.isArray(dossier.trajectory_ledger)) {
    const lines = dossier.trajectory_ledger as string[];
    const anchorIters = new Set<number>(((dossier.search_topology as any)?.pareto_anchors ?? [])
      .map((label: unknown) => Number(/(?:^|[\s,(])it(\d+)/.exec(String(label))?.[1] ?? NaN)).filter(Number.isFinite));
    const keep = new Set<number>([0, 1, lines.length - 2, lines.length - 1].filter(index => index >= 0 && index < lines.length));
    lines.forEach((line, index) => { if (isAnchorLine(line, anchorIters)) keep.add(index); });
    const last14 = Math.max(0, lines.length - 14);
    dossier.trajectory_ledger = lines.map((line, index) => keep.has(index) || index >= last14 ? line : `it${/^it(\d+)/.exec(line)?.[1] ?? "?"} | (folded)`);
    output = serialize(clean());
  }
  // 2b. progressive folding of trajectory_ledger before dropping whole sections
  if (output.length > limit && Array.isArray(dossier.trajectory_ledger) && (dossier.trajectory_ledger as string[]).length > 6) {
    const rawLines = (dossier.trajectory_ledger as string[]).filter(line => !/^\.\.\.\s*\(\d+ middle rows folded\)$/.test(line) && !/\|\s*\(folded\)$/.test(line));
    const anchorIters = new Set<number>(((dossier.search_topology as any)?.pareto_anchors ?? [])
      .map((label: unknown) => Number(/(?:^|[\s,(])it(\d+)/.exec(String(label))?.[1] ?? NaN)).filter(Number.isFinite));
    if (rawLines.length > 0) {
      dossier.trajectory_ledger = collapseLedger(rawLines, (line, index) => index === 0 || isAnchorLine(line, anchorIters) || index >= rawLines.length - 6);
      output = serialize(clean());
    }
    if (output.length > limit && rawLines.length > 4) {
      dossier.trajectory_ledger = collapseLedger(rawLines, (line, index) => isAnchorLine(line, anchorIters) || index >= rawLines.length - 4);
      output = serialize(clean());
    }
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
    if (rawTaskPrompt.length > 160) {
      dossier.task_anchor = clip(dossier.task_anchor, 160);
      dossier.task_anchor_recovery = {
        truncated: true,
        full_chars: rawTaskPrompt.length,
        recovery: "read_process_evidence(source='public', limit=4, from_tail=true, raw=true)",
      };
    } else {
      dossier.task_anchor = clip(dossier.task_anchor, 160);
    }
    output = serialize(clean());
  }
  if (output.length > limit) {
    (dossier as Record<string, unknown>).components = ((dossier.components as Array<Record<string, any>>) ?? []).slice(0, 10);
    output = serialize(clean());
  }
  // Keep the factual feedback spine recoverable even when optional sections swamp the
  // global budget. Its strings are locally bounded above; no global allowance is added.
  if (output.length > limit && workflowUse) {
    const { component, executed, settlement, last_boundary, recovery } = workflowUse;
    dossier.workflow_use = omitEmpty({ component, executed, settlement, last_boundary, recovery });
    output = serialize(clean());
  }
  // 4b. compact large structured sections internally before dropping any whole section
  if (output.length > limit && dossier.latest_receipt && typeof dossier.latest_receipt === "object" && !Array.isArray(dossier.latest_receipt)) {
    const lr = { ...(dossier.latest_receipt as Record<string, unknown>) };
    delete lr.public_breakdown;
    if (typeof lr.hypothesis === "string") lr.hypothesis = clip(lr.hypothesis, 80);
    if (typeof lr.diagnostic === "string") lr.diagnostic = clip(lr.diagnostic, 120);
    dossier.latest_receipt = lr;
    output = serialize(clean());
  }
  if (output.length > limit && Array.isArray(dossier.components)) {
    const allComps = dossier.components as Array<Record<string, any>>;
    const liveComps = allComps.filter(c => c && c.status !== "historical");
    dossier.components = (liveComps.length ? liveComps : allComps).slice(0, 10);
    output = serialize(clean());
  }
  if (output.length > limit && Array.isArray(dossier.trial_windows)) {
    const tw = dossier.trial_windows as Array<Record<string, any>>;
    const activeTw = tw.filter(t => t && t.status === "trial");
    const settledTw = tw.filter(t => t && t.status !== "trial").slice(-2);
    dossier.trial_windows = [...activeTw, ...settledTw].map(t => {
      const next: Record<string, unknown> = { ...t };
      if (t.comparison && typeof t.comparison === "object" && !Array.isArray(t.comparison)) {
        const cmp = t.comparison as Record<string, unknown>;
        next.comparison = omitEmpty({
          abs_delta_vs_best: cmp.abs_delta_vs_best,
          valid_units: cmp.valid_units,
          total_units: cmp.total_units,
          interventions: cmp.interventions,
        });
      }
      if (t.evaluation && typeof t.evaluation === "object" && !Array.isArray(t.evaluation)) {
        const ev = t.evaluation as Record<string, unknown>;
        next.evaluation = omitEmpty({
          satisfied: ev.satisfied,
          reason: ev.reason,
          observed: ev.observed,
          anchor: ev.anchor,
        });
      }
      return omitEmpty(next);
    }).filter(Boolean);
    output = serialize(clean());
  }
  if (output.length > limit && dossier.l4_and_continuity && typeof dossier.l4_and_continuity === "object" && !Array.isArray(dossier.l4_and_continuity)) {
    const l4 = { ...(dossier.l4_and_continuity as Record<string, unknown>) };
    if (Array.isArray(l4.recent_experiments)) {
      l4.recent_experiments = (l4.recent_experiments as unknown[]).slice(-2).map(item => clip(item, 140));
    }
    if (Array.isArray(l4.confirmed_facts)) {
      l4.confirmed_facts = (l4.confirmed_facts as unknown[]).slice(-2).map(item => clip(item, 80));
    }
    if (Array.isArray(l4.refuted_directions)) {
      l4.refuted_directions = (l4.refuted_directions as unknown[]).slice(-2).map(item => clip(item, 80));
    }
    if (Array.isArray(l4.available_subagents)) {
      l4.available_subagents = (l4.available_subagents as Array<Record<string, unknown>>).map(s => ({ ...s, ...(s.summary !== undefined ? { summary: clip(s.summary, 50) } : {}) }));
    }
    if (Array.isArray(l4.method_priors)) {
      l4.method_priors = (l4.method_priors as Array<Record<string, unknown>>).map(m => ({ ...m, ...(m.summary !== undefined ? { summary: clip(m.summary, 50) } : {}) }));
    }
    dossier.l4_and_continuity = omitEmpty(l4);
    output = serialize(clean());
  }
  if (output.length > limit && Array.isArray(dossier.trajectory_ledger)) {
    const rawLines = (dossier.trajectory_ledger as string[]).filter(line => !/^\.\.\.\s*\(\d+ middle rows folded\)$/.test(line) && !/\|\s*\(folded\)$/.test(line));
    const anchorIters = new Set<number>(((dossier.search_topology as any)?.pareto_anchors ?? [])
      .map((label: unknown) => Number(/(?:^|[\s,(])it(\d+)/.exec(String(label))?.[1] ?? NaN)).filter(Number.isFinite));
    if (rawLines.length > 0) {
      dossier.trajectory_ledger = collapseLedger(rawLines, (line, index) => isAnchorLine(line, anchorIters) || index >= rawLines.length - 3)
        .map(line => clip(line, 110));
      output = serialize(clean());
    }
  }
  // 5. last resort: drop whole top-level sections (largest first) until the serialized dossier fits.
  //    Never byte-slice the JSON — a truncated object is not parseable by the ADAPT pass.
  const omittedSections: string[] = [];
  const protectedSections = passTrack === "unified"
    ? new Set(["workflow_use", "review_continuation", "task_experiments", "task_demands", "trigger_mode", "trajectory_ledger", "objective_facts", "trial_windows", "evolution_policy", "control_surface", "l4_and_continuity", "components", "latest_receipt"])
    : new Set(["workflow_use", "review_continuation", "task_experiments", "task_demands", "trigger_mode", "trajectory_ledger", "control_surface", "l4_and_continuity"]);
  // friction_counts is the newest section, so it yields before any older section is dropped.
  if (output.length > limit && dossier.friction_counts !== undefined) {
    delete dossier.friction_counts;
    omittedSections.push("friction_counts");
    output = serialize(clean());
  }
  // In compact dual_track passes under tight 6000-char caps, shed redundant objective_facts/trial_windows
  // before dropping control_surface or l4_and_continuity (unified mode keeps them protected).
  if (output.length > limit && passTrack !== "unified") {
    for (const redundant of ["objective_facts", "trial_windows"]) {
      if (output.length <= limit) break;
      if (dossier[redundant] !== undefined) {
        delete dossier[redundant];
        omittedSections.push(redundant);
        output = serialize(clean());
      }
    }
  }
  if (output.length > limit) {
    const keepOrder = ["reflect_track", "trigger_signals", "kernel_cadence", "cadence_and_budget", "components", "latest_receipt", "task_state", "proposals", "trajectory_ledger"];
    const lowerPriority = new Set(["workspace_delta", "recent_state_updates", "search_topology", "task_signals", "proposal_funnel", "orient_decisions"]);
    for (const key of Object.keys(clean()).sort((a, b) => {
      const aLow = lowerPriority.has(a) ? 0 : 1;
      const bLow = lowerPriority.has(b) ? 0 : 1;
      if (aLow !== bLow) return aLow - bLow;
      return serialize((clean() as any)[b]).length - serialize((clean() as any)[a]).length;
    })) {
      if (output.length <= limit) break;
      if (protectedSections.has(key)) continue;
      if (keepOrder.includes(key) && Object.keys(clean()).length <= keepOrder.length + 2) continue;
      const candidate = clean() as Record<string, unknown>;
      delete candidate[key];
      const next = serialize(candidate);
      if (next.length < output.length) { dossier = candidate; omittedSections.push(key); output = next; }
    }
  }
  if (output.length > limit) {
    // Last resort: the top-level sections are still too large. Drop the largest sections first (so a
    // faithful trajectory_ledger survives over components/cadence), then bound what remains; the
    // JSON object stays parseable — it is never byte-sliced.
    const minimal = clean() as Record<string, unknown>;
    for (const key of Object.keys(minimal).sort((a, b) => serialize(minimal[b]).length - serialize(minimal[a]).length)) {
      if (serialize(minimal).length <= limit) break;
      if (key === "workflow_use") continue;
      delete minimal[key];
      if (!omittedSections.includes(key)) omittedSections.push(key);
    }
    dossier = minimal;
    output = serialize(minimal);
  }
  if (omittedSections.length > 0) {
    // Guarantee omitted_sections is never silently dropped: if appending it pushes the dossier
    // over `limit`, drop the largest remaining non-workflow_use section until the notice fits.
    let current = clean() as Record<string, unknown>;
    while (serialize({ ...current, omitted_sections: omittedSections }).length > limit) {
      const droppable = Object.keys(current)
        .filter(key => key !== "workflow_use" && key !== "omitted_sections")
        .sort((a, b) => {
          const aProt = protectedSections.has(a) ? 1 : 0;
          const bProt = protectedSections.has(b) ? 1 : 0;
          if (aProt !== bProt) return aProt - bProt;
          return serialize(current[b]).length - serialize(current[a]).length;
        });
      const victim = droppable[0];
      if (!victim) break;
      delete current[victim];
      if (!omittedSections.includes(victim)) omittedSections.push(victim);
    }
    dossier = current;
    const withOmitted = { ...clean(), omitted_sections: omittedSections };
    const candidate = serialize(withOmitted);
    output = candidate.length <= limit ? candidate : serialize({ omitted_sections: omittedSections });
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
