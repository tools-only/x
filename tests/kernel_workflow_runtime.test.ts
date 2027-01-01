import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import * as core from "../packages/cognitive-harness/src/index.ts";
import { METHOD_SKILL_BODY } from "../packages/cognitive-harness/src/kernel/method_skill.ts";

const changeMetadata = {
  rationale: "Keep this fixture focused on workflow behavior",
  use_when: "when exercising the corresponding workflow case",
  expectation: "the workflow behavior should remain correct",
};
const withChangeMetadata = (changes: unknown[]) => changes.map(change => ({
  ...changeMetadata, ...(change as Record<string, unknown>),
}));
const applySystemChanges = (system: ReturnType<typeof core.createSelfEvolutionSystem>, changes: unknown[]) =>
  system.applyChanges(withChangeMetadata(changes));

function makeMinimalAdapter(): core.DomainAdapter {
  return {
    describe: () => ({
      domain: "synthetic_test",
      nativeTools: ["submit"],
      budgets: { maxActionsPerPass: 10, maxActionsPerCall: 5 },
      taskPrompt: "solve the unit",
      defaultEvolution: { mode: "on_events", onEvents: ["invalid", "no_progress"], maxRounds: 1 },
    }),
    onInput: raw => [{ unitId: 1, actor: "system", kind: "input", payload: { raw } }],
    onReceipt: raw => [{ unitId: 1, actor: "system", kind: "receipt", provenance: "evaluator", payload: { raw } }],
    closeUnit: raw => {
      const r = raw as { unitId?: number; valid?: boolean; score?: number | null; noProgress?: boolean };
      return {
        unitId: r.unitId ?? 1,
        valid: r.valid ?? true,
        failures: r.valid === false ? 1 : 0,
        score: r.score ?? null,
        provenance: "evaluator",
        done: false,
      };
    },
  };
}

function invokeServeRuntime(payload: Record<string, unknown>) {
  return new Promise<any>((done, fail) => {
    const child = spawn(process.execPath, ["--experimental-transform-types", resolve("integrations/frontier_engineering/runtime.ts")]);
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
    child.on("error", fail);
    child.on("close", code => (code === 0 ? done(JSON.parse(stdout)) : fail(Error(stderr || stdout))));
    child.stdin.end(JSON.stringify(payload));
  });
}

test("WorldState separates facts (sensors), supported laws, unverified hypotheses, and refuted beliefs; matchesWhen evaluates predicates", () => {
  const dir = mkdtempSync(join(tmpdir(), "world-state-"));
  const system = core.createSelfEvolutionSystem({
    adapter: makeMinimalAdapter(),
    runDir: dir,
  });

  // L1 sensor digest + observation
  system.continuity.recordDigest("tool/telemetry@v1:h0", '{"latency_ms":42}', 1);
  system.append([{ unitId: 1, actor: "system", kind: "observation", payload: { component: { name: "telemetry" }, output: { peak: 9 } } }]);
  system.append([{ unitId: 1, actor: "system", kind: "unit_outcome", provenance: "evaluator", payload: { unitId: 1, valid: false, noProgress: true, summary: "unit1 failed" } }]);

  // L2 beliefs: 1 supported, 1 unverified hypothesis, 1 refuted counterexample
  system.store.reflect("add", "memory", "verified_law", "always bound allocations", "Verified bound", undefined, { rule: "check:tool:guard" });
  system.store.recordProof("verified_law", { outcome: "supported", evidenceRefs: ["events.jsonl#1"], witness: "checked ok" });
  system.store.reflect("add", "memory", "open_guess", "try cache tiling", "Open guess");
  system.store.reflect("add", "memory", "bad_claim", "no bounds check needed", "Bad claim", undefined, { rule: "check:tool:guard" });
  system.store.recordProof("bad_claim", {
    outcome: "counterexample",
    evidenceRefs: ["events.jsonl#2"],
    witness: "oom at size 1024",
    counterexample: { outcome: "counterexample", evidenceRefs: ["events.jsonl#2"], witness: "oom at size 1024" },
  });

  const ws = system.worldState();
  assert.equal(ws.invalidStreak, 1);
  assert.equal(ws.noProgressStreak, 1);
  assert.equal(ws.contradictions, 1);
  assert.deepEqual(ws.supportedLaws.map(m => m.name), ["verified_law"]);
  assert.deepEqual(ws.hypothesisIds, ["open_guess"]);
  assert.deepEqual(ws.refutedIds, ["bad_claim"]);
  assert.ok(ws.facts.some(f => f.key.startsWith("sensor:") && f.text.includes("latency_ms")));
  assert.ok(ws.facts.some(f => f.key === "observation:telemetry"));

  assert.equal(core.validateWhenExpr("invalid_streak>=1 && contradictions>0").ok, true);
  assert.equal(core.validateWhenExpr("unknown_var>=1").ok, false);
  assert.equal(core.matchesWhen("invalid_streak>=1 && contradictions>0", ws), true);
  assert.equal(core.matchesWhen("no_progress>=2 || phase=REFRAME", ws), false);
  assert.equal(core.matchesWhen("always", ws), true);

  const summary = core.renderWorldState(ws);
  assert.match(summary, /SupportedLaws \(1\)/);
  assert.match(summary, /Hypotheses \(1\): open_guess@v1 \[unverified, rev=1\]/);
  assert.match(summary, /Refuted \(1\): bad_claim@v1 witness=oom at size 1024/);
});

const renderFixture = (factText: string): core.WorldStateSnapshot => ({
  unitId: 3,
  phase: "EXPLORE",
  invalidStreak: 1,
  noProgressStreak: 2,
  contradictions: 1,
  facts: [1, 2, 3, 4].map(i => ({ key: `outcome:${i}`, text: factText })),
  supportedLaws: [{ name: "law", version: 1, summary: "bound it", status: "supported", revisions: 1 }],
  hypotheses: [{ name: "guess", version: 2, summary: "tile", status: "hypothesis", revisions: 2 }],
  refuted: [{ name: "bad", version: 1, summary: "no check", status: "refuted", revisions: 1, witness: "oom",
    checks: [{ checker: "tool/guard@v1", target: "memory/bad@v1", result: "counterexample", coverage: { evidenceRefs: ["e1"], complete: true } }] }],
  refutedIds: ["bad"],
  hypothesisIds: ["guess"],
});

const RENDER_HEADER = "WorldState(unit=3, phase=EXPLORE, invalid_streak=1, no_progress=2, contradictions=1)";

