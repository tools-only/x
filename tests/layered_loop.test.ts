import assert from "node:assert/strict";
import test from "node:test";
import { advanceLoopGraph, compileLoopGraph, effectiveLoopSpec, evaluateLoopChecks, formatPassResult, LOOP_LIMITS, parseLoopSpec } from "../demo/layered_loop.ts";
import { arcEnvAdapter } from "../demo/arc_env_adapter.ts";
import { parseAgentStop } from "../packages/cognitive-harness/src/layered_loop.ts";

test("explicit stop validates intent without interpreting prose", () => {
  assert.equal(parseAgentStop({ decision: "stop now" }), undefined);
  assert.equal(parseAgentStop({ stop: false, code: "candidate" }), undefined);
  assert.deepEqual(parseAgentStop({ stop: true, reason: " sufficient evidence ", evidence: ["receipt#1"] }),
    { kind: "stop", reason: "sufficient evidence", evidence: ["receipt#1"] });
  for (const value of [{ stop: "true", reason: "done" }, { stop: true, reason: " " },
    { stop: true, reason: "done", code: "candidate" }, { stop: true, reason: "done", changes: [] },
    { stop: true, reason: "done", evidence: [1] }]) assert.throws(() => parseAgentStop(value), /stop/);
});

test("P3 compiles text phases and advances from pass evidence", () => {
  const graph = compileLoopGraph(parseLoopSpec("goal: test a hypothesis\nphases: explore -> exploit -> reframe"));
  assert.deepEqual(graph.phases, ["EXPLORE", "EXPLOIT", "REFRAME"]);
  const result = { pass: 1, max_iterations: 3, executed: 2, new_states: 1, failures: 0,
    surprises: 0, completed: false, no_progress: false, facts: [] };
  assert.equal(advanceLoopGraph(graph, result, false).phase, "EXPLOIT");
  assert.equal(advanceLoopGraph(graph, result, true).phase, "REFRAME");
});

test("parseLoopSpec reads JSON loop fields with clamping", () => {
  const spec = parseLoopSpec(JSON.stringify({
    goal: "prove the win condition",
    completion_check: "goal_reached",
    method: "controlled_probe",
    max_iterations: 99,
    max_actions_per_pass: 1,
    no_progress_after: 50,
    max_batch: 2,
    mode: "EXPLORE",
    reframe_after_failures: 3,
  }));
  assert.equal(spec.goal, "prove the win condition");
  assert.equal(spec.completion_check, "goal_reached");
  assert.equal(spec.method, "controlled_probe");
  assert.equal(spec.max_iterations, LOOP_LIMITS.max_iterations.max);
  assert.equal(spec.max_actions_per_pass, LOOP_LIMITS.max_actions_per_pass.min);
  assert.equal(spec.no_progress_after, LOOP_LIMITS.no_progress_after.max);
  assert.equal(spec.max_batch, 2);
  assert.equal(spec.mode, "EXPLORE");
  assert.equal(spec.reframe_after_failures, 3);
  assert.equal(spec.reframe_after_deaths, 3);
});

test("Wave 3 JSON controls bind to the compiled graph with clamped followup", () => {
  const spec = parseLoopSpec(JSON.stringify({
    completion_check: "progress_gate", state_tool: "state_digest", reset_policy: "confirm_only",
    anti_repeat_noop: false, discovery_followup_min: 99,
  }));
  assert.equal(spec.discovery_followup_min, 3);
  assert.equal(spec.reset_policy, "confirm_only");
  assert.equal(spec.anti_repeat_noop, false);
  assert.equal(effectiveLoopSpec(spec).anti_repeat_noop, false);
  const graph = compileLoopGraph(spec);
  assert.equal(graph.completion_check, "progress_gate");
  assert.equal(graph.state_tool, "state_digest");
  assert.equal(graph.reset_policy, "confirm_only");
  assert.equal(graph.anti_repeat_noop, false);
  assert.equal(graph.discovery_followup_min, 3);
  assert.equal(advanceLoopGraph(graph, {
    pass: 1, max_iterations: 3, executed: 1, new_states: 0, failures: 0,
    surprises: 0, completed: false, no_progress: false, facts: [],
  }, false).discovery_followup_min, 3);
});

test("Wave 3 text controls normalize the reset policy and clamp the followup minimum", () => {
  const spec = parseLoopSpec(
    "completion_check: progress_gate\nstate_tool: state_digest\nreset_policy: CONFIRM_ONLY\n" +
    "anti_repeat_noop: false\ndiscovery_followup_min: 0",
  );
  assert.equal(spec.completion_check, "progress_gate");
  assert.equal(spec.state_tool, "state_digest");
  assert.equal(spec.reset_policy, "confirm_only");
  assert.equal(spec.anti_repeat_noop, false);
  assert.equal(spec.discovery_followup_min, 1);
});

test("Wave 3 optional values keep defaults and reject invalid JSON types", () => {
  assert.deepEqual({
    reset_policy: effectiveLoopSpec(undefined).reset_policy,
    anti_repeat_noop: effectiveLoopSpec(undefined).anti_repeat_noop,
    discovery_followup_min: effectiveLoopSpec(undefined).discovery_followup_min,
  }, { reset_policy: "normal", anti_repeat_noop: true, discovery_followup_min: 1 });
  for (const invalid of [null, false, "", [], {}]) {
    assert.equal(parseLoopSpec(JSON.stringify({ discovery_followup_min: invalid })).discovery_followup_min,
      undefined, `invalid discovery_followup_min: ${JSON.stringify(invalid)}`);
  }
  const invalid = parseLoopSpec(JSON.stringify({ reset_policy: "never", state_tool: 4, anti_repeat_noop: "false" }));
  assert.equal(invalid.reset_policy, undefined);
  assert.equal(invalid.state_tool, undefined);
  assert.equal(invalid.anti_repeat_noop, undefined);
});

