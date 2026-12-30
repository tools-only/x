import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import * as core from "../packages/cognitive-harness/src/index.ts";

function system(t: TestContext, calls: string[]) {
  const dir = mkdtempSync(join(tmpdir(), "immediate-trial-"));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  return core.createSelfEvolutionSystem({
    adapter: {
      domainId: "mock",
      describe: () => ({ taskPrompt: "mock", nativeTools: [], unitName: "unit", budgets: {} }),
      onInput: () => [],
      onReceipt: () => [],
      closeUnit: (raw: any) => ({ unitId: raw.unitId, valid: true, done: false, failures: 0,
        provenance: "evaluator", summary: "ok", score: raw.score }),
    } as any,
    runDir: dir,
    runTool: async (item: any) => { calls.push(item.name); return { answer: 42 }; },
  } as any);
}

const predicateTool = (name: string) => ({
  kind: "tool" as const, name, body: `def ${name}(args):\n    return {'answer': 42}`, scope: "run" as const,
  host: { success_predicate: { metric: "score", direction: "increase", compare: "vs_baseline", window: 2 } },
});

// P-6 / G-P6. live() excluded everything in `pending`, which is what keeps an automatic component from
// taking effect mid-unit. A component pending only because it declares a success_predicate is not
// auto-mounted by anything, so the exclusion bought no boundary guarantee and only made it uncallable
// in the unit that created it: the publisher could not try out what it had just written, which is the
// break that leaves "bottleneck -> breakthrough" open.
test("a component published with a success_predicate is callable in the unit that created it", async t => {
  const calls: string[] = [];
  const sys = system(t, calls);
  const item = await sys.publish(predicateTool("solve_it"));

  assert.ok(sys.live().some((live: any) => live.name === "solve_it" && live.hash === item.hash),
    `the freshly published component must be live: ${JSON.stringify(sys.live().map((c: any) => c.name))}`);
  const output = await sys.invokeTool("tool", "solve_it", { x: 1 });
  assert.deepEqual(output, { answer: 42 }, JSON.stringify(output));
  assert.deepEqual(calls, ["solve_it"]);
});

// The boundary guarantee the exclusion exists for must survive untouched.
test("an automatic component is still withheld until the activation boundary", async t => {
  const calls: string[] = [];
  const sys = system(t, calls);
  const sensor = await sys.publish({ kind: "tool", name: "watch_it", body: "def watch_it(args):\n    return {'seen': True}",
    scope: "run", host: { auto_scope: { role: "sensor" } } } as any);

  assert.ok(!sys.live().some((live: any) => live.name === "watch_it"),
    "an automatic component must not become live inside the unit that published it");
  sys.close({ unitId: 1, score: 1 });
  assert.ok(sys.live().some((live: any) => live.name === "watch_it" && live.hash === sensor.hash),
    "it must become live once the boundary has passed");
});

// The predicate window opens with the publishing unit (activate() runs at the top of close()), so the
// publisher's own trial call must not be counted as adoption — but it must still be attributable,
// which dropping pre-activation events outright made impossible.
test("the trial call is recorded on its own counter and stays out of what settlement reads", async t => {
  const calls: string[] = [];
  const sys = system(t, calls);
  await sys.publish(predicateTool("try_once"));
  await sys.invokeTool("tool", "try_once", {});

  // Settle the unit the use was actually recorded against; component facts are unit-scoped.
  const outcome = sys.close({ unitId: sys.continuity.snapshot().unitId, score: 1 }) as any;
  const facts = (outcome.domainFacts?.components ?? []).find((c: any) => c.name === "try_once");
  assert.ok(facts, `expected component facts for try_once: ${JSON.stringify(outcome.domainFacts)}`);
  assert.equal(facts.trial_invocations, 1, "the trial call must be attributable");
  assert.equal(facts.invocations, 0, "it must not reach the counter trial settlement reads");
  assert.equal(facts.interventions, 0);
});
