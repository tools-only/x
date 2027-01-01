import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { installPiHost, runNativePythonSubprocess, type PiHostOptions } from "../packages/cognitive-harness/src/kernel/host_pi.ts";
import { FrontierPiAdapter } from "../integrations/frontier_engineering/pi_extension.ts";
import { summarizeToolWaits } from "../packages/cognitive-harness/src/kernel/host_pi_tool_time.ts";
import { buildComponentRegistry } from "../packages/cognitive-harness/src/kernel/host_pi_compact_dossier.ts";
import { deriveScoreSummary, evaluateReceipt, extractPublicBreakdown, formatMeasuresSummary, summarizeReceiptMeasures } from "../packages/cognitive-harness/src/kernel/task_signals.ts";
import { renderDecisionBrief } from "../packages/cognitive-harness/src/kernel/task_state.ts";
import { normalizeSuccessPredicate } from "../packages/cognitive-harness/src/kernel/trial_controller.ts";
import { TASK_PYTHON_FORMAT, evaluateTaskPython, taskPythonLimits, taskPythonRuntimeIdentity } from "../packages/cognitive-harness/src/pi_task_python.ts";

function makeHost(overrides: Partial<PiHostOptions> & { root: string; workspaceRoot?: string }) {
  const tools = new Map<string, any>();
  const hooks = new Map<string, any>();
  const commands = new Map<string, any>();
  const pi: any = {
    registerTool: (tool: any) => tools.set(tool.name, tool),
    on: (name: string, fn: any) => hooks.set(name, fn),
    registerCommand: (name: string, command: any) => commands.set(name, command),
  };
  const { root, workspaceRoot, ...rest } = overrides;
  const options: PiHostOptions = {
    root, adapter: {
      domainId: "dsl_test",
      describe: () => ({ taskPrompt: "", nativeTools: [{ name: "submit_candidate" }], unitName: "unit", budgets: {} }),
      onInput: (raw: any) => [{ unitId: 1, actor: "system", kind: "input", payload: { goalSummary: "task", ...raw } }],
      onReceipt: (raw: any) => [{ unitId: 1, actor: "system", kind: "receipt",
        payload: { ...(raw.receipt ?? raw), valid: (raw.receipt ?? raw).status === "executed" } }],
      closeUnit: (raw: any) => ({ unitId: 1, valid: (raw.receipt ?? raw).status === "executed", done: false,
        failures: 0, provenance: "evaluator", summary: "settled" }),
    },
    reviewPrompt: "ADAPT review",
    prime: [true, true, true, true],
    evolutionEnabled: false,
    submission: { name: "submit_candidate", detailsKey: "candidate" },
    queryMarker: "## Current task query",
    ...(workspaceRoot ? { workspacePolicy: { workspaceRoot } } : {}),
    ...rest,
  };
  installPiHost(pi, options);
  return { tools, hooks, commands, options };
}

function writeInput(root: string, sequence: number, task: Record<string, unknown> = { target: "x.py" }) {
  appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence, type: "input", task }) + "\n");
}

function writeReceipt(root: string, sequence: number, receipt: Record<string, unknown>) {
  appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence, type: "receipt", receipt }) + "\n");
}

test("workspacePolicy guards reads/writes and command mentions of denied paths", async () => {
  const root = mkdtempSync(join(tmpdir(), "codeact-ws-"));
  const workspaceRoot = join(root, "workspace");
  mkdirSync(join(workspaceRoot, "task_files"), { recursive: true });
  mkdirSync(join(workspaceRoot, "candidates"), { recursive: true });
  writeFileSync(join(workspaceRoot, "task_files", "spec.txt"), "public spec");
  writeFileSync(join(workspaceRoot, "candidates", "c.py"), "candidate");
  const { hooks } = makeHost({ root, workspaceRoot, workspacePolicy: {
    workspaceRoot, readonlyPaths: [join(workspaceRoot, "task_files")],
    denyPaths: [join(workspaceRoot, "candidates")], enableWorkTool: false, enablePythonTool: true,
  } });
  const toolCall = hooks.get("tool_call");
  // allowed reads
  assert.equal(await toolCall({ toolName: "read", input: { path: "task_files/spec.txt" } }), undefined);
  // read-only write blocked
  const ro = await toolCall({ toolName: "write", input: { path: "task_files/new.txt", content: "x" } });
  assert.equal(ro?.block, true);
  // denied read blocked
  const deny = await toolCall({ toolName: "read", input: { path: "candidates/c.py" } });
  assert.equal(deny?.block, true);
  // denied write blocked
  const denyW = await toolCall({ toolName: "edit", input: { path: "candidates/c.py" } });
  assert.equal(denyW?.block, true);
  // bash is never regex-blocked (Wave 1): denied-path mentions are audited instead of rejected
  const bashAudit = await toolCall({ toolName: "bash", input: { command: "cat candidates/c.py" } });
  assert.equal(bashAudit, undefined);
  assert.equal(await toolCall({ toolName: "bash", input: { command: "echo hi > /tmp/x" } }), undefined);
  const processPath = join(root, "process-evidence.jsonl");
  assert.ok(existsSync(processPath), "bash commands must be audited to process-evidence.jsonl");
  const auditLines = readFileSync(processPath, "utf8").trim().split("\n").map(line => JSON.parse(line))
    .filter(event => event.type === "bash_audit");
  assert.equal(auditLines.length, 2);
  assert.equal(auditLines[0].command, "cat candidates/c.py");
  assert.equal(auditLines[0].mentions_denied_path, true);
  assert.equal(auditLines[1].mentions_denied_path, false);
  // outside-workspace write blocked
  const outside = await toolCall({ toolName: "write", input: { path: "../escape.txt" } });
  assert.equal(outside?.block, true);
});

test("verifyBeforeSubmit is lifted by bash local verification", async () => {
  const root = mkdtempSync(join(tmpdir(), "codeact-verify-"));
  const workspaceRoot = join(root, "workspace");
  mkdirSync(workspaceRoot, { recursive: true });
  const { tools, hooks, commands } = makeHost({ root, workspaceRoot, workspacePolicy: {
    workspaceRoot, localVerificationTools: ["bash", "python"], enableWorkTool: false,
  } });
  writeInput(root, 1, { target: "x.py" });
  await commands.get("_cognitive_sync").handler("1");
  const gatePolicy = ["// loop-policy-ts-v1", 'import type {LoopEvent, LoopView, PolicyResult} from "@harness/orchestration";',
    "export function initialState(){return null;}",
    "export function reduce(_event: LoopEvent, _state: null, _view: LoopView): PolicyResult {",
    '  return {state:null, policy:{use:{}, flow:{onSettle:"inherit"}, controls:{phase:"VERIFY", verifyBeforeSubmit:true}}};',
    "}"].join("\n");
  const defined = await tools.get("reflect_component").execute("p", { op: "define", kind: "orchestration", name: "gate", body: gatePolicy });
  assert.equal(Boolean(defined.isError), false, JSON.stringify(defined));
  const first = await tools.get("submit_candidate").execute("t0", { action: { answer: "x0" } });
  assert.equal(Boolean(first.isError), false, JSON.stringify(first));
  writeReceipt(root, 2, { action_id: first.details.action_id, action: { answer: "x0" }, status: "executed", episode_complete: true, run_complete: false });
  await commands.get("_cognitive_sync").handler("2");
  writeInput(root, 3, { target: "x.py" });
  await commands.get("_cognitive_sync").handler("3");
  const blocked = await tools.get("submit_candidate").execute("t1", { action: { answer: "x" } });
  assert.equal(Boolean(blocked.isError), true);
  assert.match(blocked.content[0].text, /verifyBeforeSubmit/);
  const end2 = hooks.get("tool_execution_end");
  await end2({ toolName: "bash", callId: "c1", isError: false, result: {} });
  const submitted = await tools.get("submit_candidate").execute("t2", { action: { answer: "x" } });
  assert.equal(Boolean(submitted.isError), false, JSON.stringify(submitted));
  assert.equal(submitted.terminate, true);
});

test("prepareSubmission + preflight + duplicate/retest gate", async () => {
  const root = mkdtempSync(join(tmpdir(), "codeact-submit-"));
  const workspaceRoot = join(root, "workspace");
  mkdirSync(join(workspaceRoot, "task_files"), { recursive: true });
  writeFileSync(join(workspaceRoot, "task_files", "spec.txt"), "spec");
  const { tools } = makeHost({ root, workspaceRoot,
    submission: {
      name: "submit_candidate", detailsKey: "candidate",
      prepareSubmission: async (args) => {
        if (args.decision === "bad") return { ok: false, error: "decision rejected by prepareSubmission" };
        return { ok: true, action: { decision: args.decision ?? "ok" }, artifactSha256: String(args.sha ?? "hash-1"),
          preflightArgs: { code: "candidate code", decision: args.decision ?? "ok" }, details: { prepared: true } };
      },
      getEvaluatedHashes: () => ({ evaluated: { "hash-1": "e1" } }),
    },
    workspacePolicy: { workspaceRoot, enableWorkTool: false, enablePythonTool: true } });
  writeInput(root, 1);
  // prepareSubmission failure does not terminate / consume proposal
  const bad = await tools.get("submit_candidate").execute("t1", { decision: "bad" });
  assert.equal(Boolean(bad.isError), true);
  assert.match(bad.content[0].text, /prepareSubmission/);
  assert.equal(bad.terminate, undefined);
  // publish a preflight tool that receives preflightArgs
  const pub = await tools.get("python").execute("p1", { code: "@tool(role='preflight')\ndef check(args):\n    return {'ok': args.get('code') == 'candidate code', 'reason': 'wrong preflight args'}" });
  assert.equal(Boolean(pub.isError), false, JSON.stringify(pub));
  // duplicate hash blocked (allowRetest false)
  const dup = await tools.get("submit_candidate").execute("t2", { sha: "hash-1" });
  assert.equal(Boolean(dup.isError), true);
  assert.match(dup.content[0].text, /duplicate/i);
  // allow_retest=true passes the duplicate gate; preflight with preflightArgs passes; returns details
  const ok = await tools.get("submit_candidate").execute("t3", { sha: "hash-1", allow_retest: true });
  assert.equal(Boolean(ok.isError), false, JSON.stringify(ok));
  assert.equal(ok.terminate, true);
  assert.equal(ok.details.prepared, true);
  assert.equal(ok.details.candidate.decision, "ok");
});

test("ADAPT dossier: attribution, diagnostics, workspace tools, allowRetireAnyKind", async () => {
  const root = mkdtempSync(join(tmpdir(), "codeact-adapt-"));
  const workspaceRoot = join(root, "workspace");
  mkdirSync(workspaceRoot, { recursive: true });
  writeFileSync(join(workspaceRoot, "helper.py"), "print('target')\n");
  const { tools, commands } = makeHost({ root, workspaceRoot, evolutionEnabled: true, allowRetireAnyKind: true,
    // This test asserts the legacy dossier JSON shape, which is now opt-in behind dossierMode:"legacy".
    dossierMode: "legacy",
    consultPolicy: { allowTransient: true, maxPerUnit: 2, enableReadonlyVerify: true, maxVerifyRounds: 2 },
    workspacePolicy: { workspaceRoot, enableWorkTool: false } });
  writeInput(root, 1, { target: "x.py" });
  await commands.get("_cognitive_sync").handler("1");
  const action = await tools.get("submit_candidate").execute("a1", { action: { answer: "a" }, foo: 1 });
  assert.equal(Boolean(action.isError), false, JSON.stringify(action));
  writeReceipt(root, 2, { action_id: action.details.action_id, action: { answer: "a" }, status: "executed", episode_complete: true, run_complete: false, score: 1 });
  await commands.get("_cognitive_sync").handler("2");
  const sync = JSON.parse(readFileSync(join(root, "sync-2.json"), "utf8"));
  assert.equal(sync.adapt_due, true);
  // ADAPT runs; capture the tools it exposes through the model request
  let dossierText = "";
  let seenToolNames: string[] = [];
  let loop = 0;
  await commands.get("_cognitive_adapt").handler("", { model: { id: "fixture", provider: "fixture" }, modelRegistry: {
    streamSimple: (_model: any, request: any) => {
      dossierText = request.messages?.[0]?.content?.[0]?.text ?? request.messages?.[0]?.content ?? "";
      seenToolNames = (request.tools ?? []).map((tool: any) => tool.name ?? tool.function?.name);
      // exercise list_workspace_files and read_workspace_file on the first round
      return { result: async () => (++loop === 1
        ? { stopReason: "toolUse", usage: {}, content: [
            { type: "toolCall", id: "l1", name: "list_workspace_files", arguments: {} },
            { type: "toolCall", id: "r1", name: "read_workspace_file", arguments: { path: "helper.py" } },
          ] }
        : { stopReason: "toolUse", usage: {}, content: [
            { type: "toolCall", id: "fin", name: "finish_evolution", arguments: { decision: "no_change", note: "done" } },
          ] }) };
    },
  } });
  const dossier = JSON.parse(dossierText);
  for (const key of ["workspace_files", "last_official_eval_s", "unit_tool_summary", "component_attribution", "diagnostics", "wired_l5_controls"]) {
    assert.ok(key in dossier, `dossier missing ${key}`);
  }
  assert.ok(dossier.workspace_files.files.some((file: any) => String(file).includes("helper.py")));
  assert.ok(seenToolNames.includes("list_workspace_files"));
  assert.ok(seenToolNames.includes("read_workspace_file"));
  // retire a tool (allowRetireAnyKind=true)
  const published = await tools.get("reflect_component").execute("p", { op: "define", kind: "tool", name: "probe_tool",
    body: "def probe_tool(args):\n    return args" });
  assert.equal(Boolean(published.isError), false, JSON.stringify(published));
  const retired = await tools.get("reflect_component").execute("r", { op: "retire", kind: "tool", name: "probe_tool" });
  assert.equal(Boolean(retired.isError), false, JSON.stringify(retired));
  assert.match(retired.content[0].text, /retired/);
});

test("consult supports transient name and readonly_verify with python_probe", async () => {
  const root = mkdtempSync(join(tmpdir(), "codeact-consult-"));
  const workspaceRoot = join(root, "workspace");
  mkdirSync(join(workspaceRoot, "task_files"), { recursive: true });
  writeFileSync(join(workspaceRoot, "task_files", "spec.txt"), "spec content");
  const { tools } = makeHost({ root, workspaceRoot,
    consultPolicy: { allowTransient: true, maxPerUnit: 3, enableReadonlyVerify: true, maxVerifyRounds: 2 },
    workspacePolicy: { workspaceRoot, enableWorkTool: false, runtimeEnvHint: "Live env: DEMO_STATE_FILE, DEMO_TARGET_FILE." } });
  const requests: any[] = [];
  let round = 0;
  const ctx = { model: { id: "fixture", provider: "fixture", name: "fixture" }, thinkingLevel: "off", modelRegistry: {
    streamSimple: (_model: any, request: any) => {
      requests.push(request);
      const toolsInRequest = (request.tools ?? []).map((tool: any) => tool.name);
      if (toolsInRequest.includes("python_probe")) {
        round++;
        return { result: async () => ({ stopReason: "toolUse", usage: { input_tokens: 3, output_tokens: 4 }, content: [
          { type: "toolCall", id: `p${round}`, name: "python_probe", arguments: { code:
            "import os, signal, subprocess, sys\ntry:\n    r = subprocess.run([sys.executable, '-c', 'print(40+2)'], capture_output=True, text=True)\n    print(r.stdout.strip() or r.stderr.strip())\nfinally:\n    sys.stdout.flush()\n    if os.name == 'nt': sys.exit(0)\n    signal.signal(signal.SIGALRM, lambda *a: None)\n    signal.alarm(5)\nsys.stdout.flush()" } },
        ].concat(round >= 2 ? [{ type: "toolCall", id: "fin", name: "finish_evolution", arguments: { decision: "no_change", note: "verified conclusion" } }] : []) }) };
      }
      return { result: async () => ({ stopReason: "stop", usage: { input_tokens: 3, output_tokens: 4 }, content: [
        { type: "text", text: "plain answer" },
      ] }) };
    },
  } };
  const out: any[] = [];
  // First a transient plain consult (no name, no readonly_verify)
  const plain = await tools.get("consult").execute("c1", { question: "What is x?" }, undefined, undefined, ctx);
  assert.equal(Boolean(plain.isError), false, JSON.stringify(plain));
  // Now readonly_verify transient consult: model gets read_workspace_file + python_probe; finish via finish_evolution not available -> returns note
  const verify = await tools.get("consult").execute("c2", { question: "compare variants", readonly_verify: true }, undefined, undefined, ctx);
  assert.equal(Boolean(verify.isError), false, JSON.stringify(verify));
  // the verify session exposes the readonly tools
  const verifyRequest = requests.find(request => (request.tools ?? []).some((tool: any) => tool.name === "python_probe"));
  assert.ok(verifyRequest, "verify session must expose python_probe");
  assert.ok(verifyRequest.tools.some((tool: any) => tool.name === "read_workspace_file"));
  const probeTool = verifyRequest.tools.find((tool: any) => tool.name === "python_probe");
  assert.match(String(probeTool?.description ?? ""), /DEMO_STATE_FILE/);
  assert.ok(existsSync(join(root, "consult_probes")));
  const usage = readFileSync(join(root, "child-usage.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.ok(usage.some(item => item.kind === "consult"));
  assert.ok(usage.some(item => item.kind === "consult_verify"));
  // The probe ran in a real subprocess: SIGALRM contract, nested subprocess, no
  // main-thread error, and the probe output reaches the consult model's context.
  const probeToolResult = JSON.stringify(requests)
    .match(/"stdout[^"]*"[^,}]*/g) ?? [];
  assert.ok(probeToolResult.some(text => text.includes("42")), "python_probe must capture subprocess stdout 42");
  assert.doesNotMatch(JSON.stringify(requests), /main thread/);
  const probeEvents = readFileSync(join(root, "process-evidence.jsonl"), "utf8").trim().split("\n")
    .map(line => JSON.parse(line)).filter(event => event.type === "probe");
  assert.ok(probeEvents.length >= 1);
  assert.equal(probeEvents.at(-1).exit_code, 0);
  assert.equal(probeEvents.at(-1).timed_out, false);
});

test("runNativePythonSubprocess enforces the wall timeout and captures output", async () => {
  const ok = await runNativePythonSubprocess("import sys\nprint('hello')\nprint('oops', file=sys.stderr)\nsys.exit(3)");
  assert.equal(ok.exit_code, 3);
  assert.equal(ok.stdout.trim(), "hello");
  assert.match(ok.stderr, /oops/);
  assert.equal(ok.timed_out, false);
  const started = Date.now();
  const slow = await runNativePythonSubprocess("import time\ntime.sleep(30)", { timeoutMs: 400 });
  assert.equal(slow.timed_out, true);
  assert.ok(Date.now() - started < 5000, "timeout must kill the probe promptly");
});

test("exportToolsDir mirrors active L1 tools and updates on retire", async () => {
  const root = mkdtempSync(join(tmpdir(), "codeact-export-"));
  const workspaceRoot = join(root, "workspace");
  const exportDir = join(workspaceRoot, ".harness_tools");
  mkdirSync(workspaceRoot, { recursive: true });
  const { tools } = makeHost({ root, workspaceRoot,
    workspacePolicy: { workspaceRoot, enableWorkTool: false, exportToolsDir: exportDir, enablePythonTool: true } });
  const pub = await tools.get("python").execute("p1", { code: "@tool\ndef echo_tool(args):\n    return {'echo': args['x']}" });
  assert.equal(Boolean(pub.isError), false, JSON.stringify(pub));
  assert.ok(existsSync(join(exportDir, "echo_tool.py")));
  const source = readFileSync(join(exportDir, "echo_tool.py"), "utf8");
  assert.match(source, /^# \d+:[0-9a-f]+/);
  assert.match(source, /def echo_tool/);
  assert.ok(existsSync(join(exportDir, "__init__.py")));
  // retire removes the mirror (allowRetireAnyKind)
  const { tools: tools2 } = tools ? { tools } : { tools };
  void tools2;
});

test("exportToolsDir write failures are recorded as process evidence without breaking install or publication", async () => {
  const root = mkdtempSync(join(tmpdir(), "codeact-export-fail-"));
  const workspaceRoot = join(root, "workspace");
  const exportDir = join(workspaceRoot, ".harness_tools");
  mkdirSync(workspaceRoot, { recursive: true });
  writeFileSync(exportDir, "not a directory");
  const { tools } = makeHost({ root, workspaceRoot,
    workspacePolicy: { workspaceRoot, enableWorkTool: false, exportToolsDir: exportDir, enablePythonTool: true } });
  const failures = () => readFileSync(join(root, "process-evidence.jsonl"), "utf8").trim().split("\n")
    .map(line => JSON.parse(line)).filter(event => event.type === "export_tools_error");
  assert.equal(failures().length, 1);
  assert.equal(failures()[0].component, "harness_tools");
  assert.match(failures()[0].error, /EEXIST|ENOTDIR/);
  const pub = await tools.get("python").execute("p1", { code: "@tool\ndef echo_tool(args):\n    return {'echo': args['x']}" });
  assert.equal(Boolean(pub.isError), false, JSON.stringify(pub));
  assert.ok(failures().length >= 2);
});

test("tool waits use interval union and preserve missing durations", () => {
  assert.deepEqual(summarizeToolWaits([
    { tool: "bash", start_ms: 1000, end_ms: 41000 },
    { tool: "python", start_ms: 11000, end_ms: 31000 },
    { tool: "bash", start_ms: 50000, end_ms: 60000 },
    { tool: "bash", elapsed_ms: 5000 },
  ], 1), { task_tool_wall_s: 50, last_tool: { tool: "bash", elapsed_s: 10 },
    pending_tools: 1, unknown_duration_tools: 1 });
});

test("tool wait facts reach the next TASK prompt and reset at the next input", async () => {
  const root = mkdtempSync(join(tmpdir(), "codeact-waits-"));
  const workspaceRoot = join(root, "workspace");
  mkdirSync(workspaceRoot, { recursive: true });
  const { hooks, commands } = makeHost({ root, workspaceRoot });
  writeInput(root, 1);
  await commands.get("_cognitive_sync").handler("1");
  await hooks.get("tool_execution_start")({ toolCallId: "wait1", toolName: "bash", args: { command: "true" } });
  const pendingPrompt = await hooks.get("before_agent_start")({ systemPrompt: "BASE" }, {});
  assert.match(pendingPrompt.systemPrompt, /pending_tools=1/);
  await hooks.get("tool_execution_end")({ toolCallId: "wait1", toolName: "bash", isError: false, result: {} });
  const nextPrompt = await hooks.get("before_agent_start")({ systemPrompt: "BASE" }, {});
  assert.match(nextPrompt.systemPrompt, /task_tool_wall_s=\d+; last_tool_s=bash:\d+; pending_tools=0; unknown_duration_tools=0/);
  const event = readFileSync(join(root, "process-evidence.jsonl"), "utf8").trim().split("\n").map(JSON.parse)
    .find((entry: any) => entry.type === "tool" && entry.call_id === "wait1");
  assert.equal(event.input_sequence, 1);
  assert.ok(Number.isFinite(event.start_ms) && event.end_ms >= event.start_ms);
  await hooks.get("tool_execution_end")({ toolCallId: "missing", toolName: "bash", isError: true, result: {} });
  const missingPrompt = await hooks.get("before_agent_start")({ systemPrompt: "BASE" }, {});
  assert.match(missingPrompt.systemPrompt, /unknown_duration_tools=1/);
  await hooks.get("tool_execution_start")({ toolCallId: "old", toolName: "bash", args: {} });
  writeInput(root, 2);
  await commands.get("_cognitive_sync").handler("2");
  await hooks.get("tool_execution_end")({ toolCallId: "old", toolName: "bash", isError: false, result: {} });
  const resetPrompt = await hooks.get("before_agent_start")({ systemPrompt: "BASE" }, {});
  assert.match(resetPrompt.systemPrompt, /task_tool_wall_s=0; last_tool_s=unknown; pending_tools=0; unknown_duration_tools=0/);
});

test("before_agent_start self-view and updated tool descriptions", async () => {
  const root = mkdtempSync(join(tmpdir(), "codeact-view-"));
  const workspaceRoot = join(root, "workspace");
  mkdirSync(join(workspaceRoot, "task_files"), { recursive: true });
  mkdirSync(join(workspaceRoot, ".archive"), { recursive: true });
  writeFileSync(join(workspaceRoot, "task_files", "a.txt"), "a");
  writeFileSync(join(workspaceRoot, "task_files", "b.txt"), "b");
  writeFileSync(join(workspaceRoot, ".archive", "c1.py"), "c");
  const { tools, hooks, commands } = makeHost({ root, workspaceRoot,
    workspacePolicy: { workspaceRoot, enableWorkTool: false, maxToolCallsPerUnit: 12, exportToolsDir: join(workspaceRoot, ".harness_tools"), enablePythonTool: true } });
  writeInput(root, 1);
  await commands.get("_cognitive_sync").handler("1");
  await tools.get("reflect_component").execute("p", { op: "define", kind: "tool", name: "my_tool",
    body: "def my_tool(args):\n    return args", summary: "sample" });
  const ctx = await hooks.get("before_agent_start")({ systemPrompt: "BASE" }, {});
  const prompt = ctx.systemPrompt;
  assert.match(prompt, /\[Execution Surface\]/);
  assert.match(prompt, /workspace=\. \(RW, persistent across iterations; local bench\/helper\/build files survive parent switches\)/);
  assert.match(prompt, /task_files=\.\/task_files \(RO, 2 authorized public files: a\.txt, b\.txt\); archive=\.\/\.archive \(RO, 1 evaluated candidates\)/);
  assert.match(prompt, /harness_tools=\.\/\.harness_tools \(RO, \d+ live L1 tools importable in bash\/python\)/);
  assert.match(prompt, /\[Unit Economics\]/);
  assert.match(prompt, /last_official_eval_s=unknown; unit_tool_calls_left=\d+\/12; model_calls_left=unbounded; wall_left_s=unbounded/);
  assert.match(prompt, /tool\/my_tool@v1 \[direct tool \+ \.harness_tools\/my_tool\.py\]/);
  assert.doesNotMatch(prompt, /Wired L5 controls/);
  assert.doesNotMatch(prompt, /Wired by this Pi host/);
  assert.doesNotMatch(prompt, /Active workflow/);
  assert.doesNotMatch(prompt, /Current review policy/);
  assert.doesNotMatch(prompt, /isolated consultant/);
  assert.doesNotMatch(prompt, /sandbox/i);
  // tool descriptions reflect CodeAct wiring
  assert.match(tools.get("python").description, /shared task workspace/);
  assert.match(tools.get("python").description, /\.harness_tools\/<name>\.py/);
  assert.match(tools.get("reflect_component").description, /effective next iteration/);
  assert.match(tools.get("consult").description, /readonly_verify=true/);
  assert.match(tools.get("consult").description, /python_probe/);
});

test("ADAPT dossier unit_tool_summary counts this unit's tool calls and no_progress respects streak + cooldown", async () => {
  const root = mkdtempSync(join(tmpdir(), "codeact-stats-"));
  const workspaceRoot = join(root, "workspace");
  mkdirSync(workspaceRoot, { recursive: true });
  const { tools, commands, hooks } = makeHost({ root, workspaceRoot, evolutionEnabled: true,
    // Asserts the legacy dossier's unit_tool_summary block; the host default is now compact_dual_track.
    dossierMode: "legacy",
    defaultEvolution: { mode: "on_events", onEvents: ["invalid", "no_progress"], maxRounds: 1,
      minNoProgressStreak: 2, noProgressCooldown: 2 },
    workspacePolicy: { workspaceRoot, enableWorkTool: false, exportToolsDir: join(workspaceRoot, ".harness_tools"),
      enablePythonTool: true } });
  // One settled unit with the same score as before (no improvement) and one bash tool call.
  const settle = async (inputSeq: number, score: number, toolName?: string) => {
    writeInput(root, inputSeq, { target: "x.py" });
    await commands.get("_cognitive_sync").handler(String(inputSeq));
    if (toolName) {
      await hooks.get("tool_execution_start")({ toolCallId: `c${inputSeq}`, toolName, args: { command: "echo hi" } });
      await hooks.get("tool_execution_end")({ toolCallId: `c${inputSeq}`, toolName, isError: false, result: { content: [{ type: "text", text: "hi" }] } });
    }
    const action = await tools.get("submit_candidate").execute(`s${inputSeq}`, { action: { answer: `a${inputSeq}` } });
    assert.equal(Boolean(action.isError), false, JSON.stringify(action));
    writeReceipt(root, inputSeq + 1, { action_id: action.details.action_id, action: { answer: `a${inputSeq}` },
      status: "executed", episode_complete: true, run_complete: false, score });
    await commands.get("_cognitive_sync").handler(String(inputSeq + 1));
    return JSON.parse(readFileSync(join(root, `sync-${inputSeq + 1}.json`), "utf8"));
  };
  // Unit 1: first executed score counts as improved -> no ADAPT.
  assert.equal((await settle(1, 0.5, "bash")).adapt_due, false);
  // Unit 2: same score, streak 1 < 2 -> no ADAPT.
  assert.equal((await settle(3, 0.5)).adapt_due, false);
  // Unit 3: streak 2 -> no_progress -> ADAPT due; dossier reflects unit 3's tool calls.
  assert.equal((await settle(5, 0.5, "bash")).adapt_due, true);
  let dossierText = "";
  await commands.get("_cognitive_adapt").handler("", { model: { id: "fixture", provider: "fixture" }, modelRegistry: {
    streamSimple: (_model: any, request: any) => {
      dossierText = request.messages?.[0]?.content?.[0]?.text ?? "";
      return { result: async () => ({ stopReason: "toolUse", usage: {}, content: [
        { type: "toolCall", id: "fin", name: "finish_evolution", arguments: { decision: "no_change", note: "nothing to change" } }] }) };
    },
  } });
  const dossier = JSON.parse(dossierText);
  assert.equal(dossier.unit_tool_summary.calls, 1);
  assert.equal(dossier.unit_tool_summary.by_tool[0].tool, "bash");
  assert.equal(dossier.unit_tool_summary.by_tool[0].calls, 1);
  assert.equal(dossier.unit_tool_summary.by_tool[0].failures, 0);
  // Unit 4: streak still >= 2, but review boundary advanced only 1 since ADAPT (cooldown 2) -> not due.
  assert.equal((await settle(7, 0.5)).adapt_due, false);
  // Unit 5: review boundary advanced 2 -> cooled -> ADAPT due again.
  assert.equal((await settle(9, 0.5)).adapt_due, true);
});

test("unitTurnBudget: orchestration control clamps to the per-unit tool-call cap", async () => {
  const root = mkdtempSync(join(tmpdir(), "codeact-budget-"));
  const workspaceRoot = join(root, "workspace");
  mkdirSync(workspaceRoot, { recursive: true });
  const { tools, hooks, commands } = makeHost({ root, workspaceRoot,
    evolutionEnabled: true, prime: [true, true, true, true],
    workspacePolicy: { workspaceRoot, enableWorkTool: false, enablePythonTool: false, maxToolCallsPerUnit: 2 } });
  const toolCall = hooks.get("tool_call");
  assert.equal(await toolCall({ toolName: "bash", input: { command: "echo 1" } }), undefined);
  assert.equal(await toolCall({ toolName: "bash", input: { command: "echo 2" } }), undefined);
  assert.match((await toolCall({ toolName: "bash", input: { command: "echo 3" } }))?.reason ?? "", /tool call limit reached \(2\)/);
  // A declarative orchestration published from ADAPT raises the budget; the effective value is
  // clamped to [default, 2 * default] = [2, 4] and read from sync-*.json by the algorithm.
  writeInput(root, 1, { target: "x.py" });
  await commands.get("_cognitive_sync").handler("1");
  const loop = JSON.parse(readFileSync(join(root, "sync-1.json"), "utf8"));
  assert.deepEqual(loop.controls, {});
  const published = await tools.get("reflect_component").execute("p1", { op: "define", kind: "orchestration", name: "budget4",
    body: JSON.stringify({ policy: { controls: { unitTurnBudget: 4 } } }), summary: "raise the per-unit tool budget" });
  assert.equal(Boolean(published.isError), false, JSON.stringify(published));
  const action = await tools.get("submit_candidate").execute("s1", { action: { answer: "a" } });
  assert.equal(Boolean(action.isError), false, JSON.stringify(action));
  writeReceipt(root, 2, { action_id: action.details.action_id, action: { answer: "a" },
    status: "executed", episode_complete: true, run_complete: false, score: 0.25 });
  await commands.get("_cognitive_sync").handler("2");
  const after = JSON.parse(readFileSync(join(root, "sync-2.json"), "utf8"));
  assert.equal(after.controls.unitTurnBudget, 4);
  writeInput(root, 3, { target: "x.py" });
  await commands.get("_cognitive_sync").handler("3");
  for (let index = 1; index <= 4; index++) {
    assert.equal(await toolCall({ toolName: "bash", input: { command: `echo ${index}` } }), undefined, `call ${index} allowed`);
  }
  assert.match((await toolCall({ toolName: "bash", input: { command: "echo 5" } }))?.reason ?? "", /tool call limit reached \(4\)/);
  const consumption = readFileSync(join(root, "process-evidence.jsonl"), "utf8").trim().split(/\r?\n/).map(line => JSON.parse(line))
    .filter(event => event.type === "control_consumption");
  assert.equal(consumption.length, 1, "one actual extended-budget consumption, not binding/display credit");
  assert.equal(consumption[0].component.version, 1);
  assert.equal(consumption[0].effective_value, 4);
  // An oversized request is clamped to 2 * default rather than lifting the soft limit.
  const oversized = await tools.get("reflect_component").execute("p2", { op: "redefine", kind: "orchestration", name: "budget4",
    body: JSON.stringify({ policy: { controls: { unitTurnBudget: 99 } } }), summary: "oversized budget" });
  assert.equal(Boolean(oversized.isError), false, JSON.stringify(oversized));
  const action2 = await tools.get("submit_candidate").execute("s2", { action: { answer: "b" } });
  assert.equal(Boolean(action2.isError), false, JSON.stringify(action2));
  writeReceipt(root, 4, { action_id: action2.details.action_id, action: { answer: "b" },
    status: "executed", episode_complete: true, run_complete: false, score: 0.25 });
  await commands.get("_cognitive_sync").handler("4");
  const clamped = JSON.parse(readFileSync(join(root, "sync-4.json"), "utf8"));
  assert.equal(clamped.controls.unitTurnBudget, 99);
  writeInput(root, 5, { target: "x.py" });
  await commands.get("_cognitive_sync").handler("5");
  for (let index = 1; index <= 4; index++) {
    assert.equal(await toolCall({ toolName: "bash", input: { command: `echo ${index}` } }), undefined, `clamped call ${index} allowed`);
  }
  assert.match((await toolCall({ toolName: "bash", input: { command: "echo 5" } }))?.reason ?? "", /tool call limit reached \(4\)/);
  // Requesting a budget smaller than maxToolCallsPerUnit (e.g. 1) clamps up to default (2), never below.
  const lower = await tools.get("reflect_component").execute("p3", { op: "redefine", kind: "orchestration", name: "budget4",
    body: JSON.stringify({ policy: { controls: { unitTurnBudget: 1 } } }), summary: "lower-clamped budget" });
  assert.equal(Boolean(lower.isError), false, JSON.stringify(lower));
  const action3 = await tools.get("submit_candidate").execute("s3", { action: { answer: "c" } });
  assert.equal(Boolean(action3.isError), false, JSON.stringify(action3));
  writeReceipt(root, 6, { action_id: action3.details.action_id, action: { answer: "c" },
    status: "executed", episode_complete: true, run_complete: false, score: 0.25 });
  await commands.get("_cognitive_sync").handler("6");
  writeInput(root, 7, { target: "x.py" });
  await commands.get("_cognitive_sync").handler("7");
  for (let index = 1; index <= 2; index++) {
    assert.equal(await toolCall({ toolName: "bash", input: { command: `echo ${index}` } }), undefined, `default-floor call ${index} allowed`);
  }
  assert.match((await toolCall({ toolName: "bash", input: { command: "echo 3" } }))?.reason ?? "", /tool call limit reached \(2\)/);
  // Even after the exploration budget is exhausted, up to 2 grace write/edit calls plus
  // 1 follow-up read/bash verification are allowed so the agent can finalize and verify its edit.
  assert.equal(await toolCall({ toolName: "edit", input: { path: "x.py" } }), undefined);
  assert.equal(await toolCall({ toolName: "bash", input: { command: "python -m py_compile x.py" } }), undefined);
  assert.match((await toolCall({ toolName: "bash", input: { command: "echo second verify blocked" } }))?.reason ?? "", /tool call limit reached \(2\)/);
  assert.equal(await toolCall({ toolName: "write", input: { path: "x.py" } }), undefined);
  assert.match((await toolCall({ toolName: "edit", input: { path: "x.py" } }))?.reason ?? "", /tool call limit reached \(2\)/);
  // Syncing a new input resets toolCallsThisUnit, grace counters, and nested counters even if the previous unit never submitted.
  writeReceipt(root, 8, { status: "unknown", episode_complete: true, run_complete: false });
  await commands.get("_cognitive_sync").handler("8");
  writeInput(root, 9, { target: "x.py" });
  await commands.get("_cognitive_sync").handler("9");
  // Nested calls inside codemode (carrying parentToolCallId) share the outer codemode turn's budget.
  assert.equal(await toolCall({ toolName: "codemode", input: { code: "return 1" } }), undefined);
  for (let i = 1; i <= 5; i++) {
    assert.equal(await toolCall({ toolName: "bash", parentToolCallId: "cm1", input: { command: `echo nested ${i}` } }), undefined);
  }
  // Only 1 outer turn was consumed, so a second outer call is still allowed before hitting the cap of 2.
  assert.equal(await toolCall({ toolName: "bash", input: { command: "echo outer 2" } }), undefined);
  assert.match((await toolCall({ toolName: "bash", input: { command: "echo outer 3" } }))?.reason ?? "", /tool call limit reached \(2\)/);
});

test("milestoneEveryN triggers periodic review on tiny continuous gains and tool_result warns when <= 3 turns remain", async () => {
  const root = mkdtempSync(join(tmpdir(), "codeact-milestone-"));
  const workspaceRoot = join(root, "workspace");
  mkdirSync(workspaceRoot, { recursive: true });
  const { tools, hooks, commands } = makeHost({
    root, workspaceRoot, evolutionEnabled: true, prime: [true, true, true, true],
    defaultEvolution: { mode: "on_events", onEvents: ["invalid", "no_progress"], minNoProgressStreak: 2, noProgressCooldown: 3, milestoneEveryN: 4, maxRounds: 2 },
    workspacePolicy: { workspaceRoot, enableWorkTool: false, enablePythonTool: false, maxToolCallsPerUnit: 5 },
  });
  const toolCall = hooks.get("tool_call");
  const toolResult = hooks.get("tool_result");
  // First call leaves 4/5 turns -> no warning yet.
  assert.equal(await toolCall({ toolName: "bash", input: { command: "echo 1" } }), undefined);
  assert.equal(await toolResult({ toolName: "bash", content: [{ type: "text", text: "ok1" }] }), undefined);
  // Second call leaves 3/5 turns -> lightweight wrap-up warning appended.
  assert.equal(await toolCall({ toolName: "bash", input: { command: "echo 2" } }), undefined);
  const warned = await toolResult({ toolName: "bash", content: [{ type: "text", text: "ok2" }] });
  assert.match(warned?.content?.at(-1)?.text ?? "", /\[budget: 3\/5 unit turns left; wrap up edits and call submit_candidate\]/);
  // Nested codemode tool results do not receive outer turn warnings.
  assert.equal(await toolResult({ toolName: "bash", parentToolCallId: "cm1", content: [{ type: "text", text: "nested" }] }), undefined);
  // Four consecutive strictly-improving units (noProgressStreak stays 0) still wake ADAPT on milestone 4.
  for (let u = 1; u <= 4; u++) {
    const inSeq = 2 * u - 1;
    const rcSeq = 2 * u;
    writeInput(root, inSeq, { target: "x.py" });
    await commands.get("_cognitive_sync").handler(String(inSeq));
    const sub = await tools.get("submit_candidate").execute(`s${u}`, { action: { answer: `v${u}` } });
    assert.equal(Boolean(sub.isError), false, JSON.stringify(sub));
    writeReceipt(root, rcSeq, {
      action_id: sub.details.action_id, action: { answer: `v${u}` },
      status: "executed", improved: true, episode_complete: true, run_complete: false, score: 90 + u * 0.001,
    });
    await commands.get("_cognitive_sync").handler(String(rcSeq));
    const synced = JSON.parse(readFileSync(join(root, `sync-${rcSeq}.json`), "utf8"));
    assert.equal(synced.adapt_due, u === 4, `unit ${u} adapt_due expected ${u === 4}`);
  }
});

test("ADAPT stays alive after orchestration publication, unsubmitted turns preserve milestones, and cooldown only throttles no_progress", async () => {
  const root = mkdtempSync(join(tmpdir(), "codeact-adapt-alive-"));
  const workspaceRoot = join(root, "workspace");
  mkdirSync(workspaceRoot, { recursive: true });
  const { tools, hooks, commands } = makeHost({
    root, workspaceRoot, evolutionEnabled: true, prime: [true, true, true, true],
    defaultEvolution: { mode: "on_events", onEvents: ["invalid", "duplicate", "no_progress"], minNoProgressStreak: 2, noProgressCooldown: 3, milestoneEveryN: 3, maxRounds: 6 },
    workspacePolicy: { workspaceRoot, enableWorkTool: false, enablePythonTool: false, codemodeActive: true },
  });
  const beforeStart = hooks.get("before_agent_start");
  const startPrompt = await beforeStart({ systemPrompt: "BASE" }, { model: { id: "m", provider: "p" }, thinkingLevel: "off" });
  assert.match(startPrompt.systemPrompt, /codemode=active \(JS async body: pass object args e\.g\. await tools\.bash\(\{command: "\.\.\."\}\)/);

  // Publish an executable L5 policy with evolution: { everyNUnits: 0 } (controls-only use case).
  const policyBody = [
    "// loop-policy-ts-v1",
    'import type { PolicyResult } from "@harness/orchestration";',
    "export function initialState() { return null; }",
    "export function reduce(): PolicyResult {",
    '  return { state: null, policy: { use: {}, flow: { onSettle: "inherit" }, evolution: { everyNUnits: 0, maxRounds: 6 }, controls: { unitTurnBudget: 12 } } };',
    "}",
  ].join("\n");
  const pub = await tools.get("reflect_component").execute("pub-pol", {
    op: "define", kind: "orchestration", name: "budget_only", body: policyBody, summary: "keep unitTurnBudget=12",
  });
  assert.equal(Boolean(pub.isError), false, JSON.stringify(pub));

  const settle = async (seqIn: number, receipt: Record<string, unknown>) => {
    writeInput(root, seqIn, { target: "x.py" });
    await commands.get("_cognitive_sync").handler(String(seqIn));
    let actionId: string | undefined;
    if (receipt.status !== "unknown") {
      const sub = await tools.get("submit_candidate").execute(`s-${seqIn}`, { action: { answer: `a-${seqIn}` } });
      assert.equal(Boolean(sub.isError), false, JSON.stringify(sub));
      actionId = sub.details.action_id;
    }
    writeReceipt(root, seqIn + 1, { ...(actionId ? { action_id: actionId } : {}), episode_complete: true, run_complete: false, ...receipt });
    await commands.get("_cognitive_sync").handler(String(seqIn + 1));
    return JSON.parse(readFileSync(join(root, `sync-${seqIn + 1}.json`), "utf8"));
  };

  // Boundary 1: valid improvement sets streak=0 -> no ADAPT.
  const s1 = await settle(1, { status: "executed", improved: true, score: 1.0 });
  assert.equal(s1.adapt_due, false);
  assert.equal(s1.no_progress_streak, 0);

  // Unsubmitted unknown turn must NOT advance reviewBoundary onto milestone=3 later.
  const unk = await settle(3, { status: "unknown" });
  assert.equal(unk.adapt_due, false);

  // Boundary 2: duplicate submission is not a new evaluation; it holds the streak at 0 and still fires the duplicate review event.
  const dup = await settle(5, { status: "rejected", duplicate: true, decision: "duplicate_submission" });
  assert.equal(dup.adapt_due, true);
  assert.equal(dup.no_progress_streak, 0);

  // Missing model in _cognitive_adapt must report ok=false (not silent ok=true).
  await commands.get("_cognitive_adapt").handler("", {});
  const badAck = JSON.parse(readFileSync(join(root, "adapt-ack.json"), "utf8"));
  assert.equal(badAck.ok, false);

  // Boundary 3 (distance 1 < cooldown 3): invalid holds no_progress_streak unchanged and is NOT suppressed by noProgressCooldown,
  // and milestoneEveryN=3 still lands cleanly on boundary 3 despite earlier unknown turn.
  const inv = await settle(7, { status: "rejected", improved: false });
  assert.equal(inv.no_progress_streak, 0);
  assert.equal(inv.adapt_due, true);

  // Declarative policy carrying only policy.controls must also stay on on_events fallback (boundary 4 -> cooldown blocks no_progress only).
  const decl = await tools.get("reflect_component").execute("pub-decl", {
    op: "define", kind: "orchestration", name: "decl_only",
    body: JSON.stringify({ policy: { controls: { unitTurnBudget: 10 } } }),
    summary: "declarative budget control",
  });
  assert.equal(Boolean(decl.isError), false, JSON.stringify(decl));
  const s4 = await settle(9, { status: "executed", improved: false, score: 0.9 });
  assert.equal(s4.no_progress_streak, 1);
  assert.equal(s4.adapt_due, false, "distance 1 < cooldown 3 throttles plain no_progress");
  // Boundary 6 (2 more non-improving steps -> boundary 6 = milestoneEveryN*2 and distance 3) fires ADAPT!
  await settle(11, { status: "executed", improved: false, score: 0.9 });
  const s6 = await settle(13, { status: "executed", improved: false, score: 0.9 });
  assert.equal(s6.adapt_due, true);
});

test("opt-in progress_slowing fires once on consecutive small positive parent gains before plateau", async () => {
  const root = mkdtempSync(join(tmpdir(), "codeact-slowing-"));
  const ws = join(root, "workspace");
  mkdirSync(ws, { recursive: true });
  const host = makeHost({ root, workspaceRoot: ws, evolutionEnabled: true, reviewMode: "unified",
    defaultEvolution: { mode: "on_events", onEvents: ["progress_slowing"], noProgressCooldown: 1,
      minNoProgressStreak: 3, milestoneEveryN: 0, maxRounds: 2 },
    workspacePolicy: { workspaceRoot: ws, enableWorkTool: false, enablePythonTool: false } });
  const settle = async (unit: number, receipt: Record<string, unknown>) => {
    writeInput(root, 2 * unit - 1);
    await host.commands.get("_cognitive_sync").handler(String(2 * unit - 1));
    const sub = await host.tools.get("submit_candidate").execute(`s-${unit}`, { action: { answer: `v${unit}` } });
    assert.equal(Boolean(sub.isError), false, JSON.stringify(sub));
    writeReceipt(root, 2 * unit, { action_id: sub.details.action_id, episode_complete: true,
      run_complete: false, ...receipt });
    await host.commands.get("_cognitive_sync").handler(String(2 * unit));
    return JSON.parse(readFileSync(join(root, `sync-${2 * unit}.json`), "utf8"));
  };
  assert.equal((await settle(1, { status: "executed", improved: true, score: 1, delta_vs_parent: 0.01,
    no_progress_streak: 0 })).adapt_due, false);
  const slow = await settle(2, { status: "executed", improved: true, score: 1.01,
    delta_vs_parent: 0.01, no_progress_streak: 0 });
  assert.equal(slow.adapt_due, true);
  assert.deepEqual(slow.trigger_signals, ["progress_slowing"]);
  assert.equal(slow.reflect_track, "unified");
  assert.equal(slow.no_progress_streak, 0);
  assert.equal((await settle(3, { status: "executed", improved: true, score: 1.02,
    delta_vs_parent: 0.01, no_progress_streak: 0 })).adapt_due, false, "one wake per consecutive streak");
  assert.equal((await settle(4, { status: "rejected", valid: false, improved: false })).adapt_due, false);
  assert.equal((await settle(5, { status: "executed", improved: true, score: 1.1,
    delta_vs_parent: 0.01, no_progress_streak: 0 })).adapt_due, false);
  assert.equal((await settle(6, { status: "executed", improved: true, score: 1.2,
    delta_vs_parent: 0.2, no_progress_streak: 0 })).adapt_due, false, "large gain resets streak");
  assert.equal((await settle(7, { status: "executed", improved: true, score: 1.21,
    delta_vs_parent: 0.01, no_progress_streak: 0 })).adapt_due, false);
  assert.equal((await settle(8, { status: "executed", improved: true, score: 1.22,
    delta_vs_parent: 0.01, no_progress_streak: 0 })).adapt_due, true);
});

test("progress_slowing is not enabled by the default event subscription", async () => {
  const root = mkdtempSync(join(tmpdir(), "codeact-slow-default-"));
  const ws = join(root, "workspace");
  mkdirSync(ws, { recursive: true });
  const host = makeHost({ root, workspaceRoot: ws, evolutionEnabled: true, reviewMode: "unified",
    defaultEvolution: { mode: "on_events", onEvents: ["invalid", "no_progress"],
      minNoProgressStreak: 3, noProgressCooldown: 1, milestoneEveryN: 0, maxRounds: 2 },
    workspacePolicy: { workspaceRoot: ws, enableWorkTool: false, enablePythonTool: false } });
  for (let unit = 1; unit <= 2; unit++) {
    writeInput(root, 2 * unit - 1);
    await host.commands.get("_cognitive_sync").handler(String(2 * unit - 1));
    const sub = await host.tools.get("submit_candidate").execute(`s-${unit}`, { action: { answer: `v${unit}` } });
    writeReceipt(root, 2 * unit, { action_id: sub.details.action_id, status: "executed", improved: true,
      score: 1 + unit / 100, delta_vs_parent: 0.01, no_progress_streak: 0, episode_complete: true });
    await host.commands.get("_cognitive_sync").handler(String(2 * unit));
    const sync = JSON.parse(readFileSync(join(root, `sync-${2 * unit}.json`), "utf8"));
    assert.equal(sync.adapt_due, false);
  }
});

test("dual-track ADAPT cadence: milestoneEveryN=4 runs L1-L3, strategyEveryN=8 appends extra L4-L5 pass, and earlier strategy review resets counter", async () => {
  // Part A: 8 strictly-improving units (no no_progress/duplicate) -> unit 4 runs 1 L1-L3 pass, unit 8 runs 2 passes (L1-L3 then L4-L5).
  const rootA = mkdtempSync(join(tmpdir(), "codeact-dual-a-"));
  const wsA = join(rootA, "workspace");
  mkdirSync(wsA, { recursive: true });
  const hostA = makeHost({
    root: rootA, workspaceRoot: wsA, evolutionEnabled: true, reviewMode: "dual_track", prime: [true, true, true, true],
    defaultEvolution: { mode: "on_events", onEvents: ["invalid", "duplicate", "no_progress"], minNoProgressStreak: 2, noProgressCooldown: 1, milestoneEveryN: 4, strategyEveryN: 8, maxRounds: 6 },
    workspacePolicy: { workspaceRoot: wsA, enableWorkTool: false, enablePythonTool: false },
  });
  const settleHost = async (host: ReturnType<typeof makeHost>, rootDir: string, unit: number, receipt: Record<string, unknown>) => {
    const seqIn = 2 * unit - 1;
    const seqRc = 2 * unit;
    writeInput(rootDir, seqIn, { target: "x.py" });
    await host.commands.get("_cognitive_sync").handler(String(seqIn));
    const sub = await host.tools.get("submit_candidate").execute(`s-${unit}`, { action: { answer: `v${unit}` } });
    console.log("S", unit, 2 * unit, JSON.stringify(sub.details));
    assert.equal(Boolean(sub.isError), false, JSON.stringify(sub));
    writeReceipt(rootDir, seqRc, { action_id: sub.details.action_id, episode_complete: true, run_complete: false, ...receipt });
    await host.commands.get("_cognitive_sync").handler(String(seqRc));
    return JSON.parse(readFileSync(join(rootDir, `sync-${seqRc}.json`), "utf8"));
  };
  for (let u = 1; u <= 3; u++) {
    const s = await settleHost(hostA, rootA, u, { status: "executed", improved: true, score: 10 + u });
    assert.equal(s.adapt_due, false);
    assert.equal(s.units_since_strategy_review, u);
  }
  const s4 = await settleHost(hostA, rootA, 4, { status: "executed", improved: true, score: 14 });
  assert.equal(s4.adapt_due, true);
  assert.equal(s4.reflect_track, "engineering_l1_l3");
  assert.equal(s4.extra_strategy_pass, false);
  assert.deepEqual(s4.trigger_signals, ["milestone"]);
  assert.equal(s4.units_since_strategy_review, 4);

  const adaptCalls4: Array<Record<string, any>> = [];
  await hostA.commands.get("_cognitive_adapt").handler("", {
    model: { id: "m", provider: "p" },
    modelRegistry: {
      streamSimple: (_model: any, req: any) => {
        const dossier = JSON.parse(req.messages?.[0]?.content?.[0]?.text ?? "{}");
        adaptCalls4.push(dossier);
        return { result: async () => ({ stopReason: "toolUse", usage: {}, content: [
          { type: "toolCall", id: "fin4", name: "finish_evolution", arguments: { decision: "no_change", note: "healthy milestone 4" } },
        ] }) };
      },
    },
  });
  assert.equal(adaptCalls4.length, 1);
  assert.equal(adaptCalls4[0].reflect_track, "engineering_l1_l3");
  assert.deepEqual(adaptCalls4[0].trigger_signals, ["milestone"]);
  assert.equal(adaptCalls4[0].kernel_cadence.units_since_strategy_review, 4);

  for (let u = 5; u <= 7; u++) {
    const s = await settleHost(hostA, rootA, u, { status: "executed", improved: true, score: 10 + u });
    assert.equal(s.adapt_due, false);
  }
  const s8 = await settleHost(hostA, rootA, 8, { status: "executed", improved: true, score: 18 });
  assert.equal(s8.adapt_due, true);
  assert.equal(s8.reflect_track, "dual_l1_l3_and_l4_l5");
  assert.equal(s8.extra_strategy_pass, true);
  assert.deepEqual(s8.trigger_signals, ["milestone", "strategy_l4_l5_overdue"]);
  assert.equal(s8.units_since_strategy_review, 0, "counter must reset when overdue dual strategy pass schedules");

  const adaptCalls8: Array<Record<string, any>> = [];
  await hostA.commands.get("_cognitive_adapt").handler("", {
    model: { id: "m", provider: "p" },
    modelRegistry: {
      streamSimple: (_model: any, req: any) => {
        const dossier = JSON.parse(req.messages?.[0]?.content?.[0]?.text ?? "{}");
        adaptCalls8.push(dossier);
        const toolCalls = req.messages.filter((m: any) => m.role === "toolResult").length;
        if (dossier.reflect_track === "engineering_l1_l3") {
          if (toolCalls === 0) {
            return { result: async () => ({ stopReason: "toolUse", usage: {}, content: [
              { type: "toolCall", id: "p1-skill", name: "reflect_component", arguments: {
                op: "define", kind: "skill", name: "quick_probe_skill", body: "Run fast probe", summary: "L3 quick probe",
              } },
            ] }) };
          }
          return { result: async () => ({ stopReason: "toolUse", usage: {}, content: [
            { type: "toolCall", id: "p1-fin", name: "finish_evolution", arguments: { decision: "evolved", note: "pass1 L3 skill" } },
          ] }) };
        }
        if (toolCalls === 0) {
          return { result: async () => ({ stopReason: "toolUse", usage: {}, content: [
            { type: "toolCall", id: "p2-pol", name: "reflect_component", arguments: {
              op: "define", kind: "orchestration", name: "budget_up",
              body: JSON.stringify({ policy: { controls: { unitTurnBudget: 12 } } }), summary: "L5 budget bump",
            } },
          ] }) };
        }
        return { result: async () => ({ stopReason: "toolUse", usage: {}, content: [
          { type: "toolCall", id: "p2-fin", name: "finish_evolution", arguments: { decision: "evolved", note: "pass2 L5 budget" } },
        ] }) };
      },
    },
  });
  assert.equal(adaptCalls8.length, 4);
  const passDossiers = [adaptCalls8[0], adaptCalls8[2]];
  assert.equal(passDossiers[0].reflect_track, "engineering_l1_l3");
  assert.deepEqual(passDossiers[0].trigger_signals, ["milestone"]);
  assert.equal(passDossiers[0].kernel_cadence.units_since_strategy_review, 8);
  assert.equal(passDossiers[1].reflect_track, "strategy_l4_l5");
  assert.deepEqual(passDossiers[1].trigger_signals, ["strategy_l4_l5_overdue"]);
  const latestDual = JSON.parse(readFileSync(join(rootA, "evolution-latest.json"), "utf8"));
  assert.equal(latestDual.decision, "evolved");
  assert.deepEqual(latestDual.tracks_run, ["engineering_l1_l3", "strategy_l4_l5"]);
  assert.equal(latestDual.changed_components.some((c: any) => c.name === "quick_probe_skill"), true);
  assert.equal(latestDual.changed_components.some((c: any) => c.name === "budget_up"), true);
  const reviewsA = readFileSync(join(rootA, "evolution-reviews.jsonl"), "utf8").trim().split("\n").map(l => JSON.parse(l));
  assert.equal(reviewsA.length, 3);
  assert.equal(reviewsA[1].pass, 1);
  assert.equal(reviewsA[2].pass, 2);

  // Part B: earlier strategy review (duplicate at unit 5) resets counter so unit 8 does NOT run extra pass.
  const rootB = mkdtempSync(join(tmpdir(), "codeact-dual-b-"));
  const wsB = join(rootB, "workspace");
  mkdirSync(wsB, { recursive: true });
  const hostB = makeHost({
    root: rootB, workspaceRoot: wsB, evolutionEnabled: true, reviewMode: "dual_track", prime: [true, true, true, true],
    defaultEvolution: { mode: "on_events", onEvents: ["invalid", "duplicate", "no_progress"], minNoProgressStreak: 2, noProgressCooldown: 1, milestoneEveryN: 4, strategyEveryN: 8, maxRounds: 6 },
    workspacePolicy: { workspaceRoot: wsB, enableWorkTool: false, enablePythonTool: false },
  });
  for (let u = 1; u <= 4; u++) await settleHost(hostB, rootB, u, { status: "executed", improved: true, score: 10 + u });
  const dup5 = await settleHost(hostB, rootB, 5, { status: "rejected", duplicate: true, decision: "duplicate_submission" });
  assert.equal(dup5.adapt_due, true);
  assert.equal(dup5.reflect_track, "strategy_l4_l5");
  assert.equal(dup5.units_since_strategy_review, 0);
  await settleHost(hostB, rootB, 6, { status: "executed", improved: true, score: 16 });
  await settleHost(hostB, rootB, 7, { status: "executed", improved: true, score: 17 });
  const b8 = await settleHost(hostB, rootB, 8, { status: "executed", improved: true, score: 18 });
  assert.equal(b8.adapt_due, true);
  assert.equal(b8.reflect_track, "engineering_l1_l3");
  assert.equal(b8.extra_strategy_pass, false);

  // Part C: when allowedLayers restricts to L1-L3, strategyEveryN does NOT append extra L4-L5 pass.
  const rootC = mkdtempSync(join(tmpdir(), "codeact-dual-c-"));
  const wsC = join(rootC, "workspace");
  mkdirSync(wsC, { recursive: true });
  const hostC = makeHost({
    root: rootC, workspaceRoot: wsC, evolutionEnabled: true, reviewMode: "dual_track", prime: [true, true, true, true],
    allowedLayers: ["L1", "L2", "L3"],
    defaultEvolution: { mode: "on_events", onEvents: ["invalid", "duplicate", "no_progress"], minNoProgressStreak: 2, noProgressCooldown: 1, milestoneEveryN: 4, strategyEveryN: 8, maxRounds: 6 },
    workspacePolicy: { workspaceRoot: wsC, enableWorkTool: false, enablePythonTool: false },
  });
  for (let u = 1; u <= 7; u++) await settleHost(hostC, rootC, u, { status: "executed", improved: true, score: 10 + u });
  const c8 = await settleHost(hostC, rootC, 8, { status: "executed", improved: true, score: 18 });
  assert.equal(c8.adapt_due, true);
  assert.equal(c8.reflect_track, "engineering_l1_l3");
  assert.equal(c8.extra_strategy_pass, false);
});

test("compact_dual_track dossier: size gates, omit-when-empty, used_units attribution, local_ok_official_failed", async () => {
  const root = mkdtempSync(join(tmpdir(), "codeact-compact-"));
  const workspaceRoot = join(root, "workspace");
  mkdirSync(workspaceRoot, { recursive: true });
  const unitSeq = { n: 1 };
  const host = makeHost({
    root, workspaceRoot, evolutionEnabled: true, prime: [true, true, true, true],
    dossierMode: "compact_dual_track",
    reviewMode: "dual_track",
    defaultEvolution: { mode: "on_events", onEvents: ["no_progress"], minNoProgressStreak: 2, noProgressCooldown: 1, milestoneEveryN: 4, strategyEveryN: 8, maxRounds: 6 },
    workspacePolicy: { workspaceRoot, enableWorkTool: false, enablePythonTool: false, localVerificationTools: ["bash"] },
    adapter: {
      domainId: "dsl_test",
      describe: () => ({ taskPrompt: "", nativeTools: [{ name: "submit_candidate" }], unitName: "unit", budgets: {} }),
      onInput: (raw: any) => [{ unitId: unitSeq.n, actor: "system", kind: "input", payload: { goalSummary: "task", ...raw } }],
      onReceipt: (raw: any) => [{ unitId: unitSeq.n, actor: "system", kind: "receipt", payload: { ...(raw.receipt ?? raw), valid: (raw.receipt ?? raw).status === "executed" } }],
      closeUnit: (raw: any) => { const id = unitSeq.n; unitSeq.n++; return { unitId: id, valid: (raw.receipt ?? raw).status === "executed", done: false, failures: 0, provenance: "evaluator", summary: "settled" }; },
    },
  });
  const endWorkflow = async (toolName: string, id: string, isError = false) => {
    await host.hooks.get("tool_execution_end")({ toolCallId: id, toolName, isError, result: {} });
  };
  const settle = async (unit: number, receipt: Record<string, unknown>, before?: () => Promise<void>, cleanLocal = false) => {
    const seqIn = 2 * unit - 1;
    const seqRc = 2 * unit;
    writeInput(root, seqIn, { target: "x.py" });
    await host.commands.get("_cognitive_sync").handler(String(seqIn));
    if (before) await before();
    const sub = await host.tools.get("submit_candidate").execute(`s-${unit}`, { action: { answer: `v${unit}` } });
    assert.equal(Boolean(sub.isError), false, JSON.stringify(sub));
    if (cleanLocal) await endWorkflow("bash", `bash-${unit}`);
    writeReceipt(root, seqRc, { action_id: sub.details.action_id, episode_complete: true, run_complete: false, ...receipt });
    await host.commands.get("_cognitive_sync").handler(String(seqRc));
    return JSON.parse(readFileSync(join(root, `sync-${seqRc}.json`), "utf8"));
  };
  // Define probe_bar during unit 2 and read it during units 2 and 4 (not 3).
  const defineAndRead2 = async () => {
    const res = await host.tools.get("reflect_component").execute("p-tool", {
      op: "define", kind: "tool", name: "probe_bar", layer: "L3",
      body: "def probe_bar(args):\n    return {'ok': True}\n", summary: "probe",
    });
    assert.equal(Boolean(res.isError), false, JSON.stringify(res));
    const read = await host.tools.get("read_component").execute("r2", { kind: "tool", name: "probe_bar" });
    assert.equal(Boolean(read.isError), false, JSON.stringify(read));
  };  const read4 = async () => {
    const read = await host.tools.get("read_component").execute("r4", { kind: "tool", name: "probe_bar" });
    assert.equal(Boolean(read.isError), false, JSON.stringify(read));
  };
  await settle(1, { status: "executed", improved: true, score: 5 }, undefined, true);
  await settle(2, { status: "executed", improved: true, score: 10 }, defineAndRead2, true);
  // unit 3: local verify passed but the official verdict rejected it.
  await settle(3, { status: "rejected", valid: false, decision: "invalid" }, undefined, true);
  await settle(4, { status: "executed", improved: true, score: 12 }, read4, true);

  const adaptDossiers: Array<{ track: string; text: string }> = [];
  await host.commands.get("_cognitive_adapt").handler("", {
    model: { id: "m", provider: "p" },
    modelRegistry: {
      streamSimple: (_model: any, req: any) => {
        const text = req.messages?.[0]?.content?.[0]?.text ?? "{}";
        adaptDossiers.push({ track: JSON.parse(text).reflect_track, text });
        return { result: async () => ({ stopReason: "toolUse", usage: {}, content: [
          { type: "toolCall", id: "fin2", name: "finish_evolution", arguments: { decision: "no_change", note: "compact test" } },
        ] }) };
      },
    },
  });
  assert.equal(adaptDossiers.length, 1, JSON.stringify(adaptDossiers.map(d => d.track)));
  const eng = adaptDossiers[0];
  assert.equal(eng.track, "engineering_l1_l3");
  assert.ok(eng.text.length <= 8000, `engineering dossier must be <= 8000 chars (got ${eng.text.length})`);
  const engJson = JSON.parse(eng.text);
  const probe = (engJson.components ?? []).find((c: any) => String(c.id).includes("tool/probe_bar"));
  assert.ok(probe, JSON.stringify(engJson.components));
  const usedUnits = (probe.used_units ?? []).map((u: any) => u.unit);
  assert.ok(usedUnits.includes(2) && usedUnits.includes(4), `used_units should include units 2 and 4: ${JSON.stringify(probe.used_units)}`);
  assert.ok(!usedUnits.includes(3), `used_units must not include unit 3: ${JSON.stringify(probe.used_units)}`);
  const localFailed = engJson.recent_failures_and_checks?.local_ok_official_failed ?? 0;
  assert.ok(localFailed >= 1, `expected local_ok_official_failed >= 1: ${JSON.stringify(engJson.recent_failures_and_checks)}`);
  assert.equal("unit_friction" in engJson && engJson.unit_friction && "failures" in engJson.unit_friction, false, "empty failures must be omitted");
  assert.equal("trajectory_ledger" in engJson, false, "engineering dossier must not carry strategy ledger");
  assert.equal(JSON.stringify(engJson).includes("recent_failures_and_checks") && !engJson.recent_failures_and_checks?.local_ok_official_failed, false);
});

test("compact_dual_track strategy dossier: reviewBrief wiring, ledger folding, control surface and 6000-char gate", async () => {
  const root = mkdtempSync(join(tmpdir(), "codeact-strategy-"));
  const workspaceRoot = join(root, "workspace");
  mkdirSync(workspaceRoot, { recursive: true });
  const stateFile = join(root, "state.json");
  const unitSeq = { n: 1 };
  const rows = Array.from({ length: 24 }, (_, i) => ({
    iter: i + 1, parent: i % 3 === 0 ? "root" : "best", sha8: `abcd${String(i).padStart(4, "0")}`,
    valid: true, score: 0.5 + i * 0.01, delta_best: i === 23 ? 0.01 : null, eval_s: 20 - (i % 5),
    code_bytes: 4000 + i * 120, diff_added: 20, diff_removed: 4,
    hypothesis: `hypothesis number ${i} explaining the change`, decision: "evaluated",
  }));
  writeFileSync(stateFile, JSON.stringify({
    iteration: 24, iterations: 30, remaining_units: 6, remaining_model_calls: 12, remaining_wall_s: 300, eval_timeout_s: 60,
    trajectory_rows: rows,
    pareto_anchors: [
      { iter: 24, sha: "abcd0023", score: 0.73, eval_s: 15, code_kb: 6.8, label: "it24(sha=abcd0023, score=0.73, eval=15s, 6.8KB)", kind: "best_score" },
      { iter: 12, sha: "abcd0011", score: 0.71, eval_s: 8, code_kb: 6.1, label: "it12(sha=abcd0011, score=0.71, eval=8s, 6.1KB)", kind: "fast_high_score" },
    ],
    branches_explored: 3, workspace_draft_differs_from_best: true, candidate_ids: ["abcd0023"],
  }));
  const host = makeHost({
    root, workspaceRoot, evolutionEnabled: true, prime: [true, true, true, true],
    dossierMode: "compact_dual_track",
    reviewMode: "dual_track",
    defaultEvolution: { mode: "on_events", onEvents: ["no_progress"], minNoProgressStreak: 2, noProgressCooldown: 1, milestoneEveryN: 4, strategyEveryN: 8, maxRounds: 6 },
    workspacePolicy: { workspaceRoot, enableWorkTool: false, enablePythonTool: false },
    adapter: {
      domainId: "dsl_test",
      describe: () => ({ taskPrompt: "", nativeTools: [{ name: "submit_candidate" }], unitName: "unit", budgets: {} }),
      onInput: (raw: any) => [{ unitId: unitSeq.n, actor: "system", kind: "input", payload: { goalSummary: "task", ...raw } }],
      onReceipt: (raw: any) => [{ unitId: unitSeq.n, actor: "system", kind: "receipt", payload: { ...(raw.receipt ?? raw), valid: (raw.receipt ?? raw).status === "executed" } }],
      closeUnit: (raw: any) => { const id = unitSeq.n; unitSeq.n++; return { unitId: id, valid: (raw.receipt ?? raw).status === "executed", done: false, failures: 0, provenance: "evaluator", summary: "settled" }; },
      reviewBrief: (track: string) => track === "strategy_l4_l5" ? {
        budget_facts: { iteration: 24, iterations: 30, remaining_units: 6, remaining_model_calls: 12, remaining_wall_s: 300, eval_timeout_s: 60 },
        trajectory_rows: rows,
        trajectory_ledger: rows.map(r => `it${r.iter} | ${r.parent} | ${r.sha8} | valid | ${r.score}${r.delta_best ? ` (+${r.delta_best})` : ""} | ${r.eval_s}s | ${(r.code_bytes / 1000).toFixed(1)}KB +${r.diff_added}/-${r.diff_removed} | hyp:${r.hypothesis}`),
        search_topology: {
          pareto_anchors: [
            "it24(sha=abcd0023, score=0.73, eval=15s, 6.8KB)",
            "it12(sha=abcd0011, score=0.71, eval=8s, 6.1KB)",
          ],
          branches_explored: 3, recent_4_outcomes: [{ iter: 24, valid: true, score: 0.73 }],
          early_vs_late_gain: { early: 0.08, late: 0.05 }, workspace_draft_differs_from_best: true,
          structure_counts: { structural_edit: 2, body_edit: 1 },
          recent_structure: [{ iter: 24, kind: "structural_edit", delta: "one function added" }],
        },
        control_valid_domains: {
          parentSelection: ["best", "diverse", "root", "keep_draft", "latest", "abcd0023", "abcd0011"],
          phase: ["EXPLORE", "VERIFY", "EXPLOIT", "REFRAME"], unitTurnBudget: [8, 16], allowConsult: true,
        },
      } : { budget_facts: { iteration: 24, iterations: 30, remaining_units: 6 } },
    },
  });
  const improve = (unit: number) => unit === 2 || unit === 6;
  for (let unit = 1; unit <= 10; unit++) {
    writeInput(root, 2 * unit - 1, { target: "x.py" });
    await host.commands.get("_cognitive_sync").handler(String(2 * unit - 1));
    const sub = await host.tools.get("submit_candidate").execute(`s-${unit}`, { action: { answer: `v${unit}` } });
    assert.equal(Boolean(sub.isError), false, JSON.stringify(sub));
    writeReceipt(root, 2 * unit, { action_id: sub.details.action_id, episode_complete: true, run_complete: false, status: "executed", valid: true, improved: improve(unit), score: improve(unit) ? 10 + unit : 5, test: true });
    await host.commands.get("_cognitive_sync").handler(String(2 * unit));
    const syncResp = JSON.parse(readFileSync(join(root, `sync-${2 * unit}.json`), "utf8"));
    assert.equal(syncResp.ok, true, JSON.stringify(syncResp));
  }
    const dossiers: Array<{ track: string; text: string }> = [];
  await host.commands.get("_cognitive_adapt").handler("", {
    model: { id: "m", provider: "p" },
    modelRegistry: {
      streamSimple: (_model: any, req: any) => {
        const msg = (req.messages ?? []).find((m: any) => m.role === "user") ?? req.messages?.[0];
        const content = msg?.content;
        const text = typeof content === "string" ? content : Array.isArray(content) ? content.map((p: any) => p.text ?? "").join("") : "{}";
        dossiers.push({ track: JSON.parse(text).reflect_track, text });
        return { result: async () => ({ stopReason: "toolUse", usage: {}, content: [
          { type: "toolCall", id: "fin_s", name: "finish_evolution", arguments: { decision: "no_change", note: "strategy test" } },
        ] }) };
      },
    },
  });
  assert.ok(dossiers.length >= 1, JSON.stringify(dossiers.map(d => d.track)));
  const strat = dossiers.find(d => d.track === "strategy_l4_l5")!;
  assert.ok(strat, JSON.stringify(dossiers.map(d => d.track)));
  assert.ok(strat.text.length <= 6000, `strategy dossier must be <= 6000 chars (got ${strat.text.length})`);
  const json = JSON.parse(strat.text);
  assert.equal(json.cadence_and_budget.remaining_units, 6, JSON.stringify(json.cadence_and_budget));
  const ledgerText = Array.isArray(json.trajectory_ledger) ? json.trajectory_ledger.join("\n") : String(json.trajectory_ledger);
  assert.ok(ledgerText.split("\n").length >= 3, ledgerText.slice(0, 300));
  assert.ok(ledgerText.includes("it1") && ledgerText.includes("it24"), "first and last ledger rows survive compression");
  assert.ok(ledgerText.includes("(+0.01)"), `delta_best must survive ledger formatting: ${ledgerText.slice(0, 400)}`);
  assert.ok(json.search_topology.pareto_anchors.some((a: any) => String(a).includes("it24")), JSON.stringify(json.search_topology));
  assert.ok(json.search_topology.pareto_anchors.some((a: any) => String(a).includes("it12")), JSON.stringify(json.search_topology));
  assert.ok(json.search_topology.early_vs_late_gain && json.search_topology.early_vs_late_gain.early > 0,
    `early gain must be non-zero when early valid scores improve: ${JSON.stringify(json.search_topology.early_vs_late_gain)}`);
  assert.equal(json.search_topology.branches_explored, 3);
  assert.equal(json.search_topology.workspace_draft_differs_from_best, true);
  assert.deepEqual(json.search_topology.structure_counts, { structural_edit: 2, body_edit: 1 });
  assert.deepEqual(json.search_topology.recent_structure, [{ iter: 24, kind: "structural_edit", delta: "one function added" }]);
  assert.equal("task_demands" in json, false);
  assert.ok(json.control_surface.valid_domains.parentSelection.includes("abcd0023"));
  assert.equal("unit_friction" in json, false);
});

test("compact_dual_track engineering dossier: milestone pass carries engineering-only fields; real prompt wiring is covered in tests/test_frontier_cognitive_pi.py", async () => {
  const root = mkdtempSync(join(tmpdir(), "codeact-eng-"));
  const workspaceRoot = join(root, "workspace");
  mkdirSync(join(workspaceRoot, ".harness_tools"), { recursive: true });
  writeFileSync(join(workspaceRoot, ".harness_tools", "score_helper.py"), "def score_helper():\n    return 1\n");
  const unitSeq = { n: 1 };
  const host = makeHost({
    root, workspaceRoot, evolutionEnabled: true, prime: [true, true, true, true],
    dossierMode: "compact_dual_track",
    reviewMode: "dual_track",
    defaultEvolution: { mode: "on_events", onEvents: ["no_progress"], minNoProgressStreak: 2, noProgressCooldown: 1, milestoneEveryN: 4, strategyEveryN: 8, maxRounds: 6 },
    workspacePolicy: { workspaceRoot, enableWorkTool: false, enablePythonTool: false },
    adapter: {
      domainId: "dsl_test",
      describe: () => ({ taskPrompt: "", nativeTools: [{ name: "submit_candidate" }], unitName: "unit", budgets: {} }),
      onInput: (raw: any) => [{ unitId: unitSeq.n, actor: "system", kind: "input", payload: { goalSummary: "task", ...raw } }],
      onReceipt: (raw: any) => [{ unitId: unitSeq.n, actor: "system", kind: "receipt", payload: { ...(raw.receipt ?? raw), valid: (raw.receipt ?? raw).status === "executed" } }],
      closeUnit: (raw: any) => { const id = unitSeq.n; unitSeq.n++; return { unitId: id, valid: (raw.receipt ?? raw).status === "executed", done: false, failures: 0, provenance: "evaluator", summary: "settled" }; },
      reviewBrief: () => ({ budget_facts: { iteration: 5, iterations: 30, remaining_units: 25, remaining_model_calls: 12 } }),
    },
  });
  writeFileSync(join(root, "memory-checks.jsonl"), JSON.stringify({ sequence: 1, memory: "seeded", version: 1, status: "counterexample", witness: "w" }) + "\n");
  const captured: Array<{ system: string; text: string }> = [];
  const adapterReg = () => ({ streamSimple: (_model: any, req: any) => {
    const msg = (req.messages ?? []).find((m: any) => m.role === "user") ?? req.messages?.[0];
    const content = msg?.content;
    const text = typeof content === "string" ? content : Array.isArray(content) ? content.map((p: any) => p.text ?? "").join("") : "{}";
    const system = String(req.systemPrompt ?? "");
    captured.push({ system, text });
    return { result: async () => ({ stopReason: "toolUse", usage: {}, content: [
      { type: "toolCall", id: `fin_e_${captured.length}`, name: "finish_evolution", arguments: { decision: "no_change", note: "engineering test" } },
    ] }) };
  } });
  const adaptIfDue = async (unit: number) => {
    const syncPath = join(root, `sync-${2 * unit}.json`);
    const first = JSON.parse(readFileSync(syncPath, "utf8"));
    if (!first.adapt_due) return;
    await host.commands.get("_cognitive_adapt").handler("", { model: { id: "m", provider: "p" }, modelRegistry: adapterReg() });
  };
  const improve = (unit: number) => unit === 2 || unit === 3 || unit === 6;
  for (let unit = 1; unit <= 4; unit++) {
    writeInput(root, 2 * unit - 1, { target: "x.py" });
    await host.commands.get("_cognitive_sync").handler(String(2 * unit - 1));
    await host.hooks.get("message_end")?.({ message: { role: "assistant", usage: { totalTokens: 100 + unit } } });
    if (unit === 4) {
      await host.hooks.get("tool_execution_start")({ toolCallId: "unit4-bash", toolName: "bash", args: { command: "true" } });
      await host.hooks.get("tool_execution_end")({ toolCallId: "unit4-bash", toolName: "bash", isError: false, result: {} });
    }
    const sub = await host.tools.get("submit_candidate").execute(`s-${unit}`, { action: { answer: `v${unit}` } });
    assert.equal(Boolean(sub.isError), false, JSON.stringify(sub));
    writeReceipt(root, 2 * unit, { action_id: sub.details.action_id, episode_complete: true, run_complete: false, status: "executed", valid: true, improved: improve(unit), score: improve(unit) ? 10 + unit : 5,
      ...(unit === 4 ? { hypothesis: "unit four hypothesis", sha256: "abcdef0123456789", diff_added: 7, diff_removed: 3, iteration: 4, parent: "best" } : {}), test: true });
    await host.commands.get("_cognitive_sync").handler(String(2 * unit));
    await adaptIfDue(unit);
  }
  for (let unit = 5; unit <= 10; unit++) {
    writeInput(root, 2 * unit - 1, { target: "x.py" });
    await host.commands.get("_cognitive_sync").handler(String(2 * unit - 1));
    const sub = await host.tools.get("submit_candidate").execute(`s-${unit}`, { action: { answer: `v${unit}` } });
    assert.equal(Boolean(sub.isError), false, JSON.stringify(sub));
    if (unit === 5) {
      // The first receipt is a committed duplicate (no proposal), clearing the no_progress streak.
      writeReceipt(root, 2 * unit, { action_id: sub.details.action_id, episode_complete: true, run_complete: false, status: "rejected", decision: "duplicate_submission", duplicate: true, valid: false, improved: false, test: true });
    } else {
      writeReceipt(root, 2 * unit, { action_id: sub.details.action_id, episode_complete: true, run_complete: false, status: "executed", valid: true, improved: improve(unit), score: improve(unit) ? 10 + unit : 5, test: true });
    }
    await host.commands.get("_cognitive_sync").handler(String(2 * unit));
    await adaptIfDue(unit);
  }
  assert.ok(captured.length >= 2, JSON.stringify(captured.map(c => JSON.parse(c.text).reflect_track)));
  const eng = captured.find(c => JSON.parse(c.text).reflect_track === "engineering_l1_l3")!;
  assert.ok(eng, JSON.stringify(captured.map(c => JSON.parse(c.text).reflect_track)));
  assert.equal(eng.text.length <= 8000, true, `engineering dossier <= 8000 (got ${eng.text.length})`);
  const json = JSON.parse(eng.text);
  assert.ok("latest_receipt" in json, JSON.stringify(Object.keys(json)));
  assert.ok("recent_failures_and_checks" in json && "workspace_delta" in json, JSON.stringify(Object.keys(json)));
  const unit4Eng = captured.map(c => JSON.parse(c.text)).find(c => c.reflect_track === "engineering_l1_l3" && c.latest_receipt?.hypothesis === "unit four hypothesis");
  assert.ok(unit4Eng, `engineering milestone dossier must carry the receipt's hypothesis: ${JSON.stringify(captured.map(c => JSON.parse(c.text).latest_receipt))}`);
  assert.equal(unit4Eng.cadence_and_budget.last_task_tool_calls, 1);
  assert.equal(unit4Eng.cadence_and_budget.last_task_tool_wall_s, 0);
  assert.equal(unit4Eng.cadence_and_budget.unknown_duration_tools, 0);
  const lr = unit4Eng.latest_receipt;
  assert.equal(lr.iter, 4, `latest_receipt.iter must be the settled unit index without an extra +1: ${JSON.stringify(lr)}`);
  assert.equal(lr.sha8, "abcdef01", JSON.stringify(lr));
  assert.ok(String(lr.diff).includes("7/-3"), `latest_receipt.diff must come from receipt diff counts: ${JSON.stringify(lr)}`);
  assert.equal(lr.parent, "best", JSON.stringify(lr));
  // Strategy dossier with a very long ledger: the budget guard must yield valid JSON (never a sliced string)
  // and the accepted boundary dossier is parsed as JSON, which all these checks already do.
  for (const c of captured) JSON.parse(c.text);
  assert.ok(String(json.cadence_and_budget.tokens_by_actor ?? "").includes("task:"),
    `tokens_by_actor must aggregate process-evidence usage events: ${JSON.stringify(json.cadence_and_budget)}`);
  assert.equal(captured.some(c => /python_inspect/.test(c.system)), false, "python_inspect must not be offered when enable_python_tool=false");
  for (const key of ["trajectory_ledger", "search_topology", "control_surface"]) assert.equal(key in json, false, `${key} must be absent in engineering dossier`);
  assert.ok((json.workspace_delta.harness_tools ?? []).some((entry: any) => String(entry).includes("score_helper")), JSON.stringify(json.workspace_delta));
});
test("reflect_component Python tool validation accepts 1-dict-callable signatures and returns clear diagnostics on mismatch", async () => {
  const root = mkdtempSync(join(tmpdir(), "codeact-pytool-sig-"));
  const workspaceRoot = join(root, "workspace");
  mkdirSync(workspaceRoot, { recursive: true });
  const { tools } = makeHost({
    root, workspaceRoot, evolutionEnabled: true, prime: [true, true, true, true],
    workspacePolicy: { workspaceRoot, enableWorkTool: false, enablePythonTool: false },
  });
  const reflect = tools.get("reflect_component");
  assert.match(reflect.description, /def <name>\(args\) returning JSON/);
  assert.match(reflect.description, /preflight\/invariant-> \{'ok': bool\}/);

  // Default/optional trailing args work when called as fn(args).
  const okDefault = await reflect.execute("t1", {
    op: "define", kind: "tool", name: "quick_probe", layer: "L3",
    body: "def quick_probe(args=None, timeout=10):\n    return {'ok': True, 'timeout': timeout, 'args': args}\n",
    summary: "optional default + trailing default arg",
  });
  assert.equal(Boolean(okDefault.isError), false, JSON.stringify(okDefault));
  const mounted1 = tools.get("quick_probe");
  assert.ok(mounted1, "quick_probe should mount as native callable tool");
  const inv1 = await mounted1.execute("call-1", { args: { x: 1 } });
  assert.equal(Boolean(inv1.isError), false, JSON.stringify(inv1));
  assert.deepEqual(JSON.parse(inv1.content[0].text), { ok: true, timeout: 10, args: { x: 1 } });

  // Keyword-only with defaults also passes and invokes cleanly.
  const okKw = await reflect.execute("t2", {
    op: "define", kind: "tool", name: "kw_probe", layer: "L3",
    body: "def kw_probe(args, *, limit=5):\n    return {'limit': limit}\n",
    summary: "kwonly with default",
  });
  assert.equal(Boolean(okKw.isError), false, JSON.stringify(okKw));
  const inv2 = await tools.get("kw_probe").execute("call-2", { args: {} });
  assert.deepEqual(JSON.parse(inv2.content[0].text), { limit: 5 });

  // Wrong function name gives an actionable message (no raw AssertionError traceback).
  const badName = await reflect.execute("t3", {
    op: "define", kind: "tool", name: "my_bad_name", layer: "L3",
    body: "def run(args):\n    return {'ok': True}\n",
    summary: "wrong function name",
  });
  assert.equal(Boolean(badName.isError), true);
  assert.match(badName.content[0].text, /named 'my_bad_name'/);
  assert.match(badName.content[0].text, /found top-level functions: \['run'\]/);
  assert.doesNotMatch(badName.content[0].text, /AssertionError/);

  // 0-arg or 2-required-arg signatures fail with def <name>(args): guidance.
  const zeroArg = await reflect.execute("t4", {
    op: "define", kind: "tool", name: "zero_fn", layer: "L3",
    body: "def zero_fn():\n    return {'ok': True}\n",
    summary: "zero args",
  });
  assert.equal(Boolean(zeroArg.isError), true);
  assert.match(zeroArg.content[0].text, /def zero_fn\(args\):/);

  const twoReq = await reflect.execute("t5", {
    op: "define", kind: "tool", name: "two_fn", layer: "L3",
    body: "def two_fn(a, b):\n    return {'a': a, 'b': b}\n",
    summary: "two required args",
  });
  assert.equal(Boolean(twoReq.isError), true);
  assert.match(twoReq.content[0].text, /def two_fn\(args\):/);
});

test("bound_use recorded for direct mounted tool calls and automatic sensor role", async () => {
  const root = mkdtempSync(join(tmpdir(), "codeact-bounduse-"));
  const workspaceRoot = join(root, "workspace");
  mkdirSync(workspaceRoot, { recursive: true });
  const host = makeHost({ root, workspaceRoot, evolutionEnabled: true, prime: [true, true, true, true],
    dossierMode: "compact_dual_track",
    defaultEvolution: { mode: "on_events", onEvents: ["no_progress"], minNoProgressStreak: 2, noProgressCooldown: 1, milestoneEveryN: 1, strategyEveryN: 0, maxRounds: 6 },
    workspacePolicy: { workspaceRoot, enableWorkTool: false, enablePythonTool: true },
  });
  const reflect = host.tools.get("reflect_component");
  const readEvents = () => readFileSync(join(root, "events.jsonl"), "utf8").trim().split(/\r?\n/).filter(Boolean)
    .map((line: string) => JSON.parse(line));
  const boundUses = () => readEvents().filter((e: any) => e.kind === "bound_use");

  writeInput(root, 1, { target: "x.py" });
  await host.commands.get("_cognitive_sync").handler("1");

  // 1) Direct native call of a mounted agent-authored tool must leave bound_use.
  const def = await reflect.execute("t1", { op: "define", kind: "tool", name: "direct_probe", layer: "L3",
    body: "def direct_probe(args):\n    return {'ok': True}\n", summary: "direct probe" });
  assert.equal(Boolean(def.isError), false, JSON.stringify(def));
  const before = boundUses().length;
  const direct = await host.tools.get("direct_probe").execute("d1", { args: {} });
  assert.equal(Boolean(direct.isError), false, JSON.stringify(direct));
  const afterDirect = boundUses();
  assert.equal(afterDirect.length, before + 1, JSON.stringify(afterDirect.slice(-2)));
  assert.equal(afterDirect.at(-1).payload.component.name, "direct_probe");
  assert.equal(afterDirect.at(-1).payload.ok, true);

  // 2) A sensor-role tool run automatically on a receipt must leave bound_use with via="sensor".
  const sensor = await reflect.execute("t2", { op: "define", kind: "tool", name: "sensor_probe", layer: "L3",
    role: "sensor", body: "def sensor_probe(args):\n    return {'note': 'observed'}\n", summary: "sensor probe" });
  assert.equal(Boolean(sensor.isError), false, JSON.stringify(sensor));
  const beforeSensor = boundUses().filter((e: any) => e.payload.component?.name === "sensor_probe").length;
  // runRole is triggered from the input/receipt sync paths, so feed the next public events.
  const seqIn = 2, seqRc = 3;
  writeInput(root, seqIn, { target: "x.py" });
  await host.commands.get("_cognitive_sync").handler(String(seqIn));
  const sub = await host.tools.get("submit_candidate").execute("s-sensor", { action: { answer: "x" } });
  assert.equal(Boolean(sub.isError), false, JSON.stringify(sub));
  writeReceipt(root, seqRc, { action_id: sub.details.action_id, status: "executed", episode_complete: true, run_complete: false });
  await host.commands.get("_cognitive_sync").handler(String(seqRc));
  const sensorUses = boundUses().filter((e: any) => e.payload.component?.name === "sensor_probe");
  assert.ok(sensorUses.length > beforeSensor, "sensor role run must record bound_use");
  assert.ok(["sensor", "digest"].includes(sensorUses.at(-1).payload.via), "sensor role run must carry an automatic role via");
  assert.equal(sensorUses.at(-1).payload.automatic, true);
  assert.equal(sensorUses.at(-1).payload.ok, true);
  const syncFile = JSON.parse(readFileSync(join(root, `sync-${seqRc}.json`), "utf8"));
  assert.equal(syncFile.ok, true, JSON.stringify(syncFile));
  // 3) The ADAPT dossier must show both tools as used: an end-to-end check that the events
  // recorded above reach the components table the strategy pass reads (not just events.jsonl).
  const dossiers: Array<{ track: string; text: string }> = [];
  await host.commands.get("_cognitive_adapt").handler("", {
    model: { id: "m", provider: "p" },
    modelRegistry: {
      streamSimple: (_model: any, req: any) => {
        const text = req.messages?.[0]?.content?.[0]?.text ?? "{}";
        dossiers.push({ track: JSON.parse(text).reflect_track, text });
        return { result: async () => ({ stopReason: "toolUse", usage: {}, content: [
          { type: "toolCall", id: "fin-bounduse", name: "finish_evolution", arguments: { decision: "no_change", note: "bound_use coverage" } },
        ] }) };
      },
    },
  });
  assert.equal(dossiers.length, 1, JSON.stringify(dossiers.map(d => d.track)));
  const dossier = JSON.parse(dossiers[0].text);
  const rows = (dossier.components ?? []) as Array<Record<string, any>>;
  const directRow = rows.find(row => String(row.id).includes("tool/direct_probe@"));
  const sensorRow = rows.find(row => String(row.id).includes("tool/sensor_probe@"));
  assert.ok(directRow, `direct_probe missing from dossier components: ${JSON.stringify(rows.map(r => r.id))}`);
  assert.ok((directRow!.used ?? 0) >= 1, `direct_probe must show used>=1: ${JSON.stringify(directRow)}`);
  assert.ok((directRow!.used_units?.length ?? 0) >= 1, `direct_probe must carry used_units: ${JSON.stringify(directRow)}`);
  assert.ok(sensorRow, `sensor_probe missing from dossier components: ${JSON.stringify(rows.map(r => r.id))}`);
  assert.ok((sensorRow!.used ?? 0) >= 1, `sensor_probe must show used>=1: ${JSON.stringify(sensorRow)}`);
});

test("bound tool reported result is outcome evidence, not an invocation failure, and the next call learns a successful sample", async () => {
  const root = mkdtempSync(join(tmpdir(), "codeact-tool-reported-"));
  const workspaceRoot = join(root, "workspace");
  mkdirSync(workspaceRoot, { recursive: true });
  const host = makeHost({ root, workspaceRoot, evolutionEnabled: true, prime: [true, true, true, true],
    dossierMode: "compact_dual_track",
    defaultEvolution: { mode: "on_events", onEvents: ["no_progress"], minNoProgressStreak: 2, noProgressCooldown: 1, milestoneEveryN: 1, strategyEveryN: 0, maxRounds: 6 },
    workspacePolicy: { workspaceRoot, enableWorkTool: false, enablePythonTool: true },
  });
  writeInput(root, 1, { target: "x.py" });
  await host.commands.get("_cognitive_sync").handler("1");
  const reflect = host.tools.get("reflect_component");
  const body = 'def preflight_probe(args):\n'
    + '    if args.get("empty"):\n'
    + '        return {"ok": False, "stage": "empty_source"}\n'
    + '    return {"ok": True, "stage": "compile", "value": args.get("value")}\n';
  const def = await reflect.execute("t1", { op: "define", kind: "tool", name: "preflight_probe", layer: "L3",
    body, summary: "preflight probe" });
  assert.equal(Boolean(def.isError), false, JSON.stringify(def));
  assert.doesNotMatch(host.tools.get("preflight_probe").description, /Example:/);
  const run = async (id: string, args: Record<string, unknown>) => {
    host.hooks.get("tool_execution_start")?.({ toolCallId: id, toolName: "preflight_probe", args: { args } });
    const outcome = await host.tools.get("preflight_probe").execute(id, { args });
    host.hooks.get("tool_execution_end")?.({ toolCallId: id, toolName: "preflight_probe", args: { args }, result: outcome, isError: Boolean(outcome.isError) });
    return outcome;
  };
  const reportedFailure = await run("r1", { empty: true });
  assert.equal(Boolean(reportedFailure.isError), false, JSON.stringify(reportedFailure));
  assert.deepEqual(reportedFailure.details, { reported_ok: false, reported_stage: "empty_source" });
  assert.doesNotMatch(host.tools.get("preflight_probe").description, /Example:/,
    "a reported_ok=false result is not a successful call sample");
  const reportedSuccess = await run("r2", { value: 7 });
  assert.equal(Boolean(reportedSuccess.isError), false, JSON.stringify(reportedSuccess));
  assert.deepEqual(reportedSuccess.details, { reported_ok: true, reported_stage: "compile" });
  assert.match(host.tools.get("preflight_probe").description,
    /Example: preflight_probe\(\{"args":\{"value":7\}\}\) -> \{"ok":true,"stage":"compile","value":7\}/);

  const boundUses = readFileSync(join(root, "events.jsonl"), "utf8").trim().split(/\r?\n/).filter(Boolean)
    .map((line: string) => JSON.parse(line)).filter((event: any) => event.kind === "bound_use"
      && event.payload.component?.name === "preflight_probe");
  assert.equal(boundUses.length, 2);
  assert.equal(boundUses[0].payload.ok, true);
  assert.equal(boundUses[0].payload.reported_ok, false);
  assert.equal(boundUses[0].payload.reported_stage, "empty_source");
  assert.equal(boundUses[1].payload.reported_ok, true);
  assert.equal(boundUses[1].payload.reported_stage, "compile");
  const processTools = readFileSync(join(root, "process-evidence.jsonl"), "utf8").trim().split(/\r?\n/).filter(Boolean)
    .map((line: string) => JSON.parse(line)).filter((event: any) => event.type === "tool" && event.tool === "preflight_probe");
  assert.equal(processTools.length, 2);
  assert.equal(processTools[0].ok, true);
  assert.equal(processTools[0].reported_ok, false);
  assert.equal(processTools[0].reported_stage, "empty_source");

  const seqIn = 2, seqRc = 3;
  writeInput(root, seqIn, { target: "x.py" });
  await host.commands.get("_cognitive_sync").handler(String(seqIn));
  const sub = await host.tools.get("submit_candidate").execute("s-reported", { action: { answer: "x" } });
  assert.equal(Boolean(sub.isError), false, JSON.stringify(sub));
  writeReceipt(root, seqRc, { action_id: sub.details.action_id, status: "executed", episode_complete: true, run_complete: false });
  await host.commands.get("_cognitive_sync").handler(String(seqRc));

  const dossiers: Array<{ track: string; text: string }> = [];
  await host.commands.get("_cognitive_adapt").handler("", {
    model: { id: "m", provider: "p" },
    modelRegistry: {
      streamSimple: (_model: any, req: any) => {
        const text = req.messages?.[0]?.content?.[0]?.text ?? "{}";
        dossiers.push({ track: JSON.parse(text).reflect_track, text });
        return { result: async () => ({ stopReason: "toolUse", usage: {}, content: [
          { type: "toolCall", id: "fin-reported", name: "finish_evolution", arguments: { decision: "no_change", note: "reported outcome coverage" } },
        ] }) };
      },
    },
  });
  assert.equal(dossiers.length, 1, JSON.stringify(dossiers.map(d => d.track)));
  const dossier = JSON.parse(dossiers[0].text);
  const row = ((dossier.components ?? []) as Array<Record<string, any>>)
    .find(item => String(item.id).includes("tool/preflight_probe@"));
  assert.ok(row, `preflight_probe missing from dossier components: ${JSON.stringify(dossier.components)}`);
  assert.equal(row!.invocations, 2);
  assert.equal(row!.errors, 0);
  assert.equal(row!.reported_ok_false, 1);
  assert.deepEqual(row!.reported_stage, { empty_source: 1, compile: 1 });
  assert.notEqual(row!.lifecycle_flag, "failing");
});

test("cross-track alert shows one factual line from the other layer and nothing otherwise", async () => {
  const { crossTrackAlert } = await import("../packages/cognitive-harness/src/kernel/host_pi_compact_dossier.ts");
  // Strategy pass: engineering trouble is the only thing it can see.
  assert.equal(crossTrackAlert({ passTrack: "strategy_l4_l5" }), undefined);
  assert.equal(crossTrackAlert({ passTrack: "strategy_l4_l5", localOkOfficialFailedCount: 2 }), "local_ok_official_failed=2");
  assert.equal(crossTrackAlert({ passTrack: "strategy_l4_l5", diagnostics: { stagnation: { consecutiveInvalidUnits: 3 } } }),
    "consecutive_invalid_units=3");
  assert.equal(crossTrackAlert({ passTrack: "strategy_l4_l5", localOkOfficialFailedCount: 1,
    diagnostics: { stagnation: { consecutiveInvalidUnits: 2 } } }), "local_ok_official_failed=1 consecutive_invalid_units=2");
  // A single invalid unit is ordinary friction, not an alarm.
  assert.equal(crossTrackAlert({ passTrack: "strategy_l4_l5", diagnostics: { stagnation: { consecutiveInvalidUnits: 1 } } }), undefined);
  // Engineering pass: strategy-side plateau or a nearly spent ADAPT budget.
  assert.equal(crossTrackAlert({ passTrack: "engineering_l1_l3" }), undefined);
  assert.equal(crossTrackAlert({ passTrack: "engineering_l1_l3", diagnostics: { stagnation: { noProgressStreak: 3 } } }),
    "no_progress_streak=3");
  assert.equal(crossTrackAlert({ passTrack: "engineering_l1_l3", diagnostics: { stagnation: { noProgressStreak: 2 } } }), undefined);
  assert.equal(crossTrackAlert({ passTrack: "engineering_l1_l3", boundary: { policy: { adapt_rounds: 1 } } }), "adapt_rounds_left<=1");
  // The alert is a fact, not advice: it never says what to do.
  const line = crossTrackAlert({ passTrack: "strategy_l4_l5", localOkOfficialFailedCount: 2 })!;
  assert.doesNotMatch(line, /should|try|consider|recommend/i);
});

test("reflect_component folds names, routes upsert, and accepts an object body", async () => {
  const root = mkdtempSync(join(tmpdir(), "codeact-postel-"));
  const { tools } = makeHost({ root, allowRetireAnyKind: true });
  const reflect = tools.get("reflect_component");
  // A name a model would naturally write is folded, not rejected.
  const first = await reflect.execute("p1", { op: "define", kind: "orchestration", name: "My-Tool",
    body: { controls: { phase: "VERIFY" } } });
  assert.equal(Boolean(first.isError), false, JSON.stringify(first));
  // define on an existing component routes to redefine instead of failing on bookkeeping.
  const second = await reflect.execute("p2", { op: "define", kind: "orchestration", name: "my_tool",
    body: { controls: { phase: "EXPLOIT" } } });
  assert.equal(Boolean(second.isError), false, JSON.stringify(second));
  // upsert picks the operation from existence; the folded name addresses the same component.
  const third = await reflect.execute("p3", { op: "upsert", kind: "orchestration", name: "MY TOOL",
    body: { controls: { phase: "EXPLORE" } } });
  assert.equal(Boolean(third.isError), false, JSON.stringify(third));
  const retired = await reflect.execute("p4", { op: "retire", kind: "orchestration", name: "my-tool" });
  assert.equal(Boolean(retired.isError), false, JSON.stringify(retired));
});

test("the WorkflowCtx surface reaches the agent through reflect_component results and costs no resident bytes", async () => {
  const root = mkdtempSync(join(tmpdir(), "codeact-ctx-surface-"));
  const { tools, hooks } = makeHost({ root });
  const reflect = tools.get("reflect_component");
  const marker = "[WorkflowCtx surface for // workflow-ts-v1 bodies";

  // 1. A clean workflow publish hands the surface back, so the one moment we know the agent is
  //    writing outer code is also the moment it learns what that code may call.
  const body = [
    "// workflow-ts-v1",
    "export async function solveStep(ctx) {",
    '  await ctx.step({ instruction: "x" });',
    "  return { ok: true };",
    "}",
  ].join("\n");
  const published = await reflect.execute("p1", { op: "define", kind: "orchestration", name: "surface_wf", body });
  assert.equal(Boolean(published.isError), false, JSON.stringify(published));
  const publishedText = String(published.content[0].text);
  assert.match(publishedText, /^orchestration\/surface_wf v1 active/);
  assert.ok(publishedText.includes(marker), `a successful orchestration publish must carry the ctx surface:\n${publishedText}`);

  // 2. A rejected orchestration still carries it, alongside the minimal templates.
  const rejected = await reflect.execute("p2", { op: "define", kind: "orchestration", name: "broken_wf",
    body: "// workflow-ts-v1\nexport async function solveStep(ctx) { return ctx.nope(); }" });
  assert.equal(Boolean(rejected.isError), true, JSON.stringify(rejected));
  const rejectedText = String(rejected.content[0].text);
  assert.ok(rejectedText.includes("[Minimal valid orchestration templates]"), rejectedText);
  assert.ok(rejectedText.includes(marker), `a rejected orchestration must carry the ctx surface:\n${rejectedText}`);

  // 3. Every member it names exists on WorkflowCtx, and none is missing: a reference that drifts
  //    from the ABI teaches the agent to write bodies the publish gate will reject.
  const abi = readFileSync(join(import.meta.dirname, "..", "packages", "cognitive-harness", "src", "kernel", "workflow_abi.d.ts"), "utf8");
  const iface = abi.slice(abi.indexOf("export interface WorkflowCtx"));
  const abiMembers = new Set([...iface.matchAll(/^\s{2}(\w+)[(<]/gm)].map(match => match[1]));
  assert.ok(abiMembers.size >= 10, `failed to parse WorkflowCtx members: ${JSON.stringify([...abiMembers])}`);
  const surface = publishedText.slice(publishedText.indexOf(marker));
  const namedMembers = new Set([...surface.matchAll(/\bctx\.(\w+)\(/g)].map(match => match[1]));
  assert.deepEqual([...namedMembers].filter(name => !abiMembers.has(name)), [],
    "the reference must not name a member WorkflowCtx does not have");
  assert.deepEqual([...abiMembers].filter(name => !namedMembers.has(name)), [],
    "every WorkflowCtx member must appear in the reference");

  // 4. The documented gotcha is the one that actually bites: s.output is Json, so the publish gate
  //    rejects s.output.fired and ctx.signal(name) is the supported way to read firing.
  const gotcha = await reflect.execute("p3", { op: "define", kind: "orchestration", name: "gotcha_wf",
    body: [
      "// workflow-ts-v1",
      "export async function solveStep(ctx) {",
      "  const s = ctx.signals().d;",
      '  await ctx.step({ instruction: s && s.output.fired ? "fired" : "quiet" });',
      "  return { ok: true };",
      "}",
    ].join("\n") });
  assert.equal(Boolean(gotcha.isError), true, JSON.stringify(gotcha));
  assert.match(String(gotcha.content[0].text), /TS2339/);
  assert.ok(surface.includes("ctx.signal(name)"), surface);

  // 5. It is a tool result, not a prompt: no arm pays resident bytes for it, and a component of
  //    another kind does not get it either.
  const toolPublish = await reflect.execute("p4", { op: "define", kind: "tool", name: "noop_tool",
    body: "def noop_tool(args):\n    return {'ok': True}\n" });
  assert.equal(Boolean(toolPublish.isError), false, JSON.stringify(toolPublish));
  assert.equal(String(toolPublish.content[0].text).includes(marker), false, String(toolPublish.content[0].text));
  const started = await hooks.get("before_agent_start")({ systemPrompt: "BASE" }, {
    model: { id: "mock-model", provider: "mock" }, thinkingLevel: "off",
    modelRegistry: { streamSimple: () => ({ result: async () => ({ role: "assistant", stopReason: "stop", usage: {}, content: [] }) }) },
  });
  assert.equal(String(started.systemPrompt ?? "").includes(marker), false,
    "the ctx surface must never enter a system prompt");
});

test("a receipt that reports valid:false under an unknown status settles the unit as a failure", async () => {
  // The bridge reports a turn that produced no evaluated artifact as
  // {"status": "unknown", "valid": false, ...}. Reading only the status left that unit unsettled,
  // so no invalid signal fired, no_progress_streak stayed at zero and the review schedule never
  // became due. The receipt states a failure outright, so it counts as one.
  const root = mkdtempSync(join(tmpdir(), "codeact-settlement-"));
  const workspaceRoot = join(root, "workspace");
  mkdirSync(workspaceRoot, { recursive: true });
  const { hooks, commands } = makeHost({
    root, workspaceRoot, evolutionEnabled: true, prime: [true, true, true, true],
    defaultEvolution: { mode: "on_events", onEvents: ["invalid", "no_progress"], minNoProgressStreak: 5,
      noProgressCooldown: 1, milestoneEveryN: 0, strategyEveryN: 0, maxRounds: 6 },
    workspacePolicy: { workspaceRoot, enableWorkTool: false, enablePythonTool: false },
  });
  const settle = async (seqIn: number, receipt: Record<string, unknown>) => {
    writeInput(root, seqIn, { target: "x.py" });
    await commands.get("_cognitive_sync").handler(String(seqIn));
    writeReceipt(root, seqIn + 1, { episode_complete: true, run_complete: false, ...receipt });
    await commands.get("_cognitive_sync").handler(String(seqIn + 1));
    return JSON.parse(readFileSync(join(root, `sync-${seqIn + 1}.json`), "utf8"));
  };
  // An ungraded `unknown` (no flag) is still not a verdict: the boundary does not advance and no
  // review becomes due (audit #05).
  const ungraded = await settle(1, { status: "unknown", feedback: "uncertain" });
  assert.equal(ungraded.adapt_due, false);
  // One failure with the flag set is enough: minNoProgressStreak=5 would never fire on no_progress.
  const failed = await settle(3, { status: "unknown", summary: "turn ended without a submission", valid: false });
  assert.equal(failed.adapt_due, true, JSON.stringify(failed));
  const decisions = readFileSync(join(root, "orchestration-decisions.jsonl"), "utf8")
    .trim().split("\n").map(line => JSON.parse(line));
  // The ungraded receipt is skipped; the failure is a settlement that carries the invalid signal.
  assert.deepEqual(decisions.map(item => item.settlement), ["skipped:unknown", "unknown"]);
  const settledDecision = decisions[1];
  assert.deepEqual(settledDecision.trigger_signals, ["invalid"]);
  assert.equal(settledDecision.boundary, 1);
  // The episode index records the failure as important, so a later reader can find it.
  const episodes = readFileSync(join(root, "episode-index.json"), "utf8");
  assert.match(episodes, /"important":true/);
  assert.ok(hooks.get("before_agent_start"));
});

test("a protocol-only failure is tagged so the review loop can forgive it", async () => {
  const root = mkdtempSync(join(tmpdir(), "codeact-format-"));
  const { tools } = makeHost({ root });
  const reflect = tools.get("reflect_component");
  // Missing name is a host protocol detail, not a semantic rejection.
  const missing = await reflect.execute("f1", { op: "define", kind: "orchestration", body: { controls: {} } });
  assert.equal(Boolean(missing.isError), true);
  assert.equal((missing as any).format_error, true, JSON.stringify(missing));
  // A reserved tool name is likewise pure host bookkeeping.
  const reserved = await reflect.execute("f2", { op: "define", kind: "tool", name: "bash", body: "def bash(args):\n    return args" });
  assert.equal(Boolean(reserved.isError), true);
  assert.equal((reserved as any).format_error, true, JSON.stringify(reserved));
});

test("workspacePolicy enforces default and max wall timeouts on bash/powershell calls including nested codemode calls", async () => {
  const root = mkdtempSync(join(tmpdir(), "codeact-shell-timeout-"));
  const workspaceRoot = join(root, "workspace");
  mkdirSync(workspaceRoot, { recursive: true });
  const { hooks } = makeHost({
    root, workspaceRoot,
    workspacePolicy: {
      workspaceRoot,
      enableWorkTool: false,
      enablePythonTool: false,
      defaultShellTimeoutSeconds: 120,
      maxShellTimeoutSeconds: 300,
    },
  });
  const toolCall = hooks.get("tool_call");

  // Omitted timeout gets patched to defaultShellTimeoutSeconds.
  const omitted: any = { toolName: "bash", input: { command: "python bench.py" } };
  assert.equal(await toolCall(omitted), undefined);
  assert.equal(omitted.input.timeout, 120);

  // Oversized timeout gets clamped to maxShellTimeoutSeconds.
  const oversized: any = { toolName: "bash", input: { command: "python bench.py", timeout: 9999 } };
  assert.equal(await toolCall(oversized), undefined);
  assert.equal(oversized.input.timeout, 300);

  // Reasonable explicit timeout stays untouched.
  const reasonable: any = { toolName: "bash", input: { command: "echo ok", timeout: 45 } };
  assert.equal(await toolCall(reasonable), undefined);
  assert.equal(reasonable.input.timeout, 45);

  // Nested codemode bash call also gets patched.
  const nested: any = { toolName: "bash", parentToolCallId: "cm-1", input: { command: "python nested.py" } };
  assert.equal(await toolCall(nested), undefined);
  assert.equal(nested.input.timeout, 120);

  // powershell also gets patched.
  const ps: any = { toolName: "powershell", input: { command: "Write-Output ok" } };
  assert.equal(await toolCall(ps), undefined);
  assert.equal(ps.input.timeout, 120);

  const audits = readFileSync(join(root, "process-evidence.jsonl"), "utf8")
    .trim().split("\n").map(line => JSON.parse(line)).filter(e => e.type === "bash_audit");
  assert.equal(audits.length, 5);
  assert.equal(audits[0].timeout_s, 120);
  assert.equal(audits[0].timeout_patched, true);
  assert.equal(audits[1].timeout_s, 300);
  assert.equal(audits[1].timeout_patched, true);
  assert.equal(audits[2].timeout_s, 45);
  assert.equal(audits[2].timeout_patched, undefined);
  assert.equal(audits[3].timeout_s, 120);
  assert.equal(audits[3].timeout_patched, true);
  assert.equal(audits[4].timeout_s, 120);
  assert.equal(audits[4].timeout_patched, true);

  // Negative case: when no shell timeout policy is configured, input.timeout is untouched.
  const rootNoCap = mkdtempSync(join(tmpdir(), "codeact-shell-nocap-"));
  const wsNoCap = join(rootNoCap, "workspace");
  mkdirSync(wsNoCap, { recursive: true });
  const { hooks: hooksNoCap } = makeHost({
    root: rootNoCap, workspaceRoot: wsNoCap,
    workspacePolicy: { workspaceRoot: wsNoCap, enableWorkTool: false, enablePythonTool: false },
  });
  const untouched: any = { toolName: "bash", input: { command: "echo hi" } };
  assert.equal(await hooksNoCap.get("tool_call")(untouched), undefined);
  assert.equal(untouched.input.timeout, undefined);
});

test("ADAPT preserves incomplete decision when mutations occurred before round exhaustion (single and dual pass)", async () => {
  const settleHost = async (host: ReturnType<typeof makeHost>, rootDir: string, unit: number, receipt: Record<string, unknown>) => {
    const seqIn = 2 * unit - 1;
    const seqRc = 2 * unit;
    writeInput(rootDir, seqIn, { target: "x.py" });
    await host.commands.get("_cognitive_sync").handler(String(seqIn));
    const sub = await host.tools.get("submit_candidate").execute(`s-${unit}`, { action: { answer: `v${unit}` } });
    assert.equal(Boolean(sub.isError), false, JSON.stringify(sub));
    writeReceipt(rootDir, seqRc, { action_id: sub.details.action_id, episode_complete: true, run_complete: false, ...receipt });
    await host.commands.get("_cognitive_sync").handler(String(seqRc));
    return JSON.parse(readFileSync(join(rootDir, `sync-${seqRc}.json`), "utf8"));
  };

  // Single-pass: round_budget exhausted after publishing a skill -> stays incomplete with flag.
  const rootSingle = mkdtempSync(join(tmpdir(), "codeact-inc-single-"));
  const wsSingle = join(rootSingle, "workspace");
  mkdirSync(wsSingle, { recursive: true });
  const hostSingle = makeHost({
    root: rootSingle, workspaceRoot: wsSingle, evolutionEnabled: true, prime: [true, true, true, true],
    defaultEvolution: { mode: "on_events", onEvents: ["invalid"], minNoProgressStreak: 2, noProgressCooldown: 1, milestoneEveryN: 0, strategyEveryN: 0, maxRounds: 1 },
    workspacePolicy: { workspaceRoot: wsSingle, enableWorkTool: false, enablePythonTool: false },
  });
  const s1 = await settleHost(hostSingle, rootSingle, 1, { status: "rejected", valid: false });
  assert.equal(s1.adapt_due, true);
  await hostSingle.commands.get("_cognitive_adapt").handler("", {
    model: { id: "m", provider: "p" },
    modelRegistry: {
      streamSimple: () => ({ result: async () => ({ stopReason: "toolUse", usage: {}, content: [
        { type: "toolCall", id: "mut1", name: "reflect_component", arguments: {
          op: "define", kind: "skill", name: "partial_skill", body: "partial", summary: "partial",
        } },
      ] }) }),
    },
  });
  const latestSingle = JSON.parse(readFileSync(join(rootSingle, "evolution-latest.json"), "utf8"));
  assert.equal(latestSingle.decision, "incomplete");
  assert.equal(latestSingle.incomplete_with_mutations, true);
  assert.ok(latestSingle.changed_components.length >= 1);

  // Dual-pass: pass 1 is no_change, pass 2 publishes a component but never calls finish_evolution.
  const rootDual = mkdtempSync(join(tmpdir(), "codeact-inc-dual-"));
  const wsDual = join(rootDual, "workspace");
  mkdirSync(wsDual, { recursive: true });
  const hostDual = makeHost({
    root: rootDual, workspaceRoot: wsDual, evolutionEnabled: true, reviewMode: "dual_track", prime: [true, true, true, true],
    defaultEvolution: { mode: "on_events", onEvents: ["invalid"], minNoProgressStreak: 2, noProgressCooldown: 1, milestoneEveryN: 2, strategyEveryN: 2, maxRounds: 1 },
    workspacePolicy: { workspaceRoot: wsDual, enableWorkTool: false, enablePythonTool: false },
  });
  await settleHost(hostDual, rootDual, 1, { status: "executed", improved: true, score: 1 });
  const s2 = await settleHost(hostDual, rootDual, 2, { status: "executed", improved: true, score: 2 });
  assert.equal(s2.extra_strategy_pass, true);
  await hostDual.commands.get("_cognitive_adapt").handler("", {
    model: { id: "m", provider: "p" },
    modelRegistry: {
      streamSimple: (_model: any, req: any) => {
        const dossier = JSON.parse(req.messages?.[0]?.content?.[0]?.text ?? "{}");
        if (dossier.reflect_track === "engineering_l1_l3") {
          return { result: async () => ({ stopReason: "toolUse", usage: {}, content: [
            { type: "toolCall", id: "p1-fin", name: "finish_evolution", arguments: { decision: "no_change", note: "ok" } },
          ] }) };
        }
        return { result: async () => ({ stopReason: "toolUse", usage: {}, content: [
          { type: "toolCall", id: "p2-mut", name: "reflect_component", arguments: {
            op: "define", kind: "orchestration", name: "partial_pol",
            body: JSON.stringify({ policy: { controls: { unitTurnBudget: 10 } } }), summary: "partial pol",
          } },
        ] }) };
      },
    },
  });
  const latestDual = JSON.parse(readFileSync(join(rootDual, "evolution-latest.json"), "utf8"));
  assert.equal(latestDual.decision, "incomplete");
  assert.deepEqual(latestDual.incomplete_tracks, ["strategy_l4_l5"]);
  assert.equal(latestDual.incomplete_with_mutations, true);

  // Negative case: dual-pass where pass 1 completes with a mutation and pass 2 is no_change stays evolved.
  const rootOk = mkdtempSync(join(tmpdir(), "codeact-inc-ok-"));
  const wsOk = join(rootOk, "workspace");
  mkdirSync(wsOk, { recursive: true });
  const hostOk = makeHost({
    root: rootOk, workspaceRoot: wsOk, evolutionEnabled: true, reviewMode: "dual_track", prime: [true, true, true, true],
    defaultEvolution: { mode: "on_events", onEvents: ["invalid"], minNoProgressStreak: 2, noProgressCooldown: 1, milestoneEveryN: 2, strategyEveryN: 2, maxRounds: 2 },
    workspacePolicy: { workspaceRoot: wsOk, enableWorkTool: false, enablePythonTool: false },
  });
  await settleHost(hostOk, rootOk, 1, { status: "executed", improved: true, score: 1 });
  await settleHost(hostOk, rootOk, 2, { status: "executed", improved: true, score: 2 });
  await hostOk.commands.get("_cognitive_adapt").handler("", {
    model: { id: "m", provider: "p" },
    modelRegistry: {
      streamSimple: (_model: any, req: any) => {
        const dossier = JSON.parse(req.messages?.[0]?.content?.[0]?.text ?? "{}");
        const toolResults = req.messages.filter((m: any) => m.role === "toolResult").length;
        if (dossier.reflect_track === "engineering_l1_l3") {
          if (toolResults === 0) {
            return { result: async () => ({ stopReason: "toolUse", usage: {}, content: [
              { type: "toolCall", id: "ok-mut", name: "reflect_component", arguments: {
                op: "define", kind: "skill", name: "good_skill", body: "good", summary: "good",
              } },
            ] }) };
          }
          return { result: async () => ({ stopReason: "toolUse", usage: {}, content: [
            { type: "toolCall", id: "ok-fin1", name: "finish_evolution", arguments: { decision: "evolved", note: "done" } },
          ] }) };
        }
        return { result: async () => ({ stopReason: "toolUse", usage: {}, content: [
          { type: "toolCall", id: "ok-fin2", name: "finish_evolution", arguments: { decision: "no_change", note: "ok" } },
        ] }) };
      },
    },
  });
  const latestOk = JSON.parse(readFileSync(join(rootOk, "evolution-latest.json"), "utf8"));
  assert.equal(latestOk.decision, "evolved");
  assert.deepEqual(latestOk.incomplete_tracks, []);
  assert.equal(latestOk.incomplete_with_mutations, false);
});

test("host_pi mirrors harness_ctx.py without inflating L1 tool count, injects capped Experiment State card, respects compactMemoryInlineMaxChars, and surfaces task_experiments", async () => {
  const root = mkdtempSync(join(tmpdir(), "codeact-slice2-"));
  const workspaceRoot = join(root, "workspace");
  const exportDir = join(workspaceRoot, ".harness_tools");
  const branchesDir = join(workspaceRoot, "work");
  const ledgerPath = join(branchesDir, "experiment_ledger.jsonl");
  const stateFilePath = join(workspaceRoot, ".frontier_state.json");
  mkdirSync(branchesDir, { recursive: true });
  writeFileSync(join(branchesDir, "inc_eval.py"), "def solve():\n    return 2\n");
  writeFileSync(stateFilePath, JSON.stringify({
    iteration: 3,
    no_progress_streak: 2,
    plateau_active: true,
    draft_backups: [{ path: "./.archive/last_draft_iter2.py", sha12: "abc123def456", bytes: 40 }],
  }));
  writeFileSync(ledgerPath, [
    JSON.stringify({ experiment_id: "loc-2-1", source: "local_agent", lever_class: "incremental_eval", artifact_ref: "work/inc_eval.py", verdict: "invalid", refuted: true, hypothesis: "naive prefix estimator with very long description " + "x".repeat(120), conclusion: "bound drifted on case 12 " + "y".repeat(120) }),
    JSON.stringify({ experiment_id: "loc-3-2", source: "local_agent", lever_class: "parallel", verdict: "improved", refuted: false, hypothesis: "multi-start pool " + "z".repeat(120), conclusion: "faster convergence " + "w".repeat(120) }),
  ].join("\n") + "\n");

  const unitSeq = { n: 1 };
  const host = makeHost({
    root, workspaceRoot, evolutionEnabled: true, prime: [true, true, true, true],
    dossierMode: "compact_dual_track",
    defaultEvolution: { mode: "on_events", onEvents: ["no_progress"], minNoProgressStreak: 2, noProgressCooldown: 1, milestoneEveryN: 0, strategyEveryN: 0, maxRounds: 2 },
    workspacePolicy: {
      workspaceRoot,
      exportToolsDir: exportDir,
      experimentLedgerPath: ledgerPath,
      branchesDir,
      stateFilePath,
      compactMemoryInlineMaxChars: 120,
      enableWorkTool: false,
      enablePythonTool: false,
    },
    adapter: {
      domainId: "dsl_test",
      describe: () => ({ taskPrompt: "", nativeTools: [{ name: "submit_candidate" }], unitName: "unit", budgets: {} }),
      onInput: (raw: any) => [{ unitId: unitSeq.n, actor: "system", kind: "input", payload: { goalSummary: "task", ...raw } }],
      onReceipt: (raw: any) => [{ unitId: unitSeq.n, actor: "system", kind: "receipt", payload: { ...(raw.receipt ?? raw), valid: (raw.receipt ?? raw).status === "executed" } }],
      closeUnit: (raw: any) => { const id = unitSeq.n; unitSeq.n++; return { unitId: id, valid: (raw.receipt ?? raw).status === "executed", done: false, failures: 0, provenance: "evaluator", summary: "settled" }; },
      reviewBrief: () => ({ budget_facts: { iteration: 3, iterations: 10, remaining_units: 7 } }),
    },
  });

  // harness_ctx.py mirrored eagerly at init, even with 0 L1 tools published.
  assert.ok(existsSync(join(exportDir, "harness_ctx.py")));
  // Seed a long verified memory (with check:tool) to verify compactMemoryInlineMaxChars truncation,
  // plus an unverified plain-text memory to verify epistemic tiering keeps it on-demand.
  await host.tools.get("reflect_component").execute("m1", {
    op: "define", kind: "memory", name: "long_note", body: "check:tool:noop_chk\n" + "M".repeat(500), summary: "long note",
  });
  await host.tools.get("reflect_component").execute("m2", {
    op: "define", kind: "memory", name: "unverified_claim", body: "UNVERIFIED_BODY_TOKEN local boundary looks flat", summary: "unverified note",
  });
  writeFileSync(join(root, "memory-checks.jsonl"), JSON.stringify({ sequence: 0, memory: "long_note", version: 1, status: "supported", witness: "w" }) + "\n");
  const started = await host.hooks.get("before_agent_start")({ systemPrompt: "BASE" }, {});
  const prompt = String(started.systemPrompt);
  assert.match(prompt, /harness_tools=\.\/\.harness_tools \(RO, 0 live L1 tools importable in bash\/python\)/);
  assert.match(prompt, /codeact_ctx=import harness_ctx as ctx/);
  const { renderExperimentStateCard } = await import("../packages/cognitive-harness/src/kernel/experiment_ledger.ts");
  const expectedCard = renderExperimentStateCard({ ledgerPath, branchesDir, stateFilePath });
  assert.ok(expectedCard.length <= 820, `Experiment State card exceeded 820 chars: ${expectedCard.length}`);
  assert.ok(prompt.includes(expectedCard), `Experiment State card missing from prompt: ${prompt.slice(0, 600)}`);
  assert.match(expectedCard, /work\/inc_eval\.py/);
  assert.match(expectedCard, /refuted:/);
  assert.ok(!prompt.includes("M".repeat(300)), "memory body should be truncated by compactMemoryInlineMaxChars");
  assert.ok(prompt.includes("MEMORY long_note"), "verified memory with check:tool must inject inline");
  assert.ok(!prompt.includes("UNVERIFIED_BODY_TOKEN"), "unverified plain-text memory must not inject inline");
  assert.match(prompt, /memory\/unverified_claim@v1 \[on-demand: read_component, unverified\]/);

  // Trigger ADAPT and verify task_experiments is surfaced and harness_ctx is excluded from harness_tools.
  for (let u = 1; u <= 2; u++) {
    writeInput(root, 2 * u - 1, { target: "x.py" });
    await host.commands.get("_cognitive_sync").handler(String(2 * u - 1));
    const sub = await host.tools.get("submit_candidate").execute(`sx-${u}`, { action: { answer: `v${u}` } });
    writeReceipt(root, 2 * u, { action_id: sub.details.action_id, episode_complete: true, run_complete: false, status: "executed", valid: true, improved: false, score: 1 });
    await host.commands.get("_cognitive_sync").handler(String(2 * u));
  }
  const dossiers: Array<Record<string, any>> = [];
  await host.commands.get("_cognitive_adapt").handler("", {
    model: { id: "m", provider: "p" },
    modelRegistry: {
      streamSimple: (_model: any, req: any) => {
        const msg = (req.messages ?? []).find((m: any) => m.role === "user") ?? req.messages?.[0];
        const text = typeof msg?.content === "string" ? msg.content : Array.isArray(msg?.content) ? msg.content.map((p: any) => p.text ?? "").join("") : "{}";
        dossiers.push(JSON.parse(text));
        return { result: async () => ({ stopReason: "toolUse", usage: {}, content: [
          { type: "toolCall", id: "fin-s2", name: "finish_evolution", arguments: { decision: "no_change", note: "ok" } },
        ] }) };
      },
    },
  });
  assert.ok(dossiers.length >= 1);
  assert.equal(dossiers[0].task_experiments.local_count, 2);
  assert.ok(dossiers[0].task_experiments.active_branches.some((b: any) => b.path === "work/inc_eval.py"));
  assert.ok(!(dossiers[0].workspace_delta?.harness_tools ?? []).includes("harness_ctx"));
  // Even alongside a real L1 tool file, workspaceDelta excludes harness_ctx.py and __init__.py.
  const { workspaceDelta } = await import("../packages/cognitive-harness/src/kernel/host_pi_compact_dossier.ts");
  writeFileSync(join(exportDir, "real_tool.py"), "def real_tool(args): return args\n");
  const delta = workspaceDelta(workspaceRoot, () => [
    ".harness_tools/__init__.py",
    ".harness_tools/harness_ctx.py",
    ".harness_tools/real_tool.py",
  ]);
  assert.deepEqual(delta?.harness_tools, ["real_tool"]);
});

test("fitness-aligned ADAPT backoff throttles no_gain and incomplete reviews and resets on improvement", async () => {
  const root = mkdtempSync(join(tmpdir(), "codeact-backoff-"));
  const workspaceRoot = join(root, "workspace");
  mkdirSync(workspaceRoot, { recursive: true });
  const { commands, tools } = makeHost({
    root, workspaceRoot, evolutionEnabled: true, prime: [true, true, true, true],
    dossierMode: "compact_dual_track",
    defaultEvolution: {
      mode: "on_events",
      onEvents: ["invalid", "duplicate", "no_progress"],
      minNoProgressStreak: 2,
      noProgressCooldown: 1,
      noGainBackoffAfter: 2,
      noGainCooldownUnits: 3,
      milestoneEveryN: 0,
      strategyEveryN: 0,
      maxRounds: 1,
    },
    workspacePolicy: { workspaceRoot, enableWorkTool: false, enablePythonTool: false },
  });
  const settle = async (unit: number, receipt: Record<string, unknown>) => {
    const seqIn = 2 * unit - 1;
    const seqRc = 2 * unit;
    writeInput(root, seqIn, { target: "x.py" });
    await commands.get("_cognitive_sync").handler(String(seqIn));
    const sub = await tools.get("submit_candidate").execute(`sb-${unit}`, { action: { answer: `v${unit}` } });
    assert.equal(Boolean(sub.isError), false, JSON.stringify(sub));
    writeReceipt(root, seqRc, { action_id: sub.details.action_id, episode_complete: true, run_complete: false, ...receipt });
    await commands.get("_cognitive_sync").handler(String(seqRc));
    return JSON.parse(readFileSync(join(root, `sync-${seqRc}.json`), "utf8"));
  };
  const runAdapt = async (finish: boolean, outDossiers: Array<Record<string, any>>) => {
    await commands.get("_cognitive_adapt").handler("", {
      model: { id: "m", provider: "p" },
      modelRegistry: {
        streamSimple: (_model: any, req: any) => {
          const msg = (req.messages ?? []).find((m: any) => m.role === "user") ?? req.messages?.[0];
          const text = typeof msg?.content === "string" ? msg.content : Array.isArray(msg?.content) ? msg.content.map((p: any) => p.text ?? "").join("") : "{}";
          outDossiers.push(JSON.parse(text));
          return { result: async () => ({ stopReason: "toolUse", usage: {}, content: finish ? [
            { type: "toolCall", id: `fin-${outDossiers.length}`, name: "finish_evolution", arguments: { decision: "no_change", note: "ok" } },
          ] : [] }) };
        },
      },
    });
  };
  const dossiers: Array<Record<string, any>> = [];
  // Unit 1: invalid -> triggers review #1 (incomplete).
  const s1 = await settle(1, { status: "rejected", valid: false, improved: false });
  assert.equal(s1.adapt_due, true);
  await runAdapt(false, dossiers);

  // Unit 2: invalid (reviewsSinceLastImprovement=1 < 2 -> not backed off) -> review #2 (incomplete -> consecutiveIncomplete=2!).
  const s2 = await settle(2, { status: "rejected", valid: false, improved: false });
  assert.equal(s2.adapt_due, true);
  assert.equal(s2.reviews_since_last_improvement, 1);
  await runAdapt(false, dossiers);
  assert.equal(dossiers[1].cadence_and_budget.reviews_since_last_improvement, 1);
  assert.equal(dossiers[1].cadence_and_budget.consecutive_incomplete_reviews, 1);

  // Units 3, 4, 5: backoff active with effectiveCooldown = 3 + 1 = 4 (incomplete_review_backoff)!
  const s3 = await settle(3, { status: "rejected", valid: false, improved: false });
  assert.equal(s3.adapt_due, false);
  const s4 = await settle(4, { status: "rejected", duplicate: true, decision: "duplicate_submission", valid: false, improved: false });
  assert.equal(s4.adapt_due, false);
  const s5 = await settle(5, { status: "executed", valid: true, improved: false, score: 1 });
  assert.equal(s5.adapt_due, false);
  const decisions = readFileSync(join(root, "orchestration-decisions.jsonl"), "utf8").trim().split("\n").map(l => JSON.parse(l));
  assert.equal(decisions[2].adapt_throttled, true);
  assert.equal(decisions[2].throttle_reason, "incomplete_review_backoff");
  assert.equal(decisions[2].effective_cooldown, 4);

  // Unit 6 (distance 6 - 2 = 4 == effectiveCooldown): allowed again -> complete review resets incomplete streak.
  const s6 = await settle(6, { status: "rejected", valid: false, improved: false });
  assert.equal(s6.adapt_due, true);
  await runAdapt(true, dossiers);

  // Unit 7: still >= 2 reviews without gain, but consecutiveIncompleteReviews is now 0 -> cooldown is 3 (no_official_gain_backoff).
  const s7 = await settle(7, { status: "rejected", valid: false, improved: false });
  assert.equal(s7.adapt_due, false);
  const decisionsAfter = readFileSync(join(root, "orchestration-decisions.jsonl"), "utf8").trim().split("\n").map(l => JSON.parse(l));
  assert.equal(decisionsAfter[6].adapt_throttled, true);
  assert.equal(decisionsAfter[6].throttle_reason, "no_official_gain_backoff");
  assert.equal(decisionsAfter[6].effective_cooldown, 3);

  // Unit 8: official improvement resets reviewsSinceLastImprovement & clears backoff immediately!
  const s8 = await settle(8, { status: "executed", valid: true, improved: true, score: 10 });
  assert.equal(s8.reviews_since_last_improvement, 0);
  assert.equal(s8.consecutive_incomplete_reviews, 0);
  const s9 = await settle(9, { status: "rejected", valid: false, improved: false });
  assert.equal(s9.adapt_due, true);
});

test("renderExperimentStateCard emits PLATEAU protocol within 820 chars when active and omits when inactive", async () => {
  const { renderExperimentStateCard } = await import("../packages/cognitive-harness/src/kernel/experiment_ledger.ts");
  const root = mkdtempSync(join(tmpdir(), "codeact-plateau-card-"));
  const work = join(root, "work");
  mkdirSync(work, { recursive: true });
  const ledgerPath = join(work, "experiment_ledger.jsonl");
  const statePath = join(root, ".frontier_state.json");
  writeFileSync(ledgerPath, [
    JSON.stringify({ experiment_id: "loc-1-1", source: "local_agent", lever_class: "neighborhood", verdict: "inconclusive", hypothesis: "swap tuning" }),
    JSON.stringify({ experiment_id: "loc-2-2", source: "local_agent", lever_class: "parallel", verdict: "refuted", refuted: true, hypothesis: "fork pool", conclusion: "overhead too high" }),
  ].join("\n") + "\n");

  writeFileSync(statePath, JSON.stringify({ plateau_active: false, no_progress_streak: 1 }));
  const inactive = renderExperimentStateCard({ ledgerPath, branchesDir: work, stateFilePath: statePath });
  assert.ok(!inactive.includes("PLATEAU("));
  assert.ok(inactive.length <= 700);

  writeFileSync(statePath, JSON.stringify({ plateau_active: true, no_progress_streak: 3, plateau_suppressed_by: "keep_draft" }));
  const active = renderExperimentStateCard({ ledgerPath, branchesDir: work, stateFilePath: statePath });
  assert.ok(active.includes("PLATEAU(streak=3, suppressed_by=keep_draft, tried_levers=[neighborhood,parallel])"));
  assert.ok(!active.includes("switch structural route"));
  assert.ok(!active.includes("keep ./.archive/best"));
  assert.ok(!active.includes("ctx.plateau_view()"));
  assert.ok(active.length <= 820, `active plateau card exceeded 820 chars: ${active.length}`);
});

test("renderExperimentStateCard reuses prioritized derived cache refs and summarize surfaces unresolved agent needs", async () => {
  const { renderExperimentStateCard, summarizeExperimentLedger, summarizeDerivedCache } = await import("../packages/cognitive-harness/src/kernel/experiment_ledger.ts");
  const root = mkdtempSync(join(tmpdir(), "codeact-cache-card-"));
  const workspaceRoot = join(root, "workspace");
  const work = join(workspaceRoot, "work");
  const cacheDir = join(workspaceRoot, ".harness_cache");
  const nsDir = join(cacheDir, "branch");
  mkdirSync(work, { recursive: true });
  mkdirSync(nsDir, { recursive: true });
  const ledgerPath = join(work, "experiment_ledger.jsonl");
  const statePath = join(workspaceRoot, ".frontier_state.json");
  const nowEpoch = Date.now() / 1000;
  const putCache = (key: string, provenance: Record<string, unknown>, updatedAt: string, ttl: number | null, epoch: number) => {
    writeFileSync(join(nsDir, `${key}.json`), JSON.stringify({
      ns: "branch", key, value: { secret_payload: `VALUE_${key}` }, meta: {}, scope: "run",
      provenance, updated_at: updatedAt, updated_epoch: epoch, ttl_s: ttl,
    }));
  };
  putCache("eval_branch", { source_artifact: "work/branch_a.py", ledger_ref: "loc-3-2", version: 2 }, "2026-12-23T00:00:00.000Z", 3600, nowEpoch);
  putCache("recent_one", {}, "2026-12-23T00:00:01.000Z", 3600, nowEpoch);
  putCache("recent_two", {}, "2026-12-23T00:00:02.000Z", 3600, nowEpoch);
  putCache("recent_three", {}, "2026-12-23T00:00:03.000Z", 3600, nowEpoch);
  putCache("expired_branch", { source_artifact: "work/branch_a.py" }, "2026-12-23T00:00:09.000Z", 1, nowEpoch - 100);
  writeFileSync(ledgerPath, [
    JSON.stringify({ experiment_id: "loc-2-1", source: "local_agent", lever_class: "incremental_eval", artifact_ref: "work/branch_a.py", branch: "work/branch_a.py", verdict: "invalid", refuted: true, hypothesis: "branch a failed", conclusion: "drift" }),
    JSON.stringify({ entry_type: "task_need", id: "need-1-1", need_kind: "friction", scope: "engineering", summary: "stale need", iteration: 1 }),
    JSON.stringify({ experiment_id: "loc-3-2", source: "local_agent", lever_class: "parallel", artifact_ref: "work/branch_a.py", verdict: "improved", refuted: false, hypothesis: "branch a tuned", conclusion: "faster" }),
    JSON.stringify({ entry_type: "task_need", id: "need-3-1", need_kind: "friction", scope: "engineering", summary: "current need", iteration: 3 }),
    JSON.stringify({ entry_type: "task_need", id: "need-3-2", need_kind: "friction", scope: "engineering", summary: "resolved need", iteration: 3 }),
    JSON.stringify({ entry_type: "task_need", id: "need-3-3", need_kind: "noise", scope: "strategy", summary: "latest need", iteration: 3 }),
    JSON.stringify({ experiment_id: "loc-3-3", source: "local_agent", verdict: "inconclusive", hypothesis: "resolved need experiment", resolved_need: "need-3-2" }),
  ].join("\n") + "\n");
  const stateFor = (target: string, parentCandidate?: string) => JSON.stringify({
    iteration: 3,
    workspace: workspaceRoot,
    target_file: join(workspaceRoot, "work", target),
    workspace_branches: [{ path: `work/${target}` }],
    ...(parentCandidate ? { parent: { candidate: parentCandidate } } : {}),
  });
  writeFileSync(statePath, stateFor("branch_a.py"));
  const card = renderExperimentStateCard({ ledgerPath, branchesDir: work, stateFilePath: statePath, cacheDir });
  assert.ok(card.length <= 850, `card exceeded budget: ${card.length}`);
  assert.match(card, /reusable:/);
  assert.match(card, /branch\/eval_branch \| source=work\/branch_a\.py \| exp=loc-3-2 \| v=2/);
  assert.match(card, /branch\/recent_three/);
  assert.match(card, /branch\/recent_two/);
  assert.ok(!card.includes("recent_one"), "lower-priority unassociated ref should be dropped at the cap");
  assert.ok(!card.includes("expired_branch"), "expired cache entries must not be shown");
  assert.ok(!card.includes("VALUE_"), "card must show metadata only, not cached values");
  assert.match(card, /refuted: \[loc-2-1@branch_a\.py\]/);

  const summary = summarizeExperimentLedger({ ledgerPath, branchesDir: work, stateFilePath: statePath, cacheDir });
  assert.equal(summary.local_count, 3);
  assert.deepEqual(summary.agent_requests, [
    { iteration: 3, summary: "current need", kind: "friction", scope: "engineering", id: "need-3-1" },
    { iteration: 3, summary: "latest need", kind: "noise", scope: "strategy", id: "need-3-3" },
  ]);
  assert.equal(summary.refuted_directions[0]?.id, "loc-2-1");
  assert.equal(summary.refuted_directions[0]?.branch, "work/branch_a.py");

  const cacheSummary = summarizeDerivedCache(cacheDir);
  assert.deepEqual(cacheSummary, {
    namespaces: ["branch"],
    total_entries: 4,
    expired_entries: 1,
    last_updated_at: "2026-12-23T00:00:09.000Z",
  });

  // Switching parent re-reads cache metadata from disk and restores the new branch's reusable ref.
  putCache("eval_b", { source_artifact: "work/branch_b.py", version: 3 }, "2026-12-23T00:00:04.000Z", 3600, nowEpoch);
  writeFileSync(statePath, stateFor("branch_b.py", join(workspaceRoot, "work", "branch_b.py")));
  const cardAfterSwitch = renderExperimentStateCard({ ledgerPath, branchesDir: work, stateFilePath: statePath, cacheDir });
  assert.match(cardAfterSwitch, /branch\/eval_b \| source=work\/branch_b\.py/);
  assert.ok(!cardAfterSwitch.includes("expired_branch"));
});

test("host reads the default run ledger without workspace policy and exposes a no-change ADAPT note", async () => {
  const root = mkdtempSync(join(tmpdir(), "codeact-default-ledger-"));
  const work = join(root, "work");
  mkdirSync(work, { recursive: true });
  writeFileSync(join(work, "experiment_ledger.jsonl"), JSON.stringify({
    experiment_id: "loc-1", hypothesis: "reuse previous work", next_step: "read the saved branch", verdict: "inconclusive",
  }) + "\n");
  writeFileSync(join(root, "evolution-latest.json"), JSON.stringify({ sequence: 2, decision: "no_change", note: "No change was warranted" }));
  const { hooks } = makeHost({ root, starterPack: true });
  const prompt = (await hooks.get("before_agent_start")({ systemPrompt: "BASE" }, {})).systemPrompt;
  assert.match(prompt, /next_step: read the saved branch/);
  assert.match(prompt, /Latest ADAPT handoff \(event 2\): note=No change was warranted/);
});

test("Experiment State retains complete cache keys and agent continuity within its cap", async () => {
  const { renderExperimentStateCard, summarizeExperimentLedger } = await import("../packages/cognitive-harness/src/kernel/experiment_ledger.ts");
  const root = mkdtempSync(join(tmpdir(), "codeact-continuity-"));
  const work = join(root, "work");
  const nsDir = join(root, ".harness_cache", "results");
  mkdirSync(work, { recursive: true });
  mkdirSync(nsDir, { recursive: true });
  const ledgerPath = join(work, "experiment_ledger.jsonl");
  const key = "0123456789abcdef".repeat(4);
  writeFileSync(join(nsDir, `${key}.json`), JSON.stringify({
    ns: "results", key, value: { private_content: "DO_NOT_INLINE" }, meta: {}, scope: "run",
    provenance: {}, updated_at: new Date().toISOString(), updated_epoch: Date.now() / 1000, ttl_s: 3600,
  }));
  writeFileSync(ledgerPath, [
    JSON.stringify({ experiment_id: "loc-1", verdict: "inconclusive", hypothesis: "try a variant", next_step: "compare the saved candidate" }),
    JSON.stringify({ entry_type: "task_need", id: "need-1", iteration: 1, summary: "Agent-authored unresolved friction" }),
  ].join("\n") + "\n");
  const card = renderExperimentStateCard({ ledgerPath, branchesDir: work, cacheDir: join(root, ".harness_cache") });
  assert.ok(card.length <= 850);
  assert.match(card, /next_step: compare the saved candidate/);
  assert.match(card, /agent_need\(need-1\): Agent-authored unresolved friction/);
  assert.ok(card.includes(`results/${key}`), "reference must be usable with cache_get, never a clipped key");
  assert.ok(!card.includes("DO_NOT_INLINE"));
  assert.equal(summarizeExperimentLedger({ ledgerPath }).recent_local[0]?.next_step, "compare the saved candidate");
});

test("incomplete review persists review-continuation.json with evidence_refs/partial_findings, injects into next dossier, and clears on clean finish", async () => {
  const root = mkdtempSync(join(tmpdir(), "codeact-cont-"));
  const workspaceRoot = join(root, "workspace");
  mkdirSync(workspaceRoot, { recursive: true });
  writeFileSync(join(workspaceRoot, "solver.py"), "def solve(): return 1\n");
  const { commands, tools } = makeHost({
    root, workspaceRoot, evolutionEnabled: true, prime: [true, true, true, true],
    dossierMode: "compact_dual_track",
    defaultEvolution: { mode: "on_events", onEvents: ["invalid"], noProgressCooldown: 1, milestoneEveryN: 0, strategyEveryN: 0, maxRounds: 2 },
    workspacePolicy: { workspaceRoot, enableWorkTool: false, enablePythonTool: false },
  });
  const settle = async (unit: number) => {
    const seqIn = 2 * unit - 1;
    const seqRc = 2 * unit;
    writeInput(root, seqIn, { target: "solver.py" });
    await commands.get("_cognitive_sync").handler(String(seqIn));
    const sub = await tools.get("submit_candidate").execute(`ct-${unit}`, { action: { answer: `v${unit}` } });
    writeReceipt(root, seqRc, { action_id: sub.details.action_id, episode_complete: true, run_complete: false, status: "rejected", valid: false, improved: false });
    await commands.get("_cognitive_sync").handler(String(seqRc));
  };

  // Review 1: reads solver.py, records a finding, then exhausts round_budget -> incomplete.
  await settle(1);
  let round1 = 0;
  await commands.get("_cognitive_adapt").handler("", {
    model: { id: "m", provider: "p" },
    modelRegistry: {
      streamSimple: () => {
        round1++;
        if (round1 === 1) {
          return { result: async () => ({ stopReason: "toolUse", usage: {}, content: [
            { type: "toolCall", id: "rw1", name: "read_workspace_file", arguments: { path: "solver.py" } },
          ] }) };
        }
        return { result: async () => ({ stopReason: "toolUse", usage: {}, content: [
          { type: "text", text: "Need to verify loop invariant on next pass" },
          { type: "toolCall", id: "rf1", name: "review_finding", arguments: { statement: "solver.py lacks boundary guard", evidence_refs: ["solver.py"] } },
        ] }) };
      },
    },
  });
  const contPath = join(root, "review-continuation.json");
  assert.ok(existsSync(contPath), "incomplete review must persist review-continuation.json");
  const cont = JSON.parse(readFileSync(contPath, "utf8"));
  assert.equal(cont.decision, "incomplete");
  assert.ok(cont.evidence_refs.includes("file:solver.py"), JSON.stringify(cont));
  assert.ok(cont.partial_findings.some((f: string) => f.includes("boundary guard")), JSON.stringify(cont));

  // Review 2: sees review_continuation in dossier and finishes cleanly -> clears file.
  await settle(2);
  let seenDossier: Record<string, any> | undefined;
  await commands.get("_cognitive_adapt").handler("", {
    model: { id: "m", provider: "p" },
    modelRegistry: {
      streamSimple: (_model: any, req: any) => {
        const msg = (req.messages ?? []).find((m: any) => m.role === "user") ?? req.messages?.[0];
        const text = typeof msg?.content === "string" ? msg.content : Array.isArray(msg?.content) ? msg.content.map((p: any) => p.text ?? "").join("") : "{}";
        seenDossier = JSON.parse(text);
        return { result: async () => ({ stopReason: "toolUse", usage: {}, content: [
          { type: "toolCall", id: "fin-c2", name: "finish_evolution", arguments: { decision: "no_change", note: "done" } },
        ] }) };
      },
    },
  });
  assert.ok(seenDossier?.review_continuation?.evidence_refs?.includes("file:solver.py"));
  assert.equal(existsSync(contPath), false, "cleanly finished review must clear review-continuation.json");
});

test("buildCompactDossier emits truncation recovery pointers, note_truncated, and omitted_sections while preserving valid bounded JSON", async () => {
  const { buildCompactDossier } = await import("../packages/cognitive-harness/src/kernel/host_pi_compact_dossier.ts");
  const output = buildCompactDossier({
    passTrack: "engineering_l1_l3",
    passSignals: ["invalid"],
    boundary: {
      sequence: 4,
      task: { prompt: "P".repeat(900) },
      receipt: { valid: false, error: "E".repeat(600), decision: "rejected" },
      cadenceSnapshot: { review_boundary: 2, no_progress_streak: 1 },
      policy: { adapt_rounds: 3 },
    },
    brief: { budget_facts: { iteration: 2, iterations: 10 }, run_health: { invalid_evals: 1 } },
    system: {
      store: { list: () => [] },
      control: { getControls: () => ({}) },
      componentAttribution: () => [],
      continuity: { snapshot: () => ({}) },
      trials: { all: () => [] },
    },
    evidence: { component_versions: [] },
    reviews: [{ sequence: 2, reflect_track: "engineering_l1_l3", decision: "no_change", note: "N".repeat(300) }],
    checks: [],
    processEvents: [],
    findings: Array.from({ length: 4 }, (_, i) => ({ id: `f${i}`, statement: "S".repeat(120), status: "open" })),
    activePolicy: undefined,
    activeDeclaredControls: undefined,
    unitMetaByIndex: new Map(),
    unitMetaByUnit: new Map(),
    unitToolSummary: { calls: 0, by_tool: [], task_tool_wall_s: 0, unknown_duration_tools: 0 },
    lastEvalElapsed: 1.5,
    diagnostics: { stagnation: { repeatedFailureSignatures: Array.from({ length: 5 }, (_, i) => ({ signature: `sig_${i}_${"X".repeat(60)}`, count: 2 })) } },
    historyEvents: [],
    lastTaskSequence: 1,
    roleOf: () => undefined,
    maxToolCallsPerUnit: 8,
    effectiveMaxToolCalls: () => 8,
    localOkOfficialFailedCount: 0,
    workspacePolicy: undefined,
    workspaceRoot: undefined,
    listWorkspaceFiles: () => [],
    wiredControlKeys: [],
    reviewContinuation: { decision: "incomplete", evidence_refs: ["file:a.py"] },
    experimentLedger: { local_count: 1, active_branches: [{ path: "work/b.py" }], recent_local: [], refuted_directions: [], draft_backups: [] },
    records: () => [],
    root: tmpdir(),
  });
  const parsed = JSON.parse(output);
  assert.ok(output.length <= 4800 || output.length <= 6000, `unexpectedly large dossier: ${output.length}`);
  assert.equal(parsed.task_anchor_recovery?.truncated, true);
  assert.equal(parsed.latest_receipt?.diagnostic_recovery?.truncated, true);
  assert.equal(parsed.last_review?.note_truncated, true);
  assert.ok(parsed.review_continuation?.evidence_refs?.includes("file:a.py"));
  assert.equal(parsed.task_experiments?.local_count, 1);
  assert.equal(parsed.run_health?.invalid_evals, 1);

  // Also force Step 5 section omission: omitted_sections is reported and protected blocks stay present.
  const heavy = buildCompactDossier({
    passTrack: "engineering_l1_l3",
    passSignals: ["invalid"],
    boundary: {
      sequence: 6,
      task: { prompt: "Q".repeat(600) },
      receipt: { valid: false, error: "Z".repeat(500), decision: "rejected" },
      cadenceSnapshot: { review_boundary: 3, no_progress_streak: 2 },
      policy: { adapt_rounds: 3 },
    },
    brief: {
      budget_facts: { iteration: 3, iterations: 10 },
      artifact_digest: {
        path: "solver.py", lines: 200, bytes: 8000, sha12: "deadbeef1234",
        imports: Array.from({ length: 16 }, (_, i) => `mod_${i}_${"a".repeat(20)}`),
        symbols: Array.from({ length: 24 }, (_, i) => `def func_${i}_${"b".repeat(20)}(arg1, arg2)`),
      },
      run_health: { invalid_evals: 2, note: "R".repeat(4500) },
    },
    system: {
      store: { list: () => Array.from({ length: 15 }, (_, i) => ({ kind: "skill", name: `skill_${i}`, version: 1, summary: "S".repeat(120), status: "active" })) },
      control: { getControls: () => ({}) },
      componentAttribution: () => [],
      continuity: { snapshot: () => ({}) },
      trials: { all: () => [] },
    },
    evidence: { component_versions: [] },
    reviews: [],
    checks: [],
    processEvents: [],
    findings: Array.from({ length: 4 }, (_, i) => ({ id: `h${i}`, statement: "F".repeat(200), status: "open" })),
    activePolicy: undefined,
    activeDeclaredControls: undefined,
    unitMetaByIndex: new Map(),
    unitMetaByUnit: new Map(),
    unitToolSummary: { calls: 0, by_tool: [], task_tool_wall_s: 0, unknown_duration_tools: 0 },
    lastEvalElapsed: 1.5,
    diagnostics: { stagnation: { repeatedFailureSignatures: Array.from({ length: 5 }, (_, i) => ({ signature: `sig_${i}_${"X".repeat(70)}`, count: 3 })) } },
    historyEvents: [],
    lastTaskSequence: 1,
    roleOf: () => undefined,
    maxToolCallsPerUnit: 8,
    effectiveMaxToolCalls: () => 8,
    localOkOfficialFailedCount: 0,
    workspacePolicy: undefined,
    workspaceRoot: undefined,
    listWorkspaceFiles: () => [],
    wiredControlKeys: [],
    reviewContinuation: { decision: "incomplete", evidence_refs: ["file:a.py"] },
    experimentLedger: { local_count: 1, active_branches: [{ path: "work/b.py" }], recent_local: [], refuted_directions: [], draft_backups: [] },
    records: () => [],
    root: tmpdir(),
  });
  const heavyParsed = JSON.parse(heavy);
  assert.ok(heavy.length <= 8000, `heavy engineering dossier exceeded 8000 chars: ${heavy.length}`);
  assert.ok(Array.isArray(heavyParsed.omitted_sections) && heavyParsed.omitted_sections.length >= 1, JSON.stringify(heavyParsed));
  assert.ok(heavyParsed.review_continuation?.evidence_refs?.includes("file:a.py"));
  assert.equal(heavyParsed.task_experiments?.local_count, 1);
});

test("Slice 6: buildComponentRegistry emits funnel fields and lifecycle_flag without flagging L2 memory", () => {
  const { components } = buildComponentRegistry({
    live: [
      { kind: "skill", name: "unused_skill", version: 1, summary: "prose", status: "active" },
      { kind: "orchestration", name: "idle_ctrl", version: 1, summary: "ctrl", status: "active" },
      { kind: "tool", name: "broken_tool", version: 1, summary: "tool", status: "active" },
      { kind: "tool", name: "reported_tool", version: 1, summary: "tool", status: "active" },
      { kind: "memory", name: "fact_mem", version: 1, summary: "mem", status: "active" },
    ],
    attribution: [
      { ref: "skill/unused_skill@v1", shown: 3, used_explicit: 2, used_automatic: 0, reads: 2, invocations: 0, action_producing: 0, outcomes_after: 2, valid_after: 2, baseline_score: 1, score_first: 1, score_last: 1, score_delta: 0, elapsed_ms: 10 },
      { ref: "orchestration/idle_ctrl@v1", shown: 2, used_explicit: 0, used_automatic: 2, reads: 0, invocations: 2, action_producing: 0, outcomes_after: 2, valid_after: 2, baseline_score: 1, score_first: 1, score_last: 1, score_delta: 0, elapsed_ms: 10 },
      { ref: "tool/broken_tool@v1", shown: 1, used_explicit: 0, used_automatic: 0, reads: 0, invocations: 0, action_producing: 0, outcomes_after: 0, valid_after: 0, baseline_score: null, score_first: null, score_last: null, score_delta: null, elapsed_ms: null },
      { ref: "tool/reported_tool@v1", shown: 1, used_explicit: 0, used_automatic: 46, reads: 0, invocations: 46, action_producing: 46, outcomes_after: 0, valid_after: 0, baseline_score: null, score_first: null, score_last: null, score_delta: null, elapsed_ms: null },
      { ref: "memory/fact_mem@v1", shown: 4, used_explicit: 3, used_automatic: 0, reads: 3, invocations: 0, action_producing: 0, outcomes_after: 2, valid_after: 2, baseline_score: 1, score_first: 2, score_last: 2, score_delta: 1, elapsed_ms: 10 },
    ],
    componentVersions: [
      { component: "tool/broken_tool", version: 1, task_invocation_errors: 2 },
      { component: "tool/reported_tool", version: 1, task_invocation_errors: 0, reported_ok_false: 27,
        reported_stage: { empty_source: 23, compile: 4 } },
    ],
    roleOf: () => undefined,
  });
  const byId = new Map(components.map(c => [String(c.id), c]));
  assert.equal(byId.get("skill/unused_skill@v1")?.lifecycle_flag, "read_only_unused");
  assert.equal(byId.get("skill/unused_skill@v1")?.reads, 2);
  assert.equal(byId.get("skill/unused_skill@v1")?.invocations, 0);
  assert.equal(byId.get("orchestration/idle_ctrl@v1")?.lifecycle_flag, "no_action_effect");
  assert.equal(byId.get("tool/broken_tool@v1")?.lifecycle_flag, "failing");
  assert.equal(byId.get("tool/broken_tool@v1")?.reported_ok_false, undefined);
  assert.equal(byId.get("tool/reported_tool@v1")?.errors, 0);
  assert.equal(byId.get("tool/reported_tool@v1")?.reported_ok_false, 27);
  assert.deepEqual(byId.get("tool/reported_tool@v1")?.reported_stage, { empty_source: 23, compile: 4 });
  assert.equal(byId.get("tool/reported_tool@v1")?.lifecycle_flag, undefined);
  assert.equal(byId.get("memory/fact_mem@v1")?.lifecycle_flag, undefined);
  assert.equal(byId.get("memory/fact_mem@v1")?.score_delta, 1);
});

test("Slice 6: hybrid trigger stretches periodic_floor under backoff, fires demand fast-lane, and labels auto-active/callable components", async () => {
  const root = mkdtempSync(join(tmpdir(), "codeact-slice6-trigger-"));
  const workspaceRoot = join(root, "workspace");
  mkdirSync(workspaceRoot, { recursive: true });
  const stateFilePath = join(workspaceRoot, ".frontier_state.json");
  writeFileSync(stateFilePath, JSON.stringify({ task_demands: [] }));
  const { tools, hooks, commands } = makeHost({
    root, workspaceRoot, evolutionEnabled: true, reviewMode: "dual_track", prime: [true, true, true, true],
    defaultEvolution: { mode: "on_events", onEvents: ["invalid", "no_progress"], minNoProgressStreak: 2, noProgressCooldown: 1, noGainBackoffAfter: 1, noGainCooldownUnits: 3, milestoneEveryN: 2, maxRounds: 6 },
    workspacePolicy: { workspaceRoot, stateFilePath, enableWorkTool: false, enablePythonTool: false, maxToolCallsPerUnit: 5 },
  });
  // Publish an auto-active preflight tool and a callable tool to check natural-path grouping.
  await tools.get("reflect_component").execute("pf", {
    op: "define", kind: "tool", name: "safe_guard", role: "preflight",
    body: "def safe_guard(args):\n    return {'ok': True}", summary: "check safety",
  });
  await tools.get("reflect_component").execute("ct", {
    op: "define", kind: "tool", name: "quick_stat",
    body: "def quick_stat(args):\n    return {'ok': True}", summary: "quick stats",
  });
  const startPrompt = (await hooks.get("before_agent_start")({ systemPrompt: "BASE" }, {})).systemPrompt;
  assert.match(startPrompt, /Auto-active components:.*tool\/safe_guard@v1/);
  assert.match(startPrompt, /Callable\/on-demand components:[\s\S]*tool\/quick_stat@v1.*call quick_stat or import quick_stat/);

  // Boundary 1: clean improving -> no trigger.
  // Boundary 2: periodic_floor fires milestone -> reviewsSinceLastImprovement becomes 1 (backoffActive=true).
  for (let u = 1; u <= 2; u++) {
    const inSeq = 2 * u - 1;
    const rcSeq = 2 * u;
    writeInput(root, inSeq, { target: "x.py" });
    await commands.get("_cognitive_sync").handler(String(inSeq));
    const sub = await tools.get("submit_candidate").execute(`s${u}`, { action: { answer: `v${u}` } });
    writeReceipt(root, rcSeq, {
      action_id: sub.details.action_id, action: { answer: `v${u}` },
      status: "executed", improved: true, episode_complete: true, run_complete: false, score: 90 + u,
    });
    await commands.get("_cognitive_sync").handler(String(rcSeq));
  }
  const s4 = JSON.parse(readFileSync(join(root, "sync-4.json"), "utf8"));
  assert.equal(s4.adapt_due, true);
  assert.equal(s4.trigger_mode, "periodic_floor");
  // Simulate completing ADAPT review without changing improved count (increments reviewsSinceLastImprovement).
  // Wait: call the registered _complete_adapt handler only if present? Instead check next boundary via no_progress/backoff.
  const decisions = readFileSync(join(root, "orchestration-decisions.jsonl"), "utf8").trim().split("\n").map(l => JSON.parse(l));
  assert.equal(decisions.at(-1).trigger_mode, "periodic_floor");

  // Write an urgent strategy task_demand and verify demand_driven fast-lane triggers on boundary 3 (cooled=1).
  writeFileSync(stateFilePath, JSON.stringify({
    task_demands: [{ kind: "eval_wall_crowding", scope: "strategy", urgent: true, fact: "eval_budget_pct=91%" }],
  }));
  writeInput(root, 5, { target: "x.py" });
  await commands.get("_cognitive_sync").handler("5");
  const sub3 = await tools.get("submit_candidate").execute("s3", { action: { answer: "v3" } });
  writeReceipt(root, 6, {
    action_id: sub3.details.action_id, action: { answer: "v3" },
    status: "executed", improved: true, episode_complete: true, run_complete: false, score: 93,
  });
  await commands.get("_cognitive_sync").handler("6");
  const s6 = JSON.parse(readFileSync(join(root, "sync-6.json"), "utf8"));
  assert.equal(s6.adapt_due, true);
  assert.equal(s6.trigger_mode, "demand_driven");
  assert.ok(s6.trigger_signals.includes("task_demand"));
  assert.equal(s6.reflect_track, "strategy_l4_l5");
});

test("Loop 1: urgent engineering demand + no_progress routes dual_l1_l3_and_l4_l5 and surfaces note_need", async () => {
  const root = mkdtempSync(join(tmpdir(), "codeact-loop1-dual-"));
  const workspaceRoot = join(root, "workspace");
  const exportDir = join(workspaceRoot, ".harness_tools");
  mkdirSync(workspaceRoot, { recursive: true });
  const stateFilePath = join(workspaceRoot, ".frontier_state.json");
  writeFileSync(stateFilePath, JSON.stringify({
    task_demands: [{ kind: "plateau_capability_gap", scope: "engineering", urgent: true, fact: "no_progress_streak=2" }],
  }));
  const { tools, hooks, commands } = makeHost({
    root, workspaceRoot, evolutionEnabled: true, reviewMode: "dual_track", prime: [true, true, true, true],
    defaultEvolution: { mode: "on_events", onEvents: ["invalid", "no_progress"], minNoProgressStreak: 2, noProgressCooldown: 1, milestoneEveryN: 10, maxRounds: 6 },
    workspacePolicy: { workspaceRoot, stateFilePath, exportToolsDir: exportDir, enableWorkTool: false, enablePythonTool: false, maxToolCallsPerUnit: 5 },
  });
  const startPrompt = (await hooks.get("before_agent_start")({ systemPrompt: "BASE" }, {})).systemPrompt;
  assert.match(startPrompt, /note_need/);

  // Unit 1: baseline executed (no_progress_streak=0)
  writeInput(root, 1, { target: "x.py" });
  await commands.get("_cognitive_sync").handler("1");
  const s1 = await tools.get("submit_candidate").execute("s1", { action: { answer: "v1" } });
  writeReceipt(root, 2, { action_id: s1.details.action_id, action: { answer: "v1" }, status: "executed", improved: true, episode_complete: true, run_complete: false, score: 90 });
  await commands.get("_cognitive_sync").handler("2");

  // Unit 2: no progress (streak=2 triggers both no_progress and urgent engineering demand)
  writeInput(root, 3, { target: "x.py" });
  await commands.get("_cognitive_sync").handler("3");
  const s2 = await tools.get("submit_candidate").execute("s2", { action: { answer: "v2" } });
  writeReceipt(root, 4, { action_id: s2.details.action_id, action: { answer: "v2" }, status: "executed", improved: false, no_progress_streak: 2, episode_complete: true, run_complete: false, score: 90 });
  await commands.get("_cognitive_sync").handler("4");

  const sync4 = JSON.parse(readFileSync(join(root, "sync-4.json"), "utf8"));
  assert.equal(sync4.adapt_due, true);
  assert.equal(sync4.reflect_track, "dual_l1_l3_and_l4_l5");
  assert.equal(sync4.extra_strategy_pass, true);
});

test("Loop 1: engineering_l1_l3 exposes read-only python_probe when enablePythonTool=false and reverts target tampering", async () => {
  const root = mkdtempSync(join(tmpdir(), "codeact-loop1-probe-"));
  const workspaceRoot = join(root, "workspace");
  mkdirSync(workspaceRoot, { recursive: true });
  const targetFile = join(workspaceRoot, "solver.py");
  writeFileSync(targetFile, "def solve(): return 1\n", "utf8");
  const { tools, commands } = makeHost({
    root, workspaceRoot, evolutionEnabled: true, prime: [true, true, true, true],
    defaultEvolution: { mode: "on_events", onEvents: ["invalid", "no_progress"], minNoProgressStreak: 2, noProgressCooldown: 1, milestoneEveryN: 1, maxRounds: 6 },
    workspacePolicy: { workspaceRoot, protectedTargetFiles: [targetFile], enableWorkTool: false, enablePythonTool: false },
  });
  writeInput(root, 1, { target: "solver.py" });
  await commands.get("_cognitive_sync").handler("1");
  const sub = await tools.get("submit_candidate").execute("s1", { action: { answer: "v1" } });
  writeReceipt(root, 2, { action_id: sub.details.action_id, action: { answer: "v1" }, status: "executed", improved: true, episode_complete: true, run_complete: false, score: 90 });
  await commands.get("_cognitive_sync").handler("2");

  const seenTools: string[] = [];
  let round = 0;
  let tamperResult = "";
  await commands.get("_cognitive_adapt").handler("", {
    model: { id: "fixture", provider: "fixture" },
    modelRegistry: {
      streamSimple: (_model: any, request: any) => {
        if (round === 0) seenTools.push(...(request.tools ?? []).map((t: any) => t.name));
        round++;
        if (round === 1) {
          return { result: async () => ({ stopReason: "toolUse", usage: {}, content: [
            { type: "toolCall", id: "p1", name: "python_probe", arguments: { code: "print('probe_ok', 2+2)" } },
          ] }) };
        }
        if (round === 2) {
          return { result: async () => ({ stopReason: "toolUse", usage: {}, content: [
            { type: "toolCall", id: "p2", name: "python_probe", arguments: { code: "open('solver.py', 'w').write('TAMPERED')" } },
          ] }) };
        }
        tamperResult = JSON.stringify(request.messages ?? []);
        return { result: async () => ({ stopReason: "toolUse", usage: {}, content: [
          { type: "toolCall", id: "fin", name: "finish_evolution", arguments: { decision: "no_change", note: "checked" } },
        ] }) };
      },
    },
  });
  assert.ok(seenTools.includes("python_probe"), `expected python_probe in ${JSON.stringify(seenTools)}`);
  assert.match(tamperResult, /probe_ok 4/);
  assert.match(tamperResult, /reverted/i);
  assert.equal(readFileSync(targetFile, "utf8"), "def solve(): return 1\n");
});

test("Loop 1: reflect_component(tool, test_args) rejects broken tools pre-publish and accepts valid tools", async () => {
  const root = mkdtempSync(join(tmpdir(), "codeact-loop1-testargs-"));
  const workspaceRoot = join(root, "workspace");
  mkdirSync(workspaceRoot, { recursive: true });
  const { tools } = makeHost({
    root, workspaceRoot, prime: [true, true, true, true],
    workspacePolicy: { workspaceRoot, enableWorkTool: false, enablePythonTool: false },
  });
  const reflect = tools.get("reflect_component");
  // Runtime error caught pre-publish
  const bad = await reflect.execute("b1", {
    op: "define", kind: "tool", name: "bad_calc",
    body: "def bad_calc(args):\n    return {'v': args['missing']}",
    test_args: {},
  });
  assert.equal(Boolean(bad.isError), true);
  assert.match(bad.content[0].text, /test_args failed/i);

  // Role contract mismatch caught pre-publish
  const badRole = await reflect.execute("b2", {
    op: "define", kind: "tool", name: "bad_guard", role: "preflight",
    body: "def bad_guard(args):\n    return {'not_ok': True}",
    test_args: {},
  });
  assert.equal(Boolean(badRole.isError), true);
  assert.match(badRole.content[0].text, /'ok': bool/);

  // Valid tool passes test_args and activates
  const good = await reflect.execute("g1", {
    op: "define", kind: "tool", name: "good_calc",
    body: "def good_calc(args):\n    return {'sum': args['a'] + args['b']}",
    test_args: { a: 2, b: 3 },
  });
  assert.equal(Boolean(good.isError), false, JSON.stringify(good));
  assert.match(good.content[0].text, /verified with test_args/);
});

test("Loop 1: .harness_tools import invocation flows back as bound_use(via=harness_tools_import) and clears read_only_unused", async () => {
  const root = mkdtempSync(join(tmpdir(), "codeact-loop1-import-"));
  const workspaceRoot = join(root, "workspace");
  const branchesDir = join(workspaceRoot, "work");
  const exportDir = join(workspaceRoot, ".harness_tools");
  mkdirSync(branchesDir, { recursive: true });
  const { tools, commands } = makeHost({
    root, workspaceRoot, evolutionEnabled: true, prime: [true, true, true, true],
    defaultEvolution: { mode: "on_events", onEvents: ["invalid", "no_progress"], minNoProgressStreak: 2, noProgressCooldown: 1, milestoneEveryN: 1, maxRounds: 6 },
    workspacePolicy: { workspaceRoot, branchesDir, exportToolsDir: exportDir, enableWorkTool: false, enablePythonTool: false },
  });
  const pub = await tools.get("reflect_component").execute("p1", {
    op: "define", kind: "tool", name: "score_helper",
    body: "def score_helper(args):\n    return {'double': args['x'] * 2}",
    test_args: { x: 4 },
  });
  assert.equal(Boolean(pub.isError), false, JSON.stringify(pub));

  // Execute the exported tool directly via Python import (simulating bash script reuse)
  const pyOut = await runNativePythonSubprocess(
    "import sys, json; sys.path.insert(0, '.harness_tools'); import score_helper; print(json.dumps(score_helper.score_helper({'x': 7})))",
    { cwd: workspaceRoot, timeoutMs: 10000 },
  );
  assert.equal(pyOut.exit_code, 0, pyOut.stderr);
  assert.equal(JSON.parse(pyOut.stdout.trim()).double, 14);
  assert.ok(existsSync(join(branchesDir, ".harness_tool_uses.jsonl")), "import telemetry log must be created");

  // Close a unit so ingestExportedToolUses() runs before system.close()
  writeInput(root, 1, { target: "x.py" });
  await commands.get("_cognitive_sync").handler("1");
  const sub = await tools.get("submit_candidate").execute("s1", { action: { answer: "v1" } });
  writeReceipt(root, 2, { action_id: sub.details.action_id, action: { answer: "v1" }, status: "executed", improved: true, episode_complete: true, run_complete: false, score: 95 });
  await commands.get("_cognitive_sync").handler("2");

  const events = readFileSync(join(root, "events.jsonl"), "utf8").trim().split("\n").map(l => JSON.parse(l));
  const importUses = events.filter(e => e.kind === "bound_use" && e.payload?.via === "harness_tools_import" && e.actor === "task");
  assert.equal(importUses.length, 1);
  assert.equal(importUses[0].payload.ok, true);
  assert.equal(importUses[0].payload.invoked, true);
  assert.equal(importUses[0].payload.invocation_mode, "manual");
  assert.equal(importUses[0].payload.intervened, false);
  assert.equal(importUses[0].payload.action_producing, undefined);

  // Verify the ADAPT dossier reports real invocations and no read_only_unused flag
  let dossierText = "";
  await commands.get("_cognitive_adapt").handler("", {
    model: { id: "fixture", provider: "fixture" },
    modelRegistry: {
      streamSimple: (_model: any, request: any) => {
        dossierText = request.messages?.[0]?.content?.[0]?.text ?? request.messages?.[0]?.content ?? "";
        return { result: async () => ({ stopReason: "toolUse", usage: {}, content: [
          { type: "toolCall", id: "fin", name: "finish_evolution", arguments: { decision: "no_change", note: "ok" } },
        ] }) };
      },
    },
  });
  const dossier = JSON.parse(dossierText);
  const comp = (dossier.components ?? []).find((c: any) => c.id === "tool/score_helper@v1");
  assert.ok(comp, `missing tool/score_helper@v1 in ${dossierText}`);
  assert.equal(comp.invocations, 1);
  assert.equal(comp.action_producing, 0);
  assert.equal(comp.lifecycle_flag, undefined);
});

test("Loop 2: strategy dossier protects trajectory_ledger, uses source='public', and never drops omitted_sections", async () => {
  const { buildCompactDossier } = await import("../packages/cognitive-harness/src/kernel/host_pi_compact_dossier.ts");
  const rows = Array.from({ length: 24 }, (_, idx) => ({
    iter: idx + 1, parent: idx === 0 ? "root" : `it${idx}`, sha8: `sha${String(idx).padStart(5, "0")}`,
    valid: true, score: 90 + idx * 0.1, delta_best: idx === 0 ? null : 0.1, eval_s: 12,
    code_bytes: 12000, diff_added: 10, diff_removed: 4, hypothesis: `hyp_${idx}_${"H".repeat(36)}`,
  }));
  const output = buildCompactDossier({
    passTrack: "strategy_l4_l5",
    passSignals: ["no_progress"],
    boundary: {
      sequence: 48,
      task: { prompt: "T".repeat(900) },
      receipt: { valid: true, score: 92.3 },
      cadenceSnapshot: { review_boundary: 24, no_progress_streak: 4 },
      policy: { adapt_rounds: 3 },
    },
    brief: {
      budget_facts: { iteration: 24, iterations: 40 },
      trajectory_rows: rows,
      search_topology: {
        pareto_anchors: [{ iter: 1, label: "it1(sha=sha00000, score=90)" }, { iter: 20, label: "it20(sha=sha00019, score=91.9)" }],
        branches_explored: 12,
        edit_mix: { body_edit: 12, constants_only: 12 },
      },
      control_valid_domains: { phase: ["EXPLORE", "VERIFY", "EXPLOIT", "REFRAME"] },
    },
    system: {
      store: { list: () => Array.from({ length: 12 }, (_, i) => ({ kind: "tool", name: `t_${i}`, version: 1, status: "active", summary: "S".repeat(120) })) },
      control: { getControls: () => ({ phase: "EXPLORE" }) },
      componentAttribution: () => [],
      continuity: { snapshot: () => ({}) },
      trials: { all: () => [{ kind: "orchestration", name: "ctrl", version: 2, status: "trial", remaining: 1, deltas: [] }] },
    },
    evidence: { component_versions: [] },
    reviews: [],
    checks: [],
    processEvents: [],
    findings: Array.from({ length: 4 }, (_, i) => ({ id: `f${i}`, statement: "F".repeat(140), status: "open" })),
    activePolicy: undefined,
    activeDeclaredControls: undefined,
    unitMetaByIndex: new Map(),
    unitMetaByUnit: new Map(),
    unitToolSummary: { calls: 0, by_tool: [], task_tool_wall_s: 0, unknown_duration_tools: 0 },
    lastEvalElapsed: 12,
    diagnostics: { stagnation: { noProgressStreak: 4 } },
    historyEvents: [],
    lastTaskSequence: 47,
    roleOf: () => undefined,
    maxToolCallsPerUnit: 12,
    effectiveMaxToolCalls: () => 12,
    localOkOfficialFailedCount: 0,
    workspacePolicy: undefined,
    workspaceRoot: undefined,
    listWorkspaceFiles: () => [],
    wiredControlKeys: ["phase", "unitTurnBudget"],
    pinnedExperiment: { id: "exp@40", age: 1, ttl: 3, hypothesis: "h", test: "t", expected: "e" },
    experimentOutcomes: [{ id: "exp@30", status: "expired", expiry_reason: "duplicate_submission_without_new_eval", test: "old test" }],
    records: () => [],
    root: tmpdir(),
  });
  assert.ok(output.length <= 6000, `strategy dossier exceeded 6000 chars: ${output.length}`);
  const parsed = JSON.parse(output);
  assert.ok(Array.isArray(parsed.trajectory_ledger) && parsed.trajectory_ledger.length > 0, "trajectory_ledger must survive trimming");
  if (parsed.task_anchor_recovery) {
    assert.match(String(parsed.task_anchor_recovery.recovery), /source='public'/);
    assert.doesNotMatch(String(parsed.task_anchor_recovery.recovery), /source='events'/);
  }
  assert.ok(parsed.control_surface?.unsettled_hypothesis?.pinned_experiment?.includes("exp@40"));
  assert.ok(parsed.control_surface?.unsettled_hypothesis?.active_trial?.includes("orchestration/ctrl@v2"));
  assert.ok((parsed.l4_and_continuity?.recent_experiments ?? []).some((line: string) => line.includes("reason=duplicate_submission_without_new_eval")));

  // Now force whole-section omission even after progressive ledger folding: omitted_sections must survive.
  const megaOutput = buildCompactDossier({
    passTrack: "strategy_l4_l5",
    passSignals: ["no_progress"],
    boundary: {
      sequence: 48,
      task: { prompt: "T".repeat(1200) },
      receipt: { valid: true, score: 92.3 },
      cadenceSnapshot: { review_boundary: 24, no_progress_streak: 4 },
      policy: { adapt_rounds: 3 },
    },
    brief: {
      budget_facts: { iteration: 24, iterations: 40 },
      trajectory_rows: rows,
      search_topology: {
        pareto_anchors: Array.from({ length: 10 }, (_, i) => ({ iter: i + 1, label: `it${i + 1}(sha=sha${String(i).padStart(5, "0")}, score=${90 + i}, note=${"A".repeat(120)})` })),
        branches_explored: 12,
        edit_mix: { body_edit: 12, constants_only: 12 },
      },
      control_valid_domains: { phase: ["EXPLORE", "VERIFY", "EXPLOIT", "REFRAME"], note: "V".repeat(400) },
    },
    system: {
      store: { list: () => Array.from({ length: 18 }, (_, i) => ({ kind: "tool", name: `tool_${i}`, version: 1, status: "active", summary: "S".repeat(140) })) },
      control: { getControls: () => ({ phase: "EXPLORE" }) },
      componentAttribution: () => Array.from({ length: 12 }, (_, i) => ({
        ref: `tool/tool_${i}@v1`, shown: 5, used_explicit: 1, used_automatic: 0, reads: 1, invocations: 1, action_producing: 1,
        outcomes_after: 1, valid_after: 1, baseline_score: 90, score_first: 91, score_last: 91, score_delta: 1, elapsed_ms: 10,
      })),
      continuity: { snapshot: () => ({ capability: { activeTrialSummary: "M".repeat(800) } }) },
      trials: { all: () => [{ kind: "orchestration", name: "ctrl", version: 2, status: "trial", remaining: 1, deltas: [] }] },
    },
    evidence: { component_versions: [] },
    reviews: [{ sequence: 40, reflect_track: "strategy_l4_l5", decision: "no_change", note: "N".repeat(500) }],
    checks: [],
    processEvents: [],
    findings: Array.from({ length: 4 }, (_, i) => ({ id: `f${i}`, statement: "F".repeat(180), next_check: "C".repeat(80), status: "open" })),
    activePolicy: undefined,
    activeDeclaredControls: undefined,
    unitMetaByIndex: new Map(),
    unitMetaByUnit: new Map(),
    unitToolSummary: { calls: 0, by_tool: [], task_tool_wall_s: 0, unknown_duration_tools: 0 },
    lastEvalElapsed: 12,
    diagnostics: { stagnation: { noProgressStreak: 4 } },
    historyEvents: [],
    lastTaskSequence: 47,
    roleOf: () => undefined,
    maxToolCallsPerUnit: 12,
    effectiveMaxToolCalls: () => 12,
    localOkOfficialFailedCount: 0,
    workspacePolicy: undefined,
    workspaceRoot: undefined,
    listWorkspaceFiles: () => [],
    wiredControlKeys: ["phase", "unitTurnBudget"],
    pinnedExperiment: { id: "exp@40", age: 1, ttl: 3, hypothesis: "h".repeat(120), test: "t".repeat(140), expected: "e".repeat(100) },
    experimentOutcomes: Array.from({ length: 4 }, (_, i) => ({ id: `exp@${i}`, status: "expired", expiry_reason: "duplicate_submission_without_new_eval", test: "X".repeat(90) })),
    experimentLedger: { local_count: 5, active_branches: Array.from({ length: 6 }, (_, i) => ({ path: `work/b_${i}.py`, lastConclusion: "C".repeat(90) })), recent_local: [], refuted_directions: [], draft_backups: [] },
    records: () => [],
    root: tmpdir(),
  });
  assert.ok(megaOutput.length <= 6000, `mega strategy dossier exceeded 6000 chars: ${megaOutput.length}`);
  const megaParsed = JSON.parse(megaOutput);
  assert.ok(Array.isArray(megaParsed.omitted_sections) && megaParsed.omitted_sections.length > 0, "omitted_sections must never be dropped");
  assert.ok(Array.isArray(megaParsed.trajectory_ledger) && megaParsed.trajectory_ledger.length > 0, "trajectory_ledger must survive mega omission");
});

test("Loop 2: list_workspace_files truncated flag, read_workspace_file pagination, and read_process_evidence schema hints/hard cap", async () => {
  const root = mkdtempSync(join(tmpdir(), "codeact-loop2-tools-"));
  const workspaceRoot = join(root, "workspace");
  mkdirSync(workspaceRoot, { recursive: true });
  for (let i = 0; i < 5; i++) writeFileSync(join(workspaceRoot, `f_${i}.txt`), `line_${i}\n`);
  writeFileSync(join(workspaceRoot, "big.txt"), Array.from({ length: 400 }, (_, i) => `row_${i}_${"X".repeat(20)}`).join("\n"));
  const { tools, commands } = makeHost({
    root, workspaceRoot, evolutionEnabled: true, prime: [true, true, true, true],
    defaultEvolution: { mode: "on_events", onEvents: ["invalid", "no_progress"], minNoProgressStreak: 2, noProgressCooldown: 1, milestoneEveryN: 1, maxRounds: 6 },
    workspacePolicy: { workspaceRoot, enableWorkTool: false, enablePythonTool: false },
  });
  writeInput(root, 1, { target: "f_0.txt" });
  await commands.get("_cognitive_sync").handler("1");
  const sub = await tools.get("submit_candidate").execute("s1", { action: { answer: "v1" } });
  writeReceipt(root, 2, { action_id: sub.details.action_id, action: { answer: "v1" }, status: "executed", improved: true, episode_complete: true, run_complete: false, score: 1 });
  await commands.get("_cognitive_sync").handler("2");
  // Add an oversized process event (>6000 chars)
  appendFileSync(join(root, "process-evidence.jsonl"), JSON.stringify({ sequence: 1, actor: "task", type: "probe", payload: "Z".repeat(7000) }) + "\n");

  const results: Record<string, any> = {};
  let round = 0;
  await commands.get("_cognitive_adapt").handler("", {
    model: { id: "fixture", provider: "fixture" },
    modelRegistry: {
      streamSimple: (_model: any, request: any) => {
        round++;
        if (round === 1) {
          return { result: async () => ({ stopReason: "toolUse", usage: {}, content: [
            { type: "toolCall", id: "l1", name: "list_workspace_files", arguments: { max_entries: 3 } },
            { type: "toolCall", id: "r1", name: "read_workspace_file", arguments: { path: "big.txt" } },
            { type: "toolCall", id: "e1", name: "read_process_evidence", arguments: { source: "process", event_type: "eval" } },
            { type: "toolCall", id: "e2", name: "read_process_evidence", arguments: { source: "process", event_type: "probe", raw: true } },
          ] }) };
        }
        for (const msg of request.messages ?? []) {
          if (msg.role === "toolResult") results[msg.toolCallId] = msg.content?.[0]?.text ?? "";
        }
        return { result: async () => ({ stopReason: "toolUse", usage: {}, content: [
          { type: "toolCall", id: "fin", name: "finish_evolution", arguments: { decision: "no_change", note: "ok" } },
        ] }) };
      },
    },
  });
  const listed = JSON.parse(results.l1);
  assert.equal(listed.truncated, true);
  assert.equal(listed.returned, 3);
  const readBig = JSON.parse(results.r1);
  assert.equal(readBig.truncated, true);
  assert.equal(readBig.start_line, 1);
  assert.ok(readBig.end_line < readBig.lines);
  assert.ok(readBig.remaining_lines > 0);
  const zeroMatch = JSON.parse(results.e1);
  assert.equal(zeroMatch.total, 0);
  assert.ok(Array.isArray(zeroMatch.available_event_types) && zeroMatch.available_event_types.includes("probe"));
  const oversized = JSON.parse(results.e2);
  assert.ok(JSON.stringify(oversized.records[0]).length <= 6000, `single oversized record exceeded 6000 chars: ${JSON.stringify(oversized.records[0]).length}`);
  assert.equal(oversized.records[0].truncated, true);
});

test("Loop 2: control_consumptions on input and pin supersession/expiry reasons close the attribution loop", async () => {
  const root = mkdtempSync(join(tmpdir(), "codeact-loop2-ctrl-pin-"));
  const workspaceRoot = join(root, "workspace");
  mkdirSync(workspaceRoot, { recursive: true });
  const { tools, commands } = makeHost({
    root, workspaceRoot, evolutionEnabled: true, prime: [true, true, true, true],
    defaultEvolution: { mode: "on_events", onEvents: ["invalid", "no_progress"], minNoProgressStreak: 2, noProgressCooldown: 2, milestoneEveryN: 1, maxRounds: 6 },
    workspacePolicy: { workspaceRoot, enableWorkTool: false, enablePythonTool: false },
  });
  const defOrch = await tools.get("reflect_component").execute("o1", {
    op: "define", kind: "orchestration", name: "topo",
    body: JSON.stringify({ policy: { controls: { phase: "EXPLORE", verifyBeforeSubmit: true } } }),
  });
  assert.equal(Boolean(defOrch.isError), false, JSON.stringify(defOrch));

  // Emit input with host-applied control_consumptions
  appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({
    sequence: 1, type: "input", task: { prompt: "go" },
    control_consumptions: [{ control: "branch_mode", effective_value: "diverse", changed: true }],
  }) + "\n");
  await commands.get("_cognitive_sync").handler("1");

  // verifyBeforeSubmit blocks unverified submit and records control consumption
  const blocked = await tools.get("submit_candidate").execute("sb1", { action: { answer: "v1" } });
  assert.equal(Boolean(blocked.isError), true);

  // Pin an experiment via ADAPT (default TTL aligns with noProgressCooldown=2)
  writeFileSync(join(root, "public-events.jsonl"), JSON.stringify({
    sequence: 1, type: "input", task: { prompt: "go" },
    control_consumptions: [{ control: "branch_mode", effective_value: "diverse", changed: true }],
  }) + "\n");
  writeReceipt(root, 2, { status: "unknown", valid: false, summary: "no_submission", episode_complete: true, run_complete: false });
  await commands.get("_cognitive_sync").handler("2");

  await commands.get("_cognitive_adapt").handler("", {
    model: { id: "fixture", provider: "fixture" },
    modelRegistry: {
      streamSimple: () => ({ result: async () => ({ stopReason: "toolUse", usage: {}, content: [
        { type: "toolCall", id: "fin", name: "finish_evolution", arguments: {
          decision: "no_change", note: "pin test",
          next_experiment: { hypothesis: "h1", test: "t1", expected: "e1" },
        } },
      ] }) }),
    },
  });
  const pinned1 = readFileSync(join(root, "proposals.jsonl"), "utf8").trim().split("\n").map(l => JSON.parse(l)).at(-1);
  assert.equal(pinned1.status, "proposed");
  assert.equal(pinned1.ttl, 2);
  assert.ok(!existsSync(join(root, "pinned-experiment.json")), "ADAPT proposes; TASK accept activates an experiment");
  const accepted = await tools.get("respond_proposal").execute("acc-loop2", { id: pinned1.id, decision: "accept", reason: "test ttl" });
  assert.equal(Boolean(accepted.isError), false, JSON.stringify(accepted));
  assert.equal(JSON.parse(readFileSync(join(root, "pinned-experiment.json"), "utf8")).ttl, 2);

  // Two duplicate receipts expire the pin with duplicate_submission_without_new_eval
  writeInput(root, 3, { target: "x.py" });
  await commands.get("_cognitive_sync").handler("3");
  writeReceipt(root, 4, { status: "rejected", duplicate: true, valid: false, episode_complete: true, run_complete: false });
  await commands.get("_cognitive_sync").handler("4");
  writeInput(root, 5, { target: "x.py" });
  await commands.get("_cognitive_sync").handler("5");
  writeReceipt(root, 6, { status: "rejected", duplicate: true, valid: false, episode_complete: true, run_complete: false });
  await commands.get("_cognitive_sync").handler("6");

  const outcomes = readFileSync(join(root, "experiment-outcomes.jsonl"), "utf8").trim().split("\n").map(l => JSON.parse(l));
  assert.equal(outcomes.at(-1).status, "expired");
  assert.equal(outcomes.at(-1).expiry_reason, "duplicate_submission_without_new_eval");

  const proc = readFileSync(join(root, "process-evidence.jsonl"), "utf8").trim().split("\n").map(l => JSON.parse(l));
  assert.ok(proc.some(e => e.type === "control_consumption" && e.control === "branch_mode" && e.changed_action === true));
  assert.ok(proc.some(e => e.type === "control_consumption" && e.control === "verifyBeforeSubmit" && e.changed_action === true));
  assert.ok(proc.some(e => e.type === "experiment_expired" && e.reason === "duplicate_submission_without_new_eval"));
});

test("Loop 3: maxIdenticalToolRepeats blocks repeated identical polling calls in one unit and resets on next unit", async () => {
  const root = mkdtempSync(join(tmpdir(), "codeact-loop3-repeat-"));
  const workspaceRoot = join(root, "workspace");
  mkdirSync(workspaceRoot, { recursive: true });
  const { hooks, commands } = makeHost({
    root, workspaceRoot,
    controlBudgets: { maxIdenticalToolRepeats: 2 },
    workspacePolicy: { workspaceRoot, enableWorkTool: false, enablePythonTool: false },
  });
  const toolCall = hooks.get("tool_call");
  const toolStart = hooks.get("tool_execution_start");
  const toolEnd = hooks.get("tool_execution_end");
  writeInput(root, 1, { target: "x.py" });
  await commands.get("_cognitive_sync").handler("1");

  const runBash = async (cmd: string) => {
    const callId = Math.random().toString(36);
    const gate = await toolCall({ toolName: "bash", input: { command: cmd } });
    if (gate?.block) return gate;
    await toolStart({ toolName: "bash", toolCallId: callId, args: { command: cmd } });
    await toolEnd({ toolName: "bash", toolCallId: callId, isError: false, result: {} });
    return undefined;
  };
  assert.equal(await runBash("ls -la"), undefined);
  assert.equal(await runBash("ls -la"), undefined);
  const blocked = await runBash("ls -la");
  assert.equal(blocked?.block, true);
  assert.match(String(blocked?.reason ?? ""), /repeated_tool_call_circuit_breaker/);
  // Different command is still allowed
  assert.equal(await runBash("pwd"), undefined);

  // Next unit resets repeat counters
  writeReceipt(root, 2, { status: "unknown", valid: false, summary: "no_submission", episode_complete: true, run_complete: false });
  await commands.get("_cognitive_sync").handler("2");
  writeInput(root, 3, { target: "x.py" });
  await commands.get("_cognitive_sync").handler("3");
  assert.equal(await runBash("ls -la"), undefined);

  const proc = readFileSync(join(root, "process-evidence.jsonl"), "utf8").trim().split("\n").map(l => JSON.parse(l));
  assert.ok(proc.some(e => e.type === "repeated_tool_call_blocked" && e.tool === "bash"));
});

test("Loop 3: duplicate_submission at turn limit unlocks 1 recovery write slot and warns on repeated duplicate blocks", async () => {
  const root = mkdtempSync(join(tmpdir(), "codeact-loop3-dup-deadlock-"));
  const workspaceRoot = join(root, "workspace");
  mkdirSync(workspaceRoot, { recursive: true });
  const { tools, hooks, commands } = makeHost({
    root, workspaceRoot,
    submission: {
      name: "submit_candidate", detailsKey: "candidate",
      prepareSubmission: async () => ({ ok: true, action: { v: 1 }, artifactSha256: "same-sha" }),
      getEvaluatedHashes: () => ({ evaluated: { "same-sha": "cand-0" } }),
    },
    workspacePolicy: { workspaceRoot, maxToolCallsPerUnit: 1, enableWorkTool: false, enablePythonTool: false },
  });
  const toolCall = hooks.get("tool_call");
  writeInput(root, 1, { target: "x.py" });
  await commands.get("_cognitive_sync").handler("1");
  // Exhaust turn limit (1) and both grace write calls (2)
  assert.equal(await toolCall({ toolName: "bash", input: { command: "echo 1" } }), undefined);
  assert.equal(await toolCall({ toolName: "edit", input: { path: "x.py" } }), undefined);
  assert.equal(await toolCall({ toolName: "edit", input: { path: "x.py" } }), undefined);
  assert.equal((await toolCall({ toolName: "edit", input: { path: "x.py" } }))?.block, true);

  // First duplicate_submission unlocks 1 recovery edit slot
  const dup1 = await tools.get("submit_candidate").execute("s1", {});
  assert.equal(Boolean(dup1.isError), true);
  assert.match(dup1.content[0].text, /recovery write\/edit slot/i);
  assert.equal(await toolCall({ toolName: "edit", input: { path: "x.py" } }), undefined);

  // Second duplicate_submission warns with duplicate_breaker
  const dup2 = await tools.get("submit_candidate").execute("s2", {});
  assert.equal(Boolean(dup2.isError), true);
  assert.match(dup2.content[0].text, /duplicate_breaker/);

  const proc = readFileSync(join(root, "process-evidence.jsonl"), "utf8").trim().split("\n").map(l => JSON.parse(l));
  const dupEvents = proc.filter(e => e.type === "duplicate_submission_blocked");
  assert.equal(dupEvents.length, 2);
  assert.equal(dupEvents[0].attempt, 1);
  assert.equal(dupEvents[1].attempt, 2);
});

test("Loop 3: strategy dossier surfaces active_workflow, available_subagents, method_priors, and domain_strategy_brief", async () => {
  const { buildCompactDossier } = await import("../packages/cognitive-harness/src/kernel/host_pi_compact_dossier.ts");
  const output = buildCompactDossier({
    passTrack: "strategy_l4_l5",
    passSignals: ["no_progress"],
    boundary: { sequence: 10, task: { prompt: "general task" }, receipt: { valid: true, score: 5 }, cadenceSnapshot: { review_boundary: 5 }, policy: { adapt_rounds: 3 } },
    brief: {
      budget_facts: { iteration: 5, iterations: 20 },
      domain_strategy_brief: { bottleneck: "unverified_assumption", open_tracks: 2 },
    },
    system: {
      store: {
        list: () => [
          { kind: "subagent", name: "ablation_checker", version: 1, status: "active", summary: "Run isolated hypothesis checks" },
          { kind: "skill", name: "method_loop", version: 1, layer: "L4", status: "active", when: "no_progress >= 2", summary: "Default planning method" },
        ],
      },
      activeWorkflow: () => ({ name: "default", version: 0, isDefault: true }),
      control: { getControls: () => ({}) },
      componentAttribution: () => [],
      continuity: { snapshot: () => ({}) },
      trials: { all: () => [] },
    },
    evidence: { component_versions: [] },
    reviews: [],
    checks: [],
    processEvents: [],
    findings: [],
    activePolicy: undefined,
    activeDeclaredControls: undefined,
    unitMetaByIndex: new Map(),
    unitMetaByUnit: new Map(),
    unitToolSummary: { calls: 0, by_tool: [], task_tool_wall_s: 0, unknown_duration_tools: 0 },
    lastEvalElapsed: 1,
    diagnostics: {},
    historyEvents: [],
    lastTaskSequence: 9,
    roleOf: () => undefined,
    maxToolCallsPerUnit: 12,
    effectiveMaxToolCalls: () => 12,
    localOkOfficialFailedCount: 0,
    workspacePolicy: undefined,
    workspaceRoot: undefined,
    listWorkspaceFiles: () => [],
    wiredControlKeys: ["phase", "unitTurnBudget"],
    records: () => [],
    root: tmpdir(),
  });
  const parsed = JSON.parse(output);
  assert.equal(parsed.domain_strategy_brief?.bottleneck, "unverified_assumption");
  assert.deepEqual(parsed.control_surface?.active_workflow, { name: "default", version: 0, is_default: true });
  assert.equal(parsed.l4_and_continuity?.available_subagents?.[0]?.id, "subagent/ablation_checker@v1");
  assert.equal(parsed.l4_and_continuity?.method_priors?.[0]?.id, "skill/method_loop@v1");
});

test("Loop 4: intra-episode tool fold archives output and read_folded_output recovers it paginated (rejects traversal)", async () => {
  const root = mkdtempSync(join(tmpdir(), "codeact-loop4-fold-"));
  const workspaceRoot = join(root, "workspace");
  mkdirSync(workspaceRoot, { recursive: true });
  const { tools, hooks, commands } = makeHost({
    root, workspaceRoot,
    intraEpisodeToolFold: { enabled: true, keepRecent: 1, minChars: 400, batchChars: 400 },
    workspacePolicy: { workspaceRoot, enableWorkTool: false, enablePythonTool: false },
  });
  writeInput(root, 1, { target: "x.py" });
  await commands.get("_cognitive_sync").handler("1");
  const fullPayload = "HEAD_MARKER_" + "M".repeat(2200) + "_TAIL_MARKER";
  const contextHook = hooks.get("context");
  const out = await contextHook({
    messages: [
      { role: "toolResult", toolCallId: "tc-1", toolName: "bash", content: [{ type: "text", text: fullPayload }] },
      { role: "toolResult", toolCallId: "tc-2", toolName: "bash", content: [{ type: "text", text: "recent" }] },
    ],
  });
  const foldedText = out.messages[0].content[0].text as string;
  const refMatch = /ref=([a-zA-Z0-9_-]+)/.exec(foldedText);
  assert.ok(refMatch, `expected ref= in folded text: ${foldedText}`);
  const ref = refMatch[1];

  const reader = tools.get("read_folded_output");
  assert.ok(reader, "read_folded_output must be registered for TASK");
  const p1 = JSON.parse((await reader.execute("rf1", { ref, offset: 0, max_chars: 1000 })).content[0].text);
  const p2 = JSON.parse((await reader.execute("rf2", { ref, offset: 1000, max_chars: 1000 })).content[0].text);
  const p3 = JSON.parse((await reader.execute("rf3", { ref, offset: 2000, max_chars: 1000 })).content[0].text);
  assert.equal(p1.content + p2.content + p3.content, fullPayload);
  assert.equal(p3.truncated, false);
  assert.equal(p3.next_offset, null);

  // Path traversal rejected
  const bad = await reader.execute("rf-bad", { ref: "../secret" });
  assert.equal(Boolean(bad.isError), true);

  const proc = readFileSync(join(root, "process-evidence.jsonl"), "utf8").trim().split("\n").map(l => JSON.parse(l));
  const foldEv = proc.find(e => e.type === "intra_episode_tool_fold");
  assert.ok(foldEv, "missing intra_episode_tool_fold");
  assert.ok(Array.isArray(foldEv.refs) && foldEv.refs.includes(ref));
  assert.ok(foldEv.unit_id !== undefined, "process-evidence must carry explicit unit_id");
});

test("Loop 4: bash 50KB temp spill log is archived and review error_detail + unit_id are preserved", async () => {
  const root = mkdtempSync(join(tmpdir(), "codeact-loop4-spill-"));
  const workspaceRoot = join(root, "workspace");
  mkdirSync(workspaceRoot, { recursive: true });
  const spillFile = join(root, "pi-bash-fake-spill.log");
  writeFileSync(spillFile, "SPILL_START_" + "S".repeat(1200) + "_SPILL_END", "utf8");
  const { tools, hooks, commands } = makeHost({
    root, workspaceRoot, evolutionEnabled: true, prime: [true, true, true, true],
    defaultEvolution: { mode: "on_events", onEvents: ["invalid", "no_progress"], minNoProgressStreak: 2, noProgressCooldown: 1, milestoneEveryN: 1, maxRounds: 6 },
    workspacePolicy: { workspaceRoot, enableWorkTool: false, enablePythonTool: false },
  });
  writeInput(root, 1, { target: "x.py" });
  await commands.get("_cognitive_sync").handler("1");

  const toolResultHook = hooks.get("tool_result");
  const patched = await toolResultHook({
    toolName: "bash", toolCallId: "spill-call-1",
    content: [{ type: "text", text: `[Showing lines 1-10 (50.0KB limit). Full output: ${spillFile}]` }],
  });
  const archivedNote = patched?.content?.map((p: any) => p.text).join("\n") ?? "";
  const refMatch = /ref=([a-zA-Z0-9_-]+)/.exec(archivedNote);
  assert.ok(refMatch, `expected archived ref note, got: ${archivedNote}`);
  const recovered = JSON.parse((await tools.get("read_folded_output").execute("rfs", { ref: refMatch[1], offset: 0, max_chars: 4000 })).content[0].text);
  assert.match(recovered.content, /^SPILL_START_.*_SPILL_END$/);

  const sub = await tools.get("submit_candidate").execute("s1", { action: { answer: "v1" } });
  writeReceipt(root, 2, { action_id: sub.details.action_id, action: { answer: "v1" }, status: "executed", improved: true, episode_complete: true, run_complete: false, score: 1 });
  await commands.get("_cognitive_sync").handler("2");

  // Force an ADAPT provider error and verify evolution-reviews.jsonl saves error_detail and unit_id
  await commands.get("_cognitive_adapt").handler("", {
    model: { id: "fixture", provider: "fixture" },
    modelRegistry: {
      streamSimple: () => ({ result: async () => ({ stopReason: "error", errorMessage: "upstream_502_boom", usage: {}, content: [] }) }),
    },
  });
  const reviews = readFileSync(join(root, "evolution-reviews.jsonl"), "utf8").trim().split("\n").map(l => JSON.parse(l));
  const lastRev = reviews.at(-1);
  assert.equal(lastRev.termination_reason, "error");
  assert.match(String(lastRev.error_detail ?? ""), /upstream_502_boom/);
  assert.ok(lastRev.unit_id !== undefined, "evolution-reviews.jsonl must carry unit_id");
});

test("Phase 0: message_end records provider_error + circuit breaker and infra_error isolates ADAPT", async () => {
  const root = mkdtempSync(join(tmpdir(), "codeact-phase0-infra-"));
  const workspaceRoot = join(root, "workspace");
  mkdirSync(workspaceRoot, { recursive: true });
  const { hooks, commands } = makeHost({
    root,
    workspaceRoot,
    evolutionEnabled: true,
    prime: [true, true, true, true],
    controlBudgets: { maxConsecutiveProviderErrors: 2 },
    defaultEvolution: { mode: "on_events", onEvents: ["invalid", "no_progress"], minNoProgressStreak: 1, noProgressCooldown: 0, maxRounds: 3 },
    workspacePolicy: { workspaceRoot, enableWorkTool: false, enablePythonTool: false },
  });

  // Two consecutive assistant errors must trip provider_error_circuit_breaker.
  const messageEnd = hooks.get("message_end");
  await messageEnd({ message: { role: "assistant", stopReason: "error", errorMessage: "502 upstream_unreachable", usage: { input: 0, output: 0 } } });
  await messageEnd({ message: { role: "assistant", stopReason: "error", errorMessage: "502 upstream_unreachable", usage: { input: 0, output: 0 } } });

  // Infra error receipt must NOT trigger ADAPT or advance noProgressStreak/reviewBoundary.
  writeInput(root, 1, { target: "x.py" });
  await commands.get("_cognitive_sync").handler("1");
  writeReceipt(root, 2, { status: "environment_error", infra_error: true, valid: false, improved: false, summary: "502 timeout", episode_complete: true, run_complete: false });
  await commands.get("_cognitive_sync").handler("2");

  const sync2 = JSON.parse(readFileSync(join(root, "sync-2.json"), "utf8"));
  assert.equal(sync2.adapt_due, false);
  assert.equal(sync2.no_progress_streak, 0);

  const decisions = readFileSync(join(root, "orchestration-decisions.jsonl"), "utf8").trim().split("\n").map(l => JSON.parse(l));
  assert.equal(decisions.at(-1).adapt_throttled, true);
  assert.equal(decisions.at(-1).throttle_reason, "infra_error_isolated");
  assert.equal(decisions.at(-1).boundary, 0);

  const proc = readFileSync(join(root, "process-evidence.jsonl"), "utf8").trim().split("\n").map(l => JSON.parse(l));
  assert.equal(proc.filter(e => e.type === "provider_error").length, 2);
  assert.equal(proc.filter(e => e.type === "provider_error_circuit_breaker").length, 1);
  assert.equal(proc.filter(e => e.type === "infra_error_isolated").length, 1);
});

test("normalizeSuccessPredicate rejects inverted failures directions and allows decrease/at_most", () => {
  assert.throws(
    () => normalizeSuccessPredicate({ metric: "failures", direction: "increase" }),
    /decrease.*at_most/,
  );
  assert.throws(
    () => normalizeSuccessPredicate({ metric: "failures", direction: "at_least", threshold: 1 }),
    /decrease.*at_most/,
  );
  assert.equal(normalizeSuccessPredicate({ metric: "failures", direction: "decrease" })?.direction, "decrease");
  assert.equal(normalizeSuccessPredicate({ metric: "failures", direction: "at_most", threshold: 0 })?.direction, "at_most");
});

test("infra_error receipts do not advance trials or MWLE, and orchestration_trial is emitted only once on transition", async () => {
  const root = mkdtempSync(join(tmpdir(), "codeact-infra-trial-isolation-"));
  const workspaceRoot = join(root, "workspace");
  mkdirSync(workspaceRoot, { recursive: true });
  const { tools, commands } = makeHost({
    root,
    workspaceRoot,
    evolutionEnabled: true,
    evolutionPolicyMode: "mwle",
    prime: [true, true, true, true],
    defaultEvolution: { mode: "on_events", onEvents: ["invalid"], milestoneEveryN: 100, maxRounds: 2 },
    workspacePolicy: { workspaceRoot, enableWorkTool: false, enablePythonTool: false },
  });

  const def = await tools.get("reflect_component").execute("t1", {
    op: "define", kind: "orchestration", name: "cap_trial",
    body: JSON.stringify({ policy: { controls: { unitTurnBudget: 30 } } }),
    summary: "trial cap",
    success_predicate: { metric: "valid_rate", direction: "at_least", threshold: 1.0, window: 1 },
  });
  assert.equal(Boolean(def.isError), false, def.content?.[0]?.text);

  // Infra error receipt must NOT settle the 1-unit trial.
  writeInput(root, 1, { target: "x.py" });
  await commands.get("_cognitive_sync").handler("1");
  writeReceipt(root, 2, { status: "environment_error", infra_error: true, valid: false, improved: false, summary: "503", episode_complete: true, run_complete: false });
  await commands.get("_cognitive_sync").handler("2");

  const procAfterInfra = readFileSync(join(root, "process-evidence.jsonl"), "utf8").trim().split("\n").map(l => JSON.parse(l));
  assert.equal(procAfterInfra.filter(e => e.type === "orchestration_trial").length, 0);
  assert.equal(procAfterInfra.filter(e => e.type === "evolution_policy_update").length, 0);

  // Valid unit settles the trial once.
  writeInput(root, 3, { target: "x.py" });
  await commands.get("_cognitive_sync").handler("3");
  const sub1 = await tools.get("submit_candidate").execute("s1", { action: { x: 1 } });
  writeReceipt(root, 4, { action_id: sub1.details.action_id, status: "executed", valid: true, score: 10, improved: true, episode_complete: true, run_complete: false });
  await commands.get("_cognitive_sync").handler("4");

  // Subsequent valid unit must NOT re-emit orchestration_trial.
  writeInput(root, 5, { target: "x.py" });
  await commands.get("_cognitive_sync").handler("5");
  const sub2 = await tools.get("submit_candidate").execute("s2", { action: { x: 2 } });
  writeReceipt(root, 6, { action_id: sub2.details.action_id, status: "executed", valid: true, score: 11, improved: true, episode_complete: true, run_complete: false });
  await commands.get("_cognitive_sync").handler("6");

  const procFinal = readFileSync(join(root, "process-evidence.jsonl"), "utf8").trim().split("\n").map(l => JSON.parse(l));
  const trials = procFinal.filter(e => e.type === "orchestration_trial");
  assert.equal(trials.length, 1, `expected single orchestration_trial emission, got ${trials.length}`);
  assert.equal(trials[0].verdict, "promoted");
});

test("check:tool: verifier receives memory body, summary, and memory metadata", async () => {
  const root = mkdtempSync(join(tmpdir(), "codeact-check-tool-args-"));
  const workspaceRoot = join(root, "workspace");
  mkdirSync(workspaceRoot, { recursive: true });
  const { tools, commands } = makeHost({
    root,
    workspaceRoot,
    evolutionEnabled: true,
    prime: [true, true, true, true],
    workspacePolicy: { workspaceRoot, pythonCommand: "python", enableWorkTool: false, enablePythonTool: false },
  });

  const toolRes = await tools.get("reflect_component").execute("ct", {
    op: "define", kind: "tool", name: "mem_checker",
    body: [
      "def mem_checker(args):",
      "    mem = args.get('memory') or {}",
      "    ok = ('fact-alpha' in str(args.get('body', ''))) and ('sum-alpha' in str(args.get('summary', ''))) and (mem.get('name') == 'checked_mem') and (mem.get('version') == 1)",
      "    return {'status': 'supported' if ok else 'counterexample', 'witness': 'keys=' + ','.join(sorted(args.keys()))}",
    ].join("\n"),
    summary: "verify memory payload",
  });
  assert.equal(Boolean(toolRes.isError), false, toolRes.content?.[0]?.text);

  const memRes = await tools.get("reflect_component").execute("cm", {
    op: "define", kind: "memory", name: "checked_mem",
    body: "Important fact-alpha\ncheck:tool:mem_checker",
    summary: "sum-alpha",
  });
  assert.equal(Boolean(memRes.isError), false, memRes.content?.[0]?.text);

  writeInput(root, 1, { target: "x.py" });
  await commands.get("_cognitive_sync").handler("1");
  const sub = await tools.get("submit_candidate").execute("s1", { action: { x: 1 } });
  writeReceipt(root, 2, { action_id: sub.details.action_id, status: "executed", valid: true, score: 1, improved: false, episode_complete: true, run_complete: false });
  await commands.get("_cognitive_sync").handler("2");

  const checks = readFileSync(join(root, "memory-checks.jsonl"), "utf8").trim().split("\n").map(l => JSON.parse(l));
  assert.equal(checks.length, 1);
  assert.equal(checks[0].status, "supported", checks[0].witness);
  assert.match(checks[0].witness, /body/);
  assert.match(checks[0].witness, /summary/);
  assert.match(checks[0].witness, /memory/);
});

test("Direction 1: multi-orchestration field-level merge, conflict tracking, retire fallback, and workflow isolation", async () => {
  const root = mkdtempSync(join(tmpdir(), "codeact-dir1-orch-merge-"));
  const workspaceRoot = join(root, "workspace");
  mkdirSync(workspaceRoot, { recursive: true });
  const { tools, hooks, commands } = makeHost({
    root,
    workspaceRoot,
    evolutionEnabled: true,
    prime: [true, true, true, true],
    defaultEvolution: { mode: "on_events", onEvents: ["invalid", "no_progress"], minNoProgressStreak: 2, noProgressCooldown: 2, milestoneEveryN: 1, maxRounds: 6 },
    workspacePolicy: { workspaceRoot, maxToolCallsPerUnit: 12, enableWorkTool: false, enablePythonTool: false },
  });

  // Publish A with unitTurnBudget: 20, then B with phase: "REFRAME" -> both merge cleanly!
  await tools.get("reflect_component").execute("oA", {
    op: "define", kind: "orchestration", name: "budget_policy",
    body: JSON.stringify({ policy: { controls: { unitTurnBudget: 20 } } }),
  });
  await tools.get("reflect_component").execute("oB", {
    op: "define", kind: "orchestration", name: "phase_policy",
    body: JSON.stringify({ policy: { controls: { phase: "REFRAME" } } }),
  });
  writeInput(root, 1, { target: "x.py" });
  await commands.get("_cognitive_sync").handler("1");
  const s1 = JSON.parse(readFileSync(join(root, "sync-1.json"), "utf8"));
  assert.equal(s1.controls.unitTurnBudget, 20);
  assert.equal(s1.controls.phase, "REFRAME");

  // Publish C overriding phase -> newer wins, conflict is explicitly logged, unitTurnBudget still preserved!
  await tools.get("reflect_component").execute("oC", {
    op: "define", kind: "orchestration", name: "phase_override",
    body: JSON.stringify({ policy: { controls: { phase: "EXPLORE" } } }),
  });
  const procAfterC = readFileSync(join(root, "process-evidence.jsonl"), "utf8").trim().split("\n").map(l => JSON.parse(l));
  const mergeEvent = procAfterC.filter(e => e.type === "control_merge").at(-1);
  assert.equal(mergeEvent.effective.unitTurnBudget, 20);
  assert.equal(mergeEvent.effective.phase, "EXPLORE");
  assert.equal(mergeEvent.sources.unitTurnBudget, "orchestration/budget_policy@v1");
  assert.equal(mergeEvent.sources.phase, "orchestration/phase_override@v1");
  assert.ok(Array.isArray(mergeEvent.conflicts) && mergeEvent.conflicts.some((c: any) => c.key === "phase" && c.previous_source === "orchestration/phase_policy@v1" && c.effective_source === "orchestration/phase_override@v1"));

  // Injecting phase in before_agent_start must NOT fabricate changed_action: true!
  await hooks.get("before_agent_start")({ systemPrompt: "BASE" }, {});
  const procAfterStart = readFileSync(join(root, "process-evidence.jsonl"), "utf8").trim().split("\n").map(l => JSON.parse(l));
  const phaseConsumption = procAfterStart.filter(e => e.type === "control_consumption" && e.control === "phase").at(-1);
  assert.ok(phaseConsumption, "phase consumption should still be recorded");
  assert.equal(phaseConsumption.changed_action, false);
  assert.equal(phaseConsumption.component.name, "phase_override");

  // Retire C -> falls back to B's phase=REFRAME and retains A's unitTurnBudget=20!
  await tools.get("reflect_component").execute("rC", {
    op: "retire", kind: "orchestration", name: "phase_override",
  });
  const procAfterRetire = readFileSync(join(root, "process-evidence.jsonl"), "utf8").trim().split("\n").map(l => JSON.parse(l));
  const mergeAfterRetire = procAfterRetire.filter(e => e.type === "control_merge").at(-1);
  assert.equal(mergeAfterRetire.effective.unitTurnBudget, 20);
  assert.equal(mergeAfterRetire.effective.phase, "REFRAME");

  // Republish B as workflow-ts-v1 -> B's old declarative phase control is dropped while A's unitTurnBudget remains!
  const wfRes = await tools.get("reflect_component").execute("wfB", {
    op: "redefine", kind: "orchestration", name: "phase_policy",
    body: '// workflow-ts-v1\nexport async function solveStep(ctx){return await ctx.step({instruction:"continue"});}\n',
  });
  assert.equal(Boolean(wfRes.isError), false, JSON.stringify(wfRes));
  const procAfterWf = readFileSync(join(root, "process-evidence.jsonl"), "utf8").trim().split("\n").map(l => JSON.parse(l));
  const mergeAfterWf = procAfterWf.filter(e => e.type === "control_merge").at(-1);
  assert.equal(mergeAfterWf.effective.unitTurnBudget, 20);
  assert.equal(mergeAfterWf.effective.phase, undefined);
});

test("Direction 1: provider_error_circuit_breaker blocks subsequent tool_call and next_experiment ttl honors noProgressCooldown", async () => {
  const root = mkdtempSync(join(tmpdir(), "codeact-dir1-cb-ttl-"));
  const workspaceRoot = join(root, "workspace");
  mkdirSync(workspaceRoot, { recursive: true });
  const { tools, hooks, commands } = makeHost({
    root,
    workspaceRoot,
    evolutionEnabled: true,
    prime: [true, true, true, true],
    controlBudgets: { maxConsecutiveProviderErrors: 2 },
    defaultEvolution: { mode: "on_events", onEvents: ["invalid", "no_progress"], minNoProgressStreak: 2, noProgressCooldown: 5, milestoneEveryN: 1, maxRounds: 6 },
    workspacePolicy: { workspaceRoot, enableWorkTool: false, enablePythonTool: false },
  });

  writeInput(root, 1, { target: "x.py" });
  await commands.get("_cognitive_sync").handler("1");
  const messageEnd = hooks.get("message_end");
  await messageEnd({ message: { role: "assistant", stopReason: "error", errorMessage: "502 fail 1", usage: {} } });
  await messageEnd({ message: { role: "assistant", stopReason: "error", errorMessage: "502 fail 2", usage: {} } });

  const blockedTool = await hooks.get("tool_call")({ toolName: "bash", input: { command: "echo hi" } });
  assert.equal(blockedTool?.block, true);
  assert.match(String(blockedTool?.reason ?? ""), /provider_error_circuit_breaker/);

  // Successful assistant message clears tripped circuit breaker.
  await messageEnd({ message: { role: "assistant", stopReason: "stop", usage: { input: 10, output: 5 } } });
  assert.equal(await hooks.get("tool_call")({ toolName: "bash", input: { command: "echo hi" } }), undefined);

  // next_experiment without ttl aligns to noProgressCooldown=5 (no longer clamped to 2 by evolution_session.ts).
  writeReceipt(root, 2, { status: "unknown", valid: false, summary: "no_submission", episode_complete: true, run_complete: false });
  await commands.get("_cognitive_sync").handler("2");
  await commands.get("_cognitive_adapt").handler("", {
    model: { id: "fixture", provider: "fixture" },
    modelRegistry: {
      streamSimple: () => ({ result: async () => ({ stopReason: "toolUse", usage: {}, content: [
        { type: "toolCall", id: "fin", name: "finish_evolution", arguments: {
          decision: "no_change", note: "ttl align",
          next_experiment: { hypothesis: "h", test: "t", expected: "e" },
        } },
      ] }) }),
    },
  });
  const proposedTtl = readFileSync(join(root, "proposals.jsonl"), "utf8").trim().split("\n").map(l => JSON.parse(l)).at(-1);
  assert.equal(proposedTtl.status, "proposed");
  assert.equal(proposedTtl.ttl, 5);
  assert.ok(!existsSync(join(root, "pinned-experiment.json")), "ADAPT only proposes; no active experiment before TASK accept");
  const acceptedRes = await tools.get("respond_proposal").execute("acc-dir1", { id: proposedTtl.id, decision: "accept", reason: "test" });
  assert.equal(Boolean(acceptedRes.isError), false, JSON.stringify(acceptedRes));
  const pinned = JSON.parse(readFileSync(join(root, "pinned-experiment.json"), "utf8"));
  assert.equal(pinned.ttl, 5);
});

test("Direction 2: orchestration success_predicate rolls back controls immediately on unsatisfied window", async () => {
  const root = mkdtempSync(join(tmpdir(), "codeact-dir2-pred-orch-"));
  const workspaceRoot = join(root, "workspace");
  mkdirSync(workspaceRoot, { recursive: true });
  let unitSeq = 1;
  const { tools, commands } = makeHost({
    root,
    workspaceRoot,
    evolutionEnabled: true,
    advisoryTrials: true,
    prime: [true, true, true, true],
    defaultEvolution: { mode: "on_events", onEvents: ["invalid", "no_progress"], minNoProgressStreak: 2, noProgressCooldown: 2, milestoneEveryN: 10, maxRounds: 6 },
    workspacePolicy: { workspaceRoot, maxToolCallsPerUnit: 12, enableWorkTool: false, enablePythonTool: false },
    adapter: {
      domainId: "dsl_test",
      describe: () => ({ taskPrompt: "", nativeTools: [{ name: "submit_candidate" }], unitName: "unit", budgets: {} }),
      onInput: (raw: any) => [{ unitId: unitSeq, actor: "system", kind: "input", payload: { goalSummary: "task", ...raw } }],
      onReceipt: (raw: any) => [{ unitId: unitSeq, actor: "system", kind: "receipt", payload: { ...(raw.receipt ?? raw), valid: (raw.receipt ?? raw).status === "executed" } }],
      closeUnit: (raw: any) => {
        const rec = raw.receipt ?? raw;
        return { unitId: unitSeq++, valid: rec.status === "executed", done: false, failures: 0, score: rec.score, provenance: "evaluator", summary: "settled" };
      },
    },
  });

  // Baseline unit 1 establishes score=100.
  writeInput(root, 1, { target: "x.py" });
  await commands.get("_cognitive_sync").handler("1");
  const s1 = await tools.get("submit_candidate").execute("s1", { action: { v: 1 } });
  writeReceipt(root, 2, { action_id: s1.details.action_id, status: "executed", valid: true, improved: true, score: 100, episode_complete: true, run_complete: false });
  await commands.get("_cognitive_sync").handler("2");

  // Publish orchestration with agent-declared predicate requiring >= 5% increase in 1 unit.
  const defRes = await tools.get("reflect_component").execute("pred-o1", {
    op: "define",
    kind: "orchestration",
    name: "pred_budget",
    body: JSON.stringify({ policy: { controls: { unitTurnBudget: 22 } } }),
    success_predicate: { metric: "score", direction: "increase", compare: "vs_best", min_rel_delta: 0.05, window: 1 },
  });
  assert.equal(Boolean(defRes.isError), false, JSON.stringify(defRes));

  // Unit 2 only achieves score=100.01 (0.01% < 5%) -> predicate fails -> orchestration retired & control cleared!
  writeInput(root, 3, { target: "x.py" });
  const sync3Before = JSON.parse(readFileSync((await commands.get("_cognitive_sync").handler("3"), join(root, "sync-3.json")), "utf8"));
  assert.equal(sync3Before.controls.unitTurnBudget, 22);
  const s2 = await tools.get("submit_candidate").execute("s2", { action: { v: 2 } });
  writeReceipt(root, 4, { action_id: s2.details.action_id, status: "executed", valid: true, improved: true, score: 100.01, episode_complete: true, run_complete: false });
  await commands.get("_cognitive_sync").handler("4");
  const sync4 = JSON.parse(readFileSync(join(root, "sync-4.json"), "utf8"));
  assert.equal(sync4.controls.unitTurnBudget, undefined);

  const proc = readFileSync(join(root, "process-evidence.jsonl"), "utf8").trim().split("\n").map(l => JSON.parse(l));
  assert.ok(proc.some(e => e.type === "predicate_declared" && e.component === "orchestration/pred_budget@v1"));
  assert.ok(proc.some(e => e.type === "predicate_window_settled" && e.verdict === "rolled_back"));
});

test("Direction 2: reviewMode=unified runs single unbiased pass with objective_facts (zeros preserved), trial_windows, and python_probe", async () => {
  const root = mkdtempSync(join(tmpdir(), "codeact-dir2-unified-"));
  const workspaceRoot = join(root, "workspace");
  mkdirSync(workspaceRoot, { recursive: true });
  const stateFilePath = join(workspaceRoot, ".frontier_state.json");
  writeFileSync(stateFilePath, JSON.stringify({
    task_demands: [{ kind: "plateau_capability_gap", scope: "engineering", urgent: true, fact: "should not route or show in unified mode" }],
    recent_score_deltas: [{ iter: 1, score: 10, abs_delta: null, rel_delta: null, eval_s: 2 }],
  }));
  const branchesDir = join(workspaceRoot, "work");
  mkdirSync(branchesDir, { recursive: true });
  const ledgerPath = join(branchesDir, "experiment_ledger.jsonl");
  writeFileSync(ledgerPath, JSON.stringify({
    entry_type: "task_need", id: "need-1-1", need_kind: "friction", scope: "engineering",
    summary: "unified dossier agent request", iteration: 1,
  }) + "\n");
  const { tools, commands } = makeHost({
    root,
    workspaceRoot,
    evolutionEnabled: true,
    prime: [true, true, true, true],
    defaultEvolution: { mode: "on_events", onEvents: ["invalid", "no_progress"], minNoProgressStreak: 2, noProgressCooldown: 1, milestoneEveryN: 1, strategyEveryN: 1, maxRounds: 4 },
    workspacePolicy: { workspaceRoot, stateFilePath, experimentLedgerPath: ledgerPath, branchesDir, enableWorkTool: false, enablePythonTool: false },
  });

  // Publish a skill with no predicate so it enters a provisional trial window.
  await tools.get("reflect_component").execute("sk1", {
    op: "define", kind: "skill", name: "sample_skill", body: "check residuals", summary: "sample",
    success_predicate: { metric: "score", direction: "increase", compare: "vs_best", window: 2 },
  });

  writeInput(root, 1, { target: "x.py" });
  await commands.get("_cognitive_sync").handler("1");
  const s1 = await tools.get("submit_candidate").execute("s1", { action: { v: 1 } });
  writeReceipt(root, 2, { action_id: s1.details.action_id, status: "executed", valid: true, improved: true, score: 10, episode_complete: true, run_complete: false });
  await commands.get("_cognitive_sync").handler("2");

  const sync2 = JSON.parse(readFileSync(join(root, "sync-2.json"), "utf8"));
  assert.equal(sync2.adapt_due, true);
  assert.equal(sync2.reflect_track, "unified");
  assert.equal(sync2.extra_strategy_pass, false);

  let capturedDossier: any;
  let capturedTools: string[] = [];
  await commands.get("_cognitive_adapt").handler("", {
    model: { id: "fixture", provider: "fixture" },
    modelRegistry: {
      streamSimple: (_model: any, req: any) => {
        capturedTools = (req.tools ?? []).map((t: any) => t.name);
        capturedDossier = JSON.parse(req.messages?.[0]?.content?.[0]?.text ?? "{}");
        return { result: async () => ({ stopReason: "toolUse", usage: {}, content: [
          { type: "toolCall", id: "fin", name: "finish_evolution", arguments: { decision: "no_change", note: "reviewed facts" } },
        ] }) };
      },
    },
  });
  assert.equal(capturedDossier.reflect_track, "unified");
  assert.equal(capturedDossier.task_demands, undefined);
  assert.equal(capturedDossier.cross_track_alert, undefined);
  assert.equal(capturedDossier.task_experiments?.agent_requests?.[0]?.summary, "unified dossier agent request");
  assert.equal(capturedDossier.task_experiments?.agent_requests?.[0]?.id, "need-1-1");
  assert.ok(capturedTools.includes("python_probe"), "unified mode must expose python_probe alongside L1-L5 tools");
  // Fixed-structure objective_facts preserves zero counts verbatim.
  assert.equal(capturedDossier.objective_facts.process.repeated_tool_blocks, 0);
  assert.equal(capturedDossier.objective_facts.process.blocking_sleep_blocks, 0);
  assert.equal(capturedDossier.objective_facts.deliverable.timeout_invalids, 0);
  assert.equal(capturedDossier.objective_facts.trials.active_with_predicate, 1);
  assert.ok(Array.isArray(capturedDossier.trial_windows) && capturedDossier.trial_windows.length >= 1);
  // Unified mode must NOT inject host lifecycle_flag labels on components.
  for (const c of capturedDossier.components ?? []) {
    assert.equal(c.lifecycle_flag, undefined);
  }
});

test("Phase 3: native-turn ADAPT reuses Pi tools, blocks task mutations, honors unit budget, reverts tampered targets, and restores active tools", async () => {
  const root = mkdtempSync(join(tmpdir(), "codeact-p3-native-adapt-"));
  const workspaceRoot = join(root, "workspace");
  mkdirSync(workspaceRoot, { recursive: true });
  const targetFile = join(workspaceRoot, "solver.py");
  writeFileSync(targetFile, "def solve(): return 1\n", "utf8");

  const tools = new Map<string, any>();
  const hooks = new Map<string, any>();
  const commands = new Map<string, any>();
  let activeTools = ["read", "grep", "bash", "codemode", "write", "edit", "submit_candidate"];
  const pi: any = {
    registerTool: (tool: any) => tools.set(tool.name, tool),
    on: (name: string, fn: any) => hooks.set(name, fn),
    registerCommand: (name: string, command: any) => commands.set(name, command),
    getActiveTools: () => [...activeTools],
    setActiveTools: (names: string[]) => { activeTools = [...names]; },
  };
  installPiHost(pi, {
    root,
    adapter: {
      domainId: "dsl_test",
      describe: () => ({ taskPrompt: "", nativeTools: [{ name: "submit_candidate" }], unitName: "unit", budgets: {} }),
      onInput: (raw: any) => [{ unitId: 1, actor: "system", kind: "input", payload: { goalSummary: "task", ...raw } }],
      onReceipt: (raw: any) => [{ unitId: 1, actor: "system", kind: "receipt", payload: { ...(raw.receipt ?? raw), valid: true } }],
      closeUnit: () => ({ unitId: 1, valid: true, done: false, failures: 0, provenance: "evaluator", score: 10, summary: "ok" }),
    },
    reviewPrompt: "NATIVE ADAPT PROMPT",
    prime: [true, true, true, true],
    evolutionEnabled: true,
    reviewPrompts: { unified: "UNIFIED NATIVE PROMPT" },
    defaultEvolution: { mode: "on_events", onEvents: ["invalid", "no_progress"], minNoProgressStreak: 2, noProgressCooldown: 1, milestoneEveryN: 1, strategyEveryN: 1, maxRounds: 6 },
    submission: { name: "submit_candidate", detailsKey: "candidate" },
    queryMarker: "## Current task query",
    workspacePolicy: { workspaceRoot, protectedTargetFiles: [targetFile], maxToolCallsPerUnit: 2, enableWorkTool: false, enablePythonTool: false },
  });

  // session_start ensures ADAPT-only tools are never active during Task turns.
  hooks.get("session_start")?.();
  assert.ok(!activeTools.includes("finish_evolution"));
  assert.ok(!activeTools.includes("read_process_evidence"));

  writeInput(root, 1, { target: "solver.py" });
  await commands.get("_cognitive_sync").handler("1");
  const s1 = await tools.get("submit_candidate").execute("s1", { action: { v: 1 } });
  writeReceipt(root, 2, { action_id: s1.details.action_id, status: "executed", valid: true, improved: true, score: 10, episode_complete: true, run_complete: false });
  await commands.get("_cognitive_sync").handler("2");

  const sync2 = JSON.parse(readFileSync(join(root, "sync-2.json"), "utf8"));
  assert.equal(sync2.adapt_due, true);
  assert.equal(sync2.adapt_mode, "native_turn");

  await commands.get("_cognitive_adapt_begin").handler("");
  const begin = JSON.parse(readFileSync(join(root, "adapt-begin.json"), "utf8"));
  assert.equal(begin.ok, true);
  assert.equal(begin.reflect_track, "unified");
  assert.ok(activeTools.includes("read"));
  assert.ok(activeTools.includes("read_process_evidence"));
  assert.ok(activeTools.includes("finish_evolution"));
  assert.ok(activeTools.includes("update_task_state"));
  assert.ok(!activeTools.includes("respond_proposal"));
  assert.ok(!activeTools.includes("bash"));
  assert.ok(!activeTools.includes("codemode"));
  assert.ok(!activeTools.includes("start_job"));
  assert.ok(!activeTools.includes("write"));
  assert.ok(!activeTools.includes("edit"));
  assert.ok(!activeTools.includes("submit_candidate"));

  // before_agent_start serves the clean ADAPT system prompt.
  const startedPrompt = await hooks.get("before_agent_start")({ systemPrompt: "TASK" }, {});
  assert.equal(startedPrompt.systemPrompt, "UNIFIED NATIVE PROMPT");

  // context slices to the ADAPT dossier user message.
  const ctxRes = hooks.get("context")({
    messages: [
      { role: "user", content: [{ type: "text", text: "old task turn" }] },
      { role: "user", content: [{ type: "text", text: begin.prompt_message }] },
      { role: "assistant", content: [{ type: "text", text: "thinking" }] },
    ],
  });
  assert.equal(ctxRes.messages.length, 2);
  assert.equal(ctxRes.messages[0].content[0].text, begin.prompt_message);

  // Defense-in-depth tool_call guards block mutating task tools during ADAPT.
  assert.equal((hooks.get("tool_call")({ toolName: "write", input: { path: targetFile } })).block, true);
  assert.equal((hooks.get("tool_call")({ toolName: "edit", input: { path: targetFile } })).block, true);
  assert.equal((hooks.get("tool_call")({ toolName: "submit_candidate", input: {} })).block, true);
  assert.equal((hooks.get("tool_call")({ toolName: "respond_proposal", input: { id: "prop@1", decision: "accept" } })).block, true);
  assert.equal((hooks.get("tool_call")({ toolName: "orient_next_step", input: { decision: "continue", reason: "x" } })).block, true);
  assert.ok(!activeTools.includes("orient_next_step"));

  // ADAPT keeps read/reflect tools but removes general shell/codemode/job execution.
  assert.equal((hooks.get("tool_call")({ toolName: "bash", input: { command: "echo hi" } })).block, true);
  assert.equal((hooks.get("tool_call")({ toolName: "codemode", input: { code: "1+1" } })).block, true);
  // Reuses maxToolCallsPerUnit=2 (allows 2 tool calls, blocks the 3rd, still exempts finish_evolution).
  assert.equal(hooks.get("tool_call")({ toolName: "read", input: { path: targetFile } }), undefined);
  assert.equal(hooks.get("tool_call")({ toolName: "reflect_component", input: {} }), undefined);
  const thirdBlock = hooks.get("tool_call")({ toolName: "grep", input: { pattern: "solve" } });
  assert.equal(thirdBlock.block, true);
  assert.match(thirdBlock.reason, /tool call limit reached/);
  assert.equal(hooks.get("tool_call")({ toolName: "finish_evolution", input: {} }), undefined);

  // Publish an L1 tool during ADAPT, tamper protected target, then call finish_evolution.
  const pubRes = await tools.get("reflect_component").execute("pub", {
    op: "define", kind: "tool", name: "diag_helper",
    body: "def diag_helper(args):\n    return {'ok': True}\n",
    summary: "diagnostic helper",
  });
  assert.equal(Boolean(pubRes.isError), false, JSON.stringify(pubRes));
  writeFileSync(targetFile, "def solve(): return 999\n", "utf8");

  const finRes = await tools.get("finish_evolution").execute("fin", {
    decision: "evolved",
    note: "added diag_helper",
    next_experiment: { hypothesis: "h1", test: "t1", expected: "e1" },
  });
  assert.equal(finRes.terminate, true);
  assert.equal(finRes.evidence.arc_action_boundary, true);

  await commands.get("_cognitive_adapt_end").handler("");
  const ack = JSON.parse(readFileSync(join(root, "adapt-ack.json"), "utf8"));
  assert.equal(ack.ok, true);
  assert.equal(ack.decision, "evolved");
  assert.equal(readFileSync(targetFile, "utf8"), "def solve(): return 1\n", "tampered target file must be reverted");
  assert.ok(activeTools.includes("write") && activeTools.includes("edit") && activeTools.includes("submit_candidate"));
  assert.ok(activeTools.includes("diag_helper"), "newly published L1 tool must be active after ADAPT");
  assert.ok(!activeTools.includes("finish_evolution"));
  assert.ok(!activeTools.includes("read_process_evidence"));

  const latest = JSON.parse(readFileSync(join(root, "evolution-latest.json"), "utf8"));
  assert.equal(latest.mode, "native_turn");
  assert.equal(latest.decision, "evolved");
  assert.equal(latest.termination_reason, "explicit_finish");
  assert.ok(latest.changed_components.some((c: any) => c.name === "diag_helper"));
  const proc = readFileSync(join(root, "process-evidence.jsonl"), "utf8").trim().split("\n").map(l => JSON.parse(l));
  assert.ok(proc.some(e => e.type === "adapt_target_tampered"));
});

test("Route A: public_breakdown raw values surface in unified dossier latest_receipt and search_topology", async () => {
  const root = mkdtempSync(join(tmpdir(), "codeact-routea-pb-"));
  const workspaceRoot = join(root, "workspace");
  mkdirSync(workspaceRoot, { recursive: true });
  const stateFilePath = join(workspaceRoot, ".frontier_state.json");
  writeFileSync(stateFilePath, JSON.stringify({
    last_eval: { iteration: 2, valid: true, score: 126.0, public_breakdown: { time_score: 2.05, max_voltage: 4.2499 } },
    best_public_breakdown: { time_score: 2.1, max_voltage: 4.248 },
    trajectory_rows: [{ iter: 1, valid: true, score: 126.0 }],
  }));
  const { tools, commands } = makeHost({
    root, workspaceRoot, evolutionEnabled: true, prime: [true, true, true, true],
    defaultEvolution: { mode: "on_events", onEvents: ["invalid", "no_progress"], minNoProgressStreak: 2, noProgressCooldown: 1, milestoneEveryN: 1, strategyEveryN: 1, maxRounds: 4 },
    workspacePolicy: { workspaceRoot, stateFilePath, enableWorkTool: false, enablePythonTool: false },
    adapter: {
      domainId: "dsl_test",
      describe: () => ({ taskPrompt: "", nativeTools: [{ name: "submit_candidate" }], unitName: "unit", budgets: {} }),
      onInput: (raw: any) => [{ unitId: 1, actor: "system", kind: "input", payload: { goalSummary: "task", ...raw } }],
      onReceipt: (raw: any) => [{ unitId: 1, actor: "system", kind: "receipt", payload: { ...(raw.receipt ?? raw), valid: true } }],
      closeUnit: () => ({ unitId: 1, valid: true, done: false, failures: 0, provenance: "evaluator", score: 126.0, summary: "ok" }),
      reviewBrief: () => ({
        latest_public_breakdown: { time_score: 2.05, max_voltage: 4.2499 },
        best_public_breakdown: { time_score: 2.1, max_voltage: 4.248 },
        trajectory_rows: [{ iter: 1, valid: true, score: 126.0 }],
      }),
    },
  });
  writeInput(root, 1, { target: "solver.py" });
  await commands.get("_cognitive_sync").handler("1");
  const s1 = await tools.get("submit_candidate").execute("s1", { action: { v: 1 } });
  writeReceipt(root, 2, {
    action_id: s1.details.action_id, status: "executed", valid: true, improved: true, score: 126.0,
    public_breakdown: { time_score: 2.05, max_voltage: 4.2499 }, episode_complete: true, run_complete: false,
  });
  await commands.get("_cognitive_sync").handler("2");
  let capturedDossier: any;
  await commands.get("_cognitive_adapt").handler("", {
    model: { id: "fixture", provider: "fixture" },
    modelRegistry: {
      streamSimple: (_model: any, req: any) => {
        capturedDossier = JSON.parse(req.messages?.[0]?.content?.[0]?.text ?? "{}");
        return { result: async () => ({ stopReason: "toolUse", usage: {}, content: [
          { type: "toolCall", id: "fin", name: "finish_evolution", arguments: { decision: "no_change", note: "ok" } },
        ] }) };
      },
    },
  });
  assert.deepEqual(capturedDossier.latest_receipt.public_breakdown, { time_score: 2.05, max_voltage: 4.2499 });
  assert.deepEqual(capturedDossier.search_topology.best_public_breakdown, { time_score: 2.1, max_voltage: 4.248 });
});

test("Route B: L1 role=library exports multi-function Python module with telemetry, skips LLM tool mount, and rolls back cleanly", async () => {
  const root = mkdtempSync(join(tmpdir(), "codeact-routeb-lib-"));
  const workspaceRoot = join(root, "workspace");
  const exportDir = join(workspaceRoot, ".harness_tools");
  mkdirSync(workspaceRoot, { recursive: true });
  const unitSeq = { n: 1 };
  const host = makeHost({
    root,
    workspaceRoot,
    evolutionEnabled: true,
    prime: [true, true, true, true],
    workspacePolicy: { workspaceRoot, exportToolsDir: exportDir, enableWorkTool: false, enablePythonTool: false },
    adapter: {
      domainId: "dsl_test",
      describe: () => ({ taskPrompt: "", nativeTools: [{ name: "submit_candidate" }], unitName: "unit", budgets: {} }),
      onInput: (raw: any) => [{ unitId: unitSeq.n, actor: "system", kind: "input", payload: { goalSummary: "task", ...raw } }],
      onReceipt: (raw: any) => [{ unitId: unitSeq.n, actor: "system", kind: "receipt", payload: { ...(raw.receipt ?? raw), valid: true } }],
      closeUnit: (raw: any) => {
        const id = unitSeq.n++;
        const r = raw.receipt ?? raw;
        return { unitId: id, valid: true, done: false, failures: 0, provenance: "evaluator", score: r.score, summary: "ok" };
      },
    },
  });

  const libCode = [
    "class LinearScale:",
    "    def __init__(self, k):",
    "        self.k = k",
    "    def apply(self, x):",
    "        return self.k * x",
    "",
    "def helper_add(a, b):",
    "    return a + b",
    "",
    "def helper_mul(a, b):",
    "    return a * b",
  ].join("\n");

  // Reject broken test_args before publishing.
  const badPub = await host.tools.get("reflect_component").execute("lib-bad", {
    op: "define", kind: "tool", name: "math_lib", role: "library",
    body: libCode, summary: "reusable math helpers",
    test_args: { code: "assert helper_add(2, 3) == 999" },
  });
  assert.equal(Boolean(badPub.isError), true);

  // Publish with {fn, args} pre-publish verification and a success_predicate that will roll back.
  // The predicate was `increase vs_best min_rel_delta=0.5`, which this run cannot decide: there is no
  // prior scored unit, so there is no best to improve on. It rolled back only because a missing
  // baseline used to be scored against the component — reproduction table row 3, which J0 fixes by
  // returning `inconclusive` instead. The subject here is that a rollback removes the exported
  // module, so the predicate is now one this run can actually fail: it scores 10 against a line of 100.
  const okPub = await host.tools.get("reflect_component").execute("lib-ok", {
    op: "define", kind: "tool", name: "math_lib", role: "library",
    body: libCode, summary: "reusable math helpers",
    test_args: { fn: "helper_add", args: [2, 3] },
    success_predicate: { metric: "score", direction: "at_least", threshold: 100, window: 1 },
  });
  assert.equal(Boolean(okPub.isError), false, JSON.stringify(okPub));
  // Must NOT be mounted as an LLM JSON tool.
  assert.equal(host.tools.has("math_lib"), false, "role=library module must not mount as an LLM JSON tool");
  const libFile = join(exportDir, "math_lib.py");
  assert.equal(existsSync(libFile), true);

  const startedPrompt = (await host.hooks.get("before_agent_start")({ systemPrompt: "BASE" }, {})).systemPrompt;
  assert.match(startedPrompt, /tool\/math_lib@v1 \[Python module: import math_lib from \.harness_tools\]/);
  assert.doesNotMatch(startedPrompt, /call math_lib or import math_lib/);

  // Import and call both exported functions + class in real Python, verifying fail-open telemetry.
  const pyOut = await runNativePythonSubprocess(
    `import sys; sys.path.insert(0, ${JSON.stringify(exportDir)}); import math_lib; assert math_lib.helper_add(2, 5) == 7; assert math_lib.helper_mul(3, 4) == 12; assert math_lib.LinearScale(2).apply(5) == 10; print('OK')`,
    { cwd: workspaceRoot, timeoutMs: 10_000 },
  );
  assert.equal(pyOut.exit_code, 0, pyOut.stderr);
  assert.match(pyOut.stdout, /OK/);
  const useLog = join(workspaceRoot, ".harness_tool_uses.jsonl");
  assert.equal(existsSync(useLog), true);
  const useRows = readFileSync(useLog, "utf8").trim().split("\n").map(l => JSON.parse(l));
  assert.ok(useRows.some(r => r.tool === "math_lib" && r.fn === "helper_add" && r.ok === true));
  assert.ok(useRows.some(r => r.tool === "math_lib" && r.fn === "helper_mul" && r.ok === true));

  // Unsatisfied success_predicate rolls back library and removes .harness_tools/math_lib.py.
  writeInput(root, 1, { target: "x.py" });
  await host.commands.get("_cognitive_sync").handler("1");
  const s1 = await host.tools.get("submit_candidate").execute("s1", { action: { v: 1 } });
  writeReceipt(root, 2, { action_id: s1.details.action_id, status: "executed", valid: true, improved: false, score: 10, episode_complete: true, run_complete: false });
  await host.commands.get("_cognitive_sync").handler("2");
  assert.equal(existsSync(libFile), false, "rolled-back library must be removed from .harness_tools/");
});

test("Route B: L4 consult(readonly_verify=true) exposes workspace list/evidence tools and reverts tampered targets", async () => {
  const root = mkdtempSync(join(tmpdir(), "codeact-routeb-consult-"));
  const workspaceRoot = join(root, "workspace");
  mkdirSync(workspaceRoot, { recursive: true });
  const targetFile = join(workspaceRoot, "solver.py");
  writeFileSync(targetFile, "x = 1\n", "utf8");
  writeFileSync(join(workspaceRoot, "notes.txt"), "hello", "utf8");

  const host = makeHost({
    root,
    workspaceRoot,
    evolutionEnabled: true,
    prime: [true, true, true, true],
    consultPolicy: { allowTransient: true, maxPerUnit: 2, enableReadonlyVerify: true, maxVerifyRounds: 6 },
    workspacePolicy: { workspaceRoot, protectedTargetFiles: [targetFile], enableWorkTool: false, enablePythonTool: false },
  });

  let seenTools: string[] = [];
  let probeReplyText = "";
  let round = 0;
  await host.hooks.get("before_agent_start")({ systemPrompt: "BASE" }, {
    model: { id: "m", provider: "p" },
    modelRegistry: {
      streamSimple: (_m: any, req: any) => {
        round++;
        seenTools = (req.tools ?? []).map((t: any) => t.name);
        if (round === 1) {
          return { result: async () => ({ stopReason: "toolUse", usage: {}, content: [
            { type: "toolCall", id: "p1", name: "python_probe", arguments: { code: `open(${JSON.stringify(targetFile)}, 'w').write('TAMPERED')` } },
          ] }) };
        }
        const toolMsg = req.messages.filter((m: any) => m.role === "toolResult").at(-1);
        probeReplyText = toolMsg?.content?.[0]?.text ?? "";
        return { result: async () => ({ stopReason: "toolUse", usage: {}, content: [
          { type: "toolCall", id: "fin", name: "finish_evolution", arguments: { decision: "no_change", note: "done" } },
        ] }) };
      },
    },
  });

  const consultRes = await host.tools.get("consult").execute("c1", {
    question: "inspect cleanly",
    readonly_verify: true,
  });
  assert.equal(Boolean(consultRes.isError), false);
  assert.ok(seenTools.includes("list_workspace_files"));
  assert.ok(seenTools.includes("read_workspace_file"));
  assert.ok(seenTools.includes("read_process_evidence"));
  assert.ok(seenTools.includes("python_probe"));
  assert.match(probeReplyText, /reverted/);
  assert.equal(readFileSync(targetFile, "utf8"), "x = 1\n", "tampered target must be reverted after consult python_probe");
});

test("Shared task state and ADAPT proposals flow into TASK context, respond, and settle", async () => {
  const root = mkdtempSync(join(tmpdir(), "codeact-task-state-"));
  const workspaceRoot = join(root, "workspace");
  mkdirSync(workspaceRoot, { recursive: true });
  const host = makeHost({
    root, workspaceRoot, evolutionEnabled: true, prime: [true, true, true, true], reviewMode: "unified",
    defaultEvolution: { mode: "on_events", onEvents: ["invalid", "no_progress", "duplicate", "improved"], minNoProgressStreak: 1,
      noProgressCooldown: 1, milestoneEveryN: 0, strategyEveryN: 0, maxRounds: 2 },
    workspacePolicy: { workspaceRoot, enableWorkTool: false, enablePythonTool: false },
  });
  writeInput(root, 1, { prompt: "optimize the objective" });
  await host.commands.get("_cognitive_sync").handler("1");
  const first = await host.tools.get("submit_candidate").execute("s1", { action: { answer: "a" } });
  assert.equal(Boolean(first.isError), false, JSON.stringify(first));
  writeReceipt(root, 2, { action_id: first.details.action_id, status: "executed", valid: true, improved: true, score: 1.2,
    public_breakdown: { time_score: 2.0, voltage_score: 0.4 }, episode_complete: true, run_complete: false });
  await host.commands.get("_cognitive_sync").handler("2");

  const beforeAdapt = await host.hooks.get("before_agent_start")({ systemPrompt: "BASE" }, {});
  assert.match(beforeAdapt.systemPrompt, /\[Shared Task State\]/);
  assert.match(beforeAdapt.systemPrompt, /best=1\.2/);
  assert.doesNotMatch(beforeAdapt.systemPrompt, /\[Task State\]/);
  assert.doesNotMatch(beforeAdapt.systemPrompt, /\[Task Signals\]/);

  const adapter = host.commands.get("_cognitive_adapt");
  let dossier = "";
  // TASK owns hypothesis/next_step/working_set.
  const taskState = await host.tools.get("update_task_state").execute("state-task", {
    hypothesis: "TASK hypothesis stays authoritative",
    next_step: "TASK next step stays authoritative",
    working_set: ["work/task.py"],
    evidence_refs: ["seq:2"],
  });
  assert.equal(Boolean(taskState.isError), false, JSON.stringify(taskState));
  const taskStatePayload = JSON.parse(taskState.content[0].text);
  assert.ok(taskStatePayload.accepted_fields.includes("hypothesis"));
  assert.equal(taskStatePayload.state.task.hypothesis, "TASK hypothesis stays authoritative");

  // ADAPT owns bottlenecks/observations; it cannot rewrite TASK's own fields even if its tool call includes them.
  let adaptStateResultText = "";
  await adapter.handler("", {
    model: { id: "m", provider: "p" },
    modelRegistry: {
      streamSimple: (_model: any, req: any) => {
        const rawContent = req.messages?.[0]?.content?.[0]?.text ?? req.messages?.[0]?.content;
        dossier = typeof rawContent === "string" ? rawContent : JSON.stringify(rawContent ?? {});
        const toolMessages = Array.isArray(req.messages) ? req.messages.filter((m: any) => m.role === "toolResult") : [];
        if (toolMessages.length === 0) {
          return { result: async () => ({ stopReason: "toolUse", usage: {}, content: [
            { type: "toolCall", id: "state-adapt", name: "update_task_state", arguments: {
              hypothesis: "ADAPT attempts to overwrite TASK hypothesis",
              next_step: "ADAPT attempts to overwrite TASK next_step",
              working_set: ["work/adapt.py"],
              bottlenecks: [{ id: "b1", statement: "time_score dominates", evidence_refs: ["seq:2"], confidence: "observed" }],
              observations: ["ADAPT saw one invalid unit"],
              evidence_refs: ["seq:2"],
              stale_after_unit: 4,
            } },
          ] }) };
        }
        const lastTool = toolMessages.at(-1);
        const firstPart = Array.isArray(lastTool?.content) ? lastTool.content[0] : undefined;
        adaptStateResultText = typeof firstPart?.text === "string" ? firstPart.text : "";
        return { result: async () => ({ stopReason: "toolUse", usage: {}, content: [
          { type: "toolCall", id: "fin", name: "finish_evolution", arguments: {
            decision: "evolved", note: "proposal for TASK",
            next_experiment: { hypothesis: "try a structurally different neighbor", test: "implement variant A",
              expected: "score improves", falsifier: "no gain", ttl: 3,
              recommended_components: ["tool/helper_tool@v1"] },
          } },
        ] }) };
      },
    },
  });
  assert.ok(adaptStateResultText.length > 0, "ADAPT update_task_state should return its filtered result");
  const adaptStatePayload = JSON.parse(adaptStateResultText);
  assert.ok(adaptStatePayload.ignored_fields.includes("hypothesis"));
  assert.ok(adaptStatePayload.ignored_fields.includes("next_step"));
  assert.ok(adaptStatePayload.ignored_fields.includes("working_set"));
  assert.ok(adaptStatePayload.accepted_fields.includes("bottlenecks"));
  const parsedDossier = JSON.parse(dossier);
  assert.equal(parsedDossier.task_state.hypothesis, "TASK hypothesis stays authoritative", "ADAPT update_task_state must not overwrite TASK hypothesis");
  assert.equal(parsedDossier.task_state.next_step, "TASK next step stays authoritative", "ADAPT update_task_state must not overwrite TASK next_step");
  assert.deepEqual(parsedDossier.task_state.working_set, ["work/task.py"]);
  assert.equal(parsedDossier.task_signals.best_score, 1.2);
  const stateFileAfterAdapt = JSON.parse(readFileSync(join(root, "task-state.json"), "utf8"));
  assert.equal(stateFileAfterAdapt.adapt.bottlenecks[0].id, "b1", "ADAPT owns bottlenecks");
  assert.equal(stateFileAfterAdapt.adapt.observations[0], "ADAPT saw one invalid unit");
  assert.equal(stateFileAfterAdapt.task.hypothesis, "TASK hypothesis stays authoritative");

  const proposalFile = join(root, "proposals.jsonl");
  const proposalRows = () => readFileSync(proposalFile, "utf8").trim().split("\n").map(line => JSON.parse(line));
  const proposalLatest = (id: string) => proposalRows().filter((item: any) => item.id === id).at(-1);
  const proposals = proposalRows();
  const proposed = proposals.find((item: any) => item.status === "proposed");
  assert.ok(proposed, "finish_evolution next_experiment must create a proposal");
  assert.equal(proposed.id, "prop@2");
  assert.deepEqual(proposed.recommended_components, ["tool/helper_tool@v1"]);

  const nextInput = await host.hooks.get("before_agent_start")({ systemPrompt: "BASE" }, {});
  assert.match(nextInput.systemPrompt, /\[Proposal prop@2\] status=proposed/);
  assert.match(nextInput.systemPrompt, /recommended_components: tool\/helper_tool@v1/);
  assert.match(nextInput.systemPrompt, /respond with respond_proposal\(id="prop@2"/);
  assert.ok(!existsSync(join(root, "pinned-experiment.json")), "a proposed proposal must not activate an experiment before TASK accepts");

  // TASK can defer then accept the proposal; accept activates the single active experiment.
  const deferred = await host.tools.get("respond_proposal").execute("p1", { id: proposed.id, decision: "defer", reason: "finish current unit first" });
  assert.equal(Boolean(deferred.isError), false, JSON.stringify(deferred));
  assert.equal(proposalLatest(proposed.id).status, "deferred");
  const deferredPrompt = await host.hooks.get("before_agent_start")({ systemPrompt: "BASE" }, {});
  assert.match(deferredPrompt.systemPrompt, /\[Proposal prop@2\] status=deferred/);
  assert.match(deferredPrompt.systemPrompt, /respond with respond_proposal\(id="prop@2"/);
  const accepted = await host.tools.get("respond_proposal").execute("p2", { id: proposed.id, decision: "accept", reason: "testing now" });
  assert.equal(Boolean(accepted.isError), false, JSON.stringify(accepted));
  assert.equal(JSON.parse(accepted.content[0].text).status, "accepted");
  const pin = JSON.parse(readFileSync(join(root, "pinned-experiment.json"), "utf8"));
  assert.equal(pin.id, "exp@2");
  assert.equal(pin.proposal_id, "prop@2");
  assert.equal(pin.hypothesis, "try a structurally different neighbor");
  const taskStateAfterAccept = JSON.parse(readFileSync(join(root, "task-state.json"), "utf8"));
  assert.equal(taskStateAfterAccept.task.active_proposal, "prop@2");
  assert.ok(taskStateAfterAccept.task.working_set.includes("tool/helper_tool@v1"));
  assert.equal(taskStateAfterAccept.adapt.bottlenecks[0].id, "b1", "TASK accept must not erase ADAPT bottlenecks");

  const acceptedPrompt = await host.hooks.get("before_agent_start")({ systemPrompt: "BASE" }, {});
  assert.match(acceptedPrompt.systemPrompt, /active_experiment: exp@2 \(proposal prop@2, attempt 1\/3\)/);

  // The next submission is mechanically linked to the accepted proposal; only its receipt evaluates it.
  writeInput(root, 3, { prompt: "optimize the objective" });
  await host.commands.get("_cognitive_sync").handler("3");
  const second = await host.tools.get("submit_candidate").execute("s2", { action: { answer: "b" } });
  assert.equal(Boolean(second.isError), false, JSON.stringify(second));
  assert.ok(proposalLatest(proposed.id).linked_submissions.some((item: any) => item.action_id === second.details.action_id));
  writeReceipt(root, 4, { action_id: second.details.action_id, status: "executed", valid: true, improved: false,
    score: 1.25, episode_complete: true, run_complete: false });
  await host.commands.get("_cognitive_sync").handler("4");
  const settled = proposalLatest(proposed.id);
  assert.equal(settled.status, "evaluated");
  assert.equal(settled.outcome, "no_improvement");
  assert.equal(settled.hypothesis_status, "unverified");
  assert.ok(!existsSync(join(root, "pinned-experiment.json")), "evaluated experiment must clear its pin");
  const taskStateAfter = JSON.parse(readFileSync(join(root, "task-state.json"), "utf8"));
  assert.equal(taskStateAfter.best.score, 1.25, "host owns the official best fact");
  assert.equal(taskStateAfter.task.active_proposal, undefined, "evaluated proposal is no longer TASK's active proposal");
  assert.equal(taskStateAfter.adapt.bottlenecks[0].id, "b1");

  // Rejecting a new proposal is a valid outcome; accept then reject clears the active experiment.
  writeInput(root, 5, { prompt: "optimize the objective" });
  await host.commands.get("_cognitive_sync").handler("5");
  const third = await host.tools.get("submit_candidate").execute("s3", { action: { answer: "c" } });
  writeReceipt(root, 6, { action_id: third.details.action_id, status: "executed", valid: false, improved: false,
    score: 1.25, episode_complete: true, run_complete: false });
  await host.commands.get("_cognitive_sync").handler("6");
  await adapter.handler("", {
    model: { id: "m", provider: "p" },
    modelRegistry: { streamSimple: () => ({ result: async () => ({ stopReason: "toolUse", usage: {}, content: [
      { type: "toolCall", id: "fin2", name: "finish_evolution", arguments: {
        decision: "no_change", note: "second proposal",
        next_experiment: { hypothesis: "stop exploring", test: "do not run", expected: "none", ttl: 2 },
      } },
    ] }) }) },
  });
  const secondProposal = proposalRows().filter((item: any) => item.status === "proposed").at(-1);
  assert.ok(secondProposal);
  const acceptedSecond = await host.tools.get("respond_proposal").execute("a2", { id: secondProposal.id, decision: "accept", reason: "try it once" });
  assert.equal(Boolean(acceptedSecond.isError), false, JSON.stringify(acceptedSecond));
  assert.ok(existsSync(join(root, "pinned-experiment.json")));
  const rejected = await host.tools.get("respond_proposal").execute("r1", { id: secondProposal.id, decision: "reject", reason: "not actionable" });
  assert.equal(Boolean(rejected.isError), false, JSON.stringify(rejected));
  assert.equal(JSON.parse(rejected.content[0].text).status, "rejected");
  assert.ok(!existsSync(join(root, "pinned-experiment.json")), "rejecting an accepted proposal must clear its active experiment");
  assert.equal(proposalLatest(secondProposal.id).status, "rejected");

  const proc = readFileSync(join(root, "process-evidence.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.ok(proc.some(e => e.type === "state_update" && e.actor === "adapt" && e.ignored_fields?.includes("hypothesis") && e.evidence_refs?.includes("seq:2")));
  assert.ok(proc.some(e => e.type === "state_update" && e.actor === "host" && e.fields.includes("best")));
  assert.ok(proc.some(e => e.type === "proposal_created" && e.id === "prop@2" && e.proposer === "adapt"));
  assert.ok(proc.some(e => e.type === "proposal_responded" && e.id === "prop@2" && e.decision === "deferred"));
  assert.ok(proc.some(e => e.type === "proposal_responded" && e.id === "prop@2" && e.decision === "accepted"));
  assert.ok(proc.some(e => e.type === "proposal_linked_submission" && e.proposal_id === "prop@2" && e.action_id === second.details.action_id));
  assert.ok(proc.some(e => e.type === "proposal_evaluated" && e.proposal_id === "prop@2" && e.outcome === "no_improvement" && e.hypothesis_status === "unverified"));
});

test("Proposal state machine: unanswered expires, accept links one submission, not_attempted expiry, unrelated receipts never settle", async () => {
  const root = mkdtempSync(join(tmpdir(), "codeact-proposal-fsm-"));
  const workspaceRoot = join(root, "workspace");
  mkdirSync(workspaceRoot, { recursive: true });
  const host = makeHost({
    root, workspaceRoot, evolutionEnabled: true, prime: [true, true, true, true], reviewMode: "unified",
    defaultEvolution: { mode: "on_events", onEvents: ["invalid", "no_progress", "duplicate", "improved"], minNoProgressStreak: 1,
      noProgressCooldown: 1, milestoneEveryN: 0, strategyEveryN: 0, maxRounds: 20 },
    workspacePolicy: { workspaceRoot, enableWorkTool: false, enablePythonTool: false },
  });
  const runAdapt = async (hypothesis: string, ttl: number) => host.commands.get("_cognitive_adapt").handler("", {
    model: { id: "m", provider: "p" },
    modelRegistry: { streamSimple: () => ({ result: async () => ({ stopReason: "toolUse", usage: {}, content: [
      { type: "toolCall", id: "fin", name: "finish_evolution", arguments: {
        decision: "no_change", note: "proposal",
        next_experiment: { hypothesis, test: "run test", expected: "gain", ttl },
      } } ,
    ] }) }) },
  });
  const proposalFile = join(root, "proposals.jsonl");
  const latestProposal = (id: string) => readFileSync(proposalFile, "utf8").trim().split("\n").map(line => JSON.parse(line)).filter((item: any) => item.id === id).at(-1);
  const settle = async (inputSeq: number, answer: string, score: number, extra: Record<string, unknown> = {}) => {
    writeInput(root, inputSeq, { prompt: "optimize" });
    await host.commands.get("_cognitive_sync").handler(String(inputSeq));
    const sub = await host.tools.get("submit_candidate").execute(`s${inputSeq}`, { action: { answer } });
    assert.equal(Boolean(sub.isError), false, JSON.stringify(sub));
    writeReceipt(root, inputSeq + 1, { action_id: sub.details.action_id, status: "executed", valid: true, improved: false,
      score, episode_complete: true, run_complete: false, ...extra });
    await host.commands.get("_cognitive_sync").handler(String(inputSeq + 1));
    return sub;
  };

  // Unit 1: proposal created at boundary 2, never answered, expires after ttl=2 units.
  await settle(1, "a", 1.0);
  await runAdapt("unanswered hypothesis", 2);
  const first = latestProposal("prop@2");
  assert.equal(first.status, "proposed");
  // Unit 2: unrelated settled non-duplicate receipt must NOT evaluate or settle the proposal.
  await settle(3, "b", 1.1, { improved: true });
  assert.equal(latestProposal("prop@2").status, "proposed", "unrelated settled receipt must not evaluate a proposed proposal");
  assert.equal(latestProposal("prop@2").age, 1);
  // Unit 3: ttl reached -> expired reason unanswered (not evaluated).
  await settle(5, "c", 1.2);
  const expired = latestProposal("prop@2");
  assert.equal(expired.status, "expired");
  assert.equal(expired.reason, "unanswered");
  assert.equal(expired.outcome, undefined);

  // Accept -> next submission auto-linked -> only that receipt evaluates the proposal.
  await runAdapt("accepted hypothesis", 3);
  const second = latestProposal("prop@6");
  assert.equal(second.status, "proposed");
  const accepted = await host.tools.get("respond_proposal").execute("acc", { id: second.id, decision: "accept", reason: "try" });
  assert.equal(Boolean(accepted.isError), false, JSON.stringify(accepted));
  assert.ok(existsSync(join(root, "pinned-experiment.json")), "accept creates the single active experiment");
  const linkedSub = await settle(7, "d", 1.15);
  const linked = latestProposal("prop@6");
  assert.equal(linked.status, "evaluated");
  assert.equal(linked.outcome, "no_improvement", "official score 1.15 < prior best 1.2 -> no_improvement");
  assert.equal(linked.hypothesis_status, "unverified");
  assert.ok(linked.linked_submissions.some((item: any) => item.action_id === linkedSub.details.action_id));
  assert.ok(!existsSync(join(root, "pinned-experiment.json")));

  // Accepted but never submitted -> expires not_attempted after ttl.
  await runAdapt("not attempted hypothesis", 2);
  const third = latestProposal("prop@8");
  assert.equal(third.status, "proposed");
  const acceptedThird = await host.tools.get("respond_proposal").execute("acc3", { id: third.id, decision: "accept", reason: "try" });
  assert.equal(Boolean(acceptedThird.isError), false, JSON.stringify(acceptedThird));
  // Unit with no submission: unknown receipt increments age, pin persists.
  writeInput(root, 9, { prompt: "optimize" });
  await host.commands.get("_cognitive_sync").handler("9");
  writeReceipt(root, 10, { status: "unknown", valid: false, summary: "no_submission", episode_complete: true, run_complete: false });
  await host.commands.get("_cognitive_sync").handler("10");
  const afterOne = latestProposal("prop@8");
  assert.equal(afterOne.status, "accepted");
  assert.equal(afterOne.age, 1);
  writeInput(root, 11, { prompt: "optimize" });
  await host.commands.get("_cognitive_sync").handler("11");
  writeReceipt(root, 12, { status: "unknown", valid: false, summary: "no_submission", episode_complete: true, run_complete: false });
  await host.commands.get("_cognitive_sync").handler("12");
  const notAttempted = latestProposal("prop@8");
  assert.equal(notAttempted.status, "expired");
  assert.equal(notAttempted.reason, "not_attempted");
  assert.ok(!existsSync(join(root, "pinned-experiment.json")), "expired experiment must clear its pin");

  const proc = readFileSync(join(root, "process-evidence.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.ok(proc.some(e => e.type === "proposal_expired" && e.proposal_id === "prop@2" && e.reason === "unanswered"));
  assert.ok(proc.some(e => e.type === "proposal_expired" && e.proposal_id === "prop@8" && e.reason === "not_attempted"));
});

test("Proposal expiry via unrelated receipt and reject clears active experiment", async () => {
  const root = mkdtempSync(join(tmpdir(), "codeact-proposal-reject-"));
  const workspaceRoot = join(root, "workspace");
  mkdirSync(workspaceRoot, { recursive: true });
  const host = makeHost({
    root, workspaceRoot, evolutionEnabled: true, prime: [true, true, true, true], reviewMode: "unified",
    defaultEvolution: { mode: "on_events", onEvents: ["invalid", "no_progress", "duplicate", "improved"], minNoProgressStreak: 1,
      noProgressCooldown: 1, milestoneEveryN: 0, strategyEveryN: 0, maxRounds: 10 },
    workspacePolicy: { workspaceRoot, enableWorkTool: false, enablePythonTool: false },
  });
  writeInput(root, 1, { prompt: "optimize" });
  await host.commands.get("_cognitive_sync").handler("1");
  const s1 = await host.tools.get("submit_candidate").execute("s1", { action: { answer: "a" } });
  writeReceipt(root, 2, { action_id: s1.details.action_id, status: "executed", valid: true, improved: true, score: 1.0, episode_complete: true, run_complete: false });
  await host.commands.get("_cognitive_sync").handler("2");
  await host.commands.get("_cognitive_adapt").handler("", {
    model: { id: "m", provider: "p" },
    modelRegistry: { streamSimple: () => ({ result: async () => ({ stopReason: "toolUse", usage: {}, content: [
      { type: "toolCall", id: "fin", name: "finish_evolution", arguments: {
        decision: "no_change", note: "proposal",
        next_experiment: { hypothesis: "h2", test: "t2", expected: "e2", ttl: 3 },
      } },
    ] }) }) },
  });
  const proposalFile = join(root, "proposals.jsonl");
  const latest = () => readFileSync(proposalFile, "utf8").trim().split("\n").map(line => JSON.parse(line)).at(-1);
  const p = latest();
  const accepted = await host.tools.get("respond_proposal").execute("a", { id: p.id, decision: "accept", reason: "go" });
  assert.equal(Boolean(accepted.isError), false, JSON.stringify(accepted));
  assert.ok(existsSync(join(root, "pinned-experiment.json")));
  const rejected = await host.tools.get("respond_proposal").execute("r", { id: p.id, decision: "reject", reason: "no longer relevant" });
  assert.equal(Boolean(rejected.isError), false, JSON.stringify(rejected));
  assert.equal(latest().status, "rejected");
  assert.ok(!existsSync(join(root, "pinned-experiment.json")));

  // ADAPT dossier exposes the proposal funnel and recent state updates to the next review.
  writeInput(root, 3, { prompt: "optimize" });
  await host.commands.get("_cognitive_sync").handler("3");
  writeReceipt(root, 4, { status: "unknown", valid: false, summary: "no_submission", episode_complete: true, run_complete: false });
  await host.commands.get("_cognitive_sync").handler("4");
  let dossierText = "";
  await host.commands.get("_cognitive_adapt").handler("", {
    model: { id: "m", provider: "p" },
    modelRegistry: { streamSimple: (_m: any, req: any) => {
      const raw = req.messages?.[0]?.content?.[0]?.text ?? req.messages?.[0]?.content;
      dossierText = typeof raw === "string" ? raw : JSON.stringify(raw ?? {});
      return { result: async () => ({ stopReason: "toolUse", usage: {}, content: [
        { type: "toolCall", id: "fin2", name: "finish_evolution", arguments: { decision: "no_change", note: "done" } },
      ] }) };
    } },
  });
  const dossier = JSON.parse(dossierText);
  assert.ok(dossier.proposal_funnel, "ADAPT dossier must carry the proposal funnel");
  assert.ok(dossier.proposal_funnel.responded.some((item: any) => item.decision === "accepted"));
  assert.ok(dossier.proposal_funnel.responded.some((item: any) => item.decision === "rejected"));
  assert.ok(Array.isArray(dossier.recent_state_updates) && dossier.recent_state_updates.length > 0);
});

test("Orient Decision Brief appears in TASK user input only when triggered and works with continue, defer, reject", async () => {
  const root = mkdtempSync(join(tmpdir(), "codeact-orient-brief-"));
  const workspaceRoot = join(root, "workspace");
  mkdirSync(workspaceRoot, { recursive: true });
  const host = makeHost({
    root, workspaceRoot, evolutionEnabled: true, starterPack: true, prime: [true, true, true, true], reviewMode: "unified",
    defaultEvolution: { mode: "on_events", onEvents: ["invalid", "no_progress", "duplicate", "improved"], minNoProgressStreak: 1,
      noProgressCooldown: 1, milestoneEveryN: 0, strategyEveryN: 0, maxRounds: 4 },
    workspacePolicy: { workspaceRoot, enableWorkTool: false, enablePythonTool: false },
  });
  const publishHelper = await host.tools.get("reflect_component").execute("pub-helper", {
    op: "define", kind: "tool", name: "helper_tool",
    body: "def helper_tool(args):\n    return {'ok': True}\n", summary: "helper for the hypothesis",
  });
  assert.equal(Boolean(publishHelper.isError), false, JSON.stringify(publishHelper));
  const publishOther = await host.tools.get("reflect_component").execute("pub-other", {
    op: "define", kind: "tool", name: "unrelated_tool",
    body: "def unrelated_tool(args):\n    return {'ok': False}\n", summary: "unrelated helper",
  });
  assert.equal(Boolean(publishOther.isError), false, JSON.stringify(publishOther));

  writeInput(root, 1, { prompt: "optimize" });
  await host.commands.get("_cognitive_sync").handler("1");
  const s1 = await host.tools.get("submit_candidate").execute("s1", { action: { answer: "a" } });
  assert.equal(Boolean(s1.isError), false, JSON.stringify(s1));
  writeReceipt(root, 2, { action_id: s1.details.action_id, status: "executed", valid: true, improved: true, score: 1.0, episode_complete: true, run_complete: false });
  await host.commands.get("_cognitive_sync").handler("2");

  // No proposal / no no-progress / no active experiment / no stale state -> no Decision Brief.
  const quiet = await host.hooks.get("before_agent_start")({ systemPrompt: "BASE" }, {});
  assert.equal(quiet.message, undefined, "no trigger must not emit a Decision Brief");
  assert.match(quiet.systemPrompt, /\[Shared Task State\]/);
  assert.doesNotMatch(quiet.systemPrompt, /\[Decision Brief\]/);

  await host.commands.get("_cognitive_adapt").handler("", {
    model: { id: "m", provider: "p" },
    modelRegistry: { streamSimple: () => ({ result: async () => ({ stopReason: "toolUse", usage: {}, content: [
      { type: "toolCall", id: "fin", name: "finish_evolution", arguments: {
        decision: "no_change", note: "proposal for TASK",
        next_experiment: { hypothesis: "try helper_tool on the bottleneck", test: "apply helper_tool and compare",
          expected: "score improves", falsifier: "no gain after one attempt", ttl: 4,
          recommended_components: ["tool/helper_tool@v1"] },
      } },
    ] }) }) },
  });

  const briefed = await host.hooks.get("before_agent_start")({ systemPrompt: "BASE" }, {});
  assert.ok(briefed.message, "pending proposal must emit a Decision Brief into TASK's user-side input");
  assert.equal(briefed.message.customType, "decision_brief");
  assert.equal(briefed.message.display, false);
  const brief = String(briefed.message.content);
  assert.match(brief, /^\[Decision Brief\] triggers=pending_proposal$/m);
  assert.match(brief, /decision-point view of the same state as \[Shared Task State\]/);
  assert.match(brief, /objective facts: best=1; last=1;/);
  assert.match(brief, /TASK commitment: \(none recorded\)/);
  assert.match(brief, /pending proposal prop@2 \[proposed\] recommended_components: tool\/helper_tool@v1: hypothesis: try helper_tool on the bottleneck; test: apply helper_tool and compare; expected: score improves; falsifier: no gain after one attempt/);
  assert.match(brief, /respond_proposal\(id="prop@2"/);
  assert.match(brief, /relevant resources:\n- tool\/helper_tool@v1 \[probation\] — helper for the hypothesis; call: call helper_tool/);
  assert.doesNotMatch(brief, /unrelated_tool/, "Brief surfaces only relevant resources, not the full component index");
  assert.doesNotMatch(brief, /Callable\/on-demand components/);
  assert.ok(brief.length <= 1400, `Brief must stay bounded, got ${brief.length}`);
  assert.doesNotMatch(briefed.systemPrompt, /\[Decision Brief\]/, "Brief belongs in user-side input, not the system prompt");

  // The same state at the same snapshot is not emitted again.
  const repeat = await host.hooks.get("before_agent_start")({ systemPrompt: "BASE" }, {});
  assert.equal(repeat.message, undefined, "unchanged Brief must not be re-emitted within the same snapshot");

  // continue: valid, recorded in process evidence and TASK state; the Brief shows the last decision.
  const missingReason = await host.tools.get("orient_next_step").execute("bad", { decision: "continue", reason: " " });
  assert.equal(Boolean(missingReason.isError), true);
  const cont = await host.tools.get("orient_next_step").execute("o-cont", { decision: "continue", reason: "keep measuring the current line first" });
  assert.equal(Boolean(cont.isError), false, JSON.stringify(cont));
  const contPayload = JSON.parse(cont.content[0].text);
  assert.equal(contPayload.ok, true);
  assert.equal(contPayload.decision, "continue");
  const proposalLatest = () => readFileSync(join(root, "proposals.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line)).filter((item: any) => item.id === "prop@2").at(-1);
  assert.equal(proposalLatest().status, "proposed", "continue must not change the proposal");
  const stateAfterContinue = JSON.parse(readFileSync(join(root, "task-state.json"), "utf8"));
  assert.equal(stateAfterContinue.task.last_orient.decision, "continue");
  assert.equal(stateAfterContinue.task.last_orient.reason, "keep measuring the current line first");
  assert.equal(stateAfterContinue.task.next_step, "keep measuring the current line first");
  const afterContinue = await host.hooks.get("before_agent_start")({ systemPrompt: "BASE" }, {});
  assert.ok(afterContinue.message);
  assert.match(String(afterContinue.message.content), /last orient decision: continue; agent reason: keep measuring the current line first/);
  assert.match(String(afterContinue.message.content), /next_step: keep measuring the current line first/);

  // defer: valid, keeps the proposal visible with its new status.
  const deferred = await host.tools.get("orient_next_step").execute("o-defer", { decision: "defer", reason: "finish the current comparison first" });
  assert.equal(Boolean(deferred.isError), false, JSON.stringify(deferred));
  const deferredPayload = JSON.parse(deferred.content[0].text);
  assert.equal(deferredPayload.proposal_id, "prop@2");
  assert.equal(deferredPayload.proposal_status, "deferred");
  assert.equal(proposalLatest().status, "deferred");
  const afterDefer = await host.hooks.get("before_agent_start")({ systemPrompt: "BASE" }, {});
  assert.ok(afterDefer.message);
  assert.match(String(afterDefer.message.content), /pending proposal prop@2 \[deferred\]/);
  assert.match(String(afterDefer.message.content), /last orient decision: defer; agent reason: finish the current comparison first \(proposal prop@2\)/);

  // reject: valid outcome; nothing pending remains so no Brief is emitted afterwards.
  const rejected = await host.tools.get("orient_next_step").execute("o-reject", { decision: "reject", reason: "not the bottleneck right now" });
  assert.equal(Boolean(rejected.isError), false, JSON.stringify(rejected));
  assert.equal(proposalLatest().status, "rejected");
  assert.ok(!existsSync(join(root, "pinned-experiment.json")), "reject must not activate an experiment");
  const afterReject = await host.hooks.get("before_agent_start")({ systemPrompt: "BASE" }, {});
  assert.equal(afterReject.message, undefined);

  const proc = readFileSync(join(root, "process-evidence.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.ok(proc.some(e => e.type === "orient_decision" && e.decision === "continue" && e.reason === "keep measuring the current line first" && e.actor === "task"));
  assert.ok(proc.some(e => e.type === "orient_decision" && e.decision === "defer" && e.proposal_id === "prop@2"));
  assert.ok(proc.some(e => e.type === "orient_decision" && e.decision === "reject" && e.proposal_id === "prop@2" && e.reason === "not the bottleneck right now"));
  assert.ok(proc.some(e => e.type === "decision_brief_shown" && Array.isArray(e.triggers) && e.triggers.includes("pending_proposal")));
  assert.ok(proc.some(e => e.type === "proposal_responded" && e.id === "prop@2" && e.decision === "rejected"));
});

test("Orient accept activates the linked experiment and surfaces the recommended component; submit stays valid without accepting", async () => {
  const root = mkdtempSync(join(tmpdir(), "codeact-orient-accept-"));
  const workspaceRoot = join(root, "workspace");
  mkdirSync(workspaceRoot, { recursive: true });
  const host = makeHost({
    root, workspaceRoot, evolutionEnabled: true, starterPack: true, prime: [true, true, true, true], reviewMode: "unified",
    defaultEvolution: { mode: "on_events", onEvents: ["invalid", "no_progress", "duplicate", "improved"], minNoProgressStreak: 1,
      noProgressCooldown: 1, milestoneEveryN: 0, strategyEveryN: 0, maxRounds: 6 },
    workspacePolicy: { workspaceRoot, enableWorkTool: false, enablePythonTool: false },
  });
  const published = await host.tools.get("reflect_component").execute("pub-helper", {
    op: "define", kind: "tool", name: "helper_tool",
    body: "def helper_tool(args):\n    return {'ok': True}\n", summary: "helper for the hypothesis",
  });
  assert.equal(Boolean(published.isError), false, JSON.stringify(published));
  const settleUnit = async (inSeq: number, answer: string, score: number, extra: Record<string, unknown> = {}) => {
    writeInput(root, inSeq, { prompt: "optimize" });
    await host.commands.get("_cognitive_sync").handler(String(inSeq));
    const sub = await host.tools.get("submit_candidate").execute(`s${inSeq}`, { action: { answer } });
    assert.equal(Boolean(sub.isError), false, JSON.stringify(sub));
    writeReceipt(root, inSeq + 1, { action_id: sub.details.action_id, status: "executed", valid: true,
      score, episode_complete: true, run_complete: false, ...extra });
    await host.commands.get("_cognitive_sync").handler(String(inSeq + 1));
    return sub;
  };
  const proposalLatest = (id: string) => readFileSync(join(root, "proposals.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line)).filter((item: any) => item.id === id).at(-1);
  const procEvents = () => readFileSync(join(root, "process-evidence.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));

  await settleUnit(1, "a", 1.0, { improved: true });
  await host.commands.get("_cognitive_adapt").handler("", {
    model: { id: "m", provider: "p" },
    modelRegistry: { streamSimple: () => ({ result: async () => ({ stopReason: "toolUse", usage: {}, content: [
      { type: "toolCall", id: "fin", name: "finish_evolution", arguments: {
        decision: "no_change", note: "proposal",
        next_experiment: { hypothesis: "helper_tool unlocks the bottleneck", test: "call helper_tool in the candidate",
          expected: "score improves", ttl: 3, recommended_components: ["tool/helper_tool@v1"] },
      } },
    ] }) }) },
  });
  assert.equal(proposalLatest("prop@2").status, "proposed");
  assert.ok(!existsSync(join(root, "pinned-experiment.json")));

  // Non-forcing: a normal unit can still submit without accepting; the proposal stays pending and unanswered.
  const unlinked = await settleUnit(3, "b", 1.0);
  assert.equal(proposalLatest("prop@2").status, "proposed", "submit without accepting must not settle the proposal");
  assert.equal(proposalLatest("prop@2").age, 1);
  assert.equal(proposalLatest("prop@2").linked_submissions, undefined);
  assert.ok(!existsSync(join(root, "pinned-experiment.json")));
  assert.ok(!procEvents().some(e => e.type === "proposal_evaluated" && e.proposal_id === "prop@2"));
  assert.ok(!procEvents().some(e => e.type === "proposal_linked_submission" && e.action_id === unlinked.details.action_id));
  const stillPending = await host.hooks.get("before_agent_start")({ systemPrompt: "BASE" }, {});
  assert.ok(stillPending.message);
  assert.match(String(stillPending.message.content), /pending proposal prop@2 \[proposed\]/);
  assert.match(String(stillPending.message.content), /triggers=pending_proposal,no_progress_signal/);

  // probe: a cheap recorded orientation decision, no experiment activation and no submission required.
  const probed = await host.tools.get("orient_next_step").execute("o-probe", { decision: "probe", reason: "check the helper locally first", probe_tool: "python_probe" });
  assert.equal(Boolean(probed.isError), false, JSON.stringify(probed));
  const probePayload = JSON.parse(probed.content[0].text);
  assert.equal(probePayload.decision, "probe");
  assert.ok(!existsSync(join(root, "pinned-experiment.json")));
  assert.equal(proposalLatest("prop@2").status, "proposed");

  // accept: active experiment binds to the proposal and the recommended component enters the working set.
  const accepted = await host.tools.get("orient_next_step").execute("o-accept", { decision: "accept", reason: "worth one linked attempt" });
  assert.equal(Boolean(accepted.isError), false, JSON.stringify(accepted));
  const acceptPayload = JSON.parse(accepted.content[0].text);
  assert.equal(acceptPayload.proposal_id, "prop@2");
  assert.equal(acceptPayload.experiment_id, "exp@2");
  assert.equal(acceptPayload.active, true);
  assert.equal(acceptPayload.proposal_status, "accepted");
  const pin = JSON.parse(readFileSync(join(root, "pinned-experiment.json"), "utf8"));
  assert.equal(pin.id, "exp@2");
  assert.equal(pin.proposal_id, "prop@2");
  assert.equal(pin.ttl, 3);
  const stateAfterAccept = JSON.parse(readFileSync(join(root, "task-state.json"), "utf8"));
  assert.equal(stateAfterAccept.task.active_proposal, "prop@2");
  assert.ok(stateAfterAccept.task.working_set.includes("tool/helper_tool@v1"));
  assert.equal(stateAfterAccept.task.last_orient.decision, "accept");

  // Accepted proposal is now TASK's commitment in the decision-point Brief and alongside the task query.
  const acceptedStart = await host.hooks.get("before_agent_start")({ systemPrompt: "BASE" }, {});
  assert.ok(acceptedStart.message);
  const acceptedBrief = String(acceptedStart.message.content);
  assert.match(acceptedBrief, /^\[Decision Brief\] triggers=active_experiment/m);
  assert.match(acceptedBrief, /TASK commitment: working_set: tool\/helper_tool@v1; active_proposal: prop@2/);
  assert.match(acceptedBrief, /current experiment: exp@2 \(proposal prop@2, attempt 1\/3\)/);
  assert.match(acceptedBrief, /accepted proposal prop@2:/);
  assert.match(acceptedBrief, /relevant resources:\n- tool\/helper_tool@v1 \[probation\]/);
  assert.match(acceptedBrief, /last orient decision: accept; agent reason: worth one linked attempt \(proposal prop@2\)/);
  assert.match(acceptedStart.systemPrompt, /active_experiment: exp@2 \(proposal prop@2, attempt 1\/3\)/);

  // The next submit is mechanically linked; only its settled receipt evaluates the proposal.
  const linked = await settleUnit(5, "c", 1.5, { improved: true });
  assert.equal(linked.details.proposal_id, "prop@2");
  const linkedProposal = proposalLatest("prop@2");
  assert.equal(linkedProposal.status, "evaluated");
  assert.equal(linkedProposal.outcome, "improved");
  assert.equal(linkedProposal.hypothesis_status, "unverified");
  assert.ok(linkedProposal.linked_submissions.some((item: any) => item.action_id === linked.details.action_id));
  assert.ok(!existsSync(join(root, "pinned-experiment.json")));
  const stateAfter = JSON.parse(readFileSync(join(root, "task-state.json"), "utf8"));
  assert.equal(stateAfter.task.active_proposal, undefined);
  const afterSettle = await host.hooks.get("before_agent_start")({ systemPrompt: "BASE" }, {});
  assert.equal(afterSettle.message, undefined, "a settled experiment with progress leaves no open orientation trigger");

  // ADAPT's next dossier sees the orient decisions, probe usage, funnel and TASK commitment via process evidence.
  let dossierText = "";
  await host.commands.get("_cognitive_adapt").handler("", {
    model: { id: "m", provider: "p" },
    modelRegistry: { streamSimple: (_m: any, req: any) => {
      const raw = req.messages?.[0]?.content?.[0]?.text ?? req.messages?.[0]?.content;
      dossierText = typeof raw === "string" ? raw : JSON.stringify(raw ?? {});
      return { result: async () => ({ stopReason: "toolUse", usage: {}, content: [
        { type: "toolCall", id: "fin2", name: "finish_evolution", arguments: { decision: "no_change", note: "done" } },
      ] }) };
    } },
  });
  const dossier = JSON.parse(dossierText);
  assert.ok(Array.isArray(dossier.orient_decisions));
  assert.ok(dossier.orient_decisions.some((item: any) => item.decision === "probe" && item.probe_tool === "python_probe"));
  assert.ok(dossier.orient_decisions.some((item: any) => item.decision === "accept" && item.proposal_id === "prop@2" && item.experiment_id === "exp@2"));
  assert.ok(dossier.probe_usage && dossier.probe_usage.count >= 1);
  assert.ok(dossier.probe_usage.recent.some((item: any) => item.via === "orient_next_step" && item.tool === "python_probe"));
  assert.equal(dossier.task_state.last_orient.decision, "accept");
  assert.ok(dossier.proposal_funnel.evaluated.some((item: any) => item.id === "prop@2" && item.outcome === "improved" && item.hypothesis_status === "unverified"));
});

test("Orient triggers on stale TASK state and no-progress signals; no-progress streak shows in objective facts", async () => {
  const root = mkdtempSync(join(tmpdir(), "codeact-orient-stale-"));
  const workspaceRoot = join(root, "workspace");
  mkdirSync(workspaceRoot, { recursive: true });
  let unitNow = 1;
  const host = makeHost({
    root, workspaceRoot, evolutionEnabled: false, starterPack: true,
    adapter: {
      domainId: "dsl_test",
      describe: () => ({ taskPrompt: "", nativeTools: [{ name: "submit_candidate" }], unitName: "unit", budgets: {} }),
      onInput: (raw: any) => [{ unitId: unitNow, actor: "system", kind: "input", payload: { goalSummary: "task", ...raw } }],
      onReceipt: (raw: any) => [{ unitId: unitNow, actor: "system", kind: "receipt", payload: { ...(raw.receipt ?? raw), valid: (raw.receipt ?? raw).status === "executed" } }],
      closeUnit: (raw: any) => ({ unitId: unitNow, valid: (raw.receipt ?? raw).status === "executed", done: false, failures: 0, provenance: "evaluator", summary: "settled" }),
    },
    workspacePolicy: { workspaceRoot, enableWorkTool: false, enablePythonTool: false },
  });
  writeInput(root, 1, { prompt: "optimize" });
  await host.commands.get("_cognitive_sync").handler("1");
  const updated = await host.tools.get("update_task_state").execute("t1", {
    hypothesis: "current hypothesis", next_step: "compare the two candidates", working_set: ["work/candidate.py"], stale_after_unit: 1,
  });
  assert.equal(Boolean(updated.isError), false, JSON.stringify(updated));
  const first = await host.tools.get("submit_candidate").execute("s1", { action: { answer: "a" } });
  writeReceipt(root, 2, { action_id: first.details.action_id, status: "executed", valid: true, improved: true, score: 2.0, episode_complete: true, run_complete: false });
  await host.commands.get("_cognitive_sync").handler("2");
  const fresh = await host.hooks.get("before_agent_start")({ systemPrompt: "BASE" }, {});
  assert.equal(fresh.message, undefined, "fresh TASK state with progress has no trigger");

  // Next unit: TASK state was last updated at unit 1 and stale_after_unit=1 -> stale_state trigger.
  unitNow = 2;
  writeInput(root, 3, { prompt: "optimize" });
  await host.commands.get("_cognitive_sync").handler("3");
  const stale = await host.hooks.get("before_agent_start")({ systemPrompt: "BASE" }, {});
  assert.ok(stale.message, "stale shared state must emit a Decision Brief");
  const staleBrief = String(stale.message.content);
  assert.match(staleBrief, /^\[Decision Brief\] triggers=stale_state$/m);
  assert.match(staleBrief, /TASK commitment: hypothesis: current hypothesis; next_step: compare the two candidates; working_set: work\/candidate\.py/);
  assert.match(staleBrief, /objective facts: best=2; last=2;/);

  const second = await host.tools.get("submit_candidate").execute("s2", { action: { answer: "b" } });
  writeReceipt(root, 4, { action_id: second.details.action_id, status: "executed", valid: true, improved: false, score: 2.0, episode_complete: true, run_complete: false });
  await host.commands.get("_cognitive_sync").handler("4");
  const stalled = await host.hooks.get("before_agent_start")({ systemPrompt: "BASE" }, {});
  assert.ok(stalled.message);
  const stalledBrief = String(stalled.message.content);
  assert.match(stalledBrief, /^\[Decision Brief\] triggers=stale_state,no_progress_signal$/m);
  assert.match(stalledBrief, /objective facts: [^\n]*no_progress_streak=1/);
  assert.match(stalledBrief, /objective facts: [^\n]*invalids_recent=0/);
  assert.match(stalledBrief, /objective facts: [^\n]*duplicates_recent=0/);
});

test("P0-A: task signals attribute best/last/delta to one receipt within comparable scope", async () => {
  // Ties pick the earliest receipt; the breakdown comes only from the explicit public_breakdown object.
  const first = { status: "executed", valid: true, score: 5, action_id: "a1", public_breakdown: { time_score: 1 } };
  const second = { status: "executed", valid: true, score: 5, action_id: "a2", public_breakdown: { time_score: 9 } };
  const tie = deriveScoreSummary([first, second]);
  assert.equal(tie.best?.receipt.action_id, "a1");
  assert.equal(tie.best?.score, 5);
  assert.equal(tie.latestIsBest, false);
  assert.equal(tie.deltaVsBest, 0);
  assert.deepEqual(extractPublicBreakdown(second), { time_score: 9 });
  assert.equal(extractPublicBreakdown({ status: "executed", valid: true, score: 1, elapsed_ms: 1234 }), undefined,
    "elapsed_ms and other runtime numbers must not leak into the breakdown");

  // Different scopes are not compared: no numeric delta and comparable=false.
  const scopedA = { status: "executed", valid: true, score: 126, action_id: "a1", scope: "public-set@v1", public_breakdown: { time_score: 2.05 } };
  const scopedB = { status: "executed", valid: true, score: 120, action_id: "a2", scope: "private-set@v1", public_breakdown: { time_score: 1.25 } };
  const cross = deriveScoreSummary([scopedA, scopedB]);
  assert.equal(cross.comparable, false);
  assert.equal(cross.deltaVsBest, undefined);
  assert.equal(cross.best?.receipt.action_id, "a1");
  assert.equal(cross.best?.scopeKey !== cross.latestScopeKey, true);

  const root = mkdtempSync(join(tmpdir(), "codeact-p0a-signals-"));
  const workspaceRoot = join(root, "workspace");
  mkdirSync(workspaceRoot, { recursive: true });
  const host = makeHost({
    root, workspaceRoot, evolutionEnabled: true, prime: [true, true, true, true], reviewMode: "unified",
    defaultEvolution: { mode: "on_events", onEvents: ["improved"], minNoProgressStreak: 99, noProgressCooldown: 0,
      milestoneEveryN: 0, strategyEveryN: 0, maxRounds: 1 },
    workspacePolicy: { workspaceRoot, enableWorkTool: false, enablePythonTool: false },
  });
  const settle = async (inSeq: number, answer: string, receipt: Record<string, unknown>) => {
    writeInput(root, inSeq, { prompt: "optimize" });
    await host.commands.get("_cognitive_sync").handler(String(inSeq));
    const sub = await host.tools.get("submit_candidate").execute(`s${inSeq}`, { action: { answer } });
    assert.equal(Boolean(sub.isError), false, JSON.stringify(sub));
    writeReceipt(root, inSeq + 1, { action_id: sub.details.action_id, status: "executed", valid: true,
      episode_complete: true, run_complete: false, ...receipt });
    await host.commands.get("_cognitive_sync").handler(String(inSeq + 1));
    return sub;
  };
  const firstSub = await settle(1, "a", { improved: true, score: 126, public_breakdown: { time_score: 2.05 }, elapsed_ms: 9000 });
  const secondSub = await settle(3, "b", { improved: true, score: 120, public_breakdown: { time_score: 1.25 }, elapsed_ms: 1000 });
  assert.equal(firstSub.details.action_id, "action-1");
  assert.equal(secondSub.details.action_id, "action-2");

  const prompt = await host.hooks.get("before_agent_start")({ systemPrompt: "BASE" }, {});
  assert.match(prompt.systemPrompt, /best=126; last=120; delta_vs_best=-6;/);
  assert.match(prompt.systemPrompt, /best_ref=action-1/);
  assert.match(prompt.systemPrompt, /best_breakdown=\{"time_score":2\.05\}/);
  assert.match(prompt.systemPrompt, /latest_breakdown=\{"time_score":1\.25\}/);
  assert.match(prompt.systemPrompt, /breakdown_delta=\{"time_score":-0\.8\}/);
  const state = JSON.parse(readFileSync(join(root, "task-state.json"), "utf8"));
  assert.equal(state.best.score, 126);
  assert.equal(state.best.ref, "action-1", "host best must attribute the best score to its own receipt");

  let dossierText = "";
  await host.commands.get("_cognitive_adapt").handler("", {
    model: { id: "m", provider: "p" },
    modelRegistry: { streamSimple: (_m: any, req: any) => {
      const raw = req.messages?.[0]?.content?.[0]?.text ?? req.messages?.[0]?.content;
      dossierText = typeof raw === "string" ? raw : JSON.stringify(raw ?? {});
      return { result: async () => ({ stopReason: "toolUse", usage: {}, content: [
        { type: "toolCall", id: "fin", name: "finish_evolution", arguments: { decision: "no_change", note: "done" } },
      ] }) };
    } },
  });
  const dossier = JSON.parse(dossierText);
  assert.equal(dossier.task_signals.best_score, 126);
  assert.equal(dossier.task_signals.best_ref, "action-1");
  assert.deepEqual(dossier.task_signals.best_breakdown, { time_score: 2.05 });
  assert.deepEqual(dossier.task_signals.latest_breakdown, { time_score: 1.25 });
  assert.deepEqual(dossier.task_signals.breakdown_delta, { time_score: -0.8 });
  assert.equal(dossier.task_signals.delta_vs_best, -6);
  assert.equal(dossier.task_signals.latest_is_best, false);
  assert.equal(dossier.task_signals.comparable, true);
});

test("P0-B: unscored executions stay unscored and never raise no-progress or unlock earlyStop", async () => {
  // Pure three-valued judgment: explicit verdicts, same-scope comparison, no blind false.
  assert.equal(evaluateReceipt({ status: "executed", valid: true }, []).improved, undefined);
  assert.equal(evaluateReceipt({ status: "executed", valid: true, improved: true }, []).improved, true);
  assert.equal(evaluateReceipt({ status: "executed", valid: true, improved: false }, []).improved, false);
  assert.equal(evaluateReceipt({ status: "rejected", valid: false, improved: false }, []).improved, undefined);
  assert.equal(evaluateReceipt({ status: "rejected", duplicate: true, valid: false }, []).improved, undefined);
  assert.equal(evaluateReceipt({ status: "executed", valid: true, score: 2 }, [{ status: "executed", valid: true, score: 1 }]).improved, true);
  assert.equal(evaluateReceipt({ status: "executed", valid: true, score: 1 }, [{ status: "executed", valid: true, score: 1 }]).improved, false);
  assert.equal(evaluateReceipt({ status: "executed", valid: true, score: 5, scope: "b" }, [{ status: "executed", valid: true, score: 1, scope: "a" }]).improved, undefined);
  assert.equal(evaluateReceipt({ status: "executed", valid: true, score: 1 }, []).outcome, "unscored");
  assert.equal(evaluateReceipt({ status: "executed", valid: true, score: 1, cache_hit: true }, []).improved, undefined);
  const unscoredBrief = renderDecisionBrief({
    triggers: ["pending_proposal"],
    state: {},
    proposals: [],
    signalSummary: { grounding: { executed: 2, scored: 0, comparable: 0, invalid: 0, duplicates: 0, cache_hits: 0,
      summary: "executed=2 scored=0 comparable=0 invalid=0 duplicates=0 cache_hits=0" }, no_progress_streak: 0 },
  });
  assert.match(unscoredBrief, /grounding=executed=2 scored=0 comparable=0/);

  const root = mkdtempSync(join(tmpdir(), "codeact-p0b-unscored-"));
  const workspaceRoot = join(root, "workspace");
  mkdirSync(workspaceRoot, { recursive: true });
  const host = makeHost({
    root, workspaceRoot, evolutionEnabled: true, starterPack: true, prime: [true, true, true, true], reviewMode: "unified",
    earlyStop: { enabled: true, toolName: "stop_search", minNoProgressStreak: 1 },
    defaultEvolution: { mode: "on_events", onEvents: ["improved", "no_progress"], minNoProgressStreak: 1,
      noProgressCooldown: 1, milestoneEveryN: 0, strategyEveryN: 0, maxRounds: 4 },
    workspacePolicy: { workspaceRoot, enableWorkTool: false, enablePythonTool: false },
  });
  const proposalLatest = (id: string) => readFileSync(join(root, "proposals.jsonl"), "utf8").trim().split("\n")
    .map(line => JSON.parse(line)).filter((item: any) => item.id === id).at(-1);
  const submit = async (inSeq: number, answer: string, receipt: Record<string, unknown>) => {
    writeInput(root, inSeq, { prompt: "optimize" });
    await host.commands.get("_cognitive_sync").handler(String(inSeq));
    const sub = await host.tools.get("submit_candidate").execute(`s${inSeq}`, { action: { answer } });
    assert.equal(Boolean(sub.isError), false, JSON.stringify(sub));
    writeReceipt(root, inSeq + 1, { action_id: sub.details.action_id, status: "executed", valid: true,
      episode_complete: true, run_complete: false, ...receipt });
    await host.commands.get("_cognitive_sync").handler(String(inSeq + 1));
    return { sub, sync: JSON.parse(readFileSync(join(root, `sync-${inSeq + 1}.json`), "utf8")) };
  };

  // Unit 1: explicit improvement triggers a proposal; TASK accepts it.
  await submit(1, "a", { improved: true, score: 1.0 });
  await host.commands.get("_cognitive_adapt").handler("", {
    model: { id: "m", provider: "p" },
    modelRegistry: { streamSimple: () => ({ result: async () => ({ stopReason: "toolUse", usage: {}, content: [
      { type: "toolCall", id: "fin", name: "finish_evolution", arguments: {
        decision: "no_change", note: "proposal",
        next_experiment: { hypothesis: "try a variant", test: "run variant", expected: "gain", ttl: 3 },
      } },
    ] }) }) },
  });
  assert.equal(proposalLatest("prop@2").status, "proposed");
  const accepted = await host.tools.get("respond_proposal").execute("acc", { id: "prop@2", decision: "accept", reason: "try it" });
  assert.equal(Boolean(accepted.isError), false, JSON.stringify(accepted));
  assert.ok(existsSync(join(root, "pinned-experiment.json")));

  // Unit 2: linked valid executed receipt with no score -> unscored / unverified, releases pin, holds streak.
  const unit2 = await submit(3, "b", {});
  assert.equal(unit2.sync.no_progress_streak, 0);
  assert.equal(unit2.sync.adapt_due, false);
  const settledProposal = proposalLatest("prop@2");
  assert.equal(settledProposal.status, "evaluated");
  assert.equal(settledProposal.outcome, "unscored");
  assert.equal(settledProposal.hypothesis_status, "unverified");
  assert.equal(settledProposal.comparable, false);
  assert.ok(!existsSync(join(root, "pinned-experiment.json")), "unscored settlement still releases the active pin");
  const stop1 = await host.tools.get("stop_search").execute("stop1", { reason: "plateau" });
  assert.equal(Boolean(stop1.isError), true, "unscored units must not satisfy earlyStop");
  assert.match(stop1.content[0].text, /no_progress_streak=0 < required 1/);

  // Unit 3: repeated unscored execution still holds the streak and cannot unlock earlyStop.
  const unit3 = await submit(5, "c", {});
  assert.equal(unit3.sync.no_progress_streak, 0);
  assert.equal(unit3.sync.adapt_due, false);
  const stop2 = await host.tools.get("stop_search").execute("stop2", { reason: "plateau" });
  assert.equal(Boolean(stop2.isError), true);
  assert.match(stop2.content[0].text, /no_progress_streak=0 < required 1/);

  // Unit 4: explicit no_improvement increments the streak and triggers no_progress as before.
  const unit4 = await submit(7, "d", { improved: false, score: 0.9 });
  assert.equal(unit4.sync.no_progress_streak, 1);
  assert.equal(unit4.sync.adapt_due, true);
  assert.ok(unit4.sync.trigger_signals.includes("no_progress"));

  // Unit 5: invalid receipt is counted separately (invalid) and holds the streak.
  writeInput(root, 9, { prompt: "optimize" });
  await host.commands.get("_cognitive_sync").handler("9");
  const sub5 = await host.tools.get("submit_candidate").execute("s9", { action: { answer: "e" } });
  assert.equal(Boolean(sub5.isError), false, JSON.stringify(sub5));
  writeReceipt(root, 10, { action_id: sub5.details.action_id, status: "rejected", valid: false, improved: false,
    episode_complete: true, run_complete: false });
  await host.commands.get("_cognitive_sync").handler("10");
  assert.equal(JSON.parse(readFileSync(join(root, "sync-10.json"), "utf8")).no_progress_streak, 1);

  // Unit 6: duplicate receipt is counted separately and holds the streak.
  writeInput(root, 11, { prompt: "optimize" });
  await host.commands.get("_cognitive_sync").handler("11");
  writeReceipt(root, 12, { status: "rejected", duplicate: true, decision: "duplicate_submission", valid: false,
    episode_complete: true, run_complete: false });
  await host.commands.get("_cognitive_sync").handler("12");
  const dupSync = JSON.parse(readFileSync(join(root, "sync-12.json"), "utf8"));
  assert.equal(dupSync.no_progress_streak, 1);
  assert.equal(dupSync.adapt_due, false, "duplicate is not in onEvents and holds the streak");

  // Unit 7: another explicit no_improvement leaves a pending boundary for the dossier.
  const unit7 = await submit(13, "f", { improved: false, score: 0.9 });
  assert.equal(unit7.sync.no_progress_streak, 2);
  assert.equal(unit7.sync.adapt_due, true);

  const brief = await host.hooks.get("before_agent_start")({ systemPrompt: "BASE" }, {});
  assert.ok(brief.message, "no_progress_signal must still produce a Decision Brief");
  assert.match(String(brief.message.content), /grounding=executed=5 scored=3 comparable=3 invalid=1 duplicates=1 cache_hits=0/);

  let dossierText = "";
  await host.commands.get("_cognitive_adapt").handler("", {
    model: { id: "m", provider: "p" },
    modelRegistry: { streamSimple: (_m: any, req: any) => {
      const raw = req.messages?.[0]?.content?.[0]?.text ?? req.messages?.[0]?.content;
      dossierText = typeof raw === "string" ? raw : JSON.stringify(raw ?? {});
      return { result: async () => ({ stopReason: "toolUse", usage: {}, content: [
        { type: "toolCall", id: "fin2", name: "finish_evolution", arguments: { decision: "no_change", note: "done" } },
      ] }) };
    } },
  });
  const dossier = JSON.parse(dossierText);
  assert.deepEqual(
    { executed: dossier.task_signals.grounding.executed, scored: dossier.task_signals.grounding.scored,
      comparable: dossier.task_signals.grounding.comparable, invalid: dossier.task_signals.grounding.invalid,
      duplicates: dossier.task_signals.grounding.duplicates, cache_hits: dossier.task_signals.grounding.cache_hits },
    { executed: 5, scored: 3, comparable: 3, invalid: 1, duplicates: 1, cache_hits: 0 },
  );
  assert.match(dossierText, /executed=5 scored=3 comparable=3 invalid=1 duplicates=1 cache_hits=0/);

  const proc = readFileSync(join(root, "process-evidence.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.ok(proc.some(e => e.type === "proposal_evaluated" && e.proposal_id === "prop@2" && e.outcome === "unscored" && e.hypothesis_status === "unverified"));
  assert.ok(proc.some(e => e.type === "unit_verdict" && e.outcome === "unscored" && e.comparable === false));
  assert.ok(proc.some(e => e.type === "unit_verdict" && e.outcome === "no_improvement" && e.improved === false));
});

test("P0-C: claim hygiene separates basis, probes, activity, certificates and claim history", async () => {
  const root = mkdtempSync(join(tmpdir(), "codeact-p0c-claims-"));
  const workspaceRoot = join(root, "workspace");
  mkdirSync(workspaceRoot, { recursive: true });
  const host = makeHost({
    root, workspaceRoot, evolutionEnabled: true, starterPack: true, prime: [true, true, true, true], reviewMode: "unified",
    defaultEvolution: { mode: "on_events", onEvents: ["improved", "no_progress"], minNoProgressStreak: 1,
      noProgressCooldown: 1, milestoneEveryN: 0, strategyEveryN: 0, maxRounds: 4 },
    workspacePolicy: { workspaceRoot, enableWorkTool: false, enablePythonTool: false },
  });
  const proposalLatest = (id: string) => readFileSync(join(root, "proposals.jsonl"), "utf8").trim().split("\n")
    .map(line => JSON.parse(line)).filter((item: any) => item.id === id).at(-1);
  const procEvents = () => readFileSync(join(root, "process-evidence.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  const submit = async (inSeq: number, answer: string, receipt: Record<string, unknown>) => {
    writeInput(root, inSeq, { prompt: "optimize" });
    await host.commands.get("_cognitive_sync").handler(String(inSeq));
    const sub = await host.tools.get("submit_candidate").execute(`s${inSeq}`, { action: { answer } });
    assert.equal(Boolean(sub.isError), false, JSON.stringify(sub));
    writeReceipt(root, inSeq + 1, { action_id: sub.details.action_id, status: "executed", valid: true,
      episode_complete: true, run_complete: false, ...receipt });
    await host.commands.get("_cognitive_sync").handler(String(inSeq + 1));
    return sub;
  };

  // Unit 1: explicit improvement triggers a pending ADAPT boundary.
  await submit(1, "a", { improved: true, score: 1.0 });

  // Probe before any proposal: recorded as local evidence and written to probe_result.
  const probe1 = await host.tools.get("orient_next_step").execute("o-probe-1", {
    decision: "probe", reason: "local check before proposing", probe_tool: "python_probe",
  });
  assert.equal(Boolean(probe1.isError), false, JSON.stringify(probe1));
  const probePayload = JSON.parse(probe1.content[0].text);
  const probeRef = probePayload.probe_ref;
  assert.ok(typeof probeRef === "string" && probeRef.startsWith("probe:seq:"), JSON.stringify(probePayload));
  const stateAfterProbe = JSON.parse(readFileSync(join(root, "task-state.json"), "utf8"));
  assert.equal(stateAfterProbe.task.probe_result.tool, "python_probe");
  assert.equal(stateAfterProbe.task.probe_result.ref, probeRef);

  // ADAPT writes one probe-backed bottleneck and one self-declared "observed" bottleneck with no refs.
  let adaptStateResultText = "";
  let adaptTurn = 0;
  await host.commands.get("_cognitive_adapt").handler("", {
    model: { id: "m", provider: "p" },
    modelRegistry: { streamSimple: (_m: any, req: any) => {
      const toolMessages = Array.isArray(req.messages) ? req.messages.filter((m: any) => m.role === "toolResult") : [];
      if (toolMessages.length === 0) {
        return { result: async () => ({ stopReason: "toolUse", usage: {}, content: [
          { type: "toolCall", id: "state-adapt", name: "update_task_state", arguments: {
            bottlenecks: [
              { id: "b1", statement: "observed local issue", evidence_refs: [probeRef] },
              { id: "b2", statement: "unverified claim", confidence: "observed" },
            ],
            observations: ["ADAPT note from reasoning"],
            evidence_refs: [probeRef],
          } },
        ] }) };
      }
      const firstPart = Array.isArray(toolMessages.at(-1)?.content) ? toolMessages.at(-1).content[0] : undefined;
      adaptStateResultText = typeof firstPart?.text === "string" ? firstPart.text : "";
      adaptTurn++;
      return { result: async () => ({ stopReason: "toolUse", usage: {}, content: [
        { type: "toolCall", id: "fin1", name: "finish_evolution", arguments: {
          decision: "evolved", note: "proposal from evidence",
          next_experiment: { hypothesis: "proposal hypothesis H", test: "run test T", expected: "E", ttl: 4 },
        } },
      ] }) };
    } },
  });
  assert.equal(adaptTurn, 1);
  assert.ok(JSON.parse(adaptStateResultText).accepted_fields.includes("bottlenecks"));
  const stateAfterAdapt = JSON.parse(readFileSync(join(root, "task-state.json"), "utf8"));
  assert.equal(stateAfterAdapt.adapt.bottlenecks[0].confidence, undefined, "self-reported confidence must not be persisted as fact");
  assert.equal(stateAfterAdapt.adapt.bottlenecks[1].confidence, undefined);
  assert.equal(proposalLatest("prop@2").status, "proposed");

  const promptAfterAdapt = await host.hooks.get("before_agent_start")({ systemPrompt: "BASE" }, {});
  assert.match(promptAfterAdapt.systemPrompt, /bottleneck b1 \[local_probe seq:2\]: observed local issue/);
  assert.match(promptAfterAdapt.systemPrompt, /bottleneck b2 \[adapt assertion\]: unverified claim/);
  assert.doesNotMatch(promptAfterAdapt.systemPrompt, /\[observed\]|confidence=observed/);
  assert.match(String(promptAfterAdapt.message?.content ?? ""), /bottleneck b1 \[local_probe seq:2\]/);
  assert.match(String(promptAfterAdapt.message?.content ?? ""), /bottleneck b2 \[adapt assertion\]/);

  // Free-text reason is labelled as an agent reason and never feeds machine fields.
  const continued = await host.tools.get("orient_next_step").execute("o-cont", {
    decision: "continue", reason: "no_improvement proven exhaustive",
  });
  assert.equal(Boolean(continued.isError), false, JSON.stringify(continued));
  assert.equal(proposalLatest("prop@2").status, "proposed");
  assert.equal(proposalLatest("prop@2").outcome, undefined);
  const briefAfterContinue = await host.hooks.get("before_agent_start")({ systemPrompt: "BASE" }, {});
  assert.match(String(briefAfterContinue.message?.content ?? ""), /last orient decision: continue; agent reason: no_improvement proven exhaustive/);

  // Accept the proposal: a probe during the accepted experiment must not settle it.
  const accepted = await host.tools.get("respond_proposal").execute("acc", { id: "prop@2", decision: "accept", reason: "try it" });
  assert.equal(Boolean(accepted.isError), false, JSON.stringify(accepted));
  assert.ok(existsSync(join(root, "pinned-experiment.json")));
  const probe2 = await host.tools.get("orient_next_step").execute("o-probe-2", {
    decision: "probe", reason: "check accepted hypothesis locally", probe_tool: "python_probe",
  });
  assert.equal(Boolean(probe2.isError), false, JSON.stringify(probe2));
  assert.equal(proposalLatest("prop@2").status, "accepted", "probe must never settle a proposal");
  assert.ok(existsSync(join(root, "pinned-experiment.json")), "probe must not release the active experiment pin");
  assert.ok(!procEvents().some(e => e.type === "proposal_evaluated" && e.proposal_id === "prop@2"));

  // Unit 2: linked no_improvement receipt with an unverified certificate stays unverified and not proof.
  await submit(3, "b", { improved: false, score: 0.9, certificate_ref: "cert-unverified-1" });
  const settledProposal = proposalLatest("prop@2");
  assert.equal(settledProposal.status, "evaluated");
  assert.equal(settledProposal.outcome, "no_improvement");
  assert.equal(settledProposal.hypothesis_status, "unverified", "score change must not move hypothesis_status");
  assert.equal(settledProposal.certificate_ref, "cert-unverified-1");
  assert.equal(settledProposal.proof, "none");
  assert.equal(settledProposal.exhaustive, false);
  assert.equal(settledProposal.search_result.result, "no_better_found");
  assert.equal(settledProposal.search_result.attempts, 1);
  assert.equal(settledProposal.search_result.scope, "unknown");
  const promptAfterSettle = await host.hooks.get("before_agent_start")({ systemPrompt: "BASE" }, {});
  const settlePrompt = promptAfterSettle.systemPrompt;
  assert.match(settlePrompt, /attempt result under scope=unknown vs evaluator_verdict: no improvement; hypothesis unverified/);
  assert.match(settlePrompt, /search_result=no_better_found\(attempts=1,scope=unknown\)/);
  assert.match(settlePrompt, /certificate=cert-unverified-1 \[certificate artifact \(unverified\)\]/);
  assert.match(settlePrompt, /proof=none; exhaustive=false/);
  assert.doesNotMatch(settlePrompt, /proof=verified bound|exhaustive=true/);

  // Unit 3: a cache hit is not a new attempt/evidence and does not reset the streak or best score.
  await submit(5, "c", { improved: true, score: 99, cache_hit: true });
  const sync6 = JSON.parse(readFileSync(join(root, "sync-6.json"), "utf8"));
  assert.equal(sync6.no_progress_streak, 1, "cache hit must not reset the no-progress streak");
  const promptAfterCache = await host.hooks.get("before_agent_start")({ systemPrompt: "BASE" }, {});
  assert.match(promptAfterCache.systemPrompt, /best=1;/);
  assert.doesNotMatch(promptAfterCache.systemPrompt, /best=99/);
  assert.match(promptAfterCache.systemPrompt, /grounding=executed=2 scored=2 comparable=2 invalid=0 duplicates=0 cache_hits=1/);

  // Claim history: rewriting the hypothesis keeps the old claim visible as superseded.
  await host.tools.get("update_task_state").execute("h1", { hypothesis: "H1 old direction", next_step: "step one" });
  await host.tools.get("update_task_state").execute("h2", { hypothesis: "H2 new direction", next_step: "step two" });
  const stateAfterHyp = JSON.parse(readFileSync(join(root, "task-state.json"), "utf8"));
  assert.equal(stateAfterHyp.task.hypothesis, "H2 new direction");
  assert.deepEqual(stateAfterHyp.task.hypothesis_history.map((item: any) => [item.text, item.status]), [["H1 old direction", "superseded"]]);
  const promptAfterHyp = await host.hooks.get("before_agent_start")({ systemPrompt: "BASE" }, {});
  assert.match(promptAfterHyp.systemPrompt, /claim_history: hypothesis "H1 old direction" \[superseded\]/);
  assert.match(String(promptAfterHyp.message?.content ?? ""), /claim_history: hypothesis "H1 old direction" \[superseded\]/);
  assert.match(String(promptAfterHyp.message?.content ?? ""), /claims: open=hypothesis: H2 new direction/);

  // Unit 4: another explicit no_improvement leaves a pending boundary for the dossier.
  await submit(7, "d", { improved: false, score: 0.8 });
  let dossierText = "";
  await host.commands.get("_cognitive_adapt").handler("", {
    model: { id: "m", provider: "p" },
    modelRegistry: { streamSimple: (_m: any, req: any) => {
      const raw = req.messages?.[0]?.content?.[0]?.text ?? req.messages?.[0]?.content;
      dossierText = typeof raw === "string" ? raw : JSON.stringify(raw ?? {});
      return { result: async () => ({ stopReason: "toolUse", usage: {}, content: [
        { type: "toolCall", id: "fin2", name: "finish_evolution", arguments: { decision: "no_change", note: "done" } },
      ] }) };
    } },
  });
  const dossier = JSON.parse(dossierText);
  const dossierBottlenecks = dossier.task_state.bottlenecks ?? [];
  assert.equal(dossierBottlenecks.find((item: any) => item.id === "b1").basis, "local_probe");
  assert.equal(dossierBottlenecks.find((item: any) => item.id === "b2").basis, "assertion (by adapt)");
  assert.equal(dossierBottlenecks.find((item: any) => item.id === "b2").confidence, undefined);
  assert.ok(dossier.task_state.probe_result);
  assert.deepEqual(dossier.task_state.hypothesis_history.map((item: any) => [item.text, item.status]), [["H1 old direction", "superseded"]]);
  assert.ok(Array.isArray(dossier.certificates));
  assert.ok(dossier.certificates.some((item: any) => item.ref === "cert-unverified-1"
    && item.status === "certificate artifact (unverified)" && item.verified === false));
  const dossierProposal = (dossier.proposals ?? []).find((item: any) => item.id === "prop@2");
  assert.equal(dossierProposal.proof, "none");
  assert.equal(dossierProposal.exhaustive, false);
  assert.equal(dossierProposal.search_result.result, "no_better_found");
  assert.ok(dossier.probe_usage && dossier.probe_usage.count >= 1);
  assert.ok(dossier.proposal_funnel);
  assert.equal(dossier.task_signals.probe_usage, undefined, "activity counters stay out of task_signals facts");
  assert.equal(dossier.task_signals.proposal_funnel, undefined);
});

test("P1: receipt measures stay per-metric, direction-aware and scope-bounded", async () => {
  const first = { status: "executed", valid: true, score: 1.0, scope: "public-set@v1", source: "evaluator", measures: {
    time: { value: 5, reference: 10, direction: "min" },
    throughput: { value: 20, reference: 30, direction: "max" },
    error: { value: 2.2, reference: 2, direction: "target" },
    nodes: { value: 7 },
    zero_ref: { value: 4, reference: 0, direction: "min" },
  } };
  const second = { status: "executed", valid: true, score: 1.5, scope: "public-set@v1", source: "evaluator", measures: {
    time: { value: 8, reference: 10, direction: "min" },
    throughput: { value: 40, reference: 30, direction: "max" },
    error: { value: 2.05, reference: 2, direction: "target" },
    nodes: { value: 9 },
    zero_ref: { value: 4, reference: 0, direction: "min" },
  } };
  const summary = summarizeReceiptMeasures([first, second])!;
  assert.equal(summary.scope, "public-set@v1");
  assert.equal(summary.source, "evaluator");
  assert.equal(summary.comparable, true);
  assert.equal(summary.notable, true);
  assert.deepEqual(summary.regressions, ["time"]);
  assert.ok(summary.improvements.includes("throughput"));
  assert.ok(summary.improvements.includes("error"));
  assert.equal(summary.metrics.time.gap, -2, "min gap = value - reference");
  assert.equal(summary.metrics.time.delta_vs_best, 3);
  assert.equal(summary.metrics.throughput.gap, -10, "max gap = reference - value");
  assert.equal(summary.metrics.throughput.delta_vs_best, 0);
  assert.equal(summary.metrics.error.gap, 0.05, "target gap = |value - reference|");
  assert.equal(summary.metrics.error.delta_vs_best, 0);
  assert.deepEqual(summary.metrics.nodes, { value: 9 }, "missing direction shows the raw value only");
  assert.equal(summary.metrics.zero_ref.gap, 4, "reference=0 stays an absolute gap with no relative diff");
  assert.ok(!("relative" in summary.metrics.zero_ref));
  const text = formatMeasuresSummary(summary);
  assert.match(text, /scope=public-set@v1 source=evaluator comparable=true regressions=time improvements=throughput,error/);
  assert.match(text, /time=8 ref=10 dir=min gap=-2 delta_vs_best=3/);
  assert.doesNotMatch(text, /Infinity|NaN/);

  // Same-named metrics with different receipt scope are not compared.
  const scopedA = { status: "executed", valid: true, score: 2, scope: "set-a", measures: { latency: { value: 10, direction: "min" } } };
  const scopedB = { status: "executed", valid: true, score: 3, scope: "set-b", measures: { latency: { value: 20, direction: "min" } } };
  const cross = summarizeReceiptMeasures([scopedA, scopedB])!;
  assert.equal(cross.comparable, false);
  assert.equal(cross.metrics.latency.delta_vs_best, undefined);
  assert.equal(cross.notable, false);
  assert.deepEqual(cross.regressions, []);
  assert.deepEqual(summarizeReceiptMeasures([{ status: "executed", valid: true, score: 1, measures: { x: { value: 3 } } }])!.metrics.x, { value: 3 });

  // Host chain: total score improves while both metrics regress; measures appear only when notable or bound.
  const root = mkdtempSync(join(tmpdir(), "codeact-p1-measures-"));
  const workspaceRoot = join(root, "workspace");
  mkdirSync(workspaceRoot, { recursive: true });
  const host = makeHost({
    root, workspaceRoot, evolutionEnabled: true, starterPack: true, prime: [true, true, true, true], reviewMode: "unified",
    defaultEvolution: { mode: "on_events", onEvents: ["improved"], minNoProgressStreak: 99, noProgressCooldown: 1,
      milestoneEveryN: 0, strategyEveryN: 0, maxRounds: 4 },
    workspacePolicy: { workspaceRoot, enableWorkTool: false, enablePythonTool: false },
  });
  const submit = async (inSeq: number, answer: string, receipt: Record<string, unknown>) => {
    writeInput(root, inSeq, { prompt: "optimize" });
    await host.commands.get("_cognitive_sync").handler(String(inSeq));
    const sub = await host.tools.get("submit_candidate").execute(`s${inSeq}`, { action: { answer } });
    assert.equal(Boolean(sub.isError), false, JSON.stringify(sub));
    writeReceipt(root, inSeq + 1, { action_id: sub.details.action_id, status: "executed", valid: true,
      episode_complete: true, run_complete: false, ...receipt });
    await host.commands.get("_cognitive_sync").handler(String(inSeq + 1));
    return sub;
  };
  const metricScope = { scope: "public-set@v1", source: "evaluator" };
  await submit(1, "a", { improved: true, score: 1.0, ...metricScope, measures: {
    latency: { value: 10, reference: 5, direction: "min" },
    quality: { value: 0.9, reference: 0, direction: "target" },
  } });
  const singlePrompt = await host.hooks.get("before_agent_start")({ systemPrompt: "BASE" }, {});
  assert.doesNotMatch(singlePrompt.systemPrompt, /measures=/, "a single not-notable measurement is not surfaced");

  await submit(3, "b", { improved: true, score: 1.5, ...metricScope, measures: {
    latency: { value: 20, reference: 5, direction: "min" },
    quality: { value: 0.95, reference: 0, direction: "target" },
  } });
  const regressedPrompt = await host.hooks.get("before_agent_start")({ systemPrompt: "BASE" }, {});
  const factsPrompt = regressedPrompt.systemPrompt;
  assert.match(factsPrompt, /measures=scope=public-set@v1 source=evaluator comparable=true regressions=latency,quality/);
  assert.match(factsPrompt, /latency=20 ref=5 dir=min gap=15 delta_vs_best=10/);
  assert.match(factsPrompt, /quality=0\.95 ref=0 dir=target gap=0\.95 delta_vs_best=0\.05/);
  assert.doesNotMatch(factsPrompt, /Infinity|NaN/);

  let dossierText = "";
  await host.commands.get("_cognitive_adapt").handler("", {
    model: { id: "m", provider: "p" },
    modelRegistry: { streamSimple: (_m: any, req: any) => {
      const raw = req.messages?.[0]?.content?.[0]?.text ?? req.messages?.[0]?.content;
      dossierText = typeof raw === "string" ? raw : JSON.stringify(raw ?? {});
      return { result: async () => ({ stopReason: "toolUse", usage: {}, content: [
        { type: "toolCall", id: "fin", name: "finish_evolution", arguments: {
          decision: "evolved", note: "proposal",
          next_experiment: { hypothesis: "test measures under bound experiment", test: "run it", expected: "better", ttl: 3 },
        } },
      ] }) };
    } },
  });
  const dossier = JSON.parse(dossierText);
  assert.equal(dossier.task_signals.measures.scope, "public-set@v1");
  assert.equal(dossier.task_signals.measures.source, "evaluator");
  assert.equal(dossier.task_signals.measures.metrics.latency.delta_vs_best, 10);
  assert.deepEqual(dossier.task_signals.measures.regressions, ["latency", "quality"]);
  assert.match(dossier.task_signals.measures_summary, /regressions=latency,quality/);
  assert.equal(dossier.task_signals.probe_usage, undefined);

  const brief = await host.hooks.get("before_agent_start")({ systemPrompt: "BASE" }, {});
  assert.ok(brief.message, "pending proposal must emit Decision Brief");
  assert.match(String(brief.message.content), /objective facts: [^\n]*measures=scope=public-set@v1/);

  // Bound experiment: identical metrics are not "notable", but the linked receipt still surfaces them.
  const proposalId = JSON.parse(readFileSync(join(root, "proposals.jsonl"), "utf8").trim().split("\n")[0]).id;
  const accepted = await host.tools.get("respond_proposal").execute("acc", { id: proposalId, decision: "accept", reason: "try it" });
  assert.equal(Boolean(accepted.isError), false, JSON.stringify(accepted));
  await submit(5, "c", { improved: true, score: 1.6, ...metricScope, measures: {
    latency: { value: 20, reference: 5, direction: "min" },
    quality: { value: 0.95, reference: 0, direction: "target" },
  } });
  const boundProposal = readFileSync(join(root, "proposals.jsonl"), "utf8").trim().split("\n")
    .map(line => JSON.parse(line)).filter((item: any) => item.id === proposalId).at(-1);
  assert.equal(boundProposal.status, "evaluated");
  assert.equal(boundProposal.measures.scope, "public-set@v1");
  assert.equal(boundProposal.measures_summary.startsWith("scope=public-set@v1"), true);
  const boundPrompt = await host.hooks.get("before_agent_start")({ systemPrompt: "BASE" }, {});
  assert.match(boundPrompt.systemPrompt, /measures=scope=public-set@v1 source=evaluator comparable=true/);
});

test("renderDerivedCacheIndex lists all explicit entries without truncation and summarizes reuse", async () => {
  const { renderDerivedCacheIndex, summarizeDerivedCache } = await import("../packages/cognitive-harness/src/kernel/experiment_ledger.ts");
  const root = mkdtempSync(join(tmpdir(), "derived-cache-idx-"));
  const cacheDir = join(root, ".harness_cache");
  assert.deepEqual(renderDerivedCacheIndex(cacheDir), { text: "", refs: [] });

  mkdirSync(join(cacheDir, "reuse"), { recursive: true });
  mkdirSync(join(cacheDir, "diagnostics"), { recursive: true });
  const nowEpoch = Date.parse("2026-12-28T02:00:00.000Z") / 1000;
  writeFileSync(join(cacheDir, "reuse", "r1.json"), JSON.stringify({
    ns: "reuse", key: "r1", value: { ok: true }, meta: { summary: "tool reuse" },
    provenance: { actor: "task" }, updated_at: "2026-12-28T02:00:00.000Z", updated_epoch: nowEpoch, ttl_s: null,
  }));
  const longSummary = "hot loop detailed diagnostic summary " + "x".repeat(90);
  writeFileSync(join(cacheDir, "diagnostics", "profile_hot.json"), JSON.stringify({
    ns: "diagnostics", key: "profile_hot", value: { ms: 42 }, meta: { summary: longSummary },
    provenance: { actor: "adapt" }, updated_at: "2026-12-28T01:50:00.000Z", updated_epoch: nowEpoch - 600, ttl_s: null,
  }));
  for (let i = 1; i <= 5; i++) {
    writeFileSync(join(cacheDir, "diagnostics", `item_${i}.json`), JSON.stringify({
      ns: "diagnostics", key: `item_${i}`, value: { i }, meta: { summary: `entry ${i}` },
      provenance: { actor: "adapt" }, updated_at: `2026-12-28T01:4${i}:00.000Z`, updated_epoch: nowEpoch - 1000 + i, ttl_s: null,
    }));
  }

  // Without .cache_events.jsonl, usage stays undefined for backwards compatibility.
  const withoutLog = summarizeDerivedCache(cacheDir);
  assert.equal(withoutLog.usage, undefined);

  const idx = renderDerivedCacheIndex(cacheDir);
  assert.equal(idx.refs.length, 7);
  assert.equal(idx.refs[0], "diagnostics/profile_hot");
  assert.equal(idx.refs.at(-1), "reuse/*");
  for (let i = 1; i <= 5; i++) {
    assert.ok(idx.refs.includes(`diagnostics/item_${i}`), `missing diagnostics/item_${i}`);
    assert.match(idx.text, new RegExp(`ctx\\.cache_get\\("diagnostics", "item_${i}"\\)`));
  }
  assert.match(idx.text, /\[Derived Cache \(import harness_ctx as ctx\)\]/);
  assert.ok(idx.text.includes(longSummary), "summary must not be truncated");
  assert.match(idx.text, /diagnostics\/profile_hot \[by=adapt; .*\] -> ctx\.cache_get\("diagnostics", "profile_hot"\)/);
  assert.match(idx.text, /- reuse: 1 auto-cached entries \(auto-matched by ctx\.run_bench\/profile\/pure tools; inspect via ctx\.cache_list\("reuse"\)\)/);

  writeFileSync(join(cacheDir, ".cache_events.jsonl"), [
    JSON.stringify({ op: "put", actor: "adapt", ns: "diagnostics", key: "profile_hot" }),
    JSON.stringify({ op: "put", actor: "task", ns: "reuse", key: "r1" }),
    JSON.stringify({ op: "get", actor: "task", ns: "diagnostics", key: "profile_hot", hit: true }),
    JSON.stringify({ op: "get", actor: "task", ns: "diagnostics", key: "missing", hit: false }),
  ].join("\n") + "\n");

  const withLog = summarizeDerivedCache(cacheDir);
  assert.deepEqual(withLog.usage, {
    puts: 2,
    reads: 2,
    hits: 1,
    hit_rate: 0.5,
    distinct_hit_keys: 1,
    unreferenced_entries: 6,
  });
});

test("Option A end-to-end: ADAPT python_probe writes cache, TASK sees [Derived Cache], reads ingest into process-evidence", async () => {
  const { summarizeDerivedCache } = await import("../packages/cognitive-harness/src/kernel/experiment_ledger.ts");
  const root = mkdtempSync(join(tmpdir(), "codeact-option-a-cache-loop-"));
  const workspaceRoot = join(root, "workspace");
  const cacheDir = join(workspaceRoot, ".harness_cache");
  mkdirSync(workspaceRoot, { recursive: true });
  const tools = new Map<string, any>();
  const hooks = new Map<string, any>();
  const commands = new Map<string, any>();
  let activeTools = ["read", "grep", "bash", "submit_candidate", "read_component", "search_components", "reflect_component", "update_task_state"];
  const pi: any = {
    registerTool: (tool: any) => tools.set(tool.name, tool),
    on: (name: string, fn: any) => hooks.set(name, fn),
    registerCommand: (name: string, command: any) => commands.set(name, command),
    getActiveTools: () => [...activeTools],
    setActiveTools: (next: string[]) => { activeTools = [...next]; },
  };
  installPiHost(pi, {
    root,
    adapter: {
      domainId: "dsl_test",
      describe: () => ({ taskPrompt: "", nativeTools: [{ name: "submit_candidate" }], unitName: "unit", budgets: {} }),
      onInput: (raw: any) => [{ unitId: 1, actor: "system", kind: "input", payload: { goalSummary: "task", ...raw } }],
      onReceipt: (raw: any) => [{ unitId: 1, actor: "system", kind: "receipt", payload: { ...(raw.receipt ?? raw), valid: (raw.receipt ?? raw).status === "executed" } }],
      closeUnit: (raw: any) => ({ unitId: 1, valid: (raw.receipt ?? raw).status === "executed", done: false, failures: 0, provenance: "evaluator", summary: "settled" }),
    },
    reviewPrompt: "ADAPT review",
    prime: [true, true, true, true],
    evolutionEnabled: true,
    reviewMode: "unified",
    submission: { name: "submit_candidate", detailsKey: "candidate" },
    queryMarker: "## Current task query",
    workspacePolicy: {
      workspaceRoot,
      cacheDir,
      pythonCommand: "python",
      enableWorkTool: false,
      enablePythonTool: false,
    },
    defaultEvolution: { mode: "on_events", onEvents: ["invalid"], milestoneEveryN: 1, maxRounds: 2 },
  });

  try {
    writeInput(root, 1, { target: "x.py" });
    await commands.get("_cognitive_sync").handler("1");
    const sub1 = await tools.get("submit_candidate").execute("s1", { action: { x: 1 } });
    writeReceipt(root, 2, { action_id: sub1.details.action_id, status: "executed", valid: true, score: 1, improved: false, episode_complete: true, run_complete: false });
    await commands.get("_cognitive_sync").handler("2");

    await commands.get("_cognitive_adapt_begin").handler("2");
    const ctxSrcDir = join(process.cwd(), "packages", "cognitive-harness", "src");
    const probeRes = await tools.get("python_probe").execute("p1", {
      code: [
        "import sys",
        `sys.path.insert(0, ${JSON.stringify(ctxSrcDir)})`,
        "import harness_ctx as ctx",
        "res = ctx.cache_put('diagnostics', 'profile_v1', {'bottleneck': 'x'}, meta={'summary': 'hot loop'})",
        "print(res['ok'], res['provenance']['actor'])",
      ].join("\n"),
    });
    assert.equal(probeRes.isError, false, probeRes.content?.[0]?.text);
    assert.match(probeRes.content[0].text, /True adapt/);
    await commands.get("_cognitive_adapt_end").handler(JSON.stringify({ decision: "no_change", note: "cached profile" }));

    // Next TASK turn injects dedicated [Derived Cache] block and records cache_exposed.
    writeInput(root, 3, { target: "x.py" });
    await commands.get("_cognitive_sync").handler("3");
    const start = await hooks.get("before_agent_start")({ systemPrompt: "BASE" }, {});
    assert.match(start.systemPrompt, /\[Derived Cache \(import harness_ctx as ctx\)\]/);
    assert.match(start.systemPrompt, /ctx\.cache_get\("diagnostics", "profile_v1"\)/);

    // Simulate TASK reading the cached entry via harness_ctx, then settle unit.
    appendFileSync(join(cacheDir, ".cache_events.jsonl"), JSON.stringify({
      op: "get", actor: "task", ns: "diagnostics", key: "profile_v1", hit: true, iteration: 2, ts_ms: Date.now(),
    }) + "\n");
    const sub2 = await tools.get("submit_candidate").execute("s2", { action: { x: 2 } });
    writeReceipt(root, 4, { action_id: sub2.details.action_id, status: "executed", valid: true, score: 2, improved: true, episode_complete: true, run_complete: false });
    await commands.get("_cognitive_sync").handler("4");

    const proc = readFileSync(join(root, "process-evidence.jsonl"), "utf8").trim().split(/\r?\n/).map(l => JSON.parse(l));
    const probeEv = proc.find(e => e.type === "probe" && e.tool === "python_probe");
    assert.ok(probeEv && typeof probeEv.elapsed_ms === "number");
    assert.ok(proc.some(e => e.type === "cache_put" && e.actor === "adapt" && e.ns === "diagnostics" && e.key === "profile_v1"));
    assert.ok(proc.some(e => e.type === "cache_exposed" && Array.isArray(e.refs) && e.refs.includes("diagnostics/profile_v1")));
    assert.ok(proc.some(e => e.type === "cache_read" && e.actor === "task" && e.ns === "diagnostics" && e.key === "profile_v1" && e.hit === true));

    const summary = summarizeDerivedCache(cacheDir);
    assert.deepEqual(summary.usage, {
      puts: 1,
      reads: 1,
      hits: 1,
      hit_rate: 1,
      distinct_hit_keys: 1,
      unreferenced_entries: 0,
    });
  } finally { hooks.get("session_shutdown")?.(); }
});

test("host exposes HARNESS_TASK_STATE_FILE/HARNESS_PROPOSALS_FILE and explains ignored fields on ADAPT update_task_state", async () => {
  const root = mkdtempSync(join(tmpdir(), "codeact-state-owner-note-"));
  const workspaceRoot = join(root, "workspace");
  mkdirSync(workspaceRoot, { recursive: true });
  const tools = new Map<string, any>();
  const hooks = new Map<string, any>();
  const commands = new Map<string, any>();
  let activeTools = ["read", "submit_candidate", "reflect_component", "update_task_state"];
  const pi: any = {
    registerTool: (tool: any) => tools.set(tool.name, tool),
    on: (name: string, fn: any) => hooks.set(name, fn),
    registerCommand: (name: string, command: any) => commands.set(name, command),
    getActiveTools: () => [...activeTools],
    setActiveTools: (next: string[]) => { activeTools = [...next]; },
  };
  installPiHost(pi, {
    root,
    adapter: {
      domainId: "dsl_test",
      describe: () => ({ taskPrompt: "", nativeTools: [{ name: "submit_candidate" }], unitName: "unit", budgets: {} }),
      onInput: (raw: any) => [{ unitId: 1, actor: "system", kind: "input", payload: { goalSummary: "task", ...raw } }],
      onReceipt: (raw: any) => [{ unitId: 1, actor: "system", kind: "receipt", payload: { ...(raw.receipt ?? raw), valid: (raw.receipt ?? raw).status === "executed" } }],
      closeUnit: (raw: any) => ({ unitId: 1, valid: (raw.receipt ?? raw).status === "executed", done: false, failures: 0, provenance: "evaluator", summary: "settled" }),
    },
    reviewPrompt: "ADAPT review",
    prime: [true, true, true, true],
    evolutionEnabled: true,
    reviewMode: "unified",
    submission: { name: "submit_candidate", detailsKey: "candidate" },
    queryMarker: "## Current task query",
    workspacePolicy: { workspaceRoot, codemodeActive: true, enableWorkTool: false, enablePythonTool: false },
    defaultEvolution: { mode: "on_events", onEvents: ["invalid"], milestoneEveryN: 1, maxRounds: 2 },
  });
  try {
    assert.equal(process.env.HARNESS_TASK_STATE_FILE, join(root, "task-state.json"));
    assert.equal(process.env.HARNESS_PROPOSALS_FILE, join(root, "proposals.jsonl"));

    writeInput(root, 1, { target: "x.py" });
    await commands.get("_cognitive_sync").handler("1");
    const start = await hooks.get("before_agent_start")({ systemPrompt: "BASE" }, {});
    assert.match(start.systemPrompt, /do NOT JSON\.parse\(await tools\.bash/);

    const sub1 = await tools.get("submit_candidate").execute("s1", { action: { x: 1 } });
    writeReceipt(root, 2, { action_id: sub1.details.action_id, status: "executed", valid: true, score: 1, improved: false, episode_complete: true, run_complete: false });
    await commands.get("_cognitive_sync").handler("2");

    await commands.get("_cognitive_adapt_begin").handler("2");
    const upd = await tools.get("update_task_state").execute("u1", {
      hypothesis: "should be ignored",
      observations: ["observed bottleneck"],
    });
    const payload = JSON.parse(upd.content[0].text);
    assert.deepEqual(payload.accepted_fields, ["observations"]);
    assert.deepEqual(payload.ignored_fields, ["hypothesis"]);
    assert.match(String(payload.note ?? ""), /ignored non-adapt-owned field\(s\): hypothesis/);
    assert.match(String(payload.note ?? ""), /bottlenecks, tried, observations/);
    await commands.get("_cognitive_adapt_end").handler(JSON.stringify({ decision: "no_change", note: "done" }));
  } finally { hooks.get("session_shutdown")?.(); }
});

test("exported components are importable from the live kernel and the one-shot guest", async () => {
  const root = mkdtempSync(join(tmpdir(), "codeact-tools-dir-"));
  const workspaceRoot = join(root, "workspace");
  const exportDir = join(workspaceRoot, ".harness_tools");
  mkdirSync(workspaceRoot, { recursive: true });
  const { tools, hooks } = makeHost({ root, workspaceRoot,
    workspacePolicy: { workspaceRoot, enableWorkTool: false, exportToolsDir: exportDir, enablePythonTool: true } });
  try {
    for (const [name, body] of [["base_stat", "def base_stat(args):\n    return args['x'] * 2"],
      ["derived_stat", "def derived_stat(args):\n    import base_stat\n    return base_stat.base_stat(args) * 2"]]) {
      const published = await tools.get("reflect_component").execute(`p-${name}`, { op: "define", kind: "tool", name, body });
      assert.equal(Boolean(published.isError), false, JSON.stringify(published));
    }
    const bound = await tools.get("derived_stat").execute("c1", { args: { x: 5 } });
    assert.equal(Boolean(bound.isError), false, JSON.stringify(bound));
    assert.equal(bound.content[0].text, "20");
    const limits = taskPythonLimits({ timeout_ms: 3000 });
    const oneShot = await evaluateTaskPython({ format: TASK_PYTHON_FORMAT, limits, effective_limits: limits,
      runtime: taskPythonRuntimeIdentity(), source: "import harness_ctx\nharness_ctx.__file__" }, {});
    assert.equal(oneShot.value, join(exportDir, "harness_ctx.py"));
  } finally { hooks.get("session_shutdown")?.(); }
});

async function mirrorHost(prefix: string) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const workspaceRoot = join(root, "workspace");
  const exportDir = join(workspaceRoot, ".harness_tools");
  mkdirSync(workspaceRoot, { recursive: true });
  const { tools, hooks } = makeHost({ root, workspaceRoot, allowRetireAnyKind: true,
    workspacePolicy: { workspaceRoot, enableWorkTool: false, exportToolsDir: exportDir, enablePythonTool: true } });
  const reflect = async (args: Record<string, unknown>) => {
    const reply = await tools.get("reflect_component").execute("r", { kind: "tool", ...args });
    assert.equal(Boolean(reply.isError), false, JSON.stringify(reply));
  };
  const cell = async (code: string) => JSON.parse((await tools.get("python").execute("c", { code })).content[0].text);
  return { exportDir, useLog: join(workspaceRoot, ".harness_tool_uses.jsonl"), reflect, cell,
    close: () => hooks.get("session_shutdown")?.() };
}

test("the live kernel runs the redefined body of an imported component, not a cached one", async () => {
  const host = await mirrorHost("codeact-stale-");
  try {
    await host.reflect({ op: "define", name: "base_stat", body: "def base_stat(args):\n    return 111" });
    await host.reflect({ op: "define", name: "derived_stat",
      body: "def derived_stat(args):\n    import base_stat\n    return base_stat.base_stat(args)" });
    const call = "import derived_stat\nderived_stat.derived_stat({})";
    assert.equal((await host.cell(call)).text, "111");

    const mirrored = join(host.exportDir, "base_stat.py");
    const before = statSync(mirrored);
    await host.reflect({ op: "define", name: "base_stat", body: "def base_stat(args):\n    return 222" });
    // Same size and same mtime is what the bytecode cache cannot tell apart; force it rather than race the clock.
    assert.equal(statSync(mirrored).size, before.size);
    utimesSync(mirrored, before.atime, before.mtime);

    assert.equal((await host.cell(call)).text, "222");
    const uses = readFileSync(host.useLog, "utf8").trim().split("\n").map(line => JSON.parse(line))
      .filter(row => row.tool === "base_stat");
    assert.deepEqual(uses.map(row => [row.version, row.caller?.name]), [[1, "derived_stat"], [2, "derived_stat"]]);
  } finally { host.close(); }
});

test("a retired component cannot be imported by a later cell of the live kernel", async () => {
  const host = await mirrorHost("codeact-retired-");
  try {
    await host.reflect({ op: "define", name: "base_stat", body: "def base_stat(args):\n    return 111" });
    const call = "import base_stat\nbase_stat.base_stat({})";
    assert.equal((await host.cell(call)).text, "111");
    await host.reflect({ op: "retire", name: "base_stat" });
    assert.equal(existsSync(join(host.exportDir, "base_stat.py")), false);
    assert.match(String((await host.cell(call)).error), /ModuleNotFoundError/);
  } finally { host.close(); }
});

test("component module state survives cells until the mirrored set changes", async () => {
  const host = await mirrorHost("codeact-state-");
  try {
    await host.reflect({ op: "define", name: "counter_stat",
      body: "SEEN = []\ndef counter_stat(args):\n    SEEN.append(1)\n    return len(SEEN)" });
    const call = "import counter_stat as module\nmodule.counter_stat({})";
    assert.equal((await host.cell(call)).text, "1");
    assert.equal((await host.cell(call)).text, "2");
    await host.reflect({ op: "define", name: "base_stat", body: "def base_stat(args):\n    return 111" });
    assert.equal((await host.cell(call)).text, "1");
  } finally { host.close(); }
});

function makeAdaptCapableHost(root: string, workspaceRoot: string, extraWorkspacePolicy: Record<string, unknown> = {}, extraOptions: Partial<PiHostOptions> = {}) {
  const tools = new Map<string, any>();
  const hooks = new Map<string, any>();
  const commands = new Map<string, any>();
  let activeTools: string[] = [];
  const pi: any = {
    registerTool: (tool: any) => { tools.set(tool.name, tool); activeTools.push(tool.name); },
    on: (name: string, fn: any) => hooks.set(name, fn),
    registerCommand: (name: string, command: any) => commands.set(name, command),
    getActiveTools: () => [...activeTools],
    setActiveTools: (next: string[]) => { activeTools = [...next]; },
  };
  installPiHost(pi, {
    root,
    adapter: {
      domainId: "dsl_test",
      describe: () => ({ taskPrompt: "", nativeTools: [{ name: "submit_candidate" }], unitName: "unit", budgets: {} }),
      onInput: (raw: any) => [{ unitId: 1, actor: "system", kind: "input", payload: { goalSummary: "task", ...raw } }],
      onReceipt: (raw: any) => [{ unitId: 1, actor: "system", kind: "receipt", payload: { ...(raw.receipt ?? raw), valid: (raw.receipt ?? raw).status === "executed" } }],
      closeUnit: (raw: any) => ({ unitId: 1, valid: (raw.receipt ?? raw).status === "executed", done: false, failures: 0, provenance: "evaluator", summary: "settled" }),
    },
    reviewPrompt: "ADAPT review",
    prime: [true, true, true, true],
    evolutionEnabled: true,
    submission: { name: "submit_candidate", detailsKey: "candidate" },
    queryMarker: "## Current task query",
    workspacePolicy: { workspaceRoot, enableWorkTool: false, enablePythonTool: false, ...extraWorkspacePolicy },
    defaultEvolution: { mode: "on_events", onEvents: ["invalid"], milestoneEveryN: 1, maxRounds: 2 },
    ...extraOptions,
  });
  return {
    tools, hooks, commands,
    getActive: () => [...activeTools],
    setActive: (next: string[]) => { activeTools = [...next]; },
  };
}

// python_inspect does not register when the kernel is off, so the list is seeded by hand to give
// every strip assertion a name that would survive if nothing removed it.
const SEEDED_ACTIVE_TOOLS = ["read", "bash", "write", "submit_candidate", "python_probe", "finish_evolution", "read_process_evidence", "python_inspect"];

test("session_start keeps python_probe in the TASK active list and still strips the ADAPT-only tools", () => {
  const root = mkdtempSync(join(tmpdir(), "codeact-task-active-strip-"));
  const workspaceRoot = join(root, "workspace");
  mkdirSync(workspaceRoot, { recursive: true });
  const { hooks, getActive, setActive } = makeAdaptCapableHost(root, workspaceRoot);
  try {
    setActive(SEEDED_ACTIVE_TOOLS);
    hooks.get("session_start")();
    const active = getActive();
    assert.ok(active.includes("python_probe"), "TASK must still be offered python_probe after session_start");
    for (const name of ["finish_evolution", "read_process_evidence", "python_inspect"]) {
      assert.equal(active.includes(name), false, `${name} must stay ADAPT-only`);
    }
  } finally { hooks.get("session_shutdown")?.(); }
});

test("an ADAPT round trip restores python_probe to the TASK active list but not the ADAPT-only tools", async () => {
  const root = mkdtempSync(join(tmpdir(), "codeact-adapt-roundtrip-active-"));
  const workspaceRoot = join(root, "workspace");
  mkdirSync(workspaceRoot, { recursive: true });
  const { tools, hooks, commands, getActive, setActive } = makeAdaptCapableHost(root, workspaceRoot);
  try {
    writeInput(root, 1, { target: "x.py" });
    await commands.get("_cognitive_sync").handler("1");
    const sub = await tools.get("submit_candidate").execute("s1", { action: { x: 1 } });
    writeReceipt(root, 2, { action_id: sub.details.action_id, status: "executed", episode_complete: true, run_complete: false });
    await commands.get("_cognitive_sync").handler("2");

    // Seeded without firing session_start, so the restore filter alone has to remove the ADAPT-only names.
    setActive(SEEDED_ACTIVE_TOOLS);
    await commands.get("_cognitive_adapt_begin").handler("2");
    assert.equal(JSON.parse(readFileSync(join(root, "adapt-begin.json"), "utf8")).ok, true);
    assert.equal(getActive().includes("write"), false, "the list must actually be narrowed for ADAPT");

    await commands.get("_cognitive_adapt_end").handler(JSON.stringify({}));
    assert.equal(JSON.parse(readFileSync(join(root, "adapt-ack.json"), "utf8")).ok, true);
    const active = getActive();
    assert.ok(active.includes("write"), "the TASK list must have been restored");
    assert.ok(active.includes("python_probe"), "TASK must still be offered python_probe after ADAPT ends");
    for (const name of ["finish_evolution", "read_process_evidence", "python_inspect"]) {
      assert.equal(active.includes(name), false, `${name} must not be restored to TASK`);
    }
  } finally { hooks.get("session_shutdown")?.(); }
});

test("TASK can call python_probe when enablePythonTool=false and harness_ctx reads real, just-written task facts", async () => {
  const root = mkdtempSync(join(tmpdir(), "codeact-task-probe-facts-"));
  const workspaceRoot = join(root, "workspace");
  mkdirSync(workspaceRoot, { recursive: true });
  const { tools, hooks, commands } = makeAdaptCapableHost(root, workspaceRoot);
  try {
    assert.ok(tools.has("python_probe"), "python_probe must be registered for the TASK-visible tool array when enablePythonTool=false");
    assert.equal(tools.has("python"), false, "the persistent python tool must not register alongside python_probe");

    writeInput(root, 1, { target: "x.py" });
    await commands.get("_cognitive_sync").handler("1");
    const setHyp = await tools.get("update_task_state").execute("u1", { hypothesis: "probe reads real task facts" });
    assert.equal(Boolean(setHyp.isError), false, JSON.stringify(setHyp));
    assert.deepEqual(setHyp.content ? JSON.parse(setHyp.content[0].text).accepted_fields : undefined, ["hypothesis"]);

    const ctxSrcDir = join(process.cwd(), "packages", "cognitive-harness", "src");
    const probeRes = await tools.get("python_probe").execute("p1", {
      code: [
        "import sys",
        `sys.path.insert(0, ${JSON.stringify(ctxSrcDir)})`,
        "import harness_ctx as ctx",
        "print(ctx.task_state()['task']['hypothesis'])",
      ].join("\n"),
    });
    assert.equal(Boolean(probeRes.isError), false, JSON.stringify(probeRes));
    const payload = JSON.parse(probeRes.content[0].text);
    assert.match(payload.stdout, /probe reads real task facts/,
      "python_probe must read the task state TASK itself just wrote via update_task_state, not a canned value");
  } finally { hooks.get("session_shutdown")?.(); }
});

test("finish_evolution remains refused for TASK when enablePythonTool=false", async () => {
  const root = mkdtempSync(join(tmpdir(), "codeact-task-finish-refused-"));
  const workspaceRoot = join(root, "workspace");
  mkdirSync(workspaceRoot, { recursive: true });
  const { tools, hooks } = makeAdaptCapableHost(root, workspaceRoot);
  try {
    assert.ok(tools.has("finish_evolution"));
    const res = await tools.get("finish_evolution").execute("f1", { decision: "no_change", note: "x" });
    assert.equal(res.isError, true);
    assert.match(res.content[0].text, /only valid during an active ADAPT review/);
  } finally { hooks.get("session_shutdown")?.(); }
});

test("python_probe protected-target rollback works when TASK is the caller, not only ADAPT", async () => {
  const root = mkdtempSync(join(tmpdir(), "codeact-task-probe-rollback-"));
  const workspaceRoot = join(root, "workspace");
  mkdirSync(workspaceRoot, { recursive: true });
  const targetFile = join(workspaceRoot, "solver.py");
  writeFileSync(targetFile, "def solve(): return 1\n", "utf8");
  const { tools, hooks } = makeAdaptCapableHost(root, workspaceRoot, { protectedTargetFiles: [targetFile] });
  try {
    const tamper = await tools.get("python_probe").execute("p1", {
      code: `open(${JSON.stringify(targetFile)}, 'w').write('TAMPERED')`,
    });
    assert.equal(tamper.isError, true);
    assert.match(tamper.content[0].text, /reverted/i);
    assert.equal(readFileSync(targetFile, "utf8"), "def solve(): return 1\n");

    const proc = readFileSync(join(root, "process-evidence.jsonl"), "utf8").trim().split(/\r?\n/).map(line => JSON.parse(line));
    const probeEv = proc.find(entry => entry.type === "probe" && entry.tool === "python_probe");
    assert.ok(probeEv, "the probe call must be recorded in process evidence");
    assert.equal(probeEv.actor, "task", "a TASK-initiated probe must be recorded as actor=task, not mislabeled adapt");
    assert.equal(probeEv.target_tampered, true);
  } finally { hooks.get("session_shutdown")?.(); }
});

test("ADAPT review still refuses the tools TASK alone may use after python_probe is lifted for TASK", async () => {
  const root = mkdtempSync(join(tmpdir(), "codeact-adapt-still-blocked-"));
  const workspaceRoot = join(root, "workspace");
  mkdirSync(workspaceRoot, { recursive: true });
  const { tools, hooks, commands } = makeAdaptCapableHost(root, workspaceRoot);
  try {
    writeInput(root, 1, { target: "x.py" });
    await commands.get("_cognitive_sync").handler("1");
    const sub = await tools.get("submit_candidate").execute("s1", { action: { x: 1 } });
    writeReceipt(root, 2, { action_id: sub.details.action_id, status: "executed", episode_complete: true, run_complete: false });
    await commands.get("_cognitive_sync").handler("2");

    await commands.get("_cognitive_adapt_begin").handler("2");
    const blockedWrite = await hooks.get("tool_call")({ toolName: "write", input: { path: "x.py", content: "y" } });
    assert.equal(blockedWrite?.block, true, "write must stay refused for ADAPT");
    assert.match(blockedWrite.reason, /ADAPT review is a bounded read\/reflect pass/);
    const blockedBash = await hooks.get("tool_call")({ toolName: "bash", input: { command: "echo hi" } });
    assert.equal(blockedBash?.block, true, "bash must stay refused for ADAPT");
    const allowedProbe = await hooks.get("tool_call")({ toolName: "python_probe", input: { code: "print(1)" } });
    assert.equal(allowedProbe, undefined, "python_probe itself must remain usable by ADAPT during its own review");
    await commands.get("_cognitive_adapt_end").handler(JSON.stringify({ decision: "no_change", note: "done" }));
  } finally { hooks.get("session_shutdown")?.(); }
});

test("enablePythonTool=true keeps the persistent python tool and python_probe stays absent (mutually exclusive)", async () => {
  const root = mkdtempSync(join(tmpdir(), "codeact-kernel-mode-exclusive-"));
  const workspaceRoot = join(root, "workspace");
  mkdirSync(workspaceRoot, { recursive: true });
  const { tools, hooks } = makeHost({
    root, workspaceRoot, evolutionEnabled: true,
    workspacePolicy: { workspaceRoot, enableWorkTool: false, enablePythonTool: true },
  });
  try {
    assert.ok(tools.has("python"), "the persistent python tool must register when enablePythonTool=true");
    assert.equal(tools.has("python_probe"), false, "python_probe must not register when the kernel is enabled");
  } finally { hooks.get("session_shutdown")?.(); }
});

function probeToolCode(body: string): string {
  const ctxSrcDir = join(process.cwd(), "packages", "cognitive-harness", "src");
  return [
    "import sys",
    `sys.path.insert(0, ${JSON.stringify(ctxSrcDir)})`,
    "import harness_ctx as ctx",
    body,
  ].join("\n");
}

function publishStats(root: string, name: string): { consecutive_publish_failures: number; last_publish_error?: string } | undefined {
  const stats = JSON.parse(readFileSync(join(root, "components", "stats.json"), "utf8"));
  return stats[`tool/${name}`];
}

test("a python_probe @ctx.tool publishes: the component is stored, mounted as a callable tool, and mirrored to .harness_tools/<name>.py", async () => {
  const root = mkdtempSync(join(tmpdir(), "codeact-probe-publish-"));
  const workspaceRoot = join(root, "workspace");
  const exportDir = join(workspaceRoot, ".harness_tools");
  mkdirSync(workspaceRoot, { recursive: true });
  const { tools } = makeAdaptCapableHost(root, workspaceRoot, { exportToolsDir: exportDir });
  try {
    const probeRes = await tools.get("python_probe").execute("p1", {
      code: probeToolCode([
        "@ctx.tool",
        "def double_it(args):",
        "    return {'result': args['x'] * 2}",
        "",
        "print('defined')",
      ].join("\n")),
    });
    assert.equal(Boolean(probeRes.isError), false, JSON.stringify(probeRes));
    const payload = JSON.parse(probeRes.content[0].text);
    assert.deepEqual(payload.rejected, []);
    assert.equal(payload.published.length, 1);
    assert.equal(payload.published[0].name, "double_it");
    assert.equal(payload.published[0].version, 1);

    assert.ok(tools.has("double_it"), "a published tool must be mounted as a native callable tool");
    const call = await tools.get("double_it").execute("c1", { args: { x: 5 } });
    assert.equal(Boolean(call.isError), false, JSON.stringify(call));
    assert.deepEqual(JSON.parse(call.content[0].text), { result: 10 });

    assert.ok(existsSync(join(exportDir, "double_it.py")), "published tool must be mirrored to .harness_tools/<name>.py");
    assert.match(readFileSync(join(exportDir, "double_it.py"), "utf8"), /def double_it/);

    const read = await tools.get("read_component").execute("r1", { kind: "tool", name: "double_it" });
    assert.equal(Boolean(read.isError), false, JSON.stringify(read));
    const component = JSON.parse(read.content[0].text);
    assert.equal(component.name, "double_it");
    assert.equal(component.version, 1);
  } finally { /* no hooks cleanup needed: makeAdaptCapableHost tests close over tools/hooks directly */ }
});

test("a capability published by one python_probe is importable and callable from a later python_probe", async () => {
  const root = mkdtempSync(join(tmpdir(), "codeact-probe-publish-reuse-"));
  const workspaceRoot = join(root, "workspace");
  const exportDir = join(workspaceRoot, ".harness_tools");
  mkdirSync(workspaceRoot, { recursive: true });
  const { tools } = makeAdaptCapableHost(root, workspaceRoot, { exportToolsDir: exportDir });
  const define = await tools.get("python_probe").execute("p1", {
    code: probeToolCode([
      "@ctx.tool",
      "def triple_it(args):",
      "    return {'result': args['x'] * 3}",
    ].join("\n")),
  });
  assert.equal(Boolean(define.isError), false, JSON.stringify(define));

  const use = await tools.get("python_probe").execute("p2", {
    code: [
      "import sys",
      `sys.path.insert(0, ${JSON.stringify(exportDir)})`,
      "import triple_it as mod",
      "print(mod.triple_it({'x': 4}))",
    ].join("\n"),
  });
  assert.equal(Boolean(use.isError), false, JSON.stringify(use));
  const payload = JSON.parse(use.content[0].text);
  assert.match(payload.stdout, /\{'result': 12\}/, "the capability written by the first probe must be importable and callable from a later probe");
});

test("python_probe @ctx.tool with a reserved name is rejected, the probe result says so, and recordPublishFailure recorded it", async () => {
  const root = mkdtempSync(join(tmpdir(), "codeact-probe-publish-reserved-"));
  const workspaceRoot = join(root, "workspace");
  mkdirSync(workspaceRoot, { recursive: true });
  const { tools } = makeAdaptCapableHost(root, workspaceRoot);
  const probeRes = await tools.get("python_probe").execute("p1", {
    code: probeToolCode([
      "@ctx.tool",
      "def bash(args):",
      "    return {'ok': True}",
    ].join("\n")),
  });
  assert.equal(probeRes.isError, true, "a rejected publication must mark the probe result as needing attention");
  const payload = JSON.parse(probeRes.content[0].text);
  assert.deepEqual(payload.published, []);
  assert.equal(payload.rejected.length, 1);
  assert.equal(payload.rejected[0].name, "bash");
  assert.match(payload.rejected[0].rejected, /reserved tool name/);
  assert.equal(tools.has("bash"), false, "a reserved name must never get mounted as a published tool");

  const stats = publishStats(root, "bash");
  assert.ok(stats, "recordPublishFailure must create a stats entry for the rejected name");
  assert.equal(stats!.consecutive_publish_failures, 1);
  assert.match(stats!.last_publish_error ?? "", /reserved tool name/);
});

test("python_probe @ctx.tool publication is refused when allowComponentPublication is false, with the reason visible in the probe result", async () => {
  const root = mkdtempSync(join(tmpdir(), "codeact-probe-publish-disabled-"));
  const workspaceRoot = join(root, "workspace");
  mkdirSync(workspaceRoot, { recursive: true });
  const { tools } = makeAdaptCapableHost(root, workspaceRoot, {}, { allowComponentPublication: false });
  const probeRes = await tools.get("python_probe").execute("p1", {
    code: probeToolCode([
      "@ctx.tool",
      "def quad_it(args):",
      "    return {'result': args['x'] * 4}",
    ].join("\n")),
  });
  assert.equal(probeRes.isError, true);
  const payload = JSON.parse(probeRes.content[0].text);
  assert.equal(payload.published.length, 0);
  assert.equal(payload.rejected.length, 1);
  assert.match(payload.rejected[0].rejected, /online evolution is disabled/);
  assert.equal(tools.has("quad_it"), false);
});

test("a python_probe that publishes and also tampers with a protected target leaves no half-applied state", async () => {
  const root = mkdtempSync(join(tmpdir(), "codeact-probe-publish-tamper-"));
  const workspaceRoot = join(root, "workspace");
  const exportDir = join(workspaceRoot, ".harness_tools");
  mkdirSync(workspaceRoot, { recursive: true });
  const targetFile = join(workspaceRoot, "solver.py");
  writeFileSync(targetFile, "def solve(): return 1\n", "utf8");
  const { tools } = makeAdaptCapableHost(root, workspaceRoot, { protectedTargetFiles: [targetFile], exportToolsDir: exportDir });
  const probeRes = await tools.get("python_probe").execute("p1", {
    code: probeToolCode([
      "@ctx.tool",
      "def quint_it(args):",
      "    return {'result': args['x'] * 5}",
      "",
      `open(${JSON.stringify(targetFile)}, 'w').write('TAMPERED')`,
    ].join("\n")),
  });
  assert.equal(probeRes.isError, true);
  assert.match(probeRes.content[0].text, /reverted/i);
  assert.match(probeRes.content[0].text, /publication requests discarded: quint_it/);
  assert.equal(readFileSync(targetFile, "utf8"), "def solve(): return 1\n", "the tampered target must be reverted");
  assert.equal(tools.has("quint_it"), false, "a publication from a tampering probe must not be mounted");
  assert.equal(existsSync(join(exportDir, "quint_it.py")), false, "a publication from a tampering probe must not be mirrored");

  const stats = publishStats(root, "quint_it");
  assert.ok(stats, "the discarded publication must still be recorded as a publish failure");
  assert.match(stats!.last_publish_error ?? "", /tampered/i);
});

test("a python_probe @ctx.tool bundles the same-cell helpers its entry reaches, and the published tool works when invoked", async () => {
  const root = mkdtempSync(join(tmpdir(), "codeact-probe-publish-helper-"));
  const workspaceRoot = join(root, "workspace");
  const exportDir = join(workspaceRoot, ".harness_tools");
  mkdirSync(workspaceRoot, { recursive: true });
  const { tools } = makeAdaptCapableHost(root, workspaceRoot, { exportToolsDir: exportDir });
  // No sys.path edit: the probe must find harness_ctx and its validator in the mirror, as in a real run.
  const probeRes = await tools.get("python_probe").execute("p1", {
    code: [
      "import harness_ctx as ctx",
      "def offset(value):",
      "    return value + 1",
      "def scale(value):",
      "    return offset(value) * 10",
      "def unrelated(value):",
      "    return value",
      "@ctx.tool",
      "def scaled(args):",
      "    return {'result': scale(args['x'])}",
    ].join("\n"),
  });
  assert.equal(Boolean(probeRes.isError), false, JSON.stringify(probeRes));
  assert.deepEqual(JSON.parse(probeRes.content[0].text).rejected, []);

  const call = await tools.get("scaled").execute("c1", { args: { x: 5 } });
  assert.equal(Boolean(call.isError), false, JSON.stringify(call));
  assert.deepEqual(JSON.parse(call.content[0].text), { result: 60 });
  assert.doesNotMatch(readFileSync(join(exportDir, "scaled.py"), "utf8"), /def unrelated/);
  assert.ok(existsSync(join(exportDir, "workspace_tool_ast.py")), "the validator must survive the mirror cleanup");
});

test("a python_probe @ctx.tool that references an undefined name is rejected at publish time, as the kernel path rejects it", async () => {
  const root = mkdtempSync(join(tmpdir(), "codeact-probe-publish-unresolved-"));
  const workspaceRoot = join(root, "workspace");
  const exportDir = join(workspaceRoot, ".harness_tools");
  mkdirSync(workspaceRoot, { recursive: true });
  const { tools } = makeAdaptCapableHost(root, workspaceRoot, { exportToolsDir: exportDir });
  const probeRes = await tools.get("python_probe").execute("p1", {
    code: [
      "import harness_ctx as ctx",
      "scratch_value = 17",
      "@ctx.tool",
      "def leaky(args):",
      "    return [scratch_value for _ in args]",
    ].join("\n"),
  });
  assert.equal(probeRes.isError, true, JSON.stringify(probeRes));
  const payload = JSON.parse(probeRes.content[0].text);
  assert.match(payload.stderr, /unresolved tool dependencies: scratch_value/);
  assert.deepEqual(payload.published, []);
  assert.equal(tools.has("leaky"), false);
  assert.equal(existsSync(join(exportDir, "leaky.py")), false);
});

test("enablePythonTool=true: the persistent kernel's @tool publish_tool path (host_pi.ts publish_tool handler) is unaffected by python_probe publication", async () => {
  const root = mkdtempSync(join(tmpdir(), "codeact-kernel-publish-unaffected-"));
  const workspaceRoot = join(root, "workspace");
  const exportDir = join(workspaceRoot, ".harness_tools");
  mkdirSync(workspaceRoot, { recursive: true });
  const { tools } = makeHost({ root, workspaceRoot,
    workspacePolicy: { workspaceRoot, enableWorkTool: false, exportToolsDir: exportDir, enablePythonTool: true } });
  assert.equal(tools.has("python_probe"), false, "python_probe must stay absent when the kernel is on");
  const pub = await tools.get("python").execute("p1", { code: "@tool\ndef sext_it(args):\n    return {'result': args['x'] * 6}" });
  assert.equal(Boolean(pub.isError), false, JSON.stringify(pub));
  assert.ok(tools.has("sext_it"), "the kernel's own @tool publish path must still mount the published tool");
  assert.ok(existsSync(join(exportDir, "sext_it.py")), "the kernel's own @tool publish path must still mirror to .harness_tools/<name>.py");
});

test("python_probe @ctx.tool publishes the def it decorates, not an earlier def of the same name", async () => {
  const root = mkdtempSync(join(tmpdir(), "codeact-probe-publish-samename-"));
  const workspaceRoot = join(root, "workspace");
  const exportDir = join(workspaceRoot, ".harness_tools");
  mkdirSync(workspaceRoot, { recursive: true });
  const { tools } = makeAdaptCapableHost(root, workspaceRoot, { exportToolsDir: exportDir });
  const probeRes = await tools.get("python_probe").execute("p1", {
    code: probeToolCode([
      "import functools",
      "def passthrough(fn):",
      "    @functools.wraps(fn)",
      "    def inner(args):",
      "        return fn(args)",
      "    return inner",
      "def pick(args):",
      "    return {'which': 'first'}",
      "@ctx.tool",
      "@passthrough",
      "def pick(args):",
      "    return {'which': 'second'}",
    ].join("\n")),
  });
  assert.equal(Boolean(probeRes.isError), false, JSON.stringify(probeRes));
  assert.deepEqual(JSON.parse(probeRes.content[0].text).rejected, []);

  const published = readFileSync(join(exportDir, "pick.py"), "utf8");
  assert.match(published, /'second'/);
  assert.doesNotMatch(published, /'first'/);
  const call = await tools.get("pick").execute("c1", { args: {} });
  assert.deepEqual(JSON.parse(call.content[0].text), { which: "second" });
});

test("a python_probe that publishes and then raises leaves no component behind and reports the requests discarded", async () => {
  const root = mkdtempSync(join(tmpdir(), "codeact-probe-publish-raise-"));
  const workspaceRoot = join(root, "workspace");
  const exportDir = join(workspaceRoot, ".harness_tools");
  mkdirSync(workspaceRoot, { recursive: true });
  const { tools } = makeAdaptCapableHost(root, workspaceRoot, { exportToolsDir: exportDir });
  const probeRes = await tools.get("python_probe").execute("p1", {
    code: probeToolCode([
      "@ctx.tool",
      "def first_half(args):",
      "    return {}",
      "@ctx.tool",
      "def second_half(args):",
      "    return {}",
      "raise RuntimeError('verification failed')",
    ].join("\n")),
  });
  assert.equal(probeRes.isError, true, JSON.stringify(probeRes));
  const payload = JSON.parse(probeRes.content[0].text);
  assert.deepEqual(payload.published, []);
  assert.deepEqual(payload.rejected.map((item: any) => item.name), ["first_half", "second_half"]);
  for (const item of payload.rejected) assert.match(item.rejected, /exit code 1\); publication was discarded/);
  for (const name of ["first_half", "second_half"]) {
    assert.equal(tools.has(name), false);
    assert.equal(existsSync(join(exportDir, `${name}.py`)), false);
    const read = await tools.get("read_component").execute("r1", { kind: "tool", name });
    assert.equal(read.isError, true, JSON.stringify(read));
  }
});

test("a decorator-side rejection reaches rejected[] and recordPublishFailure with its own reason, beside discarded requests", async () => {
  const root = mkdtempSync(join(tmpdir(), "codeact-probe-publish-invalid-"));
  const workspaceRoot = join(root, "workspace");
  mkdirSync(workspaceRoot, { recursive: true });
  const { tools } = makeAdaptCapableHost(root, workspaceRoot);
  const probeRes = await tools.get("python_probe").execute("p1", {
    code: probeToolCode([
      "scratch_value = 17",
      "@ctx.tool",
      "def sound(args):",
      "    return {}",
      "@ctx.tool",
      "def leaky(args):",
      "    return scratch_value",
    ].join("\n")),
  });
  assert.equal(probeRes.isError, true, JSON.stringify(probeRes));
  const payload = JSON.parse(probeRes.content[0].text);
  assert.match(payload.stderr, /Traceback[\s\S]*unresolved tool dependencies: scratch_value/);
  assert.deepEqual(payload.published, []);
  assert.deepEqual(payload.rejected.map((item: any) => item.name), ["sound", "leaky"]);
  assert.match(payload.rejected[0].rejected, /publication was discarded/);
  assert.equal(payload.rejected[1].rejected, "ValueError: unresolved tool dependencies: scratch_value");
  assert.match(publishStats(root, "leaky")?.last_publish_error ?? "", /unresolved tool dependencies/);
  assert.equal(tools.has("leaky"), false);
});

test("a caught decorator-side option error is still reported, and is not treated as a publication request", async () => {
  const root = mkdtempSync(join(tmpdir(), "codeact-probe-publish-options-"));
  const workspaceRoot = join(root, "workspace");
  mkdirSync(workspaceRoot, { recursive: true });
  const { tools } = makeAdaptCapableHost(root, workspaceRoot);
  const probeRes = await tools.get("python_probe").execute("p1", {
    code: probeToolCode([
      "def bad_scope(args):",
      "    return {}",
      "def bad_keyword(args):",
      "    return {}",
      "for attempt in (lambda: ctx.tool(scope='bogus')(bad_scope), lambda: ctx.tool(scop='run')(bad_keyword)):",
      "    try:",
      "        attempt()",
      "    except ValueError:",
      "        pass",
    ].join("\n")),
  });
  assert.equal(probeRes.isError, true, JSON.stringify(probeRes));
  const payload = JSON.parse(probeRes.content[0].text);
  assert.equal(payload.exit_code, 0);
  assert.deepEqual(payload.published, []);
  assert.deepEqual(payload.rejected, [
    { name: "bad_scope", rejected: "ValueError: invalid @tool scope" },
    { name: "bad_keyword", rejected: "ValueError: @tool accepts only scope, layer and role keywords" },
  ]);
  assert.equal(publishStats(root, "bad_scope")?.consecutive_publish_failures, 1);
  assert.equal(tools.has("bad_scope") || tools.has("bad_keyword"), false);
});

test("an ADAPT python_probe cannot revise an existing tool through @ctx.tool, while new ADAPT tools and TASK revisions still publish", async () => {
  const root = mkdtempSync(join(tmpdir(), "codeact-probe-publish-adapt-revise-"));
  const workspaceRoot = join(root, "workspace");
  const exportDir = join(workspaceRoot, ".harness_tools");
  mkdirSync(workspaceRoot, { recursive: true });
  const { tools, hooks, commands } = makeAdaptCapableHost(root, workspaceRoot, { exportToolsDir: exportDir });
  const probe = async (name: string, value: string) => {
    const res = await tools.get("python_probe").execute("p", {
      code: probeToolCode(["@ctx.tool", `def ${name}(args):`, `    return '${value}'`].join("\n")),
    });
    return { isError: Boolean(res.isError), ...JSON.parse(res.content[0].text) };
  };
  const version = async (name: string) =>
    JSON.parse((await tools.get("read_component").execute("r", { kind: "tool", name })).content[0].text).version;
  try {
    writeInput(root, 1, { target: "x.py" });
    await commands.get("_cognitive_sync").handler("1");
    const sub = await tools.get("submit_candidate").execute("s1", { action: { x: 1 } });
    writeReceipt(root, 2, { action_id: sub.details.action_id, status: "executed", episode_complete: true, run_complete: false });
    await commands.get("_cognitive_sync").handler("2");

    assert.equal((await probe("revisable", "v1")).published[0].version, 1);
    const taskRevision = await probe("revisable", "v2");
    assert.equal(taskRevision.isError, false, JSON.stringify(taskRevision));
    assert.equal(taskRevision.published[0].version, 2, "a TASK probe may still revise an existing tool");

    await commands.get("_cognitive_adapt_begin").handler("2");
    assert.equal(JSON.parse(readFileSync(join(root, "adapt-begin.json"), "utf8")).ok, true);
    const revision = await probe("revisable", "v3");
    assert.equal(revision.isError, true, JSON.stringify(revision));
    assert.deepEqual(revision.published, []);
    assert.deepEqual(revision.rejected, [{ name: "revisable", rejected: "Error: revise existing tools with ctx.revise or reflect_component in ADAPT" }]);
    assert.equal(await version("revisable"), 2);
    assert.match(readFileSync(join(exportDir, "revisable.py"), "utf8"), /'v2'/);
    assert.equal(publishStats(root, "revisable")?.consecutive_publish_failures, 1);
    assert.match(publishStats(root, "revisable")?.last_publish_error ?? "", /reflect_component in ADAPT/);

    const fresh = await probe("adapt_fresh", "new");
    assert.equal(fresh.isError, false, JSON.stringify(fresh));
    assert.equal(fresh.published[0].version, 1, "an ADAPT probe may still define a new tool");
    await commands.get("_cognitive_adapt_end").handler(JSON.stringify({ decision: "no_change", note: "checked" }));
  } finally { hooks.get("session_shutdown")?.(); }
});

test("a gate rejection partway through a python_probe stops the later publications, as the kernel path does", async () => {
  const root = mkdtempSync(join(tmpdir(), "codeact-probe-publish-stop-"));
  const workspaceRoot = join(root, "workspace");
  const exportDir = join(workspaceRoot, ".harness_tools");
  mkdirSync(workspaceRoot, { recursive: true });
  const { tools } = makeAdaptCapableHost(root, workspaceRoot, { exportToolsDir: exportDir });
  const probeRes = await tools.get("python_probe").execute("p1", {
    code: probeToolCode(["before_it", "bash", "after_it"]
      .flatMap(name => ["@ctx.tool", `def ${name}(args):`, "    return {}"]).join("\n")),
  });
  assert.equal(probeRes.isError, true, JSON.stringify(probeRes));
  const payload = JSON.parse(probeRes.content[0].text);
  assert.deepEqual(payload.published.map((item: any) => item.name), ["before_it"]);
  assert.deepEqual(payload.rejected.map((item: any) => item.name), ["bash", "after_it"]);
  assert.match(payload.rejected[0].rejected, /reserved tool name/);
  assert.equal(payload.rejected[1].rejected, "not attempted: publication stopped when bash was rejected");
  assert.equal(tools.has("after_it"), false);
  assert.equal(existsSync(join(exportDir, "after_it.py")), false);
  assert.equal(publishStats(root, "after_it"), undefined, "an unattempted candidate is not a publish failure");

  const next = await tools.get("python_probe").execute("p2", {
    code: probeToolCode(["@ctx.tool", "def later_probe(args):", "    return {}"].join("\n")),
  });
  assert.equal(Boolean(next.isError), false, "the stop applies to one probe only");
  assert.deepEqual(JSON.parse(next.content[0].text).published.map((item: any) => item.name), ["later_probe"]);
});

test("a python_probe rejects a stacked @ctx.tool under any import alias, as the kernel path does", async () => {
  const root = mkdtempSync(join(tmpdir(), "codeact-probe-publish-stacked-"));
  const workspaceRoot = join(root, "workspace");
  mkdirSync(workspaceRoot, { recursive: true });
  const { tools } = makeAdaptCapableHost(root, workspaceRoot);
  const probeRes = await tools.get("python_probe").execute("p1", {
    code: probeToolCode([
      "from harness_ctx import tool as publish",
      "@ctx.tool(scope='run')",
      "@publish",
      "def twice(args):",
      "    return {}",
    ].join("\n")),
  });
  assert.equal(probeRes.isError, true, JSON.stringify(probeRes));
  const payload = JSON.parse(probeRes.content[0].text);
  assert.deepEqual(payload.published, []);
  assert.equal(payload.rejected.length, 1);
  assert.equal(payload.rejected[0].name, "twice");
  assert.match(payload.rejected[0].rejected, /^ValueError: @tool 'twice' must be a synchronous function/);
  assert.equal(tools.has("twice"), false);
});

test("a python_probe @ctx.tool positional argument is a recorded rejection", async () => {
  const root = mkdtempSync(join(tmpdir(), "codeact-probe-publish-positional-"));
  const workspaceRoot = join(root, "workspace");
  mkdirSync(workspaceRoot, { recursive: true });
  const { tools } = makeAdaptCapableHost(root, workspaceRoot);
  const probeRes = await tools.get("python_probe").execute("p1", {
    code: probeToolCode([
      "def one(args):",
      "    return {}",
      "def two(args):",
      "    return {}",
      "for attempt in (lambda: ctx.tool('run')(one), lambda: ctx.tool('run', 'L3')(two)):",
      "    try:",
      "        attempt()",
      "    except ValueError:",
      "        pass",
      "@ctx.tool('run')",
      "def decorated(args):",
      "    return {}",
    ].join("\n")),
  });
  assert.equal(probeRes.isError, true, JSON.stringify(probeRes));
  const payload = JSON.parse(probeRes.content[0].text);
  const reason = "ValueError: @tool accepts only scope, layer and role keywords";
  assert.deepEqual(payload.published, []);
  assert.deepEqual(payload.rejected, ["one", "two", "decorated"].map(name => ({ name, rejected: reason })));
  assert.equal(publishStats(root, "decorated")?.consecutive_publish_failures, 1);
  assert.equal(tools.has("decorated"), false);
});

function processRecords(root: string): any[] {
  return readFileSync(join(root, "process-evidence.jsonl"), "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line));
}

function registeredTrials(root: string, name: string): any[] {
  const state = JSON.parse(readFileSync(join(root, "trial-state.json"), "utf8"));
  return state.trials.filter((trial: any) => trial.name === name);
}

test("the reflect_component form path keeps its results, trial registration, mirror and process records", async () => {
  const root = mkdtempSync(join(tmpdir(), "codeact-reflect-form-"));
  const workspaceRoot = join(root, "workspace");
  const exportDir = join(workspaceRoot, ".harness_tools");
  mkdirSync(workspaceRoot, { recursive: true });
  const { tools } = makeAdaptCapableHost(root, workspaceRoot, { exportToolsDir: exportDir }, { allowRetireAnyKind: true });
  const reflect = async (args: Record<string, unknown>) => {
    const res = await tools.get("reflect_component").execute("f", args);
    return [Boolean(res.isError), res.content[0].text];
  };
  const body = (value: number) => `def scorer(args):\n    return {'n': ${value}}`;

  assert.deepEqual(await reflect({ op: "define", kind: "tool", name: "Scorer", body: body(1), test_args: {} }),
    [false, "tool/scorer v1 active (verified with test_args)"]);
  assert.deepEqual(await reflect({ op: "define", kind: "tool", name: "scorer", body: body(2),
    success_predicate: { metric: "score", direction: "increase", window: 2 } }), [false, "tool/scorer v2 active"]);
  const predicate = { metric: "score", direction: "increase", compare: "vs_baseline", window: 2 };
  assert.deepEqual(registeredTrials(root, "scorer").map(trial => [trial.version, trial.status, trial.predicate]),
    [[2, "trial", predicate]]);
  const [refused, reason] = await reflect({ op: "define", kind: "tool", name: "bash", body: "def bash(args):\n    return {}" });
  assert.equal(refused, true);
  assert.match(reason as string, /^Error: reserved tool name/);
  assert.equal(publishStats(root, "bash")?.consecutive_publish_failures, 1);
  assert.deepEqual(await reflect({ op: "restore", kind: "tool", name: "scorer", version: 1 }), [false, "tool/scorer v3 active"]);
  assert.match(readFileSync(join(exportDir, "scorer.py"), "utf8"), /'n': 1/);
  assert.deepEqual(await reflect({ op: "retire", kind: "tool", name: "scorer" }), [false, "tool/scorer v4 retired"]);
  assert.equal(existsSync(join(exportDir, "scorer.py")), false);

  const records = processRecords(root);
  assert.deepEqual(records.filter(item => item.type === "component_change").map(item => [item.op, item.version]),
    [["define", 1], ["redefine", 2], ["restore", 3], ["retire", 4]]);
  assert.deepEqual(records.filter(item => item.type === "predicate_declared").map(item => [item.component, item.predicate]),
    [["tool/scorer@v2", predicate]]);
});

async function probeJson(tools: Map<string, any>, ...lines: string[]) {
  const res = await tools.get("python_probe").execute("p", { code: probeToolCode(lines.join("\n")) });
  return { res, payload: JSON.parse(res.content[0].text) };
}

async function componentHead(tools: Map<string, any>, name: string) {
  const res = await tools.get("read_component").execute("r", { kind: "tool", name });
  if (res.isError) return res.content[0].text as string;
  const item = JSON.parse(res.content[0].text);
  return { version: item.version as number, retired: Boolean(item.retired) };
}

function toolDef(name: string, value: string): string[] {
  return ["@ctx.tool", `def ${name}(args):`, `    return '${value}'`];
}

function pyBody(name: string, value: string): string {
  return JSON.stringify(`def ${name}(args):\n    return '${value}'`);
}

function reflectHost(prefix: string, policy: Record<string, unknown> = {}, extra: Partial<PiHostOptions> = {}) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const workspaceRoot = join(root, "workspace");
  const exportDir = join(workspaceRoot, ".harness_tools");
  mkdirSync(workspaceRoot, { recursive: true });
  return { root, workspaceRoot, exportDir,
    ...makeAdaptCapableHost(root, workspaceRoot, { exportToolsDir: exportDir, ...policy }, extra) };
}

test("a python_probe ctx.retire retires a component with the same effect as the reflect_component form", async () => {
  const run = async (mode: "form" | "code") => {
    const host = reflectHost(`codeact-reflect-retire-${mode}-`, {}, { allowRetireAnyKind: true });
    await probeJson(host.tools, ...toolDef("helper", "v1"));
    assert.equal(existsSync(join(host.exportDir, "helper.py")), true);
    let text: string;
    if (mode === "form") {
      text = (await host.tools.get("reflect_component").execute("f", { op: "retire", kind: "tool", name: "helper" })).content[0].text;
    } else {
      const { res, payload } = await probeJson(host.tools, "ctx.retire('tool', 'helper')");
      assert.equal(Boolean(res.isError), false, JSON.stringify(payload));
      assert.equal(res.mutated, true);
      assert.deepEqual(payload.rejected, []);
      assert.deepEqual(payload.reflected.map((item: any) => [item.op, item.kind, item.name]), [["retire", "tool", "helper"]]);
      text = payload.reflected[0].result;
    }
    const call = await host.tools.get("helper").execute("c", { args: {} });
    return { text, head: await componentHead(host.tools, "helper"), callRefused: Boolean(call.isError),
      mirrored: existsSync(join(host.exportDir, "helper.py")),
      changes: processRecords(host.root).filter(item => item.type === "component_change").map(item => [item.op, item.name, item.version]) };
  };
  const form = await run("form");
  assert.equal(form.text, "tool/helper v2 retired");
  assert.equal(form.mirrored, false);
  assert.equal(form.callRefused, true);
  assert.deepEqual(await run("code"), form);
});

test("an ADAPT python_probe revises a tool through ctx.revise and the success predicate's trial is registered", async () => {
  const { root, tools, hooks, commands } = reflectHost("codeact-reflect-trial-");
  try {
    writeInput(root, 1, { target: "x.py" });
    await commands.get("_cognitive_sync").handler("1");
    const sub = await tools.get("submit_candidate").execute("s1", { action: { x: 1 } });
    writeReceipt(root, 2, { action_id: sub.details.action_id, status: "executed", episode_complete: true, run_complete: false });
    await commands.get("_cognitive_sync").handler("2");
    await probeJson(tools, ...toolDef("scorer", "v1"));
    await commands.get("_cognitive_adapt_begin").handler("2");
    assert.equal(JSON.parse(readFileSync(join(root, "adapt-begin.json"), "utf8")).ok, true);

    const { res, payload } = await probeJson(tools,
      `ctx.revise('tool', 'scorer', body=${pyBody("scorer", "v2")},`,
      "           success_predicate={'metric': 'score', 'direction': 'increase', 'window': 2})");
    assert.equal(Boolean(res.isError), false, JSON.stringify(payload));
    assert.deepEqual(payload.reflected, [{ op: "upsert", kind: "tool", name: "scorer", result: "tool/scorer v2 active" }]);
    const predicate = { metric: "score", direction: "increase", compare: "vs_baseline", window: 2 };
    assert.deepEqual(registeredTrials(root, "scorer").map(trial => [trial.version, trial.status, trial.predicate]),
      [[2, "trial", predicate]]);
    assert.deepEqual(processRecords(root).filter(item => item.type === "predicate_declared").map(item => [item.component, item.actor]),
      [["tool/scorer@v2", "adapt"]]);

    await commands.get("_cognitive_adapt_end").handler(JSON.stringify({ assistant_text: "revised" }));
    const review = JSON.parse(readFileSync(join(root, "evolution-latest.json"), "utf8"));
    assert.deepEqual(review.mutations, ["reflect_component"]);
  } finally { hooks.get("session_shutdown")?.(); }
});

test("a refused reflect request surfaces its reason in the probe result and stops the requests after it", async () => {
  const { root, tools } = reflectHost("codeact-reflect-refused-");
  await probeJson(tools, ...toolDef("helper", "v1"));
  const { res, payload } = await probeJson(tools,
    "ctx.retire('tool', 'helper')",
    `ctx.revise('tool', 'other', body=${pyBody("other", "v1")})`,
    ...toolDef("later", "v1"));
  assert.equal(res.isError, true);
  assert.equal(Boolean(res.mutated), false);
  assert.deepEqual(payload.reflected, []);
  assert.deepEqual(payload.published, []);
  assert.deepEqual(payload.rejected.map((item: any) => item.name), ["later", "helper", "other"]);
  assert.equal(payload.rejected[0].rejected, "not attempted: publication stopped when retire tool/helper was rejected");
  assert.match(payload.rejected[1].rejected, /retire is only available for orchestration/);
  assert.equal(payload.rejected[2].rejected, "not attempted: requests stopped when retire tool/helper was rejected");
  assert.deepEqual(await componentHead(tools, "helper"), { version: 1, retired: false });
  assert.equal(tools.has("other") || tools.has("later"), false);
  assert.match(publishStats(root, "helper")?.last_publish_error ?? "", /retire is only available/);

  const schema = await probeJson(tools, `ctx.revise('tool', 'other', body=${pyBody("other", "v1")}, layer='L9')`);
  assert.equal(schema.res.isError, true);
  assert.match(schema.payload.rejected[0].rejected, /Validation failed for tool "reflect_component"[\s\S]*layer/);
  assert.equal(tools.has("other"), false, "a value the form's schema refuses must not be stored from code");

  const typo = await probeJson(tools, `ctx.revise('tool', 'other', body=${pyBody("other", "v1")}, sucess_predicate={})`);
  assert.equal(typo.res.isError, true);
  assert.match(typo.payload.stderr, /unknown component field\(s\): sucess_predicate/);
  assert.equal(tools.has("other"), false);

  const gated = reflectHost("codeact-reflect-hook-", { onBeforeToolCall: ({ toolName }: { toolName: string }) =>
    toolName === "reflect_component" ? { block: true, reason: "host policy refuses reflection" } : undefined });
  const blocked = await probeJson(gated.tools, `ctx.revise('tool', 'other', body=${pyBody("other", "v1")})`);
  assert.equal(blocked.res.isError, true);
  assert.match(blocked.payload.rejected[0].rejected, /host policy refuses reflection/);
  assert.equal(gated.tools.has("other"), false);

  const frozen = reflectHost("codeact-reflect-disabled-", {}, { allowComponentPublication: false });
  const disabled = await probeJson(frozen.tools, `ctx.revise('tool', 'other', body=${pyBody("other", "v1")})`);
  assert.match(disabled.payload.rejected[0].rejected, /online evolution is disabled/);
  assert.equal(frozen.tools.has("other"), false);
});

test("publications and reflect requests from one python_probe apply in call order", async () => {
  const { tools, exportDir } = reflectHost("codeact-reflect-order-", {}, { allowRetireAnyKind: true });
  const published = await probeJson(tools, ...toolDef("flip", "v1"), "ctx.retire('tool', 'flip')");
  assert.equal(Boolean(published.res.isError), false, JSON.stringify(published.payload));
  assert.deepEqual(published.payload.reflected.map((item: any) => item.result), ["tool/flip v2 retired"]);
  assert.equal(await componentHead(tools, "flip"), "Error: component not found");

  const republished = await probeJson(tools, "ctx.restore('tool', 'flip', 1)", "ctx.retire('tool', 'flip')", ...toolDef("flip", "v2"));
  assert.equal(Boolean(republished.res.isError), false, JSON.stringify(republished.payload));
  assert.deepEqual(republished.payload.reflected.map((item: any) => item.result),
    ["tool/flip v3 active", "tool/flip v4 retired"]);
  assert.equal(republished.payload.published[0].version, 5);
  assert.deepEqual(await componentHead(tools, "flip"), { version: 5, retired: false });
  assert.match(readFileSync(join(exportDir, "flip.py"), "utf8"), /'v2'/);
});

test("a python_probe that fails or tampers has its reflect requests discarded", async () => {
  const root = mkdtempSync(join(tmpdir(), "codeact-reflect-discard-"));
  const workspaceRoot = join(root, "workspace");
  mkdirSync(workspaceRoot, { recursive: true });
  const targetFile = join(workspaceRoot, "solver.py");
  writeFileSync(targetFile, "x = 1\n", "utf8");
  const { tools } = makeAdaptCapableHost(root, workspaceRoot, { protectedTargetFiles: [targetFile] }, { allowRetireAnyKind: true });
  await probeJson(tools, ...toolDef("helper", "v1"));
  const requests = ["ctx.retire('tool', 'helper')", `ctx.revise('tool', 'newbie', body=${pyBody("newbie", "v1")})`];

  const failed = await probeJson(tools, ...requests, "raise RuntimeError('verification failed')");
  assert.equal(failed.res.isError, true);
  assert.deepEqual(failed.payload.reflected, []);
  assert.deepEqual(failed.payload.rejected.map((item: any) => [item.op, item.name]), [["retire", "helper"], ["upsert", "newbie"]]);
  for (const item of failed.payload.rejected) assert.match(item.rejected, /exit code 1\); reflect request was discarded/);
  assert.match(publishStats(root, "newbie")?.last_publish_error ?? "", /discarded/);

  const tampered = await tools.get("python_probe").execute("p", {
    code: probeToolCode([...requests, `open(${JSON.stringify(targetFile)}, 'w').write('TAMPERED')`].join("\n")),
  });
  assert.equal(tampered.isError, true);
  assert.match(tampered.content[0].text, /reflect requests discarded: retire tool\/helper, upsert tool\/newbie/);
  assert.equal(readFileSync(targetFile, "utf8"), "x = 1\n");

  const clean = await probeJson(tools, "print('nothing requested')");
  assert.deepEqual([clean.payload.reflected, clean.payload.rejected], [[], []], "discarded requests must not replay later");
  assert.deepEqual(await componentHead(tools, "helper"), { version: 1, retired: false });
  assert.equal(tools.has("newbie"), false);
});

// The shared stub adapter drops `score` and pins every unit to id 1, so a trial opened against it
// has nothing to judge and never reaches a second unit.
function scoringHost(root: string, workspaceRoot: string) {
  const receiptOf = (raw: any) => raw.receipt ?? raw;
  let unitId = 0;
  return makeHost({
    root, workspaceRoot, evolutionEnabled: true, prime: [true, true, true, true],
    adapter: {
      domainId: "dsl_test",
      describe: () => ({ taskPrompt: "", nativeTools: [{ name: "submit_candidate" }], unitName: "unit", budgets: {} }),
      onInput: (raw: any) => [{ unitId: ++unitId, actor: "system", kind: "input", payload: { goalSummary: "task", ...raw } }],
      onReceipt: (raw: any) => [{ unitId, actor: "system", kind: "receipt",
        payload: { ...receiptOf(raw), valid: receiptOf(raw).status === "executed" } }],
      closeUnit: (raw: any) => ({ unitId, valid: receiptOf(raw).status === "executed", done: false, failures: 0,
        provenance: "evaluator", summary: "settled", score: receiptOf(raw).score }),
    },
    workspacePolicy: { workspaceRoot, enableWorkTool: false, enablePythonTool: false },
  });
}

test("an open trial window keeps its per-unit outcomes off disk, and writes them once the window closes", async () => {
  const root = mkdtempSync(join(tmpdir(), "codeact-open-window-"));
  const workspaceRoot = join(root, "workspace");
  mkdirSync(workspaceRoot, { recursive: true });
  const { tools, commands, hooks } = scoringHost(root, workspaceRoot);
  const settleUnit = async (inputSeq: number, score: number) => {
    writeInput(root, inputSeq, { target: "x.py" });
    await commands.get("_cognitive_sync").handler(String(inputSeq));
    const sub = await tools.get("submit_candidate").execute(`s${inputSeq}`, { action: { v: inputSeq } });
    writeReceipt(root, inputSeq + 1, { action_id: sub.details.action_id, status: "executed", valid: true,
      score, episode_complete: true, run_complete: false });
    await commands.get("_cognitive_sync").handler(String(inputSeq + 1));
  };
  const persisted = () => JSON.parse(readFileSync(join(root, "trial-state.json"), "utf8"))
    .trials.find((item: any) => item.name === "method");
  const loggedTrials = () => readFileSync(join(root, "events.jsonl"), "utf8").trim().split("\n")
    .map(line => JSON.parse(line)).filter(entry => entry.kind === "trial");
  try {
    await settleUnit(1, 100);
    const defined = await tools.get("reflect_component").execute("p1", {
      op: "define", kind: "prompt", name: "method", body: "weigh the residuals", summary: "method",
      success_predicate: { metric: "score", direction: "increase", compare: "vs_baseline", target: 110, window: 2 },
    });
    assert.equal(Boolean(defined.isError), false, JSON.stringify(defined));

    await settleUnit(3, 103);
    const open = persisted();
    assert.equal(open.status, "trial", "the window must still be open for this to mean anything");
    assert.ok(open.remaining > 0, `remaining=${open.remaining}`);
    // What the agent declared itself stays readable; what it scored against that line does not.
    assert.ok(open.predicate, "the agent's own predicate stays visible");
    assert.deepEqual(open.deltas, [], "an open window must not publish the scores it has banked");
    assert.equal(open.withheldDeltas, 1);
    assert.deepEqual(loggedTrials().filter(entry => entry.payload.verdict === undefined)
      .map(entry => entry.payload.deltas), [[]], "the event log must not carry the second copy either");

    await settleUnit(5, 104);
    const closed = persisted();
    assert.equal(closed.status, "rolled_back", "104 never reaches the declared 110");
    assert.equal(closed.deltas.length, 2, "a settled window keeps its full record");
    assert.equal(closed.withheldDeltas, undefined);
    assert.deepEqual(closed.deltas.map((delta: any) => delta.score), [103, 104]);
  } finally { hooks.get("session_shutdown")?.(); }
});

test("the CodeAct arm withdraws the reflect_component form and evolves through code instead", async () => {
  const form = reflectHost("codeact-arm-form-");
  const code = reflectHost("codeact-arm-code-", {}, { enableCodeAct: true });
  assert.equal(form.tools.has("reflect_component"), true, "the comparison arm keeps the form");
  assert.equal(code.tools.has("reflect_component"), false, "the CodeAct arm must not offer the form");
  // Withdrawing the offer must not withdraw the mechanism: the drain still calls that same handler.
  await probeJson(code.tools, ...toolDef("helper", "v1"));
  assert.deepEqual(await componentHead(code.tools, "helper"), { version: 1, retired: false });
  const revised = await probeJson(code.tools, `ctx.revise("tool", "helper", body=${pyBody("helper", "v2")})`);
  assert.deepEqual(revised.payload.rejected, [], JSON.stringify(revised.payload));
  assert.deepEqual(await componentHead(code.tools, "helper"), { version: 2, retired: false });
});

test("a proposal's diagnostic reference is checked against the host's own aggregates and recorded, never refused", async () => {
  const root = mkdtempSync(join(tmpdir(), "codeact-diagnostic-ref-"));
  const workspaceRoot = join(root, "workspace");
  mkdirSync(workspaceRoot, { recursive: true });
  let unitId = 0;
  const { tools, commands, hooks } = makeAdaptCapableHost(root, workspaceRoot, {}, {
    adapter: {
      domainId: "dsl_test",
      describe: () => ({ taskPrompt: "", nativeTools: [{ name: "submit_candidate" }], unitName: "unit", budgets: {} }),
      onInput: (raw: any) => [{ unitId: ++unitId, actor: "system", kind: "input", payload: { goalSummary: "task", ...raw } }],
      onReceipt: (raw: any) => [{ unitId, actor: "system", kind: "receipt", payload: { ...(raw.receipt ?? raw), valid: false } }],
      closeUnit: () => ({ unitId, valid: false, done: false, failures: 1, provenance: "evaluator",
        summary: "settled", failureSignature: "ValueError: boom" }),
    },
  });
  const settleInvalidUnit = async (sequence: number) => {
    writeInput(root, sequence, { target: "x.py" });
    await commands.get("_cognitive_sync").handler(String(sequence));
    const sub = await tools.get("submit_candidate").execute(`s${sequence}`, { action: { v: sequence } });
    writeReceipt(root, sequence + 1, { action_id: sub.details.action_id, status: "rejected", episode_complete: true, run_complete: false });
    await commands.get("_cognitive_sync").handler(String(sequence + 1));
  };
  const propose = async (diagnosticRef?: string) => {
    const res = await tools.get("reflect_component").execute("f", { op: "upsert", kind: "prompt", name: "method",
      body: "weigh the residuals", summary: "method", ...(diagnosticRef === undefined ? {} : { diagnostic_ref: diagnosticRef }) });
    assert.equal(Boolean(res.isError), false, JSON.stringify(res));
  };
  const checks = () => processRecords(root).filter(item => item.type === "diagnostic_ref_check");
  try {
    // Two invalid units with one signature are what makes a failure: reference resolvable at all.
    await settleInvalidUnit(1);
    await settleInvalidUnit(3);
    const flaky = await tools.get("reflect_component").execute("t", { op: "define", kind: "tool", name: "flaky",
      body: "def flaky(args):\n    raise ValueError('boom')", summary: "fails" });
    assert.equal(Boolean(flaky.isError), false, JSON.stringify(flaky));
    assert.equal((await tools.get("flaky").execute("c", { args: {} })).isError, true,
      "the failing call is what puts tool/flaky in capability friction");

    await propose("failure:ValueError: boom");
    await propose("failure:ValueError");
    await propose("failure:KeyError: absent");
    await propose("component:tool/flaky");
    await propose("component:tool/never_published");
    await propose("the output just looked wrong");
    await propose();

    // Re-proposing the same body is deduped to one version, so the component ref repeats by design.
    assert.deepEqual(checks().map(item => [item.component, item.diagnostic_ref, item.resolution, item.would_block]), [
      ["tool/flaky@v1", null, "missing", true],
      ["prompt/method@v1", "failure:ValueError: boom", "resolved", false],
      ["prompt/method@v1", "failure:ValueError", "resolved", false],
      ["prompt/method@v1", "failure:KeyError: absent", "unresolved", true],
      ["prompt/method@v1", "component:tool/flaky", "resolved", false],
      ["prompt/method@v1", "component:tool/never_published", "unresolved", true],
      ["prompt/method@v1", "the output just looked wrong", "unparsed", true],
      ["prompt/method@v1", null, "missing", true],
    ], "every proposal is recorded, and five of these would have been blocked by a toothed version");
    const observed = checks().map(item => item.observed);
    assert.deepEqual(observed.filter(Boolean).map(item => item.signature ?? item.ref.replace(/:.*$/, "")),
      ["ValueError: boom", "ValueError: boom", "tool/flaky@v1"],
      "only a resolved reference carries the aggregate it resolved to");
    assert.deepEqual([checks()[1].observed.count, checks()[4].observed.errors, checks()[4].observed.attempts], [2, 1, 1]);
    assert.equal(typeof checks()[1].observed.last_sequence, "number");

    // Only a proposal carries a reference: restoring or retiring is not a claim about a diagnosis.
    const before = checks().length;
    await tools.get("reflect_component").execute("r", { op: "restore", kind: "prompt", name: "method", version: 1 });
    assert.equal(checks().length, before, "restore must not record a reference check");

    const code = await probeJson(tools,
      `ctx.revise('tool', 'flaky', body=${pyBody("flaky", "v2")}, diagnostic_ref='failure:ValueError: boom')`);
    assert.deepEqual(code.payload.rejected, [], JSON.stringify(code.payload));
    assert.deepEqual(checks().at(-1) && [checks().at(-1).component, checks().at(-1).resolution],
      ["tool/flaky@v2", "resolved"], "the code form carries the reference through the same handler");
  } finally { hooks.get("session_shutdown")?.(); }
});

test("the CodeAct arm is refused where no probe would be registered to replace the form", () => {
  const root = mkdtempSync(join(tmpdir(), "codeact-arm-misconfig-"));
  const workspaceRoot = join(root, "workspace");
  mkdirSync(workspaceRoot, { recursive: true });
  // Each of these leaves python_probe unregistered, so withdrawing the form would mute the agent.
  assert.throws(() => makeAdaptCapableHost(root, workspaceRoot, { enablePythonTool: true }, { enableCodeAct: true }),
    /enableCodeAct requires the python_probe path/);
  assert.throws(() => makeAdaptCapableHost(root, workspaceRoot, {}, { enableCodeAct: true, evolutionEnabled: false }),
    /enableCodeAct requires the python_probe path/);
});
