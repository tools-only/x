# 最小版：共享任务状态、提案消费与 ADAPT 边界

日期：2026-12-24（Asia/Shanghai）。状态：实现候选；真实运行验收未进行。承接 [P3 记录](2026-12-24-p3-structural-parent-progress-slowing.md) 与 [P0–P2 记录](2026-12-23-p0-p2-continuity-structure-facts.md)，不将其收益归因于本轮。

## 问题与命题

- 机会及证据：当前 TASK 与 ADAPT 各自读取不同视图：TASK 主要看 Experiment State 与公开回执，ADAPT 看 dossier/历史；`next_experiment` 仅作为 pinned 提示存在，没有被 TASK 显式消费/回写；native ADAPT 还保留了 bash/codemode/async job 执行能力，超时后可能把未终止的 Pi turn 泄漏到下一 TASK。没有本轮真实 provider 轨迹，以上是代码接线事实与运行日志线索。
- 窄命题：一份共享 `task_state`（当前最佳、假设、下一步、瓶颈、已尝试策略、证据 refs）加上带状态机的 ADAPT proposal，并由 TASK 通过 `respond_proposal` 显式接受/拒绝/延期，再与官方 receipt 结算，能使 TASK 下一轮上下文直接看到 ADAPT 的分析并形成可追踪的反馈；收紧 native ADAPT 执行面并中止超时 turn 可防止审查轮越界及泄漏。
- 减少的负担：TASK 不必从长日志重建当前假设/下一步；ADAPT 不必靠通用 shell 重新求解器或只写一段难以追踪的 note；提案和实验不再只是提示文本。合理不使用：没有可行动提案、证据不足、TASK 判断应拒绝/延期、或没有新状态更新时，不应强制产生内容。反例：提案无人消费、TASK 上下文被状态文本占满、ADAPT 再次越界执行、拒绝的提案继续影响下一轮。
- 范围及非目标：共享状态与 proposal 状态机、TASK/ADAPT 上下文接入、通用 `task_signals` 摘要、native ADAPT 只读/受限工具面、超时 turn 中止。不新增领域 solver、不强制 TASK 接受提案、不改变默认事件订阅频率、不把临时任务认知永久固化为组件。

## 设计与成本

- 选择与取舍：复用现有 `reflect_component`、`finish_evolution.next_experiment`、`pinned-experiment.json`、receipt/history 和 `before_agent_start` 注入点，未引入新模型/worker/卡片。新增内容为 `task_state.ts` 的 JSON 状态、`task-state.json`、`proposals.jsonl` 及它们的读取/渲染。共享状态采用结构化覆盖更新，proposal 以 append-only 事件历史保存并可重放最新状态。
- 生命周期：ADAPT `finish_evolution(next_experiment)` → `applyPinnedExperiment` 创建 `proposed` proposal → 下一 TASK 上下文显示 `[Task State]`、`[Task Signals]` 与未决 proposal → TASK `respond_proposal(accept|reject|defer)` → 提交后的官方 receipt 结算 pin 与 proposal（`evaluated` / `expired` / `superseded`；拒绝会清除 pin）→ 下一轮 ADAPT dossier 读取同一份 `task_state`、proposals、task_signals 并据此更新状态/组件。TASK 的 `update_task_state` 可主动更新当前假设、下一步、瓶颈和 tried，ADAPT 也可修订同一状态。
- 上下文与成本：`before_agent_start` 将任务状态/提案/信号以有截断的 `[Task State]`、`[Task Signals]` 块追加到系统提示；通常只在状态或提案存在时出现，新增块有字符上限。提案本身继续少于 3 条 active；未新增默认 review，ADAPT 不再拥有 bash/codemode/async job 执行面，审查成本下降。`task_state` 和 `task_signals` 也进入 ADAPT dossier，供其读取而不需重新运行求解器。
- 边界：ADAPT 被限制为 `read/grep/find/ls`、组件读取/发布、`read_process_evidence`、`read_folded_output`、`read_workspace_file/list_workspace_files`、`python_inspect/python_probe`、`consult`、`update_task_state` 与 `finish_evolution`；`respond_proposal` 仅 TASK 可用。`pi_algorithm.py` 的超时处理调用 `kernel.abort()` 并等待 turn 结算，避免残留执行跨入 TASK。保留既有预算、路径、runner `--no-context-files` 与权限边界。

