# 三层极简通用自进化架构与可演化元策略设计方案

- **日期：** 2026-12-28（Asia/Shanghai）
- **状态：** Phase 1–2 已实现并完成本地功能与局部接线验证（Phase 3–5 待实施；真实运行与净收益未验证）
- **分支：** `refactor_harness_boundaries`
- **基线提交：** `78a2048`（`tesla-pure-meta-v2`，构建于 `6a62e84` 与 `8cf3048` 之上；参考 [tesla-pure-meta-v1/v2 变更记录](./2026-12-28-pure-meta-enabling-substrate.md)）
- **宪法与流程对齐：** [自进化 Agent 设计宪法](../SELF_EVOLVING_AGENT_CONSTITUTION.md)（第五、五之一、六、六之一至六之四、八、九、十之一/之二）、[开发宪法与流程](../development-workflow.md) §0

> 本文记录经多轮架构审视后收敛的目标设计与分阶段演进路线。本文仅落盘设计方案，**未修改任何运行时代码、测试或配置文件，也未启动任何付费运行**。

---

## 一、问题诊断与根因分析

### 1.1 三种来源能力的混杂

以提交 `6a62e84` 为起点重新审视自进化机制职责边界，项目此前同时混入了三种来源不同的能力：

1. **开发者提供的通用自进化基础设施**（自身视图、反射发布、版本回滚、隔离执行、客观记录）；
2. **开发者根据历史实验经验预制的任务执行 Harness**（求解辅助工具、停滞切换、需求诊断、协作公文流、固定进化方向权重）；
3. **Agent 在实际任务中自主产生的 Harness**。

三者混合使系统难以回答根本研究问题：**究竟是 Agent 学会了构建更好的自己，还是开发者为 Agent 构建了一个越来越好的 Harness？**

### 1.2 越界补丁产生的结构性根因

1. **离环“裂脑式进化”拉大了任务与自进化的协同 Gap**：过去将能力产生主要寄托于场外 ADAPT 看压缩 Dossier 事后复盘，缺乏一线执行上下文与精确数据形态；产出的组件回到 TASK 后又常因调用摩擦高、接口错位而被忽略。开发者为弥合该断层被迫不断叠加补丁（自动诊断需求、Proposal / Decision Brief / Orient 公文流、MWLE 与升级门控、预设搜索切换）。
2. **静态 L1–L5 MWLE 的算法定位错位**：将乘性权重套在开发者预设的静态 5 层（L1–L5）上，既与上下文高度非平稳的任务需求错配，又在无调用归因漏洞下把噪声写回权重，且在开启 `enforceEscalationGuard` 时直接拦截合法低层反射修改，违背宪法第五、六之二与第九条。
3. **“声称已开放/可执行、实际断链或半模拟”削弱了真实自修改能力**：在讨论自主进化不足之前，必须先修通已经暴露却未真正改变后续运行的控制与编排链路。

### 1.3 基于 `78a2048` 复核确认的真实问题清单

提交 `8cf3048` 与 `78a2048` 已默认关闭 `plateau_switch_after`（`2 -> 0`）与 `emit_derived_ledger_views`（不再默认向 `state.json` 写入 `task_demands`、`pareto_anchors`、`radar_frontier` 等派生视图），并开放了 `isolated_workdir`、`metrics:<key>`/`breakdown:<key>` 客观路径谓词、`FRONTIER_EVAL_PYTHON` 与 `factPriorityOrder` 控制键定义。以下为源码复核确认的剩余核心断点：

