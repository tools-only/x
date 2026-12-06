# 最小可运行 Agent 自进化系统（Self-Evolution System）完整设计文档与开发交接方案

日期：2026-12-05（Asia/Shanghai）。状态：**S0–S4 授权范围实现及离线门禁完成；历史偶发回归风险保留，真实自主采用与净收益未验证；S5 未授权**。
工作树基线：分支 `integrate_arc_frontier_features`（`HEAD = 5b66a4c` + 2026-12-04/05 既有未提交工作区改动；**严禁 `git checkout` / `git reset` 清理现有脏文件**）。
按 [开发流程](../development-workflow.md) 与 [变更模板](../templates/meta-harness-change.md) 维护。关联：[通用 Core 三平面 ADR](./2026-12-04-universal-meta-harness-core.md) · [L5 原生 loop 策略层](./2026-12-01-l5-phase-contract-orchestration.md) · [自进化架构重构](./2026-12-02-self-evolution-architecture-refactor.md) · [延后待办 A/C/D](../deferred-research-todos.md)。

---

## 一、问题与命题

### 1.1 现状诊断（2026-12-05 代码实测）

当前代码仓拥有丰富且局部已跑通的自进化零件，但尚未收拢为一个独立可运行的“最小 Agent 自进化系统”，仍呈“基准改造脚本 + 零散共享库”形态：

