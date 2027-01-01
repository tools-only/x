# 平台期逃逸能力：机制设计与现状勘察（2027-01-01，rev6）

日期：2027-01-01（Asia/Shanghai）。状态：**设计（rev6，待审核）**。
分支：`codeact` @ `2824afc`。工作树：`.claude/worktrees/codeact`。

本文是单一真值源，不另建重复文档（`development-workflow.md:47`）。

---

## 修订史

| 版本 | 主要变化 |
|---|---|
| rev1 | 判 A/B/C/D 环节「已有」，提出 G 轨与 σ 标定 |
| rev2 | 推翻两处：C-0；G 轨对象错位 + 默认不回滚，**整轨暂停** |
| rev3 | 发现 `role` 管线，提出「能力已建成但不可见」 |
| rev4 | 推翻 rev3 两个过强断言；新增 proxy 不得挂 `preflight`、C-0 无法靠取消跳过修复、H1–H4 |
| rev5 | 转向机制层：探测器机制；取消付费运行 |
| **rev6** | **推翻 rev5 两处**：①`when` 只驱动散文，探测器必须接**外层代码**而非 `when`（否则兜回散文提醒）；②真实轨迹确实存在（`/d/layered-harness/runs`，170 个）。**把「接线 + 孵化」从 P1 提进 P0**；恢复最终一次极小真跑作为验收 |
| **rev7** | **D1 已于 `badba36` 完成**。下级切片 [任务认知一致性与 CodeAct 外层的补齐方案](2027-01-01-cognition-continuity-and-codeact-completion-zh.md) **推翻本案三处前提**（更正 19–21）：①活路径压缩已关闭 → 「抗压缩」撤销立项；②`refuted_directions` 是两个同名物，B 项修错对象 → 降 P2；③E-5 改为提示词+护栏项。该切片另提出本案未列的两项最高性价比改动（A1/A2） |
| **rev7.1** | 对齐 `d09f33a`：**D4 亦已完成**。切片 rev2 **自我收窄一处**——D4 的回退分支让触发率熬过了单元边界清理，故「探测器在 afterSettle 不可见」应收窄为「`output` 丢失 ⇒ `ctx.signal()` 恒假」。新增 §A6 尾切保护（**该隐患今天已存在，非 A1/A2 引入**）。**§3.4「不新增宿主侧自动唤醒」维持不变**：唤醒源的剩余缺口（跨轮清理与策略归因）列为切片 §4.5 待裁决，倾向由 Agent 发布的编排代码调 `ctx.evolve()`，不动宿主默认值 |

---

## 0. 核心定义（用户给定，本文靶心）

> 自进化的核心是：**为 Agent 求解问题提供切实有效的 harness 能力提升**——方法论、编排、策略，以及输入、感知、认知等信息——从而帮助 Agent 推进问题解决；**尤其是在平台期、瓶颈阶段避免陷入局部优化，转而找到更优的解结构。**

两条派生要求：

- **机制不能悬空**：识别瓶颈、产出能力后，使用该能力推进任务应是**自然而然**的，不靠模型事后想起
- **不强制约束 Agent**：基于 Agent 的条件、环境与空间创造条件，而非加闸

---

## 1. 机制层诊断

### 1.1 产物契约允许只交一段话

闭环需要的五件东西**全部存在，但全是互不关联的可选字段**：

| 要素 | 现状 |
|---|---|
| 回应哪个观察 | `diagnostic_ref` — 可选、advisory、只认 `failure:` / `component:`（`host_pi.ts:6102`） |
| 能力本身 | 组件 body |
| 何时触发 | `when` 数值 DSL（**只驱动散文，见 1.3**）或 `role`（经 CodeAct 实际只 2 个可用） |
| 何时该伸手拿 | `use_when` — 散文，活路径 **0 命中** |
| 怎么判定有效 | `success_predicate` — 可选、自声明、默认 advisory |

五个都可选、互不绑定 → 回合必然退化成「写个组件 + 写段感想」。

### 1.2 Agent 写的观察没有消费端

宿主**每轮自动运行** Agent 写的 sensor / checker（`runRole`，`host_pi.ts:2355`），输出存进 `latestRoleOutputs`（按 `role:name` 键）。然后——

> `host_pi.ts:2379-2381` 注释原文：
> Nothing reads `done` or `violations` and the submission proceeds either way, so a checker's verdict is an observation, not a block or a rewrite of the action.

**没有任何东西读它。** 这是「悬空」的物理形态：不是能力没造出来，是造出来的观察没有消费端。

### 1.3 `when` 只驱动散文（rev6 核实，推翻 rev5 的 D1 设计）

`matchesWhen` 的**全部**消费者：

| 位置 | 作用 |
|---|---|
| `kernel_runtime.ts:298-299` | 过滤 `skill` / `prompt` |
| `kernel_runtime.ts:666-668` | 签名即 `matchedComponents(kind: "skill" \| "prompt", ...)` |
| `kernel_runtime.ts:967-973` | 把匹配到的 body **拼进 systemPrompt** |
| `host_pi.ts:6673-6674`、`host_serve.ts:1170` | 同上 |
| `host_pi.ts:6743`/`:6779` | 仅渲染注解 `[auto-mounted when=...]` |

