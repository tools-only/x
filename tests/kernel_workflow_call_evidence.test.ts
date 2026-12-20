import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFileSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { installPiHost } from "../packages/cognitive-harness/src/kernel/host_pi.ts";

// Public Host seam, real Python subprocess + workflow worker; no provider calls.
function host() {
  const root = mkdtempSync(join(tmpdir(), "workflow-call-evidence-"));
  const tools = new Map<string, any>(), hooks = new Map<string, any>(), commands = new Map<string, any>();
  installPiHost({ registerTool: (x: any) => tools.set(x.name, x), on: (n: string, f: any) => hooks.set(n, f),
    registerCommand: (n: string, x: any) => commands.set(n, x) } as any, {
    root, adapter: {
      domainId: "call_evidence_test", describe: () => ({ taskPrompt: "inspect public input", nativeTools: [{ name: "submit_candidate" }], unitName: "unit", budgets: {},
        defaultEvolution: { mode: "on_events", onEvents: ["invalid"], maxRounds: 8 } }),
      onInput: (raw: any) => [{ unitId: raw.iteration, actor: "system", kind: "input", payload: raw }],
      onReceipt: (raw: any) => [{ unitId: raw.iteration, actor: "system", kind: "receipt", payload: raw }],
      closeUnit: (raw: any) => ({ unitId: raw.iteration, valid: false, done: false, failures: 1, provenance: "evaluator", summary: "settled" }),
    } as any,
    prime: [true, true, true, true], evolutionEnabled: true,
    workspacePolicy: { workspaceRoot: root, enableWorkTool: false, enablePythonTool: false },
    submission: { name: "submit_candidate", detailsKey: "candidate" },
  });
  const events = (file = "process-evidence.jsonl") => readFileSync(join(root, file), "utf8").trim().split(/\r?\n/).filter(Boolean).map(x => JSON.parse(x));
  const sync = async (event: any) => {
    appendFileSync(join(root, "public-events.jsonl"), JSON.stringify(event) + "\n");
    await commands.get("_cognitive_sync").handler(String(event.sequence));
  };
  const define = async (kind: string, name: string, body: string, op = "define") => {
    const r = await tools.get("reflect_component").execute(`define-${name}`, { op, kind, name, body });
    assert.equal(Boolean(r.isError), false, JSON.stringify(r));
  };
  return { root, tools, hooks, commands, events, sync, define };
}
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
const workflow = (calls: string, after = "") => `// workflow-ts-v1\nexport async function solveStep(ctx) { ${calls}; return {ok:true}; }\n${after}`;

// Publication of executable orchestration is restricted to ADAPT, as in production.
async function publish(h: ReturnType<typeof host>, body: string) {
  await h.sync({ sequence: 1, type: "input", task: { iteration: 1 } });
  const sub = await h.tools.get("submit_candidate").execute("sub", { action: { answer: "v" } });
  await h.sync({ sequence: 2, type: "receipt", receipt: { iteration: 1, action_id: sub.details.action_id, status: "rejected", valid: false, episode_complete: true } });
  let step = 0;
  await h.commands.get("_cognitive_adapt").handler("", { model: { id: "scripted", provider: "mock" }, thinkingLevel: "off",
    modelRegistry: { streamSimple: () => ({ result: async () => ({ role: "assistant", stopReason: "toolUse", usage: {}, content: [{ type: "toolCall", id: `publish-${++step}`,
      name: step === 1 ? "reflect_component" : "finish_evolution", arguments: step === 1
        ? { op: "define", kind: "orchestration", name: "evidence_workflow", body }
        : { decision: "evolved", note: "published" } }] }) }) } });
  assert.ok(h.events("evolution.jsonl").some(e => e.name === "reflect_component" && e.ok), "ADAPT must successfully publish");
}

