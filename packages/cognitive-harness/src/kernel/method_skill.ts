import type { Component, LayeredComponents } from "../arc_layered_components.ts";
import { PLAN_GATE } from "./workflow_runtime.ts";

// A fixed, domain-neutral method prior. It carries the solving discipline as an L4 component so the
// workflow (L5) decides *when* to plan and the component supplies *what* planning means. The agent may
// revise or retire it through reflect_component like any other component; seeding is idempotent and
// never resurrects a retired or revised lineage.
export const METHOD_SKILL_NAME = "method_loop";
export const METHOD_SKILL_SUMMARY = "Default planning method, replaceable: pick the next step from any path — act, probe, reuse, research, adjust, or stop";
// The default workflow's plan gate: no usable hypothesis yet, or progress stalled. One source of
// truth for both the workflow gate and this component's trigger, so they cannot drift apart.
export const METHOD_SKILL_WHEN = PLAN_GATE.whenExpr;
export const METHOD_SKILL_BODY = `A default way to plan, offered as guidance the agent may replace — not a form to satisfy and not a check. Checks are only what is executable.

1. Pick the next step from any of these paths, in whatever order the evidence supports: act directly on the most likely move; run a small throwaway probe you will not maintain; reuse a published component instead of building; research first when a fact would change the choice; adjust your own setup (a tool, a prompt, a workflow) when the blocker is the setup; or stop when the evidence says the remaining moves are not worth it.
2. Prefer the shortest path that would learn the same amount. Direct action is a first-class default, not a last resort.
3. When two explanations still fit the observations and the next move would not separate them, say so and pick a move that would — but a cheap decisive action beats an elaborate comparison that learns the same thing.
4. Say what you expect from a step in one line, in your own words. When the result surprises you, that is evidence: revise the explanation and learn from it the same way you learn from failures.
5. Learn from successes and surprises, not only from the latest failure: when a step works, note why, so the next plan starts from what is already known.
6. Work that serves one question may end when the question is answered; keeping a method is a choice, not an obligation.
7. When a high-upside path exceeds one turn's local budget, leave a small reproducible WIP artifact or isolating micro-test in the workspace and continue from it on the next opportunity instead of restarting from scratch.
8. Treat published memory and skill entries as falsifiable priors bounded by remaining budget: do not spend repeated evaluation slots re-confirming the same unchanged hypothesis when the outcome will not change the next move; narrow or retire any rule that stalls exploration.
9. Distinguish an improvement phase from a plateau: while gains appear, vary one factor so attribution stays clear; after sustained no-progress, consider reopening a non-best or root branch or switching the structural or algorithm-family hypothesis instead of repeating another small edit, then resume single-factor attribution once a gain appears.`;

/** Idempotent: seeds only when this skill never existed, so retire/revise verdicts survive restarts. */
export function seedMethodSkill(store: LayeredComponents): Component | undefined {
  if (store.current("skill", METHOD_SKILL_NAME)) return undefined;
  return store.reflect("define", "skill", METHOD_SKILL_NAME, METHOD_SKILL_BODY, METHOD_SKILL_SUMMARY, undefined, undefined,
    { layer: "L4", scope: "run", when: METHOD_SKILL_WHEN });
}
