# 最小版共享任务状态与提案状态机修订

日期：2026-12-24（Asia/Shanghai）。状态：实现候选；真实运行验收未进行。承接 [共享任务状态与 ADAPT 提案记录](2026-12-24-shared-task-state-and-adapt-proposals.md)，按 [变更记录模板](../templates/meta-harness-change.md) 填写；仅修正 c50afac 的实现缺陷，不改变其设计目标。

## 问题与命题

- 真实失败及材料：Energy 运行中 TASK 看到 `[Proposal ...]` 并调用 `update_task_state`，但 `respond_proposal` 调用 0 次；`prop@2` 与 `prop@6` 在下一次无关的已结算非重复 receipt 上被伪结算为 `evaluated / no_improvement`（原 `host_pi.ts` 约 3320-3326）；`finish_evolution(next_experiment)` 在约 4128-4137 直接调用 `recordTaskStateFromTask(..., "adapt")` 覆盖 TASK 的 `hypothesis/next_step`；`task-state.json` 为扁平 last-write-wins；TASK prompt 含 `[Task State]`、`[Task Signals]`、`[Pinned Next Experiment]`、`[Recent Experiment Outcomes]` 多个重叠块。区分：代码接线事实与运行日志观察，尚未复现真实 provider 轨迹。
- 窄命题：按 owner 分层共享状态、提案仅在 TASK 显式 `respond_proposal(accept)` 后激活实验并由绑定到该提案的下一次提交的 receipt 结算，能消除伪结算与静默覆盖，并让 TASK/ADAPT 看到同一份有界投影。
- 减少的负担：TASK 不再需要从多个重叠块拼出当前假设/下一步/活跃实验/提案状态；ADAPT 不再靠猜测 TASK 是否响应提案（dossier 有 proposal_funnel、recent_state_updates、orient_decisions）。
- 适用范围与合理不使用：提案在 ttl 内无人响应记为 `expired/unanswered`；接受但未提交记为 `expired/not_attempted`；拒绝/延期是有效结果；不强制 TASK 接受或使用任何提案。
- 范围及非目标：不改默认事件订阅、不引入新 DB/调度器/图存储、不增加游戏特定提示、不改 `arc_action` 字段、不向 Pi 任务 Agent 注入开发文档。

## 设计与成本

- 选择与取舍：复用 `task-state.json`（改为按 `task`/`adapt`/host 事实分层，兼容读取旧扁平文件）、`proposals.jsonl`（append-only，保留全部字段并新增 `recommended_components`、`linked_submissions`、`hypothesis_status`、`responded_by/at`、`evaluated_at/expired_at`）、`pinned-experiment.json`（仅记录 TASK 接受后的单一活跃实验，带 `proposal_id`）、`process-evidence.jsonl`（新增 `state_update`、`proposal_created/responded/linked_submission/evaluated/expired`）。未新增存储或 worker。
- 生命周期：ADAPT `finish_evolution(next_experiment)` → `proposal_created`（status=`proposed`，不再写 `pinned-experiment.json`）→ TASK `respond_proposal(accept|reject|defer)` → accept 时写 `pinned-experiment.json`（`exp_@N` 绑定 `prop@N`）、把推荐组件并入 `working_set`；reject 清除匹配 pin；defer 保持 pending → 下一次 `submit_candidate` 在 `pendingAction` 上机械记录 `proposal_id` 并写 `proposal_linked_submission` → 仅该 `action_id` 的已结算非重复 receipt 进入 `proposal_evaluated`（`outcome: improved|no_improvement` 按官方 `improved`/score 相对既往 best 判定，`hypothesis_status: "unverified"`）→ 否则按 ttl 记 `proposal_expired`（`unanswered` / `not_attempted` / `duplicate_submission_without_new_eval` / `ungraded_or_no_submission` / `unsettled_before_ttl`）。
- 首次获益路径：ADAPT 提案出现在 TASK 唯一 `[Shared Task State]` 块中；TASK 可选择 respond；接受后下一次提交被链接并只由该 receipt 结算；ADAPT 下一轮 dossier 看到 funnel 与状态更新。
- 新增与移除：TASK prompt 合并旧 `[Task State]`、`[Task Signals]`、`[Pinned Next Experiment]`、`[Recent Experiment Outcomes]` 为单个 `[Shared Task State]`（含 facts/signals、TASK 承诺、ADAPT bottlenecks/observations/tried、active experiment、proposals、recent_experiments）；移除 `finish_evolution` 直接写 TASK 状态的路径；`update_task_state` 按 actor 过滤（TASK: `hypothesis/next_step/working_set/active_proposal/stale_after_unit`；ADAPT: `bottlenecks/tried/observations`；host: `best/last_receipt`），被忽略字段在返回和 `state_update.ignored_fields` 中可见。ADAPT dossier（compact + legacy）新增 `proposal_funnel`、`recent_state_updates`、`orient_decisions`、`probe_usage`。
- 权限/版本/环境边界：`respond_proposal` 仍仅 TASK 可用；ADAPT 工具面不变（不能接受/拒绝自身提案）；`--no-context-files`、预算、路径、权限边界保持。
- 放弃与恢复：保持实验候选；未授权真实 provider 运行，不升级默认；若与 owner 分层不兼容的真实数据出现，可按含 `task`/`adapt` 键的 JSON 回退读取或移除本修订。

