# Meta-harness 变更记录：Slice 3 — 基于台账的 Plateau 逃逸协议与 ADAPT 适应度对齐冷却

日期：2026-12-21（Asia/Shanghai）。状态：实现（功能验证通过；真实 run 未验证）。
按 [开发流程](../development-workflow.md) 使用；本记录对应三切片路线图中的最后一片 Slice 3（依赖已验证的 Slice 1 与 Slice 2）。

## 问题与命题

- 真实失败/机会及材料（基于 `opt6`/`opt7` 实跑复盘与 `HEAD` 代码审阅）：
  1. **ADAPT 无分数增益仍高频打断 TASK**：Frontier 原配置 `noProgressCooldown: 1` 且 `invalid`/`duplicate` 不受冷却约束，导致 `opt6` 6 次评测触发 7 次 review（393 次模型调用）、`opt7` 1 个候选触发 3 次连续 `incomplete` review，严重挤压求解主循环预算。
  2. **`keep_draft` 平台期可无限锁死**：若 ADAPT 在停滞分支上下发 `keep_draft`，即使已达 `plateau_switch_after`，该分支仍会无限期保留草稿而无法逃逸。
  3. **缺少基于台账的显式 Plateau 决策协议**：进入平台期后，TASK 与 ADAPT 缺少统一的“保留 `best` → 读取台账/分支 → 换结构路线 / 修精确 bug / 有证据停手”短决策协议。
- 窄命题：在核心引入基于真实官方改进的 ADAPT 冷却退避（`noGainBackoffAfter` + 连续 `incomplete` 惩罚，官方改进立即清零）、在 Frontier 引入有界 `keep_draft` 逃逸（`max_keep_draft_without_improvement=3`），并在 `[Experiment State]` 热卡及 ADAPT 提示中绑定台账驱动的 plateau 协议，则无收益 review 空转与 `keep_draft` 永久锁死被阻断，同时保留多轮合理重写与既有策略兼容。
- 减少的负担：降低无效 review 对模型调用与上下文的消耗；消除停滞时反复提交微调/叠 guard 的死循环。
- 适用条件、合理不使用条件与推翻条件：适用 —— 配置了 `noGainBackoffAfter > 0`（core 默认 0 保持兼容）及 Frontier `max_keep_draft_without_improvement=3`。合理不使用 —— 每次取得官方 `improved=true` 立即清零退避计数；`milestone` 周期审阅不受 `noGainBackoffAfter` 抑制；`keep_draft` 前 3 次无进展仍保留草稿。推翻条件 —— 若真实 run 中退避机制导致严重可修复故障长时间得不到 `preflight`/`sensor` 介入，或 `keep_draft` 在正常 4 轮大重构途中被过早释放。
- 范围及非目标：修改 `host_pi.ts`、`host_pi_compact_dossier.ts`、`experiment_ledger.ts`、`eval_state.py`、`pi_algorithm.py`、`pi_extension.ts`、`pi_adapt_prompt_strategy.md`、`pi_adapt_prompt_engineering.md` 及测试。不启动付费真实 provider run，不改 `check_core_boundaries.mjs` 约束。

## 设计与成本

- 选择与取舍：
  - **ADAPT 冷却退避**：复用现有 `lastAdaptReviewBoundary` 与 `on_events` 调度分支，新增 `reviewsSinceLastImprovement` 与 `consecutiveIncompleteReviews`；仅当 `noGainBackoffAfter > 0` 且达到阈值时才启用冷却并抑制 `invalid`/`duplicate`/`no_progress`（保留 `improved`/`milestone`），连续 `>=2` 次 `incomplete` 额外 `+1` 单元冷却。
  - **有界 `keep_draft` 逃逸**：在 `FrontierEvalTracker` 新增 `keep_draft_no_improve_streak` 与 `max_keep_draft_without_improvement`（默认 3）；仅在 `plateau_active=true` 且连续无进展达到上限时释放回 `_plateau_parent` 并标记 `plateau_keep_draft_released=true`，否则完全保持原 `keep_draft` 行为。
  - **Plateau 决策卡**：复用 Slice 2 的 `renderExperimentStateCard`，在 `plateau_active=true` 时追加 1 行基于 `tried_levers` 与 `suppressed_by` 的决策协议（上限放宽至 820 chars），并同步更新策略/工程 ADAPT 提示。
