import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { installPiHost, type PiHostOptions } from "../packages/cognitive-harness/src/kernel/host_pi.ts";
import { compileWorkflow } from "../packages/cognitive-harness/src/kernel/workflow_runtime.ts";
import { compilePolicy } from "../packages/cognitive-harness/src/layered_orchestration_compiler.ts";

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
    root,
    adapter: {
      domainId: "l3_l5_test",
      describe: () => ({
        taskPrompt: "optimize solver",
        nativeTools: [{ name: "submit_candidate" }],
        unitName: "unit",
        budgets: {},
        defaultEvolution: {
          mode: "on_events",
          onEvents: ["invalid", "no_progress", "duplicate"],
          minNoProgressStreak: 2,
          noProgressCooldown: 1,
          maxRounds: 4,
        },
        wiredControlKeys: ["parentSelection", "unitTurnBudget", "phase"],
      }),
      onInput: (raw: any) => [{ unitId: raw?.iteration ?? 1, actor: "system", kind: "input", payload: { goalSummary: "optimize", ...raw } }],
      onReceipt: (raw: any) => [{
        unitId: raw?.iteration ?? 1,
        actor: "system",
        kind: "receipt",
        payload: { ...(raw.receipt ?? raw), valid: (raw.receipt ?? raw).status === "executed" },
      }],
      closeUnit: (raw: any) => ({
        unitId: raw?.iteration ?? 1,
        valid: (raw.receipt ?? raw).status === "executed",
        done: false,
        failures: (raw.receipt ?? raw).status === "executed" ? 0 : 1,
        provenance: "evaluator",
        summary: "settled",
      }),
    },
    reviewPrompt: "ADAPT review",
    prime: [true, true, true, true],
    evolutionEnabled: true,
    dossierMode: "compact_dual_track",
    submission: { name: "submit_candidate", detailsKey: "candidate" },
    queryMarker: "## Current task query",
    ...(workspaceRoot ? { workspacePolicy: { workspaceRoot, enableWorkTool: false, enablePythonTool: false } } : {}),
    ...rest,
  };
  installPiHost(pi, options);
  return { tools, hooks, commands };
}

function makeAdaptCtx(streamHandler: (input: any) => any) {
  return {
    model: { id: "mock-model", provider: "mock" },
    thinkingLevel: "off",
    modelRegistry: {
      streamSimple: (_model: any, input: any) => ({
        result: async () => streamHandler(input),
      }),
    },
  };
}

