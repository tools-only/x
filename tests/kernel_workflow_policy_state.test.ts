import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { installPiHost, type PiHostOptions } from "../packages/cognitive-harness/src/kernel/host_pi.ts";
import { POLICY_STATE_MAX_BYTES, policyStateError, readProposals, readTaskState, renderSharedTaskStateBlock, taskStateView } from "../packages/cognitive-harness/src/kernel/task_state.ts";

// ctx.recall()/ctx.remember(): the outer workflow runs in a fresh worker per invocation, so the only
// thing that survives between entrypoints and between units is what the host stored for it in the
// `policy_state` field of task-state.json. The host fixture below is the one used by
// tests/kernel_workflow_use_tracking.test.ts, so the workflows here are published and driven through
// the ordinary ADAPT path rather than by calling runWorkflow directly.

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

const processEvents = (root: string): Array<Record<string, any>> => readFileSync(join(root, "process-evidence.jsonl"), "utf8")
  .trim().split("\n").map(line => JSON.parse(line));

const readJson = (path: string) => JSON.parse(readFileSync(path, "utf8"));

const taskStatePath = (root: string) => join(root, "task-state.json");

/** The raw file, parsed exactly the way the inner agent's ctx.task_state() reads it. */
const rawTaskState = (root: string): Record<string, any> =>
  existsSync(taskStatePath(root)) ? readJson(taskStatePath(root)) : {};

const newRoot = (prefix: string) => {
  const root = mkdtempSync(join(tmpdir(), prefix));
  mkdirSync(join(root, "ws"), { recursive: true });
  return root;
};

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

/** Only the input half of a unit: runs solveStep without settling it. */
async function openUnit(commands: Map<string, any>, root: string, sequence: number, iteration: number) {
  appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence, type: "input", task: { prompt: "opt", iteration } }) + "\n");
  await commands.get("_cognitive_sync").handler(String(sequence));
}

/** Publish `body` as the active workflow through ADAPT, then let the review finish. */
async function publishWorkflow(commands: Map<string, any>, body: string) {
  let step = 0;
  await commands.get("_cognitive_adapt").handler("", makeAdaptCtx(() => {
    step++;
    if (step === 1) {
      return {
        role: "assistant", stopReason: "toolUse", usage: { input: 10, output: 10 },
        content: [{
          type: "toolCall", id: "def_wf", name: "reflect_component",
          arguments: { op: "define", kind: "orchestration", name: "policy_state_wf", summary: "remember across units", body },
        }],
      };
    }
    return {
      role: "assistant", stopReason: "toolUse", usage: { input: 10, output: 5 },
      content: [{ type: "toolCall", id: "fin", name: "finish_evolution", arguments: { decision: "evolved", note: "workflow published" } }],
    };
  }));
}

/** Assert the workflow really is the published one, so an unpublished body cannot pass silently. */
function assertWorkflowRan(root: string) {
  const prepared = processEvents(root).find(event => event.type === "workflow_solve_step");
  assert.ok(prepared, "the published workflow must have prepared the unit");
  assert.equal(prepared.component, "policy_state_wf");
}

test("recall() is an empty object before the program has ever stored anything", async () => {
  const root = newRoot("policy-state-empty-");
  const { tools, commands } = makeHost({ root, workspaceRoot: join(root, "ws") });
  await unit(tools, commands, root, 1, 1, { status: "rejected", valid: false });
  assert.equal(Object.prototype.hasOwnProperty.call(rawTaskState(root), "policy_state"), false,
    "nothing has written policy_state yet");

  await publishWorkflow(commands, [
    "// workflow-ts-v1",
    "export async function solveStep(ctx) {",
    "  const prior = ctx.recall();",
    "  const plain = prior !== null && typeof prior === 'object' && !Array.isArray(prior);",
    "  await ctx.remember({",
    "    serialized_prior: JSON.stringify(prior),",
    "    key_count: plain ? Object.keys(prior as Record<string, unknown>).length : -1,",
    "    plain_object: plain,",
    "  });",
    "  await ctx.step({ instruction: 'observed the first recall' });",
    "  return { ok: true };",
    "}",
  ].join("\n"));

  await openUnit(commands, root, 3, 2);
  assertWorkflowRan(root);
  assert.deepEqual(rawTaskState(root).policy_state, {
    serialized_prior: "{}",
    key_count: 0,
    plain_object: true,
  });
});

