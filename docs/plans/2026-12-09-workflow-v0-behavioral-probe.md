# Workflow v0 behavioral probe: provider-limited attempt

Date: 2026-12-09 (Asia/Shanghai). Status: inconclusive; no executor decision.

## Problem and claim

In the historical `dfeaf92` and `r2` Frontier runs, L4 and L5 had zero observed operation. The narrow claim was that showing the working agent a readable, editable default workflow at an actual invalid or plateau decision point would elicit an incremental workflow edit and useful selection of its own harness components more often than the existing blank L5 review. This would reduce the burden of inventing an L5 policy from scratch. Zero use can also be reasonable under a small budget; count decisions and actual use separately.

## Protocol and boundary

`tools/workflow_v0_probe.mjs` extracts three historical decision points: `dfeaf92` invalid, `dfeaf92` plateau, and `r2` invalid. Each has a baseline and a workflow-exposure arm, in that fixed order, one sample each. The provider is the configured Tencent model gateway with `glm-5.3-flash`; each arm allows three calls, 30 seconds of host wall time, and 4096 output tokens per call, with no HTTP retries. The run is an isolated Frontier host replay with no evaluator or subsequent task action. The treatment appends a hypothetical `solveStep/afterSettle` snippet to task text and explicitly says it is not executable. The current host accepts `loop-policy-ts-v1`, not a workflow carrier. This comparison could observe a model's proposed edit and current-component publication, but could not prove that workflow code executes or improves task outcomes. Fixed order and extra prompt length also confound any successful comparison.

The original six-arm protocol is at `/tmp/workflow-v0-probe-20261209/protocol.json` in the `ExoCLI` WSL distro; individual JSON results and host traces are alongside it. Credentials were read locally and are absent from the record. The actual call budget consumed was three first-call attempts; model token billing is unknown. No full Frontier run was started.

## Observations

| Arm | Elapsed | Provider result | Model response / publication |
| --- | ---: | --- | --- |
| `dfe_invalid-baseline` | 9.4 s | HTTP 429003, TPM limit | None |
| `dfe_invalid-workflow_v0` | 14.6 s | HTTP 429003, TPM limit | None |
| `dfe_plateau-baseline` | 10.3 s | HTTP 429007, system busy | None |

The run was stopped after these three failures. The remaining plateau treatment and both `r2` arms were not attempted. The written JSON's `changesCount: 0` is the error-path placeholder, not evidence of a model choice. The retained `model-trace.jsonl` files have no model response. No L4 or L5 comparison was observed.

## Evidence and decision

| Evidence level | Status | Boundary |
| --- | --- | --- |
| Functional correctness | Unverified for the live probe | Gateway refused all attempted calls; diagnostic script prepared fixtures and results. |
| Full-chain reachability | Unverified | No completed provider response or evolution receipt. Workflow executor does not exist. |
| Autonomous adoption | Unverified | Explicit probe exposure would be guided behavior even if a response had completed. |
| Net benefit | Unverified | No evaluator, continuation, or matched task outcome. |

Keep the workflow executor in experiment status. The next falsifiable check is the same bounded paired probe after the provider rate limit clears, with actual replies and gate receipts inspected before any executor implementation. A positive prompted response would justify a small execution-boundary prototype, followed by ordinary-run adoption and matched task/cost comparisons; it would not alone establish benefit. The new probe driver now stops on the first provider 429. No change to runtime scheduling, permanent prompts, or component contracts was made.