**没有任何地方用 `when` 门控工具或可执行动作。** 加上 `@ctx.tool` 签名确实不收 `when`（`harness_ctx.py:142`）。

**后果**：若 D1 只做「`when` 支持 `signal:<name>`」，探测器响了之后自动挂载的仍然是一段 skill 散文——**兜一圈退回散文提醒**。rev5 §2.1 的示例两处都错，已废弃。

---

## 2. 核心机制设计（rev6 重写）

### 2.1 探测器：认知的可执行形态

Agent 用 `@ctx.tool(role="digest")` 写一个谓词，宿主每事件自动运行并记录：

```python
@ctx.tool(role="digest")
def search_converges_early(args):
    return {"fired": ..., "evidence": {...}}
```

词汇表性质由此改变：从**宿主定义的 6 个数值计数器**（`no_progress`、`invalid_streak`…）变为 **Agent 用 Python 写的任意谓词**。宿主只负责跑它、记它、计数它——不定义语义、不做判断。

**附带解决任务认知**：认知从「模型必须记住的东西」变成「宿主替它跑的代码」——条件再现就再触发，不依赖模型记性，也不依赖任何一份记录被完整送达。

> 原文此处用「不受上下文压缩影响」作论据，**该论据已作废**（更正 19：活路径压缩是关闭的）。论点不变，理由改为「认知被编译成可执行代码」，与压缩开关无关。

### 2.2 消费端必须是外层代码，不是 `when`

探测器输出接入 **WorkflowCtx ABI**：

```ts
signals(): Record<string, { fired: boolean; evidence?: Json; unit: number }>
signal(name: string): boolean
```

于是外层编排可以写成真正的控制流：

```ts
if (ctx.signal("search_converges_early")) {
  const cands = await Promise.all([
    ctx.runAgent(a, { isolatedWorkdir: true, seedFiles: [...] }),
    ctx.runAgent(b, { isolatedWorkdir: true, seedFiles: [...] }),
  ]);
  const best = await pickByCalibratedProxy(ctx, cands);   // 代理只作证据，不作门禁
  await ctx.deliver(best, "incubated_structure");
}
```

**已知依赖**：workflow 层只在 Agent 已发布 orchestration 时运行（C-0，§3.2）。所以这条路要求 Agent 先发布一个编排——这是一次正常的进化动作，且发布后的编排确实会执行。

### 2.3 为什么不是强制

不写探测器照样能发布组件；不发布编排照样能解题。差异来自**结构**而非规则：

- 带探测器 + 编排消费：条件满足时自动执行
- 不带：躺在库里等模型想起来

### 2.4 为什么后续使用是「自然而然」的

**探测器在任何能力存在之前就已经有用**——它把模糊直觉变成被计数的事实（「最近 5 个单元触发了 4 次」）。所以每一步单独都有回报，不需要被要求：

```
任务中察觉异常 → 写探测器（立刻得到计数事实）
              → 知道该造什么能力 → 造出来，由外层代码按信号调用
              → 条件再现时自动执行（无需回忆）
              → 触发率降了没有 = 反馈
```

### 2.5 反馈信号的替换（机制层要点）

端到端分数**慢且噪声大**——这正是 rev1 两次栽进 σ 与判决门的原因。而「这个探测器还触不触发」是**局部、快速、近乎无噪声**：不需要 σ、不需要配对运行、不需要判决门。

**换掉反馈信号，比调判决门重要一个量级。**

### 2.6 宿主要补的五件事

| # | 内容 | 成本 |
|---|---|---|
| 1 | **加宽观察面**。探测器现只能看到 `{raw, sequence, receipt}`，写不出有价值的判断。开放耗时分布、分项得分、结构 delta 等**量**——只给量，不给标签 | 中 |
| 2 | **`ctx.signals()` / `ctx.signal()` 进 WorkflowCtx ABI**，读 `latestRoleOutputs` | 小 |
| 3 | **孵化空间**：允许从非最优父代分叉并连续若干轮不交公测（§2.7） | 中 |
| 4 | **计触发次数**，前后窗口。**属 P0，理由见 §3.4** | 中（`friction_counts.ts` 是现成形状，但**在 tesla 分支，不在 codeact**） |
| 5 | **把触发次数回报给 Agent**。没有它，第 4 条的反馈看不见，且 §3.4 的唤醒路径没有依据 | 小 |

### 2.7 孵化空间（rev6 从 P1 提进 P0）

报警器响了、小黑屋能开，但**两者之间没有电线，且新结构没有熬过初期低分的空间**，就打不出突破。缺口具体是：

- `plateau_switch_after: 0`（`pi_algorithm.py:105`）使每轮绑死当前最优父代，**无法从非最优分支孵化**
- 没有「连续 N 轮只在本地跑、不交公测」的配额

两者都在**任务搜索层**，不在组件判决层（§7 的错位教训）。

**rev8 更正与落地（`ff0c36d`，用户 2027-01-01 拍板）**：上面把缺口写成「`plateau_switch_after` 是 0」，这是**写错了该动谁**。

