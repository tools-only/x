# Frontier 路线 A 架构设计与实现规格：`cognitive_pi`（Pi 原生 CodeAct L0 + L1–L5 自进化微内核）

日期：2026-12-16（Asia/Shanghai）。状态：设计（待在分支 `tools-only/frontier-evolution-fixes` 上按阶段实现与验证）。  
基线分支：`tools-only/frontier-evolution-fixes`（HEAD `991a44f`，已包含 Step 0–3：无 `bwrap` 降级与用量遥测、最佳分确认与有界重评/早停、平台期父节点切换、组件归因与可选非只读 Trial）。  
遵循：[开发宪法与流程](../development-workflow.md)、[自进化 Agent 设计宪法](../SELF_EVOLVING_AGENT_CONSTITUTION.md)、[变更记录模板](../templates/meta-harness-change.md)。

---

## 1. 问题与命题（Meta-Harness 变更记录）

- **真实失败/机会及材料**：
  - **运行观察（第三方 Frontier 日志，本地无留存）**：在 JobShop/abz 与 Quantum 上运行 `cf207a6`（主臂与无沙箱臂）及 `mem9ddf651` 显示：
    1. 能力边界受限：无沙箱时本地工具（`jssp_local_eval`/`jssp_quick_bench`）完全不可用，只能花 ~4.5min 全量盲试；即便有沙箱，纯 Python 启发式耗时 ~270s/300s、难以跨算法族突破（JobShop 在 it27 后 38 轮零提升，Quantum 100 轮 0 提升）。
    2. 自进化悬浮与退化：演化产出几乎不被消费（主臂 `components_used` 3/65、Quantum 1/101、`mem9ddf651` 2/47），只有挂成自动 preflight 的 `jssp_budget_preflight` 高频运行；演化内容偏向“单杠杆记账/清单”，未能推动算法族重构。
  - **本仓库代码事实（已核对）**：
    1. 当前 Frontier 主臂运行在手写的 JSON 协议壳 `packages/cognitive-harness/src/kernel/host_serve.ts` 上：`python_workspace.ts` 硬编码 `timeout_ms: 5000`、仅挂载空 `/scratch`、硬依赖 `bwrap --unshare-net --unshare-pid`；`host_serve.ts` 将 `run_process` 默认写死为 `["/usr/bin/g++"]` + `4000ms`；单次 `propose` 被 `Math.min(8, request.max_turns)` 硬截断；`algorithm.py` 未将 `spec.agent_files` 的公开数据/样例挂载进工作区。
    2. 仓库内已经具备基于原生 Pi 工具调用的通用宿主 `packages/cognitive-harness/src/kernel/host_pi.ts`、`src/autoresearch_pi/pi_kernel.py` 和 `integrations/frontier_engineering/bare_pi.py`；本机已安装 `@earendil-works/pi-coding-agent` `1.10.0`（支持原生 `read`/`edit`/`write`/`bash`/`grep`/`find`/`ls`、`--no-mcp`、`tool_call` 拦截、`terminate: true` 动作边界、`codemode` 扩展及 `ctx.modelRegistry.streamSimple`），仓库 `package.json` 仍固定 `0.87.0`。
- **窄命题**：将 Frontier 执行面迁移到基于 Pi 原生编码工具（L0：`file` + `terminal` + `code_exec` + 授权只读公开资产 + 弹性单候选工程轮次）的 `cognitive_pi` 臂，并把 `tools-only/frontier-evolution-fixes` 的 L1–L5 自进化微内核（含 Step 0–3 噪声确认、平台切换、组件归因与真实 Trial）统一挂载在其上，能够在不破坏防作弊隔离边界的前提下，既释放真实工程级 CodeAct 能力，又让 L1–L5 产出的 Meta 能力通过低摩擦/自动入环点直接指导后续任务求解。
- **减少的负担**：
  - 消除模型在 `python_eval` 字符串里转义改代码、手工计算 SHA-256 提交的仪式成本（宪法第五条之一）；
  - 消除无 `bwrap` 容器环境中本地验证全面瘫痪导致的 4.5min 全量盲试；
  - 消除 `Math.min(8, max_turns)` 硬截断对深度原型开发与本地基准验证的阻断；
  - 保留 `cognitive_harness`（旧 L0）与 `cognitive_pi(evolution_arm=fixed)`（强 L0 无自进化）作为干净对照臂，解耦“L0 能力边界”与“L1–L5 自进化增益”。
- **适用条件、合理不使用条件与推翻条件**：
  - 适用：需要代码编辑、编译、本地基准/剖析、多轮工程迭代的 Frontier/工程优化类任务。
  - 合理不使用：纯结构化问答或无本地文件系统需求的环境（如 CL-Bench 默认继续 `--no-builtin-tools`）；当任务中当前方法与组件已充分时，`ADAPT` 以零修改结束属合理不使用。
  - 推翻条件：
    1. 离线接线验收失败（越界读写未被拦截、SSE 流阻塞、核心边界违规或破坏现有 `cognitive_harness`/`CL-Bench` 回归）；
    2. 后续授权真实 provider 对照中，`cognitive_pi(fixed)` 未能相对 `cognitive_harness` 显著提升工程验证效率或分数上限，或 `cognitive_pi(full)` 相对 `cognitive_pi(fixed)` 只增加管理开销而无任务质量/效率净收益。
- **范围及非目标**：
  - 本次范围：在 `tools-only/frontier-evolution-fixes` 上实现 `cognitive_pi` 全栈（`host_pi.ts` 泛化 + `pi_launcher.py` + `eval_state.py` + `frontier_adapter.ts` + `pi_extension.ts` + `pi_adapt_prompt.md` + `pi_algorithm.py`）及完整离线单测/真实 Pi RPC 集成测试。
  - 非目标：不删除/改写 `cognitive_harness`（`algorithm.py`/`host_serve.ts`）或 `bare_pi.py`；不修改 ARC 路径；不启动未授权的付费真实 provider 运行；不把任何具体任务名或算法提示写进代码/提示词。

---

## 2. 核心架构澄清

### 2.1 在本方案中，如何体现 **CodeAct**？

**核心澄清**：CodeAct 不是“把所有动作都塞进一个封闭的 5 秒 Python 沙箱”。**CodeAct 的本质是：以可执行代码作为一等动作媒介，把数据读取、循环遍历、条件分支、编译剖析、多候选对比与工具组合卸载到代码执行层，只把提纯后的结构化证据与产物返回给 LLM 上下文。**

旧版 `host_serve.ts` 把“Meta 组件计算盒”和“任务工程执行面”混在同一个无数据、无终端、5 秒超时的 `python_eval` 里，导致 CodeAct 空有形式而无法发力。路线 A（`cognitive_pi`）将 CodeAct 拆解为**四层递进、共享同一工作空间与权限边界的可执行代码体系**：

