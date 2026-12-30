# ICML 论文规格–实现一致性矩阵与对齐改造方案

> **执行口径已上移（2026-12-30）**：本文与[投稿风险版矩阵](2026-12-30-slse-research-design-zh.md)已合并进[ICML 对齐主计划](2026-12-30-icml-master-plan-zh.md)，后者为唯一执行口径。本文**继续作为模块级修复设计与完整 file:line 引用的权威来源**（§三的方案一/二/三不在主计划中重复）。
>
> 主计划对本文的三处修订：①§一 的 L1–L5 对齐方向**反转**（保论文定义 + `layer_source` 标注 + 声明率测量，理由：采纳代码定义会使"层与载体正交"按构造为假，MWLE 的层权重退化为载体权重）；②`bwrap` 的"宿主机预同步挂只读"候选**不可行**（工具运行中持续发布），已按 `--bind` 实现；③Phase 1 **新增 cassette 录制/回放**（否则 Phase 4 是悬崖）。

2026-12-30 · 分支 `tesla-pure-meta` · 代码基线 `650fec7` · 配套审计报告：[2026-12-30-self-evolution-current-state-zh.md](../reports/2026-12-30-self-evolution-current-state-zh.md)

- **论文主稿**：[main-zh.tex](file:///C:/Users/qi/Documents/Codex/2026-12-11/https-chatgpt-com-share-6b1b6e89-3fc0/outputs/layered-harness-paper-self-evolution/paper/main-zh.tex)（ICML v3 精修稿）、[experiments-zh.tex](file:///C:/Users/qi/Documents/Codex/2026-12-11/https-chatgpt-com-share-6b1b6e89-3fc0/outputs/layered-harness-paper-self-evolution/paper/experiments-zh.tex)、[architecture-zh.tex](file:///C:/Users/qi/Documents/Codex/2026-12-11/https-chatgpt-com-share-6b1b6e89-3fc0/outputs/layered-harness-paper-self-evolution/paper/architecture-zh.tex)
- **三大核心贡献**：
  1. （CodeAct 范式驱动的）通用自进化微内核 / 底层系统；
  2. 自进化策略算法方案（含流程、触发、外环 VoC 经济学、内环 MWLE 与试炼/信用反馈）；
  3. 长程任务中自进化与主任务的协同（Session 内认知一致性）方案。
- **核心实验目标**：**Agent 在 task session 上用高效的自进化策略，动态产生能力并推动任务的更好解决效果（质量提升与/或端到端 Token 净节省）。**

---

## 核心诊断

论文稿（v3）的理论骨架与三大贡献已经非常扎实，但**当前代码实现与论文规格之间存在多处实质性偏差（含 1 处核心层次定义错位、6 处算法/公式直接违背论文声明、4 处实验与评测设施缺失）**。如果不先对齐这些 Gap，不仅在审稿/复现核查中会被直接质疑“论文与代码不符”，更会直接导致实跑中**无法稳定出现“动态产生能力 → 复用省成本/提任务分”的实验效果**。

---

## 一、先决对齐：当前仓库与 ICML 论文的两处顶层分裂

在动手改任何模块前，必须先统一两个已经客观存在的顶层分歧：

1. **L1–L5 能力层次定义在论文与代码中错位（必须立刻统一）**
   - **论文 [main-zh.tex](file:///C:/Users/qi/Documents/Codex/2026-12-11/https-chatgpt-com-share-6b1b6e89-3fc0/outputs/layered-harness-paper-self-evolution/paper/main-zh.tex#L139-L152) 表 1**：`L1=提取/解析`、`L2=状态与统计计算`、`L3=事实与约束记录`、`L4=实验与验证方法`、`L5=编排与挂钩`。
   - **代码 [capability_model.ts](../../packages/cognitive-harness/src/capability_model.ts#L34-L66)**：`L1=工具与可复用计算 (tool)`、`L2=状态/不变式/反证 (memory)`、`L3=机制/约束/局部流程 (skill/prompt)`、`L4=决策与实验策略 (subagent)`、`L5=元控制与编排 (orchestration)`。
   - **建议**：**以代码定义为准，反向微调论文表 1 与架构图**。原因：代码中的 `tool→L1, memory→L2, skill/prompt→L3, subagent→L4, orchestration→L5` 与全部运行时提示词、MWLE 统计、现有测试天然一致，且在贯穿案例上映射同样自然（L1 提取与统计计算脚本、L2 方差带与失败方向记忆、L3 验证流程技能/规则、L4 对照实验方法、L5 提交门控编排），零迁移成本。
2. **主实验臂定位分裂（`Full (VoC + MWLE)` vs `pure_meta`）**
   - 论文主方法明确是 **`Full (VoC + MWLE)`**（外环预算感知 VoC 控制 + 内环 MWLE + 执行绑定 + 持久 $S_t$），对照 `Static-Matched (S0)`、`Frozen-Full-Init`、`Flat`、`P1`、`P2a`、`P2` 与 `DSH + Organon`。
   - 而仓库近期默认运行切到了 `pure_meta`（关闭 MWLE、关闭 VoC `token_lambda=0`、关闭事件调度 `onEvents=[]`）。
   - **建议**：保留 `pure_meta` 作为**无先验纯自主消融臂**，但将面向 ICML 的主系统收口回 **`Full (VoC + MWLE)`**，并彻底修掉此前导致 `Full` 退化的根因（见下文矩阵：$\mathcal{D}_t$ 污染致 VoC 死亡螺旋、MWLE 误奖未用工具、`G-FOLD` 致 ADAPT token 爆炸）。

---

## 二、规格–实现一致性矩阵（Spec–Implementation Consistency Matrix）

图例：`✅ 一致` · `🟡 部分一致/有缺口` · `❌ 冲突或缺失`

### 贡献 1：（CodeAct 驱动的）通用自进化微内核

| 规格项（论文位置） | 论文声明的规格 | 当前代码现状（`650fec7`） | 一致度 | 核心 Gap 与实验影响 |
| --- | --- | --- | :---: | --- |
| **1.1 L1–L5 × 载体正交**（§3.1 表 1） | L1–L5 功能层与 6 载体正交 | [capability_model.ts](../../packages/cognitive-harness/src/capability_model.ts#L34-L66) 已正交，但 L1/L2/L3 含义与表 1 错位 | ❌ | 论文表 1、图 2 与代码提示词口径矛盾 |
| **1.2 七元组与生命周期**（§3.1） | $h=(\ell,\kappa,v,f,\tau,\psi,\rho)$：`Proposed→Validated→Activated→Observed→{Retained,Reverted}` | [arc_layered_components.ts](../../packages/cognitive-harness/src/arc_layered_components.ts) 具备版本/哈希/父版本；4 处就地非原子写 `vN.json`；`revise` 丢 `when`/`verify`/`summary`/`layer`/`predicate` | 🟡 | 修订组件易静默失效；崩溃可损版本文件 |
| **1.3 $t+1$ 边界生效与当轮试用隔离**（§2.1 式 2） | 元修订 $u_t$ 不改 $s_t^{\mathrm{env}}$ 并自 $t+1$ 生效；不把试用混作正式采用 | 裸内核 `ab8fccd` 已加 `trial_invocations`，但 [host_pi.ts](../../packages/cognitive-harness/src/kernel/host_pi.ts#L5959) 发布即调 `system.activate()` | ❌ | G-P6 在 Pi 活路径失效，当轮试用直接晋升，自动组件越界中盘生效 |
| **1.4 精确 ID 绑定、热挂载与退役清理**（§3.1） | 精确 `(kind,name,version)` 绑定；退役/回滚即时退出执行面 | [host_pi.ts](../../packages/cognitive-harness/src/kernel/host_pi.ts#L2381) 退役漏出 `changed_components`，[#L5629](../../packages/cognitive-harness/src/kernel/host_pi.ts#L5629) 工具表保留退役名；[kernel_runtime.ts](../../packages/cognitive-harness/src/kernel/kernel_runtime.ts#L333) `live().at(-1)` 按 Map 插入序选旧编排 | ❌ | 退役工具诱发下轮无效调用；修订旧编排不生效 |
| **1.5 CodeAct 沙箱执行与工具库导出**（§1, §3.1） | 原生 Pi + CodeMode + 沙箱 Python + 可复用工具库 | Linux `bwrap` 将 `.harness_tools` 挂为 `--ro-bind`（[pi_launcher.py](../../integrations/frontier_engineering/pi_launcher.py#L788)），`syncExportTools()` 遇 `EROFS` 吞错；TASK 与 ADAPT 执行基底不相交（`G-ENV`）；[host_pi.ts](../../packages/cognitive-harness/src/kernel/host_pi.ts#L445) 硬编码 `"python"` | ❌ | **Linux 生产环境 `import harness_ctx` 与工具库全军覆没**；写/验能力摩擦极大 |
| **1.6 纯函数/计算复用缓存**（§1, 工程基建） | 同计算跨入口复用、减少重复执行 | TS [computation_reuse.ts](../../packages/cognitive-harness/src/kernel/computation_reuse.ts#L112) 查顶层 `reuse_key`，Python [harness_ctx.py](../../packages/cognitive-harness/src/harness_ctx.py#L1738) 存在 `meta` 内；Frontier 提交边界未接入也不短路 | ❌ | TS/Py 跨端缓存命中率为 0；无法真正跳过重复评测 |
| **1.7 尝试前/结算后执行挂钩（L5 Workflow）**（§3.1） | 可靠执行 `solveStep` / `beforeSubmit` / `afterSettle` | [workflow_runtime.ts](../../packages/cognitive-harness/src/kernel/workflow_runtime.ts) 存在 op 预算绕过、`contradiction` 压死 `no_progress`、QuickJS 微任务中断挂起 120s、回传截断 300 字（`E-2`） | 🟡 | L5 工作流易超时或算完结论传不回给 TASK |

### 贡献 2：自进化策略算法（VoC 外环 + MWLE 内环 + 试炼与归因）

| 规格项（论文位置） | 论文声明的规格 | 当前代码现状（`650fec7`） | 一致度 | 核心 Gap 与实验影响 |
| --- | --- | --- | :---: | --- |
| **2.1 在线硬预算准入与停止**（§2.2, Alg 1 L3/L9） | $B_t \le 0$ 停止；仅 $B_t^+ \ge \hat{c}_t^{\mathrm{meta}} + c_{\mathrm{reserve}}$ 准入审阅，报告超支 | `host_pi.ts` 无 token 预算硬停止与准入预留检查；[control_plane.ts](../../packages/cognitive-harness/src/kernel/control_plane.ts) `halt` 决策被宿主忽略 | ❌ | 无法严格执行“共享端到端 Token 预算”实验协议 |
| **2.2 互斥四分项 Token 账本**（§2.2 式 3） | $C_{\mathrm{total}}^{\mathrm{provider}} = C_{\mathrm{exec}} + C_{\mathrm{ctx}} + C_{\mathrm{waste}} + C_{\mathrm{meta}}$ 严格互斥 | [evolution_economics.ts](../../packages/cognitive-harness/src/kernel/evolution_economics.ts#L266) `ctx_tax_tokens` 为估测子归因、未从 `exec_tokens` 扣除，四项加和 $> C_{\mathrm{total}}$；`waste_tokens` 几乎无写入 | ❌ | 成本分解表加总不平，无法精确算净节省 $D(T)$ |
| **2.3 外环 VoC 公式（有分 + 盲反馈双分支）**（§3.2 式 4） | 有分：$L_t^{\mathrm{eff}}(\hat{q}_t+\lambda_t\hat{d}_t)-\lambda_t\hat{c}_t^{\mathrm{meta}}$；盲反馈：$L_t^{\mathrm{eff}}\hat{d}_t-\hat{c}_t^{\mathrm{meta}}$；解耦 `gate_mode`/`pricing_mode` | [evolution_economics.ts](../../packages/cognitive-harness/src/kernel/evolution_economics.ts#L372-L455) **完全没有 $\hat{d}_t$（Token 节省估计）与 `blind` 分支**；未显式解耦 `gate_mode`/`pricing_mode`；`estCtxAddChars` 恒传 0 | ❌ | H1 视野回本与盲反馈成本近似规则在代码中**尚未实现** |
| **2.4 先验收缩历史集 $\mathcal{D}_t$ 与 $\bar{c}_{\mathrm{ref}}$**（§3.2 式 5, 表 4） | $\mathcal{D}_t$ 纳入**全部已结束审阅**（含 `no_change`/失败）；$\bar{c}_{\mathrm{ref}}$ 为滚动基准 | [evolution_economics.ts](../../packages/cognitive-harness/src/kernel/evolution_economics.ts#L297) `ref_unit_tokens` 2 单元后永久冻结；[#L340](../../packages/cognitive-harness/src/kernel/evolution_economics.ts#L340) 把**每个普通单元**的 `scoreRelDelta` 塞进 `gain_obs_mean` | ❌ | 平台期普通单元把 $g_{\text{step}}$ 压向 0，导致 **Payback Gate 死亡螺旋锁死 ADAPT** |
| **2.5 上下文闲置驱逐**（§3.2, Alg 1 L6） | 连续 $\nu_i \ge K_{\mathrm{idle}}(\lambda_t)$ 零调用驱逐至索引，调用自动恢复 | [evolution_economics.ts](../../packages/cognitive-harness/src/kernel/evolution_economics.ts#L173) 阈值公式一致，但修订新版不重置 `demoted`，且 `prompt` 被 [host_pi.ts](../../packages/cognitive-harness/src/kernel/host_pi.ts#L6354) 排除在索引外（无法调用恢复） | ❌ | 开启 $\lambda>0$ 后 `prompt` 必遭**永久死锁** |
| **2.6 MWLE 四值奖励与最低使用资格**（§3.3 Alg 2, 表 5） | `+1` 须满足 $\xi_t=+$ **且**载体最低有效使用资格；未用但涨分给 `0`（`inconclusive_unused`）；$r=0$ 跳过归一化；多窗按边界序结算、同层取均值 | [evolution_policy.ts](../../packages/cognitive-harness/src/kernel/evolution_policy.ts#L378) `window_improved` **不检使用资格**（第 4 组 `idle_tool` 0 调用拿 `+1`）且排在 `window_noisy` 前；单槽 `pending` 被新审阅覆写；仅 `r=0` 跳过归一化一致 | ❌ | 严重违背表 5 核心卖点，误奖未用组件污染层级权重 |
| **2.7 判据试炼与权威回执**（§3.1, §3.3） | 判据驱动晋升/回滚，支持噪声与无分体制 | [trial_controller.ts](../../packages/cognitive-harness/src/kernel/trial_controller.ts#L206) `threshold` 双重语义致合法谓词永假、缺 `inconclusive`、`window_end` 取 `max`、忽略 `noisy`、`min` 方向反转；无提交/异常回执变权威失败；4 槽踩踏 | ❌ | **对遵守规则的 Agent 施加净惩罚**，好组件被错误回滚封禁 |
| **2.8 有界审阅成本控制**（§2.2, §3.2） | 元审阅开销可控并可快速回本 | `command` 路径 [evolution_session.ts](../../packages/cognitive-harness/src/evolution_session.ts#L94) 无折叠致 **4.8× 二次方放大（`G-FOLD`）**；`native_turn` 超 `adapt_rounds` 预算且漏记 `review` 事件 | ❌ | 单次审阅 token 过高，难以在有限视野 $L_t^{\mathrm{eff}}$ 内回本 |

### 贡献 3：长程任务协同与 Session 内认知一致性

| 规格项（论文位置） | 论文声明的规格 | 当前代码现状（`650fec7`） | 一致度 | 核心 Gap 与实验影响 |
| --- | --- | --- | :---: | --- |
| **3.1 独立持久状态 $S_t=(G_t,O_t,K_t,Q_t,V_t,B_t)$**（§3.4） | 生命周期独立于组件版本，含目标/观测/反证/未解问题/活跃版本/预算 $B_t$ | 实际分散在 5 套无同步账本中；TASK 侧完全看不到预算 $B_t$（Token 盲视）；`native_turn` 缺 `review_finding` 无法写 $Q_t$ | 🟡 | 状态碎片化，决策者不知道剩余 Token 预算 |
| **3.2 不变式 1：证据保留**（§3.4） | 修订仅改 $V_t$，不删旧 $O_t/K_t$；反证与已验证约束高保真保留 | `FactLedger` FIFO 淘汰可驱逐反例；Frontier `stateCap=600` 下 [world_state.ts](../../packages/cognitive-harness/src/kernel/world_state.ts#L300) 硬截砍光全部 `SupportedLaws`/`Refuted`/`Checks`；[host_pi.ts](../../packages/cognitive-harness/src/kernel/host_pi.ts#L6281) `isVerifiedMemory()` 把未验证/报错记忆当已验证注入 | ❌ | 压垮 H3 的最直接缺陷：反证丢失 + 幻觉前提常驻注入 |
| **3.3 不变式 2：提案结算**（§3.4） | 激活提案均落入 `evaluated/expired/superseded` | [host_pi.ts](../../packages/cognitive-harness/src/kernel/host_pi.ts#L2468-L3137) 完整跑通（第 6 组已复现） | ✅ | 当前最扎实的实现之一，可直接作为论文正面机制证据 |
| **3.4 不变式 3：版本一致执行**（§3.4） | 每次调用绑定当轮有效 `(kind,name,version)` | 退役工具残留工具表；`live().at(-1)` 跑旧编排；策略切禁不清 `.harness_tools`；`latestRoleOutputs.clear()`（[#L4864](../../packages/cognitive-harness/src/kernel/host_pi.ts#L4864)）跨单元清空 `checker`/`digest` 输出 | ❌ | 失效版本误用率非零；观察器成果送不到下轮 TASK |
| **3.5 超限四级优先级上下文重建**（§3.4） | 优先级：`目标/约束/预算 → 最佳解与反证 → 未解问题与 V_t → 历史摘要`（全量按需取回） | Frontier 显式关闭原生压缩（`compaction.enabled=false`）；`host_pi.ts` **无全局 Prompt 总预算与四级重建器**；`context_compiler`/`semantic_compaction` 仅在 `host_serve.ts` 悬空 | ❌ | 长程任务上下文失控或关键反证最先被裁 |

### 实验、消融与统计协议（§5 & Appendix A）

| 规格项（论文位置） | 论文声明的规格 | 当前代码现状（`650fec7`） | 一致度 | 核心 Gap 与实验影响 |
| --- | --- | --- | :---: | --- |
| **4.1 消融矩阵全臂对齐**（§5.2 表 2） | `S0`、`Frozen-Full-Init`、`Flat`、`P1`、`P2a`、`P2`、`P2+Esc`、`Full(VoC+MWLE)` + 9 个时机对照臂 | [step1_evolution_policy.json](../../config/ablations/step1_evolution_policy.json) 仅含 `S0/P0/P1/P2a/P2/P2g`；缺 `Frozen-Full-Init`、`Flat`、`VoC-0`/`VoC-Fixed`/`Prior-only`/`Horizon-agnostic` 与 `Full(VoC+MWLE)`；直跑与矩阵 B1、CL-Bench 开关混杂 | 🟡 | 尚无法一键跑齐表 2 与 H1 时机对照 |
| **4.2 机制干预套件**（§5.3 图 3, 表 6） | 定进度/定预算双反事实分叉、单点预算干预、权重打乱 4 臂、组件采用 4 叉、7 项连续性指标 | 仓库中**尚无**冻结前缀分叉器、权重替换脚本、组件采用 4 叉驱动与 7 项连续性自动评测器 | ❌ | 图 3 与表 6（H1/H2/H3 因果实证核心）缺少脚本底座 |
| **4.3 统计汇总与指标完整性**（Appendix A） | `valid_rate`/AUC/达标成本/配对种子/跨任务 Bootstrap + Holm 校正 | [eval_state.py](../../integrations/frontier_engineering/eval_state.py) 未写出 `valid_rate`（汇总恒 `null`）；`seed` 未传给模型采样；缺跨臂统计比较器脚本 | ❌ | 无法直接输出论文所需的带置信区间/显著性结果表 |

---

## 三、完整解决方案设计（基于现有骨架，精准服务三大贡献与实跑提效）

设计原则：**不推翻重来，完全复用 `packages/cognitive-harness/` 现有骨架；先把“阻碍 Agent 造能力、用能力、拿对反馈”的阻力清零，再把论文公式与不变式严格落到代码上。**

### 方案一（对应贡献 1）：CodeAct 驱动的通用自进化微内核收口

目标：**让 Agent 在 TASK 中低摩擦把有效代码结晶为持久化、版本一致、沙箱可用的能力，并自动复用到后续尝试。**

1. **统一 L1–L5 分类契约（论文 ↔ 代码零分歧）**
   - 保持 [capability_model.ts](../../packages/cognitive-harness/src/capability_model.ts) 的五层定义（L1 工具计算、L2 状态记忆、L3 流程规则、L4 实验方法、L5 编排挂钩），同步更新 `main-zh.tex` 表 1 与 `architecture-zh.tex`。
2. **打通 CodeAct 生产执行与低摩擦结晶管线**
   - **修复 Linux `bwrap` `.harness_tools` 死穴**：在 [pi_launcher.py](../../integrations/frontier_engineering/pi_launcher.py#L788) 中，将 `workspace/.harness_tools` 改为 `--bind`（或仅由宿主机同步后挂只读并关闭容器内写入）；[host_pi.ts](../../packages/cognitive-harness/src/kernel/host_pi.ts#L817) 遇 `EROFS` 写入明确遥测事件，绝不静默吞错。
   - **修复跨语言计算复用（`computation_reuse` ↔ `harness_ctx`）**：统一顶层 JSON Schema（`reuse_key`, `value`, `updated_epoch`, `ttl_s`, `meta`），TS [computation_reuse.ts](../../packages/cognitive-harness/src/kernel/computation_reuse.ts#L112) 增加 TTL 校验；在 Frontier `prepareSubmission` 填充 `executionIdentity` 与环境版本，命中时允许短路返回缓存并标明 `cache_hit: true`（显式重测豁免），真正把“重复计算省 Token”兑现为 $C_{\mathrm{exec}}$ 下降。
   - **解除 `G-ENV` 执行基底割裂（提升动态能力产出率）**：将受限只读（带目标文件回滚）的 `python_probe` 开放给 TASK，或让 TASK 在 `codemode`/shell 跑通任意 Python 模块后，支持 `reflect_component(source_path=..., role="library"|"tool")` **零改写提升**（对普通 CLI/多函数脚本自动默认 `role="library"` 供 `.harness_tools` 导入，不再强迫 Agent 写代码前先背契约分类），并将 `component_source_promoted` 埋点移到 `publish` 校验通过之后。
   - **收口 Python 启动与安全边界**：[host_pi.ts](../../packages/cognitive-harness/src/kernel/host_pi.ts#L445) 仅在 `kernelEnabled()` 时懒加载 `PythonKernel` 且按 `workspacePolicy.pythonCommand → python3 → python` 解析；`guardRead` 补齐 `realpath` 防符号链接逃逸；`workspace_tool_ast.py` 补齐全部 7 种 `TOOL_ROLES`。
3. **建立组件生命周期单一事实源（SSOT）与微内核加固**
   - **彻底解耦“可调用性”与“试炼开窗”（根治 G-P6 与 C3）**：
     - 取消 [host_pi.ts](../../packages/cognitive-harness/src/kernel/host_pi.ts#L5959) 在 `reflect_component` 内同步调用 `system.activate()`；
     - 自动组件（`preflight`/`invariant`/`sensor`/`digest`/`orchestration`/`when`-skill）严格在**单元边界 $t+1$** 由 `close()` 激活生效；
     - 非自动工具在发布单元内通过 `live()` 立即显式可调，调用落入独立计数器 `trial_invocations`（单单元上限可配，不污染从 $t+1$ 起算的 trial 窗口）。
   - **单一投影驱动视图与工具表**：`diffChangedComponents` 遍历含退役项的全量 head 快照以正确输出 `retired: true`；`syncActiveTools()` 与 `syncExportTools()` 均从同一 `live()` 投影派生，退役或策略禁用后立即从 Pi 活动工具表与 `.harness_tools/` 移除。
   - **显式编排所有权**：用单调 `activated_seq`（最新生效者优先）替换 `live().at(-1)` 的 Map 插入序，并统一 `host_pi` 与 `host_serve` 口径；`revise`/`redefine` 默认继承旧版本未传的 `when`/`verify`/`summary`/`scope`/`layer`/`success_predicate`；正文提取的 `When:` 强制走 `validateWhenExpr()`。
   - **底座可靠性收口**：`vN.json` 全改 tmp+rename 原子写、`refinements.jsonl` 移入 staging 目录、`EventLog` 增加只读视图消除 $O(N^2)$ 深拷贝；修复 `workflow_runtime` 预占位 op 计数、`evolveOn` 含 `contradiction`、QuickJS 微任务异常 reject；为 `workflow.solveStep` 增加受预算的显式 `deliver(text)` 回传通道（破除 300 字硬截断 `E-2`）。

---

### 方案二（对应贡献 2）：预算感知自进化策略与高信度信用分配算法

目标：**严格兑现论文 Alg. 1（VoC）、Alg. 2（MWLE）与三值试炼，使 Agent 在 session 内只在“划得来”时以极低审阅成本进化，且每一分信用奖励都建立在因果采用之上。**

1. **建立六维正交回执契约 + 机械三值试炼状态机（止血误回滚）**
   - **回执六维正交**（在 `pi_algorithm.py` → `pi_extension.ts` → `unit_settlement.ts` 贯通）：`{ submitted, evaluated, valid, infra_error, duplicate, noisy }` + 显式 `score_direction ∈ {"max", "min"}`。
     - 当轮无提交（`submitted=false`）、基础设施错（`infra_error=true`）、重复提交（`duplicate=true`）**绝不标为权威内容失败**，不扣减 trial 窗口、不触发回滚；
     - `pi_algorithm.py` 顶层透传 `evaluation_source` 与 `noise`；`task_signals.ts` / `trial_controller.ts` / `kernel_runtime.ts` / `workflow_trial.ts` 统一按 `score_direction` 比较，并按 `scopeKey` 独立求 `best`。
   - **成功谓词 DSL 重构与机械 `inconclusive`**：
     - 拆开 `target`（绝对线）、`anchor`（基线 `baseline`/`best`）、`min_delta`（最小改善量）三个独立字段，彻底消除 `threshold` 双重语义；
     - `window_end` 改取窗口末次有效观测（另提供 `window_best` 显式语义）；
     - 窗口到期时严格产出三值：**`promoted`**（观测充足且达标）、**`inconclusive`**（缺权威观测 / 全噪声 / 无分体制 / 未采用，保留或转人工观察、**不封禁 hash**）、**`rolled_back`**（权威观测充足且明确退化/违约）。
   - **独立 Trial 槽**：改为按 `componentId@version` 独立追踪窗口（替代 4 槽互斥踩踏），允许同一次审视发布多个组件各自完成验证。

2. **按论文式 (3)–(5) 与算法 1 真正实现外环 VoC 经济学**
   - **严格互斥四分项账本**：在 `evolution_economics.ts` 与 `host_pi.ts` 中，每个真实计费请求按论文优先级归入唯一一桶：
     1. 审阅/探针/审阅委派 → $C_{\mathrm{meta}}$；
     2. TASK 每次请求中内联组件与状态段按真实比例分摊（或估算并从 `exec` 扣减）→ $C_{\mathrm{ctx}}$；
     3. 中止调用、重复拦截、报错重试轮次 → $C_{\mathrm{waste}}$；
     4. 剩余基础执行 → $C_{\mathrm{exec}}$；严格保证 $C_{\mathrm{exec}} + C_{\mathrm{ctx}} + C_{\mathrm{waste}} + C_{\mathrm{meta}} = C_{\mathrm{total}}^{\mathrm{provider}}$。
   - **硬预算准入与 `ControlPlane` 接线**：在每轮基础执行后更新 $B_t^+ = B_t - c_t^b$；$B_t \le 0$ 硬停止；仅当 $B_t^+ \ge \hat{c}_t^{\mathrm{meta}} + c_{\mathrm{reserve}}$ 允许进入 ADAPT，显式记录超支率。
   - **双分支 VoC 与纯净的审阅历史集 $\mathcal{D}_t$**：
     - 显式解耦配置项 `gate_mode ∈ {"Always", "VoC"}` 与 `pricing_mode ∈ {"fixed", "adaptive"}`；
     - **彻底修正 $\mathcal{D}_t$**：从 `settleUnit()` 移除普通单元写入 `gain_obs_mean` 的逻辑；改为**仅在每次审阅（含 `evolved`、`no_change`、失败/超时）的观察窗口关闭时**写入一条二元组 $(\delta_q, \delta_d)$ 到 $\mathcal{D}_t$（质量边际增益 $\delta_q$ + 相对基线的归一化 Token 节省 $\delta_d$）；
     - 滚动更新基线单元成本 $\bar{c}_{\mathrm{ref}}$（如近 6 单元 EMA，不再 2 单元冻结）；
     - 严格实现论文式 (4)：有分体制用 $\widehat{V}_t = L_t^{\mathrm{eff}}(\hat{q}_t + \lambda_t \hat{d}_t) - \lambda_t \hat{c}_t^{\mathrm{meta}}$，盲反馈体制（CL-Bench）用 $\widehat{V}_t = L_t^{\mathrm{eff}}\hat{d}_t - \hat{c}_t^{\mathrm{meta}}$（并在有效时叠加 `estCtxAddChars` 预期新增常驻税）。
   - **修正上下文驱逐规则**：仅对具备显式召回入口（`read_component` / 工具索引）的组件做闲置驱逐，**禁止对无召回索引的 `prompt` 静默驱逐**，且组件发布新版本时清零 `unused_streak` 与 `demoted`。

3. **按论文算法 2 与表 5 真正实现内环 MWLE 与五层归因阶梯（`G-ATTR`）**
   - **统一单一归因真值源**：以细粒度五层消费阶梯统一替换 `stats.json`/dossier/`unit_outcome` 三套口径：
     `exposed (曝光) → invoked/read (调用/读取) → delivered (观察正文实际进入下轮模型输入) → intervened (实际阻断或改变提交) → effective (任务改善/降本)`。
   - **修正 `checker` 与 `reported_ok=false`**：`checker` 返回 `{done: true}` 记为 `observed` 而非 `intervened`（仅当 `preflight`/`invariant` 真实阻断提交时记 `intervened`）；工具返回 `reported_ok=false` 单独标注，供判据区分“调用成功”与“产出有效结论”。
   - **严格对齐表 5 奖励优先级与多窗口队列**：
     - 将 [evolution_policy.ts](../../packages/cognitive-harness/src/kernel/evolution_policy.ts) 的单槽 `pending` 改为**多窗口数组**（按关闭边界序结算、同层相反信号取均值、运行终止时未闭窗以 `0` 结算）；
     - 严格执行优先级：**1) 回滚/报错上升 (`-1`) → 2) 噪声评估 (`0`) → 3) $\xi_t=+$ 且满足载体最低有效使用资格 (`+1`, `confirmed_win`) → 4) $\xi_t=?$ 且合格使用并报错降或 Token $\le 0.9\times$ (`+1`, `confirmed_win_efficiency`) → 5) $\xi_t=+$ 但未使用/未暴露 (`0`, `inconclusive_unused`) → 6) 仅暴露或节省 $<10\%$ (`0`) → 7) 可比无改善或零使用零暴露 (`-0.5`)**。

4. **把单次 ADAPT 成本打下来（决定实验能否跑出正净节省 $D(T)>0$）**
   - **统一单通道高效 ADAPT**：将 `command` 路径（[evolution_session.ts](../../packages/cognitive-harness/src/evolution_session.ts)）接入 `foldIntraEpisodeToolResults`（立解 `G-FOLD` 4.8× 二次方放大）；在 `native_turn` 强制执行 `adapt_rounds` 硬上限（如常规 4 轮、轻审 2 轮）、补齐 `system.append(kind: "review")` 与 `review_finding` 工具；修复 Dossier `seq` 平局、删段顺序、`experiment_ledger` 趋势倒置与 `localOkOfficialFailedCount` 双倍计数。
   - **冷启动触发策略**：在 `Full (VoC + MWLE)` 主臂采用**事件信号（`invalid`/`tool_error`/`contradiction`/`no_progress`/`duplicate`）+ 温和周期探针（如 Frontier 每 4 单元、CL-Bench 每 8 单元）**，统一交由外环 VoC 决定是否准入，既避免 `pure_meta` 零触发空转，又防止周期盲烧 Token。

---

### 方案三（对应贡献 3）：长程任务协同与 Session 内认知一致性

目标：**机械强制论文 §3.4 的三条不变式与四级上下文重建，让“反证不丢、幻觉不进、观察必达、预算可见、成本协同”成为运行时硬保障。**

1. **机械落实三条不变式**
   - **不变式 1（证据保留 + 真实性门控）**：
     - [host_pi.ts](../../packages/cognitive-harness/src/kernel/host_pi.ts#L6281) `isVerifiedMemory()` 改为严格正面校验：`latestForItem?.status === "supported"`（缺失、报错、`unknown` 一律停留在 `unverified` 索引，绝不自动注入正文）；
     - `FactLedger` 淘汰改为**优先级保护淘汰**（`refuted` / `constraint` 永不因 FIFO 被普通记录挤出），并提高单条摘要下限；`EpisodeStore` 将 `outcome` 前置防截断；
     - `renderWorldState` 为 `Refuted` 与 `SupportedLaws` 分配**硬保底字符配额**，绝不允许 `Facts` 吃满 600 字符后把反证与定律一刀切光。
   - **不变式 2（提案结算 + 结构化交接）**：
     - 保持已跑通的 `proposals` 状态机（`proposed → accepted → evaluated/expired/superseded`）；
     - 将 `adaptHandoff` 从“单槽 240 字无过期文本”升级为**带 `valid_until_unit` / `target_hypothesis` / `changed_components`（含 `retired`）的结构化交接块**，过期自动退出常驻上下文，一次 `no_change` 审阅不再冲掉前一次有效变更交接；
     - 修复 [host_pi.ts](../../packages/cognitive-harness/src/kernel/host_pi.ts#L4864) `latestRoleOutputs.clear()`：改为按 `targetUnitId` 保留至**下一单元 `before_agent_start` 实际投递之后**再清空，确保 `checker`/`digest` 观察 100% 到达下一轮 TASK 并记入 `delivered` 遥测。
   - **不变式 3（版本一致执行）**：
     - 依托方案一的 SSOT 投影，确保每次模型请求、工具调用、Workflow 执行与 `.harness_tools` 导入全部锁定当前活跃 `(kind, name, version, hash)`，使表 6 的“失效版本误用率”机械归零；为 CL-Bench 明确合理的跨实例作用域迁移策略（避免每实例结束全员退回 `probation` 导致刚学到的规律立刻失活）。

2. **统一 TASK 全局 Prompt 预算、四级优先级重建与 Token 可见性**
   - 在 [host_pi.ts](../../packages/cognitive-harness/src/kernel/host_pi.ts#L6553) 建立 **TASK 常驻上下文全局总预算**（如 6,000–8,000 字符可配），并严格按论文 §3.4 四级优先级分配与裁剪（记录精确 `omitted_sections` 与按需取回引用，满足不可让渡底线 `G-P`）：
     1. **Tier 1（不可裁切底线）**：当前目标 $G_t$、已验证硬约束、**当前剩余 Token 预算 $B_t$ 与累计四分项成本（打破 TASK Token 盲视）**；
     2. **Tier 2（高优保底）**：当前最佳可比结果 $O_t$ 与**已证伪反例/失败方向 $K_t$**；
     3. **Tier 3（结构化协同）**：未解问题 $Q_t$、待决实验提案、活跃组件版本表 $V_t$、当轮观察器输出与结构化交接；
     4. **Tier 4（弹性裁剪）**：历史 episode 摘要、派生缓存与普通历史事实。
   - **补齐单元内长程压缩兜底**：在 `host_pi.ts` 接入有界上下文压缩（当单单元内消息估算超过 `compactThresholdRatio` 时，调用 [context_compiler.ts](../../packages/cognitive-harness/src/kernel/context_compiler.ts) 的 `compactPriorMessages` 并始终以 Tier 1–3 重建锚点，替代当前 Frontier 禁用压缩后的真空状态），直接支撑论文 §5.3 与表 6 的压缩/分叉连续性验证。

---

## 四、面向 ICML 实证胜出的四阶段落地路线

为了让 Agent 在真实 Task Session 中快速呈现出**“低成本进化 → 动态产出有用组件 → 持续复用提分/降 Token”**的效果，建议严格按 4 个阶段推进（每一阶段都设可证伪闸门，不通过不花钱跑大矩阵）：

| 阶段 | 核心目标 | 交付清单 | 退出闸门（无付费或极低成本验证） |
| :---: | --- | --- | --- |
| **Phase 1：可信度与生产雷清零** | 堵住所有“反激励 + 生产失效 + 假信用” P0 Bug | 论文表 1 对齐代码 L1–L5；修 `bwrap` `--ro-bind` 与 `"python"` 硬编码；修回执六维正交 + `trial_controller` 三值/末值/`min`；修 `isVerifiedMemory`、G-P6 早激活、`latestRoleOutputs.clear()`、`checker` 虚计干预；修 `G-FOLD`、`adapt_rounds` 硬限、退役工具残留、`component_source_promoted`、Dossier/趋势倒置 | 重跑全部 8 组本地 Pi 诊断，8 组负向反例**全部转正**；Linux `bwrap` 内 `import harness_ctx` 与导入 L1 工具 100% 通过；`tsc --noEmit` 与 `check:boundaries` 归零 |
| **Phase 2：论文核心算法 1:1 落盘** | 100% 对齐论文 Alg. 1–2、式 (3)–(6) 与三条不变式 | 落实互斥四分项账本 + 硬预算准入；落实纯净 $\mathcal{D}_t$ + 有分/盲反馈双分支 VoC + 滚动 $\bar{c}_{\mathrm{ref}}$；落实 MWLE 多窗口队列 + 表 5 使用资格；落实 TASK 四级优先级全局预算 + Token 可见性 + `host_pi` 单元内压缩；补齐 `computation_reuse` 跨语言对齐与 `G-ENV`（TASK 可用只读 `python_probe` + 免改写库提升） | 新增定向回归套件逐条锁定 Alg. 1、Alg. 2、表 5、三条不变式与 `blind` 分支；`step1` + `voC` 消融矩阵补齐表 2 全臂（含 `Frozen-Full-Init`、`Flat`、`VoC-Fixed`、`Prior-only`、`Horizon-agnostic`） |
| **Phase 3：机制评测与统计基建** | 补齐图 3 与表 6 所需的可复现评测脚本 | 补全 `eval_state.py` 的 `valid_rate` 落盘与 `seed` 透传；实现**冻结前缀分叉驱动**（定进度/定预算双反事实分叉、单点 $B_t^+$ 干预、MWLE 权重 4 臂打乱、组件采用 4 叉）；实现 7 项连续性指标计算器与跨任务分层 Bootstrap + Holm 统计脚本 | 在本地脚本模型上端到端跑通图 3(a)/(b) 与表 6 自动化出数流水线 |
| **Phase 4：真实模型试点 → 全矩阵实跑** | 验证实验目标：动态产生能力推动更好解决效果与正净节省 | **Wave 0 试点**：`JobShop/abz` + `SHA-256` + `blind_spectrum_monitoring`（单种子对比 `S0` vs `P1` vs `P2` vs `Full(VoC+MWLE)`），核查：(1) 组件真实被创建+复用；(2) $C_{\mathrm{meta}}$ 占比可控；(3) 相比 `S0` 在同 Token 预算下提分或达标省 Token。<br>**Wave 1 正式实验**：扩至多任务 × 3 种子 × 主模型（Qwen3.8-27B / DeepSeek-V4.1-Flash / GLM-5.3-Flash）+ 补跑 `DSH + Organon` 与图 3 分叉实验 | Wave 0 满足“有真实自主采用且非负收益/成本可控”再放行 Wave 1，最终一键生成论文主表、表 2、图 3 与表 6 |
