import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { LayeredComponents } from "../demo/arc_layered_components.ts";
import install from "../integrations/continual_learning_bench/extension.ts";

test("public synchronization and workspace publication feed the shared kernel event log", async () => {
  const root = mkdtempSync(join(tmpdir(), "clbench-kernel-"));
  const previous = new Map(["CLBENCH_RUN_ROOT", "CLBENCH_PRIME_P1"].map(key => [key, process.env[key]]));
  Object.assign(process.env, { CLBENCH_RUN_ROOT: root, CLBENCH_PRIME_P1: "1" });
  const hooks = new Map<string, any>();
  try {
    const tools = new Map<string, any>(), commands = new Map<string, any>();
    install({ registerTool: (tool: any) => tools.set(tool.name, tool), on: (name: string, fn: any) => hooks.set(name, fn),
      registerCommand: (name: string, command: any) => commands.set(name, command) } as any);
    appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 1, type: "input", task: { prompt: "check values" } }) + "\n");
    await commands.get("_cognitive_sync").handler("1");
    const response = await tools.get("python").execute("publish", { code: '@tool\ndef normalize(args):\n    return args["value"]\nnormalize({"value": 4})' });
    assert.equal(response.isError, false);
    assert.ok(existsSync(join(root, "events.jsonl")), "production Pi host must record shared kernel events");
    const events = readFileSync(join(root, "events.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.ok(events.some(event => event.kind === "input"));
    assert.ok(events.some(event => event.kind === "publication" && event.payload.name === "normalize"));
    assert.ok(events.some(event => event.kind === "bound_use" && event.payload.component.name === "normalize"));
    assert.ok(existsSync(join(root, "continuity-state.json")));
  } finally {
    hooks.get("session_shutdown")?.();
    for (const [key, value] of previous) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  }
});

test("Pi records exact prompt injection without counting skill indexes", async () => {
  const root = mkdtempSync(join(tmpdir(), "clbench-injection-"));
  const previous = process.env.CLBENCH_RUN_ROOT;
  process.env.CLBENCH_RUN_ROOT = root;
  const hooks = new Map<string, any>();
  try {
    const tools = new Map<string, any>();
    install({ registerTool: (tool: any) => tools.set(tool.name, tool), on: (name: string, fn: any) => hooks.set(name, fn),
      registerCommand() {} } as any);
    for (const [kind, name, body] of [["prompt", "guidance", "Check exact values"], ["skill", "method", "Never inline this skill body"]]) {
      const result = await tools.get("reflect_component").execute("publish", { op: "define", kind, name, body, summary: "On-demand method", scope: "run" });
      assert.equal(result.isError, false, JSON.stringify(result));
    }
    const context = await hooks.get("before_agent_start")({ systemPrompt: "Task" }, {});
    assert.match(context.systemPrompt, /Check exact values/);
    assert.doesNotMatch(context.systemPrompt, /Never inline this skill body/);
    const events = readFileSync(join(root, "events.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    const injected = events.filter(event => event.kind === "receipt" && event.payload.injected === true);
    assert.equal(injected.length, 1);
    const exact = new LayeredComponents(join(root, "components")).current("prompt", "guidance")!;
    assert.equal(injected[0].payload.component.hash, exact.hash);
    assert.equal(injected[0].payload.intervention, true);
    assert.equal(injected[0].actor, "task");
  } finally {
    hooks.get("session_shutdown")?.();
    if (previous === undefined) delete process.env.CLBENCH_RUN_ROOT; else process.env.CLBENCH_RUN_ROOT = previous;
  }
});

test("author orchestration controls review cadence, revisions, restoration and budgets", async () => {
  const root = mkdtempSync(join(tmpdir(), "clbench-schedule-"));
  const keys = ["CLBENCH_RUN_ROOT", "CLBENCH_EVOLUTION", "CLBENCH_PRIME_P3", "CLBENCH_PRIME_P1"];
  const previous = keys.map(key => [key, process.env[key]]);
  Object.assign(process.env, { CLBENCH_RUN_ROOT: root, CLBENCH_EVOLUTION: "1", CLBENCH_PRIME_P3: "1", CLBENCH_PRIME_P1: "1" });
  try {
    const tools = new Map<string, any>();
    const commands = new Map<string, any>();
    install({ registerTool: (tool: any) => tools.set(tool.name, tool), on: () => undefined,
      registerCommand: (name: string, command: any) => commands.set(name, command) } as any);
    const publish = (body: string, op = "redefine", scope = "game") => tools.get("reflect_component").execute("", { op, kind: "orchestration", name: "routine", body, scope });
    assert.equal((await publish("adapt_every: 2\nadapt_rounds: 5\nadapt_timeout_seconds: 60", "define")).isError, false);
    const settle = async (sequence: number, status = "executed", final = false) => {
      const action = await tools.get("submit_response").execute(`schedule-${sequence}`, { action: { answer: sequence } });
      appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence, type: "receipt", receipt: {
        action_id: action.details.action_id,
        status, episode_complete: true, run_complete: final,
      } }) + "\n");
      await commands.get("_cognitive_sync").handler(String(sequence));
      return JSON.parse(readFileSync(join(root, `sync-${sequence}.json`), "utf8"));
    };
    assert.equal((await settle(1)).adapt_due, false);
    const boundary2 = await settle(2);
    assert.equal(boundary2.adapt_due, true);
    assert.equal(boundary2.adapt_timeout_seconds, 60);
    let calls = 0;
    await commands.get("_cognitive_adapt").handler("", { model: { id: "fixture", provider: "fixture" }, modelRegistry: {
      streamSimple: () => ({ result: async () => { calls++; return { stopReason: "toolUse", usage: {}, content: [
        { type: "toolCall", id: String(calls), name: "read_component", arguments: { kind: "orchestration", name: "routine" } },
      ] }; } }),
    } });
    assert.equal(calls, 5);
    assert.equal((await publish("adapt_every: 0")).isError, false);
    assert.equal((await settle(3)).adapt_due, false);
    assert.equal((await publish("adapt_rounds: -1")).isError, true);
    assert.equal(new LayeredComponents(join(root, "components")).current("orchestration", "routine")?.version, 2);
    await tools.get("reflect_component").execute("", { op: "restore", kind: "orchestration", name: "routine", version: 1 });
    assert.equal((await settle(4)).adapt_due, true);
    await publish("adapt_every: 0", "redefine", "level");
    assert.equal((await settle(5)).adapt_due, true);
    await publish("adapt_every: 0", "redefine");
    await tools.get("reflect_component").execute("", { op: "retire", kind: "orchestration", name: "routine" });
    const boundary6 = await settle(6);
    assert.equal(boundary6.adapt_due, true);
    assert.equal(boundary6.adapt_timeout_seconds, 600);
    await publish("adapt_every: 0\nadapt_on_failure: true", "redefine");
    assert.equal((await settle(7, "rejected")).adapt_due, true);
    await publish("adapt_every: 0\nadapt_on_failure: false", "redefine");
    assert.equal((await settle(8, "rejected")).adapt_due, false);
    assert.equal((await settle(9, "executed", true)).adapt_due, false);
    const audit = readFileSync(join(root, "orchestration-decisions.jsonl"), "utf8");
    assert.match(audit, /"adapt_due":false/);
    const tool = await tools.get("python").execute("", { code: "@tool\ndef lookup(args):\n    return args.get('value', [])" });
    assert.equal(tool.isError, false);
    const invalid = await tools.get("python").execute("", { code: "@tool\ndef missing(args):\n    return absent_global(args)" });
    assert.equal(invalid.isError, true);
    assert.match(invalid.content[0].text, /absent_global/);
  } finally {
    for (const [key, value] of previous) { if (value === undefined) delete process.env[key!]; else process.env[key!] = value; }
  }
});

