# 自进化工程现状、断点、复现记录与分类治理方案（完整合并版）

2026-12-30 · 分支 `tesla-pure-meta` · 静态核对 `e4514cf`–`650fec7`（含 `4c7a8e1` `adaptHandoff` 解门控）及审查时工作树 · Windows · 主审 Frontier `cognitive_pi`

> **范围说明**：本报告合并了**全链路静态源码深审**（覆盖内核、控制面、工作流 VM、CodeAct、沙箱与原未审计的 D1 调度/结算轴）与 **8 组本地真实 Pi 1.10.0 运行诊断复现**（`MockSSEServer` + `MockTask`），并横向核对了 Frontier `host_serve`、CL-Bench `qwen_cognitive`、ARC `thin/native` 与 `layered` 之间的差异。结论针对**单任务内在线自进化**；跨任务迁移、长程认知质量、真实模型自主采用和算力净节省均**尚未经过真实 provider 对照验证**。
>
> **标签约定**：
> - **证据等级**：`[静态+复现双证]`（静态代码链路与本地 Pi 运行同时证实）、`[已复现]`（本地 Pi 诊断日志实测）、`[静态核实]`（精确至源码行号）、`[待验证]`（需真实模型对照运行判断）。
> - **问题性质**：`[工程实现]`（设计意图成立，代码写错/漏传/配置错误/疏忽，可局部直接修复）、`[混合：设计+实现]`（表面为局部 Bug，但根因纠缠底层契约/模型耦合，只打补丁会复发）、`[架构/设计]`（职责划分、抽象边界、算法原理或实验口径存在结构性缺陷，须先定案再改代码）。

---

## 总体判断

**当前工程已建成相当完备的运行时自修改执行基础设施，能在一个任务内修改执行方式、把部分修改交给下一轮任务，并按声明条件自动恢复；但支撑“修改是否有效、是否值得保留、下轮该往哪进化”的事实采集、判决算法、信用归因、生产隔离与长程认知协同存在系统性断口。**

最紧迫的风险在于：**部分反馈机制已经能够自动影响组件去留、回滚退役和后续进化方向，而它们所依赖的事实与公式本身存在误判**——真实 Pi 诊断中，工具在创建当轮的试用满足了正式采用条件，观察器报告结果就直接获得了干预信用，评测器抛异常和当轮无提交被算作候选权威失败；开启层级学习时，完全未调用过的工具也拿到了满分正奖励；同时在 Linux 默认 `bwrap` 隔离下，`.harness_tools` 被只读挂载导致导出库静默全空。

### 成熟度与问题性质分布矩阵

| 维度 | 成熟度判断 | `[工程实现]` | `[混合：设计+实现]` | `[架构/设计]` | 核心定性 |
| --- | :---: | :---: | :---: | :---: | --- |
| **一、自进化系统底座** | 较高 | ~45% | ~15% | ~40% | 工程债、多轨历史包袱与状态口径分歧并重 |
| **二、自进化流程与 I/O** | 中高 | ~45% | ~20% | ~35% | 能走通闭环，但实现断链多且双通道/职责边界分裂 |
| **三、自进化策略算法** | 中等偏弱 | ~30% | ~25% | ~45% | 最重硬伤在触发冷启动、谓词语义与因果信用归因设计 |
| **四、长程任务认知一致性** | 中等 | ~30% | ~15% | ~55% | 本质是全局预算、压缩战略与论证图谱设计缺失 |
| **五、CodeAct 范式机制** | 执行较强 / 转化偏弱 | ~50% | ~15% | ~35% | 近期生产雷（`bwrap`/跨端缓存）多属实现，长期瓶颈在执行基底割裂 |
| **六、效果评估与实验口径** | 较弱 | — | — | — | 调用/采用/干预/贡献/净收益混同，缺跨臂比较器且配置混杂 |

```mermaid
flowchart LR
    A[真实任务瓶颈] --> B[识别进化机会]
    B --> C[创造能力]
    C --> D[发布与校验]
    D --> E[挂载与执行]
    E --> F[结果送达并被消费]
    F --> G[改变任务行动]
    G --> H[改善结果或降低总成本]
    H --> I[可信信用反馈]
    I --> B

    style B fill:#fff1cc,stroke:#c58b19
    style C fill:#fff1cc,stroke:#c58b19
    style D fill:#fce1df,stroke:#c54c42
    style E fill:#dcefe3,stroke:#398457
    style F fill:#fce1df,stroke:#c54c42
    style G fill:#fce1df,stroke:#c54c42
    style H fill:#fff1cc,stroke:#c58b19
    style I fill:#fce1df,stroke:#c54c42
```

*(绿色：执行能力较扎实；黄色：强依赖 Agent 行为与实验条件；红色：已发现事实缺失、判决失真或重要归因断口。)*

---

## 一、自进化系统底座

### 1.1 分层架构与 L1–L5 × 6 载体模型

