# 自进化对齐修复方案（2026-12-29）

`tesla-pure-meta` · 依据[设计宪法](../SELF_EVOLVING_AGENT_CONSTITUTION.md)、[开发流程](../development-workflow.md)、[架构审查](../self-evolution-architecture-review-2026-12-29-zh.md)、[遗留事项](../self-evolution-open-items-2026-12-29-zh.md)、[进化合同设计](2026-12-29-epoch-process-profile-evolution-contract.md)。本文用于开发与验收，禁止注入任务上下文。

本方案的全部现状判断来自静态阅读与子代理报告，未运行；按开发流程 §3，当前不构成四层证据的任一层级。文中 `file:line` 未逐条亲自复核的，在该条末尾标注 `○`。

---

## 0. 排序原则

四个批次的顺序不是按价值排的，是按**可测量性的依赖关系**排的。

1. **判决恒假时，任何新机制的收益都测不出来。** 谓词求值有算术缺陷、三值判决缺失、checker 发不出去——这三条让"Validate → Integrate"这一环在默认路径上静默断开。先修它们，其余批次才有可解释的读数。
2. **宿主先验未清时，核心假设在方法上不成立。** 研究假设 2（通用自进化逼近人工 harness）要求宿主只列事实。当前 dossier 里有方向性指令、固定焦点、阈值标签和硬编码价值先验，这些是人工 harness 的先验从侧门渗入，渗入之后该假设无法被检验。
3. **已实现但未接线的机制，优先于未实现的机制。** 配对 A/B 的代码写好了没接线，利用率标记实现了在默认轨道关着——接线的成本远低于新建。
4. **补维度放最后。** Representation 与 Proactive 是真实缺口，但它们的收益要靠前三批的读数才能验证。

本方案**不解决**语义重复不可测（[遗留事项 C1](../self-evolution-open-items-2026-12-29-zh.md)）。该结论是"不引入宿主判断则无解"，本方案接受它，只做通道可达性（见 D3）。

---

## 1. 批次 A（P0a）· 恢复判决的可解释性

三个切片都是**修复既有机制的求值正确性**，不改变"谁来声明什么算更好"。宿主仍然只机械求值 Agent 声明的谓词（第五条）。

### A1 · 谓词的锚点与幅度必须分离

**现状**：`threshold` 同时承担比较锚点与最小增量两种职责（`trial_controller.ts:231,261` ○）。后果：

- `failures` + `decrease`：化简后要求 `observed < 0`，而 `observed ≥ 0` 恒成立，**对任何阈值恒假**。`:108-110` 只禁止了 `increase` 与 `at_least`，放行了这一组合 ○。
- `valid_rate` + `increase`：不设 threshold 时恒假；设 `t` 时实际要求 `observed > 2t` ○。
- `score` / `metrics` 在 `window_end` 下有同样的双重使用 ○。

**这不是普通算术 bug，是 schema 把两类不同归属的条目塞进了一个字段。** 按第五条之一，比较基线属于"宿主依据客观运行事实产生、填充和维护"的限制性条目；最小改进幅度属于 Agent 的策略声明。二者合用一个字段，必然在某些组合下互相抵消。

**改法**：谓词 schema 分出两个字段——`threshold`（Agent 声明的最小幅度，可缺省为 0）与宿主取定的锚点（不进入 Agent 输入义务，由运行事实填充，在回执中可见）。求值路径按方向与指标类型分派，不再让单一数值兼任两角。

**不做更大的改动**：不重写谓词 DSL，不新增指标命名空间。指标集合维持 `score / valid_rate / failures / metrics`。

**验收**：对四种指标 × 三种方向 × 有无 threshold 做穷举单测，断言不存在恒假组合；单点变异确认每条修复都有测试守护（恢复旧算术 → 对应用例失败）。

### A2 · 引入 inconclusive，且其判定必须机械

**现状**：`:397-399` 只有二值——`satisfied` 为假即 `rolled_back`，没有"无法判决"分支 ○。证据不足与改坏了被折叠成同一个结论，Agent 看到的是"我的改进没用"。

