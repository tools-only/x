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

## 2026-12-01 第三轮：认知闭环九项问题诊断与方案（设计稿，未实现）

状态：分析与方案设计；本节未改任何代码、未跑任何测试。触发事实：用户用 `38fb301` 做了一次真实运行并报告九项问题，同时核对 `c9b1d0b..38fb301` diff 证明这些问题对应的认知子系统代码路径零改动——38fb301 是动作契约/绑定/预算与可观测性修复，没碰 observe_limit 处理、completion 语义、memory verify 生命周期、evolution 效果反馈与工具语义收益。该运行的原始产物不在本工作树；下列次数（observe_limit 4、completion done=False 连续、memory_verify_failure 16、strategy_quarantined 9、evolution 8、IndexError 3、tool_auto_read 15/auto_bound 2/bound_invocation 1/lib_invocation 7、无 level_up、max_batch 被调小）按用户报告采信，涉及归因处标注"确证（代码级）"或"候选"。

总原则（用户 2026-12-01）：**仅提供上下文而非控制**。机制缺陷（接线、崩溃、runner 误判）修机制；Agent 行为问题优先补事实呈现与调用点（affordance），不加新门禁、不替 Agent 决策。与"services support, the agent decides""unused capabilities get call points"一致。

### P1 observe_limit 段被计入 idle 提前停跑（机制，确证）

- 证据：`src/autoresearch_pi/arc_layered_e2e.py:195-210` 分类已能返回 `"observe_limit"`，但消费处 `:427-445` 只分支 acted/length/constructive，`else` 把 observe_limit 计入 `idle_segments`（上限 `MAX_IDLE_SEGMENTS=4`，`:31`）；续跑提示 `:447-459` 无 observe_limit 恢复文案。extension 侧每段撞限即 terminate（`demo/arc_layered_extension.ts:1962-1974`）。四个 observe_limit 段=整场停跑，与用户所见一致。
- 方案（runner 机制，含用户本地补丁方向）：`observe_limit` 独立分支与独立计数 `observe_segments`（上限预固定，建议 6），不入 idle；有动作/建设性段重置两个计数。续跑提示追加一行事实+既有建议语气："Observation allowance was reset for a new segment. The current STATE DIGEST and bound tool reads are in the state message; bundle further checks into ONE script and act."
- 负例：连续纯观察仍要能停（独立上限）；真 idle（整段无调用）语义不变。
- 检查：单测——observe_limit 段不增 idle_segments、第 6 个 observe_limit 段停跑、acted 段重置；真实运行看 end_reason 分布与段数。

### P2 completion_check 哑火（机制+上下文，确证）

- 证据：表达式求值仅支持 `current_frame.(state|level|step|levels_completed) ==/!= literal`（`demo/arc_layered_prelude.py:1686-1716`）；bool False 归一化后无 detail（`:1671-1683`）；结果仅入开发日志（`extension:813-815`），loopLine 只显示 check 名（`:2995-2999`）；动作后 auto-read 的 PROGRESS JSON 注入 CONTINUITY（`:1644`），agent 能看到 done:false 但零诊断；error 会 semantic_suspect（`:2946-2955`），**恒 False 无任何升级**。
- 机制方案 a（合并用户本地补丁方向）：受限 AST 求值器替换正则——允许比较/布尔运算/属性/下标/常量/`len`，命名空间仅 `current_frame`；拒绝其余调用、推导式与名称；错误报不支持的节点类型。
- 机制方案 b（事实核查，非控制）：当环境权威信号 level/levels_completed 实际变化而该 check 最近读数是 done=False，记 `completion_contradicted` 日志 + markStatus semantic_suspect + 状态回执一行事实（环境信号与 check 矛盾）。只用环境事实，无游戏解释，符合 general 不变量。
- 上下文方案 c：loopLine 扩成 `Completion: <name> (last done=False; False ×N this level)`；连续 N≥8 次 False 且其间 new_states>0 时追加一行事实："<name> has returned done=False for all N reads this level (M new states in between); no error was raised."（陈述事实；修订入口系统提示已有）。bool False 不伪造 detail。
- 负例：合法恒 False（目标确实没达成）不触发 b（只在环境信号矛盾时触发）；求值器拒绝任意调用。
- 检查：单测（AST 白名单、contradiction 触发、loopLine 计数）；真实运行看 agent 是否出现 completion check/LoopSpec 修订事件。

