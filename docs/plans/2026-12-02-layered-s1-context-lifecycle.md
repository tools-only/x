# Meta-harness 变更记录：Layered S1 语义压缩和跨关状态生命周期

日期：2026-12-02（Asia/Shanghai）。状态：S1 实现，免费功能验证部分通过；全链路和收益待验证。基线 `89ad04099e984cc5b2873876638441d8a1327e1e`（独立 worktree）。

## 问题与命题

- 真实失败/机会及材料：`docs/reports/2026-11-29-layered-a0-fold-cycle.md` 的真实 az/qwen3.8-27b 运行记录两次 `evict`，分别移除约 26k/47k 估计 token；折叠前序观察后的 provider 输入未保留完整先前内容。该运行无对照，未证明认知丢失或收益。当前 `demo/arc_layered_extension.ts` 每轮投影做 evict/fold、确定性 compact 并取消 Pi 原生压缩；`demo/pi_reported_token_budget.ts` 在父 checkpoint 下拒绝原生压缩。Pi 0.87.0 `session_compact` 成功事件含 `compactionEntry.usage`，`session_compact_failed` 不含 usage；默认摘要生成有独立重试，成功记录不含失败尝试的成本（`node_modules/@earendil-works/pi-coding-agent/dist/core/compaction/compaction.js`）。
- 窄命题：在带共享预算的 Layered 运行中，正常 provider 输入保留追加历史直到压缩边界；压缩调用由同模型预算预约并结算，Pi 原生 hook 保存语义摘要和最近消息；跨关时 Python 默认历史只指向本关而全局轨迹仍可显式读取。该设计使历史反证有机会进入下一轮模型输入并减少旧关变量误用，但效果待真实运行验证。
- 减少的负担：避免每轮中段改写历史和 KV 缓存前缀；避免新关脚本无意引用旧关临时变量/轨迹；失败时不让不明成本悄悄越过预算。
- 适用、合理不使用及推翻：默认仅 Qwen harness profile 的 S1 semantic 模式；legacy 可回退。短会话或预算不足时不应压缩。若实际 provider 输入遗漏已证伪假设、历史消息正常轮仍变动、共享账本漏记摘要调用，或跨关文件被清空，则功能/连续性命题被推翻。没有独立相近预算真实对照，不能声明净收益。
- 范围及非目标：不改 S0 默认摩擦、S2 prompt 体系、S3 world-model API，不运行付费 provider，不修改游戏源码或 `arc_action`。

## 设计与成本

- 选择与取舍：Pi 内置压缩处理会话 cut/rebuild，但其摘要调用不经过 Agent `message_end` 或最终 provider admission；默认重试使成功事件中的 usage 不等于全部请求。共享预算下在 `session_before_compact` 使用现有 `budgetedChildResult` 做一次同模型摘要请求，然后返回 Pi `compaction` result 让 Pi 原生持久化/重启；不额外开无计费重试。保留 legacy 投影可做对照，极端窗口兜底不得覆盖工作事实。若预算无足额安全预约，放弃语义压缩并保留已有历史；达到硬窗口时停止而不谎称可继续。
- 生命周期：context hook 稳定投影 → Pi 到阈值触发 `session_before_compact` → budgeted same-model request → 成功把摘要/工作文件锚点交回 Pi → Pi 持久化 `session_compact` → 下一实际请求核对输入。失败/取消在共享账本写 `unmeasured_usage` 并 fail-closed；预算拒绝在 provider 之前回执。工作文件由 runtime 只读索引/截断引用，不新建真值源；后续 Agent 根据当前状态选择行动，压缩信息过时或与观测冲突则以观测为准。
- 首次获益路径：父 Agent 不需主动做管理决策；增加一次边界摘要调用（必须计入父+child 成本），减少正常轮重写历史。Python 跨关无需模型决策，`all_history`/`all_transitions` 用于显式跨关回顾。
- 新增与移除：S1 semantic 模式和短恢复锚点；关闭该模式中的中段 fold/evict 与确定性 compact；不新增必填字段、审查者或行动门禁。保留用户既有 memo/组件机制。
- 权限/版本/环境：Pi 必须为本 checkout 钉住的 0.87.0；同模型调用共享 `provider-token-budget.jsonl`；预算不足、未知成本或 provider 错误不能默认成功。保证 frame/current observation 和工作文件不凭空删减。
- 放弃与恢复：`ARC_LAYERED_COMPACTION_MODE=legacy` 恢复旧路径；未计量或不完整摘要保留原会话，标记失败并停止计量评估。环境历史不能回退；单关 Python 临时变量重置不影响 `work/` 与全局只读轨迹。

## 运行前实验协议