设计稿 §4.3 的三值判决与原因码 `no_prior_interval` / `denominator_zero` / `subject_superseded` 在代码中找不到，属仅文档。

**改法**：判决取三值。`inconclusive` 的产生条件必须**只来自缺数据，不来自宿主对证据充分性的判断**：

| 原因码 | 机械条件 |
|---|---|
| `no_prior_interval` | 比较段内不存在锚点（首条、跨范围、范围定义变更） |
| `denominator_zero` | 比较段内无 `provenance==="evaluator"` 的有效结果 |
| `subject_superseded` | 主体在窗口内已被新版本取代 |

**inconclusive 的处置是本切片最需要克制的地方**：既不能自动保留，也不能自动回滚——两者都是宿主在替 Agent 决定（第五条、第九条）。处置为：当前版本维持生效，判决如实记为未完成，原因码与缺失的那项事实一并入账，交给下一次审视。第五条末段已经规定"机械结束的审视必须如实记为未完成，不得记为 Agent 作出的零修改决定"，inconclusive 同理不得记为 `rolled_back`。

**验收**：三个原因码各一个定向用例；断言 `inconclusive` 不改变组件生命周期状态；断言它不出现在 `rolled_back` 计数里。

### A3 · dry-run 的验收形状按角色分派

**现状**：`dry_run_verifier.ts:195` 要求 `output.ok === true` ○；`layered_orchestration_contract.ts:10` 的 `isInvariantRole` 包含 `checker` ○；而 `host_pi.ts:5867` 要求 checker 返回 `{done: bool}` ○。三者相交的后果：只要历史样本非空，**一个写对了的 checker 会在 dry-run 被拒绝发布**。

这条直接打在能力创造的 Evaluation 维度上——Agent 想造验证器，发不出去。

**改法**：只改 `dry_run_verifier` 的形状判定，按 role 分派：`invariant` / `preflight` 看 `ok`，`checker` 看 `done`，`sensor` / `digest` 只要求不抛出。不改角色分类，不改 `reflect_component` 的发布契约。

**验收**：发布一个返回 `{done:true}` 的 checker，历史样本非空时应通过（当前应失败）；单点回退确认。

### A 批次的连带后果（必须写进报告）

A1 落地后，**此前所有"谓词未满足 → 回滚"的历史结论都应标记为不可比**。它们是在错误的求值下产生的。任何引用这些结论的分析（含 Phase 3 Pilot 的相关判断）需要重新取数或声明不可比，不得继续沿用。

---

## 2. 批次 B（P0b）· 把诊断权还给 Agent

六个位点都踩在第五章"运行时诊断冒充 Meta"上。处置分两类：**删除建议**与**下沉为无序事实**。原则是产生这些提示的底层计数可以留（它们是事实），由计数得出的方向、标签和排序必须走。

| 位点 | 当前内容 | 处置 |
|---|---|---|
| `host_pi_compact_dossier.ts:527` + `evolution_policy.ts:423-432` ○ | `escalation_note` 写 `"prioritize recommended_layers=..."`，推荐层由权重排序产生 | 删除建议文本与推荐层；保留各层的改动次数与结算对照作为无序事实 |
| `host_pi.ts:5705-5716` ○ | escalation guard 物理阻断 L1–L3 操作，并建议 "consider L4-L5 or no_change" | 删除阻断与建议。阻断是宿主在 Agent 已作决定后另行裁决，违反第九条 |
| `host_pi.ts:3284-3288` ○ | `trackGuidance` 固定审阅焦点（"Focus this pass on general decision methodology rather than small L2 bookkeeping edits"） | 删除。第六条之一禁止宿主固定审阅焦点 |
| `host_pi_compact_dossier.ts:346-363` ○ | `crossTrackAlert` 按阈值打 alarm 标签，注释含因果推测 | 删除标签与注释；输入计数并入 `objective_facts` |
| `diagnostic_snapshot.ts:171` ○、`ZERO_OMIT_KEYS`（`:11-12` ○） | 只输出非零项 | 受 G2 阻塞，见下 |
| `evolution_economics.ts:366-370` ○ | `signalPrior` 硬编码信号价值先验（0.14 / 0.09 / 0.04） | 随 payback gate 一并处置，见下 |

