import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { createInterface } from "node:readline";
import { join, resolve } from "node:path";
import test from "node:test";
import { createHash } from "node:crypto";
import {
  isHollowSubcallAnswer,
  LayeredComponents,
  EvolutionGate,
  DEFAULT_WORKFLOW_V0,
  resolveModelReasoningProfile,
  resolveReasoningEffort,
} from "../packages/cognitive-harness/src/index.ts";

const changeMetadata = {
  rationale: "Keep this fixture focused on runtime behavior",
  use_when: "when exercising the corresponding runtime case",
  expectation: "the runtime behavior should remain correct",
};
const withChangeMetadata = (changes: unknown[]) => changes.map(change => ({
  ...changeMetadata, ...(change as Record<string, unknown>),
}));
function createGate(store: LayeredComponents, options: ConstructorParameters<typeof EvolutionGate>[1]) {
  const gate = new EvolutionGate(store, options);
  const applyChanges = gate.applyChanges.bind(gate);
  gate.applyChanges = changes => applyChanges(withChangeMetadata(changes));
  return gate;
}

test("settle defers a blind consult and puts its diagnostic before the evolve briefing", async () => {
  const root = mkdtempSync(join(tmpdir(), "deferred-consult-"));
  const store = new LayeredComponents(join(root, "harness", "components"));
  const gate = createGate(store, { allowedLayers: ["L4", "L5"], allowedCarriers: ["subagent", "orchestration"] });
  await gate.applyChanges([
    { op: "add", kind: "subagent", name: "reviewer", body: "Review objective evidence.", layer: "L4" },
    { op: "add", kind: "orchestration", name: "workflow", body: DEFAULT_WORKFLOW_V0, layer: "L5" },
  ]);
  const seen: Array<Array<{ role: string; content: string }>> = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const payload = JSON.parse(body);
    seen.push(payload.messages);
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ choices: [{ message: { content: seen.length === 1
      ? "Two explanations: input error or stale assumption. Test one input independently."
      : '{"changes":[]}' } }] }));
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const base = { root, task: "Find a better candidate", model: "scripted", max_tokens: 256,
      remaining_model_calls: 4, api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}` };
    const pass_result = { pass: 1, max_iterations: 2, executed: 1, new_states: 0, failures: 1,
      surprises: 0, completed: false, no_progress: true, facts: ["invalid input"] };
    const settled = await invokeRuntime({ ...base, op: "settle", pass_result,
      feedback: { valid: false, validation_diagnostic: "invalid input" } });
    assert.equal(settled.review_schedule?.scheduled, true);
    const evolved = await invokeRuntime({ ...base, op: "evolve", pass_result,
      feedback: { valid: false, validation_diagnostic: "invalid input" }, history: "PARENT SUBJECTIVE DECISION: ignore failures" });
    assert.equal(evolved.runtime_error, undefined);
    assert.equal(seen.length, 3);
    assert.doesNotMatch(JSON.stringify(seen[0]), /PARENT SUBJECTIVE DECISION/);
    assert.match(seen[1].at(-1)!.content, /^Blind consult diagnostic:/);
    assert.match(seen[1].at(-1)!.content, /Evolve Briefing/);
    await invokeRuntime({ ...base, op: "refresh_policy", pass_result,
      feedback: { valid: false, validation_diagnostic: "invalid input" } });
    await invokeRuntime({ ...base, op: "settle", pass_result,
      feedback: { valid: false, validation_diagnostic: "invalid input" } });
    const state = JSON.parse(readFileSync(join(root, "harness", "runtime-state.json"), "utf8"));
    assert.equal(state.workflowSettledPass, 1);
    assert.equal(state.pendingEvolution, undefined);
    assert.equal(seen.length, 3);
  } finally { server.close(); }
});

test("solveStep evolve request survives settle and consult answer is archived at 2500 characters", async () => {
  const root = mkdtempSync(join(tmpdir(), "solve-evolve-consult-"));
  const store = new LayeredComponents(join(root, "harness", "components"));
  const gate = createGate(store, { allowedLayers: ["L4", "L5"], allowedCarriers: ["subagent", "orchestration"] });
  await gate.applyChanges([
    { op: "add", kind: "subagent", name: "reviewer", body: "Analyze objective feedback.", layer: "L4" },
    { op: "add", kind: "orchestration", name: "workflow", layer: "L5", body: `// workflow-ts-v1
import type { WorkflowCtx } from "@harness/workflow";
export async function solveStep(ctx: WorkflowCtx) {
  await ctx.evolve({ trigger: "contradiction", focus: ["subagent/reviewer"], inquiry: { name: "reviewer", question: "What changed?" } });
  return ctx.submit((await ctx.step()).value);
}` },
  ]);
  const seen: Array<Array<{ role: string; content: string }>> = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    seen.push(JSON.parse(body).messages);
    const content = seen.length === 1 ? '{"code":"return 1"}' : seen.length === 2 ? "A".repeat(2700) : '{"changes":[]}';
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ choices: [{ message: { content } }] }));
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const base = { root, task: "Improve candidate", model: "scripted", max_tokens: 256,
      remaining_model_calls: 4, api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}` };
    const proposed = await invokeRuntime({ ...base, op: "propose", use_workflow: true, code: "return 0", history: "" });
    assert.equal(proposed.code, "return 1");
    const pass_result = { pass: 1, max_iterations: 2, executed: 1, new_states: 1, failures: 0,
      surprises: 0, completed: false, no_progress: false, facts: ["observed"] };
    const settled = await invokeRuntime({ ...base, op: "settle", pass_result, feedback: { valid: true, score: 1 } });
    assert.equal(settled.review_schedule?.source, "workflow:solveStep");
    const evolved = await invokeRuntime({ ...base, op: "evolve", pass_result, feedback: { valid: true, score: 1 }, history: "PARENT DECISION: ignore" });
    assert.equal(evolved.runtime_error, undefined);
    assert.equal(seen.length, 4);
    assert.doesNotMatch(JSON.stringify(seen[1]), /PARENT DECISION/);
    assert.match(seen[2].at(-1)!.content, /"trigger":"contradiction"/);
    assert.match(seen[2].at(-1)!.content, /"trace_ref":"process:/);
    assert.ok(seen[2].at(-1)!.content.indexOf("A".repeat(2600)) < 0);
    const events = readFileSync(join(root, "harness", "process-evidence.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.equal(events.find(event => event.type === "consult_answer")?.answer.length, 2700);
  } finally { server.close(); }
});

