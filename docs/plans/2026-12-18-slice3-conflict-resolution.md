# Slice 1–3 统一合并记录（2026-12-18）

目标分支：`tools-only/frontier-evolution-fixes`，工作树 `C:\Users\qi\orca\workspaces\layered-harness\frontier-evolution-fixes`（HEAD `0f769a5`）。
独立完成工作树：`C:\Users\qi\orca\workspaces\layered-harness\frontier-evolution-fixes-slice3`（分支 `tools-only/slice3-dual-track-dossier`，基线 `0f769a5`）。

## 结论：三个 stage 已统一合并到同一工作树（未提交，待用户提交）

- Slice 1（内核因果控/预算与试验）与 Slice 2（过程证据投影/读取）之前已在 HEAD `0f769a5` 中（`6065f94`/`dc07271` 等提交为 HEAD 祖先，`git merge-base --is-ancestor` 校验通过）；HEAD 上的 `host_pi`/`kernel_runtime`/`pi_algorithm` 即三者共享状态。
- 本会话在 `frontier-evolution-fixes-slice3` 上完成了三阶段的统一：Slice 3 全部实现，并把 slice1/2 在共享文件上的剩余 hunk（`_last_eval_row`、`apply_controls` 对 `controls` 字典的防御、`ScopeTransitionPolicy.sameScopeLocalOnly`、`trial_controller` 相关改动等）合入同一份文件，经全量测试后在 `frontier-evolution-fixes` 工作树落地。`frontier-evolution-fixes` 工作树当前 = HEAD `0f769a5` + 三个 stage 的统一改动（全部未提交）。
- 并行会话在 `frontier-evolution-fixes` 工作树留下的未提交改动仅 `integrations/frontier_engineering/eval_state.py` 的 `skip_host=True`（L243，`StreamingBudgetProxy` 的 `putrequest`）。合并时保留该行，并叠加本切片的两处 `hypothesis` 字段（L1611、L1878 附近，`record_evaluation` 与 `record_failure`），同一文件三处改动互不重叠。

## 文件级状态（`frontier-evolution-fixes` 工作树 `git status --porcelain`）

| 文件 | 状态 | 来源 / 合并说明 |
| --- | --- | --- |
| `integrations/frontier_engineering/eval_state.py` | M | 并行 `skip_host=True` + Slice 3 两处 `hypothesis`（人工字节级合并，无冲突） |
| `integrations/frontier_engineering/pi_algorithm.py` | M | Slice 1/2 hunk + Slice 3（`_last_eval_row`、`apply_controls`、`_write_state_snapshot` 评估行过滤、`trajectory_rows`/`pareto_anchors`、`hypothesis` 随 `record` 写入、重复回执 sha256/hypothesis） |
| `integrations/frontier_engineering/pi_extension.ts` | M | Slice 3（`reviewBrief`、`dossierMode:"compact_dual_track"`、分轨 `reviewPrompts`、`scopeTransitionMode:"same_scope_local_only"`） |
| `integrations/frontier_engineering/pi_adapt_prompt.md` | M | Slice 3 精简兜底 prompt（2.3KB） |
| `packages/cognitive-harness/src/arc_layered_components.ts` | M | Slice 1/2 `sameScopeLocalOnly` 与 terminal 状态不降级 |
| `packages/cognitive-harness/src/kernel/diagnostic_snapshot.ts` | M | Slice 1/2 相关 hunk |
| `packages/cognitive-harness/src/kernel/domain_adapter.ts` | M | Slice 3 `reviewBrief?` |
| `packages/cognitive-harness/src/kernel/host_pi.ts` | M | Slice 1/2（`scopeTransitionMode`、policy view 预算、`read_process_evidence` 过滤、snapshot）+ Slice 3（`dossierMode`/`reviewPrompts`、compact dossier 接线、`used_units`/local_ok_official_failed、handoff、模板） |
| `packages/cognitive-harness/src/kernel/kernel_runtime.ts` | M | Slice 3 `used_units` 归因（`evaluator` 与 `host` provenance 均计入归属） |
| `packages/cognitive-harness/src/kernel/trial_controller.ts` | M | Slice 1/2 hunk |
| `tests/clbench_extension.test.ts`、`tests/kernel_component_lifecycle.test.ts`、`tests/kernel_diagnostic_snapshot.test.ts`、`tests/kernel_host_pi_codeact.test.ts`、`tests/test_frontier_cognitive_pi.py` | M | 对应 stage 1/2/3 测试与断言更新 |
| `packages/cognitive-harness/src/kernel/host_pi_compact_dossier.ts` | ?? | Slice 3 新增 |
| `integrations/frontier_engineering/pi_adapt_prompt_engineering.md`、`pi_adapt_prompt_strategy.md` | ?? | Slice 3 新增分轨 prompt |
| `docs/plans/2026-12-18-slice3-dual-track-projection-and-prompts-guide.md`、本文件 | ?? | 指南与合并记录 |

## 冲突处理

- `eval_state.py`：并行会话 `skip_host=True`（L243）与本切片 L1611/L1878 的 `hypothesis` 字段处于不同函数，非文本冲突；合并后 `git diff` 同一文件可见三处 hunk，已 `py_compile` 通过。
- `host_pi.ts`、`pi_algorithm.py`、`kernel_runtime.ts`：slice1/2 在 `0f769a5` 已有版本与 slice3 独立工作树基于同一基线；本会话以 slice3 分支上的合并结果为准（已包含二者全部 hunk），直接写入目标工作树，未覆盖任何其他会话的未提交改动。
- 换行符：多个原 CRLF 文件在编辑后为 LF（`kernel_runtime.ts`/`host_pi.ts`/`pi_algorithm.py`/`pi_adapt_prompt.md`/tests 等），`git diff -w` 下有效行远小于 `git diff` 显示；提交前可执行 `git add --renormalize .` 或按 `.gitattributes` 处理，不影响功能（已复测）。

## 统一合并后的验证（目标工作树 `frontier-evolution-fixes`）

- `node tools/check_core_boundaries.mjs` → `Boundary check passed: 64 core files, 2 integrations (continual_learning_bench, frontier_engineering), 3 single-source artifacts verified.`
- `node --experimental-transform-types --test --test-concurrency=1 tests/kernel_host_pi_codeact.test.ts tests/kernel_diagnostic_snapshot.test.ts tests/kernel_component_lifecycle.test.ts tests/kernel_trial_controller.test.ts tests/clbench_extension.test.ts tests/domain_adapters.test.ts tests/kernel_control_plane.test.ts` → `tests 94 / pass 94 / fail 0`。
- `PYTHONPATH=src python -m pytest tests/test_frontier_cognitive_pi.py tests/test_frontier_pi_infra.py -q` → `62 passed, 2 skipped`。
- 同一套验证也在 `frontier-evolution-fixes-slice3` 工作树通过（合并前后一致）。

## 下一步

- 由用户决定提交时机；建议提交信息覆盖 slice1–3 统一改动与上述文件清单。合并前的工作树 `frontier-evolution-fixes-slice3` 保留为可回退副本，可删除。