test("per-attempt identity, normalized canonical args, errors, bounds and single bound-use accounting", async () => {
  const h = host();
  await h.define("tool", "echo_probe", "def echo_probe(args):\n    return args\n");
  await h.define("tool", "fail_probe", "def fail_probe(args):\n    raise ValueError('expected failure')\n");
  await publish(h, workflow(`
    await ctx.runTool('echo_probe', {z:[{b:2,a:1},3],a:0});
    await ctx.runTool('echo_probe', {a:0,z:[{a:1,b:2},3]});
    await ctx.runTool('echo_probe', [1,2] as unknown as Record<string, unknown>);
    await ctx.runTool('echo_probe', {long:'x'.repeat(700)});
    await ctx.runTool('missing_probe', {});
    await ctx.runTool('fail_probe', {})`, "export async function afterSettle(outcome, ctx) { return await ctx.runTool('echo_probe', {settled:true}); }"));
  await h.sync({ sequence: 3, type: "input", task: { iteration: 2 } });
  const calls = h.events().filter(e => e.type === "workflow_tool_call");
  assert.equal(calls.length, 12);
  const ends = calls.filter(e => e.phase === "complete");
  assert.deepEqual(ends.map(e => e.op_index), [1,2,3,4,5,6]);
  for (const end of ends) {
    const start = calls.find(e => e.op_index === end.op_index && e.phase === "start");
    for (const key of ["run_id","process_instance","component","version","hash","input_sequence","workflow_call","tool","tool_version","tool_hash","args_sha256","start_ms"]) assert.deepEqual(end[key], start[key]);
    assert.match(end.process_instance, /^[0-9a-f-]{36}$/);
    assert.equal(start.ok, null); assert.equal(start.end_ms, null); assert.equal(start.result_sha256, null);
    assert.equal(end.input_sequence, 3); assert.equal(end.workflow_call, 1);
    assert.ok(end.end_ms >= end.start_ms); assert.match(end.hash, /^[a-f0-9]{64}$/);
    assert.match(end.result_sha256, /^[a-f0-9]{64}$/);
    assert.ok(end.summary.length <= 300); assert.ok(end.args_summary.length <= 300);
  }
  assert.equal(ends[0].args_sha256, digest('{"a":0,"z":[{"a":1,"b":2},3]}'));
  assert.equal(ends[0].args_sha256, ends[1].args_sha256);
  assert.equal(ends[0].result_sha256, ends[1].result_sha256);
  assert.equal(ends[2].args_summary, "{}"); assert.equal(ends[2].result_sha256, digest("{}"));
  assert.equal(ends[3].args_truncated, true); assert.equal(ends[3].result_truncated, true);
  assert.equal(ends[3].args_public.long.length, 700);
  assert.equal(ends[3].result_public.long.length, 700);
  assert.notEqual(ends[0].op_index, ends[1].op_index, "same-name calls retain separate complete evidence");
  assert.equal(ends[4].ok, false); assert.equal(ends[4].tool_hash, null); assert.match(ends[4].error, /unavailable/);
  assert.equal(ends[5].ok, false); assert.match(ends[5].error, /expected failure/);
  const uses = h.events("events.jsonl").filter(e => e.kind === "bound_use" && e.payload.via === "workflow_step");
  assert.equal(uses.length, 5); assert.equal(uses.filter(e => e.payload.ok).length, 4);
  const sub = await h.tools.get("submit_candidate").execute("sub-two", { action: { answer: "v" } });
  await h.sync({ sequence: 4, type: "receipt", receipt: { iteration: 2, action_id: sub.details.action_id, status: "rejected", valid: false, episode_complete: true } });
  assert.equal(h.events().filter(e => e.type === "workflow_tool_call").length, 12, "afterSettle calls do not enter preparation evidence");
  assert.ok(h.events().some(e => e.type === "workflow_schedule" && e.after_settle === "executed"));
  await h.define("tool", "echo_probe", "def echo_probe(args):\n    return {'new': True}\n", "redefine");
  await h.sync({ sequence: 5, type: "input", task: { iteration: 3 } });
  const next = h.events().find(e => e.type === "workflow_tool_call" && e.input_sequence === 5 && e.phase === "complete");
  assert.equal(next.op_index, 1); assert.equal(next.tool_version, ends[0].tool_version + 1);
  assert.notEqual(next.tool_hash, ends[0].tool_hash);
  assert.equal(h.events().find(e => e.type === "workflow_tool_call" && e.phase === "complete").tool_hash, ends[0].tool_hash);
  await h.hooks.get("session_shutdown")({});
});

