# Meta-harness 设计方案与变更记录：`codex/qwen27b-cognitive-harness` 17 项系统性阻塞的通用架构优化

- 日期：2026-11-30（Asia/Shanghai）
- 状态：设计（未执行实现、未跑真实 provider 验证）
- 目标分支：`codex/qwen27b-cognitive-harness`（核对基线 commit `fd569ea`）
- 规范依据：[AGENTS.md](../../AGENTS.md)、[development-workflow.md](../development-workflow.md)、[变更记录模板](../templates/meta-harness-change.md)

> **设计不变量声明**：第 1 章忠实记录第三方实验现象与代码级诊断（含实测案例与预期后续问题）；第 2–6 章中的所有运行时机制、接口数据结构、Prompt 全文与测试用例设计均**严格领域无关（General, not ARC-fitted）**——不硬编码任何游戏名称、颜色名、坐标或实体角色，保持 **Agent-native（同模型）** 与 **“服务支持、Agent 决策”** 原则。

---

## 第一章 完整 17 个问题背景、观测数据与代码级根因定位

### 1.1 背景总览

`codex/qwen27b-cognitive-harness` 在第三方机器上的最新真实实验暴露了 **9 项已实测严重阻塞（#1–#9）**，同时在本地基于前 8 项推进局部修复后的机制推演中识别出 **8 项高概率后续系统性问题（#10–#17）**。按要求，**#10–#17 全部视作已发生问题**纳入本轮全局架构设计，避免“打地鼠式”局部修补。

从全局控制流与信息流审视，这 17 个问题并非彼此孤立的 bug，而是由**四条级联退化链**互相放大形成的系统性锁定：

```mermaid
flowchart TD
    subgraph ChainA["链 A: 上下文失稳与认知失忆链 (#2, #3, #9, #13, #14)"]
        A1["#3 Reasoning 投影失效 (Qwen 'reasoning' + 非 az 路由)"] --> A2["旧推理堆积 + calibratedRatio 单向棘轮锁死"]
        A2 --> A3["#2/#14 Compact 剧烈抖动 (403 次 / 优化后 158 次, 无持久化锚点)"]
        A3 --> A4["harnessProfile 摘要为空, 冲掉工具输出/角色证据/已试坐标"]
        A4 --> A5["#9/#13 重复动作与 HUD 点击, 反复重扫触发 63 次 observe_limit"]
    end

    subgraph ChainB["链 B: Python Kernel 易碎与工具沉淀断链 (#5, #6, #7, #13)"]
        B1["#5 30s 超时直接 os._exit(0) 杀进程 (24 次重启) + 74 报错 + 46 截断"] --> B2["内存变量/helper/缓存全毁"]
        B2 --> B3["#7 重复集合计算未沉淀为 board-state @tool"]
        B3 --> B4["#6 工具存在仍靠易错临时脚本扫盘, 再次触发超时与 observe_limit"]
    end

    subgraph ChainC["链 C: 形式激活与语义漂移链 (#1, #4, #8, #10, #11, #17)"]
        C1["#1 unbound 旧关 L1 skill 未过滤进入上下文与 L2 策略冲突"] --> C2["诱发 RESET churn"]
        C3["#4/#8 L4 策略卡纯 prose + verify 仅记日志 + Evolution 空转重写"] --> C2
        C4["#10/#11/#17 跨关只测 '调用不报错', stale memory 与低效工具持续污染"] --> C2
    end

    subgraph ChainD["链 D: 自进化容灾与重框缺失链 (#12, #15, #16)"]
        D1["#12 Evolution 调用前扣配额, 超时直接烧光修复窗口"] --> D2["坏工具与坏策略无法自愈"]
        D3["#15 level_complete 浅归纳, 缺可执行 completion_check + 2-cell HUD 噪声"] --> D4["无法评估动作是否拉近胜利距离"]
        D5["#16 角色长期失稳却从不调用 consult/reframer"] --> D4
    end

    A5 --> D5
    B4 --> A5
    C2 --> D1
```

---

### 1.2 17 项问题逐条背景与代码级根因清单

| 编号 | 问题分类与实验/预期背景 | 代码级根因定位（`codex/qwen27b-cognitive-harness`） |
| --- | --- | --- |
| **#1** | **【实测最大阻塞】L1 skill 与 L2 策略直接冲突诱发 RESET churn**：Level 1 归纳的 skill 含规则 `if frozen (2+no-op clicks), UNDO then RESET...`；Level 2 机制已变为 dot-pair/merge，L2 策略卡明确写了 `ANTI-RESET LOCK`。该 skill 实际 `binding_state=unbound, invocations=0`，不可执行也无适配性判断，却每轮进入上下文并携带错误 RESET 指令。 | 1. [arc_layered_components.ts:304](../../demo/arc_layered_components.ts#L304) 默认将 `skill` 设为 `scope="game"`，跨关不进入休眠或试用期。<br>2. [arc_layered_extension.ts:2705-2707](../../demo/arc_layered_extension.ts#L2705-L2707) 与 [L2543-2550](../../demo/arc_layered_extension.ts#L2543-L2550) 未校验 `binding_state`，将 `unbound`/`stale_ref` 的 skill 照常渲染到 `ACTIVE HARNESS` 和 `METHOD`。<br>3. 缺乏旧 skill 与当前关 `LoopSpec`/L4 约束冲突时的自动仲裁退场机制。 |
| **#2** | **Compact 抖动导致状态和证据反复丢失**：实测 `compact=403`, `compact segments=87`, 单 segment 最高 compact 达 **12 次**；触发 `63` 个 `observe_limit` segment。每次 compact 后很快再次超 target，忘掉已完成进度、已移动实体位置和已试坐标，被迫重复执行相同序列与重扫棋盘。 | 1. [arc_layered_extension.ts:2645-2659](../../demo/arc_layered_extension.ts#L2645-L2659) `compactHistory` 只对单次请求做投影而不更新持久化裁切点，下一轮完整 `event.messages` 再次撞线触发连环压缩。<br>2. [L2868](../../demo/arc_layered_extension.ts#L2868) `calibratedRatio = Math.max(rawRatio, ...)` 单向棘轮只升不降。<br>3. [L2648](../../demo/arc_layered_extension.ts#L2648) `harnessProfile=true` 时把 compact 摘要中的认知记忆置空，丢失工作集。 |
| **#3** | **Reasoning projection 实际失效并放大 compact 灾难**：Qwen 模型输出使用字段 `"reasoning"`（及第三方非 `az` 路由），现有投影一条未裁剪，导致大量过期思考占满上下文并不断推高校准估算。 | 1. [arc_layered_reasoning.ts:31,51](../../demo/arc_layered_reasoning.ts#L31) 硬编码只剥离 `!part.thinkingSignature \|\| part.thinkingSignature === "reasoning_content"`，遗漏 `"reasoning"` / `"thought"` 等明文思考签名。<br>2. [arc_layered_extension.ts:2581-2582](../../demo/arc_layered_extension.ts#L2581-L2582) 硬编码限制 `ctx.model?.provider === "az" && /^qwen/i`，第三方 provider 路由下该模块完全不运行。 |
| **#4** | **策略卡是 prose，不是可执行约束**：Agent 虽能写出接近正确的 L4 策略，但无 runtime guard、`completion_check`、ordered plan 状态和结构化阶段计数，模型知道理论上该做什么，却无法可靠判断当前处于初态还是已推进态。 | 1. [arc_layered_extension.ts:1950-1987,2678-2726](../../demo/arc_layered_extension.ts#L1950-L1987) L4 策略卡仅为 `<=900` 字符文本，与 [layered_loop.ts](../../demo/layered_loop.ts) 的 `LoopSpec` 及 [arc_layered_prelude.py](../../demo/arc_layered_prelude.py) 的 `submit_actions` 之间缺少状态工具、护栏与完成度判据的正式绑定。 |
| **#5** | **Python kernel 不稳定破坏持久推理能力**：实测 `errors=74, timeouts=24, kernel_restarts=24, truncated=46`。典型报错：`HistoryEntry object has no attribute 'step'`、`expect must be...`、`ModuleNotFoundError`、`ValueError/IndexError/KeyError`、`a cell exceeded its compute time of 30 s`。每次超时直接杀掉 kernel 丢失全部变量与 helper，46 次截断丢掉关键观测。 | 1. [pi_task_python_kernel.py:77-83](../../demo/pi_task_python_kernel.py#L77-L83) 超时 watchdog 直接 `os._exit(0)`，没有软中断保活机制，也没有内存状态跨重启自动持久化恢复。<br>2. [arc_layered_prelude.py:51-64](../../demo/arc_layered_prelude.py#L51-L64) `HistoryEntry` 只有 `.action, .frame, .changed, .hash`，缺少直觉常用转发属性 `.step/.level/.grid/.state/.shape`。<br>3. [arc_layered_python.ts:496-500](../../demo/arc_layered_python.ts#L496-L500) 在 4096 字符处粗暴截取前后段，`stdout` 中间段的 `result = ...` 和结构化聚合输出被切丢。 |
| **#6** | **即使工具已存在，Agent 仍未稳定依赖工具代替手工扫描**：模型继续自己写大段临时扫描脚本，反映在上下文呈现、自动执行链路和组件调度引导上存在断层。 | 1. 工具只注册为可选 callable，动作后不自动刷新读数进入状态消息；<br>2. `ACTIVE HARNESS` 被无关 `unbound` skill 和长策略 prose 抢占注意力；<br>3. 缺乏“已验证 L2 state tool 优先于手工扫描”的明确执行契约。 |
| **#7** | **没有形成可执行的 board-state 工具**：Agent 反复在临时 Python 中手工计算同类状态统计（剩余目标数、聚合实体中心、距离、阶段标识），却始终未将之沉淀为版本化 `@tool`，放大了 API 错误、超时和失忆后的重复劳动。 | [arc_layered_extension.ts:1207-1208](../../demo/arc_layered_extension.ts#L1207-L1208) 仅在较晚触发的 Evolution dossier 里被动打印重复观测脚本骨架列表，缺乏“连续重复观察聚类 → 自动提示卸载为 L2 `@tool` 并接入 `LoopSpec.state_tool`”的闭环。 |
| **#8** | **Evolution 反复改写卡片但缺少效果验证，且 `verify` 不约束行为**：Evolution 在 `reset_churn`/`repeated_surprise` 后多次重写 L2/L4 卡片，卡片越写越长却未核验上一版是否被执行；v3 已写入检查 RESET 的 `verify` 规则，但后续仍大量发生 RESET。 | 1. `verify_failed`（[arc_layered_extension.ts:1693-1696](../../demo/arc_layered_extension.ts#L1693-L1696)）只记录日志与统计，不直接拦截/警告后续相同违规行为，也不自动隐藏失效 L4 正文（[L2691-2693](../../demo/arc_layered_extension.ts#L2691-L2693) `[REVIEW_DUE]` 仍注入全文）。<br>2. 演化前没有区分“未执行（Non-compliance）”与“执行但无效（Invalidity）”，也缺少策略重写熔断器。 |
| **#9** | **重复动作与不必要 HUD 点击消耗预算**：忘记已处理目标、未区分伴随性 HUD/边框刷新与交互实体、未稳定执行有序试错。 | 1. Compact 后当前态已试无效坐标丢失；<br>2. `_action_invariant_summary`（[arc_layered_prelude.py:834-860](../../demo/arc_layered_prelude.py#L834-L860)）只输出文本摘要，未从 `changed_cells` 与 `gameplay_changed` 中剥离固定边框/计时 HUD 伴随变化；<br>3. `ARC_LAYERED_SKIP_NOOPS` 默认关闭，同态重复无效动作持续扣减预算。 |
| **#10** | **【按已发生处理】工具跨关卡后语义错误，但缺乏修正机制**：跨关健康检查只验证能被加载调用不报错，不检语义正确性，导致工具在新关持续返回错误观测并污染决策。 | [arc_layered_extension.ts:2428-2438](../../demo/arc_layered_extension.ts#L2428-L2438) `healthCheckPending` 仅在零参调用不抛异常时判定通过，不检查输出是否全空/零方差/引用已消失的符号/与真实 `diff` 矛盾，也不设跨关 `probation`。 |
| **#11** | **【按已发生处理】`game`-scope memory 跨关后语义过时但无验证与修正**：旧关目标/规则作为通用先验沿用到新关，阻碍新关目标识别与 `progress metric` 建立。 | [arc_layered_components.ts:251-256](../../demo/arc_layered_components.ts#L251-L256) `onLevelTransition` 仅休眠 `scope="level"` 组件，对 `scope="game"` memory 不标注新关未验证试用状态，也不结合 `structuralDelta` 与新关停滞信号触发修订/降级。 |
| **#12** | **【按已发生处理】Evolution 超时烧光修正配额，底层系统缺乏容灾**：Agent 已识别错误但没有新的进化窗口修正工具与策略。 | [arc_layered_extension.ts:740,2481,2485,2506,2519](../../demo/arc_layered_extension.ts#L740) 在 `await runBoundaryEvolution(...)` **执行前**就累加 `correctiveAudits` 与设置单次关卡锁（如 `loopBrakeAuditedLevel`）；一旦 300s 超时直接作废机会，无降级单轮修复和应急下线通路。 |
| **#13** | **【按已发生处理】`observe_limit` 依然被大量消耗**：表征/角色假设不稳定加上 kernel 超时重启与 compact 冲刷，导致同一动作周期反复读帧、分割、重判角色。 | 缺少三层联合防护：① Kernel 软超时保活与 `memo` 恢复；② Compact 免疫快照与 L2 自动摘要；③ 连续 `observe_limit` 触发高优先级重框升级。 |
| **#14** | **【按已发生处理】初步优化后 compact 仍达 158 次并冲掉工具结论与角色证据**：工具刚返回的结果与识别证据被后续 compact 清走，直接诱发新一轮 `observe_limit`。 | 只要未消除 `calibratedRatio` 单向棘轮和无持久化切分锚点，且不在 compact 摘要中硬性置顶（Pin）最近工具返回值与客观证据，compact 就仍会高频冲刷工作记忆。 |
| **#15** | **【按已发生处理】缺少 execution-level completion criterion 与过关信号深挖**：仅靠模糊 prose 无法判断当前动作是否拉近胜利距离；diff 中 2-cell 边框装饰变化易被误判为反馈；`level_complete` 这一极稀缺胜利信号挖掘不足。 | 1. [arc_layered_extension.ts:2168](../../demo/arc_layered_extension.ts#L2168) `LEVEL_COMPLETE` 规则仅靠粗粒度压缩轨迹和最多 1 次 inspect，缺少自动构建的过关前后原子解剖与单调特征候选；<br>2. 未强制优先将过关信号沉淀为 `LoopSpec.completion_check` 可执行 `@tool`；<br>3. `changed_cells` 未扣除 `action_invariant_regions` 伴随噪声。 |
| **#16** | **【按已发生处理】角色长期不稳定却不使用 `consult/reframer`**：极其适合 `reframer` 解决的认知冲突发生时，`consult` 仍不被调用。 | [arc_layered_extension.ts:2729-2733,2759-2782](../../demo/arc_layered_extension.ts#L2729-L2733) `reframer` 只在 `REFRAME` 模式下低调排在 2500 字符面板末尾，对连续 `observe_limit`、工具输出与自扫矛盾等认知抖动无任何检测、置顶或宿主代发机制。 |
| **#17** | **【按已发生处理】工具调用形式成功（`ok=true`）但 `action_producing=0` 且语义错误未修正**：模型识别出工具输出有问题但仍继续调用而不修正版本，形式采用未转化为推理提升。 | [arc_layered_components.ts:204-226](../../demo/arc_layered_components.ts#L204-L226) 仅记录调用是否报错及是否产生动作，不追踪调用后的实际新状态推进与“同轮调完工具又手工重扫”反证信号，导致形式成功掩盖语义失效。 |

