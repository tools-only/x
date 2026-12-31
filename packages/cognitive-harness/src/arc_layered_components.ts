import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { POLICY_FORMAT, SOURCE_BYTES, WORKFLOW_FORMAT } from "./layered_orchestration_contract.ts";
import { isValidScopeInput, normalizeScope, type CapabilityLayer, type ScopeInput } from "./capability_model.ts";
import type { ChangeMetadata } from "./kernel/evolution_gate.ts";

type SourceFormat = typeof POLICY_FORMAT | typeof WORKFLOW_FORMAT;
const validFormat = (kind: Kind, format: unknown) => format === undefined || kind === "orchestration" && (format === POLICY_FORMAT || format === WORKFLOW_FORMAT);

export type Kind = "memory" | "skill" | "prompt" | "subagent" | "tool" | "orchestration";
export type VerifyRuleInput = string | { when: string; assert: string } | { kind: "tool_check"; tool: string };
export type ProofResult = { outcome: "supported" | "counterexample" | "unknown"; evidenceRefs: string[]; witness?: string };
export type LifecycleStatus = "active" | "provisional" | "confirmed" | "contradicted" | "probation" | "semantic_suspect" | "quarantined" | "review_due" | "variant_broken" | "dormant";
export interface SkillAdmissionResult { admissible: boolean; surface: "active_panel" | "index_only" | "suppressed"; reason: string; conflictsWith?: string }
export interface ScopeTransitionPolicy { keepActiveOnTransfer?: (item: Component) => boolean; sameScopeLocalOnly?: boolean }
export type Component = { id?: string; kind: Kind; name: string; version: number; body: string; summary: string; hash: string; format?: SourceFormat; verify?: Record<string, string>; retired?: boolean; layer?: CapabilityLayer; scope?: "level" | "game" | "library"; status?: LifecycleStatus; last_promoted_level?: number; when?: string; out_branch?: string; _host?: HostBindingMeta; change_meta?: ChangeMetadata };
export type BindingState = "bound" | "partial" | "unbound" | "stale_ref" | "invalid_fallback";
/** The review pass that published a version, as the host observed it. */
export type PublishingPass = {
  boundary_sequence: number;
  review_boundary: number;
  pass: number;
  reflect_track: string;
  trigger_mode?: string;
  trigger_signals: string[];
  /** Absent when the pass named no friction. */
  diagnostic_ref?: string;
  diagnostic_ref_resolved?: boolean;
};
export type HostBindingMeta = {
  /** Absent on versions no review pass published, and on records older than this field. */
  opened_by?: PublishingPass;
  proof?: ProofResult & { counterexample?: ProofResult };
  refs?: Array<{ kind: Kind; name: string; version?: number; callable?: string; resolved: boolean }>;
  binding_state?: BindingState;
  binding_note?: string;
  auto_scope?: Record<string, unknown>;
  compiled?: Record<string, unknown>;
  offload_verified?: boolean;
};
/** `opened_by` describes one version record, so a copy of the rest must not carry it along. */
export function withoutOpenedBy(meta: HostBindingMeta | undefined): HostBindingMeta | undefined {
  if (!meta?.opened_by) return meta;
  const { opened_by: _, ...rest } = meta;
  return Object.keys(rest).length ? rest : undefined;
}
/** The record as the model may see it: publisher provenance is host bookkeeping. */
export const agentView = (item: Component): Component =>
  item._host?.opened_by ? { ...item, _host: withoutOpenedBy(item._host) } : item;
export type RefinementEvent = {
  id: string;
  t: string;
  actor: "task" | "adapt" | "host_auto";
  trigger: string;
  target: string;
  op: ReflectOp;
  prev_version: number | null;
  evidence?: string;
  outcome?: { settled_step?: number; used?: boolean; changed_action?: boolean; delta_summary?: string };
};
export type ReflectOp = "define" | "redefine" | "restore" | "add" | "revise" | "retire" | "merge" | "promote" | "demote";
export type StatsBucket = { invocations: number; ok: number; action_producing: number; reads: number; failures: number;
  post_call_new_states?: number; post_call_manual_rescans?: number; semantic_anomalies?: number };
export type LineageVerdict = "trial" | "promoted" | "rejected" | "rolled_back" | "epistemic_falsified" | "superseded" | "inconclusive";
export type TrialMetricsSnapshot = {
  actions: number;
  level_ups: number;
  new_states: number;
  voluntary_resets: number;
  same_repeats: number;
  deaths: number;
  guard_blocks: number;
  guard_overrides: number;
};
export type LineageEntry = {
  id: string;
  kind: Kind;
  name: string;
  version: number;
  parent_version: number | null;
  level: number;
  step: number;
  body_hash: string;
  hypothesis_tag: string;
  failure_signature?: string;
  verdict: LineageVerdict;
  trial_metrics?: TrialMetricsSnapshot;
  baseline_metrics?: { new_state_rate: number; churn_rate: number };
  witness_steps?: number[];
  note?: string;
  updated_at: string;
};
export type CompositionCaller = { kind: Kind; name: string; version: number; fn?: string } | { kind: "external"; name: null; version: null; fn?: never };
export type CompositionEdge = {
  caller: CompositionCaller;
  callee: { kind: Kind; name: string; version: number; fn?: string };
  ok: boolean;
  count: number;
  first_at: string;
  last_at: string;
};
export type GuardComplianceBucket = { blocked: number; overridden: number; override_progress: number; override_negative: number };
export type ComponentStats = {
  defined_level: number; updated_level: number; defined_step: number; updated_step: number;
  last_used_level?: number; last_used_step?: number;
  by_level: Record<string, StatsBucket>; total: StatsBucket;
  consecutive_failures: number; last_failure_witness?: string;
  consecutive_publish_failures: number; last_publish_error?: string;
  compliance?: GuardComplianceBucket;
  compliance_by_level?: Record<string, GuardComplianceBucket>;
};
const DEFAULT_LIMITS: Partial<Record<Kind, number>> = { skill: 4000, prompt: 600, subagent: 1500, tool: 10000, orchestration: 800 };
export type LayeredComponentsOptions = { limits?: Partial<Record<Kind, number | null>> };
const NAME = /^[a-z][a-z0-9_]{0,40}$/;
/**
 * Postel normalization for component names: a model that names a component "My-Tool" or
 * "  guard.check " is expressing intent, not a serialization detail. Lowercase, map every run of
 * non-alphanumeric characters to `_`, collapse and trim underscores, prefix `c_` when the result
 * does not start with a letter, and clamp to the 41-character limit. Idempotent.
 */
