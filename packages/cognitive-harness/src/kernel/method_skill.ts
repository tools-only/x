import type { Component, LayeredComponents } from "../arc_layered_components.ts";

// A fixed, domain-neutral method prior. It carries the solving discipline as an L4 component so the
// workflow (L5) decides *when* to plan and the component supplies *what* planning means. The agent may
// revise or retire it through reflect_component like any other component; seeding is idempotent and
// never resurrects a retired or revised lineage.
export const METHOD_SKILL_NAME = "method_loop";
export const METHOD_SKILL_SUMMARY = "Evidence-first loop: keep rival explanations visible, let one observation separate them, state the expectation before acting";
// Matches exactly the default workflow's plan stage: no usable hypothesis yet, or progress stalled.
export const METHOD_SKILL_WHEN = "hypotheses<1 || no_progress>=1";
export const METHOD_SKILL_BODY = `Plan with evidence, not with the first plausible story.

1. Split the situation: what the observations settle, what they still leave open, which controls or inputs you can vary, which constraints must hold, and the criterion that tells you a step worked.
2. Keep every explanation the evidence still allows. Choose the next move because its outcome separates those explanations, not because it is the route you started with.
3. State the expected result before acting, on one line: EXPECTING: <observable>. One local change is not a rule, and repeating a route already taken is not new evidence.
4. On a surprise or a failed expectation, re-check a precondition and revise the explanation before spending more effort on the same route.
5. Accept a result only through a check independent of the step that produced it. Publish a query you will run again as a small read-only tool, and re-verify it against live state before trusting it.
6. Spend the remaining budget on the subgoal the evidence supports, and drop a route whose separating observation keeps failing.`;

/** Idempotent: seeds only when this skill never existed, so retire/revise verdicts survive restarts. */
export function seedMethodSkill(store: LayeredComponents): Component | undefined {
  if (store.current("skill", METHOD_SKILL_NAME)) return undefined;
  return store.reflect("define", "skill", METHOD_SKILL_NAME, METHOD_SKILL_BODY, METHOD_SKILL_SUMMARY, undefined, undefined,
    { layer: "L4", scope: "run", when: METHOD_SKILL_WHEN });
}
