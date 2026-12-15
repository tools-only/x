import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { createInterface } from "node:readline";
import { join, resolve } from "node:path";
import test from "node:test";
import {
  LayeredComponents,
  EvolutionGate,
  DEFAULT_WORKFLOW_V0,
} from "../packages/cognitive-harness/src/index.ts";
import { resolveReview } from "../packages/cognitive-harness/src/kernel/host_serve.ts";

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

function invokeRuntime(payload: Record<string, unknown>) {
  return new Promise<any>((done, fail) => {
    const child = spawn(process.execPath, ["--experimental-transform-types", resolve("integrations/frontier_engineering/runtime.ts")]);
    let stdout = "", stderr = "";
    child.stdout.setEncoding("utf8").on("data", chunk => stdout += chunk);
    child.stderr.setEncoding("utf8").on("data", chunk => stderr += chunk);
    child.on("error", fail);
    child.on("close", code => code === 0 ? done(JSON.parse(stdout)) : fail(Error(stderr || stdout)));
    child.stdin.end(JSON.stringify(payload));
  });
}

function scriptedServer(responses: Array<Record<string, unknown> | string>, options?: { actionOnTurn?: number }) {
  const seen: Array<Array<{ role: string; content: string }>> = [];
  const canned = options?.actionOnTurn;
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    seen.push(JSON.parse(body).messages);
    // An evolve turn where the parent offers read_process_evidence and the model
    // answers with an action object produces output.action (action_exhausted path).
    // Only that test opts in: evidence-offering prompts also occur in normal turns.
    const last = JSON.stringify(seen.at(-1));
    const wantsAction = canned !== undefined && seen.length - 1 >= canned;
    const reply = wantsAction
      ? { action: { op: "read_process_evidence", source: "process", offset: 0, limit: 1 } }
      : responses[Math.min(seen.length - 1, responses.length - 1)]!;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ choices: [{ message: { content: typeof reply === "string" ? reply : JSON.stringify(reply) } }] }));
  });
  return { server, seen };
}

// ---------------------------------------------------------------------------
// 0. resolveReview arbitration rules (direct unit tests)
// ---------------------------------------------------------------------------

test("resolveReview: terminal intent wins outright and resets the schedule", () => {
  const schedule = resolveReview([
    { source: "periodic", scheduled: true, due: true, matched_events: ["invalid"], maxRounds: 3, unitId: 4, priority: 10 },
    { source: "action_exhausted", scheduled: false, due: false, matched_events: [], maxRounds: 0, unitId: 4, terminal: true },
  ]);
  assert.deepEqual(schedule, { scheduled: false, due: false, source: "action_exhausted", matched_events: [], maxRounds: 0 });
});

test("resolveReview: higher priority wins outright without merging", () => {
  const schedule = resolveReview([
    { source: "periodic", scheduled: false, due: false, matched_events: [], maxRounds: 0, unitId: 2, priority: 10 },
    { source: "workflow:solveStep", scheduled: true, due: true, matched_events: ["agent_request"], maxRounds: 5, unitId: 2, priority: 20 },
  ]);
  assert.deepEqual(schedule, { scheduled: true, due: true, source: "workflow:solveStep", matched_events: ["agent_request"], maxRounds: 5 });
});

test("resolveReview: equal priorities merge any/any/union/max with first-listed source", () => {
  const schedule = resolveReview([
    { source: "periodic", scheduled: false, due: true, matched_events: ["invalid"], maxRounds: 1, unitId: 3, priority: 5 },
    { source: "workflow:default@v0", scheduled: true, due: false, matched_events: ["invalid", "no_progress"], maxRounds: 4, unitId: 3, priority: 5 },
  ]);
  assert.deepEqual(schedule, { scheduled: true, due: true, source: "periodic", matched_events: ["invalid", "no_progress"], maxRounds: 4 });
});

test("resolveReview: duplicate (source, unitId) pairs are dropped, first kept", () => {
  const schedule = resolveReview([
    { source: "periodic", scheduled: false, due: false, matched_events: [], maxRounds: 9, unitId: 2, priority: 1 },
    { source: "periodic", scheduled: true, due: true, matched_events: ["late"], maxRounds: 1, unitId: 2, priority: 1 },
    { source: "events", scheduled: true, due: true, matched_events: [], maxRounds: 1, unitId: 2, priority: 0 },
  ]);
  assert.deepEqual(schedule, { scheduled: false, due: false, source: "periodic", matched_events: [], maxRounds: 9 });
});

