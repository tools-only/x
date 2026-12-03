import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { arcEnvAdapter } from "../demo/arc_env_adapter.ts";
import { installLayered } from "../demo/arc_layered_extension.ts";

const board = Array.from({ length: 64 }, () => Array(64).fill(0));
const textOf = (content: any[]) => content.filter(part => part.type === "text").map(part => part.text).join("\n");

function setupV2(overrides: Record<string, unknown> = {}) {
  const handlers: Record<string, any> = {}, tools: Record<string, any> = {};
  const pi: any = {
    on: (name: string, handler: any) => { handlers[name] = handler; },
    registerTool: (tool: any) => { tools[tool.name] = tool; },
    sendMessage() {}, appendEntry() {},
    getActiveTools: () => Object.keys(tools), setActiveTools() {},
  };
  const game: any = { level: 1, levels_completed: 0, win_levels: 3, state: "NOT_FINISHED", step: 0,
    actions_used: 0, budget_left: 40, valid_actions: ["UP", "RESET"], frame: board, stale_steps: 0 };
  const python: any = { next: null, init: async () => game, state: () => game, close() {},
    setMaxActionsPerCall() {}, takeMiniReview: () => game.mini_review ?? null,
    async run() { return { text: "ok", acted: this.next, steps: this.next?.steps ?? [], images: [], metrics: {}, truncated: false }; } };
  const root = mkdtempSync(join(tmpdir(), "layered-prompt-v2-"));
  installLayered(pi, python, { root, harnessProfile: true, promptV2: true, noImage: true, reminder: true,
    evolution: false, boardInventory: false, consult: true, scale: 4, gridLines: false,
    contextCap: 100000, contextTarget: 50000, diffImage: false, idleContinuations: 2,
    segmentSeconds: 600, segmentTokens: 100000, maxActionsPerCall: 16,
    outputTokens: 4096, stuckAfter: 16, foldAfter: 0, compactMargin: 0, notebook: false,
    flags: { expect: true, graph: true, model: true, work: true }, ...overrides } as any);
  return { handlers, tools, game, python, root };
}

