# Frontier review role and authoritative candidate budget

2026-12-04. Status: implementation and free functional/wiring verification complete. The user explicitly requested the parent session implement the side-session analysis. This is the next shared baseline for full/l1_l4/fixed. Existing frozen experiments retain their sources and histories.

## Problem and claim

In the first four reviews of the c79a764 AZ Qwen run, all six review responses created or repaired prompt/next_candidate with complete candidate programs. Successful publication and live injection were recorded, with changed_action unknown. The model never requested the detailed component guide or used review actions in that sample. This is an observed recognition/choice gap, not evidence that all other carriers would improve the task.

The Frontier runtime also fed a global scored-unit index into settleEvidence, which uses LoopSpec's default max_iterations=3. Its settlement consequently reported brake/max_iterations after candidate 3 while the host still had a 100-candidate target. This is a concrete contradictory signal. Baseline and precheck-rejected units must not consume the candidate evaluation budget.

Narrow claim: using the authoritative evaluated-candidate budget for settlement, explaining the existing decision channel for candidate-specific advice, and showing one short purpose/entry per available carrier will make the review's responsibility and available reuse choices explicit at lower discovery cost. Whether the provider changes its component choices remains an experiment. No carrier quota, new semantic validator, or source-language filter is introduced.

## Design and cost

Reuse settleLoopPass with the authoritative candidate count/target for its budget check, retain unit indices for receipt identity, and keep review-turn limits separately visible. Project policy settings without the legacy max_iterations field. Put scored facts and component-use evidence before the current candidate source while retaining the full source. Add compact carrier descriptions filtered by actual layers/permissions. L5 alone receives an example selecting authored checker/role references and using legal pipeline controls. Candidate-specific advice goes through the already-existing decision to the next propose; reusable bodies continue through publication and later injection/read/call receipts. No extra provider call or mandatory field is added.

The new candidate-budget snapshot is mechanical host data, delivered unasked in propose/review and superseded on the next evaluation. Historical snapshots remain in existing request traces. Component lifecycle/retirement stays with agent changes and existing registry binding. Live injection remains a valid observed use, with action contribution unknown. Global budget and finite time/call boundaries remain authoritative.

## Evaluation protocol

Free tests capture production HTTP messages for full and no-L5, verify role/carrier guidance and input ordering, and check that old candidate code/templates can still be published and injected. Verify baseline 0/100, candidate 3/100, precheck units outside the denominator, and final 100/100 settlement. L5 example must compile/evaluate with its named authored dependencies. Keep bounded static prompt size and measure its actual growth.

Do not restart or edit the frozen active full/l1_l4 experiments. Future independent ordinary runs share these changes across all three arms and keep model/candidate budget comparable. Observe whether the model voluntarily routes one-off advice to decision and authors/revises reusable components when justified, plus parent/child/failure total cost and score. Repeated prompt-only output or greater cost without task benefit can falsify the expectation. No real-provider benefit claim is authorized by offline tests.

## Implementation and verification

Failure evidence resides in runs/fe-energy-az-qwen38-27b-full-20261204/full/history.jsonl and components/prompt/next_candidate/v1..v4.json. Related deferred child-cost and continuity items in docs/deferred-research-todos.md C/D remain open.

The driver sends candidate_budget to both propose and evolve. Runtime settlement uses its count/target with settleLoopPass while preserving scored-unit identity. L5 domainFacts.candidateCount/candidateTarget uses the same snapshot, including after precheck rejection. Existing direct runtime callers fall back to the supplied pass result. Review turns and remaining provider calls remain separate limits. The displayed policy settings omit legacy max_iterations; the registry retains original definitions.

The new short role prompt directs one-candidate edits/suggestions to decision and leaves reusable knowledge, calculations, procedures, templates and controls in component bodies. All six carrier purposes and call points are included only when allowed. Scored details and component feedback come before full candidate source. The full-only example was actually compiled and evaluated against authored checker/subagent dependencies, yielding resolved precheck, consultation and stage references. No keyword/language/body classifier or carrier quota was added. Publication repair now retains the first legal decision unless the repair supplies a new string, so the next propose receives the intended one-candidate suggestion in both cases. Tests also publish and inject a reusable code template, preserving uses=live_injection and changed_action=unknown.

Windows regression `python -m pytest tests/test_frontier_review_role.py tests/test_frontier_ablation.py tests/test_frontier_cognitive_adapter.py tests/test_frontier_version_feedback.py tests/test_frontier_context.py tests/test_frontier_pipeline.py -q` passed with 54 passed / 4 Linux-only skipped. The new role tests cover baseline 0/100, candidate 3/100, unit120 but 99/100, final 100/100, L5 count/target, real HTTP input order, decision handoff/repair/override, template injection and legal example compilation. WSL ExoCLI / Node22 / Python3.12 repeated the four role checks successfully. The actual production driver→Node→bwrap→checker repair→test scorer→settle chain also passed with two scripted model calls. These use local scripted HTTP providers and test scorers and establish function/wiring only. TypeScript check and git diff --check pass.

Read-only independent review identified and confirmed fixes for the policy-view count and lost repair decision. A Linux regression also exercised an existing fixed caller with a manually preconfigured static policy. Empty publication masks now preserve existing frozen capabilities while nonempty l1_l4/l1_l3 masks enforce L5 ablation. The new three-arm launcher starts with empty components, so its fixed runs still have no created L5 policy and never call evolve. This preserves that legacy static caller without weakening the tested l1_l4 boundary.

Measured scripted inputs are saved at [runs/fe-review-role-20261204](../../runs/fe-review-role-20261204): full system is 4067 ASCII chars/bytes and l1_l4 is 2682. Full is about 1.2K chars above the previously reported 2876-char system, so the feature increases resident input. This cost is explicit; no token/latency/net-benefit improvement is claimed. The actual request JSON, system-measurements.json and Linux logs are retained. Tests enforce 4500/3400-char full/no-L5 limits. Old string-based fixtures were aligned with the new role and unambiguous unit label; provider and task behavior remain scripted in these checks.

No new paid experiment was launched for this prompt change. The already-running full and l1_l4 experiments retain their own earlier frozen snapshots, so their outcomes cannot validate these new prompts. A later independent comparison must apply this baseline to every arm.

## Decision

Deliver implementation and free functional/wiring evidence. Autonomous adoption and net benefit remain unverified until an independent real-provider comparison.
