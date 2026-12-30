# 自进化系统收敛主计划

2026-12-30 · 分支 `tesla-pure-meta` · 代码基线 `650fec7` 及其后工作树

## 0. 本阶段重心（2026-12-30 拍板）

> **本阶段只做一件事：把自进化系统收敛成一个自洽的最终形态。**
> 消融矩阵、统计基建、跨臂比较器**移出本阶段**，保留为 §8 的后续计划。理由：最终版的自进化系统尚未实现，此时做消融是在给一个未定形的系统做对照。

本文合并两份独立产出，是**唯一执行口径**：

| 来源 | 贡献 | 处理 |
| --- | --- | --- |
| [ICML 规格–实现对齐方案](2026-12-30-icml-spec-implementation-alignment-plan-zh.md) | 基于 `main-zh.tex` v3 的全面规格覆盖、模块级修复设计 | **骨架沿用**，完整 file:line 保留在原文 |
| [投稿风险版矩阵](2026-12-30-slse-research-design-zh.md) | 证据分级、论文侧应改之处、测量设施优先级 | 三处插入，原文降为**证据附录** |

配套：[现状报告](../reports/2026-12-30-self-evolution-current-state-zh.md)、[工程蓝图](2026-12-30-self-evolution-optimization-blueprint-zh.md)（股一/股二已完成项）。

**证据标注**：★=本会话亲自读码核实；◆=可执行核实；○=引自上述来源未逐条复核。**复现核查只有 ★◆ 可直接引用。**

**三大贡献**：①（CodeAct 驱动的）通用自进化微内核；②自进化策略算法（VoC 外环 + MWLE 内环 + 试炼信用）；③长程任务协同与 Session 内认知一致性。

---

## 1. 核心判断

**系统的问题不是尚未调优，是尚未收敛。** 把全部 ❌ 逐个修掉仍然得不到最终形态，因为缺陷的绝大多数属于两个族：

- **族 A · 宿主兜底值覆盖显式声明**：至少 6 例（`adapt_every`、周期地板对可执行策略、`adapt_rounds`、`advisory_trials`、`--periodic-every-n` 静默丢弃、自动赋层）。共同形状是 `X = explicit === true || hostFloor`，或闸门判"正文格式"而非"是否声明了该字段"。
- **族 B · 同一概念存在两套以上实现**：至少 9 例（见 §3）。共同形状是定义处与消费处各自维护一份枚举／投影／渲染顺序，中间没有单一真值源。

**收敛 = 消灭族 B，并把族 A 统一为一条原则：显式声明永不被宿主兜底覆盖。** 逐条打补丁不会收敛，因为每修一处，相邻场景会以同样形状复发。

---

## 2. 先决对齐：三处顶层分歧

### 2.1 L1–L5 定义错位 —— 对齐方向与原方案相反

- **论文表 1**：`L1=提取/解析`、`L2=状态与统计计算`、`L3=事实与约束记录`、`L4=实验与验证方法`、`L5=编排与挂钩`
- **代码** `capability_model.ts:34-41` ★：`tool→L1, memory→L2, skill/prompt→L3, subagent→L4, orchestration→L5`，整体错位约一级

**不采纳原方案的"以代码为准反向改论文"。** 论文 `intro-method.tex:83` 明写 "layers are **orthogonal to carriers**"；采纳代码的确定性载体→层映射会使**正交性按构造为假**，而 **MWLE 维护的正是层权重 $w_t\in\Delta^{K-1}$——layer≡carrier 时它学的是载体偏好，Algorithm 2 的叙事整体塌陷**。

技术事实：`resolveEvolutionLayer:98-105` ★ 接受显式 `requestedLayer` 覆盖默认，所以正交性架构上可用，只是**在 Agent 不声明时经验性坍缩**。

**处置**：①保留论文定义；②自动赋层降级为"未声明时的记录缺省"，在 dossier 与 lineage 标注 `layer_source: declared | default`；③**测量显式声明率**。若接近 0 则转待决项 **G-LAYER**（撞宪法第六条之二"不得把一套固定层级写进宿主"）。

### 2.2 主系统定位：`Full (VoC+MWLE)` 而非 `pure_meta`

论文主方法是 `Full`，仓库近期默认是 `pure_meta`（MWLE 关、`token_lambda=0`、`onEvents=[]`）。**最终形态收口回 `Full`**；`pure_meta` 保留但其定位改为"无先验纯自主形态"，**不在本阶段作为对照使用**。

