# Meta-harness 变更记录：Direction 2 — 宪法第五条成功谓词闭环、第四条无偏客观事实视图与统一审阅模式

日期：2026-12-22（Asia/Shanghai）。状态：实现并默认切换为 `"unified"`（本地验证完成；真实 run 未验证）。
按 [开发流程](../development-workflow.md) §0 与 [自进化 Agent 设计宪法](../SELF_EVOLVING_AGENT_CONSTITUTION.md)（第三、四、五条含 1.8/2.0 修订、第五条之一、第六条之一/之二、第八、九、十条之一）实施。

## 问题与命题

- 真实失败/机会及材料（来自报告复盘、方向 1 合宪底座纠偏及宪法核查）：
  1. **过程成功冒充结果成功**（第五条 1.8/2.0）：缺乏 Agent 声明的成功谓词与机械求值/恢复闭环；`advisoryTrials: true` 下宿主只能给出模糊的 `inconclusive`，无法在 Agent 自定谓词到期时机械保留或回滚。
  2. **宿主诊断贴标与硬拆双轨**（第四条、第六条之二）：`task_demands`、`lifecycle_flag`、`cross_track_alert` 和强制 `engineering_l1_l3` / `strategy_l4_l5` 分轨把诊断与层级顺序写进了运行时；且部分零值计数被 `omitEmpty` 过滤，违反第四条“按固定结构列出全部事实类别（取值为零的类别也列出）”。
  3. **多维客观归因缺失**：`componentAttribution` 缺少 `best_before`/`best_after`/`best_delta`/`rel_best_delta`/`rel_score_delta`，Frontier `_evaluate` 未把官方 `timeout` 与普通 `evaluator_error` 分层。
- 窄命题：在不引入宿主硬编码增益阈值、停滞早停或固定审阅顺序的前提下，提供：① `reflect_component` 可选 `success_predicate` 与验证窗口机械保留/恢复（未声明谓词时仅记 `provisional: true` 临时比较，绝不自动保留/恢复）；② 固定结构且保留零值类别的 `objective_facts` 与 `trial_windows`；③ 默认保持 `dual_track` 可比较基线的可切换 `reviewMode: "unified"` 统一审阅视图（无宿主 `task_demands`/`lifecycle_flag`/`cross_track_alert` 贴标，一次暴露 L1–L5 全量工具）。
- 减少的负担：让 Agent 无需在脑内手工跟踪组件变更效果与回滚；消除零值丢失与 timeout/error 混杂造成的误判；支持单开关 A/B 对照 `dual_track` vs `unified`。
- 适用条件、合理不使用条件与推翻条件：`success_predicate` 全可选（零新增强制输入义务）；`review_mode` 按用户指令已默认切换为 `"unified"`（保留 `"dual_track"` 作为显式回退/对照开关）。推翻条件：真实 run 中谓词回滚未同步生效控制/导出工具、`objective_facts` 丢失零值字段、或 `unified` 模式仍暴露宿主诊断贴标。

## 设计与成本

- **`trial_controller.ts`**：新增领域无关 `SuccessPredicate` / `PredicateEvaluation` / `ProvisionalComparison` 类型及 `normalizeSuccessPredicate` / `evaluateSuccessPredicate` / `buildProvisionalComparison`。Agent 声明谓词时，即使 `advisoryOnly: true` 也于窗口到期后机械 `promoted` 或 `rolled_back`（restore parent / retire v1）；未声明谓词时仅输出 `provisional: true` 比较，不自动保留或恢复。
- **`kernel_runtime.ts`**：带 `success_predicate` 的任意组件类别均进入验证窗口；`activate` 传入 `bestBefore`；`componentAttribution` 增补 `best_before`、`best_after`、`best_delta`、`rel_best_delta`、`rel_score_delta`、`predicate_declared`、`predicate_evaluation`、`provisional_comparison`（保留全部旧字段）。
- **`host_pi.ts`**：`reflect_component` 支持可选 `success_predicate`（并持久化保留至 `_host`）；`system.close(event)` 结算时同步检测 `rolled_back` 的 orchestration（立即 `recomputeControls`）与 tool（`syncExportTools`），并写入 `predicate_window_settled` / `provisional_window_settled` 事件；新增可切换 `reviewMode: "dual_track" | "unified"`（`"unified"` 跳过宿主 `task_demands` 抢占路由，单 pass 暴露 `python_probe` 与全量工具）。
- **`host_pi_compact_dossier.ts`**：新增固定结构 `objective_facts`（`process` / `deliverable` / `trials`，绕过 `omitEmpty` 保留零值）与 `trial_windows`；`"unified"` 模式合并工程与策略客观事实，同时隐藏 `task_demands`、`cross_track_alert` 和 `lifecycle_flag`。
- **Frontier 适配层（`pi_algorithm.py` + `pi_extension.ts` + `pi_adapt_prompt_unified.md`）**：新增 `review_mode` 配置（默认 `"unified"`，显式 `"dual_track"` 可回退对照）；`_evaluate` 区分 `failure_kind: "timeout" | "evaluator_error"` 与 `timed_out`；`_write_state_snapshot` 增补 `run_health.timeout_invalids` 与 `recent_score_deltas`（`abs_delta`, `rel_delta`）；新增合宪统一审阅提示 `pi_adapt_prompt_unified.md` 并在双轨提示补一句可选 `success_predicate` 说明。

