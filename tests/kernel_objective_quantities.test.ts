import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import * as core from "../packages/cognitive-harness/src/index.ts";
import { EvolutionEconomicsStore } from "../packages/cognitive-harness/src/kernel/evolution_economics.ts";
import { installPiHost, type PiHostOptions } from "../packages/cognitive-harness/src/kernel/host_pi.ts";

function host(t: TestContext, extra: Partial<PiHostOptions> = {}, adaptSpent = 0) {
  const root = mkdtempSync(join(tmpdir(), "quantities-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const workspaceRoot = join(root, "workspace");
  mkdirSync(workspaceRoot, { recursive: true });
  if (adaptSpent) new EvolutionEconomicsStore(join(root, "evolution-economics-state.json"), {}).recordAdaptTokens(adaptSpent);
  const tools = new Map<string, any>(), commands = new Map<string, any>(), hooks = new Map<string, any>();
  installPiHost({ registerTool: (tool: any) => tools.set(tool.name, tool), on: (name: string, fn: any) => hooks.set(name, fn),
    registerCommand: (name: string, command: any) => commands.set(name, command) } as any, {
    root, adapter: {
      domainId: "quantities_test",
      describe: () => ({ taskPrompt: "", nativeTools: [{ name: "submit_candidate" }], unitName: "unit", budgets: {} }),
      onInput: (raw: any) => [{ unitId: 1, actor: "system", kind: "input", payload: { goalSummary: "task", ...raw } }],
      onReceipt: () => [],
      closeUnit: () => ({ unitId: 1, valid: true, done: false, failures: 0, provenance: "evaluator", summary: "settled" }),
    },
    reviewPrompt: "ADAPT review", prime: [true, true, true, true], evolutionEnabled: true,
    submission: { name: "submit_candidate", detailsKey: "candidate" }, queryMarker: "## Current task query",
    workspacePolicy: { workspaceRoot, enableWorkTool: false },
    ...extra,
  } as PiHostOptions);
  let sequence = 0;
  async function input() {
    appendFileSync(join(root, "public-events.jsonl"),
      JSON.stringify({ sequence: ++sequence, type: "input", task: { target: "x.py" } }) + "\n");
    await commands.get("_cognitive_sync").handler(String(sequence));
  }
  const spend = (totalTokens: number) => hooks.get("message_end")(
    { message: { role: "assistant", model: "fixture", usage: { totalTokens } } }, {});
  const prompt = async () => (await hooks.get("before_agent_start")({ systemPrompt: "BASE" },
    { model: { id: "fixture", provider: "fixture" }, thinkingLevel: "off" })).systemPrompt as string;
  const publish = async (op: string, args: Record<string, unknown>) => {
    const published = await tools.get("reflect_component").execute(`${op}-${args.name}`, { op, scope: "run", ...args });
    assert.ok(!published.isError, JSON.stringify(published));
  };
  return { input, spend, prompt, publish };
}

const economicsBlock = (prompt: string) => prompt.slice(prompt.indexOf("[Unit Economics]")).split("\n").slice(0, 4).join("\n");

test("L2-1 the unit economics block reports unit tokens, cumulative tokens against the budget, and the ADAPT share", async t => {
  const h = host(t, { tokenBudget: 1000 }, 300);
  await h.input();
  await h.spend(100);
  const block = economicsBlock(await h.prompt());
  assert.match(block, /unit_tokens=100; cumulative_tokens=400\/1000; adapt_token_share=75\.0%/, block);
});

test("L2-1 the control plane token budget is the limit when it is the one set", async t => {
  const h = host(t, { controlBudgets: { maxTotalTokens: 5000 } });
  await h.input();
  await h.spend(100);
  const block = economicsBlock(await h.prompt());
  assert.match(block, /unit_tokens=100; cumulative_tokens=100\/5000; adapt_token_share=0\.0%/, block);
});

test("L2-1 with nothing spent and no budget the share is reported as unavailable", async t => {
  const h = host(t);
  await h.input();
  const block = economicsBlock(await h.prompt());
  assert.match(block, /unit_tokens=0; cumulative_tokens=0; adapt_token_share=no_tokens_recorded/, block);
});

test("L2-2 a snapshot with no signals still renders every category", () => {
  const root = mkdtempSync(join(tmpdir(), "quantities-zero-"));
  const state = new core.ContinuityStateStore(join(root, "state.json"), {
    facts: new core.FactLedger(join(root, "facts.json")), episodes: new core.EpisodeStore(join(root, "episodes.json")) });
  const rendered = core.renderDiagnosticSummary(
    core.diagnosticSnapshot({ log: new core.EventLog(join(root, "events.jsonl")), continuity: state.snapshot() }));
  rmSync(root, { force: true, recursive: true });
  for (const name of ["repeated_actions", "no_progress", "invalid_units", "unverified_memories", "contradicted",
    "revised_unsupported_memories", "open_questions", "unprechecked_failures", "unused_shown",
    "failing_tools"]) {
    assert.match(rendered, new RegExp(`(?:^| )(?:${name})=0(?: |$)`), `${name} missing from ${JSON.stringify(rendered)}`);
  }
});

test("L2-3 the TASK prompt names what was counted, not the host's judgement of it", async t => {
  const h = host(t);
  await h.input();
  const memory = { kind: "memory", name: "note", summary: "a note" };
  await h.publish("define", { ...memory, body: "first" });
  await h.publish("redefine", { ...memory, body: "second" });
  const prompt = await h.prompt();
  assert.deepEqual(prompt.match(/\S*(?:hardened|churning|prose_only|proseOnly)\S*/gi), null,
    "the TASK prompt must not carry host value-judgements");
  assert.match(prompt, /revised_unsupported_memories=1/);
});