| 层次 | 载体与入口 | CodeAct 的具体体现 | 解决的旧版断点 |
| :--- | :--- | :--- | :--- |
| **1. 任务工程级 CodeAct** | Pi 原生 `bash` + `read`/`edit`/`write`/`grep`/`find`/`ls`，作用于持久 `workspace/` + 只读 `task_files/` + 只读 `.archive/` | Agent 编写并运行完整的本地脚本：一次性读取 `task_files/` 公开实例、编译 C++/Cython、对多个算法变体跑本地多随机种子基准、用 `cProfile`/计时定位热点，只输出 10 行对比表回上下文。 | 替代 5s 纯 stdlib 盲写与 4.5min 官方全量盲试；实现 DSH/Hermes 级真实工程验证闭环。 |
| **2. 仪器化与沉淀级 CodeAct** | 持久化 `python` REPL（共享 `cwd = workspace/`，默认超时 30s）+ `@tool` 发布 + `.harness_tools/` 只读镜像 | 当探索脚本需要跨迭代复用（如代理评测器、不变量检查器、热点剖析器），Agent 用 `@tool` 直接将其固化为版本化 L1 组件；内核同时将其注册为 **Pi 原生一等工具**（`mountTool`）并镜像到 `.harness_tools/` 供 `bash` 脚本 `import`。 | 消除“写了组件却没人调用”的摩擦——同一段沉淀代码既可被 LLM 原生调用，也可被终端脚本直接复用。 |
| **3. 跨工具编排级 CodeAct（可选实验能力）** | Pi `1.10.0` 内置 `codemode`（QuickJS-WASM 沙箱，通过配置开关 `enable_codemode` 显式启用，默认 `false`） | 允许 Agent 在单段脚本内用程序控制流（循环/条件/过滤/聚合）组合调用多个 `ctx.tools`（`read`/`bash`/`python`/`read_component`/`consult`/动态 `@tool`），不让中间大输出进入 LLM 对话。 | 在 Pi `1.10.0` 上天然支持工具级 CodeAct 编排；保持默认关闭以便后续单独做单因素消融，兼容 `0.87.0`。 |
| **4. 隔离实证级 CodeAct** | L4 `consult({ question, readonly_verify: true })` | 子代理不再只做纯文本推测，而是可在隔离只读视图中调用 `read_workspace_file` 与 `python_probe` 写代码做反例检验或小规模复杂度/算法对比，探针源码持久化至 `consult_probes/`，只向父循环返回“结论 + 量化指标 + `probe_ref`”。 | 实现父（决策）与子（代码实证）的上下文隔离分工，直接承接 [deferred-research-todos.md](../deferred-research-todos.md) §B/§C。 |

---

### 2.2 如何实现在自进化过程中**既能产生 Meta，又能真正指导具体任务优化**？

旧版运行暴露了自进化的典型陷阱：**“悬浮的记账型 Meta”**——`evolve` 产出了一堆原则清单、参数台账和文字总结，但主循环很少消费，且无法打破局部最优。反之，如果只在 `evolve` 里直接修改某一次任务代码，又退化成了对象层补丁而非可复用 Meta。

路线 A 通过 **五条硬连线机制** 建立 **Task ↔ Meta 双向因果闭环**（严守“无悬空产物”原则：每个 Meta 产物都明确定义**如何自动/低摩擦进入下一轮任务循环、替代什么重复工作、如何被下一轮任务结果反馈与淘汰**）：

```mermaid
flowchart TB
  subgraph TaskLoop["对象层: TASK 求解循环 (Pi 主会话)"]
    T1["接收同步上下文:\nWorldState + 活跃L1-L5 + Latest ADAPT handoff + 已选父谱系"]
    T2["原生 CodeAct 工程探索:\n读 task_files/ -> 编代码/编译/本地bench -> 调 L1工具 / consult"]
    T3["submit_candidate:\n自动触发 L1 preflight/invariant 门禁 -> 拦截则当场修"]
    T1 --> T2 --> T3
  end

  subgraph Official["权威外部反馈 (外环 Python)"]
    E1["官方 evaluator 打分 + Step 1 噪声确认/方差记录"]
    E2["写入 public-events.jsonl -> /_cognitive_sync"]
    E1 --> E2
  end

  subgraph MetaLoop["元层: ADAPT 自进化审视 (/_cognitive_adapt, 交付件只读)"]
    M1["审阅对象 = 自身 Harness + 过程事实:\ncomponent_attribution (shown->used->delta) + diagnostics + 失败/停滞证据"]
    M2["产出/修订/淘汰 L1-L5 Meta 制品\n(禁止直接修改目标求解器代码)"]
    M3["写入 evolution-latest.json (ADAPT handoff) + 更新活跃组件/策略"]
    M1 --> M2 --> M3
  end

  T3 --> E1
  E2 -->|"1) 自动触发 L1 sensor/digest 与 L2 verify\n2) 执行 L5 afterSettle/policy -> 输出 controls\n3) 更新 Trial 状态 (promoted/rolled_back/dormant)"| M1
  M3 -->|"下一轮 before_agent_start 自动注入 +\ncontrols 驱动外环父节点/阶段/门禁切换"| T1
```

#### 五条具体落地机制

1. **对象层与元层严格分工，共享同一实证底座**
   - **TASK（对象层）**负责求解器代码与本地实验；**ADAPT（元层）**对交付件只读（宪法第四条），专门诊断“为什么刚才的求解过程盲试、慢、重复踩坑、陷入局部最优”，产出作用于**后续多轮**的 Meta 能力。
   - 两者共享 `public-events.jsonl`（权威分数、噪声区间、失败诊断）、`process-evidence.jsonl`（工具耗时与失败）、`component_attribution`（组件归因）与只读工作区事实。

2. **L1–L5 每类 Meta 产物都有明确的“下行入环点”，直接改变下一轮具体任务动作**

