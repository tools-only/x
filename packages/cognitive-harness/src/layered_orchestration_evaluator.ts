import { artifactHash, type CompiledPolicy } from "./layered_orchestration_compiler.ts";
import { POLICY_FORMAT, validateResult, type PolicyResult, type LoopEvent, type LoopView, type Json } from "./layered_orchestration_contract.ts";
import { policyWorker } from "./layered_orchestration_worker_client.ts";
export type Evaluation = { result: PolicyResult; elapsedMs: number; sourceHash: string; artifactHash: string };
export type EvaluationInput = { compiled: CompiledPolicy; event: LoopEvent; state: Json | null; initialize: boolean; view: LoopView };
export async function evaluatePolicy(input: EvaluationInput, signal?: AbortSignal): Promise<Evaluation> {
  if (input.compiled.abi !== POLICY_FORMAT || artifactHash(input.compiled) !== input.compiled.artifactHash) throw Error("orchestration artifact integrity failure");
  const started = performance.now();
  const result = validateResult(await policyWorker({ op: "evaluate", input }, 250, signal));
  return { result, elapsedMs: performance.now() - started, sourceHash: input.compiled.sourceHash, artifactHash: input.compiled.artifactHash };
}
