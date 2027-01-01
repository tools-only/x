# 任务认知一致性与 CodeAct 外层的补齐方案（2027-01-01）

日期：2027-01-01（Asia/Shanghai）。状态：**设计（rev2，已获批开工）**。
分支：`codeact` @ `d09f33a`。工作树：`.claude/worktrees/codeact`。

| 版本 | 主要变化 |
|---|---|
| rev1 | 首版：推翻母案三处前提，提出 A1–A5 / C1–C4 |
| **rev2** | 对齐 `d09f33a`（D4 触发计数已落地）。**自我收窄 C1①**：回退分支让触发率熬过了 prune，原「探测器在 afterSettle 恒不可见」过重，真实缺口是 `output` 丢失导致 `ctx.signal()` 结构性恒假（§3.4）。按审阅意见新增 **A6**（尾切保护）、**C2 的可见边界护栏**、**待裁决 1**（ADAPT 唤醒源） |

**本文定位**：`docs/plans/2027-01-01-plateau-escape-capability-plan-zh.md`（下称「母案」，rev6 @ `badba36`）的**下级切片**，不是第二个真值源。母案负责平台期逃逸的整体机制；本文只覆盖它 P0 里的两条——任务认知一致性与 CodeAct 外层——并**推翻母案三处前提**（§1）。母案的 §8 执行计划应以本文 §4 的优先级为准。

---

## 0. 一句话结论

这两件事不是两个缺口，是**同一个缺口的两面**：认知侧要的是「一条带 {id, 父, 假设, 结果, 证伪原因} 的尝试记录」，外层 CodeAct 要的是「能读到这条记录并据此分支的持久状态」。同一份记录，落盘是认知锚点，进 snapshot 就是 `policy_state`。**不要做两套。**

而且补齐的主体不是造新机制，是**把已经存在、已经算出来、却在最后一步被丢掉的东西接上**。

---

## 1. 推翻母案的三处前提

### 1.1 活路径上的上下文压缩是**关闭**的

`integrations/frontier_engineering/pi_algorithm.py:2485`：

```python
(agent_dir / "settings.json").write_text(json.dumps({"compaction": {"enabled": False}}),
```

`bare_pi.py:126` 同样。`host_pi.ts` 的 `context` 钩子只折叠旧工具结果，不做语义压缩；`continuity.anchors()` 的唯一消费者是 `semantic_compaction.ts:36`，而那条线挂在 `host_serve.ts`（旧路线），`host_pi.ts` 根本没 import。

**后果**：「跨轮压缩后认知连续性」在活路径上**不是实际故障模式**。认知靠的是每轮 `before_agent_start`（`host_pi.ts:6665`）从磁盘重读 `task-state.json` 重建状态块（→ `:6961` `["shared_state", …]` → `:7012` systemPrompt）。

**因此补齐的着力点变了**：不是加「抗压缩锚点」，而是**把每轮重建的那份结构化记录本身补全**——它字段窄、有覆盖语义、有尾切。见 §2。

> 母案 §1 与「探测器不受上下文压缩影响」的论证不因此作废：探测器的价值在于**把认知变成宿主替它跑的代码**，这一点与压缩开关无关。但不应再把「抗压缩」列为它的主要卖点。

### 1.2 `refuted_directions` 是**两个同名物**，母案 B 项修的是其中不相干的那个

| | 来源 | 形状 | 截断 |
|---|---|---|---|
| **A. Agent 自己写的** | `ctx.log_experiment(refuted=True)` → `experiment_ledger.jsonl` | **已是结构化对象** `{hypothesis, lever_class, conclusion, artifact_ref, iteration}`（`experiment_ledger.ts:100`），每次从末 200 行重算（`:114`） | hypothesis 80 / lever 32 / conclusion 72（`:335-345`）；进 dossier 前已限 5 行（`:678`） |
| **B. FactLedger 派生的** | `facts.filter(f => f.kind === "refuted")`（`host_pi_compact_dossier.ts:740`） | 纯文本，裁到 120 字 | **`:1021-1023` 的 `slice(-2).map(clip(…,80))` 就是砍这个**，且只在 `output.length > limit`（`:1013`）整份 dossier 超预算时触发 |

母案 P0 的 B 项（「解开 `host_pi_compact_dossier.ts:1021-1022` 的 2×80 截断」）动的是 **B**，不是 Agent 写的 **A**。**B 项应降级**（§4 暂缓）。

两条真问题改在别处：
- **TS 与 Python 字段不一致**：`experiment_ledger.ts:100` 是 `branch`，`harness_ctx.py:659-665` 是 `artifact_ref` / `iteration`。同一个概念两套键名。
- **A 与官方账本没有 id 关联**：本地 ledger 的 `parent_sha` 是自由字符串、不对账（`harness_ctx.py:481-497`），官方账本的身份是 `sha256` 全值 + `iter` + `sha8`（`pi_algorithm.py:3050-3062`）。两份记录并存，互不挂钩。

### 1.3 E-5「隔离工位只有 Python，遇 C++/系统优化直接哑火」——归类错了

工具清单确实只有四个（`host_pi.ts:4125-4160` @`2824afc`：`list_workspace_files` / `read_workspace_file` / `write_isolated_file` / `python_probe`，另加 `runEvolutionSession` 必然追加的 `finish_evolution`）。

但 `python_probe` 是**裸 subprocess**，不是沙箱：

```ts
spawn(python, ["-"], { cwd: args.cwd, env: args.env ?? process.env, … })   // host_pi.ts:78-79
```

不带 `-I`，继承 `process.env`。从里面 `import subprocess` 调 PATH 上的任何编译器是通的（读码推断，未实测）。

**所以 E-5 不是「缺工位」这个工程项，是「没人告诉它可以」+「没有产物/超时护栏」这个提示词与护栏项。** 优先级与性质都应下调。

---

## 2. 任务认知一致性：真实故障模式

### 2.1 结构化记录**已经存在**，不用新造

`task-state.json`（`packages/cognitive-harness/src/kernel/task_state.ts:55-104`）已经有母案想要的 `AttemptRecord` 的一半：

| 已有字段 | 对应 |
|---|---|
| `task.hypothesis` + `hypothesis_history`（6 条，各 ≤240） | 当前假设 + 假设史 |
| `adapt.tried[]` `{strategy≤120, outcome≤120, evidence_refs}` | 已试过什么、结果如何 |
| `adapt.bottlenecks[]` + `bottleneck_history` | 瓶颈判断及其演变 |
| `task.last_orient` `{decision, reason, proposal_id, probe_tool}` | 这一步为什么这么走 |
| `task.probe_result` `{seq, tool, reason, ref}` | 探查结果 |
| `best` / `last_receipt`（host 写） | 客观结果 |

### 2.2 四个硬伤（按严重度排序）

**① 唯一的写入者基本不上班。** `task_state.ts:191-193`：

```ts
export const TASK_OWNED_FIELDS = ["hypothesis", "next_step", "working_set", "active_proposal", "stale_after_unit", "last_orient", "probe_result"] as const;
export const ADAPT_OWNED_FIELDS = ["bottlenecks", "tried", "observations"] as const;
export const HOST_OWNED_FIELDS = ["best", "last_receipt"] as const;
```

不在白名单的 patch 字段直接丢弃（`filterTaskStatePatch`，`:384-404`）。**`tried` / `observations` / `bottlenecks` 只有 ADAPT 能写**——而 pure_meta 默认配置下宿主永远不会自己唤醒 ADAPT（母案 §3.3/§3.4 已核实：`pi_extension.ts:644-655` 为 `{mode:"on_events", onEvents: []}`，事件列表空且非 periodic）。

