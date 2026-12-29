import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { installFrontierPi } from "../integrations/frontier_engineering/pi_extension.ts";

function frontier(t: TestContext, options: Record<string, unknown>) {
  const base = mkdtempSync(join(tmpdir(), "stage4-"));
  t.after(() => rmSync(base, { force: true, recursive: true }));
  const root = join(base, "runtime");
  const workspace = join(base, "workspace");
  mkdirSync(join(workspace, "task_files"), { recursive: true });
  const tools = new Map<string, any>(), commands = new Map<string, any>();
  const hooks = new Map<string, any>();
  let activeTools: string[] | undefined;
  installFrontierPi({ registerTool: (tool: any) => tools.set(tool.name, tool), on: (name: string, fn: any) => hooks.set(name, fn),
    getActiveTools: () => activeTools ?? [...tools.keys()], setActiveTools: (names: string[]) => { activeTools = names; },
    registerCommand: (name: string, command: any) => commands.set(name, command) } as any, {
    root, workspace_root: workspace, output_dir: root, task_files: join(workspace, "task_files"), archive: join(root, "archive"),
    harness_tools: join(root, "tools"), state_file: join(root, "state.json"), target_name: "solver.py",
    task_prompt: "solve", export_tools_dir: join(root, "export"), max_turns_per_iteration: 10,
    evolution_arm: "pure_meta", ...options,
  } as any);
  let sequence = 0;
  async function sync(event: object) {
    appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: ++sequence, ...event }) + "\n");
    await commands.get("_cognitive_sync").handler(String(sequence));
  }
  const rows = (file: string) => readFileSync(join(root, file), "utf8").trim().split("\n").map(line => JSON.parse(line));
  async function settle(iteration: number, extra: object = {}, request = false) {
    await sync({ type: "input", task: { prompt: "opt", iteration } });
    if (request) assert.ok(!(await tools.get("request_evolution").execute(`r${iteration}`, { reason: "check" })).isError);
    writeFileSync(join(workspace, "solver.py"), `answer = ${iteration}\n`);
    const submitted = await tools.get("submit_candidate").execute(`s${iteration}`, {});
    assert.ok(!submitted.isError, JSON.stringify(submitted));
    await sync({ type: "receipt", receipt: { iteration, status: "executed", valid: true, episode_complete: true, action_id: submitted.details.action_id, ...extra } });
    return rows("orchestration-decisions.jsonl").at(-1);
  }
  return { root, workspace, rows, settle, tools, hooks, sync, commands, getActiveTools: () => activeTools ?? [...tools.keys()] };
}

test("pure meta uses only the configured floor, including a non-periodic failure", async t => {
  for (const period of [3, undefined]) {
    const { settle } = frontier(t, { periodic_every_n: period });
    const due = [];
    for (let i = 1; i <= 8; i++) {
      const row = await settle(i, i === 2 ? { status: "rejected", valid: false } : {});
      if (row.adapt_due) due.push(i);
    }
    assert.deepEqual(due, period ? [3, 6] : []);
  }
});

