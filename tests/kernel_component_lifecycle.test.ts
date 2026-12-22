import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { spawn } from "node:child_process";
import * as core from "../packages/cognitive-harness/src/index.ts";

function scoredAdapter(scores: Record<number, number>): core.DomainAdapter {
  return {
    domainId: "toy",
    describe: () => ({ taskPrompt: "transform values", nativeTools: [], unitName: "item", budgets: {} }),
    onInput: () => [], onReceipt: () => [],
    closeUnit: raw => ({ unitId: Number(raw), valid: true, done: false, failures: 0,
      score: scores[Number(raw)] ?? 0, provenance: "evaluator", summary: "ok" }),
  };
}

test("Step 3: non-advisory trials promote and roll back with bounded window", async () => {
  const run = core.createSelfEvolutionSystem({ adapter: scoredAdapter({ 1: 10, 2: 20, 3: 5 }),
    runDir: mkdtempSync(join(tmpdir(), "lifecycle-trial-")), advisoryTrials: false, trialWindow: 1 });
  run.close(1);
  const prompt = await run.publish({ kind: "prompt", name: "guidance", body: "try the simple case first", scope: "run" });
  run.activate();
  run.append([{ unitId: 2, actor: "task", kind: "receipt", payload: { component: prompt, intervention: true } }]);
  run.close(2);
  assert.equal(run.trials.current()?.status, "promoted");
  assert.equal(run.store.current("prompt", "guidance")?.hash, prompt.hash);
  assert.equal(run.store.current("prompt", "guidance")?.status, "active");

  const revised = await run.publish({ kind: "prompt", name: "guidance", body: "skip the simple case", scope: "run" });
  assert.notEqual(revised.hash, prompt.hash);
  run.activate();
  run.append([{ unitId: 3, actor: "task", kind: "receipt", payload: { component: revised, intervention: true } }]);
  run.close(3);
  assert.equal(run.trials.current()?.status, "rolled_back");
  assert.equal(run.store.current("prompt", "guidance")?.hash, prompt.hash, "rollback restores the promoted parent");
  assert.equal(run.store.lineageFor("prompt", "guidance").find(entry => entry.version === revised.version)?.verdict, "rolled_back");
});

test("Step 3: advisory-only default preserves inconclusive trials", async () => {
  const run = core.createSelfEvolutionSystem({ adapter: scoredAdapter({ 1: 10, 2: 20 }),
    runDir: mkdtempSync(join(tmpdir(), "lifecycle-advisory-")), advisoryTrials: true, trialWindow: 1 });
  run.close(1);
  const prompt = await run.publish({ kind: "prompt", name: "guidance", body: "advisory only", scope: "run" });
  run.activate();
  run.append([{ unitId: 2, actor: "task", kind: "receipt", payload: { component: prompt, intervention: true } }]);
  run.close(2);
  assert.equal(run.trials.current()?.status, "inconclusive");
});

test("Step 3: on-demand components become dormant after repeated shown-but-unused settlements", async () => {
  const run = core.createSelfEvolutionSystem({ adapter: scoredAdapter({ 1: 10, 2: 10, 3: 10, 4: 10 }),
    runDir: mkdtempSync(join(tmpdir(), "lifecycle-dormant-")), advisoryTrials: false, trialWindow: 20 });
  const tool = await run.publish({ kind: "tool", name: "unused", body: "def unused(args):\n    return args", scope: "run" });
  for (const unit of [2, 3, 4]) {
    run.append([{ unitId: unit, actor: "task", kind: "component_exposure", payload: { component: tool } }]);
    run.close(unit);
  }
  assert.equal(run.store.current("tool", "unused")?.status, "dormant");
});

test("Step 3: component attribution summarizes shown -> used -> score/time change", async () => {
  const run = core.createSelfEvolutionSystem({ adapter: scoredAdapter({ 1: 10, 2: 20 }),
    runDir: mkdtempSync(join(tmpdir(), "lifecycle-attribution-")) });
  run.close(1);
  const skill = await run.publish({ kind: "skill", name: "inspect", body: "inspect the boundary", scope: "run" });
  run.append([
    { unitId: 2, actor: "task", kind: "component_exposure", payload: { component: skill } },
    { unitId: 2, actor: "task", kind: "component_read", payload: { component: skill } },
    { unitId: 2, actor: "task", kind: "component_read", payload: { component: skill, automatic: true, via: "workflow_step" } },
  ]);
  run.close(2);
  const [row] = run.componentAttribution(4);
  assert.equal(row.ref, `skill/inspect@v${skill.version}`);
  assert.equal(row.shown, 1);
  assert.equal(row.used_explicit, 1);
  assert.equal(row.used_automatic, 1);
  assert.equal(row.baseline_score, 10);
  assert.equal(row.score_first, 20);
  assert.equal(row.score_last, 20);
  assert.equal(row.score_delta, 10);
  assert.equal(row.outcomes_after, 1);
  assert.equal(typeof row.elapsed_ms, "number");
  assert.ok((row.elapsed_ms ?? 0) >= 0);
});

