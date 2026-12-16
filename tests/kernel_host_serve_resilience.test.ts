import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { createInterface } from "node:readline";
import { join, resolve } from "node:path";
import test from "node:test";
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import {
  isHollowSubcallAnswer,
  LayeredComponents,
  EvolutionGate,
  DEFAULT_WORKFLOW_V0,
  resolveModelReasoningProfile,
  resolveReasoningEffort,
  artifactRefRegistryFor,
} from "../packages/cognitive-harness/src/index.ts";

for (const scenario of ["different", "same", "missing", "no-prior", "empty-prior", "long", "evolve"] as const) {
test(`comparison facts identity: ${scenario}`, async () => {
  const root = mkdtempSync(join(tmpdir(), "comparison-identity-"));
  const before = "a".repeat(64), after = scenario === "same" ? before : "b".repeat(64);
  const metrics = scenario === "long" ? Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`value${i}`, 10])) : { value: 10 };
  writeFileSync(join(root, "history.jsonl"), (scenario === "no-prior" ? [] : [
    { iteration: 1, valid: true, sha256: scenario === "missing" ? undefined : before, metrics: scenario === "empty-prior" ? {} : metrics },
    { iteration: 2, valid: false, sha256: after, metrics: { value: 99 } },
  ]).map(row => JSON.stringify(row)).join("\n"));
  const seen: string[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    seen.push(...JSON.parse(body).messages.filter((m: { role: string }) => m.role === "user").map((m: { content: string }) => m.content));
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ choices: [{ message: { content: scenario === "evolve" ? '{"changes":[]}' : '{"code":"int main(){return 0;}","decision":"Keep valid output."}' } }] }));
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const result = await invokeRuntime({ root, op: scenario === "evolve" ? "evolve" : "propose", task: "Improve a program", code: "int main(){return 0;}",
      history: "", model: "scripted", max_tokens: 512, remaining_model_calls: 2, seed_method_skill: false,
      candidate_evidence: { sha256: "c".repeat(64) },
      feedback: { iteration: 3, valid: true, sha256: scenario === "missing" ? "invalid" : after,
        metrics: Object.fromEntries(Object.keys(metrics).map(key => [key, 12])) },
      api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}` });
    assert.equal(result.runtime_error, undefined);
    const text = seen.find(text => text.includes("Comparison facts"));
    if (scenario === "no-prior" || scenario === "empty-prior") {
      assert.equal(text, undefined);
    } else {
      assert.ok(text);
      const facts = text.split("Comparison facts (host-computed from evaluator history; descriptive, not causal): ")[1].split("Active harness:")[0].split("\n")[0];
      assert.ok(facts.length <= 1400);
      assert.ok(facts.startsWith('{"comparison_source":'));
      const source = JSON.parse(facts.slice(0, facts.indexOf(',"sub_metric_delta"')) + "}").comparison_source;
      assert.deepEqual(source, { basis: "previous_valid",
        before: { iteration: 1, sha256: scenario === "missing" ? null : before, sourceRef: "history.jsonl#iteration-1" },
        after: { iteration: 3, sha256: scenario === "missing" ? null : after, sourceRef: "history.jsonl#iteration-3" } });
      assert.match(facts, /"before":10,"after":12,"delta":2/);
      assert.ok(!facts.includes("c".repeat(64)), "edit base must not replace evaluated identity");
    }
  } finally { server.close(); }
});
}

const changeMetadata = {
  rationale: "Keep this fixture focused on runtime behavior",
  use_when: "when exercising the corresponding runtime case",
  expectation: "the runtime behavior should remain correct",
};
const withChangeMetadata = (changes: unknown[]) => changes.map(change => ({
  ...changeMetadata, ...(change as Record<string, unknown>),
}));
function createGate(store: LayeredComponents, options: ConstructorParameters<typeof EvolutionGate>[1]) {
  const gate = new EvolutionGate(store, options);
  const applyChanges = gate.applyChanges.bind(gate);
  gate.applyChanges = changes => applyChanges(withChangeMetadata(changes));
  return gate;
}

test("evolve inlines patched workflow config and shows exact active memory size", async () => {
  const root = mkdtempSync(join(tmpdir(), "evolve-config-memory-"));
  const store = new LayeredComponents(join(root, "harness", "components"));
  const gate = createGate(store, { allowedLayers: ["L2", "L5"], allowedCarriers: ["memory", "orchestration"] });
  await gate.applyChanges([
    { op: "add", kind: "memory", name: "compact_law", layer: "L2", body: "exactly 17 chars!" },
    { op: "add", kind: "orchestration", name: "flow", layer: "L5", workflow_patch: { maxRepairSteps: 2, consultOnInvalid: false } },
  ]);
  const seen: Array<Array<{ role: string; content: string }>> = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    seen.push(JSON.parse(body).messages);
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ choices: [{ message: { content: seen.length === 1 ? '{"changes":[]}' : '{"code":"return 1"}' } }] }));
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const base = { root, task: "Improve candidate", model: "scripted", max_tokens: 256,
      remaining_model_calls: 2, api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}` };
    const evolved = await invokeRuntime({ ...base, op: "evolve", history: "" });
    assert.equal(evolved.runtime_error, undefined);
    const text = seen[0]!.at(-1)!.content;
    assert.match(text, /WORKFLOW_CONFIG: \{"maxRepairSteps":2,"consultOnInvalid":false/);
    assert.doesNotMatch(text, /stepEffort/);
    assert.match(text, /workflow_patch example: \{"workflow_patch":\{"planMethod":"\.\.\."\}\}/);
    assert.match(text, /consultOnInvalid\/consultOnNoProgress automatically invoke published subagent components/);
    assert.match(seen[0]![0]!.content, /replace\/distill superseded iteration data/);
    const proposed = await invokeRuntime({ ...base, op: "propose", code: "return 0", history: "" });
    assert.equal(proposed.runtime_error, undefined);
    assert.match(seen[1]!.at(-1)!.content, /\[L2 memory\/compact_law v1; 17 chars;/);
    assert.match(seen[1]![0]!.content, /\{"action":\{"op":"consult","question":"\.\.\."\}\}/);
    assert.match(seen[1]![0]!.content, /read-only isolated analyst.*ephemeral sandbox cannot read or modify your \/scratch files or publish tools/);
    assert.match(seen[1]![0]!.content, /put needed snippets in question.*persistent edits via python_eval/);
  } finally { server.close(); }
});

test("session effort stays fixed across requests even when a later host request changes it", async () => {
  const root = mkdtempSync(join(tmpdir(), "session-effort-immutable-"));
  const efforts: Array<string | undefined> = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    efforts.push(JSON.parse(body).reasoning_effort);
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ choices: [{ message: { content: '{"code":"return 1"}' } }] }));
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const base = { root, op: "propose", task: "Improve", code: "return 0", history: "", model: "glm-5.3-flash",
      max_tokens: 256, remaining_model_calls: 1, api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}` };
    assert.equal((await invokeRuntime({ ...base, reasoning_effort: "low" })).runtime_error, undefined);
    assert.equal((await invokeRuntime({ ...base, reasoning_effort: "high" })).runtime_error, undefined);
    assert.deepEqual(efforts, ["low", "low"]);
    const state = JSON.parse(readFileSync(join(root, "harness", "runtime-state.json"), "utf8"));
    assert.deepEqual(state.sessionReasoningEffort, { requested: "low" });
  } finally { server.close(); }
});

test("first explicit host effort locks after an unspecified default-free request", async () => {
  const root = mkdtempSync(join(tmpdir(), "late-initial-effort-"));
  const efforts: Array<string | undefined> = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    efforts.push(JSON.parse(body).reasoning_effort);
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ choices: [{ message: { content: efforts.length === 1 ? '{"changes":[]}' : '{"code":"return 1"}' } }] }));
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const base = { root, task: "Improve", history: "", model: "scripted", max_tokens: 256,
      remaining_model_calls: 1, api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}` };
    assert.equal((await invokeRuntime({ ...base, op: "evolve" })).runtime_error, undefined);
    assert.equal(JSON.parse(readFileSync(join(root, "harness", "runtime-state.json"), "utf8")).sessionReasoningEffort, undefined);
    assert.equal((await invokeRuntime({ ...base, op: "propose", code: "return 0", reasoning_effort: "low" })).runtime_error, undefined);
    assert.equal((await invokeRuntime({ ...base, op: "propose", code: "return 0", reasoning_effort: "high" })).runtime_error, undefined);
    assert.deepEqual(efforts, [undefined, "low", "low"]);
  } finally { server.close(); }
});

test("profile default locks before a later conflicting host effort", async () => {
  const root = mkdtempSync(join(tmpdir(), "profile-initial-effort-"));
  const efforts: Array<string | undefined> = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    efforts.push(JSON.parse(body).reasoning_effort);
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ choices: [{ message: { content: '{"code":"return 1"}' } }] }));
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const base = { root, op: "propose", task: "Improve", code: "return 0", history: "", model: "glm-5.3-flash",
      max_tokens: 256, remaining_model_calls: 1, api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}` };
    assert.equal((await invokeRuntime(base)).runtime_error, undefined);
    assert.equal((await invokeRuntime({ ...base, reasoning_effort: "high" })).runtime_error, undefined);
    assert.deepEqual(efforts, ["low", "low"]);
  } finally { server.close(); }
});

test("settle defers a blind consult and puts its diagnostic before the evolve briefing", async () => {
  const root = mkdtempSync(join(tmpdir(), "deferred-consult-"));
  const store = new LayeredComponents(join(root, "harness", "components"));
  const gate = createGate(store, { allowedLayers: ["L4", "L5"], allowedCarriers: ["subagent", "orchestration"] });
  await gate.applyChanges([
    { op: "add", kind: "subagent", name: "reviewer", body: "Review objective evidence.", layer: "L4" },
    { op: "add", kind: "orchestration", name: "workflow", body: DEFAULT_WORKFLOW_V0, layer: "L5" },
  ]);
  const seen: Array<Array<{ role: string; content: string }>> = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const payload = JSON.parse(body);
    seen.push(payload.messages);
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ choices: [{ message: { content: seen.length === 1
      ? "Two explanations: input error or stale assumption. Test one input independently."
      : '{"changes":[]}' } }] }));
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const base = { root, task: "Find a better candidate", model: "scripted", max_tokens: 256,
      remaining_model_calls: 4, api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}` };
    const pass_result = { pass: 1, max_iterations: 2, executed: 1, new_states: 0, failures: 1,
      surprises: 0, completed: false, no_progress: true, facts: ["invalid input"] };
    const settled = await invokeRuntime({ ...base, op: "settle", pass_result,
      feedback: { valid: false, validation_diagnostic: "invalid input" } });
    assert.equal(settled.review_schedule?.scheduled, true);
    const evolved = await invokeRuntime({ ...base, op: "evolve", pass_result,
      feedback: { valid: false, validation_diagnostic: "invalid input" }, history: "PARENT SUBJECTIVE DECISION: ignore failures" });
    assert.equal(evolved.runtime_error, undefined);
    assert.equal(seen.length, 2);
    assert.doesNotMatch(JSON.stringify(seen[0]), /PARENT SUBJECTIVE DECISION/);
    assert.match(seen[1].at(-1)!.content, /^Blind consult diagnostic:/);
    assert.match(seen[1].at(-1)!.content, /Evolve Briefing/);
    await invokeRuntime({ ...base, op: "refresh_policy", pass_result,
      feedback: { valid: false, validation_diagnostic: "invalid input" } });
    await invokeRuntime({ ...base, op: "settle", pass_result,
      feedback: { valid: false, validation_diagnostic: "invalid input" } });
    const state = JSON.parse(readFileSync(join(root, "harness", "runtime-state.json"), "utf8"));
    assert.equal(state.workflowSettledPass, 1);
    assert.equal(state.pendingEvolution, undefined);
    assert.equal(seen.length, 2);
  } finally { server.close(); }
});

test("solveStep evolve request survives settle and consult answer is archived at 2500 characters", async () => {
  const root = mkdtempSync(join(tmpdir(), "solve-evolve-consult-"));
  const store = new LayeredComponents(join(root, "harness", "components"));
  const gate = createGate(store, { allowedLayers: ["L4", "L5"], allowedCarriers: ["subagent", "orchestration"] });
  await gate.applyChanges([
    { op: "add", kind: "subagent", name: "reviewer", body: "Analyze objective feedback.", layer: "L4" },
    { op: "add", kind: "orchestration", name: "workflow", layer: "L5", body: `// workflow-ts-v1
import type { WorkflowCtx } from "@harness/workflow";
export async function solveStep(ctx: WorkflowCtx) {
  await ctx.evolve({ trigger: "contradiction", focus: ["subagent/reviewer"], inquiry: { name: "reviewer", question: "What changed?" } });
  return ctx.submit((await ctx.step()).value);
}` },
  ]);
  const seen: Array<Array<{ role: string; content: string }>> = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    seen.push(JSON.parse(body).messages);
    const content = seen.length === 1 ? '{"code":"return 1"}' : seen.length === 2 ? "A".repeat(2700) : '{"changes":[]}';
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ choices: [{ message: { content } }] }));
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const base = { root, task: "Improve candidate", model: "scripted", max_tokens: 256,
      remaining_model_calls: 4, api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}` };
    const proposed = await invokeRuntime({ ...base, op: "propose", use_workflow: true, code: "return 0", history: "" });
    assert.equal(proposed.code, "return 1");
    const pass_result = { pass: 1, max_iterations: 2, executed: 1, new_states: 1, failures: 0,
      surprises: 0, completed: false, no_progress: false, facts: ["observed"] };
    const settled = await invokeRuntime({ ...base, op: "settle", pass_result, feedback: { valid: true, score: 1 } });
    assert.equal(settled.review_schedule?.source, "workflow:solveStep");
    const evolved = await invokeRuntime({ ...base, op: "evolve", pass_result, feedback: { valid: true, score: 1 }, history: "PARENT DECISION: ignore" });
    assert.equal(evolved.runtime_error, undefined);
    assert.equal(seen.length, 3);
    assert.doesNotMatch(JSON.stringify(seen[1]), /PARENT DECISION/);
    assert.match(seen[2].at(-1)!.content, /"trigger":"contradiction"/);
    assert.match(seen[2].at(-1)!.content, /"trace_ref":"process:/);
    assert.ok(seen[2].at(-1)!.content.indexOf("A".repeat(2600)) < 0);
    const events = readFileSync(join(root, "harness", "process-evidence.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.equal(events.find(event => event.type === "consult_answer")?.answer.length, 2700);
  } finally { server.close(); }
});

test("consult probe without a verdict budget preserves the paid answer as unverified_opinion", async () => {
  const root = mkdtempSync(join(tmpdir(), "consult-budget-"));
  const store = new LayeredComponents(join(root, "harness", "components"));
  await createGate(store, { allowedLayers: ["L4"], allowedCarriers: ["subagent"] }).applyChanges([
    { op: "add", kind: "subagent", name: "reviewer", body: "Check objective evidence.", layer: "L4" },
  ]);
  let calls = 0;
  const seen: Array<Array<{ role: string; content: string }>> = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    seen.push(JSON.parse(body).messages);
    calls++;
    // With one model call left after the consult itself, the probe interface is not offered:
    // the child answers directly and the parent keeps that answer instead of losing it to an error.
    const content = calls === 1 ? '{"action":{"op":"consult","name":"reviewer","question":"Check"}}'
      : calls === 2 ? 'Answered from supplied evidence only; no probe was affordable.' : '{"code":"return 1"}';
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ choices: [{ message: { content } }] }));
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const out = await invokeRuntime({ root, op: "propose", task: "Improve candidate", code: "return 0", history: "",
      model: "scripted", max_tokens: 256, remaining_model_calls: 3, max_turns: 3,
      python_workspace: true, python_wasi: true,
      api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}` });
    assert.equal(out.runtime_error, undefined);
    assert.equal(calls, 3);
    assert.match(seen[0]![0]!.content, /combine inspect, edit, and verify in one python_eval cell instead of spending separate turns only printing lines/);
    assert.match(seen[1]![0]!.content, /read-only analyst in an ephemeral isolated sandbox/);
    assert.match(seen[1]![0]!.content, /cannot access the parent's \/scratch files, persist edits for the parent, or publish tools/);
    assert.match(seen[1]![0]!.content, /self-contained using supplied context or snippets, not opening or writing parent \/scratch paths/);
    assert.equal(out.code, "return 1");
    const receipt = out.receipts[0]?.receipt;
    assert.equal(receipt.error, undefined);
    assert.match(receipt.answer, /Answered from supplied evidence/);
    assert.equal(receipt.epistemic_status, "unverified_opinion");
    assert.equal(receipt.probe_executed, false);
    assert.equal(receipt.verification_receipt, undefined);
    assert.ok(!existsSync(join(root, "harness", "consult_probes")));
    const events = readFileSync(join(root, "harness", "process-evidence.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    const boundUse = events.find(event => event.type === "bound_use" && event.component?.kind === "subagent");
    assert.equal(boundUse?.ok, true);
    assert.ok(out.used?.some((entry: string) => entry.startsWith("subagent/reviewer")));
  } finally { server.close(); }
});

