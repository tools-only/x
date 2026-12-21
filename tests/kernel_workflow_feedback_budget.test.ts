import assert from "node:assert/strict";
import test from "node:test";
import { buildComponentRegistry, buildCompactDossier, formatExperimentOutcome, COMPACT_DOSSIER_LIMITS, type Track } from "../packages/cognitive-harness/src/kernel/host_pi_compact_dossier.ts";
import { pageProcessEvidence } from "../packages/cognitive-harness/src/kernel/host_pi.ts";

const tracks: Track[] = ["engineering_l1_l3", "strategy_l4_l5"];
test('both reviews expose configured allocation floor and retain legacy defaults', () => {
 for (const track of tracks) {
  const input: any = fixture(track, []);
  input.maxToolCallsPerUnit = 24;
  input.minToolCallsPerUnit = 1;
  input.effectiveMaxToolCalls = () => 3;
  assert.deepEqual(JSON.parse(buildCompactDossier(input)).cadence_and_budget.unit_turn_budget,
   {default:24,effective:3,range:[1,48]});
  delete input.minToolCallsPerUnit;
  assert.deepEqual(JSON.parse(buildCompactDossier(input)).cadence_and_budget.unit_turn_budget.range,[24,48]);
 }
});
test('both compact tracks preserve host review facts without semantic judgment', () => {
 for (const track of tracks) {
  const input: any = fixture(track, []);
  input.decisionFacts = {reviews_completed: 6, reviews_with_changes: 4,
   consecutive_reviews_without_change: 0,
   repeated_state_churn: {name: 'method_notes', revisions_without_mechanism: 3}};
  assert.deepEqual(JSON.parse(buildCompactDossier(input)).decision_facts, input.decisionFacts);
  delete input.decisionFacts;
  assert.equal(JSON.parse(buildCompactDossier(input)).decision_facts, undefined);
 }
});
test('component publication timing remains distinct from zero exposure and missing history', () => {
 const live = [{kind:'memory',name:'new_method',version:1}, {kind:'memory',name:'legacy',version:1}];
 const result = buildComponentRegistry({live, attribution:[], roleOf:()=>undefined,
   componentVersions:[{component:'memory/new_method',version:1,publication_sequence:12}]}).components;
 assert.equal(result[0].publication_sequence,12);
 assert.equal(result[0].shown,0);
 assert.equal(result[1].publication_sequence,undefined);
});
test('engineering keeps conflicting self-report separate from measured execution without judging it', () => {
 const input: any = fixture('engineering_l1_l3', []);
 const measured = {wall_seconds: 347.2822, admitted_model_requests: 19};
 input.boundary.receipt = {decision: 'one probe, 2 requests', hypothesis: 'method validated', task_execution: measured};
 const receipt = JSON.parse(buildCompactDossier(input)).latest_receipt;
 assert.deepEqual(receipt.submitter_report, {decision: 'one probe, 2 requests', hypothesis: 'method validated'});
 assert.deepEqual(receipt.task_execution, measured);
 assert.match(receipt.submitter_report_status, /not verified/);
 assert.equal(receipt.decision, undefined);
 assert.equal(receipt.hypothesis, undefined);
 input.boundary.receipt = {valid: true};
 const legacy = JSON.parse(buildCompactDossier(input)).latest_receipt;
 assert.equal(legacy.task_execution, undefined);
 assert.equal(legacy.submitter_report_status, undefined);
});
test("both reviews preserve same-instance candidate identities and precise scores", () => {
 for (const track of tracks) {
  const input: any = fixture(track, []);
  const portfolio = {instance_id: "a", candidates: [{candidate_id: "a1", metrics: {nmse: 1e-32, complexity: 4}}, {candidate_id: "a2", parent_id: "a1", metrics: {nmse: 2e-32, complexity: 3}}], pareto_candidate_ids: ["a1", "a2"]};
  input.brief = {candidate_portfolio: portfolio};
  assert.deepEqual(JSON.parse(buildCompactDossier(input)).candidate_portfolio, portfolio);
  input.brief = {};
  assert.equal(JSON.parse(buildCompactDossier(input)).candidate_portfolio, undefined);
 }
});
test("both reviews distinguish end-to-end task cost from tool time and missing historical cost", () => {
  for (const track of tracks) {
    const input: any = fixture(track, []);
    const measured = { wall_seconds: 140.5, admitted_model_requests: 6, scope: "input through submission" };
    input.boundary.receipt = { task_execution: measured };
    input.unitToolSummary = { task_tool_wall_s: 0.2, calls: 4, unknown_duration_tools: 0, by_tool: [] };
    const dossier = JSON.parse(buildCompactDossier(input));
    assert.deepEqual(dossier.cadence_and_budget.last_task_execution, measured);
    assert.equal(dossier.cadence_and_budget.last_task_tool_wall_s, 0.2);
    delete input.boundary.receipt.task_execution;
    assert.equal(JSON.parse(buildCompactDossier(input)).cadence_and_budget.last_task_execution, undefined);
  }
});
test("strategy without domain ledger preserves public outcome identities and incomparable scores", () => {
  const input: any = fixture("strategy_l4_l5", []);
  input.boundary.task = { goalSummary: "Solve independent tasks" };
  input.historyEvents = [
    { type: "input", sequence: 1 },
    { type: "receipt", sequence: 2, receipt: { iteration: 1, valid: false, score: -1e-32, progress_comparable: false, hypothesis: "I tested it" } },
    { type: "input", sequence: 3 },
    { type: "receipt", sequence: 4, receipt: { iteration: 2, valid: true, score: 0 } },
    { type: "receipt", sequence: 22, receipt: { score: 99 } },
  ];
  const dossier = JSON.parse(buildCompactDossier(input));
  assert.equal(dossier.task_anchor, "Solve independent tasks");
  assert.equal(dossier.recent_public_outcomes.length, 2);
  assert.equal(dossier.recent_public_outcomes[0].input_event_sequence, 1);
  assert.equal(dossier.recent_public_outcomes[1].input_event_sequence, 3);
  assert.equal(dossier.recent_public_outcomes[0].score, -1e-32);
  assert.equal(dossier.recent_public_outcomes[0].progress_comparable, false);
  assert.equal(dossier.recent_public_outcomes[0].submitter_report, "I tested it");
  assert.equal(dossier.recent_public_outcomes[0].delta_best, undefined);
  input.brief = { trajectory_rows: [{ iter: 1, score: 1 }] };
  assert.equal(JSON.parse(buildCompactDossier(input)).recent_public_outcomes, undefined);
});
function fixture(track: Track, events: Record<string, any>[]) {
  return {
    passTrack: track, passSignals: ["periodic"],
    boundary: { sequence: 20, cadenceSnapshot: { review_boundary: 2 }, policy: {}, task: { prompt: "Continue the task" } },
    brief: {}, evidence: {}, reviews: [], checks: [], findings: [], processEvents: events,
    system: { store: { list: () => [] }, componentAttribution: () => [], control: { getControls: () => ({}) },
      continuity: { snapshot: () => ({}) } },
    roleOf: () => undefined, unitMetaByIndex: new Map(), lastTaskSequence: 1,
    root: ".", records: () => [],
  };
}
test("M1: both ADAPT tracks share recent plan, submitter and receipt facts without semantic verdicts", () => {
  const outcomes = [
    { id: "old", status: "resolved", test: "old" },
    { id: "skipped", status: "resolved", test: "reduce budget", submitted_hypothesis: "skipped; budget unchanged", receipt_status: "executed", valid: true },
    { id: "different", status: "resolved", test: "fit constants", submitted_hypothesis: "different experiment", receipt_status: "executed", score: 3 },
    { id: "legacy", status: "resolved" },
    { id: "expired", status: "expired", test: '"\\\n'.repeat(200), submitted_hypothesis: "duplicate ".repeat(100) },
  ];
  const projected: any[] = [];
  const before = JSON.stringify(outcomes);
  for (const track of tracks) {
    const input = { ...fixture(track, []), experimentOutcomes: outcomes };
    const output = buildCompactDossier(input);
    assert.ok(output.length <= COMPACT_DOSSIER_LIMITS[track]);
    const dossier = JSON.parse(output);
    const rows = track === "engineering_l1_l3" ? dossier.recent_experiments : dossier.l4_and_continuity.recent_experiments;
    assert.deepEqual(rows, outcomes.slice(-4).map(formatExperimentOutcome));
    assert.equal(rows.length, 4);
    assert.match(rows[0], /submitter:skipped; budget unchanged/);
    assert.match(rows[1], /submitter:different experiment/);
    assert.match(rows[2], /execution unconfirmed/);
    assert.ok(rows[3].includes("duplicate ".repeat(100).trim()));
    assert.match(dossier.experiment_facts, /resolved=settled only/);
    assert.match(dossier.experiment_facts, /receipt=submission status, not evidence that plan ran or hypothesis held/);
    projected.push(rows);
    const empty = JSON.parse(buildCompactDossier(fixture(track, [])));
    assert.equal(empty.experiment_facts, undefined, "no experiments adds no reminder");
    assert.equal(empty.recent_experiments, undefined);
  }
  assert.deepEqual(projected[0], projected[1]);
  assert.equal(JSON.stringify(outcomes), before);
});