test("a value remembered in solveStep is recalled by the same unit's afterSettle and by a later unit's solveStep", async () => {
  const root = newRoot("policy-state-continuity-");
  const { tools, commands } = makeHost({ root, workspaceRoot: join(root, "ws") });
  await unit(tools, commands, root, 1, 1, { status: "rejected", valid: false });

  // Every entrypoint appends "<where it ran>#w<n><-<what it recalled last>", so the stored trail is
  // a literal chain of hand-offs: a broken hand-off shows up as "nothing" in the middle of the
  // chain, and a reset counter shows up as a repeated #w.
  await publishWorkflow(commands, [
    "// workflow-ts-v1",
    "import type { Json } from '@harness/workflow';",
    "function note(prior: Record<string, Json>, where: string): Record<string, Json> {",
    "  const trail: string[] = Array.isArray(prior.trail) ? prior.trail as string[] : [];",
    "  const saw: string = typeof prior.last === 'string' ? prior.last : 'nothing';",
    "  const writes: number = typeof prior.writes === 'number' ? prior.writes : 0;",
    "  const here: string = where + '#w' + (writes + 1);",
    "  return { last: here, writes: writes + 1, trail: trail.concat(here + '<-' + saw) };",
    "}",
    "export async function solveStep(ctx) {",
    "  await ctx.remember(note(ctx.recall(), 'solveStep'));",
    "  await ctx.step({ instruction: 'carry the policy state forward' });",
    "  return { ok: true };",
    "}",
    "export async function afterSettle(_outcome, ctx) {",
    "  await ctx.remember(note(ctx.recall(), 'afterSettle'));",
    "  return { ok: true };",
    "}",
  ].join("\n"));

  await unit(tools, commands, root, 3, 2, { status: "executed", valid: true });
  await unit(tools, commands, root, 5, 3, { status: "executed", valid: true });
  assertWorkflowRan(root);

  // One solveStep per unit, so the two solveStep hops below are necessarily from different units.
  assert.equal(processEvents(root).filter(event => event.type === "workflow_solve_step").length, 2);

  const stored = rawTaskState(root).policy_state;
  assert.equal(stored.writes, 4, `two units x (solveStep + afterSettle): ${JSON.stringify(stored)}`);
  const hops = (stored.trail as string[]).map(entry => {
    const cut = entry.indexOf("<-");
    return { where: entry.slice(0, cut), saw: entry.slice(cut + 2) };
  });
  assert.equal(hops.length, 4, JSON.stringify(stored.trail));
  assert.deepEqual(hops.map(hop => hop.where), ["solveStep#w1", "afterSettle#w2", "solveStep#w3", "afterSettle#w4"],
    JSON.stringify(stored.trail));
  assert.equal(hops[0].saw, "nothing", "the first solveStep had nothing to recall");
  assert.equal(hops[1].saw, hops[0].where, "the same unit's afterSettle must recall what solveStep stored");
  assert.equal(hops[2].saw, hops[1].where, "the next unit's solveStep must recall the previous unit's afterSettle");
  assert.equal(hops[3].saw, hops[2].where);
  assert.equal(stored.last, "afterSettle#w4");
});