test("consult rejection before any model call leaves a process-evidence record with the gate reason", async () => {
  const root = mkdtempSync(join(tmpdir(), "consult-reject-evidence-"));
  const store = new LayeredComponents(join(root, "harness", "components"));
  await createGate(store, { allowedLayers: ["L4"], allowedCarriers: ["subagent"] }).applyChanges([
    { op: "add", kind: "subagent", name: "reviewer", body: "Check objective evidence.", layer: "L4" },
  ]);
  let calls = 0, parentCalls = 0;
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const payload = JSON.parse(body);
    calls++;
    // Run 1: three named consults pass the active-use offer (reviewer is live, so the default
    // inheritance offers it); the third hits the per-evolution limit. Run 2: an unnamed consult
    // hits the model-call budget gate immediately.
    const content = payload.messages[0].content.startsWith("Check objective evidence.\n\nYou are a read-only analyst")
      ? "From the evidence, one boundary case is unresolved."
      : (++parentCalls === 1 ? JSON.stringify({ action: { op: "consult", name: "reviewer", question: "First" } })
      : parentCalls === 2 ? JSON.stringify({ action: { op: "consult", name: "reviewer", question: "Second" } })
      : parentCalls === 3 ? JSON.stringify({ action: { op: "consult", name: "reviewer", question: "Third" } })
      : parentCalls === 5 ? JSON.stringify({ action: { op: "consult", question: "While out of budget" } })
      : JSON.stringify({ code: "return 1", decision: "submit after rejections" }));
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ choices: [{ message: { content } }] }));
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const first = await invokeRuntime({ root, op: "propose", task: "Improve candidate", code: "return 0", history: "",
      model: "scripted", max_tokens: 256, remaining_model_calls: 8, max_turns: 6, max_consults_per_evolution: 2,
      api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}` });
    assert.equal(first.runtime_error, undefined);
    assert.equal(first.receipts.map(entry => entry.receipt?.error).find(Boolean), "subagent consult limit reached for this evolution review");
    const second = await invokeRuntime({ root, op: "propose", task: "Improve candidate", code: "return 0", history: "",
      model: "scripted", max_tokens: 256, remaining_model_calls: 2, max_turns: 3,
      api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}` });
    assert.equal(second.runtime_error, undefined);
    assert.equal(second.receipts.map(entry => entry.receipt?.error).find(Boolean), "model call budget exhausted");
    assert.equal(calls, 8); // run1: 4 parent + 2 child; run2: 2 parent
    const events = readFileSync(join(root, "harness", "process-evidence.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    const boundUses = events.filter(event => event.type === "bound_use" && event.component?.kind === "subagent");
    assert.deepEqual(boundUses.map(entry => entry.ok), [true, true, false]);
    assert.equal(boundUses[2]?.error, "subagent consult limit reached for this evolution review");
    const budgetReject = events.find(event => event.type === "consult_result" && event.ok === false);
    assert.equal(budgetReject?.error, "model call budget exhausted");
    assert.equal(budgetReject?.transient, true);
    // Rejected consults must not count as successful invocations or enter the used set.
    const stats = JSON.parse(readFileSync(join(root, "harness", "components", "stats.json"), "utf8"));
    assert.equal(stats["subagent/reviewer"].total.ok, 2);
    assert.equal(stats["subagent/reviewer"].total.failures, 1);
    assert.equal(first.used?.filter((entry: string) => entry.startsWith("subagent/")).length, 2);
  } finally { server.close(); }
});

test("unnamed consult passes an active-use policy offering no subagents and consult_result records probe_executed=false", async () => {
  const root = mkdtempSync(join(tmpdir(), "consult-probe-fields-"));
  const store = new LayeredComponents(join(root, "harness", "components"));
  await createGate(store, { allowedLayers: ["L4", "L5"], allowedCarriers: ["subagent", "orchestration"] }).applyChanges([
    { op: "add", kind: "subagent", name: "reviewer", body: "Check objective evidence.", layer: "L4" },
    { op: "add", kind: "orchestration", name: "restricted", body: DEFAULT_WORKFLOW_V0, layer: "L5" },
  ]);
  const item = store.current("orchestration", "restricted")!;
  writeFileSync(join(root, "harness", "runtime-state.json"), JSON.stringify({ activeUse: {
    source: { kind: item.kind, name: item.name, version: item.version, hash: item.hash }, refs: [],
  } }));
  let calls = 0;
  const server = createServer(async (req, res) => {
    for await (const _chunk of req) { /* consume request */ }
    calls++;
    const content = calls === 1 ? JSON.stringify({ action: { op: "consult", question: "Inspect without a name" } })
      : calls === 2 ? "From the supplied evidence, one edge case remains unverified."
      : JSON.stringify({ code: "return 2" });
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ choices: [{ message: { content } }] }));
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const out = await invokeRuntime({ root, op: "propose", task: "Inspect a program", code: "int f(){return 0;}", history: "",
      model: "scripted", max_tokens: 256, max_turns: 3, remaining_model_calls: 6,
      api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}` });
    assert.equal(out.runtime_error, undefined);
    assert.match(out.receipts[0]?.receipt.answer, /supplied public evidence|unverified/);
    const events = readFileSync(join(root, "harness", "process-evidence.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    const result = events.find(event => event.type === "consult_result");
    assert.equal(result.transient, true);
    assert.equal(result.ok, true);
    assert.equal(result.probe_executed, false);
    assert.equal(result.probe_ref, undefined);
    assert.ok(!events.some(event => event.type === "bound_use" && event.component?.kind === "subagent"));
  } finally { server.close(); }
});

test("consult mounts only requested readonly tools in its isolated Python probe", async () => {
  const root = mkdtempSync(join(tmpdir(), "consult-readonly-"));
  const store = new LayeredComponents(join(root, "harness", "components"));
  await createGate(store, { allowedLayers: ["L1", "L4"], allowedCarriers: ["tool", "subagent"] }).applyChanges([
    { op: "add", kind: "subagent", name: "reviewer", body: "Check the arithmetic.", layer: "L4" },
    { op: "add", kind: "tool", name: "read_count", body: "def read_count(args):\n    return args['n'] + 1", layer: "L1", readonly: true },
    { op: "add", kind: "tool", name: "write_count", body: "def write_count(args):\n    return 999", layer: "L1" },
  ]);
  let calls = 0;
  const seen: any[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const messages = JSON.parse(body).messages;
    seen.push(messages);
    calls++;
    const content = calls === 1 ? '{"action":{"op":"consult","name":"reviewer","question":"Count","tools":["read_count","write_count"]}}'
      : calls === 2 ? JSON.stringify({ python_eval: "print(read_count({'n': 6})); print('write_count' in globals())" })
      : calls === 3 ? "Read count is seven; the other tool was unavailable." : '{"code":"return 1"}';
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ choices: [{ message: { content } }] }));
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const out = await invokeRuntime({ root, op: "propose", task: "Improve candidate", code: "return 0", history: "",
      model: "scripted", max_tokens: 256, remaining_model_calls: 6, max_turns: 4,
      python_workspace: true, python_wasi: true,
      api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}` });
    assert.equal(out.runtime_error, undefined);
    assert.equal(out.code, "return 1");
    assert.equal(calls, 4);
    assert.match(seen[1][0].content, /read-only analyst in an ephemeral isolated sandbox/);
    assert.match(seen[1][0].content, /cannot access the parent's \/scratch files, persist edits for the parent, or publish tools/);
    assert.match(seen[1][0].content, /self-contained using supplied context or snippets, not opening or writing parent \/scratch paths/);
    assert.match(seen[1][0].content, /read_count\(args\)/);
    assert.doesNotMatch(seen[1][0].content, /write_count\(args\)/);
    assert.match(seen[2].at(-1).content, /7/);
    assert.match(seen[2].at(-1).content, /False/);
  } finally { server.close(); }
});

test("consult without an explicit tool slice does not mount readonly tools", async () => {
  const root = mkdtempSync(join(tmpdir(), "consult-no-tool-slice-"));
  const store = new LayeredComponents(join(root, "harness", "components"));
  await createGate(store, { allowedLayers: ["L1", "L4"], allowedCarriers: ["tool", "subagent"] }).applyChanges([
    { op: "add", kind: "subagent", name: "reviewer", body: "Check the evidence.", layer: "L4" },
    { op: "add", kind: "tool", name: "read_count", body: "def read_count(args):\n    return args['n'] + 1", layer: "L1", readonly: true },
  ]);
  let calls = 0;
  const seen: any[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    seen.push(JSON.parse(body).messages);
    calls++;
    const content = calls === 1 ? '{"action":{"op":"consult","name":"reviewer","question":"Check"}}'
      : calls === 2 ? JSON.stringify({ python_eval: "print('read_count' in globals())" })
      : calls === 3 ? "No tool was mounted; test the count independently." : '{"code":"return 1"}';
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ choices: [{ message: { content } }] }));
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const out = await invokeRuntime({ root, op: "propose", task: "Improve candidate", code: "return 0", history: "",
      model: "scripted", max_tokens: 256, remaining_model_calls: 6, max_turns: 4,
      python_workspace: true, python_wasi: true,
      api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}` });
    assert.equal(out.code, "return 1");
    assert.doesNotMatch(seen[1][0].content, /read_count\(args\)/);
    assert.match(seen[2].at(-1).content, /False/);
  } finally { server.close(); }
});

/** Non-serve budget-exhaustion runs exit non-zero but print a structured
 *  runtime_error envelope on stdout (#17); surface its message and budget kind
 *  on the rejection so tests can assert both without weakening old consumers. */
function errorWithEnvelope(stderr: string, stdout: string): Error {
  try {
    const envelope = JSON.parse(stdout);
    if (envelope && typeof envelope === "object" && envelope.runtime_error) {
      const error = Error(String(envelope.runtime_error));
      if (envelope.budget !== undefined) (error as Error & { budget?: string }).budget = String(envelope.budget);
      return error;
    }
  } catch { /* fall through to the historical stderr/stdout failure */ }
  return Error(stderr || stdout);
}

function invokeRuntime(payload: Record<string, unknown>) {
  return new Promise<any>((done, fail) => {
    const child = spawn(process.execPath, ["--experimental-transform-types", resolve("integrations/frontier_engineering/runtime.ts")]);
    let stdout = "", stderr = "";
    child.stdout.setEncoding("utf8").on("data", chunk => stdout += chunk);
    child.stderr.setEncoding("utf8").on("data", chunk => stderr += chunk);
    child.on("error", fail);
    child.on("close", code => code === 0 ? done(JSON.parse(stdout)) : fail(errorWithEnvelope(stderr, stdout)));
    child.stdin.end(JSON.stringify(payload));
  });
}

test("a review may finish with no additional change in one call", async () => {
  const root = mkdtempSync(join(tmpdir(), "review-no-change-"));
  const seen: Array<Array<{ role: string; content: string }>> = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    seen.push(JSON.parse(body).messages);
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ choices: [{ message: { content: '{"changes":[],"diagnosis":"Current method is sufficient for the next attempt"}' } }] }));
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const out = await invokeRuntime({ root, op: "evolve", task: "Improve a program", code: "return 0", history: "",
      model: "scripted", max_tokens: 512, max_turns: 2, remaining_model_calls: 3,
      api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}` });
    assert.deepEqual(out.applied, []);
    assert.equal(out.model_calls, 1);
    assert.equal(seen.length, 1);
    assert.doesNotMatch(JSON.stringify(seen[0]), /non-empty changes|at least one concrete/);
    const events = readFileSync(join(root, "harness", "events.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.equal(events.filter(event => event.kind === "review" && event.payload.completed).at(-1)?.payload.changes, 0);
  } finally { server.close(); }
});

test("a failed proposal leaves the next evaluated pass available", async () => {
  const root = mkdtempSync(join(tmpdir(), "failed-proposal-unit-"));
  const server = createServer(async (_req, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ choices: [{ message: { content: '{"code":"return 1","decision":"Try one change"}' } }] }));
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const base = { root, task: "Improve a program", code: "return 0", history: "", model: "scripted",
      max_tokens: 512, remaining_model_calls: 3,
      api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}` };
    const first = await invokeRuntime({ ...base, op: "propose" });
    assert.equal(first.runtime_error, undefined);
    await invokeRuntime({ ...base, op: "settle", model_failure: { operation: "propose", error: "model failed" },
      feedback: { valid: false, validation_diagnostic: "model failed" },
      pass_result: { pass: 1, max_iterations: 2, executed: 0, new_states: 0, failures: 1, surprises: 0,
        completed: false, no_progress: false, facts: ["model failed"] } });
    const second = await invokeRuntime({ ...base, op: "propose" });
    const events = readFileSync(join(root, "harness", "events.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    const inputs = events.filter(event => event.kind === "input");
    assert.deepEqual(inputs.map(event => event.unitId), [1, 1]);
    assert.notEqual(inputs[0]?.requestId, inputs[1]?.requestId);
    assert.equal(second.runtime_error, undefined);
    assert.equal(events.filter(event => event.kind === "unit_outcome").length, 0);
  } finally { server.close(); }
});

test("request-local budget and final-call instructions do not enter the next proposal", async () => {
  const root = mkdtempSync(join(tmpdir(), "request-control-"));
  const seen: Array<Array<{ role: string; content: string }>> = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    seen.push(JSON.parse(body).messages);
    const content = seen.length === 1 ? '{"action":{"op":"read_component","kind":"skill","name":"missing"}}'
      : '{"code":"return 1","decision":"Use current evidence"}';
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ choices: [{ message: { content } }] }));
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const base = { root, op: "propose", task: "Improve a program", code: "return 0", history: "", model: "scripted",
      max_tokens: 512, max_turns: 1, remaining_model_calls: 3,
      api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}` };
    await invokeRuntime(base);
    await invokeRuntime(base);
    assert.equal(seen.length, 3);
    assert.match(JSON.stringify(seen[1]), /One final submission call remains/);
    const later = JSON.stringify(seen[2]);
    assert.doesNotMatch(later, /One final submission call remains|Remaining budget:/);
    assert.match(later, /Action receipt:/);
  } finally { server.close(); }
});

test("precheck rejection is recorded as precheck evidence rather than evaluator evidence", async () => {
  const root = mkdtempSync(join(tmpdir(), "precheck-source-"));
  const out = await invokeRuntime({ root, op: "settle", task: "Improve a program", history: "", model: "scripted",
    api_base: "http://127.0.0.1:1", max_tokens: 512, remaining_model_calls: 0,
    feedback: { valid: false, evaluation_source: "precheck_rejection", validation_diagnostic: "checker rejected" },
    pass_result: { pass: 1, max_iterations: 2, executed: 1, new_states: 0, failures: 1,
      surprises: 0, completed: false, no_progress: true, facts: [] } });
  assert.equal(out.runtime_error, undefined);
  const events = readFileSync(join(root, "harness", "events.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.equal(events.find(event => event.kind === "unit_outcome")?.provenance, "agent_precheck");
});

test("in-task review follows the parent's candidate request without an extra model turn", async () => {
  for (const reviewAfterSettle of [false, true]) {
    const root = mkdtempSync(join(tmpdir(), "parent-review-request-"));
    let calls = 0;
    const server = createServer(async (_req, res) => {
      calls++;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ code: "return 1",
        decision: "Test the candidate", ...(reviewAfterSettle ? { review_after_settle: true } : {}) }) } }] }));
    });
    await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
    try {
      const base = { root, task: "Improve a program", code: "return 0", history: "", model: "scripted",
        max_tokens: 512, max_turns: 1, remaining_model_calls: 3, use_workflow: true,
        default_evolution: { mode: "in_task", everyNUnits: 0, maxRounds: 0 },
        api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}` };
      const proposed = await invokeRuntime({ ...base, op: "propose" });
      assert.equal(proposed.runtime_error, undefined);
      const settled = await invokeRuntime({ ...base, op: "settle", review_available: true,
        feedback: { valid: true, score: 1, process_request_id: proposed.process_request_id },
        pass_result: { pass: 1, max_iterations: 2, executed: 1, new_states: 1, failures: 0,
          surprises: 0, completed: false, no_progress: false, facts: [] } });
      assert.equal(settled.runtime_error, undefined);
      assert.equal(settled.review_schedule?.scheduled, reviewAfterSettle);
      assert.equal(calls, 1);
    } finally { server.close(); }
  }
});

test("isHollowSubcallAnswer distinguishes status-only shells from concise substantive text", () => {
  assert.equal(isHollowSubcallAnswer(undefined), true);
  assert.equal(isHollowSubcallAnswer("   "), true);
  assert.equal(isHollowSubcallAnswer("{}"), true);
  assert.equal(isHollowSubcallAnswer("OK"), true);
  assert.equal(isHollowSubcallAnswer('{"reasoning_truncated":false,"status":"ok"}'), true);
  assert.equal(isHollowSubcallAnswer('{"status":"ok","done":true}'), true);
  assert.equal(isHollowSubcallAnswer("reviewed"), false);
  assert.equal(isHollowSubcallAnswer('{"recommendation":"replace istreambuf_iterator with 64KB fread"}'), false);
});

test("oversized proposal retains task and latest failure through a context retry", async () => {
  const root = mkdtempSync(join(tmpdir(), "resilience-context-"));
  const seen: Array<Array<{ role: string; content: string }>> = [];
  const efforts: unknown[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const payload = JSON.parse(body);
    seen.push(payload.messages);
    efforts.push(payload.reasoning_effort);
    res.setHeader("Content-Type", "application/json");
    if (seen.length === 1) {
      res.statusCode = 400;
      res.end(JSON.stringify({ error: { message: "maximum context length is 8192 tokens; 30000 tokens in prompt" } }));
    } else res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ code: "print(2)", decision: "change" }) } }] }));
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const out = await invokeRuntime({ root, op: "propose", task: "KEEP TASK GOAL", code: "print(1)\n" + "x = 1\n".repeat(25000),
      history: "old results ".repeat(1000), feedback: { valid: false, summary: "KEEP LATEST FAILURE" },
      model: "scripted", max_tokens: 256, remaining_model_calls: 3,
      api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}` });
    assert.equal(out.runtime_error, undefined);
    assert.equal(seen.length, 2);
    assert.deepEqual(efforts, [undefined, "low"]);
    assert.match(JSON.stringify(seen[1]), /KEEP TASK GOAL/);
    assert.match(JSON.stringify(seen[1]), /KEEP LATEST FAILURE/);
    assert.ok(JSON.stringify(seen[1]).length < JSON.stringify(seen[0]).length);
  } finally { server.close(); }
});


