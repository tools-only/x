# Meta-harness 变更记录：Loop 2 — 审查证据保真、版本级归因隔离与证伪闭环

日期：2026-12-22（Asia/Shanghai）。状态：实现（本地功能验证待执行；真实 run 未验证）。
按 [开发流程](../development-workflow.md) 使用；基于 Loop 1，作为 `gap-39bd0cf` 日志复盘拆出的第 2 条闭环。

## 问题与命题

- 真实失败/机会及材料（来自 `gap-39bd0cf` 日志复盘与源码核查）：
  1. **审查输入静默截断与无效恢复指针**：`strategy_l4_l5` 6000 字符裁剪未保护 `trajectory_ledger`，且超限时连 `omitted_sections` 都会被丢弃；`task_anchor_recovery` 指向非法 `source='events'`（工具只接受 `process/reviews/checks/public/findings`）。
  2. **假完整性与盲猜 schema**：`list_workspace_files` 上限 100 恒报 `truncated: false`；`read_workspace_file` 无行范围分页元数据；`read_process_evidence` 无合法 `event_type` 提示、零结果无引导，且首条豁免导致可突破 6000 字符名义上限。
  3. **版本级归因跨版本污染**：`componentAttribution()` 无版本结束窗口 `endSeq`，后续版本期间的 `unit_outcome` 仍持续流入旧版本 `outcomes_after`/`score_delta`，造成 v2/v3 相同 `score_delta`。
  4. **L5 控制消费埋点缺失**：仅 `unitTurnBudget` 与 `allowConsult=false` 上报 `control_consumption`；可执行策略未保持 `controlSource`；`parentSelection`、`phase`、`verifyBeforeSubmit` 均未上报。
  5. **证伪闭环缺口**：pin 覆盖/过期缺少原因与 `superseded_by` 回传；dossier 缺乏统一的 `unsettled_hypothesis` 提示；默认 TTL 与评审冷却未对齐。
- 窄命题：修复 dossier 裁剪优先级与 `omitted_sections` 保底、修正恢复指针与文件/证据工具分页及 schema 提示、按 `publication` 生效区间 `[startSeq, endSeq]` 隔离版本级 `score_delta`、补齐领域无关的 `control_consumptions` 回传并显式化未结算假设与 pin 过期原因，使 ADAPT 的策略决策建立在保真证据与版本隔离归因之上。
- 减少的负担：消除 reviewer 对“已看全”与“版本效果”的误判；消除盲猜 `event_type` 与非法 `source='events'` 浪费的轮次。
- 适用条件、合理不使用条件与推翻条件：适用 —— 经 `host_pi` / Frontier Pi 执行的运行。推翻条件 —— 真实 run 中仍出现 `omitted_sections` 丢失、历史版本 `score_delta` 随新版本漂移、或 `parentSelection` 生效但 `action_producing=0`。
- 范围及非目标：仅修改 `host_pi_compact_dossier.ts`、`host_pi.ts`、`kernel_runtime.ts`、`pi_algorithm.py`、`pi_adapt_prompt_strategy.md` 及对应测试。**不做** Loop 3（重复提交与 `unit` 解耦、`maxIdenticalToolRepeats` 接线）与 Loop 4（折叠 ref 恢复、成本字段）。

## 设计与成本

- **核心边界保持**：全部 kernel 新增概念均领域无关（`control_consumptions`、`unsettled_hypothesis`、`expiry_reason`）；`tools/check_core_boundaries.mjs` 0 违规。
- **Dossier 保真**：`task_anchor_recovery` 改用 `source='public'`；`trajectory_ledger` 在删除整节前先经渐进折叠并加入 `protectedSections`；`omitted_sections` 强保底（超限时优先裁剪其他节，绝不静默丢弃省略通知）。
- **工具保真**：`list_workspace_files` 采用 `limit + 1` 探查真实 `truncated`；`read_workspace_file` 返回 `start_line`/`end_line`/`remaining_lines`/`truncated`；`read_process_evidence` 在零匹配时返回 `available_event_types` 与 `available_actors` 并对首条超大记录强制硬截至 `<= 6000` 字符。
- **版本窗口归因**：从 `publication` 事件构建每版本 `[startSeq, endSeq]` 窗口；`unit_outcome` 超过 `endSeq` 后不再计入旧版本的 `used_units`/`outcomes_after`/`valid_after`/`_scores`/`elapsed_ms`。
- **控制消费回传**：可执行策略同样保留 `controlSource`；`_cognitive_sync` 消费 `input` 事件上的领域无关 `control_consumptions`；`pi_algorithm.py` 在显式 `parentSelection` 时写入该字段；`before_agent_start` 与 `submit_candidate` 分别补记 `phase` 与 `verifyBeforeSubmit` 消费。
- **证伪闭环**：`applyPinnedExperiment` 默认 TTL 对齐 `noProgressCooldown`（上限 6），覆盖旧 pin 时写入 `superseded_by` 与 `experiment_superseded` 事件；过期时区分 `duplicate_submission_without_new_eval` / `ungraded_or_no_submission` / `unsettled_before_ttl`；dossier 透出 `control_surface.unsettled_hypothesis`。

## 实现与验证

- 改动入口：
  - `packages/cognitive-harness/src/kernel/host_pi_compact_dossier.ts`
  - `packages/cognitive-harness/src/kernel/host_pi.ts`
  - `packages/cognitive-harness/src/kernel/kernel_runtime.ts`
  - `integrations/frontier_engineering/pi_algorithm.py`
  - `integrations/frontier_engineering/pi_adapt_prompt_strategy.md`
  - 测试：`tests/kernel_component_lifecycle.test.ts`、`tests/kernel_host_pi_codeact.test.ts`、`tests/test_frontier_pi_recovery.py`
- 验证结果（全部 PASS）：
  - `node tools/check_core_boundaries.mjs` → **PASS**（`68 core files, 2 integrations (continual_learning_bench, frontier_engineering), 3 single-source artifacts verified.`）
  - Node 回归（7 个文件，合计 **88/88 PASS**）：
    - 初跑 86/88（仅 2 条新增测试构造问题：`kernel_component_lifecycle.test.ts` 声明式 orchestration 需显式 `legacyOrchestration: true`；`kernel_host_pi_codeact.test.ts` 常规用例因渐进折叠后已 Fit 6000 字未触发整节省略，故补充强压 `megaOutput` 用例）。
    - 修正后复跑 `tests/kernel_component_lifecycle.test.ts` 与 `tests/kernel_host_pi_codeact.test.ts` → **48/48 PASS**。
  - `$env:PYTHONPATH='src'; python -m pytest -q tests/test_harness_ctx.py tests/test_frontier_pi_recovery.py tests/test_frontier_pi_infra.py tests/test_audit_frontier_run.py` → **78 passed, 2 skipped, 0 failed in 39.34s**

| 证据层级 | 状态 | Provider / environment | 产物及结论边界 |
| --- | --- | --- | --- |
| 功能正确 | 已验证 | 本地 Node + Python/pytest | `check_core_boundaries.mjs` PASS；Node 88/88 PASS；pytest 78 passed, 2 skipped, 0 failed。仅证明局部功能、契约与负例正确 |
| 全链路可达 | 未验证 | — | 需真实 Pi runner 端到端验证 |
| 自主采用 | 未验证 | — | 需真实 provider 普通运行验证 |
| 净收益 | 未验证 | — | 需冻结快照配对对照验证 |

## 交付决定

- 完成后进入本地验证；后续可推进 Loop 3（执行面防噪与语义 unit 解耦）与 Loop 4（可恢复工作记忆与成本审计）。
