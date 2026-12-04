import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { LayeredComponents } from "../packages/cognitive-harness/src/arc_layered_components.ts";

const pass = (index: number) => ({ pass: index, max_iterations: 3, executed: 1, new_states: 1,
  failures: 0, surprises: 0, completed: false, no_progress: false, facts: [] });

function invoke(root: string, payload: Record<string, unknown>): Promise<any> {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, ["--experimental-transform-types", resolve("integrations/frontier_engineering/runtime.ts")]);
    let stdout = "", stderr = "";
    child.stdout.setEncoding("utf8").on("data", value => stdout += value);
    child.stderr.setEncoding("utf8").on("data", value => stderr += value);
    child.on("error", fail);
    child.on("close", code => code === 0 ? done(JSON.parse(stdout)) : fail(Error(stderr)));
    child.stdin.end(JSON.stringify({ root, task: "improve a public candidate", history: "",
      model: "scripted", api_base: "http://127.0.0.1:1", max_tokens: 1024, ...payload }));
  });
}

test("checker receipts survive repair and select the next stage; repeated checks do not execute twice",
  { skip: process.platform !== "linux" }, async () => {
    const root = mkdtempSync(join(tmpdir(), "frontier-pipeline-"));
    const components = new LayeredComponents(join(root, "harness", "components"));
    const guard = components.reflect("add", "tool", "guard",
      "import math\nLIMIT = 1\ndef guard(args):\n    ok = math.sqrt(float(args['code'])) > LIMIT\n    return {'ok': ok, 'error': 'increase the public value' if not ok else ''}");
    const body = `// loop-policy-ts-v1
import type {LoopView,PolicyResult} from "@harness/orchestration";
export function initialState(){return null;}
export function reduce(_e:unknown,s:null,v:LoopView):PolicyResult{
 const r=v.outputs["precheck/guard"] as {status?:string}|undefined;
 return {state:s,policy:{use:{},flow:{onSettle:"inherit"},
 stage:{name:r?.status==="passed"?"EXPLOIT":"VERIFY",directive:"use observed checks"},
 pipeline:{precheck:{tools:["guard"]}}}};
}`;
    components.reflect("add", "orchestration", "pipeline", body);
    const settled = await invoke(root, { op: "settle", pass_result: pass(1), feedback: { valid: true, score: 1 } });
    assert.equal(settled.domain_policy.stage.name, "VERIFY");
    const checking = { op: "precheck", unit_id: 2, precheck_refs: settled.domain_policy.pipeline.precheck.tools, code: "1" };
    const first = await invoke(root, checking);
    assert.equal(first.repairable, true, first.error);
    assert.match(first.error, /increase the public value/);
    assert.deepEqual(await invoke(root, checking), first);
    const repaired = await invoke(root, { ...checking, code: "4" });
    assert.equal(repaired.error, "");
    assert.equal(repaired.outputs["precheck/guard"].ref.hash, guard.hash);
    assert.equal(repaired.outputs["precheck/guard"].firstCheck.status, "rejected");
    const next = await invoke(root, { op: "settle", pass_result: pass(2), feedback: { valid: true, score: 4 },
      prior_outputs: repaired.outputs });
    assert.equal(next.domain_policy.stage.name, "EXPLOIT");
    const events = readFileSync(join(root, "harness", "model-trace.jsonl"), "utf8").split("\n").filter(Boolean).map(JSON.parse);
    assert.equal(events.filter(e => e.kind === "orchestration.precheck" && !e.replayed).length, 2);
    components.reflect("revise", "tool", "guard", "def guard(args):\n    return {'ok': True}");
    const stale = await invoke(root, { ...checking, code: "9" });
    assert.match(stale.error, /unavailable/);
    assert.equal(stale.repairable, false);
  });