// Regression for the two root causes of the periodic floor collapsing to every-boundary review:
// (1) scheduling ownership was keyed on the body format rather than on an explicit schedule claim,
// so a controls-only body suppressed the host floor and inherited reviewPolicy()'s adapt_every=1;
// (2) canonicalDeclarativeBody() dropped sibling keys of `controls`, so a declared cadence vanished
// before reaching the scheduler. Both land on "review every unit".
test("declarative orchestration bodies keep or defer to the host periodic floor", async t => {
  const cases: Array<{ label: string; body?: string; due: number[] }> = [
    { label: "no orchestration", due: [3, 6] },
    { label: "controls only", body: JSON.stringify({ controls: { phase: "EXPLORE" } }), due: [3, 6] },
    { label: "adapt_every only", body: JSON.stringify({ adapt_every: 4 }), due: [4, 8] },
    { label: "top-level controls + adapt_every", due: [4, 8],
      body: JSON.stringify({ controls: { phase: "EXPLORE" }, adapt_every: 4 }) },
    { label: "policy.controls + adapt_every", due: [4, 8],
      body: JSON.stringify({ policy: { controls: { phase: "EXPLORE" } }, adapt_every: 4 }) },
    { label: "top-level controls + adapt_every + adapt_on_failure=false", due: [4, 8],
      body: JSON.stringify({ controls: { phase: "EXPLORE" }, adapt_every: 4, adapt_on_failure: false }) },
  ];
  for (const { label, body, due: expected } of cases) {
    const { settle, tools } = frontier(t, { periodic_every_n: 3 });
    if (body !== undefined) {
      const published = await tools.get("reflect_component").execute("define",
        { op: "define", kind: "orchestration", name: "sched", summary: "schedule", body });
      assert.ok(!published.isError, `${label}: ${JSON.stringify(published)}`);
    }
    const due: number[] = [];
    for (let i = 1; i <= 8; i++) if ((await settle(i)).adapt_due) due.push(i);
    assert.deepEqual(due, expected, label);
  }
});

// Defaulting the cadence from the host floor must not discard a declared failure trigger.
test("host periodic floor defaults the cadence without overwriting a declared adapt_on_failure", async t => {
  const { settle, tools } = frontier(t, { periodic_every_n: 3 });
  const published = await tools.get("reflect_component").execute("define", { op: "define", kind: "orchestration",
    name: "sched", summary: "schedule",
    body: JSON.stringify({ controls: { phase: "EXPLORE" }, adapt_on_failure: true }) });
  assert.ok(!published.isError, JSON.stringify(published));
  const due: number[] = [];
  for (let i = 1; i <= 6; i++) {
    if ((await settle(i, i === 2 ? { status: "rejected", valid: false } : {})).adapt_due) due.push(i);
  }
  assert.deepEqual(due, [2, 3, 6]);
});

test("host periodic floor leaves an executable policy's declared schedule in the recorded policy", async t => {
  const { settle, tools } = frontier(t, { periodic_every_n: 3 });
  const body = [
    "// loop-policy-ts-v1",
    'import type { PolicyResult } from "@harness/orchestration";',
    "export function initialState() { return null; }",
    "export function reduce(): PolicyResult {",
    '  return { state: null, policy: { use: {}, flow: { onSettle: "inherit" }, evolution: { everyNUnits: 5, onEvents: ["invalid"], maxRounds: 1 }, controls: {} } };',
    "}",
  ].join("\n");
  const published = await tools.get("reflect_component").execute("define",
    { op: "define", kind: "orchestration", name: "sched", summary: "schedule", body });
  assert.ok(!published.isError, JSON.stringify(published));
  const due: number[] = [];
  for (let i = 1; i <= 6; i++) {
    const row = await settle(i);
    assert.equal(row.policy.adapt_every, 5, `unit ${i}`);
    assert.equal(row.policy.adapt_on_failure, true, `unit ${i}`);
    if (row.adapt_due) due.push(i);
  }
  assert.deepEqual(due, [5]);
});

test("host periodic floor applies when an executable policy omits evolution scheduling", async t => {
  const { settle, tools } = frontier(t, { periodic_every_n: 3 });
  const body = [
    "// loop-policy-ts-v1",
    'import type { PolicyResult } from "@harness/orchestration";',
    "export function initialState() { return null; }",
    "export function reduce(): PolicyResult {",
    '  return { state: null, policy: { use: {}, flow: { onSettle: "inherit" }, controls: {} } };',
    "}",
  ].join("\n");
  const published = await tools.get("reflect_component").execute("define",
    { op: "define", kind: "orchestration", name: "sched", summary: "controls-only exec policy", body });
  assert.ok(!published.isError, JSON.stringify(published));
  const due: number[] = [];
  for (let i = 1; i <= 6; i++) {
    const row = await settle(i, i === 2 ? { status: "rejected", valid: false } : {});
    assert.equal(row.policy.adapt_every, 3, `unit ${i}`);
    assert.equal(row.policy.adapt_on_failure, false, `unit ${i}`);
    if (row.adapt_due) due.push(i);
  }
  assert.deepEqual(due, [3, 6]);
});

