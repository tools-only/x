export type ResourceEvent = {
  seq: number; actor: string; kind: string; payload: Record<string, unknown>;
};

export function processResourceBreakdown(events: readonly ResourceEvent[], sinceSeq = 0) {
  const sum = (values: unknown[]): number | null => {
    const measured = values.filter((value): value is number => typeof value === "number" && Number.isFinite(value));
    return measured.length ? measured.reduce((total, value) => total + value, 0) : null;
  };
  return Object.fromEntries((["task", "task_child", "review"] as const).map(actor => {
    const own = events.filter(event => event.actor === actor && event.seq > sinceSeq);
    const usage = own.filter(event => event.kind === "usage").map(event => {
      const value = event.payload.usage;
      const data = value && typeof value === "object" ? value as Record<string, unknown> : {};
      const details = data.prompt_tokens_details as Record<string, unknown> | undefined;
      const input = data.input ?? data.prompt_tokens ?? data.input_tokens;
      const output = data.output ?? data.completion_tokens ?? data.output_tokens;
      return { data: { input, output, cacheRead: data.cacheRead ?? details?.cached_tokens ?? data.cache_read_input_tokens,
        totalTokens: data.totalTokens ?? data.total_tokens ?? (typeof input === "number" && Number.isFinite(input)
          && typeof output === "number" && Number.isFinite(output) ? input + output : undefined) }, incomplete: event.payload.incomplete };
    });
    return [actor, {
      usage_events: usage.length,
      missing_usage_events: usage.filter(item => item.incomplete || !Number.isFinite(item.data.input) || !Number.isFinite(item.data.output)).length,
      usage_complete: usage.length > 0 && usage.every(item => !item.incomplete && Number.isFinite(item.data.input) && Number.isFinite(item.data.output)),
      input_tokens: sum(usage.map(item => item.data.input)), output_tokens: sum(usage.map(item => item.data.output)),
      cached_input_tokens: sum(usage.map(item => item.data.cacheRead)), total_tokens: sum(usage.map(item => item.data.totalTokens)),
      tool_elapsed_ms: sum(own.filter(event => event.kind === "action" || event.kind === "bound_use").map(event => event.payload.elapsed_ms)),
      review_elapsed_ms: actor === "review" ? sum(own.filter(event => event.kind === "review").map(event => event.payload.elapsed_ms)) : null,
    }];
  })) as Record<"task" | "task_child" | "review", {
    usage_events: number; missing_usage_events: number; usage_complete: boolean;
    input_tokens: number | null; output_tokens: number | null; cached_input_tokens: number | null;
    total_tokens: number | null; tool_elapsed_ms: number | null; review_elapsed_ms: number | null;
  }>;
}

/** Page public records without losing oversized entries. */
export function pageProcessEvidence(source: readonly object[], query: { offset: unknown; limit: unknown; where?: unknown }) {
  const { offset, limit, where } = query;
  let conditions: Array<[string, unknown]> = [];
  if (where !== undefined) {
    if (!where || typeof where !== "object" || Array.isArray(where)) throw Error("where must be an object of scalar equality conditions");
    conditions = Object.entries(where);
    if (conditions.length < 1 || conditions.length > 8 || conditions.some(([key, value]) =>
      !key || key.length > 128 || ["__proto__", "prototype", "constructor"].includes(key) ||
      !(value === null || typeof value === "boolean" || typeof value === "string" && value.length <= 1024 ||
        typeof value === "number" && Number.isFinite(value))))
      throw Error("where requires 1-8 bounded scalar equality conditions");
  }
  if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0)
    throw Error("offset must be a nonnegative integer");
  if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1)
    throw Error("limit must be a positive integer");
  const startOffset = offset;
  const pageLimit = Math.min(limit, 20);
  const records: object[] = [];
  let total = 0;
  let pageChars = 0;
  let full = false;
  function add(record: object, chars: number) {
    if (total++ < startOffset || full) return;
    if (records.length >= pageLimit || pageChars + chars + 1 > 12000) {
      full = true;
      return;
    }
    records.push(record);
    pageChars += chars + 1;
  }
  for (const [index, record] of source.entries()) {
    if (!conditions.every(([key, value]) => Object.hasOwn(record, key) &&
      (record as Record<string, unknown>)[key] === value)) continue;
    const text = JSON.stringify(record);
    if (text.length <= 4000) { add(record, text.length); continue; }
    for (let start = 0; start < text.length; start += 1000) {
      const fragment = { record_index: index, char_offset: start, total_chars: text.length,
        json_fragment: text.slice(start, start + 1000) };
      add(fragment, JSON.stringify(fragment).length);
    }
  }
  return { total, offset, next_offset: offset + records.length < total ? offset + records.length : null, records };
}


/**
 * Where a Python attempt failed. The outer `error` of a kernel result only says the cell did not
 * return cleanly; a compile or validation failure inside the cell is reported the same way as a
 * runtime exception, so an empty `error` is not evidence that anything ran.
 */
export type KernelRunOutcome = "ok" | "inner_failure" | "outer_failure";
export type KernelRunFailure = "none" | "compile" | "validation" | "timeout" | "runtime";

