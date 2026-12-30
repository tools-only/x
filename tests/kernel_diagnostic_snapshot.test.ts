import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as core from "../packages/cognitive-harness/src/index.ts";
import { profileRunDir } from "../tools/trace_profile.mjs";
import { extractProbesFromRunDir, runBehavioralProbe } from "../tools/behavioral_probe.mjs";

test("diagnostics expose five mechanical friction groups without inventing semantics", () => {
  assert.equal(typeof core.diagnosticSnapshot, "function");
  const root = mkdtempSync(join(tmpdir(), "kernel-diag-"));
  const log = new core.EventLog(join(root, "events.jsonl"));
  const state = new core.ContinuityStateStore(join(root, "state.json"), {
    facts: new core.FactLedger(join(root, "facts.json")), episodes: new core.EpisodeStore(join(root, "episodes.json")) });
  state.updateQuestion({ id: "test_zero", statement: "Does zero fail?" });
  const ref = { kind: "tool", name: "normalize", version: 1, hash: "abc" };
  state.setCapabilities([{ ...ref, layer: "L1", status: "active" },
    { kind: "memory", name: "assumption", version: 1, hash: "def", layer: "L3", status: "contradicted", verification: "counterexample" },
    { kind: "memory", name: "guess", version: 1, hash: "ghi", layer: "L2", status: "active", verification: "unverified" }]);
  for (let unitId = 1; unitId <= 2; unitId++) {
    log.append({ unitId, actor: "task", kind: "action", payload: { action: "run_python", code: "print(1)", elapsed_ms: 10 } });
    log.append({ unitId, requestId: `r${unitId}`, actor: "system", kind: "component_exposure", payload: { components: [ref] } });
    log.append({ unitId, requestId: `r${unitId}`, actor: "task", kind: "bound_use", payload: { component: ref, ok: false } });
    log.append({ unitId, requestId: `r${unitId}`, actor: "system", kind: "unit_outcome", provenance: "evaluator",
      payload: { valid: false, noProgress: true, summary: "syntax error", failureSignature: "SyntaxError" } });
  }
  log.append({ unitId: 2, actor: "review", kind: "review", payload: { completed: true, changes: 0 } });
  log.append({ unitId: 2, actor: "task_child", kind: "usage", payload: {} });
  const result = core.diagnosticSnapshot({ log, continuity: state.snapshot(), rejectedLineageHashes: ["h1", "h1", "h2"] });
  assert.equal(result.repetition.repeatedActionFingerprints[0].count, 2);
  assert.equal(result.repetition.repeatedActionFingerprints[0].totalElapsedMs, 20);
  assert.equal(result.stagnation.noProgressStreak, 2);
  assert.equal(result.stagnation.consecutiveInvalidUnits, 2);
  assert.deepEqual(result.stagnation.repeatedFailureSignatures, [{ signature: "SyntaxError", count: 2, lastSeq: 8 }]);
  assert.deepEqual(result.epistemicGaps.unverifiedMemories, ["memory/guess@v1:ghi"]);
  assert.deepEqual(result.epistemicGaps.contradictedComponents, ["memory/assumption@v1:def"]);
  assert.equal(result.epistemicGaps.openQuestionCount, 1);
  assert.equal(result.capabilityFriction.unprecheckedExternalFailures, 2);
  assert.deepEqual(result.capabilityFriction.failingTools, [{ ref: "tool/normalize@v1:abc", errors: 2, attempts: 2 }]);
  assert.equal(result.capabilityFriction.unusedShownComponents[0].shownRequests, 2);
  assert.equal(result.resourceAndEvolution.reviewsCompleted, 1);
  assert.equal(result.resourceAndEvolution.consecutiveNoChangeReviews, 1);
  assert.equal(result.resourceAndEvolution.rejectedLineageHashes, 2);
  assert.equal(result.resourceAndEvolution.resourcesSinceLastReview.task_child.usage_complete, false);
});