test("dual-path preflight: independent hosts yield identical read-only arguments and results", async () => {
  const automatic = host(), native = host();
  for (const h of [automatic, native]) await h.define("tool", "echo_probe", "def echo_probe(args):\n    return args\n");
  await publish(automatic, workflow("await ctx.runTool('echo_probe', {nested:{z:2,a:1},list:[2,1]})"));
  await automatic.sync({ sequence: 3, type: "input", task: { iteration: 2 } });
  const event = automatic.events().find(e => e.type === "workflow_tool_call" && e.phase === "complete");
  const reply = await native.tools.get("echo_probe").execute("native", { args: { nested: { z:2, a:1 }, list:[2,1] } });
  assert.equal(Boolean(reply.isError), false, JSON.stringify(reply));
  const value = JSON.parse(reply.content[0].text);
  assert.deepEqual(value, JSON.parse(event.args_summary));
  assert.deepEqual(value, JSON.parse(event.summary));
  assert.equal(event.result_sha256, event.args_sha256);
  const denyPolicy = '// loop-policy-ts-v1\nexport function initialState(){return null;}\nexport function reduce(_event,state,_view){return {state,policy:{use:{tools:{componentAllow:[]}},flow:{onSettle:"inherit"},evolution:{everyNUnits:0,maxRounds:1},controls:{}}};}';
  await publish(native, denyPolicy);
  const denied = await native.tools.get("echo_probe").execute("denied", { args: { nested: { z:2, a:1 }, list:[2,1] } });
  assert.equal(Boolean(denied.isError), true, "policy-denied native path makes this pair non-comparable");
  assert.match(denied.content[0].text, /not selected by the active policy/);
  assert.equal(event.ok, true, "workflow evidence must not conceal the path-policy mismatch");
  // The existing verification guard exposes a genuine path difference: native calls
  // consume local-verification accounting, automatic preparation does not.
  await automatic.define("orchestration", "evidence_workflow", "", "retire");
  for (const h of [automatic, native]) await h.define("orchestration", "verify_policy", JSON.stringify({ policy: { controls: { verifyBeforeSubmit: true } } }));
  const verification = await native.tools.get("echo_probe").execute("native-verify", { args: { nested: { z:2, a:1 }, list:[2,1] } });
  assert.equal(Boolean(verification.isError), false);
  const automaticSubmit = await automatic.tools.get("submit_candidate").execute("auto-submit", { action: { answer: "v" } });
  const nativeSubmit = await native.tools.get("submit_candidate").execute("native-submit", { action: { answer: "v" } });
  assert.equal(Boolean(automaticSubmit.isError), true, "preparation does not bypass submission verification");
  assert.equal(Boolean(nativeSubmit.isError), false, "native verification keeps its existing accounting");
  for (const h of [automatic, native]) await h.define("orchestration", "verify_policy", JSON.stringify({ policy: { controls: {} } }), "redefine");
  for (const h of [automatic, native]) await h.hooks.get("session_shutdown")({});
});