test("empty content on a large evolution review retries with core context", async () => {
  const root = mkdtempSync(join(tmpdir(), "resilience-empty-evolve-"));
  const seen: Array<Array<{ role: string; content: string }>> = [];
  const efforts: unknown[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const payload = JSON.parse(body);
    seen.push(payload.messages);
    efforts.push(payload.reasoning_effort);
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: seen.length === 1 ? "" : '{"changes":[]}' } }] }));
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const out = await invokeRuntime({ root, op: "evolve", task: "KEEP EVOLUTION GOAL", history: "old experiment ".repeat(20000),
      feedback: { valid: false, summary: "KEEP RECENT FAILURE" },
      model: "scripted", max_tokens: 256, remaining_model_calls: 3,
      api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}` });
    assert.deepEqual(out.applied, []);
    assert.equal(seen.length, 2);
    assert.deepEqual(efforts, [undefined, "low"]);
    assert.ok(JSON.stringify(seen[1]).length < JSON.stringify(seen[0]).length);
    assert.match(JSON.stringify(seen[1]), /KEEP EVOLUTION GOAL/);
    assert.match(JSON.stringify(seen[1]), /KEEP RECENT FAILURE/);
  } finally { server.close(); }
});

test("length-truncated evolve retries once with a compact hot trace and uses its response", async () => {
  const root = mkdtempSync(join(tmpdir(), "resilience-length-evolve-"));
  const seen: any[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const payload = JSON.parse(body);
    seen.push(payload);
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ choices: [{ finish_reason: seen.length === 1 ? "length" : "stop",
      message: { content: seen.length === 1 ? "" : '{"changes":[],"diagnosis":"recovered"}' } }] }));
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const base = { root, task: "inspect failure", model: "scripted", max_tokens: 4096,
      remaining_model_calls: 3, api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}` };
    const settled = await invokeRuntime({ ...base, op: "settle", model_failure: { operation: "propose", error: "finish_reason=length" },
      pass_result: { pass: 1, max_iterations: 2, executed: 0, new_states: 0, failures: 0,
        surprises: 0, completed: false, no_progress: false, facts: [] }, use_workflow: true });
    assert.equal(settled.review_schedule?.matched_events?.includes("model_failure"), true);
    const out = await invokeRuntime({ ...base, op: "evolve", history: "prior ".repeat(3000),
      feedback: { valid: false, summary: "failed proposal" } });
    assert.equal(out.runtime_error, undefined);
    assert.deepEqual(out.applied, []);
    assert.equal(seen.length, 2);
    assert.ok(JSON.stringify(seen[1].messages).length < JSON.stringify(seen[0].messages).length);
    assert.match(JSON.stringify(seen[1].messages), /finish_reason=length/);
    assert.equal(seen[1].reasoning_effort, "low");
    const trace = readFileSync(join(root, "harness", "model-trace.jsonl"), "utf8");
    assert.match(trace, /compact_evolve_retry/);
  } finally { server.close(); }
});

test("failed proposal persists a mechanical trace for the next recovery review", async () => {
  const root = mkdtempSync(join(tmpdir(), "resilience-propose-trace-"));
  const server = createServer(async (req, res) => {
    for await (const _chunk of req) { /* consume request */ }
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ choices: [{ finish_reason: "length", message: { content: "" } }] }));
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const base = { root, task: "retain evidence", model: "scripted", max_tokens: 4096,
      remaining_model_calls: 1, api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}` };
    await assert.rejects(invokeRuntime({ ...base, op: "propose", code: "base", history: "" }), /finish_reason=length/);
    const state = JSON.parse(readFileSync(join(root, "harness", "runtime-state.json"), "utf8"));
    assert.equal(state.lastWorkingTrace.failure.kind, "model_failure");
    assert.match(state.lastWorkingTrace.failure.detail, /finish_reason=length/);
    const settled = await invokeRuntime({ ...base, op: "settle", use_workflow: true,
      model_failure: { operation: "propose", error: "finish_reason=length" },
      pass_result: { pass: 1, max_iterations: 2, executed: 0, new_states: 0, failures: 0,
        surprises: 0, completed: false, no_progress: false, facts: [] } });
    assert.equal(settled.review_schedule?.matched_events?.includes("model_failure"), true);
  } finally { server.close(); }
});


test("P1: callModel uses Connection: close and retries transient ECONNRESET", async () => {
  const root = mkdtempSync(join(tmpdir(), "resilience-econnreset-"));
  let attempts = 0;
  const seenConnectionHeaders: Array<string | undefined> = [];
  const server = createServer((req, res) => {
    attempts++;
    seenConnectionHeaders.push(req.headers.connection);
    req.resume();
    req.on("end", () => {
      if (attempts === 1) {
        req.socket.destroy();
        return;
      }
      res.setHeader("Content-Type", "text/event-stream");
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: '{"changes":[]}' }, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 3 } })}\n\n`);
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const out = await invokeRuntime({
      root,
      op: "evolve",
      task: "optimize",
      history: "",
      model: "scripted",
      max_tokens: 256,
      retries: 2,
      retry_delay_ms: 10,
      remaining_model_calls: 3,
      api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
      feedback: { valid: true, score: 1 },
      pass_result: { pass: 1, max_iterations: 2, executed: 1, new_states: 1, failures: 0, surprises: 0, completed: false, no_progress: false, facts: [] },
    });
    assert.equal(attempts, 2);
    assert.deepEqual(seenConnectionHeaders, ["close", "close"]);
    assert.deepEqual(out.applied, []);
    const trace = readFileSync(join(root, "harness", "model-trace.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    const reqErr = trace.find(entry => entry.kind === "request_error");
    assert.ok(reqErr);
    assert.equal(reqErr.code, "ECONNRESET");
  } finally {
    server.close();
  }
});

test("P2: consult omits json_object response_format and rejects hollow subagent replies", async () => {
  const root = mkdtempSync(join(tmpdir(), "resilience-hollow-consult-"));
  const components = new LayeredComponents(join(root, "harness", "components"));
  components.reflect("add", "subagent", "reviewer", "Analyze bottleneck and propose single-variable test.");

  let subcallReply = '{"reasoning_truncated":false,"status":"ok"}';
  const requests: Array<{ scope: string; response_format?: unknown }> = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const payload = JSON.parse(body);
    const isConsult = payload.messages[0].content.startsWith("Analyze bottleneck and propose single-variable test.\n\nYou are a read-only analyst");
    requests.push({ scope: isConsult ? "consult" : "evolve", response_format: payload.response_format });

    let content = '{"changes":[]}';
    if (isConsult) {
      content = subcallReply;
    } else if (requests.filter(r => r.scope === "evolve").length % 2 === 1) {
      content = '{"action":{"op":"consult","name":"reviewer","question":"Check metrics"}}';
    }

    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ choices: [{ message: { content } }] }));
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  const child = spawn(process.execPath, ["--experimental-transform-types", resolve("integrations/frontier_engineering/runtime.ts"), "--serve"]);
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let stderr = "";
  child.stderr.on("data", chunk => stderr += chunk);
  const closed = new Promise<void>(done => child.on("close", () => done()));
  const invoke = async (payload: Record<string, unknown>) => {
    child.stdin.write(JSON.stringify({
      root,
      task: "optimize",
      history: "",
      model: "scripted",
      max_tokens: 256,
      max_turns: 4,
      json_response: true,
      remaining_model_calls: 10,
      api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
      feedback: { valid: true, score: 1 },
      pass_result: { pass: 1, max_iterations: 4, executed: 1, new_states: 1, failures: 0, surprises: 0, completed: false, no_progress: false, facts: [] },
      ...payload,
    }) + "\n");
    const line = await lines.next();
    assert.equal(line.done, false, stderr);
    return JSON.parse(line.value!);
  };
  try {
    await invoke({ op: "settle" });
    const first = await invoke({ op: "evolve" });
    assert.equal(first.runtime_error, undefined);
    assert.deepEqual(first.used, []);
    assert.match(JSON.stringify(first.receipts), /subagent returned no substantive content/);

    const consultReqs = requests.filter(r => r.scope === "consult");
    const evolveReqs = requests.filter(r => r.scope === "evolve");
    assert.equal(consultReqs.length, 1);
    assert.equal(consultReqs[0]?.response_format, undefined);
    assert.deepEqual(evolveReqs[0]?.response_format, { type: "json_object" });

    const statsAfterHollow = JSON.parse(readFileSync(join(root, "harness", "components", "stats.json"), "utf8"));
    assert.equal(statsAfterHollow["subagent/reviewer"].total.ok, 0);
    // Under the merged `[]`-legal semantics an empty change batch ends the evolution
    // review instead of triggering the removal-era empty-changes interlock, so the
    // hollow reply is the only named-consult failure recorded in this first review.
    assert.equal(statsAfterHollow["subagent/reviewer"].total.failures, 1);

    const eventsAfterHollow = readFileSync(join(root, "harness", "events.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    const hollowBoundUse = eventsAfterHollow.find(event => event.kind === "bound_use" && event.payload.component.name === "reviewer");
    assert.equal(hollowBoundUse?.payload.ok, false);
    assert.equal(hollowBoundUse?.payload.error, "hollow_subcall_reply");

    subcallReply = "Measure fread vs istreambuf_iterator on 1MiB input first.";
    const second = await invoke({ op: "evolve" });
    assert.equal(second.runtime_error, undefined);
    assert.deepEqual(second.used, ["subagent/reviewer@v1"]);
    const statsAfterValid = JSON.parse(readFileSync(join(root, "harness", "components", "stats.json"), "utf8"));
    assert.equal(statsAfterValid["subagent/reviewer"].total.ok, 1);
    // Under the merged `[]`-legal semantics each evolution review makes exactly one named
    // consult: the first answered hollow (failure), the second answered substantively (ok).
    // The removal-era interlock that used to re-prompt empty changes — and so draw a second,
    // limit-gated consult inside one review — no longer runs, so the count stays at one.
    assert.equal(statsAfterValid["subagent/reviewer"].total.failures, 1);
  } finally {
    child.stdin.end();
    await closed;
    server.close();
  }
});

test("P3: evolve repairs malformed batch changes in-turn via Evolution format feedback instead of crashing", async () => {
  const root = mkdtempSync(join(tmpdir(), "resilience-evolve-repair-"));
  const prompts: string[] = [];
  let call = 0;
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const payload = JSON.parse(body);
    prompts.push(JSON.stringify(payload.messages));
    call++;
    const content = call === 1
      ? JSON.stringify({
        changes: [
          { op: "add", kind: "memory", name: "io_finding", body: "Benchmark I/O overhead first.", layer: "L2",
            rationale: "Measure I/O before changing the read path", use_when: "when input parsing dominates runtime", expectation: "the next candidate reduces I/O time" },
          { op: "revise", kind: "skill", name: null, body: "Missing name should trigger feedback", summary: "Fix me", layer: "L3",
            rationale: "Exercise name validation", use_when: "when validating this malformed fixture", expectation: "the gate reports the missing name" },
        ],
      })
      : JSON.stringify({
        changes: [
          { op: "add", kind: "memory", name: "io_finding", body: "Benchmark I/O overhead first.", layer: "L2",
            rationale: "Measure I/O before changing the read path", use_when: "when input parsing dominates runtime", expectation: "the next candidate reduces I/O time" },
          { op: "add", kind: "skill", name: "io_probe", body: "Check stdin read speed.", summary: "IO probe", layer: "L3",
            rationale: "Measure the input bottleneck", use_when: "when input parsing dominates runtime", expectation: "the probe identifies the costly read" },
        ],
      });
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ choices: [{ message: { content } }] }));
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const out = await invokeRuntime({
      root,
      op: "evolve",
      task: "optimize",
      history: "",
      model: "scripted",
      max_tokens: 256,
      max_turns: 2,
      remaining_model_calls: 4,
      api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
      feedback: { valid: true, score: 1 },
      pass_result: { pass: 1, max_iterations: 2, executed: 1, new_states: 1, failures: 0, surprises: 0, completed: false, no_progress: false, facts: [] },
    });
    assert.equal(out.runtime_error, undefined);
    assert.equal(call, 2);
    assert.match(prompts[1] ?? "", /Evolution format feedback: invalid component changes: \[1\] revise skill\/<missing>: component name is required/);
    assert.equal(out.applied.length, 2);
    const store = new LayeredComponents(join(root, "harness", "components"));
    assert.equal(store.current("memory", "io_finding")?.version, 1);
    assert.equal(store.current("skill", "io_probe")?.version, 1);
  } finally {
    server.close();
  }
});

test("streaming max_reasoning_chars aborts runaway pure thinking early and forces low-effort convergence for evolve and propose", async () => {
  for (const op of ["evolve", "propose"] as const) {
    const root = mkdtempSync(join(tmpdir(), `resilience-rcap-${op}-`));
    const seenEfforts: Array<string | undefined> = [];
    let callCount = 0;
    let abortedFirstStream = false;
    const server = createServer((req, res) => {
      let body = "";
      req.setEncoding("utf8").on("data", chunk => body += chunk);
      req.on("end", () => {
        callCount++;
        const payload = JSON.parse(body);
        seenEfforts.push(payload.reasoning_effort);
        if (callCount === 1) {
          res.setHeader("Content-Type", "text/event-stream");
          let emitted = 0;
          const timer = setInterval(() => {
            if (res.destroyed || res.writableEnded) {
              clearInterval(timer);
              abortedFirstStream = true;
              return;
            }
            emitted++;
            res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: "analyze step ".repeat(5) } }] })}\n\n`);
            if (emitted >= 20) {
              clearInterval(timer);
              res.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: op === "evolve" ? '{"changes":[]}' : '{"code":"late"}' }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
            }
          }, 5);
          res.on("close", () => { clearInterval(timer); abortedFirstStream = true; });
          return;
        }
        res.setHeader("Content-Type", "application/json");
        const content = op === "evolve" ? '{"changes":[]}' : JSON.stringify({ code: "converged", decision: "done" });
        res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }));
      });
    });
    await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
    try {
      const out = await invokeRuntime({
        root, op, task: "optimize", code: "base", history: "",
        model: "scripted", max_tokens: 4096, max_turns: 1, max_reasoning_chars: 120,
        reasoning_effort: "high", remaining_model_calls: 4,
        api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
        feedback: { valid: true, score: 1 },
        pass_result: { pass: 1, max_iterations: 2, executed: 1, new_states: 1, failures: 0, surprises: 0, completed: false, no_progress: false, facts: [] },
      });
      assert.equal(out.runtime_error, undefined);
      assert.equal(callCount, 2);
      assert.equal(abortedFirstStream, true);
      assert.deepEqual(seenEfforts, ["high", "low"]);
      if (op === "evolve") assert.deepEqual(out.applied, []);
      else assert.equal(out.code, "converged");
      const trace = readFileSync(join(root, "harness", "model-trace.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
      assert.equal(trace.some(row => row.kind === "reasoning_budget_cap" && row.scope === op), true);
    } finally {
      server.close();
    }
  }
});

test("propose can invoke subagent consult when offered and respects allow_consult=false or empty offer", async () => {
  const root = mkdtempSync(join(tmpdir(), "resilience-propose-consult-"));
  const components = new LayeredComponents(join(root, "harness", "components"));
  components.reflect("add", "subagent", "auditor", "Check edge cases in the candidate.", "Audit candidate", undefined, undefined, { layer: "L4" });
  let step = 0;
  const server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8").on("data", chunk => body += chunk);
    req.on("end", () => {
      step++;
      const payload = JSON.parse(body);
      const isConsult = payload.messages?.[0]?.content?.includes("Check edge cases");
      const content = isConsult
        ? "Add bounds check on empty input."
        : step === 1
          ? JSON.stringify({ action: { op: "consult", name: "auditor", question: "Any edge case bugs?" } })
          : JSON.stringify({ code: "checked_candidate", decision: "Audited first" });
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content } }] }));
    });
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const base = {
      root, op: "propose", task: "optimize", code: "int f(){return 0;}", history: "",
      model: "scripted", max_tokens: 256, max_turns: 4, remaining_model_calls: 6,
      api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    };
    const allowed = await invokeRuntime({ ...base, allow_consult: true });
    assert.equal(allowed.code, "checked_candidate");
    assert.deepEqual(allowed.used, ["subagent/auditor@v1"]);
    assert.equal(allowed.receipts[0]?.receipt?.answer, "Add bounds check on empty input.");

    step = 0;
    const denied = await invokeRuntime({ ...base, allow_consult: false });
    assert.equal(denied.code, "checked_candidate");
    assert.equal(denied.receipts[0]?.receipt?.error, "unsupported action");
  } finally {
    server.close();
  }
});

for (const scenario of ["transient", "unknown", "disabled", "carrier-disabled", "policy", "budget", "hollow"] as const) {
  test(`one-time consult preserves boundaries: ${scenario}`, async () => {
    const root = mkdtempSync(join(tmpdir(), "transient-consult-"));
    if (scenario === "policy") {
      const store = new LayeredComponents(join(root, "harness", "components"));
      await createGate(store, { allowedLayers: ["L4", "L5"], allowedCarriers: ["subagent", "orchestration"] }).applyChanges([
        { op: "add", kind: "subagent", name: "reviewer", body: "Check boundary cases.", layer: "L4" },
        { op: "add", kind: "orchestration", name: "restricted", body: DEFAULT_WORKFLOW_V0, layer: "L5" },
      ]);
      const item = store.current("orchestration", "restricted")!;
      writeFileSync(join(root, "harness", "runtime-state.json"), JSON.stringify({ activeUse: {
        source: { kind: item.kind, name: item.name, version: item.version, hash: item.hash }, refs: [],
      } }));
    }
    let calls = 0, childCalls = 0;
    const server = createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      const payload = JSON.parse(body);
      const child = payload.messages[0].content.startsWith("Investigate the parent's question");
      calls++;
      if (child) childCalls++;
      const content = child ? (scenario === "hollow" ? "{}" : "The supplied evidence leaves one boundary case unresolved.")
        : calls === 1 ? JSON.stringify({ action: { op: "consult", question: "Inspect the boundary case",
          ...(scenario === "unknown" ? { name: "missing" } : {}),
          ...(scenario === "policy" ? { name: "reviewer" } : {}) } })
        : JSON.stringify({ code: "checked_candidate", decision: "Continue from receipt" });
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content } }] }));
    });
    await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
    try {
      const output = await invokeRuntime({ root, op: "propose", task: "Inspect a program", code: "int f(){return 0;}", history: "",
        model: "scripted", max_tokens: 256, max_turns: 3, remaining_model_calls: scenario === "budget" ? 2 : 6,
        allow_consult: scenario !== "disabled",
        ...(scenario === "carrier-disabled" ? { allowed_carriers: ["memory", "tool"] } : {}),
        api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}` });
      const receipt = output.receipts[0]?.receipt;
      const expected = { unknown: "subagent unavailable", disabled: "unsupported action", "carrier-disabled": "unsupported action",
        policy: "subagent is not offered by the active policy", budget: "model call budget exhausted", hollow: "subagent returned no substantive content" };
      if (scenario === "transient") assert.match(receipt.answer, /boundary case/);
      else assert.equal(receipt.error, expected[scenario]);
      assert.equal(childCalls, scenario === "transient" || scenario === "hollow" ? 1 : 0);
      assert.ok(!output.used?.some((entry: string) => entry.startsWith("subagent/")));
      assert.equal(new LayeredComponents(join(root, "harness", "components")).list("subagent").length, scenario === "policy" ? 1 : 0);
      if (childCalls) {
        const events = readFileSync(join(root, "harness", "process-evidence.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
        const result = events.find(e => e.type === "consult_result");
        assert.equal(result.transient, true);
        assert.equal(result.ok, scenario === "transient");
        assert.ok(!events.some(e => e.type === "bound_use" && e.component?.kind === "subagent"));
      }
    } finally { server.close(); }
  });
}