- 目标证据：免费针对性功能和若可行的 mock bridge/Pi 接线；真实 provider 自主使用与净收益未授权。
- 主要变量：同一固定基线的 legacy vs semantic；跨关轨迹视图和摘要链路按独立负例检查。与 S0/S2/S3 的累计效应必须等后续集成比较。
- Provider/环境与样本：功能测试使用 test doubles / mock；真实评估候选 az/qwen3.8-27b 和真实 ARC，具体持出游戏、初态、重复数、推理配置及顺序在用户授权预算时冻结。
- 预算、停止及指标：免费阶段不产生 provider 费用；模型运行须在启动前固定动作、时间、父+child tokens 上限与失败/length/cancel 计入规则。指标为通关/动作/总输入输出及缓存命中、管理轮与耗时、压缩前后反证和下一动作一致性；质量下降或遗漏用量反证优化。
- 负例：预算不足、缺失 usage、模型错误/取消、过长一次调用、无可压缩历史、level change 后旧变量消失而 `work/` 保留、`all_history` 跨关可读、临时变量无关对象不会被误删。
- 遥测：现有共享账本、`usage.jsonl`、`layered.jsonl` 与 Pi session compaction entry；原生摘要失败的实际耗费若 provider 不返回用量标未知，绝不当零。

## 实现与验证

- 改动入口及实际行为：`demo/arc_layered_extension.ts` 的 `semantic` opt-in 在普通 context 轮保留原消息；压缩时用 `budgetedChildResult` 预约/结算同模型单次摘要，并返回 Pi 持久化字段；无预算、父 provider-request checkpoint、用量缺失、取消或非完整结果均返回 `{cancel:true}`。`src/autoresearch_pi/arc_layered_e2e.py` CLI 新增 `--compaction-mode`，仅自建 agent directory 且具共享预算时启用 Pi auto compaction；`demo/arc_layered_prelude.py` 的默认 `history`/`transitions` 按当前关过滤，同时暴露 `all_history`/`all_transitions`，跨关清理被追踪的临时变量。父 checkpoint 原有阻断逻辑未修改。
- 功能/回归检查：Node extension 文件 160/160 通过（`node --experimental-transform-types --test --test-concurrency=1 tests/arc_layered_extension.test.ts`）；Python S1 生命周期 4/4 通过。隔离重跑 `python -m pytest tests/test_arc_parent_provider_admission_native.py tests/test_arc_layered_s1_lifecycle.py -q`：24 passed、2 failed，具体为 `test_internal_parent_request_declined_after_selected_non_arc_receipts`（checkpoint 缺 `working_summary`）及 `test_default_optout_and_achieved_level_allow_internal_requests[opt-out]`（331 次而非 3 次请求）。这两项运行在未修改的父 admission 路径，原因尚未确证；不得称该回归集通过。此前并行运行另有 `test_shared_native_child_cost_stops_parent_internal_request` 超时，隔离重跑已通过。`git diff --check` 无输出。未运行项目全量测试或付费 provider。
- 机会漏斗/断点：Pi 原生自动压缩实际触发和下一 provider 输入未接线核查，机会分母未知。用户提供的 `agent_dir` 不由 runner 修改其 settings，因而即便选 semantic 也可能仍关闭 auto compaction；此模式不宣称端到端启用。
- 语义与连续性：fixture 检查正常 context 保留既有消息、Python 关内/全局视图；未核查真实 Pi 存储的摘要或真实后续 provider 输入和决策。
- 成本与任务结果：只见 mock 同模型请求的 ledger 结算和预算拒绝；无真实 provider ARC 样本，无收益结论。非 `parent_provider_requests` 范围可启用；checkpoint 范围明确拒绝，不扩大原有计费语义。
- 协议偏离：为避免用户的 agent directory 配置被覆盖，runner 仅写自建目录；不在本切片处理自带目录的自动启用。完整链路免费测试及项目全量测试未完成，列为后续可证伪检查。

| 证据层级 | 状态 | Provider / environment | 产物及结论边界 |
| --- | --- | --- | --- |
| 功能正确 | 部分通过，回归有两项失败 | Node test doubles / Python fixture，Pi native scripted provider | 160/160 Node、4/4 S1 Python；native admission 24 passed / 2 failed，不能声明全套通过 |
| 全链路可达 | 未验证 | Pi 0.87.0 + mock bridge/provider 待运行 | hook fixture 不证明 Pi 持久化与下一 provider 输入 |
| 自主采用 | 未验证 | 需真实 provider ARC | 普通运行中未核查压缩后决策 |
| 净收益 | 未验证 | 需独立重复成对真实运行 | 不声明收益 |

## 交付决定

- 保持 opt-in 实验状态；独立分支供审阅，不与 S0/S2/S3 集成，也不以回归失败样本冒充通过。
- 下一可证伪检查：免费 mock 的原生 hook 保存摘要并在下一次实际 provider 输入中包含重要反证；隔离诊断上述两项 native admission 失败；若失败先定位 `session_before_compact`→Pi projection 转移。真实 provider/收益测试需另行授权预算。
- 关联 backlog：`docs/deferred-research-todos.md` A 的历史 frame/checkpoint 分界与 D 的压缩后认知连续性；不会仅凭功能测试勾选完成。
