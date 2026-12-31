import type { LayeredComponents } from "../arc_layered_components.ts";
import type { ContinuityState } from "./continuity_state.ts";
import type { EventLogView, KernelEvent } from "./event_log.ts";

export type WorldStateFact = {
  key: string;
  text: string;
  sourceRef?: string;
  seq?: number;
};

/**
 * One explicit `checker@version -> target -> result` record with the coverage that produced it.
 * A checker that only answered a local boolean is recorded as `unknown`; it never becomes a proof.
 */
export type WorldStateCheck = {
  checker: string;
  target: string;
  result: "supported" | "counterexample" | "unknown";
  witness?: string;
  coverage: { evidenceRefs: string[]; complete: boolean };
};

export type WorldStateCoverage = {
  /** Evidence refs behind the belief's status. */
  evidenceRefs: string[];
  /** True only when every declared check has an explicit conclusion and evidence. */
  complete: boolean;
  /** Names of checks that were declared but never produced explicit evidence. */
  missing: string[];
};

export type WorldStateBelief = {
  name: string;
  version: number;
  summary: string;
  status: "supported" | "hypothesis" | "refuted";
  revisions: number;
  witness?: string;
  verify?: Record<string, string>;
  checks?: WorldStateCheck[];
  coverage?: WorldStateCoverage;
};

export type WorldStateSnapshot = {
  unitId: number;
  phase: string;
  invalidStreak: number;
  noProgressStreak: number;
  contradictions: number;
  facts: WorldStateFact[];
  supportedLaws: WorldStateBelief[];
  hypotheses: WorldStateBelief[];
  refuted: WorldStateBelief[];
  refutedIds: string[];
  hypothesisIds: string[];
};

const INACTIVE_STATUSES = new Set(["dormant", "quarantined", "variant_broken"]);

function trailingStreak(events: KernelEvent[], predicate: (event: KernelEvent) => boolean | null): number {
  let count = 0;
  for (let i = events.length - 1; i >= 0; i--) {
    const res = predicate(events[i]);
    if (res === null) continue;
    if (!res) break;
    count++;
  }
  return count;
}

export function projectWorldState(input: {
  log: EventLogView;
  continuity: ContinuityState;
  store: LayeredComponents;
  phase?: string;
  noProgressStreak?: number;
}): WorldStateSnapshot {
  const events = input.log.list();
  const evaluatorOutcomes = events.filter(event => event.kind === "unit_outcome" && event.provenance === "evaluator");
  const invalidStreak = trailingStreak(evaluatorOutcomes, event => event.payload.valid === false);
  const computedNoProgress = trailingStreak(
    evaluatorOutcomes,
    event => event.payload.noProgress === true || event.payload.improved === false,
  );
  const noProgressStreak = typeof input.noProgressStreak === "number" && Number.isFinite(input.noProgressStreak)
    ? Math.max(0, Math.floor(input.noProgressStreak))
    : computedNoProgress;

  const facts: WorldStateFact[] = [];
  for (const digest of input.continuity.operational.digests.slice(-4)) {
    facts.push({
      key: `sensor:${digest.componentRef}`,
      text: digest.output.slice(0, 320),
      sourceRef: `events.jsonl#${digest.updatedSeq}`,
      seq: digest.updatedSeq,
    });
  }
  for (const event of events.filter(entry => entry.kind === "observation").slice(-4)) {
    const comp = event.payload.component as { name?: string } | undefined;
    const output = event.payload.output;
    facts.push({
      key: `observation:${comp?.name ?? "sensor"}`,
      text: (typeof output === "string" ? output : JSON.stringify(output ?? null)).slice(0, 320),
      sourceRef: `events.jsonl#${event.seq}`,
      seq: event.seq,
    });
  }
  for (const event of evaluatorOutcomes.slice(-3)) {
    const summary = typeof event.payload.summary === "string" && event.payload.summary.trim()
      ? event.payload.summary.trim()
      : `unit=${event.unitId} valid=${String(event.payload.valid)} score=${String(event.payload.score ?? "null")}`;
    facts.push({
      key: `outcome:${event.unitId}`,
      text: summary.slice(0, 260),
      sourceRef: `events.jsonl#${event.seq}`,
      seq: event.seq,
    });
  }

  const supportedLaws: WorldStateBelief[] = [];
  const hypotheses: WorldStateBelief[] = [];
  const refuted: WorldStateBelief[] = [];
  // Checker records live in the receipts, not in the component, so the projection reads them
  // back instead of trusting a stored conclusion that lost its coverage.
  const checksByMemory = new Map<string, WorldStateCheck[]>();
  for (const event of events) {
    if (event.kind !== "receipt") continue;
    const payload = event.payload as Record<string, unknown>;
    const component = payload.component as { kind?: string; name?: string } | undefined;
    const checks = payload.checks;
    if (component?.kind !== "memory" || typeof component.name !== "string" || !Array.isArray(checks)) continue;
    const normalized = checks.filter((check): check is WorldStateCheck => Boolean(check) && typeof check === "object"
      && typeof (check as WorldStateCheck).checker === "string" && typeof (check as WorldStateCheck).target === "string");
    if (normalized.length) checksByMemory.set(component.name, normalized);
  }
  for (const item of input.store.list("memory")) {
    if (item.retired || INACTIVE_STATUSES.has(item.status ?? "")) continue;
    const proof = item._host?.proof;
    const checks = checksByMemory.get(item.name) ?? [];
    const missing = checks.filter(check => !check.coverage?.complete || check.result === "unknown").map(check => check.checker);
    const coverage: WorldStateCoverage = {
      evidenceRefs: [...new Set([...(proof?.evidenceRefs ?? []), ...checks.flatMap(check => check.coverage?.evidenceRefs ?? [])])],
      complete: checks.length > 0 ? missing.length === 0 : (proof?.evidenceRefs?.length ?? 0) > 0,
      missing,
    };
    // A belief is supported only by an explicit conclusion that still carries its coverage;
    // a local boolean, a missing check or an unknown result leaves it a hypothesis.
    const supported =
      proof?.outcome === "supported" && !proof.counterexample && coverage.complete
      && checks.every(check => check.result === "supported");
    if (item.status === "contradicted" || proof?.counterexample) {
      const witness = proof?.counterexample?.witness ?? proof?.witness;
      refuted.push({
        name: item.name,
        version: item.version,
        summary: item.summary || item.body.slice(0, 120),
        status: "refuted",
        revisions: item.version,
        ...(witness ? { witness: String(witness).slice(0, 200) } : {}),
        ...(item.verify ? { verify: item.verify } : {}),
        ...(checks.length ? { checks } : {}),
        coverage,
      });
    } else if (supported) {
      supportedLaws.push({
        name: item.name,
        version: item.version,
        summary: item.summary || item.body.slice(0, 120),
        status: "supported",
        revisions: item.version,
        ...(proof.witness ? { witness: String(proof.witness).slice(0, 200) } : {}),
        ...(item.verify ? { verify: item.verify } : {}),
        ...(checks.length ? { checks } : {}),
        coverage,
      });
    } else {
      hypotheses.push({
        name: item.name,
        version: item.version,
        summary: item.summary || item.body.slice(0, 120),
        status: "hypothesis",
        revisions: item.version,
        ...(item.verify ? { verify: item.verify } : {}),
        ...(checks.length ? { checks } : {}),
        coverage,
      });
    }
  }

  return {
    unitId: input.continuity.unitId,
    phase: (input.phase ?? "EXPLORE").toUpperCase(),
    invalidStreak,
    noProgressStreak,
    contradictions: refuted.length,
    facts,
    supportedLaws,
    hypotheses,
    refuted,
    refutedIds: refuted.map(item => item.name),
    hypothesisIds: hypotheses.map(item => item.name),
  };
}

