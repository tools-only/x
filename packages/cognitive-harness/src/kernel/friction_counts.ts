import { associateEventComponents, type KernelEvent } from "./event_log.ts";
import { processResourceBreakdown } from "../process_evidence.ts";
import { actionFingerprint, componentRef, diagnosticSnapshot, type DiagnosticSnapshot } from "./diagnostic_snapshot.ts";
import type { ContinuityState } from "./continuity_state.ts";

/** One thing counted over equal windows around one version's publication. Carries no delta or verdict. */
export type FrictionCount = {
  ref: string;
  /** The friction named by the review pass that published `ref`; the pass may have published others. */
  pass_named: string;
  counted?: string;
  /** Evaluator-graded settled units in each window. */
  window_units?: number;
  /** The window immediately preceding the before-window. */
  prior?: number;
  before?: number;
  after?: number;
  calls_prior?: number;
  calls_before?: number;
  calls_after?: number;
  shown_units_prior?: number;
  shown_units_before?: number;
  shown_units_after?: number;
  /** Replaces the `*prior` counts when the graded units ahead of the before-window do not fill a window. */
  units_prior?: number;
  window?: "insufficient-window";
  units_before?: number;
  units_after?: number;
  not_counted?: string;
};

type Side = { events: KernelEvent[]; outcomes: KernelEvent[] };
type Measure = { counted: string; of: (side: Side) => { count: number; calls?: number; shown?: number } };

