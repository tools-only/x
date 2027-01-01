import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { installPiHost, type PiHostOptions } from "../packages/cognitive-harness/src/kernel/host_pi.ts";
import { TrialController } from "../packages/cognitive-harness/src/kernel/trial_controller.ts";

function host(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "layers-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const workspaceRoot = join(root, "workspace");
  mkdirSync(workspaceRoot, { recursive: true });
  const tools = new Map<string, any>(), commands = new Map<string, any>(), hooks = new Map<string, any>();
  let unitId = 0;
  installPiHost({ registerTool: (tool: any) => tools.set(tool.name, tool), on: (name: string, fn: any) => hooks.set(name, fn),
    registerCommand: (name: string, command: any) => commands.set(name, command) } as any, {
    root, adapter: {
      domainId: "layers_test",
      describe: () => ({ taskPrompt: "", nativeTools: [{ name: "submit_candidate" }], unitName: "unit", budgets: {} }),
      onInput: (raw: any) => [{ unitId: ++unitId, actor: "system", kind: "input", payload: { goalSummary: "task", ...raw } }],
      onReceipt: (raw: any) => [{ unitId, actor: "system", kind: "receipt",
        payload: { ...(raw.receipt ?? raw), valid: true } }],
      closeUnit: () => ({ unitId, valid: true, done: false, failures: 0, provenance: "evaluator",
        summary: "settled", score: 1 }),
    },
    reviewPrompt: "ADAPT review", prime: [true, true, true, true], evolutionEnabled: true,
    successPredicate: () => true, scopeTransitionMode: "same_scope_local_only",
    submission: { name: "submit_candidate", detailsKey: "candidate" }, queryMarker: "## Current task query",
    workspacePolicy: { workspaceRoot, enableWorkTool: false },
  } as PiHostOptions);
  const events = () => readFileSync(join(root, "events.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));

  let sequence = 0;
  async function sync(event: object) {
    appendFileSync(join(root, "public-events.jsonl"), JSON.stringify({ sequence: ++sequence, ...event }) + "\n");
    await commands.get("_cognitive_sync").handler(String(sequence));
  }
  const input = () => sync({ type: "input", task: { target: "x.py" } });
  const draft = (id: string, answer: string) => tools.get("submit_candidate").execute(id, { action: { answer } });
  async function submit(answer: string) {
    const action = await draft(`s-${sequence}-${answer}`, answer);
    assert.ok(!action.isError, JSON.stringify(action));
    await sync({ type: "receipt", receipt: { action_id: action.details.action_id, action: { answer }, status: "executed",
      episode_complete: true, run_complete: false, score: 1 } });
  }
  async function unit() {
    await input();
    await submit("good");
  }
  async function publish(args: Record<string, unknown>) {
    const published = await tools.get("reflect_component").execute(`p-${args.name}`,
      { op: "define", scope: "run", kind: "tool", ...args });
    assert.ok(!published.isError, JSON.stringify(published));
  }
  const componentFacts = (name: string, unit: number) => events()
    .find(event => event.kind === "unit_outcome" && event.unitId === unit)
    ?.payload.domainFacts?.components?.find((c: any) => c.name === name);
  const uses = (name: string, unit: number) => events()
    .filter(event => event.kind === "bound_use" && event.unitId === unit && event.payload.component?.name === name)
    .map(({ payload: { component, ...use } }) => use);
  const trials = (name: string) => events().filter(event => event.kind === "trial" && event.payload.name === name)
    .map(event => event.payload);
  return { input, draft, submit, unit, publish, componentFacts, uses, trials };
}

const VIOLATING = "return {'done': False, 'violations': ['V']}";
const QUIET = "return {'done': False}";
const checker = (name: string, body: string, extra: Record<string, unknown> = {}) =>
  ({ name, role: "checker", summary: name, body: `def ${name}(args):\n    ${body}`, ...extra });

// Unit 1 is the publishing unit, whose uses settlement reclassifies as the publisher's trial call.
async function publishAndRun(t: TestContext, component: Record<string, unknown>, units: number) {
  const h = host(t);
  await h.input();
  await h.publish(component);
  await h.submit("good");
  for (let i = 0; i < units; i++) await h.unit();
  return h;
}

test("R1 a checker reporting violations is an observation, not an intervention", async t => {
  const h = await publishAndRun(t, checker("report_it", VIOLATING), 1);
  const facts = h.componentFacts("report_it", 2);
  assert.ok(facts && facts.invocations > 0, `the checker must have run in unit 2: ${JSON.stringify(facts)}`);
  assert.equal(facts.interventions, 0, `a report that changed nothing is not an intervention: ${JSON.stringify(facts)}`);
  const uses = h.uses("report_it", 2);
  assert.ok(uses.some(use => use.observed === true && use.intervened === false),
    `the observation must stay attributable: ${JSON.stringify(uses)}`);
});

const PREDICATE = { success_predicate:
  { metric: "score", direction: "at_least", threshold: 1, window: 2, require_adoption: true } };

for (const [label, body] of [["violating", VIOLATING], ["quiet", QUIET]]) {
  test(`R2 (as specified) a ${label} automatic checker with a success predicate is promoted`, async t => {
    const h = await publishAndRun(t, checker("pred_check", body, PREDICATE), 3);
    assert.equal(h.trials("pred_check").at(-1)?.verdict, "promoted", JSON.stringify(h.trials("pred_check")));
  });
}

// No predicate: the settle path whose `adopted` ignores automatic invocations.
for (const [label, body] of [["violating", VIOLATING], ["quiet", QUIET]]) {
  test(`R2 (no predicate) a ${label} automatic checker is promoted on its automatic invocations`, async t => {
    const h = await publishAndRun(t, checker("plain_check", body), 3);
    assert.equal(h.trials("plain_check").at(-1)?.verdict, "promoted", JSON.stringify(h.trials("plain_check")));
  });
}

// A workflow calling a tool is automatic but not standing: the credit belongs to the workflow, so
// `invocations` alone must not promote a role-less tool. Only the host's standing call counts.
test("R3 an automatic call that is not a standing one does not confer adoption", () => {
  const settle = (delta: Record<string, unknown>) => {
    const ctrl = new TrialController({ window: 1 });
    ctrl.activate({ kind: "tool", name: "called_by_workflow", version: 1, hash: "h" }, 1, {});
    return ctrl.record({ unitId: 2, valid: true, failures: 0, authoritative: true, ...delta }).verdict;
  };
  assert.equal(settle({ invocations: 1 }), "inconclusive");
  assert.equal(settle({ invocations: 1, invocationsStanding: 1 }), "promoted");
});

for (const [label, role] of [["C1", "preflight"], ["C2", "invariant"]]) {
  test(`${label} a ${role} that rejects a submission counts as an intervention`, async t => {
    const h = host(t);
    await h.input();
    await h.publish({ name: "reject_bad", role, summary: "guard",
      body: "def reject_bad(args):\n    return {'ok': args['draft']['answer'] != 'bad', 'error': 'REJECTED'}" });
    await h.submit("good");
    await h.input();
    const rejected = await h.draft("bad", "bad");
    assert.ok(rejected.isError, JSON.stringify(rejected));
    await h.submit("good");
    const facts = h.componentFacts("reject_bad", 2);
    assert.equal(facts?.interventions, 1, JSON.stringify(facts));
    assert.equal(h.uses("reject_bad", 2).filter(use => use.intervened === true).length, 1);
  });
}

test("S1 a sensor runs exactly once per input and once per receipt", async t => {
  const h = await publishAndRun(t, { name: "watch", role: "sensor", summary: "watch",
    body: "def watch(args):\n    return {'seen': True}" }, 1);
  const uses = h.uses("watch", 2);
  assert.deepEqual(uses.map(use => [use.via, use.ok, use.standing]), [["digest", true, true], ["digest", true, true]],
    JSON.stringify(uses));
  assert.equal(h.componentFacts("watch", 2)?.invocations, 2);
  assert.equal(h.componentFacts("watch", 2)?.interventions, 0);
});
