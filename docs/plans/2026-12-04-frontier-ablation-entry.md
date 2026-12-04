# Frontier configurable full, no-L5 and fixed comparison

2026-12-04. Status: implementation and free functional/configuration checks complete.

## Problem and claim

The ordinary Qwen EnergyStorage full run was launched with run-specific parameters. Existing matrix scripts use different tasks and fixed budgets. A common configuration should let an operator change only the arm while retaining the same provider, baseline, evaluator, model settings and candidate budget. Configuration selection should not require editing Python or creating a branch per arm.

The selected comparison is full, l1_l4 (L5 removed), and fixed. The user deferred the additional removal of L4. The driver and launcher share the publication-layer map. L1-L4 tools, memory, prompt/skill and subagent publication remain available in l1_l4; default host scheduling, context management and evaluator feedback continue. Fixed still optimizes candidate programs while model-driven component evolution is disabled.

## Design and cost

Reuse the production driver and its existing arms. Add one JSON preset and one launcher with --arm and --config. Configuration inspection is the default, --execute starts a selected real run. Execution creates a fresh output directory and freezes the Frontier integration and shared component sources. Each run starts from the official task baseline with no inherited component heads. Manifest records config, command, layers and source hashes; history and results remain within that run. No new in-run reminder, worker, tool or model call is added. Existing finite explicit limits still apply, defaults in this preset are unlimited for calls and times.

## Evaluation protocol

First verify all three resolved commands differ only by arm and output directory, and run Hydra --cfg job in the actual WSL driver environment. Use scripted provider/scorer checks to verify fixed never calls evolve, l1_l4 passes L1-L4 and rejects L5 publication, and full passes all layers. Do not launch additional paid comparisons under this implementation request.

Future real comparisons use independent ordinary runs, the same frozen source revision, AZ qwen3.8-27b and BatteryFastChargingProfile baseline, 100 evaluated optimization candidates plus separate baseline, including evaluator-invalid candidates. Parent/child and failure costs, latency, best valid score and component lifecycle are measured together. Single samples and differing source revisions cannot establish causal net benefit. Missing useful components or justified non-use remain valid outcomes.

## Implementation and verification

Existing live full experiment uses a frozen c79a764 snapshot and continues independently. Candidate publication-layer filtering already exists in the runtime; this change exposes its selection in a common entry. The original layer map was moved unchanged to arms.py so the launcher and driver report the same allowed layers. Existing historical driver arms remain available.

Windows regression `python -m pytest tests/test_frontier_ablation.py tests/test_frontier_cognitive_adapter.py -q` passed with 42 passed and 3 Linux-only skipped. New checks compare complete generated commands, config/CLI precedence, typo rejection, production-driver layer payloads and fixed's zero evolution calls. Actual Node runtime rejects L5 orchestration publication under l1_l4 without creating component heads. The first regression expected a layer error for that case, but the runtime correctly rejected the disabled carrier first; the assertion now checks that existing diagnostic. Python compile and git diff --check pass. Independent read-only review found no actionable issues and repeated the three targeted checks successfully.

WSL ExoCLI `/root/fe-lean/bin/python` with the actual upstream Hydra composed all three configs. Deep comparison confirmed equality apart from arm and output directory. All have 100 candidate evaluations, AZ qwen3.8-27b, and null call/time limits. Resolved artifacts are in [runs/fe-ablation-config-20261204](../../runs/fe-ablation-config-20261204).

The new launcher also executed three zero-candidate runs through its --execute path with a configuration-only dummy credential. Each snapshot imported correctly, the actual official EnergyStorage baseline scored 71.28056205398363, model_calls was zero and each result recorded its selected arm. These runs used the real production launcher/driver/Node and official evaluator with zero provider requests. This establishes launch reachability. Paid ablation autonomous adoption and net benefit remain unverified.

## Decision