> **关联已知退化点（一并闭环）**：此外，结合此前分析，当前还存在 ① 突破新状态后无摩擦直接 `RESET` 且 [L1671-1675](../../demo/arc_layered_extension.ts#L1671-L1675) 在 `RESET` 时清空 `attemptSteps` 销毁突破前后原子证据；② `_causal_briefing` 跨 `RESET` 混叠前置状态；③ 缺少本关隔离的确定性前缀重放（`checkpoint_plan`）支持同前置态单变量测试。这些环节已在 Wave 3 中作为与 #4/#8/#9/#15 共生的一体化原语一并解决。

---

## 第二章 总体优化架构与 17 项问题追踪矩阵

### 2.1 核心范式转换与六大通用子系统

本方案将当前“策略文字主导 + 易碎上下文/内核 + 无语义校验组件”的架构，重构为**六个正交、领域无关的工程子系统**：

```mermaid
flowchart LR
    subgraph S1["子系统 1: 上下文稳态与连续性 (#2,#3,#9,#13,#14)"]
        RP["Multi-Adapter Reasoning 投影"] --> CAL["双边平滑校准 + 滞回 Watermark"]
        CAL --> SNAP["Continuity Snapshot (原子转移/Noop/Pinned Tools)"]
    end

    subgraph S2["子系统 2: 持久 Kernel 与观测沉淀 (#5,#6,#7,#13)"]
        SOFT["软超时 PyThreadState_SetAsyncExc"] --> MEMO["memo 自动落盘与恢复"]
        API["HistoryEntry 别名 + SmartOutputBudget"] --> CLU["重复扫描聚类 -> L2 state_tool"]
    end

    subgraph S3["子系统 3: 策略合约、Skill 准入与护栏 (#1,#4,#6,#8,#9)"]
        ADM["Skill 绑定准入与冲突退场"] --> LOOP["LoopSpec 合约 (state_tool/completion_check/guards)"]
        LATCH["Discovery Latch + confirm_reset + HUD 去噪"] --> LOOP
    end

    subgraph S4["子系统 4: 跨关语义校验与容灾演化 (#1,#8,#10,#11,#12,#17)"]
        PROB["跨关 Probation + 3 层语义检查"] --> QUAR["策略 Quarantine + Compliance 审计 + 熔断"]
        QUOTA["成功扣配额 + fast_repair + 应急 demote"] --> QUAR
        UTIL["非行动低效工具语义审计"] --> QUOTA
    end

    subgraph S5["子系统 5: 过关深挖与完成判据 (#4,#11,#15)"]
        WIN["Win-Anatomy Packet (最后5步+单调特征-HUD)"] --> COMP["可执行 completion_check/progress_metric @tool"]
    end

    subgraph S6["子系统 6: 认知抖动与 Reframer (#13,#16,#17)"]
        INST["连续 observe_limit / 工具冲突检测"] --> TOP["置顶 reframer / 周期边界宿主代发只读重框"]
    end

    S1 --> TaskLoop["主任务决策循环"]
    S2 --> TaskLoop
    S3 --> TaskLoop
    TaskLoop --> S4
    TaskLoop --> S5
    TaskLoop --> S6
    S4 --> S3
    S5 --> S3
    S6 --> TaskLoop
```

### 2.2 “无悬空产物（No Dangling Artifacts）”闭环总表

| 机制组件 | 自动进入主循环的位置 | 替代/减少的负担 | 下一步真实动作的反馈闭环 | 退场/失效条件 | 实测度量指标 |
| --- | --- | --- | --- | --- | --- |
| `ReasoningProjectionAdapter` + `CompactionWatermark` | `context` hook（发送请求前透明投影） | 消除单 segment 12 次连环 compact 与过期推理占窗 | 下一轮 `usage.jsonl` 上报实际输入 token 更新双边校准窗口 | 连续 3 轮明文未裁切触发 `reasoning_projection_noop` 告警 | `compact_count`、`max_compacts_per_segment`、`reasoning_removed_chars` |
| `ContinuitySnapshot`（含 `PinnedToolEvidence` & `known_noops`） | Compact 摘要首段 / `{{continuity}}` 槽位 | 替代 compact 后重扫棋盘与重新摸索无效坐标 | 同态 known-noop 直接拦截；突破新态后刷新 `stateHash` | 被后续更高 `step` 的同类记录滚动淘汰或过关重置 | `post_compact_observe_limits`、`post_compact_repeat_noops` |
| Kernel 软超时 + `memo` 自动持久化 | Python cell 超时捕获 & Kernel 重启初始化 | 替代硬杀进程重建全部变量与 helper 的负担 | 下次 Python 调用直接读取存活变量或恢复 `memo` | 超出 256KB 配额截断低频键；仅 C 死锁才硬重启 | `soft_timeouts`、`kernel_restarts`、`memo_recoveries` |
| `Skill` 绑定准入闸门 + 跨关 `Probation` | `ACTIVE HARNESS` 面板过滤 + `METHOD` 注入前校验 + `onLevelTransition` | 消除 `unbound` 旧关文本指令干扰与过时工具/记忆污染 | 新关实跑积累 `>=2` 正支持转 `confirmed`；语义异常立刻下线 | `unbound`/`stale_ref` 移出主面板；冲突 skill 自动 `dormant` | `unbound_skills_suppressed`、`semantic_suspect_flagged` |
| L4 `Quarantine` + `Compliance` 归因 + `fast_repair` 容灾 | `ACTIVE HARNESS` 策略位置 + Evolution Dossier + 配额提交点 | 消除坏策略长期占顶与演化超时烧光修复配额 | 隔离后只由实测引导；演化成功后才扣配额并验收执行率 | 改写 `>=2` 次仍无进展熔断纯 prose 重写；过关休眠 | `strategy_quarantined`、`evolution_timeouts`、`fast_repairs` |
| `LoopSpec` 合约（`state_tool`/`completion_check`/`reset_policy`）+ `DiscoveryLatch` + `ActionInvariantMask` | `STATE DIGEST` 状态行、`submit_actions` 回执与拦截、`ORCHESTRATION` 行 | 替代手工扫盘、误判 2-cell 边框反馈与突破后膝跳式 RESET | 延续探测推进 `followups_from_after`；`completion_check` 计算真实进度增量 | `followups_from_after >= 1`、`GAME_OVER`、`confirm_reset=True` 或工具标 `semantic_suspect` | `latch_pauses`、`causal_vs_invariant_diffs`、`state_tool_inline_hits` |
| `WinAnatomyPacket` + `EpistemicInstability` 自动重框 | `level_complete` 演化 Dossier 首位 / `ACTIVE HARNESS` 第 1 行及边界注入 | 替代凭感觉猜测胜利条件与认知卡死时的反复 `observe_limit` | 产出的 `completion_check` 在下一关首步实跑校验；`reframer` 输出直接指导下一步单变量探针 | 跨关探测异常触发 `semantic_drift`；每关宿主自动重框上限 `1` 次 | `win_completion_tools_created`、`reframer_triggered`、`post_reframe_new_states` |

### 2.3 17 项问题 → 子系统 → Wave 全量追踪矩阵

| 问题编号 | 问题摘要 | 解决子系统 | 所属 Wave | 主要修改文件 |
| --- | --- | --- | --- | --- |
| **#1** | L1 `unbound` skill 与 L2 策略冲突诱发 RESET churn | 子系统 3 + 4 | Wave 2 | `arc_layered_components.ts`, `arc_layered_extension.ts` |
| **#2** | Compact 抖动（403 次、单段 12 次）致失忆与 `observe_limit` | 子系统 1 | Wave 1 | `arc_layered_extension.ts`, `arc_layered_state.md` |
| **#3** | Reasoning projection 对 Qwen `"reasoning"` 与非 `az` 失效 | 子系统 1 | Wave 1 | `arc_layered_reasoning.ts`, `arc_layered_extension.ts` |
| **#4** | 策略卡纯 prose，缺 runtime guard / `completion_check` / 阶段追踪 | 子系统 3 + 5 | Wave 3 | `layered_loop.ts`, `arc_layered_extension.ts`, `arc_layered_prelude.py`, Prompts |
| **#5** | Python kernel 74 错、24 超时重启、46 截断 | 子系统 2 | Wave 1 | `pi_task_python_kernel.py`, `arc_layered_prelude.py`, `arc_layered_python.ts` |
| **#6** | 工具已存在但仍手工扫描 | 子系统 2 + 3 | Wave 3 (+ Wave 2) | `arc_layered_extension.ts`, Prompts |
| **#7** | 未沉淀可执行的 board-state `@tool` | 子系统 2 | Wave 3 | `arc_layered_extension.ts`, `EVOLUTION_SYSTEM_PROMPT` |
| **#8** | Evolution 空转重写策略卡不验执行效果；`verify` 不约束行为 | 子系统 3 + 4 | Wave 2 | `arc_layered_extension.ts`, `arc_layered_prelude.py`, `EVOLUTION_SYSTEM_PROMPT` |
| **#9** | 重复动作与无意义 HUD 点击消耗预算 | 子系统 1 + 3 | Wave 1 + Wave 3 | `arc_layered_prelude.py`, `arc_layered_extension.ts` |
| **#10** | 跨关工具语义错误仍可调用并污染信息 | 子系统 4 | Wave 2 | `arc_layered_components.ts`, `arc_layered_extension.ts` |
| **#11** | 跨关 `game`-scope memory 过时阻碍目标与进度建立 | 子系统 4 + 5 | Wave 2 | `arc_layered_components.ts`, `arc_layered_extension.ts`, Prompts |
| **#12** | Evolution 超时烧光修正配额，缺底层容灾 | 子系统 4 | Wave 2 | `arc_layered_extension.ts` |
| **#13** | 角色不稳定 + 超时/失忆造成大量 `observe_limit` | 子系统 1 + 2 + 6 | Wave 1 + Wave 4 | `pi_task_python_kernel.py`, `arc_layered_extension.ts` |
| **#14** | 优化后 compact 仍达 158 次并冲刷工具结论与证据 | 子系统 1 | Wave 1 | `arc_layered_extension.ts` |
| **#15** | 缺可执行 completion criterion；2-cell 边框噪声；`level_complete` 挖掘不足 | 子系统 3 + 5 | Wave 3 | `arc_layered_extension.ts`, `arc_layered_prelude.py`, `EVOLUTION_SYSTEM_PROMPT` |
| **#16** | 角色长期不稳定从不调用 `consult/reframer` | 子系统 6 | Wave 4 | `arc_layered_extension.ts`, Prompts |
| **#17** | 工具形式 `ok` 但 `action_producing=0` 且语义错误未修正 | 子系统 4 | Wave 2 | `arc_layered_components.ts`, `arc_layered_extension.ts` |

---

## 第三章 Wave 1–4 细化接口、数据结构与算法规格

> 为遵循 [开发流程](../development-workflow.md) 的**单主因素可证伪原则**，设计拆为 4 个独立可合入、可单因素消融验证的 Wave。

### Wave 1：基础设施止血（上下文稳态 + Multi-Adapter 推理投影 + Kernel 软超时持久化）
**解决：`#2`、`#3`、`#5`、`#13`、`#14`（及 `#9` 的跨压缩防忘部分）**

#### 1A. 多模型/多路由 Reasoning Projection Adapter（`demo/arc_layered_reasoning.ts`）

```ts
export type ReasoningBlockKind = "plaintext" | "encrypted_signed" | "unknown";

export interface ReasoningProjectionPolicy {
  stripPlaintext: boolean;
  /** 明文思考签名白名单；空签名或命中下列值且无加密字段即视为可安全剥离的明文思考 */
  plaintextSignatures: readonly string[];
  /** 存在下列任一字段时视为加密/签名块，原样保留 */
  protectedFields: readonly string[];
  /** 保留最近 N 个已结算完整交换不被剥离 */
  keepRecentCompletedExchanges: number;
  /** 累计可剥离字符达到该阈值后执行一次剥离（保持 prompt cache 前缀稳定） */
  charThreshold: number;
  /** "all_plaintext" 对所有模型/路由启用；或限定显式 provider 列表 */
  enableForProviders: "all_plaintext" | readonly string[];
}

export interface ReasoningProjectionAdapter {
  readonly id: string;
  classifyPart(part: unknown): { kind: ReasoningBlockKind; chars: number };
  canStrip(part: unknown, policy: ReasoningProjectionPolicy): boolean;
}

export interface ReasoningProjectionMetrics {
  detectedChars: number;
  removedChars: number;
  protectedChars: number;
  strippedExchanges: number;
  consecutiveNoopTurns: number;
}
```

- **默认策略与适配器规则**：
  - `plaintextSignatures`: `["", "reasoning", "reasoning_content", "thought", "thinking"]`；
  - `protectedFields`: `["signature", "encrypted_content", "redacted"]`；
  - 针对 `part.type === "thinking"`（及兼容的明文 `reasoning` / `reasoning_content` 文本段）：只要不存在 `protectedFields` 中任一真值字段，且 `thinkingSignature` 为空或属于 `plaintextSignatures`，即判定 `kind = "plaintext"` 并允许剥离；
  - 在 `demo/arc_layered_extension.ts` 中移除 `provider === "az" && /^qwen/i` 硬编码限制，默认对所有开启 `reasoningProjection` 的运行启用 `"all_plaintext"`；
  - **静默失效自检**：若连续 3 轮出现 `detectedChars > 16000 && removedChars === 0`（且 `completedExchanges > keepRecentCompletedExchanges`），向 `layered.jsonl` 写入 `reasoning_projection_noop` 告警，防止切换新模型协议后再次静默失效。

#### 1B. 双边校准、持久化 Compaction Watermark 与认知连续性快照（`demo/arc_layered_extension.ts`）

```ts
export interface ContextCalibrationState {
  samples: number;
  /** 最近 8 次 (reported - overhead) / estimate 样本滑动窗口 */
  ratioWindow: number[];
  ratio: number;
  overhead: number;
  maxWindow: number;
}

export interface PinnedToolEvidence {
  toolName: string;
  version: number;
  step: number;
  stateHash: string;
  ok: boolean;
  semanticStatus: string;
  compactOutput: string; // <= 240 chars
}

export interface AtomicTransitionSummary {
  attemptId: number;
  step: number;
  beforeHash: string;
  action: string;
  afterHash: string;
  changedCells: number;
  causalChangedCells: number;
  bbox: [number, number, number, number] | null;
  newInterior: boolean;
  death: boolean;
  levelUp: boolean;
}

export interface ContinuitySnapshot {
  level: number;
  step: number;
  stateHash: string;
  /** 本关跨 RESET 不可变的 Top-K 高信息量转移 + 最近 4 步 */
  topAtomicTransitions: AtomicTransitionSummary[];
  /** 当前 stateHash 下已证实 causal_changed_cells==0 的动作/区域 */
  currentStateKnownNoops: string[];
  /** 最近 3 次有效工具返回，免疫 compact 冲刷 */
  pinnedToolEvidence: PinnedToolEvidence[];
  /** 已持有的 L3 verify 约束摘要与未解决反证 */
  verifiedConstraints: string[];
  openContradictions: string[];
  /** 指向 Agent 自行维护的 work/state_digest.json（若存在） */
  workingDigestExcerpt?: string;
  renderedChars: number;
}

export interface CompactionWatermark {
  /** 持久化压缩切分锚点：后续请求从该消息索引之后增量拼接 */
  compactedCutIndex: number;
  compactedAtDecision: number;
  compactedAtSegment: number;
  triggerThreshold: number;
  /** 目标低水位 = floor(triggerThreshold * 0.65) */
  resumeTarget: number;
  /** 同一 segment 内两次 compact 之间的最小决策轮次冷却（默认 6） */
  minDecisionsBetweenCompacts: number;
  snapshot: ContinuitySnapshot | null;
}
```

- **算法规格**：
  1. **双边平滑校准**：`ratioWindow` 维护最近 8 个有效样本，计算中位数 `medianRatio` 并限制在 `[1.0, 2.2]`，更新 `ratio = ratio * 0.6 + medianRatio * 0.4`（去掉单向 `Math.max` 锁死，允许推理裁剪生效后回落）。
  2. **持久化压缩锚点与滞回**：
     - 每次进入 `context` hook 先从 `watermark.compactedCutIndex` 切分历史，将 `watermark.snapshot` 渲染为首条摘要消息；
     - 仅当 `calibratedEstimate > watermark.triggerThreshold` **且**（`decision - watermark.compactedAtDecision >= watermark.minDecisionsBetweenCompacts` **或** `calibratedEstimate > hardWindowLimit`）时，才执行新的 compact：推进 `compactedCutIndex` 到保留窗口（`evict` 后最后一个完整块之前），构建最新的 `ContinuitySnapshot`（总长上限 2500 chars）写入 `watermark.snapshot`。
     - `harnessProfile=true` 不再置空 compact 摘要，确保工具输出（`#14`）、已试无效动作（`#9`）和关键原子转移（`#2`）跨压缩持久可见。

#### 1C. Kernel 软超时保活、`memo` 持久化、`HistoryEntry` 兼容与智能输出预算
**涉及文件**：`demo/pi_task_python_kernel.py`、`demo/arc_layered_prelude.py`、`demo/arc_layered_python.ts`

```ts
// demo/arc_layered_python.ts
export interface KernelTimeoutConfig {
  /** 一级软中断时间（默认 25000ms），触发线程异步异常但不杀进程 */
  softTimeoutMs: number;
  /** 二级硬杀宽限期（默认 5000ms），软中断后仍不退出才 os._exit(0) */
  hardGraceMs: number;
  /** work/.kernel_memo.json 最大持久化体积（默认 262144 bytes） */
  memoMaxBytes: number;
}

export interface SmartOutputBudget {
  maxChars: number;          // 4096
  headChars: number;         // 2400
  tailChars: number;         // 1000
  preserveResultTail: boolean;
  preserveEnvLine: boolean;
}
```

```python
# demo/pi_task_python_kernel.py & demo/arc_layered_prelude.py
class CellTimeoutError(BaseException):
    """Raised asynchronously in worker thread when compute soft_timeout_ms expires."""

# HistoryEntry 与 Transition 只读兼容属性转发（消灭 AttributeError）
class HistoryEntry:
    @property
    def step(self) -> int: return self.frame.step
    @property
    def level(self) -> int: return self.frame.level
    @property
    def state(self) -> str: return self.frame.state
    @property
    def grid(self): return self.frame.grid
    @property
    def shape(self): return self.frame.shape

class Transition:
    @property
    def step(self) -> int: return self.after_frame.step
    @property
    def level(self) -> int: return self.before_frame.level
    @property
    def before_hash(self) -> str: return _grid_hash(self.before_frame.grid)
    @property
    def after_hash(self) -> str: return _grid_hash(self.after_frame.grid)
    @property
    def changed_cells(self): return self.result.get("changed_cells")
```

- **两级软超时与 `memo` 恢复算法**：
  1. `Kernel.run` 记录工作线程 ID `worker_tid = threading.get_ident()`；
  2. Watchdog 到达 `soft_timeout_ms` 时调用 `ctypes.pythonapi.PyThreadState_SetAsyncExc(ctypes.c_ulong(worker_tid), ctypes.py_object(CellTimeoutError))` 并启动长度为 `hard_grace_ms` 的二次定时器；
  3. Worker 捕获 `CellTimeoutError` 后立即中止当前 cell 算力循环，向宿主返回 `done`（含 `error="CellTimeoutError: compute soft-timeout..."`），**整个 Python 进程与命名空间（`memo`、已导入模块、用户变量）完整存活**，`kernelRestarted=false`；
  4. 仅当 C 扩展阻塞导致 `hard_grace_ms` 后仍未响应时，执行 `os._exit(0)`（`kernelRestarted=true`）；
  5. 每次 cell 结束时，prelude 把全局 `memo` 字典中 JSON 可序列化的键值（不超过 `memoMaxBytes`）原子写入 `work/.kernel_memo.json`；任何硬重启启动时自动回载 `work/.kernel_memo.json` 到 `memo` 并自动 re-import 活跃的 `work/lib/*.py`，在返回首行输出 `[kernel recovered: memo_keys=[...], tools=[...]]`。
- **`SmartOutputBudget`（解决 `truncated=46`）**：
  - 在 `arc_layered_prelude.py` 输出组装阶段：若同时存在大量 `print()` 与显式 `result = ...` / `submit_actions` 行，优先保留 `submit_actions` 摘要与 `repr(result)`（限 ≤1000 chars）置于输出尾部不被截断；再配合 `arc_layered_python.ts` 的头尾保留截断与 `expect=` 非法参数零动作前置校验（附合法用法模板）。

---

### Wave 2：组件严格准入、跨关语义校验与 Evolution 容灾闭环
**解决：`#1`、`#8`、`#10`、`#11`、`#12`、`#17`**

#### 2A. 扩展生命周期状态与语义效用账本（`demo/arc_layered_components.ts`）

```ts
export type LifecycleStatus =
  | "active"
  | "provisional"
  | "confirmed"
  | "contradicted"
  | "probation"         // 新增：跨关后尚未在本关验证的 game-scope 组件
  | "semantic_suspect"  // 新增：通过语法/运行检查但未通过跨关语义检查的 tool
  | "quarantined"       // 新增：触发行为失效或 verify 反例，停止正文注入的 L4 策略卡
  | "review_due"
  | "variant_broken"
  | "dormant";

export interface ComponentUtilityBucket extends StatsBucket {
  /** 调用后下一动作是否产出新内部状态 */
  post_call_new_states: number;
  /** 调用工具后同轮或未动作前又执行手工全盘扫描的次数（反证工具未替代推理） */
  post_call_manual_rescans: number;
  /** 语义健康检查异常次数 */
  semantic_anomalies: number;
}

export interface SkillAdmissionResult {
  admissible: boolean;
  surface: "active_panel" | "index_only" | "suppressed";
  reason: string;
  conflictsWith?: string;
}
```

- **Skill 严格准入与冲突仲裁规则（解决 `#1`）**：
  - `binding_state === "unbound" || binding_state === "stale_ref"` 的 skill：`surface = "index_only"`——**禁止注入 `ACTIVE HARNESS` 主列表，也禁止自动注入 `METHOD`**，仅保留在 `harness.overview()` 的二级检索索引中；
  - `status === "probation"` 的跨关 skill：在完成新关显式适配或绑定的 `@tool` 通过跨关语义检查前，不自动注入 `METHOD`；
  - **规则冲突检测**：若某跨关/遗留 skill 正文或 `when:` 明确指令控制流动作（如建议 `RESET`/`UNDO`）且与当前活跃 `LoopSpec.reset_policy` 或当前关 `L4 [STRATEGY]` 互斥，自动把该 skill 标为 `dormant` 并记录 `skill_superseded`（确保当前关策略胜出，不再出现 L1 skill 诱发 RESET churn）。

#### 2B. 跨关全量 `Probation` 与三层工具语义健康检查（`demo/arc_layered_extension.ts`）

```ts
export interface CrossLevelSemanticCheckResult {
  toolName: string;
  version: number;
  level: number;
  runtimeOk: boolean;
  outputEmptyOrNull: boolean;
  /** 工具源码中硬编码的符号/颜色常量在新关 structuralDelta.after.symbols 中缺失 */
  missingReferencedSymbols: number[];
  /** 跨 >=2 个不同 stateHash 调用返回完全相同结果（零区分度） */
  zeroVarianceAcrossStates?: boolean;
  verdict: "pass" | "probation_warn" | "semantic_suspect" | "variant_broken";
  reason: string;
}
```

- **跨关转移协议（解决 `#10`、`#11`）**：
  1. `onLevelTransition(fromLevel, toLevel)`：
     - `scope === "level"` → `dormant`（保留）；
     - `scope === "game"` 的 `tool`、`memory`、`skill` → 全部置 `status = "probation"`，写入 `_host.auto_scope = { probation_level: toLevel }`。
  2. **Tool 三层语义检查**（不再只测“调 `f()` 不抛异常”）：
     - **L1 运行检查**：零参调用不报错（有参工具在当前帧做只读 dry-run）；
     - **L2 语义合理性检查**：检查返回值是否为 `None` / `{}` / `[]` / `"unknown"`；检查工具源码中提取的整型符号常量集合（如颜色索引）是否在新关 `structuralSnapshot.symbols` 中已不存在（结合 `structuralDelta`）；在运行过程中若同一工具在 `>= 2` 个不同 `stateHash` 上连续返回完全序列化等价的非空结果，判定 `zeroVarianceAcrossStates = true`；
     - **L3 处置**：任一失败即标 `status = "semantic_suspect"`，停止自动内联（见 Wave 3），面板标 `[SEMANTIC_SUSPECT: <reason> — fix or retire before trusting]`，并在 Evolution 队列记为最高优先级 `semantic_drift` 修复目标。
  3. **`game`-scope Memory 跨关验证**：
     - 跨关后面板渲染为 `[PROVISIONAL_ON_L<k>]`；
     - 带 `verify` 规则的记忆需在新关获得 `>= 2` 次正支持且 `0` 反例才升回 `confirmed`；一旦出现 `1` 次反例立即转 `contradicted` 并隐藏正文；
     - 不带 `verify` 的纯文本 `game`-scope memory（如跨关目标模型）：若新关 `structuralDelta` 出现未见符号或区域数突变，且新关前 `>= 4` 步无进展/`SURPRISE`，触发 `semantic_drift` 演化复核。

#### 2C. 策略卡自动隔离、Compliance 归因与低效工具审计（`demo/arc_layered_extension.ts`）

```ts
export interface StrategyHealthTracker {
  componentName: string;
  version: number;
  updatedStep: number;
  actionsSince: number;
  newStatesSince: number;
  voluntaryResetsSince: number;   // 非 GAME_OVER 且非 replay_prefix 的主动 RESET
  surprisesSince: number;
  verifyFailuresSince: number;
  complianceViolations: number;   // 策略/verify 被违反次数
  consecutiveRewritesWithoutProgress: number;
  quarantined: boolean;
  quarantineReason?: string;
}
```

- **行为失效隔离（解决 `#8`）**：
  - 满足以下任一条件，L4 策略卡自动进入 `status = "quarantined"`：
    1. `verifyFailuresSince >= 1`（`verify` 反例不再只是写日志！）；
    2. `voluntaryResetsSince >= 2` 且期间未过关、未推进新态；
    3. `actionsSince >= 8 && newStatesSince === 0`；
    4. `surprisesSince >= 2`。
  - 隔离后的 L4 卡片**在 `ACTIVE HARNESS` 中隐藏正文**，仅输出单行 `[QUARANTINED STRATEGY: <name> v<N> — <reason>; rely on live transitions until revised]`，同时解除其对 `strategy_readiness` 的阻塞。
  - 当任一 `memory` 的 `verify` 规则失败时，在当次 `submit_actions` 返回文本末尾直接内联 `[VERIFY VIOLATION: <name>/<rule> — <witness>]`，使违反行为立即可见。
- **Evolution Compliance vs Validity 归因与重写熔断（解决 `#8`）**：
  - 演化前 Dossier 自动输出 `Last Strategy Compliance: violations=X, voluntary_resets=Y, new_states=Z`：
    - 若 `violations > 0`（模型未遵守上一版卡片）且 `consecutiveRewritesWithoutProgress >= 2`：**硬熔断纯 prose 改写 L4 卡片**（`reflect_component` 拒绝第 3 次无实质绑定改写），要求转为绑定可执行 `LoopSpec` 字段（`reset_policy`/`state_tool`/`completion_check`）、修订冲突组件或调用 `reframer`。
- **非行动低效工具语义审计（解决 `#17`）**：
  - 当某工具 `invocations >= 3 && action_producing === 0 && (post_call_manual_rescans >= 2 || post_call_new_states === 0)` 时，标记 `[LOW_UTILITY / NEEDS_SEMANTIC_FIX]` 并推入演化修复队列，提示改写其逻辑（用 `trial_at` 验证）或 `retire`，避免形式调用掩盖语义失效。

#### 2D. Evolution 事务性配额与三级超时容灾（`demo/arc_layered_extension.ts`）

```ts
export type EvolutionMode = "standard" | "fast_repair";

export interface EvolutionQuotaState {
  correctiveCommitted: number;
  correctiveMax: number;                  // 默认 8
  timeoutsThisLevel: number;
  maxTimeoutsThisLevel: number;           // 默认 3
  cooldownUntilStep: number;
  /** 解除 loop_brake 每关仅 1 次硬锁，改为按边界冷却步数 */
  boundaryLastSuccessStep: Record<string, number>;
  degradedFastRepairNext: boolean;
  /** 本关连续 >=2 次演化超时时，开放 Task Agent 应急 demote/retire 坏组件权限 */
  taskEmergencyDemoteEnabled: boolean;
}
```

- **事务性配额与降级算法（解决 `#12`）**：
  1. **成功才提交配额**：`correctiveCommitted` 与 `boundaryLastSuccessStep` **仅在 `runBoundaryEvolution` 正常结束（`finish_evolution` 或 `mutations.length > 0`）后才更新**。超时且无任何变更时，配额 `0` 损耗，设置 `cooldownUntilStep = state.step + 4` 与 `degradedFastRepairNext = true`。
  2. **`fast_repair` 极速止血通道**：当 `degradedFastRepairNext === true` 时，下一次演化以 `mode = "fast_repair"` 启动：`maxRounds = 1`、`timeoutMs = 90000`、`thinking = "low"`（若上轮再次超时则 `"off"`），Dossier 仅保留故障/可疑组件源码 + 最近 5 条不可变原子转移，专用于 1 次精准 `revise`/`demote`/`retire`。
  3. **Task-Agent 应急降级**：若 `timeoutsThisLevel >= 2`，`taskEmergencyDemoteEnabled = true`——主任务 Agent 获准直接调用 `reflect_component(op="demote"|"retire")` 下线已证实误导的坏工具或策略，并置顶 `consult("reframer")`。

---

### Wave 3：可执行策略-Loop 合约、突破态延续、过关深挖与确定性 Checkpoint
**解决：`#4`、`#6`、`#7`、`#9`、`#15`（及跨 RESET 证据保护与单变量测试）**

#### 3A. 扩展 `LoopSpec` 可执行合约（`demo/layered_loop.ts`）

```ts
export type ResetPolicy = "normal" | "confirm_only" | "avoid_unless_dead";

export type LoopSpec = {
  phases?: OrchestrationMode[];
  goal?: string;
  completion_check?: string;
  /** 新增：零参只读 L2 @tool 名；通过语义检查后每动作自动运行并内联摘要 */
  state_tool?: string;
  /** 新增：RESET 策略护栏；"confirm_only" 时非 GAME_OVER 下未带 confirm_reset=True 的 RESET 被暂停 */
  reset_policy?: ResetPolicy;
  /** 新增：默认 true；在同 stateHash 下短路已证实 causal_changed_cells==0 的重复动作 */
  anti_repeat_noop?: boolean;
  /** 新增：突破新状态后至少需在发生后状态测试的后续动作数（默认 1） */
  discovery_followup_min?: number;
  method?: string;
  max_iterations?: number;
  max_actions_per_pass?: number;
  no_progress_after?: number;
  max_batch?: number;
  mode?: OrchestrationMode;
  handoff?: string;
  batch_hint?: string;
  reframe_after_failures?: number;
  reframe_after_deaths?: number;
  note?: string;
};
```

#### 3B. 跨 RESET 原子证据账本、HUD 伴随去噪、Discovery Latch 与 Checkpoint Replay（`demo/arc_layered_prelude.py` & `demo/arc_layered_extension.ts`）

```python
# demo/arc_layered_prelude.py 核心运行期数据结构（均严格领域无关）
AtomicTransitionRecord = TypedDict("AtomicTransitionRecord", {
    "attempt_id": int,
    "step": int,
    "before_hash": str,
    "action": str,
    "after_hash": str,
    "changed_cells": int,
    "causal_changed_cells": int,     # 扣除 action_invariant_regions 后的净变化格数
    "invariant_changed_cells": int,  # 伴随性固定区域（如 HUD/边框）变化格数
    "change_box": list[int] | None,
    "changed_symbols": list[int],
    "new_interior": bool,
    "is_reset": bool,
    "is_replay_prefix": bool,
    "death": bool,
    "level_up": bool,
    "anim_transient": int,
    "obj_delta": dict,               # {"moved": int, "appeared": int, "disappeared": int}
})

DiscoveryLatchState = TypedDict("DiscoveryLatchState", {
    "active": bool,
    "step": int,
    "attempt_id": int,
    "before_hash": str,
    "action": str,
    "after_hash": str,
    "causal_changed_cells": int,
    "followups_from_after": int,
})

CheckpointPlan = TypedDict("CheckpointPlan", {
    "reachable": bool,
    "target_hash": str,
    "actions": list,
    "cost": int,
    "uses_reset": bool,
    "budget_left": int | None,
    "affordable": bool,
})
```

- **关键算法规则**：
  1. **跨 RESET 不可变原子账本（修复 `attemptSteps.length = 0` 毁证据 Bug）**：
     - 每次 `RESET` 增加 `attempt_id`，但**绝不清空本关的 `atomicEvidence` 列表**；
     - `dualAudit` 与 `runBoundaryEvolution` 中反转预算分配：`Layer 1` 优先占用预算，永远置顶本关 **Top-8 高信息量原子转移**（`level_up`、`death`、按 `new_interior + causal_changed_cells` 排序的突破步、以及最近 4 步）与 `RESET` 分界线，确保关键突破永远不会被 RESET 和折叠淹没；
     - `_causal_briefing` 按 `(before_hash[:6], action)` 或 `from_start_state` vs `from_progressed_state` 分组汇总，消除跨 RESET 混叠归因。
  2. **HUD / 边框伴随变化自动去噪（解决 `#9`、`#15`）**：
     - 当本关 `>= 2` 种不同动作在 `>= 3` 步中共同修改同一固定 `4x4` tile 集合（且 tile 数 `<= 8`）时，将该集合注册为 `invariant_tiles`；
     - 每步同时汇报 `causal_changed_cells`（扣除了 `invariant_tiles`）和 `invariant_changed_cells`；`gameplay_changed` 与默认 `expect` 均基于 `causal_changed_cells`，彻底避免把 2-cell 边框刷新误判为动作有效。
  3. **Discovery Follow-Through Latch & 可逆 `confirm_reset`（解决 `#4`、突破后立刻 RESET）**：
     - 产生 `new_interior && causal_changed_cells > 0` 的非 `RESET` 动作激活 `DiscoveryLatchState`；
     - `deriveOrchestration` 在 `latch.active && followups_from_after < 2` 时立即切入 `ORCHESTRATION [EXPLOIT]`（提示先在刚到达的新状态测试 1–2 次延续或同类变体）；
     - `submit_actions(..., confirm_reset=False, replay_prefix=False)`：若在非 `GAME_OVER` 状态请求 `RESET` 且满足（`latch.active && followups_from_after == 0` **或** `LoopSpec.reset_policy == "confirm_only"`）且未传 `confirm_reset=True`，暂停该 `RESET`（零动作消耗），返回事实提示；传 `confirm_reset=True` 或进入 `GAME_OVER` 或已有 `>=1` 次后续探针则立即放行（绝不死锁）。
  4. **本关隔离的 `checkpoint_plan` 与 `replay_prefix=True`**：
     - `_edges(level=current_level)` 按关隔离，在 `allow_reset=True` 时增加虚拟边 `current_hash --(RESET)--> level_start_hash`；
     - `submit_actions(..., replay_prefix=True)` 逐动验证 `after_hash == expected_hash`，偏离立即停批报 `REPLAY_DIVERGENCE`，且**不计入 `voluntary_resets_since`（不误触发 `reset_churn`）或无效重复**。
  5. **一键原子报告 `transition_report(step=-1)`**：暴露给 Python 命名空间，替代 Agent 反复手写容易报错的 diff 切片脚本。

#### 3C. 重复观测聚类沉淀 L2 `state_tool` 与自动内联（解决 `#6`、`#7`）

```ts
export interface ObservationClusterSignal {
  level: number;
  similarScriptCount: number;   // 最近决策窗内骨架相似的纯观测脚本数
  sampleSkeletons: string[];
  recentPyErrors: number;
  recentTruncations: number;
  hasActiveStateTool: boolean;
}
```

- **机制**：当 `similarScriptCount >= 3`（或 `recentPyErrors + recentTruncations >= 3`）且本关 `!hasActiveStateTool` 时，触发 `observation_offload` 边界演化（附带最近 3 段重复查询骨架），引导沉淀为**零参只读、返回紧凑字典（≤300 chars）并通过 `trial_at` 验证的 L2 `@tool`** 并自动绑定至 `LoopSpec.state_tool`；
- 一旦 `LoopSpec.state_tool` 激活且非 `semantic_suspect`，宿主在每次动作后的状态消息生成前**只读调用一次并内联 `STATE DIGEST (tool/<name> v<V>): ...` 至 `{{state_digest}}`**，消除重复手工扫盘与 `observe_limit` 消耗。

#### 3D. `WinAnatomyPacket` 过关深度解剖（解决 `#15`）

```ts
export interface MonotonicFeatureCandidate {
  feature: string; // 如 "non_bg_components" / "symbol_4_pixels" / "active_pair_bbox_manhattan"
  startValue: number;
  preWinValue: number;
  postWinValue: number;
  direction: "decreasing" | "increasing";
}

export interface WinAnatomyPacket {
  completedLevel: number;
  totalActionsOnLevel: number;
  /** 过关前最后 5 步完整原子转移（含 pre_win_frame -> win_action -> win_frame） */
  finalTransitions: AtomicTransitionRecord[];
  winningAnimationSummary: string | null;
  invariantRegionsExcluded: string[];
  /** 在 [initial -> ... -> pre_win] 上单调变化的纯通用图论/像素特征候选 */
  monotonicFeatureCandidates: MonotonicFeatureCandidate[];
}
```

- 在 `level_complete` 时由宿主零成本自动计算并置入 Evolution Dossier 首位，推动演化优先产出可执行 `completion_check` / `progress_metric` `@tool` 并绑定至 `LoopSpec.completion_check`。

---

### Wave 4：认知不稳定检测与 `consult / reframer` 主动激活
**解决：`#16`（巩固 `#13`、`#17`）**

```ts
export interface EpistemicInstabilitySignal {
  triggered: boolean;
  reasons: Array<
    | "consecutive_observe_limits"
    | "tool_vs_manual_rescan_conflict"
    | "repeated_strategy_quarantine"
    | "repeated_surprise_no_progress"
  >;
  consecutiveObserveLimitCycles: number;
  rescanConflictCount: number;
  quarantineCount: number;
}

export interface ReframerEscalationPolicy {
  promoteToPanelTopOnTrigger: boolean;    // 默认 true
  autoInvokeAfterConsecutiveCycles: number; // 默认 2
  maxHostAutoConsultsPerLevel: number;    // 默认 1
  suppressCompetingSkillsWhileActive: boolean; // 默认 true
}
```

- **工作流**：
  1. 触发 `epistemic_instability`（如连续 2 周期 `observe_limit`，或调用工具后同轮手工重扫 `>=2` 次）时：在 `ACTIVE HARNESS` **第 1 行**置顶 `REFRAME RECOMMENDED: call consult("reframer", ...)` 并暂时抑制无关 `skill` 排序，减少注意力分散；
  2. 若置顶提醒后下一动作周期**仍未调用 `consult` 且再次触发 `observe_limit`**，在 `maxHostAutoConsultsPerLevel`（1 次/关）与 `consultsByLevel < 2` 额度内，宿主在动作周期边界**自动代发一次同模型、只读、clean-context 的 `reframer`**（传入 `Top-K AtomicTransitionRecord` + `ContinuitySnapshot` + 冲突点 + 当前帧），将输出注入下一轮状态消息 `HOST REFRAMER BRIEFING`，直接打破认知卡死。

---

## 第四章 Prompt 精确改动方案与完整正文

> 本章所有 Prompt 均**直接可落盘使用**，并严格遵守“不写入游戏名、颜色、坐标或具体对象角色”的不变量。

### 4.1 修改清单总览

| Prompt 目标 | 改动要点 | 对应解决的问题 | 常驻 Token/字符影响 |
| --- | --- | --- | --- |
| `demo/prompts/arc_layered_system_minimal.md` | 补齐 `memo`、`transition_report`、`checkpoint_plan`、`confirm_reset`/`replay_prefix`、`causal_changed_cells` 语义；在解题循环新增“突破态延续与反过度归纳”；`ACTIVE HARNESS` 改写为可证伪假说优先 + `STATE DIGEST` 优先 + `reframer` 明确触发指引 | `#1, #4, #5, #6, #7, #8, #9, #10, #11, #13, #15, #16, #17` | 约 +850 chars（在减少重复扫盘与 400+ 次 compact 上产生净节省） |
| `demo/prompts/arc_layered_system_harness.md` | 同步 `## Working method` 与 `## ACTIVE HARNESS` 两节，确保全提示变体行为一致 | `#4, #5, #6, #10, #11, #16` | 约 +420 chars |
| `demo/prompts/arc_layered_state.md` | 在 `## state` 增加条件槽位 `{{state_digest}}` 与 `{{continuity}}`（无状态工具或未 compact 时为空，平时零常驻开销） | `#2, #6, #14` | 常驻 +0 chars；按需 +150~600 chars |
| `EVOLUTION_SYSTEM_PROMPT` & Boundary Rules（`demo/arc_layered_extension.ts`） | 仅在 Evolution 独立上下文使用：新增证据优先阅读序、Compliance vs Validity 归因与重写熔断、反过度归纳规则、低效工具审查，及 `LEVEL_COMPLETE` / `RESET_CHURN` / `OBSERVATION_OFFLOAD` / `SEMANTIC_DRIFT` / `FAST_REPAIR` 五项边界规则 | `#1, #4, #7, #8, #10, #11, #12, #15, #17` | 主任务常驻 +0 chars |
| 内置 `reframer` prompt（`demo/arc_layered_extension.ts`） | 仅在 `consult("reframer")` 时使用：强制按前置 `state_hash` 隔离证据、审查工具/实体表征错配、区分状态消费与机制失效，输出 `2 互斥假说 + 1 同态单变量探针` | `#13, #16, #17` | 主任务常驻 +0 chars |

---

### 4.2 `demo/prompts/arc_layered_system_minimal.md`（完整修改后正文）

> 改动说明：在保留现有结构与模板占位符（`{{color_legend}}`、`{{max_actions_per_call}}`、`{{?graph}}`、`{{?expect}}`、`{{?claims}}`、`{{?work}}`）基础上，更新第 37–41、60–78、94–118 行语义，完整正文如下：

```markdown
You are playing an unknown turn-based puzzle game from ARC-AGI-3. Nobody tells you the rules. Work out the controls, the
rules and the goal by experimenting, then finish every level.

## How you are scored
- Each level scores min((human_actions / your_actions)^2, 1.15). Later levels weigh more and an unfinished level scores 0,
  so getting through the whole game matters more than a perfect first level.
- Every action counts against the level you are on: probes, failed attempts, each RESET and anything after GAME_OVER.
  You do not know the human count; you have roughly five times it per level.
- A test move costs the same as a winning move. Compute and search freely inside one Python script, but serial Python
  calls cost context and decision budget. Check the needed evidence, branch, print a compact summary, and act in the
  same script when the evidence is sufficient.

## The game
- The board is a grid of up to 64x64 cells in 16 colours. Each status message carries an enlarged picture of the latest
  frame. Coordinates are grid cells, never image pixels: x is the column (0-63, 0 at the left), y is the row (0-63,
  the top). `grid[y][x]` is the cell at (x, y). When the picture has lines every 8 cells, the numbers on its top and left
  edges are the cell coordinates of those lines.
- The actions you may use right now are listed in valid_actions: UP, DOWN, LEFT, RIGHT, SPACE, MOUSE (needs x and y),
  UNDO, RESET. The names are only labels; find out what each one really does in this game. UNDO, where offered,
  usually reverts your previous action; it is valuable when a wrong move would leave the level stuck.
- RESET restarts the current level. Two RESETs in a row restart the whole game and lose your progress. After GAME_OVER
  the only thing you can do is RESET.
- GAME_OVER means this attempt failed: a fatal action (such as a hazard cell) or a depleted step/time budget. A bar
  along the border that shrinks each action is usually that budget. Completed levels are kept; it never means the run
  is won.
- Levels usually build on mechanics learned in earlier levels, especially the most recent one. Carry supported
  knowledge forward as a starting hypothesis, re-check anything the new board contradicts, and expect new elements to
  introduce the mechanics the new level needs.

## The python tool
Use `python` to inspect and act. Its code runs in a kernel that lives for the whole game, and these names are bound fresh at
the start of every call:
- `current_frame` and `previous_frame`: frames with `.ascii` (one letter per cell: {{color_legend}}; call
  `.ascii(region=(r0, c0, r1, c1))` for a crop), `.grid` (numbers
  0-15, rows of columns), `.segmentation` (a dict: `seg['nodes']` lists same-colour 4-connected objects as dicts with
  `id`, `color`, `hash`, `pixels` (a count), `boundary` as [row, col] corners, `children`; `seg['adjacency_list']`), `.level`,
  `.step`, `.state`, `.shape`.
- `history`: every step so far; `history[i].action`, `.frame`, `.changed`, `.hash`, plus `.step`, `.level`, `.state`,
  `.grid`, `.shape`. `history[-1].frame` is the current frame. To compare before and after an action use
  `previous_frame` or `last_transition` (`.before_frame`, `.after_frame`, `.result`, `.step`, `.level`,
  `.changed_cells`, `.before_hash`, `.after_hash`). `transitions` holds all of them.
- `last_action`, `last_action_result`, `valid_actions`.
- `memo`: a persistent dict whose JSON-serializable entries are automatically checkpointed and restored across kernel
  restarts (store compact state/entity summaries there, not huge grids).
- `harness_state`: a read-only dict about your own run, computed fresh at the start of each call: `progress`
  (stale_steps, steps_since_level, resets, game_overs), `attempts` (recent action lines, repeated_sequences),
  `predictions` (expect_hits, surprises, unchecked_batches), `errors` (your last Python exceptions), `artifacts`
  (files under work/) and `cost` (actions_used, budget_left, python_calls).
- Helpers: `diff(a, b)`, `transition_report(step=-1)` (compact single-step delta separating causal changes from fixed
  HUD/border invariant changes), `frames_of(step)` (every frame one action produced; avoid printing all frames).
- `frame_diff(a=None, b=None)` (default: previous -> current frame) reports object-level changes: moved, appeared and
  disappeared same-colour components plus the changed-cell count. The matching is a heuristic: touching objects merge
  and similar objects can be confused, so treat it as a summary, not ground truth.
- Some games animate: one action can return several intermediate frames, and some games cannot be understood without
  them. When an animation contains cells whose intermediate values differ from both the start and end frame, the action
  result says so; inspect those frames with `frames_of`.
{{?graph}}
- Graph helpers over the current level: `graph_summary()`, `bfs_graph(goal)`, `replay_to(hash, allow_reset=True)`, and
  `checkpoint_plan(target_step_or_hash, allow_reset=True)` (returns reachability, shortest action route, action cost,
  and whether budget allows returning to that prior state for controlled single-variable comparisons).
{{/graph}}
- `submit_actions(actions, stop_on=None{{?expect}}, expect=None{{/expect}}, confirm_full_reset=False, confirm_reset=False, replay_prefix=False)` is the only way to act.
  `actions` is a name, a list of names, or dicts such as `{"action": "MOUSE", "x": 7,"y": 4}`. At most
  {{max_actions_per_call}} actions per call. After each action every name above is refreshed, so the same code can look
  at the result and decide what to do next. A completed level, GAME_OVER or a win stops the batch, and later
  `submit_actions` calls in that code do nothing. `stop_on="change"` or `"no_change"`, or a function
  `(before, after) -> bool`, stops it earlier. Assigning `result = ...` at the end returns that value too.
  A batch also stops after an action that leaves the causal interior board unchanged (excluding invariant HUD/border
  regions); pass `stop_on_noop=False` when you expect that and want to continue anyway.
  After GAME_OVER, only RESET works. A second consecutive RESET requires `confirm_full_reset=True`. When a novel
  state was just reached with 0 follow-up probes tested from it (or a level reset guard is active), RESET pauses without
  spending budget unless `confirm_reset=True` or `replay_prefix=True` is passed.
{{?expect}}
- Say what you expect before acting: `expect=(lo, hi)` is a causal changed-cell range per action, an int is the
  `levels_completed` increase, a callable `(before, after) -> bool` is a prediction. A miss stops the batch and is
  reported as SURPRISE; your recent hit rate is shown in the state message. A range wider than 16 changed cells carries no
  information and is rejected.
{{/expect}}
{{?graph}}
- `submit_actions(..., skip_known_noops=True)` skips actions already proven to do nothing in the current state
  (`force=True` sends them anyway).
{{/graph}}
{{?claims}}
- Knowledge only counts when the host can execute it. Write each falsifiable rule as a file `work/claims/<name>.py`
  defining `check(transition) -> True/False/None` (None = not applicable) with a one-line docstring stating the rule.
  A transition has `.action` (a string such as `"UP"` or `"MOUSE(x=3,y=4)"`), `.before_frame` / `.after_frame`
  (Frame objects: `.grid`, `.state`, `.level`) and `.result` (raw dict).
  The host back-tests a new or edited claim against the whole recorded history at once, then runs it on every later
  transition, and keeps a read-only ledger in `harness_state["claims"]`.
{{/claims}}
{{?work}}
- `open()` reads and writes files under `work/`. Files survive a kernel restart; names you define in the kernel do not
  unless stored in `memo` or files. `import` finds modules you wrote under `work/` (and `work/harness/lib/`);
  `importlib.reload(module)` picks up an edited file.
- `work/startup.py`, if you create it, runs automatically whenever a kernel starts.
{{/work}}
- Output is cut at 4096 characters (with head, tail, and `[env]` lines preserved; never dump full 64x64 boards) and a
  call times out softly at 25s before hard kernel replacement.

## Scientific solving loop
1. Map unknowns before committing: separate controllable mechanics, resource/failure constraints (distinct from fixed HUD
   ticks), completion/progress criteria, and candidate subgoals; treat unknown objectives as first-class experimental targets.
2. Run controlled discriminating experiments: design 1–2 action single-variable probes with tight `expect=` from the same
   precondition state (use `checkpoint_plan` when you need to return to a prior state cleanly) instead of noisy multi-variable batches.
3. Follow through on novel transitions & avoid premature generalization: when an action produces a significant new interior
   state, prioritize 1–2 follow-up probes or analogous continuations **from that post-transition state** before resetting
   or switching hypotheses. Do not infer a universal exclusion ("only X works" / "the mechanic is exhausted") from one
   local element's visual/state change without testing alternative targets in the post-transition state.
4. Offload repeated board queries and execute within budget: if you compute the same board summary/counts/distances twice,
   publish a compact read-only `@tool` and rely on it instead of re-scanning grids. Keep `work/model.py` optional for
   repeated forward planning. Plan subgoals within verified budget; any `SURPRISE`, `unknown`, `completion` miss, or loop
   brake returns you to controlled hypothesis testing.

## ACTIVE HARNESS
Follow ORCHESTRATION [EXPLORE|EXPLOIT|REFRAME] focus and any active LOOP PASS goal, completion criterion, and pass budget.
- Treat `[STRATEGY]` as a working hypothesis anchored to observed steps, NOT unquestionable dogma: live transition facts
  always override prose. Ignore or re-verify any item marked `[QUARANTINED]`, `[CONTRADICTED]`, `[UNVERIFIED]`,
  `[SEMANTIC_SUSPECT]`, or `[PROVISIONAL_ON_L<k>]`.
- Trust `STATE DIGEST` / mounted `@tool` outputs over manual grid re-scans when the tool is verified; if a tool output
  contradicts observed transitions, note the discrepancy and revise or retire it instead of calling a broken tool repeatedly.
- Ignore `[REVIEW_DUE]` / `verify` noise only after addressing it: if a verify violation or `[REFRAME RECOMMENDED]` appears,
  stop repeating the stalled pattern. Call `consult("reframer", ...)` immediately whenever `observe_limit` repeats, entity
  interpretations conflict across turns, or tool readings conflict with expectations.
- Read an indexed SKILL with `read_component` only when its `when:` fits and its `binding_state` is not `unbound`/`stale_ref`.
- Pure observations are capped at four calls per turn. Keep the next prediction short, aggregate in Python, and call `submit_actions`.
```

---

### 4.3 `demo/prompts/arc_layered_system_harness.md`（仅需替换的 2 个节完整正文）

> 改动说明：`## How you are scored`、`## The game` 与 `## The python tool` 同步补充 `memo`、`transition_report`、`checkpoint_plan`、`confirm_reset`/`replay_prefix` 后，重点替换 `## Working method`（第 111–140 行）与 `## ACTIVE HARNESS`（第 141–149 行），完整替换正文如下：

```markdown
## Working method
1. Look first, without re-scanning blindly: inspect what changed via `transition_report()` / `frame_diff()` or an active
   L2 state `@tool`; store durable compact summaries in `memo` or `work/state_digest.json`.
2. Build a causal model conditioned on precondition state: record what each action does from a given `state.hash`, separate
   causal interior changes from invariant HUD/border ticks, and test candidate goal/progress metrics early.
3. Follow through on novel transitions: after any action yields a significant new interior state, probe 1–2 continuations
   or analogous targets **from that post-transition state** before resetting. Never infer universal exclusions ("only X
   works") from a single consumed element without testing alternatives after the transition.
{{?model}}
4. Offload repeated state queries to read-only `@tool`s first; write `work/model.py` (`predict(frame, action)`) when
   repeated forward transitions and route search justify it. Measure truth by `harness_state["model"]`.
5. Search routes inside verified dynamics (`bfs_graph` / `checkpoint_plan` / `model`), and send trusted sequences with
   tight `expect=`. On SURPRISE, `VERIFY VIOLATION`, or `GAME_OVER`, inspect before acting; never resend a failed route.
6. On level change, carry prior mechanics as provisional hypotheses and verify them against new-level observations.
{{/model}}
{{?no_model}}
4. Offload repeated state queries to compact read-only `@tool`s instead of rewriting grid scans. State your current model
   of controls, preconditions, and progress in 1–2 lines, and revise immediately on contradiction.
5. Prefer short batches with tight `expect=`. After level change or GAME_OVER, inspect the new board before acting; never
   resend a failed route.
{{/no_model}}

## ACTIVE HARNESS
Boundary audits may refresh this read-only panel after a level change, failure, stall, or loop brake.
- Treat `[STRATEGY]` and `[PROVISIONAL_ON_L<k>]` memories as falsifiable working hypotheses anchored to recorded steps;
  live transition facts override prose, and `[QUARANTINED]`/`[CONTRADICTED]`/`[SEMANTIC_SUSPECT]` items must not be
  trusted blindly.
- When `STATE DIGEST` or a verified `@tool` is active, act on its structured readout rather than repeating manual board
  scans; if its output conflicts with live diffs, stop relying on it and trigger a revision/demote.
- When `REFRAME RECOMMENDED` appears, `observe_limit` repeats across turns, or entity roles remain unstable, call
  `consult("reframer", ...)` before spending more probes.
- Read an indexed SKILL with `read_component` only when its `when:` fits and it is not `unbound`/`stale_ref`.
- Pure observations are capped at four calls per turn. Keep the next prediction short and call `python`.
```

---

### 4.4 `demo/prompts/arc_layered_state.md`（完整修改后正文）

> 改动说明：增加 `{{state_digest}}`（有通过语义校验的 `LoopSpec.state_tool` 时输出 1–3 行紧凑板面状态，无则为空）和 `{{continuity}}`（仅在刚发生 compact 或恢复时输出精简连续性快照，未发生时为空，**平时零常驻 token 消耗**）。

```markdown
## state
{{events}}
{{batch}}
Level {{level}} of {{win_levels}} | {{state}} | step {{step}} | actions used {{actions_used}}{{budget}}
Valid actions: {{valid}}
{{state_digest}}
{{continuity}}
{{revision}}
{{memory}}
{{notebook}}
The image shows the latest frame.
## reminder
In one `python` call, inspect only what `STATE DIGEST`/last delta do not already show, branch on the result, and call `submit_actions([...])` when ready.
Read the refreshed variables after acting.{{tags_hint}}
## nudge
You stopped without taking an action and the game is still running. In the next Python script, use existing tools or `memo`,
finish the needed check, and call `submit_actions` (even a 1-step probe) — another pure observation of the same board is not useful.
```

---

### 4.5 `EVOLUTION_SYSTEM_PROMPT` 与五项 Boundary Rules（`demo/arc_layered_extension.ts`）

#### A. 完整修改后 `EVOLUTION_SYSTEM_PROMPT`

```text
You are running an isolated, clean-context meta-evolution audit between task turns. You cannot take environment actions (submit_actions is disabled).
Your job is NOT merely to patch a single stuck step — it is to diagnose flaws in the solver's problem-solving method, executable tooling, and cognitive continuity, and materialize the lightest verified capability update so future decisions become systematically reliable.

Evidence-first reading order (CRITICAL):
1. Read Layer 1 FIRST: the immutable Atomic Evidence Ledger (preserved across RESETs with attempt_id, before_hash -> action -> after_hash, causal vs invariant changed_cells), state-conditioned causal summary, and Win-Anatomy Packet (on level_complete).
2. Read Layer 2 SECOND: Strategy Compliance vs Validity Audit (whether prior strategy/verify rules were actually followed or violated, voluntary_resets_since), Component Semantic Health & Utility (including probation/semantic_suspect/LOW_UTILITY signals and post_call_manual_rescans), Process profile (py_errors, timeouts, truncations, observe_limits, compacts), and recent decisions.

Meta-evolution loop (match scale to the bottleneck):
- Local / Tool scale (semantic_suspect, LOW_UTILITY tool, observation_offload, verify contradiction, or isolated tactical miss): anchor to concrete atomic step k, inspect/fix the L2/L3 @tool or memory+verify rule, and verify it with `trial_at(k, fn)` in the SAME `python_inspect` call.
- Strategic / Loop scale (level_complete, reset_churn, loop_brake, loop_goal_completed, stall, or after reframer): audit the four unknown dimensions (controllability conditioned on state_hash, resource/invariant HUD ledger, executable completion/progress metric, feasible subgoal path) and cross-level deltas, then update `orchestration` (LoopSpec), `[STRATEGY]`, or `skill`.

1. Diagnose the primary bottleneck along the scientific & engineering ladder:
   - Observation & tool offload (L1/L2): high observe_limits, py_errors, timeouts, or repeated manual grid scans without a compact, semantically verified L2 `state_tool`.
   - Controlled experimentation & falsification (L3/L4): premature RESET right after novel transitions, conflating observations across RESETs/preconditions, or asserting untested universal exclusions ("only X works") from single local state changes.
   - Executable strategy & completion gating (L4/L5): prose-only strategy cards without `LoopSpec` bindings (`state_tool`, `completion_check`, `reset_policy`, `anti_repeat_noop`), or confusing fixed HUD/border ticks with goal progress.
   - Cross-level semantic repair & curation: keeping `unbound` skills, stale `game`-scope memories, or `action_producing=0` tools whose outputs conflict with live transitions or fail to replace manual scans.

2. Carry the evolved method in ONE focused update (or ONE tightly coupled pair such as `state_tool` + binding `LoopSpec.state_tool`, or `completion_check` + `LoopSpec.completion_check`):
   - Executable L2/L3/L4 `@tool` (via `python_inspect`): include `# layer: L1..L5`, `# scope: game|level`, `# when:`, `# out/branch:`. Prefer compact, fast (<500ms), read-only board-state digests (`state_tool`) and progress/win checks (`completion_check`, allowed to return `{"done": False, "progress": None, ...}` when uncertain). Validate on recorded transitions via `trial_at(k, fn)` before finishing.
   - Outer Loop & Executable Strategy Contract (`orchestration` via `reflect_component`, <= 800 chars): bind `goal`, `state_tool`, `completion_check`, `method`, `reset_policy` (`"confirm_only"` when premature RESETs hurt), `anti_repeat_noop`, `max_iterations`, `max_actions_per_pass`, `no_progress_after`, `max_batch`, `mode`, `handoff`, `reframe_after_failures`.
   - Structured Working Hypothesis (`memory` layer='L4', scope='level', <= 900 chars): keep ONE concise `[STRATEGY]` card with:
     * Confirmed (step-anchored facts) / Unknowns (4 dimensions);
     * Goal & Progress (linked to `completion_check` or 2 competing goal hypotheses);
     * Subgoals & Next Discriminating Probe (same precondition state_hash + falsifier).
     NEVER write untested universal exclusions ("only X works"). Move durable invariants to scoped L3 `memory` with `verify`.
   - Reusable Skill (`skill`, <= 4000 chars) & L5 Prompt (`prompt`, <= 600 chars): keep coordinate-free; ensure every active skill explicitly binds to verified `@tool`s (`unbound` skills are hidden from play).
   - Specialist Subagent (`subagent`, <= 1500 chars) or `work/model.py`: author `work/model.py` ONLY when repeated forward predictions across turns warrant it.

3. Strict Compliance & Anti-Rewrite Discipline:
   - Check Compliance vs Validity BEFORE editing `[STRATEGY]`: if the previous card was ignored (`compliance_violations > 0` or `voluntary_resets >= 2`) or rewritten >=2 times on this level without new states, STOP rewriting prose cards! Instead bind `LoopSpec` executable guards (`reset_policy`, `state_tool`, `completion_check`), retire/demote conflicting `unbound`/`probation` skills or `semantic_suspect` tools, or steer to `consult("reframer")`.
   - Prompt & Skill circuit-breaker: at most 1 L5 Prompt (<= 400 chars for scope='game') and 1-2 L4 Skills, revised at most 2x per level.
   - Cross-level curation: when a carried tool/memory/skill is flagged `[PROBATION]`/`[SEMANTIC_SUSPECT]`/`[LOW_UTILITY]`, fix its preconditions/logic with `trial_at` or `demote`/`retire` it immediately — never leave broken components active.

Contracts: set `scope=level|game`, `layer=L1..L5`, and `when:` on every component. Return control promptly once the highest-priority gap is resolved and verified by ending with `finish_evolution(decision='evolved'|'no_change', note='one concise line')`.
```

#### B. 五项核心 Boundary Rules 精确提示正文（`demo/arc_layered_extension.ts`）

1. **`LEVEL_COMPLETE`（替代原浅层总结规则）**：
```text
Boundary rule (LEVEL_COMPLETE): Read the Win-Anatomy Packet in Layer 1 first (final 5 atomic transitions, winning animation summary, excluded invariant HUD regions, and monotonic feature candidates). Use at most 1 python_inspect call (0 if the packet already suffices) to verify a causal completion/progress invariant across the solved level. Then PRIORITIZE executable consolidation:
1) Author or refine a coordinate-free scope='game' L3/L4 `completion_check` / `progress_metric` @tool (tested via trial_at on pre-win and final win steps) and bind it to `orchestration` (`completion_check: <name>`);
2) Generalize verified mechanics/state digest into a scope='game' @tool, verified L3 memory+verify, or tool-bound Skill; retire level-only hacks;
3) Choose `no_change` ONLY if active game-scope `completion_check` and state tools already hold cleanly on the solved final transition. Call finish_evolution once verified.
```

2. **`RESET_CHURN`（新增）**：
```text
Boundary rule (RESET_CHURN): Repeated voluntary RESETs without progress occurred while earlier breakthrough transitions may exist in the Atomic Evidence Ledger. Identify (a) any stale/unbound skill or unverified L4 prose driving resets, and (b) the highest-information post-transition state before resets began. Retire/demote conflicting skills or quarantined prose, set `LoopSpec.reset_policy = "confirm_only"` if needed, and anchor the next hypothesis to probes from the post-transition state (using `checkpoint_plan` if reachable within budget).
```

3. **`OBSERVATION_OFFLOAD`（新增）**：
```text
Boundary rule (OBSERVATION_OFFLOAD): Repeated similar observation scripts, py_errors, or truncations occurred without an active L2 `state_tool`. Consolidate the repeated board queries into ONE fast (<500ms), zero-arg, read-only L2 `@tool` returning a compact dict (<=300 chars) of key entities/counts/phase indicators, verify it via `trial_at(k, fn)` on >=2 recorded steps, and bind `state_tool: <name>` in `orchestration` so every turn receives `STATE DIGEST` automatically.
```

4. **`SEMANTIC_DRIFT`（新增）**：
```text
Boundary rule (SEMANTIC_DRIFT): Carried game-scope components (`semantic_suspect`, `LOW_UTILITY`, or `probation` drift) failed semantic sanity checks or produced `action_producing=0` without reducing manual re-scans. Inspect the component source against current-level `Atomic Evidence Ledger` and `structuralDelta`; either repair its logic and prove non-trivial accuracy via `trial_at`, or `demote`/`retire` it so it stops polluting the live state context.
```

5. **`FAST_REPAIR`（超时后降级单轮止血规则，新增）**：
```text
Boundary rule (FAST_REPAIR): The previous evolution timed out. You have ONE round and reduced latency budget. Do NOT inspect full grids or rewrite long strategy prose. Pick the SINGLE highest-leverage repair (e.g., `retire`/`demote` a `semantic_suspect`/`LOW_UTILITY` tool, `quarantined` strategy, or conflicting `unbound` skill, OR tighten `orchestration`), execute it with `finish_evolution` in this single turn.
```

---

### 4.6 内置 `reframer` 系统提示（`demo/arc_layered_extension.ts` `consultTool`）

> 替换 [arc_layered_extension.ts:1795-1796](../../demo/arc_layered_extension.ts#L1795-L1796) 的 `reframer` system prompt：

```text
You are a clean-context scientific reframer diagnosing why a turn-based puzzle solver is stalled, oscillating on entity interpretations, or hitting repeated observe/surprise limits.
Strict epistemic rules:
1. Condition every claim on precondition `state_hash` and `attempt_id`: NEVER conflate observations from different precondition states (e.g., before vs after RESET).
2. Separate local element state consumption (an object changed appearance/disappeared after interaction) from global affordance loss or mechanism failure.
3. Audit entity representation & tooling: check whether assumed object roles or active `@tool` outputs conflict with raw atomic transitions or invariant HUD ticks.

