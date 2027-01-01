import assert from "node:assert/strict";
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { installPiHost, type PiHostOptions } from "../packages/cognitive-harness/src/kernel/host_pi.ts";

// 01-minimum-loop A1–A4 and B (five time points). The workflow below prepares a unit and is
// published through the ordinary ADAPT path; nothing here forces an extra `evolve` call.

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
          onEvents: ["invalid", "no_progress", "duplicate", "improved"],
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

const processEvents = (root: string) => readFileSync(join(root, "process-evidence.jsonl"), "utf8")
  .trim().split("\n").map(line => JSON.parse(line));

const readJson = (path: string) => JSON.parse(readFileSync(path, "utf8"));

/** Submit through the native tool; the returned action id is what the benchmark receipt names. */
async function submitAction(tools: Map<string, any>, toolCallId: string) {
  const sub = await tools.get("submit_candidate").execute(toolCallId, { action: { answer: "v" } });
  return String(sub.details.action_id);
}

async function unit(tools: Map<string, any>, commands: Map<string, any>, root: string,
  sequence: number, iteration: number, receipt: Record<string, unknown>, toolCallId = `call-${sequence}`) {
  appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence, type: "input", task: { prompt: "opt", iteration } }) + "\n");
  await commands.get("_cognitive_sync").handler(String(sequence));
  const actionId = await submitAction(tools, toolCallId);
  appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({
    sequence: sequence + 1, type: "receipt", receipt: { ...receipt, action_id: actionId, episode_complete: true, iteration },
  }) + "\n");
  await commands.get("_cognitive_sync").handler(String(sequence + 1));
  return actionId;
}

/** Publish `body` as the active workflow through ADAPT, then let the review finish. */
async function publishWorkflow(commands: Map<string, any>, body: string, extraDefines: Array<Record<string, unknown>> = []) {
  let step = 0;
  await commands.get("_cognitive_adapt").handler("", makeAdaptCtx(() => {
    step++;
    const define = extraDefines[step - 1];
    if (define) {
      return {
        role: "assistant", stopReason: "toolUse", usage: { input: 10, output: 10 },
        content: [{ type: "toolCall", id: `def_${step}`, name: "reflect_component", arguments: define }],
      };
    }
    if (step === extraDefines.length + 1) {
      return {
        role: "assistant", stopReason: "toolUse", usage: { input: 10, output: 10 },
        content: [{
          type: "toolCall", id: "def_wf", name: "reflect_component",
          arguments: { op: "define", kind: "orchestration", name: "unit_prep_wf", summary: "prepare each unit", body },
        }],
      };
    }
    return {
      role: "assistant", stopReason: "toolUse", usage: { input: 10, output: 5 },
      content: [{ type: "toolCall", id: "fin", name: "finish_evolution", arguments: { decision: "evolved", note: "workflow published" } }],
    };
  }));
}

test("declarative allowConsult=false blocks provider calls and retirement restores consult", async () => {
  const root = mkdtempSync(join(tmpdir(), "consult-control-"));
  const { tools } = makeHost({ root, consultPolicy: { allowTransient: true, maxPerUnit: 1 } });
  const published = await tools.get("reflect_component").execute("policy", {
    op: "define", kind: "orchestration", name: "consult_policy",
    body: JSON.stringify({ goal: "work", policy: { controls: { allowConsult: false } } }),
  });
  assert.equal(Boolean(published.isError), false, JSON.stringify(published));
  let calls = 0;
  const ctx = makeAdaptCtx(() => {
    calls++;
    return { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "answer" }], usage: {} };
  });
  const denied = await tools.get("consult").execute("denied", { question: "check" }, undefined, undefined, ctx);
  assert.equal(Boolean(denied.isError), true, "explicit false must reject consult");
  assert.equal(calls, 0, "rejection must happen before provider dispatch");
  const consumed = processEvents(root).find(event => event.type === "control_consumption");
  assert.equal(consumed.control, "allowConsult");
  assert.equal(consumed.component.name, "consult_policy");
  assert.equal(consumed.component.version, 1);
  const retired = await tools.get("reflect_component").execute("retire", { op: "retire", kind: "orchestration", name: "consult_policy" });
  assert.equal(Boolean(retired.isError), false, JSON.stringify(retired));
  const allowed = await tools.get("consult").execute("allowed", { question: "check" }, undefined, undefined, ctx);
  assert.equal(Boolean(allowed.isError), false, JSON.stringify(allowed));
  assert.equal(calls, 1, "denied calls must not consume the unit allowance");
});

test("consumed declarative control reaches settlement with frozen version", async () => {
  const root = mkdtempSync(join(tmpdir(), "control-outcome-"));
  const { tools, hooks, commands } = makeHost({ root, workspacePolicy: { workspaceRoot: root, maxToolCallsPerUnit: 1 } });
  appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 1, type: "input", task: { iteration: 1 } }) + "\n");
  await commands.get("_cognitive_sync").handler("1");
  const change = async (op: string, cap: number) => tools.get("reflect_component").execute(op, {
    op, kind: "orchestration", name: "budget_owner", body: JSON.stringify({ policy: { controls: { unitTurnBudget: cap } } }),
  });
  assert.equal(Boolean((await change("define", 2)).isError), false);
  await hooks.get("tool_call")({ toolName: "bash", input: { command: "echo one" } });
  await hooks.get("tool_call")({ toolName: "bash", input: { command: "echo two" } });
  assert.equal(Boolean((await change("redefine", 1)).isError), false);
  const actionId = await submitAction(tools, "sub");
  appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 2, type: "receipt", receipt: {
    iteration: 1, action_id: actionId, status: "executed", valid: true, episode_complete: true,
  } }) + "\n");
  await commands.get("_cognitive_sync").handler("2");
  const events = readFileSync(join(root, "events.jsonl"), "utf8").trim().split(/\r?\n/).map(line => JSON.parse(line));
  const outcome = events.find(event => event.kind === "unit_outcome");
  const attributed = outcome.payload.domainFacts.components.find((item: any) => item.name === "budget_owner");
  assert.equal(attributed.version, 1);
  assert.equal(attributed.interventions, 1);
  assert.equal(attributed.changed_action, true);
});

const solveOnly = [
  "// workflow-ts-v1",
  "export async function solveStep(ctx) {",
  '  await ctx.step({ instruction: "prepare the unit" });',
  "  return { ok: true };",
  "}",
].join("\n");