| Meta 层级 | 自进化产出的 Meta 制品 | 进入下一轮具体任务优化的硬连线入口 | 对具体任务优化的实际指导效果 |
| :--- | :--- | :--- | :--- |
| **L1 可执行仪器（`tool`）** | `preflight`/`invariant` 校验器、`sensor`/`digest` 剖析器、本地代理基准/性能剖析工具 | ① `preflight`/`invariant` 在 `submit_candidate` 前**自动运行**，拦截不合格候选免于浪费 4.5min 官方评测；② `sensor`/`digest` 在每次评测回执到达时**自动提取结构化指标差/退化项**注入上下文；③ 普通工具既挂载为 **Pi 原生一等工具**，又镜像到 `.harness_tools/` 供 `bash` 脚本直接 `import`。 | 把“口头注意超时/格式/性能”变成**机械拦截与秒级本地预筛仪器**。 |
| **L2 实证世界模型（`memory` + `verify`）** | 带实测数据与 `check:tool:<name>` 验真规则的**瓶颈定律、噪声带边界、已证伪算法族结论** | `before_agent_start` 注入活跃视图；每次新回执同步自动运行 `check:tool`，一旦出现反例自动标为 `contradicted` 并通知 `ADAPT` 修正。 | 让下一轮求解直接建立在**已验证的瓶颈与噪声认知**之上，避免重复验证已被证伪的方向。 |
| **L3 条件化方法（`skill` + `when`）** | 带机械条件（如 `when="no_progress>=2"`、`when="invalid_streak>=1"`）的实验与重构流程 | 平时零注入不占上下文；满足 `WorldState` 机械条件时由 `before_agent_start` **自动挂载正文**。 | 困境出现时精准触发对应方法（如平台期结构重构/对照基准流程），顺风时不干扰执行。 |
| **L4 隔离研究角色（`subagent` / `consult`）** | 专职瓶颈剖析、竞争算法族对比、独立反例复核的子代理角色 | TASK 通过 `consult({ name?, question, readonly_verify: true })` 调用，子代理带只读文件与 `python_probe` 实证验证后，只回传量化对比结论与 `probe_ref`。 | 在不污染主循环上下文的情况下，对多个竞争算法假设做独立代码级预研，直接指导主循环选型。 |
| **L5 搜索与资源控制流（`orchestration` / `policy`）** | 可执行 `// loop-policy-ts-v1` 或 `// workflow-ts-v1`（`afterSettle` + `controls`） | `_cognitive_sync` 结算时真实执行，其返回的 `controls`（`parentSelection: "root"\|"diverse"\|"best"\|"<id>"`、`phase`、`verifyBeforeSubmit`、`precheckTools`、`allowConsult`）通过 `sync-<seq>.json` 直接控制外环 Python！ | **直接重塑下一轮搜索拓扑**：例如平台期把 `parentSelection` 切回 `"root"`、开启 `verifyBeforeSubmit=true`，外环立即把目标文件切回基线（同时保留本地基准脚本），迫使下一轮开启新算法族分支。 |

3. **ADAPT Handoff（元层意图的显式交接）**
   - 每次 `ADAPT` 产出变更后，将简洁的 `diagnosis`、`note` 及 `changed_components` 写入 `evolution-latest.json`，由下一轮 `before_agent_start` 渲染为 `Latest ADAPT handoff`，让任务 Agent 第一时间知道新增了什么仪器/约束/阶段切换意图，而不必自己翻日志猜。

4. **归因与自然选择淘汰（防止 Meta 退化成货架垃圾）**
   - 复用 `tools-only/frontier-evolution-fixes` Step 3（`991a44f`）已实现的 `system.componentAttribution()` 和非只读 Trial（`advisoryTrials: false`）：
     - 精确追踪每个组件的 `shown`、`used_explicit`、`used_automatic`、`outcomes_after`、`score_delta`、`elapsed_ms`、`trial_status`；
     - `ADAPT` 审阅视图直接呈现该归因表；开放 `allowRetireAnyKind: true` 允许淘汰任意种类的失效组件；
     - 真正带来任务提分或验证提速的组件通过 Trial 晋升保留；长期展示未消费或导致退化的组件自动转入 `dormant` 或被回滚/淘汰。

5. **事件驱动的审阅节拍（避免盲目高频空转）**
   - `defaultEvolution` 采用事件驱动（`invalid` / `improved` / `no_progress` 配合有界冷却），把 `ADAPT` 模型预算集中在真正有信息量的拐点（失败、突破、停滞），而不是每轮机械空转。

---

### 2.3 面向 Agent 的可见入口契约（防止“人看懂了、Agent 看不到/不会用”）

> **架构自查结论**：仅有后端接线（如 `.harness_tools/`、`readonly_verify`、`sync-<seq>.json` 的 `controls`、`task_files/`）而未把精确入口放进 **Agent 的工具 Schema、运行时自身视图（Self-View）和回执**，会导致典型的“悬空能力（dangling capabilities）”。另一方面，按 [开发流程](../development-workflow.md) §5，也不能靠堆砌长篇系统提示词说教，而应将入口**零冗余地嵌入每个真实调用点**。

本方案将全部面向 Agent 的入口显式固定为以下 **四处低常驻成本契约**（实现时必须逐项落地，并在 Phase 4 测试中直接断言它们进入了实际发往模型的请求）：

#### 入口 1：工具 Schema 与 Description（模型每次规划都会原生阅读，零额外提示段）
每个工具的 `description` 必须准确反映当前实际生效的 CodeAct 与 Meta 能力（彻底替换 `host_pi.ts` 中沿用自 CL-Bench 的旧文案）：
- **`bash` / `read` / `edit` / `write`（Pi 原生工具）**：配合 `before_agent_start` 的工作区契约，明确工作区持久且可直接编排脚本、编译与本地基准验证。
- **`python`（持久化 CodeAct 工具）**：
  - `description` 必须写明：运行目录与 `workspace/` 共享；变量跨回合持久；用 `@tool(role=...)` 发布的函数会自动版本化并**同时**注册为原生可调用工具与镜像到 `.harness_tools/<name>.py`（可直接在 `bash` 脚本里 `import`）。
- **`submit_candidate`（官方评测提交边界）**：
  - `description` 必须写明：提交会触发**外部官方评测**（耗时远高于本地验证）；提交前会自动运行所有活跃 `preflight`/`invariant` 工具；常规优化应先用 `bash`/`python` 在本地验证改动后再提交；仅在需核实评测噪声时传 `allow_retest=true`。
- **`consult`（L4 隔离实证工具）**：
  - `description` 必须写明：`name` **可选**（省略即发起一次性隔离调查）；设 `readonly_verify=true` 时，子代理可在只读工作区中运行 `read_workspace_file` 与 `python_probe` 写代码做对比/反例检验，并只回传简洁实证结论与 `probe_ref`，不污染主上下文。
- **`reflect_component`（L1–L5 反射入口）**：
  - `description` 必须精确列出当前 Pi 宿主**真实接通的生效位置**（禁止给未接通功能画饼）：
    - `tool`：`role="preflight"|"invariant"` 在 `submit_candidate` 前自动运行；`role="sensor"|"digest"` 在每次官方评测回执同步时自动运行；无 `role` 工具既作为原生工具直接调用，也可在 `bash` 通过 `.harness_tools/` 导入。
    - `memory`：自动注入上下文；含 `check:tool:<name>` 时在每次回执自动验真，反例自动标 `contradicted`。
    - `skill`：设 `when`（如 `no_progress>=2`、`invalid_streak>=1`）在条件满足时自动挂载正文，否则按需 `read_component`。
    - `subagent`：供 `consult` 选用。
    - `orchestration`：支持 `// loop-policy-ts-v1` 与 `// workflow-ts-v1`（仅 `afterSettle` 生效）；其输出的 `controls`（`parentSelection`、`phase`、`verifyBeforeSubmit`、`precheckTools`、`allowConsult`）会真实作用于下一轮外环调度。

