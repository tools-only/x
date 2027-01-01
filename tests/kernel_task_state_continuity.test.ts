import test from "node:test";
import assert from "node:assert/strict";
import {
  filterTaskStatePatch, mergeTaskState, normalizeTaskState, renderSharedTaskStateBlock, taskStateView,
  type TaskProposal, type TaskState,
} from "../packages/cognitive-harness/src/kernel/task_state.ts";

const LIMIT = 1800;

const proposal = (over: Partial<TaskProposal> & { id: string }): TaskProposal => ({
  boundary_sequence: 1,
  status: "proposed",
  hypothesis: "a structurally different neighbourhood beats the incumbent",
  test: "implement variant A and submit it once",
  expected: "the official score improves over the current best",
  falsifier: "no gain after the linked submission settles",
  updated_at: new Date().toISOString(),
  ...over,
});

/** A state whose facts/task/adapt/claim_history sections alone overrun the 1800-char budget. */
const saturatedState = (): TaskState => ({
  unit: 9,
  best: { score: 1.25, ref: "seq:4" },
  task: {
    hypothesis: `H ${"h".repeat(300)}`,
    next_step: `N ${"n".repeat(300)}`,
    working_set: Array.from({ length: 6 }, (_, i) => `work/module_${i}_${"w".repeat(110)}.py`),
    hypothesis_history: [{ text: `old hypothesis ${"o".repeat(200)}`, status: "superseded", unit: 2 }],
    stale_after_unit: 2,
    unit: 3,
  },
  adapt: {
    bottlenecks: Array.from({ length: 3 }, (_, i) => ({ id: `b${i}`, statement: `bottleneck ${i} ${"b".repeat(160)}` })),
    bottleneck_history: [{ text: `old bottleneck ${"c".repeat(200)}`, status: "superseded", unit: 2 }],
    tried: Array.from({ length: 3 }, (_, i) => ({ strategy: `strategy ${i} ${"t".repeat(100)}`, outcome: `outcome ${i} ${"u".repeat(80)}` })),
    observations: Array.from({ length: 3 }, (_, i) => `observation ${i} ${"v".repeat(140)}`),
  },
});

const saturatedOpts = {
  currentUnit: 9,
  signalSummary: {
    best_score: 1.25, last_score: 1.1, no_progress_streak: 2,
    grounding: { summary: `grounding ${"g".repeat(400)}` },
    measures_summary: `measures ${"m".repeat(600)}`,
  },
  activeExperiment: {
    id: "exp@2", proposal_id: "prop@1", age: 0, ttl: 3,
    hypothesis: `experiment hypothesis ${"e".repeat(140)}`,
    test: `experiment test ${"f".repeat(160)}`,
    expected: `experiment expected ${"g".repeat(120)}`,
    falsifier: `experiment falsifier ${"i".repeat(100)}`,
  },
};

test("A6: the action tail survives the char limit and the prefix trim is stated as a fact", () => {
  const state = saturatedState();
  const proposals = [proposal({ id: "prop@1" })];

  // The same input under the pre-fix ordering: one text in the original push order, hard tail-cut.
  // This is what the old renderer produced, and it silently loses the lines that ask TASK to act.
  const full = renderSharedTaskStateBlock(state, proposals, { ...saturatedOpts, charLimit: 100_000 });
  assert.ok(full.length > LIMIT, "the fixture must overrun the budget, otherwise it proves nothing");
  const preFix = `${full.slice(0, LIMIT - 3)}...`;
  assert.ok(!preFix.includes("state stale:"), "pre-fix: the stale warning was cut");
  assert.ok(!preFix.includes("respond with respond_proposal("), "pre-fix: the respond_proposal call was cut");
  assert.ok(!preFix.includes("active_experiment:"), "pre-fix: the active experiment was cut");

  const block = renderSharedTaskStateBlock(state, proposals, saturatedOpts);
  assert.ok(block.length <= LIMIT, `block must honour the limit, got ${block.length}`);
  assert.match(block, /state stale: TASK state last updated at unit 3/);
  assert.match(block, /respond with respond_proposal\(id="prop@1", decision="accept"\|"reject"\|"defer", reason=\.\.\.\)/);
  assert.match(block, /active_experiment: exp@2 \(proposal prop@1, attempt 1\/3\)/);
  assert.match(block, /the next submission is linked to this accepted experiment/);
  assert.match(block, /\[Proposal prop@1\] status=proposed/);

  // The cut is visible and factual: a count, and the omitted chars really are missing.
  const notice = block.match(/^block trimmed: (\d+) chars of the earlier sections omitted$/m);
  assert.ok(notice, `block must state the trim, got:\n${block}`);
  const kept = block.slice(0, block.indexOf("\nblock trimmed:"));
  const fullPrefix = full.slice(0, full.indexOf("\nactive_experiment:"));
  assert.equal(Number(notice[1]), fullPrefix.length - kept.length);

  // Strict order, not best-fit packing: what survives is a literal prefix of the original prefix.
  assert.ok(fullPrefix.startsWith(kept), "the kept prefix must be the head of the original prefix");
  assert.ok(block.startsWith("[Shared Task State]\nowners: TASK owns hypothesis"));
  assert.ok(block.includes("facts: best=1.25"));
  assert.ok(block.endsWith("state stale: TASK state last updated at unit 3; review/update before continuing"));
});