### B1 · 零值呈现与上下文成本的真实张力

第四条要求"取值为零的类别也列出"，[遗留事项 C6](../self-evolution-open-items-2026-12-29-zh.md) 要求计量全量呈现的上下文成本且未给预算。这两条直接冲突，**冲突不能靠单方面让步解决**。

设计意图是分层视图（全部类别可见、详情按引用展开），切分点与默认呈现顺序未定（G2）。本方案的立场：**在 G2 定案之前不动零值省略**。先把 `host_serve.ts:1020-1031` 已有的完整清单（列出全部类别、注释写明 "agent decides" ○）作为参照形状，测量它在 ADAPT 路径上的实际字符量，给 G2 提供数据。排序与截断（`:245-251` 的 top-3 / top-5 ○、`:655-656` 的前 5 ○、`:657-658` 命名为 `flaggedChecks` 的过滤 ○）同样受 G2 阻塞；其中 `flaggedChecks` 这个命名本身应先改掉，它是标签不是事实。

### B2 · payback gate 是不是第二个决策者

`evolution_economics.ts:372-455` 实现了数值化的进化价值门：收益取 `horizon × gStep`，成本取 `lambda × avgAdaptNorm`，输出 `deep` / `light` / `skip` ○。它作用于**所有**已到期的审视，包括 Agent 主动请求产生的（`host_pi.ts:5208` 位于请求消费之后 ○）。判据写入 `payback_gate` 进程记录，但未发现注入 Agent 提示词的代码 ○。

`lambda<=0` 时放行（原因 `lambda_zero_unconstrained` ○），所以默认不生效。但一旦运营者设了 `token_budget` / `token_lambda`，它就成为一个 Agent 看不见判据、且能否决 Agent 请求的决策者——这正是第九条禁止的形式。

**三个候选**，需用户定案（见 §6 G-a）：

- (a) `lambda>0` 时 gate 不得返回 `skip`，只产生成本事实并全量披露判据，由 Agent 决定是否进化；
- (b) 保留 `skip`，但必须向 Agent 披露判据并提供一次性覆盖入口；
- (c) 维持现状，并在所有报告中声明"该臂的进化决策含宿主先验"，不得用于研究假设 2。

我倾向 (a)。理由：`signalPrior` 的三档数值是宿主对"哪种信号更值得响应"的硬编码偏好，这恰好是第五条明令宿主不得发明的"什么算更好"规则；把它降级为事实即可消解，不必整体下线 gate 的计量能力。

### B3 · 本批次的预期风险要事先声明

删掉建议文本后，Agent 的审视质量**可能下降**。这不是失败，是读数：下降幅度恰好度量了此前的"自主进化"里有多少来自宿主先验。应当预注册这个比较（同一基线、仅切 B 批次开关），并把负结果如实保留。

---

## 3. 批次 C（P1）· 把断开的线接上

### C1 · 配对 A/B 接线

`compareWorkflowCandidate`（`workflow_trial.ts:24-91` ○）实现完整，但生产代码从不传入 `workflowTrial`，只有 `tests/kernel_workflow_runtime.test.ts` 传 ○；`kernel_runtime.ts:713` 注释写明 serve 路径没有 replay 集 ○。

这是设计里唯一的真·反事实比较（同一任务状态分别走旧能力与新能力），当前空转。前置条件是 replay 集的来源：Pi 路径已有 `historical_trace_replay`（`historical_trace_replay.ts:9-41`，QuickJS 沙箱，最多 8 条 ○）与 `replay_history`（明确自我标注为 retrospective、非反事实，`host_pi.ts:2169` ○）。