test("completed public episode runs isolated ADAPT before the next input", async () => {
  const root = mkdtempSync(join(tmpdir(), "clbench-adapt-"));
  const previous = new Map(["CLBENCH_RUN_ROOT", "CLBENCH_EVOLUTION", "CLBENCH_PRIME_P1"].map(key => [key, process.env[key]]));
  process.env.CLBENCH_RUN_ROOT = root;
  process.env.CLBENCH_EVOLUTION = "1";
  process.env.CLBENCH_PRIME_P1 = "1";
  try {
    const tools = new Map<string, any>();
    const commands = new Map<string, any>();
    install({ registerTool: (tool: any) => tools.set(tool.name, tool), on: () => undefined,
      registerCommand: (name: string, command: any) => commands.set(name, command) } as any);
    appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 1, type: "input", task: { prompt: "first public query" } }) + "\n");
    await commands.get("_cognitive_sync").handler("1");
    const localSkill = await tools.get("reflect_component").execute("local-skill", {
      op: "define", kind: "skill", name: "local_method", body: "Check the public receipt.", summary: "Episode method", scope: "level",
    });
    assert.equal(localSkill.isError, false);
    const action = await tools.get("submit_response").execute("action-1", { action: { answer: "first" } });
    assert.equal(action.details.action_id, "action-1");
    appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 2, type: "receipt", receipt: {
      action_id: action.details.action_id, status: "executed", episode_complete: true, run_complete: false,
      feedback: "public feedback",
    } }) + "\n");
    await commands.get("_cognitive_sync").handler("2");
    assert.equal(JSON.parse(readFileSync(join(root, "sync-2.json"), "utf8")).ok, true);
    const model = { id: "fixture", provider: "fixture" };
    let rounds = 0;
    const reviewPrompts: string[] = [];
    await commands.get("_cognitive_adapt").handler("", { model, thinkingLevel: "medium", modelRegistry: {
      streamSimple: (selected: any, request: any, options: any) => {
        reviewPrompts.push(request.systemPrompt);
        assert.equal(selected, model);
        assert.equal(options.reasoning, "medium");
        assert.equal(request.tools.some((tool: any) => tool.name === "submit_response"), false);
        assert.match(request.messages[0].content[0].text, /public feedback/);
        const dossier = JSON.parse(request.messages[0].content[0].text);
        assert.deepEqual(dossier.active_components.find((item: any) => item.name === "local_method"), {
          kind: "skill", name: "local_method", version: 1, summary: "Episode method", scope: "level", status: "dormant",
        });
        rounds++;
        return { result: async () => rounds === 1 ? { stopReason: "toolUse", usage: { input: 4, output: 2 }, content: [
          { type: "toolCall", id: "publish", name: "python_inspect", arguments: { code: "@tool(role='digest')\ndef reusable(args):\n    return {'prompt': args['task']['prompt']}" } },
        ] } : { stopReason: "toolUse", usage: { input: 3, output: 1 }, content: [
          { type: "toolCall", id: "finish", name: "finish_evolution", arguments: { decision: "evolved", note: "published" } },
        ] } };
      },
    } });
    assert.equal(JSON.parse(readFileSync(join(root, "adapt-ack.json"), "utf8")).ok, true);
    assert.equal(reviewPrompts.length, 2);
    for (const prompt of reviewPrompts) {
      assert.deepEqual([...prompt.matchAll(/^## (.+)$/gm)].map(section => section[1]),
        ["Goal", "Review Inputs", "Output", "Optimization Targets", "Evolution Path", "Effect Review"]);
      assert.deepEqual([...prompt.matchAll(/^- (L[1-5]) /gm)].map(layer => layer[1]), ["L1", "L2", "L3", "L4", "L5"]);
      assert.match(prompt, /scope="game"/);
      assert.match(prompt, /method: skill:<name>/);
      assert.match(prompt, /finish_evolution/);
    }
    assert.equal(JSON.parse(readFileSync(join(root, "evolution-latest.json"), "utf8")).decision, "evolved");
    assert.equal(new LayeredComponents(join(root, "components")).current("tool", "reusable")?.version, 1);
    assert.equal(new LayeredComponents(join(root, "components")).current("tool", "reusable")?._host?.auto_scope?.role, "digest");
    assert.equal(readFileSync(join(root, "child-usage.jsonl"), "utf8").trim().split("\n").length, 2);
    appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 3, type: "input", task: { prompt: "second" } }) + "\n");
    await commands.get("_cognitive_sync").handler("3");
    assert.equal(JSON.parse(readFileSync(join(root, "sync-3.json"), "utf8")).ok, true);
    assert.equal(tools.has("reusable"), true);
    assert.match(readFileSync(join(root, "role-checks.jsonl"), "utf8"), /"tool":"reusable".*"status":"ok"/);
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("ADAPT receives complete public events through the settled boundary", async () => {
  const root = mkdtempSync(join(tmpdir(), "clbench-dossier-"));
  const previous = new Map(["CLBENCH_RUN_ROOT", "CLBENCH_EVOLUTION"].map(key => [key, process.env[key]]));
  process.env.CLBENCH_RUN_ROOT = root;
  process.env.CLBENCH_EVOLUTION = "1";
  try {
    const tools = new Map<string, any>();
    const hooks = new Map<string, any>();
    const commands = new Map<string, any>();
    install({ registerTool: (tool: any) => tools.set(tool.name, tool),
      on: (event: string, handler: any) => hooks.set(event, handler),
      registerCommand: (name: string, command: any) => commands.set(name, command) } as any);
    const prompt = "public context ".repeat(1800) + "last observation";
    const input = { sequence: 1, type: "input", task: { prompt } };
    const log = join(root, "public-events.jsonl");
    appendFileSync(log, JSON.stringify(input) + "\n");
    await commands.get("_cognitive_sync").handler("1");
    hooks.get("tool_execution_start")({ toolCallId: "calc", toolName: "python", args: { code: "2 + 2" } });
    hooks.get("tool_execution_end")({ toolCallId: "calc", toolName: "python", result: { content: [{ type: "text", text: "4" }] }, isError: false });
    hooks.get("message_end")({ message: { role: "assistant", usage: { input: 50, output: 3 }, content: [{ type: "thinking", thinking: "private reasoning marker" }] } });
    const action = await tools.get("submit_response").execute("action-long", { action: { answer: "tail-marker" } });
    const receipt = { sequence: 2, type: "receipt", receipt: {
      action_id: action.details.action_id, status: "executed", submitted_action: action.details.clbench_action,
      episode_complete: true, run_complete: false, feedback: "public feedback ".repeat(70) + "last result",
    } };
    appendFileSync(log, JSON.stringify(receipt) + "\n");
    await commands.get("_cognitive_sync").handler("2");
    const note = "observed ".repeat(35) + "pending check";
    const dossiers: any[] = [];
    const context = { model: { id: "fixture", provider: "fixture" }, modelRegistry: {
      streamSimple: (_model: any, request: any) => {
        if (request.messages.length === 1) dossiers.push(JSON.parse(request.messages[0].content[0].text));
        const retrieving = request.messages.length === 1;
        if (!retrieving && request.messages.at(-1).toolName === "read_process_evidence") {
          const retrieved = JSON.parse(request.messages.at(-1).content[0].text);
          assert.ok(retrieved.records.length >= 2);
          assert.doesNotMatch(JSON.stringify(retrieved), /unsynchronized query|hidden-score-marker/);
        }
        return { result: async () => ({ stopReason: "toolUse", usage: {}, content: [retrieving
          ? { type: "toolCall", id: "history", name: "read_process_evidence", arguments: { source: "public", offset: 0, limit: 20 } }
          : request.messages.at(-1).toolName === "read_process_evidence"
            ? { type: "toolCall", id: "finding", name: "review_finding", arguments: { id: "unresolved_method", statement: "Needs public verification", evidence_sequences: [1], next_check: "Inspect later public evidence" } }
            : { type: "toolCall", id: "finish", name: "finish_evolution", arguments: { decision: "no_change", note } },
        ] }) };
      },
    } };
    await commands.get("_cognitive_adapt").handler("", context);
    const state = JSON.parse(readFileSync(join(root, "continuity-state.json"), "utf8"));
    assert.equal(state.epistemic.openQuestions.find((question: any) => question.id === "unresolved_method")?.statement, "Needs public verification");
    const taskContext = (await hooks.get("before_agent_start")({ systemPrompt: "base" }, {})).systemPrompt;
    assert.match(taskContext, /Needs public verification/);
    assert.match(taskContext, /Inspect later public evidence/);
    assert.match(taskContext, /open_questions=1/);
    const nextInput = { sequence: 3, type: "input", task: { prompt: "next query" } };
    appendFileSync(log, JSON.stringify(nextInput) + "\n");
    await commands.get("_cognitive_sync").handler("3");
    const nextAction = await tools.get("submit_response").execute("next-action", { action: { answer: "next response" } });
    const nextReceipt = { sequence: 4, type: "receipt", receipt: {
      ...receipt.receipt, action_id: nextAction.details.action_id, submitted_action: nextAction.details.clbench_action,
    } };
    const future = { sequence: 5, type: "input", task: { prompt: "unsynchronized query", private_score: "hidden-score-marker" } };
    appendFileSync(log, [nextReceipt, future].map(item => JSON.stringify(item)).join("\n") + "\n");
    await commands.get("_cognitive_sync").handler("4");
    await commands.get("_cognitive_adapt").handler("", context);
    assert.equal(JSON.parse(readFileSync(join(root, "adapt-ack.json"), "utf8")).ok, true);
    assert.equal(dossiers.length, 2);
    assert.deepEqual(dossiers[0].completed_task, input.task);
    assert.deepEqual(dossiers[0].public_receipt, receipt.receipt);
    assert.deepEqual(dossiers[1].recent_public_events, [input, receipt]);
    assert.deepEqual(dossiers[1].completed_task, nextInput.task);
    assert.deepEqual(dossiers[1].public_receipt, nextReceipt.receipt);
    assert.equal(dossiers[1].previous_review.note, note);
    assert.equal(dossiers[0].process_evidence.task_recent[0].tool, "python");
    assert.equal(dossiers[0].process_evidence.task_recent[0].ok, true);
    assert.equal(dossiers[0].process_evidence.task_recent[1].usage.input, 50);
    assert.equal(dossiers[1].process_evidence.recent_reviews[0].note, note);
    assert.equal(dossiers[1].process_evidence.open_findings[0].id, "unresolved_method");
    assert.equal(dossiers[1].process_evidence.open_findings[0].version, 1);
    assert.equal(dossiers[1].process_evidence.resources.task.input_tokens, 50);
    assert.equal(dossiers[1].process_evidence.resources.adapt.usage_complete, false);
    assert.deepEqual(dossiers[0].decision_facts, { reviews_completed: 0, reviews_with_changes: 0,
      consecutive_reviews_without_change: 0, consecutive_failed_public_receipts: 0, open_findings_without_followup_check: 0 });
    assert.deepEqual(dossiers[1].decision_facts, { reviews_completed: 1, reviews_with_changes: 0,
      consecutive_reviews_without_change: 1, consecutive_failed_public_receipts: 0, open_findings_without_followup_check: 1 });
    assert.doesNotMatch(JSON.stringify(dossiers), /private reasoning marker/);
    assert.doesNotMatch(JSON.stringify(dossiers[1]), /unsynchronized query/);
    assert.doesNotMatch(JSON.stringify(dossiers), /hidden-score-marker/);
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});

test("ADAPT can publish multiple executable tools and a long memory in one review", async () => {
  const root = mkdtempSync(join(tmpdir(), "clbench-multi-adapt-"));
  const previous = new Map(["CLBENCH_RUN_ROOT", "CLBENCH_EVOLUTION", "CLBENCH_PRIME_P1", "CLBENCH_PRIME_P2"].map(key => [key, process.env[key]]));
  process.env.CLBENCH_RUN_ROOT = root;
  process.env.CLBENCH_EVOLUTION = "1";
  process.env.CLBENCH_PRIME_P1 = "1";
  process.env.CLBENCH_PRIME_P2 = "1";
  try {
    const tools = new Map<string, any>();
    const hooks = new Map<string, any>();
    const commands = new Map<string, any>();
    install({ registerTool: (tool: any) => tools.set(tool.name, tool), on: (event: string, handler: any) => hooks.set(event, handler),
      registerCommand: (name: string, command: any) => commands.set(name, command) } as any);
    appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 1, type: "input", task: { prompt: "first" } }) + "\n");
    await commands.get("_cognitive_sync").handler("1");
    const action = await tools.get("submit_response").execute("first", { action: { answer: 1 } });
    appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 2, type: "receipt", receipt: {
      action_id: action.details.action_id, status: "executed", episode_complete: true, run_complete: false,
    } }) + "\n");
    await commands.get("_cognitive_sync").handler("2");
    const longMemory = "evidence ".repeat(350);
    let round = 0;
    await commands.get("_cognitive_adapt").handler("", { model: { id: "fixture", provider: "fixture" }, modelRegistry: {
      streamSimple: () => ({ result: async () => ++round === 1 ? { stopReason: "toolUse", usage: {}, content: [
        { type: "toolCall", id: "tools", name: "python_inspect", arguments: { code: "@tool\ndef first_tool(args):\n    return args['value']\n@tool\ndef second_tool(args):\n    return args['value'] + 1" } },
      ] } : { stopReason: "toolUse", usage: {}, content: [
        { type: "toolCall", id: "memory", name: "reflect_component", arguments: { op: "define", kind: "memory", name: "evidence", body: longMemory } },
        { type: "toolCall", id: "finish", name: "finish_evolution", arguments: { decision: "evolved", note: "saved" } },
      ] } }),
    } });
    assert.equal(JSON.parse(readFileSync(join(root, "adapt-ack.json"), "utf8")).ok, true);
    const store = new LayeredComponents(join(root, "components"));
    assert.equal(store.current("tool", "first_tool")?.version, 1);
    assert.equal(store.current("tool", "second_tool")?.version, 1);
    assert.equal(store.current("memory", "evidence")?.body, longMemory);
    assert.deepEqual(JSON.parse(readFileSync(join(root, "evolution-latest.json"), "utf8")).mutations,
      ["python_inspect", "reflect_component"]);
    const context = (await hooks.get("before_agent_start")({ systemPrompt: "base" })).systemPrompt;
    assert.match(context, /Truncated; read_component for full body/);
    assert.ok(context.length < longMemory.length + 1300);
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});