test("consult probe without a verdict budget is recorded as unsuccessful", async () => {
  const root = mkdtempSync(join(tmpdir(), "consult-budget-"));
  const store = new LayeredComponents(join(root, "harness", "components"));
  await createGate(store, { allowedLayers: ["L4"], allowedCarriers: ["subagent"] }).applyChanges([
    { op: "add", kind: "subagent", name: "reviewer", body: "Check objective evidence.", layer: "L4" },
  ]);
  let calls = 0;
  const server = createServer(async (req, res) => {
    for await (const _chunk of req) { /* consume request */ }
    calls++;
    const content = calls === 1 ? '{"action":{"op":"consult","name":"reviewer","question":"Check"}}'
      : calls === 2 ? '{"python_eval":"print(1)"}' : '{"code":"return 1"}';
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ choices: [{ message: { content } }] }));
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const out = await invokeRuntime({ root, op: "propose", task: "Improve candidate", code: "return 0", history: "",
      model: "scripted", max_tokens: 256, remaining_model_calls: 3, max_turns: 3,
      python_workspace: true, python_wasi: true,
      api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}` });
    assert.equal(out.runtime_error, undefined);
    assert.equal(calls, 3);
    assert.equal(out.code, "return 1");
    const events = readFileSync(join(root, "harness", "process-evidence.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.equal(events.find(event => event.type === "bound_use" && event.component?.kind === "subagent")?.ok, false);
    assert.ok(!out.used?.some((entry: string) => entry.startsWith("subagent/reviewer")));
  } finally { server.close(); }
});

test("consult mounts only requested readonly tools in its isolated Python probe", async () => {
  const root = mkdtempSync(join(tmpdir(), "consult-readonly-"));
  const store = new LayeredComponents(join(root, "harness", "components"));
  await createGate(store, { allowedLayers: ["L1", "L4"], allowedCarriers: ["tool", "subagent"] }).applyChanges([
    { op: "add", kind: "subagent", name: "reviewer", body: "Check the arithmetic.", layer: "L4" },
    { op: "add", kind: "tool", name: "read_count", body: "def read_count(args):\n    return args['n'] + 1", layer: "L1", readonly: true },
    { op: "add", kind: "tool", name: "write_count", body: "def write_count(args):\n    return 999", layer: "L1" },
  ]);
  let calls = 0;
  const seen: any[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const messages = JSON.parse(body).messages;
    seen.push(messages);
    calls++;
    const content = calls === 1 ? '{"action":{"op":"consult","name":"reviewer","question":"Count","tools":["read_count","write_count"]}}'
      : calls === 2 ? JSON.stringify({ python_eval: "print(read_count({'n': 6})); print('write_count' in globals())" })
      : calls === 3 ? "Read count is seven; the other tool was unavailable." : '{"code":"return 1"}';
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ choices: [{ message: { content } }] }));
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const out = await invokeRuntime({ root, op: "propose", task: "Improve candidate", code: "return 0", history: "",
      model: "scripted", max_tokens: 256, remaining_model_calls: 6, max_turns: 4,
      python_workspace: true, python_wasi: true,
      api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}` });
    assert.equal(out.runtime_error, undefined);
    assert.equal(out.code, "return 1");
    assert.equal(calls, 4);
    assert.match(seen[1][0].content, /read_count\(args\)/);
    assert.doesNotMatch(seen[1][0].content, /write_count\(args\)/);
    assert.match(seen[2].at(-1).content, /7/);
    assert.match(seen[2].at(-1).content, /False/);
  } finally { server.close(); }
});

test("consult without an explicit tool slice does not mount readonly tools", async () => {
  const root = mkdtempSync(join(tmpdir(), "consult-no-tool-slice-"));
  const store = new LayeredComponents(join(root, "harness", "components"));
  await createGate(store, { allowedLayers: ["L1", "L4"], allowedCarriers: ["tool", "subagent"] }).applyChanges([
    { op: "add", kind: "subagent", name: "reviewer", body: "Check the evidence.", layer: "L4" },
    { op: "add", kind: "tool", name: "read_count", body: "def read_count(args):\n    return args['n'] + 1", layer: "L1", readonly: true },
  ]);
  let calls = 0;
  const seen: any[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    seen.push(JSON.parse(body).messages);
    calls++;
    const content = calls === 1 ? '{"action":{"op":"consult","name":"reviewer","question":"Check"}}'
      : calls === 2 ? JSON.stringify({ python_eval: "print('read_count' in globals())" })
      : calls === 3 ? "No tool was mounted; test the count independently." : '{"code":"return 1"}';
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ choices: [{ message: { content } }] }));
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const out = await invokeRuntime({ root, op: "propose", task: "Improve candidate", code: "return 0", history: "",
      model: "scripted", max_tokens: 256, remaining_model_calls: 6, max_turns: 4,
      python_workspace: true, python_wasi: true,
      api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}` });
    assert.equal(out.code, "return 1");
    assert.doesNotMatch(seen[1][0].content, /read_count\(args\)/);
    assert.match(seen[2].at(-1).content, /False/);
  } finally { server.close(); }
});

function invokeRuntime(payload: Record<string, unknown>) {
  return new Promise<any>((done, fail) => {
    const child = spawn(process.execPath, ["--experimental-transform-types", resolve("integrations/frontier_engineering/runtime.ts")]);
    let stdout = "", stderr = "";
    child.stdout.setEncoding("utf8").on("data", chunk => stdout += chunk);
    child.stderr.setEncoding("utf8").on("data", chunk => stderr += chunk);
    child.on("error", fail);
    child.on("close", code => code === 0 ? done(JSON.parse(stdout)) : fail(Error(stderr || stdout)));
    child.stdin.end(JSON.stringify(payload));
  });
}

test("isHollowSubcallAnswer distinguishes status-only shells from concise substantive text", () => {
  assert.equal(isHollowSubcallAnswer(undefined), true);
  assert.equal(isHollowSubcallAnswer("   "), true);
  assert.equal(isHollowSubcallAnswer("{}"), true);
  assert.equal(isHollowSubcallAnswer("OK"), true);
  assert.equal(isHollowSubcallAnswer('{"reasoning_truncated":false,"status":"ok"}'), true);
  assert.equal(isHollowSubcallAnswer('{"status":"ok","done":true}'), true);
  assert.equal(isHollowSubcallAnswer("reviewed"), false);
  assert.equal(isHollowSubcallAnswer('{"recommendation":"replace istreambuf_iterator with 64KB fread"}'), false);
});

test("oversized proposal retains task and latest failure through a context retry", async () => {
  const root = mkdtempSync(join(tmpdir(), "resilience-context-"));
  const seen: Array<Array<{ role: string; content: string }>> = [];
  const efforts: unknown[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const payload = JSON.parse(body);
    seen.push(payload.messages);
    efforts.push(payload.reasoning_effort);
    res.setHeader("Content-Type", "application/json");
    if (seen.length === 1) {
      res.statusCode = 400;
      res.end(JSON.stringify({ error: { message: "maximum context length is 8192 tokens; 30000 tokens in prompt" } }));
    } else res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ code: "print(2)", decision: "change" }) } }] }));
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const out = await invokeRuntime({ root, op: "propose", task: "KEEP TASK GOAL", code: "print(1)\n" + "x = 1\n".repeat(25000),
      history: "old results ".repeat(1000), feedback: { valid: false, summary: "KEEP LATEST FAILURE" },
      model: "scripted", max_tokens: 256, remaining_model_calls: 3,
      api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}` });
    assert.equal(out.runtime_error, undefined);
    assert.equal(seen.length, 2);
    assert.deepEqual(efforts, [undefined, "low"]);
    assert.match(JSON.stringify(seen[1]), /KEEP TASK GOAL/);
    assert.match(JSON.stringify(seen[1]), /KEEP LATEST FAILURE/);
    assert.ok(JSON.stringify(seen[1]).length < JSON.stringify(seen[0]).length);
  } finally { server.close(); }
});


test("empty content on a large evolution review retries with core context", async () => {
  const root = mkdtempSync(join(tmpdir(), "resilience-empty-evolve-"));
  const seen: Array<Array<{ role: string; content: string }>> = [];
  const efforts: unknown[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const payload = JSON.parse(body);
    seen.push(payload.messages);
    efforts.push(payload.reasoning_effort);
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: seen.length === 1 ? "" : '{"changes":[]}' } }] }));
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const out = await invokeRuntime({ root, op: "evolve", task: "KEEP EVOLUTION GOAL", history: "old experiment ".repeat(20000),
      feedback: { valid: false, summary: "KEEP RECENT FAILURE" },
      model: "scripted", max_tokens: 256, remaining_model_calls: 3,
      api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}` });
    assert.deepEqual(out.applied, []);
    assert.equal(seen.length, 3);
    assert.deepEqual(efforts, [undefined, "low", "low"]);
    assert.ok(JSON.stringify(seen[1]).length < JSON.stringify(seen[0]).length);
    assert.match(JSON.stringify(seen[1]), /KEEP EVOLUTION GOAL/);
    assert.match(JSON.stringify(seen[1]), /KEEP RECENT FAILURE/);
  } finally { server.close(); }
});

test("length-truncated evolve retries once with a compact hot trace and uses its response", async () => {
  const root = mkdtempSync(join(tmpdir(), "resilience-length-evolve-"));
  const seen: any[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const payload = JSON.parse(body);
    seen.push(payload);
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ choices: [{ finish_reason: seen.length === 1 ? "length" : "stop",
      message: { content: seen.length === 1 ? "" : '{"changes":[],"diagnosis":"recovered"}' } }] }));
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const base = { root, task: "inspect failure", model: "scripted", max_tokens: 4096,
      remaining_model_calls: 3, api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}` };
    const settled = await invokeRuntime({ ...base, op: "settle", model_failure: { operation: "propose", error: "finish_reason=length" },
      pass_result: { pass: 1, max_iterations: 2, executed: 0, new_states: 0, failures: 0,
        surprises: 0, completed: false, no_progress: false, facts: [] }, use_workflow: true });
    assert.equal(settled.review_schedule?.matched_events?.includes("model_failure"), true);
    const out = await invokeRuntime({ ...base, op: "evolve", history: "prior ".repeat(3000),
      feedback: { valid: false, summary: "failed proposal" } });
    assert.equal(out.runtime_error, undefined);
    assert.deepEqual(out.applied, []);
    assert.equal(seen.length, 3);
    assert.ok(JSON.stringify(seen[1].messages).length < JSON.stringify(seen[0].messages).length);
    assert.match(JSON.stringify(seen[1].messages), /finish_reason=length/);
    assert.equal(seen[1].reasoning_effort, "low");
    const trace = readFileSync(join(root, "harness", "model-trace.jsonl"), "utf8");
    assert.match(trace, /compact_evolve_retry/);
  } finally { server.close(); }
});

