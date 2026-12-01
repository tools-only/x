import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LayeredPython, type LayeredConfig } from "../demo/arc_layered_python.ts";

type ActionCall = { action: string; x?: number; y?: number; reasoning?: string };

/** Only the environment boundary is synthetic; all action parsing and guards run in the real kernel. */
class ContractBridge {
  calls: ActionCall[] = [];
  used = 0;
  row = 10;
  changed = 0;
  stateName = "NOT_FINISHED";

  frame() {
    const grid = Array.from({ length: 16 }, () => Array(16).fill(0));
    grid[this.row][8] = 1;
    return {
      frames: [grid], state: this.stateName, levels_completed: 0, win_levels: 2,
      agent_available_actions: this.stateName === "GAME_OVER"
        ? ["RESET"] : ["RESET", "ACTION1", "ACTION2", "ACTION6"],
      action_budget: { total_used: this.used, total_maximum: 50, used: this.used, maximum: 50 },
      observation_delta: { changed_cells: this.changed },
    };
  }

  async state() { return this.frame(); }

  async act(call: ActionCall) {
    this.calls.push({ ...call });
    if (!this.frame().agent_available_actions.includes(call.action)) {
      throw Object.assign(new Error(`action ${JSON.stringify(call.action)} is not currently available`), { status: 400 });
    }
    const previousRow = this.row;
    this.used += 1;
    if (call.action === "ACTION1") this.row -= 1;
    if (call.action === "RESET") { this.row = 10; this.stateName = "NOT_FINISHED"; }
    this.changed = this.row === previousRow ? 0 : 2;
    return this.frame();
  }
}

async function session(t: TestContext, extra: Partial<LayeredConfig> = {}, initialState = "NOT_FINISHED") {
  const bridge = new ContractBridge();
  bridge.stateName = initialState;
  const python = new LayeredPython(bridge as any, {
    numericGrid: true, undo: false, timeoutMs: 30000, outputChars: 4096,
    maxActionsPerCall: 16, competition: false, expect: true, graph: false,
    workDir: join(mkdtempSync(join(tmpdir(), "layered-action-contract-")), "work"),
    ...extra,
  });
  t.after(() => python.close());
  await python.init();
  return { bridge, python };
}

test("coordinate MOUSE label strings dispatch a structured ACTION6 call", async t => {
  const { bridge, python } = await session(t);
  const outcome = await python.run("submit_actions('MOUSE(x=3,y=5)')");
  assert.equal(outcome.error, undefined);
  assert.deepEqual(bridge.calls, [{ action: "ACTION6", x: 3, y: 5 }]);
  assert.equal(outcome.acted?.executed, 1);
  assert.deepEqual(outcome.acted?.actions, ["MOUSE(x=3,y=5)"]);
});

test("raw ACTION6 and MOUSE dictionaries share known-noop suppression", async t => {
  const { bridge, python } = await session(t, { skipNoops: true });
  const first = await python.run("submit_actions({'action':'ACTION6','x':3,'y':5})");
  const natural = await python.run("print(submit_actions({'action':'MOUSE','x':3,'y':5})['skipped_noops'])");
  const raw = await python.run("print(submit_actions({'action':'ACTION6','x':3,'y':5})['skipped_noops'])");
  assert.equal(first.error, undefined);
  assert.equal(first.acted?.executed, 1);
  assert.equal(natural.error, undefined);
  assert.equal(natural.acted, null);
  assert.match(natural.text, /^1\b/);
  assert.equal(raw.error, undefined);
  assert.equal(raw.acted, null, "the raw alias must reuse the same recorded mouse transition");
  assert.match(raw.text, /^1\b/);
  assert.equal(bridge.used, 1);
});