function step(overrides: Record<string, any> = {}) {
  return { type: "workflow_solve_step", sequence: 4, input_sequence: 3, workflow_call: 2,
    run_id: "fixture", process_instance: "12345678-1234-1234-1234-123456789abc",
    component: "unit_prep", version: 1, hash: "0123456789abcdef".repeat(4), tools: [{ tool: "probe", ok: true }],
    materials: [{ kind: "skill", name: "mounted_skill", version: 2, status: "mounted" },
      { kind: "skill", name: "missing_skill", status: "missing" }],
    skills: ["mounted_skill", "missing_skill", "legacy_skill", "legacy_skill"], ...overrides };
}
function outcome(preparation: Record<string, any>) {
  return { ...preparation, type: "workflow_unit_outcome", sequence: 8, boundary: "b2",
    executed: "submitted", settled: true, verdict: "rejected", duplicate: true };
}
function recover(events: Record<string, any>[], recovery: Record<string, any>) {
  // Same process-source filtering and forward offset semantics as read_process_evidence.
  assert.deepEqual(Object.keys(recovery).sort(), ["event_type", "limit", "offset", "raw", "source", "tool"]);
  assert.equal(recovery.tool, "read_process_evidence");
  assert.equal(recovery.source, "process");
  assert.equal(recovery.raw, true);
  return events.filter(event => event.sequence <= 20).filter(event => event.type === recovery.event_type)
    .slice(recovery.offset, recovery.offset + recovery.limit)[0];
}