张力提示：`Full` 是最违反"宿主不替 Agent 做判断"的形态，贡献③的自主性措辞需相应收窄。

### 2.3 测量设施缺位

全仓无 cassette/回放。不先做它，后续每一次收敛验证都要 2 小时真实运行。**已排为 C1 首项**（改动封闭在 `eval_state.py` 一个类内，不触 host_pi/Pi/Agent）。

---

## 3. 系统收敛清单（本阶段核心）

**原则：一个概念，一个实现，一个真值源。** 每行必须收敛到右列，否则不算完成。

| # | 概念 | 当前有几套 | 收敛目标 | 证据 | 阶段 |
| :---: | --- | --- | --- | :---: | :---: |
| **B1** | **归因词表** | 2 套：系统 A 四层阶梯喂 dossier；系统 B 贫乏却门控 trial 晋升（G-ATTR） | **一条五环漏斗**：曝光→调用/读取→观察送达→阻断/改行动→净收益 | ○ | C1 |
| **B2** | **审视通道** | 2 套：`native_turn` 与 `command`，各自工具表（`consult` 仅前者）、事件账本、轮数限制 | **单通道**；`command` 先接入折叠解 `G-FOLD` 4.8× 放大 | ○ | C1 |
| **B3** | **连续性渲染优先级** | 2 套**方向相反**：`continuity_state.ts:139` 反证排前（已修）；`world_state.ts:304-319` 反证排末 + `:322` 前缀硬截 | **一套顺序**，反证与定律有硬保底配额 | ★ | C1 |
| **B4** | **组件视图** | 3 套：`mounted_components` 取 `components.list()`、执行走 `eligible()`、内核走 `live()` | **单一投影**派生工具表、`.harness_tools/`、dossier | ○ | C1 |
| **B5** | **回执状态** | ~~四维正交被压扁进 `status+valid`~~ | **已完成** ★：六维正交契约 `{submitted, evaluated, valid, infra_error, duplicate, noisy}` 已贯通，八类回执测试通过（见 §3.1）。`score_direction` 拆出为 **D-DIR** | ★◆ | — |
| **B6** | **scope 词表** | 3 套 + 有损映射：canonical `local/run/library`、legacy `level/game/episode`、persisted `level/game/library` | **一套**，或保留映射但消除三处各自解释 | ★ | C2 |
| **B7** | **层归属** | 2 套：论文功能层 vs 代码载体映射（§2.1） | 论文定义 + `layer_source` 标注 | ★ | C1 |
| **B8** | **调度所有权** | 多编排并存无规则：`kernel_runtime.ts` 用 `live().at(-1)` 按 Map 插入序，`host_serve.ts:802` 反向 `.find()` 取最旧 | **单调 `activated_seq`**（最新生效者优先），两路统一（待决 C2） | ○ | C2 |
| **B9** | **运行路径** | 4 条：`host_pi` / `host_serve` / ARC `thin` / ARC `layered`，后两条未接 `kernel_runtime.ts` | **主路径 1 条**；其余显式冻结或退役并在论文中声明范围 | ○ | C2 |
| **D-DIR** | **分数极性** | 1 套半：TS 有 `task_signals.ts:433-436` 的 `score_direction`（默认 `max`），Python **完全没有**，`improved` 由 `eval_state.py:2722,2754` 的 `>` 写死 | 端到端显式极性 | ★ | C2 |
| **A1** | **宿主兜底 vs 显式声明** | 至少 6 例覆盖（见 §1） | **一条原则 + 一个机械检查**：显式声明永不被兜底覆盖 | ★◆ | C1 |
| **A2** | **成本账本互斥** | 四桶加总 > 总量（`ctx_tax_tokens` 为估测子归因、未从 `exec` 扣除） | $C_{exec}+C_{ctx}+C_{waste}+C_{meta} = C_{total}$ 严格成立 | ○ | C2 |

---

### 3.1 B5 已完成：六维正交回执契约（★◆）

**根因比预期集中得多**：内核侧管道早就存在——`UnitOutcome`（`domain_adapter.ts:21-24`）已带 `noisy`/`duplicate`/`infraError`，`pi_extension.ts:325,338` 已读 `feedback.infra_error` 与 `feedback.noise`。这些分支**在 Pi 路径上全是死的**，因为 `_receipt_for`（`pi_algorithm.py:2320`）的 extras 元组只拷 6 个键，把 `evaluation_source` 与 `noise` 丢在地上。不是重建契约，是**接回三条被切断的线**。