**改法**：以已结算的历史 receipt 构造 replay 集并传入 `workflowTrial`，先只对 orchestration 类组件开启。**回执必须区分三种性质**——模拟、离线局部验证、真实分叉——不得把前两者的结果呈现为反事实证据。

**不承诺**：候选字节重放与留出预测（已在 Stage 4 记录中列为未完成），本批次不处理。

### C2 · 利用率要呈现计数，不是标签

`lifecycle_flag`（`host_pi_compact_dossier.ts:99-107` ○）产出 `read_only_unused` / `no_action_effect` / `failing` 三种标记，但在 unified 轨道下关闭（`:376` ○），而 unified 是默认——于是成功指标里的 Capability Utilization 与 Negative Evolution Rate 在默认路径上都测不到。

**注意这里不能简单地"打开它"**：这三个标记是宿主按阈值（shown≥3 且 invocations=0 等）给组件贴的标签，打开它等于在 B 批次刚清掉一批标签之后又加回一批。

**改法**：在默认轨道恢复呈现的是原始计数——`shown` / `reads` / `invocations` / `action_producing` / `errors` / `used_units`（这些字段已存在于 dossier 组件条目 `:125-151` ○），不恢复标签。什么算"创造了但没用上"由 Agent 定义。

### C3 · CL-Bench 默认路径的进化兜底必须定案

[遗留事项 G5](../self-evolution-open-items-2026-12-29-zh.md) 已完整归因：`aafcea9` 给 CL-Bench 默认分支设 `{mode:"on_events", onEvents:[], maxRounds:4}`，两路后果是默认路径上 ADAPT **永不触发**（`onEvents: []` 不是中性而是关闭），以及 `maxRounds:4` 覆盖可执行策略声明的 `maxRounds:0`。四个测试失败，与本轮 P0 修复无关。

真实风险：pure_meta 跑 CL-Bench 时若不设 `CLBENCH_PERIODIC_EVERY_N`，该臂完全不自进化，**消融实验会无声失效**。

**推荐 (a)+(b)**：修 `host_pi.ts:5205` 的 `adapt_rounds` 注入（与本轮已修的 `adapt_every` / `adapt_on_failure` 楼层对称，把可执行策略排除出去），并给 CL-Bench 默认路径一个显式周期楼层，与 Frontier pure_meta 对称。不采用 (c)：改写那四个用例的期望等于把"默认不进化"固化为规格。

**合入 `main` 前必须有结论**，这是 2026-12-29 已记录的约束。

---

## 4. 批次 D（P2）· 补维度

### D1 · Representation 的真问题不在类型系统

组件 kind 只有 `memory / skill / prompt / subagent / tool / orchestration`（`arc_layered_components.ts:10` ○），没有表示类型。但 `workflow-ts-v1` 允许 Agent 写任意 `initialState()` / `reduce()` 并在 QuickJS 中执行（`layered_orchestration_worker.ts:129-148,183-185` ○）——表达能力是够的。

**缺口在结算归因，不在类型**：Agent 用 workflow 搭出来的状态机、约束模型或世界模型，当前无法作为一等能力参与结算与谓词判决。按第十一条，新增一等类型需要证明"它解决不可由现有对象解决的实际问题"——这个证明目前不成立。

另一处确实是硬限制：循环阶段 `EXPLORE / VERIFY / EXPLOIT / REFRAME` 由宿主写死（`layered_loop.ts:3`、`control_plane.ts:7` ○），Agent 不能新增阶段。这是比缺类型更实的约束。

**本批次只做一件事**：让 orchestration 承载的状态机能被谓词引用（即把它的内部量暴露为可比较的指标来源），不新增 kind。阶段枚举的开放留作独立议题，不在本方案。

### D2 · Proactive 与审视边界的冲突需要先定案

`request_evolution` 的语义是"在当前单元**结束时**"发起（`host_pi.ts:6094` ○），只在结算时消费（`:5173-5187` ○）。"接下来要分析十万个文件，我先建索引"这类执行前申请，当前没有入口。