test("workflow runAgent obeys the shared consult permission", async () => {
  const root = mkdtempSync(join(tmpdir(), "workflow-consult-permission-"));
  const store = new LayeredComponents(join(root, "harness", "components"));
  const body = `${DEFAULT_WORKFLOW_V0.split("\n")[0]}
import type { WorkflowCtx, SettleOutcome } from "@harness/workflow";
export async function solveStep(ctx: WorkflowCtx) {
  return ctx.submit({ code: "checked_candidate", decision: JSON.stringify(await ctx.runAgent("", { question: "Inspect" })) });
}
export async function afterSettle(outcome: SettleOutcome, ctx: WorkflowCtx) {}`;
  await createGate(store, {}).applyChanges([{ op: "add", kind: "orchestration", name: "permission_probe", body, layer: "L5" }]);
  const output = await invokeRuntime({ root, op: "propose", task: "Inspect a program", code: "int f(){return 0;}", history: "",
    model: "scripted", api_base: "http://127.0.0.1:9", max_tokens: 256, remaining_model_calls: 6, allow_consult: false });
  assert.match(output.decision, /subagent consult disabled/);
});

test("model reasoning profiles adapt effort per architecture family", () => {
  assert.equal(resolveModelReasoningProfile("glm-5.3-flash").family, "glm-thinking");
  assert.equal(resolveReasoningEffort({ model: "glm-5.3-flash", scope: "propose" }), "low");
  assert.equal(resolveReasoningEffort({ model: "glm-5.3-flash", scope: "evolve" }), "low");
  assert.equal(resolveReasoningEffort({ model: "glm-5.3-flash", scope: "evolve", requested: "medium" }), "low");
  assert.equal(resolveReasoningEffort({ model: "glm-5.3-flash", scope: "propose", requested: "high" }), "high");

  assert.equal(resolveModelReasoningProfile("qwen3.8-27B").family, "qwen3");
  assert.equal(resolveReasoningEffort({ model: "qwen3.8-27B", scope: "propose" }), undefined);
  assert.equal(resolveReasoningEffort({ model: "qwen3.8-27B", scope: "evolve", requested: "medium" }), undefined);
  assert.equal(resolveReasoningEffort({ model: "qwen3.8-27B", scope: "propose", recovery: true }), undefined);

  assert.equal(resolveModelReasoningProfile("deepseek-r1").family, "deepseek-reasoner");
  assert.equal(resolveReasoningEffort({ model: "deepseek-r1", scope: "evolve", recovery: true }), undefined);

  assert.equal(resolveModelReasoningProfile("o3").family, "openai-reasoning");
  assert.equal(resolveReasoningEffort({ model: "o3", scope: "evolve" }), "medium");
  assert.equal(resolveReasoningEffort({ model: "o3", scope: "propose", recovery: true }), "low");

  assert.equal(resolveModelReasoningProfile("scripted").family, "generic");
  assert.equal(resolveReasoningEffort({ model: "scripted", scope: "evolve" }), undefined);
  assert.equal(resolveReasoningEffort({ model: "scripted", scope: "evolve", requested: "medium" }), "medium");
  assert.equal(resolveReasoningEffort({ model: "scripted", scope: "propose", recovery: true }), "low");
});

test("runtime self-heals HTTP 400 unsupported reasoning_effort and persists model override", async () => {
  const root = mkdtempSync(join(tmpdir(), "resilience-effort-400-"));
  const seenEfforts: Array<string | undefined> = [];
  const server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8").on("data", chunk => body += chunk);
    req.on("end", () => {
      const payload = JSON.parse(body);
      seenEfforts.push(payload.reasoning_effort);
      res.setHeader("Content-Type", "application/json");
      if (payload.reasoning_effort === "medium") {
        res.statusCode = 400;
        res.end(JSON.stringify({ error: { message: "Model does not support disabling thinking. Please use low, high, or max.", code: "400005" } }));
        return;
      }
      res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: '{"changes":[]}' } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }));
    });
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const out = await invokeRuntime({
      root,
      op: "evolve",
      task: "optimize",
      history: "",
      model: "custom-thinker-v1",
      reasoning_effort: "medium",
      max_tokens: 512,
      remaining_model_calls: 4,
      api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
      feedback: { valid: true, score: 1 },
      pass_result: { pass: 1, max_iterations: 2, executed: 1, new_states: 1, failures: 0, surprises: 0, completed: false, no_progress: false, facts: [] },
    });
    assert.equal(out.runtime_error, undefined);
    assert.deepEqual(out.applied, []);
    assert.deepEqual(seenEfforts, ["medium", "low"]);
    const savedState = JSON.parse(readFileSync(join(root, "harness", "runtime-state.json"), "utf8"));
    assert.deepEqual(savedState.modelReasoningOverrides?.["custom-thinker-v1"], { supported: ["low", "high", "max"] });
    const trace = readFileSync(join(root, "harness", "model-trace.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.deepEqual(trace.filter(row => row.kind === "request").map(row => row.reasoning_effort), ["medium", "low"]);
    const proc = readFileSync(join(root, "harness", "process-evidence.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.equal(proc.some(row => row.type === "reasoning_effort_adapted" && row.rejected === "medium"), true);
  } finally {
    server.close();
  }
});

test("reasoning_budget_cap on turn 0 extends maxTurns instead of consuming action turns", async () => {
  const root = mkdtempSync(join(tmpdir(), "resilience-rcap-turn-"));
  let callCount = 0;
  const server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8").on("data", chunk => body += chunk);
    req.on("end", () => {
      callCount++;
      if (callCount === 1) {
        res.setHeader("Content-Type", "text/event-stream");
        let emitted = 0;
        const timer = setInterval(() => {
          if (res.destroyed || res.writableEnded) { clearInterval(timer); return; }
          emitted++;
          res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: "analyze ".repeat(6) } }] })}\n\n`);
          if (emitted >= 20) {
            clearInterval(timer);
            res.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: '{"code":"late"}' }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
          }
        }, 5);
        res.on("close", () => clearInterval(timer));
        return;
      }
      res.setHeader("Content-Type", "application/json");
      const content = callCount === 2
        ? JSON.stringify({ action: { op: "read_process_evidence", source: "public", offset: 0, limit: 1 } })
        : JSON.stringify({ code: "done_after_full_turns", decision: "used remaining turn" });
      res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }));
    });
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const out = await invokeRuntime({
      root,
      op: "propose",
      task: "optimize",
      code: "base",
      history: "",
      model: "scripted",
      max_tokens: 1024,
      max_turns: 2,
      max_reasoning_chars: 100,
      reasoning_effort: "high",
      remaining_model_calls: 5,
      api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    });
    assert.equal(out.runtime_error, undefined);
    assert.equal(callCount, 3);
    assert.equal(out.code, "done_after_full_turns");
  } finally {
    server.close();
  }
});

test("public evidence selection reaches the next parent decision without unrelated records", async () => {
  const root = mkdtempSync(join(tmpdir(), "evidence-selection-"));
  const wanted = { id: "selected", metrics: { value: 7 }, valid: true };
  writeFileSync(join(root, "history.jsonl"), [
    { id: "unrelated", action_receipts: "UNRELATED_PAYLOAD".repeat(1000) }, wanted,
  ].map(row => JSON.stringify(row)).join("\n") + "\n");
  const requests: any[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    requests.push(JSON.parse(body));
    const content = requests.length === 1
      ? JSON.stringify({ action: { op: "read_process_evidence", source: "public", offset: 0, limit: 5, where: { id: "selected" } } })
      : JSON.stringify({ code: "done", decision: "Use the returned observation." });
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content } }] }));
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const out = await invokeRuntime({ root, op: "propose", task: "Inspect public evidence", code: "base", history: "",
      model: "scripted", max_tokens: 512, max_turns: 3, remaining_model_calls: 4,
      api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}` });
    assert.deepEqual(out.receipts[0].receipt.records, [wanted]);
    assert.equal(out.receipts[0].receipt.total, 1);
    const receiptMessage = requests[1].messages.find((m: any) => typeof m.content === "string" && m.content.startsWith("Action receipt:"));
    assert.match(receiptMessage.content, /selected/);
    assert.doesNotMatch(receiptMessage.content, /UNRELATED_PAYLOAD/);
  } finally { server.close(); }
});

test("pre-submission evaluated_artifact_hashes blocks exact duplicate in-turn and accepts revised submission", async () => {
  const root = mkdtempSync(join(tmpdir(), "resilience-dup-guard-"));
  const dupHash = createHash("sha256").update("dup_code", "utf8").digest("hex");
  const prompts: string[] = [];
  let callCount = 0;
  const server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8").on("data", chunk => body += chunk);
    req.on("end", () => {
      callCount++;
      const payload = JSON.parse(body);
      prompts.push(JSON.stringify(payload.messages));
      const content = callCount === 1
        ? JSON.stringify({ code: "dup_code", decision: "accidental duplicate" })
        : JSON.stringify({ code: "improved_code", decision: "distinct candidate" });
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content } }] }));
    });
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const out = await invokeRuntime({
      root,
      op: "propose",
      task: "optimize",
      code: "base",
      history: "",
      model: "scripted",
      max_tokens: 512,
      max_turns: 3,
      remaining_model_calls: 4,
      evaluated_artifact_hashes: { [dupHash]: "candidate_000.cpp" },
      api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    });
    assert.equal(out.runtime_error, undefined);
    assert.equal(callCount, 2);
    assert.equal(out.code, "improved_code");
    assert.match(prompts[1] ?? "", /duplicate submission blocked/);
    const proc = readFileSync(join(root, "harness", "process-evidence.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.equal(proc.some(row => row.type === "duplicate_submission_blocked" && row.duplicate_of === "candidate_000.cpp"), true);
  } finally {
    server.close();
  }
});

test("propose unwraps submit/code/edits/edit action aliases without unsupported action errors", async () => {
  const cases = [
    { payload: { action: { op: "submit", code: "int main(){return 1;}", decision: "via submit" } }, expected: "int main(){return 1;}" },
    { payload: { action: { op: "code", code: "int main(){return 2;}" } }, expected: "int main(){return 2;}" },
    { payload: { action: { op: "edits", edits: [{ find: "return 0;", replace: "return 3;" }] } }, expected: "int main(){return 3;}" },
    { payload: { action: { op: "edit", find: "return 0;", replace: "return 4;" } }, expected: "int main(){return 4;}" },
  ];
  for (const [idx, item] of cases.entries()) {
    const root = mkdtempSync(join(tmpdir(), `resilience-alias-${idx}-`));
    const server = createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: JSON.stringify(item.payload) } }] }));
      });
    });
    await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
    try {
      const out = await invokeRuntime({
        root, op: "propose", task: "optimize", code: "int main(){return 0;}", history: "",
        model: "scripted", max_tokens: 512, max_turns: 2, remaining_model_calls: 2,
        api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
      });
      assert.equal(out.runtime_error, undefined);
      assert.equal(out.code, item.expected);
    } finally {
      server.close();
    }
  }
});

test("unknown action op returns structured allowed_ops and top-level submission hint", async () => {
  const root = mkdtempSync(join(tmpdir(), "resilience-unknown-action-"));
  let callCount = 0;
  const seenMessages: Array<Array<{ role: string; content: string }>> = [];
  const server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8").on("data", chunk => body += chunk);
    req.on("end", () => {
      callCount++;
      seenMessages.push(JSON.parse(body).messages);
      const content = callCount === 1
        ? JSON.stringify({ action: { op: "bogus_op" } })
        : JSON.stringify({ code: "fixed_code", decision: "followed hint" });
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content } }] }));
    });
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const out = await invokeRuntime({
      root, op: "propose", task: "optimize", code: "base", history: "",
      model: "scripted", max_tokens: 512, max_turns: 2, remaining_model_calls: 3,
      api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    });
    assert.equal(out.code, "fixed_code");
    const receipt = out.receipts?.[0]?.receipt;
    assert.equal(receipt?.error, "unsupported action");
    assert.equal(receipt?.unsupported_op, "bogus_op");
    assert.equal(Array.isArray(receipt?.allowed_ops), true);
    assert.match(String(receipt?.hint ?? ""), /top-level JSON object without "action"/);
  } finally {
    server.close();
  }
});

test("evaluated_artifact_hashes blocks duplicate even when max_turns is 1 via finalization retry", async () => {
  const root = mkdtempSync(join(tmpdir(), "resilience-dup-last-turn-"));
  const dupHash = createHash("sha256").update("dup_code", "utf8").digest("hex");
  let callCount = 0;
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      callCount++;
      const content = callCount === 1
        ? JSON.stringify({ code: "dup_code", decision: "repeat" })
        : JSON.stringify({ code: "fresh_code", decision: "updated" });
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content } }] }));
    });
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const out = await invokeRuntime({
      root, op: "propose", task: "optimize", code: "base", history: "",
      model: "scripted", max_tokens: 512, max_turns: 1, remaining_model_calls: 3,
      evaluated_artifact_hashes: { [dupHash]: "candidate_000.cpp" },
      api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    });
    assert.equal(callCount, 2);
    assert.equal(out.code, "fresh_code");
  } finally {
    server.close();
  }
});

test("Frontier policy rejects agent-authored effort before model calls", async () => {
  const root = mkdtempSync(join(tmpdir(), "policy-effort-reject-"));
  const components = new LayeredComponents(join(root, "harness", "components"));
  components.reflect("add", "orchestration", "effort_policy", `// loop-policy-ts-v1
import type { LoopEvent, LoopView, PolicyResult } from "@harness/orchestration";
export function initialState() { return null; }
export function reduce(_e: LoopEvent, state: null, _v: LoopView): PolicyResult {
  return { state, policy: { use: {}, flow: { onSettle: "inherit" }, controls: { effort: "high" } } };
}`, "Attempt effort override", undefined, undefined, { format: "loop-policy-ts-v1", layer: "L5", status: "active" });
  const settled = await invokeRuntime({ root, op: "settle", task: "Optimize", history: "", model: "scripted",
    max_tokens: 256, api_base: "http://127.0.0.1:1", feedback: { valid: true, score: 1 },
    pass_result: { pass: 1, max_iterations: 2, executed: 1, new_states: 1, failures: 0, surprises: 0, completed: false, no_progress: false, facts: [] } });
  assert.equal("effort" in (settled.domain_policy?.controls ?? {}), false);
  const trace = readFileSync(join(root, "harness", "model-trace.jsonl"), "utf8");
  assert.match(trace, /policy evaluation or controls rejected/);
});

test("L5 verifyBeforeSubmit controls persist while agent effort cannot override session effort", async () => {
  const root = mkdtempSync(join(tmpdir(), "resilience-l5-control-"));
  const components = new LayeredComponents(join(root, "harness", "components"));
  const l5Policy = `// loop-policy-ts-v1
import type { LoopEvent, LoopView, PolicyResult } from "@harness/orchestration";
export function initialState() { return null; }
export function reduce(_e: LoopEvent, state: null, _v: LoopView): PolicyResult {
  return {
    state,
    policy: {
      use: {},
      flow: { onSettle: "inherit" },
      controls: { phase: "VERIFY", verifyBeforeSubmit: true },
    },
  };
}`;
  components.reflect("add", "orchestration", "verify_first", l5Policy, "Verify before submit", undefined, undefined, {
    format: "loop-policy-ts-v1",
    layer: "L5",
    status: "active",
  });

  // Settle pass 1 so L5 policy controls are evaluated and stored in runtime-state.json.
  const settled = await invokeRuntime({
    root,
    op: "settle",
    task: "optimize",
    history: "",
    model: "scripted",
    max_tokens: 512,
    api_base: "http://127.0.0.1:1",
    feedback: { valid: true, score: 1 },
    pass_result: { pass: 1, max_iterations: 4, executed: 1, new_states: 1, failures: 0, surprises: 0, completed: false, no_progress: false, facts: [] },
  });
  assert.equal(settled.domain_policy?.controls?.verifyBeforeSubmit, true);
  assert.equal("effort" in (settled.domain_policy?.controls ?? {}), false);

  const seenEfforts: Array<string | undefined> = [];
  const prompts: string[] = [];
  let callCount = 0;
  const server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8").on("data", chunk => body += chunk);
    req.on("end", () => {
      callCount++;
      const payload = JSON.parse(body);
      seenEfforts.push(payload.reasoning_effort);
      prompts.push(JSON.stringify(payload.messages));
      let content: string;
      if (callCount === 1) {
        content = JSON.stringify({ code: "unverified_submit", decision: "skip check" });
      } else if (callCount >= 2 && callCount <= 5) {
        // Calls 2..5 invoke identical read_process_evidence; call 5 (4th identical) should be circuit-broken.
        // Wait: python_eval would satisfy verifyBeforeSubmit; let's run 3 identical reads then read_process_evidence 4th, then run_tool/python_eval? Wait: we don't need python_workspace! Adding a trivial tool satisfies run_tool!
        content = JSON.stringify({ action: { op: "read_process_evidence", source: "public", offset: 0, limit: 1 } });
      } else if (callCount === 6) {
        content = JSON.stringify({ action: { op: "reflect_component", changes: [{ op: "add", kind: "tool", name: "quick_check", body: "def quick_check(a): return {'ok': True}", layer: "L1" }] } });
      } else {
        content = JSON.stringify({ code: "verified_submit", decision: "checked" });
      }
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content } }] }));
    });
  });
  // Actually let's keep it focused and fast: call 1 unverified submit -> blocked; calls 2..5 identical read_process_evidence -> 4th blocked; call 6 python_eval? Notice call 2..5 uses max_turns=7 cleanly.
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const out = await invokeRuntime({
      root,
      op: "propose",
      task: "optimize",
      code: "base",
      history: "",
      model: "scripted",
      max_tokens: 512,
      max_turns: 7,
      remaining_model_calls: 8,
      reasoning_effort: "low",
      api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    });
    // Wait: reflect_component is not isLocalVerification; check that repeated read_process_evidence hit circuit breaker!
    assert.equal(seenEfforts[0], "low");
    assert.doesNotMatch(prompts[0] ?? "", /effort=high/);
    assert.match(prompts[1] ?? "", /verifyBeforeSubmit/);
    assert.equal(out.receipts?.[3]?.receipt?.error, "repeated tool call blocked by circuit breaker; change arguments or proceed to submission");
  } finally {
    server.close();
  }
});