#### 入口 2：`before_agent_start` 自动注入的紧凑自身视图（Host-Generated Self-View，常驻 ≤ ~450 字符）
遵守宪法第三条（宿主自动产生可信自身视图，不靠 Agent 猜）：
1. **L0 执行面与经济性事实块**（全为客观事实，不带领域策略）：
   ```text
   [Execution Surface]
   workspace=. (RW, persistent across iterations; local bench/helper/build files survive parent switches)
   task_files=./task_files (RO, <N> authorized public files); archive=./.archive (RO, <M> evaluated candidates)
   harness_tools=./.harness_tools (RO, <K> live L1 tools importable in bash/python)
   [Unit Economics]
   last_official_eval_s=<sec|unknown>; unit_tool_calls_left=<remaining>/<max>; model_calls_left=<rem>; wall_left_s=<sec>
   ```
   > **为什么放 `last_official_eval_s`**：让模型通过客观数字直观感知“官方评测需 ~270s、本地 `bash`/`python` 脚本只需几秒”，从而自主倾向先写本地 CodeAct 验证/对比脚本，而不是用口号硬压。
2. **精确的组件可用面索引**（修复 `host_pi.ts:963` 旧标签 `[callable in python]`）：
   - 无 `role` 的 L1 工具标为 `[direct tool + .harness_tools/<name>.py]`；
   - `preflight`/`invariant` 标为 `[auto before submit_candidate]`；
   - `sensor`/`digest` 标为 `[auto on eval receipt]`；
   - `skill` 命中 `when` 时自动展开正文，未命中标为 `[on-demand: read_component]`；
   - 明确列出 `Wired L5 controls -> next iteration: parentSelection, phase, verifyBeforeSubmit, precheckTools, allowConsult` 及当前生效值。

#### 入口 3：每轮迭代 Prompt 的简洁操作引导（位于 `queryMarker` 之下，仅 3 行）
在 `pi_algorithm.py` 构造的每轮 user prompt 中，除了客观输入（目标文件、只读 `task_files/` 清单、选中父节点及原因、最新官方评测分数/方差/诊断），附上简洁、领域中性的工作契约（不教具体算法，只标明可用路径）：
1. 可先用 `read`/`bash`/`python` 检查 `task_files/`、`.archive/` 与热点性能，用单段脚本在本地完成多方案对比或验证，只保留关键结论；
2. 已有 L1 工具可直接调用或在脚本中从 `.harness_tools/` 导入；遇到竞争假设或平台停滞，可用 `consult(question=..., readonly_verify=true)` 做隔离代码预研；
3. 本地确认目标文件 `<target_name>` 准备就绪后，调用 `submit_candidate` 触发官方评测。

#### 入口 4：`ADAPT`（Meta 审阅）侧的双向代码可见性
为让 `ADAPT` 能从 Task 侧的 CodeAct 活动中提炼真正的 Meta（而不是闭眼写空话）：
- 在 `ADAPT` 工具集中新增两个**只读**工作区工具：`list_workspace_files()` 与 `read_workspace_file(path, start_line?, end_line?)`（受 `workspacePolicy` 约束，严禁写工作区/改求解器）。
  - 作用：`ADAPT` 可以看到 Task 在 `workspace/` 里反复手写的本地校验/剖析脚本，从而将其沉淀、参数化为跨轮复用的 L1 `@tool`（自动挂载为 `preflight`/`sensor` 或进入 `.harness_tools/`），把“一次性 Task CodeAct 脚本”升级为“持久 Meta 能力”。
- 在 `ADAPT` 的 `dossier` 中固定提供：`workspace_files` 摘要、`last_official_eval_s`、`unit_tool_summary`（本轮各工具调用次数与耗时）、`component_attribution`（`shown -> used_explicit/used_automatic -> score_delta`）、`diagnostics`、`wired_l5_controls`（可调旋钮清单与当前值）。

> **诚实的验证边界**：以上四处入口落地后，离线集成测试只证明**入口 100% 到达模型请求（全链路可达）**；模型是否会据此自主写出高质量的多变体本地 CodeAct 脚本、主动消费 `.harness_tools/` 与 `consult(readonly_verify=true)`、以及在平台期主动修改 L5 `parentSelection`，属于**自主采用**层级，必须通过后续真实 provider 运行的漏斗日志（暴露 → 调用 → 改变后续提交 → 净收益）验证。

---

## 3. 系统架构与运行目录隔离布局

```text
<output_dir>/
├── run_meta.json                 # git_head / pi_version / isolation_mode_effective / measurement_conditions
├── history.jsonl                 # 与 algorithm.py 字段口径兼容的评测与演化事件流
├── result.json                   # 最终摘要
├── candidates/                   # 仅外环 Python 可写，严禁 Pi 工作区修改
│   ├── candidate_000.<ext>       # 初始程序（每轮校验 initial_hash 不可变）
│   └── candidate_001.<ext> ...
├── harness_pi/                   # 位于 workspace 之外！仅扩展可读写（denyPaths 禁止模型工具访问）
│   ├── frontier-pi-config.json   # Python 写给 pi_extension.ts 的配置
│   ├── public-events.jsonl       # 外环同步给 Pi 的公开输入与评测回执
│   ├── sync-<seq>.json           # /_cognitive_sync 确认回执（含 adapt_due / controls / no_progress_streak）
│   ├── adapt-ack.json            # /_cognitive_adapt 确认回执
│   ├── session.jsonl             # Pi 会话文件
│   ├── pi-events.jsonl           # Pi RPC 事件日志
│   ├── consult_probes/           # consult readonly_verify 持久化探针源码
│   ├── .pi-agent/                # models.json（指向本地 StreamingBudgetProxy）+ settings.json
│   └── components/ / events.jsonl / process-evidence.jsonl / evolution-latest.json / child-usage.jsonl
└── workspace/                    # Pi 的 cwd（读写工作区，跨迭代持久保留 Agent 建的本地脚本/编译产物）
    ├── <target_name>             # 当前迭代编辑目标文件（每轮按 parentSelection 同步）
    ├── task_files/               # [只读] 仅含 Task.md + constraints + spec.agent_files 公开资产
    ├── .archive/                 # [只读] 已评测候选快照 candidate_000..N.<ext>（供 diff/read）
    └── .harness_tools/           # [只读, 可选] 活跃 L1 Python @tool 镜像，便于 bash 脚本直接 import
```

---

## 4. 模块级详细设计与接口契约（供 DeepSeek 实施）

### 核心红线（必须严格遵守）
1. **内核边界检查**：`node tools/check_core_boundaries.mjs` 必须 **0 violations**。`packages/cognitive-harness/src/kernel/` 下严禁出现：
   `frontier_engineering | continual_learning_bench | CLBENCH | Frontier | candidate_code | failed_candidate_code | public_metrics | evaluated_history | parentSelection | editMode | pairedRatioDelta | relative_score | best_score | candidate_ids`
