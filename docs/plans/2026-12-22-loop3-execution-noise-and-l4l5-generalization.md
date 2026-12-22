# Meta-harness 变更记录：Loop 3 — 执行面防噪与重复熔断 + L4–L5 通用方法论释放

日期：2026-12-22（Asia/Shanghai）。状态：实现（本地功能验证待执行；真实 run 未验证）。
按 [开发流程](../development-workflow.md) 使用；基于 Loop 1 & Loop 2，完成 `gap-39bd0cf` 复盘的第 3 条闭环并同步释放 L4–L5 对搜索参数的过度收束。

## 问题与命题

- 真实失败/机会及材料（来自 `gap-39bd0cf` 日志复盘与源码核查）：
  1. **重复轮询熔断器未接线**：`ControlPlane.beforeToolCall` 已实现 `maxIdenticalToolRepeats` → `repeated_tool_call_circuit_breaker`，但 `host_pi.ts` 从未在普通工具调用上调用它，`pi_extension.ts` 也未设置默认上限，导致同一轮询命令可重复 9–10 次直到耗尽 25 轮预算。
  2. **Turn 上限与 Duplicate 门禁死锁**：达到 `maxToolCallsPerUnit` 且 2 次 grace write 用完后，若目标文件字节未改，提交被 `duplicate_submission` 拦截、再调 bash 又被 turn limit 拦截；`pi_algorithm.py` 的无提交重试还会发送“Call submit_candidate once”的盲目提醒导致连续 duplicate，且默认 `max_consecutive_duplicates=3` 过晚生效。
  3. **L4–L5 过度收束为“搜索旋钮”**：`pi_adapt_prompt_strategy.md` 把策略轨写成 `search-topology reviewer` 并将 `subagent`/`consult`、L4 方法先验、`workflow-ts-v1` 压成次级手段；`host_pi_compact_dossier.ts` 未在 `strategy_l4_l5` 一等透出 `active_workflow`、`available_subagents`、`method_priors` 与通用 `domain_strategy_brief` 槽位。
- 窄命题：
  - **执行面**：接线 `maxIdenticalToolRepeats`、解锁 turn-limit 下首轮 `duplicate_submission` 的 1 个恢复编辑槽、对重复提交采用定向恢复提示并收紧默认 `max_consecutive_duplicates=2`，消除轮询空转与提交死锁。
  - **L4–L5 通用化**：在微内核紧凑 dossier 中透出通用的 `active_workflow` / `available_subagents` / `method_priors` / `domain_strategy_brief`，将策略轨提示拓展为并列的 4 杠杆工具箱（声明式 L5 控制 / L4 `subagent`+`consult` 深度假设检验 / L4 方法先验与 `next_experiment` / 可执行 L5 `workflow-ts-v1` 或 `loop-policy-ts-v1` 编排），使 L4–L5 不再局限于拧搜索参数。
- 减少的负担：阻断同一命令无效轮询；避免 `duplicate_submission` 盲目重试；降低 ADAPT 发现并调用 `subagent`/`workflow`/方法先验的认知门槛。
- 范围及非目标：仅修改 `host_pi.ts`、`host_pi_compact_dossier.ts`、`pi_extension.ts`、`pi_algorithm.py`、`pi_adapt_prompt_strategy.md` 及对应测试。保留 `duplicate` 对既有 `no_progress_streak` 契约的兼容（避免破坏既有单测），暂不做 Loop 4（折叠 ref 恢复与成本字段）。

## 设计与成本

- **核心边界保持**：全部新增核心字段领域无关（`domain_strategy_brief`、`active_workflow`、`available_subagents`、`method_priors`、`duplicate_submission_blocked`、`repeated_tool_call_blocked`）；`tools/check_core_boundaries.mjs` 0 违规。
- **重复命令熔断**：`pi_algorithm.py` 默认 `max_identical_tool_repeats=4`、`pi_extension.ts` 透传至 `controlBudgets.maxIdenticalToolRepeats`；`host_pi.ts` 在 `tool_call` 对任务侧非提交/非停止工具执行 `system.control.beforeToolCall`，在 `tool_execution_end` 统一调用 `system.control.afterToolCall`（仅 `isLocalVerification` 影响 `verifyBeforeSubmit`）。ADAPT 审查轮不受任务重复熔断影响。
- **Duplicate/Turn-Limit 解死锁**：`submit_candidate` 被 `duplicate_submission` 拦截时累计 `duplicateBlocksThisUnit` 并写入 `duplicate_submission_blocked`；若已撞 turn limit 且 `graceWriteCalls >= 2` 的首次 duplicate，回退 1 个恢复 write/edit 槽位；同一 unit 阻断 >=2 次追加 `[duplicate_breaker]` 警示。`pi_algorithm.py` 在首轮检测到 duplicate 阻断时改发定向修改提示，而非盲目提示再次提交。
- **L4–L5 通用化**：`buildCompactDossier` 透出 `domain_strategy_brief`、`control_surface.active_workflow`、`l4_and_continuity.available_subagents` 与 `method_priors`；去除 `host_pi.ts` 旧版 `trackGuidance` 的搜索专属表述；更新 `pi_adapt_prompt_strategy.md` 为 4 杠杆并列工具箱。

## 实现与验证

- 改动入口：
  - `packages/cognitive-harness/src/kernel/host_pi.ts`
  - `packages/cognitive-harness/src/kernel/host_pi_compact_dossier.ts`
  - `integrations/frontier_engineering/pi_extension.ts`
  - `integrations/frontier_engineering/pi_algorithm.py`
  - `integrations/frontier_engineering/pi_adapt_prompt_strategy.md`
  - 测试：`tests/kernel_host_pi_codeact.test.ts`、`tests/test_frontier_pi_recovery.py`
- 验证结果（全部 PASS）：
  - `node tools/check_core_boundaries.mjs` → **PASS**（`68 core files, 2 integrations (continual_learning_bench, frontier_engineering), 3 single-source artifacts verified.`）
  - Node 回归（7 个文件，合计 **91/91 PASS**）：
    - 初跑 90/91（1 条新增测试未触发 `tool_execution_start` 导致 `started?.args` 为空，指纹未包含命令参数）；补充 `tool_execution_start` 模拟完整 Pi 生命周期后复跑 `tests/kernel_host_pi_codeact.test.ts` → **43/43 PASS**。
  - `$env:PYTHONPATH='src'; python -m pytest -q tests/test_harness_ctx.py tests/test_frontier_pi_recovery.py tests/test_frontier_pi_infra.py tests/test_audit_frontier_run.py` → **79 passed, 2 skipped, 0 failed in 38.13s**

| 证据层级 | 状态 | Provider / environment | 产物及结论边界 |
| --- | --- | --- | --- |
| 功能正确 | 已验证 | 本地 Node + Python/pytest | `check_core_boundaries.mjs` PASS；Node 91/91 PASS；pytest 79 passed, 2 skipped, 0 failed。仅证明局部功能、契约与负例正确 |
| 全链路可达 | 未验证 | — | 需真实 Pi runner 端到端验证 |
| 自主采用 | 未验证 | — | 需真实 provider 普通运行验证 |
| 净收益 | 未验证 | — | 需冻结快照配对对照验证 |

## 交付决定

- 完成后进入本地验证；后续仅剩 Loop 4（可恢复工作记忆 artifact/ref、成本字段与日志关联键统一）。