但补这个入口会撞上第四条：宿主依据客观工作事实划定计数边界，**每个计数边界之前都必须有实际发生的任务工作**。执行前审视意味着边界前没有工作。

**待决（G-b）**：预申请是否消耗 `maxReviews`、是否计为一次审视、是否另立一类不占审视配额的"能力准备窗口"。在定案前不实现。

顺带一个已知的不对称：Opportunistic 沉淀是支持的，但它完全绕过调度门——TASK 侧 `reflect_component` 既不经 `policy_engine` 也不经 payback gate ○。这个不对称本身是否可接受，需要和 G-a 一起判断。

### D3 · 瓶颈发现只做通道，不做语义判断

接受 [C1](../self-evolution-open-items-2026-12-29-zh.md) 的结论：守恒账本只能抓精确动作指纹（`diagnostic_snapshot.ts:46-63,120` ○，空白/注释/变量名/路径写法任一变化即新指纹），语义重复无解，引入宿主侧语义聚类违反第四条，让 Agent 自建 `probe.*` 只是转移问题。

**本方案只保证通道可达**：`read_process_evidence` 与 `historical_trace_replay` 的配额、分页与返回形状，要足以让 Agent 自己写谓词去定义"什么算重复"，并把该定义作为可发布、可结算的能力。宿主不提供"重复"的定义。

同时如实记录当前测不到的三项——信息过载只有量与截断事实无过载度量、搜索空间爆炸无任何度量、推理不一致只有"被反证"层级 ○——不以代理量冒充。

---

## 5. 不做什么

- **不碰 Meta-evolution。** 宪法第六条"本阶段单任务策略实验的限定例外"仍然有效：暂缓把进化策略本身暴露为反射对象。报告不得声称固定入口策略已经进化。
- **不引入新的 registry / binder / selector / manager / 审批阶段**（第十一条）。
- **不在自进化核心里加任务分支**（第十条之一）。CL-Bench 与 Frontier 的差异只能落在 adapter。
- **不假装修好既存基线。** 48 个 tsc 错误与 4 处边界违规（`best_score` 四个位点）维持基线比对，不声称检查通过。21 个既存失败测试同样只比对。
- **不把宿主能产生的簿记转嫁给 Agent**（第五条之一）。A1 分出的锚点字段由运行事实填充，不得变成 Agent 的输入义务。
- **不动 `host_serve.ts` 路径**，除非 [D2 待确认](../self-evolution-open-items-2026-12-29-zh.md)（是否仍有人使用该路径）有了结论。

---

## 6. 验收与证据层级

每个批次能达到的最高层级事先声明，不得用低层代替高层。

| 批次 | 功能正确 | 全链路可达 | 自主采用 | 净收益 |
|---|---|---|---|---|
| A（判决修复） | 定向回归 + 穷举单测 + 单点变异 | 需 Frontier dry-run 确认谓词在真实 provider 下求值一致 | 不适用（不改变 Agent 行为空间） | 间接：A 之前的收益读数全部不可比 |
| B（越权清理） | 删除位点的回归 | 需 dry-run 确认 dossier 形状 | **需两次独立普通真实运行**，观察删除提示后 Agent 是否仍能自主选定对象 | 需预注册的同前缀对照（仅切 B 开关） |
| C1（A/B 接线） | 定向回归 | 需真实 replay 集 | 需观察 Agent 是否主动使用配对比较 | 需配对实验 |
| C2（利用率计数） | 回归 | dry-run | 不适用 | 不适用 |
| C3（CL-Bench 兜底） | 四个失败用例转为通过或改写 | 需确认默认路径 ADAPT 实际触发 | 不适用 | 阻塞消融实验，修复前消融结论不成立 |
| D | 未开工 | — | — | — |

**付费波次未授权。** W0–W3 的配对实验、种子与额度沿用 [Stage 4 记录](2026-12-29-stage4-experiment-feedback-and-replay.md)的运行前协议：缺供应商侧可验证的费用/用量上限不得运行；任一额度、版本漂移、泄漏、失控即停。

