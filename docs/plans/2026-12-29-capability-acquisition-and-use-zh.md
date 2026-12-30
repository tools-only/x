# 自进化最终方案：认知状态、能力获取与瓶颈突破（2026-12-29）

`tesla-pure-meta` · 基线 `65b7b56` · 依据[设计宪法](../SELF_EVOLVING_AGENT_CONSTITUTION.md)、[开发流程](../development-workflow.md)。本文用于开发与验收，**禁止注入任务上下文**。

**证据等级**：`★` 为本文作者在 `65b7b56` 上直接读码核实（附行号）；`○` 为引用他人报告未逐条复核；`◇` 为由已核实事实推导、未在运行中观察。

**与其他文档的关系**：

| 文档 | 职责 | 冲突时 |
|---|---|---|
| 本文 | **命题、判据、批次排序、修宪决定的真值源** | 以本文为准 |
| [对齐修复方案](2026-12-29-self-evolution-alignment-remediation-zh.md) | 批次 A–D 的**切片细节** | 细节以该文为准 |
| [遗留事项](../self-evolution-open-items-2026-12-29-zh.md) | 各事项的**状态** | 状态以该文为准 |
| [架构审查](../self-evolution-architecture-review-2026-12-29-zh.md) | 缺陷清单与根因链 | 事实以该文为准 |
| [进化合同设计](2026-12-29-epoch-process-profile-evolution-contract.md) | epoch / 两层账本的目标形态 | 受 §9 修宪决定阻塞 |

---

## 0. 命题

### 0.1 定义

> **Agent 在求解过程中自主识别限制任务进展的因素，通过改变自身的感知、表征、推理、行动或反馈能力，使后续求解获得可验证的改善。**

"推理卸载"是实现该命题的**一条路径，不是命题本身**。

### 0.2 自进化的三个作用对象

设 Agent 在时刻 *t* 的行动为 `a_t ~ π_θ(a | C_t, A_t)`，其中 `C_t` 是**模型本次推理实际可见的上下文**，`A_t` 是可执行动作空间，而

```
C_t = P(T_t, H_t, E_t, K_t, S_t, B_t)
```

（任务与目标、行动与实验历史、环境反馈、知识与假设、自身能力与运行状态、剩余资源与约束，由装配策略 `P` 组织）。

| 对象 | 含义 | 覆盖批次 |
|---|---|---|
| **Information** | 改变 Agent 能获得的信息 | 轴 I（批次 -1） |
| **Action** | 改变 Agent 能执行的操作 | 轴 II（批次 0） |
| **Context Policy `P`** | 改变信息与操作**如何被组织、选择和使用** | 批次 -1 修对它；**Stage E 才让它可进化**（§6、§7） |

两个 Agent 即便模型、工具、历史、预算完全相同，只要 `P` 不同，任务表现就可能显著不同。**`P` 既是自进化发生的基础，也是自进化应当优化的对象。**

### 0.3 自进化的三类价值

| | 推理卸载 | 能力扩展 | 问题重构 |
|---|---|---|---|
| 已知如何完成 | 是 | 部分或未知 | 原方法可能有根本局限 |
| 需要重复出现 | 通常需要 | **不需要** | **不需要** |
| 需要多次复用 | 通常需要 | **不一定** | **不一定** |
| 核心价值 | 节省成本 | 突破能力边界 | 改变问题难度 |

**判据必须覆盖后两类。** 一个花 20k token、只调用一次、但解决了原本无法完成的任务的求解器，按"复用次数"判据会被判失败，按 §0.1 的命题是一次成功的自进化。

L1–L5 分层设计的本意正是覆盖这三类；后续抽象换了形式，**内核的这一意图不变**。

### 0.4 两种已观测的失败形态 ○

| 形态 | 现象 | 机械解释 |
|---|---|---|
| **A · 冷启动零沉淀** | Phase 3 Pilot `B1`：19 次 heredoc、6 次 `cat >`、9 次 `.replace`，`defined_total = 0` | §2 轴 II 的沉淀摩擦 + §1 轴 I 的"看不见重复" |
| **B · 行政件膨胀** | 旧版 14 轮烧 737k adapt token，产出 `shown=11 / used=0` 的 memory、调用 0 次的提交门禁、28 错 17 的去重门禁 | **§1.1 V-1——主臂上 ADAPT 的结论对 TASK 结构性不可见** |

两组数据来自他人提供的运行复盘，**本文作者未核对原始产物**（[遗留事项 B3](../self-evolution-open-items-2026-12-29-zh.md)）。排序依赖这两组数字；若核对后不成立，排序须重做。

### 0.5 试金石

> 它是在帮 Agent **在解题现场看清自己卡在哪、当场造出能力、立刻用于那个瓶颈并看到结果**，还是在诱导一个脱离现场、且看不见自己结论去向的旁观者**写更多无人使用的规章**？

---

## 1. 轴 I · 认知状态（Information + Context Policy）

**Agent 是按它看到的东西行动的，不是按 `events.jsonl` 里记了什么行动的。** 记录不等于呈现。四个缺陷均已核实到行。

### 1.1 V-1 · `starter_pack` 把认知基础设施与求解策略绑在一个开关上 ★

`pi_algorithm.py:142`：`_default_starter_pack(arm) = arm not in {"pure_meta", "static_matched", "pure_reason", "fixed"}` —— **`pure_meta` 默认 false**；`config/ablations/phase3_pure_meta.json` 中 `A`/`B0`/`B1`/`B1_job_facts`/`B2`/`B1_periodic` 显式为 `false`，仅 `C`/`D`/`L_full` 为 `true`。

`starterPackEnabled`（`host_pi.ts:361`）同时关闭四样东西：

| 位点 | 被关闭 | 性质 |
|---|---|---|
| `:6353` | **`Latest ADAPT handoff` 不进入 TASK 提示词** | 认知基础设施 |
| `:6435` | `decisionBrief`（任务×能力整合视图，`task_state.ts:863`） | 基础设施 + 引导 |
| `:6139` | `orient_next_step` 工具**不注册** | 动作入口 |
| `:373` | `seedMethodSkill` | 人工求解策略 |

**后果（形态 B 的机械解释）**：主 pure_meta 臂上，ADAPT 写的 note、改动清单、抽象建议全部止步于被关闭的 `adaptHandoff`。**唯一能抵达 TASK 的 ADAPT 产物是组件本身**——自动挂载的工具、注入的 memory、拦截器。于是一个理性的 ADAPT 必然收敛到造拦截器与贴纸：**那是仅有的、有投递通道的输出形态。建议会蒸发，门禁不会。**

同时这是 `pure_meta` 实验的公平性问题：被比较的 A 与 B\* 全部缺少整合决策视图，`D`/`L_full` 有，**"starter pack 的内容"与"是否拥有基础认知条件"被混在同一个因子里**。

> **第 1 项已解决（切片 -1-2a / G-V1 选项 (a)，2026-12-30，`4c7a8e1`）**：`:6422` 的 `adaptHandoff` 不再受 `starterPackEnabled` 门控。判据不是代码而是**内容**——handoff 只含审阅自己的 note 与审阅自己改了什么，**没有任何人工撰写的内容**，因此属客观层。引导层（`orient_next_step` 注册、Decision Brief 消息、orient 触发标签）**仍受门控**，两层自此可分离。
>
> **代价（决策自带，非补丁副作用）**：此前各臂在"审阅结论是否有投递通道"这一维度上的数据**不可比**。
>
> 三条编码了相反意图的既有断言已改写，每条的依据都是 handoff 的内容而非新代码：
>
> | 断言 | 原状 | 改写后 | 旧树上 |
> |---|---|---|---|
> | `kernel_phase2:129` | 断言 handoff 被抑制；**但写法本身是空泛的**——无审阅记录时 handoff 无论门控如何都为空 | 种入一条审阅，同时断言两层：handoff 已投递、brief 消息仍缺席 | **失败**（本项红控） |
> | `kernel_phase2:273` | 经 handoff 见证 starter_pack 门控 | 改经引导层见证（`orient_next_step` 未注册） | 通过 |
> | `kernel_core_ablations:556` | 同上 | 改经引导层见证；且 brief 走 **message** 而非提示词文本，故断言返回值而非 `systemPrompt` 子串（后者无论门控如何都成立，属空泛） | 通过 |
>
> 后两条**在新旧两树都通过**，说明它们守的是引导层、与本改动正交；pure_meta 卫生因此并未被削弱，只是改由真正属于 Starter Pack 的那一层来守。
>
> **第 2、3 项已解决（切片 -1-2b，2026-12-30，`61b21d1`）**：`starter_pack` 不再决定 brief **是否存在**，只决定**渲染哪一层**。
>
> | 层 | 内容 | 对 `starter_pack=false` 的臂 |
> |---|---|---|
> | 客观层 | `objective facts`、`TASK commitment`（Agent 自己记的假设/下一步/working_set）、`ADAPT view`（审阅自己的瓶颈与观察）、`claims` 与矛盾状态、`current experiment`、`relevant resources`（能力清单**含调用入口**）、`last orient decision`、待决提案**本身** | **可见** |
> | 引导层 | 触发标签 `triggers=`、"使用 `orient_next_step`" 的指示句、`recommended_components`、`decide with respond_proposal(...)` 的行动号召 | 仍受门控 |
>
> **`orient_next_step` 的归属已定：维持门控。** 它是**动作入口而非视图**，正是 V-1 所作的区分，故归引导层；-1-2a 已把它作为门控的见证点。
>
> brief 的另外两个抑制条件**未动**，仍整块抑制：`rolling_summary` 有自己的聚合预算，`legacy_unverified` 不得获得其对照从未有过的视图。
>
> **遥测口径守住了纯元卫生判据**：`decision_briefs_shown=0` 是 `config/ablations/phase3_pure_meta.json` 明示的判据，故客观层改报 `objective_brief_shown`，**该判据语义不变、消融配置无需改动**。

### 1.2 V-2 · 上下文装配无总预算，且遥测口径错误 ★

`host_pi.ts:6512` 以一个模板串拼接约 16 段（executionSurface、unitEconomics、selfViewBlock、continuity、inline、candidates、adaptHandoff、autoActiveSummary、组件索引、待审组件、loop phase、controls、latestCheck、latestMethod、latestCompletion、latestRole），**全程无聚合字符上限**。`projectionThreshold = 12000`（`:451`）管的是推理投影，不是提示词装配。

局部预算在 Frontier 上被收紧：`pi_extension.ts:563` 设 `compactMemoryInlineMaxChars: 600`，`host_pi.ts:6265-6270` 据此算出 `memCap = 600`、`stateCap = Math.min(600, Math.max(400, 600)) = 600`，传给 `continuity.render(stateCap)` 与 `renderWorldState(ws, stateCap)`。

**而 `:6496` 的 `continuity_delivery.max_chars` 在非 rolling_summary 模式下恒记 `2400`——与实际传入的 600 差 4 倍。** 当前**无法从运行日志判断真实上下文压力**，G-c 所需的数据不存在。

#### 已实测（切片 -1-1 落地后，6 单元脚本化运行，`pure_meta`，无已发布组件）★

| TASK 提示词分段 | 字符 | 占比 |
|---|---:|---:|
| continuity（9 段合计 2322） | 2323 | 61.0% |
| self_view | 661 | 17.4% |
| execution_surface | 599 | 15.7% |
| unit_economics | 207 | 5.4% |
| base / 残差 | 16 | 0.4% |
| inline_materials / candidates / **adapt_handoff** / auto_active / callable_index / needs_review | 0 | 0% |

continuity 内部：`episodes` 824、`shared_state` 661、**`continuity` 568（`state_cap=600`，已在截断）**、`experiment_state` 181、`world_state` 84。

**本次测量揭示的新问题**：唯一受上限约束的渲染器产出的是**第三大**的段，而比它更大的两段（`episodes` 824、`shared_state` 661）**完全没有上限**。也就是说 600 这个 cap 并不控制提示词规模，它只决定 Knowledge 视图能活下来多少，同时让历史自由增长。**与 V-3 合起来看：被截断的恰是承载瓶颈线索的那一段。**

