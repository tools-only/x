import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { LayeredComponents } from "../packages/cognitive-harness/src/arc_layered_components.ts";
import { installPiHost, type PiHostOptions } from "../packages/cognitive-harness/src/kernel/host_pi.ts";

// What consult hands back from a child session, what it hands down to an isolated child, and what
// it writes about the child's work.

function makeHost(overrides: Partial<PiHostOptions> & { root: string; workspaceRoot: string }) {
  const tools = new Map<string, any>();
  const hooks = new Map<string, any>();
  const commands = new Map<string, any>();
  const pi: any = {
    registerTool: (tool: any) => tools.set(tool.name, tool),
    on: (name: string, fn: any) => hooks.set(name, fn),
    registerCommand: (name: string, command: any) => commands.set(name, command),
  };
  const { root, workspaceRoot, ...rest } = overrides;
  installPiHost(pi, {
    root,
    adapter: {
      domainId: "dsl_test",
      describe: () => ({ taskPrompt: "", nativeTools: [{ name: "submit_candidate" }], unitName: "unit", budgets: {} }),
      onInput: (raw: any) => [{ unitId: 1, actor: "system", kind: "input", payload: raw }],
      onReceipt: (raw: any) => [{ unitId: 1, actor: "system", kind: "receipt", payload: raw }],
      closeUnit: () => ({ unitId: 1, valid: true, done: false, failures: 0, provenance: "evaluator", summary: "settled" }),
    },
    reviewPrompt: "ADAPT review",
    prime: [true, true, true, true],
    evolutionEnabled: true,
    submission: { name: "submit_candidate", detailsKey: "candidate" },
    queryMarker: "## Current task query",
    workspacePolicy: { workspaceRoot, enableWorkTool: false, enablePythonTool: false },
    ...rest,
  });
  return { tools, hooks, commands };
}

function dirs(prefix: string) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const workspaceRoot = join(root, "workspace");
  mkdirSync(join(workspaceRoot, "work"), { recursive: true });
  return { root, workspaceRoot };
}