test("the remembered value is on disk in task-state.json, readable as plain JSON", async () => {
  const root = newRoot("policy-state-disk-");
  const { tools, commands } = makeHost({ root, workspaceRoot: join(root, "ws") });
  await unit(tools, commands, root, 1, 1, { status: "rejected", valid: false });
  await publishWorkflow(commands, [
    "// workflow-ts-v1",
    "export async function solveStep(ctx) {",
    "  await ctx.remember({",
    "    sentinel: 'POLICY-STATE-DISK-SENTINEL-4F21',",
    "    counters: { retries: 2, widened: 0 },",
    "    picks: ['alpha', 'beta'],",
    "    enabled: true,",
    "    last_error: null,",
    "  });",
    "  await ctx.step({ instruction: 'stored a structured value' });",
    "  return { ok: true };",
    "}",
  ].join("\n"));
  await openUnit(commands, root, 3, 2);
  assertWorkflowRan(root);

  // Parsed the way ctx.task_state() parses it: the raw file, not taskStateView().
  const raw = rawTaskState(root);
  assert.deepEqual(raw.policy_state, {
    sentinel: "POLICY-STATE-DISK-SENTINEL-4F21",
    counters: { retries: 2, widened: 0 },
    picks: ["alpha", "beta"],
    enabled: true,
    last_error: null,
  });
  assert.equal(raw.task?.policy_state, undefined, "policy_state is a top-level host-owned field");
  assert.equal(raw.adapt?.policy_state, undefined, "policy_state is a top-level host-owned field");
});

test("an oversize value is refused and the previously stored value survives", async () => {
  const root = newRoot("policy-state-oversize-");
  const { tools, commands } = makeHost({
    root,
    workspaceRoot: join(root, "ws"),
    // Only invalid units schedule a review by default, so `adapt_due` below reports exactly one
    // thing: whether afterSettle called ctx.evolve, which it does only when it saw the refusal.
    defaultEvolution: { mode: "on_events", onEvents: ["invalid"], maxRounds: 4 },
  });
  await unit(tools, commands, root, 1, 1, { status: "rejected", valid: false });
  await publishWorkflow(commands, [
    "// workflow-ts-v1",
    "import type { Json } from '@harness/workflow';",
    "const SENTINEL = 'POLICY-STATE-GUARD-SENTINEL-9C3';",
    "function phaseOf(value: Json): string {",
    "  const obj: Record<string, unknown> = value !== null && typeof value === 'object' && !Array.isArray(value)",
    "    ? value as Record<string, unknown> : {};",
    "  return typeof obj.phase === 'string' ? obj.phase : '';",
    "}",
    "export async function solveStep(ctx) {",
    "  const phase = phaseOf(ctx.recall());",
    "  if (phase === '') await ctx.remember({ sentinel: SENTINEL, phase: 'armed', keep: [1, 2, 3] });",
    "  else if (phase === 'armed') await ctx.remember({ sentinel: SENTINEL, phase: 'disarmed', keep: [1, 2, 3] });",
    "  await ctx.step({ instruction: 'phase=' + phase });",
    "  return { ok: true };",
    "}",
    "export async function afterSettle(outcome, ctx) {",
    "  const prior = ctx.recall();",
    "  if (phaseOf(prior) !== 'armed') return { ok: true };",
    "  let blob = '';",
    "  while (blob.length < 5000) blob += '0123456789';",
    "  const res = await ctx.remember({ sentinel: 'POLICY-STATE-OVERSIZE-SENTINEL', blob: blob });",
    "  const refused = res.ok === false && typeof res.error === 'string' && res.error.indexOf('4096') !== -1;",
    "  const unchanged = JSON.stringify(ctx.recall()) === JSON.stringify(prior);",
    "  if (refused && unchanged) await ctx.evolve({ trigger: 'oversize_refused' });",
    "  return { ok: true };",
    "}",
  ].join("\n"));

  const armed = { sentinel: "POLICY-STATE-GUARD-SENTINEL-9C3", phase: "armed", keep: [1, 2, 3] };
  await unit(tools, commands, root, 3, 2, { status: "executed", valid: true, improved: false });
  assertWorkflowRan(root);
  assert.deepEqual(rawTaskState(root).policy_state, armed, "the refused write must not replace the stored value");
  assert.equal(readFileSync(taskStatePath(root), "utf8").includes("POLICY-STATE-OVERSIZE-SENTINEL"), false);
  assert.equal(readJson(join(root, "sync-4.json")).adapt_due, true,
    "afterSettle only evolves when remember reported ok:false with the 4096-byte limit and recall stayed intact");
  assert.equal(processEvents(root).filter(event => event.type === "policy_state_write").length, 1,
    "only the accepted write is recorded; the refused one stores and records nothing");

  // Control: the same workflow with nothing to refuse leaves the review unscheduled, so `adapt_due`
  // above is a signal and not the default cadence.
  await unit(tools, commands, root, 5, 3, { status: "executed", valid: true, improved: false });
  assert.equal(readJson(join(root, "sync-6.json")).adapt_due, false);
  assert.deepEqual(rawTaskState(root).policy_state, { sentinel: "POLICY-STATE-GUARD-SENTINEL-9C3", phase: "disarmed", keep: [1, 2, 3] });
});