**结构在那儿，常年是空的。这是最关键的一条，母案完全没提到。**

**② `tried` 和 `observations` 是整体覆盖，且没有 history 兜底。** `task_state.ts:451-452`：

```ts
if (accepted.tried !== undefined) adapt.tried = accepted.tried;
if (accepted.observations !== undefined) adapt.observations = accepted.observations;
```

对比：`hypothesis` 覆盖时把旧值推进 `hypothesis_history`（`:421-426`），`bottlenecks` 覆盖时把掉出的推进 `bottleneck_history`（`:441-449`）。**唯独「我试过什么、为什么没用」这份最该积累的清单，写一次冲一次，6 条以外全丢。**

这才是证伪记忆丢失的真正机制，比任何 80 字截断严重一个量级。

**③ 整块渲染 1800 字、尾切，而 stale 警告与当前实验排在尾部。** `task_state.ts:761-762`，调用点 `host_pi.ts:6885` 不传 `charLimit`。

**④ 提交时只能挂一条 120 字自由文本。** `pi_algorithm.py:3044`：

```python
hypothesis = str(action.get("decision") or "").strip()[:120]
```

`pi_extension.ts:765` 的 schema 只有 `decision: {type:"string"}`，且 `additionalProperties: false`（`:762`）。官方账本行本身字段很全（`iter, sha8, parent_sha8, score, delta_vs_parent, structure_delta, change_kind, pareto_tags, hypothesis, …`，`pi_algorithm.py:1379-1407`），**缺的不是客观量，是把主观意图挂上去的那个扣子**。

### 2.3 父子断层：比母案描述的更严重，但补齐更便宜

**更严重的三处：**

- 子代收到的用户消息只有 `JSON.stringify({ question, isolated_dir: isoRel, seeded_files: seededFiles })`（`host_pi.ts:4187` @`2824afc`）。**seed 文件只给路径、不给内容。** 父代的 task state / 证伪清单 / 账本一律不在提示里，只能由调用方自己塞进 `question` 字符串（该字符串无长度上限）。子代是全新会话（`evolution_session.ts:99` 只放一条 dossier 消息），不是父代上下文的分叉。
- **`runEvolutionSession` 已经产出的结构化结果，在 `consult` 里被丢掉了**：`termination_reason` / `error_detail` / `partial_findings` / `evidence_refs` / `committed_mutations` / `next_experiment`（`evolution_session.ts:56-72, 127-138, 266-270`），`consult` 只取 `session.note` 与 `session.decision`。**后果：超时、轮次耗尽、正常结束但没写 note，三者都显示成同一句 `isolated consult finished: incomplete`。**
- **子代的工具调用与写文件完全不进日志**：隔离路径的 `record` 回调只处理 `usage` 事件（`host_pi.ts:4189-4195`），`tool` / `finish` / `error` 全部丢弃；`write_isolated_file` 自身不调 `recordProcess`。母案 §9.3 的 H1/H2 因此没有证据面。

**更便宜的一处——子代其实已经能读父代状态。** 它的 probe 继承 `process.env`，其中已有：

- `HARNESS_TASK_STATE_FILE`（`host_pi.ts:406`）
- `HARNESS_WORKSPACE`（`:915`）——`harness_ctx.py:43-45` 按它而非 cwd 定位
- `PYTHONPATH` 含 `.harness_tools`（`:909`），`harness_ctx.py` 已镜像到那里（`:880`）

所以子代 `import harness_ctx` 后 `ctx.task_state()` / `ctx.solutions()` / `ctx.read_solution()` / `ctx.refuted_directions()` 应当可用（读码推断，未实测）。**缺的只是没人告诉它**——隔离子代的系统提示（`host_pi.ts:4064-4066`）只讲了四个工具，一个字没提 SDK。

一个必须同时处理的陷阱：**`@ctx.tool` 在子代里是静默 no-op**。`harness_ctx.py:155-158` 在 `log_path is None` 时直接 `return fn`，而子代 env 里没有 `HARNESS_PUBLISH_REQUESTS_FILE` / `HARNESS_REFLECT_REQUESTS_FILE`。不补 env 就必须在提示里写明它不能发布，否则子代会以为自己发布成功了。

---

## 3. CodeAct 外层：为什么存不住状态，以及双语割裂的真实形状

### 3.1 执行基座（已核实）

workflow 跑在 **QuickJS（WASM）+ worker_threads**，每个 entrypoint 开一个全新 worker，整段程序包在一个函数里 eval，跑完 dispose：

| 约束 | 值 | 位置 |
|---|---|---|
| Worker 堆 | `maxOldGenerationSizeMb: 128, stackSizeMb: 4` | `workflow_runtime.ts:359` |
| QuickJS 内存 / 栈 | 16 MB / 512 KB | `layered_orchestration_worker.ts:352-353` |
| CPU 片 | 250 ms，每次 RPC 结算后重置 | `:354-355, 385` |
| **op 预算** | **16** | `workflow_runtime.ts:280`，`control_plane.ts:299` |
| 输出 | 128 KB | `layered_orchestration_worker.ts:482` |
| 墙钟 | solveStep 30s / beforeSubmit 60s / afterSettle 默认 120s | `host_pi.ts:4698`、`:7576`、`workflow_runtime.ts:281` |

程序体 `(function(){"use strict";…`（`:401`）+ `finally` 里 dispose（`:492-493`）⇒ **模块级变量天然不跨调用**。`ctx` 只有 `state / components / matched / signals / signal / step / runTool / runAgent / evolve / submit / deliver`（`:432-452`），读取全是拷贝，没有 `store` / `get` / `set`。

**唯一的持久通道**：`WORKFLOW_CONFIG` 经 `applyWorkflowPatch`（`workflow_runtime.ts:36-58`）在**发布时**重写源码，调用点 `evolution_gate.ts:195`。即「外层要记住一件事，就得把自己重新发布一版」——要花一次进化动作，且 op 预算 16 / CPU 250 ms 撑不住，更关键的是**它不能在同一单元内跨 entrypoint 生效**（solveStep 算出来的东西交不到 afterSettle）。

### 3.2 `ctx.state()` 里没有策略要的量

`WorldStateSnapshot`（`world_state.ts:45-57`）：`unitId, phase, invalidStreak, noProgressStreak, contradictions, facts, supportedLaws, hypotheses, refuted, refutedIds, hypothesisIds`。

**没有**：解账本、父代/分支信息、结构化的上次分数、评测反馈原文、以及外层自己上次的输出。分数只以文本形式出现在最近 3 条 outcome fact 里（`world_state.ts:110-112`）。

`SettleOutcome`（`host_pi.ts:5446-5451`）只传 `unitId / valid / score / summary`；`noProgress` / `improved` / `modelFailure` **从不被填**，而默认 afterSettle 正在读 `outcome.modelFailure` 与 `outcome.improved`（`workflow_runtime.ts:161, 213`）——活路径上这两处恒为 `undefined`。

### 3.3 双语割裂比母案描述的更硬

不是「切到受限 TS 写外层」，是**在 Python 里写一段 TS 字符串**：

- body 必须以 `// workflow-ts-v1` 开头（`workflow_runtime.ts:256-258`）
- 只允许 `@harness/workflow` 的 type import，禁 export / require / eval / Function（`layered_orchestration_worker.ts:244-263`）
- 过严格 `tsc`，`noEmitOnError`（`:290-308`）
- Python 侧**可以发布**（`ctx.revise("orchestration", name, body="// workflow-ts-v1 …")` → `reflectComponent`，宿主在 `host_pi.ts:6236-6237` 编译，需 P3），**但不能执行**。`harness_ctx.py` 没有任何 workflow 执行面，`pi_algorithm.py` 对 workflow 零引用。