test("B1: Pinned Next Experiment flows ADAPT -> TASK -> receipt resolution -> strategy dossier", async () => {
  const root = mkdtempSync(join(tmpdir(), "b1-pin-"));
  const ws = join(root, "ws");
  mkdirSync(ws, { recursive: true });
  const { tools, hooks, commands } = makeHost({ root, workspaceRoot: ws });

  // Unit 1: invalid receipt triggers ADAPT
  appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 1, type: "input", task: { prompt: "opt", iteration: 1 } }) + "\n");
  await commands.get("_cognitive_sync").handler("1");
  const sub1 = await tools.get("submit_candidate").execute("s1", { action: { answer: "v1" } });
  appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({
    sequence: 2, type: "receipt",
    receipt: { action_id: sub1.details.action_id, status: "rejected", valid: false, episode_complete: true, iteration: 1, diagnostic: "timeout" },
  }) + "\n");
  await commands.get("_cognitive_sync").handler("2");
  const sync2 = JSON.parse(readFileSync(join(root, "sync-2.json"), "utf8"));
  assert.equal(sync2.adapt_due, true);

  // ADAPT #1 pins a concrete discriminating experiment via finish_evolution
  await commands.get("_cognitive_adapt").handler("", makeAdaptCtx(() => ({
    role: "assistant",
    stopReason: "toolUse",
    usage: { input: 10, output: 10 },
    content: [{
      type: "toolCall",
      id: "fin1",
      name: "finish_evolution",
      arguments: {
        decision: "no_change",
        note: "pinning fast-budget check",
        next_experiment: {
          hypothesis: "cutting internal time limit prevents eval timeout",
          test: "reduce internal budget to 40s and submit",
          expected: "valid=true, eval_s < 220",
          falsifier: "still times out at 40s",
          ttl: 2,
        },
      },
    }],
  })));
  assert.equal(existsSync(join(root, "pinned-experiment.json")), true);

  // Unit 2 TASK sees [Pinned Next Experiment]
  appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 3, type: "input", task: { prompt: "opt", iteration: 2 } }) + "\n");
  await commands.get("_cognitive_sync").handler("3");
  const start2 = await hooks.get("before_agent_start")({ systemPrompt: "BASE" });
  assert.match(start2.systemPrompt, /\[Pinned Next Experiment \(exp@2, attempt 1\/2\)\]/);
  assert.match(start2.systemPrompt, /reduce internal budget to 40s and submit/);

  // Unit 2 resolves pin via executed receipt
  const sub2 = await tools.get("submit_candidate").execute("s2", { action: { answer: "v2" } });
  appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({
    sequence: 4, type: "receipt",
    receipt: {
      action_id: sub2.details.action_id,
      status: "executed",
      valid: true,
      score: 96.5,
      improved: true,
      elapsed_ms: 15000,
      hypothesis: "reduced internal budget to 40s",
      episode_complete: true,
      iteration: 2,
    },
  }) + "\n");
  await commands.get("_cognitive_sync").handler("4");

  assert.equal(existsSync(join(root, "pinned-experiment.json")), false, "resolved pin should be cleared");
  const outcomes = readFileSync(join(root, "experiment-outcomes.jsonl"), "utf8").trim().split("\n").map(l => JSON.parse(l));
  assert.equal(outcomes.length, 1);
  assert.equal(outcomes[0].status, "resolved");
  assert.equal(outcomes[0].valid, true);
  assert.equal(outcomes[0].score, 96.5);
  assert.equal(outcomes[0].improved, true);
  assert.equal(outcomes[0].submitted_hypothesis, "reduced internal budget to 40s");

  // Unit 3 TASK sees [Recent Experiment Outcomes]
  appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 5, type: "input", task: { prompt: "opt", iteration: 3 } }) + "\n");
  await commands.get("_cognitive_sync").handler("5");
  const start3 = await hooks.get("before_agent_start")({ systemPrompt: "BASE" });
  assert.match(start3.systemPrompt, /\[Recent Experiment Outcomes\]/);
  assert.match(start3.systemPrompt, /exp@2 \[resolved\] plan:.*; submitter:.*; receipt:executed valid score=96\.5 eval=15s/);

  // Trigger strategy ADAPT via duplicate receipts and verify dossier carries recent_experiments
  const sub3 = await tools.get("submit_candidate").execute("s3", { action: { answer: "v2" } });
  appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({
    sequence: 6, type: "receipt",
    receipt: { action_id: sub3.details.action_id, status: "rejected", duplicate: true, valid: false, episode_complete: true, iteration: 3 },
  }) + "\n");
  await commands.get("_cognitive_sync").handler("6");
  const sync6 = JSON.parse(readFileSync(join(root, "sync-6.json"), "utf8"));
  assert.equal(sync6.adapt_due, true);
  let capturedDossier: any = null;
  await commands.get("_cognitive_adapt").handler("", makeAdaptCtx(input => {
    capturedDossier = JSON.parse(input.messages[0].content[0].text);
    return {
      role: "assistant",
      stopReason: "toolUse",
      usage: { input: 10, output: 5 },
      content: [{ type: "toolCall", id: "fin2", name: "finish_evolution", arguments: { decision: "no_change", note: "done" } }],
    };
  }));
  assert.equal(capturedDossier.reflect_track, "strategy_l4_l5");
  assert.ok(Array.isArray(capturedDossier.l4_and_continuity?.recent_experiments));
  assert.match(capturedDossier.l4_and_continuity.recent_experiments[0], /exp@2 \[resolved\] plan:.*; submitter:.*; receipt:executed valid score=96\.5/);
});

