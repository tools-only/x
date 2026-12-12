# 单 session 自进化闭环：真实运行驱动的连续改进

## 问题与命题

用户授权：三个创新点（自进化 kernel、科学方法 L4/L5 转化、ReAct/CodeAct 推理卸载）与真实运行现象对齐；只限单任务 session。GLM-5.3-flash，最多 10 次迭代，无 token/模型调用总预算，单 run 3600 秒；不添加任务规则或采用阈值。基线为 4edd0ed 加当前已存在的 tracked 工作树修改，保存完整快照及逐文件 hash。当前主工作区与目标主分支均有其他会话未提交改动，因此在 session-closed-loop 隔离工作区实验，不覆盖它们。

最新已完成运行：
- /tmp/fe-cognitive-entry-10-4edd0ed-20261211-r3/01-full：7 evaluated，44 calls，772085 tokens；22 python_eval、1 read_component，无 subagent/orchestration publication。best 102.40，单次分数有明显噪声。
- /tmp/fe-method-ablation-20261211-no-timeout/method_on：10 evaluated，73 calls，1396395 tokens；30 python_eval、2 read_component、3 read_process_evidence，无 subagent/orchestration publication。best 61.19。
- /tmp/fe-method-ablation-20261211-pilot/method_off：10 evaluated，36 calls，544494 tokens；1 orchestration publication，下一轮行为受 terminal-hold 指令影响，后回滚。重新检查源码发现同时改变了 planMethod 和 evolveOn，纠正旧报告“仅一个键”的描述。

系统差距：kernel 的发布/版本/试用/恢复已有真实证据，语义采用与收益不能从曝光推断；L4 方法通常仅注入文字，L5 能编写完整控制流但未观察到积极研究编排；主循环承担全部 Python 实验，无隔离研究。consult 已存在但须先定义 subagent，且仅一次探针；它不是无法创建的死链。任务/演化共用组件存储，但研究→组件→编排→后续行动的调用说明不完整。

## 设计与成本

候选 A（先试）：修复现有机制的可执行发现链。入口明确缺少 subagent 时用 reflect_component 定义，然后 consult；L4 作为技能切片传给研究，L5 用已有 runAgent/runTool/step 串接，研究结果回到主环作决定。默认 workflow 被显示为可 read_component，但实际不在 store，因此该读取会失败；补齐这个真实读取分支。按需源码附现有 ABI，避免常驻全文和新增原语。

候选 B（后续独立因素）：仅在研究实际被选择却无法完成时，推广 consult 的单探针为同一隔离 Python 会话中的多轮研究，沿用父子总预算/权限。候选 C（不选）：播种方法专用 subagent、强制 L5 创建或新增研究注册表；会混淆自主设计，扩大系统面。

第一轮窄命题：真实任务 Agent 能从现有入口发现并读取实际默认 workflow，使用已有定义/委派路径把方法转成执行；若仍只有曝光，没有自主选择或行动改变，则命题不成立，保持实验状态，不以测试通过升级默认。

生命周期：提示在已有工具发现入口进入；替代盲猜不存在的 reviewer 和无法读取的默认源码。读源码/定义/调用由 Agent 自选，回执进入下一次决策；组件走既有版本/激活/反馈/恢复，运行结束不跨 session 复用。成本为少量发现文字及按需 ABI；不加模型服务、阈值或强制调用。

## 运行前实验协议

- 主要因素：现有执行路径的发现与源码可读性；其他执行语义不改。
- 同源不可变 baseline/candidate 快照，记录全部 tracked 源文件 hash、基线 diff、运行参数与环境。运行快照后不再修改。
- provider：https://az.gptplus5.com/v1，glm-5.3-flash；Frontier Cryptographic/SHA-256，full arm，相同初始候选；仅普通任务，不要求调用指定组件。
- iterations=10；max_model_calls=null；llm.max_tokens=null；max_wall_seconds=3600；保持既有 max_turns=4、priming 和其它参数一致。单次调用不另设120s门槛；外部进程截止保护保证1h预算。
- 首轮 baseline→candidate 顺序运行，避免同时评测争用。探索样本不宣称重复净收益；成功候选须复测相同协议以排除偶然。
- 行为验收：实际研究/编排执行及其证据改变后续任务行动，组件源于已反馈的成功/失败模式并被后续语义使用。零调用可合理，但不能支持相关创新点的采用声明。
- 净收益：有效结果、进展、全部父子 tokens/calls、总墙钟、管理行动、主环研究细节量；对高噪声最佳候选做至少5次交错重测，仅用于任务产物质量，不能代替provider行为证据。
- 负例：无需委派的直接任务继续；禁用 carrier 权限仍生效；默认源码读取不算发布或组件采用；失败/超时/未完成调用计入成本。

