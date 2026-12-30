import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { computeLocalTrend } from "../packages/cognitive-harness/src/kernel/experiment_ledger.ts";
import { installPiHost, type PiHostOptions } from "../packages/cognitive-harness/src/kernel/host_pi.ts";
import { buildCompactDossier } from "../packages/cognitive-harness/src/kernel/host_pi_compact_dossier.ts";

function host(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "j4-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const workspaceRoot = join(root, "workspace");
  mkdirSync(workspaceRoot, { recursive: true });
  const tools = new Map<string, any>(), commands = new Map<string, any>(), hooks = new Map<string, any>();
  installPiHost({ registerTool: (tool: any) => tools.set(tool.name, tool), on: (name: string, fn: any) => hooks.set(name, fn),
    registerCommand: (name: string, command: any) => commands.set(name, command) } as any, {
    root, adapter: {
      domainId: "j4_test",
      describe: () => ({ taskPrompt: "", nativeTools: [{ name: "submit_candidate" }], unitName: "unit", budgets: {} }),
      onInput: (raw: any) => [{ unitId: 1, actor: "system", kind: "input", payload: { goalSummary: "task", ...raw } }],
      onReceipt: (raw: any) => [{ unitId: 1, actor: "system", kind: "receipt",
        payload: { ...(raw.receipt ?? raw), valid: (raw.receipt ?? raw).status === "executed" } }],
      closeUnit: (raw: any) => ({ unitId: 1, valid: (raw.receipt ?? raw).status === "executed", done: false,
        failures: 0, provenance: "evaluator", summary: "settled" }),
    },
    reviewPrompt: "ADAPT review", prime: [true, true, true, true], evolutionEnabled: true,
    submission: { name: "submit_candidate", detailsKey: "candidate" }, queryMarker: "## Current task query",
    workspacePolicy: { workspaceRoot, enableWorkTool: false },
  } as PiHostOptions);
  const rows = (file: string) => readFileSync(join(root, file), "utf8").trim().split("\n").map(line => JSON.parse(line));

  let sequence = 0;
  async function sync(event: object) {
    appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: ++sequence, ...event }) + "\n");
    await commands.get("_cognitive_sync").handler(String(sequence));
  }
  const input = () => sync({ type: "input", task: { target: "x.py" } });
  async function submit(id: string) {
    const action = await tools.get("submit_candidate").execute(id, { action: { answer: id } });
    assert.ok(!action.isError, JSON.stringify(action));
    return action.details.action_id;
  }
  const receipt = (actionId: string, answer: string, episodeComplete = true) => sync({ type: "receipt", receipt: {
    action_id: actionId, action: { answer }, status: "executed", episode_complete: episodeComplete,
    run_complete: false, score: 1 } });
  async function unit(id: string) {
    await input();
    await receipt(await submit(id), id);
  }
  async function publish(args: Record<string, unknown>) {
    const published = await tools.get("reflect_component").execute(`p-${args.name}`, { op: "define", scope: "run", ...args });
    assert.ok(!published.isError, JSON.stringify(published));
    return published.content[0].text as string;
  }
  const prompt = async () => (await hooks.get("before_agent_start")({ systemPrompt: "BASE" },
    { model: { id: "fixture", provider: "fixture" }, thinkingLevel: "off" })).systemPrompt as string;
  return { root, rows, input, submit, receipt, unit, publish, prompt };
}

const MEMORY_BODY = "J4_MEMORY_BODY check:tool:verify_it";
// The unlabelled inline line only: probation memories also render, explicitly marked as candidates.
const INJECTED = /MEMORY note v1: J4_MEMORY_BODY/;
const NOTICE = /unverified memory is offered only as a candidate to verify/;

async function publishCheckedMemory(h: ReturnType<typeof host>, verdict: string) {
  await h.publish({ kind: "tool", name: "verify_it", summary: "check",
    body: `def verify_it(args):\n    return {'status': '${verdict}', 'witness': 'w'}` });
  return h.publish({ kind: "memory", name: "note", summary: "a note", body: MEMORY_BODY });
}

test("J4-1 a checked memory with no check record is not injected", async t => {
  const h = host(t);
  await h.input();
  await publishCheckedMemory(h, "supported");
  assert.doesNotMatch(await h.prompt(), INJECTED, "a memory with no check record must not be injected");
});

