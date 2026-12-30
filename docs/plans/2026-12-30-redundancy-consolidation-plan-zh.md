# 冗余与 ad-hoc 实现的收敛方案（2026-12-30）

## §0 本文地位

- **上游输入**：① Gemini 架构图谱（30 模块 × 5 层，基于 `6a9fa63`，分类 core/adhoc/dangling/redundant）；② `2026-12-30-self-evolution-mechanism-positioning-zh.md`（双轴定位）；③ `2026-12-30-self-evolution-optimization-blueprint-zh.md`（双股 L0–L5 / J0–J4，已落地）。
- **本文只管一件事**：把"同一个事实有多个产地"的部分收敛掉。不重述双轴，不碰变异轴的能力清单（V1–V7），不动 B 线（σ 标定仍被预算授权阻塞）。
- **核实基线**：`tesla-pure-meta` @ `8f1a4ed`，全部断言经执行核实，附 `file:line`。图谱基于 `6a9fa63`，落后两个提交。

---

## §1 对图谱的五处更正（必须先读，否则会按错的处置表删代码）

图谱的 disposition 表直接驱动"删/冻/换"决策，其中五条与代码不符：

1. **`control_plane.ts` 不是零调用**（图谱判 freeze，理由"仅连旧宿主"）。
   运行期路径：`host_pi.ts:11` → `kernel_runtime.ts:22` → `kernel_runtime.ts:162` `new ControlPlane({ budgets: options.controlBudgets, log })`。`host_pi.ts:258` 只是类型引用（运行期擦除），不构成"未接线"。**按图谱冻结会摘掉在跑的预算面。**

2. **`python_workspace.ts` 不是"双份同名、双边漂移"**。
   `kernel/python_workspace.ts` 73 行是实现；`integrations/frontier_engineering/python_workspace.ts` 6 行只是包装（`:2` 导入 `createWorkspaceKernel`，`:4-6` 用固定 scratch 路径调用），**且零引用者**。真问题不是双边不一致，是一个死文件。

3. **"新组件发布当轮被扣掉一个观察窗"在代码里不成立**。
   `kernel_runtime.ts:785` 的 `activate()` 确实在结算之前，但 `host_pi.ts:5990` 在 `publish` 之后立即 `activate()`（另有 `:2356`、`:4262`），而 `kernel_runtime.ts:313` 会清空 `pending`，所以 close 时那次几乎总是空操作。**真实机制是另一件事**：发布者自身的观测会走到 `trial_controller.ts:419` 把 `remaining` 减一。J3 已改为按 publication 判定，P-6 已关闭。
   → 结论不变（发布当轮的窗口账要修），但**原因诊断要改**，否则会去改 close() 顺序而问题照旧。

4. **一批被标成"悬空/半接入"的模块其实在跑**，只是经 `kernel_runtime` 而非 `host_pi` 直接 import：
   `default_policy`（`KR:327`、`:331`）、`policy_engine`（`KR:331`）、`evolution_gate`（`KR:164` 构造）、`workflow_trial`（`KR:666`、`:722`）、`method_skill`（`KR:121`）、`continuity_state`（`KR:110`）。
   它们是**"已接线但惰性"**，不是"没接线"。处置应从 `isolate` 改为 `keep-but-inert`：删它们要动 `kernel_runtime` 的调用点，不是删文件。

5. **`valid_rate` 只在离线工具修了，内核谓词没修——这比没修更坏一档**。
   `6a9fa63` 改的是 `tools/run_core_ablations.py:327-357` 与 `tools/compare_arms.py`（按 run 重算）。内核侧两个过滤器仍然各管各的：
   - 窗口扣减用 `trial_controller.ts:410-414` 的局部 `isVerdict`（排除 `authoritative===false` / `duplicate` / `infraError` / `submitted===false` / `evaluated===false` 五类）；
   - 谓词分母用 `trial_controller.ts:231` 的 `authoritative !== false` **一个条件**，`:272` 据此算 `observed`。
   `kernel_runtime.ts:885` 只把 `authoritative` 设成 `provenance==="evaluator"`，`:890-893` 把另外四个标志传了下去**但没人读**。
   → 内核侧两个过滤器是真分叉，已由 F1 收敛。
   **更正（2026-12-31）**：初稿还说「同一个 `valid_rate` 有两个产地且会给出不同的数」，这个说法不准确。离线那个量是 `scored_evaluations / attempted_iterations`（run 级吞吐），和内核那个「试炼窗口内合格观测的比例」**根本不是同一个量**——是**同名异义**，不是同题异答。所以正确的处置不是让 `compare_arms.py` 去消费内核判定（那会把两个不同的问题混成一个），而是让两边都**自带 basis**：离线侧早已输出 `valid_rate_basis`，F1 已补上内核侧的分子分母两项。

