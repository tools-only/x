# 自进化重构：遗留事项（2026-12-29）

本文记录 2026-12-29 架构审查与进化合同重构周期中**未解决、未验证或需他人决策**的全部事项。

范围限于本次周期，与长期的[延后研究事项](deferred-research-todos.md)（A–D 节）不是同一份清单；后者继续独立维护。配套文档：[架构审查](self-evolution-architecture-review-2026-12-29-zh.md)、[进化合同重构设计](plans/2026-12-29-epoch-process-profile-evolution-contract.md)。

---

## A. P0 调度修复的验证状态

### A1. 已验证：功能正确层（2026-12-29，Windows / Node 25.5.0，基线 `4bf53e0`）

依赖以 `npm ci --ignore-scripts` 按 lockfile 安装，QuickJS 为真实依赖，不再使用测试替身。

| 检查 | 基线 | 当前 |
|---|---|---|
| `tests/kernel_stage4_feedback.test.ts` | 两个 periodic floor 测试失败，节奏为每轮 | 12/12 通过 |
| 引用 `host_pi` / 调度的 TS 测试（31 个文件） | 644/665 通过 | 647/668 通过，21 个失败的名单与基线相同 |
| Pi 路径 Python 测试（3 个文件，54 个用例） | 见 A3 | 51 通过、2 失败（基线同样失败且断言相同）、1 未跑完 |
| `tsc -p tsconfig.harness.json` | 48 个错误 | 同样 48 个（忽略行号） |
| `check_core_boundaries.mjs` | 4 处违规 | 同样 4 处 |

单点变异确认各处修复都有测试守护：恢复"丢弃同级键"，`top-level controls + adapt_every` 由 `[4,8]` 变为 `[3,6]`；恢复"覆盖 `adapt_on_failure`"，对应测试由 `[2,3,6]` 变为 `[3,6]`。

原 A2 的两条假设随之成立：`{"adapt_every":4}` 能通过 gate；声明式 orchestration 自发布即对第 1 轮生效。

**证据边界**：全部使用脚本化回执，只到"功能正确"。真实 provider 下的行为与成本损失见 B2。

上表以 `4bf53e0` 为基线，测量于 rebase 之前。本分支随后 rebase 到 `aafcea9`，CL-Bench 测试新增 4 个失败；已确认由 `aafcea9` 自身引入、与本修复无关，见 G5。

### A2. 更正：可执行策略曾被守卫放宽误伤（已修）

此前按判断保留了"可执行策略也被赋予宿主楼层值"，理由是它只是兜底值。**该判断有误**：`// loop-policy-ts-v1` 会先把自己声明的 `evolution.everyNUnits` / `onEvents` 写入 `policy`，随后被楼层覆盖。实际调度走 `policyDue`，不受影响；但 `orchestration-decisions.jsonl` 与 dossier 会向 Agent 显示错误节奏（声明 5，显示 3）。

守卫现已排除可执行策略，由测试 `host periodic floor leaves an executable policy's declared schedule in the recorded policy` 覆盖（修复前 `3 !== 5`）。

### A3. Python 集成测试的未尽部分

- `test_frontier_cognitive_pi.py` 的 `test_scenario_3_meta_evolution_full_triggers_adapt`（缺 `Latest ADAPT handoff`）与 `test_scenario_6_native_contract_and_adapt_review` 在基线上以相同断言失败（两边均为 Pi 0.87.0），确认为既存问题，**未归因**。两者都检验 ADAPT 链路，值得优先查。
- `test_pi_110_max_wall_none_duplicate_and_repeated_adapt` 在两棵树上都未在约 10 分钟的总时限内跑完，**无结论**。
- 基线副本起初没有自己的 `node_modules`，Python 测试因此回退到全局 Pi 1.10.0，`test_pi_cli_resolves_pinned_version` 随之失败；补齐依赖后通过，不是代码差异。`scenario_3` 与 `scenario_6` 已在 0.87.0 下重跑，其余基线 Python 用例未重跑。
- `test_frontier_cognitive_adapter.py`（`host_serve.ts` 路径）未运行，本次未改动该路径。

### A4. 已解决：用户级子代理定义