const solveWithQuietAfterSettle = [
  "// workflow-ts-v1",
  "export async function solveStep(ctx) {",
  '  await ctx.step({ instruction: "prepare the unit" });',
  "  return { ok: true };",
  "}",
  "export async function afterSettle(outcome, ctx) {",
  "  return { ok: true, valid: outcome.valid };",
  "}",
].join("\n");

const solveWithEvolvingAfterSettle = [
  "// workflow-ts-v1",
  "export async function solveStep(ctx) {",
  '  await ctx.step({ instruction: "prepare the unit" });',
  "  return { ok: true };",
  "}",
  "export async function afterSettle(outcome, ctx) {",
  '  if (!outcome.valid) await ctx.evolve({ trigger: "invalid" });',
  "  return { ok: true };",
  "}",
].join("\n");

test("MWLE workflow use requires successful TASK execution, not preparation alone", async () => {
  for (const execute of ["none", "failed", "success"]) {
    const root = mkdtempSync(join(tmpdir(), "workflow-mwle-use-"));
    const ws = join(root, "ws");
    mkdirSync(ws, { recursive: true });
    const { tools, commands, hooks } = makeHost({ root, workspaceRoot: ws, evolutionPolicyMode: "mwle" });
    await unit(tools, commands, root, 1, 1, { status: "rejected", valid: false });
    await publishWorkflow(commands, solveOnly);
    appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 3, type: "input", task: { prompt: "opt", iteration: 2 } }) + "\n");
    await commands.get("_cognitive_sync").handler("3");
    assert.ok(processEvents(root).some(e => e.type === "workflow_solve_step"));
    if (execute !== "none") {
      await hooks.get("tool_execution_start")({ toolCallId: "native-task", toolName: "bash", args: { command: "echo ok" } });
      await hooks.get("tool_execution_end")({ toolCallId: "native-task", toolName: "bash", isError: execute === "failed", result: { content: [{ type: "text", text: "ok" }] } });
    }
    const pending = readJson(join(root, "evolution-policy-state.json")).pending;
    // Settlement uses the same invocation-time identities; observing before receipt must remain pending.
    assert.equal(pending.layers.includes("L5"), true);
    const actionId = await submitAction(tools, "sub");
    appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 4, type: "receipt", receipt: { action_id: actionId, status: "executed", episode_complete: true, iteration: 2 } }) + "\n");
    await commands.get("_cognitive_sync").handler("4");
    assert.equal(readJson(join(root, "evolution-policy-state.json")).pending.window_invoked, execute === "success");
    await hooks.get("session_shutdown")({});
  }
});

test("A1/A2: a workflow without afterSettle no longer cancels the default review", async () => {
  const root = mkdtempSync(join(tmpdir(), "a1-missing-"));
  const ws = join(root, "ws");
  mkdirSync(ws, { recursive: true });
  const { tools, commands } = makeHost({ root, workspaceRoot: ws });
  // Unit 1 rejected triggers ADAPT, which publishes the workflow.
  await unit(tools, commands, root, 1, 1, { status: "rejected", valid: false });
  await publishWorkflow(commands, solveOnly);

  // Unit 2 runs solveStep (no afterSettle entrypoint) and its rejected receipt must still be due.
  await unit(tools, commands, root, 3, 2, { status: "rejected", valid: false });
  const sync4 = readJson(join(root, "sync-4.json"));
  assert.equal(sync4.adapt_due, true, "missing afterSettle must fall back to the default review");

  const schedule = processEvents(root).find(event => event.type === "workflow_schedule");
  assert.ok(schedule, "the Host records the scheduling decision");
  assert.equal(schedule.after_settle, "missing");
  assert.equal(schedule.due, true);
});

test("A1/A2: an executed afterSettle that requests nothing keeps the review silent", async () => {
  const root = mkdtempSync(join(tmpdir(), "a2-quiet-"));
  const ws = join(root, "ws");
  mkdirSync(ws, { recursive: true });
  const { tools, commands } = makeHost({ root, workspaceRoot: ws });
  await unit(tools, commands, root, 1, 1, { status: "rejected", valid: false });
  await publishWorkflow(commands, solveWithQuietAfterSettle);

  await unit(tools, commands, root, 3, 2, { status: "rejected", valid: false });
  const sync4 = readJson(join(root, "sync-4.json"));
  assert.equal(sync4.adapt_due, false, "an executed hook owns the schedule");

  const schedule = processEvents(root).find(event => event.type === "workflow_schedule");
  assert.equal(schedule.after_settle, "executed");
  assert.equal(schedule.due, false);
});

test("A1/A2: an afterSettle that requests evolution schedules the review", async () => {
  const root = mkdtempSync(join(tmpdir(), "a2-evolve-"));
  const ws = join(root, "ws");
  mkdirSync(ws, { recursive: true });
  const { tools, commands } = makeHost({ root, workspaceRoot: ws });
  await unit(tools, commands, root, 1, 1, { status: "rejected", valid: false });
  await publishWorkflow(commands, solveWithEvolvingAfterSettle);

  await unit(tools, commands, root, 3, 2, { status: "rejected", valid: false });
  const sync4 = readJson(join(root, "sync-4.json"));
  assert.equal(sync4.adapt_due, true);
});

