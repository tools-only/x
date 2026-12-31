# 自进化系统架构审查（2026-12-29）

**性质：** 开发期审查记录，不是能力声明，也不是变更记录。禁止注入任务上下文；本文含具体任务名（SHA-256、JobShop、poker），按[设计宪法](SELF_EVOLVING_AGENT_CONSTITUTION.md)第十条之一，这类内容不得进入运行时提示、组件示例或测试期望。

**审查对象：** 分支 `tesla-pure-meta`，基线 `4bf53e0`。依据[设计宪法](SELF_EVOLVING_AGENT_CONSTITUTION.md) 2.2 与[开发宪法](development-workflow.md)。

**前提：** 本项目做的是**单任务 session 内的在线自进化**。宪法术语节明确区分："同一个任务内形成的工作架构可以是有效的动态组织。若要声称形成了跨任务可复用的自我进化，还需另验后续采用与效果。" 因此 `<runDir>/components/` 的运行域作用域是设计意图，**不作为缺陷记录**。

## 0. 方法与证据等级

本文发现分三档标注：

- **★ 已核实** —— 审查者直接读取代码确认，含推导链。
- **○ 引用报告** —— 由子代理静态审计给出并附 file:line，审查者未逐条复核。
- **◇ 推断** —— 由已核实事实推导，但未在运行中观察。

**未审范围（必须记录）：** 单元边界 / 结算 / 调度轴（`unit_settlement.ts`、`policy_engine.ts`、`default_policy.ts`、`control_plane.ts`、`host_pi_tool_time.ts`、`legacy_review_policy.ts`、`domain_adapter.ts`，以及 `host_pi.ts:5090-5340` 的调度判定）的系统审计被安全分类器中断，**无产出**。宪法第四条与第五章"提交节奏绕过审视边界"所规定的验收标准在该轴上**状态未知**，不得视为通过。

*2026-12-29 补记：* 该轴上已有一条针对性核实的缺陷，见 §4.0——由真实运行复盘提供的现象（`periodic_every_n=3` 实际表现为 `adapt_every=1`）反查得到。这不改变该轴整体未审的状态。

全部结论来自静态阅读，未运行任何真实实验。

## 1. 两个必须先确立的前提

### 1.1 存在两条 Frontier 驱动路径，活的是 Pi 路径 ★

- 活路径：`run_core_ablations.py:121` 设 `algorithm.name=cognitive_pi`，`integrations/frontier_engineering/__main__.py:8` 导入 `CognitivePiAlgorithm` → `pi_algorithm.py` → Pi CLI → `pi_extension.ts:688 installPiHost` → **`host_pi.ts`**。
- 另一条：`algorithm.py:24,112` → `runtime.ts --serve` → **`host_serve.ts`**（`frontier_adapter.ts:2` 导入其 `ServeRequest`）。

**审计发现必须据此分流。** 下文凡标注 `host_serve.ts` 的条目不在主实验链路上。

### 1.2 活路径上压缩是关闭的 ★

`pi_algorithm.py:2478` 向 Pi agent 目录写入 `settings.json = {"compaction": {"enabled": false}}`；`host_pi.ts` 自身无压缩钩子。

