# Frontier-Eng 与 CL-Bench 任务特性解析:L1–L5 自进化的结合点、状态与上下文设计

日期:2026-12-02(Asia/Shanghai)。状态:**分析稿,不含新实验**。基线:统一主干 `b4a0b51`(core 在 `packages/cognitive-harness/src/`,`demo/layered_*.ts` 为转发层;两个 bench 适配在 `integrations/`)。
证据来源:本仓库代码与下列变更记录及其中登记的真实运行产物;本文不新增 provider 运行,不改变任何 runtime 行为。引用的采用/收益结论保持原记录的证据层级,不升级。

- core 四支柱重构:[2026-12-02-self-evolution-architecture-refactor.md](2026-12-02-self-evolution-architecture-refactor.md)(本地验证,真实采用/净收益未验证)
- L5 v4 策略层设计:[2026-12-01-l5-phase-contract-orchestration.md](2026-12-01-l5-phase-contract-orchestration.md)
- Frontier 适配与真实样本:[2026-11-30-frontier-cognitive-harness-adapter.md](2026-11-30-frontier-cognitive-harness-adapter.md)
- CL-Bench 适配与真实样本:[2026-11-27-clbench-qwen-cognitive-system.md](2026-11-27-clbench-qwen-cognitive-system.md)、[2026-12-02-clbench-adapt-process-evidence.md](2026-12-02-clbench-adapt-process-evidence.md)

层级与载体的现行约定(`integrations/frontier_engineering/runtime.ts:135`、`integrations/continual_learning_bench/adapt_prompt.md`):

| 层 | 改进对象 | 载体(kind) |
| --- | --- | --- |
| L1 操作 | 重复的计算/变换 → 可调用工具 | tool |
| L2 证据 | 重复发现的观察、走过的死路 → 带 scope 的记忆(可挂 verify/check) | memory |
| L3 程序 | 重复的局部决策过程 → 可复用技能/提示 | memory, skill, prompt |
| L4 实验策略 | 未检验假设、未分辨的竞争解释 → 策略/聚焦比较/子代理复核 | memory, skill, prompt, subagent |
| L5 编排 | 同一阶段反复停滞、发现不进入验证 → 调整整体循环 | orchestration(LoopSpec / 策略模块) |

## 1. 三个环境的任务结构对比(ARC 作参照)

| 维度 | ARC(参照) | Frontier-Eng | CL-Bench |
| --- | --- | --- | --- |
| 环境本质 | 实时交互游戏,规则未知 | 候选程序 → 冻结 evaluator → 分数的黑盒优化 | 有序实例序列上的续学习,规律隐藏在公开反馈里 |
| 不可逆资源 | canonical 历史不可回退,RESET 有代价 | **只有预算不可逆**;候选彼此独立,失败候选不破坏状态 | 实例内动作不可逆(下注即结算);实例序列不可重放 |
| 反馈信号 | 帧差分,稠密但需自建解释 | `{valid, combined_score, diagnostics}`:稠密、数值、**高噪声**(独立运行基线 21–32 波动) | 仅公开 feedback 文本(+任务补丁给出的 `action_status`);**私有分数不可见**,稀疏且解释性差 |
| 机会节奏 | 单关数百 action,边界多 | 一次 run 仅 2–3 个候选、4–6 次模型调用:**进化窗口极少,单个边界决策价值极高** | quick_test 5 实例/4 边界;spectrum default 90 scans:**边界多,ADAPT 开销实测是负担** |
| 评分口径 | 通关/进度 | 预算内最佳有效分数 | **stateful 与 stateless 基线的差分**——直接度量"携带状态的净贡献" |
| 对自进化的含义 | 机制已给执行权(guards/试用窗) | 自进化=搜索策略的在线修订 | 自进化本身被计分:无效的进化是直接的负分来源 |