test("A3/A4: solveStep ctx.evolve schedules a review when allowed and reports unconsumed when overridden or locked", async () => {
  const root = mkdtempSync(join(tmpdir(), "a4-request-"));
  const ws = join(root, "ws");
  mkdirSync(ws, { recursive: true });
  const { tools, commands } = makeHost({ root, workspaceRoot: ws,
    // Only invalid units ask for a review by default, so `due` here reflects the solveStep request alone.
    defaultEvolution: { mode: "on_events", onEvents: ["invalid"], maxRounds: 4 } });
  await unit(tools, commands, root, 1, 1, { status: "rejected", valid: false });
  await publishWorkflow(commands, [
    "// workflow-ts-v1",
    "export async function solveStep(ctx) {",
    '  await ctx.step({ instruction: "ask for a review" });',
    '  await ctx.evolve({ trigger: "manual", focus: ["check_gap"] });',
    "  return { ok: true };",
    "}",
  ].join("\n"));

  // A valid receipt with no improvement: the solveStep request now honestly schedules a review.
  await unit(tools, commands, root, 3, 2, { status: "executed", valid: true, improved: false });
  const sync4 = readJson(join(root, "sync-4.json"));
  assert.equal(sync4.adapt_due, true, "solveStep ctx.evolve must schedule a review when allowed");

  const events = processEvents(root);
  const request = events.find(event => event.type === "workflow_evolve_request");
  assert.ok(request, "the request is recorded on its own");
  assert.equal(request.pending, true);
  assert.equal(events.find(event => event.type === "workflow_unit_outcome").evolve_request_consumed, true);
  assert.ok(events.find(event => event.type === "workflow_evolve_consumed"), "consumed request is recorded");
  assert.equal(events.find(event => event.type === "workflow_evolve_unconsumed"), undefined);

  // When locked to periodic cadence, solveStep ctx.evolve refuses honestly instead of returning scheduled:true.
  const lockedRoot = mkdtempSync(join(tmpdir(), "a4-locked-"));
  const lockedWs = join(lockedRoot, "ws");
  mkdirSync(lockedWs, { recursive: true });
  const locked = makeHost({ root: lockedRoot, workspaceRoot: lockedWs,
    defaultEvolution: { mode: "periodic", everyNUnits: 2, lockPeriodic: true, maxRounds: 4 } });
  await unit(locked.tools, locked.commands, lockedRoot, 1, 1, { status: "executed", valid: true, improved: true });
  await unit(locked.tools, locked.commands, lockedRoot, 3, 2, { status: "executed", valid: true, improved: true });
  assert.equal(readJson(join(lockedRoot, "sync-4.json")).adapt_due, true, "periodic boundary 2 opens ADAPT to publish workflow");
  await publishWorkflow(locked.commands, [
    "// workflow-ts-v1",
    "export async function solveStep(ctx) {",
    '  await ctx.step({ instruction: "ask for a review" });',
    '  const r = await ctx.evolve({ trigger: "manual" });',
    '  await ctx.step({ instruction: "evolve_ok=" + String(r.ok) });',
    "  return { ok: true };",
    "}",
  ].join("\n"));
  // Unit 3 (odd boundary, not periodic): solveStep ctx.evolve must refuse honestly.
  await unit(locked.tools, locked.commands, lockedRoot, 5, 3, { status: "executed", valid: true, improved: false });
  const lockedSync6 = readJson(join(lockedRoot, "sync-6.json"));
  assert.equal(lockedSync6.adapt_due, false, "locked periodic cadence must not schedule solveStep evolve");
  const lockedEvents = processEvents(lockedRoot);
  const lockedReq = lockedEvents.find(event => event.type === "workflow_evolve_request");
  assert.ok(lockedReq);
  assert.equal(lockedReq.blocked_reason, "locked_periodic");
  assert.equal(lockedEvents.find(event => event.type === "workflow_unit_outcome").evolve_request_consumed, false);

  // When afterSettle explicitly runs and stays silent, solveStep ctx.evolve is honestly reported unconsumed.
  const ovRoot = mkdtempSync(join(tmpdir(), "a4-override-"));
  const ovWs = join(ovRoot, "ws");
  mkdirSync(ovWs, { recursive: true });
  const ov = makeHost({ root: ovRoot, workspaceRoot: ovWs,
    defaultEvolution: { mode: "on_events", onEvents: ["invalid"], maxRounds: 4 } });
  await unit(ov.tools, ov.commands, ovRoot, 1, 1, { status: "rejected", valid: false });
  await publishWorkflow(ov.commands, [
    "// workflow-ts-v1",
    "export async function solveStep(ctx) {",
    '  await ctx.step({ instruction: "ask" });',
    '  await ctx.evolve({ trigger: "manual" });',
    "  return { ok: true };",
    "}",
    "export async function afterSettle(_outcome, _ctx) { return { adapt: false }; }",
  ].join("\n"));
  await unit(ov.tools, ov.commands, ovRoot, 3, 2, { status: "executed", valid: true, improved: false });
  assert.equal(readJson(join(ovRoot, "sync-4.json")).adapt_due, false);
  const ovEvents = processEvents(ovRoot);
  assert.equal(ovEvents.find(event => event.type === "workflow_unit_outcome").evolve_request_consumed, false);
  assert.equal(ovEvents.find(event => event.type === "workflow_evolve_unconsumed").reason, "after_settle_override");

  // TASK request_evolution tool schedules when allowed and refuses honestly when locked.
  const reqRoot = mkdtempSync(join(tmpdir(), "a4-task-req-"));
  const reqWs = join(reqRoot, "ws");
  mkdirSync(reqWs, { recursive: true });
  const reqHost = makeHost({ root: reqRoot, workspaceRoot: reqWs,
    defaultEvolution: { mode: "on_events", onEvents: ["invalid"], maxRounds: 4 } });
  await unit(reqHost.tools, reqHost.commands, reqRoot, 1, 1, { status: "executed", valid: true, improved: true });
  appendFileSync(join(reqRoot, "public-events.jsonl"), JSON.stringify({ sequence: 3, type: "input", task: { prompt: "opt", iteration: 2 } }) + "\n");
  await reqHost.commands.get("_cognitive_sync").handler("3");
  const reqRes = await reqHost.tools.get("request_evolution").execute("req-1", { reason: "repeated formatting bugs", focus: ["checker"] });
  assert.equal(reqRes.isError, false);
  assert.equal(JSON.parse(reqRes.content[0].text).scheduled, true);
  const reqSub = await submitAction(reqHost.tools, "req-sub");
  appendFileSync(join(reqRoot, "public-events.jsonl"), JSON.stringify({ sequence: 4, type: "receipt", receipt: { action_id: reqSub, status: "executed", valid: true, improved: false, episode_complete: true, iteration: 2 } }) + "\n");
  await reqHost.commands.get("_cognitive_sync").handler("4");
  assert.equal(readJson(join(reqRoot, "sync-4.json")).adapt_due, true);
  assert.ok(readJson(join(reqRoot, "sync-4.json")).trigger_signals.includes("agent_requested"));
  const blockedRes = await locked.tools.get("request_evolution").execute("req-2", { reason: "want review" });
  assert.equal(blockedRes.isError, true);
  assert.equal(JSON.parse(blockedRes.content[0].text).scheduled, false);
});

