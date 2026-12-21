# Meta-harness 变更记录：Slice 4 — 对齐 `35d0189` 与环境/内容/连续恢复改进

日期：2026-12-21（Asia/Shanghai）。状态：实现（功能验证通过；真实 run 未验证）。
按 [开发流程](../development-workflow.md) 使用；本记录以 `35d0189`（Slices 1–3）为唯一基线，只移植符合“环境/内容/连续恢复”边界的改进，不引入重复台账、提示增容或越界 solver 策略提示。

## 问题与命题

- 真实失败/机会及材料（对比 `origin/layered_harness_gap_analysis` `35d0189` 与另一份未提交改动的分析结论）：
  1. **基线/root 重复豁免过宽**：`integrations/frontier_engineering/eval_state.py` 中 `note_submission` 无条件豁免 `root_sha` / `initial_hash` 的 duplicate 检查，且 `record_evaluation` 用 `is_root = is_initial or sha256 == self._root_hash()` 判定，导致后续再提交未改动基线时可绕过 duplicate 拦截，甚至在重评时把 `best_score` 重置回 `1.0`。
  2. **不完整 review 跨轮失忆**：Slice 1 已保留 `decision="incomplete"` 语义，但被截断 review 已读过的 `evidence_refs`、已记录的 `partial_findings` 与 `committed_mutations` 仍未传递给下一轮 ADAPT dossier。
  3. **Dossier 截断黑箱与关键恢复块易丢失**：`host_pi_compact_dossier.ts` 裁剪 `task_anchor`、`latest_receipt.diagnostic`、`last_review.note` 或整段删除 top-level section 时缺少截断标记/恢复指引/`omitted_sections`，且裁剪顺序未保护 `review_continuation` 与 `task_experiments`。
  4. **缺少客观结构与健康摘要**：`.frontier_state.json`、`harness_ctx.py` 与 compact dossier 缺少纯事实的 `artifact_digest`（AST 签名/imports/常量/行数/字节/sha12）、`workspace_inventory`、`run_health` 计数与 `official_eval_budget`。
- 窄命题：在保留 `35d0189` 全部既有契约（shell 超时、`incomplete` 保真、权威 plateau/no_submission、单一 CodeAct `harness_ctx.py` 台账、瘦身 prompt、ADAPT 退避、有界 `keep_draft`）的前提下，合入上述四项纯事实/连续恢复改进，则基线重交漏洞关闭、不完整 review 可跨轮续接、dossier 截断可追踪可恢复，且不增加常驻纯文本 prompt 压力或重复台账。
- 减少的负担：避免 ADAPT 重复读取已查过的文件/证据；避免静默截断导致的误判；无需模型通读全文即可通过 `artifact_digest` 掌握结构骨架。
- 适用条件、合理不使用条件与推翻条件：适用 —— 所有经 `host_pi` / Frontier Pi 执行的运行。合理不使用 —— 干净完成 review 时清空 `review-continuation.json` 且不向 `EvolutionSessionResult` 附加空 `evidence_refs`/`partial_findings`；不出现截断时不输出 `*_recovery`/`note_truncated`/`omitted_sections`。推翻条件 —— 若 `review_continuation` / `artifact_digest` 挤爆 6000 字符 dossier 预算或真实 run 中导致重复旧假设无法清除。
- 范围及非目标：仅修改 `eval_state.py`、`evolution_session.ts`、`host_pi.ts`、`host_pi_compact_dossier.ts`、`pi_algorithm.py`、`harness_ctx.py`、`pi_extension.ts` 及对应单测。**明确不引入**：Host 侧第二套账本工具（`record_experiment` / `read_experiments`）、`diminishing_returns` 新增审阅触发、prompt 增容、`workflow_abi.d.ts` 扩展、任何 solver 架构/算法提示。

## 设计与成本

- 选择与取舍：
  - **基线/root 豁免收敛**：仅在 `self.evaluated_candidates == 0` 时豁免 `note_submission` 的 duplicate 检查，并将 `record_evaluation` 的 `is_root` 收敛为 `is_initial`。
  - **不完整 review 续接**：在 `evolution_session.ts` 顺带记录已成功的只读工具引用（最多 8）与 `review_finding` / 末条文本摘要（最多 4），仅非空时挂载到返回值以兼容既有 `assert.deepEqual` 断言；`host_pi.ts` 仅在 `incomplete` 时落盘 `review-continuation.json`，干净完成即删除。
  - **截断透明与保护**：保持 `task_anchor` 300 chars、`note` 160 chars、`diagnostic` 400 chars（裁剪态 120 chars）的原有瘦身预算，仅在真的发生裁剪/省略时附加 `task_anchor_recovery` / `diagnostic_recovery` / `note_truncated` / `omitted_sections`（且绝不突破 `<= limit` 不变量）；第 5 步裁剪保护 `workflow_use`、`review_continuation`、`task_experiments`。
  - **结构与健康事实**：纯 stdlib `ast` 提取 `artifact_digest`，与 `workspace_inventory`、`run_health`、`official_eval_budget` 写入 `.frontier_state.json`（CodeAct 可通过 `ctx.artifact_digest()` / `ctx.run_health()` 读取），不塞进纯文本 `user prompt`。
