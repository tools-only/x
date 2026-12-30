import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { LayeredComponents } from "../packages/cognitive-harness/src/arc_layered_components.ts";
import { PythonKernel } from "../packages/cognitive-harness/src/pi_task_python_kernel.ts";
import { TASK_PYTHON_FORMAT, evaluateTaskPython, taskPythonLimits, taskPythonRuntimeIdentity } from "../packages/cognitive-harness/src/pi_task_python.ts";
import { EvolutionGate } from "../packages/cognitive-harness/src/kernel/evolution_gate.ts";
import { createWorkspaceKernel } from "../packages/cognitive-harness/src/kernel/python_workspace.ts";

test("WASI workspace persists Python state and cannot read a host sibling file", async () => {
  const root = mkdtempSync(join(tmpdir(), "wasi-workspace-"));
  const secret = join(root, "outside.txt");
  writeFileSync(secret, "host secret");
  const { kernel } = createWorkspaceKernel(join(root, "scratch"), undefined, true);
  try {
    const evaluate = async (code: string) => (await kernel.run({ code }, async () => ({}))).result;
    assert.equal((await evaluate("value = 41\nvalue")).text, "41");
    assert.equal((await evaluate("value + 1")).text, "42");
    assert.match((await evaluate(`open(${JSON.stringify(secret)}).read()`)).error ?? "", /FileNotFoundError|PermissionError/);
    assert.equal((await evaluate("open('/scratch/test.txt', 'w').write('ok')")).text, "2");
    assert.equal((await evaluate("open('/scratch/test.txt').read()")).text, "'ok'");
  } finally { kernel.close(); }
});


test("native Windows workspace keeps Python state across calls", { skip: process.platform !== "win32" || !process.env.HARNESS_WINDOWS_SANDBOX }, async () => {
  const { kernel } = createWorkspaceKernel(mkdtempSync(join(tmpdir(), "native-workspace-")));
  try {
    const evaluate = async (code: string) => (await kernel.run({ code }, async () => ({}))).result;
    assert.equal((await evaluate("value = 41\nvalue")).text, "41");
    assert.equal((await evaluate("value + 1")).text, "42");
  } finally { kernel.kill(); }
});
test("native Windows workspace denies configured files in parent and child processes", { skip: process.platform !== "win32" || !process.env.HARNESS_WINDOWS_SANDBOX }, async () => {
  const root = mkdtempSync(join(import.meta.dirname, "workspace-denied-"));
  const privateDir = join(root, "private");
  mkdirSync(privateDir);
  const denied = join(privateDir, "private.txt");
  writeFileSync(denied, "controlled-private-value");
  assert.equal(readFileSync(denied, "utf8"), "controlled-private-value");
  const previous = process.env.HARNESS_WORKSPACE_DENY_PATHS;
  process.env.HARNESS_WORKSPACE_DENY_PATHS = JSON.stringify([privateDir]);
  let kernel: ReturnType<typeof createWorkspaceKernel>["kernel"] | undefined;
  try {
    kernel = createWorkspaceKernel(join(root, "scratch")).kernel;
    const evaluate = async (code: string) => (await kernel!.run({ code }, async () => ({}))).result;
    const blocked = await evaluate(`from pathlib import Path\nPath(${JSON.stringify(denied)}).read_text()`);
    assert.match(blocked.error ?? "", /PermissionError/, JSON.stringify(blocked));
    const child = await evaluate(`import subprocess, sys\nr = subprocess.run([sys.executable, '-I', '-c', ${JSON.stringify(`from pathlib import Path; print(Path(${JSON.stringify(denied)}).read_text())`)}], capture_output=True, text=True)\n(r.returncode != 0, 'PermissionError' in r.stderr)`);
    assert.equal(child.text, "(True, True)");
    assert.equal((await evaluate("from pathlib import Path\nPath('public.txt').write_text('allowed')\nPath('public.txt').read_text()")).text, "'allowed'");
  } finally {
    kernel?.kill();
    if (previous === undefined) delete process.env.HARNESS_WORKSPACE_DENY_PATHS;
    else process.env.HARNESS_WORKSPACE_DENY_PATHS = previous;
    try { rmSync(root, { recursive: true, force: true }); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
    }
  }
});

import { workspacePythonSource, publishWorkspaceTool, workspaceToolBindings } from "../packages/cognitive-harness/src/workspace_tool_bridge.ts";