Output format (strictly <= 220 words, cite step numbers and hashes):
- Competing Hypotheses: TWO mutually exclusive hypotheses covering (a) entity role / representation or tool mismatch, (b) alternative causal mechanism, or (c) missing win/progress criterion.
- Next Discriminating Probe: ONE 1-step single-variable action from the SAME current (or checkpoint-reachable) precondition state, specifying `expect=` and what observation falsifies Hypothesis 1 vs Hypothesis 2.
```

---

## 第五章 Wave 1–4 完整测试用例清单

> 所有测试遵循零费用本地测试规范（Node `--experimental-transform-types --test --test-concurrency=1` + `pytest` + scripted/mock `arc-thin-smoke` / layered smoke），全部断言仅检验领域无关的通用机制与负例恢复。

### 5.1 Wave 1 测试用例清单（12 项：上下文稳态 + Reasoning 投影 + Kernel 软超时持久化）

| ID | 类型 | 覆盖问题 | 场景与输入 | 预期断言（含负例/边界） |
| --- | --- | --- | --- | --- |
| **W1-01** | 单测 | `#3` | 构造已结算的 assistant 消息含 `thinkingSignature: "reasoning"`（Qwen 格式）与 `"thought"`，provider 设为第三方非 `az` 路由 | `SettledReasoningProjection` 正确归类为 `plaintext` 并剥离历史轮次，`removedChars > 0`；不受 `az` 硬编码阻塞 |
| **W1-02** | 单测 (负例) | `#3` | 构造含 `signature` / `encrypted_content` / `redacted: true` 的 `thinking` 块，以及最近 2 个完整交互窗口内的明文思考块 | 加密/签名块与最近保护窗口内思考块**100% 原样保留**（`removedChars == 0`） |
| **W1-03** | 单测 | `#3` | 模拟连续 3 轮出现未知字段名明文思考块导致 `detectedChars > 16000 && removedChars === 0` | 日志写出 `reasoning_projection_noop` 告警事件，不再静默失败 |
| **W1-04** | 单测 | `#2, #14` | `calibratedRatio` 先遇到 1 轮高估计比例（`2.1`），随后连续 6 轮推理投影生效使真实比例降至 `1.15` | 对称滑动窗口中位数使 `ratio` 从高位平滑回落至 `<= 1.35`，不锁死在高位 |
| **W1-05** | 单测 | `#2, #14` | 同一 segment 内消息流首次超过 `triggerThreshold`，触发 compact 后继续追加 2 轮短消息 | 触发后推进 `compactedCutIndex`，且冷却期内（`< minDecisionsBetweenCompacts` 且未超硬窗）**不重复触发 compact**（单段从 12 次降为 1 次） |
| **W1-06** | 单测 | `#2, #9, #14` | `harnessProfile=true` 下执行 compact：存在 Top-3 原子转移、当前 `stateHash` 的 2 个无效点击、以及 2 条工具调用结果 | `ContinuitySnapshot` 完整保留 `topAtomicTransitions`、`currentStateKnownNoops` 和 `pinnedToolEvidence`；不再生成空摘要 |
| **W1-07** | 单测 | `#5, #13` | Python cell 运行 `while True: pass` 超过 `softTimeoutMs`（测试设 `300ms`），且此前 cell 已定义变量 `x = 42` 与函数 `helper()` | 捕获 `CellTimeoutError` 返回 error 文本，`kernelRestarted === false`；**紧接着下一 cell 访问 `x` 和 `helper()` 依然存活** |
| **W1-08** | 单测 (降级) | `#5` | 模拟不可中断阻塞触发 `hardGraceMs` 后 `os._exit(0)` 硬重启，重启前 `memo["progress"] = [1, 2]` 且存在 `work/lib/scanner.py` | 新进程自动启动并恢复 `memo["progress"] == [1, 2]` 且重挂载 `scanner`，首行输出 `[kernel recovered: ...]` |
| **W1-09** | 单测 | `#5` | 脚本读取 `history[-1].step`、`history[0].level`、`history[-1].grid`、`last_transition.changed_cells`、`last_transition.after_hash` | 全部属性只读访问正确返回对应 `frame` / `result` 值，零 `AttributeError` |
| **W1-10** | 单测 | `#5` | 脚本先 `print("A" * 6000)`，再调用 `submit_actions("UP")` 并设置 `result = {"key": "critical"}` | 触发 `truncated=true`，但 `SmartOutputBudget` 完整保留结尾 `result`、`[env]` 行与关键截断说明，未丢失控制信号 |
| **W1-11** | 单测 (负例) | `#5` | 调用 `submit_actions("UP", expect="bad")`（非法 `expect` 类型） | 在调用任何 `/action` 前立刻抛出带示例说明的 `ValueError`，**`actions_used` 增量 = 0** |
| **W1-12** | Smoke | `#2, #3, #5, #14` | 运行 scripted provider + mock ARC 50 步长会话（含 Qwen `"reasoning"` 块、1 次软超时、触发 1 次 compact） | 全链路走通：`kernelRestarted == 0`，`compact <= 2`，compact 后下一轮上下文仍包含 `PinnedToolEvidence` |

