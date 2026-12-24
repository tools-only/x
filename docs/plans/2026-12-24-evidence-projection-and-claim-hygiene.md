# 证据投影修正与 claim 卫生（P0-A/B/C、P1）

日期：2026-12-24（Asia/Shanghai）。状态：实现候选；真实 provider 运行验收未进行。基线 `842e618`（`6c1ad1d` 所有权分层 + proposal FSM，`842e618` Orient/Decision Brief）。按 [变更记录模板](../templates/meta-harness-change.md) 分步记录；每步单独提交，前一步检查通过后再做下一步。

## 问题与命题

- 真实失败及材料：`host_pi.ts` 的 `readTaskSignals()` 在 `842e618` 中把 `bestBreakdown` 设成 `latestBreakdown`、`bestRef` 取最后一张有分数 receipt，并用 latest 分量单独生成 `breakdown_delta`；缺少 `public_breakdown` 时回退扫描整张 receipt 的数值字段（`elapsed_ms` 等混入）。`evaluationImproved()` 在无 `improved`、无 `score` 时返回 `false`，`resolveExperimentPin()` 写 `outcome: no_improvement`，receipt 处理递增 `noProgressStreak`，导致缺证据被提升为“已测试无改善”并驱动 earlyStop/slowing/review。`task_state.ts` 接受 Agent 自报 `confidence: "observed"` 并把自由文本与机器事实混排。以上为代码事实；真实运行日志仅为线索，未授权真实 provider 复现。
- 窄命题：在通用 harness 层把 host 派生事实改为机械可溯源（同 scope 的 best/last/delta、三值改善、由 evidence_refs 派生的 basis、activity 与 evidence 分离、search 与 proof 分离、receipt 可选 measures），可消除误归因、缺证据当无改善和局部证据全局化，且不新增任何 Agent 必填义务。
- 减少的负担：Agent 不再需要从互相矛盾的事实块中辨认真实 best/delta 或怀疑 `no_progress_streak`；不新增必填字段、强制 review、常驻提示块、提交门禁或强制接受 proposal。
- 适用条件、合理不使用与推翻条件：N/A 于交互义务；合理不使用包括 continue/reject/defer/probe、未响应提案、旧格式 receipt/task-state（必须继续可读）。推翻条件：修正后的派生在同等信息下仍把缺分数/不可比记录计入无进展，或把不同 scope 的分数相减，或把未验证 certificate 显示为 proof。
- 范围及非目标：P0-A/B/C、P1 在现有 `task_state.ts`/`host_pi.ts`/`host_pi_compact_dossier.ts`/`task_signals.ts` 内实现；不新建存储或常驻块，不改调度策略/事件订阅，不向 `arc_action` 加字段，不向 Pi gameplay 注入开发文档，不做 P2/P3（可复用计算、prediction、方法聚合、plateau 决策树）。

## 设计与成本

- 选择与取舍：新增纯函数模块 `packages/cognitive-harness/src/kernel/task_signals.ts` 承载 receipt 派生（scope key、best/latest/delta、breakdown 提取、三值改善、measures），由 `host_pi.ts` 的 `readTaskSignals()` 统一输出给 `[Shared Task State]`、Decision Brief、ADAPT dossier（compact + legacy）和调度；`task_state.ts` 只做渲染/状态分层。保留旧 `task-state.json`、`proposals.jsonl`、receipt 字段兼容读取。
- 生命周期：只涉及证据返回与事实投影环节；proposal 状态机与 TASK/ADAPT 所有权不变。probe 只作为 `local_probe` 证据记录，不激活/结算 proposal。
- 首次获益路径：父模型仍只需读取既有 `[Shared Task State]`/Decision Brief/dossier；无新增工具调用或字段。
- 新增与移除：移除自报 `confidence` 作为事实、移除 latest-only best 归因与 receipt 数值字段回退扫描；新增纯派生对象字段（`best_ref/best_scope/delta_vs_best/comparable/latest_is_best`、`outcome/hypothesis_status` 分层、`basis`、`measures` 等可选显示），无常驻提示或新门禁。
- 权限/版本/环境边界：`respond_proposal` 仍仅 TASK 可用；预算、路径、权限、`--no-context-files` 边界不变；ADAPT 工具面不扩张。
- 放弃与恢复：各步独立可回退；旧文件缺新字段时按 unknown/assertion 显示，不伪造事实。