test("B1: Pinned Next Experiment expires after ttl unsubmitted unknown receipts", async () => {
  const root = mkdtempSync(join(tmpdir(), "b1-ttl-"));
  const ws = join(root, "ws");
  mkdirSync(ws, { recursive: true });
  const { commands } = makeHost({ root, workspaceRoot: ws });

  // Unit 1 unknown+valid:false triggers ADAPT
  appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 1, type: "input", task: { prompt: "opt", iteration: 1 } }) + "\n");
  await commands.get("_cognitive_sync").handler("1");
  appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({
    sequence: 2, type: "receipt",
    receipt: { status: "unknown", valid: false, summary: "no sub", episode_complete: true, iteration: 1 },
  }) + "\n");
  await commands.get("_cognitive_sync").handler("2");

  await commands.get("_cognitive_adapt").handler("", makeAdaptCtx(() => ({
    role: "assistant",
    stopReason: "toolUse",
    usage: { input: 10, output: 5 },
    content: [{
      type: "toolCall",
      id: "fin1",
      name: "finish_evolution",
      arguments: {
        decision: "no_change",
        note: "pin ttl=2",
        next_experiment: { hypothesis: "h", test: "t", expected: "e", ttl: 2 },
      },
    }],
  })));

  // Unit 2 unknown -> age becomes 1 (< 2), still pinned
  appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 3, type: "input", task: { prompt: "opt", iteration: 2 } }) + "\n");
  await commands.get("_cognitive_sync").handler("3");
  appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({
    sequence: 4, type: "receipt",
    receipt: { status: "unknown", valid: false, summary: "no sub", episode_complete: true, iteration: 2 },
  }) + "\n");
  await commands.get("_cognitive_sync").handler("4");
  assert.equal(JSON.parse(readFileSync(join(root, "pinned-experiment.json"), "utf8")).age, 1);

  // Unit 3 unknown -> age becomes 2 (>= ttl=2), expired & cleared
  appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 5, type: "input", task: { prompt: "opt", iteration: 3 } }) + "\n");
  await commands.get("_cognitive_sync").handler("5");
  appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({
    sequence: 6, type: "receipt",
    receipt: { status: "unknown", valid: false, summary: "no sub", episode_complete: true, iteration: 3 },
  }) + "\n");
  await commands.get("_cognitive_sync").handler("6");
  assert.equal(existsSync(join(root, "pinned-experiment.json")), false);
  const outcomes = readFileSync(join(root, "experiment-outcomes.jsonl"), "utf8").trim().split("\n").map(l => JSON.parse(l));
  assert.equal(outcomes.at(-1)?.status, "expired");
});