**因此不建议现在统一到 Python**：那等于再造一个执行器 + 沙箱 + 同等预算体系。务实替代见 §4 的 C4。

### 3.4 刚落地的 `signals`（`badba36` + `d09f33a`）有三个口径坑

D1 已完成（`badba36`，含 `tests/kernel_workflow_use_tracking.test.ts` +35），三个调用点都传了 `signals`（`host_pi.ts:4716 / 5445 / 7575`）。但：

**① afterSettle 里 `ctx.signal()` 对任何非 checker 探测器结构性恒假。**（rev2 已自我收窄，见下）

```ts
// host_pi.ts:5278  （@`d09f33a` blob 行号，权威）
for (const [key, entry] of latestRoleOutputs) if (entry.role !== "checker") latestRoleOutputs.delete(key);
```

afterSettle 的调用在 `:5477`。已核实**两者之间没有函数边界，属同一个 settle 流程的直线执行，prune 在前**。

`d09f33a` 新增的回退分支缓解了一半——触发过的探测器即使最新一次运行被清掉，仍以**只有计数、没有输出**的形态留在视图里：

```ts
// host_pi.ts:659-662 @d09f33a
for (const [tool, firedUnits] of detectorFires) {
  if (view[tool] || !firedUnits.length) continue;
  view[tool] = { role: "digest", version: 0, unit: firedUnits.at(-1)!, status: "ok",
    fires: firedUnits.length, firedAt: [...firedUnits] };
}
```

**所以 rev1 说的「探测器信号在 afterSettle 恒不可见」过重，应收窄为**：

| 在 afterSettle 里 | 可见性 |
|---|---|
| `ctx.signals()[name].fires` / `.firedAt`（触发率） | ✅ 熬过 prune |
| `ctx.signals()[name].output`（含母案 §2.1 约定的 `evidence`） | ❌ 随 prune 消失 |
| **`ctx.signal(name)`** | ❌ **结构性恒假** |

根因是 `ctx.signal` 的判定要求 `output`：

```js
// layered_orchestration_worker.ts:445
signal:(name)=>{const s=(__snapshot.signals||{})[name];return Boolean(s&&s.status==="ok"&&s.output&&s.output.fired===true);},
```

**后果仍然实在**：母案 §2.2 的示例控制流正是 `if (ctx.signal("search_converges_early")) { …派隔离候选… }`，而「结算后决定下一轮开几个分支」只能写在 afterSettle。按现状，那段示例在 afterSettle 里永不进入分支，且拿不到 `evidence`——外层只能靠自己比较 `firedAt` 的尾元素是否等于本单元，而那需要先解决 ② 的口径问题。

**② `unit` 字段现在同时装两种东西——`d09f33a` 之后这一坑变大而非变小。**

| 路径 | `unit` 实际值 |
|---|---|
| 活条目（`host_pi.ts:649-655`） | `entry.sequence` —— **事件序号** |
| 回退条目（`:659-662`） | `firedUnits.at(-1)` —— **输入序号**（`d09f33a` 提交说明原文：「The unit's input sequence is the key, matching `input_sequence` elsewhere」） |

两条路径的 `unit` 不可比，且都不是 `ctx.state().unitId`。策略代码最自然的新鲜度写法 `if (sig.unit === ctx.state().unitId)` 在两条路径上都恒假。

附带两处回退条目的构造值需要一并处理：`role` 硬编码 `"digest"`（非 digest 角色的探测器会被改标）、`version: 0` 是编出来的数。宿主记下假事实这一类问题，本仓已有先例教训。

**③ 键名两套。** `latestRoleOutputs` 按 `` `${role}:${item.name}` `` 键（`:2419`），`signalsForWorkflow` 输出按 `entry.tool` 键（`:629`）。同名不同角色的工具会相互覆盖。

---

## 4. 补齐路线

### P0-a 认知侧（A1–A5 都是「别丢已有的」，不造新机制；A6 是它们的前置）

| 项 | 动作 | 位置 | 为什么便宜 |
|---|---|---|---|
| **A1** | `tried` / `observations` 改为追加 + `*_history` | `task_state.ts:451-452` | 同文件内 `hypothesis`(`:421-426`) 与 `bottlenecks`(`:441-449`) 已有两份现成写法可照抄 |
| **A2** | 把 `tried`（及 `observations`）移进 `TASK_OWNED_FIELDS` | `task_state.ts:191-193` | 不改字段语义，只改谁能写。理由：ADAPT 默认不被唤醒，唯一在场者是 TASK |
| **A3** | `consult` 透传 session 已产出的 `termination_reason` / `error_detail` / `partial_findings` / `evidence_refs` / `next_experiment` | `host_pi.ts` consult 返回处；源在 `evolution_session.ts:56-72, 266-270` | 纯透传，零新机制 |
| **A4** | 隔离子代系统提示点名 `ctx.task_state()` / `ctx.solutions()` / `ctx.refuted_directions()`；dossier 带上父代证伪清单；写明 `@ctx.tool` 在此不可用 | `host_pi.ts:4064-4066`、`:4187` | 读通道已通，只差告知 |
| **A5** | 子代 `tool` / `write_isolated_file` 事件补 `recordProcess` | `host_pi.ts:4189-4195` | 否则 H1/H2 永远没有证据面 |
| **A6** | **尾切保护（A1/A2 的前置，不可后补）** | `task_state.ts:690-763` | 见下 |

**A1 + A2 是本切片性价比最高的两项**：同一个文件、同一套已有写法、互不冲突。

#### A6：尾切保护——这个隐患今天就已存在，A1/A2 只是让它更易触发

渲染块的行序与各自上限（`task_state.ts:700-760`）：

```
[Shared Task State] + owners          ~250
facts:                                ≤900
task:                                 ≤700
adapt:            ← tried 在这里       ≤700
claim_history:                        ≤400
active_experiment: + 「下次提交绑定该实验」
<active proposals> + 「respond with respond_proposal(...)」
<recently settled> / recent_experiments
state stale: TASK state last updated…  ← 最后一行
```

然后 `text.slice(0, limit - 3)`，`limit = opts.charLimit ?? 1800`，调用点 `host_pi.ts` 不传 `charLimit`。

**前五段的上界就已约 2950 字 > 1800。** 也就是说：`active_experiment`、`respond_proposal` 这条**要求 Agent 动作**的提示、以及 `state stale` 警告，**在 `facts`/`adapt` 写满时今天就会被整段切掉**。A1/A2 让 `tried` 开始累积后，`adapt:` 与 `claim_history:` 双双吃满是常态，触发概率从「偶发」变成「默认」。

**因此 A6 必须与 A1/A2 同批落地，分两件做：**

1. **`*_history` 一律不进提示块，只经 SDK 按需读。** `ctx.task_state()`（`harness_ctx.py:234-246`）直读原始文件、不做归一化，所以 `tried_history` 天然已可读——**不要**把它加进 `claimHistoryEntries`，否则等于用 400 字预算换一份 Agent 本来就能按需取的东西。
2. **给尾部要求动作的行留固定配额**，而不是靠重排。

