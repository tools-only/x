import { appendFileSync, existsSync, mkdirSync, readFileSync, truncateSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { associateComponentOutcomes, pageProcessEvidence, processResourceBreakdown } from "../process_evidence.ts";
import type { ProcessExposure, ProcessOutcome } from "../process_evidence.ts";

// Two EventLog instances can be open on one file in a single process (a stale
// request handler and the request that replaced it). Allocating seq from a
// per-file high-water mark keeps appends contiguous even when their in-memory
// lists diverge.
const lastSeqByPath = new Map<string, number>();

export type Provenance = "evaluator" | "agent_precheck" | "host";
export type KernelEventKind = "input" | "action" | "receipt" | "observation" | "unit_outcome" | "bound_use"
  | "component_exposure" | "component_read" | "publication" | "activation" | "trial" | "review"
  | "compaction" | "usage" | "budget" | "scope_changed" | "workflow_trial" | "context_report"
  | "job_started" | "job_completed" | "job_canceled" | "decision";
export interface KernelEvent {
  seq: number; ts: string; unitId: number; requestId?: string;
  actor: "task" | "task_child" | "review" | "system";
  kind: KernelEventKind; provenance?: Provenance; payload: Record<string, unknown>;
}
export type EventLogView = Pick<EventLog, "list" | "page" | "associateComponents" | "resourceBreakdown">;

export class EventLog {
  private events: KernelEvent[];
  constructor(readonly filePath: string) {
    const contents = existsSync(filePath) ? readFileSync(filePath, "utf8") : "";
    const lines = contents.split("\n");
    if (lines.at(-1) === "" && contents.endsWith("\n")) lines.pop();
    const trailingLine = lines.at(-1);
    try {
      this.events = lines.filter(Boolean).map(line => JSON.parse(line));
    } catch (error) {
      if (trailingLine === undefined || lines.indexOf(trailingLine) !== lines.length - 1 || lines.length === 1 && contents.endsWith("\n")) throw error;
      const validLines = lines.slice(0, -1).filter(Boolean);
      this.events = validLines.map(line => JSON.parse(line));
      truncateSync(filePath, Buffer.byteLength(validLines.join("\n") + (validLines.length ? "\n" : ""), "utf8"));
    }
    for (const [index, event] of this.events.entries()) {
      if (event.seq !== index + 1) throw new Error("non-contiguous event sequence");
    }
    lastSeqByPath.set(resolve(filePath), this.events.length);
  }
  append(input: Omit<KernelEvent, "seq" | "ts">): KernelEvent {
    const path = resolve(this.filePath);
    const seq = Math.max(this.events.length, lastSeqByPath.get(path) ?? 0) + 1;
    const event: KernelEvent = structuredClone({ ...input, seq, ts: new Date().toISOString() });
    mkdirSync(dirname(this.filePath), { recursive: true });
    appendFileSync(this.filePath, JSON.stringify(event) + "\n", { encoding: "utf8", flush: true });
    lastSeqByPath.set(path, seq);
    this.events.push(event);
    return structuredClone(event);
  }
  list(sinceSeq = 0): KernelEvent[] {
    return structuredClone(this.events.filter(event => event.seq > sinceSeq));
  }
  page(source: "events", query: { offset: unknown; limit: unknown }) {
    if (source !== "events") throw new Error("unknown evidence source");
    return pageProcessEvidence(this.events, query);
  }
  resourceBreakdown(sinceSeq = 0) { return processResourceBreakdown(this.events, sinceSeq); }
  associateComponents() { return associateEventComponents(this.events); }
}

export function associateEventComponents(events: readonly KernelEvent[]) {
  const exposures: ProcessExposure[] = [];
  const outcomesByRequest = new Map<string, ProcessOutcome>();
  const calls: Array<{ requestId: string; component: ProcessExposure["components"][number]; ok: boolean }> = [];
  const closedAt = new Map(events.filter(event => event.kind === "unit_outcome").map(event => [event.unitId, event.seq]));
  for (const event of events) {
    if (!event.requestId) continue;
    const payload = event.payload;
    // An exposure appended after its unit closed has had no unit in which to be used.
    if (event.kind === "component_exposure") exposures.push({ requestId: event.requestId,
      settled: (closedAt.get(event.unitId) ?? 0) > event.seq,
      components: payload.component ? [payload.component as ProcessExposure["components"][number]] : payload.components as ProcessExposure["components"] });
    if (event.kind === "receipt" || event.kind === "unit_outcome") {
      const targetRequestId = typeof payload.proposalRequestId === "string" && payload.proposalRequestId
        ? payload.proposalRequestId : event.requestId;
      const previous = outcomesByRequest.get(targetRequestId) ?? { requestId: targetRequestId };
      if (event.provenance === "evaluator")
        outcomesByRequest.set(targetRequestId, { ...previous, ...payload, requestId: targetRequestId,
          checks: [...(previous.checks ?? []), ...((payload.checks as ProcessOutcome["checks"]) ?? [])] } as ProcessOutcome);
      else if (event.provenance === "agent_precheck")
        outcomesByRequest.set(targetRequestId, { ...previous,
          checks: [...(previous.checks ?? []), ...((payload.checks as ProcessOutcome["checks"]) ?? [])] });
    }
    if (event.kind === "bound_use" || event.kind === "component_read" && event.actor !== "review") calls.push({
      requestId: typeof payload.proposalRequestId === "string" && payload.proposalRequestId ? payload.proposalRequestId : event.requestId,
      component: payload.component as ProcessExposure["components"][number], ok: event.kind === "component_read" || payload.ok === true });
  }
  return associateComponentOutcomes(exposures, [...outcomesByRequest.values()], calls);
}
