# 自进化优化蓝图（共识版）

2026-12-30 · 分支 `tesla-pure-meta` · 面向**设计预期**而非模块清单组织

## 0. 本文地位与上游输入

本文是**共识基线**：三项架构决策已由用户拍板（§1），据此排出双股批次（§3）。它不替代现状报告，只决定做什么、以什么顺序、以什么验收。

上游输入：
- [自进化工程现状（完整合并版）](../reports/2026-12-30-self-evolution-current-state-zh.md) —— 缺陷清单与 8 组本地 Pi 复现的权威来源
- [架构审查](../self-evolution-architecture-review-2026-12-29-zh.md) · [遗留事项](../self-evolution-open-items-2026-12-29-zh.md) · [能力获取与使用](2026-12-29-capability-acquisition-and-use-zh.md) · [进化合同重构](2026-12-29-epoch-process-profile-evolution-contract.md)
- 本轮新增核实与更正见 §5

判据：[开发工作流](../development-workflow.md) §3 四层证据；[架构审查](../self-evolution-architecture-review-2026-12-29-zh.md) §9.5「该缺陷是否让自进化臂系统性地劣于该机制本该有的样子」。

**标注**：`[工程实现]` / `[混合]` / `[架构设计]`；★=本轮亲自核实，◆=可执行核实，○=报告转述未复核。

---

## 1. 已拍板的三项决策

### D-1 · CodeAct 归位：本轮只做 G-ENV，但不得堵死 code 化

**决策**：本轮只解除 TASK/ADAPT 执行基底隔离（G-ENV）。把「进化动作本身 code 化」作为**目标态**保留，不在本轮实施。

**派生的硬约束（本决策的关键含义）**：既然 code 化是目标态，G-ENV 的实现方式就不能把它堵死——

- TASK 侧的 Python 入口与 ADAPT 侧的受限 codemode **必须经 `harness_ctx` 暴露**，而不是在 `host_pi.ts` 各自新增工具注册点（该文件已有 36 个注册点）。
- 这样 Stage E 时 `reflect_component` 可以平移为 `harness_ctx` 里的一组函数，而不必重做执行面。
- **反面做法**（应当避免）：为 TASK 注册一个新的 `python` 工具、为 ADAPT 注册一个新的 `codemode` 工具。那会把两侧的执行面再钉死一层，Stage E 要推倒重来。

### D-2 · 瓶颈识别：宿主只全量呈现客观量

**决策**：宿主不生产瓶颈排序，只把客观量作为**并列事实全量呈现**，不排序、不打标签、不标注异常，由 Agent 自行判定瓶颈。与[进化合同](2026-12-29-epoch-process-profile-evolution-contract.md) §3 的两层开放账本**合并实现**，不另起机制。

**纳入的量**（全部可从运行事实机械导出，不含宿主判断）：
1. 同类动作重复次数（在精确指纹之外，另记按工具名/参数键聚合的次数——不做语义判断）
2. 单位进展成本（token / 墙钟 / 模型调用，分子分母并列）
3. 失败签名分布（按 `diagnostic` 或失败码聚合的计数）
4. 未被消费的事实量（已写入账本但未在后续决策中被引用的条目数）
5. token 三件套：本轮、累计、ADAPT 占比

**宪法合规性**：第四条要求宿主不筛选、不排序、不标注异常；本决策据此执行，且顺带修掉 `diagnostic_snapshot.ts:163` 的零值抑制与 `hardened`/`proseOnly`/`churning` 硬编码标签。

### D-3 · 编排：双股并行

**决策**：股一（让被测系统完整可比）与股二（让判决可信）并行推进，互不阻塞，分别交付。

**理由**：两者无依赖；股一成本低一个量级；若不先做股一，股二修完拿到的任何基线仍然跑在一个「L1 导出通道全死 + 消融口径错配」的系统上。

---

## 2. 设计承诺 → 缺口矩阵

| 设计承诺 | 当前落点 | 最大结构性缺口 | 本轮处置 |
| --- | --- | --- | --- |
| **自进化是机制策略层，能做通用瓶颈识别与突破** | 实现的是**回看反思**：`host_pi.ts:5023-5030` 所有触发信号均派生自已发生的回执；唯一的「瓶颈」是 Agent 手写的 `task_state.bottlenecks` | 没有瓶颈模型；Agent 看不到成本故整类瓶颈不可识别；突破侧唯一真通路（历史对做 dry-run 源）明确未接线 | D-2 补客观量账本；接通 checker 的历史对 dry-run 源 |
| **CodeAct 是顶层范式** | **定位倒置**：进化动作是工具调用 + JSON，唯一真代码的 `workflow-ts-v1` 是缺陷最密面且 `workflow_trial.ts` 整体是死的；TASK/ADAPT 执行基底不相交 | G-ENV 隔离；代码→组件靠手工誊写（12 KB 上限、不能提升 CLI 脚本） | D-1 做 G-ENV，按 §1 的硬约束实现 |
| **自进化与任务协同** | 通道单向偏斜：TASK→ADAPT 两条，ADAPT→TASK 仅 `adaptHandoff` 单槽覆写截 240 字无 TTL | **缺共享目标函数**：ADAPT 的产出不进任何目标；唯一经济耦合（payback gate）在平台期死亡螺旋 | 本轮只修实现项；共享目标函数留待 G-ATTR 定案后设计 |
| **判决与信用可信**（前三条的前提） | 谓词数学错、回执三跳失真、`checker` 虚计干预、MWLE 给未调用工具 +1、G-P6 被早激活击穿 | 归因词表二元分裂（G-ATTR）；回执四维正交状态被压扁进 `status+valid` | 股二全部 |

