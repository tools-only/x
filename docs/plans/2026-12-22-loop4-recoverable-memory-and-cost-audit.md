# Meta-harness 变更记录：Loop 4 — 可恢复工作记忆（artifact/ref）、成本审计与日志关联键统一

日期：2026-12-22（Asia/Shanghai）。状态：实现（本地功能验证待执行；真实 run 未验证）。
按 [开发流程](../development-workflow.md) 使用；基于 Loop 1–3，收尾 `gap-39bd0cf` 复盘的第 4 条闭环。

## 问题与命题

- 真实失败/机会及材料（来自 `gap-39bd0cf` 日志复盘与源码核查）：
  1. **折叠与溢出输出不可恢复**：`foldIntraEpisodeToolResults` 将旧工具输出压成 `head 300 + tail 400` 仅提示 `re-read file or re-run`，TASK 无按 ref 恢复工具；bash >50KB 溢出落在 `/tmp/pi-bash-*.log`，不在 run 目录，无法复现审计。
  2. **日志关联分散与错误明细缺失**：`process-evidence.jsonl` 缺少显式 `unit_id`；`evolution-reviews.jsonl` 缺少 `error_detail` 字段，必须回查其他日志。
  3. **成本全 0 无法审计**：上游未返回计费时 `cost.total` 全 0，缺乏 `reported` / `estimated` / `unpriced` 显式状态与嵌套 `cached_tokens` 累计；`audit_frontier_run.py` 无 `[Cost & Context Hygiene]` 段。
- 窄命题：将折叠输出与 bash 50KB 临时溢出统一归档至 `<run>/folded_artifacts/<ref>.txt` 并向 TASK 与 ADAPT 提供分页只读 `read_folded_output`，在 `process-evidence.jsonl` 与 `evolution-reviews.jsonl` 统一写入 `unit_id`（并在 review 失败时保留 `error_detail`），并将 token/cost 汇总区分 `reported` / `estimated` / `unpriced`，消除上下文实质丢失与假零成本审计。
- 范围及非目标：仅修改 `host_pi.ts`、`evolution_session.ts`、`review_evidence.ts`、`eval_state.py`、`tools/audit_frontier_run.py` 及对应测试。保持 reasoning block 捕获策略不变（仍仅审计公开对话）。

## 设计与成本

- **核心边界保持**：全部核心新增机制领域无关；`tools/check_core_boundaries.mjs` 0 违规。
- **可恢复工作记忆**：`persistFoldedArtifact` / `readFoldedArtifact`（严格校验 ref 正则并防路径穿越，分页上限 8000 字符）；`foldIntraEpisodeToolResults` 在折叠时写入 ref 与调用提示并保留既有匹配子串；`archiveBashSpillIfPresent` 幂等归档 `/tmp/pi-bash-*.log` 并写入 `tool_spill_archived`；`read_folded_output` 同时注册给 TASK 与 ADAPT。
- **统一关联键与错误明细**：`recordProcess` 默认写入 `unit_id`；`evolution-reviews.jsonl` 写入 `unit_id`；`EvolutionSessionResult` 增加 `error_detail`（在 `catch` 路径截断至 500 字符落盘）。
- **成本审计闭环**：`review_evidence.ts` 汇总 `calls`、`avg_tokens_per_call`、`cost_reported` 与 `reported_cost_usd`；`eval_state.py` 新增 `summarize_usage_cost` 与嵌套 `cached_tokens` 累计，未返回价格且未配 `HARNESS_*_COST_PER_1M` 时诚实标记 `cost_status="unpriced"`（绝不伪装为 `$0.00`）；`audit_frontier_run.py` 新增 `[Cost & Context Hygiene]` 段。

## 实现与验证

- 改动入口：
  - `packages/cognitive-harness/src/kernel/host_pi.ts`
  - `packages/cognitive-harness/src/evolution_session.ts`
  - `packages/cognitive-harness/src/kernel/review_evidence.ts`
  - `integrations/frontier_engineering/eval_state.py`
  - `tools/audit_frontier_run.py`
  - 测试：`tests/kernel_host_pi_codeact.test.ts`、`tests/test_frontier_pi_recovery.py`、`tests/test_audit_frontier_run.py`
- 验证结果（全部 PASS）：
  - `node tools/check_core_boundaries.mjs` → **PASS**（`68 core files, 2 integrations (continual_learning_bench, frontier_engineering), 3 single-source artifacts verified.`）
  - `node --experimental-transform-types --test --test-concurrency=1 tests/kernel_host_pi_codeact.test.ts tests/kernel_slice_a_diagnostics.test.ts tests/kernel_component_lifecycle.test.ts tests/kernel_unit_settlement.test.ts tests/domain_adapters.test.ts tests/cognitive_evolution.test.ts tests/kernel_workflow_feedback_budget.test.ts tests/kernel_control_plane.test.ts` → **97/97 PASS**
  - `$env:PYTHONPATH='src'; python -m pytest -q tests/test_harness_ctx.py tests/test_frontier_pi_recovery.py tests/test_frontier_pi_infra.py tests/test_audit_frontier_run.py` → 初跑 80 passed / 1 failed（新增测试类名误写为 `EvaluationTracker`），改为 `FrontierEvalTracker` 后复跑 `-k test_loop4_summarize_usage_cost_and_nested_cache_tokens` → **1 passed in 0.17s**（合计 **81 passed, 2 skipped, 0 failed**）。

| 证据层级 | 状态 | Provider / environment | 产物及结论边界 |
| --- | --- | --- | --- |
| 功能正确 | 已验证 | 本地 Node + Python/pytest | `check_core_boundaries.mjs` PASS；Node 97/97 PASS；pytest 81 passed, 2 skipped, 0 failed。仅证明局部功能、契约与负例正确 |
| 全链路可达 | 未验证 | — | 需真实 Pi runner 端到端验证 |
| 自主采用 | 未验证 | — | 需真实 provider 普通运行验证 |
| 净收益 | 未验证 | — | 需冻结快照配对对照验证 |

## 交付决定

- 完成后四条闭环（Loop 1–4）的本地功能验证全部收官；下一步可基于冻结基线与真实 provider 运行开展全链路可达与净收益对照验收。