test("B: preparation, execution, settlement, feedback and exit stay linked to one version", async () => {
  const root = mkdtempSync(join(tmpdir(), "b-five-"));
  const ws = join(root, "ws");
  mkdirSync(ws, { recursive: true });
  const { tools, hooks, commands } = makeHost({ root, workspaceRoot: ws });
  await unit(tools, commands, root, 1, 1, { status: "rejected", valid: false });

  const wfBody = [
    "// workflow-ts-v1",
    "export async function solveStep(ctx) {",
    "  const probe = await ctx.runTool('b_probe', { x: 2 });",
    "  await ctx.step({ skills: ['b_skill'], prompts: ['b_missing_prompt'], instruction: 'probe=' + JSON.stringify(probe.value) });",
    "  return { ok: true };",
    "}",
  ].join("\n");
  await publishWorkflow(commands, wfBody, [
    { op: "define", kind: "tool", name: "b_probe", summary: "quadruple", body: "def b_probe(args):\n    return {'quad': args.get('x', 0) * 4}\n" },
    { op: "define", kind: "skill", name: "b_skill", summary: "prep guide", when: "never", body: "Use the probe." },
  ]);

  // Unit 2: the workflow prepares the unit, then the TASK submits through the native tool.
  appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 3, type: "input", task: { prompt: "opt", iteration: 2 } }) + "\n");
  await commands.get("_cognitive_sync").handler("3");
  await hooks.get("before_agent_start")({ systemPrompt: "BASE" });

  // Preparation: version + hash + materials + tools are frozen at the boundary.
  const prepared = processEvents(root).find(event => event.type === "workflow_solve_step");
  assert.ok(prepared, "preparation is recorded");
  assert.equal(prepared.component, "unit_prep_wf");
  assert.equal(typeof prepared.hash, "string");
  assert.equal(prepared.input_sequence, 3);
  assert.equal(prepared.workflow_call, 1);
  assert.equal(prepared.tools[0].tool, "b_probe");
  const materials = prepared.materials as Array<Record<string, any>>;
  assert.ok(materials.some(material => material.kind === "skill" && material.name === "b_skill" && material.status === "resolved"));
  assert.ok(materials.some(material => material.kind === "prompt" && material.name === "b_missing_prompt" && material.status === "missing"));

  // Execution: the native submission call carries the frozen workflow identity.
  const actionId = await submitAction(tools, "call_sub");
  await hooks.get("tool_execution_start")({ toolCallId: "call_sub", toolName: "submit_candidate", args: {} });
  await hooks.get("tool_execution_end")({ toolCallId: "call_sub", toolName: "submit_candidate", isError: false, result: { ok: true } });
  const execution = processEvents(root).find(event => event.type === "tool" && event.submission === true);
  assert.ok(execution, "the submission call is recorded");
  assert.equal(execution.workflow.component, "unit_prep_wf");
  assert.equal(execution.workflow.hash, prepared.hash);

  // Settlement: the outcome names the same version and the execution evidence.
  appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({
    sequence: 4, type: "receipt",
    receipt: { action_id: actionId, status: "rejected", valid: false, episode_complete: true, iteration: 2 },
  }) + "\n");
  await commands.get("_cognitive_sync").handler("4");
  const outcome = processEvents(root).find(event => event.type === "workflow_unit_outcome");
  assert.ok(outcome, "settlement is recorded");
  assert.equal(outcome.version, prepared.version);
  assert.equal(outcome.executed, "submitted");
  assert.equal(outcome.submission_call_id, "call_sub");
  assert.equal(outcome.verdict, "rejected");
  assert.ok(outcome.materials.some((material: any) => material.name === "b_skill" && material.status === "mounted"));

  // Feedback: the review dossier carries exactly one replace-in-place line.
  let dossier: any = null;
  await commands.get("_cognitive_adapt").handler("", makeAdaptCtx(input => {
    dossier = JSON.parse(input.messages[0].content[0].text);
    return { role: "assistant", stopReason: "toolUse", usage: { input: 10, output: 5 },
      content: [{ type: "toolCall", id: "fin2", name: "finish_evolution", arguments: { decision: "no_change", note: "ok" } }] };
  }));
  assert.ok(dossier.workflow_use, "the strategy dossier shows workflow use");
  assert.match(dossier.workflow_use.component, /^unit_prep_wf@v1#[0-9a-f]{8}$/);
  assert.match(dossier.workflow_use.prepared, /tools b_probe/);
  assert.equal(dossier.workflow_use.executed, "submitted");
  assert.match(dossier.workflow_use.settlement, /settled rejected/);
  assert.match(dossier.workflow_use.schedule, /^unit_prep_wf@v1#[0-9a-f]{8} due=true after_settle=missing$/);

  const captures = readFileSync(join(root, "adapt-requests.jsonl"), "utf8").trim().split(/\r?\n/).map(line => JSON.parse(line));
  const captured = captures.filter(item => item.boundary_sequence === 4).at(-1);
  assert.deepEqual(JSON.parse(captured.request.messages[0].content[0].text).workflow_use, dossier.workflow_use);
  assert.ok(captured.request.tools.some((tool: any) => tool.name === "finish_evolution"));
  assert.equal(captured.model, "mock-model");

  // Exit: the version had no later review opportunity, so it is archived unverified.
  await hooks.get("session_shutdown")({});
  const archived = processEvents(root).find(event => event.type === "workflow_use_archived");
  assert.ok(archived, "exit archives the version");
  assert.equal(archived.verified, false);
  assert.equal(archived.reason, "review_completed");
  assert.equal(archived.hash, prepared.hash);
  // Guard against a runtime that never ran the workflow: the tool really executed.
  assert.ok(tools.has("submit_candidate"));
});

test("workflow feedback does not borrow a prior unit's outcome for the same version", async () => {
  const root = mkdtempSync(join(tmpdir(), "workflow-attribution-"));
  const ws = join(root, "ws");
  mkdirSync(ws, { recursive: true });
  const { tools, commands } = makeHost({ root, workspaceRoot: ws });
  await unit(tools, commands, root, 1, 1, { status: "rejected", valid: false });
  await publishWorkflow(commands, solveOnly);
  await unit(tools, commands, root, 3, 2, { status: "rejected", valid: false });
  // Diagnostic replay at the dossier boundary: simulate a newer preparation with the same
  // version but no submission/receipt yet, while the previous unit's review is still due.
  const first = processEvents(root).find(event => event.type === "workflow_solve_step");
  assert.ok(first);
  appendFileSync(join(root, "process-evidence.jsonl"), JSON.stringify({ ...first, input_sequence: 5, sequence: 4 }) + "\n");
  let dossier: any;
  await commands.get("_cognitive_adapt").handler("", makeAdaptCtx(input => {
    dossier = JSON.parse(input.messages[0].content[0].text);
    return { role: "assistant", stopReason: "toolUse", usage: { input: 10, output: 5 },
      content: [{ type: "toolCall", id: "fin3", name: "finish_evolution", arguments: { decision: "no_change", note: "continue" } }] };
  }));
  assert.equal(dossier.workflow_use.last_boundary, 5);
  assert.equal(dossier.workflow_use.executed, "unknown", "no submission or receipt exists for unit 3");
  assert.equal(dossier.workflow_use.settlement, undefined, "unit 2's receipt must not describe unit 3");
  assert.equal(dossier.workflow_use.schedule, undefined, "unit 2's scheduling decision must not describe unit 3");
});