---

## §2 排序依据：按"能不能产生错判决"排，不按模块数排

图谱把 L2（自进化微内核）标绿、L5（上下文）标红。按维护成本这是对的，按**结论有效性**这是反的：

> 没人调用的冗余模块不可能产出一个错误的判决。活着的口径分叉可以。

所以本方案的优先级是：**判决路径上的分叉 > 分支分叉 > 死码删除 > 重写**。L5 的 5 套记忆库再难看，也只花人的时间；`valid_rate` 两个产地会让每一条实验结论失去可引用性。

另一条提醒：按类别计数（core/adhoc/dangling 各占百分之多少）会把"降低告警数"变成目标，而 positioning §3 已把"以载体规模为目标"列为排除边界。**本方案不设任何"删除 N 行"的目标**。

---

## §3 Tier 0 · 判决路径上的口径分叉（A 线，无需预算）

### F1 · 判决资格合为一个产地
- **现状**：两个过滤器回答同一个问题"这次观测算不算数"（`trial_controller.ts:410-414` 五条件 vs `:231` 一条件），外加 `tools/compare_arms.py` 第三个产地。
- **改法**：把 `isVerdict` 提成导出的单一谓词（名字建议 `isVerdictObservation`），窗口扣减与 `valid_rate` 分母共用；`kernel_runtime.ts:890-893` 传下来的四个标志必须被它读到；离线比较器改为消费内核导出的同一判定，不再自行重算。
- **验收**：构造 duplicate / infra_error / 无提交三类观测各一条，断言"窗口未扣减"与"未进入 `valid_rate` 分母"同时成立；并断言内核与 `compare_arms.py` 对同一 run 给出同一个 `valid_rate`。
- **证据层级**：★ 可执行核实。

### F2 · `success_predicate` 只有一份字段表
- **更正（2026-12-31，推翻本文初稿）**：初稿说「P3 schema 暴露在两个分支上都还没修」，**这是错的**。`3ddb0fe`（随 Tier 1 合并进来）已经把 `target` / `min_delta` 同时补进了 TypeBox schema 与描述串，描述串还写明了三个正交旋钮与「threshold is a legacy alias for target」。我当时是用一条被 `head -20` 截断的 grep 下的判断——**又一次「最严重结论未经可执行核实」**。
- **因此 F2 的缺陷已不存在**，剩下的只是复发风险：字段表仍由手工维护在三处（`normalizeSuccessPredicate`、TypeBox schema、描述串），而且它**已经真的漂移过一次**。
- **已落地的做法**：`SUCCESS_PREDICATE_FIELDS` 作为唯一字段表导出，`normalizeSuccessPredicate` 据此**拒绝未知键**——此前 `targett: 0.9` 这类拼写错会被静默丢弃，组件随后按一条没人施加的标准被晋升，正是「回执自洽而不真」。
- **验收（已通过）**：`tests/kernel_success_predicate_contract.test.ts` 断言 schema 键集、描述串、内核接受集三者一致，任一处漂移即红。

### F3 · 单一激活边界 —— **已评估，决定本轮不做**（2026-12-31）
- **现状**：`activate()` 五个入口（`host_pi.ts:2463`、`:4361`、`:6094`，`kernel_runtime.ts:777` toolsCompleted、`:785` close）。
- **不做的理由**（两条，均经核实）：
  1. 原定的缺陷陈述「发布当轮丢一个观察窗」在代码里不成立（见 §1.3），F3 因此失去了它的正当性来源；
  2. 这个顺序现在是**被依赖**的：`kernel_runtime.ts:822` 的注释写明「host_pi calls activate() immediately after publish, so the call lands *after*…」，J3 正是按 publication 判定发布者自调用才关掉了 P-6。贸然收口会把 P-6 重新打开。
- **真正的残余风险**不是入口多，而是「activate() 幂等且顺序无关」这条不变量**没有任何测试**。下一次动它之前应先补这条测试，而不是先合并入口。
- 另注：该区域正被并行会话改动（组件库 / evolution_gate / compact_dossier），应等那片落定。

### F4 · `changed_components` 单一产地
- **现状**：两份 diff 实现（`host_pi.ts:2395-2404`、`:3610-3618`）加两套下游过滤（`:566`、`:579` 丢 retired；`:6422-6423` 保留 retired）。同一个问题"这轮变了什么"，四个答案。
- **改法**：一个 diff 产地 + 一个显式过滤点，retired 的去留写成参数。图谱说的"计算时过滤掉退役项"**不成立**（计算时是保留的，`:2403` 带 `retired:true`），但下游分叉是真的。