test("a persistent workspace publishes cross-layer tools, rejects scratch dependencies and restores published heads", async () => {
  const root = mkdtempSync(join(tmpdir(), "workspace-tools-"));
  const store = new LayeredComponents(root);
  const limits = taskPythonLimits({ timeout_ms: 3000 });
  const runtime = taskPythonRuntimeIdentity();
  const kernel = new PythonKernel({ format: TASK_PYTHON_FORMAT, source: workspacePythonSource(), limits, effective_limits: limits, runtime });
  const evaluate = async (code: string) => (await kernel.run({ code, bindings: workspaceToolBindings(store.list("tool")) }, async frame => {
    const published = publishWorkspaceTool(store, frame, { runtime });
    return { result: { version: published.item.version }, unchanged: published.unchanged };
  })).result;
  try {
    const code = `import math\n@tool(scope="local", layer="L3")\ndef magnitude(args):\n    return math.sqrt(args["x"])`;
    const first = await evaluate(code + "\nmagnitude({'x': 9})");
    assert.deepEqual(first.published, ["magnitude"]);
    assert.equal(first.text, "3.0");
    assert.equal(first.invocations?.[0]?.name, "magnitude");
    assert.equal(first.invocations?.[0]?.ok, true);
    assert.deepEqual((await evaluate(code)).published, []);
    assert.deepEqual((await evaluate('@tool(scope="episode", layer="L4", role="checker")\ndef check(args):\n    return bool(args)')).published, ["check"]);
    assert.deepEqual(store.list("tool").map(({ name, layer, scope, version }) => [name, layer, scope, version]).sort(), [["check", "L4", "level", 1], ["magnitude", "L3", "level", 1]]);
    assert.match((await evaluate('scratch_value = 17\n@tool\ndef invalid(args):\n    return [scratch_value for _ in args]')).error, /unresolved tool dependencies: scratch_value/);
    assert.equal(store.current("tool", "invalid"), undefined);
    assert.equal((await evaluate("magnitude({'x': 9})")).text, "3.0");
    assert.deepEqual((await evaluate(code.replace('math.sqrt(args["x"])', 'math.sqrt(args["x"]) + 1'))).published, ["magnitude"]);
    const invoked = await evaluate("magnitude({'x': 4})");
    assert.equal(invoked.invocations?.[0]?.name, "magnitude");
    assert.equal(invoked.invocations?.[0]?.ok, true);
    const previousHash = createHash("sha256").update(store.current("tool", "magnitude")!.body).digest("hex");
    const revision = await evaluate("magnitude({'x': 4})\n" + code.replace('math.sqrt(args["x"])', 'math.sqrt(args["x"]) + 2') + "\nmagnitude({'x': 4})");
    assert.equal(revision.invocations?.[0]?.source_sha256, previousHash);
    assert.notEqual(revision.invocations?.[1]?.source_sha256, previousHash);
    assert.equal(revision.invocations?.[1]?.source_sha256, createHash("sha256").update(store.current("tool", "magnitude")!.body).digest("hex"));
    const helper = await evaluate('def positive(value):\n    return value > 0\n@tool(role="checker")\ndef helper_check(args):\n    return {"ok": positive(args["value"])}\nhelper_check({"value": 3})');
    assert.equal(helper.error, null);
    assert.deepEqual(helper.published, ["helper_check"]);
    assert.equal((await evaluate('helper_check({"value": -1})')).text, "{'ok': False}");
    const leaking = await evaluate('temporary = 3\ndef nested(value):\n    return value + temporary\n@tool\ndef reject_helper(args):\n    return nested(args["value"])');
    assert.match(leaking.error, /unresolved tool dependencies: temporary/);
    assert.equal(store.current("tool", "reject_helper"), undefined);
    const shadowed = await evaluate('def missing(value):\n    return args\n@tool\ndef reject_shadow(args):\n    return missing(args)');
    assert.match(shadowed.error, /unresolved tool dependencies: args/);
    assert.equal(store.current("tool", "reject_shadow"), undefined);
    const hidden = workspaceToolBindings([{ ...store.current("tool", "magnitude")!, status: "quarantined" }]);
    assert.deepEqual(hidden, []);
    await assert.rejects(evaluate("import os\nos._exit(1)"), /kernel process ended/);
    assert.equal(new LayeredComponents(root).current("tool", "magnitude")?.version, 3);
    assert.equal((await evaluate("magnitude({'x': 9})")).text, "5.0");
    assert.equal((await evaluate('helper_check({"value": 1})')).text, "{'ok': True}");
  } finally { kernel.close(); }
});


test("workspace tool publication binds preflight tools in the current request", async () => {
  const root = mkdtempSync(join(tmpdir(), "preflight-tools-"));
  const store = new LayeredComponents(root);
  const limits = taskPythonLimits({ timeout_ms: 3000 });
  const runtime = taskPythonRuntimeIdentity();
  const kernel = new PythonKernel({ format: TASK_PYTHON_FORMAT, source: workspacePythonSource(), limits, effective_limits: limits, runtime });
  try {
    const result = await kernel.run({ code: '@tool(role="preflight")\ndef before_submit(args):\n    return bool(args)\nbefore_submit({"ready": True})' }, async frame => {
      const published = publishWorkspaceTool(store, frame, { runtime });
      return { result: { version: published.item.version, role: published.item._host?.auto_scope?.role } };
    });
    assert.equal(result.result.error, null);
    assert.equal(store.current("tool", "before_submit")?.version, 1);
    assert.equal(store.current("tool", "before_submit")?._host?.auto_scope?.role, "preflight");
    assert.equal(result.result.invocations?.[0]?.ok, true);
    assert.equal(result.result.text, "True");
  } finally { kernel.close(); }
});