test("a TASK update_task_state patch naming policy_state is ignored", async () => {
  const root = newRoot("policy-state-task-patch-");
  const { tools, commands } = makeHost({ root, workspaceRoot: join(root, "ws") });
  await unit(tools, commands, root, 1, 1, { status: "rejected", valid: false });
  await publishWorkflow(commands, [
    "// workflow-ts-v1",
    "export async function solveStep(ctx) {",
    "  await ctx.remember({ sentinel: 'POLICY-STATE-OWNED-SENTINEL-1B7', budget: 3 });",
    "  await ctx.step({ instruction: 'stored the program note' });",
    "  return { ok: true };",
    "}",
  ].join("\n"));
  await openUnit(commands, root, 3, 2);
  assertWorkflowRan(root);
  const stored = { sentinel: "POLICY-STATE-OWNED-SENTINEL-1B7", budget: 3 };
  assert.deepEqual(rawTaskState(root).policy_state, stored);

  const res = await tools.get("update_task_state").execute("ts-1", {
    hypothesis: "widen the beam first",
    policy_state: { sentinel: "TASK-WRITE-ATTEMPT-SENTINEL", budget: 99 },
  });
  assert.equal(Boolean(res.isError), false, JSON.stringify(res));
  const payload = JSON.parse(res.content[0].text);
  assert.ok(payload.ignored_fields.includes("policy_state"), JSON.stringify(payload.ignored_fields));
  assert.ok(payload.accepted_fields.includes("hypothesis"), JSON.stringify(payload.accepted_fields));
  assert.deepEqual(rawTaskState(root).policy_state, stored, "a TASK patch must not reach the host-owned field");
  assert.equal(readFileSync(taskStatePath(root), "utf8").includes("TASK-WRITE-ATTEMPT-SENTINEL"), false);
});