### P3 memory_verify 16 次失败无生命周期压力（上下文，确证）

- 证据：失败已可见——每 transition 内联 echo 带 witness（`prelude:1215-1217`），面板/演化素材的 verify 摘要已含 `k failed (witness)`（`extension:298-310`，经 `formatComponentLine:867-869` 入面板 `:3188/:3195` 与演化 activeText `:2390`）。缺口=同一规则反复失败逐条 echo（重复噪音）+无修订召唤点。
- 方案：(i) echo 聚合：同一规则第 2 次起折叠为 `[verify/<cid> failed ×k this level: <latest witness>]`，常驻字符净下降；(ii) counter≥3 的 memory 行追加修订调用点事实（指向 `reflect_component`，与 [REVIEW_DUE] 机制并存，不自动退役——退役仍是 Agent 的决定）。
- 检查：单测 echo 聚合；真实运行看同一规则重复失败次数与"失败规则被修订/退役"事件数。

### P4 evolution churn 与隔离无素材（上下文，确证）

- 证据：quarantine 面板行 generic 无原因/witness（`extension:3160-3186`）；evolution dossier（`:2395-2431`）含 header/typeCard/audit/decision window/active components，但**不含**已存在的 `formatEvolutionFeedback`（`:1176-1206`，目前只入 level review `:1285` 与 consult capBlock `:2035`），也不含本关隔离史——演化代理看不到上次演化的效果数据与已隔离策略清单，重复提议相似策略。
- 方案：(i) quarantine 行带原因+witness；`strategy_quarantined` 日志加 reason/witness 字段；(ii) evolution dossier header 区追加两行事实：`formatEvolutionFeedback(lastEvolution)`（复用现有函数——这即"evolution 效果验证"的素材闭环）+ `Quarantined strategies this level: name vN (reason), …`。约 +300 字符/轮，替代整轮重复演化。
- 不加：新的演化次数门禁（correctiveAudits<8 熔断已存在）。
- 检查：单测 dossier 含两行；真实运行看同关相似策略重复提议次数与演化轮数。

### P5 工具绑而未用（用户优先项；上下文 3 处 + 机制 1 处）

用户问"检查机制无问题时，是否给 Agent 的指令上下文有问题"——是。核查结论：调用链机制基本在工作（auto_read 15 说明绑定读数在流动），缺的是 Agent 侧的调用 affordance 与可信度：

- 证据：活跃系统提示 `demo/prompts/arc_layered_system_harness.md`（145 行全文核查）只说"Publish a reusable read-only @tool"（116/123/129 行），**没有任何已发布工具的调用语法、自动验证/挂载/绑定/动作后代读机制的说明**；mount 回执有完整说明但一次性（`extension:1950-1951`"callable directly as name() or bound tool"），长对话/压缩后丢失；STATE DIGEST 与 tool_outputs 预览 `repr(value)[:300]` 截断（`prelude:1787`、`:130-167`），大 board-state 读数显示不全→不被信任→手工重扫；面板 tool 行=全文 body，无"如何调、是否绑定"（`extension:867-869`）；`bindPublishedOutputs` 在关卡 `reset_history` 后空史时 `trial_at(len(history)-1)`=`trial_at(-1)` 必败（`prelude:1468-1490` 显式拒绝非法下标）→**关卡开头发布的工具绑定失败**（机制缺陷，tool_auto_bound=2 的候选解释）。
- 方案：
  - (a) 系统提示 python 工具节追加 Published tools 合同 3-4 行（通用、无玩法）：顶层零参只读函数即发布；runtime 自动验证/版本/挂载；之后可在 python 里直接 `name()` 调用或作为同名工具调用；绑定的 state tool 读数每次行动后自动注入 STATE DIGEST。常驻 +~300 字符，替代丢失的一次性回执。
  - (b) digest/tool_outputs 预览上限 300→1200，截断时标注 `…[+N chars; call <name>() for full]`。上限 +~900 字符/turn，替代一次整段重扫（一个 cell+输出远大于此）。
  - (c) 面板 tool 行尾缀事实：`(call: name(); bound: yes|no; L<k>: ok/inv)`——漏斗数据 `layer2Snapshot:1219` 已有，挪到行上。
  - (d) 机制修复：空史时不调 `trial_at(-1)`，推迟到本关首个 history entry 后再试绑定（或以当前帧 trial）。
