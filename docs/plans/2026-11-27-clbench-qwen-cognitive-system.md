# CL-Bench cognitive harness migration and run record

2026-11-30 update: The source is **`codex/qwen27b-cognitive-harness` at `fd569ea1`**, merged into the CL-Bench adaptation checkout without a commit. The original 2026-11-27 sections below describe the initial mock-only version and are superseded by this update wherever they conflict.

## Updated claim and boundary

The old adapter preserved a Pi conversation and Markdown scratch files, but did not expose the source branch's versioned components, settled reasoning projection, or action-cycle receipts. The narrow claim is that CL-Bench's public `respond → task.step → observe` contract can carry these mechanisms across ordered instances while leaving task action execution and scoring to CL-Bench. The benchmark query's hidden metadata and task source are excluded from Pi; `reset()` clears session, components and optional scratch files. The Pi task starts with `--no-context-files`, `--no-skills`, and only this extension. The new `work/` files are **not** automatically injected; `reflect_component` publishes memory and prompt material for later turns.

The CL-Bench counterparts to Prime P1–P4 are: P1 versioned one-argument Python tools through the source Task Python subprocess; P2 live memory/prompt injection plus indexed search/read; P3 Agent-authored orchestration phase advanced by public observation receipts; P4 same-selected-model clean-context `consult` with child usage forwarding and per-instance retirement. These are narrower than ARC's persistent Python kernel, TASK `@tool` capture, verify runner, and unified `harness` RPC. A flag saying enabled establishes configuration, not autonomous use or exact ARC feature parity. The Python subprocess has a timeout and output transport ceiling and the host's library ecosystem; it is not an isolation sandbox.

`submit_response` marks the proposed action, and only the subsequent benchmark `observe()` writes an authoritative settlement receipt for the next Pi turn. This is not ARC's no-action observation threshold. Reasoning projection can remove old plain thinking only after successful paired tool results, a later assistant message, an action marker and a threshold of 12,000 removable characters; it preserves the two latest completed exchanges. An empty event log is consistent with an enabled but untriggered feature.

## 2026-11-30 evaluation

Free checks include the scripted local OpenAI-compatible Pi/CL-Bench smoke and a targeted extension test for failed publication, successful Python invocation, usage stats, and instance-scope retirement. They establish function and wiring, not provider adoption. A real exploratory run used `D:\autoresearch_pi_project\.env`, `gpt-5.6-sol`, Pi 0.87.0, and `exploitable_poker/quick_test`: one stateful five-instance rollout plus the five-instance stateless baseline. The launcher bounded it to `--runs 1 --max-workers 1`; no independent dollar cap or provider billing verification was available. The real run occurred before final adapter/test adjustments, which receive free revalidation only.

| Evidence layer | Status |
| --- | --- |
| Functional correctness | Targeted tests and mock task smoke passed. Deliberate invalid-action repair, real `consult`, and nonzero provider reasoning trimming remain untested. |
| Full-chain reachability | Real `respond → step → observe`: 20 parent calls, 20 settlement cycles, zero response validation errors. Unused component branches have targeted tests rather than real-provider chain evidence. |
| Autonomous adoption | The real artifact has `component_stats={}` and no work files: no component was created or used in this rollout. |
| Net benefit | Stateful reward 0, stateless baseline reward 2, cumulative gain −2, score 0. One negative exploratory case cannot establish general benefit. |

The trace reports 213,262 total tokens (159,744 cached input, 3,753 output, 1,536 reasoning). Its CL-Bench/LiteLLM `cost_usd=-0.3009584` is an invalid negative estimate; actual provider billing is unknown. Projection events were empty; the threshold was not observed to trigger. Artifacts remain outside the repository:

- Trace: `D:\clbench-qwen-cognitive-https\results\exploitable_poker\traces\2026-11-30T08-23-14.347261Z\run_0000.json`
- System artifact: `D:\clbench-qwen-cognitive-https\results\exploitable_poker\traces\2026-11-30T08-23-14.347261Z\artifacts\run_0000\artifacts.json`
- Viewer: `D:\clbench-qwen-cognitive-https\results\exploitable_poker\viewer_artifact_2026-11-30T08-23-14.347261Z_20261130_162814.json.gz`

Next falsifiable check: in an ordinary multi-instance task with a genuine reuse opportunity, observe whether the Agent publishes, invokes, and uses a component result in a later action; then pre-budget repeated stateful/stateless runs including parent and child cost, latency, and actual provider billing. Deferred backlog A/D (adapter boundary and continuity) remain open.

