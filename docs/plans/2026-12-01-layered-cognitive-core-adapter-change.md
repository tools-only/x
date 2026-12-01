# 分层认知 Core 与环境 Adapter 闭环变更记录

日期：2026-12-01。状态：实现，真实行为评估待做。基线：`f4fd082`（`codex/qwen27b-cognitive-harness`）。遵循 [开发流程](../development-workflow.md)；本记录仅说明本次后续闭环实现及其证据，不把历史设计或单测当作真实 provider 结果。

## 问题与命题

- 失败/机会：此前第三方 Qwen/ARC 轨迹与 [系统性诊断](2026-11-30-qwen27b-cognitive-harness-systemic-optimization.md#第一章-完整-17-个问题背景观测数据与代码级根因定位)记录了重复扫描、工具发布后未绑定/复用、观察撞限、无效动作重复、策略散文改写以及 Evolution 超时后的修复断链。轨迹是历史诊断；本次改动尚无新真实轨迹。
- 窄命题：在代理自行发布符合约定的只读零参工具、重复观测或遭遇单态停滞时，机械绑定、近因反馈和事件驱动恢复能减少下一次有效行动前的额外决策及重复取证，而不会突破现有版本、预算和环境权限。
- 减少的负担：省掉工具发布后的单独绑定手续，将已执行动作的工具读数放回下次状态消息；对相同状态中已观测无效的动作减少重复执行；将超时修复机会留到下一真实动作边界。
- 适用与合理不使用：未验证、需要参数、写入环境或无可用结果的工具不得自动绑定；随机环境应关闭确定性无效动作跳过；未发生重复扫描、停滞或超时则无需对应闭环。若后续正常运行没有实际创建/读取工具、不能缩短重复取证，或损害任务质量/总成本，则命题未获支持。
- 范围：本次修改 `demo/arc_layered_*`、环境适配接口与相关测试；不改冻结的旧 ARC 路径。没有授权付费真实 provider 运行。

## 设计与成本

- 选择：`layered_cognitive_core.ts` 负责领域无关的结构事件、绑定资格、配额事务与停滞状态；`layered_env_adapter.ts` 和 ARC 实现承接物理配额、提示文字与状态渲染。复用既有 Python 工具发布、组件版本存储、LoopSpec、consult 和状态消息路径。当前扩展里仍保留旧阈值和边界分支，不能据此声称已完成全路径零超参数迁移。
- 生命周期：Agent 自行编写并发布函数；runtime 验证/版本化、试运行后依返回结构机械绑定；LoopSpec 选用绑定，动作后只读调用，将结果送入下次状态；后续动作及工具调用日志构成反馈。失败或语义可疑时停用活跃绑定并保留修订入口。观察撞限先推荐重框，同态再次停滞时在适配层单关额度内调用同模型只读 consult；新内部态重置停滞升级。超时且无变更时保留修复额度，下一真实动作边界再试。
- 首次获益路径：Agent 仍需决定创建工具及环境动作；已去掉符合约定工具的二次绑定决定，并通过自动只读结果展示减少重复查询。机械绑定不等于 Agent 自主采用。
- 常驻成本：新增状态末尾近因区及提示字符、动作后的只读工具调用和可选 host reframer 子调用。额外模型调用只在满足停滞及既有授权/额度时发生；这些 token、延迟和父子成本尚未实测。没有新增独立管理 worker。
- 权限/版本/环境：仅从已发布且活跃的零参只读工具推断角色；使用现有组件版本和执行接口，动作仍走 `submit_actions`。不读取游戏源码，不向 Pi 游戏上下文注入开发流程。确定性跳过保留 `force=True` 绕过路径。
- 放弃/恢复：失败的工具标记语义可疑，Evolution 超时不提交有效修复额度；重框受 adapter 的单关额度约束。环境历史与已用动作预算不可回滚。

## 运行前实验协议（待授权执行）

- 目标证据：先验证生产 runner/bridge/Pi/实际动作/后续父轮的全链路，再验证普通真实模型运行的自主采用，最后判断净收益。当前只完成本地功能检查。
- 对照变量：同一模型与 provider，在相近初态、动作预算下对照 `f4fd082` 与本分支；记录期间其他配置差异。优先短探索运行确认“重复扫描→自行发布→实际使用”可判定，再预注册独立确认样本及顺序；目前样本数、任务和种子尚未确定。
- 模型与环境：真实 provider/ARC 配置、推理设置与运行引导尚未授权和固定；不得以脚本 provider 或 mock ARC SDK 的观察代替真实自主采用。
- 预算/停止：运行前由用户授权付费预算，并固定墙钟、动作、父子模型开销与失败停止规则；取消、超时和未完成流计入样本。当前无付费运行预算，故无运行数据。
- 主要指标：任务成功/新内部态、无效动作、首次有效行动延迟、重复扫描、工具发布→绑定→显示→后续实际使用漏斗，以及父子总 token/费用/延迟；若任务质量下降或总成本上升超过运行前确定的容忍范围，则不能称净收益。比较阈值须在运行前固定，不能事后挑选。
- 负例：无重复观测、只读工具试运行失败或空输出、工具跨关语义漂移、随机环境、被 `force` 覆盖的已知无效动作、主动重框、Evolution 超时且无变更及耗尽重框/修复额度。
- 遥测：已有 `tool_auto_bound`、`tool_auto_read`、`host_reframer`、`evolution_recovery_boundary` 等日志可跟踪接线；还需真实轨迹核对展示、行动变化、合理不使用和管理开销。当前没有父子 token/费用对照材料。

## 实现与验证

- 实现入口：[Core](../../demo/layered_cognitive_core.ts)、[Adapter 合约](../../demo/layered_env_adapter.ts)、[ARC Adapter](../../demo/arc_env_adapter.ts)、[扩展](../../demo/arc_layered_extension.ts)、[Python 动作入口](../../demo/arc_layered_prelude.py)及[状态模板](../../demo/prompts/arc_layered_state.md)。扩展以 `auto-bindings.json` 持久化推断绑定，LoopSpec 消费绑定，动作后只读刷新 completion check 和首次绑定的 state tool；状态末尾注入近因区。绑定要求匹配的成功试运行并排除直接动作调用；这不是任意 Python 函数纯度的形式证明。Observation offload 的工具清单不暴露 `reflect_component`，并检查阻断的调用；策略失效限制散文重写。
- 审查后的针对性修复：新增工具在动作所在调用内发布时，由后续父轮同步只读刷新，避免首条状态消息漏掉 digest；同态无效动作跳过还核对可用动作集；失败的宿主 reframer 不扣成功额度，可在同一停滞期及现有 consult 额度内重试。复核恢复记账：`runBoundaryEvolution` 只返回 outcome，不自行提交配额；普通修复由 `runCorrectiveEvolution` 记账，pending 恢复由动作边界分支记账，两条路径不嵌套，不存在同次恢复双计数。演化恢复在超时熔断上限处仍消费 pending 标记，但不会再运行修复；该边界保留现有熔断语义，尚未在真实链路验证。
- 本地回归：`node --experimental-transform-types --test --test-concurrency=1 tests/arc_layered_extension.test.ts tests/layered_cognitive_core.test.ts tests/arc_layered_python.test.ts`，最近一次运行 **237/237 通过**（Node 内建 test runner；测试模拟/fixture，非真实 provider 或真实 ARC 运行）。包含首次观察撞限推荐、再次同态撞限的重框升级、工具绑定及首次读数、宿主失败重试、超时恢复及确定性无效动作跳过/强制绕过。
- 机会漏斗：测试证实特定 fixture 的发布/绑定/调用路径；真实运行的机会总数、Agent 自发创建和实际采用、合理不使用与后续行动变化均未知。
- 语义和连续性：单测可核对给定模拟结果的路由；真实跨关工具正确性、压缩后的认知连续性及下一动作因果贡献未验证。
- 成本与任务：无本次真实运行结果或父子 token/费用/墙钟对照；新增近因文本、只读调用及可选 consult 可能增加成本。
- 协议偏离：这次先实现多条相互关联的机械闭环，再统一进行本地回归；它不能独立归因某一机制的任务收益。设计原文中的全面预算迁移、全部意图专用 prompt/白名单以及旧阈值清除尚未达到，不宣称完整实现。

| 证据层级 | 状态 | Provider / environment | 产物及结论边界 |
| --- | --- | --- | --- |
| 功能正确 | 通过（所测路径） | Node test runner，模拟/fixture | 237/237；只说明给定输入下的组件及扩展行为 |
| 全链路可达 | 未验证 | 生产 runner/bridge/Pi 与 ARC 未跑 | 无真实后续父轮及动作链路证据 |
| 自主采用 | 未验证 | 真实模型/provider 未跑 | 无无脚本引导的创建、调用及后续决策证据 |
| 净收益 | 未验证 | 真实 provider/ARC 对照未跑 | 无任务质量、父子总成本与延迟对照 |

## 交付决定

保持实验实现状态；所测代码路径可运行，但完整链路、真实自主采用及净收益仍待验证。下一项可证伪检查是在授权的预算内观察普通运行中 Agent 是否自行创建工具，并核对动作后的读数确实出现在后续父轮、改变取证/动作，同时与 `f4fd082` 的重复取证及总成本比较。相关 [Adapter 职责边界与认知连续性待办](../deferred-research-todos.md#A-ARC-adapter-职责边界主要待办)仍开放，本地测试不将其勾为完成。

## 2026-12-01 后续故障诊断与修复

状态：代码修复与本地回归完成；独立审查因服务端 HTTP 503 中止，未形成完整结论；真实验收待做。用户已要求提交并推送当前修复。

- 真实问题：用户报告每次两动作限制、RESET/重复动作 churn、坐标动作不可用、零 board-state 工具采用及整场超时。41 次 RESET、126 次 `same` 是用户提供的观察；对应本次实验原始产物未在当前工作树找到，不能将其归因到已定位的代码分支。`same` 表示同一前态/动作的历史结果一致，并不等于无变化；无效比例必须按实际前后状态、动作及 reset 事件分别核算。
- 范围与命题：先修复可用合成环境重现的接口/接线错误：坐标标签和原始动作别名应走同一规范动作路径；已声明 RESET 策略应真正生效；TASK/Evolution 发布零参只读函数后应在保护执行中验证并接入读数；重复扫描事件仅由真实新调用产生；入口应转发已配置预算并准确报告 deadline。无新玩法分析、外部模型、worker 或付费运行。
- 配置事实：生产每次动作上限默认 16；2 可来自 Agent 创建/恢复的 `LoopSpec.max_batch`，dossier 的旧 `max_batch` 字段还可能只是观测统计。segment 的时间/token 边界不负责缩小动作批量。整场 `wall_seconds` 默认 3600 秒、跨 segment/session 共用；summary 同名字段是清理后的耗时。`benchmark_only` 同时关闭多种预算，不能当成只去掉 wall 限制的办法。
- 已定位的断点：TASK 自动绑定要求 `trial_at` 的成功记录，但 TASK 无权调用它，旧 fixture 手写记录掩盖了路径不可达；Evolution 发布也没有走同一自动绑定入口。观察重复记录在 `before_agent_start` 重读最后脚本，既能误计渲染，也会漏掉同段内的重复调用。Offload 只传去掉空白的 skeleton，丢失可复用 Python 源码。另有坐标字符串未拆参、ACTION6/MOUSE 的 no-op key 不统一，以及 RESET 策略字段未完全传入执行层。
- 生命周期与成本：发布后 runtime 复用隔离只读 evaluator 做一次当前前缀试运行，日志 `tool_auto_trial` 单列宿主验证及计算成本；合格结果进入持久绑定，后续动作读数进入父轮。它替代二次手工绑定，不计作 Agent 自主调用；失败/不支持结果不绑定，依赖仍由 Agent 修订。重复观察只由实际调用推进，保留原脚本给同模型 Evolution；绑定或换关清理过时机会。
- 运行前检查边界：全部使用本地 Node/Python、真实 WASI kernel 与合成 bridge/fake kernel，不启动 ARC/provider。先见回归失败，再单因素修复；负例包括 acting helper、不可用动作、状态可用动作变化、强制绕过、GAME_OVER 恢复、显式确认 RESET，以及无重复扫描仅重复渲染。
- 初始复现：`tests/arc_layered_tool_lifecycle.test.ts` 的 TASK 自动绑定和纯渲染误计用例均按预期失败；acting helper 负例通过。新增 Evolution 发布用例在断开共用绑定入口时按预期失败，恢复后四项通过。真实 kernel 动作合同首次 7 项中 5 失败、2 个确认/死亡恢复负例通过；runner/launcher 首次 22 项中 16 失败、6 通过。两动作上限的来源遥测缺失和超过 300 字符的 board-state 验证结果丢失也有失败复现。

### 本轮实现与检查边界

- 动作入口：坐标标签（大小写及空格）拆成 action/x/y；原始 ACTION 别名先规范到同一标签，历史、replay 与 no-op key 共用。TypeScript 在每次 bridge 调用前以当前可用动作集拒绝不可用动作，保留可恢复回执，不消费环境动作。原有 `force` 只能覆盖 no-op 等策略检查，不能突破环境可用性。
- RESET：执行 Agent 已声明的 `avoid_unless_dead` / `confirm_only`，将 `discovery_followup_min` 传入 kernel 并实际比较；显式确认、GAME_OVER 和 replay 保留原有通路。它们是本地/Agent 策略，不能称作 ARC SDK 的统一要求；`confirm_full_reset` 也不能覆盖真实环境已经隐藏的 RESET。
- 批量与 segment：默认每次上限仍为 16；只有 Agent 的显式 `LoopSpec.max_batch` 可进一步缩小。`max_actions_per_pass` 只结算 pass，segment 不注入每次动作限制。新增 `action_batch_limit` 在生效配置变化时记录全局、声明值、有效值与来源，进入开发诊断日志，替代从报错/统计倒推配置；没有额外模型调用或父轮手续。dossier 的最大已执行批量改名为 `observed_max_batch`。
- 工具生命周期：TASK/Evolution 共用发布后的只读自动验证，使用真正的 kernel trial 结果，按类型识别非空字典与布尔 done。300 字符仅为预览，宿主类型化数据另有 16,384 字符上限，超过该上限或非 JSON 结果不自动绑定，显式声明 state tool 的旧入口仍保留。它不是任意 Python 函数纯度证明；失败保留 Agent 修订入口。自动验证不计自主采用，额外成本是一轮本地 kernel 调用，无新增 provider 调用；其指标记录在 `tool_auto_trial`，后续宿主读数仍单列 `tool_auto_read`。
- 观察闭环：只在成功执行的非行动 Python 观察中记事件；同一次观察的重复状态渲染不增加计数，同轮真正重复调用可触发；offload dossier 保留原始可执行源码。它替代去空白 skeleton 的手工重建，不添加新的玩法分析。
- 预算入口：保留 3600 秒默认整场 wall budget，API `wall_seconds=None` / module CLI `--no-wall-limit` 只关闭该 deadline，动作/token/idle/segment 预算保持；与 `--wall-seconds` 互斥。launcher 转发显式预算及 idle/output/cache/session 配置；`benchmark_only` 与会被其丢弃的显式有限预算冲突时在凭据读取和启动前报错。`kernel.prompt` 纳入已有 deadline 分类和清理，CLI segment 默认与 API 的 1,000,000 秒一致。实际游戏无对应本次日志，不能据此断言用户所报所有截断都由 wall 导致。
- 回归中的契约校正：早期扩大检查 248 项中 242 通过、6 失败。两项旧绑定 fixture 补真正 kernel 已产生的类型化 output；offload fixture 允许宿主自动尝试验证，但保留双状态语义校验断言；历史报告期待规范标签 UP；两个图变更 fixture 现在声明它们原先偷偷接受的 LEFT/RIGHT。没有删除或放松原有语义/因果断言。
- 环境：初次全 layered 检查 289 项中 288 通过，唯一失败为 `Pi Chat Completions serialization preserves tool pairing after projection` 找不到 worktree 相对 `node_modules`。已核实共享 Pi 两包均为 0.87.0，再按 AGENTS.md 补此 worktree 的 junction；原失败日志保留，未安装或升级依赖。删除工作树前必须先用 `cmd /c rmdir node_modules` 仅移除 junction，不能递归删除其共享目标。
- 重启恢复：新增真实 kernel 用例复现已完成 discovery 后的硬重启会丢失 RESET 暂停。宿主现保留最近返回的 `active_discovery` 快照，经已有历史恢复请求送回 kernel；正常 RESET 会清空快照。它仅延续已生效控制状态，不重算派生分析、不回滚环境、不增加 provider 调用；成本为一个小对象及既有 kernel 请求的附带序列化。动作/工具针对性回归 13/13 通过。若硬中断发生在同一个尚未返回结果的 acting cell 中，最近快照可能落后于新动作，此路径仍未验证。
- 仍有边界：`extension_env` 最后覆盖设置、而顶层 run-config 记录入口参数的既有不一致未做大范围重构。真实 RESET 频率、有效/无效动作比例和普通模型工具使用漏斗均待对应原始运行产物与授权真实实验。

### 本地验证产物与审查边界

- Node：`node --experimental-transform-types --test --test-reporter=tap --test-concurrency=1 tests/arc_layered_*.test.ts tests/layered_loop.test.ts tests/layered_cognitive_core.test.ts` → **290/290 通过**，30.962 秒。覆盖全部 layered ARC TypeScript 测试及 LoopSpec/Core，包含追加的硬重启恢复用例；[最终完整日志](../../runs/2026-12-01-layered-repair-local/node-tests-final.log)，[补 junction 后的 289 项日志](../../runs/2026-12-01-layered-repair-local/node-tests-pinned.log)，[缺 junction 的首轮日志](../../runs/2026-12-01-layered-repair-local/node-tests.log)。
- Python：`python -m pytest tests/test_arc_layered_budgets.py tests/test_arc_layered_evolution.py tests/test_arc_layered_experiments.py tests/test_pi_kernel.py -q --tb=short` → **53/53 通过**，6.00 秒；[完整日志](../../runs/2026-12-01-layered-repair-local/python-tests.log)。
- 提交前复跑：同一 Node 命令 **290/290**，31.679 秒；同一 Python 命令 **53/53**，6.04 秒，分别见 [Node 日志](../../runs/2026-12-01-layered-repair-local/node-tests-prepush.log)与 [Python 日志](../../runs/2026-12-01-layered-repair-local/python-tests-prepush.log)。独立审查在 API HTTP 503 后终止，未报告经过完整验证的发现，不能记作审查通过。
- 环境：Windows/Node 内建 test runner、CPython pytest、固定 Pi 0.87.0、真实 WASI kernel；动作环境为合成 bridge，Evolution 为本地确定性 stream response，runner 使用 fake kernel/clock。没有启动真实 provider/ARC。

| 证据层级 | 本轮状态 | 结论边界 |
| --- | --- | --- |
| 功能正确 | 所测路径通过 | 290 Node + 53 Python；新负例及真实 kernel 发布/绑定/读数/已返回 discovery 恢复路径通过 |
| 全链路可达 | 未验证 | 未执行生产 runner/bridge/Pi/provider/真实 ARC 的完整闭环 |
| 自主采用 | 未验证 | 宿主验证、绑定和自动读数均不能计作 Agent 自主调用；本地模拟 Evolution 不代表真实自主发布 |
| 净收益 | 未验证 | 无 matched/独立真实对照，没有重算 churn、工具对行动贡献、父子总成本或延迟净收益 |