---

### 5.2 Wave 2 测试用例清单（12 项：组件准入 + 跨关语义校验 + Evolution 效果与容灾）

| ID | 类型 | 覆盖问题 | 场景与输入 | 预期断言（含负例/边界） |
| --- | --- | --- | --- | --- |
| **W2-01** | 单测 | `#1` | 注册 `skill` v1（含 `RESET` 文本）且无匹配 tool（`binding_state = "unbound"`） | `ACTIVE HARNESS` 主面板与 `METHOD` 行均**不包含**该 skill；仅 `harness.overview()` 可查到且标 `[UNBOUND]` |
| **W2-02** | 单测 | `#1` | 上关 skill 建议 `RESET`，当前关 `LoopSpec.reset_policy = "confirm_only"` 或 L4 含反重置约束 | 冲突检测器自动将旧 skill 标为 `dormant` 并记 `skill_superseded` 日志 |
| **W2-03** | 单测 | `#10, #11` | `scope="game"` 的 `tool`、`memory`、`skill` 在 `level_changed` 后进入 Level 2 | 三者状态全部转为 `probation`，`ACTIVE HARNESS` 对 memory 渲染 `[PROVISIONAL_ON_L2]`，对 skill 暂停注入 `METHOD` |
| **W2-04** | 单测 | `#10` | 跨关工具在 Level 2 返回 `None`/`{}`，或源码硬编码符号 `9` 而 `structuralDelta.after.symbols` 不含 `9`，或在不同 `stateHash` 上连续返回相同值 | 语义健康检查输出 `verdict = "semantic_suspect"`，停止自动内联，面板显示 `[SEMANTIC_SUSPECT: ...]` 并入演化修复队列 |
| **W2-05** | 单测 | `#11` | 跨关 `game`-scope memory 带 `verify` 规则：场景 A 在 L2 连持 2 步、场景 B 在 L2 第 1 步即反例 | A 升为 `confirmed`；B 立即转为 `contradicted` 并从 `ACTIVE HARNESS` 隐藏正文 |
| **W2-06** | 单测 | `#8` | L4 策略卡更新后分别遭遇：① 1 次 `verify` 失败；② 2 次主动 `RESET`；③ 8 步 0 新状态；④ 2 次 `SURPRISE` | 四种情境均触发 `status = "quarantined"`，正文隐藏为单行 `[QUARANTINED STRATEGY ...]`，并解除对 `strategy_readiness` 的阻塞 |
| **W2-07** | 单测 | `#8` | 策略 `verify` 规则在 `submit_actions` 中失败 | 当次工具返回文本末尾包含 `[VERIFY VIOLATION: ...]` 内联警告，不再静默仅写日志 |
| **W2-08** | 单测 | `#8` | Evolution 在同一关因 `complianceViolations > 0` 连续重写 L4 策略卡第 3 次（前 2 版均未带来新状态） | 触发策略重写熔断，`reflect_component` 拒绝纯 prose 改写并提示转为绑定 `LoopSpec` 护栏或下线冲突组件 |
| **W2-09** | 单测 | `#17` | 某只读工具累计调用 4 次均 `ok=true` 且 `action_producing=0`，同时其中 2 次同轮后续仍执行手工全盘扫描（`post_call_manual_rescans=2`） | 组件统计触发 `[LOW_UTILITY / NEEDS_SEMANTIC_FIX]` 标记并推送 `semantic_drift` 演化任务 |
| **W2-10** | 单测 | `#12` | `runBoundaryEvolution` 模拟超时抛错且 `mutations.length == 0` | `correctiveCommitted` **保持不变（不扣配额）**，`timeoutsThisLevel == 1`，`cooldownUntilStep == step + 4`，`degradedFastRepairNext == true` |
| **W2-11** | 单测 | `#12` | 承接 W2-10 的下一演化触发，以及连续第 2 次超时情境 | 首次重试以 `mode = "fast_repair"`（`maxRounds=1`, 精简 Dossier）运行；连续 2 次超时后 `taskEmergencyDemoteEnabled = true`，允许 Task Agent 直接 `demote/retire` 坏工具 |
| **W2-12** | 单测 (负例) | `#12` | `runBoundaryEvolution` 正常调用 `finish_evolution(decision="no_change")` 完成 | `correctiveCommitted` **正确递增 +1**，边界单次锁更新（防正常完成路径无限重复触发） |

