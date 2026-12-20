/**
 * P1-P6 self-harness surface for the online kernel path.
 *
 * The task agent never sees filesystem paths for harness components. It sees a fixed, small
 * working set of *logical names* with one of four lifecycle states, plus the bounded
 * Failures/Successes signals that the runtime can derive mechanically from run facts:
 *
 *   created -> published, not yet visible to the agent
 *   shown   -> exposed in the working set or read explicitly
 *   called  -> a bound invocation was attempted (ok or not); `via` records who called it
 *   covered -> at least one successful bound invocation, and a later unit has already begun
 *              (so the next real move has had a chance to feed back on it)
 *
 * This module is deliberately free of I/O and of any game/domain vocabulary: it takes facts and
 * returns text. Everything it renders is derivable from `component_runs`/`components` stats.
 */

export type SelfHarnessStatus = "created" | "shown" | "called" | "covered";

/** Bounded failure classes. Nothing here judges task quality; each code names a mechanical fault. */
export type SelfHarnessFailureCode =
  | "call_failed"          // bound invocation raised
  | "publish_failed"       // definition was rejected by the runtime
  | "shown_not_called";    // exposed for several units without a single invocation

export type SelfHarnessSkipCode =
  | "no_reusable_logic"
  | "already_covered"
  | "need_more_task_signal";

export const SELF_HARNESS_SKIP_CODES: readonly SelfHarnessSkipCode[] = [
  "no_reusable_logic", "already_covered", "need_more_task_signal",
];

export type SelfHarnessToolFact = {
  name: string;
  version: number;
  summary?: string;
  /** Runtime lifecycle status of the component (active/probation/dormant/...). */
  status?: string;
  role?: string;
  retired?: boolean;
  /** Bound invocations (attempts). */
  invocations?: number;
  oks?: number;
  failures?: number;
  reads?: number;
  consecutiveFailures?: number;
  lastUsedStep?: number;
  lastFailureWitness?: string;
  lastPublishError?: string;
  consecutivePublishFailures?: number;
};

export type SelfHarnessCandidate = { name: string; params?: string[] };

export type SelfHarnessSkip = { name: string; code: SelfHarnessSkipCode; atStep?: number };

export type SelfHarnessEntry = {
  name: string;
  kind: "tool";
  version: number;
  status: SelfHarnessStatus;
  /** Mechanical provenance labels; never inferred from prose. */
  via: string[];
  calls: number;
  oks: number;
  failures: number;
  summary: string;
  witness?: string;
};

export type SelfHarnessSignal = { code: string; name?: string; detail: string };

export type SelfHarnessView = {
  entries: SelfHarnessEntry[];
  failures: SelfHarnessSignal[];
  successes: SelfHarnessSignal[];
  candidates: SelfHarnessCandidate[];
  skips: SelfHarnessSkip[];
  /** True for every view: the working set is name-only by construction. */
  hides_paths: true;
};

const clampText = (value: unknown, limit: number) => {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
};

/** Units a component may sit in `shown` before that counts as a failure (P2 signal). */
export const SHOWN_NOT_CALLED_UNITS = 3;

const deriveStatus = (fact: SelfHarnessToolFact, cycle: number): SelfHarnessStatus => {
  const calls = Math.max(0, Number(fact.invocations ?? 0));
  const oks = Math.max(0, Number(fact.oks ?? 0));
  if (oks > 0) {
    const last = fact.lastUsedStep;
    // A successful call in an earlier unit has already had a chance to feed the next decision.
    return typeof last === "number" && last < cycle ? "covered" : "called";
  }
  if (calls > 0) return "called";
  if (Math.max(0, Number(fact.reads ?? 0)) > 0) return "shown";
  return "created";
};

const deriveVia = (fact: SelfHarnessToolFact, status: SelfHarnessStatus, cycle: number): string[] => {
  const via: string[] = ["published"];
  const calls = Math.max(0, Number(fact.invocations ?? 0));
  if (fact.reads && fact.reads > 0) via.push("read");
  if (calls > 0) via.push(fact.lastUsedStep === cycle ? "task call this unit" : "task call");
  if (status === "covered" && typeof fact.lastUsedStep === "number") via.push(`used at step ${fact.lastUsedStep}`);
  if (fact.role) via.push(`role ${fact.role}`);
  return via;
};

/**
 * Build the working set. `cycle` is the current unit counter: a call made in a *previous* unit
 * promotes `called` to `covered`, which is the only state that means "the next real move had a
 * chance to react to it". Retired tools stay out of the working set; their history stays in logs.
 */
