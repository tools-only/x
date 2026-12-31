import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { LayeredComponents } from "../packages/cognitive-harness/src/arc_layered_components.ts";
import { installPiHost, type PiHostOptions } from "../packages/cognitive-harness/src/kernel/host_pi.ts";

type Publish = Record<string, unknown>;

function makeHost(overrides: Partial<PiHostOptions> = {}) {
  const root = mkdtempSync(join(tmpdir(), "publisher-"));
  const tools = new Map<string, any>();
  const commands = new Map<string, any>();
  const pi: any = {
    registerTool: (tool: any) => tools.set(tool.name, tool),
    on: () => {},
    registerCommand: (name: string, command: any) => commands.set(name, command),
  };
  let unitId = 0;
  installPiHost(pi, {
    root, adapter: {
      domainId: "publisher_test",
      describe: () => ({ taskPrompt: "", nativeTools: [{ name: "submit_candidate" }], unitName: "unit", budgets: {} }),
      onInput: (raw: any) => [{ unitId: ++unitId, actor: "system", kind: "input", payload: { goalSummary: "task", ...raw } }],
      onReceipt: (raw: any) => [{ unitId, actor: "system", kind: "receipt", payload: { ...(raw.receipt ?? raw), valid: false } }],
      closeUnit: () => ({ unitId, valid: false, done: false, failures: 1, provenance: "evaluator", summary: "settled" }),
    },
    reviewPrompt: "ADAPT review", prime: [true, true, true, true], evolutionEnabled: true,
    submission: { name: "submit_candidate", detailsKey: "candidate" }, queryMarker: "## Current task query",
    defaultEvolution: { mode: "periodic", everyNUnits: 1 },
    ...overrides,
  });
  const call = async (tool: string, args: unknown) => {
    const got = await tools.get(tool).execute("call", args);
    assert.equal(Boolean(got.isError), false, `${tool}: ${got.content[0].text}`);
    return got;
  };
  let sequence = 0;
  const sync = async (event: Record<string, unknown>) => {
    appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: ++sequence, ...event }) + "\n");
    await commands.get("_cognitive_sync").handler(String(sequence));
  };
  /** One settled unit; `during` runs on the TASK side before the submission. */
  const unit = async (during?: () => Promise<unknown>) => {
    await sync({ type: "input", task: { target: "x.py" } });
    await during?.();
    const submitted = await call("submit_candidate", { action: { answer: `x${sequence}` } });
    await sync({ type: "receipt", receipt: { action_id: submitted.details.action_id, status: "executed", episode_complete: true } });
  };
  const nativeReview = async (publications: Publish[]) => {
    await commands.get("_cognitive_adapt_begin").handler("");
    for (const args of publications) await call("reflect_component", args);
    await commands.get("_cognitive_adapt_end").handler("");
  };
  const commandReview = async (...passes: Publish[][]) => {
    let asked = 0;
    await commands.get("_cognitive_adapt").handler("", { model: { id: "fixture", provider: "fixture" }, modelRegistry: {
      streamSimple: () => {
        const calls = (passes[asked++] ?? []).map((args, index) => ({ type: "toolCall", id: `p${asked}-${index}`,
          name: "reflect_component", arguments: args }));
        return { result: async () => ({ stopReason: "toolUse", usage: {}, content: [...calls,
          { type: "toolCall", id: `fin${asked}`, name: "finish_evolution", arguments: { decision: "evolved", note: "done" } }] }) };
      },
    } });
    assert.equal(asked, passes.length, "review passes run");
  };
  const record = (kind: string, name: string, version: number) =>
    JSON.parse(readFileSync(join(root, "components", kind, name, `v${version}.json`), "utf8"));
  const openedBy = (kind: string, name: string, version: number) => record(kind, name, version)._host?.opened_by;
  return { root, call, unit, nativeReview, commandReview, record, openedBy };
}

const tool = (op: string, value: number, extra: Publish = {}): Publish => ({ op, kind: "tool", name: "probe_tool", layer: "L3",
  summary: "probe", body: `def probe_tool(args):\n    return {'value': ${value}}\n`, ...extra });
const skill = (name: string): Publish => ({ op: "upsert", kind: "skill", name, layer: "L4", summary: "note", body: "Check the receipt first." });
const request = { reason: "units keep being rejected", diagnostic_ref: "invalid_units" };

