# Meta-harness 变更记录：Frontier 第一批预算与组件发布

2026-12-04（Asia/Shanghai）。状态为实现及本地验证。开发基线为 `d0019cb`。按[开发流程](../development-workflow.md)记录。

## 问题与命题

- 真实机会来自用户报告的远端 40 轮中 37 轮为空。本地没有该运行的日志或配置，无法判断其中有多少次是主动放弃、协议耗尽或运行失败。已从代码确认，候选与复盘曾共用轮数，末轮额外提交机会受调用预算影响，发布错误要求重发整批，无限调用也会被转换成一个操作内的小整数。
- 窄命题是运行时给足提交和一次按需修复的机会后，同样的脚本动作能在六轮内发布有效变更，失败项的修复不会重写已验证修改。提交前可以按证据提前结束。耗尽返回失败，不能变成主动空提交。预检查拦截不占权威评估，evaluator 判 invalid 的候选占一次。
- 减少模型翻目录、重写有效项和自行猜测可用预算的工作。保留有限配置、隔离、权限和版本检查。跨候选证据回流、真实采用与净收益归后续批次或实验。

## 设计与成本

- Python 驱动负责全程请求数和候选目标。Node 运行时负责当轮探索、提交和修复。每轮公开剩余模型请求、轮次和动作。默认候选 4 轮，复盘 6 轮，复盘最多 4 次探索。旧 `max_turns` 可为两个阶段提供共同配置，阶段字段优先。有限配额下可能只剩提交机会。允许 `changes: []` 表达主动结束。
- 组件层级表同时生成模型可见契约、示例的层级和写入校验。memory 新写入为 L2，旧层级的版本可按其原始元数据读取或恢复。有效修改留在待提交批次中，回执给出失败编号。模型用 `repairs` 修正或用 `null` 撤下，运行时按原顺序重放并验证最终依赖，再整体发布。后续真实评估决定组件价值，待修批次在一次修复结束后释放。
- Python 请求负载中的 `null` 代表全局调用或时间无限。L5 中 `callsLeft`、`wallLeftMs` 缺省表示无限，`timeLeftMs` 为 `null`。有显式时间配置时模型 transport 与工具执行取适用上限和剩余墙钟的较小值。无相应时间边界不建计时器。显式全程墙钟在每个阶段检查，外部 evaluator 未提供可取消的同步执行边界，正在运行的 evaluator 可能跨过现场预约的结束时间。Python watchdog 只在整段有可推导的有限边界时启用，保留 30 秒进程退出余量。裸 Pi 比较臂保留代理记账和固定 Pi 版本。
- 动态 L5 依赖在当前结算快照上试跑，静态 LoopSpec 和声明式 `tool:name` 在暂存目录检查。后续快照上才出现的动态选择继续由运行时解析。试跑不提交 reducer 状态。Python 工具和 L5 继续使用既有隔离，Frontier 对共享执行器显式选用无限或自己的截止时间，ARC 和 CL 调用者保留原默认。

## 运行前实验协议

- 仅做无付费功能和脚本链路验证。对照是 `d0019cb` 的每阶段共用轮数、整批重发和时间默认。使用本地 HTTP 脚本 provider、临时目录和确定性 scorer，另用 WSL ExoCLI 验证 Node、bwrap 和 Python 驱动组合。用一次 Hydra `--cfg job` 合成正式配置，不调用模型。
- 判据是四次探索后依次提交和修复，保留有效项，撤下缺失依赖项，且真实记录六次请求。旧版本恢复、无修复余量、有限调用、请求超时、invalid 候选和预检查拦截是边界。脚本记录发送的请求、`runtime-attempt.json`、历史事件和组件 head。现有测试运行外部 timeout 约束测试自身。
- 若另获真实实验额度，应对同一 Frontier revision、任务、模型和配置做独立对照。以评估候选数、协议失败及主动放弃的分母、首次实际使用、最佳有效分数、父子请求合计、耗时及返回的 usage 共同比较。得分不变但成本上升不支持净收益，候选或组件数量本身不算收益。

## 实现与验证

- 正式入口为 [run_frontier_cognitive_matrix.py](../../tools/run_frontier_cognitive_matrix.py) 的 `--benchmark-sha256-full`。入口显式覆盖上游 Hydra 的 `llm.timeout=60`，同时指定 `algorithm.iterations=100`、`max_model_calls=null`、`max_wall_seconds=null`、`tool_timeout=null`、`evolution_timeout=null`。需要既有的付费运行开关才会执行。两个比较臂均报告基线和优化评估数。配对评估的基线复测另计 evaluator 请求，候选配额仍按候选计。
- Windows 本地脚本回归为 44 通过、3 跳过，Frontier Node 回归为 14 通过、3 跳过，共享 L5 evaluator 单独回归 8 通过。WSL 运行生产预检查、修复和结算链路通过。Hydra 正式配置的 100、4/6 和四项 `null` 已合成核对。
- 本地六轮脚本中的有效 memory 写入 L2，缺工具的 skill 被显式撤下。该回归证明发布和反馈接线，无法判断模型是否自主选用。压缩后的语义连续性、远端机会漏斗和真实分数及成本无新数据。共享 L5 测试与 Python 回归并行时两个既有 2 秒 compile deadline 超限，单独复跑 8 项通过。

| 证据层级 | 状态 | Provider / environment | 产物及结论边界 |
| --- | --- | --- | --- |
| 功能正确 | 通过 | Windows Node/Python 与本地 HTTP | [Python 回归](../../tests/test_frontier_cognitive_adapter.py)、[Node 测试](../../tests/frontier_pipeline.test.ts) |
| 全链路可达 | 预检查及修复通过 | WSL ExoCLI、脚本 HTTP、替身 scorer、真实 Node/bwrap | [Python 链路](../../tests/test_frontier_pipeline.py)，正式 100 次仅合成配置 |
| 自主采用 | 未验证 | 真实 provider 待授权 | 本地无远端原始日志 |
| 净收益 | 未验证 | 真实 provider 待授权 | 无独立对照 |

## 交付决定

- 保留实现并交给第二批接续。现有上限仍包括连续 3 次未进 evaluator 的失败、每次最多两轮复盘、每次复盘默认一次 consult、配置轮数硬上限 8、beforeUnit 与预检查项数量及修复次数、模型输出与上下文额度、工具输出大小、provider 重试次数和服务端或系统自身的限制。Frontier 之外的共享运行默认继续独立。`bare_pi` 依赖 Pi 自身的 transport 行为，宿主代理用显式 socket timeout 与总运行边界，HTTP 中间层还可能提前断开。
- 后续验证先检查远端每次空结果是否为主动结束、协议失败或调用耗尽，再按新旧版请求、候选和真实使用事件进行对照。关联[延后事项 B/C/D](../deferred-research-todos.md)，本次未完成对 child 成本和跨轮认识连续性的真实验证。