> **护栏（宪法第四条）**：本仓已有判例——「让后面较短的行填满剩余空位＝宿主替 Agent 挑选谁活下来」。这里的行是**宿主渲染的固定身份段落**，不是 Agent 互相竞争的投稿，所以给 `state stale` / `active_experiment` / `respond_proposal` 预留定额属于渲染决定，不是替 Agent 筛选。但**不得**改成「谁短谁活」那种填空式装箱。
> **另**：截断是事实，按 `workflow_plan_truncated` 的先例，块内写明 + 记一个计数，不要静默切。

### P0-b CodeAct 外层（接通电线 + 最小持久态）

| 项 | 动作 | 位置 |
|---|---|---|
| **C1** | 修 §3.4 的三个口径坑。**① 优先**：把 prune 移到 afterSettle 之后，或 afterSettle 的 `signals` 改从 prune 前的快照取 | `host_pi.ts:5245` vs `:5444`；`:626-638`；`:2419` |
| **C2** | 最小 `policy_state`：给 workflow 一对 `ctx.recall()` / `ctx.remember(json)`，落盘到 `task-state.json` 的一个 host-owned 字段或独立小文件，随 snapshot 读回 | `kernel_runtime.ts` `buildWorkflowSnapshot` + `layered_orchestration_worker.ts:432-452` |
| **C3** | E-0 超时对齐 + 透传取消信号 | solveStep 30s（`host_pi.ts:4698`）vs 隔离 240s（`:4182`）；handler 传 `undefined` 当 signal（`:4769`）、丢弃 runtime 给的生命周期 signal（`workflow_runtime.ts:307-311`）⇒ **外层超时后子代不被取消，继续跑到 240s** |
| **C4** | 不统一语言，改为**缩小外层代码量**：多候选生成与筛选做成 Python tool，外层只写 `if/else + runTool` | — |

**C2 的三条护栏（必须写进实现）**：
- 宿主**只存不读**这份状态，不解释其含义、不据它排序或打标签——否则触碰宪法第四、五条。
- 不走「重新发布自己」那条通道（§3.1：op 预算与跨 entrypoint 生效都不支持）。
- **可见边界必须在实现时就定死，否则 §0 的「不要做两套」会在落地时失效**（见下）。

#### C2 的可见边界：外层写、TASK 只读

§0 说认知锚点与 `policy_state` 是同一份记录。若 `ctx.remember()` 存下的东西 TASK 读不到，那它立刻退化成「外层一套、内层一套」，§0 自我作废。定死为：

| 主体 | 权限 | 通道 |
|---|---|---|
| 外层 workflow | 读写 | `ctx.recall()` / `ctx.remember(json)` |
| TASK / ADAPT | **只读** | 随 `task-state.json` 经 `ctx.task_state()` 读到（Python 侧本就直读原始文件） |
| 宿主 | 只存不解释 | 新增一个 host-owned 字段，**不**进 `TASK_OWNED_FIELDS` / `ADAPT_OWNED_FIELDS` |

落地要点：
- 存在 `task-state.json` 的 `policy` 字段（host-owned），而不是另起文件——**同一份记录**这句话就是靠这个兑现的。
- 字段名加进 `HOST_OWNED_FIELDS`（`task_state.ts:193`）语义组，使 TASK/ADAPT 的 patch 写它时被 `filterTaskStatePatch`（`:384-404`）丢弃。
- **它不进 §A6 的提示块**（同样走 SDK 按需读），否则 1800 字预算会被策略状态吃掉。
- 典型内容是「当前在分支 B 孵化第 2 轮」这类外层自己的记账。TASK 能读到它，是为了让内层知道自己正处在哪个策略分支里——这正是母案 §2.4「自然而然」的那一环。

**C4 的理由**：op 预算 16 与 CPU 250 ms 本来就逼着外层写短代码。把重活下沉到 Python tool，既绕开双语调试摩擦，又正好匹配预算形状。

### P1

- **两份账本用 sha 对上**：最小改动是让本地 ledger 的 `parent_sha`（`harness_ctx.py:481-497`）与官方 `sha256`（`pi_algorithm.py:3050-3062`）同源校验，**而不是**急着把 `decision` 扩成结构化字段（后者会改提交工具的 schema，影响每条臂的提示词字节）。
- 统一 `refuted_directions` 在 TS（`experiment_ledger.ts:100` 的 `branch`）与 Python（`harness_ctx.py:659-665` 的 `artifact_ref`/`iteration`）两侧的键名。
- 从 `tesla-pure-meta` 移植 `friction_counts.ts`（**本工作树内不存在**，已确认）。
- `SettleOutcome` 补 `improved` / `noProgress` / `modelFailure`——默认 afterSettle 已在读，活路径恒 `undefined`。

### 降级 / 暂缓

| 项 | 处置 | 理由 |
|---|---|---|
| 母案 B 项（`host_pi_compact_dossier.ts:1021-1022` 的 2×80） | **降到 P2** | §1.2：改的是 FactLedger 那个同名物，且只在整份 dossier 超预算时触发 |
| E-5 隔离工位补编译 | **改为提示词 + 护栏项** | §1.3：`python_probe` 是裸 subprocess，编译本就可达 |
| 统一到 Python | **暂缓** | §3.3：等于再造执行器 + 沙箱 + 预算体系 |
| 「抗压缩锚点」 | **撤销立项** | §1.1：活路径压缩关闭 |

---

## 4.5 待裁决：ADAPT 的唤醒源（**不在本切片内擅自实现**）

审阅意见要求「在母案里明确一条极简唤醒源（例如周期保底或探测器连续触发唤醒）」。**这一条与两处约束性决定正面冲突，故列为待裁决而非排期项。**

冲突来源：

- 母案 §3.4 与 §10 明写「**不新增宿主侧自动唤醒**（那会违反宪法第五条，且破坏 pure_meta 的定义）」「不改 `onEvents`、不改 `reviewMode` 默认值——那会改变臂的行为」。
- `d09f33a` 自己的提交说明也把这点固化了：「No host-side auto-wake was added, and `onEvents` and `reviewMode` defaults are untouched, since changing either would change what every arm does.」

**A2 与 D4 已经各解决了一半**，剩下的缺口比审阅意见描述的窄：

| 原缺口 | 现状 |
|---|---|
| 「记忆常年为空」（无人写 `tried`） | **A2 解决**：改由在场的 TASK 写 |
| 「Agent 不知道该叫」（无唤醒依据） | **D4 已落地**：触发率经 `host_pi.ts:7068` 那一行回报，且刻意独立于被单元边界清掉的最新输出行 |
| 「跨轮清理僵尸组件与策略归因由谁做」 | **仍然开放**——这才是真正剩下的那半 |

三种可选形状，请裁决：

1. **维持现状（默认）**：由 Agent 读触发率后自行 `request_evolution`。代价是「跨轮清理」这类没有触发率去提示的维护工作可能永远不被想起。
2. **周期保底**：配 `periodic_every_n`。**改变所有臂的行为**，与母案 §10 冲突，且会使 pure_meta 不再是 pure_meta。
3. **由外层代码唤醒**（倾向）：`ctx.evolve()` 在三个 entrypoint 都可用（`host_pi.ts` 三处 handler），于是「连续 N 轮触发率不降就叫一次评审」可以写成 **Agent 自己发布的编排代码**里的一个 `if`。这既不动宿主默认值、也不违反宪法第五条（判断在 Agent 侧），且正好吃到 C2 的 `recall/remember` 来记「上次叫醒是第几轮」。

> 形状 3 之所以现在才可能，是因为 C1/C2 把「读得到信号」与「记得住上次」这两件事补齐了。建议：**本批先不动唤醒源，落完 C1/C2 后按形状 3 验证一次**，届时再决定要不要兜底。

---

## 5. 验收

