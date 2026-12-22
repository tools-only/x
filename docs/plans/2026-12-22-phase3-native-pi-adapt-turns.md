# Meta-harness 变更记录：Phase 3 — ADAPT 复用默认 Pi Agent turn（无特判框架）与客观轨迹统计

日期：2026-12-22（Asia/Shanghai）。状态：实现完成（本地验证待运行；真实 run 未验证）。
按 [开发流程](../development-workflow.md) §0 与 [自进化 Agent 设计宪法](../SELF_EVOLVING_AGENT_CONSTITUTION.md) 实施。

## 问题与命题

- 真实失败材料（JobShop + Energy 实跑观察，2026-12-22）：
  1. **ADAPT 独立迷你循环割裂默认机制**：旧路径通过 `runEvolutionSession()` 另起一套固定 8-9 个工具的循环，没有 `codemode`、`read`/`grep`/`find`/`ls`/`bash` 或受管异步 Job，且受 `adapt_rounds=6`（甚至 `unified` 模式下因 `task_demands` 恒空被误砍成 `3` 轮）限制，导致 Energy/JobShop 频繁把轮数耗尽在串行读文件上并 `incomplete / round_budget`。
  2. **`success_predicate` 不可发现 & 静态局部结论锚定**：`reflect_component` 工具描述未说明可选 `success_predicate` 与自动回滚窗口契约；`objective_facts` 缺少纯领域无关的最近轨迹离散度数字（`recent_distinct_scores`、`recent_score_span`、`recent_median_diff_lines`）。
  3. **`wrappedPi` 浅拷贝 bug**：`integrations/frontier_engineering/pi_extension.ts` 使用 `{ ...pi }` 浅拷贝，导致 Pi 运行时后绑定的 `getActiveTools`/`setActiveTools`/`getAllTools` 无法被 `installPiHost` 动态访问。
- 窄命题：不另造 `adapt_codeact` 等新框架，直接让单 pass ADAPT 复用默认的 Pi Agent turn 机制（`_cognitive_adapt_begin` → 标准 `prompt` / `wait_for_agent_events(stop_after_progress_tools={"finish_evolution"})` → `_cognitive_adapt_end`），从而原生获得 `codemode`、`read`/`grep`/`find`/`ls`/`bash`、受管异步 Job、`intraEpisodeToolFold` 和与 Task 相同的 `maxToolCallsPerUnit` 预算；同时通过 `setActiveTools` 与 `tool_call` 双重屏蔽 `write`/`edit`/`submit_candidate`/`stop_search`，结束时校验并回滚被篡改的受保护目标文件。
- 适用条件与回退：支持 `setActiveTools`/`getActiveTools` 的 Pi 单 pass 审阅默认走 `native_turn`；双 pass 审阅与旧/mock kernel 自动回退至 `_cognitive_adapt` 命令路径。同时修复旧路径中 `unified` 模式 `adapt_rounds` 减半及 `unitsSinceStrategyReview` 未归零两处 bug。

## 设计与改动

- `integrations/frontier_engineering/pi_extension.ts`：改用 `Proxy(pi, ...)` 动态转发 `ExtensionAPI`；补注册 `_cognitive_adapt_begin` / `_cognitive_adapt_end` 桥接；透传 `recent_trajectory_stats`。
- `packages/cognitive-harness/src/kernel/host_pi.ts`：
  - 统一 `isAdaptActive = () => Boolean(evolutionController || activeAdaptTurn)`；
  - 抽出共享 helper（`executeReadProcessEvidence`、`executePythonInspect`、`buildBoundaryDossier`、`snapshotProtectedTargets`、`verifyAndRevertProtectedTargets`、`diffChangedComponents`、`parseNextExperiment`、`refreshActivePolicyAfterAdapt`）；
  - 注册原生 `read_process_evidence`、`finish_evolution`（`terminate: true`, `evidence.arc_action_boundary: true`）与（启用内核时）`python_inspect`，并在 `session_start` / 非 ADAPT `before_agent_start` 时剔除；
  - 新增 `_cognitive_adapt_begin` / `_cognitive_adapt_end` 命令，切换/恢复 active tools（保留新发布的 L1 工具），复用默认 `effectiveMaxToolCalls()` / `nestedCallsThisUnit` / `bash_audit` / `blockLongSleep` / `intraEpisodeToolFold`；
  - `reflectTool.description` 显式说明可选 `success_predicate` 与自动保留/回滚契约。