这是地板值：真实运行有已发布组件、memory 与 ADAPT handoff 时，`inline_materials` / `callable_index` / `auto_active` 都会非零，总量更大、continuity 占比更低。`adapt_handoff=0` 与 V-1 一致，但本次运行未必触发过 ADAPT，**不作为 V-1 的独立证据**。

#### V-2 的另一半：ADAPT dossier 同样无分段尺寸 ★（切片 -1-5，2026-12-30）

V-2 此前只覆盖 TASK 侧。审阅侧的**测量**缺口是对称的：`adapt-requests.jsonl` 记了 `dossier_chars` 与 `sections_present`（**只有段落名单，没有任何段落尺寸**），且该记录只在 `_cognitive_adapt_begin` 的 native_turn 路径写；模型驱动路径（`runPendingEvolution` → `captureRequest`）连名单都没有。

**但预算缺口不对称——而且方向与原判断相反。** 核实 `host_pi_compact_dossier.ts` 后：ADAPT 侧**已经具备 TASK 侧所缺的全部机制**。

| 机制 | ADAPT dossier | TASK 提示词 |
|---|---|---|
| 聚合硬上限 | **有**：`COMPACT_DOSSIER_LIMITS`（`:9`）= engineering 8000 / strategy 6000 / unified 12000 字符 | **无**（§1.2 正文） |
| 显式丢弃顺序 | **有**：五级阶梯，末级按 `lowerPriority` → 体积逐段驱逐（`:1061-1078`） | **无** |
| 受保护段集合 | **有**：`protectedSections` 按轨道分（`:1046-1048`） | **无** |
| 丢弃行为可观测 | **有**：`omitted_sections` 保证上报，装不下就先驱逐别的段也要留住这个通知（`:1093-1114`） | **无** |
| 降级不破坏可解析性 | **有**：显式声明"永不按字节截断 JSON"（`:1044`） | 不适用 |

**因此 §1.2 要为 TASK 侧设计的"总预算 + 显式丢弃顺序"不必从零发明**：审阅侧已有一套在产的先例，含分轨道上限、受保护段、低优先集合与丢弃通知。G-c 应当按"能否照搬这套阶梯"来问，而不是开放式设计。

> **已实现（2026-12-30，`bbe9bd5`）**：在 `buildBoundaryDossier` 的**两条返回路径共同的收口处**记 `adapt_dossier_assembly`（`total_chars` / `section_chars` / `residual_chars`），因而 compact 与 legacy 两种模式、native_turn 与模型驱动两条路径**一并覆盖**。dossier 是 JSON，段落即顶层键，故**逐段尺寸可精确求得**，不像 TASK 侧需手工枚举——`residual_chars` 为 0 当且仅当键、值与 JSON 标点合起来正好等于交付串，漏记或重复记都会立刻暴露。**只测量，不丢弃、不重排。**

**已实测（地板值；脚本化单元元边界，`compact`/`unified` 轨，零已发布组件）★**

| dossier 段落 | 字符 | 占比 |
|---|---:|---:|
| `objective_facts` | 699 | 25.5% |
| `task_signals` | 426 | 15.5% |
| `task_state` | 238 | 8.7% |
| `control_surface` | 232 | 8.5% |
| `kernel_cadence` | 218 | 7.9% |
| `evolution_economics` | 201 | 7.3% |
| `proposal_funnel` | 117 | 4.3% |
| `recent_state_updates` | 90 | 3.3% |
| `cadence_and_budget` | 79 | 2.9% |
| 其余 7 段（`recent_failures_and_checks` 34、`latest_receipt` 20、`l4_and_continuity` 20、`workspace_delta` 17、`trigger_mode` 16、`trigger_signals` 12、`reflect_track` 9） | 128 | 4.7% |
| **JSON 键名与标点** | **315** | **11.5%** |
| 合计 | 2743 | 100% |

**本次测量揭示的两点**：其一，16 段中**有 11.5% 是序列化开销**（键名、冒号、逗号、花括号），这是任何段落预算都无法削减的固定成本，设计预算时必须先扣掉；其二，冷启动状态下占比最高的两段 `objective_facts` + `task_signals` 合计 41%，而它们恰是**宿主计算出来的客观轨迹**，不随组件数量增长——真实运行中组件注册表与过程证据会膨胀，这两段的占比会被稀释，**但 315 字符的结构开销会随段落数线性增加**。

**诚实边界**：这是地板值，不代表形态 B。仓库内无历史 run 产物（`adapt-requests.jsonl` 零份），真实分布须等下一次付费运行；本切片交付的是**测量能力**，不是形态 B 的归因。

> **自我更正（同日）**：本节初稿写"形态 B 的 737k ADAPT token 正是花在这里"——**不成立**。dossier 受 ≤12000 字符硬顶约束（约 3000 token），737k 需要约 245 次审阅才能由 dossier 单独解释，与实际审阅次数不是一个量级。**形态 B 的 token 绝大部分不在装配的提示词里，而在审阅会话内部的轮次**：每轮模型输出、工具结果、多 pass 与多 round 累加。这一归因**现有记录就能回答**——`recordProcess({type:"usage", actor:"adapt"})` 逐条记了每轮用量，`evolutionEconomics.recordAdaptTokens` 做了聚合；缺的是把它按 pass/round/工具切开，不是缺数据。**在那之前不得把形态 B 归因于 dossier 规模。**
>
> **已补齐该归因所需的计量（切片 -1-6，2026-12-30，`22422e8`）**：原记录只有 `round`，既无 `pass`（双轨审阅每个 pass 的 round 都从 1 重新开始，两者无法区分），也没有任何"本轮实际重发了多少上下文"的量。现在每轮 `usage` 记 `prompt_chars`（`systemPrompt` + 序列化后的 `messages`）与 `messages_count`，每条 `tool` 记 `result_chars`（**全长，不是 300 字符预览**），且每个 pass 发出的全部记录带 `pass` 与 `reflect_track`。
>
> **这使一个具体机制变得可证伪**：`evolution_session.ts` 的 `messages` 只增不减，任一轮拉进来的工具结果会在其后每一轮**被重新发送**，因此审阅成本随"早期轮次拉了多少证据"增长，而非随 dossier 增长。测试断言第 2 轮的 `prompt_chars` 严格大于第 1 轮，把这条增长路径钉成回归用例。

#### V-2 的第三块：审阅会话没有任何上下文管理 ★（核实于 -1-6 之后，2026-12-30）

`evolution_session.ts` 对 `messages` 只有 `push`（`:143` 模型回复、`:218` 工具结果），**全程无折叠、无裁剪、无压缩**。而 TASK 侧有 `foldIntraEpisodeToolResults`（`host_pi.ts:6601`）把较旧的大块工具输出折成可用 `read_folded_output` 取回的引用。**ADAPT 已经持有 `read_folded_output`**（在 `ADAPT_ALLOWED_TOOLS` 中，模型驱动路径也注册了），却没有任何东西会去折叠它的历史。

> **更正（2026-12-30，实现 G-FOLD 时自我推翻）：上段"审阅会话没有任何上下文管理"说过头了。** 折叠**已覆盖 native_turn 路径**——`pi.on("context")` 中由 `activeAdaptTurn` 守卫的那一支（`host_pi.ts:6719`）就调用了同一个 `foldIntraEpisodeToolResults`。无界的只有**模型驱动路径**（`runPendingEvolution` → `runEvolutionSession`），它自建 `messages` 数组、从不经过该钩子——**而下表的实测正是走这条路径**。因此缺口是路径特定的，不是 ADAPT 整体的。

**实测（8 轮脚本化审阅，每轮读一次 `read_process_evidence`）★**：

| 轮 | 本轮重发 `prompt_chars` | 本轮读入 `result_chars` | 累计已发送 |
|---:|---:|---:|---:|
| 1 | 3,142 | 1,388 | 3,142 |
| 2 | 4,822 | 1,954 | 7,964 |
| 4 | 9,880 | 3,088 | 24,912 |
| 6 | 17,207 | 4,223 | 55,379 |
| 8 | 26,805 | 53 | **103,906** |

**一次 8 轮审阅共发送 103,906 字符（约 26k token），而真正读入的证据只有 21,672 字符——放大 4.8 倍**，末轮单轮重发量是首轮的 8.5 倍。放大系数随轮数**二次增长**，不是常数。

**两点推论**：其一，737k / 26k ≈ 28 次审阅即可解释形态 B，量级完全吻合——**放大器是重发，不是 dossier**（与上面的撤回一致）。其二，`result_chars` 逐轮递增（1,388 → 4,791）是因为**审阅在读自己刚写进去的过程证据**：它每轮都把自己的记录写进 `process-evidence.jsonl`，下一轮再读回来，于是既读得更多、又被重发更多次。这是一条自我放大的回路，不是单纯的线性累积。

**诚实边界**：这是脚本化会话，每轮固定读一次；真实审阅每轮可能多次调用工具，放大更甚，也可能提前 `finish_evolution`，放大更轻。本测量给出的是**机制与量级**，不是真实分布。

> **已处置（切片 -1-7 / G-FOLD 选项 (a)，2026-12-30，`1ff8848`）**：把**已有的** `foldIntraEpisodeToolResults` 接到模型驱动路径（`runEvolutionSession` 新增可选 `foldMessages` 钩子，由宿主传入自己那一个）。因 ADAPT 本就持有 `read_folded_output`，折叠**有损外观、无损信息**。
>
> 工具调用 id 在折叠时按边界序号加前缀：产物库按 id 记忆化，若某个 id 已被 TASK 侧折过，引用会解析到**另一个工具的文本**——那是正确性缺陷而非成本缺陷。
>
> **配对实测（14 轮脚本化审阅，默认阈值）★**：
>
> | | 关闭折叠 | 开启折叠 |
> |---|---:|---:|
> | 末轮重发 | 67,541 | **49,018**（−27%） |
> | 全程发送 | 401,051（约 100k token） | **343,793**（约 86k token，−14%） |
> | 首轮→末轮放大 | ×21.5 | ×15.6 |
>
> **幅度有限，如实声明**：默认保留最近 4 条全文、其余只做头 300 / 尾 400 的裁剪；且在上表 8 轮那个规模上**默认阈值根本不触发**（`batchChars=8000` 达不到），这是刻意的 KV-cache 保全。**真正的杠杆在阈值**，调阈值是另一个决策（它拿 KV-cache 命中率换重发量），本切片不动。
>
> **代价**：改变了所有臂的审阅重发量，已跑数据在审阅成本维度不可比。

### 1.3 V-3 · 压力下保留最旧的观察，丢弃最新 ★ — **已解决（切片 -1-3，2026-12-30）**

> **解决方式**：`continuity_state.ts` 的压缩路径改为按新近度取每组头部（与 `anchors()` 的 `slice(-N)` 同向），并移除 `allowedKinds` 过滤——`priorityOrder` 只决定次序，可见性交给预算。`VALID_FACT_KINDS` 的默认序本就把 `refuted`/`failure`/`constraint` 排在前，故失败事实不会因此降级。
>
> **证据**：新增两个定向用例；**正交单点变异**确认各自独立被守住（只恢复过滤器 → 仅可见性用例失败；只恢复取头序 → 仅新近度用例失败）。回归 510 例 490 通过，失败 20 条与基线逐条相同，零新增；tsc 48 / 边界 4 与基线一致。
>
> **一处意图变更须留痕**：`kernel_phase1_honest_boundaries.test.ts:74-76` 原断言"默认序下截断会省略 hypothesis"，该性质是靠**无视预算删除整类**实现的。架构审查 §3.3 已独立将其判定为违反第四条（不筛选），故本轮按新意图改写该断言为"默认序下 refuted 排在 hypothesis 之前且不删除它"，并补一条"预算吃紧时按成本而非按类别淘汰"（`render(420)`）。**这是意图变更，不是为通过而改期望值。**