## 运行前实验协议

- 目标证据层级：本轮仅功能与本地接线；真实 provider 自主采用及净收益未测（未授权付费运行）。
- 主要变量与比较器：共享状态 owner 分层 + 提案状态机 + 单一投影 vs c50afac 基线；真实运行前需固定源码快照、模型/provider、任务初态、独立重复数与父子预算。
- 运行版本与预测：候选为本提交；预测：TASK 能区分 proposal 状态与 active experiment；ADAPT 不再静默覆盖 TASK 字段；伪结算不再发生（`proposal_evaluated` 仅出现在 linked receipt）。否定条件：仍出现无关 receipt 结算、TASK 状态被 ADAPT 覆盖或 TASK 看不到单一块中的提案。
- 模型/provider/推理配置、任务和初态：未授权；真实运行前待确认。
- 独立样本与运行顺序：未授权。
- 总预算与停止规则：未授权。
- 主要指标与判定标准：功能测试通过且负例（无提案、unanswered、not_attempted、无关 receipt、拒绝/延期、ADAPT 越权更新）均可复现；真实运行指标待授权。
- 负例：未响应提案 ttl 过期（unanswered）、接受未提交（not_attempted）、无关已结算 receipt、ADAPT 传入 TASK 字段、拒绝后 pin 清除。
- 遥测及材料：`process-evidence.jsonl` 的 `state_update`、`proposal_*`、`orient_decision`、`probe`；dossier 的 `proposal_funnel`/`recent_state_updates`。

## 实现与验证

- 改动入口及实际行为：`packages/cognitive-harness/src/kernel/task_state.ts`（owner 分层与归一化、`filterTaskStatePatch`、`mergeTaskState`、`taskStateView`、`renderSharedTaskStateBlock`、`summarizeProposalFunnel`）；`host_pi.ts`（proposal 创建/响应/链接/结算/过期、pin 激活与清除、`recordTaskStateFromTask` 返回 `accepted_fields/ignored_fields`、host 只写 `best/last_receipt`、TASK 单一 `[Shared Task State]` 块、ADAPT dossier funnel）；`host_pi_compact_dossier.ts`（`proposal_funnel`、`recent_state_updates`、`orient_decisions`、`probe_usage`）；`evolution_session.ts`（`next_experiment.recommended_components` 解析）；`tests/kernel_host_pi_codeact.test.ts`、`tests/kernel_l3_l5_synergy.test.ts`（状态机与 ownership 测试）。
- 功能/相关回归检查：`node --experimental-transform-types --test --test-concurrency=1 tests/kernel_host_pi_codeact.test.ts tests/kernel_unit_settlement.test.ts tests/frontier_reasoning_projection.test.ts tests/kernel_l3_l5_synergy.test.ts tests/kernel_experiment_outcome_format.test.ts tests/evolution_session_closeout.test.ts`：92/92 通过（新增 3 个状态机/ownership 测试）；`python -m pytest tests/test_frontier_pi_infra.py tests/test_frontier_pi_recovery.py -q`：95 passed、2 skipped、16 warnings；`git diff --check` 通过。`tests/clbench_extension.test.ts` 在 c50afac 基线即 6 个失败（`decision_facts` 形状、memory 内联/截断等），本提交同样 6 个失败，未改变；与 `task_state` 无关。
- 真实 run 对照：未进行（未授权付费运行）；无 provider/environment 产物。
- 机会漏斗与断点：本地 fixture 覆盖 proposal_created → responded（accept/defer/reject）→ linked_submission → evaluated / expired(unanswered, not_attempted)；真实使用漏斗未测。
- 语义与连续性：未见真实轨迹；状态分层与投影在本地测试中保持可读（`task.hypothesis` 在 ADAPT 更新后仍为 TASK 值；`adapt.bottlenecks` 在 TASK accept 后保留）。
- 成本与任务结果：无真实成本/结果数据；新增每提案一条 process 事件、TASK 块从约 4 块合并为 1 块，字符上限 1800。
- 协议偏离：实现先于记录最终文字；上一记录中“`finish_evolution` 直接改 TASK 状态”“任一 receipt 结算提案”的旧描述已由本修订替代；无真实 run，不能把本地测试当作优化接受证据。

