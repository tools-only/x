import type { Component, LayeredComponents } from "../arc_layered_components.ts";

type Ref = Pick<Component, "kind" | "name" | "version" | "hash">;
export type TrialTrack = "tool" | "orchestration" | "prompt" | "other";
export type TrialOutcome = { unitId: number; valid: boolean; failures: number; score?: number | null; baselineScore?: number; componentFailures?: number; authoritative?: boolean; interventions?: number };
export type TrialState = Ref & { status: "trial" | "superseded" | "promoted" | "rolled_back" | "inconclusive"; remaining: number; invalidStreak: number; baselineScore?: number; mode?: "exploit" | "explore"; deltas: TrialOutcome[]; advisoryObservation?: "observed_improved" | "observed_regressed" | "observed_neutral" | "no_intervention" };

export function trialTrackOf(kind: Component["kind"]): TrialTrack {
  if (kind === "tool") return "tool";
  if (kind === "orchestration") return "orchestration";
  if (kind === "prompt") return "prompt";
  return "other";
}

export class TrialController {
  private readonly slots = new Map<TrialTrack, TrialState>();
  private lastTrack?: TrialTrack;
  private readonly unused = new Map<string, number>();
  constructor(private readonly options: { window?: number; invalidStreak?: number; dormantAfter?: number; store?: LayeredComponents;
    advisoryOnly?: boolean } = {}) {}
  activate(ref: Ref, _unitId: number, options: { baselineScore?: number; mode?: "exploit" | "explore" } = {}): TrialState {
    const track = trialTrackOf(ref.kind);
    const existing = this.slots.get(track);
    const superseded = existing && existing.status === "trial" ? { ...existing, status: "superseded" as const } : undefined;
    if (superseded) this.options.store?.updateLineageVerdict(superseded.kind, superseded.name, superseded.version, "superseded");
    const next = { ...ref, status: "trial" as const, remaining: this.options.window ?? 3, invalidStreak: 0, baselineScore: options.baselineScore, ...(options.mode ? { mode: options.mode } : {}), deltas: [] };
    this.slots.set(track, next);
    this.lastTrack = track;
    this.options.store?.updateLineageVerdict(next.kind, next.name, next.version, "trial");
    return superseded ?? next;
  }
  current(track?: TrialTrack): TrialState | undefined {
    if (track) {
      const slot = this.slots.get(track);
      return slot ? { ...slot, deltas: [...slot.deltas] } : undefined;
    }
    const last = this.lastTrack ? this.slots.get(this.lastTrack) : undefined;
    if (last && last.status === "trial") return { ...last, deltas: [...last.deltas] };
    const active = [...this.slots.values()].filter(slot => slot.status === "trial").at(-1);
    const selected = active ?? last ?? [...this.slots.values()].at(-1);
    return selected ? { ...selected, deltas: [...selected.deltas] } : undefined;
  }
  all(): TrialState[] {
    return [...this.slots.values()].map(slot => ({ ...slot, deltas: [...slot.deltas] }));
  }
  exportTrials(): TrialState[] {
    return this.all();
  }
  hydrate(state?: TrialState | TrialState[]) {
    this.slots.clear();
    this.lastTrack = undefined;
    const list = Array.isArray(state) ? state : state ? [state] : [];
    for (const item of list) {
      const track = trialTrackOf(item.kind);
      this.slots.set(track, structuredClone(item));
      this.lastTrack = track;
    }
  }
  private resolveActiveTrack(track?: TrialTrack): TrialTrack | undefined {
    if (track) return track;
    if (this.lastTrack && this.slots.get(this.lastTrack)?.status === "trial") return this.lastTrack;
    return [...this.slots.entries()].find(([, slot]) => slot.status === "trial")?.[0];
  }
  record(outcome: TrialOutcome, track?: TrialTrack): { trial: TrialState; verdict?: TrialState["status"] } {
    const targetTrack = this.resolveActiveTrack(track);
    const active = targetTrack ? this.slots.get(targetTrack) : undefined;
    if (!targetTrack || !active || active.status !== "trial") throw new Error("no active trial");
    const componentFailed = (outcome.componentFailures ?? 0) > 0;
    const invalidStreak = componentFailed
      ? active.invalidStreak + 1
      : outcome.authoritative === false ? active.invalidStreak : outcome.valid ? 0 : active.invalidStreak + 1;
    const trial = { ...active,
      remaining: active.remaining - (this.options.advisoryOnly && outcome.authoritative === false ? 0 : 1),
      invalidStreak, deltas: [...active.deltas, outcome] };
    const valid = trial.deltas.filter(delta => delta.authoritative !== false && delta.valid);
    const gains = valid.flatMap(delta => {
      const ref = typeof delta.baselineScore === "number" && Number.isFinite(delta.baselineScore)
        ? delta.baselineScore
        : trial.baselineScore;
      return typeof delta.score === "number" && Number.isFinite(delta.score) && ref !== undefined
        ? [delta.score - ref]
        : [];
    });
    const scores = valid.flatMap(delta => typeof delta.score === "number" && Number.isFinite(delta.score) ? [delta.score] : []);
    const improved = gains.length > 0 && Math.max(...gains) > 0;
    const regressed = gains.length > 0 && Math.max(...gains) < 0;
    const shouldRollback = invalidStreak >= (this.options.invalidStreak ?? 2);
    const verdict: TrialState["status"] | undefined = this.options.advisoryOnly
      ? trial.remaining <= 0 ? "inconclusive" : undefined
      : shouldRollback || (trial.remaining <= 0 && regressed && trial.mode !== "explore") ? "rolled_back" : trial.remaining <= 0
      ? trial.deltas.some(delta => (delta.interventions ?? 0) > 0) && valid.length > 0
        && (trial.baselineScore === undefined && gains.length === 0
          || (trial.kind === "prompt" || trial.kind === "orchestration" ? improved : scores.length > 0))
        ? "promoted" : "inconclusive" : undefined;
    const advisoryObservation: TrialState["advisoryObservation"] = this.options.advisoryOnly && verdict === "inconclusive"
      ? (valid.every(delta => (delta.interventions ?? 0) <= 0)
        ? "no_intervention"
        : gains.length > 0
          ? Math.max(...gains) > 0 ? "observed_improved"
            : Math.max(...gains) < 0 ? "observed_regressed" : "observed_neutral"
          : valid.length > 0 ? "observed_neutral" : undefined)
      : undefined;
    const updated: TrialState = verdict ? { ...trial, status: verdict, ...(advisoryObservation ? { advisoryObservation } : {}) } : trial;
    this.slots.set(targetTrack, updated);
    if (verdict && this.options.store) {
      this.options.store.updateLineageVerdict(trial.kind, trial.name, trial.version, verdict);
      if (this.options.advisoryOnly) return { trial: { ...updated, deltas: [...updated.deltas] }, verdict };
      const parent = this.options.store.lineageFor(trial.kind, trial.name).find(entry => entry.version === trial.version)?.parent_version;
      const head = this.options.store.current(trial.kind, trial.name);
      if (verdict === "rolled_back" && head?.version === trial.version && head.hash === trial.hash) {
        if (parent) this.options.store.reflect("restore", trial.kind, trial.name, undefined, "", parent);
        else this.options.store.reflect("retire", trial.kind, trial.name);
      } else if (verdict === "inconclusive" && head?.version === trial.version && head.hash === trial.hash) {
        this.options.store.markStatus(trial.kind, trial.name, "probation");
      } else if (verdict === "promoted" && head?.version === trial.version && head.hash === trial.hash) {
        this.options.store.markStatus(trial.kind, trial.name, "active");
      }
    }
    return { trial: { ...updated, deltas: [...updated.deltas] }, ...(verdict ? { verdict } : {}) };
  }
  recordAll(outcomeFor: (trial: TrialState) => TrialOutcome): Array<{ trial: TrialState; verdict?: TrialState["status"] }> {
    const results: Array<{ trial: TrialState; verdict?: TrialState["status"] }> = [];
    for (const [track, slot] of [...this.slots.entries()]) {
      if (slot.status !== "trial") continue;
      results.push(this.record(outcomeFor({ ...slot, deltas: [...slot.deltas] }), track));
    }
    return results;
  }
  observeOnDemand(ref: Ref, observation: { shown: boolean; used: boolean }): { status: "active" | "dormant" } {
    const head = this.options.store?.current(ref.kind, ref.name);
    if (this.options.store && (!head || head.version !== ref.version || head.hash !== ref.hash))
      return { status: "active" };
    const key = `${ref.kind}/${ref.name}`;
    const prev = this.unused.get(key) ?? 0;
    const count = observation.used ? 0 : observation.shown ? prev + 1 : prev;
    if (count > 0) this.unused.set(key, count);
    else this.unused.delete(key);
    const status = count >= (this.options.dormantAfter ?? 3) ? "dormant" : "active";
    if (status === "dormant" && !this.options.advisoryOnly && head?.version === ref.version && head.hash === ref.hash)
      this.options.store!.markStatus(ref.kind, ref.name, "dormant");
    return { status };
  }
  exportUnused(): Record<string, number> {
    return Object.fromEntries([...this.unused.entries()].filter(([, count]) => count > 0));
  }
  hydrateUnused(saved?: Record<string, number>): void {
    this.unused.clear();
    for (const [key, value] of Object.entries(saved ?? {})) {
      if (typeof value === "number" && Number.isFinite(value) && value > 0)
        this.unused.set(key, Math.trunc(value));
    }
  }
  resetUnused(kind: Component["kind"], name: string): void {
    this.unused.delete(`${kind}/${name}`);
  }
}