function invokeRuntime(payload: Record<string, unknown>) {
  return new Promise<any>((done, fail) => {
    const child = spawn(process.execPath, ["--experimental-transform-types", resolve("integrations/frontier_engineering/runtime.ts")]);
    let stdout = "", stderr = "";
    child.stdout.setEncoding("utf8").on("data", chunk => stdout += chunk);
    child.stderr.setEncoding("utf8").on("data", chunk => stderr += chunk);
    child.on("error", fail);
    child.on("close", code => code === 0 ? done(JSON.parse(stdout)) : fail(new Error(stderr || stdout)));
    child.stdin.end(JSON.stringify(payload));
  });
}

test("Step 3: evolve context receives compact component attribution summary", async () => {
  const root = mkdtempSync(join(tmpdir(), "lifecycle-evolve-attribution-"));
  const seen: string[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const parsed = JSON.parse(body);
    const serialized = JSON.stringify(parsed.messages);
    seen.push(serialized);
    res.setHeader("Content-Type", "application/json");
    const isEvolve = serialized.includes("Evolve Briefing");
    const content = isEvolve ? JSON.stringify({ changes: [], diagnosis: "attribution observed" })
      : JSON.stringify({ code: "int x = 1;", decision: "try candidate" });
    res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content } }],
      usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } }));
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  const apiBase = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    const proposed = await invokeRuntime({ root, op: "propose", use_workflow: true, task: "Fix sample kernel",
      code: "", history: "", model: "scripted", max_tokens: 256, max_turns: 2, remaining_model_calls: 4, api_base: apiBase });
    assert.equal(proposed.runtime_error, undefined);
    const evolved = await invokeRuntime({ root, op: "evolve", task: "Fix sample kernel", code: "", history: "",
      model: "scripted", max_tokens: 256, max_turns: 2, remaining_model_calls: 4, api_base: apiBase });
    assert.equal(evolved.runtime_error, undefined);
    const evolvePrompt = seen.find(text => text.includes("Evolve Briefing"));
    assert.ok(evolvePrompt, "evolve call observed");
    assert.match(evolvePrompt, /Component attribution \(shown -> used -> subsequent evaluator score\/time change/);
    assert.match(evolvePrompt, /skill\/method_loop/);
    const evolveContent = (JSON.parse(evolvePrompt) as Array<{ content: string }>).map(message => message.content).join("\n");
    assert.match(evolveContent, /"used_automatic":1/);
    const processEvents = readFileSync(join(root, "harness", "process-evidence.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
    assert.equal(processEvents.filter(event => event.type === "component_auto").every(event => !event.used), true);
  } finally { server.close(); }
});

test("scope transition never launders contradicted, quarantined or variant_broken components back to probation", () => {
  const store = new core.LayeredComponents(join(mkdtempSync(join(tmpdir(), "lifecycle-launder-")), "components"));
  const statuses: Array<[string, "contradicted" | "quarantined" | "variant_broken"]> = [
    ["contradicted_one", "contradicted"], ["quarantined_one", "quarantined"], ["broken_one", "variant_broken"],
  ];
  for (const [name, status] of statuses) {
    store.reflect("add", "tool", name, `def ${name}(args):\n    return {}`, name, undefined, undefined,
      { scope: "game", status: "probation" });
    store.markStatus("tool", name, status);
  }
  store.reflect("add", "tool", "live_one", "def live_one(args):\n    return {}", "live", undefined, undefined,
    { scope: "game", status: "active" });
  store.onScopeTransition(1, 2);
  for (const [name, status] of statuses) assert.equal(store.current("tool", name)?.status, status);
  assert.equal(store.current("tool", "live_one")?.status, "probation");
  store.markStatus("tool", "live_one", "active");
  store.onScopeTransition(2, 3, { sameScopeLocalOnly: true });
  assert.equal(store.current("tool", "live_one")?.status, "active");
  for (const [name, status] of statuses) assert.equal(store.current("tool", name)?.status, status);
});