for (const mode of ["native", "command"] as const) {
  test(`a ${mode} review stamps each version with the pass that published it`, async () => {
    const host = makeHost();
    const review = (publications: Publish[]) => mode === "native" ? host.nativeReview(publications) : host.commandReview(publications);

    await host.unit();
    await review([tool("define", 1)]);
    const periodic = host.openedBy("tool", "probe_tool", 1);
    assert.equal(periodic.review_boundary, 1);
    assert.equal(periodic.boundary_sequence, 2);
    assert.equal(periodic.pass, 1);
    assert.deepEqual(periodic.trigger_signals, ["periodic"]);
    assert.equal(Object.hasOwn(periodic, "diagnostic_ref"), false);
    assert.equal(Object.hasOwn(periodic, "diagnostic_ref_resolved"), false);

    await host.unit(() => host.call("request_evolution", request));
    await review([tool("redefine", 2)]);
    const requested = host.openedBy("tool", "probe_tool", 2);
    assert.equal(requested.review_boundary, 2);
    assert.equal(requested.diagnostic_ref, "invalid_units");
    assert.equal(requested.diagnostic_ref_resolved, true);
    assert.ok(requested.trigger_signals.includes("agent_requested"));

    await host.unit();
    await review([tool("redefine", 3), tool("restore", 2, { version: 2 })]);
    for (const version of [3, 4]) {
      const later = host.openedBy("tool", "probe_tool", version);
      assert.equal(later.review_boundary, 3, `v${version}`);
      assert.equal(Object.hasOwn(later, "diagnostic_ref"), false, `v${version} must not inherit v2's friction`);
    }

    const published = readFileSync(join(host.root, "events.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line))
      .filter(event => event.kind === "publication" && event.payload.name === "probe_tool")
      .map(event => [event.payload.version, event.payload._host?.opened_by?.diagnostic_ref ?? null]);
    assert.deepEqual(published, [[1, null], [2, "invalid_units"], [3, null], [4, null]]);

    const shown = await host.call("read_component", { kind: "tool", name: "probe_tool", version: 2 });
    assert.doesNotMatch(shown.content[0].text, /opened_by|diagnostic_ref/);

    // A TASK-side revision has no pass, and must not keep the previous version's.
    await host.call("reflect_component", tool("redefine", 5));
    assert.equal(host.openedBy("tool", "probe_tool", 5), undefined);
  });
}

test("both passes of a dual-track review are told apart", async () => {
  const host = makeHost({ reviewMode: "dual_track", defaultEvolution: { mode: "periodic", everyNUnits: 1, strategyEveryN: 1 } });
  await host.unit();
  await host.commandReview([tool("define", 1), skill("early_note")], [skill("late_note"), skill("early_note")]);
  const first = host.openedBy("tool", "probe_tool", 1), second = host.openedBy("skill", "late_note", 1);
  assert.deepEqual([first.pass, first.reflect_track], [1, "engineering_l1_l3"]);
  assert.deepEqual([second.pass, second.reflect_track], [2, "strategy_l4_l5"]);
  assert.equal(first.boundary_sequence, second.boundary_sequence);
  assert.deepEqual(first.trigger_signals, second.trigger_signals);
  // An identical republish writes no version, so the first publisher stays on record.
  assert.equal(host.openedBy("skill", "early_note", 1).pass, 1);
  assert.throws(() => host.record("skill", "early_note", 2));
});

for (const [entrypoint, body] of [
  ["solveStep", "export async function solveStep(ctx) {\n  await ctx.evolve({ diagnostic_ref: 'invalid_units' });\n  await ctx.step({ instruction: 'work' });\n  return null;\n}"],
  ["beforeSubmit", "export async function beforeSubmit(candidate, ctx) {\n  await ctx.evolve({ diagnostic_ref: 'invalid_units' });\n  return { ok: true };\n}"],
  ["afterSettle", "export async function afterSettle(outcome, ctx) {\n  await ctx.evolve({ diagnostic_ref: 'invalid_units' });\n  return null;\n}"],
]) {
  test(`the friction named by ${entrypoint} evolve() reaches the published version`, async () => {
    const host = makeHost();
    await host.call("reflect_component", { op: "define", kind: "orchestration", name: "ask_review", summary: "asks for a review",
      body: `// workflow-ts-v1\n${body}` });
    await host.unit();
    await host.unit();
    await host.nativeReview([tool("define", 1)]);
    const got = host.openedBy("tool", "probe_tool", 1);
    assert.equal(got.diagnostic_ref, "invalid_units");
    assert.equal(got.diagnostic_ref_resolved, true);
  });
}

test("a version copied from an earlier one does not carry its publisher", () => {
  const store = new LayeredComponents(join(mkdtempSync(join(tmpdir(), "publisher-store-")), "components"));
  const opened_by = { boundary_sequence: 2, review_boundary: 1, pass: 1, reflect_track: "unified", trigger_signals: ["periodic"] };
  store.reflect("add", "skill", "note_skill", "first", "note", undefined, undefined, { _host: { opened_by, binding_state: "bound" } });
  store.reflect("revise", "skill", "note_skill", "second", "note");
  const restored = store.reflect("restore", "skill", "note_skill", undefined, "", 1);
  assert.equal(restored.body, "first");
  assert.deepEqual(restored._host, { binding_state: "bound" });
  assert.equal(store.read("skill", "note_skill", 1)._host?.opened_by?.review_boundary, 1);
});
