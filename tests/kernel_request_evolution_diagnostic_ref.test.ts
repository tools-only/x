import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { installPiHost, type PiHostOptions } from "../packages/cognitive-harness/src/kernel/host_pi.ts";

function makeHost(root: string) {
  const tools = new Map<string, any>();
  const commands = new Map<string, any>();
  const pi: any = {
    registerTool: (tool: any) => tools.set(tool.name, tool),
    on: () => {},
    registerCommand: (name: string, command: any) => commands.set(name, command),
  };
  const options: PiHostOptions = {
    root, adapter: {
      domainId: "diag_ref_test",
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
  return { tools, commands };
}

async function request(args: Record<string, unknown>) {
  const root = mkdtempSync(join(tmpdir(), "diag-ref-"));
  const { tools, commands } = makeHost(root);
  appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 1, type: "input", task: { target: "x.py" } }) + "\n");
  await commands.get("_cognitive_sync").handler("1");
  const submitted = await tools.get("submit_candidate").execute("s1", { action: { answer: "x" } });
  appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 2, type: "receipt",
    receipt: { action_id: submitted.details.action_id, status: "executed", episode_complete: true } }) + "\n");
  await commands.get("_cognitive_sync").handler("2");
  const response = await tools.get("request_evolution").execute("r1", args);
  assert.equal(Boolean(response.isError), false, JSON.stringify(response));
  const events = readFileSync(join(root, "process-evidence.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  const recorded = events.filter(event => event.type === "task_evolution_requested");
  assert.equal(recorded.length, 1);
  return { response: JSON.parse(response.content[0].text), event: recorded[0] };
}

test("a diagnostic_ref naming a live signal is recorded as resolved", async () => {
  const { response, event } = await request({ reason: "the evaluator rejected the unit", diagnostic_ref: "invalid_units" });
  assert.equal(response.scheduled, true);
  assert.equal(event.diagnostic_ref_present, true);
  assert.equal(event.diagnostic_ref_resolved, true);
  assert.equal(event.would_block, false);
});

test("an unmatched diagnostic_ref is still scheduled and marked would_block", async () => {
  for (const ref of ["no_such_signature", "repeated_actions"]) {
    const { response, event } = await request({ reason: "want a look", diagnostic_ref: ref });
    assert.equal(response.scheduled, true);
    assert.equal(event.diagnostic_ref_present, true);
    assert.equal(event.diagnostic_ref_resolved, false, ref);
    assert.equal(event.would_block, true);
  }
});

test("a request without diagnostic_ref is still scheduled and marked would_block", async () => {
  const { response, event } = await request({ reason: "want a look" });
  assert.equal(response.scheduled, true);
  assert.equal(event.diagnostic_ref_present, false);
  assert.equal(event.diagnostic_ref_resolved, false);
  assert.equal(event.would_block, true);
});

// The workflow codemode evolve({ trigger?, focus?, diagnostic_ref? }) inside beforeSubmit shares
// resolveDiagnosticRef with the request_evolution tool above. Unlike that tool, its scheduling result
// is only observable from inside the workflow script itself, so the fixture's beforeSubmit always
// rejects and encodes ctx.evolve()'s return value into the rejection reason to surface it.
function makeWorkflowHost(root: string) {
  const tools = new Map<string, any>();
  const commands = new Map<string, any>();
  const pi: any = {
    registerTool: (tool: any) => tools.set(tool.name, tool),
    on: () => {},
    registerCommand: (name: string, command: any) => commands.set(name, command),
  };
  const options: PiHostOptions = {
    root, adapter: {
      domainId: "diag_ref_workflow_test",
      describe: () => ({ taskPrompt: "", nativeTools: [{ name: "submit_candidate" }], unitName: "unit", budgets: {} }),
      onInput: (raw: any) => [{ unitId: raw?.iteration ?? 1, actor: "system", kind: "input", payload: { goalSummary: "task", ...raw } }],
      onReceipt: (raw: any) => [{ unitId: raw?.iteration ?? 1, actor: "system", kind: "receipt",
        payload: { ...(raw.receipt ?? raw), valid: (raw.receipt ?? raw).status === "executed" } }],
      closeUnit: (raw: any) => ({ unitId: raw?.iteration ?? 1, valid: (raw.receipt ?? raw).status === "executed", done: false,
        failures: (raw.receipt ?? raw).status === "executed" ? 0 : 1, provenance: "evaluator", summary: "settled" }),
    },
    reviewPrompt: "ADAPT review",
    prime: [true, true, true, true],
    evolutionEnabled: true,
    submission: { name: "submit_candidate", detailsKey: "candidate" },
    queryMarker: "## Current task query",
  };
  installPiHost(pi, options);
  return { tools, commands };
}

/** EVOLVE:<json(ctx.evolve() result)> parsed out of a beforeSubmit rejection reason. */
function parseEvolveMarker(text: string) {
  const marker = "EVOLVE:";
  assert.ok(text.startsWith(marker), text);
  return JSON.parse(text.slice(marker.length));
}

test("workflow evolve() with a diagnostic_ref that resolves is scheduled and not would_block", async () => {
  const root = mkdtempSync(join(tmpdir(), "diag-ref-wf-"));
  const { tools, commands } = makeWorkflowHost(root);

  // Unit 1: plain rejection (no gating workflow yet) raises consecutive invalid units to 1.
  appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 1, type: "input", task: { iteration: 1 } }) + "\n");
  await commands.get("_cognitive_sync").handler("1");
  const first = await tools.get("submit_candidate").execute("u1", { action: { answer: "x" } });
  assert.equal(Boolean(first.isError), false, JSON.stringify(first));
  appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 2, type: "receipt",
    receipt: { action_id: first.details.action_id, status: "rejected", episode_complete: true, iteration: 1 } }) + "\n");
  await commands.get("_cognitive_sync").handler("2");

  const published = await tools.get("reflect_component").execute("pub-wf", {
    op: "define", kind: "orchestration", name: "evolve_gate", summary: "gate that always asks for a review",
    body: [
      "// workflow-ts-v1",
      "export async function beforeSubmit(candidate, ctx) {",
      "  const r = await ctx.evolve({ trigger: 'diag_check', diagnostic_ref: 'invalid_units' });",
      "  return { ok: false, reason: 'EVOLVE:' + JSON.stringify(r) };",
      "}",
    ].join("\n"),
  });
  assert.equal(Boolean(published.isError), false, JSON.stringify(published));

  // Unit 2: the gated submission is itself still rejected by this fixture's beforeSubmit, but the
  // evolve() call inside it must report scheduled, not blocked.
  appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 3, type: "input", task: { iteration: 2 } }) + "\n");
  await commands.get("_cognitive_sync").handler("3");
  const gated = await tools.get("submit_candidate").execute("u2", { action: { answer: "y" } });
  assert.equal(Boolean(gated.isError), true, "the workflow always rejects in this fixture");
  const evolveResult = parseEvolveMarker(String(gated.content[0].text));
  assert.equal(evolveResult.ok, true);
  assert.equal(evolveResult.value.scheduled, true);

  const events = readFileSync(join(root, "process-evidence.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  const recorded = events.filter(event => event.type === "task_evolution_requested");
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].diagnostic_ref, "invalid_units");
  assert.equal(recorded[0].diagnostic_ref_present, true);
  assert.equal(recorded[0].diagnostic_ref_resolved, true);
  assert.equal(recorded[0].would_block, false);
});