async function nextTaskPrompt(body: string, extraDefines: Array<Record<string, unknown>> = [], consultAnswer = "") {
  const root = mkdtempSync(join(tmpdir(), "wf-plan-"));
  const ws = join(root, "ws");
  mkdirSync(ws, { recursive: true });
  const { tools, hooks, commands } = makeHost({ root, workspaceRoot: ws,
    defaultEvolution: { mode: "on_events", onEvents: ["invalid"], maxRounds: 10 } });
  await unit(tools, commands, root, 1, 1, { status: "rejected", valid: false });
  await publishWorkflow(commands, body, extraDefines);
  const ctx = makeAdaptCtx(() => ({ role: "assistant", stopReason: "stop", usage: {},
    content: [{ type: "text", text: consultAnswer }] }));
  // The workflow's runAgent consults through the context of the last TASK turn.
  await hooks.get("before_agent_start")({ systemPrompt: "BASE" }, ctx);
  appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 3, type: "input", task: { prompt: "opt", iteration: 2 } }) + "\n");
  await commands.get("_cognitive_sync").handler("3");
  const start = await hooks.get("before_agent_start")({ systemPrompt: "BASE" }, ctx);
  return { prompt: String(start.systemPrompt), events: processEvents(root) };
}

/** The evolve trigger is recorded verbatim, which makes values seen inside the workflow observable. */
const receiptsFrom = (events: Array<Record<string, any>>) =>
  JSON.parse(events.find(event => event.type === "workflow_evolve_request")!.trigger);

test("deliver puts a value the workflow computed into the next TASK prompt", async () => {
  const { prompt, events } = await nextTaskPrompt([
    "// workflow-ts-v1",
    "export async function solveStep(ctx) {",
    "  const total = [3, 4, 5].reduce((sum, n) => sum + n, 0);",
    "  await ctx.deliver({ total }, 'totals');",
    "  await ctx.deliver('total is ' + total);",
    "  return { ok: true };",
    "}",
  ].join("\n"));
  assert.ok(prompt.includes('[Workflow Plan (unit_prep_wf@v1)]\nresult(totals): {"total":12}\nresult: total is 12'), prompt);
  assert.ok(events.some(event => event.type === "workflow_solve_step"));
});

test("the workflow plan budget keeps the earliest calls, cuts the tail and records what it dropped", async () => {
  const { prompt, events } = await nextTaskPrompt([
    "// workflow-ts-v1",
    "export async function solveStep(ctx) {",
    "  const first = await ctx.deliver('A'.repeat(2000), 'first');",
    "  const second = await ctx.deliver('B'.repeat(3000), 'second');",
    "  const third = await ctx.deliver('TAIL_SENTINEL', 'third');",
    "  const late = await ctx.step({ instruction: 'LATE_INSTRUCTION' });",
    "  await ctx.evolve({ trigger: JSON.stringify([first.value, second.value, third.value, late.value]) });",
    "  return { ok: true };",
    "}",
  ].join("\n"));
  const block = /\[Workflow Plan \(unit_prep_wf@v1\)\][\s\S]*?\n\[Workflow Plan truncated[^\]]*\]/.exec(prompt)![0];
  assert.ok(block.length <= 4000, `block is ${block.length} chars`);
  assert.ok(block.length > 3900, `block is ${block.length} chars`);
  assert.ok(block.includes(`result(first): ${"A".repeat(2000)}\n`));
  const kept = /result\(second\): (B+) \[cut\]/.exec(block)![1]!.length;
  assert.ok(!prompt.includes("TAIL_SENTINEL"));
  assert.ok(!prompt.includes("LATE_INSTRUCTION"));

  const dropped = 3000 - kept + "TAIL_SENTINEL".length + "LATE_INSTRUCTION".length;
  assert.ok(block.endsWith(`[Workflow Plan truncated at 4000 chars: 2 item(s) omitted, 1 item(s) cut short, ${dropped} chars not shown]`), block.slice(-160));
  const fact = events.find(event => event.type === "workflow_plan_truncated")!;
  assert.deepEqual(
    [fact.component, fact.version, fact.budget_chars, fact.dropped_items, fact.cut_items, fact.dropped_chars],
    ["unit_prep_wf", 1, 4000, 2, 1, dropped]);
  assert.deepEqual(receiptsFrom(events), [
    { staged: true, offered_chars: 2000, accepted_chars: 2000 },
    { staged: true, offered_chars: 3000, accepted_chars: kept },
    { staged: false, offered_chars: 13, accepted_chars: 0 },
    { staged: false, skills: [], prompts: [], memories: [], instruction: { offered_chars: 16, accepted_chars: 0 } },
  ]);
});

test("the workflow plan budget is spent in call order when calls overlap", async () => {
  const { prompt } = await nextTaskPrompt([
    "// workflow-ts-v1",
    "export async function solveStep(ctx) {",
    "  await Promise.all([ctx.runTool('order_probe', {}), ctx.deliver('Z'.repeat(5000))]);",
    "  return { ok: true };",
    "}",
  ].join("\n"), [{ op: "define", kind: "tool", name: "order_probe", summary: "probe", body: "def order_probe(args):\n    return {'seen': 'FIRST_CALL'}\n" }]);
  assert.match(prompt, /tool\(order_probe\): \{"seen":\s*"FIRST_CALL"\}\nresult: ZZZ/);
});

test("step reports what reached the plan instead of always claiming success", async () => {
  const { events } = await nextTaskPrompt([
    "// workflow-ts-v1",
    "export async function solveStep(ctx) {",
    "  const empty = await ctx.step({ instruction: '   ' });",
    "  const short = await ctx.step({ instruction: 'early' });",
    "  const long = await ctx.step({ instruction: 'x'.repeat(500), skills: ['s', 's'] });",
    "  const read = (long.value as { instruction: { accepted_chars: number } }).instruction.accepted_chars;",
    "  await ctx.evolve({ trigger: JSON.stringify([empty.value, short.value, long.value, read]) });",
    "  return { ok: true };",
    "}",
  ].join("\n"));
  assert.deepEqual(receiptsFrom(events), [
    { staged: false, skills: [], prompts: [], memories: [] },
    { staged: true, skills: [], prompts: [], memories: [], instruction: { offered_chars: 5, accepted_chars: 5 } },
    { staged: true, skills: ["s"], prompts: [], memories: [], instruction: { offered_chars: 500, accepted_chars: 400 } },
    400,
  ]);
  assert.equal(events.find(event => event.type === "workflow_plan_truncated"), undefined);
});