// ---------------------------------------------------------------------------
// e2e fixtures (scripted provider against integrations/frontier runtime)
// ---------------------------------------------------------------------------

test("a workflow afterSettle trigger cannot force a review onto a cycle the cadence did not claim", async () => {
  const root = mkdtempSync(join(tmpdir(), "review-no-overwrite-"));
  const store = new LayeredComponents(join(root, "harness", "components"));
  const gate = createGate(store, { allowedLayers: ["L4", "L5"], allowedCarriers: ["subagent", "orchestration"] });
  await gate.applyChanges([
    { op: "add", kind: "subagent", name: "reviewer", body: "Review objective evidence.", layer: "L4" },
    { op: "add", kind: "orchestration", name: "workflow", body: DEFAULT_WORKFLOW_V0, layer: "L5" },
  ]);
  const { server, seen } = scriptedServer(["Two explanations: input error or stale assumption. Test one input independently.", { changes: [] }]);
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const base = { root, task: "Find a better candidate", model: "scripted", max_tokens: 256,
      remaining_model_calls: 4, api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}` };
    // Cadence: on_events restricted to budget_low, so an invalid settle matches nothing
    // and stays unscheduled; the default workflow's afterSettle still fires on invalid.
    const settled = await invokeRuntime({ ...base, op: "settle",
      default_evolution: { mode: "on_events", everyNUnits: 0, onEvents: ["budget_low"], maxRounds: 1 },
      pass_result: { pass: 1, max_iterations: 2, executed: 1, new_states: 0, failures: 1, surprises: 0, completed: false, no_progress: true, facts: ["invalid input"] },
      feedback: { valid: false, validation_diagnostic: "invalid input" } });
    assert.equal(settled.runtime_error, undefined);
    assert.ok(settled.review_schedule, "settle must return its scheduling decision");
    assert.equal(settled.review_schedule.scheduled, false, "workflow trigger must not force a review onto a non-due cycle");
    assert.equal(settled.review_schedule.source, "workflow:workflow@v1");
    assert.equal(settled.review_schedule.due, true);
    // The evolve op may still run; only the schedule write is cadence-aware.
    const evolved = await invokeRuntime({ ...base, op: "evolve",
      default_evolution: { mode: "on_events", everyNUnits: 0, onEvents: ["budget_low"], maxRounds: 1 },
      pass_result: { pass: 1, max_iterations: 2, executed: 1, new_states: 0, failures: 1, surprises: 0, completed: false, no_progress: true, facts: ["invalid input"] },
      feedback: { valid: false, validation_diagnostic: "invalid input" } });
    assert.equal(evolved.runtime_error, undefined);
    assert.ok(seen.length >= 1);
  } finally { server.close(); }
});

test("a due cadence cycle still escalates to the workflow source after afterSettle", async () => {
  const root = mkdtempSync(join(tmpdir(), "review-due-escalate-"));
  const store = new LayeredComponents(join(root, "harness", "components"));
  const gate = createGate(store, { allowedLayers: ["L4", "L5"], allowedCarriers: ["subagent", "orchestration"] });
  await gate.applyChanges([
    { op: "add", kind: "subagent", name: "reviewer", body: "Review objective evidence.", layer: "L4" },
    { op: "add", kind: "orchestration", name: "workflow", body: DEFAULT_WORKFLOW_V0, layer: "L5" },
  ]);
  const { server } = scriptedServer(["Two explanations: input error or stale assumption. Test one input independently.", { changes: [] }]);
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const base = { root, task: "Find a better candidate", model: "scripted", max_tokens: 256,
      remaining_model_calls: 4, api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}` };
    // Cadence everyNUnits=1 makes the invalid settle due; the workflow trigger escalates it.
    const settled = await invokeRuntime({ ...base, op: "settle",
      pass_result: { pass: 1, max_iterations: 2, executed: 1, new_states: 0, failures: 1, surprises: 0, completed: false, no_progress: true, facts: ["invalid input"] },
      feedback: { valid: false, validation_diagnostic: "invalid input" } });
    assert.equal(settled.runtime_error, undefined);
    assert.equal(settled.review_schedule.scheduled, true);
    assert.equal(settled.review_schedule.source, "workflow:workflow@v1");
    assert.equal(settled.review_schedule.due, true);
    assert.deepEqual(settled.review_schedule.matched_events, ["invalid"]);
  } finally { server.close(); }
});