## 运行前实验协议

- 目标证据层级：功能正确与本地全链路接线；真实 provider 自主采用与净收益未授权，不执行付费运行。
- 主要变量与比较器：每步一个主要因素对照 `842e618` 或前一步提交；单测/scripted fixture 仅作诊断。
- 运行版本与预测：本地 worktree 快照；预测为测试覆盖的派生行为与渲染文本按规范变化，且不破坏旧数据读取。否定条件：见各步测试；真实运行前需固定模型/provider、任务初态、预算与独立样本。
- 模型/provider/推理配置、任务和初态：未授权真实运行，待授权后固定。
- 独立样本与运行顺序：未授权。
- 总预算与停止规则：未授权付费运行；本地命令与测试预算有限。
- 主要指标与判定标准：功能断言通过、消费者读取同一派生输出、旧格式可读、`git diff --check` 通过；真实任务收益未测。
- 负例：缺分数/无效/重复 receipt、无 refs 的瓶颈、跨 scope 分数、未验证 certificate、cache hit、自由文本 reason 含机器关键词、旧 hypothesis 被覆盖。
- 遥测及材料：`public-events.jsonl`/`process-evidence.jsonl`、`task-state.json`、`proposals.jsonl`、dossier JSON 与 prompt 文本。

## 实现与验证

### Step 1（P0-A）：best / last / delta 按可比 scope 归因

- 改动入口：`task_signals.ts`（`receiptScopeKey = (scope ?? "unknown", metric definition, evaluator version)`、`deriveScoreSummary`、`extractPublicBreakdown`、`breakdownDifference`、`receiptRef`）；`host_pi.ts` `readTaskSignals()` 与 host-owned `task-state.json.best` 写入改用同一 `deriveScoreSummary` 输出；`task_state.ts` `signalFacts` 支持 `delta_vs_best/comparable/latest_is_best/best_ref/best_scope` 与对象形式 `breakdown_delta`，Decision Brief `briefKeys` 同步。
- 行为：有效（settled valid 非 duplicate）且有有限分数的 receipt 选出唯一 best（最高分；同分保留最早）；`best_score/best_ref/best_breakdown` 来自同一条记录；`latest` 取最后一张 receipt，`latest_breakdown` 来自 latest；`delta_vs_best = latest - best` 仅在 latest 与 best 同 `scopeKey` 且 latest 有效有分数时给出，否则 `comparable=false` 且无数值 delta；`latest_is_best` 布尔。`extractPublicBreakdown` 只读 `public_breakdown`，不再回退扫描整张 receipt；`breakdown_delta` 为真实 latest−best 公共分量的差（6 位舍入）。
- 检查：`node --experimental-transform-types --test --test-concurrency=1 tests/kernel_host_pi_codeact.test.ts`：67/67 通过（含新增 P0-A 用例：126/2.05→120/1.25 得 `best_ref=action-1`、`delta_vs_best=-6`、`breakdown_delta={"time_score":-0.8}`；同分取最早；跨 scope 无 delta；缺失 `public_breakdown` 不混入 `elapsed_ms`；prompt/dossier/task-state 同源）。检查为工程诊断，不替代真实 run 验收。
- 真实 run 对照、机会漏斗、语义与连续性、成本与任务结果：未测（未授权付费运行）。

### Step 2（P0-B）：三值改善与结算分层

