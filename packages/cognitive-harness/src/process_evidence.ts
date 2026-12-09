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
export function pageProcessEvidence(source: readonly object[], query: { offset: unknown; limit: unknown }) {
  const { offset, limit } = query;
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


export type ProcessExposure = {
  requestId: string; components: Array<{ kind: string; name: string; version: number; hash: string }>;
};
export type ProcessOutcome = {
  requestId: string; artifactHash?: string; valid?: boolean; score?: number;
  used?: string[]; checks?: Array<{ kind: string; name: string; version: number; hash: string; ok: boolean; elapsed_ms?: number }>;
};

/** Deterministically associate exact exposed versions with later public outcomes; this is not causal attribution. */
export function associateComponentOutcomes(exposures: readonly ProcessExposure[], outcomes: readonly ProcessOutcome[], calls: readonly { requestId: string; component: ProcessExposure["components"][number]; ok: boolean }[] = []) {
  const outcomeByRequest = new Map(outcomes.map(outcome => [outcome.requestId, outcome]));
  const groups = new Map<string, { ref: ProcessExposure["components"][number]; requests: Set<string>;
    outcomes: Map<string, ProcessOutcome>; exposed: Set<string>; used: Set<string>; checks: Map<string, NonNullable<ProcessOutcome["checks"]>[number]> }>();
  for (const exposure of exposures) {
    for (const ref of exposure.components) {
      const key = `${ref.kind}/${ref.name}@v${ref.version}:${ref.hash}`;
      let group = groups.get(key);
      if (!group) {
        group = { ref, requests: new Set(), outcomes: new Map(), exposed: new Set(), used: new Set(), checks: new Map() };
        groups.set(key, group);
      }
      group.requests.add(exposure.requestId);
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
        group = { ref, requests: new Set(), outcomes: new Map(), exposed: new Set(), used: new Set(), checks: new Map() };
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
      group = { ref, requests: new Set(), outcomes: new Map(), exposed: new Set(), used: new Set(), checks: new Map() };
      groups.set(key, group);
    }
    const outcome = outcomeByRequest.get(call.requestId);
    if (outcome) {
      group.outcomes.set(call.requestId, outcome);
      group.used.add(call.requestId);
    }
  }
  return [...groups.values()].map(group => {
    const scored = [...group.outcomes.values()].filter(outcome => typeof outcome.score === "number" && Number.isFinite(outcome.score));
    const valid = [...group.outcomes.values()].filter(outcome => outcome.valid === true).length;
    const artifacts = new Set([...group.outcomes.values()].map(outcome => outcome.artifactHash).filter(Boolean));
    const checkValues = [...group.checks.values()];
    return { ...group.ref, shownRequests: group.requests.size,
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
