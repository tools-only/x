import assert from "node:assert/strict";
import test from "node:test";
import { renderDecisionBrief } from "../packages/cognitive-harness/src/kernel/task_state.ts";

// Slice -1-2b. V-1: starter_pack bound cognitive infrastructure and solving guidance to one switch,
// so the arms the experiment compares had neither. The brief is now split: the facts the host
// computed and the claims the agent and the review made themselves are a basic cognitive condition
// and go to every arm; what steers the next action stays behind the Starter Pack.
const input = {
  triggers: ["no_progress", "pending_proposal"] as never,
  signalSummary: { best: 0.4, last: 0.2, no_progress_streak: 3 },
  state: {
    task: { hypothesis: "bounds are wrong", next_step: "narrow the window", working_set: ["tool/probe_bounds"] },
    adapt: {
      bottlenecks: [{ statement: "window search dominates runtime" }],
      observations: ["the solver never revisits a rejected window"],
    },
  } as never,
  proposals: [{ id: "p1", status: "proposed", hypothesis: "tighten the window", test: "rerun abz",
    expected: "score up", recommended_components: ["tool/probe_bounds"] }] as never,
};

test("the objective layer carries every fact and withholds only what steers the next action", () => {
  const guided = renderDecisionBrief({ ...input });
  const objective = renderDecisionBrief({ ...input, guidance: false });

  // Facts, the agent's own commitment, the review's own view, and the proposal itself: all kept.
  for (const fragment of ["objective facts:", "TASK commitment:", "hypothesis: bounds are wrong",
    "next_step: narrow the window", "ADAPT view:", "window search dominates runtime",
    "pending proposal p1"]) {
    assert.ok(objective.includes(fragment), `objective layer must keep "${fragment}":\n${objective}`);
    assert.ok(guided.includes(fragment), `guided layer must keep "${fragment}" too`);
  }

  // Guidance: the trigger labels, the orientation instruction, the recommended components and the
  // call-to-action. Each is present with the Starter Pack and absent without it.
  for (const fragment of ["triggers=no_progress", "Use orient_next_step to record a decision",
    "recommended_components:", "decide with respond_proposal("]) {
    assert.ok(guided.includes(fragment), `guided layer must carry "${fragment}":\n${guided}`);
    assert.ok(!objective.includes(fragment), `objective layer must withhold "${fragment}":\n${objective}`);
  }

  // The block keeps its marker either way, so a reader cannot tell the layers apart by accident.
  assert.ok(objective.startsWith("[Decision Brief]"), objective.slice(0, 80));
  assert.ok(objective.length < guided.length);
});
