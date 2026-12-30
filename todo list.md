# 机制悬空审查 · 待办（2026-12-29/30）

> **执行口径以蓝图为准（2026-12-30）**：优先级与批次已由[自进化优化蓝图（共识版）](docs/plans/2026-12-30-self-evolution-optimization-blueprint-zh.md)接管，该文已拍板三项决策（CodeAct 本轮只做 G-ENV 但不得堵死 code 化、瓶颈识别由宿主全量呈现客观量、双股并行）。本文此后只作为**机制悬空这一类缺陷的证据台账**使用，不再单独排优先级。
>
> 对应关系：本文 A1/A2 → 蓝图 **L1**；A3 与 C1 → 蓝图 **L2** 一并处置；B1 → 蓝图 §5 已转为指标口径声明；A4 的守卫方案 → 蓝图 **L1** 的验收条件。

本文只收"设计了机制但运行时难以触发"这一类缺陷。配套：[现状报告](docs/reports/2026-12-30-self-evolution-current-state-zh.md)、[架构审查](docs/self-evolution-architecture-review-2026-12-29-zh.md)、[遗留事项](docs/self-evolution-open-items-2026-12-29-zh.md)、[能力获取与使用](docs/plans/2026-12-29-capability-acquisition-and-use-zh.md)。与[延后研究事项](docs/deferred-research-todos.md)不是同一份清单。

判据沿用架构审查 §9.5：**该缺陷是否让自进化臂系统性地劣于该机制本该有的样子？** 是则为消融混杂因子，开跑前必修；否则为对称噪声，可延后。

标注：★ = 亲自核实；◆ = 可执行核实（dry-run 产物实测）；○ = 子代理报告，未复核。

---

## A. 开跑前必修（臂级混杂因子）

### A1 ◆ CL-Bench 上 `phase4_stage4_floor` 是自己跟自己比

dry-run 实测 `B1_periodic` 与 `B1_periodic_stage4` 的命令与环境**逐字节相同**（仅 run_id 不同，token delta 为空集）。

- clbench builder 不转发 `job_execution_facts` / `historical_trace_replay`（`tools/run_core_ablations.py:170-209,228-240` 的映射里没有这两个键）。
- `B1_periodic_stage4` 带 `clbench_arm`（`config/ablations/phase3_pure_meta.json:141`），而 `:310-311` 的守卫只检查该键**是否存在**，故放行。
- `B1_job_facts` / `B2` 反而安全——它们没有 `clbench_arm`，被守卫挡掉。漏的是带 `clbench_arm` 的那个。

专为"Stage 4 功能与周期地板共存"新建的 wave，在该 benchmark 上测不到任何东西。

### A2 ◆ P0 在 CL-Bench 上等于 P1

同法实测，逐字节相同。`config/ablations/step1_evolution_policy.json:48` 的 `"benchmarks":["frontier"]` **全仓无读者**；`:50` 给了 `clbench_arm` 让守卫放行；clbench builder 从不发 `review_mode`。RQ3 的双轨对照在该 benchmark 上不存在。

### A3 ★ `review_mode` 一个默认值吊起整条需求驱动机器

`packages/cognitive-harness/src/kernel/host_pi.ts:5317` 以 `(options.reviewMode ?? "unified") === "unified"` 把 `:5321-5332` 整段排除——`strategyEveryN`、`strategy_l4_l5_overdue`、`extraStrategyPass`、`dual_l1_l3_and_l4_l5` 全在 else 分支里。`:5010` 的 `demandDue` 同样要求非 unified，于是 `task_demand` 与 `urgentDemands` 在统一模式下永不唤醒 ADAPT。

默认即 unified（`integrations/frontier_engineering/pi_algorithm.py:93`），phase3/phase4 全部变体都不设该键，唯一设 `dual_track` 的 P0 又在 CL-Bench 侧被 A2 吃掉。而 `pi_extension.ts:637,663` 照旧把 `strategyEveryN` 设为 8，外观上像一条活节律。

### A4 建议的共同修法（待讨论，尚未实施）

A1/A2 同源：启动器接受了一个该 benchmark 根本不消费的区分性字段，且不报错。候选守卫——**所选臂之间的差异字段若全部落在当前 benchmark 不转发的集合内，则拒绝开跑**。与 2026-12-30 已修的 `--periodic-every-n` 静默丢弃是同一处、同一类。

---

## B. 报告口径（不改代码，改指标定义）

### B1 ★ keep/revert 只覆盖 Agent 主动下注的那部分能力

两条独立成因，结论一致：

- `host_pi.ts:203` 的 `successPredicate` 只有 `:324` 一个读者，全仓无调用方提供 → `verifiedOutcome()` 恒 false → `:371` 的 `advisoryTrials: ... || !verifiedOutcome()` 恒为真。无谓词组件的判决路径（`trial_controller.ts:418-428`）因此只能产出 `inconclusive`。
- `automaticComponent`（`kernel_runtime.ts:223-226`）只覆盖 prompt / orchestration / 自动 role 工具 / 带 `when` 的 skill；`:354` 据此入队。无 role 无谓词的普通 `tool` 根本没有 trial 记录。

**判决通道只对 Agent 自己声明了 `success_predicate` 的组件开放**（`trial_controller.ts:394-417` 的 `hasPredicate` 分支不受 `advisoryOnly` 约束，`:398-399` 给出 promoted/rolled_back，`:409-414` 真正执行 restore/retire）。按 `host_pi.ts:201-202,325-329` 的注释这是**刻意设计**（宿主不得给组件打分，宪法第四/五条），不是缺陷。

**待办**：在成功指标定义里写明 Negative Evolution Rate 与 Capability Utilization 的分母只含"带谓词/自动 role"的组件，不含普通手动工具。