- 生命周期：官方无改进 + 完成 review → `reviewsSinceLastImprovement++`（`incomplete` 额外递增 `consecutiveIncompleteReviews`）→ 触发 `no_official_gain_backoff` / `incomplete_review_backoff` 并落盘 `orchestration-decisions.jsonl` → 一旦官方 `improved=true` 立即归零。`keep_draft` 连续无改进达到阈值 → 释放到 `_plateau_parent` → 归零。
- 首次获益路径：连续 2 次 review 未带来官方改进时立即拉长冷却，把预算交还 TASK；`keep_draft` 连续 3 次停滞且处于 plateau 时自动释放切换。
- 新增与移除：新增 `noGainBackoffAfter`/`noGainCooldownUnits`、`max_keep_draft_without_improvement`、对应状态遥测与 1 行 `PLATEAU(...)` 提示；无新工具、worker 或门禁。
- 权限/版本/环境边界：保留 core 领域无关约束与 `keep_draft` 对正常 1–3 轮重写的支持；同时修复 `_prompt_text` 中的 `"call submit_candidate once"` 大小写以保持既有集成测试兼容。
- 放弃与恢复：将 `noGainBackoffAfter` 或 `max_keep_draft_without_improvement` 设为 `0` 即可完全退回无退避/无限 `keep_draft` 行为。

## 运行前实验协议

- 目标证据层级：功能正确（单元测试 + 核心边界检查）。全链路可达、自主采用与净收益待真实运行验证。
- 主要变量与比较器：新增 ADAPT 退避/清零/incomplete 惩罚单测、`PLATEAU(...)` 决策卡单测、`keep_draft` 逃逸与清零单测，并回归既有 Node/pytest 套件与 `check_core_boundaries.mjs`。
- 运行版本与预测：工作树 `layered_harness_gap_analysis`（基于 `fcfef53` + 已完成 Slice 1 & 2）。预测：全部相关测试 0 失败、`check_core_boundaries.mjs` 0 违规。
- 模型/provider/推理配置、任务和初态：本轮无付费真实 provider 调用。
- 独立样本与运行顺序：不适用（无真实 run 样本）。
- 总预算与停止规则：仅本地确定性测试，零付费调用。
- 主要指标与判定标准：指定 Node/pytest 套件 0 失败；`check_core_boundaries.mjs` 0 违规。
- 负例：未配置 `noGainBackoffAfter` 时行为不变；`improved=true` 立即清零退避与 `keep_draft` 连败；`plateau_active=false` 时不输出 `PLATEAU(` 且不释放 `keep_draft`；`milestone` 不受退避抑制。
- 遥测及材料：`orchestration-decisions.jsonl`（`adapt_throttled` / `throttle_reason` / `effective_cooldown`）、`sync-<seq>.json`、`cadence_and_budget`、`.frontier_state.json`（`keep_draft_no_improve_streak` / `plateau_keep_draft_released`）、`[Experiment State]` 卡片。

## 实现与验证

- 改动入口及实际行为：
  - `packages/cognitive-harness/src/kernel/host_pi.ts`：
    - `PiHostOptions.defaultEvolution` 新增可选 `noGainBackoffAfter`（默认 0=禁用）与 `noGainCooldownUnits`（默认 3）；
    - 新增 `reviewsSinceLastImprovement` 与 `consecutiveIncompleteReviews`（单/双 pass 结束递增，官方 `improved=true` 立即归零）；
    - 达到退避阈值时抑制 `invalid`/`duplicate`/`no_progress`（保留 `improved`/`milestone`），连续 `>=2` 次 `incomplete` 额外 `+1` 单元冷却，并在 `orchestration-decisions.jsonl` 写入 `adapt_throttled` / `throttle_reason` / `effective_cooldown`；同步透出到 `cadenceSnapshot` 与 `sync-<seq>.json`；
    - `renderExperimentStateCard` 调用移除硬编码 `maxChars: 700`，允许平台期放宽至 `820` chars。
  - `packages/cognitive-harness/src/kernel/host_pi_compact_dossier.ts`：`cadence_and_budget` 在 `>0` 时透出 `reviews_since_last_improvement` 与 `consecutive_incomplete_reviews`。
  - `packages/cognitive-harness/src/kernel/experiment_ledger.ts`：`plateau_active=true` 时（即使无本地实验或分支）输出 `PLATEAU(streak=..., suppressed_by=..., tried_levers=[...]): ...` 决策协议，上限 `820` chars；未激活时保持 `<=700` chars 且不输出 `PLATEAU(`。
  - `integrations/frontier_engineering/eval_state.py`：新增 `max_keep_draft_without_improvement` 与 `keep_draft_no_improve_streak`（官方改进或其他 parent 归零，`keep_draft`/`latest` 无进展递增）；在 `plateau_active=true` 且达上限时自动释放到 `_plateau_parent` 并标记 `plateau_keep_draft_released=true`（`plan_parent` 同步无副作用预览）。
  - `integrations/frontier_engineering/pi_algorithm.py`：`DEFAULTS` 新增 `max_keep_draft_without_improvement: 3` 并传给 `FrontierEvalTracker`；`_write_state_snapshot` 透出 `keep_draft_no_improve_streak` 与 `plateau_keep_draft_released`；`_prompt_text` 在释放时附带 `plateau_keep_draft_released=true`，并将尾句恢复为精确小写 `"call submit_candidate once"` 以兼容既有集成测试。
  - `integrations/frontier_engineering/pi_extension.ts`：两处 `defaultEvolution` 更新为 `noProgressCooldown: 2, noGainBackoffAfter: 2, noGainCooldownUnits: 3`；`reviewBrief("strategy_l4_l5")` 的 `search_topology` 透出 `keep_draft_no_improve_streak` 与 `plateau_keep_draft_released`。
  - `integrations/frontier_engineering/pi_adapt_prompt_strategy.md` & `pi_adapt_prompt_engineering.md`：记录 `task_experiments`、`plateau_active`/`suppressed_by`/`keep_draft_no_improve_streak` 与退避约束。
  - 测试：`tests/kernel_host_pi_codeact.test.ts` 新增 ADAPT 退避/清零/`incomplete` 惩罚测试与 `PLATEAU(...)` 决策卡测试；`tests/test_frontier_pi_recovery.py` 新增有界 `keep_draft` 逃逸与清零测试并校验 `"call submit_candidate once"`。