P0-a / P0-b 各项都以**失败注入**验收（母案 §11 的做法）：改动生效则测试绿、把改动翻回则红。

三项需要**可执行探针**而非读码确认（本文标为推断的那几条）：

1. ~~子代 probe 里 `import harness_ctx; ctx.task_state()` 确实能返回父代状态（§2.3）。~~ **已验，见 §5.1。**
2. ~~子代 probe 里 `subprocess` 能调到编译器（§1.3）。~~ **已验，见 §5.1。**
3. **C1① 的红灯测试（rev2 已按收窄后的口径重写）**：在 afterSettle 里断言三件事——`ctx.signals()[d].fires` 有值（回退分支生效）、`ctx.signals()[d].output === undefined`、**`ctx.signal(d) === false`**。修复后第三条转真。注意 `d09f33a` 已有的 `tests/kernel_workflow_use_tracking.test.ts` 测的是 solveStep 侧与跨单元计数，**没有覆盖 afterSettle 的 `ctx.signal`**——这正是它漏过这个缺口的原因。
4. **A6 的红灯测试**：构造 `facts`/`adapt` 双双吃满的状态，断言 `state stale` 与 `respond_proposal` 两行**今天就会被切掉**（即：不依赖 A1/A2 也能复现）。这一条先于 A1/A2 跑，用来证明 A6 不是为 A1/A2 新造的需求。

> 前两条属「先造真生产者 + 假模型的廉价探针」那一类，不要只靠读码下结论。

### 5.1 两条探针的实测结果（`tests/kernel_isolated_child_reach.test.ts`，5 项 / Windows 4 过 1 跳、WSL 5 过）

经真宿主（`installFrontierPi`）+ 假模型执行，**两条都成立，各带一个条件**。

**① 子代能经 SDK 读到父代状态——条件是 `exportToolsDir` 已配。**
实测 `import harness_ctx` 后拿到 `task_state()['task']['hypothesis'] == "PARENT-HYPOTHESIS"`、`solutions()`、`refuted_directions()`，且 `os.path.samefile(dirname(ctx.__file__), HARNESS_TOOLS_DIR)` 为真。条件满足性：`pi_algorithm.py:2195` **总是**设 `export_tools_dir`，`pi_extension.ts:560` 透传，故真实 Frontier 运行一律满足；裸 `installPiHost` 不配时报 `No module named 'harness_ctx'`，但 `HARNESS_TASK_STATE_FILE` 仍可直接 `open()` 读到原始 JSON。两种情形各有一条断言钉住。

> **更正 §2.3 的一处不准确**：那里把三项读取都归给 `HARNESS_TASK_STATE_FILE`。实际只有 `task_state()` 用它；`solutions()` 读 `HARNESS_STATE_FILE`，`refuted_directions()` 读 `HARNESS_LEDGER_FILE`，两者都可回落到 `HARNESS_WORKSPACE` 下的路径。

**② 子代不止能跑 Python。** `subprocess` 调 PATH 上任意二进制成功（实测用 `node -e`，rc=0）。**编译**在 WSL 通过（`gcc seven.c -o seven.exe` → build rc=0、run rc=7），**且在 bwrap 下同样通过**；本机 Windows 上 gcc/g++/cc/clang/cl/tcc/rustc **一个都没装**，故该用例在 Windows 跳过。**结论：§1.3 的降级判断对 Linux 真实运行成立**；在 Windows 上得先装编译器。未覆盖：完整 launcher 带 mask 与清洗过的环境。

**③ 附带三项一并验实：** `@ctx.tool` 在子代确为静默 no-op（退出码 0、stderr 空、无任何发布痕迹；对照组：同一装饰器在父代 probe 里确实发布）；`ctx.revise/restore/retire` 则**抛错**而非静默。子代环境缺 `HARNESS_PUBLISH_REQUESTS_FILE` / `HARNESS_REFLECT_REQUESTS_FILE` / `HARNESS_PROBE_SOURCE_FILE`，其余 11 个 `HARNESS_*` 都在。

> **由此发现两件原方案没写的事，都该进 A4：**
> - **抛错文案是假的**：`RuntimeError: ctx.revise/restore/retire work only inside a python_probe`——可子代这个工具**就叫 `python_probe`**。照字面读，Agent 会以为自己已经在 probe 里而困惑。文案该说「只在父代的 probe 里」。
> - **「隔离」只隔了写文件，没隔账本**：子代继承父代真实的 `HARNESS_LEDGER_FILE` 与 cache 路径，故子代调 `ctx.log_experiment()` **会写进父代的账本**（读码推断，未执行验证）。A4 给子代写提示词时**不得**引导它去 `log_experiment`，否则隔离候选的实验记录会混进父代正式账本。

---

## 5.2 统一系统测试（全部设计项实现完成后，2027-01-02）

按"先做完全部设计、再统一测"执行。受影响面＝`tests/kernel_*.test.ts` 全部 56 个文件。

| 项 | 结果 |
|---|---|
| **kernel 全套** | **637 项：629 过、3 失败、1 跳过** |
| `harness_ctx` Python（`test_harness_ctx` + `_cache` + `_ledger_join`） | **40 过** |
| `tsc -p tsconfig.harness.json` | **43 errors，与基线一致** |
| 本切片新增测试文件 | `kernel_task_state_continuity`(4) / `kernel_signal_view_clock`(2) / `kernel_isolated_child_reach`(5，1 跳) / `kernel_consult_handoff`(5) / `kernel_workflow_policy_state`(8) / `kernel_settle_outcome_fields`(4) / `test_harness_ctx_ledger_join`(25) |

**3 项失败已归因，与本切片无关：**

- `kernel_host_serve_resilience`：`P3: evolve repairs malformed batch changes in-turn...`、`Cut 1: evolve partial batch applies valid memory and skill...`
- `kernel_review_schedule`：`a workflow afterSettle trigger cannot force a review onto a cycle the cadence did not claim`

归因方法：用 `git archive <commit>` 导出纯净副本逐个重跑，而非靠读码判断。三项在 **`2824afc`（本轮会话开始前的 HEAD）** 上就**原样全红**，在 `5e5a564`、`bfcd5dc`、`b75e220` 上同样全红。故它们早于今天的全部改动，**不是本批引入**，也不在本切片范围内。

> **环境坑（花了三次尝试）**：`codeact` 工作树**自己没有 `node_modules`**，测试能跑是因为 Node 沿目录向上找到了 `x/node_modules`。所以把副本导到 `/tmp` 下跑会全文件报 `Cannot find package 'typebox'`——那是基线环境没搭好，不是代码坏了。副本必须软链到 `x/node_modules`（不是工作树目录）。

**未覆盖**：`arc_*`（151 个文件，旧路线，本切片未触及）与 `clbench_*`（已知 8 项先存失败，上一批已用纯净副本证实与改动无关）。

---

## 6. 证据层级声明

| 层级 | 状态 | Provider / 环境 | 边界 |
|---|---|---|---|
| 功能正确 | **通过** | mock-model，Windows | 全部设计项已实现，见 §5.2：kernel 637 项 629 过，3 项先存失败已归因到 `2824afc`；tsc 43 与基线一致 |
| 全链路可达 | 未验证 | — | §5 的三项探针未跑 |
| 自主采用 | 未验证 | — | — |
| 净收益 | 未验证 | — | — |

**本文全部论断均为读码结论**，除 `pi_algorithm.py:2485`（压缩开关）与 `badba36` 的提交内容为直接读取外，凡标「读码推断」者均未执行验证。

