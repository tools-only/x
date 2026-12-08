import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { EpisodeStore } from "../packages/cognitive-harness/src/episodic_store.ts";
import install from "../integrations/continual_learning_bench/extension.ts";
const policy = `// loop-policy-ts-v1
import type {LoopEvent,LoopView,PolicyResult} from "@harness/orchestration";
export function initialState(){return {count:0};}
export function reduce(_event:LoopEvent,state:{count:number},_view:LoopView):PolicyResult{return {state:{count:state.count+1},policy:{use:{},flow:{onSettle:"inherit"},evolution:{everyNUnits:0,maxRounds:1},controls:{mode:"EXPLOIT"}}};}`;

for (const explicitGuard of [false, true]) test(`CL submission enforces Python preflight; policy guard=${explicitGuard}`, async () => {
  const root = mkdtempSync(join(tmpdir(), "cl-preflight-"));
  const previous = new Map(["CLBENCH_RUN_ROOT", "CLBENCH_PRIME_P1", "CLBENCH_PRIME_P3"].map(key => [key, process.env[key]]));
  Object.assign(process.env, { CLBENCH_RUN_ROOT: root, CLBENCH_PRIME_P1: "1", CLBENCH_PRIME_P3: "1" });
  const tools = new Map<string, any>(), commands = new Map<string, any>(), hooks = new Map<string, any>();
  try {
    install({ registerTool: (tool: any) => tools.set(tool.name, tool), registerCommand: (name: string, value: any) => commands.set(name, value),
      on: (name: string, hook: any) => hooks.set(name, hook) } as any);
    const authored = await tools.get("python").execute("", { code: `${explicitGuard ? "@tool" : "@tool(role='preflight')"}\ndef guard(args):\n    return {'ok': False, 'reason': 'draft failed'} ` });
    assert.equal(authored.isError, false, authored.content[0].text);
    if (explicitGuard) {
      const body = policy.replace('controls:{mode:"EXPLOIT"}', 'guards:{preflightTools:["guard"]}');
      assert.equal((await tools.get("reflect_component").execute("", { op: "define", kind: "orchestration", name: "policy", body })).isError, false);
      const initial = await tools.get("submit_response").execute("initial", { action: { answer: 1 } });
      appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 1, type: "receipt", receipt: {
        action_id: initial.details.action_id, status: "executed", episode_complete: true } }) + "\n");
      await commands.get("_cognitive_sync").handler("1");
    }
    const blocked = await tools.get("submit_response").execute("blocked", { action: { answer: 2 } });
    assert.equal(blocked.isError, true);
    assert.match(blocked.content[0].text, /draft failed/);
    assert.equal(blocked.details.clbench_action, undefined);
    const events = readFileSync(join(root, "events.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.ok(events.some(event => event.kind === "receipt" && event.provenance === "agent_precheck" && event.payload.valid === false));
  } finally {
    hooks.get("session_shutdown")?.();
    for (const [key, value] of previous) value === undefined ? delete process.env[key] : process.env[key] = value;
  }
});

test("CL submission rejects a policy guard after its exact tool version changes", async () => {
  const root = mkdtempSync(join(tmpdir(), "cl-stale-preflight-"));
  const previous = new Map(["CLBENCH_RUN_ROOT", "CLBENCH_PRIME_P1", "CLBENCH_PRIME_P3"].map(key => [key, process.env[key]]));
  Object.assign(process.env, { CLBENCH_RUN_ROOT: root, CLBENCH_PRIME_P1: "1", CLBENCH_PRIME_P3: "1" });
  const tools = new Map<string, any>(), commands = new Map<string, any>(), hooks = new Map<string, any>();
  try {
    install({ registerTool: (tool: any) => tools.set(tool.name, tool), registerCommand: (name: string, value: any) => commands.set(name, value),
      on: (name: string, hook: any) => hooks.set(name, hook) } as any);
    assert.equal((await tools.get("python").execute("", { code: "@tool\ndef guard(args):\n    return {'ok': True}" })).isError, false);
    const body = policy.replace('controls:{mode:"EXPLOIT"}', 'guards:{preflightTools:["guard"]}');
    assert.equal((await tools.get("reflect_component").execute("", { op: "define", kind: "orchestration", name: "policy", body })).isError, false);
    const initial = await tools.get("submit_response").execute("initial", { action: { answer: 1 } });
    appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 1, type: "receipt", receipt: {
      action_id: initial.details.action_id, status: "executed", episode_complete: true } }) + "\n");
    await commands.get("_cognitive_sync").handler("1");
    assert.equal((await tools.get("reflect_component").execute("", { op: "redefine", kind: "tool", name: "guard",
      body: "def guard(args):\n    return {'ok': False, 'reason': 'revised guard'}" })).isError, false);
    const blocked = await tools.get("submit_response").execute("stale", { action: { answer: 2 } });
    assert.equal(blocked.isError, true);
    assert.equal(blocked.details.clbench_action, undefined);
    assert.match(blocked.content[0].text, /preflight tool is not available under the active policy/);
    const events = readFileSync(join(root, "events.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.equal(events.filter(event => event.kind === "bound_use" && event.payload.component?.name === "guard").length, 0);
  } finally {
    hooks.get("session_shutdown")?.();
    for (const [key, value] of previous) value === undefined ? delete process.env[key] : process.env[key] = value;
  }
});