test("invalid domain controls never commit reducer state", async () => {
  const root = mkdtempSync(join(tmpdir(), "frontier-invalid-"));
  const components = new LayeredComponents(join(root, "harness", "components"));
  components.reflect("add", "orchestration", "bad", `// loop-policy-ts-v1
import type {PolicyResult} from "@harness/orchestration";
export function initialState(){return null;}
export function reduce():PolicyResult{return {state:null,policy:{use:{},flow:{onSettle:"inherit"},controls:{editMode:"bad"}}};}`);
  const settled = await invoke(root, { op: "settle", pass_result: pass(1), feedback: { valid: true } });
  assert.deepEqual(settled.domain_policy.controls, {});
  assert.equal(existsSync(join(root, "harness", "domain-policy-state.json")), false);
});

test("author test_tool runs in isolation without publishing", { skip: process.platform !== "linux" }, async () => {
  const root = mkdtempSync(join(tmpdir(), "frontier-author-"));
  let calls = 0;
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const input = JSON.parse(raw);
    calls++;
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(calls === 1
      ? { action: { op: "test_tool", name: "count", body: "import math\nOFFSET = 1\ndef count(args):\n    return math.isqrt(args['n']) + OFFSET", args: { n: 4 } } }
      : { changes: [] }) } }] }));
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const result = await invoke(root, { op: "evolve", api_base: `http://127.0.0.1:${(server.address() as any).port}`,
      remaining_model_calls: 2, max_turns: 2, pass_result: pass(1), feedback: { valid: true } });
    assert.equal(result.receipts[0].receipt.value, 3);
    assert.equal(new LayeredComponents(join(root, "harness", "components")).list("tool").length, 0);
  } finally { server.close(); }
});

test("preparation and same-model consult feed the parent once and the next reducer",
  { skip: process.platform !== "linux" }, async () => {
    const root = mkdtempSync(join(tmpdir(), "frontier-preparation-"));
    const components = new LayeredComponents(join(root, "harness", "components"));
    components.reflect("add", "tool", "prepare", "def prepare(args):\n    return {'observed': len(args['code'])}");
    components.reflect("add", "skill", "measure", "tool:prepare\nMeasure the public parent.", "Measure public parent");
    components.reflect("add", "subagent", "reviewer", "Review only the supplied public evidence.");
    components.reflect("add", "orchestration", "pipeline", `// loop-policy-ts-v1
import type {LoopView,PolicyResult} from "@harness/orchestration";
export function initialState(){return null;}
export function reduce(_e:unknown,s:null,v:LoopView):PolicyResult{return {state:s,policy:{
 use:{},flow:{onSettle:"inherit"},controls:{allowConsult:true},
 stage:{name:v.outputs["subagent/reviewer"]?"EXPLOIT":"VERIFY",directive:"compare public evidence"},
 pipeline:{beforeUnit:[{kind:"skill",name:"measure"}],consult:{name:"reviewer",question:"Suggest one follow-up"}}}};}`);
    const requests: any[] = [];
    const server = createServer(async (req, res) => {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const input = JSON.parse(raw);
      requests.push(input);
      const child = input.messages[0].content === "Review only the supplied public evidence.";
      res.end(JSON.stringify({ choices: [{ message: { content: child ? "try value 4" : '{"code":"4"}' } }] }));
    });
    await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
    try {
      await invoke(root, { op: "settle", pass_result: pass(1), feedback: { valid: true, score: 1 } });
      const base = { op: "propose", unit_id: 2, code: "1", remaining_model_calls: 2,
        api_base: `http://127.0.0.1:${(server.address() as any).port}` };
      const first = await invoke(root, base);
      assert.equal(first.model_calls, 2);
      assert.equal(requests.length, 2);
      assert.match(JSON.stringify(requests[1]), /try value 4/);
      assert.match(JSON.stringify(requests[1]), /observed/);
      assert.equal(first.pipeline_outputs["skill/measure"].status, "ok");
      assert.ok(first.used.includes("skill/measure@v1"));
      assert.ok(first.used.includes("tool/prepare@v1"));
      assert.ok(first.used.includes("subagent/reviewer@v1"));
      assert.equal(first.orchestration.stage.name, "VERIFY");
      assert.equal(first.orchestration.source.kind, "orchestration");
      assert.ok(first.orchestration.next_action.code_hash);
      assert.deepEqual(first.component_usage.find((item: any) => item.ref.name === "reviewer").uses, ["consult_parent_received"]);
      assert.equal(requests[0].model, requests[1].model);
      await invoke(root, { ...base, remaining_model_calls: 1 });
      assert.equal(requests.length, 3); // Parent retry reuses preparation and consult.
      const next = await invoke(root, { op: "settle", pass_result: pass(2), feedback: { valid: true, score: 4 },
        prior_outputs: first.pipeline_outputs });
      assert.equal(next.domain_policy.stage.name, "EXPLOIT");
      const low = await invoke(root, { ...base, unit_id: 3, remaining_model_calls: 1, allow_consult: false });
      assert.equal(low.model_calls, 1);
      assert.equal(requests.length, 4);
      assert.equal(low.pipeline_outputs["subagent/reviewer"].status, "skipped");
    } finally { server.close(); }
  });

