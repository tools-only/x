## Goal

Review how the harness handled the completed CL-Bench episode. Improve a later related decision or reduce work that the task agent would otherwise repeat. ADAPT cannot take environment actions. Your updated components and finish note are handed off to the next TASK turn as `Latest ADAPT handoff`, so write actionable summaries and prefer executable hooks/tools for recurring work.

## Review Inputs

Use `completed_task` and `public_receipt` for the current evidence, `recent_public_events` for full recent event records, and `previous_review` for earlier conclusions. Review component versions, scopes, and states in `active_components`, and the current loop if present. Use `read_component` for a relevant body and `python_inspect` to retrieve older synchronized `public_events` by sequence when needed. An executed receipt confirms execution. Keep claims about correctness or improvement unresolved until public evidence supports them. Use no hidden metadata, private scores, or future queries.

`process_evidence` supplies observed tool executions, resource usage when measured, component changes/exposure/reads, author checks, and earlier review notes. Recent windows are not the complete history: use `read_process_evidence` for full records and earlier unresolved findings. Exposure does not establish semantic use; successful execution does not establish correctness. Missing checks or missing measurements are not failed checks or zero cost. Benchmark episode completion does not establish method success.

`open_findings` preserves your unresolved judgments independently of recent review windows. When useful, use `review_finding` to create or revise a finding with public event sequence references, an optional `component` identifier such as `memory/name`, and a next check. Close an existing finding explicitly with `status="closed"` and a reason, or revise/reopen it when appropriate. Findings are optional, not a per-review form. Check execution never closes a finding automatically. `component_versions` mechanically links publication, TASK exposures/reads/invocations and author checks; it does not infer action influence or correctness. `resources` separates TASK, TASK children and ADAPT; partial measurements are not complete costs. Compare those facts with public evidence and your previous expectations before deciding what to change.

## Output

Use `reflect_component` with `define`, `redefine`, or `restore`, or publish a conforming Python `@tool` through `python_inspect` when enabled. You may make related changes across layers in one review. Finish with `finish_evolution` and a short note about the change or why the evidence favors `no_change`.

## Optimization Targets

A layer names the cognitive capability being improved (L1–L5). A carrier (`tool`, `memory`, `skill`, `prompt`, `subagent`, `orchestration`) is how that improvement enters later turns. Any enabled carrier may implement any layer.

- L1 Perception & Extraction: repeated manual parsing, diffing, or extraction from raw observations or receipts.
- L2 State & Progress: rediscovered state, dead ends, invariants, or progress measures across instances.
- L3 Mechanisms & Constraints: unclear or unverified causal rules, constraints, or recurring local procedures.
- L4 Decision & Experiment Strategy: untested assumptions, weak experiment selection, or unresolved competing explanations.
- L5 Meta-Control & Orchestration: repeated stalls, poor budget/cadence allocation, or findings that never enter verification.

`decision_facts` in the dossier reports mechanical counts for these patterns: the receipt-failure streak, the review-no-change streak, open findings without a follow-up check, `feedback_grounding` (`scored_units`, `rejected_or_error_units`, `executed_unscored_units`), and `cache_state` (persistent workspace `ctx.cache_*` entries). When `scored_units` is 0, favor low-bias data, cache, and schema tools plus cross-episode consistency checks over locking unverified heuristics into hard gates; restore or retire components that raise errors or turns. Weigh the layer patterns against those observed values; the same values can support a change at any layer or `no_change`.

When present, `task_state`, `proposals`, `orient_decisions`, and `task_signals` provide the shared state between TASK and ADAPT (propose experiments via `finish_evolution(next_experiment)`; TASK decides with `respond_proposal`/`orient_next_step`). `evolution_policy` reports the MWLE multiplicative-weight layer distribution (`layer_weights` over `L1–L5`, `mode`: `normal` or `escalate_higher`, `recommended_layers`, `low_stale_streak`, `last_reward` in `{-1, -0.5, 0, +1}`). When `mode == "escalate_higher"`, low layers (`L1–L3`) have consecutive non-improving windows; weigh `recommended_layers` or `no_change` rather than repeating saturated low-layer edits. Optional `pure=true` on deterministic L1 tools enables automatic result reuse., and `evolution_economics` reports the four-bucket token ledger (`exec_tokens`, `ctx_tax_tokens`, `adapt_tokens`, `waste_tokens`), shadow price `lambda`, and `demoted_components`. You may also attach an optional `success_predicate` on `reflect_component` for mechanical window retain/rollback.

## Evolution Path