test("a detector's output reaches outer workflow code as a signal", async () => {
  const { events } = await nextTaskPrompt([
    "// workflow-ts-v1",
    "export async function solveStep(ctx) {",
    "  const all = ctx.signals();",
    "  const seen = all['conv_detector'];",
    "  await ctx.step({ instruction: 'branch on the detector' });",
    "  await ctx.evolve({ trigger: JSON.stringify({",
    "    fired: ctx.signal('conv_detector'),",
    "    absent: ctx.signal('no_such_detector'),",
    "    quiet: ctx.signal('quiet_detector'),",
    "    output: seen && seen.output,",
    "    role: seen && seen.role,",
    "    quietReadable: Boolean(all['quiet_detector']),",
    "  }) });",
    "  return { ok: true };",
    "}",
  ].join("\n"), [
    { op: "define", kind: "tool", name: "conv_detector", role: "digest", summary: "fires",
      body: "def conv_detector(args):\n    return {'fired': True, 'converged_at_s': 12}\n" },
    { op: "define", kind: "tool", name: "quiet_detector", role: "digest", summary: "stays quiet",
      body: "def quiet_detector(args):\n    return {'fired': False, 'converged_at_s': 99}\n" },
  ]);
  // signal() is true only on a declared `fired`, so a detector that ran quietly and one that does
  // not exist are both false — while signals() still carries the quiet one for the program to read.
  assert.deepEqual(receiptsFrom(events), {
    fired: true,
    absent: false,
    quiet: false,
    output: { fired: true, converged_at_s: 12 },
    role: "digest",
    quietReadable: true,
  });
});

test("a detector's fire history accumulates per unit and reaches both the program and the prompt", async () => {
  const root = mkdtempSync(join(tmpdir(), "wf-fires-"));
  const ws = join(root, "ws");
  mkdirSync(ws, { recursive: true });
  const { tools, hooks, commands } = makeHost({ root, workspaceRoot: ws,
    defaultEvolution: { mode: "on_events", onEvents: ["invalid"], maxRounds: 10 } });
  await unit(tools, commands, root, 1, 1, { status: "rejected", valid: false }, "c1");
  await publishWorkflow(commands, [
    "// workflow-ts-v1",
    "export async function solveStep(ctx) {",
    "  const s = ctx.signals()['streak_detector'];",
    "  await ctx.step({ instruction: 'branch' });",
    "  await ctx.evolve({ trigger: JSON.stringify({ fires: s && s.fires, at: s && s.firedAt }) });",
    "  return { ok: true };",
    "}",
  ].join("\n"), [
    { op: "define", kind: "tool", name: "streak_detector", role: "digest", summary: "always fires",
      body: "def streak_detector(args):\n    return {'fired': True}\n" },
  ]);
  await unit(tools, commands, root, 3, 2, { status: "rejected", valid: false }, "c3");
  await unit(tools, commands, root, 5, 3, { status: "rejected", valid: false }, "c5");

  // One occurrence per unit even though the detector runs on that unit's input and its receipt.
  const seen = processEvents(root).filter(event => event.type === "workflow_evolve_request")
    .map(event => JSON.parse(event.trigger));
  assert.deepEqual(seen.at(-1), { fires: 2, at: [3, 5] });

  const start = await hooks.get("before_agent_start")({ systemPrompt: "BASE" },
    makeAdaptCtx(() => ({ role: "assistant", stopReason: "stop", usage: {}, content: [{ type: "text", text: "" }] })));
  // Reported even though the unit boundary cleared the latest output: the rate is the point.
  assert.match(String(start.systemPrompt), /Detector fires: streak_detector 2x at 3,5/);
  await hooks.get("session_shutdown")?.({});
});

test("a detector reads the run's own counters through run_facts", async () => {
  const root = mkdtempSync(join(tmpdir(), "wf-run-facts-"));
  const ws = join(root, "ws");
  mkdirSync(ws, { recursive: true });
  const { tools, commands } = makeHost({ root, workspaceRoot: ws,
    defaultEvolution: { mode: "on_events", onEvents: ["invalid"], maxRounds: 10 } });
  await unit(tools, commands, root, 1, 1, { status: "rejected", valid: false }, "c1");
  await publishWorkflow(commands, [
    "// workflow-ts-v1",
    "export async function solveStep(ctx) {",
    "  const s = ctx.signals()['facts_detector'];",
    "  await ctx.step({ instruction: 'branch' });",
    "  await ctx.evolve({ trigger: JSON.stringify(s ? s.output ?? null : null) });",
    "  return { ok: true };",
    "}",
  ].join("\n"), [
    { op: "define", kind: "tool", name: "facts_detector", role: "digest", summary: "echoes run_facts",
      body: "def facts_detector(args):\n    f = args['run_facts']\n"
        + "    return {'fired': True, 'seen_seq': f['input_sequence'], 'seen_streak': f['no_progress_streak'],\n"
        + "            'seen_units': f['units'], 'seen_since_best': f['units_since_new_best'],\n"
        + "            'seen_unscored': f['unscored_units'],\n"
        + "            'seen_scores': f['scores'], 'seen_fires': f['fires'].get('facts_detector', 0)}\n" },
  ]);
  await unit(tools, commands, root, 3, 2, { status: "executed", valid: true, improved: false, score: 0.4 }, "c3");
  await unit(tools, commands, root, 5, 3, { status: "executed", valid: true, improved: false, score: 0.7 }, "c5");
  await unit(tools, commands, root, 7, 4, { status: "executed", valid: true, improved: false, score: 0.9 }, "c7");

  const seen = processEvents(root).filter(event => event.type === "workflow_evolve_request")
    .map(event => JSON.parse(event.trigger));
  // Unit 4's preparation: the two earlier scored receipts in order, the two unimproved units the
  // host has counted, and this detector's own fires on the two units before this one. seen_seq is
  // on firedAt's clock, so a detector can tell those fires apart from one on the unit in flight.
  assert.deepEqual(seen.at(-1), {
    fired: true, seen_seq: 7, seen_streak: 2, seen_units: 3, seen_since_best: 0, seen_unscored: 1,
    seen_scores: [0.4, 0.7], seen_fires: 2,
  });

  // Two units that reach no verdict. no_progress_streak holds across both, which is correct for
  // review cadence and is exactly why it cannot see a stall: the unconditional counters keep going.
  for (const [seq, iter] of [[9, 5], [11, 6], [13, 7]] as const) {
    await unit(tools, commands, root, seq, iter, { status: "rejected", valid: false }, `c${seq}`);
  }
  const stalled = processEvents(root).filter(event => event.type === "workflow_evolve_request")
    .map(event => JSON.parse(event.trigger)).at(-1);
  assert.equal(stalled.seen_streak, 3, "the host's streak is frozen by unsettled units");
  assert.equal(stalled.seen_since_best, 2, "units since the last new best keeps counting anyway");
  assert.equal(stalled.seen_units, 6);
  assert.deepEqual(stalled.seen_scores, [0.4, 0.7, 0.9], "scores stops changing while units pass");
});

