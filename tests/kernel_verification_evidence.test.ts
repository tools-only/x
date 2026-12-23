import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import * as core from "../packages/cognitive-harness/src/index.ts";

const adapter: core.DomainAdapter = {
  domainId: "toy",
  describe: () => ({ taskPrompt: "transform values", nativeTools: [], unitName: "item", budgets: {} }),
  onInput: () => [{ unitId: 1, actor: "task", kind: "input", payload: {} }],
  onReceipt: () => [],
  closeUnit: raw => ({ unitId: Number(raw), valid: true, done: true, failures: 0, score: 1, provenance: "evaluator", summary: "ok" }),
};

const memoryWithCheck = async (run: ReturnType<typeof core.createSelfEvolutionSystem>, body = "positive") => {
  await run.publish({ kind: "tool", name: "guard", body: "def guard(args):\n    return {}" });
  const memory = await run.publish({ kind: "memory", name: "claim", body, verify: { check: "tool:guard".replace("tool:", "check:tool:") } });
  run.activate();
  return memory;
};

test("a checker that only answers a local boolean never becomes a supported law", async () => {
  const run = core.createSelfEvolutionSystem({ adapter, runDir: mkdtempSync(join(tmpdir(), "kernel-evidence-bool-")),
    runTool: async item => item.name === "guard" ? { ok: true } : { summary: "folded" } });
  await memoryWithCheck(run);
  await run.receipt({});
  const state = run.worldState();
  assert.deepEqual(state.supportedLaws.map(item => item.name), []);
  assert.deepEqual(state.hypothesisIds, ["claim"]);
  const belief = state.hypotheses[0]!;
  assert.equal(belief.status, "hypothesis");
  // The checker's local boolean is preserved as a witness but not promoted to a conclusion.
  assert.equal(belief.checks?.[0]?.result, "unknown");
  assert.match(belief.checks?.[0]?.witness ?? "", /only a local boolean/);
  assert.equal(belief.coverage?.complete, false);
  assert.match(core.renderWorldState(state), /Checks \(1\): tool\/guard@v1:[0-9a-f]+ -> memory\/claim@v1:[0-9a-f]+ -> unknown \[coverage 1, incomplete\]/);
});

test("an explicit checker conclusion with coverage still settles a belief", async () => {
  const run = core.createSelfEvolutionSystem({ adapter, runDir: mkdtempSync(join(tmpdir(), "kernel-evidence-explicit-")),
    runTool: async item => item.name === "guard" ? { status: "supported", witness: "invariant held" } : { summary: "folded" } });
  await memoryWithCheck(run);
  await run.receipt({});
  const state = run.worldState();
  assert.deepEqual(state.supportedLaws.map(item => item.name), ["claim"]);
  const belief = state.supportedLaws[0]!;
  assert.equal(belief.checks?.[0]?.result, "supported");
  assert.equal(belief.coverage?.complete, true);
  assert.ok((belief.coverage?.evidenceRefs.length ?? 0) > 0);
  assert.match(core.renderWorldState(state), /SupportedLaws \(1\): claim@v1/);
});

test("an unavailable checker is missing coverage, not a passing verification", async () => {
  const run = core.createSelfEvolutionSystem({ adapter, runDir: mkdtempSync(join(tmpdir(), "kernel-evidence-missing-")),
    runTool: async () => ({ summary: "folded" }) });
  await run.publish({ kind: "tool", name: "guard", body: "def guard(args):\n    return {}" });
  await run.publish({ kind: "memory", name: "claim", body: "positive", verify: { check: "check:tool:absent" } });
  run.activate();
  await run.receipt({});
  const state = run.worldState();
  assert.deepEqual(state.supportedLaws, []);
  const belief = state.hypotheses[0]!;
  assert.equal(belief.coverage?.complete, false);
  assert.deepEqual(belief.coverage?.missing, ["check:tool:absent@unavailable"]);
  assert.equal(belief.checks?.[0]?.result, "unknown");
  // No evidence ref exists, so the control plane must not count a local verification.
  assert.equal(run.control.getControls().verifyBeforeSubmit === true ? run.control["localVerificationsThisUnit"] : 0, 0);
});

test("a precheck receipt records the inner failure instead of a clean local verification", async () => {
  const run = core.createSelfEvolutionSystem({ adapter, runDir: mkdtempSync(join(tmpdir(), "kernel-evidence-precheck-")) });
  const call = { name: "compile", op: "python_eval", isLocalVerification: true };
  run.control.afterToolCall(call, { ok: true, outcome: "ok", failure: "none" });
  assert.equal(run.control["localVerificationsThisUnit"], 1);
  // Outer `ok` with an inner compile failure must not advance the gate.
  run.control.afterToolCall(call, { ok: true, outcome: "inner_failure", failure: "compile", diagnostic: "SyntaxError: invalid syntax" });
  assert.equal(run.control["localVerificationsThisUnit"], 1);
  run.control.afterToolCall(call, { ok: false, error: "spawn ENOENT" });
  assert.equal(run.control["localVerificationsThisUnit"], 1);
});

