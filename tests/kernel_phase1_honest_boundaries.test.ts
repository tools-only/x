import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import * as core from "../packages/cognitive-harness/src/index.ts";
import { installPiHost, type PiHostOptions } from "../packages/cognitive-harness/src/kernel/host_pi.ts";

function makeMinimalHost(root: string, overrides: Partial<PiHostOptions> = {}) {
  const tools = new Map<string, any>();
  const hooks = new Map<string, any>();
  const commands = new Map<string, any>();
  const pi: any = {
    registerTool: (tool: any) => tools.set(tool.name, tool),
    on: (name: string, fn: any) => hooks.set(name, fn),
    registerCommand: (name: string, command: any) => commands.set(name, command),
  };
  const options: PiHostOptions = {
    root,
    adapter: {
      domainId: "phase1_test",
      describe: () => ({
        taskPrompt: "optimize",
        nativeTools: [{ name: "submit_candidate" }],
        unitName: "unit",
        budgets: {},
        defaultEvolution: { mode: "on_events", onEvents: ["invalid"], maxRounds: 4 },
        wiredControlKeys: ["phase", "unitTurnBudget", "factPriorityOrder"],
      }),
      onInput: (raw: any) => [{ unitId: raw?.iteration ?? 1, actor: "system", kind: "input", payload: { goalSummary: "optimize", ...raw } }],
      onReceipt: (raw: any) => [{
        unitId: raw?.iteration ?? 1,
        actor: "system",
        kind: "receipt",
        payload: { ...(raw.receipt ?? raw), valid: (raw.receipt ?? raw).status === "executed" },
      }],
      closeUnit: (raw: any) => ({
        unitId: raw?.iteration ?? 1,
        valid: (raw.receipt ?? raw).status === "executed",
        done: false,
        failures: (raw.receipt ?? raw).status === "executed" ? 0 : 1,
        provenance: "evaluator",
        summary: String((raw.receipt ?? raw).summary ?? "settled"),
      }),
    },
    reviewPrompt: "ADAPT review",
    prime: [true, true, true, true],
    evolutionEnabled: true,
    submission: { name: "submit_candidate", detailsKey: "candidate" },
    queryMarker: "## Current task query",
    ...overrides,
  };
  installPiHost(pi, options);
  return { tools, hooks, commands };
}

test("Phase 1: ContinuityStateStore honors custom factPriorityOrder in anchors() and truncated render()", () => {
  const dir = mkdtempSync(join(tmpdir(), "phase1-continuity-"));
  const facts = new core.FactLedger(join(dir, "facts.json"));
  const episodes = new core.EpisodeStore(join(dir, "episodes.json"));
  const store = new core.ContinuityStateStore(join(dir, "continuity.json"), { facts, episodes });
  facts.record({ scope: "run", kind: "refuted", key: "r1", text: "refuted claim " + "R".repeat(200), step: 1 });
  facts.record({ scope: "run", kind: "hypothesis", key: "h1", text: "hypothesis claim " + "H".repeat(200), step: 2 });
  facts.record({ scope: "run", kind: "confirmed", key: "c1", text: "confirmed claim " + "C".repeat(200), step: 3 });

  // Default anchors order keeps refuted before hypothesis.
  const defaultAnchors = JSON.parse(store.anchors());
  assert.equal(defaultAnchors.facts[0].kind, "refuted");

  // Custom order puts hypothesis first in anchors().
  const customAnchors = JSON.parse(store.anchors({ priorityOrder: ["hypothesis", "confirmed"] }));
  assert.equal(customAnchors.facts[0].kind, "hypothesis");

  // Intent changed 2026-12-30: this assertion used to be "default order omits hypothesis", which the
  // kind filter achieved by deleting the category regardless of budget. The architecture review
  // classified that as a "do not filter" violation, so priorityOrder now orders only and the budget
  // alone decides visibility. Default order must therefore rank refuted ahead of hypothesis without
  // removing it when both fit.
  const defaultTruncated = store.render(700);
  assert.ok(defaultTruncated.includes("[refuted]"));
  assert.ok(defaultTruncated.includes("[hypothesis]"), `a lower-priority kind must not be deleted:\n${defaultTruncated}`);
  assert.ok(defaultTruncated.indexOf("[refuted]") < defaultTruncated.indexOf("[hypothesis]"),
    `refuted must outrank hypothesis under the default order:\n${defaultTruncated}`);

  // A budget that cannot hold every fact drops the lowest-priority one on cost, not on kind.
  const tightTruncated = store.render(420);
  assert.ok(tightTruncated.includes("[refuted]"));
  assert.ok(!tightTruncated.includes("[hypothesis]"), `expected hypothesis priced out, not filtered:\n${tightTruncated}`);

  // Truncated render() with custom priorityOrder promotes hypothesis into the rendered output.
  const customTruncated = store.render(700, { priorityOrder: ["hypothesis", "confirmed"] });
  assert.ok(customTruncated.includes("[hypothesis]"), `expected [hypothesis] in:\n${customTruncated}`);
  assert.ok(!customTruncated.includes("[refuted]") || customTruncated.indexOf("[hypothesis]") < customTruncated.indexOf("[refuted]"));
});