export function buildSelfHarnessView(input: {
  tools: SelfHarnessToolFact[];
  candidates?: SelfHarnessCandidate[];
  skips?: SelfHarnessSkip[];
  cycle: number;
  maxEntries?: number;
}): SelfHarnessView {
  const cycle = Math.max(0, Math.floor(Number(input.cycle ?? 0)));
  const maxEntries = Math.max(1, Math.min(24, Math.floor(Number(input.maxEntries ?? 8))));
  const entries: SelfHarnessEntry[] = [];
  const failures: SelfHarnessSignal[] = [];
  const successes: SelfHarnessSignal[] = [];

  for (const fact of input.tools) {
    if (fact.retired) continue;
    const status = deriveStatus(fact, cycle);
    const calls = Math.max(0, Number(fact.invocations ?? 0));
    const oks = Math.max(0, Number(fact.oks ?? 0));
    const fails = Math.max(0, Number(fact.failures ?? 0));
    entries.push({
      name: String(fact.name),
      kind: "tool",
      version: Math.max(0, Number(fact.version ?? 0)),
      status,
      via: deriveVia(fact, status, cycle),
      calls, oks, failures: fails,
      summary: clampText(fact.summary, 80),
      ...(fact.lastFailureWitness ? { witness: clampText(fact.lastFailureWitness, 120) } : {}),
    });

    const publishFaults = Math.max(0, Number(fact.consecutivePublishFailures ?? 0));
    const callFaults = Math.max(0, Number(fact.consecutiveFailures ?? 0));
    if (publishFaults >= 2) {
      failures.push({ code: "publish_failed", name: fact.name,
        detail: `rejected ${publishFaults}x: ${clampText(fact.lastPublishError, 120)}` });
    } else if (callFaults >= 2) {
      failures.push({ code: "call_failed", name: fact.name,
        detail: `failed ${callFaults}x in a row: ${clampText(fact.lastFailureWitness, 120)}` });
    } else if (status === "shown" && calls === 0 && Math.max(0, Number(fact.reads ?? 0)) >= SHOWN_NOT_CALLED_UNITS) {
      failures.push({ code: "shown_not_called", name: fact.name,
        detail: `exposed ${fact.reads} times without a call` });
    }
    if (oks > 0 && fact.lastUsedStep === cycle) {
      successes.push({ code: "called", name: fact.name, detail: `called ${calls}x, ${oks} ok` });
    }
  }

  // Most recently useful first: covered/called entries outrank a long tail of never-touched ones.
  const rank: Record<SelfHarnessStatus, number> = { covered: 0, called: 1, shown: 2, created: 3 };
  entries.sort((left, right) => rank[left.status] - rank[right.status] || right.version - left.version
    || left.name.localeCompare(right.name));

  const skips = (input.skips ?? []).filter(item => SELF_HARNESS_SKIP_CODES.includes(item.code));
  return {
    entries: entries.slice(0, maxEntries),
    failures: failures.slice(0, 3),
    successes: successes.slice(0, 3),
    candidates: (input.candidates ?? []).slice(0, 6),
    skips: skips.slice(-6),
    hides_paths: true,
  };
}

/** `promote()` with no name takes the first candidate: the runtime, not the agent, picks. */
export function pickPromotionCandidate(
  candidates: SelfHarnessCandidate[], name?: string,
): SelfHarnessCandidate | undefined {
  if (name) return candidates.find(item => item.name === name);
  return candidates[0];
}

export function formatCandidateLine(candidate: SelfHarnessCandidate): string {
  const params = (candidate.params ?? []).join(", ");
  return `${candidate.name}(${params})`;
}

/**
 * Render the resident working set. Every line is name-only: no directory, no file name, no
 * extension. The block stays under a hard character cap so it can be resident every turn (P3's
 * short window) without becoming a second encyclopedia.
 */
export function renderSelfHarnessBlock(view: SelfHarnessView, options: { maxChars?: number } = {}): string {
  const maxChars = Math.max(400, Math.floor(Number(options.maxChars ?? 1400)));
  const lines: string[] = ["[Self Harness]"];
  if (view.entries.length === 0) {
    lines.push("tools: none yet; a @tool function, promote(name) or save_tool(name, body) publishes one");
  } else {
    lines.push("tools:");
    for (const entry of view.entries) {
      const tally = entry.calls > 0 ? ` calls ${entry.oks}/${entry.calls} ok` : "";
      lines.push(`  ${entry.name} | ${entry.status} | v${entry.version} | ${entry.via.join("; ")}${tally}`);
    }
  }
  if (view.failures.length) {
    lines.push("failures:");
    for (const signal of view.failures) lines.push(`  ${signal.name ?? "-"} ${signal.code}: ${signal.detail}`);
  }
  if (view.successes.length) {
    lines.push("successes:");
    for (const signal of view.successes) lines.push(`  ${signal.name ?? "-"} ${signal.detail}`);
  }
  if (view.candidates.length) {
    lines.push(`candidates: ${view.candidates.map(formatCandidateLine).join(", ")}`);
    lines.push("  promote(name) publishes one as a callable tool; save_tool(name, body) takes full source");
  }
  if (view.skips.length) {
    lines.push(`skipped: ${view.skips.map(item => `${item.name} (${item.code})`).join(", ")}`);
  }
  let text = lines.join("\n");
  if (text.length > maxChars) {
    const kept: string[] = [];
    for (const line of text.split("\n")) {
      if (kept.join("\n").length + line.length + 1 > maxChars - 24) break;
      kept.push(line);
    }
    text = `${kept.join("\n")}\n[Self Harness truncated]`;
  }
  return text;
}