- 检查：单测（空史发布→首 entry 后绑定成功；截断标注）；真实运行预固定漏斗口径：每关 (bound_invocation+lib_invocation)/python cells 相对 38fb301 上移，published→bound→auto_read→自主调用各级计数。

### P6 IndexError "list index out of range" ×3（候选定位+防御）

- 证据：全链核查后唯一裸索引的 agent-facing helper 是 `frames_of(step)`→`_H[step]`（`prelude:502-504`）；`trial_at` 有自定义消息（`:1468-1490`）、`branch_probe` 有守卫、`_forecast` 捕获 BaseException（`:981-994`）。`reset_history` 在关卡开始清史，旧 step 号全部越界，与"动作/契约处理中 3 次"场景吻合；但 agent 自写 cell 的索引错误报同样消息，无运行产物不能定论。
- 方案：`frames_of` 及同类按 step 取史的 helper 显式 bounds-check，错误消息报有效范围与"history resets at level start"（错误信息即上下文）；不吞异常。若用户提供任一 traceback 行可定论归因。
- 检查：单测越界消息；真实运行中该泛型消息归零（变为可诊断消息或消失）。

### P7 length_truncation 1 次与零星 no-op（不动）

38fb301 的动作契约护栏在生效（126 次 same→个位数 no-op）。按"不把调用频次当任务奖励优化"原则只记录，不加机制。

### P8 停在 L2、29 新状态无 level_up（综合指标，不单修）

是 P1-P5 的下游合成结果（早停+无可信过关信号+工具收益未落地）。不针对具体关卡做任何调整（general 不变量）；作为验收指标：level_up 事件、每关新状态曲线、completion 与环境信号一致性。

### P9 max_batch 自缚（上下文优先；护栏列为用户选项）

- 证据：cap 来源=Agent 自己的 `LoopSpec.max_batch`；38fb301 已加 `action_batch_limit` 遥测（global/declared/effective/source，`extension:2969-2978`）但只进开发日志；系统提示一次性渲染 "At most 16 actions per call" 与实际有效 2 不一致；超额拒绝回执只说数字不说来源。
- 方案 A（推荐，纯上下文）：拒绝/截断回执与 loopLine 带来源与修改入口："batch capped at 2 by your orchestration LoopSpec (global 16); revise the LoopSpec to change it."、loopLine 加 `batch≤2 (LoopSpec)`。可证伪点：Agent 看到来源后是否自行修订。
- 方案 B（用户本地补丁方向，属控制）：adapter policy 下限 `max(declared, 4)`，回执说明被抬升的事实。与"仅上下文"原则有张力，需用户决定；建议 A 先行，真实运行两轮仍自缚且损失进度再升级 B（预先声明）。

### 验收协议与顺序