- 生命周期：ADAPT 执行期间收集 `evidence_refs`/`partial_findings` → 若 `incomplete` 写入 `review-continuation.json` → 下一轮 compact dossier 注入 → 干净完成后清除。`artifact_digest`/`workspace_inventory`/`run_health`/`official_eval_budget` 每轮随 `.frontier_state.json` 刷新。
- 首次获益路径：首次出现 `incomplete` review 后下一轮 ADAPT 立即看到 `review_continuation`；首次再提交未改动基线立即被 `duplicate_submission` 拦截。
- 新增与移除：新增 `review-continuation.json`（仅 `incomplete` 时存在）、`artifact_digest`/`workspace_inventory`/`run_health`/`official_eval_budget`、`diagnostic_recovery`/`task_anchor_recovery`/`note_truncated`/`omitted_sections`；无新工具 schema、无新 worker、无新审阅触发、无 prompt 增容。
- 权限/版本/环境边界：保留 `check_core_boundaries.mjs` 全部领域无关约束，保留 `<= 6000` 字符策略 dossier 上限。
- 放弃与恢复：均为向后兼容增量，可按单独文件回退到 `35d0189`。

## 运行前实验协议

- 目标证据层级：功能正确（单元测试 + 核心边界检查）。全链路可达、自主采用与净收益待真实运行验证。
- 主要变量与比较器：在 `35d0189` 上验证新增单测并回归既有 Node（含 `cognitive_evolution.test.ts`）与 pytest 套件及 `check_core_boundaries.mjs`。
- 运行版本与预测：工作树 `layered_harness_gap_analysis`（基于 `35d0189`）。预测：全部测试 0 失败、`check_core_boundaries.mjs` 0 违规、策略 dossier 仍 `<= 6000` chars。
- 模型/provider/推理配置、任务和初态：本轮无付费真实 provider 调用。
- 独立样本与运行顺序：不适用（无真实 run 样本）。
- 总预算与停止规则：仅本地确定性测试，零付费调用。
- 主要指标与判定标准：指定 Node 与 pytest 套件 0 失败；`check_core_boundaries.mjs` 0 违规。
- 负例：干净完成的 `runEvolutionSession` 返回对象不含空 `evidence_refs`/`partial_findings`；干净完成后 `review-continuation.json` 被删除；未发生截断时不输出 `*_recovery` / `note_truncated` / `omitted_sections`；有 `retest_reason` 的基线重评不重置更高的 `best_score`。
- 遥测及材料：`review-continuation.json`、`.frontier_state.json`、`compact_dual_track` dossier、`history.jsonl` / `result.json`。

## 实现与验证

- 改动入口及实际行为：
  - `integrations/frontier_engineering/eval_state.py`：
    - `note_submission` 将 baseline/root duplicate 豁免严格收紧为 `self.attempted_iterations == 0 and not self.artifact_scores`（避免因 `evaluated_candidates` 仅在跳过分支递增而导致豁免永久生效）；
    - `record_evaluation` 将 `is_root` 收敛为 `is_initial`，`duplicate_of` 豁免同步收敛为 `is_initial`，确保后续带 `retest_reason` 重评基线时也不会把更高的 `best_score` 重置回 `1.0`。
  - `packages/cognitive-harness/src/evolution_session.ts`：
    - 新增可选返回字段 `evidence_refs`（最多 8 条，去重，记录 `read_workspace_file`/`read_component`/`read_process_evidence`/`list_workspace_files`/`search_components` 成功调用）与 `partial_findings`（最多 4 条，记录 `review_finding` 与 `incomplete` 末条助手文本摘要），**仅非空时挂载**，保持既有 `assert.deepEqual` 兼容。
  - `packages/cognitive-harness/src/kernel/host_pi.ts`：
    - 新增 `review-continuation.json` 读写/清理；单/双 pass `incomplete` 时持久化 `incomplete_tracks`/`committed_mutations`/`changed_components`/`evidence_refs`/`partial_findings`，干净完成后自动删除；并向 `buildCompactDossier` 透传 `reviewContinuation`。
  - `packages/cognitive-harness/src/kernel/host_pi_compact_dossier.ts`：
    - 保持原有瘦身预算，在截断时附加 `task_anchor_recovery`、`diagnostic_recovery`、`last_review.note_truncated`；
    - 接入 `review_continuation`、`run_health`、`official_eval_budget` 与工程轨 `artifact_digest`；
    - 第 5 步裁剪保护 `workflow_use`、`review_continuation`、`task_experiments`，并在仍满足 `<= limit` 时输出 `omitted_sections`。
  - `integrations/frontier_engineering/pi_algorithm.py`：新增纯 stdlib `ast` 的 `_artifact_digest`、`_workspace_inventory`、`_run_health_summary`，与 `official_eval_budget` 一并写入 `.frontier_state.json`（不向纯文本 `user prompt` 增容）。
  - `packages/cognitive-harness/src/harness_ctx.py`：新增 `artifact_digest(path=None)`（兼容 Python 3.10+）与 `run_health()`，并更新 `help()`。
  - `integrations/frontier_engineering/pi_extension.ts`：`reviewBrief` 双轨透传 `run_health` / `official_eval_budget`，工程轨额外透传紧凑 `artifact_digest`。
  - 测试：`tests/test_frontier_pi_recovery.py`、`tests/test_harness_ctx.py`、`tests/kernel_host_pi_codeact.test.ts` 新增对应正负例与边界测试。