for (const track of tracks) {
  test(`${track}: normal feedback deduplicates skills and keeps exact preparation recovery`, () => {
    const preparation = step();
    const events = [step({ sequence: 1, input_sequence: 0 }), { type: "tool", sequence: 2 }, preparation,
      outcome(preparation), { type: "workflow_schedule", sequence: 8, boundary: "b2", component: "scheduler", version: 3,
        hash: "abcdef012345", due: true, after_settle: "missing" }];
    const input = fixture(track, events);
    const before = JSON.stringify(events);
    const output = buildCompactDossier(input);
    const use = JSON.parse(output).workflow_use;
    assert.ok(output.length <= COMPACT_DOSSIER_LIMITS[track]);
    assert.equal(use.component, "unit_prep@v1#01234567");
    assert.equal(use.prepared, "tools probe; mounted skill/mounted_skill@v2; unavailable skill/missing_skill:missing; skills legacy_skill");
    assert.equal(use.executed, "submitted");
    assert.equal(use.settlement, "settled rejected duplicate");
    assert.equal(use.schedule, "scheduler@v3#abcdef01 due=true after_settle=missing");
    assert.equal(use.last_boundary, 3);
    assert.equal(recover(events, use.recovery), preparation);
    assert.equal(JSON.stringify(events), before, "projection must not mutate source evidence");
  });

  test(`${track}: huge preparation is locally bounded before global trimming`, () => {
    const preparation = step({ tools: Array.from({ length: 300 }, (_, i) => ({ tool: `probe_${i}_${"x".repeat(90)}` })) });
    const events = [preparation, outcome(preparation)];
    const output = buildCompactDossier(fixture(track, events));
    const dossier = JSON.parse(output);
    assert.ok(output.length <= COMPACT_DOSSIER_LIMITS[track]);
    assert.equal(dossier.workflow_use.prepared.length, 480);
    assert.ok(dossier.workflow_use.prepared.endsWith("…"));
    assert.equal(dossier.task_anchor, "Continue the task", "large preparation must not evict normal context");
    assert.equal(recover(events, dossier.workflow_use.recovery), preparation);
  });

  test(`${track}: whole-section pressure preserves identity, outcome and recovery`, () => {
    const preparation = step();
    const events = [preparation, outcome(preparation)];
    const input: Record<string, any> = fixture(track, events);
    input.passSignals = ["s".repeat(20000)];
    input.boundary.cadenceSnapshot = { huge: "c".repeat(20000) };
    input.brief = { budget_facts: { huge: "b".repeat(20000) } };
    input.pass1Handoff = "h".repeat(20000);
    const output = buildCompactDossier(input);
    const use = JSON.parse(output).workflow_use;
    assert.ok(output.length <= COMPACT_DOSSIER_LIMITS[track]);
    assert.equal(use.component, "unit_prep@v1#01234567");
    assert.equal(use.executed, "submitted");
    assert.equal(use.settlement, "settled rejected duplicate");
    assert.equal(use.last_boundary, 3);
    assert.equal(use.prepared, undefined);
    assert.equal(recover(events, use.recovery), preparation);
  });

  test(`${track}: newer and legacy preparations remain unknown under pressure`, () => {
    for (const identity of [{ input_sequence: 9, workflow_call: 4 }, { input_sequence: undefined, workflow_call: undefined }]) {
      const previous = step();
      const preparation = step({ sequence: 10, ...identity });
      const events = [previous, outcome(previous), preparation];
      const input: Record<string, any> = fixture(track, events);
      input.pass1Handoff = "h".repeat(30000);
      const output = buildCompactDossier(input);
      const use = JSON.parse(output).workflow_use;
      assert.ok(output.length <= COMPACT_DOSSIER_LIMITS[track]);
      assert.equal(use.executed, "unknown");
      assert.equal(use.settlement, undefined);
      assert.equal(use.schedule, undefined);
      assert.equal(recover(events, use.recovery), preparation);
    }
  });

  test(`${track}: oversized escaped feedback cannot defeat the hard cap`, () => {
    const preparation = step({ component: "\u0001".repeat(20000), pin_id: "p".repeat(20000) });
    const result = { ...outcome(preparation), executed: "\u0001".repeat(20000), verdict: "\u0001".repeat(20000) };
    const events = [preparation, result];
    const input: Record<string, any> = fixture(track, events);
    input.pass1Handoff = "h".repeat(30000);
    const output = buildCompactDossier(input);
    const use = JSON.parse(output).workflow_use;
    assert.ok(output.length <= COMPACT_DOSSIER_LIMITS[track]);
    assert.ok(use.component.endsWith("@v1#01234567"), "version/hash survive a clipped name");
    assert.equal(use.executed.length, 80);
    assert.equal(use.settlement.length, 120);
    assert.equal(recover(events, use.recovery), preparation);
  });

  test(`${track}: absent workflow evidence adds no feedback`, () => {
    assert.equal(JSON.parse(buildCompactDossier(fixture(track, []))).workflow_use, undefined);
  });
}

