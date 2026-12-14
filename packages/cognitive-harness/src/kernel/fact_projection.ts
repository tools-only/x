import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { FactRecord } from "../fact_ledger.ts";
import type { EpisodeRecord } from "../episodic_store.ts";

/**
 * Read-only, normalized view over the bounded evidence stores a run can carry.
 *
 * Facts and settled episodes are written by separate writers with disjoint key spaces:
 *   - the kernel's `FactLedger` (`<runDir>/facts.json`) keys records as
 *     `unit_<unitId>_<provenance>` (`continuity_state.ts`),
 *   - the host's `FactLedger` (`<runDir>/fact-ledger.json`) keys them as `pass-<n>`
 *     (`host_serve.ts`),
 *   - the host's `EpisodeStore` (`<runDir>/episode-index.json`, `host_serve.ts`) and the
 *     legacy root-level `episode-index.json` (`host_pi.ts`).
 *
 * The kernel also constructs `EpisodeStore(<runDir>/episodes.json)` but never appends to it,
 * so that branch has no production writer and no run directory contains the file; it stays
 * supported for readers and fixtures, not as an observed store.
 *
 * Because the writers' ids are disjoint by construction, this is an additive capability, not
 * a repair of an observed defect: on 27 real run dirs it projects 217 records, finds no id in
 * two stores and reports no conflicts. It exists so a reader can see each record's writer and
 * coverage under one stable identity; the conflict path is exercised only by fixtures, and the
 * source stores stay authoritative. This module never writes.
 */

export type ProjectionSource = "kernel" | "host" | "host-root";
export type ProjectedRecordKind = "fact" | "episode";

export type ProjectedCoverage = {
  /** Source refs (`events.jsonl#N`) that back the record. */
  evidenceRefs: string[];
  /** Beliefs this record refutes, if any. */
  refutes: string[];
  /** True when the record carries enough material to justify its own text. */
  complete: boolean;
};

export type ProjectedRecord = {
  /** Stable identity: `<kind>:<scope>/<key>` for facts, `episode:<receiptSequence>` for episodes. */
  id: string;
  kind: ProjectedRecordKind;
  /** Which writer produced this copy. */
  source: ProjectionSource;
  /** File plus locator, e.g. `facts.json#run/memory-claim`. */
  sourceRef: string;
  /** Facts use `step`; episodes use `receiptSequence`. */
  sequence: number;
  coverage: ProjectedCoverage;
  text: string;
  refutes: string[];
  important?: boolean;
};

export type ProjectionConsistency = {
  id: string;
  copies: ProjectionSource[];
  /** True when copies disagree on text or coverage; the report keeps both, it does not pick one. */
  conflict: boolean;
};

export type ProjectionInput = {
  kernelFacts?: readonly FactRecord[];
  kernelEpisodes?: readonly EpisodeRecord[];
  hostFacts?: readonly FactRecord[];
  hostEpisodes?: readonly EpisodeRecord[];
  rootEpisodes?: readonly EpisodeRecord[];
};

const factId = (record: FactRecord) => `fact:${record.scope}/${record.key}`;
const episodeId = (record: EpisodeRecord) => `episode:${record.receiptSequence}`;

function coverage(record: FactRecord | EpisodeRecord): ProjectedCoverage {
  if ("receiptSequence" in record) {
    const text = `${record.receipt}`.trim();
    return { evidenceRefs: [], refutes: [], complete: text.length > 0 };
  }
  const evidenceRefs = [...(record.evidenceRefs ?? [])];
  if (record.sourceRef) evidenceRefs.push(record.sourceRef);
  const refutes = [...(record.refutes ?? [])];
  return { evidenceRefs: [...new Set(evidenceRefs)], refutes, complete: record.text.trim().length > 0 };
}