test("renderWorldState output is byte-identical when the full render fits, including at the exact cap", () => {
  const expected = [
    RENDER_HEADER,
    "Facts (4): [outcome:1] ok | [outcome:2] ok | [outcome:3] ok | [outcome:4] ok",
    "SupportedLaws (1): law@v1 (bound it)",
    "Hypotheses (1): guess@v2 [unverified, rev=2]",
    "Refuted (1): bad@v1 witness=oom",
    "Checks (1): tool/guard@v1 -> memory/bad@v1 -> counterexample [coverage 1]",
  ].join("\n");
  assert.equal(core.renderWorldState(renderFixture("ok")), expected);
  assert.equal(core.renderWorldState(renderFixture("ok"), expected.length), expected);
});

test("renderWorldState over budget truncates within sections and keeps every non-empty one, marked", () => {
  const out = core.renderWorldState(renderFixture("x".repeat(300)), 600);
  assert.ok(out.length <= 600);
  const lines = out.split("\n");
  assert.equal(lines[0], RENDER_HEADER);
  assert.match(lines[1]!, /^Facts \(4\): \[outcome:1\] x+\.\.\.\[truncated\]$/);
  // Sections shorter than their equal share stay whole and hand the surplus to the long one.
  assert.deepEqual(lines.slice(2), [
    "SupportedLaws (1): law@v1 (bound it)",
    "Hypotheses (1): guess@v2 [unverified, rev=2]",
    "Refuted (1): bad@v1 witness=oom",
    "Checks (1): tool/guard@v1 -> memory/bad@v1 -> counterexample [coverage 1]",
  ]);
  assert.ok(out.length >= 596, `surplus left unused: ${out.length}`);

  const tight = core.renderWorldState(renderFixture("x".repeat(300)), 300);
  assert.ok(tight.length <= 300);
  for (const label of ["Facts (4):", "SupportedLaws (1):", "Hypotheses (1):", "Refuted (1):", "Checks (1):"]) {
    assert.ok(tight.includes(`\n${label}`), label);
  }
  assert.match(tight, /\.\.\.\[truncated\]/);
});

test("missing optional workflow entrypoints do not record invocations and hot updates use new metadata", async () => {
  const system = core.createSelfEvolutionSystem({ adapter: makeMinimalAdapter(), runDir: mkdtempSync(join(tmpdir(), "wf-entries-")) });
  const absent = `// workflow-ts-v1\n// function solveStep is mentioned only in a comment\nexport async function afterSettle(_outcome, _ctx) { return null; }`;
  await applySystemChanges(system, [{ op: "add", kind: "orchestration", name: "entry_test", layer: "L5", summary: "entry test", body: absent }]);
  system.activate();
  const before = system.log.list().filter(e => e.kind === "receipt").length;
  const beforeInvocations = system.store.stats("orchestration", "entry_test")?.total.invocations ?? 0;
  assert.equal((await system.runWorkflow("solveStep", { handlers: {}, optional: true })).skipped, true);
  assert.equal(system.log.list().filter(e => e.kind === "receipt").length, before);
  assert.equal(system.store.stats("orchestration", "entry_test")?.total.invocations ?? 0, beforeInvocations);
  await assert.rejects(system.runWorkflow("solveStep", { handlers: {} }), /does not define solveStep/);
  const present = `// workflow-ts-v1\nexport const solveStep = async ctx => await ctx.step({ instruction: 'updated' });`;
  await applySystemChanges(system, [{ op: "revise", kind: "orchestration", name: "entry_test", layer: "L5", summary: "updated entry", body: present }]);
  system.activate();
  let instruction = "";
  assert.equal((await system.runWorkflow("solveStep", { handlers: { step: opts => { instruction = opts.instruction ?? ""; return { ok: true }; } } })).skipped, false);
  assert.equal(instruction, "updated");
  const count = system.log.list().filter(e => e.kind === "receipt").length;
  const invocations = system.store.stats("orchestration", "entry_test")?.total.invocations;
  assert.equal((await system.runWorkflow("afterSettle", { handlers: {} })).skipped, true);
  assert.equal(system.log.list().filter(e => e.kind === "receipt").length, count);
  assert.equal(system.store.stats("orchestration", "entry_test")?.total.invocations, invocations);
});

test("workflow-ts-v1 rejects sandbox violations and terminates infinite CPU or RPC loops", async () => {
  const compiledV0 = await core.compileWorkflow(core.DEFAULT_WORKFLOW_V0);
  assert.equal(compiledV0.entrypoints.solveStep, true);
  assert.equal(compiledV0.entrypoints.afterSettle, true);

  await assert.rejects(
    core.compileWorkflow(`// workflow-ts-v1\nconst fs = require("node:fs");\nexport async function solveStep() { return null; }`),
    /forbidden/,
  );

  // CPU infinite loop interrupted within worker CPU budget
  const infLoopWf = `// workflow-ts-v1
import type { WorkflowCtx } from "@harness/workflow";
export async function solveStep(_ctx: WorkflowCtx) {
  while (true) {}
}`;
  const compiledInf = await core.compileWorkflow(infLoopWf);
  const emptySnapshot: core.WorkflowSnapshot = {
    state: { unitId: 1, phase: "EXPLORE", invalidStreak: 0, noProgressStreak: 0, contradictions: 0, facts: [], supportedLaws: [], hypotheses: [], refuted: [], refutedIds: [], hypothesisIds: [] },
    components: [],
    matched: { skill: [], prompt: [] },
  };
  await assert.rejects(
    core.executeWorkflow({ compiled: compiledInf, entrypoint: "solveStep", snapshot: emptySnapshot, handlers: {}, timeoutMs: 3000 }),
    /interrupted|failed/,
  );

  // Excessive RPC loop stopped by maxOps guardrail
  const rpcLoopWf = `// workflow-ts-v1
import type { WorkflowCtx } from "@harness/workflow";
export async function solveStep(ctx: WorkflowCtx) {
  for (let i = 0; i < 10; i++) {
    const r = await ctx.step({});
    if (!r.ok) return r;
  }
  return await ctx.submit({ done: true });
}`;
  const compiledRpcLoop = await core.compileWorkflow(rpcLoopWf);
  const rpcOut = await core.executeWorkflow({
    compiled: compiledRpcLoop,
    entrypoint: "solveStep",
    snapshot: emptySnapshot,
    handlers: { step: () => ({ ok: true, value: { code: "x" } }) },
    maxOps: 3,
    timeoutMs: 3000,
  });
  assert.equal(rpcOut.ops.length, 3);
  assert.equal((rpcOut.value as { ok?: boolean; error?: string }).ok, false);
  assert.match((rpcOut.value as { error?: string }).error ?? "", /op budget exceeded/);
});

