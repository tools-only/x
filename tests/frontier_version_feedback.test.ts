import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { LayeredComponents } from "../packages/cognitive-harness/src/arc_layered_components.ts";

function invoke(root: string, payload: Record<string, unknown>): Promise<any> {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, ["--experimental-transform-types", resolve("integrations/frontier_engineering/runtime.ts")]);
    let stdout = "", stderr = "";
    child.stdout.setEncoding("utf8").on("data", value => stdout += value);
    child.stderr.setEncoding("utf8").on("data", value => stderr += value);
    child.on("error", fail);
    child.on("close", code => code === 0 ? done(JSON.parse(stdout)) : fail(Error(stderr)));
    child.stdin.end(JSON.stringify({ root, task: "optimize a public candidate", code: "0", history: "",
      model: "scripted", max_tokens: 1024, ...payload }));
  });
}

test("component receipt distinguishes visible bodies, skill reads and live injection", async () => {
  const root = mkdtempSync(join(tmpdir(), "frontier-usage-"));
  const components = new LayeredComponents(join(root, "harness/components"));
  const memory = components.reflect("add", "memory", "evidence", "public hypothesis");
  components.reflect("add", "tool", "uncalled", "def run(args):\n    return 7");
  components.reflect("add", "subagent", "uncalled_role", "Review public facts");
  components.reflect("add", "skill", "procedure", "Inspect public evidence", "Inspect evidence");
  let calls = 0;
  const server = createServer(async (req, res) => {
    for await (const _ of req) {}
    calls++;
    const response = calls === 1 ? { action: { op: "read_component", kind: "tool", name: "uncalled" } }
      : calls === 2 ? { action: { op: "read_component", kind: "skill", name: "procedure" } }
      : { code: "1" };
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(response) } }] }));
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const result = await invoke(root, { op: "propose", unit_id: 1, max_turns: 4,
      api_base: `http://127.0.0.1:${(server.address() as any).port}`, remaining_model_calls: null });
    assert.deepEqual(result.used.sort(), ["memory/evidence@v1", "skill/procedure@v1"]);
    const usage = result.component_usage;
    assert.equal(usage.find((item: any) => item.ref.name === "evidence").ref.hash, memory.hash);
    assert.deepEqual(usage.find((item: any) => item.ref.name === "evidence").uses, ["live_injection"]);
    assert.deepEqual(usage.find((item: any) => item.ref.name === "uncalled").uses, []);
    assert.equal(usage.find((item: any) => item.ref.name === "uncalled").reads, 1);
    assert.deepEqual(usage.find((item: any) => item.ref.name === "uncalled_role").uses, []);
    assert.ok(usage.every((item: any) => item.changed_action === "unknown"));
  } finally { server.close(); }
});

test("successful test allows one evidence-based continuation; publication alone settles", async () => {
  const root = mkdtempSync(join(tmpdir(), "frontier-continuation-"));
  let calls = 0;
  const server = createServer(async (req, res) => {
    for await (const _ of req) {}
    calls++;
    const response = calls === 1 ? { action: { op: "test_policy", body: `// loop-policy-ts-v1
import type {PolicyResult} from "@harness/orchestration";
export function initialState(){return null;}
export function reduce():PolicyResult{return {state:null,policy:{use:{},flow:{onSettle:"inherit"}}};}` } }
      : { changes: [{ op: calls === 2 ? "add" : "revise", kind: "memory", name: "tested", body: `revision ${calls}` }], continue: true };
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(response) } }] }));
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const base = { op: "evolve", api_base: `http://127.0.0.1:${(server.address() as any).port}`, remaining_model_calls: null,
      feedback: { valid: true, metrics: {} }, pass_result: { pass: 1, max_iterations: 3, executed: 1, new_states: 1,
        failures: 0, surprises: 0, completed: false, no_progress: false, facts: [] } };
    const tested = await invoke(root, { ...base, max_turns: 3 });
    assert.equal(tested.continue_evolution, true);
    assert.equal(tested.continuation_evidence[0].op, "test_policy");
    const unchanged = await invoke(root, base);
    assert.equal(unchanged.continue_evolution, false);
    assert.equal(unchanged.continuation_stop, "no_new_evidence");
  } finally { server.close(); }
});

test("a failed bound tool never becomes successful use", async () => {
  const root = mkdtempSync(join(tmpdir(), "frontier-failed-use-"));
  const components = new LayeredComponents(join(root, "harness/components"));
  const tool = components.reflect("add", "tool", "broken", "def run(args):\n    raise ValueError('controlled failure')");
  let calls = 0;
  const server = createServer(async (req, res) => {
    for await (const _ of req) {}
    calls++;
    const response = calls === 1 ? { action: { op: "run_tool", name: "broken", args: {} } } : { code: "1" };
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(response) } }] }));
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const result = await invoke(root, { op: "propose", unit_id: 1, max_turns: 4,
      api_base: `http://127.0.0.1:${(server.address() as any).port}`, remaining_model_calls: null });
    assert.deepEqual(result.used, []);
    assert.equal(result.receipts[0].ref.hash, tool.hash);
    assert.ok(result.receipts[0].receipt.error);
    assert.deepEqual(result.component_usage[0].uses, []);
    assert.equal(result.component_usage[0].failures.length, 1);
  } finally { server.close(); }
});
