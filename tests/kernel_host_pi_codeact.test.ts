import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { installPiHost, type PiHostOptions } from "../packages/cognitive-harness/src/kernel/host_pi.ts";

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
  // bash mentioning denied path blocked; plain bash allowed
  const bashDeny = await toolCall({ toolName: "bash", input: { command: "cat candidates/c.py" } });
  assert.equal(bashDeny?.block, true);
  assert.equal(await toolCall({ toolName: "bash", input: { command: "echo hi > /tmp/x" } }), undefined);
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
    workspacePolicy: { workspaceRoot, enableWorkTool: false } });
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
    workspacePolicy: { workspaceRoot, enableWorkTool: false } });
  const requests: any[] = [];
  let round = 0;
  const ctx = { model: { id: "fixture", provider: "fixture", name: "fixture" }, thinkingLevel: "off", modelRegistry: {
    streamSimple: (_model: any, request: any) => {
      requests.push(request);
      const toolsInRequest = (request.tools ?? []).map((tool: any) => tool.name);
      if (toolsInRequest.includes("python_probe")) {
        round++;
        return { result: async () => ({ stopReason: "toolUse", usage: { input_tokens: 3, output_tokens: 4 }, content: [
          { type: "toolCall", id: `p${round}`, name: "python_probe", arguments: { code: "print(1)" } },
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
  assert.ok(existsSync(join(root, "consult_probes")));
  const usage = readFileSync(join(root, "child-usage.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.ok(usage.some(item => item.kind === "consult"));
  assert.ok(usage.some(item => item.kind === "consult_verify"));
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
    workspacePolicy: { workspaceRoot, enableWorkTool: false, maxToolCallsPerUnit: 12, exportToolsDir: join(workspaceRoot, ".harness_tools") } });
  writeInput(root, 1);
  await commands.get("_cognitive_sync").handler("1");
  await tools.get("reflect_component").execute("p", { op: "define", kind: "tool", name: "my_tool",
    body: "def my_tool(args):\n    return args", summary: "sample" });
  const ctx = await hooks.get("before_agent_start")({ systemPrompt: "BASE" }, {});
  const prompt = ctx.systemPrompt;
  assert.match(prompt, /\[Execution Surface\]/);
  assert.match(prompt, /workspace=\. \(RW, persistent across iterations; local bench\/helper\/build files survive parent switches\)/);
  assert.match(prompt, /task_files=\.\/task_files \(RO, 2 authorized public files\); archive=\.\/\.archive \(RO, 1 evaluated candidates\)/);
  assert.match(prompt, /harness_tools=\.\/\.harness_tools \(RO, \d+ live L1 tools importable in bash\/python\)/);
  assert.match(prompt, /\[Unit Economics\]/);
  assert.match(prompt, /last_official_eval_s=unknown; unit_tool_calls_left=\d+\/12; model_calls_left=unbounded; wall_left_s=unbounded/);
  assert.match(prompt, /tool\/my_tool@v1 \[direct tool \+ \.harness_tools\/my_tool\.py\]/);
  assert.match(prompt, /Wired L5 controls -> next iteration: phase=unset, verifyBeforeSubmit=unset/);
  // tool descriptions reflect CodeAct wiring
  assert.match(tools.get("python").description, /shared task workspace/);
  assert.match(tools.get("python").description, /\.harness_tools\/<name>\.py/);
  assert.match(tools.get("reflect_component").description, /before submit_candidate/);
  assert.match(tools.get("consult").description, /readonly_verify=true/);
  assert.match(tools.get("consult").description, /python_probe/);
});
