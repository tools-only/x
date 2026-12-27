type Evidence = Record<string, any> & { sequence: number };
type Finding = {
  id: string; statement: string; version: number; status: "open" | "closed";
  sequence: number; opened_sequence: number; evidence_sequences: number[];
  next_check?: string; close_reason?: string; component?: string;
};

export function reviseFinding(findings: Finding[], update: Partial<Finding> & { id: string }, sequence: number): Finding[] {
  const previous = findings.find(item => item.id === update.id);
  const status = update.status ?? "open";
  const statement = (update.statement ?? previous?.statement)?.trim();
  const closeReason = update.close_reason?.trim();
  const references = update.evidence_sequences ?? previous?.evidence_sequences ?? [];
  if (!statement) throw new Error("finding requires a non-empty statement");
  if (!/^[a-z][a-z0-9_-]{0,40}$/.test(update.id)) {
    throw new Error("finding id must match /^[a-z][a-z0-9_-]{0,40}$/ (lowercase letters, digits, underscores, or hyphens)");
  }
  if (status === "closed" && (!previous || !closeReason)) throw new Error("closing a finding requires an existing finding and a reason");
  if (references.some(reference => !Number.isSafeInteger(reference) || reference < 1 || reference > sequence))
    throw new Error("finding references must point to synchronized public sequences");
  const finding: Finding = {
    id: update.id, statement, status, sequence, opened_sequence: previous?.opened_sequence ?? sequence,
    version: (previous?.version ?? 0) + 1, evidence_sequences: [...new Set(references)],
    next_check: update.next_check ?? previous?.next_check, component: update.component ?? previous?.component,
    close_reason: status === "closed" ? closeReason : undefined,
  };
  return [...findings.filter(item => item.id !== update.id), finding];
}

