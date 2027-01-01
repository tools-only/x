import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { installPiHost, type PiHostOptions } from "../packages/cognitive-harness/src/kernel/host_pi.ts";

function makeHost(root: string) {
  const tools = new Map<string, any>();
  const hooks = new Map<string, any>();
  const commands = new Map<string, any>();
  const pi: any = {
    registerTool: (tool: any) => tools.set(tool.name, tool),
    on: (name: string, fn: any) => hooks.set(name, fn),
    registerCommand: (name: string, command: any) => commands.set(name, command),
  };
  const workspaceRoot = join(root, "ws");
  mkdirSync(workspaceRoot, { recursive: true });
  const statusOf = (raw: any) => (raw.receipt ?? raw).status;
  const options: PiHostOptions = {
    root,
    adapter: {
      domainId: "signal_view_clock_test",
      describe: () => ({
        taskPrompt: "optimize solver",
        nativeTools: [{ name: "submit_candidate" }],
        unitName: "unit",
        budgets: {},
        defaultEvolution: { mode: "on_events", onEvents: ["invalid"], maxRounds: 10 },
        wiredControlKeys: ["parentSelection", "unitTurnBudget", "phase"],
      }),
      onInput: (raw: any) => [{ unitId: raw?.iteration ?? 1, actor: "system", kind: "input", payload: { goalSummary: "optimize", ...raw } }],
      onReceipt: (raw: any) => [{
        unitId: raw?.iteration ?? 1, actor: "system", kind: "receipt",
        payload: { ...(raw.receipt ?? raw), valid: statusOf(raw) === "executed" },
      }],
      closeUnit: (raw: any) => ({
        unitId: raw?.iteration ?? 1, valid: statusOf(raw) === "executed", done: false,
        failures: statusOf(raw) === "executed" ? 0 : 1, provenance: "evaluator", summary: "settled",
      }),
    },
    reviewPrompt: "ADAPT review",
    prime: [true, true, true, true],
    evolutionEnabled: true,
    dossierMode: "compact_dual_track",
    submission: { name: "submit_candidate", detailsKey: "candidate" },
    queryMarker: "## Current task query",
    workspacePolicy: { workspaceRoot, enableWorkTool: false, enablePythonTool: false },
  };
  installPiHost(pi, options);
  return { root, tools, hooks, commands };
}

type Host = ReturnType<typeof makeHost>;

async function sync(host: Host, event: Record<string, unknown> & { sequence: number }) {
  appendFileSync(join(host.root, "public-events.jsonl"), JSON.stringify(event) + "\n");
  await host.commands.get("_cognitive_sync").handler(String(event.sequence));
}

/** One unit: input at `sequence`, receipt at `sequence + 1`. */
async function unit(host: Host, sequence: number, iteration: number) {
  await sync(host, { sequence, type: "input", task: { prompt: "opt", iteration } });
  const submitted = await host.tools.get("submit_candidate").execute(`call-${sequence}`, { action: { answer: "v" } });
  await sync(host, { sequence: sequence + 1, type: "receipt", receipt: {
    status: "rejected", valid: false, action_id: String(submitted.details.action_id), episode_complete: true, iteration,
  } });
}

async function publish(host: Host, defines: Array<Record<string, unknown>>) {
  let step = 0;
  const call = (name: string, args: Record<string, unknown>) => ({
    role: "assistant", stopReason: "toolUse", usage: { input: 10, output: 10 },
    content: [{ type: "toolCall", id: `adapt_${step}`, name, arguments: args }],
  });
  await host.commands.get("_cognitive_adapt").handler("", {
    model: { id: "mock-model", provider: "mock" },
    thinkingLevel: "off",
    modelRegistry: { streamSimple: () => ({ result: async () => {
      const define = defines[step++];
      return define ? call("reflect_component", { op: "define", ...define })
        : call("finish_evolution", { decision: "evolved", note: "published" });
    } }) },
  });
}