export type KernelRunClassification = {
  outcome: KernelRunOutcome;
  failure: KernelRunFailure;
  /** True when the cell failed before producing any artifact, so nothing was executed. */
  beforeExecution: boolean;
  diagnostic?: string;
  evidence: { invocations: number; published: number; outputChars: number };
};

const OUTER_FAILURE_MARKERS = [
  "the kernel exited",
  "kernel shutting down",
  "the timed-out worker could not be interrupted",
  "a cell remained blocked after its soft compute timeout",
];
const COMPILE_DIAGNOSTIC = /^(SyntaxError|IndentationError|TabError)\b/;
const VALIDATION_DIAGNOSTIC = /^(ValueError: )?(unresolved tool dependencies|invalid (?:tool )?(?:request|arguments?))/i;
const TIMEOUT_DIAGNOSTIC = /CellTimeoutError|compute soft-timeout exceeded|hard[- ]timeout|timed out/i;
const COMPILE_STATUSES = new Set(["compile_error", "compilation_error", "syntax_error"]);
const VALIDATION_STATUSES = new Set(["invalid", "validation_error", "rejected", "rejected_invalid"]);
const FAILURE_STATUSES = new Set([...COMPILE_STATUSES, ...VALIDATION_STATUSES, "error", "failed", "failure"]);

const runEvidence = (record: Record<string, unknown>): KernelRunClassification["evidence"] => ({
  invocations: Array.isArray(record.invocations) ? record.invocations.length : 0,
  published: Array.isArray(record.published) ? record.published.length : 0,
  outputChars: String(typeof record.text === "string" ? record.text : typeof record.stdout === "string" ? record.stdout : "").trim().length,
});
const numeric = (value: unknown): number | undefined => typeof value === "number" && Number.isFinite(value) ? value : undefined;
const ranAnything = (evidence: KernelRunClassification["evidence"]) =>
  evidence.invocations > 0 || evidence.published > 0 || evidence.outputChars > 0;

/** Classify one kernel result so outer transport/kernel failure and inner compile/validation failure stay separable. */
export function classifyKernelRun(result: unknown): KernelRunClassification {
  const empty = { invocations: 0, published: 0, outputChars: 0 };
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    return { outcome: "outer_failure", failure: "runtime", beforeExecution: true,
      diagnostic: result === undefined ? "kernel produced no result" : `unexpected kernel result ${typeof result}`, evidence: empty };
  }
  const record = result as Record<string, unknown>;
  const evidence = runEvidence(record);
  const diagnostic = typeof record.error === "string" && record.error.trim() ? record.error.trim() : undefined;
  const outer = (reason: string): KernelRunClassification =>
    ({ outcome: "outer_failure", failure: "runtime", beforeExecution: true, diagnostic: reason, evidence });
  const inner = (failure: KernelRunFailure, reason?: string, beforeExecution = false): KernelRunClassification =>
    ({ outcome: "inner_failure", failure, beforeExecution, diagnostic: reason, evidence });

  if (record.dead === true || record.kernel_dead === true) return outer(diagnostic ?? "kernel died before returning a result");

  const compileRc = numeric(record.compile_rc ?? record.compileRc ?? record.compile_exit_code);
  if (compileRc !== undefined && compileRc !== 0) return inner("compile", diagnostic ?? `compile exit code ${compileRc}`, true);
  const rc = numeric(record.rc ?? record.exit_code ?? record.returncode ?? record.return_code);
  if (rc !== undefined && rc !== 0) {
    const executed = ranAnything(evidence);
    return inner(executed ? "runtime" : "compile", diagnostic ?? `exit code ${rc}`, !executed);
  }

  const status = typeof record.status === "string" ? record.status.trim().toLowerCase() : undefined;
  if (status && FAILURE_STATUSES.has(status)) {
    const failure: KernelRunFailure = COMPILE_STATUSES.has(status) ? "compile" : VALIDATION_STATUSES.has(status) ? "validation" : "runtime";
    return inner(failure, diagnostic ?? `status ${status}`, failure !== "runtime" && !ranAnything(evidence));
  }

  if (diagnostic) {
    if (OUTER_FAILURE_MARKERS.some(marker => diagnostic === marker || diagnostic.startsWith(marker)) || /^exit code \d+/.test(diagnostic))
      return outer(diagnostic);
    if (COMPILE_DIAGNOSTIC.test(diagnostic)) return inner("compile", diagnostic, !ranAnything(evidence));
    if (VALIDATION_DIAGNOSTIC.test(diagnostic)) return inner("validation", diagnostic, !ranAnything(evidence));
    if (TIMEOUT_DIAGNOSTIC.test(diagnostic)) return inner("timeout", diagnostic);
    return inner("runtime", diagnostic);
  }
  return { outcome: "ok", failure: "none", beforeExecution: false, evidence };
}

/**
 * A finished run counts as verification evidence only when it also left something observable
 * (an invocation record, a publication, or output). An empty `error` alone proves nothing ran.
 */