- 本地（功能+接线）：每项新增/修改单测与现有回归（Node layered 全套 + 相关 pytest）；全部通过才提交。本地测试不证明 provider 行为。
- 真实运行（需用户授权预算）：同 provider/model/config 对照 38fb301，预固定指标——observe_limit 段数与 end_reason、completion 修订事件、verify 重复失败与修订事件、quarantine 重复提议、工具漏斗比、该 IndexError 消息计数、max_batch 自愈事件、level_up/新状态曲线、父子总 token/墙钟。
- 建议实现顺序（小步提交）：P5d+P6（接线与防御）→ P1（runner）→ P2a/b/c → P5a/b/c → P3 → P4 → P9A。用户本地补丁三项对应：P1（observe_limit 不计 idle+恢复）、P2a（表达式支持）、P9B（下限，作为选项待定）。
- 常驻成本合计（上限估计）：系统提示 +~300 字符；每 turn digest +~900 字符上限；loopLine/面板行 +~100 字符；dossier +~300 字符/轮；P3 echo 聚合为净减。每项都有进入回路的位置、替代的工作与反馈信号（上文逐项），无悬空产物。

### 2026-12-01 讨论修订（用户决定，设计稿）

讨论轮（Duck/Continual Harness 机制对照后）用户追加三项决定；均为设计修订，未实现。

1. **观察限额 4→8（随 P1 批次实现）**。harness profile 的每 turn 观察额度与每 cycle 额度默认值由 4 提到 8：`demo/arc_layered_extension.ts:3497-3498` 的 env 默认与 `:1954` 的回退值，保持现有耦合（cycle 默认=turn 默认），`ARC_LAYERED_MAX_OBSERVE_CALLS` / `ARC_LAYERED_MAX_OBSERVE_CALLS_PER_ACTION` 覆盖入口与非 harness 默认 2 不变。参照：Duck 未行动上限 12；原 4 偏紧，叠加 P1 误计 bug 时"撞限"被放大成整场停跑。成本边界：单决策 token 上限随之升高，属用户知情接受的交换；FINAL observe 警告与 cycle 终止语义不变。验收加记每 turn 实际观察次数分布的前后对照。

2. **P5e（新增）：重复观测行为回传给 Agent 本人**。确证（代码级）：检测已存在——非行动观察 cell 规范化为 skeleton 并留存最近 12 条源码（`extension:1777-1789`），`cognitiveCore.recordObservation` 对同 skeleton 连续≥2 次返回触发（`demo/layered_cognitive_core.ts:48-59`）；但信号只置 `pendingObservationOffload` 供 observation_offload 演化边界消费（每关至多一次、仅在无活跃 state tool 时，`extension:2847-2878`），**任务 Agent 的上下文里没有任何该行为的摘要**——证实用户猜测：Agent 运行中无法感知"我在重复观测"，无从据此修订自己的 prompt/工具决策。方案（纯事实回执，不拦截不降额）：(i) 触发时在该 python 调用 resultText 追加 `[repeat observation ×N this level: an equivalent read-only scan ran before; publish it as a named zero-arg function to get its digest auto-injected after each action]`；(ii) 对称分支——活跃绑定 state tool 存在时的重复扫描今日被 `:1787` 清零、零反馈（正是"绑而未用"现场），改为计数并回执 `[repeat observation ×N while bound tool <name>() is active; its digest is already in the state message]`（core 返回结构化 {offload, repeats}，不改 offload 门限语义）；(iii) 遥测 `observation_repeat` {count, has_state_tool, level, step}，真实运行量化"回执→发布/调用"转化。负例：首次观察、不同 skeleton、行动 cell 不触发；offload 演化路径不变。

3. **P5a 扩展：全组件"创建+使用"合同（不止 tool）**。系统提示为每类组件同时给出创建方式与使用方式（及何算使用），通用措辞、无玩法内容，约 6-8 行：tool（写顶层零参只读函数即发布→`name()` 或同名工具调用；绑定读数每次行动后自动注入 STATE DIGEST）、skill（`reflect_component` 定义→行动前 `read_component` 读取）、memory（定义+verify→每 turn 活注入面板；反例累积时经 reflect_component 修订/退役）、subagent（定义→`consult(name, question)`）、prompt（定义→活注入）、orchestration（LoopSpec→loop pass 消费 goal/completion_check/max_batch/state_tool；修订即生效）。面板侧（并入 P5c）：SKILL 行已带 `(read_component)` 后缀（`extension:3201`），补 TOOL 行调用后缀与 SUBAGENT 行 `(use: consult("name"))` 后缀；memory/orchestration 已有活注入与 loopLine，不加。常驻成本修订：系统提示增量上限 +300→+~700 字符；替代物=一次性 mount 回执在长对话/压缩后丢失导致的摸索与误用。合同措辞与 AGENTS.md 反射组件契约的采用计量口径一一对应（bound_invocation/read_component/consult/live injection），不新增口径。