### F5 · 把死锁路径的缺省方向改对
- **现状**：`host_pi.ts:449` `const kernelEnabled = () => workspacePolicy?.enablePythonTool !== false;` —— `workspacePolicy` 为 undefined 时结果是 **true**，即缺省打开持久 Python 内核；而 Frontier 侧缺省是关（`pi_algorithm.py:96` `"enable_python_tool": False`，`pi_extension.ts:543`）。另外 `host_pi.ts:445-448` 在 `kernelEnabled` 定义之前（`:447`）就调了 `taskPythonRuntimeIdentity()`，它会 `spawnSync("python", …)`（`pi_task_python.ts:39`），`python` 不在 PATH 时抛 `environment_unavailable`（`:43-44`）。
- **改法**：缺省改为显式关闭；探测移到门之后。
- **为什么算 Tier 0**：P-4 死锁（约 256s 卡死）只在非 Frontier 路径上被缺省打开——这是"冻结"写在文档里、代码里却缺省开着的典型。

---

## §4 Tier 1 · 把分支分叉收回（全仓最大的一处冗余）

这一层是**外部可见/不可逆**操作，须用户逐项确认后执行。

1. **`codeact-stage-e` 的 5 个提交不在 `tesla-pure-meta`**：`420d011`(P1) / `3ddb0fe`(V5 组合边) / `7bdbea9`(`-I` 丢 `PYTHONPATH`) / `eb97ce5`(陈旧 import，因果闭合) / `271d939`(按入口函数绑定)，共 10 文件 +496/-12。它只缺 tesla 的两个提交（`3c41d16`、`8f1a4ed`），冲突面小。
   **两边都在改 `host_pi.ts`（7321 行）**，拖得越久成本越高。建议：先合 stage-e 进 tesla，再开 Tier 0。

2. **`worktree-codeact-migration` 是一条幻影分支**：`git rev-parse` 显示它与 `main` 是同一个 commit（`73698c4`），零自有提交。
   → 之前"全量 CodeAct 迁移由并行会话在推进"的记录**不成立**。不要再把 L3/L5（工具面收窄、薄面板、`.harness_view`）当成"别人在做"而跳过；也不要据此认为 WASI/QuickJS 已被删。

3. **`tesla-pure-meta` 相对 `main`：183 ahead / 86 behind**。那 86 个提交是后续所有合并成本的来源。本轮**不建议动**（会把评测基线搅乱），但要立账：任何"把旧宿主归档"的动作都与这条分叉耦合。

---

## §5 Tier 2 · 删死码的正确入口是 `index.ts`，不是 `rm`

### 已核实的零主路径模块
| 模块 | 行数 | 唯一引用者 |
|---|---|---|
| `kernel/wasi_python_host.ts` | 19 | 无任何引用者 |
| `kernel/wasi_python_kernel.ts` / `_worker.ts` / `_kernel.py` | 114 / 31 / 79 | 仅 `python_workspace.ts:6`，经 `host_serve.ts:354/2205/2272` 的 `python_wasi===true` |
| `kernel/context_compiler.ts` | 108 | `host_serve.ts:20`、`index.ts:42` |
| `semantic_compaction.ts` | 55 | `host_serve.ts:16`、`index.ts:18` |
| `kernel/reasoning_projection.ts` | 107 | `host_serve.ts:19`、`context_compiler.ts:1`（类型） |
| `kernel/fact_projection.ts` | 178 | 仅 `index.ts:40` |
| `domain_trial.ts` | 14 | 仅 `index.ts:15` + 测试 |
| `integrations/frontier_engineering/python_workspace.ts` | 6 | 无 |
| `layered_*` 中 8 个文件 | — | `host_pi` 只用到三处：`H:18` `layered_loop`、`H:24` `layered_orchestration_compiler`、`H:26` `layered_orchestration_contract`（13 文件共 1684 行） |

### 关键事实：绿色测试套相当一部分在给没人跑的路径作证
`packages/cognitive-harness/src/index.ts` 只有 46 行，`package.json` 没有 `exports`/`main` 字段，**没有任何生产代码引用这个 barrel——只有测试引用它**。而 208 个测试文件里：碰 `host_pi`（真实主路径）的 **21** 个，碰 `layered_*` 的 **31** 个，碰旧宿主的 5 个。
→ 这正踩在四层证据纪律上：测试通过不等于主路径被覆盖。

### 执行结果（2026-12-31）：上表大部分**不是死码**，实际可删的只有 2 个文件

