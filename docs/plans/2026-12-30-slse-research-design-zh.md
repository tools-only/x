# Layered Harness：规格–实现一致性矩阵（投稿风险版）

> **已合并（2026-12-30）**：本文已并入[ICML 对齐主计划](2026-12-30-icml-master-plan-zh.md)，后者为唯一执行口径。本文**保留为证据附录**——★◆○ 分级与"本轮推翻的假设"记录只在此处，复现核查时用它区分"亲自核实"与"转述"。

2026-12-30 · 对象是 `paper/` 下的 `intro-method.tex` / `main.tex` 与本仓库 `tesla-pure-meta` 工作树

## 0. 本文定位（已改写）

**本文不再提出贡献。** 经核对论文稿，原先拟提的形式化（摊销视界、用途门控归因）**论文中已有且更完整**：
- 摊销视界已是 `L_t^{\mathrm{eff}} = \min(H_{\max}, \lfloor B_t^+/\bar c_t^{\mathrm{base}}\rfloor, L_t^{\mathrm{known}})`（`intro-method.tex:109`），`H_max=8`（`main.tex:110`）
- 用途门控已是 Table 2 与 `intro-method.tex:163` 的明文规定

因此真正的问题是**规格与实现已经分叉**。本文逐条列出"论文声称 X / 仓库事实为非 X"的冲突，按投稿风险排序。每行都可被评审或复现者独立验证，所以每一条都必须在投稿前**要么修实现、要么改主张**。

**唯一值得补进论文的一条锐化**（§4）：论文有 `L_t^{eff}` 但未陈述其结构性推论——$t=T$ 处的审视期望回报**确定性为负**，以及累积证据型触发规则在短会话中系统性迟到。这是对现有形式化的免费加强，不需要新机制。

**标注**：★=本轮亲自核实；◆=可执行核实；○=上游报告转述未复核。

---

## 1. 贡献一 · Paradigm-agnostic capability runtime（§sec:kernel）

| # | 论文主张 | 仓库事实 | 性质 | 风险 |
| :---: | --- | --- | :---: | :---: |
| **1a** | "**Paradigm-agnostic** capability runtime"（`intro-method.tex:22`） | **仓库自己的边界检查报 4 处领域耦合**：`best_score` 出现在 `host_pi.ts:2568,4688,4689`、`task_state.ts:546` ◆ | 工程实现 | **高** |
| **1b** | 同上 | **核心组件存储硬编码 ARC 词汇**：`arc_layered_components.ts:112` 的 `isCoordinateFree`、`:549-550`、`:663-685` 的 `submit_actions('RESET')` / `GAME_OVER` / RESET-first 正则 ★ | **架构** | **高** |
| **1c** | 同上 | **边界检查结构上看不见 1b**：`check_core_boundaries.mjs:47` 的领域 token 规则只作用于路径含 `/src/kernel/` 的文件，而 `arc_layered_components.ts` 在 `src/` 根 ★ | 工程实现 | **高** |
| **1d** | "across both optimization and **non-population continual tasks**"（`:22`） | 能证明跨范式的 ARC 两路（`thin/native`、`layered`）**都不走 `kernel_runtime.ts`** ○；而内核存储里恰恰只有 ARC 的词汇（1b） | 架构 | **高** |
| **1e** | "**predicate-based rollback**"（`:22`）；7-tuple 含 `ψ`（`:104`） | `evolution_gate.ts:203` 的 revise **不继承 `success_predicate`** ○ → 修订静默丢失谓词；且谓词求值本身有数学错（见 2d） | 混合 | 中 |
| **1f** | 状态机 "Proposed→Validated→**Activated→Observed**→{Retained,Reverted}"（`:104`） | `host_pi.ts:5963` 在 `publish()` 后立即 `system.activate()` ★ → 创建当轮的试用即落入正式采用，Activated 与 Observed 之间没有间隔 | 混合 | 中 |
| **1g** | "exact component-ID invocation tracking"（`:104`）——此条是 Table 3 的差异化轴 | **基本成立**（这是真实优势）。瑕疵：退役工具仍留在工具表 ○、`ingestExportedToolUses` 硬编码 `actor:"task"` ○ | 工程实现 | 低 |
| **1h** | CodeAct 作为范式基础（`:10` 定义三类对象） | 主臂 `enable_python_tool=false`（`pi_algorithm.py:96`）★；Linux `.harness_tools` 曾被只读挂载致导出库静默全败（已修，**Linux 未验证**）★ | 工程实现 | 中 |

