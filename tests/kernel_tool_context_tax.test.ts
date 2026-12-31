import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { EvolutionEconomicsStore } from "../packages/cognitive-harness/src/kernel/evolution_economics.ts";
import { LayeredComponents } from "../packages/cognitive-harness/src/arc_layered_components.ts";
import { installPiHost, runNativePythonSubprocess, type PiHostOptions } from "../packages/cognitive-harness/src/kernel/host_pi.ts";
import type { DomainAdapter } from "../packages/cognitive-harness/src/kernel/domain_adapter.ts";

function makeAdapter(): DomainAdapter {
  let unit = 1;
  return {
    domainId: "test_domain",
    describe: () => ({ taskPrompt: "Solve.", nativeTools: [{ name: "submit" }], unitName: "unit", budgets: {} }),
    onInput: (raw: any) => [{ unitId: unit, actor: "system", kind: "input", payload: { goalSummary: String(raw.task?.prompt ?? ""), ...raw } }],
    onReceipt: (raw: any) => [{ unitId: unit, actor: "system", kind: "receipt", provenance: "evaluator",
      payload: { ...(raw.receipt ?? raw), valid: true, summary: "executed" } }],
    closeUnit: () => ({ unitId: unit++, valid: true, done: false, failures: 0, provenance: "evaluator", score: undefined, summary: "executed" }),
  };
}

function makeHost(options: Partial<PiHostOptions> & { root: string }) {
  const tools = new Map<string, any>();
  const commands = new Map<string, any>();
  const hooks = new Map<string, any>();
  const activeTools = new Set<string>(["read"]);
  const api = {
    registerTool: (tool: any) => { if (!tools.has(tool.name)) activeTools.add(tool.name); tools.set(tool.name, tool); },
    registerCommand: (name: string, command: any) => commands.set(name, command),
    on: (name: string, fn: any) => hooks.set(name, fn),
    getActiveTools: () => [...activeTools],
    setActiveTools: (names: string[]) => { activeTools.clear(); for (const name of names) activeTools.add(name); },
  } as any;
  installPiHost(api, { adapter: makeAdapter(), reviewPrompt: "review", prime: [true, true, true, true], evolutionEnabled: true,
    submission: { name: "submit", detailsKey: "ans" }, queryMarker: "## Query", ...options });
  let sequence = 0;
  const unit = async (during?: () => Promise<void>) => {
    appendFileSync(join(options.root, "public-events.jsonl"), JSON.stringify({ sequence: ++sequence, type: "input", task: { prompt: "q" } }) + "\n");
    await commands.get("_cognitive_sync").handler(String(sequence));
    await hooks.get("before_agent_start")({ systemPrompt: "Task" }, {});
    await during?.();
    const sub = await tools.get("submit").execute(`s-${sequence}`, { action: { x: sequence } });
    assert.equal(Boolean(sub.isError), false, JSON.stringify(sub));
    appendFileSync(join(options.root, "public-events.jsonl"), JSON.stringify({ sequence: ++sequence, type: "receipt", receipt: {
      action_id: sub.details.action_id, status: "executed", episode_complete: true, run_complete: false } }) + "\n");
    await commands.get("_cognitive_sync").handler(String(sequence));
  };
  const define = async (name: string, body: string, extra: Record<string, unknown> = {}) => {
    const published = await tools.get("reflect_component").execute(`define-${name}`, { op: "define", kind: "tool", name, body, summary: name, ...extra });
    assert.equal(Boolean(published.isError), false, JSON.stringify(published));
  };
  const economics = (lambda: number) => {
    const store = new EvolutionEconomicsStore(join(options.root, "evolution-economics-state.json"), { tokenLambda: lambda });
    return { snapshot: store.snapshotForDossier(), components: (store as any).state.components as Record<string, any> };
  };
  return { tools, hooks, activeTools, unit, define, economics };
}

test("registered agent tools are context-taxed, never demoted, and leave taxed_without_explicit_use once run", async () => {
  const root = mkdtempSync(join(tmpdir(), "tool-tax-"));
  new LayeredComponents(join(root, "components")).reflect("define", "prompt", "material_note", "A generic task note.", "note", undefined, undefined, { scope: "run" });
  const host = makeHost({ root, tokenLambda: 0.4 });
  try {
    await host.define("helper", "def helper(args):\n    return {'n': 1}");
    await host.define("parked", "def parked(args):\n    return {'n': 2}");
    await host.define("shared_module", "def shared():\n    return 3", { role: "library" });
    host.activeTools.delete("parked");
    const helperTokens = Math.ceil(("helper".length + host.tools.get("helper").description.length) / 4);

    for (let i = 0; i < 4; i++) await host.unit();

    let { snapshot, components } = host.economics(0.4);
    assert.deepEqual(Object.keys(components).sort(), ["prompt/material_note", "tool/helper"]);
    assert.equal(snapshot.ctx_tax_tokens_by_kind.tool, 4 * helperTokens);
    assert.equal(Object.values(snapshot.ctx_tax_tokens_by_kind).reduce((a, b) => a + b, 0), snapshot.ledger.ctx_tax_tokens);
    assert.ok(components["tool/helper"].unused_streak > snapshot.idle_demotion_threshold!);
    assert.equal(components["tool/helper"].demoted, false);
    assert.deepEqual(snapshot.demoted_components, ["prompt/material_note"]);
    assert.equal(components["prompt/material_note"].cum_tax_tokens, snapshot.idle_demotion_threshold! * Math.ceil("A generic task note.".length / 4));
    assert.equal(snapshot.taxed_without_explicit_use.count, 2);

    await host.unit(async () => {
      const ran = await host.tools.get("helper").execute("h", { args: {} });
      assert.equal(Boolean(ran.isError), false, JSON.stringify(ran));
    });
    ({ snapshot, components } = host.economics(0.4));
    assert.equal(components["tool/helper"].used_units, 1);
    assert.equal(snapshot.taxed_without_explicit_use.count, 1);
  } finally { host.hooks.get("session_shutdown")?.(); }
});

test("preflight guard runs and .harness_tools imports count as tool use", async () => {
  const root = mkdtempSync(join(tmpdir(), "tool-tax-paths-"));
  const workspaceRoot = join(root, "workspace");
  mkdirSync(join(workspaceRoot, "work"), { recursive: true });
  const host = makeHost({ root, tokenLambda: 0, workspacePolicy: { workspaceRoot, branchesDir: join(workspaceRoot, "work"),
    exportToolsDir: join(workspaceRoot, ".harness_tools"), enableWorkTool: false, enablePythonTool: false } });
  try {
    await host.define("gate_check", "def gate_check(args):\n    return {'ok': True}", { role: "preflight" });
    await host.define("score_helper", "def score_helper(args):\n    return {'double': args['x'] * 2}", { test_args: { x: 4 } });
    await host.unit(async () => {
      const imported = await runNativePythonSubprocess(
        "import sys; sys.path.insert(0, '.harness_tools'); import score_helper; print(score_helper.score_helper({'x': 7}))",
        { cwd: workspaceRoot, timeoutMs: 10000 },
      );
      assert.equal(imported.exit_code, 0, imported.stderr);
    });
    const { snapshot, components } = host.economics(0);
    assert.equal(components["tool/gate_check"].used_units, 1);
    assert.equal(components["tool/score_helper"].used_units, 1);
    assert.deepEqual(snapshot.taxed_without_explicit_use, { count: 0, cum_tax_tokens: 0 });
  } finally { host.hooks.get("session_shutdown")?.(); }
});
