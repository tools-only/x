# 共享认知宿主变更记录

## 问题与命题

三个入口分别读取组件、选取编排和编译运行图。窄命题是共享组件读取与编译路径后，入口仍能按原权限将当前版本装配到下一轮。比较基线为 `b4a0b51`。

## 设计与成本

复用组件存储和编译器。调用端提供筛选规则，避免将不同环境的使用资格合并。组件变更由原有发布接口持久化，下一边界重新读取。旧版本退出活跃视图，历史仍供恢复。不增加模型调用或父轮步骤。保留 ARC Guard、Frontier 协议和 CL-Bench 公共证据边界。

## 运行前实验协议

零 provider 费用，仅本地编译、边界检查和模拟回归。对照每端的既有输出与权限，覆盖组件版本更新、无绑定和被筛除的候选。真实模型的采用和净收益需要另行授权的对照。

## 实现与验证

第一阶段接缝已实现：`HarnessHost` 持有既有组件存储、即时筛选、LoopSpec/图编译，并转接既有 child budget 和 evolution session。ARC 使用组件存储及 child budget；Frontier 使用组件存储、筛选及 LoopSpec；CL 使用组件存储、工具绑定筛选、编译及 evolution session。三端进一步复用 `createSessionDeadline` 管理模型调用的取消、截止期与清理。保留 Frontier HTTP 重试/调用预算、ARC Guard/单次修订/超时恢复、CL ADAPT 公共证据边界；这些不是可直接互换的语义，不强行将不同的循环替换为 CL 会话。共享机械生命周期已抽取，环境专用循环仍归各入口所有。

- Node 五文件最终回归：184/184 通过，26.653 秒，见 [日志](../../core-host-tests-final.log)。新增当前版本/重启/隔离负例单测 1/1，见 [日志](../../core-host-contract.log)。已有 ARC/CL 测试包含 scripted 演化后下一轮接线，但没有新增覆盖三端生产入口的统一契约。
- 边界检查通过，23 Core 文件、2 integrations，见 [日志](../../core-boundaries.log)。
- 统一类型检查已加入 `npm run check:harness-types`，实际失败，63 个诊断，见 [日志](../../core-typecheck-final.log)。包括 StepFact 字段、Pi tool result details、公共 JSON 类型等；未完成基线对照，不能全部归类为既有问题，不使用豁免压掉诊断。
- Python：23 通过、3 跳过、9 失败；9 个 CL timeout 用例导入外部 checkout 时缺少 `litellm`，见 [日志](../../core-python-tests.log)。没有安装依赖或修改外部 checkout。

| 层级 | 本次证据 |
| --- | --- |
| 功能正确 | 所测 Node 路径通过；tsc 和 Python 全套未通过 |
| 全链路可达 | scripted 入口仅提供局部接线证据；统一三端新契约未完成；真实生产链未验证 |
| 自主采用 | 未验证，未运行真实 provider |
| 净收益 | 未验证，无父子成本/质量对照 |

### 类型修复补充

已检查并应用八文件类型补丁。在当前工作树重新执行统一 tsc，诊断从此前 63 项降到 17 项，全部位于 ARC/CL 两个 extension，见 [复核日志](../../core-typecheck-applied.log)。补丁的独立工作树定向测试报告 24 项通过；尚未在合入后的当前工作树复跑，不能记作当前树回归通过。完整交付仍未完成。

### 当前工作树复核

Frontier 通过 `HarnessHost.assemble` 在每次入口请求读取当前可用组件、解析 LoopSpec，并用已持久化的图恢复编排。脚本 HTTP 测试核对后续候选请求里的策略修订、退役及编排阶段。ARC 测试核对依赖退役后下一轮不再投影该策略。CL-Bench 测试核对 ADAPT 发布的工具在同步下一任务后能执行并返回该任务的数据。各入口仍管理自己的权限、发布事务及会话边界。

| 证据层级 | 当前结果 |
| --- | --- |
| 功能正确 | Windows 本地统一 [tsc](../../core-typecheck-current.log) 无诊断，[Node 定向回归](../../core-host-tests-current.log) 185/185，[边界检查](../../core-boundaries-current.log) 通过。Frontier [Python 回归](../../core-frontier-current.log) 23 通过、3 跳过，另有 1 项子进程 GBK 解码警告。CL 外部依赖缺失的 9 个 Python 用例未复核。 |
| 全链路可达 | 三端生产入口的相邻轮次接线在本地通过。ARC 使用测试环境，CL-Bench 使用脚本模型与公共事件，Frontier 使用本地脚本 HTTP。真实 runner/provider/environment 全链路未验证。 |
| 自主采用 | 未验证。 |
| 净收益 | 未验证。 |

### 共同会话生命周期验收

本轮比较复用与替换循环：统一模型调用等待、取消传播与清理，替代 ARC/CL 各自的 AbortController、timer 和 race，也替代 Frontier HTTP 请求计时器。宿主不决定何时演化、采用什么修订或何时重试。没有新增 provider 调用、提示、工具字段或父管理轮。截止后不启动下一调用，已执行环境动作和已发布修订不会回退。下一任务通过现有组件存储读取当前版本；调用结果继续进入各端既有 usage/receipt/settlement，再由 Agent 决定下一修订。会话在 finally 清理，组件继续用原有 retire/restore。

新增 deadline 测试先观察缺少导出导致失败，再实现；覆盖不响应取消的 child、已取消 parent 禁止派发、成功/异常清理。Frontier 真实生产 HTTP 入口以本地延迟服务验证超时仍按原策略重试且只消耗两次调用。三端生产工具/投影契约覆盖保持在前述测试内。

- [统一 tsc](../../core-typecheck-acceptance.log)：无诊断。
- [Node 六文件回归](../../core-host-acceptance.log)：188 通过、0 失败。
- [Frontier Python](../../core-frontier-acceptance.log)：24 通过、3 跳过；两项需要 Linux bubblewrap，一项需要真实 Frontier runner。`PYTHONUTF8=1` 消除 Windows GBK 解码警告。
- [合并 Python 检查](../../core-python-acceptance.log)仍包含 CL-Bench 9 项失败，全部在外部 checkout 导入 `litellm` 处失败；该日志另有一个已补齐 feedback fixture 并在上述 Frontier 单独复跑通过的用例。未安装依赖或修改外部 checkout。
- [导入模块补充回归](../../core-imports-acceptance.log)：143 项中 142 通过，`recovery rejects revoked dependencies before exposing effective state` 在 orchestration worker 的 2 秒截止期失败；单文件复核 [15/15 通过](../../core-coordinator-recheck.log)，但不据此删除首次超时记录或认定其根因。未修改生产 worker 截止期以掩盖该失败。
- [边界检查](../../core-boundaries-acceptance.log)通过。现有 Node ExperimentalWarning 为运行环境提示，不是测试失败。

## 交付决定

实现与本地功能/三端相邻轮次接线可在上述范围交付；不是所有协议的同一循环，也不是全项目测试全绿。CL Python 依赖缺口、Linux 沙箱和真实 runner 验证保留未验证。真实 provider 全链路、自主采用和父子总成本/延迟/质量净收益均未验证，不能将组件数或测试数作为收益。没有提交、合并、推送或付费实验。ARC adapter 职责拆分其余事项仍见 [§A](../deferred-research-todos.md)，本次不勾选其广义质量项。
