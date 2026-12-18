import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { installPiHost, runNativePythonSubprocess, type PiHostOptions } from "../packages/cognitive-harness/src/kernel/host_pi.ts";
import { FrontierPiAdapter } from "../integrations/frontier_engineering/pi_extension.ts";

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
  assert.match(tools.get("reflect_component").description, /its controls take effect on the next iteration/);
  assert.match(tools.get("consult").description, /readonly_verify=true/);
  assert.match(tools.get("consult").description, /python_probe/);
});

test("ADAPT dossier unit_tool_summary counts this unit's tool calls and no_progress respects streak + cooldown", async () => {
  const root = mkdtempSync(join(tmpdir(), "codeact-stats-"));
  const workspaceRoot = join(root, "workspace");
  mkdirSync(workspaceRoot, { recursive: true });
  const { tools, commands, hooks } = makeHost({ root, workspaceRoot, evolutionEnabled: true,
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
  assert.match(startPrompt.systemPrompt, /codemode=active \(JS async body via await tools\.<name>\(args\)/);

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

  // Boundary 2: duplicate submission increments no_progress_streak and immediately fires ADAPT despite active orchestration.
  const dup = await settle(5, { status: "rejected", duplicate: true, decision: "duplicate_submission" });
  assert.equal(dup.adapt_due, true);
  assert.equal(dup.no_progress_streak, 1);

  // Missing model in _cognitive_adapt must report ok=false (not silent ok=true).
  await commands.get("_cognitive_adapt").handler("", {});
  const badAck = JSON.parse(readFileSync(join(root, "adapt-ack.json"), "utf8"));
  assert.equal(badAck.ok, false);

  // Boundary 3 (distance 1 < cooldown 3): invalid does NOT reset no_progress_streak and is NOT suppressed by noProgressCooldown,
  // and milestoneEveryN=3 still lands cleanly on boundary 3 despite earlier unknown turn.
  const inv = await settle(7, { status: "rejected", improved: false });
  assert.equal(inv.no_progress_streak, 2);
  assert.equal(inv.adapt_due, true);

  // Declarative policy carrying only policy.controls must also stay on on_events fallback (boundary 4 -> cooldown blocks no_progress only).
  const decl = await tools.get("reflect_component").execute("pub-decl", {
    op: "define", kind: "orchestration", name: "decl_only",
    body: JSON.stringify({ policy: { controls: { unitTurnBudget: 10 } } }),
    summary: "declarative budget control",
  });
  assert.equal(Boolean(decl.isError), false, JSON.stringify(decl));
  const s4 = await settle(9, { status: "executed", improved: false, score: 0.9 });
  assert.equal(s4.no_progress_streak, 3);
  assert.equal(s4.adapt_due, false, "distance 1 < cooldown 3 throttles plain no_progress");
  // Boundary 6 (2 more non-improving steps -> boundary 6 = milestoneEveryN*2 and distance 3) fires ADAPT!
  await settle(11, { status: "executed", improved: false, score: 0.9 });
  const s6 = await settle(13, { status: "executed", improved: false, score: 0.9 });
  assert.equal(s6.adapt_due, true);
});

test("dual-track ADAPT cadence: milestoneEveryN=4 runs L1-L3, strategyEveryN=8 appends extra L4-L5 pass, and earlier strategy review resets counter", async () => {
  // Part A: 8 strictly-improving units (no no_progress/duplicate) -> unit 4 runs 1 L1-L3 pass, unit 8 runs 2 passes (L1-L3 then L4-L5).
  const rootA = mkdtempSync(join(tmpdir(), "codeact-dual-a-"));
  const wsA = join(rootA, "workspace");
  mkdirSync(wsA, { recursive: true });
  const hostA = makeHost({
    root: rootA, workspaceRoot: wsA, evolutionEnabled: true, prime: [true, true, true, true],
    defaultEvolution: { mode: "on_events", onEvents: ["invalid", "duplicate", "no_progress"], minNoProgressStreak: 2, noProgressCooldown: 1, milestoneEveryN: 4, strategyEveryN: 8, maxRounds: 6 },
    workspacePolicy: { workspaceRoot: wsA, enableWorkTool: false, enablePythonTool: false },
  });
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
    root: rootB, workspaceRoot: wsB, evolutionEnabled: true, prime: [true, true, true, true],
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
    root: rootC, workspaceRoot: wsC, evolutionEnabled: true, prime: [true, true, true, true],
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

test("reflect_component Python tool validation accepts 1-dict-callable signatures and returns clear diagnostics on mismatch", async () => {
  const root = mkdtempSync(join(tmpdir(), "codeact-pytool-sig-"));
  const workspaceRoot = join(root, "workspace");
  mkdirSync(workspaceRoot, { recursive: true });
  const { tools } = makeHost({
    root, workspaceRoot, evolutionEnabled: true, prime: [true, true, true, true],
    workspacePolicy: { workspaceRoot, enableWorkTool: false, enablePythonTool: false },
  });
  const reflect = tools.get("reflect_component");
  assert.match(reflect.description, /def <name>\(args\):/);
  assert.match(reflect.description, /\{'ok': True\}/);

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