export function normalizeComponentName(name: unknown): string {
  const folded = String(name ?? "").trim().toLowerCase().replace(/[^a-z0-9_]+/g, "_").replace(/_+/g, "_").replace(/^_+|_+$/g, "");
  if (!folded) return "";
  return (/^[a-z]/.test(folded) ? folded : `c_${folded}`).slice(0, 41).replace(/_+$/, "");
}
const emptyBucket = (): StatsBucket => ({ invocations: 0, ok: 0, action_producing: 0, reads: 0, failures: 0 });
const nowIso = () => new Date().toISOString();
export const componentBodyHash = (body: string, verify?: Record<string, string>, format?: SourceFormat) => {
  const entries = verify ? Object.entries(verify).sort(([a], [b]) => a.localeCompare(b)) : [];
  const payload = entries.length ? `${body}\0${JSON.stringify(entries)}` : body;
  return createHash("sha256").update(format === undefined ? payload : `${format}\0${payload}`).digest("hex");
};
const digest = componentBodyHash;
const COORD_LITERAL_PATTERNS: RegExp[] = [
  /\bx\s*=\s*\d+\s*,\s*y\s*=\s*\d+/i,
  /\by\s*=\s*\d+\s*,\s*x\s*=\s*\d+/i,
  /\b(?:row|r)\s*=\s*\d+\s*,\s*(?:col|c)\s*=\s*\d+/i,
  /\b(?:col|c)\s*=\s*\d+\s*,\s*(?:row|r)\s*=\s*\d+/i,
  /\[\s*\d+\s*\]\s*\[\s*\d+\s*\]/,
  /\[\s*\d+\s*,\s*\d+\s*\]/,
  /(?<![A-Za-z0-9_])\(\s*\d+\s*,\s*\d+\s*\)/,
];
/** Return true when a component body avoids hardcoded 2D coordinates so it can transfer optimistically across levels. */
export function isCoordinateFree(body: string): boolean {
  if (!body.trim()) return false;
  return !COORD_LITERAL_PATTERNS.some(pattern => pattern.test(body));
}
function scanTopLevel(expr: string): { hasIfElse: boolean; hasOr: boolean; andClauses: string[] } {
  let depth = 0;
  let quote: string | null = null;
  let hasIf = false;
  let hasElse = false;
  let hasOr = false;
  const andClauses: string[] = [];
  let start = 0;
  for (let i = 0; i < expr.length; i += 1) {
    const ch = expr[i];
    if (quote) {
      if (ch === "\\" && i + 1 < expr.length) { i += 1; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch === "(" || ch === "[" || ch === "{") { depth += 1; continue; }
    if ((ch === ")" || ch === "]" || ch === "}") && depth > 0) { depth -= 1; continue; }
    if (depth !== 0) continue;
    if (/[A-Za-z_]/.test(ch) && (i === 0 || !/[A-Za-z0-9_]/.test(expr[i - 1]))) {
      let j = i + 1;
      while (j < expr.length && /[A-Za-z0-9_]/.test(expr[j])) j += 1;
      const word = expr.slice(i, j);
      if (word === "if") hasIf = true;
      else if (word === "else" && hasIf) hasElse = true;
      else if (word === "or") hasOr = true;
      else if (word === "and") {
        andClauses.push(expr.slice(start, i).trim());
        start = j;
      }
      i = j - 1;
    }
  }
  andClauses.push(expr.slice(start).trim());
  return { hasIfElse: hasIf && hasElse, hasOr, andClauses };
}
const OUTCOME_REF = /\b(?:after_frame|frame_diff|result|changed)\b|\bdiff\s*\(/;
export function normalizeVerifyExpr(raw: VerifyRuleInput): string {
  if (raw && typeof raw === "object" && "kind" in raw) {
    if (raw.kind !== "tool_check" || !NAME.test(raw.tool)) throw Error("invalid tool check reference");
    return `check:tool:${raw.tool}`;
  }
  if (raw && typeof raw === "object" && "when" in raw) {
    const whenExpr = String(raw.when ?? "").trim();
    const assertExpr = String(raw.assert ?? "").trim();
    if (!whenExpr || !assertExpr || whenExpr.includes("\n") || assertExpr.includes("\n"))
      throw Error("verify expression must be one line of 1–320 characters");
    const formatted = `(${assertExpr}) if (${whenExpr}) else None`;
    if (formatted.length > 320) throw Error("verify expression must be one line of 1–320 characters");
    return formatted;
  }
  let expr = String(raw ?? "").trim();
  if (expr.startsWith("check:")) {
    if (!/^check:tool:[a-z][a-z0-9_]{0,40}$/.test(expr)) throw Error("invalid tool check reference");
    return expr;
  }
  if (!expr || expr.includes("\n")) throw Error("verify expression must be one line of 1–320 characters");
  const { hasIfElse, hasOr, andClauses } = scanTopLevel(expr);
  if (!hasIfElse && !hasOr && andClauses.length >= 2) {
    const guardParts: string[] = [];
    let splitIdx = 0;
    for (; splitIdx < andClauses.length; splitIdx += 1) {
      const clause = andClauses[splitIdx];
      if (clause && /\bt\.action\b/.test(clause) && !OUTCOME_REF.test(clause)) guardParts.push(clause);
      else break;
    }
    const assertParts = andClauses.slice(splitIdx).filter(Boolean);
    if (guardParts.length > 0 && assertParts.length > 0) {
      expr = `(${assertParts.join(" and ")}) if (${guardParts.join(" and ")}) else None`;
    }
  }
  if (expr.length > 320) throw Error("verify expression must be one line of 1–320 characters");
  return expr;
}
const cleanVerify = (kind: Kind, verify?: Record<string, VerifyRuleInput>) => {
  if (verify === undefined) return undefined;
  if (kind !== "memory") throw Error("verify is supported on memory components only");
  const entries = Object.entries(verify);
  if (!entries.length) return undefined;
  if (entries.length > 6) throw Error("verify supports at most 6 rules");
  const cleaned: Record<string, string> = {};
  for (const [key, rawExpr] of entries.sort(([a], [b]) => a.localeCompare(b))) {
    if (!NAME.test(key)) throw Error("verify rule name must be lowercase letters, digits or underscore");
    cleaned[key] = normalizeVerifyExpr(rawExpr);
  }
  return cleaned;
};

export class LayeredComponents {
  private heads = new Map<string, number>();
  private metrics = new Map<string, ComponentStats>();
  private lineage: LineageEntry[] = [];
  private edges: CompositionEdge[] = [];
  private refinementSeq = 0;
  private readonly limits: Partial<Record<Kind, number | null>>;
  constructor(readonly root: string, options: LayeredComponentsOptions = {}) {
    this.limits = { ...DEFAULT_LIMITS, ...options.limits };
    mkdirSync(root, { recursive: true });
    const path = join(root, "HEAD.json");
    if (existsSync(path)) this.heads = new Map(Object.entries(JSON.parse(readFileSync(path, "utf8"))));
    const statsPath = join(root, "stats.json");
    if (existsSync(statsPath)) this.metrics = new Map(Object.entries(JSON.parse(readFileSync(statsPath, "utf8"))));
    const lineagePath = join(root, "lineage.json");
    if (existsSync(lineagePath)) {
      try {
        const loaded = JSON.parse(readFileSync(lineagePath, "utf8"));
        if (Array.isArray(loaded)) this.lineage = loaded;
      } catch {}
    }
    const edgesPath = join(root, "composition_edges.json");
    if (existsSync(edgesPath)) {
      try {
        const loaded = JSON.parse(readFileSync(edgesPath, "utf8"));
        if (Array.isArray(loaded)) this.edges = loaded;
      } catch {}
    }
    if (existsSync(this.refinementPath()))
      for (const line of readFileSync(this.refinementPath(), "utf8").split("\n")) {
        if (!line.trim()) continue;
        const match = /^refine_(\d+)$/.exec((JSON.parse(line) as RefinementEvent).id ?? "");
        if (match) this.refinementSeq = Math.max(this.refinementSeq, Number(match[1]));
      }
  }
  async transaction<T>(apply: (store: LayeredComponents) => Promise<T>): Promise<T> {
    const staging = `${this.root}.staging-${randomUUID()}`;
    const backup = `${this.root}.backup-${randomUUID()}`;
    cpSync(this.root, staging, { recursive: true });
    try {
      const staged = new LayeredComponents(staging, { limits: this.limits });
      const result = await apply(staged);
      renameSync(this.root, backup);
      try { renameSync(staging, this.root); }
      catch (error) { renameSync(backup, this.root); throw error; }
      this.heads = staged.heads;
      this.metrics = staged.metrics;
      this.lineage = staged.lineage;
      this.edges = staged.edges;
      this.refinementSeq = staged.refinementSeq;
      rmSync(backup, { recursive: true, force: true });
      return result;
    } finally { rmSync(staging, { recursive: true, force: true }); }
  }
  private key(kind: Kind, name: string) { return `${kind}/${name}`; }
  private path(kind: Kind, name: string, version: number) { return join(this.root, kind, name, `v${version}.json`); }
  private saveStats() {
    const file = join(this.root, "stats.json"), temp = `${file}.tmp`;
    writeFileSync(temp, JSON.stringify(Object.fromEntries(this.metrics)), "utf8");
    renameSync(temp, file);
  }
  private saveLineage() {
    const file = join(this.root, "lineage.json"), temp = `${file}.tmp`;
    writeFileSync(temp, JSON.stringify(this.lineage), "utf8");
    renameSync(temp, file);
  }
  private saveEdges() {
    const file = join(this.root, "composition_edges.json"), temp = `${file}.tmp`;
    writeFileSync(temp, JSON.stringify(this.edges), "utf8");
    renameSync(temp, file);
  }
  recordCompositionEdge(caller: CompositionCaller, callee: CompositionEdge["callee"], ok: boolean): CompositionEdge {
    const same = (a: CompositionCaller, b: CompositionCaller) => a.kind === b.kind && a.name === b.name && a.version === b.version && a.fn === b.fn;
    const at = nowIso();
    let edge = this.edges.find(item => item.ok === ok && same(item.caller, caller) && same(item.callee, callee));
    if (!edge) this.edges.push(edge = { caller, callee, ok, count: 0, first_at: at, last_at: at });
    edge.count += 1;
    edge.last_at = at;
    this.saveEdges();
    return structuredClone(edge);
  }
  compositionEdges(name?: string): CompositionEdge[] {
    return structuredClone(this.edges.filter(edge => !name || edge.caller.name === name || edge.callee.name === name));
  }
  recordLineage(entry: Omit<LineageEntry, "updated_at">): LineageEntry {
    const full: LineageEntry = { ...entry, updated_at: nowIso() };
    const idx = this.lineage.findIndex(item => item.id === full.id);
    if (idx >= 0) this.lineage[idx] = full;
    else this.lineage.push(full);
    this.saveLineage();
    return full;
  }
  updateLineageVerdict(kind: Kind, name: string, version: number, verdict: LineageVerdict, patch?: Partial<LineageEntry>): LineageEntry | undefined {
    const id = `${kind}/${name}@v${version}`;
    const idx = this.lineage.findIndex(item => item.id === id);
    if (idx >= 0) {
      this.lineage[idx] = { ...this.lineage[idx], ...patch, verdict, updated_at: nowIso() };
      this.saveLineage();
      return this.lineage[idx];
    }
    const comp = (() => { try { return this.read(kind, name, version); } catch { return undefined; } })();
    if (!comp) return undefined;
    return this.recordLineage({
      id, kind, name, version,
      parent_version: version > 1 ? version - 1 : null,
      level: patch?.level ?? 1,
      step: patch?.step ?? 0,
      body_hash: comp.hash,
      hypothesis_tag: patch?.hypothesis_tag ?? `${kind}/${name}`,
      verdict,
      ...patch,
    });
  }
  lineageFor(kind?: Kind, name?: string): LineageEntry[] {
    // "rejected" rows never became a version; version lookups (some by body_hash alone) must not hit them.
    return this.lineage.filter(item => item.verdict !== "rejected" && (!kind || item.kind === kind) && (!name || item.name === name));
  }
  rejectedCandidates(): LineageEntry[] { return this.lineage.filter(item => item.verdict === "rejected"); }
  isRejectedHash(kind: Kind, name: string, bodyHash: string, level: number): LineageEntry | undefined {
    return [...this.lineage].reverse().find(item =>
      item.kind === kind && item.name === name && item.body_hash === bodyHash
      && item.level === level && (item.verdict === "rolled_back" || item.verdict === "epistemic_falsified"));
  }
  isCandidateRejected(kind: Kind, name: string, body: string, level: number, verify?: Record<string, VerifyRuleInput>, format?: SourceFormat): LineageEntry | undefined {
    const clean = cleanVerify(kind, verify);
    const bodyHash = digest(body, clean, format);
    return this.isRejectedHash(kind, name, bodyHash, level);
  }
  renderLineageSummary(level: number, maxEntries = 8): string {
    const relevant = this.lineage.filter(item => item.verdict !== "rejected" && (item.level === level || item.verdict === "rolled_back" || item.verdict === "epistemic_falsified")).slice(-maxEntries);
    if (!relevant.length) return "";
    return relevant.map(item => {
      const parent = item.parent_version !== null ? `<-v${item.parent_version}` : "";
      const sig = item.failure_signature ? ` sig=${item.failure_signature}` : "";
      const wit = item.witness_steps?.length ? ` wit=s${item.witness_steps.slice(0, 3).join(",s")}` : "";
      return `${item.id}${parent}[L${item.level}:${item.verdict}${sig}${wit}]`;
    }).join("; ");
  }
  private ensureStats(kind: Kind, name: string, level: number, step: number): ComponentStats {
    const key = this.key(kind, name);
    let entry = this.metrics.get(key);
    if (!entry) {
      entry = { defined_level: level, updated_level: level, defined_step: step, updated_step: step,
        by_level: {}, total: emptyBucket(), consecutive_failures: 0, consecutive_publish_failures: 0 };
      this.metrics.set(key, entry);
    }
    return entry;
  }
  stats(kind: Kind, name: string): ComponentStats | undefined { return this.metrics.get(this.key(kind, name)); }
  allStats(): Record<string, ComponentStats> { return Object.fromEntries(this.metrics); }
  refinementPath() { return join(this.root, "..", "refinements.jsonl"); }
  recordRefinement(input: Omit<RefinementEvent, "id" | "t">): RefinementEvent {
    this.refinementSeq += 1;
    const event: RefinementEvent = { id: `refine_${String(this.refinementSeq).padStart(4, "0")}`, t: nowIso(), ...input };
    const file = this.refinementPath(), temp = `${file}.tmp`;
    const previous = existsSync(file) ? readFileSync(file, "utf8") : "";
    writeFileSync(temp, `${previous}${JSON.stringify(event)}\n`, "utf8");
    renameSync(temp, file);
    return event;
  }
  refreshHostMeta(kind: Kind, name: string, meta: HostBindingMeta): Component {
    const current = this.current(kind, name);
    if (!current) throw Error("component does not exist");
    const component = { ...current, _host: meta };
    writeFileSync(this.path(kind, name, current.version), JSON.stringify(component), "utf8");
    return component;
  }
  markStatus(kind: Kind, name: string, status: LifecycleStatus, autoScope?: Record<string, unknown>): Component {
    const current = this.current(kind, name);
    if (!current) throw Error("component does not exist");
    const component = { ...current, status, _host: autoScope ? { ...current._host, auto_scope: { ...current._host?.auto_scope, ...autoScope } } : current._host };
    writeFileSync(this.path(kind, name, current.version), JSON.stringify(component), "utf8");
    return component;
  }
  markLibrary(kind: Kind, name: string): Component {
    const current = this.current(kind, name);
    if (!current) throw Error("component does not exist");
    return this.writeImported({ ...current, scope: "library", status: "provisional" });
  }
  markReviewDue(kind: Kind, name: string): Component {
    const current = this.current(kind, name);
    if (!current) throw Error("component does not exist");
    const component = { ...current, status: "review_due" as const };
    writeFileSync(this.path(kind, name, current.version), JSON.stringify(component), "utf8");
    return component;
  }
  recordChange(kind: Kind, name: string, level: number, step: number) {
    const entry = this.ensureStats(kind, name, level, step);
    entry.updated_level = level;
    entry.updated_step = step;
    entry.consecutive_failures = 0;
    entry.consecutive_publish_failures = 0;
    entry.last_publish_error = undefined;
    this.saveStats();
  }
  recordRead(kind: Kind, name: string, level: number, step: number) {
    const entry = this.ensureStats(kind, name, level, step);
    const bucket = entry.by_level[String(level)] ??= emptyBucket();
    bucket.reads += 1;
    entry.total.reads += 1;
    entry.last_used_level = level;
    entry.last_used_step = step;
    this.saveStats();
  }
  recordInvocation(kind: Kind, name: string, level: number, step: number, outcome: { ok: boolean; action_producing?: boolean; witness?: string }) {
    const entry = this.ensureStats(kind, name, level, step);
    const bucket = entry.by_level[String(level)] ??= emptyBucket();
    for (const b of [bucket, entry.total]) {
      b.invocations += 1;
      if (outcome.ok) {
        b.ok += 1;
        if (outcome.action_producing) b.action_producing += 1;
      } else {
        b.failures += 1;
      }
    }
    entry.last_used_level = level;
    entry.last_used_step = step;
    if (outcome.ok) {
      entry.consecutive_failures = 0;
    } else {
      entry.consecutive_failures += 1;
      if (outcome.witness) entry.last_failure_witness = outcome.witness.replace(/\s+/g, " ").trim().slice(0, 160);
    }
    this.saveStats();
    return entry;
  }
  recordToolUtility(name: string, level: number, step: number, result: { newState?: boolean; manualRescan?: boolean; semanticAnomaly?: boolean }) {
    const entry = this.ensureStats("tool", name, level, step);
    const bucket = entry.by_level[String(level)] ??= emptyBucket();
    for (const target of [bucket, entry.total]) {
      if (result.newState) target.post_call_new_states = (target.post_call_new_states ?? 0) + 1;
      if (result.manualRescan) target.post_call_manual_rescans = (target.post_call_manual_rescans ?? 0) + 1;
      if (result.semanticAnomaly) target.semantic_anomalies = (target.semantic_anomalies ?? 0) + 1;
    }
    this.saveStats();
  }
  recordPublishFailure(name: string, level: number, step: number, error: string) {
    const entry = this.ensureStats("tool", name, level, step);
    entry.consecutive_publish_failures += 1;
    entry.last_publish_error = error.replace(/\s+/g, " ").trim().slice(0, 160);
    this.saveStats();
    return entry;
  }
  recordGuardEvent(kind: Kind, name: string, level: number, step: number, event: { outcome: "blocked" | "overridden"; overrideResult?: "level_up" | "new_state" | "death" | "repeat_or_noop" }) {
    const entry = this.ensureStats(kind, name, level, step);
    const total = entry.compliance ??= { blocked: 0, overridden: 0, override_progress: 0, override_negative: 0 };
    const perLevel = (entry.compliance_by_level ??= {})[String(level)] ??= { blocked: 0, overridden: 0, override_progress: 0, override_negative: 0 };
    for (const bucket of [total, perLevel]) {
      if (event.outcome === "blocked") bucket.blocked += 1;
      else {
        bucket.overridden += 1;
        if (event.overrideResult === "level_up" || event.overrideResult === "new_state") bucket.override_progress += 1;
        else if (event.overrideResult === "death" || event.overrideResult === "repeat_or_noop") bucket.override_negative += 1;
      }
    }
    entry.last_used_level = level;
    entry.last_used_step = step;
    this.saveStats();
    return entry;
  }
  isGuardOverlyStrict(kind: Kind, name: string, level?: number): boolean {
    const entry = this.stats(kind, name);
    const bucket = level !== undefined ? entry?.compliance_by_level?.[String(level)] : entry?.compliance;
    if (!bucket) return false;
    return bucket.override_progress >= 2 && bucket.override_progress > bucket.override_negative;
  }
  exportHistoryTo(target: LayeredComponents, kind: Kind, name: string) {
    const history = this.lineageFor(kind, name);
    const versions = readdirSync(join(this.root, kind, name)).flatMap(file => {
      const match = /^v(\d+)\.json$/.exec(file);
      return match ? [this.read(kind, name, Number(match[1]))] : [];
    });
    for (const item of versions) {
      const file = target.path(kind, name, item.version);
      if (existsSync(file) && target.read(kind, name, item.version).hash !== item.hash) throw Error("library component version conflict");
    }
    for (const item of versions) target.importVersion(item, history.find(entry => entry.version === item.version), false);
  }
  exportLibraryTo(target: LayeredComponents) {
    for (const [key, version] of this.heads) {
      const [kind, name] = key.split("/");
      const item = this.read(kind as Kind, name, version);
      if (item.scope !== "library") continue;
      this.exportHistoryTo(target, item.kind, item.name);
      if (item.retired) continue;
      target.importVersion(item, this.lineageFor(item.kind, item.name).find(entry => entry.version === item.version));
      target.markStatus(item.kind, item.name, item.status === "contradicted" || item._host?.proof?.counterexample ? "contradicted" : "probation");
    }
  }
  importVersion(item: Component, lineage?: LineageEntry, activate = true) {
    if (!NAME.test(item.name) || !Number.isInteger(item.version) || item.version < 1
      || !validFormat(item.kind, item.format) || digest(item.body, item.verify, item.format) !== item.hash) throw Error("invalid library component");
    const file = this.path(item.kind, item.name, item.version);
    const existing = existsSync(file) ? this.read(item.kind, item.name, item.version) : undefined;
    if (existing && existing.hash !== item.hash) throw Error("library component version conflict");
    const counterexample = existing?._host?.proof?.counterexample ?? item._host?.proof?.counterexample;
    const imported: Component = { ...item, scope: item.scope === "library" ? "library" : "game", status: counterexample ? "contradicted" : "probation",
      // Pass identity is local to the run that published: its sequence numbers mean nothing elsewhere.
      _host: { ...withoutOpenedBy(item._host), proof: counterexample
        ? { outcome: "counterexample", evidenceRefs: [...counterexample.evidenceRefs], witness: counterexample.witness, counterexample }
        : undefined } };
    return this.writeImported(!activate && existing ? existing : imported, lineage, activate);
  }
  private writeImported(item: Component, lineage?: LineageEntry, activate = true) {
    const folder = join(this.root, item.kind, item.name);
    mkdirSync(folder, { recursive: true });
    writeFileSync(this.path(item.kind, item.name, item.version), JSON.stringify(item), "utf8");
    if (activate) {
      const nextHeads = new Map(this.heads);
      nextHeads.set(this.key(item.kind, item.name), item.version);
      const head = join(this.root, "HEAD.json");
      writeFileSync(`${head}.tmp`, JSON.stringify(Object.fromEntries(nextHeads)), "utf8");
      renameSync(`${head}.tmp`, head);
      this.heads = nextHeads;
    }
    if (lineage) {
      const index = this.lineage.findIndex(entry => entry.id === lineage.id);
      if (index < 0) this.lineage.push({ ...lineage });
      else if (!["rolled_back", "epistemic_falsified"].includes(this.lineage[index].verdict)) this.lineage[index] = { ...lineage };
      this.saveLineage();
    }
    return item;
  }
  promoteToLibrary(kind: Kind, name: string, version: number, hash: string, target: LayeredComponents) {
    const item = this.read(kind, name, version);
    if (item.hash !== hash) throw Error("component version changed before library promotion");
    this.exportHistoryTo(target, kind, name);
    const libraryItem = { ...item, scope: "library" as const, status: "provisional" as const, _host: withoutOpenedBy(item._host) };
    target.writeImported(libraryItem, this.lineageFor(kind, name).find(entry => entry.version === version));
    return target.current(kind, name)!;
  }
  current(kind: Kind, name: string): Component | undefined {
    const version = this.heads.get(this.key(kind, name));
    return version ? this.read(kind, name, version) : undefined;
  }
  read(kind: Kind, name: string, version: number): Component {
    if (!NAME.test(name) || !Number.isInteger(version) || version < 1) throw Error("invalid component reference");
    const component = JSON.parse(readFileSync(this.path(kind, name, version), "utf8")) as Component;
    const hash = digest(component.body, component.verify, component.format);
    if (!validFormat(kind, component.format) || component.kind !== kind || component.name !== name || component.version !== version || component.hash !== hash)
      throw Error("component version failed integrity check");
    return { ...component, id: this.key(kind, name) };
  }
  list(kind?: Kind): Component[] {
    return [...this.heads.entries()].filter(([key]) => !kind || key.startsWith(kind + "/"))
      .map(([key, version]) => { const [k, name] = key.split("/"); return this.read(k as Kind, name, version); })
      .filter(component => !component.retired);
  }
  onScopeTransition(fromScope: number, toScope: number, policy?: ScopeTransitionPolicy) {
    if (fromScope === toScope) return;
    // Falsified/quarantined/broken components are terminal for scope transitions: a scope change
    // must never launder them back into `probation` (and so back into injection).
    const terminalOrBlocked = new Set<LifecycleStatus>(["dormant", "contradicted", "quarantined", "variant_broken"]);
    for (const item of this.list()) {
      if (item.status && terminalOrBlocked.has(item.status)) continue;
      if ((item.scope ?? "level") === "level" || item.scope === "local") {
        this.markStatus(item.kind, item.name, "dormant");
        continue;
      }
      // Same-scope unit iteration (one frozen evaluator): keep run/game components in place.
      if (policy?.sameScopeLocalOnly) continue;
      if (policy?.keepActiveOnTransfer?.(item)) {
        const nextStatus: LifecycleStatus = item.kind === "memory" && item.status === "confirmed" ? "confirmed" : "active";
        this.markStatus(item.kind, item.name, nextStatus, { cross_level_watch: toScope, probation_level: undefined });
        continue;
      }
      if (item.kind === "tool" || item.kind === "memory" || item.kind === "skill") {
        this.markStatus(item.kind, item.name, "probation", { probation_level: toScope, cross_level_watch: undefined });
      }
    }
  }
  onLevelTransition(fromLevel: number, toLevel: number, policy?: ScopeTransitionPolicy) {
    const legacyArcPolicy: ScopeTransitionPolicy = policy ?? {
      keepActiveOnTransfer: item =>
        (item.kind === "tool" && /^\s*#\s*role:\s*preflight\b/mi.test(item.body) && isCoordinateFree(item.body))
        || (item.kind === "memory" && item.status === "confirmed" && isCoordinateFree(item.body)),
    };
    this.onScopeTransition(fromLevel, toLevel, legacyArcPolicy);
  }
  recordProof(name: string, result: ProofResult): Component | undefined {
    const item = this.current("memory", name);
    if (!item || item.retired || item.status === "dormant" || !Object.keys(item.verify ?? {}).length) return;
    const counterexample = result.outcome === "counterexample" ? result : item._host?.proof?.counterexample;
    const component: Component = { ...item,
      status: counterexample ? "contradicted" : result.outcome === "supported" ? "confirmed" : item.status,
      _host: { ...item._host, proof: { ...result, ...(counterexample ? { counterexample } : {}) } } };
    writeFileSync(this.path("memory", name, item.version), JSON.stringify(component), "utf8");
    return component;
  }
  updateProof(name: string, level: number, buckets: Record<string, { support: number; counter: number }>) {
    const item = this.current("memory", name);
    if (!item || item.retired || item.status === "dormant" || !Object.keys(item.verify ?? {}).length) return;
    // Probation can only be settled by evidence from the level that started it.
    if (item.status === "probation" && item._host?.auto_scope?.probation_level !== level) return;
    const bucket = buckets[String(level)];
    const failed = (bucket?.counter ?? 0) > 0;
    const confirmed = (item.status === "provisional" && level !== item.last_promoted_level &&
      (bucket?.support ?? 0) >= 3 && !failed && Object.entries(buckets).some(([key, value]) => Number(key) !== level && value.support > 0))
      || (item.status === "probation" && (item.scope === "game" || item.scope === "library") && (bucket?.support ?? 0) >= 2 && !failed);
    if (failed && item.status !== "contradicted" || confirmed) {
      const settledHost = item._host?.auto_scope?.cross_level_watch !== undefined
        ? { ...item._host, auto_scope: { ...item._host.auto_scope, cross_level_watch: undefined } }
        : item._host;
      return this.reflect("revise", "memory", name, item.body, item.summary, undefined, item.verify,
        { status: failed ? "contradicted" : "confirmed", _host: withoutOpenedBy(settledHost), change_meta: item.change_meta });
    }
  }
  reflect(op: ReflectOp, kind: Kind, name: string, body?: string, summary = "", version?: number,
          verify?: Record<string, VerifyRuleInput>, metadata?: { format?: SourceFormat; layer?: Component["layer"]; scope?: ScopeInput; status?: LifecycleStatus; last_promoted_level?: number; sources?: string[]; when?: string; _host?: HostBindingMeta; change_meta?: ChangeMetadata }): Component {
    if (!NAME.test(name)) throw Error("component name must be lowercase letters, digits or underscore");
    if (metadata?.scope !== undefined && !isValidScopeInput(metadata.scope)) throw Error("invalid component scope");
    if (metadata?.layer && !/^L[1-5]$/.test(metadata.layer)) throw Error("invalid component layer");
    const current = this.current(kind, name);
    const adding = op === "define" || op === "add";
    if (adding && current) throw Error("component already exists; use revise");
    if (!adding && !current) throw Error("component does not exist; use add");
    const sources = op === "merge" ? (metadata?.sources ?? []).map(source => {
      if (source === name) throw Error("merge source must differ from target");
      const item = this.current(kind, source);
      if (!item || item.retired) throw Error("merge source is not active");
      return item;
    }) : [];
    if (op === "merge" && !sources.length) throw Error("merge requires sources and replacement body");
    let retired = op === "retire";
    let format = metadata?.format;
    if (!validFormat(kind, format)) throw Error("invalid component source format");
    if ((retired || op === "promote" || op === "demote") && current) {
      format = current.format;
      body = current.body;
      summary = current.summary;
      verify = current.verify;
    }
    if ((op === "promote" || op === "demote") && current) metadata = { ...metadata, change_meta: current.change_meta };
    if (op === "restore") {
      if (!version) throw Error("restore requires a version");
      const prior = this.read(kind, name, version);
      body = prior.body;
      format = prior.format;
      summary = prior.summary;
      verify = prior.verify;
      retired = Boolean(prior.retired);
      metadata = { layer: prior.layer, scope: prior.scope, status: prior.status, last_promoted_level: prior.last_promoted_level, when: prior.when, _host: withoutOpenedBy(prior._host), change_meta: prior.change_meta };
    }
    if (format === POLICY_FORMAT || format === WORKFLOW_FORMAT) {
      if (!body?.trim() || Buffer.byteLength(body, "utf8") > SOURCE_BYTES) throw Error(`orchestration source must have 1–${SOURCE_BYTES} UTF-8 bytes`);
    } else {
      const limit = this.limits[kind];
      if (!body?.trim() || (limit != null && body.length > limit))
        throw Error(limit != null ? `${kind} body must have 1–${limit} characters` : "component body cannot be empty");
    }
    if (kind === "skill" && !summary.trim()) throw Error("skill needs a one-line summary");
    if (summary.includes("\n")) throw Error("summary must be one line");
    const clean = cleanVerify(kind, verify);
    const folder = join(this.root, kind, name);
    const versions = existsSync(folder) ? readdirSync(folder).flatMap(file => {
      const match = /^v(\d+)\.json$/.exec(file);
      return match ? [Number(match[1])] : [];
    }) : [];
    const next = Math.max(current?.version ?? 0, ...versions) + 1;
    const { scope: requestedScope, when: requestedWhen, ...restMeta } = metadata ?? {};
    const normalizedScope = requestedScope !== undefined ? normalizeScope(requestedScope) : undefined;
    const component: Component = { layer: metadata?.layer ?? current?.layer ?? (kind === "orchestration" ? "L5" : undefined), scope: current?.scope ?? (kind === "tool" || kind === "skill" || kind === "orchestration" ? "game" : "level"), status: op === "revise" || op === "merge" ? "active" : current?.status ?? "active", last_promoted_level: current?.last_promoted_level, ...restMeta, ...(normalizedScope !== undefined ? { scope: normalizedScope } : {}), ...(op === "promote" ? { scope: "game" as const, status: "provisional" as const } : op === "demote" ? { scope: "level" as const, status: "dormant" as const } : {}), id: this.key(kind, name), kind, name, version: next, body,
      ...(retired ? { retired: true } : {}),
      ...(format ? { format } : {}),
      summary: summary.slice(0, 120), ...(clean ? { verify: clean } : {}), hash: digest(body, clean, format) };
    {
      component.when = (requestedWhen?.trim() || /^\s*#?\s*when:[ \t]*(.+)$/mi.exec(body)?.[1].trim())?.slice(0, 120);
      component.out_branch = /^\s*#?\s*out\/branch:[ \t]*(.+)$/mi.exec(body)?.[1].trim().slice(0, 120);
    }
    const path = this.path(kind, name, next);
    mkdirSync(join(this.root, kind, name), { recursive: true });
    writeFileSync(path, JSON.stringify(component), "utf8");
    const nextHeads = new Map(this.heads);
    nextHeads.set(this.key(kind, name), next);
    const head = join(this.root, "HEAD.json"), temp = `${head}.tmp`, headsJson = JSON.stringify(Object.fromEntries(nextHeads));
    writeFileSync(temp, headsJson, "utf8");
    renameSync(temp, head);
    this.heads = nextHeads;
    for (const source of sources) this.reflect("retire", kind, source.name);
    return component;
  }
}

export function admitSkill(skill: Component, currentResetPolicy?: string, currentStrategy?: string, conflictCheck?: (skill: Component) => string | null): SkillAdmissionResult {
  if (skill.kind !== "skill" || skill.retired || skill.status === "dormant") return { admissible: false, surface: "suppressed", reason: "inactive" };
  if (skill._host?.binding_state === "unbound" || skill._host?.binding_state === "stale_ref")
    return { admissible: false, surface: "index_only", reason: skill._host.binding_state };
  if (skill.status === "probation") return { admissible: false, surface: "index_only", reason: "cross-level probation" };
  if (currentResetPolicy !== undefined || currentStrategy !== undefined) {
    const directsReset = /\b(?:submit_actions\s*\(\s*['"]RESET|(?:first|immediately|always|then)\s+RESET|RESET\s+(?:first|immediately))\b/i.test(skill.body + "\n" + (skill.when ?? ""));
    if (directsReset && (currentResetPolicy === "confirm_only" || currentResetPolicy === "avoid_unless_dead"
      || /(?:avoid|do not|don't)\s+RESET/i.test(currentStrategy ?? "")))
      return { admissible: false, surface: "suppressed", reason: "conflicting reset instruction", conflictsWith: "current strategy/reset_policy" };
  }
  const conflictReason = conflictCheck?.(skill);
  if (conflictReason) {
    return { admissible: false, surface: "suppressed", reason: conflictReason, conflictsWith: "domain conflict policy" };
  }
  return { admissible: true, surface: "active_panel", reason: "bound" };
}

export function validatePolicyCandidate(
  kind: Kind,
  body: string,
  opts?: { currentResetPolicy?: string; hasUntriedActions?: boolean; isGameOver?: boolean; format?: SourceFormat },
): { ok: boolean; reason?: string } {
  if (!body || !["memory", "skill", "prompt", "orchestration"].includes(kind)) return { ok: true };
  // Strip negated or GAME_OVER-scoped clauses before checking unconditional reset-first directives.
  const sanitized = body
    .replace(/\b(?:do\s+not|don't|never|avoid)\s+(?:call\s+)?RESET[^\n.;]*/gi, " ")
    .replace(/\b(?:on|after|when|during)\s+(?:GAME_OVER|death|dead)\b[^\n.;]*/gi, " ");
  const resetFirst = /\b(?:submit_actions\s*\(\s*['"]RESET['"]|(?:first|immediately|always)\s+(?:call\s+)?RESET|RESET\s+(?:first|immediately)|start\s+(?:each|every)?\s*(?:attempt|level)\s*(?:with|by)\s+RESET)\b/i.test(sanitized);
  if (resetFirst && !opts?.isGameOver) {
    return { ok: false, reason: `${kind} directs unconditional reset-first behavior while non-terminal play continues` };
  }
  if (kind === "orchestration" && opts?.format !== POLICY_FORMAT) {
    const trimmed = body.trim();
    if (trimmed.startsWith("{")) {
      try {
        const obj = JSON.parse(trimmed) as Record<string, unknown>;
        if (obj.reset_policy === "normal" && (opts.currentResetPolicy === "confirm_only" || opts.currentResetPolicy === "avoid_unless_dead") && opts.hasUntriedActions) {
          return { ok: false, reason: "orchestration weakens active reset_policy back to 'normal' while untried actions remain" };
        }
      } catch {}
    } else {
      const m = /^\s*reset_policy\s*[:=]\s*(normal|confirm_only|avoid_unless_dead)\s*$/mi.exec(trimmed);
      if (m && m[1].toLowerCase() === "normal" && (opts.currentResetPolicy === "confirm_only" || opts.currentResetPolicy === "avoid_unless_dead") && opts.hasUntriedActions) {
        return { ok: false, reason: "orchestration weakens active reset_policy back to 'normal' while untried actions remain" };
      }
    }
  }
  return { ok: true };
}