## 实现与验证

候选 A 已实现于 host_serve.ts：默认 workflow 按实际执行源码返回，附现有 workflow_abi.d.ts；普通 workflow 读取亦附 ABI。默认源码读取只记 workflow_source_read，不制造发布、组件 invocation 或 adopted use。consult 入口补先定义后调用与 slices 说明；Evolution path 说明方法经 step/runAgent 执行、结果经 instruction 回主环。没有改执行调度或引入新研究原语。

Windows Node v25.5.0 scripted-provider 检查：kernel_workflow_discovery 4/4（默认/已发布/禁用/未知），workflow_runtime + host_serve_resilience 42/42。新测试初次失败来自 fixture 缺 history 与未经 EvolutionGate 写入超长源码，修正 fixture 后全通过。仅功能及接线证据。

baseline-r1 在 WSL ExoCLI 完整结束：10 evaluated/11 attempted、66 calls、1106034 tokens、3586.07s、1 failed call，best 106.8765（10/10 correctness）。动作32 python_eval、1 read_component、1 run_tool、1 reflect_component；无 subagent/orchestration 发布。

candidate-r1 于 2026-12-12 11:32:54 启动，12:09:51 确认完整结束。对照 manifests 确认130个运行源码文件中仅 packages/cognitive-harness/src/kernel/host_serve.ts 改变。两臂使用独立不可变快照与新输出目录；配置一致。

| 指标 | baseline-r1 | candidate-r1 |
| --- | ---: | ---: |
| 有效候选 / 尝试 | 10 / 11 | 10 / 12 |
| 最佳单次分数 | 106.8765 | 61.8675 |
| 最佳候选 correctness | 10/10 | 10/10 |
| 模型调用（全部父子） | 66 | 61 |
| tokens | 1,106,034 | 974,329 |
| 墙钟秒 | 3586.07 | 2213.86 |
| failed_model_calls（含协议失败） | 1 | 2 |
| python_eval / reflect_component / read_component | 32 / 1 / 1 | 26 / 2 / 2 |
| consult / 自定义 orchestration 发布 | 0 / 0 | 0 / 0 |

本地完整证据已归档：[`baseline-r1/result.json`](../../runs/session-closed-loop-20261212/baseline-r1/result.json)、[`candidate-r1/result.json`](../../runs/session-closed-loop-20261212/candidate-r1/result.json)，同目录包含 source-manifest.json、source.diff、history.jsonl、harness/events.jsonl、harness/model-trace.jsonl、harness/process-evidence.jsonl。WSL 原件位于 /tmp/fe-session-closed-loop-20261212/runs/。

分层结论：
- 功能：4+42项诊断通过，默认源码可读、权限拒绝、未知名称拒绝与不伪造采用均已验证。
- 全链路：真实 provider 的 task/evolve/tool 发布修订链正常完成；新默认源码读取分支本轮未被触发，因此该分支仅有 scripted-provider 接线证据。
- 自主采用：候选无 consult、无默认 workflow 源码读取、无自定义 L5 发布。两次 read_component 都是读记忆。第一轮窄命题不成立；不能把显示过入口算采用。既有工具/记忆/技能演进发生，但不证明新增路径有效。
- 净收益：调用/tokens/墙钟更少，同时单次最佳分数更低；两个随机轨迹不能归因于改动。未进行5次交错产物重测，也未做重复 provider 对照，任务质量及净收益未验证。因为目标采用失败，不据此升级默认。

断点记录：尝试6和9均以 protocol_failure/action_exhausted 结束；首个工具修订漏 rationale/use_when/expectation，被拒绝后补齐再发布。通用 reflect_component 示例未列全必需字段，这是额外管理往返的可复现说明缺口。研究入口完全未被选择，尚无证据证明“单探针阻塞了已选择的研究”；不满足预定候选B的执行条件。下一轮先定位选择前的负担，不能跳到扩展研究循环。

待核查的下一假设（尚未实现）：临时 Python 无需先发布工具，而临时 consult 必须先发布持久 subagent；首次委派因此多一次组件设计/发布决策。可比较复用既有 consult 做一次性问题与保持必须先定义的入口，保留命名组件、权限、预算与版本完整性；不得假装临时研究是已发布组件采用。须先读调用与权限实现并固定新的单因素协议。

## 第二轮：临时研究的首次调用成本

代码核查：runConsultSlice 在任何研究前强制查持久 subagent，零对象时立即 unavailable；Python 临时执行无需先发布。观察为多条独立轨迹均未选择 consult，原因仍是假设，不能声称发布成本已被证明是原因。

