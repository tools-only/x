import type { KernelEvent, Provenance, EventLog } from "./event_log.ts";
import type { PublishCandidate } from "./evolution_gate.ts";
import type { EvolutionControl } from "../layered_orchestration_contract.ts";
export type { PublishCandidate };

export type UnitOutcome = { unitId: number; valid: boolean; score?: number | null; done: boolean; failures: number; noProgress?: boolean; provenance: Provenance; summary: string; artifactHash?: string; checks?: Array<Record<string, unknown>>; failureSignature?: string; domainFacts?: Record<string, unknown> };
export interface DomainAdapter {
  readonly domainId: string;
  describe(): { taskPrompt: string; nativeTools: unknown[]; unitName: string; budgets: Record<string, unknown>; defaultEvolution?: EvolutionControl };
  onInput(raw: unknown): Array<Omit<KernelEvent, "seq" | "ts">>;
  onReceipt(raw: unknown): Array<Omit<KernelEvent, "seq" | "ts">>;
  closeUnit(raw: unknown): UnitOutcome;
  workspaceContext?(): Record<string, unknown>;
  /** Context handed to read-only consult probes. Defaults to workspaceContext(); a domain may
   *  withhold material that a probe has no use for. */
  objectiveContext?(): Record<string, unknown>;
  /** Metric keys that are bookkeeping rather than sub-metrics; excluded from host comparison. */
  reservedMetricKeys?(): readonly string[];
  /** Domain-reported baseline facts added to the evolution briefing, rendered verbatim. */
  evolutionBaseline?(): Record<string, unknown>;
  validateCandidate?(candidate: PublishCandidate, log: EventLog): { ok: boolean; reason?: string } | Promise<{ ok: boolean; reason?: string }>;
}