---

### 5.3 Wave 3 测试用例清单（14 项：策略-Loop 合约 + Discovery Latch + 跨 RESET 原子账本 + 过关深挖 + Checkpoint）

| ID | 类型 | 覆盖问题 | 场景与输入 | 预期断言（含负例/边界） |
| --- | --- | --- | --- | --- |
| **W3-01** | 单测 | `#4` | 动作 `s5` 首次产生 `new_interior=true, causal_changed_cells=18` | `DiscoveryLatch` 激活（`followups_from_after == 0`），`deriveOrchestration` 立即切换至 `ORCHESTRATION [EXPLOIT]` 并输出 `DISCOVERY LATCH` 提示 |
| **W3-02** | 单测 | `#4` | 承接 W3-01，`followups_from_after == 0` 且非 `GAME_OVER`，Agent 直接调用 `submit_actions("RESET")` | `RESET` 被暂停，**不发送给桥接器、不扣动作预算**，返回纯事实提示要求先探测或传 `confirm_reset=True` |
| **W3-03** | 单测 (负例) | `#4` | 承接 W3-01，① Agent 传入 `confirm_reset=True`；或 ② 先执行 1 步探针使 `followups_from_after == 1` 后再 RESET；或 ③ 状态为 `GAME_OVER` | 三种情况下的 `RESET` **均无条件放行**，防止死胡同锁死 |
| **W3-04** | 单测 | `#4, #8` | `s9` 产生高变化量突破后，执行 `RESET` 并再走 3 步无效操作，随后触发 Evolution | 本关 `atomicEvidence` 仍完整保留 `s9`；`dualAudit` 优先分配 `Layer 1` 预算将 `s9` 原子转移置顶在 Dossier 中 |
| **W3-05** | 单测 | `#4` | 同一动作名在 `S0`（RESET 前后）产生 `0` 变化，在 `S1` 产生 `24` 变化 | `_causal_briefing` 按 `(before_hash_short, action)` 分别汇报 `S0` 与 `S1` 下的统计，**不混叠平均值** |
| **W3-06** | 单测 | `#9, #15` | 3 个不同动作均导致左上角固定 2-cell 边框刷新，其中 2 个动作内部区域 0 变化 | `ActionInvariantMask` 识别固定边框 tile；无效动作汇报 `causal_changed_cells=0, invariant_changed_cells=2`，`gameplay_changed == false` |
| **W3-07** | 单测 | `#9` | `LoopSpec.anti_repeat_noop = true`，在状态 `H1` 已验证 `MOUSE(3,4)` `causal_changed_cells=0`，再次请求同动作 | ① 不传 `force=True` 时零预算短路返回；② 传 `force=True` 时真实放行（负例） |
| **W3-08** | 单测 | `#7` | 连续 3 个决策周期运行结构相似的纯观测脚本且本关无活跃 L2 `state_tool` | 触发 `ObservationClusterSignal` 与 `observation_offload` 边界演化 |
| **W3-09** | 单测 | `#6, #10` | 绑定 `LoopSpec.state_tool = "board_digest"`：① 工具 `active/pass`；② 工具被标 `semantic_suspect` | ① 每次动作后自动执行并内联 `STATE DIGEST` 到 `{{state_digest}}`；② 一旦标 `semantic_suspect` 立即停止自动内联 |
| **W3-10** | 单测 | `#4` | `LoopSpec` 绑定无效/未解析的 `state_tool` 或 `completion_check` | `refreshLoopBinding` 落回 `binding_state = "invalid_fallback"`，保留上一有效编译图而不崩溃 |
| **W3-11** | 单测 | `#15` | 模拟完成关卡，倒数 5 步含 2-cell 边框变化及非背景分量数递减（`4 -> 3 -> 2 -> 0`） | `WinAnatomyPacket` 正确剔除边框噪声，在 `monotonicFeatureCandidates` 中识别单调递减特征并置入 `level_complete` Dossier 首位 |
| **W3-12** | 单测 | `#4` | L1 有边 `S0 -> S1 -> S2`，L2 同样哈希有边但当前处于 L2；查询 `checkpoint_plan(S1, allow_reset=True)` | `_edges` 严格按当前关隔离；从 `S2` 出发正确规划 `["RESET", ...S0->S1动作]` 并精确计算 `cost` |
| **W3-13** | 单测 (负例) | `#4` | 当前剩余预算 `budget_left = 2`，而 `checkpoint_plan` 需要 `cost = 3` | 返回 `reachable=True, affordable=False`，不自动执行，交由 Agent 放弃重放 |
| **W3-14** | 单测 | `#4, #8` | 执行 `submit_actions(plan, replay_prefix=True)`：① 确定性正常到达；② 中途实际 `after_hash` 偏离历史记录 | ① 正常不计入 `voluntary_resets_since` / `reset_churn`；② 偏离时立刻停批报 `REPLAY_DIVERGENCE` |