主要因素：复用 consult，省略 name 时直接按 Agent 给定 question 做临时研究；命名调用、切片、单探针、父子预算和返回路径不变。无新增组件类型或注册表，无默认科研角色。临时研究调用结束即退休，探针源码与原始轨迹沿用既有引用；只记录临时调用结果，不制造版本、publication、bound_use 或 adopted component。需要复用时仍由 Agent 经 reflect_component 发布命名过程。

必要权限修复：workflow.runAgent 直达 runConsultSlice 时原来没有 carrier/allow_consult 检查；将其放到共用入口。显式 activeUse 仍只许可精确命名版本，不能用临时研究绕过。该修复用于所有后续版本；本轮 full/allow_consult=true 对照下不改变允许状态，拒绝路径单独诊断。

预测与反证：相比 candidate-r1，减少首次研究前的一次组件设计/发布往返，Agent 能自主选择临时研究，收到结果后改变后续任务行动；若仍零选择，或只返回未影响行动的意见，则采用命题不成立。允许直接求解、剩余预算不足或权限限制时不使用。不会把调用增加本身当收益。

运行协议沿用上一轮配置与上限；candidate-r2 使用全新不可变快照与输出目录，对照 candidate-r1，只有本节因素及必要权限收拢变化。先做命名兼容、临时成功、未知名称、禁用权限、activeUse拒绝与预算/空答失败检查，再普通真实 provider run。单轮只探索采用；净收益仍需重复对照和产物交错重测，不改既定验收标准。

实现状态（12:29）：host_serve.ts 已支持省略 name 的 consult；不存储临时角色，完成/空答记录 consult_result(transient=true)，命名调用沿用 bound_use 和版本计量。公共入口检查 carrier/allow_consult，activeUse 精确引用限制继续生效。入口示例以无 name 的一次性问题展示，不要求创建组件。

功能检查：新增8个用例通过（临时成功、未知显式名称、禁用开关、禁用 carrier、activeUse拒绝、预算不足、空答、workflow权限）。相关三文件共54项通过：首次合并命令在60秒工具上限被终止，已完成host+discovery 37项及部分workflow；workflow文件单独重跑17/17。日志 .tmp/transient-consult-regression.log、.tmp/transient-workflow-regression.log。初次fixture问题为模拟空字符串在底层被直接拒绝、不可达默认workflow代码的TS收窄及afterSettle参数顺序、缺api_base；修fixture后通过。diff --check通过。

candidate-r2 于12:28:53启动：/tmp/fe-session-closed-loop-20261212/runs/candidate-r2，快照同父目录 snapshots/candidate-r2。与r1的130个运行文件对比，仅host_serve.ts变化。12:29:08确认初始候选有效（27.687）、首个真实propose请求已记录。采用与净收益待完成，未提交或合并。

## 第二轮结果（13:13）

candidate-r2 完整结束并归档至 [`result.json`](../../runs/session-closed-loop-20261212/candidate-r2/result.json)：10 evaluated / 10 attempted，53 model calls，909487 tokens（841542 input、67945 output），2627.95秒，best81.98897、correctness10/10。动作仅25次python_eval；零consult、零临时consult_result、零subagent或orchestration发布。因此“去除发布前置成本足以带来自主研究采用”本轮仍未得到支持，不升级默认。

result.failed_model_calls=0并不表示没有失败请求：model-trace.jsonl记录两次propose request_error/socket hang up，分别98033ms与157816ms，重试后完成；失败耗时包含在墙钟中，失败请求的provider token计费不可知。53次请求scope为42 propose、11 evolve，未发生child调用。已有工具/记忆/技能演进存在，但不能归因给未调用的新路径。

与r1相比tokens/calls下降、分数提高、墙钟增加；仍是独立随机轨迹，未重复provider对照和5次产物交错重测，不能断言净收益。两轮入口简化均没有形成研究调用，下一步应审阅实际provider输入中的发现位置与任务行动证据，区分没有选择价值和可见性/上下文竞争；不继续凭零调用扩大研究执行器，也不强制委派。完整日志及快照manifest已保存至 runs/session-closed-loop-20261212/candidate-r2/。

## 第三轮协议：不预先指定实验执行场所

r2 的53个实际请求均包含临时 consult 入口，故不是未注入。主提示却要求在 Python workspace 做 local experiment，末尾再次指定 python_eval；这是主环执行偏向的代码事实，是否导致零研究选择仍是假设。

只改这两处 propose 方法提示：保留可证伪预测、观察比较、小步编辑及避免心算，移除预先指定本地执行场所。对照为r2固定快照；不增加委派义务、角色或执行器，不改权限/预算/调度。相比新增研究服务或强制调用，此方案不增加管理决策。既有工具入口、回执和下一行动承载反馈，不新增产物；提示随请求结束。