### B2 ★ `defined_total` 数的是版本数不是组件数

`audit_frontier_run.py:178` 只 glob 顶层 `*.json`，匹配不到 `<kind>/<name>/v<N>.json`（`packages/cognitive-harness/src/arc_layered_components.ts:250`），但 `saveLineage()` 把 lineage 写成顶层 `lineage.json`（`:257`），`LineageEntry` 带 `kind`/`name`（`:52-56`）且为数组，正好落进 `:180-183` 逐条计入。

**结论**：计数器看得见发布，`defined_total=0` 与"确实没发布过"一致——遗留事项 B3 的前提未被推翻（仍是转述未核，但不是脚本假象）。口径瑕疵是一次修订会让它 +1。

---

## C. 内核内悬空（不改变臂间对比，可延后）

### C1 ★ `model_failure` 在默认订阅里但主路径无发射者

`unit_settlement.ts:29` 的 `DEFAULT_ON_EVENTS` 含 `model_failure`，并由 `pi_extension.ts:657` 原样铺进所有非 pure_meta Frontier 臂。但活路径的 `rawImmediate`（`host_pi.ts:5023-5030`）从不推入它——全仓唯一发出该信号的是 `host_serve.ts:817,882`，即遗留事项 D2 判为次要的那条路径。

相关：两套词表本就不齐——`:5026-5027` 消费的 `contradiction` / `tool_error` 反而不在 `UNIT_SIGNALS` 里。

### C2 ★ `advisory_trials` 是写了也无效的旋钮

`pi_extension.ts:87,727` 允许显式配 `advisory_trials: false`，但被 `host_pi.ts:371` 的 `|| !verifiedOutcome()` 吃掉。显式声明被宿主兜底覆盖，与遗留事项 G5 第 2 条、A2 同型。

### C3 ○ scope 为 local/level 的组件绑定后不可达

首个结算单元后转 dormant（`arc_layered_components.ts:530-533`）并被 `host_pi.ts:4123` 拒绝调用。与架构审查 §4.6"dormant 实际不可逆"部分重叠。

---

## D. 待复核（○，子代理报告，我未核实）

- CL-Bench `full` 臂三个节律常量疑似全失效：milestone 10（8 单元窗口到不了边界 10）、strategy 30（被 A3 的闸门关掉）、cooldown 8（只管 `no_progress`/`progress_slowing`，而这两个信号不在 `integrations/continual_learning_bench/extension.ts:83` 的订阅表里）。**注**：子代理自陈"8 单元"上限只见于审查文档、CL-Bench 单元预算未定，故量级存疑、机制方向可信。
- 可执行策略的 `on_events` 实际只有 `invalid` / `contradiction` 被宿主送入（`policy_engine.ts:18-21` 对 `host_pi.ts:5111`）。
- `ablation_presets.ts:248` 的 `maxAdaptReviews` 只设在 `periodic_adaptation`，而该臂 `lockPeriodic: true` 会在 `extension.ts:93` 先行返回，使 `extension.ts:116-123` 成为死分支。

---

## E. 已核实为非缺陷（记录以免重复挖）

- **B1 / CL-Bench pure_meta 无调度触发器不是自举死锁。** `defaultEvolutionEvents`（`host_pi.ts:527`）不是配置里的 `onEvents`，而是每次结算从真实摩擦信号重算（`:5023-5051`）；`:5242-5253` 的 TASK 侧 `request_evolution` 不受空事件表约束，`:6188-6191` 在 lockPeriodic 时还会显式回报被拒原因。B1 的语义是"宿主不设节律、由 Agent 自己要求审视"。
  - 副产品：订正遗留事项 G5 对 `onEvents: []` 的归因路径——清零信号的是 `:5024-5034` 每条信号各自的 `onEvents.includes(...)` 闸门；`milestone`（`:5029`）不受该闸门约束、只看 `milestoneEveryN`，而 pure_meta 的默认对象（`pi_extension.ts:649-654`）恰好缺这个字段，通用默认（`:655-666`）有 4。
- **`progress_slowing` 无人订阅是有意留白**，`unit_settlement.ts:30` 明文写了这是 opt-in。

---

## F. 方法论待办

四路子代理的头号结论核实了四条，**三条不成立**；失败模式都是只读了谓词的一个分支，或把文件路径记错（多次把 `packages/cognitive-harness/src/arc_layered_components.ts` 写成 `src/kernel/` 下，而 `tmp/` 还有同名副本）。

**待办**：架构审查文档里标 ○ 的条目在被用来定优先级之前应先核实；§9.3 列的"完全未覆盖"清单基本都是 ○。

---

## G. 本轮已修（未提交）

- `tools/run_core_ablations.py`：`--periodic-every-n` 对所选臂无一承接时 `parser.error` 拒绝；新增 `_periodic_every_n_for()` 作为唯一判定处；`plan_commands.json` 每条与 `manifest.json` 的 `periodic_every_n_by_arm` 记实际生效值（原 `periodic_every_n` 与 `schema_version` 未动）。
- 同文件实跑循环：先 `env.pop("CLBENCH_PERIODIC_EVERY_N")` 再套 overrides，防止 shell 残留值漏给清单记为 null 的臂（经变异验证）。
- `tests/test_core_ablation_runner.py`：+6 个 dry-run 用例、+1 个实跑环境隔离用例；原有 7 项断言一字未动。14 项全通过。

---

## 证据层级声明

按[开发宪法](docs/development-workflow.md) §3：A1/A2 为 dry-run 产物实测（全链路可达层的反面结论），其余 ★ 条目为静态核实，○ 条目未复核。**本文无任何条目构成自主采用或净收益层级的声明。**