- 那套机制不是没实现：`eval_state.py:2310 select_parent_for_submission` 在 `plateau_switch_after > 0` 且 `no_progress_streak` 到阈值时会轮换到非最优父代，类默认就是 2，是 `pi_algorithm.py:105` 覆盖成 0 的
- 但 `config/ablations/phase3_pure_meta.json` 的第一条 gate criterion 要求 A/B0/B1 三臂 `plateau_switches=0, keep_draft_releases=0`，`tools/audit_frontier_run.py` 实测这两个数。D3 的两个旋钮正好都被这条盖住
- 打开它等于**让宿主去做平台期逃逸**：既改臂的行为（§3.4 自己禁止的），又把变异授权从 agent 收回宿主，与双轴定位相反

**决定：只做 agent 侧，宿主那套保持关闭**，`pi_algorithm.py` 与 `phase3_pure_meta.json` 都不动。`ctx.incubations()` 给外层代码回放最近 8 轮隔离回合（所在单元、目录、seeded/wrote），隔离目录本就留在盘上、`seedFiles` 本就能从工作区读，所以「用上一轮产物接着孵」一直物理可行，缺的只是跨单元的记忆。**宿主不提供「距上次公测几轮」这种计数，也不设配额、不碰提交路径**——还要不要接着孵是程序自己的判断。

「连续 N 轮不交公测」因此不是一个宿主旋钮，而是外层代码拿 `incubations()` 与 `run_facts` 自己算得出的东西。

### 2.8 风险与边界

- 探测器是 Agent 写的代码、每事件都跑 → 需要界限（超时、失败降级、数量上限）
- **它不会让 Agent 自动想出更好的解结构**；「该换成什么」仍依赖解结构诊断与廉价试验
- 零件坟场风险**下降**：从不触发的探测器自明可删
- 可能写一个永远触发的探测器，但宿主不奖励触发、只记录；反馈看的是触发率**下降**

---

## 3. 现状勘察（已核实）

### 3.1 `role` 管线只部分可达

`TOOL_ROLES = ["digest","checker","preflight","sensor","invariant","probe","library"]`（`layered_orchestration_contract.ts:6`）

- **`@ctx.tool` 只接受 3 个**：`workspace_tool_ast.py:14`
- **`checker` 双重失效**：不在提交门禁过滤里（`host_pi.ts:7516` 只取 `preflight`/`invariant`），输出也无人读（§1.2）

| 角色 | `@ctx.tool` | 实际效果 |
|---|---|---|
| `digest` | ✅ | 每事件自动运行 |
| `preflight` | ✅ | 提交前自动运行，`ok!==true` 拦截提交 |
| `checker` | ✅ | **接受但从不生效** |
| 其余四个 | ❌ | 经 CodeAct 不可达 |

**代理评估不得挂 `preflight`**：旧算法族上拟合的代理天然误判跨盆地新结构，挂成硬拦截等于用旧范式的尺子否决新范式。`preflight` 只挂确定性的合法性与约束检查。

### 3.2 C-0：默认工作流不执行，且无法靠「取消跳过」修复

三入口全跳过：`solveStep`（`:4631`）、`afterSettle`（`:5420`）、`beforeSubmit`（`:7551`）；`kernel_runtime.ts:673` 对默认工作流不返回 `component`。

即使取消跳过也不生效：**400 字截断**（`:4709` 的 `slice(0,400)`，而实测 `PLAN_METHOD_FALLBACK` 516 字 + `WORKFLOW_ENTRY` 479 字 ≥1075 字，`plateauInstruction` 拼最后必被切光）；**`afterSettle` 丢参数**（`:5454` 的 evolve 不接任何参数）。

### 3.3 进化触发多层关闭

| 层 | 位置 | 状态 |
|---|---|---|
| 平台期/派生视图 | `pi_algorithm.py:105-107` | `plateau_switch_after: 0`、`emit_derived_ledger_views: False` |
| 派生账本渲染 | `:1945` | `if emit_derived:` |
| 按需评审 | `host_pi.ts:5373` | 默认 `unified` → **需求驱动评审永不触发** |
| pure_meta 模式 | `pi_extension.ts:644-655` | 未配 `periodic_every_n` 时为 `{ mode: "on_events", onEvents: [] }`——**事件列表为空，且不是 periodic** |

### 3.4 平台期如何唤醒 ADAPT（rev6 补，原缺口）

前表的后果是：**pure_meta 默认配置下宿主永远不会自己唤醒 ADAPT**——既无周期节律，事件列表又为空。

但这不是 bug，而是 pure_meta 的定义：**由 Agent 决定何时评审**。而它确实叫得醒：

- `request_evolution` 只在 `!options.evolutionEnabled || defaultEvoNow?.lockPeriodic` 时被拒（`host_pi.ts:6585`）
- **pure_meta 的两个分支都没有设 `lockPeriodic`**（`pi_extension.ts:644-655`），故该工具可用

**所以缺的不是唤醒机制，是让 Agent 知道该叫。** 这正是探测器触发计数的作用——「这个情况最近 5 个单元触发了 4 次」是一条可据以决定叫醒评审的事实。

因此：

- **不新增宿主侧自动唤醒**（那会违反宪法第五条，且破坏 pure_meta 的定义）
- **触发计数与回报（§2.6 第 4、5 条）必须在 P0**，否则唤醒路径没有依据，ADAPT 将持续睡死
- 不改 `onEvents`、不改 `reviewMode` 默认值——那会改变臂的行为

---

## 4. E 轨：结构候选的廉价试验