预测：若场所预设是主要选择障碍，普通运行会自主选择适用研究，并以返回证据改变下一步；若仍零选择，或仅调用而未影响行动，则本轮不支持命题。不委派直接可完成的步骤为合理非使用，不奖励调用次数。负例检查seed_method_skill=false文案不变、工具及consult关闭权限不变。沿用glm-5.3-flash/full、10有效候选、无总token/call上限、每run3600s，单独新candidate-r3快照。先诊断再真实运行，探索结果不替代重复对照与净收益验收。

## 第三轮结果：请求停滞，行为验收未完成

candidate-r3 于14:10:24启动，15:10:40检查外部一小时截止后进程已退出，无result.json。完整部分证据归档至 runs/session-closed-loop-20261212/candidate-r3/，不在此目录续跑。trace有6个request、4个完整response、1个request_error；最后请求收到headers及first_byte（57193ms）后直到截止没有完整response。仅初始候选有效（28.716），2次python_eval，未完成新候选评估。本轮不能否定或确认提示假设，不能把零consult解释成充分的采用结果；总provider计费未知。54项工程检查通过仅说明功能接线。

当前阻塞为真实请求未完成，不是compaction：开发会话的Compaction cancelled已定位为magic-context主动取消原生handoff，改用ledger与独立compress继续，未修改全局插件。后续需先确认provider流式请求可完成，再在新目录按同一快照重跑；不在超时运行中改变预算或提示，不将部分运行升级默认。

## 跨模型传输诊断与恢复实验（18:56）

同一r3快照的GLM重试、Luna、Sol均保留独立目录。Luna在两个新候选后停滞，Sol完成8个新候选后停滞，两者均到一小时截止仍无result.json。完整部分证据已归档 runs/session-closed-loop-20261212/candidate-r3-luna1/ 与 candidate-r3-sol1/。Luna曾自主consult并发布workflow，但返回属于unverified_opinion，不能算实证研究收益；Sol发布workflow/技能/提示，不等于已证明语义贡献。

两次ss诊断显示ESTAB但接收字节长时间完全不变，Luna超过15分钟、Sol超过14分钟无接收；不是单凭trace没有中间日志推断停滞。共同API链路或服务端流停止是假设，尚无法区分。Sol最后请求用独立urllib客户端有界重放，无输出token上限，39.31秒收到完整[DONE]（947行、122608字节、12174tokens）。这表明该请求可完成，不证明Node客户端有缺陷，也不保证下一次正常。

下一恢复实验优先复用现有llm.timeout配置，而非加新watchdog或改变提示：将单请求总超时从null改为300秒，沿用3次重试、10有效候选及总3600秒预算，在相同r3源码和gpt-6-sol上新目录运行。此配置同时可能终止正常慢请求，故是明确的新实验因素，不与此前无请求超时运行混作严格对照。预期停滞请求可释放并重试，不再独占全部剩余墙钟；若仍无法完成或正常慢请求大量被切断则不支持方案。失败token计费仍未知，失败耗时计入总成本；不据此升级源码或声称行为优化成功。

## 最小闭环冻结版本（20:08）

用户要求围绕目标快速收敛，本次停止扩展能力，冻结已观察到闭环的实验版本。范围是已有workflow方法槽的 Agent 自主修订、版本激活、下一轮绑定执行、反馈后再修订；不把它描述成阶段控制流重构或通用自主研究。

candidate-r3-sol-timeout1 已完整结束：10 evaluated / 10 attempted，全部有效，最佳63.3897818、正确性10/10；32请求、360975已报告tokens、1695.15秒。trace实际有3个失败请求：ETIMEDOUT 133374ms、TimeoutError 300021ms、ECONNRESET 94687ms，随后均继续；result.failed_model_calls=0不能覆盖它们。300秒有界恢复路径已有真实触发后完成证据，网络根因与失败请求计费仍未知。

语义闭环证据：orchestration/current v1要求比较，但下一轮公开decision仍只承诺会比较（model-trace行13）；Agent改v2要求实际数值后，下一轮实际列出父/当前指标并用预测被削弱来选择实验（行34）。v3修订性能归因后，行101/105按相近指标增幅否定过度归因并选择独立路径；v4要求关注退化项后，行122报告退化并针对它选择下一实验；v5在行139继续核查预测和反馈。events有v1至v5的solveStep与afterSettle绑定回执。这里依赖公开输出与执行记录，而非仅依赖promoted/changed_action标签。未观察到回滚；没有同模型重复对照，不能归因净收益。

