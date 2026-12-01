import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { installLayered } from "../demo/arc_layered_extension.ts";
import { LayeredPython } from "../demo/arc_layered_python.ts";

async function session(evolution = false, size = 2, levelAfter = Infinity) {
  const root = mkdtempSync(join(tmpdir(), "layered-tool-lifecycle-"));
  const handlers: Record<string, any> = {}, tools: Record<string, any> = {};
  let actions = 0;
  const frame = () => ({ frames: [Array.from({ length: size }, (_, y) => Array.from({ length: size }, (_, x) =>
    y === size - 1 && x === size - 1 ? actions % 2 : 0))], state: "NOT_FINISHED", levels_completed: actions >= levelAfter ? 1 : 0,
    win_levels: 2, agent_available_actions: ["RESET", "ACTION1"],
    action_budget: { total_used: actions, total_maximum: 30, used: actions, maximum: 30 } });
  const bridge = { state: async () => frame(), act: async () => { actions++; return frame(); } };
  const python = new LayeredPython(bridge as any, { numericGrid: true, undo: false, timeoutMs: 30000,
    outputChars: 4096, maxActionsPerCall: 16, workDir: join(root, "work"), competition: false, expect: true, graph: true });
  const pi: any = { on: (name: string, handler: any) => { handlers[name] = handler; },
    registerTool: (tool: any) => { tools[tool.name] = tool; }, appendEntry() {}, sendMessage() {} };
  installLayered(pi, python, { root, harnessProfile: true, primeP1: true, evolution, noImage: true,
    scale: 1, gridLines: false, reminder: false, contextTarget: 0, idleContinuations: 2,
    segmentSeconds: 600, segmentTokens: 100000, maxActionsPerCall: 16, outputTokens: 0,
    stuckAfter: 16, foldAfter: 3, compactMargin: 16384, notebook: false } as any);
  const rows = (kind: string) => readFileSync(join(root, "harness", "layered.jsonl"), "utf8").trim().split("\n")
    .map(line => JSON.parse(line)).filter(row => row.kind === kind);
  const call = (code: string) => tools.python.execute("task", { code }, undefined, undefined, {});
  return { root, handlers, python, call, rows, actions: () => actions };
}

const textOf = (message: any) => message.content.filter((part: any) => part.type === "text").map((part: any) => part.text).join("\n");

test("a TASK-authored state tool is validated and bound through the real Python kernel", async () => {
  const { root, handlers, python, call, rows, actions } = await session();
  try {
    await handlers.before_agent_start({});
    handlers.turn_start();
    const published = await call("@tool\ndef state_digest():\n    # layer: L2\n    return {'step': current_frame.step}");
    assert.equal(published.isError, undefined);
    assert.equal(actions(), 0, "publication and validation cannot act");
    const bindings = rows("tool_auto_bound");
    assert.equal(bindings.length, 1, "publication must reach a successful protected trial without TASK-only fixture evidence");
    assert.equal(bindings[0].role, "state_tool");
    assert.equal(JSON.parse(readFileSync(join(root, "harness", "auto-bindings.json"), "utf8")).state_tool, "state_digest");
    await handlers.before_agent_start({});
    handlers.turn_start();
    await call("submit_actions('UP')");
    const next = await handlers.before_agent_start({});
    assert.match(textOf(next.message), /STATE DIGEST.*state_digest v1.*'step': 1/);
    assert.equal(actions(), 1);
  } finally { python.close(); }
});

test("a board-state result larger than the preview still validates and binds", async () => {
  const { handlers, python, call, rows, actions } = await session(false, 16);
  try {
    await handlers.before_agent_start({});
    handlers.turn_start();
    await call("@tool\ndef board_state():\n    return {'grid': current_frame.grid, 'step': current_frame.step}");
    assert.equal(rows("tool_auto_bound").at(-1)?.name, "board_state");
    assert.equal(actions(), 0);
    await handlers.before_agent_start({});
    handlers.turn_start();
    await call("submit_actions('UP')");
    const next = await handlers.before_agent_start({});
    assert.match(textOf(next.message), /STATE DIGEST.*board_state v1/);
    assert.equal(actions(), 1);
  } finally { python.close(); }
});