test("diagnostics normalize object actions and provider usage without losing receipt previews", () => {
  const root = mkdtempSync(join(tmpdir(), "kernel-diag-provider-"));
  const log = new core.EventLog(join(root, "events.jsonl"));
  const state = new core.ContinuityStateStore(join(root, "state.json"), {
    facts: new core.FactLedger(join(root, "facts.json")), episodes: new core.EpisodeStore(join(root, "episodes.json")) });
  for (const action of [{ op: "python_eval", code: "print(1)", args: { x: 1 } }, { code: "print(1)", args: { x: 1 }, op: "python_eval" }])
    log.append({ unitId: 1, actor: "task", kind: "action", payload: { action, receipt: { error: "bad input", text: "output", published: ["tool/helper@v1"] } } });
  log.append({ unitId: 1, actor: "task", kind: "usage", payload: { usage: { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17, prompt_tokens_details: { cached_tokens: 3 } } } });
  log.append({ unitId: 1, actor: "task_child", kind: "usage", payload: { usage: { input_tokens: 7, output_tokens: 2, cache_read_input_tokens: 1 } } });
  const result = core.diagnosticSnapshot({ log, continuity: state.snapshot() });
  assert.equal(result.repetition.repeatedActionFingerprints[0]?.count, 2);
  assert.equal(result.repetition.recentActions[0].action, "python_eval");
  assert.equal(result.repetition.recentActions[0].errorPreview, "bad input");
  assert.equal(result.repetition.recentActions[0].outputPreview, "output");
  assert.deepEqual(result.repetition.recentActions[0].published, ["tool/helper@v1"]);
  const resources = result.resourceAndEvolution.resourcesSinceLastReview;
  assert.equal(resources.task.input_tokens, 12);
  assert.equal(resources.task.output_tokens, 5);
  assert.equal(resources.task.cached_input_tokens, 3);
  assert.equal(resources.task.total_tokens, 17);
  assert.equal(resources.task.usage_complete, true);
  assert.equal(resources.task_child.total_tokens, 9);
  assert.equal(resources.task_child.cached_input_tokens, 1);
});

test("Pi-host tool actions carry their tool name, args, and distinct fingerprints", () => {
  const root = mkdtempSync(join(tmpdir(), "kernel-diag-pi-tool-"));
  const log = new core.EventLog(join(root, "events.jsonl"));
  const state = new core.ContinuityStateStore(join(root, "state.json"), {
    facts: new core.FactLedger(join(root, "facts.json")), episodes: new core.EpisodeStore(join(root, "episodes.json")) });
  log.append({ unitId: 1, actor: "task", kind: "action", payload: { type: "tool", tool: "bash", args: { command: "ls" } } });
  log.append({ unitId: 1, actor: "task", kind: "action", payload: { type: "tool", tool: "bash", args: { command: "pytest" } } });
  log.append({ unitId: 1, actor: "task", kind: "action", payload: { type: "tool", tool: "bash", args: { command: "ls" } } });
  const result = core.diagnosticSnapshot({ log, continuity: state.snapshot() });
  assert.equal(result.repetition.recentActions.length, 3);
  assert.equal(result.repetition.recentActions[0].action, "bash");
  assert.ok(result.repetition.recentActions[0].seq !== result.repetition.recentActions[1].seq);
  assert.equal(result.repetition.repeatedActionFingerprints.length, 1);
  assert.equal(result.repetition.repeatedActionFingerprints[0].count, 2);
  assert.deepEqual(result.repetition.repeatedActionFingerprints[0].sampleSeqs, [1, 3]);
});

test("successful outcomes reset streaks and prechecks do not become external failures", () => {
  assert.equal(typeof core.diagnosticSnapshot, "function");
  const root = mkdtempSync(join(tmpdir(), "kernel-diag-clean-"));
  const log = new core.EventLog(join(root, "events.jsonl"));
  const state = new core.ContinuityStateStore(join(root, "state.json"), {
    facts: new core.FactLedger(join(root, "facts.json")), episodes: new core.EpisodeStore(join(root, "episodes.json")) });
  const empty = core.diagnosticSnapshot({ log, continuity: state.snapshot() });
  assert.match(core.renderDiagnosticSummary(empty), /no_progress=0 invalid_units=0/);
  const ref = { kind: "tool", name: "guard", version: 1, hash: "xyz" };
  log.append({ unitId: 1, actor: "system", kind: "unit_outcome", provenance: "evaluator", payload: { valid: false, noProgress: true } });
  log.append({ unitId: 2, requestId: "r2", actor: "system", kind: "receipt", provenance: "agent_precheck", payload: { valid: false } });
  log.append({ unitId: 2, requestId: "r2", actor: "system", kind: "unit_outcome", provenance: "evaluator",
    payload: { valid: false, checks: [{ ...ref, ok: false, elapsed_ms: 7 }] } });
  log.append({ unitId: 3, actor: "system", kind: "unit_outcome", provenance: "evaluator", payload: { valid: true, noProgress: false } });
  const result = core.diagnosticSnapshot({ log, continuity: state.snapshot() });
  assert.equal(result.stagnation.noProgressStreak, 0);
  assert.equal(result.stagnation.consecutiveInvalidUnits, 0);
  assert.equal(result.capabilityFriction.unprecheckedExternalFailures, 1);
  assert.deepEqual(result.capabilityFriction.precheckStats, [{ ref: "tool/guard@v1:xyz", attempts: 1, accepted: 0, elapsedMs: 7 }]);
  assert.match(core.renderDiagnosticSummary(result), /unprechecked_failures=1/);
});

