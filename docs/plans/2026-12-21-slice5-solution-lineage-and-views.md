# Meta-harness 变更记录：Slice 5 — 解法谱系与运行期视图（5a/5b/5c）

日期：2026-12-21。状态：实现（功能验证完成；全链路/采用/净收益未验证）。

按 [开发流程](../development-workflow.md) 使用；基于 handoff 文档
[2026-12-21-slice5-deepseek-handoff.md](2026-12-21-slice5-deepseek-handoff.md)，在 `layered_harness_gap_analysis @ 7d74068` 上执行。

## 问题与命题

- 真实失败/机会及材料：Runner/Agent 在实验过程中缺少对官方解法结构谱系的可查询视图，难以比较不同解法在结构形状、编辑类型、评测预算与 Pareto 锚点上的差异；同时缺少有界的宿主机负载采样、验证结果公开拆分与运行期热点/基准测试原语，且缺少离线 adoption 审计脚本。
- 窄命题：将官方 `solutions[]` 解法结构谱系（`.archive` 路径、AST `structure`/`structure_delta`/四类 `change_kind`、Pareto 4 锚点、`edit_mix`、`radar_frontier`）持久化进状态快照与 `harness_ctx` 查询/比较/抽取/组合原语，并提供有界的 `eval_host_load`/`public_breakdown` 透传、`ctx.profile()` 与 `ctx.run_bench()`，以及离线 adoption 审计脚本，使 Agent 能在不引入第二套 Host 台账的前提下自行消费这些视图。
- 减少的负担：减少父模型在解法比较、评测成本判断、运行期热点定位与离线审计上的重复计算与上下文义务。
- 适用条件、合理不使用条件与推翻条件：适用于存在多轮有效官方解法记录的 run；无有效解法或单解法时视图自然退化；若某字段为 None/`truncated` 即合理不使用（不填充、不扩写）。
- 范围及非目标：仅本次授权的 Slice 5a → 5b → 5c；**不引入**第二套 Host 台账、`workflow memo`、硬触发器、solver 提示；不改变 kernel 禁止词边界与既有 compact dossier 投影规则。

## 设计与成本

- 选择与取舍：在既有 `pi_algorithm.py` / `eval_state.py` / `harness_ctx.py` / `experiment_ledger.ts` / `host_pi_compact_dossier.ts` 上做兼容扩展；快照字段显式投影，遵守 `tools/check_core_boundaries.mjs` 边界与 `host_pi_compact_dossier.ts` 投影规则。
- 生命周期：状态快照生成 → `harness_ctx` 读取/查询/比较/抽取/组合 → Agent 在策略回顾中使用 → 离线审计脚本汇总。
- 首次获益路径：Agent 通过 `ctx` 原语或状态快照主动读取视图，不需要新的强制门禁或常驻提示。
- 新增与移除：新增快照字段（`solutions`/`edit_mix`/`radar_frontier`/`pareto_anchors`）、`harness_ctx` 原语、`ctx.profile()`/`ctx.run_bench()`、`tools/audit_frontier_run.py` 与对应单测；未新增常驻提示、门禁或 worker。
- 权限/版本/环境边界：遵守 kernel 禁止词边界（`best_score`/`relative_score`/`candidate_ids` 等不得进入 kernel），Python 3.10+、Windows 兼容；`.archive` 路径受 `denyPaths` 约束。
- 放弃与恢复：字段缺失/超限时返回 None 或 `truncated: true`，不猜测、不填充。

## 运行前实验协议

- 目标证据层级：功能正确 / 接线（本记录仅覆盖这两层）。
- 主要变量与比较器：无；本次为工程实现，非 A/B 实验。
- 运行版本与预测：`7d74068` 工作树快照；预测为既有测试与新增测试全绿、边界检查通过。
- 模型/provider/推理配置、任务和初态：不适用（离线单测与脚本）。
- 独立样本与运行顺序：不适用。
- 总预算与停止规则：不适用。
- 主要指标与判定标准：pytest/Node 测试通过数与边界检查退出码。
- 负例：无有效解法、字段超限截断、缺失 `.archive` 路径、禁用词不得出现。
- 遥测及材料：见下方验证命令与结果。

## 实现与验证

- 改动入口及实际行为：
  - `integrations/frontier_engineering/pi_algorithm.py`：`_structure_snapshot` / `_structure_delta` 四类 `change_kind`；`_solution_lineage`、`_pareto_anchors`、`_edit_mix_summary`、`_radar_frontier`；`_sample_host_load`（`load_1m`/`host_cpus`，Windows 下 load 为 None）；`_extract_public_breakdown`（按 key 上限 32、总量 ~4096 字节、敏感键过滤、超限 `truncated: true`）。
  - `integrations/frontier_engineering/eval_state.py`：`Sample` 透传 `eval_host_load` / `public_breakdown`。
  - `packages/cognitive-harness/src/harness_ctx.py`：`profile()`（cProfile）与 `run_bench()`（超时、多轮 `median`/`spread`、按 case 聚合、自动落账）等原语。
  - `src/kernel/experiment_ledger.ts`、`src/kernel/host_pi_compact_dossier.ts`：台账/紧凑档案的显式投影扩展。
  - `tools/audit_frontier_run.py`：离线 adoption 审计脚本。
- 功能/相关回归检查：
  - `python -m pytest -q tests/test_harness_ctx.py tests/test_frontier_pi_recovery.py tests/test_frontier_pi_infra.py tests/test_audit_frontier_run.py` → **73 passed, 2 skipped in 38.37s**（handoff 指定合并命令）。
  - `node tools/check_core_boundaries.mjs` → **Passed**（68 core files, 2 integrations, 3 single-source artifacts verified）。
  - `node --experimental-transform-types --test --test-concurrency=1 tests/cognitive_evolution.test.ts tests/kernel_unit_settlement.test.ts tests/domain_adapters.test.ts tests/kernel_host_pi_codeact.test.ts` → **56 pass / 0 fail**。
- 真实 run 对照：未执行。
- 机会漏斗与断点：不适用（功能实现阶段）。
- 语义与连续性：不适用。
- 成本与任务结果：不适用（无真实 provider run）。
- 协议偏离：无。

| 证据层级 | 状态 | Provider / environment | 产物及结论边界 |
| --- | --- | --- | --- |
| 功能正确 | 已验证 | local Python 3.10+ / Node（无 provider） | 上述 pytest + Node 测试与边界检查通过；仅证明功能与接线 |
| 全链路可达 | 未验证 | 待真实 run | 快照字段是否在真实 run 中被 Agent 消费尚未验证 |
| 自主采用 | 未验证 | 待真实 run | Agent 主动调用 `ctx.profile`/`run_bench`/视图原语的比例未测 |
| 净收益 | 未验证 | 待真实 run | 未做父子成本/时延/任务结果对照 |

## 交付决定

- 已支持和未支持的声明：支持「Slice 5a/5b/5c 的实现与功能测试通过」；不支持任何真实 run 采用或净收益声明。
- 决定与依据：保留当前实现；真实 run 验收需在后续有授权预算时执行。
- 累积结论：确认功能与接线正确；采用与收益仍未知。
- 剩余验证与下一可证伪检查：在真实 provider run 中检查 `solutions[]`/`edit_mix`/`radar_frontier` 是否被 Agent 读取并影响决策，以及 `profile`/`run_bench` 的成功调用率与成本。
- 关联 backlog：无新增。