---

### 5.4 Wave 4 测试用例清单（7 项：认知抖动检测与 Reframer 主动置顶/兜底）

| ID | 类型 | 覆盖问题 | 场景与输入 | 预期断言（含负例/边界） |
| --- | --- | --- | --- | --- |
| **W4-01** | 单测 | `#16, #13` | 连续 2 个动作周期触发 `observe_limit` | `EpistemicInstabilitySignal.triggered == true`，原因含 `consecutive_observe_limits` |
| **W4-02** | 单测 | `#16, #17` | 同一关内出现 `>= 2` 次“调完工具后同轮仍手工重扫 `segmentation`” | 触发 `tool_vs_manual_rescan_conflict` 不稳定信号 |
| **W4-03** | 单测 | `#16` | `epistemic_instability` 首次触发 | `ACTIVE HARNESS` **第 1 行**置顶 `REFRAME RECOMMENDED: call consult("reframer", ...)`，无关 `skill` 被降序或抑制 |
| **W4-04** | 单测 (负例) | `#16` | 置顶提示后，Agent 在该轮主动调用了 `consult("reframer", ...)` | 周期结束时**不触发**宿主自动代发（不重复消耗 `consult` 预算） |
| **W4-05** | 单测 | `#16, #13` | 置顶提示后，Agent 未调用 `consult` 且下一周期再次撞 `observe_limit` | 宿主在 `agent_before_settle`/周期边界自动触发 1 次只读同模型 `reframer`，下轮状态注入 `HOST REFRAMER BRIEFING` |
| **W4-06** | 单测 (边界) | `#16` | 本关 `consultsByLevel` 已达 `2/2` 或宿主自动触发已达 `maxHostAutoConsultsPerLevel=1` | 严格遵守配额上限，不再自动发起额外 `consult` |
| **W4-07** | 单测 (容灾) | `#16` | 宿主自动 `reframer` 调用遇网络超时/错误 | 记录失败日志并优雅返回，**不抛出未捕获异常阻断主任务继续运行** |