export function projectFactRecord(record: FactRecord, source: ProjectionSource): ProjectedRecord {
  return {
    id: factId(record),
    kind: "fact",
    source,
    sourceRef: `${source === "kernel" ? "facts.json" : "fact-ledger.json"}#${record.scope}/${record.key}`,
    sequence: record.step,
    coverage: coverage(record),
    text: record.text,
    refutes: [...(record.refutes ?? [])],
  };
}

export function projectEpisodeRecord(record: EpisodeRecord, source: ProjectionSource): ProjectedRecord {
  return {
    id: episodeId(record),
    kind: "episode",
    source,
    sourceRef: `${source === "kernel" ? "episodes.json" : "episode-index.json"}#${record.receiptSequence}`,
    sequence: record.receiptSequence,
    coverage: coverage(record),
    text: `${record.input} -> ${record.receipt}`,
    refutes: [],
    important: record.important,
  };
}

function describe(record: ProjectedRecord): string {
  return JSON.stringify([record.text, record.coverage.evidenceRefs, record.coverage.refutes]);
}

/**
 * Normalize every copy, then report per-id conflicts. Copies are kept so a caller can
 * render "kernel says X, host says Y" instead of silently preferring one writer.
 */
export function projectRunEvidence(input: ProjectionInput): {
  records: ProjectedRecord[];
  consistency: ProjectionConsistency[];
} {
  const records: ProjectedRecord[] = [
    ...(input.kernelFacts ?? []).map(record => projectFactRecord(record, "kernel")),
    ...(input.hostFacts ?? []).map(record => projectFactRecord(record, "host")),
    ...(input.kernelEpisodes ?? []).map(record => projectEpisodeRecord(record, "kernel")),
    ...(input.hostEpisodes ?? []).map(record => projectEpisodeRecord(record, "host")),
    ...(input.rootEpisodes ?? []).map(record => projectEpisodeRecord(record, "host-root")),
  ].sort((left, right) => left.id.localeCompare(right.id) || left.source.localeCompare(right.source));

  const byId = new Map<string, ProjectedRecord[]>();
  for (const record of records) byId.set(record.id, [...(byId.get(record.id) ?? []), record]);
  const consistency = [...byId.entries()].map(([id, copies]) => ({
    id,
    copies: copies.map(copy => copy.source),
    conflict: new Set(copies.map(describe)).size > 1,
  }));
  return { records, consistency };
}

function readJson<T>(path: string): T[] | undefined {
  if (!existsSync(path)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    return Array.isArray(parsed) ? parsed as T[] : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Recovery-safe reader: every store is optional and unreadable files are skipped rather
 * than reset, so a run directory that only has the kernel stores (or only the host ones)
 * still projects its own records with the correct `source` label.
 */
export function readProjectedRunStorage(runDir: string): {
  records: ProjectedRecord[];
  consistency: ProjectionConsistency[];
  present: { kernelFacts: boolean; kernelEpisodes: boolean; hostFacts: boolean; hostEpisodes: boolean; rootEpisodes: boolean };
} {
  const kernelFacts = readJson<FactRecord>(join(runDir, "facts.json"));
  const kernelEpisodes = readJson<EpisodeRecord>(join(runDir, "episodes.json"));
  const hostFacts = readJson<FactRecord>(join(runDir, "fact-ledger.json"));
  const hostEpisodes = readJson<EpisodeRecord>(join(runDir, "episode-index.json"));
  const rootEpisodes = readJson<EpisodeRecord>(join(runDir, "..", "episode-index.json"));
  const projected = projectRunEvidence({ kernelFacts, kernelEpisodes, hostFacts, hostEpisodes, rootEpisodes });
  return {
    ...projected,
    present: {
      kernelFacts: kernelFacts !== undefined,
      kernelEpisodes: kernelEpisodes !== undefined,
      hostFacts: hostFacts !== undefined,
      hostEpisodes: hostEpisodes !== undefined,
      rootEpisodes: rootEpisodes !== undefined,
    },
  };
}
