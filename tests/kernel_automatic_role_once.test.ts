import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { installPiHost, type PiHostOptions } from "../packages/cognitive-harness/src/kernel/host_pi.ts";

function makeHost(root: string, workspaceRoot: string) {
  const tools = new Map<string, any>();
  const hooks = new Map<string, any>();
  const commands = new Map<string, any>();
  const pi: any = {
    registerTool: (tool: any) => tools.set(tool.name, tool),
    on: (name: string, fn: any) => hooks.set(name, fn),
    registerCommand: (name: string, command: any) => commands.set(name, command),
  };
  const options: PiHostOptions = {
    root,
    adapter: {
      domainId: "dsl_test",
      describe: () => ({ taskPrompt: "", nativeTools: [{ name: "submit_candidate" }], unitName: "unit", budgets: {} }),
      onInput: (raw: any) => [{ unitId: 1, actor: "system", kind: "input", payload: { goalSummary: "task", ...raw } }],
      onReceipt: (raw: any) => [{ unitId: 1, actor: "system", kind: "receipt",
        payload: { ...(raw.receipt ?? raw), valid: (raw.receipt ?? raw).status === "executed" } }],
      closeUnit: (raw: any) => ({ unitId: 1, valid: (raw.receipt ?? raw).status === "executed", done: false,
        failures: 0, provenance: "evaluator", summary: "settled" }),
    },
    reviewPrompt: "ADAPT review",
    prime: [true, true, true, true],
    evolutionEnabled: false,
    submission: { name: "submit_candidate", detailsKey: "candidate" },
    queryMarker: "## Current task query",
    workspacePolicy: { workspaceRoot, enableWorkTool: false, enablePythonTool: false },
  };
  installPiHost(pi, options);
  return { tools, hooks, commands };
}

const events = (root: string) => readFileSync(join(root, "events.jsonl"), "utf8")
  .split("\n").filter(Boolean).map(line => JSON.parse(line));

test("a sensor runs once per synced event, not once per host that owns the hook", async () => {
  const root = mkdtempSync(join(tmpdir(), "sensor-once-"));
  const workspaceRoot = join(root, "workspace");
  mkdirSync(workspaceRoot, { recursive: true });
  const { tools, commands, hooks } = makeHost(root, workspaceRoot);
  try {
    const defined = await tools.get("reflect_component").execute("t1", {
      op: "define", kind: "tool", name: "watcher", layer: "L3", role: "sensor",
      body: "def watcher(args):\n    return {'note': 'observed'}\n", summary: "watcher",
    });
    assert.equal(Boolean(defined.isError), false, JSON.stringify(defined));

    appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 1, type: "input", task: { target: "x.py" } }) + "\n");
    await commands.get("_cognitive_sync").handler("1");
    const sub = await tools.get("submit_candidate").execute("s1", { action: { answer: "x" } });
    assert.equal(Boolean(sub.isError), false, JSON.stringify(sub));
    appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 2, type: "receipt",
      receipt: { action_id: sub.details.action_id, status: "executed", episode_complete: true, run_complete: false } }) + "\n");
    await commands.get("_cognitive_sync").handler("2");

    const mine = (kind: string) => events(root)
      .filter(entry => entry.kind === kind && entry.payload?.component?.name === "watcher");
    // host_pi's runRole("digest") and the kernel's own automatic() select the same tools, because
    // isSensorRole covers sensor and digest alike, and host_pi drives both. One observation per
    // synced event is the whole point: two means the tool was paid for twice.
    assert.equal(mine("observation").length, 2,
      `expected one observation for the input and one for the receipt, got ${JSON.stringify(mine("observation").map(e => e.seq))}`);
    // The two halves also disagreed about attribution, and only one of them can be right: reading a
    // sensor is not the agent changing its action.
    assert.deepEqual(mine("receipt").filter(entry => entry.payload.changed_action === true), [],
      "an automatic sensor read must not be recorded as having changed the action");
    const viaValues = [...new Set(mine("bound_use").map(entry => entry.payload.via))];
    assert.deepEqual(viaValues, ["digest"], `every run must come from the host's role hook: ${JSON.stringify(viaValues)}`);
  } finally { hooks.get("session_shutdown")?.(); }
});