| 维度 | 处置 |
| --- | --- |
| `infra_error` | Python 新发显式布尔（**不拷 `evaluation_source`**——它会喂进 `isPrecheckEvidence`，改写每一行的 `provenance`，波及面过大） |
| `noise` | Python 照实拷出，`evolution_policy.ts:403-406` 的噪声奖励分支由此才可达 |
| `duplicate` | 已在发，缺的是 `kernel_runtime.ts` 未向 `trials.recordAll` 转发 |
| `submitted` / `evaluated` | 两者皆新增 |

**`evaluated` 必须显式，不可派生**：评测器**超时**是对内容的真实判决（`evaluated=true, valid=false`），而评测器**异常**不是（`evaluated=false, infra_error=true`）——其余五维的任何组合都区分不开这两者。

消费侧在 `trial_controller.ts` 立 `isVerdict`（权威 ∧ 非重复 ∧ 非基础设施错 ∧ 已提交 ∧ 已评测），**同时**管住窗口递减与 `invalidStreak`。八类回执测试见 `tests/kernel_receipt_contract.test.ts`。

**已知代价（不修）**：全程重复提交的 trial 永不关窗。该风险在原设计里对 `authoritative === false` 已存在，未新增一类。

---

## 4. 规格–实现矩阵（压缩；完整 file:line 见对齐方案 §二）

`✅` 一致 · `🟡` 部分 · `❌` 冲突或缺失

### 贡献① 通用自进化微内核

| # | 规格项 | 状态 | 证据 | Gap | 阶段 |
| :---: | --- | :---: | :---: | --- | :---: |
| 1.1 | L1–L5 × 载体正交 | ❌ | ★ | §2.1 | C1 |
| 1.2 | 七元组与生命周期 | 🟡 | ○ | 4 处 `vN.json` 非原子写；`revise` 丢 `when`/`verify`/`summary`/`layer`/`predicate` | C2 |
| 1.3 | $t+1$ 生效与当轮试用隔离 | ❌ | ★ | `host_pi.ts:5963` 发布即 `activate()`，G-P6 在 Pi 活路径失效 | C1 |
| 1.4 | 精确 ID 绑定与退役清理 | ❌ | ○ | 退役漏出 `changed_components` 且残留工具表（并入 B4） | C1 |
| 1.5 | CodeAct 沙箱与工具库导出 | ❌→🟡 | ★ | **Linux `bwrap` `--ro-bind` 致导出库全军覆没（已修，Linux 未验证）**；`G-ENV` 执行基底不相交；`"python"` 硬编码 | C1 |
| 1.6 | 纯函数计算复用 | ❌ | ○ | TS 查顶层 `reuse_key`、Py 存 `meta` 内 → 跨端命中率 0 | C2 |
| 1.7 | L5 Workflow 挂钩 | 🟡 | ○ | op 预算绕过、`contradiction` 压死 `no_progress`、QuickJS 挂起 120s、回传截 300 字 | C2 |
| 1.8 | **Paradigm-agnostic** | ❌ | ★◆ | 边界检查自报 4 处 `best_score` ◆；`arc_layered_components.ts:112,549-550,663-685` 硬编码 ARC 词汇 ★；`check_core_boundaries.mjs:47` 只扫 `/src/kernel/`，**结构上看不见它** ★ | C1/C2 |

### 贡献② 自进化策略算法