test("in_task evolution keeps the workflow path from taking over the review schedule", async () => {
  const root = mkdtempSync(join(tmpdir(), "review-intask-"));
  const store = new LayeredComponents(join(root, "harness", "components"));
  const gate = createGate(store, { allowedLayers: ["L4", "L5"], allowedCarriers: ["subagent", "orchestration"] });
  await gate.applyChanges([
    { op: "add", kind: "subagent", name: "reviewer", body: "Review objective evidence.", layer: "L4" },
    { op: "add", kind: "orchestration", name: "myflow", body: DEFAULT_WORKFLOW_V0, layer: "L5" },
  ]);
  const { server } = scriptedServer([{ code: "return 0", decision: "Keep the candidate." }]);
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const base = { root, task: "Find a better candidate", model: "scripted", max_tokens: 256,
      remaining_model_calls: 4, api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
      use_workflow: true };
    // Published (non-default) workflow plus in_task evolution: the old guard let
    // afterSettle run and stamp workflow:myflow@v1 onto an in_task cycle.
    const settled = await invokeRuntime({ ...base, op: "settle",
      default_evolution: { mode: "in_task", everyNUnits: 0, maxRounds: 0 },
      pass_result: { pass: 1, max_iterations: 2, executed: 1, new_states: 0, failures: 1, surprises: 0, completed: false, no_progress: true, facts: ["invalid input"] },
      feedback: { valid: false, validation_diagnostic: "invalid input" } });
    assert.equal(settled.runtime_error, undefined);
    assert.ok(settled.review_schedule, "settle must return its scheduling decision");
    assert.equal(settled.review_schedule.scheduled, false);
    assert.ok(!settled.review_schedule.source.startsWith("workflow:"),
      `in_task cycle must not be claimed by the workflow path, got ${settled.review_schedule.source}`);
    const state = JSON.parse(readFileSync(join(root, "harness", "runtime-state.json"), "utf8"));
    assert.ok(!String(state.reviewSchedule?.source ?? "").startsWith("workflow:"));
  } finally { server.close(); }
});

test("action_exhausted resets a due review schedule as a terminal intent", async () => {
  const root = mkdtempSync(join(tmpdir(), "review-exhausted-"));
  const { server } = scriptedServer([{ changes: [], continue: true }], { actionOnTurn: 0 });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const base = { root, task: "test", history: "", model: "scripted", max_tokens: 256,
      remaining_model_calls: 8, max_turns: 1,
      api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}` };
    const settled = await invokeRuntime({ ...base, op: "settle",
      default_evolution: { mode: "periodic", everyNUnits: 1, maxRounds: 1 },
      pass_result: { pass: 1, max_iterations: 2, executed: 1, new_states: 0, failures: 1, surprises: 0, completed: false, no_progress: true, facts: [] },
      feedback: { valid: false, score: 1 } });
    assert.equal(settled.review_schedule.scheduled, true);
    // The evolve prompt lists read_process_evidence; the scripted model answers with
    // an action object, so the evolve op ends in action_exhausted.
    const evolved = await invokeRuntime({ ...base, op: "evolve",
      default_evolution: { mode: "periodic", everyNUnits: 1, maxRounds: 1 },
      pass_result: { pass: 1, max_iterations: 2, executed: 1, new_states: 0, failures: 1, surprises: 0, completed: false, no_progress: true, facts: [] },
      feedback: { valid: false, score: 1 } });
    assert.equal(evolved.error, "action_exhausted");
    assert.deepEqual(evolved.review_schedule, { scheduled: false, due: false, source: "action_exhausted", matched_events: [], maxRounds: 0 });
    assert.equal(JSON.parse(readFileSync(join(root, "harness", "runtime-state.json"), "utf8")).reviewSchedule.scheduled, false);
    assert.equal(JSON.parse(readFileSync(join(root, "harness", "runtime-state.json"), "utf8")).reviewSchedule.source, "action_exhausted");
    assert.equal(JSON.parse(readFileSync(join(root, "harness", "runtime-state.json"), "utf8")).reviewRoundsRemaining, 0);
  } finally { server.close(); }
});

test("one settle cycle with a cadence and an agent review request resolves to a single schedule", async () => {
  const root = mkdtempSync(join(tmpdir(), "review-single-settle-"));
  const { server, seen } = scriptedServer([{ decision: "Plan: submit the candidate directly." }, { code: "return 0", decision: "Test the candidate.", review_after_settle: true }, { changes: [] }]);
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const base = { root, task: "test", history: "", model: "scripted", max_tokens: 256,
      remaining_model_calls: 8, max_turns: 1, use_workflow: true,
      default_evolution: { mode: "periodic", everyNUnits: 1, maxRounds: 1 },
      api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}` };
    const proposed = await invokeRuntime({ ...base, op: "propose" });
    assert.equal(proposed.runtime_error, undefined);
    // propose makes two model calls: the plan stage and the final submission.
    assert.equal(seen.length, 2);
    // Cadence everyNUnits=1 is due on this cycle; the agent also asked for a
    // review_after_settle. resolveReview must settle both claims in ONE write.
    const settled = await invokeRuntime({ ...base, op: "settle",
      pass_result: { pass: 1, max_iterations: 2, executed: 1, new_states: 0, failures: 0, surprises: 0, completed: false, no_progress: false, facts: [] },
      feedback: { valid: true, score: 1 } });
    assert.equal(settled.runtime_error, undefined);
    assert.ok(settled.review_schedule, "settle must return its scheduling decision");
    assert.equal(settled.review_schedule.source, "workflow:solveStep");
    assert.equal(settled.review_schedule.scheduled, true);
    assert.equal(settled.review_schedule.maxRounds, 1);
    assert.equal(settled.review_schedule.matched_events.includes("agent_request"), true);
    const state = JSON.parse(readFileSync(join(root, "harness", "runtime-state.json"), "utf8"));
    assert.equal(state.reviewRoundsRemaining, 1);
  } finally { server.close(); }
});

