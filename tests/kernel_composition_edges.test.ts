import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { LayeredComponents, installPiHost, runNativePythonSubprocess, type CompositionEdge, type PiHostOptions } from "../packages/cognitive-harness/src/index.ts";

async function setup(prefix: string) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const workspaceRoot = join(root, "workspace");
  const branchesDir = join(workspaceRoot, "work");
  const exportDir = join(workspaceRoot, ".harness_tools");
  mkdirSync(branchesDir, { recursive: true });
  const tools = new Map<string, any>();
  const commands = new Map<string, any>();
  const pi: any = {
    registerTool: (tool: any) => tools.set(tool.name, tool),
    on: () => {},
    registerCommand: (name: string, command: any) => commands.set(name, command),
  };
  const options: PiHostOptions = {
    root,
    adapter: {
      domainId: "dsl_test",
      describe: () => ({ taskPrompt: "", nativeTools: [{ name: "submit_candidate" }], unitName: "unit", budgets: {} }),
      onInput: (raw: any) => [{ unitId: 1, actor: "system", kind: "input", payload: { goalSummary: "task", ...raw } }],
      onReceipt: (raw: any) => [{ unitId: 1, actor: "system", kind: "receipt", payload: { ...(raw.receipt ?? raw), valid: true } }],
      closeUnit: () => ({ unitId: 1, valid: true, done: false, failures: 0, provenance: "evaluator", summary: "settled" }),
    },
    reviewPrompt: "ADAPT review",
    prime: [true, true, true, true],
    evolutionEnabled: true,
    submission: { name: "submit_candidate", detailsKey: "candidate" },
    queryMarker: "## Current task query",
    workspacePolicy: { workspaceRoot, branchesDir, exportToolsDir: exportDir, enableWorkTool: false, enablePythonTool: false },
  };
  installPiHost(pi, options);
  const publish = async (name: string, body: string, extra: Record<string, unknown> = {}) => {
    const reply = await tools.get("reflect_component").execute(`p-${name}`, { op: "define", kind: "tool", name, body, ...extra });
    assert.equal(Boolean(reply.isError), false, JSON.stringify(reply));
  };
  const python = async (code: string) => {
    const out = await runNativePythonSubprocess(code, { cwd: workspaceRoot, timeoutMs: 10_000 });
    assert.equal(out.exit_code, 0, out.stderr);
  };
  const ingest = async () => {
    appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 1, type: "input", task: { target: "x.py" } }) + "\n");
    await commands.get("_cognitive_sync").handler("1");
    const submitted = await tools.get("submit_candidate").execute("s1", { action: { answer: "v1" } });
    appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 2, type: "receipt",
      receipt: { action_id: submitted.details.action_id, status: "executed", episode_complete: true, run_complete: false } }) + "\n");
    await commands.get("_cognitive_sync").handler("2");
    return new LayeredComponents(join(root, "components"));
  };
  return { tools, publish, python, ingest, useLog: join(branchesDir, ".harness_tool_uses.jsonl") };
}

const end = (side: CompositionEdge["caller"] | CompositionEdge["callee"]) =>
  side.kind === "external" ? "external" : `${side.name}@v${side.version}${side.fn ? `.${side.fn}` : ""}`;
const render = (edge: CompositionEdge) => `${end(edge.caller)} -> ${end(edge.callee)} ok=${edge.ok} x${edge.count}`;
const view = (edges: CompositionEdge[]) => edges.map(render).sort();

const BASE = "def base_stat(args):\n    if args['x'] < 0:\n        raise ValueError('negative')\n    return {'double': args['x'] * 2}";
const DERIVED = "def derived_stat(args):\n    import base_stat\n    return {'quad': base_stat.base_stat(args)['double'] * 2}";

test("component-to-component calls persist horizontal edges from both exported imports and bound invocations", async () => {
  const host = await setup("composition-edges-");
  await host.publish("base_stat", BASE);
  await host.publish("derived_stat", DERIVED);

  await host.python("import derived_stat, base_stat\nderived_stat.derived_stat({'x': 3})\nbase_stat.base_stat({'x': 1})");
  const bound = await host.tools.get("derived_stat").execute("c1", { args: { x: 5 } });
  assert.equal(Boolean(bound.isError), false, JSON.stringify(bound));
  const failed = await host.tools.get("derived_stat").execute("c2", { args: { x: -1 } });
  assert.equal(Boolean(failed.isError), true);

  const store = await host.ingest();
  assert.deepEqual(view(store.compositionEdges()), [
    "derived_stat@v1.derived_stat -> base_stat@v1.base_stat ok=false x1",
    "derived_stat@v1.derived_stat -> base_stat@v1.base_stat ok=true x2",
    "external -> base_stat@v1.base_stat ok=true x1",
    "external -> derived_stat@v1.derived_stat ok=true x1",
  ]);
  assert.equal(store.compositionEdges("derived_stat").length, 3);
  assert.equal(store.compositionEdges("base_stat").length, 3);
  const external = store.compositionEdges().find(edge => edge.caller.kind === "external")!;
  assert.deepEqual(external.caller, { kind: "external", name: null, version: null });
  assert.ok(external.first_at && external.last_at);
});

