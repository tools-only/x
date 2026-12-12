/** A bounded, domain-neutral trial over scored units; the adapter owns the score scale. */
export type TrialDelta = { valid: boolean; progress?: number; failures: number; contradictions: number; costCalls: number };
export type DomainTrial = { source: { kind: "orchestration"; name: string; version: number };
  parentVersion: number | null; remaining: number; startedPass?: number; baseline?: number; deltas: TrialDelta[] };
export function advanceDomainTrial(trial: DomainTrial, delta: TrialDelta):
  { trial: DomainTrial; verdict?: "promoted" | "rolled_back" | "inconclusive" } {
  const next = { ...trial, remaining: trial.remaining - 1, deltas: [...trial.deltas, delta] };
  if (next.remaining > 0 && !(next.deltas.length >= 2 && next.deltas.every(item => !item.valid))) return { trial: next };
  const valid = next.deltas.filter(item => item.valid);
  const scored = valid.filter(item => item.progress !== undefined);
  const progress = scored.length ? Math.max(...scored.map(item => item.progress!)) : undefined;
  return { trial: next, verdict: valid.length === 0 || progress !== undefined && trial.baseline !== undefined && progress < trial.baseline ? "rolled_back"
    : (scored.length === 0 || trial.baseline === undefined) ? "inconclusive" : "promoted" };
}
