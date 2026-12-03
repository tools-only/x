import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { LayeredPython, type LayeredConfig } from "../demo/arc_layered_python.ts";

class FakeBridge {
  row = 6; levels = 0; used = 0; levelUsed = 0; last = "";
  frame() {
    const grid = Array.from({ length: 8 }, () => Array(8).fill(0));
    grid[this.row][3] = 2;
    return { frames: [grid], state: this.levels >= 2 ? "WIN" : "NOT_FINISHED", levels_completed: this.levels, win_levels: 2,
      agent_available_actions: ["RESET", "ACTION1", "ACTION2", "ACTION6", "ACTION7"],
      action_budget: { total_used: this.used, total_maximum: 50, used: this.levelUsed, maximum: 20 },
      observation_delta: { changed_cells: 2 } };
  }
  async state() { return this.frame(); }
  async act(payload: { action: string }) {
    this.used += 1; this.levelUsed += 1; this.last = payload.action;
    if (payload.action === "ACTION1") this.row -= 1;
    if (payload.action === "RESET") this.row = 6;
    if (this.row === 4) { this.levels += 1; this.row = 6; this.levelUsed = 0; }
    return this.frame();
  }
}

const config = (extra: Partial<LayeredConfig> = {}): LayeredConfig => ({ numericGrid: true, undo: false,
  timeoutMs: 30000, outputChars: 4096, maxActionsPerCall: 16, workDir: join(mkdtempSync(join(tmpdir(), "layered-")), "work"),
  expect: true, graph: true, ...extra });

async function session(extra: Partial<LayeredConfig> = {}) {
  const bridge = new FakeBridge();
  const python = new LayeredPython(bridge as any, config(extra));
  await python.init();
  return { bridge, python };
}

test("disabling S3 hides model helpers while allowing ordinary model imports", async () => {
  const { python } = await session({ modelEnabled: false });
  try {
    const result = await python.run([
      "with open('work/model.py', 'w') as f:",
      "    f.write(\"VALUE = 17\\nHAS_HELPERS = 'plan_with_model' in globals() or 'test_world_model' in globals()\\n\")",
      "import model",
      "print(model.VALUE, model.HAS_HELPERS, 'plan_with_model' in globals(), 'test_world_model' in globals())",
    ].join("\n"));
    assert.equal(result.error, undefined);
    assert.match(result.text, /^17 False False False\b/);
  } finally { python.close(); }
});

test("win transitions preserve actual pre-action and post-action frames at a level boundary", async () => {
  const { python, bridge } = await session();
  try {
    const initial = (await bridge.state()).frames[0];
    await python.run("submit_actions(['UP', 'UP'])");
    const transitions = python.winTransitions(1);
    assert.equal(transitions.length, 2);
    assert.deepEqual(transitions[0].before, initial);
    assert.equal(transitions[0].action, "UP");
    assert.equal(transitions[1].level, 1);
    assert.deepEqual(transitions[1].after, (await bridge.state()).frames[0]);
    assert.deepEqual(python.winTransitions(2), []);
  } finally { python.close(); }
});

test("a library mounted in a cell stays callable after the next level boundary", async () => {
  const { python } = await session();
  try {
    const created = await python.run("with open('work/lib/level_probe.py', 'w') as f:\n    f.write('def level_probe(): return current_frame.level\\n')\nprint(level_probe())");
    assert.equal(created.error, undefined);
    assert.match(created.text, /^1\b/);
    await python.run("submit_actions(['UP', 'UP'])");
    const continued = await python.run("print(level_probe())");
    assert.equal(continued.error, undefined);
    assert.match(continued.text, /^2\b/);
  } finally { python.close(); }
});

test("unchanged mounted libraries restore a missing namespace binding", async () => {
  const { python } = await session();
  try {
    await python.run("with open('work/lib/level_probe.py', 'w') as f:\n    f.write('def level_probe(): return current_frame.level\\n')\ndel level_probe");
    const continued = await python.run("print(level_probe())");
    assert.equal(continued.error, undefined);
    assert.match(continued.text, /^1\b/);
  } finally { python.close(); }
});

test("same-cell level reset retires earlier names and preserves names created afterward", async () => {
  const { python } = await session();
  try {
    await python.run("old = current_frame\nreused = current_frame\nmemo['kept'] = 'evidence'");
    const crossed = await python.run([
      "scratch = current_frame",
      "submit_actions(['UP', 'UP'])",
      "print('retired', 'scratch' in globals(), 'old' in globals(), 'reused' in globals())",
      "fresh = current_frame.level",
      "reused = current_frame.level",
    ].join("\n"));
    assert.equal(crossed.error, undefined);
    assert.match(crossed.text, /retired False False False/);
    const next = await python.run("print('scratch' in globals(), fresh, reused, memo['kept'], len(history), len(all_history))");
    assert.equal(next.error, undefined);
    assert.match(next.text, /^False 2 2 evidence 1 3\b/);
  } finally { python.close(); }
});

test("trial_at uses level-local views inside an explicit whole-run prefix", async () => {
  const { python } = await session();
  try {
    await python.run("submit_actions(['UP', 'UP'])");
    await python.run("submit_actions('DOWN')");
    const checked = await python.run("def prefix_probe():\n    return current_frame.level, len(history), len(transitions), len(all_history), len(all_transitions)\nprint(trial_at(3, prefix_probe))", undefined, { forbidActions: true });
    assert.equal(checked.error, undefined);
    assert.match(checked.text, /^\(2, 2, 1, 4, 3\)/);
  } finally { python.close(); }
});

for (const preflight of [false, true]) {
  test(`publication trials a ${preflight ? "preflight" : "zero-argument"} tool at the current global observation`, async () => {
    const root = mkdtempSync(join(tmpdir(), "layered-publication-prefix-"));
    const { python, bridge } = await session({ workDir: join(root, "work") });
    const { installLayered } = await import("../demo/arc_layered_extension.ts");
    const handlers: Record<string, any> = {}, tools: Record<string, any> = {};
    const pi: any = { on: (name: string, fn: any) => { handlers[name] = fn; },
      registerTool: (tool: any) => { tools[tool.name] = tool; },
      sendMessage() {}, appendEntry() {}, getActiveTools: () => Object.keys(tools), setActiveTools() {} };
    const trials: any[] = [];
    const run = python.run.bind(python);
    python.run = async (...args: Parameters<typeof run>) => {
      const result = await run(...args);
      if (args[0].startsWith("trial_at(")) trials.push(...result.trialCalls ?? []);
      return result;
    };
    try {
      await python.run("submit_actions(['UP', 'UP'])");
      installLayered(pi, python, { root, harnessProfile: true, primeP1: true, evolution: false,
        noImage: true, boardInventory: false, consult: false, scale: 4, gridLines: false,
        contextTarget: 0, idleContinuations: 2, segmentSeconds: 600, segmentTokens: 100000,
        maxActionsPerCall: 16, outputTokens: 0, stuckAfter: 16, foldAfter: 0, compactMargin: 0,
        notebook: false, reminder: false } as any);
      await handlers.before_agent_start({}, { sessionManager: { getEntries: () => [] } });
      const code = preflight
        ? "# role: preflight\n@tool\ndef prefix_probe(frame, action):\n    return {'allow': frame.level == current_frame.level, 'level': current_frame.level}"
        : "@tool\ndef prefix_probe():\n    return {'level': current_frame.level}";
      const published = await tools.python.execute("publish", { code }, undefined, undefined, {});
      assert.equal(published.isError, undefined, JSON.stringify(published.content));
      assert.equal(trials.length, 1);
      assert.equal(trials[0].index, 2);
      assert.deepEqual(trials[0].output, preflight ? { allow: true, level: 2 } : { level: 2 });
      assert.equal(bridge.used, 2, "read-only publication never advances the environment");
    } finally { python.close(); }
  });
}

test("completion checks accept a saved frame comparison and keep tool calls read-only", async () => {
  const { python, bridge } = await session();
  try {
    assert.deepEqual(await python.runCompletionCheck("current_frame.state != 'NOT_FINISHED'"), { done: false });
    assert.deepEqual(await python.runCompletionCheck("current_frame.state == 'NOT_FINISHED'"), { done: true });
    const unsafe = await python.runCompletionCheck("submit_actions('UP')");
    assert.equal(unsafe.done, false);
    assert.match(unsafe.error ?? "", /unsupported expression/);
    assert.equal(bridge.used, 0);
  } finally { python.close(); }
});

test("environment failure is surfaced after a partial action batch", async () => {
  const { python, bridge } = await session();
  let calls = 0;
  const act = bridge.act.bind(bridge);
  bridge.act = async payload => {
    if (++calls === 2) throw new Error("EnvironmentReturnedNoFrame");
    return act(payload);
  };
  try {
    const result = await python.run('submit_actions(["UP", "DOWN"])');
    assert.equal(result.acted?.executed, 1);
    assert.match(result.environmentError ?? "", /EnvironmentReturnedNoFrame/);
  } finally { python.close(); }
});

test("capability trial_at supports pure imports and rejects direct side effects", async () => {
  const { python } = await session();
  try {
    const result = await python.run("from difflib import SequenceMatcher\ndef probe():\n    import textwrap\n    return textwrap.shorten('hello world', width=8), SequenceMatcher(None, 'a', 'a').ratio(), list(map(round, [1.2]))\nprint(trial_at(0, probe))", undefined, { forbidActions: true });
    assert.equal(result.error, undefined);
    assert.match(result.text, /1\.0/);
    const denied = await python.run("def probe():\n    import os\ntrial_at(0, probe)", undefined, { forbidActions: true });
    assert.match(denied.error ?? "", /ImportError/);
    for (const module of ["sys", "subprocess", "socket", "pathlib", "io", "importlib"]) {
      const blocked = await python.run(`def probe():\n    import ${module}\ntrial_at(0, probe)`, undefined, { forbidActions: true });
      assert.match(blocked.error ?? "", /ImportError/, module);
    }
    for (const call of ["open('x', 'w')", "eval('1')", "exec('pass')"]) {
      const blocked = await python.run(`def probe():\n    ${call}\ntrial_at(0, probe)`, undefined, { forbidActions: true });
      assert.match(blocked.error ?? "", /NameError/, call);
    }
    await python.run('submit_actions(["DOWN"])');
    const prefix = await python.run("def probe():\n    return len(transitions), len(history)\nprint(trial_at(0, probe))", undefined, { forbidActions: true });
    assert.match(prefix.text, /\(0, 1\)/);
  } finally { python.close(); }
});

test("trial_at reports successful and caught failing calls as kernel evidence", async () => {
  const { python } = await session();
  try {
    await python.run('submit_actions(["DOWN"])');
    const result = await python.run("def good():\n    return len(transitions)\ndef bad():\n    raise ValueError('invalid')\nprint(trial_at(0, good))\ntry:\n    trial_at(0, bad)\nexcept ValueError:\n    pass", undefined, { forbidActions: true });
    assert.equal(result.error, undefined);
    assert.deepEqual(result.trialCalls, [
      { name: "good", index: 0, ok: true, value: "0" },
      { name: "bad", index: 0, ok: false, error: "ValueError" },
    ]);
  } finally { python.close(); }
});

test("runtimeTypeCard and introspective errors reach callers", async () => {
  const { python } = await session();
  try {
    const result = await python.run("current_frame.grid.tobytes()");
    assert.ok(result.typeCard && result.typeCard.length <= 600);
    assert.match(result.typeCard, /list\[list\[int\]\]/);
    assert.match(result.error ?? "", /hint: list has no 'tobytes'/);
    const typo = await python.run("transistions");
    assert.match(typo.error ?? "", /similar=.*transitions/);
    await python.run('submit_actions(["DOWN"])');
    const checked = await python.validateMemoryChecks([{ id: "bad", expr: "t.action.get('x')" }]);
    assert.match(checked.bad.error ?? "", /hint: str has no 'get'/);
  } finally { python.close(); }
});