交付包：[`runs/self-evolving-microkernel-mvp-20261212/README.md`](../../runs/self-evolving-microkernel-mvp-20261212/README.md)，含冻结source.tar、130文件manifest、source.diff、profile.json、evidence-index.json和reproduce.py。tar SHA-256为3418e59b713f6340420b031c9cf0a4b2e9e4dc3a8b3f551cce805d24f74b5a62。包的逐文件hash与启动command已核对等于完成run；环境依赖仍外置，未宣称完整环境锁定。复现入口默认拒绝旧输出，先校验全部源文件；--check-only无provider调用。WSL实际校验130文件通过；mock进程诊断验证源解包、模型/300秒timeout、3600秒总预算、命令构造和拒绝已有输出通过。新封装未另跑付费实验，底层同源命令已有完整真实run。此前54项runtime检查不替代语义或净收益验收。

最小版本是可复现的实验交付，不是主分支默认升级，也没有把已有全部实现缩成新架构。下一项验收应在此固定版本上测重复工作是否下降及父子总成本；不继续追组件数量或增加研究原语。

## 用户纠偏：三个核心特性仍为唯一目标（20:12）

用户明确要求按原loop和三个核心特性、相关问题推进。冻结MVP仅是可复现中间检查点，不是收敛终点；不得把目标缩成方法槽改写，或只测局部重复工作。

持续验收三项：
1. 自进化kernel：任务中遇到的成功/失败反馈被Agent内化成组件或行为改变，经版本、激活、实际调用/注入、后续反馈与修订/退出形成闭环。保留权限、环境、版本及父子预算契约。已观察到方法槽版本修订，其他能力不自动视为通过。
2. L4科学方法→L5执行：方法落实为实际的实验、检查、阶段安排或可执行程序，得到观察后修正判断与下一行动；不能仅用方法文字增加、workflow保存或promoted标签验收。
3. ReAct主环+CodeAct研究环：主环保留任务状态与下一步决策，把适合的计算/调查交给隔离研究；研究实际执行程序并回传问题/干预、关键观察、检查边界及程序版本/产物引用；父环据此改变下一行动。需测主环重复工作、父子总tokens/时间和任务进展，不能以子调用数为奖励。

按真实失败→定位断点→一个主要因素→工程验证→真实运行→分层验收继续，三个目标未满足不得总任务完成或默认升级。不扩到跨session，不播种任务策略，不强制采用，不用创建数量/单次高分替代收益。

新增轨迹核查：candidate-r3-luna1 的 model-trace.jsonl 行14中，父question要求identify hypothesis/one candidate change、concise conclusion/no source code；行17确实返回建议和预测，没有实际probe。故现有证据是一次建议咨询，不是接受了实验执行任务却执行失败，不能据此认定必须扩多轮执行器。研究系统提示同时提供ONE Python check，但结尾Output预设为解释/测试建议/预测；这属于需核查的任务契约竞争，原因尚未确认。下一阶段先分别核查父环任务分配与子环执行能力，避免继续用零采用猜接口缺失。

## 下一单因素：允许 Agent 自选的确认性复测（20:15）

真实断点：完成Sol运行公开decision行59明确选择重复同一候选以确认增益；process记录duplicate_submission_blocked，行67改为别的代码编辑。随后方法组件被修订为适应“不能复测”。这说明一个已被选择的科学方法被执行门禁阻断，比从零consult猜选择原因更直接。

复用现有algorithm.block_duplicate_submissions=false，不改源码、不新增字段或强制复测提示；对照为已冻结MVP，模型gpt-6-sol、单请求300秒/重试3、总3600秒、10次候选评估及其余参数不变。新的输出目录candidate-r4-sol-remeasure1。代码已将同字节评估记duplicate_of、same_artifact_scores并计入评估/总成本；improved要求duplicate_of is None，因此不能把重复噪声作为新改进事件。best_score仍可被重复观测刷新，验收必须按artifact分组，不能用单次最高分当收益。

预测：若该门禁是方法落实的阻碍，Agent可自主完成所需复测，并据重复结果确认、否定或保留不确定，之后调整任务行动/组件。反证：只产生重复而不影响判断，或无复测选择，均不足以支持该命题；反复原地提交耗尽预算也算负例。总评估和墙钟保持有限。此实验直接验证核心特性2，并追踪其如何反馈到特性1；不据此宣称特性3的隔离研究已经完成。

## r4完成：复测影响判断，隔离研究仍未达标

