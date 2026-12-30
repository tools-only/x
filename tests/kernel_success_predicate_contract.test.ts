import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SUCCESS_PREDICATE_FIELDS, installPiHost, normalizeSuccessPredicate, type PiHostOptions }
  from "../packages/cognitive-harness/src/index.ts";

function advertisedPredicateFields(): string[] {
  const root = mkdtempSync(join(tmpdir(), "pred-contract-"));
  const workspaceRoot = join(root, "workspace");
  mkdirSync(join(workspaceRoot, "work"), { recursive: true });
  const tools = new Map<string, any>();
  const pi: any = { registerTool: (tool: any) => tools.set(tool.name, tool), on: () => {}, registerCommand: () => {} };
  const options: PiHostOptions = {
    root,
    adapter: {
      domainId: "pred_contract",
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
    workspacePolicy: { workspaceRoot, branchesDir: join(workspaceRoot, "work"), enableWorkTool: false, enablePythonTool: false },
  };
  installPiHost(pi, options);
  const params: any = tools.get("reflect_component").parameters;
  return Object.keys(params.properties.success_predicate.properties);
}

test("the predicate the host advertises is the predicate the kernel accepts", () => {
  assert.deepEqual(advertisedPredicateFields().sort(), [...SUCCESS_PREDICATE_FIELDS].sort());
});

test("the tool description names every advertised predicate field", () => {
  const root = mkdtempSync(join(tmpdir(), "pred-desc-"));
  const workspaceRoot = join(root, "workspace");
  mkdirSync(join(workspaceRoot, "work"), { recursive: true });
  const tools = new Map<string, any>();
  const pi: any = { registerTool: (tool: any) => tools.set(tool.name, tool), on: () => {}, registerCommand: () => {} };
  installPiHost(pi, {
    root,
    adapter: {
      domainId: "pred_desc",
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
    workspacePolicy: { workspaceRoot, branchesDir: join(workspaceRoot, "work"), enableWorkTool: false, enablePythonTool: false },
  } as PiHostOptions);
  const description: string = tools.get("reflect_component").description;
  const missing = SUCCESS_PREDICATE_FIELDS.filter(field => !description.includes(field));
  assert.deepEqual(missing, [], `description omits: ${missing.join(", ")}`);
});

test("a misspelled predicate field is rejected rather than silently dropped", () => {
  assert.throws(
    () => normalizeSuccessPredicate({ metric: "score", direction: "increase", targett: 0.9 }),
    /unknown field\(s\): targett/,
  );
  const kept = normalizeSuccessPredicate({ metric: "score", direction: "increase", target: 0.9, min_delta: 0.05 });
  assert.equal(kept?.target, 0.9);
  assert.equal(kept?.min_delta, 0.05);
});