for (const scenario of ["unknown", "multiple", "malformed", "oversize", "disabled"] as const) {
  test(`native consult rejects unsafe requests: ${scenario}`, async () => {
    const root = mkdtempSync(join(tmpdir(), "native-consult-reject-"));
    const requests: any[] = [];
    const server = createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      requests.push(JSON.parse(body));
      let message: any;
      if (requests.length === 1) message = { content: JSON.stringify({ action: { op: "consult", question: "Check a value" } }) };
      else if (requests.length === 2) {
        const call = { id: "probe-1", type: "function", function: {
          name: scenario === "unknown" ? "unexpected" : "python_eval",
          arguments: scenario === "malformed" ? "{" : JSON.stringify({ code: scenario === "oversize" ? "x".repeat(16001) : "print(49)" }),
        } };
        message = { content: "", tool_calls: scenario === "multiple" ? [call, { ...call, id: "probe-2" }] : [call] };
      } else message = { content: JSON.stringify({ code: "def solve(): return 0", decision: "No check executed." }) };
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ choices: [{ finish_reason: message.tool_calls ? "tool_calls" : "stop", message }] }));
    });
    await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
    try {
      const out = await invokeRuntime({ root, op: "propose", task: "Check a value", code: "def solve(): return 0", history: "",
        model: "scripted", python_workspace: scenario !== "disabled", python_wasi: true,
        max_tokens: 512, max_turns: 4, remaining_model_calls: 6,
        api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}` });
      assert.equal(requests.length, 3);
      assert.match(out.receipts[0].receipt.error, /invalid consult tool request/);
      assert.equal(out.receipts[0].receipt.verification_receipt, undefined);
      assert.ok(!requests.some(request => request.messages.some((message: any) => message.role === "tool")));
      if (scenario === "disabled") assert.equal(requests[1].tools, undefined);
    } finally { server.close(); }
  });
}

for (const scenario of ["json-success", "second-request", "reserved-budget"] as const) {
  test(`native consult execution boundary: ${scenario}`, async () => {
    const root = mkdtempSync(join(tmpdir(), "native-consult-boundary-"));
    const requests: any[] = [];
    const nativeRequest = (id: string) => ({ content: "", tool_calls: [{ id, type: "function",
      function: { name: "python_eval", arguments: JSON.stringify({ code: "print(49)" }) } }] });
    const server = createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      requests.push(JSON.parse(body));
      const n = requests.length;
      const message = n === 1 ? { content: JSON.stringify({ action: { op: "consult", question: "Check a value" } }) }
        : scenario === "reserved-budget" && n === 2
          // With the probe interface withheld, the child answers in plain text:
          // the paid answer is kept as an explicitly unverified opinion.
          ? { content: "Answered directly; the probe interface was not offered within the remaining budget." }
        : n === 2 ? nativeRequest("probe-1")
        : scenario !== "reserved-budget" && n === 3
          ? scenario === "second-request" ? nativeRequest("probe-2") : { content: "The receipt reports 49." }
          : { content: JSON.stringify({ code: "def solve(): return 49", decision: "Finish within the available budget." }) };
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ choices: [{ finish_reason: "tool_calls" in message ? "tool_calls" : "stop", message }] }));
    });
    await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
    try {
      const out = await invokeRuntime({ root, op: "propose", task: "Check a value", code: "def solve(): return 0", history: "",
        model: "scripted", python_workspace: true, python_wasi: true, max_tokens: 512, max_turns: 4,
        remaining_model_calls: scenario === "reserved-budget" ? 3 : 6,
        api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}` });
      const receipt = out.receipts[0].receipt;
      if (scenario === "reserved-budget") {
        assert.equal(requests.length, 3);
        assert.equal(requests[1].tools, undefined);
        // The probe interface is never offered when a probe plus verdict do not fit the budget:
        // the child answers in plain text, and the paid answer is kept as an explicitly
        // unverified opinion instead of being discarded as an error.
        assert.equal(receipt.error, undefined);
        assert.match(receipt.answer, /Answered directly/);
        assert.equal(receipt.epistemic_status, "unverified_opinion");
        assert.equal(receipt.probe_executed, false);
        assert.equal(receipt.verification_receipt, undefined);
        assert.ok(!existsSync(join(root, "harness", "consult_probes")));
        assert.ok(!requests.some(r => r.messages.some((m: any) => m.role === "tool")));
      } else {
        assert.equal(requests.length, 4);
        assert.equal(requests[2].tools, undefined);
        assert.equal(requests[2].messages.find((m: any) => m.role === "tool")?.tool_call_id, "probe-1");
        assert.match(receipt.verification_receipt.text, /49/);
        if (scenario === "second-request") assert.match(receipt.error, /another tool after its single probe/);
        else assert.equal(receipt.epistemic_status, "empirically_verified");
      }
    } finally { server.close(); }
  });
}

test("native consult streams one Python request and returns its matching receipt", async () => {
  const root = mkdtempSync(join(tmpdir(), "native-consult-"));
  const requests: any[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    requests.push(JSON.parse(body));
    const call = requests.length;
    if (call === 2) {
      res.setHeader("Content-Type", "text/event-stream");
      for (const delta of [
        { tool_calls: [{ index: 0, id: "probe-1", type: "function", function: { name: "python_eval", arguments: '{"code":"print(' } }] },
        { tool_calls: [{ index: 0, id: "probe-1", type: "function", function: { arguments: '7 * 7)"}' } }] },
      ]) res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta }] })}\n\n`);
      res.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })}\n\ndata: [DONE]\n\n`);
      return;
    }
    const content = call === 1
      ? JSON.stringify({ action: { op: "consult", question: "Compute 7 * 7 independently" } })
      : call === 3 ? "The execution receipt reports 49."
      : JSON.stringify({ code: "def solve(): return 49", decision: "Use the measured result." });
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content } }] }));
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const out = await invokeRuntime({ root, op: "propose", task: "Compute a value", code: "def solve(): return 0",
      history: "", model: "scripted", python_workspace: true, python_wasi: true,
      max_tokens: 512, max_turns: 4, remaining_model_calls: 6,
      api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}` });
    assert.equal(requests.length, 4);
    assert.equal(requests[0].tools, undefined);
    assert.equal(requests[1].tools?.[0]?.function?.name, "python_eval");
    assert.equal(requests[1].tool_choice, "auto");
    assert.equal(requests[2].tools, undefined);
    const receipt = requests[2].messages.find((message: any) => message.role === "tool");
    assert.equal(receipt?.tool_call_id, "probe-1");
    assert.match(receipt?.content ?? "", /49/);
    assert.equal(out.code, "def solve(): return 49");
    assert.equal(out.receipts[0].receipt.verification_receipt.error, null);
  } finally { server.close(); }
});

test("consult repairs a Python syntax failure once and reports a completed probe", async () => {
  const root = mkdtempSync(join(tmpdir(), "consult-repair-"));
  let calls = 0;
  const server = createServer(async (req, res) => {
    for await (const _chunk of req) { /* consume */ }
    calls++;
    const content = calls === 1 ? JSON.stringify({ action: { op: "consult", question: "Check the calculation" } })
      : calls === 2 ? JSON.stringify({ python_eval: "print('unterminated)" })
      : calls === 3 ? JSON.stringify({ python_eval: "print(49)" })
      : calls === 4 ? "The corrected probe printed 49."
      : JSON.stringify({ code: "def solve(): return 49", decision: "Use the measured value." });
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ choices: [{ message: { content } }] }));
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const out = await invokeRuntime({ root, op: "propose", task: "Check the calculation", code: "def solve(): return 0", history: "",
      model: "scripted", python_workspace: true, python_wasi: true, max_tokens: 512, max_turns: 4,
      remaining_model_calls: 7, api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}` });
    assert.equal(calls, 5);
    assert.equal(out.receipts[0].receipt.delivered, true);
    assert.equal(out.receipts[0].receipt.outcome, "probe_completed");
    assert.match(out.receipts[0].receipt.verification_receipt.text, /49/);
  } finally { server.close(); }
});

test("L4 consult with python_workspace supports bounded empirical verification and surfaces L5 phase/controls", async () => {
  const root = mkdtempSync(join(tmpdir(), "resilience-l4-consult-"));
  const components = new LayeredComponents(join(root, "harness", "components"));
  components.reflect(
    "add",
    "subagent",
    "verifier",
    "Verify mathematical claims empirically before answering.",
    "Empirical verifier subagent",
    undefined,
    undefined,
    { layer: "L4", status: "active" },
  );
  const l5Policy = `// loop-policy-ts-v1
import type { LoopEvent, LoopView, PolicyResult } from "@harness/orchestration";
export function initialState() { return null; }
export function reduce(_e: LoopEvent, state: null, _v: LoopView): PolicyResult {
  return {
    state,
    policy: {
      use: {},
      flow: { onSettle: "inherit" },
      controls: { phase: "VERIFY", verifyBeforeSubmit: true },
    },
  };
}`;
  components.reflect("add", "orchestration", "verify_phase", l5Policy, "Enter VERIFY phase", undefined, undefined, {
    format: "loop-policy-ts-v1",
    layer: "L5",
    status: "active",
  });

  await invokeRuntime({
    root,
    op: "settle",
    task: "optimize",
    history: "",
    model: "scripted",
    max_tokens: 512,
    api_base: "http://127.0.0.1:1",
    feedback: { valid: true, score: 1 },
    pass_result: { pass: 1, max_iterations: 4, executed: 1, new_states: 1, failures: 0, surprises: 0, completed: false, no_progress: false, facts: [] },
  });

  let callCount = 0;
  const seenPrompts: string[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8").on("data", chunk => body += chunk);
    req.on("end", () => {
      callCount++;
      const payload = JSON.parse(body);
      seenPrompts.push(JSON.stringify(payload.messages));
      let content: string;
      if (callCount === 1) {
        content = JSON.stringify({ action: { op: "consult", name: "verifier", question: "Compute 7 * 7 in Python" } });
      } else if (callCount === 2) {
        content = JSON.stringify({ python_eval: "print(7 * 7)" });
      } else if (callCount === 3) {
        content = "Verified empirically: 7 * 7 prints 49.";
      } else {
        content = JSON.stringify({ code: "def solve(): return 49", decision: "submitted after L4 verification" });
      }
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content } }] }));
    });
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const out = await invokeRuntime({
      root,
      op: "propose",
      python_workspace: true,
      python_wasi: true,
      task: "optimize",
      code: "def solve(): return 0",
      history: "",
      model: "scripted",
      max_tokens: 512,
      max_turns: 4,
      remaining_model_calls: 8,
      api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    });
    assert.equal(callCount, 4);
    assert.match(seenPrompts[0] ?? "", /Current phase: VERIFY \(verifyBeforeSubmit=true\)/);
    assert.doesNotMatch(seenPrompts[0] ?? "", /effort=low/);
    assert.match(seenPrompts[2] ?? "", /Read-only python_eval verification receipt/);
    assert.match(seenPrompts[2] ?? "", /49/);
    assert.match(seenPrompts[3] ?? "", /Verified empirically: 7 \* 7 prints 49/);
    assert.match(JSON.stringify(out.receipts?.[0]?.receipt?.verification_receipt ?? {}), /49/);
    assert.equal(out.code, "def solve(): return 49");
  } finally {
    server.close();
  }
});

test("Evolution-to-Task intent bridge, diagnosticFocus, declarative L5 policy, and loop-bound handoff retirement work end-to-end", async () => {
  const root = mkdtempSync(join(tmpdir(), "resilience-intent-bridge-"));
  let callIndex = 0;
  const seenPrompts: string[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8").on("data", chunk => body += chunk);
    req.on("end", () => {
      callIndex++;
      seenPrompts.push(JSON.stringify(JSON.parse(body).messages));
      let content: string;
      if (callIndex === 1) {
        content = JSON.stringify({
          diagnosis: "Candidate repeated syntax failures; publish checksum helper and focus capabilityFriction.",
          diagnostic_focus: ["stagnation"],
          changes: [
            {
              op: "add",
              kind: "tool",
              name: "quick_len",
              layer: "L1",
              body: "def quick_len(args):\n    return len(args.get('s', ''))",
              summary: "Measure sample string length",
              rationale: "Avoid hand-counting string bounds",
              use_when: "Before proposing offset edits",
              expectation: "the next candidate avoids boundary errors",
            },
            {
              op: "add",
              kind: "orchestration",
              name: "json_l5",
              layer: "L5",
              body: "// loop-policy-json-v1\n" + JSON.stringify({
                controls: { phase: "VERIFY", diagnosticFocus: ["capabilityFriction"] },
                evolution: { mode: "on_events", onEvents: ["invalid"], maxRounds: 1 },
              }),
              summary: "Enter VERIFY with capabilityFriction lens",
              rationale: "Review invalid attempts with the relevant diagnostic lens",
              use_when: "when an evaluator reports an invalid candidate",
              expectation: "the next review identifies a concrete capability gap",
            },
          ],
        });
      } else if (callIndex === 2) {
        content = JSON.stringify({ action: { op: "run_tool", name: "quick_len", args: { s: "abcd" } } });
      } else {
        content = JSON.stringify({ code: "def solve(): return 4", decision: "verified with quick_len" });
      }
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content } }] }));
    });
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  const apiBase = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    const evolved = await invokeRuntime({
      root,
      op: "evolve",
      task: "optimize",
      code: "def solve(): return 0",
      history: "",
      feedback: { iteration: 1, valid: false, score: 0, validation_diagnostic: "bounds error" },
      pass_result: { pass: 1, max_iterations: 6, executed: 1, new_states: 0, failures: 1, surprises: 0, completed: false, no_progress: true, facts: [] },
      model: "scripted",
      max_tokens: 512,
      max_turns: 2,
      remaining_model_calls: 4,
      api_base: apiBase,
    });
    assert.equal(evolved.applied.length, 2);

    const settled = await invokeRuntime({
      root,
      op: "settle",
      task: "optimize",
      history: "",
      model: "scripted",
      max_tokens: 512,
      api_base: "http://127.0.0.1:1",
      feedback: { valid: false, score: 0 },
      pass_result: { pass: 1, max_iterations: 6, executed: 1, new_states: 0, failures: 1, surprises: 0, completed: false, no_progress: true, facts: [] },
    });
    assert.equal(settled.domain_policy?.controls?.phase, "VERIFY");
    assert.deepEqual(settled.domain_policy?.controls?.diagnosticFocus, ["capabilityFriction"]);

    const proposed1 = await invokeRuntime({
      root,
      op: "propose",
      task: "optimize",
      code: "def solve(): return 0",
      history: "",
      model: "scripted",
      max_tokens: 512,
      max_turns: 3,
      remaining_model_calls: 4,
      api_base: apiBase,
    });
    assert.equal(proposed1.code, "def solve(): return 4");
    const firstProposePrompt = seenPrompts[1] ?? "";
    assert.match(firstProposePrompt, /Latest evolution handoff \(unit 1; strategic intent from self-evolution\):/);
    assert.match(firstProposePrompt, /Strategy\/Diagnosis: Candidate repeated syntax failures; publish checksum helper and focus capabilityFriction\./);
    assert.match(firstProposePrompt, /\[uses=0 \(not yet exercised\)\]/);
    assert.match(firstProposePrompt, /why: Avoid hand-counting string bounds/);
    assert.match(firstProposePrompt, /use_when: Before proposing offset edits/);
    assert.match(firstProposePrompt, /Focused diagnostics \(capabilityFriction,stagnation\):/);

    // Advance 3 more settled units; since quick_len was exercised (uses >= 1) and handoffAge > 2, handoff retires cleanly.
    await invokeRuntime({
      root,
      op: "settle",
      task: "optimize",
      history: "",
      model: "scripted",
      max_tokens: 512,
      api_base: "http://127.0.0.1:1",
      feedback: { valid: true, score: 4 },
      pass_result: { pass: 4, max_iterations: 6, executed: 1, new_states: 1, failures: 0, surprises: 0, completed: false, no_progress: false, facts: [] },
    });
    const proposed4 = await invokeRuntime({
      root,
      op: "propose",
      task: "optimize",
      code: "def solve(): return 4",
      history: "",
      model: "scripted",
      max_tokens: 512,
      max_turns: 2,
      remaining_model_calls: 4,
      api_base: apiBase,
    });
    assert.equal(proposed4.code, "def solve(): return 4");
    assert.doesNotMatch(seenPrompts[seenPrompts.length - 1] ?? "", /Latest evolution handoff \(unit 1;/);
  } finally {
    server.close();
  }
});

