import { sourceHash } from "./layered_orchestration_compiler.ts";
import type { PolicyPersistence, PolicyRecord } from "./layered_orchestration_coordinator.ts";

const ENTRY = "layered-orchestration-state";

export function createPolicyPersistence(port: {
  entries(): readonly unknown[];
  append(customType: string, data: unknown): void;
}): PolicyPersistence {
  function load(): PolicyRecord | null {
    const entry = port.entries().findLast((item): item is { data: unknown } =>
      !!item && typeof item === "object" && "type" in item && item.type === "custom" &&
      "customType" in item && item.customType === ENTRY);
    if (!entry) return null;
    const data = entry.data as { payload?: unknown; digest?: unknown } | null;
    if (typeof data?.payload !== "string" || sourceHash(data.payload) !== data.digest) {
      throw Error("Corrupt orchestration session entry: integrity mismatch");
    }
    const record = JSON.parse(data.payload) as PolicyRecord;
    if (!Number.isSafeInteger(record?.revision) || record.revision < 1) throw Error("Corrupt orchestration session revision");
    return record;
  }
  return {
    load,
    commit(expectedRevision, next) {
      if ((load()?.revision ?? 0) !== expectedRevision || next.revision !== expectedRevision + 1) {
        throw Error("Orchestration session revision conflict");
      }
      const payload = JSON.stringify(next);
      port.append(ENTRY, { payload, digest: sourceHash(payload) });
    },
  };
}
