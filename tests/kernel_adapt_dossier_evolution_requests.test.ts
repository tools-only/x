import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { installPiHost, type PiHostOptions } from "../packages/cognitive-harness/src/kernel/host_pi.ts";

// Same minimal host shape as kernel_adapt_dossier_assembly.test.ts, reused here to reach a real
// ADAPT boundary and read the dossier actually delivered to the review model, rather than calling
// the (unexported-from-tests-friendly) buildCompactDossier with a hand-built `system`/`boundary` input.
function host(t: TestContext, overrides: Partial<PiHostOptions> = {}) {
  const root = mkdtempSync(join(tmpdir(), "dossier-evo-req-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const workspaceRoot = join(root, "workspace");
  mkdirSync(workspaceRoot, { recursive: true });
  const tools = new Map<string, any>(), commands = new Map<string, any>();
  installPiHost({ registerTool: (tool: any) => tools.set(tool.name, tool), on: () => {},
    registerCommand: (name: string, command: any) => commands.set(name, command) } as any, {
    root, adapter: {
      domainId: "dossier_evo_req_test",
      describe: () => ({ taskPrompt: "", nativeTools: [{ name: "submit_candidate" }], unitName: "unit", budgets: {} }),
      onInput: (raw: any) => [{ unitId: 1, actor: "system", kind: "input", payload: { goalSummary: "task", ...raw } }],
      onReceipt: (raw: any) => [{ unitId: 1, actor: "system", kind: "receipt",
        payload: { ...(raw.receipt ?? raw), valid: (raw.receipt ?? raw).status === "executed" } }],
      closeUnit: (raw: any) => ({ unitId: 1, valid: (raw.receipt ?? raw).status === "executed", done: false,
        failures: 0, provenance: "evaluator", summary: "settled" }),
    },
    reviewPrompt: "ADAPT review", prime: [true, true, true, true], evolutionEnabled: true,
    submission: { name: "submit_candidate", detailsKey: "candidate" }, queryMarker: "## Current task query",
    workspacePolicy: { workspaceRoot, enableWorkTool: false },
    ...overrides,
  } as PiHostOptions);
  const rows = (file: string) => readFileSync(join(root, file), "utf8").trim().split("\n").map(line => JSON.parse(line));
  return { root, tools, commands, rows };
}

test("a task_evolution_requested event without a diagnostic_ref reaches the ADAPT dossier's evolution_requests section, with diagnostic_ref_resolved:false surviving omitEmpty", async t => {
  const { root, tools, commands, rows } = host(t);
  const append = (event: object) => appendFileSync(join(root, "public-events.jsonl"), JSON.stringify(event) + "\n");

  append({ sequence: 1, type: "input", task: { target: "x.py" } });
  await commands.get("_cognitive_sync").handler("1");

  // request_evolution with no diagnostic_ref: diagnostic_ref_present/resolved must both be false,
  // the request still schedules, and would_block is recorded as true.
  const requested = await tools.get("request_evolution").execute("req1", { reason: "want a look at the plateau" });
  assert.equal(Boolean(requested.isError), false, JSON.stringify(requested));
  assert.equal(JSON.parse(requested.content[0].text).scheduled, true);

  const action = await tools.get("submit_candidate").execute("a1", { action: { answer: "a" } });
  assert.ok(!action.isError, JSON.stringify(action));
  append({ sequence: 2, type: "receipt", receipt: { action_id: action.details.action_id, action: { answer: "a" },
    status: "executed", episode_complete: true, run_complete: false, score: 1 } });
  await commands.get("_cognitive_sync").handler("2");
  assert.equal(JSON.parse(readFileSync(join(root, "sync-2.json"), "utf8")).adapt_due, true);

  const requestedEvents = rows("process-evidence.jsonl").filter((event: any) => event.type === "task_evolution_requested");
  assert.equal(requestedEvents.length, 1);
  assert.equal(requestedEvents[0].diagnostic_ref_present, false);
  assert.equal(requestedEvents[0].diagnostic_ref_resolved, false);
  assert.equal(requestedEvents[0].would_block, true);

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
  const entries = dossier.evolution_requests;
  assert.ok(Array.isArray(entries) && entries.length > 0,
    `expected an evolution_requests section in the dossier, got keys: ${JSON.stringify(Object.keys(dossier))}`);
  const entry = entries.find((e: any) => e.reason === "want a look at the plateau");
  assert.ok(entry, `expected the recorded request to be rendered: ${JSON.stringify(entries)}`);
  assert.equal(entry.diagnostic_ref, undefined, "no ref was supplied, so the key must be omitted");
  assert.ok("diagnostic_ref_resolved" in entry,
    `diagnostic_ref_resolved:false must survive omitEmpty, got ${JSON.stringify(entry)}`);
  assert.equal(entry.diagnostic_ref_resolved, false);
});