test("the stored value reaches neither renderSharedTaskStateBlock nor taskStateView", async () => {
  const root = newRoot("policy-state-no-leak-");
  const { tools, commands } = makeHost({ root, workspaceRoot: join(root, "ws") });
  await unit(tools, commands, root, 1, 1, { status: "rejected", valid: false });
  await publishWorkflow(commands, [
    "// workflow-ts-v1",
    "export async function solveStep(ctx) {",
    "  await ctx.remember({ note: 'POLICY-STATE-LEAK-SENTINEL-X9K', tally: { tries: 4 } });",
    "  await ctx.step({ instruction: 'stored a private note' });",
    "  return { ok: true };",
    "}",
  ].join("\n"));
  await openUnit(commands, root, 3, 2);
  assertWorkflowRan(root);
  // Real TASK-visible content, so "the sentinel is absent" is not just "the block is empty".
  await tools.get("update_task_state").execute("ts-1", { hypothesis: "widen the beam first" });

  assert.equal(readFileSync(taskStatePath(root), "utf8").includes("POLICY-STATE-LEAK-SENTINEL-X9K"), true,
    "the value really is in the file this projection is built from");
  const state = readTaskState(taskStatePath(root));
  assert.ok(JSON.stringify(state).includes("POLICY-STATE-LEAK-SENTINEL-X9K"), "and in the parsed state");

  const view = taskStateView(state);
  assert.equal((view as Record<string, unknown>).policy_state, undefined);
  assert.equal(JSON.stringify(view).includes("POLICY-STATE-LEAK-SENTINEL-X9K"), false,
    "taskStateView is spread verbatim into the ADAPT dossier");

  const block = renderSharedTaskStateBlock(state, readProposals(join(root, "proposals.jsonl")));
  assert.ok(block.includes("widen the beam first"), "the block must have rendered real content");
  assert.equal(block.includes("POLICY-STATE-LEAK-SENTINEL-X9K"), false);
});

test("the write is recorded as policy_state_write with a size only, and emits no state_update", async () => {
  const root = newRoot("policy-state-evidence-");
  const { tools, commands } = makeHost({ root, workspaceRoot: join(root, "ws") });
  await unit(tools, commands, root, 1, 1, { status: "rejected", valid: false });
  await publishWorkflow(commands, [
    "// workflow-ts-v1",
    "export async function solveStep(ctx) {",
    "  await ctx.remember({ note: 'POLICY-STATE-EVIDENCE-SENTINEL-2D8', tries: 7 });",
    "  await ctx.step({ instruction: 'stored a private note' });",
    "  return { ok: true };",
    "}",
  ].join("\n"));

  const before = processEvents(root).length;
  await openUnit(commands, root, 3, 2);
  assertWorkflowRan(root);
  const produced = processEvents(root).slice(before);

  const write = produced.find(event => event.type === "policy_state_write");
  assert.ok(write, "the write stays auditable under its own type");
  assert.equal(typeof write.bytes, "number");
  const stored = rawTaskState(root).policy_state;
  assert.equal(write.bytes, JSON.stringify(stored).length);
  assert.equal(JSON.stringify(write).includes("POLICY-STATE-EVIDENCE-SENTINEL-2D8"), false,
    "process evidence carries the size, never the contents");
  assert.equal(produced.some(event => event.type === "state_update"), false,
    "the ADAPT dossier lists state_update rows by type; the program's own notes must not appear there");
});

// recall() is typed Record<string, Json> so that `ctx.recall().myCounter` survives the strict
// compile every workflow body goes through. The guard has to hold the same line, or that signature
// is a promise the next entrypoint finds broken.
test("the store refuses anything that is not a JSON object, so recall()'s signature stays true", () => {
  for (const value of [null, undefined, 42, "a string", true, [1, 2, 3]]) {
    assert.match(policyStateError(value) ?? "", /must be a JSON object/,
      `${JSON.stringify(value ?? null)} must be refused`);
  }
  assert.equal(policyStateError({}), undefined, "the empty object recall() returns must round-trip");
  assert.equal(policyStateError({ tries: 2, branch: "b", seen: [1, 2] }), undefined);

  const circular: Record<string, unknown> = {};
  circular.self = circular;
  assert.match(policyStateError(circular) ?? "", /not JSON-serialisable/);

  assert.match(policyStateError({ blob: "x".repeat(POLICY_STATE_MAX_BYTES) }) ?? "", /over the .* limit/);
  for (const message of [policyStateError(7), policyStateError(circular), policyStateError({ blob: "x".repeat(POLICY_STATE_MAX_BYTES) })]) {
    assert.match(message ?? "", /previous value is kept/,
      "every refusal must say the stored value survived, since the program cannot see the store itself");
  }
});
