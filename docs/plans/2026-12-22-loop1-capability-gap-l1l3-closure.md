# Meta-harness 变更记录：Loop 1 — 能力缺口驱动的 L1–L3 求解验证与复用闭环

日期：2026-12-22（Asia/Shanghai）。状态：实现（本地功能验证待执行；真实 run 未验证）。
按 [开发流程](../development-workflow.md) 使用；基于 `39bd0cf`（Slice 6），作为 `gap-39bd0cf` 日志复盘拆出的第 1 条闭环。

## 问题与命题

- 真实失败/机会及材料（来自 `gap-39bd0cf` 日志复盘与 `39bd0cf` 源码核查）：
  1. **能力缺口检出盲区**：`_derive_task_demands` 仅检测故障/墙钟/常量连改，`plateau_active` 下的能力上限缺口不会被转化为 `engineering` demand；`local_bench_high_spread` 恒为 `urgent=False` 无法唤醒工程轨快车道；`ctx.note_need()` 未在 TASK prompt / `[Execution Surface]` 中暴露。
  2. **双轨路由挤压 L1–L3**：`host_pi.ts` 中 `hasStrategySignal`（`no_progress`/`duplicate`）无条件走 `strategy_l4_l5`，即使同时存在 `urgent` `engineering` demand 也不会走双轨。
  3. **发布前无本地可执行验证**：Frontier 默认 `enable_python_tool=False` 导致 ADAPT 没有 `python_inspect`；`installPiHost` 未向 `createSelfEvolutionSystem` 传入 `dryRun` 与 `runTool`；`reflect_component` 对 `tool` 缺少发布前 `test_args` 真实执行验证。
  4. **`.harness_tools` 导入复用归因黑洞**：`syncExportTools()` 写出裸 Python 源码，TASK 通过 `import <name>` 调用不产生 `bound_use`，导致漏斗显示 `invocations=0` 并被误标 `read_only_unused`。
  5. **L1–L3 定位偏差**：`capability_model.ts` 与 `pi_adapt_prompt_engineering.md` 偏重防错/提取门禁，未明确 L1 应承载面向任务的**可复用求解/验证/诊断能力**，且应避免产出与求解任务无关的宿主基础设施修补（如重复提交检查、轮询限流、timeout 包装）。
- 窄命题：在不引入任务拟合提示、不破坏 core 边界、且严格将 L1–L3 限定于**任务求解能力**（而非宿主 plumbing）的前提下，补齐「能力缺口 demand → `dual_l1_l3_and_l4_l5` 双轨可达 → 发布前本地可执行验证（`python_probe` / `dryRun` / `test_args`）→ `.harness_tools` 导入调用回流 `bound_use`」闭环，使工程轨能验证并积累真正可复用的解题能力。
- 减少的负担：降低 ADAPT 盲写工具失败率；避免已复用 L1 工具因 `import` 未埋点被误退役；让 TASK 能直接经 `ctx.note_need()` 请求可复用工具/本地验证器。
- 适用条件、合理不使用条件与推翻条件：适用 —— 经 `host_pi` / Frontier Pi 执行的运行。合理不使用 —— `test_args` 与 `ctx.note_need()` 均可选；健康改进或 `recurring_invalid` 期间不发出 `plateau_capability_gap`。推翻条件 —— 真实 run 中工程轨仍产出任务无关的宿主 plumbing，或 `python_probe`/wrapper 引入明显运行故障或误标。
- 范围及非目标：仅修改 `capability_model.ts`、`host_pi.ts`、`pi_algorithm.py`、`pi_extension.ts`、`pi_adapt_prompt_engineering.md`、`tools/audit_frontier_run.py` 及对应测试。**不做** Loop 2（dossier 截断保真、版本级 `score_delta` 窗口、pin 单假设锁）、Loop 3（重复提交与 `unit` 解耦、`maxIdenticalToolRepeats` 接线）、Loop 4（折叠 ref 恢复、成本字段）。

## 设计与成本

- **选择与取舍**：
  - 复用 `createSelfEvolutionSystem` 已有的 `dryRun: { enabled: true }` + `runTool` 协议，在 `host_pi.ts` 接入 `pythonSubprocessInvoke`；
  - 复用 `consult_verify` 同款 `runNativePythonSubprocess` 机制，为 `engineering_l1_l3`（仅在 `!kernelEnabled()` 时）提供只读 `python_probe`，并对 `workspacePolicy.protectedTargetFiles` 做 SHA256 快照与篡改自动回滚；
  - `.harness_tools/<name>.py` 尾部注入零依赖、fail-open 的薄包装函数，将调用追加至可写工作区日志（`<branchesDir>/.harness_tool_uses.jsonl`），在 unit 结算前与 `loadBoundarySnapshot` 时按字节偏移增量回流为 `actor: "task"` 的 `bound_use(via="harness_tools_import")`。
