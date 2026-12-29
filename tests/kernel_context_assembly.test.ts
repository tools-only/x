import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { installFrontierPi } from "../integrations/frontier_engineering/pi_extension.ts";

function frontier(t: TestContext, options: Record<string, unknown> = {}) {
  const base = mkdtempSync(join(tmpdir(), "ctxasm-"));
  t.after(() => rmSync(base, { force: true, recursive: true }));
  const root = join(base, "runtime");
  const workspace = join(base, "workspace");
  mkdirSync(join(workspace, "task_files"), { recursive: true });
  const tools = new Map<string, any>(), commands = new Map<string, any>();
  const hooks = new Map<string, any>();
  let activeTools: string[] | undefined;
  installFrontierPi({ registerTool: (tool: any) => tools.set(tool.name, tool), on: (name: string, fn: any) => hooks.set(name, fn),
    getActiveTools: () => activeTools ?? [...tools.keys()], setActiveTools: (names: string[]) => { activeTools = names; },
    registerCommand: (name: string, command: any) => commands.set(name, command) } as any, {
    root, workspace_root: workspace, output_dir: root, task_files: join(workspace, "task_files"), archive: join(root, "archive"),
    harness_tools: join(root, "tools"), state_file: join(root, "state.json"), target_name: "solver.py",
    task_prompt: "solve", export_tools_dir: join(root, "export"), max_turns_per_iteration: 10,
    evolution_arm: "pure_meta", ...options,
  } as any);
  let sequence = 0;
  async function sync(event: object) {
    appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: ++sequence, ...event }) + "\n");
    await commands.get("_cognitive_sync").handler(String(sequence));
  }
  const rows = (file: string) => readFileSync(join(root, file), "utf8").trim().split("\n").map(line => JSON.parse(line));
  async function settle(iteration: number, extra: object = {}) {
    await sync({ type: "input", task: { prompt: "opt", iteration } });
    writeFileSync(join(workspace, "solver.py"), `answer = ${iteration}\n`);
    const submitted = await tools.get("submit_candidate").execute(`s${iteration}`, {});
    assert.ok(!submitted.isError, JSON.stringify(submitted));
    await sync({ type: "receipt", receipt: { iteration, status: "executed", valid: true, episode_complete: true, action_id: submitted.details.action_id, ...extra } });
  }
  const startTask = () => hooks.get("before_agent_start")({ systemPrompt: "BASE" },
    { model: { id: "m", provider: "p" }, thinkingLevel: "off" });
  return { root, workspace, rows, settle, startTask, tools, hooks, commands };
}

// The structured continuity block has no aggregate cap: stateCap bounds only the two renderers it is
// passed to. Recording a hardcoded 2400 as the block's max_chars made measured context pressure
// unreadable (Frontier passes 600), so the assembly budget had no data to be designed against.
test("structured continuity delivery reports the real per-renderer cap and accounts for every segment", async t => {
  const { settle, rows, startTask } = frontier(t);
  await settle(1);
  const prompt = await startTask();
  assert.match(prompt.systemPrompt, /^BASE/);

  const delivery = rows("process-evidence.jsonl").findLast((event: any) => event.type === "continuity_delivery");
  assert.ok(delivery, "expected a continuity_delivery record");
  assert.equal(delivery.mode, "structured");

  // Frontier sets compactMemoryInlineMaxChars=600, so stateCap clamps to 600 — not the former 2400.
  assert.equal(delivery.state_cap, 600);
  assert.equal(delivery.max_chars, undefined, "max_chars must not claim a cap the structured block does not have");

  const segments = delivery.segment_chars as Record<string, number>;
  assert.ok(segments && typeof segments === "object", `expected segment_chars, got ${JSON.stringify(delivery)}`);
  const names = Object.keys(segments);
  assert.ok(names.length > 0, "expected at least one rendered segment");
  for (const [name, chars] of Object.entries(segments)) {
    assert.ok(Number.isInteger(chars) && chars > 0, `segment ${name} must report a positive char count, got ${chars}`);
  }
  // Empty segments are dropped before joining with "\n", so the recorded sizes must account for the
  // whole delivered block. Without this the per-segment numbers could silently omit a segment.
  const joined = Object.values(segments).reduce((sum, chars) => sum + chars, 0) + (names.length - 1);
  assert.equal(delivery.chars, joined, `chars must equal the sum of segment_chars plus separators: ${JSON.stringify(segments)}`);
});