## 实现与验证

- 改动入口：
  - `packages/cognitive-harness/src/kernel/trial_controller.ts`
  - `packages/cognitive-harness/src/kernel/kernel_runtime.ts`
  - `packages/cognitive-harness/src/kernel/host_pi.ts`
  - `packages/cognitive-harness/src/kernel/host_pi_compact_dossier.ts`
  - `integrations/frontier_engineering/pi_algorithm.py`
  - `integrations/frontier_engineering/pi_extension.ts`
  - `integrations/frontier_engineering/pi_adapt_prompt_unified.md`（新增）
  - `integrations/frontier_engineering/pi_adapt_prompt_engineering.md`、`pi_adapt_prompt_strategy.md`
  - 测试：`tests/kernel_component_lifecycle.test.ts`、`tests/kernel_host_pi_codeact.test.ts`、`tests/test_frontier_pi_recovery.py`
- 验证结果（切换默认 `review_mode="unified"` 后）：
  - `npm run check:boundaries` → **PASS**（`70 core files, 2 integrations (continual_learning_bench, frontier_engineering), 3 single-source artifacts verified.`）
  - Node 内核/适配器测试套件（9 个文件：`kernel_component_lifecycle`、`kernel_host_pi_codeact` 50/50、`kernel_async_jobs`、`kernel_control_plane`、`kernel_unit_settlement`、`kernel_l3_l5_synergy`、`kernel_workflow_use_tracking`、`kernel_slice_a_diagnostics`、`domain_adapters`）→ **108/108 PASS**；注：显式验证 `dual_track` 路由/双轨 dossier 的既有测试已加上 `reviewMode: "dual_track"`。
  - `tests/clbench_extension.test.ts`（28 项）：25 passed / 3 pre-existing failures（`ADAPT handoff...` 空格正则差异来自 Slice 3 `6f35795`、`rejected public instances...` `interventions: 1` 与 `an unknown public receipt...` 均与本次 `reviewMode` 默认切换无关，本次未改动 CL-Bench 行为）。
  - `$env:PYTHONPATH='src'; python -m pytest -q tests/test_frontier_pi_infra.py tests/test_frontier_pi_recovery.py tests/test_frontier_cognitive_pi.py` → **104 passed, 2 skipped, 0 failed in 168.67s**（含 Pi CLI RPC 端到端验证默认 `"unified"` 路径）。

| 证据层级 | 状态 | Provider / environment | 产物及结论边界 |
| --- | --- | --- | --- |
| 功能正确 | 通过（CL-Bench 3 项既有失败单列） | 本地 Node + Python/pytest | `check:boundaries` PASS；Node 核心 9 文件 108/108 PASS；pytest 104 passed / 2 skipped / 0 failed |
| 全链路可达 | 通过（工程夹具层 + 本地 Pi RPC） | `installPiHost` + `TrialController` + `buildCompactDossier` + Frontier config + pinned Pi CLI | 谓词机械 retain/rollback（含控制重算）、`provisional: true` 隔离、默认 `reviewMode="unified"` 零贴标客观视图、`failure_kind="timeout"` 与 `recent_score_deltas` 全链路接线通过 |
| 自主采用 | 未验证 | — | 需真实 provider 普通运行验证 |
| 净收益 | 未验证 | — | 需冻结快照配对对照 `unified` vs `dual_track` |

## 交付决定

- 方向 2 已完成实现、默认切换为 `review_mode: "unified"`（保留 `"dual_track"` 显式回退/对照开关）及本地功能/接线验证。
- 下一步建议：在授权预算内用冻结源码快照执行小规模真实 provider 配对对照（`unified` vs `dual_track`，以及观察 `success_predicate` 自主采用）。