| 证据层级 | 状态 | Provider / environment | 产物及结论边界 |
| --- | --- | --- | --- |
| 功能正确 | 针对性及相关回归通过 | 本地 Node 92/92、Python 95 通过/2 跳过 | 覆盖 owner 过滤、提案状态机、链接结算、过期、投影与 dossier；clbench 6 个基线既有失败未变 |
| 全链路可达 | 本地接线诊断通过；真实链路未验证 | 本地 fixture/test doubles；无真实 provider | `before_agent_start`、`respond_proposal`、`submit_candidate` 链接、receipt 结算、ADAPT dossier 均可读可写 |
| 自主采用 | 未验证 | 未授权真实 provider | 不宣称 TASK 会稳定接受/拒绝/使用提案 |
| 净收益 | 未验证 | 未授权配对运行 | 不宣称任务或成本改善 |

## 交付决定

- 已支持和未支持的声明：支持 owner 分层状态、提案诚实状态机、链接结算、ADAPT 不可覆盖 TASK 字段、TASK 单一投影、ADAPT dossier funnel；不支持对自主采用或净收益的声明。
- 决定与依据：保留为实验性实现候选；不改默认事件订阅或调度。
- 累积结论：确认旧“任一 receipt 伪结算”“finish_evolution 覆盖 TASK 状态”“ADAPT 可改 TASK 字段”已由本地测试否定；真实行为仍未知。
- 剩余验证与下一可证伪检查：授权真实 provider 后，固定快照与预算，观察 TASK 是否用 `respond_proposal` 响应、接受的提案是否被链接到下一次提交并仅由该 receipt 结算、状态分层是否在真实轨迹中保持，以及任务与父子总成本是否改善。
- 关联 backlog：与延后事项 B/C/D 的生产者-消费者反馈、父子成本和连续性相关；未关闭 backlog 项。

## 后续修订：TASK 侧 Orient 入口（同日）

### 问题与命题

- 真实失败及材料：上一修订后 TASK 仍只在系统提示的 `[Shared Task State]` 中看到提案/实验，提交点（user-side 输入）没有决策视图；TASK 没有统一的“本单元先定向再行动”入口记录 continue/accept/reject/defer/probe，ADAPT dossier 虽已有 `orient_decisions` 字段但无生产者。区分：代码接线观察，未做真实 provider 运行。
- 窄命题：仅在触发条件成立时（有待响应/已接受提案、共享状态过期、或 no-progress/duplicate/plateau 信号），在 TASK 当轮 user-side 输入注入一份有界 `[Decision Brief]`，并提供可选的轻量 `orient_next_step` 记录定向决定；常态单元直接行动，`submit_candidate` 不新增字段、不强制接受提案。
- 减少的负担：TASK 不必在系统提示与任务查询间自行拼接事实/承诺/提案/资源；ADAPT 可在 dossier 看到 TASK 的定向决定与探针使用；接受后推荐组件自动进入 working set 并在 Brief 中给出调用形式。
- 不强制与合理不使用：continue/reject/defer/probe 均为有效结果；无触发时不出现 Brief；未接受提案时提交仍合法且提案保持 pending 直至 ttl/响应。
- 范围及非目标：不改事件订阅/调度/存储；不向 `arc_action`/`submit_candidate` 加字段；不向 Pi gameplay 注入开发文档。

### 设计与成本

