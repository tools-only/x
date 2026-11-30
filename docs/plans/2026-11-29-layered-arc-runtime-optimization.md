# Layered ARC 运行效率与在线自进化实施计划

2026-11-29（Asia/Shanghai）· 状态：设计 · 实施基线：49a7362

目标是让 Agent 更快获得有区分力的环境反馈，减少历史推理反复进入模型请求，并让 TASK 中已经写出的可复用代码在任务仍进行时完成首次使用。范围为 Layered ARC 的 Pi 0.87、Python worker、runner 和既有组件库。本文兼作变更记录，实施与验收结果补回本文。

## 问题与命题

| 真实问题 | 单因素命题 | 减少的负担 |
| --- | --- | --- |
| 旧 Qwen session 中 15 条工具消息带有 61,223 个 thinking 字符。离线用 Pi 重建请求，只保留最新 reasoning 后为 2,791 字符，调用与回执 ID 一致。HEAD 的 dossier 截断和 toolResult 折叠仍保留 assistant thinking。 | A. 在动作周期关闭后按滞回水位批量裁剪旧明文 reasoning，降低 TASK 的上下文压力，并用缓存、成本和认知连续性判断是否保留。 | 历史推理的重传、上下文驱逐和重复定位。 |
| 同一 segment、同一步有 5 次无动作成功调用，未触发按 Pi turn 重置的观察上限。旧 GPT 轨迹还有 314 次同一步调用，多数是环境拒绝。 | B. 将无动作调用的结算边界移至真实动作周期，减少对未变化状态的串行工具往返，且无效动作率和固定预算下的进展不退化。 | 静态微探测的重复模型轮和等待。 |
| Qwen r4 第一关完成复盘超时。GPT 样本在第二关创建工具并成功调用 24 次，存在同版本复用。另一个样本只证实第一关产出的 game-scope memory 被注入后续请求。 | C. 允许 TASK 在同一 Python 入口发布显式声明的只读工具，有复用机会时，在任务中更早调用同一版本，并减少后续重写或重复计算。 | 重新提取代码、等待 ADAPT 和重新发现已有能力。 |

证据来自 [Qwen session](../../runs/arc-slice3-az-qwen27b-su15-20261128-220549/session.jsonl)、[Qwen 同状态轨迹](../../runs/arc-slice3-az-qwen27b-su15-20261128-220549/harness/layered.jsonl)、[旧 GPT 环境拒绝轨迹](../../runs/arc-gpt6sol-low-introspection-5x-20261128-133847/su15/harness/layered.jsonl)、[Qwen r4](../../runs/phase1-az-qwen27b-su15-20261127-r4/harness/layered.jsonl)和 [GPT 具名调用](../../runs/arc-env-error-validation-20261128-154610/harness/layered.jsonl)。这些样本的模型、版本与停止原因不同，只用于定位断点。