test("Python inspection uses the current component after revision and restore", async () => {
  const root = mkdtempSync(join(tmpdir(), "clbench-current-binding-"));
  const keys = ["CLBENCH_RUN_ROOT", "CLBENCH_PRIME_P1", "CLBENCH_EVOLUTION"];
  const previous = keys.map(key => [key, process.env[key]]);
  Object.assign(process.env, { CLBENCH_RUN_ROOT: root, CLBENCH_PRIME_P1: "1", CLBENCH_EVOLUTION: "1" });
  try {
    const tools = new Map<string, any>();
    const hooks = new Map<string, any>();
    install({ registerTool: (tool: any) => tools.set(tool.name, tool), on: (name: string, handler: any) => hooks.set(name, handler) } as any);
    await tools.get("python").execute("", { code: "@tool\ndef parse_sample(args):\n    return args['original']" });
    await tools.get("reflect_component").execute("", { op: "redefine", kind: "tool", name: "parse_sample",
      body: "def parse_sample(args):\n    return args['revised']" });
    const output = await tools.get("python").execute("", { code: "parse_sample({'revised': 7})" });
    assert.equal(output.isError, false);
    assert.match(output.content[0].text, /7/);
    await tools.get("reflect_component").execute("", { op: "restore", kind: "tool", name: "parse_sample", version: 1 });
    assert.equal((await tools.get("python").execute("", { code: "parse_sample({'original': 9})" })).isError, false);
    await hooks.get("tool_execution_end")({ toolCallId: "failed", toolName: "parse_sample", isError: false,
      result: { isError: true, content: [{ type: "text", text: "bad input" }] } });
    const event = JSON.parse(readFileSync(join(root, "process-evidence.jsonl"), "utf8").trim().split("\n").at(-1)!);
    assert.equal(event.ok, false);
  } finally {
    for (const [key, value] of previous) { if (value === undefined) delete process.env[key!]; else process.env[key!] = value; }
  }
});

test("persistent Python keeps state and publishes a decorated tool", async () => {
  const root = mkdtempSync(join(tmpdir(), "clbench-python-"));
  const previous = process.env.CLBENCH_RUN_ROOT;
  const priorP1 = process.env.CLBENCH_PRIME_P1;
  process.env.CLBENCH_RUN_ROOT = root;
  process.env.CLBENCH_PRIME_P1 = "1";
  try {
    const tools = new Map<string, any>();
    install({ registerTool: (tool: any) => tools.set(tool.name, tool), on: () => undefined } as any);
    const python = tools.get("python").execute;
    const first = await python("", { code: "count = 4\n@tool\ndef add(args):\n    return args['value'] + 4\nadd({'value': 2})" });
    assert.equal(first.isError, false);
    assert.match(first.content[0].text, /6/);
    const second = await python("", { code: "count += 1\ncount" });
    assert.match(second.content[0].text, /5/);
    const shared = await python("", { code: "def helper(value):\n    return value * 3\n@tool\ndef scale(args):\n    return helper(args['value'])\nscale({'value': 2})" });
    assert.equal(shared.isError, false);
    assert.match(shared.content[0].text, /6/);
    assert.equal(tools.has("scale"), true);
    const scaled = await tools.get("scale").execute("", { args: { value: 3 } });
    assert.equal(JSON.parse(scaled.content[0].text), 9);
    assert.equal(tools.has("add"), true);
    const bound = await tools.get("add").execute("", { args: { value: 2 } });
    assert.equal(JSON.parse(bound.content[0].text), 6);
    const duplicate = await python("", { code: "@tool\ndef add(args):\n    return args['value'] + 4" });
    assert.equal(duplicate.isError, false);
    assert.equal(new LayeredComponents(join(root, "components")).current("tool", "add")?.version, 1);
  } finally {
    if (previous === undefined) delete process.env.CLBENCH_RUN_ROOT;
    else process.env.CLBENCH_RUN_ROOT = previous;
    if (priorP1 === undefined) delete process.env.CLBENCH_PRIME_P1;
    else process.env.CLBENCH_PRIME_P1 = priorP1;
  }
});

test("tool revision and restore retain the authored automatic role", async () => {
  const root = mkdtempSync(join(tmpdir(), "clbench-role-revise-"));
  const priorRoot = process.env.CLBENCH_RUN_ROOT;
  const priorP1 = process.env.CLBENCH_PRIME_P1;
  process.env.CLBENCH_RUN_ROOT = root;
  process.env.CLBENCH_PRIME_P1 = "1";
  try {
    const tools = new Map<string, any>();
    const commands = new Map<string, any>();
    install({ registerTool: (tool: any) => tools.set(tool.name, tool), on: () => undefined,
      registerCommand: (name: string, command: any) => commands.set(name, command) } as any);
    const original = "@tool(role='digest')\ndef outline(args):\n    return {'version': 1}";
    const revised = "def outline(args):\n    return {'version': 2}";
    assert.equal((await tools.get("python").execute("", { code: original })).isError, false);
    assert.equal((await tools.get("reflect_component").execute("", { op: "redefine", kind: "tool", name: "outline", body: revised })).isError, false);
    appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 1, type: "input", task: { prompt: "public query" } }) + "\n");
    await commands.get("_cognitive_sync").handler("1");
    assert.deepEqual(JSON.parse(readFileSync(join(root, "role-checks.jsonl"), "utf8").trim()).output, { version: 2 });
    assert.equal((await tools.get("reflect_component").execute("", { op: "restore", kind: "tool", name: "outline", version: 1 })).isError, false);
    appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 2, type: "input", task: { prompt: "second query" } }) + "\n");
    await commands.get("_cognitive_sync").handler("2");
    assert.deepEqual(JSON.parse(readFileSync(join(root, "role-checks.jsonl"), "utf8").trim().split("\n")[1]).output, { version: 1 });
    const reflect = tools.get("reflect_component").execute;
    assert.equal((await reflect("", { op: "redefine", kind: "tool", name: "outline", body: revised, role: "" })).isError, false);
    assert.equal(new LayeredComponents(join(root, "components")).current("tool", "outline")?._host?.auto_scope?.role, undefined);
    assert.equal((await reflect("", { op: "restore", kind: "tool", name: "outline", version: 1, role: "preflight" })).isError, false);
    assert.equal(new LayeredComponents(join(root, "components")).current("tool", "outline")?._host?.auto_scope?.role, "preflight");
    assert.equal((await reflect("", { op: "define", kind: "memory", name: "invalid_role", body: "text", role: "digest" })).isError, true);
  } finally {
    if (priorRoot === undefined) delete process.env.CLBENCH_RUN_ROOT; else process.env.CLBENCH_RUN_ROOT = priorRoot;
    if (priorP1 === undefined) delete process.env.CLBENCH_PRIME_P1; else process.env.CLBENCH_PRIME_P1 = priorP1;
  }
});

test("author roles bind at public boundaries and probation items stay explicitly invokable without auto-mounting", async () => {
  const root = mkdtempSync(join(tmpdir(), "clbench-role-"));
  const keys = ["CLBENCH_RUN_ROOT", "CLBENCH_PRIME_P1", "CLBENCH_PRIME_P2"];
  const previous = new Map(keys.map(key => [key, process.env[key]]));
  process.env.CLBENCH_RUN_ROOT = root;
  process.env.CLBENCH_PRIME_P1 = "1";
  process.env.CLBENCH_PRIME_P2 = "1";
  try {
    const tools = new Map<string, any>();
    const hooks = new Map<string, any>();
    const commands = new Map<string, any>();
    install({ registerTool: (tool: any) => tools.set(tool.name, tool), on: (event: string, handler: any) => hooks.set(event, handler),
      registerCommand: (name: string, command: any) => commands.set(name, command) } as any);
    const python = tools.get("python");
    const published = await python.execute("", { code: "@tool(role='digest')\ndef outline(args):\n    return {'prompt': args['task']['prompt']}\n@tool(role='checker')\ndef guard(args):\n    return {'done': False, 'violations': ['review draft'] if args['draft']['answer'] == 'bad' else []}" });
    assert.equal(published.isError, false, published.content[0].text);
    const memory = await tools.get("reflect_component").execute("", { op: "define", kind: "memory", name: "hint", body: "old rule", scope: "game" });
    assert.equal(memory.isError, false);
    appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 1, type: "input", task: { prompt: "first" } }) + "\n");
    await commands.get("_cognitive_sync").handler("1");
    assert.equal(JSON.parse(readFileSync(join(root, "sync-1.json"), "utf8")).ok, true);
    assert.match((await hooks.get("before_agent_start")({ systemPrompt: "base" })).systemPrompt, /DIGEST.*outline ok.*first/);
    const action = await tools.get("submit_response").execute("role-action", { action: { answer: "bad" } });
    assert.equal(action.details.clbench_action.answer, "bad");
    assert.match(readFileSync(join(root, "role-checks.jsonl"), "utf8"), /review draft/);
    appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 2, type: "receipt", receipt: {
      action_id: action.details.action_id, status: "executed", feedback: "first result", episode_complete: true, run_complete: false,
    } }) + "\n");
    await commands.get("_cognitive_sync").handler("2");
    const store = new LayeredComponents(join(root, "components"));
    assert.equal(store.current("memory", "hint")?.status, "probation");
    assert.equal(store.current("tool", "outline")?.status, "probation");
    const probationContext = (await hooks.get("before_agent_start")({ systemPrompt: "base" })).systemPrompt;
    assert.doesNotMatch(probationContext, /MEMORY hint v1: old rule/);
    assert.match(probationContext, /memory\/hint@v1.*probation.*read_component/);
    assert.equal((await tools.get("read_component").execute("", { kind: "memory", name: "hint" })).isError, false);
    // Probation means "cross-instance and unverified", not "unreachable": naming the component works.
    const explicit = await tools.get("outline").execute("", { args: { task: { prompt: "x" } } });
    assert.equal(explicit.isError, false, explicit.content[0].text);
    assert.deepEqual(JSON.parse(explicit.content[0].text), { prompt: "x" });
    assert.match(probationContext, /tool\/outline@v1.*probation/);
    appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 3, type: "input", task: { prompt: "second" } }) + "\n");
    await commands.get("_cognitive_sync").handler("3");
    assert.equal(store.current("tool", "outline")?.status, "confirmed");
    assert.match((await hooks.get("before_agent_start")({ systemPrompt: "base" })).systemPrompt, /DIGEST.*outline ok.*second/);
    assert.doesNotMatch((await hooks.get("before_agent_start")({ systemPrompt: "base" })).systemPrompt, /MEMORY hint v1: old rule/);
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});

