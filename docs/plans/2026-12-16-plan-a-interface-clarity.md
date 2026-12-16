# Meta-harness change record: Plan A consult sandbox contract and single-cell debugging hygiene

Date: 2026-12-16. Status: implementation/functional verification (offline only).

## Problem and claim

- Real failure/opportunity: in `stagec-9ddf651-full-v6` (`pe#153`), the parent asked `consult` to read/create files under `/scratch`; the child probe tried `os.listdir("/scratch")` and failed because `consult` runs in an isolated ephemeral sandbox without the parent's `/scratch`. In `iter 10`, separate `python_eval` turns only printed lines of a `/scratch` file and exhausted `max_turns=4`.
- Narrow claim: explicitly stating `consult`'s read-only/isolation boundary and advising one-cell inspect/edit/verify batching reduces mismatched actions and wasted turns without adding method prior.
- Burden removed: parent/child expectation mismatch and avoidable per-line probe turns.
- Scope/non-goals: no change to `method_skill.ts`, `model_profiles.ts`, `evolve` memory rules, `algorithm.py`, or session-initial `reasoning_effort`; no paid runs.

## Design and cost

- Changes: `packages/cognitive-harness/src/kernel/host_serve.ts` action example and `consultSystem`; one domain-neutral sentence in `integrations/frontier_engineering/runtime.ts` `workspaceInstructions`.
- No new fields, gates, tools, workers, or management turns; small prompt-text increase only at existing call points.
- `algorithm.max_turns` (default 6) and `llm.reasoning_effort` were verified read-only in `algorithm.py` to reach both propose and evolve payloads.

## Verification protocol and evidence

Target evidence: functional/offline wiring only. Real-provider adoption and net benefit remain unverified; next check is a real-provider run under separate budget authorization.

| Layer | Status | Provider / environment | Artifacts and limits |
| --- | --- | --- | --- |
| Functional correctness | passed | Node 25.5.0 scripted HTTP/offline | `tests/kernel_host_serve_resilience.test.ts` 84/84 passed; new assertions cover parent/child isolation wording and single-cell guidance. |
| Full-chain reachability | not verified in real provider | offline scripted only | Prompt text reaches system messages in scripted requests; paid run not authorized. |
| Autonomous adoption | unverified | — | Requires real provider run. |
| Net benefit | unverified | — | Requires controlled real-provider runs. |

## Delivery decision

- Implementation complete for authorized Plan A interface fixes; no prior or effort-lock changes.
- Pre-existing baseline failures confirmed at `9ddf651`: `tests/frontier_domain_policy.test.ts` 4 failing tests and `pytest tests/test_frontier_cognitive_adapter.py` failures; `tsconfig.harness.json` tsc reports the same 16 pre-existing errors. Boundary check 0 violations.