CL-Bench 的评分口径值得单独强调:它几乎是为这套 harness 定制的度量——stateless 基线就是"没有任何跨实例机制"的对照臂。首个真实 rollout(poker quick_test,`gpt-5.6-sol`)结果是 stateful 0 vs stateless 2、gain −2、213,262 token、`component_stats={}`:**当前的首要问题不是"进化得不够好",而是"完全没进化 + 机制纯开销,携带状态反而更差"**。任何 CL 侧设计都要先对这个事实负责。

## 2. Frontier-Eng:任务特性 → 各层结合点

### 2.1 任务特性

1. **搜索问题,不是探索问题。** 行动=编辑候选程序(`find/replace` 或整文件);没有空间/状态探索,"世界模型"退化为"evaluator 行为模型"(什么样的改动会无效、分数噪声多大)。
2. **评估贵、迭代少。** 每次 evaluator 调用秒到分钟级,模型调用预算默认 `2×iterations`。自进化的复用窗口在单 run 内非常小,这直接压低 L1/L3 的回收期,抬高 L2/L4 单次决策的价值。
3. **反馈数值化但不可当梯度。** 真实矩阵里同任务独立运行分数波动大;`strategyReview` 提示已要求配对比较意识。记忆若只记"分数升了",会把噪声固化成错误认识。
4. **协议脆弱性是实测首要瓶颈。** 消融矩阵中两次 `full` 臂都死于提案协议(`find` 不唯一、JSON 截断),best 增量 0 与 0.213;而 `l1_l3` 两次 +31.8/+28.6(有混杂)。**在修复候选编辑协议之前,比较哪一层进化更有效没有意义**——这是 development-workflow"定位断裂转移,一次改一个主要因素"的直接应用。
5. **进程模型:每次 op 冷启动。** `runtime.ts` 是读 stdin 的一次性子进程,状态全在 `runtime-state.json`/组件库;`run_tool` 每次 `ast` 解析+exec 冷跑(`runtime.ts:56`),没有持久 Python kernel。L1 的"持久分析环境"在 FE 尚不存在。

### 2.2 各层杠杆(按当前证据)

- **L2(已证明是模型的自然选择)**:多次真实正例(`sha256_opt_strategy`/`sha256_small_input_strategy` v1→v3 按失败/吞吐反馈修订)。FE 的 L2 应承载"假设→预测→观测结果"三元组而非散文结论,使配对比较可审计。这是跨候选认知连续性的主载体。
- **L4(FE 的核心杠杆层)**:FE 本质是实验设计问题——下一个候选验证哪个假设、单因素还是组合。L4 策略卡已有创建+按反馈版本化的真实正例;subagent(`reviewer`,竞争解释复核)与 `run_skill` 共享 `max_model_calls`,在 4–6 次调用的预算里**每次 consult 都挤占一次候选生成**,提示与预算事实必须一起出现,否则 L4 的子调用是负杠杆。
- **L5(编排=预算分配器)**:FE 的 pass=候选周期;`max_actions_per_pass` 决定演化边界 cadence,`phases/mode` 决定 propose 输入的阶段语义,零调用 `settle` 已把非演化轮的结算成本压到零。**L5 在 FE 的任务价值 = 把稀缺的评估/调用预算在"探索新方向 / 验证假设 / 利用最佳候选 / 触发或跳过演化"之间分配**。实测 L5 自主采用仅一次(且在提示显式解释 L4/L5 用途之后才出现);`compileLoopGraph` 曾在旧 phase 仍合法时保留旧 phase,使 Agent 改 `mode` 无效——已修,但这个缺陷类型(改了没生效)是 L5 采用率的直接杀手,见 §4。
- **L1/L3(回收期不足,暂缓加码)**:单 run 迭代太少。例外是跨任务复用(同 benchmark 多任务),但实验设计明确"任务级运行独立重置 harness",冻结版本迁移是预留的留出检验,不是默认通路。若未来接通持久 kernel(portable 设计 §3),L1 的地位再评估。

## 3. CL-Bench:任务特性 → 各层结合点

### 3.1 任务特性