// The TASK system prompt had no measured size at all: ~16 segments concatenated with no aggregate
// cap. Without per-segment sizes an assembly budget and a drop order cannot be designed, and the
// zero-value/ordering decisions they block have no data to be judged against.
test("task prompt assembly reports the delivered size and accounts for it segment by segment", async t => {
  const { settle, rows, startTask } = frontier(t);
  await settle(1);
  const prompt = await startTask();

  const assembly = rows("process-evidence.jsonl").findLast((event: any) => event.type === "task_prompt_assembly");
  assert.ok(assembly, "expected a task_prompt_assembly record");
  // Ties the measurement to what actually reached the model rather than to an intermediate value.
  assert.equal(assembly.total_chars, prompt.systemPrompt.length);

  const segments = assembly.segment_chars as Record<string, number>;
  assert.equal(segments.base, "BASE".length);
  assert.ok(segments.continuity > 0, `continuity segment should be present, got ${JSON.stringify(segments)}`);
  for (const [name, chars] of Object.entries(segments)) {
    assert.ok(Number.isInteger(chars) && chars >= 0, `segment ${name} reported ${chars}`);
  }
  // A negative residual means a segment is counted twice; unmeasured template text keeps it positive.
  assert.ok(assembly.residual_chars >= 0,
    `residual must not be negative (double-counted segment): ${assembly.residual_chars}, ${JSON.stringify(segments)}`);
});

// A single latestRole slot was cleared on entry to every runRole call, so the checker that runs on
// submit erased the digest produced on the input sync and several observers overwrote one another
// inside one run. An automatically mounted observer could therefore do its work and still deliver
// nothing to the next prompt — which is why enabling observers was not enough on its own.
test("a checker run does not erase the digest observation from the same unit", async t => {
  const { tools, commands, startTask, root } = frontier(t);
  const publish = (name: string, role: string, body: string) => tools.get("reflect_component").execute(`p-${name}`,
    { op: "define", kind: "tool", name, role, body, summary: `${role} observer`, scope: "run" });
  for (const [name, role, returns] of [
    ["seen_digest", "digest", "{'seen': True}"],
    ["other_digest", "digest", "{'other': True}"],
    // The documented checker contract, published through the real Frontier gate (pi_extension wires
    // validateCandidate to it). It needed `{'ok': True, 'done': False}` until the gate was split by
    // role: `ok` alone passed publication and then failed runRole, `done` alone was refused outright.
    ["done_check", "checker", "{'done': False}"],
  ] as const) {
    const published = await publish(name, role, `def ${name}(args):\n    return ${returns}`);
    assert.ok(!published.isError, `${name} (${role}): ${JSON.stringify(published)}`);
  }

  appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: 1, type: "input", task: { prompt: "opt", iteration: 1 } }) + "\n");
  await commands.get("_cognitive_sync").handler("1");
  writeFileSync(join(root, "..", "workspace", "solver.py"), "answer = 1\n");
  const submitted = await tools.get("submit_candidate").execute("s1", {});
  assert.ok(!submitted.isError, JSON.stringify(submitted));

  const prompt = (await startTask()).systemPrompt;
  assert.match(prompt, /DIGEST at public event \d+: seen_digest/, `first digest missing:\n${prompt.slice(-1200)}`);
  assert.match(prompt, /DIGEST at public event \d+: other_digest/, `second digest missing:\n${prompt.slice(-1200)}`);
  assert.match(prompt, /CHECKER at public event \d+: done_check/, `checker observation missing:\n${prompt.slice(-1200)}`);
});

test("rolling summary delivery keeps reporting its own aggregate cap", async t => {
  const { settle, rows, startTask } = frontier(t, { continuity_mode: "rolling_summary" });
  await settle(1);
  await startTask();

  const delivery = rows("process-evidence.jsonl").findLast((event: any) => event.type === "continuity_delivery");
  assert.ok(delivery, "expected a continuity_delivery record");
  assert.equal(delivery.mode, "rolling_summary");
  assert.ok(Number.isInteger(delivery.max_chars) && delivery.max_chars > 0,
    `rolling_summary has a real aggregate cap and must report it, got ${delivery.max_chars}`);
  assert.equal(delivery.state_cap, undefined);
});