- 改动入口：`task_signals.ts` 新增 `evaluateReceipt`（true/false/undefined、`outcome`、`comparator`、`comparable`、scope）与 `summarizeReceiptGrounding`（executed/scored/comparable/invalid/duplicates/cache_hits）；`host_pi.ts` 的 `resolveExperimentPin`、`advanceProposalsOnReceipt` 与 receipt 处理改用三值判断；`task_state.ts` `TaskProposal` 支持 `outcome: "unscored"`、`comparable/comparator/scope`，`signalFacts`/Decision Brief 增加 `grounding=executed=… scored=… comparable=… invalid=… duplicates=… cache_hits=…`。
- 行为：有效 receipt 上显式 `improved: true/false` → `true/false`；无显式 verdict 时优先使用显式 `delta_vs_parent`（同 scope parent），否则与同 scope 既往有效有分数 receipt 的最高分比较；无分数、无同 scope 可比对象、invalid/error/duplicate/cache_hit 一律 `undefined`，不计为 `false`。proposal 结算写 `outcome: improved|no_improvement|unscored` 与 `hypothesis_status: unverified`（分数变化不推进 hypothesis_status），`unscored` 释放 active pin 但不声称已测试无改善。`noProgressStreak` 仅在 `improved === false` 递增、`true` 归零、`undefined` 保持不变；`smallPositiveGainStreak` 仅在显式 `delta_vs_parent` 且 receipt 有效时更新；`no_progress`/`progress_slowing`/`improved` review 事件及 earlyStop 阈值均不再把 `undefined` 当作无进展。cache hit 作为非新评估处理：不结算 linked proposal，不计入 executed/scored 或重置 streak。
- 既有语义调整：`kernel_host_pi_codeact` 中“duplicate/invalid 递增 streak”的旧断言改为保持 streak（duplicate/invalid 由独立计数和事件处理）；invalid 仍通过 `invalid` 事件触发 review，duplicate 仍通过 `duplicate` 触发。`tests/clbench_extension.test.ts` 的 `decision_facts` 严格期望在基线即过期（缺 `feedback_grounding`/`cache_state`），本步未修改该文件，保持既有失败集。
- 检查：`node --experimental-transform-types --test --test-concurrency=1 tests/kernel_host_pi_codeact.test.ts`：68/68 通过（含新增 P0-B 用例：linked 有效无分数 receipt → `outcome=unscored`、`hypothesis_status=unverified`、pin 释放、streak 不增、连续无分数不满足 earlyStop、显式 no_improvement 正常递增、invalid/duplicate 分开计数、Decision Brief/dossier 显示 `executed=5 scored=3 comparable=3 invalid=1 duplicates=1 cache_hits=0`）。工程诊断，不替代真实 run 验收。

### Step 3（P0-C）：claim 卫生与 activity/evidence 分离

