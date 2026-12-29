import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { VALID_FACT_KINDS, type FactKind, type FactLedger } from "../fact_ledger.ts";
import type { EpisodeStore } from "../episodic_store.ts";
import type { KernelEvent, Provenance } from "./event_log.ts";

function factPriorityMap(priorityOrder?: readonly FactKind[]): Record<FactKind, number> {
  const validRequested = (priorityOrder ?? []).filter((kind): kind is FactKind => VALID_FACT_KINDS.includes(kind));
  const orderedKinds = [...new Set<FactKind>([...validRequested, ...VALID_FACT_KINDS])];
  return Object.fromEntries(orderedKinds.map((kind, index) => [kind, index])) as Record<FactKind, number>;
}

export interface OpenQuestion {
  id: string; statement: string; status: "open" | "closed"; openedSeq: number; updatedSeq: number;
  evidenceRefs: string[]; nextCheck?: string; closeReason?: string; componentRef?: string;
}
export interface ContinuityState {
  version: number; unitId: number; lastEventSeq: number;
  operational: {
    goalSummary?: string; currentBaselineRef?: string;
    latestAuthoritativeOutcome?: { unitId: number; valid: boolean; score?: number | null; provenance: Provenance; summary: string; sourceRef: string };
    latestFailure?: { unitId: number; artifactRef?: string; summary: string; provenance: Provenance; sourceRef: string };
    digests: Array<{ componentRef: string; output: string; updatedSeq: number }>;
  };
  epistemic: { factsRef: string; openQuestions: OpenQuestion[] };
  episodic: { episodesRef: string };
  capability: {
    activeRefs: Array<{ kind: string; name: string; version: number; hash: string; layer: string; role?: string; status: string;
      verification?: "unverified" | "pending" | "supported" | "unknown" | "counterexample" }>;
    reviewDueRefs: string[]; activeTrialSummary?: string;
  };
  budgets: { actionsLeft?: number; actionTurnsLeft?: number; submissionCallsLeft?: number; wallLeftMs?: number; unitsLeft?: number };
}

