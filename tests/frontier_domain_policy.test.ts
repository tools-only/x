import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { createInterface } from "node:readline";
import { join, resolve } from "node:path";
import test from "node:test";
import { LayeredComponents } from "../packages/cognitive-harness/src/arc_layered_components.ts";
import { EvolutionGate } from "../packages/cognitive-harness/src/kernel/evolution_gate.ts";

const policy = `// loop-policy-ts-v1
import type {LoopEvent,LoopView,PolicyResult} from "@harness/orchestration";
export function initialState(){return null;}
export function reduce(_event:LoopEvent,_state:null,_view:LoopView):PolicyResult{return {state:null,policy:{use:{memory:["chosen"]},flow:{onSettle:"inherit"},evolution:{everyNUnits:0},controls:{editMode:"patch"}}};}`;

test("Frontier review reports unlimited and finite model-call budgets accurately", async () => {
  const prompts: string[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    prompts.push(JSON.stringify(JSON.parse(body).messages));
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ choices: [{ message: { content: '{"changes":[]}' } }] }));
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    for (const remaining_model_calls of [null, 3]) {
      await new Promise<void>((done, fail) => {
        const child = spawn(process.execPath, ["--experimental-transform-types", resolve("integrations/frontier_engineering/runtime.ts")]);
        let stderr = "";
        child.stderr.on("data", chunk => stderr += chunk);
        child.stdout.resume();
        child.on("error", fail);
        child.on("close", code => code === 0 ? done() : fail(Error(stderr)));
        child.stdin.end(JSON.stringify({ root: mkdtempSync(join(tmpdir(), "frontier-budget-")), op: "evolve",
          task: "test", history: "", model: "scripted", max_tokens: 256, remaining_model_calls,
          failed_candidate_code: "failed_source_anchor", feedback: { latest_failure: { valid: false, validation_diagnostic: "failed_case_anchor" } },
          api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}` }));
      });
    }
    assert.match(prompts[0], /remaining_model_calls=unmetered/);
    // With changes:[] a legal final turn, each evolve run emits a single review prompt; the finite-budget run's prompt is the last one.
    assert.match(prompts.at(-1)!, /remaining_model_calls=3/);
    // Failed candidate source bytes are injected on propose reviews only; an evolve review carries the public diagnostic instead.
    assert.match(prompts[0], /failed_case_anchor/);
    assert.doesNotMatch(prompts[0], /failed_source_anchor/);
  } finally { server.close(); }
});

test("Frontier settle selects exact component versions for the next proposal", async () => {
  const root = mkdtempSync(join(tmpdir(), "frontier-domain-"));
  const components = new LayeredComponents(join(root, "harness", "components"));
  components.reflect("add", "memory", "chosen", "selected hypothesis");
  components.reflect("add", "memory", "omitted", "excluded hypothesis");
  components.reflect("add", "prompt", "guidance", "injected guidance");
  components.reflect("add", "orchestration", "policy", policy);
  let prompt = "";
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const payload = JSON.parse(body);
    prompt = JSON.stringify(payload);
    if (payload.stream !== true) { res.writeHead(400).end("stream required"); return; }
    res.setHeader("Content-Type", "text/event-stream");
    res.write('data: {"choices":[{"index":0,"delta":{"content":"{\\"edits\\":["}}]}\r\n\r\n');
    res.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: '{"find":"base","replace":"candidate"}]}' }, finish_reason: "stop" }], usage: { prompt_tokens: 10 } })}\n\ndata: [DONE]\n\n`);
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const port = (server.address() as { port: number }).port;
    const base = { root, task: "optimize", history: "", model: "scripted", api_base: `http://127.0.0.1:${port}`,
      max_tokens: 512, remaining_model_calls: 2 };
    const invoke = (payload: Record<string, unknown>) => new Promise<any>((done, fail) => {
      const child = spawn(process.execPath, ["--experimental-transform-types", resolve("integrations/frontier_engineering/runtime.ts")]);
      let stdout = "", stderr = "";
      child.stdout.setEncoding("utf8").on("data", chunk => stdout += chunk);
      child.stderr.setEncoding("utf8").on("data", chunk => stderr += chunk);
      child.on("error", fail);
      child.on("close", code => code === 0 ? done(JSON.parse(stdout)) : fail(Error(stderr)));
      child.stdin.end(JSON.stringify({ ...base, ...payload }));
    });
    const pass_result = { pass: 1, max_iterations: 2, executed: 1, new_states: 1,
      failures: 0, surprises: 0, completed: false, no_progress: false, facts: [] };
    const settled = await invoke({ op: "settle", feedback: { valid: true, score: 1 }, pass_result });
    assert.equal(settled.domain_policy.controls.editMode, "patch");
    assert.equal(settled.domain_policy.evolution.everyNUnits, 0);
    const proposed = await invoke({ op: "propose", code: "base", edit_mode: "patch" });
    assert.equal(proposed.code, "candidate");
    assert.match(prompt, /selected hypothesis/);
    assert.doesNotMatch(prompt, /excluded hypothesis/);
    assert.match(prompt, /latestAuthoritativeOutcome/, "next provider input must include shared continuity");
    assert.equal(proposed.shown.length, 4); // selected memory, prompt, orchestration and the default workflow's method_loop skill
    assert.ok(proposed.shown.includes("skill/method_loop"));
    assert.ok(existsSync(join(root, "harness", "events.jsonl")), "Serve host must persist shared kernel events");
    const events = readFileSync(join(root, "harness", "events.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.ok(events.some(event => event.kind === "unit_outcome" && event.provenance === "evaluator"));
    assert.ok(events.some(event => event.kind === "component_exposure" && event.payload.component.name === "chosen"));
    assert.ok(events.some(event => event.kind === "receipt" && event.actor === "task"
      && event.payload.component?.name === "guidance" && event.payload.intervention === true));
    assert.ok(existsSync(join(root, "harness", "continuity-state.json")));
    const beforeRefresh = readFileSync(join(root, "harness", "events.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    const scheduleBeforeRefresh = JSON.parse(readFileSync(join(root, "harness", "runtime-state.json"), "utf8")).reviewSchedule;
    components.reflect("revise", "orchestration", "policy", policy.replace('memory:["chosen"]', 'memory:["omitted"]'));
    const refreshed = await invoke({ op: "refresh_policy", feedback: { valid: true, score: 1 }, pass_result });
    assert.equal(refreshed.model_calls, 0);
    assert.deepEqual(refreshed.review_schedule, scheduleBeforeRefresh);
    const afterRefresh = readFileSync(join(root, "harness", "events.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    for (const kind of ["unit_outcome", "trial"]) assert.equal(afterRefresh.filter(event => event.kind === kind).length,
      beforeRefresh.filter(event => event.kind === kind).length);
    assert.equal(afterRefresh.filter(event => event.kind === "review" && event.payload.event?.kind === "unit_closed").length,
      beforeRefresh.filter(event => event.kind === "review" && event.payload.event?.kind === "unit_closed").length);
    const refreshedProposal = await invoke({ op: "propose", code: "base", edit_mode: "patch" });
    assert.equal(refreshedProposal.code, "candidate");
    assert.match(prompt, /excluded hypothesis/);
    assert.doesNotMatch(prompt, /selected hypothesis/);
    const trace = readFileSync(join(root, "harness", "model-trace.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.ok(trace.some(event => event.kind === "response_headers"));
    assert.ok(trace.some(event => event.kind === "response_first_byte"));
    assert.equal(trace.find(event => event.kind === "response").status, 200);
  } finally {
    server.close();
  }
});

test("Frontier batch publication feeds one shared scored trial and preserves failed batches", async () => {
  const root = mkdtempSync(join(tmpdir(), "frontier-shared-trial-"));
  const components = new LayeredComponents(join(root, "harness", "components"));
  components.reflect("add", "orchestration", "policy", policy);
  const changes = [
    [{ op: "add", kind: "memory", name: "discarded", body: "discard me", rationale: "candidate that must never publish when the batch fails", use_when: "never", expectation: "discarded memory absent from published components" },
      { op: "revise", kind: "orchestration", name: "policy", body: "// loop-policy-ts-v1\nexport const broken = true;" }],
    [{ op: "revise", kind: "orchestration", name: "policy", body: policy.replace('editMode:"patch"', 'editMode:"rewrite"'), rationale: "switch the loop to rewrite edit mode", use_when: "patch mode stalls on multi-region edits", expectation: "policy publishes with editMode rewrite and trial scores it" }],
  ];
  const server = createServer(async (req, res) => {
    for await (const _chunk of req) {}
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ changes: changes.shift() }) } }] }));
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const invoke = (payload: Record<string, unknown>) => new Promise<any>((done, fail) => {
      const child = spawn(process.execPath, ["--experimental-transform-types", resolve("integrations/frontier_engineering/runtime.ts")]);
      let stdout = "", stderr = "";
      child.stdout.on("data", chunk => stdout += chunk);
      child.stderr.on("data", chunk => stderr += chunk);
      child.on("error", fail);
      child.on("close", code => code === 0 ? done(JSON.parse(stdout)) : fail(Error(stderr)));
      child.stdin.end(JSON.stringify({ root, task: "test", history: "", model: "scripted", max_tokens: 1024,
        remaining_model_calls: 1, api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}`, ...payload }));
    });
    const pass = (number: number) => ({ pass: number, max_iterations: 4, executed: 1, new_states: 0,
      failures: 0, surprises: 0, completed: false, no_progress: true, facts: [] });
    const feedback = { valid: true, score: 1, best_score: 1 };
    await invoke({ op: "settle", feedback, pass_result: pass(1) });
    await assert.rejects(() => invoke({ op: "evolve", feedback, pass_result: pass(1) }));
    assert.equal(new LayeredComponents(join(root, "harness", "components")).current("memory", "discarded"), undefined);
    await invoke({ op: "evolve", feedback, pass_result: pass(1) });
    await invoke({ op: "settle", feedback: { ...feedback, score: 0.7 }, pass_result: pass(2) });
    await invoke({ op: "settle", feedback: { ...feedback, score: 0.8 }, pass_result: pass(3) });
    const events = readFileSync(join(root, "harness", "events.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    // Two publications: the seeded method prior (skill/method_loop) at unit 0, plus the accepted orchestration/policy.
    assert.equal(events.filter(event => event.kind === "publication").length, 2);
    assert.equal(events.filter(event => event.kind === "activation").length, 1);
    // Advisory trials record an exhausted window as inconclusive instead of rolling back the component,
    // so the revised orchestration/policy (editMode rewrite) stays active.
    assert.equal(new LayeredComponents(join(root, "harness", "components")).current("orchestration", "policy")?.body,
      policy.replace('editMode:"patch"', 'editMode:"rewrite"'));
  } finally { server.close(); }
});

test("Serve schedules event reviews from settled units and bounds continuation rounds", async () => {
  const root = mkdtempSync(join(tmpdir(), "serve-schedule-"));
  let reviewCalls = 0;
  let exhaustReview = false;
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const propose = JSON.parse(body).messages[0].content.includes("You are optimizing");
    if (!propose) reviewCalls++;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(propose ? { code: "candidate" }
      : exhaustReview ? { action: { op: "read_process_evidence", source: "process", offset: 0, limit: 1 } }
      : { changes: [], continue: true }) } }] }));
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  const child = spawn(process.execPath, ["--experimental-transform-types", resolve("integrations/frontier_engineering/runtime.ts"), "--serve"]);
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let stderr = "";
  child.stderr.on("data", chunk => stderr += chunk);
  const closed = new Promise<void>(done => child.on("close", () => done()));
  const invoke = async (payload: Record<string, unknown>) => {
    child.stdin.write(JSON.stringify({ root, task: "test", history: "", model: "scripted", max_tokens: 256,
      remaining_model_calls: 8, max_turns: 1, api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
      default_evolution: { mode: "on_events", everyNUnits: 0, onEvents: ["invalid", "no_progress"], maxRounds: 1 },
      ...payload }) + "\n");
    const line = await lines.next();
    assert.equal(line.done, false, stderr);
    const output = JSON.parse(line.value!);
    assert.equal(output.runtime_error, undefined);
    return output;
  };
  try {
    const scheduled: boolean[] = [];
    const matched: string[][] = [];
    for (let index = 0; index < 6; index++) {
      const valid = index !== 2, improved = [0, 1, 5].includes(index);
      const pass_result = { pass: index + 1, max_iterations: 5, executed: 1, new_states: Number(improved),
        failures: Number(!valid), surprises: 0, completed: false, no_progress: !improved, facts: [] };
      const settled = await invoke({ op: "settle", feedback: { valid, score: 1 }, pass_result, review_available: index < 5 });
      assert.ok(settled.review_schedule, "Core must return its scheduling decision");
      scheduled.push(settled.review_schedule.scheduled);
      matched.push(settled.review_schedule.matched_events);
      const repeated = await invoke({ op: "settle", feedback: { valid, score: 1 }, pass_result, review_available: index < 5 });
      assert.deepEqual(repeated.review_schedule, settled.review_schedule);
      if (settled.review_schedule.scheduled) {
        const reviewed = await invoke({ op: "evolve", feedback: { valid, score: 1 }, pass_result });
        assert.equal(reviewed.review_schedule.scheduled, false, "maxRounds=1 must stop an explicit continuation");
      }
      if (index < 5) await invoke({ op: "propose", code: "base" });
    }
    assert.deepEqual(scheduled, [false, false, true, false, true, false]);
    assert.deepEqual(matched[2], ["invalid"]);
    assert.deepEqual(matched[4], ["no_progress"]);
    assert.equal(reviewCalls, 2);
    const stopped = await invoke({ op: "settle", default_evolution: { mode: "in_task", everyNUnits: 1 },
      feedback: { valid: false }, pass_result: { pass: 7, executed: 1, failures: 1, no_progress: true, facts: [] } });
    assert.equal(stopped.review_schedule.scheduled, false);
    exhaustReview = true;
    const exhausted = await invoke({ op: "evolve", remaining_model_calls: 2 });
    assert.equal(exhausted.error, "action_exhausted");
    assert.equal(exhausted.review_schedule?.scheduled, false, "exhaustion must close the shared review schedule");
    assert.equal(JSON.parse(readFileSync(join(root, "harness", "runtime-state.json"), "utf8")).reviewSchedule.scheduled, false);
  } finally { child.stdin.end(); await closed; server.close(); }
});

test("Frontier precheck rejects a tool omitted from L5 use", async () => {
  const root = mkdtempSync(join(tmpdir(), "frontier-precheck-"));
  const components = new LayeredComponents(join(root, "harness", "components"));
  components.reflect("add", "tool", "guard", "def guard(args):\n    return {'ok': True}");
  components.reflect("add", "orchestration", "policy", `// loop-policy-ts-v1
import type {LoopEvent,LoopView,PolicyResult} from "@harness/orchestration";
export function initialState(){return null;}
export function reduce(_event:LoopEvent,_state:null,_view:LoopView):PolicyResult{return {state:null,policy:{use:{tools:{componentAllow:[]}},flow:{onSettle:"inherit"},controls:{precheckTools:["guard"]}}};}`);
  const invoke = (payload: Record<string, unknown>) => new Promise<any>((done, fail) => {
    const child = spawn(process.execPath, ["--experimental-transform-types", resolve("integrations/frontier_engineering/runtime.ts")]);
    let stdout = "", stderr = "";
    child.stdout.setEncoding("utf8").on("data", chunk => stdout += chunk);
    child.stderr.setEncoding("utf8").on("data", chunk => stderr += chunk);
    child.on("error", fail);
    child.on("close", code => code === 0 ? done(JSON.parse(stdout)) : fail(Error(stderr)));
    child.stdin.end(JSON.stringify({ root, task: "optimize", history: "", model: "scripted",
      api_base: "http://127.0.0.1:1", max_tokens: 128, ...payload }));
  });
  const pass_result = { pass: 1, max_iterations: 2, executed: 1, new_states: 1,
    failures: 0, surprises: 0, completed: false, no_progress: false, facts: [] };
  const settled = await invoke({ op: "settle", feedback: { valid: true, score: 1 }, pass_result });
  assert.deepEqual(settled.domain_policy.controls, {});
  const repeated = await invoke({ op: "settle", feedback: { valid: true, score: 1 }, pass_result });
  assert.deepEqual(repeated.domain_policy, settled.domain_policy);
  assert.equal(readFileSync(join(root, "harness", "model-trace.jsonl"), "utf8").includes("event already evaluated"), false);
  const prechecked = await invoke({ op: "precheck", code: "candidate", precheck_tools: ["guard"] });
  assert.match(prechecked.error, /precheck tool unavailable/);
  assert.match(readFileSync(join(root, "harness", "model-trace.jsonl"), "utf8"), /orchestration_error/);
  const store = new LayeredComponents(join(root, "harness", "components"));
  store.reflect("revise", "orchestration", "policy", `// loop-policy-ts-v1
import type {PolicyResult} from "@harness/orchestration";
export function initialState(){return null;}
export function reduce():PolicyResult{return {state:null,policy:{use:{tools:{componentAllow:["guard"]}},flow:{onSettle:"inherit"},guards:{preflightTools:["guard"]}}};}`);
  const guarded = await invoke({ op: "settle", feedback: { valid: true, score: 1 }, pass_result: { ...pass_result, pass: 2 } });
  assert.equal(guarded.domain_policy.guards?.preflightTools[0]?.name, "guard");
  const checked = await invoke({ op: "precheck", code: "candidate", process_request_id: "proposal-fixture" });
  assert.equal(checked.checks[0]?.name, "guard", "policy guards must run without domain precheck controls");
  assert.equal(checked.checks[0]?.hash, store.current("tool", "guard")?.hash);
  const events = readFileSync(join(root, "harness", "events.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  const invocation = events.find(event => event.kind === "bound_use" && event.payload.component?.name === "guard");
  assert.ok(invocation?.requestId);
  assert.equal(checked.precheck_request_id, invocation.requestId);
  assert.equal(invocation.payload.proposalRequestId, "proposal-fixture");
  assert.equal(checked.checks[0].requestId, invocation.requestId);
  const receipt = events.find(event => event.kind === "receipt" && event.payload.component?.name === "guard");
  assert.equal(receipt?.payload.intervention, false, "bound_use is the single execution-count source");
  assert.equal(receipt?.payload.changed_action, Boolean(checked.error));
  assert.equal(invocation.payload.ok, !String(checked.error).includes("spawnSync"));
  await invoke({ op: "settle", feedback: { valid: false, validation_diagnostic: "fixture failure", precheck_checks: checked.checks,
    process_request_id: "proposal-fixture", precheck_request_id: checked.precheck_request_id }, pass_result: { ...pass_result, pass: 3, failures: 1 } });
  const settledEvents = readFileSync(join(root, "harness", "events.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  const outcome = settledEvents.find(event => event.kind === "unit_outcome" && event.unitId === 3);
  assert.deepEqual(outcome.payload.checks, checked.checks);
  assert.equal(outcome.payload.domainFacts.proposalRequestId, "proposal-fixture");
  assert.equal(outcome.payload.domainFacts.precheckRequestId, checked.precheck_request_id);
  assert.equal(outcome.payload.failureSignature, "fixture failure");
});

for (const kind of ["skill", "memory"] as const) test(`Serve keeps a repeatedly used ${kind} active with exact lifecycle events`, async () => {
  const root = mkdtempSync(join(tmpdir(), "frontier-on-demand-"));
  const components = new LayeredComponents(join(root, "harness", "components"));
  const item = components.reflect("add", kind, "helper", "Apply the fixture method.", "Fixture method");
  let calls = 0;
  const action = kind === "skill" ? { op: "run_skill", name: "helper", input: "check" } : { op: "read_component", kind, name: "helper" };
  const server = createServer(async (req, res) => {
    for await (const _chunk of req) {}
    const phase = calls++ % (kind === "skill" ? 3 : 2);
    const content = phase === 0 ? JSON.stringify({ action }) : phase === 1 && kind === "skill" ? "usable method result" : '{"code":"candidate"}';
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ choices: [{ message: { content } }] }));
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  const invoke = (payload: Record<string, unknown>) => new Promise<any>((done, fail) => {
    const child = spawn(process.execPath, ["--experimental-transform-types", resolve("integrations/frontier_engineering/runtime.ts")]);
    let stdout = "", stderr = "";
    child.stdout.on("data", chunk => stdout += chunk);
    child.stderr.on("data", chunk => stderr += chunk);
    child.on("error", fail);
    child.on("close", code => code === 0 ? done(JSON.parse(stdout)) : fail(Error(stderr)));
    child.stdin.end(JSON.stringify({ root, task: "test", history: "", model: "scripted", max_tokens: 256,
      max_turns: 2, remaining_model_calls: 3, api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}`, ...payload }));
  });
  try {
    for (let pass = 1; pass <= 3; pass++) {
      await invoke({ op: "propose", code: "base" });
      await invoke({ op: "settle", feedback: { valid: true, score: 1 }, pass_result: { pass, max_iterations: 4,
        executed: 1, new_states: 1, failures: 0, surprises: 0, completed: false, no_progress: false, facts: [] } });
    }
    assert.notEqual(new LayeredComponents(components.root).current(kind, "helper")?.status, "dormant");
    const events = readFileSync(join(root, "harness", "events.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    const uses = events.filter(event => event.kind === (kind === "skill" ? "bound_use" : "component_read") && event.payload.component.hash === item.hash);
    assert.equal(uses.length, 3);
  } finally { server.close(); }
});

for (const offered of [true, false]) test(`Frontier evolve consult obeys L5 offer=${offered}`, async () => {
  const root = mkdtempSync(join(tmpdir(), "frontier-offer-"));
  const components = new LayeredComponents(join(root, "harness", "components"));
  components.reflect("add", "subagent", "reviewer", "Review public evidence only.");
  components.reflect("add", "orchestration", "policy", `// loop-policy-ts-v1
import type {PolicyResult} from "@harness/orchestration";
export function initialState(){return null;}
export function reduce():PolicyResult{return {state:null,policy:{use:${offered ? "{}" : '{subagent:{offer:[]}}'},flow:{onSettle:"inherit"}}};}`);
  let calls = 0;
  const server = createServer(async (req,res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    calls++;
    const input = JSON.parse(body);
    const content = calls === 1 ? '{"action":{"op":"consult","name":"reviewer","question":"Check evidence"}}'
      : input.messages[0].content === "Review public evidence only." ? "reviewed" : '{"changes":[]}';
    res.setHeader("Content-Type","application/json");
    res.end(JSON.stringify({choices:[{message:{content}}]}));
  });
  await new Promise<void>(done=>server.listen(0,"127.0.0.1",done));
  try {
    const base = {root,task:"test",history:"",model:"scripted",max_tokens:256,max_turns:3,
      remaining_model_calls:4,api_base:`http://127.0.0.1:${(server.address() as {port:number}).port}`,
      feedback:{valid:true,score:1},pass_result:{pass:1,max_iterations:2,executed:1,new_states:1,
        failures:0,surprises:0,completed:false,no_progress:false,facts:[]}};
    const invoke = (op:string) => new Promise<any>((done,fail)=>{
      const child=spawn(process.execPath,["--experimental-transform-types",resolve("integrations/frontier_engineering/runtime.ts")]);
      let stdout="",stderr="";
      child.stdout.on("data",chunk=>stdout+=chunk);child.stderr.on("data",chunk=>stderr+=chunk);
      child.on("error",fail);child.on("close",code=>code===0?done(JSON.parse(stdout)):fail(Error(stderr)));
      child.stdin.end(JSON.stringify({...base,op}));
    });
    await invoke("settle");
    const evolved=await invoke("evolve");
    assert.equal(calls,offered?3:2);
    assert.equal(evolved.used.some((name:string)=>name.startsWith("subagent/reviewer@")),offered);
    if(!offered) assert.match(JSON.stringify(evolved.receipts),/not offered by the active policy/);
    else {
      const events = readFileSync(join(root, "harness", "events.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
      const use = events.find(event => event.kind === "bound_use" && event.payload.component.name === "reviewer");
      assert.equal(use?.payload.component.hash, components.current("subagent", "reviewer")?.hash);
    }
  } finally {server.close();}
});

test("Executable L5 policy inherits workspace checker unless precheckTools is explicitly set", async () => {
  const root = mkdtempSync(join(tmpdir(), "frontier-inherit-checker-"));
  const components = new LayeredComponents(join(root, "harness", "components"));
  const gate = new EvolutionGate(components, { allowedLayers: ["L4"], allowedCarriers: ["tool"] });
  const [{ item: guard }] = await gate.applyChanges([{ op: "add", kind: "tool", name: "guard",
    body: 'def guard(args):\n    return {"ok": True}', summary: "Guard checker", layer: "L4", role: "checker",
    rationale: "workspace checker must be inspectable through the gate", use_when: "precheck needs a checker", expectation: "guard tool registered as L4 checker" }]);
  components.reflect("add", "orchestration", "policy", `// loop-policy-ts-v1
import type {PolicyResult} from "@harness/orchestration";
export function initialState(){return null;}
export function reduce():PolicyResult{return {state:null,policy:{use:{},flow:{onSettle:"inherit"}}};}`);
  const invoke = (payload: Record<string, unknown>) => new Promise<any>((done, fail) => {
    const child = spawn(process.execPath, ["--experimental-transform-types", resolve("integrations/frontier_engineering/runtime.ts")]);
    let stdout = "", stderr = "";
    child.stdout.setEncoding("utf8").on("data", chunk => stdout += chunk);
    child.stderr.setEncoding("utf8").on("data", chunk => stderr += chunk);
    child.on("error", fail);
    child.on("close", code => code === 0 ? done(JSON.parse(stdout)) : fail(Error(stderr)));
    child.stdin.end(JSON.stringify({ root, task: "optimize", history: "", model: "scripted",
      api_base: "http://127.0.0.1:1", max_tokens: 128, python_workspace: true, ...payload }));
  });
  const pass_result = { pass: 1, max_iterations: 2, executed: 1, new_states: 1,
    failures: 0, surprises: 0, completed: false, no_progress: false, facts: [] };
  const settled = await invoke({ op: "settle", feedback: { valid: true, score: 1 }, pass_result });
  assert.equal(settled.domain_policy.source, "policy");
  const inherited = await invoke({ op: "precheck", code: "candidate" });
  assert.equal(inherited.checks[0]?.name, "guard");
  assert.equal(inherited.checks[0]?.hash, guard.hash);

  const store = new LayeredComponents(join(root, "harness", "components"));
  store.reflect("revise", "orchestration", "policy", `// loop-policy-ts-v1
import type {PolicyResult} from "@harness/orchestration";
export function initialState(){return null;}
export function reduce():PolicyResult{return {state:null,policy:{use:{},flow:{onSettle:"inherit"},controls:{precheckTools:[]}}};}`);
  await invoke({ op: "settle", feedback: { valid: true, score: 1 }, pass_result: { ...pass_result, pass: 2 } });
  const disabled = await invoke({ op: "precheck", code: "candidate" });
  assert.deepEqual(disabled.checks, []);
  assert.equal(disabled.error, "");
});

test("Default events review exponentially backs off on stalled no_progress, rejects unverified TASK COMPLETE, and keeps advisory plateau orchestration in prompts", async () => {
  const root = mkdtempSync(join(tmpdir(), "serve-roi-backoff-"));
  const prompts: string[] = [];
  let reviewCalls = 0;
  let rejectedAttempt = false;
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const payload = JSON.parse(body);
    const propose = payload.messages[0].content.includes("You are optimizing");
    if (propose) prompts.push(payload.messages.at(-1).content);
    else reviewCalls++;
    const content = propose
      ? JSON.stringify({ code: "candidate" })
      : reviewCalls === 1
        ? JSON.stringify({ changes: [{ op: "add", kind: "orchestration", name: "current", layer: "L5",
            body: JSON.stringify({ goal: "local optimum hypothesis at 0.6 — switch exploration strategy", max_iterations: 1, max_actions_per_pass: 2 }),
            summary: "Reframe plateau hypothesis", rationale: "stalled no_progress plateau needs a rival explanation", use_when: "no_progress stalls across passes", expectation: "orchestration proposes alternate exploration route" }] })
        : JSON.stringify({ changes: [] });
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
    child.stdin.write(JSON.stringify({ root, task: "optimize", history: "", model: "scripted", max_tokens: 256,
      remaining_model_calls: 20, max_turns: 1, api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
      default_evolution: { mode: "on_events", everyNUnits: 0, onEvents: ["invalid", "no_progress"], maxRounds: 1 },
      ...payload }) + "\n");
    const line = await lines.next();
    assert.equal(line.done, false, stderr);
    const output = JSON.parse(line.value!);
    if (!payload.expectError) assert.equal(output.runtime_error, undefined);
    return output;
  };
  try {
    const scheduledPasses: number[] = [];
    for (let pass = 1; pass <= 15; pass++) {
      const improved = pass === 1;
      const pass_result = { pass, max_iterations: 20, executed: 1, new_states: Number(improved),
        failures: 0, surprises: 0, completed: false, no_progress: !improved, facts: [] };
      const settled = await invoke({ op: "settle", feedback: { valid: true, score: 0.6, best_score: 0.6 }, pass_result, review_available: true });
      assert.notEqual(settled.settlement?.decision?.reason, "max_iterations", "legacy max_iterations:1 must not brake host budget");
      if (settled.review_schedule.scheduled) {
        scheduledPasses.push(pass);
        await invoke({ op: "evolve", feedback: { valid: true, score: 0.6, best_score: 0.6 }, pass_result });
      }
      await invoke({ op: "propose", code: "base" });
    }
    // Exponential backoff on stalled no_progress: fires at 3 (+2 from 0), 7 (+4), 15 (+8) => 3 scheduled windows.
    // changes:[] is a legal final review turn, so each scheduled window consumes exactly one review call.
    assert.deepEqual(scheduledPasses, [3, 7, 15]);
    assert.equal(reviewCalls, 3);
    // After 2-pass inconclusive trial (passes 4 & 5): advisory trials record the verdict without demotion,
    // so the plateau legacy orchestration stays active and its FOCUS line remains in propose prompts.
    assert.match(prompts[3], /local optimum hypothesis at 0\.6/);
    assert.match(prompts.at(-1)!, /local optimum hypothesis at 0\.6/);
    // Verify objective completion gate via EvolutionGate when target_score is not met vs met.
    const gateStore = new LayeredComponents(join(root, "harness", "components"));
    const rejectServer = createServer(async (_req, res) => {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({
        changes: [{ op: "add", kind: "orchestration", name: "fake_done", layer: "L5",
          body: JSON.stringify({ goal: "TASK COMPLETE, score 0.6 is maximum. No new candidates needed." }),
          summary: "Claim premature completion", rationale: "probe the objective completion gate", use_when: "target_score not yet met", expectation: "gate rejects unverified TASK COMPLETE" }],
      }) } }] }));
    });
    await new Promise<void>(done => rejectServer.listen(0, "127.0.0.1", done));
    try {
      const rejected = await invoke({
        op: "evolve", expectError: true,
        api_base: `http://127.0.0.1:${(rejectServer.address() as { port: number }).port}`,
        feedback: { valid: true, score: 0.6, best_score: 0.6 }, target_score: 1.0,
        pass_result: { pass: 16, max_iterations: 20, executed: 1, new_states: 0, failures: 0, surprises: 0, completed: false, no_progress: true, facts: [] },
      });
      rejectedAttempt = Boolean(rejected.runtime_error && /local optimum hypothesis/.test(rejected.runtime_error));
      assert.equal(rejectedAttempt, true, JSON.stringify(rejected));
      assert.equal(gateStore.current("orchestration", "fake_done"), undefined);
      const allowed = await invoke({
        op: "evolve",
        api_base: `http://127.0.0.1:${(rejectServer.address() as { port: number }).port}`,
        feedback: { valid: true, score: 1.0, best_score: 1.0 }, target_score: 1.0,
        pass_result: { pass: 17, max_iterations: 20, executed: 1, new_states: 1, failures: 0, surprises: 0, completed: false, no_progress: false, facts: [] },
      });
      assert.equal(allowed.applied[0]?.name, "fake_done");
    } finally { rejectServer.close(); }
  } finally {
    child.stdin.end();
    await closed;
    server.close();
  }
});

