import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { installFrontierPi } from "../integrations/frontier_engineering/pi_extension.ts";

function frontier(t: TestContext) {
  const base = mkdtempSync(join(tmpdir(), "srcpath-"));
  t.after(() => rmSync(base, { force: true, recursive: true }));
  const root = join(base, "runtime");
  const workspace = join(base, "workspace");
  mkdirSync(join(workspace, "task_files"), { recursive: true });
  mkdirSync(join(workspace, "work"), { recursive: true });
  const tools = new Map<string, any>(), commands = new Map<string, any>(), hooks = new Map<string, any>();
  let activeTools: string[] | undefined;
  installFrontierPi({ registerTool: (tool: any) => tools.set(tool.name, tool), on: (name: string, fn: any) => hooks.set(name, fn),
    getActiveTools: () => activeTools ?? [...tools.keys()], setActiveTools: (names: string[]) => { activeTools = names; },
    registerCommand: (name: string, command: any) => commands.set(name, command) } as any, {
    root, workspace_root: workspace, output_dir: root, task_files: join(workspace, "task_files"), archive: join(root, "archive"),
    harness_tools: join(root, "tools"), state_file: join(root, "state.json"), target_name: "solver.py",
    task_prompt: "solve", export_tools_dir: join(root, "export"), max_turns_per_iteration: 10,
    evolution_arm: "pure_meta",
  } as any);
  const reflect = (args: Record<string, unknown>) => tools.get("reflect_component").execute("r", args);
  const rows = (file: string) => readFileSync(join(root, file), "utf8").trim().split("\n").map(line => JSON.parse(line));
  return { root, workspace, tools, commands, hooks, reflect, rows };
}

// Formerly a task that had already written and run a script had to re-type the whole body as an
// escaped JSON string to keep it, which is the friction the zero-crystallisation runs show (19 heredocs
// and no published component). source_path promotes the file the task just ran instead.
test("a workspace script the task already ran can be promoted into a callable component", async t => {
  const { workspace, tools, reflect, rows } = frontier(t);
  writeFileSync(join(workspace, "work", "analyze.py"), "def analyze(args):\n    return {'answer': 42}\n");

  const published = await reflect({ op: "define", kind: "tool", name: "analyze", summary: "promoted from the workspace",
    source_path: "work/analyze.py", scope: "run" });
  assert.ok(!published.isError, JSON.stringify(published));

  const called = await tools.get("analyze").execute("c1", { args: {} });
  assert.ok(!called.isError, JSON.stringify(called));
  assert.match(JSON.stringify(called), /42/);

  const promoted = rows("process-evidence.jsonl").findLast((event: any) => event.type === "component_source_promoted");
  assert.ok(promoted, "promotion must be recorded as process evidence");
  assert.equal(promoted.path, "work/analyze.py");
  assert.equal(promoted.name, "analyze");
});

test("source_path refuses to leave the workspace or to be combined with an inline body", async t => {
  const { workspace, reflect } = frontier(t);
  writeFileSync(join(workspace, "work", "ok.py"), "def ok(args):\n    return {}\n");

  const cases: Array<[string, Record<string, unknown>, RegExp]> = [
    // runtime/ is both outside the workspace and on denyPaths, so either guard must stop this.
    ["parent escape", { source_path: "../runtime/state.json" }, /outside workspace|blocked by workspace policy/],
    ["absolute escape", { source_path: join(workspace, "..", "runtime", "state.json") }, /outside workspace|blocked by workspace policy/],
    ["both body and source_path", { source_path: "work/ok.py", body: "def ok(args):\n    return {}\n" }, /either body or source_path/],
    ["missing file", { source_path: "work/absent.py" }, /not a readable file/],
    ["directory", { source_path: "work" }, /not a readable file/],
  ];
  for (const [label, extra, expected] of cases) {
    const got = await reflect({ op: "define", kind: "tool", name: "ok", summary: "boundary", scope: "run", ...extra });
    assert.ok(got.isError, `${label} must be rejected: ${JSON.stringify(got)}`);
    assert.match(JSON.stringify(got), expected, `${label}: ${JSON.stringify(got)}`);
  }
});

test("source_path is rejected for operations that do not carry a body", async t => {
  const { workspace, reflect } = frontier(t);
  writeFileSync(join(workspace, "work", "keep.py"), "def keep(args):\n    return {}\n");
  assert.ok(!(await reflect({ op: "define", kind: "tool", name: "keep", summary: "kept", source_path: "work/keep.py", scope: "run" })).isError);

  for (const op of ["retire", "restore"] as const) {
    const got = await reflect({ op, kind: "tool", name: "keep", source_path: "work/keep.py", ...(op === "restore" ? { version: 1 } : {}) });
    assert.ok(got.isError, `${op} with source_path must be rejected: ${JSON.stringify(got)}`);
    assert.match(JSON.stringify(got), /source_path is only valid for define, redefine or upsert/, JSON.stringify(got));
  }
});

test("source_path rejects an empty file and one larger than the publish surface accepts", async t => {
  const { workspace, reflect } = frontier(t);
  writeFileSync(join(workspace, "work", "blank.py"), "   \n\n");
  const blank = await reflect({ op: "define", kind: "tool", name: "blank", summary: "blank", source_path: "work/blank.py", scope: "run" });
  assert.ok(blank.isError, JSON.stringify(blank));
  assert.match(JSON.stringify(blank), /source_path is empty/);

  writeFileSync(join(workspace, "work", "huge.py"), `def huge(args):\n    return {}\n# ${"x".repeat(12001)}\n`);
  const huge = await reflect({ op: "define", kind: "tool", name: "huge", summary: "huge", source_path: "work/huge.py", scope: "run" });
  assert.ok(huge.isError, JSON.stringify(huge));
  assert.match(JSON.stringify(huge), /characters; a component body must stay under 12000/);
});
