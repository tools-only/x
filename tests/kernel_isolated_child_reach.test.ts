import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { installFrontierPi, type FrontierPiConfig } from "../integrations/frontier_engineering/pi_extension.ts";
import { installPiHost, runNativePythonSubprocess } from "../packages/cognitive-harness/src/kernel/host_pi.ts";

// What the inner agent of consult(isolated_workdir=true) can reach from its python_probe.

const COMPILERS = ["gcc", "cc", "clang"];
const compiler = COMPILERS.find(name => spawnSync(name, ["--version"]).status === 0);

// installPiHost publishes paths through process.env, so a host installed by an earlier test would
// otherwise supply exactly the variables whose presence is being asserted here.
async function withCleanEnv(run: () => Promise<void>) {
  const saved = { ...process.env };
  for (const key of Object.keys(process.env)) {
    if (/^(HARNESS_|FRONTIER_)/i.test(key) || key.toUpperCase() === "PYTHONPATH") delete process.env[key];
  }
  try { await run(); } finally {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  }
}

function makePi() {
  const tools = new Map<string, any>();
  let active: string[] = [];
  const pi: any = {
    registerTool: (tool: any) => { tools.set(tool.name, tool); active.push(tool.name); },
    on: () => {},
    registerCommand: () => {},
    getActiveTools: () => [...active],
    setActiveTools: (next: string[]) => { active = [...next]; },
  };
  return { pi, tools };
}

function makeDirs(prefix: string) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const workspaceRoot = join(root, "workspace");
  mkdirSync(join(workspaceRoot, "work"), { recursive: true });
  writeFileSync(join(workspaceRoot, "x.py"), "def solve():\n    return 0\n");
  return { root, workspaceRoot };
}

// The same installer and config keys pi_algorithm.py uses for a real run.
function frontierHost(prefix: string) {
  const { root, workspaceRoot } = makeDirs(prefix);
  const exportDir = join(workspaceRoot, ".harness_tools");
  const stateFile = join(workspaceRoot, ".frontier_state.json");
  const dirs = { task_files: join(workspaceRoot, "task_files"), archive: join(workspaceRoot, ".archive"), output_dir: join(root, "out") };
  for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true });
  const config: FrontierPiConfig = {
    root, workspace_root: workspaceRoot, ...dirs, harness_tools: exportDir, export_tools_dir: exportDir, state_file: stateFile,
    target_name: "x.py", task_prompt: "task", candidate_ids: [], max_turns_per_iteration: 25, evolution_arm: "pure_meta",
    advisory_trials: true, trial_window: 2, enable_python_tool: false, enable_codemode: true,
  };
  const { pi, tools } = makePi();
  installFrontierPi(pi, config);
  return { root, workspaceRoot, exportDir, stateFile, tools };
}

function bareHost(prefix: string) {
  const { root, workspaceRoot } = makeDirs(prefix);
  const { pi, tools } = makePi();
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
    consultPolicy: { allowTransient: true, enableIsolatedWorkdir: true },
    workspacePolicy: { workspaceRoot, enableWorkTool: false, enablePythonTool: false },
  });
  return { root, workspaceRoot, tools };
}

type ProbeReply = { isError: boolean; stdout: string; stderr: string; exit_code: number | null; raw: string };

// Scripts the inner model to call python_probe once and then finish; returns what the inner model saw.
async function probeInIsolatedChild(tools: Map<string, any>, code: string): Promise<ProbeReply> {
  let offered: string[] = [];
  let reply: any;
  const ctx = { model: { id: "fixture", provider: "fixture" }, thinkingLevel: "off", modelRegistry: {
    streamSimple: (_model: any, request: any) => {
      offered = request.tools.map((tool: any) => tool.name);
      reply = request.messages.filter((message: any) => message.role === "toolResult").at(-1);
      const call = reply
        ? { type: "toolCall", id: "fin", name: "finish_evolution", arguments: { decision: "no_change", note: "done" } }
        : { type: "toolCall", id: "p1", name: "python_probe", arguments: { code } };
      return { result: async () => ({ stopReason: "toolUse", usage: {}, content: [call] }) };
    },
  } };
  const out = await tools.get("consult").execute("c1", { question: "probe", isolated_workdir: true }, undefined, undefined, ctx);
  assert.equal(Boolean(out.isError), false, JSON.stringify(out));
  assert.match(JSON.parse(out.content[0].text).isolated_dir, /^work\/_isolated_/, "must have run the isolated branch of consult");
  assert.deepEqual(offered, ["list_workspace_files", "read_workspace_file", "write_isolated_file", "python_probe", "finish_evolution"]);
  const raw = reply.content[0].text;
  return { isError: reply.isError, raw, ...JSON.parse(raw) };
}