| # | 规格项 | 状态 | 证据 | Gap | 阶段 |
| :---: | --- | :---: | :---: | --- | :---: |
| 2.1 | 在线硬预算准入与停止 | ❌ | ○ | 无 token 硬停止与准入预留；`ControlPlane` 的 `halt` 被忽略 | C2 |
| 2.2 | 互斥四分项账本 | ❌ | ○ | 并入 A2 | C2 |
| 2.3 | 外环 VoC 双分支公式 | ❌ | ○ | `evolution_economics.ts:372-455` **无 $\hat d_t$、无 blind 分支**；未解耦 `gate_mode`/`pricing_mode` | C2 |
| 2.3b | **Alg. 1 在任何已配置形态下不执行** | ❌ | ◆ | `token_lambda=0.0` 遍布三配置每一变体（11+7 处）+ `pi_algorithm.py:121` 默认 0 → 净值门（`host_pi.ts:5273`）与闲置驱逐（Alg.1 L6）**双双不执行** | C2 |
| 2.4 | $\mathcal D_t$ 与 $\bar c_{ref}$ | ❌ | ○ | `ref_unit_tokens` 2 单元后冻结；普通单元 `scoreRelDelta` 混入 `gain_obs_mean` → 平台期死亡螺旋 | C2 |
| 2.5 | 上下文闲置驱逐 | ❌ | ○ | 修订不重置 `demoted`；`prompt` 排除出索引 → λ>0 后永久死锁 | C2 |
| 2.6 | MWLE 四值奖励与使用资格 | ❌ | ○ | `evolution_policy.ts:378` 不检 `window_invoked` 且排在 `window_noisy` 前；实测 `idle_tool` 零调用拿 `+1`。**直接违背 `intro-method.tex:163` 正文明文** | C1 |
| 2.7 | 判据试炼与权威回执 | ❌ | ○★ | `threshold` 双重语义、缺 `inconclusive`、`window_end` 取 `max`、忽略 `noisy`、`min` 反转、4 槽踩踏（并入 B5）。**注**：`trial_controller.ts:394-417` 的 `hasPredicate` 分支不受 `advisoryOnly` 约束 ★，判决通道本身存在 | C1 |
| 2.8 | 有界审阅成本 | ❌ | ○ | `G-FOLD` 4.8× 放大；`native_turn` 超 `adapt_rounds` 且漏记 `review` 事件（并入 B2） | C1 |

### 贡献③ 长程协同与认知一致性

| # | 规格项 | 状态 | 证据 | Gap | 阶段 |
| :---: | --- | :---: | :---: | --- | :---: |
| 3.1 | 独立持久 $S_t$ | 🟡 | ○ | 分散在 5 套无同步账本；TASK 对 Token 盲视；`native_turn` 缺 `review_finding` 写不了 $Q_t$ | C2 |
| 3.2 | 不变式 1 证据保留 | ❌ | ★ | `continuity_state.ts` 已由 `ae8c066` 修复 ★；**`world_state.ts:322` 前缀硬截仍在，`Refuted`/`Checks` 在末尾，600 字符下 4 条 `Facts` 即占满** ★；`isVerifiedMemory()` 把报错/未验证记忆当已验证注入 ○ | C1 |
| 3.3 | 不变式 2 提案结算 | ✅ | ○ | 第 6 组已复现跑通。**保留为正面机制证据** | — |
| 3.4 | 不变式 3 版本一致执行 | ❌ | ○ | 退役残留、`live().at(-1)` 跑旧编排、`latestRoleOutputs.clear()` 跨单元清空观察（并入 B4/B8） | C1/C2 |
| 3.5 | 四级优先级上下文重建 | ❌ | ★ | `compaction.enabled=False`（`pi_algorithm.py:2479`）且四个自研压缩符号在 `host_pi.ts` **各 0 次出现** ★ → 主路径压缩从不发生 | C2 |

---

## 5. 解决方案设计

模块级改法**沿用对齐方案 §三**，不重复。三处修订：

1. **L1–L5**：改为 §2.1 三步，不反向改论文表 1。
2. **`bwrap`**："宿主机预同步挂只读"候选**不可行**（工具运行中持续发布）。**已按 `--bind` 实现**（`pi_launcher.py:785-797`；`host_pi.ts:817` 失败改记 `export_tools_error`）。
3. **`G-FOLD` 修复需补一条验收**：同一配置两次运行的请求流**归一化后零 `REAL` 分歧**，且差异只落在声明的模式表内，否则无法判断折叠是否改变语义。该口径已在 §5.1 实测达成，可直接复用其探针。

### 5.1 cassette 的确定性上限（本会话实测，★）

cassette 已落地（`eval_state.py` +304 行，44 测试通过），并按"三分类"判分歧：**相同 / `volatile_only`（归一化后相同，不停机，入 `volatile_differences.json` 账本）/ `request_changed`（真分歧，默认停机）**。归一化只作用于回放侧比较，不改变生产者。

#### 实测：零真分歧（◆）

探针方法**不是回放，而是录两次后离线逐请求比对**——`first_divergence.json` 只保留最早一条，看不到完整剖面；而"两次同配置运行是否同形"本就是闸门要问的问题。

