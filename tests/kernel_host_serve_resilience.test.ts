import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { createInterface } from "node:readline";
import { join, resolve } from "node:path";
import test from "node:test";
import { isHollowSubcallAnswer, LayeredComponents } from "../packages/cognitive-harness/src/index.ts";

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
    assert.equal(seen.length, 2);
    assert.deepEqual(efforts, [undefined, "low"]);
    assert.ok(JSON.stringify(seen[1]).length < JSON.stringify(seen[0]).length);
    assert.match(JSON.stringify(seen[1]), /KEEP EVOLUTION GOAL/);
    assert.match(JSON.stringify(seen[1]), /KEEP RECENT FAILURE/);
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
    assert.equal(attempts, 2);
    assert.deepEqual(seenConnectionHeaders, ["close", "close"]);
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
          { op: "add", kind: "memory", name: "io_finding", body: "Benchmark I/O overhead first.", layer: "L2" },
          { op: "revise", kind: "skill", name: null, body: "Missing name should trigger feedback", summary: "Fix me", layer: "L3" },
        ],
      })
      : JSON.stringify({
        changes: [
          { op: "add", kind: "memory", name: "io_finding", body: "Benchmark I/O overhead first.", layer: "L2" },
          { op: "add", kind: "skill", name: "io_probe", body: "Check stdin read speed.", summary: "IO probe", layer: "L3" },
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