**判断**：1a–1d 是同一个主张的四个攻击面，且**最致命的组合是 1b+1d**——论文声称范式无关，而唯一能证明跨范式的两条路径没接内核，同时内核存储里只有 ARC 的词汇。投稿前 1a/1c 必须清零，1b 必须下沉到适配层。

---

## 2. 贡献二 · Shadow-Priced VoC Economics（§sec:objective / §sec:outer）

| # | 论文主张 | 仓库事实 | 性质 | 风险 |
| :---: | --- | --- | :---: | :---: |
| **2a** | Alg. 1 的净值门 "admits adaptation iff $\widehat V_t>0$ and $B_t^+\ge\hat c_t^{meta}+c_{reserve}$"（`:118`） | 回报门控在 `host_pi.ts:5273` 的 `lambda > 0`；而 **`token_lambda=0.0` 出现在三个消融配置的每一个变体**（`phase3_pure_meta.json` 11 处、`step1_evolution_policy.json` 7 处），`pi_algorithm.py:121` 默认亦为 `0.0`、`token_budget: None` ◆ | **实验配置** | **最高** |
| **2b** | 闲置驱逐 "evict $i$ if $\lambda_t>0 \land \nu_i\ge K_{idle}(\lambda_t)$"（Alg. 1 第 138 行；规则见 `:126`） | 同上：**$\lambda\equiv0$ 使该条前件恒假** ◆ → 贡献二的两个子机制（净值门 + 闲置驱逐）**在所有已配置臂上都不执行** | **实验配置** | **最高** |
| **2c** | "**an unused component cannot receive $+1$ solely from coincidental score gains**"（`:163`，正文明文；Table 2 第 4 行同） | `evolution_policy.ts:378` 的 `window_improved` **既不检 `window_invoked`、又排在 `window_noisy` 之前** ○；实测反例：`idle_tool` 零调用、分数 1→2→3，L1 获 `confirmed_win=+1`、权重 `0.2000→0.3079` ○ | **混合（规格对、实现未实现）** | **最高** |
| **2d** | 谓词驱动的 Retained/Reverted 判决（`:104`、Table 2 第 1 行） | `success_predicate` 的 `threshold` 同时充当锚点与阈值 → `failures decrease threshold=1` 在非负计数上**永不可满足**；缺 `inconclusive` 第三态；`window_end` 取 `Math.max` 无法表达"末次达标" ○ | 混合 | 高 |
| **2e** | Table 2 第 1 行 "Trial reverted or error rate increased → $-1$" | 回执三跳失真：评测器异常→`rejected`、当轮无提交→权威失败、重复提交仍扣窗口 ○ → **好组件因基础设施原因被判 $-1$** | 混合 | 高 |
| **2f** | 四桶互斥 "$C_{total}=C_{exec}+C_{ctx}+C_{waste}+C_{meta}$ **holds by construction**"（`:56`） | `estCtxAddChars` 从未传入（`host_pi.ts:5276`）○ → `C_ctx` 是否真被计量**需核实**；另 `localOkOfficialFailedCount` 在同次结算双计 ○ | 待核实 | 中 |
| **2g** | $\mathcal D_t$ "records **all** completed reviews—including `no_change` and failed/incomplete"（`:125`） | 与 `main.tex:107` 的超参表一致；平台期锁死已在 `main.tex:71` 限制(1)**如实披露** | — | 无 |

**判断**：**2a+2b 是本轮最重要的发现。** 论文的头号算法已规格化、已实现，但没有任何计划中的实验把它打开——`step1_evolution_policy.json:126` 自己写着"λ 扫描排在 Step 2"。**2c 则是正文明文句子与实现的直接矛盾，且 `main.tex:71` 的四条限制未披露它。** 这三条若不处理，是代码一旦公开即被指出的级别。

---

## 3. 贡献三 · 任务–进化协同与会话内认知一致性（§sec:offload）