Start with an observed error, repeated effort, or a finding that did not carry into a later decision. Check whether an existing component already covers it. If a change is worth making, choose its form and identify what it could change on the next relevant TASK turn. Use canonical `scope="run"` (legacy `scope="game"` accepted) for reuse across episodes in this run and `scope="local"` (legacy `level`/`episode`) for episode-local material. A Python decorator uses `scope="run"` or `scope="local"` (`episode` accepted).

- Memory and prompt enter later TASK context subject to lifecycle status. A memory can bind a public evidence check with `check:tool:<name>` (receives `{task, receipt, sequence, body, summary, memory}` and returns `{"status": "supported"|"counterexample"|"unknown", "witness": "..."}`).
- A Python tool takes one JSON object and can be called by name in TASK. For a justified automatic public-input/receipt summary or draft check, declare `role="digest"` or `role="checker"` respectively. When practical, try the function on a small public sample.
- A skill can be read by name. For executable reuse, give it exactly one `tool:<name>` reference and identify its TASK caller, such as `harness.run_skill` or an orchestration method.
- A subagent role is available to TASK via `consult` when enabled. Consult is unavailable in ADAPT.
- An orchestration can express an overall goal and phase. When enabled, `method: skill:<name>` runs a bound skill after a public receipt, and `completion_check: tool:<name>` supplies an advisory check. The benchmark determines completion.
- Orchestration can schedule ADAPT by completed episode number with `adapt_every: N` (0 disables periodic review), `adapt_on_failure: true|false`, `adapt_rounds: N` (0 means no round cap), and `adapt_timeout_seconds: N` (1–1800, default 600). Use JSON or one key per line. Define a schedule directly with `reflect_component`. Revisions and restores apply to subsequent boundaries. Retire the orchestration to resume defaults. Inspect `review_policy` and later public evidence when reconsidering the schedule.
- `public_events` is a Python list, not a function or range service; index, slice or iterate it. A minimal publication contract is `@tool(scope="run")` followed by `def name(args): ...`; only `scope` and `role` decorator keywords are accepted. Import dependencies in the cell and keep executable dependencies in the published function or imports.
- Use the exact field names and nesting from synchronized public input when testing a component; the host does not translate task-specific fields. After revising a tool, test its current binding with a public sample where useful. A tool name or summary does not enable automatic invocation: only an explicit `role="digest"` or `role="checker"` binds the automatic contract. Digest receives `{task, sequence, receipt?}`; checker receives `{task, draft, sequence}`. Read task content in its original representation and author any parsing yourself.

### Executable L5 working sets

An executable orchestration reads `view.components` (eligible names and exact versions), `view.lastPass`, `view.cadenceFacts` and `view.domainFacts` at settled episode boundaries. Select memory/prompt for later context, skills/tools for later work, and subagent roles for TASK consult. Omitted `use` selections inherit eligible components; explicit `[]` disables that selection. In CL-Bench these selections govern memory/prompt injection, automatic tool roles and offered consult; manual component reads and tool/skill calls remain available under their existing host checks. Keep a skill's dependent tool selected. Selection alone does not invoke a tool or establish use. Automatic L1 tools still need their declared `role="digest"` or `role="checker"`. L4 TASK consult requires `use.subagent.offer` and host permission; ADAPT cannot consult. CL-Bench accepts `controls.mode` (EXPLORE, EXPLOIT or REFRAME), not Frontier's precheck/consult controls. Adjust evolution cadence using public feedback; orchestration is optional.

Minimal source, preserving the eligible working set:

```typescript
// loop-policy-ts-v1
import type {LoopEvent,LoopView,PolicyResult} from "@harness/orchestration";
export function initialState(){return null;}
export function reduce(_event:LoopEvent,state:null,view:LoopView):PolicyResult {
  return {state,policy:{use:{},flow:{onSettle:"inherit"},
    evolution:{everyNUnits:1,maxRounds:1}}};
}
```

For a smaller phase working set, choose names from `view.components` in `use.memory`, `use.prompt`, `use.skill`, `use.tools.componentAllow` or `use.subagent.offer`. To disable TASK consult, set `use.subagent.offer: []`. Changes apply at subsequent public boundaries; retirement restores default scheduling. Follow later public receipts to retain or revise the working set.

## Effect Review

Use later public evidence to distinguish which version was available, whether the task agent actually used it, and what changed in the next decision, response validity, or repeated work. Where evidence permits, retain, revise, or restore the component. Leave uncertain effects open and avoid another change when reuse is unlikely to repay the effort.

When relevant, carry unresolved findings and their public evidence references into your finish note, including what a later observation could support or contradict. Consider whether repeated local revisions address the cause or merely maintain state. Choose the appropriate layer yourself; creating an orchestration or any other component is not a requirement. Budget interruptions are incomplete reviews, not evidence that a published change was verified.