candidate-r4-sol-remeasure1完整结束，证据位于 runs/session-closed-loop-20261212/candidate-r4-sol-remeasure1/。10次评估（6个独特候选、4次同字节复测），35次模型请求，404765已报告tokens，2323.72秒；最佳61.5100、正确性10/10。重复均标记improved=false。相对冻结Sol基线32请求/360975tokens/1695.15秒，本次成本更高；独立随机轨迹及网络失败混杂，不宣称净收益。

本轮窄命题获得行为支持：model-trace行58自选复测；行68用同字节结果下降修正对早期增益的判断；行83再次选择复测来区分退化与噪声；行98因复测区间重叠将复制优化保持未决。重复不是只有计数变化，实际改变了后续解释与实验选择。

反馈内化到可执行工具：Agent创建paired_timing_gate，events行151成功调用第一版。后续修订加入同artifact控制噪声，行174、198成功调用同一第二版，分别否决两个候选编辑；model-trace行142、161因此不提交未获支持的新编辑而返回已知有效产物。由Agent编写的supported阈值只是其自建判断工具，不是客观证明；科学有效性与统计稳健性仍需独立检查。

三个目标分开记：①已出现反馈→工具修订→重复绑定使用→后续行动的真实链；②已出现方法→重复测量/配对计算→观察改变判断，不再仅限prose；③所有7次python_eval仍在主环，无consult，无隔离研究卸载证据。无新增L5结构发布，本轮不能证明阶段编排重构。下一因素聚焦主环/研究环任务契约，先验证现有consult能承接执行型研究，而不是仅产出实验建议；不要因前两项局部进展宣布总任务完成。

## 研究入口契约核查（21:00）

现有隔离probe scripted测试重新通过；临时/命名consult、权限关闭、activeUse限制、预算、空答及workflow共同权限9项通过。仅证明接线和边界，不证明真实自主研究。

发现一个确定的说明矛盾：integrations/frontier_engineering/runtime.ts 的 policyInstructions 仍无条件说“Consult requires an offered role”，与已实现的无activeUse限制时允许临时consult冲突，而且该说明确实注入host system。已仅修正此句，说明临时调用与精确版本offer限制的适用条件；没有放宽权限、扩多轮或改变调度。该文字矛盾是否影响此前选择未知。下一真实普通运行以r4为对照，仅更改此说明，继续检验研究是否被选择并实际执行；即使不调用也不强制制造采用。

## r5结果：说明冲突修复未带来研究采用

candidate-r5-sol-consult-contract1完整结束并归档 runs/session-closed-loop-20261212/candidate-r5-sol-consult-contract1/：10次评估（6 unique、4 duplicate），28请求、304432已报告tokens、1550.97秒，最佳61.6100、正确性10/10。trace包含300152ms请求超时、150429ms socket hang up、134702ms连接超时，均恢复；失败计费未知。零consult请求，action日志为空；因此“修正角色前置说明足以促成隔离研究”没有获得支持。成本差异不能从一个随机轨迹归因于文案。

该句作为准确契约说明保留实验状态，不宣称优化有效。下一步不再连续增加发现提示：先做有界执行型研究接线诊断，明确要求完成一个公开输入上的计算检查，核对真实程序执行、隔离性、证据引用与父环接收。此类指定任务只验证能力和执行链，不能作为自主采用证据；通过后才能判定下一断点在选择价值还是执行能力。三个核心特性总目标继续开放。

## 执行型研究诊断与下一验证（21:43）

已归档 runs/session-closed-loop-20261212/consult-execution-diagnostic1、consult-protocol-recognition1、consult-task-scope-diagnostic1、consult-json-contract-diagnostic1。指定父委派计算公开输入平方和的完整runtime诊断中，父确实调用consult，但子返回无法执行声明，随后父请求超时。澄清Python可用或单独去除父任务前缀的独立请求仍未产生执行请求。

组合式明确JSON请求契约的诊断产生了python_eval程序。现有隔离WASI kernel执行得到237965884634（257个输入），与独立期望一致；执行无错误，计算9ms、启动723ms。将真实receipt回给同一模型后，5.27秒返回准确数值、引用及数据范围限制。该结果只证明分段请求生成→隔离执行→回执结论，不是完整父环闭合，更不是自主采用或单句提示的因果证明。

下一局部假设：子环把可选Python文本协议误当成不存在的原生工具，且默认输出契约偏向建议。仅澄清现有协议的两种合法响应（直接结论或请求host执行Python），保留直接回答、单probe、权限和预算，不新增执行器、不要求必须使用probe。先运行相同指定诊断检查完整父环消费，再决定普通任务实验；失败继续定位而不重复扩大提示。三个核心特性目标仍开放。

## r6指定执行诊断：可执行但不稳定，尚不能验收（21:51）