export function reviewEvidence(events: Evidence[], checks: Evidence[], reviews: Evidence[], findings: Finding[], boundary: number) {
  const visibleEvents = events.filter(event => event.sequence <= boundary);
  const visibleChecks = checks.filter(event => event.sequence <= boundary);
  const visibleReviews = reviews.filter(review => review.sequence <= boundary);
  const versions = new Map<string, {
    component: string; version: number; publication_sequence: number | null; operation?: string;
    last_change_sequence?: number; last_task_invocation?: { sequence: number; ok: boolean };
    task_exposures: number; task_reads: number; task_invocations: number; task_invocation_errors: number;
    reported_ok_false: number; reported_stage: Record<string, number>;
    checks: Array<{ sequence: number; status: string; source?: string }>; semantic_effect: "unverified";
  }>();
  for (const event of [...visibleEvents, ...visibleChecks]) {
    const isCall = event.type === "tool" && event.actor === "task";
    const component = event.component_id ?? (isCall ? `tool/${event.tool}` : event.kind && event.name ? `${event.kind}/${event.name}`
      : event.memory ? `memory/${event.memory}` : event.tool ? `tool/${event.tool}` : undefined);
    const version = isCall ? event.component_version : event.version;
    if (!component || !Number.isSafeInteger(version)) continue;
    const key = `${component}@${version}`;
    const entry: NonNullable<ReturnType<typeof versions.get>> = versions.get(key) ?? { component, version, publication_sequence: null, task_exposures: 0, task_reads: 0,
      task_invocations: 0, task_invocation_errors: 0, reported_ok_false: 0, reported_stage: {}, checks: [], semantic_effect: "unverified" };
    if (event.type === "component_change") {
      entry.publication_sequence ??= event.sequence;
      entry.operation = event.op;
      entry.last_change_sequence = event.sequence;
    }
    if (event.actor === "task" && event.type === "component_exposure") entry.task_exposures++;
    if (event.actor === "task" && event.type === "component_read") entry.task_reads++;
    if (isCall) {
      entry.task_invocations++;
      if (event.ok === false) entry.task_invocation_errors++;
      // Reported outcome is an objective fact from the tool's JSON value, not an invocation failure.
      if (event.reported_ok === false) entry.reported_ok_false++;
      if (typeof event.reported_stage === "string" && event.reported_stage.trim()) {
        const stage = event.reported_stage.trim().slice(0, 64);
        entry.reported_stage[stage] = (entry.reported_stage[stage] ?? 0) + 1;
      }
      if (typeof event.ok === "boolean") entry.last_task_invocation = { sequence: event.sequence, ok: event.ok };
    }
    if (typeof event.status === "string") entry.checks.push({ sequence: event.sequence, status: event.status, source: event.source });
    versions.set(key, entry);
  }
  const sum = (values: unknown[]) => {
    const measured = values.filter((value): value is number => typeof value === "number" && Number.isFinite(value));
    return measured.length ? measured.reduce((total, value) => total + value, 0) : null;
  };
  const resourcesFrom = (after: number, through = boundary) => Object.fromEntries(["task", "task_child", "adapt"].map(actor => {
    const ownEvents = visibleEvents.filter(event => event.actor === actor && event.sequence > after && event.sequence <= through);
    const usage = ownEvents.filter(event => event.type === "usage");
    const missing = usage.filter(event => !event.usage || Object.keys(event.usage).length === 0 || event.incomplete).length;
    const totalTokens = sum(usage.map(event => event.usage?.totalTokens ?? event.usage?.total_tokens));
    const positiveCosts = usage.map(event => {
      const u = event.usage;
      const raw = u?.cost?.total ?? u?.cost_usd ?? u?.total_cost;
      return typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? raw : null;
    });
    const reportedCostUsd = sum(positiveCosts);
    return [actor, {
      calls: usage.length,
      usage_events: usage.length, missing_usage_events: missing,
      usage_complete: usage.length > 0 && usage.every(event => !event.incomplete
        && Number.isFinite(event.usage?.input) && Number.isFinite(event.usage?.output)),
      input_tokens: sum(usage.map(event => event.usage?.input)), output_tokens: sum(usage.map(event => event.usage?.output)),
      cached_input_tokens: sum(usage.map(event => event.usage?.cacheRead)), total_tokens: totalTokens,
      avg_tokens_per_call: usage.length > 0 && totalTokens !== null ? Math.round(totalTokens / usage.length) : null,
      cost_reported: reportedCostUsd !== null,
      reported_cost_usd: reportedCostUsd !== null ? Number(reportedCostUsd.toFixed(6)) : null,
      tool_elapsed_ms: sum(ownEvents.filter(event => event.type === "tool").map(event => event.elapsed_ms)),
      review_elapsed_ms: actor === "adapt" ? sum(visibleReviews.filter(review => review.sequence > after && review.sequence <= through).map(review => review.elapsed_ms)) : null,
    }];
  }));
  const componentVersions = [...versions.values()];
  const lastReview = visibleReviews.at(-1)?.sequence;
  return {
    component_versions: componentVersions.map(entry => ({ ...entry, check_count: entry.checks.length, checks: entry.checks.slice(-3) })),
    resources: resourcesFrom(0),
    resources_since_review: resourcesFrom(lastReview ?? 0),
    resources_previous_review_window: lastReview === undefined ? null : resourcesFrom(visibleReviews.at(-2)?.sequence ?? 0, lastReview),
    open_findings: findings.filter(item => item.status === "open" && item.sequence <= boundary).map(item => {
      const followup = componentVersions.filter(entry => entry.component === item.component).flatMap(entry =>
        entry.checks.filter(check => check.sequence > item.sequence).map(check => ({ ...check, version: entry.version })))
        .sort((left, right) => left.sequence - right.sequence);
      const invocations = componentVersions.filter(entry => entry.component === item.component).flatMap(entry =>
        entry.last_task_invocation && entry.last_task_invocation.sequence > item.sequence
          ? [{ ...entry.last_task_invocation, version: entry.version }] : []);
      const lastInvocation = invocations.sort((left, right) => left.sequence - right.sequence).at(-1);
      return { ...item, followup_check_count: followup.length, followup_checks: followup.slice(-3),
        last_followup_task_invocation: lastInvocation ?? null, assessment: "agent_judgment_pending" };
    }),
  };
}