`~/.claude-max/agents/` 下的 `coder` 与 `scout` 在新会话中已列出，`coder` 已实际调用成功。无需移动文件。

---

## B. 需要运行产物才能推进

### B1. `stats.json` 与 `events.jsonl` 组件调用计数不一致（第二个 P0，未定位）

仅有方向性线索：`arc_layered_components.ts:339,346,358` 对版本文件**就地重写**而非 tmp+rename，而 `events.jsonl` 为 append-only；崩溃或并发下分叉属预期行为，未必是计数逻辑错误。

**待办**：需要那次运行的 `events.jsonl` 与 `stats.json`。本 checkout 无 `runs/` 目录。先确认不一致是**单向偏少**还是**双向漂移**——前者指向写入丢失，后者指向两套计数口径本就不同。

### B2. 21% token 损失未独立核验

该数字来自《自进化运行复盘.html》。本轮已静态定位两条根因（见设计记录 §11.1），但"损失幅度"与"真实 provider 下的行为"均未独立核验。调度功能诊断不等于成本核算。

### B3. Phase 3 Pilot 数据未亲自核对

`B1` 全程 `defined_total=0` / `adapt_due=0`、`99.50 > 98.68` 属采样方差——这些结论本轮**只是转述**，未核对原始产物。它们改变了审查的优先级判断（约束在"摩擦→识别→触发"而非"生效→保留"），因此值得亲自核对一次。

---

## C. 设计上已知未解决

### C1. 语义重复不可测（与核心命题直接冲突）

内核守恒账本只能抓**精确动作指纹**（`diagnostic_snapshot.ts:21-24`），抓不到"第三次手写同类脚本"。而"推理卸载"命题的主体恰是这类语义重复。

可能出路是让 Agent 自建 `probe.*` 度量，但那是把问题推给 Agent 而非解决它。**目前没有不引入宿主判断的解法。** 这是整套设计与核心命题之间唯一的实质缺口。

### C2. `live().at(-1)` 的替代所有权规则未定

设计记录 §7.2 已明确"epoch 能记录选中了谁，但多 workflow 并存时仍需显式所有权规则"，但**未定这条规则是什么**。候选：最近生效者优先；或由 epoch 记录显式指定；或由 Agent 在 orchestration 中声明优先级。

需在切片 7 之前定案，否则只是把 `Map` 插入序的意外换成另一个意外。

### C3. `pending` 移除前的三个消费者无替代方案

`pending` 当前还服务于 library probation、持久化试验状态、恢复路径（`kernel_runtime.ts:218` 的水合）。设计记录 §7.3 记了必须核对，**但没有设计替代方案**。

### C4. `applyChanges` 事务内的中间态是否对执行面可见

设计记录 §2.2a 定了"一次事务同时修改三个组件 = 1 个转移"，前提是事务内部没有对执行面可见的中间态。

`arc_layered_components.ts:231-248` 的 `transaction()` 先在 staging 目录应用、再 rename 换根、**然后**才把 `staged.heads` 等赋给 `this.heads`（`:241-244`）。即 `apply()` 期间内存态与磁盘态分离。需核实执行面读的是 `this.heads` 还是 staging 态——若读 staging，则事务内存在可见中间态，§2.2a 的前提不成立。

### C5. 重叠转移窗口的解释责任

按 §2.2a 的粒度，三次独立生效 = 三个转移，窗口可以重叠，共用同一条结算序列。设计记录的立场是"宿主只主张你声明的条件是否成立，解释是 Agent 自己的事"。

**这是判断，不是验证。** 若实际运行中 Agent 频繁声明重叠谓词并据此做出矛盾决策，该立场需要重新审视。

### C6. 全量账本呈现的上下文成本未测量