test("workflow abort aborts and awaits in-flight RPC handlers before rejecting", async () => {
  const compiled = await core.compileWorkflow(`// workflow-ts-v1
import type { WorkflowCtx } from "@harness/workflow";
export async function solveStep(ctx: WorkflowCtx) {
  const r = await ctx.step({});
  return ctx.submit(r.value);
}`);
  const snapshot: core.WorkflowSnapshot = {
    state: { unitId: 1, phase: "EXPLORE", invalidStreak: 0, noProgressStreak: 0, contradictions: 0, facts: [], supportedLaws: [], hypotheses: [], refuted: [], refutedIds: [], hypothesisIds: [] },
    components: [],
    matched: { skill: [], prompt: [] },
  };
  let handlerAborted = false;
  let handlerSettled = false;
  let handlerStarted!: () => void;
  const started = new Promise<void>(resolve => { handlerStarted = resolve; });
  const abortCtl = new AbortController();
  const running = core.executeWorkflow({
    compiled,
    entrypoint: "solveStep",
    snapshot,
    signal: abortCtl.signal,
    handlers: {
      step: (_options, signal) => new Promise(resolve => {
        if (signal?.aborted) handlerAborted = true;
        signal?.addEventListener("abort", () => { handlerAborted = true; setTimeout(() => { handlerSettled = true; resolve({ ok: false, error: "aborted" }); }, 10); });
        handlerStarted();
      }),
    },
    timeoutMs: 5000,
  });
  await started;
  abortCtl.abort();
  await assert.rejects(running, /workflow aborted/);
  assert.equal(handlerAborted, true, "in-flight handlers receive the abort signal");
  assert.equal(handlerSettled, true, "the workflow rejects only after in-flight handlers settle");
});

test("DEFAULT_WORKFLOW_V0 drives L3 auto-mount, L1 invariant repair, null-safe tool fault tolerance, and L4 sliced afterSettle", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wf-v0-run-"));
  const system = core.createSelfEvolutionSystem({
    adapter: makeMinimalAdapter(),
    runDir: dir,
  });
  system.append([{ unitId: 1, actor: "system", kind: "unit_outcome", provenance: "evaluator", payload: { unitId: 1, valid: false, noProgress: false, summary: "bad syntax" } }]);
  await system.publish({ kind: "skill", name: "repair_playbook", body: "Check boundaries before submit.", summary: "Boundary repair", scope: "run", when: "invalid_streak>=1" });
  await system.publish({
    kind: "tool", name: "shape_invariant", body: "def shape_invariant(a):\n    return {'ok': True}", scope: "run",
    host: { binding_state: "bound", auto_scope: { workspace: true, role: "invariant", readonly: true } },
  });
  await system.publish({
    kind: "tool", name: "flaky_invariant", body: "def flaky_invariant(a):\n    return {'ok': True}", scope: "run",
    host: { binding_state: "bound", auto_scope: { workspace: true, role: "invariant" } },
  });
  await system.publish({ kind: "subagent", name: "diag", body: "Diagnose root cause.", scope: "run" });
  await system.publish({ kind: "memory", name: "h_one", body: "hypothesis 1", scope: "run" });
  system.activate();

  const seenSteps: Array<{ skills?: string[]; feedback?: unknown }> = [];
  let submitted: unknown;
  const solveRes = await system.runWorkflow("solveStep", {
    handlers: {
      step: opts => {
        seenSteps.push({ skills: opts.skills, feedback: opts.feedback });
        return { ok: true, value: { code: opts.feedback ? "fixed_code()" : "draft_code()" } };
      },
      runTool: ({ name }) => {
        if (name === "flaky_invariant") throw new Error("transient sandbox crash");
        if (name === "shape_invariant") return { ok: true, value: { ok: seenSteps.length > 1, reason: "shape mismatch" } };
        return { ok: true, value: { ok: true } };
      },
      submit: payload => { submitted = payload; return { ok: true, value: payload }; },
    },
  });

  // 1) Matched L3 skill passed into step, 2) invariant failure + throwing tool did not crash and triggered 1 repair step
  assert.equal(seenSteps.length, 2);
  assert.deepEqual(seenSteps[0].skills, ["repair_playbook"]);
  assert.ok(seenSteps[1].feedback);
  assert.deepEqual(submitted, { code: "fixed_code()" });
  assert.ok(solveRes.ops.some(op => op.op === "runTool" && !op.ok));

  // afterSettle dispatches L4 subagent with L2 hypothesis + readonly tool slice and triggers evolve
  let capturedAgent: Record<string, unknown> | undefined;
  let capturedEvolve: Record<string, unknown> | undefined;
  await system.runWorkflow("afterSettle", {
    outcome: { unitId: 1, valid: false, summary: "invalid" },
    handlers: {
      runAgent: input => { capturedAgent = input as unknown as Record<string, unknown>; return { ok: true, value: { verdict: "need check" } }; },
      evolve: opts => { capturedEvolve = opts as unknown as Record<string, unknown>; return { ok: true, value: { scheduled: true } }; },
    },
  });
  assert.equal(capturedAgent?.name, "diag");
  assert.deepEqual(capturedAgent?.memories, ["h_one"]);
  assert.deepEqual(capturedAgent?.tools, ["shape_invariant"]);
  assert.equal(capturedAgent?.readonlyVerify, true);
  assert.equal(capturedEvolve?.trigger, "invalid");
  assert.deepEqual(capturedEvolve?.inquiry, { verdict: "need check" });
});