test("Phase 1: host_pi wires factPriorityOrder from orchestration control into before_agent_start and records consumption", async () => {
  const root = mkdtempSync(join(tmpdir(), "phase1-fpo-host-"));
  const { tools, hooks, commands } = makeMinimalHost(root);
  appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 1, type: "input", task: { prompt: "go", iteration: 1 } }) + "\n");
  await commands.get("_cognitive_sync").handler("1");

  // Seed facts.json with a refuted and a hypothesis fact.
  const factsPath = join(root, "facts.json");
  const facts = new core.FactLedger(factsPath);
  facts.record({ scope: "run", kind: "refuted", key: "r1", text: "old refuted " + "X".repeat(120), step: 1 });
  facts.record({ scope: "run", kind: "hypothesis", key: "h1", text: "key hypothesis " + "Y".repeat(120), step: 2 });

  // Reload host pointing at same state isn't allowed; instead inject facts via the file written above
  // and publish an orchestration declaring factPriorityOrder: ["hypothesis", "confirmed"].
  await tools.get("reflect_component").execute("pub-ctrl", {
    op: "define",
    kind: "orchestration",
    name: "fact_order_ctrl",
    summary: "prioritize hypotheses",
    body: JSON.stringify({ policy: { controls: { factPriorityOrder: ["hypothesis", "confirmed"] } } }),
  });

  // Trigger a receipt so recomputeControls() picks up the declarative orchestration.
  const sub = await tools.get("submit_candidate").execute("s1", { candidate: { ok: true } });
  appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 2, type: "receipt", receipt: { action_id: sub.details.action_id, status: "executed", valid: true } }) + "\n");
  await commands.get("_cognitive_sync").handler("2");

  // Now start unit 2 and inspect systemPrompt + process-evidence.jsonl.
  appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 3, type: "input", task: { prompt: "go2", iteration: 2 } }) + "\n");
  await commands.get("_cognitive_sync").handler("3");
  const started = await hooks.get("before_agent_start")({ systemPrompt: "BASE" });
  assert.match(started.systemPrompt, /Active loop controls:.*factPriorityOrder=hypothesis,confirmed/);

  const processEvents = readFileSync(join(root, "process-evidence.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  const fpoConsumption = processEvents.find(event => event.type === "control_consumption" && event.control === "factPriorityOrder");
  assert.ok(fpoConsumption, "expected control_consumption for factPriorityOrder");
  assert.equal(fpoConsumption.changed_action, true);
  assert.equal(fpoConsumption.intervention, true);
});

test("Phase 1: componentAttribution separates exposed, manual invocation, automatic invocation, and intervention", async () => {
  const dir = mkdtempSync(join(tmpdir(), "phase1-evidence-"));
  const run = core.createSelfEvolutionSystem({
    adapter: {
      domainId: "ev_test",
      describe: () => ({ taskPrompt: "x", nativeTools: [], unitName: "u", budgets: {} }),
      onInput: () => [],
      onReceipt: () => [],
      closeUnit: (u: any) => ({ unitId: u, valid: true, done: false, failures: 0, provenance: "evaluator", summary: "ok" }),
    } as any,
    runDir: dir,
  });
  const tool = await run.publish({ kind: "tool", name: "inspector", body: "def inspector(a): return {'ok': True}", scope: "run" });
  run.append([
    { unitId: 1, actor: "task", kind: "component_exposure", payload: { component: tool } },
    { unitId: 1, actor: "task", kind: "bound_use", payload: { component: tool, ok: true, invoked: true, invocation_mode: "manual", intervened: false } },
    { unitId: 2, actor: "system", kind: "bound_use", payload: { component: tool, ok: true, via: "precheck", automatic: true, invoked: true, invocation_mode: "automatic", intervened: true, action_producing: true } },
    { unitId: 2, actor: "system", kind: "bound_use", payload: { component: tool, ok: true, via: "checker", automatic: true, invoked: true, invocation_mode: "automatic", intervened: false } },
  ]);
  const rows = run.componentAttribution(10);
  const row = rows.find(r => r.ref === `tool/inspector@v${tool.version}`);
  assert.ok(row);
  assert.equal(row.shown, 1);
  assert.equal(row.invocations, 3);
  assert.equal(row.invocations_manual, 1);
  assert.equal(row.invocations_automatic, 2);
  assert.equal(row.interventions, 1);
  assert.equal(row.action_producing, 1);
});

test("Phase 1: host_pi bare manual tool call records invoked manual and intervened=false", async () => {
  const root = mkdtempSync(join(tmpdir(), "phase1-manual-tool-"));
  const { tools, commands } = makeMinimalHost(root);
  appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 1, type: "input", task: { prompt: "go", iteration: 1 } }) + "\n");
  await commands.get("_cognitive_sync").handler("1");
  await tools.get("reflect_component").execute("pub-t", {
    op: "define",
    kind: "tool",
    name: "calc_double",
    summary: "double value",
    body: "def calc_double(args):\n    return {'v': args.get('x', 0) * 2}\n",
  });
  const callRes = await tools.get("calc_double").execute("c1", { args: { x: 21 } });
  assert.equal(callRes.isError, false);
  const events = readFileSync(join(root, "events.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  const useEvent = events.find(e => e.kind === "bound_use" && e.payload?.component?.name === "calc_double");
  assert.ok(useEvent, "expected bound_use for calc_double");
  assert.equal(useEvent.payload.invoked, true);
  assert.equal(useEvent.payload.invocation_mode, "manual");
  assert.equal(useEvent.payload.intervened, false);
  assert.equal(useEvent.payload.action_producing, undefined);
});