§3.3 要求全量呈现并要求计量其成本，但**未给预算也未估算量级**。两层账本全量展开可能显著挤占上下文；分层视图（全部类别可见、详情按引用展开）是设计意图，具体切分点未定。与[延后事项 D](deferred-research-todos.md#d-压缩后的认知连续性)相连。

### C7. `min_units` 扳机过敏的实际影响未知

§4.2 定案"累积到 `min_units` 即关窗并判决"，承认存在扳机过敏，立场是"由 Agent 选更大的 `min_units` 自行解决"。实际运行中 Agent 是否会选到合理值，未知。

### C8. "审视窗口想变回解题器"的动机未解释

真实运行中观察到 Agent 倾向在隔离审视窗口里直接跑长计算求解任务。当前靠 ADAPT 工具屏蔽（`host_pi.ts:903`）物理阻止，**但这只是封堵，未解释动机**。

初步判断是应让现场沉淀路径更顺手而非加更多屏蔽，**但这是推测**，需要更多运行观察才能确认。

---

## D. 未审的代码范围

### D1. 单元边界 / 结算 / 调度轴整体未审

该轴的系统审计被安全分类器中断，无产出。涉及 `unit_settlement.ts`、`policy_engine.ts`、`default_policy.ts`、`control_plane.ts`、`host_pi_tool_time.ts`、`legacy_review_policy.ts`、`domain_adapter.ts`，以及 `host_pi.ts:5090-5340` 的调度判定。

宪法第四条与第五章"提交节奏绕过审视边界"所规定的验收标准在该轴上**状态未知**。

**值得注意**：一次针对性反查就从这条轴里挖出一个 P0（见审查 §4.0 与设计 §11.1）。不应就这么放着，需换一个切法重审。

### D2. `host_serve.ts` 路径的发现未分流完

上下文链路审计在 `host_serve.ts` 上发现多条严重缺陷（压缩摘要被截到 240 字符、evolve 轮次拿不到 settled evidence、两套索引空间串位等）。该文件不在主实验链路（`algorithm.py` + `runtime.ts --serve`，而非活的 `pi_algorithm.py`），本轮按次要路径处理。

**待确认**：是否仍有人使用该路径。若有，这些缺陷的严重度需要重评。

---

## E. 证据层级声明

- 除 P0 调度修复（见 A1、A2）外，本周期**机制发现均来自静态阅读**，无运行观察。
- 子代理报告的条目附 file:line 但未逐条复核，审查文档中以 `○` 标注；审查者亲自核实的以 `★` 标注。
- 真实运行数据（Phase 3 Pilot、运行复盘、调度复现六行表）**由他人提供或他人执行**，见 B3。
- 按[开发宪法](development-workflow.md) §3，本周期产出不构成功能正确、全链路可达、自主采用、净收益任一层级的验收。

---

## F. 仓库卫生

### F1. 根目录重复文档副本

仓库根存在**未跟踪**的 `2026-12-29-stage4-experiment-feedback-and-replay.md`（此前误记为已提交），与 `docs/plans/` 下已跟踪的同名文件逐字节相同，其相对链接（`../development-workflow.md`）从根路径不可解析。建议删除。

### F2. 无测试脚本、无 CI

`package.json` 只有 `check:boundaries` 一个脚本。约 140 个 TS 测试靠手敲 `node --experimental-transform-types --test <files>`，无 `.github`/`.gitlab`/CI 配置。每次改动的回归完全依赖人工记忆跑哪些文件。

### F3. 五个模块无专属测试

`rolling_summary.ts`、`method_skill.ts`、`world_state.ts`、`task_state.ts`、`host_pi_compact_dossier.ts`。末者构造给审视模型看的 dossier，其形状目前只被 Python 集成测试间接断言（`tests/test_frontier_cognitive_pi.py:493-530`）。

### F4. 既存的类型检查与边界检查失败

基线即有 48 个 tsc 错误与 4 处边界违规（`best_score`：`host_pi.ts:2551,4626,4627`、`task_state.ts:546`），两项检查目前都不能当作通过/失败闸门，只能与基线比对。

其中一个 tsc 错误是运行时隐患：`host_pi.ts:5661` 的 `python_probe` 以未定义的 `sequence` 作回退值。当 `evolutionController` 已设置而 `activeAdaptTurn` 为空时，`isAdaptActive()` 为真，求值到该处会抛 `ReferenceError`。**静态判断，未复现**。

### F5. 既存的 21 个 TS 测试失败

基线即失败，涉及组件发布、反思式外科手术、PPT 与 process 类用例，**未逐条归因**。

该计数以 `4bf53e0` 为基线。本分支 rebase 到 `aafcea9` 之后变为 25 个，新增的 4 个已完整归因，见 G5。

---

## G. 需要用户决策

### G1. Adapter 客观指标表由谁声明、如何校验

两层账本把领域量下沉到 `adapter.*`，但**未定适配器如何声明其指标表**（schema 位置、单位与分母口径的表达方式、定义版本如何递增）。这决定 §3.4"名称开放、定义固定"能否机械执行。

### G2. 账本条目的默认呈现顺序

§3.3 要求"不排序"，但渲染总需要一个序。候选：声明顺序、字典序、或由 Agent 的 `factPriorityOrder` 类旋钮控制。需要一个**不构成宿主关注对象暗示**的方案。

### G3. 过程账本与领域质量在臂级比较中的权重

设计已确立"领域质量是事实不是闸门"（对 Agent 的控制回路而言）。但**臂级比较器**在判定"机制是否创造了更好的任务生产条件"时，过程改善与质量变化如何并呈、是否需要预注册主次，尚未定。这直接影响消融实验的结论形式。

### G4. 切片 1（cassette）的分歧续跑策略默认值

设计记录要求支持"遇分歧即停"与"照原响应继续"两种策略，未定默认值。

### G5. `aafcea9` 的 CL-Bench 进化兜底配置使 4 个测试失败（已定位，待决策）

**归因**（三树对照 + 单点回退，2026-12-29）：

| 树 | 结果 |
|---|---|
| `4bf53e0`（`aafcea9` 的父提交） | 4/4 通过 |
| `aafcea9`（不含本轮 P0 修复） | 4/4 失败 |
| `ee8e2bf`（P0 修复 rebase 之后） | 4/4 失败，断言文本与 `aafcea9` 逐字相同 |

在当前树上**只**把 `integrations/continual_learning_bench/extension.ts` 末尾分支由 `{mode:"on_events", onEvents:[], maxRounds:4}` 改回 `aafcea9` 之前的 `undefined`，4 个全部通过。**与本轮 P0 修复无关。**

失败用例：`tests/clbench_extension.test.ts:102,172`、`tests/clbench_domain_policy.test.ts:299,465`。四者都不设 `CLBENCH_PERIODIC_EVERY_N`、`CLBENCH_EVOLUTION_MODE` 或 preset，因而都走该兜底分支。

**两路后果**：

1. `onEvents: []` → `defaultEvolutionEvents` 为空 → `host_pi.ts:5156-5157` 的 `due = defaultEvolutionEvents.length > 0` 恒为 false，默认路径上 ADAPT **永不触发**（击中其中三例）。
2. `maxRounds: 4` → `host_pi.ts:5205-5206` 将其写入 `policy.adapt_rounds`，**覆盖可执行策略声明的 `maxRounds: 0`**（该用例中 0 的语义是不限轮数），击中 `clbench_domain_policy.test.ts:299`，断言 `4 !== 0`。

**判断**：第 2 条与本轮 P0 同属"宿主兜底值覆盖组件显式声明"。本轮修复把可执行策略排除出了 `adapt_every` / `adapt_on_failure` 楼层，但未排除 `:5205` 的 `adapt_rounds` 注入。第 1 条是意图冲突而非单纯缺陷：`aafcea9` 的提交信息称目标是阻止静默回落到 `adapt_every=1`，但 `onEvents: []` 不是"中性"而是"关闭"；这三个用例编码的恰是旧的每轮触发行为。

**风险（未在真实运行中核实）**：真实 pure_meta 跑 CL-Bench 时若不设 `CLBENCH_PERIODIC_EVERY_N`，该臂将完全不自进化，消融实验会无声失效。

**候选**：(a) 只修 `:5205` 的 `adapt_rounds` 注入；(b) 另给 CL-Bench 默认路径一个显式周期楼层，与 Frontier pure_meta 对称；(c) 维持现状并改写这四个用例的期望。

**2026-12-29 决定**：暂不动代码，记录待决。**合入 `main` 前须有结论。**

---

## 更新约定

本文随切片推进更新：事项解决时**标注解决方式与证据**后移除，而不是静默删除。新发现的未决事项追加到对应小节。
