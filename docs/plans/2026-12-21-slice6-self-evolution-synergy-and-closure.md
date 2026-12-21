# Meta-harness 变更记录：Slice 6 — 任务与自进化协同闭环（漏斗透明化 + 保底降频/需求快车道 + 自然路径索引）

日期：2026-12-21（Asia/Shanghai）。状态：实现（本地功能验证通过；真实 run 未验证）。
按 [开发流程](../development-workflow.md) 使用；基于 `2eff531`（Slices 1–5），聚焦解决 `opt10 / opt12 / opt13` 实证暴露的 4 个自进化协同断点，不新增重型层、不引入 solver 提示、不移除定期保底兜底。

## 问题与命题

- 真实观察与代码断点（来自 `opt10 99.023`、`opt12 98.998`、`opt13 98.192` 的 L1–L5 复盘与 `2eff531` 源码核查）：
  1. **归因失真**：`kernel_runtime.ts` 将 `component_read` 与真实 `bound_use` 一并计入 `used_explicit`，`host_pi_compact_dossier.ts` 又合并为单一 `used`，导致只读未调用的 L3 `skill`（如 `paired_bench_protocol`，reads=4, inv=0）被误判为活跃。
  2. **效果失明与退役权闲置**：`host_pi.ts` 的 `recordInvocation` 从未传递 `action_producing`，dossier 也未暴露 `reads` / `invocations` / `action_producing` / `score_delta` / `lifecycle_flag`，使已开启的 `allowRetireAnyKind: true` 缺少决策依据（如 `opt13` 的 `action_producing=0` 控制长期存活）。
  3. **触发节奏失衡**：保留定期保底是防止连续小增益（如 `opt10` 5 连涨）饿死自进化的必要底线，但此前 backoff 下 `milestone` 仍按原频率全预算唤醒，且缺乏客观 `task_demands` 慢变量快车道（如 `eval_wall_crowding`、`constants_only_streak`）。
  4. **分发摩擦高**：`host_pi.ts` 将自动生效组件（`preflight`/`sensor`/`orchestration`）与主动调用 L1 工具、按需 L3 `skill` 混在同一被动列表中。
- 窄命题：在保留 `periodic_floor` 定期保底（backoff 时拉长间隔、不关停）的前提下，打通 `reads / invocations / action_producing / score_delta / lifecycle_flag` 真实漏斗、补充客观 `task_demands`（含可选 `ctx.note_need`）与 `demand_driven` 快车道、并在任务上下文中区分 `Auto-active` 与 1 行可调用工具索引，则 ADAPT 能基于客观效果淘汰/修订无效组件并在无需求巡检时低成本快退。
- 减少的负担：消除“把读过当用过”的误导；降低健康 `periodic_floor` 巡检轮次成本；降低任务 Agent 调用 L1 工具的回合摩擦；自动提炼慢变量需求而不强制填表。
- 适用条件、合理不使用条件与推翻条件：适用 —— 所有经 `host_pi` / Frontier Pi 执行的运行。合理不使用 —— `ctx.note_need()` 完全可选；健康且无 `task_demands` 的 `periodic_floor` 可直接 `no_change`。推翻条件 —— 真实 run 中 `periodic_floor` 仍高频产生无需求新组件，或 `lifecycle_flag` 导致高价值组件被误退役。
- 范围及非目标：仅修改 `kernel_runtime.ts`、`host_pi_compact_dossier.ts`、`host_pi.ts`、`harness_ctx.py`、`pi_algorithm.py`、`pi_extension.ts`、`pi_adapt_prompt_engineering.md`、`pi_adapt_prompt_strategy.md`、`tools/audit_frontier_run.py` 及对应单测。**不引入** `workflow-memo`、硬触发门禁或任何 solver 策略提示。

## 设计与成本