- `integrations/frontier_engineering/pi_algorithm.py`：`_complete_adapt` 在 `adapt_mode == "native_turn"` 时驱动标准 Pi turn；`_write_state_snapshot` 新增纯领域无关的 `recent_trajectory_stats`（`window`, `distinct_scores`, `score_span`, `median_diff_lines`）。
- `packages/cognitive-harness/src/kernel/host_pi_compact_dossier.ts`：`objective_facts.deliverable` 增补零值保留的 `recent_distinct_scores`、`recent_score_span`、`recent_median_diff_lines`。
- `integrations/frontier_engineering/pi_adapt_prompt_unified.md`：更新为默认 Pi 工具列表并说明 `codemode` 批量取证、避免无验证器的永久边界记忆锚定、以及 `success_predicate` 自动回滚实验机制。

## 路线 A 增量（同日合入，提交前）

- **`public_breakdown` 原始数值透传（有效与无效回执）**：
  - `integrations/frontier_engineering/pi_algorithm.py`：`_extract_public_breakdown` 放开有限标量指标（排除元字段与敏感词）；`_evaluate` 去掉 `if valid:` 限制；`_compact_eval_summary` 与 `_receipt_for` 透传 `public_breakdown`；`_write_state_snapshot` 写出 `best_public_breakdown`；`_prompt_text` 改为传实际分项数值而非仅 `public_breakdown_keys`。
  - `integrations/frontier_engineering/pi_extension.ts` 与 `packages/cognitive-harness/src/kernel/host_pi_compact_dossier.ts`：向 `latest_receipt.public_breakdown` 与 `search_topology.best_public_breakdown` 投影有界原始分项数值（600 字符上限）。
- **L2 记忆认识论分层（第一性原理、零经验硬编码）**：
  - `packages/cognitive-harness/src/kernel/host_pi.ts`：无 `check:tool:<name>`（且未被 `counterexample` 推翻）、未 `confirmed`、未通过 `success_predicate` 晋升、且未被 L5 策略显式选中的纯文本 L2 memory 不再默认全文常驻注入 TASK system prompt，改入按需索引（`memory/<name>@v<v> [on-demand: read_component, unverified]`）。
- **`pi_adapt_prompt_unified.md`**：移除偏经验性的“local-boundary”措辞，改为纯机械契约说明。

## 验证结果

- `npm run check:boundaries` → **PASS**（`70 core files, 2 integrations (continual_learning_bench, frontier_engineering), 3 single-source artifacts verified.`）
- Node 核心/适配器 9 文件（`kernel_component_lifecycle`、`kernel_host_pi_codeact` 52/52、`kernel_async_jobs`、`kernel_control_plane`、`kernel_unit_settlement`、`kernel_l3_l5_synergy`、`kernel_workflow_use_tracking`、`kernel_slice_a_diagnostics`、`domain_adapters`）→ **110/110 PASS**（`72.3s`）
- Frontier pytest 3 文件（`test_frontier_pi_infra`、`test_frontier_pi_recovery` 35/35、`test_frontier_cognitive_pi`）：`test_frontier_pi_infra` + `test_frontier_cognitive_pi` 在上一轮 **71/71 passed, 2 skipped**；修复 `_extract_public_breakdown` 支持 `EvaluationResult.artifacts` 属性后重跑 `test_frontier_pi_recovery.py` → **35 passed in 44.02s**（合计 **106 passed, 2 skipped, 0 failed**）。

| 证据层级 | 状态 | Provider / environment | 产物及结论边界 |
| --- | --- | --- | --- |
| 功能正确 | 通过 | 本地 Node + Python/pytest | `check:boundaries` PASS；Node 110/110 PASS；pytest 106 passed / 2 skipped / 0 failed |
| 全链路可达 | 通过（工程夹具层 + 本地 Pi 1.10.0 RPC） | `installPiHost` + `FrontierPiAdapter` + pinned Pi CLI | 原生 ADAPT turn 含 `codemode`/`read`/`bash`/`reflect_component`/`finish_evolution` 且屏蔽 `write`/`edit`/`submit_candidate`；`public_breakdown`（含 `EvaluationResult.artifacts` 与 invalid 指标）透传与 L2 记忆分层接线通过 |
| 自主采用 | 未验证 | — | 需真实 provider 运行验证 ADAPT 是否主动使用 `codemode`、`success_predicate` 与 `public_breakdown` |
| 净收益 | 未验证 | — | 需真实 provider（先核查 `run_meta.json` 中 `codemode_active` / `pi_version`）对比 Energy + JobShop 审阅完成率、耗时与分数 |