### 5.5 零费用本地验证命令（供各 Wave 实施时使用）

- TypeScript 单测（`PYTHONPATH=src`，在目标工作树根目录）：
  `node --experimental-transform-types --test --test-concurrency=1 tests/arc_layered_extension.test.ts`
  `node --experimental-transform-types --test --test-concurrency=1 tests/arc_layered_python.test.ts`
  `node --experimental-transform-types --test --test-concurrency=1 tests/arc_layered_reasoning.test.ts`
  `node --experimental-transform-types --test --test-concurrency=1 tests/layered_loop.test.ts`
- Scripted 全链路 smoke：
  `python -m autoresearch_pi.cli arc-thin-smoke --root runs/<new>`（若涉及共享 thin 路径）及使用 `tools/arc_layered_smoke_provider.ts` 的 layered scripted smoke。

---

## 第六章 运行前实验协议、四层证据边界与延后待办关联

### 6.1 运行前对照实验协议（按 Wave 单主因素消融）

| 协议维度 | 规格约定 |
| --- | --- |
| **目标证据层级** | 当前阶段产出为设计规格，全部处于**未验证**；实施每个 Wave 后依次完成 **功能正确 → 全链路可达 →（获批预算后）自主采用与净收益** |
| **主要变量与比较器** | 基线：`codex/qwen27b-cognitive-harness@fd569ea`；实验组按 **Baseline → +Wave 1 → +Wave 2 → +Wave 3 → +Wave 4** 逐波单主因素递增对照（禁止 4 个 Wave 一次性无消融上线） |
| **模型与配置** | 第三方机器实测一致的 Qwen 27B（`config/arc-layered-real-az-qwen27b.json` 及第三方兼容 OpenAI-completions 路由，`thinking=medium`） |
| **任务集与反过拟合** | 1 个曾暴露上述 17 项问题的原目标游戏 + 至少 **1–2 个未见 held-out 游戏**，动作与时间上限按单次授权预算对齐 |
| **核心观测指标** | 1) **任务**：过关数、有效推进步数、主动 RESET 占比；<br>2) **上下文/Kernel（Wave 1）**：`compact_count`、单 segment 最高 compact、`reasoning_removed_chars`、`kernel_restarts`、`py_errors`、`truncated`、`observe_limits`；<br>3) **组件与自进化（Wave 2–4）**：`unbound` 抑制数、`semantic_suspect` 发现与修复率、策略隔离次数、演化超时损失率、L2 `state_tool` / `completion_check` 创建与决策效用、`reframer` 触发后 10 步内新状态率；<br>4) **总成本**：父 + Evolution + Consult 的总 input/output/reasoning/cache tokens 与墙钟耗时 |
| **推翻/回退条件** | 任一 Wave 若在相同预算下导致总 token 显著恶化（>+20% 且无过关/推进增益）、或新引入的机制出现高误杀（如错误隔离有效策略卡导致进展低于基线），立刻定位断点或撤下该波特性 |

