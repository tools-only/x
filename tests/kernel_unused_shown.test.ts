import assert from "node:assert/strict";
import test from "node:test";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installPiHost } from "../packages/cognitive-harness/src/kernel/host_pi.ts";
import { EventLog } from "../packages/cognitive-harness/src/kernel/event_log.ts";
import { ContinuityStateStore } from "../packages/cognitive-harness/src/kernel/continuity_state.ts";
import { diagnosticSnapshot, renderDiagnosticSummary, renderFocusedDiagnostics } from "../packages/cognitive-harness/src/kernel/diagnostic_snapshot.ts";
import { EpisodeStore, FactLedger } from "../packages/cognitive-harness/src/index.ts";

// Events come from the real Pi host hooks: hand-built logs carry ids and ordering the host may not produce.
async function drive(options: { read?: boolean; close?: boolean; provenance?: "evaluator" | "host" }) {
  const root = mkdtempSync(join(tmpdir(), "kernel-unused-shown-"));
  const workspaceRoot = join(root, "workspace");
  mkdirSync(workspaceRoot, { recursive: true });
  const tools = new Map<string, any>(), hooks = new Map<string, any>(), commands = new Map<string, any>();
  installPiHost({
    registerTool: (tool: any) => tools.set(tool.name, tool),
    on: (name: string, fn: any) => hooks.set(name, fn),
    registerCommand: (name: string, command: any) => commands.set(name, command),
  } as any, {
    root,
    adapter: {
      domainId: "dsl_test",
      describe: () => ({ taskPrompt: "", nativeTools: [{ name: "submit_candidate" }], unitName: "unit", budgets: {} }),
      onInput: (raw: any) => [{ unitId: 1, actor: "system", kind: "input", payload: { goalSummary: "task", ...raw } }],
      onReceipt: (raw: any) => [{ unitId: 1, actor: "system", kind: "receipt", payload: { ...(raw.receipt ?? raw), valid: true } }],
      closeUnit: () => ({ unitId: 1, valid: true, done: false, failures: 0, provenance: options.provenance ?? "evaluator", summary: "settled" }),
    },
    reviewPrompt: "ADAPT review", prime: [true, true, true, true], evolutionEnabled: true, starterPack: true,
    submission: { name: "submit_candidate", detailsKey: "candidate" }, queryMarker: "## Current task query",
    workspacePolicy: { workspaceRoot, enableWorkTool: false, enablePythonTool: true },
  });
  const publicLog = join(root, "public-events.jsonl");
  appendFileSync(publicLog, JSON.stringify({ sequence: 1, type: "input", task: { target: "x.py" } }) + "\n");
  await commands.get("_cognitive_sync").handler("1");
  const taskPrompt = async () => (await hooks.get("before_agent_start")({ systemPrompt: "", prompt: "## Current task query\nx" }, {})).systemPrompt as string;
  const prompts = [await taskPrompt()];
  if (options.read) await tools.get("read_component").execute("r1", { kind: "skill", name: "method_loop" });
  let adapt = "";
  if (options.close) {
    const submitted = await tools.get("submit_candidate").execute("s1", { action: { answer: "x" } });
    appendFileSync(publicLog, JSON.stringify({ sequence: 2, type: "receipt",
      receipt: { action_id: submitted.details.action_id, status: "executed", episode_complete: true, run_complete: false } }) + "\n");
    await commands.get("_cognitive_sync").handler("2");
    await commands.get("_cognitive_adapt").handler("", { model: { id: "fixture", provider: "fixture" }, modelRegistry: {
      streamSimple: (_model: any, request: any) => {
        adapt ||= String(request.messages?.[0]?.content?.[0]?.text ?? request.messages?.[0]?.content ?? "");
        return { result: async () => ({ stopReason: "toolUse", usage: {}, content: [
          { type: "toolCall", id: "fin", name: "finish_evolution", arguments: { decision: "no_change", note: "done" } }] }) };
      },
    } });
  }
  prompts.push(await taskPrompt());
  const log = new EventLog(join(root, "events.jsonl"));
  const continuity = new ContinuityStateStore(join(root, "continuity-state.json"), {
    facts: new FactLedger(join(root, "facts-probe.json")), episodes: new EpisodeStore(join(root, "episodes-probe.json")) }).snapshot();
  assert.equal(continuity.unitId, JSON.parse(readFileSync(join(root, "continuity-state.json"), "utf8")).unitId);
  const snapshot = diagnosticSnapshot({ log, continuity });
  const unused = snapshot.capabilityFriction.unusedShownComponents.map(item => `${item.ref.split(":")[0]} x${item.shownRequests}`);
  assert.ok(log.list().some(event => event.kind === "component_exposure"), "the scenario must actually show a component");
  for (const prompt of prompts) {
    assert.match(prompt, /Diagnostics: repeated_actions=/);
    assert.doesNotMatch(prompt, /unused_shown|unusedShownComponents/);
  }
  return { snapshot, unused, adapt };
}

test("a component shown in a closed unit and never used is reported to review and not to TASK", async () => {
  const { snapshot, unused, adapt } = await drive({ close: true });
  assert.deepEqual(unused, ["skill/method_loop@v1 x1"]);
  assert.match(adapt, /unused_shown=1/);
  assert.match(renderDiagnosticSummary(snapshot), /unused_shown=1/);
  assert.match(renderFocusedDiagnostics(snapshot, ["capabilityFriction"]), /"unusedShownComponents":\[\{/);
  assert.doesNotMatch(renderFocusedDiagnostics(snapshot, ["capabilityFriction"], "task"), /unused_shown|unusedShownComponents/);
});

test("a component that was read in a closed unit is not unused", async () => {
  const { unused, adapt } = await drive({ read: true, close: true });
  assert.deepEqual(unused, []);
  assert.match(adapt, /unused_shown=0/);
});

test("a component read in a still-open unit is not unused", async () => {
  assert.deepEqual((await drive({ read: true })).unused, []);
});

test("a component shown in a still-open unit is not yet unused", async () => {
  assert.deepEqual((await drive({})).unused, []);
});

test("a read counts as use when the unit closes with a host-provenance outcome", async () => {
  assert.deepEqual((await drive({ read: true, close: true, provenance: "host" })).unused, []);
});