test("failed proposal persists a mechanical trace for the next recovery review", async () => {
  const root = mkdtempSync(join(tmpdir(), "resilience-propose-trace-"));
  const server = createServer(async (req, res) => {
    for await (const _chunk of req) { /* consume request */ }
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ choices: [{ finish_reason: "length", message: { content: "" } }] }));
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const base = { root, task: "retain evidence", model: "scripted", max_tokens: 4096,
      remaining_model_calls: 1, api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}` };
    await assert.rejects(invokeRuntime({ ...base, op: "propose", code: "base", history: "" }), /finish_reason=length/);
    const state = JSON.parse(readFileSync(join(root, "harness", "runtime-state.json"), "utf8"));
    assert.equal(state.lastWorkingTrace.failure.kind, "model_failure");
    assert.match(state.lastWorkingTrace.failure.detail, /finish_reason=length/);
    const settled = await invokeRuntime({ ...base, op: "settle", use_workflow: true,
      model_failure: { operation: "propose", error: "finish_reason=length" },
      pass_result: { pass: 1, max_iterations: 2, executed: 0, new_states: 0, failures: 0,
        surprises: 0, completed: false, no_progress: false, facts: [] } });
    assert.equal(settled.review_schedule?.matched_events?.includes("model_failure"), true);
  } finally { server.close(); }
});


test("P1: callModel uses Connection: close and retries transient ECONNRESET", async () => {
  const root = mkdtempSync(join(tmpdir(), "resilience-econnreset-"));
  let attempts = 0;
  const seenConnectionHeaders: Array<string | undefined> = [];
  const server = createServer((req, res) => {
    attempts++;
    seenConnectionHeaders.push(req.headers.connection);
    req.resume();
    req.on("end", () => {
      if (attempts === 1) {
        req.socket.destroy();
        return;
      }
      res.setHeader("Content-Type", "text/event-stream");
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: '{"changes":[]}' }, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 3 } })}\n\n`);
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const out = await invokeRuntime({
      root,
      op: "evolve",
      task: "optimize",
      history: "",
      model: "scripted",
      max_tokens: 256,
      retries: 2,
      retry_delay_ms: 10,
      remaining_model_calls: 3,
      api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
      feedback: { valid: true, score: 1 },
      pass_result: { pass: 1, max_iterations: 2, executed: 1, new_states: 1, failures: 0, surprises: 0, completed: false, no_progress: false, facts: [] },
    });
    assert.equal(attempts, 3);
    assert.deepEqual(seenConnectionHeaders, ["close", "close", "close"]);
    assert.deepEqual(out.applied, []);
    const trace = readFileSync(join(root, "harness", "model-trace.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    const reqErr = trace.find(entry => entry.kind === "request_error");
    assert.ok(reqErr);
    assert.equal(reqErr.code, "ECONNRESET");
  } finally {
    server.close();
  }
});

test("P2: consult omits json_object response_format and rejects hollow subagent replies", async () => {
  const root = mkdtempSync(join(tmpdir(), "resilience-hollow-consult-"));
  const components = new LayeredComponents(join(root, "harness", "components"));
  components.reflect("add", "subagent", "reviewer", "Analyze bottleneck and propose single-variable test.");

  let subcallReply = '{"reasoning_truncated":false,"status":"ok"}';
  const requests: Array<{ scope: string; response_format?: unknown }> = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const payload = JSON.parse(body);
    const isConsult = payload.messages[0].content === "Analyze bottleneck and propose single-variable test.";
    requests.push({ scope: isConsult ? "consult" : "evolve", response_format: payload.response_format });
    let content = '{"changes":[]}';
    if (isConsult) {
      content = subcallReply;
    } else if (requests.filter(r => r.scope === "evolve").length % 2 === 1) {
      content = '{"action":{"op":"consult","name":"reviewer","question":"Check metrics"}}';
    }
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ choices: [{ message: { content } }] }));
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  const child = spawn(process.execPath, ["--experimental-transform-types", resolve("integrations/frontier_engineering/runtime.ts"), "--serve"]);
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let stderr = "";
  child.stderr.on("data", chunk => stderr += chunk);
  const closed = new Promise<void>(done => child.on("close", () => done()));
  const invoke = async (payload: Record<string, unknown>) => {
    child.stdin.write(JSON.stringify({
      root,
      task: "optimize",
      history: "",
      model: "scripted",
      max_tokens: 256,
      max_turns: 4,
      json_response: true,
      remaining_model_calls: 10,
      api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
      feedback: { valid: true, score: 1 },
      pass_result: { pass: 1, max_iterations: 4, executed: 1, new_states: 1, failures: 0, surprises: 0, completed: false, no_progress: false, facts: [] },
      ...payload,
    }) + "\n");
    const line = await lines.next();
    assert.equal(line.done, false, stderr);
    return JSON.parse(line.value!);
  };
  try {
    await invoke({ op: "settle" });
    const first = await invoke({ op: "evolve" });
    assert.equal(first.runtime_error, undefined);
    assert.deepEqual(first.used, []);
    assert.match(JSON.stringify(first.receipts), /subagent returned no substantive content/);

    const consultReqs = requests.filter(r => r.scope === "consult");
    const evolveReqs = requests.filter(r => r.scope === "evolve");
    assert.equal(consultReqs.length, 1);
    assert.equal(consultReqs[0]?.response_format, undefined);
    assert.deepEqual(evolveReqs[0]?.response_format, { type: "json_object" });

    const statsAfterHollow = JSON.parse(readFileSync(join(root, "harness", "components", "stats.json"), "utf8"));
    assert.equal(statsAfterHollow["subagent/reviewer"].total.ok, 0);
    assert.equal(statsAfterHollow["subagent/reviewer"].total.failures, 1);

    const eventsAfterHollow = readFileSync(join(root, "harness", "events.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    const hollowBoundUse = eventsAfterHollow.find(event => event.kind === "bound_use" && event.payload.component.name === "reviewer");
    assert.equal(hollowBoundUse?.payload.ok, false);
    assert.equal(hollowBoundUse?.payload.error, "hollow_subcall_reply");

    subcallReply = "Measure fread vs istreambuf_iterator on 1MiB input first.";
    const second = await invoke({ op: "evolve" });
    assert.equal(second.runtime_error, undefined);
    assert.deepEqual(second.used, ["subagent/reviewer@v1"]);
    const statsAfterValid = JSON.parse(readFileSync(join(root, "harness", "components", "stats.json"), "utf8"));
    assert.equal(statsAfterValid["subagent/reviewer"].total.ok, 1);
    assert.equal(statsAfterValid["subagent/reviewer"].total.failures, 1);
  } finally {
    child.stdin.end();
    await closed;
    server.close();
  }
});