实现顺序不变：第 1 项并入 P1 批次，P5e 与 P5a 扩展并入 P5 批次；P5 批次单测增加重复观测回执双分支与提示块渲染检查。

## 2026-12-01 第三轮实现（P5d+P6 → P1 → P2 → P5a-e → P3 → P4 → P9A）

状态：九项方案中列入实现顺序的七批已按小步提交完成（[76ac906] P5d+P6 → [b5cece8] P1+观察限额 8 → [a1331cc] P2a/b/c → [8e8e25e] P5a-e → [ae3176f] P3 → [a0d88fc] P4 → [f6b017c] P9A），每批先写失败测试再实现；P7/P8 按设计不实现。真实运行验收（预固定指标对照 38fb301）未做，需用户授权预算。

### 各批实现要点

- P5d+P6：`frames_of` 及同类按 step 取史 helper 显式 bounds-check，错误消息报有效范围与"history resets at level start"；关卡开头发布的工具不再 `trial_at(-1)`，推迟到本关首个 history entry 后再试绑定（level-change bind 回归保留）。
- P1（runner 机制）：`observe_limit` 在 `arc_layered_e2e.py` 消费处独立分支、独立计数 `observe_segments`（上限 6，预固定），不入 `idle_segments`；有动作/建设性段重置两计数；续跑提示追加观察额度重置事实与"合并为一段脚本并行动"的建议。观察限额随讨论修订 1 由 4 提到 8（env 默认与回退值，覆盖入口不变）。
- P2：受限 AST 求值器（比较/布尔/属性/下标/常量/`len`，命名空间仅 `current_frame`）替换正则；环境权威信号与 check 读数矛盾时记 `completion_contradicted` + semantic_suspect + 状态回执事实行；loopLine 扩为 `Completion: <name> (last done=False; False ×N this level)`，连续 N≥8 且其间有新状态时追加事实行。
- P5a-e：系统提示为六类组件给出创建+使用合同（通用措辞，约 8 行）；digest/tool_outputs 预览上限 300→1200，截断标注 `…[+N chars; call <name>() for full]`；面板 tool 行加 `(call: name(); bound: yes|no; L<k>: ok/inv)` 后缀、subagent 行加 `(use: consult("name"))`；重复观测双分支回执（未绑定时提示发布 zero-arg 函数；绑定时提示 digest 已注入）+ `observation_repeat` 遥测。
- P3：同一规则第 2 次起 verify 失败 echo 聚合为 `[verify/<cid> failed ×k this level: <latest witness>]`；counter≥3 的 memory 行追加指向 `reflect_component` 的修订调用点事实（不自动退役）。
- P4：quarantine 面板行与 `strategy_quarantined` 日志带 reason/witness；evolution dossier header 追加 `formatEvolutionFeedback(lastEvolution)` 与本关隔离策略清单两行。
- P9A（方案 A，纯上下文）：`setMaxActionsPerCall(limit, source?)`；`source === "LoopSpec.max_batch"` 时拒绝消息改为 `batch capped at <n> by your orchestration LoopSpec (global <N>); revise the LoopSpec to change it.`，loopLine 追加 ` | batch≤<n> (LoopSpec)`；global 来源时消息与 loopLine 完全不变（负例已测）。`[env]` 行经 stop_reason 自动携带新消息。方案 B（下限抬升，属控制）未实现，按设计留给用户决定。

### 执行裁决（rulings）