test("CL L5 tool deselection reaches mounted tools and persistent Python bindings", async () => {
  const root = mkdtempSync(join(tmpdir(), "cl-tool-selection-"));
  const previous = new Map(["CLBENCH_RUN_ROOT", "CLBENCH_PRIME_P1", "CLBENCH_PRIME_P3"].map(key => [key, process.env[key]]));
  Object.assign(process.env, { CLBENCH_RUN_ROOT: root, CLBENCH_PRIME_P1: "1", CLBENCH_PRIME_P3: "1" });
  const tools = new Map<string, any>(), commands = new Map<string, any>(), hooks = new Map<string, any>();
  try {
    install({ registerTool: (tool: any) => tools.set(tool.name, tool), registerCommand: (name: string, value: any) => commands.set(name, value),
      on: (name: string, hook: any) => hooks.set(name, hook) } as any);
    assert.equal((await tools.get("python").execute("", { code: "@tool\ndef helper(args):\n    return 7" })).isError, false);
    assert.equal((await tools.get("helper").execute("", { args: {} })).isError, false);
    const body = policy.replace("use:{}", "use:{tools:{componentAllow:[]}}");
    assert.equal((await tools.get("reflect_component").execute("", { op: "define", kind: "orchestration", name: "policy", body })).isError, false);
    const initial = await tools.get("submit_response").execute("initial", { action: { answer: 1 } });
    appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 1, type: "receipt", receipt: {
      action_id: initial.details.action_id, status: "executed", episode_complete: true } }) + "\n");
    await commands.get("_cognitive_sync").handler("1");
    assert.equal((await tools.get("reflect_component").execute("", { op: "redefine", kind: "tool", name: "helper", body: "def helper(args):\n    return 8" })).isError, false);
    const mounted = await tools.get("helper").execute("", { args: {} });
    assert.equal(mounted.isError, true);
    assert.match(mounted.content[0].text, /active policy/);
    assert.equal((await tools.get("python").execute("", { code: "helper({})" })).isError, true);
  } finally {
    hooks.get("session_shutdown")?.();
    for (const [key, value] of previous) value === undefined ? delete process.env[key] : process.env[key] = value;
  }
});

for (const inTask of [false, true]) test(`CL executable L5 disables periodic ADAPT and indexes settled public episode; in_task=${inTask}`, async () => {
  const root = mkdtempSync(join(tmpdir(), "cl-domain-"));
  const saved = new Map(["CLBENCH_RUN_ROOT", "CLBENCH_EVOLUTION", "CLBENCH_PRIME_P3"].map(k => [k, process.env[k]]));
  Object.assign(process.env, { CLBENCH_RUN_ROOT: root, CLBENCH_EVOLUTION: "1", CLBENCH_PRIME_P3: "1" });
  try {
    const tools = new Map<string, any>(), commands = new Map<string, any>(), hooks = new Map<string, any>();
    install({ registerTool: (tool: any) => tools.set(tool.name, tool), registerCommand: (name: string, command: any) => commands.set(name, command), on: (name: string, hook: any) => hooks.set(name, hook) } as any);
    const published = await tools.get("reflect_component").execute("", { op: "define", kind: "orchestration", name: "policy", body: inTask ? policy.replace("everyNUnits:0", 'mode:"in_task",everyNUnits:1') : policy });
    assert.equal(published.isError, false, published.content[0].text);
    appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 1, type: "input", task: { prompt: "example" } }) + "\n");
    await commands.get("_cognitive_sync").handler("1");
    const action = await tools.get("submit_response").execute("a1", { action: { answer: 1 } });
    appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 2, type: "receipt", receipt: { action_id: action.details.action_id, status: "executed", episode_complete: true } }) + "\n");
    await commands.get("_cognitive_sync").handler("2");
    const sync = JSON.parse(readFileSync(join(root, "sync-2.json"), "utf8"));
    assert.equal(sync.ok, true, sync.error);
    assert.equal(sync.adapt_due, false);
    assert.equal(JSON.parse(readFileSync(join(root, "episode-index.json"), "utf8"))[0].receiptSequence, 2);
    const context = await hooks.get("before_agent_start")({ systemPrompt: "base" }, {});
    assert.match(context.systemPrompt, /RECENT SETTLED EPISODES/);
  } finally { for (const [key, value] of saved) value === undefined ? delete process.env[key] : process.env[key] = value; }
});