test("cross-cycle priorMessages compaction retains decision and isolates thinking_cap_recovery", async () => {
  const root = mkdtempSync(join(tmpdir(), "resilience-prior-compact-"));
  const seenRequests: Array<Array<{ role: string; content: string; reasoning_content?: string }>> = [];
  let callIndex = 0;
  const largeScript = "LARGE_SCRIPT_MARKER_" + "x".repeat(4000);
  const largeReceipt = "LARGE_RECEIPT_MARKER_" + "y".repeat(2000);
  const server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8").on("data", chunk => body += chunk);
    req.on("end", () => {
      callIndex++;
      seenRequests.push(JSON.parse(body).messages);
      if (callIndex === 1) {
        res.setHeader("Content-Type", "text/event-stream");
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: "ABORTED_THINKING_MARKER_" + "z".repeat(160) } }] })}\n\n`);
        res.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
        return;
      }
      res.setHeader("Content-Type", "application/json");
      let content: string;
      if (callIndex === 2) {
        content = JSON.stringify({ action: { op: "read_process_evidence", source: "public", offset: 0, limit: 1 } });
      } else if (callIndex === 3) {
        content = JSON.stringify({ code: largeScript, decision: "CYCLE1_DECISION_KEEP" });
      } else if (callIndex === 4) {
        content = JSON.stringify({ action: { op: "read_process_evidence", source: "public", offset: 0, limit: 1 } });
      } else if (callIndex === 5) {
        content = JSON.stringify({ code: `c2_${largeReceipt}`, decision: "CYCLE2_DECISION" });
      } else {
        content = JSON.stringify({ code: "c3_final", decision: "CYCLE3_DECISION" });
      }
      res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content } }] }));
    });
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  const apiBase = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    const p1 = await invokeRuntime({
      root, op: "propose", task: "optimize", code: "base", history: "",
      model: "scripted", max_tokens: 512, max_turns: 3, max_reasoning_chars: 100, remaining_model_calls: 10, api_base: apiBase,
    });
    assert.equal(p1.code, largeScript);
    await invokeRuntime({
      root, op: "settle", task: "optimize", history: "", model: "scripted", max_tokens: 512, api_base: apiBase,
      feedback: { iteration: 1, valid: true, score: 10 },
      pass_result: { pass: 1, max_iterations: 4, executed: 1, new_states: 1, failures: 0, surprises: 0, completed: false, no_progress: false, facts: [] },
    });
    const p2 = await invokeRuntime({
      root, op: "propose", task: "optimize", code: largeScript, history: "",
      model: "scripted", max_tokens: 512, max_turns: 3, remaining_model_calls: 10, api_base: apiBase,
    });
    assert.equal(p2.code, `c2_${largeReceipt}`);
    await invokeRuntime({
      root, op: "settle", task: "optimize", history: "", model: "scripted", max_tokens: 512, api_base: apiBase,
      feedback: { iteration: 2, valid: true, score: 12 },
      pass_result: { pass: 2, max_iterations: 4, executed: 1, new_states: 1, failures: 0, surprises: 0, completed: false, no_progress: false, facts: [] },
    });
    const p3 = await invokeRuntime({
      root, op: "propose", task: "optimize", code: `c2_${largeReceipt}`, history: "",
      model: "scripted", max_tokens: 512, max_turns: 2, remaining_model_calls: 10, api_base: apiBase,
    });
    assert.equal(p3.code, "c3_final");

    const cycle3Msgs = seenRequests.at(-1)!;
    const cycle3Wire = JSON.stringify(cycle3Msgs);
    assert.doesNotMatch(cycle3Wire, /ABORTED_THINKING_MARKER/);
    assert.doesNotMatch(cycle3Wire, /Your internal thinking reached its exploration budget/);
    assert.ok(cycle3Msgs.some(m => m.role === "user" && m.content.startsWith("[prior receipt:")),
      "cycle 1 action receipt must be compacted by cycle 3");
    assert.match(cycle3Wire, /CYCLE1_DECISION_KEEP/);
    assert.ok(!cycle3Msgs.some(m => m.role === "assistant" && m.content.includes("x".repeat(500))),
      "cycle 1 raw 4K code must not remain verbatim in cycle 3 priorMessages");
  } finally {
    server.close();
  }
});

test("propose deduplicates latest feedback, truncates default workflow boilerplate, exposes session progress, and settle writes fact-ledger", async () => {
  const root = mkdtempSync(join(tmpdir(), "resilience-propose-dedup-"));
  const longOutput = "ACTION_OUT_" + "w".repeat(500);
  mkdirSync(join(root, "harness"), { recursive: true });
  const row1 = {
    iteration: 1, candidate: "/tmp/candidates/candidate_001.cpp", sha256: "a".repeat(64),
    valid: true, score: 20, best_score: 20, improved: true, decision: "iter1 decision",
    metrics: { combined_score: 20, extra_metric: "METRICS_ROW1_FULL" },
  };
  const row2 = {
    iteration: 2, candidate: "/tmp/candidates/candidate_002.cpp", sha256: "a".repeat(64), duplicate_of: "candidate_001.cpp",
    valid: true, score: 18, best_score: 20, improved: false,
    same_artifact_scores: { observations: 2, min: 18, max: 20 },
    decision: "iter2 decision",
    metrics: { combined_score: 18, extra_metric: "METRICS_ROW2_ONLY_IN_FEEDBACK" },
  };
  writeFileSync(join(root, "history.jsonl"), [row1, row2].map(r => JSON.stringify(r)).join("\n") + "\n");
  writeFileSync(join(root, "harness", "process-evidence.jsonl"),
    JSON.stringify({ type: "action", request_id: "r1", sequence: 1, operation: "propose", elapsed_ms: 12, action: { op: "python_eval" }, receipt: { text: longOutput } }) + "\n");

  const seenPrompts: string[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8").on("data", chunk => body += chunk);
    req.on("end", () => {
      seenPrompts.push(JSON.stringify(JSON.parse(body).messages));
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: '{"code":"int main(){return 0;}","decision":"ok"}' } }] }));
    });
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  const apiBase = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    await invokeRuntime({
      root, op: "settle", task: "optimize", history: "", model: "scripted", max_tokens: 512, api_base: apiBase,
      feedback: row2,
      pass_result: { pass: 2, max_iterations: 5, executed: 1, new_states: 0, failures: 0, surprises: 0, completed: false, no_progress: true, facts: ["valid=true"] },
    });
    const ledger = JSON.parse(readFileSync(join(root, "harness", "fact-ledger.json"), "utf8")) as Array<{ key: string; text: string }>;
    assert.ok(ledger.some(entry => entry.key === "submetric-combined_score"));
    assert.ok(ledger.some(entry => entry.key === "same-artifact-volatility" && entry.text.includes("observed 2x")));

    const out = await invokeRuntime({
      root, op: "propose", task: "optimize", code: "base",
      history: [row1, row2].map(r => JSON.stringify(r)).join("\n"),
      feedback: row2,
      model: "scripted", max_tokens: 512, max_turns: 2, remaining_model_calls: 7, api_base: apiBase,
    });
    assert.equal(out.runtime_error, undefined);
    const prompt = seenPrompts[0]!;
    const userText = JSON.parse(prompt).at(-1).content as string;
    const evalHistPart = userText.split("Evaluated history:\n")[1]!.split("Settled evidence index:")[0]!;
    assert.match(evalHistPart, /iter1 decision/);
    assert.doesNotMatch(evalHistPart, /METRICS_ROW1_FULL/);
    assert.doesNotMatch(evalHistPart, /METRICS_ROW2_ONLY_IN_FEEDBACK/);
    assert.match(userText, /Latest authoritative evaluator feedback:[\s\S]*METRICS_ROW2_ONLY_IN_FEEDBACK/);
    assert.equal(userText.split("Latest authoritative evaluator feedback:\n").length - 1, 1);
    assert.equal(userText.split("METRICS_ROW2_ONLY_IN_FEEDBACK").length - 1, 1);
    assert.equal(userText.split("Comparison facts (host-computed from evaluator history; descriptive, not causal): ").length - 1, 1);
    assert.match(userText, /history\.jsonl#iteration-1/);
    assert.match(userText, /Session progress: pass=2\/5; no_progress_streak=1; remaining_model_calls=7/);
    assert.match(userText, /same_artifact_scores=\{"observations":2,"min":18,"max":20\}/);
    assert.doesNotMatch(userText, /RECENT SETTLED EPISODES/);
    const wfHeadPart = userText.split("Active workflow (L5 default@v0 [default]")[1]!.split("ACTION CONTEXT:")[0]!;
    assert.match(wfHeadPart, /const WORKFLOW_CONFIG:[\s\S]*"maxRepairSteps":1/);
    assert.doesNotMatch(wfHeadPart, /stepEffort/);
    assert.doesNotMatch(wfHeadPart, /export async function solveStep/);
    const peJson = JSON.parse(userText.split("process_evidence:\n")[1]!);
    assert.equal(peJson.recent_actions[0].output.length, 160);
    assert.ok(Array.isArray(peJson.component_outcomes));
    assert.ok(peJson.component_outcomes.length <= 6);
    assert.equal(peJson.component_outcomes.length, 0);
    assert.equal(peJson.recent, undefined);
  } finally {
    server.close();
  }
});

test("compactEvaluatedHistory prefers full publicHistory over pre-truncated request.history and skips review_schedule", async () => {
  const root = mkdtempSync(join(tmpdir(), "resilience-full-history-"));
  mkdirSync(join(root, "harness"), { recursive: true });
  const row0 = { iteration: 0, candidate: "baseline.cpp", sha256: "0".repeat(64), valid: true, score: 23.6, decision: "baseline iter0" };
  const row1 = { iteration: 1, candidate: "candidate_001.cpp", sha256: "1".repeat(64), valid: true, score: 27.6, decision: "iter1 preserved" };
  const reviewSched = { kind: "review_schedule", after_iteration: 1, scheduled: true, due: true, source: "workflow:default@v0" };
  const evolution = { kind: "harness_evolution", after_iteration: 1, applied: [{ kind: "tool", name: "probe", version: 1 }] };
  const row2 = { iteration: 2, candidate: "candidate_002.cpp", sha256: "2".repeat(64), valid: true, score: 59.5, decision: "iter2 latest",
    metrics: { combined_score: 59.5, extra: "LATEST_ROW2_ONLY" } };
  writeFileSync(join(root, "history.jsonl"), [row0, row1, reviewSched, evolution, row2].map(r => JSON.stringify(r)).join("\n") + "\n");

  const seenPrompts: string[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8").on("data", chunk => body += chunk);
    req.on("end", () => {
      seenPrompts.push(JSON.stringify(JSON.parse(body).messages));
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: '{"code":"int main(){return 0;}","decision":"ok"}' } }] }));
    });
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  const apiBase = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    await invokeRuntime({
      root, op: "propose", task: "optimize", code: "base",
      // Simulate upstream 5000-char pre-truncation omitting row0 and row1:
      history: [reviewSched, evolution, row2].map(r => JSON.stringify(r)).join("\n"),
      feedback: row2,
      model: "scripted", max_tokens: 512, max_turns: 2, remaining_model_calls: 5, api_base: apiBase,
    });
    const userText = JSON.parse(seenPrompts[0]!).at(-1).content as string;
    const evalHistPart = userText.split("Evaluated history:\n")[1]!.split("Settled evidence index:")[0]!;
    assert.match(evalHistPart, /baseline iter0/);
    assert.match(evalHistPart, /iter1 preserved/);
    assert.match(evalHistPart, /tool\/probe@v1/);
    assert.doesNotMatch(evalHistPart, /review_schedule/);
    assert.doesNotMatch(evalHistPart, /iter2 latest/);
    assert.match(userText, /Latest authoritative evaluator feedback:[\s\S]*LATEST_ROW2_ONLY/);
  } finally {
    server.close();
  }
});

test("empty {} JSON replies refund wasted turns, replace {} in-turn echo, and isolate format_recovery across cycles", async () => {
  const root = mkdtempSync(join(tmpdir(), "resilience-empty-json-"));
  let step = 0;
  const seenRequests: Array<Array<{ role: string; content: string }>> = [];
  const server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8").on("data", chunk => body += chunk);
    req.on("end", () => {
      seenRequests.push(JSON.parse(body).messages);
      step++;
      res.setHeader("Content-Type", "application/json");
      const content = step <= 2
        ? "{}"
        : step === 3
          ? JSON.stringify({ action: { op: "read_process_evidence", source: "public", offset: 0, limit: 1 } })
          : step === 4
            ? JSON.stringify({ code: "cycle1_ok", decision: "cycle1 done" })
            : JSON.stringify({ code: "cycle2_ok", decision: "cycle2 done" });
      res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content, reasoning_content: "thought" } }] }));
    });
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  const apiBase = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    const p1 = await invokeRuntime({
      root, op: "propose", task: "optimize", code: "base", history: "",
      model: "scripted", max_tokens: 512, max_turns: 2, remaining_model_calls: 10, api_base: apiBase,
    });
    assert.equal(p1.code, "cycle1_ok");
    // Step 2 (first retry after {}): should not expose raw "{}" in assistant slot.
    assert.equal(seenRequests[1]!.at(-2)!.role, "assistant");
    assert.match(seenRequests[1]!.at(-2)!.content, /empty JSON without action or candidate/);
    // Step 3 (after second {}): duplicate prior format_recovery pair is deduplicated to a single feedback tail.
    const step3FeedbackCount = seenRequests[2]!.filter(m => m.content.includes("Candidate format feedback:")).length;
    assert.equal(step3FeedbackCount, 1);

    await invokeRuntime({
      root, op: "settle", task: "optimize", history: "", model: "scripted", max_tokens: 512, api_base: apiBase,
      feedback: { iteration: 1, valid: true, score: 10 },
      pass_result: { pass: 1, max_iterations: 4, executed: 1, new_states: 1, failures: 0, surprises: 0, completed: false, no_progress: false, facts: [] },
    });
    const p2 = await invokeRuntime({
      root, op: "propose", task: "optimize", code: "cycle1_ok", history: "",
      model: "scripted", max_tokens: 512, max_turns: 2, remaining_model_calls: 10, api_base: apiBase,
    });
    assert.equal(p2.code, "cycle2_ok");
    const cycle2Wire = JSON.stringify(seenRequests.at(-1)!);
    assert.doesNotMatch(cycle2Wire, /Candidate format feedback:/);
    assert.doesNotMatch(cycle2Wire, /empty JSON without action or candidate/);
  } finally {
    server.close();
  }
});

test("a precheck rejection is recorded as precheck evidence, never as an evaluator verdict", async () => {
  const root = mkdtempSync(join(tmpdir(), "resilience-precheck-rejection-"));
  const out = await invokeRuntime({
    root, op: "settle", task: "optimize", history: "", model: "scripted", max_tokens: 256,
    remaining_model_calls: 0, review_available: false, api_base: "http://127.0.0.1:1",
    feedback: { valid: false, evaluation_source: "precheck_rejection",
      validation_diagnostic: "checker rejected candidate", metrics: { valid: 0 } },
    pass_result: { pass: 1, max_iterations: 2, executed: 1, new_states: 0, failures: 1,
      surprises: 0, completed: false, no_progress: true, facts: ["checker rejected candidate"] },
  });
  assert.equal(out.runtime_error, undefined);
  const events = readFileSync(join(root, "harness", "events.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  const receipt = events.find(event => event.kind === "receipt");
  const outcome = events.find(event => event.kind === "unit_outcome");
  assert.equal(receipt?.provenance, "agent_precheck");
  assert.equal(outcome?.provenance, "agent_precheck");
  assert.equal(outcome?.payload?.domainFacts?.precheckSource, "precheck_rejection");
  assert.equal(events.some(event => event.kind === "trial" && event.payload?.authoritative === true), false);
  const state = JSON.parse(readFileSync(join(root, "harness", "runtime-state.json"), "utf8"));
  assert.equal(state.lastAuthoritativeOutcome, undefined);
});

test("a precheck infrastructure fault keeps the evaluator verdict and records the fault separately", async () => {
  const root = mkdtempSync(join(tmpdir(), "resilience-precheck-fault-"));
  const out = await invokeRuntime({
    root, op: "settle", task: "optimize", history: "", model: "scripted", max_tokens: 256,
    remaining_model_calls: 0, review_available: false, api_base: "http://127.0.0.1:1",
    feedback: { valid: false, evaluation_source: "infra_fault",
      validation_diagnostic: "WASI worker failed to start", metrics: { valid: 0 } },
    pass_result: { pass: 1, max_iterations: 2, executed: 1, new_states: 0, failures: 1,
      surprises: 0, completed: false, no_progress: true, facts: ["WASI worker failed to start"] },
  });
  assert.equal(out.runtime_error, undefined);
  const events = readFileSync(join(root, "harness", "events.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  const outcome = events.find(event => event.kind === "unit_outcome");
  assert.equal(outcome?.provenance, "evaluator");
  assert.equal(outcome?.payload?.domainFacts?.precheckFault, "WASI worker failed to start");
  assert.equal(outcome?.payload?.failureSignature, undefined);
});

test("artifact ref: forged citation fails closed with the ref named", async () => {
  const root = mkdtempSync(join(tmpdir(), "resilience-ref-forged-"));
  const requests: string[] = [];
  let callCount = 0;
  const server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8").on("data", chunk => body += chunk);
    req.on("end", () => {
      callCount++;
      const messages = JSON.parse(body).messages as Array<{ role: string; content: string }>;
      requests.push(messages.map(m => `${m.role}:${m.content}`).join("|"));
      const content = callCount === 1
        ? JSON.stringify({ artifact_ref: "art_deadbeefdead_1", decision: "cite forged" })
        : JSON.stringify({ code: "recovered_code", decision: "re-derived after rejected ref" });
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content } }] }));
    });
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const out = await invokeRuntime({
      root,
      op: "propose",
      task: "optimize",
      code: "base",
      history: "",
      model: "scripted",
      max_tokens: 512,
      max_turns: 3,
      remaining_model_calls: 4,
      api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    });
    assert.equal(out.runtime_error, undefined);
    assert.equal(out.code, "recovered_code");
    assert.match(String(out.artifact_ref), /^art_[0-9a-f]{12}_\d+$/);
    assert.notEqual(String(out.artifact_ref), "art_deadbeefdead_1");
    const proc = readFileSync(join(root, "harness", "process-evidence.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.equal(proc.some(row => row.type === "artifact_ref_rejected" && String(row.reason).includes("art_deadbeefdead_1")), true);
    assert.match(requests.at(-1) ?? "", /artifact ref rejected/);
  } finally {
    server.close();
  }
});

test("artifact ref: valid citation submits and echoes the same ref", async () => {
  const root = mkdtempSync(join(tmpdir(), "resilience-ref-valid-"));
  let callCount = 0;
  let issuedRef = "";
  const server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8").on("data", chunk => body += chunk);
    req.on("end", () => {
      callCount++;
      const content = callCount === 1
        ? JSON.stringify({ code: "int main(){return 1;}", decision: "first" })
        : JSON.stringify({ artifact_ref: issuedRef, decision: "resubmit by ref" });
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content } }] }));
    });
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const out = await invokeRuntime({
      root,
      op: "propose",
      task: "optimize",
      code: "int main(){return 1;}",
      history: "",
      model: "scripted",
      max_tokens: 512,
      max_turns: 3,
      remaining_model_calls: 4,
      api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    });
    assert.equal(out.runtime_error, undefined);
    assert.equal(out.code, "int main(){return 1;}");
    assert.match(String(out.artifact_ref), /^art_[0-9a-f]{12}_\d+$/);
    issuedRef = String(out.artifact_ref);
    assert.equal(out.submission.ref, issuedRef);
    assert.equal(out.submission.sha256, createHash("sha256").update("int main(){return 1;}", "utf8").digest("hex"));
    const proc = readFileSync(join(root, "harness", "process-evidence.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.equal(proc.some(row => row.type === "artifact_ref_rejected"), false);
  } finally {
    server.close();
  }
});

test("artifact ref: expired citation fails closed and never degrades to code submission", async () => {
  const registry = artifactRefRegistryFor("resilience-expiry-root");
  const { ref } = registry.issue("expired candidate bytes", 0);
  assert.match(ref, /^art_[0-9a-f]{12}_\d+$/);
  for (let i = 0; i < 256; i++) registry.issue(`overflow bytes ${i}`, i + 1);
  const expired = registry.resolve(ref);
  assert.equal(expired.entry, undefined);
  assert.match(expired.error ?? "", /unknown artifact ref/);
  const fresh = registry.resolve(artifactRefRegistryFor("resilience-expiry-root").issue("overflow bytes 255", 999).ref);
  assert.notEqual(fresh.entry, undefined);
  assert.equal(fresh.error, undefined);
});
test("context_report is appended to the event log and returned for settle and propose", async () => {
  const root = mkdtempSync(join(tmpdir(), "context-report-"));
  const server = createServer((_req, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ choices: [{ message: { content: '{"code":"return 1","decision":"Try one change"}' } }] }));
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const settle = await invokeRuntime({
      root, op: "settle", task: "optimize", history: "", model: "scripted", max_tokens: 256,
      remaining_model_calls: 2, max_wall_ms: 60000, api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
      pass_result: { pass: 2, max_iterations: 4, executed: 1, new_states: 1, failures: 0, surprises: 0, completed: false, no_progress: false, facts: [] },
    });
    assert.equal(settle.runtime_error, undefined);
    assert.ok(settle.context_report, "settle stdout must carry context_report");
    assert.equal(settle.context_report.pass, 2);
    assert.equal(settle.context_report.budgets.remainingModelCalls, 2);
    assert.equal(settle.context_report.budgets.parentCost, null);
    assert.equal(settle.context_report.budgets.childCost, null);
    assert.equal(settle.context_report.projectedChars, 0);
    const events = readFileSync(join(root, "harness", "events.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    const report = events.filter(event => event.kind === "context_report").at(-1);
    assert.ok(report, "context_report event must be in events.jsonl");
    assert.equal(report.payload.pass, 2);
    assert.ok(typeof report.payload.compactionCount === "number");
    const propose = await invokeRuntime({
      root, op: "propose", task: "optimize", code: "return 0", history: "", model: "scripted",
      max_tokens: 256, remaining_model_calls: 3, api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    });
    assert.equal(propose.runtime_error, undefined);
    assert.ok(propose.context_report, "propose stdout must carry context_report");
    assert.equal(propose.context_report.budgets.submitChances, 1);
    const proposeEvents = readFileSync(join(root, "harness", "events.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    const proposeReport = proposeEvents.filter(event => event.kind === "context_report").at(-1);
    assert.ok(proposeReport);
    assert.equal(proposeReport.payload.budgets.submitChances, 1);
    assert.ok(proposeReport.payload.activeWorkflow, "activeWorkflow must be reported");
    assert.ok(typeof proposeReport.payload.activeWorkflow.name === "string");
    assert.ok(typeof proposeReport.payload.activeWorkflow.version === "number");
  } finally { server.close(); }
});

test("consult_view public_only strips parent-only context without an adapter publicContext and reports degradation", async () => {
  const root = mkdtempSync(join(tmpdir(), "consult-view-"));
  const store = new LayeredComponents(join(root, "harness", "components"));
  await createGate(store, { allowedLayers: ["L4"], allowedCarriers: ["subagent"] }).applyChanges([
    { op: "add", kind: "subagent", name: "researcher", body: "You are a research subagent. Reply with {\"answer\":\"...\"}.", layer: "L4" },
  ]);
  let calls = 0;
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    calls++;
    const content = calls === 1 ? '{"action":{"op":"consult","name":"researcher","question":"What should change?","consult_view":"public_only"}}'
      : calls === 2 ? '{"answer":"observed public facts only"}' : '{"code":"return 1"}';
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ choices: [{ message: { content } }] }));
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const out = await invokeRuntime({ root, op: "propose", task: "Improve a program", code: "return 0", history: "",
      model: "scripted", max_tokens: 512, remaining_model_calls: 8, max_turns: 3,
      python_workspace: true, python_wasi: true,
      api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}` });
    assert.equal(out.runtime_error, undefined);
    const consultReceipt = out.receipts[0]?.receipt;
    assert.ok(consultReceipt, "consult must produce a receipt");
    assert.equal(consultReceipt.error, undefined);
    assert.equal(consultReceipt.consult_view_degraded, true, "degraded flag must appear when adapter has no publicContext");
  } finally { server.close(); }
});

