# MWLE r2 code-baseline integration

## Opportunity and narrow claim
User authorized integrating the existing r2 implementation into ablation/tesla-v4 as a reproducible code baseline, not promoting a verified optimization. Parent remains 6d49d4d094d7b47c8cd586ee81f77a2ef931412b. Previously untracked implementation files could not be recovered from that commit alone.

## Scope and version integrity
Commit only implementation/config/tests/tools from the frozen source-v5-policy-r2 experiment snapshot, plus this record. No runtime behavior is newly designed here. Current worktree contains subsequent edits differing from r2 (including CL feedback, policy, prompts and tests); those remain unstaged and are NOT silently included or overwritten. Existing historical plans remain local. No changes to original claude/kind-tesla-0d99b8, other branches, running snapshot or running experiments. No remote push.

## Lifecycle and burden removed
Existing full preset enables MWLE; Step1 P2 explicitly selects full/eta=0.7, token_lambda=0, consistency full, guard false. Existing TASK/ADAPT hooks return component/version-aware feedback and account for child costs. This integration replaces manual copying of untracked files with an identifiable Git commit; it does not add runtime obligations or require agents to read this document. Runtime components retain their existing publication/use/feedback/retirement lifecycle.

## Bounded verification
Re-ran the immutable r2 Node suite: kernel_evolution_policy_and_economics, kernel_core_ablations, kernel_workflow_use_tracking, kernel_host_pi_codeact: 105/105 pass, exit 0. External log: D:/layered-harness/runs/r2-baseline-integration-tests.log. Staged diff check passes. Verify staged blobs against frozen r2 before commit. No paid runs launched for integration.

## Evidence and limitations
Function: targeted 105 regression checks pass. Reachability: completed real-provider CL r2 runs exercise MWLE and frozen policy/accounting exports. Adoption: partial; high-layer autonomous mutation unverified. Net benefit: uncertain, single-seed tradeoffs, no independent score gain over frozen weights established. Provider glm-5.3-flash via existing configured endpoint; official CL report is D:/layered-harness/runs/ablation-tesla-step1-20261227/mechanism-r2-clbench/CL-R2-RESULTS.md. Frontier paired runs unfinished. Code integration is not experimental acceptance, default-policy benefit certification or authorization for Stage1B/Step2.

## Rollback and next check
Original parent and immutable snapshot remain unchanged. Use the new commit for clean checkouts; do not run Table1 directly from the still-dirty development worktree. Freeze a separate Table1 source from the commit, verify environment and official protocol before launch. Review later worktree edits separately before integrating them.