test('missing or malformed exact preparation identities remain unknown', () => {
  for (const track of tracks) for (const identity of [{hash:undefined},{hash:'short'},{version:undefined},{input_sequence:null},{workflow_call:null},{workflow_call:0}]) {
    const preparation=step(identity);
    const dossier=JSON.parse(buildCompactDossier(fixture(track,[preparation,outcome(preparation)])));
    assert.equal(dossier.workflow_use.executed,'unknown');
    assert.equal(dossier.workflow_use.settlement,undefined);
  }
});

test('different runs/processes and legacy missing identities never borrow an outcome',()=>{
 for(const delta of [{run_id:'other'},{process_instance:'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'}]){
  const preparation=step();const result={...outcome(preparation),...delta};
  const use=JSON.parse(buildCompactDossier(fixture('strategy_l4_l5',[preparation,result]))).workflow_use;
  assert.equal(use.executed,'unknown');assert.equal(use.settlement,undefined);
 }
 for(const delta of [{run_id:undefined},{process_instance:undefined},{process_instance:'invalid'}]){
  const preparation=step(delta);
  const use=JSON.parse(buildCompactDossier(fixture('strategy_l4_l5',[preparation,outcome(preparation)]))).workflow_use;
  assert.equal(use.executed,'unknown');assert.match(use.tool_evidence.identity_status,/not unique/);
 }
});