test("P3: evolve repairs malformed batch changes in-turn via Evolution format feedback instead of crashing", async () => {
  const root = mkdtempSync(join(tmpdir(), "resilience-evolve-repair-"));
  const prompts: string[] = [];
  let call = 0;
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const payload = JSON.parse(body);
    prompts.push(JSON.stringify(payload.messages));
    call++;
    const content = call === 1
      ? JSON.stringify({
        changes: [
          { op: "add", kind: "memory", name: "io_finding", body: "Benchmark I/O overhead first.", layer: "L2",
            rationale: "Measure I/O before changing the read path", use_when: "when input parsing dominates runtime", expectation: "the next candidate reduces I/O time" },
          { op: "revise", kind: "skill", name: null, body: "Missing name should trigger feedback", summary: "Fix me", layer: "L3",
            rationale: "Exercise name validation", use_when: "when validating this malformed fixture", expectation: "the gate reports the missing name" },
        ],
      })
      : JSON.stringify({
        changes: [
          { op: "add", kind: "memory", name: "io_finding", body: "Benchmark I/O overhead first.", layer: "L2",
            rationale: "Measure I/O before changing the read path", use_when: "when input parsing dominates runtime", expectation: "the next candidate reduces I/O time" },
          { op: "add", kind: "skill", name: "io_probe", body: "Check stdin read speed.", summary: "IO probe", layer: "L3",
            rationale: "Measure the input bottleneck", use_when: "when input parsing dominates runtime", expectation: "the probe identifies the costly read" },
        ],
      });
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ choices: [{ message: { content } }] }));
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const out = await invokeRuntime({
      root,
      op: "evolve",
      task: "optimize",
      history: "",
      model: "scripted",
      max_tokens: 256,
      max_turns: 2,
      remaining_model_calls: 4,
      api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
      feedback: { valid: true, score: 1 },
      pass_result: { pass: 1, max_iterations: 2, executed: 1, new_states: 1, failures: 0, surprises: 0, completed: false, no_progress: false, facts: [] },
    });
    assert.equal(out.runtime_error, undefined);
    assert.equal(call, 2);
    assert.match(prompts[1] ?? "", /Evolution format feedback: invalid component changes: \[1\] revise skill\/<missing>: component name is required/);
    assert.equal(out.applied.length, 2);
    const store = new LayeredComponents(join(root, "harness", "components"));
    assert.equal(store.current("memory", "io_finding")?.version, 1);
    assert.equal(store.current("skill", "io_probe")?.version, 1);
  } finally {
    server.close();
  }
});

test("streaming max_reasoning_chars aborts runaway pure thinking early and forces low-effort convergence for evolve and propose", async () => {
  for (const op of ["evolve", "propose"] as const) {
    const root = mkdtempSync(join(tmpdir(), `resilience-rcap-${op}-`));
    const seenEfforts: Array<string | undefined> = [];
    let callCount = 0;
    let abortedFirstStream = false;
    const server = createServer((req, res) => {
      let body = "";
      req.setEncoding("utf8").on("data", chunk => body += chunk);
      req.on("end", () => {
        callCount++;
        const payload = JSON.parse(body);
        seenEfforts.push(payload.reasoning_effort);
        if (callCount === 1) {
          res.setHeader("Content-Type", "text/event-stream");
          let emitted = 0;
          const timer = setInterval(() => {
            if (res.destroyed || res.writableEnded) {
              clearInterval(timer);
              abortedFirstStream = true;
              return;
            }
            emitted++;
            res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: "analyze step ".repeat(5) } }] })}\n\n`);
            if (emitted >= 20) {
              clearInterval(timer);
              res.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: op === "evolve" ? '{"changes":[]}' : '{"code":"late"}' }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
            }
          }, 5);
          res.on("close", () => { clearInterval(timer); abortedFirstStream = true; });
          return;
        }
        res.setHeader("Content-Type", "application/json");
        const content = op === "evolve" ? '{"changes":[]}' : JSON.stringify({ code: "converged", decision: "done" });
        res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }));
      });
    });
    await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
    try {
      const out = await invokeRuntime({
        root, op, task: "optimize", code: "base", history: "",
        model: "scripted", max_tokens: 4096, max_turns: 1, max_reasoning_chars: 120,
        reasoning_effort: "high", remaining_model_calls: 4,
        api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
        feedback: { valid: true, score: 1 },
        pass_result: { pass: 1, max_iterations: 2, executed: 1, new_states: 1, failures: 0, surprises: 0, completed: false, no_progress: false, facts: [] },
      });
      assert.equal(out.runtime_error, undefined);
      assert.equal(callCount, 2);
      assert.equal(abortedFirstStream, true);
      assert.deepEqual(seenEfforts, ["high", "low"]);
      if (op === "evolve") assert.deepEqual(out.applied, []);
      else assert.equal(out.code, "converged");
      const trace = readFileSync(join(root, "harness", "model-trace.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
      assert.equal(trace.some(row => row.kind === "reasoning_budget_cap" && row.scope === op), true);
    } finally {
      server.close();
    }
  }
});

test("propose can invoke subagent consult when offered and respects allow_consult=false or empty offer", async () => {
  const root = mkdtempSync(join(tmpdir(), "resilience-propose-consult-"));
  const components = new LayeredComponents(join(root, "harness", "components"));
  components.reflect("add", "subagent", "auditor", "Check edge cases in the candidate.", "Audit candidate", undefined, undefined, { layer: "L4" });
  let step = 0;
  const server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8").on("data", chunk => body += chunk);
    req.on("end", () => {
      step++;
      const payload = JSON.parse(body);
      const isConsult = payload.messages?.[0]?.content?.includes("Check edge cases");
      const content = isConsult
        ? "Add bounds check on empty input."
        : step === 1
          ? JSON.stringify({ action: { op: "consult", name: "auditor", question: "Any edge case bugs?" } })
          : JSON.stringify({ code: "checked_candidate", decision: "Audited first" });
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content } }] }));
    });
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const base = {
      root, op: "propose", task: "optimize", code: "int f(){return 0;}", history: "",
      model: "scripted", max_tokens: 256, max_turns: 4, remaining_model_calls: 6,
      api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    };
    const allowed = await invokeRuntime({ ...base, allow_consult: true });
    assert.equal(allowed.code, "checked_candidate");
    assert.deepEqual(allowed.used, ["subagent/auditor@v1"]);
    assert.equal(allowed.receipts[0]?.receipt?.answer, "Add bounds check on empty input.");

    step = 0;
    const denied = await invokeRuntime({ ...base, allow_consult: false });
    assert.equal(denied.code, "checked_candidate");
    assert.equal(denied.receipts[0]?.receipt?.error, "unsupported action");
  } finally {
    server.close();
  }
});

for (const scenario of ["transient", "unknown", "disabled", "carrier-disabled", "policy", "budget", "hollow"] as const) {
  test(`one-time consult preserves boundaries: ${scenario}`, async () => {
    const root = mkdtempSync(join(tmpdir(), "transient-consult-"));
    if (scenario === "policy") {
      const store = new LayeredComponents(join(root, "harness", "components"));
      await createGate(store, {}).applyChanges([{ op: "add", kind: "orchestration", name: "restricted", body: DEFAULT_WORKFLOW_V0, layer: "L5" }]);
      const item = store.current("orchestration", "restricted")!;
      writeFileSync(join(root, "harness", "runtime-state.json"), JSON.stringify({ activeUse: {
        source: { kind: item.kind, name: item.name, version: item.version, hash: item.hash }, refs: [],
      } }));
    }
    let calls = 0, childCalls = 0;
    const server = createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      const payload = JSON.parse(body);
      const child = payload.messages[0].content.startsWith("Investigate the parent's question");
      calls++;
      if (child) childCalls++;
      const content = child ? (scenario === "hollow" ? "{}" : "The supplied evidence leaves one boundary case unresolved.")
        : calls === 1 ? JSON.stringify({ action: { op: "consult", question: "Inspect the boundary case",
          ...(scenario === "unknown" ? { name: "missing" } : {}) } })
        : JSON.stringify({ code: "checked_candidate", decision: "Continue from receipt" });
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content } }] }));
    });
    await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
    try {
      const output = await invokeRuntime({ root, op: "propose", task: "Inspect a program", code: "int f(){return 0;}", history: "",
        model: "scripted", max_tokens: 256, max_turns: 3, remaining_model_calls: scenario === "budget" ? 2 : 6,
        allow_consult: scenario !== "disabled",
        ...(scenario === "carrier-disabled" ? { allowed_carriers: ["memory", "tool"] } : {}),
        api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}` });
      const receipt = output.receipts[0]?.receipt;
      const expected = { unknown: "subagent unavailable", disabled: "unsupported action", "carrier-disabled": "unsupported action",
        policy: "subagent is not offered by the active policy", budget: "model call budget exhausted", hollow: "subagent returned no substantive content" };
      if (scenario === "transient") assert.match(receipt.answer, /boundary case/);
      else assert.equal(receipt.error, expected[scenario]);
      assert.equal(childCalls, scenario === "transient" || scenario === "hollow" ? 1 : 0);
      assert.ok(!output.used?.some((entry: string) => entry.startsWith("subagent/")));
      assert.equal(new LayeredComponents(join(root, "harness", "components")).list("subagent").length, 0);
      if (childCalls) {
        const events = readFileSync(join(root, "harness", "process-evidence.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
        const result = events.find(e => e.type === "consult_result");
        assert.equal(result.transient, true);
        assert.equal(result.ok, scenario === "transient");
        assert.ok(!events.some(e => e.type === "bound_use" && e.component?.kind === "subagent"));
      }
    } finally { server.close(); }
  });
}