test("integrated v2 describes level lifecycle and optional model services", async () => {
  const oldPrompt = arcEnvAdapter.systemPrompt({ expect: true, model: true, graph: true }, 16, true);
  assert.match(oldPrompt, /ACTIVE HARNESS/);
  const v2 = setupV2();
  const result = await v2.handlers.before_agent_start({}, {});
  const system = result.systemPrompt;
  assert.match(system, /unknown.*turn-based grid/i);
  assert.doesNotMatch(system, /predict\(frame, action\)/);
  assert.match(system, /Tool Calling Contract/);
  assert.match(system, /never a standalone native tool/);
  assert.match(system, /test_world_model\(/);
  assert.match(system, /plan_with_model\(/);
  assert.match(system, /all_history.*all_transitions/);
  assert.match(system, /initial_state\(frame\).*step\(state, action\).*render\(state\)/);
  assert.match(system, /use_model_guard=False/);
  assert.doesNotMatch(system, /persists between calls and across levels/);
  const noModel = setupV2({ flags: { model: false, work: true } });
  assert.doesNotMatch((await noModel.handlers.before_agent_start({}, {})).systemPrompt,
    /test_world_model\(|plan_with_model\(/);
  assert.doesNotMatch(system, /\{\{[?/]/);
  assert.doesNotMatch(system, /L1|L3|L4|L5|COMPLIANCE_GAP|hazard cell|border bar/);
});

for (const variant of ["base", "harness", "minimal"]) {
  test(`${variant} prompt exposes the full-history recovery bindings`, async () => {
    const h = setupV2({ promptV2: false, harnessProfile: variant !== "base", minimalBasePrompt: variant === "minimal" });
    const { systemPrompt } = await h.handlers.before_agent_start({}, {});
    assert.match(systemPrompt, /all_history/);
    assert.match(systemPrompt, /all_transitions/);
    assert.doesNotMatch(systemPrompt, /namespace persists through the game|history`: every step so far|`transitions` holds all recorded transitions/);
  });
}

test("v2 state preserves GAME_OVER and removes process advice; legacy retains it", async () => {
  const v2 = setupV2();
  const old = setupV2({ promptV2: false });
  for (const h of [v2, old]) {
    h.game.state = "GAME_OVER";
    h.game.valid_actions = ["RESET"];
    h.game.unchecked_batches = 4;
    h.game.mini_review = "a process suggestion";
    await h.handlers.before_agent_start({}, {});
  }
  const v2Text = textOf(v2.handlers.before_agent_start ? (await v2.handlers.before_agent_start({}, {})).message.content : []);
  const oldText = textOf((await old.handlers.before_agent_start({}, {})).message.content);
  assert.match(v2Text, /GAME_OVER.*RESET/);
  assert.match(v2Text, /Valid actions: RESET/);
  assert.doesNotMatch(v2Text, /Unchecked:|MINI REVIEW|COMPONENT NOTICE|LOOP PASS|consult\("reframer"/);
  assert.match(oldText, /Unchecked:|MINI REVIEW/);
});

test("v2 reframer consult supplies concise evidence-bound role to the same model", async () => {
  const h = setupV2();
  await h.handlers.before_agent_start({}, {});
  let role = "", chosenModel = "";
  const ctx: any = { model: { id: "same", maxTokens: 4096 }, modelRegistry: { streamSimple: (model: any, input: any) => {
    chosenModel = model.id;
    role = input.systemPrompt;
    return { result: async () => ({ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "test a different assumption" }],
      usage: { input: 5, output: 6, totalTokens: 11 } }) };
  } } };
  const result = await h.tools.consult.execute("request", { name: "reframer", question: "What am I assuming?" }, undefined, undefined, ctx);
  assert.equal(result.isError, undefined);
  assert.equal(chosenModel, "same");
  assert.match(role, /Unexamined Assumption|unexamined assumption/);
  assert.match(role, /Competing Explanations|H1.*H2/s);
  assert.doesNotMatch(role, /s_div|L3|L4/);
});

test("v2 automatic evolution ignores ordinary probes and audits deep stall once per level", async () => {
  const previous = process.env.ARC_LAYERED_EVOLUTION;
  process.env.ARC_LAYERED_EVOLUTION = "1";
  try {
  const h = setupV2({ evolution: true });
  await h.handlers.before_agent_start({}, {});
  const seen: string[] = [];
  const ctx: any = { model: { id: "same", maxTokens: 4096 }, modelRegistry: { streamSimple: (_model: any, input: any) => {
    seen.push(input.systemPrompt);
    return { result: async () => ({ role: "assistant", stopReason: "toolUse", content: [
      { type: "toolCall", id: "done", name: "finish_evolution", arguments: { decision: "no_change", note: "nothing to maintain" } },
    ], usage: { input: 10, output: 8, totalTokens: 18 } }) };
  } } };
  const act = async (staleSteps: number) => {
    h.game.step += 4;
    h.game.actions_used += 4;
    h.game.stale_steps = staleSteps;
    h.python.next = { executed: 4, actions: ["UP", "UP", "UP", "UP"], lines: [], level_changed: false,
      game_over: false, win: false, steps: Array.from({ length: 4 }, (_, i) => ({
        level: 1, step: h.game.step - 3 + i, action: "UP", new: staleSteps === 4, changed: true,
        death: false, claims_failed: [], claims_held: [],
      })) };
    h.handlers.turn_start();
    await h.tools.python.execute("id", { code: "x" }, undefined, undefined, {});
    await h.handlers.before_agent_start({}, ctx);
  };
  await act(4);
  assert.equal(seen.length, 0);
  await act(24);
  assert.equal(seen.length, 1);
  assert.match(seen[0], /no_change/);
  assert.doesNotMatch(seen[0], /L3|L4|L5|Problem-Solving Frame/);
  await act(28);
  assert.equal(seen.length, 1);
  } finally {
    if (previous === undefined) delete process.env.ARC_LAYERED_EVOLUTION;
    else process.env.ARC_LAYERED_EVOLUTION = previous;
  }
});