## 运行前实验协议

- 目标证据层级：本轮功能与本地接线；真实 provider 自主采用及净收益另行授权。真实运行前需固定基线与候选源码快照、模型/provider、任务初态、独立重复数与父子总预算；不以单测证明行为收益。
- 主要变量与比较：分别比较 `task_state/proposal` 闭环、ADAPT 边界/超时中止；观察生成 proposal、TASK 接受/拒绝/延期、后续动作、receipt 结算和下一轮 ADAPT 修订。负例包括无提案、拒绝后 pin 清除、过期提案、无 task_signals 数据、ADAPT 尝试 shell、超时残留 turn。
- 指标：任务分数、父子 token/耗时、管理轮次、提案被合理使用/拒绝的比例及原因、状态是否 stale、是否存在越界执行。阈值与预算待授权后固定；不由提案数量或调用次数推断净收益。

## 实现与验证

- 改动入口：新增 `packages/cognitive-harness/src/kernel/task_state.ts`；`host_pi.ts` 增加 `update_task_state`、`respond_proposal`、共享状态与信号注入、proposal 创建/结算/过期状态机、ADAPT 工具白名单；`host_pi_compact_dossier.ts` 加入 `task_state/proposals/task_signals`；`pi_algorithm.py` 在 native ADAPT 超时后 abort turn；`pi_adapt_prompt_unified.md` 更新工具面说明；测试覆盖共享状态、提案消费与收束。
- 本地检查：`node --experimental-transform-types --test --test-concurrency=1 tests/kernel_host_pi_codeact.test.ts tests/kernel_unit_settlement.test.ts tests/frontier_reasoning_projection.test.ts`：73/73 通过；`python -m pytest tests/test_frontier_pi_infra.py tests/test_frontier_pi_recovery.py -q`：95 通过、2 跳过，16 个 warning（含 Windows GBK subprocess reader 解码警告）；`git diff --check` 通过。工程检查只证明受测功能与接线。
- 真实 run 对照、机会漏斗、语义使用、父子成本与净收益均未测；无 provider/environment 产物。
- 协议偏离：实现先于本记录最终书写；尚无真实 run，不能把本地测试当作优化接受证据。

| 证据层级 | 状态 | Provider / environment | 产物及结论边界 |
| --- | --- | --- | --- |
| 功能正确 | 针对性及相关回归通过 | 本地 Node 73/73、Python 95 通过/2 跳过 | 验证受测状态、提案与工具边界；Python 有解码 warning |
| 全链路可达 | 本地接线诊断通过；真实链路未验证 | 本地 fixture/test doubles；无真实 provider | `before_agent_start`、ADAPT dossier、提案工具可读可写；不声称生产 runner 完整闭环 |
| 自主采用 | 未验证 | 未授权真实 provider | 不宣称 Agent 会稳定采用 |
| 净收益 | 未验证 | 未授权配对运行 | 不宣称任务或成本改善 |

## 交付决定

- 保留为实验性实现候选；不改默认事件订阅，不宣称自主采用或净收益。
- 下一可证伪检查：授权真实 provider 后，固定快照和预算，观察 TASK 是否实际消费/拒绝/修订 proposal，状态是否进入后续行动，ADAPT 是否不再越界执行，以及任务效果与父子总成本是否改善。
- 与延后事项 B/C/D 的生产者-消费者反馈、父子成本和连续性相关；本轮不关闭 backlog 项。