test("dual-path negative facts: version identity, argument wrapping and truncated discriminant",async()=>{
 const automatic=host(),native=host();
 const body='def echo_probe(args):\n    return args\n';
 for(const h of [automatic,native]) await h.define('tool','echo_probe',body);
 // Same logical name does not establish the same actual version/source.
 await native.define('tool','echo_probe','def echo_probe(args):\n    return {"version": 2, "args": args}\n','redefine');
 const args={padding:'x'.repeat(700),zbranch:'late_discriminant'};
 await publish(automatic,workflow(`await ctx.runTool('echo_probe', ${JSON.stringify(args)})`));
 await automatic.sync({sequence:3,type:'input',task:{iteration:2}});
 const call=automatic.events().find(e=>e.type==='workflow_tool_call'&&e.phase==='complete');
 const mismatched=await native.tools.get('echo_probe').execute('other-version',{args});
 const reply=JSON.parse(mismatched.content[0].text);
 assert.equal(reply.version,2);assert.equal(call.tool_version,1);
 const published=JSON.parse((await native.tools.get('read_component').execute('read-v2',{kind:'tool',name:'echo_probe'})).content[0].text);
 assert.equal(published.version,2);assert.notEqual(published.hash,call.tool_hash);
 assert.notEqual(call.result_sha256,digest(JSON.stringify(reply)),'different actual versions cannot be declared a matched pair');
 // A bounded summary can lose the field needed for a semantic comparison.
 assert.equal(call.args_truncated,true);assert.equal(call.result_truncated,true);
 assert.equal(call.args_summary.includes('late_discriminant'),false);
 assert.equal(call.summary.includes('late_discriminant'),false);
 assert.equal(call.result_public.zbranch,'late_discriminant');
 assert.equal(call.args_public.zbranch,'late_discriminant');
 assert.ok(call.args_sha256,'digest retained, but cannot recover missing branch evidence');
 // Normalize native wrapper only once. Extra nesting is a real parameter change.
 const h=host();await h.define('tool','echo_probe',body);
 const correct=JSON.parse((await h.tools.get('echo_probe').execute('correct',{args:{x:1}})).content[0].text);
 const extra=JSON.parse((await h.tools.get('echo_probe').execute('extra',{args:{args:{x:1}}})).content[0].text);
 assert.deepEqual(correct,{x:1});assert.deepEqual(extra,{args:{x:1}});assert.notDeepEqual(correct,extra);
 for(const item of [automatic,native,h]) await item.hooks.get('session_shutdown')({});
});

test('ADAPT follows public evidence pages and receives the late discriminant', async () => {
  const h=host();
  await h.define('tool','echo_probe','def echo_probe(args):'+String.fromCharCode(10)+'    return args'+String.fromCharCode(10));
  await publish(h,workflow("await ctx.runTool('echo_probe', {padding:'x'.repeat(5000),zbranch:'late-discriminant'}); await ctx.runTool('echo_probe', {second:true});"));
  await h.sync({sequence:3,type:'input',task:{iteration:2}});
  const sub=await h.tools.get('submit_candidate').execute('page-sub',{action:{answer:'x'}});
  await h.sync({sequence:4,type:'receipt',receipt:{iteration:2,action_id:sub.details.action_id,status:'rejected',valid:false,episode_complete:true}});
  let fragment='',seen=false,round=0;
  let args:any={source:'process',event_type:'workflow_tool_call',input_sequence:3,workflow_call:1,op_index:1,raw:true,offset:1,limit:1};
  await h.commands.get('_cognitive_adapt').handler('',{model:{id:'scripted',provider:'mock'},thinkingLevel:'off',modelRegistry:{streamSimple:(_model:any,request:any)=>({result:async()=>{
    const last=request.messages.at(-1);
    if(last.role==='toolResult'){
      assert.ok(last.content[0].text.length<=6000);
      const page=JSON.parse(last.content[0].text);
      fragment+=page.records[0].json_fragment;
      args=page.recovery;
      if(!args){const restored=JSON.parse(fragment);assert.equal(restored.result_public.zbranch,'late-discriminant');assert.equal(restored.op_index,1);assert.equal(restored.input_sequence,3);seen=true;}
    }
    return {role:'assistant',stopReason:'toolUse',usage:{},content:[{type:'toolCall',id:'page-'+(++round),name:seen?'finish_evolution':'read_process_evidence',arguments:seen?{decision:'no_change',note:'recovered'}:args}]};
  }})}});
  assert.equal(seen,true);
  await h.hooks.get('session_shutdown')({});
});