test("settled episode context folds old Pi exchanges and retains current query", async () => {
  const root = mkdtempSync(join(tmpdir(), "cl-fold-"));
  const saved = process.env.CLBENCH_RUN_ROOT;
  process.env.CLBENCH_RUN_ROOT = root;
  try {
    const tools = new Map<string, any>(), commands = new Map<string, any>(), hooks = new Map<string, any>();
    install({ registerTool: (tool: any) => tools.set(tool.name, tool),
      registerCommand: (name: string, command: any) => commands.set(name, command),
      on: (name: string, hook: any) => hooks.set(name, hook) } as any);
    appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 1, type: "input", task: { prompt: "first" } }) + "\n");
    await commands.get("_cognitive_sync").handler("1");
    const action = await tools.get("submit_response").execute("first-action", { action: { answer: 1 } });
    appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 2, type: "receipt", receipt: {
      action_id: action.details.action_id, status: "executed", episode_complete: true, feedback: "counterexample: old rule failed",
    } }) + "\n");
    await commands.get("_cognitive_sync").handler("2");
    const old = [{ role: "user", content: "## Current task query\nfirst" },
      { role: "assistant", content: [{ type: "text", text: "private prior analysis" }] }];
    assert.equal(hooks.get("context")({ messages: old }), undefined);
    appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 3, type: "input", task: { prompt: "second" } }) + "\n");
    await commands.get("_cognitive_sync").handler("3");
    const current = { role: "user", content: [{ type: "text", text: "## Feedback from the task\ncounterexample: old rule failed\n## Current task query\nsecond" }] };
    const folded = hooks.get("context")({ messages: [...old, { role: "toolResult", content: "old tool output" }, current] });
    assert.deepEqual(folded.messages, [current]);
    assert.match((await hooks.get("before_agent_start")({ systemPrompt: "base" })).systemPrompt, /RECENT SETTLED EPISODES/);
  } finally { saved === undefined ? delete process.env.CLBENCH_RUN_ROOT : process.env.CLBENCH_RUN_ROOT = saved; }
});