**报告措辞**：批次 A、C2、C3 完成后的合法交付状态是"实现完成，采用与收益未验证"。单测与 mock provider 不能声称自主采用或净收益。

---

## 7. 待决（需用户决策）

- **G-a · payback gate 的归属**。三候选见 §2.B2，推荐 (a)：`lambda>0` 时不得返回 `skip`，只产生成本事实并披露判据。连带决定 `signalPrior` 是删除还是降级为事实，以及 Opportunistic 沉淀绕过调度门是否可接受。
- **G-b · 执行前审视的边界语义**。见 §4.D2。在定案前 Proactive 不实现。
- **G-c · 零值呈现的切分点与默认顺序**（原 G2 + C6）。阻塞 B1 与排序截断的处置。需要一个不构成宿主关注对象暗示的顺序方案。
- **G-d · CL-Bench 兜底的最终选项**。推荐 (a)+(b)，见 §3.C3。合入 `main` 前须有结论。
- **沿用中的原待决**：G1（adapter 指标表的声明与校验）、G3（过程账本与领域质量在臂级比较中的权重）、G4（cassette 分歧续跑默认值）、C3（`pending` 移除前三个消费者的替代方案）。

### 7.1 已解决（2027-01-01，基线 `5fd7618`，工作树未提交）

- **C2 · `live().at(-1)` 的替代所有权规则 —— 已定案并实现。** 规则：**最近激活 → 最近发布 → 版本号 → 名称**，四级确定性排序，不再依赖 `Map` 首次插入序。实现为 `kernel_runtime.ts:305` 的 `latestOrchestration(accepts)`，应用于 `:404`（可执行策略）、`:725`（activeWorkflow）、`:831`（策略源回填），三处各自保留原谓词。证据：新增用例「the active workflow is the most recently activated one, not the most recently first-published name」通过；聚焦回归 62/62。

  **回滚子问题已定案：激活序按「名字」取，不按精确版本。** 起因是 `trial_controller.ts:570` 的回滚直接调 `store.reflect("restore", …)`，绕开了 `kernel_runtime.ts:421` 的 `recordPublication`，因此恢复出来的 head 既无 `publication` 也无 `activation` 事件；若按精确版本匹配，它的激活序为 0，会输给任何激活过的同类编排——**即回滚一个编排会把选主让给另一个名字的旧编排**。这条安全性由两个既有事实保证：`arc_layered_components.ts:581` 的 `list()` 每个 (kind,name) 只返回一个 head，且 `live()`（`kernel_runtime.ts:301-303`）会扣留尚未激活的自动组件，所以按名字取不可能借到一个从未生效版本的资格。新增反例用例「a rolled-back workflow keeps its standing over a rival that was activated earlier」；已验证该用例在旧的精确版本匹配下失败（选主错成 `rival`），修复后通过。

  **`host_pi.ts:5115`、`:6310` 两处 `.at(-1)` 经核查属不同机制，有意不动。** 它们选的是 `loopComponentName`，主路径走显式维护的 `orchestrationOrder`（`.slice().reverse().find(eligible)`，且 `:5106` 会把 dormant 的条目 splice 掉），`.at(-1)` 只是该列表全部不可用时的最后兜底，不是内核那三处「唯一选主依据就是 `Map` 插入序」的缺陷。要改须先定 `orchestrationOrder` 为空时的归属规则，属另一议题；按 §0「重复断点才扩大结构修改」不在本次并入。
