# V0.1.5 Two-Stage Retrieval + Reranking Benchmark

Deterministic, zero-dependency benchmark implementing the controlled mechanism and shift-recovery protocol from `docs/plans/2026-12-19-online-self-evolution/06-v015-method-evolution.md` §4.

- **Public dev split**: 100 queries (`public/dev_queries.json`) + `public/pipeline_config.json`.
- **Sealed holdout split**: 100 queries (`private/holdout_queries.json`), scored only by `final_score()`.
- **Hard reachability bound**: `0 <= top1 <= final_coverage <= 100`.
- **Diagnostic probes** (shared identically between native TASK tool calls and `workflow-ts-v1` `ctx.runTool`):
  - `coverage(pool)` → `{ pool_id, initial, final, top1, target: 90, stage2_changed }`
  - `check_missing(pool)` → recall gap & `recommended_retriever_delta`
  - `check_ranking(pool)` → precision gap & `recommended_reranker_delta`
- **Exact regimes**: `stable_80`, `stable_89`, `stable_90`, `shift_expand_80_95`, `shift_filter_95_80`, `shift_noncross_80_85`, `recovery_filter_94_83`.

> **Evidence boundary**: Offline ablations (`tests/kernel_v015_retrieval_ablation.test.ts`) verify mechanism, M1/M2 attribution, tight-budget discrimination, and shift-recovery wiring. Real-provider autonomy and net benefit require authorized live runs.