载体是 `tests/test_frontier_cognitive_pi.py:202` 的 `run_algorithm`：真实 `CognitivePiAlgorithm` + 真实 `host_pi.ts` + `MockSSEServer` 确定性假模型（恒回 `"ok"`），无需任何 provider。配置 `evolution_arm="full"`、`iterations=3`，两次运行复用**同一个工作区路径**（路径会进提示词）。

结果：**A/B 各 8 条请求，5 条逐字节相同，3 条 `volatile_only`，`REAL` 分歧 0 条。** 全部实际差异只有三处：

| 请求 | 模式 | 实际差值 |
| :---: | --- | --- |
| 2, 5 | `iso_timestamp` | `2026-12-30T05:58:01.036Z` vs `...04.091Z` |
| 6 | `time_number_kv` | `wall_left_s=179` vs `wall_left_s=180` |

#### 撤回：我上一轮写的"闸门不可达"是推断，不是实测

我此前断言两个结构性障碍使逐字节闸门不可达。两个机制在代码里都真实存在，但**本探针把它们都走到了，都没有产生分歧**：`last_tool_s` 出现在 6/8 条请求，`Previous official evaluation`（含 `[:1050]` 硬截）同样 6/8。该断言据此撤回。截断位移需要评估 JSON 逼近 1050 字符**且**时间值位数改变才会触发，本轮两者都未发生。

**三轮补表并非白做**：`wall_left_s` 是第三轮才加的键，而它正是请求 6 唯一的差异来源——不加它，这次运行就会报一条 `REAL`。

#### 闸门已机械化

探针已落为常驻测试 `tests/test_frontier_determinism.py`（约 13 秒，不 skip）。失败信息给出分歧请求号与**归一化后**的 unified diff，可直接定位。C1 退出闸门从此是一条可执行命令，而非人工比对。

**敏感性实测**（逐个摘掉模式、确认断言会炸）：`time_number_kv` 命中 1/8、`time_number_json` 与 `iso_timestamp` 各 2/8 —— 三者均真实生效。**但 `host_load_array` 摘掉后测试仍通过**，即它在本平台未被触发，敏感性未经检验。

**这是一条单向闸门**：炸了一定说明请求流变了；通过**不**证明模式表被充分行使（`wall_left_s` 的差异取决于两次运行间时钟是否恰好跳秒）。不要把"绿"读成"模式表已验证"。

#### 残留风险（本探针覆盖不到，不得当作已验证）

1. **`host_load` 在 Windows 上根本不出现**（0/8）。`pi_algorithm.py:331` 文档字符串明写 "None where unavailable (Windows)"，因为 `os.getloadavg` 不存在。**Linux 上它会出现且会变**。模式 `host_load_array` 已覆盖但**未经实测**——上面的敏感性检查独独在它身上失效，正是同一原因。须与 C1 闸门里本就待办的 Linux `bwrap` 核验**同批复跑本测试**。
2. **截断位移未被触发，不等于不存在**。真实长运行下评估 JSON 更长、`elapsed_s`（`:2056` 全精度）位数更易变。若它真的触发，有一个廉价处置：`:1253`/`:1392` 已 `round(..., 2)` 而 `:2056` 没有，这是**生产者自身的不一致**，对齐即可把位宽封住。现在不做——无证据。
3. **探针本身偏弱**：假模型恒回 `"ok"`，仅 8 条请求，未走重工具/ADAPT 路径。`radar_frontier` 0/8。

**已刻意排除**（它们是机制后果，正是回放要能看见的分歧）：`model_calls_left`、`unit_tool_calls_left`、`consecutive_*`、`configured_max_wall_s`、`default_wall_s`、`timeout`。已有测试钉住这条排除。

---

## 6. 论文侧修订清单

对齐是双向的。三条应改论文：

| # | 修订 | 理由 |
| :---: | --- | --- |
| **6.1** | 补 $L_t^{\mathrm{eff}}$ 的结构性推论：$\mathbb{E}[R_t]=q_t(T-t)\Delta-\hat c_t^{\mathrm{meta}}$，$q_t$ 非降而 $(T-t)$ 严格递减 → 最优时刻在内部；$t\to T$ 时**确定性为负**；累积 $k$ 次证据的触发规则回报随 $k$ 必然转负 | 把 $L_t^{\mathrm{eff}}$ 从保守近似升为**必要项**，派生**迟审抑制**（现有 `maxReviews` 限次数不限迟到）。零新机制 |
| **6.2** | Algorithm 1 的 λ 口径：补 $\lambda>0$ 形态，或降为"已规格化、评估 $\lambda=0$ 退化情形" | 见 2.3b。**未决，阻塞 C2 范围** |
| **6.3** | MWLE 的遗忘混合（$\epsilon_w=0.04$，$0.8\mathrm{Norm}+0.2u$）在 $T=8$ 内是噪声源 | 要么短会话降到 0.01 量级，要么声明 MWLE 仅在 $T\ge20$ 启用。**无论哪种都须进超参表或限制** |