test("Slice 6: componentAttribution tracks reads, invocations, action_producing, and control_consumption", async () => {
  const run = core.createSelfEvolutionSystem({
    adapter: scoredAdapter({ 1: 10, 2: 12, 3: 15 }),
    runDir: mkdtempSync(join(tmpdir(), "lifecycle-funnel-")),
  });
  run.close(1);
  const skill = await run.publish({ kind: "skill", name: "guide", body: "read-only skill", scope: "run" });
  const orch = await run.publish({ kind: "orchestration", name: "ctrl", body: JSON.stringify({ policy: { controls: {} } }), scope: "run", legacyOrchestration: true });
  const tool = await run.publish({ kind: "tool", name: "guard", body: "def guard(args):\n    return {'ok': True}", scope: "run" });
  run.append([
    { unitId: 2, actor: "task", kind: "component_exposure", payload: { component: skill } },
    { unitId: 2, actor: "task", kind: "component_read", payload: { component: skill } },
    { unitId: 2, actor: "task", kind: "bound_use", payload: { component: tool, ok: true, action_producing: false } },
    { unitId: 2, actor: "task", kind: "receipt", provenance: "host", payload: { component: orch, control_consumption: true, changed_action: false } },
    { unitId: 3, actor: "task", kind: "bound_use", payload: { component: tool, ok: true, action_producing: true } },
    { unitId: 3, actor: "task", kind: "receipt", provenance: "host", payload: { component: orch, control_consumption: true, changed_action: true } },
  ]);
  run.close(2);
  run.close(3);
  const rows = new Map(run.componentAttribution(10).map(r => [r.ref, r]));
  const sRow = rows.get(`skill/guide@v${skill.version}`);
  assert.equal(sRow?.reads, 1);
  assert.equal(sRow?.invocations, 0);
  assert.equal(sRow?.action_producing, 0);
  assert.equal(sRow?.used_explicit, 1);
  const tRow = rows.get(`tool/guard@v${tool.version}`);
  assert.equal(tRow?.reads, 0);
  assert.equal(tRow?.invocations, 2);
  assert.equal(tRow?.action_producing, 1);
  const oRow = rows.get(`orchestration/ctrl@v${orch.version}`);
  assert.equal(oRow?.invocations, 2);
  assert.equal(oRow?.action_producing, 1);
  assert.equal(oRow?.used_automatic, 2);
});

test("Loop 2: componentAttribution isolates score_delta and outcomes_after per component version window", async () => {
  const run = core.createSelfEvolutionSystem({ adapter: scoredAdapter({ 1: 10, 2: 12, 3: 20 }),
    runDir: mkdtempSync(join(tmpdir(), "lifecycle-version-window-")) });
  run.close(1); // baseline score 10
  const v1 = await run.publish({ kind: "orchestration", name: "ctrl", body: '{"policy":{"controls":{"phase":"EXPLORE"}}}', scope: "run", legacyOrchestration: true });
  run.append([{ unitId: 2, actor: "task", kind: "receipt", provenance: "host", payload: { component: v1, control_consumption: true, changed_action: true } }]);
  run.close(2); // v1 active -> score 12 (+2)

  const v2 = await run.publish({ kind: "orchestration", name: "ctrl", body: '{"policy":{"controls":{"phase":"EXPLOIT"}}}', scope: "run", legacyOrchestration: true });
  run.append([{ unitId: 3, actor: "task", kind: "receipt", provenance: "host", payload: { component: v2, control_consumption: true, changed_action: true } }]);
  run.close(3); // v2 active -> score 20 (+8 over v1's 12)

  const v3 = await run.publish({ kind: "orchestration", name: "ctrl", body: '{"policy":{"controls":{"phase":"VERIFY"}}}', scope: "run", legacyOrchestration: true });
  run.append([{ unitId: 4, actor: "task", kind: "component_exposure", payload: { component: v3 } }]);
  // No outcome settled after v3 yet

  const rows = new Map(run.componentAttribution(10).map(r => [r.ref, r]));
  const r1 = rows.get(`orchestration/ctrl@v${v1.version}`);
  const r2 = rows.get(`orchestration/ctrl@v${v2.version}`);
  const r3 = rows.get(`orchestration/ctrl@v${v3.version}`);
  assert.equal(r1?.outcomes_after, 1);
  assert.equal(r1?.score_delta, 2);
  assert.equal(r1?.score_last, 12);
  assert.equal(r2?.outcomes_after, 1);
  assert.equal(r2?.baseline_score, 12);
  assert.equal(r2?.score_delta, 8);
  assert.equal(r2?.score_last, 20);
  assert.equal(r3?.outcomes_after, 0);
  assert.equal(r3?.score_delta, null);
});