test("replayTrace loads QuickJS lazily and surfaces loader failures without crashing", async () => {
  const { replayTrace } = await import("../packages/cognitive-harness/src/kernel/historical_trace_replay.ts");
  await assert.rejects(
    () => replayTrace([{ ref: 1, facts: { score: 1 } }], "r => r.score === 1", 500, async () => {
      throw new Error("Cannot find module 'quickjs-emscripten'");
    }),
    /quickjs-emscripten/,
  );
});

test("explicit requests coexist with the periodic floor and respect the cap and terminal receipt", async t => {
  const { settle } = frontier(t, { periodic_every_n: 3, max_adapt_reviews: 2 });
  assert.equal((await settle(1)).adapt_due, false);
  assert.equal((await settle(2, {}, true)).schedule_reason, "agent_requested");
  assert.equal((await settle(3, {}, true)).adapt_reviews_triggered, 2);
  assert.equal((await settle(4, {}, true)).schedule_reason, "skipped_max_reviews");
  assert.equal((await settle(5, { run_complete: true })).schedule_reason, "run_complete");
});

test("reject then repair contributes exactly one intervention with an external request ID", async t => {
  const { workspace, rows, tools, sync } = frontier(t, {});
  const published = await tools.get("reflect_component").execute("define", { op: "define", kind: "orchestration",
    name: "test_gate", summary: "check", body: '// workflow-ts-v1\nexport function beforeSubmit(candidate, ctx) { return { ok: !String(candidate.code).includes("BLOCK") }; }' });
  assert.ok(!published.isError, JSON.stringify(published));
  await sync({ type: "input", task: { prompt: "opt", iteration: 1 } });
  const file = join(workspace, "solver.py");
  writeFileSync(file, "# BLOCK\nanswer = 1\n");
  assert.equal((await tools.get("submit_candidate").execute("bad", {})).isError, true);
  writeFileSync(file, "answer = 2\n");
  const good = await tools.get("submit_candidate").execute("good", {});
  assert.ok(!good.isError);
  await sync({ type: "receipt", receipt: { iteration: 1, status: "executed", valid: true,
    episode_complete: true, action_id: good.details.action_id, process_request_id: "external-req" } });
  const outcome = rows("events.jsonl").find(row => row.kind === "unit_outcome");
  const facts = outcome.payload.domainFacts.components.find((item: any) => item.name === "test_gate");
  assert.equal(facts?.invocations, 2);
  assert.equal(facts?.interventions, 1);
});

test("automatic cancellation reaches the next TASK prompt once", async t => {
  const { tools, hooks, sync } = frontier(t, { enable_async_jobs: true, job_execution_facts: true });
  await sync({ type: "input", task: { prompt: "first", iteration: 1 } });
  const started = await tools.get("start_job").execute("job", { command: 'node -e "setTimeout(()=>{},10000)"' });
  assert.ok(!started.isError);
  await sync({ type: "input", task: { prompt: "next", iteration: 2 } });
  const prompt = () => hooks.get("before_agent_start")({ systemPrompt: "BASE" }, {});
  assert.match((await prompt()).systemPrompt, /end_reason=new_unit_started/);
  assert.doesNotMatch((await prompt()).systemPrompt, /end_reason=new_unit_started/);
});