test("runtimeTypeCard introspects non-ARC objects", () => {
  const script = `from pathlib import Path
source = Path('demo/arc_layered_prelude.py').read_text(encoding='utf8').split('\\n_req = input')[0]
ns = {}
exec(compile(source, 'prelude', 'exec'), ns)
class FakeObs:
    text = 'room'
    inventory = ['key']
    score = 1.5
card = ns['_build_type_card']({'observation': FakeObs()})
print(card)
assert len(card) <= 600
assert 'FakeObs' in card and 'inventory: list[str]' in card and 'score: float' in card
`;
  const result = spawnSync("python", ["-c", script], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
});

test("Phase 1 trial sees the recorded prefix and parent cannot publish", async () => {
  const { python } = await session();
  try {
    await python.run('submit_actions(["UP"])');
    const trial = await python.run("def probe():\n    return len(transitions), len(history), current_frame.step\nprint(trial_at(0, probe))", undefined, { forbidActions: true });
    assert.equal(trial.error, undefined);
    assert.match(trial.text, /\(0, 1, 0\)/);
    const denied = await python.run("@tool\ndef scan():\n    return 1", undefined, { parentReadonlyTools: true });
    assert.match(denied.error ?? denied.text, /Only boundary evolution/);
    assert.deepEqual(denied.decoratedTools, []);
  } finally {
    python.close();
  }
});

test("trial_at accepts a mounted callable tool without reading future transitions", async () => {
  const { python } = await session();
  try {
    await python.run('submit_actions(["DOWN"])');
    const created = await python.run('@tool\ndef prefix_probe():\n    return len(transitions)', undefined, { forbidActions: true });
    assert.equal(created.error, undefined);
    const trial = await python.run('print(trial_at(0, prefix_probe))', undefined, { forbidActions: true });
    assert.equal(trial.error, undefined);
    assert.match(trial.text, /0/);
  } finally { python.close(); }
});

test("failed tool creation leaves no mounted or saved tool", async () => {
  const workDir = join(mkdtempSync(join(tmpdir(), "layered-failed-tool-")), "work");
  const { python } = await session({ workDir });
  try {
    const result = await python.run('@tool\ndef broken_probe():\n    return 1\n1 / 0', undefined, { forbidActions: true });
    assert.match(result.error ?? "", /ZeroDivisionError/);
    assert.deepEqual(result.decoratedTools, []);
    assert.equal(existsSync(join(workDir, "lib", "broken_probe.py")), false);
    const after = await python.run('print("broken_probe" in globals())', undefined, { forbidActions: true });
    assert.match(after.text, /False/);
  } finally { python.close(); }
});

test("mouse recommendation is attributed to the following matching action", async () => {
  const { python } = await session();
  try {
    const created = await python.run('@tool\ndef choose_mouse():\n    return {"recommended_actions": [{"action": "MOUSE", "x": 1, "y": 2}]}', undefined, { forbidActions: true });
    assert.equal(created.error, undefined);
    await python.run('choose_mouse()', undefined, { parentReadonlyTools: true });
    const result = await python.run('submit_actions({"action":"MOUSE","x":1,"y":2}, expect=(2,2))', undefined, { parentReadonlyTools: true });
    assert.equal(result.steps?.[0]?.branch_handoff?.comparable, true);
    assert.equal(result.steps?.[0]?.branch_handoff?.matched, true);
    assert.equal(result.steps?.[0]?.branch_handoff?.aligned, true);
  } finally { python.close(); }
});

test("tool plan records the executed prefix and a later mismatch", async () => {
  const { python } = await session();
  try {
    const created = await python.run('@tool\ndef plan_steps():\n    return {"recommended_actions": ["UP", "UP", "DOWN"]}', undefined, { forbidActions: true });
    assert.equal(created.error, undefined);
    await python.run('plan_steps()', undefined, { parentReadonlyTools: true });
    const result = await python.run('submit_actions(["UP", "DOWN"], expect=(2,2))', undefined, { parentReadonlyTools: true });
    assert.equal(result.steps?.[0]?.branch_handoff?.matched, true);
    assert.equal(result.steps?.[0]?.branch_handoff?.plan_index, 0);
    assert.equal(result.steps?.[1]?.branch_handoff?.matched, false);
    assert.equal(result.steps?.[1]?.branch_handoff?.plan_index, 1);
  } finally { python.close(); }
});

test("candidate verify check reports historical errors without replacing live memory checks", async () => {
  const { python } = await session();
  try {
    await python.run('submit_actions(["DOWN"])');
    await python.syncMemoryChecks([{ id: "live/rule", expr: "True" }]);
    const result = await python.validateMemoryChecks([{ id: "candidate/rule", expr: "t.missing_field > 0" }]);
    assert.match(result["candidate/rule"].error ?? "", /AttributeError/);
    assert.ok(python.memoryCheckStats["live/rule"]);
    assert.equal(python.memoryCheckStats["candidate/rule"], undefined);
  } finally { python.close(); }
});

test("Phase 1 audit publishes a read-only branch probe and the next real action updates its evidence", async () => {
  const { python } = await session();
  try {
    await python.run('submit_actions(["DOWN"])');
    const audit = await python.run([
      "@tool",
      "def attempted():",
      "    return {'branch_action': 'UP', 'tried': [t.action for t in transitions]}",
      "print(trial_at(0, attempted.attempted)['tried'])",
    ].join("\n"), undefined, { forbidActions: true });
    assert.equal(audit.error, undefined);
    assert.deepEqual(audit.decoratedTools, ["attempted"]);
    assert.match(audit.text, /\[\]/);
    const parent = { parentReadonlyTools: true };
    const before = await python.run("print(attempted.attempted())", undefined, parent);
    assert.match(before.text, /\['DOWN'\]/);
    const repeat = await python.run('submit_actions(["DOWN"], expect=(0, 0))', undefined, parent);
    assert.equal(repeat.steps?.[0]?.branch_handoff?.aligned, false);
    assert.equal(repeat.steps?.[0]?.branch_handoff?.repeat_mismatch, true);
    await python.run("attempted.attempted()", undefined, parent);
    const next = await python.run('submit_actions(["UP"], expect=(2, 2))', undefined, parent);
    assert.deepEqual(next.acted?.actions, ["UP"]);
    assert.equal(next.steps?.[0]?.branch_handoff?.aligned, true);
    const after = await python.run("print(attempted.attempted())", undefined, parent);
    assert.match(after.text, /'DOWN', 'UP'/);
  } finally {
    python.close();
  }
});

test("agent library module returns a value and reloads its revised source in the WASI kernel", async () => {
  const workDir = join(mkdtempSync(join(tmpdir(), "layered-bound-")), "work");
  mkdirSync(join(workDir, "lib"), { recursive: true });
  const path = join(workDir, "lib", "measure.py");
  writeFileSync(path, "def measure(args):\n    return args['value'] * 2\n");
  const { python } = await session({ workDir });
  try {
    assert.match((await python.run("print(repr(measure.measure({'value': 7})))")).text, /14/);
    writeFileSync(path, "def measure(args):\n    return args['value'] * 3\n");
    assert.match((await python.run("print(repr(measure.measure({'value': 7})))")).text, /21/);
  } finally { python.close(); }
});

test("repeated ineffective clicks report a region count", async () => {
  const { python } = await session();
  const first = await python.run("submit_actions({'action':'MOUSE','x':0,'y':0})");
  const second = await python.run("submit_actions({'action':'MOUSE','x':1,'y':0})");
  python.close();
  assert.doesNotMatch(first.text, /ineffective clicks in this region/);
  assert.match(second.text, /ineffective clicks in this region: 2/);
});

test("variables refresh inside the same call after submit_actions", async () => {
  const { python } = await session();
  const out = await python.run("before = current_frame.ascii\nr = submit_actions('UP')\nprint(before != current_frame.ascii, last_action, len(history), previous_frame.ascii == before)\nprint(valid_actions)");
  python.close();
  assert.match(out.text, /^True UP 2 True/);
  assert.match(out.text, /\['UP', 'DOWN', 'MOUSE'\]/);
  assert.equal(out.acted?.executed, 1);
  assert.match(out.text, /\[env\] executed 1 \(UP\)/);
});

test("a level change stops the batch and later submits in the same call", async () => {
  const { python } = await session();
  const out = await python.run("a = submit_actions(['UP'] * 5)\nb = submit_actions('UP')\nprint(a['executed_count'], a['stop_reason'], b['executed_count'], b['stop_reason'])");
  assert.match(out.text, /^2 level_change 0 previous_level_change/);
  assert.equal(out.acted?.level_changed, true);
  const next = await python.run("submit_actions('UP')['executed_count'], current_frame.level");
  python.close();
  assert.match(next.text, /^\(1, 2\)/);
});

test("explicit UNDO option exposes the action while default remains hidden", async () => {
  const hidden = await session();
  const enabled = await session({ undo: true });
  try {
    assert.ok(!hidden.python.state().valid_actions.includes("UNDO"));
    assert.ok(enabled.python.state().valid_actions.includes("UNDO"));
  } finally { hidden.python.close(); enabled.python.close(); }
});

test("consecutive RESET calls execute and disabled UNDO is refused", async () => {
  const { python, bridge } = await session();
  try {
    const first = await python.run("submit_actions('RESET')['executed_count']");
    const second = await python.run("submit_actions('RESET')['executed_count']");
    const undo = await python.run("print(submit_actions('UNDO')['stop_reason'])");
    assert.match(first.text, /^1/);
    assert.match(second.text, /^1/);
    assert.match(undo.text, /^UNDO is not available/);
    assert.equal(bridge.used, 2);
  } finally { python.close(); }
});

test("output is truncated with a marker; errors keep only user frames", async () => {
  const { python } = await session();
  const out = await python.run("print('x' * 5000)");
  const failed = await python.run("def f():\n    return 1 / 0\nf()");
  python.close();
  assert.equal(out.truncated, true);
  assert.match(out.text, /\[\d+ chars omitted from the middle\]/);
  assert.ok(out.text.length <= 4096);
  assert.match(failed.text, /ZeroDivisionError/);
  assert.doesNotMatch(failed.text, /prelude|kernel/);
});

test("large print output retains the result, action receipt and budget", async () => {
  const { python } = await session();
  try {
    const out = await python.run("print('A' * 6000)\nsubmit_actions('UP')\nresult = {'key': 'critical'}");
    assert.equal(out.truncated, true);
    assert.match(out.text, /'key': 'critical'/);
    assert.match(out.text, /\[env\] executed 1 \(UP\)/);
    assert.match(out.text, /\[output truncated:/);
    assert.ok(out.text.length <= 4096, `output exceeded budget: ${out.text.length}`);
  } finally { python.close(); }
});

test("open() reaches work/ only", async () => {
  const { python } = await session();
  const dir = (python as any).workDir as string;
  const out = await python.run([
    "with open('work/notes.md', 'w') as f: f.write('hello')",
    "with open('notes.md', 'a') as f: f.write(' world')",
    "print(open('work/notes.md').read())",
    "for bad in ['../escape.txt', 'C:/Windows/x.txt', 'work/../../x', '../harness/components/memory/current/v1.json']:",
    "    try:\n        open(bad, 'w').close()\n    except PermissionError as e:\n        print('denied')",
    "try:\n    open('missing.txt')\nexcept FileNotFoundError:\n    print('missing')",
  ].join("\n"));
  python.close();
  assert.match(out.text, /^hello world\ndenied\ndenied\ndenied\ndenied\nmissing/);
  assert.equal(readFileSync(join(dir, "notes.md"), "utf8"), "hello world");
});

test("os.makedirs under work/ is a no-op and nested writes work", async () => {
  const { python } = await session();
  const dir = (python as any).workDir as string;
  const out = await python.run([
    "import os",
    "os.makedirs('work/claims', exist_ok=True)",
    "os.mkdir('work/claims')",
    "with open('work/claims/rule.py', 'w') as f: f.write('def check(transition):\\n    return None\\n')",
    "print(open('work/claims/rule.py').read().splitlines()[0])",
  ].join("\n"));
  python.close();
  assert.match(out.text, /^def check\(transition\):/);
  assert.match(readFileSync(join(dir, "claims", "rule.py"), "utf8"), /return None/);
});

test("a work file is loaded before an action later in the same Python call", async () => {
  const { python } = await session();
  const out = await python.run([
    "with open('work/claims/current.py', 'w') as f:",
    "    f.write('def check(t):\\n    return t.action == \\\"UP\\\"\\n')",
    "submit_actions('UP')",
  ].join("\n"));
  python.close();
  assert.match(out.text, /loaded claims\/current/);
  assert.deepEqual(out.steps?.[0]?.claims_held, ["current"]);
});

test("an updated library module is used in the same call and attributed to the action", async () => {
  const { python } = await session();
  const out = await python.run([
    "with open('work/lib/choice.py', 'w') as f: f.write('def pick():\\n    return \\\"UP\\\"\\n')",
    "plan = choice.pick()",
    "submit_actions(plan)",
  ].join("\n"));
  python.close();
  assert.match(out.text, /loaded lib\/choice/);
  assert.equal(out.steps?.[0]?.source, "assisted_lib/choice");
});

test("sparse predictions score changed cells and report per-level evidence", async () => {
  const { python } = await session();
  const out = await python.run([
    "with open('work/model.py', 'w') as f:",
    "    f.write('def predict(frame, action):\\n    return {} if action == \"DOWN\" else {(4, 3): 2}\\n')",
    "submit_actions(['UP', 'DOWN'], stop_on_noop=False)",
  ].join("\n"));
  const report = await python.run("print(harness_state['model']['by_level'])");
  python.close();
  assert.equal(out.steps?.[0]?.predict_off, 3);
  assert.equal(out.steps?.[1]?.predict_off, 0);
  assert.match(report.text, /'1': \{'tested': 2, 'correct': 1\}/);
});

test("world model replay reports the first real mismatch and does not count missing evidence as a pass", async () => {
  const workDir = join(mkdtempSync(join(tmpdir(), "layered-model-replay-")), "work");
  const { python } = await session({ workDir });
  const model = [
    "def initial_state(frame): return tuple(tuple(row) for row in frame.grid)",
    "def step(state, action): return (state[1:] + state[:1], 'ok') if action == 'UP' else (state, 'ok')",
    "def render(state): return state",
  ].join("\n");
  try {
    assert.match((await python.run("print(test_world_model())")).text, /'passed': False.*'checked': 0/);
    writeFileSync(join(workDir, "model.py"), model);
    assert.match((await python.run("print(test_world_model())")).text, /'passed': False.*'checked': 0/);
    await python.run("submit_actions('UP')");
    assert.match((await python.run("print(test_world_model())")).text, /'passed': True.*'checked': 1.*'exact': 1/);
    writeFileSync(join(workDir, "model.py"), model.replace("state[1:] + state[:1]", "state"));
    const mismatch = await python.run("print(test_world_model())");
    assert.match(mismatch.text, /'passed': False.*'checked': 1.*'first_mismatch': \{'step': 1, 'action': 'UP', 'diff_count': 2/);
    assert.match(mismatch.text, /'sample_diffs': \[/);
  } finally { python.close(); }
});

test("model readiness expires when the recorded history advances without revalidation", async () => {
  const { python } = await session();
  try {
    await python.run("with open('work/model.py', 'w') as f:\n    f.write(\"def initial_state(frame): return tuple(tuple(row) for row in frame.grid)\\ndef step(state, action): return state, 'ok'\\ndef render(state): return state\\n\")\nsubmit_actions('DOWN', use_model_guard=False)\nprint(test_world_model())");
    assert.equal((python.capabilitySnapshot().model as any)?.verified, true);
    await python.run("submit_actions('DOWN', use_model_guard=False)");
    assert.equal((python.capabilitySnapshot().model as any)?.verified, false);
  } finally { python.close(); }
});

test("world model replay starts anew after RESET on the same level", async () => {
  const workDir = join(mkdtempSync(join(tmpdir(), "layered-model-reset-")), "work");
  const { python } = await session({ workDir });
  writeFileSync(join(workDir, "model.py"), [
    "def initial_state(frame): return tuple(tuple(row) for row in frame.grid)",
    "def step(state, action): return (state, 'ok')",
    "def render(state): return state",
  ].join("\n"));
  try {
    await python.run("submit_actions('UP', use_model_guard=False)");
    assert.match((await python.run("print(test_world_model())")).text, /'passed': False.*'first_mismatch': \{'step': 1/);
    await python.run("submit_actions('RESET', use_model_guard=False)");
    assert.match((await python.run("print(test_world_model())")).text, /'passed': False.*'checked': 0/);
    await python.run("submit_actions('DOWN', use_model_guard=False)");
    assert.match((await python.run("print(test_world_model())")).text, /'passed': True.*'checked': 1/);
  } finally { python.close(); }
});

test("world model mismatch stops an action batch at its first contradicted frame", async () => {
  const workDir = join(mkdtempSync(join(tmpdir(), "layered-model-stop-")), "work");
  const { python, bridge } = await session({ workDir });
  writeFileSync(join(workDir, "model.py"), [
    "def initial_state(frame): return tuple(tuple(row) for row in frame.grid)",
    "def step(state, action): return (state, 'ok')",
    "def render(state): return state",
  ].join("\n"));
  try {
    await python.run("submit_actions('DOWN')");
    assert.match((await python.run("print(test_world_model())")).text, /'passed': True/);
    const stopped = await python.run("print(submit_actions(['UP', 'UP'], stop_on_noop=False))");
    assert.equal(bridge.used, 2);
    assert.equal(stopped.acted?.executed, 1);
    assert.equal(stopped.acted?.stop_reason, "world_model_mismatch");
    assert.match(stopped.text, /world_model_mismatch.*diff_count=/);
  } finally { python.close(); }
});

for (const terminal of ["level_change", "WIN", "GAME_OVER"]) {
  test(`direct prediction guard accepts an exact frame on ${terminal}`, async () => {
    const workDir = join(mkdtempSync(join(tmpdir(), "layered-direct-terminal-")), "work");
    const { python, bridge } = await session({ workDir });
    writeFileSync(join(workDir, "model.py"), "def predict(frame, action): return frame.grid\n");
    try {
      await python.run("submit_actions('DOWN')");
      assert.match((await python.run("print(test_world_model())")).text, /'passed': True/);
      const act = bridge.act.bind(bridge);
      bridge.act = async payload => {
        const frame = await act(payload);
        return { ...frame, state: terminal === "level_change" ? "NOT_FINISHED" : terminal,
          levels_completed: terminal === "WIN" ? 2 : terminal === "level_change" ? 1 : 0 };
      };
      const stopped = await python.run("print(submit_actions('DOWN'))");
      assert.equal(stopped.error, undefined);
      assert.equal(stopped.acted?.executed, 1);
      assert.equal(stopped.acted?.stop_reason, terminal === "WIN" ? "win" : terminal === "GAME_OVER" ? "game_over" : "level_change");
      assert.doesNotMatch(stopped.text, /world_model_mismatch/);
      assert.equal(bridge.used, 2);
    } finally { python.close(); }
  });
}

test("direct prediction guard still rejects an incorrect terminal frame", async () => {
  const workDir = join(mkdtempSync(join(tmpdir(), "layered-direct-mismatch-")), "work");
  const { python, bridge } = await session({ workDir });
  writeFileSync(join(workDir, "model.py"), "def predict(frame, action): return frame.grid\n");
  try {
    await python.run("submit_actions('DOWN')");
    assert.match((await python.run("print(test_world_model())")).text, /'passed': True/);
    const act = bridge.act.bind(bridge);
    bridge.act = async payload => ({ ...await act(payload), state: "GAME_OVER" });
    const stopped = await python.run("print(submit_actions('UP'))");
    assert.equal(stopped.acted?.stop_reason, "world_model_mismatch");
    assert.match(stopped.text, /diff_count=2/);
  } finally { python.close(); }
});

test("world model unknown permits one probe and a stale model cannot keep its old guard", async () => {
  const workDir = join(mkdtempSync(join(tmpdir(), "layered-model-unknown-")), "work");
  const { python, bridge } = await session({ workDir });
  const model = [
    "def initial_state(frame): return tuple(tuple(row) for row in frame.grid)",
    "def step(state, action):",
    "    if action == 'UP': return (state, 'unknown')",
    "    return (state, 'ok')",
    "def render(state): return state",
  ].join("\n");
  writeFileSync(join(workDir, "model.py"), model);
  try {
    await python.run("submit_actions('DOWN')");
    assert.match((await python.run("print(test_world_model())")).text, /'passed': True/);
    const unknown = await python.run("print(submit_actions(['UP', 'DOWN'], stop_on_noop=False))");
    assert.equal(unknown.acted?.executed, 1);
    assert.equal(unknown.acted?.stop_reason, "world_model_unknown");
    assert.equal(bridge.used, 2);
    writeFileSync(join(workDir, "model.py"), model.replace("return (state, 'ok')", "return (state[1:] + state[:1], 'ok')"));
    const afterEdit = await python.run("print(test_world_model())");
    assert.match(afterEdit.text, /'passed': False/);
    const bypass = await python.run("print(submit_actions('UP', use_model_guard=False))");
    assert.equal(bypass.acted?.executed, 1);
    assert.equal(bridge.used, 3);
  } finally { python.close(); }
});

test("bounded world model search returns an Agent-chosen plan without environment actions", async () => {
  const workDir = join(mkdtempSync(join(tmpdir(), "layered-model-bfs-")), "work");
  const { python, bridge } = await session({ workDir });
  writeFileSync(join(workDir, "model.py"), [
    "def initial_state(frame): return (tuple(tuple(row) for row in frame.grid), 0)",
    "def step(state, action):",
    "    grid, count = state",
    "    return ((grid, count + 1), 'win' if count > 0 else 'ok') if action == 'UP' else (state, 'ok')",
    "def render(state): return state[0]",
  ].join("\n"));
  try {
    await python.run("submit_actions('DOWN')");
    const report = await python.run("print(test_world_model()); print(plan_with_model(max_nodes=20, timeout_s=1))");
    assert.match(report.text, /'passed': True/);
    assert.match(report.text, /'found': True.*'actions': \['UP', 'UP'\]/);
    assert.equal(bridge.used, 1);
    const limited = await python.run("print(plan_with_model(max_nodes=1, max_depth=1, timeout_s=1))");
    assert.match(limited.text, /'found': False.*'reason': 'node_limit'/);
    assert.equal(bridge.used, 1);
  } finally { python.close(); }
});

for (const existing of [false, true]) {
  test(`world model planner uses ${existing ? "revised" : "new"} model written in the same cell`, async () => {
    const workDir = join(mkdtempSync(join(tmpdir(), "layered-model-live-")), "work");
    const { python, bridge } = await session({ workDir });
    const source = [
      "def initial_state(frame): return tuple(tuple(row) for row in frame.grid)",
      "def step(state, action): return (state, 'win' if action == 'UP' else 'ok')",
      "def render(state): return state",
    ].join("\n");
    if (existing) writeFileSync(join(workDir, "model.py"), source.replace("'win' if action == 'UP' else 'ok'", "'ok'"));
    try {
      await python.run("submit_actions('DOWN')");
      const planned = await python.run(`with open('work/model.py', 'w') as f:\n    f.write(${JSON.stringify(source)})\nprint(plan_with_model(max_nodes=20, timeout_s=2))`);
      assert.equal(planned.error, undefined);
      assert.match(planned.text, /'found': True.*'actions': \['UP'\]/);
      assert.equal(bridge.used, 1, "search never executes the plan");
    } finally { python.close(); }
  });
}

test("world model planner reloads a dependency revised in the same cell", async () => {
  const workDir = join(mkdtempSync(join(tmpdir(), "layered-model-dependency-")), "work");
  const { python, bridge } = await session({ workDir });
  mkdirSync(join(workDir, "lib"), { recursive: true });
  writeFileSync(join(workDir, "lib", "horizon.py"), "HORIZON = 2\n");
  writeFileSync(join(workDir, "model.py"), [
    "import horizon",
    "def initial_state(frame): return (tuple(tuple(row) for row in frame.grid), 0)",
    "def step(state, action):",
    "    grid, count = state",
    "    return ((grid, count + 1), 'win' if count + 1 >= horizon.HORIZON else 'ok') if action == 'UP' else (state, 'ok')",
    "def render(state): return state[0]",
  ].join("\n"));
  try {
    await python.run("submit_actions('DOWN')");
    const planned = await python.run("with open('work/lib/horizon.py', 'w') as f:\n    f.write('HORIZON = 1\\n')\nprint(plan_with_model(max_nodes=20, timeout_s=2))");
    assert.equal(planned.error, undefined);
    assert.match(planned.text, /'found': True.*'actions': \['UP'\]/);
    assert.equal(bridge.used, 1);
  } finally { python.close(); }
});

test("a timed out world model search leaves the main Python kernel usable", async () => {
  const workDir = join(mkdtempSync(join(tmpdir(), "layered-model-timeout-")), "work");
  const { python } = await session({ workDir });
  writeFileSync(join(workDir, "model.py"), [
    "import time",
    "def initial_state(frame): return tuple(tuple(row) for row in frame.grid)",
    "def step(state, action):",
    "    if action == 'UP': time.sleep(60)",
    "    return (state, 'ok')",
    "def render(state): return state",
    "def candidate_actions(state): return ['UP']",
  ].join("\n"));
  try {
    await python.run("submit_actions('DOWN')");
    const started = Date.now();
    const timed = await python.run("print(plan_with_model(timeout_s=0.1))");
    assert.ok(Date.now() - started < 8000);
    assert.match(timed.text, /'reason': 'timeout'/);
    assert.match((await python.run("print(17)")).text, /17/);
  } finally { python.close(); }
});

test("a repeated unchanged action lists tried and untried discrete actions", async () => {
  const { python } = await session();
  await python.run("submit_actions('DOWN', stop_on_noop=False)");
  await python.run("submit_actions('DOWN', stop_on_noop=False)");
  const third = await python.run("print(submit_actions('DOWN', stop_on_noop=False)['lines'])");
  python.close();
  assert.match(third.text, /from this board: tried=.*DOWN.*untried valid=.*UP/);
});

test("editing a dependency updates an already imported library in the same call", async () => {
  const { python } = await session();
  const first = await python.run([
    "with open('work/lib/base.py', 'w') as f: f.write('VALUE = 1\\n')",
    "with open('work/lib/derived.py', 'w') as f: f.write('import base\\ndef read():\\n    return base.VALUE\\n')",
    "print(derived.read())",
  ].join("\n"));
  const second = await python.run([
    "with open('work/lib/base.py', 'w') as f: f.write('VALUE = 2\\n')",
    "print(derived.read())",
  ].join("\n"));
  python.close();
  assert.match(first.text, /^1/);
  assert.match(second.text, /^2/);
});

test("a malformed claim reports the load error in its writing call and actions continue", async () => {
  const { python } = await session();
  const out = await python.run([
    "with open('work/claims/bad.py', 'w') as f: f.write('def check(:\\n')",
    "submit_actions('UP')",
  ].join("\n"));
  python.close();
  assert.match(out.text, /claims\/bad failed to load: SyntaxError/);
  assert.equal(out.acted?.executed, 1);
});

test("three failed edits to one claim produce one cost note", async () => {
  const { python } = await session();
  const write = (n: number) => `with open('work/claims/bad.py', 'w') as f: f.write('def check(: # ${n}\\n')`;
  await python.run(write(1));
  await python.run(write(2));
  const third = await python.run(write(3));
  const next = await python.run("print('continue')");
  python.close();
  assert.match(third.text, /failed three consecutive edits/);
  assert.doesNotMatch(next.text, /failed three consecutive edits/);
});

test("the host back-tests work/model.py and reports the hit rate", async () => {
  const { python } = await session();
  const out = await python.run([
    "with open('work/model.py', 'w') as f: f.write('def predict(frame, action):\\n    return frame.grid\\n')",
    "submit_actions(['UP', 'UP'])",
    "print('ran')",
  ].join("\n"));
  assert.match(out.text, /ran/);
  await python.run("pass");
  assert.equal(python.gradient().model, "0/2");
  const next = await python.run("m = harness_state['model']\nprint(m['tested'], m['correct'] < m['tested'])");
  python.close();
  assert.match(next.text, /^2 True/);
});

test("namespace persists across calls and actions", async () => {
  const kept = await session();
  await kept.python.run("x = 41");
  const persisted = await kept.python.run("x + 1");
  kept.python.close();
  assert.match(persisted.text, /^42/);
  const acted = await session({ numericGrid: false });
  await acted.python.run("x = 41; submit_actions('UP')");
  const next = await acted.python.run("print(x, len(history), len(transitions))\ntry:\n    current_frame.grid\nexcept AttributeError:\n    print('no grid')");
  acted.python.close();
  assert.match(next.text, /^41 2 1\nno grid/);
});

test("segmentation, diff and frames_of", async () => {
  const { python } = await session();
  const out = await python.run([
    "seg = current_frame.segmentation",
    "dot = [n for n in seg['nodes'] if n['color'] == 'g'][0]",
    "print(len(seg['nodes']), dot['pixels'], dot['boundary'], seg['nodes'][0]['children'], len(seg['adjacency_list']))",
    "submit_actions('UP')",
    "d = diff(previous_frame, current_frame)",
    "print(d['count'], d['bbox'], len(frames_of(1)), current_frame.ascii((5, 2, 6, 5)))",
  ].join("\n"));
  python.close();
  assert.match(out.text, /^2 1 \[\[6, 3\], \[6, 4\], \[7, 4\], \[7, 3\]\] \[1\] 1\n2 \(5, 3, 6, 3\) 1 WgW/);
});

test("a Python compute timeout returns an error and retains live names and history", async () => {
  const { python } = await session({ timeoutMs: 300, hardGraceMs: 500 });
  try {
    await python.run("x = 42\ndef helper(): return x + 1\nsubmit_actions('UP')");
    const timedOut = await python.run("while True: pass");
    assert.match(timedOut.error ?? "", /CellTimeoutError.*compute soft-timeout/);
    assert.equal(timedOut.kernelRestarted, undefined);
    const after = await python.run("print(x, helper(), len(history), last_action)");
    assert.equal(after.error, undefined);
    assert.match(after.text, /^42 43 2 UP/);
  } finally { python.close(); }
});

test("a hard timeout restores memo and mounted tools with a recovery notice", async () => {
  const workDir = join(mkdtempSync(join(tmpdir(), "layered-memo-")), "work");
  mkdirSync(join(workDir, "lib"), { recursive: true });
  writeFileSync(join(workDir, "lib", "scanner.py"), "def scanner(): return 7\n");
  const { python } = await session({ timeoutMs: 300, hardGraceMs: 150, workDir });
  try {
    const saved = await python.run("memo['progress'] = [1, 2]");
    assert.equal(saved.error, undefined);
    assert.deepEqual(JSON.parse(readFileSync(join(workDir, ".kernel_memo.json"), "utf8")), { progress: [1, 2] });
    const blocked = await python.run("import time; time.sleep(2)");
    assert.equal(blocked.kernelRestarted, true);
    const recovered = await python.run("print(memo['progress'], scanner.scanner())");
    assert.equal(recovered.error, undefined);
    assert.match(recovered.text, /^\[kernel recovered: memo_keys=\['progress'\], tools=\['scanner'\]\]/);
    assert.match(recovered.text, /\[1, 2\] 7/);
  } finally { python.close(); }
});

test("system frame data is copied out, so a model edit cannot corrupt it", async () => {
  const { python } = await session();
  const out = await python.run("copy = current_frame.grid\ncopy[0][0] = 15\nprint(current_frame.grid[0][0])\ncurrent_frame._grids = ()\n");
  const next = await python.run("print(current_frame.grid[0][0], 2 in [cell for row in current_frame.grid for cell in row])");
  python.close();
  assert.match(out.text, /^0/);
  assert.match(next.text, /^0 True/);
});

test("a value assigned to result is returned like Duck's return slot", async () => {
  const { python } = await session();
  const out = await python.run("x = 1\nresult = {'answer': x + 1}\nprint('noise')");
  python.close();
  assert.match(out.text, /^noise\n\{'answer': 2\}$/);
});

test("trimmed names are not bound by default and .ascii still compares as a string", async () => {
  const { python } = await session();
  const out = await python.run(
    "print([name for name in ('show', 'segment', 'gameplay_changed', 'valid_actions_raw') if name in globals()])\n" +
    "print(current_frame.ascii == str(current_frame.ascii), hasattr(current_frame, 'hash'), hasattr(current_frame, 'frames'))");
  python.close();
  assert.match(out.text, /^\[\]\nTrue True False/);
});

test("modules written under work/ are imported automatically", async () => {
  const { python } = await session();
  const first = await python.run([
    "with open('work/model.py', 'w') as f: f.write('VALUE = 7\\n')",
    "with open('work/lib/helpers.py', 'w') as f: f.write('def twice(v): return v * 2\\n')",
    "print(model.VALUE, helpers.twice(3))",
  ].join("\n"));
  const second = await python.run([
    "with open('work/model.py', 'w') as f: f.write('VALUE = 8\\n')",
    "print(model.VALUE)",
  ].join("\n"));
  python.close();
  assert.match(first.text, /^7 6\n/);
  assert.match(second.text, /^8\n/);
});

test("memo checkpoint keeps compact JSON entries when another entry exceeds the cap", async () => {
  const workDir = join(mkdtempSync(join(tmpdir(), "layered-memo-cap-")), "work");
  const { python } = await session({ workDir, memoMaxBytes: 80 });
  try {
    await python.run("memo['huge'] = 'x' * 120; memo['progress'] = [1, 2]; memo['unsupported'] = object()");
    assert.deepEqual(JSON.parse(readFileSync(join(workDir, ".kernel_memo.json"), "utf8")), { progress: [1, 2] });
    assert.match((await python.run("print(memo['huge'][:1], memo['progress'])")).text, /^x \[1, 2\]/);
  } finally { python.close(); }
});

test("history and transition aliases expose read-only frame and delta fields", async () => {
  const { python } = await session();
  try {
    const out = await python.run([
      "submit_actions('UP')",
      "h = history[-1]; t = last_transition",
      "print(h.step == h.frame.step, history[0].level == history[0].frame.level, h.grid == h.frame.grid)",
      "print(h.state == h.frame.state, h.shape == h.frame.shape, t.step == t.after_frame.step)",
      "print(t.level == t.before_frame.level, t.changed_cells == t.result['changed_cells'], t.after_hash == t.after_frame.hash, t.before_hash == t.before_frame.hash)",
      "try:\n    h.step = 999\nexcept AttributeError:\n    print('read-only')",
    ].join("\n"));
    assert.equal(out.error, undefined);
    assert.match(out.text, /^True True True\nTrue True True\nTrue True True True\nread-only/);
  } finally { python.close(); }
});

test("history carries changed and hash; the batch summary lands in last_action_result", async () => {
  const { python } = await session();
  const out = await python.run([
    "first = history[-1]",
    "batch = submit_actions('UP')",
    "print(first.changed, isinstance(first.hash, str), history[-1].changed, isinstance(history[-1].hash, str))",
    "print(batch['executed_count'], last_action_result['executed_count'], last_action_result['stop_reason'], last_action_result['levels_completed'])",
  ].join("\n"));
  python.close();
  assert.match(out.text, /^False True True True\n1 1 None 0\n/);
});

test("an expect miss stops the batch, marks surprise and tracks the hit rate", async () => {
  const { python } = await session();
  const hit = await python.run("result = submit_actions('UP', expect=(1, 3))");
  assert.match(hit.text, /'surprise': False/);
  assert.match(hit.text, /'expect_hits': '1\/1'/);
  assert.equal(hit.acted?.surprise, undefined);
  const miss = await python.run("result = submit_actions(['UP', 'UP'], expect=(5, 9))");
  assert.match(miss.text, /SURPRISE: did not match expect/);
  assert.match(miss.text, /'stop_reason': 'surprise'/);
  assert.match(miss.text, /'expect_hits': '1\/2'/);
  assert.equal(miss.acted?.surprise, true);
  assert.equal(miss.acted?.expect_hits, "1/2");
  const invalid = await python.run("try:\n    submit_actions('UP', expect='big change')\nexcept ValueError:\n    print('rejected')");
  const wide = await python.run("try:\n    submit_actions('UP', expect=(1, 100))\nexcept ValueError:\n    print('too wide')");
  python.close();
  assert.match(invalid.text, /rejected/);
  assert.match(wide.text, /\[env\] executed 1 \(UP\)/);
});

test("invalid expect fails before any action and explains a valid example", async () => {
  const { python, bridge } = await session();
  try {
    for (const expression of ["'bad'", "(1, 'many')", "(True, 2)", "(3, 1)"]) {
      const out = await python.run(`submit_actions('UP', expect=${expression})`);
      assert.match(out.error ?? "", /ValueError.*expect.*submit_actions\('UP', expect=\(1, 5\)\)/);
      assert.equal(bridge.used, 0, `invalid ${expression} consumed an action`);
    }
  } finally { python.close(); }
});

test("graph helpers summarise seen states; known no-ops are skipped unless forced", async () => {
  const { python } = await session();
  const out = await python.run([
    "submit_actions(['UP', 'DOWN'])",
    "g = graph_summary()",
    "print(g['states'], g['edges'], g['frontier_count'], replay_to(history[-1].hash), replay_to('ffffffff'))",
  ].join("\n"));
  assert.match(out.text, /^2 2 2 \[\] None/);
  const skip = await python.run("result = submit_actions(['DOWN', 'UP'], skip_known_noops=True)");
  assert.match(skip.text, /DOWN: skipped, a known no-op/);
  assert.match(skip.text, /'executed_count': 1/);
  assert.match(skip.text, /'skipped_noops': 1/);
  const route = await python.run("print(bfs_graph(lambda f: f.grid[5][3] == 2))\nprint(submit_actions('DOWN', force=True, skip_known_noops=True)['executed_count'])");
  python.close();
  assert.match(route.text, /^None\n1/, "a completed level's trajectory must not be replayed inside the next level");
});

test("explicit no-op skipping waits for the full frame to recur after a HUD change", async () => {
  const bridge = new FakeBridge();
  (bridge as any).frame = function () {
    const grid = Array.from({ length: 16 }, () => Array(16).fill(0));
    grid[0][0] = this.used % 2;
    return { frames: [grid], state: "NOT_FINISHED", levels_completed: 0, win_levels: 2,
      agent_available_actions: ["RESET", "ACTION1"],
      action_budget: { total_used: this.used, total_maximum: 50, used: this.used, maximum: 20 } };
  };
  (bridge as any).act = async function () { this.used += 1; return this.frame(); };
  const python = new LayeredPython(bridge as any, config());
  await python.init();
  try {
    await python.run("submit_actions('UP')");
    const second = await python.run("print(submit_actions('UP', skip_known_noops=True))");
    assert.match(second.text, /'executed_count': 1/);
    const third = await python.run("print(submit_actions('UP', skip_known_noops=True))");
    assert.match(third.text, /UP: skipped, a known no-op/);
    assert.equal(bridge.used, 2);
  } finally { python.close(); }
});

test("a no-op that changes available actions is not skipped", async () => {
  const bridge = new FakeBridge();
  (bridge as any).frame = function () {
    const grid = Array.from({ length: 16 }, () => Array(16).fill(0));
    return { frames: [grid], state: "NOT_FINISHED", levels_completed: 0, win_levels: 2,
      agent_available_actions: this.used ? ["ACTION1", "ACTION2"] : ["ACTION1"],
      action_budget: { total_used: this.used, total_maximum: 50, used: this.used, maximum: 20 } };
  };
  (bridge as any).act = async function () { this.used++; return this.frame(); };
  const python = new LayeredPython(bridge as any, config({ skipNoops: true }));
  await python.init();
  try {
    await python.run("submit_actions('UP')");
    const result = await python.run("print(submit_actions('UP'))");
    assert.match(result.text, /'executed_count': 1/);
    assert.equal(bridge.used, 2);
  } finally { python.close(); }
});

test("default no-op skip requires the exact prior state and no interior change", async () => {
  const bridge = new FakeBridge();
  (bridge as any).frame = function () {
    const grid = Array.from({ length: 16 }, () => Array(16).fill(0));
    grid[0][0] = this.used % 2;
    return { frames: [grid], state: "NOT_FINISHED", levels_completed: 0, win_levels: 2,
      agent_available_actions: ["RESET", "ACTION1"],
      action_budget: { total_used: this.used, total_maximum: 50, used: this.used, maximum: 20 } };
  };
  (bridge as any).act = async function () { this.used += 1; return this.frame(); };
  const python = new LayeredPython(bridge as any, config({ skipNoops: true }));
  await python.init();
  try {
    await python.run("submit_actions('UP')");
    const differentState = await python.run("print(submit_actions('UP'))");
    assert.match(differentState.text, /'executed_count': 1/);
    assert.equal(bridge.used, 2, "HUD change makes the current full frame a different state");
    const sameState = await python.run("print(submit_actions('UP'))");
    assert.match(sameState.text, /'skipped_noops': 1/);
    assert.equal(bridge.used, 2);
    const forced = await python.run("print(submit_actions('UP', force=True))");
    assert.match(forced.text, /'executed_count': 1/);
    assert.equal(bridge.used, 3);
  } finally { python.close(); }
});

test("checkpoint planning is read-only, level-scoped, and prices a virtual reset", async () => {
  const { python, bridge } = await session();
  try {
    await python.run("submit_actions('ACTION1')");
    const before = bridge.used;
    const plan = await python.run([
      "p = checkpoint_plan(0)",
      "print(p['reachable'], p['actions'], p['cost'], p['uses_reset'], p['budget_left'], p['affordable'])",
      "print(transition_report()['action'], bool(transition_report()['before_hash']), bool(transition_report()['after_hash']), sorted(transition_report()['frame_diff']))",
      "print(replay_to(0))",
    ].join("\n"));
    assert.match(plan.text, /^True \['RESET'\] 1 True 19 True\nUP True True \['appeared', 'changed_cells', 'disappeared', 'moved'\]\n\['RESET'\]/);
    assert.equal(bridge.used, before, "planning and reporting must not act");
    const replay = await python.run("print(submit_actions(replay_to(0), replay_prefix=True)['stop_reason'])");
    assert.match(replay.text, /^None/);
    assert.equal(bridge.used, before + 1);
    assert.equal(replay.steps?.[0]?.is_replay_prefix, true);
    assert.equal(replay.steps?.[0]?.is_reset, true);
  } finally { python.close(); }
});

test("replay prefixes stop on divergence and do not count replay resets as new attempts", async () => {
  const { python, bridge } = await session();
  const act = bridge.act.bind(bridge);
  try {
    await python.run("submit_actions('ACTION1')");
    bridge.act = async payload => {
      if (payload.action === "RESET") { bridge.used += 1; bridge.levelUsed += 1; bridge.last = payload.action; bridge.row = 7; return bridge.frame(); }
      return act(payload);
    };
    const replay = await python.run("r = submit_actions(['RESET', 'ACTION1'], replay_prefix=True)\nprint(r['stop_reason'], r['executed_count'], r['lines'][-1])");
    assert.match(replay.text, /^REPLAY_DIVERGENCE 1 .*REPLAY_DIVERGENCE/);
    assert.equal(replay.steps?.length, 1);
    assert.equal(replay.steps?.[0]?.is_replay_prefix, true);
    assert.equal(replay.steps?.[0]?.attempt_id, 0);
  } finally { python.close(); }
});

test("expect and graph helpers are disabled by default for ablations", async () => {
  const { python } = await session({ expect: false, graph: false });
  const out = await python.run([
    "print('bfs_graph' in globals(), 'graph_summary' in globals())",
    "try:\n    submit_actions('UP', expect=(1, 3))\nexcept ValueError as e:\n    print('expect off')",
    "print(submit_actions('UP')['executed_count'])",
  ].join("\n"));
  python.close();
  assert.match(out.text, /^False False\nexpect off\n1/);
});

test("harness_state is bound with run evidence and refreshes between calls", async () => {
  const { python } = await session();
  const first = await python.run([
    "with open('work/notes.md', 'w') as f: f.write('x')",
    "submit_actions('UP')",
    "h = harness_state",
    "print(h['progress']['steps_since_level'], h['cost']['python_calls'], h['predictions']['unchecked_batches'])",
  ].join("\n"));
  assert.match(first.text, /^0 1 0/);
  await python.run("1 / 0");
  await python.run("submit_actions(['DOWN', 'DOWN'], stop_on_noop=False)");
  await python.run("submit_actions(['DOWN', 'DOWN'], stop_on_noop=False)");
  const second = await python.run([
    "h = harness_state",
    "print(h['progress']['steps_since_level'], h['progress']['stale_steps'], h['attempts']['repeated_sequences'], h['predictions']['unchecked_batches'])",
    "print(len(h['attempts']['recent']), h['errors'][-1].split(':')[-1].strip(), h['artifacts'][0]['path'], h['progress']['resets'])",
  ].join("\n"));
  await python.run("submit_actions('UP', expect=(1, 3))");
  const third = await python.run("h = harness_state\nprint(h['predictions']['unchecked_batches'], h['predictions']['expect_hits'])");
  python.close();
  assert.match(second.text, /^5 4 1 3\n5 division by zero work\/notes\.md 0/);
  assert.match(third.text, /^0 None/);
});

test("a completed level stops the batch and later calls act normally", async () => {
  const { python } = await session();
  const levelUp = await python.run("print(submit_actions(['UP'] * 3)['stop_reason'])");
  assert.match(levelUp.text, /^level_change/);
  const after = await python.run("print(submit_actions('UP')['executed_count'])");
  python.close();
  assert.match(after.text, /^1/);
});

test("an acting batch reports whether its expect held", async () => {
  const { python } = await session();
  await python.run("submit_actions(['UP'] * 3)");
  const out = await python.run([
    "print(submit_actions('RESET')['expect_hits'])",
    "r = submit_actions('UP', expect=lambda before, after: True)",
    "print(r['expect_hits'])",
    "print(submit_actions('UP')['expect_hits'])",
  ].join("\n"));
  python.close();
  assert.match(out.text, /^None\n1\/1\n1\/1/);
});

test("expect checks are exposed in harness_state without a review call", async () => {
  const { python } = await session();
  await python.run("submit_actions(['UP'] * 3)");
  const out = await python.run("r = submit_actions(['UP', 'UP'])\nprint(harness_state['predictions']['expect_hits'])");
  python.close();
  assert.match(out.text, /^None\n\n\[env\] executed 2/);
});

test("actions continue after a level without review calls", async () => {
  const { python } = await session();
  await python.run("submit_actions(['UP'] * 3)");
  const out = await python.run("print(submit_actions('UP')['executed_count'])");
  python.close();
  assert.match(out.text, /^1/);
});

test("a repeated no-progress batch is reported without freezing", async () => {
  const { python } = await session();
  await python.run("submit_actions(['DOWN'] * 4, stop_on_noop=False)");
  const out = await python.run([
    "r = submit_actions('UP')",
    "print(r['executed_count'])",
  ].join("\n"));
  python.close();
  assert.match(out.text, /^1\n\n\[env\] executed 1/);
});

test("claims are executed on every transition and reported as evidence", async () => {
  const { python } = await session();
  await python.run([
    "f = open('work/claims/up_moves.py', 'w')",
    "f.write('\"UP moves the piece\"\\ndef check(t):\\n    return True if t.action == \"UP\" else None\\n')",
    "f.close()",
  ].join("\n"));
  await python.run("print(submit_actions(['UP'] * 2)['executed_count'])");
  const third = await python.run("submit_actions('UP')\nprint('ok')");
  const fourth = await python.run("c = harness_state['claims']['up_moves']\nprint(c['support'], c['counter'])");
  python.close();
  assert.equal(third.acted?.steps?.[0]?.claims_held.includes("up_moves"), true);
  assert.match(third.text, /^ok/);
  assert.match(fourth.text, /^3 0/);
});

test("a counterexample is reported as evidence and editing the file resets its record", async () => {
  const { python } = await session();
  await python.run([
    "f = open('work/claims/down_changes.py', 'w')",
    "f.write('def check(t):\\n    return t.after_frame.grid != t.before_frame.grid if t.action == \"DOWN\" else None\\n')",
    "f.close()",
    "f = open('work/claims/boom.py', 'w')",
    "f.write('def check(t):\\n    raise ValueError(\"broken claim\")\\n')",
    "f.close()",
  ].join("\n"));
  const second = await python.run("r = submit_actions('DOWN')\nprint(r['executed_count'])");
  const third = await python.run(
    "c = harness_state['claims']\nprint('broken claim' in c['boom'].get('error', ''))");
  await python.run("f = open('work/claims/down_changes.py', 'w')\nf.write('def check(t):\\n    return None\\n')\nf.close()");
  const fifth = await python.run(
    "c = harness_state['claims']['down_changes']\nprint(c['support'], c['counter'])");
  python.close();
  assert.equal(second.acted?.steps?.[0]?.claims_failed.includes("down_changes"), true);
  assert.match(second.text, /^1/);
  assert.match(third.text, /^True/);
  assert.match(fifth.text, /^0 0/);
});

test("a new claim is back-tested without freezing actions", async () => {
  const { python } = await session();
  await python.run("print(submit_actions(['UP'] * 2)['executed_count'])");
  await python.run("print(submit_actions('UP')['executed_count'])");
  const loaded = await python.run([
    "f = open('work/claims/up_moves.py', 'w')",
    "f.write('def check(t):\\n    return True if t.action == \"UP\" else None\\n')",
    "f.close()",
  ].join("\n"));
  const afterLoad = await python.run("print('loaded')");
  const after = await python.run("c = harness_state['claims']['up_moves']\nprint(c['support'], c['checked'])");
  python.close();
  assert.equal(afterLoad.acted, null);
  assert.match(loaded.notes?.join("\n") ?? "", /loaded claims\/up_moves/);
  assert.match(after.text, /^3 3/);
});

test("a claim that never applies stays available and is not treated as an error", async () => {
  const { python } = await session();
  await python.run([
    "f = open('work/claims/never.py', 'w')",
    "f.write('def check(t):\\n    return None\\n')",
    "f.close()",
  ].join("\n"));
  const first = await python.run("r = submit_actions(['DOWN'] * 10, stop_on_noop=False)\nprint(r['executed_count'])");
  const second = await python.run("r = submit_actions(['DOWN'] * 10, stop_on_noop=False)\nprint(r['executed_count'])");
  const after = await python.run("c = harness_state['claims']['never']\nprint(c['support'], c['checked'])");
  python.close();
  assert.equal(first.acted?.steps?.every(fact => fact.claims_failed.length === 0 && fact.claims_held.length === 0), true);
  assert.match(after.text, /^0 8/);
});

test("after GAME_OVER a non-RESET batch raises instead of spinning, and bridge actions leave a heartbeat", async () => {
  const bridge = new FakeBridge();
  (bridge as any).act = async function (payload: { action: string }) {
    this.used += 1;
    if (payload.action === "RESET") this.row = 6;
    const frame = this.frame();
    if (payload.action !== "RESET") frame.state = "GAME_OVER";
    return frame;
  };
  const python = new LayeredPython(bridge as any, config());
  await python.init();
  const out = await python.run(
    "submit_actions('UP')\ntry:\n    while True:\n        submit_actions('UP')\nexcept RuntimeError as problem:\n    print('raised:', problem)");
  assert.match(out.text, /raised: the game is over: only RESET works now/);
  const after = await python.run("print(submit_actions('RESET')['executed_count'])");
  assert.match(after.text, /^1/);
  const beat = readFileSync(join((python as any).workDir, "..", "harness", "heartbeat"), "utf8");
  assert.ok(Number(beat) > 0);
  python.close();
});

test("work/startup.py runs once at kernel start and surfaces errors", async () => {
  const { python } = await session();
  const dir = (python as any).workDir as string;
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "startup.py"), "GREETING = 'from-startup'\n");
  const out = await python.run("print(GREETING)");
  assert.match(out.text, /^from-startup/);
  const again = await python.run("print(GREETING)");
  assert.match(again.text, /^from-startup/);
  python.close();
  const { python: broken } = await session();
  const dir2 = (broken as any).workDir as string;
  mkdirSync(dir2, { recursive: true });
  writeFileSync(join(dir2, "startup.py"), "raise ValueError('boom')\n");
  const bad = await broken.run("print('alive')");
  broken.close();
  assert.match(bad.text, /\[startup\] work\/startup.py failed: ValueError: boom/);
  assert.match(bad.text, /alive/);
});

test("predict is executed by the host and echoes misses without blocking actions", async () => {
  const { python } = await session();
  await python.run("submit_actions('UP')\nsubmit_actions(['DOWN'] * 2, stop_on_noop=False)");
  const out = await python.run([
    "f = open('work/model.py', 'w')\nf.write('def predict(frame, action):\\n    return frame.grid\\n')\nf.close()",
    "print('loaded')",
    "r = submit_actions('UP')\nprint(r['lines'][-1])",
    "code = 'def predict(frame, action):\\n    g = [row[:] for row in frame.grid]\\n    if action != \"UP\":\\n        return g\\n" +
      "    for r in range(len(g)):\\n        for c in range(len(g[0])):\\n            if g[r][c] == 2 and r > 0:\\n" +
      "                g[r-1][c] = 2\\n                g[r][c] = 0\\n                return g\\n    return g\\n'",
    "f = open('work/model.py', 'w')\nf.write(code)\nf.close()",
    "print(submit_actions('UP')['executed_count'])",
  ].join("\n"));
  python.close();
  assert.match(out.text, /loaded model\.py \(predict\); back-test on 3 transitions: 2 accurate/);
  assert.match(out.text, /loaded model\.py \(predict\); back-test on 4 transitions: 3 accurate/);
  assert.match(out.text, /\[predict: \d+ cells off\]/);
  assert.match(out.text, /\n0\n/);
});

test("a broken claim reports its error and later actions are not blocked", async () => {
  const { python } = await session();
  await python.run("submit_actions(['DOWN'] * 2, stop_on_noop=False)");
  const out = await python.run([
    "f = open('work/claims/down_noop.py', 'w')\nf.write('def check(t)\\n    return None\\n')\nf.close()",
    "print(submit_actions('UP')['executed_count'])",
    "f = open('work/claims/down_noop.py', 'w')\nf.write('def check(t):\\n    return None if t.action != \"DOWN\" else t.after_frame.grid == t.before_frame.grid\\n')\nf.close()",
    "print(submit_actions('UP')['executed_count'])",
  ].join("\n"));
  python.close();
  assert.match(out.text, /claims\/down_noop failed to load: SyntaxError/);
  assert.match(out.text, /^1\n1\n\n/);
  assert.match(out.text, /\[env\] executed 2 \(UP UP\)/);
});

test("a never-applying claim is reported but does not block actions", async () => {
  const { python } = await session();
  await python.run("submit_actions(['DOWN'] * 3, stop_on_noop=False)");
  const out = await python.run([
    "f = open('work/claims/never.py', 'w')\nf.write('def check(t):\\n    return None\\n')\nf.close()",
    "f = open('work/claims/never.py', 'w')\nf.write('def check(t):\\n    return None if t.action != \"DOWN\" else t.after_frame.grid == t.before_frame.grid\\n')\nf.close()",
    "print(submit_actions('UP')['executed_count'])",
  ].join("\n"));
  python.close();
  assert.match(out.text, /loaded claims\/never \(back-test on 3 transitions: applied 0, held 0, failed 0\)/);
  assert.match(out.text, /^1\n\n/);
  assert.match(out.text, /\[env\] executed 1 \(UP\)/);
});

test("anim_summary summarizes multi-frame animations without dumping all frames", async () => {
  const bridge = new FakeBridge();
  (bridge as any).act = async function (payload: { action: string }) {
    this.used += 1;
    const f0 = Array.from({ length: 8 }, () => Array(8).fill(0));
    const f1 = Array.from({ length: 8 }, () => Array(8).fill(0));
    const f2 = Array.from({ length: 8 }, () => Array(8).fill(0));
    f0[6][3] = 2;
    f1[6][3] = 2; f1[2][2] = 8; f1[2][3] = 8; f1[2][4] = 8;
    f2[5][3] = 2;
    return { ...this.frame(), frames: [f0, f1, f2] };
  };
  const python = new LayeredPython(bridge as any, config());
  await python.init();
  const out = await python.run([
    "r = submit_actions('UP')",
    "print(r['lines'][0])",
    "s = anim_summary()",
    "print(s['n_frames'], s['net_diff']['count'], s['transient_cells'], s['transient_bbox'], s['nonzero_jumps'], len(s['peak_jumps']))",
  ].join("\n"));
  python.close();
  assert.match(out.text, /call anim_summary\(1\) once instead of dumping frames_of\(1\)/);
  assert.match(out.text, /3 2 3 \(2, 2, 2, 4\) 2 2/);
});

test("mouse region repeat counts persist per board after visiting another board", async () => {
  const { python } = await session();
  await python.run("submit_actions({'action':'MOUSE','x':0,'y':0})");
  await python.run("submit_actions('UP')");
  await python.run("submit_actions('DOWN', stop_on_noop=False)");
  const bridge2 = new FakeBridge();
  (bridge2 as any).act = async function (payload: { action: string }) {
    this.used += 1;
    if (payload.action === "ACTION1") this.row -= 1;
    if (payload.action === "ACTION2") this.row += 1;
    return this.frame();
  };
  const p2 = new LayeredPython(bridge2 as any, config());
  await p2.init();
  await p2.run("submit_actions({'action':'MOUSE','x':0,'y':0})");
  await p2.run("submit_actions(['UP', 'DOWN'])");
  const back = await p2.run("submit_actions({'action':'MOUSE','x':1,'y':0})");
  python.close();
  p2.close();
  assert.match(back.text, /ineffective clicks in this region: 2/);
});

test("segment() accurately finds nested children on complex frames", async () => {
  const bridge = new FakeBridge();
  (bridge as any).frame = function () {
    const g = Array.from({ length: 16 }, () => Array(16).fill(0));
    for (let r = 2; r <= 6; r += 1) for (let c = 2; c <= 6; c += 1) if (r === 2 || r === 6 || c === 2 || c === 6) g[r][c] = 1;
    g[4][4] = 9;
    return { frames: [g], state: "NOT_FINISHED", levels_completed: 0, win_levels: 2,
      agent_available_actions: ["RESET", "ACTION1"],
      action_budget: { total_used: 0, total_maximum: 50, used: 0, maximum: 20 },
      observation_delta: { changed_cells: 0 } };
  };
  const python = new LayeredPython(bridge as any, config());
  await python.init();
  const out = await python.run([
    "s1 = current_frame.segmentation",
    "s2 = frame_diff()['changed_cells']",
    "box = [n for n in s1['nodes'] if n['color'] == 'w'][0]",
    "print(len(box['children']), s2)",
  ].join("\n"));
  python.close();
  assert.match(out.text, /^2 0/);
});

test("python file operations block direct bypass writes into harness/components", async () => {
  const { python } = await session();
  const out = await python.run([
    "try:",
    "    open('../harness/components/memory/x/v1.json', 'w').write('{}')",
    "except PermissionError as exc:",
    "    print('BLOCKED', exc)",
  ].join("\n"));
  python.close();
  assert.match(out.text, /BLOCKED direct writes to component storage are blocked.*reflect_component/);
});

test("unchecked_repeat stops identical no-progress bursts unless expect, force, or interior change occurs", async () => {
  const { python } = await session();
  const stopped = await python.run("r = submit_actions(['DOWN'] * 6, stop_on_noop=False)\nprint(r['executed_count'], r['stop_reason'])");
  assert.match(stopped.text, /4 unchecked_repeat/);
  const forced = await python.run("r = submit_actions(['DOWN'] * 5, stop_on_noop=False, force=True)\nprint(r['executed_count'], r['stop_reason'])");
  assert.match(forced.text, /5 None/);
  python.close();

  const b2 = new FakeBridge();
  (b2 as any).row = 10;
  (b2 as any).frame = function () {
    const g = Array.from({ length: 16 }, () => Array(16).fill(0));
    g[this.row][8] = 2;
    return { frames: [g], state: "NOT_FINISHED", levels_completed: 0, win_levels: 2,
      agent_available_actions: ["RESET", "ACTION1", "ACTION2"],
      action_budget: { total_used: this.used, total_maximum: 50, used: this.used, maximum: 30 },
      observation_delta: { changed_cells: 2 } };
  };
  (b2 as any).act = async function (p: { action: string }) {
    this.used += 1;
    if (p.action === "ACTION1") this.row -= 1;
    if (p.action === "ACTION2") this.row += 1;
    return this.frame();
  };
  const p2 = new LayeredPython(b2 as any, config());
  await p2.init();
  await p2.run("submit_actions(['UP'] * 5)");
  const backtrack = await p2.run("r = submit_actions(['DOWN'] * 5, stop_on_noop=False)\nprint(r['executed_count'], r['stop_reason'])");
  p2.close();
  assert.match(backtrack.text, /5 None/);
});

test("interiorStale tracks stale_steps despite border counter ticks without falsely claiming invariance", async () => {
  const bridge = new FakeBridge();
  let tick = 1;
  (bridge as any).frame = function () {
    const g = Array.from({ length: 16 }, () => Array(16).fill(0));
    g[15][tick % 4] = 7;
    return { frames: [g], state: "NOT_FINISHED", levels_completed: 0, win_levels: 2,
      agent_available_actions: ["RESET", "ACTION1", "ACTION2", "ACTION3", "ACTION4", "ACTION6"],
      action_budget: { total_used: tick, total_maximum: 50, used: tick, maximum: 20 },
      observation_delta: { changed_cells: 1 } };
  };
  (bridge as any).act = async function () {
    tick += 1;
    this.used += 1;
    return this.frame();
  };
  const python = new LayeredPython(bridge as any, config());
  await python.init();
  await python.run("submit_actions(['UP', 'DOWN', {'action': 'MOUSE', 'x': 2, 'y': 2}], stop_on_noop=False)");
  const st = python.state();
  python.close();
  assert.equal(st.stale_steps, 3);
  assert.doesNotMatch(st.action_invariant ?? "", /action-invariant regions/);
});

test("different action positions in one tile are not classified as invariant", async () => {
  const bridge = new FakeBridge();
  (bridge as any).frame = function () {
    const grid = Array.from({ length: 16 }, () => Array(16).fill(0));
    grid[0][this.used % 3] = 7;
    return { frames: [grid], state: "NOT_FINISHED", levels_completed: 0, win_levels: 2,
      agent_available_actions: ["RESET", "ACTION1", "ACTION2", "ACTION6"],
      action_budget: { total_used: this.used, total_maximum: 50, used: this.used, maximum: 20 } };
  };
  (bridge as any).act = async function () { this.used += 1; return this.frame(); };
  const python = new LayeredPython(bridge as any, config());
  await python.init();
  try {
    await python.run("submit_actions(['UP', 'DOWN', {'action':'MOUSE','x':1,'y':1}], stop_on_noop=False)");
    assert.doesNotMatch(python.state().action_invariant ?? "", /action-invariant regions/);
  } finally { python.close(); }
});

test("shared fixed-tile changes are excluded from causal action evidence and expect", async () => {
  const bridge = new FakeBridge();
  let tick = 0;
  (bridge as any).frame = function () {
    const g = Array.from({ length: 16 }, () => Array(16).fill(0));
    g[15][tick % 2] = 7;
    return { frames: [g], state: "NOT_FINISHED", levels_completed: 0, win_levels: 2,
      agent_available_actions: ["RESET", "ACTION1", "ACTION2", "ACTION3", "ACTION4", "ACTION6"],
      action_budget: { total_used: tick, total_maximum: 50, used: tick, maximum: 20 },
      observation_delta: { changed_cells: 2 } };
  };
  (bridge as any).act = async function () { tick += 1; this.used += 1; return this.frame(); };
  const python = new LayeredPython(bridge as any, config());
  await python.init();
  try {
    await python.run("submit_actions(['UP', 'DOWN', 'LEFT'], stop_on_noop=False)");
    const check = await python.run("print(transition_report()); print(submit_actions('RIGHT', expect=(1, 3), stop_on_noop=False)['stop_reason'])");
    assert.match(check.text, /'changed_cells': 2/);
    assert.match(check.text, /'causal_changed_cells': 0/);
    assert.match(check.text, /'invariant_changed_cells': 2/);
    assert.match(check.text, /surprise/);
    assert.equal(check.steps.at(-1)?.causal_changed_cells, 0);
  } finally { python.close(); }
});

test("changes inside a recurring tile remain causal when they are not the repeated pixels", async () => {
  const bridge = new FakeBridge();
  let tick = 0;
  (bridge as any).frame = function () {
    const g = Array.from({ length: 16 }, () => Array(16).fill(0));
    g[15][tick % 2] = 7;
    if (tick >= 4) g[14][2] = 3;
    return { frames: [g], state: "NOT_FINISHED", levels_completed: 0, win_levels: 2,
      agent_available_actions: ["RESET", "ACTION1", "ACTION2", "ACTION3", "ACTION4", "ACTION6"],
      action_budget: { total_used: tick, total_maximum: 50, used: tick, maximum: 20 } };
  };
  (bridge as any).act = async function () { tick += 1; this.used += 1; return this.frame(); };
  const python = new LayeredPython(bridge as any, config());
  await python.init();
  try {
    await python.run("submit_actions(['UP', 'DOWN', 'LEFT'], stop_on_noop=False)");
    const check = await python.run("submit_actions('RIGHT', stop_on_noop=False); print(transition_report())");
    assert.match(check.text, /'changed_cells': 3/);
    assert.match(check.text, /'causal_changed_cells': 1/);
    assert.match(check.text, /'invariant_changed_cells': 2/);
  } finally { python.close(); }
});

test("explicit state-tool reads preserve exact bindings and the orchestration allowlist", async () => {
  const { python } = await session();
  const ref = { kind: "tool" as const, name: "state_summary", version: 1, hash: "a".repeat(64) };
  python.componentIdentity = () => ref;
  try {
    const created = await python.run("@tool\ndef state_summary():\n    return {'count': 17}", undefined, { publishTools: true });
    assert.equal(created.error, undefined);
    python.setComponentPolicy({ allow: [ref], maxActionsPerCall: 16 });
    assert.match(await python.runStateTool("state_summary", 1), /'count': 17/);
    python.setComponentPolicy({ allow: [], maxActionsPerCall: 16 });
    assert.doesNotMatch(await python.runStateTool("state_summary", 1), /'count': 17/);
    python.setComponentPolicy({ allow: [ref], maxActionsPerCall: 16 });
    assert.match(await python.runStateTool("state_summary", 1), /'count': 17/);
  } finally { python.close(); }
});

test("bound state tool emits a versioned read-only digest after an action", async () => {
  const { python } = await session();
  try {
    const created = await python.run("@tool\ndef state_summary():\n    return {'cells': len(current_frame.grid)}", undefined, { publishTools: true });
    assert.equal(created.error, undefined);
    python.toolAvailable = name => name === "state_summary";
    python.setLoopSpec({ state_tool: "state_summary" });
    python.setStateToolVersion(1);
    const action = await python.run("submit_actions('UP')");
    assert.match(action.stateDigest ?? "", /^STATE DIGEST \(tool\/state_summary v1\): \{'cells': \d+\}/);
    assert.equal(action.acted?.executed, 1);
  } finally {
    python.close();
  }
});

test("@tool mounts callable module with imports and live globals, tracks usedLibs, and survives kernel restart", async () => {
  const { python } = await session({ timeoutMs: 300, hardGraceMs: 150 });
  const res1 = await python.run([
    "from collections import Counter",
    "@tool",
    "def scan(args=None):",
    "    flat = [v for row in current_frame.grid for v in row if v != 0]",
    "    return dict(Counter(flat))",
    "scan()",
  ].join("\n"));
  assert.equal(res1.error, undefined);
  assert.deepEqual(res1.decoratedTools, ["scan"]);
  assert.deepEqual(res1.usedLibs, ["scan"]);
  assert.match(res1.text, /\{2: 1\}/);

  await python.run("submit_actions('UP')");
  const res2 = await python.run("print(scan(), scan.scan())");
  assert.equal(res2.error, undefined);
  assert.deepEqual(res2.usedLibs, ["scan"]);
  assert.match(res2.text, /\{2: 1\} \{2: 1\}/);

  // Force the hard fallback and verify scan() + scan.scan() still work with live current_frame
  const crashed = await python.run("import time; time.sleep(2)");
  assert.equal(crashed.kernelRestarted, true);
  const res3 = await python.run("print(scan(), scan.scan())");
  assert.equal(res3.error, undefined);
  assert.deepEqual(res3.usedLibs, ["scan"]);
  assert.match(res3.text, /\{2: 1\} \{2: 1\}/);

  // Invalid @tool signature returns clean error without crashing kernel
  const bad = await python.run("@tool\ndef bad_sig(a, b):\n    return a + b\n");
  assert.match(bad.error ?? "", /must accept 0 or 1 argument/);
  python.close();
});

test("syncMemoryChecks ignores None in checked denominator, backtests history, scores live actions, and survives restart", async () => {
  const { python } = await session({ timeoutMs: 300, hardGraceMs: 150 });
  await python.run("submit_actions(['UP', 'DOWN'], stop_on_noop=False)");
  const stats = await python.syncMemoryChecks([
    { id: "rules/up_changes", expr: "diff(t.before_frame, t.after_frame)['count'] > 0 if t.action == 'UP' else None" },
    { id: "rules/down_moves", expr: "diff(t.before_frame, t.after_frame)['count'] > 0 if t.action == 'DOWN' else None" },
    { id: "rules/syntax_err", expr: "t.action ==" },
  ]);
  // UP happened once and changed cells -> 1/1 held; DOWN was None -> NOT counted in up_changes checked!
  assert.equal(stats["rules/up_changes"].checked, 1);
  assert.equal(stats["rules/up_changes"].support, 1);
  assert.equal(stats["rules/up_changes"].counter, 0);
  // DOWN happened once and did NOT change cells -> 0/1 held, 1 failed with witness
  assert.equal(stats["rules/down_moves"].checked, 1);
  assert.equal(stats["rules/down_moves"].counter, 1);
  assert.match(stats["rules/down_moves"].witness ?? "", /L1 s2 DOWN/);
  assert.match(stats["rules/syntax_err"].error ?? "", /SyntaxError/);

  // Live action scoring echoes verify failure
  const live = await python.run("r = submit_actions('DOWN', stop_on_noop=False)\nprint(r['lines'][0])");
  assert.match(live.text, /\[verify\/rules\/down_moves failed:/);
  assert.equal(python.memoryCheckStats["rules/down_moves"].counter, 2);
  assert.equal(python.memoryCheckStats["rules/up_changes"].checked, 1);

  // The hard fallback replays transitionResults and preserves backtest stats
  const crashed = await python.run("import time; time.sleep(2)");
  assert.equal(crashed.kernelRestarted, true);
  const afterRestart = await python.syncMemoryChecks([
    { id: "rules/up_changes", expr: "diff(t.before_frame, t.after_frame)['count'] > 0 if t.action == 'UP' else None" },
    { id: "rules/down_moves", expr: "diff(t.before_frame, t.after_frame)['count'] > 0 if t.action == 'DOWN' else None" },
  ]);
  assert.equal(afterRestart["rules/up_changes"].checked, 1);
  assert.equal(afterRestart["rules/up_changes"].support, 1);
  assert.equal(afterRestart["rules/down_moves"].counter, 2);
  python.close();
});

test("forbidActions blocks submit_actions while allowing @tool creation and live frame inspection", async () => {
  const { python } = await session();
  const blocked = await python.run("submit_actions('UP')", undefined, { forbidActions: true });
  assert.equal(blocked.acted, null);
  assert.match(blocked.error ?? "", /submit_actions is disabled during evolution review/);
  assert.equal(python.state().actions_used, 0);

  const built = await python.run([
    "@tool",
    "def probe():",
    "    return current_frame.shape",
    "probe()",
  ].join("\n"), undefined, { forbidActions: true });
  assert.equal(built.error, undefined);
  assert.deepEqual(built.decoratedTools, ["probe"]);
  assert.match(built.text, /\(8, 8\)/);
  assert.equal(python.state().actions_used, 0);

  // Subsequent normal play call can use the tool AND act normally
  const normal = await python.run("print(probe(), submit_actions('UP')['executed_count'])");
  assert.equal(normal.error, undefined);
  assert.match(normal.text, /\(8, 8\) 1/);
  python.close();
});

test("vacuous expect=(0, 250) is flagged and excluded from expect_hits while non-zero expect is scored", async () => {
  const { python } = await session();
  try {
    const vac = await python.run("r = submit_actions('UP', expect=(0, 250))\nprint('hits:', r['expect_hits'], r['lines'][0])");
    assert.match(vac.text, /hits: None/);
    assert.match(vac.text, /\[vacuous expect=\(0, 250\):/);
    const real = await python.run("r = submit_actions('UP', expect=(1, 10))\nprint('hits:', r['expect_hits'])");
    assert.match(real.text, /hits: 1\/1/);
  } finally {
    python.close();
  }
});

test("syncMemoryChecks marks 100%-failing historical rules as unscoped and suppresses live verify_failed spam", async () => {
  const { python } = await session({ timeoutMs: 1200 });
  try {
    await python.run("submit_actions(['UP', 'DOWN', 'UP'], stop_on_noop=False)");
    const stats = await python.syncMemoryChecks([
      { id: "probe/unscoped", expr: "t.after_frame.step == 999" },
      { id: "probe/scoped_fail", expr: "False if t.action == 'DOWN' else None" },
    ]);
    assert.equal(stats["probe/unscoped"].checked, 3);
    assert.equal(stats["probe/unscoped"].support, 0);
    assert.equal(stats["probe/unscoped"].counter, 3);
    assert.equal(stats["probe/unscoped"].unscoped, true);

    assert.equal(stats["probe/scoped_fail"].checked, 1);
    assert.equal(stats["probe/scoped_fail"].counter, 1);
    assert.equal(stats["probe/scoped_fail"].unscoped, false);

    const live = await python.run("r = submit_actions('DOWN', stop_on_noop=False)\nprint(r['lines'][0])");
    assert.doesNotMatch(live.text, /\[verify\/probe\/unscoped failed/);
    assert.match(live.text, /\[verify\/probe\/scoped_fail failed/);
    assert.equal(python.memoryCheckStats["probe/unscoped"].counter, 3);
    assert.equal(python.memoryCheckStats["probe/scoped_fail"].counter, 2);
  } finally {
    python.close();
  }
});

test("trial_at allows safe pure stdlib imports inside @tool and module top-level while rejecting disallowed modules", async () => {
  const { python } = await session();
  try {
    await python.run("submit_actions(['UP', 'DOWN'])");
    const safeRes = await python.run([
      "from collections import defaultdict",
      "@tool",
      "def count_actions():",
      "    from collections import Counter",
      "    d = defaultdict(int)",
      "    c = Counter(t.action for t in transitions)",
      "    for k, v in c.items(): d[k] = v",
      "    return dict(d)",
      "print(trial_at(1, count_actions))",
    ].join("\n"), undefined, { forbidActions: true });
    assert.equal(safeRes.error, undefined);
    assert.match(safeRes.text, /'UP': 1/);

    const blockedRes = await python.run([
      "@tool",
      "def bad_import():",
      "    import os",
      "    return os.getcwd()",
      "trial_at(1, bad_import)",
    ].join("\n"), undefined, { forbidActions: true });
    assert.match(blockedRes.error ?? "", /ImportError/);
  } finally {
    python.close();
  }
});

test("work/model.py surfaces last_fail witness and runtime_error with introspective hint, and clears when removed", async () => {
  const workDir = join(mkdtempSync(join(tmpdir(), "layered-model-witness-")), "work");
  const { python } = await session({ workDir });
  try {
    await python.run("submit_actions(['UP', 'DOWN'], stop_on_noop=False)");
    await python.run([
      "with open('work/model.py', 'w') as f:",
      "    f.write('def predict(frame, action):\\n    return frame.grid if action == \"DOWN\" else {(0, 0): 9}\\n')",
    ].join("\n"));
    const snap = python.capabilitySnapshot().model as any;
    assert.ok(snap);
    assert.equal(snap.tested, 2);
    assert.ok(snap.last_fail && snap.last_fail.action === "UP" && snap.last_fail.step === 1 && snap.last_fail.off > 0);

    await python.run([
      "with open('work/model.py', 'w') as f:",
      "    f.write('def predict(frame, action):\\n    return frame.missing_attr\\n')",
    ].join("\n"));
    const errSnap = python.capabilitySnapshot().model as any;
    assert.match(errSnap.runtime_error ?? "", /AttributeError.*hint: Frame has no 'missing_attr'/);

    unlinkSync(join(workDir, "model.py"));
    const removed = await python.run("print('removed')");
    assert.match(removed.text, /removed/);
    assert.equal(python.capabilitySnapshot().model, null);
  } finally {
    python.close();
  }
});

test("composable trial_at supports importing mounted @tool and model.py without lookahead or side effects", async () => {
  const workDir = join(mkdtempSync(join(tmpdir(), "layered-composable-trial-")), "work");
  const { python } = await session({ workDir });
  try {
    await python.run("submit_actions(['UP', 'DOWN'], stop_on_noop=False)");
    await python.run([
      "with open('work/model.py', 'w') as f:",
      "    f.write('def predict(frame, action):\\n    return frame.grid\\n')",
    ].join("\n"));
    const helperRes = await python.run([
      "@tool",
      "def obs_count():",
      "    return len(transitions)",
    ].join("\n"), undefined, { forbidActions: true });
    assert.equal(helperRes.error, undefined);

    const plannerRes = await python.run([
      "@tool",
      "def planner_probe():",
      "    import obs_count, model",
      "    pred = model.predict(current_frame, 'UP')",
      "    return {'prefix_len': obs_count(), 'rows': len(pred), 'plan': ['DOWN', 'UP']}",
      "print(trial_at(0, planner_probe))",
    ].join("\n"), undefined, { forbidActions: true });
    assert.equal(plannerRes.error, undefined);
    assert.match(plannerRes.text, /'prefix_len': 0/);
    assert.match(plannerRes.text, /'rows': 8/);

    const sideEffectDep = await python.run([
      "@tool",
      "def leaky_helper():",
      "    import os",
      "    return os.getcwd()",
    ].join("\n"), undefined, { forbidActions: true });
    assert.equal(sideEffectDep.error, undefined);

    const blockedCaller = await python.run([
      "@tool",
      "def caller_probe():",
      "    import leaky_helper",
      "    return leaky_helper()",
      "trial_at(1, caller_probe)",
    ].join("\n"), undefined, { forbidActions: true });
    assert.match(blockedCaller.error ?? "", /ImportError/);
  } finally {
    python.close();
  }
});

test("multi-step plan field from planner @tool is tracked in branch_handoff", async () => {
  const { python } = await session();
  try {
    const created = await python.run('@tool\ndef route_planner():\n    return {"plan": ["DOWN", "UP"]}', undefined, { forbidActions: true });
    assert.equal(created.error, undefined);
    await python.run("route_planner()", undefined, { parentReadonlyTools: true });
    const result = await python.run('submit_actions(["DOWN", "UP"], stop_on_noop=False)', undefined, { parentReadonlyTools: true });
    assert.equal(result.steps?.[0]?.branch_handoff?.matched, true);
    assert.equal(result.steps?.[0]?.branch_handoff?.plan_index, 0);
    assert.equal(result.steps?.[1]?.branch_handoff?.matched, true);
    assert.equal(result.steps?.[1]?.branch_handoff?.plan_index, 1);
  } finally {
    python.close();
  }
});

test("@tool preserves leading metadata header comments above @tool and trial_at allows literal defaults", async () => {
  const workDir = join(mkdtempSync(join(tmpdir(), "layered-tool-headers-")), "work");
  const { python } = await session({ workDir });
  try {
    await python.run("submit_actions(['UP'], stop_on_noop=False)");
    const res = await python.run([
      "# layer: L4",
      "# scope: game",
      "# when: before acting near hazards",
      "# out/branch: guarded candidate list",
      "@tool",
      "def guarded_probe(actions=None):",
      "    return {'count': len(transitions), 'actions': actions}",
      "def multi_default(actions=None, limit=2):",
      "    return {'limit': limit}",
      "print(trial_at(0, guarded_probe), trial_at(0, multi_default))",
    ].join("\n"), undefined, { forbidActions: true });
    assert.equal(res.error, undefined);
    assert.match(res.text, /'count': 0/);
    assert.match(res.text, /'limit': 2/);
    const saved = readFileSync(join(workDir, "lib", "guarded_probe.py"), "utf8");
    assert.match(saved, /# layer: L4/);
    assert.match(saved, /# when: before acting near hazards/);

    const bad = await python.run([
      "def bad_default(ref=transitions):",
      "    return len(ref)",
      "trial_at(0, bad_default)",
    ].join("\n"), undefined, { forbidActions: true });
    assert.match(bad.error ?? "", /ValueError: trial function must not capture live values/);
  } finally {
    python.close();
  }
});

test("work/model.py tracks current-level forward live accuracy separately from retrospective back-test and resets on edit", async () => {
  const { python } = await session();
  try {
    await python.run("submit_actions(['UP'], stop_on_noop=False)");
    await python.run("with open('work/model.py', 'w') as f:\n    f.write('def predict(frame, action):\\n    return frame.grid\\n')");
    await python.run("pass");
    let snap = python.capabilitySnapshot?.()?.model as any;
    assert.equal(snap?.by_level?.["1"]?.tested, 1);
    assert.deepEqual(snap?.live ?? {}, {});

    await python.run("submit_actions(['DOWN'], stop_on_noop=False)");
    snap = python.capabilitySnapshot?.()?.model as any;
    assert.equal(snap?.by_level?.["1"]?.tested, 2);
    assert.equal(snap?.live?.["1"]?.tested, 1);

    await python.run("with open('work/model.py', 'w') as f:\n    f.write('# v2\\ndef predict(frame, action):\\n    return frame.grid\\n')");
    await python.run("pass");
    snap = python.capabilitySnapshot?.()?.model as any;
    assert.equal(snap?.by_level?.["1"]?.tested, 2);
    assert.deepEqual(snap?.live ?? {}, {});
  } finally {
    python.close();
  }
});


test("@tool accepts explicit game scope and rejects invalid scope", async () => {
  const workDir = join(mkdtempSync(join(tmpdir(), "layered-tool-scope-")), "work");
  const { python } = await session({ workDir });
  try {
    const result = await python.run("@tool(scope='game')\ndef helper(args):\n    return args['n'] + 1\nprint(helper({'n': 2}))", undefined, { parentReadonlyTools: true, publishTools: true });
    assert.equal(result.error, undefined);
    assert.deepEqual(result.decoratedTools, ["helper"]);
    assert.match(readFileSync(join(workDir, "lib", "helper.py"), "utf8"), /# scope: game/);
    const invalid = await python.run("@tool(scope='other')\ndef bad():\n    return 1", undefined, { publishTools: true });
    assert.match(invalid.error ?? "", /scope/);
    assert.deepEqual(invalid.decoratedTools, []);
  } finally {
    python.close();
  }
});


test("saved aliases cannot silently inherit permission for a newer component version", async () => {
  const { python } = await session();
  const ref = { kind: "tool" as const, name: "sample_a", version: 1, hash: "a".repeat(64) };
  let current = ref;
  python.componentIdentity = () => current;
  try {
    await python.run("@tool\ndef sample_a():\n    return 17", undefined, { publishTools: true });
    await python.run("old_a = sample_a\nprint(old_a())");
    current = { ...ref, version: 2, hash: "b".repeat(64) };
    python.setComponentPolicy({ allow: [current], maxActionsPerCall: 16 });
    const stale = await python.run("old_a()");
    assert.match(stale.error ?? "", /inactive tool|version/);
  } finally { python.close(); }
});

test("component allowlist blocks dependency aliases before the denied body executes", async () => {
  const { python, bridge } = await session();
  const ref = (name: string) => ({ kind: "tool" as const, name, version: 1, hash: "a".repeat(64) });
  python.componentIdentity = ref;
  try {
    const published = await python.run("@tool\ndef sample_a():\n    return 17\n@tool\ndef sample_b():\n    from sample_a import sample_a as dependency\n    return dependency()", undefined, { publishTools: true });
    assert.equal(published.error, undefined);
    assert.match((await python.run("print(sample_b())")).text, /17/);
    python.setComponentPolicy({ allow: [ref("sample_b")], maxActionsPerCall: 16 });
    const denied = await python.run("sample_b()");
    assert.match(denied.error ?? "", /inactive tool/);
    assert.equal(bridge.used, 0);
  } finally { python.close(); }
});

test("component policy blocks saved callable aliases and restores default allowance", async () => {
  const { python, bridge } = await session();
  try {
    await python.run("@tool\ndef sample_a():\n    return 17\n@tool\ndef sample_b():\n    return 23", undefined, { publishTools: true });
    await python.run("saved_a = sample_a\nsaved_b = sample_b");
    python.setComponentPolicy({ allow: [], maxActionsPerCall: 0 });
    for (const code of ["saved_a()", "saved_b()", "import sample_a"]) {
      const denied = await python.run(code);
      assert.match(denied.error ?? "", /inactive tool|ModuleNotFoundError/);
    }
    await python.run("submit_actions('DOWN')");
    assert.equal(bridge.used, 0);
    python.setComponentPolicy({ allow: null, maxActionsPerCall: 16 });
    const restored = await python.run("print(sample_a(), sample_b())");
    assert.equal(restored.error, undefined);
    assert.match(restored.text, /17 23/);
  } finally { python.close(); }
});

test("inactive published tools leave the Python import namespace and can be restored", async () => {
  const workDir = join(mkdtempSync(join(tmpdir(), "layered-tool-active-")), "work");
  const { python } = await session({ workDir });
  let available = true;
  python.toolAvailable = name => name !== "helper" || available;
  try {
    const created = await python.run("@tool\ndef helper():\n    return 7", undefined, { publishTools: true });
    assert.equal(created.error, undefined);
    assert.match((await python.run("saved_helper = helper\nprint(helper())")).text, /7/);
    available = false;
    const inactive = await python.run("helper()");
    assert.match(inactive.error ?? "", /NameError/);
    const aliased = await python.run("saved_helper()");
    assert.match(aliased.error ?? "", /inactive tool/);
    const afterSync = await python.run("open(\"work/claims/check.py\", \"w\").write(\"def check(t): return None\")\nsaved_helper()");
    assert.match(afterSync.error ?? "", /inactive tool/);
    const imported = await python.run("import helper");
    assert.match(imported.error ?? "", /ModuleNotFoundError/);
    available = true;
    const restored = await python.run("print(helper())");
    assert.equal(restored.error, undefined);
    assert.match(restored.text, /7/);
  } finally {
    python.close();
  }
});


test("frames_of outside recorded history names the valid range instead of a bare index error", async () => {
  const { python } = await session();
  try {
    await python.run("submit_actions('UP')");
    const out = await python.run([
      "try:",
      "    frames_of(99)",
      "except IndexError as exc:",
      "    print('RANGE', exc)",
    ].join("\n"));
    assert.match(out.text, /RANGE frames_of\(99\): recorded history covers indexes -2\.\.1 \(2 entries\)/);
    const negative = await python.run("print(len(frames_of(-1)))");
    assert.match(negative.text, /^1/);
  } finally {
    python.close();
  }
});

test("multiple decorated tools roll back if publication fails partway", async () => {
  const workDir = join(mkdtempSync(join(tmpdir(), "layered-tool-rollback-")), "work");
  const { python } = await session({ workDir });
  try {
    const old = await python.run("@tool\ndef first():\n    return 1", undefined, { parentReadonlyTools: true, publishTools: true });
    assert.equal(old.error, undefined);
    const originalFile = (python as any).file.bind(python);
    (python as any).file = (request: any, ...args: any[]) => request.t === "file" && request.op === "write" && request.path === "work/lib/second.py"
      ? { error: "simulated storage failure" } : originalFile(request, ...args);
    const failed = await python.run("@tool\ndef first():\n    return 2\n@tool\ndef second():\n    return 3", undefined, { parentReadonlyTools: true, publishTools: true });
    assert.match(failed.error ?? "", /simulated storage failure/);
    assert.deepEqual(failed.decoratedTools, []);
    assert.match(readFileSync(join(workDir, "lib", "first.py"), "utf8"), /return 1/);
    assert.equal(existsSync(join(workDir, "lib", "second.py")), false);
    const restored = await python.run("print(first())");
    assert.equal(restored.error, undefined);
    assert.match(restored.text, /1/);
  } finally {
    python.close();
  }
});

test("deterministicGraphFriction populates graph_frontier, pauses changed known edges while allowing RESET", async () => {
  const { python } = await session({ deterministicGraphFriction: true });
  try {
    const first = await python.run("r = submit_actions('UP', stop_on_noop=False)\nprint(r['executed_count'])");
    assert.match(first.text, /1/);
    assert.match(python.state().graph_frontier ?? "", /frontiers|frontier|untried/i);

    const reset = await python.run("r = submit_actions('RESET')\nprint(r['executed_count'])");
    assert.match(reset.text, /^1/);
    assert.match(python.state().known_edges_here ?? "", /UP->/);

    const replayBlocked = await python.run("r = submit_actions('UP', stop_on_noop=False)\nprint(r['stop_reason'], r['executed_count'], r['lines'][0])");
    assert.match(replayBlocked.text, /known_edge 0 UP paused: known edge/);

    const forced = await python.run("r = submit_actions('UP', force=True, stop_on_noop=False)\nprint(r['executed_count'])");
    assert.match(forced.text, /1/);

    await python.run("submit_actions('RESET', force=True)");
    const replayOk = await python.run("r = submit_actions(['UP'], replay_prefix=True, stop_on_noop=False)\nprint(r['executed_count'])");
    assert.match(replayOk.text, /1/);
  } finally {
    python.close();
  }
});

test("recovery RESET runs with graph friction enabled", async () => {
  const bridge = new FakeBridge();
  let gameOver = true;
  const origFrame = bridge.frame.bind(bridge);
  bridge.frame = () => ({ ...origFrame(), state: gameOver ? "GAME_OVER" : "NOT_FINISHED" });
  const origAct = bridge.act.bind(bridge);
  bridge.act = async (payload: { action: string }) => {
    if (payload.action === "RESET") gameOver = false;
    return origAct(payload);
  };
  const python = new LayeredPython(bridge as any, config({ deterministicGraphFriction: true }));
  await python.init();
  try {
    const res = await python.run("r = submit_actions('RESET')\nprint(r['executed_count'], r['stop_reason'])");
    assert.match(res.text, /^1 None/m);
  } finally {
    python.close();
  }
});

test("live verify contradiction records two live witnesses then stops repeating", async () => {
  const { python } = await session({ timeoutMs: 1200 });
  try {
    await python.run("submit_actions(['UP', 'DOWN'], stop_on_noop=False)");
    await python.syncMemoryChecks([
      { id: "probe/once", expr: "False if t.action == 'DOWN' else None" },
    ]);
    const live1 = await python.run("r = submit_actions('DOWN', stop_on_noop=False)\nprint('L1:', r['lines'][0])");
    assert.match(live1.text, /L1:.*\[verify\/probe\/once failed/);
    const live2 = await python.run("r = submit_actions('DOWN', stop_on_noop=False)\nprint('L2:', r['lines'][0])");
    assert.match(live2.text, /\[verify\/probe\/once failed/);
    const live3 = await python.run("r = submit_actions('DOWN', stop_on_noop=False)\nprint('L3:', r['lines'][0])");
    assert.doesNotMatch(live3.text, /\[verify\/probe\/once failed/);
    assert.equal(python.memoryCheckStats["probe/once"].counter, 3);
  } finally {
    python.close();
  }
});

test("host-executed # role: preflight tool blocks disallowed actions, fails open on error, and allows force=True", async () => {
  const workDir = join(mkdtempSync(join(tmpdir(), "layered-preflight-")), "work");
  const { python, bridge } = await session({ workDir });
  try {
    const pub = await python.run([
      "@tool",
      "def guard_up(frame, action):",
      "    # role: preflight",
      "    if action['action'] == 'UP':",
      "        return {'allow': False, 'reason': 'blocked_up'}",
      "    return {'allow': True}",
    ].join("\n"), undefined, { parentReadonlyTools: true, publishTools: true });
    assert.equal(pub.error, undefined);
    python.setPreflightTool("guard_up");

    const blocked = await python.run("r = submit_actions('UP', stop_on_noop=False)\nprint(r['stop_reason'], r['executed_count'], r['lines'][0])");
    assert.match(blocked.text, /preflight_blocked 0 \[preflight\/guard_up blocked UP: blocked_up/);
    assert.equal(bridge.used, 0);
    assert.equal(blocked.preflightInvocations?.length, 1);
    assert.deepEqual(blocked.preflightInvocations?.[0], { name: "guard_up", ok: true, blocked: true });

    const forced = await python.run("r = submit_actions('UP', force=True, stop_on_noop=False)\nprint(r['executed_count'])");
    assert.match(forced.text, /^1/m);
    assert.equal(bridge.used, 1);

    await python.run([
      "@tool",
      "def guard_err(frame, action):",
      "    # role: preflight",
      "    raise RuntimeError('preflight boom')",
    ].join("\n"), undefined, { parentReadonlyTools: true, publishTools: true });
    python.setPreflightTool("guard_err");
    const open = await python.run("r = submit_actions('DOWN', stop_on_noop=False)\nprint(r['executed_count'])");
    assert.match(open.text, /^1/m);
    assert.equal(open.preflightInvocations?.[0]?.ok, false);
    assert.match(open.preflightInvocations?.[0]?.error ?? "", /RuntimeError: preflight boom/);
  } finally {
    python.close();
  }
});

test("setComponentPolicy gates # role: preflight execution by allowlist and exact version/hash", async () => {
  const workDir = join(mkdtempSync(join(tmpdir(), "layered-preflight-policy-")), "work");
  const { python, bridge } = await session({ workDir });
  try {
    await python.run([
      "@tool",
      "def guard_up(frame, action):",
      "    # role: preflight",
      "    return {'allow': action['action'] != 'UP', 'reason': 'policy_guard'}",
    ].join("\n"), undefined, { parentReadonlyTools: true, publishTools: true });
    const h1 = "a".repeat(64);
    let activeVersion = 1;
    python.componentIdentity = (name: string) => name === "guard_up" ? { kind: "tool", name: "guard_up", version: activeVersion, hash: h1 } : undefined;
    python.setPreflightTool("guard_up");

    python.setComponentPolicy({ allow: [], maxActionsPerCall: 8 });
    const excluded = await python.run("r = submit_actions('UP', stop_on_noop=False)\nprint(r['stop_reason'], r['executed_count'])");
    assert.match(excluded.text, /^None 1/m);
    assert.equal(excluded.preflightInvocations?.length, 0);
    assert.equal(bridge.used, 1);

    python.setComponentPolicy({ allow: [{ kind: "tool", name: "guard_up", version: 1, hash: h1 }], maxActionsPerCall: 8 });
    const allowed = await python.run("r = submit_actions('UP', stop_on_noop=False)\nprint(r['stop_reason'], r['executed_count'])");
    assert.match(allowed.text, /^preflight_blocked 0/m);
    assert.deepEqual(allowed.preflightInvocations, [{ name: "guard_up", ok: true, blocked: true }]);
    assert.equal(bridge.used, 1);

    await python.run("submit_actions('RESET', confirm_reset=True)");
    activeVersion = 2;
    const stale = await python.run("r = submit_actions('UP', stop_on_noop=False)\nprint(r['stop_reason'], r['executed_count'])");
    assert.match(stale.text, /^None 1/m);
    assert.equal(stale.preflightInvocations?.length, 0);
    assert.equal(bridge.used, 3);
  } finally {
    python.close();
  }
});

test("untried_here_count and frontier_states_count track state graph exploration and reset on level change", async () => {
  const { python } = await session();
  try {
    await python.run("submit_actions('UP', stop_on_noop=False)");
    const st1 = python.state();
    assert.equal(st1.untried_here_count, 2);
    assert.equal(st1.frontier_states_count, 2);

    await python.run("submit_actions('UP', stop_on_noop=False)");
    const st2 = python.state();
    assert.equal(st2.level, 2);
    assert.equal(st2.untried_here_count, 2);
    assert.equal(st2.frontier_states_count, 0);
  } finally {
    python.close();
  }
});

test("Phase 1: actor_origin, active_guards (multi-preflight, hard_fatal_guard), and guardEvents work end-to-end", async () => {
  const workDir = join(mkdtempSync(join(tmpdir(), "layered-active-guards-")), "work");
  const { python, bridge } = await session({ workDir });
  try {
    await python.run([
      "@tool",
      "def g_one(frame, action):",
      "    # role: preflight",
      "    return {'allow': action['action'] != 'UP', 'reason': 'no_up'}",
      "@tool",
      "def g_two(frame, action):",
      "    # role: preflight",
      "    if action['action'] in ('DOWN', 'RESET'):",
      "        return {'allow': False, 'reason': 'hard_down', 'hard': True}",
      "    return {'allow': True}",
    ].join("\n"), undefined, { parentReadonlyTools: true, publishTools: true });

    python.setActiveGuards({
      preflight_tools: ["g_one", "g_two"],
      block_known_fatal_edge: true,
      hard_fatal_guard: true,
    });

    const reset = await python.run("r = submit_actions('RESET')\nprint(r['stop_reason'], r['executed_count'])");
    assert.match(reset.text, /^None 1/m);
    assert.equal(reset.steps?.[0]?.actor_origin, "solver_voluntary");
    assert.deepEqual(reset.guardEvents, []);
    assert.deepEqual(reset.preflightInvocations, []);

    const hardBlocked = await python.run("r = submit_actions('DOWN', force=True, stop_on_noop=False)\nprint(r['stop_reason'], r['executed_count'])");
    assert.match(hardBlocked.text, /^hard_guard_blocked 0/m);
    assert.equal(hardBlocked.guardEvents?.[0]?.guard, "g_two");

    const upBlocked = await python.run("r = submit_actions('UP', stop_on_noop=False)\nprint(r['stop_reason'], r['executed_count'])");
    assert.match(upBlocked.text, /^preflight_blocked 0/m);

    const upForced = await python.run("r = submit_actions('UP', force=True, stop_on_noop=False)\nprint(r['executed_count'])");
    assert.match(upForced.text, /^1/m);
    assert.equal(upForced.guardEvents?.[0]?.outcome, "overridden");
    assert.equal(upForced.guardEvents?.[0]?.guard, "g_one");
    assert.equal(bridge.used, 2);
  } finally {
    python.close();
  }
});

test("Phase 2: dryRunGuardReplay and dryRunCompletionCheck validate guards and completion checks against recorded _T without side effects", async () => {
  const workDir = join(mkdtempSync(join(tmpdir(), "layered-dryrun-")), "work");
  const { python } = await session({ workDir });
  try {
    await python.run("submit_actions('UP', stop_on_noop=False)");
    await python.run("submit_actions('UP', stop_on_noop=False)");
    await python.run("submit_actions('RESET', confirm_reset=True, stop_on_noop=False)");

    await python.run([
      "@tool",
      "def block_up(frame, action):",
      "    # role: preflight",
      "    return {'allow': action['action'] != 'UP', 'reason': 'blocks_up'}",
      "@tool",
      "def bad_cc():",
      "    return {'done': True}",
      "@tool",
      "def good_cc():",
      "    return {'done': current_frame.level >= 2}",
    ].join("\n"), undefined, { parentReadonlyTools: true, publishTools: true });

    const badReplay = await python.dryRunGuardReplay({ preflight_name: "block_up" });
    assert.ok(badReplay.blocked_progress_steps.length >= 1);

    assert.equal(badReplay.total_tested, 2, "RESET is excluded from preflight replay");

    const badCc = await python.dryRunCompletionCheck("bad_cc", 1);
    assert.equal(badCc.tested, true);
    assert.equal(badCc.pre_done, true);
    assert.equal(badCc.post_done, true);
    assert.equal(badCc.valid, false);

    const goodCc = await python.dryRunCompletionCheck("good_cc", 1);
    assert.equal(goodCc.tested, true);
    assert.equal(goodCc.pre_done, false);
    assert.equal(goodCc.post_done, true);
    assert.equal(goodCc.valid, true);
  } finally {
    python.close();
  }
});


test("guard replay reports an isolated new state as unconfirmed", async () => {
  const { python } = await session({ timeoutMs: 1200 });
  try {
    await python.run("submit_actions('UP', stop_on_noop=False)");
    const replay = await python.dryRunGuardReplay({ preflight_source: "def guard(frame, action):\n    return {'allow': False}" });
    assert.deepEqual(replay.blocked_progress_steps, []);
    assert.equal(replay.blocked_unconfirmed_steps?.length, 1);
  } finally {
    python.close();
  }
});

test("remember persists deduplicated atomic facts to work/FACTS.md across kernel restarts", async () => {
  const workDir = join(mkdtempSync(join(tmpdir(), "layered-remember-")), "work");
  const { python } = await session({ workDir });
  try {
    const first = await python.run([
      "print(remember('Moving into hazard color triggers death', kind='fatal'))",
      "print(remember('Moving into hazard color triggers death', kind='confirmed'))",
      "print(remember('Door opens after pressing switch', kind='rule'))",
    ].join("\n"));
    assert.equal(first.error, undefined);
    assert.match(first.text, /'count': 2/);
    const facts = readFileSync(join(workDir, "FACTS.md"), "utf8");
    assert.match(facts, /- \[L\d+ s\d+ confirmed\] Moving into hazard color triggers death/);
    assert.match(facts, /- \[L\d+ s\d+ rule\] Door opens after pressing switch/);
    assert.equal((facts.match(/Moving into hazard color triggers death/g) ?? []).length, 1);
  } finally {
    python.close();
  }
  const restarted = await session({ workDir });
  try {
    const again = await restarted.python.run("print(open('work/FACTS.md').read())");
    assert.match(again.text, /Door opens after pressing switch/);
  } finally {
    restarted.python.close();
  }
});

test("CellTimeoutError surfaces traceback frame and actionable hint while keeping kernel usable", async () => {
  const { python } = await session({ timeoutMs: 120 });
  try {
    const timed = await python.run([
      "print('partial_progress')",
      "while True:",
      "    pass",
    ].join("\n"));
    assert.match(String(timed.error ?? ""), /CellTimeoutError: compute soft-timeout exceeded/);
    assert.match(String(timed.error ?? ""), /<python>/);
    assert.match(String(timed.error ?? ""), /node\/iteration cap/);
    assert.match(timed.text, /partial_progress/);
    const ok = await python.run("print('recovered_cell')");
    assert.equal(ok.error, undefined);
    assert.match(ok.text, /recovered_cell/);
  } finally {
    python.close();
  }
});