以下为修复前的记录，保留以支撑 §1.2 的测量与 §5.1 的排序理由。

`continuity_state.ts` 内有两套方向相反的新近度策略：

| 路径 | 行为 |
|---|---|
| 无压力（`:118`） | `digests.slice(-2)` —— 保留**最新**两条 |
| 有压力（`:148` + `:156`） | `entries` 先取每组 `slice(0,1)`，digests 组第一条是**最旧**一条；`slice(1)` 之后落在尾部先被砍 |

`recordDigest`（`:95-96`）按 `componentRef` 去重，而 ref 含版本号（`tool/<name>@v<n>:<hash>`），故同一分析器的 v1/v2/v3 是三条独立记录，按插入序排列。**在 600 字符预算下保留 v1、丢弃 v3。**

附带：`render` 的过滤器（`:135-139`）超限时，若 Agent 未声明 `priorityOrder`，`allowedKinds` **只剩 `refuted`/`failure`/`constraint`**；若声明了，未列入的类同样被整类排除——**排序旋钮同时是过滤器**（架构审查 §3.3 原标 `○`，本文核实为 ★）。

**这一条直接打在瓶颈发现上**：识别瓶颈所需的事实恰好可能在上下文最紧时消失，**而上下文最紧时正是瓶颈存在时**。修掉 P-2（`latestRole` 单槽）不解决本条。

### 1.4 V-4 · TASK 没有结构化过程证据的入口 ★ — **已核实（切片 -1-4，2026-12-30）**

> **结论：`read_folded_output` 不是等价替代。** 三处差距，均已核实到行：
>
> 1. **粒度**：`read_process_evidence` 暴露五类**结构化来源**（`process` / `reviews` / `checks` / `findings` / `public`），可按 `event_type`、`actor` 过滤并分页（`host_pi.ts:2227-2235`）；`read_folded_output` 只按 ref 取**单条工具输出的归档全文**（`:6681`、`readFoldedArtifact`）。路径 II 第 1 问需要的是跨单元聚合，TASK 做不到。
> 2. **可发现性**：ref 只在发生折叠/溢出的那一刻随提示词给出（`:1543`、`:6593`）。`foldedArtifactByKey` 仅用于存储、去重与**在提示词里报一个数量**（`:1287`），**全仓没有任何枚举 ref 的入口**。于是 Agent 被告知"folded_outputs=N archived，调 `read_folded_output(ref)` 可恢复"，却无法得知那 N 个 ref 是什么——ref 一旦滚出上下文即不可恢复。
> 3. **覆盖面**：只有被折叠或溢出的输出才会归档。未折叠的输出根本没有 ref，无从恢复。
>
> **本切片按方案只核实不改**（通解留给 Stage E 的 Inspect）。但第 2 条是一个独立的、与 G-0 无关的表面缺陷：**宣告了可恢复性却不提供寻址方式**。窄修方案是在 `:1287` 已有的那行里附上最近若干个 ref（其余计数），不新增工具、不扩大证据访问范围。**需你批准后再做**，因为它会改变所有臂的提示词字节。

`host_pi.ts:902`：`ADAPT_ONLY_TOOLS = {finish_evolution, read_process_evidence, python_inspect, python_probe}`。

Agent 在 TASK 现场若意识到"我是不是已经试过十几个本质相同的方案"，在历史消息被折叠之后**没有入口去查**。这与 §9 的模型 II 直接冲突：现场有了造能力的动机，却没有诊断所需的证据通道。**Stage E 的 Inspect 原语正是这条的通解**（§6）。

### 1.5 六个认知维度（视图审计的完整性标准）

| 视图 | 需要回答 | 现状 |
|---|---|---|
| **Task** | 我要解决什么？目标、约束、成功标准、当前阶段 | 分散 |
| **Progress** | 我做得怎么样？当前/最佳/最近变化/剩余资源 | 部分在 unitEconomics 与 taskState，主臂缺整合 |
| **Knowledge** | 我已经知道什么？已验证事实、当前假设、已排除假设、关键未知 | continuity，受 V-3 截断 |
| **Self** | 我现在能做什么？清单、用途、调用方式、是否真实生效、最近结果、版本、哪些可改 | 有清单，缺"是否生效/最近结果" |
| **Process** | 我是如何工作的？最近实验、各类操作成本、哪些工具报错、上下文被什么占据 | **基本缺失**（且 V-4 无入口） |
| **Change** | 改变自己之后发生了什么？改了什么、用在哪、随后观察到什么 | **缺失** |

### 1.6 关联优先于同屏

并列的信息仍需 Agent 自己重建关系；需要的是**关联**——最近实验用的是哪个能力版本、当前假设对应哪条观察、哪个能力的输出进入了哪次提交。

**这件事比看起来便宜**：`task_state.ts:863` 的 `renderDecisionBrief` 已整合 best / last / delta_vs_best / no_progress_streak / recent_scores / hypothesis / next_step / working_set / 当前实验 / ADAPT 判断 / 相关组件及调用方法 ★。不需要从零造，而是**拆开它**：

- **客观层**（任务事实、当前假设、能力状态与调用入口、实验↔能力↔观察的对应关系、`adaptHandoff`）→ 基础认知条件，**对所有臂开放，不受 `starter_pack` 门控**；
- **引导层**（`orientTriggers` 触发标签、推荐组件、行动建议）→ 继续受实验配置控制。

---

## 2. 轴 II · 能力获取与瓶颈突破（Action）

### 2.1 两条路径

**路径 I · 创造后的保留与复用**

```
现场已有脚本 → source_path 提升 → 组件发布 → 挂载注入 → Self-View → 观察是否复用
```

**路径 II · 瓶颈到突破**

```
任务目标 → 执行 → 发现限制进展的瓶颈 → 推断缺什么能力 → 造最小能力
        → 立刻用于原瓶颈 → 进展改善了吗？ 否→回到推断 / 是→按需沉淀 → 回到执行
```

路径 II 需回答四个问题，**全部由 Agent 自主判断，宿主不得内置任务相关的诊断规则**（第四条、第十条之一）：

1. 如何知道瓶颈源于自身能力不足？ → **依赖轴 I**（V-1、V-3 决定它能否看见）
2. 如何推断造什么能力能消除该瓶颈？ → 依赖 Process / Change 视图（§1.5 缺失）
3. 如何保证新能力**首先作用于创造它的那个问题**？ → 被 P-6 结构性切断
4. 如何判断瓶颈是否真的被消除？ → 被 P-5 记错账

宿主的义务只有两条：**如实记录链条是否发生**，以及**不在结构上阻止它发生**。

### 2.2 六个已核实的阻断点

| # | 位点 | 证据 | 阻断 |
|---|---|---|---|
| **P-1** | `reflect_component` 无 `source_path`，`body` 只接受内联字符串/对象（`:5693-5694`；全仓零匹配） | ★ | 路径 I 摩擦 — **已实现（切片 0-3，2026-12-30）** |
| **P-2** | `latestRole` 是单变量（`:592`），`runRole` 每次进入先清空（`:2084`），渲染只一行（`:6512`）；提交时 `checker`（`:7116`）抹掉 receipt 阶段 `digest`（`:4479`） | ★ | 赋能件造了也不起作用 |
| **P-3** | `python_probe` 以未定义的 `sequence` 作回退（`:5678`） | ★ | 探针可用性 — **已修（切片 0-5，2026-12-30）**，tsc 错误由 48 降至 47，该条精确消失 |
| ~~**P-7**~~ | 按文档写的 checker **根本无法发布**：发布门禁要求返回布尔 `ok`，而 `reflect_component` 的说明写的是 `checker-> {'done': bool}` | ★ 运行实证 | 能力创造的 Evaluation 维度 — **两半均已解决**：发布门禁（0-7，`50f68b8`）与 dry-run（G-ROLE，`173a3a9`+`1b447a9`） |
| **P-4** | dry-run 在 `python.run` 回调内二次进入，而 `wasi_python_kernel.ts:19` 有 `chain` 串行队列 → 构造性死锁 | ★ 机制 / ○ 归因 | 受配置闸门限制，§2.5 |
| **P-5** | `changed_action` 四处写入语义互斥，§2.3 | ★ | 路径 II 第 4 问 |
| **P-6** | 携带 `success_predicate` 的组件被推入 `pending`，当轮不生效（`kernel_runtime.ts:348`） | ★ | 路径 II 第 3 问 |

### 2.2a P-7 · 文档所述的 checker 契约不可发布 ★（切片 0-4 实现时实证）

架构审查 §4.3 记的是"写对的 checker 会在 **dry-run** 被拒绝，条件是存在带产物的历史有效样本"。实际运行给出更强的结论：**发布门禁本身就拒绝它，无需任何历史样本**。

发布 `def done_check(args): return {'done': False}`（`reflect_component` 说明里写明的 checker 契约）返回：

```
Error: preflight/checker tool done_check must return a JSON object containing boolean 'ok'
```

而 `runRole`（`host_pi.ts:2100`）校验的是 `typeof output.done === "boolean"`。**两个校验器要求互斥的返回形状**：按任一契约单独书写都会被另一个拒绝；只有同时返回 `{'ok': ..., 'done': ...}` 才能既发布又被判有效。

这不是 dry-run 的边缘情形，是**契约自相矛盾**。对齐修复方案批次 A 的 A3（dry-run 按角色分派）只覆盖其中一半，发布门禁那一半未被记录。

> **已解决（切片 0-7，2026-12-30，`50f68b8`）**：门禁按 role 拆分。`integrations/frontier_engineering/frontier_adapter.ts` 的 AST 脚本原先把 `checker` / `preflight` / `invariant` 当同一契约，但宿主并不给它们同一契约——`runRole`（`host_pi.ts:2111`）对 checker 校验 `done` 并传 `{task, draft, sequence}`（`:7227`），preflight/invariant 才是 `{'ok': bool}`，且只有 precheck 收到 `{'code': <source>}`。修正后 `contract_key` 随 role 取 `done`/`ok`，`code` 参数要求只对 preflight/invariant 生效。**修改落在域适配器而非内核**，符合第十条之一。
>
> **实测揭示门禁不只是过严，而是对 checker 反向**（红控表，`git archive HEAD` 基线 vs 修改后）：
>
> | 候选（role=checker） | 修改前 | 修改后 |
> |---|---|---|
> | `{'done': bool(draft)}`（文档契约，读 `draft`） | **拒绝**（"accessed args keys ['draft'] without reading 'code'"） | 发布 |
> | `{'ok': True}`（`runRole` 每次自动运行都会判无效） | **发布** | 拒绝 |
> | preflight / invariant 全部用例 | 不变 | 不变 |
>
> 即旧门禁**恰好放行了运行时必然失效的那一种，拒绝了唯一能生效的那一种**。这解释了为何 Evaluation 维度在历次运行中没有任何成功样本——它不是"Agent 不写 checker"，而是写对了也发不出去、发出去的必然无效。
>
> 唯一被修改的既有断言（`frontier_domain_policy.test.ts:572`）主语不变：`lint_bool` 仍是被拒的 role=checker，只是拒绝信息里的键名随 role 变。依据是 `runRole` 与工具说明，不是新代码。

