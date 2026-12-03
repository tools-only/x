import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { consumeStreamWithIdleWatchdog, installLayered } from "../demo/arc_layered_extension.ts";
import { evaluateLoopModes, parseLoopSpec } from "../demo/layered_loop.ts";

const textOf = (content: any[]) => content.filter(p => p.type === "text").map(p => p.text).join("\n");
function rig(t: any, overrides: Record<string, unknown> = {}) {
  const root = mkdtempSync(join(tmpdir(), "layered-recovery-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const handlers: Record<string, any> = {}, tools: Record<string, any> = {};
  const entries: Array<{ customType: string; data: unknown }> = [];
  const game: any = { level: 1, levels_completed: 0, win_levels: 3, state: "NOT_FINISHED", step: 0,
    actions_used: 0, budget_left: 100, valid_actions: ["UP", "RESET"], frame: [[0]], stale_steps: 0 };
  const python: any = { next: null, init: async () => game, state: () => game, close() {},
    setMaxActionsPerCall() {}, takeMiniReview: () => null,
    async run() { return { text: "ok", acted: this.next, steps: this.next?.steps ?? [], images: [], metrics: {}, truncated: false }; } };
  const pi: any = { on: (name: string, handler: any) => { handlers[name] = handler; },
    registerTool: (tool: any) => { tools[tool.name] = tool; },
    appendEntry: (customType: string, data: unknown) => { entries.push({ customType, data }); },
    sendMessage() {},
    getActiveTools: () => Object.keys(tools), setActiveTools() {} };
  installLayered(pi, python, { root, harnessProfile: true, promptV2: true, noImage: true, reminder: true,
    evolution: false, boardInventory: false, consult: false, scale: 4, gridLines: false,
    contextCap: 100000, contextTarget: 50000, diffImage: false, idleContinuations: 2,
    segmentSeconds: 600, segmentTokens: 100000, maxActionsPerCall: 16, outputTokens: 12000,
    stuckAfter: 16, foldAfter: 0, compactMargin: 0, notebook: false,
    flags: { model: true, work: true }, ...overrides } as any);
  const rows = (file = "layered.jsonl") => existsSync(join(root, "harness", file))
    ? readFileSync(join(root, "harness", file), "utf8").trim().split("\n").filter(Boolean).map(s => JSON.parse(s)) : [];
  const put = (path: string, source: string) => { mkdirSync(join(root, "work"), { recursive: true }); writeFileSync(join(root, "work", path), source); };
  return { root, handlers, tools, game, python, rows, put, entries };
}
function env(t: any, values: Record<string, string | undefined>) {
  for (const [name, value] of Object.entries(values)) {
    const previous = process.env[name];
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
    t.after(() => { if (previous === undefined) delete process.env[name]; else process.env[name] = previous; });
  }
}
const preparation = (messages: any[] = [{ role: "user", content: [{ type: "text", text: "DISPROVED_HYPOTHESIS" }] }]) => ({
  firstKeptEntryId: "kept", tokensBefore: 111, messagesToSummarize: messages,
  turnPrefixMessages: [], previousSummary: "", fileOps: {},
});
const reply = (extra = {}) => ({ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Preserve DISPROVED_HYPOTHESIS" }],
  usage: { input: 10, output: 8, totalTokens: 18 }, ...extra });

test("tool schema places environment actions inside python's code argument", async t => {
  const h = rig(t);
  assert.match(h.tools.python.description, /no standalone submit_actions/i);
  assert.match(h.tools.python.parameters.properties.code.description, /submit_actions.*inside.*Python/i);
  assert.equal(h.tools.submit_actions, undefined);
});

test("unknown action-tool errors gain one recovery hint and one telemetry event", async t => {
  const h = rig(t);
  await h.handlers.before_agent_start({}, {});
  const assistant = { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "wrong", name: "submit_actions", arguments: { actions: ["UP"] } }] };
  const error = { role: "toolResult", toolCallId: "wrong", toolName: "submit_actions", isError: true,
    content: [{ type: "text", text: "Tool submit_actions not found" }] };
  h.handlers.message_end({ message: assistant });
  h.handlers.message_end({ message: error });
  const source = [assistant, error];
  const output = h.handlers.context({ messages: source }, {}).messages;
  const repaired = output.find((m: any) => m.toolCallId === "wrong");
  assert.match(textOf(repaired.content), /\[RECOVERY\].*python.*submit_actions/s);
  assert.equal(repaired.isError, true);
  assert.equal(repaired.toolCallId, "wrong");
  const again = h.handlers.context({ messages: output }, {}).messages;
  assert.equal((textOf(again.find((m: any) => m.toolCallId === "wrong").content).match(/\[RECOVERY\]/g) ?? []).length, 1);
  assert.equal(h.rows().filter(r => r.kind === "native_submit_actions_misroute").length, 1);
  const other = { ...error, toolCallId: "other", toolName: "another_tool" };
  assert.doesNotMatch(textOf(h.handlers.context({ messages: [other] }, {}).messages[0].content), /\[RECOVERY\]/);
});