test("disabled Prime flags reject their gated capabilities", async () => {
  const root = mkdtempSync(join(tmpdir(), "clbench-disabled-"));
  const keys = ["CLBENCH_RUN_ROOT", ...[1, 2, 3, 4].map(number => `CLBENCH_PRIME_P${number}`)];
  const previous = new Map(keys.map(key => [key, process.env[key]]));
  process.env.CLBENCH_RUN_ROOT = root;
  for (const key of keys.slice(1)) process.env[key] = "0";
  try {
    const tools = new Map<string, any>();
    const hooks = new Map<string, any>();
    install({ registerTool: (tool: any) => tools.set(tool.name, tool), on: (event: string, handler: any) => hooks.set(event, handler) } as any);
    const publish = tools.get("reflect_component").execute;
    assert.equal((await tools.get("python").execute("", { code: "@tool\ndef example(args):\n    return args" })).isError, true);
    assert.equal(tools.has("example"), false);
    assert.equal((await publish("", { op: "define", kind: "tool", name: "example", body: "def example(args): return args" })).isError, true);
    assert.equal((await publish("", { op: "define", kind: "memory", name: "reminder", body: "private" })).isError, false);
    assert.equal((await tools.get("read_component").execute("", { kind: "memory", name: "reminder" })).isError, true);
    assert.equal((await tools.get("consult").execute("", { name: "reviewer", question: "review" })).isError, true);
    const context = await hooks.get("before_agent_start")({ systemPrompt: "base" });
    assert.doesNotMatch(context.systemPrompt, /private/);
    assert.equal((await tools.get("python").execute("", { code: "harness.search('reminder')" })).isError, true);
    assert.equal((await tools.get("python").execute("", { code: "harness.run_skill('missing', {})" })).isError, true);
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("CL-Bench component publication, invocation, settlement, and instance scope", async () => {
  const root = mkdtempSync(join(tmpdir(), "clbench-extension-"));
  const priorRoot = process.env.CLBENCH_RUN_ROOT;
  const priorP1 = process.env.CLBENCH_PRIME_P1;
  const priorP2 = process.env.CLBENCH_PRIME_P2;
  const priorP3 = process.env.CLBENCH_PRIME_P3;
  const priorP4 = process.env.CLBENCH_PRIME_P4;
  process.env.CLBENCH_RUN_ROOT = root;
  process.env.CLBENCH_PRIME_P1 = "1";
  process.env.CLBENCH_PRIME_P2 = "1";
  process.env.CLBENCH_PRIME_P3 = "1";
  process.env.CLBENCH_PRIME_P4 = "1";
  try {
    const tools = new Map<string, any>();
    const hooks = new Map<string, any>();
    const commands = new Map<string, any>();
    install({ registerTool: (tool: any) => tools.set(tool.name, tool), on: (event: string, handler: any) => hooks.set(event, handler),
      registerCommand: (name: string, command: any) => commands.set(name, command) } as any);
    const publish = tools.get("reflect_component").execute;
    const invalid = await publish("", { op: "define", kind: "tool", name: "counter", body: "def counter(): return 1" });
    assert.equal(invalid.isError, true);
    assert.equal(tools.has("counter"), false);
    const accepted = await publish("", { op: "define", kind: "tool", name: "counter", body: "def counter(input):\n    return {'total': input['n'] + 1}", scope: "game" });
    assert.equal(accepted.isError, false);
    const invoked = await tools.get("counter").execute("", { args: { n: 2 } });
    assert.deepEqual(JSON.parse(invoked.content[0].text), { total: 3 });
    assert.equal(new LayeredComponents(join(root, "components")).stats("tool", "counter")?.total.ok, 1);

    await publish("", { op: "define", kind: "orchestration", name: "routine", body: "phases: EXPLORE -> EXPLOIT\ngoal: reuse evidence", scope: "game" });
    await publish("", { op: "define", kind: "subagent", name: "reviewer", body: "Return a concise answer.", scope: "game" });
    const consult = await tools.get("consult").execute("", { name: "reviewer", question: "Check evidence" }, undefined, undefined, {
      model: { id: "same", provider: "fixture" }, modelRegistry: { streamSimple: (_model: any, request: any) => {
        assert.equal(request.systemPrompt, "Return a concise answer.");
        assert.equal(request.messages[0].content[0].text, "Check evidence");
        return { result: async () => ({ content: [{ type: "text", text: "Reviewed" }], stopReason: "stop",
          usage: { input: 2, output: 1, totalTokens: 3 } }) };
      } },
    });
    assert.equal(consult.content[0].text, "Reviewed");
    assert.equal(new LayeredComponents(join(root, "components")).stats("subagent", "reviewer")?.total.ok, 1);
    assert.equal(JSON.parse(readFileSync(join(root, "child-usage.jsonl"), "utf8")).usage.totalTokens, 3);

    await publish("", { op: "define", kind: "memory", name: "local", body: "one instance", scope: "level" });
    const before = await hooks.get("before_agent_start")({ systemPrompt: "base" });
    assert.match(before.systemPrompt, /one instance/);
    assert.match(before.systemPrompt, /Current loop phase: EXPLORE/);
    appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 1, type: "receipt", action_id: "missing", status: "executed",
      feedback: "instance ended", episode_complete: true, run_complete: false }) + "\n");
    await commands.get("_cognitive_sync").handler("1");
    assert.match(JSON.parse(readFileSync(join(root, "sync-1.json"), "utf8")).error, /does not match a submitted proposal/);
    const after = await hooks.get("before_agent_start")({ systemPrompt: "base" });
    assert.match(after.systemPrompt, /one instance/);
    appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 2, type: "input", task: { prompt: "next" } }) + "\n");
    await commands.get("_cognitive_sync").handler("2");
    assert.match(JSON.parse(readFileSync(join(root, "sync-2.json"), "utf8")).error, /must sync in sequence/);
    const noSettlementProgress = await hooks.get("before_agent_start")({ systemPrompt: "base" });
    assert.match(noSettlementProgress.systemPrompt, /one instance/);
    assert.match(noSettlementProgress.systemPrompt, /counter/);
    const stats = JSON.parse(readFileSync(join(root, "components", "stats.json"), "utf8"));
    assert.equal(stats["tool/counter"].total.ok, 1);
  } finally {
    if (priorRoot === undefined) delete process.env.CLBENCH_RUN_ROOT;
    else process.env.CLBENCH_RUN_ROOT = priorRoot;
    if (priorP1 === undefined) delete process.env.CLBENCH_PRIME_P1;
    else process.env.CLBENCH_PRIME_P1 = priorP1;
    if (priorP2 === undefined) delete process.env.CLBENCH_PRIME_P2;
    else process.env.CLBENCH_PRIME_P2 = priorP2;
    if (priorP3 === undefined) delete process.env.CLBENCH_PRIME_P3;
    else process.env.CLBENCH_PRIME_P3 = priorP3;
    if (priorP4 === undefined) delete process.env.CLBENCH_PRIME_P4;
    else process.env.CLBENCH_PRIME_P4 = priorP4;
  }
});

test("Python skill and consult return usable values without kernel reentry", async () => {
  const root = mkdtempSync(join(tmpdir(), "clbench-harness-"));
  const priorRoot = process.env.CLBENCH_RUN_ROOT;
  const priorP3 = process.env.CLBENCH_PRIME_P3;
  const priorP4 = process.env.CLBENCH_PRIME_P4;
  const priorP1 = process.env.CLBENCH_PRIME_P1;
  const priorP2 = process.env.CLBENCH_PRIME_P2;
  process.env.CLBENCH_RUN_ROOT = root;
  process.env.CLBENCH_PRIME_P3 = "1";
  process.env.CLBENCH_PRIME_P4 = "1";
  process.env.CLBENCH_PRIME_P1 = "1";
  process.env.CLBENCH_PRIME_P2 = "1";
  try {
    const tools = new Map<string, any>();
    const hooks = new Map<string, any>();
    install({ registerTool: (tool: any) => tools.set(tool.name, tool), on: (event: string, handler: any) => hooks.set(event, handler) } as any);
    const publish = tools.get("reflect_component").execute;
    const tool = await tools.get("python").execute("", { code: "@tool\ndef double(args):\n    return {'result': args['value'] * 2}" });
    assert.equal(tool.isError, false);
    assert.match(tool.content[0].text, /double/);
    await publish("", { op: "define", kind: "skill", name: "double_value", summary: "Double a number", body: "Compute with tool:double", scope: "game" });
    await publish("", { op: "define", kind: "subagent", name: "reviewer", body: "Review the result", scope: "game" });
    await hooks.get("before_agent_start")({ systemPrompt: "base" }, {
      model: { id: "same", provider: "fixture" }, modelRegistry: { streamSimple: () => ({ result: async () => ({
        content: [{ type: "text", text: "approved" }], stopReason: "stop", usage: { input: 2, output: 1, totalTokens: 3 },
      }) }) },
    });
    const used = await tools.get("python").execute("", { code: "value = harness.run_skill('double_value', value=7)\nanswer = harness.consult('reviewer', 'Is this sound?', value)\n(value['result'], answer, len(harness.search('double')))" });
    assert.equal(used.isError, false, used.content[0].text);
    assert.match(used.content[0].text, /\(14, 'approved', 2\)/);
    const stats = new LayeredComponents(join(root, "components"));
    assert.equal(stats.stats("skill", "double_value")?.total.ok, 1);
    assert.equal(stats.stats("tool", "double")?.total.ok, 1);
    assert.equal(stats.stats("subagent", "reviewer")?.total.ok, 1);
    assert.equal(JSON.parse(readFileSync(join(root, "child-usage.jsonl"), "utf8")).usage.totalTokens, 3);
  } finally {
    if (priorRoot === undefined) delete process.env.CLBENCH_RUN_ROOT;
    else process.env.CLBENCH_RUN_ROOT = priorRoot;
    if (priorP3 === undefined) delete process.env.CLBENCH_PRIME_P3;
    else process.env.CLBENCH_PRIME_P3 = priorP3;
    if (priorP4 === undefined) delete process.env.CLBENCH_PRIME_P4;
    else process.env.CLBENCH_PRIME_P4 = priorP4;
    if (priorP1 === undefined) delete process.env.CLBENCH_PRIME_P1;
    else process.env.CLBENCH_PRIME_P1 = priorP1;
    if (priorP2 === undefined) delete process.env.CLBENCH_PRIME_P2;
    else process.env.CLBENCH_PRIME_P2 = priorP2;
  }
});