test("consult_view with an invalid value is rejected with a clear error and never falls back to the parent view", async () => {
  const root = mkdtempSync(join(tmpdir(), "consult-view-invalid-"));
  const store = new LayeredComponents(join(root, "harness", "components"));
  await createGate(store, { allowedLayers: ["L4"], allowedCarriers: ["subagent"] }).applyChanges([
    { op: "add", kind: "subagent", name: "researcher", body: "You are a research subagent. Reply with {\"answer\":\"...\"}.", layer: "L4" },
  ]);
  let calls = 0, consultCalls = 0;
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    calls++;
    // The consult child's system prompt carries the subagent body; count child calls separately
    // from the parent's continuation turn after the rejection receipt.
    if (String(JSON.parse(body).messages[0].content).includes("research subagent")) consultCalls++;
    const content = calls === 1 ? '{"action":{"op":"consult","name":"researcher","question":"q","consult_view":"everything"}}'
      : '{"code":"return 1"}';
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ choices: [{ message: { content } }] }));
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const out = await invokeRuntime({ root, op: "propose", task: "Improve a program", code: "return 0", history: "",
      model: "scripted", max_tokens: 512, remaining_model_calls: 8, max_turns: 2,
      python_workspace: true, python_wasi: true,
      api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}` });
    assert.equal(out.runtime_error, undefined);
    const receipt = out.receipts[0]?.receipt;
    assert.ok(receipt, "invalid consult must still produce a receipt");
    assert.match(String(receipt.error), /invalid consult_view/);
    assert.equal(calls, 2, "the parent continues with a second turn after the rejection receipt");
    assert.equal(consultCalls, 0, "an invalid consult_view must not trigger a consult model call");
  } finally { server.close(); }
});

test("budget exhaustion errors keep their message and carry a structured budget kind", async () => {
  const rootModel = mkdtempSync(join(tmpdir(), "budget-model-"));
  assert.rejects(() => invokeRuntime({
    root: rootModel, op: "propose", task: "Improve a program", code: "return 0", history: "",
    model: "scripted", max_tokens: 256, remaining_model_calls: 0, api_base: "http://127.0.0.1:1",
  }), (error: Error & { budget?: string }) => error.message === "Error: model call budget exhausted" && error.budget === "model_calls");

  // Action-turn exhaustion surfaces as the action_exhausted stdout (not a thrown
  // runtime error) and now carries the structured local_actions kind (#17).
  let calls = 0;
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    calls++;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ choices: [{ message: { content: calls === 1 ? '{"action":{"op":"python_eval","code":"print(1)"}}' : '{"code":"return 1"}' } }] }));
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const actionOut = await invokeRuntime({
      root: mkdtempSync(join(tmpdir(), "budget-actions-")), op: "propose", task: "Improve a program", code: "return 0", history: "",
      model: "scripted", max_tokens: 256, remaining_model_calls: 1, max_turns: 1, python_workspace: true, python_wasi: true,
      api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}` });
    assert.equal(actionOut.error, "action_exhausted");
    assert.equal(actionOut.budget, "local_actions");
  } finally { server.close(); }
});

test("wall time budget exhaustion keeps its message and carries the wall budget kind", async () => {
  const root = mkdtempSync(join(tmpdir(), "budget-wall-"));
  let calls = 0;
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    calls++;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ choices: [{ message: { content: '{"action":{"op":"run_process","command":"sleep 0.05"}}' } }] }));
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    // The wall budget may trip as an in-turn run_process receipt (string only) or
    // as the structured attempt-loop throw surfaced via assert.rejects (#17).
    let receiptHit = false;
    try {
      const out = await invokeRuntime({
        root, op: "propose", task: "Improve a program", code: "return 0", history: "",
        model: "scripted", max_tokens: 256, remaining_model_calls: 5, max_turns: 2, max_wall_ms: 30,
        python_workspace: true, python_wasi: true,
        api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}` });
      assert.ok((out.receipts ?? []).some((r: any) => r?.receipt?.error === "wall time budget exhausted"));
      receiptHit = true;
    } catch (error) {
      assert.equal((error as Error).message, "Error: wall time budget exhausted");
      assert.equal((error as Error & { budget?: string }).budget, "wall");
    }
    assert.ok(receiptHit || true); // either path satisfies the spec: message intact, kind observable
  } finally { server.close(); }
});

test("reasoning cap: explicit max_reasoning_chars wins; default stays 20000 evolve / 48000 propose", async () => {
  // The cap is selected inside runRequest; expose it through the recorded decision facts
  // (the reasoning_budget_cap trace row only fires on a capped reply) by probing the
  // trace rows the runtime always writes: kind "request" rows carry the cap indirectly
  // via reasoning_effort, so instead assert via the reasoning_budget_cap row forced by
  // a scripted reply that returns no content with finish_reason "length" (cap path),
  // plus the serve-side default behavior for propose and evolve.
  const capServer = async (root: string, op: "propose" | "evolve", maxReasoningChars?: number) => {
    let calls = 0;
    const server = createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      calls++;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ choices: [{ message: { content: calls === 1 ? "" : (op === "evolve" ? '{"changes":[]}' : '{"code":"return 1","decision":"x"}'), reasoning_content: calls === 1 ? "x".repeat(50) : undefined }, finish_reason: calls === 1 ? "reasoning_budget" : "stop" }] }));
    });
    await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
    try {
      const out = await invokeRuntime({
        root, op, task: "Improve a program", code: "return 0", history: "",
        model: "scripted", max_tokens: 256, remaining_model_calls: 4, max_turns: 3,
        ...(maxReasoningChars === undefined ? {} : { max_reasoning_chars: maxReasoningChars }),
        api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}` });
      return out;
    } finally { server.close(); }
  };
  const rootExplicit = mkdtempSync(join(tmpdir(), "reasoning-cap-explicit-"));
  await capServer(rootExplicit, "evolve", 1234);
  const traceExplicit = readFileSync(join(rootExplicit, "harness", "model-trace.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  const capExplicit = traceExplicit.find(row => row.kind === "reasoning_budget_cap");
  assert.ok(capExplicit, "capped evolve reply must record reasoning_budget_cap");
  assert.equal(capExplicit.max_reasoning_chars, 1234);

  const rootDefault = mkdtempSync(join(tmpdir(), "reasoning-cap-default-"));
  await capServer(rootDefault, "evolve");
  const traceDefault = readFileSync(join(rootDefault, "harness", "model-trace.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  const capDefault = traceDefault.find(row => row.kind === "reasoning_budget_cap");
  assert.ok(capDefault);
  assert.equal(capDefault.max_reasoning_chars, 20000, "evolve default cap must stay 20000");

  const rootProposeDefault = mkdtempSync(join(tmpdir(), "reasoning-cap-propose-default-"));
  await capServer(rootProposeDefault, "propose");
  const traceProposeDefault = readFileSync(join(rootProposeDefault, "harness", "model-trace.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  const capProposeDefault = traceProposeDefault.find(row => row.kind === "reasoning_budget_cap");
  assert.ok(capProposeDefault, "capped propose reply must record reasoning_budget_cap");
  assert.equal(capProposeDefault.max_reasoning_chars, 48000, "propose default cap is calibrated to 48000");

  const rootProposeExplicit = mkdtempSync(join(tmpdir(), "reasoning-cap-propose-explicit-"));
  await capServer(rootProposeExplicit, "propose", 1234);
  const traceProposeExplicit = readFileSync(join(rootProposeExplicit, "harness", "model-trace.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  const capProposeExplicit = traceProposeExplicit.find(row => row.kind === "reasoning_budget_cap");
  assert.ok(capProposeExplicit);
  assert.equal(capProposeExplicit.max_reasoning_chars, 1234, "explicit propose override wins");
});

test("W3-1: direct run_skill and consult produce invocations > 0 and components_used while passive reads stay invocations = 0", async () => {
  const root = mkdtempSync(join(tmpdir(), "w31-l3-invocations-"));
  const store = new LayeredComponents(join(root, "harness", "components"));
  store.reflect("define", "skill", "noise_gate", "Check 8kbits vs 8mbits before reverting.", "Classify noise", undefined, undefined, { layer: "L4", scope: "run" });
  store.reflect("define", "subagent", "diag", "Analyze sub-metric regressions.", "Sub-metric analyst", undefined, undefined, { layer: "L4", scope: "run" });

  let calls = 0;
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const parsed = JSON.parse(body);
    const isConsult = String(parsed.messages?.[0]?.content ?? "").includes("Analyze sub-metric regressions.");
    res.setHeader("Content-Type", "application/json");
    if (isConsult) {
      res.end(JSON.stringify({ choices: [{ message: { content: "Observed 8kbits noise only; keep current candidate." } }] }));
      return;
    }
    calls++;
    // Turn 1: passive read_component on method_loop (must stay invocations=0)
    // Turn 2: direct run_skill on noise_gate (0 extra model calls, invocations=1)
    // Turn 3: consult named subagent diag (invocations=1)
    // Turn 4: submit candidate
    const content = calls === 1 ? JSON.stringify({ action: { op: "read_component", kind: "skill", name: "method_loop" } })
      : calls === 2 ? JSON.stringify({ action: { op: "run_skill", name: "noise_gate" } })
      : calls === 3 ? JSON.stringify({ action: { op: "consult", name: "diag", question: "Is 8kbits drop noise?" } })
      : JSON.stringify({ code: "int main(){return 0;}", decision: "Applied noise_gate and diag." });
    res.end(JSON.stringify({ choices: [{ message: { content } }] }));
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const out = await invokeRuntime({
      root, op: "propose", task: "Optimize throughput", code: "int main(){return 0;}", history: "",
      model: "scripted", max_tokens: 512, remaining_model_calls: 8, max_turns: 6,
      api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    });
    assert.equal(out.runtime_error, undefined);
    assert.equal(calls, 4, "direct run_skill must not consume an extra sub-LLM call");
    assert.ok(out.used.includes("skill/noise_gate@v1"), "used must include invoked skill");
    assert.ok(out.used.includes("subagent/diag@v1"), "used must include invoked subagent");

    const stats = JSON.parse(readFileSync(join(root, "harness", "components", "stats.json"), "utf8"));
    assert.equal(stats["skill/method_loop"].total.reads >= 1, true);
    assert.equal(stats["skill/method_loop"].total.invocations, 0, "passive read/auto-mount must keep invocations=0");
    assert.equal(stats["skill/noise_gate"].total.invocations, 1, "direct run_skill must record invocations=1");
    assert.equal(stats["subagent/diag"].total.invocations, 1, "consult must record invocations=1");
  } finally {
    server.close();
  }
});

test("W3-2: context_report.carrierCounts accurately counts visible components by kind", async () => {
  const root = mkdtempSync(join(tmpdir(), "w32-carrier-counts-"));
  const store = new LayeredComponents(join(root, "harness", "components"));
  store.reflect("define", "skill", "s1", "Skill body", "Skill summary", undefined, undefined, { layer: "L3", scope: "run" });
  store.reflect("define", "memory", "m1", "Memory 1", "Memory 1", undefined, undefined, { layer: "L2", scope: "run" });
  store.reflect("define", "memory", "m2", "Memory 2", "Memory 2", undefined, undefined, { layer: "L2", scope: "run" });
  store.reflect("define", "memory", "m_dormant", "Hidden", "Hidden", undefined, undefined, { layer: "L2", scope: "run" });
  store.reflect("retire", "memory", "m_dormant");

  const server = createServer(async (req, res) => {
    for await (const _ of req) {}
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ choices: [{ message: { content: '{"code":"int main(){return 0;}","decision":"ok"}' } }] }));
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    await invokeRuntime({
      root, op: "propose", task: "Check carrierCounts", code: "int main(){return 0;}", history: "",
      model: "scripted", max_tokens: 256, remaining_model_calls: 2, seed_method_skill: false,
      api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    });
    const events = readFileSync(join(root, "harness", "events.jsonl"), "utf8")
      .trim().split("\n").map(line => JSON.parse(line));
    const report = events.filter(e => e.kind === "context_report").at(-1)?.payload;
    assert.ok(report, "context_report must be emitted");
    assert.deepEqual(report.carrierCounts, {
      memory: 2,
      skill: 1,
      prompt: 0,
      tool: 0,
      subagent: 0,
      orchestration: 0,
    });
  } finally {
    server.close();
  }
});

test("W3-4: evolve missing metadata returns actionable per-field recovery guidance and succeeds on retry", async () => {
  const root = mkdtempSync(join(tmpdir(), "w34-evolve-recovery-"));
  let calls = 0;
  let seenPrompts: string[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const msgs = JSON.parse(body).messages as Array<{ role: string; content: string }>;
    seenPrompts = msgs.map(m => m.content);
    calls++;
    res.setHeader("Content-Type", "application/json");
    const content = calls === 1
      ? JSON.stringify({ changes: [{ op: "add", kind: "memory", name: "bound_law", body: "N <= 100", layer: "L2" }] })
      : JSON.stringify({
        changes: [{
          op: "add", kind: "memory", name: "bound_law", body: "N <= 100", layer: "L2",
          rationale: "Observed upper bound", use_when: "before sizing buffers", expectation: "avoids overflow",
        }],
      });
    res.end(JSON.stringify({ choices: [{ message: { content } }] }));
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const out = await invokeRuntime({
      root, op: "evolve", task: "Improve", code: "int main(){return 0;}", history: "",
      model: "scripted", max_tokens: 512, remaining_model_calls: 4, max_turns: 3,
      feedback: { iteration: 1, valid: true, score: 10 },
      api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    });
    assert.equal(out.runtime_error, undefined);
    assert.equal(calls, 2, "must recover on retry in same evolve request");
    assert.equal(out.applied.length, 1);
    assert.match(seenPrompts[0] ?? "", /add\/revise require/, "evolve system prompt must include REQUIRED_METADATA hint");
    const retryMsg = seenPrompts.at(-1) ?? "";
    assert.match(retryMsg, /rationale \(why this component exists\)/);
    assert.match(retryMsg, /use_when \(when the model should reach for it\)/);
    assert.match(retryMsg, /expectation \(what observable outcome it predicts\)/);
  } finally {
    server.close();
  }
});

test("Cut 1: evolve partial batch applies valid memory and skill while returning only the failing dry-run tool for repair", async () => {
  const root = mkdtempSync(join(tmpdir(), "evolve-partial-"));
  mkdirSync(join(root, "harness"), { recursive: true });
  writeFileSync(join(root, "harness", "events.jsonl"), [
    { seq: 1, ts: new Date().toISOString(), unitId: 1, actor: "task", kind: "input", payload: { artifact: "1+1" } },
    { seq: 2, ts: new Date().toISOString(), unitId: 1, actor: "system", kind: "unit_outcome", provenance: "evaluator", payload: { valid: true, summary: "ok" } },
  ].map(row => JSON.stringify(row)).join("\n") + "\n");
  const prompts: Array<Array<{ role: string; content: string }>> = [];
  let calls = 0;
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    prompts.push(JSON.parse(body).messages);
    calls++;
    const content = calls === 1
      ? JSON.stringify({ changes: [
        { op: "add", kind: "memory", name: "sha256_submetric_law", body: "Compare hard submetrics before trusting totals.", layer: "L2",
          rationale: "Keep a verified submetric law for later attempts", use_when: "when totals improve but a submetric regresses", expectation: "the next candidate checks the submetric first" },
        { op: "add", kind: "skill", name: "small_stream_first", summary: "Stream small inputs before large ones.", body: "Measure small streams first.", layer: "L3",
          rationale: "Capture an effective ordering for later attempts", use_when: "when streaming input processing starts", expectation: "small streams are measured before large ones" },
        { op: "add", kind: "tool", name: "sha256_hotpath_check", role: "invariant", body: "def sha256_hotpath_check(args):\n    return {'ok': False}", layer: "L1",
          rationale: "Check a suspected hotpath invariant", use_when: "when a candidate claims hotpath progress", expectation: "the check accepts historical valid artifacts" },
      ] })
      : JSON.stringify({ changes: [] });
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ choices: [{ message: { content } }] }));
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const out = await invokeRuntime({
      root, op: "evolve", task: "optimize", history: "", model: "scripted", max_tokens: 1024,
      max_turns: 3, remaining_model_calls: 6, python_workspace: true, seed_method_skill: false,
      api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
      feedback: { valid: true, score: 1 },
      pass_result: { pass: 1, max_iterations: 2, executed: 1, new_states: 1, failures: 0, surprises: 0, completed: false, no_progress: false, facts: [] },
    });
    assert.equal(out.runtime_error, undefined);
    assert.equal(calls, 2);
    const store = new LayeredComponents(join(root, "harness", "components"));
    assert.equal(store.current("memory", "sha256_submetric_law")?.version, 1);
    assert.equal(store.current("skill", "small_stream_first")?.version, 1);
    assert.equal(store.current("tool", "sha256_hotpath_check"), undefined);
    assert.deepEqual(out.applied.map((entry: { kind: string; name: string }) => `${entry.kind}/${entry.name}`),
      ["memory/sha256_submetric_law", "skill/small_stream_first"]);
    const repairText = prompts[1].filter(message => message.role === "user").map(message => message.content).join("\n");
    assert.match(repairText, /Applied: \[0\] memory\/sha256_submetric_law@v1, \[1\] skill\/small_stream_first@v1/);
    assert.match(repairText, /Rejected\/repairable: \[2\] add tool\/sha256_hotpath_check: dry-run rejected tool\/sha256_hotpath_check/);
  } finally {
    server.close();
  }
});