- 功能/相关回归检查：
  - `node tools/check_core_boundaries.mjs` → **PASS**（`68 core files, 2 integrations (continual_learning_bench, frontier_engineering), 3 single-source artifacts verified.`）
  - Node 测试：合计 **56/56 PASS**（`cognitive_evolution.test.ts` 6/6、`kernel_unit_settlement.test.ts` 4/4、`domain_adapters.test.ts` 15/15、`kernel_host_pi_codeact.test.ts` 31/31；后者已验证 `review-continuation.json` 闭环、`task_anchor_recovery`/`diagnostic_recovery`/`note_truncated`/`omitted_sections` 与保护块、以及既有 `<= 6000` 字符策略 dossier 门禁）。
  - `$env:PYTHONPATH='src'; python -m pytest -q tests/test_harness_ctx.py tests/test_frontier_pi_recovery.py tests/test_frontier_pi_infra.py` → **PASS**（`64 passed, 2 skipped in 36.62s`；含基线 duplicate/`is_root` 回归修复与 `.frontier_state.json` 新字段校验）。
- 真实 run 对照：未验证（本轮未授权付费真实 provider 运行）。
- 机会漏斗与断点：未引入新审阅触发或重复台账；仅补齐事实可见性与不完整 review 续接。
- 语义与连续性：`review-continuation.json` 仅在 `incomplete` 时存在并在干净完成后清除；`omitted_sections` 与 `*_recovery` 仅在发生截断时出现。
- 成本与任务结果：不适用（本地确定性测试）。
- 协议偏离：在编写 `test_baseline_root_duplicate_and_is_root_fix` 时发现 `eval_state.py` 的 `evaluated_candidates` 仅在跳过分支递增，故将 `note_submission` 的基线豁免条件由原计划的 `evaluated_candidates == 0` 修正为 `attempted_iterations == 0 and not self.artifact_scores`（更精确地表达“仅首次基线评估豁免”），并同步将 `record_evaluation` 中 `duplicate_of` 豁免收敛为 `is_initial`。

| 证据层级 | 状态 | Provider / environment | 产物及结论边界 |
| --- | --- | --- | --- |
| 功能正确 | 已验证 | 本地 Node v25.5.0（`--experimental-transform-types`）+ Python 3.12.7 / pytest 7.4.4 | `check_core_boundaries.mjs` PASS；Node 56/56 PASS；pytest 64 passed, 2 skipped, 0 failed。仅证明局部功能与契约正确 |
| 全链路可达 | 未验证 | — | 需真实 Pi runner 端到端验证 |
| 自主采用 | 未验证 | — | 需真实 provider 普通运行验证 |
| 净收益 | 未验证 | — | 需配对真实 provider 运行对照 |

## 交付决定

- 已支持和未支持的声明：已支持“基线/root duplicate 与 `is_root` 豁免收紧”“不完整 review 的 `review-continuation.json` 续接与清理”“dossier 截断恢复指针/`note_truncated`/`omitted_sections`/保护块”“纯事实 `artifact_digest`/`workspace_inventory`/`run_health`/`official_eval_budget` 暴露”；未引入重复 Host 台账、新审阅触发、prompt 增容、`workflow_abi.d.ts` 扩展或 solver 策略提示；不支持任何真实 run 提分或净收益声明。
- 决定与依据：本地已基于 `35d0189` 完成对齐并通过全部本地功能/边界验证，待用户确认后提交/推送并开展配对真实 run 对照。
- 累积结论：确认两套方案中真正互补的“环境/内容/连续恢复”能力可在不增加常驻 prompt 压力或重复台账的前提下干净并入 `35d0189`；同时实测抓出了 `eval_state.py` 中 `evaluated_candidates` 未在普通评估路径递增的细节。
- 剩余验证与下一可证伪检查：在授权预算下运行配对 Frontier 真实对照（`fcfef53` vs `35d0189`+Slice 4），重点观察 shell 超时拦截率、`incomplete` 续接有效性、CodeAct 台账采用率与真实得分/成本变化。
- 关联 backlog：无新增；与 `docs/deferred-research-todos.md` D 项直接衔接。
