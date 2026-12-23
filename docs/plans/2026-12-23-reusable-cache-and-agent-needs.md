# Meta-harness 变更记录：派生缓存复用引用与未解决 Agent 需求（Commit 3）

日期：2026-12-23（Asia/Shanghai）。状态：实现完成；本地定向验证通过，真实 run 未验证。
按[开发流程](../development-workflow.md) 与 [变更模板](../templates/meta-harness-change.md) 填写；这是「最小化反馈闭环修复」三笔提交中的第三笔。

## 问题与命题

- **真实失败/机会及材料**：`ctx.cache_summary()` 只返回 namespace、有效条目数和最后更新时间，`Decision State` 看不到条目详情，Agent 不知道哪些派生缓存可复用、是否已过期；`ctx.note_need()` 的需求虽在 `ctx.needs()` 中可见，但 `summarizeExperimentLedger()` 与 `ADAPT` dossier 只展示实验记录，需求没有进入决策上下文，已解决需求也不会退出。
- **窄命题**：在现有实验台账/卡片/dossier 上直接增加（1）缓存复用引用摘要，按当前工作上下文优先匹配并带过期判断、元数据可见但不泄露值；（2）Agent 请求摘要，只保留未解决且与当前迭代相关的最近需求，并让 `note_need` 生成稳定 id、`log_experiment(resolved_need=...)` 标记已解决。
- **减少的负担**：Agent 不必逐个 `cache_get` 猜内容或重新计算，也不必在长上下文里翻找自己之前提出的需求；已解决请求自动离开活动列表。
- **适用条件、合理不使用条件与推翻条件**：适用于使用派生缓存和 `note_need` 的运行；没有缓存或无未解决需求时不产生新行。若缓存引用带来误导复用、需求摘要挤占上下文或 Agent 仍无法判断，需回退/调整。真实运行采用率与净收益未验证。
- **范围及非目标**：只做 Commit 3。不改缓存存储 API、不修改缓存值语义、不新增模型调用或管理层；不把缓存条目自动注入为事实。

## 设计与成本

- **选择与取舍**：`experiment_ledger.ts` 直接读取 `.harness_cache/<ns>/*.json` 的元数据（`updated_at/updated_epoch/ttl_s/provenance/scope/meta`），复用与 Python `harness_ctx.py` 相同的过期判断（`now - updated_epoch > ttl_s`；无 TTL 或负 TTL 视为不过期）；`summarizeDerivedCache()` 输出 `namespaces`、有效 `total_entries`、`expired_entries`、`last_updated_at`，供 `decision_facts.cache_state` 使用。卡片只显示 `ns/key + source/exp/version` 元数据，按当前 target/branch/ledger/receipt 上下文优先选 3 条，其余保留最近条目；无值时按原行为不显示。
- **Agent 需求**：`note_need` 增加 `id`（`need-<iter>-<n>`）；`log_experiment` 新增可选 `resolved_need` 写入 `resolved_need` 字段；Python `needs()`、`_derive_task_demands()` 与 TS `activeAgentRequests()` 都过滤 `resolved: true` 或被实验 `resolved_need/resolves_need/need_ref` 引用的需求，TS 只保留与当前迭代相关（`iteration >= current-1`）的最近 2 条。`summarizeExperimentLedger()` 输出 `agent_requests`；`host_pi_compact_dossier.ts` 的 engineering/strategy 两处 inclusion guard 允许仅含 `agent_requests` 的台账进入 dossier。
- **生命周期**：`note_need` 写台账 → `log_experiment(resolved_need=id)` 标记解决 → `summarizeExperimentLedger` 产出 `agent_requests` → ADAPT dossier 与 `Experiment State` 卡片消费；无人调用时仅保留旧行为。缓存目录每次卡片/dossier 构造时重读，父分支切换或重启后从磁盘恢复引用。
- **新增与移除**：新增 1 个变更记录、缓存摘要/选择 helper、需求摘要逻辑与定向测试；无新增常驻工具、无新增模型调用或回合。缓存目录扫描有读盘成本，但仅在既有卡片/dossier 构造时执行。
- **权限/版本/环境边界**：无新权限、环境变量或 schema 版本；缓存目录沿用现有 `HARNESS_CACHE_DIR` 解析；条目值不进入卡片。
- **放弃与恢复**：移除 `agent_requests` 输出与卡片 `reusable:` 行即可恢复旧行为；Python 仍可读写旧台账，`id`/`resolved_need` 为兼容的可选字段。

## 运行前实验协议

- **目标证据层级**：本次完成 **功能正确** 与 **全链路可达（台账/缓存 → 概要 → 卡片与 ADAPT dossier）**；**自主采用** 与 **净收益** 仍需真实运行验证。
- **主要变量与比较器**：Agent 请求与缓存复用引用是否出现在决策上下文，以及已解决需求/过期缓存是否被过滤；真实行为对照基线为 `4ed4ba9`（Commit 2 后），其他因素不变。
- **运行版本与预期**：候选为 `4ed4ba9` 工作树上的本变更；真实运行需在授权预算内另行执行。预期：Agent 在决策上下文中看到可复用缓存和未解决需求；否定结果：Agent 仍重复计算或需求摘要误导决策。
- **模型/provider/推理配置、任务和初始态**：本次未启动真实 provider 运行；仅本地 Node/Python 测试。真实对照的 provider/任务/初始态待授权后固定。
- **独立样本与运行顺序**：本次无真实样本；下一次验证在相同基线快照上配对。
- **总预算与停止规则**：零新增 provider 调用；本地测试为免费检查。
- **主要指标与判定标准**：定向断言通过；缓存 `namespaces/total_entries/expired_entries/last_updated_at` 出现于 `decision_facts.cache_state` 与 compact dossier；未解决 `agent_requests` 出现在 unified dossier 且 `task_demands` 仍不出现；卡片只列元数据、过期/低优先级条目不出现，切换父分支后显示新分支引用。真实运行观察 Agent 是否复用缓存、是否关闭需求。
- **负例**：无缓存时不显示 `reusable:`；过期条目不显示；已解决或不相关需求不出现在 `agent_requests`；卡内不出现缓存值；缓存元数据缺失时不崩溃。
- **遥测及材料**：`tests/kernel_host_pi_codeact.test.ts`（新卡片/摘要/父分支重读测试与 unified dossier 扩展）、`tests/clbench_domain_policy.test.ts`（`cache_state.expired_entries`）、`tests/test_harness_ctx.py`（需求 id 与解决过滤）、`tests/test_frontier_cognitive_pi.py`、`tests/test_frontier_evolution_fixes.py`、`tools/check_core_boundaries.mjs`。