`consult(isolated_workdir)` 已有隔离目录、主目标只读、本地 `python_probe`（`:4197-4202`）。`2824afc` 已接上三处 `runAgent`。

**E-0（超时倒挂，优先）**：同步 **180s**（`pi_algorithm.py:725`）→ workflow **30s**（`:4698`）→ 内层 **240s**（`:4182`）。派一个内层候选，外层同步必先超时。

| 编号 | 问题 | 位置 |
|---|---|---|
| E-1 | 取消信号未透传 | `workflow_runtime.ts:307` 传入，`:4766/5443/7577` 丢弃 |
| E-2 | 内层失败仍报成功 | `:4197-4202` 丢 `termination_reason` |
| E-3 | 首轮无 consult 上下文 | `consultContext` 仅在 `:6666` 赋值 |
| E-4 | 内层用量不可归因 | `recordChildUsage`（`:4072`）不记 `via` |
| E-5 | 隔离工位只有 Python | 四工具，无编译、无 bash、无压测 |

---

## 5. 能力创造的工位（已拍板）

ADAPT 禁 `write`/`edit`/`bash`/`codemode`/jobs（`:1000`），整轮 120s，**隔离工作区在 ADAPT 被禁**（`:4032`）。

**拍板**：TASK（含隔离工位）负责全部工程探索与能力造物；ADAPT 收缩为只读的归因、策略调度、晋升与清理。**不扩充 `when` DSL**——探测器取代它。

---

## 6. 历史轨迹可用性（rev6 更正）

**rev5 说「真实轨迹不在仓库」是错的**（我只搜了 `/d/*run*` 这类模式，漏了目录）。实际：

| 位置 | 内容 |
|---|---|
| **`/d/layered-harness/runs/`** | **170 个运行目录**。仅扫前 40 个 `run_meta.json` 即见 `glm-5.3-flash` ×27、`deepseek-v4.1-flash` ×13。含 `jobshop-6a62e84-validation/`（12-28）、`ablation-core-20261230/`、`ablation-tesla-step1-20261227/`、ARC `az-qwen27b` 系列 |
| `evo-v{1,2,3}-real`（仓库内） | 只有 manifest/summary，原始 `.jsonl` 未入库 |
| `tmp/` 13 个运行 | 结构完整但全 `mock-model` |

**诊断阶段够用，一分钱不花。** 但历史轨迹里**没有**新加的探测器与修好的隔离工位，只能证明「旧版卡在哪」与「新管道单测通了」，**证明不了改完后真实模型会自发写探测器、拉隔离支线并突破平台期**——故最终验收仍需一次极小真跑（§9）。

---

## 7. G 轨：整体暂停

**错位一**：`_compute_structure_delta`（`harness_ctx.py:1324`，调用点 `:1579`）比的是**任务候选解代码**；TS 侧只渲染，不参与判决。而 `TrialController` 判的是 **harness 组件**。

**错位二**：默认 `advisory_trials: True`，无谓词时 `trial_controller.ts:495`/`:523` 只给建议性判决，**不改组件状态**。故「默认门 `absDelta > 0`（`:364`）杀死探索」只在 Agent **自愿声明谓词**时成立。

**真正的「不敢掉分」压力在任务搜索层**，见 §2.7。

---

## 8. 执行计划（rev6：把电线和孵化提进 P0）

### P0：接通一条完整电线

| 项 | 内容 | 依赖 |
|---|---|---|
| **T** | 轨迹分析：用 `/d/layered-harness/runs` 的真实轨迹摸清「以前为什么卡死」与「探测器需要哪些量」，产出 D2 的清单 | — |
| **D1** | ~~`ctx.signals()` / `ctx.signal()` 进 WorkflowCtx ABI，读 `latestRoleOutputs`（**不经 `when`**）~~ **已完成（`badba36`）**。三个口径坑待收口，见切片 §3.4 / C1 | — |
| **D2** | 观察面加宽——只给量，不给标签 | T |
| **D3** | **孵化空间**：非最优父代分叉 + 连续 N 轮不交公测的配额（任务搜索层） | — |
| **D4** | ~~**触发计数 + 回报给 Agent**（§2.6 第 4、5 条）。**从 P1 提进 P0**~~ **已完成（`d09f33a`）**：按单元（非按事件）计次 + 输入序号，经独立提示行回报，刻意熬过单元边界清理。**未从 tesla 移植 `friction_counts.ts`**，是另写的 `detectorFires` | — |
| **S1** | E-0 超时对齐 + E-1..E-4 + 假模型验收 | — |
| ~~**B**~~ | ~~解开 `refuted_directions` 2×80 截断（`host_pi_compact_dossier.ts:1021-1022`）~~ **降 P2：修错对象，见更正 20** | — |
| **A1/A2** | 切片新增、判为最高性价比：`tried`/`observations` 补 history；`tried` 移进 `TASK_OWNED_FIELDS`（ADAPT 默认不被唤醒，唯一在场者是 TASK）。见切片 §2.2、§4 | — |
| **M（薄）** | 只两件：①SDK/组件调用轻量日志；②隔离候选 hash ↔ 正式提交 hash 关联 | — |

**P0 的验收不是逐项通过，而是一条电线打通**：假模型下，探测器触发 → 计数可见 → 外层代码读到信号 → 派隔离候选 → 代理预筛 → 择优交付 → 触发率变化可读，整条链在测试里跑通。