test("Claim 1: under the Frontier host, the isolated child reads the parent's task_state, solutions and refuted_directions via harness_ctx", async t => {
  await withCleanEnv(async () => {
    const { tools, stateFile } = frontierHost("iso-reach-state-");
    const updated = await tools.get("update_task_state").execute("u1", { hypothesis: "PARENT-HYPOTHESIS" });
    assert.equal(Boolean(updated.isError), false, JSON.stringify(updated));
    // The state snapshot is written by the Python runner, which this test does not start.
    writeFileSync(stateFile, JSON.stringify({ iteration: 3, solutions: [{ iter: 2, sha8: "abcd1234", valid: true, score: 0.5 }] }));
    const logged = await runNativePythonSubprocess(
      "import harness_ctx as ctx\nctx.log_experiment(hypothesis='PARENT-REFUTED', lever_class='lever', verdict='refuted')");
    assert.equal(logged.exit_code, 0, logged.stderr);

    const reply = await probeInIsolatedChild(tools, [
      "import json, os",
      "import harness_ctx as ctx",
      "print(json.dumps({",
      "    'sdk_from_export_dir': os.path.samefile(os.path.dirname(ctx.__file__), os.environ['HARNESS_TOOLS_DIR']),",
      "    'hypothesis': ctx.task_state()['task']['hypothesis'],",
      "    'solutions': ctx.solutions(),",
      "    'refuted': [r['hypothesis'] for r in ctx.refuted_directions()],",
      "}))",
    ].join("\n"));
    t.diagnostic(`probe stdout: ${reply.stdout.trim()}`);
    assert.equal(reply.exit_code, 0, reply.stderr);
    assert.deepEqual(JSON.parse(reply.stdout), {
      sdk_from_export_dir: true,
      hypothesis: "PARENT-HYPOTHESIS",
      solutions: [{ iter: 2, sha8: "abcd1234", valid: true, score: 0.5 }],
      refuted: ["PARENT-REFUTED"],
    });
  });
});

test("Claim 1 condition: without exportToolsDir the child cannot import harness_ctx, though HARNESS_TASK_STATE_FILE still leads to the raw state", async t => {
  await withCleanEnv(async () => {
    const { tools } = bareHost("iso-reach-noexport-");
    const updated = await tools.get("update_task_state").execute("u1", { hypothesis: "PARENT-HYPOTHESIS" });
    assert.equal(Boolean(updated.isError), false, JSON.stringify(updated));

    const reply = await probeInIsolatedChild(tools, [
      "import json, os",
      "try:",
      "    import harness_ctx",
      "    imported = True",
      "except ModuleNotFoundError as error:",
      "    imported = str(error)",
      "raw = json.load(open(os.environ['HARNESS_TASK_STATE_FILE'], encoding='utf-8'))",
      "print(json.dumps({'imported': imported, 'raw_hypothesis': raw['task']['hypothesis']}))",
    ].join("\n"));
    t.diagnostic(`probe stdout: ${reply.stdout.trim()}`);
    assert.equal(reply.exit_code, 0, reply.stderr);
    assert.deepEqual(JSON.parse(reply.stdout), {
      imported: "No module named 'harness_ctx'",
      raw_hypothesis: "PARENT-HYPOTHESIS",
    });
  });
});

test("Claim 2: the isolated child's python_probe can run an arbitrary non-Python binary from PATH", async t => {
  await withCleanEnv(async () => {
    const { tools } = frontierHost("iso-reach-subprocess-");
    const reply = await probeInIsolatedChild(tools, [
      "import json, shutil, subprocess",
      "exe = shutil.which('node')",
      "r = subprocess.run([exe, '-e', 'console.log(6*7)'], capture_output=True, text=True)",
      "print(json.dumps({'exe': exe, 'rc': r.returncode, 'out': r.stdout.strip()}))",
    ].join("\n"));
    t.diagnostic(`probe stdout: ${reply.stdout.trim()}`);
    assert.equal(reply.exit_code, 0, reply.stderr);
    const seen = JSON.parse(reply.stdout);
    assert.match(seen.exe, /node/i);
    assert.equal(seen.rc, 0);
    assert.equal(seen.out, "42");
  });
});

