import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { LayeredComponents } from "../packages/cognitive-harness/src/arc_layered_components.ts";

const policy = `// loop-policy-ts-v1
import type {LoopEvent,LoopView,PolicyResult} from "@harness/orchestration";
export function initialState(){return null;}
export function reduce(_event:LoopEvent,_state:null,_view:LoopView):PolicyResult{return {state:null,policy:{use:{memory:["chosen"]},flow:{onSettle:"inherit"},evolution:{everyNUnits:0},controls:{editMode:"patch"},stage:{name:"VERIFY",directive:String(_view.domainFacts?.metrics && JSON.stringify(_view.domainFacts.metrics))}}};}`;

test("Frontier settle selects exact component versions for the next proposal", async () => {
  const root = mkdtempSync(join(tmpdir(), "frontier-domain-"));
  const components = new LayeredComponents(join(root, "harness", "components"));
  components.reflect("add", "memory", "chosen", "selected hypothesis");
  components.reflect("add", "memory", "omitted", "excluded hypothesis");
  components.reflect("add", "orchestration", "policy", policy);
  let prompt = "";
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    prompt = JSON.stringify(JSON.parse(body));
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ choices: [{ message: { content: '{"edits":[{"find":"base","replace":"candidate"}]}' } }] }));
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
    const feedback = { valid: true, score: 1, metrics: { observed: 17 } };
    const preview = await invoke({ op: "test_policy", policy_body: policy, feedback, pass_result });
    assert.equal(preview.effective.stage.directive, '{"observed":17}');
    assert.equal(existsSync(join(root, "harness", "domain-policy-state.json")), false);
    const settled = await invoke({ op: "settle", feedback, pass_result });
    assert.deepEqual(settled.domain_policy.stage, preview.effective.stage);
    assert.equal(settled.domain_policy.controls.editMode, "patch");
    assert.equal(settled.domain_policy.evolution.everyNUnits, 0);
    const proposed = await invoke({ op: "propose", code: "base", edit_mode: "patch" });
    assert.equal(proposed.code, "candidate");
    assert.match(prompt, /selected hypothesis/);
    assert.match(prompt, /Current phase: VERIFY/);
    assert.doesNotMatch(prompt, /excluded hypothesis/);
    assert.deepEqual(proposed.component_usage.find((item: any) => item.ref.name === "omitted").uses, []);
    assert.equal(proposed.component_usage.find((item: any) => item.ref.name === "omitted").selected, false);
    assert.equal(proposed.orchestration.source.hash, settled.domain_policy.ref.hash);
    assert.equal(proposed.orchestration.stage.name, "VERIFY");
    assert.equal(proposed.shown.length, 2); // selected memory and orchestration
  } finally {
    server.close();
  }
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
  } finally {server.close();}
});