export function frictionCounts(options: {
  events: KernelEvent[];
  windows: ReadonlyMap<string, { startSeq: number; endSeq: number }>;
  continuity: ContinuityState;
}): FrictionCount[] {
  const { events, windows, continuity } = options;
  const lens = (slice: KernelEvent[]): DiagnosticSnapshot => diagnosticSnapshot({ continuity, log: {
    list: () => slice,
    associateComponents: () => associateEventComponents(slice),
    resourceBreakdown: since => processResourceBreakdown(slice, since),
  } });
  const units = (counted: string, match: (payload: Record<string, unknown>) => boolean): Measure =>
    ({ counted, of: side => ({ count: side.outcomes.filter(event => match(event.payload)).length }) });
  const listed = (counted: string, count: (snapshot: DiagnosticSnapshot) => number): Measure =>
    ({ counted, of: side => ({ count: count(lens(side.events)) }) });
  const componentState = "current component state; the log keeps no per-unit history of it";
  // Every name on the Diagnostics line. A string is the reason there is nothing to count over a window.
  const counters: Record<string, Measure | string> = {
    repeated_actions: listed("distinct actions run more than once inside the window",
      snapshot => snapshot.repetition.repeatedActionFingerprints.length),
    no_progress: units("units settled with noProgress=true", payload => payload.noProgress === true),
    invalid_units: units("units settled with valid=false", payload => payload.valid === false),
    failure_signatures: listed("distinct failure signatures on more than one unit inside the window",
      snapshot => snapshot.stagnation.repeatedFailureSignatures.length),
    unprechecked_failures: listed("units settled with valid=false and no checks",
      snapshot => snapshot.capabilityFriction.unprecheckedExternalFailures),
    unused_shown: listed("component versions shown in settled units and not used inside the window",
      snapshot => snapshot.capabilityFriction.unusedShownComponents.length),
    failing_tools: listed("tool versions with a failed call inside the window",
      snapshot => snapshot.capabilityFriction.failingTools.length),
    unverified_memories: componentState,
    contradicted: componentState,
    revised_unsupported_memories: componentState,
    open_questions: "current task state; the log keeps no per-unit history of it",
    gate_rejections: "kept in the component store, not against units",
  };
  const itemMeasures = (item: string, prior: KernelEvent[]): Measure[] => {
    const snapshot = lens(prior);
    const measures: Measure[] = [];
    if (snapshot.repetition.repeatedActionFingerprints.some(entry => entry.fingerprint === item))
      measures.push({ counted: "actions with this fingerprint", of: side => ({
        count: side.events.filter(event => event.kind === "action" && actionFingerprint(event.payload) === item).length }) });
    if (snapshot.stagnation.repeatedFailureSignatures.some(entry => entry.signature === item))
      measures.push(units("units failing with this signature", payload => payload.valid === false && payload.failureSignature === item));
    const isItem = (component: unknown) => Boolean(component) && componentRef(component as Parameters<typeof componentRef>[0]) === item;
    const calls = (side: Side) => side.events.filter(event => event.kind === "bound_use" && isItem(event.payload.component));
    if (snapshot.capabilityFriction.failingTools.some(entry => entry.ref === item))
      measures.push({ counted: "failed calls of that version", of: side => ({
        count: calls(side).filter(event => event.payload.ok === false).length, calls: calls(side).length }) });
    if (snapshot.capabilityFriction.unusedShownComponents.some(entry => entry.ref === item))
      measures.push({ counted: "units that showed that version and did not use it", of: side => {
        const shown = new Set(side.events.filter(event => event.kind === "component_exposure"
          && (Array.isArray(event.payload.components) ? event.payload.components : [event.payload.component]).some(isItem))
          .map(event => event.unitId));
        const used = new Set(side.events.filter(event => isItem(event.payload.component)
          && (event.kind === "component_read" || event.kind === "bound_use" && event.payload.ok === true)).map(event => event.unitId));
        return { count: [...shown].filter(unit => !used.has(unit)).length, shown: shown.size };
      } });
    return measures;
  };

  // Review activity is not the task's friction, matching componentAttribution.
  const work = events.filter(event => event.actor !== "review");
  const settled = [...new Map(work.filter(event => event.kind === "unit_outcome" && event.provenance === "evaluator")
    .map(event => [event.unitId, event])).values()].sort((a, b) => a.seq - b.seq);
  const rows: FrictionCount[] = [];
  const seen = new Set<string>();
  for (const event of events) {
    if (event.kind !== "publication" || event.payload.retired === true) continue;
    const item = event.payload as { kind: string; name: string; version: number;
      _host?: { opened_by?: { diagnostic_ref?: string; diagnostic_ref_resolved?: boolean } } };
    const opened = item._host?.opened_by;
    const ref = `${item.kind}/${item.name}@v${item.version}`;
    const window = windows.get(ref);
    if (!opened?.diagnostic_ref || !window || seen.has(ref)) continue;
    seen.add(ref);
    const named = opened.diagnostic_ref;
    const base = { ref, pass_named: named };
    if (opened.diagnostic_ref_resolved !== true) {
      rows.push({ ...base, not_counted: "the name matched no diagnostic signal when it was given" });
      continue;
    }
    const { startSeq, endSeq } = window;
    const token = /^([a-z_]+)(=\d+)?$/.exec(named)?.[1];
    const counter = token && Object.hasOwn(counters, token) ? counters[token] : undefined;
    const measures = typeof counter === "object" ? [counter]
      : counter ? [] : itemMeasures(named, work.filter(entry => entry.seq < startSeq));
    if (!measures.length) {
      rows.push({ ...base, not_counted: typeof counter === "string" ? counter
        : "no signal recomputed from the log before publication lists this item; unverified, contradicted and revised-memory refs come from current component state, which has no per-unit history" });
      continue;
    }
    // A unit already under way at publication belongs to neither side.
    const underway = new Set(work.filter(entry => entry.seq < startSeq
      && (entry.kind === "input" || entry.kind === "action" || entry.kind === "bound_use")).map(entry => entry.unitId));
    const earlier = settled.filter(outcome => outcome.seq < startSeq);
    const later = settled.filter(outcome => outcome.seq > startSeq && outcome.seq <= endSeq && !underway.has(outcome.unitId));
    const size = Math.min(earlier.length, later.length);
    if (!size) {
      rows.push({ ...base, window: "insufficient-window", units_before: earlier.length, units_after: later.length });
      continue;
    }
    const side = (outcomes: KernelEvent[], from: number, to: number): Side => {
      const ids = new Set(outcomes.map(outcome => outcome.unitId));
      return { outcomes, events: work.filter(entry => ids.has(entry.unitId) && entry.seq > from && entry.seq < to) };
    };
    const before = side(earlier.slice(-size), 0, startSeq);
    const after = side(later.slice(0, size), startSeq, endSeq + 1);
    // The before-window holds the friction that prompted the change, so it may be an excursion.
    const prior = earlier.length >= 2 * size ? side(earlier.slice(-2 * size, -size), 0, startSeq) : undefined;
    for (const measure of measures) {
      const p = prior && measure.of(prior), b = measure.of(before), a = measure.of(after);
      rows.push({ ...base, counted: measure.counted, window_units: size,
        ...(p ? { prior: p.count } : { units_prior: earlier.length - size }), before: b.count, after: a.count,
        ...(b.calls === undefined ? {} : { ...(p ? { calls_prior: p.calls } : {}), calls_before: b.calls, calls_after: a.calls }),
        ...(b.shown === undefined ? {} : { ...(p ? { shown_units_prior: p.shown } : {}), shown_units_before: b.shown, shown_units_after: a.shown }) });
    }
  }
  return rows;
}