test("Direction 2: agent-declared success_predicate mechanically promotes/rolls back even with advisoryTrials=true", async () => {
  const run = core.createSelfEvolutionSystem({
    adapter: scoredAdapter({ 1: 100, 2: 105, 3: 105.001, 4: 110 }),
    runDir: mkdtempSync(join(tmpdir(), "lifecycle-predicate-")),
    advisoryTrials: true,
    trialWindow: 1,
  });
  run.close(1); // bestBefore = 100

  // 1) Satisfied predicate promotes v1 even though host advisoryTrials=true.
  const p1 = await run.publish({
    kind: "skill",
    name: "pred_skill",
    body: "use structured search",
    scope: "run",
    host: { success_predicate: { metric: "score", direction: "increase", compare: "vs_best", min_rel_delta: 0.02, window: 1, require_adoption: true } },
  });
  run.activate();
  run.append([{ unitId: 2, actor: "task", kind: "component_read", payload: { component: p1 } }]);
  run.close(2); // score=105 (+5% >= 2%) -> promoted
  assert.equal(run.trials.current("other")?.status, "promoted");
  assert.equal(run.trials.current("other")?.predicateEvaluation?.satisfied, true);
  assert.equal(run.store.current("skill", "pred_skill")?.status, "active");
  const attr1 = run.componentAttribution(10).find(r => r.ref === `skill/pred_skill@v${p1.version}`);
  assert.equal(attr1?.best_before, 100);
  assert.equal(attr1?.best_after, 105);
  assert.equal(attr1?.best_delta, 5);
  assert.equal(attr1?.rel_best_delta, 0.05);
  assert.equal(attr1?.predicate_declared, true);

  // 2) Tiny gain below agent's min_rel_delta=0.02 rolls back v2 to v1!
  const p2 = await run.publish({
    kind: "skill",
    name: "pred_skill",
    body: "tiny tweak",
    scope: "run",
    host: { success_predicate: { metric: "score", direction: "increase", compare: "vs_best", min_rel_delta: 0.02, window: 1, require_adoption: true } },
  });
  run.activate();
  run.append([{ unitId: 3, actor: "task", kind: "component_read", payload: { component: p2 } }]);
  run.close(3); // score=105.001 -> rel delta ~9.5e-6 < 0.02 -> rolled_back
  assert.equal(run.trials.current("other")?.status, "rolled_back");
  assert.equal(run.store.current("skill", "pred_skill")?.hash, p1.hash);
  assert.equal(run.store.current("skill", "pred_skill")?.body, p1.body);

  // 3) require_adoption=true rolls back an unused v3 even though score jumped to 110!
  const p3 = await run.publish({
    kind: "skill",
    name: "pred_skill",
    body: "unused candidate",
    scope: "run",
    host: { success_predicate: { metric: "score", direction: "increase", compare: "vs_best", min_rel_delta: 0.01, window: 1, require_adoption: true } },
  });
  run.activate();
  // No component_read in unit 4!
  run.close(4);
  assert.equal(run.trials.current("other")?.status, "rolled_back");
  assert.equal(run.trials.current("other")?.predicateEvaluation?.reason, "not_adopted_in_window");
  assert.equal(run.store.current("skill", "pred_skill")?.hash, p1.hash);
});

test("Direction 2: without success_predicate under advisoryTrials=true, trial stays inconclusive with provisionalComparison", async () => {
  const run = core.createSelfEvolutionSystem({
    adapter: scoredAdapter({ 1: 10, 2: 5 }),
    runDir: mkdtempSync(join(tmpdir(), "lifecycle-provisional-")),
    advisoryTrials: true,
    trialWindow: 1,
  });
  run.close(1);
  const prompt = await run.publish({ kind: "prompt", name: "no_pred", body: "advisory prompt", scope: "run" });
  run.activate();
  run.append([{ unitId: 2, actor: "task", kind: "receipt", payload: { component: prompt, intervention: true } }]);
  run.close(2);
  const trial = run.trials.current("prompt");
  assert.equal(trial?.status, "inconclusive");
  assert.equal(trial?.provisionalComparison?.provisional, true);
  assert.equal(trial?.provisionalComparison?.abs_delta_vs_best, -5);
  assert.equal(trial?.provisionalComparison?.rel_delta_vs_best, -0.5);
  // Must NOT auto-rollback when no agent predicate was declared!
  assert.equal(run.store.current("prompt", "no_pred")?.hash, prompt.hash);
  assert.equal(run.store.current("prompt", "no_pred")?.retired, undefined);
});