test("uncapped semantic summary omits image bytes, bounds text, and resumes with workspace and action contract", async t => {
  env(t, { PI_PROVIDER_MAX_REPORTED_TOKENS: undefined, PI_ARC_NO_LEVEL_CHECKPOINT_SCOPE: undefined });
  const h = rig(t, { compactionMode: "semantic" });
  h.put("WORKING.md", "RETAIN_PENDING_TEST");
  h.put("model.py", "# RETAIN_AGENT_MODEL\ndef initial_state(frame): return ()\n");
  const imageBytes = "PRIVATE_IMAGE_BYTES".repeat(2000);
  const source = preparation([
    { role: "user", content: [{ type: "image", data: imageBytes, mimeType: "image/png" }] },
    { role: "toolResult", content: [{ type: "text", text: "x".repeat(10000) }] },
    { role: "assistant", content: [{ type: "thinking", thinking: "y".repeat(10000) }] },
  ]);
  let input: any, chosen: any;
  const model = { id: "same", maxTokens: 4096, contextWindow: 10000 };
  const ctx = { model, modelRegistry: { streamSimple: (m: any, request: any) => { chosen = m; input = request; return { result: async () => reply() }; } } };
  const result = await h.handlers.session_before_compact({ preparation: source, signal: new AbortController().signal }, ctx);
  assert.ok(result.compaction, "uncapped mode must dispatch the same-model summary");
  assert.equal(chosen, model);
  const payload = textOf(input.messages[0].content);
  assert.doesNotMatch(payload, /PRIVATE_IMAGE_BYTES/);
  assert.match(payload, /image omitted/);
  assert.ok(payload.length < 17000);
  assert.doesNotMatch(payload, /x{1601}|y{1601}/);
  assert.equal(source.messagesToSummarize[0].content[0].data, imageBytes, "canonical history stays intact");
  assert.match(result.compaction.summary, /DISPROVED_HYPOTHESIS/);
  assert.match(result.compaction.summary, /RETAIN_PENDING_TEST/);
  assert.match(result.compaction.summary, /RETAIN_AGENT_MODEL/);
  assert.match(result.compaction.summary, /python\(code="submit_actions\(\['UP'\]\)/);
  assert.equal(result.compaction.firstKeptEntryId, "kept");
  assert.equal(h.rows("usage.jsonl").filter(r => r.kind === "compaction").length, 1);
});

test("failed semantic summaries stop retrying on this level without disabling parent context", async t => {
  env(t, { PI_PROVIDER_MAX_REPORTED_TOKENS: undefined });
  const h = rig(t, { compactionMode: "semantic" });
  let calls = 0;
  const ctx = { model: { id: "same", maxTokens: 2048 }, modelRegistry: { streamSimple: () => {
    calls++; return { result: async () => reply({ stopReason: "error", errorMessage: "provider rejected payload" }) };
  } } };
  assert.deepEqual(await h.handlers.session_before_compact({ preparation: preparation() }, ctx), { cancel: true });
  await h.handlers.session_before_compact({ preparation: preparation() }, ctx);
  assert.equal(calls, 1);
  assert.ok(h.handlers.context({ messages: [{ role: "user", content: [{ type: "text", text: "current" }] }] }, {}).messages.length);
  h.game.level = 2;
  await h.handlers.session_before_compact({ preparation: preparation() }, ctx);
  assert.equal(calls, 2, "the fuse retires at the next level");
});

test("semantic context keeps ordinary text, one latest image, and never mutates source messages", t => {
  const h = rig(t, { compactionMode: "semantic", noImage: false });
  const old = { role: "user", content: [{ type: "text", text: "older evidence" }, { type: "image", data: "old", mimeType: "image/png" }] };
  const current = { role: "user", content: [{ type: "text", text: "latest state" }, { type: "image", data: "latest", mimeType: "image/png" }] };
  const messages = h.handlers.context({ messages: [old, current] }, { model: { contextWindow: 128000 } }).messages;
  assert.match(JSON.stringify(messages), /older evidence/);
  const images = messages.flatMap((m: any) => m.content).filter((p: any) => p.type === "image");
  assert.deepEqual(images.map((p: any) => p.data), ["latest"]);
  assert.equal(old.content[1].data, "old");
});

test("semantic hard wall preserves working notes, model source, latest facts, and the action anchor", t => {
  const h = rig(t, { compactionMode: "semantic", outputTokens: 1024 });
  h.put("WORKING.md", "RETAIN_PENDING_TEST");
  h.put("model.py", "# RETAIN_AGENT_MODEL");
  const old = { role: "user", content: [{ type: "text", text: "OLD_EXCESS".repeat(12000) }] };
  const current = { role: "user", content: [{ type: "text", text: "LATEST_OBSERVATION" }] };
  const ctx = { model: { contextWindow: 12000 } };
  for (let i = 0; i < 2; i++) {
    const output = h.handlers.context({ messages: [old, current] }, ctx).messages;
    const text = JSON.stringify(output);
    assert.doesNotMatch(text, /OLD_EXCESS/);
    assert.match(text, /RETAIN_PENDING_TEST/);
    assert.match(text, /RETAIN_AGENT_MODEL/);
    assert.match(text, /LATEST_OBSERVATION/);
    assert.match(text, /submit_actions/);
  }
  assert.equal(h.rows().filter(r => r.kind === "semantic_compaction_fallback").length, 1);
});

test("four read-only calls yield a turn and show a checkpoint without launching a reframer", async t => {
  const h = rig(t);
  await h.handlers.before_agent_start({}, {});
  for (let i = 1; i <= 4; i++) {
    const result = await h.tools.python.execute(`observe-${i}`, { code: "print(current_frame.step)" });
    assert.equal(Boolean(result.terminate), i === 4);
  }
  let executed = false;
  h.python.run = async () => { executed = true; throw Error("unexpected Python execution"); };
  assert.equal((await h.tools.python.execute("late", { code: "print(current_frame.step)" })).terminate, true);
  assert.equal(executed, false);
  assert.deepEqual(await h.handlers.agent_before_settle({ outcome: "completed", entries: [] }, {}), { continue: true });
  h.handlers.turn_start();
  const next = h.handlers.context({ messages: [] }, {}).messages;
  assert.match(textOf(next.at(-1).content), /OBSERVE CHECKPOINT: 4/);
  assert.deepEqual(h.handlers.context({ messages: [] }, {}).messages, []);
  assert.equal(h.rows().filter(r => r.kind === "consult").length, 0);
  assert.equal(h.rows().filter(r => r.kind === "segment_end" && r.reason === "observe_limit").length, 0);
});

test("one actual model-file revision is exempt from a turn's observation count", async t => {
  const h = rig(t, { maxObserveCallsPerTurn: 2 });
  const run = h.python.run.bind(h.python);
  h.python.run = async (code: string) => { if (code === "author model") h.put("model.py", "# authored model"); return run(); };
  await h.handlers.before_agent_start({}, {});
  await h.tools.python.execute("one", { code: "inspect" });
  assert.equal((await h.tools.python.execute("build", { code: "author model" })).terminate, undefined);
  assert.equal((await h.tools.python.execute("two", { code: "inspect" })).terminate, true);
});

test("state advertises planner readiness only for an existing verified state model", async t => {
  const h = rig(t);
  h.python.capabilitySnapshot = () => ({ claims: {}, model: { mode: "state", verified: true } });
  assert.doesNotMatch(textOf((await h.handlers.before_agent_start({}, {})).message.content), /WORLD MODEL:/);
  h.put("model.py", "# Agent-authored");
  assert.match(textOf((await h.handlers.before_agent_start({}, {})).message.content), /WORLD MODEL: passing \(plan_with_model ready\)/);
  h.python.capabilitySnapshot = () => ({ claims: {}, model: { mode: "state", verified: false } });
  assert.doesNotMatch(textOf((await h.handlers.before_agent_start({}, {})).message.content), /WORLD MODEL: passing/);
});

test("length recovery preserves a 12000-token allowance and restores the python action contract", async t => {
  const h = rig(t);
  await h.handlers.before_agent_start({}, {});
  h.handlers.message_end({ message: reply({ stopReason: "length", model: "same" }) });
  const next = await h.handlers.before_agent_start({}, {});
  assert.match(textOf(next.message.content), /LENGTH RECOVERY.*python\(code=.*submit_actions/s);
  const payload = h.handlers.before_provider_request({ payload: { max_tokens: 12000 } }, { model: { id: "same", maxTokens: 16384 } });
  assert.equal(payload.max_tokens, 16384);
});

for (const promptV2 of [false, true]) {
  test(`evolution uses only a deep stall or level completion once per level (v2=${promptV2})`, async t => {
    env(t, { ARC_LAYERED_EVOLUTION: "1" });
    const h = rig(t, { promptV2, evolution: true });
    let calls = 0;
    const ctx = { model: { id: "same", maxTokens: 4096, contextWindow: 128000 }, modelRegistry: { streamSimple: () => {
      calls++; return { result: async () => reply({ stopReason: "toolUse", content: [{ type: "toolCall", id: `finish-${calls}`, name: "finish_evolution", arguments: { decision: "no_change", note: "No repair needed" } }] }) };
    } } };
    await h.handlers.before_agent_start({}, ctx);
    const act = async (stale: number, levelChange = false) => {
      h.game.step += 1; h.game.actions_used += 1; h.game.stale_steps = stale;
      if (levelChange) { h.game.level++; h.game.levels_completed++; }
      h.python.next = { executed: 1, actions: ["UP"], lines: [], level_changed: levelChange, game_over: false, win: false,
        steps: [{ level: levelChange ? h.game.level - 1 : h.game.level, step: h.game.step, action: "UP", changed: false, new: false,
          death: false, claims_failed: [], claims_held: [] }] };
      h.handlers.turn_start();
      await h.tools.python.execute("act", { code: "submit_actions(['UP'])" });
      await h.handlers.before_agent_start({}, ctx);
    };
    await act(8); assert.equal(calls, 0);
    await act(24); assert.equal(calls, 1);
    await act(28); assert.equal(calls, 1);
    await act(0, true); assert.equal(calls, 1, "completion must not repeat a review already spent on the completed level");
    await act(0, true); assert.equal(calls, 2, "a fresh completed level has one review allowance");
  });
}

test("level_complete with 5 large 64x64 winTransitions uses compact deltas and caps maxTokens <= 4096", async t => {
  env(t, { ARC_LAYERED_EVOLUTION: "1" });
  const h = rig(t, { promptV2: true, evolution: true, noImage: true, outputTokens: 12000 });
  const before = Array.from({ length: 64 }, (_, y) => Array.from({ length: 64 }, (_, x) => (x + y) % 16));
  const after = before.map(row => [...row]);
  after[10][12] = (after[10][12] + 3) % 16;
  h.python.winTransitions = () => Array.from({ length: 5 }, (_, i) => ({
    step: i + 1, level: 1, action: "UP", before, after,
  }));
  let capturedDossier = "";
  let capturedMaxTokens = 0;
  const ctx = {
    model: { id: "same", maxTokens: 12000, contextWindow: 102400 },
    modelRegistry: {
      streamSimple: (_m: any, input: any, opts: any) => {
        capturedDossier = input.messages[0].content[0].text;
        capturedMaxTokens = opts.maxTokens;
        return { result: async () => reply({ stopReason: "toolUse", content: [{ type: "toolCall", id: "fin", name: "finish_evolution", arguments: { decision: "no_change", note: "compact ok" } }] }) };
      },
    },
  };
  await h.handlers.before_agent_start({}, ctx);
  h.game.level = 2; h.game.levels_completed = 1; h.game.step = 5; h.game.actions_used = 5;
  h.python.next = { executed: 1, actions: ["UP"], lines: [], level_changed: true, game_over: false, win: false,
    steps: [{ level: 1, step: 5, action: "UP", changed: true, new: true, death: false, level_up: true, claims_failed: [], claims_held: [] }] };
  h.handlers.turn_start();
  await h.tools.python.execute("win", { code: "submit_actions(['UP'])" });
  await h.handlers.before_agent_start({}, ctx);
  assert.match(capturedDossier, /^WIN ANATOMY PACKET\n/);
  const packetText = capturedDossier.split("\n\nBoundary:")[0].slice("WIN ANATOMY PACKET\n".length);
  const packet = JSON.parse(packetText);
  assert.equal(packet.finalTransitions, undefined);
  assert.equal(packet.finalTransitionDeltas.length, 5);
  assert.equal(packet.finalTransitionDeltas.at(-1).changedCells, 1);
  assert.ok(packetText.length <= 2400, `packetText too large: ${packetText.length}`);
  assert.ok(capturedMaxTokens <= 4096, `expected <= 4096, got ${capturedMaxTokens}`);
});

test("stream-idle watchdog survives active chunking and failed level_complete retries text-only before marking audited", async t => {
  const controller = new AbortController();
  const fakeStream = {
    async *[Symbol.asyncIterator]() {
      for (let i = 0; i < 3; i++) {
        await new Promise(r => setTimeout(r, 25));
        yield { type: "delta" };
      }
    },
    async result() { return { ok: true }; },
  };
  const watched = await consumeStreamWithIdleWatchdog<{ ok: boolean }>(fakeStream, 45, controller);
  assert.equal(watched.ok, true);
  assert.equal(controller.signal.aborted, false);

  env(t, { ARC_LAYERED_EVOLUTION: "1" });
  const h = rig(t, { promptV2: true, evolution: true, noImage: false, outputTokens: 12000 });
  h.game.frame = [[0, 1], [2, 3]];
  const calls: Array<{ hasImage: boolean; maxTokens: number; dossierLen: number }> = [];
  const ctx = {
    model: { id: "same", maxTokens: 12000, contextWindow: 102400 },
    modelRegistry: {
      streamSimple: (_m: any, input: any, opts: any) => {
        const parts = input.messages[0].content;
        calls.push({
          hasImage: parts.some((p: any) => p.type === "image"),
          maxTokens: opts.maxTokens,
          dossierLen: parts[0].text.length,
        });
        if (calls.length === 1) {
          return { result: async () => reply({ stopReason: "error", errorMessage: "transient timeout" }) };
        }
        return { result: async () => reply({ stopReason: "toolUse", content: [{ type: "toolCall", id: "fin-retry", name: "finish_evolution", arguments: { decision: "no_change", note: "retry ok" } }] }) };
      },
    },
  };
  await h.handlers.before_agent_start({}, ctx);
  h.game.level = 2; h.game.levels_completed = 1; h.game.step = 4; h.game.actions_used = 4;
  h.python.next = { executed: 1, actions: ["UP"], lines: [], level_changed: true, game_over: false, win: false,
    steps: [{ level: 1, step: 4, action: "UP", changed: true, new: true, death: false, level_up: true, claims_failed: [], claims_held: [] }] };
  h.handlers.turn_start();
  await h.tools.python.execute("win", { code: "submit_actions(['UP'])" });
  const resumed = await h.handlers.before_agent_start({}, ctx);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].hasImage, true);
  assert.equal(calls[1].hasImage, false);
  assert.ok(calls[1].maxTokens <= 2048);
  assert.ok(calls[1].dossierLen <= 6000);
  const evoRows = h.rows().filter(r => r.kind === "evolution_round");
  assert.equal(evoRows.length, 2);
  assert.equal(evoRows[0].ok, false);
  assert.equal(evoRows[1].ok, true);
  assert.equal(evoRows[1].mode, "degraded_retry");
  assert.equal(evoRows[1].decision, "no_change");
  assert.match(textOf(resumed.message.content), /LEVEL COMPLETE:/);
});

test("multi-block semanticFallback keeps sliding tail >= 3 blocks and surfaces FACTS, fatal ledger, and work/lib signatures", async t => {
  const h = rig(t, { compactionMode: "semantic", outputTokens: 1024 });
  h.put("FACTS.md", "- [L1 s2 confirmed] DOOR_OPENS_ON_SWITCH\n");
  h.put("WORKING.md", "KEEP_WORKING_NOTES");
  h.put("model.py", "# KEEP_MODEL\n");
  mkdirSync(join(h.root, "work", "lib"), { recursive: true });
  writeFileSync(join(h.root, "work", "lib", "probe_helper.py"), 'def probe_helper(grid):\n    """Checks door state"""\n    return grid[0][0]\n');

  h.game.level = 1; h.game.step = 3; h.game.state = "GAME_OVER";
  h.python.next = { executed: 1, actions: ["UP"], lines: [], level_changed: false, game_over: true, win: false,
    steps: [{ level: 1, step: 3, tries: 1, action: "UP", changed: true, new: false, death: true, change_box: [1, 2, 1, 2], claims_failed: [], claims_held: [] }] };
  await h.tools.python.execute("die", { code: "submit_actions(['UP'])" });

  const oldBlocks = Array.from({ length: 5 }, (_, i) => ([
    { role: "user", content: [{ type: "text", text: `OLD_BLK_${i} ` + "X".repeat(2500) }] },
    { role: "assistant", content: [{ type: "text", text: `OLD_ASST_${i}` }] },
  ])).flat();
  const tailBlocks = Array.from({ length: 3 }, (_, i) => ([
    { role: "user", content: [{ type: "text", text: `RECENT_KEEP_${i}` }] },
    { role: "assistant", content: [{ type: "text", text: `RECENT_ASST_${i}` }] },
  ])).flat();
  const output = h.handlers.context({ messages: [...oldBlocks, ...tailBlocks] }, { model: { contextWindow: 8000 } }).messages;
  const serialized = JSON.stringify(output);
  assert.doesNotMatch(serialized, /OLD_BLK_0/);
  assert.match(serialized, /RECENT_KEEP_0/);
  assert.match(serialized, /RECENT_KEEP_1/);
  assert.match(serialized, /RECENT_KEEP_2/);
  assert.match(serialized, /DOOR_OPENS_ON_SWITCH/);
  assert.match(serialized, /KNOWN FATAL TRANSITIONS \(L1\)/);
  assert.match(serialized, /probe_helper\(grid\)/);
});

test("fatal steps populate KNOWN FATAL TRANSITIONS on GAME_OVER/RESET and work/FACTS.md mirrors to pi.appendEntry and post-compact state", async t => {
  const h = rig(t, { promptV2: true, compactionMode: "semantic" });
  h.game.level = 1; h.game.step = 4; h.game.state = "GAME_OVER";
  h.put("FACTS.md", "- [L1 s1 rule] BLUE_TILE_IS_WALL\n");
  h.python.next = { executed: 1, actions: ["RIGHT"], lines: [], level_changed: false, game_over: true, win: false,
    steps: [{ level: 1, step: 4, tries: 2, action: "RIGHT", changed: true, new: false, death: true, change_box: [4, 5, 4, 5], same_death: true, claims_failed: [], claims_held: [] }] };
  h.handlers.turn_start();
  await h.tools.python.execute("fatal", { code: "submit_actions(['RIGHT'])" });
  assert.ok(h.entries.some(e => e.customType === "arc-fact-memory" && String((e.data as any).facts).includes("BLUE_TILE_IS_WALL")));
  const overMsg = textOf((await h.handlers.before_agent_start({}, {})).message.content);
  assert.match(overMsg, /KNOWN FATAL TRANSITIONS \(L1\):.*s4 RIGHT try2.*\[REPEAT_FATAL\]/s);

  h.handlers.session_compact();
  h.game.state = "NOT_FINISHED"; h.game.step = 5;
  h.python.next = { executed: 1, actions: ["RESET"], lines: [], level_changed: false, game_over: false, win: false,
    steps: [{ level: 1, step: 5, tries: 1, action: "RESET", changed: true, new: false, death: false, claims_failed: [], claims_held: [] }] };
  h.handlers.turn_start();
  await h.tools.python.execute("reset", { code: "submit_actions(['RESET'])" });
  const afterCompactReset = textOf((await h.handlers.before_agent_start({}, {})).message.content);
  assert.match(afterCompactReset, /KNOWN FATAL TRANSITIONS \(L1\):.*RIGHT/s);
  assert.match(afterCompactReset, /KNOWN FACTS \(work\/FACTS\.md\):.*BLUE_TILE_IS_WALL/s);
  assert.match(afterCompactReset, /LEVEL CONTINUITY \(L1\):/);
});

test("semantic compaction auto-persists Verified Mechanics and Falsified sections into work/FACTS.md", async t => {
  env(t, { PI_PROVIDER_MAX_REPORTED_TOKENS: undefined, PI_ARC_NO_LEVEL_CHECKPOINT_SCOPE: undefined });
  const h = rig(t, { compactionMode: "semantic" });
  const summaryText = [
    "1. **Current Position & Goal**: Level 1, reach target",
    "2. **Verified Mechanics**:",
    "- Stepping onto tile opens gate",
    "3. **Falsified Assumptions & Dead Ends**:",
    "- Edge bounce moves the block",
    "4. **Open Questions & Next Test**: check switch polarity",
  ].join("\n");
  const ctx = {
    model: { id: "same", maxTokens: 2048 },
    modelRegistry: { streamSimple: () => ({ result: async () => reply({ content: [{ type: "text", text: summaryText }] }) }) },
  };
  const out = await h.handlers.session_before_compact({ preparation: preparation() }, ctx);
  assert.ok(out.compaction?.summary);
  const facts = readFileSync(join(h.root, "work", "FACTS.md"), "utf8");
  assert.match(facts, /\[L1 s0 confirmed\] Stepping onto tile opens gate/);
  assert.match(facts, /\[L1 s0 refuted\] Edge bounce moves the block/);
  assert.ok(h.entries.some(e => e.customType === "arc-fact-memory" && String((e.data as any).facts).includes("Stepping onto tile opens gate")));
});

test("evolution supports 4 rounds + finalization round and pairs 1 capability + 1 orchestration update", async t => {
  env(t, { ARC_LAYERED_EVOLUTION: "1", ARC_LAYERED_EVOLUTION_MAX_ROUNDS: undefined });
  const h = rig(t, { promptV2: true, evolution: true });
  let evoRoundCall = 0;
  const seenTools: string[][] = [];
  const ctx = {
    model: { id: "same", maxTokens: 4096, contextWindow: 102400 },
    modelRegistry: {
      streamSimple: (_m: any, input: any) => {
        evoRoundCall += 1;
        seenTools.push((input.tools ?? []).map((x: any) => x.name));
        if (evoRoundCall <= 2) {
          return { result: async () => reply({ stopReason: "toolUse", content: [{ type: "toolCall", id: `p${evoRoundCall}`, name: "python_inspect", arguments: { code: "print(1)" } }] }) };
        }
        if (evoRoundCall === 3) {
          return { result: async () => reply({ stopReason: "toolUse", content: [{ type: "toolCall", id: "r3", name: "reflect_component", arguments: { op: "add", kind: "memory", layer: "L3", scope: "level", name: "gate_rule", summary: "gate opens", body: "Switch opens gate" } }] }) };
        }
        if (evoRoundCall === 4) {
          return { result: async () => reply({ stopReason: "toolUse", content: [{ type: "toolCall", id: "r4", name: "reflect_component", arguments: { op: "add", kind: "orchestration", scope: "level", name: "mode_ctrl", summary: "mode table", body: JSON.stringify({ modes: { explore: { max_batch: 2 }, exploit: { when: "model_verified", max_batch: 8 } } }) } }] }) };
        }
        return { result: async () => reply({ stopReason: "toolUse", content: [{ type: "toolCall", id: "fin5", name: "finish_evolution", arguments: { decision: "evolved", note: "paired capability and orchestration" } }] }) };
      },
    },
  };
  await h.handlers.before_agent_start({}, ctx);
  h.game.level = 2; h.game.levels_completed = 1; h.game.step = 5; h.game.actions_used = 5;
  h.python.next = { executed: 1, actions: ["UP"], lines: [], level_changed: true, game_over: false, win: false,
    steps: [{ level: 1, step: 5, action: "UP", changed: true, new: true, death: false, level_up: true, claims_failed: [], claims_held: [] }] };
  h.handlers.turn_start();
  await h.tools.python.execute("win", { code: "submit_actions(['UP'])" });
  await h.handlers.before_agent_start({}, ctx);
  assert.equal(evoRoundCall, 5);
  assert.deepEqual(seenTools[4], ["reflect_component", "finish_evolution"], "finalization round hides python_inspect");
  const evoRow = h.rows().filter(r => r.kind === "evolution_round").at(-1);
  assert.equal(evoRow.ok, true);
  assert.equal(evoRow.decision, "evolved");
  assert.equal(evoRow.exit_reason, "finish_evolution");
  assert.equal(evoRow.mutations.length, 2);
});

test("low_novelty_churn and observation_offload trigger Evolution below stale_steps=24", async t => {
  env(t, { ARC_LAYERED_EVOLUTION: "1", ARC_LAYERED_EVOLUTION_MAX_PER_LEVEL: "2" });
  const h = rig(t, { promptV2: true, evolution: true });
  const boundaries: string[] = [];
  const ctx = {
    model: { id: "same", maxTokens: 4096, contextWindow: 102400 },
    modelRegistry: {
      streamSimple: (_m: any, input: any) => {
        const text = String(input.messages?.[0]?.content?.[0]?.text ?? "");
        const m = /^Boundary:\s+([A-Z_]+)/.exec(text);
        if (m) boundaries.push(m[1]);
        return { result: async () => reply({ stopReason: "toolUse", content: [{ type: "toolCall", id: `f-${boundaries.length}`, name: "finish_evolution", arguments: { decision: "no_change", note: "checked" } }] }) };
      },
    },
  };
  await h.handlers.before_agent_start({}, ctx);
  for (let i = 1; i <= 16; i += 1) {
    h.game.step = i; h.game.actions_used = i; h.game.stale_steps = 2;
    h.python.next = { executed: 1, actions: ["LEFT"], lines: [], level_changed: false, game_over: false, win: false,
      steps: [{ level: 1, step: i, action: "LEFT", changed: false, new: false, same: i >= 8, death: false, claims_failed: [], claims_held: [] }] };
    h.handlers.turn_start();
    await h.tools.python.execute(`s${i}`, { code: "submit_actions(['LEFT'])" });
  }
  await h.handlers.before_agent_start({}, ctx);
  assert.equal(boundaries.includes("LOW_NOVELTY_CHURN"), true);

  h.game.level = 2; h.game.step = 20;
  h.python.next = null;
  for (let j = 1; j <= 6; j += 1) {
    h.handlers.turn_start();
    await h.tools.python.execute(`obs${j}`, { code: "print(current_frame.grid)" });
  }
  await h.handlers.before_agent_start({}, ctx);
  assert.equal(boundaries.includes("OBSERVATION_OFFLOAD"), true);
});

test("consult reframer does not burn quota on error/timeout, caps default maxTokens<=4096, and STALL surfaces quota in promptV2", async t => {
  const h = rig(t, { promptV2: true, stuckAfter: 12, outputTokens: 12000, consult: true });
  await h.handlers.before_agent_start({}, {});
  h.game.stale_steps = 12;
  h.python.next = { executed: 1, actions: ["LEFT"], lines: [], level_changed: false, game_over: false, win: false,
    steps: [{ level: 1, step: 12, action: "LEFT", changed: false, new: false, death: false, claims_failed: [], claims_held: [] }] };
  await h.tools.python.execute("act", { code: "submit_actions(['LEFT'])" });
  const stallText = textOf((await h.handlers.before_agent_start({}, {})).message.content);
  assert.match(stallText, /STALL:.*consult\("reframer".*\(2\/2 left\)/);

  let mode = 0;
  const maxTokensSeen: number[] = [];
  const ctx: any = {
    model: { id: "same", maxTokens: 12000, contextWindow: 102400 },
    modelRegistry: {
      streamSimple: (_m: any, _in: any, opts: any) => {
        maxTokensSeen.push(opts.maxTokens);
        mode += 1;
        if (mode <= 2) {
          return { result: async () => reply({ stopReason: "error", errorMessage: "transient consult fail" }) };
        }
        return { result: async () => reply({ content: [{ type: "text", text: "1. assumption\n2. H1 vs H2\n3. probe UP" }] }) };
      },
    },
  };
  const fail1 = await h.tools.consult.execute("c1", { name: "reframer", question: "q1" }, undefined, undefined, ctx);
  const fail2 = await h.tools.consult.execute("c2", { name: "reframer", question: "q2" }, undefined, undefined, ctx);
  const ok1 = await h.tools.consult.execute("c3", { name: "reframer", question: "q3" }, undefined, undefined, ctx);
  const ok2 = await h.tools.consult.execute("c4", { name: "reframer", question: "q4" }, undefined, undefined, ctx);
  const capped = await h.tools.consult.execute("c5", { name: "reframer", question: "q5" }, undefined, undefined, ctx);
  assert.equal(fail1.isError, true);
  assert.equal(fail2.isError, true);
  assert.equal(ok1.isError, undefined);
  assert.equal(ok2.isError, undefined);
  assert.match(textOf(capped.content), /consult limit: two per level/);
  assert.ok(maxTokensSeen.every(n => n <= 4096), `expected consult maxTokens <= 4096, got ${maxTokensSeen}`);
});

test("hysteresis image retention keeps prefix intact in window and ACTIVE HARNESS appends without mutating prior turn", async t => {
  env(t, { ARC_LAYERED_IMAGE_KEEP_WINDOW: "4" });
  const root = mkdtempSync(join(tmpdir(), "layered-prefix-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const h = rig(t, { root, compactionMode: "semantic", noImage: false, consult: true });
  const imgMsg = (id: string) => ({
    role: "user",
    content: [{ type: "text", text: `state-${id}` }, { type: "image", data: id, mimeType: "image/png" }],
  });
  const msgs4 = [imgMsg("1"), imgMsg("2"), imgMsg("3"), imgMsg("4")];
  const out4 = h.handlers.context({ messages: msgs4 }, { model: { contextWindow: 128000 } }).messages;
  assert.deepEqual(out4.flatMap((m: any) => m.content).filter((p: any) => p.type === "image").map((p: any) => p.data), ["1", "2", "3", "4"]);

  const out5 = h.handlers.context({ messages: [...msgs4, imgMsg("5")] }, { model: { contextWindow: 128000 } }).messages;
  assert.deepEqual(out5.flatMap((m: any) => m.content).filter((p: any) => p.type === "image").map((p: any) => p.data), ["5"]);

  await h.tools.reflect_component.execute("addmem", { op: "add", kind: "memory", layer: "L3", scope: "level", name: "switch_fact", summary: "fact", body: "Switch opens gate" });
  const baseUser = { role: "user", content: [{ type: "text", text: "immutable_turn_payload" }] };
  const withHarness = h.handlers.context({ messages: [baseUser] }, { model: { contextWindow: 128000 } }).messages;
  assert.equal(withHarness.length, 2);
  assert.equal(textOf(withHarness[0].content), "immutable_turn_payload");
  assert.match(textOf(withHarness[1].content), /## ACTIVE HARNESS/);
});

test("parseLoopSpec and evaluateLoopModes switch across explore, exploit, and diagnose modes without eval", () => {
  const spec = parseLoopSpec(JSON.stringify({
    bind: { state_tool: "digest", completion_check: "goal_ok", preflight: ["hazard_guard"] },
    modes: {
      diagnose: { when: "repeat_fatal >= 2 || stale_steps >= 12", method: "contradiction_audit", max_batch: 1, guards: ["block_known_fatal_edge"], offer_subagent: "reframer" },
      exploit: { when: "model_verified || progress_delta > 0", method: "plan_execute", max_batch: 8 },
      explore: { method: "probe_workflow", max_batch: 2, guards: ["block_known_noop"] },
    },
  }));
  const explore = evaluateLoopModes(spec, { model_verified: false, progress_delta: 0, repeat_fatal: 0, stale_steps: 2 });
  assert.equal(explore.modeName, "explore");
  assert.equal(explore.mode, "EXPLORE");
  assert.equal(explore.max_batch, 2);
  assert.deepEqual(explore.guards, ["block_known_noop"]);

  const exploit = evaluateLoopModes(spec, { model_verified: true, progress_delta: 0, repeat_fatal: 0, stale_steps: 1 });
  assert.equal(exploit.modeName, "exploit");
  assert.equal(exploit.mode, "EXPLOIT");
  assert.equal(exploit.max_batch, 8);

  const diagnose = evaluateLoopModes(spec, { model_verified: true, progress_delta: 0, repeat_fatal: 2, stale_steps: 1 });
  assert.equal(diagnose.modeName, "diagnose");
  assert.equal(diagnose.mode, "REFRAME");
  assert.equal(diagnose.offer_subagent, "reframer");
  assert.deepEqual(diagnose.guards, ["block_known_fatal_edge"]);
  assert.equal(diagnose.state_tool, "digest");
  assert.deepEqual(diagnose.preflight, ["hazard_guard"]);
});