- 选择与取舍：复用 `task-state.json.task.last_orient` 与 `process-evidence.jsonl`（`orient_decision`、`decision_brief_shown`），不新增存储。触发判定与 Brief 渲染放在 `task_state.ts`（`orientTriggers`、`renderDecisionBrief`、`OrientTrigger`、`BriefComponent`）；host 在 `before_agent_start` 每次生成 Brief 文本，仅在其内容（含 `syncedSequence`）变化时通过返回的 `message: {customType: "decision_brief", display: false}` 追加为 Pi `role:"custom"` 消息（Pi `convertToLlm` 将其作为 user 消息紧随任务查询），同一快照内不重复发射；系统提示不重复 Brief。
- Brief 内容（上限 1400 字符）：触发原因；与 `[Shared Task State]` 同源、标注“decision-point view”的一行说明（避免矛盾）；objective facts（best/last/delta/no_progress_streak/plateau/duplicates/invalids/local_ok_official_failed/recent_scores）；TASK commitment（hypothesis/next_step/working_set/active_proposal）；ADAPT view（bottleneck/observation）；current experiment（id/proposal/attempt/test/hypothesis/expected/falsifier）；pending/accepted proposal；按 active 提案的 `recommended_components` 与 working_set 过滤出的相关资源（最多 4 个，含调用形式、用途与 probation 标记，不倾倒完整组件索引）；上次 orient 决定。
- 工具：`orient_next_step({decision: continue|accept|reject|defer|probe, proposal_id?, reason(必填), probe_tool?})`，仅 TASK 可用（不在 `ADAPT_ALLOWED_TOOLS`，ADAPT 调用被拒）；accept/reject/defer 复用 `respond_proposal` 状态机（accept 激活 `exp@N` 并写入 active_proposal/working_set，推荐组件进入 working set；reject 清除匹配实验），记录 `orient_decision` 和 `task.last_orient`；continue 同时写入 `next_step`；probe 只是廉价记录，不激活实验、不要求提交、不触发官方评估。
- ADAPT dossier（compact + legacy）：`orient_decisions`（最近 6 条，含 proposal_id/experiment_id/probe_tool）、`probe_usage`（TASK 侧 `probe` 事件与 orient probe 决定合并计数与最近 4 条）、以及既有 `proposal_funnel`。
- 权限/版本/环境边界：不变；ADAPT 不能调用 `orient_next_step`。
- 放弃与恢复：无新状态文件；删除 `task.last_orient` 读取与 `orient_next_step` 注册即可回退。

### 实现与验证

- 改动入口：`task_state.ts`（`TaskOrientRecord`、`last_orient` 归一化/合并/投影、`orientTriggers`、`renderDecisionBrief`）；`host_pi.ts`（`orient_next_step` 工具、`recordOrientDecision`、`decisionBriefComponents`、`before_agent_start` 生成并一次性注入 `decision_brief` 消息 + `decision_brief_shown` 事件、dossier 的 orient/probe 字段）；`host_pi_compact_dossier.ts`（`orient_decisions`/`probe_usage` 合并）；`tests/kernel_host_pi_codeact.test.ts`（新增 3 个 Orient 测试 + ADAPT 工具面断言）。
- 功能/相关回归检查：`node --experimental-transform-types --test --test-concurrency=1 tests/kernel_host_pi_codeact.test.ts tests/kernel_l3_l5_synergy.test.ts tests/kernel_unit_settlement.test.ts tests/frontier_reasoning_projection.test.ts tests/kernel_experiment_outcome_format.test.ts tests/evolution_session_closeout.test.ts tests/domain_adapters.test.ts tests/kernel_slice_a_diagnostics.test.ts tests/kernel_workflow_use_tracking.test.ts tests/kernel_async_jobs.test.ts`：130/130 通过（含新增 3 个）；`python -m pytest tests/test_frontier_pi_infra.py tests/test_frontier_pi_recovery.py -q`：95 passed、2 skipped；`git diff --check` 通过（仅 CRLF 提示）。
- 真实 run 对照、机会漏斗、语义与连续性、成本与任务结果：均未测（未授权付费运行）。
- 新测试覆盖：无触发无 Brief；pending 提案触发且在 user-side `message`（非 system prompt）中出现，含 objective facts、提案全部字段、recommended component 的调用形式且不含无关组件/完整索引，长度 ≤1400；同快照不重复发射；continue/defer/reject 均有效并记入 `orient_decision` 与 `task-state.json.task.last_orient`；未接受时提交合法且提案保持 proposed/age+1、不产生 linked/evaluated；probe 不激活实验；accept 激活 `exp@2` 并写入 working_set，Brief 标题为 TASK commitment + current experiment + relevant resources，下一次提交被链接并仅由该 receipt 结算；ADAPT dossier 可见 `orient_decisions`、`probe_usage`、evaluated funnel 与 `last_orient`；stale TASK state 与 no_progress 触发及 objective facts。

| 证据层级 | 状态 | Provider / environment | 产物及结论边界 |
| --- | --- | --- | --- |
| 功能正确 | 本地通过 | 本地 Node 130/130、Python 95 通过/2 跳过 | 覆盖触发、Brief 注入、orient 工具与 dossier 字段；真实行为未测 |
| 全链路可达 | 本地接线诊断通过；真实链路未验证 | 本地 fixture；无真实 provider | `before_agent_start` 返回 custom message，Pi `convertToLlm` 转为 user 消息；orient → respond → linked submit → receipt 均已断言 |
| 自主采用 | 未验证 | 未授权真实 provider | 不宣称 TASK 会实际调用 `orient_next_step` 或接受提案 |
| 净收益 | 未验证 | 未授权配对运行 | 不宣称任务或成本改善 |
