import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { installPiHost, type PiHostOptions } from "../packages/cognitive-harness/src/kernel/host_pi.ts";

test("state_update and proposal_* process events are mirrored into the EventLog", async () => {
  const root = mkdtempSync(join(tmpdir(), "decision-mirror-"));
  const tools = new Map<string, any>();
  const commands = new Map<string, any>();
  const pi: any = {
    registerTool: (tool: any) => tools.set(tool.name, tool),
    on: () => {},
    registerCommand: (name: string, command: any) => commands.set(name, command),
  };
  const options: PiHostOptions = {
    root, adapter: {
      domainId: "decision_mirror_test",
      describe: () => ({ taskPrompt: "", nativeTools: [{ name: "submit_candidate" }], unitName: "unit", budgets: {} }),
      onInput: (raw: any) => [{ unitId: 1, actor: "system", kind: "input", payload: { goalSummary: "task", ...raw } }],
      onReceipt: (raw: any) => [{ unitId: 1, actor: "system", kind: "receipt", payload: { ...(raw.receipt ?? raw), valid: false } }],
      closeUnit: () => ({ unitId: 1, valid: false, done: false, failures: 1, provenance: "evaluator", summary: "settled" }),
    },
    reviewPrompt: "ADAPT review",
    prime: [true, true, true, true],
    evolutionEnabled: true,
    submission: { name: "submit_candidate", detailsKey: "candidate" },
    queryMarker: "## Current task query",
  };
  installPiHost(pi, options);
  const publicPath = join(root, "public-events.jsonl");
  appendFileSync(publicPath, JSON.stringify({ sequence: 1, type: "input", task: { target: "x.py" } }) + "\n");
  await commands.get("_cognitive_sync").handler("1");
  const submitted = await tools.get("submit_candidate").execute("s1", { action: { answer: "x" } });
  appendFileSync(publicPath, JSON.stringify({ sequence: 2, type: "receipt",
    receipt: { action_id: submitted.details.action_id, status: "executed", episode_complete: true } }) + "\n");
  await commands.get("_cognitive_sync").handler("2");

  const updated = await tools.get("update_task_state").execute("u1", { hypothesis: "H1", evidence_refs: ["seq:2"] });
  assert.equal(Boolean(updated.isError), false, JSON.stringify(updated));
  await commands.get("_cognitive_adapt").handler("", { model: { id: "fixture", provider: "fixture" }, modelRegistry: {
    streamSimple: () => ({ result: async () => ({ stopReason: "toolUse", usage: {}, content: [
      { type: "toolCall", id: "fin", name: "finish_evolution", arguments: { decision: "no_change", note: "n",
        next_experiment: { hypothesis: "h", test: "t", expected: "e" } } },
    ] }) }),
  } });

  const jsonl = (name: string) => readFileSync(join(root, name), "utf8").trim().split("\n").map(line => JSON.parse(line));
  const cited = jsonl("process-evidence.jsonl").filter(event => event.type === "state_update" || event.type.startsWith("proposal_"));
  const mirrored = jsonl("events.jsonl").filter(event => event.kind === "decision");
  assert.deepEqual(mirrored.map(event => event.payload), cited);

  const update = mirrored.find(event => event.payload.type === "state_update" && event.payload.fields.includes("hypothesis"));
  assert.ok(update, "state_update with evidence_refs must reach the EventLog");
  assert.deepEqual(update.payload.evidence_refs, ["seq:2"]);
  assert.equal(update.payload.sequence, 2);
  assert.equal(update.actor, "task");
  const created = mirrored.find(event => event.payload.type === "proposal_created");
  assert.ok(created, "proposal_created must reach the EventLog");
  assert.equal(created.payload.sequence, 2);
  assert.equal(created.actor, "task");

  const fileLine = cited.find(event => event.type === "state_update" && event.fields.includes("hypothesis"));
  assert.deepEqual(Object.keys(fileLine), ["sequence", "unit_id", "actor", "timestamp", "type", "fields", "evidence_refs"]);
});