test("A6: nothing was removed — claim_history still renders when the block fits", () => {
  const state: TaskState = {
    task: { hypothesis: "current", hypothesis_history: [{ text: "older hypothesis", status: "superseded" }] },
    adapt: { bottleneck_history: [{ text: "older bottleneck", status: "contradicted" }] },
  };
  const block = renderSharedTaskStateBlock(state, []);
  assert.match(block, /claim_history: hypothesis "older hypothesis" \[superseded\]; bottleneck "older bottleneck" \[contradicted\]/);
});

test("A1: an overwritten tried entry is kept as tried_history, capped at 6, and stays out of the block", () => {
  const base = mergeTaskState({}, {
    tried: [
      { strategy: "widen the neighbourhood", outcome: "no gain, same plateau" },
      { strategy: "reuse the cached parent" },
      { strategy: "swap the comparator", outcome: "first outcome" },
    ],
  }, "adapt", 1);
  assert.equal(base.adapt?.tried_history, undefined, "the first write displaces nothing");

  const after = mergeTaskState(base, {
    tried: [
      { strategy: "reuse the cached parent", outcome: "added later, still the same entry" },
      { strategy: "swap the comparator", outcome: "second outcome" },
      { strategy: "a brand new strategy" },
    ],
  }, "adapt", 2);
  const texts = (after.adapt?.tried_history ?? []).map(item => [item.text, item.status, item.unit]);
  assert.deepEqual(texts, [
    ["widen the neighbourhood -> no gain, same plateau", "superseded", 2],
    ["swap the comparator -> first outcome", "superseded", 2],
  ], "the strategy and its outcome are both kept; an entry that only gained an outcome is the same entry");
  assert.ok((after.adapt?.tried_history ?? []).every(item => typeof item.at === "string" && item.at.length > 0));

  let state: TaskState = {};
  for (let i = 0; i < 9; i += 1) state = mergeTaskState(state, { tried: [{ strategy: `attempt ${i}`, outcome: `failed ${i}` }] }, "adapt", i + 1);
  assert.equal(state.adapt?.tried_history?.length, 6, "history is capped at 6 like bottleneck_history");
  assert.deepEqual(state.adapt?.tried_history?.map(item => item.text),
    [2, 3, 4, 5, 6, 7].map(i => `attempt ${i} -> failed ${i}`));

  // Readable on demand: ctx.task_state() parses this raw file, so the round-trip is the whole contract.
  const reread = normalizeTaskState(JSON.parse(JSON.stringify(state)));
  assert.equal(reread.adapt?.tried_history?.length, 6);
  // It must stay out of the flat view: host_pi_compact_dossier spreads that view verbatim into the
  // ADAPT dossier, so projecting it there would spend an arm's prompt budget on an unasked history.
  assert.ok(!("tried_history" in taskStateView(reread)), "tried_history must not reach the dossier view");
  // ...and it never spends prompt budget in the rendered block either.
  const block = renderSharedTaskStateBlock(reread, []);
  assert.ok(!block.includes("tried_history"), block);
  assert.ok(!block.includes("attempt 6 -> failed 6"), "a superseded strategy must not reappear in the block");
  assert.match(block, /tried \[adapt assertion\]: attempt 8 -> failed 8/);
});

test("A2: tried is writable by TASK and by ADAPT, and never by the host", () => {
  const patch = { tried: [{ strategy: "TASK records what it tried", outcome: "rejected by the evaluator" }] };

  const asTask = filterTaskStatePatch(patch, "task");
  assert.ok(asTask.acceptedFields.includes("tried"), JSON.stringify(asTask));
  assert.deepEqual(asTask.ignoredFields, []);

  const asAdapt = filterTaskStatePatch(patch, "adapt");
  assert.ok(asAdapt.acceptedFields.includes("tried"), JSON.stringify(asAdapt));

  const asHost = filterTaskStatePatch(patch, "host");
  assert.deepEqual(asHost.acceptedFields, []);
  assert.deepEqual(asHost.ignoredFields, ["tried"]);

  // TASK's write lands in the adapt layer, stamps adapt.updated_at, and erases nothing of ADAPT's.
  const seeded = mergeTaskState({}, { bottlenecks: [{ statement: "the evaluator dominates" }], observations: ["one invalid unit"] }, "adapt", 1);
  const byTask = mergeTaskState(seeded, { ...patch, hypothesis: "TASK keeps its own field too" }, "task", 2);
  assert.deepEqual(byTask.adapt?.tried, patch.tried);
  assert.ok(typeof byTask.adapt?.updated_at === "string" && byTask.adapt.updated_at.length > 0);
  assert.equal(byTask.adapt?.bottlenecks?.[0]?.statement, "the evaluator dominates");
  assert.deepEqual(byTask.adapt?.observations, ["one invalid unit"]);
  assert.equal(byTask.task?.hypothesis, "TASK keeps its own field too");
  assert.equal(byTask.updated_by, "task");

  // The A1 history push is reached from the TASK branch too, not only from ADAPT.
  const overwritten = mergeTaskState(byTask, { tried: [{ strategy: "a different approach" }] }, "task", 3);
  assert.deepEqual(overwritten.adapt?.tried_history?.map(item => item.text),
    ["TASK records what it tried -> rejected by the evaluator"]);

  // A host patch still cannot write it.
  const byHost = mergeTaskState(byTask, { ...patch, tried: [{ strategy: "host forgery" }] }, "host", 4);
  assert.deepEqual(byHost.adapt?.tried, patch.tried, "host must not overwrite tried");
});