1. **归纳问题:从公开反馈反推隐藏规律,再在后续实例兑现。** 任务家族各有一个可学结构(开发侧知道 poker 是对手漏洞、spectrum 是潜在信道;**这些具体规律属于 Agent 的归纳对象,按"通用不拟合"不变量不得写进 runtime 提示/组件示例**)。
2. **弱反馈 + 作者验证。** 私有分数不可见,`action_status="executed"` 要靠任务补丁提供。把弱信号变强的现有机制是:memory 的 `check:tool:<name>` 在每个公开回执上执行(supported/counterexample/unknown 分记),probation 中的 run-scope 组件靠 check 通过才回到内联上下文,反例立即退场。**L2+verify 是 CL 的核心认知对象**:可证伪的环境/对手模型。
3. **实例同构、数量多。** 90 个 scan 结构相同——L1(digest/checker 角色工具自动绑定,每个公开输入/回执自动跑)与 L3(`run_skill`/orchestration `method` 每回执自动求值)的复用次数是三个环境里最高的,回收期最好。
4. **进化被计分,且边界有固定开销。** 默认 `adapt_every=1`:5 实例就有 4 次 ADAPT(各 ≤120s、不限轮数),90 scan 的 ADAPT 成本"远大于 poker quick_test"(README 原话)。负 gain 的真实样本说明:**在 CL 上,"不进化"的调度决策本身就是一种需要机制支持的优化**。
5. **状态载体最全。** 持久 CPython kernel 跨 cell 和实例;组件库 + 5 条 jsonl 账本(public-events / process-evidence / evolution-reviews / review-findings / role-checks);`review_finding` 的未决判断无论多旧都进每次 dossier;`read_process_evidence` 分页(≤20 条/页)。12-02 记录的真实失败——第五个 rollout 反复 revise 同一条 memory 而无可执行验证路径——正是 process evidence 这轮补的洞。

### 3.2 各层杠杆

- **L1(CL 上回收期最好的层)**:`role="digest"` 把每轮手工解析公开输入/回执替换成自动只读摘要;`role="checker"` 在提案前自动跑草稿检查。spectrum 的数值化输入尤其适合。进入点、替代物、反馈(role-checks.jsonl + 下一轮展示)、退场(probation/反例)四件套已齐。
- **L2(带 check 的环境模型)**:上面已述。注意记忆正文无字符上限但自动上下文里截断、全文走 `read_component`——鼓励"短结论 + 可执行 check"而不是长散文。
- **L3(实例间同构性的兑现层)**:把稳定下来的决策程序固化为 skill 并绑定 orchestration `method`,之后**每个公开回执自动执行一次**(结果进 `loop-methods.jsonl` 并在下轮展示)——这是 CL 独有的"把学到的方法机械化执行"通路,ARC/FE 的 method 都没有这么直接的免调用兑现点。
- **L4(有真实探索成本的实验策略)**:与 FE 不同,CL 的试探动作本身损失收益(poker 下注输分)。L4 的内容是"用最小代价分辨竞争假设"(哪些实例/动作当探针)。consult 仅 TASK 可用、ADAPT 禁用,策略成本直接进 parent+child 口径。
- **L5(双环控制,CL 独有)**:
  - **内环**:orchestration 的 `phases/mode/method/completion_check` 控制任务内循环;12-02 后"实例完成不再自动当作方法成功"(只有作者 completion check 成功才提示 EXPLOIT,执行错误/反例提示 REFRAME)——阶段推进的信号源已经换成 Agent 自建证据,内环 L5 的语义是干净的。
  - **外环(进化调度)**:`adapt_every / adapt_on_failure / adapt_rounds / adapt_timeout_seconds` 由 Agent 的 orchestration 组件控制(`orchestration_policy.ts`,默认 1/true/0/120)。**这是三个环境里唯一让 Agent 直接调自己进化节奏的接口,且在"分数=差分"的口径下有最短的收益路径**:前几个实例密集审查(学规律),规律稳定后调大 `adapt_every` 省掉纯开销边界。`resources` 已把 TASK/TASK-child/ADAPT 用量分开,`orchestration_decisions` 记录每次调度选择——L5 外环决策需要的成本事实已在 dossier 里,缺的是真实采用证据。