2. **禁止导入 `integrations/frontier_engineering/runtime.ts`**：其顶层会立即执行 `await serveHost(...)` 阻塞在 stdin。必须先把纯函数抽离到 `frontier_adapter.ts`。
3. **100% 兼容现有路径**：不得破坏 `cognitive_harness`（`algorithm.py`）、`bare_pi`（`bare_pi.py`）和 `continual_learning_bench`（`extension.ts` / `system.py`）的既有接口与测试。

---

### 模块 A：泛化通用 Pi 宿主 — `packages/cognitive-harness/src/kernel/host_pi.ts`

向 `PiHostOptions` 新增完全向后兼容的可选字段（全部领域中性命名）：

```ts
export type PiWorkspacePolicy = {
  /** Agent 读写工作区根目录（绝对路径）。 */
  workspaceRoot: string;
  /** 允许只读但禁止写入/编辑的路径列表（绝对路径）。 */
  readonlyPaths?: string[];
  /** 禁止读写与 shell 引用的路径列表（绝对路径，如状态目录与外部候选目录）。 */
  denyPaths?: string[];
  /** 成功执行后计入 localVerificationsThisUnit 的工具名，默认 ["python"]。 */
  localVerificationTools?: string[];
  /** 是否注册内置 python 持久工具，默认 true。 */
  enablePythonTool?: boolean;
  pythonCwd?: string;
  pythonTimeoutMs?: number;
  /** 是否注册原有仅限 .md 的 work 工具，默认 true；启用原生 read/write/edit 时设为 false。 */
  enableWorkTool?: boolean;
  /** 单次提交周期内的最大非提交工具调用软上限（不设则不限，彻底移除 Math.min(8, ...) 硬截断）。 */
  maxToolCallsPerUnit?: number;
  /** 可选只读镜像目录：自动同步活跃 L1 tool 源码与 __init__.py 供终端脚本 import。 */
  exportToolsDir?: string;
  /** 领域扩展自定义的 tool_call 拦截钩子。 */
  onBeforeToolCall?: (event: { toolName: string; input: Record<string, unknown> }) => { block: true; reason: string } | void;
};

export type PiSubmissionPrepResult =
  | {
      ok: true;
      action: Record<string, unknown>;
      artifactSha256?: string;
      allowRetest?: boolean;
      preflightArgs?: Record<string, unknown>;
      details?: Record<string, unknown>;
    }
  | { ok: false; error: string };

export type PiHostOptions = {
  // ... 保留全部既有字段 ...
  allowedLayers?: readonly CapabilityLayer[];
  allowedCarriers?: readonly Kind[];
  advisoryTrials?: boolean;                    // 默认 true（兼容旧行为）
  trialWindow?: number;                        // 默认 2（范围 1..20）
  enforceUsageForRevise?: "always" | "after_exposure" | "off";
  seedMethodSkill?: boolean;                   // 默认 false（兼容 CL-Bench）
  allowRetireAnyKind?: boolean;                // 默认 false（兼容 CL-Bench）
  defaultEvolution?: {
    mode: "periodic" | "on_events";
    everyNUnits?: number;
    onEvents?: string[];
    maxRounds?: number;
    noProgressCooldown?: boolean;
  };
  workspacePolicy?: PiWorkspacePolicy;
  submission: {
    name: string;
    detailsKey: string;
    description?: string;
    parameters?: TSchema;
    prepareSubmission?: (
      args: Record<string, unknown>,
      ctx: { syncedSequence: number; lastTask: Record<string, unknown> },
    ) => Promise<PiSubmissionPrepResult> | PiSubmissionPrepResult;
    getEvaluatedHashes?: () => { evaluated: Record<string, string>; retested?: readonly string[] };
  };
  earlyStop?: {
    enabled: boolean;
    toolName?: string;                         // 默认 "stop_search"
    minNoProgressStreak?: number;
  };
  consultPolicy?: {
    allowTransient?: boolean;                  // 允许不填 name 的单字段 consult({ question })
    maxPerUnit?: number;                       // 默认 2
    enableReadonlyVerify?: boolean;            // 允许 consult 子会话只读读文件 + python_probe
    maxVerifyRounds?: number;                  // 默认 4
  };
};
```

#### `host_pi.ts` 7 项具体改造

1. **透传 Step 0–3 内核参数**：向 `createSelfEvolutionSystem` 透传 `allowedLayers`、`allowedCarriers`、`advisoryTrials`、`trialWindow`、`enforceUsageForRevise`、`seedMethodSkill`。当 `allowRetireAnyKind === true` 时，`reflect_component` 允许 `op: "retire"` 作用于所有 `kind`。`reserved` 工具名加入 Pi 内置工具名 `["read", "write", "edit", "bash", "powershell", "grep", "find", "ls"]` 及 `earlyStop.toolName`。
2. **注册 `pi.on("tool_call")` L0 路径守卫与单周期工具计数**：
   - `read`/`grep`/`find`/`ls`：解析目标路径（相对路径相对 `workspaceRoot`），阻止访问 `denyPaths` 或逃逸到 `workspaceRoot` 之外（除非命中 `readonlyPaths`）。
   - `write`/`edit`：阻止写入 `readonlyPaths`、`denyPaths` 或 `workspaceRoot` 之外。
   - `bash`/`powershell`：防御纵深拦截直接引用 `denyPaths` 规范路径的命令（主隔离边界由外层 OS/`bwrap` 与无 Key 环境保障）。
   - `maxToolCallsPerUnit`：统计当前提交周期的非提交工具调用次数；达上限时拦截非提交/非停止工具并提示用提交工具交付；每次成功提交或同步新 `input` 时归零。
   - 在 `pi.on("tool_execution_end")` 中，若 `toolName` 命中 `workspacePolicy.localVerificationTools` 且 `!isError`，调用 `system.control.afterToolCall({ name: toolName, op: toolName, isLocalVerification: true }, { ok: true })`。
3. **Python 持久工具与 `.harness_tools/` 只读镜像**：
   - 支持 `workspacePolicy.pythonTimeoutMs`、`workspacePolicy.pythonCwd`（若 `PythonKernel` 当前未暴露 `cwd`，给 `packages/cognitive-harness/src/pi_task_python_kernel.ts` 加可选 `cwd?: string` 透传给 `spawn`）。
   - 支持 `enablePythonTool === false`、`enableWorkTool === false`。
   - 若设置 `exportToolsDir`，初始化及每次工具 `define`/`redefine`/`retire`/`restore` 后同步活跃工具源码为只读 `.py` + `__init__.py`（retire 时清理旧文件）。
4. **提交工具（`submission`）与早停工具（`earlyStop`）**：
   - 先执行 `prepareSubmission`（失败则返回错误且不 `terminate`）；
   - 调用 `system.control.beforeToolCall({ name, op: "submit", isSubmission: true, artifactSha256, evaluatedArtifactHashes, retestedArtifactHashes, allowRetest })`（复用 Step 1 重复/重评门禁）；
   - 自动运行所有活跃 `role="preflight" | "invariant"` 工具，参数用 `preflightArgs ?? { task: lastTask, draft: action, sequence: syncedSequence }`，记录 `bound_use`（带 `via: "precheck", automatic: true`）与 `receipt`（`provenance: "agent_precheck"`）；
   - 全部通过则返回 `terminate: true` 与 `evidence: { arc_action_boundary: true }`；
   - 若开启 `earlyStop`，注册 `stop_search({ reason, evidence })`，校验 `minNoProgressStreak` 后返回 `details: { early_stop: { reason, evidence } }` + `terminate: true` + `evidence: { arc_action_boundary: true }`。