**行号风险**：核实期间另一会话在同一工作树高频提交（`badba36`、`d09f33a` 即其产物），`host_pi.ts` 在两次工具调用之间发生过变动——prune 行已从 `5245`（`badba36`）移到 `5278`（`d09f33a`）。本文行号一律取自 `git show d09f33a:` 的 blob，**动刀前须重新定位**。

**一处自我更正（rev2）**：rev1 断言「探测器信号在 afterSettle 恒不可见」。`d09f33a` 的回退分支使触发计数熬过了 prune，该断言过重，已按 §3.4 收窄为「`output` 丢失 ⇒ `ctx.signal()` 结构性恒假」。缺口仍然成立且仍需修，但严重度与修法都变了。

---

## 6.5 本轮已落地（变更记录，`AGENTS.md:4`）

**A1 + A2 + A6，单文件 `packages/cognitive-harness/src/kernel/task_state.ts` + 新测试 `tests/kernel_task_state_continuity.test.ts`。**

| 项 | 做法 |
|---|---|
| **A6** | 渲染块拆为 prefix（header/owners/facts/task/adapt/claim_history）与**必须存活的 tail**（`active_experiment` + 绑定说明、proposal 行含 `respond with respond_proposal(...)`、recently-settled、`recent_experiments`、`state stale`）。超限时只裁 prefix，tail 原样保留；prefix 裁到零才轮到 tail。裁剪**按原行序严格尾切**，不做「谁短谁活」装箱；裁了就在块内写明 `block trimmed: N chars of the earlier sections omitted`（N 由迭代求定点，因为这行自己也占预算）。**未删任何既有输出**，`claim_history` 行字节不变 |
| **A1** | `TaskStateAdaptLayer.tried_history`，照 `bottleneck_history` 既有写法：被顶掉的条目经既有 `pushHistory` 推入（上限 6），文本为 `strategy -> outcome`；同一性比较 `strategy`，两边都有 `outcome` 时才比 `outcome`。读取端复用既有 `normalizeClaimHistory` |
| **A2** | 新增 `SHARED_OWNED_FIELDS = ["tried"]`，`filterTaskStatePatch` 对 `task` 与 `adapt` 均放行、对 `host` 不放行。三个原 `*_OWNED_FIELDS` 常量保持导出不变。`mergeTaskState` 把 `tried` 的处理移到 actor 分支**之后**的 `applyTried`，两个分支都能到达且不重复历史逻辑；字段物理上仍在 adapt 层。`update_task_state` 的 schema 本就收 `tried`，故**零工具变更、零提示词字节变更**；只有 `owners:` 行改成实话 |

**一处在评审中自我更正**：原设计要求把 `tried_history` 投进 `taskStateView`。核实后撤销——`host_pi_compact_dossier.ts:565` 把整个 view 对象原样铺进 ADAPT dossier，投进去会吃掉 dossier 预算、**改变 ADAPT 臂的提示词字节**，与母案 §10「不改现有臂提示词字节」冲突。而 `ctx.task_state()`（`harness_ctx.py:234-246`）**直读原始 JSON 文件、不经 view**，所以不投影也不丢可达性。已加回归断言钉住。

**验证**：`node --experimental-transform-types --test --test-concurrency=1`，`PYTHONPATH=src`。
- `kernel_task_state_continuity`(新 4) + `kernel_host_pi_codeact`(114) + `kernel_evolution_policy_and_economics`(23) + `kernel_decision_brief_layers`(1) + `kernel_l3_l5_synergy`(6) + `kernel_adapt_dossier_assembly`(4) = **152/152 通过**，无既有断言被改写或削弱。
- `tsc -p tsconfig.harness.json --noEmit`：**43 errors，与基线一致**。
- **失败注入四项**，均红→绿复原：①还原 A6 的硬尾切 → `state stale` 断言红；②让 `applyTried` 不推历史 → A1/A2 两项红；③`filterTaskStatePatch` 去掉 TASK 的 shared 放行 → `ignoredFields:["tried"]` 红；④把 `tried_history` 投影回 view → 新增的 dossier 回归断言红。
- A6 的红灯**不依赖 A1/A2**：夹具只用既有字段撑满 `facts`/`task`/`adapt`/`claim_history`，并用旧算法（`slice(0,1797)+"..."`）对同一文本复算，断言三条尾部行在旧算法下全部消失。这证明 A6 修的是**既有缺陷**，不是为 A1/A2 新造的需求。

**证据边界**：以上全部是 mock-model 下的功能与接线证据。**未验证**：真实模型是否会去读 `tried_history`、恢复出来的尾部是否改变它的下一步动作。按 `AGENTS.md:5`，这两项需要真实 provider 运行。

### 6.5.0 C1 三条的结局（两条已修，一条由我撤回）

| | 结局 |
|---|---|
| **C1①** `ctx.signal()` 在 afterSettle 恒假 | **已由另一会话修掉**：`5e5a564` 在 prune 前快照 `settledSignals`。其后 `81f2660` 又发现更深一层——`loopComponentName` 四个写点全在进程内、从磁盘恢复时不初始化，故凡是带着组件库跨会话的运行，**afterSettle 从来就没跑过**，连 `workflow_schedule` 证据都不写。改为记名为空时回落到真正被派发的对象，并补上 `5e5a564` 欠的红绿测试 |
| **C1②** `unit` 字段装两种钟 | **本轮已修**，见下 |
| **C1③** 键名冲突 | **我撤回，这不成立**。`runRole` 只以 `"digest"` 与 `"checker"` 两种钩子角色调用，而一个组件只有一个 role，故 `digest:X` 与 `checker:X` 不可能并存，按 `entry.tool` 归并不会撞。**同理，回退条目里 `role:"digest"` 也不是捏造**——活路径存进 `latestRoleOutputs` 的本就是钩子角色，同样是 `"digest"`。原 rev2 把防御性的去重循环读成了冲突证据 |

**C1② 的修法**（`workflow_abi.d.ts` + `host_pi.ts` 的 `signalsForWorkflow`）：`unit` 拆成两个诚实的字段——`sequence?`（最新一次运行的**公共事件序号**，回退条目没有最新运行，故**不写**）与文档写明的 `firedAt`（**单元输入序号**，另一条序列，不可与 `sequence` 相比，也都不是 unitId）。回退条目不再捏造 `version: 0`，该字段改为可选并省略。新增 `firedThisUnit?`：`firedAt` 末元素是否等于在飞单元的输入序号——这是策略代码真正需要、而此前无法做出的比较，属**机械事实**（与 `fires` 同类），不是判断，宿主不得为它附加任何解读措辞。去重改为同类相比，且无 `sequence` 的条目永不顶掉有 `sequence` 的。

**验证**：新增 `tests/kernel_signal_view_clock.test.ts`（2）+ `kernel_workflow_use_tracking`(17) + `kernel_workflow_runtime`(25) + `kernel_host_pi_codeact`(114) + `kernel_automatic_role_once`(1) + `kernel_pure_meta_primitives`(6) = **165/165**。tsc 43，与基线一致。失败注入两种（置 `undefined`；改成与 `unitId` 相比）各自转红，复原转绿。`registerTool` 仍 23，`Detector fires:` 提示行字节未动。

**两点余留**：①`workflow_abi.d.ts` 的文本经 `host_serve.ts:2649/:2659` 的 `api` 字段返回，故这些文档注释会出现在**旧路线**的提示里（`host_pi.ts` 无此读取）；②`solveStep` 里回退分支罕见——探测器在每个输入前重跑，单元边界清掉的通常立刻被填回，测试是靠 6 条输出上限才够到它的。