---

## 3. 双股批次与可证伪验收

### 股一 · 让被测系统完整可比

| # | 项 | 性质 | 证据 | 最小可证伪验收 |
| :---: | --- | :---: | :---: | --- |
| **L0** | Linux `bwrap` 把 `.harness_tools` 挂 `--ro-bind`（`pi_launcher.py:786-790`），宿主机只 `mkdir` 空目录（`pi_algorithm.py:2364-2366`），容器内 `syncExportTools()`（`host_pi.ts:774`）写入被整个 `try` 吞掉 | `[工程实现]` | ★ | Linux `bwrap` 内 `import harness_ctx` 成功，且发布的 L1 工具可从 `.harness_tools` 导入；写入失败不再静默（改为记录到过程证据） |
| **L1** | 实验口径对齐：①CL-Bench 上 `phase4_stage4_floor` 两臂逐字节相同 ②CL-Bench 上 P0≡P1 ③直接运行默认开 Stage 4 两项而矩阵 B1 全关 | `[工程实现]` | ◆①② ★③ | 所选臂之间的差异字段若全部落在当前 benchmark 不转发的集合内，启动器拒绝开跑；直接运行与矩阵 B1 的有效配置可一键 diff 且为空 |
| **L2** | D-2 客观量账本 + token 三件套进 TASK 提示；顺带修 `diagnostic_snapshot.ts:163` 零值抑制与硬编码定性标签 | `[架构设计]` | ★ | TASK 提示可见当前/累计 token 与 ADAPT 占比；零值类目全部出现；提示中不含 `hardened`/`churning` 类宿主定性词 |
| **L3** | G-ENV：按 §1 硬约束，经 `harness_ctx` 为 TASK 开 Python 入口、为 ADAPT 开受限 codemode | `[架构设计]` | ★ | 同一段代码在 TASK 与 ADAPT 两侧均可执行；`host_pi.ts` 工具注册点数量不增加 |
| **L4** | **跨臂比较器**（原 P2，2026-12-30 提前）：吃 `summary.jsonl`，按臂聚合原始计量与分母，输出逐对表、配对差、每个派生比率的显式归一化口径；原始总成本与派生比率并列保留 | `[架构设计]` | ★ | 给定两臂的 `summary.jsonl` 能产出一张配对差表；`valid_rate` 不再恒 null |
| **L5** | **cassette 录制/回放**（原 P2，提前）：在 `StreamingBudgetProxy` 加 `FRONTIER_CASSETTE_DIR` + `MODE=record\|replay`，按请求序号匹配、产出首个分歧点报告 | `[架构设计]` | ★ | 同一配置两次回放逐字节一致；机制改动后能报出第 N 个请求的 diff |

> **L4/L5 的提前理由（2026-12-30 拍板）**：二者原在 P2。若以论文为目标它们必须提前——没有 L4 连一张表都出不来，L5 是把配对样本量做上去的唯一现实手段。详见[研究设计](2026-12-30-slse-research-design-zh.md) §4 的阻塞清单 B-1/B-3。**L4/L5 不依赖股二，可立即开工。**

### 股二 · 让判决可信