test("kernel inner failure is recorded next to the outer receipt, not as a local verification", async () => {
  const root = mkdtempSync(join(tmpdir(), "kernel-evidence-inner-"));
  const trace = [];
  trace.push(core.classifyKernelRun({ error: null, rc: 2, text: "", published: [], invocations: [] }));
  trace.push(core.classifyKernelRun({ error: null, text: "49\n", published: [], invocations: [] }));
  trace.push(core.classifyKernelRun({ error: "SyntaxError: invalid syntax", text: "", published: [], invocations: [] }));
  assert.equal(trace[0]?.outcome, "inner_failure");
  assert.equal(trace[0]?.failure, "compile");
  assert.equal(trace[0]?.beforeExecution, true);
  assert.equal(core.supportsVerification({ error: null, rc: 2, text: "", published: [], invocations: [] }), false);
  assert.equal(core.supportsVerification({ error: null, text: "49\n", published: [], invocations: [] }), true);
  assert.equal(trace[2]?.failure, "compile");
  // The outer receipt stays untouched: only the classification says the cell failed.
  assert.equal(core.classifyKernelRun({ error: null, value: 49, published: [], invocations: [] }).outcome, "ok");
  assert.ok(root.length > 0);
});

test("checker verdicts spelled pass/failed/holds settle a belief without a new vocabulary", async () => {
  for (const [verdict, expected, bucket] of [
    [{ status: "pass", witness: "invariant held" }, "supported", "laws"],
    [{ result: "failed", reason: "counterexample at row 3" }, "counterexample", "refuted"],
    [{ verdict: "holds", witness: "checked 12 rows" }, "supported", "laws"],
    [{ ok: true, witness: "local gate passed" }, "supported", "laws"],
  ] as const) {
    const run = core.createSelfEvolutionSystem({ adapter, runDir: mkdtempSync(join(tmpdir(), `kernel-evidence-synonym-${expected}-`)),
      runTool: async item => item.name === "guard" ? { ...verdict } : { summary: "folded" } });
    await memoryWithCheck(run);
    await run.receipt({});
    const state = run.worldState();
    const belief = bucket === "refuted" ? state.refuted[0] : bucket === "laws" ? state.supportedLaws[0] : state.hypotheses[0];
    assert.ok(belief, `${bucket} missing for ${JSON.stringify(verdict)}`);
    assert.equal(belief.checks?.[0]?.result, expected, JSON.stringify(verdict));
    assert.equal(belief.coverage?.complete, true, JSON.stringify(verdict));
  }
});
test("a bare ok without a witness stays a local signal rather than a verdict", async () => {
  const run = core.createSelfEvolutionSystem({ adapter, runDir: mkdtempSync(join(tmpdir(), "kernel-evidence-oknowitness-")) ,
    runTool: async item => item.name === "guard" ? { ok: true } : { summary: "folded" } });
  await memoryWithCheck(run);
  await run.receipt({});
  const belief = run.worldState().hypotheses[0]!;
  assert.equal(belief.checks?.[0]?.result, "unknown");
  assert.equal(belief.coverage?.complete, false);
});

test("normalizeCheckVerdict supports string verdicts and string-array witnesses without weakening negative cases", () => {
  assert.deepEqual(core.normalizeCheckVerdict("supported"), { status: "supported", explicit: true });
  assert.deepEqual(core.normalizeCheckVerdict("counterexample: dup 7/9"), {
    status: "counterexample", witness: "dup 7/9", explicit: true, note: "normalized from string verdict",
  });
  assert.deepEqual(core.normalizeCheckVerdict("  PASS  "), {
    status: "supported", explicit: true, note: 'normalized from "PASS"',
  });
  assert.deepEqual(core.normalizeCheckVerdict({ verdict: "counterexample", problems: ["dup 7/9", "missing 30"] }), {
    status: "counterexample", witness: "dup 7/9; missing 30", explicit: true,
  });
  assert.deepEqual(core.normalizeCheckVerdict({ status: "counterexample", issues: ["bad row"] }), {
    status: "counterexample", witness: "bad row", explicit: true,
  });
  assert.deepEqual(core.normalizeCheckVerdict({ verdict: "supported", problems: [] }), {
    status: "supported", witness: undefined, explicit: true,
  });
  assert.equal(core.normalizeCheckVerdict("not a verdict").explicit, false);
  assert.equal(core.normalizeCheckVerdict({ done: true, issues: [] }).explicit, false);
  assert.equal(core.normalizeCheckVerdict({ ok: true, problems: [] }).explicit, false);
  assert.equal(core.normalizeCheckVerdict({ ok: true, problems: [] }).status, "unknown");
});