本轮没有按「收窄 `index.ts` → 看什么炸」的办法做，因为那只会炸出测试、炸不出真相。改为对真实入口做**运行期导入闭包**（`tools/check_reachability.mjs`，已随本轮落库，`npm run check:reachability`）。两处使它与初稿结论不同：

1. **`import type` 必须先排除**。算上类型边时，78 个源文件里有 **75 个**显示为「主路径可达」——只因 `frontier_adapter.ts` 从 `host_serve.ts` 取了一个 `ServeRequest` 类型。排除类型边后主路径闭包是 55 个。
2. **`demo/`（189 个文件）和 `host_serve` 都是活消费者**。`host_serve.ts` 由 `integrations/frontier_engineering/algorithm.py:24` 经 `runtime.ts` spawn，是活入口；`layered_env_adapter` 与 orchestration 四件套（coordinator/persistence/projection/evaluator）被 `demo/arc_layered_extension.ts` 等真实使用。
   **我在这上面犯了错并已回滚**：首轮扫描漏了 `demo/`，误删这 5 个模块，`tests/arc_layered_extension.test.ts` 当即炸出 `ERR_MODULE_NOT_FOUND`，已全部恢复。

**真正零引用（无运行期引用、无类型引用、无符号引用）的只有两个**，已删（`ec00a54`）：
- `kernel/fact_projection.ts`（179 行）+ `tests/kernel_fact_projection.test.ts` + barrel 行——它唯一的「生命迹象」就是 barrel 和自己的测试，正是本轮要找的形状；
- `kernel/wasi_python_host.ts`（20 行）。
  注意 WASI 另外三个文件（`wasi_python_kernel.ts/.py`、`wasi_python_worker.ts`）**不可删**：经 `python_workspace.ts` 挂在 `host_serve` 的 `python_wasi===true` 分支上。

**结论要改写**：「不在 Pi 主路径上」**不等于**「不可达」，更不等于「可删」。初稿按前者估的约 800 行可删是错的，真实数是 199 行。剩下那 4456 行（`host_serve` 一族）不是死码，是**第二条活路径**；要动它得先决定 `algorithm.py` 那条线的去留，那是一个产品决定，不是清理动作。

**明确不做**：本轮不删 `host_serve.ts`（有活 spawner），不删 `demo/`。

---

## §6 Tier 3 · 明确延后（附前置条件）

- **MWLE / VoC 不重接**。σ 未标定前打开在线权重学习严格有害（零效应下 window=3 promote 74.6%）。维持 blueprint §6 的冻结。
- **持久 Python 内核：冻结 ≠ 可删**。`host_pi.ts:19`、`:20` 直接 import 它；可删的是 WASI 那四个文件（243 行），不是它。本轮只做 F5 把缺省方向改对。
- **L5 薄面板 / `.harness_view` 允许开工，但必须带两条不可逆时序约束**：① D-4 已拍板为**离线评测**留出集，该决定必须先于任何只读视图目录动工（留出集被看过一次即永久作废）；② 代码执行边界的 record/replay 必须先于用户态代码执行扩面（现有 cassette 只录模型调用边界）。
- **`harness_ctx` 的 `ctx.trace` / `ctx.self` / `ctx.metrics`**：两个分支上都还不存在（`harness_ctx.py` 1959 行目前是扁平函数，无 `ctx` 命名空间）。属变异轴补齐，排在 Tier 0 之后。

---

## §7 排期与证据层级声明

- Tier 0（F1–F5）与 Tier 1 合并，属 **A 线，不需预算授权**，可立即开工。
- Tier 2 在 Tier 0 之后做（顺序颠倒会误删 §1.4 那批）。
- **B 线（P0 σ 标定 → P2 → S8-A → S9）仍被预算授权阻塞**：仓库无 `runs/`，全部历史只有 `tmp/` 下 13 个 mock 运行 62 行，携带 `paired` 的 0 行。
- **本方案不产生任何"净收益"级结论**。全仓证据上限仍是"功能正确 / 全链路可达"，没有真实 provider 配对对照。P0/P2 修完前，Negative Evolution Rate 一类指标不得进入主张。

---

## §8 未核实项（会改变上述判断的）

1. TypeBox 是否剥离未声明的键——决定 F2 是"模型不知道可以发"还是"内核根本收不到"。
2. `host_serve.ts:397` 喂给 `trialBaselineScore` 的回调实际算什么（`kernel_runtime.ts:302` 的 baseline 是单次观测，但上游可能已聚合）。
3. duplicate 行是否带 `provenance:"evaluator"`——决定 F1 当前的实际误判率。
4. `main` 那 86 个提交的内容未审，§4.3 的成本估计因此是下限。
5. `host_pi.ts:447` 抛出的 `environment_unavailable` 是否被调用方捕获。