for (const [form, declaration, end] of [
  ["declaration", "export async function solveStep(ctx) {", "}"],
  ["arrow", "export const solveStep = async ctx => {", "};"],
  ["expression", "export const solveStep = async function(ctx) {", "};"],
] as const) test(`B2: ${form} solveStep runs at unit start and mounts components`, async () => {
  const root = mkdtempSync(join(tmpdir(), "b2-wf-"));
  const ws = join(root, "ws");
  mkdirSync(ws, { recursive: true });
  const { tools, hooks, commands } = makeHost({ root, workspaceRoot: ws });

  // Unit 1 invalid receipt triggers ADAPT
  appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 1, type: "input", task: { prompt: "opt", iteration: 1 } }) + "\n");
  await commands.get("_cognitive_sync").handler("1");
  const sub1 = await tools.get("submit_candidate").execute("s1", { action: { answer: "v1" } });
  appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({
    sequence: 2, type: "receipt",
    receipt: { action_id: sub1.details.action_id, status: "rejected", valid: false, episode_complete: true, iteration: 1 },
  }) + "\n");
  await commands.get("_cognitive_sync").handler("2");

  const wfSource = [
    "// workflow-ts-v1",
    declaration,
    "  const probe = await ctx.runTool('wf_probe', { x: 21 });",
    "  await ctx.step({ skills: ['wf_guide'], instruction: 'check probe=' + JSON.stringify(probe.value) });",
    "  return { ok: true };",
    end,
  ].join("\n");

  let stepIdx = 0;
  await commands.get("_cognitive_adapt").handler("", makeAdaptCtx(() => {
    stepIdx++;
    if (stepIdx === 1) {
      return {
        role: "assistant", stopReason: "toolUse", usage: { input: 10, output: 10 },
        content: [{
          type: "toolCall", id: "pub_tool", name: "reflect_component",
          arguments: {
            op: "define", kind: "tool", name: "wf_probe",
            summary: "double input",
            body: "def wf_probe(args):\n    return {'doubled': args.get('x', 0) * 2}\n",
          },
        }],
      };
    }
    if (stepIdx === 2) {
      return {
        role: "assistant", stopReason: "toolUse", usage: { input: 10, output: 10 },
        content: [{
          type: "toolCall", id: "pub_skill", name: "reflect_component",
          arguments: {
            op: "define", kind: "skill", name: "wf_guide",
            summary: "workflow-mounted L3 guide",
            when: "never",
            body: "Use the doubled probe result to size your first run.",
          },
        }],
      };
    }
    if (stepIdx === 3) {
      return {
        role: "assistant", stopReason: "toolUse", usage: { input: 10, output: 10 },
        content: [{
          type: "toolCall", id: "pub_wf", name: "reflect_component",
          arguments: {
            op: "define", kind: "orchestration", name: "unit_prep_wf",
            summary: "run wf_probe and mount wf_guide before each unit",
            body: wfSource,
          },
        }],
      };
    }
    return {
      role: "assistant", stopReason: "toolUse", usage: { input: 10, output: 5 },
      content: [{ type: "toolCall", id: "fin", name: "finish_evolution", arguments: { decision: "evolved", note: "wired solveStep workflow" } }],
    };
  }));

  // Unit 2 input runs workflow.solveStep automatically
  appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 3, type: "input", task: { prompt: "opt", iteration: 2 } }) + "\n");
  await commands.get("_cognitive_sync").handler("3");
  const start2 = await hooks.get("before_agent_start")({ systemPrompt: "BASE" });

  assert.match(start2.systemPrompt, /\[Workflow Plan \(unit_prep_wf@v1\)\]/);
  assert.match(start2.systemPrompt, /doubled":42/);
  assert.match(start2.systemPrompt, /SKILL wf_guide v1 \[workflow-mounted\]: Use the doubled probe result/);

  const events = readFileSync(join(root, "events.jsonl"), "utf8").trim().split("\n").map(l => JSON.parse(l));
  assert.ok(events.some(ev => ev.kind === "bound_use" && ev.payload?.via === "workflow_step" && ev.payload?.component?.name === "wf_probe"));
  const proc = readFileSync(join(root, "process-evidence.jsonl"), "utf8").trim().split("\n").map(l => JSON.parse(l));
  assert.ok(proc.some(ev => ev.type === "workflow_solve_step" && ev.component === "unit_prep_wf" && ev.tools_run === 1));
  assert.ok(proc.some(ev => ev.type === "component_injection" && ev.name === "wf_guide" && ev.via === "workflow_step"));
});