const METRICS = new Set(["invalid_streak", "no_progress", "no_progress_streak", "contradictions", "unit", "hypotheses", "supported_laws"]);
const NUMERIC_CLAUSE = /^(invalid_streak|no_progress_streak|no_progress|contradictions|unit|hypotheses|supported_laws)\s*(>=|<=|!=|==|=|>|<)\s*(\d+)$/i;
const PHASE_CLAUSE = /^phase\s*(!=|==|=)\s*([A-Za-z0-9_-]{1,32})$/i;
const WHEN_HINT = "allowed: always | never | phase==<NAME> | <metric> <op> <int> combined with &&/|| or and/or (metrics: invalid_streak, no_progress, no_progress_streak, contradictions, unit, hypotheses, supported_laws)";

function unwrapClauseParens(raw: string): string {
  let text = raw.trim();
  while (text.startsWith("(") && text.endsWith(")")) {
    let depth = 0;
    let balanced = true;
    for (let i = 0; i < text.length; i++) {
      if (text[i] === "(") depth++;
      else if (text[i] === ")") depth--;
      if (depth === 0 && i < text.length - 1) {
        balanced = false;
        break;
      }
    }
    if (!balanced || depth !== 0) break;
    text = text.slice(1, -1).trim();
  }
  return text;
}