- 旧 "resets after binding" 契约废除：绑定 state tool 后重复观察计数清零的旧行为正是"绑而未用"零反馈现场；改为双分支回执（P5e 修订 2），offload 门限语义不变。代价：若绑定的 digest 不足以替代扫描，回执会低估重复成本——由 `observation_repeat` 遥测在真实运行检验。
- minimal 提示变体（arc_layered_system_minimal.md）不加组件合同块：该变体服务于最小上下文对照臂，加块破坏对照唯一差异。代价：minimal 臂上 Agent 仍无调用 affordance，属对照臂预期。
- verify 失败回执每次 repeats≥2 触发而非仅首次聚合：回执进入的是该次 python 调用的 resultText，逐次可见优于只在面板可见；字符成本由聚合抵消。
- P5b digest 预算增量按 1200 上界核算（9150 字符界面预算内），负例含 digest 满额与 tool_outputs 双满场景。
- P3 聚合用 per-level 计数器，无显式清零钩子：复用 level change 既有重置路径；旧行格式仅第 1 次失败保留全 echo，`extension` 旧断言（:1348 区域）按新格式更新。
- P4 quarantinedStrategies 由 Set 改 Map（name→{version, reason, witness}）以支撑行渲染；dualAudit evolution 字段在无 lastEvolution 时为 null，dossier 行据此省略；两路径（corrective/pending recovery）行尾语保留。
- P9A：`batchLimit` 声明先于 `setMaxActionsPerCall` 调用（GREEN 首跑 TDZ ReferenceError 101 failures 后修正）；fake python 的 `setMaxActionsPerCall(n)` 忽略第二实参，既有 source 断言不受影响。
- 提交 [8e8e25e] 缺 Co-Authored-By 尾行（工具限制会话中的遗漏）；未推送，不影响代码内容，不 amend 已有提交链。

### 本地验证产物与证据边界

- Node（分批，`--test-concurrency=1`）：extension **149/149**（[c7-green-ext](../../runs/2026-12-01-layered-repair-local/c7-green-ext.log)）、python **97/97**（[c7-green-py](../../runs/2026-12-01-layered-repair-local/c7-green-py.log)）、archive+context+inventory+reasoning **11/11**（[c8-reg-a](../../runs/2026-12-01-layered-repair-local/c8-reg-a.log)）、components+win_anatomy+action_contract+tool_lifecycle **29/29**（[c8-reg-b](../../runs/2026-12-01-layered-repair-local/c8-reg-b.log)）、loop+core **21/21**（[c8-reg-c](../../runs/2026-12-01-layered-repair-local/c8-reg-c.log)）——layered Node 合计 **307/307**。RED 证据：每批首个失败运行见 c1-c7 red 日志。
- pytest（分层子集）：experiments+budgets+evolution **33/33**（[c7-pytest](../../runs/2026-12-01-layered-repair-local/c7-pytest.log)）；加 `test_pi_external_benchmark_native.py` 复跑 **98 项中 33 失败**（[c8-pytest](../../runs/2026-12-01-layered-repair-local/c8-pytest.log)）。该文件与其测的 `demo/pi_task_local_*.ts`、Auto-Research 路径自 2026-10-07/09 快照后未被本分支触碰（`git log` 核验：本分支七提交仅改 arc_layered_* 与 layered_cognitive_core 文件）；失败模式（`task-local-checkpoint-v1`、`Active task-local Pi tools`、subagent-invocations.jsonl 缺失等）指向 Auto-Research deprecated 快照与测试期望的既有漂移，属全仓 pytest 已知挂起范围（AGENTS.md：全量 pytest 挂起且大面积失败，不要跑全量）。本分支改动前该文件同样失败，未逐一复跑基线——此为本次验证的未决项，不影响分层路径结论。
- 全链路可达、自主采用、净收益：**未验证**。真实运行（步骤 8/验收协议：observe_limit 段数与 end_reason、completion 修订事件、verify 重复失败与修订、quarantine 重复提议、工具漏斗比、IndexError 计数、max_batch 自愈事件、level_up/新状态曲线、token/墙钟对照 38fb301）需用户授权预算后执行。提交未推送（仅 38fb301 那次经用户授权推送）。