test('shared settled tool facts isolate input and retain objective outcomes without semantic inference',()=>{
 for(const track of tracks){
  for(const evaluator of [false,true]){
   const events=[{type:'tool',sequence:1,input_sequence:1,tool:'sr_evaluate',ok:true},
    {type:'tool',sequence:3,input_sequence:3,tool:'python',ok:true},
    {type:'tool',sequence:3,input_sequence:3,tool:'python',ok:false},
    {type:'tool',sequence:3,input_sequence:3,tool:'python'},
    ...(evaluator?[{type:'tool',sequence:3,input_sequence:3,tool:'sr_evaluate',ok:true}]:[])];
   const input:any=fixture(track,events);input.boundary={...input.boundary,sequence:4,receipt:{status:'executed'}};
   input.historyEvents=[{type:'input',sequence:1},{type:'receipt',sequence:2},{type:'input',sequence:3}];
   input.pass1Handoff={text:'optional'.repeat(20000)};
   const output=buildCompactDossier(input);assert.ok(output.length<=COMPACT_DOSSIER_LIMITS[track]);
   const facts=JSON.parse(output).settled_tool_calls;assert.equal(facts.input_event_sequence,3);
   assert.equal(facts.observed_calls,evaluator?4:3);
   assert.deepEqual(facts.by_tool[0],{tool:'python',calls:3,succeeded:1,failed:1,unknown:1});
   assert.equal(facts.by_tool.some((row:any)=>row.tool==='sr_evaluate'),evaluator);
   assert.match(facts.coverage,/completeness unknown/);assert.match(facts.coverage,/equivalent validation inside Python/);
   const {tool,...cursor}=facts.recovery;assert.equal(tool,'read_process_evidence');
   const filtered=events.filter(event=>event.sequence<=4&&event.type===cursor.event_type&&event.input_sequence===cursor.input_sequence);
   assert.equal(pageProcessEvidence(filtered,cursor,event=>event).records.length,evaluator?4:3);
   const missing=JSON.parse(buildCompactDossier({...input,historyEvents:[]})).settled_tool_calls;assert.equal(missing.status,'unknown');assert.equal(missing.recovery,undefined);
   const empty=JSON.parse(buildCompactDossier({...input,processEvents:[]})).settled_tool_calls;assert.equal(empty.status,'unknown');assert.equal(empty.observed_calls,0);
  }
 }
});

test('nested bound receipts remain visible without inflating outer counts',()=>{
 for(const track of tracks){
  const calls=[{name:'loader',ok:false,source_sha256:'a'.repeat(64),error:'not JSON serializable'},
   {name:'loader',ok:true,source_sha256:'b'.repeat(64),result_text:'{"valid":false}',result_chars:15,result_truncated:false}];
  const event={type:'tool',sequence:3,input_sequence:3,tool:'python',call_id:'parent',ok:true,
   result:{content:[{type:'text',text:JSON.stringify({invocations:calls})}]}};
  const input:any=fixture(track,[event,{...event,input_sequence:1}]);
  input.boundary={...input.boundary,sequence:4,receipt:{status:'executed'}};
  input.historyEvents=[{type:'input',sequence:3}];
  const facts=JSON.parse(buildCompactDossier(input)).settled_tool_calls;
  assert.equal(facts.observed_calls,1);
  assert.equal(facts.by_tool[0].succeeded,1);
  assert.equal(facts.nested_bound_calls.length,2);
  assert.equal(facts.nested_bound_calls[0].ok,false);
  assert.equal(facts.nested_bound_calls[0].parent_call_id,'parent');
  assert.equal(facts.nested_bound_calls[1].source_sha256,'b'.repeat(64));
  assert.equal(facts.nested_bound_calls[1].invocation_index,1);
  assert.equal(facts.nested_bound_calls[1].result_text,'{"valid":false}');
  assert.equal(facts.nested_bound_calls[1].result_truncated,false);
  assert.equal(facts.nested_bound_calls[1].recovery.offset,0);
  input.processEvents=[{...event,result:{content:[{type:'text',text:'malformed'}]}}];
  assert.equal(JSON.parse(buildCompactDossier(input)).settled_tool_calls.nested_bound_calls,undefined);
 }
});

