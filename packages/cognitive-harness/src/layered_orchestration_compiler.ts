import { createHash } from "node:crypto";
import { POLICY_FORMAT, SOURCE_BYTES } from "./layered_orchestration_contract.ts";
import { policyWorker } from "./layered_orchestration_worker_client.ts";

export type CompiledPolicy = { sourceHash: string; artifactHash: string; abi: typeof POLICY_FORMAT; compilerVersion: string; javascript: string };
export const sourceHash = (source: string) => createHash("sha256").update(source).digest("hex");
export const artifactHash = (artifact: Omit<CompiledPolicy, "artifactHash">) => sourceHash(JSON.stringify([
  artifact.abi, artifact.compilerVersion, artifact.sourceHash, artifact.javascript,
]));
export async function compilePolicy(source: string, signal?: AbortSignal, timeoutMs: number | null = 2000): Promise<CompiledPolicy> {
  if (!source.trim() || Buffer.byteLength(source) > SOURCE_BYTES) throw Error(`orchestration source must have 1–${SOURCE_BYTES} UTF-8 bytes`);
  return policyWorker({ op: "compile", source }, timeoutMs, signal);
}