| 断点 | 当前源码事实（`78a2048`） | 影响 |
|---|---|---|
| **核内 MWLE 默认启用与无调用归因** | [`host_pi.ts`](../../packages/cognitive-harness/src/kernel/host_pi.ts#L452) 默认在 `evolutionEnabled` 下开启 `evolutionPolicyMode = "mwle"`；[`evolution_policy.ts`](../../packages/cognitive-harness/src/kernel/evolution_policy.ts#L380-L407) 只要 `window_improved` 即记 `+1` (`confirmed_win`)、未调用且无改善即记 `-0.5` (`stale_or_dangling`)；[`host_pi.ts`](../../packages/cognitive-harness/src/kernel/host_pi.ts#L5500) 在 `enforceEscalationGuard` 下拒绝 L1–L3 合法修改 | 宿主越权决策进化方向与收益规则，污染权重并限制 Agent 自由修改 |
| **`factPriorityOrder` 控制键未接通渲染链路** | [`control_plane.ts`](../../packages/cognitive-harness/src/kernel/control_plane.ts#L97-L103) 与 [`pi_extension.ts`](../../integrations/frontier_engineering/pi_extension.ts#L258) 已声明 `factPriorityOrder` 为 `wiredControlKeys`，但 Frontier Pi 请求装配链路尚未将其传入 `FactLedger.render()` | 声明可反射控制键，修改后却无法实际改变后续请求（违反宪法第八条） |
| **`solveStep` 编排半模拟与 `ctx.evolve()` 假成功** | [`host_pi.ts`](../../packages/cognitive-harness/src/kernel/host_pi.ts#L4225-L4299) 中 `ctx.step()` 仅收集指令并返回 `{ ok: true, value: { staged: true } }`，`ctx.submit()` 仅返回 `deferred_to_native_submission: true`，`ctx.evolve()` 返回 `{ scheduled: true }` 却在结算时硬编码 `evolve_request_consumed: false` 并记 `workflow_evolve_unconsumed`（[`host_pi.ts`](../../packages/cognitive-harness/src/kernel/host_pi.ts#L4532-L4547)）；仅 `afterSettle` 真正接管 `due`（[`host_pi.ts`](../../packages/cognitive-harness/src/kernel/host_pi.ts#L4994)） | 多阶段编排模板（[`workflow_runtime.ts`](../../packages/cognitive-harness/src/kernel/workflow_runtime.ts#L92-L145)）拿不到真实产物；Agent 主动进化请求被静默丢弃 |
| **`recordBoundUse()` 干预口径失真** | [`host_pi.ts`](../../packages/cognitive-harness/src/kernel/host_pi.ts#L1665-L1674) 将非自动的成功工具调用默认标为 `action_producing: true` | 混淆“实际调用”与“改变后续决策/控制流的干预” |
| **历史回放含宿主硬否决** | [`dry_run_verifier.ts`](../../packages/cognitive-harness/src/kernel/dry_run_verifier.ts#L145-L190) 已实现历史正负样本回放，但对 `missed_failure`（未命中历史失败）直接返回 `ok: false` 拒绝发布 | 误拒用于预防未来未见新错误的合法校验器 |
| **Adapter 残余默认搜索策略** | [`pi_algorithm.py`](../../integrations/frontier_engineering/pi_algorithm.py#L70) 默认仍保留 `max_keep_draft_without_improvement: 3`；[`pi_algorithm.py`](../../integrations/frontier_engineering/pi_algorithm.py#L1619-L1700) 中 `_derive_task_demands()` 代码仍在 | 宿主仍残留介入父解/草稿选择的求解策略 |
| **能力层级与执行载体紧耦合** | [`capability_model.ts`](../../packages/cognitive-harness/src/capability_model.ts) 将 `L1–L5` 与 `tool`/`memory`/`skill`/`prompt`/`subagent`/`orchestration` 默认映射并参与运行时约束 | 外部分析框架侵入运行时决策 |
| **演化经济学模块定位** | [`evolution_economics.ts`](../../packages/cognitive-harness/src/kernel/evolution_economics.ts#L356-L439) 含客观成本记账与 VoC 跳过/自动降级逻辑（常规配置 `token_lambda=0` 未全开） | 客观计量应保留在底座，预期收益门控与降级应外置为第三层可选策略 |

> 说明：已有真实运行（如 Frontier R4 `glm-5.3-flash`）表明 TASK 阶段已具备部分直接调用 `reflect_component` 修改工具与记忆的能力，且 R4 中所谓 `interventions=0` 的窗口实际存在自动 checker 执行记录，问题在于计量口径混淆与协同效率不足，而非完全零任务内自改能力。

---

## 二、总体目标：三层极简通用自进化架构

将系统严格收敛为职责正交的三层，并把所有开发者预设的人工先验与显式元策略外置到第三层：

```mermaid
flowchart TB
    subgraph L1["第一层 · 可信微内核（稳定底座 · 任务无关）"]
        K1["模型协议、CodeAct / codemode、沙箱与对齐解释器"]
        K2["权限边界、父子总预算熔断、防篡改与隔离工作区"]
        K3["事件日志、版本原子发布、热替换与回滚"]
    end

    subgraph L2["第二层 · 通用自进化底座（无语义裁决 · 提供因果条件）"]
        M1["自身视图 Self-View（实时结构 / 关系 / 版本 / 权限）"]
        M2["直接反射与可组合运行关系绑定"]
        M3["客观执行证据漏斗（Exposure / Invocation / Intervention）"]
        M4["通用实验服务（历史轨迹回放、隔离原型子工作区、机械谓词求值）"]
        M5["双路径上下文隔离机制（任务内沉淀 + 隔离全局审视子上下文）"]
    end

    subgraph L3["第三层 · 运行时 Harness（Agent 自主构建 + 可插拔初始包）"]
        H1["工具、观测提取、预检 / 验证机制"]
        H2["记忆、状态表示与上下文装配策略"]
        H3["工作流、子 Agent 协作与交叉检验管线"]
        H4["显式自进化元策略 Pi_meta（触发、整编、上下文税调度，可被 Agent 修订）"]
    end

    SP["可选 Starter Pack（人工求解工具 / method_loop / 协作公文流）"] -.->|"显式开关挂载（Arm C / D）"| L3
    ENV["真实任务环境"]

    L1 --> L2 --> L3
    L3 -->|"执行任务"| ENV
    ENV -->|"客观回执与成本"| M3
    M3 --> M1
    M1 --> L3
    H4 -->|"通过 M2 反射修改自身"| L3
    M4 -->|"客观回放与试验结果"| H4
```

### 各层核心契约

- **第一层（可信微内核）**：保护组件身份与版本、发布/激活边界、恢复能力、事件可追溯性、执行权限、父子总预算约束以及适配器与核心的边界。不感知任何任务语义或进化策略。
- **第二层（通用自进化底座）**：只提供“认识自己、修改自己、真实生效、低成本实验、记录后果”的客观条件；**绝不**替 Agent 判断“是否存在能力缺口、该改哪一层、组件是否值得保留、历史未命中是否禁止发布”。
- **第三层（运行时 Harness）**：所有任务认知结构、求解策略、高阶编排流程、载体选择习惯以及显式自进化元策略 $\Pi_{\text{meta}}$ 都位于本层，对 Agent 完全可读、可修订、可淘汰、可替换。
- **可选 Starter Pack**：将 [`method_skill.ts`](../../packages/cognitive-harness/src/kernel/method_skill.ts)（`method_loop`）、Proposal / Decision Brief / Orient 协作流程以及 [`harness_ctx.py`](../../packages/cognitive-harness/src/harness_ctx.py) 中的派生求解分析器打包为可一键开关的初始资产，供 **Arm C / Arm D** 使用，不再暗中绑死于纯净底座（**Arm B**）。

---

## 三、高阶流程进化与六类 Harness 载体设计

### 3.1 完整保留并真正跑通高阶策略与编排进化（原 L4/L5）

取消静态 `L1–L5` 运行时权重与强制升级门控，**不是**取消策略层、方法论与 `orchestration` 编排层的进化。相反，新架构要把旧版停留在前置准备脚本层面的半模拟编排，升级为**真正拿到候选产物与回执的可执行多阶段管线**：

- **三个真实运行切面**：
  1. **`before_unit`**：单元开始前决定上下文装配、父候选/分支选择、前置调研或探针；
  2. **`before_submit` / `pre_action`（核心升级点）**：在 Agent 实际提交候选或执行关键动作时拦截，**拿到真实生成的候选产物**，编排脚本可串联**确定性 Python 校验 `tool` + 独立盲审 `subagent`（`consult(readonly_verify=true)`）**，任一环节产出反证即结构化退回主循环定点修复——形成真实可运行的交叉检验生产流水线；
  3. **`after_receipt`**：收到真实环境回执后更新信念校验、评估 Agent 声明的 `success_predicate`，并可真实触发隔离全局审视。
- **隔离多角色原型协作**：复用 `8cf3048` 已落地的 `consult(isolated_workdir=true, seed_files=[...])`，支持编排脚本派生带隔离可写工作区的探索角色与只读盲审角色，完成本地交叉验证后再提交主环境。

### 3.2 六类物理载体与可组合运行关系

新版本中，Agent 进化出的能力仍落脚于语义清晰的 6 类载体，但**不再与静态 L1–L5 绑定，也不把运行关系固化为互斥单选标签**。同一个组件可同时组合多种运行关系（可调用接口、事件钩子、上下文装配、控制流编排、状态/信念校验）：

| 载体（Carrier） | 客观物理语义 | 可组合绑定的运行关系 |
|---|---|---|
| `tool` | 确定性可执行代码（Python 函数 / `.harness_tools/<name>.py` 库） | 主动调用或 `codemode` 导入；自动绑定 `pre_action`、`post_receipt`、`checker` |
| `memory` | 持久化事实、不变量、反证与约束 | 可绑定 `check:tool:<name>` 自动证伪；经 `context_policy` 注入或按需检索 |
| `skill` | 过程化方法、诊断步骤与局部方法论 | 按条件或按需读入，不强占每轮常驻上下文 |
| `prompt` | 简短全局行为偏好与视角约束 | 常驻注入系统或轮次提示（显式计入每轮上下文税 $\tau$） |
| `subagent` | 独立上下文角色（只读盲审或隔离可写工作区） | 主动 `consult`；或由 `orchestration` 在 `before_unit` / `pre_action` 自动串联 |
| `orchestration` | 可执行编排管线、声明式控制与第三层元策略 $\Pi_{\text{meta}}$ | 接管真实控制流、交叉检验管线、上下文装配策略与隔离审视触发 |

### 3.3 载体沉淀边界（三级原则）

1. **宿主红线（L1/L2 不做硬编码分流）**：开发者不写死“某类问题必须沉淀为 `tool` 还是 `skill`”的审批规则。如何选择载体由运行中的 Agent 决定。
2. **客观契约引导（L2 透明暴露物理属性与成本）**：Self-View 与反射接口只呈现各载体的客观运行机制与成本差异，让模型自然权衡：
   - 可精确计算 / 确定性判定 / 高频重复计算 → `tool`（零推理 token、可自动挂载）；
   - 可被后续观测证伪的事实、规律或排除项 → `memory`（可挂 `checker`、跨压缩留存）；
   - 需灵活推理的多步操作规程 / 局部方法论 → `skill`（按需加载、上下文税低）；
   - 极简高频的全局约束 → `prompt`（常驻有持续上下文税）；
   - 需独立去确认偏见（交叉盲审）、隔离长探索噪音或隔离写盘原型 → `subagent`（上下文隔离但有独立调用成本）；
   - 必须由运行时可靠串联、不能依赖模型“每轮记得去做”的多阶段流程或装配策略 → `orchestration`。
3. **可选先验（仅在出现真实断点时放入 L3）**：若 Phase 3 实跑中观察到模型长期将所有逻辑塞入冗长 `prompt`/`skill` 而忽视下沉为 `tool` 或 `orchestration`，可在第三层 Starter Pack / $\Pi_{\text{meta}}$ 中提供可检视、可修改的“载体沉淀方法 Skill”，并通过配对对照检验其净收益。

---

## 四、双路径同根反思（替代旧 ADAPT 的隔离与全局视野）

旧版拆分 ADAPT 的两项真实工程价值必须保留：**（1）双向防上下文污染**；**（2）跨多轮完整 trajectory 的全局视野**。旧版真正的问题在于将隔离审视当成能力生成的唯一主通道，并叠加上了昂贵的 Proposal / Decision Brief / Orient 传话协议与预诊断 Dossier。

新方案采用**双路径同根反思**（复用并净化 [`host_pi.ts`](../../packages/cognitive-harness/src/kernel/host_pi.ts#L6298-L6315) 的 `context` hook 消息切片隔离）：

```mermaid
flowchart LR
    T["任务主上下文（Task Working Context）"]

    subgraph P1["路径 1 · 任务内就地沉淀（In-Band）"]
        I1["现场验证代码 / 预检 / 提取器"] --> I2["1 次原子 reflect_component 或自动发布"]
        I2 --> I3["仅留 1 行回执（零长篇反思污染）"]
    end

    subgraph P2["路径 2 · 隔离全局审视子上下文（Isolated Global Pass）"]
        G1["切入干净临时消息窗口（屏蔽任务噪音）"] --> G2["加载全局客观视图：Self-View + 原始 Trajectory 索引 + E/I/A 漏斗 + 历史回放 / 只读探针"]
        G2 --> G3["跨阶段架构重构 / 整编 / 退役 / 修订策略"]
        G3 --> G4["丢弃过程草稿，仅同步已生效 Self-View"]
    end

    T -->|"局部明确需求（就地沉淀）"| P1 --> T
    T -->|"Agent 主动 request_evolution / ctx.evolve() 或 L3 元策略触发"| P2
    G4 -->|"零 Decision Brief 传话污染"| T
```

- **不预设固定比例**：不规定“90% 在任务内 / 10% 在隔离审视”，也允许 Agent 在高回报任务初期就主动投入构建 Harness；切分与频率由 Agent 和可替换的第三层 $\Pi_{\text{meta}}$ 决定。
- **退出零公文往返**：隔离审视的推理草稿与翻阅记录写入独立事件日志，绝不拼入任务主上下文；任务主循环下一拍仅观察到已热生效的新 Self-View 与新挂载行为。Proposal / Decision Brief / Orient 降级为第三层可选协作组件。
- **触发权归还 Agent**：修通 `solveStep` 的 `ctx.evolve()` 与任务内一键 `request_evolution`，保证 Agent 发现陷入局部视角时能真实触发隔离全局审视。

---

## 五、CodeAct、`codemode`、环境变量与 `harness_ctx.py` 边界划分

遵循宪法第十条之二（任务无关的基础服务归微内核与宿主，不得转嫁给任务 Agent），所有提升认知一致性与 token 效率的通用 CodeAct 设施全部保留，仅将混入 [`harness_ctx.py`](../../packages/cognitive-harness/src/harness_ctx.py) 的求解方法函数剥离至第三层 Starter Pack：

| 现有设施 | 新版本处置 | 归属层级与说明 |
|---|---|---|
| `codemode` 批处理执行器（`enable_codemode`） | **完整保留** | **L1 微内核**。单轮组合多步计算、读写与工具调用，保障 token 效率与认知一致性，完全领域无关 |
| 代码运行环境与对齐解释器（`FRONTIER_EVAL_PYTHON`、`python_probe`、沙箱、防篡改） | **完整保留** | **L1 微内核**。Agent 自主构建与验证可执行 Harness 的物理前提 |
| 隔离可写子工作区（`consult(isolated_workdir=true, seed_files=[...])`） | **完整保留** | **L2 通用实验服务**。支持不污染主工作区的原型试验与多角色并行验证 |
| 客观运行时环境变量（`FRONTIER_TARGET_FILE`、`FRONTIER_TARGET_SHA`、`FRONTIER_EVAL_PYTHON` 等） | **完整保留** | **L1 / Adapter 句柄**。仅暴露客观路径与指纹，不含求解策略 |
| 代码导出与键值缓存通道（`.harness_tools/<name>.py` 自动导出与 `import` 追踪、`.harness_cache/`） | **完整保留并修准追踪** | **L2 自进化底座**。任务现场代码无缝结晶并在 `codemode` 中零摩擦复用的核心路径 |
| `harness_ctx.py` 原始数据与存储接口（`state()`、`official_ledger()`、`solutions()`、`read_solution()`、`cache_get/put()`、`local_ledger()`） | **保留在底座** | **L1 / L2 数据原语**。只读访问客观事实与通用键值持久化 |
| `harness_ctx.py` 派生求解分析器（`plateau_view()`、`cost_gain_view()`、`branches()`、`diff_solutions()`、`refuted_directions()`、`profile()`、`run_bench()`、`extract_symbol()`） | **剥离至 Starter Pack** | **L3 可选初始资源**。Arm B 默认不挂载，Arm C/D 通过 `starter_pack` 一键开启以保持对照兼容 |

---

## 六、ICML 论文形式化、显式元策略与实验矩阵

### 6.1 统一问题形式化

将在线自进化 Agent 形式化为三元组：

$$\mathcal{A}_t = (M, K, H_t)$$

其中 $M$ 为基础模型，$K$ 为受保护的一/二层通用底座，$H_t$ 为时刻 $t$ 实际生效的运行时 Harness。在联合动作空间 $d_t \in \mathcal{A}_{\text{task}} \cup \mathcal{A}_{\text{self}}$ 下：

$$d_t \sim M\bigl(\cdot \mid x_t,\; \mathcal{H}_t,\; \operatorname{View}_K(H_t)\bigr)$$

选择自修改 $\Delta H_t \in \mathcal{A}_{\text{self}}$ 时，通过原子反射生成 $H_{t+1} = \operatorname{Reflect}_K(H_t, \Delta H_t)$，并直接影响后续执行与上下文装配 $x_{t+1} = \operatorname{Execute}_K(H_{t+1}, s_{t+1})$。目标是在共享总预算下最大化任务效用：

$$\max_{\pi}\;\mathbb{E}\bigl[U_{\text{task}}\bigr] \qquad \text{s.t.}\quad C_{\text{task}} + C_{\text{evolution}} + C_{\text{children}} \le B$$

### 6.2 客观算法底座（L2，所有实验臂共享，零价值裁决）

1. **四级执行证据漏斗（`Exposure → Invocation → Intervention → Benefit`）**：
   - Phase 2 已将 `ComponentAttribution`、`component_injection`、`ingestExportedToolUses()` 与 `TrialController` 的事件口径统一为 `shown`（暴露）、`reads`、`invocations`（区分 `manual` 与 `automatic`）与 `interventions`（仅可观测运行改变记真）；`component_injection` 不再硬编码 `intervention: true`，失败单元执行 token 独立记入 `failed_unit_tokens`，不再一刀切贴 `waste_tokens` 标签。
   - 第四项 **Benefit（因果净收益）** 只能通过具有合理对照的实验建立，**不宣称**单轨迹日志本身具有“因果无偏性”或标准 Sleeping Bandit 动态遗憾界。
2. **无硬否决的历史轨迹校准服务（Historical Trace Calibration）**：
   - Phase 2 修复了 `extractHistoricalSamples()` 的归档候选关联（`DomainAdapter.resolveArtifact`）与失败分类：排除 `duplicate`、`infra_error`（502/503/环境异常），并采用**正样本优先两遍去重**（确保第 15 单元有效候选不会被第 28 单元重复提交拒绝覆写为负样本）。
   - 该服务仅输出客观混淆矩阵/报错/耗时/分数事实，不硬否决新能力，也不把全局 Spearman 排序一致性固化为底座策略；真正的反事实任务收益须通过同前缀分叉或配对对照实验验证。
3. **可编程执行路径绑定与谓词机械求值**：
   - 在已有真实提交与 `preflight` 路径上补齐通用 `beforeSubmit(candidate, ctx)` 工作流入口（接收真实 `{ code, sha256, target_sha256, unit_executions }`，可自由编排 `runTool` / `runAgent` / `evolve`），不预置默认交叉检验管线。
   - 仅依据 Agent 事先声明的 `success_predicate` 与载体感知采用资格（可执行载体看 `invocations`/`interventions`，纯文本载体看 `shown`/`reads`/`interventions`）机械求值；不固化连续错误自动回滚规则（除非 Agent 显式声明）。

### 6.3 显式可演化元策略（L3，暂缓定稿，保留为 Phase 5 实验候选）

> **方法论决定（2026-12-28）**：此前讨论的 EGB-MP（UCB-Knapsack + VoI Scheduler + Sequential Predicate Test）暂缓定稿，不提前固化进系统。原因包括：(1) 恒定上下文税下若 $d \le \delta$ 则无法保证清退（原命题 1 有反例）；(2) 热/冷切换改变模型输入，严格成立的是**执行挂载完整性** $\operatorname{Bindings}(H_{\text{hot}})=\operatorname{Bindings}(H_{\text{cold}})$ 而非行为分布不变；(3) 自动调用 `0.5` 权重与仅统计修改审视仍存在归因/选择偏差；(4) 固定 $(\phi_{\text{light}},\kappa_{\text{light}})=(0.65,0.4)$ 等价于双阈值。

- 后续在 Phase 3 纯净 Arm B 真实运行暴露真实瓶颈后，再在第三层分别独立挂载与评估可选、可修改的元策略：
  - **上下文展示调度**：仅调控常驻热区 vs 冷区按需索引，严格保持 $\operatorname{Bindings}(H_{\text{hot}})=\operatorname{Bindings}(H_{\text{cold}})$；
  - **预算/审视调度**：纳入全部发起审视（含 `no_change` 与失败），按档位分别记录经验收益与成本，明确其为**经验收益估计**而非无偏因果效应。
- 与[设计宪法第六条](../SELF_EVOLVING_AGENT_CONSTITUTION.md#L94-L101)的关系：现行第六条保留了“单任务策略实验暂缓开放进化策略本身反射”的阶段性限定例外；后续开放第三层元策略可修改实验（**B+ 固定 vs 可修改**）将在对应变更记录中显式标注该例外解除范围。

### 6.4 收敛后的 ICML 消融矩阵

在完全同一套 L1+L2 底座上控制混杂变量，独立检验各机制与策略对任务结果的增量贡献：

| 实验臂 | 配置组成 | 核心研究问题 |
|---|---|---|
| **A（Base）** | 仅 L1 底座（CodeAct/`codemode`） | 基础模型原始任务能力 |
| **B0（Passive Self-Evo）** | 自反射 + 手动使用（注：若复用 `no_auto_binding` 须披露其同时关闭多种自动绑定） | Agent 能否自主创造有用能力 |
| **B1（Pure Meta / Arm B）** | B0 + 可编程执行绑定（`pure_meta`：关 MWLE、关 `starter_pack`、关启发式触发、中性 prompt） | **核心命题**：Agent 能否把新能力绑定到真实执行路径并自主演化？ |
| **B2（+ Trace Calibration）** | B1 + 通用历史轨迹校准服务 | 低成本历史验证能否改善上线质量与评测效率？ |
| **B3（+ Budget Policy）** | B2 + 可选第三层预算/审视调度（独立消融） | 预算调度能否提高资源利用效率？ |
| **B4（+ Context Policy）** | B2 + 可选第三层上下文展示调度（独立消融） | 上下文管理能否改善长任务表现与认知连续性？ |
| **B+（Combined L3）** | B2 + 两种元策略（对照**固定 vs Agent 可修改**） | 两种策略联合收益与二阶自进化额外贡献 |
| **C（Starter Pack）** | 人工 Starter Pack，关闭自进化 | 人工 Harness 基线 |
| **D（Starter + Self-Evo）** | Starter Pack + 自进化 | Agent 能否在人工 Harness 上继续改进？ |

---

## 七、分阶段实施路线（遵循开发宪法 §0）

每阶段仅改变一组高内聚、可独立归因的因素，不推倒重来，保留旧配置兼容以便回滚和对照：

### Phase 1：修通真实生效链路与证据诚实性（优先执行）
- **接通已声明的控制键**：将 `factPriorityOrder` 真正传入请求装配链路中的 `FactLedger.render()` / 连续性渲染路径，并逐项核查 `wiredControlKeys` 其余控制键是否全部真实影响后续请求（涉及 [`control_plane.ts`](../../packages/cognitive-harness/src/kernel/control_plane.ts)、[`pi_extension.ts`](../../integrations/frontier_engineering/pi_extension.ts) 及请求装配逻辑）。
- **修复 `ctx.evolve()` 假成功与 `solveStep` 断头路**：消除 [`host_pi.ts`](../../packages/cognitive-harness/src/kernel/host_pi.ts#L4284-L4297) 返回 `scheduled: true` 却记为 `workflow_evolve_unconsumed` 的问题，打通任务内 `request_evolution` 与隔离全局审视调度；规划真实拿到候选产物的 `before_submit` / `pre_action` 编排拦截切面。
- **校准执行证据口径**：修改 [`host_pi.ts`](../../packages/cognitive-harness/src/kernel/host_pi.ts#L1665-L1674) 的 `recordBoundUse()`，停止将所有非自动 `ok` 调用默认标为 `action_producing: true`，严格拆分为 `exposed`、`invoked`（区分 `manual`/`automatic`）与 `intervened`。
- **解除历史回放硬否决**：改造 [`dry_run_verifier.ts`](../../packages/cognitive-harness/src/kernel/dry_run_verifier.ts#L145-L190)，保留语法与运行崩溃校验，将 `missed_failure` 改为客观结构化回放回执。

### Phase 2：收口纯净最小实验臂（Arm B）与 Starter Pack（Arm C/D）
- 在 `78a2048` 基础上新增显式配置开关（保留旧默认兼容回滚）：
  - `evolutionPolicyMode: "none"`（关闭核内 L1–L5 MWLE 与 `enforceEscalationGuard`）；
  - 关闭残余默认搜索策略 `max_keep_draft_without_improvement: 0`（[`pi_algorithm.py`](../../integrations/frontier_engineering/pi_algorithm.py#L70)）；
  - 将 `method_loop`、Proposal / Decision Brief / Orient 及 `harness_ctx.py` 派生求解分析函数统一收口至 `starter_pack` 开关（Arm B 默认关闭，Arm C/D 默认开启）。
- 净化隔离全局审视输入/退出协议：输入仅含客观 Self-View、原始 Trajectory 索引与 $E/I/A$ 漏斗；退出时不向任务主上下文回灌反思过程文本。

### Phase 3：真实运行验证核心命题与断点定位

在固定源码快照、同一基础模型/推理档位与授权预算下，使用 [`config/ablations/phase3_pure_meta.json`](../../config/ablations/phase3_pure_meta.json) 运行无混杂配对消融实验，先回答核心研究命题（Agent 在纯净自进化底座下能否自主发现缺口、构建并绑定能力、产生真实干预并改善任务结果），再定位真实断点以驱动 Phase 4。

#### 3.1 统一控制条件（所有实验臂共享）

- `consistency_mode: "full"`、`token_lambda: 0.0`、`enforce_escalation_guard: false`、`continuity_max_chars: 4608`
- `effort_tier: "E0"`（默认 `low`，`lock_effort: false`；同一波次内各臂共享 `model`、`iterations`、`max_model_calls`、`max_wall_seconds` 与 `seed: 42` block-randomized 顺序）
- 除旧路径对照臂 `L_full` 外，所有臂均设置 `evolution_policy_mode: "none"`、`fail_fast_on_error: false`、`max_keep_draft_without_improvement: 0`（Frontier 同时保持 `plateau_switch_after: 0`、`emit_derived_ledger_views: false`）
- 推荐任务：Frontier `JobShop/abz`；CL-Bench `exploitable_poker`（即时反馈、零额外准备）与 `blind_spectrum_monitoring`（盲反馈三值中性检查）

#### 3.2 六个实验臂精确配置矩阵

与 [`config/ablations/phase3_pure_meta.json`](../../config/ablations/phase3_pure_meta.json) 1:1 对齐：

| 实验臂 | Frontier (`+algorithm.*`) | CL-Bench (`CLBENCH_*` / `HARNESS_STARTER_PACK`) | `auto_bind` | `starter_pack` | `evolution_policy_mode` / `policy_eta` | `fail_fast_on_error` | `max_keep_draft_without_improvement` | 审视 prompt 与触发方式 |
|---|---|---|---|---|---|---|---|---|
| **`A`（Base）** | `evolution_arm=static_matched` | `CLBENCH_ABLATION_ARM=static_matched`、`CLBENCH_EVOLUTION=0`、`STARTER_PACK=0` | 关闭（无发布/无绑定） | `false` | `none` / — | `false` | `0` | 关闭自进化（仅 L1 CodeAct / `codemode`） |
| **`B0`（Passive Self-Evo）** | `evolution_arm=pure_meta`、`auto_bind=false` | `CLBENCH_ABLATION_ARM=no_auto_binding`、`CLBENCH_EVOLUTION=1`、`STARTER_PACK=0` | `false`（仅手动使用） | `false` | `none` / — | `false` | `0` | 中性 prompt；无自动挂载/无启发式触发（注：见 3.3 披露） |
| **`B1`（Pure Meta / Arm B）** | `evolution_arm=pure_meta`、`auto_bind=true` | `CLBENCH_ABLATION_ARM=pure_meta`、`CLBENCH_EVOLUTION=1`、`STARTER_PACK=0` | `true`（可编程绑定） | `false` | `none` / — | `false` | `0` | `pi_adapt_prompt_pure_meta.md`；中性 `onEvents: []`（仅 `request_evolution` / workflow `ctx.evolve()` / 显式 `periodic_every_n`） |
| **`C`（Starter Pack）** | `evolution_arm=static_matched`、`starter_pack=true` | `CLBENCH_ABLATION_ARM=static_matched`、`CLBENCH_EVOLUTION=0`、`STARTER_PACK=1` | 关闭（无发布/无绑定） | `true` | `none` / — | `false` | `0` | 关闭自进化；保留人工 Starter Pack 基线 |
| **`D`（Starter + Self-Evo）** | `evolution_arm=pure_meta`、`auto_bind=true`、`starter_pack=true` | `CLBENCH_ABLATION_ARM=pure_meta`、`CLBENCH_EVOLUTION=1`、`STARTER_PACK=1` | `true` | `true` | `none` / — | `false` | `0` | 中性 `onEvents: []`；在 Starter Pack 基础上继续自进化 |
| **`L_full`（Legacy Full）** | `evolution_arm=full` | `CLBENCH_ABLATION_ARM=full`、`CLBENCH_EVOLUTION=1`、`STARTER_PACK=1` | `true` | `true` | `mwle` / `0.7` | `true` | 未覆写（按 `DEFAULTS=0`，需旧草稿切换时显式加 `3`） | 旧统一 prompt（含 L1–L5/MWLE）与启发式触发 |

#### 3.3 单因素配对对照与混杂披露

| 配对对照 | 唯一主差异 | 回答的核心问题 |
|---|---|---|
| **`A vs B1`** | 纯净自进化闭环（发布 + 绑定 + 中性反思） | 不依赖人工 Starter Pack、MWLE 或启发式触发时，Agent 能否自主构建能力并优于纯 L1 基线？ |
| **`A vs C`** | 人工 Starter Pack（`method_loop`、Decision Brief、派生 `harness_ctx` 助手） | 人工预置 Harness 单独带来多少任务增益？ |
| **`B0 vs B1`** | `auto_bind: false → true` | 可编程执行路径绑定相比“仅被动发布、手动调用”带来多少额外收益？ |
| **`C vs D`** | 在人工 Starter Pack 上开启纯净自进化 | Agent 能否在人工 Harness 之上继续自主改进？ |
| **`B1 vs L_full`** | 纯净 L2 底座 vs 旧 L1–L5 MWLE + Starter Pack + 启发式调度 | 剥离预设认知分层与启发式进化控制器后，任务表现、总成本与自主性如何变化？ |

> **混杂变量披露**：在 Frontier 路径下，`B0`（`pure_meta + auto_bind=false`）与 `B1`（`pure_meta + auto_bind=true`）完全共享中性底座，仅切换 `auto_bind`；在 CL-Bench 路径下，`B0` 当前复用预设 `no_auto_binding`（其 `ablation_presets.ts` 会同时影响部分自动绑定与启发式触发入口），解读 CL-Bench 的 `B0 vs B1` 差值时须显式标注该差异，不可简单归因于单个提交前钩子。

#### 3.4 实验波次与执行命令

三个预设波次：
- `phase3_pilot`：`["A", "B1", "C"]`（先跑 1 repeat 核心三元组定位断点，控制成本）
- `phase3_binding`：`["B0", "B1"]`（`phase3_pilot` 确认 `B1` 存在自主创建行为后，隔离执行绑定效应）
- `phase3_all`：`["A", "B0", "B1", "C", "D", "L_full"]`（扩展至 3 repeats 完整对比）

**零费用 dry-run 校验**：
```powershell
python tools/run_core_ablations.py `
  --config config/ablations/phase3_pure_meta.json `
  --benchmark frontier `
  --wave phase3_pilot `
  --tasks JobShop/abz `
  --repeats 1 `
  --iterations 8 `
  --max-model-calls 120 `
  --output runs/phase3-pilot-dryrun `
  --dry-run
```

**授权预算后真实运行模板（Frontier）**：
```powershell
python tools/run_core_ablations.py `
  --config config/ablations/phase3_pure_meta.json `
  --benchmark frontier `
  --wave phase3_pilot `
  --tasks JobShop/abz `
  --repeats 1 `
  --iterations 8 `
  --max-model-calls 120 `
  --output runs/phase3-pilot-20261228 `
  --execute --confirm-budget
```

**CL-Bench 同波次模板**：将上述命令中的 `--benchmark frontier --tasks JobShop/abz` 替换为 `--benchmark clbench --tasks exploitable_poker,blind_spectrum_monitoring`（执行器自动注入 `CLBENCH_STARTER_PACK` 与 `HARNESS_STARTER_PACK`）。

**跑后单 run 审计（零费用）**：
```powershell
python tools/audit_frontier_run.py <run_dir>
python tools/eval_ablation_metrics.py <run_dir>
```

#### 3.5 预注册纯净度门禁、八环漏斗与 Phase 3 → Phase 4 判定规则

1. **纯净度硬门禁（`pure_meta_hygiene`）**：`A` / `B0` / `B1` 必须同时满足：
   - `mwle_state_present == false` 且 `mwle_updates == 0`
   - `decision_briefs_shown == 0`
   - `plateau_switches == 0` 且 `keep_draft_releases == 0`
   - 若任一条件被破坏，判定为**实现泄漏**，先修实现再重跑，不解读任务成绩差异。
2. **八环自进化漏斗（`audit_phase3_funnel`）**：
   1. `friction`：`invalid_submissions`、`duplicate_submissions`、`task_tool_errors`、`failed_unit_tokens`
   2. `recognition_and_trigger`：`request_evolution_calls`、`workflow_evolve_requests`、`adapt_due_count`、`trigger_modes`
   3. `calibration_replay`：`replay_runs`、`resolved_positives`、`resolved_negatives`、`caught_failures`、`false_positives`、`missed_failures`
   4. `creation_and_binding`：`defined_total`、`active_total`、`retired_total`、`by_kind`、`before_submit_workflows`
   5. `exposure_and_execution`：`shown`、`reads`、`invocations_manual`、`invocations_automatic`、`errors`
   6. `intervention`：`total_interventions`、`before_submit_interventions`、`control_changed_action`
   7. `outcome_and_cost`：`initial_score`、`top_score`、`total_gain`、`total_tokens`（含父/演化/子总消耗）、`failed_unit_tokens`、`elapsed_seconds`
   8. `revision_and_retirement`：`revised_components`、`retired_components`、`trial_verdicts`
3. **Phase 3 → Phase 4 推进规则**：
   - 在 `primary_score`、`valid_rate`、`total_tokens`、`failed_unit_tokens`、`elapsed_seconds` 多维指标下并列报告各臂结果，不以组件数量或调用次数作为奖励。
   - **定位最早断点**后再决定 Phase 4 的单因素 L2 改动（例如：`friction > 0` 但 `recognition_and_trigger == 0` → 检查自身结构/摩擦可见性；有定义但 `before_submit_workflows == 0` → 检查绑定接口摩擦；有回放但 `resolved == 0` → 检查归档输入对齐；有执行但无修订 → 检查反馈回流与跨压缩连续性）。
   - 在 Phase 3 真实配对运行暴露具体瓶颈前，**不提前固化** Phase 5 的任何 L3 元策略。

### Phase 4：按真实断点补齐通用实验底座（L2）

依据 Phase 3 Pilot（`deepseek-v41-flash-1017-w8a8`，`JobShop/abz`，`iterations=8`；单次 `repeats=1` 得分 `A=98.6774` / `B1=99.5010` / `C=98.3405`，因 B1 全程 `defined_total=0`、`request_evolution_calls=0`、`adapt_due_count=0`、`review_tokens=0`，本次得分差属于采样波动，**不可归因于自进化**）暴露的第 2 环断流与对照泄漏，实施 4 项领域中立的最小改动：

1. **TASK 极简客观 `[Self-View]` 与 `beforeSubmit` 契约补全**（[`host_pi.ts`](../../packages/cognitive-harness/src/kernel/host_pi.ts)）：仅在 `evolutionEnabled && allowComponentPublication` 时向 TASK 注入 4 行客观状态（`mounted_components` 分类型计数、`auto_bind`、`reflect_component` 与 `// workflow-ts-v1` `beforeSubmit(candidate, ctx)` 接口、以及 `request_evolution(reason, focus?)` 隔离审视入口），不提供策略建议、不提 L1–L5/MWLE；并补全 `reflect_component` 工具描述中的 `// workflow-ts-v1`。
2. **三臂对照干净度修复**：[`pi_algorithm.py`](../../integrations/frontier_engineering/pi_algorithm.py) 的 `_prompt_text()` 按 `starter_pack` 条件渲染 `harness_ctx` 列表（`false` 时仅展示原始原语）；[`host_pi.ts`](../../packages/cognitive-harness/src/kernel/host_pi.ts) 在 `starterPack=false` 时不再注册 `orient_next_step`（清零 `session.jsonl` `"Decision Brief"` 残留）；`_write_config()` 将 `seed_method_skill` 默认对齐至 `starter_pack`（恢复 Arm C `method_loop`）。
3. **新增中性冷启动对照臂 `B1_periodic`**（[`phase3_pure_meta.json`](../../config/ablations/phase3_pure_meta.json)、[`run_core_ablations.py`](../../tools/run_core_ablations.py)）：仅在 `B1` 上增加任务中立的 `periodic_every_n=3`（仍零 MWLE、零 Starter Pack、零启发式触发），并新增 `phase4_coldstart`（`B1, B1_periodic`）与 `phase4_pilot`（`A, B1, B1_periodic, C`）波次，用于区分“TASK 没主动触发”与“现有隔离 ADAPT 视图本身能否定位瓶颈并造出有效能力”。
4. **审计脚本路径与字段修正**（[`audit_frontier_run.py`](../../tools/audit_frontier_run.py)）：兼容 `workspace/.frontier_state.json`、`workspace/work/experiment_ledger.jsonl`、`history.jsonl` 提交计数回退、`result.elapsed_seconds` → `wall_s` 与 `metrics.elapsed_s`/`result.total_eval_seconds` → `total_eval_s`。

### Phase 5：实现并验证第三层显式元策略 $\Pi_{\text{meta}}$
- 以第三层可检视/可修改对象形态实现 $\Pi_{\text{meta}}$（证据约束上下文税注意力调度 + 地平线感知隔离审视调度）。
- 运行完整矩阵（Arm A / B / B+ / C / D + 消融臂，含旧 L1–L5 MWLE 对照与冻结 vs 可修改 $\Pi_{\text{meta}}$ 对照），联合评估任务成绩、父子与演化总 token、有效干预率与上下文税占比。

---

## 八、四层证据边界与延后待办衔接

### 8.1 当前证据状态（Phase 2 默认化完成 + Phase 3 实验配置与审计脚手架就绪）

- **Phase 1 改动（已推送 `850f631`）**：`continuity_state.ts`、`dry_run_verifier.ts`、`host_pi.ts`、`kernel_runtime.ts` 及 3 个测试文件（Node 146/146、pytest 8/8、边界检查零新增违规）。
- **Phase 2 改动（已推送 `ce488b0`）**：
  - 统一 E/I/A 与客观失败成本：`trial_controller.ts`（载体感知 `adopted`、`invocations`/`reads`/`shown`）、`kernel_runtime.ts`（`close()` 分离 `shown`/`reads`/`invocations`/`interventions`、`runWorkflow` 仅 `ops > 0` 记干预）、`evolution_economics.ts`（新增 `failed_unit_tokens` 与 `recordFailedUnitTokens`）、`host_pi.ts`（`component_injection` 改为 `exposed: true, intervention: false`；`ingestExportedToolUses()` 收敛为 `invoked: true, invocation_mode: "manual", intervened: false`；失败单元记录 `failed_unit_tokens`）。
  - 历史轨迹回放修复：`domain_adapter.ts`（`duplicate`/`infraError`/`failureKind`、`resolveArtifact?`）、`dry_run_verifier.ts`（两遍**正样本优先**去重、过滤重复提交与 502/503 环境故障）、`kernel_runtime.ts`（转发 `resolveArtifact`）、`pi_extension.ts`（实现 `FrontierPiAdapter.resolveArtifact` 与 `closeUnit` 失败分类）。
  - 纯净 Arm B（`pure_meta`）与 `starter_pack` 隔离：`ablation_presets.ts`（新增 `pure_meta` / alias `arm_b`）、`host_pi.ts`（`starterPack: false` 禁用 `method_loop`、抑制 `Decision Brief` 与 `adaptHandoff`）、`pi_adapt_prompt_pure_meta.md`（中性无 L1–L5/MWLE 隔离审视 prompt）、`pi_extension.ts`（`pure_meta` 移除启发式触发默认）、`pi_algorithm.py`（`pure_meta` 默认 `starter_pack=False`、`max_keep_draft_without_improvement=0`、导出 `HARNESS_STARTER_PACK`）、`harness_ctx.py`（`HARNESS_STARTER_PACK=0` 时 `help()` 仅暴露原始数据与存储原语）。
  - 真实提交路径可编程编排：`layered_orchestration_worker.ts`、`workflow_runtime.ts`、`kernel_runtime.ts`、`host_pi.ts` 新增可选 `beforeSubmit(candidate, ctx)` 工作流入口（接收真实 `{ code, sha256, target_sha256, unit_executions }`，可组合 `runTool` / `runAgent` / `evolve`，无硬编码交叉检验）。
  - 测试：`tests/kernel_phase2_pure_meta_and_hooks.test.ts`（新增 5 项）、`tests/test_frontier_pure_meta_env.py`（新增 1 项）、`tests/kernel_host_pi_codeact.test.ts`、`tests/kernel_evolution_policy_and_economics.test.ts`。
- **默认值切换（已推送 `629093e`）**：
  - `ablation_presets.ts`、`host_pi.ts`、`harness_ctx.py`、`pi_algorithm.py`、`eval_state.py`、`pi_extension.ts`、`qwen_cognitive/system.py`、`integrations/continual_learning_bench/extension.ts` 默认路径均已切换为 `pure_meta`（`evolutionPolicyMode="none"`、`starterPack=false`、`max_keep_draft_without_improvement=0`、`HARNESS_STARTER_PACK="0"`、中性 `onEvents: []` 触发，不回退 `adapt_every=1`）；显式 `evolution_arm="full"` / `CLBENCH_ABLATION_ARM=full` 保持旧 MWLE 与 Starter Pack 对照。
  - 本地验证：Node 核心 11 文件套件未改动 9 文件全量通过（166/166），补修后 `kernel_core_ablations`（12/12）与 `kernel_phase2_pure_meta_and_hooks`（6/6）通过；Python pytest 75 passed（36 + 39 `test_frontier_pi_recovery.py`）；`npm run check:boundaries` 零新增违规（4 条基线 `best_score`）；额外检查的旧 `clbench_domain_policy.test.ts` + `clbench_extension.test.ts`（44 项）有 11 项在 `pure_meta` 与显式 `full` 下均失败（历史漂移，未越界修改）。
- **Phase 3 实验配置与审计脚手架（已推送 `e6da0aa`）**：
  - 新增 [`config/ablations/phase3_pure_meta.json`](../../config/ablations/phase3_pure_meta.json)（`A / B0 / B1 / C / D / L_full` 六臂与 `phase3_pilot` / `phase3_binding` / `phase3_all` 三波次）；
  - `pi_algorithm.py` 新增 `DEFAULTS["auto_bind"] = None`、`_default_starter_pack(arm)` 与显式 `auto_bind` 透传；
  - `tools/run_core_ablations.py`、`tools/audit_frontier_run.py`、`tools/eval_ablation_metrics.py` 与 3 个单测（**18/18 passed**，`--dry-run` 退出 0）。
- **Phase 3 真实 Pilot 审计结果（用户离线报告，`deepseek-v41-flash-1017-w8a8`，`JobShop/abz`，`repeats=1`，`iterations=8`）**：
  - `A`: `top_score=98.6774`, `task_tokens=2,665,108`, `failed_unit_tokens=825,851`, `wall_s=8035.8s`
  - `B1`: `top_score=99.5010`, `task_tokens=2,478,794`, `failed_unit_tokens=394,027`, `wall_s=8258.7s`, `defined_total=0`, `request_evolution_calls=0`, `adapt_due_count=0`, `review_tokens=0`
  - `C`: `top_score=98.3405`, `task_tokens=2,428,846`, `failed_unit_tokens=266,702`, `wall_s=8291.0s`, `run_bench=4`, `method_loop=0`, `decision_briefs_shown=1`
  - 结论：纯净度硬门禁基本通过（发现 2 处文本/工具注册残留与 Arm C 缺失 `method_loop`），但 **B1 第 2 环完全断流**，实际退化为另一次随机种子的 `A`，分数差异属采样波动，不能宣称自进化净收益。
- **Phase 4 断点修复（本次提交）**：
  - TASK 极简 `[Self-View]` 与 `reflect_component` `// workflow-ts-v1` 描述补全、`orient_next_step` 按 `starterPack` 条件注册、`_prompt_text()` 按 `starter_pack` 渲染、Arm C `seed_method_skill` 对齐、`B1_periodic` 中性每 3 轮对照臂与 `phase4_coldstart` / `phase4_pilot` 波次、`audit_frontier_run.py` 路径/字段兼容修正。

| 证据层级 | 状态 | Provider / environment | 说明 |
|---|---|---|---|
| 功能正确 | 通过 | 本地 Node + Python/pytest | Phase 1/2/3/4 单元测试与边界检查通过（见本次提交校验） |
| 全链路可达 | 局部接线通过；真实链路待复验 | 本地 `host_pi` / QuickJS / mock / dry-run | Phase 3 实跑已确认 `pure_meta` 纯净度但停在第 2 环；Phase 4 修复待实跑复验 |
| 自主采用 | 未达成（待复验） | `deepseek-v41-flash-1017-w8a8`（Phase 3 Pilot） | Phase 3 B1 自主创建/触发均为 0；待 `phase4_pilot`（`A / B1 / B1_periodic / C`）复验 |
| 净收益 | 未验证 | 无有效自进化配对样本 | B1 在 Phase 3 未发生自进化，不能将 `99.50 vs 98.68` 归因于自进化 |

### 8.2 与延后待办的衔接

对照 [`docs/deferred-research-todos.md`](../deferred-research-todos.md#L226-L358)，本次设计涉及以下四项开放待办，**均不因本设计文档落盘而关闭**：

- **A（ARC adapter 职责边界）**：Phase 2 将进一步清理 Frontier adapter 残余默认搜索策略（`max_keep_draft_without_improvement`），ARC 侧后续按同一三层契约对齐。
- **B & C（离线/在线研究与父子通信）**：隔离全局审视子上下文与 `isolated_workdir` 复用统一隔离原语，研究发现质量与通信成本收益留待 Phase 3 / Phase 5 实跑验收。
- **D（压缩后认知连续性）**：Phase 1 接通 `factPriorityOrder` 渲染链路后，仍需在真实长任务中检验跨压缩关键假设与反证留存。