## 4. L5 专题:统一视角与最大化条件

三个环境的 L5 本质相同:**把"改变工作方式"从散文承诺变成机械生效的执行策略**;接点不同——ARC 是工作集/动作窗/可执行护栏(12-02 已给 `EffectivePolicy.guards` 动作拦截权),FE 是候选 cadence/演化边界/阶段语义,CL 是内环阶段+方法绑定与外环进化调度。

实测采用是全链路最弱环节:FE 一次自主 L5(且依赖提示显式化),CL 零组件,ARC 未经真实验证。从已有正反例反推,L5 要发挥影响需同时满足四个条件;缺一条,模型保守不碰 L5 反而是理性的:

1. **改了必须真的变(执行权)。** FE 的 `compileLoopGraph` 旧 phase 保留缺陷、Prime 记录"orchestration 注入 150 次、显式参与 0"都是反例。L5 v4 的 `use/flow` 直接进投影与执行接点、CL 的调度字段直接改边界行为,方向正确;任何"展示型"L5 字段都应删除或接上执行语义。
2. **机会场景与事实绑定(可识别)。** FE 实测:演化提示只给 L2 JSON 示例时模型只写 L2;分臂解释各层用途后才出现 L4/L5。L5 的触发描述必须指向可观测事实——"同一阶段 N 次无进展""发现从未进入验证""剩余评估次数 < M""ADAPT 连续 K 次无变更"——而不是抽象的"可以调整循环"。这些事实已分别存在于 PassResult/no_progress、process_evidence、预算账本;缺的是在演化输入里与 L5 选项同屏。
3. **风险受控(敢改)。** L5 改坏循环的代价大于改坏一条 memory。core 四支柱里的试用窗(ActiveTrial,默认 8 action)+ 结算回滚 + lineage 死胡同拦截正是为此;目前只在 ARC 路径接线。泛化时试用窗的"步"要换单位:FE 按候选数(如 2 个候选),CL 按实例数(如 2 个实例),结算用各自 PassFacts/公开回执统计。
4. **决策输入在场(可判断)。** L5 是资源分配决策,需要预算与成本事实:FE 的 `remaining_model_calls`/墙钟、CL 的 resources 分离窗口。CL 已具备;FE 的演化输入目前以评分反馈为主,预算剩余是否同屏值得核对(低成本改动)。

**最大化 L5 影响的 bench 侧答案**因此不同:FE 上 L5 的第一个高价值候选场景是"预算紧张/无效候选连发时收紧 cadence、跳过低信息演化边界";CL 上是"外环调度自调"(直接省成本=直接改 gain)加"method 绑定把已验证方法交给免调用执行"。两者都比"重排 phases"这种展示性修改更接近分数。

## 5. 状态持久化、memory、上下文长度需求

| 维度 | Frontier-Eng | CL-Bench |
| --- | --- | --- |
| 进程/会话模型 | 每 op 一次性 TS 子进程,状态全靠落盘(`runtime-state.json` + 组件库 + `model-trace.jsonl`) | 常驻 Pi session + 常驻 CPython kernel,`reset()` 全清 |
| 持久化需求 | 低频大粒度:histories{propose,evolve} 分通道、各自 projection 状态、cycle 计数 | 高频细粒度:5 条 jsonl 账本 + 组件版本 + kernel 命名空间(kernel 重启即失效,组件可恢复) |
| memory 核心对象 | 假设→预测→结果链;evaluator 行为模型(噪声幅度、无效模式) | 可证伪的环境/对手模型(check 绑定);方法执行记录 |
| 上下文增长源 | 候选代码+历史+组件正文;**真实事故:propose 输入膨胀到 53,409 字符→超时**(settlement evidence 重复 + evolve 上下文漏入 propose,已修到 8–14k) | 实例事件流(90 scans)+组件;单 session 跨全 rollout 必然超限 |
| 现有上下文管理 | propose/evolve 双通道隔离、各自 reasoning projection;history 字符截断 | dossier 8 事件窗 + 分页按需读取 + reasoning projection(12k 阈值,需 executed 回执)+ 记忆截断/全文按需 |
| 缺口 | 历史候选的"精确引用恢复"粒度粗(整段 history 字符串) | **没有实例边界的工作集换页**:已完成实例的轮次仍滞留 session |

