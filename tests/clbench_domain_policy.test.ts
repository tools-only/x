import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { EpisodeStore } from "../packages/cognitive-harness/src/episodic_store.ts";
import { buildCompactDossier } from "../packages/cognitive-harness/src/kernel/host_pi_compact_dossier.ts";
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

test("CL executable L5 treats maxRounds=0 as uncapped instead of disabling ADAPT", async () => {
  const cases: Array<{
    label: string;
    evolution: string;
    units: number;
    expectedDue: boolean[];
    withContradiction?: boolean;
    checkAdaptRoundsZero?: boolean;
  }> = [
    { label: "everyNUnits=1", evolution: "{everyNUnits:1,maxRounds:0}", units: 2, expectedDue: [true, true], checkAdaptRoundsZero: true },
    { label: "everyNUnits=3", evolution: "{everyNUnits:3,maxRounds:0}", units: 3, expectedDue: [false, false, true] },
    { label: "onEvents=contradiction", evolution: '{everyNUnits:0,onEvents:["contradiction"],maxRounds:0}', units: 1, expectedDue: [true], withContradiction: true },
    { label: "idle everyNUnits=0", evolution: "{everyNUnits:0,maxRounds:0}", units: 1, expectedDue: [false] },
  ];
  for (const item of cases) {
    const root = mkdtempSync(join(tmpdir(), "cl-maxrounds-zero-"));
    const saved = new Map(["CLBENCH_RUN_ROOT", "CLBENCH_EVOLUTION", "CLBENCH_PRIME_P1", "CLBENCH_PRIME_P2", "CLBENCH_PRIME_P3"].map(k => [k, process.env[k]]));
    Object.assign(process.env, { CLBENCH_RUN_ROOT: root, CLBENCH_EVOLUTION: "1", CLBENCH_PRIME_P1: "1", CLBENCH_PRIME_P2: "1", CLBENCH_PRIME_P3: "1" });
    const tools = new Map<string, any>(), commands = new Map<string, any>(), hooks = new Map<string, any>();
    try {
      install({
        registerTool: (tool: any) => tools.set(tool.name, tool),
        registerCommand: (name: string, command: any) => commands.set(name, command),
        on: (name: string, hook: any) => hooks.set(name, hook),
      } as any);
      if (item.withContradiction) {
        const authored = await tools.get("python").execute("", { code: "@tool\ndef check_contra(args):\n    return 'counterexample: mismatch'" });
        assert.equal(authored.isError, false, authored.content[0].text);
        const mem = await tools.get("reflect_component").execute("", { op: "define", kind: "memory", name: "rule", body: "Rule\ncheck:tool:check_contra" });
        assert.equal(mem.isError, false, mem.content[0].text);
      }
      const body = `// loop-policy-ts-v1
import type {LoopEvent,LoopView,PolicyResult} from "@harness/orchestration";
export function initialState(){return null;}
export function reduce(_event:LoopEvent,_state:null,_view:LoopView):PolicyResult{return {state:null,policy:{use:{},flow:{onSettle:"inherit"},evolution:${item.evolution}}};}`;
      const published = await tools.get("reflect_component").execute("", { op: "define", kind: "orchestration", name: "policy", body });
      assert.equal(published.isError, false, `${item.label}: ${published.content[0].text}`);
      const observedDue: boolean[] = [];
      for (let u = 1; u <= item.units; u++) {
        const action = await tools.get("submit_response").execute(`a${u}`, { action: { answer: u } });
        appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({
          sequence: u, type: "receipt",
          receipt: { action_id: action.details.action_id, status: "executed", episode_complete: true, run_complete: false },
        }) + "\n");
        await commands.get("_cognitive_sync").handler(String(u));
        const sync = JSON.parse(readFileSync(join(root, `sync-${u}.json`), "utf8"));
        assert.equal(sync.ok, true, `${item.label} unit ${u}: ${sync.error}`);
        observedDue.push(Boolean(sync.adapt_due));
      }
      assert.deepEqual(observedDue, item.expectedDue, item.label);
      if (item.checkAdaptRoundsZero) {
        const decisions = readFileSync(join(root, "orchestration-decisions.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
        assert.ok(decisions.length >= 2);
        for (const decision of decisions) {
          assert.equal(decision.adapt_due, true, item.label);
          assert.equal(decision.policy?.adapt_rounds, 0, item.label);
        }
      }
    } finally {
      hooks.get("session_shutdown")?.();
      for (const [key, value] of saved) value === undefined ? delete process.env[key] : process.env[key] = value;
    }
  }
});

test("CL memory check:tool normalizes verdict synonyms, strings, and array witnesses", async () => {
  const root = mkdtempSync(join(tmpdir(), "cl-memcheck-norm-"));
  const saved = new Map(["CLBENCH_RUN_ROOT", "CLBENCH_EVOLUTION", "CLBENCH_PRIME_P1", "CLBENCH_PRIME_P2", "CLBENCH_PRIME_P3"].map(k => [k, process.env[k]]));
  Object.assign(process.env, { CLBENCH_RUN_ROOT: root, CLBENCH_EVOLUTION: "0", CLBENCH_PRIME_P1: "1", CLBENCH_PRIME_P2: "1", CLBENCH_PRIME_P3: "1" });
  const tools = new Map<string, any>(), commands = new Map<string, any>(), hooks = new Map<string, any>();
  try {
    install({
      registerTool: (tool: any) => tools.set(tool.name, tool),
      registerCommand: (name: string, command: any) => commands.set(name, command),
      on: (name: string, hook: any) => hooks.set(name, hook),
    } as any);
    const code = [
      "@tool",
      "def chk_verdict_ok(args): return {'verdict': 'supported', 'problems': []}",
      "@tool",
      "def chk_verdict_bad(args): return {'verdict': 'counterexample', 'problems': ['dup 7/9']}",
      "@tool",
      "def chk_str_ok(args): return 'supported'",
      "@tool",
      "def chk_str_bad(args): return 'counterexample: dup 7/9'",
      "@tool",
      "def chk_done_only(args): return {'done': True, 'issues': []}",
      "@tool",
      "def chk_bare_ok(args): return {'ok': True}",
    ].join("\n");
    const authored = await tools.get("python").execute("", { code });
    assert.equal(authored.isError, false, authored.content[0].text);
    const bindings: Array<[string, string]> = [
      ["m_verdict_ok", "chk_verdict_ok"],
      ["m_verdict_bad", "chk_verdict_bad"],
      ["m_str_ok", "chk_str_ok"],
      ["m_str_bad", "chk_str_bad"],
      ["m_done_only", "chk_done_only"],
      ["m_bare_ok", "chk_bare_ok"],
    ];
    for (const [memName, toolName] of bindings) {
      const def = await tools.get("reflect_component").execute("", { op: "define", kind: "memory", name: memName, body: `Rule\ncheck:tool:${toolName}` });
      assert.equal(def.isError, false, def.content[0].text);
    }
    const action = await tools.get("submit_response").execute("a1", { action: { answer: 1 } });
    appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({
      sequence: 1, type: "receipt",
      receipt: { action_id: action.details.action_id, status: "executed", episode_complete: true, run_complete: false },
    }) + "\n");
    await commands.get("_cognitive_sync").handler("1");
    const byMem = new Map<string, any>(
      readFileSync(join(root, "memory-checks.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line)).map(row => [row.memory, row]),
    );
    assert.equal(byMem.get("m_verdict_ok")?.status, "supported");
    assert.equal(byMem.get("m_verdict_bad")?.status, "counterexample");
    assert.equal(byMem.get("m_verdict_bad")?.witness, "dup 7/9");
    assert.equal(byMem.get("m_str_ok")?.status, "supported");
    assert.equal(byMem.get("m_str_bad")?.status, "counterexample");
    assert.equal(byMem.get("m_str_bad")?.witness, "dup 7/9");
    assert.equal(byMem.get("m_done_only")?.status, "error");
    assert.match(byMem.get("m_done_only")?.witness ?? "", /\{"status":"supported"\|"counterexample"\|"unknown","witness":"\.\.\."\}/);
    assert.equal(byMem.get("m_bare_ok")?.status, "error");
    assert.match(byMem.get("m_bare_ok")?.witness ?? "", /\{"status":"supported"\|"counterexample"\|"unknown","witness":"\.\.\."\}/);
  } finally {
    hooks.get("session_shutdown")?.();
    for (const [key, value] of saved) value === undefined ? delete process.env[key] : process.env[key] = value;
  }
});

test("CL persistent python -I preloads harness_ctx derived cache and persists across restarts", async () => {
  const root = mkdtempSync(join(tmpdir(), "cl-ctx-cache-"));
  const saved = new Map(["CLBENCH_RUN_ROOT", "CLBENCH_EVOLUTION", "CLBENCH_PRIME_P1", "HARNESS_CACHE_DIR", "HARNESS_WORKSPACE"].map(k => [k, process.env[k]]));
  delete process.env.HARNESS_CACHE_DIR;
  delete process.env.HARNESS_WORKSPACE;
  Object.assign(process.env, { CLBENCH_RUN_ROOT: root, CLBENCH_EVOLUTION: "0", CLBENCH_PRIME_P1: "1" });
  const tools = new Map<string, any>(), hooks = new Map<string, any>();
  try {
    install({
      registerTool: (tool: any) => tools.set(tool.name, tool),
      registerCommand: () => {},
      on: (name: string, hook: any) => hooks.set(name, hook),
    } as any);
    const writeRes = await tools.get("python").execute("w1", {
      code: [
        "import harness_ctx as ctx",
        "k = ctx.cache_key({'scan': 1})",
        "put = ctx.cache_put('obs', k, {'bands': [1, 2]}, meta={'src': 'unit'})",
        "put",
      ].join("\n"),
    });
    assert.equal(writeRes.isError, false, writeRes.content[0].text);
    hooks.get("session_shutdown")?.();

    // Restart a fresh host pointing at the same run root and verify cached state survives.
    tools.clear();
    hooks.clear();
    install({
      registerTool: (tool: any) => tools.set(tool.name, tool),
      registerCommand: () => {},
      on: (name: string, hook: any) => hooks.set(name, hook),
    } as any);
    const readRes = await tools.get("python").execute("r1", {
      code: [
        "import json, harness_ctx as ctx",
        "k = ctx.cache_key({'scan': 1})",
        "got = ctx.cache_get('obs', k)",
        "json.dumps({'hit': got['hit'], 'value': got['value'], 'count': len(ctx.cache_list('obs'))})",
      ].join("\n"),
    });
    assert.equal(readRes.isError, false, readRes.content[0].text);
    const outer = JSON.parse(readRes.content[0].text);
    const encoded = typeof outer.result === "string" ? outer.result : typeof outer.value === "string" ? outer.value : typeof outer.text === "string" ? outer.text : readRes.content[0].text;
    const parsed = JSON.parse(encoded.startsWith("'") && encoded.endsWith("'") ? encoded.slice(1, -1) : encoded);
    assert.equal(parsed.hit, true, readRes.content[0].text);
    assert.deepEqual(parsed.value, { bands: [1, 2] });
    assert.equal(parsed.count, 1);
  } finally {
    hooks.get("session_shutdown")?.();
    for (const [key, value] of saved) value === undefined ? delete process.env[key] : process.env[key] = value;
  }
});

test("CL decision_facts and compact objective_facts expose feedback_grounding and cache_state", async () => {
  const root = mkdtempSync(join(tmpdir(), "cl-facts-grounding-"));
  const saved = new Map(["CLBENCH_RUN_ROOT", "CLBENCH_EVOLUTION", "CLBENCH_PRIME_P1", "HARNESS_CACHE_DIR", "HARNESS_WORKSPACE"].map(k => [k, process.env[k]]));
  delete process.env.HARNESS_CACHE_DIR;
  delete process.env.HARNESS_WORKSPACE;
  Object.assign(process.env, { CLBENCH_RUN_ROOT: root, CLBENCH_EVOLUTION: "1", CLBENCH_PRIME_P1: "1" });
  const tools = new Map<string, any>(), commands = new Map<string, any>(), hooks = new Map<string, any>();
  try {
    install({
      registerTool: (tool: any) => tools.set(tool.name, tool),
      registerCommand: (name: string, command: any) => commands.set(name, command),
      on: (name: string, hook: any) => hooks.set(name, hook),
    } as any);
    const cached = await tools.get("python").execute("c1", {
      code: "import harness_ctx as ctx, time\nctx.cache_put('state', 'latest', {'step': 1})\nctx.cache_put('state', 'stale', {'step': 0}, ttl_s=0.001)\ntime.sleep(0.01)",
    });
    assert.equal(cached.isError, false, cached.content[0].text);
    const a1 = await tools.get("submit_response").execute("a1", { action: { answer: 1 } });
    appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({
      sequence: 1, type: "receipt",
      receipt: { action_id: a1.details.action_id, status: "executed", episode_complete: true, run_complete: false },
    }) + "\n");
    await commands.get("_cognitive_sync").handler("1");
    let capturedDossier: any;
    await commands.get("_cognitive_adapt").handler("", {
      model: { id: "fixture", provider: "fixture" },
      modelRegistry: {
        streamSimple: (_m: any, req: any) => {
          capturedDossier = JSON.parse(req.messages[0].content[0].text);
          return {
            result: async () => ({
              stopReason: "toolUse",
              usage: {},
              content: [{ type: "toolCall", id: "fin-1", name: "finish_evolution", arguments: { decision: "no_change", note: "ok" } }],
            }),
          };
        },
      },
    });
    assert.deepEqual(capturedDossier.decision_facts.feedback_grounding, {
      scored_units: 0,
      rejected_or_error_units: 0,
      executed_unscored_units: 1,
    });
    assert.deepEqual(capturedDossier.decision_facts.cache_state.namespaces, ["state"]);
    assert.equal(capturedDossier.decision_facts.cache_state.total_entries, 1);
    assert.equal(capturedDossier.decision_facts.cache_state.expired_entries, 1);
    assert.ok(typeof capturedDossier.decision_facts.cache_state.last_updated_at === "string");

    const compactText = buildCompactDossier({
      passTrack: "unified",
      passSignals: ["milestone"],
      boundary: { sequence: 1, task: { prompt: "test" }, receipt: { status: "executed" }, cadenceSnapshot: {} },
      brief: {},
      system: {
        control: { getControls: () => ({}) },
        store: { list: () => [] },
        componentAttribution: () => [],
        trials: { list: () => [] },
        continuity: { snapshot: () => ({}) },
        adapter: {},
      },
      evidence: { component_versions: [] },
      reviews: [],
      checks: [],
      processEvents: [],
      findings: [],
      unitMetaByIndex: new Map(),
      lastTaskSequence: 0,
      historyEvents: [],
      roleOf: () => undefined,
      feedbackGrounding: { scored_units: 0, rejected_or_error_units: 0, executed_unscored_units: 1 },
      cacheState: { namespaces: ["state"], total_entries: 1, expired_entries: 1, last_updated_at: "2026-12-23T00:00:00.000Z" },
      records: () => [],
      root,
    });
    const compact = JSON.parse(compactText);
    assert.deepEqual(compact.objective_facts.feedback_grounding, {
      scored_units: 0,
      rejected_or_error_units: 0,
      executed_unscored_units: 1,
    });
    assert.deepEqual(compact.objective_facts.cache_state, {
      namespaces: ["state"],
      total_entries: 1,
      expired_entries: 1,
      last_updated_at: "2026-12-23T00:00:00.000Z",
    });
  } finally {
    hooks.get("session_shutdown")?.();
    for (const [key, value] of saved) value === undefined ? delete process.env[key] : process.env[key] = value;
  }
});

test("CL on_events with warmupUnits suppresses healthy warmup reviews and wakes on invalid, tool_error, or grounded milestone", async () => {
  const root = mkdtempSync(join(tmpdir(), "cl-on-events-warmup-"));
  const saved = new Map([
    "CLBENCH_RUN_ROOT", "CLBENCH_EVOLUTION", "CLBENCH_EVOLUTION_MODE",
    "CLBENCH_WARMUP_UNITS", "CLBENCH_MILESTONE_EVERY_N", "CLBENCH_PRIME_P1",
  ].map(k => [k, process.env[k]]));
  Object.assign(process.env, {
    CLBENCH_RUN_ROOT: root,
    CLBENCH_EVOLUTION: "1",
    CLBENCH_EVOLUTION_MODE: "on_events",
    CLBENCH_WARMUP_UNITS: "3",
    CLBENCH_MILESTONE_EVERY_N: "4",
    CLBENCH_PRIME_P1: "1",
  });
  const tools = new Map<string, any>(), commands = new Map<string, any>(), hooks = new Map<string, any>();
  try {
    install({
      registerTool: (tool: any) => tools.set(tool.name, tool),
      registerCommand: (name: string, command: any) => commands.set(name, command),
      on: (name: string, hook: any) => hooks.set(name, hook),
    } as any);
    let seq = 0;
    const settle = async (status = "executed", score?: number) => {
      seq++;
      appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({
        sequence: seq, type: "input", task: { prompt: `ep ${seq}` },
      }) + "\n");
      await commands.get("_cognitive_sync").handler(String(seq));
      const a = await tools.get("submit_response").execute(`a-${seq}`, { action: { answer: seq } });
      seq++;
      appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({
        sequence: seq, type: "receipt",
        receipt: { action_id: a.details.action_id, status, episode_complete: true, run_complete: false,
          ...(typeof score === "number" ? { score } : {}) },
      }) + "\n");
      await commands.get("_cognitive_sync").handler(String(seq));
      return JSON.parse(readFileSync(join(root, `sync-${seq}.json`), "utf8"));
    };
    // Warmup episodes 1-3: healthy executed receipts stay quiet.
    assert.equal((await settle("executed")).adapt_due, false);
    assert.equal((await settle("executed")).adapt_due, false);
    assert.equal((await settle("executed")).adapt_due, false);
    // Episode 4: blind feedback (executed without a score) does not ground a milestone.
    assert.equal((await settle("executed")).adapt_due, false);
    // Episode 5: rejected wakes immediately even without scored feedback.
    assert.equal((await settle("rejected")).adapt_due, true);
    // Episode 6: task tool error wakes immediately even on executed receipt.
    seq++;
    appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({
      sequence: seq, type: "input", task: { prompt: `ep ${seq}` },
    }) + "\n");
    await commands.get("_cognitive_sync").handler(String(seq));
    const hookEnd = hooks.get("tool_execution_end");
    assert.ok(hookEnd);
    await hookEnd({ toolName: "python", toolCallId: "err-1", isError: true, result: { content: [{ type: "text", text: "boom" }] } });
    const a6 = await tools.get("submit_response").execute(`a-${seq}`, { action: { answer: 6 } });
    seq++;
    appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({
      sequence: seq, type: "receipt",
      receipt: { action_id: a6.details.action_id, status: "executed", episode_complete: true, run_complete: false },
    }) + "\n");
    await commands.get("_cognitive_sync").handler(String(seq));
    assert.equal(JSON.parse(readFileSync(join(root, `sync-${seq}.json`), "utf8")).adapt_due, true);
    // Episode 7 stays quiet; episode 8 is a milestone bounded by a scored receipt.
    assert.equal((await settle("executed")).adapt_due, false);
    assert.equal((await settle("executed", 90)).adapt_due, true);
  } finally {
    hooks.get("session_shutdown")?.();
    for (const [key, value] of saved) value === undefined ? delete process.env[key] : process.env[key] = value;
  }
});

