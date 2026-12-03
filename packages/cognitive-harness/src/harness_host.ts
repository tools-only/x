import { LayeredComponents, type Component, type Kind, type LayeredComponentsOptions } from "./arc_layered_components.ts";
import { budgetedChildResult } from "./layered_child_budget.ts";
import { createSessionDeadline, runEvolutionSession } from "./evolution_session.ts";
import { compileLoopGraph, effectiveLoopSpec, parseLoopSpec, type CompiledLoopGraph } from "./layered_loop.ts";

export class HarnessHost {
  readonly components: LayeredComponents;

  constructor(componentRoot: string, options?: LayeredComponentsOptions) {
    this.components = new LayeredComponents(componentRoot, options);
  }

  /** Read on the task boundary so publications and restores are visible without a second cache. */
  select(eligible: (item: Component) => boolean, kind?: Kind): Component[] {
    return this.components.list(kind).filter(eligible);
  }

  /** Assemble from current heads; the adapter retains eligibility and policy-format ownership. */
  assemble(options: {
    eligible: (item: Component) => boolean;
    orchestrationEligible?: (item: Component) => boolean;
    orchestrationEnabled?: boolean;
    previous?: CompiledLoopGraph;
  }) {
    const live = this.select(options.eligible);
    const orchestration = options.orchestrationEnabled === false ? undefined
      : live.find(item => item.kind === "orchestration" && (options.orchestrationEligible?.(item) ?? true));
    const loop = this.loopSpec(orchestration);
    return { live, orchestration, loop, graph: compileLoopGraph(loop, options.previous) };
  }

  loopSpec(component?: Pick<Component, "body">) {
    return effectiveLoopSpec(component ? parseLoopSpec(component.body) : undefined);
  }

  sessionDeadline(options: Parameters<typeof createSessionDeadline>[0]) {
    return createSessionDeadline(options);
  }

  evolve(options: Parameters<typeof runEvolutionSession>[0]) {
    return runEvolutionSession(options);
  }

  childResult<T extends { usage?: Record<string, any> }>(
    options: Parameters<typeof budgetedChildResult>[0], dispatch: () => Promise<T>,
  ): Promise<T> {
    return budgetedChildResult(options, dispatch);
  }

  compileLoop(body: string, previous?: CompiledLoopGraph) {
    return compileLoopGraph(parseLoopSpec(body), previous);
  }
}