### P1

`diagnostic_ref` 扩展、E-5 编译支持、代理保真度校准原语。

### 暂停

G 轨、σ 标定、强开默认工作流。

---

## 9. 验收

### 9.1 P0：假模型下的电线贯通（零花费）

见 §8。失败注入逐项验证。

### 9.2 最终：一次极小真跑（rev6 恢复）

历史轨迹证明不了「改完后真实模型会自发用这套机制」。故在电线贯通后，**挑 1 个曾经卡死的任务**做极小范围真跑对照。

**第一观察项（用户指定）：ADAPT 唤醒仍是一个「软循环」。** §3.4 论证了宿主不该自动唤醒，唤醒要靠 Agent 看见触发计数后自己调 `request_evolution`；但「看见 → 去叫」这一步在离线夹具里**根本测不出来**——假模型不会自发去叫。因此真跑要先看的不是分数，而是：

1. `Detector fires:` 行出现后，Agent 是否真的调了 `request_evolution`（或在 afterSettle 里 `ctx.evolve`）？
2. 若没有，是没看见、看见了不信、还是看见了不知道能叫？三者对应三种完全不同的修法（呈现位置 / 计数口径 / 工具可发现性）。

在这条观察拿到之前，不要把「平台期能自动唤醒评审」当成已具备的能力写进任何验收。

### 9.3 反事实：同前缀分叉 + H1–H4

**原设计的漏洞**：新结构或新认识一旦产出，中途摘掉组件无法撤销已获得的知识。**正确做法**是从该能力首次影响决策之前的同一前缀分叉重跑。

| 假设 | 内容 |
|---|---|
| **H1** | 能力被真实调用 |
| **H2** | 调用改变了决策 |
| **H3** | 决策改变带来跨盆地结构变更 |
| **H4** | 同前缀分叉对照中，有该能力一侧的进展/成本更优 |

`AGENTS.md:22` 认可 matched-prefix fork，但**全仓零实现**。**探测器机制让 H1/H2 近乎免费**：触发计数即 H1，绑定能力是否执行即 H2。

### 9.4 四条标尺

1. 先诊断再动手？2. 代理校准 + 隔离大改（且代理未作硬拦截）？3. 实战沉淀 + 优胜劣汰？4. 反事实按 9.3 而非中途摘除？

---

## 10. 明确不做

- **不强制 Agent**：探测器、`diagnostic_ref`、契约完整性都不设为发布门槛
- **不把探测器接到 `when` 上**（§1.3：会兜回散文）
- **不动 G 轨判决器**，不调 `min_delta`，σ 标定暂停
- **不把代理评估挂进 `preflight` 硬拦截**
- **不强开默认工作流**
- **不扩充 `when` 数值 DSL**
- **不由宿主做解结构诊断**：可以给「85% 失分集中在 2 个实例」，不能给「瓶颈在大实例处理」
- **不让 proxy 来源的结论进入判决**
- **P0 不建高层因果监控框架**
- 不新增 `registerTool`（保持 23），不改现有臂提示词字节
- 不把纯读改走 RPC（2026-12-31 已拍板）
- 不合并 `codeact` 回 `tesla-pure-meta`
- 不扩 `maxOps` / 30s 超时 / `maxPerUnit`，直到 S1 测出哪个先绑住

---

## 11. 本轮已落地的改动

| 提交 | 内容 | 验证 |
|---|---|---|
| `68efac9` | 同步四笔底座修复到 `codeact`；`f13e316` 手工移植 | 44/44 通过。**失败注入**：`hostOwnsSensorRoles` 翻 `false` 变红，翻回变绿 |
| `2824afc` | `runAgent` 透传 `readonlyVerify`/`isolatedWorkdir`/`seedFiles`；隔离回合对象原样返回 | 154/154 通过；tsc 43 错误与基线一致 |
| `badba36` | **D1**：探测器输出经 `ctx.signals()` / `ctx.signal()` 到达外层代码 | 179/179 |
| `d09f33a` | **D4**：按单元计触发次数，回报给程序（`fires`/`firedAt`）与提示词（`Detector fires:` 行） | 184/184 |
| `5e5a564` | afterSettle 取单元边界 prune **之前**的探测器快照 | 提交时无覆盖并写明；已由 `81f2660` 补上 |
| `81f2660` | afterSettle 改走 `activeWorkflow()` 而非进程内记名（见更正 #23）；补齐 settle 侧红绿测试 | 189/189；tsc 43 与基线一致；两处改动各自失败注入均变红 |

