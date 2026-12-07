import type { Component, LayeredComponents } from "../arc_layered_components.ts";

type Ref = Pick<Component, "kind" | "name" | "version" | "hash">;
export type TrialOutcome = { unitId: number; valid: boolean; failures: number; score?: number | null; authoritative?: boolean; interventions?: number };
export type TrialState = Ref & { status: "trial" | "superseded" | "promoted" | "rolled_back" | "inconclusive"; remaining: number; invalidStreak: number; baselineScore?: number; deltas: TrialOutcome[] };
export class TrialController {
  private active?: TrialState;
  private readonly unused = new Map<string, number>();
  constructor(private readonly options: { window?: number; invalidStreak?: number; dormantAfter?: number; store?: LayeredComponents } = {}) {}
  activate(ref: Ref, _unitId: number, options: { baselineScore?: number } = {}): TrialState {
    const superseded = this.active && this.active.status === "trial" ? { ...this.active, status: "superseded" as const } : undefined;
    if (superseded) this.options.store?.updateLineageVerdict(superseded.kind, superseded.name, superseded.version, "superseded");
    const next = { ...ref, status: "trial" as const, remaining: this.options.window ?? 3, invalidStreak: 0, baselineScore: options.baselineScore, deltas: [] };
    this.active = next;
    this.options.store?.updateLineageVerdict(next.kind, next.name, next.version, "trial");
    return superseded ?? next;
  }
  current() { return this.active ? { ...this.active, deltas: [...this.active.deltas] } : undefined; }
  hydrate(state?: TrialState) { this.active = state ? structuredClone(state) : undefined; }
  record(outcome: TrialOutcome): { trial: TrialState; verdict?: TrialState["status"] } {
    if (!this.active || this.active.status !== "trial") throw new Error("no active trial");
    const invalidStreak = outcome.authoritative === false ? this.active.invalidStreak : outcome.valid ? 0 : this.active.invalidStreak + 1;
    const trial = { ...this.active, remaining: this.active.remaining - 1, invalidStreak, deltas: [...this.active.deltas, outcome] };
    const valid = trial.deltas.filter(delta => delta.authoritative !== false && delta.valid);
    const scores = valid.flatMap(delta => typeof delta.score === "number" && Number.isFinite(delta.score) ? [delta.score] : []);
    const improved = trial.baselineScore !== undefined && scores.length > 0 && Math.max(...scores) > trial.baselineScore;
    const regressed = trial.baselineScore !== undefined && scores.length > 0 && Math.max(...scores) < trial.baselineScore;
    const shouldRollback = invalidStreak >= (this.options.invalidStreak ?? 2);
    const verdict = shouldRollback || trial.remaining <= 0 && regressed ? "rolled_back" : trial.remaining <= 0
      ? trial.deltas.some(delta => (delta.interventions ?? 0) > 0) && valid.length > 0
        && (trial.baselineScore === undefined || (trial.kind === "prompt" || trial.kind === "orchestration" ? improved : scores.length > 0))
        ? "promoted" : "inconclusive" : undefined;
    this.active = verdict ? { ...trial, status: verdict } : trial;
    if (verdict && this.options.store) {
      this.options.store.updateLineageVerdict(trial.kind, trial.name, trial.version, verdict);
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
    return { trial: this.active, ...(verdict ? { verdict } : {}) };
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
    if (status === "dormant" && head?.version === ref.version && head.hash === ref.hash)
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