test("consult records unknown usage for failed child responses", async () => {
  const root = mkdtempSync(join(tmpdir(), "clbench-child-usage-"));
  const priorRoot = process.env.CLBENCH_RUN_ROOT;
  const priorP4 = process.env.CLBENCH_PRIME_P4;
  process.env.CLBENCH_RUN_ROOT = root;
  process.env.CLBENCH_PRIME_P4 = "1";
  try {
    const tools = new Map<string, any>();
    install({ registerTool: (tool: any) => tools.set(tool.name, tool), on: () => undefined } as any);
    await tools.get("reflect_component").execute("", {
      op: "define", kind: "subagent", name: "reviewer", body: "Review evidence", scope: "game",
    });
    const response = await tools.get("consult").execute("", { name: "reviewer", question: "Check" }, undefined, undefined, {
      model: { id: "same", provider: "fixture" },
      modelRegistry: { streamSimple: () => ({ result: async () => { throw new Error("provider unavailable"); } }) },
    });
    assert.equal(response.isError, true);
    const record = JSON.parse(readFileSync(join(root, "child-usage.jsonl"), "utf8"));
    assert.equal(record.model, "same");
    assert.deepEqual(record.usage, {});
  } finally {
    if (priorRoot === undefined) delete process.env.CLBENCH_RUN_ROOT;
    else process.env.CLBENCH_RUN_ROOT = priorRoot;
    if (priorP4 === undefined) delete process.env.CLBENCH_PRIME_P4;
    else process.env.CLBENCH_PRIME_P4 = priorP4;
  }
});

test("a proposal settles only against its own public receipt", async () => {
  const root = mkdtempSync(join(tmpdir(), "clbench-receipt-"));
  const priorRoot = process.env.CLBENCH_RUN_ROOT;
  process.env.CLBENCH_RUN_ROOT = root;
  try {
    const tools = new Map<string, any>();
    const commands = new Map<string, any>();
    install({ registerTool: (tool: any) => tools.set(tool.name, tool), on: () => undefined,
      registerCommand: (name: string, command: any) => commands.set(name, command) } as any);
    const submit = tools.get("submit_response").execute;
    const first = await submit("call-a", { action: { answer: 1 } });
    assert.equal(first.details.acted.executed, undefined);
    const secondBeforeReceipt = await assert.rejects(submit("call-b", { action: { answer: 2 } }), /awaiting a benchmark receipt/);
    assert.equal(secondBeforeReceipt, undefined);
    appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 1, type: "receipt", receipt: {
      action_id: first.details.action_id, status: "rejected", feedback: "invalid", episode_complete: false, run_complete: false,
    } }) + "\n");
    await commands.get("_cognitive_sync").handler("1");
    assert.equal(JSON.parse(readFileSync(join(root, "sync-1.json"), "utf8")).ok, true);
    const second = await submit("call-b", { action: { answer: 2 } });
    assert.notEqual(second.details.action_id, first.details.action_id);
    appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 2, type: "receipt", receipt: {
      action_id: second.details.action_id, status: "executed", feedback: "done", episode_complete: true, run_complete: true,
    } }) + "\n");
    await commands.get("_cognitive_sync").handler("2");
    assert.equal(JSON.parse(readFileSync(join(root, "sync-2.json"), "utf8")).ok, true);
  } finally {
    if (priorRoot === undefined) delete process.env.CLBENCH_RUN_ROOT;
    else process.env.CLBENCH_RUN_ROOT = priorRoot;
  }
});

test("reasoning projection needs an authoritative executed receipt", async () => {
  const root = mkdtempSync(join(tmpdir(), "clbench-projection-"));
  const previousRoot = process.env.CLBENCH_RUN_ROOT;
  const previousProjection = process.env.CLBENCH_REASONING_PROJECTION;
  const previousThreshold = process.env.CLBENCH_REASONING_PROJECTION_THRESHOLD;
  const previousSettlement = process.env.CLBENCH_ACTION_CYCLE_SETTLEMENT;
  process.env.CLBENCH_RUN_ROOT = root;
  process.env.CLBENCH_REASONING_PROJECTION = "1";
  process.env.CLBENCH_REASONING_PROJECTION_THRESHOLD = "1";
  process.env.CLBENCH_ACTION_CYCLE_SETTLEMENT = "1";
  try {
    const tools = new Map<string, any>();
    const hooks = new Map<string, any>();
    const commands = new Map<string, any>();
    install({ registerTool: (tool: any) => tools.set(tool.name, tool),
      on: (event: string, handler: any) => hooks.set(event, handler),
      registerCommand: (name: string, command: any) => commands.set(name, command) } as any);
    const id = "anchor";
    const prior = ["first", "second", "third"].flatMap(name => [
      { role: "assistant", stopReason: "toolUse", content: [{ type: "thinking", thinking: "private-" + name },
        { type: "toolCall", id: name, name: "python" }] },
      { role: "toolResult", toolCallId: name, isError: false, content: [{ type: "text", text: "ok" }] },
    ]);
    const proposed = await tools.get("submit_response").execute(id, { action: { answer: 1 } });
    const messages = [...prior,
      { role: "assistant", stopReason: "toolUse", content: [{ type: "thinking", thinking: "anchor-thought" },
        { type: "toolCall", id, name: "submit_response" }] },
      { role: "toolResult", toolCallId: id, isError: false, content: [{ type: "text", text: "proposal" }] },
      { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "next" }] },
    ];
    assert.equal(hooks.get("context")({ messages }).messages[0].content.length, 2);
    appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 1, type: "receipt", receipt: {
      action_id: proposed.details.action_id, status: "rejected", feedback: "invalid", episode_complete: false, run_complete: false,
    } }) + "\n");
    await commands.get("_cognitive_sync").handler("1");
    assert.equal(hooks.get("context")({ messages }).messages[0].content.length, 2);
    const accepted = await tools.get("submit_response").execute(id, { action: { answer: 2 } });
    appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 2, type: "receipt", receipt: {
      action_id: accepted.details.action_id, status: "executed", feedback: "accepted", episode_complete: false, run_complete: false,
    } }) + "\n");
    await commands.get("_cognitive_sync").handler("2");
    assert.equal(hooks.get("context")({ messages }).messages[0].content.length, 1);
  } finally {
    if (previousRoot === undefined) delete process.env.CLBENCH_RUN_ROOT; else process.env.CLBENCH_RUN_ROOT = previousRoot;
    if (previousProjection === undefined) delete process.env.CLBENCH_REASONING_PROJECTION; else process.env.CLBENCH_REASONING_PROJECTION = previousProjection;
    if (previousThreshold === undefined) delete process.env.CLBENCH_REASONING_PROJECTION_THRESHOLD; else process.env.CLBENCH_REASONING_PROJECTION_THRESHOLD = previousThreshold;
    if (previousSettlement === undefined) delete process.env.CLBENCH_ACTION_CYCLE_SETTLEMENT; else process.env.CLBENCH_ACTION_CYCLE_SETTLEMENT = previousSettlement;
  }
});

test("P2 memory checks use only the settled public receipt and distinguish counterexamples", async () => {
  const root = mkdtempSync(join(tmpdir(), "clbench-check-"));
  const previous = process.env.CLBENCH_RUN_ROOT;
  const previousP2 = process.env.CLBENCH_PRIME_P2;
  const previousP1 = process.env.CLBENCH_PRIME_P1;
  const previousP3 = process.env.CLBENCH_PRIME_P3;
  process.env.CLBENCH_RUN_ROOT = root;
  process.env.CLBENCH_PRIME_P2 = "1";
  process.env.CLBENCH_PRIME_P1 = "1";
  process.env.CLBENCH_PRIME_P3 = "1";
  try {
    const tools = new Map<string, any>();
    const hooks = new Map<string, any>();
    const commands = new Map<string, any>();
    install({ registerTool: (tool: any) => tools.set(tool.name, tool), on: (event: string, handler: any) => hooks.set(event, handler),
      registerCommand: (name: string, command: any) => commands.set(name, command) } as any);
    const published = await tools.get("python").execute("", { code: "@tool\ndef check_feedback(args):\n    return {'status': 'counterexample' if args['receipt']['status'] == 'rejected' else 'unknown', 'witness': args['receipt']['feedback']}" });
    assert.equal(published.isError, false);
    await tools.get("reflect_component").execute("", { op: "define", kind: "orchestration", name: "routine",
      body: "phases: EXPLORE -> REFRAME", scope: "game" });
    await tools.get("reflect_component").execute("", { op: "define", kind: "memory", name: "rule", body: "Maybe true\ncheck:tool:check_feedback", scope: "game" });
    const action = await tools.get("submit_response").execute("call-check", { action: { answer: 1 } });
    appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 1, type: "receipt", receipt: {
      action_id: action.details.action_id, status: "rejected", feedback: "public contradiction", episode_complete: false, run_complete: false,
    } }) + "\n");
    await commands.get("_cognitive_sync").handler("1");
    assert.equal(JSON.parse(readFileSync(join(root, "sync-1.json"), "utf8")).ok, true);
    const checks = readFileSync(join(root, "memory-checks.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
    assert.deepEqual(checks, [{ sequence: 1, memory: "rule", version: 1, status: "counterexample", witness: "public contradiction" }]);
    const context = await hooks.get("before_agent_start")({ systemPrompt: "base" });
    assert.match(context.systemPrompt, /rule@v1 counterexample: public contradiction/);
    assert.match(context.systemPrompt, /Current loop phase: REFRAME/);
  } finally {
    if (previous === undefined) delete process.env.CLBENCH_RUN_ROOT; else process.env.CLBENCH_RUN_ROOT = previous;
    if (previousP2 === undefined) delete process.env.CLBENCH_PRIME_P2; else process.env.CLBENCH_PRIME_P2 = previousP2;
    if (previousP1 === undefined) delete process.env.CLBENCH_PRIME_P1; else process.env.CLBENCH_PRIME_P1 = previousP1;
    if (previousP3 === undefined) delete process.env.CLBENCH_PRIME_P3; else process.env.CLBENCH_PRIME_P3 = previousP3;
  }
});