test("B2 optionally checks synchronized history and reports uncovered evidence", async t => {
  assert.equal(frontier(t, {}).tools.has("replay_history"), true);
  assert.match(frontier(t, {}).tools.get("start_job").description, /configured_max_wall_s=600/);
  assert.equal(frontier(t, { historical_trace_replay: false }).tools.has("replay_history"), false);
  assert.doesNotMatch(frontier(t, { job_execution_facts: false }).tools.get("start_job").description, /configured_max_wall_s/);
  assert.equal(frontier(t, { evolution_arm: "full" }).tools.has("replay_history"), false);
  assert.equal(frontier(t, { evolution_arm: "static_matched" }).tools.has("replay_history"), false);
  const { settle, tools, root } = frontier(t, { historical_trace_replay: true });
  await settle(1, { score: 99.141 });
  await settle(2, { score: 99.4417 });
  appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 5, type: "receipt", receipt: { score: 100 } }) + "\n");
  const response = await tools.get("replay_history").execute("replay-1", { source: "receipts", through_sequence: 4,
    predicate: "r => r.score >= 99.4" });
  assert.ok(!response.isError, response.content[0].text);
  const report = JSON.parse(response.content[0].text);
  assert.equal(report.total, 2);
  assert.equal(report.passed, 1);
  assert.equal(report.counterexamples, 1);
  assert.equal(report.mode, "retrospective");
  assert.ok((await tools.get("replay_history").execute("future", { source: "receipts", through_sequence: 5,
    predicate: "r => true" })).isError);
  const isolated = await tools.get("replay_history").execute("isolation", { source: "receipts",
    predicate: "r => typeof process === 'undefined' && typeof require === 'undefined' && typeof fetch === 'undefined'" });
  assert.equal(JSON.parse(isolated.content[0].text).passed, 2);
  assert.ok((await tools.get("replay_history").execute("quota", { source: "receipts", predicate: "r => true" })).isError);
});

test("B2 can check job terminal facts with job feedback disabled", async t => {
  const { tools, sync } = frontier(t, { historical_trace_replay: true, job_execution_facts: false });
  await sync({ type: "input", task: { prompt: "first", iteration: 1 } });
  const started = await tools.get("start_job").execute("job", { command: 'node -e "setTimeout(()=>{},10000)"', max_wall_s: 3000 });
  assert.ok(!started.isError);
  await sync({ type: "input", task: { prompt: "next", iteration: 2 } });
  const replay = tools.get("replay_history");
  const check = await replay.execute("cut", { source: "jobs", through_sequence: 1, predicate: "r => true" });
  assert.equal(JSON.parse(check.content[0].text).verdict, "unknown");
  const checked = await replay.execute("facts", { source: "jobs", predicate: "r => r.elapsed_s >= r.requested_wall_s" });
  const report = JSON.parse(checked.content[0].text);
  assert.equal(report.total, 1);
  assert.equal(report.counterexamples, 1);
});

test("B2 interrupts a nonterminating predicate and reports no evidence", async t => {
  const { tools, settle } = frontier(t, { historical_trace_replay: true });
  await settle(1, { score: 1 });
  const response = await tools.get("replay_history").execute("timeout", { source: "receipts", predicate: "r => { while (true) {} }" });
  assert.ok(!response.isError);
  const report = JSON.parse(response.content[0].text);
  assert.equal(report.errors, 1);
  assert.equal(report.verdict, "unknown");
});

test("native ADAPT can replay at its boundary and shares TASK's quota", async t => {
  const { settle, tools, commands, getActiveTools } = frontier(t, { historical_trace_replay: true });
  await settle(1, { score: 1 }, true);
  const replay = tools.get("replay_history");
  const args = { source: "receipts", predicate: "r => r.score === 1" };
  assert.ok(!(await replay.execute("task-history", args)).isError);
  const begin = await commands.get("_cognitive_adapt_begin").handler("");
  assert.ok(begin.ok, JSON.stringify(begin));
  assert.ok(getActiveTools().includes("replay_history"));
  const response = await replay.execute("adapt-history", args);
  assert.ok(!response.isError, response.content[0].text);
  assert.equal(JSON.parse(response.content[0].text).passed, 1);
  assert.ok((await replay.execute("over-quota", args)).isError);
});

test("positive progress reaches task signals and economics", async t => {
  const { settle, root } = frontier(t, {});
  await settle(1, { score: 99.141 });
  await settle(2, { score: 99.4417, improved: true });
  const econ = JSON.parse(readFileSync(join(root, "evolution-economics-state.json"), "utf8"));
  assert.ok(econ.gain_obs_mean > 0, JSON.stringify(econ));
});