export class ContinuityStateStore {
  private state: ContinuityState;
  constructor(readonly filePath: string, private sources: { facts: FactLedger; episodes: EpisodeStore }) {
    this.state = existsSync(filePath) ? JSON.parse(readFileSync(filePath, "utf8")) : {
      version: 1, unitId: 0, lastEventSeq: 0, operational: { digests: [] },
      epistemic: { factsRef: sources.facts.filePath, openQuestions: [] }, episodic: { episodesRef: sources.episodes.filePath },
      capability: { activeRefs: [], reviewDueRefs: [] }, budgets: {},
    };
  }
  snapshot(): ContinuityState { return structuredClone(this.state); }
  private save() {
    mkdirSync(dirname(this.filePath), { recursive: true });
    writeFileSync(this.filePath + ".tmp", JSON.stringify(this.state));
    renameSync(this.filePath + ".tmp", this.filePath);
  }
  fold(event: KernelEvent): void {
    if (event.seq <= this.state.lastEventSeq) return;
    const { payload, provenance, unitId } = event;
    const sourceRef = `events.jsonl#${event.seq}`;
    if ((event.kind === "receipt" || event.kind === "unit_outcome") && provenance && typeof payload.valid === "boolean") {
      const summary = typeof payload.summary === "string" ? payload.summary : "";
      if (provenance === "evaluator") {
        this.state.operational.latestAuthoritativeOutcome = { unitId, valid: payload.valid,
          score: payload.score as number | null | undefined, provenance, summary, sourceRef };
        if (payload.valid) delete this.state.operational.latestFailure;
      }
      if (!payload.valid) {
        this.state.operational.latestFailure = { unitId, summary, provenance, sourceRef,
          artifactRef: typeof payload.artifactRef === "string" ? payload.artifactRef : undefined };
        this.sources.facts.record({ scope: "run", kind: "failure", key: `unit_${unitId}_${provenance}`, text: summary, step: event.seq, sourceRef });
      }
    }
    if (event.kind === "input" && typeof payload.goalSummary === "string") this.state.operational.goalSummary = payload.goalSummary;
    if (event.kind === "budget") {
      for (const key of ["actionsLeft", "actionTurnsLeft", "submissionCallsLeft", "wallLeftMs", "unitsLeft"] as const)
        if (typeof payload[key] === "number") this.state.budgets[key] = payload[key];
    }
    this.state.unitId = unitId;
    this.state.lastEventSeq = event.seq;
    this.save();
  }
  updateQuestion(update: Partial<OpenQuestion> & { id: string }): void {
    const previous = this.state.epistemic.openQuestions.find(item => item.id === update.id);
    const statement = (update.statement ?? previous?.statement)?.trim();
    const status = update.status ?? previous?.status ?? "open";
    if (!/^[a-z][a-z0-9_]{0,40}$/.test(update.id) || !statement) throw new Error("question needs an identifier and statement");
    if (status === "closed" && (!previous || !update.closeReason?.trim())) throw new Error("closing a question requires an existing question and reason");
    const question: OpenQuestion = { ...previous, ...structuredClone(update), statement, status,
      openedSeq: previous?.openedSeq ?? this.state.lastEventSeq, updatedSeq: this.state.lastEventSeq,
      evidenceRefs: [...new Set(update.evidenceRefs ?? previous?.evidenceRefs ?? [])],
      closeReason: status === "closed" ? update.closeReason!.trim() : undefined };
    this.state.epistemic.openQuestions = [...this.state.epistemic.openQuestions.filter(item => item.id !== update.id), question];
    this.save();
  }
  setCapabilities(refs: ContinuityState["capability"]["activeRefs"]): void {
    this.state.capability.activeRefs = structuredClone(refs);
    this.state.capability.reviewDueRefs = refs.filter(ref => ref.status === "probation" || ref.status === "contradicted" || ref.verification === "counterexample")
      .map(ref => `${ref.kind}/${ref.name}@v${ref.version}:${ref.hash}`);
    this.save();
  }
  recordDigest(componentRef: string, output: string, updatedSeq: number): void {
    this.state.operational.digests = [...this.state.operational.digests.filter(item => item.componentRef !== componentRef), { componentRef, output, updatedSeq }];
    this.save();
  }
  private renderedState(): ContinuityState {
    const state = this.snapshot();
    const { latestAuthoritativeOutcome: outcome, latestFailure: failure } = state.operational;
    if (outcome && failure && !failure.artifactRef && outcome.unitId === failure.unitId
      && outcome.summary === failure.summary && outcome.provenance === failure.provenance && !outcome.valid)
      delete state.operational.latestFailure;
    return state;
  }
  anchors(options?: { priorityOrder?: readonly FactKind[] }): string {
    const state = this.renderedState();
    const priority = factPriorityMap(options?.priorityOrder);
    const facts = this.sources.facts.list().sort((a, b) => {
      return priority[a.kind] - priority[b.kind] || b.step - a.step;
    });
    const latest = facts.reduce<typeof facts[number] | undefined>((found, fact) => !found || fact.step > found.step ? fact : found, undefined);
    const selected = [...new Set([facts[0], latest, ...facts].filter((fact): fact is typeof facts[number] => fact !== undefined))];
    const bounded = (text: string, ref: string) => text.length <= 500 ? text
      : `${text.slice(0, 300)} ... ${text.slice(-100)} [full evidence: ${ref}]`;
    const core = { ...state, operational: { ...state.operational,
      digests: state.operational.digests.slice(-2).map(digest => ({ ...digest, output: bounded(digest.output, digest.componentRef) })) },
      capability: { ...state.capability, activeRefs: state.capability.activeRefs.slice(-5) } };
    const episodes = this.sources.episodes.list().slice(-2).map(episode => ({ ...episode,
      input: bounded(episode.input, state.episodic.episodesRef), receipt: bounded(episode.receipt, state.episodic.episodesRef),
      outcome: bounded(episode.outcome, state.episodic.episodesRef) }));
    const base = { continuity: core, facts: [] as typeof facts, episodes, factsRef: state.epistemic.factsRef,
      episodesRef: state.episodic.episodesRef };
    for (const fact of selected) {
      const next = { ...fact, text: bounded(fact.text, fact.sourceRef ?? state.epistemic.factsRef) };
      if (JSON.stringify({ ...base, facts: [...base.facts, next] }).length > 6000) break;
      base.facts.push(next);
    }
    return JSON.stringify(base);
  }
  render(maxChars = 2400, options?: { priorityOrder?: readonly FactKind[] }): string {
    const text = this.anchors(options);
    if (text.length <= maxChars) return text;
    const priority = factPriorityMap(options?.priorityOrder);
    // priorityOrder decides precedence only. Excluding unlisted kinds turned an ordering knob into a
    // visibility filter: declaring an order deleted whole categories, and declaring nothing left just
    // three. Every kind now competes and the per-entry budget below decides what fits. The default
    // order of VALID_FACT_KINDS still ranks refuted/failure/constraint ahead of the rest.
    // Time-ordered groups are reversed so the head of each group is the most recent entry: anchors()
    // keeps the tail of every list (slice(-N)), so taking the head here used to surface the oldest
    // digest or episode and drop the newest — the two paths disagreed on direction.
    const groups = [
      this.sources.facts.list()
        .sort((a, b) => priority[a.kind] - priority[b.kind] || b.step - a.step)
        .map(fact => ({ prefix: `[${fact.kind}] ${fact.sourceRef ?? this.state.epistemic.factsRef} `, text: fact.text })),
      this.state.epistemic.openQuestions.filter(question => question.status === "open").reverse()
        .map(question => ({ prefix: `open_question ${question.id} ${question.evidenceRefs.join(" ")} `,
          text: `${question.statement} ${question.nextCheck ?? ""}` })),
      [...this.state.capability.activeRefs].reverse().map(ref => ({ prefix: "component ", text: JSON.stringify(ref) })),
      [...this.state.operational.digests].reverse().map(digest => ({ prefix: `digest ${digest.componentRef} `, text: digest.output })),
      [...this.sources.episodes.list()].reverse().map(episode => ({ prefix: `episode input@${episode.inputSequence} receipt@${episode.receiptSequence} `,
        text: episode.outcome })),
    ];
    const entries = [
      { prefix: `state ${JSON.stringify({ unitId: this.state.unitId, lastEventSeq: this.state.lastEventSeq, stateRef: this.filePath })} `, text: "" },
      ...[this.state.operational.latestAuthoritativeOutcome, this.renderedState().operational.latestFailure].filter(Boolean)
        .map(item => ({ prefix: JSON.stringify({ ...item, summary: undefined }) + " ", text: item!.summary })),
      ...groups.flatMap(group => group.slice(0, 1)), ...groups.flatMap(group => group.slice(1)),
    ];
    let minimum = 0;
    const selected = entries.filter(entry => {
      const size = entry.prefix.length + Math.min(entry.text.length, 100) + 1;
      if (minimum + size > maxChars) return false;
      minimum += size;
      return true;
    });
    if (!selected.length) return entries[0].prefix.slice(0, Math.max(0, maxChars));
    const fixed = selected.reduce((sum, entry) => sum + entry.prefix.length + 1, 0);
    const reservedText = selected.reduce((sum, entry) => sum + Math.min(entry.text.length, 100), 0);
    const perEntry = 100 + Math.floor((maxChars - fixed - reservedText) / selected.length);
    return selected.map(entry => entry.prefix + entry.text.slice(0, perEntry)).join("\n");
  }
}