Deliver the shared preset, --config/--arm launcher and integrations/frontier_engineering/README.md instructions. No additional paid ablation was launched. Layer-benefit claims remain pending. Related deferred child-cost and continuity questions remain open in docs/deferred-research-todos.md sections C/D.

## Follow-up: complete no-L5 surface removal and authorized l1_l4 run

The user subsequently requested an actual l1_l4 experiment matching the running full arm and specifically removing orchestration guidance. Inspection found that the evolve schema blocked L5 writes while test_policy actions and Current LoopSpec text were still shown. Propose did not receive the arm's layer list, so its on-demand component guide used the full default. These are concrete treatment leaks.

The driver now passes the existing layer list to propose and precheck too. Runtime derives one L5 capability flag for component exposure/read, direct and conversational policy preview, policy settlement/bindings/trials/hooks, staged policy validation, guide registration, and model-facing system/user instructions. No-L5 inputs omit policy examples, phase/bound-method guidance, LoopSpec, pipeline receipts and policy settlement decisions. Other L1-L4 components and generic host evaluation/history/cadence remain available. Full requests retain the same enabled surface. Old saved L5 components cannot be activated or read in no-L5 mode. New experiments still require fresh directories.

The bounded test seeds an L5 component, then captures actual HTTP requests under no-L5 evolve and propose. It attempts direct policy preview, conversational preview, reading the saved policy and the policy guide, while successfully publishing an L4 prompt and subagent and exposing them to propose. It checks that initial model inputs have no policy/LoopSpec/phase guidance and that no orchestration use receipt is emitted. The first negative test found a saved lastReview L5 publication receipt leaking into the new arm's context; known L5 review state is now cleared with the disabled bindings.

Real-run protocol: one user-authorized ordinary AZ qwen3.8-27b l1_l4 run on BatteryFastChargingProfile, new empty workspace, same official initial program and benchmark revision as the live c79a764 full run. Match 100 evaluations, separate baseline, output 32768/8192, reasoning medium/low, context 102400, cadence 3, temperature 0.7, turns 4/6, consult cap 1, retries 3/delay 5, unlimited call/tool/request/total time. Official evaluator timeout and previously retained failure/integrity limits stay. Freeze sources and retain both source hashes and the full comparator's manifest/config. Compare best valid score and lifecycle with parent/child/failure cost and latency, while preserving uncertainty due to independent model sampling, concurrent provider load and this explicit no-L5 implementation revision. Do not infer net benefit from one pair. Pending and failed calls count as cost.

Verification after the no-L5 fixes: Windows Python regression passed with 43 passed and 3 Linux-only skipped; TypeScript check and git diff --check passed. Independent read-only review repeated four targeted checks successfully and found no required fixes.

The authorized run is running at [runs/fe-energy-az-qwen38-27b-l1-l4-20261204](../../runs/fe-energy-az-qwen38-27b-l1-l4-20261204), driver PID 983 in WSL ExoCLI. Official baseline score is 71.28056205398363. The first captured real-provider request contains none of test_policy, Current LoopSpec, guide/orchestration, loop-policy-ts-v1, Current phase or bound method. Initial provider responses are HTTP 200. Full continues from its independent frozen snapshot.

[comparison-to-full.json](../../runs/fe-energy-az-qwen38-27b-l1-l4-20261204/comparison-to-full.json) confirms the same upstream revision and identical evaluated initial bytes, SHA256 fae9f81e7465a2def7010cdaaa90fdc87a0f5d51ec2d4b3cc7d3dfc3910d6a32. The upstream task's generated initial program differs from its reference baseline file, so evaluated initial bytes were compared directly between arms. Resolved model/task/algorithm settings match apart from the arm and the API base's explicit string versus the full run's equivalent environment lookup. Runtime/driver differences are the no-L5 capability isolation and shared-map import, with full-enabled behavior preserved by the gate. Both snapshots and all source deltas are recorded. Actual component adoption and relative net benefit remain pending run evidence.