---

## 7. 收敛路线（三阶段，消融不在其中）

| 阶段 | 目标 | 交付 | 退出闸门 |
| :---: | --- | --- | --- |
| **C1 · 单一化与止血** | 消灭族 B 的 B1–B5、B7，确立族 A 原则 | cassette（**已完成**，见 §5.1）；五环漏斗统一归因；单审视通道 + `G-FOLD`；单一组件投影；六维回执 + 三值试炼；渲染顺序统一 + 反证保底；`layer_source`；G-P6 早激活；`isVerifiedMemory` 严判；`latestRoleOutputs.clear()`；MWLE 使用资格；`bwrap`（**已完成**） | 8 组本地诊断负向反例全部转正；**确定性探针零 `REAL` 分歧**（Windows 已达成 ◆，见 §5.1）；**同一探针在 Linux 复跑亦零 `REAL`**（未做——`host_load` 只在 Linux 出现）；Linux `bwrap` 内 `import harness_ctx` 通过；`tsc` 与 `check:boundaries` 归零 |
| **C2 · 最终形态落盘** | 消灭 B6/B8/B9/A2，算法 1:1 对齐论文 | 互斥四分项 + 硬预算准入；纯净 $\mathcal D_t$ + 双分支 VoC + 滚动 $\bar c_{ref}$；MWLE 多窗队列；TASK 四级预算 + Token 可见；单元内压缩兜底；`computation_reuse` 跨语言对齐；`G-ENV`；`activated_seq` 替换 `live().at(-1)`；scope 词表收敛；**明确冻结 `host_serve` 与 ARC 两路并在论文声明范围** | 定向回归套件逐条锁定 Alg.1/Alg.2/表 5/三不变式/blind 分支；§3 收敛清单全部达成 |
| **C3 · 运行收敛验证** | 证明系统在单会话内**行为收敛** | 按 §9.3 定义做机械判定；能力消融回放（§9.4）跑通一次完整归因链 | 单任务上能力集稳定、调用率为正、指标非降；一条 Agent 自产能力的贡献量级可被消融回放给出 |

**C3 之后**才进入 §8。

---

## 8. 后续：消融与实验计划（**不在本阶段**）

保留为计划，不占当前重心。进入条件：C3 通过。

- 消融臂补齐：`Frozen-Full-Init`、`Flat`、`VoC-0`、`VoC-Fixed`、`Prior-only`、`Horizon-agnostic`、`Full(VoC+MWLE)`；现有守卫已能拒绝不可区分的臂组合 ◆
- 评测基建：`valid_rate` 落盘、`seed` 透传、跨臂比较器、7 项连续性计算器、冻结前缀分叉器（**当前不存在** ○）、分层 Bootstrap + Holm
- 功效重估：现设计 W0–W2 各 1 对、W3 共 6 对 vs 预注册"≥20% 且 ≥4 对下降"，**设计上不可能达标**；cassette 是把配对数做上去的唯一现实手段
- Wave 0 试点 → Wave 1 全矩阵

---

## 9. 如何真的看到突破

**核心判断：系统收敛是必要条件，不是充分条件。** 三个结构性位置使突破难以出现，且都不是 bug。

### 9.1 三个原因

| 原因 | 事实 |
| --- | --- |
| **测量轴 ≠ 机制作用轴** | 主分数测 SHA-256 吞吐与 JobShop makespan，瓶颈是**领域算法洞察**；自进化产出的（checker、preflight 不变量、证伪方向 memory、orchestration）治的是**元成本** |
| **摊销窗口结构为负** | $T\approx8$、间隔 3–4 → 第 6 单元建成的能力只剩 2 单元摊销"发现+构建+首次调用"全部成本 |
| **最匹配的能力路径被堵** | 最匹配 Frontier 的能力是**本地预评估器**；载体对（checker role，P-7/G-ROLE 已修）、原料对（历史 candidate/score/diagnostic 对），但"历史对做 dry-run 源"明确标为未接线 |

