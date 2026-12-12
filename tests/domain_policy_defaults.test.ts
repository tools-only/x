import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { evaluateDomainPolicy } from "../packages/cognitive-harness/src/domain_policy.ts";
import { resolvePolicy, type ExactRef, type LoopView } from "../packages/cognitive-harness/src/layered_orchestration_contract.ts";

for (const explicit of [false, true]) test(`domain use inherits omitted selections; explicit empty=${explicit}`, async () => {
  const root = mkdtempSync(join(tmpdir(), "domain-use-"));
  const eligible: ExactRef[] = ["memory", "prompt", "skill", "tool", "subagent"].map((kind, i) =>
    ({ kind: kind as ExactRef["kind"], name: `item_${i}`, version: 1, hash: `hash_${i}` }));
  const bounds = { nativeAllowed: [], nativeRequired: [], componentsAllowed: ["item_3"],
    maxActionsPerPass: 0, maxActionsPerCall: 0, remainingPassActions: 0 };
  const use = explicit ? { memory: [], prompt: [], skill: [], tools: { componentAllow: [] }, subagent: { offer: [] } } : {};
  const body = `// loop-policy-ts-v1
import type {PolicyResult} from "@harness/orchestration";
export function initialState(){return null;}
export function reduce():PolicyResult{return {state:null,policy:{use:${JSON.stringify(use)},flow:{onSettle:"inherit"}}};}`;
  const policy = await evaluateDomainPolicy({ body, source: {kind:"orchestration",name:"policy",version:1,hash:"policy"},
    eventId: 1, view: { components: eligible } as LoopView, statePath: join(root,"state.json"), eligible, bounds });
  for (const kind of ["memory", "prompt", "skill"] as const)
    assert.deepEqual(policy.use[kind], explicit ? [] : eligible.filter(ref => ref.kind === kind));
  assert.deepEqual(policy.use.subagent.offer, explicit ? [] : eligible.filter(ref => ref.kind === "subagent"));
  assert.deepEqual(policy.use.tools.componentAllow, explicit ? [] : eligible.filter(ref => ref.kind === "tool"));
  // ARC's shared resolver keeps its existing explicit-selection semantics.
  assert.deepEqual(resolvePolicy({use:{},flow:{onSettle:"inherit"}}, eligible, bounds).use.memory, []);
});
