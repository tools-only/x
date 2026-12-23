# P3：结构差异 parent 与可订阅的进展放缓事件

日期：2026-12-24（Asia/Shanghai）。状态：实现候选；真实运行验收未进行。承接 [P0–P2 记录](2026-12-23-p0-p2-continuity-structure-facts.md)，但不将其收益归因于本轮。

## 问题与命题

- 机会与证据：当前 Pi 路径已有 Agent 可请求的 `diverse` parent、结构快照和 `on_events` review 调度，但 `diverse` 原先仍按分数/plateau 选 parent；连续小幅正增益尚无明确的预停滞事件。依据是代码接线，不是本轮真实 provider 轨迹；是否构成任务瓶颈仍未知。
- 窄命题：在 Agent 显式请求 `diverse` 且有可比较的已评估归档时，按相对 best 的 AST 结构差异选择 parent，能提供与按分数选取不同的探索起点；在显式订阅 `progress_slowing` 时，连续两次有效且相对所选 parent 的小幅正增益可提前提供客观复盘机会。两者是同一 P3 能力包的两个可独立关闭的因素，收益须分别消融，不可合并归因。
- 减少的负担：Agent 无需自己逐一比对归档结构；订阅时无需手动追踪连续增益再决定何时复盘。合理不使用：没有结构快照/差异、无需探索、未订阅事件、持续大幅增长或预算不足。推翻条件：请求 `diverse` 后并无可辨认探索行动，或事件引入额外 review 成本却不改善任务效果/总成本。
- 范围及非目标：保留原有 best/plateau 回退、统一 review 不接收 host 语义 `task_demands`、默认 `on_events` 不新增事件。不从结构快照推断试验成功，不新增结构型 success predicate；旧比较臂 `algorithm.py` 不改。

## 设计与成本

- 在既有评估记录中保存结构快照，比较 imports、常量名称、符号种类/名称/签名及类方法名称的 Jaccard 距离；忽略值、行号和函数体 hash。只比较已评分且可解析的归档，选最大正距离，按分数与 SHA 确定性破同分；无可用差异时回退原策略。`plan_parent` 只预览，正式选择才更新 selection 记录。存储/扫描成本随归档及结构体积增加，未量化。
- 评估器在有效分数和数字型 parent score 均存在时给 receipt 附 `delta_vs_parent`；host 仅在 Agent 已订阅时识别连续两次 `(0, 0.05]` 的增益，遵循现有 cooldown、warmup 和 backoff，且同一未中断 streak 最多发一次。无效、缺失、非正或大增益重置 streak。阈值为待真实运行检验的候选，不提升为默认策略。
- 生命周期：Agent 请求 `diverse` → 评估器选归档并同步 parent → 后续提交与 receipt → Agent 在后续任务动作中接受、修改或放弃；Agent 订阅事件 → host 以客观 receipt 判定并调度 review → review 的决定返回下一 TASK。展示/调用不等于采用；后续行动和结果才是反馈。review 结果继续沿原有日志与下一轮路由；旧归档和结构事实随现有运行状态生命周期保存，不增设常驻提示或 worker。
- 首次使用仍需 Agent 选择 parent 或订阅事件；没有强制新决策、动作门禁或额外默认 review。新增一个可选订阅信号与 receipt 数字字段，沿用原有预算、权限、版本及运行环境检查。关闭订阅或撤回实现可恢复旧行为；已执行环境动作及历史轨迹不可回退。

## 运行前实验协议

- 目标层级：本轮功能与本地接线诊断；真实 provider 自主采用及净收益需另行授权预算。先固定 P0–P2 共同基线和 P3 源码快照（含完整 diff/未跟踪文件），不能在运行中漂移；真实运行参数尚未选定。
- 分别消融 `diverse` 结构选择和 `progress_slowing` 订阅，比较旧 best/plateau 与旧事件订阅；不要把两个因素或 P0–P2 的效应混合。预期在有可比归档时选出不同结构 parent；订阅且满足客观小增益时在 plateau 前一次触发，Agent 随后自主决定是否改变路线。无差异、无订阅、无效 receipt、非正/大增益、过时归档、cooldown/backoff 与不足预算为负例。
- 实验前确定真实 provider/model/推理配置、任务初态/可对齐种子、各臂独立重复次数与运行顺序、父子 token/墙钟/动作预算、超时与取消口径；这些尚未授权或固定。以任务结果、父子总成本、管理轮次和耗时为主要判定，记录机会→选择→实际后续行动→结果；仅选出不同 parent 或发出事件不算收益。比较条件或样本不足则保留不确定。

## 实现与验证

- 入口：`integrations/frontier_engineering/eval_state.py` 存档并选择结构 parent；`pi_algorithm.py` 产出数字增益；`host_pi.ts` 实现可选事件；`unit_settlement.ts` 与 `layered_orchestration_abi.d.ts` 声明订阅信号。对应 Python/Node 测试覆盖结构优先、旧记录回退、receipt 有效性、预 plateau 单次触发/重置及默认订阅不变。
- 本地检查：`node --experimental-transform-types --test --test-concurrency=1 tests/kernel_host_pi_codeact.test.ts tests/kernel_unit_settlement.test.ts tests/frontier_reasoning_projection.test.ts`：72 通过；`python -m pytest tests/test_frontier_pi_infra.py tests/test_frontier_pi_recovery.py -q`：95 通过、2 跳过，16 个 warning（含 Windows GBK subprocess reader 解码警告）；`git diff --check` 通过。上述 fixture/脚本检查不证明实际 Pi/provider 闭环。
- 真实 run 对照、机会漏斗、后续行动、父子成本与任务收益均未测；无 provider/environment 轨迹产物。协议偏离：实现先于本记录的最终书写；尚无可判定真实 run，因此不得把本轮本地检查当作优化接受证据。

| 证据层级 | 状态 | Provider / environment | 产物及结论边界 |
| --- | --- | --- | --- |
| 功能正确 | 针对性及相关回归通过 | 本地 Node 72/72、Python 95 通过/2 跳过 | 验证受测输入；Python 有解码 warning |
| 全链路可达 | 局部接线诊断通过；真实链路未验证 | 本地 fixture/test doubles；无真实 provider | 不声称生产 runner 到后续父轮完整闭环 |
| 自主采用 | 未验证 | 未授权真实 provider | 不能从订阅或保存快照推断 Agent 使用 |
| 净收益 | 未验证 | 未授权配对运行 | 不声称成绩或成本改善 |

## 交付决定

- 保留为实验性可选能力，不开启默认 `progress_slowing`，不新增结构 success predicate；只支持代码行为及本地受测断言，不支持自主采用或净收益声明。
- 下一可证伪检查：授权预算后，锁定每臂真实快照和配置，先分别观察有结构差异的 Agent 请求与小增益订阅是否进入后续行动，再在匹配预算的独立运行中按任务效果与父子总成本判定。无授权则止于当前证据层级。
- 与 [延后事项 B/C/D](../deferred-research-todos.md) 的父子成本、反馈到行动及连续性相关；本轮不据此关闭任何 backlog 项。