### 6.5.2 A3/A4/A5、C2 与 P1 收尾

**A3（consult 不再把失败说成成功）**：`runEvolutionSession` 早就产出的 `termination_reason` / `error_detail` / `partial_findings` / `next_experiment` 现在透传出来，隔离路径与 `readonlyVerify` 路径都改。此前超时、轮次耗尽、正常结束但没写 note 三者返回同一句 `isolated consult finished: incomplete`。另外，超时的具名子代此前被记为 `ok: true`，现改为按真实结束原因记账。工具描述与 `AgentOptions` 注释各加一行点名新字段——不写等于悬空产物。

**A4（告诉子代它能读什么）**：隔离子代系统提示新增三句事实——可在 `python_probe` 里 `import harness_ctx` 调 `task_state()/solutions()/refuted_directions()`；**不能发布**（`@ctx.tool` 无效、`revise/restore/retire` 抛错）；**绝不可调 `log_experiment()`**（见 §5.1 的账本继承发现）。dossier 复用 `summarizeExperimentLedger` 带上父代最近 3 条证伪方向，空则整键省略。具名 consult 走 `role.body`，这段话只到达临时 consult——按设计如此，未注入 `role.body`。顺带把 `harness_ctx.py` 那句自相矛盾的报错文案改成"父代运行的 probe"。

**A5（子代做过什么要留痕）**：`write_isolated_file` 与子代的 tool/finish/error 事件现在都经 `recordProcess` 落 `process-evidence.jsonl`，一律带 `actor: "task_child"`——否则 `recordProcess` 默认记成 `task`，子代的活会算在父代头上。只记名称、计数、引用与状态，不记文件内容与模型输出。

**C2（外层终于记得住事）**：`ctx.recall()`（读快照，零 op）/ `ctx.remember(value)`（RPC，花 1 op），存在 `task-state.json` 的 `policy_state`（host-owned，TASK/ADAPT 的 patch 会被 `filterTaskStatePatch` 丢弃，内层经 `ctx.task_state()` 只读可见）。守卫 `POLICY_STATE_MAX_BYTES = 4096`，**超限或非法一律拒绝并保留旧值**，不截断——截断后的 JSON 不可解析，程序会误以为存住了。不进 `TaskStateView`、不进渲染块。写入记 `policy_state_write`（只记字节数），**刻意不发 `state_update` 事件**，因为 ADAPT dossier 按该类型列 `recent_state_updates`。

> **C2 落地中改掉的两处**：①`recall(): Json` 在 strict 编译下让 `ctx.recall().myCounter` 直接发布失败（子代理前三稿被静默拒、工作流根本没跑）。收窄为 `Record<string, Json>`，守卫同步强制"必须是对象"，否则签名就是谎话。改完测试 body 少了三行样板。②我自己写的 `policy_state_write.bytes` 用了 `.length`（UTF-16 码元），与守卫的 `Buffer.byteLength` 口径不一致，非 ASCII 会对不上，已改。

**P1 `SettleOutcome`**：补 `improved` / `noProgress`。默认 afterSettle 一直在读 `outcome.improved`，活路径恒 `undefined`，那些分支从来走不到。**三值语义**：不可比时两个键**一并缺席**，缺席 ≠ 未改进。`modelFailure` 仍不填——活路径没有这个概念，不编造。

**P1 `friction_counts.ts` 移植：决定不做。** 它测的是**组件发布前后窗口的摩擦**（按 review pass、按评测单元、带 `pass_named`），与 `detectorFires`（Agent 自写探测器每单元触发次数）**不是同一批对象**。母案列它只是说 D4 有"现成形状"可借，而 D4 已用 `detectorFires` 另行实现。现在移植等于为本切片零消费端的需求引入第二套测量子系统，还会拖进 `diagnostic_snapshot` / `process_evidence` 并改动 dossier——正是 `AGENTS.md:6`「加机制前先比较简化与复用、并计入运行成本」要拦的那类。

### 6.5.1 P1 两项（SDK 侧，零提示词成本）

趁 `host_pi.ts` 被另一会话占用时做的、文件完全不重叠的一批，只动 `packages/cognitive-harness/src/harness_ctx.py`。

- **两侧键名对齐**：`ctx.refuted_directions()` 增补 `id`（取自行的 `experiment_id`）与 `branch`，使其成为 TS 侧 `experiment_ledger.ts:100` 那组键的超集。**只改 Python 侧**——TS 侧那份会渲染进 ADAPT dossier，加字段等于花臂的提示词预算；Python 返回值不花。去重键与顺序未动。
- **两份账本可对账**：`log_experiment(parent_sha=...)` 此前是不校验的自由字符串，于是"本地说它派生自 X"与官方账本无法联接。新增 `_resolve_parent_sha`：按 `sha8` 前缀匹配 `ctx.solutions()`，命中写 `parent_sha_resolved: true` + `parent_sha8` + `parent_iter`，未命中写 `false`，**官方账本读不到时三个字段一概不写**。**绝不拒绝、绝不抛错、绝不丢行**——宿主记录事实，不审查 Agent 的声明；`log_experiment` 不得因此多出一种失败方式。
- **配套的调用点**：`parent_sha` 原本不在 `ctx.help()` 的签名行里，没人会填它，新字段就是悬空产物（`AGENTS.md:7`）。已补进 `help()` 文本——该文本是 Agent 按需调用才返回的，**全仓无宿主调用点，故不占常驻提示词**。

**验证**：`PYTHONPATH=src python -m pytest`，新增 `tests/test_harness_ctx_ledger_join.py`。`test_harness_ctx_ledger_join` + `test_harness_ctx` + `test_harness_ctx_cache` = **39 passed**。失败注入三项（删 `id` 行 / 删 `branch` 行 / 把 `record.update(_resolve_parent_sha(...))` 换成 `pass`）各自转红、复原转绿。四种匹配情形另经直接冒烟核对：命中（含大小写与 8 位精确）、未命中、非 hex、无官方账本。

**一处既有失败与本批无关（已独立核实）**：`test_auto_research_self_harness_smoke.py::test_non_blocking_experiment_request_reaches_parent_inbox_and_status` 抛 `JSONDecodeError`。在 `git archive HEAD` 的纯净导出上同样复现，且该文件 **0 处引用 `harness_ctx`**。未修，也不在本切片范围。

### 6.5.3 把建成的东西接到台面上：ABI 可见性、首轮派发、内层归因

三件事，主题是同一个——**载体已经封口，但 Agent 够不着**。

**① 外层 ctx 的调用面此前在活路径上零出现（本切片最大的一处悬空）。** `workflow_abi.d.ts` 的全文只经 `host_serve.ts:2649/:2659` 的 `api` 字段返回，那是旧路线；`host_pi.ts` 对它**零读取**。活路径上 Agent 唯一能看到的是 `MINIMAL_ORCHESTRATION_TEMPLATES`（`host_pi.ts:286`），而它只演示 `ctx.step` 与 `ctx.deliver`。于是 `ctx.signals()` / `ctx.signal()` / `ctx.incubations()` / `ctx.recall()` / `ctx.remember()` / `ctx.runAgent(…,{isolatedWorkdir})` 这一整条 P0 电线**建好了、通了、没人知道它在**——正是母案 §0 与 `AGENTS.md:7` 要拦的形态。

修法走**两条都是工具返回值**的通道，**不花常驻字节**：失败提示（`:6671`，经模板）与**成功发布 orchestration 的回执**（`reflect_component` 的返回处）。注册工具的描述、schema、系统提示一律未动，`registerTool` 仍 23。同一份文案另加进 `harness_ctx.help()`——该文本全仓无宿主调用点，Agent 问了才返回，成本为零（沿用 §6.5.1 给 `parent_sha` 立的先例）；Python 侧**能发布不能执行** orchestration，恰恰是最需要被告知的一侧。