test("episode index keeps older contradictions when the recent window fills", () => {
  const root = mkdtempSync(join(tmpdir(), "cl-index-"));
  const store = new EpisodeStore(join(root, "episodes.json"), 8);
  for (let sequence = 1; sequence <= 20; sequence++) store.append({ sequence, inputSequence: sequence * 2 - 1,
    receiptSequence: sequence * 2, input: "query", receipt: "feedback", outcome: "executed", important: sequence === 2 });
  assert.equal(store.list().length, 8);
  assert.ok(store.list().some(item => item.sequence === 2));
  assert.match(store.render(), /#2 input@3/);
  assert.match(store.render(), /#20 input@39/);
  assert.match(store.render(300), /#20 input@39/);
});

test("CL contradiction wakes review even when a later memory check is supported", async () => {
  const root = mkdtempSync(join(tmpdir(), "cl-contradiction-"));
  const saved = new Map(["CLBENCH_RUN_ROOT", "CLBENCH_EVOLUTION", "CLBENCH_PRIME_P1", "CLBENCH_PRIME_P2", "CLBENCH_PRIME_P3"].map(k => [k, process.env[k]]));
  Object.assign(process.env, { CLBENCH_RUN_ROOT: root, CLBENCH_EVOLUTION: "1", CLBENCH_PRIME_P1: "1", CLBENCH_PRIME_P2: "1", CLBENCH_PRIME_P3: "1" });
  try {
    const tools = new Map<string, any>(), commands = new Map<string, any>();
    install({ registerTool: (tool: any) => tools.set(tool.name, tool), registerCommand: (name: string, command: any) => commands.set(name, command), on: () => undefined } as any);
    const authored = await tools.get("python").execute("", { code: "@tool\ndef check_bad(args):\n    return {'status': 'counterexample', 'witness': 'bad evidence'}\n@tool\ndef check_good(args):\n    return {'status': 'supported', 'witness': 'good evidence'}" });
    assert.equal(authored.isError, false, authored.content[0].text);
    for (const [name, check] of [["bad", "check_bad"], ["good", "check_good"]]) {
      const defined = await tools.get("reflect_component").execute("", { op: "define", kind: "memory", name, body: `Rule\ncheck:tool:${check}` });
      assert.equal(defined.isError, false, defined.content[0].text);
    }
    const body = `// loop-policy-ts-v1
import type {LoopEvent,LoopView,PolicyResult} from "@harness/orchestration";
export function initialState(){return null;}
export function reduce(_event:LoopEvent,_state:null,_view:LoopView):PolicyResult{return {state:null,policy:{use:{},flow:{onSettle:"inherit"},evolution:{everyNUnits:0,onEvents:["contradiction"]}}};}`;
    const published = await tools.get("reflect_component").execute("", { op: "define", kind: "orchestration", name: "policy", body });
    assert.equal(published.isError, false, published.content[0].text);
    const action = await tools.get("submit_response").execute("a1", { action: { answer: 1 } });
    appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 1, type: "receipt", receipt: { action_id: action.details.action_id, status: "executed", episode_complete: true, run_complete: false } }) + "\n");
    await commands.get("_cognitive_sync").handler("1");
    const sync = JSON.parse(readFileSync(join(root, "sync-1.json"), "utf8"));
    assert.equal(sync.ok, true, sync.error);
    assert.equal(sync.adapt_due, true);
    const checks = readFileSync(join(root, "memory-checks.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
    assert.deepEqual(checks.map(item => item.status), ["counterexample", "supported"]);
  } finally { for (const [key, value] of saved) value === undefined ? delete process.env[key] : process.env[key] = value; }
});

test("CL L5 verifyBeforeSubmit gate surfaces controls in systemPrompt and requires python verification before submission", async () => {
  const root = mkdtempSync(join(tmpdir(), "cl-l5-verify-gate-"));
  const saved = new Map(["CLBENCH_RUN_ROOT", "CLBENCH_EVOLUTION", "CLBENCH_PRIME_P1", "CLBENCH_PRIME_P2", "CLBENCH_PRIME_P3"].map(k => [k, process.env[k]]));
  Object.assign(process.env, { CLBENCH_RUN_ROOT: root, CLBENCH_EVOLUTION: "0", CLBENCH_PRIME_P1: "1", CLBENCH_PRIME_P2: "1", CLBENCH_PRIME_P3: "1" });
  const tools = new Map<string, any>(), commands = new Map<string, any>(), hooks = new Map<string, any>();
  try {
    install({
      registerTool: (tool: any) => tools.set(tool.name, tool),
      registerCommand: (name: string, command: any) => commands.set(name, command),
      on: (name: string, hook: any) => hooks.set(name, hook),
    } as any);
    const verifyPolicy = `// loop-policy-ts-v1
import type {LoopEvent,LoopView,PolicyResult} from "@harness/orchestration";
export function initialState(){return null;}
export function reduce(_event:LoopEvent,_state:null,_view:LoopView):PolicyResult{
  return {state:null,policy:{use:{},flow:{onSettle:"inherit"},controls:{phase:"VERIFY",verifyBeforeSubmit:true,effort:"high"}}};
}`;
    const defined = await tools.get("reflect_component").execute("", { op: "define", kind: "orchestration", name: "policy", body: verifyPolicy });
    assert.equal(defined.isError, false, defined.content[0].text);

    // Trigger unit boundary settlement so activePolicy controls sync into ControlPlane.
    const initial = await tools.get("submit_response").execute("init", { action: { answer: 1 } });
    appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({
      sequence: 1,
      type: "receipt",
      receipt: { action_id: initial.details.action_id, status: "executed", episode_complete: true, run_complete: false },
    }) + "\n");
    await commands.get("_cognitive_sync").handler("1");

    const promptHook = hooks.get("before_agent_start");
    const rendered = await promptHook?.({ systemPrompt: "BASE_SYSTEM" }, {});
    assert.match(rendered?.systemPrompt ?? "", /Current loop phase: VERIFY/);
    assert.match(rendered?.systemPrompt ?? "", /verifyBeforeSubmit=true/);

    const blocked = await tools.get("submit_response").execute("unverified", { action: { answer: 2 } });
    assert.equal(blocked.isError, true);
    assert.match(blocked.content[0].text, /verifyBeforeSubmit/);
    assert.equal(blocked.details?.clbench_action, undefined);

    const verifiedPython = await tools.get("python").execute("local-check", { code: "verified_value = 2 + 2\nverified_value" });
    assert.equal(verifiedPython.isError, false, verifiedPython.content[0].text);

    const submitted = await tools.get("submit_response").execute("verified", { action: { answer: 2 } });
    assert.notEqual(submitted.isError, true);
    assert.deepEqual(submitted.details?.clbench_action, { answer: 2 });
  } finally {
    hooks.get("session_shutdown")?.();
    for (const [key, value] of saved) value === undefined ? delete process.env[key] : process.env[key] = value;
  }
});
