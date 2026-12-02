import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LayeredComponents } from "../demo/arc_layered_components.ts";
import { EpisodicMemoryStore } from "../demo/arc_layered_context.ts";
import test from "node:test";
import { arcEnvAdapter } from "../demo/arc_env_adapter.ts";
import { compactHistory, compressedTrajectory, computeResetAudit, evict, extractTags, fold, foldPreActionObservations, framePng, installLayered, MEMORY_TYPE, NOTEBOOK_TYPE, renderDecisionWindow, STATE_TYPE, structuralSnapshot } from "../demo/arc_layered_extension.ts";

const grid = Array.from({ length: 64 }, () => Array(64).fill(0));

function setup(overrides: Record<string, unknown> = {}) {
  const handlers: Record<string, any> = {}, sent: any[] = [], entries: any[] = [], tools: Record<string, any> = {};
  const pi: any = { on: (name: string, handler: any) => { handlers[name] = handler; }, registerTool: (definition: any) => { tools[definition.name] = definition; },
    sendMessage: (message: any, options: any) => sent.push({ message, options }),
    appendEntry: (type: string, data: any) => entries.push({ type: "custom", customType: type, data }),
    getActiveTools: () => pi.activeTools ?? Object.keys(tools),
    setActiveTools: (names: string[]) => { pi.activeTools = names; } };
  const game: any = { level: 1, levels_completed: 0, win_levels: 3, state: "NOT_FINISHED", step: 0, actions_used: 0, budget_left: 40,
    valid_actions: ["UP", "RESET"], frame: grid, stale_steps: 0 };
  const python: any = { next: null, nextError: null, runs: 0, init: async () => game, state: () => game, setMaxActionsPerCall(n: number) { this.lastMaxActions = n; }, takeMiniReview: () => { const review = game.mini_review; game.mini_review = null; return review; }, close() {},
    nextCompletion: { done: false } as any,
    async runCompletionCheck() { return this.nextCompletion ?? { done: false }; },
    harnessEnabled: false,
    setLoopSpec(spec: any) { this.loopSpec = spec; },
    setStateToolVersion(version?: number) { this.stateToolVersion = version; },
  async run(code: string, _signal?: unknown, opts?: { publishTools?: boolean }) { this.runs += 1; return { text: /repr\(harness\)/.test(code) ? `harness(${this.harnessEnabled ? "overview" : "disabled"})` : "ok", truncated: false, acted: this.next, images: [],
      ...(this.nextError ? { error: this.nextError } : {}),
      steps: this.next?.steps ?? [],
      ...(this.stateDigest ? { stateDigest: this.stateDigest } : {}),
      ...(code.includes("def counter") ? { decoratedTools: ["counter", "nested_probe"] } : {}), metrics: {},
      ...(this.reviews ? { reviews: this.reviews } : {}) };
  } };
  python.harnessHandler = async (request: any) => ({ error: "harness is not enabled" });
  const root = (overrides.root as string) ?? mkdtempSync(join(tmpdir(), "layered-"));
  installLayered(pi, python, { scale: 4, gridLines: false, reminder: false, contextTarget: 0, idleContinuations: 2, segmentSeconds: 600,
    segmentTokens: 100000, maxActionsPerCall: 16, outputTokens: 0, root, stuckAfter: 8, foldAfter: 3, compactMargin: 16384,
    notebook: false, ...overrides } as any);
  const beforeStart = handlers.before_agent_start;
  handlers.before_agent_start = (event: any, ctx: any = {}) => beforeStart(event, { ...ctx, sessionManager: ctx.sessionManager ?? { getEntries: () => entries } });
  const rows = (kind: string) => (existsSync(join(root, "harness", "layered.jsonl"))
    ? readFileSync(join(root, "harness", "layered.jsonl"), "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)) : [])
    .filter(row => row.kind === kind);
  return { handlers, sent, entries, game, python, rows, root, tools, tool: () => tools.python,
    call: () => tools.python.execute("id", { code: "x" }, undefined, undefined, {}) };
}
const batch = (extra = {}) => ({ executed: 12, actions: Array(12).fill("UP"), lines: [], level_changed: false, game_over: false, win: false, ...extra });
const say = (text: string, extra = {}) => ({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text }],
  usage: { input: 10, output: 5, totalTokens: 15 }, ...extra } });
const settle = { type: "agent_before_settle", outcome: "completed", entries: [], continue: false };
const textOf = (content: any[]) => content.filter(part => part.type === "text").map(part => part.text).join("\n");

test("semantic compaction cancels rather than fall through when no shared budget is configured", async () => {
  const h = setup({ harnessProfile: true, compactionMode: "semantic" });
  const event = { preparation: { firstKeptEntryId: "kept", tokensBefore: 100,
    messagesToSummarize: [{ role: "user", content: [{ type: "text", text: "Disproved hypothesis" }] }],
    turnPrefixMessages: [], previousSummary: "", fileOps: {} }, signal: new AbortController().signal };
  assert.deepEqual(await h.handlers.session_before_compact(event, { model: { id: "scripted" } }), { cancel: true });
});

test("semantic compaction settles same-model summary and returns Pi persistence fields", async () => {
  const root = mkdtempSync(join(tmpdir(), "s1-compact-"));
  const prior = process.env.PI_PROVIDER_MAX_REPORTED_TOKENS;
  process.env.PI_PROVIDER_MAX_REPORTED_TOKENS = "20000";
  try {
    const h = setup({ root, harnessProfile: true, compactionMode: "semantic" });
    const event = { preparation: { firstKeptEntryId: "kept", tokensBefore: 111,
      messagesToSummarize: [{ role: "user", content: [{ type: "text", text: "DISPROVED_HYPOTHESIS" }] }],
      turnPrefixMessages: [], previousSummary: "", fileOps: {} }, signal: new AbortController().signal };
    let summaryInstructions = "";
    const ctx = { model: { id: "scripted", maxTokens: 1024 }, modelRegistry: { streamSimple: (_model: any, input: any) => {
      summaryInstructions = input.systemPrompt + "\n" + input.messages[0].content[0].text;
      return { result: async () => ({ stopReason: "stop", content: [{ type: "text", text: "Preserve DISPROVED_HYPOTHESIS" }], usage: { totalTokens: 12 } }) };
    } } };
    const result = await h.handlers.session_before_compact(event, ctx);
    assert.match(summaryInstructions, /Falsified Assumptions & Dead Ends/);
    assert.match(summaryInstructions, /Open Questions & Next Test/);
    assert.equal(result.compaction.summary, "Preserve DISPROVED_HYPOTHESIS");
    assert.equal(result.compaction.firstKeptEntryId, "kept");
    assert.equal(result.compaction.tokensBefore, 111);
    assert.match(readFileSync(join(root, "harness", "provider-token-budget.jsonl"), "utf8"), /"tokens":12/);
  } finally {
    if (prior === undefined) delete process.env.PI_PROVIDER_MAX_REPORTED_TOKENS;
    else process.env.PI_PROVIDER_MAX_REPORTED_TOKENS = prior;
  }
});


test("semantic compaction cancels before dispatch when shared allowance cannot reserve the request", async () => {
  const prior = process.env.PI_PROVIDER_MAX_REPORTED_TOKENS;
  process.env.PI_PROVIDER_MAX_REPORTED_TOKENS = "1";
  try {
    const h = setup({ harnessProfile: true, compactionMode: "semantic" });
    let dispatched = 0;
    const result = await h.handlers.session_before_compact({ preparation: { firstKeptEntryId: "kept", tokensBefore: 100,
      messagesToSummarize: [{ role: "user", content: [{ type: "text", text: "Earlier counterexample" }] }] } },
    { model: { id: "scripted", maxTokens: 64 }, modelRegistry: { streamSimple: () => { dispatched++; throw Error("should not dispatch"); } } });
    assert.deepEqual(result, { cancel: true });
    assert.equal(dispatched, 0);
  } finally {
    if (prior === undefined) delete process.env.PI_PROVIDER_MAX_REPORTED_TOKENS;
    else process.env.PI_PROVIDER_MAX_REPORTED_TOKENS = prior;
  }
});

test("semantic compaction marks missing provider usage unknown and cancels", async () => {
  const prior = process.env.PI_PROVIDER_MAX_REPORTED_TOKENS;
  process.env.PI_PROVIDER_MAX_REPORTED_TOKENS = "20000";
  try {
    const h = setup({ harnessProfile: true, compactionMode: "semantic" });
    const result = await h.handlers.session_before_compact({ preparation: { firstKeptEntryId: "kept", tokensBefore: 100,
      messagesToSummarize: [{ role: "user", content: [{ type: "text", text: "Earlier counterexample" }] }] } },
    { model: { id: "scripted", maxTokens: 64 }, modelRegistry: { streamSimple: () => ({ result: async () => ({
      stopReason: "stop", content: [{ type: "text", text: "summary" }] }) }) } });
    assert.deepEqual(result, { cancel: true });
    assert.match(readFileSync(join(h.root, "harness", "provider-token-budget.jsonl"), "utf8"), /"event":"unmeasured_usage"/);
  } finally {
    if (prior === undefined) delete process.env.PI_PROVIDER_MAX_REPORTED_TOKENS;
    else process.env.PI_PROVIDER_MAX_REPORTED_TOKENS = prior;
  }
});

test("semantic context keeps earlier evidence unchanged across normal turns", () => {
  const h = setup({ harnessProfile: true, compactionMode: "semantic" });
  const old = { role: "user", content: [{ type: "text", text: "DISPROVED_HYPOTHESIS".repeat(500) }] };
  const recent = { role: "user", content: [{ type: "text", text: "latest observation" }] };
  const first = h.handlers.context({ messages: [old, recent] }, { model: { contextWindow: 2048 } }).messages;
  const second = h.handlers.context({ messages: [old, recent] }, { model: { contextWindow: 2048 } }).messages;
  assert.ok(first.includes(old));
  assert.ok(second.includes(old));
});