test("Claim 2, compiler: the isolated child can compile a C file in its directory and run the result", {
  skip: compiler ? false : `no C compiler on PATH (tried ${COMPILERS.join(", ")})`,
}, async t => {
  await withCleanEnv(async () => {
    const { tools } = frontierHost("iso-reach-compiler-");
    const reply = await probeInIsolatedChild(tools, [
      "import json, os, subprocess",
      "open('seven.c', 'w').write('int main(void){return 7;}')",
      "exe = os.path.abspath('seven.exe')",
      `built = subprocess.run([${JSON.stringify(compiler)}, 'seven.c', '-o', exe], capture_output=True, text=True)`,
      "print(json.dumps({'build_rc': built.returncode, 'run_rc': subprocess.run([exe]).returncode}))",
    ].join("\n"));
    t.diagnostic(`compiler ${compiler}; probe stdout: ${reply.stdout.trim()}`);
    assert.equal(reply.exit_code, 0, reply.stderr);
    assert.deepEqual(JSON.parse(reply.stdout), { build_rc: 0, run_rc: 7 });
  });
});

test("the isolated child has no request-path variables: @ctx.tool, revise/restore/retire and log_experiment fail loudly", async t => {
  await withCleanEnv(async () => {
    const { root, exportDir, tools } = frontierHost("iso-reach-publish-");
    const decorated = (name: string) => `import harness_ctx as ctx\n@ctx.tool\ndef ${name}(args):\n    return {'v': 1}\n`;

    const reply = await probeInIsolatedChild(tools, [
      "import json, os",
      "import harness_ctx as ctx",
      "def plain(args): return 1",
      "errors = {}",
      "for op, call in {",
      "    'tool': lambda: ctx.tool(plain),",
      "    'log_experiment': lambda: ctx.log_experiment(hypothesis='child', verdict='refuted'),",
      "    'revise': lambda: ctx.revise('tool', 'child_tool', body='def child_tool(args):\\n    return 2'),",
      "    'restore': lambda: ctx.restore('tool', 'child_tool', 1),",
      "    'retire': lambda: ctx.retire('tool', 'child_tool'),",
      "}.items():",
      "    try:",
      "        call(); errors[op] = None",
      "    except Exception as error:",
      "        errors[op] = type(error).__name__ + ': ' + str(error)",
      "print(json.dumps({'errors': errors,",
      "    'env': sorted(k for k in os.environ if k.startswith('HARNESS_'))}))",
    ].join("\n"));
    t.diagnostic(`probe stdout: ${reply.stdout.trim()}`);
    assert.equal(reply.isError, false, reply.raw);
    assert.equal(reply.exit_code, 0, reply.stderr);
    const seen = JSON.parse(reply.stdout);

    for (const absent of ["HARNESS_PUBLISH_REQUESTS_FILE", "HARNESS_REFLECT_REQUESTS_FILE", "HARNESS_PROBE_SOURCE_FILE"]) {
      assert.equal(seen.env.includes(absent), false, `${absent} must be absent from the child`);
    }
    for (const present of ["HARNESS_ISOLATED_DIR", "HARNESS_WORKSPACE", "HARNESS_TOOLS_DIR", "HARNESS_TASK_STATE_FILE",
      "HARNESS_PROPOSALS_FILE", "HARNESS_STATE_FILE", "HARNESS_LEDGER_FILE", "HARNESS_SDK_USE_LOG"]) {
      assert.ok(seen.env.includes(present), `${present} must be inherited by the child`);
    }

    const raisedReflect = "RuntimeError: ctx.revise/restore/retire work only in the parent run's python_probe, not inside an isolated consult";
    const raisedTool = "RuntimeError: @ctx.tool works only in the parent run's python_probe, not inside an isolated consult";
    const raisedLog = "RuntimeError: ctx.log_experiment() is disabled inside an isolated consult so child experiments cannot pollute the parent ledger";
    assert.deepEqual(seen.errors, {
      tool: raisedTool,
      log_experiment: raisedLog,
      revise: raisedReflect,
      restore: raisedReflect,
      retire: raisedReflect,
    });

    assert.equal(existsSync(join(root, "probe-publish-requests.jsonl")), false);
    assert.equal(existsSync(join(root, "probe-reflect-requests.jsonl")), false);
    assert.equal(tools.has("child_tool"), false);
    assert.equal(existsSync(join(exportDir, "child_tool.py")), false);

    // Control: on the same host the same decorator publishes from the TASK python_probe.
    const control = await tools.get("python_probe").execute("p1", { code: decorated("parent_tool") });
    assert.equal(Boolean(control.isError), false, JSON.stringify(control));
    assert.equal(JSON.parse(control.content[0].text).published[0].name, "parent_tool");
    assert.ok(tools.has("parent_tool"));
    assert.match(readFileSync(join(exportDir, "parent_tool.py"), "utf8"), /def parent_tool/);
  });
});