test('M1 ordinary complete facts survive oversized optional sections',()=>{
 for(const track of tracks){
  const field='ordinary public statement '.repeat(12);
  const outcome={id:'exp@2',status:'resolved',hypothesis:field,test:field,expected:field,falsifier:field,submitted_hypothesis:field};
  const input:any=fixture(track,[]);input.experimentOutcomes=Array.from({length:4},()=>({...outcome}));
  input.pass1Handoff={text:'optional'.repeat(30000)};
  const output=buildCompactDossier(input);assert.ok(output.length<=COMPACT_DOSSIER_LIMITS[track]);
  const dossier=JSON.parse(output);const rows=dossier.recent_experiments??dossier.l4_and_continuity.recent_experiments;
  assert.deepEqual(rows,input.experimentOutcomes.map(formatExperimentOutcome));assert.doesNotMatch(rows.join(''),/truncated/);
  assert.ok(dossier.experiment_facts);
 }
});

test('M1 extreme escaped fields keep explicit truncation, recovery and dossier cap',()=>{
 for(const track of tracks){
  const huge='\u0001'.repeat(5000);const pin={type:'experiment_pinned',sequence:2,id:'exp@2',test:huge,hypothesis:huge,expected:huge,falsifier:huge};
  const input:any=fixture(track,[pin]);input.experimentOutcomes=Array.from({length:4},()=>({...pin,status:'resolved',submitted_hypothesis:huge}));
  input.brief={};input.system.facts={list:()=>[{kind:'confirmed',text:'optional'.repeat(20000)}]};
  const output=buildCompactDossier(input);assert.ok(output.length<=COMPACT_DOSSIER_LIMITS[track]);
  const dossier=JSON.parse(output);assert.equal(dossier.experiment_plan_evidence.length,4);
  assert.ok(dossier.experiment_plan_evidence.every((row:any)=>row.recovery));
  const rows=dossier.recent_experiments??dossier.l4_and_continuity.recent_experiments;
  assert.equal(rows.length,4);assert.ok(rows.every((row:string)=>row.includes('truncated')));
 }
});

test('M1 plan recovery is unique within boundary, bounded to four and restores long original fields',()=>{
 const pin={type:'experiment_pinned',sequence:2,id:'exp@2',test:'Submit the verified expression: '.repeat(700),hypothesis:'public hypothesis',expected:'public expectation'};
 for(const track of tracks){
  const input:any=fixture(track,[pin,{...pin,sequence:21}]);
  input.experimentOutcomes=[{id:'older'}, {id:'missing'}, {id:'short',test:'check'}, {id:'legacy'}, {id:'exp@2',test:pin.test,status:'resolved'}];
  const text=buildCompactDossier(input);assert.ok(text.length<=COMPACT_DOSSIER_LIMITS[track]);
  const rows=JSON.parse(text).experiment_plan_evidence;assert.equal(rows.length,4);
  assert.equal(rows[0].status,'unknown');assert.equal(rows[0].recovery,undefined);
  const row=rows[3];assert.equal(row.status,'recoverable');assert.equal(row.plan_text_truncated,true);
  const {tool,...cursor}=row.recovery;assert.equal(tool,'read_process_evidence');
  const filtered=input.processEvents.filter((event:any)=>event.sequence<=20&&event.type===cursor.event_type);
  let args:any=cursor;let restored='';
  for(let i=0;i<100;i++){const page=pageProcessEvidence(filtered,args,record=>record);assert.ok(JSON.stringify(page).length<=6000);
   restored+=page.records[0].json_fragment;if(!page.recovery)break;args=page.recovery;}
  assert.deepEqual(JSON.parse(restored),pin);
  const duplicate=JSON.parse(buildCompactDossier({...input,processEvents:[pin,{...pin,sequence:4}]})).experiment_plan_evidence[3];
  assert.equal(duplicate.status,'unknown');assert.equal(duplicate.recovery,undefined);
  const future=JSON.parse(buildCompactDossier({...input,processEvents:[{...pin,sequence:21}]})).experiment_plan_evidence[3];
  assert.equal(future.status,'unknown');assert.equal(future.recovery,undefined);
 }
});

