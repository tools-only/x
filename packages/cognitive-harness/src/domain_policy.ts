/** Shared execution boundary for agent-authored L5 policies in non-ARC domains. */
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { compilePolicy } from "./layered_orchestration_compiler.ts";
import { policyWorker } from "./layered_orchestration_worker_client.ts";
import { validateResult } from "./layered_orchestration_contract.ts";
import { resolvePolicy, type EffectivePolicy, type ExactRef, type HostBounds, type Json, type LoopView } from "./layered_orchestration_contract.ts";

export const isExecutablePolicy = (body: string) => body.trimStart().startsWith("// loop-policy-ts-v1");

export async function evaluateDomainPolicy(input: {
  body: string; source: ExactRef; eventId: number; view: LoopView;
  timeoutMs?: number | null; preview?: boolean; validate?: (policy: EffectivePolicy) => void;
  statePath: string; eligible: ExactRef[]; bounds: HostBounds;
}): Promise<EffectivePolicy> {
  const previous = existsSync(input.statePath) ? JSON.parse(readFileSync(input.statePath, "utf8")) as {
    source: ExactRef; eventId: number; state: Json;
  } : undefined;
  if (!input.preview && previous?.source.hash === input.source.hash && previous.eventId >= input.eventId)
    throw Error("domain policy event already evaluated");
  const compiled = await compilePolicy(input.body, undefined, input.timeoutMs === undefined ? 10000 : input.timeoutMs);
  const initialize = previous?.source.hash !== input.source.hash;
  const evaluation = { compiled, event: { id: input.eventId, kind: initialize ? "activated" as const : "pass_closed" as const },
    state: initialize ? null : previous!.state, initialize, view: input.view };
  // Domain runtimes start a fresh worker at each boundary; allow its startup overhead.
  const evaluated = { result: validateResult(await policyWorker({ op: "evaluate", input: { ...evaluation, executionTimeoutMs: input.timeoutMs === undefined ? 50 : input.timeoutMs } }, input.timeoutMs === undefined ? 2000 : input.timeoutMs)) };
  const policy = evaluated.result.policy;
  // Omission inherits the domain working set; explicit [] still deselects it.
  // Keep ARC's shared resolver and its pinned dependency semantics unchanged.
  const names = (kind: ExactRef["kind"]) => input.eligible.filter(ref => ref.kind === kind).map(ref => ref.name);
  const effective = resolvePolicy({ ...policy, use: { ...policy.use,
    memory: policy.use.memory ?? names("memory"), prompt: policy.use.prompt ?? names("prompt"),
    skill: policy.use.skill ?? names("skill"),
    subagent: { ...policy.use.subagent, offer: policy.use.subagent?.offer ?? names("subagent") },
  } }, input.eligible, input.bounds);
  input.validate?.(effective);
  if (input.preview) return effective;
  const next = { source: input.source, eventId: input.eventId, state: evaluated.result.state };
  writeFileSync(`${input.statePath}.tmp`, JSON.stringify(next));
  renameSync(`${input.statePath}.tmp`, input.statePath);
  return effective;
}