5. **`_cognitive_sync` 事件驱动调度与控制面透出**：
   - 无自定义 orchestration 且提供 `defaultEvolution.mode === "on_events"` 时，按 `invalid` / `improved` / `no_progress`（配合有界冷却）判定 `adapt_due`。
   - 在 `sync-<seq>.json` 中透出 `controls: activePolicy?.controls ?? {}` 与 `no_progress_streak`。
6. **闭合 Step 3 归因视图与 `ADAPT` 只读工作区可见性（`runPendingEvolution`）**：
   - 在 `ADAPT` 构造 `dossier` 时新增：`component_attribution: system.componentAttribution()`、`diagnostics: system.diagnostics()`、`workspace_files` 摘要、`last_eval_elapsed_s`、`unit_tool_summary`、`wired_controls`。
   - 当配置了 `workspacePolicy` 时，为 `ADAPT` 会话追加只读工具 `list_workspace_files` 与 `read_workspace_file`（受 `workspacePolicy` 约束，严禁写入/修改交付件），使 Meta 审阅能观察 Task 侧编写的临时脚本并将其提炼沉淀为复用组件。
7. **升级 `consult`（单字段临时咨询 + 可选只读实证探针）**：
   - `name` 改为可选（`allowTransient: true` 时可省略）；新增 `readonly_verify?: boolean`，并同步更新工具 `description`（见 §2.3 入口 1）。
   - 当 `readonly_verify === true` 且 `consultPolicy.enableReadonlyVerify === true` 时，通过 `runEvolutionSession`（`maxRounds = maxVerifyRounds ?? 4`）提供只读 `read_workspace_file`（受 `workspacePolicy` 约束）和 `python_probe`（持久化探针源码到 `<root>/consult_probes/<seq>-<n>.py`，返回 `probe_ref`）；严禁写工作区，所有用量记入 `child-usage.jsonl`。
8. **同步更新 `before_agent_start` 自身视图与工具描述（落地 §2.3 入口 1–2）**：
   - 当配置了 `workspacePolicy` 时，自动渲染 `[Execution Surface]` 与 `[Unit Economics]` 紧凑块；
   - 更新组件索引模式标签（无 `role` 工具显示 `[direct tool + .harness_tools/<name>.py]`，自动工具显示 `[auto before <submission.name>]` / `[auto on eval receipt]`）；
   - 更新 `python`、`reflect_component`、`consult` 与提交工具的 `description`，确保每个真实生效的机制都有准确的一手调用说明（无领域词、无未接通功能说明）。

---

### 模块 B：Pi CLI 解析与可插拔隔离驱动 — `integrations/frontier_engineering/pi_launcher.py`

1. **`resolve_pi_cli(cfg, repo_root) -> PiCliInfo`**：
   - 解析优先级：`cfg.algorithm.get("pi_cli")` / `FRONTIER_PI_CLI` → `repo_root/node_modules/@earendil-works/pi-coding-agent` → `npm root -g` 下的 `@earendil-works/pi-coding-agent`（依次检查 `dist/bundle/cli.js`、`dist/cli.js`）。
   - 解析 `package.json` 版本号，要求 `version_tuple >= (0, 87, 0)`（原生兼容本机 **Pi `1.10.0`** 与仓库 `0.87.0`，不再硬编码 `!= "0.87.0"`）。
   - 构造命令：
     - 始终传：`--mode rpc --provider <p> --model <m> --session <state_dir>/session.jsonl --no-extensions --no-skills --no-prompt-templates --no-context-files --extension <pi_extension.ts>`
     - 当 `version_tuple >= (1, 0, 0)` 时加：`--no-mcp --no-themes`（避免宿主机全局 MCP 服务污染评测）。
     - 若配置 `enable_codemode=True` 且 `version_tuple >= (1, 10, 0)` 时加：`--tools +codemode`（默认 `False`）。
     - **严禁传 `--no-builtin-tools`**，也不要传会遮蔽扩展动态工具的静态 `--tools` 列表。
     - 若配置 `thinking` / `reasoning_effort`，传 `--thinking <level>`。

2. **`build_isolated_command(...)`**：
   - `isolation_mode`: `"auto" | "bwrap" | "container" | "none"`（默认 `"auto"`）。
   - 环境剥离：强制清除 `OPENAI_API_KEY`、`OPENAI_API_BASE`、`COGNITIVE_MODEL_API_KEY`、`ANTHROPIC_API_KEY` 等密钥，仅注入 `PI_CODING_AGENT_DIR` 与 `FRONTIER_PI_CONFIG`。
   - Linux 下 `"auto"`/`"bwrap"` 探测 `bwrap --die-with-parent --unshare-pid --ro-bind / / -- true`：
     - 可用时用 `bwrap --die-with-parent --unshare-pid`：RO 挂载系统目录、仓库与 `node_modules`；RW 挂载 `workspace_dir` 与 `state_dir`；再以 `--ro-bind` 覆盖挂载 `task_files_dir`、`.archive`、`.harness_tools` 实现内核级只读；`--tmpfs /tmp`、`--dev /dev`、`--proc /proc`、`--chdir <workspace_dir>`；**省略 `--unshare-net`** 以允许访问本地 `127.0.0.1:<proxy_port>`。
     - `"auto"` 在无 `bwrap` 环境（Docker 无 userns / Windows）平滑降级为 `"container"` 模式（`cwd=workspace_dir`、`clean_env`、进程组隔离与超时 `killpg` + 扩展层 `workspacePolicy` 守卫）；显式 `"bwrap"` 不可用时明确报错。
   - 在 `run_meta.json` 如实记录 `pi_version`、`pi_cli`、`isolation_mode_requested`、`isolation_mode_effective`。

---

### 模块 C：共享 Frontier 外环设施与流式预算代理 — `integrations/frontier_engineering/eval_state.py`

1. **`StreamingBudgetProxy`**（修复 `bare_pi.py` 全量缓冲阻塞 SSE 的缺陷）：
   - 监听 `127.0.0.1:0`，上游指向 `cfg.llm.api_base`，内部附加 `Authorization: Bearer <real_api_key>`。
   - 锁内原子校验 `calls < max_model_calls` 与 `time.monotonic() < deadline`（覆盖主循环 + `consult` + `ADAPT` 全部调用），超限返回 HTTP `429` JSON。
   - **真流式 SSE 透传**：当请求 `stream: true` 时，逐行/逐块转发响应并立即 `wfile.flush()`；可配置自动注入 `stream_options: {"include_usage": true}`（若上游 400 不支持则自动剥离重试并记住），边转发边解析 SSE `usage` 记录到权威用量台账。
   - 非流式请求兼容透传并解析顶层 `usage`。
