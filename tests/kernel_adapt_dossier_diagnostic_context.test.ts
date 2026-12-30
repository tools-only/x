import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { installPiHost, type PiHostOptions } from "../packages/cognitive-harness/src/kernel/host_pi.ts";

// Same minimal host shape as kernel_adapt_dossier_evolution_requests.test.ts, but with a lockPeriodic
// default_evolution: the periodic path (`scheduleReason === "periodic_due"`) is the one P0 found
// carrying only `triggerSignals: ["periodic"]` -- a clock reading with no bottleneck in it.
function host(t: TestContext, overrides: Partial<PiHostOptions> = {}) {
  const root = mkdtempSync(join(tmpdir(), "dossier-diag-ctx-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const workspaceRoot = join(root, "workspace");
  mkdirSync(workspaceRoot, { recursive: true });
  const tools = new Map<string, any>(), commands = new Map<string, any>();
  let unitCounter = 0;
  installPiHost({ registerTool: (tool: any) => tools.set(tool.name, tool), on: () => {},
    registerCommand: (name: string, command: any) => commands.set(name, command) } as any, {
    root, adapter: {
      domainId: "dossier_diag_ctx_test",
      describe: () => ({ taskPrompt: "", nativeTools: [{ name: "submit_candidate" }], unitName: "unit", budgets: {} }),
      onInput: (raw: any) => [{ unitId: unitCounter + 1, actor: "system", kind: "input", payload: { goalSummary: "task", ...raw } }],
      onReceipt: (raw: any) => [{ unitId: unitCounter + 1, actor: "system", kind: "receipt",
        payload: { ...(raw.receipt ?? raw), valid: (raw.receipt ?? raw).status === "executed" } }],
      // A distinct unitId per call: close() returns the already-settled outcome for a repeated
      // unitId without appending a second unit_outcome event, which would silently collapse the two
      // units' diagnostics into one (invalid_units/failure_signatures both stuck at the first unit's).
      closeUnit: (raw: any) => {
        unitCounter++;
        const receipt = raw.receipt ?? raw;
        const valid = receipt.status === "executed";
        return { unitId: unitCounter, valid, done: false, failures: valid ? 0 : 1,
          provenance: "evaluator", summary: "settled", ...(valid ? {} : { failureSignature: "boom" }) };
      },
    },
    reviewPrompt: "ADAPT review", prime: [true, true, true, true], evolutionEnabled: true,
    submission: { name: "submit_candidate", detailsKey: "candidate" }, queryMarker: "## Current task query",
    workspacePolicy: { workspaceRoot, enableWorkTool: false },
    defaultEvolution: { mode: "periodic", everyNUnits: 2, lockPeriodic: true, maxRounds: 2 },
    ...overrides,
  } as PiHostOptions);
  const rows = (file: string) => readFileSync(join(root, file), "utf8").trim().split("\n").map(line => JSON.parse(line));

  async function unit(sequence: number, iteration: number, status: "rejected" | "executed") {
    appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence, type: "input", task: { iteration } }) + "\n");
    await commands.get("_cognitive_sync").handler(String(sequence));
    const action = await tools.get("submit_candidate").execute(`call-${sequence}`, { action: { answer: "a" } });
    assert.ok(!action.isError, JSON.stringify(action));
    appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({
      sequence: sequence + 1, type: "receipt",
      receipt: { action_id: action.details.action_id, status, episode_complete: true, run_complete: false, iteration },
    }) + "\n");
    await commands.get("_cognitive_sync").handler(String(sequence + 1));
  }
  return { root, tools, commands, rows, unit };
}

test("a lockPeriodic review boundary carries the diagnostic snapshot at due time into the ADAPT dossier without widening trigger_signals/trigger_mode", async t => {
  const { root, tools, commands, rows, unit } = host(t);

  // Two rejected units with the same failureSignature, so the diagnostic snapshot at the due boundary
  // is non-trivial (invalid_units=2, failure_signatures=1) rather than an all-zero line.
  await unit(1, 1, "rejected");
  const sync2 = JSON.parse(readFileSync(join(root, "sync-2.json"), "utf8"));
  assert.equal(sync2.adapt_due, false, "everyNUnits=2: the first unit must not open ADAPT yet");

  await unit(3, 2, "rejected");
  const sync4 = JSON.parse(readFileSync(join(root, "sync-4.json"), "utf8"));
  assert.equal(sync4.adapt_due, true, "the second unit closes the periodic boundary");

  // Regression: lockPeriodic's own triggerSignals/triggerMode must be untouched by this change --
  // the diagnostic snapshot must ride a separate field, never fold into the signal that routes the
  // review (demand_driven vs periodic_floor).
  assert.deepEqual(sync4.trigger_signals, ["periodic"]);
  assert.equal(sync4.trigger_mode, "periodic_floor");

  const decisions = rows("orchestration-decisions.jsonl");
  const dueDecision = decisions.find((d: any) => d.adapt_due === true);
  assert.ok(dueDecision, "expected a due orchestration decision");
  assert.deepEqual(dueDecision.trigger_signals, ["periodic"]);
  assert.equal(dueDecision.trigger_mode, "periodic_floor");

  const finish = [{ type: "toolCall", id: "fin", name: "finish_evolution", arguments: { decision: "no_change", note: "done" } }];
  let delivered = "";
  await commands.get("_cognitive_adapt").handler("", { model: { id: "fixture", provider: "fixture" }, modelRegistry: {
    streamSimple: (_model: any, request: any) => {
      if (!delivered) delivered = request.messages?.[0]?.content?.[0]?.text ?? request.messages?.[0]?.content ?? "";
      return { result: async () => ({ stopReason: "toolUse", usage: {}, content: finish }) };
    },
  } });
  assert.ok(delivered.length > 0, "the review must have received a dossier");

  const dossier = JSON.parse(delivered);
  assert.equal(typeof dossier.diagnostic_context, "string", `expected a diagnostic_context string, got keys: ${JSON.stringify(Object.keys(dossier))}`);
  assert.match(dossier.diagnostic_context, /^Diagnostics: /);
  // Existence/counts only (panel admission line, §6.6 #2): no ranking, no picked-out bottleneck name.
  assert.match(dossier.diagnostic_context, /\binvalid_units=2\b/);
  assert.match(dossier.diagnostic_context, /\bfailure_signatures=1\b/);
});