Related open items: [B/C child research and parent-child routing](../deferred-research-todos.md#b-离线研究目的与可观测条件) and [D cognitive continuity](../deferred-research-todos.md#d-压缩后的认知连续性). This probe did not settle them.

## Retry, 2026-12-09

At the user's request, the same six-arm protocol was restarted with fresh artifacts at `/tmp/workflow-v0-probe-20261209-retry1/` in ExoCLI. The first arm, `dfe_invalid-baseline`, returned HTTP 429003 (gateway TPM limit) after 7.5 seconds and produced no model response. The new stop rule prevented the remaining five arms from being sent. Functional/live-provider behavior, adoption, and net benefit remain unverified; the retry adds no evidence for or against workflow exposure. No executor work is justified by this result.

## Requested provider switch: GPT-6 Sol

The user requested `gpt-6-sol`. Official [model documentation](https://developers.openai.com/api/docs/models/gpt-6-sol) confirms the exact model ID and Chat Completions availability. The existing configured gateway and credentials were retained; the gateway's account-specific model availability and billing were not established independently. The probe driver now accepts a model argument. No global model default or host API contract changed.

The first six-arm attempt at `/tmp/workflow-v0-probe-20261209-gpt6sol/` had a 30-second host deadline per arm. `dfe_invalid-baseline` completed one provider reply (an evidence-read request), then timed out on its second call; `dfe_invalid-workflow_v0` timed out on its first call. `dfe_plateau-baseline` completed two calls in 25.5 s and chose an isolated next experiment with zero published changes. The run was stopped before the remaining arms after observing that the deadline was too short for this provider. A protocol deviation followed: only the missing `dfe_plateau-workflow_v0` arm was run with a 90-second deadline at `/tmp/workflow-v0-probe-20261209-gpt6sol-treatment/`. It completed two calls in 59.7 s and published one memory named `sha256_plateau_hypotheses`, recording competing explanations and a discriminating next experiment. The model explicitly tagged that memory `layer: L4`; the store accepted the requested layer, so the layer counter says L4=1 even though **no subagent was created or consulted**. It proposed no workflow patch, published no orchestration, and used no bound component. The comparison is exploratory because the arms have different deadlines, variable latency, and only one sample; the treatment contains an explicit workflow nudge and extra text.

The completed plateau baseline used 17,367 reported total tokens across its two calls; treatment used 21,822. Measured elapsed was 25.5 versus 59.7 seconds. These are observed overheads in two nonmatched, isolated diagnostic requests, not task benefit. Functional correctness of the memory publication is supported by the versioned component receipt. A workflow edit/execution chain, autonomous ordinary-run adoption, and net task benefit remain unverified. The hypothesized incremental L5 edit did **not** occur in the one completed treatment arm. Do not infer that this disproves it generally or justifies the executor.

## Invalid-decision continuation, 2026-12-09

The previously timed-out `dfe_invalid` baseline was rerun with a 90-second arm deadline at `/tmp/workflow-v0-probe-20261209-gpt6sol-invalid90/` (ExoCLI). It completed in 80.4 seconds, three provider calls and 26,685 reported total tokens. The agent read process evidence and published a tool, memory, and skill (`boundary_check`, `boundary_law`, `boundary_repair`). No bound use or L4/L5 operation followed. The treatment at `/tmp/workflow-v0-probe-20261209-gpt6sol-invalid90-treatment/` failed after an `ECONNRESET` on a model request, without a completed comparison; its zero-change placeholder is not a decision. A fresh treatment attempt at `/tmp/workflow-v0-probe-20261209-gpt6sol-invalid90-treatment-retry/` completed in 50.1 seconds, two provider calls and 17,502 reported total tokens. It read process evidence and published a tool, memory, and skill (`sha_length_boundary_check`, `sha_length_boundary_law`, `sha_boundary_repair`). The reported layers were L2=1 and L3=2, but the kinds, rather than arbitrary layer tags, determine actual capability. There was no workflow edit, orchestration publication, or bound use. The baseline and treatment completed under the same 90-second deadline but were serial, single samples; provider variability and the failed attempt preclude causal cost claims.

The originally designated `r2` source `/tmp/fe-cognitive-core-glm53-20261201-r2/` contains two evaluable rows and **no invalid candidate**. The extraction driver correctly wrote `r2_invalid-missing.json` at `/tmp/workflow-v0-probe-20261209-gpt6sol-r2-90/` and sent no model request. This is a protocol design error: it specified a decision point absent from that run. Two other `97dc2e1` runs have invalid rows, but substituting one after seeing the results would create a different comparison. The predeclared `r2` arm is therefore missing, not a zero-adoption sample.

Across the two completed decision-point pairs, treatment did not produce the hypothesized workflow edit. The plateau pair has unequal deadlines; the invalid pair has equal deadlines but one failed treatment attempt. All are explicit workflow exposures in isolated host replays, with no evaluator or subsequent task action. Functional component publication is observed in completed arms; workflow execution, ordinary-run autonomous adoption, and net benefit remain unverified. Keep the executor experimental. A future comparison should preregister sources that actually contain the target decision point, use the same deadline and budget in each arm, and include a task continuation before making benefit claims. B/C parent-child research and D continuity remain open; neither was exercised here.