### 9.2 三条杠杆（按预期效果排序）

**杠杆一 · 主闸门换成达标成本。** 论文已有 $D(T)$ 与 $T_{\mathrm{break\text{-}even}}$——让它当主指标，分数降为约束（"不劣于 `S0`"）。预言机慢且贵，一个能工作的预评估器会产生**大、可测、可归因**的效果：无效提交数下降、同分下 token 大幅下降。这在主分数上看不见，在达标成本上一目了然。

**杠杆二 · 接通历史对作为 dry-run 源（单点最高杠杆）。** 使 Agent 能"先造预评估器 → 用历史数据自证 → 再付费使用"。一条改动同时解决三件事：能力有地方可造、造完能自证、用了有明确成本节省。

**杠杆三 · 前置化 + 迟审抑制。** 第 1–2 单元给一次廉价审视，输入为客观量账本（成本/重复/失败签名）而非等失败累积；剩余单元不足以回本时拒绝开审。把有效进化机会从每次运行约 1 次提到 2–3 次。

### 9.3 运行收敛的定义（C3 的判据）

> **能力集稳定**（连续 N 单元无净增删）**且调用率为正**（已有能力仍被使用）**且任务指标非降**。

该定义同时排除 churning 与 degenerate lock-out。当前有四个机制主动阻止它：

| 反收敛机制 | 如何阻止 |
| --- | --- |
| Payback gate 死亡螺旋 | 平台期 $g_{\mathrm{step}}\to0$ 锁死 ADAPT → 退化收敛到"永不进化" |
| MWLE $\epsilon_w=0.04$ + $\eta_w=0.7$ | 每次更新混入 20% 均匀分布；$T=8$ 下权重**永不稳定**（见 6.3） |
| `dormant` 不可逆 + context-tax 降级粘滞 | 能力集单调收缩，回不到稳态 |
| Trial 4 槽互斥 | 组件互相 `superseded`（并入 B5 的独立槽改造） |

### 9.4 归因：能力消融回放

要证明"突破由 Agent 自产能力导致"，需反事实。最便宜且可信的设计：

1. 录制一次运行，Agent 在单元 $k$ 造出能力 $C$ 并在 $k+1..T$ 调用；
2. **同一盘带重放，自单元 $k$ 起禁用 $C$ 的调用**；
3. 两条轨迹的分歧即 $C$ 的贡献。

比独立配对运行便宜一个量级，且**直接归因到一个具体的、Agent 自己产生的能力**。配合五环漏斗构成完整证据链：**漏斗证明链条走通，消融回放给出量级。**

### 9.5 诚实的风险

单会话、单任务、$T=8$ 下**"分数突破"可能就是不存在**。机制价值在"同质量下成本下降"上远比"分数跃升"稳定。若必须要分数维度的突破，需要的是**任务设计**而非系统改动——选一类"不先造出验证器就无法推进"的任务，让能力成为**通过的必要条件**。这是独立决策，但它比继续打磨机制更能决定能否看到突破。

---

## 10. 待拍板

| 代号 | 问题 | 倾向 | 阻塞 |
| --- | --- | --- | :---: |
| **D-λ** | Alg. 1 补 $\lambda>0$ 形态，还是降为 $\lambda=0$ 退化情形（6.2） | 补形态 | C2 范围 |
| **G-LAYER** | 自动赋层撞宪法第六条之二，是否取消（待 §2.1 第 3 步测量） | 取消，未声明即无层 | C1 收口 |
| **G-ATTR** | 归因真值源（B1 收敛到哪一套） | 五环漏斗 | C1 |
| **C2-OWN** | 多编排所有权规则（B8） | 单调 `activated_seq` | C2 |
| **D-TASK** | 是否为"分数突破"另选任务族（9.5） | 先不选，用达标成本轴 | §8 之前 |
| **G-CLOCK** | ~~回放确定性走哪条路~~ | **已定为 (a) 归一化，(b) 生产者确定性模式不做** | — |

---

## 11. 证据层级声明

按[开发工作流](../development-workflow.md) §3：本文是**收敛计划与一致性诊断**，不构成功能正确、全链路可达、自主采用、净收益任一层级的验收。★◆ 为本会话核实，○ 引自两份来源未逐条复核。Linux `bwrap` 修复**代码路径已改、Linux 行为未验证**。真实 provider 配对对照未进行。