test("workspace publications share validation and rejected lineage with the evolution gate", async () => {
  const store = new LayeredComponents(mkdtempSync(join(tmpdir(), "workspace-gate-")));
  const gate = new EvolutionGate(store, { allowedLayers: ["L1", "L4"], allowedCarriers: ["tool"],
    validate: candidate => ({ ok: candidate.name !== "blocked", reason: "replay rejected" }) });
  const limits = taskPythonLimits({ timeout_ms: 3000 });
  const kernel = new PythonKernel({ format: TASK_PYTHON_FORMAT, source: workspacePythonSource(), limits, effective_limits: limits, runtime: taskPythonRuntimeIdentity() });
  const evaluate = async (code: string) => (await kernel.run({ code, bindings: workspaceToolBindings(store.list("tool")) }, async frame => {
    const result = await gate.publishWorkspace(frame);
    return { result: { version: result.item.version }, unchanged: result.unchanged };
  })).result;
  try {
    const rejected = await evaluate('@tool\ndef blocked(args):\n    return args');
    assert.match(rejected.error, /replay rejected/);
    assert.equal(store.current("tool", "blocked"), undefined);
    const published = await evaluate('def positive(x):\n    return x > 0\n@tool(layer="L4", role="preflight")\ndef check_value(args):\n    return positive(args["value"])\ncheck_value({"value": 3})');
    assert.equal(published.error, null);
    assert.equal(published.text, "True");
    assert.equal(store.current("tool", "check_value")?._host?.auto_scope?.role, "preflight");
    assert.equal((await evaluate('check_value({"value": -1})')).text, "False");
    assert.equal(store.lineageFor("tool", "check_value").length, 1);
  } finally { kernel.close(); }
});

test("kernel enforces configured transport byte budgets", async () => {
  const limits = taskPythonLimits({ input_bytes: 1024, output_bytes: 1024 });
  const kernel = new PythonKernel({ format: TASK_PYTHON_FORMAT, source: workspacePythonSource(), limits, effective_limits: limits, runtime: taskPythonRuntimeIdentity() }, undefined, true);
  try {
    await assert.rejects(kernel.run({ code: "'x' * 5000" }, async () => ({})), /output.*budget|output_bytes/);
    await assert.rejects(kernel.run({ code: "#".repeat(2000) }, async () => ({})), /input_bytes/);
  } finally { kernel.close(); }
});


test("failed cells remain inspectable for local repair without regenerating source", async () => {
  const limits = taskPythonLimits({ timeout_ms: 3000 });
  const kernel = new PythonKernel({ format: TASK_PYTHON_FORMAT, source: workspacePythonSource(), limits, effective_limits: limits, runtime: taskPythonRuntimeIdentity() });
  const evaluate = async (code: string) => (await kernel.run({ code }, async () => ({}))).result;
  try {
    const broken = "answer = (41 + 1";
    assert.match((await evaluate(broken)).error, /SyntaxError/);
    assert.equal((await evaluate("last_failed_cell['code']")).text, "'answer = (41 + 1'");
    assert.match((await evaluate("last_failed_cell['error']")).text, /SyntaxError/);
    assert.equal((await evaluate("exec(last_failed_cell['code'] + ')')\nanswer")).text, "42");
    assert.equal((await evaluate("last_failed_cell['code']")).text, "'answer = (41 + 1'");
    await assert.rejects(evaluate("import os\nos._exit(1)"), /kernel process ended/);
    assert.equal((await evaluate("last_failed_cell is None")).text, "True");
  } finally { kernel.close(); }
});

test("both isolated guests import from HARNESS_TOOLS_DIR, not from PYTHONPATH", async () => {
  const directory = mkdtempSync(join(tmpdir(), "tools-dir-"));
  writeFileSync(join(directory, "planted_component.py"), "VALUE = 7\n");
  writeFileSync(join(directory, "colorsys.py"), "SHADOWED = True\n");
  const limits = taskPythonLimits({ timeout_ms: 3000 });
  const runtime = taskPythonRuntimeIdentity();
  const program = (source: string) => ({ format: TASK_PYTHON_FORMAT, source, limits, effective_limits: limits, runtime });
  const code = "import colorsys, planted_component\n[planted_component.VALUE, hasattr(colorsys, 'rgb_to_hsv')]";
  const inKernel = async () => {
    const kernel = new PythonKernel(program(workspacePythonSource()));
    try { return (await kernel.run({ code }, async () => ({}))).result; } finally { kernel.close(); }
  };
  const previous = { HARNESS_TOOLS_DIR: process.env.HARNESS_TOOLS_DIR, PYTHONPATH: process.env.PYTHONPATH };
  try {
    process.env.HARNESS_TOOLS_DIR = directory;
    assert.equal((await inKernel()).text, "[7, True]");
    assert.deepEqual((await evaluateTaskPython(program(code), {})).value, [7, true]);
    delete process.env.HARNESS_TOOLS_DIR;
    process.env.PYTHONPATH = directory;
    assert.match((await inKernel()).error, /ModuleNotFoundError/);
    await assert.rejects(evaluateTaskPython(program(code), {}), /ModuleNotFoundError/);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