| `c618d87` | **E-0**：workflow 的生命周期 abort 接到内层回合（三个 `runAgent` handler 本来把 runtime 递来的 signal 丢了，给 consult 传 `undefined`）；sync 派发的两个入口改为从 180s RPC 天花板推导同一份预算 | 190/190；tsc 43。失败注入：只回退 solveStep 一处即变红，且耗时从 2.9s 跳到 5.5s——孤儿会话在熬那 5 秒排空上限 |
| `bfcd5dc` | **D2**：`run_facts` 进入每次 role 运行的 `args`——各条 streak、review_boundary、最近十个分数、各探测器自己的触发次数 | 190/190；tsc 43。`input_sequence` 用 `firedAt` 的时钟，注入 `continuity.unitId` 变红（1 对 7） |
| `ff0c36d` | **D3（只做 agent 侧）**：`ctx.incubations()` 回放最近 8 轮隔离回合（所在单元、目录、seeded/wrote），外层据此决定要不要接着孵 | 193/193；tsc 43。**在只含本笔改动的独立检出上验证**，因为另一会话当时在同样几个文件里有未提交工作 |
| `af7ae88` | **T 回头修 D2**：删掉 `small_positive_gain_streak`，改为按**全部收据**计的 `units` / `units_since_new_best` / `unscored_units` | 161/161；tsc 43。测试同时钉住两边：streak 冻在 3 而 `units_since_new_best` 继续走到 2 |

**T（轨迹分析）已做**，口径：`/d/layered-harness/runs` 里 63 个 `harness_pi` 目录、732 条收据、1262 条宿主计数器记录。它直接判了我 D2 的字段表——**那张表是读代码挑的，不是读数据挑的**，两项没撑住：

- `small_positive_gain_streak` **按构造就是死的**：只在「有效、非重复、带数值 `delta_vs_parent`」的收据上更新（732 条里 232 条），而 `delta_vs_parent` 是候选相对父代的**绝对差距**不是步进增量——9 个单元的冻结期里它每轮都读 0.1426，高于 0.05 的门，于是每轮清零。49 个有收据的运行里，它只在 2 个达到过自己阈值 2，有 29 个从头到尾没更新过一次
- `no_progress_streak` **恰恰在最该响的运行里是哑的**：`evaluateReceipt` 对未结算/无效/重复直接返回 `improved: undefined`（`task_signals.ts:133-139`），而 undefined 是「保持」；infra 错误整段跳过。**45% 的真实单元根本不动它**。`fe-energy-kt100` 有 100 个单元、后 90 个全是 `status: unknown`，收据自带的 streak 字段爬到 90，宿主计数器最高读到 1
- 10 个以 ≥5 单元停滞收尾的运行里，`units_since_new_best >= 8` 命中 9 个，`no_progress_streak >= 8` 只命中 5 个，且前者提前量多约一半

另外两条顺带查实、**本轮未改**：①宿主自己的 `progress_slowing` 触发器读的就是那个死变量、过的就是那道坏门（`host_pi.ts:5575`）；②`feedbackGroundingOf` 在 `:3512` 算出 `scored_units`/`rejected_or_error_units`/`executed_unscored_units`，`:5546` 调用后**丢掉**，没有任何一条路把它交给 agent。

**环境备忘**：测试须用 `node --experimental-transform-types --test`；类型检查在工作树根执行 `node ../../../node_modules/typescript/bin/tsc --noEmit -p tsconfig.harness.json`，基线 43 错误。**未补**：以上各笔都欠 `AGENTS.md:4` 的变更记录。

**共享工作树的一条操作教训**：`ff0c36d` 提交前，另一会话在 `host_pi.ts` / `workflow_abi.d.ts` / `workflow_runtime.ts` / `layered_orchestration_worker.ts` 四个文件里都有未提交改动，和我的混在一起。按内容把 hunk 拆开后**第一次拆错了**——`workflow_runtime.ts` 还 import 了对方的 `policyStateError`，跟着进了暂存区，只含我改动的那棵树 tsc 报 44 而不是 43。是「先把暂存树单独拉出来检」这一步抓到的。以后在这棵树上提交，只要共享文件有他人改动，就必须过这一关，不能只看合并态的绿。

**实现中发现的一处摩擦（未改，记录备查）**：`SignalView.output` 类型是 `Json`，因此工作流里直接写 `s.output.fired` **过不了发布门的类型检查**（`reflect_component` 回 `TS2339`）。这正是 `ctx.signal(name)` 存在的理由，读「是否触发」应走它；要读探测器的其他字段则需按常规 JSON 收窄。**不打算再加一个 `fired` 字段**——同一个问题两种问法，与 `AGENTS.md:6`「先比较简化与复用」相冲。

---

## 12. 更正记录