test("CL on_events keeps adapt_on_failure-only declarative policy on the event schedule while explicit adapt_every still overrides", async () => {
  const root = mkdtempSync(join(tmpdir(), "cl-on-events-declarative-"));
  const saved = new Map([
    "CLBENCH_RUN_ROOT", "CLBENCH_EVOLUTION", "CLBENCH_EVOLUTION_MODE",
    "CLBENCH_WARMUP_UNITS", "CLBENCH_MILESTONE_EVERY_N", "CLBENCH_PRIME_P1", "CLBENCH_PRIME_P3",
  ].map(k => [k, process.env[k]]));
  Object.assign(process.env, {
    CLBENCH_RUN_ROOT: root,
    CLBENCH_EVOLUTION: "1",
    CLBENCH_EVOLUTION_MODE: "on_events",
    CLBENCH_WARMUP_UNITS: "0",
    CLBENCH_MILESTONE_EVERY_N: "0",
    CLBENCH_PRIME_P1: "1",
    CLBENCH_PRIME_P3: "1",
  });
  const tools = new Map<string, any>(), commands = new Map<string, any>(), hooks = new Map<string, any>();
  try {
    install({
      registerTool: (tool: any) => tools.set(tool.name, tool),
      registerCommand: (name: string, command: any) => commands.set(name, command),
      on: (name: string, hook: any) => hooks.set(name, hook),
    } as any);
    let seq = 0;
    const settleBlind = async () => {
      seq++;
      appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({
        sequence: seq, type: "input", task: { prompt: `ep ${seq}` },
      }) + "\n");
      await commands.get("_cognitive_sync").handler(String(seq));
      const a = await tools.get("submit_response").execute(`a-${seq}`, { action: { answer: seq } });
      seq++;
      appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({
        sequence: seq, type: "receipt",
        receipt: { action_id: a.details.action_id, status: "executed", episode_complete: true, run_complete: false },
      }) + "\n");
      await commands.get("_cognitive_sync").handler(String(seq));
      return JSON.parse(readFileSync(join(root, `sync-${seq}.json`), "utf8"));
    };
    const publish = (op: string, body: string) =>
      tools.get("reflect_component").execute("", { op, kind: "orchestration", name: "routine", body, scope: "game" });
    assert.equal((await publish("define", "adapt_on_failure: false")).isError, false);
    assert.equal((await settleBlind()).adapt_due, false);
    assert.equal((await publish("redefine", "adapt_on_failure: true")).isError, false);
    assert.equal((await settleBlind()).adapt_due, false);
    // An explicit adapt_every remains an agent-declared schedule override.
    assert.equal((await publish("redefine", "adapt_every: 2\nadapt_on_failure: false")).isError, false);
    assert.equal((await settleBlind()).adapt_due, false);
    assert.equal((await settleBlind()).adapt_due, true);
  } finally {
    hooks.get("session_shutdown")?.();
    for (const [key, value] of saved) value === undefined ? delete process.env[key] : process.env[key] = value;
  }
});