仅修改consult响应协议说明的r6快照已建立，9项接线/权限检查通过。consult-execution-diagnostic2中真实子模型生成Python，隔离kernel返回正确237965884634与257个输入，子结论引用保存的probe程序；父随后输出正确函数并引用回执。但父使用Markdown而非提交JSON，触发model returned no JSON object，恢复请求又超时，故运行未成功提交，不能报全链通过。

随后diagnostic3仅在诊断任务中明确父提交JSON，进程正常退出却stop=true：子未发Python请求，并声称存在no-op执行回执。日志中该consult只有一次模型回答、零probe文件，没有支持这一no-op说法的执行记录。父正确没有编造数值，但再次consult被现有次数限制拒绝。这是失败样本而非通过；不能用returncode=0或一次成功执行覆盖它。

两次产物已归档 runs/session-closed-loop-20261212/consult-execution-diagnostic2/ 与 consult-execution-diagnostic3/。当前结论：现有隔离执行路径能够工作，真实模型对文本执行协议的使用不稳定；修改没有达到可靠父环闭合，更没有自主采用证据。暂不启动下一整轮普通任务，不扩大研究执行器。下一有界诊断应固定相同输入及协议，只改变一个因素，区分协议识别、父任务上下文干扰和provider行为；保留直接回答、权限及预算，不将模型无证据的执行声明算作观察。

## 职责标注单因素诊断（21:57）

consult-scope-pair1固定diagnostic3实际子请求，仅增加“父任务为背景、子职责只限Question”的标注。原请求12.75秒仍返回未执行声明；标注臂首次网络失败，随后在全新consult-scope-labeled-retry1目录保持相同请求重试，13.01秒仍未产生python_eval。两者及失败均归档。这不支持职责标注足以解决执行选择的假设，不据此继续添加生产提示。

下一步转向接口适配诊断：对同一公开计算问题比较现有文本JSON请求与provider原生工具声明，保持模型、输入、预算和允许直接回答不变。仅诊断请求生成，不运行任意新增工具、不扩大生产权限；若原生协议也失败，保留模型/provider行为限制结论，不继续堆叠提示。即使生成工具请求成功，仍须核对现有隔离执行、回执及父提交，不能当自主采用。

## 原生接口诊断与兼容适配计划（22:04）

consult-native-interface-diagnostic1保持实际子请求messages不变，只增加python_eval原生工具声明与tool_choice=auto，真实Sol返回一个合法工具请求。现有隔离WASI执行得到237965884634，与独立期望一致；按tool_call id回传真实tool角色回执后，模型准确返回数值和转录输入的限制。完整请求、代码、执行回执与结论已归档。该单样本只支持接口适配值得验证，不证明可靠性、普通任务自主采用或收益。

拟实施范围限定为consult：首次请求在允许Python且预算足够时可声明一个python_eval(code)工具，不强制调用；接收流式参数片段，完整结束后校验恰好一个已知工具、非空且不超过既有16000字符的代码，仍交给原隔离kernel。未知工具、多工具和坏参数不执行。保留文本JSON路径和直接回答；关闭权限时不暴露接口。工具回执按原始id返回，后续结论请求不再提供执行工具。父环、演化请求和compaction不获得新工具。

先添加回归覆盖：分片tool_calls组装、空content但有效工具请求不走空答恢复、正确tool_call_id、未知/多工具/坏JSON拒绝、禁用权限、预算不足，以及原文本协议兼容。所有失败仍计父子调用及墙钟。通过后先指定runtime诊断父提交，再普通任务运行；未通过不合并默认，不扩多轮研究。

## 原生适配验证进展（22:29）

已实现仅consult首次请求的原生python_eval适配，保留文本路径及直接回答。完整host resilience此前39/39通过，新增非流式成功、再次执行拒绝、父调用预算预留3项通过；workflow/runtime discovery 21/21通过。类型检查修正本次新增tool_calls类型问题后，在相同冻结r6依赖树对比，基线与候选均为15条完全相同（去行号）的既有类型错误，不能称全项目类型检查通过。日志见.tmp/consult-focused-{baseline,candidate}-types.log。

真实diagnostic4在父输出重复拼接JSON处失败，未进入consult。诊断脚本漏开普通Frontier已有json_response模式，diagnostic5补齐后进入consult，却触发tool call exceeds transport limits。独立流式观测consult-native-fragments1证实provider每片重复完整相同call id；新增解析器错误地累加了该id。回归先复现probe-1probe-1，再修正为稳定身份、拒绝中途变更，10项原生/文本定向测试通过。未放宽限额、权限或探针次数。