test("workflow evolve() without a diagnostic_ref is still scheduled and marked would_block", async () => {
  const root = mkdtempSync(join(tmpdir(), "diag-ref-wf-none-"));
  const { tools, commands } = makeWorkflowHost(root);

  const published = await tools.get("reflect_component").execute("pub-wf", {
    op: "define", kind: "orchestration", name: "evolve_gate", summary: "gate that always asks for a review",
    body: [
      "// workflow-ts-v1",
      "export async function beforeSubmit(candidate, ctx) {",
      "  const r = await ctx.evolve({ trigger: 'diag_check' });",
      "  return { ok: false, reason: 'EVOLVE:' + JSON.stringify(r) };",
      "}",
    ].join("\n"),
  });
  assert.equal(Boolean(published.isError), false, JSON.stringify(published));

  appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 1, type: "input", task: { iteration: 1 } }) + "\n");
  await commands.get("_cognitive_sync").handler("1");
  const gated = await tools.get("submit_candidate").execute("u1", { action: { answer: "x" } });
  assert.equal(Boolean(gated.isError), true, "the workflow always rejects in this fixture");
  const evolveResult = parseEvolveMarker(String(gated.content[0].text));
  assert.equal(evolveResult.ok, true);
  assert.equal(evolveResult.value.scheduled, true);

  const events = readFileSync(join(root, "process-evidence.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  const recorded = events.filter(event => event.type === "task_evolution_requested");
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].diagnostic_ref, undefined);
  assert.equal(recorded[0].diagnostic_ref_present, false);
  assert.equal(recorded[0].diagnostic_ref_resolved, false);
  assert.equal(recorded[0].would_block, true);
});
