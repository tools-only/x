# Microkernel last-mile closures — 2026-12-09

Status: implementation complete; scripted functional and host wiring checks passed. Real-provider autonomous adoption and net benefit remain unverified. This record covers the three requested changes in this worktree; the earlier [workflow v0 probe](2026-12-09-workflow-v0-behavioral-probe.md) remains a separate historical experiment.

## Problem and falsifiable claim

The previous evolve request reloaded broad history and complete component bodies, while `afterSettle` inquiry/focus and `solveStep` evolve intent could be lost before review. Small revisions required full bodies. A consult saw parent interpretation and could not use its specified read-only tools. The claim is narrow: on the scripted host path, objective feedback and focused evidence should arrive in the next evolve request, a one-line revision should preserve the rest of its component, and consult should return a bounded diagnostic with only authorized tool bindings. Failure to deliver any of these across propose → settle → evolve, or an ambiguous edit changing the component head, falsifies functional wiring.

The removed burden is repeated diagnosis and full component rewriting, plus manual handoff of a consult's answer. Indexing and an optional consult incur prompt bytes and up to two child model calls; consult is conditional on the existing call budget. No new agent protocol or hard budget cap was introduced. A valid no-change review remains appropriate when evidence does not support revision.

## Design and lifecycle

- `host_serve.ts` stores `afterSettle` focus/inquiry and `solveStep` evolve intent against the pass actually being settled. The `afterSettle` hook runs once per pass on `settle`; a policy refresh or repeated settlement cannot recreate a consumed intent. The next evolve call places a structured briefing, WorldStateSnapshot, working trace, component index with usage/trial state, and active workflow source in its user message. Other source is available through `read_component`. The pending intent is consumed once; stale intents expire.
- `evolution_gate.ts` applies sequential unique-match `edits` on a revision, disallows combining them with `body` or `workflow_patch`, then uses the existing validation and dry-run path before publication. The shared publication gate rejects a static JSON LoopSpec while a workflow is active, including direct `publish` calls without a caller-supplied legacy flag. The dynamic method source is in the proposal user message, preserving the system prefix across method changes.
- An authorized `consult` gets objective evaluation fields, explicit memory/skill slices, and only explicitly named components marked readonly; an omitted tool slice mounts no tools. It may request one Python check in separate scratch; publication is refused. The full answer above 2,500 characters is stored in process evidence and the parent gets a preview plus reference. Hollow answers and probe requests without a final-verdict budget are unsuccessful uses. Scratch is removed even when kernel construction fails. `readonly` is an agent-authored metadata contract and sandbox boundary, not a proof that arbitrary tool source is side-effect free; the isolated sandbox cannot mutate the parent's scratch.

The next proposal sees published components through normal binding and the evolution handoff. The next real evaluation updates usage, trace, trials and WorldState; obsolete pending intent is dropped. No runtime decides which semantic change to make on the agent's behalf.

## Bounded evaluation and costs

The no-fee scripted tests cover positive and negative edit cases, workflow intent through settle, repeated settle and policy refresh, objective consult input, 2,700-character archival, readonly and non-readonly tool binding, and insufficient probe budget. Type checking and the Frontier adapter test cover adjacent interfaces. These establish functionality and scripted wiring only; there is no new real-provider ARC run or matched comparison authorized for this implementation. For future adoption and net-benefit claims, compare ordinary same-model runs with/without these changes on held-out tasks and matched budgets, including no-op opportunities, call counts, parent plus child tokens, elapsed time, management turns, and task result. A shorter briefing without maintained quality or a consult that adds cost without changed action would refute the benefit claim. Do not reuse the earlier invalid-candidate workflow probe as evidence of this version's autonomous use.

## Evidence and decision

| Layer | Status | Evidence boundary |
| --- | --- | --- |
| Functional correctness | Passed on scripted inputs | Targeted settle/consult, edits, sandbox tool and budget tests; TypeScript typecheck, 51 Node tests, and 63 Python adapter tests passed (11 skipped). |
| Full-chain reachability | Scripted host only | `runtime.ts` HTTP-model double runs propose/settle/evolve; actual provider and complete production runner unverified for this revision. |
| Autonomous adoption | Unverified | No ordinary real-provider run after these changes. |
| Net benefit | Unverified | No matched task/cost comparison. |

Relevant research backlog [B/C/D](../deferred-research-todos.md) remains open: independent child findings, parent/child communication choices, and cognitive continuity after compression need evidence beyond this bounded consult and briefing.

Verification (Windows worktree, local scripted model/test doubles; no paid provider):

- `npx tsc -p tsconfig.harness.json --noEmit` — passed.
- `node --experimental-transform-types --test --test-concurrency=1 tests/kernel_host_serve_resilience.test.ts tests/kernel_evolution_gate.test.ts tests/kernel_workflow_runtime.test.ts tests/kernel_context_compiler.test.ts` — 51 passed, including direct publication and absent tool slice negative cases.
- `python -m pytest -q tests/test_frontier_cognitive_adapter.py` — 63 passed, 11 skipped.
- `git diff --check` — passed (Windows line-ending notice only).

Decision: keep this implementation as a scripted-wiring result. Autonomous adoption and task/cost benefit remain unverified; the next falsifiable check is an authorized ordinary-provider comparison under the protocol above, not an extrapolation from the earlier workflow probe.