test("P3 author completion checks use public receipts without overriding benchmark completion", async () => {
  const root = mkdtempSync(join(tmpdir(), "clbench-loop-"));
  const previousRoot = process.env.CLBENCH_RUN_ROOT;
  const previousP1 = process.env.CLBENCH_PRIME_P1;
  const previousP3 = process.env.CLBENCH_PRIME_P3;
  process.env.CLBENCH_RUN_ROOT = root;
  process.env.CLBENCH_PRIME_P1 = "1";
  process.env.CLBENCH_PRIME_P3 = "1";
  try {
    const tools = new Map<string, any>();
    const hooks = new Map<string, any>();
    const commands = new Map<string, any>();
    install({ registerTool: (tool: any) => tools.set(tool.name, tool),
      on: (event: string, handler: any) => hooks.set(event, handler),
      registerCommand: (name: string, command: any) => commands.set(name, command) } as any);
    const authored = await tools.get("python").execute("", { code: "@tool\ndef finished(args):\n    return {'done': args['receipt']['feedback'] == 'ready', 'progress': 0.5}" });
    assert.equal(authored.isError, false);
    const defined = await tools.get("reflect_component").execute("", { op: "define", kind: "orchestration", name: "routine",
      body: "phases: EXPLORE -> EXPLOIT\nmethod: Inspect public feedback\ncompletion_check: tool:finished" });
    assert.equal(defined.isError, false);
    const action = await tools.get("submit_response").execute("call-loop", { action: { answer: 1 } });
    appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 1, type: "receipt", receipt: {
      action_id: action.details.action_id, status: "executed", feedback: "ready", episode_complete: false, run_complete: false,
    } }) + "\n");
    await commands.get("_cognitive_sync").handler("1");
    assert.equal(JSON.parse(readFileSync(join(root, "sync-1.json"), "utf8")).ok, true);
    assert.deepEqual(JSON.parse(readFileSync(join(root, "loop-checks.jsonl"), "utf8")),
      { sequence: 1, tool: "tool:finished", component_id: "tool/finished", version: 1, status: "done", progress: 0.5 });
    const context = await hooks.get("before_agent_start")({ systemPrompt: "base" });
    assert.match(context.systemPrompt, /method: Inspect public feedback/);
    assert.match(context.systemPrompt, /tool:finished done/);
    assert.match(context.systemPrompt, /Current loop phase: EXPLOIT/);
    const boundaryAction = await tools.get("submit_response").execute("boundary-loop", { action: { answer: 2 } });
    appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 2, type: "receipt", receipt: {
      action_id: boundaryAction.details.action_id, status: "executed", feedback: "recorded", episode_complete: true, run_complete: false,
    } }) + "\n");
    await commands.get("_cognitive_sync").handler("2");
    assert.match((await hooks.get("before_agent_start")({ systemPrompt: "base" })).systemPrompt, /Current loop phase: EXPLOIT/);
  } finally {
    if (previousRoot === undefined) delete process.env.CLBENCH_RUN_ROOT; else process.env.CLBENCH_RUN_ROOT = previousRoot;
    if (previousP1 === undefined) delete process.env.CLBENCH_PRIME_P1; else process.env.CLBENCH_PRIME_P1 = previousP1;
    if (previousP3 === undefined) delete process.env.CLBENCH_PRIME_P3; else process.env.CLBENCH_PRIME_P3 = previousP3;
  }
});

test("P3 bound method consumes public receipt and reports missing skill separately", async () => {
  const root = mkdtempSync(join(tmpdir(), "clbench-method-"));
  const previousRoot = process.env.CLBENCH_RUN_ROOT;
  const previousP1 = process.env.CLBENCH_PRIME_P1;
  const previousP3 = process.env.CLBENCH_PRIME_P3;
  process.env.CLBENCH_RUN_ROOT = root;
  process.env.CLBENCH_PRIME_P1 = "1";
  process.env.CLBENCH_PRIME_P3 = "1";
  try {
    const tools = new Map<string, any>();
    const hooks = new Map<string, any>();
    const commands = new Map<string, any>();
    install({ registerTool: (tool: any) => tools.set(tool.name, tool),
      on: (event: string, handler: any) => hooks.set(event, handler),
      registerCommand: (name: string, command: any) => commands.set(name, command) } as any);
    await tools.get("python").execute("", { code: "@tool\ndef inspect(args):\n    return {'feedback': args['receipt']['feedback']}" });
    await tools.get("reflect_component").execute("", { op: "define", kind: "skill", name: "review", body: "tool:inspect", summary: "Inspect the latest public receipt" });
    await tools.get("reflect_component").execute("", { op: "define", kind: "orchestration", name: "routine",
      body: "method: skill:review" });
    const action = await tools.get("submit_response").execute("method-1", { action: { answer: 1 } });
    appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 1, type: "receipt", receipt: {
      action_id: action.details.action_id, status: "executed", feedback: "observed", episode_complete: false, run_complete: false,
    } }) + "\n");
    await commands.get("_cognitive_sync").handler("1");
    assert.equal(JSON.parse(readFileSync(join(root, "sync-1.json"), "utf8")).ok, true);
    assert.deepEqual(JSON.parse(readFileSync(join(root, "loop-methods.jsonl"), "utf8")),
      { sequence: 1, skill: "skill:review", status: "ok", output: { feedback: "observed" },
        component_id: "skill/review", version: 1, tool: "inspect", tool_version: 1 });
    assert.match((await hooks.get("before_agent_start")({ systemPrompt: "base" })).systemPrompt, /skill:review ok.*observed/);
    await tools.get("reflect_component").execute("", { op: "redefine", kind: "orchestration", name: "routine",
      body: "method: skill:absent" });
    assert.doesNotMatch((await hooks.get("before_agent_start")({ systemPrompt: "base" })).systemPrompt, /Author method at public event/);
    const second = await tools.get("submit_response").execute("method-2", { action: { answer: 2 } });
    appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 2, type: "receipt", receipt: {
      action_id: second.details.action_id, status: "unknown", feedback: "later", episode_complete: false, run_complete: false,
    } }) + "\n");
    await commands.get("_cognitive_sync").handler("2");
    assert.equal(JSON.parse(readFileSync(join(root, "sync-2.json"), "utf8")).ok, true);
    assert.match(readFileSync(join(root, "loop-methods.jsonl"), "utf8"), /skill\/absent is not active/);
  } finally {
    if (previousRoot === undefined) delete process.env.CLBENCH_RUN_ROOT; else process.env.CLBENCH_RUN_ROOT = previousRoot;
    if (previousP1 === undefined) delete process.env.CLBENCH_PRIME_P1; else process.env.CLBENCH_PRIME_P1 = previousP1;
    if (previousP3 === undefined) delete process.env.CLBENCH_PRIME_P3; else process.env.CLBENCH_PRIME_P3 = previousP3;
  }
});

test("episode orchestration retires after its final public receipt", async () => {
  const root = mkdtempSync(join(tmpdir(), "clbench-loop-scope-"));
  const previousRoot = process.env.CLBENCH_RUN_ROOT;
  const previousP3 = process.env.CLBENCH_PRIME_P3;
  process.env.CLBENCH_RUN_ROOT = root;
  process.env.CLBENCH_PRIME_P3 = "1";
  try {
    const tools = new Map<string, any>();
    const hooks = new Map<string, any>();
    const commands = new Map<string, any>();
    install({ registerTool: (tool: any) => tools.set(tool.name, tool),
      on: (event: string, handler: any) => hooks.set(event, handler),
      registerCommand: (name: string, command: any) => commands.set(name, command) } as any);
    const defined = await tools.get("reflect_component").execute("", { op: "define", kind: "orchestration",
      name: "single", body: "goal: one episode", scope: "level" });
    assert.equal(defined.isError, false);
    const action = await tools.get("submit_response").execute("scope-call", { action: { answer: 1 } });
    appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 1, type: "receipt", receipt: {
      action_id: action.details.action_id, status: "executed", feedback: "finished", episode_complete: true, run_complete: false,
    } }) + "\n");
    await commands.get("_cognitive_sync").handler("1");
    assert.equal(JSON.parse(readFileSync(join(root, "sync-1.json"), "utf8")).ok, true);
    assert.doesNotMatch((await hooks.get("before_agent_start")({ systemPrompt: "base" })).systemPrompt, /Current loop phase/);
  } finally {
    if (previousRoot === undefined) delete process.env.CLBENCH_RUN_ROOT; else process.env.CLBENCH_RUN_ROOT = previousRoot;
    if (previousP3 === undefined) delete process.env.CLBENCH_PRIME_P3; else process.env.CLBENCH_PRIME_P3 = previousP3;
  }
});

test("a public input remains available after the receipt sync", async () => {
  const root = mkdtempSync(join(tmpdir(), "clbench-public-"));
  const previous = process.env.CLBENCH_RUN_ROOT;
  process.env.CLBENCH_RUN_ROOT = root;
  try {
    const tools = new Map<string, any>();
    const commands = new Map<string, any>();
    install({ registerTool: (tool: any) => tools.set(tool.name, tool), on: () => undefined,
      registerCommand: (name: string, command: any) => commands.set(name, command) } as any);
    appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 1, type: "input", task: { prompt: "public-one" } }) + "\n");
    await commands.get("_cognitive_sync").handler("1");
    assert.equal(JSON.parse(readFileSync(join(root, "sync-1.json"), "utf8")).ok, true);
    const first = await tools.get("submit_response").execute("call-one", { action: { answer: 1 } });
    appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 2, type: "receipt", receipt: {
      action_id: first.details.action_id, status: "unknown", feedback: "uncertain", episode_complete: false, run_complete: false,
    } }) + "\n");
    await commands.get("_cognitive_sync").handler("2");
    assert.equal(JSON.parse(readFileSync(join(root, "sync-2.json"), "utf8")).ok, true);
    const state = await tools.get("python").execute("", { code: "(task['prompt'], task_history[-1]['status'])" });
    assert.match(state.content[0].text, /\('public-one', 'unknown'\)/);
  } finally {
    if (previous === undefined) delete process.env.CLBENCH_RUN_ROOT;
    else process.env.CLBENCH_RUN_ROOT = previous;
  }
});