test("workflow replay records no_change and promotes only after deterministic comparison", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wf-prepromotion-"));
  const samples: core.WorkflowReplaySample[] = [
    { id: "sample-1", artifactHash: "artifact-1", input: { task: "one" }, expectedValid: true, provenance: "test" },
  ];
  const seen: Array<{ source: string; id: string; input: unknown }> = [];
  const system = core.createSelfEvolutionSystem({ adapter: makeMinimalAdapter(), runDir: dir,
    workflowTrial: { sampleVersion: "v1", samples, replay: async (source, sample) => {
      seen.push({ source, id: sample.id, input: sample.input });
      return { valid: true, score: source === core.DEFAULT_WORKFLOW_V0 ? 1 : 2 };
    } } });
  const noChange = await system.evaluateWorkflowCandidate();
  assert.equal(noChange.decision, "no_change");
  assert.equal(system.log.list().filter(event => event.kind === "workflow_trial").length, 1);
  assert.equal(system.store.list().filter(item => item.kind === "orchestration").length, 0);

  const invalid = await system.evaluateWorkflowCandidate({ name: "invalid_workflow", body: "// workflow-ts-v1\\nexport async function solveStep( {" });
  assert.equal(invalid.decision, "inconclusive");
  assert.equal(seen.length, 0);
  assert.equal(system.activeWorkflow().isDefault, true);

  const body = `// workflow-ts-v1\nimport type { WorkflowCtx } from "@harness/workflow";\nexport async function solveStep(ctx: WorkflowCtx) { return await ctx.submit({ ok: true }); }`;
  const decision = await system.evaluateWorkflowCandidate({ name: "candidate_workflow", body });
  assert.equal(decision.decision, "promoted");
  assert.deepEqual(seen.map(call => [call.id, call.input]), [["sample-1", samples[0].input], ["sample-1", samples[0].input]]);
  assert.equal(system.activeWorkflow().isDefault, true);
  assert.equal(system.store.current("orchestration", "candidate_workflow")?.body, body);
  assert.equal(system.log.list().filter(event => event.kind === "workflow_trial").length, 3);
  const record = system.log.list().filter(event => event.kind === "workflow_trial").at(-1)!.payload;
  assert.equal(record.sampleVersion, "v1");
  assert.equal(record.decision, "promoted");
  assert.ok(typeof record.baselineHash === "string");
  assert.ok(typeof record.candidateHash === "string");
  assert.deepEqual((record.baseline as Array<{ sampleId: string }>).map(item => item.sampleId), ["sample-1"]);
  assert.deepEqual((record.candidate as Array<{ sampleId: string }>).map(item => item.sampleId), ["sample-1"]);
  system.activate();
  assert.equal(system.activeWorkflow().name, "candidate_workflow");
});

test("workflow replay failures preserve the active workflow and persist isolated trial evidence", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wf-replay-failure-"));
  const candidateBody = `// workflow-ts-v1\nimport type { WorkflowCtx } from "@harness/workflow";\nexport async function solveStep(ctx: WorkflowCtx) { return await ctx.submit({ ok: true }); }`;
  const samples: core.WorkflowReplaySample[] = [
    { id: "s1", artifactHash: "a1", input: { task: 1 }, expectedValid: true, provenance: "test" },
    { id: "s2", artifactHash: "a2", input: { task: 2 }, expectedValid: true, provenance: "test" },
  ];
  let candidateCalls = 0;
  const system = core.createSelfEvolutionSystem({ adapter: makeMinimalAdapter(), runDir: dir,
    workflowTrial: { sampleVersion: "v7", samples, replay: async source => {
      if (source === candidateBody && ++candidateCalls === 2) throw new Error("second candidate replay failed");
      return { valid: true, score: source === core.DEFAULT_WORKFLOW_V0 ? 1 : 2 };
    } } });

  const interrupted = await system.evaluateWorkflowCandidate({ name: "interrupted", body: candidateBody });
  assert.equal(interrupted.decision, "inconclusive");
  assert.equal(interrupted.reason, "second candidate replay failed");
  assert.equal(system.activeWorkflow().isDefault, true);
  assert.equal(system.store.current("orchestration", "interrupted"), undefined);

  const reopened = core.createSelfEvolutionSystem({ adapter: makeMinimalAdapter(), runDir: dir,
    workflowTrial: { sampleVersion: "v8", samples: [], replay: async () => ({ valid: true, score: 0 }) } });
  const evidence = reopened.log.list().filter(event => event.kind === "workflow_trial");
  assert.equal(evidence.length, 1);
  assert.equal(evidence[0].payload.decision, "inconclusive");
  assert.equal(evidence[0].payload.sampleVersion, "v7");
  assert.equal(reopened.activeWorkflow().isDefault, true);
});

test("invalid pinned samples and non-finite replay scores never publish workflow candidates", async () => {
  const candidateBody = `// workflow-ts-v1\nimport type { WorkflowCtx } from "@harness/workflow";\nexport async function solveStep(ctx: WorkflowCtx) { return await ctx.submit({ ok: true }); }`;
  const sample: core.WorkflowReplaySample = { id: "s1", artifactHash: "a1", input: {}, expectedValid: true, provenance: "test" };
  const cases: Array<{ samples: core.WorkflowReplaySample[]; replay: (source: string) => Promise<{ valid: boolean; score: number }> }> = [
    { samples: [sample, { ...sample }], replay: async () => ({ valid: true, score: 1 }) },
    { samples: [sample], replay: async () => ({ valid: true, score: Number.POSITIVE_INFINITY }) },
  ];
  for (const [index, scenario] of cases.entries()) {
    const system = core.createSelfEvolutionSystem({ adapter: makeMinimalAdapter(), runDir: mkdtempSync(join(tmpdir(), `wf-invalid-case-${index}-`)),
      workflowTrial: { sampleVersion: `case-${index}`, samples: scenario.samples, replay: async source => scenario.replay(source) } });
    const decision = await system.evaluateWorkflowCandidate({ name: `invalid-${index}`, body: candidateBody });
    assert.equal(decision.decision, "inconclusive");
    assert.equal(system.store.current("orchestration", `invalid-${index}`), undefined);
    assert.equal(system.activeWorkflow().isDefault, true);
  }
});

test("Agent workflow v0 -> v1 publication runs zero-LLM dryRun and TrialController rolls back regressed v1", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wf-trial-rollback-"));
  const system = core.createSelfEvolutionSystem({
    adapter: makeMinimalAdapter(),
    runDir: dir,
    trialWindow: 2,
    trialBaselineScore: 10,
    dryRun: { enabled: true },
  });

  // Workflow that forgets to call ctx.step or ctx.submit fails zero-LLM dryRun
  await assert.rejects(
    applySystemChanges(system,[{
      op: "add", kind: "orchestration", name: "main_wf", layer: "L5", summary: "bad noop wf",
      body: `// workflow-ts-v1
import type { WorkflowCtx } from "@harness/workflow";
export async function solveStep(_ctx: WorkflowCtx) { return { noop: true }; }`,
    }]),
    /solveStep must issue at least one ctx\.step or ctx\.submit/,
  );

  // Valid custom workflow v1 passes compile + dryRun, activates, and takes over activeWorkflow()
  const v1Body = `// workflow-ts-v1
import type { WorkflowCtx } from "@harness/workflow";
export async function solveStep(ctx: WorkflowCtx) {
  const d = await ctx.step({ instruction: "custom v1" });
  return await ctx.submit({ custom: true, draft: d.value });
}`;
  await applySystemChanges(system,[{ op: "add", kind: "orchestration", name: "main_wf", layer: "L5", summary: "custom v1", body: v1Body }]);
  system.activate();
  assert.equal(system.activeWorkflow().isDefault, false);
  assert.equal(system.activeWorkflow().name, "main_wf");

  // Regressing units trigger TrialController rollback to default workflow
  system.close({ unitId: 1, valid: true, score: 5 });
  system.close({ unitId: 2, valid: true, score: 4 });
  assert.equal(system.trials.current("orchestration")?.status, "rolled_back");
  assert.equal(system.activeWorkflow().isDefault, true);
});