> **更正（同日，自我推翻）：0-7 只解决了一半，"P-7 已解决"说过头了。** 发布门禁放行之后，**dry-run 接着否决同一个组件**。实测（种入一条历史有效样本后）：
>
> | 候选 | dry-run |
> |---|---|
> | role=checker，返回 `{'done': False}`（文档契约） | **否决**：`false positive on historical valid unit #1 (output={"done":false})` |
> | role=checker，返回 `{'ok': True}` | 通过 |
> | role=invariant，返回 `{'ok': True}` | 通过 |
>
> 根因：`dry_run_verifier.ts:164` 用 `isInvariantRole(role)` 判定适用范围，而该谓词（`layered_orchestration_contract.ts:10`）**包含 `checker`**；随后 `:196`/`:235` 判的是 `output.ok`。这就是架构审查 §4.3 预言的那一半，条件（存在历史有效样本）也完全吻合。
>
> **这暴露出仓库里有两套互不相容的 "checker" 定义**：
>
> | | 定义 A（dry-run + 旧发布门禁 + 两条既有测试） | 定义 B（`runRole` + 工具说明 + 提交前守卫集合） |
> |---|---|---|
> | 返回契约 | `{'ok': bool}` | `{'done': bool, violations?}` |
> | 运行时机 | 作为候选产物的闸门，对历史样本做假阳性分析 | **提交之后**运行，只记录观察 |
> | 能否阻断提交 | 隐含"能" | **不能**——`host_pi.ts:7107` 的守卫集合显式只取 `preflight`/`invariant` |
>
> dry-run 的假阳性分析是为"会阻断提交的闸门"设计的；checker 阻断不了任何东西，对它做这项分析是**范畴错误**。但 `kernel_dry_run_verifier.test.ts:49` 与 `:192` 两条既有测试恰恰以 role=checker + `{'ok':…}` 编码了定义 A，因此这不是单点修复而是定义取舍——**转为待决项 G-ROLE（§10）**，与 G-V1 同类处理：不单方面改写编码了相反意图的测试。

> **G-ROLE 已决（用户选 (a) 观察器定义）并实现（2026-12-30，`173a3a9` + `1b447a9`）**：`dry_run_verifier.ts:164` 的适用范围由谓词 `isInvariantRole(role)` 改为按名列举 `preflight`/`invariant`，与 `host_pi.ts:7107` 的提交前守卫集合一致。**preflight/invariant 的行为逐字节不变**，爆炸半径限于 checker。
>
> 两条既有用例从 `role: "checker"` 改为 `role: "preflight"`，**主语未变**：它们考察的是 missed-failure 分析与样本抽取（与 role 无关），两个候选都返回 `ok` 因而按 `runRole` 的契约本就不是 checker；且该文件本就把 "checker" 当作任意守卫的散文用词——紧邻的 discriminating 用例注释写着 "checker" 却携带 `role=preflight`（`:66`）。**两条在旧树上同样通过**，证明改名不为新行为承重。
>
> 证据分层：**功能正确**——新单元测试在旧树上以实测到的同一条否决失败；**全链路可达**——另加一条经 `createSelfEvolutionSystem` 完整发布路径、且**种入历史样本**的用例（旧树上 `publish` 直接抛 `dry-run rejected tool/draft_done`）。此前的端到端装配测试在发布时尚无已结算单元，`samplesTested=0`，**恰好绕开了否决路径**，故不足以作为本项的全链路证据。
>
> 未伪造证明：`kernel_runtime.ts:190` 的 `dryRunProof` 分支要求 `samplesTested > 0`，被跳过的 checker 永不进入，因此不会凭空得到 `supported`。新用例显式断言 `samplesTested === 0`（跳过，而非通过）。

### 2.3 P-5 · `changed_action` 无法承担判据语义 ★

| 位点 | 行为 | 记录 |
|---|---|---|
| `host_pi.ts:1684` | 手动调用工具（含求出答案的求解器） | 硬编码 `intervened: false`，**无 `changed_action`** |
| `host_pi.ts:7097-7098` | workflow 拦截一次提交 | **true** |
| `kernel_runtime.ts:388` | sensor 返回任意非数组对象（`{}` 即满足） | **无条件 true**，完全不看 Agent 是否用了返回值 |
| `kernel_runtime.ts:817` | 聚合 | `\|\|=`，一旦为真永久为真 |

若直接用它作判据，**系统会再次高估行政门禁、低估求解件——恰好重新制造形态 B**。

#### 核实于切片 0-2（2026-12-30）：P-5 还有反向的一半，且它瘫痪了 trial 晋升 ★

`kernel_runtime.ts:813` 只在 `intervened === true || action_producing === true` 时计入 intervention，而手动调用路径从不传这两者（`host_pi.ts:1684` 硬编码 `intervened: false`）。**于是 `interventions` 对 Agent 自己的调用恒为 0。**

`tests/kernel_toy_e2e.test.ts` 里 5 条既存失败全部由此单一根因解释：

| 用例 | 实际 | 期望 |
|---|---|---|
| settlement reports exact component facts | `reads:1, invocations:0, interventions:0` | `interventions:1` |
| automatic role runs count as use but not as interventions | `0` | `1` |
| settlement attributes repeated-unit component use | `reads:1, invocations:1, interventions:0` | `interventions:2` |
| workflow execution receipt carries proposal identity | `0` | `1` |
| successful local trials do not export their exact component | `inconclusive` | `promoted` |

最后一条是**下游后果**：trial 判决依赖 intervention 计数，计数恒 0 → 证据不足 → 永远 `inconclusive`，**本地 trial 无法晋升**。

#### 更正（同日，实现中两次证伪自己的诊断）★

**先前写的"测试编码契约、实现漂移"是错的。** 实测驳回了两版诊断：

- 试把 `interventions` 重定义为"非 automatic 的成功调用"：修好 1 条失败、弄坏 1 条原本通过的（`digest and memory verification` 的 `interventions` 由 2 变 4，sensor 路径重复计数），净零。已回退。
- 继续查发现四条失败的期望对象里**根本没有 `reads` / `invocations` 两个键**，而实际值里有。所以 `interventions` 原是**合并计数器**（read 与 invocation 都算），后被拆成三个，**是测试陈旧而非实现漂移**。

**真正的结构：存在两套并行的归因系统，而门控 trial 晋升的是贫乏的那一套。** ★

| | 系统 A · `componentAttribution()`（`kernel_runtime.ts:453-618`） | 系统 B · `close()` 里的 `components` map（`:780-819`） |
|---|---|---|
| 词表 | `reads` / `invocations` / `invocations_manual` / `invocations_automatic` / `interventions` / `action_producing` | `shown` / `reads` / `invocations` / `interventions` / `changed_action` |
| 消费者 | **ADAPT dossier**（`host_pi_compact_dossier.ts:117,143,177,198`） | **trial 判决与晋升**（`:823-847`） |
| 状态 | 已是 §3 的四层阶梯 | 类型声明停留在拆分前（缺 `reads`/`invocations`，正是那 2 个既存 tsc 错误）；`interventions` 在手动路径上无生产者 |

由此一并解释：trial 永远 `inconclusive`、两个既存 tsc 错误、四条陈旧测试，以及一个更要紧的事实——**宿主给 Agent 看的归因比它自己用来判决晋升的归因更丰富。**

**§3 "Consumption 缺口"需限定**：`action_producing` 在系统 A 中已存在并被填充（`host_pi.ts:1702`、`arc_layered_components.ts:386`），缺口只在系统 B，即判决路径。

> **已解决（切片 0-2 / G-ATTR 选项 (a)，2026-12-30，`5af57ed`）。** 系统 B 补上系统 A 的手动/自动拆分，且**用同一个 `automaticUse` 谓词**计算，两套系统因此不可能对"什么算 Agent 自己的调用"产生分歧；晋升闸门（`trial_controller.ts:428`）由 `interventions > 0` 改为**采用**判定——可执行载体看 Agent 自己的成功调用，被动载体看 read。**曝光仍被排除**：被展示不等于被使用（§3 第四条纪律）。
>
> **`kernel_toy_e2e` 的 5 条既存失败全部转绿**，且只有 4 条动了测试：
>
> | 用例 | 处置 | 依据（文档性，非便利性） |
> |---|---|---|
> | successful local trials … promoted | **未动测试**，由晋升闸门修复自然转绿 | 它本就是下游后果 |
> | settlement reports exact component facts | `interventions:1` → `reads:1` + 三个 invocation 计数为 0 | 期望对象**完全没有 `reads`/`invocations` 两个键**，说明它早于计数器拆分 |
> | automatic role runs count as use but not as interventions | `interventions:1` → `invocations:2 / manual:1 / automatic:1 / interventions:0` | **用例标题自己断言**自动运行不是 intervention，与其期望值相反；修正后标题与期望一致 |
> | settlement attributes repeated-unit component use | `interventions:2` → `reads:1 + invocations:1` | 同第一条；2 正是"一次 read + 一次调用"在合并计数器下的读数 |
> | workflow execution receipt carries proposal identity | `interventions:1` → 断言该行**存在**且诚实地为 0 | workflow 自己的执行回执在 `kernel_runtime.ts:704` 明示 `intervention:false, changed_action:false`——**拆分之前这个 1 也没有生产者**；该用例的真正主语是 requestId 路由，现改为直接断言路由结果 |
>
> 回归：上述五个套件 66/66（原 61/66），另有 121 条跨 codeact / pure_meta / dry_run / layered_core / live_self / core_ablations / phase2 全通过；CL-Bench 与 frontier 维持 44/12；`ppt_trials` 与 `arc_thin_meta_trial` 的 2 条失败在基线树上同样存在。tsc 43、boundaries 4。

**待决（G-ATTR）**：两套词表哪一套作为结算与判决的真值源。(a) 让 trial 判决改用系统 A 的词表，系统 B 收敛为它的投影，并同步更新四条陈旧测试；(b) 把系统 A 的字段补进系统 B，两套各自保留；(c) 维持现状并承认 trial 晋升在当前实现下不可达。**倾向 (a)**，但它改变晋升判据，须你定。

### 2.4 P-6 · 声明预期改善的代价是失去即时应用 ★

`kernel_runtime.ts:348`：`automaticComponent(item) || Boolean(item._host?.success_predicate)` → `pending.push(item)`。

| 发布内容 | 当轮可用 |
|---|---|
| 普通可调用 `tool`/`library`，无谓词 | **可用**（`:5966` 立即 `mountTool`） |
| 自动类组件（`preflight`/`checker`/`sensor`/`digest`） | 否 |
| **任何携带 `success_predicate` 的组件** | **否** |

即：**Agent 一旦做了科学上正确的事（声明预期改善什么），它造的能力就无法用于当下这个瓶颈。** 这是架构审查 §2"声明成功谓词在当前实现下是有害的"的**第三条危害**。

> **已关闭（2026-12-30，`ab8fccd` + `d4ee8a9`）。** 下面保留当日一度撤回的完整经过，因为它记录了一次真实的验证失效。
>
> **⚠ 当日曾撤回。** 并行工作中的[优化蓝图](2026-12-30-self-evolution-optimization-blueprint-zh.md) J3 指出 G-P6 被击穿，**经本席实证属实**：`host_pi.ts:5977` 在 `system.publish()` 之后**立即** `system.activate()`，因此在真实宿主路径上 trial 在发布那一刻就已开窗。探针实测（宿主路径发布一个带谓词的 tool 后在同单元调用）：`pending: []`、`trials: [{status:"trial", remaining:2}]`——该调用发生在**激活之后**，会落入 `invocations` 并**计入谓词窗口**，`trial_invocations` 根本不会被触及。
>
> 即：下文两处修复在内核层正确且必要（组件确实变得可调用，激活前的使用确实有了独立计数器），但**"不计入谓词窗口"这条不变量在宿主路径上不成立**。本席的测试用 `createSelfEvolutionSystem` 直连内核，没有宿主那一步立即激活，**因此通过了却没有覆盖真实路径**——这是本轮验证纪律的一处实际失效，记录在此。
>
> **已补齐（J3，2026-12-30，`d4ee8a9`）——P-6 现可标记关闭。** 不再按"事件早于激活"判断，改按**发布事件**判断：发布该组件的那个单元内的一次成功 `bound_use`，无论激活何时发生，都计入 `trial_invocations`。
>
> **两次失败的尝试，记录而非隐去**：①先按"把开窗单元整体排除出窗口"做——**弄坏 8 条既有测试**，因为在延后激活的路径上，激活单元本就是合法的第一个窗口单元；已回退。②再收窄为"发布单元内一律不记"——**丢掉了 workflow 回执那一行**，settlement 拿不到该组件。最终只重分类**发布者自己的成功调用**，曝光、读取、回执一律不动。