test("a restarted Python kernel restores the last public boundary and published tools", async () => {
  const root = mkdtempSync(join(tmpdir(), "clbench-recovery-"));
  const previous = process.env.CLBENCH_RUN_ROOT;
  const priorP1 = process.env.CLBENCH_PRIME_P1;
  process.env.CLBENCH_RUN_ROOT = root;
  process.env.CLBENCH_PRIME_P1 = "1";
  try {
    const tools = new Map<string, any>();
    const commands = new Map<string, any>();
    install({ registerTool: (tool: any) => tools.set(tool.name, tool), on: () => undefined,
      registerCommand: (name: string, command: any) => commands.set(name, command) } as any);
    appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 1, type: "input", task: { prompt: "public-state" } }) + "\n");
    await commands.get("_cognitive_sync").handler("1");
    assert.equal(JSON.parse(readFileSync(join(root, "sync-1.json"), "utf8")).ok, true);
    const published = await tools.get("python").execute("", { code: "@tool\ndef echo(args):\n    return args['value']\ntransient = 42" });
    assert.equal(published.isError, false);
    const ended = await tools.get("python").execute("", { code: "import os\nos._exit(0)" });
    assert.equal(ended.isError, true);
    const restored = await tools.get("python").execute("", { code: "(task['prompt'], 'transient' in globals())" });
    assert.equal(restored.isError, false, restored.content[0].text);
    assert.match(restored.content[0].text, /public-state.*False/);
    assert.equal(JSON.parse(restored.content[0].text).kernel_restarted, true);
    const bound = await tools.get("echo").execute("", { args: { value: 7 } });
    assert.equal(JSON.parse(bound.content[0].text), 7);
  } finally {
    if (previous === undefined) delete process.env.CLBENCH_RUN_ROOT;
    else process.env.CLBENCH_RUN_ROOT = previous;
    if (priorP1 === undefined) delete process.env.CLBENCH_PRIME_P1;
    else process.env.CLBENCH_PRIME_P1 = priorP1;
  }
});

test("public_events exposes only synchronized history across episodes and kernel recovery", async () => {
  const root = mkdtempSync(join(tmpdir(), "clbench-history-"));
  const previous = process.env.CLBENCH_RUN_ROOT;
  process.env.CLBENCH_RUN_ROOT = root;
  try {
    const tools = new Map<string, any>();
    const commands = new Map<string, any>();
    install({ registerTool: (tool: any) => tools.set(tool.name, tool), on: () => undefined,
      registerCommand: (name: string, command: any) => commands.set(name, command) } as any);
    const firstInput = { sequence: 1, type: "input", task: { prompt: "scan one" } };
    const firstReceipt = { sequence: 2, type: "receipt", receipt: {
      action_id: "action-1", status: "executed", feedback: "public score", episode_complete: true, run_complete: false,
    } };
    const secondInput = { sequence: 3, type: "input", task: { prompt: "scan two" } };
    appendFileSync(join(root, "public-events.jsonl"), [firstInput, firstReceipt, secondInput].map(JSON.stringify).join("\n") + "\n");
    await commands.get("_cognitive_sync").handler("1");
    assert.equal(JSON.parse(readFileSync(join(root, "sync-1.json"), "utf8")).ok, true);
    const snapshot = await tools.get("python").execute("", { code: "[(event['sequence'], event['type']) for event in public_events]" });
    assert.match(snapshot.content[0].text, /\(1, 'input'\)/);
    const action = await tools.get("submit_response").execute("first-action", { action: { answer: 1 } });
    assert.equal(action.details.action_id, "action-1");
    await commands.get("_cognitive_sync").handler("2");
    assert.equal(JSON.parse(readFileSync(join(root, "sync-2.json"), "utf8")).ok, true);
    await commands.get("_cognitive_sync").handler("3");
    assert.equal(JSON.parse(readFileSync(join(root, "sync-3.json"), "utf8")).ok, true);
    const current = await tools.get("python").execute("", { code: "(task['prompt'], public_events[-2]['receipt']['feedback'], len(public_events))" });
    assert.match(current.content[0].text, /scan two.*public score.*3/);
    assert.equal((await tools.get("python").execute("", { code: "import os\nos._exit(0)" })).isError, true);
    const restored = await tools.get("python").execute("", { code: "(task['prompt'], public_events[-2]['receipt']['feedback'], len(public_events))" });
    assert.equal(restored.isError, false, restored.content[0].text);
    assert.match(restored.content[0].text, /scan two.*public score.*3/);
    assert.equal(JSON.parse(restored.content[0].text).kernel_restarted, true);
  } finally {
    if (previous === undefined) delete process.env.CLBENCH_RUN_ROOT;
    else process.env.CLBENCH_RUN_ROOT = previous;
  }
});

test("reflect_component accepts orthogonal layer and domain-neutral scopes and transitions run-scoped items to probation", async () => {
  const root = mkdtempSync(join(tmpdir(), "clbench-layer-scope-"));
  const previous = process.env.CLBENCH_RUN_ROOT;
  process.env.CLBENCH_RUN_ROOT = root;
  try {
    const tools = new Map<string, any>();
    const commands = new Map<string, any>();
    install({ registerTool: (tool: any) => tools.set(tool.name, tool), on: () => undefined,
      registerCommand: (name: string, command: any) => commands.set(name, command) } as any);
    appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 1, type: "input", task: { prompt: "ep1" } }) + "\n");
    await commands.get("_cognitive_sync").handler("1");

    const stratMem = await tools.get("reflect_component").execute("mem-1", {
      op: "define", kind: "memory", name: "causal_rule", body: "No 2D coords here; track scalar invariants.",
      summary: "L4 memory", layer: "L4", scope: "run",
    });
    assert.equal(stratMem.isError, false);

    const localMem = await tools.get("reflect_component").execute("mem-2", {
      op: "define", kind: "memory", name: "ep_note", body: "Current episode note.",
      summary: "L2 local", layer: "L2", scope: "local",
    });
    assert.equal(localMem.isError, false);

    const storeBefore = new LayeredComponents(join(root, "components"));
    assert.equal(storeBefore.current("memory", "causal_rule")?.layer, "L4");
    assert.equal(storeBefore.current("memory", "causal_rule")?.scope, "game");
    assert.equal(storeBefore.current("memory", "ep_note")?.layer, "L2");
    assert.equal(storeBefore.current("memory", "ep_note")?.scope, "level");

    const action = await tools.get("submit_response").execute("ep1-act", { action: { answer: "a" } });
    appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 2, type: "receipt", receipt: {
      action_id: action.details.action_id, status: "executed", episode_complete: true, run_complete: false,
    } }) + "\n");
    await commands.get("_cognitive_sync").handler("2");

    const storeAfter = new LayeredComponents(join(root, "components"));
    assert.equal(storeAfter.current("memory", "causal_rule")?.status, "probation");
    assert.equal(storeAfter.current("memory", "ep_note")?.status, "dormant");
  } finally {
    if (previous === undefined) delete process.env.CLBENCH_RUN_ROOT;
    else process.env.CLBENCH_RUN_ROOT = previous;
  }
});

test("ADAPT handoff and automatic role annotations surface in the next TASK system prompt", async () => {
  const root = mkdtempSync(join(tmpdir(), "clbench-handoff-"));
  const previous = new Map(["CLBENCH_RUN_ROOT", "CLBENCH_EVOLUTION", "CLBENCH_PRIME_P1"].map(key => [key, process.env[key]]));
  process.env.CLBENCH_RUN_ROOT = root;
  process.env.CLBENCH_EVOLUTION = "1";
  process.env.CLBENCH_PRIME_P1 = "1";
  try {
    const tools = new Map<string, any>();
    const hooks = new Map<string, any>();
    const commands = new Map<string, any>();
    install({ registerTool: (tool: any) => tools.set(tool.name, tool), on: (name: string, handler: any) => hooks.set(name, handler),
      registerCommand: (name: string, command: any) => commands.set(name, command) } as any);
    appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 1, type: "input", task: { prompt: "ep1" } }) + "\n");
    await commands.get("_cognitive_sync").handler("1");
    const action = await tools.get("submit_response").execute("act-1", { action: { answer: "a" } });
    appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 2, type: "receipt", receipt: {
      action_id: action.details.action_id, status: "executed", episode_complete: true, run_complete: false,
    } }) + "\n");
    await commands.get("_cognitive_sync").handler("2");

    let round = 0;
    await commands.get("_cognitive_adapt").handler("", { model: { id: "fixture", provider: "fixture" }, modelRegistry: {
      streamSimple: () => ({ result: async () => ++round === 1 ? { stopReason: "toolUse", usage: {}, content: [
        { type: "toolCall", id: "pub", name: "python_inspect", arguments: { code: "@tool(role='digest')\ndef parse_receipt(args):\n    return {'seen': args['sequence']}" } },
      ] } : { stopReason: "toolUse", usage: {}, content: [
        { type: "toolCall", id: "fin", name: "finish_evolution", arguments: { decision: "evolved", note: "Added digest for episode receipts" } },
      ] } }),
    } });

    const baseTaskPrompt = readFileSync(join("integrations", "continual_learning_bench", "qwen_cognitive", "system_prompt.md"), "utf8");
    const prompt = (await hooks.get("before_agent_start")({ systemPrompt: baseTaskPrompt }, {})).systemPrompt;
    assert.match(prompt, /work together with the self-evolution review \(ADAPT\)/);
    assert.match(prompt, /Latest ADAPT handoff \(event 2\): note=Added digest for episode receipts; tool\/parse_receipt@v1\[L1, auto on eval receipt\]/);
    // Route A: automatic L1 sensors/digests are labelled as auto-running on eval receipts.
    assert.match(prompt, /tool\/parse_receipt@v1 \[auto on eval receipt\]/);
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});