- **真实四级漏斗（兼容扩展）**：`ComponentAttribution` 保留既有 `used_explicit`/`used_automatic`，新增 `reads`、`invocations`、`action_producing`（含 `control_consumption` 的 `changed_action`）；`buildComponentRegistry` 保留 `used` 兼容既有测试，同时暴露 `reads`/`invocations`/`action_producing`/`score_delta` 及纯事实 `lifecycle_flag`（`failing` / `read_only_unused` / `no_action_effect`，不误标 L2 `memory`）。
- **保底降频 + 需求快车道（双轨触发）**：
  - `backoffActive` 时拉长 `effectiveMilestoneEveryN = max(milestoneEveryN * 2, milestoneEveryN + 2)`，保底永不归零；
  - 出现客观 `urgent` `task_demands`（`eval_wall_crowding`、`constants_only_streak`、`recurring_invalid`、`task_note_need`）且冷却完成时触发 `demand_driven` 快车道；
  - 健康且无 `task_demands` 的 `periodic_floor` 自动收紧该次 `adapt_rounds` 为轻量巡检预算（`max(2, ceil(r/2))`）。
- **自然路径索引**：任务侧区分 `Auto-active components`（`preflight`/`invariant`/`sensor`/`digest`/`checker`/`orchestration`）与 `Callable/on-demand components`（保留既有 `[toolModeLabel]` 并附 `(call <name> or import <name>)`）。
- **离线审计**：`tools/audit_frontier_run.py` 增加 `[Components Funnel]`（`trigger_modes` + L1–L5 分层 `defined/active/retired/shown/reads/inv/act`）。
- **权限与边界**：严格遵循 `tools/check_core_boundaries.mjs` 禁止词规则与 `<= 6000 / 8000` dossier 硬上限；`lifecycle_flag` 仅是客观提示，不自动强制删除。

## 运行前实验协议

- 目标证据层级：功能正确（本地边界检查 + Node/Python 单元回归）。全链路可达、自主采用与净收益待真实运行验证。
- 运行版本与预测：基于 `2eff531`；预测 `check_core_boundaries.mjs` 0 违规、Node 与 pytest 全通过。
- 预算与负例：仅本地确定性测试，零付费调用。负例涵盖：L2 `memory` 不被误标 `read_only_unused`、`task_need` 不污染 `local_ledger()`、`changed_action=false` 的控制不计入 `action_producing`。

## 实现与验证

- 改动入口：
  - `packages/cognitive-harness/src/kernel/kernel_runtime.ts`
  - `packages/cognitive-harness/src/kernel/host_pi_compact_dossier.ts`
  - `packages/cognitive-harness/src/kernel/host_pi.ts`
  - `packages/cognitive-harness/src/harness_ctx.py`
  - `integrations/frontier_engineering/pi_algorithm.py`
  - `integrations/frontier_engineering/pi_extension.ts`
  - `integrations/frontier_engineering/pi_adapt_prompt_engineering.md`
  - `integrations/frontier_engineering/pi_adapt_prompt_strategy.md`
  - `tools/audit_frontier_run.py`
  - 测试：`tests/kernel_component_lifecycle.test.ts`、`tests/kernel_host_pi_codeact.test.ts`、`tests/test_harness_ctx.py`、`tests/test_frontier_pi_recovery.py`、`tests/test_audit_frontier_run.py`
- 验证结果（全部 PASS）：
  - `node tools/check_core_boundaries.mjs` → **PASS**（`68 core files, 2 integrations (continual_learning_bench, frontier_engineering), 3 single-source artifacts verified.`）
  - Node 测试（`cognitive_evolution.test.ts`, `kernel_component_lifecycle.test.ts`, `kernel_unit_settlement.test.ts`, `domain_adapters.test.ts`, `kernel_host_pi_codeact.test.ts`, `kernel_workflow_feedback_budget.test.ts`）→ **77/77 PASS**
  - `$env:PYTHONPATH='src'; python -m pytest -q tests/test_harness_ctx.py tests/test_frontier_pi_recovery.py tests/test_frontier_pi_infra.py tests/test_audit_frontier_run.py` → **76 passed, 2 skipped, 0 failed in 38.07s**

| 证据层级 | 状态 | Provider / environment | 产物及结论边界 |
| --- | --- | --- | --- |
| 功能正确 | 已验证 | 本地 Node + Python/pytest | `check_core_boundaries.mjs` PASS；Node 77/77 PASS；pytest 76 passed, 2 skipped, 0 failed。仅证明局部功能与契约正确 |
| 全链路可达 | 未验证 | — | 需真实 Pi runner 端到端验证 |
| 自主采用 | 未验证 | — | 需真实 provider 普通运行验证 |
| 净收益 | 未验证 | — | 需冻结快照配对对照验证 |

## 交付决定

- 待本地验证通过后汇总，等待用户决定是否提交及何时开展受控真实 run 对照。