- 改动入口：`task_signals.ts`（cache hit 不计入 best/scored 派生）；`task_state.ts`（移除 bottleneck `confidence`；`basis` 派生视图字段；`TaskStateTaskLayer.hypothesis_history`/`AdaptLayer.bottleneck_history`/`probe_result`；`renderProposalLine` 分离 `attempt result under scope=… vs …: …; hypothesis …`、search_result/proof/exhaustive/certificate 状态、自由文本 `agent reason:`；Shared State 与 Decision Brief 的 basis 标签、`claim_history`/`claims:` 行、探针 `[local_probe …]`）；`host_pi.ts`（`evidenceBasisFor` 从 `evidence_refs` 解析 assertion/local_probe/measured/verified；`certificateAssessment` 仅在 trusted evaluator/checker + target + scope 时给 `verified bound`，否则 `certificate artifact (unverified)`；`resolveExperimentPin` 写 `search_result`/`proof`/`exhaustive`/`certificate_ref`；`orient_next_step(probe)` 写 `probe_result` 与 `probe_ref` 但不结算 proposal；dossier `task_state` 带派生 basis、`certificates` 汇总；`update_task_state` 两处工具 schema 移除 `confidence`）；`host_pi_compact_dossier.ts` 透传 `certificates`。
- 行为：瓶颈等 Agent 文本按证据引用强弱标注（无 refs/不可解析 → `[adapt assertion]`，probe 引用 → `[local_probe seq:N]`，有效 evaluator receipt → `[measured (scope=…)]`，可信 checker/certificate 验证 → `[verified]`）；`confidence:"observed"` 被忽略且不再渲染/持久化；`outcome` 与 `hypothesis_status` 分开陈述；`probe` 只更新 `probe_result`/basis；cache hit 不计新尝试、不重置 streak、不更新 best/last_score；未验证 `certificate_ref` 只显示 `certificate artifact (unverified)` 与 `proof=none; exhaustive=false`，verified bound 需 trusted source + target + scope；覆盖旧 hypothesis/bottleneck 保留为 `superseded` 并在 Shared State/Decision Brief 可见；`probe_usage`/`proposal_funnel` 不进入 `task_signals` 事实。
- 检查：`node --experimental-transform-types --test --test-concurrency=1 tests/kernel_host_pi_codeact.test.ts`：69/69 通过（含新增 P0-C 用例：无 refs 的瓶颈 `[adapt assertion]`、probe 瓶颈 `[local_probe seq:2]`、reason 文本不影响机器字段、probe 发送期间 proposal 保持 accepted 且 pin 不释放、no_improvement 保持 hypothesis_status=unverified、未验证 certificate 不显示为 proof、cache hit 不重置 streak 且不进入 best、H1→H2 覆盖后 H1 以 superseded 可见、dossier certificates/basis/probe_result 与 activity 分离）。既有 `last orient decision` 断言按新的 `agent reason:` 标签同步。工程诊断，不替代真实 run 验收。

### Step 4（P1）：receipt 可选 measures 与 scope

- 改动入口：`task_signals.ts`（`extractReceiptMeasures`、`measureGap`、`summarizeReceiptMeasures`、`formatMeasuresSummary`；仅从 receipt 的 `measures`/`scope`/`source`/`certificate_ref` 读取，不新增信封或 Agent 字段）；`host_pi.ts` `readTaskSignals()` 在最新有效 receipt 有 measures 且 `notable` 或绑定实验（accepted-linked submission 或 receipt 带 proposal/experiment 关联）时输出 `measures` 与 `measures_summary`，`resolveExperimentPin` 将同一摘要写入 experiment outcome/proposal/process 事件；`task_state.ts` `renderProposalLine` 显示 evaluated proposal 的 `measures:`，`signalFacts`/Decision Brief `briefKeys` 增加 `measures`。
- 行为：只展示分量不合成，不按 `weight` 求和、不排“主瓶颈”、不跨单位/跨 scope 排序；`gap` 优先使用 adapter 提供的规范化缺口，否则仅在有显式 `direction` 与 `reference` 时机械计算（min: `value-reference`，max: `reference-value`，target: `|value-reference|`）；缺 `direction` 只显示原始值；`reference=0` 不做相对差（无除零/Infinity）；同名 metric 仅在相同 receipt scope key 的既往有效 receipt 间比较，`delta_vs_best` 为 latest − 历史该指标最优值，给出 `regressions`/`improvements` 列表，总分改善但分项退化仍可见；`source` 与 `scope` 分别保留；摘要仅在 `notable` 或绑定实验时进入 facts/Decision Brief/dossier，未新增常驻块。
- 检查：`node --experimental-transform-types --test --test-concurrency=1 --test-name-pattern="P1:" tests/kernel_host_pi_codeact.test.ts`：1/1 通过；完整 `tests/kernel_host_pi_codeact.test.ts`：70/70 通过。新增用例覆盖 min/max/target gap、reference=0、无 direction 只显示原值、跨 scope 不比较、总分 1.0→1.5 改善但 latency/quality 分项退化仍显示、单项非显著不显示、绑定实验时同值 measures 仍出现、Decision Brief/dossier 同源且 `probe_usage` 不进入 `task_signals`。工程诊断，不替代真实 run 验收。
- 综合检查：`node --experimental-transform-types --test --test-concurrency=1 --test-reporter=dot tests/kernel_host_pi_codeact.test.ts tests/kernel_unit_settlement.test.ts tests/frontier_reasoning_projection.test.ts tests/kernel_l3_l5_synergy.test.ts tests/kernel_experiment_outcome_format.test.ts tests/evolution_session_closeout.test.ts tests/domain_adapters.test.ts tests/kernel_slice_a_diagnostics.test.ts tests/kernel_workflow_use_tracking.test.ts tests/kernel_async_jobs.test.ts tests/experiment_ledger_continuity.test.ts`：全部通过（dot reporter 无失败输出；kernel 文件 70/70）。`python -m pytest tests/test_frontier_pi_infra.py tests/test_frontier_pi_recovery.py -q`：95 passed、2 skipped、16 warnings（含既有 Windows GBK subprocess reader 解码警告）。`tests/clbench_extension.test.ts`：6 个既有失败（lines 199/293/517/1051/1162/1209：decision_facts 过期期望、memory 内联、角色注释空格、advisory interventions、unknown receipt 计数），与基线记录相同，本次未修改该文件。`git diff --check`：无空白错误（仅 CRLF 提示）。