test("runtime prepares ambient ABI and entrypoint types for workflow-ts-v1 and loop-policy-ts-v1 without relaxing strict body checks", async () => {
  // 1) Boilerplate-free solveStep(ctx) + afterSettle(outcome, ctx)
  const bareWf = await compileWorkflow([
    "// workflow-ts-v1",
    "export async function solveStep(ctx) {",
    "  const ws = ctx.state();",
    "  return await ctx.step({ instruction: 'unit=' + ws.unitId });",
    "}",
    "export async function afterSettle(outcome, ctx) {",
    "  if (!outcome.valid) await ctx.evolve({ trigger: 'invalid' });",
    "  return { ok: true };",
    "}",
  ].join("\n"));
  assert.equal(bareWf.entrypoints.solveStep, true);
  assert.equal(bareWf.entrypoints.afterSettle, true);

  // 2) Arrow entrypoint with unparenthesized parameter
  const arrowWf = await compileWorkflow("// workflow-ts-v1\nexport const solveStep = async ctx => await ctx.step({ instruction: 'hi' });");
  assert.equal(arrowWf.entrypoints.solveStep, true);

  // 3) Ambient WorkflowCtx without import type
  const ambientTypedWf = await compileWorkflow("// workflow-ts-v1\nexport async function solveStep(ctx: WorkflowCtx) { return ctx.state().unitId; }");
  assert.equal(ambientTypedWf.entrypoints.solveStep, true);

  // 4) Explicit import type still works cleanly (no duplicate-identifier conflict)
  const explicitWf = await compileWorkflow([
    "// workflow-ts-v1",
    'import type { WorkflowCtx, SettleOutcome } from "@harness/workflow";',
    "export async function solveStep(ctx: WorkflowCtx) { return ctx.state().unitId; }",
    "export async function afterSettle(outcome: SettleOutcome, ctx: WorkflowCtx) { return { u: outcome.unitId, p: ctx.state().phase }; }",
  ].join("\n"));
  assert.equal(explicitWf.entrypoints.solveStep, true);
  assert.equal(explicitWf.entrypoints.afterSettle, true);

  // 5) Strict typechecking inside boilerplate-free bodies still catches real API/field misuse
  await assert.rejects(
    compileWorkflow("// workflow-ts-v1\nexport async function solveStep(ctx) { return await ctx.notARealMethod(); }"),
    /notARealMethod|TS2339/,
  );
  await assert.rejects(
    compileWorkflow("// workflow-ts-v1\nexport async function afterSettle(outcome, ctx) { if (outcome.notAField) return ctx.state(); return null; }"),
    /notAField|TS2339/,
  );

  // 6) Boilerplate-free loop-policy-ts-v1 (minimal template + stateful initialState)
  const minimalPolicy = await compilePolicy([
    "// loop-policy-ts-v1",
    "export function initialState(){return null;}",
    'export function reduce(_event,state,_view){return {state,policy:{use:{},flow:{onSettle:"inherit"},evolution:{everyNUnits:0,maxRounds:6},controls:{}}};}',
  ].join("\n"));
  assert.equal(minimalPolicy.abi, "loop-policy-ts-v1");

  const statefulPolicy = await compilePolicy([
    "// loop-policy-ts-v1",
    "export function initialState(){return {count:0};}",
    'export function reduce(e,s,v){return {state:{count:s.count+(v.lastPass.no_progress?1:0)+(e.kind==="pass_closed"?1:0)},policy:{use:{},flow:{onSettle:"inherit"}}};}',
  ].join("\n"));
  assert.equal(statefulPolicy.abi, "loop-policy-ts-v1");

  // 7) Strict typechecking inside boilerplate-free policy body still catches invalid enum & missing state field
  await assert.rejects(
    compilePolicy([
      "// loop-policy-ts-v1",
      "export function initialState(){return {count:0};}",
      'export function reduce(_e,s,_v){return {state:s,policy:{use:{},flow:{onSettle:"bogus"}}};}',
    ].join("\n")),
    /bogus|TS2322|TS2820/,
  );
  await assert.rejects(
    compilePolicy([
      "// loop-policy-ts-v1",
      "export function initialState(){return {count:0};}",
      'export function reduce(_e,s,_v){return {state:{count:s.missingField},policy:{use:{},flow:{onSettle:"inherit"}}};}',
    ].join("\n")),
    /missingField|TS2339/,
  );
});

test("independent receipt progress stays incomparable, preserves milestone and authoritative TASK state", async () => {
  const root=mkdtempSync(join(tmpdir(),'progress-independent-'));
  const h=makeHost({root,defaultEvolution:{mode:'on_events',onEvents:['no_progress','improved','invalid'],minNoProgressStreak:2,milestoneEveryN:4,maxRounds:4}});
  const sync=async (e:any)=>{appendFileSync(join(root,'public-events.jsonl'),JSON.stringify(e)+'\n');await h.commands.get('_cognitive_sync').handler(String(e.sequence));return JSON.parse(readFileSync(join(root,`sync-${e.sequence}.json`),'utf8'));};
  for(let i=1;i<=4;i++){
    await sync({sequence:2*i-1,type:'input',task:{iteration:i}});
    const sub=await h.tools.get('submit_candidate').execute(`sub-${i}`,{action:{value:i}});
    const value=await sync({sequence:2*i,type:'receipt',receipt:{iteration:i,status:'executed',action_id:sub.details.action_id,valid:true,episode_complete:true,score:i===2?-1:0,progress_comparable:false,no_progress_streak:0}});
    assert.equal(value.no_progress_streak,0);
    assert.equal(value.adapt_due,i===4);
    if(i===4) assert.deepEqual(value.trigger_signals,['milestone']);
    const prompt=await h.hooks.get('before_agent_start')({systemPrompt:''},{});
    assert.match(prompt.systemPrompt,/no_progress=0/);
  }
  const text=h.tools.get('reflect_component').description;
  for(const word of ['workflow-ts-v1','solveStep(ctx)','afterSettle(outcome, ctx)','ctx.runTool','ctx.step','native submission']) assert.ok(text.includes(word));
});