> **内核层已完成的部分（切片 0-1 / G-P6 选项 (b)，2026-12-30，`ab8fccd`）。** 实现中发现成因有**两处**，缺一不可：
>
> 1. **不可调用**：真正的闸门不是 `:348` 的入队，而是 `live()`（`:242`）把 `pending` 中的组件**整体**排除。该排除的正当理由是"自动类组件不得在单元中途生效"；而仅因声明谓词而入队的组件**本就不被任何机制自动挂载**，排除它没有换来任何边界保证，只是让发布者用不了自己刚写的东西。现改为**只对自动类组件生效**，即回到该排除原本的理由。
> 2. **用了也不算数**：`activate()` 在 `close()` 开头运行（`:779`），因此创造单元内的任何使用都**先于**其激活事件，被 `:817` 整条丢弃——试用在证据里根本不存在。但若把它并入 `invocations`，又会被谓词读走（谓词窗口恰好从这同一单元开始）。现记在**独立计数器 `trial_invocations`** 上：可归因为试用，且不进入 trial 结算读取的任何一个计数器。
>
> **未实现且如实声明**：决策措辞是"显式调用一次"，但**未设上限**——同一单元内任意次数都落在 `trial_invocations` 上。成立的不变量是"不计入谓词窗口"，不是"恰好一次"。若要设上限需新增拒绝路径，留待有真实需求再议。
>
> 正交性对照：新增的"自动类组件仍须等到激活边界"一条在**新旧两树都通过**，说明本改动未触碰自动类组件的边界语义。

### 2.5 P-4 的爆炸半径受配置闸门限制 ★

`kernelEnabled() = workspacePolicy?.enablePythonTool !== false`（`:449`）；`pi_algorithm.py:96` 将 Frontier 的 `enable_python_tool` 默认设为 `False`，此时 dry-run 走 `pythonSubprocessInvoke`，不进那条链。两个挂起测试在 `tests/test_frontier_cognitive_pi.py:228-229` 显式打开该开关（注释原文 "default leaves it off"）。**P-4 卡的是默认关闭的配置**，优先级最低。

### 2.6 已排除的假设 ★

- **"做减法不可用"不成立。** `allowRetireAnyKind: true` 已设于 `pi_extension.ts:751` 与 `continual_learning_bench/extension.ts:164`。
- **"ADAPT 是唯一的造能力窗口"不准确。** `reflect_component` 受 `allowComponentPublication` 控制（`:455`，默认开），TASK 可发布；被屏蔽的是 ADAPT 期间的解题工具（`:903`）。
- **`test_scenario_6` 已归因** ○：`78a2048` 移除 `pareto_anchors`，测试仍断言旧字段。
- **`test_scenario_3` 不能用 V-1 解释。** 该测试用 `evolution_arm="full"`，`full` 不在 `_default_starter_pack` 排除集内，`starter_pack` 默认 **true**。该失败**仍未归因**。

### 2.7 P-1 的隐含假设尚无证据

形态 A 的数字只能证明 Agent 在用脚本工作，不能证明脚本语义同构、适合复用、Agent 已意识到可复用、或发布接口是主因。五种情形里 `source_path` 只完整解决一种；"多脚本共享逻辑但 Agent 未意识到"很有限——**后者恰恰依赖轴 I 的 Process 视图**。故 P-1 作为低成本首个实验推进，证据出现前不认定为根因。

---

## 3. 判据：四层证据阶梯

废弃"用 `changed_action` 作判据"。

| 层 | 含义 | 证据来源 | 现状 |
|---|---|---|---|
| **Exposure** | 能力进入 Agent 可见范围 | 提示词注入、工具挂载 | 已有（`shown`）；**受 V-2/V-3 截断影响，"已注入"≠"已可见"** |
| **Invocation** | 能力真实执行 | 工具调用、自动运行 | 已有（`invocations`），自动件恒 ≥1，不可单独作判据 |
| **Consumption** | 能力产出**进入了任务执行过程** | 输出被用于实验、候选、决策或提交 | **缺口** |
| **Improvement** | 能力改善了任务表现 | 质量提高、成本降低、原失败被解决 | 需谓词（批次 A）与臂级比较 |

**批次 0 的最小改法（不新增一等对象，第十一条）**：`bound_use` 已有 `action_producing` 字段（`:1697,1702` ★），语义恰为"该次使用产出了动作"，但手动调用路径从不传它（`:1684` ★）。处置是让手动调用也能携带 Consumption 事实，并把 `kernel_runtime.ts:388` 的无条件 `changed_action: true` 降级为 Invocation 层事实。

> **此处必须克制**：宿主不得判断"这次调用是否真的有用"——那是语义裁决。宿主只记录**可机械确定的关联**。

**结构性解法在 Stage E**（§6.4）：代码数据流中能力之间的依赖在产物边界上本身就是可观察的，不需要靠标志位推断。批次 0 的改法是过渡措施。

---

## 4. 可证伪假设（预注册）

### H-View（轴 I）

> 解除 V-1 的绑定、修正 V-2 的预算与遥测、统一 V-3 的新近度策略后，Agent 将能观察到自身求解过程（Process/Change 视图），并出现基于该观察的动作改变。

**证伪**：ADAPT 结论抵达 TASK 后，TASK 的后续动作分布与未抵达时无可观察差异。

### H-Reuse（轴 II 路径 I）

> 打通现场提升与可靠观察注入后，Agent 将在 TASK 现场沉淀并真实复用赋能型能力，并在高报错或零使用时主动退役负资产。

**证伪**：仍出现 `defined_total = 0`，或已发布组件中 >80% 既无 Consumption 证据也未被退役。

### H-Break（轴 II 路径 II）

> 消除 P-5、P-6 后，Agent 将出现"声明瓶颈 → 造能力 → 在同一单元用于该瓶颈 → 该瓶颈指标改善"的完整链条，且至少一次成功与复用次数无关。

**证伪**：不出现任何完整链条；或所有链条的第三步缺失。

**明确排除的误判**：一次性、高成本、仅调用一次但消除了瓶颈的能力，**计为 H-Break 成立**。

**递进（能力组合）不在本假设的证伪条件内**，其机制见 §6.5；在 Stage E 之前不作为验收项。

### 方法学风险 ◇

`[Self-View]` 把 `shown / invocations / errors` 直接呈给 TASK，而证伪判据涉及组件构成。**被考核的指标写在被考核者眼前**，该层就不再是"无脚本引导的自主识别"（开发流程 §3）。处置二选一，运行前须定（§10 G-H）：(a) 呈现与判据脱钩，判据取 Agent 未被呈现的量；(b) 保留呈现并在报告中降格为"受引导的采用"。**倾向 (a)。**

---

## 5. 批次与排序

排序原则，按优先级：

1. **轴 I 先于轴 II。** Agent 看不见自己卡在哪、也看不见 ADAPT 的结论时，轴 II 的全部改动都无处落地；且 V-2 的遥测错误使我们**读不出**任何改动的效果。
2. **路径 II 的结构阻塞先于路径 I 的摩擦**（P-5/P-6 先于 P-1）。
3. 其余沿用[对齐修复方案](2026-12-29-self-evolution-alignment-remediation-zh.md) §0 的可测量性依赖排序。
4. **Stage E 放在最后。** 它是架构重构而非缺陷修复，且其收益需要前面几批的读数才能判断；提前做会把"机制是否有效"与"架构是否更优"混成一个因子。

| 批次 | 内容 |
|---|---|
| **-1** | 认知状态：V-2 遥测与预算 → V-1 解绑 → V-3 新近度 → V-4 证据入口 → 视图审计 |
| **0** | 瓶颈闭环与获取：P-6 即时应用 → P-5 Consumption 记账 → P-1 现场提升 → P-2 观察注入 → P-3 → 对照臂配置 |
| A | 恢复判决可解释性（对齐方案 §1） |
| B | 把诊断权还给 Agent（对齐方案 §2） |
| C | 接上断线（对齐方案 §3） |
| D | 补维度（对齐方案 §4） |
| **E（最后）** | Code-native 重构，见 §6 |
| — | P-4 死锁：配置专项，不进主线 |

### 5.1 批次 -1 的切片（按序）

**-1-1 · 修遥测与建立预算（对 V-2）。** 先让 `continuity_delivery.max_chars` 如实反映传入 `render()` 的值。按 §1.5 六维度枚举 TASK 提示词全部段落，实测**字符与实际 token 占用**，给装配一个总预算与**显式的丢弃顺序**。

> 排在最前，因为它是唯一能让后续所有改动"被读出来"的前提。G-c 所需的数据也由它产生。

**-1-2 · 拆分 `starter_pack`（对 V-1）。** 按 §1.6 把 `renderDecisionBrief` 拆为客观层与引导层：客观层（含 `adaptHandoff`）对所有臂开放，引导层继续受实验配置控制。`orient_next_step` 的注册归属一并定（它是动作入口，不是视图）。

> **本批次收益最大的一条**：给 ADAPT 的结论建立回传通道，直接攻击形态 B 的机械成因；同时消除 `pure_meta` 实验的因子混杂。
>
> **拆为两步执行，均已完成**：**-1-2a**（`adaptHandoff` 解除门控，`4c7a8e1`）与 **-1-2b**（`decisionBrief` 按客观层/引导层切开、`orient_next_step` 维持门控，`61b21d1`）→ §1.1。

**-1-3 · 统一新近度策略（对 V-3）。** 有压力与无压力两条路径必须同方向；`render` 的"每组先取第一条"改为按新近度取；`priorityOrder` 不得兼任过滤器——排序归排序，可见性归可见性。

**-1-4 · TASK 的证据入口（对 V-4）。** 在 §9 定案前**不移动** `read_process_evidence` 的归属；本切片只确认 TASK 侧在历史被折叠后能否经 `read_folded_output` 取回等价信息，并如实记录答案。通解留给 Stage E。

**-1-5 · 审阅侧的装配测量（对 V-2 的另一半）。** `buildBoundaryDossier` 的收口处记 `adapt_dossier_assembly`，覆盖 compact/legacy 两模式与 native_turn/模型驱动两路径。**与 -1-1 同样只测量不改策略**。核实副产物：dossier 预算与丢弃阶梯**本就存在**，G-c 因此改为"TASK 侧能否照搬审阅侧既有阶梯"。**已完成（2026-12-30，`bbe9bd5`）→ §1.2**。

**-1-7 · 审阅侧的重发折叠（G-FOLD）。** 把已有的 `foldIntraEpisodeToolResults` 接到模型驱动的审阅路径（native_turn 路径本就有）。**已完成（2026-12-30，`1ff8848`）→ §1.2**；配对实测 −14% / 末轮 −27%，杠杆在阈值，另列 G-FOLD2。

**-1-6 · 审阅成本的归因计量。** 每轮 `usage` 加 `prompt_chars`/`messages_count`，每条 `tool` 加 `result_chars`，全部记录加 `pass`/`reflect_track`。**只测量，不改轮次预算或选择行为**；它是形态 B 归因的前提，而 -1-5 的核实证明 dossier 不是形态 B 的出处。**已完成（2026-12-30，`22422e8`）→ §1.2**。

### 5.2 批次 0 的切片（按序）

**0-1 · 即时应用（P-6）。** 候选见 §10 G-P6；用户选 (b)"允许发布者在创造该组件的同一单元显式调用一次，记为试用，不计入谓词窗口"。**这是让路径 II 闭环的唯一改动。已完成（2026-12-30，`ab8fccd` + 蓝图 J3 的 `d4ee8a9`）→ §2.4。**

**0-2 · Consumption 记账（P-5）。** 按 §3，只修正记账归属，不新增判断逻辑。**已完成（2026-12-30，`5af57ed`）→ §2.3**：判决路径补上系统 A 的手动/自动拆分并改按"采用"判定；`kernel_toy_e2e` 的 5 条既存失败清零。

**0-3 · `source_path`（P-1）。** `op` 为 `define`/`redefine`/`upsert` 时允许传工作区相对路径，与 `body` 二选一。