test("afterSettle consults the subagent whose declared when clause matches instead of the first listed", async () => {
  const root = mkdtempSync(join(tmpdir(), "review-when-consult-"));
  const store = new LayeredComponents(join(root, "harness", "components"));
  const gate = createGate(store, { allowedLayers: ["L4", "L5"], allowedCarriers: ["subagent", "orchestration"] });
  await gate.applyChanges([
    { op: "add", kind: "subagent", name: "first", body: "# when: invalid_streak >= 5\nFirst listed reviewer.", layer: "L4" },
    { op: "add", kind: "subagent", name: "plateau", body: "Plateau specialist.", layer: "L4" },
    { op: "add", kind: "orchestration", name: "workflow", body: DEFAULT_WORKFLOW_V0, layer: "L5" },
  ]);
  const { server, seen } = scriptedServer(["Two explanations: input error or stale assumption. Test one input independently.", { changes: [] }]);
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const base = { root, task: "Find a better candidate", model: "scripted", max_tokens: 256,
      remaining_model_calls: 4, api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}` };
    const settled = await invokeRuntime({ ...base, op: "settle",
      pass_result: { pass: 1, max_iterations: 2, executed: 1, new_states: 0, failures: 1, surprises: 0, completed: false, no_progress: true, facts: ["invalid input"] },
      feedback: { valid: false, validation_diagnostic: "invalid input" } });
    assert.equal(settled.runtime_error, undefined);
    assert.equal(settled.review_schedule.scheduled, true);
    const evolved = await invokeRuntime({ ...base, op: "evolve",
      pass_result: { pass: 1, max_iterations: 2, executed: 1, new_states: 0, failures: 1, surprises: 0, completed: false, no_progress: true, facts: ["invalid input"] },
      feedback: { valid: false, validation_diagnostic: "invalid input" } });
    assert.equal(evolved.runtime_error, undefined);
    // settle makes no model calls; the evolve request runs the blind consult
    // and then the main evolve call.
    assert.equal(seen.length, 2);
    const consult = seen[1]!.at(-1)!.content;
    assert.match(consult, /^Blind consult diagnostic:/);
    // The workflow's own role selection picked the always-applicable "plateau" agent
    // (the "first" agent declares when: invalid_streak >= 5, which does not hold);
    // runConsultSlice records the consulted subagent as a bound_use event.
    const boundUse = readFileSync(join(root, "harness", "process-evidence.jsonl"), "utf8")
      .split("\n").filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>)
      .filter(event => event.type === "bound_use" && (event.component as Record<string, unknown>)?.kind === "subagent");
    assert.equal(boundUse.length, 1, "exactly one consult must be recorded");
    assert.equal((boundUse[0]!.component as Record<string, unknown>).name, "plateau");
    assert.notEqual((boundUse[0]!.component as Record<string, unknown>).name, "first");
  } finally { server.close(); }
});