| # | 错误 | 更正 |
|---|---|---|
| 1 | 「全仓没有真实 provider 证据」 | 过头 |
| 2 | 四桶账本「主要缺视图」 | 错，归因与耗时都要补记录 |
| 3 | 把双层探针归为「非核心」停掉 | 停错了 |
| 4 | σ/`min_delta` 是核心 | 两次错，第二次还把方向搞反 |
| 5 | C 环节「已有」 | C-0 |
| 6 | D 环节「已有」 | 过宽 |
| 7 | `unused_shown` 可测 SDK 读取 | 它是组件级，且不在 codeact |
| 8 | G 轨用解代码分类去判组件 | 对象错位 |
| 9 | 建议合 `codeact` 回 tesla | 与既定决策冲突 |
| 10 | 提议新建 `beforeStep` 钩子 | 不存在也不需要 |
| 11 | 「转化终点是 `role`、零成本」 | 过强，只通 2 个 |
| 12 | 「主要问题只是不可见」 | 跳步 |
| 13 | C-0 可靠取消跳过修复 | 不能 |
| 14 | 「契约原子化、缺契约即拒绝」 | 那是强制约束 |
| 15 | **探测器接 `when`** | **`when` 只驱动 skill/prompt 散文注入，接上去会兜回散文提醒。必须接外层代码 `ctx.signals()`** |
| 16 | **「真实轨迹不在仓库」** | **错。`/d/layered-harness/runs` 有 170 个，含 `glm-5.3-flash`/`deepseek-v4.1-flash` 真实运行** |
| 17 | **P0 只修报警器与小黑屋** | **两者之间没有电线，孵化空间在 P1 → 打不出突破。已把 D1 消费端与 D3 孵化提进 P0** |
| 18 | **查出「进化触发多层关闭」却没排如何唤醒** | **§3.4 补：pure_meta 默认 `onEvents: []` 且非 periodic，宿主永不自动唤醒——这是定义而非 bug。`request_evolution` 可用（两分支均未设 `lockPeriodic`），故缺的是让 Agent 知道该叫。触发计数（D4）因此必须在 P0** |
| 19 | **把「跨轮压缩后认知连续性」当作待封口的缺口** | **活路径压缩是关闭的**：`pi_algorithm.py:2485` 写 `{"compaction": {"enabled": False}}`，`host_pi.ts` 不 import `semantic_compaction.ts`（`anchors()` 唯一消费者挂在旧路线 `host_serve.ts`）。认知靠每轮从 `task-state.json` 重建状态块，故要补的是**那份记录本身的覆盖语义与尾切**，不是抗压缩锚点。见切片 §1.1、§2.2 |
| 20 | **P0 的 B 项「解开 `refuted_directions` 2×80 截断」** | **同名两义，修错了对象**。被 `host_pi_compact_dossier.ts:1021-1023` 砍的是 FactLedger 派生的那个（`kind==="refuted"` 的事实），且只在整份 dossier 超预算时触发；Agent 自己经 `ctx.log_experiment` 写的那份**本就是结构化对象**（`experiment_ledger.ts:100`），走另一条路。**B 项降 P2**；真问题是 TS/Python 两侧键名不一致 + 与官方账本无 id 关联。见切片 §1.2 |
| 21 | **E-5「隔离工位只有 Python，C++/系统优化类任务直接哑火」** | **归类错了**。`python_probe` 是裸 `spawn(python, ["-"])`（`host_pi.ts:78-79`），不带 `-I`、继承 `process.env`，从中 `subprocess` 调编译器可达。故 E-5 不是工程工位项，而是**提示词 + 产物/超时护栏项**，优先级下调。见切片 §1.3 |
| 22 | **（本轮实现中发现，随即自我更正）把 `loopComponentName` 当成「第二道门」** | afterSettle 与 `workflow_schedule` 共用门 `orchestration && isWorkflowSource(...)`，`orchestration` 源自 `loopComponentName`（`:5296`）。三次搭夹具都没能让它有值，我据此一度判为 C-0 之外的第二道门——**这是过度推断**。`:6479`/`:6482` 表明任何 orchestration 发布（未退役）都会设它，无额外条件，故真实路径大概率正常，问题出在我的夹具且未定位。**仍然成立的事实**：`5e5a564`（afterSettle 取 prune 前快照）因此没有测试覆盖，提交信息已写明。**尾句「真实路径大概率正常」仍是错的，见 #23** |
| 23 | **（用户更正 #22，已核实）「真实路径大概率正常，问题只在我的夹具」** | **又错，且错在更保守的方向**。`loopComponentName` 的四个写点（`:5293`/`:6460`/`:6479`/`:6482`）全在进程内，**从磁盘恢复时不初始化**；而 solveStep 取工作流走的是 `system.activeWorkflow()`（`:4682`），与它无关。于是只要组件库跨会话带过来、而本轮没再发生一次 reflect 发布，**工作流照常给每个单元备课，却永远等不到 afterSettle，连 `workflow_schedule` 证据都不写**。`81f2660` 改为记名为空时回落到真正被派发的那个对象，并补齐 `5e5a564` 欠的红绿测试：两处改动各自回退都变红 |
| 24 | **D3「缺口就是 `plateau_switch_after: 0`」** | **该动的对象错了**。那套非最优父代轮换在 `eval_state.py:2310` 是完整实现的（类默认 2），而 `phase3_pure_meta.json` 的首条 gate criterion 要求 A/B0/B1 的 `plateau_switches=0`、`keep_draft_releases=0`，`audit_frontier_run.py` 实测。打开它既改臂的行为又把变异授权收回宿主。已拍板只做 agent 侧（`ff0c36d`），见 §2.7 rev8 |
| 25 | **E-0「三个超时数字倒挂」** | **说浅了，真正的断点是取消没接上**。`executeWorkflow` 把 `lifecycle.signal` 作为第二参数递给 `runAgent` handler，`consult` 第三参数也本就收 `AbortSignal`——但三个 handler 都写成 `async opts =>`，把它丢了。于是入口超时后 abort 发出去没人理，5 秒排空上限一弹就返回，内层顶着自己 240s 的预算变成孤儿，继续往共享运行状态里写，正是那段排空注释明令禁止的事。数字也确实要改，但得先让 deadline 真的管得住内层，否则对齐数字只是换一种孤儿（`c618d87`） |

---

## A. 未来目标：策略算法层（rev6 附录，非本轮范围）