工程以 [packages/cognitive-harness/src/index.ts](../../packages/cognitive-harness/src/index.ts) 为统一内核，`createSelfEvolutionSystem`（[kernel_runtime.ts](../../packages/cognitive-harness/src/kernel/kernel_runtime.ts#L107)）在运行目录内装配事件日志（[event_log.ts](../../packages/cognitive-harness/src/kernel/event_log.ts)）、事实账本、片段索引、连续性状态、版本化组件库（[arc_layered_components.ts](../../packages/cognitive-harness/src/arc_layered_components.ts)）、控制面（[control_plane.ts](../../packages/cognitive-harness/src/kernel/control_plane.ts)）、发布校验（[evolution_gate.ts](../../packages/cognitive-harness/src/kernel/evolution_gate.ts)）、验证窗口（[trial_controller.ts](../../packages/cognitive-harness/src/kernel/trial_controller.ts)）以及 QuickJS 编排 VM（[workflow_runtime.ts](../../packages/cognitive-harness/src/kernel/workflow_runtime.ts)、[layered_orchestration_worker.ts](../../packages/cognitive-harness/src/layered_orchestration_worker.ts)）。

```mermaid
flowchart TD
    A[任务环境与评测器] --> B[领域适配器 DomainAdapter]
    B --> C["Pi Host (host_pi.ts)"]
    C --> D[TASK 任务 Agent]
    C --> E[ADAPT 自进化 Agent]
    D --> F["reflect_component / @tool"]
    E --> F
    F --> G[EvolutionGate + DryRunVerifier]
    G --> H[LayeredComponents 版本库]
    H --> I[运行时挂载 / 自动绑定 / Workflow VM]
    I --> D
    D --> J[任务行动与候选提交]
    J --> A
    B --> K[EventLog 与单元结算]
    K --> L[Continuity / WorldState / TaskState / ExperimentLedger]
    K --> M[TrialController 验证与回滚]
    K --> N[PolicyEngine / MWLE / EvolutionEconomics]
    L --> C
    M --> H
    N --> E
```

认知层标记“想改善什么”，载体标记“拿什么实现”，两者存在默认映射，发布时还能受允许层和允许载体约束（[capability_model.ts](../../packages/cognitive-harness/src/capability_model.ts#L34)）。

| 层 | 主要目标 | 默认载体与实际进入任务的位置 |
| --- | --- | --- |
| **L1** | 减少重复计算，增加观测和本地检验能力 | `tool`：显式调用、`.harness_tools` 导入、自动观察（`sensor`/`digest`/`checker`）或提交前守卫（`preflight`/`invariant`） |
| **L2** | 保存状态、约束、反证和进展 | `memory`：摘要索引、按需读取、条件注入及可选 `check:tool:<name>` 自动校验 |
| **L3** | 固化流程、方法和执行约束 | `skill`、`prompt`：按需读取、`when=` 条件匹配、工作流挂载或常驻上下文 |
| **L4** | 改变实验设计或获取独立意见 | `subagent`：同模型 `consult`，可用只读验证或隔离目录 |
| **L5** | 调整解题步骤、资源与审视节奏 | `orchestration`：声明式 JSON 控制、`loop-policy-ts-v1` 或 `workflow-ts-v1` 工作流钩子 |

### 1.2 工程中并存的多套运行路径

| 入口 | 实际承担的职责 | 与主路径的核心差别及审查影响 |
| --- | --- | --- |
| **Frontier `cognitive_pi`（主路径）** | Python runner 负责候选、评测、预算与 Pi RPC；`pi_extension.ts` 提供领域适配、工作区和提交契约；`installPiHost` 把组件、工具、状态、审视和回执接到 Pi | 本报告主审路径。TASK 与原生 ADAPT 复用同一 Pi 会话，不同阶段切换提示、工具与可见历史；默认 `pure_meta`、unified compact dossier、`enable_python_tool=false`、禁用 Pi 原生压缩 |
| **Frontier `runtime.ts --serve`** | 由另一套算法驱动 `host_serve.ts`，维护独立模型请求、历史压缩与工作流执行逻辑 | 缺 `beforeSubmit`、异步作业、`task_state`、`experiment_ledger`、`evolution_economics` 与 compact dossier；唯独调用了 `context_compiler`/`semantic_compaction`。该路径结论不可直接外推到 Pi |
| **CL-Bench `qwen_cognitive`** | 共享 Pi Host，以实例完成和下一条查询为边界；Python 端经 `/_cognitive_adapt` 进入命令式审视 | 固定使用 legacy dossier，无数值评分，未设 `same_scope_local_only`。工具、回执来源与跨实例行为需按 CL 适配器单独解释 |
| **ARC `thin/native` 与 `layered`** | `thin/native` 有独立 Pi 扩展、SelfRoot、Python 会话、组件绑定和工作集；`layered` 另有 `CognitiveCore`、边界审视及独立 trial | 两者未接入 `kernel_runtime.ts`。计算单位、切换时机和采用定义与 Frontier 不可互推 |

入口位置：[消融启动器](../../tools/run_core_ablations.py#L124)、[Frontier Pi 装配](../../integrations/frontier_engineering/pi_extension.ts#L688)、[Frontier Serve 驱动](../../integrations/frontier_engineering/algorithm.py)、[CL-Bench 实例边界](../../integrations/continual_learning_bench/qwen_cognitive/system.py#L527)、[CL-Bench 适配](../../integrations/continual_learning_bench/extension.ts#L138)、[ARC native](../../demo/arc_thin_native_runtime.ts#L851)、[ARC layered](../../demo/arc_layered_extension.ts#L3017)。

**ARC 两条路径的独立机制**：`thin` 在 native、非 control 且未禁用时由 SelfRoot 持有进化循环，旧 ledger、critic、refiner 组合受专门开关控制；开启 `ARC_THIN_CORE` 时代码有每 6 次 TASK 请求一次的兜底、按缺口路由和动作检查点，反射写入默认限进化阶段；Python 会话有检查点和绑定回执，定义留在会话里与成功挂载可区分。`layered` 从环境动作批次提取反馈，维护轨迹折叠、阶段状态、停滞或反证等边界与独立试验。详见 [thin 开关](../../demo/arc_thin_extension.ts#L283)、[SelfRoot 调度](../../demo/arc_thin_extension.ts#L896)、[会话发布](../../demo/arc_thin_native_runtime.ts#L867)、[layered 试验](../../demo/arc_layered_extension.ts#L2265)。

### 1.3 组件存储、事务与作用域生命周期

- **存储布局**：`<root>/HEAD.json`、`<root>/<kind>/<name>/v<N>.json`（SHA-256 哈希、父版本与判决）、`stats.json`、`lineage.json` 以及 `<root>/../refinements.jsonl`。
- **事务模型**：`transaction()`（[arc_layered_components.ts](../../packages/cognitive-harness/src/arc_layered_components.ts#L231)）将 `this.root` 全量 `cpSync` 到 `.staging-<uuid>`，执行回调后再以 `renameSync` 交换目录；恢复历史内容会产生新版本（[恢复实现](../../packages/cognitive-harness/src/arc_layered_components.ts#L607)）。Pi 普通反射则是**逐次提交**而非审视级事务。
- **作用域映射**：内核有可选共享库接口，但 Frontier 常规 Pi 装配使用本次运行的组件目录，反射接口开放 `local`/`run` 及兼容作用域。存储将 `local`/`episode` 归到 `level`，将 `run` 归到 `game`（[别名映射](../../packages/cognitive-harness/src/capability_model.ts#L19)、[作用域转移](../../packages/cognitive-harness/src/arc_layered_components.ts#L523)、[Frontier 选择](../../integrations/frontier_engineering/pi_extension.ts#L750)）。Frontier 在相同任务换候选时只让局部项休眠；跨范围迁移可让工具、记忆、技能重新进入观察期。

### 1.4 底座短板与 Bug 清单（含分类标注）

| 缺陷 / 不足 | 证据 | 归类 | 位置与说明 |
| --- | :---: | :---: | --- |
| **`arc_layered_components.ts` 4 处 `vN.json` 非原子就地写、`refinements.jsonl` 在事务根外** | `[静态核实]` | `[工程实现]` | `refreshHostMeta`（[#L339](../../packages/cognitive-harness/src/arc_layered_components.ts#L339)）、`markStatus`（[#L346](../../packages/cognitive-harness/src/arc_layered_components.ts#L346)）、`markReviewDue`（[#L357](../../packages/cognitive-harness/src/arc_layered_components.ts#L357)）、`recordProof`（[#L561](../../packages/cognitive-harness/src/arc_layered_components.ts#L561)）直接覆盖既有版本文件，崩溃即损坏且难以仅靠版本文件还原历史状态；`refinements.jsonl` 位于 `this.root/..`（[#L325](../../packages/cognitive-harness/src/arc_layered_components.ts#L325)），不随 `transaction()` 回滚且每次全量重写（$O(N^2)$）。核心存储还硬编码 ARC 词汇（`submit_actions('RESET')`、`GAME_OVER`、`isCoordinateFree`，[#L101](../../packages/cognitive-harness/src/arc_layered_components.ts#L101)、[#L675](../../packages/cognitive-harness/src/arc_layered_components.ts#L675)）。 |
| **`EventLog.list()` 在 `close()` 内引发 $O(N^2)$ 深拷贝风暴** | `[静态核实]` | `[工程实现]` | [event_log.ts](../../packages/cognitive-harness/src/kernel/event_log.ts#L53) 每次 `list()` 全量 `structuredClone`；[kernel_runtime.ts](../../packages/cognitive-harness/src/kernel/kernel_runtime.ts#L812) 与 [#L845](../../packages/cognitive-harness/src/kernel/kernel_runtime.ts#L845) 在遍历事件的循环内反复调用 `log.list()`。 |
| **`ControlPlane` 半接线，`duplicate_plateau_circuit_breaker` 死代码 + 零阈值陷阱** | `[静态核实]` | `[工程实现]` | [host_pi.ts](../../packages/cognitive-harness/src/kernel/host_pi.ts#L1823) 仅在报错后 `message_end` 调 `beforeModelCall`（传非法 `scope: "task"`），忽略 `halt`，从不调 `preCompact()`；[host_serve.ts](../../packages/cognitive-harness/src/kernel/host_serve.ts#L1734) 同样忽略 `halt`/`pause` 且不调 `recordModelOutcome`。`onUnitSettle()` 在 Pi 被调**两次**（[kernel_runtime.ts](../../packages/cognitive-harness/src/kernel/kernel_runtime.ts#L861)、[host_pi.ts](../../packages/cognitive-harness/src/kernel/host_pi.ts#L4849)），均不传 `duplicateOf` 且均丢弃返回值。[control_plane.ts](../../packages/cognitive-harness/src/kernel/control_plane.ts#L138)/[#L281](../../packages/cognitive-harness/src/kernel/control_plane.ts#L281) 设阈值 `0` 时 `0 >= 0` 首轮即 `pause`。 |
| **`workflow_runtime.ts` 与 QuickJS VM 三项 Bug** | `[静态核实]` | `[工程实现]` | (1) 超预算不入 `ops`（[#L274](../../packages/cognitive-harness/src/kernel/workflow_runtime.ts#L274)）致 [#L421](../../packages/cognitive-harness/src/kernel/workflow_runtime.ts#L421)/[#L448](../../packages/cognitive-harness/src/kernel/workflow_runtime.ts#L448)/[#L471](../../packages/cognitive-harness/src/kernel/workflow_runtime.ts#L471) dry-run 检查死代码，且 `ops.push` 在 `await` 后执行（[#L314](../../packages/cognitive-harness/src/kernel/workflow_runtime.ts#L314)）使 `Promise.all` 完全绕过 `maxOps`；(2) `DEFAULT_WORKFLOW_V0`（[#L94](../../packages/cognitive-harness/src/kernel/workflow_runtime.ts#L94)、[#L199](../../packages/cognitive-harness/src/kernel/workflow_runtime.ts#L199)）优先将 `trigger` 置 `"contradiction"` 又不在 `evolveOn`，静默吞掉 `no_progress` 进化；(3) [layered_orchestration_worker.ts](../../packages/cognitive-harness/src/layered_orchestration_worker.ts#L390)/[#L469](../../packages/cognitive-harness/src/layered_orchestration_worker.ts#L469) `dispose()` 微任务异常而不 reject Promise，触发 250 ms 中断后可挂起到 120 s 超时。 |
| **`host_pi_jobs.ts` 与 `host_pi_tool_time.ts` 边界缺陷** | `[静态核实]` | `[工程实现]` | `waitJobs`（[host_pi_jobs.ts](../../packages/cognitive-harness/src/kernel/host_pi_jobs.ts#L390)）混合传入运行中与已结束作业时跳过等待并重复播报旧结果；Windows `cmd.exe /c "${command}"`（[#L314](../../packages/cognitive-harness/src/kernel/host_pi_jobs.ts#L314)）遇多行/引号损坏；`resumed_from`（[#L250](../../packages/cognitive-harness/src/kernel/host_pi_jobs.ts#L250)）未做路径收敛校验。[host_pi_tool_time.ts](../../packages/cognitive-harness/src/kernel/host_pi_tool_time.ts#L11) 忽略 `elapsed_ms` 且 `last` 取数组序而非最新 `end_ms`。 |
| **工程债务、运行快照覆盖不全与 Pi 版本漂移** | `[静态+复现双证]` | `[工程实现]` | `tsc --noEmit` 报 **43–44 条类型错**；边界检查报 **4 处 `best_score` 耦合**（[host_pi.ts](../../packages/cognitive-harness/src/kernel/host_pi.ts#L2566)/[#L4674](../../packages/cognitive-harness/src/kernel/host_pi.ts#L4674)、[task_state.ts](../../packages/cognitive-harness/src/kernel/task_state.ts#L546)）；无 CI 与统一测试脚本。消融哈希清单（[run_core_ablations.py](../../tools/run_core_ablations.py#L22)）漏掉 `kernel_runtime.ts` 等核心文件且不校验工作树干净。Pi CLI 偏好 CodeMode 时选全局 **1.10.0**，普通解析选仓库 **0.87.0**（[pi_launcher.py](../../integrations/frontier_engineering/pi_launcher.py#L374)）。 |
| **`live().at(-1)` 按 JS `Map` 插入序选主，且 `host_serve` 反向 `.find()`** | `[静态核实]` | `[混合：设计+实现]` | `list()`（[arc_layered_components.ts](../../packages/cognitive-harness/src/arc_layered_components.ts#L518)）按首次插入序迭代，[kernel_runtime.ts](../../packages/cognitive-harness/src/kernel/kernel_runtime.ts#L333)/[#L648](../../packages/cognitive-harness/src/kernel/kernel_runtime.ts#L648)/[#L748](../../packages/cognitive-harness/src/kernel/kernel_runtime.ts#L748) 用 `.at(-1)`——修订旧编排 A 后仍运行后发布的 B；`host_serve.ts`（[#L802](../../packages/cognitive-harness/src/kernel/host_serve.ts#L802)）反向选最旧。深层是**多 workflow/policy 并存时的所有权规则未定案**（遗留项 C2）。 |
| **组件存储态、运行资格、模型视图与工具表口径分歧** | `[静态+复现双证]` | `[混合：设计+实现]` | `mounted_components` 取 `components.list()`（[host_pi.ts](../../packages/cognitive-harness/src/kernel/host_pi.ts#L6274)），执行走本地 `eligible()`（[#L1847](../../packages/cognitive-harness/src/kernel/host_pi.ts#L1847)，漏过滤 `variant_broken` 且绕过 `pending`），内核走 `live()`（[kernel_runtime.ts](../../packages/cognitive-harness/src/kernel/kernel_runtime.ts#L247)）。发布/可见/到达/执行/改行动缺单一事实源投影，导致第 8 组复现**退役工具仍留在工具表**。 |
| **多套自进化体系并存 + 7,287 行巨石 `host_pi.ts` + 死抽象** | `[静态核实]` | `[架构/设计]` | `host_pi` / `host_serve` / `ARC thin` / `ARC layered` 多代并行演进；`host_pi.ts` 承担 36 个注册点；`HostPort`（[host_port.ts](../../packages/cognitive-harness/src/kernel/host_port.ts)）与 `HarnessHost` 无生产实现。 |
| **跨任务能力积累未形成可验证闭环** | `[静态核实]` | `[架构/设计]` | 常规 Frontier 仅用单次运行组件目录（[host_pi.ts](../../packages/cognitive-harness/src/kernel/host_pi.ts#L363)）。从识别、抽象、新任务发现、重验适用性到复用与淘汰均缺跨任务协议与证据。 |

---

## 二、自进化流程机制（含运行时自进化输入输出内容）

### 2.1 两条主要进化路径与双 ADAPT 通道

1. **路径 A（TASK 现场进化）**：发现任务瓶颈 → 编写程序/构建组件 → `reflect_component` / `@tool` → 发布、验证、绑定 → 当轮或后续调用 → 任务结果反馈。
2. **路径 B（ADAPT 边界集中反思）**：`TASK 推进 → 候选提交与评测 → Runner 写公开回执（输入 2k-1、回执 2k）→ 单元结算（状态/实验/Trial/经济学/MWLE）→ 调度判决 → ADAPT 审阅 → 产物持久化与回流下轮 TASK`（[Runner 顺序](../../integrations/frontier_engineering/pi_algorithm.py#L2711)、[审视分派](../../integrations/frontier_engineering/pi_algorithm.py#L791)、[结算调度](../../packages/cognitive-harness/src/kernel/host_pi.ts#L4741)、[主动请求](../../packages/cognitive-harness/src/kernel/host_pi.ts#L6177)）。
   - **通道 1：`native_turn`**（`_cognitive_adapt_begin` → Pi 原生轮 → `_cognitive_adapt_end`，[host_pi.ts](../../packages/cognitive-harness/src/kernel/host_pi.ts#L5460)）：单 pass 且 Pi 支持 `setActiveTools` 时启用（Frontier 单轨默认）。
   - **通道 2：`command`**（`_cognitive_adapt` → `runEvolutionSession`，[evolution_session.ts](../../packages/cognitive-harness/src/evolution_session.ts#L74)）：CL-Bench 恒走此通道；Frontier 双轨（`engineering_l1_l3` + `strategy_l4_l5`，pass 1 传递 `pass1Handoff` 给 pass 2）或无 `setActiveTools` 时亦走此通道。

### 2.2 运行时输入内容（Runtime Inputs）

| 阶段 | 自动进入上下文的实际内容 | 预算与实测样本 |
| --- | --- | --- |
| **TASK** | 任务目标与目标文件、父候选、最佳/最近分数、最近官方记录、剩余预算、工具表、`Self-View`、连续性 9 段（后台作业/共享状态/实验卡/派生缓存/工作流计划/episodes/continuity/world_state/诊断）、内联材料与索引、`Latest ADAPT handoff`、待决提案 | 无全局总上限；第 1 组实测 system prompt **5,222 → 6,942 字符**（连续性块 970 → 2,327） |
| **公开回执** | `status`、`valid`、`score`、`decision`、`diagnostic`、`elapsed_ms`、`sha256`、`action_id`、可选 `public_breakdown`/`delta_vs_parent`/`metrics` | 驱动单元结算、实验推进、trial 窗口、MWLE 与调度 |
| **ADAPT（Compact Dossier）** | 共享基础段（`trigger_signals`/`evolution_policy`/`cadence_and_budget` 含 `tokens_by_actor`/`task_anchor`/`objective_facts`/`trial_windows`/全量 `components` 账表/`open_findings`/`workflow_use`/`task_state`/`proposals`/`proposal_funnel`/`probe_usage`/`evolution_economics`）+ 工程扩展（`latest_receipt`/`pinned_experiment`/`unit_friction`/`recent_failures_and_checks`/`workspace_delta`/`artifact_digest`/`task_experiments`）+ 策略扩展（`trajectory_ledger`/`domain_strategy_brief`/`search_topology`/`control_surface`/`l4_and_continuity`） | 上限：`engineering 8KB`、`strategy 6KB`、`unified 12KB`（[host_pi_compact_dossier.ts](../../packages/cognitive-harness/src/kernel/host_pi_compact_dossier.ts#L9)）；12-30 新增 `adapt_dossier_assembly` 与每轮 `prompt_chars`/`messages_count`/`result_chars` 计量 |
| **ADAPT（Legacy Dossier）** | 无硬字节上限，直接传 `completed_task`、`public_receipt`、`decision_facts`、`process_evidence`、`previous_review` | CL-Bench 默认使用（[host_pi.ts](../../packages/cognitive-harness/src/kernel/host_pi.ts#L3316)） |
| **按需拉取工具** | `read_process_evidence`、`read_folded_output`、`read_component`、`search_components`、`read`/`grep`/`find`/`ls`、`python_probe`/`python_inspect`、`replay_history`（可选） | 后续读取输出仍需计入上下文成本 |

**第 1 组实际 ADAPT 输入样本**：unified dossier 实测 **6,454 字符**，包含 7 次 TASK 工具调用、0 次调用失败、同一工具重复 2 次、2 条有效评测记录（含初始基线）、1 个已晋升工具、1 条 `unverified` 记忆。对 Agent 明示的 7 个可控字段为：`parentSelection`、`phase`、`verifyBeforeSubmit`、`precheckTools`、`allowConsult`、`unitTurnBudget`、`factPriorityOrder`（[本地审视输入](../../tmp/pi-audit-l7we4cr_/run/harness_pi/adapt-requests.jsonl) · [纯 Meta 提示](../../integrations/frontier_engineering/pi_adapt_prompt_pure_meta.md)）。

### 2.3 运行时输出内容（Runtime Outputs）与提案闭环实证

| 输出通道 | 形态与持久化 | 回流下轮 TASK 方式 |
| --- | --- | --- |
| **`reflect_component`**（替代历史 `evolve_harness`） | 增改/恢复/退役 6 类组件；支持 **`source_path`** 晋升、**`test_args`** 实测、**`success_predicate`**；`orchestration` 支持声明式 JSON / `loop-policy-json-v1` / `// loop-policy-ts-v1` / `// workflow-ts-v1`；写版本库 + `.harness_tools/` + `process-evidence.jsonl` | 同步挂载工具、自动绑定角色、注入材料或刷新策略/工作流 |
| **`update_task_state`** | ADAPT 仅可写 `bottlenecks`、`tried`、`observations`（越权写 `hypothesis` 被忽略）；写 `task-state.json` | 经 `[Task State]` 注入每轮 TASK |
| **`finish_evolution`** | `decision`（按实际 `mutations` 覆盖为 `evolved`/`no_change`）、`note`、可选 `next_experiment`（`hypothesis`/`test`/`expected`/`falsifier`/`ttl`/`recommended_components`）；写 `evolution-latest.json`、`reviews.jsonl`、`proposals.jsonl`（`proposed`）、`review-continuation.json` | `note` + 变更清单经 `Latest ADAPT handoff` 注入（`4c7a8e1` 已对全臂开放）；`next_experiment` 须 TASK 接受后激活 `pinned-experiment.json` 并绑定提交 |
| **`review_finding`** | 写 `findings.jsonl` + `continuity.openQuestions` | **仅 `command` 模式注册**；经 `continuity.render()` 与 `open_findings` 传递 |
| **`python_probe` / `python_inspect`** | 运行诊断脚本；可写 `.harness_cache/` 或用 `@tool` 发布工具 | 经 `[Derived Cache]` 或组件库回流 TASK |

**第 6 组正向复现（提案生命周期）**：ADAPT 同时写越权 `hypothesis` 和合法 `observations`（Host 忽略前者保留后者），记录 `decision=no_change` 但提出 `prop@2`，证明**仅统计 `evolved` 会漏掉有效研究输出**（[提案轨迹](../../tmp/pi-audit-jb66ojfl/run/harness_pi/proposals.jsonl) · [状态更新与结算](../../tmp/pi-audit-jb66ojfl/run/harness_pi/process-evidence.jsonl#L14)）。

| 顺序 | 日志里的输入与输出 | 运行时后果 |
| --- | --- | --- |
| 公开事件 2 | `onEvents=[]`, `agent_request.source=task_tool`, `schedule_reason=agent_requested` | `adapt_due=true`，进入统一审视（[调度](../../tmp/pi-audit-jb66ojfl/run/harness_pi/orchestration-decisions.jsonl#L1)） |
| ADAPT 结束 | `decision=no_change`，提交 `next_experiment`（预期分提高、反证分下降、`ttl=3`） | 建立 `prop@2`，等待 TASK 选择（[结束参数](../../tmp/pi-audit-jb66ojfl/run/harness_pi/process-evidence.jsonl#L17)） |
| 公开事件 3 单元 | TASK 接受，激活 `exp@2`，提交 `action-2` | 提案、实验与提交 ID 完成关联（[提交关联](../../tmp/pi-audit-jb66ojfl/run/harness_pi/process-evidence.jsonl#L32)） |
| 公开事件 4 | `valid=true, score=1.25, delta_vs_parent=0.25` | `outcome=improved, comparable=true, hypothesis_status=unverified`（保留了“分数提高 ≠ 假设已证实”的区分，[判决](../../tmp/pi-audit-jb66ojfl/run/harness_pi/process-evidence.jsonl#L35)） |

### 2.4 流程机制短板与 Bug 清单（含分类标注）

| 缺陷 / 不足 | 证据 | 归类 | 位置与说明 |
| --- | :---: | :---: | --- |
| **`localOkOfficialFailedCount` 单次失败双倍计数** | `[静态核实]` | `[工程实现]` | [host_pi.ts](../../packages/cognitive-harness/src/kernel/host_pi.ts#L4666) 与 [#L4846](../../packages/cognitive-harness/src/kernel/host_pi.ts#L4846) 在同一次 `episode_complete` 结算中各 `++` 一次（每次“本地过、官方挂”均 `+2`）。 |
| **Dossier 同单元 `seq` 平局取最旧失败 & 删段顺序与注释相反** | `[静态核实]` | `[工程实现]` | 同单元工具共享 `syncedSequence`（[host_pi.ts](../../packages/cognitive-harness/src/kernel/host_pi.ts#L1577)），[host_pi_compact_dossier.ts](../../packages/cognitive-harness/src/kernel/host_pi_compact_dossier.ts#L248) 稳定排序平局后 `.slice(0, 5)` 实取**最早** 5 次失败；[#L1079](../../packages/cognitive-harness/src/kernel/host_pi_compact_dossier.ts#L1079) 按体积从大到小删段（仅豁免 `workflow_use`），最大的 `trajectory_ledger` 最先被砍；双轨下 [#L1052](../../packages/cognitive-harness/src/kernel/host_pi_compact_dossier.ts#L1052) 最先删 `objective_facts`/`trial_windows`。 |
| **`experiment_ledger.ts` 趋势取最旧 3 条且倒置 + 反例双重降权** | `[静态核实]` | `[工程实现]` | [#L375](../../packages/cognitive-harness/src/kernel/experiment_ledger.ts#L375) 正向取前 3 条再 `reverse()`（`0.1→0.2→0.3→0.8` 显为 `"0.3->0.2->0.1"`）；[#L815](../../packages/cognitive-harness/src/kernel/experiment_ledger.ts#L815) 把 `refuted_directions` 放最末最先淘汰。 |
| **`review_finding` 正则冲突撕裂磁盘 + 静默重开已关闭 finding** | `[静态核实]` | `[工程实现]` | [review_evidence.ts](../../packages/cognitive-harness/src/kernel/review_evidence.ts#L16) 允许 `-` 而 [continuity_state.ts](../../packages/cognitive-harness/src/kernel/continuity_state.ts#L80) 禁止 `-`，[host_pi.ts](../../packages/cognitive-harness/src/kernel/host_pi.ts#L3446) 先改内存再抛错；[review_evidence.ts](../../packages/cognitive-harness/src/kernel/review_evidence.ts#L10) `update.status ?? "open"` 在更新已关闭项时静默重开。 |
| **`native_turn` 轮数预算失效、漏记 `review` 事件、缺工具与错报错** | `[静态+复现双证]` | `[工程实现]` | 第 2 组复现 `adapt_rounds=6` 实际跑 7 次读证据 + 1 次结束共 **8 轮**（[调度](../../tmp/pi-audit-bx3hi6ab/run/harness_pi/orchestration-decisions.jsonl#L1) · [调用](../../tmp/pi-audit-bx3hi6ab/run/harness_pi/process-evidence.jsonl#L13)），因复用 TASK `effectiveMaxToolCalls()`（[host_pi.ts](../../packages/cognitive-harness/src/kernel/host_pi.ts#L1509)）。且 `native_turn` 未注册 `review_finding`/`list_workspace_files`/`read_workspace_file`（[#L913](../../packages/cognitive-harness/src/kernel/host_pi.ts#L913)），`_cognitive_adapt_end`（[#L5595](../../packages/cognitive-harness/src/kernel/host_pi.ts#L5595)）漏调 `system.append(kind: "review")` 导致在 `system.diagnostics()` 隐身，拦截报错（[#L1409](../../packages/cognitive-harness/src/kernel/host_pi.ts#L1409)）误称 `respond_proposal` 可用。 |
| **退役组件从 `changed_components` 消失** | `[静态+复现双证]` | `[工程实现]` | 第 8 组复现成功退役工具却记 `decision: "evolved", changed_components: []`（[审视摘要](../../tmp/pi-audit-z9nbm6wf/run/harness_pi/evolution-reviews.jsonl#L1)），因 `diffChangedComponents`（[host_pi.ts](../../packages/cognitive-harness/src/kernel/host_pi.ts#L2381)）遍历的 `components.list()` 已过滤退役项。 |
| **`settlementOf` 正交状态折叠失真（D1 轴）** | `[静态核实]` | `[混合：设计+实现]` | [unit_settlement.ts](../../packages/cognitive-harness/src/kernel/unit_settlement.ts#L55)：`executed` 强盖 `valid:false`；`environment_error` 折为 `failed:true` 而 [host_pi.ts](../../packages/cognitive-harness/src/kernel/host_pi.ts#L4657) 未检 `settledStatus === "environment_error"`；`{rejected, duplicate:true}` 同时标 `failed:true` 致 `feedbackGroundingOf`（[#L3145](../../packages/cognitive-harness/src/kernel/host_pi.ts#L3145)）误算失败。深层是四维正交状态被压扁进单一 `status+valid`。 |
| **Failure Mode B / `G-FOLD`：`command` 模式无折叠（4.8× 二次方放大）+ 双审视引擎分裂** | `[静态核实]` | `[混合：设计+实现]` | [evolution_session.ts](../../packages/cognitive-harness/src/evolution_session.ts#L94) 全程只 `messages.push`，且自写自读 `process-evidence.jsonl`。12-30 实测 8 轮读入 21,672 字符累计发送 **103,906 字符（4.8×，末轮 8.5×）**（CL-Bench 100% 命中，Frontier 双轨命中）。同时 `native_turn` 与 `command` 各自维护工具表（如 `consult` 仅在 `native_turn`）。 |
| **反射逐次落盘致部分提交 + `adaptHandoff` 单槽 240 字无 TTL 截断** | `[静态+复现双证]` | `[架构/设计]` | 缺审视级事务（`incomplete` 审视可留下部分变更）；`adaptHandoff` 虽经 `4c7a8e1` 解门控（[host_pi.ts](../../packages/cognitive-harness/src/kernel/host_pi.ts#L6427)），但单槽覆写、截 240 字、无衰减（第 4 组连续多轮显示旧简注），且 [pi_adapt_prompt_pure_meta.md](../../integrations/frontier_engineering/pi_adapt_prompt_pure_meta.md#L26) 仍误称反思文字留在隔离日志。 |
| **零值抑制与宿主定性标签泄漏** | `[静态核实]` | `[架构/设计]` | [diagnostic_snapshot.ts](../../packages/cognitive-harness/src/kernel/diagnostic_snapshot.ts#L163) 隐藏零值类目并硬编码 `hardened`/`proseOnly`/`churning`；[host_pi_compact_dossier.ts](../../packages/cognitive-harness/src/kernel/host_pi_compact_dossier.ts#L11)/[#L99](../../packages/cognitive-harness/src/kernel/host_pi_compact_dossier.ts#L99) 省略零值并注入 `failing`/`read_only_unused`/`no_action_effect` 及 `escalation_note`，违背“只传客观事实、诊断归 Agent”的架构边界。 |
| **“ADAPT 试图充当 Solver”与 `G-0` 职责边界矛盾** | `[静态核实]` | `[架构/设计]` | 宪法将造能力归于 ADAPT、求解归于 TASK，但 ADAPT 持有 `python_probe`（可写 `.harness_cache/`）与 `consult` 而 TASK 缺 `python_probe`，诱发越界代算。 |

---

## 三、自进化策略算法（触发、能力转化、校验使用、类 Credit 反馈）

### 3.1 触发机制与实验臂配置混杂

Frontier 直接运行默认值（[pi_algorithm.py](../../integrations/frontier_engineering/pi_algorithm.py#L91)、[pi_extension.ts](../../integrations/frontier_engineering/pi_extension.ts#L604)）：`evolution_arm=pure_meta, review_mode=unified, auto_bind=true, starter_pack=false, evolution_policy_mode=none, onEvents=[], token_lambda=0, trial_window=2, advisory_trials=true`。调度优先级链（[host_pi.ts](../../packages/cognitive-harness/src/kernel/host_pi.ts#L4910)）：`lockPeriodic` > 已执行 `workflow.afterSettle` > 可执行 `loop-policy-ts-v1` > 声明式 `adapt_every` > 宿主 `defaultEvo` > Agent `request_evolution` > `maxReviews` > 经济回报门（`lambda > 0`）。

| 策略 / 运行方式 | 实际触发方式 | 主要限制 |
| --- | --- | --- |
| **直接 `pure_meta` / `B1`** | 缺省 `onEvents=[]`。依靠 TASK 主动请求、现场反射或自写编排 | 若 Agent 未主动发起且无自定义调度，持续停滞不会启动审视（自主触发率 `[待验证]`） |
| **`B1_periodic` / `B1_periodic_stage4`** | 非锁定每 3 个单元反思，可被主动请求/策略/工作流调整 | 8 单元测试分别在第 3、6 单元触发（[周期测试](../../tests/kernel_stage4_feedback.test.ts#L43)） |
| **`periodic_adaptation`** | 锁定周期取模 + `maxReviews` | 主动请求、工作流调度与成本门控受锁定限制 |
| **`full` 等事件臂** | 默认订阅 `invalid`/`no_progress`/`duplicate`/`model_failure`（停滞 2、冷却 2、里程碑 4、退避） | Pi 即时信号构造未见 `model_failure` 独立分支（[默认订阅](../../packages/cognitive-harness/src/kernel/unit_settlement.ts#L29)） |

**配置口径混杂 `[静态核实 · 工程实现]`**：同叫 `pure_meta`，直接运行默认同时开启**作业执行事实**与**历史轨迹回放**，而矩阵 `B1`/`B1_periodic` 两者都关、`B1_periodic_stage4` 两者都开（[直接运行参数](../../integrations/frontier_engineering/pi_algorithm.py#L2158)、[消融矩阵](../../config/ablations/phase3_pure_meta.json#L48)、[命令构造](../../tools/run_core_ablations.py#L101)）。`L_full` 同时打开引导、事件调度和 MWLE，与 B1 对比无法单独归因 MWLE。CL-Bench 未透传 Stage 4 开关，其 `B0`（`no_auto_binding`）与 `B1`（`pure_meta`）同时改变绑定与调度；且 `maxRounds=0`（不限轮）被宿主回填默认值 `4`（[host_pi.ts](../../packages/cognitive-harness/src/kernel/host_pi.ts#L5270)、[CL 测试](../../tests/clbench_domain_policy.test.ts#L244)）。

### 3.2 能力转化与校验（含 12-30 已修项）

工程需同时支持两类能力获取价值：**重复劳动外化**（减少后续往返/计算/错误）与**一次性即时能力突破**（当场获得关键证据或排除错误方向）。

- **已核实的 12-30 修复**：`50f68b8` + `173a3a9`（**P-7 / G-ROLE**）拆分了 Frontier AST 门禁与 dry-run，`checker`（`{done: bool}`）不再被当作 `{ok: bool}` 误拒；`5e80b11` 修复声明式 `controls` 致周期楼层回落为每轮审视；`acbe1d8` 支持 `source_path` 晋升。
- **6 阶段能力转化现状**：发现机会（仅靠精确指纹与人工筛选）→ 表达能力（靠 Agent 提炼接口/依赖/触发点，支持 `source_path`）→ 发布前检查（Schema/语法/`test_args`）→ 历史试验（`dry_run` 每类最多 2 正 2 负，0 样本亦通过）→ 生效与使用（显式调用/自动绑定/注入/工作流）→ 结束与保留（晋升/回滚/退役）。前半段转化摩擦仍高，后半段校验覆盖仍薄（[发布](../../packages/cognitive-harness/src/kernel/host_pi.ts#L5791) · [干跑](../../packages/cognitive-harness/src/kernel/dry_run_verifier.ts#L163)）。

### 3.3 策略、判据、回执与归因 Bug 清单（含分类标注）

#### 复现表一：`TrialController` 判据语义冲突与缺证据判决（`normalizeSuccessPredicate → activate → record`）

| 输入判据 | 观测 | 实际判决与原因（[trial_controller.ts](../../packages/cognitive-harness/src/kernel/trial_controller.ts#L207)） |
| --- | --- | --- |
| `failures decrease threshold=1` | 失败 0 次 | **回滚**：以 1 为锚点算出减少 1，又要求严格大于 1（非负计数永不可满足） |
| `valid_rate increase threshold=0.8` | 有效率 100% | **回滚**：算出差值 0.2，又要求严格大于 0.8 |
| `score increase vs_baseline` | 分数 1，缺基线 | **回滚**：`insufficient_authoritative_observations` 到期仍作负判并封禁 hash |
| `score at_least 2, window=2` | 依次 3、1 | **晋升**：`window_end` 取窗口最有利值 `Math.max`，无法表达“末次仍达标” |
| `score at_least 1, window=1` | 分数 1 | **晋升**：含等号比较生效 |

#### 复现表二：回执三跳转换失真（Python `_receipt_for` → Pi 适配器 → `TrialController`）

| 情形 | 实际传播 | 下游后果 |
| --- | --- | --- |
| **评测器异常 `[已复现]`** | 历史记 `infra_fault`，普通回执漏 `evaluation_source`，状态变 `rejected`（[pi_algorithm.py](../../integrations/frontier_engineering/pi_algorithm.py#L2293)） | 内核记 `evaluator/content_invalid`（[异常](../../tmp/pi-audit-bx3hi6ab/run/history.jsonl#L4) · [事件](../../tmp/pi-audit-bx3hi6ab/run/harness_pi/events.jsonl#L32)），错误回滚好组件 |
| **当轮无提交 `[已复现]`** | Runner 发 `unknown + valid=false`（[pi_algorithm.py](../../integrations/frontier_engineering/pi_algorithm.py#L3001)），适配器判为有评测且失败数 1（[pi_extension.ts](../../integrations/frontier_engineering/pi_extension.ts#L296)） | 无新评测消耗权威窗口，第 3 组实测回滚 `failures at_most 0` 技能（[事件](../../tmp/pi-audit-xp6uw0f8/run/harness_pi/events.jsonl#L23)） |
| **噪声标记 `[已复现]`** | `metrics.noise=true` 留在嵌套对象，适配与 MWLE 查顶层 `noise`（[样本](../../tmp/pi-audit-l7we4cr_/run/harness_pi/public-events.jsonl#L2)） | 噪声丢失；且 `trial_controller.ts` 传入 `noisy` 后全文件零读取 |
| **重复提交 `[静态核实]`** | [host_pi.ts](../../packages/cognitive-harness/src/kernel/host_pi.ts#L4741) 未隔离 `duplicateReceipt`（[host_serve.ts](../../packages/cognitive-harness/src/kernel/host_serve.ts#L759) 连 `infra_error` 也未隔离） | 重复提交仍扣减窗口并触发回滚 |

#### 策略算法全部问题归类表

| 缺陷 / 不足 | 证据 | 归类 | 位置与说明 |
| --- | :---: | :---: | --- |
| **可执行策略信号截断 + Backoff 反转 + `adapt_rounds` 覆写** | `[静态核实]` | `[工程实现]` | [host_pi.ts](../../packages/cognitive-harness/src/kernel/host_pi.ts#L5109) 仅传 `invalid`/`contradiction`（丢 5 类信号）；[kernel_runtime.ts](../../packages/cognitive-harness/src/kernel/kernel_runtime.ts#L344) `explicitOnEventsBackoffOff` 条件与注释反向；[host_pi.ts](../../packages/cognitive-harness/src/kernel/host_pi.ts#L5205)/[#L5270](../../packages/cognitive-harness/src/kernel/host_pi.ts#L5270) 覆写 `scheduledRounds=1` 与 `maxRounds=0`。 |
| **`isInvariantRole()` 残留 `checker`、`revise` 丢元数据、散文 `When:` 陷阱** | `[静态核实]` | `[工程实现]` | [layered_orchestration_contract.ts](../../packages/cognitive-harness/src/layered_orchestration_contract.ts#L10) 仍含 `checker` 致 [kernel_runtime.ts](../../packages/cognitive-harness/src/kernel/kernel_runtime.ts#L261)/[#L922](../../packages/cognitive-harness/src/kernel/kernel_runtime.ts#L922) 与 [host_pi.ts](../../packages/cognitive-harness/src/kernel/host_pi.ts#L1862) 误标守卫；[evolution_gate.ts](../../packages/cognitive-harness/src/kernel/evolution_gate.ts#L203) 与 [host_pi.ts](../../packages/cognitive-harness/src/kernel/host_pi.ts#L5881) 修订不继承 `verify`/`when`/`summary`/`scope`/`layer`/`success_predicate`；[arc_layered_components.ts](../../packages/cognitive-harness/src/arc_layered_components.ts#L640) 盲提散文 `When:` 致 [world_state.ts](../../packages/cognitive-harness/src/kernel/world_state.ts#L285) 恒假、prompt 永久被移出注入。 |
| **`score_direction: "min"` 全链路方向反转 + 跨 scope `best` 遮蔽** | `[静态核实]` | `[工程实现]` | 仅 `deriveScoreProgress`（[task_signals.ts](../../packages/cognitive-harness/src/kernel/task_signals.ts#L433)）处理 `min`；`evaluateReceipt`（[#L143](../../packages/cognitive-harness/src/kernel/task_signals.ts#L143)）、`deriveScoreSummary`（[#L392](../../packages/cognitive-harness/src/kernel/task_signals.ts#L392)，另存跨 scope 遮蔽）、`TrialController`（[#L165](../../packages/cognitive-harness/src/kernel/trial_controller.ts#L165)）、`kernel_runtime`（[#L273](../../packages/cognitive-harness/src/kernel/kernel_runtime.ts#L273)）、`workflow_trial`（[#L86](../../packages/cognitive-harness/src/kernel/workflow_trial.ts#L86)）全硬编码 `>` / `Math.max`。 |
| **G-P6 试用隔离在 Pi 活路径失效** | `[静态+复现双证]` | `[混合：设计+实现]` | 第 1 组实测：Pi [host_pi.ts](../../packages/cognitive-harness/src/kernel/host_pi.ts#L5959) 在 `publish` 后立即 `system.activate()`，先写激活事件导致当轮 2 次试用落入 `invocations=2, adopted=true, verdict="promoted"`（[事件](../../tmp/pi-audit-l7we4cr_/run/harness_pi/events.jsonl#L22)）。深层是把“组件可调用性”与“trial 开窗时机”耦合在同一个 `pending`/`activation` 机制中（C3）。 |
| **`success_predicate` 数学错 + 缺 `inconclusive` + 忽略 `noisy`** | `[静态+复现双证]` | `[混合：设计+实现]` | 见复现表一。需拆分 `anchor`/`target`/`min_delta` 三个正交字段并引入机械 `inconclusive` 第三态。 |
| **`G-ATTR` 两套归因 + `checker` 虚计干预信用** | `[静态+复现双证]` | `[混合：设计+实现]` | 第 3 组实测 `checker` 仅返 `done=true`、后续 `role_observations=0` 却获 `invocations=1, interventions=1, changed_action=false, verdict=promoted`（[角色日志](../../tmp/pi-audit-xp6uw0f8/run/harness_pi/role-checks.jsonl#L1) · [判决](../../tmp/pi-audit-xp6uw0f8/run/harness_pi/events.jsonl#L13)）。根因由两个独立 Bug 拼成：[host_pi.ts](../../packages/cognitive-harness/src/kernel/host_pi.ts#L2115) 把“报告”直接记为 `intervened:true`，同时 [#L4864](../../packages/cognitive-harness/src/kernel/host_pi.ts#L4864) `latestRoleOutputs.clear()` 清掉了观察正文。另有手动 tool/`consult`/`sensor`/`read_component` 从不置 `intervened:true`，致非谓词晋升不可达；`stats.json`/dossier/`unit_outcome` 三套统计口径不一。 |
| **MWLE 信用归因失灵（未调用工具拿 `+1`）** | `[静态+复现双证]` | `[架构/设计]` | 算法按 $w_i' = w_i \exp(\eta r_i)$（$\eta=0.7$，下限 $0.04$）更新，窗口 2/4 单元。[evolution_policy.ts](../../packages/cognitive-harness/src/kernel/evolution_policy.ts#L378) `window_improved` 既不检 `window_invoked` 又排在 `window_noisy` 前；第 4 组实测 `idle_tool` 0 次调用、分数 1→2→3，L1 获 `confirmed_win=+1`、权重 `0.2000 → 0.3079`（[日志](../../tmp/pi-audit-7tw4__2e/run/harness_pi/process-evidence.jsonl#L37)）。另存单槽 `pending` 覆写、无关回滚清窗、多层搭便车与无因果链的本质局限。 |
| **Payback Gate 平台期死亡螺旋 & 被动材料上下文税误杀** | `[静态核实]` | `[架构/设计]` | [evolution_economics.ts](../../packages/cognitive-harness/src/kernel/evolution_economics.ts#L240)/[#L297](../../packages/cognitive-harness/src/kernel/evolution_economics.ts#L297) 把所有普通单元混入无衰减 `gain_obs_mean`、前 2 单元后冻结 `ref_unit_tokens`、`hasBlockingFailure` 不含 `no_progress`/`contradiction`，平台期锁死 ADAPT；`estCtxAddChars` 从未传入（[host_pi.ts](../../packages/cognitive-harness/src/kernel/host_pi.ts#L5276)）。且被动注入材料不可观测“是否被阅读”，按 `used_units` 降级必然误杀。`workflowTrial` 在 Pi 未启用。 |
| **Trial 4 槽互斥 + 无分任务（CL-Bench）结构性崩塌 + `dormant` 不可逆** | `[静态核实]` | `[架构/设计]` | `memory`/`skill`/`subagent` 挤占 `other` 槽相互 `superseded`（[trial_controller.ts](../../packages/cognitive-harness/src/kernel/trial_controller.ts#L295)）；强绑定数值分使无分 CL-Bench 必回滚且 `milestoneRequiresScoredFeedback` 永久压制里程碑；`dormant` 无法由 `read_component` 唤醒。 |
| **能力转化前半段真空 + 前置分类负担 + 纯 Meta 零触发冷启动** | `[静态核实]` | `[架构/设计]` | Agent 须自行识别瓶颈、抽象接口、决定载体与触发点；默认 `onEvents=[]` 又缺成本与语义重复信号，难以自主触发。 |

---

## 四、长程任务认知一致性（上下文策略、自进化与任务协同）

### 4.1 当前上下文管理与状态存储

- **对话层两级策略**（[host_pi.ts](../../packages/cognitive-harness/src/kernel/host_pi.ts#L6639)）：
  - **跨单元硬裁剪**：收到已知公开回执后，从匹配 `queryMarker` 的下一条查询切丢旧对话（第 1 组实测 **19 条 → 1 条**，[折叠事件](../../tmp/pi-audit-l7we4cr_/run/harness_pi/process-evidence.jsonl#L32)）。
  - **单元内工具输出折叠**（`foldIntraEpisodeToolResults`）：保留最近 4 条原文；较旧且 `>1,200` 字符的累计达 `8,000` 字符或 4 条时折为头 300 + 尾 400 字符预览，全文落盘供 `read_folded_output` 恢复。
- **结构化状态层**：5 套并行存储拼入 TASK `systemPrompt`——`ContinuityStateStore` + `FactLedger`、`WorldStateSnapshot`、`TaskState` + `Proposals` + `PinnedExperiment`、`ExperimentLedger`、`EpisodeStore`（另有未接线的 `fact_projection.ts` 与 A5 消融基线 `RollingSummaryStore`）。
- **12-30 已修项**：`ae8c066` 修复 `factPriorityOrder` 整类过滤副作用及取最旧条目问题（[continuity_state.ts](../../packages/cognitive-harness/src/kernel/continuity_state.ts#L7)/[#L142](../../packages/cognitive-harness/src/kernel/continuity_state.ts#L142)）；`d834278` 修正虚假 `max_chars=2400` 遥测并新增 `task_prompt_assembly` 分段计量；`4c7a8e1` 对全臂开放 `adaptHandoff`。

| 配置或实测项 | 数值 | 实际含义 |
| --- | --- | --- |
| `compactMemoryInlineMaxChars` | 600 字符 | 分别传给 `continuity` 与 `world_state` 两个渲染器；其余分段另计（[pi_extension.ts](../../integrations/frontier_engineering/pi_extension.ts#L563)） |
| `continuity_max_chars` | 缺省 4,608 字符 | 主要用于 `rolling_summary`；默认 `structured` 块无统一总上限 |
| Compact ADAPT dossier | 12,000 / 8,000 / 6,000 字符 | 分别对应 unified / engineering / strategy；后续工具读取另计 |
| 第 1 组实测 TASK 装配 | 5,222 → 6,942 字符 | 连续性块 970 → 2,327 字符；旧对话已裁，常驻材料仍增长（[本地分段](../../tmp/pi-audit-l7we4cr_/run/harness_pi/process-evidence.jsonl#L30)） |

### 4.2 认知一致性与协同短板/Bug 清单（含分类标注）

| 缺陷 / 不足 | 证据 | 归类 | 位置与说明 |
| --- | :---: | :---: | --- |
| **未通过验证的记忆自动注入 TASK** | `[静态+复现双证]` | `[工程实现]` | [host_pi.ts](../../packages/cognitive-harness/src/kernel/host_pi.ts#L6281) `isVerifiedMemory()` 仅判 `latestForItem?.status !== "counterexample"`，缺失/报错/`unknown` 全放行。第 1 组验证器不存在且 [memory-checks.jsonl](../../tmp/pi-audit-l7we4cr_/run/harness_pi/memory-checks.jsonl#L1) 明确 `status="error"`，下一轮仍发生 [注入事件](../../tmp/pi-audit-l7we4cr_/run/harness_pi/process-evidence.jsonl#L29)，同期 dossier 却标 `unverified`。 |
| **`latestRoleOutputs.clear()` 跨单元清空 Live Observer / Checker** | `[静态+复现双证]` | `[工程实现]` | 提交前 `checker`（[host_pi.ts](../../packages/cognitive-harness/src/kernel/host_pi.ts#L7235)）与回执 `digest`（[#L4527](../../packages/cognitive-harness/src/kernel/host_pi.ts#L4527)）刚写入即在同一次 `episode_complete` 结算被 [#L4864](../../packages/cognitive-harness/src/kernel/host_pi.ts#L4864) 清空。 |
| **`prompt` 遭 context-tax 降级后形成永久死锁** | `[静态核实]` | `[工程实现]` | [evolution_economics.ts](../../packages/cognitive-harness/src/kernel/evolution_economics.ts#L249) 按无版本号 `kind/name` 降级且修订新版不重置；[host_pi.ts](../../packages/cognitive-harness/src/kernel/host_pi.ts#L6354) 索引只收 `memory`/`skill` 排除 `prompt`，既不注入又不可召回。 |
| **`FactLedger` / `EpisodeStore` 截断淘汰 + CL-Bench 跨实例 `probation` 断崖** | `[静态核实]` | `[工程实现]` | [fact_ledger.ts](../../packages/cognitive-harness/src/fact_ledger.ts#L27) FIFO 淘汰可驱逐反例、均分截断正文剩 ~10 字符；[episodic_store.ts](../../packages/cognitive-harness/src/episodic_store.ts#L30) `outcome` 在行尾优先被截；CL-Bench 未设 `same_scope_local_only`，跨实例全部 `run` 级组件打回 `probation`（[host_pi.ts](../../packages/cognitive-harness/src/kernel/host_pi.ts#L4860)）。 |
| **`stateCap=600` 砍光 `WorldState` 反例/定律 + 无全局 Prompt 预算** | `[静态核实]` | `[混合：设计+实现]` | [world_state.ts](../../packages/cognitive-harness/src/kernel/world_state.ts#L300) 先拼 `Facts`（可达 ~1,280 字）再拼 `SupportedLaws`/`Hypotheses`/`Refuted`/`Checks`，末尾硬截 `584` 字整段砍光后者；深层缺 TASK 全局总预算与受保护事实契约（`G-P`）。 |
| **Frontier 禁用原生压缩且自研压缩全悬空** | `[静态核实]` | `[架构/设计]` | [pi_algorithm.py](../../integrations/frontier_engineering/pi_algorithm.py#L2479) 写入 `compaction.enabled=false`；`context_compiler`/`semantic_compaction`/`reasoning_projection`/`ControlPlane.preCompact` 在 `host_pi.ts` 零调用（CL-Bench `compactThresholdRatio` 为静默 no-op），延后项 D 无法在主臂执行。 |
| **5 套认知账本碎片化 + 缺论证图谱 + TASK 对 Token 盲视** | `[静态核实]` | `[架构/设计]` | 5 套存储无同步/冲突校验（`fact_projection.ts` 未接线）；系统擅长记录“做过什么/当前最佳”，缺“为何选择、排除理由、成立前提、失效条件传播”（关联 [deferred-research-todos.md](../../docs/deferred-research-todos.md) A–D）；[host_pi.ts](../../packages/cognitive-harness/src/kernel/host_pi.ts#L1299) 与 [pi_algorithm.py](../../integrations/frontier_engineering/pi_algorithm.py#L1980) 不向 TASK 暴露 `total_tokens`/`ctx_tax_tokens`/`adapt_tokens`/`lambda`。 |

---

## 五、CodeAct 范式机制

### 5.1 五条并行代码执行轨道与 `harness_ctx`

| 轨道 | 可执行内容与核心实现 | 运行边界 |
| --- | --- | --- |
| **A. Pi Shell + JS CodeMode + Jobs** | `bash`/`powershell` + JS 异步组合 `codemode`（嵌套独立上限 64，[host_pi.ts](../../packages/cognitive-harness/src/kernel/host_pi.ts#L1484)）+ 后台作业（并发 2、单作业 600 s） | Frontier TASK 默认面（`enable_codemode=true, enable_python_tool=false`）；`codemode` 需 Pi ≥ 1.10.0；作业在提交/新单元等 4 处边界强杀 |
| **B. 一次性原生 Python 子进程** | [host_pi.ts](../../packages/cognitive-harness/src/kernel/host_pi.ts#L70)、[pi_task_python.ts](../../packages/cognitive-harness/src/pi_task_python.ts) | 承载 L1 工具、`preflight`/`sensor`/`checker`、ADAPT `python_probe`（30–60 s）、`test_args`；无跨调用内存，输出静默截断 8 KB |
| **C. 持久 CPython Kernel** | [pi_task_python_kernel.ts](../../packages/cognitive-harness/src/pi_task_python_kernel.ts) + [python_workspace.ts](../../packages/cognitive-harness/src/kernel/python_workspace.ts) | 双向 JSONL `_rpc`，预加载 `harness_ctx`，支持 `@tool` 发布；用于 `enablePythonTool !== false`、ARC/ScienceWorld 与 `host_serve` |
| **D. WASI Python Kernel** | [wasi_python_kernel.ts](../../packages/cognitive-harness/src/kernel/wasi_python_kernel.ts) + [wasi_python_kernel.py](../../packages/cognitive-harness/src/kernel/wasi_python_kernel.py) | 每 cell 新建 `@antonz/python-wasi` 并经 `state.pkl` pickle 持久化；供 `host_serve` 可选启用 |
| **E. Workflow QuickJS + 历史回放** | [workflow_runtime.ts](../../packages/cognitive-harness/src/kernel/workflow_runtime.ts) + [historical_trace_replay.ts](../../packages/cognitive-harness/src/kernel/historical_trace_replay.ts) | 工作流每入口 16 ops / 120 s / 128 MB；`replay_history` 每单元共享 2 次、最多 8 样本、2 s QuickJS、8 MiB 扫描上限 |

- **`harness_ctx.py`（1,959 行纯 stdlib）**（[harness_ctx.py](../../packages/cognitive-harness/src/harness_ctx.py)）：提供 `state`/`task_state`/`proposals`/`official_ledger`/`local_ledger`/`log_experiment`/`branches`/`diff_solutions`/`profile`/`run_bench`/`cache_*`/`cache_reuse`，由 `syncExportTools()` 镜像到 `.harness_tools/` 并加入 `PYTHONPATH`。
- **正向复现（第 5 组）**：TASK 写 `audit_calc.py` → `source_path + test_args + pure=true` 发布 → `CodeMode` 执行 `await tools.audit_calc({args:{x:40}})` 返回 `42` → 直接调用相同参数命中 `pureToolReuse` 缓存（[发布](../../tmp/pi-audit-r34f5p6i/run/harness_pi/process-evidence.jsonl#L6) · [嵌套调用](../../tmp/pi-audit-r34f5p6i/run/harness_pi/process-evidence.jsonl#L12) · [缓存命中](../../tmp/pi-audit-r34f5p6i/run/harness_pi/process-evidence.jsonl#L14)）。

### 5.2 CodeAct 短板与 Bug 清单（含分类标注）

| 缺陷 / 不足 | 证据 | 归类 | 位置与说明 |
| --- | :---: | :---: | --- |
| **Linux `bwrap` 将 `.harness_tools` 挂为 `--ro-bind`，静默全败** | `[静态核实]` | `[工程实现]` | [pi_algorithm.py](../../integrations/frontier_engineering/pi_algorithm.py#L2364) 宿主机只建空目录，[pi_launcher.py](../../integrations/frontier_engineering/pi_launcher.py#L788) 做只读绑定，容器内 `syncExportTools()`（[host_pi.ts](../../packages/cognitive-harness/src/kernel/host_pi.ts#L774)）写文件触发 `EROFS` 后被 `catch` 静默吞掉 → Linux 默认隔离下 `import harness_ctx` 与导出库全不可用。 |
| **`computation_reuse.ts` 与 `harness_ctx.py` 跨语言 Schema 不兼容 + 提交复用死代码** | `[静态核实]` | `[工程实现]` | Python `cache_reuse`（[harness_ctx.py](../../packages/cognitive-harness/src/harness_ctx.py#L1738)）将 `reuse_key` 放 `meta` 内；TS `readReuseEntry`（[computation_reuse.ts](../../packages/cognitive-harness/src/kernel/computation_reuse.ts#L112)）查顶层 `parsed.reuse_key`，TS 永不命中 Python 缓存且不检 `ttl_s`。Frontier `prepareSubmission`（[pi_extension.ts](../../integrations/frontier_engineering/pi_extension.ts#L815)）不填复用键，命中也不短路慢评测；`.harness_tools` 导入亦绕过 `pure=true` 缓存。 |
| **`host_pi.ts:445` 检 `kernelEnabled()` 前实例化 `PythonKernel` 且硬编码 `"python"`** | `[静态核实]` | `[工程实现]` | [pi_task_python.ts](../../packages/cognitive-harness/src/pi_task_python.ts#L39) 硬编码 `"python"` 不回退 `python3`；仅装 `python3` 的 Linux 环境禁用 Python 工具仍启动崩溃。 |
| **发布校验前提前记录 `component_source_promoted` + 退役工具残留工具表** | `[静态+复现双证]` | `[工程实现]` | 第 7 组复现不合规脚本被 `test_args` 拒绝但已记提升（[host_pi.ts](../../packages/cognitive-harness/src/kernel/host_pi.ts#L5811) · [日志](../../tmp/pi-audit-apip9ago/run/harness_pi/process-evidence.jsonl#L6)）；第 8 组退役后工具集恢复（[#L5629](../../packages/cognitive-harness/src/kernel/host_pi.ts#L5629)）保留旧名致下轮模型无效调用（[日志](../../tmp/pi-audit-addzenos/run/harness_pi/process-evidence.jsonl#L17)）。 |
| **安全边界漏洞、子进程缺陷与 AST / `.harness_tools` 盲区** | `[静态核实]` | `[工程实现]` | `guardRead()`（[host_pi.ts](../../packages/cognitive-harness/src/kernel/host_pi.ts#L1080)）仅词法检查工作区包容，符号链接可逃逸读；`python_probe` 仅回滚目标文件，`test_args` 零写保护；子进程 8 KB 静默截断且 Windows 泄漏孙进程；[workspace_tool_ast.py](../../packages/cognitive-harness/src/workspace_tool_ast.py#L12) 缺 `library`/`sensor`/`invariant`/`probe`；策略切禁不清陈旧导出文件、`import *` 覆盖、`library` 类无遥测、`ingestExportedToolUses`（[host_pi.ts](../../packages/cognitive-harness/src/kernel/host_pi.ts#L2060)）硬编码 `actor: "task"`。 |
| **驱动注释与权限不符 + `reported_ok=false` 仍算采用** | `[静态+复现双证]` | `[混合：设计+实现]` | [pi_algorithm.py](../../integrations/frontier_engineering/pi_algorithm.py#L795) 注释称原生审视有 `codemode`/`bash`/`jobs`，第 8 组实测工具表无 `codemode`；第 7 组工具返回 `{"ok":false,"error":"inconclusive"}` 记 `ok=true, reported_ok=false` 仍满足 `require_adoption` 晋升（[结果](../../tmp/pi-audit-apip9ago/run/harness_pi/process-evidence.jsonl#L13)）。 |
| **TASK/ADAPT 执行基底不相交（`G-ENV` / `E-a`）+ 多轨执行分裂** | `[静态核实]` | `[架构/设计]` | TASK 无 Python 入口（`ADAPT_ONLY_TOOLS` 剥离），ADAPT 无 shell/codemode/jobs（只有无状态一次性 `python_probe`），“解题侧”与“造能力侧”互相进不了对方执行环境。 |
| **Workflow `E-1`/`E-2`/`E-3` 三重阻断** | `[静态核实]` | `[架构/设计]` | `ctx.step()` 只 staging 不触发推理（[host_pi.ts](../../packages/cognitive-harness/src/kernel/host_pi.ts#L4336)）；工具/子代理/步骤回传模型截 300/350/400 字（[#L4388](../../packages/cognitive-harness/src/kernel/host_pi.ts#L4388)）；后台作业 4 处被 `cancelAllRunning` 强杀。 |
| **WASI 同步 RPC 与无状态实例化模型冲突** | `[静态核实]` | `[架构/设计]` | [wasi_python_worker.ts](../../packages/cognitive-harness/src/kernel/wasi_python_worker.ts#L12) 一次性静态 `stdin` 使 `_replies` 恒空，同步 `_rpc` 必抛 `RuntimeError`；`pickle` 静默丢弃函数/类/模块（[wasi_python_kernel.py](../../packages/cognitive-harness/src/kernel/wasi_python_kernel.py#L62)）。 |
| **精确指纹盲区（C1）+ 手工纯性依赖声明 + 脚本转化鸿沟** | `[静态核实]` | `[架构/设计]` | 换写法即失配重复检测（[diagnostic_snapshot.ts](../../packages/cognitive-harness/src/kernel/diagnostic_snapshot.ts#L55)）；纯函数缓存依赖作者显式把变动文件纳入输入版本；`source_path` 限 12 KB 且不能直接提升 CLI 脚本（`__main__`/`argparse`）。 |

---

## 六、工程实现 vs 架构/设计专题：6 大混合陷阱

以下 6 项**最忌讳只当成局部代码 Bug 打补丁**——表面可 3 行止血，但若不重定契约仍会在相邻场景反复爆雷：

1. **G-P6 失效（`host_pi.ts:5959` 早激活）**：删掉提前 `activate()` 可临时止血；但必须解耦“组件能否被调用”与“何时开 trial 计数窗口”（牵动遗留项 C3）。
2. **回执三跳失真（无提交 / 异常 / 噪声 / 重复）**：需在 Python ↔ TS 边界确立**六维正交回执契约**（执行完成 / 内容有效 / 权威来源 / 基础设施错 / 噪声 / 重复），否则每接新 benchmark 都会重演。
3. **`success_predicate` 的 `threshold` 错算**：需将 `anchor`（比较谁）、`target`（绝对线）、`min_delta`（最小增幅）拆为正交字段，并引入机械 `inconclusive` 第三态。
4. **`checker` 虚计干预 + `G-ATTR`**：必须统一归因词表，严格拆分 **曝光 → 读取/调用 → 观察送达 → 阻断/改行动 → 净收益** 五层，不再混成一个 `interventions`。
5. **Context-Tax 降级与 Payback Gate**：修掉 `prompt` 死锁只是止血；需回答“被动注入材料如何估价值”与“平台期如何测进化边际收益”，否则开 `lambda > 0` 仍会锁死进化。
6. **`native_turn` vs `command` 双审视通道（含 `G-FOLD`）**：给 `evolution_session.ts` 补折叠能止血 4.8× 放大，但只要两套引擎继续并行，工具表、事件账本、轮数限制就会持续漂移。

---

## 七、证据基线、双线修复路线与可证伪验收

### 7.1 本次检查的版本、8 组复现索引与测试基线

- **Git 与 Blob**：审查期间分支由 `ab8fccd` 经 `e4514cf`、`4c7a8e1` 至 `650fec7`；关键文件 blob 前缀：`host_pi.ts a36c3ca`、`kernel_runtime.ts a93f745`、`trial_controller.ts 7d8314f`、`pi_algorithm.py 19ee763`、`tools/run_core_ablations.py a83e030`。
- **诊断环境**：复用 [Frontier 测试运行器](../../tests/test_frontier_cognitive_pi.py#L202)，Windows、Pi 1.10.0、`MockSSEServer`、`mock-model`、`MockTask`（缺正式任务包元数据，走测试回退）。日志位于受 Git 忽略的 `tmp/pi-audit-*/` 目录，其他 checkout 需重跑复现。

| 组 | 输入与核对点 | 本地入口 |
| --- | --- | --- |
| **1** | `pure_meta`：1 单元判据加采用要求、创建当轮调 2 次、记忆引用缺失验证器、指标带噪声 | [事件](../../tmp/pi-audit-l7we4cr_/run/harness_pi/events.jsonl) · [装配](../../tmp/pi-audit-l7we4cr_/run/harness_pi/process-evidence.jsonl) |
| **2** | 请求审视 7 次读取后结束（`adapt_rounds=6`）；下次候选让评测器抛异常 | [调度](../../tmp/pi-audit-bx3hi6ab/run/harness_pi/orchestration-decisions.jsonl) · [事件](../../tmp/pi-audit-bx3hi6ab/run/harness_pi/events.jsonl) |
| **3** | `checker` 报告与干预判据；后续技能要求零失败，当轮无提交 | [角色](../../tmp/pi-audit-xp6uw0f8/run/harness_pi/role-checks.jsonl) · [结算](../../tmp/pi-audit-xp6uw0f8/run/harness_pi/events.jsonl) |
| **4** | `full` 开 MWLE：发布 `idle_tool` 后 0 次调用，后续分数 1→2→3 | [过程](../../tmp/pi-audit-7tw4__2e/run/harness_pi/process-evidence.jsonl) |
| **5** | 从文件发布纯工具，CodeMode 与直接入口同参调用命中缓存 | [过程](../../tmp/pi-audit-r34f5p6i/run/harness_pi/process-evidence.jsonl) |
| **6** | ADAPT 写越权字段与 `next_experiment`，TASK 接受并绑定提交 | [提案](../../tmp/pi-audit-jb66ojfl/run/harness_pi/proposals.jsonl) · [过程](../../tmp/pi-audit-jb66ojfl/run/harness_pi/process-evidence.jsonl) |
| **7** | 不合规 checker 脚本走 `source_path`；工具返 `ok=false` | [过程](../../tmp/pi-audit-apip9ago/run/harness_pi/process-evidence.jsonl) |
| **8** | TASK 建工具、ADAPT 退役，核对下轮工具表、变更摘要与实际调用 | [首次](../../tmp/pi-audit-z9nbm6wf/run/harness_pi/evolution-reviews.jsonl) · [调用](../../tmp/pi-audit-addzenos/run/harness_pi/process-evidence.jsonl#L25) |

| 检查命令 / 范围 | 实测结果 | 证据边界 |
| --- | --- | --- |
| TS 测试（47 个 kernel/clbench/frontier 前缀文件） | 首轮 **536/556** 通过（20 失败：CL 11、Frontier 1、serve 2、调度 1、toy 5）；9 套件重点复跑 **85/85** | 仅证明组件与接线层 |
| `python -m pytest -q tests/test_core_ablation_runner.py` | **14/14** 通过 | 仅启动器接线 |
| `tsc --noEmit -p tsconfig.harness.json` | **43–44 条**诊断（`host_serve` 15–16、`host_pi` 8、`evolution_gate` 7、历史回放 4、`kernel_runtime` 3、其余 5） | 未达绿色闸门 |
| `node tools/check_core_boundaries.mjs` | **4 处** `best_score` 领域耦合 | 未达绿色闸门 |

**四层证据声明**：**功能正确性**部分通过（存在明确 P0/P1 反例）；**全链路可达性** Frontier Pi 子链已走通，Linux `bwrap`、CL-Bench、ARC 全链未闭环；**自主采用**与**净收益**均**未验证**（未运行付费真实模型配对对照）。

### 7.2 双线推进策略：线 A（纯实现止血）vs 线 B（架构拍板）

- **线 A（无争议纯工程实现，可立即开工）**：
  1. Linux `bwrap` `.harness_tools` 改可写绑定或宿主机预同步（不吞 `EROFS`）+ `host_pi.ts:445` 懒初始化与 `python3` 回退；
  2. `isVerifiedMemory()` 严判正面 `supported` + `latestRoleOutputs.clear()` 移至下轮消费后；
  3. `localOkOfficialFailedCount` 去重 + `component_source_promoted` 移至发布校验后 + `retire` 进 `changed_components` 并清工具表；
  4. `pi_algorithm.py` 透传 `infra_fault`/顶层 `noise` + `min` 方向全链路对齐 + `revise` 继承旧元数据 + 散文 `When:` 校验 + `guardRead` `realpath`；
  5. `evolution_session.ts` 接入工具折叠 + `native_turn` 补 `review` 事件与 `adapt_rounds` 硬限 + `computation_reuse` TS/Py 顶层 Schema 对齐 + 消融配置对齐。
- **线 B（架构/设计决策清单，先定案再重构）**：
  1. 拍板 **`G-0`**（TASK 现场沉淀 vs ADAPT 集中造能力）与 **`G-ENV`**（解除 TASK/ADAPT 执行基底隔离）；
  2. 拍板 **`G-ATTR`**（单一归因真值源）与**六维正交回执 / 三值谓词契约**；
  3. 拍板 **`G-P`**（TASK 全局总预算 + 不可裁切底线 + Frontier 压缩策略）与 **`C2`**（多编排所有权规则）；
  4. 完成线 A/B 并拿到真实模型可信基线后，再推进 **Stage E（Code-native 重构）** 与 **MWLE/经济学公式重设计**。

### 7.3 统一分批优先级与最小可证伪检验矩阵

| 批次 | 优先级 | 核心修复项 | 最小可证伪判别实验 |
| :---: | :---: | --- | --- |
| **1** | **P0a** | `trial_controller` `threshold`/末值/`inconclusive`/`noisy`/`min`；回执三跳透传与隔离无提交/异常/重复；`isVerifiedMemory()` 严判正证；消除 Pi 早激活击穿 G-P6；收敛 `G-ATTR` 与 `checker` 报告/干预分离；修复 `latestRoleOutputs.clear()` | 固定同版本与窗口，送有效/无效/无提交/评测异常/重复/噪声/缺基线/最小化回执核对权威与判决；Pi 活路径验证创建当轮试用仅落 `trial_invocations`；验证 4 种记忆状态仅正证注入；验证 `checker` 输出送达下轮且不自动记干预 |
| **2** | **P0b** | Linux `bwrap` `.harness_tools` 可写/预同步与 `"python"` 回退；`G-FOLD` 接入与 `native_turn` `adapt_rounds` 硬限；MWLE 须检 `window_invoked` 且噪声优先；`localOkOfficialFailedCount` 去重；退役进 `changed_components` 并清工具表；`component_source_promoted` 后移；对齐消融开关 | Linux `bwrap` 内 `import harness_ctx` 与导入 L1 工具均成功；8 轮 `command` 审阅不再二次方膨胀，2 轮预算双通道等价拦截；未调用工具分数上涨窗口得 0/−0.5 而非 +1；退役后下轮工具表移除且 `changed_components` 含 `retired:true` |
| **3** | **P1** | TASK 全局 Prompt 预算与 `stateCap=600` 保底 `Refuted`/`Laws`；`native_turn` 补 `review` 事件与 `review_finding`、修正则与重开；修 Dossier `seq` 平局/删段反向、`experiment_ledger` 趋势倒置；修 Payback 死亡螺旋与 `prompt` 降级死锁、向 TASK 暴露 Token；对齐 `computation_reuse` Schema 与短路、CL-Bench `probation` 与压缩战略 | `stateCap=600` 下 4 条长 `Facts` 后仍保 `Refuted`/`SupportedLaws`；Python `cache_reuse` 写入后 TS 100% 命中；降级 `prompt` 修订后立即可见；TASK prompt 可见当前 token 与剩余预算 |
| **4** | **P2** | 替换 `live().at(-1)`（`C2`）、修 `revise`/散文 `When:`/`isInvariantRole()`/`guardRead` 符号链接；修 `workflow_runtime` 预算/`contradiction`/QuickJS 吞异常、`ControlPlane`、`EventLog` $O(N^2)$、原子写、`host_pi_jobs`/AST/WASI；清零 4 处边界违规与 43–44 条 `tsc` 错、拆 `host_pi.ts`、补 CI 与跨臂比较器；推进 Stage E（`G-0`/`G-ENV`/`G-P`、`E-1/2/3`） | `tsc` 与 `check:boundaries` 归零；固定初态/模型/预算/快照做单因素真实模型配对对照，联合验收任务完成度、父子总 token、墙钟、管理轮、反证保留与合理不使用 |

判定依据见 [开发工作流](../development-workflow.md#L9) 和 [自进化 Agent 设计宪法](../SELF_EVOLVING_AGENT_CONSTITUTION.md)。