test("summary counts repeated failure signature groups without exposing their content", () => {
  const root = mkdtempSync(join(tmpdir(), "kernel-diag-signatures-"));
  const log = new core.EventLog(join(root, "events.jsonl"));
  const state = new core.ContinuityStateStore(join(root, "state.json"), {
    facts: new core.FactLedger(join(root, "facts.json")), episodes: new core.EpisodeStore(join(root, "episodes.json")) });
  const summary = () => core.renderDiagnosticSummary(core.diagnosticSnapshot({ log, continuity: state.snapshot() }));
  const fail = (unitId: number, failureSignature: string) => log.append({ unitId, actor: "system", kind: "unit_outcome",
    provenance: "evaluator", payload: { valid: false, failureSignature } });
  assert.match(summary(), / failure_signatures=0 /);
  fail(1, "TypeError");
  fail(2, "ValueError");
  assert.match(summary(), / failure_signatures=0 /);
  fail(3, "TypeError");
  fail(4, "ValueError");
  fail(5, "TypeError");
  assert.match(summary(), / failure_signatures=2 /);
  assert.doesNotMatch(summary(), /TypeError|ValueError/);
});

test("diagnostics expose cognitiveProfile layer balance, component counts, and revised unsupported memories", () => {
  const root = mkdtempSync(join(tmpdir(), "kernel-diag-profile-"));
  const log = new core.EventLog(join(root, "events.jsonl"));
  const state = new core.ContinuityStateStore(join(root, "state.json"), {
    facts: new core.FactLedger(join(root, "facts.json")), episodes: new core.EpisodeStore(join(root, "episodes.json")),
  });
  state.setCapabilities([
    { kind: "tool", name: "checker", version: 1, hash: "h1", layer: "L1", status: "active" },
    { kind: "memory", name: "fact", version: 1, hash: "h2", layer: "L2", status: "active", verification: "supported" },
    { kind: "memory", name: "diary", version: 3, hash: "h3", layer: "L2", status: "active", verification: "unverified" },
    { kind: "skill", name: "plan_skill", version: 1, hash: "h4", layer: "L3", status: "active" },
    { kind: "subagent", name: "verifier", version: 1, hash: "h5", layer: "L4", status: "active" },
    { kind: "orchestration", name: "policy", version: 1, hash: "h6", layer: "L5", status: "active" },
  ]);
  const result = core.diagnosticSnapshot({ log, continuity: state.snapshot() });
  assert.deepEqual(result.cognitiveProfile.activeByLayer, { L1: 1, L2: 2, L3: 1, L4: 1, L5: 1 });
  assert.equal(result.cognitiveProfile.toolOrchestrationOrSupportedMemoryCount, 3);
  assert.equal(result.cognitiveProfile.otherComponentCount, 3);
  assert.deepEqual(result.cognitiveProfile.revisedUnsupportedMemories, ["memory/diary@v3:h3"]);
  assert.match(core.renderDiagnosticSummary(result), /revised_unsupported_memories=1/);
});

