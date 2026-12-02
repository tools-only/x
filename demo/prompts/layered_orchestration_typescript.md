# TypeScript native loop policy

Publish with `reflect_component({op:"add",kind:"orchestration",name:"policy",scope:"game",format:"loop-policy-ts-v1",body:source})`; revise/restore/retire use the same versioned component interface. A successful publication stages a candidate; the next native safe boundary activates it. No outside Agent loop is created.

Source exports synchronous `initialState()` and `reduce(event,state,view)`. Only type imports from `@harness/orchestration` are permitted. No filesystem, network, host API, timers, runtime imports or model calls. Source ≤12 KiB UTF-8; explicit JSON state ≤8 KiB. Evaluation is isolated and bounded. Return only finite JSON, not functions, accessors or promises.

`use` names select currently eligible components and bind exact versions/hashes. Missing hard references reject the candidate. Omitted tools inherit host allowance; empty lists narrow it. Host-required tools, immutable instructions, canonical observation, cancellation and hard budgets cannot be removed. Preferences and subagent offers neither grant permission nor execute anything. Dependency updates revoke the old policy; republish to bind a new version. Level scope expires at transition; game scope reinitializes state. Failures fall back to the host default. Context rendering does not call reduce.

`onSettle` is inherit, continue or settle; continue never overrides terminal, error, length, idle or budget stops. `maxActionsPerPass` only narrows host bounds. Events are activated, tools_completed, pass_closed and level_changed. The view contains live level/pass/budget, `lastPass` facts (`failures`, `no_progress`, `new_states`, `completed`, plus optional `resets`, `same_repeats`, `observe_limits`, `untried_here`, `frontier_states`, `completion_done`, `completion_progress_delta`, `goal_falsified`), eligible exact component refs and authorized outputs (empty when unavailable).

## L5 Meta-Orchestration Guide
Orchestration does not choose grid moves directly; it dynamically coordinates solving mode, component working-set (`use`), and pass budget (`flow`) from `view.lastPass` & `level_changed`:
- **Deepen exploration / exploitation**: while `new_states > 0` or `completion_progress_delta > 0`, retain validated tools/methods and grant higher `maxActionsPerPass`.
- **Break churn or observe spirals**: when `resets > 0` coincides with `untried_here > 0` or `same_repeats > 0`, or when `observe_limits > 0` or `goal_falsified` triggers, drop stale strategy memory from `use.memory`, surface `use.subagent.offer: ["reframer"]`, keep `state_tool` preferred, and narrow `maxActionsPerPass` until new frontier states or goal progress appear.
- **Cross-level check**: on `level_changed`, reset pass phase state to verify carried `completion_check` and game-scope skills against the new level before full exploitation.

Minimal source (choose selections only when useful):

```typescript
import type {LoopEvent,LoopView,PolicyResult} from "@harness/orchestration";
export function initialState(){return {boundaries:0};}
export function reduce(event:LoopEvent,state:{boundaries:number},view:LoopView):PolicyResult {
  return {state:{boundaries:state.boundaries+1},policy:{use:{},flow:{onSettle:"inherit"}}};
}
```

## ABI