test("De-ruleification default allows revising unexercised skill & unverified memory beyond v3", async () => {
  const dir = mkdtempSync(join(tmpdir(), "derule-default-"));
  const system = core.createSelfEvolutionSystem({ adapter: makeMinimalAdapter(), runDir: dir });

  await applySystemChanges(system,[{ op: "add", kind: "skill", name: "draft_skill", body: "v1", summary: "s1" }]);
  // No error when revising unexercised skill under default enforceUsageForRevise="off"
  const [revisedSkill] = await applySystemChanges(system,[{ op: "revise", kind: "skill", name: "draft_skill", body: "v2", summary: "s2" }]);
  assert.equal(revisedSkill.version, 2);

  await applySystemChanges(system,[{ op: "add", kind: "memory", name: "notes", body: "m1", summary: "m1" }]);
  await applySystemChanges(system,[{ op: "revise", kind: "memory", name: "notes", body: "m2", summary: "m2" }]);
  await applySystemChanges(system,[{ op: "revise", kind: "memory", name: "notes", body: "m3", summary: "m3" }]);
  const [m4] = await applySystemChanges(system,[{ op: "revise", kind: "memory", name: "notes", body: "m4", summary: "m4" }]);
  assert.equal(m4.version, 4);
  assert.equal(system.worldState().hypotheses[0]?.revisions, 4);
});

test("host_serve integrates workflow solveStep with invariant repair, L4 Harness-sliced consult, and transparent evolve prompt", async () => {
  const root = mkdtempSync(join(tmpdir(), "host-serve-wf-"));
  const components = new core.LayeredComponents(join(root, "harness", "components"));
  await components.reflect("add", "memory", "known_bound", "Always validate array bounds.", "Bounds memory");
  await components.reflect("add", "skill", "bounds_skill", "Inspect bounds first.", "Bounds skill", undefined, undefined, { when: "always" });
  await components.reflect("add", "subagent", "critic_agent", "Verify hypotheses rigorously.", "Critic");
  await components.reflect("add", "tool", "require_nonzero", "def require_nonzero(args):\n    code = args.get('code', '')\n    return {'ok': 'VALID_FLAG' in code, 'error': 'missing VALID_FLAG'}", "Nonzero invariant", undefined, undefined, {
    layer: "L1", scope: "run", _host: { binding_state: "bound", auto_scope: { workspace: true, role: "invariant" } },
  });

  let callIndex = 0;
  const seenPayloads: Array<{ scope: string; messages: Array<{ role: string; content: string }> }> = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const payload = JSON.parse(body);
    const msgs = payload.messages as Array<{ role: string; content: string }>;
    callIndex++;
    seenPayloads.push({ scope: msgs[0]?.content.includes("Verify hypotheses rigorously") ? "consult" : "main", messages: msgs });
    res.setHeader("Content-Type", "application/json");
    let content = "";
    if (callIndex === 1) {
      // First call inside solveStep asks for L4 Harness-sliced consult
      content = JSON.stringify({
        action: {
          op: "consult",
          name: "critic_agent",
          question: "Should VALID_FLAG be included?",
          memories: ["known_bound"],
          skills: ["bounds_skill"],
        },
      });
    } else if (callIndex === 2) {
      // Subagent consult response
      content = "Yes, check known_bound and add VALID_FLAG.";
    } else if (callIndex === 3) {
      // Draft missing VALID_FLAG -> triggers L1 invariant failure in DEFAULT_WORKFLOW_V0
      content = JSON.stringify({ code: "int x = 0;", decision: "initial draft" });
    } else if (callIndex === 4) {
      // Repair step inside DEFAULT_WORKFLOW_V0 fixes draft
      content = JSON.stringify({ code: "int x = 1; // VALID_FLAG", decision: "repaired invariant" });
    } else {
      // Evolve turn
      content = JSON.stringify({ changes: [] });
    }
    res.end(JSON.stringify({ choices: [{ message: { content } }] }));
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  const apiBase = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    const out = await invokeServeRuntime({
      root,
      op: "propose",
      use_workflow: true,
      python_workspace: true,
      python_wasi: true,
      task: "Fix sample kernel",
      code: "int x = 0;",
      history: "",
      model: "scripted",
      max_tokens: 256,
      max_turns: 3,
      remaining_model_calls: 6,
      api_base: apiBase,
    });
    assert.equal(out.runtime_error, undefined);
    assert.equal(out.code, "int x = 1; // VALID_FLAG");
    assert.ok(Array.isArray(out.workflow_ops) && out.workflow_ops.some((op: any) => op.op === "runTool"));
    assert.ok(Array.isArray(out.workflow_ops) && out.workflow_ops.some((op: any) => op.op === "submit"));

    // Verify L4 consult received sliced L2 memory & L3 skill
    const consultPayload = seenPayloads.find(p => p.scope === "consult");
    assert.ok(consultPayload);
    const consultUser = consultPayload.messages.map(m => m.content).join("\n");
    assert.match(consultUser, /SLICED L2 memory\/known_bound@v1/);
    assert.match(consultUser, /SLICED L3 skill\/bounds_skill@v1/);

    // Verify main propose received auto-mounted L3 skill body and epistemic_status from consult
    const firstMainUser = seenPayloads[0].messages.map(m => m.content).join("\n");
    assert.match(firstMainUser, /auto-mounted \[when=always\]\] Inspect bounds first\./);
    assert.match(seenPayloads[2].messages.map(m => m.content).join("\n"), /"epistemic_status":"unverified_opinion"/);

    // Verify evolve surfaces WorldState + transparent DEFAULT_WORKFLOW_V0
    const evolveOut = await invokeServeRuntime({
      root,
      op: "evolve",
      task: "Fix sample kernel",
      history: "iter 1",
      feedback: { valid: false, score: 0 },
      model: "scripted",
      max_tokens: 256,
      remaining_model_calls: 2,
      api_base: apiBase,
    });
    assert.equal(evolveOut.runtime_error, undefined);
    const evolveUser = seenPayloads.at(-1)!.messages.map(m => m.content).join("\n");
    assert.match(evolveUser, /WorldStateSnapshot:/);
    assert.match(evolveUser, /Active workflow \(L5 default@v0 \[default\]; editable via \/\/ workflow-ts-v1; read_component for full source\)/);
    assert.match(evolveUser, /export async function solveStep/);
  } finally {
    server.close();
  }
});