> **唯一需要仔细设计的是安全边界**：路径解析后必须仍位于 `workspaceRoot` 内（防 `..` 与符号链接穿越）、不得命中 `denyPaths`、不得读取受保护产物。按第十条之一不得引入任务特定的路径约定。
>
> **已实现（2026-12-30）**：复用 `read` 工具自己的守卫 `guardRead`（`host_pi.ts:1085`），**因此不授予 Agent 任何它现在没有的读权限**——只省去手抄，不放宽限制。另加：与 `body` 互斥、仅 `define`/`redefine`/`upsert` 可用、必须是可读文件、非空、不超过 12000 字符（与发布面已接受的最大正文一致），并记 `component_source_promoted` 过程证据。
>
> **未覆盖的一条，如实声明**：`guardRead` 的 `within(wsRoot, target)` 用的是**词法解析路径**，`denyPaths` 才走 `realpath`。因此工作区内一个指向外部的符号链接仍可被读取。这是 `read` 工具的既有性质而非本切片引入，但"防符号链接穿越"这条**未达成**；测试也未覆盖（Windows 下创建符号链接需提权）。要补就该在 `guardRead` 上统一加 `realpath` 校验，影响面大于本切片，单列。

**0-4 · 观察注入（P-2）。** `latestRole` 改为按 `${role}:${tool}` 键控的有界 Map，只刷新当前 role 的条目，`retire` 时同步清除，渲染全部活跃观察并设确定上限。**本切片不解决 V-3**，两者须一起才有效。

**0-5 · P-3** 机械修复。

**0-7 · checker 契约门禁按 role 拆分（P-7 的发布门禁一半）。** 发布门禁与 `runRole` 对 checker 要求互斥的返回形状；按宿主实际契约拆分，内核不动。**已完成（2026-12-30，`50f68b8`）→ §2.2a**。**另一半（dry-run 仍按 `ok` 否决 checker）经实证仍在阻断，转 G-ROLE。**

**0-6 · 对照臂配置。** 实际取值 ★：

| 臂 | `job_execution_facts` | `historical_trace_replay` | `periodic_every_n` | `starter_pack` |
|---|---|---|---|---|
| `B0` / `B1` / `D` | false | false | — | B0/B1 false，D **true** |
| `B1_job_facts` | **true** | false | — | false |
| `B2` | false | **true** | — | false |
| `B1_periodic` | false | false | **3** | false |

**没有任何臂同时具备周期楼层与任一 Stage 4 特性。**

> **已实现（2026-12-30）**：新增 `B1_periodic_stage4`（`B1_periodic` 的逐字副本，仅翻转两个 Stage 4 标志），以及新 wave `phase4_stage4_floor: [B1_periodic, B1_periodic_stage4]`——**现有臂与现有 wave 一律未动**，故这是一对干净的单因素对照。`tools/run_core_ablations.py:136-148` 已透传这两个标志与 `periodic_every_n`，**无需任何代码改动即已接线**。
>
> 新增不变量测试 `test_a_periodic_arm_exercises_the_stage4_feedback_features`：断言存在"楼层 + 两个 Stage 4 特性"的臂、该臂有一个仅差这两个因子的 floor-only 对照、且可由某个 wave 触达。红控在旧配置上以 `assert set()` 失败。**这道断言的作用是防止该缺口被再次无声制造出来**，因为它正是这样产生的。
>
> `starter_pack` 取值仍沿用 `false`，待 G-V1 定案后重新确定。

> 更正：他人报告称"`B1` 只开 `job_execution_facts=true`"，实为 `B1_job_facts`；`B1` 两项皆关。

### 5.3 费前验收门槛

- **批次 -1**：遥测值与实际传入值一致的断言；各段字符/token 实测产物落盘；丢弃顺序定向用例（含"超限时最新观察必须保留"）；`priorityOrder` 不再整类排除；客观层对 `starter_pack=false` 的臂可见、引导层不可见；**ADAPT dossier 的分段计量 `residual_chars` 恒为 0，且两种 dossier 模式均被覆盖**。
- **批次 0**：同单元试用可达且不计入谓词窗口；`source_path` 安全负例（`..`、符号链接、`denyPaths`）；多 `sensor`/`digest` 与 `checker` 共存不被清空；Consumption 事实在手动求解器路径产生、在空输出 sensor 路径不产生。
- 每条修复做**单点变异**确认有测试守护（恢复旧行为 → 对应用例失败）。
- `npm run check:boundaries` 零新增违规；`tsc` 与既存失败测试**只与基线比对，不声称通过**。

**实测基线 ★（2026-12-30，提交 `ea5327d` 之后）**：

| 检查 | 值 | 备注 |
|---|---|---|
| `npm run check:boundaries` | **4 条既存违规** | 全部为 `best_score` 的 domain-specific kernel contract（`host_pi.ts:2566`/`:4641`/`:4642`、`task_state.ts:546`）。本方案已落地的全部切片**零新增**。 |
| `npx tsc -p tsconfig.harness.json --noEmit` | **43 个错误**（修正前 47） | `kernel_runtime.ts:780` 的声明缺 `reads`/`invocations` 一处即贡献 4 个；已修正（见下）。 |

> **顺带修正（2026-12-30，`ea5327d`）**：`kernel_runtime.ts:780` 的 Map 值类型仍是拆分前的 `{shown, interventions, changed_action}`，而 `:809` 构造的 facts 已带 `reads`/`invocations`、`:811-812` 自增、trial 结算在 `:826-827` 回读。**这是 G-ATTR 在类型层面的直接证据**：若按声明执行，两个计数器恒为 0，正是 §2.3 记录的"trial 晋升不可达"症状。按保持行为的方向加宽声明（收窄会破坏 trial 结算）。**本修正不决定 G-ATTR**，只是让声明不再否认代码既有的行为。型别修正的单点控制只能是编译器本身：还原声明后 4 个错误复现。

---

## 6. Stage E（最后阶段）· Code-native 重构

**定位：这是架构重构，不是缺陷修复。** 它的价值主要在于**简化与删除**，而不是增加机制。放在最后有两个理由：其收益需要批次 -1/0 的读数才能判断；提前做会把"机制是否有效"与"架构是否更优"混成一个因子。

### 6.1 主张

> 把 Coding Environment 作为 Agent 工作与自进化的统一环境——通过编程观察世界、表达知识、执行任务、构建能力、改变策略、管理上下文、改进自己。

模型负责创造和修改程序，程序负责执行已明确的计算与控制逻辑，真实环境负责提供反馈。

四个逻辑原语（**映射到现有机制，不新建**）：

| 原语 | 含义 | 现有载体 |
|---|---|---|
| **Inspect** | 以编程方式访问自身、任务与环境 | `harness_ctx`、`read_process_evidence`、CodeMode 的 `searchTools()`/`describeTool()` |
| **Execute** | 编写并执行授权范围内的程序 | CodeMode、`python_inspect`、`bash`、workflow worker |
| **Persist** | 保存代码、知识、数据与计算状态 | `.harness_tools`、`cache_put`/`cache_reuse`、工作区 |
| **Bind** | 让已有程序在后续执行中自然生效 | 现有 `role` / `when` / `mount` / workflow |

### 6.2 已核实的阻断点

| # | 位点 | 证据 | 阻断 |
|---|---|---|---|
| **E-1** | `ctx.step()`（`host_pi.ts:4336-4346`）只把 skills/prompts/memories/instruction 推进 `plan`（instruction 截 400 字符、feedback 截 300），返回 `{staged:true}`，**不触发模型推理** | ★ | Code as Policy 无法在程序中请求新判断 |
| **E-2** | `ctx.runTool()` 把完整 `checked.value` 返回给程序（`:4390`），但写回 `plan.toolOutputs` 的只有 `summary: rendered.slice(0,300)`（`:4388`） | ★ | **瓶颈在"程序 → 模型"这一跳，不在程序内部**（口径更正见 §6.2a 结论三）；策略算得再多也交付不回去 |
| **E-3** | 后台任务在 `new_unit_started`（`:4222`）、`unit_submitted`（`:7116`）、`early_stop`（`:6019`）、`session_shutdown`（`:5401`）四处 `cancelAllRunning` | ★ | **提交即取消**，跨单元常驻计算不存在 |

E-1/E-2 说明 `workflow-ts-v1` 当前**不是**可用的 Code as Policy 基底，瓶颈不在策略语言而在回传。E-3 说明 **Code as Service 的第一版必须走缓存/文件系统，不能依赖常驻进程**——`cache_reuse` 的跨进程复用已被他人用合成数据验证可行 ○。

### 6.2a E-a 审计结果：五类执行环境的能力面 ★（切片 E-a，2026-12-30，纯核实零改动）

| 维度 | CodeMode (`codemode`) | 持久 Python (`python_inspect`) | 子进程 Probe (`python_probe`) | Workflow Worker | 后台任务 (`start_job`…) |
|---|---|---|---|---|---|
| 注册闸门 | `workspacePolicy.codemodeActive`（`host_pi.ts:113`，提示 `:1294`） | `kernelEnabled()` = `enablePythonTool !== false`（`:449`），注册于 `:5633` | `workspacePolicy && !kernelEnabled()`（`:3492`/`:5682`）——**与 `python_inspect` 互斥** | 由 host 在 `solveStep`/`beforeSubmit`/`afterSettle` 调起（`:4345`/`:7112`/`:5030`） | `jobManager` 存在（`:6750`） |
| TASK 可调 | **是** | **否**——在 `ADAPT_ONLY_TOOLS`（`:911`），`session_start` 时被 `stripAdaptOnlyTools()`（`:918`）剥离 | **否**——同上，且运行时再拦 `isAdaptActive()`（`:5690`） | 非工具，TASK 单元开始时自动执行 | **是** |
| ADAPT 可调 | **否**——`ADAPT_BLOCKED_TASK_TOOLS`（`:912`）含 `codemode` | 是 | 是（`runAdaptPythonProbe` `:927`） | 否 | **否**——`:912` 含 `start_job`/`wait_job`/`get_job`/`cancel_job` |
| 跨调用状态 | 无 | 同进程持久 | **无**：每次 fresh 子进程（`:945`）；仅 `.harness_cache/` + `task-state.json` + `proposals.jsonl` 经环境变量透传（`:949-956`） | **无**：每次新建 Worker 并 `terminate()`（`workflow_runtime.ts:357`）；仅按源哈希缓存编译产物（`:245-249`） | 进程常驻，但受 E-3 四处 `cancelAllRunning` 截断 |
| 环境写权限 | 完整 shell | 自述"Environment actions are disabled" | 受保护目标文件改动被快照比对并**回滚**（`:958-973`） | 无直接 FS，只能经 RPC 回调 host | 完整 shell |
| 时间/规模上限 | 单元 turn 预算（嵌套调用豁免 `:1294`） | 单元 turn 预算 | 60s（`:947` `min(60s, max(30s, pythonTimeoutMs))`） | 默认 120s、`maxOps=16`（`:266-267`）、128MB 堆/4MB 栈（`:341`） | `max_wall_s`，受剩余 run time 约束 |
| **交付给模型的上限** | 正常 tool result（折叠后可 `read_folded_output` 分页 ≤8000 恢复） | 同左 | 同左 | instruction 400 / feedback 300（`:4355`/`:4358`）、`runTool` summary 300（`:4388`）、`runAgent` answer 350（`:4398`） | `log_ref`/`result_ref` 经 `read_folded_output` 恢复，**无硬上限** |
| 能否发布组件 | 经 `reflect_component` 可 | 描述自述可用 `@tool` 发布（`:3463`/`:5637`） | 否 | **否**——`runTool` 只能取**已发布**组件（`components.current("tool", name)` `:4363`） | 否 |

**结论一（E-a 的主要发现）：Push/Pull 的根因在执行基底，比先前认定的更硬。**
TASK 与 ADAPT 的执行环境**不相交**：TASK 持有 shell / codemode / job 而**没有任何 Python 入口**（四个 `ADAPT_ONLY_TOOLS` 全被剥离）；ADAPT 持有 Python 而**没有 shell / codemode / job**。即"写能力的一侧跑不了任务的真实代码路径，跑任务的一侧进不了写能力的环境"——§0.4 形态 A 的成因不止于动机，也是基底隔离的直接后果。