- 功能/相关回归检查：
  - `node tools/check_core_boundaries.mjs` → **PASS**（`68 core files, 2 integrations (continual_learning_bench, frontier_engineering), 3 single-source artifacts verified.`）
  - `node --experimental-transform-types --test --test-concurrency=1 tests/kernel_host_pi_codeact.test.ts tests/kernel_unit_settlement.test.ts tests/domain_adapters.test.ts` → **PASS**（修正 `adaptThrottled` 作用域及测试中 `submit_candidate` 回执匹配后，`kernel_host_pi_codeact.test.ts` **29/29 PASS**，连同 `kernel_unit_settlement` 4/4 与 `domain_adapters` 15/15 合计 **48/48 PASS**）。
  - `$env:PYTHONPATH='src'; python -m pytest -q tests/test_harness_ctx.py tests/test_frontier_pi_recovery.py tests/test_frontier_pi_infra.py` → **PASS**（`62 passed, 2 skipped in 36.13s`）。
- 真实 run 对照：未验证（本轮未授权付费真实 provider 运行）。
- 机会漏斗与断点：Slice 3 将 Slice 1 的事实保真与 Slice 2 的台账/分支闭环绑定为 ADAPT 冷却与 plateau 逃逸机制。
- 语义与连续性：官方改进立即清零退避与 `keep_draft` 连败；`incomplete` 连续失败拉长冷却并避免伪进化；`plateau_active=true` 下决策协议直达 TASK 与 ADAPT。
- 成本与任务结果：不适用（本地确定性测试）。
- 协议偏离：修复一次 `adaptThrottled` 块作用域引用错误与测试中 `maxChars` / `action_id` 匹配，均无生产契约偏离。

| 证据层级 | 状态 | Provider / environment | 产物及结论边界 |
| --- | --- | --- | --- |
| 功能正确 | 已验证 | 本地 Node v25.5.0（`--experimental-transform-types`）+ Python 3.12.7 / pytest 7.4.4 | `check_core_boundaries.mjs` PASS；Node 48/48 PASS；pytest 62 passed, 2 skipped, 0 failed。仅证明局部功能与契约正确 |
| 全链路可达 | 未验证 | — | 需真实 Pi runner + Frontier 评估链路端到端验证 |
| 自主采用 | 未验证 | — | 需真实 provider 普通运行验证 |
| 净收益 | 未验证 | — | 需配对真实 provider 运行对照（重点观察 review 占比、锁死率、分支续接率与分数走势） |

## 交付决定

- 已支持和未支持的声明：已支持“适应度对齐的 ADAPT 冷却与 `incomplete` 惩罚”“有界 `keep_draft` 平台期释放”“台账驱动的 `PLATEAU(...)` 热卡与双轨 ADAPT 提示”；不支持任何真实 run 提分、自主采用或长期运行收益声明。
- 决定与依据：三切片（Slice 1 P0 止血 + Slice 2 CodeAct 台账/分支/瘦身 + Slice 3 Plateau 逃逸/ADAPT 退避）本地实现与功能验证已全部完成，具备进入受控真实 run 对照实验的条件。
- 累积结论：确认无需引入新工具/worker/重型表单即可在严格保持 `check_core_boundaries.mjs` 0 违规的前提下补齐时间盒、`incomplete` 保真、CodeAct 实验台账、可续分支、有界 `keep_draft` 与 ADAPT 退避；真实模型行为与净收益仍待实跑检验。
- 剩余验证与下一可证伪检查：在用户授权预算下运行配对 Frontier 真实对照（同一任务/模型/预算，基线 `fcfef53` vs 当前三切片），重点核查（1）无超时本地脚本是否被 120s/300s 拦截，（2）`work/experiment_ledger.jsonl` 与 `./work/` 分支的实际使用，（3）`reviews_since_last_improvement` 退避后 review 调用数与 `incomplete` 占比是否下降，（4）最终得分与墙钟时间变化。
- 关联 backlog：无新增；与 `docs/deferred-research-todos.md` D 项衔接，待真实 Frontier 对照验收。