文案里有两条不是成员、但不写就会让首稿撞墙的事实：**发布门**——`solveStep` 不调 step/deliver/submit 会被 dry run 拒（`workflow_runtime.ts:447`）；以及母案 §11 记下的那个坑——`SignalView.output` 类型是 `Json`，`s.output.fired` 过不了发布期类型检查（TS2339），读「是否触发」必须走 `ctx.signal(name)`。另外 `ctx.submit` 按它在本宿主上的**实际行为**写：solveStep 的 handler 返回 `deferred_to_native_submission`，动作仍由原生提交工具做。

测试用**机械方式**钉准确性，而不是靠人眼核对：从 `workflow_abi.d.ts` 的 `interface WorkflowCtx` 解析成员集，从返回文案解析 `ctx.X(` 成员集，断言**两集合相等**（双向，既防多写也防漏写）；另发布一份用 `s.output.fired` 的 body 断言回 TS2339；再断言该标记**从不出现在 systemPrompt 里**。

**② E-3：首轮 `solveStep` 派不出内层回合。** `consultContext` 唯一的赋值点在 `before_agent_start`，而外层程序的 solveStep 跑在 `_cognitive_sync` 命令里（`host_pi.ts:4711` 注册，输入事件分支在其后）——**它先于本次运行的第一个模型回合**，于是那条 `!consultContext` 守卫恒真，首轮 `ctx.runAgent()` 返回 `consult unavailable at unit start`。

**不是无解，也不需要伪造上下文**：Pi 的 `RegisteredCommand.handler` 签名本就是 `(args, ctx: ExtensionCommandContext)`，而 `ExtensionCommandContext extends ExtensionContext`，带着同一个 `model` / `modelRegistry` / `thinkingLevel`；`pi_extension.ts:853` 的 wrapper 也早就把 `ctx` 透传给了内层 handler。所以改为：sync 开头在**尚无可用上下文时**接收这个真上下文（`!consultContext?.model && commandCtx?.model`）。不覆盖已有的那个，不编造任何字段。

**③ E-4：内层回合的账记不出是谁派的。** `child-usage.jsonl` 原本只有 `kind`（`consult` / `consult_verify` / `consult_isolated`），而外层程序派发与 Agent 自己调工具**产生完全相同的 `kind`**，账上无从区分，母案 §9.3 的 H1/H2 因此没有归因面。新增 `via`，取值 `workflow_solveStep` / `workflow_afterSettle` / `workflow_beforeSubmit` / `agent_tool` / `agent_probe`（最后一个是 `workspace_tool_bridge.py:72` 那条 harness op）。**从五个调用点各自传进来，不在写入处猜**；未标注的行表示「这个调用方还没被教会说」，刻意不默认成 `agent_tool`——缺席好过贴错标签。ADAPT 评审自己那条 usage 行不带 `kind`、也不是 consult 意义上的子回合，未动。

**④ 冻结门（`tests/kernel_substrate_graduation.test.ts`）四选三转真。** `[C2]`（`ctx.remember`/`ctx.recall` 跨进程携带后逐字读回，并断言 TASK 的 patch 写不进 `policy_state`）与 `[E-2/A3]`（provider 抛错的隔离子代返回 `termination_reason: "error"` + `error_detail`，且具名子代不被记为成功调用）本就已在 `153d771` 落地，现改为真执行；`[E-3]` 随 ② 一并转真，夹具走**跨进程携带组件库**的真实形态——新进程的第一次 sync 就跑 solveStep，全程不调 `before_agent_start`。`[Fail-Loud]` 按要求保留为 todo。

**验证**：`kernel_substrate_graduation` + `kernel_workflow_policy_state` + `kernel_consult_handoff` + `kernel_settle_outcome_fields` + `kernel_host_pi_codeact` + `kernel_workflow_use_tracking` + `kernel_workflow_runtime` + `kernel_isolated_child_reach` = **190 项，188 过、0 失败、1 跳过、1 todo**（改动前为 188 项 / 183 过 / 4 todo）。`tsc -p tsconfig.harness.json --noEmit`：**43 errors，与基线一致**。`test_harness_ctx` + `test_harness_ctx_ledger_join` = 30 过。`registerTool` 仍 23。

**失败注入七项，均红→绿复原**：①模板去掉 ctx 文案 → 被拒发布的断言红；②成功回执处置空 → 成功发布的断言红；③`help()` 非 starter-pack 分支去掉 → Python 断言红；④回退 sync 的上下文接收 → E-3 报 `consult unavailable at unit start`；⑤`child-usage` 去掉 `via` → graduation 4 红；⑥把 solveStep 派发标成 `agent_tool` → 同一测试的「两者必须不同」红；⑦`policyStateForWorkflow` 返回 `undefined` → C2 的携带后逐字读回红。

**与本批无关的既有失败（已用 `git archive HEAD` 的纯净导出复核，HEAD 上同样红）**：`clbench_extension` / `clbench_domain_policy` / `kernel_pure_meta_primitives` 三个文件里共 10 项，以及 `test_harness_ctx_cache.py::test_clean_slate_stub_preserves_harness_cache`。未修，不在本切片范围。

**证据边界**：以上全部是 mock-model 下的功能与接线证据。**未验证**：真实模型看到这份 ctx 文案后会不会去写带 `ctx.signal()` 分支的外层程序、首轮派发的隔离候选是否改变它的下一步。按 `AGENTS.md:5`，这两项需要真实 provider 运行。

---

## 7. 与母案的关系

- 母案 P0 的 **D1 已完成**（`badba36`）。本文 C1 是对它的收口，不是重做。
- 母案 P0 的 **B 项降级**，**E-5 改性质**，**「抗压缩」撤销立项**（§1）。
- 母案 P0 的 T / D2 / D3 / D4 / S1 / M 不在本切片范围内，维持母案排期。
- 本文新增母案未列的两项，且判为最高性价比：**A1（`tried` 无 history）** 与 **A2（ADAPT 不上班导致唯一写入者缺席）**。
- 母案 P0 的 **D4 已完成**（`d09f33a`：按单元计的触发次数 + 输入序号，经独立提示行回报，熬过单元边界清理）。
- **ADAPT 唤醒源**见 §4.5，与母案 §3.4/§10 的约束性决定冲突，列为待裁决。

### 7.1 范围边界：本切片封的是载体，不是策略

落完 A1–A6 + C1–C4，得到的是「**一个完整、可编程、不丢记忆的物理载体**」：TASK 能持续累积尝试记录且不被覆盖、不被尾切；父子小黑屋双向打通；外层能读到探测器信号并跨调用记住自己的决定。

**它不包含上层搜索与进化策略算法**——母案附录 A 列的四类（QD 生态位、UCB/多保真筛选、不确定性代理采集、帕累托超体积奖励）一个都没装上。按母案 §A.1 的全词搜索，这些在 `packages/` 与 `integrations/` 里仍是**零命中**，当前实跑的仍是单线最优父代贪心爬坡。

所以「平台期稳定突破」这个目标，本切片只负责把地面铺平（母案 §A.4 的映射关系），**下一刀是在 C4 的 Python 重活工具 + 极简 TS 胶水 + C2 的 `recall/remember` + C1 的探测器信号之上，装一份可读可改可进化的默认策略代码**。不要把「载体封口」当成「策略封口」。