export function supportsVerification(result: unknown): boolean {
  const classification = classifyKernelRun(result);
  return classification.outcome === "ok" && ranAnything(classification.evidence);
}

export type ProcessExposure = {
  requestId: string; components: Array<{ kind: string; name: string; version: number; hash: string }>;
  /** Whether the unit that showed them has since closed; callers that do not track closing leave it unset. */
  settled?: boolean;
};
export type ProcessOutcome = {
  requestId: string; artifactHash?: string; valid?: boolean; score?: number;
  used?: string[]; checks?: Array<{ kind: string; name: string; version: number; hash: string; ok: boolean; elapsed_ms?: number }>;
};

/** Deterministically associate exact exposed versions with later public outcomes; this is not causal attribution. */
export function associateComponentOutcomes(exposures: readonly ProcessExposure[], outcomes: readonly ProcessOutcome[], calls: readonly { requestId: string; component: ProcessExposure["components"][number]; ok: boolean }[] = []) {
  const outcomeByRequest = new Map(outcomes.map(outcome => [outcome.requestId, outcome]));
  const groups = new Map<string, { ref: ProcessExposure["components"][number]; requests: Set<string>;
    outcomes: Map<string, ProcessOutcome>; exposed: Set<string>; used: Set<string>; settled: Set<string>; checks: Map<string, NonNullable<ProcessOutcome["checks"]>[number]> }>();
  const tracksSettlement = exposures.some(exposure => exposure.settled !== undefined);
  for (const exposure of exposures) {
    for (const ref of exposure.components) {
      const key = `${ref.kind}/${ref.name}@v${ref.version}:${ref.hash}`;
      let group = groups.get(key);
      if (!group) {
        group = { ref, requests: new Set(), outcomes: new Map(), exposed: new Set(), used: new Set(), settled: new Set(), checks: new Map() };
        groups.set(key, group);
      }
      group.requests.add(exposure.requestId);
      if (exposure.settled) group.settled.add(exposure.requestId);
      const outcome = outcomeByRequest.get(exposure.requestId);
      if (!outcome) continue;
      group.outcomes.set(outcome.requestId, outcome);
      group.exposed.add(outcome.requestId);
      if (outcome.used?.includes(`${ref.kind}/${ref.name}@v${ref.version}`)) group.used.add(outcome.requestId);

    }
  }
  for (const outcome of outcomes) {
    for (const check of outcome.checks ?? []) {
      const { kind, name, version, hash } = check;
      const ref = { kind, name, version, hash };
      const key = `${ref.kind}/${ref.name}@v${ref.version}:${ref.hash}`;
      let group = groups.get(key);
      if (!group) {
        group = { ref, requests: new Set(), outcomes: new Map(), exposed: new Set(), used: new Set(), settled: new Set(), checks: new Map() };
        groups.set(key, group);
      }
      group.outcomes.set(outcome.requestId, outcome);
      group.checks.set(outcome.requestId, check);
    }
  }
  for (const call of calls) {
    if (!call.ok) continue;
    const ref = call.component;
    const key = `${ref.kind}/${ref.name}@v${ref.version}:${ref.hash}`;
    let group = groups.get(key);
    if (!group) {
      group = { ref, requests: new Set(), outcomes: new Map(), exposed: new Set(), used: new Set(), settled: new Set(), checks: new Map() };
      groups.set(key, group);
    }
    group.used.add(call.requestId);
    const outcome = outcomeByRequest.get(call.requestId);
    if (outcome) group.outcomes.set(call.requestId, outcome);
  }
  return [...groups.values()].map(group => {
    const scored = [...group.outcomes.values()].filter(outcome => typeof outcome.score === "number" && Number.isFinite(outcome.score));
    const valid = [...group.outcomes.values()].filter(outcome => outcome.valid === true).length;
    const artifacts = new Set([...group.outcomes.values()].map(outcome => outcome.artifactHash).filter(Boolean));
    const checkValues = [...group.checks.values()];
    return { ...group.ref, shownRequests: group.requests.size,
      ...(tracksSettlement ? { settledShownRequests: group.settled.size } : {}),
      unscoredRequests: [...group.requests].filter(id => !outcomeByRequest.has(id)).length,
      evaluatedAttempts: group.outcomes.size, exposedAttempts: group.exposed.size,
      explicitUseAttempts: group.used.size, precheckAttempts: group.checks.size,
      acceptedChecks: checkValues.filter(check => check.ok).length,
      timedChecks: checkValues.filter(check => check.elapsed_ms !== undefined).length,
      precheckElapsedMs: checkValues.reduce((sum, check) => sum + (check.elapsed_ms ?? 0), 0), validAttempts: valid,
      uniqueArtifacts: artifacts.size, scoreRange: scored.length
        ? [Math.min(...scored.map(item => item.score!)), Math.max(...scored.map(item => item.score!))] as const : null };
  }).sort((a, b) => `${a.kind}/${a.name}@v${a.version}:${a.hash}`.localeCompare(`${b.kind}/${b.name}@v${b.version}:${b.hash}`));
}
