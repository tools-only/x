import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { installPiHost, type PiHostOptions } from "../packages/cognitive-harness/src/kernel/host_pi.ts";
import { buildSelfHarnessView, renderSelfHarnessBlock, SELF_HARNESS_SKIP_CODES } from "../packages/cognitive-harness/src/kernel/self_harness.ts";

function makeHost(overrides: Partial<PiHostOptions> & { root: string; workspaceRoot?: string }) {
  const tools = new Map<string, any>();
  const hooks = new Map<string, any>();
  const commands = new Map<string, any>();
  const pi: any = {
    registerTool: (tool: any) => tools.set(tool.name, tool),
    on: (name: string, fn: any) => hooks.set(name, fn),
    registerCommand: (name: string, command: any) => commands.set(name, command),
  };
  const { root, workspaceRoot, ...rest } = overrides;
  const options: PiHostOptions = {
    root, adapter: {
      domainId: "dsl_test",
      describe: () => ({ taskPrompt: "", nativeTools: [{ name: "submit_candidate" }], unitName: "unit", budgets: {} }),
      onInput: (raw: any) => [{ unitId: 1, actor: "system", kind: "input", payload: { goalSummary: "task", ...raw } }],
      onReceipt: (raw: any) => [{ unitId: 1, actor: "system", kind: "receipt",
        payload: { ...(raw.receipt ?? raw), valid: (raw.receipt ?? raw).status === "executed" } }],
      closeUnit: (raw: any) => ({ unitId: 1, valid: (raw.receipt ?? raw).status === "executed", done: false,
        failures: 0, provenance: "evaluator", summary: "settled" }),
    },
    reviewPrompt: "ADAPT review",
    prime: [true, true, true, true],
    evolutionEnabled: false,
    submission: { name: "submit_candidate", detailsKey: "candidate" },
    queryMarker: "## Current task query",
    ...(workspaceRoot ? { workspacePolicy: { workspaceRoot } } : {}),
    ...rest,
  };
  installPiHost(pi, options);
  return { tools, hooks, commands, options };
}

function writeInput(root: string, sequence: number, task: Record<string, unknown> = { target: "x.py" }) {
  appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence, type: "input", task }) + "\n");
}

const promptOf = async (hooks: Map<string, any>) =>
  String((await hooks.get("before_agent_start")({ systemPrompt: "BASE" }, {})).systemPrompt);

test("self-harness view derives the four lifecycle states from run facts", () => {
  const view = buildSelfHarnessView({
    cycle: 4,
    tools: [
      { name: "never_touched", version: 1, reads: 0, invocations: 0 },
      { name: "read_only", version: 2, reads: 3, invocations: 0 },
      { name: "called_now", version: 1, invocations: 1, oks: 1, lastUsedStep: 4 },
      { name: "used_before", version: 1, invocations: 2, oks: 2, lastUsedStep: 3 },
      { name: "retired_tool", version: 1, invocations: 5, oks: 5, lastUsedStep: 1, retired: true },
    ],
  });
  const state = Object.fromEntries(view.entries.map(entry => [entry.name, entry.status]));
  assert.deepEqual(state, {
    never_touched: "created", read_only: "shown", called_now: "called", used_before: "covered",
  });
  // A retired component leaves the working set; its history stays in the ledger.
  assert.equal(view.entries.some(entry => entry.name === "retired_tool"), false);
  assert.equal(view.hides_paths, true);
});