function evaluateClause(clause: string, state?: WorldStateSnapshot): { valid: boolean; matched: boolean; error?: string } {
  const trimmed = unwrapClauseParens(clause);
  if (!trimmed) return { valid: false, matched: false, error: `empty when clause (${WHEN_HINT})` };
  const lower = trimmed.toLowerCase();
  if (lower === "always") return { valid: true, matched: true };
  if (lower === "never") return { valid: true, matched: false };

  const phaseMatch = PHASE_CLAUSE.exec(trimmed);
  if (phaseMatch) {
    if (!state) return { valid: true, matched: false };
    const op = phaseMatch[1];
    const target = phaseMatch[2].toUpperCase();
    const cur = state.phase.toUpperCase();
    return { valid: true, matched: op === "!=" ? cur !== target : cur === target };
  }

  const numMatch = NUMERIC_CLAUSE.exec(trimmed);
  if (numMatch) {
    const metric = numMatch[1].toLowerCase();
    if (!METRICS.has(metric)) return { valid: false, matched: false, error: `unsupported metric "${metric}" (${WHEN_HINT})` };
    if (!state) return { valid: true, matched: false };
    const op = numMatch[2];
    const rhs = Number(numMatch[3]);
    const lhs = metric === "invalid_streak" ? state.invalidStreak
      : (metric === "no_progress" || metric === "no_progress_streak") ? state.noProgressStreak
      : metric === "contradictions" ? state.contradictions
      : metric === "unit" ? state.unitId
      : metric === "hypotheses" ? state.hypotheses.length
      : state.supportedLaws.length;
    const matched = op === ">=" ? lhs >= rhs
      : op === "<=" ? lhs <= rhs
      : op === "!=" ? lhs !== rhs
      : op === ">" ? lhs > rhs
      : op === "<" ? lhs < rhs
      : lhs === rhs;
    return { valid: true, matched };
  }

  return { valid: false, matched: false, error: `unsupported when clause "${trimmed}"; ${WHEN_HINT}` };
}

export function validateWhenExpr(expr: string): { ok: boolean; reason?: string } {
  const trimmed = expr.trim();
  if (!trimmed || trimmed.length > 120) {
    return { ok: false, reason: "when expression must be 1-120 characters" };
  }
  const orGroups = trimmed.split(/\s*\|\|\s*|\s+\bor\b\s+/i);
  let clauseCount = 0;
  for (const group of orGroups) {
    const andClauses = group.split(/\s*&&\s*|\s+\band\b\s+/i);
    for (const clause of andClauses) {
      clauseCount++;
      if (clauseCount > 8) return { ok: false, reason: "when expression cannot exceed 8 clauses" };
      const checked = evaluateClause(clause);
      if (!checked.valid) return { ok: false, reason: checked.error };
    }
  }
  return { ok: true };
}

export function matchesWhen(whenExpr: string | undefined, state: WorldStateSnapshot): boolean {
  if (!whenExpr || !whenExpr.trim()) return false;
  if (!validateWhenExpr(whenExpr).ok) return false;
  for (const orGroup of whenExpr.split(/\s*\|\|\s*|\s+\bor\b\s+/i)) {
    const allTrue = orGroup.split(/\s*&&\s*|\s+\band\b\s+/i).every(clause => evaluateClause(clause, state).matched);
    if (allTrue) return true;
  }
  return false;
}

export function renderWorldState(state: WorldStateSnapshot, maxChars = 1600): string {
  const lines: string[] = [
    `WorldState(unit=${state.unitId}, phase=${state.phase}, invalid_streak=${state.invalidStreak}, no_progress=${state.noProgressStreak}, contradictions=${state.contradictions})`,
  ];
  if (state.facts.length) {
    lines.push(`Facts (${state.facts.length}): ${state.facts.slice(-4).map(f => `[${f.key}] ${f.text}`).join(" | ")}`);
  }
  if (state.supportedLaws.length) {
    lines.push(`SupportedLaws (${state.supportedLaws.length}): ${state.supportedLaws.map(m => `${m.name}@v${m.version} (${m.summary})`).join("; ")}`);
  }
  if (state.hypotheses.length) {
    lines.push(`Hypotheses (${state.hypotheses.length}): ${state.hypotheses.map(m => `${m.name}@v${m.version} [unverified, rev=${m.revisions}]`).join("; ")}`);
  }
  if (state.refuted.length) {
    lines.push(`Refuted (${state.refuted.length}): ${state.refuted.map(m => `${m.name}@v${m.version}${m.witness ? ` witness=${m.witness}` : ""}`).join("; ")}`);
  }
  const checks = [...state.supportedLaws, ...state.hypotheses, ...state.refuted].flatMap(belief => belief.checks ?? []);
  if (checks.length) {
    lines.push(`Checks (${checks.length}): ${checks.slice(-6).map(check =>
      `${check.checker} -> ${check.target} -> ${check.result} [coverage ${check.coverage.evidenceRefs.length}${check.coverage.complete ? "" : ", incomplete"}]`).join("; ")}`);
  }
  const joined = lines.join("\n");
  // The fitting path stays byte-identical so existing experiment arms remain comparable.
  if (joined.length <= maxChars) return joined;
  const [header, ...sections] = lines;
  const marker = "...[truncated]";
  let budget = maxChars - header.length - sections.length;
  let over = sections;
  let share = 0;
  while (over.length) {
    share = Math.floor(budget / over.length);
    const within = over.filter(line => line.length <= share);
    if (!within.length) break;
    for (const line of within) budget -= line.length;
    over = over.filter(line => line.length > share);
  }
  return [header, ...sections.map(line => {
    if (line.length <= share) return line;
    // The section label survives even a cap too small for its share.
    const keep = Math.max(line.indexOf(":") + 1, share - marker.length);
    return keep + marker.length < line.length ? `${line.slice(0, keep)}${marker}` : line;
  })].join("\n");
}