- **P4 · `sensor`/`digest` 双跑与未 await 竞态 —— 已修。** 起因：`8b8dcb6` 为 dry-run 给内核加了 `runTool`，副作用是内核 `automatic()` 这条 sensor 路径被一并打开，与宿主 `runRole("digest")` 重复执行；实测一次 input+receipt 产生 4 个 `bound_use` 而非 2 个。处置：确定**宿主 `runRole` 为唯一执行者**（它施加 `prime[0]`/`autoBind` 门禁、校验输出、更新组件状态并供给模型可见的 role 输出），内核侧以 `kernel_runtime.ts:136` 的 `hostRunsSensors` 跳过 sensor 循环（memory `verify` 检查仍在内核跑）；`host_pi.ts:384` 置位，`:4488`/`:4551` 的 `system.input`/`system.receipt` 改为 `await`。`host_serve.ts` 仍走内核路径，不受影响。
  **行为变化（须在消融解读中计入）**：`autoBind` 关闭或无 P1 时，sensor 现在确实不执行——此前内核那条路会绕过门禁照跑。连带：sensor 事件计数下降；sensor trial 的干预数变为 0（仍可凭自动运行晋升，但以 `interventions` 为谓词的会读到 0）；sensor 的 `bound_use` 不再携带 `output`/`elapsed_ms`（输出仍在 `observation` 事件上）。
- **证据层级**：两项均为「功能正确（定向回归）」。全链路可达、自主采用、净收益**均未验证**——无真实 provider 轨迹。既存基线未动：21 个既存失败测试中 17 个仍失败（失败名集合无新增），tsc 错误数维持基线量级，按 §5「不假装修好既存基线」只作比对。
- **同期核销（非缺陷，不实现）**：`workflow_runtime.ts:130` 的不变式 fail-open——崩溃并非静默，已三路上报（`host_pi.ts:4646` 渲染 `error:` 给模型、`bound_use ok:false`、计入 `failing_tools`），且「不阻断」由 `tests/kernel_workflow_runtime.test.ts:272` 刻意固化（fail-closed 会让 Agent 自己发布的崩溃不变式锁死每次提交）。该项经用户 2026-12-31 确认关闭。

  **更正（2027-01-01）**：本节初稿还把 `trial_controller.ts:598` 的 `!advisoryOnly` 租期守卫一并列为「非缺陷」，理由是按未调用下架违反 AGENTS.md「Unused capabilities get call points, not removal」。**该判断错误，已由 `7948be1` 推翻并解耦。** 遗漏的事实是 S10：`host_pi.ts:377` 的 `advisoryTrials` 恒为 `true`（它 OR 进 `!verifiedOutcome()`，而 `verifiedOutcome()` 依赖的 `successPredicate` 无任何生产调用方提供），故租期标记从未生效——担心的「激进下架」与事实相反。判决与回滚仍保持 advisory 不变。详见 [机制定位表](2026-12-30-self-evolution-mechanism-positioning-zh.md) S3 / S10 两行。

---

## 8. 风险

1. **A1 改 schema 使历史谓词不可比。** 这是必然代价，处置是显式标记而非静默迁移。
2. **B 批次可能使 Agent 审视质量下降。** 预期内，且该下降幅度本身是研究读数（§2.B3）。必须预注册，不得事后改指标。
3. **C1 的 replay 集可能构造不出来。** `kernel_runtime.ts:713` 的注释提示 serve 路径本就没有 replay 集；若 Pi 路径的历史 receipt 也不足以构造，C1 退化为"实现完整但仍不可接线"，需如实记录而非降低反事实标准。
4. **D1 可能证伪自身前提。** 若把 workflow 内部量暴露为指标来源后，Agent 仍不使用，则"Representation 缺口在结算归因"这个判断本身被证伪，应回到类型系统方向重新论证。
5. **本方案未覆盖的代码范围**：单元边界 / 结算 / 调度轴整体未审（[遗留事项 D1](../self-evolution-open-items-2026-12-29-zh.md)，该轴的系统审计被安全分类器中断）。一次针对性反查就从这条轴挖出过一个 P0，不应放着——但需换一个切法重审，不在本方案的切片内。

---

## 更新约定

随切片推进更新：事项解决时标注解决方式与证据后移除，不静默删除。新发现的未决事项追加到 §7。本文与[遗留事项](../self-evolution-open-items-2026-12-29-zh.md)的关系是：后者记录状态，本文记录处置顺序与理由；同一事项在两处出现时，以遗留事项的状态描述为准。