两条共同原则(development-workflow §5 的实例化):

- **热上下文只保留**:当前公开输入/候选、有效认识与反证(L2)、当前计划与下一步(L5 状态行)、预算余量、必要失败;其余一律精确引用按需恢复(CL 已有分页读取,FE 的 history 可向同一形态收敛)。
- **双通道/双会话隔离**:FE 的 propose/evolve、CL 的 TASK/ADAPT 各自独立投影与历史——53k 事故证明混通道是最大的上下文风险源。

## 6. agentic loop 与上下文窗口设计方向

### 6.1 Frontier-Eng

- **节拍**:外部节拍(propose→evaluate→settle|evolve)保留;把演化边界从"固定 cadence 为主"转向**事件驱动为主、cadence 为底**:无效候选、`no_progress_after` 连击、预算阈值穿越触发 evolve,其余边界走零调用 settle。L5 拥有这组参数(现有 `max_actions_per_pass`/`no_progress_after` 已可表达大半,差"预算阈值"一类事件)。
- **上下文窗口**:propose 通道 = 任务文档(已限 12k/3k/4k、总 24k)+ 当前最佳程序 + 配对比较结论(一行/候选:id、valid、分数、decision)+ 活跃组件 + loop 状态行;候选全文/diff 按需。evolve 通道 = 评分反馈 + 结算 + 组件/谱系摘要 + 预算余量。
- **前置修复**:候选编辑协议的无效提案率(find 唯一性校验、截断检测返回格式回执)优先于一切层级实验——矩阵已证明它淹没臂间差异。
- **待议(需用户决定)**:把持久 Python kernel 接入 FE(portable 设计的 §3)会解锁 L1/数值分析,但也加一条常驻进程与新的成本;在"迭代少"的任务形态下不是显然正收益,建议留到协议修复+消融重跑之后再评估。

### 6.2 CL-Bench

- **实例边界换页(最高优先的上下文机制)**:实例完成时把该实例的轮次折叠为"回执 + Agent 自己写的实例小结(L2)+ 组件触达记录",下一实例从组件+小结重建工作集。这与 core 的 `EpisodicMemoryStore`(attempt_end/level_complete 压实、24 条封顶、renderForEvolution/renderForContinuity)**同构:CL 的 instance boundary ≈ ARC 的 level boundary**,是 core 机制最直接的泛化点。没有它,90-scan 的单 session 只能靠投影硬撑。
- **外环调度默认值**:保守方向是保持 `adapt_every=1` 默认但把"连续 N 次无变更审查"作为事实喂给 ADAPT(process_evidence 已含审查历史),让 Agent 自己调大周期;激进方向是把默认改为 `adapt_on_failure=true + adapt_every>1`。**负 gain 样本支持先走保守方向**——默认行为不变,先看 Agent 是否用现有接口自调(这本身就是 L5 采用的可证伪检查)。
- **零采用的断点诊断先行**:按漏斗"机会→识别→投入→候选→装配→使用",首个真实 rollout 断在"识别/投入"之前(20 轮里没有任何组件动作)。候选解释:(a) quick_test 5 实例复用机会本就弱;(b) TASK 提示里组件价值与任务收益的连接不够(系统提示只说"when useful");(c) 模型在意外失败后没有被引到"这值得固化"。下一步应在 spectrum 的 6-scan 诊断 schedule(本地、非官方分数)上先看首次自主创建是否出现,再谈层级设计——不要为零采用先叠机制。

### 6.3 core 四支柱的可泛化映射(实现均需另行授权)