### 6.2 四层证据状态表

| 证据层级 | 当前状态 | Provider / Environment | 说明与声明边界 |
| --- | --- | --- | --- |
| **功能正确** | **未验证** | 待定（Node test + pytest） | 本轮仅交付设计方案与规格，尚未修改运行时代码或运行单测 |
| **全链路可达** | **未验证** | 待定（生产 Pi + Kernel + mock ARC + scripted provider） | 待各 Wave 代码合入后执行全链路 smoke 校验 |
| **自主采用** | **未验证** | 待定（真实 Qwen 27B + 官方/benchmark ARC） | 需普通运行观测：工具沉淀、跨关语义修复、`confirm_reset` 响应与 `reframer` 自主调用 |
| **净收益** | **未验证** | 待定（独立重复对照实验） | 需逐 Wave 单主因素对照证明关卡推进与父子总成本净收益 |

### 6.3 交付决定与关联延后待办

- **交付决定**：当前交付物为**纯架构设计文档**（`设计` 状态），不声明任何代码修改、接线验证、模型自主采用或性能净收益。
- **关联 [延后研究待办](../deferred-research-todos.md)**：
  - **待办 D（跨折叠/压缩认知连续性）**：直接对应 Wave 1 的 `ReasoningProjectionAdapter`、持久化 `CompactionWatermark` 与 `ContinuitySnapshot`（以及 Wave 3 的突破轮保护与跨 RESET 原子账本）；
  - **待办 B / C（自主采用与父子总成本净收益）**：直接对应 Wave 2–4 的 `unbound` 隔离、跨关 `probation` 语义修复、重复观测沉淀 `state_tool`、`WinAnatomyPacket` 产出 `completion_check` 以及宿主辅助 `reframer`。上述待办项均保持**开放状态**，待真实对照实验产生可靠证据后再更新状态。