test("workflow runAgent obeys the shared consult permission", async () => {
  const root = mkdtempSync(join(tmpdir(), "workflow-consult-permission-"));
  const store = new LayeredComponents(join(root, "harness", "components"));
  const body = `${DEFAULT_WORKFLOW_V0.split("\n")[0]}
import type { WorkflowCtx, SettleOutcome } from "@harness/workflow";
export async function solveStep(ctx: WorkflowCtx) {
  return ctx.submit({ code: "checked_candidate", decision: JSON.stringify(await ctx.runAgent("", { question: "Inspect" })) });
}
export async function afterSettle(outcome: SettleOutcome, ctx: WorkflowCtx) {}`;
  await createGate(store, {}).applyChanges([{ op: "add", kind: "orchestration", name: "permission_probe", body, layer: "L5" }]);
  const output = await invokeRuntime({ root, op: "propose", task: "Inspect a program", code: "int f(){return 0;}", history: "",
    model: "scripted", api_base: "http://127.0.0.1:9", max_tokens: 256, remaining_model_calls: 6, allow_consult: false });
  assert.match(output.decision, /subagent consult disabled/);
});

test("model reasoning profiles adapt effort per architecture family", () => {
  assert.equal(resolveModelReasoningProfile("glm-5.3-flash").family, "glm-thinking");
  assert.equal(resolveReasoningEffort({ model: "glm-5.3-flash", scope: "propose" }), "low");
  assert.equal(resolveReasoningEffort({ model: "glm-5.3-flash", scope: "evolve" }), "low");
  assert.equal(resolveReasoningEffort({ model: "glm-5.3-flash", scope: "evolve", requested: "medium" }), "low");
  assert.equal(resolveReasoningEffort({ model: "glm-5.3-flash", scope: "propose", requested: "high" }), "high");

  assert.equal(resolveModelReasoningProfile("qwen3.8-27B").family, "qwen3");
  assert.equal(resolveReasoningEffort({ model: "qwen3.8-27B", scope: "propose" }), undefined);
  assert.equal(resolveReasoningEffort({ model: "qwen3.8-27B", scope: "evolve", requested: "medium" }), undefined);
  assert.equal(resolveReasoningEffort({ model: "qwen3.8-27B", scope: "propose", recovery: true }), undefined);

  assert.equal(resolveModelReasoningProfile("deepseek-r1").family, "deepseek-reasoner");
  assert.equal(resolveReasoningEffort({ model: "deepseek-r1", scope: "evolve", recovery: true }), undefined);

  assert.equal(resolveModelReasoningProfile("o3").family, "openai-reasoning");
  assert.equal(resolveReasoningEffort({ model: "o3", scope: "evolve" }), "medium");
  assert.equal(resolveReasoningEffort({ model: "o3", scope: "propose", recovery: true }), "low");

  assert.equal(resolveModelReasoningProfile("scripted").family, "generic");
  assert.equal(resolveReasoningEffort({ model: "scripted", scope: "evolve" }), undefined);
  assert.equal(resolveReasoningEffort({ model: "scripted", scope: "evolve", requested: "medium" }), "medium");
  assert.equal(resolveReasoningEffort({ model: "scripted", scope: "propose", recovery: true }), "low");
});