test("cross-instance probation keeps the tool, Python and harness.run_skill entries callable", async () => {
  const root = mkdtempSync(join(tmpdir(), "clbench-probation-"));
  const keys = ["CLBENCH_RUN_ROOT", "CLBENCH_PRIME_P1", "CLBENCH_PRIME_P2", "CLBENCH_PRIME_P3"];
  const previous = new Map(keys.map(key => [key, process.env[key]]));
  Object.assign(process.env, { CLBENCH_RUN_ROOT: root, CLBENCH_PRIME_P1: "1", CLBENCH_PRIME_P2: "1", CLBENCH_PRIME_P3: "1" });
  try {
    const tools = new Map<string, any>();
    const hooks = new Map<string, any>();
    const commands = new Map<string, any>();
    install({ registerTool: (tool: any) => tools.set(tool.name, tool), on: (event: string, handler: any) => hooks.set(event, handler),
      registerCommand: (name: string, command: any) => commands.set(name, command) } as any);
    const python = tools.get("python");
    const published = await python.execute("", { code: "@tool\ndef convert(args):\n    return 4\n@tool(role='digest')\ndef outline(args):\n    return {'prompt': args['task']['prompt']}" });
    assert.equal(published.isError, false, published.content[0].text);
    const skill = await tools.get("reflect_component").execute("", { op: "define", kind: "skill", name: "adjust",
      body: "Convert through the shared tool tool:convert", summary: "Convert a value through the shared tool" });
    assert.equal(skill.isError, false, skill.content[0].text);
    appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 1, type: "input", task: { prompt: "first" } }) + "\n");
    await commands.get("_cognitive_sync").handler("1");
    const action = await tools.get("submit_response").execute("probation-action", { action: { answer: "ok" } });
    appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 2, type: "receipt", receipt: {
      action_id: action.details.action_id, status: "executed", feedback: "first result", episode_complete: true, run_complete: false,
    } }) + "\n");
    await commands.get("_cognitive_sync").handler("2");
    const store = new LayeredComponents(join(root, "components"));
    assert.equal(store.current("tool", "convert")?.status, "probation");
    assert.equal(store.current("skill", "adjust")?.status, "probation");
    const context = (await hooks.get("before_agent_start")({ systemPrompt: "base" })).systemPrompt;
    assert.match(context, /skill\/adjust@v1.*probation/);
    const direct = await tools.get("convert").execute("", { args: {} });
    assert.equal(direct.isError, false, direct.content[0].text);
    assert.equal(direct.content[0].text, "4");
    const bound = await python.execute("", { code: "convert({})" });
    assert.equal(bound.isError, false, bound.content[0].text);
    assert.match(bound.content[0].text, /4/);
    const throughSkill = await python.execute("", { code: "harness.run_skill('adjust')" });
    assert.equal(throughSkill.isError, false, throughSkill.content[0].text);
    assert.match(throughSkill.content[0].text, /4/);
    // The denoised TASK system prompt drops host-wiring boilerplate; the authoring surface keeps `afterSettle only`.
    assert.doesNotMatch(context, /Wired by this Pi host/);
    assert.match(tools.get("reflect_component").description, /\/\/ loop-policy-ts-v1 \(<=12KB\)/);
    assert.match(tools.get("reflect_component").description, /effective next iteration/);
    appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 3, type: "input", task: { prompt: "second" } }) + "\n");
    await commands.get("_cognitive_sync").handler("3");
    assert.equal(store.current("tool", "convert")?.status, "probation");
    assert.equal((await tools.get("convert").execute("", { args: {} })).isError, false);
    // The official executed receipts keep evaluator provenance (authoritative), and with no success
    // predicate the trial stays advisory: watched, never rolled back.
    const trial = JSON.parse(readFileSync(join(root, "trial-state.json"), "utf8"));
    const tracked = trial.trials.find((entry: any) => entry.name === "outline");
    assert.ok(tracked, "the digest component is tracked as a trial");
    assert.equal(tracked.deltas.every((delta: any) => delta.authoritative === true), true);
    assert.equal(tracked.invalidStreak, 0);
    // Explicit invocation does not widen the refusal rules: absent and out-of-scope names still fail.
    for (const missing of ["convert_missing", "adjust_missing"]) {
      const refused = await python.execute("", { code: `harness.get("tool", ${JSON.stringify(missing)})` });
      assert.equal(refused.isError, true);
      assert.match(refused.content[0].text, new RegExp(`tool/${missing} is not active`));
    }
    const refusedSkill = await python.execute("", { code: "harness.run_skill('absent')" });
    assert.equal(refusedSkill.isError, true);
    assert.match(refusedSkill.content[0].text, /skill\/absent is not active/);
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});

test("rejected public instances no longer roll back a probation digest component", async () => {
  const root = mkdtempSync(join(tmpdir(), "clbench-advisory-"));
  const keys = ["CLBENCH_RUN_ROOT", "CLBENCH_PRIME_P1"];
  const previous = new Map(keys.map(key => [key, process.env[key]]));
  Object.assign(process.env, { CLBENCH_RUN_ROOT: root, CLBENCH_PRIME_P1: "1" });
  try {
    const tools = new Map<string, any>();
    const hooks = new Map<string, any>();
    const commands = new Map<string, any>();
    install({ registerTool: (tool: any) => tools.set(tool.name, tool), on: (event: string, handler: any) => hooks.set(event, handler),
      registerCommand: (name: string, command: any) => commands.set(name, command) } as any);
    const published = await tools.get("python").execute("", { code: "@tool(role='digest')\ndef outline(args):\n    return {'prompt': args['task']['prompt']}" });
    assert.equal(published.isError, false, published.content[0].text);
    const rejectEpisode = async (sequence: number, prompt: string) => {
      appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence, type: "input", task: { prompt } }) + "\n");
      await commands.get("_cognitive_sync").handler(String(sequence));
      const action = await tools.get("submit_response").execute(`episode-${sequence}`, { action: { answer: prompt } });
      appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: sequence + 1, type: "receipt", receipt: {
        action_id: action.details.action_id, status: "rejected", feedback: "format rejected", episode_complete: true, run_complete: false,
      } }) + "\n");
      await commands.get("_cognitive_sync").handler(String(sequence + 1));
    };
    await rejectEpisode(1, "first");
    await rejectEpisode(3, "second");
    const trial = JSON.parse(readFileSync(join(root, "trial-state.json"), "utf8"));
    const tracked = trial.trials.find((entry: any) => entry.name === "outline");
    assert.ok(tracked, "the digest component is tracked as a trial");
    assert.notEqual(tracked.status, "rolled_back");
    // Rejected receipts are authoritative failures: the streak advances, but the advisory trial
    // never auto-disposes the component.
    assert.equal(tracked.invalidStreak, 2);
    assert.deepEqual(tracked.deltas.map((delta: any) => [delta.valid, delta.authoritative, delta.interventions]),
      [[false, true, 0], [false, true, 0]]);
    assert.equal(trial.trial?.status, "trial");
    assert.doesNotMatch(readFileSync(join(root, "events.jsonl"), "utf8"), /"verdict":"rolled_back"/);
    const store = new LayeredComponents(join(root, "components"));
    assert.notEqual(store.current("tool", "outline")?.status, "retired");
    const explicit = await tools.get("outline").execute("", { args: { task: { prompt: "still usable" } } });
    assert.equal(explicit.isError, false, explicit.content[0].text);
    assert.deepEqual(JSON.parse(explicit.content[0].text), { prompt: "still usable" });
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});

test("an unknown public receipt settles no success and no failure", async () => {
  const root = mkdtempSync(join(tmpdir(), "clbench-unknown-"));
  const keys = ["CLBENCH_RUN_ROOT", "CLBENCH_PRIME_P1"];
  const previous = new Map(keys.map(key => [key, process.env[key]]));
  Object.assign(process.env, { CLBENCH_RUN_ROOT: root, CLBENCH_PRIME_P1: "1" });
  try {
    const tools = new Map<string, any>();
    const hooks = new Map<string, any>();
    const commands = new Map<string, any>();
    install({ registerTool: (tool: any) => tools.set(tool.name, tool), on: (event: string, handler: any) => hooks.set(event, handler),
      registerCommand: (name: string, command: any) => commands.set(name, command) } as any);
    const published = await tools.get("python").execute("", { code: "@tool(role='digest')\ndef outline(args):\n    return {'prompt': args['task']['prompt']}" });
    assert.equal(published.isError, false, published.content[0].text);
    appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 1, type: "input", task: { prompt: "first" } }) + "\n");
    await commands.get("_cognitive_sync").handler("1");
    const action = await tools.get("submit_response").execute("known-action", { action: { answer: "ok" } });
    appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 2, type: "receipt", receipt: {
      action_id: action.details.action_id, status: "executed", feedback: "graded", episode_complete: true, run_complete: false,
    } }) + "\n");
    await commands.get("_cognitive_sync").handler("2");
    const graded = JSON.parse(readFileSync(join(root, "continuity-state.json"), "utf8"));
    assert.equal(graded.operational.latestAuthoritativeOutcome?.unitId, 1);
    appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 3, type: "input", task: { prompt: "second" } }) + "\n");
    await commands.get("_cognitive_sync").handler("3");
    appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 4, type: "receipt", receipt: {
      status: "unknown", feedback: "uncertain", episode_complete: true, run_complete: false,
    } }) + "\n");
    await commands.get("_cognitive_sync").handler("4");
    const ungraded = JSON.parse(readFileSync(join(root, "continuity-state.json"), "utf8"));
    assert.equal(ungraded.operational.latestAuthoritativeOutcome?.unitId, 1);
    assert.equal(ungraded.operational.latestFailure, undefined);
    const events = readFileSync(join(root, "events.jsonl"), "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line));
    assert.equal(events.filter(event => event.kind === "receipt" && !Object.hasOwn(event.payload, "valid")).length, 1);
    // The boundary still settles, but the unit reports no verdict and no evaluator provenance.
    const ungradedOutcomes = events.filter(event => event.kind === "unit_outcome" && event.payload?.summary === "uncertain");
    assert.equal(ungradedOutcomes.length, 1);
    assert.equal(Object.hasOwn(ungradedOutcomes[0].payload, "valid"), false);
    assert.equal(ungradedOutcomes[0].payload.provenance, "host");
    assert.match(readFileSync(join(root, "process-evidence.jsonl"), "utf8"), /"type":"orchestration_settle_skipped","status":"unknown"/);
    const episodes = JSON.parse(readFileSync(join(root, "episode-index.json"), "utf8")) as Array<{ outcome: string }>;
    assert.equal(episodes.at(-1)?.outcome, "unknown");
    const trial = JSON.parse(readFileSync(join(root, "trial-state.json"), "utf8"));
    assert.equal(trial.trials.every((entry: any) => entry.invalidStreak === 0), true);
    assert.doesNotMatch(readFileSync(join(root, "events.jsonl"), "utf8"), /"verdict":"rolled_back"/);
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});