/** The evolve trigger is recorded verbatim, which makes the view the workflow saw observable. Reading
 *  the fields by name here also puts them through the publish gate's type check against the ABI. */
const reportSignals = [
  "// workflow-ts-v1",
  "export async function solveStep(ctx) {",
  "  const view = ctx.signals();",
  "  const clocks = Object.keys(view).map(name => [view[name].sequence, view[name].version, view[name].firedThisUnit]);",
  "  await ctx.step({ instruction: 'report' });",
  "  await ctx.evolve({ trigger: JSON.stringify({ view, clocks }) });",
  "  return { ok: true };",
  "}",
].join("\n");

const detector = (name: string, fired: string) => ({
  kind: "tool", name, role: "digest", summary: "detector",
  body: `def ${name}(args):\n    return {'fired': ${fired}}\n`,
});

const workflow = { kind: "orchestration", name: "signal_wf", summary: "report signals", body: reportSignals };

const views = (host: Host): Array<Record<string, any>> =>
  readFileSync(join(host.root, "process-evidence.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line))
    .filter(event => event.type === "workflow_evolve_request").map(event => JSON.parse(event.trigger).view);

test("a live detector's entry carries its run's sequence and version, and firedThisUnit follows the unit in flight", async () => {
  const host = makeHost(mkdtempSync(join(tmpdir(), "signal-clock-live-")));
  await unit(host, 1, 1);
  await publish(host, [
    detector("once_detector", "args['task'].get('iteration') == 2"),
    detector("quiet_detector", "False"),
    workflow,
  ]);
  await unit(host, 3, 2);
  await unit(host, 5, 3);

  const [firing, later] = views(host);
  assert.deepEqual(firing!.once_detector, { role: "digest", version: 1, sequence: 3, status: "ok",
    output: { fired: true }, fires: 1, firedAt: [3], firedThisUnit: true });
  // It ran again on unit 3's input, so the run is current while its last firing is not.
  assert.deepEqual(later!.once_detector, { role: "digest", version: 1, sequence: 5, status: "ok",
    output: { fired: false }, fires: 1, firedAt: [3], firedThisUnit: false });
  // No recorded firing: nothing to compare, so the whole fire history is absent.
  assert.deepEqual(later!.quiet_detector, { role: "digest", version: 1, sequence: 5, status: "ok", output: { fired: false } });
  await host.hooks.get("session_shutdown")?.({});
});

test("a detector whose latest output was cleared keeps its fire history and carries no sequence or version", async () => {
  const host = makeHost(mkdtempSync(join(tmpdir(), "signal-clock-cleared-")));
  await unit(host, 1, 1);
  await publish(host, [detector("gone_detector", "args['task'].get('iteration') in (2, 3)"), workflow]);
  await unit(host, 3, 2);
  // The host holds six latest outputs, so six later detectors push this one's out on every event.
  for (let i = 0; i < 6; i++) {
    const defined = await host.tools.get("reflect_component").execute(`filler-${i}`, { op: "define", ...detector(`filler_${i}`, "False") });
    assert.equal(Boolean(defined.isError), false, JSON.stringify(defined));
  }
  await unit(host, 5, 3);
  await unit(host, 7, 4);

  const [live, clearedFiring, clearedLater] = views(host);
  assert.deepEqual(live!.gone_detector, { role: "digest", version: 1, sequence: 3, status: "ok",
    output: { fired: true }, fires: 1, firedAt: [3], firedThisUnit: true });
  // deepEqual rejects extra keys, so these also pin that sequence, version and output are absent.
  assert.deepEqual(clearedFiring!.gone_detector, { role: "digest", status: "ok", fires: 2, firedAt: [3, 5], firedThisUnit: true });
  assert.deepEqual(clearedLater!.gone_detector, { role: "digest", status: "ok", fires: 2, firedAt: [3, 5], firedThisUnit: false });
  await host.hooks.get("session_shutdown")?.({});
});