test("library callers are named, including at import time, and a module's internal calls are not edges", async () => {
  const host = await setup("composition-edges-lib-");
  await host.publish("base_stat", BASE);
  await host.publish("stat_lib", [
    "import base_stat",
    "SEED = base_stat.base_stat({'x': 1})",
    "def inner(v):",
    "    return base_stat.base_stat({'x': v})",
    "def outer(v):",
    "    return inner(v)",
  ].join("\n"), { role: "library", summary: "stat helpers" });

  await host.python("import stat_lib\nstat_lib.outer(2)");

  const store = await host.ingest();
  assert.deepEqual(store.compositionEdges().map(render), [
    "stat_lib@v1.<module> -> base_stat@v1.base_stat ok=true x1",
    "stat_lib@v1.inner -> base_stat@v1.base_stat ok=true x1",
    "external -> stat_lib@v1.outer ok=true x1",
  ]);
});

test("two functions of one caller module make two edges and leave the module's marker untouched", async () => {
  const host = await setup("composition-edges-fns-");
  await host.publish("base_stat", BASE);
  await host.publish("stat_lib", [
    "import base_stat",
    "def first(v):",
    "    return base_stat.base_stat({'x': v})",
    "def second(v):",
    "    return base_stat.base_stat({'x': v})",
  ].join("\n"), { role: "library", summary: "stat helpers" });

  await host.python("import stat_lib\nstat_lib.first(1)\nstat_lib.second(2)\nassert 'fn' not in stat_lib.__harness_component__");

  const store = await host.ingest();
  assert.deepEqual(view(store.compositionEdges("base_stat")), [
    "stat_lib@v1.first -> base_stat@v1.base_stat ok=true x1",
    "stat_lib@v1.second -> base_stat@v1.base_stat ok=true x1",
  ]);
});

test("a use record that reports no function names still yields an edge", async () => {
  const host = await setup("composition-edges-nofn-");
  await host.publish("base_stat", BASE);
  await host.publish("derived_stat", DERIVED);
  const store0 = new LayeredComponents(join(host.useLog, "..", "..", "..", "components"));
  const hash = store0.current("tool", "base_stat")!.hash;
  const caller = { name: "derived_stat", version: 1, hash: store0.current("tool", "derived_stat")!.hash };
  appendFileSync(host.useLog, JSON.stringify({ tool: "base_stat", version: 1, hash, ok: true, caller }) + "\n");

  const store = await host.ingest();
  const [edge, ...rest] = store.compositionEdges();
  assert.deepEqual(rest, []);
  assert.deepEqual(edge.caller, { kind: "tool", name: "derived_stat", version: 1 });
  assert.deepEqual(edge.callee, { kind: "tool", name: "base_stat", version: 1 });
});

test("a use record without a verifiable caller claim writes no component edge", async () => {
  const host = await setup("composition-edges-claims-");
  await host.publish("base_stat", BASE);
  await host.publish("derived_stat", DERIVED);
  const hash = new LayeredComponents(join(host.useLog, "..", "..", "..", "components")).current("tool", "base_stat")!.hash;
  const row = (extra: Record<string, unknown>) => JSON.stringify({ tool: "base_stat", version: 1, hash, ok: true, ...extra }) + "\n";
  appendFileSync(host.useLog, row({}) + row({ caller: { name: "derived_stat", version: 1, hash: "0".repeat(64) } }));

  const store = await host.ingest();
  assert.equal(store.stats("tool", "base_stat")?.total.invocations, 2, "both rows must have been ingested as uses");
  assert.deepEqual(store.compositionEdges(), []);
});

test("composition edges survive a store transaction and a reload", async () => {
  const root = join(mkdtempSync(join(tmpdir(), "composition-store-")), "components");
  const store = new LayeredComponents(root);
  const callee = { kind: "tool" as const, name: "base_stat", version: 1 };
  const caller = { kind: "tool" as const, name: "derived_stat", version: 2 };
  store.recordCompositionEdge(caller, callee, true);
  await store.transaction(async staged => { staged.recordCompositionEdge(caller, callee, true); });
  assert.deepEqual(view(store.compositionEdges()), ["derived_stat@v2 -> base_stat@v1 ok=true x2"]);
  assert.deepEqual(new LayeredComponents(root).compositionEdges(), store.compositionEdges());
});