const detectorAfterSettle = [
  "// workflow-ts-v1",
  "export async function solveStep(ctx) {",
  "  await ctx.step({ instruction: 'prepare' });",
  "  return { ok: true };",
  "}",
  "export async function afterSettle(outcome, ctx) {",
  "  const seen = ctx.signals()['settle_detector'];",
  "  const fires = seen ? (seen.fires || 0) : 0;",
  "  if (ctx.signal('settle_detector') && fires >= 1) await ctx.evolve({ trigger: 'detector' });",
  "  return { ok: true };",
  "}",
].join("\n");

test("afterSettle reads the settled unit's detectors, and keeps running on a carried-over store", async () => {
  const root = mkdtempSync(join(tmpdir(), "wf-after-settle-"));
  const ws = join(root, "ws");
  mkdirSync(ws, { recursive: true });
  const evolution = { mode: "on_events" as const, onEvents: ["invalid"], maxRounds: 10 };
  const first = makeHost({ root, workspaceRoot: ws, defaultEvolution: evolution });
  await unit(first.tools, first.commands, root, 1, 1, { status: "rejected", valid: false }, "c1");
  await publishWorkflow(first.commands, detectorAfterSettle, [
    { op: "define", kind: "tool", name: "settle_detector", role: "digest", summary: "always fires",
      body: "def settle_detector(args):\n    return {'fired': True}\n" },
  ]);

  // Valid but unimproved, and only "invalid" is an event: the default path schedules nothing, so a
  // due review can only come from afterSettle reading the detector that fired on this very unit.
  await unit(first.tools, first.commands, root, 3, 2, { status: "executed", valid: true, improved: false }, "c3");
  assert.equal(readJson(join(root, "sync-4.json")).adapt_due, true,
    "the unit boundary prunes detector outputs; afterSettle must still see its own unit's");
  const scheduled = (r: string) => processEvents(r).filter(event => event.type === "workflow_schedule").at(-1);
  assert.equal(scheduled(root)!.after_settle, "executed");

  // A later session carries the component store forward but starts a fresh run. The workflow is
  // live from disk, so solveStep dispatches it through activeWorkflow() — and afterSettle, which
  // used to reach it only through the process-local loopComponentName, must dispatch it too.
  const carried = mkdtempSync(join(tmpdir(), "wf-after-settle-carried-"));
  cpSync(join(root, "components"), join(carried, "components"), { recursive: true });
  const carriedWs = join(carried, "ws");
  mkdirSync(carriedWs, { recursive: true });
  const next = makeHost({ root: carried, workspaceRoot: carriedWs, defaultEvolution: evolution });
  await unit(next.tools, next.commands, carried, 1, 1, { status: "executed", valid: true, improved: false }, "n1");
  assert.ok(processEvents(carried).some(event => event.type === "workflow_solve_step"),
    "the carried-over workflow is the active one");
  assert.equal(scheduled(carried)!.after_settle, "executed",
    "afterSettle must not depend on a name only this process could have set");
  assert.equal(readJson(join(carried, "sync-2.json")).adapt_due, true);
});

test("under budget, staged materials, tool summaries and agent notes are unchanged", async () => {
  const answer = "n".repeat(400);
  const { prompt, events } = await nextTaskPrompt([
    "// workflow-ts-v1",
    "export async function solveStep(ctx) {",
    "  await ctx.step({ skills: ['reg_skill'], prompts: ['reg_prompt'], memories: ['reg_memory'], instruction: 'do it', feedback: { kind: 'k' } });",
    "  await ctx.runTool('reg_long', {});",
    "  await ctx.runAgent('reg_agent', { question: 'why' });",
    "  return { ok: true };",
    "}",
  ].join("\n"), [
    { op: "define", kind: "skill", name: "reg_skill", summary: "s", when: "never", body: "SKILL_BODY_MARK" },
    { op: "define", kind: "prompt", name: "reg_prompt", summary: "p", when: "never", body: "PROMPT_BODY_MARK" },
    { op: "define", kind: "memory", name: "reg_memory", summary: "m", body: "MEMORY_BODY_MARK" },
    { op: "define", kind: "tool", name: "reg_long", summary: "t", body: "def reg_long(args):\n    return 'q' * 400\n" },
    { op: "define", kind: "subagent", name: "reg_agent", summary: "a", body: "Answer briefly." },
  ], answer);
  const summary = JSON.stringify("q".repeat(400)).slice(0, 300);
  assert.ok(prompt.includes([
    "[Workflow Plan (unit_prep_wf@v1)]",
    "instruction: do it",
    'instruction: feedback: {"kind":"k"}',
    `tool(reg_long): ${summary}`,
    `agent(reg_agent): ${answer.slice(0, 350)}`,
  ].join("\n") + "\n"), prompt);
  assert.ok(!prompt.includes("Workflow Plan truncated"));
  for (const mark of ["SKILL_BODY_MARK", "PROMPT_BODY_MARK", "MEMORY_BODY_MARK"]) assert.ok(prompt.includes(mark), mark);
  const prepared = events.find(event => event.type === "workflow_solve_step")!;
  assert.deepEqual([prepared.skills, prepared.prompts, prepared.memories, prepared.tools_run], [["reg_skill"], ["reg_prompt"], ["reg_memory"], 1]);
  assert.equal(prepared.tools[0].truncated, true);
  assert.equal(events.find(event => event.type === "workflow_plan_truncated"), undefined);
});