test("runtime self-heals HTTP 400 unsupported reasoning_effort and persists model override", async () => {
  const root = mkdtempSync(join(tmpdir(), "resilience-effort-400-"));
  const seenEfforts: Array<string | undefined> = [];
  const server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8").on("data", chunk => body += chunk);
    req.on("end", () => {
      const payload = JSON.parse(body);
      seenEfforts.push(payload.reasoning_effort);
      res.setHeader("Content-Type", "application/json");
      if (payload.reasoning_effort === "medium") {
        res.statusCode = 400;
        res.end(JSON.stringify({ error: { message: "Model does not support disabling thinking. Please use low, high, or max.", code: "400005" } }));
        return;
      }
      res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: '{"changes":[]}' } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }));
    });
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const out = await invokeRuntime({
      root,
      op: "evolve",
      task: "optimize",
      history: "",
      model: "custom-thinker-v1",
      reasoning_effort: "medium",
      max_tokens: 512,
      remaining_model_calls: 4,
      api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
      feedback: { valid: true, score: 1 },
      pass_result: { pass: 1, max_iterations: 2, executed: 1, new_states: 1, failures: 0, surprises: 0, completed: false, no_progress: false, facts: [] },
    });
    assert.equal(out.runtime_error, undefined);
    assert.deepEqual(out.applied, []);
    assert.deepEqual(seenEfforts, ["medium", "low", "low"]);
    const savedState = JSON.parse(readFileSync(join(root, "harness", "runtime-state.json"), "utf8"));
    assert.deepEqual(savedState.modelReasoningOverrides?.["custom-thinker-v1"], { supported: ["low", "high", "max"] });
    const trace = readFileSync(join(root, "harness", "model-trace.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.deepEqual(trace.filter(row => row.kind === "request").map(row => row.reasoning_effort), ["medium", "low", "low"]);
    const proc = readFileSync(join(root, "harness", "process-evidence.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.equal(proc.some(row => row.type === "reasoning_effort_adapted" && row.rejected === "medium"), true);
  } finally {
    server.close();
  }
});

test("reasoning_budget_cap on turn 0 extends maxTurns instead of consuming action turns", async () => {
  const root = mkdtempSync(join(tmpdir(), "resilience-rcap-turn-"));
  let callCount = 0;
  const server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8").on("data", chunk => body += chunk);
    req.on("end", () => {
      callCount++;
      if (callCount === 1) {
        res.setHeader("Content-Type", "text/event-stream");
        let emitted = 0;
        const timer = setInterval(() => {
          if (res.destroyed || res.writableEnded) { clearInterval(timer); return; }
          emitted++;
          res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: "analyze ".repeat(6) } }] })}\n\n`);
          if (emitted >= 20) {
            clearInterval(timer);
            res.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: '{"code":"late"}' }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
          }
        }, 5);
        res.on("close", () => clearInterval(timer));
        return;
      }
      res.setHeader("Content-Type", "application/json");
      const content = callCount === 2
        ? JSON.stringify({ action: { op: "read_process_evidence", source: "public", offset: 0, limit: 1 } })
        : JSON.stringify({ code: "done_after_full_turns", decision: "used remaining turn" });
      res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }));
    });
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const out = await invokeRuntime({
      root,
      op: "propose",
      task: "optimize",
      code: "base",
      history: "",
      model: "scripted",
      max_tokens: 1024,
      max_turns: 2,
      max_reasoning_chars: 100,
      reasoning_effort: "high",
      remaining_model_calls: 5,
      api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    });
    assert.equal(out.runtime_error, undefined);
    assert.equal(callCount, 3);
    assert.equal(out.code, "done_after_full_turns");
  } finally {
    server.close();
  }
});

test("pre-submission evaluated_artifact_hashes blocks exact duplicate in-turn and accepts revised submission", async () => {
  const root = mkdtempSync(join(tmpdir(), "resilience-dup-guard-"));
  const dupHash = createHash("sha256").update("dup_code", "utf8").digest("hex");
  const prompts: string[] = [];
  let callCount = 0;
  const server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8").on("data", chunk => body += chunk);
    req.on("end", () => {
      callCount++;
      const payload = JSON.parse(body);
      prompts.push(JSON.stringify(payload.messages));
      const content = callCount === 1
        ? JSON.stringify({ code: "dup_code", decision: "accidental duplicate" })
        : JSON.stringify({ code: "improved_code", decision: "distinct candidate" });
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content } }] }));
    });
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const out = await invokeRuntime({
      root,
      op: "propose",
      task: "optimize",
      code: "base",
      history: "",
      model: "scripted",
      max_tokens: 512,
      max_turns: 3,
      remaining_model_calls: 4,
      evaluated_artifact_hashes: { [dupHash]: "candidate_000.cpp" },
      api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    });
    assert.equal(out.runtime_error, undefined);
    assert.equal(callCount, 2);
    assert.equal(out.code, "improved_code");
    assert.match(prompts[1] ?? "", /duplicate submission blocked/);
    const proc = readFileSync(join(root, "harness", "process-evidence.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.equal(proc.some(row => row.type === "duplicate_submission_blocked" && row.duplicate_of === "candidate_000.cpp"), true);
  } finally {
    server.close();
  }
});

test("propose unwraps submit/code/edits/edit action aliases without unsupported action errors", async () => {
  const cases = [
    { payload: { action: { op: "submit", code: "int main(){return 1;}", decision: "via submit" } }, expected: "int main(){return 1;}" },
    { payload: { action: { op: "code", code: "int main(){return 2;}" } }, expected: "int main(){return 2;}" },
    { payload: { action: { op: "edits", edits: [{ find: "return 0;", replace: "return 3;" }] } }, expected: "int main(){return 3;}" },
    { payload: { action: { op: "edit", find: "return 0;", replace: "return 4;" } }, expected: "int main(){return 4;}" },
  ];
  for (const [idx, item] of cases.entries()) {
    const root = mkdtempSync(join(tmpdir(), `resilience-alias-${idx}-`));
    const server = createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: JSON.stringify(item.payload) } }] }));
      });
    });
    await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
    try {
      const out = await invokeRuntime({
        root, op: "propose", task: "optimize", code: "int main(){return 0;}", history: "",
        model: "scripted", max_tokens: 512, max_turns: 2, remaining_model_calls: 2,
        api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
      });
      assert.equal(out.runtime_error, undefined);
      assert.equal(out.code, item.expected);
    } finally {
      server.close();
    }
  }
});

test("unknown action op returns structured allowed_ops and top-level submission hint", async () => {
  const root = mkdtempSync(join(tmpdir(), "resilience-unknown-action-"));
  let callCount = 0;
  const seenMessages: Array<Array<{ role: string; content: string }>> = [];
  const server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8").on("data", chunk => body += chunk);
    req.on("end", () => {
      callCount++;
      seenMessages.push(JSON.parse(body).messages);
      const content = callCount === 1
        ? JSON.stringify({ action: { op: "bogus_op" } })
        : JSON.stringify({ code: "fixed_code", decision: "followed hint" });
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content } }] }));
    });
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const out = await invokeRuntime({
      root, op: "propose", task: "optimize", code: "base", history: "",
      model: "scripted", max_tokens: 512, max_turns: 2, remaining_model_calls: 3,
      api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    });
    assert.equal(out.code, "fixed_code");
    const receipt = out.receipts?.[0]?.receipt;
    assert.equal(receipt?.error, "unsupported action");
    assert.equal(receipt?.unsupported_op, "bogus_op");
    assert.equal(Array.isArray(receipt?.allowed_ops), true);
    assert.match(String(receipt?.hint ?? ""), /top-level JSON object without "action"/);
  } finally {
    server.close();
  }
});

test("evaluated_artifact_hashes blocks duplicate even when max_turns is 1 via finalization retry", async () => {
  const root = mkdtempSync(join(tmpdir(), "resilience-dup-last-turn-"));
  const dupHash = createHash("sha256").update("dup_code", "utf8").digest("hex");
  let callCount = 0;
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      callCount++;
      const content = callCount === 1
        ? JSON.stringify({ code: "dup_code", decision: "repeat" })
        : JSON.stringify({ code: "fresh_code", decision: "updated" });
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content } }] }));
    });
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const out = await invokeRuntime({
      root, op: "propose", task: "optimize", code: "base", history: "",
      model: "scripted", max_tokens: 512, max_turns: 1, remaining_model_calls: 3,
      evaluated_artifact_hashes: { [dupHash]: "candidate_000.cpp" },
      api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    });
    assert.equal(callCount, 2);
    assert.equal(out.code, "fresh_code");
  } finally {
    server.close();
  }
});

test("L5 verifyBeforeSubmit + effort controls flow through settle -> propose and repeat guard blocks identical tool loops", async () => {
  const root = mkdtempSync(join(tmpdir(), "resilience-l5-control-"));
  const components = new LayeredComponents(join(root, "harness", "components"));
  const l5Policy = `// loop-policy-ts-v1
import type { LoopEvent, LoopView, PolicyResult } from "@harness/orchestration";
export function initialState() { return null; }
export function reduce(_e: LoopEvent, state: null, _v: LoopView): PolicyResult {
  return {
    state,
    policy: {
      use: {},
      flow: { onSettle: "inherit" },
      controls: { phase: "VERIFY", verifyBeforeSubmit: true, effort: "high" },
    },
  };
}`;
  components.reflect("add", "orchestration", "verify_first", l5Policy, "Verify before submit", undefined, undefined, {
    format: "loop-policy-ts-v1",
    layer: "L5",
    status: "active",
  });

  // Settle pass 1 so L5 policy controls are evaluated and stored in runtime-state.json.
  const settled = await invokeRuntime({
    root,
    op: "settle",
    task: "optimize",
    history: "",
    model: "scripted",
    max_tokens: 512,
    api_base: "http://127.0.0.1:1",
    feedback: { valid: true, score: 1 },
    pass_result: { pass: 1, max_iterations: 4, executed: 1, new_states: 1, failures: 0, surprises: 0, completed: false, no_progress: false, facts: [] },
  });
  assert.equal(settled.domain_policy?.controls?.verifyBeforeSubmit, true);
  assert.equal(settled.domain_policy?.controls?.effort, "high");

  const seenEfforts: Array<string | undefined> = [];
  const prompts: string[] = [];
  let callCount = 0;
  const server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8").on("data", chunk => body += chunk);
    req.on("end", () => {
      callCount++;
      const payload = JSON.parse(body);
      seenEfforts.push(payload.reasoning_effort);
      prompts.push(JSON.stringify(payload.messages));
      let content: string;
      if (callCount === 1) {
        content = JSON.stringify({ code: "unverified_submit", decision: "skip check" });
      } else if (callCount >= 2 && callCount <= 5) {
        // Calls 2..5 invoke identical read_process_evidence; call 5 (4th identical) should be circuit-broken.
        // Wait: python_eval would satisfy verifyBeforeSubmit; let's run 3 identical reads then read_process_evidence 4th, then run_tool/python_eval? Wait: we don't need python_workspace! Adding a trivial tool satisfies run_tool!
        content = JSON.stringify({ action: { op: "read_process_evidence", source: "public", offset: 0, limit: 1 } });
      } else if (callCount === 6) {
        content = JSON.stringify({ action: { op: "reflect_component", changes: [{ op: "add", kind: "tool", name: "quick_check", body: "def quick_check(a): return {'ok': True}", layer: "L1" }] } });
      } else {
        content = JSON.stringify({ code: "verified_submit", decision: "checked" });
      }
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content } }] }));
    });
  });
  // Actually let's keep it focused and fast: call 1 unverified submit -> blocked; calls 2..5 identical read_process_evidence -> 4th blocked; call 6 python_eval? Notice call 2..5 uses max_turns=7 cleanly.
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const out = await invokeRuntime({
      root,
      op: "propose",
      task: "optimize",
      code: "base",
      history: "",
      model: "scripted",
      max_tokens: 512,
      max_turns: 7,
      remaining_model_calls: 8,
      api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    });
    // Wait: reflect_component is not isLocalVerification; check that repeated read_process_evidence hit circuit breaker!
    assert.equal(seenEfforts[0], "high");
    assert.match(prompts[1] ?? "", /verifyBeforeSubmit/);
    assert.equal(out.receipts?.[3]?.receipt?.error, "repeated tool call blocked by circuit breaker; change arguments or proceed to submission");
  } finally {
    server.close();
  }
});

for (const scenario of ["unknown", "multiple", "malformed", "oversize", "disabled"] as const) {
  test(`native consult rejects unsafe requests: ${scenario}`, async () => {
    const root = mkdtempSync(join(tmpdir(), "native-consult-reject-"));
    const requests: any[] = [];
    const server = createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      requests.push(JSON.parse(body));
      let message: any;
      if (requests.length === 1) message = { content: JSON.stringify({ action: { op: "consult", question: "Check a value" } }) };
      else if (requests.length === 2) {
        const call = { id: "probe-1", type: "function", function: {
          name: scenario === "unknown" ? "unexpected" : "python_eval",
          arguments: scenario === "malformed" ? "{" : JSON.stringify({ code: scenario === "oversize" ? "x".repeat(16001) : "print(49)" }),
        } };
        message = { content: "", tool_calls: scenario === "multiple" ? [call, { ...call, id: "probe-2" }] : [call] };
      } else message = { content: JSON.stringify({ code: "def solve(): return 0", decision: "No check executed." }) };
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ choices: [{ finish_reason: message.tool_calls ? "tool_calls" : "stop", message }] }));
    });
    await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
    try {
      const out = await invokeRuntime({ root, op: "propose", task: "Check a value", code: "def solve(): return 0", history: "",
        model: "scripted", python_workspace: scenario !== "disabled", python_wasi: true,
        max_tokens: 512, max_turns: 4, remaining_model_calls: 6,
        api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}` });
      assert.equal(requests.length, 3);
      assert.match(out.receipts[0].receipt.error, /invalid consult tool request/);
      assert.equal(out.receipts[0].receipt.verification_receipt, undefined);
      assert.ok(!requests.some(request => request.messages.some((message: any) => message.role === "tool")));
      if (scenario === "disabled") assert.equal(requests[1].tools, undefined);
    } finally { server.close(); }
  });
}