test("locally unavailable actions stop recoverably before bridge dispatch", async t => {
  const { bridge, python } = await session(t);
  const refused = await python.run("print(submit_actions('LEFT')['stop_reason'])");
  const recovered = await python.run("submit_actions('UP')");
  assert.equal(refused.error, undefined);
  assert.equal(refused.acted, null);
  assert.match(refused.text, /not.*available|unavailable/i);
  assert.equal(recovered.error, undefined);
  assert.equal(recovered.acted?.executed, 1);
  assert.deepEqual(bridge.calls, [{ action: "ACTION1" }], "the unavailable action must never reach the bridge");
  assert.equal(bridge.used, 1);
});

test("avoid_unless_dead pauses a live unconfirmed RESET", async t => {
  const { bridge, python } = await session(t);
  python.setLoopSpec({ reset_policy: "avoid_unless_dead" });
  const outcome = await python.run("print(submit_actions('RESET')['executed_count'])");
  assert.equal(outcome.error, undefined);
  assert.equal(outcome.acted, null);
  assert.match(outcome.text, /^0\b/);
  assert.equal(bridge.calls.length, 0);
  assert.equal(bridge.used, 0);
});

test("avoid_unless_dead permits an explicitly confirmed live RESET", async t => {
  const { bridge, python } = await session(t);
  python.setLoopSpec({ reset_policy: "avoid_unless_dead" });
  const outcome = await python.run("submit_actions('RESET', confirm_reset=True)");
  assert.equal(outcome.error, undefined);
  assert.equal(outcome.acted?.executed, 1);
  assert.deepEqual(bridge.calls, [{ action: "RESET" }]);
});

test("avoid_unless_dead permits RESET from GAME_OVER", async t => {
  const { bridge, python } = await session(t, {}, "GAME_OVER");
  python.setLoopSpec({ reset_policy: "avoid_unless_dead" });
  const outcome = await python.run("submit_actions('RESET')");
  assert.equal(outcome.error, undefined);
  assert.equal(outcome.acted?.executed, 1);
  assert.deepEqual(bridge.calls, [{ action: "RESET" }]);
  assert.equal(python.state().state, "NOT_FINISHED");
});

test("a hard kernel restart preserves a pending discovery RESET pause", async t => {
  const { bridge, python } = await session(t, { timeoutMs: 300, hardGraceMs: 150 });
  const discovery = await python.run("submit_actions('UP')");
  assert.equal(discovery.steps?.[0]?.new, true);
  const interrupted = await python.run("import time; time.sleep(2)");
  assert.equal(interrupted.kernelRestarted, true);
  const paused = await python.run("print(submit_actions('RESET')['stop_reason'])");
  assert.equal(paused.error, undefined);
  assert.equal(paused.acted, null);
  assert.match(paused.text, /reset_paused/);
  assert.deepEqual(bridge.calls.map(call => call.action), ["ACTION1"]);
  const confirmed = await python.run("submit_actions('RESET', confirm_reset=True)");
  assert.equal(confirmed.acted?.executed, 1);
});

test("discovery_followup_min=2 pauses RESET until two followups execute", async t => {
  const { bridge, python } = await session(t, { skipNoops: false });
  python.setLoopSpec({ discovery_followup_min: 2 });
  const discovery = await python.run("submit_actions('UP')");
  const firstFollowup = await python.run("submit_actions('DOWN')");
  const paused = await python.run("print(submit_actions('RESET')['executed_count'])");
  const secondFollowup = await python.run("submit_actions('DOWN')");
  const released = await python.run("submit_actions('RESET')");
  assert.equal(discovery.error, undefined);
  assert.equal(discovery.steps?.[0]?.new, true);
  assert.equal(firstFollowup.acted?.executed, 1);
  assert.equal(paused.error, undefined);
  assert.equal(paused.acted, null, "one followup must not release a two-followup discovery latch");
  assert.match(paused.text, /^0\b/);
  assert.equal(secondFollowup.acted?.executed, 1);
  assert.equal(released.error, undefined);
  assert.equal(released.acted?.executed, 1);
  assert.deepEqual(bridge.calls.map(call => call.action), ["ACTION1", "ACTION2", "ACTION2", "RESET"]);
});