test("a timed-out workflow aborts the inner agent turn it was still waiting on", async () => {
  const root = mkdtempSync(join(tmpdir(), "wf-agent-abort-"));
  const ws = join(root, "ws");
  mkdirSync(ws, { recursive: true });
  const { tools, hooks, commands } = makeHost({ root, workspaceRoot: ws, workflowEntryTimeoutMs: 1500,
    defaultEvolution: { mode: "on_events", onEvents: ["invalid"], maxRounds: 10 } });
  await unit(tools, commands, root, 1, 1, { status: "rejected", valid: false });
  await publishWorkflow(commands, [
    "// workflow-ts-v1",
    "export async function solveStep(ctx) {",
    "  await ctx.step({ instruction: 'consult before the unit starts' });",
    "  await ctx.runAgent('hang_agent', { question: 'why' });",
    "  return { ok: true };",
    "}",
  ].join("\n"), [{ op: "define", kind: "subagent", name: "hang_agent", summary: "never answers", body: "Answer briefly." }]);

  let seen: AbortSignal | undefined;
  const ctx = {
    model: { id: "mock-model", provider: "mock" },
    thinkingLevel: "off",
    modelRegistry: {
      streamSimple: (_model: any, _input: any, opts?: { signal?: AbortSignal }) => ({
        result: () => new Promise(resolve => {
          seen = opts?.signal;
          const reply = { role: "assistant", stopReason: "aborted", content: [], usage: {} };
          const fallback = setTimeout(() => resolve(reply), 4000);
          seen?.addEventListener("abort", () => { clearTimeout(fallback); resolve(reply); }, { once: true });
        }),
      }),
    },
  };
  // consultContext only exists once a TASK turn has started; without it runAgent refuses before any model call.
  await hooks.get("before_agent_start")({ systemPrompt: "BASE" }, ctx);
  appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 3, type: "input", task: { prompt: "opt", iteration: 2 } }) + "\n");
  await commands.get("_cognitive_sync").handler("3");

  assert.equal(processEvents(root).find(event => event.type === "orchestration_error")?.error, "Error: workflow timeout",
    "the workflow must have run and been ended by its lifecycle timer, not refused before the model call");
  assert.ok(seen, "the inner agent turn must receive the workflow's lifecycle signal, not undefined");
  assert.equal(seen!.aborted, true, "the lifecycle timer must abort the inner turn the workflow was waiting on");
});

test("a later unit reads back the isolated round an earlier unit incubated", async () => {
  const root = mkdtempSync(join(tmpdir(), "wf-incubations-"));
  const ws = join(root, "ws");
  mkdirSync(ws, { recursive: true });
  const { tools, hooks, commands } = makeHost({ root,
    workspacePolicy: { workspaceRoot: ws, enableWorkTool: false, enablePythonTool: false },
    consultPolicy: { allowTransient: true, enableIsolatedWorkdir: true, maxIsolatedRounds: 4 },
    defaultEvolution: { mode: "on_events", onEvents: ["invalid"], maxRounds: 10 } });
  await unit(tools, commands, root, 1, 1, { status: "rejected", valid: false }, "c1");
  await publishWorkflow(commands, [
    "// workflow-ts-v1",
    "export async function solveStep(ctx) {",
    "  const past = ctx.incubations();",
    "  if (past.length === 0) {",
    "    await ctx.runAgent('inc_agent', { question: 'draft a variant', isolatedWorkdir: true });",
    "  }",
    "  await ctx.step({ instruction: 'incubate' });",
    "  await ctx.evolve({ trigger: JSON.stringify(past.map(r =>",
    "    ({ seq: r.input_sequence, dir: r.dir, seeded: r.seeded, wrote: r.wrote }))) });",
    "  return { ok: true };",
    "}",
  ].join("\n"), [
    { op: "define", kind: "subagent", name: "inc_agent", summary: "drafts a variant", body: "Draft one variant." },
  ]);

  let round = 0;
  const consultCtx = {
    model: { id: "mock-model", provider: "mock" },
    thinkingLevel: "off",
    modelRegistry: {
      streamSimple: () => ({
        result: async () => ++round === 1
          ? { role: "assistant", stopReason: "toolUse", usage: {},
            content: [{ type: "toolCall", id: "w1", name: "write_isolated_file",
              arguments: { path: "variant.py", content: "print(1)\n" } }] }
          : { role: "assistant", stopReason: "stop", usage: {}, content: [{ type: "text", text: "drafted" }] },
      }),
    },
  };
  // consultContext only exists once a TASK turn has started; without it runAgent refuses.
  await hooks.get("before_agent_start")({ systemPrompt: "BASE" }, consultCtx);

  appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 3, type: "input", task: { prompt: "opt", iteration: 2 } }) + "\n");
  await commands.get("_cognitive_sync").handler("3");
  const actionId = await submitAction(tools, "c3");
  appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 4, type: "receipt", receipt: {
    action_id: actionId, status: "executed", valid: true, episode_complete: true, iteration: 2,
  } }) + "\n");
  await commands.get("_cognitive_sync").handler("4");

  // The round really ran: the inner turn's file is on disk under the directory that is reported.
  assert.ok(existsSync(join(ws, "work", "_isolated_2_1", "variant.py")), "the inner turn must have written a file");
  const recorded = processEvents(root).filter(event => event.type === "incubation_round");
  assert.equal(recorded.length, 1);
  assert.deepEqual([recorded[0]!.input_sequence, recorded[0]!.dir, recorded[0]!.seeded, recorded[0]!.wrote],
    [3, "work/_isolated_2_1", [], ["work/_isolated_2_1/variant.py"]]);

  appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 5, type: "input", task: { prompt: "opt", iteration: 3 } }) + "\n");
  await commands.get("_cognitive_sync").handler("5");
  const triggers = processEvents(root).filter(event => event.type === "workflow_evolve_request")
    .map(event => JSON.parse(event.trigger));
  // input_sequence is the firedAt clock, which is why it is 3 while the directory name carries the
  // sequence synced when the round started; the unit that incubated is still identifiable.
  assert.deepEqual(triggers.at(-1), [{
    seq: 3, dir: "work/_isolated_2_1", seeded: [], wrote: ["work/_isolated_2_1/variant.py"],
  }]);
  assert.deepEqual(triggers.at(-2), [], "the unit that dispatched the round saw no earlier one");
});