test("tools/trace_profile.mjs summarizes L1-L5 layer distribution and trace telemetry", () => {
  const root = mkdtempSync(join(tmpdir(), "trace-profile-test-"));
  const log = new core.EventLog(join(root, "events.jsonl"));
  const state = new core.ContinuityStateStore(join(root, "state.json"), {
    facts: new core.FactLedger(join(root, "facts.json")), episodes: new core.EpisodeStore(join(root, "episodes.json")),
  });
  state.setCapabilities([
    { kind: "tool", name: "checker", version: 1, hash: "h1", layer: "L1", status: "active" },
    { kind: "memory", name: "diary", version: 2, hash: "h2", layer: "L2", status: "active", verification: "unverified" },
    { kind: "orchestration", name: "policy", version: 1, hash: "h3", layer: "L5", status: "active" },
  ]);
  log.append({ unitId: 1, actor: "task", kind: "action", payload: { action: { op: "python_eval" }, receipt: { value: 49 } } });
  log.append({ unitId: 1, actor: "task", kind: "action", payload: { action: { op: "submit" }, receipt: { error: "blocked by verifyBeforeSubmit control" } } });
  log.append({ unitId: 1, actor: "task", kind: "bound_use", payload: { component: { kind: "tool", name: "checker", version: 1, hash: "h1" }, ok: true } });
  log.append({ unitId: 1, actor: "system", kind: "unit_outcome", payload: { valid: true } });
  writeFileSync(join(root, "model-trace.jsonl"), JSON.stringify({ kind: "response", status: 400, elapsed_ms: 120 }) + "\n"
    + JSON.stringify({ kind: "response", status: 200, elapsed_ms: 80 }) + "\n");
  writeFileSync(join(root, "runtime-state.json"), JSON.stringify({ policyEvaluation: { result: { controls: { phase: "VERIFY", verifyBeforeSubmit: true } } } }));

  const profile = profileRunDir(root);
  assert.deepEqual(profile.cognitiveProfile.activeByLayer, { L1: 1, L2: 1, L3: 0, L4: 0, L5: 1 });
  assert.equal(profile.cognitiveProfile.toolOrchestrationOrSupportedMemoryCount, 2);
  assert.equal(profile.cognitiveProfile.otherComponentCount, 1);
  assert.deepEqual(profile.cognitiveProfile.revisedUnsupportedMemories, ["memory/diary@v2:h2"]);
  assert.equal(profile.telemetry.actions.total, 2);
  assert.equal(profile.telemetry.actions.blocked, 1);
  assert.equal(profile.telemetry.actions.verifyBeforeSubmitBlocks, 1);
  assert.equal(profile.telemetry.boundUses.ok, 1);
  assert.equal(profile.telemetry.modelCalls.http400, 1);
  assert.equal(profile.telemetry.modelCalls.totalElapsedMs, 200);
  assert.equal(profile.telemetry.activeControls?.phase, "VERIFY");
});

test("renderFocusedDiagnostics appends requested telemetry lenses without hiding base summary", () => {
  const root = mkdtempSync(join(tmpdir(), "kernel-focused-diag-"));
  const log = new core.EventLog(join(root, "events.jsonl"));
  const state = new core.ContinuityStateStore(join(root, "state.json"), {
    facts: new core.FactLedger(join(root, "facts.json")), episodes: new core.EpisodeStore(join(root, "episodes.json")),
  });
  state.setCapabilities([
    { kind: "memory", name: "diary", version: 2, hash: "h2", layer: "L2", status: "active", verification: "unverified" },
    { kind: "tool", name: "probe", version: 1, hash: "h1", layer: "L1", status: "active" },
  ]);
  log.append({ unitId: 1, actor: "system", kind: "unit_outcome", provenance: "evaluator", payload: { valid: false, noProgress: true } });
  const snap = core.diagnosticSnapshot({ log, continuity: state.snapshot() });
  const rendered = core.renderFocusedDiagnostics(snap, ["cognitiveProfile", "invalid_lens", "stagnation"]);
  assert.match(rendered, /Diagnostics:.*no_progress=1/);
  assert.match(rendered, /Focused diagnostics \(cognitiveProfile,stagnation\):/);
  assert.match(rendered, /"toolOrchestrationOrSupportedMemoryCount":1/);
  assert.doesNotMatch(rendered, /invalid_lens/);
});