for (const scenario of ["json-success", "second-request", "reserved-budget"] as const) {
  test(`native consult execution boundary: ${scenario}`, async () => {
    const root = mkdtempSync(join(tmpdir(), "native-consult-boundary-"));
    const requests: any[] = [];
    const nativeRequest = (id: string) => ({ content: "", tool_calls: [{ id, type: "function",
      function: { name: "python_eval", arguments: JSON.stringify({ code: "print(49)" }) } }] });
    const server = createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      requests.push(JSON.parse(body));
      const n = requests.length;
      const message = n === 1 ? { content: JSON.stringify({ action: { op: "consult", question: "Check a value" } }) }
        : n === 2 ? nativeRequest("probe-1")
        : scenario !== "reserved-budget" && n === 3
          ? scenario === "second-request" ? nativeRequest("probe-2") : { content: "The receipt reports 49." }
          : { content: JSON.stringify({ code: "def solve(): return 49", decision: "Finish within the available budget." }) };
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ choices: [{ finish_reason: "tool_calls" in message ? "tool_calls" : "stop", message }] }));
    });
    await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
    try {
      const out = await invokeRuntime({ root, op: "propose", task: "Check a value", code: "def solve(): return 0", history: "",
        model: "scripted", python_workspace: true, python_wasi: true, max_tokens: 512, max_turns: 4,
        remaining_model_calls: scenario === "reserved-budget" ? 3 : 6,
        api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}` });
      const receipt = out.receipts[0].receipt;
      if (scenario === "reserved-budget") {
        assert.equal(requests.length, 3);
        assert.equal(requests[1].tools, undefined);
        assert.equal(receipt.verification_receipt.skipped, true);
        assert.ok(!requests.some(r => r.messages.some((m: any) => m.role === "tool")));
      } else {
        assert.equal(requests.length, 4);
        assert.equal(requests[2].tools, undefined);
        assert.equal(requests[2].messages.find((m: any) => m.role === "tool")?.tool_call_id, "probe-1");
        assert.match(receipt.verification_receipt.text, /49/);
        if (scenario === "second-request") assert.match(receipt.error, /another tool after its single probe/);
        else assert.equal(receipt.epistemic_status, "empirically_verified");
      }
    } finally { server.close(); }
  });
}

test("native consult streams one Python request and returns its matching receipt", async () => {
  const root = mkdtempSync(join(tmpdir(), "native-consult-"));
  const requests: any[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    requests.push(JSON.parse(body));
    const call = requests.length;
    if (call === 2) {
      res.setHeader("Content-Type", "text/event-stream");
      for (const delta of [
        { tool_calls: [{ index: 0, id: "probe-1", type: "function", function: { name: "python_eval", arguments: '{"code":"print(' } }] },
        { tool_calls: [{ index: 0, id: "probe-1", type: "function", function: { arguments: '7 * 7)"}' } }] },
      ]) res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta }] })}\n\n`);
      res.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })}\n\ndata: [DONE]\n\n`);
      return;
    }
    const content = call === 1
      ? JSON.stringify({ action: { op: "consult", question: "Compute 7 * 7 independently" } })
      : call === 3 ? "The execution receipt reports 49."
      : JSON.stringify({ code: "def solve(): return 49", decision: "Use the measured result." });
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content } }] }));
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const out = await invokeRuntime({ root, op: "propose", task: "Compute a value", code: "def solve(): return 0",
      history: "", model: "scripted", python_workspace: true, python_wasi: true,
      max_tokens: 512, max_turns: 4, remaining_model_calls: 6,
      api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}` });
    assert.equal(requests.length, 4);
    assert.equal(requests[0].tools, undefined);
    assert.equal(requests[1].tools?.[0]?.function?.name, "python_eval");
    assert.equal(requests[1].tool_choice, "auto");
    assert.equal(requests[2].tools, undefined);
    const receipt = requests[2].messages.find((message: any) => message.role === "tool");
    assert.equal(receipt?.tool_call_id, "probe-1");
    assert.match(receipt?.content ?? "", /49/);
    assert.equal(out.code, "def solve(): return 49");
    assert.equal(out.receipts[0].receipt.verification_receipt.error, null);
  } finally { server.close(); }
});