**结论二：实验配置下所谓"持久 Python kernel"并不存在。**
Frontier `enable_python_tool` 默认 false（`pi_algorithm.py:96`），`kernelEnabled()` 因而为假，`python_inspect` **根本不注册**；ADAPT 唯一的执行环境是 `python_probe`——每次调用全新子进程、无跨调用状态。所有以"持久内核"为前提的设计都不适用于已跑过的 arm 数据。

**结论三：对 E-2 的更正。** 回传瓶颈只在"程序 → 模型"这一跳：workflow 体内部拿到的是**完整** `checked.value`（`:4390`），300 字符的截断发生在写回 `plan.toolOutputs` 时（`:4388`）。因此 E-c 的修法不是"放大 `runTool` 的返回值"，而是给 workflow 一条**把自己算出的结论显式交付给下一轮提示**的通道，并且该通道必须计入 §1.2 的装配预算，否则等于拿掉一个事实上在起作用的上限。

**结论四：`source_path`（P-1）的作用域因此被限定。** 它让 TASK 把 shell/codemode 里已跑通的脚本提拔为组件，但 TASK 侧除 `test_args` 外没有验证环境；ADAPT 侧有验证环境却看不到 TASK 的执行上下文。P-1 降低了誊写成本，**没有**降低验证成本。

### 6.3 Capability 抽象的简化（本阶段的主要产出）

```
Capability = Implementation + Interface + Binding
```

同一个 `analyze(data)`，通过改变它与执行环境的关系即可获得不同用途：立即调用、导入模块、暴露为工具、挂载为观察器、作为 Policy 的组成部分、作为有状态服务。

**关键收益是取消"写第一行代码前就得决定它是 library 还是 sensor 还是 tool"的分类决策。** `source_path`（P-1）降低的是抄代码的成本；取消分类决策降低的是**决策本身**，对形态 A 的打击更直接。

**本阶段用这个框架做减法，不做加法**：据此判定 `Component` / `Skill` / `Tool` / `Workflow` / `Memory` / `Context` 这些 kind 中哪些应当合并或删除（§10 G-K）。**不得引入新的 registry / binder / selector**（第十一条）——Binding 必须落在已有的 `role` / `when` / `mount` 上。

### 6.4 对判据的影响

代码数据流中 `features = analyzer.extract(...)` → `model.predict(features)` 的依赖在**产物边界上本身可观察**，Runtime 可在工具调用、实验执行与产物引用边界记录 produce / consume 关系。这比 §3 的标志位方案自然得多。

**诚实边界**：普通函数内部的数据流 Runtime 默认观察不到，第一版只覆盖现有可观测边界，其余**保留为未知**，不建立全程序数据追踪。

### 6.5 递进机制（本方案此前承认的缺口）

造 Evaluator → 有了快速反馈才谈得上自动搜索 → 有了自动搜索才谈得上优化搜索策略。**这是"前一次进化如何促进下一次"的第一个具体机制**，而非"按需沉淀集成"。

Stage E 之前不作为验收项（§4）。

### 6.6 Stage E 的切片

| 切片 | 内容 | 前置 |
|---|---|---|
| ~~E-a~~ | 审计 CodeMode / Python / Workflow / 子进程 / 后台任务五类执行环境的实际能力与差异 | **已完成（2026-12-30）→ §6.2a** |
| E-b | 以 `harness_ctx` 为统一入口，收敛任务事实、自身能力、历史证据的编程访问 | E-a |
| E-c | 修 E-2 的回传通道与 E-1 的 `step()` 语义 | E-a；需定回传预算 |
| E-d | 打通函数 / 模块 / 工具之间的低摩擦复用（Interface + Binding） | 批次 0 的 P-1 |
| E-e | CodeMode 能发现并调用动态创建的能力 | E-d |
| E-f | 允许 Agent 编写决定后续观察内容的代码（Code as Context） | **G-P 定案**（§7） |
| E-g | 有状态计算走 cache / workspace / job（受 E-3 约束） | — |
| E-h | Agent 自主编写实验、验证、回放的路径；`replay` 须区分历史重算 / 脚本回放 / 重新调模型 | 批次 A |
| E-i | 按真实需求出现后再支持跨单元常驻服务 | E-3 的生命周期改造 |
| E-j | 据 §6.3 判定 kind 的合并与删除 | G-K |

### 6.7 Stage E 的代价（必须预先声明）

- **归因进一步退化。** `P` 由 Agent 编写后，上下文策略成为逐运行不同的变量；叠加能力集本就由 Agent 决定，结论会退化为"有效"而说不出"为何有效"。PI 已接受可分离性让位，但此处是**叠加**，须在报告中写明。
- **预算压力上升。** Agent 写的视图每单元都跑，§1.2 的总预算因此更紧急而非更不紧急。
- **饿死风险。** 见 §7。

---

## 7. `P` 的让渡边界（Stage E 的前置，必须先定）

批次 -1 只是**把 `P` 修对**，仍由宿主固定装配。Stage E 的 E-f 才让 Agent 编写上下文组织代码。

**在此之前必须回答"宿主保留哪些不可让渡的装配权"**，否则 Agent 可以把自己饿死（例如声明一个把失败事实全部过滤掉的保留策略）。**这不是假想风险**：V-3 表明 `priorityOrder` 这个**已经存在**的旋钮就能整类排除事实。

定案前的最小一步已含在 -1-3：把"排序"与"可见性"分开，使 Agent 的声明只能改变顺序、不能改变可见性。

完整定案为 **G-P**（§10）：哪些事实无条件可见、不受任何 Agent 策略影响。这是 Code as Context 的安全设计核心，**不是脚注**。

---

## 8. C1 的处置：本方案的主张已被 Stage E 取代

[遗留事项 C1](../self-evolution-open-items-2026-12-29-zh.md) 记为"唯一的实质缺口，无不引入宿主判断的解法"。

**本方案前一稿的主张**：把原始动作形态（`heredoc` 次数、`cat >` 次数、`.replace` 次数、同一路径重复写入次数）如实记进过程账本，由 Agent 自己判断。

**该主张劣于 Stage E 的解法，已降级为过渡方案。** 原因：它要求**宿主猜哪些动作形态重要**。Stage E 的 Inspect 原语更优——宿主只保证原始事实完整 + 提供编程访问路径（E-b），**由 Agent 写分析程序、自己定义什么算重复**。今天分析脚本重复，明天可以分析上下文浪费、工具失败率、实验投入产出、搜索空间覆盖率。

两种解法都**未实现、未验证**；在 H-View / H-Reuse 有结论前不得声称 C1 已解决。遗留事项 C1 的状态描述维持不变。

---

## 9. 修宪决定：职责定位与代码权限必须分开（阻塞 epoch 账本）

| | 现状 ★ |
|---|---|
| **代码权限** | `reflect_component` 不限 ADAPT，受 `allowComponentPublication` 控制（`:455`，默认开）；Python `@tool` 现场发布路径存在（`:2302`、`:4166`） |
| **职责定位** | 宪法"审视改自身、求解归现场"把造能力归于 ADAPT；`:903` 屏蔽 ADAPT 期间的解题工具；`:902` 把 `read_process_evidence` 定为 ADAPT 专属 |
| **结构阻塞** | P-6 使"当场造、当场用"在带谓词时不可能；V-1 使 ADAPT 的结论到不了 TASK |

- **模型 I（现行宪法）**：ADAPT 是造能力主场，TASK 只解题。账本记"审视产出了什么"；**但 V-1 必须修**——否则该模型连自己的产物都投递不出去。
- **模型 II（本方案诊断指向）**：TASK 现场即用即沉淀，ADAPT 收敛为做减法、做抽象、做升维。账本记"现场沉淀了什么、是否用于创造它的瓶颈、改善了什么"；**且 V-4 必须修**。

**两层开放账本要记什么取决于处在哪个模型。** 故 epoch 账本（[进化合同设计](2026-12-29-epoch-process-profile-evolution-contract.md) 切片 1–2）须等本决定；**批次 -1 与批次 0 可立即开工**——V-1/V-2/V-3、P-5/P-6 在两个模型下都是缺陷，只有 V-4 的归属取决于定案。

Stage E 的模型 II 色彩更重（把造能力彻底移到编程现场），但**不构成对本决定的预判**：§6 的四原语在模型 I 下同样成立，只是 Inspect 的开放范围不同。

---

## 10. 待决（需用户决策）

> **2026-12-30 已决四项并全部实现**（用户逐项选定，均为本文所列的倾向项）：**G-ROLE** → (a) 观察器定义（`173a3a9`+`1b447a9`，§2.2a）；**G-P6** → (b) 创造单元内可试用、不计入谓词窗口（`ab8fccd`，§2.4）；**G-V1** → (a) 客观层对所有臂开放（`4c7a8e1`，§1.1；`decisionBrief` 的切分另列为 -1-2b）；**G-ATTR** → (a) 判决路径采用系统 A 的词表（`5af57ed`，§2.3）。
>
> **归属变更（2026-12-30）**：本文已成为[优化蓝图](2026-12-30-self-evolution-optimization-blueprint-zh.md)的**上游输入**，不再是执行主文。后续实施按蓝图的股一 L0–L5 / 股二 J0–J4 编号；本文继续承载命题、判据与更正记录。已接的蓝图项：**J0**（`0a5f46b`）、**J3**（`d4ee8a9`）、**L0/L1 的前期改动**（`be5a7e3`）。
>
> **连带结果**：P-6、P-7 均已关闭（P-6 经一次撤回后由 J3 补齐，见 §2.4）；`kernel_toy_e2e` 的 5 条既存失败清零；tsc 由 47 降至 43。**仍待决**：G-0、G-H、G-P、G-K、G-ENV、G-FOLD、折叠引用枚举，以及沿用的 G-a/G-b/G-c/G-d 与 G1/G3/G4/C2/C3。

- **G-0 · ADAPT 的职责边界**（§9，模型 I vs II）。**最高优先，阻塞 epoch 账本与切片 -1-4。**
- ~~**G-V1 · `adaptHandoff` 属于认知基础设施还是人工脚手架**~~ — **已决 (a) 并全部实现**（`4c7a8e1` + `61b21d1`），见 §1.1。原文备查：（§1.1）。

  本方案 §1.1 把它归为基础设施（内容全部是 ADAPT 自己的 `note` 与改动组件的接线，零人工种子、零宿主建议），据此应对所有臂开放。但代码库里**三处既有断言明确编码相反意图**：`kernel_core_ablations.test.ts:556`（"default/pure_meta must not inject Starter Pack handoff"）、`kernel_phase2_pure_meta_and_hooks.test.ts:129`（"starterPack=false must suppress adaptHandoff prose"）与 `:273`。原作者把 handoff 视为人工脚手架，而 `pure_meta` 的定义正是"无人工脚手架的臂"。

  **这不是期望写错，是对实验臂语义的分歧。** 解除门控会重新定义一个正在被测量、且已产出过数据的臂，故实现已回退（改动与红控均已验证可行：解除门控后 handoff 如期进入提示词，回退前测试在旧码上失败）。

  候选：(a) 认定 handoff 为基础设施，解除门控并改写三处断言，同时声明此前各臂数据在该维度不可比；(b) 维持门控，承认模型 I 下 ADAPT 结论无投递通道，并在形态 B 的解释中如实记载这是设计选择而非缺陷；(c) 新增一个"基础设施开"的对照臂，不动既有臂。**倾向 (a)**，但须你定。
