import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { installLayered } from "../demo/arc_layered_extension.ts";

const textOf = (content: any[]) => content.filter(p => p.type === "text").map(p => p.text).join("\n");
function rig(t: any, overrides: Record<string, unknown> = {}) {
  const root = mkdtempSync(join(tmpdir(), "layered-recovery-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const handlers: Record<string, any> = {}, tools: Record<string, any> = {};
  const game: any = { level: 1, levels_completed: 0, win_levels: 3, state: "NOT_FINISHED", step: 0,
    actions_used: 0, budget_left: 100, valid_actions: ["UP", "RESET"], frame: [[0]], stale_steps: 0 };
  const python: any = { next: null, init: async () => game, state: () => game, close() {},
    setMaxActionsPerCall() {}, takeMiniReview: () => null,
    async run() { return { text: "ok", acted: this.next, steps: this.next?.steps ?? [], images: [], metrics: {}, truncated: false }; } };
  const pi: any = { on: (name: string, handler: any) => { handlers[name] = handler; },
    registerTool: (tool: any) => { tools[tool.name] = tool; }, appendEntry() {}, sendMessage() {},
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
  return { root, handlers, tools, game, python, rows, put };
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
