import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { spawn } from "node:child_process";
import * as core from "../packages/cognitive-harness/src/index.ts";
import { buildComponentRegistry } from "../packages/cognitive-harness/src/kernel/host_pi_compact_dossier.ts";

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

test("component attribution excludes tool/subagent source reads but retains successful use and skill reads", async () => {
  const run = core.createSelfEvolutionSystem({ adapter: scoredAdapter({ 1: 10 }),
    runDir: mkdtempSync(join(tmpdir(), "lifecycle-read-not-use-")) });
  const tool = await run.publish({ kind: "tool", name: "measure", body: "def measure(args):\n    return args", scope: "run" });
  const subagent = { ...tool, kind: "subagent" as const, name: "worker" };
  const skill = await run.publish({ kind: "skill", name: "inspect", body: "inspect the boundary", scope: "run" });
  for (const component of [tool, subagent, skill]) {
    run.append([
      { unitId: 1, actor: "task", kind: "component_exposure", payload: { component } },
      { unitId: 1, actor: "task", kind: "component_read", payload: { component } },
      { unitId: 1, actor: "task", kind: "bound_use", payload: { component, ok: false } },
    ]);
  }
  const rows = () => new Map(run.componentAttribution(8).map(row => [row.ref, row]));
  const toolRef = `tool/measure@v${tool.version}`;
  const subagentRef = `subagent/worker@v${tool.version}`;
  const skillRef = `skill/inspect@v${skill.version}`;
  assert.equal(rows().get(toolRef)?.used_explicit, 0, "initial source read and failed execution are not use");
  assert.equal(rows().get(subagentRef)?.used_explicit, 0);
  assert.equal(rows().get(skillRef)?.used_explicit, 1, "skill read remains use; failed bound call adds nothing");
  const registry = buildComponentRegistry({ live: [tool, subagent, skill], attribution: run.componentAttribution(8),
    componentVersions: [], roleOf: () => undefined });
  assert.equal(registry.components.find(item => item.id === toolRef)?.used, 0, "dossier must not turn source inspection into execution");
  assert.equal(registry.components.find(item => item.id === subagentRef)?.used, 0);
  assert.equal(registry.components.find(item => item.id === skillRef)?.used, 1);
  for (const component of [tool, subagent]) {
    run.append([{ unitId: 1, actor: "task", kind: "bound_use", payload: { component, ok: true } }]);
  }
  assert.equal(rows().get(toolRef)?.used_explicit, 1);
  assert.equal(rows().get(subagentRef)?.used_explicit, 1);
  assert.equal(rows().get(skillRef)?.used_explicit, 1);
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