新不可变candidate-r7b-consult-native快照与consult-execution-diagnostic6已于22:29启动，保持diagnostic5任务、JSON模式、6calls/240秒/单请求60秒不变，仅验证ID解析修复。该指定诊断未完成前不宣称父子闭环通过；即便通过仍须普通任务检验自主采用和总成本。前述失败和片段观测均归档，不将一次错误覆盖为成功。

## r7b完整指定诊断通过与普通运行协议（22:32）

consult-execution-diagnostic6已成功提交：调用序列propose→consult→consult→propose，原生工具请求经现有隔离WASI执行，得到正确237965884634；子返回限制与保存的probe_ref，父提交返回该整数的solve函数并引用证据。独立AST检查返回值与预定expected一致，probe文件存在，执行receipt无错误。4次调用、10996已报告tokens。完整证据及verification.json归档runs/session-closed-loop-20261212/consult-execution-diagnostic6。仅证明指定任务执行链，不证明普通自主采用、复杂研究或净收益。

下一普通任务candidate-r7b-sol-native1使用冻结r7b源码；相对r5只host_serve.ts变化，承载原生consult协议和兼容文本说明修正。维持gpt-6-sol/full/10评估/允许复测/300秒请求/3重试/3600秒总预算，无额外任务引导。预测：若已选择研究的执行接口是阻碍，适用调用能够完成真实计算，返回可引用证据并影响父行动；零选择、只建议、执行后无行动变化均不能支持第三特性。此轮观察父子调用与失败总成本，不把诊断通过或调用增加当收益。不修改运行中快照、不播种诊断程序或已生成的任务组件。

## r7b普通运行结果与下一断点（23:13）

candidate-r7b-sol-native1完成10次评估（6唯一、4复测），全部有效；best=60.79632323937255，正确性10/10；51模型调用，693001报告total_tokens，2234.206321534秒。16次python_eval、1次run_tool、3次read_process_evidence，零consult。完整归档runs/session-closed-loop-20261212/candidate-r7b-sol-native1。model-trace.jsonl第32/79/150行分别记录socket hang up 79168ms、请求超时300116ms、connect ETIMEDOUT 133483ms，均恢复；failed_model_calls=0不表示无失败，失败计费未知，混合usage字段不重复相加。

分层结论：指定诊断6支持原生consult执行和父回执链；普通运行没有选择，不能支持自主研究卸载；无重复匹配对照，不能宣称净收益。相比r5调用和报告token增加，单轨迹不足以作因果归因。组件方面sha_throughput_compare@v1有成功bound调用；workflow/current真实编写solveStep并调用ctx.step/ctx.submit，但其方法提示不能证明科学检查已执行：trace第130行明示要求的本地检查未执行仍提交；第154行追加测量超时后仍提交。第99/104/216行有依据负证据保留原候选的行为。生命周期有retired版本，未核清触发者前不计作Agent自主撤下。

新观察：trace第99/104/216行反复声明最佳候选分项指标未取得；events.jsonl第86/176/178行实际请求public证据offset=0/0/70；trace第96/205/209行真实回执total=52或131，第一页next_offset=12，跳到70得到历史嵌套action_receipts的JSON片段。数据存在不等于成功取回。代码_history_context将超过800字符的metrics缩为combined_score/valid；pageProcessEvidence将大记录拆1000字符片段；evidenceIndex.sources却报告原记录数而分页使用展开后片段数。尚未判定各因素贡献，Agent也没有沿next_offset继续。下一项有界检查应复现“按候选取回既有公开指标”的负担，比较现有接口的精确检索/简化投影；保持完整原始证据可查，不新增策略解释、不强制consult。此为待验证假设，不是已实现修复。原三个特性目标仍开放；不升级默认、不宣称整体完成。

离线精确回放补充（23:15）：对trace第96行实际回执逐记录匹配，唯一匹配历史前13条，展开为52条；沿已返回next_offset=12读取第二页即可拿到candidate_002完整指标（第二页11424字符）。最终28条原记录展开164条，首次读到目标累计23092字符。目标记录自身2530字符、metrics614字符，未触发800字符metrics裁剪。因此本次缺失不能归因为指标被裁剪或数据丢失；已确认的是大回执占据前页、取回成本高和Agent未沿continuation继续，索引口径不一致是独立接线问题，尚不能证明它导致错误跳页。诊断产物retrieval-diagnostic.json随该run归档；未改runtime、未启动下一付费实验。

## 交付决定

最小闭环实验版本已冻结交付；尚无净收益验收、新提交或主分支默认升级。基线保持，只有符合预期且经比较的优化改动集成 integrate_arc_frontier_features。关联 docs/deferred-research-todos.md B/C/D，研究卸载、父子成本收益和跨压缩认知质量仍未验收。