1. **发布事务分散**：`reflect_component` 在 8 个宿主文件重复实现（`demo/arc_layered_extension.ts`、`arc_reflective_extension.ts`、`arc_thin_extension.ts`、`ppt_demo_extension.ts`、`scienceworld_layered_extension.ts`、`self_root.ts`、`integrations/continual_learning_bench/extension.ts`、`integrations/frontier_engineering/runtime.ts`）；Python `@tool` 发布的 `publish_tool` 帧在 CL-Bench 写了两处、Frontier 写了一处。
2. **试用与选择分裂**：ARC 的 `CognitiveCore.ActiveTrial`（[layered_cognitive_core.ts](../../packages/cognitive-harness/src/layered_cognitive_core.ts#L41-L59)）按动作计窗，Frontier/CL-Bench 的 [`DomainTrial`](../../packages/cognitive-harness/src/domain_trial.ts) 按单元计窗且仅覆盖 orchestration。
3. **复盘与进化时机三套硬编码**：ARC 有十余类 `EvolutionBoundary`；CL-Bench 用 `adapt_every / adapt_on_failure` + 环境变量 `CLBENCH_EVOLUTION`；Frontier 由 `algorithm.py` 外层驱动 `evolution_schedule`。
4. **上下文与连续性碎片化**：`FactLedger`（仅 Frontier 接入且写死 `slice(0, 4)`）、`EpisodeStore`、`SettledReasoningProjection`、Frontier `reasoning_projection.ts`、`semantic_compaction.ts`、CL-Bench `open_findings`（`review_evidence.ts`）各自为政，缺少把原始数据与长程认知串起来的单一抽象连续状态模型。
5. **不足暴露残缺**：CL-Bench 有 `resources_since_review` 和 `open_findings` 但无 Frontier 的 `failed_candidate_code` / `last_failed_cell` / `precheckElapsedMs`；Frontier 反之。缺乏统一的客观不足视图。
6. **编排格式与求值引擎分裂**：JSON `LoopSpec`、CL 声明式 policy、`loop-policy-ts-v1` 三套并存；ARC `PolicyCoordinator` 与非 ARC `evaluateDomainPolicy` 的事件集和默认继承语义不一致；`layered_orchestration_abi.d.ts` 顶层残留 ARC 专属字段。
7. **Adapter 越界且缺乏跨运行持久主权**：`LayeredEnvAdapter` 持有 `evolutionPrompt` 与派生渲染；`HarnessHost` 只有 53 行薄壳；组件库默认落在单次 `run/` 目录内，无法跨运行持续演化。

### 1.2 窄命题、负担与推翻条件

- **窄命题**：在 `packages/cognitive-harness/src/kernel/` 建立统一的 `SelfEvolutionSystem` 核心运行时，收拢 **EventLog、ContinuityState（抽象连续状态模型）、DiagnosticSnapshot（客观不足视图）、EvolutionGate、TrialController、PolicyEngine、Workspace/Context 服务**，并以 4 接口 `DomainAdapter` 解耦环境；迁移 CL-Bench 与 Frontier 为纯 `DomainAdapter` 后，两套集成中不含任何试用、谱系、复盘调度、发布实现或面板拼装代码（由 `check_core_boundaries.mjs` 强制），同时既有离线测试、脚本 smoke 与新建的极简 Toy Driver 独立闭环全部通过且行为等价。
- **减少的负担**：
  - 对 Agent：繁琐的证据翻找、失败源码找回、同 cell 辅助函数打包、同构沙箱校验、试用回滚与垃圾休眠全部由系统承接，Agent 只专注核心能力创造；
  - 对系统开发：新增 benchmark 只需写百行级 `DomainAdapter`，任何核心机制修复全环境自动共享。
- **适用条件、合理不使用条件与推翻条件**：
  - 适用：所有基于 `packages/cognitive-harness` 接入的域（CL-Bench、Frontier、Toy Driver、及 S5 后的 ARC layered）。
  - 合理不使用：Agent 在行动点或复盘中认为无需新增/修改组件（0 变更）永远是合法不动点。
  - 推翻条件：① 任意 `DomainAdapter` 必须保留进化调度/试用/发布代码才能与迁移前离线测试等价；② Core 中出现任何 benchmark 专有字段或分支；③ 原始大块历史被压缩/丢弃后，`ContinuityState` 丢失已排除解释、反例或未决实验。
- **范围与非目标**：
  - **本轮实施范围（S0–S4）**：Core 内核建设 + CL-Bench 迁移 + Frontier 迁移 + `library` 跨运行作用域 + 极简 Toy Driver 独立闭环。
  - **非目标**：本轮不迁移 `demo/arc_layered_*`（留待 S5 单独授权），不改动冻结对照臂 `demo/arc_thin_*` / `pi_arc_agi_3_*`，不修改 Pi kernel 源码，不新增第 7 类载体，不增加常驻说教提示或强制发布门禁，不启动任何付费真实 provider 运行。

---

## 二、系统核心、自进化范式与核心理念

### 2.1 系统核心与自进化范式

- **系统定位**：面向 Agent 的**最小可运行自进化系统（`SelfEvolutionSystem`）**——一个可独立开机、插拔任意模型循环（`HostPort`）与任意任务环境（`DomainAdapter`）的闭环运行时。
- **核心范式：在线经验编译与客观选择（Online Experience-to-Harness Compilation under Objective Selection）**
  - **前半环（能力编译）**：Agent 面对新问题先用通用推理与一次性脚本探索；发现重复摩擦、状态遗忘、约束违背或阶段失调时，把瞬态推理**原位编译/物化**为系统可自动执行或低摩擦复用的结构化组件（L1–L5 × 6 载体）。
  - **后半环（客观选择）**：所有进化出的组件均为可证伪的受试假说——经由同构门禁试跑、精确版本使用归因与驱动报告的客观 `UnitOutcome` 结算，有效则保留并跨运行晋升，无效或出现反证则自动回滚/隔离并写入失败谱系（`lineage`）阻止重复踩坑。

### 2.2 四条设计铁律（与 `AGENTS.md` 设计不变量对齐）

1. **推理卸载优先（Reasoning Offload）**：LLM 推理预算只留给尚未解决的新奇语义问题；已探明的提取（L1）、状态追踪（L2）、不变量对账（L3）、提交预检（L4）和工作集调度（L5）优先下沉为系统自动运行的确定性程序，替代每轮重读长散文重算。
2. **系统提供完备服务与机械兜底，Agent 专注语义创造（Services Support, Agent Decides）**：
   - 系统 100% 承接：数据归集与按需投递、客观不足统计、原位打包校验、同构沙箱试跑、挂点自动触发、试用对比回滚、跨压缩状态维持、预算/版本强约束；
   - Agent 100% 掌握：瓶颈判断、组件核心正文创作、是否调用/复盘的语义决策。系统绝不替 Agent 生成业务启发式或靠强制门禁伪造组件数量。
3. **无悬空产物（Loop-Bound Artifacts Only）**：每个组件激活时即绑定明确的主循环进入点、替代的旧工作、反馈信号与退役路径。
4. **单调基线保护与收敛规则**：
   - 自动生效组件退化即回滚父版本；无失败且策略未排期时系统保持静止（0 额外模型调用）；
   - **设计收敛红线**：未来新增任何机制必须归入以下四者之一——**一种 `Event`、一种 `Component` 载体、一种 `role` 挂点、一个 `Policy` 字段**，否则属于 Adapter 或 Agent 自建组件，严禁进入 Core。

---

## 三、总体架构与闭环运行方式

### 3.1 四层解耦架构与七类核心服务

```text
┌─────────────────────────── Agent 创造层（同一模型）───────────────────────────┐
│ 只做核心创造：判断瓶颈(L1–L5) · 写函数/记忆/规程/策略核心内容 · 决定调用/复盘  │
└───────────────────▲ 统一工具面 + 按需就地投递的连续状态与工作区对象 ───────────┘
┌──────────────────── SelfEvolutionSystem（自进化系统本体）────────────────────┐
│ 1. 数据源与证据服务     │ EventLog：统一事件账本、权威结果(provenance)、无截断分页│
│ 2. 感知-状态-认知连续性 │ ContinuityState：唯一抽象状态模型、状态保持型压缩     │
│ 3. 客观不足暴露服务     │ DiagnosticSnapshot：5类纯机械不足与摩擦事实视图       │
│ 4. 自进化工具与工作区   │ @tool / reflect_component / read / evidence / consult│
│                         │ + 持久 Python Workspace(/scratch、失败源码自动刷新)  │
│ 5. 能力转化与校验门禁   │ EvolutionGate：AST闭包、契约编译、谱系去重、同构试跑  │
│ 6. 选择、试用与资源服务 │ ComponentStore + TrialController：版本/试用回滚/休眠  │
│ 7. 挂点执行与元编排引擎 │ PolicyEngine + Assembler：digest/checker/preflight/L5│
└────────────▲ HostPort（薄宿主接点）               ▲ DomainAdapter（4接口抽象）─┘
    Pi 扩展宿主 / Serve 宿主                     CL-Bench / Frontier / Toy / ARC
    （仅管原生 LLM/工具循环）                     （零进化逻辑，只供输入/动作/结果）
```

### 3.2 闭环数据流与系统可自进化的四个子系统

```text
环境输入/回执 ─▶ [EventLog] ─▶ 折叠更新 [ContinuityState]（含 digest 输出 & verify 对账）
                                          │
          ┌───────── 客观 UnitOutcome ◀───┼─▶ 机械计算 [DiagnosticSnapshot（5类不足）]
          ▼                               │                    │
  [TrialController & 归因]                 │                    ▼ (通道A: in_task / 通道B: L5 review)
  晋升 / 回滚 / 谱系去重 / 休眠            │             [Agent 核心创造]
          ▲                               │                    │ (@tool / reflect_component)
          │                               ▼                    ▼
  [挂点自动执行 & 绑定调用] ◀── 安全点/即时挂载 ◀── [EvolutionGate 校验与同构试跑]
```

系统中**四个子系统均可在运行期被 Agent 在线改写并接管实际行为**：
1. **感知与状态子系统**：Agent 发布 `tool[role=digest]` 与带 `verify` 谓词的 `memory`，改写系统如何把原始事件折叠进 `ContinuityState`；
2. **能力与门禁子系统**：Agent 发布普通 `tool`、`tool[role=checker]`、`tool[role=preflight]`，改写系统的可复用工具集与动作/提交前拦截逻辑；
3. **工作集与方法子系统**：Agent 发布 `skill`、`prompt`、`subagent`，改写各阶段可用方法与独立复核视角；
4. **元调度与编排子系统（L5）**：Agent 发布 `orchestration`（`loop-policy-ts-v1`），改写工作集装配、工具/挂点开关、动作窗口、门禁组合与复盘触发节奏。

---

## 四、核心模块详细设计与接口契约

所有新核心模块统一置于 `packages/cognitive-harness/src/kernel/`，并由 `packages/cognitive-harness/src/index.ts` 统一导出。

### 4.1 统一事件账本：`kernel/event_log.ts`

收拢 `FactLedger` 外部日志、process records、trace、CL-Bench `public-events.jsonl` 为一份只追加 `run/events.jsonl`（内存索引 + 原子追加）。

```typescript
export type Provenance = "evaluator" | "agent_precheck" | "host";

export type KernelEventKind =
  | "input" | "action" | "receipt" | "unit_outcome"
  | "bound_use" | "component_exposure" | "component_read"
  | "publication" | "activation" | "trial" | "review"
  | "compaction" | "usage" | "budget" | "scope_changed";

export interface KernelEvent {
  seq: number;
  ts: string;
  unitId: number;
  requestId?: string;
  actor: "task" | "task_child" | "review" | "system";
  kind: KernelEventKind;
  provenance?: Provenance;
  payload: Record<string, unknown>;
}
```

- **核心服务方法**：
  - `append(event)`：分配单调递增 `seq`，追加落盘；
  - `page(source, { offset, limit })`：直接复用 [process_evidence.ts](../../packages/cognitive-harness/src/process_evidence.ts) 的 `pageProcessEvidence`，支持 4KB+ 超大记录无损切片分页；
  - `associateComponents()`：直接复用 `associateComponentOutcomes`，按精确 `kind/name@v:hash` 关联 `shownRequests / explicitUseAttempts / precheckAttempts / precheckElapsedMs / validAttempts / scoreRange`；
  - `resourceBreakdown(sinceSeq?)`：吸纳 CL-Bench [review_evidence.ts](../../integrations/continual_learning_bench/review_evidence.ts#L65-L78) 的 `resourcesFrom`，按 `task / task_child / review` 分别汇总 token（含 `missing_usage_events` 与 `usage_complete`）和墙钟耗时。

### 4.2 抽象连续状态模型：`kernel/continuity_state.ts`（上下文/记忆/Workspace 脊梁）

**核心设计原则**：原始大块历史（长代码 cell、冗长回执、旧观测、已结算明文 reasoning）可以从活跃上下文中大胆剥离或压缩，但**单一真值 `ContinuityState` 必须持久化、随事件增量更新、且跨压缩/跨单元/跨会话完整水合**，并通过精确 `sourceRef` 指向 `EventLog` 随时可按需还原。

```typescript
export interface OpenQuestion {
  id: string;                 // snake_case
  statement: string;
  status: "open" | "closed";
  openedSeq: number;
  updatedSeq: number;
  evidenceRefs: string[];     // 指向 EventLog seq 或 receipt
  nextCheck?: string;
  closeReason?: string;
  componentRef?: string;      // 关联组件 kind/name
}

export interface ContinuityState {
  version: number;
  unitId: number;
  lastEventSeq: number;
  operational: {
    goalSummary?: string;
    currentBaselineRef?: string;            // 如当前最优候选 hash / 当前状态摘要
    latestAuthoritativeOutcome?: {
      unitId: number; valid: boolean; score?: number | null;
      provenance: Provenance; summary: string; sourceRef: string;
    };
    latestFailure?: {
      unitId: number; artifactRef?: string; summary: string;
      provenance: Provenance; sourceRef: string;
    };
    digests: Array<{ componentRef: string; output: string; updatedSeq: number }>;
  };
  epistemic: {
    // 直接由 FactLedger 持久化驱动，按 priority: refuted > failure > constraint > confirmed > hypothesis
    factsRef: string;
    openQuestions: OpenQuestion[];
  };
  episodic: {
    // 直接由 EpisodeStore 持久化驱动，保留 important + recent 精确 inputSeq/receiptSeq
    episodesRef: string;
  };
  capability: {
    activeRefs: Array<{
      kind: string; name: string; version: number; hash: string;
      layer: string; role?: string; status: string;
      verification?: "unverified" | "pending" | "supported" | "unknown" | "counterexample";
    }>;
    reviewDueRefs: string[];                // probation / contradicted / semantic_suspect
    activeTrialSummary?: string;
  };
  budgets: {
    actionsLeft?: number;
    actionTurnsLeft?: number;
    submissionCallsLeft?: number;
    wallLeftMs?: number;
    unitsLeft?: number;
  };
}
```

- **与上下文投影 & 语义压缩的协作**：
  1. **常规每轮投影**：复用 `SettledReasoningProjection`（合并 Frontier `reasoning_projection.ts`）剥离已结算旧轮次的明文 reasoning 与冗长提交正文；再由 `ContinuityState.render(maxChars)` 生成紧凑结构化头部状态块；
  2. **超窗语义压缩**：升级 [semantic_compaction.ts](../../packages/cognitive-harness/src/semantic_compaction.ts) 接收 `ContinuityState` 作为刚性锚点——压缩旧原始对话为叙事摘要后，**强制附带并保留** `FactLedger` 中的 `refuted / failure / constraint`、`openQuestions`、`EpisodeStore` 关键回指及 `capability.activeRefs`（含验证标签）；即使摘要调用超时或预算不足，结构化状态锚点仍完整兜底；
  3. **Workspace 对象同步**：每次进入 Python Workspace 自动同步注入 `latest_failure`、当前工作对象（如 `candidate_code`）、最新失败对象（如 `failed_candidate_code`）、上次报错 cell（`last_failed_cell`）及已挂载工具函数，并在收到新有效成果或 kernel 重启时精确清理过时失败态。

### 4.3 客观不足视图：`kernel/diagnostic_snapshot.ts`（让 Agent 看见自身不足）

纯机械统计，零语义猜测、零强制发布指令。从 `EventLog + ComponentStore + ContinuityState + TrialController` 计算 5 类客观不足指标：

```typescript
export interface DiagnosticSnapshot {
  unitId: number;
  repetition: {
    repeatedActionFingerprints: Array<{ fingerprint: string; count: number; totalElapsedMs: number; sampleSeqs: number[] }>;
    recentActions: Array<{ seq: number; action: string; elapsedMs?: number; errorPreview?: string; outputPreview?: string; published?: string[] }>;
  };
  stagnation: {
    noProgressStreak: number;
    consecutiveInvalidUnits: number;
    repeatedFailureSignatures: Array<{ signature: string; count: number; lastSeq: number }>;
  };
  epistemicGaps: {
    unverifiedMemories: string[];
    contradictedComponents: string[];
    openQuestionCount: number;
  };
  capabilityFriction: {
    unprecheckedExternalFailures: number;
    unusedShownComponents: Array<{ ref: string; shownRequests: number }>;
    failingTools: Array<{ ref: string; errors: number; attempts: number }>;
    precheckStats: Array<{ ref: string; attempts: number; accepted: number; elapsedMs: number }>;
  };
  resourceAndEvolution: {
    resourcesSinceLastReview: Record<"task" | "task_child" | "review", unknown>;
    reviewsCompleted: number;
    consecutiveNoChangeReviews: number;
    rejectedLineageHashes: number;
  };
}
```

- **投递策略**：在任务工作集仅投影紧凑的一行/数行非零摩擦摘要（0 额外轮次，无摩擦时不占上下文）；在复盘入口（`review`）投递完整 `DiagnosticSnapshot` 供 Agent 诊断瓶颈落于 L1–L5 哪一层。

### 4.4 能力转化门禁与选择控制器：`kernel/evolution_gate.ts` & `kernel/trial_controller.ts`

#### 4.4.1 `EvolutionGate`（唯一发布事务入口）
合并 8 处 `reflect_component` 与 3 处 `publish_tool`（Workspace `@tool` 帧），在任务内（通道 A）与复盘中（通道 B）走完全相同的原子事务：
1. **层与载体校验**：调用 `capability_model.resolveEvolutionLayer`（正交校验 `kind ∈ allowedCarriers`、`layer ∈ allowedLayers`）；
2. **格式、闭包与编译校验**：
   - Python `@tool`：复用 `workspace_tool_ast.py` 自动打包同 cell 可达辅助函数闭包与导入，校验单参 JSON 契约，支持 `role?: "digest" | "checker" | "preflight"`；
   - `orchestration`：仅接受 `loop-policy-ts-v1`，调用 `layered_orchestration_compiler.ts` 编译并校验导出 `initialState / reduce`；
   - `memory`：校验可选 `verify` 规则与独立证明账本；
3. **谱系防重**：查 `ComponentStore.isCandidateRejected(kind, name, bodyHash)`，拦截已回滚/已损坏的死胡同哈希；
4. **同构沙箱试跑 / 领域回放**：
   - 保证预检/试跑沙箱与创作 Workspace 共享相同的 `/scratch` 挂载与输入契约；
   - 若 `DomainAdapter.validate` 存在（如 ARC 零副作用 `_T` 历史回放），执行之；误拦历史进展步直接拒签；
5. **原子写入与即时可用**：
   - 失败：返回精确错误回执，不改动 `HEAD`；
   - 成功：写入新版本；**普通工具与带 role 工具在当次请求立即可在 Workspace 和 `run_tool` 中按精确 `version+hash` 调用**；自动生效类组件在当前工具批次结束的安全点原子激活。

#### 4.4.2 `TrialController`（统一选择、回滚与休眠）
将组件严格分为两类，解决归因与收敛矛盾：

| 组件类别 | 包含成员 | 选择与演化机制 |
| :--- | :--- | :--- |
| **自动生效类**（系统替 Agent 施加效果） | `orchestration`、`prompt`、`tool[role=digest\|checker\|preflight]` | **全局单槽 `Trial`**：激活即开试用窗（默认 `W` 个 `Unit`，新激活会把前一个未结算试用标为 `superseded`）；窗口结束或连续 2 单元无效时按客观 `UnitOutcome` 自动结算：`promoted`（保留）/ `rolled_back`（自动 `restore` 到 `parentVersion` 或 retire v1，并写入 `lineage` 失败签名）/ `inconclusive`（转 `probation`）。 |
| **按需调用类**（Agent 主动决策使用） | 普通 `tool`、`skill`、`memory`、`subagent` | **精确版本归因 + 自动休眠**：每次绑定调用发射带 `source_sha256` 的 `bound_use` 与单元结果关联；带 `verify` 的 `memory` 遇反例立即标 `contradicted`；连续 `D` 个单元 `shown > 0` 但零使用自动转 `dormant` 移出活跃面板（保留在库中可搜索恢复）。 |

### 4.5 统一元编排引擎：`PolicyEngine` 与 `kernel/default_policy.ts`

- 合并 `layered_orchestration_coordinator.ts` 与 `domain_policy.ts`，统一支持 4 类领域中性事件：`activated`、`tools_completed`、`unit_closed`、`scope_changed`；
- 统一语义：`use` 中某类字段省略代表继承当前允许工作集，显式传 `[]` 代表清空该类注入；
- **L5 可控的五项编排权**（全部与宿主硬上限取交集）：
  1. `use.{prompt, skill, memory, subagent.offer}`（工作集动态换页与子代理发现面）；
  2. `use.tools.{nativeAllow, componentAllow, prefer}`（原生工具收紧、自建工具/自动挂点启停、目录推荐序）；
  3. `flow.{onSettle, maxActionsPerPass}`（续行/收口决策与局部动作窗口）；
  4. `guards`（通用动作前 `preflightTools` 拦截组合）；
  5. `evolution`（`mode: "in_task" | "on_events" | "periodic"`、`everyNUnits`、`onEvents`、`maxRounds`）。
- **内核自带标准默认策略 `default_policy.ts`**（合法 `loop-policy-ts-v1` 源码）：从第 0 步即运行在 `PolicyEngine` 上，Agent 可读取、覆盖或 `restore` 回该默认策略，彻底消除各 bench 内的硬编码复盘逻辑。

### 4.6 领域解耦契约与宿主接口：`kernel/domain_adapter.ts` & `kernel/kernel_runtime.ts`

```typescript
export interface UnitOutcome {
  unitId: number;
  valid: boolean;
  score?: number | null;
  done: boolean;
  failures: number;
  noProgress?: boolean;
  provenance: Provenance;
  summary: string;
  artifactHash?: string;
  domainFacts?: Record<string, Json>;
}

export interface DomainAdapter {
  readonly domainId: string;
  describe(): {
    taskPrompt: string;
    nativeTools: ToolSpec[];
    unitName: string;
    budgets: HostBudgets;
    defaultEvolution?: { mode?: "in_task" | "on_events" | "periodic"; everyNUnits?: number; maxRounds?: number };
  };
  onInput(raw: unknown): Array<Omit<KernelEvent, "seq" | "ts">>;
  onReceipt(raw: unknown): Array<Omit<KernelEvent, "seq" | "ts">>;
  closeUnit(raw: unknown): UnitOutcome;
  workspaceContext?(): Record<string, unknown>;           // 可选：提供如 candidate_code 等领域工作区对象
  validateCandidate?(candidate: PublishCandidate, log: EventLogView): { ok: boolean; reason?: string };
}

export interface HostPort {
  registerTools(tools: ToolDefinition[]): void;
  onContext(handler: (req: ContextProjectRequest) => ContextProjectResult): void;
  onBeforeTool(handler: (call: ToolCallEvent) => Promise<ToolInterceptResult | void>): void;
  onToolsCompleted(handler: (batch: ToolBatchEvent) => Promise<void>): void;
  onBeforeSettle(handler: (state: SettleEvent) => Promise<"inherit" | "continue" | "settle" | "stop">): void;
  callModelForReview(options: ReviewModelCallOptions): Promise<ModelReply>;
}
```

- **总运行时入口 `SelfEvolutionSystem`**（升格并替代原 53 行 `HarnessHost`）：
  `createSelfEvolutionSystem({ adapter, host, runDir, storeDir, workspaceConfig, allowedLayers, allowedCarriers })`
  - `runDir` 存放单次运行的 `events.jsonl`、`continuity-state.json`、`policy-state.json`；
  - `storeDir` 可独立于 `runDir` 配置，承载跨运行演进的 `library` 组件库与 `lineage.json`（S4）。

**不同 Bench 到 `DomainAdapter` 的清晰映射（Adapter 零进化代码）**：

| Adapter 接口 | Frontier-Eng | CL-Bench | Toy Driver（S4 验证） | ARC（S5 后续） |
| :--- | :--- | :--- | :--- | :--- |
| `describe()` | 优化题说明、`submit_scratch`、配对/迭代预算 | 任务指令、`submit_response`、实例配额 | 极简多步变换题、`submit_answer` | 规则提示、`submit_actions`、动作配额 |
| `onInput / onReceipt` | 基线源码、配对指标、评测诊断 | 公开输入、提交回执、公开评测结果 | 题目样例输入与批改回执 | 帧观测、变化格与框、状态变化 |
| `closeUnit` | 1 次候选评测 → `{valid, score, provenance}` | 1 个实例结束 → `{valid, score, done}` | 1 个小题结算 → `{valid, score}` | 1 个 pass/level → `{valid, new_states, completed}` |
| `validateCandidate?` | （可选）同构沙箱预检干跑 | （可选）契约干跑 | 无 | `_T` 历史回放 + 无坐标跨关检查 |

---

## 五、L1–L5 定位与无悬空组件使用路径

- **L1–L5 定位**：保留 `CapabilityLayer (L1–L5) × CarrierKind (6 载体)` 正交定义，并赋予主循环数据流上的精确介入位置：`layer` 决定解决哪一层认知瓶颈与检验准则，`carrier + role` 决定内核挂载点。
- **完整五阶能力转化路径**：`T0 原始探索（Workspace/对话）` → `T1 摩擦暴露（ContinuityState + DiagnosticSnapshot）` → `T2 原位封装（@tool AST闭包 / reflect_component）` → `T3 同构门禁试跑（EvolutionGate）` → `T4 即时绑定与分层留存（local → run → library，或自动回滚/休眠）`。
- **无悬空产物使用矩阵**：
  - `tool[role=digest]`（L1/L2）：每次输入/回执后由系统自动执行，产出直接写入 `ContinuityState.operational.digests`；
  - `memory`（L2/L3）：按 `EffectivePolicy` 注入工作集并附独立验证标签（`unverified / supported / counterexample`），带 `verify` 项结算时自动对账；
  - `tool[role=checker|preflight]`（L3/L4）：动作/提交前系统自动拦截（标 `agent_precheck` 不污染官方分），同时以同名函数挂载在 Workspace 供单步自测；
  - 普通 `tool` / `skill` / `subagent`（L1–L4）：工作空间直接调用 / `read_component` / `consult`，底层发射精确 `version+hash` 的 `bound_use`，连续 D 单元零用自动 `dormant`；
  - `prompt` / `orchestration`（L3/L5）：安全点由 `PolicyEngine` 求值接管工作集、配额、门禁与复盘节奏，单槽 `Trial` 退化即回滚。

---

## 六、代码级处置矩阵（复用 / 改动 / 新增 / 删除）

| 处置 | 文件清单 | 改动要点 |
| :--- | :--- | :--- |
| **直接复用（17 个）** | `capability_model.ts`、`episodic_store.ts`、`evolution_session.ts`、`layered_child_budget.ts`、`pi_reported_token_ledger.ts`、`pi_task_python.ts`、`pi_task_python_runtime.py`、`workspace_tool_ast.py`、`workspace_tool_bridge.py`、`layered_orchestration_{compiler,evaluator,persistence,projection,worker,worker_client}.ts`、`arc_layered_reasoning.ts` | 原样作为内核底座调用，不重复造轮子 |
| **轻量改动（9 个）** | `arc_layered_components.ts`（支持 `library` scope 与跨运行 `probation` 装载）、`fact_ledger.ts`（支持预算化渲染与导出全部优先项给 `ContinuityState`）、`process_evidence.ts`（并入资源成本拆分）、`semantic_compaction.ts`（接收 `ContinuityState` 锚点做状态保持型压缩）、`pi_task_python_kernel.{ts,py}` & `workspace_tool_bridge.ts`（下沉 `last_failed_cell` / 失败对象同步 / `preflight` role）、`layered_orchestration_{abi.d.ts,contract.ts,coordinator.ts}`（合并 `domain_policy.ts`，增 `in_task` 模式与 `unit_closed / scope_changed` 兼容事件）、`harness_host.ts`（兼容委托到 `SelfEvolutionSystem`）、`index.ts`（统一导出 `kernel/` API） | 保留所有既有向后兼容导出与回归测试 |
| **核心新增（`packages/cognitive-harness/src/kernel/`）** | `event_log.ts`、`continuity_state.ts`、`diagnostic_snapshot.ts`、`evolution_gate.ts`、`trial_controller.ts`、`default_policy.ts`、`domain_adapter.ts`、`kernel_runtime.ts`（以及薄宿主适配 `host_pi.ts`、`host_serve.ts`） | 严格遵循 §2.2 收敛规则，每个文件保持单一清晰职责 |
| **逐步删除 / 退场** | `integrations/continual_learning_bench/{orchestration_policy.ts,review_evidence.ts}`（S2 迁入 Core 后删除）、`integrations/frontier_engineering/reasoning_projection.ts`（S3 合并入 Core 后删除）、`domain_policy.ts` & `domain_trial.ts`（保留薄 re-export 或在 S3 后清理）、两个 integration 中的重复 `reflect_component` / `publish_tool` / 面板拼装 / 复盘调度代码 | 消除 8 处发布、3 套调度与 5 份散落日志 |
| **严禁触碰（冻结/留待后续）** | `demo/arc_thin_*`、`demo/pi_arc_agi_3_*`、`demo/arc_layered_*`（留待 S5 另行授权）、`layered_cognitive_core.ts` / `layered_loop.ts`（保留兼容供 ARC 使用） | 防止跨路径回归 |

---

## 七、分阶段开发路线（S0 → S5）与验收协议

每片严格只改变一个主要因素，片片必须跑通免费离线验证门槛；**不得擅自发起任何付费真实 provider 实验**。

| 切片 | 目标与核心交付物 | 必过验证门禁（全部免费离线） |
| :--- | :--- | :--- |
| **S0 底座建设** | 新增 `kernel/{event_log,continuity_state,diagnostic_snapshot}.ts`；增强 `fact_ledger.ts`、`process_evidence.ts`、`semantic_compaction.ts`（支持 `ContinuityState` 锚点压缩）。**零外部行为变更**。 | 1. 新增单测：`tests/kernel_event_log.test.ts`、`tests/kernel_continuity_state.test.ts`（必含“丢弃大块原始历史 + 压缩后仍保留 `refuted / failure / open_questions / exact sourceRef`”及摘要超时兜底负例）、`tests/kernel_diagnostic_snapshot.test.ts`（5 类不足正负例）；<br>2. 既有 `fact_ledger`、`process_evidence`、`semantic_compaction`、`capability_model`、`workspace_tool_bridge` 测试全绿；<br>3. `npx tsc -p tsconfig.harness.json` 与 `npm run check:boundaries` 全绿。 |
| **S1 事务与策略引擎** | 新增 `kernel/{evolution_gate,trial_controller,default_policy,domain_adapter,kernel_runtime}.ts`；合并 `PolicyEngine`；下沉 Workspace 失败对象与 `preflight` role 支持。 | 1. 新增单测：`tests/kernel_evolution_gate.test.ts`（拒签不改 HEAD、谱系死胡同拦截、同 cell AST 闭包、同请求即时绑定）、`tests/kernel_trial_controller.test.ts`（单槽 supersede、退化自动恢复父版本、按需组件连续 D 单元零用转 `dormant`）、`tests/kernel_policy_engine.test.ts`（默认策略、异常回退默认、`in_task` 0 复盘轮静止点）；<br>2. 既有 `layered_orchestration_*`、`domain_policy_defaults`、`harness_host` 测试全绿；<br>3. `tsc` 与 `check:boundaries` 全绿。 |
| **S2 CL-Bench 纯 Adapter 化** | 新增 `kernel/host_pi.ts`；将 `integrations/continual_learning_bench/extension.ts` 瘦身为纯 `DomainAdapter`；删除 `orchestration_policy.ts`、`review_evidence.ts`；升级 `tools/check_core_boundaries.mjs` 禁止 `integrations/*` 绕过 Kernel 直连底层试用/谱系/策略求值/复盘模块。 | 1. `tests/clbench_*.test.ts`、`tests/domain_adapters.test.ts`、`tests/test_clbench_cognitive_timeout.py` 全绿；<br>2. `python tools/smoke_clbench_cognitive.py`（免费 mock smoke）事件序列与迁移前等价；<br>3. 升级后的 `npm run check:boundaries` 与 `tsc` 全绿。 |
| **S3 Frontier 纯 Adapter 化** | 新增 `kernel/host_serve.ts`；将 `integrations/frontier_engineering/runtime.ts` 瘦身为纯 `DomainAdapter`，接入 `SelfEvolutionSystem` + Core Workspace + `ContinuityState`；删除私有 `reasoning_projection.ts` 与重复发布/试用/装配逻辑。 | 1. `tests/frontier_*.test.ts`、`tests/scratch_submission.test.ts` 全绿；<br>2. `PYTHONPATH=src python -m pytest tests/test_frontier_cognitive_adapter.py -q`（57+ 用例）全绿；<br>3. `npm run check:boundaries`、`tsc` 全绿，验证 Core 零 Frontier/CL 专有词。 |
| **S4 跨运行继承 + Toy Driver 闭环** | 实现 `storeDir` 独立于 `runDir` 的 `library` 作用域晋升与跨运行 `probation` 装载；编写 `<100` 行极简 Toy Driver 与端到端闭环集成测试（`tests/kernel_toy_e2e.test.ts`），验证空库启动 → Run 1 发现重复/失败 → 发布工具/记忆/策略 → 试用晋升至 `library` → Run 2 全新 `runDir` 继承复用 → 退化或反例自动回滚/隔离。 | 1. `tests/kernel_toy_e2e.test.ts` 全绿；<br>2. 全量 Core + CL-Bench + Frontier + ARC layered 离线回归全绿；<br>3. `tsc`、`check:boundaries`、`git diff --check` 全绿。 |
| **S5（另行授权）** | ARC layered 迁移至 `DomainAdapter`，清理 `layered_orchestration_abi.d.ts` 顶层 ARC 字段。 | 须用户单独授权后启动；执行全量 `arc_layered_*.test.ts` 与 Python layered 测试。 |

---

## 八、证据状态与 Codex 实施交接须知（Handoff）

### 8.1 当前证据状态（严格遵守四层声明边界）

| 证据层级 | 状态 | 产物及结论边界 |
| :--- | :--- | :--- |
| 功能正确 | 授权范围离线门禁通过；历史偶发风险未消除 | 最新扩大联合 523/523，类型/边界检查通过；旧轮 488/489 的 memory 检查失败未再复现但根因未确定，不声称仓库全部测试无回归 |
| 全链路可达 | 已测离线场景通过；跳过场景未验证 | CL 实际 Pi + 本地 HTTP 脚本 provider smoke（默认/作者排期）、Frontier scripted HTTP/ExoCLI、35 行真实 Python Toy 跨运行闭环；不构成自主采用证据 |
| 自主采用 | 未验证 | 需用户另行授权预算并在真实 provider 运行后独立评估 |
| 净收益 | 未验证 / 迁移阶段目标为等价无退化 | 严禁以离线测试或组件数量宣称净收益 |

### 8.2 给 Codex 的硬约束与执行清单

1. **先读规范**：实施前必读仓库根目录 `AGENTS.md` 与 `docs/development-workflow.md`。
2. **保护现有脏工作区**：当前工作树基于 `5b66a4c` 存在 2026-12-04/05 的既有未提交改动（含 `capability_model.ts`、`process_evidence.ts`、`semantic_compaction.ts`、`workspace_tool_bridge.*` 等），**禁止**执行 `git checkout -- .`、`git reset --hard` 或丢弃未跟踪文件。
3. **严格按 S0 → S1 → S2 → S3 → S4 顺序切片推进**：每完成一片，立刻运行该片全部免费离线验证并在本文档的“实现与验证”表追加实际命令、通过数与局限，确认全绿后再进入下一片；**不碰 `demo/arc_thin_*`、`demo/arc_layered_*`（S5 未授权）**。
4. **常用免费验证命令（PowerShell，工作区根目录）**：
   - 类型检查：`npx tsc -p tsconfig.harness.json`
   - 边界检查：`npm run check:boundaries`
   - Node 单测：`node --experimental-transform-types --test --test-concurrency=1 <test-files>`
   - Python 单测：`$env:PYTHONPATH="src"; python -m pytest tests/test_frontier_cognitive_adapter.py -q --tb=short`
   - 差异空白检查：`git diff --check`
5. **绝对红线**：不调用任何付费模型/外部 provider；不把仓库 `AGENTS.md` 注入任务 Agent 上下文；不给 `arc_action` 加旁路字段；不新增强制组件创建门禁或常驻说教提示；不以组件数/调用数代替收益。
6. **关联合并待办**：本设计直接覆盖 `docs/deferred-research-todos.md` 中 **§A（Adapter 边界）** 与 **§D（压缩后认知连续性）** 的架构接线，但**仅凭离线通过不得勾选其真实质量待办项完成**，只可在对应待办下追加状态链接。

## 九、实际实现与验证记录

### 2026-12-05 实施初始化 / S0 进行中

- 已核验指定工作树 `C:/Users/qi/.gemini/antigravity/worktrees/layered-harness/integrate_arc_frontier_features`，分支 `integrate_arc_frontier_features`，基线 `5b66a4c`；原有脏文件全部保留，不在 Orca 的干净同名工作树实施。
- 基线免费验证（PowerShell）：`npx tsc -p tsconfig.harness.json`、`npm run check:boundaries` 均通过；`node --experimental-transform-types --test --test-concurrency=1 tests/fact_ledger.test.ts tests/process_evidence.test.ts tests/semantic_compaction.test.ts tests/capability_model.test.ts tests/workspace_tool_bridge.test.ts` 为 22/22 通过。
- Pre-flight：S0 EventLog 的 seq/sourceRef 是 S1–S4 持久化与归因共同接口；ContinuityState 的 provenance 必须防止 agent_precheck 覆盖 evaluator；S1 发布版本与 TrialController/PolicyEngine 的精确引用须一致；S2/S3 只在前序全部门禁通过后迁移；S4 继承不得将上一运行结果算作本运行试用结果。
- Ruling: 按用户要求仅在本设计文档维护实施账本，不新建独立计划或真值源；当前没有提交授权，不自动创建提交。代价：进度依赖工作树文件而非提交恢复。
- 四层状态：功能正确仅有既有基线证据，新内核尚未验证；全链路离线可达未验证；自主采用与净收益未验证。未运行任何付费 provider。
- S0 进行中：已测试先行新增 `kernel/event_log.ts`、`continuity_state.ts`、`diagnostic_snapshot.ts` 及三份指定测试；EventLog 持久 seq / 大记录分页 / 成本缺测与精确哈希归因、状态持久化与 evaluator/precheck 隔离、摘要超时及无预算结构化锚点兜底、五类客观不足正负例均有 RED→GREEN 输出。`FactLedger.render` 移除固定四条截断，`process_evidence` 复用资源拆分，`semantic_compaction` 支持可选连续状态锚点。
- S0 当前验证：上述 8 份 Node 测试共 29/29 通过；类型检查通过；边界检查通过（36 Core 文件）；`git diff --check` 通过。指定 Frontier pytest：52 passed、10 skipped、1 warning（Windows GBK 子进程解码，`test_evolution_batch_failure_preserves_previous_heads`）。跳过依赖 WSL/Linux 隔离及外部真实 runner；不能声明这些情境已验证。尚需扩大回归、检查紧凑投影/失败归因边界后完成 S0，S1 尚未开始。
- 后续负例：将 fact 正文扩至长诊断后，2400 字符投影原先退化为文件引用而丢失反证；新增失败断言后改为分项预算，保留反证、失败、开放问题与精确来源前缀，定向 3/3 通过。摘要兜底始终使用完整锚点而非此预算投影。
- 扩展 Core/集成回归为 452/453，唯一失败是新加预检查归因负例（遗漏 checks）；修复 EventLog 按 request 合并 precheck checks、仅采用 evaluator 评分后，S0 八份指定测试为 30/30，`npx tsc -p tsconfig.harness.json`、`npm run check:boundaries`、`git diff --check` 全绿。S0 指定门禁完成；扩展套件将在 S1 后重跑。
- S1 进行中：发布门禁测试先失败（EvolutionGate 未定义），基础权限、空正文、失败谱系检查实现后 2/2 通过。尚未完成编译/沙箱、即时绑定及试用/策略接线，不声明 S1 完成。
- Python 编码诊断：设置 `PYTHONUTF8=1` 后首次全量 51 passed / 10 skipped / 1 failed（`test_score_feedback_changes_next_harness_pass`，best_score 1 而非 2）；同环境隔离为 1 passed，未改实现再次全量为 52 passed / 10 skipped、无 warning。根因尚未确定，作为偶发回归风险保留，不能将重试替代失败记录。- S1 增量验证：复现并移除 EvolutionGate.reflect 重复 body 参数（TS2554）；Gate 接入写入前可异步领域校验，拒签保留原 HEAD；编排候选实际调用 compilePolicy。Workspace AST 与 TS bridge 均支持 preflight，真实 Python kernel 验证同请求发布与调用。
- S1 策略负例：periodic 原先在 activated 事件也返回复盘轮数，on_events 原先无信号也复盘；两项 RED→GREEN 后按已结算单元计周期、按声明信号触发，in_task 保持 0 轮。TrialController 已连接 store，并以 version+hash 保护回滚/休眠不覆盖后续新 HEAD；两个旧版本负例均 RED→GREEN。
- S1 本次实际命令：`node --experimental-transform-types --test tests/kernel_trial_controller.test.ts tests/kernel_evolution_gate.test.ts tests/kernel_policy_engine.test.ts tests/domain_adapters.test.ts tests/workspace_tool_bridge.test.ts` 为 24/24；`node --experimental-transform-types --test --test-concurrency=1 tests/kernel_policy_engine.test.ts tests/layered_orchestration_*.test.ts tests/domain_policy_defaults.test.ts tests/harness_host.test.ts` 为 51/51；`npx tsc -p tsconfig.harness.json`、`npm run check:boundaries`（41 Core 文件）、`git diff --check` 均通过。Node 有 experimental transform-types 提示。仍未完成 HostPort/实际策略求值接线、统一 Workspace Gate 发布和 trial inconclusive/父谱系恢复等要求，S1 不声明完成，S2–S4 未开始；全量回归未运行。未调用付费 provider，自主采用与净收益未验证。

### 2026-12-05 S1 门禁与宿主接线

- S1 本轮负例均先失败后通过：记录父谱系优先于 version-1；无权威证据结窗写入 inconclusive 谱系；Workspace 发布复用 Gate 的权限/验证/谱系事务并保留同 cell 闭包与同请求调用；HostPort 批次安全点激活编排、实际沙箱求值、工作集继承与 settlement 生效；试用及待激活项持久化恢复。
- 新增独立 domain_adapter.ts / host_port.ts，runtime 安装 context/before-tool/tools-completed/settle 接点与组件工具；默认策略继承允许工作集，in_task 不调模型；宿主的独立 Python 执行与领域输入契约在 S2/S3 接入。
- 实际验证：`node --experimental-transform-types --test --test-concurrency=1 tests/kernel_*.test.ts tests/workspace_tool_bridge.test.ts tests/domain_adapters.test.ts tests/domain_policy_defaults.test.ts tests/harness_host.test.ts tests/layered_orchestration_*.test.ts`，82/82 通过；`npx tsc -p tsconfig.harness.json`、`npm run check:boundaries`（43 Core 文件）、`git diff --check` 通过。Node experimental transform-types 提示保留。
- Ruling: 不再让 inconclusive 谱系停留 trial，扩充共享 verdict 联合类型；旧 ARC API 与已有 scope 表示继续兼容，冻结路径文件未改。代价：下游枚举穷尽者须接纳新 verdict，已由类型检查核验。
- S1 指定门禁完成，进入 S2。功能与离线 host 接线通过；真实 provider 自主采用、净收益未验证。未提交、未调用付费 provider。

### 2026-12-05 S2 CL 迁移完成

- extension.ts 由 887 行缩为领域 Adapter 与启动配置；Pi 注册、Python、组件工具、复盘执行、装配与连续状态接线迁入 Core host_pi.ts。review_evidence 与旧声明式 policy 解析移入 Core，integration 原文件删除；现有消费测试改为验证 Core 服务。
- 正常 Workspace 发布统一走 runtime/Gate，input/receipt/outcome、工具绑定调用与用量/暴露写入共享 events.jsonl；digest 输出折叠到 ContinuityState。试用由统一 TrialController 结算；可执行编排复用 Kernel PolicyEngine 调度。
- 新增 Pi 输入/发布/精确 bound_use/continuity 接线负例与实际边界脚本负例；in_task 曾被宿主周期覆盖，RED→GREEN 后零复盘；只声明事件未给 maxRounds 时限定默认 1 轮，反例测试验证 contradiction 不被后续 supported 检查冲掉。
- 实际门禁：`node --experimental-transform-types --test --test-concurrency=1 tests/clbench_*.test.ts tests/domain_adapters.test.ts tests/harness_host.test.ts`，43/43 通过；指定 CL venv 执行 `tests/test_clbench_cognitive_timeout.py`，10/10 通过；`python tools/smoke_clbench_cognitive.py` 与 `--author-schedule` 都通过（本地 HTTP 脚本 provider，RECEIPT/ADAPT_PROMPT/AUTHOR_SCHEDULE probe 通过）；类型、边界（46 Core 文件）、diff 检查通过。
- 失败记录：默认 Python 的 CL pytest 首次 10 failed，均为缺少 litellm；定位到已安装 CL venv 后按原测试重跑通过，未改测试去跳过依赖。
- Ruling: 为保留既有 CL 离线契约，Core Gate 保留显式 legacyOrchestration 入口并验证既有声明式 policy/LoopSpec；新内核普通发布默认仍仅接收 loop-policy-ts-v1。代价：迁移期 Core 暂存旧解析，未来完全退场需另行迁移旧消费端。
- 四层证据：功能及本地 Pi 全链路通过；真实 provider 自主采用、净收益未验证。开始 S3；无提交、无付费运行。

### 2026-12-05 S3 迁移与共享挂点验证

- Frontier runtime.ts 缩为领域 Adapter/bootstrap；Serve/NDJSON、原子批量发布、Workspace 发布、评分试用及复盘排期进入 Core。Python runner 只消费 Core review_schedule；maxRounds 与 action_exhausted 收口由 Core 落盘。
- 本轮 RED→GREEN：批量失败不改 HEAD 且成功后原 store 同步；共享 publication/activation/trial 归因；有效但低于激活基线的窗口回滚；事件排期和 continuation 上限；迁移 Adapter 越界和 kernel 领域词负例；自动 digest、verify 反证隔离与精确 bound_use；HostPort preflight 与 L5 清空工具工作集；Serve 下一次 provider 输入携带连续状态；通用 guards 经 Serve 与 Python runner 到预检。
- 完整 Frontier pytest 曾先为 49 passed / 3 failed / 10 skipped：两个旧 stub 缺 review_schedule，另一个批发布默认 summary 绕过 skill 必需摘要；随后 51 passed / 1 failed / 10 skipped，失败为 failed_candidate 证据行缺 field。均已修复；最近完整运行 `PYTHONPATH=src PYTHONUTF8=1 python -m pytest tests/test_frontier_cognitive_adapter.py -q --tb=short` 为 52 passed / 10 skipped（93.48s）。Windows 未配置 WSL 隔离与外部 runner 的情境保持 skipped，不能视为通过。
- Node 扩展门禁一次为 87/89：`CL executable L5 ... in_task=true` 和 `CL contradiction wakes review even when a later memory check is supported` 均因 orchestration worker timeout 失败；当时并行运行完整 Python 套件，现改为顺序重跑并保留失败记录。未以放宽 worker 超时掩盖问题。failed_candidate formatter 的 TS union 推断错误也已修复，类型与边界曾通过；新增 guards 后须重跑最终门禁。
- Ruling: CL 的旧 checker(done/progress/violations) 与正文 check:tool 兼容路径暂留在 Core Pi host；新通用 runtime 使用共享 digest/verify/preflight 路径，Serve 的 precheck 与自动检查共用创作 Workspace 或同一隔离执行器和 scratch。代价：Core Pi host 暂有旧结果格式转换，后续退场需保留兼容测试。
- S3 最终顺序门禁全绿：`node --experimental-transform-types --test --test-concurrency=1 tests/frontier_*.test.ts tests/scratch_submission.test.ts tests/domain_adapters.test.ts tests/kernel_*.test.ts tests/clbench_*.test.ts tests/harness_host.test.ts` 为 90/90（55.14s）；指定 Frontier pytest 为 52 passed / 10 skipped（71.74s）；`npx tsc -p tsconfig.harness.json`、`npm run check:boundaries`（49 Core 文件、两个已迁移 integration）、`git diff --check` 通过。顺序复跑未再出现两个 worker 超时，仍保留先前资源竞争风险记录。只有 Node experimental 与 Git LF/CRLF 提示。
- S3 指定门禁完成，进入 S4。功能与本地 HTTP 脚本 provider 接线通过（跳过情境除外）；自主采用、净收益均未验证；无提交、无付费运行。

### 2026-12-05 S4 进行中

- Ruling: 每个 run 使用独立组件工作副本与事件/连续状态，storeDir 只保存 library 组件及其完整父版本/失败谱系；新运行按精确 version/hash 装载 probation，不复用旧评分、试用窗口、调用计数或 supported 证明。已有反证继续隔离并保留来源。代价：组件版本历史占用两份磁盘，但不会把旧结果充作新证据。
- S4 窄验证：真实 Python Toy 变换任务由脚本作者通过公开 API 完成空库启动、重复失败、工具/记忆/策略发布与使用、library 晋升、新 runDir 复用、退化回滚/反证隔离；这只证明功能和离线接线，不证明自主采用或收益。
- Toy Driver 使用真实 Python，少于 100 行；完整 Toy 文件 10/10 通过。首次扩展生命周期测试为 9/10：trialWindow=1 在第一次无效结果后即 inconclusive，无法再积累两次连续失败；为第二 run 显式配置 3 次窗口后，回滚断言通过。该调整只改变 Toy 配置，不改变 Core 判定规则。扩大离线回归尚在运行，S4 尚未宣布完成。

### 2026-12-06 S4 跨运行负例与收尾

- 前次扩大回归误在 Orca cwd 执行，虽然测试文件使用绝对路径，但 Frontier 测试中的 `resolve("integrations/frontier_engineering/runtime.ts")` 仍启动了另一个工作树的子进程，表现为两项失败和后续挂起。重复启动的三个任务已停止；统一先切到授权 Antigravity 工作树后，Frontier 定向 6/6、Core/CL/Frontier 联合门禁 100/100（61.59s）、类型检查和边界检查全部通过。此结果早于下述历史边界修复，不能代替最终全量门禁。
- 指定 Frontier Python 回归 `PYTHONPATH=src PYTHONUTF8=1 python -m pytest tests/test_frontier_cognitive_adapter.py -q --tb=short` 为 52 passed / 10 skipped（71.15s）；跳过仍依赖未配置的 WSL/Linux 隔离或外部 runner。
- 新增跨运行 RED→GREEN：评分退化后的失败版本/谱系原先只留在当前 run，第三个运行缺失 `rolled_back` 并可能重发失败正文；现在同步历史但不改变有效库 HEAD，修订编号避开已归档版本。继承版本本身试用失败时，库精确回退父版本；无父版本则退役，后续运行仍继承失败谱系但不激活该组件。
- 长历史 RED→GREEN：205 次演进后，原 200 条谱系截断导致早期失败正文重新被允许发布；持久化改为保留完整谱系，投影摘要仍使用既有条数预算。Ruling: 完整失败历史优先于固定 200 条磁盘截断 — 满足跨运行避免重踩失败方案的约束 — 代价是谱系与版本文件随演进增长，摘要预算不变。
- Toy receipt 的 unitId 原先恒为 0；负例先出现 0≠7，修复后归因到实际结算单元。真实 Python verifier 先支持正数假设，再对负数给出反例；反例在新运行被隔离。原 `events.jsonl#8` 无法区分运行，RED→GREEN 后写入持久库时限定到原 run 的绝对路径，测试实际读取原事件及 witness。
- 恢复 HEAD/失败历史导入检查、分叉历史冲突检查覆盖精确 version/hash，不声称这些检查是自主采用证据。Toy 测试只验证 memory 工作集选择；HostPort 的上下文注入由 `domain_adapters.test.ts` 独立覆盖。最近定向运行 Toy + Adapter 24/24；最终全量 Node/Python、smoke、类型与边界门禁尚待汇总。

### 2026-12-06 独立审查修复与最终验收进行中

- 一次独立只读审查完成（首次审查启动因 429 未执行）；七项 Important 经实现者逐项复现并修复：首代失败候选即使从未晋升也保留 retired library catalog 与失败谱系；restore 保留 `_host` 自动角色；CL 提交前真实执行 preflight 且 mounted/Python 入口遵守 L5 工具选择；Serve 的 skill/read/consult 发射精确共享使用事件；长 ContinuityState 不因超预算退化为空；CL finding 写入 open questions 且连续状态进入实际 `before_agent_start` 上下文；Python Gate 在 HEAD 写入前通过 AST 校验同步单参入口与语法。每项定向测试先失败后通过；审查意见本身不代替执行证据。
- CL preflight 最初两种路径（自动 role、显式 policy guard）仍返回成功提交，L5 清空工作集后 mounted helper 仍可执行，三个测试首次 0/3；中间直接抛异常不符合工具错误回执，改为 `isError` 后完整 CL 31/31（27.64s）。旧 checker 的 done/progress/violations 行为继续由兼容测试约束。
- 定向 `node --experimental-transform-types --test --test-concurrency=1 tests/kernel_toy_e2e.test.ts tests/frontier_domain_policy.test.ts tests/kernel_continuity_state.test.ts tests/kernel_evolution_gate.test.ts` 为 37/37（35.36s）；随后 `npx tsc --noEmit -p tsconfig.harness.json`、`npm run check:boundaries` 通过（49 Core 文件、2 integrations、3 single-source artifacts）。Toy Driver 实读 35 行；补跑显式 `npx tsc --noEmit --allowImportingTsExtensions --module NodeNext --target ES2023 --skipLibCheck tools/kernel_toy_driver.ts tests/kernel_toy_e2e.test.ts` 通过，弥补 tsconfig.harness.json files 未列 Toy 的覆盖缺口。
- Python 联合 `PYTHONUTF8=1 python -m pytest tests/test_frontier_cognitive_adapter.py tests/test_arc_layered_budgets.py tests/test_arc_layered_evolution.py tests/test_arc_layered_experiments.py tests/test_arc_layered_real_launcher.py -q --tb=short` 为 90 passed / 10 skipped（76.01s）。CL 已安装 venv 的 `tests/test_clbench_cognitive_timeout.py` 最新为 10 passed（7.87s）。两种 CL smoke 最新均 exit 0，RECEIPT_PROBE、ADAPT_PROMPT_PROBE、AUTHOR_SCHEDULE_PROBE 通过，各 3 个本地 `/v1/chat/completions` 请求；显式清空 ARC endpoint/key 优先覆盖并将 PYTHONPATH 指向授权工作树，导入路径已断言，未调用真实 provider。
- 运行异常完整保留：两次将目录误写成 antigravity/workspaces，在 cd 阶段即失败，未执行测试；正确 cwd 的 `tests/*.test.ts` 广泛运行被中断，无最终统计，不能称通过。更早广泛运行出现冻结 ARC thin 多项失败，尚无同环境基线比对，不能称为既有无关失败；未编辑冻结路径去消除它们。
- S4 范围扩大联合（Core、CL、Frontier、ARC layered、共享工具/编排）最新已完成的旧轮为 488 passed / 1 failed（489 tests，151.23s），唯一失败 `syncMemoryChecks ignores None in checked denominator, backtests history, scores live actions, and survives restart`，`tests/arc_layered_python.test.ts:1314` 的 `checked` 预期 1 实为 0。未改代码隔离复跑 1/1、整个 `arc_layered_python.test.ts` 107/107（28.67s）；300ms setup 未检查返回值是待查假设，未确诊，不以复跑通过抹除失败，也未提高超时或修改冻结/未授权 runtime。联合日志：临时任务 `bd70isvvf.output`；整文件日志：`b2goq9ens.output`。
- 最后边界检查新增“显式 guard 发布新版本后，旧 policy 不能执行旧版 guard”的真实 CL 与共享 HostPort 断言，两者均先失败（提交意外通过）后通过。Pi 提交检查当前 HEAD 的 version/hash；共享 invoke 检查当前 live 精确身份后才执行。最终联合门禁已重新启动，并加入 `layered_loop`、child budget、cognitive evolution 与 ScienceWorld 兼容测试；结果未取得前仍不声明 S4 完成。
- Ruling: 对无法复现的 memory 失败保留不确定状态，不修改语义实现或放宽计时 — 现有证据不足以定位根因 — 代价是仍有待定位的偶发回归风险，最终报告必须披露。
- Ruling: 本轮跨运行契约以 Core `storeDir` 与 Toy 公共 API 验证，Pi/Serve 的部署级库目录配置不另加新入口 — S4 要求独立库可配置与最小第三域闭环，未要求所有 runner 新增配置 — 代价是现有 Pi/Serve bootstrap 默认仍是单次 run 目录，实际跨运行部署需调用方显式配置 Core 或另行接线。
- Final: minor (deferred): Serve 原始 OpenAI usage 的 `prompt_tokens/completion_tokens` 与共享成本汇总的 `input/output` 尚未统一；可能保留为 missing usage，不能记为零成本，也不能据此宣称总 token 已完整计量。自主采用、净收益保持未验证。

### 2026-12-06 memory 偶发失败后续诊断

- 只读追踪确认首个 cell 的 prelude 编译发生于 ready 后，计入 300ms cell 预算；失败测试曾丢弃初始化 `python.run` 返回值。新增 setup.error 与 executed=2 断言，后续异常可直接报告初始动作失败，避免只看到 checked=0。未修改 runtime、超时或分母语义；尚不能认定历史失败由初始化超时引起。
- 定向 1/1；UTF-8 完整采集的 20 次独立进程重复均 1/1、零失败（`b4vdohf8q.output`）；整文件 107/107（`bd66x9jts.output`）。第一轮采集虽子进程 exit 0，但 Python GBK 解码线程异常，证据不完整，未用作最终重复验证。重复测试期间与整文件有重叠，不能解释为严格控制负载实验。
- 未复现，task 16 保持开放；下一次失败首先依据新增 setup 完整错误/动作计数，区分初始化失败与实际 memory 回放失败。没有证据支持修改生产逻辑或宣称已消除偶发问题。

### 2026-12-06 S0–S4 授权范围验收收口

- 最终顺序 Node 联合任务 `b93thsc1q` exit 0：523 tests / 523 pass / 0 fail / 0 skipped，192.41s。范围包括 `kernel_*`、`clbench_*`、`frontier_*`、`arc_layered_*`、domain adapters、harness host、scratch submission、workspace bridge、fact/process/semantic/capability、`layered_*`、domain defaults、cognitive evolution 与 ScienceWorld；精确 guard 的 CL/Core 负例包含在本轮。随后同一命令链的 harness tsc、Toy 显式 tsc、边界检查（49 Core、2 integrations、3 single-source artifacts）与 `git diff --check` 全部 exit 0。完整日志位于 `C:/Users/qi/AppData/Local/Temp/claude/c--Users-qi-orca-workspaces-layered-harness-integrate-arc-frontier-features/f2d49c34-7475-40af-a9e4-1f72449f477f/tasks/b93thsc1q.output`。
- 验收对照：S4 独立 `storeDir`、library 晋升/完整失败谱系、新 run probation、旧评分清零、精确版本回滚、无父失败退役及反证隔离均由真实 Python Toy 与生命周期测试覆盖；Driver 35 行。最终独立审查的七项 Important 已修复，追加 stale guard 两处负例 RED→GREEN；没有重复启动付费实验或 S5。
- 本轮确认冻结 thin/original/Pi package 路径无 diff；保留工作树全部既有修改与未跟踪文件，不提交、不清理。`demo/arc_layered_*` 的既有 diff 不代表 S5 迁移完成。§A/§D 已链接本记录，质量待办保持开放。
- Ruling: 以明确限定的 S4 全量 Core/CL/Frontier/ARC layered 离线门禁验收授权实现，不将未完成的仓库广泛测试或偶发失败调查伪称通过 — 最新指定门禁全绿，已授权实现与审查修复均有证据 — 代价是 memory 偶发失败及更早 thin 广泛运行失败仍需后续诊断，无法承诺全仓库无回归。task 16 保持开放，不声称已定位或消除。
- 四层结论：功能与已测离线全链路通过（跳过平台场景除外）；真实自主采用未验证；净收益未验证。实现范围 S0–S4 收口；部署级 Pi/Serve 独立库目录接线与 usage 字段归一化限制仍按上文披露。


