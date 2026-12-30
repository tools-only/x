import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { installPiHost } from "../packages/cognitive-harness/src/kernel/host_pi.ts";

// Gate-level only: the codemode executor belongs to Pi, so no body is executed here.

async function makeHost() {
  const root = mkdtempSync(join(tmpdir(), "adapt-codemode-"));
  const workspaceRoot = join(root, "workspace");
  mkdirSync(workspaceRoot, { recursive: true });

  const tools = new Map<string, any>();
  const hooks = new Map<string, any>();
  const commands = new Map<string, any>();
  let activeTools = ["read", "grep", "bash", "codemode", "write", "edit", "submit_candidate"];
  const pi: any = {
    registerTool: (tool: any) => tools.set(tool.name, tool),
    on: (name: string, fn: any) => hooks.set(name, fn),
    registerCommand: (name: string, command: any) => commands.set(name, command),
    getActiveTools: () => [...activeTools],
    setActiveTools: (names: string[]) => { activeTools = [...names]; },
  };
  installPiHost(pi, {
    root,
    adapter: {
      domainId: "dsl_test",
      describe: () => ({ taskPrompt: "", nativeTools: [{ name: "submit_candidate" }], unitName: "unit", budgets: {} }),
      onInput: (raw: any) => [{ unitId: 1, actor: "system", kind: "input", payload: { goalSummary: "task", ...raw } }],
      onReceipt: (raw: any) => [{ unitId: 1, actor: "system", kind: "receipt", payload: { ...(raw.receipt ?? raw), valid: true } }],
      closeUnit: () => ({ unitId: 1, valid: true, done: false, failures: 0, provenance: "evaluator", score: 10, summary: "ok" }),
    },
    reviewPrompt: "ADAPT review",
    prime: [true, true, true, true],
    evolutionEnabled: true,
    reviewPrompts: { unified: "ADAPT review" },
    defaultEvolution: { mode: "on_events", onEvents: ["invalid", "no_progress"], minNoProgressStreak: 2, noProgressCooldown: 1, milestoneEveryN: 1, strategyEveryN: 1, maxRounds: 6 },
    submission: { name: "submit_candidate", detailsKey: "candidate" },
    queryMarker: "## Current task query",
    workspacePolicy: { workspaceRoot, codemodeActive: true, enableWorkTool: false, enablePythonTool: false },
  });
  hooks.get("session_start")?.();

  const enterAdapt = async () => {
    const event = (value: Record<string, unknown>) =>
      appendFileSync(join(root, "public-events.jsonl"), JSON.stringify(value) + "\n");
    event({ sequence: 1, type: "input", task: { target: "x.py" } });
    await commands.get("_cognitive_sync").handler("1");
    const submitted = await tools.get("submit_candidate").execute("s1", { action: { v: 1 } });
    event({ sequence: 2, type: "receipt", receipt: { action_id: submitted.details.action_id, status: "executed",
      valid: true, improved: true, score: 10, episode_complete: true, run_complete: false } });
    await commands.get("_cognitive_sync").handler("2");
    await commands.get("_cognitive_adapt_begin").handler("");
    assert.equal(JSON.parse(readFileSync(join(root, "adapt-begin.json"), "utf8")).ok, true);
  };

  return { toolCall: hooks.get("tool_call"), enterAdapt, activeTools: () => activeTools };
}

const codemodeCall = () => ({ toolName: "codemode", input: { code: "return await tools.read({ path: 'x.py' })" } });

test("R1: a codemode call is not blocked during an ADAPT turn", async () => {
  const host = await makeHost();
  await host.enterAdapt();
  assert.equal(await host.toolCall(codemodeCall()), undefined);
});

test("R2: the same codemode body passes the gate on the TASK side and on the ADAPT side", async () => {
  const host = await makeHost();
  const call = codemodeCall();
  assert.ok(host.activeTools().includes("codemode"));
  assert.equal(await host.toolCall(call), undefined);
  await host.enterAdapt();
  assert.ok(host.activeTools().includes("codemode"));
  assert.equal(await host.toolCall(call), undefined);
});

test("C1/C2: nested shell, mutation and submission calls stay blocked during an ADAPT turn", async () => {
  const host = await makeHost();
  await host.enterAdapt();
  for (const [toolName, input] of [
    ["bash", { command: "echo hi" }],
    ["write", { path: "x.py" }],
    ["edit", { path: "x.py" }],
    ["submit_candidate", {}],
  ] as const) {
    const decision = await host.toolCall({ toolName, input: { ...input }, parentToolCallId: "cm1" });
    assert.equal(decision?.block, true, toolName);
    assert.match(decision.reason, /^ADAPT review/, toolName);
  }
});

test("C3: outside an ADAPT turn codemode and its nested calls are not gated", async () => {
  const host = await makeHost();
  assert.ok(host.activeTools().includes("codemode"));
  assert.equal(await host.toolCall(codemodeCall()), undefined);
  assert.equal(await host.toolCall({ toolName: "bash", input: { command: "echo hi" }, parentToolCallId: "cm1" }), undefined);
});