test("an Evolution-authored tool reaches the same binding and post-action readout path", async () => {
  const { handlers, python, call, rows, actions } = await session(true);
  let round = 0;
  const ctx: any = { model: { id: "same", maxTokens: 4096 }, modelRegistry: { streamSimple: () => ({ result: async () => ({
    role: "assistant", stopReason: "toolUse", usage: { input: 10, output: 5, totalTokens: 15 },
    content: [{ type: "toolCall", id: `review-${++round}`, name: round === 1 ? "python_inspect" : "finish_evolution",
      arguments: round === 1 ? { code: "@tool\ndef state_summary():\n    # layer: L2\n    return {'step': current_frame.step}" }
        : { decision: "evolved", note: "published" } }],
  }) }) } };
  try {
    await handlers.before_agent_start({}, ctx);
    handlers.turn_start();
    await call("print(current_frame.step)");
    await call("print(current_frame.step)");
    await handlers.before_agent_start({}, ctx);
    assert.equal(rows("evolution_round").filter(row => row.boundary === "observation_offload").length, 1);
    assert.equal(rows("tool_auto_bound").at(-1)?.name, "state_summary");
    assert.equal(actions(), 0);
    handlers.turn_start();
    await call("submit_actions('UP')");
    const next = await handlers.before_agent_start({}, ctx);
    assert.match(textOf(next.message), /STATE DIGEST.*state_summary v1.*'step': 1/);
  } finally { python.close(); }
});

test("read-only tool validation does not execute an acting zero-argument helper", async () => {
  const { handlers, python, call, rows, actions } = await session();
  try {
    await handlers.before_agent_start({});
    handlers.turn_start();
    await call("@tool\ndef action_helper():\n    submit_actions('UP')\n    return {'done': True}");
    assert.equal(actions(), 0);
    assert.equal(rows("tool_auto_bound").length, 0);
  } finally { python.close(); }
});

test("observation offload follows actual repeated scans, not repeated state rendering", async () => {
  const { handlers, python, call, rows } = await session(true);
  const ctx: any = { model: { id: "same", maxTokens: 4096 }, modelRegistry: { streamSimple: () => ({ result: async () => ({
    role: "assistant", stopReason: "toolUse", usage: { input: 10, output: 5, totalTokens: 15 },
    content: [{ type: "toolCall", id: "finish", name: "finish_evolution", arguments: { decision: "no_change", note: "reviewed" } }],
  }) }) } };
  try {
    await handlers.before_agent_start({}, ctx);
    handlers.turn_start();
    await call("print(current_frame.step)");
    await handlers.before_agent_start({}, ctx);
    await handlers.before_agent_start({}, ctx);
    assert.equal(rows("evolution_round").filter(row => row.boundary === "observation_offload").length, 0,
      "rendering the same last observation twice does not establish repetition");
    handlers.turn_start();
    await call("print(current_frame.step)");
    await handlers.before_agent_start({}, ctx);
    assert.equal(rows("evolution_round").filter(row => row.boundary === "observation_offload").length, 1);
  } finally { python.close(); }
});

test("a tool published right after a level change still reaches a successful auto-bind trial", async () => {
  const { handlers, python, call, rows, actions } = await session(false, 2, 2);
  try {
    await handlers.before_agent_start({});
    handlers.turn_start();
    await call("submit_actions(['UP', 'UP'], stop_on_noop=False)");
    assert.equal(actions(), 2, "the batch must reach the level change");
    await handlers.before_agent_start({});
    handlers.turn_start();
    const published = await call("@tool\ndef level_probe():\n    return {'step': current_frame.step}");
    assert.equal(published.isError, undefined);
    assert.equal(rows("tool_auto_bound").at(-1)?.name, "level_probe",
      "publication in the first turn after a level change must still reach a successful protected trial");
  } finally { python.close(); }
});