test('shared submission recovery selects exact action/input and follows oversized pages',()=>{
 const submit={type:'tool',sequence:5,input_sequence:5,tool:'submit_candidate',call_id:'call-exact',submission:true,ok:true,
   args:{action:{content:'actual-public-value-'.repeat(900)}},result:{details:{action_id:'action-2',candidate:{content:'actual'}}}};
 for(const track of tracks){
  const events=[{...submit,input_sequence:3}, {...submit,result:{details:{action_id:'action-other'}}},submit,{type:'usage',sequence:6}];
  const input:any=fixture(track,events);input.boundary={...input.boundary,sequence:6,receipt:{action_id:'action-2'}};
  input.historyEvents=[{type:'input',sequence:3},{type:'receipt',sequence:4},{type:'input',sequence:5}];
  const output=buildCompactDossier(input);assert.ok(output.length<=COMPACT_DOSSIER_LIMITS[track]);
  const evidence=JSON.parse(output).submission_evidence;assert.equal(evidence.status,'unique');assert.equal(evidence.call_id,'call-exact');
  const {tool,...cursor}=evidence.recovery;assert.equal(tool,'read_process_evidence');
  const filtered=events.filter(event=>event.sequence<=6&&event.type===cursor.event_type&&(event as any).input_sequence===cursor.input_sequence);
  assert.equal(cursor.offset,1);
  let args:any=cursor;let restored='';
  for(let i=0;i<100;i++){const page=pageProcessEvidence(filtered,args,record=>record);assert.ok(JSON.stringify(page).length<=6000);
   restored+=page.records[0].json_fragment;if(!page.recovery)break;args=page.recovery;}
  assert.deepEqual(JSON.parse(restored),submit);
  for(const bad of [[],[submit,submit],[{...submit,input_sequence:3}],[{...submit,ok:false}],[{...submit,submission:false}],[{...submit,result:{isError:true,details:{action_id:'action-2'}}}]]){
   const rejected=JSON.parse(buildCompactDossier({...input,processEvents:bad})).submission_evidence;
   assert.equal(rejected.status,'unknown');assert.equal(rejected.recovery,undefined);
  }
  for(const delta of [{boundary:{...input.boundary,receipt:{}}},{historyEvents:[]}]){
   const rejected=JSON.parse(buildCompactDossier({...input,...delta})).submission_evidence;
   assert.equal(rejected.status,'unknown');assert.equal(rejected.recovery,undefined);
  }
 }
});

test('receipt presentation uses synchronized event identities, never task arithmetic',()=>{
 for(const [inputSequence,receiptSequence] of [[5,6],[14,23]]) {
  const input:any=fixture('engineering_l1_l3',[]);
  input.boundary={...input.boundary,sequence:receiptSequence,receipt:{iteration:99,status:'executed',valid:true}};
  input.historyEvents=[{type:'input',sequence:1},{type:'receipt',sequence:2},{type:'input',sequence:inputSequence},{type:'receipt',sequence:receiptSequence},{type:'input',sequence:receiptSequence+1}];
  const dossier=JSON.parse(buildCompactDossier(input));
  assert.equal(dossier.latest_receipt.input_event_sequence,inputSequence);
  assert.equal(dossier.latest_receipt.receipt_event_sequence,receiptSequence);
  assert.equal(dossier.latest_receipt.iter,99);
  assert.equal(dossier.workflow_use,undefined);
 }
 const input:any=fixture('engineering_l1_l3',[]);input.boundary.receipt={status:'executed'};
 const dossier=JSON.parse(buildCompactDossier(input));
 assert.equal(dossier.latest_receipt.input_event_sequence,undefined,'missing history is not inferred from a receipt or task number');
});