2. **`extract_task_bundle` & `stage_workspace`**：
   - 从 `unified` spec 读取 `Task.md`、`constraints_text` 与 `spec.agent_files`，严格校验每个相对路径 `resolved.is_relative_to(benchmark_dir)`（拒 `..` 与符号链接逃逸，拒非授权文件），复制到 `<workspace>/task_files/` 并设为只读。
   - 同步提供 `sync_parent_to_workspace(parent_path, workspace_target)`（仅更新目标文件，**不删除** Agent 在 `workspace/` 中建立的本地基准脚本/编译产物）与 `mirror_archive(candidates_dir, archive_dir)`（只读快照）。
3. **`FrontierEvalTracker`**：
   - 完整复用 `tools-only/frontier-evolution-fixes` Step 1–2 规则：`paired_evaluation`、`best_confirmation_evaluations`、`max_artifact_retests`、`max_retests_per_artifact`、`plateau_switch_after`、`no_progress_stop_rounds`、`same_artifact_scores`、`best_confidence`、`initial_hash` 完整性校验，以及与 `algorithm.py` 兼容的 `history.jsonl` / `result.json` / `run_meta.json` 写出格式。

---

### 模块 D：Frontier Pi 扩展与算法入口 — `integrations/frontier_engineering/`

1. **`integrations/frontier_engineering/frontier_adapter.ts`**（新建）：
   - 从 `runtime.ts` 抽离纯函数 `validateFrontierCheckerCandidate`、`normalizeFailureSignature`、`isPrecheckEvidence`，让 `runtime.ts` 与 `pi_extension.ts` 共同导入（无顶层副作用）。
2. **`integrations/frontier_engineering/pi_extension.ts`**（新建）：
   - 读取 `FRONTIER_PI_CONFIG` JSON，实现 `FrontierPiAdapter` 并调用 `installPiHost(pi, ...)`：
     - `submission.name = "submit_candidate"`，参数 `{ path?: string, decision?: string, allow_retest?: boolean }`；
     - `prepareSubmission` 自动读目标文件、校验 UTF-8 与 `<= 1 MiB`、自动计算 `sha256`、`preflightArgs = { code }`；
     - `workspacePolicy` 配置 `workspaceRoot`、`readonlyPaths: [task_files, .archive, .harness_tools]`、`denyPaths: [harness_pi, candidates]`、`localVerificationTools: ["bash", "powershell", "python"]`、`enableWorkTool: false`、`maxToolCallsPerUnit: config.max_turns_per_iteration`、`exportToolsDir: config.export_tools_dir`；
     - `validateControls` 校验 `parentSelection`、`precheckTools`、`allowConsult`、`phase`、`verifyBeforeSubmit`、`compactThresholdRatio`、`diagnosticFocus`，并**拒绝 `effort`**（保持锁定 session effort）。
3. **`integrations/frontier_engineering/pi_adapt_prompt.md`**（新建）：
   - 领域中性审阅提示词：要求审查 `component_attribution` 与 `diagnostics`、淘汰长期未用或无效组件、优先沉淀可执行本地验证/剖析仪器而非记账文字、平台期优先考虑结构与控制流调整（`parentSelection`/阶段/只读 `consult`）、无必要变更时直接零修改结束。
4. **`integrations/frontier_engineering/pi_algorithm.py`**（新建）与 **`__main__.py`**（注册）：
   - 定义 `CognitivePiAlgorithm(Algorithm)`，`NAME = "cognitive_pi"`，在 `__main__.py` 注册。
   - 推荐默认配置：`evolution_arm="full"`、`max_turns_per_iteration=25`、`isolation_mode="auto"`、`enable_python_tool=True`、`enable_codemode=False`、`advisory_trials=True`（实验可设 `False`）、`trial_window=2`、`best_confirmation_evaluations=1`、`max_artifact_retests=1`、`max_retests_per_artifact=1`、`plateau_switch_after=2`、`allow_agent_stop=False`、`no_progress_stop_rounds=0`。
   - 使用 `PiKernel` JSONL-RPC + `AgentLoopWatchdog` 驱动每轮迭代：由于 Pi RPC 的固定命令分发不直接暴露扩展命令，`_cognitive_sync <seq>` 与 `/_cognitive_adapt` 通过 `prompt` RPC 消息触发扩展内联命令，并轮询等待扩展落盘的 `sync-<seq>.json` / `adapt-ack.json`（与 CL-Bench 保持一致）；`submit_candidate` / `stop_search` 通过 `wait_for_agent_events(..., stop_after_progress_tools=...)` 从 `tool_execution_end` 的 `result.details` 直接提取提交内容与 `action_id`；若 Pi 异常退出则干净清理并重启恢复（保留 `workspace/` 与 `harness_pi/components/`）。

---

## 5. 分阶段实施清单与验收门禁

### Phase 1：泛化 `host_pi.ts`（零领域耦合）
- 改动：`packages/cognitive-harness/src/kernel/host_pi.ts`、必要时 `packages/cognitive-harness/src/pi_task_python_kernel.ts`、新增 `tests/kernel_host_pi_codeact.test.ts`。
- 必测点：`workspacePolicy` 路径守卫正反例、`bash` 解除 `verifyBeforeSubmit` 正反例、自定义 `prepareSubmission` + `preflight` + 重复/重评门禁、`ADAPT` 归因 + `list_workspace_files`/`read_workspace_file` 只读工具 + `allowRetireAnyKind`、`consult` 临时咨询与 `readonly_verify`、`exportToolsDir` 镜像、以及 `before_agent_start` 自身视图与工具描述断言（验证 §2.3 入口 1–2 确实呈现给模型）。
- 检查命令：
  - `node tools/check_core_boundaries.mjs`（0 violations）
  - `node --experimental-transform-types --test --test-concurrency=1 tests/kernel_host_pi_codeact.test.ts tests/clbench_extension.test.ts tests/clbench_domain_policy.test.ts tests/kernel_component_lifecycle.test.ts`

### Phase 2：实现 `pi_launcher.py` 与 `eval_state.py`
- 改动：新增 `integrations/frontier_engineering/pi_launcher.py`、`integrations/frontier_engineering/eval_state.py`、`tests/test_frontier_pi_infra.py`。
- 必测点：`resolve_pi_cli` 兼容 `0.87.0` 与 `1.10.0`（`--no-mcp` 条件附加、不传 `--no-builtin-tools`）；`isolation_mode=auto` 降级与显式 `bwrap` 失败报错；`StreamingBudgetProxy` 真流式 SSE 透传、usage 采集、429 熔断、Key 零泄露；`stage_workspace` 只读挂载与 `..` 逃逸拒绝。
- 检查命令：
  - `PYTHONPATH=src python -m pytest tests/test_frontier_pi_infra.py`