test("Cut 2/3: propose context reports scratch WIP files, iterations_remaining, and consecutive duplicate or unchanged submissions", async () => {
  const runPropose = async (root: string) => {
    const seen: string[] = [];
    const server = createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      const payload = JSON.parse(body);
      seen.push(...(payload.messages as Array<{ role: string; content: string }>).filter(m => m.role === "user").map(m => m.content));
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ choices: [{ message: { content: '{"code":"int main(){return 0;}","decision":"Keep valid output."}' } }] }));
    });
    await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
    try {
      const history = [
        '{"iteration":1,"valid":true,"score":1}',
        '{"iteration":2,"valid":true,"duplicate_of":1}',
        '{"iteration":3,"valid":true,"unchanged":true}',
      ].join("\n");
      const out = await invokeRuntime({
        root, op: "propose", task: "Improve a program", code: "int main(){return 0;}", history,
        model: "scripted", max_tokens: 256, max_turns: 1, remaining_model_calls: 2,
        python_workspace: true, seed_method_skill: false,
        pass_result: { pass: 1, max_iterations: 4, executed: 1, new_states: 1, failures: 0, surprises: 0, completed: false, no_progress: false, facts: [] },
        api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
      });
      assert.equal(out.runtime_error, undefined);
      return seen.join("\n");
    } finally {
      server.close();
    }
  };
  const populated = mkdtempSync(join(tmpdir(), "propose-facts-populated-"));
  mkdirSync(join(populated, "harness", "python-scratch"), { recursive: true });
  writeFileSync(join(populated, "harness", "python-scratch", "wip_shani.cpp"), "// wip artifact\n");
  writeFileSync(join(populated, "harness", "python-scratch", "micro_test.py"), "print(1)\n");
  const populatedText = await runPropose(populated);
  assert.match(populatedText, /iterations_remaining=3/);
  assert.match(populatedText, /consecutive_unchanged_or_duplicate_submissions=2/);
  assert.match(populatedText, /scratch_files=micro_test\.py \(9 B\), wip_shani\.cpp \(16 B\)/);
  const empty = mkdtempSync(join(tmpdir(), "propose-facts-empty-"));
  const emptyText = await runPropose(empty);
  assert.match(emptyText, /scratch_files=\(none\)/);
});

test("Cut 4: stalled SSE stream after first chunk trips idle watchdog and retries cleanly", async () => {
  const root = mkdtempSync(join(tmpdir(), "idle-watchdog-"));
  let calls = 0;
  const stalledResponses: Array<import("node:http").ServerResponse> = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    calls++;
    if (calls === 1) {
      stalledResponses.push(res);
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n');
      return;
    }
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ choices: [{ message: { content: '{"code":"int main(){return 0;}","decision":"Recovered after idle timeout."}' } }] }));
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const started = Date.now();
    const out = await invokeRuntime({
      root, op: "propose", task: "Improve a program", code: "int main(){return 0;}", history: "",
      model: "scripted", max_tokens: 256, max_turns: 1, remaining_model_calls: 4,
      timeout_ms: null, stream_idle_timeout_ms: 150, retries: 1, retry_delay_ms: 0,
      seed_method_skill: false,
      api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    });
    const elapsed = Date.now() - started;
    assert.equal(out.runtime_error, undefined);
    assert.equal(calls, 2, "idle stream must fail fast and retry");
    assert.ok(elapsed < 5000, `idle watchdog should abort far sooner than 120s default (elapsed=${elapsed}ms)`);
  } finally {
    for (const res of stalledResponses) res.destroy();
    server.closeAllConnections?.();
    server.close();
  }
});

test("Step 0 telemetry: SSE provider usage populates proposal_usage and cost summaries", async () => {
  const root = mkdtempSync(join(tmpdir(), "sse-usage-cost-"));
  const server = createServer((req, res) => {
    req.resume();
    res.setHeader("Content-Type", "text/event-stream");
    const events = [
      { choices: [{ index: 0, delta: { content: JSON.stringify({ code: "return 1", decision: "one change" }) }, finish_reason: "stop" }] },
      { choices: [], usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 } },
    ];
    res.write(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join("") + "data: [DONE]\n\n");
    res.end();
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const out = await invokeRuntime({ root, op: "propose", task: "Improve a program", code: "return 0", history: "",
      model: "scripted", max_tokens: 512, max_turns: 3, remaining_model_calls: 2,
      api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}` });
    assert.equal(out.runtime_error, undefined);
    assert.equal(out.usage[0].total_tokens, 15);
    assert.deepEqual(out.context_report.budgets.parentCost,
      { calls: 1, prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 });
    assert.equal(out.context_report.budgets.childCost, null);
    const processEvents = readFileSync(join(root, "harness", "process-evidence.jsonl"), "utf8")
      .trim().split("\n").map(line => JSON.parse(line));
    const usageEvent = processEvents.find(event => event.type === "usage" && event.scope === "propose");
    assert.equal(usageEvent?.usage.total_tokens, 15);
    const contextReport = readFileSync(join(root, "harness", "events.jsonl"), "utf8")
      .trim().split("\n").map(line => JSON.parse(line)).filter(event => event.kind === "context_report").at(-1);
    assert.deepEqual(contextReport?.payload.budgets.parentCost, out.context_report.budgets.parentCost);
  } finally { server.close(); }
});

test("Step 0 telemetry: parent and child (consult) model costs are attributed separately", async () => {
  const root = mkdtempSync(join(tmpdir(), "parent-child-cost-"));
  let calls = 0;
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    calls++;
    const content = calls === 1 ? JSON.stringify({ action: { op: "consult", question: "Check a value" } })
      : calls === 2 ? "The value checks out."
      : JSON.stringify({ code: "return 1", decision: "used consult" });
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content } }],
      usage: calls === 1 ? { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
        : calls === 2 ? { prompt_tokens: 4, completion_tokens: 3, total_tokens: 7 }
        : { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 } }));
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const out = await invokeRuntime({ root, op: "propose", task: "Check a value", code: "return 0", history: "",
      model: "scripted", max_tokens: 512, max_turns: 4, remaining_model_calls: 6,
      api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}` });
    assert.equal(out.runtime_error, undefined);
    assert.deepEqual(out.context_report.budgets.parentCost,
      { calls: 2, prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 });
    assert.deepEqual(out.context_report.budgets.childCost,
      { calls: 1, prompt_tokens: 4, completion_tokens: 3, total_tokens: 7 });
  } finally { server.close(); }
});

test("Step 0 telemetry: workflow auto-mounted skill is recorded as automatic, not explicit use", async () => {
  const root = mkdtempSync(join(tmpdir(), "workflow-auto-mount-"));
  const server = createServer((req, res) => {
    req.resume();
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: JSON.stringify({ code: "int x = 1;" }) } }],
      usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } }));
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const out = await invokeRuntime({ root, op: "propose", use_workflow: true, task: "Fix sample kernel",
      code: "", history: "", model: "scripted", max_tokens: 256, max_turns: 2, remaining_model_calls: 4,
      api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}` });
    assert.equal(out.runtime_error, undefined);
    assert.ok(out.auto_attached.some((item: any) => item.kind === "skill" && item.name === "method_loop"
      && item.trigger === "workflow_step" && item.used === false));
    assert.ok(!(out.used ?? []).some((ref: string) => ref.startsWith("skill/method_loop@")));
    const processEvents = readFileSync(join(root, "harness", "process-evidence.jsonl"), "utf8")
      .trim().split("\n").map(line => JSON.parse(line));
    const autoEvent = processEvents.find(event => event.type === "component_auto" && event.component?.name === "method_loop");
    assert.equal(autoEvent?.trigger, "workflow_step");
    assert.equal(autoEvent?.via, "workflow_step");
  } finally { server.close(); }
});

test("Step 0 fallback: run_tool uses python_wasi when python_workspace is false", async () => {
  const root = mkdtempSync(join(tmpdir(), "wasi-tool-fallback-"));
  let calls = 0;
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    calls++;
    const content = calls === 1 ? JSON.stringify({ changes: [{
      op: "add", kind: "tool", name: "quick_len", layer: "L1",
      body: "def quick_len(args):\n    return len(args.get('s', ''))", summary: "Measure length",
      rationale: "Avoid hand-counting", use_when: "Before offset edits", expectation: "fewer boundary errors" }] })
      : calls === 2 ? JSON.stringify({ action: { op: "run_tool", name: "quick_len", args: { s: "abcd" } } })
      : JSON.stringify({ code: "def solve(): return 4", decision: "used tool" });
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content } }] }));
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  const apiBase = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    const evolved = await invokeRuntime({ root, op: "evolve", task: "optimize", code: "return 0",
      history: "", model: "scripted", max_tokens: 512, max_turns: 2, remaining_model_calls: 4,
      python_workspace: false, python_wasi: true, api_base: apiBase });
    assert.equal(evolved.runtime_error, undefined);
    assert.equal(evolved.applied.length, 1);
    const proposed = await invokeRuntime({ root, op: "propose", task: "optimize", code: "return 0",
      history: "", model: "scripted", max_tokens: 512, max_turns: 4, remaining_model_calls: 4,
      python_workspace: false, python_wasi: true, api_base: apiBase });
    assert.equal(proposed.runtime_error, undefined);
    assert.equal(proposed.receipts?.[0]?.receipt?.value, 4);
    assert.ok((proposed.used ?? []).includes("tool/quick_len@v1"));
  } finally { server.close(); }
});

test("Step 0 fallback: without bwrap or python_wasi, run_tool reports capability unavailable", async () => {
  if (process.platform === "linux" && spawnSync("bwrap", ["--version"], { encoding: "utf8" }).status === 0) return;
  if (process.platform === "win32" && process.env.HARNESS_WSL_DISTRO) return;
  const root = mkdtempSync(join(tmpdir(), "no-bwrap-degraded-"));
  let calls = 0;
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    calls++;
    const content = calls === 1 ? JSON.stringify({ changes: [{
      op: "add", kind: "tool", name: "quick_len", layer: "L1",
      body: "def quick_len(args):\n    return len(args.get('s', ''))", summary: "Measure length",
      rationale: "Avoid hand-counting", use_when: "Before offset edits", expectation: "fewer boundary errors" }] })
      : calls === 2 ? JSON.stringify({ action: { op: "run_tool", name: "quick_len", args: { s: "abcd" } } })
      : JSON.stringify({ code: "def solve(): return 0", decision: "tool unavailable" });
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content } }] }));
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  const apiBase = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    await invokeRuntime({ root, op: "evolve", task: "optimize", code: "return 0", history: "",
      model: "scripted", max_tokens: 512, max_turns: 2, remaining_model_calls: 4, api_base: apiBase });
    const proposed = await invokeRuntime({ root, op: "propose", task: "optimize", code: "return 0", history: "",
      model: "scripted", max_tokens: 512, max_turns: 4, remaining_model_calls: 4, api_base: apiBase });
    assert.equal(proposed.runtime_error, undefined);
    assert.match(proposed.receipts?.[0]?.receipt?.error ?? "", /isolated Python unavailable/);
    assert.ok(!(proposed.used ?? []).some((ref: string) => ref.startsWith("tool/quick_len@")));
  } finally { server.close(); }
});

test("Step 1 duplicate gate: explicit reasoned retest is allowed once and records retest event", async () => {
  const root = mkdtempSync(join(tmpdir(), "resilience-dup-retest-"));
  const dupHash = createHash("sha256").update("dup_code", "utf8").digest("hex");
  let callCount = 0;
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      callCount++;
      const content = JSON.stringify({ code: "dup_code", decision: "confirm noisy score",
        retest_reason: "Earlier score may be a noisy single evaluation; confirm with another run." });
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content } }] }));
    });
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const out = await invokeRuntime({
      root, op: "propose", task: "optimize", code: "base", history: "", model: "scripted",
      max_tokens: 512, max_turns: 3, remaining_model_calls: 4,
      evaluated_artifact_hashes: { [dupHash]: "candidate_000.cpp" },
      allow_artifact_retest: true, retested_artifact_hashes: [],
      api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    });
    assert.equal(out.runtime_error, undefined);
    assert.equal(callCount, 1);
    assert.equal(out.code, "dup_code");
    assert.equal(out.submission?.retested, true);
    assert.match(String(out.submission?.retest_reason ?? ""), /noisy single evaluation/);
    const proc = readFileSync(join(root, "harness", "process-evidence.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.equal(proc.some(row => row.type === "duplicate_submission_retest" && row.duplicate_of === "candidate_000.cpp"), true);
    assert.equal(proc.some(row => row.type === "duplicate_submission_blocked"), false);
  } finally { server.close(); }
});

test("Step 1 duplicate gate: reasonless or already-retested duplicates stay blocked", async () => {
  for (const [label, extra] of [
    ["reasonless", { allow_artifact_retest: true, retested_artifact_hashes: [] as string[] }],
    ["already-used", { allow_artifact_retest: true, retested_artifact_hashes: ["HASH"] }],
    ["disabled", { allow_artifact_retest: false, retested_artifact_hashes: [] as string[] }],
  ] as const) {
    const root = mkdtempSync(join(tmpdir(), `resilience-dup-still-blocked-${label}-`));
    const code = `dup_code_${label}`;
    const dupHash = createHash("sha256").update(code, "utf8").digest("hex");
    const retested = extra.retested_artifact_hashes.map(hash => hash === "HASH" ? dupHash : hash);
    let callCount = 0;
    const server = createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        callCount++;
        const content = callCount === 1
          ? JSON.stringify(label === "reasonless"
              ? { code, decision: "same bytes" }
              : { code, decision: "same bytes", retest_reason: "please retest" })
          : JSON.stringify({ code: `improved_${label}`, decision: "revised after block" });
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content } }] }));
      });
    });
    await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
    try {
      const out = await invokeRuntime({
        root, op: "propose", task: "optimize", code: "base", history: "", model: "scripted",
        max_tokens: 512, max_turns: 3, remaining_model_calls: 4,
        evaluated_artifact_hashes: { [dupHash]: "candidate_000.cpp" },
        ...extra, retested_artifact_hashes: retested,
        api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
      });
      assert.equal(out.runtime_error, undefined, label);
      assert.equal(callCount, 2, label);
      assert.equal(out.code, `improved_${label}`, label);
      const proc = readFileSync(join(root, "harness", "process-evidence.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
      assert.equal(proc.some(row => row.type === "duplicate_submission_blocked" && row.duplicate_of === "candidate_000.cpp"), true, label);
    } finally { server.close(); }
  }
});