test("tools/behavioral_probe.mjs extracts real run decision fixtures and scores mock behavioral replay", async () => {
  const runDir = mkdtempSync(join(tmpdir(), "behavioral-probe-src-"));
  mkdirSync(join(runDir, "candidates"), { recursive: true });
  mkdirSync(join(runDir, "harness"), { recursive: true });
  writeFileSync(join(runDir, "candidates", "candidate_000.cpp"), "int base() { return 0; }");
  writeFileSync(join(runDir, "candidates", "candidate_001.cpp"), "int bad() {");
  writeFileSync(join(runDir, "candidates", "candidate_002.cpp"), "int plateau1() { return 1; }");
  writeFileSync(join(runDir, "candidates", "candidate_003.cpp"), "int plateau2() { return 1; }");
  const rows = [
    { iteration: 0, candidate: join(runDir, "candidates", "candidate_000.cpp"), valid: true, score: 10, best_score: 10, improved: true },
    { iteration: 1, candidate: join(runDir, "candidates", "candidate_001.cpp"), valid: false, score: 0, best_score: 10, improved: false, validation_diagnostic: "compile error" },
    { iteration: 2, candidate: join(runDir, "candidates", "candidate_002.cpp"), valid: true, score: 10, best_score: 10, improved: false },
    { iteration: 3, candidate: join(runDir, "candidates", "candidate_003.cpp"), valid: true, score: 10, best_score: 10, improved: false },
  ];
  writeFileSync(join(runDir, "history.jsonl"), rows.map(r => JSON.stringify(r)).join("\n") + "\n");
  writeFileSync(join(runDir, "harness", "model-trace.jsonl"), JSON.stringify({
    kind: "request",
    scope: "propose",
    messages: [{ role: "user", content: "Task:\nSpeed up hash kernel.\n\nCurrent edit base {}" }],
  }) + "\n");

  const fixtures = extractProbesFromRunDir(runDir);
  assert.deepEqual(fixtures.map(f => f.name), ["evolve_after_invalid", "evolve_after_plateau", "propose_with_components", "evolve_latest"]);
  assert.equal(fixtures[0].task, "Speed up hash kernel.");

  const mockEvolution = JSON.stringify({
    diagnosis: "Invalid syntax slipped past submission; add preflight guard.",
    diagnostic_focus: ["capabilityFriction"],
    changes: [
      {
        op: "add",
        kind: "tool",
        name: "syntax_check",
        layer: "L1",
        role: "preflight",
        body: "def syntax_check(args):\n    return {'ok': '{' in args.get('code', '')}",
        summary: "Guard syntax before submit",
        rationale: "Catch syntax errors locally",
        use_when: "Auto-runs before submission",
        expectation: "A body with balanced braces passes; one with an unterminated string does not",
      },
    ],
  });
  const result = await runBehavioralProbe(fixtures[0], { mockResponses: [mockEvolution] });
  assert.equal(result.protocol.ok, true);
  assert.equal(result.adoption.changesCount, 1);
  assert.equal(result.adoption.appliedByLayer.L1, 1);
  assert.equal(result.adoption.intentCaptured, true);
  assert.deepEqual(result.adoption.diagnosticFocus, ["capabilityFriction"]);
  assert.equal(result.hardening.executableCount, 1);
});

test("the Diagnostics line carries the gate rejection count and nothing about the candidates", async () => {
  const system = core.createSelfEvolutionSystem({ runDir: mkdtempSync(join(tmpdir(), "kernel-diag-gate-")),
    adapter: { describe: () => ({ nativeTools: [], budgets: {} }) } as unknown as core.DomainAdapter });
  const summary = () => core.renderDiagnosticSummary(system.diagnostics());
  assert.equal(system.diagnostics().resourceAndEvolution.gateRejections, 0);
  assert.match(summary(), / gate_rejections=0$/);

  await system.applyChangesPartial([{ op: "add", kind: "memory", name: "law", body: "fact" }]);
  await assert.rejects(system.publish({ kind: "tool", name: "broken", body: "" }));

  assert.equal(system.diagnostics().resourceAndEvolution.gateRejections, 2);
  assert.equal(system.diagnostics().resourceAndEvolution.rejectedLineageHashes, 0);
  assert.match(summary(), /^Diagnostics:(?: [a-z_]+=\d+)+$/);
  assert.match(summary(), / gate_rejections=2$/);
  assert.doesNotMatch(summary(), /law|broken|required/);
});