### Phase 3：实现 Frontier Pi 扩展与 `CognitivePiAlgorithm`
- 改动：新增 `frontier_adapter.ts`（并由 `runtime.ts` 复用）、`pi_extension.ts`、`pi_adapt_prompt.md`、`pi_algorithm.py`，更新 `__main__.py`。
- 检查命令：
  - `node tools/check_core_boundaries.mjs`
  - `PYTHONPATH=src python -m pytest tests/test_frontier_cognitive_adapter.py tests/test_frontier_evolution_fixes.py`

### Phase 4：全链路离线集成测试（真实 Pi RPC + 本地 Mock SSE Server + Mock Frontier Task）
- 改动：新增 `tests/test_frontier_cognitive_pi.py`。
- 必测场景：
  1. 原生 CodeAct 全链路：`read` 公开 `task_files/` → `edit` 求解器 → `bash` 本地验证 → `submit_candidate` → 官方打分 → `history.jsonl`/`result.json`/`run_meta.json` 齐全且 `usage` 非空；
  2. 安全与防作弊负例：写 `task_files/`、读 `harness_pi/` 被拦截；`initial_hash` 不变；
  3. Meta 自进化闭环：`evolution_arm=full` 触发 `/_cognitive_adapt`（验证 `ADAPT` 请求包含 `component_attribution`、`workspace_files` 与只读工作区工具），发布 `preflight` 工具并在下轮 `submit_candidate` 自动执行，`evolution_arm=fixed` 不触发 `ADAPT`；
  4. Agent 可见入口全链路可达断言：检查本地 Mock SSE Server 捕获的真实模型请求，确认 `[Execution Surface]`、`[Unit Economics]`、`submit_candidate`/`python`/`consult`/`reflect_component` 的新版工具描述、以及 L1 `.harness_tools/` 镜像提示均真实送达模型；
  5. Step 1–2 保留：`plateau_switch_after` 切父节点同时保留工作区自建脚本、`best_confirmation_evaluations=2` 确认复测、`stop_search` 早停。
- 终验命令：
  - `node tools/check_core_boundaries.mjs`
  - `node --experimental-transform-types --test --test-concurrency=1 tests/kernel_host_pi_codeact.test.ts tests/clbench_extension.test.ts tests/clbench_domain_policy.test.ts tests/kernel_component_lifecycle.test.ts tests/kernel_host_serve_resilience.test.ts`
  - `PYTHONPATH=src python -m pytest tests/test_frontier_pi_infra.py tests/test_frontier_cognitive_pi.py tests/test_frontier_cognitive_adapter.py tests/test_frontier_evolution_fixes.py tests/test_clbench_cognitive_timeout.py`

---

## 6. 运行前实验协议（供后续用户授权真实 provider 对照使用）

- **目标证据层级**：本次实现与离线回归验收**功能正确** + **全链路可达**；**自主采用**与**净收益**保留**未验证**，待用户授权付费预算后执行真实运行对照。
- **三臂对照设计**（固定同一模型、相同 `max_wall_seconds` / `max_model_calls`、相同任务初态与 `best_confirmation_evaluations`）：
  - **Arm 0**：`cognitive_harness`（旧 `host_serve.ts` L0 + L1–L5）
  - **Arm 1**：`cognitive_pi` + `evolution_arm=fixed`（强 L0 原生 CodeAct 基线，无自进化）
  - **Arm 2**：`cognitive_pi` + `evolution_arm=full`（强 L0 原生 CodeAct + L1–L5 自进化 + Step 3 归因与 Trial）
- **核心比较指标**：确认后最佳分（含重评方差）、达到目标分/首跃升耗时、父子合计模型调用与 tokens、本地验证拦截的无效提交数、组件消费漏斗（`shown -> used_explicit/used_automatic -> score_delta`）、byte-distinct 绕拦截占比。
- **单因素约束**：`enable_codemode` 在首轮三臂对照中保持 `False`；若后续评估 Pi `1.10.0` `codemode`，在 `cognitive_pi` 上仅切换该单一开关另做配对对照。

---

## 7. 证据状态与关联待办（2026-12-17 实测回填）

| 证据层级 | 状态 | Provider / environment | 产物及结论边界 |
| :--- | :--- | :--- | :--- |
| 功能正确 | **已验证** | 本地 Node 25.5 / Python 3.12 | `node tools/check_core_boundaries.mjs` 0 违规；`kernel_host_pi_codeact` + `clbench_extension` + `clbench_domain_policy` + `kernel_component_lifecycle` 50/50 通过；`test_frontier_pi_infra.py` + `test_frontier_evolution_fixes.py` 通过（2 skipped 为 Linux `bwrap`/symlink 用例）。 |
| 全链路可达 | **已验证（离线真实 Pi RPC + Mock SSE）** | 本地 Pi `0.87.0` & Pi `1.10.0`（`--no-mcp`）+ `MockSSEServer` + `MockTask` | `tests/test_frontier_cognitive_pi.py` 8/8 通过：覆盖 `read→edit→bash→submit_candidate` 全链与 token usage、只读/拒绝路径负例、`ADAPT` 归因/只读工作区可见性 + `Latest ADAPT handoff` + `preflight` 自动拦截、4 处 Agent 入口送达、`best_confirmation_evaluations=2` + `plateau_switch`（保留工作区脚本）+ `stop_search` 及 Pi 1.10.0 RPC 冒烟。 |
| 自主采用 | **未验证** | 待授权真实运行 | 需真实 provider 普通运行检验（模型是否自主写本地 CodeAct 脚本、复用 `.harness_tools/`、调用 `consult` 与调整 L5）。 |
| 净收益 | **未验证** | 待授权真实运行 | 需 Arm 0/1/2 同预算独立重复对照。 |

> **既有基线说明**：`tests/test_frontier_cognitive_adapter.py` 存在 `9ddf651` 遗留基线失败（`test_clbench_cognitive_timeout.py` 在当前 conda 环境缺 `litellm`）；`tests/kernel_host_serve_resilience.test.ts` 有 2 项既有 `host_serve.ts` 路径失败，均非 `cognitive_pi` 引入。

- **关联延后待办**（[deferred-research-todos.md](../deferred-research-todos.md)）：
  - **§A（Adapter 职责边界）**：本设计通过 `PiWorkspacePolicy` 与 `FrontierPiAdapter` 明确领域供给（公开资产/校验/提交契约）与通用内核（事件/组件/Trial/隔离执行）的边界。
  - **§B / §C（离线与在线研究、父子通信）**：`consult` 的 `readonly_verify` 只读探针与 `probe_ref` 持久化落地子代理代码级实证边界。
  - **§D（压缩后的认知连续性）**：放开 `max_turns_per_iteration=25` 后，依赖 `host_pi.ts` 的 episode 边界折叠、推理投影与 L2 实证世界模型保持跨轮连续性，其真实质量仍待实测验收。