test("TypeScript orchestration stages then controls native settlement and projection", async () => {
  const root = mkdtempSync(join(tmpdir(), "ts-policy-"));
  const h = setup({ root, harnessProfile: true, orchestrationTs: true });
  await h.handlers.before_agent_start({}, {});
  const body = `import type {LoopEvent,LoopView,PolicyResult} from "@harness/orchestration";
export function initialState(){return {n:0};}
export function reduce(e:LoopEvent,s:{n:number},v:LoopView):PolicyResult{return {state:{n:s.n+1},policy:{use:{},flow:{onSettle:"settle"}}};}`;
  const result = await h.tools.reflect_component.execute("publish", { op: "add", kind: "orchestration", name: "policy", format: "loop-policy-ts-v1", scope: "game", body });
  assert.equal(result.isError, undefined, textOf(result.content));
  assert.equal(new LayeredComponents(join(root, "harness", "components")).current("orchestration", "policy")?.format, "loop-policy-ts-v1");
  assert.match(textOf(result.content), /staged/);
  assert.equal(h.rows("orchestration_applied").length, 0);
  await h.handlers.turn_end({}, {});
  const render = () => h.handlers.context({ messages: [{ role: "user", content: [{ type: "text", text: "canonical observation" }] }] }, {}).messages;
  const rendered = render();
  assert.match(JSON.stringify(rendered), /ORCHESTRATION TS/);
  const repeated = h.handlers.context({ messages: rendered }, {}).messages;
  assert.equal((JSON.stringify(repeated).match(/## ORCHESTRATION TS/g) ?? []).length, 1);
  h.handlers.before_provider_request({ payload: { messages: repeated, tools: [] } }, {});
  assert.equal(h.rows("orchestration_provider_request").length, 1);
  render();
  assert.equal(h.rows("orchestration_applied").length, 1);
  assert.equal(await h.handlers.agent_before_settle({ ...settle }, {}), undefined);
});

test("policy projection preserves user text with a matching public heading", async () => {
  const h = setup({ harnessProfile: true, orchestrationTs: true });
  await h.handlers.before_agent_start({}, {});
  const text = "## ORCHESTRATION TS user-authored note";
  const result = h.handlers.context({ messages: [{ role: "user", content: [{ type: "text", text }] }] }, {});
  assert.ok(JSON.stringify(result.messages).includes(text));
});

test("TypeScript pass cap closes the pass and delivers pass_closed facts", async () => {
  const h = setup({ harnessProfile: true, orchestrationTs: true, evolution: false });
  await h.handlers.before_agent_start({}, {});
  const body = `import type {LoopEvent,LoopView,PolicyResult} from "@harness/orchestration";
export function initialState(){return {closed:false};}
export function reduce(e:LoopEvent,s:{closed:boolean},v:LoopView):PolicyResult{return {state:{closed:e.kind==="pass_closed",failures:v.lastPass.failures},policy:{use:{},flow:{onSettle:"inherit",maxActionsPerPass:1}}};}`;
  const published = await h.tools.reflect_component.execute("publish", { op: "add", kind: "orchestration", name: "policy", format: "loop-policy-ts-v1", scope: "game", body });
  assert.equal(published.isError, undefined, textOf(published.content));
  await h.handlers.turn_end({}, {});
  h.handlers.turn_start();
  h.python.next = batch({ executed: 1, actions: ["UP"] });
  await h.call();
  await h.handlers.agent_before_settle({ ...settle }, {});
  assert.equal(h.rows("pass_result").length, 1);
  const record = h.entries.filter((entry: any) => entry.customType === "layered-orchestration-state").at(-1);
  assert.equal(JSON.parse(record.data.payload).state.closed, true);
});

test("TypeScript publication stays available with consult disabled and dependency retirement invalidates immediately", async () => {
  const h = setup({ harnessProfile: true, orchestrationTs: true, consult: false, evolution: false });
  await h.handlers.before_agent_start({}, {});
  assert.ok(h.tools.reflect_component);
  await h.tools.reflect_component.execute("memory", { op: "add", kind: "memory", name: "checkpoint", scope: "game", body: "checkpoint" });
  const body = `import type {PolicyResult} from "@harness/orchestration";
export function initialState(){return {};}
export function reduce():PolicyResult{return {state:{},policy:{use:{memory:["checkpoint"]},flow:{onSettle:"inherit"}}};}`;
  const published = await h.tools.reflect_component.execute("policy", { op: "add", kind: "orchestration", name: "policy", format: "loop-policy-ts-v1", scope: "game", body });
  assert.equal(published.isError, undefined, textOf(published.content));
  await h.handlers.turn_end({}, {});
  assert.equal(h.rows("orchestration_applied").length, 1);
  await h.tools.reflect_component.execute("retire", { op: "retire", kind: "memory", name: "checkpoint" });
  assert.equal(h.rows("orchestration_invalidated").length, 1);
});

test("TypeScript policy exposes an on-demand contract", async () => {
  const h = setup({ harnessProfile: true, orchestrationTs: true });
  await h.handlers.before_agent_start({}, {});
  const contract = await h.tools.read_component.execute("contract", { kind: "orchestration", name: "typescript_contract" });
  assert.equal(contract.isError, undefined);
  assert.match(textOf(contract.content), /initialState/);
  assert.match(textOf(contract.content), /@harness\/orchestration/);
});

test("strategy is prioritized, skill summary is visible and contradiction folds strategy", async () => {
  const root = mkdtempSync(join(tmpdir(), "strategy-panel-"));
  const store = new LayeredComponents(join(root, "harness", "components"));
  store.reflect("add", "memory", "plan", "Goal: find progress\nStrategy: probe\nHypotheses: unknown\nNext: test; falsifier: no change", "", undefined, { rule: "True" }, { layer: "L4", scope: "level" });
  store.recordChange("memory", "plan", 1, 0);
  store.reflect("add", "skill", "method", "when: on change\nProbe then check", "Probe then check", undefined, undefined, { layer: "L4", scope: "game" });
  store.recordChange("skill", "method", 1, 0);
  const { handlers, python } = setup({ root, harnessProfile: true });
  const opened = await handlers.before_agent_start({});
  const render = () => textOf(handlers.context({ messages: [opened.message] }, {}).messages[0].content);
  const first = render();
  assert.match(first, /\[STRATEGY\] MEMORY plan/);
  assert.match(first, /SKILL method.*Probe then check/);
  assert.doesNotMatch(first, /\[NEW\]/);
  assert.ok(first.indexOf("[STRATEGY]") < first.indexOf("SKILL method"));
  assert.ok(first.split("## ACTIVE HARNESS")[1].length + 17 <= 2500);
  python.memoryCheckStats = { "plan/rule": { counter: 1 } };
  assert.match(render(), /\[QUARANTINED STRATEGY: plan v1/);
  assert.equal(new LayeredComponents(join(root, "harness", "components")).current("memory", "plan")?.status, "quarantined");
  store.onLevelTransition(1, 2);
  const reopened = new LayeredComponents(join(root, "harness", "components"));
  assert.equal(reopened.current("memory", "plan")?.status, "dormant");
});

test("a quarantined strategy no longer blocks strategy readiness", async () => {
  const root = mkdtempSync(join(tmpdir(), "quarantine-readiness-"));
  const store = new LayeredComponents(join(root, "harness", "components"));
  store.reflect("add", "memory", "plan", "Hypothesis: unverified", "", undefined, undefined, { layer: "L4", scope: "level" });
  store.markStatus("memory", "plan", "quarantined");
  const { handlers, game, python, rows, call } = setup({ root, harnessProfile: true, evolution: true, noImage: true, stuckAfter: 16 });
  const ctx: any = { model: { id: "same", maxTokens: 4096 }, modelRegistry: { streamSimple: () => ({ result: async () => ({
    role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "done", name: "finish_evolution", arguments: { decision: "no_change" } }],
  }) }) } };
  await handlers.before_agent_start({});
  const render = () => textOf(handlers.context({ messages: [{ role: "user", content: [{ type: "text", text: "state" }] }] }, {}).messages[0].content);
  assert.match(render(), /QUARANTINED STRATEGY/);
  game.step = 6;
  game.actions_used = 6;
  python.next = batch({ executed: 6, actions: Array(6).fill("UP"), steps: Array.from({ length: 6 }, (_, i) => ({
    step: i + 1, action: "UP", tries: 0, same: false, last_try: null, new: true, level: 1,
    changed: true, death: false, level_up: false, source: null, fatal: false, claims_failed: [], claims_held: [],
    predict_off: null, same_death: false,
  })) });
  handlers.turn_start();
  await call();
  await handlers.before_agent_start({}, ctx);
  assert.equal(rows("evolution_round").filter((row: any) => row.boundary === "strategy_readiness").length, 1);
});

test("strategy audit blocks the first unsupported prose rewrite after an unproductive action", async () => {
  const root = mkdtempSync(join(tmpdir(), "strategy-rewrite-"));
  const store = new LayeredComponents(join(root, "harness", "components"));
  store.reflect("add", "memory", "plan", "Hypothesis: initial", "", undefined, { rule: "True" }, { layer: "L4", scope: "level" });
  store.recordChange("memory", "plan", 1, 0);
  const { handlers, tools, python, game, rows, call } = setup({ root, harnessProfile: true, evolution: true, noImage: true, stuckAfter: 16 });
  await handlers.before_agent_start({});
  game.step = 2;
  game.actions_used = 2;
  python.next = batch({ executed: 2, actions: ["RESET", "RESET"], steps: [1, 2].map(step => ({
    step, level: 1, action: "RESET", new: false, death: false, is_replay_prefix: false,
    claims_failed: [], claims_held: [],
  })) });
  handlers.turn_start();
  await call();
  python.memoryCheckStats = { "plan/rule": { counter: 1, witness: "s2" } };
  let dossier = "";
  const ctx: any = { model: { id: "same", maxTokens: 4096 }, modelRegistry: { streamSimple: (_model: any, input: any) => {
    dossier = textOf(input.messages[0].content);
    return { result: async () => ({ role: "assistant", stopReason: "toolUse", content: [
      { type: "toolCall", id: "done", name: "finish_evolution", arguments: { decision: "no_change", note: "reviewed" } },
    ] }) };
  } } };
  await handlers.before_agent_start({}, ctx);
  assert.match(dossier, /Last Strategy Compliance: violations=1, voluntary_resets=2, new_states=0/);
  assert.equal(rows("evolution_round").length > 0, true);
  const blocked: any = await tools.reflect_component.execute("id", { op: "revise", kind: "memory", name: "plan", body: "Hypothesis: second" });
  assert.equal(blocked.isError, true);
  assert.match(textOf(blocked.content), /circuit breaker|executable component/);
  assert.equal(new LayeredComponents(join(root, "harness", "components")).current("memory", "plan")?.version, 1);
});

test("strategy quarantine hides prose after epistemic failures, while voluntary resets record compliance gap without quarantining", async () => {
  const cases = [
    { name: "verify failure", steps: [{ step: 1, verify_failed: ["plan/rule"], new: false }], expectQuarantine: true },
    { name: "voluntary resets", steps: [1, 2].map(step => ({ step, action: "RESET", new: false, death: false, is_replay_prefix: false })), expectQuarantine: false },
    { name: "eight stalled actions", steps: Array.from({ length: 8 }, (_, i) => ({ step: i + 1, action: "UP", new: false })), expectQuarantine: true },
    { name: "two surprises", steps: [{ step: 1, action: "UP", new: false }], surprises: 2, expectQuarantine: true },
  ];
  for (const scenario of cases) {
    const root = mkdtempSync(join(tmpdir(), "strategy-quarantine-"));
    const store = new LayeredComponents(join(root, "harness", "components"));
    store.reflect("add", "memory", "plan", "Hypothesis: must stay hidden", "", undefined, undefined, { layer: "L4", scope: "level" });
    store.recordChange("memory", "plan", 1, 0);
    const { handlers, game, python, rows, call } = setup({ root, harnessProfile: true, evolution: Boolean(scenario.surprises), noImage: true });
    const ctx: any = { model: { id: "same", maxTokens: 4096 }, modelRegistry: { streamSimple: () => ({ result: async () => ({
      role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "done", name: "finish_evolution", arguments: { decision: "no_change" } }],
    }) }) } };
    await handlers.before_agent_start({});
    for (let i = 0; i < (scenario.surprises ?? 1); i++) {
      const steps = i === 0 ? scenario.steps : [{ step: i + 1, action: "UP", new: false }];
      game.step += steps.length;
      game.actions_used += steps.length;
      python.next = batch({ executed: steps.length, actions: steps.map(step => step.action ?? "UP"), steps: steps.map(step => ({ claims_failed: [], claims_held: [], ...step, level: 1 })), surprise: Boolean(scenario.surprises) });
      handlers.turn_start();
      await call();
      if (scenario.surprises) await handlers.before_agent_start({}, ctx);
    }
    const panel = textOf(handlers.context({ messages: [{ role: "user", content: [{ type: "text", text: "state" }] }] }, {}).messages[0].content);
    if (scenario.expectQuarantine) {
      assert.match(panel, /QUARANTINED STRATEGY: plan/, scenario.name);
      assert.doesNotMatch(panel, /Hypothesis: must stay hidden/, scenario.name);
      assert.equal(new LayeredComponents(join(root, "harness", "components")).current("memory", "plan")?.status, "quarantined", scenario.name);
    } else {
      assert.match(panel, /\[COMPLIANCE_GAP: solver issued 2 voluntary RESETs/, scenario.name);
      assert.doesNotMatch(panel, /QUARANTINED STRATEGY: plan/, scenario.name);
      assert.equal(new LayeredComponents(join(root, "harness", "components")).current("memory", "plan")?.status, "active", scenario.name);
      assert.ok(rows("strategy_compliance_gap").length >= 1, scenario.name);
    }
  }
});

test("explicit LoopSpec injects LOOP PASS and logs loop_check/pass_result", async () => {
  const root = mkdtempSync(join(tmpdir(), "loop-inject-"));
  const store = new LayeredComponents(join(root, "harness", "components"));
  store.reflect("add", "orchestration", "policy", JSON.stringify({
    goal: "prove the win condition", completion_check: "goal_reached", method: "controlled_probe",
    max_iterations: 3, max_actions_per_pass: 12, no_progress_after: 4,
  }), "", undefined, undefined, { layer: "L5", scope: "game" });
  const { handlers, python, rows, call } = setup({ root, harnessProfile: true, noImage: true });
  const opened = await handlers.before_agent_start({});
  const text = textOf(opened.message.content);
  assert.match(text, /LOOP PASS 1\/3/);
  assert.match(text, /Goal: prove the win condition/);
  handlers.turn_start();
  python.next = batch({ executed: 12, actions: Array(12).fill("UP") });
  await call();
  await handlers.agent_before_settle({ ...settle });
  assert.ok(rows("loop_check").length >= 1);
  const passResult = rows("pass_result").at(-1);
  assert.equal(passResult?.completed, false);
  assert.equal(passResult?.max_iterations, 3);
});

test("only explicit max_batch narrows the action cap and its source is logged", async () => {
  const rootA = mkdtempSync(join(tmpdir(), "loop-cap-a-"));
  const storeA = new LayeredComponents(join(rootA, "harness", "components"));
  storeA.reflect("add", "orchestration", "policy", JSON.stringify({
    goal: "prove the win condition", max_batch: 2, max_actions_per_pass: 6,
  }), "", undefined, undefined, { layer: "L5", scope: "game" });
  const { handlers: ha, python: pa, rows: rowsA } = setup({ root: rootA, harnessProfile: true, noImage: true });
  await ha.before_agent_start({});
  assert.equal(pa.lastMaxActions, 2);
  assert.equal(rowsA("action_batch_limit").at(-1)?.source, "LoopSpec.max_batch");
  assert.equal(rowsA("action_batch_limit").at(-1)?.effective_limit, 2);
  await ha.before_agent_start({});
  assert.equal(rowsA("action_batch_limit").length, 1, "unchanged limits do not emit another event");

  const rootB = mkdtempSync(join(tmpdir(), "loop-cap-b-"));
  const storeB = new LayeredComponents(join(rootB, "harness", "components"));
  storeB.reflect("add", "orchestration", "policy", JSON.stringify({
    goal: "prove the win condition", max_actions_per_pass: 6,
  }), "", undefined, undefined, { layer: "L5", scope: "game" });
  const { handlers: hb, python: pb, rows: rowsB } = setup({ root: rootB, harnessProfile: true, noImage: true, segmentSeconds: 1 });
  await hb.before_agent_start({});
  assert.equal(pb.lastMaxActions, 16);
  assert.equal(rowsB("action_batch_limit").at(-1)?.source, "global");
  assert.equal(rowsB("action_batch_limit").at(-1)?.effective_limit, 16);
});

test("completion_check reads a read-only python check and drives the loop gate", async () => {
  const root = mkdtempSync(join(tmpdir(), "loop-completion-"));
  const store = new LayeredComponents(join(root, "harness", "components"));
  store.reflect("add", "orchestration", "policy", JSON.stringify({
    goal: "prove the win condition", completion_check: "goal_reached", max_iterations: 3, no_progress_after: 4,
  }), "", undefined, undefined, { layer: "L5", scope: "game" });
  const { handlers, python, rows, call } = setup({ root, harnessProfile: true, noImage: true });
  python.nextCompletion = { done: true, progress: 1 };
  const opened = await handlers.before_agent_start({});
  assert.match(textOf(opened.message.content), /LOOP PASS 1\/3/);
  assert.match(textOf(opened.message.content), /Completion: goal_reached/);
  handlers.turn_start();
  python.next = batch({ executed: 12, actions: Array(12).fill("UP") });
  await call();
  await handlers.agent_before_settle({ ...settle });
  const passResult = rows("pass_result").at(-1);
  assert.equal(passResult?.completed, true);
  assert.equal(passResult?.completion_done, true);
  assert.equal(passResult?.completion_progress, 1);
  const check = rows("completion_check").at(-1);
  assert.equal(check?.check, "goal_reached");
  assert.equal(check?.done, true);
  assert.equal(check?.progress, 1);
});

test("completion_check errors degrade to done=false without tripping completion", async () => {
  const root = mkdtempSync(join(tmpdir(), "loop-completion-err-"));
  const store = new LayeredComponents(join(root, "harness", "components"));
  store.reflect("add", "orchestration", "policy", JSON.stringify({
    goal: "prove the win condition", completion_check: "goal_reached", max_iterations: 3, no_progress_after: 4,
  }), "", undefined, undefined, { layer: "L5", scope: "game" });
  const { handlers, python, rows, call } = setup({ root, harnessProfile: true, noImage: true });
  python.nextCompletion = { done: false, error: "completion_check unavailable" };
  const opened = await handlers.before_agent_start({});
  assert.match(textOf(opened.message.content), /LOOP PASS 1\/3/);
  handlers.turn_start();
  python.next = batch({ executed: 12, actions: Array(12).fill("UP") });
  await call();
  await handlers.agent_before_settle({ ...settle });
  const passResult = rows("pass_result").at(-1);
  assert.equal(passResult?.completed, false);
  assert.equal(passResult?.completion_done, false);
  const check = rows("completion_check").at(-1);
  assert.equal(check?.done, false);
  assert.equal(check?.error, "completion_check unavailable");
});

test("LoopSpec.method auto-injects an active L4 Skill body and counts a read", async () => {
  const root = mkdtempSync(join(tmpdir(), "loop-method-"));
  const store = new LayeredComponents(join(root, "harness", "components"));
  store.reflect("add", "orchestration", "policy", JSON.stringify({
    goal: "prove the win condition", method: "controlled_probe", max_iterations: 3,
  }), "", undefined, undefined, { layer: "L5", scope: "game" });
  store.reflect("add", "skill", "controlled_probe", "when: on a new level\nProbe one step and verify the transition before batching clicks.", "probe", undefined, undefined, { layer: "L4", scope: "game" });
  const { handlers, rows } = setup({ root, harnessProfile: true, noImage: true });
  const opened = await handlers.before_agent_start({});
  const text = textOf(opened.message.content);
  assert.match(text, /METHOD \[controlled_probe v1\]: when: on a new level/);
  const injected = rows("method_injected").at(-1);
  assert.equal(injected?.method, "controlled_probe");
  assert.ok(injected?.chars > 0);
});

test("active skill text remains stable across provider decisions", async () => {
  const root = mkdtempSync(join(tmpdir(), "skill-new-"));
  const store = new LayeredComponents(join(root, "harness", "components"));
  store.reflect("add", "skill", "method", "when: change\nprobe", "probe", undefined, undefined, { scope: "game", layer: "L4" });
  store.recordChange("skill", "method", 1, 0);
  const { handlers } = setup({ root, harnessProfile: true });
  const opened = await handlers.before_agent_start({});
  const render = () => textOf(handlers.context({ messages: [opened.message] }, {}).messages[0].content);
  const first = render().split("## ACTIVE HARNESS").at(-1);
  assert.match(first!, /SKILL method/);
  assert.doesNotMatch(first!, /\[NEW\]/);
  for (let i = 0; i < 3; i++) {
    handlers.before_provider_request({ payload: {} }, { model: {} });
    assert.equal(render().split("## ACTIVE HARNESS").at(-1), first);
  }
});

test("evolution permits a second strategy and rejects an unproductive prose revision", async () => {
  const root = mkdtempSync(join(tmpdir(), "strategy-evolution-"));
  const store = new LayeredComponents(join(root, "harness", "components"));
  store.reflect("add", "memory", "plan", "Goal: progress", "", undefined, undefined, { layer: "L4", scope: "level" });
  const { handlers, game, python, call } = setup({ root, harnessProfile: true, evolution: true, noImage: true });
  await handlers.before_agent_start({}); handlers.turn_start();
  game.state = "GAME_OVER"; game.step = 2;
  python.next = batch({ executed: 1, actions: ["DOWN"], game_over: true, steps: [{ step: 2, action: "DOWN", tries: 0, same: false, last_try: 0, new: false, level: 1, changed: true, death: true, level_up: false, source: null, fatal: false, claims_failed: [], claims_held: [], predict_off: null, same_death: false }] });
  await call();
  let round = 0, rejection = "";
  const ctx: any = { model: { id: "same" }, modelRegistry: { streamSimple: (_model: any, input: any) => {
    round++;
    assert.match(input.systemPrompt, /strategy card|STRATEGY/);
    assert.match(input.systemPrompt, /<=900 chars/);
    assert.match(input.systemPrompt, /candidate completion condition and observable progress measure/);
    assert.match(input.systemPrompt, /single-variable probe first/);
    assert.match(input.systemPrompt, /move invariant constraints into scoped L3/);
    assert.match(input.tools.find((tool: any) => tool.name === "reflect_component").description, /L4 strategy memory <=900 chars/);
    if (round === 2) rejection = textOf(input.messages.filter((m: any) => m.role === "toolResult").at(-1).content);
    const args = round === 1 ? { op: "add", kind: "memory", name: "other", layer: "L4", scope: "level", body: "Goal: other" } : { op: "revise", kind: "memory", name: "plan", body: "Goal: revised" };
    return { result: async () => ({ role: "assistant", stopReason: "toolUse", usage: {}, content: [{ type: "toolCall", id: `r${round}`, name: "reflect_component", arguments: args }] }) };
  } } };
  await handlers.before_agent_start({}, ctx);
  assert.match(rejection, /memory\/other v1 active/);
  const after = new LayeredComponents(join(root, "harness", "components"));
  assert.equal(after.current("memory", "plan")?.body, "Goal: progress");
  assert.equal(after.current("memory", "other")?.body, "Goal: other");
});


test("environment failure terminates the segment without another nudge", async () => {
  const { handlers, python, call, rows } = setup({ harnessProfile: true });
  handlers.turn_start();
  python.run = async () => ({ text: "environment failed", truncated: false, acted: null, images: [], metrics: {}, environmentError: "EnvironmentReturnedNoFrame" });
  const result = await call();
  assert.equal(result.terminate, true);
  assert.equal(await handlers.agent_before_settle({ ...settle }), undefined);
  handlers.agent_settled({});
  assert.equal(rows("segment_end")[0].reason, "environment_error");
});

test("Phase 1 parent gets only a bounded active panel and contradicted advice stays folded after eviction", async () => {
  const root = mkdtempSync(join(tmpdir(), "phase-one-context-"));
  const store = new LayeredComponents(join(root, "harness", "components"));
  store.reflect("add", "memory", "bad", "do not resurrect this text", "", undefined, { witness: "False" });
  store.reflect("add", "memory", "long", "x".repeat(2200));
  store.reflect("add", "memory", "hot", "new observation");
  store.recordChange("memory", "hot", 1, 0);
  const { handlers, python, tools } = setup({ root, harnessProfile: true, contextCap: 2048, contextTarget: 512, foldAfter: 0 });
  python.memoryCheckStats = { "bad/witness": { counter: 1, witness: "s1" } };
  assert.ok(tools.reflect_component, "component mutation tool is available to the task agent");
  const user = (text: string) => ({ role: "user", content: [{ type: "text", text }] });
  const { messages } = handlers.context({ messages: [user("old".repeat(5000)), user("current")] }, {});
  const all = messages.map((message: any) => textOf(message.content)).join("\n");
  const panel = all.split("## ACTIVE HARNESS").at(-1)!;
  assert.ok(panel.length + "## ACTIVE HARNESS".length <= 2500);
  assert.match(panel, /MEMORY hot v1: new observation/);
  assert.doesNotMatch(panel, /\[NEW\]/);
  assert.match(panel, /\[CONTRADICTED\] bad/);
  assert.doesNotMatch(all, /do not resurrect this text/);
});

test("the run opens with the replaced system prompt and a state message with an image", async () => {
  const { handlers, tool } = setup();
  const opened = await handlers.before_agent_start({});
  assert.match(opened.systemPrompt, /submit_actions/);
  assert.ok(opened.systemPrompt.length <= 5500);
  assert.doesNotMatch(opened.systemPrompt, /\{\{/);
  assert.equal(opened.message.customType, STATE_TYPE);
  assert.match(textOf(opened.message.content), /Level 1 of 3 \| NOT_FINISHED \| step 0 \| actions used 0 \| run budget left 40/);
  assert.doesNotMatch(textOf(opened.message.content), /\{\{|Last batch/);
  assert.equal(opened.message.content[1].type, "image");
  assert.deepEqual(Object.keys(tool().parameters.properties), ["code"]);
  assert.deepEqual(await handlers.session_before_compact(), { cancel: true });
});

test("state digest occupies its optional slot once after an action", async () => {
  const { handlers, python, call } = setup({ noImage: true });
  await handlers.before_agent_start({});
  python.next = batch({ executed: 1, actions: ["UP"] });
  python.stateDigest = "STATE DIGEST state_summary v1: compact observation";
  await call();
  const rendered = textOf((await handlers.before_agent_start({})).message.content);
  assert.equal(rendered.split("STATE DIGEST state_summary v1: compact observation").length - 1, 1);
  assert.doesNotMatch(rendered, /\bundefined\b|\{\{state_digest\}\}|\{\{continuity\}\}/);
});

test("text observation mode sends a complete frame initially and delta-only on subsequent steps", async () => {
  const { handlers, game, python, call } = setup({ noImage: true });
  game.frame[0][0] = 3;
  const opened = await handlers.before_agent_start({});
  assert.equal(opened.message.content.length, 1);
  assert.match(textOf(opened.message.content), /Frame 64x64:\n3/);
  python.next = batch({ executed: 1, actions: ["UP"] });
  game.frame = game.frame.map((row: number[]) => [...row]);
  game.frame[0][0] = 4;
  await call();
  const next = await handlers.before_agent_start({});
  assert.equal(next.message.content.length, 1);
  assert.match(textOf(next.message.content), /Changed cells \(1\): 0,0:3→4/);
  assert.doesNotMatch(textOf(next.message.content), /Frame 64x64:/);
});

test("Phase 1 context exposes current Memory and the skill index on the latest message", async () => {
  const root = mkdtempSync(join(tmpdir(), "layered-components-fixture-"));
  const store = new LayeredComponents(join(root, "harness", "components"));
  store.reflect("add", "memory", "current", "first");
  store.reflect("revise", "memory", "current", "revised");
  store.reflect("define", "skill", "probe", "inspect then act", "act after inspection");
  const { handlers, tools, rows } = setup({ root, harnessProfile: true });
  assert.ok(tools.reflect_component, "component mutation tool is available to the task agent");
  assert.match(textOf((await tools.read_component.execute("id", { kind: "memory", name: "current" })).content), /revised/);
  const first = await handlers.before_agent_start({});
  const second = await handlers.before_agent_start({});
  const out = handlers.context({ messages: [first.message, second.message] }, {}).messages;
  assert.match(first.systemPrompt, /ACTIVE HARNESS/);
  assert.doesNotMatch(textOf(out[0].content), /MEMORY current/);
  assert.match(textOf(out[1].content), /MEMORY current v2: revised/);
  assert.match(textOf(out[1].content), /SKILL probe v1.*read_component/);
  assert.equal(rows("live_injected").at(-1).version, 2);
});

test("Phase 1 parent turn does not publish a file found under work/lib", async () => {
  const root = mkdtempSync(join(tmpdir(), "layered-tool-"));
  mkdirSync(join(root, "work", "lib"), { recursive: true });
  writeFileSync(join(root, "work", "lib", "count.py"), "def count(args):\n    return len(args)\n");
  const { handlers, tools, call } = setup({ root, harnessProfile: true });
  await handlers.before_agent_start({});
  await call();
  assert.equal(tools.count, undefined);
});

test("consult uses the parent model once without action tools and enforces the level limit", async () => {
  const root = mkdtempSync(join(tmpdir(), "consult-memory-"));
  new LayeredComponents(join(root, "harness", "components")).reflect("add", "memory", "notes", "Confirmed: x\nFalsified: UP does nothing");
  const { handlers, tools, rows } = setup({ root, harnessProfile: true, outputTokens: 4096 });
  await handlers.before_agent_start({});
  const model = { id: "same-model" };
  let calls = 0;
  const ctx: any = { model, modelRegistry: {
    getApiKeyAndHeaders: async () => ({ apiKey: "test", headers: {} }),
    streamSimple: (selected: any, input: any, options: any) => {
      calls += 1;
      assert.equal(selected, model);
      assert.deepEqual(input.tools, []);
      assert.equal(options.maxTokens, 4096);
      assert.equal(input.messages[0].content.some((p: any) => p.type === "image"), true);
      assert.match(input.messages[0].content[0].text, /Valid actions \(propose ONLY from this set\): UP RESET/);
      assert.match(input.messages[0].content[0].text, /Falsified: \[notes\] Falsified: UP does nothing/);
      return { result: async () => ({ content: [{ type: "text", text: "two explanations" }], stopReason: "stop",
        usage: { input: 30, output: 10, totalTokens: 40 } }) };
    } } };
  for (let i = 0; i < 2; i++) {
    const result = await tools.consult.execute("id", { name: "reframer", question: "What changed?" }, undefined, undefined, ctx);
    assert.match(result.content[0].text, /two explanations/);
  }
  const blocked = await tools.consult.execute("id", { name: "reframer", question: "Again" }, undefined, undefined, ctx);
  assert.equal(blocked.isError, true);
  assert.equal(calls, 2);
  assert.equal(rows("consult").filter(row => row.ok).length, 2);
  assert.deepEqual((await tools.consult.execute("id", { name: "reframer", question: "Again" }, undefined, undefined, ctx)).isError, true);
});

test("consult limit persists across a resumed session and can be disabled for B1", async () => {
  const root = mkdtempSync(join(tmpdir(), "layered-consult-"));
  const first = setup({ root, harnessProfile: true });
  await first.handlers.before_agent_start({});
  const ctx: any = { model: { id: "same-model" }, modelRegistry: {
    getApiKeyAndHeaders: async () => ({ apiKey: "test", headers: {} }),
    streamSimple: () => ({ result: async () => ({ content: [], stopReason: "stop", usage: {} }) }) } };
  await first.tools.consult.execute("id", { name: "reframer", question: "First" }, undefined, undefined, ctx);
  const resumed = setup({ root, harnessProfile: true });
  await resumed.handlers.before_agent_start({});
  await resumed.tools.consult.execute("id", { name: "reframer", question: "Second" }, undefined, undefined, ctx);
  assert.equal((await resumed.tools.consult.execute("id", { name: "reframer", question: "Third" }, undefined, undefined, ctx)).isError, true);
  const b1 = setup({ harnessProfile: true, consult: false });
  assert.equal(b1.tools.consult, undefined);
  assert.equal(b1.tools.reflect_component, undefined);
  assert.ok(b1.tools.read_component);
});

test("whole-level trajectory keeps first change, death and final steps within its cap", () => {
  const steps = Array.from({ length: 50 }, (_, i) => ({ step: i + 1, action: "UP", tries: i, same: i > 0,
    new: i === 0, death: i === 29, level_up: false, source: null, predict_off: null,
    claims_failed: [], claims_held: [] })) as any;
  const summary = compressedTrajectory(steps);
  assert.ok(summary.length <= 3000);
  assert.match(summary, /s1 UP/);
  assert.match(summary, /s30 UP.*DEATH/);
  assert.match(summary, /s48 UP/);
  assert.match(summary, /s50 UP/);
  assert.match(summary, /s3–s29/);
  assert.match(summary, /no-new-interior-state/);
  assert.match(summary, /unchanged-frame/);
});

test("whole-level trajectory retains reset boundaries and high-information transitions", () => {
  const steps = Array.from({ length: 20 }, (_, i) => ({ step: i + 1, action: "UP", tries: i,
    same: true, changed: false, new: false, death: false, level_up: false, source: null, predict_off: null,
    claims_failed: [], claims_held: [] })) as any[];
  steps[8] = { ...steps[8], action: "MOUSE(x=4,y=4)", changed: true, new: true, changed_cells: 42, change_box: [1, 1, 8, 8] };
  steps[9] = { ...steps[9], action: "RESET" };
  const summary = compressedTrajectory(steps);
  assert.match(summary, /s9 MOUSE\(x=4,y=4\).*new-interior diff=42 box=/);
  assert.match(summary, /s10 RESET/);
});

test("long trajectory preserves critical markers within the character budget", () => {
  const steps = Array.from({ length: 180 }, (_, i) => ({ step: i + 1, action: "UP", tries: i,
    same: i > 0, changed: i === 0, new: i === 0, death: i % 7 === 0 && i > 0, level_up: false,
    source: "long_method_name", predict_off: null, claims_failed: [], claims_held: [] })) as any;
  const summary = compressedTrajectory(steps);
  assert.ok(summary.length <= 3000);
  assert.match(summary, /s1 UP/);
  assert.match(summary, /s176 UP.*DEATH/);
  assert.match(summary, /s178 UP/);
  assert.match(summary, /s180 UP/);
});

test("the gradient line is appended to state messages when enabled", async () => {
  const { handlers, python } = setup({ gradient: true });
  python.gradient = () => ({ actions_this_level: 5, budget_left: 40, surprises: 1, unchecked_batches: 2,
    repeated_sequences: 0, expect_hits: "1/2" });
  const opened = await handlers.before_agent_start({});
  assert.match(textOf(opened.message.content),
    /Gradient: 5 actions this level \(budget left 40\) · surprises 1 · unchecked batches 2 · repeated routes 0 · expect hits 1\/2/);
});

test("only an acting call ends the decision, and a second call in the same reply is not run", async () => {
  const { handlers, sent, python, game, rows, call } = setup({ reminder: true, flags: { tags: true } });
  await handlers.before_agent_start({});
  handlers.turn_start();
  await call();
  assert.equal(sent.length, 0);
  python.next = batch({ stop_reason: "stop_on" });
  game.step = game.actions_used = 12; game.budget_left = 3;
  const acted = await call();
  assert.equal(acted.terminate, true);
  assert.equal(sent.length, 0);
  const refused = await call();
  assert.match(refused.content[0].text, /^Not run/);
  assert.equal(python.runs, 2);
  const opened = await handlers.before_agent_start({});
  const text = textOf(opened.message.content);
  assert.match(text, /Last batch: 12 executed: (UP ){9}UP \(\+2 more\); stopped: stop_on/);
  assert.match(text, /BUDGET: 3 actions left/);
  assert.match(text, /Start your reply with updated/);
  assert.equal(opened.message.content[1].type, "image");
  handlers.turn_start();
  python.next = null;
  await call();
  assert.equal(python.runs, 3);
  assert.deepEqual(rows("python").map(row => [row.acted, row.actions, row.stop_reason]),
    [[false, 0, null], [true, 12, "stop_on"], [false, 0, null]]);
});

test("a level change ends the segment and the next segment opens with it", async () => {
  const { handlers, sent, python, game, rows, call } = setup();
  await handlers.before_agent_start({});
  python.next = batch({ executed: 1, actions: ["UP"], level_changed: true, stop_reason: "level_change" });
  game.levels_completed = 1; game.level = 2;
  assert.equal((await call()).terminate, true);
  assert.equal(sent.length, 0);
  assert.equal(await handlers.agent_before_settle(settle), undefined);
  handlers.agent_settled();
  assert.equal(rows("segment_end")[0].reason, "level_change");
  const opened = await handlers.before_agent_start({});
  assert.match(textOf(opened.message.content), /LEVEL COMPLETE: 1 of 3[\s\S]*Last batch: 1 executed: UP; stopped: level_change/);
});

test("game over ends the decision and is announced next", async () => {
  const { handlers, sent, python, game, call } = setup();
  await handlers.before_agent_start({});
  python.next = batch({ game_over: true, stop_reason: "game_over" });
  game.state = "GAME_OVER";
  assert.equal((await call()).terminate, true);
  assert.equal(sent.length, 0);
  assert.match(textOf((await handlers.before_agent_start({})).message.content), /GAME_OVER: this attempt FAILED/);
});

test("note blocks are overwritten one by one, carried and persisted", async () => {
  const { handlers, entries, python, sent, call } = setup();
  await handlers.before_agent_start({});
  handlers.message_end(say("World model: walls are gray\nsecond line\n\n**Plan:** go up"));
  handlers.message_end(say("## Plan\ngo left"));
  handlers.message_end(say("no blocks here"));
  assert.deepEqual(entries.map(entry => entry.customType), [MEMORY_TYPE, MEMORY_TYPE]);
  assert.deepEqual(entries[1].data, { "World model": "walls are gray\nsecond line", Plan: "go left" });
  python.next = batch();
  await call();
  assert.match(textOf((await handlers.before_agent_start({})).message.content), /World model: walls are gray\nsecond line\nPlan: go left/);
  assert.deepEqual(extractTags("The plan is simple.\nPlanning ahead"), {});
});

test("eviction drops whole user blocks, keeps call/result pairs and the latest state, strips older images", () => {
  const image = { type: "image", data: "x", mimeType: "image/png" };
  const block = (id: string) => [{ role: "custom", customType: STATE_TYPE, content: [{ type: "text", text: id }, image] },
    { role: "assistant", content: [{ type: "text", text: "a".repeat(4000) }, { type: "toolCall", id, name: "python", arguments: { code: "x" } }] },
    { role: "toolResult", toolCallId: id, content: [{ type: "text", text: "r".repeat(4000) }] }];
  const messages = [{ role: "user", content: "Begin." }, ...block("1"), ...block("2"), ...block("3")];
  const all = evict(messages, 1e9, 1e9, 0);
  assert.equal(all.messages.length, messages.length);
  assert.deepEqual(all.messages.map((message: any) => Array.isArray(message.content) && message.content.includes(image)).filter(Boolean).length, 1);
  const some = evict(messages, 5500, 5500, 0);
  assert.equal(some.messages[0].content[0].text, "2");
  const tight = evict(messages, 10, 10, 0);
  assert.equal(tight.messages[0].content[0].text, "3");
  assert.deepEqual(tight.messages.at(-1).toolCallId, "3");
  assert.equal(evict(messages, 1e9, 1e9, 2).messages[0].content[0].text, "2");
  for (const result of [all, some, tight]) {
    const calls = result.messages.filter((m: any) => m.role === "assistant").flatMap((m: any) => m.content.filter((p: any) => p.type === "toolCall").map((p: any) => p.id));
    assert.deepEqual(calls, result.messages.filter((m: any) => m.role === "toolResult").map((m: any) => m.toolCallId));
  }
});

test("a context overflow error makes the next request drop one more block", async () => {
  const { handlers, rows } = setup({ contextTarget: 1e9 });
  await handlers.before_agent_start({});
  const messages = ["1", "2"].map(text => ({ role: "custom", customType: STATE_TYPE, content: [{ type: "text", text }] }));
  assert.equal(handlers.context({ messages }, {}).messages.length, 2);
  handlers.message_end(say("", { stopReason: "error", errorMessage: "maximum context length exceeded" }));
  const recovered = handlers.context({ messages }, {}).messages;
  assert.equal(recovered.length, 2);
  assert.match(recovered[0].content[0].text, /Earlier context was trimmed/);
  assert.equal(handlers.context({ messages }, {}).messages.length, 2);
  assert.equal(rows("evict").length, 1);
  handlers.agent_settled();
  assert.equal(rows("segment_end")[0].reason, "context_overflow");
});

test("eviction keeps its cut until the retained window exceeds the cap", () => {
  const messages = Array.from({ length: 12 }, (_, index) => ({ role: "user", content: `block ${index} ${"x".repeat(80)}` }));
  const first = evict(messages.slice(0, 8), 70, 30, 0);
  const stable = evict(messages.slice(0, 9), 70, 30, 0, first.cut);
  assert.equal(stable.cut, first.cut);
  const moved = evict(messages, 70, 30, 0, stable.cut);
  assert.ok(moved.cut >= stable.cut);
});

test("segment_end flags an oversized raw session relative to the model cap", async () => {
  const { handlers, rows } = setup({ contextCap: 100, contextTarget: 50, rollAfter: 2 });
  await handlers.before_agent_start({});
  const messages = Array.from({ length: 30 }, (_, i) => (
    { role: "custom", customType: STATE_TYPE, content: [{ type: "text", text: `state ${i} ${"x".repeat(40)}` }] }));
  handlers.context({ messages }, {});
  handlers.agent_settled();
  const end = rows("segment_end")[0];
  assert.equal(end.roll_threshold, 200);
  assert.equal(end.session_oversized, true);
  assert.ok(end.raw_estimate > 200);
  const small = setup({ contextCap: 100, contextTarget: 50, rollAfter: 2 });
  await small.handlers.before_agent_start({});
  small.handlers.context({ messages: messages.slice(0, 2) }, {});
  small.handlers.agent_settled();
  assert.equal(small.rows("segment_end")[0].session_oversized, false);
});

test("continuation is bounded by idle count, action budget, soft limits, length stops and outcome", async () => {
  const idle = setup();
  await idle.handlers.before_agent_start({});
  for (let count = 0; count < 2; count += 1) {
    const result = await idle.handlers.agent_before_settle(settle);
    assert.equal(result.continue, true);
    assert.match(textOf(result.entries[0].content), /^You stopped without taking an action[\s\S]*Level 1 of 3/);
  }
  assert.equal(await idle.handlers.agent_before_settle(settle), undefined);
  idle.handlers.agent_settled();
  assert.equal(idle.rows("segment_end")[0].reason, "idle");
  idle.python.next = batch();
  await idle.handlers.before_agent_start({});
  await idle.call();
  assert.equal(await idle.handlers.agent_before_settle(settle), undefined);
  assert.equal(await idle.handlers.agent_before_settle({ ...settle, outcome: "aborted" }), undefined);
  idle.handlers.message_end(say("cut", { stopReason: "length" }));
  assert.equal(await idle.handlers.agent_before_settle(settle), undefined);

  const spent = setup();
  await spent.handlers.before_agent_start({});
  spent.game.budget_left = 0;
  assert.equal(await spent.handlers.agent_before_settle(settle), undefined);
  const tokens = setup({ segmentTokens: 15 });
  await tokens.handlers.before_agent_start({});
  tokens.handlers.message_end(say("hi"));
  assert.equal(await tokens.handlers.agent_before_settle(settle), undefined);
});

test("frames are scaled PNGs", () => {
  const png = framePng(grid, 8, true);
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [528, 528]);
  const plain = framePng(grid, 4, false);
  assert.deepEqual([plain.readUInt32BE(16), plain.readUInt32BE(20)], [grid[0].length * 4, grid.length * 4]);
});

test("stuck steps raise an escalating STUCK event", async () => {
  const { handlers, game } = setup();
  game.stale_steps = 8;
  assert.match(textOf((await handlers.before_agent_start({})).message.content),
    /STUCK: 8 steps without a new state\. Before acting: which layer is failing[\s\S]*harness_state/);
  game.stale_steps = 17;
  assert.match(textOf((await handlers.before_agent_start({})).message.content), /STUCK: 17 steps[\s\S]*Enumerate 2-3 alternative framings/);
  game.stale_steps = 40;
  assert.match(textOf((await handlers.before_agent_start({})).message.content), /STUCK: 40 steps[\s\S]*Stop and review in full/);
});

test("a surprise batch is announced with the running hit rate", async () => {
  const { handlers, sent, python, call } = setup();
  await handlers.before_agent_start({});
  handlers.turn_start();
  python.next = batch({ surprise: true, expect_hits: "7/10", stop_reason: "surprise" });
  await call();
  const text = textOf((await handlers.before_agent_start({})).message.content);
  assert.match(text, /SURPRISE: the last action did not match expect/);
  assert.match(text, /Expectations: 7\/10 recent predictions held/);
});

test("folding collapses old tool results to their env line and strips their images", () => {
  const block = (id: string, text: string) => [{ role: "user", content: [{ type: "text", text: id }] },
    { role: "assistant", content: [{ type: "toolCall", id, name: "python", arguments: {} }] },
    { role: "toolResult", toolCallId: id, content: [{ type: "text", text }, { type: "image", data: "x", mimeType: "image/png" }] }];
  const messages = [...block("1", "noise\n[env] executed 1 | level 1"), ...block("2", "only noise"), ...block("3", "recent")];
  const { messages: out, folded } = fold(messages, 1);
  assert.equal(folded, 3);
  assert.match(out[2].content[0].text, /^\[env\] executed 1 \| level 1\n\[folded \d+ chars\]$/);
  assert.equal(out[5].content[0].text, "only noise");
  assert.equal(out[5].content.length, 1);
  assert.equal(out[2].content.length, 1);
  assert.deepEqual(out[8], messages[8]);
  assert.equal(fold(messages, 0).folded, 0);
});

test("near the window the history is compacted into one summary message plus the last block", async () => {
  const { handlers, rows, root } = setup({ contextCap: 1e9, contextTarget: 1e9 });
  await handlers.before_agent_start({});
  handlers.message_end(say("World model: gray walls block movement"));
  const block = (text: string) => [{ role: "custom", customType: STATE_TYPE, content: [{ type: "text", text }] },
    { role: "assistant", content: [{ type: "text", text: "t".repeat(400) }] }];
  const messages = [...block("one"), ...block("two"), ...block("three")];
  const out = handlers.context({ messages }, { model: { contextWindow: 16500 } }).messages;
  assert.equal(out.length, 3);
  assert.match(out[0].content[0].text, /^CONTINUITY SNAPSHOT[\s\S]*Earlier history was compacted away[\s\S]*World model: gray walls[\s\S]*Progress: level 1 of 3/);
  assert.equal(out[1].content[0].text, "three");
  assert.equal(rows("compact").length, 1);
  assert.equal(out.map(message => textOf(message.content)).join("\n").split("CONTINUITY SNAPSHOT").length - 1, 1);
  assert.doesNotMatch(readFileSync(join(import.meta.dirname, "../demo/prompts/arc_layered_state.md"), "utf8"), /\{\{continuity\}\}/);
  const snapshot = readFileSync(join(root, "harness", "context.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.equal(snapshot.at(-1).messages.length, 3);
  assert.equal(typeof snapshot.at(-1).total_estimate, "number");
  assert.equal(compactHistory([{ role: "user", content: [] }], "s"), null);
});

test("context measurement pairs the local estimate with provider input including cached tokens", async () => {
  const { handlers, root } = setup();
  const opened = await handlers.before_agent_start({});
  handlers.context({ messages: [opened.message] }, { model: { contextWindow: 175000 } });
  handlers.before_provider_request({ payload: {} }, { model: { api: "openai-completions" } });
  handlers.message_end(say("done", { usage: { input: 120, cacheRead: 80, cacheWrite: 0, output: 5, totalTokens: 205 } }));
  const rows = readFileSync(join(root, "harness", "context-calibration.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.equal(rows[0].reported_input_with_cache, 200);
  assert.ok(rows[0].message_estimate > 0);
  assert.ok(rows[0].request_id);
});

test("the notebook tool patches sections, persists them and the state message carries them", async () => {
  const { handlers, tools, entries } = setup({ notebook: true });
  await tools.notebook.execute("id", { op: "replace", section: "controls", text: "UP moves the cursor" });
  await tools.notebook.execute("id", { op: "append", section: "controls", text: "SPACE confirms" });
  const bad = await tools.notebook.execute("id", { op: "replace", section: "nonsense", text: "x" });
  assert.match(bad.content[0].text, /Unknown section/);
  assert.equal(entries.filter(entry => entry.customType === NOTEBOOK_TYPE).length, 2);
  const opened = await handlers.before_agent_start({});
  assert.match(textOf(opened.message.content), /controls: UP moves the cursor\nSPACE confirms/);
  await tools.notebook.execute("id", { op: "delete", section: "controls" });
  assert.doesNotMatch(textOf((await handlers.before_agent_start({})).message.content), /UP moves the cursor/);
});

test("memory survives a process restart through memory.json", async () => {
  const first = setup();
  await first.handlers.before_agent_start({});
  first.handlers.message_end(say("World model: two keys open two doors"));
  const second = setup({ root: first.root });
  const opened = await second.handlers.before_agent_start({});
  assert.match(textOf(opened.message.content), /World model: two keys open two doors/);
});

test("pure-observation threshold hints without terminating or suppressing later Python calls", async () => {
  const { handlers, rows, call, python } = setup({ maxObserveCallsPerTurn: 2, observeLimitPerCycle: 4 });
  await handlers.before_agent_start({});
  handlers.turn_start();
  const first = await call();
  assert.equal(first.terminate, undefined);
  assert.match(first.content[0].text, /\[observe 1\/2; cycle 1\/4: no action taken/);
  const second = await call();
  assert.equal(second.terminate, undefined);
  assert.match(second.content[0].text, /\[observe 2\/2; cycle 2\/4:.*if ready/);
  const third = await call();
  assert.equal(third.terminate, undefined);
  assert.equal(python.runs, 3);
  assert.match(third.content[0].text, /\[observe 3\/2; cycle 3\/4:/);
  assert.equal(rows("observe_limit").length, 1, "one threshold crossing is one diagnostic event");
  const settled = await handlers.agent_before_settle(settle);
  assert.equal(settled.continue, true);
  assert.doesNotMatch(textOf(settled.entries[0].content), /OBSERVE LIMIT|MUST/);
});

test("a completed zero-argument tool binds completion without orchestration prose", async () => {
  const root = mkdtempSync(join(tmpdir(), "autobind-completion-"));
  const { handlers, python, game, call } = setup({ root, harnessProfile: true, noImage: true });
  await handlers.before_agent_start({});
  const libDir = join(root, "work", "lib");
  mkdirSync(libDir, { recursive: true });
  writeFileSync(join(libDir, "check_progress.py"), "def check_progress():\n    return {'done': False, 'progress': 0.5}\n");
  python.next = null;
  python.run = async () => ({ text: "ok", truncated: false, acted: null, images: [], steps: [], metrics: {},
    decoratedTools: ["check_progress"], trialCalls: [{ name: "check_progress", index: 0, ok: true, value: "{'done': False, 'progress': 0.5}", output: { done: false, progress: 0.5 } }],
    toolOutputs: [{ name: "check_progress", state_hash: "initial", value: "{'done': False, 'progress': 0.5}", empty: false }] });
  await call();
  await handlers.before_agent_start({});
  assert.equal(python.loopSpec?.completion_check, "check_progress");
  handlers.turn_start();
  python.run = async () => ({ text: "acted", truncated: false, acted: batch({ executed: 1, actions: ["UP"] }), images: [], steps: [], metrics: {} });
  game.step += 1;
  const action = await call();
  assert.equal(action.terminate, true);
  assert.match(textOf((await handlers.before_agent_start({})).message.content), /PROGRESS:/);
  assert.equal(game.level, 1);
});

test("newly bound state tool is read before the first post-action message", async () => {
  const root = mkdtempSync(join(tmpdir(), "autobind-first-digest-"));
  const { handlers, python, game, call } = setup({ root, harnessProfile: true, noImage: true });
  await handlers.before_agent_start({});
  const libDir = join(root, "work", "lib");
  mkdirSync(libDir, { recursive: true });
  writeFileSync(join(libDir, "board_state.py"), "def board_state():\n    return {'phase': 'ready'}\n");
  python.run = async () => ({ text: "ok", truncated: false, acted: batch({ executed: 1, actions: ["UP"] }), images: [], steps: [], metrics: {},
    decoratedTools: ["board_state"], trialCalls: [{ name: "board_state", index: 0, ok: true, value: "{'phase': 'ready'}", output: { phase: "ready" } }],
    toolOutputs: [{ name: "board_state", state_hash: "initial", value: "{'phase': 'ready'}", empty: false }] });
  python.runStateTool = async () => "STATE DIGEST (tool/board_state v1): {'phase': 'ready'}";
  game.step = 1;
  await call();
  const opened = await handlers.before_agent_start({});
  assert.match(textOf(opened.message.content), /STATE DIGEST.*phase.*ready/);
});

test("auto-binding rejects a zero-argument function that acts on the environment", async () => {
  const root = mkdtempSync(join(tmpdir(), "autobind-unsafe-"));
  const { handlers, python, call } = setup({ root, harnessProfile: true, noImage: true });
  await handlers.before_agent_start({});
  const libDir = join(root, "work", "lib");
  mkdirSync(libDir, { recursive: true });
  writeFileSync(join(libDir, "unsafe_state.py"), "def unsafe_state():\n    submit_actions('UP')\n    return {'done': True}\n");
  python.run = async () => ({ text: "ok", truncated: false, acted: null, images: [], steps: [], metrics: {},
    decoratedTools: ["unsafe_state"], trialCalls: [{ name: "unsafe_state", index: 0, ok: true, value: "{'done': True}" }],
    toolOutputs: [{ name: "unsafe_state", state_hash: "initial", value: "{'done': True}", empty: false }] });
  await call();
  await handlers.before_agent_start({});
  assert.equal(python.loopSpec?.completion_check, undefined);
  assert.equal(python.loopSpec?.state_tool, undefined);
});

test("a lone observation hints without imposing the next call", async () => {
  const { handlers, call } = setup({ harnessProfile: true, maxObserveCallsPerTurn: 2, observeLimitPerCycle: 3 });
  await handlers.before_agent_start({});
  handlers.turn_start();
  const observed = await call();
  assert.equal(observed.terminate, undefined);
  assert.match(observed.content[0].text, /no action taken; if ready, act/);
  assert.doesNotMatch(observed.content[0].text, /MUST|FINAL observe/);
});

test("observation count remains soft across turns in one action cycle", async () => {
  const { handlers, rows, call, python } = setup({ maxObserveCallsPerTurn: 2, observeLimitPerCycle: 3 });
  await handlers.before_agent_start({});
  handlers.turn_start();
  assert.match((await call()).content[0].text, /\[observe 1\/2; cycle 1\/3/);
  assert.equal((await call()).terminate, undefined);
  const settled = await handlers.agent_before_settle(settle);
  assert.equal(settled.continue, true);
  handlers.turn_start();
  const cycleLimited = await call();
  assert.equal(cycleLimited.terminate, undefined);
  assert.equal(cycleLimited.details.observe_limit, true);
  assert.match(cycleLimited.content[0].text, /\[observe 1\/2; cycle 3\/3/);
  assert.equal((await call()).terminate, undefined);
  assert.equal(python.runs, 4);
  const event = rows("observe_limit").at(-1);
  assert.equal(event.cycle_observation_calls, 3);
  assert.equal(event.cycle_limit, 3);
  assert.equal(event.blocking, false);
});

test("failed Python cells do not consume the observation allowance", async () => {
  const { handlers, rows, call, python } = setup({ maxObserveCallsPerTurn: 2, observeLimitPerCycle: 2 });
  await handlers.before_agent_start({});
  handlers.turn_start();
  python.nextError = "a cell exceeded its compute time of 30 s";
  const failed = await call();
  assert.equal(failed.isError, true);
  assert.doesNotMatch(failed.content[0].text, /\[observe /);
  python.nextError = null;
  const observed = await call();
  assert.match(observed.content[0].text, /\[observe 1\/2; cycle 1\/2/);
  assert.equal(rows("observe_limit").length, 0);
  handlers.turn_start();
  const limited = await call();
  assert.match(limited.content[0].text, /\[observe 1\/2; cycle 2\/2/);
  assert.equal(rows("observe_limit").at(-1).cycle_errors, 1);
});

test("one soft observation threshold does not prescribe a reframer", async () => {
  const { handlers, call } = setup({ harnessProfile: true, evolution: false, noImage: true,
    maxObserveCallsPerTurn: 1, observeLimitPerCycle: 1 });
  await handlers.before_agent_start({});
  handlers.turn_start();
  assert.equal((await call()).details.observe_limit, true);
  await handlers.agent_before_settle(settle);
  const opened = await handlers.before_agent_start({});
  const panel = textOf(handlers.context({ messages: [opened.message] }, {}).messages.at(-1).content);
  assert.doesNotMatch(panel, /REFRAME RECOMMENDED/);
});

test("repeated observations do not launch an unrequested host consultation", async () => {
  const { handlers, rows, call } = setup({ harnessProfile: true, evolution: false, noImage: true,
    maxObserveCallsPerTurn: 1, observeLimitPerCycle: 1 });
  let calls = 0;
  const ctx: any = { model: { id: "same", maxTokens: 1024 }, modelRegistry: {
    streamSimple: () => { calls += 1; throw Error("unrequested provider call"); },
  } };
  for (let cycle = 0; cycle < 4; cycle++) {
    const opened = await handlers.before_agent_start({}, ctx);
    const panel = textOf(handlers.context({ messages: [opened.message] }, ctx).messages.at(-1).content);
    assert.doesNotMatch(panel, /REFRAME RECOMMENDED/);
    handlers.turn_start();
    assert.equal((await call()).terminate, undefined);
    await handlers.agent_before_settle(settle);
  }
  assert.equal(calls, 0);
  assert.equal(rows("host_reframer").length, 0);
});

test("the agent can still consult voluntarily after repeated observations", async () => {
  const h = setup({ harnessProfile: true, evolution: false, noImage: true, maxObserveCallsPerTurn: 1, observeLimitPerCycle: 1 });
  let calls = 0;
  const ctx: any = { model: { id: "same" }, modelRegistry: { streamSimple: () => {
    calls += 1;
    return { result: async () => ({ content: [{ type: "text", text: "answer" }], stopReason: "stop", usage: {} }) };
  } } };
  await h.handlers.before_agent_start({}, ctx);
  h.handlers.turn_start();
  await h.call();
  const result = await h.tools.consult.execute("id", { name: "reframer", question: "What did the observations miss?" }, undefined, undefined, ctx);
  assert.equal(result.isError, undefined, textOf(result.content));
  await h.handlers.before_agent_start({}, ctx);
  assert.equal(calls, 1);
  assert.equal(h.rows("host_reframer").length, 0);
});

test("pre-action pure observation remains intact by default and folds on opt-in", () => {
  const messages = [
    { role: "assistant", content: [{ type: "toolCall", id: "observe", name: "python", arguments: {} }] },
    { role: "toolResult", toolCallId: "observe", toolName: "python", content: [{ type: "text", text: "observation evidence" }, { type: "image", data: "x", mimeType: "image/png" }] },
    { role: "assistant", content: [{ type: "toolCall", id: "act", name: "python", arguments: {} }] },
    { role: "toolResult", toolCallId: "act", toolName: "python", content: [{ type: "text", text: "[env] executed 1" }] },
  ];
  const options = { foldAfter: 3, foldBand: 0, contextCap: 1e9, contextTarget: 1e9, compactMargin: 0 };
  const defaultOut = setup(options).handlers.context({ messages }, {}).messages;
  assert.equal(defaultOut[1].content[0].text, "observation evidence");
  assert.equal(defaultOut[1].content.length, 2);
  const optedIn = setup({ ...options, foldPreAction: true }).handlers.context({ messages }, {}).messages;
  assert.match(optedIn[1].content[0].text, /folded pre-action observe/);
});

test("foldPreActionObservations collapses pure-observe results before an acting result", () => {
  const obs = (id: string, text: string) => [
    { role: "assistant", content: [{ type: "toolCall", id, name: "python", arguments: {} }] },
    { role: "toolResult", toolCallId: id, content: [{ type: "text", text }, { type: "image", data: "x", mimeType: "image/png" }] },
  ];
  const act = (id: string, text: string) => [
    { role: "assistant", content: [{ type: "toolCall", id, name: "python", arguments: {} }] },
    { role: "toolResult", toolCallId: id, content: [{ type: "text", text }] },
  ];
  const messages = [...obs("1", "big grid dump"), ...act("2", "ok\n[env] executed 1 (UP)"), ...obs("3", "latest observe")];
  const { messages: out, folded } = foldPreActionObservations(messages);
  assert.equal(folded, 1);
  assert.equal(out[1].content.length, 1);
  assert.match(out[1].content[0].text, /^\[folded pre-action observe: 13 chars\]$/);
  assert.equal(out[3].content[0].text, "ok\n[env] executed 1 (UP)");
  assert.equal(out[5].content[0].text, "latest observe");
});

test("folding preserves the observation that immediately supports a discovery transition", () => {
  const messages = [
    { role: "user", content: [{ type: "text", text: "start" }] },
    { role: "assistant", content: [{ type: "toolCall", id: "observe", name: "python", arguments: {} }] },
    { role: "toolResult", toolCallId: "observe", toolName: "python", content: [{ type: "text", text: "board evidence" }] },
    { role: "user", content: [{ type: "text", text: "act" }] },
    { role: "assistant", content: [{ type: "toolCall", id: "act", name: "python", arguments: {} }] },
    { role: "toolResult", toolCallId: "act", toolName: "python", content: [{ type: "text", text: "[DISCOVERY: new state\n[env] executed 1" }] },
  ];
  const preAction = foldPreActionObservations(messages);
  assert.equal(preAction.folded, 0);
  const folded = fold(messages, 1);
  assert.match(folded.messages.at(-1).content[0].text, /\[DISCOVERY: new state/);
  assert.match(folded.messages.at(-1).content[0].text, /\[env\] executed 1/);
});

test("same-turn tool mount feedback, failure notices, stale notice, and carried unverified list work in harnessProfile", async () => {
  const root = mkdtempSync(join(tmpdir(), "layered-m2-"));
  const { handlers, tools, python, game, call } = setup({ root, harnessProfile: true });
  await handlers.before_agent_start({});
  handlers.turn_start();
  python.run = async () => {
    mkdirSync(join(root, "work", "lib"), { recursive: true });
    writeFileSync(join(root, "work", "lib", "scan.py"), "def scan():\n    return 1\n");
    writeFileSync(join(root, "work", "lib", "bad.py"), "def bad(:\n");
    return { text: "wrote libs", truncated: false, acted: null, images: [], metrics: {}, decoratedTools: ["scan", "bad"] };
  };
  const mounted = textOf((await call()).content);
  assert.match(mounted, /\[tool mounted: scan v1/);
  assert.match(mounted, /\[tool publish failed: work\/lib\/bad\.py/);

  await tools.reflect_component.execute("id", { op: "define", kind: "skill", name: "unused_sk", body: "steps", summary: "unused summary" });
  writeFileSync(join(root, "work", "lib", "flaky.py"), "def flaky():\n    raise ValueError('boom')\n");
  python.run = async () => ({ text: "ready", acted: null, images: [], metrics: {}, truncated: false, decoratedTools: ["flaky"] });
  handlers.turn_start();
  await call();
  assert.ok(tools.flaky, "decorated tool must publish before invocation");
  python.run = async () => ({ text: "ValueError: boom", error: "ValueError: boom", acted: null, images: [], metrics: {}, truncated: false });
  await handlers.before_agent_start({});
  for (let i = 0; i < 3; i += 1) {
    handlers.turn_start();
    const errRes = await tools.flaky.execute("id", {});
    assert.equal(errRes.isError, true);
  }
  game.actions_used = 15;
  python.run = async () => ({ text: "ok", truncated: false, acted: batch({ executed: 1, actions: ["UP"], level_changed: true, steps: [{
    step: 1, action: "UP", tries: 0, same: false, last_try: null, new: true, level: 1, changed: true, death: false, level_up: true,
    source: null, fatal: false, claims_failed: [], claims_held: [], predict_off: null, same_death: false }] }), images: [], metrics: {} });
  handlers.turn_start();
  await call();
  game.level = 2; game.levels_completed = 1;
  const lvl2Text = textOf((await handlers.before_agent_start({})).message.content);
  assert.match(lvl2Text, /Carried from earlier levels \(unverified on L2\)/);
  assert.match(lvl2Text, /COMPONENT NOTICE: tool\/flaky v1 failed 3 consecutive times/);
  assert.match(lvl2Text, /LEVEL COMPLETE: 1 of 3/);
  assert.match(lvl2Text, /Layer 2 \(Active capabilities & execution\)/);
  const staleRes = textOf((await handlers.before_agent_start({})).message.content);
  assert.doesNotMatch(staleRes, /unused_sk.*has 0 reads/);
  await tools.reflect_component.execute("id", { op: "define", kind: "skill", name: "l2_unused", body: "steps", summary: "l2 unused" });
  game.actions_used = 30;
  const onceStale = textOf((await handlers.before_agent_start({})).message.content);
  assert.match(onceStale, /COMPONENT NOTICE: skill\/l2_unused v1 has 0 reads across 30 actions/);
  const twiceStale = textOf((await handlers.before_agent_start({})).message.content);
  assert.doesNotMatch(twiceStale, /l2_unused v1 has 0 reads/);

  game.state = "GAME_OVER";
  game.step = 31;
  python.run = async () => ({ text: "dead", truncated: false, acted: batch({ executed: 1, actions: ["DOWN"], game_over: true, steps: [{
    step: 31, action: "DOWN", tries: 0, same: false, last_try: null, new: false, level: 2, changed: false, death: true, level_up: false,
    source: null, fatal: false, claims_failed: [], claims_held: [], predict_off: null, same_death: 12 }] }), images: [], metrics: {} });
  handlers.turn_start();
  await call();
  const deathText = textOf((await handlers.before_agent_start({})).message.content);
  assert.match(deathText, /GAME_OVER: this attempt FAILED/);
  assert.match(deathText, /Trajectory evidence:\nstep 31: DOWN/);
});

test("prime P1 publishes TASK @tool, binds the skill, and exposes harness RPC", async () => {
  const root = mkdtempSync(join(tmpdir(), "prime-p1-"));
  const store = new LayeredComponents(join(root, "harness", "components"));
  store.reflect("add", "skill", "use_counter", "Use `counter` to add two values.", "Use counter", undefined, undefined, { layer: "L2", scope: "game" });
  store.reflect("add", "skill", "probe_harness", "Use `nested_probe` to inspect the harness.", "Use nested probe", undefined, undefined, { layer: "L2", scope: "game" });
  const { handlers, python, tools, rows, root: caseRoot } = setup({ root, harnessProfile: true, primeP1: true, noImage: true, maxObserveCallsPerTurn: 0 });
  mkdirSync(join(caseRoot, "work", "lib"), { recursive: true });
  const toolSources = {
    counter: "def counter(args):\n    return {'count': args['left'] + args['right']}\n",
    nested_probe: "def nested_probe(args):\n    return {'overview': harness.overview()}\n",
  };
  const successfulOutcome = () => ({ text: "{'count': 5}", truncated: false, acted: null, images: [], metrics: {}, notes: [] });
  python.run = async (code: string, _signal?: unknown, opts?: unknown) => {
    python.runs += 1;
    if (code.trim().startsWith("@tool")) {
      for (const [name, source] of Object.entries(toolSources)) writeFileSync(join(caseRoot, "work", "lib", `${name}.py`), source);
      return { ...successfulOutcome(), decoratedTools: ["counter", "nested_probe"] };
    }
    if (code.trim() === "result = harness.overview()") {
      const reply = await python.harnessHandler({ op: "overview" });
      if (reply.error) throw new Error(reply.error);
      return { text: JSON.stringify(reply.result), truncated: false, acted: null, images: [], metrics: {}, notes: [] };
    }
    const match = /harness\.run_skill\('([^']+)'/.exec(String(code));
    const activeSkill = match?.[1] ?? null;
    if (activeSkill) {
      const reply = await python.harnessHandler({
        op: "run_skill", name: activeSkill,
        kwargs: code.includes("left=2") ? { left: 2, right: 3 } : {},
      });
      if (reply.error) throw new Error(reply.error);
      return successfulOutcome();
    }
    return { text: "ok", truncated: false, acted: null, images: [], metrics: {}, notes: [] };
  };
  const directTool = tools.python.execute;
  tools.python.execute = directTool;
  await handlers.before_agent_start({});
  const call = async (code: string) => {
    handlers.turn_start();
    return tools.python.execute("prime-p1", { code }, undefined, undefined, {}) as any;
  };
  const first = await call("@tool\ndef counter(args):\n    return {'count': args['left'] + args['right']}\n@tool\ndef nested_probe(args):\n    return {'overview': harness.overview()}");
  assert.deepEqual(rows("tool_publish_failed"), []);
  assert.match(first.content[0].text, /tool mounted: counter v1/);
  const publishedStore = new LayeredComponents(join(caseRoot, "harness", "components"));
  assert.equal(publishedStore.current("tool", "counter")?.version, 1);
  assert.equal(publishedStore.current("tool", "counter")?.scope, "level");
  assert.equal(publishedStore.current("skill", "use_counter")?._host?.binding_state, "bound");
  assert.equal(readFileSync(join(caseRoot, "harness", "layered.jsonl"), "utf8").trim().split("\n")
    .map(line => JSON.parse(line)).filter(row => row.kind === "skill_binding").at(-1)?.state, "bound");
  const refinements = readFileSync(join(caseRoot, "harness", "refinements.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
  assert.equal(refinements[0].target, "tool/counter@v1");
  assert.equal(refinements[0].actor, "task");
  const second = await call("result = harness.run_skill('use_counter', left=2, right=3)");
  assert.equal(second.details.error, null);
  assert.deepEqual(second.isError, undefined);
  assert.equal(python.runs, 3);
  const reopened = new LayeredComponents(join(caseRoot, "harness", "components"));
  assert.equal(reopened.stats("skill", "use_counter")?.total.invocations, 1);
  assert.equal(reopened.stats("tool", "counter")?.total.invocations, 1);
  const overview = await call("result = harness.overview()");
  assert.equal(overview.isError, undefined);
  assert.match(overview.content[0].text, /use_counter|components/);
  assert.equal(python.runs, 4);
  const reopenedAfterOverview = new LayeredComponents(join(caseRoot, "harness", "components"));
  assert.equal(reopenedAfterOverview.stats("skill", "use_counter")?.total.invocations, 1);
  assert.equal(reopenedAfterOverview.stats("tool", "counter")?.total.invocations, 1);
  const nested = await call("result = harness.run_skill('probe_harness', left=2, right=3)");
  assert.equal(python.runs, 6);
  const reopenedAfterNested = new LayeredComponents(join(caseRoot, "harness", "components"));
  assert.equal(reopenedAfterNested.stats("skill", "probe_harness")?.total.invocations, 1);
  assert.equal(reopenedAfterNested.stats("tool", "nested_probe")?.total.invocations, 1);
});

test("prime P1 stays inert without the switch", async () => {
  const root = mkdtempSync(join(tmpdir(), "prime-off-"));
  const { handlers, tools } = setup({ root, harnessProfile: true, noImage: true });
  await handlers.before_agent_start({});
  const result = await tools.python.execute("prime-off", { code: "repr(harness)" }, undefined, undefined, {}) as any;
  assert.match(result.content[0].text, /harness\(disabled\)/);
});

test("prime P3 exposes compiled loop state and flags unresolved references", async () => {
  const root = mkdtempSync(join(tmpdir(), "prime-p3-"));
  const { handlers, python, tools } = setup({ root, harnessProfile: true, primeP3: true, noImage: true });
  await handlers.before_agent_start({});
  const first = await python.harnessHandler({ op: "loop_state" });
  assert.equal(first.result?.phase, "EXPLORE");
  const created = await tools.reflect_component.execute("p3", { op: "add", kind: "orchestration", name: "route",
    body: "goal: test a path\nmethod: missing_tool\nphases: explore -> exploit -> reframe" }, undefined, undefined, {}) as any;
  assert.equal(created.isError, undefined);
  const state = await python.harnessHandler({ op: "loop_state" });
  assert.equal(state.result?.binding_state, "invalid_fallback");
  assert.match(String(state.result?.binding_note), /missing_tool/);
});

test("prime P4 consult returns same-model evidence to the Python harness", async () => {
  const root = mkdtempSync(join(tmpdir(), "prime-p4-"));
  const { handlers, python } = setup({ root, harnessProfile: true, primeP4: true, noImage: true });
  const model = { id: "same-model" };
  const calls: any[] = [];
  await handlers.before_agent_start({}, { model, modelRegistry: { streamSimple: (selected: any, request: any) => {
    calls.push({ selected, request });
    return { result: async () => ({ content: [{ type: "text", text: "Try a new probe" }], stopReason: "stop", usage: {} }) };
  } } });
  const result = await python.harnessHandler({ op: "consult", name: "reframer", question: "What next?", data: { clue: "changed" } });
  assert.equal(result.result, "Try a new probe");
  assert.equal(calls[0].selected, model);
  assert.match(calls[0].request.messages[0].content[0].text, /Additional data/);
  assert.deepEqual(calls[0].request.tools, []);
});

test("prime P4 injects a level prompt only in its creation level and orchestration mode", async () => {
  const root = mkdtempSync(join(tmpdir(), "prime-p4-prompt-scope-"));
  const { game, handlers, tools } = setup({ root, harnessProfile: true, primeP4: true, noImage: true });
  await handlers.before_agent_start({});
  const created = await tools.reflect_component.execute("scope", {
    op: "add", kind: "prompt", layer: "L5", scope: "level", name: "probe_rule",
    body: "Use two discriminating probes before broadening the search.",
  }, undefined, undefined, {}) as any;
  assert.equal(created.isError, undefined);

  const render = () => textOf(handlers.context({
    messages: [{ role: "user", content: [{ type: "text", text: "state" }] }],
  }, { model: { contextWindow: 102400 } }).messages[0].content);
  assert.match(render(), /PROMPT probe_rule v1: Use two discriminating probes/);

  game.level = 2;
  assert.doesNotMatch(render(), /PROMPT probe_rule v1/);

  game.level = 1;
  game.stale_steps = 16;
  assert.doesNotMatch(render(), /PROMPT probe_rule v1/);
});

test("prime P4 marks an unchanged level prompt review_due after 15 actions", async () => {
  const root = mkdtempSync(join(tmpdir(), "prime-p4-prompt-aging-"));
  const { game, handlers, python, tools, call, root: caseRoot } = setup({
    root, harnessProfile: true, primeP4: true, noImage: true,
  });
  await handlers.before_agent_start({});
  await tools.reflect_component.execute("age", {
    op: "add", kind: "prompt", layer: "L5", scope: "level", name: "aged_rule",
    body: "Check the result before repeating the same probe.",
  }, undefined, undefined, {});
  const steps = Array.from({ length: 15 }, (_, index) => ({
    step: index + 1, action: "UP", tries: 0, same: true, last_try: index > 0 ? index : null,
    new: false, level: 1, changed: false, death: false, level_up: false, source: null, fatal: false,
    claims_failed: [], claims_held: [], predict_off: null, same_death: false,
  }));
  python.next = batch({ executed: 15, actions: Array(15).fill("UP"), steps });
  game.step = 15;
  game.actions_used = 15;
  handlers.turn_start();
  await call();

  const text = textOf(handlers.context({
    messages: [{ role: "user", content: [{ type: "text", text: "state" }] }],
  }, { model: { contextWindow: 102400 } }).messages[0].content);
  assert.match(text, /\[REVIEW_DUE\] PROMPT aged_rule v1/);
  const stored = new LayeredComponents(join(caseRoot, "harness", "components"));
  assert.equal(stored.current("prompt", "aged_rule")?.status, "review_due");
});

test("prime P2 saves and revises memory in-band with verify and refinements", async () => {
  const root = mkdtempSync(join(tmpdir(), "prime-p2-"));
  const { handlers, python, tools, root: caseRoot } = setup({ root, harnessProfile: true, primeP1: true, primeP2: true,
    noImage: true, maxObserveCallsPerTurn: 0 });
  python.run = async (code: string) => {
    python.runs += 1;
    if (/harness\.save_memory\(/.test(String(code))) {
      const match = /harness\.save_memory\('([^']+)',\s*'([^']*)'/.exec(String(code))!;
      const verifyStart = code.indexOf("verify=") + "verify=".length;
      const verifyLiteral = verifyStart > "verify=".length ? code.slice(verifyStart).replace(/\)\s*$/, "") : undefined;
      const verify = verifyLiteral === undefined ? undefined
        : { rule: /'rule':\s*(?:"([^"]*)"|'([^']*)')/.exec(String(code))?.slice(1).find(Boolean) };
      const reply = await python.harnessHandler({
        op: "save_memory", name: match[1], body: match[2], verify: verify ?? null,
      });
      if (reply.error) throw new Error(reply.error);
      return { text: JSON.stringify(reply.result), truncated: false, acted: null, images: [], metrics: {}, notes: [] };
    }
    return { text: "ok", truncated: false, acted: null, images: [], metrics: {}, notes: [] };
  };
  await handlers.before_agent_start({});
  const execute = async (code: string) => {
    handlers.turn_start();
    return tools.python.execute("prime-p2", { code }, undefined, undefined, {}) as any;
  };
  const added = await execute("result = harness.save_memory('prime_rule', 'Check before acting', verify={'rule': \"t.action == 'UP'\"})");
  assert.equal(added.details.error, null);
  assert.match(added.content[0].text, /"version":1/);
  assert.match(added.content[0].text, /"status":"active"/);
  const revised = await execute("result = harness.save_memory('prime_rule', 'Check mounted tools before acting')");
  assert.match(revised.content[0].text, /"version":2/);
  const store = new LayeredComponents(join(caseRoot, "harness", "components"));
  assert.equal(store.current("memory", "prime_rule")?.version, 2);
  assert.equal(store.current("memory", "prime_rule")?.verify?.rule, "t.action == 'UP'");
  const refinements = readFileSync(join(caseRoot, "harness", "refinements.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
  assert.deepEqual(refinements.map(row => [row.target, row.op, row.prev_version]), [
    ["memory/prime_rule@v1", "add", null], ["memory/prime_rule@v2", "revise", 1],
  ]);
});

test("prime P2 rejects invalid memory verify without writing", async () => {
  const root = mkdtempSync(join(tmpdir(), "prime-p2-bad-"));
  const { handlers, python, tools, root: caseRoot, rows } = setup({ root, harnessProfile: true, primeP1: true, primeP2: true,
    noImage: true, maxObserveCallsPerTurn: 0 });
  python.run = async (code: string) => {
    python.runs += 1;
    if (/harness\.save_memory\(/.test(String(code))) {
      const match = /harness\.save_memory\('([^']+)',\s*'([^']*)',\s*verify=\{'rule':\s*'([^']*)'\}/.exec(String(code))!;
      const reply = await python.harnessHandler({
        op: "save_memory", name: match[1], body: match[2], verify: { rule: match[3] },
      });
      return { text: reply.error ? String(reply.error) : JSON.stringify(reply.result), truncated: false,
        acted: null, images: [], metrics: {}, notes: [], ...(reply.error ? { error: String(reply.error) } : {}) };
    }
    return { text: "ok", truncated: false, acted: null, images: [], metrics: {}, notes: [] };
  };
  await handlers.before_agent_start({});
  handlers.turn_start();
  const bad = await tools.python.execute("prime-p2", { code: "harness.save_memory('bad_rule', 'x', verify={'rule': 't.action =='})" },
    undefined, undefined, {}) as any;
  assert.equal(bad.isError, true);
  assert.match(bad.details.error, /verify\/rule:[\s\S]*SyntaxError: invalid syntax/);
  assert.match(bad.content[0].text, /verify\/rule/);
  assert.equal(new LayeredComponents(join(caseRoot, "harness", "components")).current("memory", "bad_rule"), undefined);
  assert.equal(rows("component_change").length, 0);
  assert.equal(existsSync(join(caseRoot, "harness", "refinements.jsonl")), false);
});

test("memory proofs transition automatically in P2", async () => {
  const root = mkdtempSync(join(tmpdir(), "prime-p2-proof-"));
  const store = new LayeredComponents(join(root, "harness", "components"));
  store.reflect("add", "memory", "rule", "Hypothesis: act safely", "", undefined, { rule: "True" });
  store.reflect("promote", "memory", "rule", undefined, "", undefined, undefined, { last_promoted_level: 1 });
  assert.equal(store.current("memory", "rule")?.status, "provisional");
  store.updateProof("rule", 2, { "1": { support: 1, counter: 0 }, "2": { support: 3, counter: 0 } });
  assert.equal(store.current("memory", "rule")?.status, "confirmed");
  store.updateProof("rule", 2, { "2": { support: 3, counter: 1 } });
  assert.equal(store.current("memory", "rule")?.status, "contradicted");
});

test("save_memory requires the P2 switch", async () => {
  const root = mkdtempSync(join(tmpdir(), "prime-p2-off-"));
  const { handlers, python, tools } = setup({ root, harnessProfile: true, primeP1: true, noImage: true });
  python.run = async (code: string) => {
    python.runs += 1;
    if (/harness\.save_memory\(/.test(String(code))) {
      const match = /harness\.save_memory\('([^']+)',\s*'([^']*)'/.exec(String(code))!;
      const reply = await python.harnessHandler({ op: "save_memory", name: match[1], body: match[2], verify: null });
      return { text: reply.error ? String(reply.error) : JSON.stringify(reply.result), truncated: false,
        acted: null, images: [], metrics: {}, notes: [], ...(reply.error ? { error: String(reply.error) } : {}) };
    }
    return { text: "ok", truncated: false, acted: null, images: [], metrics: {}, notes: [] };
  };
  await handlers.before_agent_start({});
  handlers.turn_start();
  const result = await tools.python.execute("prime-p2-off", { code: "harness.save_memory('blocked', 'no')" }, undefined, undefined, {}) as any;
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /save_memory requires P2/);
});

test("stall includes effort/progress line and length truncation performs bounded recovery", async () => {
  const { handlers, game, python, rows, call } = setup({ harnessProfile: true, outputTokens: 4096, maxLengthRecoveries: 2 });
  await handlers.before_agent_start({});
  game.stale_steps = 12;
  const stuckBatch = batch({ executed: 1, actions: ["MOUSE(x=0,y=0)"], steps: [{
    step: 1, action: "MOUSE(x=0,y=0)", tries: 1, same: true, last_try: 0, new: false, level: 1, changed: false, death: false,
    level_up: false, source: null, fatal: false, claims_failed: [], claims_held: [], predict_off: null, same_death: false, region_tries: 4 }] });
  python.run = async () => ({ text: "ok", truncated: true, acted: stuckBatch, steps: stuckBatch.steps, images: [], metrics: {} });
  handlers.turn_start();
  await call();
  const stallText = textOf((await handlers.before_agent_start({})).message.content);
  assert.match(stallText, /EFFORT\/PROGRESS \(last 1 actions\): new_states=0, same_repeats=1, repeat_mouse_regions=1/);
  assert.match(stallText, /STALL: 12 steps/);

  handlers.message_end(say("thinking too long", { stopReason: "length" }));
  assert.equal(await handlers.agent_before_settle(settle), undefined);
  handlers.agent_settled();
  assert.equal(rows("segment_end").at(-1).reason, "length");

  const opened = textOf((await handlers.before_agent_start({})).message.content);
  assert.match(opened, /LENGTH RECOVERY \(1\/2\)/);
  const adapted = handlers.before_provider_request({ payload: { enable_thinking: true, reasoning_effort: "high", max_tokens: 4096 } }, { model: { maxTokens: 16384 } });
  assert.equal(adapted.enable_thinking, false);
  assert.equal(adapted.reasoning_effort, "none");
  assert.equal(adapted.max_tokens, 8192);

  handlers.message_end(say("still cut off", { stopReason: "length" }));
  handlers.agent_settled();
  assert.equal(rows("segment_end").at(-1).reason, "length_exhausted");
});

test("consult inherits noImage modality, includes causal_briefing, and rejects empty length output", async () => {
  const { handlers, tools, game } = setup({ harnessProfile: true, noImage: true });
  game.causal_briefing = "RIGHT x4: 2 cells\nInvariant: action-invariant rows [63]";
  await handlers.before_agent_start({});
  let seenOptions: any;
  let seenContent: any[] = [];
  const ctx: any = { model: { id: "same-model", maxTokens: 8192 }, modelRegistry: {
    streamSimple: (_m: any, input: any, opts: any) => {
      seenOptions = opts;
      seenContent = input.messages[0].content;
      return { result: async () => ({ content: [], stopReason: "length", usage: { input: 10, output: 1500, totalTokens: 1510 } }) };
    } } };
  const res = await tools.consult.execute("id", { name: "reframer", question: "Why no progress?" }, undefined, undefined, ctx);
  assert.equal("reasoning" in seenOptions, false);
  assert.equal(seenOptions.maxTokens, 8192);
  assert.equal(seenContent.some((p: any) => p.type === "image"), false);
  assert.match(seenContent[0].text, /Causal evidence:\nRIGHT x4[\s\S]*Frame:/);
  assert.equal(res.isError, true);
  assert.match(textOf(res.content), /empty output at stopReason=length/);
});

test("memory-coupled adaptive folding relaxes foldAfter while memory is empty", async () => {
  const { handlers, tools, rows, root } = setup({ harnessProfile: true, foldAfter: 4, contextCap: 1e9, contextTarget: 1e9 });
  await handlers.before_agent_start({});
  const msgs = Array.from({ length: 6 }, (_, i) => [
    { role: "user", content: [{ type: "text", text: `u${i}` }] },
    { role: "assistant", content: [{ type: "toolCall", id: `c${i}`, name: "python", arguments: {} }] },
    { role: "toolResult", toolCallId: `c${i}`, content: [{ type: "text", text: `noise ${i}\n[env] executed 1` }] },
  ]).flat();
  handlers.context({ messages: msgs }, { model: { contextWindow: 128000 } });
  assert.equal(existsSync(join(root, "harness", "layered.jsonl")) ? rows("fold").length : 0, 0);
  await tools.reflect_component.execute("id", { op: "define", kind: "memory", name: "m", body: "Confirmed: x" });
  handlers.context({ messages: msgs }, { model: { contextWindow: 128000 } });
  assert.equal(rows("fold").at(-1).keep_blocks, 4);
});

test("boardInventory appears on fresh board and consult in harnessProfile and can be disabled", async () => {
  const { handlers, tools, game, python, call } = setup({ harnessProfile: true });
  game.frame = Array.from({ length: 16 }, () => Array(16).fill(0));
  game.frame[4][5] = 7;
  game.frame[2][2] = 8;
  const first = textOf((await handlers.before_agent_start({})).message.content);
  assert.match(first, /Board inventory.*P=1\/1@\(5,4\)-\(5,4\).*R=1\/1@\(2,2\)-\(2,2\)/);

  const nextFrame = game.frame.map((r: number[]) => [...r]);
  nextFrame[2][2] = 0; nextFrame[2][3] = 8;
  game.frame = nextFrame;
  python.next = batch({ executed: 1, actions: ["UP"] });
  await call();
  const second = textOf((await handlers.before_agent_start({})).message.content);
  assert.doesNotMatch(second, /Board inventory/);

  let briefing = "";
  const ctx: any = { model: { id: "same-model" }, modelRegistry: {
    streamSimple: (_m: any, input: any) => {
      briefing = input.messages[0].content[0].text;
      return { result: async () => ({ content: [{ type: "text", text: "ok" }], stopReason: "stop", usage: { input: 10, output: 5, totalTokens: 15 } }) };
    } } };
  await tools.consult.execute("id", { name: "reframer", question: "What is untested?" }, undefined, undefined, ctx);
  assert.match(briefing, /Board inventory.*P=1\/1@\(5,4\)-\(5,4\)/);
  assert.match(briefing, /Unchanged symbols since attempt start: P/);

  const off = setup({ harnessProfile: true, boardInventory: false });
  assert.doesNotMatch(textOf((await off.handlers.before_agent_start({})).message.content), /Board inventory/);
});

test("foldPreActionObservations folds python observations only and preserves consult/read_component/reflect_component", () => {
  const messages = [
    { role: "assistant", content: [
      { type: "toolCall", id: "p1", name: "python", arguments: {} },
      { type: "toolCall", id: "c1", name: "consult", arguments: {} },
      { type: "toolCall", id: "r1", name: "read_component", arguments: {} },
      { type: "toolCall", id: "m1", name: "reflect_component", arguments: {} },
    ] },
    { role: "toolResult", toolCallId: "p1", content: [{ type: "text", text: "grid scan output" }] },
    { role: "toolResult", toolCallId: "c1", content: [{ type: "text", text: "consult framing answer" }] },
    { role: "toolResult", toolCallId: "r1", content: [{ type: "text", text: "skill body text" }] },
    { role: "toolResult", toolCallId: "m1", content: [{ type: "text", text: "memory/rules v1 active" }] },
    { role: "toolResult", toolName: "python", content: [{ type: "text", text: "moved\n[env] executed 1" }] },
  ];
  const res = foldPreActionObservations(messages);
  assert.equal(res.folded, 1);
  assert.match(res.messages[1].content[0].text, /folded pre-action observe/);
  assert.equal(res.messages[2].content[0].text, "consult framing answer");
  assert.equal(res.messages[3].content[0].text, "skill body text");
  assert.equal(res.messages[4].content[0].text, "memory/rules v1 active");
});

test("stuck audits obey cooldown and per-level cap, and Last evolution feedback closes the loop", async () => {
  const { handlers, tools, game, python, rows, call, root } = setup({ harnessProfile: true, stuckAfter: 8 });
  await handlers.before_agent_start({});
  // Simulate 30 consecutive stuck steps without new state -> should cap at 3 audits (not 30!)
  let auditTexts = 0;
  for (let i = 1; i <= 60; i += 1) {
    game.stale_steps = 8 + i - 1;
    game.actions_used = i;
    game.step = i;
    const msg = textOf((await handlers.before_agent_start({})).message.content);
    if (msg.includes("Layer 2 (Active capabilities & execution):")) auditTexts += 1;
  }
  assert.equal(auditTexts, 3);
  assert.equal(rows("dual_audit_shown").length, 3);

  // Evolution + verify sync + live context injection + GAME_OVER consult trajectory + Last evolution feedback
  python.memoryCheckStats = {};
  python.syncMemoryChecks = async (checks: Array<{ id: string; expr: string }>) => {
    python.memoryCheckStats = Object.fromEntries(checks.map(c => [c.id, {
      support: 2, counter: 1, checked: 3, by_level: { "1": { support: 2, counter: 1, checked: 3 } },
      witness: "L1 s3 DOWN (0 cells)", error: null,
    }]));
    return python.memoryCheckStats;
  };
  const ref = await tools.reflect_component.execute("id", {
    op: "define", kind: "memory", name: "rules", body: "Confirmed: UP moves", verify: { move_ok: "t.action == 'UP'" },
  });
  assert.match(textOf(ref.content), /\[verify: move_ok: 2\/3 held, 1 failed \(L1 s3 DOWN \(0 cells\)\)\]/);

  // Context hook live-injects [verify: ...] onto the state message
  const stateMsg = { role: "custom", customType: STATE_TYPE, content: [{ type: "text", text: "state header" }] };
  const ctxOut = handlers.context({ messages: [stateMsg] }, { model: { contextWindow: 128000 } });
  // A failed verify rule is contradicted; its body must not remain authoritative in the live panel.
  assert.match(ctxOut.messages[0].content[0].text, /\[CONTRADICTED\] rules v1/);
  assert.doesNotMatch(ctxOut.messages[0].content[0].text, /Confirmed: UP moves/);

  // Death records failed attempt, preserves trajectory for consult, shows Last evolution, and flushes replay on shutdown
  game.state = "GAME_OVER";
  game.step = 35;
  const deathBatch = batch({ executed: 1, actions: ["DOWN"], game_over: true, steps: [{
    step: 35, action: "DOWN", tries: 0, same: false, last_try: 0, new: false, level: 1, changed: true, death: true, level_up: false,
    source: null, fatal: false, claims_failed: [], claims_held: [], predict_off: null, same_death: false, changed_cells: 4,
    change_box: [1, 1, 2, 2],
  }] });
  python.run = async () => ({ text: "dead", truncated: false, acted: deathBatch, steps: deathBatch.steps,
    images: [], metrics: {}, usedLibs: [] });
  handlers.turn_start();
  await call();
  const deathText = textOf((await handlers.before_agent_start({})).message.content);
  assert.match(deathText, /Last evolution \(L1 s60\): memory\/rules v1 -> \[verify: move_ok: 2\/3 held/);
  assert.match(deathText, /diff=4 cells box=\[1,1,2,2\]/);

  let consultBriefing = "";
  const consultCtx: any = { model: { id: "same-model" }, modelRegistry: {
    streamSimple: (_m: any, input: any) => {
      consultBriefing = input.messages[0].content[0].text;
      return { result: async () => ({ content: [{ type: "text", text: "try LEFT" }], stopReason: "stop", usage: { input: 10, output: 5, totalTokens: 15 } }) };
    } } };
  await tools.consult.execute("id", { name: "reframer", question: "Why death?" }, undefined, undefined, consultCtx);
  assert.match(consultBriefing, /s35 DOWN try0 DEATH/);

  handlers.session_shutdown();
  assert.match(readFileSync(join(root, "work", "replay", "level_1.md"), "utf8"), /## Layer 2: Active capabilities & execution/);
});

test("clean-context boundary evolution runs with evolution-only tools and keeps parent context free of audit walls", async () => {
  const { handlers, game, python, rows, call, root } = setup({ harnessProfile: true, evolution: true, noImage: true });
  await handlers.before_agent_start({});
  python.memoryCheckStats = {};
  python.syncMemoryChecks = async (checks: Array<{ id: string; expr: string }>) => {
    python.memoryCheckStats = Object.fromEntries(checks.map(c => [c.id, {
      support: 1, counter: 0, checked: 1, by_level: { "1": { support: 1, counter: 0, checked: 1 } },
      witness: null, error: null,
    }]));
    return python.memoryCheckStats;
  };
  let forbidSeen = false;
  const origRun = python.run.bind(python);
  python.run = async (code: string, sig?: AbortSignal, opts?: { forbidActions?: boolean }) => {
    if (opts?.forbidActions) {
      forbidSeen = true;
      return { text: "inspected ok", truncated: false, acted: null, images: [], metrics: {}, decoratedTools: ["finder"], usedLibs: [] };
    }
    return origRun(code, sig, opts);
  };

  game.state = "GAME_OVER";
  game.step = 5;
  python.next = batch({ executed: 1, actions: ["DOWN"], game_over: true, steps: [{
    step: 5, action: "DOWN", tries: 0, same: false, last_try: 0, new: false, level: 1, changed: true, death: true, level_up: false,
    source: null, fatal: false, claims_failed: [], claims_held: [], predict_off: null, same_death: false, changed_cells: 2,
  }] });
  handlers.turn_start();
  await call();

  let streamCalls = 0;
  let seenToolNames: string[] = [];
  const ctx: any = {
    model: { id: "same-model", maxTokens: 4096 },
    modelRegistry: {
      streamSimple: (_model: any, input: any) => {
        streamCalls += 1;
        seenToolNames = (input.tools ?? []).map((t: any) => t.name);
        if (streamCalls === 1) {
          return { result: async () => ({
            role: "assistant", stopReason: "toolUse", usage: { input: 200, output: 50, totalTokens: 250 },
            content: [
              { type: "toolCall", id: "e1", name: "python_inspect", arguments: { code: "print(current_frame.shape)" } },
              { type: "toolCall", id: "e2", name: "reflect_component", arguments: {
                op: "add", kind: "memory", name: "rules", body: "Falsified: DOWN is fatal", verify: { ok: "t.action != 'DOWN'" } } },
            ],
          }) };
        }
        return { result: async () => ({
          role: "assistant", stopReason: "toolUse", usage: { input: 260, output: 30, totalTokens: 290 },
          content: [
            { type: "toolCall", id: "e3", name: "finish_evolution", arguments: { decision: "evolved", note: "recorded fatal rule" } },
          ],
        }) };
      },
    },
  };

  const parentStart = await handlers.before_agent_start({}, ctx);
  const parentMsg = textOf(parentStart.message.content);
  assert.equal(streamCalls, 2);
  assert.equal(forbidSeen, true);
  assert.deepEqual(seenToolNames, ["reflect_component", "read_component", "python_inspect", "finish_evolution"]);
  assert.match(parentMsg, /EVOLUTION \(game_over\): evolved \[memory\/rules v1\] — recorded fatal rule/);
  const ctxOut = handlers.context({ messages: [{ role: "custom", customType: STATE_TYPE, content: parentStart.message.content }] }, { model: { contextWindow: 102400 } }).messages;
  assert.match(textOf(ctxOut[0].content), /MEMORY rules v1: Falsified: DOWN is fatal \[verify: ok: 1\/1 held\]/);
  assert.doesNotMatch(parentMsg, /Layer 2 \(Active capabilities & execution\):/);
  const evoRows = rows("evolution_round");
  assert.equal(evoRows.length, 1);
  assert.equal(evoRows[0].ok, true);
  assert.equal(evoRows[0].decision, "evolved");
  const usageText = readFileSync(join(root, "harness", "usage.jsonl"), "utf8");
  assert.match(usageText, /"kind":"evolution"/);
  const compChanges = rows("component_change");
  assert.equal(compChanges.length, 1);
  assert.equal(compChanges[0].component_kind, "memory");
  const evoTrace = readFileSync(join(root, "harness", "evolution-trace.jsonl"), "utf8").trim().split("\n").map(l => JSON.parse(l));
  assert.equal(evoTrace.length, 2);
  assert.equal(evoTrace[1].exit_reason, "finish_evolution");
  assert.ok(evoTrace[0].dossier_chars > 0);
});

test("renderDecisionWindow drops oldest blocks and preserves latest decision", () => {
  const blocks = [1, 2, 3].map(d => ({
    decision: d, level: 1, stepStart: d, stepEnd: d, reasoningTail: `think ${d} ` + "x".repeat(80),
    pythonCalls: [{ code: `print(${d})`, result: `out ${d}`, acted: true }],
    actions: [`s${d} UP diff=1`], consults: [],
  }));
  const rendered = renderDecisionWindow(blocks, 260);
  assert.match(rendered, /\[2 earlier decision\(s\).*omitted\]/);
  assert.match(rendered, /\[d3 L1 s3\.\.3\]/);
  assert.doesNotMatch(rendered, /\[d1 L1/);
});

test("renderDecisionWindow clips oversized PyOut and keeps the truncation marker", () => {
  const big = "A".repeat(800) + "B".repeat(4200);
  const rendered = renderDecisionWindow([{
    decision: 1, level: 1, stepStart: 1, stepEnd: 1, reasoningTail: "",
    pythonCalls: [{ code: "print(x)", result: big, acted: true }], actions: [], consults: [],
  }], 2000);
  assert.match(rendered, /PyOut: A{800}\u2026\[\+4200 chars\]/);
  assert.doesNotMatch(rendered, /B/);
});

test("foldBand hysteresis suppresses per-turn folding until context grows by the band", async () => {
  const root = mkdtempSync(join(tmpdir(), "foldband-"));
  const store = new LayeredComponents(join(root, "harness", "components"));
  store.reflect("add", "memory", "m", "Confirmed: x", "", undefined, undefined, { layer: "L3", scope: "level" });
  const { handlers, rows } = setup({ root, harnessProfile: true, foldAfter: 2, foldBand: 15, recoverableFold: true,
    contextCap: 1e9, contextTarget: 1e9 });
  await handlers.before_agent_start({});
  const blocks = (n: number) => Array.from({ length: n }, (_, i) => [
    { role: "user", content: [{ type: "text", text: `u${i}` }] },
    { role: "assistant", content: [{ type: "toolCall", id: `c${i}`, name: "python", arguments: {} }] },
    { role: "toolResult", toolCallId: `c${i}`, content: [{ type: "text", text: `noise ${i}\n[env] executed 1\n` + "x".repeat(600) }] },
  ]).flat();
  handlers.context({ messages: blocks(4) }, { model: { contextWindow: 128000 } });
  assert.equal(rows("archive_fold").length, 1);
  assert.equal(rows("archive_fold").at(-1)?.count, 2);
  handlers.context({ messages: blocks(4) }, { model: { contextWindow: 128000 } });
  assert.equal(rows("archive_fold").length, 2);
  handlers.context({ messages: blocks(6) }, { model: { contextWindow: 128000 } });
  assert.equal(rows("archive_fold").length, 4);
  assert.equal(rows("archive_fold").at(-1)?.count, 2);
});

test("foldBand reuses folded results while the context estimate is below the band", async () => {
  const root = mkdtempSync(join(tmpdir(), "foldband-reuse-"));
  const store = new LayeredComponents(join(root, "harness", "components"));
  store.reflect("add", "memory", "m", "Confirmed: x", "", undefined, undefined, { layer: "L3", scope: "level" });
  const { handlers, rows } = setup({ root, harnessProfile: true, foldAfter: 2, foldBand: 15, recoverableFold: true,
    contextCap: 1e9, contextTarget: 1e9 });
  await handlers.before_agent_start({});
  const blocks = (n: number) => Array.from({ length: n }, (_, i) => [
    { role: "user", content: [{ type: "text", text: `u${i}` }] },
    { role: "assistant", content: [{ type: "toolCall", id: `c${i}`, name: "python", arguments: {} }] },
    { role: "toolResult", toolCallId: `c${i}`, toolName: "python", content: [{ type: "text", text: `noise ${i}\n[env] executed 1\n` + "x".repeat(600) }] },
  ]).flat();
  const folded = handlers.context({ messages: blocks(4) }, { model: { contextWindow: 128000 } }).messages;
  const reused = handlers.context({ messages: [...blocks(4), { role: "user", content: [{ type: "text", text: "new turn" }] }] },
    { model: { contextWindow: 128000 } }).messages;
  assert.match(textOf(folded[2].content), /\[archive:/);
  assert.match(textOf(reused[2].content), /\[archive:/);
  assert.equal(rows("archive_fold").length, 2);
});

test("pre-action observations already folded by a band pass stay folded on later below-band requests", async () => {
  const root = mkdtempSync(join(tmpdir(), "foldband-preaction-"));
  const store = new LayeredComponents(join(root, "harness", "components"));
  store.reflect("add", "memory", "m", "Confirmed: x", "", undefined, undefined, { layer: "L3", scope: "level" });
  const { handlers, rows } = setup({ root, harnessProfile: true, foldAfter: 2, foldBand: 15, foldPreAction: true, recoverableFold: true,
    contextCap: 1e9, contextTarget: 1e9 });
  await handlers.before_agent_start({});
  const messages = [
    ...Array.from({ length: 3 }, (_, i) => [
      { role: "user", content: [{ type: "text", text: `u${i}` }] },
      { role: "assistant", content: [{ type: "toolCall", id: `o${i}`, name: "python", arguments: {} }] },
      { role: "toolResult", toolCallId: `o${i}`, toolName: "python", content: [{ type: "text", text: `observation ${i}\n` + "x".repeat(600) }] },
    ]).flat(),
    { role: "assistant", content: [{ type: "toolCall", id: "act", name: "python", arguments: {} }] },
    { role: "toolResult", toolCallId: "act", toolName: "python", content: [{ type: "text", text: "[env] executed 1 (UP)" }] },
  ];
  const first = handlers.context({ messages }, { model: { contextWindow: 128000 } }).messages;
  assert.match(textOf(first[2].content), /\[archive:/);
  const second = handlers.context({ messages: [...messages, { role: "user", content: [{ type: "text", text: "new turn" }] }] },
    { model: { contextWindow: 128000 } }).messages;
  assert.match(textOf(second[2].content), /\[archive:/);
  assert.equal(rows("archive_fold").length, 2);
});

test("monotonic folding survives eviction and starts fresh in a new session", async () => {
  const settings = { foldAfter: 2, foldBand: 100, monotonicFold: true, contextCap: 2048, contextTarget: 2048 };
  const { handlers, rows } = setup(settings);
  const model = { contextWindow: 128000 };
  const blocks = Array.from({ length: 4 }, (_, index) => [
    { role: "user", content: index === 0 ? "h".repeat(6800) : `block ${index}` },
    { role: "assistant", content: [{ type: "toolCall", id: `call-${index}`, name: "python", arguments: {} }] },
    { role: "toolResult", toolCallId: `call-${index}`, content: [{ type: "text", text: `output ${index}\n[env] executed 1` }] },
  ]).flat();
  const first = handlers.context({ messages: blocks }, { model }).messages;
  assert.match(textOf(first[5].content), /\[folded \d+ chars\]/);
  const extended = [...blocks, { role: "custom", customType: STATE_TYPE, content: [{ type: "text", text: "s".repeat(1600) }] }];
  const after = handlers.context({ messages: extended }, { model }).messages;
  assert.equal(rows("evict").length, 1);
  assert.equal(after.some((message: any) => message.toolCallId === "call-0"), false);
  assert.deepEqual(after.find((message: any) => message.toolCallId === "call-1"), first[5]);
  assert.deepEqual(handlers.context({ messages: extended }, { model }).messages, after);
  const newSession = setup(settings);
  const newInput = blocks.slice(3, 6);
  const fresh = newSession.handlers.context({ messages: newInput }, { model }).messages;
  assert.deepEqual(fresh, newInput);
});

test("evolution rejects a claim of change when no component changed", async () => {
  const { handlers, game, python, rows, call } = setup({ harnessProfile: true, evolution: true, noImage: true });
  await handlers.before_agent_start({});
  handlers.turn_start();
  game.state = "GAME_OVER"; game.step = 2;
  python.next = batch({ executed: 1, actions: ["DOWN"], game_over: true, steps: [{
    step: 2, action: "DOWN", tries: 0, same: false, last_try: 0, new: false, level: 1, changed: true, death: true, level_up: false,
    source: null, fatal: false, claims_failed: [], claims_held: [], predict_off: null, same_death: false, changed_cells: 2,
  }] });
  await call();
  const ctx: any = { model: { id: "same-model", maxTokens: 4096, contextWindow: 102400 }, modelRegistry: {
    streamSimple: () => ({ result: async () => ({ role: "assistant", stopReason: "toolUse", usage: { input: 1, output: 1, totalTokens: 2 },
      content: [{ type: "toolCall", id: "finish", name: "finish_evolution", arguments: { decision: "evolved", note: "created tool" } }] }) }),
  } };
  await handlers.before_agent_start({}, ctx);
  const entry = rows("evolution_round")[0];
  assert.equal(entry.decision, "incomplete");
  assert.deepEqual(entry.mutations, []);
  assert.equal(entry.claimed_decision, "evolved");
});

test("invalid verify syntax is rejected before a memory version is saved", async () => {
  const { handlers, game, python, rows, call, root } = setup({ harnessProfile: true, evolution: true, noImage: true });
  await handlers.before_agent_start({});
  handlers.turn_start(); game.state = "GAME_OVER"; game.step = 2;
  python.next = batch({ executed: 1, actions: ["DOWN"], game_over: true, steps: [{
    step: 2, action: "DOWN", tries: 0, same: false, last_try: 0, new: false, level: 1, changed: true, death: true, level_up: false,
    source: null, fatal: false, claims_failed: [], claims_held: [], predict_off: null, same_death: false, changed_cells: 2,
  }] });
  await call();
  const ctx: any = { model: { id: "same-model", maxTokens: 4096, contextWindow: 102400 }, modelRegistry: {
    streamSimple: () => ({ result: async () => ({ role: "assistant", stopReason: "toolUse", usage: { input: 1, output: 1, totalTokens: 2 },
      content: [{ type: "toolCall", id: "bad", name: "reflect_component", arguments: { op: "add", kind: "memory", name: "bad_rule", body: "test", verify: { rule: "t.action ==" } } }] }) }),
  } };
  await handlers.before_agent_start({}, ctx);
  assert.equal(new LayeredComponents(join(root, "harness", "components")).current("memory", "bad_rule"), undefined);
  assert.equal(rows("component_change").length, 0);
});

test("historical verify errors do not write a memory version", async () => {
  const { handlers, game, python, rows, call, root } = setup({ harnessProfile: true, evolution: true, noImage: true });
  python.validateMemoryChecks = async () => ({ "bad_rule/rule": { error: "AttributeError: missing" } });
  await handlers.before_agent_start({});
  handlers.turn_start(); game.state = "GAME_OVER"; game.step = 2;
  python.next = batch({ executed: 1, actions: ["DOWN"], game_over: true, steps: [{
    step: 2, action: "DOWN", tries: 0, same: false, last_try: 0, new: false, level: 1, changed: true, death: true, level_up: false,
    source: null, fatal: false, claims_failed: [], claims_held: [], predict_off: null, same_death: false, changed_cells: 2,
  }] });
  await call();
  const ctx: any = { model: { id: "same-model", maxTokens: 4096, contextWindow: 102400 }, modelRegistry: {
    streamSimple: () => ({ result: async () => ({ role: "assistant", stopReason: "toolUse", usage: { input: 1, output: 1, totalTokens: 2 },
      content: [{ type: "toolCall", id: "bad", name: "reflect_component", arguments: { op: "add", kind: "memory", name: "bad_rule", body: "test", verify: { rule: "t.missing > 0" } } }] }) }),
  } };
  await handlers.before_agent_start({}, ctx);
  assert.equal(new LayeredComponents(join(root, "harness", "components")).current("memory", "bad_rule"), undefined);
  assert.equal(rows("component_change").length, 0);
});

test("failed tool publication restores the previous work file", async () => {
  const { handlers, game, python, call, root } = setup({ harnessProfile: true, evolution: true, noImage: true });
  const lib = join(root, "work", "lib"); mkdirSync(lib, { recursive: true });
  const path = join(lib, "probe.py"); writeFileSync(path, "def probe():\n    return 1\n");
  await handlers.before_agent_start({}); handlers.turn_start(); game.state = "GAME_OVER"; game.step = 2;
  python.next = batch({ executed: 1, actions: ["DOWN"], game_over: true, steps: [{
    step: 2, action: "DOWN", tries: 0, same: false, last_try: 0, new: false, level: 1, changed: true, death: true, level_up: false,
    source: null, fatal: false, claims_failed: [], claims_held: [], predict_off: null, same_death: false, changed_cells: 2,
  }] });
  const ctx: any = { model: { id: "same-model", maxTokens: 4096, contextWindow: 102400 }, modelRegistry: {
    streamSimple: () => ({ result: async () => ({ role: "assistant", stopReason: "toolUse", usage: { input: 1, output: 1, totalTokens: 2 },
      content: [{ type: "toolCall", id: "inspect", name: "python_inspect", arguments: { code: "test" } }] }) }),
  } };
  await call();
  python.run = async () => {
    writeFileSync(path, "def probe():\n    return (\n");
    return { text: "prepared", decoratedTools: ["probe"], usedLibs: [], metrics: {}, images: [], acted: null };
  };
  await handlers.before_agent_start({}, ctx);
  assert.equal(readFileSync(path, "utf8"), "def probe():\n    return 1\n");
});

test("restart recovers an interrupted tool publication and preserves a committed one", () => {
  const root = mkdtempSync(join(tmpdir(), "layered-publish-recovery-"));
  const lib = join(root, "work", "lib"), harness = join(root, "harness");
  mkdirSync(lib, { recursive: true }); mkdirSync(harness, { recursive: true });
  const store = new LayeredComponents(join(harness, "components"));
  store.reflect("define", "tool", "saved", "def saved():\n    return 2\n", "saved()");
  writeFileSync(join(lib, "saved.py"), "def saved():\n    return 2\n");
  store.reflect("define", "tool", "existing", "def existing():\n    return 1\n", "existing()");
  writeFileSync(join(lib, "existing.py"), "def existing():\n    return 9\n");
  writeFileSync(join(lib, "pending.py"), "def pending():\n    return 9\n");
  writeFileSync(join(harness, "tool-publication-pending.json"), JSON.stringify({
    files: { "saved.py": "def saved():\n    return 1\n", "existing.py": "def existing():\n    return 1\n" }, heads: { existing: 1 },
  }));
  setup({ root, harnessProfile: true });
  assert.equal(readFileSync(join(lib, "saved.py"), "utf8"), "def saved():\n    return 2\n");
  assert.equal(existsSync(join(lib, "pending.py")), false);
  assert.equal(readFileSync(join(lib, "existing.py"), "utf8"), "def existing():\n    return 1\n");
  assert.equal(existsSync(join(harness, "tool-publication-pending.json")), false);
});

test("boundary evolution blocks same-turn finish_evolution after error and marks max_rounds_exhausted as incomplete", async () => {
  const { handlers, game, python, rows, call, root } = setup({ harnessProfile: true, evolution: true, noImage: true });
  await handlers.before_agent_start({});
  handlers.turn_start();
  game.state = "GAME_OVER";
  game.step = 2;
  python.next = batch({ executed: 1, actions: ["DOWN"], game_over: true, steps: [{
    step: 2, action: "DOWN", tries: 0, same: false, last_try: 0, new: false, level: 1, changed: true, death: true, level_up: false,
    source: null, fatal: false, claims_failed: [], claims_held: [], predict_off: null, same_death: false, changed_cells: 2,
  }] });
  await call();

  let sawDossier = "";
  let roundCalls = 0;
  const origMax = process.env.ARC_LAYERED_EVOLUTION_MAX_ROUNDS;
  process.env.ARC_LAYERED_EVOLUTION_MAX_ROUNDS = "2";
  try {
    const ctx: any = {
      model: { id: "same-model", maxTokens: 4096, contextWindow: 102400 },
      modelRegistry: {
        streamSimple: (_m: any, input: any) => {
          roundCalls += 1;
          if (roundCalls === 1) sawDossier = input.messages[0].content[0].text;
          return { result: async () => ({
            role: "assistant", stopReason: "toolUse", usage: { input: 200, output: 40, totalTokens: 240 },
            content: roundCalls === 1
              ? [
                  { type: "toolCall", id: "b1", name: "read_component", arguments: { kind: "memory", name: "missing" } },
                  { type: "toolCall", id: "b2", name: "finish_evolution", arguments: { decision: "no_change", note: "premature" } },
                ]
              : [{ type: "toolCall", id: "b3", name: "read_component", arguments: { kind: "memory", name: "still_missing" } }],
          }) };
        },
      },
    };
    const parentMsg = textOf((await handlers.before_agent_start({}, ctx)).message.content);
    assert.equal(roundCalls, 3);
    assert.match(sawDossier, /DECISIONS SINCE LAST REVIEW:/);
    assert.match(sawDossier, /Branch reuse \(last \d+\):/);
    assert.match(sawDossier, /Tooling gap:/);
    assert.doesNotMatch(parentMsg, /EVOLUTION \(game_over\): no_change/);
    const evoRows = rows("evolution_round");
    assert.equal(evoRows[0].decision, "incomplete");
    assert.equal(evoRows[0].exit_reason, "max_rounds_exhausted");
    const traceLines = readFileSync(join(root, "harness", "evolution-trace.jsonl"), "utf8").trim().split("\n").map(l => JSON.parse(l));
    assert.equal(traceLines[0].results[1].ok, false);
    assert.match(traceLines[0].results[1].preview, /Blocked finish_evolution/);
  } finally {
    if (origMax === undefined) delete process.env.ARC_LAYERED_EVOLUTION_MAX_ROUNDS;
    else process.env.ARC_LAYERED_EVOLUTION_MAX_ROUNDS = origMax;
  }
});

test("boundary evolution commits a published component when the round limit is reached", async () => {
  const { handlers, game, python, rows, call } = setup({ harnessProfile: true, evolution: true, noImage: true });
  await handlers.before_agent_start({});
  handlers.turn_start();
  game.state = "GAME_OVER";
  game.step = 2;
  python.next = batch({ executed: 1, actions: ["DOWN"], game_over: true, steps: [{
    step: 2, action: "DOWN", tries: 0, same: false, last_try: 0, new: false, level: 1, changed: true, death: true, level_up: false,
    source: null, fatal: false, claims_failed: [], claims_held: [], predict_off: null, same_death: false, changed_cells: 2,
  }] });
  await call();
  const previous = process.env.ARC_LAYERED_EVOLUTION_MAX_ROUNDS;
  process.env.ARC_LAYERED_EVOLUTION_MAX_ROUNDS = "1";
  try {
    const ctx: any = { model: { id: "same-model", contextWindow: 102400 }, modelRegistry: {
      streamSimple: () => ({ result: async () => ({ role: "assistant", stopReason: "toolUse", usage: {}, content: [
        { type: "toolCall", id: "save", name: "reflect_component", arguments: {
          op: "add", kind: "memory", name: "saved_rule", body: "Probe one action and inspect the result.", layer: "L4", scope: "level",
        } },
      ] }) }),
    } };
    await handlers.before_agent_start({}, ctx);
    const audit = rows("evolution_round")[0];
    assert.equal(audit.decision, "evolved");
    assert.equal(audit.exit_reason, "mutation_committed");
    assert.deepEqual(audit.mutations, ["memory/saved_rule v1"]);
  } finally {
    if (previous === undefined) delete process.env.ARC_LAYERED_EVOLUTION_MAX_ROUNDS;
    else process.env.ARC_LAYERED_EVOLUTION_MAX_ROUNDS = previous;
  }
});

test("repair round and runtimeTypeCard are delivered to boundary evolution", async () => {
  const { handlers, game, python, rows, call } = setup({ harnessProfile: true, evolution: true, noImage: true });
  python.runtimeTypeCard = "observation: FakeObs(score: float)";
  await handlers.before_agent_start({});
  handlers.turn_start();
  game.state = "GAME_OVER"; game.step = 2;
  python.next = batch({ executed: 1, actions: ["DOWN"], game_over: true, steps: [{
    step: 2, action: "DOWN", tries: 0, same: false, last_try: 0, new: false, level: 1, changed: true, death: true, level_up: false,
    source: null, fatal: false, claims_failed: [], claims_held: [], predict_off: null, same_death: false,
  }] });
  await call();
  let calls = 0, dossier = "";
  const ctx: any = { model: { id: "same", contextWindow: 102400 }, modelRegistry: { streamSimple: (_m: any, input: any) => {
    calls++; dossier = input.messages[0].content[0].text;
    const content = calls <= 4 ? [{ type: "toolCall", id: `bad${calls}`, name: "read_component", arguments: { kind: "memory", name: "missing" } }]
      : [{ type: "toolCall", id: "add", name: "reflect_component", arguments: { op: "add", kind: "memory", name: "fixed_rule", body: "inspect before acting" } },
         { type: "toolCall", id: "done", name: "finish_evolution", arguments: { decision: "evolved", note: "fixed" } }];
    return { result: async () => ({ role: "assistant", stopReason: "toolUse", content, usage: {} }) };
  } } };
  await handlers.before_agent_start({}, ctx);
  assert.equal(calls, 5);
  assert.match(dossier, /RUNTIME TYPE CARD \(auto-introspected\):\nobservation: FakeObs/);
  assert.equal(rows("evolution_round")[0].repair_rounds, 1);
  assert.equal(rows("evolution_round")[0].decision, "evolved");
});

test("repair round is withheld for short deadlines and error-free rounds, and saved updates survive low headroom", async () => {
  const previous = process.env.ARC_LAYERED_EVOLUTION_TIMEOUT_MS;
  try {
    for (const scenario of ["short-error", "full-no-change", "short-saved"]) {
      const shortDeadline = scenario !== "full-no-change";
      if (shortDeadline) process.env.ARC_LAYERED_EVOLUTION_TIMEOUT_MS = "20000";
      else delete process.env.ARC_LAYERED_EVOLUTION_TIMEOUT_MS;
      const { handlers, game, python, rows, call } = setup({ harnessProfile: true, evolution: true, noImage: true });
      await handlers.before_agent_start({}); handlers.turn_start();
      game.state = "GAME_OVER"; game.step = 2;
      python.next = batch({ executed: 1, actions: ["DOWN"], game_over: true, steps: [{
        step: 2, action: "DOWN", tries: 0, same: false, last_try: 0, new: false, level: 1, changed: true, death: true, level_up: false,
        source: null, fatal: false, claims_failed: [], claims_held: [], predict_off: null, same_death: false,
      }] });
      await call();
      let calls = 0;
      const ctx: any = { model: { id: "same", contextWindow: 102400 }, modelRegistry: { streamSimple: () => {
        calls++;
        return { result: async () => ({ role: "assistant", stopReason: "toolUse", usage: {}, content: [{ type: "toolCall", id: `c${calls}`,
          name: scenario === "short-saved" ? "reflect_component" : shortDeadline ? "read_component" : "python_inspect", arguments: scenario === "short-saved" ? { op: "add", kind: "memory", name: "saved_rule", body: "Inspect before acting" } : shortDeadline ? { kind: "memory", name: "missing" } : { code: "1" } }] }) };
      } } };
      await handlers.before_agent_start({}, ctx);
      assert.equal(calls, scenario === "short-saved" ? 1 : 4);
      if (scenario === "short-saved") {
        assert.equal(rows("evolution_round")[0].exit_reason, "deadline_headroom");
        assert.equal(rows("evolution_round")[0].decision, "evolved");
        assert.deepEqual(rows("evolution_round")[0].mutations, ["memory/saved_rule v1"]);
      }
      assert.equal(rows("evolution_round")[0].repair_rounds, 0);
    }
  } finally {
    if (previous === undefined) delete process.env.ARC_LAYERED_EVOLUTION_TIMEOUT_MS;
    else process.env.ARC_LAYERED_EVOLUTION_TIMEOUT_MS = previous;
  }
});

test("timed-out Evolution preserves corrective quota and retries after the next real action", async () => {
  const previous = process.env.ARC_LAYERED_EVOLUTION_TIMEOUT_MS;
  process.env.ARC_LAYERED_EVOLUTION_TIMEOUT_MS = "15";
  try {
    const { handlers, game, python, rows, call } = setup({ harnessProfile: true, evolution: true, noImage: true });
    await handlers.before_agent_start({});
    handlers.turn_start();
    game.state = "GAME_OVER"; game.step = 2; game.actions_used = 2;
    python.next = batch({ executed: 1, actions: ["UP"], game_over: true, steps: [{
      step: 2, level: 1, action: "UP", death: true, new: false, changed: false,
      claims_failed: [], claims_held: [],
    }] });
    await call();
    let attempts = 0, fastPrompt = "";
    const ctx: any = { model: { id: "same-model", contextWindow: 102400 }, modelRegistry: {
      streamSimple: (_model: any, input: any) => {
        attempts += 1;
        if (attempts === 1) return { result: () => new Promise(() => {}) };
        fastPrompt = input.messages[0].content[0].text;
        return { result: async () => ({ role: "assistant", stopReason: "toolUse", usage: {}, content: [
          { type: "toolCall", id: "done", name: "finish_evolution", arguments: { decision: "no_change", note: "checked" } },
        ] }) };
      },
    } };
    await handlers.before_agent_start({}, ctx);
    assert.equal(rows("evolution_round").at(-1).exit_reason, "timeout");
    game.state = "PLAY";
    game.step = 4; game.actions_used = 4;
    await handlers.before_agent_start({}, ctx);
    assert.equal(attempts, 1, "step counters without an environment action cannot trigger recovery");
    assert.equal(rows("audit_gate").at(-1).total, 0, "failed audit does not spend a corrective slot");
    python.next = batch({ executed: 1, actions: ["LEFT"] });
    await call();
    game.step = 6; game.actions_used = 6;
    await handlers.before_agent_start({}, ctx);
    assert.equal(attempts, 2, "a real action triggers fast recovery");
    assert.match(fastPrompt, /FAST_REPAIR/);
    assert.equal(rows("evolution_round").at(-1).decision, "no_change");
    game.step = 7; game.actions_used = 7;
    await handlers.before_agent_start({}, ctx);
    assert.equal(rows("audit_gate").at(-1).total, 1, "successful no_change spends one corrective slot");
  } finally {
    if (previous === undefined) delete process.env.ARC_LAYERED_EVOLUTION_TIMEOUT_MS;
    else process.env.ARC_LAYERED_EVOLUTION_TIMEOUT_MS = previous;
  }
});

test("two Evolution timeouts expose the emergency demote path without spending quota", async () => {
  const previous = process.env.ARC_LAYERED_EVOLUTION_TIMEOUT_MS;
  process.env.ARC_LAYERED_EVOLUTION_TIMEOUT_MS = "10";
  try {
    const { handlers, game, python, rows, call } = setup({ harnessProfile: true, evolution: true, noImage: true });
    await handlers.before_agent_start({}); handlers.turn_start();
    game.state = "GAME_OVER"; game.step = 2; game.actions_used = 2;
    python.next = batch({ executed: 1, actions: ["UP"], game_over: true, steps: [{
      step: 2, level: 1, action: "UP", death: true, new: false, changed: false,
      claims_failed: [], claims_held: [],
    }] });
    await call();
    let attempts = 0;
    const ctx: any = { model: { id: "same-model" }, modelRegistry: { streamSimple: () => {
      attempts += 1;
      return { result: () => new Promise(() => {}) };
    } } };
    await handlers.before_agent_start({}, ctx);
    game.step = 6; game.actions_used = 6;
    const opened = await handlers.before_agent_start({}, ctx);
    assert.equal(attempts, 2);
    assert.equal(rows("audit_gate").at(-1).total, 0);
    assert.equal(rows("evolution_recovery").at(-1).task_emergency_demote_enabled, true);
    const panel = textOf(handlers.context({ messages: [opened.message] }, { model: { contextWindow: 102400 } }).messages.at(-1).content);
    assert.match(panel, /EMERGENCY REPAIR:.*reflect_component.*demote|EMERGENCY REPAIR:.*reflect_component.*retire/);
  } finally {
    if (previous === undefined) delete process.env.ARC_LAYERED_EVOLUTION_TIMEOUT_MS;
    else process.env.ARC_LAYERED_EVOLUTION_TIMEOUT_MS = previous;
  }
});

test("repeat_mismatch is included in the next evolution component use", async () => {
  const root = mkdtempSync(join(tmpdir(), "mismatch-"));
  const store = new LayeredComponents(join(root, "harness", "components"));
  store.reflect("add", "tool", "route", "route helper");
  const { handlers, game, python, call } = setup({ root, harnessProfile: true, evolution: true, noImage: true });
  await handlers.before_agent_start({}); handlers.turn_start();
  game.state = "GAME_OVER"; game.step = 2;
  python.next = batch({ executed: 1, actions: ["DOWN"], game_over: true, steps: [{
    step: 2, action: "DOWN", tries: 0, same: false, last_try: 0, new: false, level: 1, changed: true, death: true, level_up: false,
    source: null, fatal: false, claims_failed: [], claims_held: [], predict_off: null, same_death: false,
    branch_handoff: { tool: "route", suggested: "UP", actual: "DOWN", comparable: true, aligned: false, repeat_mismatch: true },
  }] });
  python.run = async () => ({ text: "ok", truncated: false, acted: python.next, steps: python.next.steps, images: [], metrics: {} });
  await call();
  let dossier = "";
  const ctx: any = { model: { id: "same" }, modelRegistry: { streamSimple: (_m: any, input: any) => {
    dossier = input.messages[0].content[0].text;
    return { result: async () => ({ role: "assistant", stopReason: "toolUse", usage: {}, content: [{ type: "toolCall", id: "done", name: "finish_evolution", arguments: { decision: "no_change", note: "ok" } }] }) };
  } } };
  await handlers.before_agent_start({}, ctx);
  assert.match(dossier, /tool\/route:.*repeat_mismatch=1/);
});

test("pre-commit verify gate rejects 100%-failing 0-support verify rules instead of saving unscoped", async () => {
  const { handlers, game, python, call } = setup({ harnessProfile: true, evolution: true, noImage: true });
  await handlers.before_agent_start({});
  python.memoryCheckStats = {};
  python.validateMemoryChecks = async (checks: Array<{ id: string; expr: string }>) => {
    return Object.fromEntries(checks.map(c => [c.id,
      c.id === "probe_mem/bad_scope"
        ? { support: 0, counter: 4, checked: 4, by_level: { "1": { support: 0, counter: 4, checked: 4 } }, witness: "L1 s4 UP", error: null, unscoped: true }
        : { support: 1, counter: 1, checked: 2, by_level: { "1": { support: 1, counter: 1, checked: 2 } }, witness: "L1 s4 DOWN", error: null, unscoped: false },
    ]));
  };
  game.state = "GAME_OVER";
  game.step = 4;
  python.next = batch({ executed: 1, actions: ["UP"], game_over: true, steps: [{
    step: 4, action: "UP", tries: 0, same: false, last_try: 0, new: false, level: 1, changed: true, death: true, level_up: false,
    source: null, fatal: false, claims_failed: [], claims_held: [], predict_off: null, same_death: false, changed_cells: 1,
  }] });
  handlers.turn_start();
  await call();

  let round = 0;
  let reflectReply = "";
  const ctx: any = {
    model: { id: "same-model", maxTokens: 4096 },
    modelRegistry: {
      streamSimple: (_m: any, input: any) => {
        round += 1;
        if (round === 2) {
          const toolMsg = input.messages.find((m: any) => m.role === "toolResult" && m.toolName === "reflect_component");
          reflectReply = textOf(toolMsg?.content ?? []);
        }
        return { result: async () => ({
          role: "assistant", stopReason: "toolUse", usage: { input: 100, output: 20, totalTokens: 120 },
          content: round === 1
            ? [{ type: "toolCall", id: "r1", name: "reflect_component", arguments: {
                op: "add", kind: "memory", name: "probe_mem", body: "Try UP next", verify: { bad_scope: "t.after_frame.step == 999" } } }]
            : [{ type: "toolCall", id: "r2", name: "finish_evolution", arguments: { decision: "no_change", note: "rejected bad verify" } }],
        }) };
      },
    },
  };
  const parentStart = await handlers.before_agent_start({}, ctx);
  assert.match(reflectReply, /Pre-commit verify gate rejected: verify\/probe_mem\/bad_scope failed all 4 historical transitions with 0 support/);

  const ctxOut = handlers.context({ messages: [{ role: "custom", customType: STATE_TYPE, content: parentStart.message.content }] }, { model: { contextWindow: 102400 } }).messages;
  const panel = textOf(ctxOut[0].content);
  assert.doesNotMatch(panel, /MEMORY probe_mem/);
});

test("harnessProfile gates stuck/stall until 16 stale steps and adds level_complete inspect cap to dossier", async () => {
  const { handlers, game, python, rows, call } = setup({ harnessProfile: true, evolution: true, noImage: true, stuckAfter: 16 });
  await handlers.before_agent_start({});

  let calls = 0;
  let levelCompleteDossier = "";
  const ctx: any = {
    model: { id: "same-model", maxTokens: 4096 },
    modelRegistry: {
      streamSimple: (_m: any, input: any) => {
        calls += 1;
        const text = input.messages[0].content[0].text;
        if (text.includes("LEVEL_COMPLETE")) levelCompleteDossier = text;
        return { result: async () => ({
          role: "assistant", stopReason: "toolUse", usage: { input: 50, output: 10, totalTokens: 60 },
          content: [{ type: "toolCall", id: `c${calls}`, name: "finish_evolution", arguments: { decision: "no_change", note: "ok" } }],
        }) };
      },
    },
  };

  // stale_steps = 12 must NOT trigger stall/stuck in harnessProfile (threshold >= 16)
  game.stale_steps = 12;
  game.actions_used = 12;
  python.next = batch({ executed: 12, actions: Array(12).fill("UP") });
  handlers.turn_start();
  await call();
  await handlers.before_agent_start({}, ctx);
  assert.equal(calls, 0);

  // stale_steps = 16 DOES trigger evolution
  game.stale_steps = 16;
  game.actions_used = 16;
  python.next = batch({ executed: 4, actions: Array(4).fill("UP") });
  handlers.turn_start();
  await call();
  await handlers.before_agent_start({}, ctx);
  assert.equal(calls, 1);
  assert.equal(rows("evolution_round").length, 1);

  // level_complete includes the at-most-1 python_inspect instruction
  game.level = 2;
  game.stale_steps = 0;
  python.next = batch({ executed: 1, actions: ["UP"], level_changed: true });
  handlers.turn_start();
  await call();
  await handlers.before_agent_start({}, ctx);
  assert.match(levelCompleteDossier, /Boundary rule \(LEVEL_COMPLETE\): use at most 1 python_inspect call/);
  assert.match(levelCompleteDossier, /final pre-clear and post-action observations.*observable win condition and progress measure/);
  assert.match(levelCompleteDossier, /early probe on the next level/);
});

test("level completion places win anatomy before the dossier header", async () => {
  const { handlers, game, python, call } = setup({ harnessProfile: true, evolution: true, noImage: true });
  await handlers.before_agent_start({});
  const first = Array.from({ length: 8 }, () => Array(8).fill(0));
  first[3][3] = 1;
  const final = first.map(row => [...row]);
  final[3][3] = 0;
  python.winTransitions = (_level: number) => [{ step: 1, level: 1, action: "UP", before: first, after: final }];
  let dossier = "";
  const ctx: any = { model: { id: "same-model", maxTokens: 4096 }, modelRegistry: { streamSimple: (_m: any, input: any) => {
    dossier = input.messages[0].content[0].text;
    return { result: async () => ({ role: "assistant", stopReason: "toolUse", usage: { input: 1, output: 1, totalTokens: 2 },
      content: [{ type: "toolCall", id: "done", name: "finish_evolution", arguments: { decision: "no_change", note: "reviewed" } }] }) };
  } } };
  game.level = 2;
  game.levels_completed = 1;
  python.next = batch({ executed: 1, actions: ["UP"], level_changed: true, steps: [{ step: 1, level: 1, action: "UP", level_up: true, claims_failed: [], claims_held: [] }] });
  handlers.turn_start();
  await call();
  await handlers.before_agent_start({}, ctx);
  assert.match(dossier, /^WIN ANATOMY PACKET\n/);
  assert.ok(dossier.indexOf("WIN ANATOMY PACKET") < dossier.indexOf("Boundary: LEVEL_COMPLETE"));
  const packet = JSON.parse(dossier.split("\n\nBoundary:")[0].slice("WIN ANATOMY PACKET\n".length));
  assert.equal(packet.completedLevel, 1);
  assert.equal(packet.totalActionsOnLevel, 1);
  assert.equal(packet.finalTransitions.length, 1);
});

test("large win frames leave a complete packet and boundary guidance in the dossier", async () => {
  const { handlers, game, python, call } = setup({ harnessProfile: true, evolution: true, noImage: true });
  await handlers.before_agent_start({});
  const before = Array.from({ length: 64 }, (_, y) => Array.from({ length: 64 }, (_, x) => (x + y) % 16));
  const after = before.map(row => [...row]);
  after[31][31] = (after[31][31] + 1) % 16;
  python.winTransitions = () => Array.from({ length: 5 }, (_, i) => ({
    step: i + 1, level: 1, action: "UP", before, after,
  }));
  let dossier = "";
  const ctx: any = { model: { id: "same-model", maxTokens: 4096 }, modelRegistry: { streamSimple: (_m: any, input: any) => {
    dossier = input.messages[0].content[0].text;
    return { result: async () => ({ role: "assistant", stopReason: "toolUse", usage: { input: 1, output: 1, totalTokens: 2 },
      content: [{ type: "toolCall", id: "done", name: "finish_evolution", arguments: { decision: "no_change", note: "reviewed" } }] }) };
  } } };
  game.level = 2; game.levels_completed = 1;
  python.next = batch({ executed: 1, actions: ["UP"], level_changed: true,
    steps: [{ step: 5, level: 1, action: "UP", level_up: true, claims_failed: [], claims_held: [] }] });
  handlers.turn_start();
  await call();
  await handlers.before_agent_start({}, ctx);
  assert.match(dossier, /^WIN ANATOMY PACKET\n/);
  assert.match(dossier, /Boundary: LEVEL_COMPLETE/);
  assert.match(dossier, /Boundary rule \(LEVEL_COMPLETE\)/);
  assert.match(dossier, /Current Active Components/);
  const packetText = dossier.split("\n\nBoundary:")[0].slice("WIN ANATOMY PACKET\n".length);
  const packet = JSON.parse(packetText);
  assert.equal(packet.finalTransitions.length, 5);
  assert.equal(packet.finalTransitions.at(-1).step, 5);
  assert.deepEqual(packet.finalTransitions.at(-1).before, before);
  assert.deepEqual(packet.finalTransitions.at(-1).after, after);
});

test("Phase 2 contradiction audits deduplicate versions, cool down and cap at two", async () => {
  const root = mkdtempSync(join(tmpdir(), "cognitive-"));
  const store = new LayeredComponents(join(root, "harness", "components"));
  for (let i = 0; i < 4; i++) store.reflect("add", "memory", `rule${i}`, "test", "", undefined, { check: "True" });
  const { handlers, game, python, rows } = setup({ root, harnessProfile: true, evolution: true, noImage: true });
  await handlers.before_agent_start({});
  let calls = 0;
  const ctx: any = { model: { id: "same", maxTokens: 4096 }, modelRegistry: { streamSimple: () => {
    calls++;
    return { result: async () => ({ role: "assistant", stopReason: "toolUse", usage: { input: 1, output: 1, totalTokens: 2 },
      content: [{ type: "toolCall", id: "done", name: "finish_evolution", arguments: { decision: "no_change", note: "reviewed" } }] }) };
  } } };
  python.memoryCheckStats = Object.fromEntries(Array.from({ length: 4 }, (_, i) => [`rule${i}/check`, { support: 1, counter: 1, checked: 2, by_level: {}, witness: "witness", error: null }]));
  for (const step of [4, 5, 8, 9, 12, 16, 20]) { game.step = step; await handlers.before_agent_start({}, ctx); }
  assert.equal(calls, 2);
  assert.equal(rows("evolution_round").filter((row: any) => row.boundary === "verify_contradiction").length, 2);
});

test("Phase 2 structural evidence describes actions, dimensions, symbols and connected regions", () => {
  assert.deepEqual(structuralSnapshot({ frame: [[0,0,0],[1,0,1]], valid_actions: ["B", "A"] }), {
    actions: ["A", "B"], rows: 2, columns: 3, symbols: [0,1], nonModalSymbolRegions: 2,
  });
});
test("Phase 2 cross-level health failure isolates game tool and archives local advice", async () => {
  const root = mkdtempSync(join(tmpdir(), "variant-"));
  const store = new LayeredComponents(join(root, "harness", "components"));
  store.reflect("add", "memory", "local", "local advice");
  store.reflect("add", "tool", "broken", "def broken(): return None", "broken()", undefined, undefined, { scope: "game" });
  const { handlers, python, game, call, rows } = setup({ root, harnessProfile: true, evolution: false, noImage: true });
  await handlers.before_agent_start({});
  game.level = 2; game.levels_completed = 1;
  python.next = batch({ executed: 1, actions: ["UP"], level_changed: true, steps: [{ step: 1, level: 1, action: "UP", level_up: true, claims_failed: [], claims_held: [] }] });
  const run = python.run.bind(python);
  python.run = async (code: string, signal?: AbortSignal, opts?: unknown) => ({ ...await run(code, signal, opts), steps: python.next.steps });
  await call();
  python.run = async () => ({ text: "", error: "empty tool result", acted: null, metrics: {}, images: [] });
  await handlers.before_agent_start({});
  const latest = new LayeredComponents(join(root, "harness", "components"));
  assert.equal(latest.current("memory", "local")?.status, "dormant");
  assert.equal(latest.current("tool", "broken")?.status, "variant_broken");
  assert.equal(rows("tool_health_check")[0].runtime_ok, false);
  assert.equal(rows("cross_level_delta").length, 1);
});

test("Phase 2 two surprising batches trigger audit, then cognitive cooldown blocks repetition", async () => {
 const { handlers, python, game, call, rows } = setup({ harnessProfile: true, evolution: true, noImage: true });
 await handlers.before_agent_start({});
 const ctx: any = { model: { id: "same", maxTokens: 4096 }, modelRegistry: { streamSimple: () => ({ result: async () => ({
   role: "assistant", stopReason: "toolUse", usage: { input: 1, output: 1, totalTokens: 2 },
   content: [{ type: "toolCall", id: "finish", name: "finish_evolution", arguments: { decision: "no_change", note: "review" } }],
 }) }) } };
 for (const step of [2, 5, 6]) {
   game.step = step; game.actions_used = step;
   python.next = batch({ executed: 1, actions: ["UP"], surprise: true });
   handlers.turn_start(); await call(); await handlers.before_agent_start({}, ctx);
 }
 assert.equal(rows("evolution_round").filter((row: any) => row.boundary === "repeated_surprise").length, 1);
 // After cooldown (>=6 steps), a non-surprise followed by ONE surprise must NOT immediately re-trigger repeated_surprise
 game.step = 13; game.actions_used = 13;
 python.next = batch({ executed: 1, actions: ["UP"], surprise: false });
 handlers.turn_start(); await call(); await handlers.before_agent_start({}, ctx);
 game.step = 14; game.actions_used = 14;
 python.next = batch({ executed: 1, actions: ["UP"], surprise: true });
 handlers.turn_start(); await call(); await handlers.before_agent_start({}, ctx);
 assert.equal(rows("evolution_round").filter((row: any) => row.boundary === "repeated_surprise").length, 1);
});

test("Phase 2 active panel hides dormant/variant_broken, orders prompt > level > game memory, and caps active memories at 6", () => {
  const root = mkdtempSync(join(tmpdir(), "phase2-panel-"));
  const store = new LayeredComponents(join(root, "harness", "components"));
  store.reflect("add", "memory", "game_rule", "game rule", "", undefined, undefined, { scope: "game", status: "provisional" });
  for (let i = 1; i <= 6; i += 1) {
    store.reflect("add", "memory", `lvl_${i}`, `level mem ${i}`, "", undefined, undefined, { scope: "level" });
  }
  store.reflect("add", "memory", "sleeping", "should stay hidden", "", undefined, undefined, { scope: "level", status: "dormant" });
  store.reflect("define", "tool", "broken_tool", "def broken_tool():\n  return 1", "broken_tool()", undefined, undefined, { scope: "game", status: "variant_broken" });
  store.reflect("define", "prompt", "pacing", "probe 1 step");

  const { handlers } = setup({ root, harnessProfile: true, evolution: true, noImage: true });
  const user = (text: string) => ({ role: "user", content: [{ type: "text", text }] });
  const { messages } = handlers.context({ messages: [user("state")] }, { model: { contextWindow: 102400 } });
  const panel = textOf(messages[0].content).split("## ACTIVE HARNESS").at(-1)!;
  assert.doesNotMatch(panel, /DORMANT|should stay hidden|broken_tool|variant_broken/);
  assert.match(panel, /PROMPT pacing v1: probe 1 step/);
  assert.ok(panel.indexOf("PROMPT pacing") < panel.indexOf("MEMORY lvl_1"));
  assert.doesNotMatch(panel, /MEMORY game_rule/); // 6 level memories fill the <=6 cap ahead of game_rule
});

test("Phase 3 read_archive is opt-in and returns archived evidence through the parent tool", async () => {
 const plain = setup();
 assert.equal(plain.tools.read_archive, undefined);
 const { LayeredArchive } = await import("../demo/arc_layered_archive.ts");
 const root = mkdtempSync(join(tmpdir(), "archive-runtime-"));
 const archive = new LayeredArchive(join(root, "harness", "archive"));
 const id = archive.save([{ type: "text", text: "old evidence" }]);
 const enabled = setup({ root, recoverableFold: true });
 const reply = await enabled.tools.read_archive.execute("read", { id });
 assert.match(reply.content[0].text, /old evidence/);
 assert.equal(enabled.rows("archive_read").length, 1);
 const invalid = await enabled.tools.read_archive.execute("read", { id: "../secret" });
 assert.equal(invalid.isError, true);
});

test("L4/L5 methodology evolution path supports minimal base prompt, process profile, and L5 prompt creation", async () => {
  const { handlers, game, python, call } = setup({ harnessProfile: true, minimalBasePrompt: true, evolution: true, noImage: true, stuckAfter: 16 });
  const opened = await handlers.before_agent_start({});
  assert.match(opened.systemPrompt, /submit_actions/);
  assert.match(opened.systemPrompt, /## ACTIVE HARNESS/);
  assert.doesNotMatch(opened.systemPrompt, /## Working method|small probe batches/);

  game.stale_steps = 16;
  game.actions_used = 16;
  game.unchecked_batches = 4;
  const steps = Array.from({ length: 6 }, (_, i) => ({
    step: i + 1, action: "UP", tries: i, same: i > 0, last_try: i > 0 ? i : null, new: false, level: 1,
    changed: false, death: false, level_up: false, source: null, fatal: false, claims_failed: [], claims_held: [],
    predict_off: null, same_death: false,
  }));
  python.next = batch({ executed: 6, actions: Array(6).fill("UP") });
  const origRun = python.run.bind(python);
  python.run = async (code: string, signal?: AbortSignal, opts?: unknown) => ({ ...(await origRun(code, signal, opts)), steps });
  handlers.turn_start();
  await call();

  let evoSysPrompt = "";
  let evoDossier = "";
  let reflectToolDesc = "";
  let round = 0;
  const ctx: any = {
    model: { id: "same", maxTokens: 4096 },
    modelRegistry: {
      streamSimple: (_m: any, input: any) => {
        round += 1;
        if (round === 1) {
          evoSysPrompt = input.systemPrompt;
          evoDossier = input.messages[0].content[0].text;
          reflectToolDesc = input.tools.find((t: any) => t.name === "reflect_component")?.description ?? "";
        }
        return { result: async () => ({
          role: "assistant", stopReason: "toolUse", usage: { input: 50, output: 20, totalTokens: 70 },
          content: round === 1
            ? [{ type: "toolCall", id: "p1", name: "reflect_component", arguments: {
                op: "add", kind: "prompt", layer: "L5", scope: "game", name: "probe_discipline",
                body: "when: before acting on unverified mechanics\nUse 1-step probes with tight expect= instead of blind batches." } }]
            : [{ type: "toolCall", id: "p2", name: "finish_evolution", arguments: { decision: "evolved", note: "added L5 probe discipline" } }],
        }) };
      },
    },
  };

  await handlers.before_agent_start({}, ctx);
  assert.match(evoSysPrompt, /kind='prompt', layer='L5'/);
  assert.match(evoSysPrompt, /kind='skill', layer='L4'/);
  assert.match(evoSysPrompt, /scope='level' vs scope='game'/);
  assert.match(evoSysPrompt, /Executable-first offloading/);
  assert.match(evoSysPrompt, /revised AT MOST 2 times per level/);
  assert.match(reflectToolDesc, /L5 prompt.*L4 skill/);
  assert.match(evoDossier, /- Process profile \(last \d+ decisions\): acting=1, observed_max_batch=6, large_batches\(>=4\)=1, unchecked_batches=4/);
  assert.match(evoDossier, /Harness slots \(active\): prompt=0\/1, skill=0\/2, memory=0\/6/);

  const ctxOut = handlers.context({ messages: [{ role: "user", content: [{ type: "text", text: "state" }] }] }, { model: { contextWindow: 102400 } });
  const panel = textOf(ctxOut.messages[0].content).split("## ACTIVE HARNESS").at(-1)!;
  assert.match(panel, /PROMPT probe_discipline v1:/);
  assert.doesNotMatch(panel, /\[NEW\]/);
});

test("method_drift cognitive audit triggers on >=4 unchecked_batches without waiting for stall or surprise", async () => {
  const { handlers, game, python, call, rows } = setup({ harnessProfile: true, evolution: true, noImage: true, stuckAfter: 16 });
  await handlers.before_agent_start({});
  const ctx: any = {
    model: { id: "same", maxTokens: 4096 },
    modelRegistry: {
      streamSimple: () => ({ result: async () => ({
        role: "assistant", stopReason: "toolUse", usage: { input: 20, output: 10, totalTokens: 30 },
        content: [{ type: "toolCall", id: "m1", name: "finish_evolution", arguments: { decision: "no_change", note: "checked" } }],
      }) }),
    },
  };
  game.step = 5;
  game.actions_used = 5;
  game.stale_steps = 4; // well below 16
  game.unchecked_batches = 4;
  python.next = batch({ executed: 1, actions: ["UP"], surprise: false });
  handlers.turn_start();
  await call();
  await handlers.before_agent_start({}, ctx);
  assert.equal(rows("evolution_round").filter((r: any) => r.boundary === "method_drift").length, 1);
});

test("prompt revision circuit-breaker blocks >2 revisions of the same prompt on one level", async () => {
  const { handlers, game, python, call } = setup({ harnessProfile: true, evolution: true, noImage: true, stuckAfter: 16 });
  await handlers.before_agent_start({});
  let blockedReply = "";
  const specs = [
    { op: "add", body: "v1", decision: "evolved" },
    { op: "revise", body: "v2", decision: "evolved" },
    { op: "revise", body: "v3", decision: "evolved" },
    { op: "revise", body: "v4", decision: "no_change" },
  ] as const;
  for (const [idx, step] of [5, 8, 11, 14].entries()) {
    const spec = specs[idx]!;
    let subRound = 0;
    const ctx: any = {
      model: { id: "same", maxTokens: 4096 },
      modelRegistry: {
        streamSimple: (_m: any, input: any) => {
          subRound += 1;
          if (subRound === 2 && idx === 3) {
            const toolResults = input.messages.filter((m: any) => m.role === "toolResult" && m.toolName === "reflect_component");
            blockedReply = textOf(toolResults.at(-1)?.content ?? []);
          }
          return { result: async () => ({
            role: "assistant", stopReason: "toolUse", usage: { input: 20, output: 10, totalTokens: 30 },
            content: subRound === 1
              ? [{ type: "toolCall", id: `p${idx}`, name: "reflect_component", arguments: {
                  op: spec.op, kind: "prompt", layer: "L5", scope: "game", name: "pace", body: spec.body } }]
              : [{ type: "toolCall", id: `pf${idx}`, name: "finish_evolution", arguments: { decision: spec.decision, note: `audit ${idx + 1}` } }],
          }) };
        },
      },
    };
    game.state = "GAME_OVER";
    game.step = step;
    game.actions_used = step;
    python.next = batch({ executed: 1, actions: ["UP"], game_over: true, steps: [{
      step, action: "UP", tries: 0, same: false, last_try: 0, new: false, level: 1, changed: true, death: true, level_up: false,
      source: null, fatal: false, claims_failed: [], claims_held: [], predict_off: null, same_death: false, changed_cells: 1,
    }] });
    handlers.turn_start();
    await call();
    await handlers.before_agent_start({}, ctx);
  }
  assert.match(blockedReply, /already revised 2x on this level; stop rewriting prose/);
});

test("calling a published bound tool records bound_invocation once without duplicate lib_invocation", async () => {
  const isoRoot = mkdtempSync(join(tmpdir(), "layered-bound-dedup-"));
  const { handlers: h2, game: g2, python: p2, rows: r2, tools: t2 } = setup({
    root: isoRoot, harnessProfile: true, evolution: true, noImage: true, stuckAfter: 16,
  });
  let round = 0;
  const evoCtx: any = {
    model: { id: "same", maxTokens: 4096 },
    modelRegistry: {
      streamSimple: () => {
        round += 1;
        return { result: async () => ({
          role: "assistant", stopReason: "toolUse", usage: { input: 20, output: 10, totalTokens: 30 },
          content: round === 1
            ? [{ type: "toolCall", id: "t1", name: "python_inspect", arguments: { code: "@tool\ndef check_grid():\n    return {'ok': True}" } }]
            : [{ type: "toolCall", id: "t2", name: "finish_evolution", arguments: { decision: "evolved", note: "published" } }],
        }) };
      },
    },
  };
  mkdirSync(join(isoRoot, "work", "lib"), { recursive: true });
  writeFileSync(join(isoRoot, "work", "lib", "check_grid.py"), "def check_grid():\n    return {'ok': True}\n", "utf8");
  p2.run = async (code: string) => {
    p2.runs += 1;
    const calledCheck = code.includes("check_grid");
    return { text: "{'ok': True}", truncated: false, acted: null, usedLibs: calledCheck ? ["check_grid"] : [], decoratedTools: ["check_grid"], images: [], metrics: {} };
  };
  await h2.before_agent_start({});
  g2.state = "GAME_OVER";
  g2.step = 5;
  p2.next = batch({ executed: 1, actions: ["UP"], game_over: true, steps: [{
    step: 5, action: "UP", tries: 0, same: false, last_try: 0, new: false, level: 1, changed: true, death: true, level_up: false,
    source: null, fatal: false, claims_failed: [], claims_held: [], predict_off: null, same_death: false, changed_cells: 1,
  }] });
  await t2.python.execute("id1", { code: "submit_actions('UP')" }, undefined, undefined, {});
  p2.next = null;
  await h2.before_agent_start({}, evoCtx);
  assert.ok(t2.check_grid, "check_grid bound tool should be registered");

  await t2.check_grid.execute("b1", {}, undefined);
  assert.equal(r2("bound_invocation").length, 1);
  assert.equal(r2("lib_invocation").length, 0);

  await t2.python.execute("p1", { code: "check_grid()" }, undefined, undefined, {});
  assert.equal(r2("bound_invocation").length, 1);
  assert.equal(r2("lib_invocation").length, 1);
});

test("foldAfter: 0 with recoverableFold disabled preserves pre-action python observations for KV cache", () => {
  const { handlers, rows, root } = setup({ harnessProfile: true, foldAfter: 0, noImage: true });
  const observeText = "OBSERVATION_DETAIL_" + "a".repeat(300);
  const messages = [
    { role: "user", content: [{ type: "text", text: "turn 1" }] },
    { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "python", arguments: { code: "print(1)" } }] },
    { role: "toolResult", toolCallId: "c1", toolName: "python", content: [{ type: "text", text: observeText }] },
    { role: "assistant", content: [{ type: "toolCall", id: "c2", name: "python", arguments: { code: "submit_actions('UP')" } }] },
    { role: "toolResult", toolCallId: "c2", toolName: "python", content: [{ type: "text", text: "[env] executed 1 (UP)" }] },
  ];
  const out = handlers.context({ messages }, { model: { contextWindow: 128000 } });
  const joined = out.messages.map((m: any) => textOf(m.content)).join("\n");
  assert.match(joined, /OBSERVATION_DETAIL_aaa/);
  assert.equal(existsSync(join(root, "harness", "layered.jsonl")) ? rows("fold").length : 0, 0);
});

test("calibrated context overflow protection triggers earlier eviction/compaction and clamps max_tokens", async () => {
  const { handlers, rows } = setup({
    harnessProfile: true, foldAfter: 0, noImage: true,
    outputTokens: 4096, contextCap: 24000, contextTarget: 12000, compactMargin: 8000,
  });
  const modelCtx = { model: { api: "openai-completions", contextWindow: 30000, maxTokens: 8192 } };
  const user = (text: string) => ({ role: "user", content: [{ type: "text", text }] });
  const stateMsg = (text: string) => ({ role: "custom", customType: STATE_TYPE, content: [{ type: "text", text }] });

  // Sample 1 (<4000 est): establishes calibratedOverhead (~2000)
  handlers.context({ messages: [user("x".repeat(4000)), stateMsg("cur")] }, modelCtx);
  handlers.before_provider_request({ payload: {} }, modelCtx);
  await handlers.message_end({
    type: "message_end",
    message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "ok" }],
      usage: { input: 2000, cacheRead: 1000, cacheWrite: 0, output: 10, totalTokens: 3010 } },
  });

  // Sample 2 (>=4000 est): ~5000 est vs 11000 reported -> calibratedRatio ~ 1.8
  handlers.context({ messages: [user("y".repeat(16000)), user("z".repeat(4000)), stateMsg("cur")] }, modelCtx);
  handlers.before_provider_request({ payload: {} }, modelCtx);
  await handlers.message_end({
    type: "message_end",
    message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "ok" }],
      usage: { input: 9000, cacheRead: 2000, cacheWrite: 0, output: 10, totalTokens: 11010 } },
  });

  // Now ~12,500 uncalibrated estimate fits raw contextCap (24,000),
  // but calibrated estimate (~24,500) exceeds effectiveCap and hardTarget (22,000), triggering evict/compact
  const heavy = [user("a".repeat(20000)), user("b".repeat(20000)), user("c".repeat(10000)), stateMsg("cur")];
  handlers.context({ messages: heavy }, modelCtx);
  assert.ok(rows("evict").length + rows("compact").length >= 1, "expected calibrated evict or compact");

  // Single indivisible latest state block cannot be evicted/compacted away, so before_provider_request clamps max_tokens
  handlers.context({ messages: [stateMsg("m".repeat(100000))] }, modelCtx);
  const adapted = handlers.before_provider_request({ payload: {} }, modelCtx);
  assert.ok(adapted.max_tokens < 4096 && adapted.max_tokens >= 512, `expected clamped max_tokens < 4096, got ${adapted.max_tokens}`);
});

test("minimalBasePrompt includes Scientific solving loop and model.py guidance without legacy Working method", async () => {
  const { handlers } = setup({ harnessProfile: true, minimalBasePrompt: true, evolution: true, noImage: true });
  const opened = await handlers.before_agent_start({});
  assert.match(opened.systemPrompt, /## Scientific solving loop/);
  assert.match(opened.systemPrompt, /work\/model\.py/);
  assert.doesNotMatch(opened.systemPrompt, /## Working method|small probe batches/);
});

test("boundary evolution can publish work/model.py, surface Epistemic status, and roll back invalid model.py", async () => {
  const root = mkdtempSync(join(tmpdir(), "evo-model-"));
  const { handlers, game, python, rows, call } = setup({ root, harnessProfile: true, evolution: true, noImage: true, stuckAfter: 16 });
  let currentModel: any = null;
  python.capabilitySnapshot = () => ({ claims: {}, model: currentModel });
  python.syncMemoryChecks = async () => ({});
  let dossierText = "";
  let round = 0;
  let scenario: "invalid" | "valid" = "invalid";
  const origRun = python.run.bind(python);
  python.run = async (code: string) => {
    if (code.includes("write_bad_model")) {
      mkdirSync(join(root, "work"), { recursive: true });
      writeFileSync(join(root, "work", "model.py"), "def helper():\n    return 1\n", "utf8");
      currentModel = { funcs: [], tested: 0, correct: 0, by_level: {} };
      return { text: "wrote bad model", truncated: false, acted: null, images: [], metrics: {} };
    }
    if (code.includes("write_good_model")) {
      mkdirSync(join(root, "work"), { recursive: true });
      writeFileSync(join(root, "work", "model.py"), "def predict(frame, action):\n    return frame.grid\n", "utf8");
      currentModel = { funcs: ["predict"], tested: 6, correct: 5, by_level: { "1": { tested: 6, correct: 5 } }, last_fail: { step: 2, action: "UP", off: 2, level: 1 } };
      return { text: "loaded model.py (predict); back-test on 6 transitions: 5 accurate", truncated: false, acted: null, images: [], metrics: {} };
    }
    return origRun(code, undefined, undefined);
  };
  const evoCtx: any = {
    model: { id: "same", maxTokens: 4096 },
    modelRegistry: {
      streamSimple: (_m: any, input: any) => {
        round += 1;
        if (round === 1) dossierText = input.messages[0].content[0].text;
        return { result: async () => ({
          role: "assistant", stopReason: "toolUse", usage: { input: 20, output: 10, totalTokens: 30 },
          content: scenario === "invalid"
            ? (round === 1
                ? [{ type: "toolCall", id: "m1", name: "python_inspect", arguments: { code: "# write_bad_model" } }]
                : [{ type: "toolCall", id: "m2", name: "finish_evolution", arguments: { decision: "no_change", note: "rolled back" } }])
            : (round === 1
                ? [{ type: "toolCall", id: "m3", name: "python_inspect", arguments: { code: "# write_good_model" } }]
                : [{ type: "toolCall", id: "m4", name: "finish_evolution", arguments: { decision: "evolved", note: "published model" } }]),
        }) };
      },
    },
  };

  await handlers.before_agent_start({});
  game.state = "GAME_OVER";
  game.step = 4;
  python.next = batch({ executed: 1, actions: ["UP"], game_over: true });
  handlers.turn_start();
  await call();
  python.next = null;
  await handlers.before_agent_start({}, evoCtx);
  assert.match(dossierText, /- Epistemic status \(L1\): world_model=none;/);
  assert.equal(existsSync(join(root, "work", "model.py")), false, "invalid model.py must be rolled back");
  assert.equal(rows("model_published").length, 0);

  scenario = "valid";
  round = 0;
  game.state = "NOT_FINISHED";
  game.step = 8;
  game.stale_steps = 16;
  game.actions_used = 16;
  python.next = batch({ executed: 4, actions: ["UP", "UP", "UP", "UP"] });
  handlers.turn_start();
  await call();
  python.next = null;
  const started = await handlers.before_agent_start({}, evoCtx);
  assert.equal(existsSync(join(root, "work", "model.py")), true);
  assert.equal(rows("model_published").length, 1);
  assert.match(started.message.content[0].text, /EVOLUTION \(.*\): evolved \[model\/world_model \(5\/6\)\]/);

  const ctxOut = handlers.context({ messages: [{ role: "user", content: [{ type: "text", text: "state" }] }] }, { model: { contextWindow: 102400 } });
  const panel = textOf(ctxOut.messages[0].content).split("## ACTIVE HARNESS").at(-1)!;
  assert.match(panel, /MODEL work\/model\.py \(predict\): backtest 5\/6 \(L1: 5\/6\)/);
  assert.doesNotMatch(panel, /\[NEW\]/);
});

test("strategy_readiness triggers once per level after >=6 informative transitions without working model or L3/L4 tool, and skips when covered", async () => {
  const root = mkdtempSync(join(tmpdir(), "strategy-readiness-"));
  const { handlers, game, python, rows, call } = setup({ root, harnessProfile: true, evolution: true, noImage: true, stuckAfter: 16 });
  let currentModel: any = null;
  python.capabilitySnapshot = () => ({ claims: {}, model: currentModel });
  let calls = 0;
  const ctx: any = {
    model: { id: "same", maxTokens: 4096 },
    modelRegistry: {
      streamSimple: () => {
        calls += 1;
        return { result: async () => ({
          role: "assistant", stopReason: "toolUse", usage: { input: 20, output: 10, totalTokens: 30 },
          content: [{ type: "toolCall", id: `s${calls}`, name: "finish_evolution", arguments: { decision: "no_change", note: "checked" } }],
        }) };
      },
    },
  };

  await handlers.before_agent_start({});
  const origRun = python.run.bind(python);
  python.run = async (code: string, signal?: AbortSignal, opts?: unknown) => ({ ...(await origRun(code, signal, opts)), steps: python.next?.steps ?? [] });
  const makeSteps = (n: number, level = 1) => Array.from({ length: n }, (_, i) => ({
    step: game.step + i + 1, action: "UP", tries: 0, same: false, last_try: null, new: true, level,
    changed: true, death: false, level_up: false, source: null, fatal: false, claims_failed: [], claims_held: [],
    predict_off: null, same_death: false,
  }));

  game.step = 6;
  game.actions_used = 6;
  python.next = batch({ executed: 6, actions: Array(6).fill("UP"), steps: makeSteps(6, 1) });
  handlers.turn_start();
  await call();
  await handlers.before_agent_start({}, ctx);
  assert.equal(rows("evolution_round").filter((r: any) => r.boundary === "strategy_readiness").length, 1);

  // Additional informative transitions on the same level must NOT re-trigger strategy_readiness
  game.step = 12;
  game.actions_used = 12;
  python.next = batch({ executed: 6, actions: Array(6).fill("DOWN"), steps: makeSteps(6, 1) });
  handlers.turn_start();
  await call();
  await handlers.before_agent_start({}, ctx);
  assert.equal(rows("evolution_round").filter((r: any) => r.boundary === "strategy_readiness").length, 1);

  // Level transition with a working >=70% world model must NOT trigger strategy_readiness on level 2
  currentModel = { funcs: ["predict"], tested: 10, correct: 8, by_level: { "2": { tested: 4, correct: 4 } } };
  game.level = 2;
  game.step = 13;
  python.next = batch({ executed: 1, actions: ["UP"], level_changed: true, steps: [{
    step: 13, action: "UP", tries: 0, same: false, last_try: null, new: true, level: 1,
    changed: true, death: false, level_up: true, source: null, fatal: false, claims_failed: [], claims_held: [],
    predict_off: null, same_death: false,
  }] });
  handlers.turn_start();
  await call();
  await handlers.before_agent_start({}, ctx);

  game.step = 20;
  game.actions_used = 20;
  python.next = batch({ executed: 7, actions: Array(7).fill("UP"), steps: makeSteps(7, 2) });
  handlers.turn_start();
  await call();
  await handlers.before_agent_start({}, ctx);
  assert.equal(rows("evolution_round").filter((r: any) => r.boundary === "strategy_readiness").length, 1);

  // If model degrades/breaks on level 3, strategy_readiness re-arms for level 3
  currentModel = { funcs: ["predict"], tested: 10, correct: 3, by_level: { "3": { tested: 4, correct: 0 } } };
  game.level = 3;
  game.step = 21;
  python.next = batch({ executed: 1, actions: ["UP"], level_changed: true, steps: [{
    step: 21, action: "UP", tries: 0, same: false, last_try: null, new: true, level: 2,
    changed: true, death: false, level_up: true, source: null, fatal: false, claims_failed: [], claims_held: [],
    predict_off: null, same_death: false,
  }] });
  handlers.turn_start();
  await call();
  await handlers.before_agent_start({}, ctx);

  game.step = 28;
  game.actions_used = 28;
  python.next = batch({ executed: 7, actions: Array(7).fill("UP"), steps: makeSteps(7, 3) });
  handlers.turn_start();
  await call();
  await handlers.before_agent_start({}, ctx);
  assert.equal(rows("evolution_round").filter((r: any) => r.boundary === "strategy_readiness").length, 2);
});

test("orchestration 6th carrier drives REFRAME consult promotion, mismatch tool demotion, live_injected, and in-round model refinement", async () => {
  const root = mkdtempSync(join(tmpdir(), "orch-6th-carrier-"));
  const store = new LayeredComponents(join(root, "harness", "components"));
  store.reflect("define", "tool", "noisy_guard", "# when: always\ndef noisy_guard():\n  return {}", "noisy_guard()", undefined, undefined, { layer: "L4", scope: "game" });
  store.reflect("define", "tool", "goal_scorer", "# when: always\ndef goal_scorer():\n  return {}", "goal_scorer()", undefined, undefined, { layer: "L4", scope: "game" });
  const { handlers, game, python, rows, call } = setup({ root, harnessProfile: true, evolution: true, noImage: true, stuckAfter: 16 });

  let currentModel: any = null;
  python.capabilitySnapshot = () => ({ claims: {}, model: currentModel });
  let round = 0;
  let dossierText = "";
  const origRun = python.run.bind(python);
  python.run = async (code: string) => {
    if (code.includes("v1_model")) {
      mkdirSync(join(root, "work"), { recursive: true });
      writeFileSync(join(root, "work", "model.py"), "def predict(frame, action):\n    return frame.grid\n", "utf8");
      currentModel = { funcs: ["predict"], tested: 9, correct: 1, by_level: { "1": { tested: 9, correct: 1 } } };
      return { text: "v1 1/9", truncated: false, acted: null, images: [], metrics: {} };
    }
    if (code.includes("v2_model")) {
      mkdirSync(join(root, "work"), { recursive: true });
      writeFileSync(join(root, "work", "model.py"), "def predict(frame, action):\n    return {(0, 0): 1}\n", "utf8");
      currentModel = { funcs: ["predict"], tested: 9, correct: 5, by_level: { "1": { tested: 9, correct: 5 } } };
      return { text: "v2 5/9", truncated: false, acted: null, images: [], metrics: {} };
    }
    return { ...(await origRun(code, undefined, { parentReadonlyTools: false, publishTools: false })), steps: python.next?.steps ?? [] };
  };

  const ctx: any = {
    model: { id: "same", maxTokens: 4096 },
    modelRegistry: {
      streamSimple: (_m: any, input: any) => {
        round += 1;
        if (round === 1) dossierText = input.messages[0].content[0].text;
        const calls = round === 1
          ? [{ type: "toolCall", id: "o1", name: "reflect_component", arguments: {
              op: "add", kind: "orchestration", layer: "L5", scope: "game", name: "policy",
              body: "mode: EXPLORE\nhandoff: read skill -> probe\nbatch_hint: 1-2 steps\nreframe_after_deaths: 2" } }]
          : [{ type: "toolCall", id: "o2", name: "finish_evolution", arguments: { decision: "evolved", note: "added orchestration" } }];
        return { result: async () => ({ role: "assistant", stopReason: "toolUse", usage: { input: 20, output: 10, totalTokens: 30 }, content: calls }) };
      },
    },
  };

  await handlers.before_agent_start({});
  // Trigger 2 deaths + a repeat_mismatch on noisy_guard
  const deathSteps = [
    { step: 1, action: "UP", tries: 0, same: false, last_try: null, new: false, level: 1, changed: true, death: true, level_up: false, source: null, fatal: false, claims_failed: [], claims_held: [], predict_off: null, same_death: false, branch_handoff: { tool: "noisy_guard", suggested: "DOWN", actual: "UP", comparable: true, aligned: false, repeat_mismatch: true } },
    { step: 2, action: "UP", tries: 1, same: true, last_try: 1, new: false, level: 1, changed: true, death: true, level_up: false, source: null, fatal: false, claims_failed: [], claims_held: [], predict_off: null, same_death: 1 },
  ];
  game.state = "GAME_OVER";
  game.step = 2;
  python.next = batch({ executed: 2, actions: ["UP", "UP"], game_over: true, steps: deathSteps });
  handlers.turn_start();
  await call();
  python.next = null;
  await handlers.before_agent_start({}, ctx);

  assert.match(dossierText, /- Strategy & orchestration \(L1\): mode=REFRAME/);
  assert.match(dossierText, /orchestration=0\/1/);
  assert.equal(new LayeredComponents(join(root, "harness", "components")).current("orchestration", "policy")?.version, 1);

  const panel = textOf(handlers.context({ messages: [{ role: "user", content: [{ type: "text", text: "state" }] }] }, { model: { contextWindow: 102400 } }).messages[0].content);
  assert.match(panel, /ORCHESTRATION \[EXPLORE\] \(policy v1\): read skill -> probe \| batch: 1-2 steps/);
  assert.ok(rows("live_injected").some((r: any) => r.component_kind === "orchestration" && r.name === "policy"));

  // Simulate 2 more deaths after orchestration update -> REFRAME promotes reframer & demotes noisy_guard
  game.step = 4;
  python.next = batch({ executed: 2, actions: ["UP", "UP"], game_over: true, steps: [
    { ...deathSteps[0], step: 3, branch_handoff: undefined },
    { ...deathSteps[1], step: 4 },
  ] });
  handlers.turn_start();
  await call();
  const reframePanel = textOf(handlers.context({ messages: [{ role: "user", content: [{ type: "text", text: "state" }] }] }, { model: { contextWindow: 102400 } }).messages[0].content);
  assert.match(reframePanel, /ORCHESTRATION \[REFRAME\] \(policy v1\)/);
  assert.match(reframePanel, /SUBAGENTS \(consult\): reframer:/);
  assert.match(reframePanel, /TOOL noisy_guard\(\) v1 \[repeat_mismatch=1\]/);
  assert.ok(reframePanel.indexOf("TOOL goal_scorer") < reframePanel.indexOf("TOOL noisy_guard"));

  // In-round refinement of work/model.py (Round 1 write v1 -> Round 2 refine v2) must succeed without rollback
  round = 0;
  const refineCtx: any = {
    model: { id: "same", maxTokens: 4096 },
    modelRegistry: {
      streamSimple: () => {
        round += 1;
        const calls = round === 1
          ? [{ type: "toolCall", id: "r1", name: "python_inspect", arguments: { code: "# v1_model" } }]
          : round === 2
            ? [{ type: "toolCall", id: "r2", name: "python_inspect", arguments: { code: "# v2_model" } }]
            : [{ type: "toolCall", id: "r3", name: "finish_evolution", arguments: { decision: "evolved", note: "refined model" } }];
        return { result: async () => ({ role: "assistant", stopReason: "toolUse", usage: { input: 20, output: 10, totalTokens: 30 }, content: calls }) };
      },
    },
  };
  game.level = 2;
  game.state = "NOT_FINISHED";
  game.step = 16;
  game.stale_steps = 16;
  game.actions_used = 16;
  python.next = batch({ executed: 6, actions: Array(6).fill("DOWN"), level_changed: false, steps: Array.from({ length: 6 }, (_, i) => ({
    step: 11 + i, action: "DOWN", tries: 0, same: false, last_try: null, new: true, level: 2, changed: true, death: false, level_up: false,
    source: null, fatal: false, claims_failed: [], claims_held: [], predict_off: null, same_death: false,
  })) });
  handlers.turn_start();
  await call();
  python.next = null;
  const res = await handlers.before_agent_start({}, refineCtx);
  assert.match(res.message.content[0].text, /EVOLUTION \((?:stall|stuck|strategy_readiness)\): evolved \[model\/world_model \(5\/9\)\]/);
  assert.match(readFileSync(join(root, "work", "model.py"), "utf8"), /return \{\(0, 0\): 1\}/);
});

test("world model is optional: strategy card skips strategy_readiness, prior-level model does not mask current level, and live accuracy is surfaced", async () => {
  const root = mkdtempSync(join(tmpdir(), "opt-world-model-"));
  const store = new LayeredComponents(join(root, "harness", "components"));
  store.reflect("add", "memory", "level_strategy", "Goal: solve L1\nStrategy: probe\nNext: step UP", undefined, undefined, undefined, { layer: "L4", scope: "level", when: "always" });
  const { handlers, game, python, rows, call } = setup({ root, harnessProfile: true, evolution: true, noImage: true, stuckAfter: 20 });

  let modelSnap: any = null;
  python.capabilitySnapshot = () => ({ claims: {}, model: modelSnap });
  let dossierText = "";
  const ctx: any = {
    model: { id: "same", maxTokens: 4096 },
    modelRegistry: {
      streamSimple: (_m: any, input: any) => {
        dossierText = input.messages[0].content[0].text;
        return {
          result: async () => ({
            role: "assistant",
            stopReason: "toolUse",
            usage: { input: 20, output: 10, totalTokens: 30 },
            content: [{ type: "toolCall", id: "f1", name: "finish_evolution", arguments: { decision: "no_change", note: "checked" } }],
          }),
        };
      },
    },
  };

  await handlers.before_agent_start({});
  const origRun = python.run.bind(python);
  python.run = async (code: string, signal?: AbortSignal, opts?: unknown) => ({ ...(await origRun(code, signal, opts)), steps: python.next?.steps ?? [] });
  game.step = 6;
  game.actions_used = 6;
  python.next = batch({
    executed: 6,
    actions: Array(6).fill("UP"),
    steps: Array.from({ length: 6 }, (_, i) => ({
      step: i + 1, action: "UP", tries: 0, same: false, last_try: null, new: true, level: 1, changed: true,
      death: false, level_up: false, source: null, fatal: false, claims_failed: [], claims_held: [], predict_off: null, same_death: false,
    })),
  });
  handlers.turn_start();
  await call();
  python.next = null;
  await handlers.before_agent_start({}, ctx);
  assert.equal(rows("evolution_round").filter((r: any) => r.boundary === "strategy_readiness").length, 0);

  // Transition to L2 (archives level-scoped L1 strategy card) with L1 model 6/6 working, L2 live failing (0/3) -> strategy_readiness fires on L2
  modelSnap = {
    funcs: ["predict"],
    tested: 9,
    correct: 6,
    by_level: { "1": { tested: 6, correct: 6 }, "2": { tested: 3, correct: 0 } },
    live: { "2": { tested: 3, correct: 0 } },
  };
  game.level = 2;
  game.step = 7;
  game.actions_used = 7;
  python.next = batch({
    executed: 1,
    actions: ["UP"],
    level_changed: true,
    steps: [{
      step: 7, action: "UP", tries: 0, same: false, last_try: null, new: true, level: 1, changed: true,
      death: false, level_up: true, source: null, fatal: false, claims_failed: [], claims_held: [], predict_off: null, same_death: false,
    }],
  });
  handlers.turn_start();
  await call();
  python.next = null;
  await handlers.before_agent_start({}, ctx);

  game.step = 13;
  game.actions_used = 13;
  python.next = batch({
    executed: 6,
    actions: Array(6).fill("DOWN"),
    level_changed: false,
    steps: Array.from({ length: 6 }, (_, i) => ({
      step: 8 + i, action: "DOWN", tries: 0, same: false, last_try: null, new: true, level: 2, changed: true,
      death: false, level_up: false, source: null, fatal: false, claims_failed: [], claims_held: [], predict_off: null, same_death: false,
    })),
  });
  handlers.turn_start();
  await call();
  python.next = null;
  await handlers.before_agent_start({}, ctx);
  assert.equal(rows("evolution_round").filter((r: any) => r.boundary === "strategy_readiness" && r.level === 2).length, 1);
  assert.match(dossierText, /Epistemic status \(L2\): world_model=predict backtest=6\/9 \(L2:0\/3\) L2_live=0\/3/);

  const panel = textOf(handlers.context({ messages: [{ role: "user", content: [{ type: "text", text: "state" }] }] }, { model: { contextWindow: 102400 } }).messages[0].content);
  assert.match(panel, /MODEL work\/model\.py \(predict\): backtest 6\/9 \(L2: 0\/3\) \[L2 live: 0\/3\]/);
});

test("pure observation accumulates across turns until a real action settles the cycle", async () => {
  const { handlers, rows, call, python } = setup({ maxObserveCallsPerTurn: 2, observeLimitPerCycle: 3 });
  await handlers.before_agent_start({});
  handlers.turn_start();
  assert.match((await call()).content[0].text, /cycle 1\/3/);
  await call();
  const settled = await handlers.agent_before_settle(settle);
  assert.equal(settled.continue, true);
  handlers.turn_start();
  const limited = await call();
  assert.equal(limited.terminate, undefined);
  assert.equal(limited.details.observe_limit, true);
  assert.match(limited.content[0].text, /\[observe 1\/2; cycle 3\/3/);
  const event = rows("observe_limit").at(-1);
  assert.equal(event.cycle_observation_calls, 3);
  assert.equal(event.cycle_limit, 3);
  assert.equal(event.cycle_python_calls, 3);
  await handlers.agent_before_settle(settle);
  handlers.turn_start();
  python.next = batch({ executed: 1, actions: ["UP"] });
  await call();
  python.next = null;
  await handlers.before_agent_start({});
  handlers.turn_start();
  const nextCycleCall = await call();
  assert.match(nextCycleCall.content[0].text, /\[observe 1\/2; cycle 1\/3: no action taken/);
  assert.equal(nextCycleCall.terminate, undefined);
  const nextCycleSettle = await handlers.agent_before_settle(settle);
  assert.equal(nextCycleSettle.continue, true);
  handlers.turn_start();
  assert.match((await call()).content[0].text, /cycle 2\/3/);
});


test("monotonic folding remains stable across repeated projections", async () => {
  const root = mkdtempSync(join(tmpdir(), "foldband-"));
  const store = new LayeredComponents(join(root, "harness", "components"));
  store.reflect("add", "memory", "m", "Confirmed: x", "", undefined, undefined, { layer: "L3", scope: "level" });
  const { handlers, rows } = setup({ root, harnessProfile: true, foldAfter: 2, foldBand: 15, monotonicFold: true, foldPreAction: true, contextCap: 1e9, contextTarget: 1e9 });
  await handlers.before_agent_start({});
  const blocks = (n: number) => Array.from({ length: n }, (_, i) => [
    { role: "user", content: [{ type: "text", text: `u${i}` }] },
    { role: "assistant", content: [{ type: "toolCall", id: `c${i}`, name: "python", arguments: {} }] },
    { role: "toolResult", toolCallId: `c${i}`, content: [{ type: "text", text: i === 2 ? "pure observation" : `noise ${i}\n[env] executed 1` }] },
  ]).flat();
  const model = { contextWindow: 128000 };
  const first = handlers.context({ messages: blocks(4) }, { model }).messages;
  assert.match(textOf(first[2].content), /\[folded \d+ chars\]/);
  assert.match(textOf(first[8].content), /\[folded pre-action observe:/);
  assert.equal(rows("fold").length, 1);
  const retry = handlers.context({ messages: blocks(4) }, { model }).messages;
  assert.deepEqual(retry, first);
  const next = handlers.context({ messages: [...blocks(4), { role: "user", content: "" }] }, { model }).messages;
  assert.deepEqual(next.slice(0, -2), first.slice(0, -1));
  assert.equal(rows("fold").length, 1);
  const advanced = handlers.context({ messages: blocks(6) }, { model }).messages;
  assert.deepEqual(advanced[2], first[2]);
  assert.deepEqual(advanced[8], first[8]);
  assert.match(textOf(advanced[11].content), /\[folded \d+ chars\]/);
  assert.equal(rows("fold").length, 2);
});


test("rejected action does not reset the observation cycle", async () => {
  const { handlers, call, python } = setup({ maxObserveCallsPerTurn: 4, observeLimitPerCycle: 3 });
  await handlers.before_agent_start({});
  handlers.turn_start();
  await call();
  python.next = batch({ executed: 0, actions: [] });
  await call();
  python.next = null;
  await handlers.before_agent_start({});
  handlers.turn_start();
  assert.match((await call()).content[0].text, /cycle 2\/3/);
});


test("opted-in reasoning projection removes plain thinking across providers", () => {
  const messages: any[] = [];
  for (let i = 0; i < 5; i++) {
    messages.push({ role: "assistant", stopReason: "toolUse", content: [{ type: "thinking", thinking: "x".repeat(7000) }, { type: "toolCall", id: `p${i}`, name: "python" }] });
    messages.push({ role: "toolResult", toolCallId: `p${i}`, details: { acted: i === 3 ? { executed: 1 } : null }, content: [{ type: "text", text: "ok" }] });
  }
  const model = { api: "openai-completions", provider: "az", id: "qwen3.8-27b", contextWindow: 1000000 };
  const options = { contextCap: 900000, contextTarget: 800000, foldAfter: 0, compactMargin: 0 };
  const disabled = setup(options).handlers.context({ messages }, { model }).messages;
  assert.equal(disabled[0].content.length, 2);
  const enabled = setup({ ...options, reasoningProjection: true }).handlers.context({ messages }, { model }).messages;
  assert.equal(enabled[0].content.length, 1);
  assert.equal(enabled[4].content.length, 2);
  assert.equal(messages[0].content.length, 2);
  const other = setup({ ...options, reasoningProjection: true }).handlers.context({ messages }, { model: { ...model, provider: "other" } }).messages;
  assert.equal(other[0].content.length, 1);
  const encrypted = structuredClone(messages);
  encrypted[0].content[0].signature = "opaque";
  const protectedResult = setup({ ...options, reasoningProjection: true }).handlers.context({ messages: encrypted }, { model: { ...model, provider: "other" } }).messages;
  assert.equal(protectedResult[0].content.length, 2);
});


test("failed TASK cell does not publish staged decorated tools", async () => {
  const { root, handlers, python, tools } = setup({ harnessProfile: true, primeP1: true });
  mkdirSync(join(root, "work", "lib"), { recursive: true });
  writeFileSync(join(root, "work", "lib", "staged.py"), "def staged():\n    return 1\n");
  python.run = async () => ({ text: "", error: "cell failed", truncated: false, acted: null, images: [], metrics: {}, decoratedTools: ["staged"] });
  await handlers.before_agent_start({});
  await tools.python.execute("failed", { code: "x" }, undefined, undefined, {});
  const store = new LayeredComponents(join(root, "harness", "components"));
  assert.equal(store.current("tool", "staged"), undefined);
});



test("skill function references bind and remain stale after tool retirement", async () => {
  const root = mkdtempSync(join(tmpdir(), "skill-binding-"));
  const store = new LayeredComponents(join(root, "harness", "components"));
  store.reflect("define", "tool", "helper", "def helper():\n    return 1\n", "helper()", undefined, undefined, { scope: "game" });
  store.reflect("add", "skill", "method", "Call helper() to inspect the result.", "method", undefined, undefined, { scope: "game" });
  const { handlers, tools, call } = setup({ root, harnessProfile: true, primeP1: true });
  await handlers.before_agent_start({});
  assert.equal(new LayeredComponents(join(root, "harness", "components")).current("skill", "method")?._host?.binding_state, "bound");
  await tools.reflect_component.execute("retire", { op: "retire", kind: "tool", name: "helper" }, undefined, undefined, {});
  await call();
  await call();
  assert.equal(new LayeredComponents(join(root, "harness", "components")).current("skill", "method")?._host?.binding_state, "stale_ref");
  const restored: any = await tools.reflect_component.execute("restore", { op: "restore", kind: "tool", name: "helper", version: 1 }, undefined, undefined, {});
  assert.equal(restored.isError, undefined);
  const skill = new LayeredComponents(join(root, "harness", "components")).current("skill", "method");
  assert.equal(skill?._host?.binding_state, "bound");
  assert.equal(skill?._host?.refs?.[0]?.version, 3);
});


test("cross-level health check probes required-argument tools with the current frame", async () => {
  const root = mkdtempSync(join(tmpdir(), "variant-required-"));
  const store = new LayeredComponents(join(root, "harness", "components"));
  store.reflect("define", "tool", "inspect_target", "def inspect_target(target): return target", "inspect_target(target)", undefined, undefined, { scope: "game" });
  const { handlers, python, game, call, rows } = setup({ root, harnessProfile: true, evolution: false, noImage: true });
  await handlers.before_agent_start({});
  game.level = 2; game.levels_completed = 1;
  python.next = batch({ executed: 1, level_changed: true, steps: [{ step: 1, level: 1, action: "UP", level_up: true, claims_failed: [], claims_held: [] }] });
  await call();
  const probes: string[] = [];
  python.run = async (code: string) => {
    probes.push(code);
    return { text: "", acted: null, metrics: {}, images: [], toolOutputs: [{ name: "inspect_target", state_hash: "next", empty: false, value: "Frame(level=2)" }] };
  };
  await handlers.before_agent_start({});
  const latest = new LayeredComponents(join(root, "harness", "components"));
  assert.match(probes[0], /f\(current_frame\)/);
  assert.equal(latest.current("tool", "inspect_target")?.status, "active");
  assert.equal(rows("tool_health_check")[0].verdict, "pass");
});

test("cross-level health check retains probation without a tool output sample", async () => {
  const root = mkdtempSync(join(tmpdir(), "variant-no-sample-"));
  const store = new LayeredComponents(join(root, "harness", "components"));
  store.reflect("define", "tool", "inspect_target", "def inspect_target(target): return target", "inspect_target(target)", undefined, undefined, { scope: "game" });
  const { handlers, python, game, call, rows } = setup({ root, harnessProfile: true, evolution: false, noImage: true });
  await handlers.before_agent_start({});
  game.level = 2; game.levels_completed = 1;
  python.next = batch({ executed: 1, level_changed: true, steps: [{ step: 1, level: 1, action: "UP", level_up: true, claims_failed: [], claims_held: [] }] });
  await call();
  python.run = async () => ({ text: "", acted: null, metrics: {}, images: [] });
  await handlers.before_agent_start({});
  assert.equal(new LayeredComponents(join(root, "harness", "components")).current("tool", "inspect_target")?.status, "probation");
  assert.equal(rows("tool_health_check")[0].verdict, "probation_warn");
});

test("explicit LoopSpec state tool binds its version and shows its digest", async () => {
  const root = mkdtempSync(join(tmpdir(), "offload-bind-"));
  mkdirSync(join(root, "work", "lib"), { recursive: true });
  const store = new LayeredComponents(join(root, "harness", "components"));
  store.reflect("add", "orchestration", "policy", JSON.stringify({ state_tool: "state_summary" }), "policy", undefined, undefined, { scope: "game", layer: "L5" });
  const { handlers, tools, python, rows } = setup({ root, harnessProfile: true, primeP1: true, evolution: false, noImage: true });
  await handlers.before_agent_start({});
  python.run = async () => {
    writeFileSync(join(root, "work", "lib", "state_summary.py"), "# layer: L2\ndef state_summary():\n    return {'count': 1}\n");
    return { text: "", acted: null, metrics: {}, images: [], decoratedTools: ["state_summary"] };
  };
  await tools.python.execute("publish", { code: "@tool\ndef state_summary():\n    return {'count': 1}" }, undefined, undefined, {});
  assert.equal(python.harnessEnabled, true);
  const opened = await handlers.before_agent_start({});
  assert.equal(python.loopSpec?.state_tool, "state_summary");
  assert.equal(python.stateToolVersion, 1);
  assert.ok(rows("tool_published").some((row: any) => row.name === "state_summary"));
  python.run = async () => ({ text: "", acted: batch({ executed: 1, actions: ["UP"] }), metrics: {}, images: [],
    stateDigest: "STATE DIGEST (tool/state_summary v1): {'count': 1}" });
  handlers.turn_start();
  await tools.python.execute("act", { code: "submit_actions('UP')" }, undefined, undefined, {});
  const next = await handlers.before_agent_start({});
  assert.match(textOf(next.message.content), /STATE DIGEST \(tool\/state_summary v1\):/);
});

test("offload review binds only a state tool verified on two distinguishable recorded states", async () => {
  for (const trialResult of ["none", "success", "single", "invariant", "caught_error", "quoted_only"] as const) {
  const shouldTrial = trialResult === "success";
  const root = mkdtempSync(join(tmpdir(), "offload-trial-"));
  mkdirSync(join(root, "work", "lib"), { recursive: true });
  const { handlers, tools, python, rows } = setup({ root, harnessProfile: true, evolution: true, noImage: true });
  let verified = false;
  python.run = async (code: string) => {
    if (code.includes("trial_at(")) verified = true;
    if (code.includes("@tool")) {
      writeFileSync(join(root, "work", "lib", "state_summary.py"), "# layer: L2\ndef state_summary():\n    return {'count': 1}\n");
      return { text: "tool created", acted: null, metrics: {}, images: [], decoratedTools: ["state_summary"] };
    }
    return { text: verified ? trialResult === "caught_error" ? "trial failed: ValueError" : "{'count': 1}" : "ok", acted: null, metrics: {}, images: [],
      ...(verified ? { trialCalls: ["success", "invariant", "single"].includes(trialResult) ? [
        { name: "state_summary", index: 0, ok: true, value: "{'count': 1}" },
        ...trialResult === "single" ? [] : [{ name: "state_summary", index: 1, ok: true, value: trialResult === "invariant" ? "{'count': 1}" : "{'count': 2}" }],
      ] : trialResult === "caught_error" ? [{ name: "state_summary", index: 0, ok: false, error: "ValueError" }] : [] } : {}) };
  };
  let round = 0;
  const ctx: any = { model: { id: "same", maxTokens: 4096 }, modelRegistry: { streamSimple: () => ({ result: async () => ({
    role: "assistant", stopReason: "toolUse", usage: { input: 20, output: 10, totalTokens: 30 },
    content: [{ type: "toolCall", id: `step${++round}`, name: round === 1 || (round === 2 && trialResult !== "none") ? "python_inspect" : "finish_evolution",
      arguments: round === 1 ? { code: "@tool\ndef state_summary():\n    return {'count': 1}" }
        : round === 2 && trialResult !== "none" ? { code: trialResult === "quoted_only" ? "print('trial_at(0, state_summary)')" :
            trialResult === "caught_error" ? "try:\n    trial_at(0, state_summary)\nexcept ValueError as exc:\n    print(exc)" : "print(trial_at(0, state_summary))" }
          : { decision: "evolved", note: "checked" } }],
  }) }) } };
  await handlers.before_agent_start({}, ctx);
  for (let i = 0; i < 3; i++) {
    handlers.turn_start();
    await tools.python.execute("read", { code: "print(current_frame.shape)" }, undefined, undefined, {});
    await handlers.before_agent_start({}, ctx);
  }
  assert.equal(rows("evolution_round").filter((r: any) => r.boundary === "observation_offload").length, 1);
  assert.equal(verified, true, "publication attempts a protected trial even without an explicit Evolution trial");
  assert.equal(python.loopSpec?.state_tool, shouldTrial ? "state_summary" : undefined, trialResult);
  if (shouldTrial) {
    const resumed = setup({ root, harnessProfile: true, evolution: false, noImage: true });
    await resumed.handlers.before_agent_start({});
    assert.equal(resumed.python.loopSpec?.state_tool, "state_summary", "verified binding survives extension restart");
    assert.equal(resumed.python.stateToolVersion, 1);
  }
  }
});

test("repeated read-only Python scripts route one observation offload review", async () => {
  const root = mkdtempSync(join(tmpdir(), "observation-offload-"));
  const { handlers, tools, rows } = setup({ root, harnessProfile: true, evolution: true, noImage: true });
  const ctx: any = { model: { id: "same", maxTokens: 4096 }, modelRegistry: { streamSimple: () => ({ result: async () => ({
    role: "assistant", stopReason: "toolUse", usage: { input: 20, output: 10, totalTokens: 30 },
    content: [{ type: "toolCall", id: "finish", name: "finish_evolution", arguments: { decision: "no_change", note: "checked" } }],
  }) }) } };
  await handlers.before_agent_start({}, ctx);
  for (const script of ["print(current_frame.shape)", "print( current_frame.shape )", "print(current_frame.shape)"]) {
    handlers.turn_start();
    await tools.python.execute("read", { code: script }, undefined, undefined, {});
    await handlers.before_agent_start({}, ctx);
  }
  assert.equal(rows("evolution_round").filter((r: any) => r.boundary === "observation_offload").length, 1);
  await handlers.before_agent_start({}, ctx);
  assert.equal(rows("evolution_round").filter((r: any) => r.boundary === "observation_offload").length, 1);
});

test("cross-level plain memory drift waits for structural change and four unproductive steps", async () => {
  const root = mkdtempSync(join(tmpdir(), "plain-memory-drift-"));
  const store = new LayeredComponents(join(root, "harness", "components"));
  store.reflect("define", "memory", "prior", "Provisional model", "", undefined, undefined, { scope: "game" });
  const { handlers, python, game, call, rows } = setup({ root, harnessProfile: true, evolution: true, noImage: true });
  const ctx: any = { model: { id: "same", maxTokens: 4096 }, modelRegistry: { streamSimple: () => ({ result: async () => ({
    role: "assistant", stopReason: "toolUse", usage: { input: 20, output: 10, totalTokens: 30 },
    content: [{ type: "toolCall", id: "finish", name: "finish_evolution", arguments: { decision: "no_change", note: "reviewed" } }],
  }) }) } };
  await handlers.before_agent_start({});
  game.level = 2; game.levels_completed = 1; game.step = 1;
  game.frame = grid.map(row => [...row]); game.frame[0][0] = 7;
  python.next = batch({ executed: 1, level_changed: true, steps: [{ step: 1, level: 1, action: "UP", level_up: true, claims_failed: [], claims_held: [] }] });
  await call();
  python.next = null;
  await handlers.before_agent_start({}, ctx);
  assert.equal(rows("evolution_round").filter((r: any) => r.boundary === "semantic_drift").length, 0);
  game.step = 5; game.stale_steps = 4;
  python.next = batch({ executed: 4, steps: Array.from({ length: 4 }, (_, i) => ({
    step: i + 2, level: 2, action: "UP", new: false, changed: false, claims_failed: [], claims_held: [],
  })) });
  await call();
  python.next = null;
  await handlers.before_agent_start({}, ctx);
  assert.equal(rows("evolution_round").filter((r: any) => r.boundary === "semantic_drift").length, 1);
  await handlers.before_agent_start({}, ctx);
  assert.equal(rows("evolution_round").filter((r: any) => r.boundary === "semantic_drift").length, 1);
});

test("low-utility tool routes one semantic repair review", async () => {
  const root = mkdtempSync(join(tmpdir(), "low-utility-route-"));
  const store = new LayeredComponents(join(root, "harness", "components"));
  store.reflect("define", "tool", "probe", "def probe(): return 1", "probe()");
  for (let step = 1; step <= 3; step += 1)
    store.recordInvocation("tool", "probe", 1, step, { ok: true, action_producing: false });
  store.recordToolUtility("probe", 1, 3, { manualRescan: true });
  store.recordToolUtility("probe", 1, 3, { manualRescan: true });
  const { handlers, rows } = setup({ root, harnessProfile: true, evolution: true, noImage: true });
  const ctx: any = { model: { id: "same", maxTokens: 4096 }, modelRegistry: { streamSimple: (_model: any, input: any) => {
    assert.match(textOf(input.messages[0].content), /LOW_UTILITY|low.utility/i);
    return { result: async () => ({
      role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "done", name: "finish_evolution", arguments: { decision: "no_change", note: "reviewed" } }],
    }) };
  } } };
  await handlers.before_agent_start({}, ctx);
  assert.equal(rows("evolution_round").filter((row: any) => row.boundary === "semantic_drift").length, 1);
  await handlers.before_agent_start({}, ctx);
  assert.equal(rows("evolution_round").filter((row: any) => row.boundary === "semantic_drift").length, 1);
});

test("cross-level semantic suspect routes one corrective evolution review", async () => {
  const root = mkdtempSync(join(tmpdir(), "semantic-route-"));
  const store = new LayeredComponents(join(root, "harness", "components"));
  store.reflect("define", "tool", "uncertain", "def uncertain(): return None", "uncertain()", undefined, undefined, { scope: "game" });
  const { handlers, python, game, call, rows } = setup({ root, harnessProfile: true, evolution: true, noImage: true });
  await handlers.before_agent_start({});
  game.level = 2; game.levels_completed = 1; game.step = 8;
  python.next = batch({ executed: 1, level_changed: true, steps: [{ step: 8, level: 1, action: "UP", level_up: true, claims_failed: [], claims_held: [] }] });
  await call();
  python.run = async () => ({ text: "None", acted: null, metrics: {}, images: [],
    toolOutputs: [{ name: "uncertain", value: "None", empty: true, state_hash: "state-2" }] });
  const ctx: any = { model: { id: "same", maxTokens: 4096 }, modelRegistry: { streamSimple: () => ({ result: async () => ({
    role: "assistant", stopReason: "toolUse", usage: { input: 20, output: 10, totalTokens: 30 },
    content: [{ type: "toolCall", id: "finish", name: "finish_evolution", arguments: { decision: "no_change", note: "checked" } }],
  }) }) } };
  await handlers.before_agent_start({}, ctx);
  await handlers.before_agent_start({}, ctx);
  assert.equal(rows("evolution_round").filter((r: any) => r.boundary === "semantic_drift").length, 1);
  await handlers.before_agent_start({}, ctx);
  assert.equal(rows("evolution_round").filter((r: any) => r.boundary === "semantic_drift").length, 1);
});

test("cross-level health check quarantines a tool that returns an unknown result", async () => {
  const root = mkdtempSync(join(tmpdir(), "variant-unknown-"));
  const store = new LayeredComponents(join(root, "harness", "components"));
  store.reflect("define", "tool", "uncertain", "def uncertain(): return None", "uncertain()", undefined, undefined, { scope: "game" });
  const { handlers, python, game, call, rows } = setup({ root, harnessProfile: true, evolution: false, noImage: true });
  await handlers.before_agent_start({});
  game.level = 2; game.levels_completed = 1;
  python.next = batch({ executed: 1, level_changed: true, steps: [{ step: 1, level: 1, action: "UP", level_up: true, claims_failed: [], claims_held: [] }] });
  await call();
  python.run = async () => ({ text: "None", acted: null, metrics: {}, images: [],
    toolOutputs: [{ name: "uncertain", value: "None", empty: true, state_hash: "state-2" }] });
  await handlers.before_agent_start({});
  const latest = new LayeredComponents(join(root, "harness", "components"));
  assert.equal(latest.current("tool", "uncertain")?.status, "semantic_suspect");
  assert.equal(rows("tool_health_check")[0].verdict, "semantic_suspect");
});


test("failed TASK tool publication restores the previous source and version", async () => {
  const root = mkdtempSync(join(tmpdir(), "task-publish-rollback-"));
  const store = new LayeredComponents(join(root, "harness", "components"));
  const original = "def helper():\n    return 1\n";
  store.reflect("define", "tool", "helper", original, "helper()", undefined, undefined, { scope: "game" });
  mkdirSync(join(root, "work", "lib"), { recursive: true });
  writeFileSync(join(root, "work", "lib", "helper.py"), original);
  const { handlers, python, tools } = setup({ root, harnessProfile: true, primeP1: true });
  await handlers.before_agent_start({});
  python.run = async () => {
    writeFileSync(join(root, "work", "lib", "helper.py"), "def wrong():\n    return 2\n");
    return { text: "", truncated: false, acted: null, images: [], metrics: {}, decoratedTools: ["helper"] };
  };
  const result: any = await tools.python.execute("failed", { code: "@tool\ndef helper():\n    return 2" }, undefined, undefined, {});
  assert.match(result.content[0].text, /tool publish failed/);
  assert.equal(readFileSync(join(root, "work", "lib", "helper.py"), "utf8"), original);
  assert.equal(new LayeredComponents(join(root, "harness", "components")).current("tool", "helper")?.version, 1);
});


test("P1 off keeps TASK tool publication disabled in harness profile", async () => {
  const { handlers, python, tools } = setup({ harnessProfile: true, primeP1: false });
  await handlers.before_agent_start({});
  let options: any;
  python.run = async (_code: string, _signal: unknown, opts: any) => {
    options = opts;
    return { text: "", truncated: false, acted: null, images: [], metrics: {} };
  };
  await tools.python.execute("test", { code: "@tool\ndef helper():\n    return 1" }, undefined, undefined, {});
  assert.equal(options.parentReadonlyTools, true);
  assert.equal(options.publishTools, false);
});


test("P3 retains its last valid graph after restart with an invalid revision", async () => {
  const root = mkdtempSync(join(tmpdir(), "loop-fallback-"));
  const store = new LayeredComponents(join(root, "harness", "components"));
  store.reflect("add", "orchestration", "route", "{broken", "route", undefined, undefined, { scope: "game" });
  store.refreshHostMeta("orchestration", "route", { binding_state: "invalid_fallback", compiled: { phases: ["EXPLORE", "EXPLOIT"], phase: "EXPLORE", goal: "retained goal" } });
  const { handlers, python } = setup({ root, harnessProfile: true, primeP3: true });
  await handlers.before_agent_start({});
  const result = await python.harnessHandler({ op: "loop_state" });
  assert.equal(result.result.binding_state, "invalid_fallback");
  assert.equal(result.result.goal, "retained goal");
});

test("P3 binds a saved frame comparison as a completion check", async () => {
  const root = mkdtempSync(join(tmpdir(), "loop-frame-check-"));
  const store = new LayeredComponents(join(root, "harness", "components"));
  store.reflect("add", "orchestration", "route", "goal: finish\ncompletion_check: current_frame.state != 'NOT_FINISHED'", "route", undefined, undefined, { scope: "game" });
  const { handlers, python } = setup({ root, harnessProfile: true, primeP3: true });
  await handlers.before_agent_start({});
  const result = await python.harnessHandler({ op: "loop_state" });
  assert.equal(result.result.binding_state, "bound");
  assert.equal(result.result.completion_check, "current_frame.state != 'NOT_FINISHED'");
});


test("action-cycle observation threshold stays nonblocking before an action", async () => {
  const { handlers, rows, call, python } = setup({ maxObserveCallsPerTurn: 4, observeLimitPerCycle: 2 });
  await handlers.before_agent_start({});
  handlers.turn_start();
  await call();
  handlers.turn_start();
  const limit = await call();
  assert.equal(limit.details.observe_limit, true);
  assert.equal(limit.terminate, undefined);
  assert.equal(rows("segment_end").filter((row: any) => row.reason === "observe_limit").length, 0);
  python.next = batch({ executed: 1 });
  const action = await call();
  assert.equal(action.details.acted.executed, 1);
});

test("failed publication preserves an already executed action receipt", async () => {
  const root = mkdtempSync(join(tmpdir(), "task-publish-rollback-"));
  const store = new LayeredComponents(join(root, "harness", "components"));
  const original = "def helper():\n    return 1\n";
  store.reflect("define", "tool", "helper", original, "helper()", undefined, undefined, { scope: "game" });
  mkdirSync(join(root, "work", "lib"), { recursive: true });
  writeFileSync(join(root, "work", "lib", "helper.py"), original);
  const { handlers, python, tools } = setup({ root, harnessProfile: true, primeP1: true });
  await handlers.before_agent_start({});
  python.run = async () => {
    writeFileSync(join(root, "work", "lib", "helper.py"), "def wrong():\n    return 2\n");
    return { text: "", truncated: false, acted: batch({ executed: 1 }), images: [], metrics: {}, decoratedTools: ["helper"] };
  };
  const result: any = await tools.python.execute("failed", { code: "@tool\ndef helper():\n    return 2" }, undefined, undefined, {});
  assert.match(result.content[0].text, /tool publish failed/);
  assert.equal(result.details.acted.executed, 1);
  assert.equal(result.terminate, true);
  assert.equal(readFileSync(join(root, "work", "lib", "helper.py"), "utf8"), original);
  assert.equal(new LayeredComponents(join(root, "harness", "components")).current("tool", "helper")?.version, 1);
});




test("level transition disables local tools and keeps healthy game tools available", async () => {
  const root = mkdtempSync(join(tmpdir(), "tool-scope-transition-"));
  const store = new LayeredComponents(join(root, "harness", "components"));
  store.reflect("define", "tool", "local", "def local(): return 1", "local()", undefined, undefined, { scope: "level" });
  store.reflect("define", "tool", "shared", "def shared(): return 1", "shared()", undefined, undefined, { scope: "game" });
  const { handlers, python, game, call } = setup({ root, harnessProfile: true, primeP1: true, evolution: false });
  await handlers.before_agent_start({});
  assert.equal(python.toolAvailable("local"), true);
  assert.equal(python.toolAvailable("shared"), true);
  game.level = 2; game.levels_completed = 1;
  python.next = batch({ executed: 1, level_changed: true, steps: [{ step: 1, level: 1, action: "UP", level_up: true, claims_failed: [], claims_held: [] }] });
  await call();
  assert.equal(python.toolAvailable("local"), false);
  await handlers.before_agent_start({});
  assert.equal(python.toolAvailable("shared"), true);
  assert.equal(python.toolAvailable("local"), false);
});


test("restoring a tool version restores its runnable source", async () => {
  const root = mkdtempSync(join(tmpdir(), "tool-restore-source-"));
  const store = new LayeredComponents(join(root, "harness", "components"));
  const oldSource = "def helper():\n    return 1\n";
  const newSource = "def helper():\n    return 2\n";
  store.reflect("define", "tool", "helper", oldSource, "helper()", undefined, undefined, { scope: "game" });
  store.reflect("redefine", "tool", "helper", newSource, "helper()", undefined, undefined, { scope: "game" });
  mkdirSync(join(root, "work", "lib"), { recursive: true });
  writeFileSync(join(root, "work", "lib", "helper.py"), newSource);
  const { handlers, tools } = setup({ root, harnessProfile: true, primeP1: true });
  await handlers.before_agent_start({});
  const result: any = await tools.reflect_component.execute("restore", { op: "restore", kind: "tool", name: "helper", version: 1 }, undefined, undefined, {});
  assert.equal(result.isError, undefined);
  assert.equal(readFileSync(join(root, "work", "lib", "helper.py"), "utf8"), oldSource);
  assert.equal(typeof tools.helper?.execute, "function");
  const invoked: any = await tools.helper.execute("call", {}, undefined, undefined, {});
  assert.equal(invoked.isError, undefined);
  assert.equal(new LayeredComponents(join(root, "harness", "components")).stats("tool", "helper")?.total.ok, 1);
  writeFileSync(join(root, "work", "lib", "helper.py"), newSource);
  const changed: any = await tools.helper.execute("changed", {}, undefined, undefined, {});
  assert.equal(changed.isError, true);
  assert.match(changed.content[0].text, /tool source changed/);
  unlinkSync(join(root, "work", "lib", "helper.py"));
  const absent: any = await tools.helper.execute("absent", {}, undefined, undefined, {});
  assert.equal(absent.isError, true);
  assert.match(absent.content[0].text, /tool source missing/);
  writeFileSync(join(root, "work", "lib", "helper.py"), oldSource);
  const missing: any = await tools.reflect_component.execute("missing", { op: "restore", kind: "tool", name: "helper", version: 99 }, undefined, undefined, {});
  assert.equal(missing.isError, true);
  assert.equal(readFileSync(join(root, "work", "lib", "helper.py"), "utf8"), oldSource);
  assert.equal(new LayeredComponents(join(root, "harness", "components")).current("tool", "helper")?.version, 3);
});


test("a retired tool can restore an earlier active version", async () => {
  const root = mkdtempSync(join(tmpdir(), "tool-retired-restore-"));
  const store = new LayeredComponents(join(root, "harness", "components"));
  const body = "def helper():\n    return 1\n";
  store.reflect("define", "tool", "helper", body, "helper()", undefined, undefined, { scope: "game" });
  store.reflect("retire", "tool", "helper");
  mkdirSync(join(root, "work", "lib"), { recursive: true });
  writeFileSync(join(root, "work", "lib", "helper.py"), body);
  const { handlers, tools, python } = setup({ root, harnessProfile: true, primeP1: true });
  await handlers.before_agent_start({});
  assert.equal(python.toolAvailable("helper"), false);
  const result: any = await tools.reflect_component.execute("restore", { op: "restore", kind: "tool", name: "helper", version: 1 }, undefined, undefined, {});
  assert.equal(result.isError, undefined);
  assert.equal(python.toolAvailable("helper"), true);
  assert.equal(readFileSync(join(root, "work", "lib", "helper.py"), "utf8"), body);
});


test("interrupted restoration of a retired tool preserves its retired version", () => {
  const root = mkdtempSync(join(tmpdir(), "retired-tool-recovery-"));
  const lib = join(root, "work", "lib"), harness = join(root, "harness");
  mkdirSync(lib, { recursive: true });
  const store = new LayeredComponents(join(harness, "components"));
  const body = "def helper():\n    return 1\n";
  store.reflect("define", "tool", "helper", body, "helper()", undefined, undefined, { scope: "game" });
  store.reflect("retire", "tool", "helper");
  writeFileSync(join(lib, "helper.py"), body);
  writeFileSync(join(harness, "tool-publication-pending.json"), JSON.stringify({ files: {}, heads: { helper: 2 } }));
  const { python } = setup({ root, harnessProfile: true, primeP1: true });
  assert.equal(existsSync(join(lib, "helper.py")), false);
  assert.equal(python.toolAvailable("helper"), false);
  assert.equal(new LayeredComponents(join(harness, "components")).current("tool", "helper")?.version, 2);
});


test("restoring a retired tool version keeps it unavailable", async () => {
  const root = mkdtempSync(join(tmpdir(), "tool-restore-retired-"));
  const store = new LayeredComponents(join(root, "harness", "components"));
  const body = "def helper():\n    return 1\n";
  store.reflect("define", "tool", "helper", body, "helper()", undefined, undefined, { scope: "game" });
  store.reflect("retire", "tool", "helper");
  store.reflect("restore", "tool", "helper", undefined, undefined, 1);
  const { handlers, tools, python } = setup({ root, harnessProfile: true, primeP1: true });
  await handlers.before_agent_start({});
  const result: any = await tools.reflect_component.execute("restore", { op: "restore", kind: "tool", name: "helper", version: 2 }, undefined, undefined, {});
  assert.equal(result.isError, undefined);
  assert.equal(python.toolAvailable("helper"), false);
  assert.equal(tools.helper, undefined);
  assert.equal(new LayeredComponents(join(root, "harness", "components")).current("tool", "helper")?.retired, true);
});


test("a previously registered tool cannot run after retirement", async () => {
  const root = mkdtempSync(join(tmpdir(), "registered-tool-retire-"));
  const store = new LayeredComponents(join(root, "harness", "components"));
  const body = "def helper():\n    return 1\n";
  store.reflect("define", "tool", "helper", body, "helper()", undefined, undefined, { scope: "game" });
  mkdirSync(join(root, "work", "lib"), { recursive: true });
  writeFileSync(join(root, "work", "lib", "helper.py"), body);
  const { handlers, tools, python } = setup({ root, harnessProfile: true, primeP1: true });
  await handlers.before_agent_start({});
  await tools.reflect_component.execute("restore", { op: "restore", kind: "tool", name: "helper", version: 1 }, undefined, undefined, {});
  const runsBefore = python.runs;
  await tools.reflect_component.execute("retire", { op: "retire", kind: "tool", name: "helper" }, undefined, undefined, {});
  const result: any = await tools.helper.execute("call", {}, undefined, undefined, {});
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /tool unavailable/);
  assert.equal(python.runs, runsBefore);
});

test("orchestrationTs policy excluding consult blocks direct consult and host-reframer-frontier escalation", async () => {
  const root = mkdtempSync(join(tmpdir(), "ts-consult-policy-"));
  const { handlers, tools, game, python, rows, call } = setup({
    root, harnessProfile: true, orchestrationTs: true, evolution: true, noImage: true,
  });
  let reframerCalls = 0, evoRound = 0;
  const ctx: any = {
    model: { id: "same", maxTokens: 4096 },
    modelRegistry: {
      streamSimple: (_m: any, req: any) => ({
        result: async () => {
          if (String(req?.systemPrompt ?? "").includes("meta-evolution audit")) {
            evoRound++;
            return {
              role: "assistant", stopReason: "toolUse", usage: { input: 5, output: 5, totalTokens: 10 },
              content: [{
                type: "toolCall", id: `evo-${evoRound}`,
                name: evoRound === 1 ? "reflect_component" : "finish_evolution",
                arguments: evoRound === 1
                  ? { op: "add", kind: "memory", name: "stall_note", body: "initial", why: "stall" }
                  : { decision: "evolved", note: "recorded" },
              }],
            };
          }
          reframerCalls++;
          return { role: "assistant", stopReason: "stop", usage: { input: 1, output: 1, totalTokens: 2 }, content: [{ type: "text", text: "probe" }] };
        },
      }),
    },
  };
  await handlers.before_agent_start({}, ctx);
  const body = `import type {LoopEvent,LoopView,PolicyResult} from "@harness/orchestration";
export function initialState(){return {};}
export function reduce(e:LoopEvent,s:unknown,v:LoopView):PolicyResult{return {state:{},policy:{use:{tools:{nativeAllow:["python","read_component","reflect_component"]}},flow:{onSettle:"inherit"}}};}`;
  const pub = await tools.reflect_component.execute("policy", {
    op: "add", kind: "orchestration", name: "policy", format: "loop-policy-ts-v1", scope: "game", body,
  }, undefined, undefined, {});
  assert.equal(pub.isError, undefined, textOf(pub.content));
  await handlers.turn_end({}, {});

  const direct = await tools.consult.execute("direct", { name: "reframer", question: "why?" }, undefined, undefined, ctx);
  assert.equal(direct.isError, true);
  assert.match(textOf(direct.content), /excluded by active orchestration policy/);
  assert.equal(rows("consult_blocked_policy").length, 1);

  handlers.turn_start();
  game.step = 16; game.actions_used = 16; game.stale_steps = 16;
  python.next = batch({ executed: 1, actions: ["UP"], steps: [{ step: 16, level: 1, action: "UP", before_hash: "a", after_hash: "b", new: false, changed: true, claims_failed: [], claims_held: [] }] });
  await call();
  await handlers.before_agent_start({}, ctx);

  handlers.turn_start();
  game.step = 36; game.actions_used = 36; game.stale_steps = 36;
  python.next = batch({
    executed: 8,
    actions: Array(8).fill("UP"),
    steps: Array.from({ length: 8 }, (_, idx) => ({
      step: 29 + idx, level: 1, action: "UP", before_hash: "b", after_hash: "a", new: false, changed: false, claims_failed: [], claims_held: [],
    })),
  });
  await call();
  await handlers.before_agent_start({}, ctx);
  assert.ok(rows("evolution_skipped_gate").some((r: any) => r.reason === "no_progress_since_evolution"));
  assert.ok(rows("host_reframer").some((r: any) => r.reason === "policy_excluded" && r.ok === false));
  assert.equal(reframerCalls, 0);
});

test("reframer consult obeys PI_PROVIDER_MAX_REPORTED_TOKENS via budgetedChildResult", async () => {
  const prevLimit = process.env.PI_PROVIDER_MAX_REPORTED_TOKENS;
  const prevRoot = process.env.PI_PROVIDER_TOKEN_BUDGET_ROOT;
  try {
    const root = mkdtempSync(join(tmpdir(), "ts-consult-budget-"));
    const { handlers, tools } = setup({ root, harnessProfile: true, orchestrationTs: true, noImage: true });
    await handlers.before_agent_start({});
    let streamCalls = 0;
    const ctx: any = {
      model: { id: "same", maxTokens: 128 },
      modelRegistry: {
        streamSimple: () => {
          streamCalls++;
          return {
            result: async () => ({
              role: "assistant", stopReason: "stop", usage: { input: 20, output: 10, totalTokens: 30 },
              content: [{ type: "text", text: "Try action DOWN." }],
            }),
          };
        },
      },
    };

    process.env.PI_PROVIDER_TOKEN_BUDGET_ROOT = root;
    process.env.PI_PROVIDER_MAX_REPORTED_TOKENS = "100000";
    const okRes = await tools.consult.execute("host-reframer-frontier", { name: "reframer", question: "probe" }, undefined, undefined, ctx);
    assert.equal(okRes.isError, undefined, textOf(okRes.content));
    assert.equal(streamCalls, 1);
    assert.equal(existsSync(join(root, "provider-token-budget.jsonl")), true);

    process.env.PI_PROVIDER_MAX_REPORTED_TOKENS = "10";
    const failRes = await tools.consult.execute("host-reframer-frontier", { name: "reframer", question: "probe2" }, undefined, undefined, ctx);
    assert.equal(failRes.isError, true);
    assert.equal(streamCalls, 1);
  } finally {
    if (prevLimit === undefined) delete process.env.PI_PROVIDER_MAX_REPORTED_TOKENS;
    else process.env.PI_PROVIDER_MAX_REPORTED_TOKENS = prevLimit;
    if (prevRoot === undefined) delete process.env.PI_PROVIDER_TOKEN_BUDGET_ROOT;
    else process.env.PI_PROVIDER_TOKEN_BUDGET_ROOT = prevRoot;
  }
});

test("redefining a # role: preflight @tool invalidates an active L5 policy pinning its prior version", async () => {
  const root = mkdtempSync(join(tmpdir(), "ts-preflight-inval-"));
  const { handlers, tools, python, rows, call } = setup({
    root, harnessProfile: true, orchestrationTs: true, primeP1: true, evolution: false,
  });
  let guardSource = "def guard_up(frame, action):\n    # role: preflight\n    return {'allow': True}\n";
  python.run = async () => {
    mkdirSync(join(root, "work", "lib"), { recursive: true });
    writeFileSync(join(root, "work", "lib", "guard_up.py"), guardSource);
    python.runs += 1;
    return {
      text: "ok", truncated: false, acted: null, images: [], metrics: {},
      decoratedTools: ["guard_up"],
      trialCalls: [{ name: "guard_up", index: 0, ok: true, output: { allow: true } }],
    };
  };
  await handlers.before_agent_start({});
  handlers.turn_start();
  await call();
  const body = `import type {PolicyResult} from "@harness/orchestration";
export function initialState(){return {};}
export function reduce():PolicyResult{return {state:{},policy:{use:{tools:{componentAllow:["guard_up"]}},flow:{onSettle:"inherit"}}};}`;
  const pub = await tools.reflect_component.execute("policy", {
    op: "add", kind: "orchestration", name: "policy", format: "loop-policy-ts-v1", scope: "game", body,
  }, undefined, undefined, {});
  assert.equal(pub.isError, undefined, textOf(pub.content));
  await handlers.turn_end({}, {});
  assert.equal(rows("orchestration_applied").length, 1);

  guardSource = "def guard_up(frame, action):\n    # role: preflight\n    return {'allow': action['action'] != 'UP'}\n";
  handlers.turn_start();
  await call();
  assert.ok(rows("orchestration_invalidated").some((r: any) => r.ref === "tool/guard_up"));
});

test("graph friction remains disabled unless explicitly enabled", () => {
  const prior = process.env.ARC_LAYERED_GRAPH_FRICTION;
  try {
    delete process.env.ARC_LAYERED_GRAPH_FRICTION;
    assert.equal(arcEnvAdapter.policy().deterministicGraphFriction, false);
    process.env.ARC_LAYERED_GRAPH_FRICTION = "1";
    assert.equal(arcEnvAdapter.policy().deterministicGraphFriction, true);
  } finally {
    if (prior === undefined) delete process.env.ARC_LAYERED_GRAPH_FRICTION;
    else process.env.ARC_LAYERED_GRAPH_FRICTION = prior;
  }
});

test("explicit graph friction flag enables the existing guard", () => {
  const prior = process.env.ARC_LAYERED_GRAPH_FRICTION;
  const friction: boolean[] = [];
  try {
    process.env.ARC_LAYERED_GRAPH_FRICTION = "1";
    const pi: any = { on() {}, registerTool() {}, sendMessage() {}, appendEntry() {}, getActiveTools: () => [], setActiveTools() {} };
    const python: any = { setDeterministicGraphFriction: (enabled: boolean) => friction.push(enabled) };
    installLayered(pi, python, { scale: 4, gridLines: false, reminder: false, contextTarget: 0, idleContinuations: 2,
      segmentSeconds: 600, segmentTokens: 100000, maxActionsPerCall: 16, outputTokens: 0, root: mkdtempSync(join(tmpdir(), "graph-optin-")),
      stuckAfter: 8, foldAfter: 3, compactMargin: 16384, notebook: false, harnessProfile: true } as any);
    assert.deepEqual(friction, [true]);
  } finally {
    if (prior === undefined) delete process.env.ARC_LAYERED_GRAPH_FRICTION;
    else process.env.ARC_LAYERED_GRAPH_FRICTION = prior;
  }
});

test("ARC_LAYERED_GRAPH_FRICTION=0 disables graph friction without disabling L5 orchestration", async () => {
  const prev = process.env.ARC_LAYERED_GRAPH_FRICTION;
  try {
    process.env.ARC_LAYERED_GRAPH_FRICTION = "0";
    const root = mkdtempSync(join(tmpdir(), "ts-friction-off-"));
    const frictionCalls: boolean[] = [];
    const { handlers, tools, python, rows } = setup({ root, harnessProfile: true, orchestrationTs: true });
    python.setDeterministicGraphFriction = (enabled: boolean) => { frictionCalls.push(enabled); };
    // Re-install to observe constructor-time hook behavior under ARC_LAYERED_GRAPH_FRICTION=0:
    const h2Tools: Record<string, any> = {};
    const h2Handlers: Record<string, any> = {};
    const entries2: any[] = [];
    const pi2: any = {
      on: (name: string, fn: any) => { h2Handlers[name] = fn; },
      registerTool: (def: any) => { h2Tools[def.name] = def; },
      appendEntry: (type: string, data: any) => entries2.push({ type: "custom", customType: type, data }),
      sendMessage() {},
      getActiveTools: () => Object.keys(h2Tools),
      setActiveTools() {},
    };
    const root2 = mkdtempSync(join(tmpdir(), "ts-friction-off-2-"));
    const friction2: boolean[] = [];
    installLayered(pi2, { ...python, setDeterministicGraphFriction: (v: boolean) => friction2.push(v) } as any, {
      scale: 4, gridLines: false, reminder: false, contextTarget: 0, idleContinuations: 2, segmentSeconds: 600,
      segmentTokens: 100000, maxActionsPerCall: 16, outputTokens: 0, root: root2, stuckAfter: 8, foldAfter: 3,
      compactMargin: 16384, notebook: false, harnessProfile: true, orchestrationTs: true,
    } as any);
    assert.deepEqual(friction2, []);
    await h2Handlers.before_agent_start({}, { sessionManager: { getEntries: () => entries2 } });
    const body = `import type {PolicyResult} from "@harness/orchestration";
export function initialState(){return {};}
export function reduce():PolicyResult{return {state:{},policy:{use:{},flow:{onSettle:"inherit"}}};}`;
    await h2Tools.reflect_component.execute("policy", {
      op: "add", kind: "orchestration", name: "policy", format: "loop-policy-ts-v1", scope: "game", body,
    }, undefined, undefined, {});
    await h2Handlers.turn_end({}, {});
    const rows2 = readFileSync(join(root2, "harness", "layered.jsonl"), "utf8").trim().split("\n").map(l => JSON.parse(l));
    assert.equal(rows2.filter(r => r.kind === "orchestration_applied").length, 1);
  } finally {
    if (prev === undefined) delete process.env.ARC_LAYERED_GRAPH_FRICTION;
    else process.env.ARC_LAYERED_GRAPH_FRICTION = prev;
  }
});

test("Slice 1: computeResetAudit, goal_hypothesis_falsified, and expanded L5 PassFacts work end-to-end", async () => {
  const audit = computeResetAudit([
    { step: 1, action: "UP", tries: 1, same: false, last_try: 0, new: true, level: 1, changed: true, death: false, level_up: false, claims_failed: [], claims_held: [] },
    { step: 2, action: "RESET", tries: 1, same: false, last_try: 0, new: false, level: 1, changed: true, death: false, level_up: false, claims_failed: [], claims_held: [] },
    { step: 3, action: "UP", tries: 2, same: true, last_try: 1, new: false, level: 1, changed: true, death: false, level_up: false, claims_failed: [], claims_held: [] },
    { step: 4, action: "DOWN", tries: 1, same: false, last_try: 0, new: false, level: 1, changed: false, death: true, level_up: false, claims_failed: [], claims_held: [] },
    { step: 5, action: "RESET", tries: 2, same: false, last_try: 0, new: false, level: 1, changed: true, death: false, level_up: false, claims_failed: [], claims_held: [] },
  ] as any, 1);
  assert.ok(audit);
  assert.equal(audit.voluntaryResets, 1);
  assert.equal(audit.medianDepth, 1);
  assert.equal(audit.postResetSameBeforeNew, 1);
  assert.match(audit.line, /RESET_AUDIT \(L1\): voluntary_resets=1, median_depth=1, post_reset_same_before_new=1/);

  const root = mkdtempSync(join(tmpdir(), "slice1-passfacts-"));
  const { handlers, entries, tools, game, python, rows, call } = setup({
    root, harnessProfile: true, orchestrationTs: true, primeP1: true, evolution: false, noImage: true,
  });
  python.run = async () => {
    mkdirSync(join(root, "work", "lib"), { recursive: true });
    writeFileSync(join(root, "work", "lib", "goal_probe.py"), "def goal_probe():\n    return {'done': False, 'progress': 1}\n");
    python.runs += 1;
    return {
      text: "ok", truncated: false, acted: python.next, images: [], metrics: {},
      steps: python.next?.steps ?? [],
      ...(python.next ? {} : {
        decoratedTools: ["goal_probe"],
        trialCalls: [{ name: "goal_probe", index: 0, ok: true, output: { done: false, progress: 1 } }],
      }),
    };
  };
  await handlers.before_agent_start({});
  handlers.turn_start();
  python.next = null;
  await call();

  const body = `import type {LoopEvent,LoopView,PolicyResult} from "@harness/orchestration";
export function initialState(){return {};}
export function reduce(e:LoopEvent,s:unknown,v:LoopView):PolicyResult{return {state:v.lastPass,policy:{use:{},flow:{onSettle:"inherit",maxActionsPerPass:2}}};}`;
  const pub = await tools.reflect_component.execute("policy", {
    op: "add", kind: "orchestration", name: "policy", format: "loop-policy-ts-v1", scope: "game", body,
  }, undefined, undefined, {});
  assert.equal(pub.isError, undefined, textOf(pub.content));
  await handlers.turn_end({}, {});

  handlers.turn_start();
  game.step = 2; game.actions_used = 2; game.untried_here_count = 2; game.frontier_states_count = 3;
  python.nextCompletion = { done: true, progress: 3 };
  python.next = batch({
    executed: 2,
    actions: ["RESET", "UP"],
    steps: [
      { step: 1, action: "RESET", tries: 1, same: false, last_try: 0, new: false, level: 1, changed: true, death: false, level_up: false, claims_failed: [], claims_held: [] },
      { step: 2, action: "UP", tries: 2, same: true, last_try: 1, new: false, level: 1, changed: true, death: false, level_up: false, claims_failed: [], claims_held: [] },
    ],
  });
  await call();
  await handlers.agent_before_settle({ ...settle }, {});
  const opened = await handlers.before_agent_start({});
  assert.match(textOf(opened.message.content), /GOAL HYPOTHESIS FALSIFIED: completion_check\(goal_probe\) returned done=True/);
  assert.ok(rows("goal_hypothesis_falsified").length >= 1);

  const record = entries.filter((entry: any) => entry.customType === "layered-orchestration-state").at(-1);
  const policyState = JSON.parse(record.data.payload).state;
  assert.equal(Object.hasOwn(policyState, "resets"), false);
  assert.equal(rows("pass_result").at(-1)?.resets, 1);
  assert.equal(policyState.same_repeats, 1);
  assert.equal(policyState.untried_here, 2);
  assert.equal(policyState.frontier_states, 3);
  assert.equal(policyState.completion_done, true);
  assert.equal(policyState.goal_falsified, true);
});

test("Slice 2: consult with allow_inspect=true delivers cross-attempt facts, runs read-only python_inspect, caps rounds, and tracks budget", async () => {
  const prevLimit = process.env.PI_PROVIDER_MAX_REPORTED_TOKENS;
  const prevRoot = process.env.PI_PROVIDER_TOKEN_BUDGET_ROOT;
  try {
    const root = mkdtempSync(join(tmpdir(), "slice2-consult-inspect-"));
    const { handlers, tools, game, python, rows, call } = setup({
      root, harnessProfile: true, orchestrationTs: true, evolution: false, noImage: true,
    });
    const inspectOpts: any[] = [];
    python.run = async (code: string, _signal?: unknown, opts?: any) => {
      python.runs += 1;
      if (opts?.forbidActions) {
        inspectOpts.push({ code, opts });
        return { text: "graph_edges=2", truncated: false, acted: null, images: [], metrics: {} };
      }
      return {
        text: "ok", truncated: false, acted: python.next, images: [], metrics: {},
        steps: python.next?.steps ?? [],
      };
    };

    await handlers.before_agent_start({});
    handlers.turn_start();
    game.step = 1; game.actions_used = 1;
    python.next = batch({
      executed: 1, actions: ["UP"],
      steps: [{ step: 1, action: "UP", tries: 1, same: false, last_try: 0, new: true, level: 1, changed: true, death: false, level_up: false, claims_failed: [], claims_held: [] }],
    });
    await call();

    handlers.turn_start();
    game.step = 3; game.actions_used = 3;
    game.graph_frontier = "current=h:h0 | untried_here=['DOWN'] | frontier_states=1";
    game.known_edges_here = "UP->h1(x1)";
    python.next = batch({
      executed: 2, actions: ["RESET", "UP"],
      steps: [
        { step: 2, action: "RESET", tries: 1, same: false, last_try: 0, new: false, level: 1, changed: true, death: false, level_up: false, claims_failed: [], claims_held: [] },
        { step: 3, action: "UP", tries: 2, same: true, last_try: 1, new: false, level: 1, changed: true, death: false, level_up: false, claims_failed: [], claims_held: [] },
      ],
    });
    await call();

    let round = 0;
    let capturedPrompt = "";
    const ctx: any = {
      model: { id: "same", maxTokens: 512 },
      modelRegistry: {
        streamSimple: (_m: any, req: any) => ({
          result: async () => {
            round += 1;
            if (round === 1) {
              capturedPrompt = textOf(req.messages[0].content);
              assert.equal(req.tools?.[0]?.name, "python_inspect");
              return {
                role: "assistant", stopReason: "toolUse", usage: { input: 20, output: 10, totalTokens: 30 },
                content: [{ type: "toolCall", id: "insp-1", name: "python_inspect", arguments: { code: "print(graph_summary())" } }],
              };
            }
            if (round === 2) {
              assert.equal(req.tools?.[0]?.name, "python_inspect");
              return {
                role: "assistant", stopReason: "toolUse", usage: { input: 25, output: 10, totalTokens: 35 },
                content: [{ type: "toolCall", id: "insp-2", name: "python_inspect", arguments: { code: "print(len(transitions))" } }],
              };
            }
            assert.deepEqual(req.tools, []);
            return {
              role: "assistant", stopReason: "stop", usage: { input: 30, output: 15, totalTokens: 45 },
              content: [{ type: "text", text: "Hidden Shared Assumption: untested ordering precondition.\ns_div: test DOWN from h0." }],
            };
          },
        }),
      },
    };

    process.env.PI_PROVIDER_TOKEN_BUDGET_ROOT = root;
    process.env.PI_PROVIDER_MAX_REPORTED_TOKENS = "100000";
    const res = await tools.consult.execute(
      "test-inspect",
      { name: "reframer", question: "derive combinatorial hypothesis", allow_inspect: true },
      undefined, undefined, ctx,
    );
    assert.equal(res.isError, undefined, textOf(res.content));
    assert.match(textOf(res.content), /Hidden Shared Assumption/);
    assert.equal(round, 3);
    assert.equal(inspectOpts.length, 2);
    assert.equal(inspectOpts[0].opts.forbidActions, true);
    assert.equal(inspectOpts[0].opts.publishTools, false);
    assert.match(capturedPrompt, /Graph frontier: current=h:h0/);
    assert.match(capturedPrompt, /RESET_AUDIT \(L1\): voluntary_resets=1/);
    assert.match(capturedPrompt, /s1 UP/);
    assert.match(capturedPrompt, /s2 RESET/);
    assert.equal(rows("consult").at(-1)?.inspect_calls, 2);
    const ledgerLines = readFileSync(join(root, "provider-token-budget.jsonl"), "utf8").trim().split("\n");
    assert.equal(ledgerLines.filter(l => l.includes('"reported_usage"')).length, 3);
  } finally {
    if (prevLimit === undefined) delete process.env.PI_PROVIDER_MAX_REPORTED_TOKENS;
    else process.env.PI_PROVIDER_MAX_REPORTED_TOKENS = prevLimit;
    if (prevRoot === undefined) delete process.env.PI_PROVIDER_TOKEN_BUDGET_ROOT;
    else process.env.PI_PROVIDER_TOKEN_BUDGET_ROOT = prevRoot;
  }
});

test("Slice 3: L4/L5 methodology prompts hide RESET and expose the remaining PassFacts ABI", async () => {
  const harnessPrompt = readFileSync(new URL("../demo/prompts/arc_layered_system_harness.md", import.meta.url), "utf8");
  const statePrompt = readFileSync(new URL("../demo/prompts/arc_layered_state.md", import.meta.url), "utf8");
  const tsPrompt = readFileSync(new URL("../demo/prompts/layered_orchestration_typescript.md", import.meta.url), "utf8");
  const abi = readFileSync(new URL("../demo/layered_orchestration_abi.d.ts", import.meta.url), "utf8");

  assert.match(harnessPrompt, /Continuation Cost & Divergence/);
  assert.doesNotMatch([harnessPrompt, tsPrompt, abi].join("\n"), /\breset(?:s|Policy)?\b|confirm_reset|minUntriedBeforeReset/i);
  assert.match(harnessPrompt, /checkpoint_plan/);
  assert.match(harnessPrompt, /GOAL HYPOTHESIS FALSIFIED/);
  assert.match(harnessPrompt, /Combinatorial Escalation/);
  assert.match(statePrompt, /allow_inspect=true/);
  assert.match(tsPrompt, /L5 Meta-Orchestration Guide/);
  assert.match(abi, /same_repeats\?: number/);
  assert.match(abi, /goal_falsified\?: boolean/);

  for (const text of [harnessPrompt, statePrompt, tsPrompt, abi]) {
    assert.doesNotMatch(text, /\b(?:ls20|ft09|su15|lp85|ka59|cd82|bp35)\b/i);
  }
});

test("Phase 1: Atomic Evidence Ledger renders actor_origin and consult exposes Compliance Ledger separately from Falsified", async () => {
  const root = mkdtempSync(join(tmpdir(), "phase1-provenance-"));
  const store = new LayeredComponents(join(root, "harness", "components"));
  store.reflect("add", "tool", "guard_up", "def guard_up(f, a):\n    # role: preflight\n    return {'allow': True}", "guard_up(frame,action)", undefined, undefined, { layer: "L3", scope: "game" });
  store.recordGuardEvent("tool", "guard_up", 1, 2, { outcome: "blocked" });
  store.recordGuardEvent("tool", "guard_up", 1, 3, { outcome: "overridden", overrideResult: "death" });
  const { handlers, game, python, tools, call } = setup({ root, harnessProfile: true, evolution: true, noImage: true });
  await handlers.before_agent_start({});
  game.step = 2;
  game.actions_used = 2;
  python.next = batch({
    executed: 2,
    actions: ["RESET", "UP"],
    steps: [
      { step: 1, action: "RESET", tries: 1, same: false, last_try: 0, new: false, level: 1, changed: true, death: false, level_up: false, is_reset: true, actor_origin: "solver_voluntary", claims_failed: [], claims_held: [] },
      { step: 2, action: "UP", tries: 1, same: false, last_try: 0, new: false, level: 1, changed: true, death: true, level_up: false, actor_origin: "solver_voluntary", claims_failed: [], claims_held: [] },
    ],
  });
  handlers.turn_start();
  await call();
  game.state = "GAME_OVER";

  let dossier = "";
  const evoCtx: any = {
    model: { id: "same", maxTokens: 4096 },
    modelRegistry: {
      streamSimple: (_m: any, req: any) => {
        dossier = textOf(req.messages[0].content);
        return { result: async () => ({ role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "done", name: "finish_evolution", arguments: { decision: "no_change", note: "checked" } }] }) };
      },
    },
  };
  await handlers.before_agent_start({}, evoCtx);
  assert.match(dossier, /origin=solver_voluntary.*RESET boundary/);

  let consultPrompt = "";
  const consultCtx: any = {
    model: { id: "same", maxTokens: 512 },
    modelRegistry: {
      streamSimple: (_m: any, req: any) => {
        consultPrompt = textOf(req.messages[0].content);
        return { result: async () => ({ role: "assistant", stopReason: "stop", usage: { input: 10, output: 5, totalTokens: 15 }, content: [{ type: "text", text: "ok" }] }) };
      },
    },
  };
  await tools.consult.execute("c1", { name: "reframer", question: "audit compliance" }, undefined, undefined, consultCtx);
  assert.match(consultPrompt, /Compliance \/ Guard Ledger: tool\/guard_up: blocked=1, overridden=1 \(progress=0, neg=1\)/);
  assert.match(consultPrompt, /Falsified: none/);
});

test("Phase 2: dry-run replay rejects a guard that blocks historical progress", async () => {
  const root = mkdtempSync(join(tmpdir(), "phase2-precommit-"));
  const { handlers, tools, python } = setup({ root, harnessProfile: true, noImage: true });
  python.dryRunGuardReplay = async () => ({
    total_tested: 4,
    blocked_progress_steps: [2],
    blocked_churn_steps: [],
    blocked_other_steps: [],
    errors: [],
  });
  await handlers.before_agent_start({});

  const badLoop: any = await tools.reflect_component.execute("p3", {
    op: "add", kind: "orchestration", name: "bad_loop",
    body: JSON.stringify({ anti_repeat_noop: true, goal: "explore" }),
  });
  assert.equal(badLoop.isError, true);
  assert.match(textOf(badLoop.content), /Pre-commit guard replay rejected LoopSpec: blocked historical progress steps 2/);
  assert.equal(new LayeredComponents(join(root, "harness", "components")).current("orchestration", "bad_loop"), undefined);
});

test("Phase 3: regressing evolution candidate auto-rollbacks to parent version and lineage blocks resampling identical hash", async () => {
  const root = mkdtempSync(join(tmpdir(), "phase3-autorollback-"));
  const seed = new LayeredComponents(join(root, "harness", "components"));
  seed.reflect("add", "orchestration", "loop_policy", JSON.stringify({ goal: "v1 baseline" }), "", undefined, undefined, { layer: "L5", scope: "game" });
  const { handlers, game, python, rows, call } = setup({ root, harnessProfile: true, evolution: true, noImage: true, stuckAfter: 16 });
  await handlers.before_agent_start({});

  game.stale_steps = 16;
  game.actions_used = 16;
  game.step = 16;
  python.next = batch({ executed: 1, actions: ["UP"], steps: [{ step: 16, action: "UP", tries: 1, same: true, last_try: 15, new: false, level: 1, changed: false, death: false, level_up: false, claims_failed: [], claims_held: [], predict_off: null, same_death: false }] });
  handlers.turn_start();
  await call();

  let round = 0;
  const ctx: any = {
    model: { id: "same", maxTokens: 4096 },
    modelRegistry: {
      streamSimple: () => ({
        result: async () => {
          round += 1;
          return {
            role: "assistant", stopReason: "toolUse", usage: { input: 20, output: 10, totalTokens: 30 },
            content: round === 1
              ? [{ type: "toolCall", id: "rev1", name: "reflect_component", arguments: { op: "revise", kind: "orchestration", name: "loop_policy", body: JSON.stringify({ goal: "v2 regressing" }), layer: "L5", scope: "game" } }]
              : [{ type: "toolCall", id: "fin1", name: "finish_evolution", arguments: { decision: "evolved", note: "try v2" } }],
          };
        },
      }),
    },
  };
  await handlers.before_agent_start({}, ctx);
  assert.equal(new LayeredComponents(join(root, "harness", "components")).current("orchestration", "loop_policy")?.version, 2);

  // Run 3 regressing deaths -> triggers early rollback back to v1 body (v3 restore)
  game.step = 19;
  game.actions_used = 19;
  python.next = batch({
    executed: 3,
    actions: ["UP", "UP", "UP"],
    steps: [
      { step: 17, action: "UP", tries: 1, same: true, last_try: 16, new: false, level: 1, changed: false, death: true, level_up: false, claims_failed: [], claims_held: [], predict_off: null, same_death: false },
      { step: 18, action: "UP", tries: 2, same: true, last_try: 17, new: false, level: 1, changed: false, death: true, level_up: false, claims_failed: [], claims_held: [], predict_off: null, same_death: 17 },
      { step: 19, action: "UP", tries: 3, same: true, last_try: 18, new: false, level: 1, changed: false, death: false, level_up: false, claims_failed: [], claims_held: [], predict_off: null, same_death: false },
    ],
  });
  handlers.turn_start();
  await call();
  assert.ok(rows("evolution_auto_rollback").length >= 1);
  const afterRb = new LayeredComponents(join(root, "harness", "components"));
  assert.equal(afterRb.current("orchestration", "loop_policy")?.body, JSON.stringify({ goal: "v1 baseline" }));
  assert.ok(afterRb.isCandidateRejected("orchestration", "loop_policy", JSON.stringify({ goal: "v2 regressing" }), 1));

  // Verify resampling exact rejected body is blocked by lineage gate during next evolution
  let blockedMsg = "";
  let r2 = 0;
  const ctx2: any = {
    model: { id: "same", maxTokens: 4096 },
    modelRegistry: {
      streamSimple: (_m: any, req: any) => {
        r2 += 1;
        if (r2 === 2) blockedMsg = textOf(req.messages.find((m: any) => m.role === "toolResult" && m.toolName === "reflect_component")?.content ?? []);
        return {
          result: async () => ({
            role: "assistant", stopReason: "toolUse", usage: { input: 20, output: 10, totalTokens: 30 },
            content: r2 === 1
              ? [{ type: "toolCall", id: "rev2", name: "reflect_component", arguments: { op: "revise", kind: "orchestration", name: "loop_policy", body: JSON.stringify({ goal: "v2 regressing" }), layer: "L5", scope: "game" } }]
              : [{ type: "toolCall", id: "fin2", name: "finish_evolution", arguments: { decision: "no_change", note: "blocked resample" } }],
          }),
        };
      },
    },
  };
  game.state = "GAME_OVER";
  game.step = 22;
  game.actions_used = 22;
  python.next = batch({ executed: 1, actions: ["UP"], game_over: true, steps: [{ step: 22, action: "UP", tries: 1, same: false, last_try: 0, new: false, level: 1, changed: true, death: true, level_up: false, claims_failed: [], claims_held: [], predict_off: null, same_death: false }] });
  handlers.turn_start();
  await call();
  const nextStart = await handlers.before_agent_start({}, ctx2);
  assert.match(blockedMsg, /Lineage gate rejected: orchestration\/loop_policy@v2 was already rolled_back/);
  assert.match(textOf(nextStart.message.content), /AUTO-ROLLBACK: orchestration\/loop_policy v2/);
});

test("Phase 4: episodic-memory persistence across level_complete, dossier injection, timeout trace preservation, and cross_level_watch fast-fail", async () => {
  const prevTimeout = process.env.ARC_LAYERED_EVOLUTION_TIMEOUT_MS;
  process.env.ARC_LAYERED_EVOLUTION_TIMEOUT_MS = "15";
  try {
    const root = mkdtempSync(join(tmpdir(), "phase4-ext-"));
    const preStore = new LayeredComponents(join(root, "harness", "components"));
    preStore.reflect("add", "tool", "safe_preflight", "# role: preflight\ndef safe_preflight(actions, state):\n    return {'allow': True}\n",
      "preflight guard", undefined, undefined, { layer: "L2", scope: "game" });
    const { handlers, game, python, rows, call } = setup({
      root, harnessProfile: true, evolution: true, noImage: true, maxDossierChars: 12000,
    });
    python.winTransitions = (_lvl: number) => [
      { step: 1, action: "UP", changed: true, changed_cells: 4, change_box: [0, 0, 2, 2], before_hash: "h0", after_hash: "h1", new: true, death: false, level_up: true },
    ];
    let guardEventsToEmit: any[] | undefined;
    const origRun = python.run.bind(python);
    python.run = async (code: string, sig?: unknown, opts?: any) => {
      const res = await origRun(code, sig, opts);
      return guardEventsToEmit ? { ...res, guardEvents: guardEventsToEmit } : res;
    };

    await handlers.before_agent_start({}, {});

    // 1. Trigger level_complete -> should record episodic win + keep safe_preflight active with cross_level_watch=2
    handlers.turn_start();
    game.level = 2; game.levels_completed = 1; game.step = 2; game.actions_used = 2;
    python.next = batch({
      executed: 1, actions: ["UP"], level_changed: true,
      steps: [{ step: 1, level: 1, action: "UP", tries: 1, same: false, last_try: 0, new: true, changed: true, changed_cells: 4, death: false, level_up: true, before_hash: "h0", after_hash: "h1", claims_failed: [], claims_held: [], predict_off: null, same_death: false }],
    });
    await call();

    const epStore = new EpisodicMemoryStore(join(root, "harness", "episodic-memory.json"));
    assert.ok(epStore.list().some(r => r.phase === "level_complete" && r.level === 1 && r.winAnatomyCompact));
    const afterTransition = new LayeredComponents(join(root, "harness", "components")).current("tool", "safe_preflight");
    assert.equal(afterTransition?.status, "active");
    assert.equal(afterTransition?._host?.auto_scope?.cross_level_watch, 2);

    // Finish level_complete evolution without mutating
    const noMutCtx = (onReq?: (dossierText: string) => void) => ({
      model: { id: "same-model", contextWindow: 102400 },
      modelRegistry: {
        streamSimple: (_m: any, input: any) => {
          onReq?.(input.messages[0].content[0].text);
          return {
            result: async () => ({
              role: "assistant", stopReason: "toolUse", usage: {},
              content: [{ type: "toolCall", id: "fin", name: "finish_evolution", arguments: { decision: "no_change", note: "ok" } }],
            }),
          };
        },
      },
    });
    let lvlCompleteDossier = "";
    await handlers.before_agent_start({}, noMutCtx(t => { lvlCompleteDossier = t; }));
    assert.ok(lvlCompleteDossier.length <= 12000, `dossier exceeded cap: ${lvlCompleteDossier.length}`);

    // 2. Override safe_preflight on L2 with new_state -> immediate demotion to probation
    guardEventsToEmit = [{ guard: "safe_preflight", level: 2, step: 3, outcome: "overridden", override_result: "new_state" }];
    game.step = 3; game.actions_used = 3;
    python.next = batch({
      executed: 1, actions: ["LEFT"], level_changed: false,
      steps: [{ step: 3, level: 2, action: "LEFT", tries: 1, same: false, last_try: 0, new: true, changed: true, death: false, level_up: false, claims_failed: [], claims_held: [], predict_off: null, same_death: false }],
    });
    await call();
    guardEventsToEmit = undefined;
    assert.equal(rows("guard_cross_level_demoted").length, 1);
    const demoted = new LayeredComponents(join(root, "harness", "components")).current("tool", "safe_preflight");
    assert.equal(demoted?.status, "probation");

    // 3. Timed-out evolution preserves lastEvoTraceIndex so retry dossier still sees s3 LEFT + EPISODIC MEMORY
    game.state = "GAME_OVER"; game.step = 4; game.actions_used = 4;
    python.next = batch({
      executed: 1, actions: ["UP"], game_over: true,
      steps: [{ step: 4, level: 2, action: "UP", tries: 1, same: false, last_try: 0, new: false, changed: false, death: true, level_up: false, claims_failed: [], claims_held: [], predict_off: null, same_death: false }],
    });
    await call();

    let evoCalls = 0;
    let retryDossier = "";
    const timeoutCtx: any = {
      model: { id: "same-model", contextWindow: 102400 },
      modelRegistry: {
        streamSimple: (_m: any, input: any) => {
          evoCalls += 1;
          if (evoCalls === 1) return { result: () => new Promise(() => {}) };
          retryDossier = input.messages[0].content[0].text;
          return {
            result: async () => ({
              role: "assistant", stopReason: "toolUse", usage: {},
              content: [{ type: "toolCall", id: "fin2", name: "finish_evolution", arguments: { decision: "no_change", note: "recovered" } }],
            }),
          };
        },
      },
    };
    await handlers.before_agent_start({}, timeoutCtx);
    assert.equal(rows("evolution_round").at(-1).exit_reason, "timeout");

    game.state = "PLAY"; game.step = 5; game.actions_used = 5;
    python.next = batch({ executed: 1, actions: ["RIGHT"] });
    await call();
    await handlers.before_agent_start({}, timeoutCtx);
    assert.equal(evoCalls, 2);
    assert.match(retryDossier, /LTM Prior Win Anatomy \(L1\):/);
    assert.match(retryDossier, /EPISODIC MEMORY/);
    assert.match(retryDossier, /DECISIONS SINCE LAST REVIEW:/);
    assert.match(retryDossier, /LEFT/);
    assert.ok(retryDossier.length <= 12000, `retry dossier exceeded cap: ${retryDossier.length}`);
  } finally {
    if (prevTimeout === undefined) delete process.env.ARC_LAYERED_EVOLUTION_TIMEOUT_MS;
    else process.env.ARC_LAYERED_EVOLUTION_TIMEOUT_MS = prevTimeout;
  }
});


test("two strategy cards appear in context and a third is rejected", async () => {
  const root = mkdtempSync(join(tmpdir(), "two-strategies-"));
  const { handlers, tools } = setup({ root, harnessProfile: true, noImage: true });
  await handlers.before_agent_start({});
  for (const name of ["alpha", "beta"]) {
    const result: any = await tools.reflect_component.execute(name, { op: "add", kind: "memory", name, layer: "L4", scope: "level", body: `Hypothesis ${name}` });
    assert.equal(result.isError, undefined);
  }
  const third: any = await tools.reflect_component.execute("gamma", { op: "add", kind: "memory", name: "gamma", layer: "L4", scope: "level", body: "Hypothesis gamma" });
  assert.equal(third.isError, true);
  const messages = handlers.context({ messages: [{ role: "user", content: [{ type: "text", text: "state" }] }] }, {}).messages;
  const context = textOf(messages[0].content);
  assert.match(context, /Hypothesis alpha/);
  assert.match(context, /Hypothesis beta/);
});