test("seeded method prior is idempotent and rides the plan condition only", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wf-method-seed-"));
  const first = core.createSelfEvolutionSystem({ adapter: makeMinimalAdapter(), runDir: dir, seedMethodSkill: true });
  const seeded = first.store.current("skill", "method_loop");
  assert.ok(seeded, "seeded skill must exist");
  assert.equal(seeded?.layer, "L4");
  assert.equal(first.store.list("skill").length, 1);

  const reopened = core.createSelfEvolutionSystem({ adapter: makeMinimalAdapter(), runDir: dir, seedMethodSkill: true });
  assert.equal(reopened.store.list("skill").length, 1, "seeding must not add a second version");
  assert.equal(reopened.store.current("skill", "method_loop")?.version, seeded?.version);

  const empty = reopened.worldState({ noProgressStreak: 0 });
  assert.deepEqual(reopened.matchedComponents("skill", empty).map(item => item.name), ["method_loop"]);
  const withHypothesis = { ...empty, hypotheses: [{ name: "h", version: 1, revisions: 0 }] as typeof empty.hypotheses };
  assert.deepEqual(reopened.matchedComponents("skill", withHypothesis).map(item => item.name), []);
  assert.deepEqual(reopened.matchedComponents("skill", { ...withHypothesis, noProgressStreak: 1 }).map(item => item.name), ["method_loop"]);

  const off = core.createSelfEvolutionSystem({ adapter: makeMinimalAdapter(), runDir: mkdtempSync(join(tmpdir(), "wf-method-off-")) });
  assert.equal(off.store.list("skill").length, 0, "seeding is opt-in for direct kernel users");
});

test("DEFAULT_WORKFLOW_V0 plans only when the evidence base is empty or progress stalled, and the seeded method rides that stage", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wf-plan-stage-"));
  const system = core.createSelfEvolutionSystem({ adapter: makeMinimalAdapter(), runDir: dir, seedMethodSkill: true });
  const planStep = async (noProgressStreak?: number) => {
    const steps: Array<{ skills?: string[]; instruction?: string; effort?: string }> = [];
    await system.runWorkflow("solveStep", {
      noProgressStreak,
      handlers: {
        step: opts => { steps.push({ skills: opts.skills, instruction: opts.instruction, effort: opts.effort }); return { ok: true, value: { code: "x" } }; },
        submit: payload => ({ ok: true, value: payload }),
      },
    });
    return steps[0];
  };

  const planning = await planStep();
  assert.match(planning?.instruction ?? "", /Default plan, not a required form/);
  assert.equal(planning?.effort, undefined, "the workflow must not supply an effort override");
  assert.deepEqual(planning?.skills, ["method_loop"]);

  await system.publish({ kind: "memory", name: "h_one", body: "hypothesis 1", scope: "run" });
  const settled = await planStep();
  assert.equal(settled?.instruction, undefined, "a live hypothesis with progress must not pay the plan turn");
  assert.equal(settled?.effort, undefined);
  assert.deepEqual(settled?.skills, []);

  const stalled = await planStep(1);
  assert.match(stalled?.instruction ?? "", /Default plan, not a required form/);
  assert.match(stalled?.instruction ?? "", /guidance, not as a check/);
  assert.match(stalled?.instruction ?? "", /Learn from successes and surprises/);
  assert.equal(stalled?.effort, undefined);
  assert.throws(() => core.applyWorkflowPatch(core.DEFAULT_WORKFLOW_V0, { stepEffort: "low" }), /invalid workflow patch: stepEffort/);
});

test("the plan stage carries a patchable method slot and both decision-point entries, and mounts a skill only when its declared when matches", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wf-plan-method-"));
  const system = core.createSelfEvolutionSystem({ adapter: makeMinimalAdapter(), runDir: dir, seedMethodSkill: true });
  const planStep = async () => {
    const steps: Array<{ skills?: string[]; instruction?: string }> = [];
    await system.runWorkflow("solveStep", {
      handlers: {
        step: opts => { steps.push({ skills: opts.skills, instruction: opts.instruction }); return { ok: true, value: { code: "x" } }; },
        submit: payload => ({ ok: true, value: payload }),
      },
    });
    return steps[0];
  };

  const before = await planStep();
  assert.match(before?.instruction ?? "", /Default plan, not a required form/);
  assert.match(before?.instruction ?? "", /guidance, not as a check/);
  assert.match(before?.instruction ?? "", /subagent/);
  assert.match(before?.instruction ?? "", /workflow declares the loop/);
  assert.match(before?.instruction ?? "", /publish that workflow now so the next request runs it/);
  assert.match(before?.instruction ?? "", /where it already matches, say so in one line/);

  // One patch key replaces the plan-stage method text; the decision entries stay reachable.
  await system.applyChanges([{ op: "revise", kind: "orchestration", name: "plan_method_patch", layer: "L5",
    workflow_patch: { planMethod: "Name the falsifier before the observation." },
    rationale: "the plan-stage method text is one config key", use_when: "the default method under-specifies the plan turn",
    expectation: "the plan stage states the patched method and keeps both decision-point entries" }]);
  system.activate(); // host_serve activates at each request boundary, so a publication steers the next request
  assert.equal(system.activeWorkflow().isDefault, false);
  const after = await planStep();
  assert.match(after?.instruction ?? "", /Name the falsifier before the observation\./);
  assert.doesNotMatch(after?.instruction ?? "", /Default plan, not a required form/);

  // Skills mount by their own declared when: an L4 method whose trigger does not match is not
  // force-mounted, and stays discoverable in the component index instead.
  await system.publish({ kind: "skill", name: "falsifier_first", body: "Prefer the observation that can refute the leading explanation.",
    layer: "L4", scope: "run", summary: "falsifier first", when: "never" });
  system.activate();
  const withMethod = await planStep();
  assert.ok(withMethod?.skills?.includes("method_loop"), `plan stage keeps the method whose when matches: ${withMethod?.skills?.join(",")}`);
  assert.ok(!withMethod?.skills?.includes("falsifier_first"), `plan stage must respect the declared when: ${withMethod?.skills?.join(",")}`);
  assert.ok(system.store.list("skill").some(item => item.name === "falsifier_first" && item.retired !== true),
    "a skill whose when does not match stays discoverable in the component index");
});