- ~~**G-ATTR · 结算与判决以哪一套归因词表为真值源**~~ — **已决 (a) 并实现（`5af57ed`）**，见 §2.3；5 条既存失败已清零。原文备查：（§2.3，2026-12-30 实现时发现）。系统 A 已是四层阶梯并喂给 dossier，系统 B 贫乏却门控 trial 晋升。三候选见 §2.3，**倾向 (a)**。**阻塞切片 0-2 与 5 条既存失败的清理。**
- ~~**G-P6 · 即时应用的实现方式**~~ — **已决 (b) 并实现（`ab8fccd`）**，见 §2.4。原文备查：(a) 谓词组件也立即 live，窗口从下一单元起算；(b) 保留 `pending`，允许创造单元内显式试用一次且不计入窗口；(c) 等新抽象。**倾向 (b)**。阻塞切片 0-1。
- **G-H · 呈现与判据是否脱钩**（§4）。运行前须定。
- **G-P · `P` 的让渡边界**（§7）。哪些事实无条件可见。**阻塞 Stage E 的 E-f。**
- **G-K · 哪些 kind 应当合并或删除**（§6.3）。Stage E 的 E-j 前须定。
- ~~**G-ROLE · `checker` 采用哪一套定义**~~ — **已决（用户选 (a)，2026-12-30）并实现**，见 §2.2a。原文备查：（§2.2a，**新增 2026-12-30**）。仓库里有两套互不相容的定义：A（dry-run + 两条既有测试）把它当 `{'ok': bool}` 闸门并做历史假阳性分析；B（`runRole` + 工具说明 + `host_pi.ts:7107` 守卫集合）把它当提交后、返回 `{'done': bool}`、不阻断任何东西的观察器。**只要两套并存，按文档写的 checker 就发不出去**（0-7 之后发布门禁放行，dry-run 接着否决）。候选：(a) 采用定义 B——`dry_run_verifier.ts:164` 的适用范围收窄为 `preflight`/`invariant`（与 `:7107` 的守卫集合一致），改写 `kernel_dry_run_verifier.test.ts:49`/`:192` 两条断言，**本席倾向**，理由是假阳性分析只对能阻断提交的闸门成立；(b) 采用定义 A——改 `runRole` 与工具说明，让 checker 返回 `ok`，但这与"提交后观察器"的运行时机矛盾；(c) 承认 checker 事实上不可用，Evaluation 维度留空并在报告中写明。**(a) 不改变 preflight/invariant 的任何行为，爆炸半径限于 checker。**
- ~~**G-FOLD · 审阅会话要不要折叠历史工具结果**~~ — **已决 (a) 并实现（`1ff8848`）**，见 §1.2；实现时查明折叠本就覆盖 native_turn 路径，缺的只是模型驱动路径。**派生新待决 G-FOLD2：是否调低 `intraEpisodeToolFold` 的默认阈值**（默认下削减仅 −14%，杠杆在阈值，代价是 KV-cache 命中率）。原文备查：实测一次 8 轮审阅发送 103,906 字符而只读入 21,672（放大 4.8 倍，随轮数二次增长），`messages` 全程只增不减。三条候选：(a) 照搬 TASK 侧 `foldIntraEpisodeToolResults`——保留最近 N 条全文，较旧的折成引用，**而 ADAPT 本就持有 `read_folded_output` 可原样取回**，因此是有损外观、无损信息，**本席倾向**；(b) 给审阅会话一个总字符上限，超限即停止拉证据并要求收尾；(c) 不动，承认这是"证据深度"的代价。**(a) 与 (b) 都会改变所有臂的审阅行为，已跑数据在审阅成本维度不可比**；但 (c) 的代价是形态 B 无法被结构性缓解，只能靠调 `adapt_rounds`。
- **G-ENV · 执行基底的隔离如何解除**（§6.2a 结论一，**新增 2026-12-30**）。TASK 与 ADAPT 的执行环境不相交是形态 A 的结构成因之一，三条候选路径：(a) 给 TASK 一个与 ADAPT 同形的受限 Python 环境（把 `python_probe` 从 `ADAPT_ONLY_TOOLS` 移出并保留只读/回滚约束）——改动最小且直接作用于"解题的不造能力"，**本席倾向**；(b) 给 ADAPT 一条只读的 shell/codemode 通道——作用于"造能力的不解题"，但违反"ADAPT 是受限读/反思窗口"的既有边界；(c) 承认隔离是设计性质，转而让 `source_path` + `test_args` 承担全部验证——此路须先解决结论四所述的验证成本。**选 (a) 或 (b) 都会改变所有 arm 的工具面，已跑数据在该维度上不可比。**
- 沿用对齐方案 §7：G-a（payback gate 归属）、G-b（执行前审视边界）、G-c（零值呈现切分点与默认顺序，**所需数据由 -1-1 与 -1-5 产生；问法已收窄为"TASK 侧能否照搬 ADAPT 侧在产的丢弃阶梯"**，见 §1.2）、G-d（CL-Bench 兜底，**合入 `main` 前须有结论**）。
- 沿用原待决：G1（adapter 指标表）、G3（过程量与质量量的主次）、G4（cassette 分歧策略默认值）、C2（`live().at(-1)` 替代所有权规则）、C3（`pending` 三个消费者的替代方案——**G-P6 会改变 `pending` 语义，两者须一并定**）。

---

## 11. 不做什么

沿用[对齐修复方案](2026-12-29-self-evolution-alignment-remediation-zh.md) §5 的全部边界（不碰 Meta-evolution、不引入新 registry/binder/selector、不在自进化核心加任务分支、不假装修好既存基线、不把宿主簿记转嫁给 Agent、不动 `host_serve.ts`），另加：

- **不做三臂对照作为前置。** 经 PI 判断，独立消融的可分离性让位于核心机制；代价须在报告中写明。
- **不用 `changed_action` 当判据**（§2.3）。
- **不让宿主判断"这次调用是否有用"**（§3）。
- **不以复用次数否定一次性能力扩展或问题重构**（§0.3、§4）。
- **不在 G-P 定案前让 `P` 可进化**（§7）。
- **不在 G-0 定案前触碰 `:902`/`:903` 的工具归属。**
- **不把 P-4 当主线阻塞项**（§2.5）。
- **不把 Stage E 提前。** 它是重构不是修复；提前做会污染批次 -1/0 的单因素归因。
- **Stage E 内不建全程序数据追踪**（§6.4），不新建 binder（§6.3）。

---

## 12. 验收与证据层级

| 批次 | 功能正确 | 全链路可达 | 自主采用 | 净收益 |
|---|---|---|---|---|
| -1 | 定向回归 + 遥测一致性断言 + 字符/token 实测产物 | 需真实 Pi 链路确认各视图段实际到达模型 | **需普通真实运行**，检验 H-View | 不适用 |
| 0 | 定向回归 + 安全负例 + 单点变异 | 需确认同单元试用、`source_path`、观察注入、Consumption 事实到达 | **需普通真实运行**，检验 H-Reuse / H-Break | 不适用 |
| A–D | 见对齐方案 §6 | 同 | 同 | 同 |
| E | 各切片定向回归 + 执行环境差异审计产物 | 需确认程序↔模型回传通道与动态能力发现可达 | 需普通真实运行，观察递进链条（§6.5） | **须与前面批次分开结论**（§6.7） |

**付费波次未授权。** 沿用 [Stage 4 记录](2026-12-29-stage4-experiment-feedback-and-replay.md)的运行前协议：缺供应商侧可验证的费用/用量上限不得运行；任一额度、版本漂移、泄漏、失控即停。

**报告措辞**：各批次完成后的合法交付状态是"实现完成，采用与收益未验证"。单测与脚本 provider 不能声称自主采用或净收益。

---

## 13. 对先前判断的更正

1. **命题等同于"推理卸载"——过窄**（§0.1、§0.3）。
2. **自进化只作用于信息与动作——漏了 Context Policy `P`**（§0.2）。
3. **"用 `changed_action` 作判据"——错**（§2.3）。
4. **"唯一能做 in-band crystallization 的入口是坏的"——错。** P-4 受 `enable_python_tool` 闸门限制，Frontier 默认关闭（§2.5）。
5. **"`sensor`/`digest` 天然 100% 真实使用"——错**（P-2，且其 `changed_action` 无条件写入）。
6. **"做减法不可用"——错**（§2.6）。
7. **"ADAPT 是唯一的造能力窗口"——不准确**（§9）。
8. **"P-1 是首要阻塞点"——降级**（§2.7、§5）。
9. **"视图问题的解法是审计 + 预算"——不足。** 遗漏关联、阶段性、Agent 自主调整与效果验证四项（§1.5、§1.6、§6）。
10. **用 V-1 解释 `test_scenario_3` 的失败——错**（§2.6）。该失败仍未归因。
11. **"把原始动作形态记进账本"是 C1 的最优解——不是。** 它要求宿主猜哪些形态重要；Stage E 的 Inspect 更优（§8）。
12. **"`workflow-ts-v1` 已具备 Code as Policy 语义"——不成立。** E-1/E-2 表明 `step()` 不触发推理、回传只有 300 字符（§6.2）。
13. **"独立消融的可分离性必须先于核心机制"——经 PI 判断不采纳**（§11）。
14. **"E-2 是 `runTool` 的返回值太小"——口径不准。** 程序内部拿到完整值，截断只发生在写回 `plan` 交付给模型的那一跳（§6.2a 结论三）。
15. **"ADAPT 有持久 Python 内核可用"——在实验配置下不成立。** `enable_python_tool` 默认 false ⇒ `python_inspect` 不注册，ADAPT 实际只有每次全新子进程的 `python_probe`（§6.2a 结论二）。
16. **"形态 A 主要是动机问题"——不足。** TASK 与 ADAPT 执行基底不相交是同等量级的结构成因（§6.2a 结论一）。
17. **"P-7 是发布门禁过严"——低估。** 实测它对 checker **反向**：放行运行时必然失效的 `{'ok':…}`，拒绝唯一有效的 `{'done':…}`（§2.2a）。
17a. **"0-7 解决了 P-7"——说过头了（当日自我推翻）。** 发布门禁放行后 dry-run 接着否决同一组件；根因是两套不相容的 checker 定义，转 G-ROLE（§2.2a）。**G-ROLE 定案后两半均已解决。**
23. **"P-6 已解决"——撤回（当日，经蓝图 J3 提示后实证）。** 宿主 `host_pi.ts:5977` 发布后立即 `activate()`，真实路径上创建当轮的调用仍计入谓词窗口；内核层修复正确但不足。**本席的测试直连内核、绕开了宿主那一步，是本轮验证纪律的一处实际失效**（§2.4）。
22. **"审阅会话完全没有上下文管理"——说过头了（当日自我推翻）。** native_turn 路径本就经 `pi.on("context")` 用同一个折叠；无界的只有模型驱动路径，而实测正走该路径（§1.2）。
21. **"P-6 的闸门是 `kernel_runtime.ts:348` 的入队"——不准确。** 入队只是为了安排 trial 激活；真正让组件当轮不可调用的是 `live()`（`:242`）把 `pending` 整体排除，而这条排除的理由只适用于自动类组件（§2.4）。
18. **"V-2 是 TASK 提示词的问题"——只说了一半。** ADAPT dossier 有对称的**测量**缺口（§1.2）。
19. **"审阅侧与 TASK 侧的预算缺口对称"——错，方向相反。** ADAPT 侧已有分轨道硬上限、五级丢弃阶梯、受保护段与 `omitted_sections` 通知；缺预算的只有 TASK 侧（§1.2）。
20. **"形态 B 的 737k ADAPT token 花在 dossier 上"——错（本方案自己写下又自己推翻）。** dossier ≤12000 字符封顶，量级对不上；token 在审阅会话的轮次内部，且现有 `usage` 记录足以归因（§1.2）。**已实测定位**：放大器是 `messages` 的逐轮重发，8 轮审阅放大 4.8 倍、二次增长，28 次审阅即可解释 737k。

---

## 更新约定

随批次推进更新：事项解决时标注解决方式与证据后移除，不静默删除。新发现的未决事项追加到 §10。本文与[对齐修复方案](2026-12-29-self-evolution-alignment-remediation-zh.md)、[遗留事项](../self-evolution-open-items-2026-12-29-zh.md)的职责分工见文首表格；同一事项在多处出现时按该表定优先级。