test("trusted global budget refreshes and missing snapshot stays unknown",async()=>{
 const root=mkdtempSync(join(tmpdir(),'trusted-budget-'));
 let remaining=4;
 const h=makeHost({root,workspaceRoot:root,publicBudget:()=>remaining<0?null:({source:'proxy_admission',remainingModelCalls:remaining,totalModelCalls:40,admittedModelCalls:40-remaining,rejectedModelCalls:0,inflightModelCalls:1,wallSecondsRemaining:20,sampledAt:123,snapshotScope:'live admission snapshot before next request; next request not included',nextRequestIncluded:false})});
 let p=await h.hooks.get('before_agent_start')({systemPrompt:''},{});assert.match(p.systemPrompt,/model_calls_left=4/);
 remaining=1;p=await h.hooks.get('before_agent_start')({systemPrompt:''},{});assert.match(p.systemPrompt,/model_calls_left=1/);
 remaining=-1;p=await h.hooks.get('before_agent_start')({systemPrompt:''},{});assert.match(p.systemPrompt,/Global request budget: unknown/);
});

test("comparable receipts retain real stagnation and TASK WorldState agrees",async()=>{
 const root=mkdtempSync(join(tmpdir(),'progress-comparable-'));
 const h=makeHost({root,defaultEvolution:{mode:'on_events',onEvents:['no_progress'],minNoProgressStreak:2,maxRounds:4}});
 const sync=async(e:any)=>{appendFileSync(join(root,'public-events.jsonl'),JSON.stringify(e)+'\n');await h.commands.get('_cognitive_sync').handler(String(e.sequence));return JSON.parse(readFileSync(join(root,`sync-${e.sequence}.json`),'utf8'));};
 for(let i=1;i<=3;i++){
  await sync({sequence:2*i-1,type:'input',task:{iteration:i}});
  const sub=await h.tools.get('submit_candidate').execute(`sub${i}`,{action:{v:i}});
  const v=await sync({sequence:2*i,type:'receipt',receipt:{iteration:i,action_id:sub.details.action_id,status:'executed',valid:true,episode_complete:true,score:0}});
  assert.equal(v.no_progress_streak,i-1);assert.equal(v.adapt_due,i===3);
  const prompt=await h.hooks.get('before_agent_start')({systemPrompt:''},{});assert.ok(prompt.systemPrompt.includes(`no_progress=${i-1}`));
 }
});

test("ADAPT refreshes admission snapshot before every request and shares Workflow ABI",async()=>{
 const root=mkdtempSync(join(tmpdir(),'adapt-budget-'));let left=4;let seen=0;
 const h=makeHost({root,publicBudget:()=>({source:'proxy_admission',remainingModelCalls:left,totalModelCalls:40,admittedModelCalls:40-left,rejectedModelCalls:0,inflightModelCalls:0,wallSecondsRemaining:20,sampledAt:123,snapshotScope:'live snapshot',nextRequestIncluded:false})});
 appendFileSync(join(root,'public-events.jsonl'),JSON.stringify({sequence:1,type:'input',task:{iteration:1}})+'\n');await h.commands.get('_cognitive_sync').handler('1');
 const sub=await h.tools.get('submit_candidate').execute('sub',{action:{v:1}});
 appendFileSync(join(root,'public-events.jsonl'),JSON.stringify({sequence:2,type:'receipt',receipt:{iteration:1,action_id:sub.details.action_id,status:'rejected',valid:false,episode_complete:true}})+'\n');await h.commands.get('_cognitive_sync').handler('2');
 await h.commands.get('_cognitive_adapt').handler('',makeAdaptCtx(input=>{
  assert.ok(input.systemPrompt.includes(`model_calls_left=${left}`));
  assert.ok(input.tools.find((t:any)=>t.name==='reflect_component').description.includes('workflow-ts-v1'));left--;seen++;
  return {role:'assistant',stopReason:'toolUse',usage:{},content:[{type:'toolCall',id:`r${seen}`,name:seen===1?'read_process_evidence':'finish_evolution',arguments:seen===1?{source:'public',limit:1}:{decision:'no_change',note:'done'}}]};
 }));assert.equal(seen,2);
});