| core 机制(12-02,ARC 已接) | FE 等价物 | CL 等价物 |
| --- | --- | --- |
| lineage.json 谱系/死胡同哈希拦截 | 拦截重复提交的同哈希策略/组件(演化窗口少,重采样浪费更致命) | 拦截"反复 revise 同一 memory 无验证"模式(已有真实失败样本) |
| ActiveTrial 试用窗+自动回滚 | 窗=2 候选,结算用 valid/score 事实;退化回滚父版本 | 窗=2 实例,结算用公开回执+作者 check;probation 已是半成品 |
| 提交前回放门禁(_T 干跑) | 无 _T 轨迹,但有历史 (candidate,score) 对:verify 规则可在其上干跑拒绝 0-support | 作者 check 已在公开回执上执行;补"提交时对最近 K 个公开事件干跑" |
| EpisodicMemoryStore 阶段记忆 | run 太短,优先级低 | 实例边界换页的存储层(§6.2) |
| actor_origin/合规双轨 | 弱需求(无 RESET 类合规问题) | 弱需求;`action_status` 已承担来源职责 |

## 7. 与设计不变量、延后待办的关系

- **通用不拟合**:本文对 poker/spectrum/SHA-256 的任务结构分析是开发侧材料,其中任何具体规律(对手模式、信道结构、吞吐技巧)不得进入 runtime 提示、组件示例或测试期望;runtime 只提供"归纳/搜索"所需的通用机制。各 bench 侧的 carrier 示例(`runtime.ts` 的 carrierGuide、`adapt_prompt.md`)目前是领域中性的,新增示例时保持。
- **Agent-native / 服务支持、Agent 决定**:两个 bench 的 ADAPT/consult 均用工作模型;本文全部"结合点"都以 Agent 自主创建/调用为采用口径,机制只负责降低首次获益的决策数与往返。
- **延后待办**:A(adapter 职责边界)——FE/CL 适配器与 core 的依赖方向已成形(connector→core 公开接口),A 的模块契约条目有了两个非 ARC 实例可以对照,仍未勾选;D(压缩后认知连续性)——§6.2 的实例边界换页是 D 在 CL 上的具体形态,落地时需按 D 的验收(关键假设/反证/未完成实验跨压缩保留)检查,不以落盘为完成。B/C(子研究与父子通信)在两个 bench 上均未触及,保持开放。

## 8. 下一步可证伪检查(按优先级,均待授权)

1. **FE 协议修复验证**:修复后的候选编辑协议在同预算 `full` 臂上无效提案率显著下降(矩阵里 3/8 臂死于协议),然后才重跑 `fixed/l1_l3/l1_l5/full` 消融;推翻条件沿用原记录(full 不优于 fixed 或收益被 L1–L3 解释)。
2. **CL 首次自主采用**:spectrum 诊断 schedule 普通运行中,Agent 是否自主发布并在后续实例实际使用任一组件(含合理不使用的审阅);若仍零采用,单因素改 TASK 提示里的价值连接,不叠加新机制。
3. **CL 外环 L5 采用**:多实例运行中 Agent 是否用 orchestration 调度字段改变 ADAPT 节奏,且 `orchestration_decisions` 显示被跳过的边界确实省了调用;gain 与 token 同报。
4. **L5 机会同屏(两 bench 共用的低成本改动)**:演化输入中把 L5 候选场景与预算/停滞事实同屏后,L5 自主修改率是否从"仅提示显式化后出现一次"上移;负例(合理不选 L5)保留。——已实现并离线验证,真实 provider 对照未跑,见[变更记录](2026-12-02-l5-opportunity-decision-facts.md)。
5. **core 泛化切片**:lineage+试用窗泛化到 FE/CL(§6.3 前两行),以"重复死胡同重采样次数下降、退化变更被自动回滚"为功能验收,真实收益另行对照。

本文不宣称任何未运行实验的结论;上述检查的预算、样本数与停止规则在各自执行前按 development-workflow §6 另行登记。