test("workflow publication runs the pinned replay before an edited workflow can steer the loop", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wf-publish-replay-"));
  const samples: core.WorkflowReplaySample[] = [
    { id: "s1", artifactHash: "a1", input: { task: 1 }, expectedValid: true, provenance: "test" },
  ];
  const replay = async (source: string) => ({ valid: true, score: source === core.DEFAULT_WORKFLOW_V0 ? 1 : 2 });
  const system = core.createSelfEvolutionSystem({ adapter: makeMinimalAdapter(), runDir: dir,
    workflowTrial: { sampleVersion: "v1", samples, replay } });
  const body = `// workflow-ts-v1\nimport type { WorkflowCtx } from "@harness/workflow";\nexport async function solveStep(ctx: WorkflowCtx) { return await ctx.submit({ ok: true }); }`;

  await system.publish({ kind: "orchestration", name: "better_workflow", body, summary: "replay wins", layer: "L5", scope: "run" });
  assert.ok(system.store.current("orchestration", "better_workflow"));
  assert.equal(system.log.list().filter(event => event.kind === "workflow_trial").at(-1)!.payload.decision, "promoted");

  const regressing = core.createSelfEvolutionSystem({ adapter: makeMinimalAdapter(), runDir: mkdtempSync(join(tmpdir(), "wf-publish-replay-bad-")),
    workflowTrial: { sampleVersion: "v1", samples, replay: async source => ({ valid: true, score: source === core.DEFAULT_WORKFLOW_V0 ? 2 : 1 }) } });
  await assert.rejects(
    regressing.publish({ kind: "orchestration", name: "worse_workflow", body, summary: "replay loses", layer: "L5", scope: "run" }),
    /workflow replay rejected publication \(rejected\)/,
  );
  assert.equal(regressing.store.current("orchestration", "worse_workflow"), undefined);
  assert.equal(regressing.activeWorkflow().isDefault, true);
});

test("evolve prompt isolates the built-in method while retaining L4 and L5 editing", async () => {
  const capture = async (seed: boolean) => {
    const root = mkdtempSync(join(tmpdir(), seed ? "evolve-method-on-" : "evolve-method-off-"));
    const seen: string[] = [];
    const server = createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      const payload = JSON.parse(body);
      seen.push((payload.messages as Array<{ content: string }>).map(m => m.content).join("\n"));
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ choices: [{ message: { content: '{"changes":[]}' } }] }));
    });
    await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
    try {
      const out = await invokeServeRuntime({ root, op: "evolve", task: "Fix sample kernel",
        history: "", feedback: { valid: true, improved: false, score: 0.5 }, model: "scripted",
        max_tokens: 256, max_turns: 1, remaining_model_calls: 1,
        api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
        ...(seed ? {} : { seed_method_skill: false }),
      });
      assert.equal(out.runtime_error, undefined);
    } finally { server.close(); }
    assert.ok(seen.length > 0, "evolve must reach the model");
    return seen[0];
  };
  const on = await capture(true);
  assert.match(on, /Default plan, not a required form|guidance, not as a check/);
  const off = await capture(false);
  assert.doesNotMatch(off, /method_loop|Default plan, not a required form|guidance, not as a check|act directly on the most likely move|Learn from successes and surprises|EXPECTING:|falsifiable expectation|excluded alternatives|hypothesis discipline|methodological gap|single-factor discipline|one factor|confounded multi-factor|treat gains and plateaus alike as hypotheses/i);
  assert.match(off, /Active workflow \(L5/);
  assert.match(off, /kind":"orchestration"|kind=\"orchestration\"/);
  assert.match(off, /Keep L4 subagent and L5 workflow editing available/);
  assert.match(off, /"op":"consult"/);
});

test("serve path shows the kernel-seeded method prior in the first prompt and hides it when seeding is off", async () => {
  const capture = async (seed: boolean) => {
    const root = mkdtempSync(join(tmpdir(), seed ? "serve-seed-on-" : "serve-seed-off-"));
    const seen: string[] = [];
    const server = createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      const payload = JSON.parse(body);
      seen.push((payload.messages as Array<{ content: string }>).map(m => m.content).join("\n"));
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ code: "int x = 1;" }) } }] }));
    });
    await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
    const apiBase = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    try {
      const out = await invokeServeRuntime({
        root, op: "propose", use_workflow: true, task: "Fix sample kernel", code: "",
        history: "", model: "scripted", max_tokens: 256, max_turns: 1,
        remaining_model_calls: 2, api_base: apiBase,
        ...(seed ? {} : { seed_method_skill: false }),
      });
      assert.equal(out.runtime_error, undefined);
    } finally {
      server.close();
    }
    return { prompt: seen.join("\n"), seeded: existsSync(join(root, "harness", "components", "skill", "method_loop", "v1.json")) };
  };

  const on = await capture(true);
  assert.equal(on.seeded, true, "seed is published on a fresh run dir");
  assert.match(on.prompt, /skill\/method_loop/, "a component the kernel writes at construction must reach the first prompt");
  // The plan stage reaches the first model turn with both decision-point entries, seeded or not.
  assert.match(on.prompt, /Two moves are available before acting/);
  assert.match(on.prompt, /Delegate a bounded check, comparison, or lookup to a subagent/);
  assert.match(on.prompt, /publish that workflow now so the next request runs it/);

  const off = await capture(false);
  assert.equal(off.seeded, false, "seed_method_skill:false writes nothing");
  assert.doesNotMatch(off.prompt, /method_loop/);
  assert.doesNotMatch(off.prompt, /Default plan, not a required form|guidance, not as a check|act directly on the most likely move|Learn from successes and surprises|EXPECTING:|falsifiable expectation|state a falsifiable expectation|excluded alternatives|hypothesis discipline|methodological gap|single-factor discipline/, "methodology-off must not expose the built-in scientific method");
  assert.match(off.prompt, /Plan stage\./, "methodology-off retains the L5 planning decision");
  assert.match(off.prompt, /publish that workflow now so the next request runs it/, "methodology-off retains the L5 workflow entry");
});

test("the workflow lifecycle timer follows the request's model budget instead of a fixed cap", () => {
  // One 20-minute model call across four turns: the old fixed 120s timer aborted calls the request allowed.
  assert.equal(core.workflowBudgetMs({ timeoutMs: 1_200_000, maxTurns: 4 }), 4 * 1_200_000 + 60_000);
  // An unbounded per-call budget means no timer at all.
  assert.equal(core.workflowBudgetMs({ timeoutMs: null, maxTurns: 4 }), Infinity);
  // The remaining wall budget is the outer bound, floored so the workflow still fails on its own terms.
  assert.equal(core.workflowBudgetMs({ timeoutMs: 1_200_000, maxTurns: 4, maxWallMs: 90_000, elapsedMs: 30_000 }), 60_000);
  assert.equal(core.workflowBudgetMs({ timeoutMs: 1_200_000, maxTurns: 4, maxWallMs: 10_000, elapsedMs: 30_000 }), 1_000);
  // A host that sends no budget keeps the previous conservative allowance.
  assert.equal(core.workflowBudgetMs(), 120_000);
});