- **生命周期**：
  - 缺口信号（`plateau_capability_gap` / `local_bench_high_spread` / `task_note_need`）→ 双轨先进入 `engineering_l1_l3` → `python_probe` 本地验证 → `reflect_component(kind="tool", test_args=...)` 真实子进程校验后原子发布 → 同步 `.harness_tools/<name>.py` → TASK 原生调用或 `import` 调用 → 回流 `bound_use` → 漏斗可见与 `audit_frontier_run.py` 统计。
- **权限/版本/环境边界**：
  - 保持 `tools/check_core_boundaries.mjs` 通用核零领域词泄漏；
  - `python_probe` 限制 30s 超时并对受保护目标文件篡改自动恢复、报错拒绝；
  - wrapper 为 fail-open（日志异常绝不破坏工具返回），且通过 `HARNESS_TOOL_USE_LOG` 指向可写目录，兼容 `bwrap`/`container`/`none`。
- **新增与移除**：
  - 新增可选 `PiWorkspacePolicy.protectedTargetFiles`；`reflect_component` 新增可选 `test_args`；`engineering_l1_l3` 在 `!kernelEnabled()` 时新增只读 `python_probe`；`_derive_task_demands` 新增可选 keyword 参数及 `plateau_capability_gap` 信号；`audit_frontier_run.py` 增加 `import_invocations`。
  - 未增加任何强制填表字段或阻塞式审批。

## 运行前实验协议

- 目标证据层级：功能正确（本地边界检查 + Node/Python 单元回归）。全链路可达、自主采用与净收益待真实运行验证。
- 预测：`check_core_boundaries.mjs` 0 违规；新旧 Node 与 pytest 用例全通过。
- 预算与负例：仅本地确定性测试，零付费调用。负例涵盖：健康改进与 `recurring_invalid` 不发 `plateau_capability_gap`、`python_probe` 修改目标文件被自动回滚并报错、`test_args` 失败/契约不符拒绝发布、`.harness_tools` import 不被误标 `read_only_unused`。

## 实现与验证

- 改动入口：
  - `packages/cognitive-harness/src/capability_model.ts`
  - `packages/cognitive-harness/src/kernel/host_pi.ts`
  - `integrations/frontier_engineering/pi_adapt_prompt_engineering.md`
  - `integrations/frontier_engineering/pi_algorithm.py`
  - `integrations/frontier_engineering/pi_extension.ts`
  - `tools/audit_frontier_run.py`
  - 测试：`tests/kernel_host_pi_codeact.test.ts`、`tests/test_frontier_pi_recovery.py`、`tests/test_audit_frontier_run.py`
- 验证结果（全部 PASS）：
  - `node tools/check_core_boundaries.mjs` → **PASS**（`68 core files, 2 integrations (continual_learning_bench, frontier_engineering), 3 single-source artifacts verified.`）
  - `node --experimental-transform-types --test --test-concurrency=1 tests/kernel_host_pi_codeact.test.ts tests/kernel_component_lifecycle.test.ts tests/kernel_unit_settlement.test.ts tests/domain_adapters.test.ts tests/cognitive_evolution.test.ts tests/kernel_workflow_feedback_budget.test.ts` → **81/81 PASS**
  - `$env:PYTHONPATH='src'; python -m pytest -q tests/test_harness_ctx.py tests/test_frontier_pi_recovery.py tests/test_frontier_pi_infra.py tests/test_audit_frontier_run.py` → **77 passed, 2 skipped, 0 failed in 40.05s**
  - 过程中发现并修复 1 处笔误：`host_pi.ts` 中 `adaptProbeTool` 返回语句的 `{ probe_ref }` 简写改为 `{ probe_ref: probeRef }`。

| 证据层级 | 状态 | Provider / environment | 产物及结论边界 |
| --- | --- | --- | --- |
| 功能正确 | 已验证 | 本地 Node + Python/pytest | `check_core_boundaries.mjs` PASS；Node 81/81 PASS；pytest 77 passed, 2 skipped, 0 failed。仅证明局部功能、契约与负例正确 |
| 全链路可达 | 未验证 | — | 需真实 Pi runner 端到端验证 |
| 自主采用 | 未验证 | — | 需真实 provider 普通运行验证 |
| 净收益 | 未验证 | — | 需冻结快照配对对照验证 |

## 交付决定

- 完成后进入本地检查；后续按计划推进 Loop 2（证据保真 + 版本级归因与证伪闭环）、Loop 3（执行面防噪与语义 unit 解耦）、Loop 4（可恢复工作记忆与成本审计）。