### 证据汇总（P0-A/B/C、P1）

| 证据层级 | 状态 | Provider / environment | 产物及结论边界 |
| --- | --- | --- | --- |
| 功能正确 | P0-A/B/C、P1 本地通过 | 本地 Node 测试 fixture | 覆盖归因/scope/breakdown、三值改善与结算/streak 分层、basis/claim 历史/probe/certificate 卫生、measures 分量与 scope；真实行为未测 |
| 全链路可达 | 本地接线通过；真实链路未验证 | 本地 fixture；无真实 provider | `[Shared Task State]`、Decision Brief、ADAPT dossier、host task-state、proposal/experiment 记录读取同一派生输出 |
| 自主采用 | 未验证 | 未授权真实 provider | 不宣称 Agent 会使用正确 best/delta、理解 claim 标签或在缺分数时停止虚假 plateau |
| 净收益 | 未验证 | 未授权配对运行 | 不宣称任务或成本改善 |

## 交付决定

- 已支持和未支持的声明：P0-A 支持机械归因与 scope 可比性，P0-B 支持三值改善与结算/streak 分层，P0-C 支持 basis/claim 卫生与 activity/evidence 分离，P1 支持 receipt 可选 measures 的分量展示与 scope 隔离；不支持自主采用或净收益声明。
- 决定与依据：保留为实验性实现候选；P2（可复用计算）与 P3 延后，待授权真实运行或后续任务再按单因素实现。
- 累积结论：旧 `best_ref=action-2`/`best_breakdown=latest` 归因、`elapsed_ms` 混入，缺分数被记为 `no_improvement` 并抬高 streak/解锁 earlyStop，自报 `confidence: observed`、probe 被当作结算/无新证据的 cache hit 重置 streak、未验证 certificate 当作 proof、跨 scope/分项退化被总分掩盖已由本地测试否定；真实轨迹中 Agent 是否据此改变行动未知。
- 剩余验证与下一可证伪检查：真实 provider 需授权后固定快照与预算，观察 Agent 是否以正确 best/delta 选择下一步、无分数时是否停止虚假 plateau、claims 是否按证据强度理解、是否在分项退化时保留分量信息；P2 需先测量重复计算所在层再接执行身份与缓存边界。
- 关联 backlog：与延后事项 B/C/D 的生产者-消费者反馈与连续性相关；未关闭 backlog 项。
