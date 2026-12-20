import assert from "node:assert/strict";
import test from "node:test";
import { buildCompactDossier, COMPACT_DOSSIER_LIMITS, type Track } from "../packages/cognitive-harness/src/kernel/host_pi_compact_dossier.ts";

const tracks: Track[] = ["engineering_l1_l3", "strategy_l4_l5"];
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