Duck 的公开实现允许多次纯观察，同一个 cell 能组合观察、计算和受控动作，并在动作后刷新状态。Prime Agent 的宿主同样通过模型工具交付 cell，由会话级持久 Python 执行，持久能力可在进行中的 cell 内操作。本项目已有持久 kernel 和受控动作入口，优先调整两处接线。 [Duck 决策循环](https://github.com/Tufalabs/duck-harness/blob/7652836056c59e044f093e3c13ed7438c814169e/ARC3-Inference/inference/agent/tool_agent.py) · [Prime REPL 协议](https://github.com/PrimeIntellect-ai/prime-agent/blob/546aacfa3ed50e89bea6bd535909b74f2eb2d189/prime-agent-runtime/src/rlm/repl.md) · [Prime 在线能力接口](https://www.primeintellect.ai/blog/prime-agent)

## 设计与开发顺序

先做 A，降低后续实验的输入噪声。B、C 按顺序独立接入，每次对照只切换当期变量。A 即使因网关兼容或连续性退化无法保留，B、C 也可在固定的基线投影下实施。各阶段使用独立实验开关并默认关闭。ARC adapter 继续负责真实状态和具体动作，策略与结算驻留 Agent runtime。沿用 canonical 观测、动作授权、预算、组件版本和环境终止语义。

### A. 在动作周期边界批量裁剪旧 thinking

**历史对照。** 2026-10-28 的两次 AZ/Qwen 探索中，使用 recent 投影的一次请求峰值从 35,047 降到 25,090 input token，cache_read 从 145,280 降到 97,024，已结算的未缓存 input + output 从 182,271 升到 185,486。两次运行均完成 2 个动作，也各有一次未结算请求。切换的还有旧决策预算和工具结果归档，两组没有匹配前缀，因此这些数字只说明要同时验证缓存与成本。[历史实验记录](2026-10-27-four-layer-minimal-operational-plan.md#L245)

前缀缓存取决于服务端实际渲染给模型的 token 前缀及缓存策略。客户端消息变动可能缩短可复用前缀，实际影响由网关用量和时延验证。Anthropic 的官方文档说明保留 thinking 有助于缓存，且默认策略随模型变化。DeepSeek-V3.2 的官方模板区分同一工具轮和跨用户轮。Qwen3.5 的公开模型卡也有自己的历史保留建议。这些资料用于设计对照，AZ 上 qwen3.8-27b 的模板和统计语义仍待验证。 [Anthropic 上下文编辑](https://platform.claude.com/docs/en/build-with-claude/context-editing) · [DeepSeek-V3.2 模板](https://huggingface.co/deepseek-ai/DeepSeek-V3.2/blob/main/encoding/encoding_dsv32.py) · [Qwen3.5-27B 模型卡](https://huggingface.co/Qwen/Qwen3.5-27B)

#### A0. 稳定工具结果折叠基线

- 先用同一份追加式消息轨迹重现 HEAD 上“折叠 → 低于 foldBand → 旧结果重新展开”。覆盖整个连续请求序列并断言投影内容，原测试只数 fold 事件。再修正一般折叠与 pre-action 观察折叠的已应用结果。用 canonical 消息中的稳定标识记住已折叠结果，水位只控制何时折叠更多消息，后续渲染持续沿用已折叠结果。已有缩短结果被驱逐时清理对应状态。覆盖同输入重试、边界推进、驱逐后重投影和新会话，复用现有工具调用配对；可恢复归档继续走自己的路径。
- A0 独立提交、验证和记录，与 HEAD 的比较只改变工具结果折叠。A1 的纯隔离回放固定同一工具结果投影和同一驱逐窗口，逐请求比较最终消息前缀。真实 A1 对照两臂使用同一 A0，工具结果折叠推进的水位沿用裁剪前的量尺，并记录其推进点。驱逐和硬压缩使用裁剪后估算，记录两臂的驱逐、压缩与首个前缀差异各发生在哪一段。真实轨迹因动作或工具输出分叉后，成本结果按整个策略解释，逐请求的直接影响用固定回放判断。 [Layered context hook](../../demo/arc_layered_extension.ts#L2263) · [现有折叠测试](../../tests/arc_layered_extension.test.ts#L1057)

#### A1. 网关校准及 reasoning 滞回

1. **校准请求。** 先离线核对 Pi 序列化后实际的 user/tool 角色与边界。拿到真实实验预算后，用一组短、固定的合成历史做 2×2 请求对照。分别构造同一工具轮内与跨真实 user 消息的历史，在各自的配对里只保留或移除同一旧明文 reasoning，其余角色、tool call/result、schema 和生成参数固定。可用上限为 8 个请求，覆盖各变体的首发和完全相同请求的原样重试，冷热以实际缓存读数判定。测网关实际接收、空字段兼容性、总 prompt tokens（按网关口径含已缓存输入）、cache_read 和 TTFT。确认 Layered 的 ACTION/segment 标记最终对应哪个 provider 角色。客户端 payload 只能证明已发送。若跨轮 token 差别在可重复探测中接近零，停止该部分的真实效益实验；若 usage 字段不足，只记录网关行为待验证。此探针只校准协议和计量。
2. **资格和保留范围。** 仅显式启用的 AZ/Qwen Chat Completions 父 TASK 生效。只有出现后续 assistant、原调用与全部成功回执完成配对，并且对应动作周期已结束的历史交换才有资格。保留当前动作周期内的全部交换和最近两笔已结算交换，两者取并集。失败、中断、未结算、签名或加密块保持原样。无新权威动作回执的 runner 续跑仍属同一周期。离线检查裁剪边界附近的有效假设、反证和未完成实验。缺口计入结果；优先扩大保护窗口或使用已存在的公开证据载体。
3. **单调锚点和水位。** 以可稳定识别的 canonical 消息位置记录裁剪锚点。首轮用 12,000 个新增可裁剪 reasoning 字符作为实验水位。只在收到权威动作回执后的首个 TASK 请求评估推进。若累计达到水位，则一次推进至最早受保护交换之前；后来才满足资格的交换留到下一次结算。两次推进间始终渲染同样的旧前缀，保存原 session。水位按实际新增可裁剪字符计算，动作边界本身不触发推进。若同一周期极长，使用已有 evict/compactHistory 的容量回退并记录原因。此处只承诺 reasoning 投影的稳定性，普通状态注入与其他投影的前缀变化另记。
4. **顺序及回归。** 先计算 A0 共用的工具折叠水位和锚点，再在 canonical 事务上判定 reasoning 资格，裁剪后估算并执行 evict，再应用 A0 已记住的折叠投影，最后按现有规则硬压缩和装配当前观测。最终以发送给 provider 的序列核对，而非只看 context hook。脚本覆盖同一周期多次只读、跨 no-action segment、水位以下的稳定前缀、一次跨阈值批裁剪、受保护边界、超长单周期容量回退和重试。验收记录保留了哪些证据，以及后续请求和决策是否继续使用。 [事务配对](../../demo/pi_task_local_context_lifecycle.ts#L186) · [最终请求遥测](../../demo/pi_provider_telemetry.ts#L578)

A0 不增加 Agent 操作。A1 的常驻成本为一次历史扫描及锚点维护，沿用已有工作状态和遥测；每次批裁剪可能损失一段缓存前缀。比较时分别量化批裁剪请求及随后只追加请求，计入恢复缓存的实际成本。

### B. 以真实动作周期结算无动作调用

**入口** [Python 执行及回执](../../demo/arc_layered_extension.ts#L1344)、[观察上限](../../demo/arc_layered_extension.ts#L1499)、[Pass 结算](../../demo/arc_layered_extension.ts#L623)、[runner 空转分支](../../src/autoresearch_pi/arc_layered_e2e.py#L427)。

1. 加跨 Pi turn、跨无动作 segment 的 fixture。以最近一次权威动作收据的动作序号作为周期起点。环境合法执行、画面不变的动作也结算延迟周期，同时在进展指标记作无画面变化。运行时拒绝或仅计划操作不推进周期，出现环境故障则沿现有终止路径退出。
2. 复用当前 harness profile 的 4 次观察阈值作为首轮实验参数。纯读取按同一动作周期累计，用一次短回执提示批量检查。到阈值时结束当前无动作 segment，并交给 runner 已有的有限空转续跑。续跑给 Agent 一次完整 Python cell 的观察、计算和行动机会，仍无动作则结算为同一周期的又一次无进展续跑。成功执行即清零；无正当探测时可以输出结束理由并进入现有停止路径。该阈值不审查代码中的动作意图；运行时依据实际回执结算，也不会代选动作。
3. 检查已触发的 ADAPT、错误与超时没有误记为观察或绕过总预算。以现有 pass/segment 事件记录动作和观察归属。区分纯只读、Python 错误、动作拒绝、有效动作和无画面变化的合法动作。用 scripted provider 重现同一步跨多个模型请求观察，随后一条完整 cell 获得实际动作回执；另测只读后停止与环境拒绝。
4. 核对 runner 的续跑、终止和下一观测。若停止比基线显著提前、模型执行无根据的动作或重复拿到同一回执，收回阈值处理，保留测量用于定位。首次阶段不新增常驻提示、强制动作字段、复盘或 worker。

这一步沿用 LoopSpec 的行为边界，观测计数仍由 TASK runtime 所有。Agent 仍只需决定查什么、是否出手、何时停止。

### C. 让 TASK 中的 @tool 成为可即时调用的持久组件

**入口** [发布与绑定](../../demo/arc_layered_extension.ts#L750)、[现有 ADAPT 发布和回滚](../../demo/arc_layered_extension.ts#L1953)、[Python 文件代理](../../demo/arc_layered_python.ts#L353)、[装饰器及提取](../../demo/arc_layered_prelude.py#L1166)、[版本库](../../demo/arc_layered_components.ts)。

1. 补一个脚本化复现，TASK cell 显式定义一个符合现有签名的只读函数，下一父请求用同名版本得到语义结果，然后由 Agent 的另一 TASK cell 通过既有入口提交动作。普通函数的临时复用仍成立，且只出现正式发布一次。失败样本覆盖名字冲突、同源重试、不可解析依赖和可执行文件直写拒绝。
2. 分离“允许提取显式发布声明”与“工具调用只读、组件目录直写拒绝”这两个权限。保留现有只读包装及文件代理限制。在 TASK cell 成功后，将由既有提取器确认的候选交给宿主。宿主复用当前版本库、内容 hash、命名/签名检查和提交回滚路径。只发布本 cell 声明的候选。成功后才挂载并发回版本回执。失败时保留上一有效版本并给短错误；已经结算的环境动作仍按真实回执记录。
3. TASK 新工具缺省当前关作用域。Agent 显式标注的游戏级版本在跨关时先作候选，复用已有工具健康检查和作用域筛选进入下一关的活动工具索引。区分加载、可调用和适用。需要参数的工具先检查能否加载，再到实际调用时检验输入依赖。区分加载或执行错误与工具依约返回的 unknown；后者表示当前证据不足。健康检查失败时停用对应版本，已有结果和历史版本可追溯。调用入口均复核状态和版本，避免 Python 导入路径仍能调用已停用工具。
4. 在脚本链路验证同关成功调用、跨关候选可见并被成功调用、旧的关卡级工具退出、失败恢复。实际工具返回后查看下一次决策是否使用其结果。ADAPT 继续承担发现反证后的修订、降级与泛化。既有组件索引替代新增手册、晋升回合或后台 worker。

第一次收益发生在发布后的下一次适用决策。Agent 只需选择显式发布及后续调用，宿主处理版本与挂载。真实运行中按 **机会 → 创建 → 可见 → 成功调用 → 影响下一动作 → 修订或停用** 记录。合理不适用、任务提前结束和重复计算依然存在的样本都进入分母说明。若首次使用仅发生在脚本或引导探针，证据限于接线。

## 运行前实验协议

先做无费用的定向检查与生产 Pi 接线，再考虑真实实验。以下是候选上限和指标，须在真实运行前按授权预算锁定。阶段开关、实际 revision、模型设置、初态核对、预算及停止原因写入当次产物。真实运行用普通游戏提示。基线和处理臂固定同一 AZ/Qwen3.8-27B、medium、Pi 0.87、图像配置、动作与 ADAPT 设置。A/B 从同一可核对的初态独立启动。C 从第一关起比较，以覆盖自然创作与跨关使用。现有 matched-cold-runtime fork 能测相同历史后的行为，无法保留 TASK 临时命名空间，不作为 C 的主比较器。

| 阶段 | 单次运行建议止损 | 主要指标和候选判定 |
| --- | --- | --- |
| A1 | 30 分钟、60 动作、100 万父子已报告 input+output token，先到即止 | 字符下降 ≥50% 作为探索诊断。保留条件为相同进展下父子未缓存 input + output 下降，且 TTFT、动作间墙钟延迟、任务质量和认知连续性无可归因退化。缓存读取比例、缓存写入、按已知费率折算的总成本及尾部延迟必须同时报告。有效进展或账单口径缺失时保留不确定。 |
| B | 与 A 相同 | 同状态无动作请求的长尾降低，每有效动作前父请求中位数至少减少 20%。在相同动作和时间窗口下，进展、无效动作、提前停止和拒绝率无新增可归因退化。 |
| C | 45 分钟、120 动作、150 万父子已报告 input+output token，先到即止 | 有适用机会时出现 Agent 自主发布与成功使用同一版本，并观察到替代重复计算或重写。跨关主张须出现下一关的真实语义使用证据。将发布、装配、调用、维护和 ADAPT 成本与减少的后续工作一起核算。 |

每阶段先做 1 对探索样本，日志证明命题可判别后，在预算内做至少 3 个独立配对，处理臂与基线臂交替运行顺序（AB、BA、AB），至少包含一个未用于调参的任务。若三阶段都跑完探索与确认，候选上限合计 24 次 ARC 运行、14 小时累计运行时间、2,800 万已报告 input+output token。A0 用本地固定轨迹与脚本链路验证。A1 校准另计，候选上限 8 个请求、10 分钟与 6 万已报告 input+output token，先到即止，并纳入授权总预算。按阶段授权和止损，探索不足以判定时不自动开启确认。小样本保留各对差异，仅报告所测条件。若任务始终未到第二关或未出现适用机会，C 的跨关结论为未验证；有机会但未调用则检查按需曝光、调用摩擦、能力不适用和合理放弃。阶段主要指标达不到、任务退化或总成本上升且无对应任务收益时，不据此建议默认启用。

选用预算生效的 runner 路径，真实实验设 benchmark_only=false。预算同时覆盖父 TASK、演化和 consult，按 request 起止与结算记录合并。计算 token 和计费口径分开公布。AZ 无单列缓存写入时，缓存读取比例为 sum(cache_read) / sum(uncached_input + cache_read)；有独立写入时纳入分母。未缓存 input + output 与按费率折算的成本分别报告，独立缓存写入另列。TTFT 取实际请求发送到首个非空模型 delta，另报动作间墙钟时间，两者分别提供 p50/p95。按普通追加、批裁剪、驱逐/硬压缩请求分组，并保留各配对的失败与未结算请求。缺失及取消代价标为未知。在进程内验明模型请求准入和 ARC 动作预算后再启动真实运行，记录在途请求可能产生的尾部用量。真实网关拒绝、环境未知回执、预算耗尽或不可恢复的 length 按既定路径停止并计入结果。

## 实现与验证清单

开发顺序按 A、B、C 分批。每批先加能暴露具体断点的回归检查，补最小实现，跑相关单测和脚本链路，保留退出码与产物路径。

- A 加 B 的定向入口为 node --experimental-transform-types --test --test-concurrency=1 tests/arc_layered_extension.test.ts tests/layered_loop.test.ts。检查 A0 折叠后保持稳定、A1 只在水位推进时改写 reasoning，以及现有 observe limit、loop 回归。
- C 增跑 node --experimental-transform-types --test --test-concurrency=1 tests/arc_layered_python.test.ts tests/arc_layered_components.test.ts tests/arc_layered_extension.test.ts，以及设置 PYTHONPATH=src 后执行 python -m pytest tests/test_arc_layered_evolution.py tests/test_arc_layered_experiments.py tests/test_pi_kernel.py -q。
- 全套既有测试有历史失败记录。实现前记录同一环境的基线，按失败名对照；新用例和相关回归必须通过，已有失败如实附清单。 [既有验证记录](../reports/2026-11-27-layered-context-phase1.md)
- 复用 [scripted provider](../../tools/arc_layered_smoke_provider.ts) 及 Layered runner 的 provider_extension 和 bridge_module_paths，使用新 run 目录。A 至少有一条经 Chat Completions 最终序列化的路径。脚本覆盖 A 调用回执和连续性输入、B 无动作结算后恢复行动、C 持久发布及下游实际调用。
- 证据汇总沿用 run-config.json、session.jsonl、harness/context.jsonl、request-events.jsonl、layered.jsonl 和 summary.json，逐阶段标记实际输入、动作、用量、失败及协议偏离。C 从直接 Python、绑定工具和内核库调用分开取数，避免绑定工具内部执行 Python 时重复计入。

| 证据层 | 本计划状态 | 后续验收 |
| --- | --- | --- |
| 功能正确 | 通过 | Node/Python 定向回归和实际序列化 |
| 全链路可达 | 通过（脚本 provider） | 生产 runner、Pi、bridge，脚本 provider 和 mock ARC SDK |
| 自主采用 | 未验证 | 授权后在 AZ/Qwen 与真实 ARC 的普通运行中核对决策 |
| 净收益 | 未验证 | 授权后配对比较任务质量、父子总成本和延迟 |

## 交付决定与关联待办

首个开发交付为 A0 的稳定工具结果折叠基线。A1 先确认 AZ 对旧 reasoning 的实际输入与用量行为，再根据批裁剪对缓存、成本、延迟和连续性的证据决定保留、修订或撤下。B 的动作代理边界关联延后事项 A。A 的跨压缩证据和 C 的跨关适用性关联 D。阶段成本沿用 C 中的父子合计口径，父子通信机制本次无需改动。各待办保持开放。 [延后事项](../deferred-research-todos.md)


## 集成后动作周期边界（2026-11-29）

发现存在动作回执对象但 `executed=0` 时，runtime 错误清空跨轮观察计数。现仅在实际执行动作时重置，并保留无动作 segment 的计数。定向 Node 测试覆盖零执行回执后继续观察与实际动作后重置。此检查使用模拟 Python/环境，只支持功能判断；生产 runner 全链路、真实 provider 自主采用与净收益尚未验证。A1 的网关校准与实现仍待完成。


## A1 离线实现与集成证据（2026-11-29）

`ARC_LAYERED_REASONING_PROJECTION=1` 显式开启 AZ/Qwen Chat Completions 父上下文的投影。只在实际动作回执后评估已配对且有后续 assistant 的工具交换，保留最近两笔，累计 12,000 字符时推进。已应用的投影在后续请求保持稳定，原始 session 不变。失败、未结算和签名块保留。`tests/arc_layered_reasoning.test.ts` 覆盖重试、阈值、签名、失败及 Pi 0.87 Chat Completions 序列化；扩展定向测试覆盖开关和 provider 限定。

功能为局部通过，真实 provider 网关校准、完整 runner 链路、认知连续性、自主采用和净收益未验证。该开关保持默认关闭。下一步按本记录 A1 协议做固定前缀链路和授权预算内的网关校准，比较缓存、TTFT、父子成本与任务质量。

Python 工具回归同环境 70 项中 12 项失败，12 项均在 49a7362 基线复现。扩展全量回归 96 项中 4 项失败，均在 Prime 来源快照复现。详见本地 `python-baseline.log` 与 `extension-after-a1.log`。

`runs/reasoning-projection-smoke-20261129/` 使用生产 Pi 0.87 与 bridge、mock SDK 和注册为 az/qwen 的脚本 provider。7 个 mock 动作后预算停止，provider 收到的第 6 次请求中前两段各 7,002 字符的 thinking 被移除，最近三段保留，下一请求保持这一投影。真实 AZ 网关校准、自主采用、认知连续性和净收益仍未验证。

对照脚本 `runs/reasoning-projection-control-20261129/` 同样使用 mock SDK 与脚本 provider。未开启 A1 时第 6、7 次请求分别保留 5、6 段 thinking；开启时分别保留 3、4 段。该对照只证明指定脚本的投影，不证明真实网关 token、缓存或认知效果。

动作周期阈值的环境变量已接到实际选项，达到周期上限时结束当前 segment。`runs/cycle-limit-smoke-20261129-r2/` 使用生产 Pi/bridge、mock SDK 和脚本 provider，记录 segment 1 以 observe_limit 结束、runner 续跑后 segment 2 执行一次动作。真实 provider 自主行为与净收益未验证。


## 三 session 联合集成验收（2026-11-30）

联合 smoke 位于 `runs/joint-integration-20261130/`，使用 Pi 0.87、生产 layered bridge、mock ARC SDK 和注册为 `az/qwen3.8-27b` 的脚本 provider。启用 A1、Prime P1–P4、单调折叠和每动作周期 4 次观察上限，动作预算 12、墙钟上限 120 秒、两次 idle continuation。运行以 `idle` 停止，共 11 个 segment，包含 4 次 `action`、1 次 `observe_limit`、2 次后续 `action`、4 次 `idle`，执行 6 次动作和 11 次 Python 调用。Python 与 provider 错误均为 0，内核重启和上下文溢出均为 0，记录 11 次 fold。

**TASK。** 6 次 Python 调用产生动作，动作均经 mock SDK 返回权威回执。`harness/layered.jsonl` 的 `observe_limit` 记录 segment 5 在 `cycle_observation_calls=4`、`cycle_limit=4`、`cycle_actions=0` 时结束。runner 随后进入 segment 6，执行一次动作，证明结算边界后可以恢复行动。该样本没有通关，0 个关卡完成，因此只证明指定脚本中的 loop 能执行、消费反馈并按预算边界继续，不证明任务质量。

**A1 reasoning 投影。** `smoke-requests.jsonl` 的前 4 个请求各保留 7,015 个 thinking 字符，第 11 个请求中这些旧段降为 0，较新的受保护交换仍保留约 7,016 个字符。`harness/layered.jsonl` 在 segment 7 和 segment 8 分别记录 `removed_chars=42092` 和 `removed_chars=14032`。这证明 Pi 0.87 Chat Completions 序列化后的联合路径实际移除了旧 reasoning，且投影稳定；真实 AZ 网关的 cache、TTFT、计费与认知连续性未测。

**Prime 组件。** segment 7 记录 `tool_published`，工具 `measure` 为 v1。随后同一关的 `lib_invocation` 记录 `ok=true`、`action_producing=true`、`level=1`、`step=6`。后续 provider 工具列表包含该工具。生命周期证据因此覆盖 Created、Shown、Called 与结果驱动的动作，但该调用顺序由脚本指定，不能据此判定模型会自主创建或采用工具。

**回归。** 最终联合 Node 命令覆盖扩展、Python 桥、reasoning 与 loop 四套测试，合计 197 项，181 通过、16 失败。失败由 4 个扩展用例和 12 个 Python 用例组成。`49a7362` 基线上扩展为 79 项中 72 通过、7 失败，Python 为 70 项中 58 通过、12 失败。12 个 Python 失败在基线复现；4 个扩展失败来自 Prime 来源假设或过期期望文本，并非本次聚焦路径回归。reasoning 和 loop 的 15 项全部通过，pytest evolution、experiments 与 pi kernel 合计 31 项通过。一次观察到的 2 个 Python 时限失败在立即重跑后通过，说明这些用例对执行时序敏感。

**四层结论。** 功能正确通过，定义、发布回滚、作用域、绑定、生命周期和测试覆盖均按组件契约成立。全链路可达通过，限定于生产 Pi/bridge、mock SDK 与脚本 provider。自主采用未验证，因为脚本指定了工具创建和调用顺序。净收益未验证，因为没有真实 provider 配对、无机制基线或成本与认知连续性对照。下一步应先用一个留出任务的真实 provider 普通运行，只检查 `measure` 的自主创建、调用及后续动作覆盖，不扩大付费预算。

**关联待办。** 本记录涉及 [延后事项](../deferred-research-todos.md) 的 A（动作代理边界）与 D（压缩后认知连续性）。脚本证据只支持接线和局部连续性，不勾选这些质量问题；父子通信的 C 项在本机制中无需改动，继续保持开放状态。

## 2026-11-30 真实 ARC 普通运行验收

产物位于 `runs/qwen27b-harness-real-arc-20261130/`。运行使用官方 ARC 环境、真实 AZ provider、`qwen3.8-27b`（medium thinking）、Pi `0.87.0`、`qwen27b-harness` profile 和生产 layered bridge，基线为 `b93b7105`。`run-config.json` 的 `extension_env` 只记录了 `ARC_LAYERED_EVOLUTION=1` 与 `ARC_LAYERED_MONOTONIC_FOLD=1`。`qwen27b-harness` profile 启用了基础 layered components、evolution、consult 和 board inventory，但本次 run-config 未启用或记录显式 A1 reasoning 投影及 P1–P4 开关，因此不能把这些显式开关作为观察结果的归因。游戏为 `su15`。关卡动作数为 `17 210 0 0 0 0 0 0 0`，最终完成 1/9 关，ARC score 为 `2.2222222222222223`。

**TASK。** 运行执行 227 个环境动作和 21 次 reset，耗时 8,509.6 秒，以 `budget_exhausted` 停止，终端状态为 `NOT_FINISHED`。`benchmark_only=true` 关闭 runner 的 token 与墙钟上限，实际终止点是第 2 关派生出的 210 动作预算。227 个决策中，153 次画面改变、74 次未改变，53 次为重复尝试，0 次死亡，1 次升级。Python 共调用 185 次，其中 142 次产出动作，4 次响应被截断，0 次内核重启。scorecard 已核验，ID 为 `8bbe72fd-fd5f-4703-8f65-8fe2b4b03014`，bridge stderr 为空。

**异常与协议。** Python 共报告 3 个错误，其中 2 个与动作决策关联。step 2 的 `UNDO` 触发 `TypeError: 'Frame' object is not subscriptable`，step 141 的 `MOUSE(x=1,y=1)` 触发 `ValueError: too many values to unpack (expected 2)`。step 17 的 `IndexError` 是唯一的非决策 Python 错误，未产出动作。另有 6 个 observe-limit segment。provider 的 10 次 `length` 截断均走 continuation 并恢复。最严重的过程偏差是 step 35 至 step 227 的全部 47 次 completion check 均因 `completion_check tool "current_frame.state != 'NOT_FINISHED'" not found` 失败。因此该样本不能用于证明完成判定闭环，工具名解析需作为下一轮实现修正项。

**A0 与 A1。** A0 的动作周期与单调折叠在生产链路实际执行。`harness/layered.jsonl` 记录 92 个 `kind=fold` 事件，摘要汇总的 fold 计数为 139，两者口径不同，不能合并成同一指标。共有 15 次 eviction，按估算移除 3,585,328 token，但 compaction 为 0、archive fold 为 0。真实 AZ 请求记录了 10 次长度截断与 10 次 continuation 恢复，这只证明该运行路径上发生了恢复；由于 run-config 未记录显式 A1 reasoning 投影开关，该观察不能归因给 A1。本次也不能把折叠事件数当作缓存节省量，或把恢复成功当作认知连续性或净收益。

**请求与成本。** 226 条 usage 记录覆盖 222 个有计量的请求。父 Agent 201 次尝试中 197 次完成、4 次失败，evolution 24/24，subagent 1/1。已知 token 为输入 7,834,288、输出 619,310（含 reasoning 560,951）、cache read 1,876,224，合计 10,329,822。cache-write 为 0，cache-read rate 为 `1,876,224 / (7,834,288 + 1,876,224) = 19.3216%`。4 个失败请求（step 19、56、79、138）没有可用成本，因此上述总量是已知 token 下界。输出已含 reasoning，不能再次相加。

**演化与注入。** evolution 执行 7 轮，均 `ok=true` 且产生演化，边界为 strategy readiness 2 次、level complete 1 次、loop brake 1 次、stall 3 次，总耗时 829,931 ms。live injection 共 220 次，其中 memory 70 次、orchestration 150 次。archive read 为 0，context overflow 与 compaction 均为 0。loop 共通过 50 次、刹车 45 次。

**四层结论。** 功能正确由定向测试与既有回归支持，历史上未通过的 4 个扩展用例和 12 个 Python 用例仍保留，不能改写成全绿。全链路可达通过，覆盖真实 AZ/Qwen、生产 Pi/bridge、官方 ARC、环境动作、演化、组件发布和绑定工具调用。自主采用只在这一个游戏、一次运行内得到有限支持：工具 `l2_state` v1 在 level 2 step 43 自主创建，随后 1 次绑定调用和 20 次库调用全部成功，其中 10 次产出动作，最后一次使用在 step 155。同一版本被重复使用足以支持 Self-Harness L1；这不是任务收益，也不能据此声称达到 L2。净收益未验证，没有控制臂、无机制基线、matched-prefix 比较或独立重复，不能从本样本推断缓存、成本或任务质量改善。

**逐级证据。** Self-Harness 阶梯在当前证据下最高支持 **L1**。L2 仍未达到，因为尚无持续反馈被证明改变下一轮组件保存、调用或行动选择。L3 未验证。下一次单一可证伪检查应固定真实 provider 与相近预算，观察一条常驻反馈是否明确改变下一轮的组件保存或调用选择；只有该行为成立，才检查任务效果和父子总成本。该运行不扩大此前的脚本证据，也不把重复调用等同于净收益。

**关联待办。** 本记录继续关联 [延后事项](../deferred-research-todos.md) 的 A（动作代理边界）、C（父子通信与在线研究）与 D（压缩后认知连续性）。真实 run 的 subagent 调用和 memory 读取均未形成行为改变证据，跨压缩恢复也没有被直接检验，因此 C、D 保持开放。下一次付费真实 provider 实验需要用户明确授权预算；本次结果只作为一次普通运行验收样本。

### 2026-11-30 两处进化协议修复

**问题与命题。** 上述真实运行中的 LoopSpec 将 `completion_check` 保存为 `current_frame.state != 'NOT_FINISHED'`，47 次执行均因按工具名查找而失败。step 43 的进化在最后一轮成功发布 `l2_state` 后未调用 `finish_evolution`，留下 `max_rounds_exhausted`。修复目标是让已保存的简单 frame 比较在下一次运行时返回布尔完成结果，并让成功发布的单项变更在轮数耗尽时得到明确的提交状态。负例是任意 Python 表达式、没有发布成功的审计，以及工具调用失败。

**设计与成本。** 已发布的 completion 工具仍按原路径只读调用。旧式表达式仅接受 `current_frame` 的 `state`、`level`、`step`、`levels_completed` 与字面量之间的 `==` 或 `!=` 比较，运行时直接比较字段，不执行任意代码。P3 绑定检查将这种格式识别为内建只读比较。进化达到轮数上限时，已成功发布的变更记录为 `mutation_committed`；无变更仍记录 `max_rounds_exhausted`。没有新增模型轮次、常驻提示或组件。

**验证与边界。** 定向 Node 测试覆盖旧式比较的真/假结果、动作表达式拒绝、P3 绑定、成功发布后轮数耗尽、失败后轮数耗尽及原工具名路径。功能正确通过这些用例。生产 Pi/bridge 接线、真实 provider 自主采用和净收益在修复后均未验证；上述 `su15` 结果属于修复前的历史样本，不予改写。下一次获授权的真实运行需核对 completion_check 错误数、进化退出原因与后续动作。

### Slice 1：跨 RESET 证据与失效策略隔离

**问题与命题。** `RESET` 会清空 `attemptSteps`，导致后续演化优先收到当前尝试的轨迹；L4 策略卡在长时间没有新状态、反例或 surprise 后仍会全文注入。按本关轨迹保留转移、按前置状态拆分动作统计，并隔离失效卡片，可让演化看到 RESET 前的证据并解除过时策略对 strategy readiness 的阻塞。负例包括有新状态进展的多次 RESET，以及仍有可用解释的策略卡。

**实现。** 演化与环路审计现在读取本关完整 `levelSteps`，`compressedTrajectory` 保留 RESET 边界、新状态转移及变化量/边界框。Python `_causal_briefing` 按前置帧哈希和动作分组。L4 卡片在关联反例、8 步无新状态或 surprise 后隔离，只显示一行标记；修订产生新版本后隔离不再适用。最近 10 步出现至少 2 次 RESET，且没有新状态进展或策略已隔离时触发 `reset_churn`，共享每关 8 次 corrective audit 上限。strategy readiness 门槛由 6 个 informative transitions 降至 3。

**验证与边界。** 变更增加了轨迹压缩回归用例，覆盖 RESET 前高信息量转移保留。Node 定向回归和 Python 语法检查通过。当前证据只覆盖功能层；生产 runner/bridge 接线、真实 provider 自主采用与净收益仍未验证。`atomicEvidence` 尚以本关 `levelSteps` 和压缩轨迹承载，没有单独持久化设计中完整的 attempt/hash/object-delta 字段；折叠保护也留在后续切片范围。

### Slice 2：突破状态延续与可逆 RESET 暂停

**问题与命题。** 新状态出现后，Agent 可能马上 RESET，失去从突破状态继续验证的机会。为最近一次新状态转移提供短期延续提示，并在零后续探针时暂停主动 RESET，预期提高从突破后状态继续试探的比例。已达到 GAME_OVER、已提交至少一个后续动作或显式确认 RESET 时允许重置。

**实现。** Python kernel 记录最近发现的 step、attempt、前后哈希、动作、变化量和后续探针数；发现状态未跟进时，`submit_actions` 返回暂停回执且不消耗动作。`confirm_full_reset=True` 或 `force=True` 可放行。扩展层在未 REFRAME 且不足两个后续探针时切至 EXPLOIT，并显示一次 DISCOVERY LATCH。minimal 与 harness prompt 加入从新状态继续测试及避免未验证全称排除的原则。上下文折叠保留突破动作结果及紧邻的前置 Python 观察。

**验证与边界。** 定向测试覆盖 RESET 暂停、显式放行及突破证据折叠保护；Python 语法检查通过。尚未用真实 Pi/bridge/provider 检验自动延续提示是否改变动作选择。净收益和有效新状态链增长仍未验证。Discovery facts 当前存于 Python kernel 会话和运行轨迹，kernel 重启后的延续恢复尚未单独实现。

### Slice 3：关卡内检查点规划与可验证前缀重放

**问题与命题。** 旧图把多个关卡的轨迹混在一起，`replay_to` 只能搜索当前哈希连通的已知边，缺少回到本关起点的显式代价；动作后也没有通用的转移报告。按关卡隔离轨迹、只读展示带 RESET 的最短已知路线，并在显式重放时逐步校验预期哈希，可让 Agent 在真实执行前比较已知成本，并在环境偏离历史时停止继续重放。负例包括跨关目标、不可达哈希、不可负担路线和重放分叉。

**实现。** Python history 首次观察时按关存储 `level_start_hash`；状态图只收录前后均属于当前关的边。`checkpoint_plan(step_or_hash, allow_reset=True)` 返回可达性、动作列表、动作数、是否使用 RESET、剩余预算与可负担性，不执行动作。`replay_to` 保留原有返回动作列表的兼容行为并支持从本关起点规划。`submit_actions(..., replay_prefix=True)` 要求每一步都能匹配已记录边，实际执行并正常消耗环境预算；RESET 和重复动作不触发主动 reset-churn / 同状态重复停止规则。每步依据保存的后继哈希检查偏离，出现差异即以 `REPLAY_DIVERGENCE` 结束。`transition_report(step=-1)` 暴露 level、attempt、前后哈希、动作、变化格数、边界框与通用对象差分。该报告只描述变化；实体解释仍由 Agent 自建工具负责。

**验证与边界。** 新增 fake-bridge 回归覆盖只读计划、虚拟 RESET 成本、预算、转移报告、重放差异停止和 replay RESET 的 attempt 标记；定向 Python 测试与关卡隔离图回归共 3 项通过，扩展层轨迹相关定向测试 3 项通过。一次 Python 全文件回归为 77 项中 64 通过、13 失败；仓库此前记录的 Python 基线已有 12 项失败，但本次没有重跑同一基线，因此不能把这 13 项逐一归因于本切片或既有基线。生产 Pi/bridge 接线、真实 provider 是否自主选择重放及任务收益均未验证；当前预算只按剩余总动作与本关动作预算的较小值计算，没有独立 `max_replay` 策略上限。Slice 3 的四层状态为：功能正确（定向用例通过；全文件回归仍有未归因失败）、全链路可达（未验证）、自主采用（未验证）、净收益（未验证）。