test("evolve uses a stable short prefix, retains current actions, and retires settled reasoning", async () => {
  const root = mkdtempSync(join(tmpdir(), "frontier-context-"));
  const requests: any[] = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    requests.push(JSON.parse(raw));
    const index = requests.length;
    const output = index === 1 ? { action: { op: "read_context", name: "guide/orchestration" } }
      : index === 3 ? { action: { op: "read_context", name: "task/Technical.md" } }
      : { changes: [], decision: "retain the open hypothesis" };
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(output),
      ...(index === 1 ? { reasoning_content: "CURRENT_REVIEW_REASONING" } : {}) } }] }));
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const base = { op: "evolve", api_base: `http://127.0.0.1:${(server.address() as any).port}`,
      task: "Compact interface and constraints", context_sources: { "task/Technical.md": "FULL_TECHNICAL_DETAIL" },
      history_format: "compact-v1", history: '{"iter":1,"metrics":{"unique_measure":441}}',
      remaining_model_calls: 2, max_turns: 2 };
    const feedback = { valid: true, score: 1, metrics: { unique_measure: 441 } };
    await invoke(root, { ...base, feedback, pass_result: pass(1) });
    assert.ok(requests[0].messages[0].content.length <= 3000);
    assert.doesNotMatch(requests[0].messages[0].content, /Use internal thinking/);
    assert.match(JSON.stringify(requests[1].messages), /CURRENT_REVIEW_REASONING/);
    assert.match(JSON.stringify(requests[1].messages), /PipelineHooks/);
    const firstState = JSON.parse(readFileSync(join(root, "harness/runtime-state.json"), "utf8"));
    assert.deepEqual(firstState.histories.evolve, []);
    const components = new LayeredComponents(join(root, "harness/components"));
    components.reflect("add", "prompt", "hint", "AUTHOR_GUIDANCE");
    await invoke(root, { ...base, feedback: { ...feedback, valid: false, validation_diagnostic: "new counterexample" },
      pass_result: { ...pass(2), failures: 1, no_progress: true } });
    assert.deepEqual(requests[2].messages.slice(0, 2), requests[0].messages.slice(0, 2));
    assert.doesNotMatch(JSON.stringify(requests[2].messages), /CURRENT_REVIEW_REASONING/);
    assert.match(requests[2].messages.at(-1).content, /AUTHOR_GUIDANCE/);
    assert.match(requests[2].messages.at(-1).content, /new counterexample/);
    assert.equal(JSON.stringify(requests[2].messages).match(/unique_measure/g)?.length, 1);
    assert.match(JSON.stringify(requests[3].messages), /FULL_TECHNICAL_DETAIL/);
    assert.equal(requests.length, 4);
  } finally { server.close(); }
});