**后果：** [延后事项 D](deferred-research-todos.md#d-压缩后的认知连续性)（压缩后认知连续性）追踪两月有余，**在 Frontier 臂上从未被执行**。`rolling_summary.ts`、`context_compiler.ts` 这套机器在主实验配置下不运转。需先做方向裁决：要么 D 节换臂验证，要么承认配置与研究问题自相矛盾。

## 2. 头号发现：声明成功谓词在当前实现下是有害的

宪法第五条要求 Agent 为每项进入验证窗口的改变声明成功谓词。三个独立缺陷叠加，使照做的 Agent 必然受罚。

### 2.1 ★ `threshold` 被同时当作比较锚点与最小增量

`trial_controller.ts:261` 取 `minAbs = predicate.threshold ?? 0`；而 `:211`（`compare:"window_end"`）、`:231`（`valid_rate`）、`:234`（`failures`）、`:237`（`interventions`）又把 `threshold` 当作 `anchor`。两个角色同时生效时要求翻倍或变为不可能：

| 谓词 | `absOk` 实际要求 | 可满足 |
|---|---|---|
| `failures` + `decrease` | `observed < 0`（observed 是非负计数和） | **永不** |
| `valid_rate` + `increase` | `observed > 2×threshold`；缺省 threshold 时 `observed > 1` | **永不** |
| `score`/`metrics:*` + `compare:"window_end"` + `increase` | `observed > 2×threshold` | 几乎不 |
| `interventions` + `increase`（threshold=1） | `observed > 2`，即至少 3 次 | 与字面意思差 2 |

`:108-110` 的校验器**主动把 Agent 导向坏分支**：metric 为 `failures` 时报错要求使用 `decrease` 或 `at_most`，而 `decrease` 恒假。

**正确分支：** `at_least`/`at_most`（`:268-279`，`target = threshold ?? anchor` 直接比较，不双算）；以及 `score`/`metrics:*`/`breakdown:*` 走缺省 `vs_baseline`（`:194-195`，anchor 为基线、threshold 为最小增量，语义正确）。

根因：`compare` 对 `valid_rate`/`failures`/`interventions` 完全无效（这三者 anchor 恒等于 threshold），`compare: vs_best` 对 `metrics:*` 被忽略。

### 2.2 ★ 证据不足被判为失败

`:258` 的初始 `reason = "insufficient_authoritative_observations"`、`satisfied` 初始 `false`；`:397-399` 在窗口耗尽时 `verdict = satisfied ? "promoted" : "rolled_back"`。**"没看够"与"看了但不达标"产出同一结论。** 首个单元无基线时 anchor 为 null，直接走这条路。

### 2.3 ★ 声明谓词使组件先暗一个单元

- `kernel_runtime.ts:348`：带 `success_predicate` 或 automatic 的组件发布即进 `pending`。
- `:242-243` 的 `live()` 过滤掉 `pending` 中的组件。
- `live()` 供给 `:313 bounds()`、`:321/:335 effective` 策略、`:250 buildWorkflowSnapshot`、`:317-319 inherit()`。
- `activate()`（`:277-310`）排空 `pending`，但在 host_pi 中**只由 `system.close()` 调用**（`host_pi.ts:4687`，即单元结算时）；`toolsCompleted`（`:770-771`）这条路径 host_pi 未使用。

**时序：** 审视时发布 → 整个下一单元不在 `live()` → 再下一单元才可用。8 单元、间隔 4 的配置下，第 4 单元审视发布的组件第 6 单元才生效；第 8 单元审视发布的永不 activate。

**附带的视图分歧（违反第八条）：** `syncCapabilities()`（`:245`）用 `store.list()`，`bounds()` 用 `live()`。能力表里组件已在列且 `status` 照常，执行面却没有。宪法第八条要求"修改尚未生效时，结果和自身视图必须明确标记"——无标记。

**细分：** `.harness_tools/<name>.py` 的 import 路径走 `lineageFor` 全谱系查找（`host_pi.ts:1671`），不经 `live()` 过滤，Python/bash 内 import 不受影响。仅原生工具挂载与声明式策略受此门控。

### 2.4 合成后果 ◇

Agent 按宪法声明谓词 → 组件暗一个单元 → 窗口内观测不足或谓词数学上不可满足 → `rolled_back` → `trial_controller.ts:409-411` 恢复父版本或退役，该 body hash 此后被拒。

**不声明谓词反而让组件立即生效且永不回滚**（`kernel_runtime.ts:348` 不进 pending，也不建窗口）。机制对"遵守宪法"施加净惩罚。这足以解释为何所有真实运行从未出现被保留并复用的组件。

## 3. 活路径上的宪法实现违背

### 3.1 ★ 零类别被抑制（第四条明文）

`diagnostic_snapshot.ts:171` 的 `.filter(([, count]) => Number(count) > 0)`，且 `:172` 在全零时返回空字符串。该块经 `host_pi.ts:6459 renderDiagnosticSummary` 进入每个 TASK 提示。

宪法第四条要求"按固定结构列出全部事实类别（**取值为零的类别也列出**），不筛选、不排序、不标注异常"。此处宿主做了筛选；全零时整块消失，Agent 无法区分"当前无摩擦"与"诊断未交付"。十个类别中"零重复动作"恰是判断自身是否在重复劳动的必要对照。

同一模式的其他实例 ○：`host_pi_compact_dossier.ts:11-29,864`（删除空的 `open_findings`/`failures`/`components`）、`:1051-1060`（压力下最先删 `objective_facts`，含零值）、`world_state.ts`（空类别整体省略）。

### 3.2 ○ 宿主诊断与排序泄漏（第四条、第五章"运行时诊断冒充 Meta"）

| 位置 | 宿主行为 |
|---|---|
| `host_pi_compact_dossier.ts:99-108` | 按阈值贴 `failing` / `read_only_unused` / `no_action_effect` 标签 |
| `:524-529` | 直接给出 "low layers saturated; prioritize recommended_layers" 建议 |
| `:346-363` | 阈值触发的跨轨告警 |
| `:246-252` | 对重复操作、慢调用、工具总量排序后截断 |
| `:1062-1069` | 宿主优先级列表决定压力下丢弃哪些段 |
| `:657-658` | 只显示非 `supported`/`ok` 的检查 |
| `experiment_ledger.ts:643-651,827-843` | 给缓存条目打分取 top 3，并把 refuted 方向排最后——**反例最先被丢弃** |
| `continuity_state.ts:110-112` | Agent 未声明顺序时的宿主默认 kind 排序 |
| `diagnostic_snapshot.ts:108-115` | 归类 "hardened" / "prose only" / "churning" |

### 3.3 ○ 排序旋钮同时是过滤器

`continuity_state.ts:137-139`：`factPriorityOrder` 不只决定顺序，还决定**包含哪些 kind**。Agent 一旦声明顺序，未列入的类别被整类排除。这既违反第四条（不筛选），也让一次排序动作产生 Agent 未预期的副作用。

## 4. 进化核心的实现缺陷

### 4.0 ★ 周期调度静默回落为每轮审视（有真实运行现象佐证）

> **状态（2026-12-29）**：已修复并通过回归测试，以下行号对应修复前的 `4bf53e0`。证据见[遗留事项](self-evolution-open-items-2026-12-29-zh.md) A1、A2。

**现象**：真实运行复盘记录，配置 `periodic_every_n=3`，实际表现为 `adapt_every=1`，白烧约 21% token。

**根因链（逐条静态核实）**：

1. `pi_extension.ts:642-648`——pure_meta 配 `periodic_every_n` 得到 `{mode:"periodic", everyNUnits:N}`，**不带 `lockPeriodic`**；`lockPeriodic: true` 只设在 `:638` 的 `periodic_adaptation` 臂。
2. `host_pi.ts:5097-5098`——周期覆盖要求 `(!orchestration || isWorkflowSource(orchestration.body))`；`isWorkflowSource`（`layered_orchestration_contract.ts:8`）要求正文以 `// workflow-ts-v1` 开头。
3. **Agent 一旦发布声明式 `{"controls":{...}}` orchestration**（pure meta ADAPT 提示词中列在第一位的格式），条件失败 → `policy.adapt_every` 不被改写 → 保留 `legacy_review_policy.ts:9` 的缺省 **`{adapt_every: 1, adapt_on_failure: true}`**。
4. `host_pi.ts:5134-5141`——orchestration 存在 → `hasExplicitDeclarativeAdaptEvery` 为 false（controls-only 正文无 `adapt_every`）→ `mode` 为 `"periodic"`，不匹配 `:5137` 的 `on_events` 分支 → 落到 `:5140` 的 `due = (boundary % 1 === 0) || (true && failed)` → **每边界审视 + 失败即审视**。

`:5095-5096` 的注释表明此类缺陷已被意识到，但补丁（`hasExplicitDeclarativeAdaptEvery`，`:5135/:5137`）只覆盖 `on_events` 路径，**periodic 路径漏网**。

**严重度**：这是一条偏倚缺陷且会自我放大——每单元审视推高 meta 开销，`evolution_economics.ts:240-245` 的回报门又在平台期把后续审视压死。它同时解释了两种相反的观测：早期 pilot 的 `adapt_due=0` 与后期运行的审视过频。

**设计层面**：守卫条件本身需要修正而非补分支。一个 controls-only 的声明式正文**对调度未提出任何主张**，不应被授予调度所有权。判据应为"该正文是否显式声明了调度"，而非"该正文是否为 workflow 格式"。

### 4.1 ★ 修订可能完全不生效

`kernel_runtime.ts:642`（及 `:326`、`host_pi.ts:4823-4825`）用 `live().at(-1)` 选活跃 workflow/policy。组件存储的 `heads` 是 `Map<"kind/name", version>`（`arc_layered_components.ts:205`，构造时由 `:214` 从 `HEAD.json` 以 `Object.entries` 装载）。**JS `Map` 对已存在 key 执行 `set` 不改变其位置**，故顺序是各名字的首次插入序，不是修订新近度。

先发布 A 再发布 B，之后修订 A 至 v2 → `.at(-1)` 仍为 B。**发布报告成功，后续轮次运行的是另一个组件。** `host_serve.ts:802,2061` 用 `.find`，取最旧——两条路径方向相反。

### 4.2 ○ 修订的第二条静默失败路径

`evolution_gate.ts:158-161,203,213-216` 的 `revise` 不继承当前版本：`verify` 与 `when` 被丢弃、`summary` 变空串（无 summary 的 skill 修订抛错）、`scope` 退回 `run`、`layer` 重置为载体缺省。改 `method_loop` 一行即移除其触发条件，于是不再挂载。`:335-338` 忽略 `summary`，只改摘要的修订返回 `unchanged` 并丢失。

### 4.3 ○ 写对的 checker 必被 dry-run 拒绝

`dry_run_verifier.ts:164,195` 对 invariant 类角色（含 `checker`）要求 `output.ok === true`；`host_pi.ts:5656,5852` 规定 checker 返回 `{done: bool}`；dry-run 在 `host_pi.ts:378` 默认开启。一旦存在带产物的历史有效样本，正确的 checker 被判为 false positive。

### 4.4 ○ 散文一行 "When:" 即可废掉 prompt/skill

`arc_layered_components.ts:640` 从正文任意匹配 `^\s*#?\s*when:` 的行提取 `when`，不校验；`world_state.ts:292` 的 `matchesWhen` 对散文返回 false；`host_pi.ts:6197` 排除任何带 `when` 的 prompt。发布照常报成功。该 `when` 还挫败 `evolution_gate.ts:337` 的 unchanged 检查，使同内容重复发布产生新版本。

### 4.5 ○ 一条 trial 轨道装不下多个发布

`trial_controller.ts:295-300,316-318`：memory、skill、subagent 共用 `other` 轨。同批次内后一 activation 顶掉前一（`kernel_runtime.ts:293-306`）。v2 窗口期内修订为 v3，会让 v2 成为回滚父版本——**坏的 v2 可在从未被评估的情况下被恢复**。`evolution_gate.ts:371-373` 给每次发布都写 lineage `trial`，拿不到轨道者永久停留该状态。

### 4.6 ○ 其余（按严重度）

- **verdict 写了但未回滚**：`trial_controller.ts:406` 写 verdict，`:409` 仅在 head 的 version+hash 仍匹配时才恢复（`:450-456` 同）。head 可在不 supersede trial 的情况下移动（不进 `pending` 的修订；`host_pi.ts:5858` 的直接 `reflect("retire")`）。结果：新版本留活、旧 hash 被禁、`host_pi.ts:4718-4731` 仍按"已回滚"惩罚该层。★ 该分支的条件判断已核实。
- **基础设施故障与重复可回滚好组件**：`kernel_runtime.ts:836-842` 不向 trial 转发 `infraError`/`duplicate`；`trial_controller.ts:372,422` 下两次此类 evaluator-provenance 无效即触发回滚，且计入谓词窗口。`noisy` 被转发但从不读取。
- **trial 假定分数越高越好**：`trial_controller.ts:420-421`、`kernel_runtime.ts:289` 用 max，而 task signals 支持 `score_direction: "min"`。最小化任务上改进读作退步。★ 已关（2026-12-31，行号对应修复前的 `226d841`）：核实后后果有两种而非一种——无谓词的 advisory 报告（`buildProvisionalComparison`）把最小化的改进读作退步，而 `compare:"vs_best"` + `direction:"decrease"` 把锚点钉在最差分上、令谓词恒真（橡皮图章）；默认的 `vs_baseline` 本身对最小化是正确的。全仓无任何生产者写 `score_direction`，故删去 `deriveScoreProgress` 中这个唯一读取点，使"越高越好"成为单一约定。支持最小化须从 trial 锚点起步，而不是再加一个与锚点背离的读者。
- **`dormant` 实际不可逆**：`unused` 计数按名字而非版本（`:473-485`）；`resetUnused` 只对带 role 项调用（`kernel_runtime.ts:346-347`）而那些项从不计数（`:865`）；注入不算使用（`:867-870`），故每单元被注入的自动挂载 skill 可变 dormant。
- **回报门可能永久关闭**：`evolution_economics.ts:240-245,343-345` 把每单元 `relative_progress` 都算作"进化收益"，无论是否真有进化。平台期把 `gStep` 压向 0 而样本数继续涨 → `no_progress` 审视恰在最需要时被跳过。
- **context-tax 降级在修订后粘滞**：`evolution_economics.ts:279-285,335-337` 按 `kind/name` 键降级且只由使用清除；`host_pi.ts:6203-6208` 移出注入，`:6253` 使其不入按需索引——Agent 无从发现以便使用。
- **抛异常的不变式算作通过**：`workflow_runtime.ts:128-132` 只在 `r.ok && v.ok === false` 记失败。守卫抛错或不可用时草稿照交。★ 部分已关（2026-12-31）：同一判据下"裁决缺席"（返回 `{}`）此前也被读作通过，现已对齐 `host_pi` 原生守卫的 `ok === true`；并修掉该分支自身的崩溃——`invariant_failed` 返回把 `error: undefined` 带进 worker 的严格 JSON 拷贝（`layered_orchestration_worker.ts:202`），而 `r.ok &&` 保证它恒为 undefined，故护栏真正阻断提交的那一刻必崩，此前零测试覆盖。抛错/不可用**仍不否决**：那是 `kernel_workflow_runtime` 的 fault-tolerance 用例刻意固化的决定（一个抖动的不变式不应卡死整轮），是否改为 fail-closed 仍待定，改则须同时处理"如何让模型知道自己的不变式坏了"（目前只进 `ops`）。
- **一条被证伪的 memory 压制 `no_progress` 进化**：`workflow_runtime.ts:199-200` 中 `contradictions > 0` 优先于 `no_progress`，而 `contradiction` 不在 `evolveOn`（`:96`）。
- **workflow op 预算不可执行**：`:275-277` 返回超预算调用而不记录，使 `:420,442,464` 的检查永不为真；`ops` 仅在完成后增长（`:319`），`Promise.all` 完全绕过。
- **层归因静默丢失**：`evolution_policy.ts:305` 每次新审视覆盖 `pending`；`:268` 在无关回滚被奖励时清空；`:233` 可能什么都没应用而 `:339-346` 仍报 `settled: true`。
- **验证状态可无验证而获得或清除**：`evolution_gate.ts:220-224` 配合 `kernel_runtime.ts:190-195`，工具的 dry-run 证明可把新 memory 标为 `confirmed` 而 checker 从未见过该 memory 文本；`:335-338,368-370` 重复发布同内容的 contradicted memory 会产生 `active` 版本且抹掉反例。
- **"最近"分数趋势显示最旧三条且逆序**：`experiment_ledger.ts:379-389` 前向扫描取三条后 reverse。改进中的 1,2,3…9 被展示为 `3->2->1`。
- **发布先于 trial**：`kernel_runtime.ts:345-351` 先提交 head 再持久化 `pending`，其间崩溃留下活着且永不被 trial 的组件。
- **已结束的 trial 槽每次结算重复处理**（host_serve 路径）：`host_serve.ts:783-795` 遍历所有非 `trial` 槽且从不清除。

### 4.7 ○ 死面（声明但无写者或无读者）

`workflow_trial.ts` 整体无宿主配置（其 `:80-83` 永不拒绝，`expectedScore` 从不读取）；状态 `quarantined`、`variant_broken` 与 lineage verdict `rejected` 从无写者；`applyChangesPartial`、`kernel_runtime.ts:877-913` 的 `options.host` 块、`reclassifyTaskWaste`、`recordRefinement` 无仓内调用者；`evolution_policy.ts:364,379` 的 `window_reverted` 永不为真。

## 5. 事实交付的系统性缺陷（活路径，○）

- `world_state.ts:91-119`：事实按 digests → observations → outcomes 加入后只 `slice(-4)`。三个 outcome 加一个 observation 即让 digest 永不出现。而 `Facts (N)` 打印总数——看起来像完整列表，实为尾部四条。
- `world_state.ts:304-322`：Refuted 与 Checks 排在最后，全局 cap 自尾部砍。反例生存优先级最低。
- `continuity_state.ts:135-169`：超预算时移除**全部** `confirmed` 与 `hypothesis`；episodes/digests 的首个槽位用 `slice(0,1)`，取**最旧**一条。活配置下 `stateCap` 由 `pi_extension.ts:563` 设为 600 字符。
- `continuity_state.ts:117-129`：开放/已关闭问题无上限且置于 `base`，`base` 加下一条事实超过 6000 即 `break`，足够大的 base 产出 `"facts":[]`。
- `host_pi_compact_dossier.ts:243,248-249`：同一单元内所有 tool 记录共享 `syncedSequence`（`host_pi.ts:1560,1741`），按 `seq` 排序全为平局，`slice(0,5)` 实取**最早**五条。标签为 "recent failures"。
- `fact_ledger.ts:28-33`：文本截至 600 字符，超 24 条按最旧淘汰且**不分 kind**，子度量约束可把反例挤出。
- `episodic_store.ts:15-17,23-34`：input 180、receipt 240，`| outcome` 在行尾，双双触顶时 outcome 与 receipt 尾部被截。
- **约 40 处静默 cap**，仅极少数（内联 memory 正文、单元内 tool 折叠带 recovery ref、rolling summary 的 omitted 计数、probe 计数）会告知下游丢弃量。宪法要求遗漏可观察、可恢复；现状是 Agent 看到一个语法完整、语义残缺的视图，且无线索知道该翻页取回什么。

**遥测与实际不符：** `host_pi.ts:6461-6466` 记录 `continuity_delivery` 时写 `max_chars: 2400`，真实为分段 cap（1200、400-600）且无联合上限；零长度块同样记为一次交付。`:6224` 仅在超 1800 时标 `truncated`，而 `:6247` 在 `memCap` 处已截。审计此链时读到的"已交付"因此不可信。

**会抛异常的具体缺陷：** `review_evidence.ts:15` 的 `reviseFinding` 接受带连字符的 finding id，`continuity_state.ts:80` 的 `updateQuestion` 拒绝（`host_pi.ts:3393-3398` 调用）。调用链在持久化前抛出，内存列表留有该 finding 而磁盘没有。`review_evidence.ts:10` 另有一条：update 省略 `status` 时重新打开已关闭的 finding。

## 6. Benchmark 考察什么，以及进化条件是否充分

### 6.1 ○ 任务契约

`frontier_eng_lite` 不是精简任务集，只是内部工具对整个 Frontier benchmark 的标签（`tools/run_core_ablations.py:248` 对所有 Frontier 运行硬编码 `"benchmark": "frontier_eng_lite"`）。仓库内不存在 lite 任务子集。

| | Frontier Engineering | CL-Bench |
|---|---|---|
| 任务族 | `Cryptographic/SHA-256`（C++ 吞吐优化，受正确性约束）、`JobShop/abz`（最小化 makespan，受机器不重叠约束） | `exploitable_poker`、`blind_spectrum_monitoring`、`database_exploration`（第三个在本仓库内无任何机制描述） |
| 单元 | 一个完整源文件，≤1 MiB（`pi_extension.ts:10`），经 `submit_candidate`（`:755-818`） | 一个 instance，`submit_response` 提交符合任务自带 schema 的单个 JSON |
| 反馈 | **丰富**：`score`、`relative_score = score/median(baseline_before, baseline_after)`（`eval_state.py:1679-1693`，默认配对）、`valid`、逐字诊断（如 `"abz5 overlap at t=12"`）、`metrics`、`public_breakdown`、`elapsed_s`、`eval_host_load`、`baseline_before/after` | **无分数**。仅 `executed`/`rejected`/`environment_error`，外加回显 Agent 自己提交的 action 供其与后续公开观测比对（README：'not the benchmark's private score'） |
| 规模 | 最多 100 轮 / 3200 次模型调用；**无最终提交槽机制**，仅提示词末尾一句 nudge（`pi_algorithm.py:2084`） | 有序 instance 序列，harness 层带继承；无状态基线臂在 instance 间全量重置 |
| 真正考察 | 读诊断 → 定位缺陷 → 形成并检验优化假设 → **在付费的慢预言机之前本地验证** → 预算管理 | **从部分公开反馈在线归纳隐藏规律**，跨 instance 保留与修订认识 |

### 6.2 错配一：机器按 Frontier 的反馈形状建造，CL-Bench 无分数 ◇

进化机器的信号层全部绑定"评价器回执里的数字"：`task_signals.ts` 每个判据皆源自回执；trial 基线（`kernel_runtime.ts:284-303`）要求 `provenance === "evaluator"` 且 `valid === true` 且分数有限；成功谓词的全部 metric 皆为回执数值量。

CL-Bench 不返回分数 → `bestBefore` 与 `baselineScore` 皆 undefined → `evaluateSuccessPredicate` 中 `scores` 为空 → `observed = null` → `satisfied = false`、`reason = "insufficient_authoritative_observations"` → `trial_controller.ts:399` 判 `rolled_back`。

**验证窗口机制在 CL-Bench 上结构性失效**——而 CL-Bench 恰是考察"在线归纳 + 跨实例认识保留"的那个 benchmark。

### 6.3 错配二：测量轴与机制作用轴不同

SHA-256 吞吐与 JobShop makespan 的真实瓶颈是领域算法洞察。自进化能生产的 harness 能力（checker、preflight 不变式、记录被证伪方向的 memory、重排循环的 orchestration）治的是**元成本**：白交的提交、重复的本地验证、丢失的上下文。

项目自身命题（[开发宪法](development-workflow.md) §6 的"推理卸载"）正是关于元成本。但 benchmark 主分数只测算法结果；Stage 4 协议的主闸门亦是分数（配对差中位数 ≥ −0.10），成本仅为约束。**在机制最弱的那条轴上做主要测量。**

### 6.4 最匹配的机会被堵死

Frontier 的突出特征是慢、贵、有噪声的外部预言机 + 丰富诊断。最高价值的 harness 能力是**本地预评估器**——付费跑慢评估前拦住无效提交。载体正确（`tool` 的 `role ∈ {checker, preflight, invariant}`），原料正确（历史 (candidate, score, diagnostic) 对），但三处堵死：

1. §4.3 的 checker 契约冲突使其在发布时即被拒。
2. [L1-L5 契合度分析](plans/2026-12-02-frontier-clbench-l1l5-fit-analysis.md)`:121` 自述：Frontier 无 `_T` dry-run 轨迹，但有历史 (candidate, score) 对，"a verify rule could dry-run against them"——**明确标为未接线**。
3. `frontier_adapter.ts:6-91` 仅做 AST 形状校验（须读 `args['code']`、须返回含布尔 `ok` 的 dict），不提供任何使 checker 真正可用之物。

另：宿主的字节重复拦截（`eval_state.py:1695-1750`）已免费替 Agent 做掉最显眼的那类重复。好工程，但同时抹掉一个摩擦信号与对应能力的必要性，可被发现的瓶颈空间因此变小。

### 6.5 Agent 看不到其论题所关心的量 ○

每轮提示可见：`remaining_model_calls`、`remaining_wall_s`、`host_cpus`、`eval_timeout_s`、`no_progress_streak`、`plateau_active`、`elapsed_s`、`eval_host_load`（`pi_algorithm.py:1999-2061`）。

**不可见自身 token 消耗**——`_prompt_text`（`:1979-2086`）无任何 token 事实；harness 在 `result.json` 记录但不回传。"推理卸载"以 token 计量，而花销对被测者不可见。Agent 只能看到动作指纹重复（`diagnostic_snapshot.ts:22`），看不到重复的代价。

### 6.6 结论：条件不充分

**观察侧约七成到位**（摩擦信号是从事件日志真算的，非提示词），两个硬缺口：零类别被抑制（§3.1），以及看不到成本维度（§6.5）。

**行动侧是负激励的**：声明谓词受罚（§2）、修订可能不生效（§4.1 + §4.2 两条独立成因）、checker 发布被拒（§4.3）、正文一行散文静默废掉 prompt（§4.4）。

就"上层策略方法论与 orchestration 编排"而言：`// workflow-ts-v1` 的 `solveStep`/`beforeSubmit`/`afterSettle` 是可写面中最强、也最契合 Frontier 需求的部分，但同时是缺陷最集中处——`.at(-1)` 选择错误对 orchestration 命中最重，op 预算不可执行，抛异常的不变式算通过，一条被证伪的 memory 压制 `no_progress` 进化，而 `workflow_trial.ts` 整体是死的。

## 7. 实验与度量基础设施 ○

- **无任何跨臂比较器。** `eval_ablation_metrics.py` 与 `audit_frontier_run.py` 皆只处理单个 run 目录；前者未 import `statistics`，全为点估计（`:48-51` 的 `safe_ratio`）。而 `config/ablations/phase3_pure_meta.json:188-193` 的 gate 要求"A vs B1 vs C 比较 primary_score / valid_rate / total_tokens"——**该脚本不存在**。Stage 4 文档的"配对差中位数""1−候选/对照""至少 4 对下降"同样无实现。
- **指标链路断裂两处。** `valid_rate` 被 `run_core_ablations.py:257` 读取，但 `eval_state.py:1571-1598` 的 `_write_result` 从不写出 → Frontier 行恒为 null。`primary_score` 只是启动器对 `best_score` 的重命名（`:255`）。CL-Bench 行（`:431-445`）只有 returncode 与墙钟，无分数——非"有分数被丢弃"，而是该路径上就不生成分数。
- **种子不控制模型采样。** seed 仅用于 `_build_schedule` 的臂序 shuffle（`:85,:321`），不传入任何子进程。
- **快照未强制冻结。** 记录 `git_head` 与 11 个文件 SHA（`:22-34,:320`），但不检查工作树干净；config 自称 frozen snapshot 而无执行保证。
- **采用度量被自动调用污染。** `audit_frontier_run.py:526-527` 把 `mode=automatic` / `via ∈ auto_vias` 计入 `invocations_automatic`，与 `invocations_manual` 并列同阶段。唯一回答"调用是否真的产生动作"的 `action_producing`（`:538-539`）**未进入八阶段漏斗输出**。
- **无"事实→下一次决策改变"的关联埋点。** 审计给出 `reports`/`counterexamples`/`task_prompt_deliveries` 等暴露量，但无字段把一条反例或作业事实与下一次决策的实际改变关联。H1/H2 因此无法由审计判定。
- **无任何已完成的配对实验。** 仓库内无 Frontier/CL-Bench 的 `result.json` 或 `summary.jsonl`。唯一真实 provider 产物 `docs/reports/evo-v1-real/results.json`：B1/B2 因 `insufficient_preflight_budget` 从未启动（`:45-46`），A 臂 Pi inactivity timeout（`:44`），14.40/15 美元花在 4 个请求上（`:32`）。
- **设计功效不足。** W0–W2 各 1 对、W3 共 6 对，却预注册"降幅 ≥20% 且 ≥4 对下降"。
- **摊销窗口结构上难以为正。** `run_core_ablations.py:282` 固定 `iterations=20`，而 Stage 4 协议限每次最多 8 单元；`periodic_every_n` Frontier 缺省 4、B1_periodic 为 3。8 单元 / 间隔 4 → 审视落在第 4、8 单元，第 8 次审视无后续单元可受益，等于每次运行只有一次有效进化机会，且仅剩 4 个单元摊销"发现 + 构建 + 首次调用"的全部成本。

## 8. 可重载的瞬时镜像测试环境（设计）

**问题：** 每改一次自进化机制需约 2 小时真实 Frontier 运行才能看到运行时问题；无可重载快照，无法回到关键自进化迭代点。

### 8.1 三个决定方案形状的事实 ○

1. **运行目录已基本可重建。** `event_log.ts:24-43` 构造时逐行回放 events.jsonl 并截断尾部损坏行；`kernel_runtime.ts:110-111` 用 `continuity.fold(event)` 重放整个事件日志重建连续性；`:220-222` 从 `trial-state.json` 水合 trial；`components/` 由 `LayeredComponents` 构造时自磁盘读回。水合原语齐备。
2. **缺模型侧。** 全仓库无 cassette/VCR。三套假 provider（`node:http` stub、`scriptedProviderTransport`、Python `MockSSEServer`）皆为每个测试手写的命令式闭包，非数据驱动。
3. **恢复被硬性禁止。** `host_pi.ts:437` 直接 `throw new Error("domain extension cannot resume an existing run")`。

### 8.2 L1 — 代理层录制/回放（先做，单独即可把 2 小时变为秒级）

★ 已核实代理层确实能看到完整请求与响应，四个卡点：`eval_state.py:511-519`（`_proxy_request` 解析完整 body）、`:607,653-661`（`_handle_non_streaming` 的 `raw` 全量响应，转发前）、`:667-680`（`_handle_streaming` 的 `payload` + `raw_body`）、`:748-762`（`_stream_response` 逐块转发前）。目前仅持久化 usage/latency/attempt 元数据，**不写请求/响应载荷**。

在 `StreamingBudgetProxy` 增加 `FRONTIER_CASSETTE_DIR` + `FRONTIER_CASSETTE_MODE=record|replay`：

- record：在四个卡点写入 `(请求序号, 请求体, 响应全文或 SSE 块序列, 状态码, usage)`。
- replay：短路上游，按**请求序号**而非内容哈希匹配返回。

序号匹配是关键设计选择：按哈希匹配则机制一改请求即变、全部 miss，而请求变化恰是待观察对象。序号匹配可产出**首个分歧点报告**——第 N 个请求与录制时的 diff，直接指明机制改动在哪一步生效。需支持两种续跑策略：遇分歧即停（验证"我没想改这里"），或照原响应继续（验证"我只想改提示词组装"）。

改动完全封闭在一个 Python 类内，不触 host_pi、Pi 或 Agent。

### 8.3 L2 — 运行目录快照 + 恢复入口

将 `host_pi.ts:437` 的硬阻断改为显式开关后的受控路径。快照 = 复制运行目录 + 重写内嵌绝对路径（`eval_state.py:1350` 的 `worktree_path`、`pi_algorithm.py:1163-1184` 的四个 `FRONTIER_*`、`:1827-1830` 的 workspace/target/best_file 皆被写入状态文件）。"回到第 N 个迭代点" = 取第 N 单元快照 + 将 cassette 游标定位到对应请求序号。

### 8.4 L3 — 虚拟时钟与可种子化标识

把 `Date.now()`（`event_log.ts:47` 每个事件的时间戳、`arc_layered_components.ts:95`）、`randomUUID()`（`arc_layered_components.ts:232-233` 的 staging/backup 目录名、host_serve 的 requestId）、`performance.now()`（`historical_trace_replay.ts:10-39` 的回放预算本身受机器速度影响）收敛为注入的 port。无此层则两次回放产物永不逐字节相同，**diff 失去意义**。另 `wasi_python_kernel.ts:36` 与 `host_serve.ts:2202` 把 scratch 目录建在 `os.tmpdir()` 下、运行目录之外，快照不自足。`pi_algorithm.py:2442` 的 `run_scope` 内嵌 `os.getpid()`。

### 8.5 被忽略的现成载体

`tools/kernel_toy_driver.ts` + `tests/kernel_toy_e2e.test.ts:17-60` 已是**不需 provider 即可驱动完整内核的玩具适配器**：跑多单元、发布 tool/memory/orchestration、促成 trial 晋升与回滚。这是"秒级验证机制改动"的正确载体，现仅场景覆盖不足。

把 §2.3 的暗窗写成 toy driver 上的一个测试（发布带谓词组件 → 断言下一单元 `live()` 不含它 → 结算后 activate → 断言可用）即是一个 30 秒跑完、永久防回归的用例。此类用例目前一个都没有。

### 8.6 测试套件本身的问题 ○

- `package.json` 只有 `check:boundaries` 一个脚本，**无 `test` 脚本**，亦无 CI。约 140 个 TS 测试靠手敲 `node --experimental-transform-types --test <files>` 运行。
- 五个模块无专属测试：`rolling_summary.ts`、`method_skill.ts`、`world_state.ts`、`task_state.ts`、`host_pi_compact_dossier.ts`。末者构造给审视模型看的 dossier，其形状仅被 Python 集成测试间接断言（`tests/test_frontier_cognitive_pi.py:493-530`）——改坏后表现为一个名字毫不相关的集成测试失败。
- 最长端到端为 `tests/kernel_host_serve_resilience.test.ts:417-512`（15 个结算周期走真实 `--serve` 子进程）。该路径已证明多单元序列测得动，只是未用于自进化机制。

## 9. 优先级与覆盖关系

### 9.1 六个方向各解决什么

| # | 方向 | 直接解决 |
|---|---|---|
| 1 | 修 threshold 双重角色 + 拆分 verdict | §2.1、§2.2 |
| 2 | token/成本事实进 TASK 提示 | §6.5 |
| 3 | 修 `live().at(-1)` | §4.1 |
| 4 | 统一 checker 契约 + 接通历史对作 dry-run 源 | §4.3、§6.4 |
| 5 | 去掉零值过滤 | §3.1 |
| 6 | 决定 CL-Bench 的判据通道 | §6.2 |

### 9.2 必须配套修，否则白修

- **#1 配 §2.3（暗窗）**：修完 #1，声明谓词仍要付一个单元延迟，且视图分歧仍在。
- **#3 配 §4.2**：修订静默失败有两条独立成因，只修 #3 仍不可靠。
- **#4 配 §4.6 的"抛异常的不变式算通过"**：否则得到一个静默 fail-open 的守卫，比没有更危险。
- **#5 只是同一模式的一个实例**：§3.1 末尾与 §3.2 的其余条目未被触及。
- **#6 连带逼出 §7 的 CL-Bench 分数链路决策。**

### 9.3 六个方向完全未覆盖者

- **目标 2（验证自进化的实际影响）—— 一条都没覆盖。** §7 全部条目：无跨臂比较器、`valid_rate` 不写出、seed 不进子进程、快照不冻结、采用度量被污染、无事实→决策关联埋点、样本功效不足、摊销窗口过短。
- **开发回路 —— 一条都没覆盖。** §8 全部条目。2 小时仍是 2 小时。
- **§5 全部**（约 40 处静默截断、反例最先被砍、"recent"给最旧、遥测不符、finding id 抛异常）。
- **§4.5、§4.6 绝大部分、§4.7 死面。**
- **§1.2（压缩关闭 / D 节指向错误）、§7 末的摊销窗口、§6.1 的无最终提交槽。**

### 9.4 定位

这六条的准确定位是：**让机制停止惩罚正确使用，并打通唯一一条与 Frontier 结构高度匹配的进化路径**。它们是目标 1 的必要条件，非充分条件，对目标 2 基本无贡献。

### 9.5 本节已被后续设计取代（2026-12-29 当日）

上述六条是**组件中心**的修复清单。经讨论确认两点界定后该排序作废：

1. **消融对象是自进化机制本身**，不是它产出的具体能力；组件级 credit assignment 不必精确。
2. 由此，trial / 谓词退为 Agent 自己的控制回路，质量标准为"无系统偏倚、可读"而非"准确"；严谨性要求移至臂级。

修正后的判据是：**该缺陷是否让自进化臂系统性地劣于该机制本该有的样子？** 是则为消融的混杂因子，必须开跑前修；否则为对称噪声，可延后。

据此重排的优先级与完整设计见[进化合同重构：配置纪元、过程剖面、转移级谓词](plans/2026-12-29-epoch-process-profile-evolution-contract.md)。其中 §2.3（暗窗）、§4.1（`live().at(-1)`）与 §2.2（证据不足判失败）在新抽象下**消失而非被修复**；§2.1 的谓词算术因词表整体替换而不单独修复。本节其余发现仍然成立。

## 10. 与现有记录的关系

- 本文不替代[延后事项](deferred-research-todos.md)与各变更记录。§1.2 对 D 节提出方向质疑，需单独裁决后更新该节。
- [Stage 4 v2 计划](plans/2026-12-29-stage4-experiment-feedback-and-replay.md)的自述证据层级（功能正确通过、自主采用未验证、净收益未验证）经核对**未发现过度声称**；§2 揭示的是该计划未覆盖的机制缺陷。
- 仓库根目录存在 `2026-12-29-stage4-experiment-feedback-and-replay.md`，为 `docs/plans/` 下同名文件的已提交副本，其相对链接自根路径不可解析。建议删除。
- 本文所有结论皆为静态阅读所得。按[开发宪法](development-workflow.md) §3，这属于诊断证据，不构成功能正确、全链路可达、自主采用或净收益任一层级的验收。
