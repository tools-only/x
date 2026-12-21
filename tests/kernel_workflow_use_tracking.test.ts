import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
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

test("afterSettle receives comparable progress and leaves independent progress unknown", async () => {
  const root = mkdtempSync(join(tmpdir(), "settle-progress-"));
  const { tools, commands } = makeHost({ root });
  await unit(tools, commands, root, 1, 1, { status: "rejected", valid: false });
  await publishWorkflow(commands, `// workflow-ts-v1
export async function afterSettle(outcome, ctx) {
  if (outcome.noProgress === true && outcome.improved === false) await ctx.evolve();
}`);
  for (const [index, receipt, due] of [
    [2, {status:"executed", progress_comparable:true, improved:true, score:2}, false],
    [3, {status:"executed", progress_comparable:true, improved:false, score:2}, true],
    [4, {status:"executed", progress_comparable:false, score:0}, false],
    [5, {status:"rejected", progress_comparable:true, improved:true, score:3}, true],
  ] as const) {
    await unit(tools, commands, root, 2 * index - 1, index, receipt);
    assert.equal(readJson(join(root, `sync-${2 * index}.json`)).adapt_due, due);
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

test("A3/A4: a workflow's schedule is not double-credited and a solveStep evolve request stays unconsumed", async () => {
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
    '  await ctx.evolve({ trigger: "manual" });',
    "  return { ok: true };",
    "}",
  ].join("\n"));

  // A valid receipt with no improvement: the solveStep request alone must not schedule a review.
  await unit(tools, commands, root, 3, 2, { status: "executed", valid: true, improved: false });
  const sync4 = readJson(join(root, "sync-4.json"));
  assert.equal(sync4.adapt_due, false, "a request is not a review");

  const events = processEvents(root);
  const request = events.find(event => event.type === "workflow_evolve_request");
  assert.ok(request, "the request is recorded on its own");
  assert.equal(request.consumed, false);
  assert.equal(events.find(event => event.type === "workflow_unit_outcome").evolve_request_consumed, false);
  const unconsumed = events.find(event => event.type === "workflow_evolve_unconsumed");
  assert.ok(unconsumed, "the unconsumed request is closed at settlement");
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

test("workflow instructions and structured feedback reach TASK without silent truncation", async () => {
  const root = mkdtempSync(join(tmpdir(), "workflow-delivery-"));
  const { tools, hooks, commands } = makeHost({ root });
  const instruction = "context ".repeat(70) + "TAIL: retain the alternative branch";
  const feedback = { observations: "evidence ".repeat(55), verdict: "unknown", counterexample: "preserve this final field" };
  const published = await tools.get("reflect_component").execute("publish", {
    op: "define", kind: "orchestration", name: "complete_delivery",
    body: `// workflow-ts-v1\nexport async function solveStep(ctx) { await ctx.step(${JSON.stringify({ instruction, feedback })}); }`,
  });
  assert.equal(Boolean(published.isError), false, JSON.stringify(published));
  appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 1, type: "input", task: { iteration: 1 } }) + "\n");
  await commands.get("_cognitive_sync").handler("1");
  const delivered = await hooks.get("before_agent_start")({ systemPrompt: "BASE" });
  assert.ok(delivered.systemPrompt.includes(`instruction: ${instruction}`));
  assert.ok(delivered.systemPrompt.includes(`feedback: ${JSON.stringify(feedback)}`));
  assert.equal(processEvents(root).filter(event => event.type === "workflow_solve_step").length, 1);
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