| # | 项 | 性质 | 证据 | 最小可证伪验收 |
| :---: | --- | :---: | :---: | --- |
| **J0** | `success_predicate` 数学错（`threshold` 同时当锚点与阈值，非负计数永不可满足）、缺 `inconclusive` 第三态、`window_end` 取 `Math.max` 无法表达末次达标 | `[混合]` | ○复现表一 | 拆 `anchor`/`target`/`min_delta` 三正交字段后，复现表一五行全部给出符合直觉的判决；缺基线产出 `inconclusive` 而非 `rolled_back` |
| **J1** | 回执三跳失真：评测器异常→`rejected`、当轮无提交→权威失败、噪声丢在嵌套对象、重复提交仍扣窗口 | `[混合]` | ○已复现 | 在 Python↔TS 边界确立六维正交回执契约（执行完成/内容有效/权威来源/基础设施错/噪声/重复）；送入八类回执后权威窗口与判决逐一符合预期 |
| **J2** | 归因分层：`checker` 报告即记 `intervened:true`（`host_pi.ts:2115`），同时 `latestRoleOutputs.clear()`（`:4864`）清掉观察正文；MWLE `window_improved` 不检 `window_invoked`（`evolution_policy.ts:378`） | `[混合]`+`[架构设计]` | ○已复现 | 严格拆分曝光→读取/调用→观察送达→阻断/改行动→净收益五层；未调用工具在分数上涨窗口得 0 而非 +1 |
| **J3** | G-P6 被击穿：`host_pi.ts:5963` 在 `publish()` 后立即 `system.activate()`，创建当轮试用落入正式采用 | `[混合]` | ★ | 解耦「组件可调用性」与「trial 开窗时机」后，创建当轮调用只落 `trial_invocations`，不计入谓词窗口；**P-6 在此之前不得标记为已关闭** |
| **J4** | 事实保真四项：`isVerifiedMemory()` 只排除 `counterexample`（`host_pi.ts:6281`）；`latestRoleOutputs.clear()` 跨单元清空；dossier 同单元 `seq` 平局取最旧 5 条；`experiment_ledger` 趋势取最旧 3 条并倒置 | `[工程实现]` | ○已复现 + ★ | 四种记忆状态仅正证注入；checker 观察送达下轮；「recent failures」确为最近；趋势方向与实际一致 |

---

## 4. 仍待拍板（不阻塞本轮，但 J1/J2 收口前须定）

| 代号 | 问题 | 倾向 |
| --- | --- | --- |
| **G-ATTR** | 结算与判决以哪套归因词表为真值源 | (a) 让 trial 判决改用系统 A 词表 |
| **G-0** | TASK 现场沉淀 vs ADAPT 集中造能力的职责边界 | 待议（G-ENV 落地后现象会变，宜之后定） |
| **G-P** | TASK 全局总预算与不可裁切底线；Frontier 压缩策略 | 待议 |
| **C2** | 多 workflow/policy 并存时的所有权规则（`live().at(-1)`） | 待议 |
| **G-LAYER**（本轮新提） | 活路径按载体自动赋层（`capability_model.ts:34-41` + 7 处调用）而层语义只在 `host_serve` 渲染；撞宪法第六条之二「不得把一套固定层级写进宿主」 | (b) 取消自动赋值，未声明即无层，归因处显示「未声明」 |
| **G5 第 2 条** | `adapt_rounds` 宿主兜底覆写组件显式声明（`host_pi.ts:5205,5270`） | 并入 J1 一起修 |
| **G-K** | 哪些 kind 应当合并或删除 | Stage E 前须定 |

---

## 5. 本轮的核实与更正（对上游报告）

- **成立并已核实**：`host_pi.ts:5963` 提前 `activate()` ★；Linux `bwrap` ro-bind ★；`review_mode` 默认 unified 吊起双轨/`task_demand`/`strategyEveryN` ★；`model_failure` 默认订阅无发射者 ★；零值抑制与宿主定性标签泄漏 ★。
- **更正自己上一轮的措辞**：`advisory_trials` 旋钮确被 `host_pi.ts:371` 的 `|| !verifiedOutcome()` 吃掉，但 Frontier 默认本就是 `True`（`pi_algorithm.py:98`），实际危害远小于当时表述。
- **推翻的假设**（记录以免重挖）：B1「无触发器构成自举死锁」不成立——`defaultEvolutionEvents` 是每结算从摩擦信号重算（`host_pi.ts:5023-5051`），且 TASK 侧 `request_evolution` 不受空事件表约束（`:5242-5253`，被锁时 `:6188-6191` 显式回报）；`defined_total=0` 不是审计 glob 假象——`lineage.json` 是顶层数组且带 `kind`/`name`，会被逐条计入。
- **trial 判决并非全不可达**：`trial_controller.ts:394-417` 的 `hasPredicate` 分支不受 `advisoryOnly` 约束，`:398-399` 给出 promoted/rolled_back、`:409-414` 真执行 restore/retire。不可达的是**无谓词组件**的判决路径，而那是�provider 不得给组件打分的刻意设计。**后果是 Negative Evolution Rate 的分母只含带谓词与自动 role 的组件**，须写进指标定义。

---

## 6. 明确不做

- 真实模型基线拿到之前**不做 Stage E**（进化动作 code 化、kind 合并）。
- G-P 定案之前**不让 `P` 可进化**。
- 本轮**不动** `host_serve.ts` 与 ARC `thin/layered` 两路（次要路径，遗留事项 D2 待确认是否仍有使用者）。
- 不把 P-4（`enable_python_tool` 打开时的构造性死锁）当主线阻塞项。

---

## 7. 证据层级声明

按[开发工作流](../development-workflow.md) §3：本文 ◆ 项为可执行核实（dry-run 产物逐字节比对），★ 项为源码亲自核实，○ 项引自上游报告的本地 Pi 复现、本轮未逐条复核。

**本文无任何条目构成「自主采用」或「净收益」层级的声明。** 股一 L0/L1 属「全链路可达」层的反面结论；股二全部属诊断证据。真实 provider 配对对照未进行。