test('public Workflow raw evidence and summaries omit protected sentinel fields',async()=>{
 const h=host();
 await h.define('tool','echo_probe','def echo_probe(args):'+String.fromCharCode(10)+'    return args'+String.fromCharCode(10));
 const args={value:'public',api_key:'KEY_SENTINEL',nested:{type:'thinking_delta',delta:'THOUGHT_SENTINEL'},events:[{type:'response.reasoning_text.delta',delta:'REASON_SENTINEL'},{type:'text',text:'visible'}],credential:'CRED_SENTINEL'};
 await publish(h,workflow('await ctx.runTool("echo_probe", '+JSON.stringify(args)+')'));
 await h.sync({sequence:3,type:'input',task:{iteration:2}});
 const calls=h.events().filter(e=>e.type==='workflow_tool_call');
 const raw=JSON.stringify(calls);
 for(const secret of ['KEY_SENTINEL','THOUGHT_SENTINEL','REASON_SENTINEL','CRED_SENTINEL'])assert.equal(raw.includes(secret),false);
 const done=calls.find(e=>e.phase==='complete');
 assert.equal(done.result_public.value,'public');assert.equal(done.args_public.events[0].text,'visible');
 const canonical=(x:any):string=>Array.isArray(x)?"["+x.map(canonical).join(",")+"]":x!==null&&typeof x==="object"?"{"+Object.keys(x).sort().map(k=>JSON.stringify(k)+":"+canonical(x[k])).join(",")+"}":JSON.stringify(x);
 assert.equal(done.args_sha256,digest(canonical(args)));
 assert.match(done.hash_scope,/original values/);
 await h.hooks.get('session_shutdown')({});
});

test('ADAPT input filter remains exact and explains settlement versus input and tail usage',async()=>{
 const h=host();await h.sync({sequence:1,type:'input',task:{iteration:1}});
 const sub=await h.tools.get('submit_candidate').execute('fact-sub',{action:{answer:'x'}});
 await h.hooks.get('tool_execution_start')({toolCallId:'fact-sub',toolName:'submit_candidate',args:{action:{answer:'x'}}});
 await h.hooks.get('tool_execution_end')({toolCallId:'fact-sub',toolName:'submit_candidate',isError:false,result:sub});
 await h.sync({sequence:2,type:'receipt',receipt:{iteration:1,action_id:sub.details.action_id,status:'rejected',valid:false,episode_complete:true}});
 let stage=0;
 await h.commands.get('_cognitive_adapt').handler('',{model:{id:'scripted',provider:'mock'},thinkingLevel:'off',modelRegistry:{streamSimple:(_model:any,request:any)=>({result:async()=>{
  const tool=request.tools.find((x:any)=>x.name==='read_process_evidence');
  assert.match(tool.description,/current ADAPT usage/);assert.match(tool.description,/next_offset/);
  assert.match(tool.parameters.properties.input_sequence.description,/not receipt/);
  const last=request.messages.at(-1);
  if(last.role==='toolResult'){const value=JSON.parse(last.content[0].text);if(stage===1)assert.equal(value.total,0);else assert.ok(value.total>0);}
  stage++;
  return {role:'assistant',stopReason:'toolUse',usage:{},content:[{type:'toolCall',id:'scope-'+stage,name:stage<3?'read_process_evidence':'finish_evolution',arguments:stage===1?{source:'process',event_type:'tool',input_sequence:2}:stage===2?{source:'process',event_type:'tool',input_sequence:1}:{decision:'no_change',note:'done'}}]};
 }})}});
 assert.equal(stage,3);await h.hooks.get('session_shutdown')({});
});
