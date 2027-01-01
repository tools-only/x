import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { installPiHost, type PiHostOptions } from "../packages/cognitive-harness/src/kernel/host_pi.ts";

// The SettleOutcome the live Pi host hands to a workflow's afterSettle. The workflow runs in a
// worker, so it reports what it saw through ctx.remember(), which lands in task-state.json. The host
// fixture follows tests/kernel_workflow_use_tracking.test.ts.

function makeHost(root: string) {
  const tools = new Map<string, any>();
  const commands = new Map<string, any>();
  const pi: any = {
    registerTool: (tool: any) => tools.set(tool.name, tool),
    on: () => {},
    registerCommand: (name: string, command: any) => commands.set(name, command),
  };
  const options: PiHostOptions = {
    root,
    adapter: {
      domainId: "l3_l5_test",
      describe: () => ({
        taskPrompt: "optimize solver",
        nativeTools: [{ name: "submit_candidate" }],
        unitName: "unit",
        budgets: {},
        defaultEvolution: { mode: "on_events", onEvents: ["invalid"], maxRounds: 4 },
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
    workspacePolicy: { workspaceRoot: join(root, "ws"), enableWorkTool: false, enablePythonTool: false },
  };
  installPiHost(pi, options);
  return { tools, commands };
}

const processEvents = (root: string): Array<Record<string, any>> => readFileSync(join(root, "process-evidence.jsonl"), "utf8")
  .trim().split("\n").map(line => JSON.parse(line));

async function unit(host: ReturnType<typeof makeHost>, root: string,
  sequence: number, iteration: number, receipt: Record<string, unknown>) {
  appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence, type: "input", task: { prompt: "opt", iteration } }) + "\n");
  await host.commands.get("_cognitive_sync").handler(String(sequence));
  const sub = await host.tools.get("submit_candidate").execute(`call-${sequence}`, { action: { answer: "v" } });
  appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({
    sequence: sequence + 1, type: "receipt",
    receipt: { ...receipt, action_id: String(sub.details.action_id), episode_complete: true, iteration },
  }) + "\n");
  await host.commands.get("_cognitive_sync").handler(String(sequence + 1));
}

const recordingWorkflow = [
  "// workflow-ts-v1",
  "export async function solveStep(ctx) {",
  '  await ctx.step({ instruction: "prepare the unit" });',
  "  return { ok: true };",
  "}",
  "export async function afterSettle(outcome, ctx) {",
  "  const has = (key: string) => Object.prototype.hasOwnProperty.call(outcome, key);",
  "  await ctx.remember({",
  "    has_improved: has('improved'),",
  "    has_noProgress: has('noProgress'),",
  "    has_modelFailure: has('modelFailure'),",
  "    outcome: JSON.parse(JSON.stringify(outcome)),",
  "  });",
  "  return { ok: true };",
  "}",
].join("\n");

async function publishWorkflow(host: ReturnType<typeof makeHost>) {
  let step = 0;
  const call = (id: string, name: string, args: Record<string, unknown>) => ({
    role: "assistant", stopReason: "toolUse", usage: { input: 10, output: 10 },
    content: [{ type: "toolCall", id, name, arguments: args }],
  });
  await host.commands.get("_cognitive_adapt").handler("", {
    model: { id: "mock-model", provider: "mock" },
    thinkingLevel: "off",
    modelRegistry: {
      streamSimple: () => ({
        result: async () => ++step === 1
          ? call("def_wf", "reflect_component", { op: "define", kind: "orchestration", name: "outcome_probe_wf", summary: "record the outcome", body: recordingWorkflow })
          : call("fin", "finish_evolution", { decision: "evolved", note: "workflow published" }),
      }),
    },
  });
}

/** Settle exactly one unit under the recording workflow and return what its afterSettle saw. */
async function observeAfterSettle(receipt: Record<string, unknown>) {
  const root = mkdtempSync(join(tmpdir(), "settle-outcome-"));
  mkdirSync(join(root, "ws"), { recursive: true });
  const host = makeHost(root);
  // Unscored and rejected, so it opens ADAPT without leaving a score baseline behind.
  await unit(host, root, 1, 1, { status: "rejected", valid: false });
  await publishWorkflow(host);
  await unit(host, root, 3, 2, receipt);

  const events = processEvents(root);
  assert.equal(events.find(event => event.type === "workflow_solve_step")?.component, "outcome_probe_wf");
  assert.equal(events.find(event => event.type === "workflow_schedule")?.after_settle, "executed",
    JSON.stringify(events.filter(event => event.type === "orchestration_error")));
  const seen = JSON.parse(readFileSync(join(root, "task-state.json"), "utf8")).policy_state;
  assert.ok(seen, "afterSettle must have recorded the outcome it was handed");
  assert.equal(seen.has_modelFailure, false, "the live host has no model-failure concept on this path");
  return seen;
}

test("an improving receipt reaches afterSettle as improved=true, noProgress=false", async () => {
  const seen = await observeAfterSettle({ status: "executed", valid: true, improved: true, score: 0.75 });
  assert.equal(seen.has_improved, true);
  assert.equal(seen.has_noProgress, true);
  assert.equal(seen.outcome.improved, true);
  assert.equal(seen.outcome.noProgress, false);
});

test("a comparable non-improvement reaches afterSettle as improved=false, noProgress=true", async () => {
  const seen = await observeAfterSettle({ status: "executed", valid: true, improved: false, score: 0.25 });
  assert.equal(seen.has_improved, true);
  assert.equal(seen.has_noProgress, true);
  assert.equal(seen.outcome.improved, false);
  assert.equal(seen.outcome.noProgress, true);
});

test("a receipt that is not comparable leaves both improved and noProgress absent, not false", async () => {
  // A first score with no baseline and no verdict, and a rejected receipt.
  for (const receipt of [{ status: "executed", valid: true, score: 0.5 }, { status: "rejected", valid: false }]) {
    const seen = await observeAfterSettle(receipt);
    assert.equal(seen.has_improved, false, JSON.stringify({ receipt, seen }));
    assert.equal(seen.has_noProgress, false, JSON.stringify({ receipt, seen }));
  }
});

test("valid, score and summary still carry the receipt's verdict, score and status", async () => {
  const scored = await observeAfterSettle({ status: "executed", valid: true, improved: true, score: 0.75 });
  assert.equal(scored.outcome.valid, true);
  assert.equal(scored.outcome.score, 0.75);
  assert.equal(scored.outcome.summary, "executed");

  const rejected = await observeAfterSettle({ status: "rejected", valid: false });
  assert.equal(rejected.outcome.valid, false);
  assert.equal(rejected.outcome.score, null);
  assert.equal(rejected.outcome.summary, "rejected");
});