test("Evolve surfaces usage counts, blocks blind revision of unexercised skills, and rejects broken checker contracts at publish time", async () => {
  const root = mkdtempSync(join(tmpdir(), "serve-usage-closed-loop-"));
  const components = new LayeredComponents(join(root, "harness", "components"));
  const skill = components.reflect("add", "skill", "playbook", "Unused step 1", "Unused playbook", undefined, undefined, { layer: "L3" });
  const seenPrompts: string[] = [];
  let mode: "bad_revise" | "bad_checker_key" | "bad_checker_ret" | "good_checker" = "bad_revise";
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const payload = JSON.parse(body);
    const propose = payload.messages[0].content.includes("You are optimizing");
    if (!propose) seenPrompts.push(payload.messages.at(-1).content);
    const content = propose
      ? JSON.stringify({ code: "candidate" })
      : mode === "bad_revise"
        ? JSON.stringify({ changes: [{ op: "revise", kind: "skill", name: "playbook", body: "Blind v2", summary: "Still unused", layer: "L3", rationale: "tighten playbook wording", use_when: "unused playbook revision trial", expectation: "revise is blocked before exercise" }] })
        : mode === "bad_checker_key"
          ? JSON.stringify({ changes: [{ op: "add", kind: "tool", name: "lint_source", layer: "L1", role: "preflight",
              body: "def lint_source(args):\n    src = args.get('source', '')\n    return {'ok': len(src) > 0}", summary: "Bad key", rationale: "preflight catches empty sources", use_when: "before each submission", expectation: "lint_source blocks empty source" }] })
          : mode === "bad_checker_ret"
            ? JSON.stringify({ changes: [{ op: "add", kind: "tool", name: "lint_bool", layer: "L1", role: "checker",
                body: "def lint_bool(args):\n    return len(args.get('code', '')) > 0", summary: "Bad return", rationale: "checker contract probe", use_when: "before each submission", expectation: "lint_bool rejects non-contract returns" }] })
            : JSON.stringify({ changes: [{ op: "add", kind: "tool", name: "lint_code", layer: "L1", role: "preflight",
                body: "def lint_code(args):\n    return {'ok': len(args.get('code', '')) > 0}", summary: "Valid preflight", rationale: "reject empty submissions before scoring", use_when: "before each submission", expectation: "lint_code blocks empty code" }] });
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
    child.stdin.write(JSON.stringify({ root, task: "optimize", history: "", model: "scripted", max_tokens: 256,
      remaining_model_calls: 20, max_turns: 1, api_base: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
      ...payload }) + "\n");
    const line = await lines.next();
    assert.equal(line.done, false, stderr);
    return JSON.parse(line.value!);
  };
  try {
    await invoke({ op: "propose", code: "base" });
    await invoke({ op: "settle", feedback: { valid: true, score: 0.5 }, pass_result: { pass: 1, max_iterations: 5, executed: 1, new_states: 1, failures: 0, surprises: 0, completed: false, no_progress: false, facts: [] } });

    mode = "bad_revise";
    const blockedRevise = await invoke({ op: "evolve", enforce_usage_for_revise: "always", feedback: { valid: true, score: 0.5 } });
    assert.match(seenPrompts[0], /\[L3 skill\/playbook@v1; role=-; when=-; cue=-; uses=0; shown=1; trial_status=none; status=active\]/);
    assert.match(String(blockedRevise.runtime_error), /cannot revise unexercised skill\/playbook/);
    assert.equal(new LayeredComponents(components.root).current("skill", "playbook")?.hash, skill.hash);

    mode = "bad_checker_key";
    const blockedKey = await invoke({ op: "evolve", feedback: { valid: true, score: 0.5 } });
    assert.match(String(blockedKey.runtime_error), /without reading 'code'/);
    assert.equal(new LayeredComponents(components.root).current("tool", "lint_source"), undefined);

    mode = "bad_checker_ret";
    const blockedRet = await invoke({ op: "evolve", feedback: { valid: true, score: 0.5 } });
    // lint_bool is declared role="checker" and returns a bare bool, so it is still refused and the
    // subject of this assertion is unchanged; only the key named in the refusal follows the role.
    // runRole validates `done` for a checker and the reflect_component description states
    // "checker-> {'done': bool}", so demanding 'ok' named a key the host never reads here (P-7).
    assert.match(String(blockedRet.runtime_error), /containing boolean 'done'/);
    assert.equal(new LayeredComponents(components.root).current("tool", "lint_bool"), undefined);

    mode = "good_checker";
    const ok = await invoke({ op: "evolve", feedback: { valid: true, score: 0.5 } });
    assert.equal(ok.runtime_error, undefined);
    assert.equal(ok.applied[0]?.name, "lint_code");
    assert.equal(new LayeredComponents(components.root).current("tool", "lint_code")?._host?.auto_scope?.role, "preflight");
  } finally {
    child.stdin.end();
    await closed;
    server.close();
  }
});