test("self-harness failures are mechanical and bounded, never a task-quality judgement", () => {
  const view = buildSelfHarnessView({
    cycle: 2,
    tools: [
      { name: "publish_storm", version: 0, consecutivePublishFailures: 3, lastPublishError: "invalid tool scope" },
      { name: "call_storm", version: 1, invocations: 3, failures: 3, consecutiveFailures: 2, lastFailureWitness: "KeyError('x')" },
      { name: "mirror", version: 1, reads: 4, invocations: 0 },
      { name: "ok_tool", version: 1, invocations: 1, oks: 1, lastUsedStep: 2 },
    ],
  });
  const codes = view.failures.map(signal => `${signal.name}:${signal.code}`);
  assert.deepEqual(codes, ["publish_storm:publish_failed", "call_storm:call_failed", "mirror:shown_not_called"]);
  assert.ok(view.failures.length <= 3, "the Failures set stays bounded");
  assert.ok(view.successes.length <= 3, "the Successes set stays bounded");
  assert.equal(view.successes[0].name, "ok_tool");
});

test("self-harness rendering stays name-only and under its cap", () => {
  const long = "x".repeat(400);
  const view = buildSelfHarnessView({
    cycle: 1,
    tools: Array.from({ length: 24 }, (_, index) => ({ name: `tool_${index}`, version: 1, summary: long })),
    candidates: [{ name: "helper", params: ["args"] }],
    skips: [{ name: "one_off", code: "no_reusable_logic" }, { name: "bad", code: "not_a_code" as any }],
  });
  const text = renderSelfHarnessBlock(view, { maxChars: 900 });
  assert.ok(text.startsWith("[Self Harness]"));
  assert.ok(text.length <= 900, `rendered ${text.length} chars`);
  assert.match(text, /tool_0 \| created \| v1/);
  assert.match(text, /candidates: helper\(args\)/);
  assert.match(text, /skipped: one_off \(no_reusable_logic\)/);
  assert.doesNotMatch(text, /not_a_code/, "only enumerated reason codes survive");
  // No filesystem path can appear in the working set.
  assert.doesNotMatch(text, /harness_tools|[A-Za-z]:\\|\/workspace\//);
  assert.deepEqual([...SELF_HARNESS_SKIP_CODES], ["no_reusable_logic", "already_covered", "need_more_task_signal"]);
});

test("promote(name) publishes a plain function from the last Python cell by name", async () => {
  const root = mkdtempSync(join(tmpdir(), "self-harness-promote-"));
  const workspaceRoot = join(root, "workspace");
  mkdirSync(workspaceRoot, { recursive: true });
  const { tools, hooks, commands } = makeHost({ root, workspaceRoot,
    workspacePolicy: { workspaceRoot, enableWorkTool: false, enablePythonTool: true } });
  writeInput(root, 1);
  await commands.get("_cognitive_sync").handler("1");
  const cell = await tools.get("python").execute("p1", {
    code: "def helper(args):\n    return {'doubled': args['x'] * 2}\n\nprint(helper({'x': 2})['doubled'])\n",
  });
  assert.equal(Boolean(cell.isError), false, JSON.stringify(cell));
  // The candidate names the working material without describing a publication path.
  const before = await promptOf(hooks);
  assert.match(before, /\[Self Harness\]/);
  assert.match(before, /candidates: helper\(args\)/);
  const promoted = await tools.get("promote").execute("p2", { name: "helper" });
  assert.equal(Boolean(promoted.isError), false, JSON.stringify(promoted));
  assert.match(promoted.content[0].text, /tool\/helper v1 published; call it by name/);
  // The published tool is callable by name and its use is recorded.
  const call = await tools.get("helper").execute("p3", { args: { x: 21 } });
  assert.equal(Boolean(call.isError), false, JSON.stringify(call));
  const after = await promptOf(hooks);
  assert.match(after, /helper \| (called|covered) \| v1/);
  assert.doesNotMatch(after, /candidates: helper/, "a promoted candidate leaves the candidate list");
  const process = readFileSync(join(root, "process-evidence.jsonl"), "utf8");
  assert.match(process, /"via":"promote"/);
});

test("save_tool publishes full source and rejects a name or body the runtime cannot bind", async () => {
  const root = mkdtempSync(join(tmpdir(), "self-harness-save-"));
  const workspaceRoot = join(root, "workspace");
  mkdirSync(workspaceRoot, { recursive: true });
  const { tools } = makeHost({ root, workspaceRoot,
    workspacePolicy: { workspaceRoot, enableWorkTool: false, enablePythonTool: true } });
  const bad = await tools.get("save_tool").execute("s1", { name: "Bad-Name", body: "def other(args):\n    return 1\n" });
  assert.equal(Boolean(bad.isError), true);
  assert.match(bad.content[0].text, /must define Bad_Name|invalid tool name|must define|anonymous/i);
  const ok = await tools.get("save_tool").execute("s2", { name: "double_it", body: "def double_it(args):\n    return args['x'] * 2\n" });
  assert.equal(Boolean(ok.isError), false, JSON.stringify(ok));
  const call = await tools.get("double_it").execute("s3", { args: { x: 4 } });
  assert.equal(Boolean(call.isError), false, JSON.stringify(call));
  assert.match(String(call.content[0].text), /8/);
});

test("skip records a reason code and stops re-offering the candidate", async () => {
  const root = mkdtempSync(join(tmpdir(), "self-harness-skip-"));
  const workspaceRoot = join(root, "workspace");
  mkdirSync(workspaceRoot, { recursive: true });
  const { tools, hooks, commands } = makeHost({ root, workspaceRoot,
    workspacePolicy: { workspaceRoot, enableWorkTool: false, enablePythonTool: true } });
  writeInput(root, 1);
  await commands.get("_cognitive_sync").handler("1");
  const cell = await tools.get("python").execute("p1", { code: "def explore(args):\n    return args\n" });
  assert.equal(Boolean(cell.isError), false, JSON.stringify(cell));
  const skipped = await tools.get("skip").execute("p2", { reason_code: "need_more_task_signal", name: "explore" });
  assert.equal(Boolean(skipped.isError), false, JSON.stringify(skipped));
  assert.match(skipped.content[0].text, /skipped explore \(need_more_task_signal\)/);
  const after = await promptOf(hooks);
  assert.match(after, /skipped: explore \(need_more_task_signal\)/);
  assert.doesNotMatch(after, /candidates: explore/);
  const process = readFileSync(join(root, "process-evidence.jsonl"), "utf8");
  assert.match(process, /"type":"harness_skip","name":"explore","reason_code":"need_more_task_signal"/);
});

test("a write aimed at the harness mirror redirects to the logical-name verbs", () => {
  const root = mkdtempSync(join(tmpdir(), "self-harness-redirect-"));
  const workspaceRoot = join(root, "workspace");
  mkdirSync(workspaceRoot, { recursive: true });
  const { hooks } = makeHost({ root, workspaceRoot,
    workspacePolicy: { workspaceRoot, enableWorkTool: false, enablePythonTool: true,
      exportToolsDir: join(workspaceRoot, ".harness_tools") } });
  const outcome = hooks.get("tool_call")({ toolName: "write",
    input: { path: join(workspaceRoot, ".harness_tools", "x.py"), content: "def x(args): return 1" } }, {});
  assert.equal(outcome.block, true);
  assert.match(outcome.reason, /save_tool\(name, body\)/);
  assert.match(outcome.reason, /promote\(name\)/);
});

test("read_component defaults to tools so a name alone is enough", async () => {
  const root = mkdtempSync(join(tmpdir(), "self-harness-read-"));
  const workspaceRoot = join(root, "workspace");
  mkdirSync(workspaceRoot, { recursive: true });
  const { tools } = makeHost({ root, workspaceRoot,
    workspacePolicy: { workspaceRoot, enableWorkTool: false, enablePythonTool: true } });
  await tools.get("save_tool").execute("s1", { name: "named_tool", body: "def named_tool(args):\n    return args\n" });
  const read = await tools.get("read_component").execute("r1", { name: "named_tool" });
  assert.equal(Boolean(read.isError), false, JSON.stringify(read));
  assert.match(String(read.content[0].text), /named_tool/);
  void writeFileSync;
});