| # | 论文主张 | 仓库事实 | 性质 | 风险 |
| :---: | --- | --- | :---: | :---: |
| **3a** | 三条不变式成立于 "review, delegation, and **compaction**" 之上（`:24`） | `pi_algorithm.py:2479` 写入 `{"compaction":{"enabled":False}}`；`context_compiler`/`semantic_compaction`/`reasoning_projection`/`preCompact` 在 `host_pi.ts` 中**各 0 次出现** ★ → **主路径上压缩从不发生** | **架构** | **最高** |
| **3b** | 不变式(1) evidence preservation："revisions update $V_t$ **without deleting** $O_t, K_t$"（`:194`） | **部分已修，另一半仍成立** ★：`continuity_state.ts:136-142` 的注释记载 `priorityOrder` 当过滤器与取最旧两个缺陷已由 `ae8c066` 修复，现在"每个 kind 都参与竞争"且时间序组已反转取最新；**但 `world_state.ts:322` 在超 `maxChars` 时做 `slice(0, maxChars-16)` 前缀硬截**，而 `Refuted`/`Checks` 位于渲染末尾（`:313-319`），活配置 `maxChars=600`（`pi_extension.ts:563`）下 4 条 `Facts` 即可占满 → **$K_t$ 仍会被整段删除** | **混合** | 高 |
| **3c** | "reconstruction prioritizes objective/constraints/budget, current best **and counterevidence**, unresolved questions and $V_t$"（`:194`） | `world_state.ts:304-322` 的渲染顺序为 Facts → SupportedLaws → Hypotheses → **Refuted → Checks**，配合 `:322` 的前缀硬截 ★ → **实现的优先级与论文所述相反**。注：`continuity_state.ts:139` 的默认序已把 refuted/failure/constraint 排在前面，**两个渲染器方向不一致** | 混合 | 高 |
| **3d** | 七个一致性指标定义在冻结前缀分叉上，其中 "Baseline recall" 的评估对象是 **Post-compaction state**（`main.tex:152`） | 与 3a 合看：**贡献三的中心实验按规格当前跑不起来**。另 `host_pi.ts:437` 硬抛 "domain extension cannot resume an existing run" ★——分叉载体待确认（见 §5 问题二） | **架构** | **最高** |
| **3e** | 不变式(2) proposal settlement | **已被正向复现**：第 6 组 `prop@2` → TASK 接受 → `exp@2` → 提交 ID 关联完整 ○ | — | **无（应保留为正面结果）** |
| **3f** | 不变式(3) version-consistent execution | 基本成立；瑕疵：退役工具残留工具表致下轮模型调用失效名 ○ | 工程实现 | 低 |
| **3g** | "persistent task record **whose storage lifecycle is independent of component versions**"（`:194`） | 五套并行存储无同步与冲突校验，`fact_projection.ts` 未接线 ○ | 架构 | 中 |

**判断**：贡献三有**一个干净的正面结果**（3e）和**两条直接违反自己不变式的实现**（3b、3c）。3a+3d 是结构性的：不变式声称"跨压缩成立"，而压缩在主路径上不发生——要么把主张收窄为"跨审视与委派"，要么为一致性实验单独打开压缩。

---

## 4. 建议补进论文的一条锐化（不需要新机制）

论文有 $L_t^{\mathrm{eff}}$ 但未陈述其结构性推论。补两句即可显著加强动机：

> 令审视回报 $\mathbb{E}[R_t]=q_t\,(T-t)\,\Delta-\hat c_t^{\mathrm{meta}}$，其中 $q_t$ 为识别出正收益修订的概率。$q_t$ 随证据累积非降而 $(T-t)$ 严格递减，故最优审视时刻在内部。
> **推论**：$t\to T$ 时 $\mathbb{E}[R_t]\to-\hat c_t^{\mathrm{meta}}<0$ **确定性为负**；任何要求累积 $k$ 次失败证据才触发的规则，其期望回报随 $k$ 增大必然转负。

它直接论证了 Alg. 1 中 $L_t^{\mathrm{eff}}$ 因子的**必要性**（而不只是保守性），并给出一条现有臂都没有的策略：**迟审抑制**——当 $T-t < \hat c_t^{\mathrm{meta}}/(q_t\Delta)$ 时拒绝开审。现有 `maxReviews` 限制的是次数，不是迟到程度。

---

## 5. 待你回答的两个问题（阻塞后续）

1. **Algorithm 1 怎么处理**：(a) 补 $\lambda>0$ 的臂（即 `step1_evolution_policy.json:126` 所指的 Step-2 扫描），(b) 把主张降为"已规格化，评估 $\lambda=0$ 退化情形"。(b) 会使贡献二只剩四桶账本与 MWLE。
2. **冻结前缀分叉当前怎么实现**：仓库里未找到对应机制，而 `host_pi.ts:437` 禁止 resume。若尚未实现，它是贡献三全部七个指标的载体，应排在 cassette 之前还是之后？

---

## 6. 证据层级声明

◆=可执行核实（grep/脚本/dry-run 实测）；★=源码亲自核实；○=引自[现状报告](../reports/2026-12-30-self-evolution-current-state-zh.md)的本地 Pi 复现或静态核实，本文未逐条复核。

按[开发工作流](../development-workflow.md) §3：**本文是规格一致性诊断，不构成任何证据层级的验收。** 所列冲突均为"论文主张 vs 当前工作树"，不涉及真实 provider 行为。