test("J4-1 publishing a checked memory with no check record says it is unverified", async t => {
  const h = host(t);
  await h.input();
  const published = await publishCheckedMemory(h, "supported");
  assert.match(published, NOTICE, `publish result must say the memory is unverified: ${published}`);
});

for (const [verdict, injected] of [["unknown", false], ["counterexample", false], ["supported", true]] as const) {
  test(`J4-1 a memory whose latest check is ${verdict} is ${injected ? "" : "not "}injected`, async t => {
    const h = host(t);
    await h.input();
    await publishCheckedMemory(h, verdict);
    await h.receipt(await h.submit("a1"), "a1", false);
    assert.equal(h.rows("memory-checks.jsonl").at(-1).status, verdict);
    assert.equal(INJECTED.test(await h.prompt()), injected,
      `latest check ${verdict} must ${injected ? "" : "not "}inject the memory`);
  });
}

// The notice is rendered at publication, before this version can have been checked by a receipt, so
// the recorded verdict is seeded rather than produced.
for (const [status, noticed] of [["unknown", true], ["counterexample", true], ["supported", false]] as const) {
  test(`J4-1 the publish notice for a latest check of ${status} is ${noticed ? "" : "not "}rendered`, async t => {
    const h = host(t);
    await h.input();
    appendFileSync(join(h.root, "memory-checks.jsonl"),
      JSON.stringify({ sequence: 1, memory: "note", version: 1, status, witness: "w" }) + "\n");
    const published = await publishCheckedMemory(h, "supported");
    assert.match(published, /memory\/note v1 /, published);
    assert.equal(NOTICE.test(published), noticed, published);
  });
}

test("J4-2 a checker verdict survives the unit boundary, a digest snapshot does not", async t => {
  const h = host(t);
  await h.input();
  await h.publish({ kind: "tool", name: "done_check", role: "checker", summary: "checker",
    body: "def done_check(args):\n    return {'done': False, 'violations': ['J4_VIOLATION']}" });
  await h.publish({ kind: "tool", name: "seen_digest", role: "digest", summary: "digest",
    body: "def seen_digest(args):\n    return {'seen': True}" });
  await h.unit("a1");

  const next = await h.prompt();
  assert.match(next, /CHECKER at public event 2: done_check ok: .*J4_VIOLATION/,
    `the checker run on unit 1 must reach unit 2: ${next.slice(-800)}`);
  assert.doesNotMatch(next, /DIGEST at public event/, "per-unit snapshots must not cross the boundary");

  await h.unit("a2");
  const later = await h.prompt();
  assert.deepEqual(later.match(/CHECKER at public event \d+/g), ["CHECKER at public event 4"],
    "the next run of the same checker must replace its earlier entry");
});

test("J4-3 rows without a check status do not crowd out real failures in the dossier", () => {
  const decisions = Array.from({ length: 5 }, () => ({ sequence: 5, settlement: "executed", adapt_due: false }));
  const output = buildCompactDossier({
    passTrack: "engineering_l1_l3", passSignals: ["periodic"],
    boundary: { sequence: 20, cadenceSnapshot: {}, policy: {}, task: { prompt: "task" } },
    brief: {}, evidence: {}, reviews: [], findings: [], processEvents: [],
    checks: [
      { sequence: 5, memory: "note", status: "counterexample", witness: "w1" },
      { sequence: 5, tool: "done_check", status: "error" },
      { sequence: 5, memory: "fine", status: "supported" },
      { sequence: 5, tool: "seen", status: "ok" },
      ...decisions,
    ],
    system: { store: { list: () => [] }, componentAttribution: () => [], control: { getControls: () => ({}) },
      continuity: { snapshot: () => ({}) } },
    roleOf: () => undefined, unitMetaByIndex: new Map(), lastTaskSequence: 1,
    root: ".", records: () => [],
  });
  const recent = JSON.parse(output).recent_failures_and_checks?.recent_checks;
  assert.deepEqual(recent?.map((check: any) => check.status), ["counterexample", "error"], JSON.stringify(recent));
});

test("J4-4 the local trend is the three newest scored rows, oldest to newest", () => {
  const rows = [1, 2, 3, 4, 5].map(score => ({ branch: "b", metrics: { score, wall_s: score * 10 } }));
  const trend = computeLocalTrend([...rows, { branch: "b", metrics: {} }, { branch: "other", metrics: { score: 99 } }], "b");
  assert.deepEqual(trend, { n: 3, trend: "3->4->5", latest_s: 50 });
});