### A.1 已核实的缺口

全词搜索 `map-elites|niche|speciation|hypervolume|thompson|ucb|successive.halving|multi.armed|bandit|pareto.front`，覆盖 `packages/` 与 `integrations/`——**零命中**。当前实际跑的是：

| 层面 | 实际算法 | 证据 |
|---|---|---|
| 任务解空间搜索 | **单线最优父代贪心爬坡** | 父代默认 `'best'`（`pi_algorithm.py:1997`）；`plateau_switch_after: 0`（`:105`）关掉轮换；`pareto_tags` **只展示不采样**（`:1330-1333` 打标、`:1437-1438` 挑出 `fast_high`/`distinct_branch` 供渲染、`:1888` 进 snapshot，不参与选择） |
| 进化触发与调度 | 固定周期 + 计数器状态机 | `periodicEveryN` / 冷却 / 退避 |
| 变异与层级控制 | LLM 自由发挥 + **一条**硬编码规则 | `MWLE escalate_higher`（`host_pi.ts:6166-6175`，且需 `enforceEscalationGuard === true`） |
| 能力选择与信用分配 | 3 轮窗口比 `max(score)`，默认 advisory 不生效 | `trial_controller.ts:452-476`、`:495`/`:523` |

**定性**：已建成的是「自进化操作系统」，其上没有装「搜索与进化算法内核」，隐含地赌 LLM 临场充当搜索算法。而 LLM 是强变异算子、弱全局调度器——在多峰地形上天然会坍塌到当前最高分附近做安全微调。

### A.2 四类候选算法（全部领域无关，不违背 Pure Meta）

1. **质量-多样性归档 + 物种隔离**（MAP-Elites / NEAT 式）：按通用行为维（耗时、代码量、AST 结构聚类、各子实例集上的专才）维护生态位，只在同生态位内竞争。解决「新算法族初期 85 分被 99.05 立刻淘汰」。
2. **探索-利用调度 + 多保真淘汰**（UCB / Thompson + Successive Halving）：分支优先级 = 近期斜率 + `c·sqrt(ln N / n_b)`；隔离预筛起 K 个候选逐级减半，只把 Top 1–2 送昂贵公测。
3. **带不确定性的代理采集函数**：代理输出 `ŷ` 与 `σ`（由与校准集的结构距离估计），按 `ŷ + β·σ` 放行。局部微调需 `ŷ` 明确超越；跨盆地新结构因信息增益大而获探索配额。**根治「旧算法族拟合的代理误杀新结构」。**
4. **元层策略选择 + 双尺度信用分配**：状态向量（停滞长度、预算比、探测器触发率、生态位覆盖熵）× 策略臂（精修/岛屿孵化/难例专攻/代理重校准），快奖励用触发率下降与代理保序率，慢奖励用**帕累托前沿超体积扩张**而非单一最高分。

### A.3 设计原则：默认算法打底 + 算法本身可被进化

三者取其中：

- ❌ **完全无算法**（现状）→ 平台期必然退化回单线贪心
- ❌ **算法写死在宿主黑盒**→ 违背宪法第四、五条与 Pure Meta
- ✅ **把四类算法写成极简、可读、可执行的默认外层 Policy 代码**：下限是从第 1 轮起就跑多样性探索 + 多保真筛选；上限是**策略本身就是 CodeAct 代码，Agent 可以改写、变异、进化它**

宿主只提供**数据结构与执行原语**：生态位归档表、分支统计、隔离工位、探测器信号流。

### A.4 为什么本轮 P0 是它的前置（不是两件事）

| 算法需要 | 由哪个 P0 件提供 |
|---|---|
| 策略代码能运行 | C-0 的处置（workflow 层可达） |
| 按信号分支 | **D1** `ctx.signals()` |
| UCB 要算的分支统计 | **D2** 观察面 + **D4** 计数 |
| Successive Halving 的 K 路隔离试验 | **S1**（E-0..E-4） |
| 新生态位活过初期低分 | **D3** 孵化空间 |

**五项 P0 件正好是四类算法各自缺的底座。** 所以顺序不是「先做工程再做算法」，而是**先把算法要踩的地面铺好**。

---

## 13. 证据层级声明

| 证据层级 | 状态 | Provider / environment | 产物及结论边界 |
| --- | --- | --- | --- |
| 功能正确 | 部分通过 | mock-model，Windows | `68efac9`/`2824afc` 共 198 项通过；tsc 43 错误与基线一致 |
| 全链路可达 | 未验证 | — | 探测器输出无消费端；默认工作流活路径从未执行 |
| 自主采用 | 未验证 | — | 待 T 从真实轨迹核查是否有人写过 sensor/checker |
| 净收益 | 未验证 | — | 无同前缀分叉；最终需 §9.2 的极小真跑 |

---

## 14. 待裁决

1. **T 的切入点**：`/d/layered-harness/runs` 有 170 个，优先看哪几个？（建议 `jobshop-*` 与 `ablation-core-20261230`）
2. **`checker` 死角色**：修为真正参与门禁，还是从 `@ctx.tool` 白名单移除以免误导？
3. **D3 孵化配额的形状**：连续几轮免公测、从哪些父代可分叉。
4. **C-0 的替代送达路径**：接受「等 Agent 自己发布编排」，还是另找通道？