## 实现与验证

- **改动入口及实际行为**：
  - `packages/cognitive-harness/src/kernel/experiment_ledger.ts:129-182,367-406,511-651`：新增 `readDerivedCacheEntries()`、`summarizeDerivedCache()`、`activeAgentRequests()`、缓存优先级选择与卡片行；`renderExperimentStateCard()` 保留 plateau 行并按 `stateFilePath`/`cacheDir` 重读；`summarizeExperimentLedger()` 输出 `agent_requests` 并增强 refuted 引用。
  - `packages/cognitive-harness/src/kernel/host_pi.ts:2031-2112,4469`：统一使用 `summarizeDerivedCache(harnessCacheDir)`，并把 `cacheDir` 传入台账摘要/卡片。
  - `packages/cognitive-harness/src/kernel/host_pi_compact_dossier.ts:647-651,787-791`：仅含 `agent_requests` 的台账也进入 engineering/strategy dossier。
  - `packages/cognitive-harness/src/harness_ctx.py:162-224,271-338,1592-1612`：`note_need` 生成 id；`needs()` 过滤已解决需求；`log_experiment` 支持 `resolved_need`；help 同步。
  - `integrations/frontier_engineering/pi_algorithm.py:1688-1704`：`_derive_task_demands` 过滤已解决需求。
- **功能/相关回归检查**：
  - `node --experimental-transform-types --test --test-concurrency=1 tests/kernel_host_pi_codeact.test.ts tests/clbench_domain_policy.test.ts` → 71/71 PASS（含新增卡片/摘要/父分支重读、unified dossier、过期缓存统计断言）。
  - `python -m pytest tests/test_frontier_cognitive_pi.py tests/test_frontier_evolution_fixes.py tests/test_harness_ctx.py -q` → 25/25 PASS。
  - `node tools/check_core_boundaries.mjs` → PASS（70 core files / 2 integrations / 3 single-source artifacts）。
- **真实 run 对照**：未执行（需授权真实 provider 运行）；本地测试只证明读取、聚合、接线与展示，不证明 Agent 采用或收益。
- **机会漏损与断点**：机会来自缓存摘要只给数量、需求不进 ADAPT dossier；本次补齐展示与过滤，但真实运行中 Agent 是否据此复用缓存、是否在需求解决后仍重复提出，仍待观察。
- **语义与连续性**：不新增语义判断；缓存过期与需求解决是确定性事实过滤，不改变工具成功/失败或生命周期判定。
- **成本与任务结果**：零新增模型/工具调用或管理回合；每次卡片/dossier 构造增加一次缓存目录读取，行数上限固定（缓存引用 3 条、需求 2 条、卡片总长 850）；未做真实任务结果对照。
- **协议偏离**：无。

| 证据层级 | 状态 | Provider / environment | 产物及结论边界 |
| --- | --- | --- | --- |
| 功能正确 | 定向通过 | 本地 Node 25.5.0 + `--experimental-transform-types`、Python pytest | 缓存摘要/选择/过期过滤、需求 id/解决过滤、dossier 接线断言通过；不代表真实 provider 采用 |
| 全链路可达 | 本地链路验证通过，真实运行未验证 | 本地 host / 测试事件流 | 台账与 `.harness_cache` → `summarizeDerivedCache`/`summarizeExperimentLedger` → 卡片与 unified dossier 已接通；未在新真实运行验证 |
| 自主采用 | 未验证 | — | 需真实运行观察 Agent 是否读取 `reusable:`/`agent_requests` 并改变行为 |
| 净收益 | 未验证 | — | 需在授权预算内对 `4ed4ba9` 与候选做配对运行，关注缓存复用与重复需求率 |

## 交付决定

- **已支持和未支持的声明**：支持「派生缓存元数据与未解决 Agent 需求按既有入口进入决策上下文，过期缓存/已解决需求被过滤，卡片和 dossier 长度受控」在本地测试与事件链路中成立；不支持「已减少真实重复计算、已提升任务得分或已被真实 Agent 采用」——真实运行未做。
- **决定与依据**：保留该变更作为 Commit 3 候选；功能与接线证据充分，符合最小改动、零新语义门禁原则。下一笔为 Commit 4（如用户授权）。
- **累积结论**：缓存复用引用和未解决需求已成为对 Agent 可见的确定性事实，但真实价值取决于 Agent 是否据此行动。
- **剩余验证与下一可证伪检查**：在下一轮真实运行中检查卡片/dossier 是否出现 `reusable:` 与 `agent_requests`，Agent 是否调用已有缓存而非重算，已解决需求是否停止出现在摘要；若仍不可见或无行为变化，定位为可读性/信任问题。
- **关联 backlog**：无 backlog 状态变更。