test("L4 consult with python_workspace supports bounded empirical verification and surfaces L5 phase/controls", async () => {
  const root = mkdtempSync(join(tmpdir(), "resilience-l4-consult-"));
  const components = new LayeredComponents(join(root, "harness", "components"));
  components.reflect(
    "add",
    "subagent",
    "verifier",
    "Verify mathematical claims empirically before answering.",
    "Empirical verifier subagent",
    undefined,
    undefined,
    { layer: "L4", status: "active" },
  );
  const l5Policy = `// loop-policy-ts-v1
import type { LoopEvent, LoopView, PolicyResult } from "@harness/orchestration";
export function initialState() { return null; }
export function reduce(_e: LoopEvent, state: null, _v: LoopView): PolicyResult {
  return {
    state,
    policy: {
      use: {},
      flow: { onSettle: "inherit" },
      controls: { phase: "VERIFY", verifyBeforeSubmit: true, effort: "low" },
    },
  };
}`;
  components.reflect("add", "orchestration", "verify_phase", l5Policy, "Enter VERIFY phase", undefined, undefined, {
    format: "loop-policy-ts-v1",
    layer: "L5",
    status: "active",
  });

  await invokeRuntime({
    root,
    op: "settle",
    task: "optimize",
    history: "",
    model: "scripted",
    max_tokens: 512,
    api_base: "http://127.0.0.1:1",
    feedback: { valid: true, score: 1 },
    pass_result: { pass: 1, max_iterations: 4, executed: 1, new_states: 1, failures: 0, surprises: 0, completed: false, no_progress: false, facts: [] },
  });

  let callCount = 0;
  const seenPrompts: string[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8").on("data", chunk => body += chunk);
    req.on("end", () => {
      callCount++;
      const payload = JSON.parse(body);
      seenPrompts.push(JSON.stringify(payload.messages));
      let content: string;
      if (callCount === 1) {
        content = JSON.stringify({ action: { op: "consult", name: "verifier", question: "Compute 7 * 7 in Python" } });
      } else if (callCount === 2) {
        content = JSON.stringify({ python_eval: "print(7 * 7)" });
      } else if (callCount === 3) {
        content = "Verified empirically: 7 * 7 prints 49.";
      } else {
        content = JSON.stringify({ code: "def solve(): return 49", decision: "submitted after L4 verification" });
      }
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content } }] }));
    });
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const out = await invokeRuntime({
      root,
      op: "propose",
      python_workspace: true,
      python_wasi: true,
      task: "optimize",
      code: "def solve(): return 0",
      history: "",
      model: "scripted",
      max_tokens: 512,
      max_turns: 4,
      remaining_model_calls: 8,
      api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    });
    assert.equal(callCount, 4);
    assert.match(seenPrompts[0] ?? "", /Current phase: VERIFY \(verifyBeforeSubmit=true, effort=low\)/);
    assert.match(seenPrompts[2] ?? "", /Read-only python_eval verification receipt/);
    assert.match(seenPrompts[2] ?? "", /49/);
    assert.match(seenPrompts[3] ?? "", /Verified empirically: 7 \* 7 prints 49/);
    assert.match(JSON.stringify(out.receipts?.[0]?.receipt?.verification_receipt ?? {}), /49/);
    assert.equal(out.code, "def solve(): return 49");
  } finally {
    server.close();
  }
});

test("Evolution-to-Task intent bridge, diagnosticFocus, declarative L5 policy, and loop-bound handoff retirement work end-to-end", async () => {
  const root = mkdtempSync(join(tmpdir(), "resilience-intent-bridge-"));
  let callIndex = 0;
  const seenPrompts: string[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8").on("data", chunk => body += chunk);
    req.on("end", () => {
      callIndex++;
      seenPrompts.push(JSON.stringify(JSON.parse(body).messages));
      let content: string;
      if (callIndex === 1) {
        content = JSON.stringify({
          diagnosis: "Candidate repeated syntax failures; publish checksum helper and focus capabilityFriction.",
          diagnostic_focus: ["stagnation"],
          changes: [
            {
              op: "add",
              kind: "tool",
              name: "quick_len",
              layer: "L1",
              body: "def quick_len(args):\n    return len(args.get('s', ''))",
              summary: "Measure sample string length",
              rationale: "Avoid hand-counting string bounds",
              use_when: "Before proposing offset edits",
              expectation: "the next candidate avoids boundary errors",
            },
            {
              op: "add",
              kind: "orchestration",
              name: "json_l5",
              layer: "L5",
              body: "// loop-policy-json-v1\n" + JSON.stringify({
                controls: { phase: "VERIFY", diagnosticFocus: ["capabilityFriction"] },
                evolution: { mode: "on_events", onEvents: ["invalid"], maxRounds: 1 },
              }),
              summary: "Enter VERIFY with capabilityFriction lens",
              rationale: "Review invalid attempts with the relevant diagnostic lens",
              use_when: "when an evaluator reports an invalid candidate",
              expectation: "the next review identifies a concrete capability gap",
            },
          ],
        });
      } else if (callIndex === 2) {
        content = JSON.stringify({ action: { op: "run_tool", name: "quick_len", args: { s: "abcd" } } });
      } else {
        content = JSON.stringify({ code: "def solve(): return 4", decision: "verified with quick_len" });
      }
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content } }] }));
    });
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  const apiBase = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    const evolved = await invokeRuntime({
      root,
      op: "evolve",
      task: "optimize",
      code: "def solve(): return 0",
      history: "",
      feedback: { iteration: 1, valid: false, score: 0, validation_diagnostic: "bounds error" },
      pass_result: { pass: 1, max_iterations: 6, executed: 1, new_states: 0, failures: 1, surprises: 0, completed: false, no_progress: true, facts: [] },
      model: "scripted",
      max_tokens: 512,
      max_turns: 2,
      remaining_model_calls: 4,
      api_base: apiBase,
    });
    assert.equal(evolved.applied.length, 2);

    const settled = await invokeRuntime({
      root,
      op: "settle",
      task: "optimize",
      history: "",
      model: "scripted",
      max_tokens: 512,
      api_base: "http://127.0.0.1:1",
      feedback: { valid: false, score: 0 },
      pass_result: { pass: 1, max_iterations: 6, executed: 1, new_states: 0, failures: 1, surprises: 0, completed: false, no_progress: true, facts: [] },
    });
    assert.equal(settled.domain_policy?.controls?.phase, "VERIFY");
    assert.deepEqual(settled.domain_policy?.controls?.diagnosticFocus, ["capabilityFriction"]);

    const proposed1 = await invokeRuntime({
      root,
      op: "propose",
      task: "optimize",
      code: "def solve(): return 0",
      history: "",
      model: "scripted",
      max_tokens: 512,
      max_turns: 3,
      remaining_model_calls: 4,
      api_base: apiBase,
    });
    assert.equal(proposed1.code, "def solve(): return 4");
    const firstProposePrompt = seenPrompts[1] ?? "";
    assert.match(firstProposePrompt, /Latest evolution handoff \(unit 1; strategic intent from self-evolution\):/);
    assert.match(firstProposePrompt, /Strategy\/Diagnosis: Candidate repeated syntax failures; publish checksum helper and focus capabilityFriction\./);
    assert.match(firstProposePrompt, /\[uses=0 \(not yet exercised\)\]/);
    assert.match(firstProposePrompt, /why: Avoid hand-counting string bounds/);
    assert.match(firstProposePrompt, /use_when: Before proposing offset edits/);
    assert.match(firstProposePrompt, /Focused diagnostics \(capabilityFriction,stagnation\):/);

    // Advance 3 more settled units; since quick_len was exercised (uses >= 1) and handoffAge > 2, handoff retires cleanly.
    await invokeRuntime({
      root,
      op: "settle",
      task: "optimize",
      history: "",
      model: "scripted",
      max_tokens: 512,
      api_base: "http://127.0.0.1:1",
      feedback: { valid: true, score: 4 },
      pass_result: { pass: 4, max_iterations: 6, executed: 1, new_states: 1, failures: 0, surprises: 0, completed: false, no_progress: false, facts: [] },
    });
    const proposed4 = await invokeRuntime({
      root,
      op: "propose",
      task: "optimize",
      code: "def solve(): return 4",
      history: "",
      model: "scripted",
      max_tokens: 512,
      max_turns: 2,
      remaining_model_calls: 4,
      api_base: apiBase,
    });
    assert.equal(proposed4.code, "def solve(): return 4");
    assert.doesNotMatch(seenPrompts[seenPrompts.length - 1] ?? "", /Latest evolution handoff \(unit 1;/);
  } finally {
    server.close();
  }
});