test("the workflow lifecycle timer covers a full retry chain within each turn", () => {
  // Each attempt of a model call can run the full timeoutMs before the host retries,
  // so one turn's worst case is timeoutMs * (retries + 1). With timeoutMs=300000,
  // retries=3 and maxTurns=4, the old formula (perCall * turns + slack) was less than
  // a single turn's retry chain (4 * 300000 = 1,200,000), so one retry chain alone
  // consumed 95% of the 1,260,000 ms budget and later turns were always cut off.
  const retried = core.workflowBudgetMs({ timeoutMs: 300_000, retries: 3, maxTurns: 4 });
  assert.equal(retried, 300_000 * 4 * 4 + 60_000);
  const legacy = 300_000 * 4 + 60_000; // old formula without the retry factor
  assert.ok(retried > legacy, "budget must exceed the old formula because one full retry chain (4 x 300000) already used 95% of it");
  assert.ok(retried > 4 * 300_000, "budget must cover one complete maxTurns turn retry chain without exhausting the whole allowance");
});

test("the workflow lifecycle timer ignores the retry factor unless retries are positive", () => {
  // Missing, null, and zero retries all mean one attempt per call: identical to the old behavior.
  assert.equal(core.workflowBudgetMs({ timeoutMs: 300_000, maxTurns: 4 }), 300_000 * 4 + 60_000);
  assert.equal(core.workflowBudgetMs({ timeoutMs: 300_000, retries: null, maxTurns: 4 }), 300_000 * 4 + 60_000);
  assert.equal(core.workflowBudgetMs({ timeoutMs: 300_000, retries: 0, maxTurns: 4 }), 300_000 * 4 + 60_000);
});

test("the workflow lifecycle timer keeps its infinity, wall-bound, and default-turn semantics", () => {
  // An unbounded per-call budget means no timer regardless of the retry factor.
  assert.equal(core.workflowBudgetMs({ timeoutMs: null, retries: 3, maxTurns: 4 }), Infinity);
  // A finite remaining wall budget is still the outer bound.
  assert.equal(core.workflowBudgetMs({ timeoutMs: 300_000, retries: 3, maxTurns: 4, maxWallMs: 90_000, elapsedMs: 30_000 }), 60_000);
  // The wall floor keeps the workflow failing on its own terms.
  assert.equal(core.workflowBudgetMs({ timeoutMs: 300_000, retries: 3, maxTurns: 4, maxWallMs: 10_000, elapsedMs: 30_000 }), 1_000);
  // maxTurns defaults to 1 even with retries.
  assert.equal(core.workflowBudgetMs({ timeoutMs: 300_000, retries: 3 }), 300_000 * 4 + 60_000);
});


test("plateau no-progress drives structural-switch planning and evolve focus deterministically", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wf-plateau-"));
  const system = core.createSelfEvolutionSystem({ adapter: makeMinimalAdapter(), runDir: dir });
  system.append([
    { unitId: 1, actor: "system", kind: "unit_outcome", provenance: "evaluator", payload: { unitId: 1, valid: true, noProgress: true, improved: false } },
    { unitId: 2, actor: "system", kind: "unit_outcome", provenance: "evaluator", payload: { unitId: 2, valid: true, noProgress: true, improved: false } },
  ]);
  let instruction = "";
  await system.runWorkflow("solveStep", { handlers: {
    step: opts => { instruction = opts.instruction ?? ""; return { ok: true, value: { code: "draft" } }; },
    submit: payload => ({ ok: true, value: payload }),
  } });
  assert.match(instruction, /Plateau evidence/i);
  assert.match(instruction, /non-best\/root branch|structural\/algorithm-family hypothesis switch/i);
  assert.doesNotMatch(instruction, /\b(ARC|grid|colour|color|game|JobShop|Quantum)\b/);

  let focus: unknown;
  await system.runWorkflow("afterSettle", {
    outcome: { unitId: 2, valid: true, improved: false, noProgress: true },
    handlers: {
      runAgent: () => ({ ok: true, value: { verdict: "plateau check" } }),
      evolve: opts => { focus = opts.focus; return { ok: true, value: { scheduled: true } }; },
    },
  });
  assert.deepEqual(focus, ["plateau", "structural_or_algorithm_family_switch", "reopen_non_best_or_root_branch"]);
});

test("method prior carries the WIP continuation and anti-ossification principles", () => {
  assert.match(METHOD_SKILL_BODY, /reproducible WIP artifact or isolating micro-test/i);
  assert.match(METHOD_SKILL_BODY, /falsifiable priors bounded by remaining budget/i);
  assert.doesNotMatch(METHOD_SKILL_BODY, /\b(ARC|grid|colour|color|game|SHA-NI|SHA256)\b/);
});

test("the active workflow is the most recently activated one, not the most recently first-published name", async () => {
  const system = core.createSelfEvolutionSystem({ adapter: makeMinimalAdapter(), runDir: mkdtempSync(join(tmpdir(), "wf-order-")) });
  const body = (note: string) => `// workflow-ts-v1\nexport const solveStep = async ctx => await ctx.step({ instruction: "${note}" });`;
  const write = async (op: string, name: string, note: string) => {
    await applySystemChanges(system, [{ op, kind: "orchestration", name, layer: "L5", summary: name, body: body(note) }]);
    system.activate();
  };
  await write("add", "first", "a");
  await write("add", "second", "b");
  assert.equal(system.activeWorkflow().name, "second");
  await write("revise", "first", "c");
  assert.equal(system.activeWorkflow().name, "first");
});

test("a rolled-back workflow keeps its standing over a rival that was activated earlier", async () => {
  const system = core.createSelfEvolutionSystem({ adapter: makeMinimalAdapter(), runDir: mkdtempSync(join(tmpdir(), "wf-restore-")) });
  const body = (note: string) => `// workflow-ts-v1\nexport const solveStep = async ctx => await ctx.step({ instruction: "${note}" });`;
  const write = async (op: string, name: string, note: string) => {
    await applySystemChanges(system, [{ op, kind: "orchestration", name, layer: "L5", summary: name, body: body(note) }]);
    system.activate();
  };
  await write("add", "rival", "a");
  await write("add", "subject", "b");
  await write("revise", "subject", "c");
  assert.equal(system.activeWorkflow().name, "subject");
  // A trial rollback restores straight through the store, so the restored head carries neither a
  // publication nor an activation event. Reverting the body must not hand selection to the rival.
  system.store.reflect("restore", "orchestration", "subject", undefined, "", 1);
  assert.equal(system.activeWorkflow().name, "subject");
});