const processRows = (root: string) =>
  readFileSync(join(root, "process-evidence.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));

/** Answers round 1 with text plus one write, then hangs past the session deadline. */
function hangingChild(afterMs: number) {
  let round = 0;
  return {
    model: { id: "fixture", provider: "fixture" }, thinkingLevel: "off",
    modelRegistry: {
      streamSimple: () => {
        if (++round === 1) {
          return { result: async () => ({ stopReason: "toolUse", usage: { input: 1, output: 1 }, content: [
            { type: "text", text: "PARTIAL: seeded variant parses" },
            { type: "toolCall", id: "w1", name: "write_isolated_file", arguments: { path: "variant.py", content: "x = 1\n" } },
          ] }) };
        }
        return { result: () => new Promise(resolve => setTimeout(() => resolve({ stopReason: "toolUse", usage: {}, content: [] }), afterMs)) };
      },
    },
  };
}

function finishingChild(note: string) {
  return {
    model: { id: "fixture", provider: "fixture" }, thinkingLevel: "off",
    modelRegistry: {
      streamSimple: () => ({ result: async () => ({ stopReason: "toolUse", usage: { input: 1, output: 1 }, content: [
        { type: "toolCall", id: "fin", name: "finish_evolution", arguments: { decision: "no_change", note } },
      ] }) }),
    },
  };
}

test("a timed-out isolated consult is distinguishable from a clean finish", async t => {
  const { root, workspaceRoot } = dirs("consult-handoff-timeout-");
  const { tools } = makeHost({ root, workspaceRoot,
    consultPolicy: { allowTransient: true, enableIsolatedWorkdir: true, maxIsolatedRounds: 4, isolatedTimeoutMs: 150 } });

  const timedOut = await tools.get("consult").execute("c1", { question: "try a variant", isolated_workdir: true },
    undefined, undefined, hangingChild(2000));
  assert.equal(Boolean(timedOut.isError), false, JSON.stringify(timedOut));
  const timedPayload = JSON.parse(timedOut.content[0].text);
  t.diagnostic(`timed-out payload: ${JSON.stringify(timedPayload)}`);

  const clean = await tools.get("consult").execute("c2", { question: "try another", isolated_workdir: true },
    undefined, undefined, finishingChild("variant B is slower"));
  assert.equal(Boolean(clean.isError), false, JSON.stringify(clean));
  const cleanPayload = JSON.parse(clean.content[0].text);

  // The fact the old shape collapsed: both runs answer, only one of them actually concluded.
  assert.equal(timedPayload.termination_reason, "timeout");
  assert.equal(cleanPayload.termination_reason, "explicit_finish");
  assert.notEqual(timedPayload.termination_reason, cleanPayload.termination_reason);
  assert.match(String(timedPayload.error_detail), /timed out/i);
  assert.equal(cleanPayload.error_detail, undefined);
  assert.deepEqual(timedPayload.partial_findings, ["PARTIAL: seeded variant parses"]);
  // The answer text itself is unchanged by this handoff.
  assert.equal(timedPayload.answer, "isolated consult finished: incomplete");
  assert.equal(cleanPayload.answer, "variant B is slower");
  assert.deepEqual(timedPayload.written_files, ["work/_isolated_0_1/variant.py"]);
});

test("a named subagent whose session timed out is not booked as a successful invocation", async () => {
  const { root, workspaceRoot } = dirs("consult-handoff-invocation-");
  const { tools } = makeHost({ root, workspaceRoot,
    consultPolicy: { allowTransient: true, enableIsolatedWorkdir: true, maxIsolatedRounds: 4, isolatedTimeoutMs: 150 } });
  const defined = await tools.get("reflect_component").execute("s1",
    { op: "define", kind: "subagent", name: "variant_scout", body: "Explore one variant and report." });
  assert.equal(Boolean(defined.isError), false, JSON.stringify(defined));

  const timedOut = await tools.get("consult").execute("c1", { name: "variant_scout", question: "explore", isolated_workdir: true },
    undefined, undefined, hangingChild(2000));
  assert.equal(Boolean(timedOut.isError), false, JSON.stringify(timedOut));
  assert.equal(JSON.parse(timedOut.content[0].text).termination_reason, "timeout");

  const afterTimeout = new LayeredComponents(join(root, "components")).stats("subagent", "variant_scout")!;
  assert.equal(afterTimeout.total.invocations, 1);
  assert.equal(afterTimeout.total.ok, 0, "a timed-out consult must not count as a successful subagent use");
  assert.equal(afterTimeout.total.failures, 1);
  assert.match(String(afterTimeout.last_failure_witness), /timeout/);

  const clean = await tools.get("consult").execute("c2", { name: "variant_scout", question: "explore again", isolated_workdir: true },
    undefined, undefined, finishingChild("nothing there"));
  assert.equal(Boolean(clean.isError), false, JSON.stringify(clean));
  const afterClean = new LayeredComponents(join(root, "components")).stats("subagent", "variant_scout")!;
  assert.equal(afterClean.total.invocations, 2);
  assert.equal(afterClean.total.ok, 1, "a clean finish still counts as a successful subagent use");
});

test("readonly_verify returns the session outcome alongside the answer", async () => {
  const { root, workspaceRoot } = dirs("consult-handoff-verify-");
  const { tools } = makeHost({ root, workspaceRoot,
    consultPolicy: { allowTransient: true, enableReadonlyVerify: true, maxVerifyRounds: 2 } });

  const clean = await tools.get("consult").execute("v1", { question: "check it", readonly_verify: true },
    undefined, undefined, finishingChild("checked: the bound holds"));
  assert.equal(Boolean(clean.isError), false, JSON.stringify(clean));
  assert.deepEqual(JSON.parse(clean.content[0].text), { answer: "checked: the bound holds", termination_reason: "explicit_finish" });

  const failing = await tools.get("consult").execute("v2", { question: "check it", readonly_verify: true },
    undefined, undefined, { model: { id: "fixture", provider: "fixture" }, thinkingLevel: "off", modelRegistry: {
      streamSimple: () => ({ result: async () => ({ stopReason: "error", usage: {}, errorMessage: "provider exploded", content: [] }) }),
    } });
  assert.equal(Boolean(failing.isError), false, JSON.stringify(failing));
  const failedPayload = JSON.parse(failing.content[0].text);
  assert.equal(failedPayload.termination_reason, "error");
  assert.match(String(failedPayload.error_detail), /provider exploded/);
  assert.equal(failedPayload.answer, "consult finished: incomplete");
});

test("the parent's refuted directions reach the isolated child's dossier, bounded", async t => {
  const { root, workspaceRoot } = dirs("consult-handoff-refuted-");
  const ledgerPath = join(workspaceRoot, "work", "experiment_ledger.jsonl");
  writeFileSync(ledgerPath, [
    ...[1, 2, 3, 4, 5].map(n => JSON.stringify({ experiment_id: `loc-0-${n}`, verdict: "refuted",
      lever_class: `lever_${n}`, hypothesis: `REFUTED-${n} ${"y".repeat(200)}`, conclusion: `no gain ${n}` })),
    JSON.stringify({ experiment_id: "loc-0-6", verdict: "supported", hypothesis: "SUPPORTED-6" }),
  ].join("\n") + "\n");
  const { tools } = makeHost({ root, workspaceRoot,
    consultPolicy: { allowTransient: true, enableIsolatedWorkdir: true, maxIsolatedRounds: 2 },
    workspacePolicy: { workspaceRoot, enableWorkTool: false, enablePythonTool: false, experimentLedgerPath: ledgerPath } });

  let dossier = "";
  let systemPrompt = "";
  const out = await tools.get("consult").execute("c1", { question: "try a variant", isolated_workdir: true }, undefined, undefined, {
    model: { id: "fixture", provider: "fixture" }, thinkingLevel: "off", modelRegistry: {
      streamSimple: (_model: any, request: any) => {
        dossier = request.messages[0].content[0].text;
        systemPrompt = request.systemPrompt;
        return { result: async () => ({ stopReason: "toolUse", usage: {}, content: [
          { type: "toolCall", id: "fin", name: "finish_evolution", arguments: { decision: "no_change", note: "done" } },
        ] }) };
      },
    },
  });
  assert.equal(Boolean(out.isError), false, JSON.stringify(out));
  const parsed = JSON.parse(dossier);
  t.diagnostic(`dossier: ${dossier.slice(0, 400)}`);
  assert.equal(parsed.question, "try a variant");
  assert.ok(Array.isArray(parsed.refuted_directions), `the child's dossier must carry refuted_directions, got ${dossier}`);
  assert.equal(parsed.refuted_directions.length, 3, "the child gets a few refuted directions, not the whole ledger");
  assert.deepEqual(parsed.refuted_directions.map((item: any) => item.lever_class), ["lever_3", "lever_4", "lever_5"]);
  for (const item of parsed.refuted_directions) {
    assert.match(item.hypothesis, /^REFUTED-\d/);
    assert.ok(item.hypothesis.length <= 80, `hypothesis must stay clipped, got ${item.hypothesis.length}`);
  }
  assert.doesNotMatch(dossier, /SUPPORTED-6/, "only refuted directions travel to the child");

  // The child is told what it may read and what it must not touch from inside python_probe.
  assert.match(systemPrompt, /import harness_ctx/);
  assert.match(systemPrompt, /ctx\.task_state\(\), ctx\.solutions\(\) and ctx\.refuted_directions\(\)/);
  assert.match(systemPrompt, /@ctx\.tool does nothing and ctx\.revise\/restore\/retire fail/);
  assert.match(systemPrompt, /Never call ctx\.log_experiment\(\)/);

  // With no ledger at all the key is absent rather than empty.
  const bare = dirs("consult-handoff-refuted-none-");
  const bareHost = makeHost({ root: bare.root, workspaceRoot: bare.workspaceRoot,
    consultPolicy: { allowTransient: true, enableIsolatedWorkdir: true, maxIsolatedRounds: 2 } });
  let bareDossier = "";
  await bareHost.tools.get("consult").execute("c1", { question: "try a variant", isolated_workdir: true }, undefined, undefined, {
    model: { id: "fixture", provider: "fixture" }, thinkingLevel: "off", modelRegistry: {
      streamSimple: (_model: any, request: any) => {
        bareDossier = request.messages[0].content[0].text;
        return { result: async () => ({ stopReason: "toolUse", usage: {}, content: [
          { type: "toolCall", id: "fin", name: "finish_evolution", arguments: { decision: "no_change", note: "done" } },
        ] }) };
      },
    },
  });
  assert.equal(Object.hasOwn(JSON.parse(bareDossier), "refuted_directions"), false);
});

test("the isolated child's tool calls and writes are recorded against the child, not the parent", async t => {
  const { root, workspaceRoot } = dirs("consult-handoff-rows-");
  const { tools } = makeHost({ root, workspaceRoot,
    consultPolicy: { allowTransient: true, enableIsolatedWorkdir: true, maxIsolatedRounds: 4, isolatedTimeoutMs: 150 } });

  const out = await tools.get("consult").execute("c1", { question: "try a variant", isolated_workdir: true },
    undefined, undefined, hangingChild(2000));
  assert.equal(Boolean(out.isError), false, JSON.stringify(out));
  const isolatedDir = JSON.parse(out.content[0].text).isolated_dir;

  const rows = processRows(root);
  t.diagnostic(`child rows: ${JSON.stringify(rows.filter(row => String(row.type).startsWith("consult_child_")))}`);

  const toolRows = rows.filter(row => row.type === "consult_child_tool");
  assert.equal(toolRows.length, 1, "the child's one tool call must leave one row");
  assert.equal(toolRows[0].tool, "write_isolated_file");
  assert.equal(toolRows[0].actor, "task_child", "the child's work must not be booked as the parent's");
  assert.equal(toolRows[0].ok, true);
  assert.equal(toolRows[0].isolated_dir, isolatedDir);

  const writeRows = rows.filter(row => row.type === "consult_child_write");
  assert.equal(writeRows.length, 1);
  assert.equal(writeRows[0].actor, "task_child");
  assert.equal(writeRows[0].path, `${isolatedDir}/variant.py`);
  assert.equal(writeRows[0].bytes, 6);
  assert.equal(writeRows[0].isolated_dir, isolatedDir);

  const errorRows = rows.filter(row => row.type === "consult_child_error");
  assert.equal(errorRows.length, 1);
  assert.equal(errorRows[0].actor, "task_child");
  assert.equal(errorRows[0].termination_reason, "timeout");

  const finishRows = rows.filter(row => row.type === "consult_child_finish");
  assert.equal(finishRows.length, 1);
  assert.equal(finishRows[0].actor, "task_child");
  assert.equal(finishRows[0].termination_reason, "timeout");
  assert.equal(finishRows[0].written_files, 1);

  // Nothing the child produced is copied into the row.
  const childRowText = JSON.stringify(rows.filter(row => String(row.type).startsWith("consult_child_")));
  assert.doesNotMatch(childRowText, /x = 1/);
  assert.doesNotMatch(childRowText, /PARTIAL: seeded variant parses/);
});