test("parseLoopSpec keeps legacy text orchestration fields", () => {
  const spec = parseLoopSpec("mode: REFRAME\nhandoff: consult before retry\nbatch_hint: 1-2 steps\nreframe_after_deaths: 1");
  assert.equal(spec.mode, "REFRAME");
  assert.equal(spec.handoff, "consult before retry");
  assert.equal(spec.batch_hint, "1-2 steps");
  assert.equal(spec.reframe_after_deaths, 1);
  assert.equal(spec.reframe_after_failures, 1);
});

test("parseLoopSpec reads the six loop fields from text orchestration", () => {
  const spec = parseLoopSpec(
    "goal: reach the exit\ncompletion_check: exit_reached\nmethod: path_scan\n" +
    "max_iterations: 5\nmax_actions_per_pass: 8\nno_progress_after: 3\nmax_batch: 6",
  );
  assert.equal(spec.goal, "reach the exit");
  assert.equal(spec.completion_check, "exit_reached");
  assert.equal(spec.method, "path_scan");
  assert.equal(spec.max_iterations, 5);
  assert.equal(spec.max_actions_per_pass, 8);
  assert.equal(spec.no_progress_after, 3);
  assert.equal(spec.max_batch, 6);
});

test("parseLoopSpec clamps max_batch to the global call cap", () => {
  const spec = parseLoopSpec(JSON.stringify({ max_batch: 99, max_actions_per_pass: 99 }));
  assert.equal(spec.max_batch, LOOP_LIMITS.max_batch.max);
  assert.equal(spec.max_actions_per_pass, LOOP_LIMITS.max_actions_per_pass.max);
});

test("parseLoopSpec rejects invalid JSON without throwing", () => {
  assert.deepEqual(parseLoopSpec("{not json"), {});
  assert.deepEqual(parseLoopSpec(""), {});
});

test("evaluateLoopChecks orders completion, hard budgets, iterations, then no progress", () => {
  const base = { pass: 1, max_iterations: 3, budget_exhausted: false, time_exhausted: false, no_progress_streak: 0, no_progress_after: 4, completed: false };
  assert.equal(evaluateLoopChecks({ ...base, completed: true }).kind, "completed");
  assert.deepEqual(evaluateLoopChecks({ ...base, budget_exhausted: true }), { kind: "brake", reason: "budget" });
  assert.deepEqual(evaluateLoopChecks({ ...base, time_exhausted: true }), { kind: "brake", reason: "time" });
  assert.deepEqual(evaluateLoopChecks({ ...base, pass: 3 }), { kind: "brake", reason: "max_iterations" });
  assert.deepEqual(evaluateLoopChecks({ ...base, no_progress_streak: 4 }), { kind: "brake", reason: "no_progress" });
  assert.equal(evaluateLoopChecks(base).kind, "continue");
});

test("formatPassResult caps at 400 characters and reports facts", () => {
  const text = formatPassResult({ pass: 2, max_iterations: 3, executed: 5, new_states: 1, failures: 2, surprises: 0, completed: false, no_progress: true, facts: ["rule_a confirmed", "rule_b contradicted"] });
  assert.match(text, /LOOP PASS 2\/3/);
  assert.match(text, /check: no_progress/);
  assert.match(text, /rule_a confirmed/);
  assert.ok(text.length <= 400);
});

test("arcEnvAdapter.loopSignals maps batch/state into Loop gate signals", () => {
  const signals = arcEnvAdapter.loopSignals?.({
    batch: { executed: 3, surprise: true, level_changed: false, steps: [{ new: true }, { new: false, death: true }, { new: false }] },
    state: "NOT_FINISHED", budget_left: 1, level_budget_left: 0,
  });
  assert.deepEqual(signals, {
    executed: 3, new_states: 1, failures: 1, surprises: 1, completed: false,
    budget_exhausted: true, time_exhausted: false, facts: [],
  });
  assert.equal(arcEnvAdapter.loopSignals?.({ batch: { level_changed: true }, state: "NOT_FINISHED" })?.completed, true);
  assert.equal(arcEnvAdapter.loopSignals?.({ batch: null, state: "WIN" })?.completed, true);
});


test("compiled loop stays within its explicitly selected phases", () => {
  const graph = compileLoopGraph({ phases: ["EXPLOIT"] });
  assert.equal(graph.phase, "EXPLOIT");
  const result = { pass: 1, max_iterations: 3, executed: 1, new_states: 0, failures: 1, surprises: 0, completed: false, no_progress: false, facts: [] };
  assert.equal(advanceLoopGraph(graph, result, true).phase, "EXPLOIT");
});


test("explicit verify phase advances only when pass evidence supports progress", () => {
  const graph = compileLoopGraph(parseLoopSpec("phases: explore -> verify -> exploit -> reframe"));
  assert.deepEqual(graph.phases, ["EXPLORE", "VERIFY", "EXPLOIT", "REFRAME"]);
  const progress = { pass: 1, max_iterations: 3, executed: 1, new_states: 1, failures: 0, surprises: 0, completed: false, no_progress: false, facts: [] };
  const verify = advanceLoopGraph(graph, progress, false);
  assert.equal(verify.phase, "VERIFY");
  assert.equal(advanceLoopGraph(verify, { ...progress, new_states: 0 }, false).phase, "VERIFY");
  assert.equal(advanceLoopGraph(verify, progress, false).phase, "EXPLOIT");
  assert.equal(advanceLoopGraph(verify, progress, true).phase, "REFRAME");
});