test("continued evolve retains action receipts until settlement or a new pass", async () => {
  const root = mkdtempSync(join(tmpdir(), "frontier-continued-context-"));
  const requests: any[] = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    requests.push(JSON.parse(raw));
    const index = requests.length;
    const output = index === 1 ? { action: { op: "test_policy", body: `// loop-policy-ts-v1
import type {PolicyResult} from "@harness/orchestration";
export function initialState(){return null;}
export function reduce():PolicyResult{return {state:null,policy:{use:{},flow:{onSettle:"inherit"}}};}` } }
      : index === 2 || index === 5 ? { changes: [{ op: index === 2 ? "add" : "revise",
          kind: "memory", name: "evidence", body: `version ${index}` }], continue: true }
      : index === 4 ? { code: "next candidate" }
      : { changes: [], continue: true, decision: "EVALUATE_NEXT_CANDIDATE" };
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(output),
      ...(index === 1 ? { reasoning_content: "UNFINISHED_REVIEW_REASONING" } : {}) } }] }));
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const base = { op: "evolve", api_base: `http://127.0.0.1:${(server.address() as any).port}`,
      context_sources: { "task/detail": "CURRENT_ACTION_RECEIPT" },
      remaining_model_calls: 3, max_turns: 2, feedback: { valid: true }, pass_result: pass(1) };
    const continued = await invoke(root, base);
    assert.equal(continued.continue_evolution, true);
    assert.ok(JSON.parse(readFileSync(join(root, "harness/runtime-state.json"), "utf8")).histories.evolve.length > 0);
    const empty = await invoke(root, base);
    assert.equal(empty.continue_evolution, false);
    assert.match(JSON.stringify(requests[2].messages), /effective/);
    assert.match(JSON.stringify(requests[2].messages), /UNFINISHED_REVIEW_REASONING/);
    assert.deepEqual(JSON.parse(readFileSync(join(root, "harness/runtime-state.json"), "utf8")).histories.evolve, []);
    await invoke(root, { ...base, op: "propose", code: "initial" });
    assert.match(JSON.stringify(requests[3].messages), /EVALUATE_NEXT_CANDIDATE/);
    assert.doesNotMatch(JSON.stringify(requests[3].messages), /CURRENT_ACTION_RECEIPT|UNFINISHED_REVIEW_REASONING/);
    const capped = await invoke(root, { ...base, pass_result: pass(2), allow_evolution_continue: false });
    assert.equal(capped.continue_evolution, false);
    assert.equal(capped.applied[0].version, 2);
    assert.deepEqual(JSON.parse(readFileSync(join(root, "harness/runtime-state.json"), "utf8")).histories.evolve, []);
    assert.equal(requests.length, 5);
  } finally { server.close(); }
});

test("four exploration turns leave submission and partial repair within six unlimited-call turns", async () => {
  const root = mkdtempSync(join(tmpdir(), "frontier-six-turns-"));
  const requests: any[] = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    requests.push(JSON.parse(raw));
    const turn = requests.length;
    const output = turn <= 4 ? { action: { op: "read_context", name: "task/details" } }
      : turn === 5 ? { changes: [
          { op: "add", kind: "memory", name: "evidence", body: "keep the result" },
          { op: "add", kind: "skill", name: "method", summary: "use checker", body: "Apply tool:missing first" },
        ] } : { repairs: { "2": null } };
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(output) } }], usage: { total_tokens: 3 } }));
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const result = await invoke(root, { op: "evolve", api_base: `http://127.0.0.1:${(server.address() as any).port}`,
      remaining_model_calls: null, max_wall_ms: null, timeout_ms: null, tool_timeout_ms: null,
      context_sources: { "task/details": "Public evidence" } });
    assert.equal(result.model_calls, 6);
    assert.equal(result.usage.length, 6);
    assert.equal(result.receipts.length, 4);
    assert.deepEqual(result.applied.map(({ hash, ...ref }) => ref), [{ kind: "memory", name: "evidence", version: 1 }]);
    assert.match(requests[0].messages.at(-1).content, /Remaining turns: 6; exploration actions: 4; model calls: unmetered/);
    assert.match(requests[4].messages.at(-1).content, /Remaining turns: 2; exploration actions: 0/);
    assert.match(requests[5].messages.at(-1).content, /skill\/method needs tool\/missing/);
    const registry = new LayeredComponents(join(root, "harness/components"));
    assert.equal(registry.current("memory", "evidence")?.layer, "L2");
    assert.equal(registry.current("skill", "method"), undefined);
  } finally { server.close(); }
});
