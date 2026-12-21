# 04　变更记录与验收协议 · 在线自进化是否真正影响任务

[目录](README.md) · [第一阶段设计](01-minimum-loop.md) · [完整路径](02-online-evolution.md)

2026-12-19，Asia/Shanghai。状态为设计与局部接口诊断。本文是该设计包唯一变更记录，依据 `5cd671c8` 的开发流程和变更模板。实验参数是待执行建议，本次没有运行经费授权。

## 1. 问题与命题

**历史观察。** 同提交的 `docs/plans/2026-12-13-online-evolution-minimal-design.md` 第 2 节记载，旧路径 r7b 在 10 次评估中有 6 个唯一候选和 4 次复测，存在组件调用和方法修改，没有 consult。定向诊断能完成隔离计算和回流。旧记录也提到方法要求检查、实际未检查即提交的情形。这些记录说明要分开观察可达性和实际行动，不能充当本次 Pi 对照组。未重新审计旧 run 原始文件。

**当前代码事实。** B1 能把一个检验意图传给 TASK，但 `resolved` 只取决于回执条件。B2 在本轮 input 执行可用的准备 Workflow，`step` 返回 staged，实际推理与提交仍由 TASK 执行。缺失 `afterSettle` 时，Host 调度可能截断下一次审阅。父版本选择与 Policy 的默认调度兼容性是独立问题。

**第一阶段的可证伪命题。** 当 Agent 已创建版本化准备方法，后续仍有适用机会时，把实际运行的版本、工具结果、后续 TASK 证据与回执共同投回原有策略审阅，能减少重复取证，让 Agent 根据真实反例修订、维持或撤下该方法。以实际调用与下一动作判断，不要求每次都 pin 实验。若仅有实验交接而无可复用方法改变，单列为任务推进。

若只增加组件发布、审阅说明或调用量，未出现可归属的后续行动，该行为命题不获支持。若实际使用增加但任务质量或总成本未满足比较标准，收益命题不获支持。若两臂均无适用机会，不得断言反馈无效，应检查机会来源与样本。

**适用范围。** 只覆盖单一任务 Session 中 Frontier 的单元准备方法。没有复用价值、剩余预算不足、证据不足或原有方法仍有优势均可合理不改。缺少说明时标为未知。单次成功不能外推至 ARC、其他模型、跨 Session 迁移或递归进化。

## 2. 设计与成本

- 复用 `reflect_component`、`workflow_solve_step`、`bound_use`、`component_injection`、现有实验历史、任务输入事实和官方回执。改动位置见 [01 第 2、5 节](01-minimum-loop.md)。
- 第一次实际受益最短路径为一次已有 ADAPT 选择修改，随后 Runtime 完成校验、激活、工具调用与材料装载，下一次正常 TASK 直接使用。反馈在下一次适用的审阅中消费。无需再次询问是否应用。
- 新增代价为版本与单元关联、证据引用及替换式摘要。两臂使用同一后台采集。前台不增加必填字段、工具、常驻提醒、硬性动作门槛、评审者或专门的确认轮。
- 不更改模型、预算上限及反射权限。恢复只改变未来版本。当前单元遇到不可确认的外部提交，不自动重试。无后续机会时封存，未验证不自动升级默认。

## 3. 运行前实验协议

### 3.1 先把依赖性修复固定到两臂

先以仅含 `solveStep` 的真实可执行样例检查 Host 默认事件继承、跳过误计与重复计数，再核对版本来源、回执重放和收尾状态。Kernel 已能跳过缺失的可选入口，不重复开发。父版本 Policy 的字段冲突单独检查，若不影响此路径，不作为首批阻塞项。将必要修复形成独立快照 B0，保留原始 `5cd671c8` 的诊断结果。每个实验目录固定加载代码、依赖版本、任务资产、配置和模型。脏树需归档实际 diff、未跟踪依赖和内容哈希，不在运行中读取其他会话可能改写的代码。

| 比较项 | A · B0 | B · B0 + 反馈 |
| --- | --- | --- |
| 基础执行、权限、触发、工具集、策略提示 | 相同 | 相同 |
| 后台采集准备操作、TASK 行动和回执 | 开 | 开 |
| ADAPT 的策略历史 | 原有 B1、B2 摘要 | 用同等预算替换成含实际方法版本、执行结果、下游证据和回执的行 |
| 指定 Agent 写 Workflow、pin 实验或调用工具 | 否 | 否 |

本对照只能估计“执行反馈回流”的增量。若后续要测试策略能力整体收益，另设同预算、同模型的策略关闭对照。健康即退出文案、主动交权、Workflow 接管和 Trial 规则各自单独比较。

### 3.2 有界探索

- **任务与初态。** 建议选 Frontier Job Shop 的同一 ABZ 实例，先冻结一个可重复评测的实例 ID、输入、初始源码、评测器及其方向、基准评分、容器与 CPU 限额。每个独立 Session 从同一份初始源码开始，不互读其他运行产物。
- **模型。** 建议 `az` 与 `glm-5.3-flash`，仅作候选实验配置。开跑前核对可用模型 ID 和真实解析结果，固定推理档、采样、缓存、Pi 版本及权限。TASK、ADAPT、consult 同模型。无法确认时不混用其他 provider 结果。
- **重复与顺序。** 3 对普通运行，顺序 AB、BA、AB。可设种子时各对同种子，不同对独立。不可控时标记非确定性。每对完整保留，没有 Workflow 发布的运行也进入总结果。
- **预算建议。** 每次最多 20 个任务迭代，初始基准评测另列但计时计费。每次累计 120 个模型请求、3,600 秒墙钟时间，含父、ADAPT、子研究、重试和失败。六次合计上限 120 个任务迭代、720 个请求、6 小时串行墙钟时间。付费金额必须另有已授权的总上限，先到者停止。无法统一计量时先补计量。
- **收尾保护。** 两臂使用同一 `_remaining_turn_budget`。3,600 秒方案在剩余不超过 45 秒时不再开新轮。记录最后一次已完成的输入、动作、官方结算、未完成的审阅和未使用版本。预留时间不能保证已完成评测，也不能据此重置预算。
- **停止与异常。** 官方完成、Agent 合法停止、预算到达或环境失效均停止。截断续写计入总量，取消、超时和挂起保留真实开销。基础设施中断预先标为不完整配对，保留原记录与已发生成本，不因成绩差补跑。
- **引导诊断。** 另用脚本强制给出 V1 与 V2，检验两次应用与恢复，无真实模型结论。若另做真实定向探针，单独授权，单独报告，不计入 3 对普通运行。

### 3.3 预先声明判断规则

| 观察项 | 如何判定 | 不能由此推断 |
| --- | --- | --- |
| 可达性 | 定向诊断中版本、真实加载、回执、下一审阅均可关联，失败与重放断言通过 | 普通模型会主动使用 |
| 首次自主采用 | 普通任务中自主提出并发布方法，后续真实执行且有独立行为差异证据 | 反复进化和效果稳定 |
| 持续调整 | V1 的真实效果被下一次审阅引用，Agent 据此生成 V2 或恢复旧方法，随后实际生效 | 一定提高成绩 |
| 合理维持 | 真实反馈被审视后，Agent 有依据地继续使用现有版本 | 发生了第二次修改 |
| 任务收益 | 同预算下官方最佳有效成绩与父子全成本共同改善或满足下述容差 | 跨任务普遍有效 |

主指标为同一预算内最佳有效官方成绩。以冻结的评分方向计算每对差值，越优为正。若评测有噪声，开跑前由独立基准复测固定容差 ε，确定性评测取零。无法确定容差时只报告原始结果。无有效解按任务官方失败规则处理，不删除该样本。

**本轮仅筛选下一步是否值得验证。** 若三对中至少两对 B 优于 A 超过 ε，剩余一对不低于负 ε，且配对的父子总费用与墙钟比值中位数分别不超过 1.05，可进入新的留出任务确认。若两臂质量均在容差内，另报节省成本的探索信号，不据此改判主假设。成本缺失、对照不完整或没有可归属的闭环时均不升级。3 对结果只用于探索，确认需独立预注册样本与预算。

上面是开发者评估版本是否值得继续的标准，不进入 Agent 的策略或成功谓词。每次运行仍由 Agent 自主判断是否修改。

## 4. 实现与验证

### 已做的文档与接口诊断

2026-12-19，Windows、Node.js 25.5.0、TypeScript 5.9.3、CPython 3.12.7。目标工作树为 `tools-only/frontier-evolution-fixes`，HEAD 为 `5cd671c8f7fac5619b57ce51f544f09dc43a4558`，初始无未提交差异。未使用真实 provider。

| 新基线复核 | 实际结果 | 证据范围 |
| --- | --- | --- |
| [01](01-minimum-loop.md) 主例送入 `compileWorkflow` | `solveStep=true`、`afterSettle=false` | 入口识别通过，未执行假想依赖 |
| 附录的无样板 Policy 送入 `compilePolicy` 和 `evaluatePolicy`，停滞数取 0、2、3、4 | Worker 实际返回 best、best、root、root | 编译和求值通过，未证明实际装载 |
| 基线 `PolicyEngine.evaluate` 单独对比三组调度对象 | 完整默认配置返回 fallback，丢失 root。只保留合法字段时保留 root 并触发审阅 | 独立接口冲突仍在，不能据此断言普通 Session 一定触发 |
| 两个 Node 测试文件，`--test-isolation=none` | 29 项中 20 通过、9 失败。编译器严格检查、缺失可选入口、注释和热更新测试通过 | 5 项 B1/B2 在 Python 身份检测失败，另 4 项发生 spawn 或 spawnSync EPERM。原生套件未全通过 |
| 仅对 B1/B2 做本地 I/O 诊断 | 修正诊断转接的标准输入传递后，2 项 B1 和 3 项 B2 均通过 | 临时在测试进程将 Python 管道改为文件输入输出，实际调用 CPython，未修改仓库。脚本模型与替代传输仅证局部接线 |
| `tests/test_frontier_pi_recovery.py -k remaining_turn_budget` | 1 通过，8 未选中 | 覆盖无穷、长短预算及等待下限，未实测真实超时收尾 |

原生失败可用 Node 直接对照 `spawnSync("python", ["--version"])` 与继承标准流的结果。此环境下前者返回 EPERM，后者可正常找到 CPython。替代传输无法验证原生并发、取消与超时，后续需在支持子进程管道的环境复跑。以上诊断只针对指定提交，不代表拟议反馈改动已经实现。

### Host 调度对照 · 同一个失败回执能否再次触发 ADAPT

使用 `tests/kernel_l3_l5_synergy.test.ts` 的 makeHost 测试环境和上述文件式 Python I/O。四组均先同步同一单元输入，提交一个候选，再同步 `status=rejected, valid=false, episode_complete=true` 的合成回执。仅改变自定义 Workflow。读取 `sync-2.json` 的 `adapt_due` 和 Kernel 入口回执。

| 组别 | 入口回执 | adapt_due |
| --- | --- | --- |
| 原生默认 | 无 | true |
| 只有 solveStep，准备一条指令 | solveStep | false |
| solveStep 内另调用 ctx.evolve | solveStep | false |
| 由 afterSettle 调用 ctx.evolve | solveStep、afterSettle | true |

这组结果支持把“缺失钩子时的默认调度继承”列为首批修订，将“入口识别”移出待开发项。它也说明准备阶段返回 scheduled 不保证后续审阅到期。此处仅验证 Host 对定向输入的调度决定，未运行真实模型，未证明 ADAPT 已完成。

### 附录路径 · Policy 配置兼容性

**可复查的最小探针。** 在固定的 `5cd671c8` 快照根目录用 Git Bash 运行。使用与上表相同的单元事件和默认调度值。这里的 `invalid` 是用于触发事件匹配的合成输入，不是一次真实评测。第三组只用于隔离字段冲突，生产实现还须保留 Host 的里程碑、冷却和策略审阅周期。

```bash
node --experimental-transform-types --input-type=module <<'JS'
import { PolicyEngine } from "./packages/cognitive-harness/src/kernel/policy_engine.ts";
import { DEFAULT_ON_EVENTS } from "./packages/cognitive-harness/src/kernel/unit_settlement.ts";
const common = { mode: "on_events", onEvents: [...DEFAULT_ON_EVENTS], maxRounds: 6 };
const full = { ...common, minNoProgressStreak: 2, noProgressCooldown: 1,
  milestoneEveryN: 4, strategyEveryN: 8 };
const policy = { use: {}, flow: { onSettle: "inherit" }, controls: { parentSelection: "root" } };
for (const evolution of [undefined, full, common]) {
  const engine = new PolicyEngine(undefined, async () => evolution ? { ...policy, evolution } : policy);
  const r = await engine.evaluate({ kind: "unit_closed", id: 6, signals: ["invalid"] });
  console.log(r.fallback ?? false, r.policy.controls?.parentSelection, r.due, r.reviewRounds);
}
JS
```

预期三行结果依次为 `false root false 0`、`true undefined false 0` 和 `false root true 6`。

复查路径为 `pi_extension.ts` 185–188 的默认值、`kernel_runtime.ts` 269–285 的合入、`policy_engine.ts` 10–28 的校验与捕获、`layered_orchestration_contract.ts` 45–49 和 90–98 的字段白名单。下一步首先测试一个省略 `evolution` 的可执行 Policy 能否既保留控制值又正常进入下一次策略审阅。

### 待实施的负例与回归

| 场景 | 必须看到的证据 |
| --- | --- |
| 省略自定义调度，只有 `solveStep`，或只有 `afterSettle` | 保留相应可用行为，跳过不算成功，默认审阅不被意外切断 |
| 入口正常返回但无实际操作、入口抛错、内部调用报错 | 已进入、成功完成、操作成功、改变行动分别记账 |
| 同时存在 pin 与 Workflow，TASK 选择另做实验 | 即使 pin 已 resolved 也不记作该实验已执行，给出不使用或未知证据 |
| 只产生 staged、延后提交、请求进化标志 | 未实际发生的模型轮、提交、审阅均不能计数 |
| 最后一次 input 在收尾前，回执迟到 | 已发起、未裁决、无后续机会分别记录 |
| 旧策略与新策略同时可见，同名 V2 覆盖 V1 | 选择时的来源与实际执行一致，旧回调不能覆盖新版本 |
| 默认也会选同一分支 | 同一起点不计差异，预览不会推进轮换计数 |
| 无效档案、歧义前缀、保留草稿、同步失败 | 实际工作区与请求分列，实际来源无法确认时标记未知 |
| 未提交、重复、无裁决、迟到或重放回执 | 不虚构评分，不重复结算，不错误归给新版本 |
| 压缩后再次审阅 | 真实请求包含相应版本与反证，能追溯原始证据，检查下一行动 |
| 正常进展且无需改动、最后一轮刚发布、预算耗尽 | 合理不使用、无后续机会、机械终止分别呈现 |

以下是实施后应在支持子进程管道的固定快照中运行的回归命令。本次仅做了上表所列的部分诊断。

```bash
node --experimental-transform-types --test --test-concurrency=1 tests/kernel_l3_l5_synergy.test.ts tests/kernel_host_pi_codeact.test.ts tests/kernel_workflow_runtime.test.ts tests/kernel_unit_settlement.test.ts
PYTHONUTF8=1 PYTHONPATH=src python -m pytest tests/test_frontier_cognitive_pi.py tests/test_frontier_pi_infra.py tests/test_frontier_pi_recovery.py -q
node tools/check_core_boundaries.mjs
```

### 真实运行取证

每个 run 先报真实工作单元与审阅机会分母，再追踪可见、识别、选择、发布、激活、实际调用、改变行动、结果返回和下一步决定。区分合理不使用、未看到、调用失败、未等到机会与证据缺失。用不同分母报告全体结果与出现机会后的诊断，不能只挑成功轨迹。

复用 `run_meta.json`、`history.jsonl`、`result.json`，以及 `harness_pi/` 中的 `public-events.jsonl`、`process-evidence.jsonl`、`orchestration-decisions.jsonl`、`evolution.jsonl`、`sync-*.json` 和实际可用的模型请求记录。文件存在不证明信息已到达模型。缺乏实际请求证据时不得声称看见。核对同一请求在代理计费与子调用日志中的重复记录，墙钟按真实起止区间计算。

结果逐对列出官方成绩、有效与唯一候选、无提交、重复取证、首个有效行动延迟、管理轮、模型请求、输入输出与独立可得的推理用量、总费用、墙钟和失败成本。再列中位数与离散程度。未测量项不填零，已含推理量的输出不重复相加。

| 证据层级 | 当前状态 | Provider / 环境 | 结论边界 |
| --- | --- | --- | --- |
| 功能正确 | 整体未验证，样例通过，默认配置存在接口冲突 | 无，Windows 本地直接诊断 | 见本节，未实施拟议修复 |
| 全链路可达 | 局部脚本接线通过，拟议闭环未验证 | B1/B2 测试使用脚本模型与替代 I/O | 尚无真实 Pi 普通运行的完整 V1→V2 轨迹 |
| 自主采用 | 未验证 | 无真实 provider | 尚无普通任务证据 |
| 净收益 | 未验证 | 未运行配对实验 | 无质量与成本对照 |

## 5. 交付决定

本次保留设计，未升级默认（2026-12-19 收口：`dossierMode` 默认已升级为 `compact_dual_track`，见 6.6；其余判断不变）。先确认 Host 在缺失结算钩子时的调度与计数，再固定 B0，最后只比较反馈呈现。若 Agent 未创建方法，先核对当时是否有机会及实际可见接口。若已创建却未执行，先修分发。若执行但行为相同，查实际适用条件。若改变了行为却无收益，检查方法本身与机会成本。每次只改一个主因素。

待办 A–D 的关联和下一项检查见 [03 第 6 节](03-runtime-contracts.md)。当前不关闭任何待办。后续实际 run、不可变快照、协议偏离和升级决定均追加到本文。

## 6. 实施记录：01 最小闭环的 A1–A4 与 B 五时点

2026-12-19，Asia/Shanghai。状态：实现完成、功能级验证通过；自主采用与净收益未验证。代码树 `C:/Users/qi/orca/workspaces/layered-harness/frontier-evolution-fixes`，分支 `tools-only/frontier-evolution-fixes`，基线 `5cd671c8`（"Fix frontier evolution workflow integration"）。按 [开发流程](../../development-workflow.md) 与 [变更模板](../../templates/meta-harness-change.md) 记入本文件。

### 6.1 问题与命题

- 真实失败：同一回执（`status=rejected, valid=false, episode_complete=true`）下，只有 `solveStep` 的 Workflow 令 `adapt_due=false`，原生默认为 `true`。根因是 `host_pi.ts` 的 `afterSettle` 调用未读 `runWorkflow` 的 `skipped` 返回值，把"入口不存在"当成"入口执行且未请求"。第 4 节的四组对照就是复现材料。
- 窄命题：把"本次准备实际做了什么、下一步用了什么、后果如何结算"冻结到产生它的单元版本上并投回原有策略审阅后，缺失入口不再截断默认审阅；请求进化标志不再被记作已执行审阅；Workflow 的调度不再被 Host 重复计数；Agent 下一次审阅能看到版本、材料、工具、提交与回执的对应关系，并按同一份证据维持或修订。
- 减少的负担：截图式反复取证（原需重读 `process-evidence.jsonl` 与多个 `sync-*.json` 才能拼出"版本→材料→提交→回执"）压缩为一行替换式摘要；不再需要为核对版本来源而增加审阅轮。
- 适用与合理不使用：无自定义 Workflow、入口正常执行且未请求、版本在结算后发布、无后续审阅机会时均可合理不使用；此时记为未知或无后续机会，不虚构证据。
- 范围与非目标：只改 Host 记录与投影；不改 Kernel 的入口跳过语义、权限、预算、策略校验。第 4 节附录的 `parentSelection` 校验冲突明确不在首批。

### 6.2 设计与成本

- 复用 `reflect_component`、`workflow_solve_step`、`bound_use`、`component_injection` 与 `process-evidence.jsonl`；新增的只是事件字段与一行摘要。
- 版本来源冻结在单元开始：`ActiveWorkflowPlan` 增加 `hash`、`inputSequence`、`workflowCall`、`pinId`、`materials`、`tools`、`submissionCallId`；experiment id 取单元开始时已 pin 的条目，不回读结算后的文件。
- 新增与移除：无新增常驻提示、必填字段、工具、硬性动作门槛、worker 或管理轮。新增成本是每个非默认 Workflow 单元在 `process-evidence.jsonl` 上的若干事件，以及紧凑 dossier 中一行 `workflow_use`；两臂后台采集相同，仅反馈可见性不同。
- 权限/版本/环境边界：保持既有权限与预算检查；Kernel 仍拥有入口是否存在的判断；Host 只记录调度决定。
- 放弃与恢复：无后续机会的版本在退出时封存为未验证；已完成的实验仍由现有 pin 清理覆盖。

### 6.3 实现与验证

- `packages/cognitive-harness/src/kernel/host_pi.ts`
  - A1/A2：`afterSettleState: "missing" | "error" | "executed"`（2163–2167）；`runWorkflow` 结果按 `wfRes.skipped` 记 `missing`、正常返回记 `executed` 并设 `scheduledRounds`、抛错记 `error` 并写 `orchestration_error`（2260–2272）；调度判定改为 `due = afterSettleState === "executed" ? (scheduledRounds ?? 0) > 0 : defaultDue()`，其中 `defaultDue()` 复制原默认事件/冷却语义（2327–2333）。
  - A3：Workflow 只写 `workflow_schedule`（`component/version/hash/boundary/after_settle/due`），不再 `recordInvocation`；可执行 Policy 分支保留原调用记录（2397–2404）。
  - A4：`solveStep` 的 `evolve` 只记 `workflow_evolve_request{consumed:false}`（1876–1888），结算时记 `workflow_unit_outcome` 与 `workflow_evolve_unconsumed`，两者都不参与 `due`（2090–2123）。
  - B 准备：`workflow_solve_step` 记录增加 `hash/input_sequence/workflow_call/boundary/pin_id/materials/tools`；`materials` 在同一边界用 `materialStatus` 解析为 `mounted | missing | ineligible`（含 memory 截断标记），`bound_use` 与 `component_injection` 附带 `workflow{component,version,hash,workflow_call}`（1894–1918、1852–1856、2798–2804）。
  - B 执行：`tool_execution_end` 附 `workflow{component,version,hash,input_sequence}`，提交工具附 `submission:true` 与冻结的 `experiment_id`（775–797）。
  - B 结算：`system.close(event)` 前写 `workflow_unit_outcome{executed:"submitted"|"unknown", submission_call_id, experiment_id, settled, verdict, duplicate, evolve_requested, evolve_request_consumed, tools}`（2090–2123）。
  - B 退出：`session_shutdown` 为未获后续机会的版本写 `workflow_use_archived{verified:false, reason:"no_followup_opportunity"}`（2442–2462）。
- `packages/cognitive-harness/src/kernel/host_pi_compact_dossier.ts`：`buildCompactDossier` 增加 `workflow_use` 一行（`component@vN#hash8`、`prepared`、`executed`、`settlement`、`experiment`、`last_boundary`、`schedule`），替换而非重复 `pinned_experiment`/`recent_experiments` 已表达的内容（284–321）。准备材料的解析从 `before_agent_start` 移到同步边界，避免"记录说缺失、提示却已装载"的自相矛盾。
- 新增 `tests/kernel_workflow_use_tracking.test.ts`（5 例）：A1/A2 三态、A3 不重复计数、A4 请求未消费、B 五时点（准备材料、工具归属、提交身份、结算版本、dossier 行、退出封存）。测试助手按"先 `submit_candidate` 再写回执"构造，回执需带 `action_id`，否则 `public events must sync in sequence` 会连锁失败。
- 回归（本机 Windows，免费用检查）：
  - `node --experimental-transform-types --test --test-concurrency=1 tests/kernel_l3_l5_synergy.test.ts tests/kernel_host_pi_codeact.test.ts tests/kernel_workflow_runtime.test.ts tests/kernel_unit_settlement.test.ts tests/kernel_workflow_use_tracking.test.ts` → tests 60 / pass 60 / fail 0（67.2s）。
  - `PYTHONUTF8=1 PYTHONPATH=src python -m pytest tests/test_frontier_cognitive_pi.py tests/test_frontier_pi_infra.py tests/test_frontier_pi_recovery.py -q` → 71 passed, 2 skipped（144.7s）。
  - `node tools/check_core_boundaries.mjs` → Boundary check passed：65 core files、2 integrations、3 single-source artifacts。
  - 全量 kernel 回归 `node --experimental-transform-types --test --test-concurrency=1 tests/kernel_*.test.ts`（24 个文件）→ tests 302 / pass 299 / fail 3。三个失败与本次改动无关，在基线 `5cd671c8` 上以 `git stash` 移除本次两文件 diff 后原样复现（同一三例、同一断言）：`tests/kernel_review_schedule.test.ts:105`（`review_schedule.due` 期望 true 实为 false，走 `integrations/frontier_engineering/runtime.ts` 的 `host_serve` 调度解析）、`tests/kernel_host_serve_resilience.test.ts` 的 "P3: evolve repairs malformed batch changes…" 与 "Cut 1: evolve partial batch applies…"。这些测试只导入 `host_serve.ts`/`index.ts`，不导入本次改动的 `host_pi.ts` 与 `host_pi_compact_dossier.ts`，故属路径外的既有失败，不计入本层证据，也不在此处顺手修（一次只改一个主因素）。
  - 第 4 节负例表覆盖：调度三态与四组对照、入口抛错、只产生请求标志、提交/重复/未知结算、压缩后 dossier 行；未覆盖：真实模型请求中的可见性、pin 与 Workflow 并存的另做实验、同名 V2 覆盖、迟到/重放回执的端到端。
- 机会漏斗与断点：本层只证明事件产生与投影正确；"Agent 是否在真实单元里读并据此行动"未测。语义与连续性：dossier 行在压缩后仍由 `process-events` 重算，不依赖被压缩的对话。

### 6.4 四层证据

| 证据层级 | 状态 | Provider / environment | 产物及结论边界 |
| --- | --- | --- | --- |
| 功能正确 | 首批通过 | 无模型；Windows 本地直跑 | 60 项定向 kernel + 全量 302 项 kernel（3 例为基线既有失败，路径外）+ 71 项 Python + 边界检查；只覆盖 01 第 5 节的 A/B 行为 |
| 全链路可达 | 局部接线通过 | 脚本 Workflow 与 fixture | 事件从准备到退出可关联；未在真实 Pi 会话中验证 |
| 自主采用 | 未验证 | 无真实 provider | 无 Agent 读取并改变行动的轨迹 |
| 净收益 | 未验证 | 未运行配对实验 | 无质量与成本对照；第 3.3 节判定规则未触发 |

### 6.5 交付决定

- 已支持：A1–A4 与 B 五时点的功能行为；缺失 `afterSettle` 不再截断默认审阅；请求不等于审阅；Host 不再重复计数 Workflow。
- 未支持：真实模型是否会使用该行、使用后是否产生净收益。第 4 节表格是实施前快照，仍以本节的四层结论为准。
- 下一可证伪检查：在固定快照中跑第 3.3 节的 3 对 AB/BA/AB 普通运行，先报真实单元与审阅机会分母，再看 `workflow_use` 行是否出现在真实请求中，以及是否出现"版本→材料→提交→回执"的独立行为差异。预算与停止规则见 3.2；未获经费前不得声称采用。
- 关联待办：`docs/deferred-research-todos.md` 中 A（ARC 适配边界）与 D（上下文压缩连续性）与本节的版本冻结、替换式摘要相关；本次不改变其状态。

### 6.6 默认打开（2026-12-19 收口）

- 用户指示（2026-12-19）：核心特性若有配置开关则默认打开，然后提交。A1–A4 与 B 五时点本身无开关；唯一决定"反馈是否可见"的既有开关是 `PiHostOptions.dossierMode`，原先默认 `legacy`，使 `workflow_use` 行只在显式 compact 时出现。本次把默认翻为 `compact_dual_track`。
- 改动：
  - `packages/cognitive-harness/src/kernel/host_pi.ts:151-152` 注释、`1112-1113` 分派条件改为 `options.dossierMode !== "legacy"`；`legacy` 保留为显式回滚值（一个词）。
  - `integrations/continual_learning_bench/extension.ts:44-47` 显式固定 `dossierMode: "legacy"`，其 `adapt_prompt.md` 与既有断言保持不变；Frontier 继续显式 `compact_dual_track`。
  - `tests/kernel_host_pi_codeact.test.ts` 两处断言 legacy 投影的用例显式传 `dossierMode: "legacy"`（其余四处本已 compact）。
  - `docs/plans/2026-12-18-slice3-dual-track-projection-and-prompts-guide.md` 第 2 条红线与"放弃与恢复"按新默认更新。
- 回归（本机 Windows，免费用检查）：
  - `node --experimental-transform-types --test --test-concurrency=1 tests/kernel_host_pi_codeact.test.ts` → 22/22 通过（18.4s）。
  - `... tests/clbench_extension.test.ts tests/kernel_l3_l5_synergy.test.ts tests/kernel_workflow_use_tracking.test.ts tests/kernel_slice_a_diagnostics.test.ts` → 43/43 通过（36.7s）。
  - `PYTHONUTF8=1 PYTHONPATH=src python -m pytest tests/test_frontier_cognitive_pi.py -q` → 14 passed（106.3s）。
  - `node tools/check_core_boundaries.mjs` → 通过（65 core files、2 integrations、3 single-source artifacts）。
  - 全量 kernel 套件（24 文件）结果见下一条；`tests/test_frontier_cognitive_adapter.py` 14 例失败在翻转前基线 `764a5ed` 上原样复现（该文件经 `runtime.ts → host_serve.ts` 调用，不导入 `host_pi.ts`），属路径外既有失败。
- 结论：默认配置即携带 `workflow_use` 反馈；CL-Bench 以显式 `legacy` 保持其文档化契约，回滚成本仍是一个词。四层证据等级不变（功能正确通过，采用与净收益未验证）。

### 6.8 V0.1 收口：控制消费边界（2026-12-19，实施前协议）

- 授权范围：本地代码核对、最小修复、免费诊断和文档同步。不干预远端 bc02df0 运行，不启动付费实验，不强制创建 Workflow/V2，不修改 cadence 或 ADAPT 轮数。
- 确定性问题：在 e9f4f45 上通过普通 `reflect_component` 发布声明式 `policy.controls.allowConsult=false`，随后原生 `consult` 仍调用脚本 provider。新增负例在修复前失败：`explicit false must reject consult`，actual false / expected true。远端报告中的 allowConsult=true 并不复现此错误；本地反例是独立权限契约证据，不是远端收益解释。
- 窄命题：在共享 consult 执行入口读取现有有效 controls，显式 false 在 provider 调用和单元次数消耗之前拒绝；撤下策略恢复原有许可；P4、carrier 和总预算约束不得被 true 绕过。
- 选择与生命周期：复用既有控制状态与工具错误回执，不加 schema、worker、常驻提示或模型轮。拒绝结果直接返回当次调用，Agent 决定后续动作；策略撤下清除控制。执行守卫替代 Agent 自觉遵守布尔限制，不引入新的语义审批。最小一次修复仅此主因素；ADAPT 请求持久化另留诊断缺口，不同时扩建遥测。
- 运行前协议：Windows / 本地 Node / 脚本 provider，基线 e9f4f45 加未提交测试；先负例红灯，再守卫修复，再 workflow tracking、Pi CodeAct、L3–L5 synergy、diagnostics 免费回归及 core boundaries。主要断言是被禁调用零 provider 请求、零额度消费、撤下后可调用；失败即修订。真实 provider、自主采用与净收益不在本次预算内，全部未验证。
- 控制路径核对：`host_pi.ts` 的 effectiveMaxToolCalls 把 unitTurnBudget 限定在配置基数至两倍；单位是工具调用而非原生模型轮。`pi_algorithm.py` 的 apply_controls → select_parent_for_control → resolve_parent_path → sync_parent_to_workspace 消费父选择；输入同步发生在该次父选择之后，必须核对具体生效单元，不由绑定记录推断。phase 进入 before_agent_start 提示/WorldState，不等于执行强制验证。
- 请求可见性：现有五时点测试在 modelRegistry.streamSimple 边界直接断言 workflow_use；这是脚本请求接线，不是远端 HTTP 输入证据。evolution_session.ts 记录 usage/tool 而未持久化完整请求，不能重建远端每轮实际上下文。两次 incomplete 的原因需完整调用序列、预算和结束记录；不预先归咎于六轮上限。
- 远端待取证：实际源码快照及代理 timeout 补丁、Pi 版本和启动配置；V1 全文/哈希含 cadence；发布后的 public sequence、unit 与 review boundary 对照；父文件和工具限额实际生效证据；ADAPT 请求/结束原因及去重后的父子 usage。报告摘要不可替代原始日志，不要求为本次检查重启运行。
- 关联 backlog：A 的执行边界、B/C 的子调用权限/父子成本、D 的反馈可见性相关；本地守卫与脚本请求断言均不能关闭其真实采用和连续性质量问题。

- 实现结果：共享 consult 入口直接读取 `activePolicy?.controls ?? activeDeclaredControls`，显式 false 在计数与 provider 调用前拒绝。最初读取 ControlPlane 的方案未通过负例：其 ScientificControls 白名单不含 allowConsult；因此复用已保留的原始有效控制，不扩展通用状态协议。修复只增一个执行检查，撤下恢复沿用现有逻辑。
- 免费回归结果：四文件 `kernel_workflow_use_tracking`、`kernel_host_pi_codeact`、`kernel_l3_l5_synergy`、`kernel_slice_a_diagnostics` 共 39/39 通过（42.6s）；core boundaries 通过（65 core files、2 integrations、3 artifacts）；git diff --check 通过。日志位于代码工作树 `closeout-tests.log`。新增负例先红后绿，覆盖拒绝零请求及撤下后首个调用仍有额度。未跑全量套件或新增真实 provider。
- 四层交付：功能正确通过（限定上述诊断）；全链路仅本地脚本接线通过、远端未验证；自主采用未验证；净收益未验证。提交 `53a232479a299116dd5d5f145424a1da2684538d` 已与前序归属修复 `e9f4f45` 一起位于远端 `tools-only/workflow-unit-attribution`，并核对远端 HEAD；不回写远端运行，也不声称第一阶段真实 Workflow 再修改验收已完成。

### 6.9 机制事实与瘦身兼容修复（2026-12-19）

- 授权与命题：用户根据 bc02df0 远端阶段报告要求修复机制问题；保留运行快照，不新增付费请求、不强制创建 Workflow、不增加 ADAPT 轮数。确定性预测：已提交修改与审阅结束分开记录；真实控制消费进入本单元归因；反馈不重复、不越过 8000/6000 字符预算且关键身份可恢复。反例包括只绑定未消费、同名版本替换、未正常结束、压力下反馈消失。
- ADAPT：明确发布后在同一回复最后调用 finish；首个 finish 封闭后续工具调用。返回与记录增加 termination_reason、committed_mutations，区分正常结束、纯文本退出、轮数耗尽、错误、超时、取消；不把已发生修改抹掉，也不把 incomplete 标为 completed。没有额外收尾轮。
- 控制：仅在实际工具额度扩展被使用、allowConsult=false 拒绝真实咨询时记控制消费；冻结控制来源，关闭单元时按适配器实际 proposalRequestId 关联 receipt，防止新版本认领旧消费。绑定/显示不算干预；write/edit 与已有验证宽限不凭超过基数即记为改变。此修复不宣称覆盖父候选选择、所有领域控制或语义因果收益。
- Workflow：Kernel 返回实际执行 source，Host 结算记录使用该身份；准备材料只标 resolved，真实注入重建 mounted/version，结算携带实际材料。工具开始冻结 plan，失败提交不标 submitted。solveStep evolve 标志保持未消费。反馈进入已有审阅后区分 delivered/completed，退出不再一律称无机会；不会强制额外审阅。
- 瘦身：prepared 局部限制 480 字符、删除 skill 重复；保留版本/结算/边界及 read_process_evidence 的过滤后位置参数，压力下先减细节而非删除反馈骨架。工程/策略总量仍为 8000/6000 字符。恢复仍是按需，未新增模型手续。
- 验证：新增 closeout 8 组、双轨预算 12 组；八文件整合回归 87/87，通过冻结控制版本进入结算的新增验证；最终小范围重测 42/42 通过，日志 mechanism-final-tests.log。边界检查通过。仅 session 两文件独立类型检查通过，项目类型检查仍存在其他错误，不能声明全项目类型检查通过。脚本模型和合成压力测试只证明功能/局部接线，真实采用、认知连续性和净收益仍未验证。
- 尚未完成及后续冲突边界：本轮未新增“试用结果必定触发审阅”调度；复用下一次既有审阅。跨新输入保存所有待复核版本、从未运行的新版本完整退出分类、父选择的消费者证据、迟到外部回执的端到端关联仍需独立测试/实现。02–05 不应重造终止状态、控制消费事件或反馈账本；以上未验收部分不得由局部通过推断完成。B/C/D 待办仍开放。

### 6.7 单元归属与版本边界加固（2026-12-19，独立后续提交）

- **真实机会与窄命题。** §6.3 的摘要原先取最后一次 `workflow_solve_step`，却只用组件名与 hash 找 `workflow_unit_outcome`、只用组件名找 `workflow_schedule`。同一个版本跨单元复用时，可能把旧回执当成新单元结果；热更新同名组件时可能把结算钩子版本写成准备版本。只加固事件关联，不改审阅时机或 Agent 调用路径；推翻条件是精确关联仍错配、现有五时点回归失败或引入常驻模型轮/提示。
- **设计、职责与成本。** 在 `packages/cognitive-harness/src/kernel/host_pi.ts` 关账前为 `workflow_unit_outcome` 记本次结算 `boundary`；在 `packages/cognitive-harness/src/kernel/host_pi_compact_dossier.ts` 用 `component/version/hash/input_sequence/workflow_call` 匹配单元结算，若未结算则 `executed=unknown` 且不展示旧回执。调度只在同一已结算的 `sequence/boundary` 上关联，显示 `afterSettle` 实际组件版本而不冒充 `solveStep` 准备版本。沿用既有事件文件与单行摘要，不增工具、开关、模型请求或 Agent 手工字段；旧事件缺少身份时保守地显示未知，不从最近版本猜测。
- **测试与边界。** `tests/kernel_workflow_use_tracking.test.ts` 增加同版本前一单元已结算、后一准备尚无结果的合成事件反例（先红后绿），并断言常规结算行显示结算钩子身份；定向五文件回归 61/61，`node tools/check_core_boundaries.mjs` 通过。测试基于脚本模型/合成事件，仅能说明功能正确和局部接线；真实热更新期间的跨版本调用、provider 请求可见性、自主采用、持续修订、任务收益均未验证。无结算和迟到/重放回执的生产端到端去重、Runner 下一父版本应用及旧回调 CAS 均不在本切片，不得由本次断言推论它们完成。
- **版本隔离与后续去重。** 用户远端运行冻结在 `bc02df0`，此补丁另开 `tools-only/workflow-unit-attribution`，不回写运行快照；该运行按旧逻辑分析，多单元同版本时须手工核对事件。02 的 V0.2–V0.4 仍按出现真实限制再启动；03 §3 后续只需处理上述尚未接通的 Runner/回调/重放边界，别再造另一份准备→回执关联账本。实验反馈投影的收益需真实 provider/对照数据，不能拿本次功能回归替代。

<a id="v015"></a>

## 7. V0.1.5　执行方式对照与自主修订（2026-12-20）

**状态与快照。** [06 设计](06-v015-method-evolution.md) 已落盘，M1–M3 和正式实验待实施。评估对象为 `tools-only/frontier-evolution-fixes@fcfef53b4c70f5d035280cfd3c66dbbef973d413`。原第 3 节的 A/B 检验反馈可见性。本节的 execution/B、execution/C 检验选择下一项检查的执行方式，两者独立。

**问题与命题。** 01 的工作流使用摘要可以把准备与回执对齐。工具执行后主任务是否真的采纳、执行者变化是否节省了模型决策、模型能否自主纠正过时的取证位置仍缺证据。既有脚本探针显示，当初始和最终覆盖跨过判断阈值时，只换取证字段就能改变下一项检查。尚无此类普通模型行为的真实发生率。固定方法和输入后，预期 C 比 B 减少做出有效下游行动前的请求且不损害完成率。若只提前了工具调用、模型依然重复检查或质量退化，不支持对应收益主张。

**设计与成本。** 两臂共用计划与提交说明修复及有界采集，复用版本、原生提交和既有审阅。先做 3 对 B/C，再单独做 3 次普通 U。V1/V2 短分叉另计。依据 06 第 4、7 节锁定请求、墙钟、金额、停止条件和留出评分。没有新增强制模型轮次。计入工具、请求审计、创建、复盘和失败开销。没有真实运行或付费授权。

| 证据层级 | 截至本记录 | 环境、证据与限制 |
|---|---|---|
| 功能正确 | 已有路径的选定诊断通过，新增设计未验证 | Windows、Node v25.5.0。06 第 8 节列出的四个仓库测试文件加独立 `retrieval.test.ts` 共 39/39，其中 5 个检索场景由脚本指定 V1/V2。Python 指定两项 2/2，12 项未选。日志随本次设计交付包提供 |
| 全链路可达 | 局部脚本可达，V0.1.5 真实链路未验证 | 模拟 Pi Host、合成数据和本地 SSE。验证了绑定工具、结果投递及已有回执路径，未在真实外部模型上验证新实验驱动 |
| 自主采用 | 未验证 | U 组待执行。按 06 第 5、6 节登记全部机会、无引导来源、实际动作、反证、版本差异和新输入复用。核查压缩后反证是否保留 |
| 净收益 | 未验证 | 无实际费用和任务对照。B/C、修订短分叉及端到端随机对照分开报告 |

**交付决定。** 保持现有默认值。先完成 M1 与 M2 的负例和双路径权限预检，再用 M3 检验同一证据下两组能否进行可比行动。后续在此追加真实快照、协议偏离、逐对结果、未知项及是否继续的依据。子研究回传和压缩后连续性仍属[延后事项](../../deferred-research-todos.md)，本批未改变其状态。

### 7.1 Goal 启动与工程协议（2026-12-20）

- 用户授权：管理 Agents，以最新可核实 frontier-evolution-fixes 创建独立 codex 分支；真实 S、B/C、U 和条件 R，每次独立任务运行合计 USD 200，父子/ADAPT/失败/预热/在途全部计入。授权不是正结果保证；负结果和合理不使用保留。Goal 已创建且保持 active。
- 基线：远端 fetch 的 FETCH_HEAD 与本地分支均为 `fcfef53b4c70f5d035280cfd3c66dbbef973d413`。实现目录 `D:/agent/.codex/worktrees/v015-acl-demo`，分支 `codex/v015-acl-demo`。复用其他工作树已有 M1/M2 修改，原工作树保留。
- 唯一动态验收记录：本文件 §7；完整设计包迁入本分支，旧目录仅作历史来源，不能并行追加新批验收。06 附录是历史快照。
- 主命题维持执行方式差异及自主方法修订；任务改为八实例低维符号回归流，理由和迁移边界见 06 实施修订。当前实现自产结构模板和系数，不是下载的 SRBench。公式或常数修订不计 L4。任务是否适合仍须普通 S 实测。
- 最小生命周期：公开数据进入当前 input；Agent 自选评估和方法；反射发布使用现有版本存储；Workflow/runTool 和原生调用读取同一工具；公开回执进入下一 input/既有 ADAPT；方法由 Agent 保留/修订/撤下。运行结束清理进程但保留证据，不增加强制审阅或强制创建。公开求值工具替代手工编写白名单表达式求值，不能提供诊断分支答案。
- 先导协议：S 一次，八实例/40请求/1200秒；符合机会条件后 B/C 三对 BC、CB、BC，每臂八单元/40请求/900秒；U 三次各八实例/60请求/1800秒；实际自主修订满足条件才 R 两臂各四单元/12请求/300秒。45秒收尾，模型统一 AZ / glm-5.3-flash，设置在真实运行前冻结。S 方法不泄漏给独立 U。
- 科学否定条件：只有公式求解无方法机会则不支持任务适用性；有方法但不执行/不采用则沿最早断点诊断；C 提前检查但重复决策不减少、质量退化或总成本上升则不支持净收益。人工方法仅标接线诊断，不能代替 S 发现。
- 工程确定性缺口：Windows workspacePolicy 不能阻止任意 Python 读取宿主文件；改用 Linux bwrap 两层边界，可信 Pi 与 Agent Python 分开，关闭 Pi 原生任意 shell/file 工具，保留受限 harness 工具。该隔离是评测完整性前提，不计自进化贡献。
- 费用缺口：只读核验已确认模型存在及公开 ratio，但实际凭据 group、svip/vip 倍率、cache-write 和模型限额未公开。条件计算 group1 输入0.4/M、输出1.4/M、缓存读取0.115/M，不能当作已核实价格。详见 [价格报告](../../reports/v015-provider-pricing.md)。真实付费暂未启动；不能把未知费率填成0或把公开最大 group ratio 当总上界。
- 预算机制：所有请求共用代理，按完整上下文及最大输出冻结价格做每请求最坏预留；失败/未知不释放预留，实际 usage 与预留分开报告。该机制在价格和模型上界未核实前不构成可接受的真实 USD 停止器。

持续清单：

- [x] 核实基线、新分支、保留其他工作并分配开发职责。
- [x] M1 共用事实投影与 M2a 逐次 Workflow 工具尝试；公开请求钩子离线检查。
- [x] 快速任务生成/公开求值与拟合/外部隐藏评分；公共模块与生成器单源拆分。
- [x] AZ 只读价格/模型/凭据可用性核验，明确无法核实的费用边界。
- [ ] M3 冻结快照实际加载、受控发布回读、双路径预检、实际 Pi 隔离接线验收。
- [ ] 真实 provider 请求身份和金额停止器验收。
- [ ] S、符合条件的 B/C、独立 U、条件 R；语义独立复核和四层结论。
- [ ] 最终提交、推送及交付记录。

### 7.2 首批工程验收与保留断点

代码切片：`ada625c` 为 M1/M2；`c10e925` 为合成任务、Linux 隔离、冻结 S/U driver 和机械 audit。全部为独立开发分支提交，未合并默认。

| 检查 | 实际结果 | 证据边界 |
|---|---|---|
| Node M1/M2 定向四文件 | 17/17，通过，22.77 秒 | 计划/提交者/客观回执分开；真实安装 Pi 的发送前钩子；逐次工具身份/失败/截断；独立 Host 参数与结果对齐。无外部 provider |
| Windows SR 与隔离套件 | 29 passed、3 skipped，3.02 秒 | 28 项任务/评分及1项隔离拒绝；真正 Linux 边界在 Windows 跳过 |
| Windows driver 离线子集 | 5 passed、2 deselected，67.38 秒 | 源码副本/冻结资产、未授权拒绝、预算保留、机械审计及不支持字段 |
| WSL Linux 隔离 | 4/4 | 真实 bwrap、活跃网络/越界 symlink/隐藏文件/环境/只读公开数据、persistent Python 真实协议 |
| WSL 实际 Pi 两题 | 1 passed、5 deselected，4.92 秒（后续预算字段适配后再次通过） | 本地脚本 SSE；禁用内建 shell/file，保留反射及提交；同一 Session 两题，不证明自主行为 |
| WSL 原生/Workflow 双路径 | 1 passed，10.00 秒；`/opt/v015/driver-tests5/` | 两侧真实调用成功，比较 valid/nmse/mse/complexity/points/split。未完成所有政策与额度条件的通用等价证明 |
| 核心边界检查 | 通过，66 core files、3 integrations、3 artifacts | 架构边界，不代表方法采用 |

真实断点与单因素修复：首次外层只读 agent 配置无法创建 Pi settings 锁→只允许可信配置目录写，inner 仍不可见；inner 只挂 kernel 导致运行时 `--check` 失败→精确增加同级可信 runtime.py；runtime 缺 `type:module`→保留根 package.json；缺 TypeScript→安装锁定 5.9.3；原生动态工具需 `{args:...}` 包装→预检使用真实包装，不把工具报错当成功。失败轨迹保留在 `/opt/v015/pytest-closeout-01/02/03/` 和 `/opt/v015/driver-tests*/`，不是删除失败再报通过。

工程审查另修：未知缓存价格不再默认当输入价；拒绝多输出 n>1 和未计价字段；runtime 实际源码须与 snapshot 匹配；未支持温度/种子不能静默写成固定参数；future 实例逐次公开；异常/未提交/隐藏评分未完成不标 finished。Pi 实际正常发送的 reasoning_effort/store 作为明确允许字段保留，隐藏推理正文不作研究证据。

目前未验证：外部 provider hook→转发→响应唯一关联；AZ 费用上界和实际账单；真实普通运行中的 O/D/P/X/T/F/R/X2；完整 B/C 调度与条件 R；内外 Python 依赖冻结和所有权限/额度的实验预检。脚本双路径仅覆盖共同工具参数与输出，不能代替这些条件。

| 四层 | 当前结论 |
|---|---|
| 功能正确 | 已述离线与 Linux 检查通过；剩余范围单列 |
| 全链路可达 | 本地脚本 SSE / 实际 Pi 局部通过；真实 AZ 链路未验证 |
| 自主采用 | 未验证，无真实模型任务运行，不从脚本发现倒推自主发现 |
| 净收益 | 未验证，无真实 B/C、U 或 R 对照。评分CPU快不代表模型总延迟快 |

模型付费请求数为 0；模型支出为 USD 0（没有请求）；未来真实运行费用仍未知，不把“预留上界”称作账单。工程安装与管理 Agent 开销未由该实验代理计费，不能称测得全项目开发成本。决定：保留实验分支，继续可独立完成的工程，真实付费等待完整 AZ 费率/限额证据，不提升默认、不制造 V2。B/C/D 延后事项仍开放。

### 7.3 调度、公开证据与环境指纹补齐

- `2c24a04` 新增 B/C 批次 prepare/run/audit：三对顺序 BC、CB、BC；每臂独立 manifest、进程、USD200/40请求/900秒/八单元上限。正式方法包必须来自 S、保存公开引用哈希和实际 active 版本，并有独立语义资格与权限等价审阅；软件不自动判定方法正确。直接调用单臂也须核对冻结包与实际组件/方法全文。没有真实 S 方法时不可启动。R 仍拒绝，等待真实修订和对照起点。
- 资产预检比较两臂全部公开及隐藏数据字节，只排除含绝对目录的资产 manifest。批次检查使用真实生成器构造六臂，源码复制在单元检查中作轻量替代。机械配对 CSV 中未运行保持 not_run/unknown。
- RPC 与转发请求统一公开证据过滤：排除整块 thinking/reasoning/analysis/signature 及认证，保留公开工具/文本/usage/transport；不改变真实协议。private 根事件不写 null。历史 raw 轨迹不追认为已脱敏，不读取其中隐藏推理作研究。
- 环境指纹记录内外 Python 可执行文件、NumPy/SciPy 入口及两个数值原生模块哈希、bubblewrap版本，prepare 冻结，准入与 runner 复核。不是完整 /usr、内核或全部动态库冻结。
- 代理为每次转发分配唯一 transport 身份，绑定 getresponse 的状态与公开 request-id 响应头，不读正文。发送前与代理按公开 payload 一对一哈希关联；重复相同请求 ambiguous，不按时间猜。流正文完成/缺失费用继续未知。
- 最新整合 WSL 检查：44 passed、1 deselected，14.24 秒（任务/隔离/公开证据/B-C/driver，排除先前独立通过的源码复制长检查）；选定环境与关联增量 Windows 10 passed、1 skipped，1.89 秒。仍为本地脚本模型，AZ 请求数 0。

现状态清单更新：M1 功能完成；M2 公开调用与本地 transport 接线完成，真实 AZ 关联待验；M3 S/U 与 B/C 调度、真实发布回读、资产对齐、快照及机械 audit 可用，真实运行协议与方法资格须 S 取证，条件 R 续跑未实现。付费总费用上界未知仍为实际阻塞，不能据此称 ACL 的自主性或收益命题已获支持。

### 7.4 真实先导启动：用户取消金额门槛（2026-12-20）

用户最新指示“开始，真实验证，不需要计费，不考虑成本上限”覆盖此前 USD200 及价格核验准入要求。运行显式 amount_limit_waived=true，金额预留/实际账单均写 unknown/null，不宣称服务免费；保留 40 请求、1200秒、八实例、同模型与隔离边界。未知AZ费率不再阻止真实运行。

实际批次 `/opt/v015/real-s-03`，模型 `az/glm-5.3-flash`，端点 `/v1` OpenAI兼容，thinking=low，最大输出本地配置4096、上下文本地配置131072（非平台限额核验），seed73418/standard，同一PiSession。独立源码归档 `/opt/v015/source-real-01`，运行从 batch snapshot 导入；可信 runtime `/opt/v015/runtime-real-01`，不加载正在修改的开发源码。

前两次 prepare 在请求模型前因runtime源字节不同/历史pyc不匹配停止，均无模型请求；修复复制确切源码并从源码哈希排除生成pyc，另开real-s-03，失败产物保留。真实第一实例已提交，公开validation NMSE=0，7次请求。尚无自主方法发布/修订或收益结论；继续原窗口，不因未出现V2延长。

### 7.5 真实先导结论与回执契约故障（2026-12-20 11:39）

- S `/opt/v015/real-s-03` 已结束：计划八题、进入三题、提交两题；40次代理准入尝试，44条发送前钩子（含拒绝后重试），37条usage。34条unique、6条ambiguous、4条unknown请求关联。公开usage为prompt434522、completion12823；失败或在途未知不填零。最终因请求上限结束。两题外部IID/OOD NMSE分别0/0与1.08663e-7/2.64033e-4。无Agent发布方法，不满足正式B/C方法来源。
- 原先将S无ADAPT解释为“未到第四题边界”不充分，现被更直接的接线证据纠正：普通U `/opt/v015/real-u-01` 已提交四题，仍无orchestration-decisions且全部adapt_due=false。检查Host契约发现只有receipt.episode_complete=true才进入关闭、审阅边界和调度分支；新runner漏传该字段。故这两个批次均不支持对ADAPT采用倾向的推断。S公开TASK解题、请求链与外部评分证据仍有效。
- 11:38以SIGINT停止顺序U启动器，U1正常执行finally保留四题隐藏评分及incomplete/KeyboardInterrupt终态；U2/U3未启动。保留计划三运行分母，不能称三次自主实验完成，也不以中途发现工程故障替换或隐藏U1。
- 修复限定为领域适配器补齐“一个提交关闭一个回归题”的既有episode_complete契约，不改审阅cadence、任务难度、模型、方法提示、阈值或评价标准。先检查至少四题结算→常规ADAPT→后继TASK，再冻结新源码/新目录重跑。旧快照/source-real-01与runtime-real-01不修改。
- 当前四层结论：真实TASK/提交/公开评分/请求采集局部功能成立；结算→ADAPT全链路失败；设计定义的自主方法采用及净收益均未验证。局部拟合成功不是L4/L5。详见独立公开证据审阅报告，审阅结论须纳入本次工程归因修正。

### 7.6 回执修复冻结与新真实先导（2026-12-20 11:44）

- 修复提交并推送 `50ab68d`；runner仅增加receipt.episode_complete=true。本地真实Pi+bwrap/脚本SSE五题检查通过，产物 `/opt/v015/receipt-contract-smoke-03/`：第二题已累计两个结算，第四题adapt_due=true、生成orchestration-decisions，实际finish_evolution后出现后继TASK。该结果只证明接线。
- 新归档 `/opt/v015/source-real-02`，独立运行依赖 `/opt/v015/runtime-real-02`；从提交归档建立Linux本地冻结仓库，实际snapshot字节仍由manifest重新记录，不用Git版本替代。旧source-real-01/runtime-real-01保持不动。
- 新S `/opt/v015/real-s-04`，仍seed73418、standard八题、40请求/1200秒、low、本地输出4096和原模型/端点。只有episode-complete适配器修复为主要行为变量；金额豁免沿用已授权共同配置。先导重复同seed不是独立泛化样本，也不与原S混合成净收益比较。
- 独立开发Agent在run_meta终态后审阅公开证据，不将诊断回灌任务Agent。方法资格未建立前不构造正式B/C或R，不把正常ADAPT本身当成自主方法发现。

### 7.7 S04终态与新独立U（2026-12-20）

- S04计划八题、实际四输入三提交，累计提交请求6/13/32；40次全局准入后停止。38条usage，prompt224165/completion11307；32 unique、4 ambiguous、4 unknown，4次拒绝。费用未知。实际树摘要 `5daca1082ec057f520c2a4783275f00c0bca03508d84dab730efae9d57a93349`。
- 三个回执进入cycle1/2/3，第三题后no_progress触发strategy_l4_l5 ADAPT。四轮中读取记录及评分工具，然后自主发布memory/sr_pipeline_recipe v1；review_finding因缺identifier/statement失败，未finish，round_budget/incomplete。已提交memory不因审阅未完成被抹去。
- memory实际注入后继第四输入与TASK请求33–40。后续基函数/拟合与正文部分一致，也与此前做法相容；新增sr_evaluate建议未被调用、第四题未提交。仅证明自主策略记忆发布与送达，不能确认动作改变、可执行条件方法或净收益。没有合格Workflow方法来源，正式B/C暂不成立，R无条件。
- 新普通U按预定顺序从新目录 `/opt/v015/real-u2-01`、`real-u2-02`、`real-u2-03` 启动；seed73418/73419/73420，每次八题/60请求/1800秒，独立Session与空方法初态，source-real-02/runtime-real-02。不继承S记忆、不反馈S审阅。原中止批仍保留为单列工程失败，不能用新批覆盖。
- 具体独立复核：[S04报告](../../reports/v015-real-s04-review.md)。四层：局部功能及TASK→结算→ADAPT→memory→后继注入通过；完整可执行方法链未到达；自主方法语义采用和净收益未验证。

### 7.8 三次普通运行终态与停止本轮实验的决定

三次新U均按固定请求上限结束，1800秒并非停止原因；各四提交、五输入，共12/24计划题，15实际输入。请求各60，共180 admitted、178 usage、13拒绝。五次ADAPT：2 explicit_finish、2 round_budget、1 error；自主发布4 memory、1 skill，tool/Workflow/V2均0。记忆均到达后继TASK；一次新增具名评分工具调用与记忆建议对应，但无匹配对照，不确证因果收益。具体逐运行O/D/P/X/T/F/R/X2及负例见[独立报告](../../reports/v015-real-u2-review.md)。

正式B/C未启动：预注册S04方法来源不合格，不能事后从U挑skill冒充S。R未启动：没有已执行V1→合格反证→自主V2→再执行链。二者是资格不成立，非模型调用失败或已完成对照。条件R通用续跑设施仍未实现，不能称M3所有设计全部完成。

**skill调用点核查。** U03发布skill/sr_submit_gate v1的when为phase==SUBMIT or phase==VERIFY；无Agent orchestration/phase设置或loop_transition。world_state.ts在无control.phase时默认EXPLORE，不会匹配该when。Host的before_agent_start仍将其列为on-demand: read_component，实际11份后继请求可见；没有读取。故自动装载条件不相交，但按需入口可达。当前没有证据支持改宿主自动切换SUBMIT/VERIFY、强制读取或将when改成always；这会改Agent方法，不是修复已证明的接线缺陷。本轮只记录，不更改运行时。

**四层结论。** M1/M2选定功能、隔离及请求接线已有检查；真实结算/ADAPT/反射发布/后继注入已复现。完整可执行方法链未验证；普通记忆总结和发布成立，方法执行/自主修订未成立；净收益未验证。符号回归CPU评分快，但本模型在临时基函数搜索与局部修错上消耗大量请求，三U均未完成八题；不再称任务已证明最适合快速L4/L5论证。

**本轮累计资源。** 含旧S03、工程中止U1、新S04及新U三次，共289 admitted尝试、280 usage记录；已报告prompt2234007、completion95384、total2329391 tokens。缺失/失败/在途用量、账单金额及开发管理Agent成本未知，不填零。无请求的两次prepare失败另保留，不并入已计模型尝试。

**决定。** 保留实验分支，不提升默认，不以追加同协议重跑换取成功案例。已确诊receipt工程故障已修复并真实复核；其余负结果不当作必须修出的bug。下一独立研究可检验通用phase/when可解释性，或降低首次审阅前任务搜索负担，或减少ADAPT收尾负担；每项须独立预注册，不能混改、预置SR方法或据此追认本轮通过。原开放B/C/D认知连续性与子研究待办未关闭。

原始产物保留于WSL `/opt/v015/real-s-03`、`real-u-01`、`real-s-04`、`real-u2-01..03`；各新批含manifest/snapshot、launch/isolation、history、public请求/关联、外部final-scores和audit。本机简洁计量副本 `runs/v015-public-summary/summary.json` 不包含请求正文、凭据或隐藏推理。新运行源码树为5daca108…a93349，实际主代码提交50ab68d；后续文档提交不冒充运行源码。

### 7.9 修复后代理证据复核与候选方案（2026-12-20）

以同一运行代码 `50ab68d` 的 S04 和新 U 三次为样本。对 220 条公开代理请求复核，全部反射说明列出旧策略格式，Workflow 格式及 solveStep、runTool、afterSettle 标识均未出现。3 次 U 的 5 次审阅中 4 次带跨题历史最高分推导出的停滞信号，2 次同时到里程碑。首次审阅后首条 TASK 的提示余量与代理余量分别为 S04 8/4、U01 12/8、U02 14/10、U03 15/11，代理仍按全局上限停止。以上为可见性、进展语义和计量发现，未证明造成零采用的单一原因。

[诊断和最小对照方案](../../reports/v015-diagnosis-and-next-experiment.md)给出逐次复核方法。优先单独修复 SR 的跨题停滞及预算投影，再以共同基线测试通用接口说明。若准备阶段缺少真实候选，另立候选复核任务，不混改、追认或合并旧结果。本次仅分析，未启动新实验、未变更运行默认值，四层判断及 B/C、R 资格沿用 §7.8。

### 7.10 按原目标实施 07 修复（2026-12-20）

用户明确否决收窄论文目标，随后授权按 [07](07-v015-repair-plan.md) 实施。§7.9 及旧复盘中的替换为候选复核任务建议撤回。保持从零求解的 SR 任务、既有自主发现与反证修订要求，不改变成功门槛。

共用正确性修复包括独立题 progress_comparable=false、禁止跨题进步/停滞推断、同一 Host streak 供 TASK 与 Workflow 使用，以及代理总准入量的可信预算投影。另补齐通用 Workflow ABI 工具说明，无任务方法或条件模板。前两项属于共同依赖修复，接口说明单独提交；修复前后多因素差异不作为说明的因果收益。

选定 Host 回归47/47通过，最后定向4/4通过，日志 runs/07-evidence-tests.log。预算与审计/实验模块13 passed、2 Linux-only skipped，另有时间线定向1/1通过。真实 Pi+bubblewrap+脚本SSE五题检查1/1通过，产物 /opt/v015/repair-budget-smoke；所有 TASK/ADAPT 请求预算提示与代理准入一致，第四题里程碑返回TASK。以上仅为功能和接线证据，非模型自主采用或净收益。

下一真实诊断 S05 固定原 seed73418、standard 八题、40总请求、1200秒、az/glm-5.3-flash low、输出4096及独立冻结快照。保持原任务、调度、初始空方法及权限。所有运行保留，S05不与旧S04混为单因素对照。无合格S方法不启动正式B/C；独立U及条件R分别验收。当前尚未执行新真实请求，R设施仍在实现与审查。

S05已从提交446f3c4的独立归档 /opt/v015/source-real-03 和 /opt/v015/runtime-real-03 启动，目录 /opt/v015/real-s-05。旧快照不修改。最初两题提交请求6/14，进展回执均不可比且streak=0；TASK实际收到Workflow ABI。当前运行未终态，不做自主采用或净收益判断。

条件R设施新增tools/v015_revision.py，支持真实S/U来源、结构化执行及反射/激活/回读证据、完整依赖包、共同输入和配置、防篡改、授权及停止器。实际TASK与ADAPT日志分别处理。只支持新Session、空文件工作区与组件依赖重建，其他状态边界拒绝，不能称无损原进程续跑；原会话X2不由R补齐。9项定向测试通过；当前无合格真实V1/V2，正式R未执行。

双路径负例已补同名不同版本/哈希、错误参数嵌套、摘要截断判别值；既有策略拒绝与原生验证额度差异继续保留。Host文件3/3通过，runs/07-dual-path-tests.log。真实WSL+bwrap单侧可读权限反例1/1通过。source-real-03实际Pi+公共SR工具双路径脚本检查1/1通过13.57秒，/opt/v015/repair-dualpath-smoke。均为功能证据，正式方法的独立预检仍需绑定其实际工具/输入/权限，不由这些诊断自动替代。资源回归与R/时间线/权限测试17 passed、1 Windows skipped；权限项已在Linux单独执行。

### 7.11 S05终态与题内预算快照补正

**07§2.5 公开证据恢复修复预注册。** 预测：将 Workflow 工具的完整公开参数/结果保留在受保护宿主过程日志，并在既有 read_process_evidence 内提供有哈希的字符续页后，超过300字符的判别值可精确回取；首条极大raw记录不再突破6000字符返回预算。同名重复调用按输入、Workflow调用、op_index区分，同hash跨输入不得借用结果。仅验证功能与接线，不主张真实采用；不读取或修改运行中S/U、旧runtime快照或隐藏推理。若完整值不能还原、页间身份不一致或返回超限，则该修复失败。

S05已结束，8计划、5输入、4提交，累计提交请求6/14/33/38；40 admitted、40 usage、5拒绝，prompt218234、completion10674 tokens。独立审阅见 [S05报告](../../reports/v015-real-s05-review.md)，复核者仅一名独立开发Agent。四题进展不可比且streak0，第四题milestone触发工程审阅；仅有2次剩余准入，发布memory/kernel_no_pandas后预算停止，后续注入请求均被拒绝。未出现可执行方法、分支、采用或V2，S来源不合格，B/C和R均未启动。

纠正§7.10对预算诊断的解释。此前一请求一题脚本没有暴露题内多请求情形。真实TASK在一次调用内复用题首system prompt，S05请求1–6均显示40/0、7–14显示34/6、15–33显示26/14、34–38显示7/33。ADAPT逐请求2/1/0正确。故不能声称全部TASK请求实时刷新。按07允许的题首快照路径，下一补丁明确标注task invocation snapshot、固定范围、采样时点及后续请求会消耗额度，同时多请求脚本验证。该修复不改预算、任务、调度或成功定义。

独立U3原计划已冻结3次，/opt/v015/real-u3-plan.json。发现标注问题时U3-01已4次准入，保持该子会话按原配置完成，不热改；外层顺序启动器暂停，后两次未启动且保留分母。后续改版另建目录，不覆盖原计划。当前不宣称三次普通运行已完成。

U3-01现已自然终态：60 admitted、4 rejected、0在途，4/8提交及4份外部隐藏评分，status=incomplete、error=null，停止时仍余约585秒，先达到请求上限。U3-02/03未启动，保留三次计划分母；旧顺序监督进程和等待监督进程均已结束。三manifest的audit及总计划状态保留在 /opt/v015/real-u3-01..03/audit 与 /opt/v015/real-u3-planned-status.json。独立公开证据复核进行中，不以外部评分完成代替自主方法成立。

公开证据恢复初轮定向回归29/29通过，日志 runs/07-evidence-recovery/tests.log。实际Host→Workflow工具→过程记录→ADAPT既有工具消费测试恢复5000字符padding后的判别值；18000字符参数和结果双份在原8轮ADAPT内未取完，属于资源边界，不增加轮数。纯分页20k及大量转义无损通过，仅证明可恢复数据，不证明真实模型主动取回或认知连续性。独立代码复核随后发现摘要仍使用未过滤值、根事件过滤不全，以及compact未严格绑定run/process代次；上述29项不作为这些新问题的通过证据。冻结05前单独修复并复核，不修改运行中的03/04快照。

过滤与身份窄修完成：args/result完整公开副本、短摘要及准备摘要统一过滤，根/嵌套reasoning块与认证字段负例通过；原始canonical哈希保留并标注hash_scope。compact要求run_id与合法process UUID完整且精确匹配，5种冲突/缺失身份负例保持unknown。最新四文件31/31通过、29.869秒，runs/07-evidence-recovery/sanitized-tests.log；额外4项为同文件重跑，不累加。Python审计/预算/修订/公开过滤22/22通过。U3独立报告见../../reports/v015-real-u3-review.md；两条旧题memory与后继题作用域错位保留，未见Workflow/tool/V2，不主张自主方法或净收益。下一U4仍按原三独立会话协议、空方法初态与60请求/1800秒，绑定05新快照；无合格S不启动B/C，无合格修订不启动R。

05快照已冻结：主代码/远端0baa4f98cbb84ed3c9286a029aea7bbd737971fd；Linux source-real-05本地归档提交c85bdfdf9401d248ddf48ac4988da25c70b95c38，provenance=/opt/v015/final05-provenance.txt；runtime-real-05独立复制04依赖并覆盖已冻结Host与适配器源码，旧目录不动。独立review确认前述两缺陷闭合，定向18/18为复跑不累加；实际安装Pi请求采集2/2通过。05真实Pi+bwrap五题预算及双路径脚本检查2/2通过18.46秒，/opt/v015/final05-preflight-smoke.log。仅接线证据；三U4先全部封存manifest再顺序真实运行，不继承任何S/U方法。

U4三manifest封存后U4-01已实际起跑，监督PID382（WSL）；manifest SHA256依序35237edf8e36a9f66220df3b8d6fafcd2658fab61b7e53e823500aa5b395987b、74f405fea8e309116a32bc6402ecff1df27fac6b7134ca8e72eb34fb8762766d、892c31ac26357055643901bf2022e449458072c9c8dfd1d1c35cd37dcf0b6bb9。总计划/opt/v015/real-u4-plan.json，顺序执行各8题/60请求/1800秒。各终态独立审阅公开证据，不读隐藏推理；尚不形成真实采用结论。

U3作用域独立核查：runner提交→评分→结算→ADAPT→新输入顺序正确，旧候选由Agent自行发布；不自动改写记忆或推断拒用。真实Host定向probe 2/2通过，runs/07-evidence-recovery/pin-scope-probe.log：A已结算后新pin→B输入→A延迟重复回执被submitted proposal身份校验拒绝，pin不变且无outcome；正常B提交/回执能resolve同pin。延迟A消费新pin假设被推翻，不改运行时。outcome缺input/action展示字段仅保留为审计可追溯性限制，不冒充已发生错误。

U4-01自然终态及独立公开审阅：4输入3提交/8计划，60准入4拒绝，59usage(prompt494609/completion21407)，58unique/2ambiguous/4unknown，约522秒剩余时先耗尽请求。三结算均不可比/streak0，未达到第四结算里程碑，无ADAPT、反射发布、工具创作、Workflow或V2。因此新增反馈恢复没有自然审阅机会，不能说模型拒绝或已采用。第三提交违反当前公开幂次范围而无效，保留为任务失败，未有V1不能充当方法反证修订。详情见../../reports/v015-real-u4-review.md；U4-02正在按序运行，03未启动，三分母不变。

U4-02终态：5输入4提交/8计划，累计提交请求4/25/45/53；60准入4拒绝60usage(prompt394135/completion18856)，56unique/4unknown。第四结算milestone后ADAPT余7，四轮7/6/5/4，发布memory/sr_task_kernel_notes；review_finding参数错误，round_budget incomplete，后继第五题3次Python无提交。自然read_process_evidence发生4次，但tail只返回当前usage未续页、input_sequence6混淆第三题input5与settlement6，未完成目标证据恢复；不是恢复成功或认知连续性通过。泛化记忆实际注入，后继numpy行为与其相符但此前已有相同行为，语义因果未知。无Workflow/tool/V2，不满足R；普通U不倒选S解锁B/C。独立报告续写../../reports/v015-real-u4-review.md。U4-03已按序起跑，冻结05不变。

### 7.12 U4-02取证序号呈现修复预测（2026-12-20）

基于已终态U4-02公开报告，预测在现有latest_receipt显式呈现同步输入事件与回执事件序号，并解释input_sequence与尾页usage/next_offset语义后，接口能明确表达正确查询身份；不改变默认过滤、查询结果、预算或调度。功能反例将验证输入5/结算6及非奇偶序号来自同步事实，错误结算序号仍返回空集，无Workflow不产生恢复引用。该检查不预测模型必然选对，不热改冻结05/U03，不启动真实重跑，采用和收益保持未验证。

### 7.13 一小时核心闭环诊断（2026-12-20）

用户要求优先跑通三项创新的核心闭环，暂停消融及旧普通运行重复。U4-03因用户协议变更外部恢复关闭：34 admitted、2提交，最后1在途；缺失usage/评分为未知。旧证据与三次分母保留。

新批明确标为fast_core_loop_v1诊断，不冒充普通U或对照因果证据。保留从零符号回归任务、AZ/glm-5.3-flash、空方法初态；不预置Workflow、方法或V2。主要诊断因素为进化机会窗口：milestoneEveryN=1、strategyEveryN=2、maxRounds=8，最多180请求、8题seed73418。运行最多3000秒且以15:55 Asia/Shanghai为运行截止，16:00前整理当前证据；冻结耗时扣除。证据序号呈现修复作为共同接口修复。预测首次两结算可获得工程/策略审阅且有后继TASK执行窗口；若不能则定位调度断点。是否自主发现、执行、修订仍从公开行为判断，不强制成功。

序号呈现focused功能测试2/2通过（1.335s），runs/07-evidence-recovery/input-identity-focused.log；诊断配置隔离测试2/2通过。普通默认4/8/4保持；这些测试不证明实际采用或收益。

启动前核对原三目标发现SR适配器漏配consultPolicy，默认子研究无工具，仅文字回复，第三项ReAct/CodeAct协同缺少执行入口。复用Frontier既有配置allowTransient=true/maxPerUnit=4/enableReadonlyVerify=true/maxVerifyRounds=4及现有隔离Python，不新增研究机制，不规定研究方法或强制调用。原目标见2026-12-12-session-closed-loop.md:134-136，同session三链联动而非仅Workflow。现有真实子进程consult/python_probe定向功能检查1/1通过，1.413秒；真实自主研究尚未验证。冻结前纳入修复，不改已运行旧快照。

### 7.14 fast-01实际断点与复跑修复（15:26）

首题7请求提交、结算2触发工程审阅；第二请求流缺finish_reason，incomplete/error后正常回TASK。第二题累计26请求提交，结算4触发dual工程/策略；工程自主发布memory/sr_eval_usage@v1并pin下题fit/score计划，后继input5实际注入并调用fit；记忆有不准确的历史归因，采用/收益不能等同曝光。策略pass首请求502 TimeoutError，未发布方法。无Workflow或consult/probe。

真实pin提示要求submit_candidate.decision但SR未提供字段，且receipt未承载说明，属于确定适配合同缺口。修复为optional公开decision→action原话→receipt.hypothesis；数学candidate/hash/评分排除说明。仅恢复已有M1合同，不自动判断执行或成立。针对性评分/身份测试3/3通过。

本地SSE异常chunk+无换行尾段复现79→67字节丢失。修复先read1按字节透传，再独立有界解析usage，不伪造结束标记。7种字节oracle含缺finish负例；proxy相关14/14通过5.77秒，runs/07-evidence-recovery/sse-tail-tests.log。无法据此断言fast真实错误由此导致。下一fast-02为全新会话与快照，保持同任务/模型/诊断调度，15:55截止不延长；旧run保留已发生事实，不复制会话冒充无损分叉。

### 7.15 fast02实际方法记忆及使用归因断点（15:42）

修复后首题decision真实进入receipt.hypothesis；首ADAPT正常显式结束。第二题Agent公开说明原fit实验被直接lstsq替代，原话进入M1，resolved不表示按计划或假设成立。第二结算工程/策略双pass均完成，L2环境记忆v2和L4 sr_pipeline_strategy@v1发布并注入第三题；尚无Workflow/consult/probe。记忆误称SciPy不可用，实际仅pandas导入失败，属未经支持的泛化，开发者不代写修正。

独立复核发现确定运行时归因错误：kernel_runtime.componentAttribution把component_read与成功bound_use统一累加used_explicit，初始化读取sr_evaluate源码导致dossier used1，而实际invocations0。此错误可污染方法发现所依据的使用证据，不应全归因模型混淆。预测局部修正后tool/subagent源码读取不再计成功使用；skill读取及其他既有注入合同保持，成功/失败绑定调用分别验证。冻结09不改，修复后新空会话验证至15:55；无完成闭环则如实报告。

### 7.16 使用归因修复的真实复跑（15:51）

主bd088b1冻结source/runtime10、Linux0c20a73dd9560994478c6cc9d87db42126e52707，fast03首真实ADAPT公开dossier显示sr_evaluate shown0/used0/errors0，组件reads1/invocations0/ok0，确认读取不再误计使用。focused3/3（3.96秒）之外，已有真实请求投影证据；这不等同自主方法成立。Agent随后memory sr_stream_lessons仍写未经执行的sr_evaluate验证，finish又称工具待实际使用，形成同审阅内矛盾。该错误不能归于仍存在used1，也不能由开发者代改成正确结论。后继任务有实际numpy计算，未观察Workflow或隔离研究。

fast02最终41准入（40为较早快照）、2提交，SIGINT实际runner正常进入finally，meta保留KeyboardInterrupt；最后1在途，账单完整性未知。fast01外部恢复46准入，usage未完整落盘，不填0。完整公开独立复核见../../reports/v015-fast-core-loop-review.md。fast03仍运行至15:55，最终数字稍后续写。

### 7.17 一小时诊断终态（15:55前结束）

三批已停止，未开消融或额外普通样本。fast01/02/03请求分别46（最后快照，外部恢复）/41/23，均2提交；总110为已观察准入口径，第一批及失败/取消/在途费用未知。可见usage57条、prompt289810/output18673/cache20352，非完整总消耗；美元未知。总表/opt/v015/fast-diagnostic-public-totals.json，各批audit目录齐全。

fast03终态incomplete，runner等待Pi turn超时；第二策略pass首请求111.1秒后502 TimeoutError。真实归因修复通过（源码read1/invocations0对应dossier used0），两工程审阅显式结束，L2 sr_stream_lessons v1→v2并注入第三题；只有两次后继numpy执行，无第三提交、Workflow、consult或方法反证后修订链。

三项原目标：①自进化kernel已有反馈→记忆发布/修订→激活/注入→后继行为的部分真实链，尚缺修订后充分反馈与正确性；②fast02自主L4策略记忆及后继greedy/lstsq程序执行可见，但没有持久L5 Workflow及F/R/X2方法闭环；③隔离研究能力接线已修，三次真实无consult/python_probe/父采用链，未跑通。不得以L2v2冒充方法V2、记忆发布冒充闭环、脚本子执行冒充真实自主协同。净收益未验证。

仍需最小修复：工程ADAPT compact未呈现recent_experiments完整计划，策略pass才呈现计划/提交者/回执且截断；后续应共用事实投影并明确“提交已执行”不等于计划执行，保持语义判断由Agent承担。已有正确used0时模型仍有事实不一致的记忆，不能靠统计补丁宣称解决。Provider延迟与超时已成为主要墙钟限制，180请求上限远未用完；继续加请求不能解决。保持原三项目标，后续从这些断点继续，不调整成功定义。

### 7.18 M1双pass事实投影窄修预测

修改前预测：复用现有formatExperimentOutcome及最近4条窗口，使工程pass也获得策略pass同一计划/提交者原话/客观回执行；明确resolved仅表示结算，receipt状态指提交而非计划执行，不判断是否遵循计划或假设成立。保留无说明execution unconfirmed、旧字段兼容及截断省略标记，不增加预算、强制行为或新方法。负例覆盖跳过、另做、无说明、重复、到期和超长转义；两pass相同行及原6000/8000字符上限为功能判据。真实模型是否因此减少不实归因及收益尚未验证，不热改已冻结运行。

### 7.19 Workflow只读研究选项转发窄修预测

独立代码审计确认Workflow ABI含readonlyVerify，但Host solveStep/afterSettle两个runAgent handler均未转发给consult第六参数，原生TASK已正确传递。预测仅补该参数后，Workflow显式请求且现有consultPolicy允许时获得已有只读验证工具；权限关闭或选项未开启时仍无python_probe。复用原权限、额度与工具，不扩大研究权限或强制调用。以真实Host+scripted child请求测试两个入口和关闭负例；不修改冻结runtime11，真实自主采用与净收益未验证。

### 7.20 回执到实际提交的共享恢复指针预测

修改前预测：fast04已观察到ADAPT只读到tail最新usage而未翻页、据自述复测而未取实际提交内容的恢复负担。仅在两pass共享dossier新增submission_evidence：以同步receipt.action_id、实际input事件序号严格匹配唯一成功submission工具result.details.action_id，提供现有read_process_evidence精确过滤后offset指针。缺身份、跨input、重复匹配或失败均unknown，不猜、不提供方法答案。保持分页/6000与8000字符预算、权限及调度；测试超长提交沿既有哈希分页恢复。预测仅为事实可达与负担减少，是否自主取回和改进行为待真实验证；不改fast04快照。

### 7.21 M1原计划精确恢复预测

修改前预测：fast04 boundary4两pass已呈现M1，但25字符计划截断丢失旧题特定内容，摘要不足以复核是否按计划。仅给现有最近4条结果添加共享原计划证据引用：同步process experiment_pinned中按完整id唯一匹配，保留边界筛选及既有分页；每项标记计划摘要是否截断，缺失/重复unknown，不用关键词判断执行或成立。不增加全局字符额度或方法指导，不热改fast04。测试同id重复、未来边界排除、长计划哈希分页恢复；仅证明可恢复，实际主动取回及收益未验证。

### 7.22 用户授权完整M1事实呈现

纠正7.21的概括：旧题特定内容在hypothesis，不应断言在test。用户明确授权移除25字符摘要及提交说明存储120字符截断。现在共用formatter普通字段完整呈现hypothesis/test/expected/falsifier/submitter；仅单字段超过1024字符明确标记截断与原文恢复。两pass保留最近4条，额度由8000/6000增至36000/34000字符（最大新增28000字符，约数千token，按实际内容计费）；预算压力不得静默删除核心事实。现有记录已丢失的提交说明后缀不猜补，公开原receipt仍可读取；未来存完整说明并记录receipt序号。极长全文经既有process/public分页。新snapshot单因素验证是否主动核对原计划与实际提交，不改变采用/收益标准。

### 7.23 隔离研究引用与完成归因窄修预测

修改前代码确认两缺陷：同input重复consult的局部probe计数重置使源码引用覆盖；verify子会话error/round_budget仍可能被计named subagent成功使用。仅以每consult随机UUID隔离probe文件，并依实际termination分类：explicit_finish或有非空公开结论的text_exit可成功，其余保留usage/partial probe引用但返回错误且不计成功bound_use。测试同input两次probe源码不覆盖，以及error/round_budget/explicit_finish/text_exit。它们不是fast04零调用原因；不改fast05快照，不强制委派，真实采用与收益未验证。

### 7.24 截至当前的工程交付与fast04–06证据状态

本节只汇总已确认事实，历史预测保留。原三项目标不变：自进化kernel反馈链、L4科学方法到可执行方法的发现/执行/反证修订、ReAct主环与隔离CodeAct研究协同；不得以记忆发布或主环Python代替后三段。独立公开报告为[fast04终态审阅](../../reports/v015-fast04-review.md)、[fast05进行中审阅](../../reports/v015-fast05-review.md)，前序见[fast核心审阅](../../reports/v015-fast-core-loop-review.md)。不读取隐藏推理、session或私有真值，不跨快照拼接闭环。

**工程结果。** `5cd5359`修复Workflow solveStep/afterSettle的readonlyVerify选项漏传；Host两入口、权限开/关focused 2/2通过，未扩大权限。`891af1f`按同input、receipt.action_id与成功submission结果唯一匹配，给两pass共享实际提交恢复指针；缺失/重复/失败不猜。`3e580d9`移除M1字段25字符和提交说明存储120字符隐式截断，TASK/两pass共用普通完整hypothesis/test/expected/falsifier/submitter；保留最近窗口，极长显式截断与精确pin/public分页。预算和新增上下文成本见7.22；先移除可选内容，再对真正超限核心事实明确截断，不静默删事实。3文件36/36检查含Host pin→TASK→receipt→ADAPT scripted接线，后续28/28边界检查含普通长事实+巨大可选内容、控制字符转义膨胀、重复/跨边界及长原文恢复；日志`runs/07-evidence-recovery/m1-full-facts-tests.log`、`m1-full-facts-boundary-tests.log`。

`a214656`修复同input多consult的probe源码覆盖及未完成研究误记成功：每consult UUID隔离引用，explicit_finish或有公开结论的text_exit可成功，其余返回错误并保partial引用；child和process usage均保incomplete。相关7/7通过，最后微调后4/4定向通过，日志`consult-integrity-tests.log`与`consult-integrity-final-tests.log`（同一runs目录）；直接验证error/round_budget/explicit_finish/text_exit，timeout/abort未直接测。这些是功能/接线检查，不是自然协同采用或净收益；不能解释fast04零consult，且不追溯更改旧快照。

**fast04终态。** `/opt/v015/fast-diagnostic-04/runs/S`，`136c981`/source-runtime11，用户工具中断后无存活runner/Pi，外部恢复标interrupted/foreground_lifecycle_interruption，不是Agent自主退出或正常finally。三输入、两提交；最后准入快照42请求、0拒绝、1在途最终未知。公开process可见41条usage、input223393/output13831；cost空缓冲不是零消费，完整父子去重开销与billed USD未知。25次TASK工具（Python22、提交2、sr_evaluate1），consult/probe/Workflow均0。冻结digest及具体行动身份见独立报告。

真实支持：首题提交表达式与decision自述不一致，ADAPT未实际恢复错误payload便复测正确自述式；已有入口但尾页负担与未翻页均保留。自主验证记忆随后真实注入，第二题sr_evaluate与提交payload完全一致、receipt分数一致，构成通用精确payload规则的后继采用及局部finding闭合，不是净收益对照。boundary4两pass确实显示M1字段，但旧25字符投影未呈完整hypothesis等；旧题公式在hypothesis，test本身是通用verbatim验证。通用规则采用不能证明原具体实验假设成立。自主L4残差策略及可证伪条件发布、实际注入input5，后继主TASK进行残差检查/扩basis/改结构搜索；无该题最终提交、反馈或方法版本修订。独立报告记录的搜索代码异常也不能把未有效检验候选当作反证。

**fast05已确认状态（依据进行中报告）。** `/opt/v015/fast-diagnostic-05/runs/S`，主`3e580d9`/source-runtime13，2026-12-20 16:42:15 detached启动，原硬截止17:07，新空session不续fast04。首题真实提交与decision关系一致、validation NMSE0；首ADAPT有submission_evidence，但Agent使用process前页及offset翻页取得实际提交摘要，未直接采用精确raw指针。发布L2记忆并pin；input3实际完整曝光四项pin，无旧25字符截断。后继有观察改变basis选择与拟合程序，公开报告尚未确认提交/第二结算、两pass settled完整事实曝光或完整修订链；无consult。不能由当前进行中材料宣称终态、净收益或第三贡献成立。此snapshot仍含后来才修复的consult引用/完成归因缺陷，若实际触发需限制证据。

**fast06已确认启动。** 主代理确认detached PID752，主`a214656`、source/runtime14，manifest SHA256 `0bfe721f9834f7c00a12860ad1d80be89fff47bc54e764997baad5c52f70bd7e`；新空会话，1189秒且绝对17:07截止。与fast05共享provider，不能用两批作速度对照。这里只记录启动，不预填请求、成本、采用或闭环结果；保持快照不变。

**四层结论。** 功能正确：上述窄修已有定向正负例支持，未测边界明确保留。全链路可达：fast04真实TASK→ADAPT→组件→后继TASK反馈链有支持；新完整M1的TASK呈现于fast05已实证，settled两pass与后继语义效果仍待确认。自主采用：fast04通用精确payload规则有行动匹配证据，L4只有部分发现/执行，不具完整F/R/X2；第三项没有自然consult→研究回执→父行动链。净收益：没有正式可比对照，未验证。总体设计与三贡献验收尚未完成；保留反例、对象迁移不确定性和费用未知，不强制制造Workflow/研究或正结论。


### 7.25 fast05归因反例与共享工具事实修复

fast05 boundary4两pass完整收到M1，策略自然恢复pin及提交原话，仍把自述sr_evaluate执行和receipt零误差当作计划执行。公开TASK记录只有Python与提交，未观察该工具；不排除Python等价验证。窄修settled_tool_calls：两pass按同步input共享观测工具计数、成功/失败/未知与原始分页恢复，不自动判计划执行；缺身份和日志标未知。下一结算替换事实，减少靠自述猜测的负担。预测新快照能区分执行、替代和未知；若仍误判，只承认曝光正确。21/21定向测试通过，主代理复跑0.596秒；真实采用待验证，不热改05/06。


### 7.26 fast05/06终态与fast07继续验证

fast05：64模型准入、三输入三提交，TASK调用分解7/17/22（Python6/16/21，各一提交）；sr_evaluate/consult/Workflow均未观察。完整M1及原pin/actual submit自然恢复成立，但两个审阅仍采信不存在调用证据的sr_evaluate自述。第三题训练比较驱动搜索分支改变、提交receipt零误差及记忆v3持久修订有真实支持；未做原计划validation比较，不以回执补足预提交执行。v3发布后审阅502，未进入input7，X2无机会。17:04:50终态incomplete/error=null；driver核为下一题前收尾窗口break，非完成八题或Agent拒绝。

fast06：50准入、三输入两提交，TASK36次（Python30、sr_evaluate4、提交2），零在途。第二题fit/score/提交参数一致且分数正确；实际15调用而非自述5–6，expected<10未满足，严格falsifier>15未触发。记忆v2发布并后继曝光，不代表错误成本认识得到修订；第三题10次Python未提交。策略曾遇Stream ended without finish_reason；17:04:57终态为本地Pi等待超时，非Agent主动退出。无consult/Workflow。具体独立报告见../../reports/v015-fast05-review.md及../../reports/v015-fast06-review.md。两批费用未知，未读取私有评分推导方法。

fast07：693c395/Linux b8fdaa4c0bdd287016429f583554e3bca84980c2，source/runtime15，manifest SHA256 21d25a931ae0f0744fa1ea65f87ccc1931a05fadab2d42b89c9ae657e0e3be33，独立空会话30分钟至17:27:52。首ADAPT实际曝光settled_tool_calls input1=Python4（3成功1失败）+提交1，但provider502，无审阅行为可判。继续第二结算，保持同任务/模型/调度；不把字段曝光当语义纠正或三贡献完成。共享provider并发非速度对照。旧批提前结束与绝对截止差异继续核查时钟及收尾边界，不热改快照。


### 7.27 fast07真实终态：事实接线通过，完整三贡献仍未完成

66模型准入，八题计划/三题提交/五题未到；TASK逐题5/22/24=51条且call_id去重仍51。两种审阅实际收到同input客观分母；工程承认工具失败，策略实际读到fit/train参数及结果后仍混淆拟合与验证，且skill v2误称numpy不可用。不能继续归因截断，也不能以新增日志自动修正语义。自主skill v1→v2发生于同一boundary，不是跨任务反证修订；phase==SR不匹配EXPLORE，后继仅索引、TASK没有read正文，行为采用归因未知。

第三题真实形成观测→假设比较→搜索调整→训练score→参数细化→独立validation→相同表达式提交，NMSE7.461676150987411e-7，complexity56。decision明确supersedes原pin，未伪称逐字执行v2。完整计划、提交原话、回执及24调用事实进入boundary6，审阅自主读取旧skill/receipt；随后等待Pi prompt RPC超时，无新发布/finish，R未观察、X2无机会。不能把超时叫Agent拒绝，也不将不同批次拼接闭环。无consult/python_probe/Workflow，第三贡献尚未跑通。

功能/接线：共享事实投影已有真实证据；自主方法发现和当题程序执行存在，持久方法后继采用及反证修订链不足；净收益无对照未验证。61条proxy usage共515504tokens（prompt493600含cached199296、output21904），实际美元与其余用量未知。详见../../reports/v015-fast07-review.md。后续优先针对已确认的技能适用条件/可达性与审阅剩余时间开展单因素检查，不继续无限扩大日志或把接口零采用改成强制调用。

### 7.28 fast08：研究交接与发布可达性诊断（运行前登记）

保持最初三个贡献目标，禁止将发布、同边界改版或启动等同于闭环。fast07无研究调用，技能条件phase==SR与实际EXPLORE不符；额外边界探针确认旧研究解释器可写父工作区，成功consult又只返回模型总结，程序引用会丢失。此次修复共用交接契约：独立只读研究解释器及临时scratch；父收到程序、客观回执与input identity；复用领域公开上下文；发布回执显示当前phase/条件匹配、明确尚未执行。父仍决定研究、采用、发布及修订，无方法初始化。增加停止位置、时钟锚点及终态在途快照。

预测：若Agent自主选择研究，程序可读取公开输入、不能更改父文件，实际执行证据自动回到父；若发布条件不匹配，作者可见客观原因而非误认自动注入。反驳条件：证据丢失/权限失守/条件误报，或证据可达后仍无采用；零研究调用只能说明本次未观察采用。联合断点诊断，不主张单因素净收益。

fast08固定seed73418、8题同Session、az glm-5.3-flash low、180父子总请求、55分钟、单批次，原24工具/题和1/2工程策略审阅节奏不变，无受控方法。三贡献分别追踪版本、真实调用、公开反馈、反证修订和新输入复用。用户已取消金额上限；仍记录用量和未知费用。

工程验证：Linux真实nested bubblewrap 5/5；Node codeact 30/30。两条历史断言修正：文案已为active next input，读取tool源码不能算bound use。无真实采用结论。协作开发Agent额度耗尽，主Agent接手，不伪造独立复核。

### 7.29 Workflow研究交接全文保留（修改前预测）

只读审计确认solveStep的runAgent得到完整consult答案，但给下一TASK的agentNotes静默截为350字符，尾部Runtime research evidence因此可能完全丢失。仅移除此处截断；不调整工具摘要、instruction、权限、调度或研究选择。预测长结论和运行证据完整进入当前输入的TASK请求，下一输入退休Workflow后不残留。增加的上下文按实际研究输出计，不声称净收益。fast08尚无consult/Workflow，该缺陷不能解释零调用；运行快照不变，修复只进入后续快照。脚本测试仅证明接线，真实采用仍待验证。
工程结果：Workflow solveStep/afterSettle 定向2/2通过（Node本机），覆盖权限开关、超过600字符结论、完整JSON研究身份回执及退休后下一输入不残留；不代表真实研究采用。

### 7.30 条件记忆装配漏接（修改前预测）
fast08 boundary6发布memory/sr_fit_playbook@v3 when=always，回执condition_matches_now=true；实际input7只有版本/摘要，无MEMORY正文。before_agent_start排除所有when对象，但条件装配只处理skill/prompt。此前v3全文已曝光的判断撤回，第四题决策自述不能补足曝光。最小修复仅允许符合when的memory进入既有baseInjected，保留eligible、probation、P2与policy筛选和原归因；不更改prompt/skill。预测always/匹配phase正文可见，不匹配/退休/P2关闭仍不注入。运行08不热改，新快照验证。
工程结果：条件memory always/匹配phase/不匹配phase/退休定向测试通过；与研究交接合跑3/3通过。退休测试显式使用已有allowRetireAnyKind测试配置，不改变运行权限。未单测policy与probation组合，原filter保持不变。

### 7.31 finding标识符错误恢复
fast08 boundary14连续review_finding使用fnd-unit7-verified失败，id和statement都有值；实际regex仅允许小写字母起头及字母数字下划线，而schema未描述且错误笼统称缺标识/statement。仅补schema格式说明和分离错误，不扩权限或自动改写id。预测Agent可据错误自行修正；脚本测试只证错误准确，09快照不热改。
fast09已冻结2ffdefa/Linux43d1098bfe33136a2e574491e3f2afbb435de03f，manifest beb0ec82429c75d62e0b020a9d445f79be26a8b84a72ef706c15b576382b10d8，独立Session/同seed/180请求/55分钟，截止21:48:52+08，PID2231。与08尾段并发，不作速度对照。

### 7.32 fast09可执行组件发布格式断点（修改前预测）

fast09 boundary2、evolution第16行自主尝试创建检查器：kind=check、name=tool:exact_fit_verified、role=checker。实际kind非法，但回执称invalid tool role；第18–19行选择放弃。现有描述将memory校验引用check:tool:<name>紧接类型说明，未清楚区分引用语法和组件类型。修复边界错误与契约描述，不自动将check改为tool，不修改作者程序或强制重试；沿用有限formatGrace。预测后续格式错误能指出合法kind和role组合，作者有机会自行修复。候选仅比较输入数字，即使成功执行也不是独立验证或完整方法进化。fast09不热更新；后续快照另记。
工程检查：Node定向1/1通过，覆盖非法kind准确错误与format_error、非tool携带role拒绝、合法checker发布成功；发布不等于执行。真实恢复待新快照验证。TASK请求19/19包含consult，ADAPT不提供直接consult；03契约入口为TASK或Workflow，不能直接判为缺陷。

### 7.33 fast08终态与fast10新快照

fast08八题全部提交，TASK Python94、sr_evaluate2、submit8，无consult/Workflow。第八题validation NMSE=0.059620936976700574；boundary16工程审阅完成，evolution第102行发布memory v9、第115行策略发布v10，随后策略未finish。终态incomplete/TimeoutError，operation=adapt_8，154请求准入、26余量、1在途完成未知；monotonic耗时3276.207秒，wall锚点差3037.151秒，时钟口径差239秒须保留，不能按日志墙钟推断提前停止。151条代理usage：prompt1253123、completion49710、total1302833，cached458752；其余使用和美元未知。末题构成方法失败及记忆修订，v9/v10没有后继输入，不能宣称新方法复用。Agent写true structure为自己的假说，未查私有真值，不认可其真实性；仍错误声称前七题全部exact。

fast10冻结主201d414/Linux4c7ad3240d3e87a82c6fe0644cae44b830b84d3f，source/runtime18，manifest SHA256 616c1a7e67e51c228b4cda0b2284a36b212a659d95f39386c491de9d9966dd31。21:11:33+08冻结，绝对截止22:06:33，180请求/55分钟、同seed/八题空方法Session，PID3393。针对发布契约恢复的新快照，未热改09；与09并发不是速度对照。实际已发生Python与模型请求，采用/完整闭环仍待证。

### 7.34 fast10方法正文送达与验证绑定复核

独立只读审阅：task-requests第5–50行显示v1候选正文，probation没有造成不可见；第51–52行input7完整显示v2正文。evolution第29行发布v2，第31–34行provider Stream ended without finish_reason、usage incomplete、审阅incomplete；已提交修改仍进入后继请求。Agent写Check: sr_evaluate是普通文字，不符合check:tool:<name>，没有memory-checks，不能声称已有hook。即使合法引用，sr_evaluate数值结果也不满足verifier verdict契约，不能自动转换。第13/19/30行finding保留第二、三题未调用sr_evaluate的事实，M1事实区分已见真实采用；不据此宣称可执行方法或研究协同闭环。第四题继续中，零调用原因未知。

### 7.35 ADAPT瞬态断流恢复（修改前预测）

fast09 evolution第69/80行（boundary12）分别502 timeout/缺finish_reason，fast10第32行boundary6断流；TASK同类错误由Pi自动重试恢复，runEvolutionSession直调streamSimple则立即incomplete。窄修只重发尚未执行工具的失败请求，每session最多一次额外尝试；保留已有messages/toolResult，不重跑session，不执行错误响应partial工具；同deadline、abort及代理总预算，失败usage仍未知，各尝试独立capture。不对认证/预算/参数/上下文错误或主动取消重试。预测能恢复一次断流后的审阅收尾且不重放已提交操作；连续失败仍incomplete。该函数也服务只读consult，适用同一限制；不以恢复finish等同于自主采用。旧09/10不热改。

### 显式方法对象交接修复
代码事实：consult 接受 tools 切片，但只处理 memories/skills，导致指定工具源码未进入研究上下文。零 consult 轨迹不能归因于此缺陷。
本次复用 tools 参数，传递允许调用的当前工具名称、版本、hash、完整源码；不增加执行权限，不计作成功使用，不自动选择方法。缺失或不可调用对象明确拒绝。
针对性测试 consult carries explicitly：1 pass；验证源码到达、子工具面未扩大、缺失对象不发送请求。
真实研究采用、完整闭环、净收益未验证。未重启整轮实验。
### fast11 real-provider result: NOT CLOSED. Source 74d2bb90a78a66ddb2e796e47883b66a6832cdab; Linux snapshot a39b618c2a158962fd87f0b076dd9e5018ca88a6; artifacts /opt/v015/fast-diagnostic-11. AZ glm-5.3-flash low; 600s protocol window, 60 requests, 4 units maximum. Actual runner elapsed monotonic 515.058s; preparation consumed part of the window. 28 admitted requests, 12 Python calls, 2 submissions, no consult. Validation NMSE 1.1553991800690042e-32 and 1.2040130140918963e-32. Memory sr_env_and_method published and revised; no executable-method revision/reuse chain. Stopped during adapt_2 with exception at deadline, one inflight completion unknown; cost unknown. consult.tools change was not exercised. Pending transport-retry changes excluded from snapshot. Internal runner exit 1 despite outer wrapper exit 0. Evidence: runs/S/history.jsonl, rpc-events.jsonl, harness_pi/evolution.jsonl, terminal-state.json. Two-task short observation cannot establish impossibility or net benefit.
### ADAPT optional research candidate: fast12 hypothesis. fast08–11 repeatedly revised method memories without executable research. Code confirms ADAPT lacks consult although it owns review decisions. Add opt-in allowDuringAdapt, enabled only in V015 adapter, reusing isolated readonly consult and same model/global cap. Pass evolution deadline signal into tools so nested research is cancelled with its parent. This extends the former TASK-only research entry; no claim that missing ADAPT consult caused TASK non-use. Prediction: reviewing agent may investigate its method question and publish an executable revision rather than defer all experiments to TASK. Null result and no-change remain valid. Caller identity is recorded; ADAPT research is not TASK-autonomous delegation. No task-specific method or forced calls added.

### Strategy evidence projection repair (before implementation)
fast11 actual strategy request at boundary4 has neither task_anchor nor trajectory_ledger: V015 supplies goalSummary rather than prompt and no adapter reviewBrief. Latest submission recovery exists, but no direct accumulated outcomes. Repair compact projection with goalSummary fallback and, only absent domain trajectory, a bounded factual recent-receipt view from existing public history. Preserve input/receipt identity, incomparable-task flag, raw score precision, and separately labelled submitter report; no score deltas, inferred success or method prescription. Prediction: both role context and actual prior outcomes reach strategy review without extra recovery turns; autonomous research/revision remains unproven. This addresses the deferred B/C/D research-to-action and continuity questions without implementing their broader backlog. fast12 snapshot remains unchanged.

### fast12终态与fast13环境中断（2026-12-21）
fast12（主0a22178，Linux5943662，manifest f1b16767cb023ee1a88cf09fe433c1bd22b64229eef485c9e391264f4d89483b）真实AZ glm-5.3-flash/low，6单元/100请求/1200秒，task_3 deadline exception，单调耗时1082.57秒，55准入、1在途最终未知。两提交NMSE 0、1.7399890898795635e-09。发布/修订memory与skill，没有consult、可执行方法或Workflow闭环。外层wrapper退出0不代表runner成功（内部1）；费用未知。
fast13（主c1dc077，Linuxaee57ba5，manifest 9eea505b7a33b935930f5dcf25cf1a0a790dbf93970b250cd7ec00e9748d10be）同条件；WSL重启、进程消失，无terminal-state，归类外部环境中断，不伪造正常终态。末次36准入、1在途未知；两提交NMSE 0、1.221777487784032e-07。真实boundary4策略请求已收到task_anchor与两条recent_public_outcomes（含不可跨任务比较标志）；功能投影和真实曝光成立，语义采用/收益未证。无观察到consult、Workflow或可执行方法。模型自述exp@2成立与复杂度目标不符，不能直接接受。两批在时间上重叠，不作延迟对照。证据分别在/opt/v015/fast-diagnostic-12和13/runs/S；原日志保留。

### fast14候选：修复适配器审阅职责缺失（实施前预测）
代码事实：V015仅提供通用reviewPrompt；compact路径在legacy trackGuidance前返回，实际策略请求只说改进或保留组件。两种职责未得到说明。假设：通过现有reviewPrompts为工程复用与方法审阅分别描述对象和可选执行入口，可减少以方法记忆代替可执行策略的混淆。仅修改实验适配器提示，不修改任务、初始化、权限、调度或预算；不预写方法，不要求consult/Workflow/修订必发生。新增约200词常驻审阅上下文，无新增管理轮。实际入口为每次相应ADAPT请求，取代原泛化提示；后续公开调用/版本/回执验证，候选无效可撤回。
可证伪：确认真实请求含职责后，检查是否形成同一方法实例的作者选择、研究回执、版本发布、真实调用、任务反馈与修订后再调用。仍只有记忆/skill则本假设不获支持；不把零调用认定接口故障或强迫调用。仍使用6单元/100请求/1200秒、相同seed和provider；显式诊断调度，不冒称独立普通U或因果收益。

### fast14终态与fast15计量投影假设（实施前）
fast14主51ddd69/Linux b136047af855c8bde60590c216534cfd7573535c，manifest 32324fcbeb68efca72e7e72702df9de30d6eb1119191eb4876b05260aababffd，产物/opt/v015/fast-diagnostic-14。AZ glm-5.3-flash low，6单元/100请求/1200秒；task_4超时，单调1102.407秒，50请求准入、1在途完成未知。前三提交NMSE=0、1.229778735766787e-07、0.0005556412378188842；24次Python、3次既有sr_evaluate，无consult或新可执行方法。方法记忆发生修订但无完整闭环；职责提示假设未获支持。费用未知，不声明收益。
实际审阅以4–6次Python、工具耗时小于250ms为不封装理由；现有dossier仅有工具耗时，缺每任务端到端时间和模型请求数。下一窄修：从input同步前至提交完成测量单调耗时、代理准入请求增量，含准备/子请求/重试，排除之前ADAPT和之后评分/审阅；通过公开receipt供两个审阅轨道读取。未知旧记录不补零，工具时间与总时间分列，不推断节省收益。新事实替代自行猜测成本，无新增决策或管理轮。预测真实请求含计量后能基于完整成本判断复用；仍无研究/执行链则不支持该行为假设。fast15同任务/seed/provider/调度/预算，诊断不是普通U，旧快照不变。

### fast15终态及连接等待修复预测
主5fa1abc/Linux8934bab，manifest 6377d4e0ddec74a3d5e81b3860117b331c39ee5eaf85bbb088b4d6a31e891dbe，/opt/v015/fast-diagnostic-15。AZ glm-5.3-flash low；adapt_2 deadline异常，单调1128.723秒，30请求准入、1在途未知。两提交NMSE1.1553991800690042e-32、8.044384492572247e-05；memory sr_env_notes v1，11次Python、1次既有sr_evaluate，无consult/可执行方法闭环。真实审阅请求已含task_execution：首题520.579秒/10请求；功能与曝光确认，未证明行为收益。Node23/23、Python协议3/3、真实Pi+脚本provider隔离smoke1/1通过。
进一步诊断：forwarded-requests多次transport_open_error/TimeoutError；TCP/TLS无认证探针6次中1次5秒超时，另5次0.65–1.82秒完成。120秒统一socket timeout令建连失败耗尽短实验，而请求额度尚余70。窄修新增可选connect_timeout，仅V015设置10秒，建连后恢复120秒响应timeout；默认其他调用不变，不增加内部重发，不禁用TLS校验，不替换provider。预测连接失败可更快由原有Pi/ADAPT有限恢复处理，留出方法复用观察窗口；如果仍无自主执行/研究则如实不通过。fast16保持任务、seed、模型、提示、100请求/1200秒，只改变连接等待；原批不修改。

### fast16下游使用反证与Python调用契约澄清
实施依据：fast16真实工具sr_load_data v1因ndarray无法JSON序列化失败；工程审阅自行发布v2，第三题call_7e1c2edc06534c3cae3fcf8c成功，但随后call_122e2a504f45413fb9dbf60c又通过genfromtxt重读CSV。成功调用不等于替代工作。现有pythonBindings已把当前工具绑定到Python变量空间，而工具说明仅描述native调用与文件import。窄修仅明确现有value = tool_name({...})调用和返回值保留方式，以及native调用不自动赋Python变量；不新增缓存、权限、工具、方法或强制调用。预测后续Agent可自主选择在Python内组合工具并消费返回值；再次重复加载或不使用均保留，不能声称行为改善。当前fast16不热改，新批次保持其余条件；真实研究协同及完整方法闭环仍待证。现有workspace_tool_bridge检查6通过、2平台跳过，证明绑定与持久状态功能，不证明真实采用。

### fast16终态与fast17冻结
fast16主fc0bb51/Linux e36d01c，manifest 937bdf8d6def07b4b56e3e053fec59c0d91228adf1fd4f0ab369b360e827d156，/opt/v015/fast-diagnostic-16。AZ glm-5.3-flash low，71请求、0在途，单调1097.282秒，closeout_reserve_before_input正常收尾，3提交NMSE 1.1553991800690042e-32、1.3440591737676336e-07、1.2357159018050843e-11。Python33、sr_load_data2（v1失败/v2成功）、sr_evaluate1；无consult/Workflow。第三题实际扩展搜索并进行非线性拟合，与v3方法记忆方向一致，但不证明因果收益或可执行方法闭环。v4记忆修订没有后继输入。v2载入成功后仍重读CSV，明确不算完成替代。四层：局部功能通过；完整三贡献链未验证；局部自主修订有证，完整自主采用未通过；净收益未验证。美元未知。
fast17冻结主695a49c/Linux abe74a69df0e02c55dee02a057a64bf89cdafa67，manifest 1962732c80ce294c16effc770a85d81aebea0ec128453d639cf7022b53faebd4。source/runtime25，01:25:11+08冻结，01:45:11截止，6单元/100请求/1200秒，同seed/provider/诊断调度，仅明确既有Python绑定调用方式。单独Session，不拼接fast16工具版本，不声明普通U。

### fast17运行中发现：未启用导出却承诺源码镜像
call_087ceca9b15c42a798d6e2ca按提示读取.harness_tools/sr_fit_basis.py，得到FileNotFoundError。V015未设置exportToolsDir，syncExportTools直接返回，但Python/reflection说明、执行面与组件模式仍无条件宣称镜像存在。修复假设：按实际配置描述文件导出；无镜像时明确read_component取源码、Python内直接调用绑定函数。只修接口事实，不扩大文件权限或新增镜像，不替Agent修sin未定义等作者程序错误。预测相同配置的请求不再承诺不存在的文件；真实恢复/方法研究仍待新快照。fast17保持不变。

### fast17终态与fast18源码入口修复验证
fast17主695a49c/Linux abe74a69，manifest 1962732c80ce294c16effc770a85d81aebea0ec128453d639cf7022b53faebd4，产物/opt/v015/fast-diagnostic-17。68模型准入、0在途，单调1164.379秒，adapt_3截止异常，内部退出1。三提交validation NMSE为0、0、5.37379937864122e-19；Python35，sr_fit_basis两次，未观察consult/Workflow。Agent自主发布v1，NameError后修订v2，后继原生调用超时；无该工具成功执行。第三题提交明确承认计划反证，工程审阅开始实测载入时间和子集枚举，但未完成发布/收尾。尚不能把枚举复杂度假说当作独立验证结论，也不能将当题手工拟合当作持久方法闭环。四层：已修接口功能有局部证据；完整链未通过；完整自主采用未通过；净收益未验证。美元未知。
源码导出说明修复915f1cb的kernel_host_pi_codeact检查34/34通过，真实效果待验证。fast18冻结主915f1cbbfbf0bc7aca31f4a68e83c4eb75e0bcb6/Linux13eb8a1d5087541fca49bf11b094a8511e578ffc，source/runtime26，manifest b86747c208432b6205bce76fadd6714cd02ab60d17ee4c83dd8927b2780efe7e，01:43:57+08至02:03:57。保持任务/seed/provider/调度/6单元100请求1200秒，单改源码入口描述；空会话，不初始化旧工具，不拼接证据，明确诊断而非普通U。

### fast18终态及后继机会窗口诊断
fast18主915f1cb/Linux13eb8a1，manifest b86747c208432b6205bce76fadd6714cd02ab60d17ee4c83dd8927b2780efe7e。72准入、0在途，单调1127.186秒，task_3等待超时（45秒收尾保留），内部退出1。两提交NMSE0、4.525039443156513e-14；Python40、read_component1、sr_fit2，无consult/Workflow。sr_fit v1/v2/v3均在boundary4发布，不能称为执行反证后的跨边界修订。input5实际read_component读到v3；process-evidence第166/169行两次成功调用同v3（call_884571cbcafa46d8adf3856a、call_ea387d6e95f348abafd63313），训练NMSE0.04284328265185039和0.010964235004284333。随后继续临时Python搜索，第三题未提交，方法反馈未进入后继ADAPT。当前L1有证，完整方法修订、研究协同和净收益未通过。源码访问改用read_component是观察到的行为，单次不能归因于描述修复。美元未知。
fast19预测：沿用fast18同源码/任务/seed/模型/调度，仅扩展预注册资源窗口至2400秒/200父子请求、6单元，使第三题之后有修订和再次执行机会。用户已明确允许调高请求阈值且取消金额上限。额外资源是本批诊断变量，不能与旧批作等预算收益比较；不强制提交/研究/修订，不继承旧方法。如果仍未形成闭环，则窗口不足不是充分解释，保留零研究及临时搜索替代证据。不得将扩大窗口当作工程或自主性成功。
fast19冻结manifest 609467f13d4a58b97026ebb78f3f32064282730132395951875f37006767b7fa，02:04:34+08至02:44:34，主915f1cb/Linux13eb8a1，同source/runtime26，独立空Session。

### fast19运行中：条件阶段语义修复预测
fast19再次发布skill/sr_search_method when=phase==TASK，实际世界状态为EXPLORE，正文不通过条件装配；v1曾被主动read_component恢复，不能称完全不可达。现有说明只写phase==<NAME>，未区分任务策略phase与TASK/ADAPT执行模式。仅澄清此通用接口语义，默认EXPLORE、实际值见WorldState，TASK/ADAPT并非自动phase切换；不自动改条件、不强制always或读取、不改权限。预测新作者能避免将执行模式误作策略条件；即使正确曝光仍不调用，保留零采用。常驻新增约40英文词，无新增决策/调用；原fast19快照保持不变。此修复仅解决条件解释，不能解释零研究或替代可执行方法闭环。

### fast19终态与审阅取证成本
fast19六题全部提交，all_units_submitted正常结束，单调2322.080秒，150准入/0在途；五个有效提交（NMSE 0、8.04438448795621e-5、0、0、0），第五题因幂指数超出公开[-4,4]契约无效。TASK Python83、sr_evaluate5、read_component1、submit6；无consult、Workflow或自建工具调用。最后boundary12才发布sr_fit_library v1/v2及skill v3，两版均先于实际执行，不是反证修订；无后继题。skill v1实际读过，v2跨题方法扩充有证，仍不是可执行方法完整闭环。审阅称第三/四题无错误、第五题仅5次Python、全部近精确等说法与实际记录不符，保留反例。费用未知。扩大窗口使后继审阅可达，但不足以产生三贡献闭环，不能继续只靠加预算解释。
phase说明修复189cb8e已通过现有条件装配/控制更新2项检查，真实采用未验证。
新窄假设：boundary10连续读process offset0..5后round_budget耗尽，未修订第五题反例；现有分页将超过1200字符但仍可完整放入6000字符响应的记录也转成单条fragment，导致不必要的翻页。将能完整放入现有5900字符页的记录直接打包，仅真正放不下的单条记录保留原哈希字符分页；保持6000总上限、原offset、显式恢复游标。预测减少同一证据的机械请求，释放已有审阅轮次；不增加常驻上下文、工具、语义判断或强制研究。若取证成本下降但仍无方法执行/研究，则不声称闭环改善。

fast20冻结主65687ca/Linux da2fb42ea4f288df62c41bc32d411cda73f2e943，manifest 341165c83394f19a66b224a96b8928034e3547610960dff85328c8326c16bc53，02:43:57+08至03:23:57。保持6单元/200请求/2400秒/seed73418/AZ glm-5.3-flash low及既有调度，空Session；联合接口修复诊断（phase说明与分页），不主张单因素收益。分页及Workflow证据定向11/11通过。完整三贡献仍待实际验证。

### fast20运行中：Python内绑定调用在审阅汇总中遗漏
公开call_b003c3024bbe4738833bd5c9实际调用sr_load v1并报ndarray JSON serialization；boundary4工程审阅修订v2，但策略review_finding sr_selfreport_sr_load_claim_unverified根据外层工具计数错误断言零调用。原因：settled_tool_calls只汇总外层python，不投影其结构化invocations。窄修复把已有运行时invocations单独列为nested_bound_calls，保留父调用、源hash、成功/失败及错误，不增加外层调用计数、不重复计算组件使用，不从代码文本猜调用。两轨共用；已有历史记录也可恢复。预测下一快照审阅可直接看到真实失败，仍需核实实际修订与再次执行。fast20不热改，不把修复投影视为自主闭环。


### fast20 terminal and fast21 registration
fast20: source 65687ca/Linux da2fb42; 150 admitted requests, one inflight completion unknown; elapsed monotonic 2285.057s, task_6 timeout, internal exit 1. Five submissions; unit2 invalid; other validation NMSE 1.1553991800690042e-32, 0.03734421754503103, 0, 1.0831809294612906. Python89, native sr_load3, sr_evaluate2 (one budget-blocked), no consult/Workflow. sr_load v1 failed at call_b003c3024bbe4738833bd5c9, revised v2 at boundary4, successfully consumed inside Python call_c4438f40952b4645971029fc on unit4. Validation call_83389e6192654431b2b44bea matched the submitted expression. Unit5 skipped validation again: counterevidence to reliable adoption. Local loader repair and text-method revision do not establish three-contribution closure or net benefit. Dollar cost unknown. Artifacts /opt/v015/fast-diagnostic-20.
fast21: single change nested invocation projection a6ff7b5 (24/24 functional tests); Linux494d066ecaabf7ec12d651a235c35e2bcaef9066 source/runtime28; manifest ebeb5e387169b89d177cee06b42ed1bbfe15c5a82f630cc10e892c2352fe7f0f; frozen 2026-12-21 03:20:49+08, deadline04:00:49. Same six units/200 requests/2400s/seed73418/AZ glm-5.3-flash low/schedule, empty Session. Diagnostic, not ordinary U. Prediction: reviews receive real nested call failures/successes; research and Workflow adoption remain separate unverified outcomes.

### fast21运行中：同边界实验提案交接缺口
boundary4工程提出sr_pipeline v2 unchanged测试，策略随后提出“unchanged”同时修改升级条件的不同测试；boundary8工程提出未知arity检验，策略改写成残差族覆盖测试。代码确认pass1_handoff只传note和changed_components，不传finish_evolution.next_experiment；最终又优先采用策略提案。原提案可经历史恢复，不能称完全丢失，也不能证明此缺口导致零consult/Workflow。
窄修仅把既有提案原文作为proposed_next_experiment传给紧接策略审阅；保持提案未执行状态、最终选择权、发布/调度/预算不变。不新增模型决定或强制研究；无提案不增加字段。对应双轨调度测试1/1通过，验证传递hypothesis/test/expected/falsifier/ttl。预测新快照中策略能看到同边界实验条件并自主保留或修改；若仍只有文本方法，完整闭环继续不通过。fast21快照不热改。研究协同与连续性对应延后B/C/D，仍开放。
常规补充：fast21 all_units_submitted；120准入/0在途，elapsed_monotonic=1982.180646秒，6个有效提交NMSE均0。Python63、submit6，无consult、Workflow或自建工具调用。文本方法sr_pipeline v1至v6，未形成三贡献闭环，净收益未验证。产物/opt/v015/fast-diagnostic-21；美元未知。b8366ab完整kernel_host_pi_codeact回归34/34通过。fast22主b8366ab/Linux b1131ab12f0305c2ee337a4bd5c6f1df2def3cfa；manifest fc972e8541105900ee842a9d861a9da330690c9b9726c0da89d4897267643732。03:54:13+08冻结，04:34:13截止，6单元/200请求/2400秒，同模型、seed和调度，独立空Session。仅验证实验提案交接，不预言该字段足以解决研究和执行采用。诊断而非普通U。

### 2026-12-21 consult 客观决策状态补齐（实施前）

实际缺口：host_pi 的普通 consult 只传 question，验证型 consult 仅另带 adapter 路径上下文；近期公开评价回执与全局剩余预算没有默认进入研究请求。fast21/fast22 尚无 consult，故不能把此缺口断言为零研究的原因。复用现有 publicReceipts 与 publicBudget，在调用时提供最近四条评价字段（身份、有效性、分数、指标、执行成本），明确省略提交者 hypothesis/decision/summary 与未选择组件，不增加研究调用、工具权限或常驻审阅。父提供的 question 仍单列为问题，不当作客观事实。

窄命题：普通与只读 consult 都能收到同一时点的客观材料，无需父复制回执；代价仅为被选择调用时的附加输入。功能验收覆盖两路径、窗口、主观材料排除、预算未知与实际序号。真实新批仅改变该状态传递及对应接口说明；无调用则记未触及，不能据此声称研究采用或三项闭环。fast22 继续按原冻结协议结束。谱系/组合视图在当前独立题 SR 夹具中的缺口仍开放，不能用技能版本数替代空间探索。
功能验证：kernel_host_pi_codeact.test.ts 36/36 通过（23.46 秒）；新增检查普通及只读 child 实际请求中的最近四条窗口、序号、预算与父主观文本排除。真实采用尚未验证。

### fast22终态与同题候选连续性修复（实施前）

fast22 正常 all_units_submitted，144准入/0在途，单调2231.683秒。六提交有效，validation NMSE依次0、1.506358250328884e-7、3.1027050558620535e-10、0、0、0；TASK Python79、原生sr_evaluate2、提交6，另有Python内绑定调用。skill sr_poly_recovery v1至v5、memory修订，但无consult、自建可执行工具或Workflow。同边界实验提案确实进入策略请求；unit5执行fit比较、unit6成功score通过Python绑定完成，不能按外层工具计数漏算。boundary8声称此前gate compliance 3/4与实际证据不符。功能与提案曝光有证，三贡献完整链未通过，自主研究未观察，净收益未验证，美元未知。原始材料 /opt/v015/fast-diagnostic-22/runs/S。

结构性缺口：每题一次提交即换题，当前SR没有同题候选谱系/组合视图。故多次补投影后仍没有为原第二贡献提供充分的实验承载条件，不能将临时Python枚举或skill版本数改称组合搜索。新增可选 rounds_per_instance（默认1，正式既有实验保持原义）：同一公开问题允许多个已结算候选，保存候选/评分/成本和Agent显式声明的parent_id；不同题隔离，父代声明不等于已验证语义继承。Agent自行决定保留、改进或开新分支，runtime不生成候选、方法、解族或强制研究。

使用现有task输入、adapter objectiveContext/reviewBrief传递同题候选表及误差/复杂度非支配候选；完整公开记录在只读任务资产区，替代手工追溯与跨题误比较。保留所有劣候选，不按低于best撤销方法；预算仍全局约束。该变化扩展夹具，不改变三贡献成功标准，也不宣称原独立题协议已通过。延后B/C/D研究协同与连续性仍开放。

预测：同一Session内，后继准备及研究能取得同题多候选实际结果，Agent可基于这些证据自主修订方法及分配尝试。否定条件：只有候选改式/文本修订而无Agent-authored诊断+Workflow或独立研究，则完整闭环仍失败。新增数据与候选保存无新增模型管理轮；每题多次尝试占用原请求与时间预算。fast23拟为探索性诊断：原seed/provider/low/调度，前两题各三次尝试，六结算、200请求、2400秒、空方法Session；联合采用已完成consult客观状态补齐，不作单因素收益或普通U声明。运行前冻结新源码及配置，旧快照不改。

### fast23运行中：源码签名与有效绑定契约不一致的诊断

fast23冻结主44781ea/Linux b0d96e56e597870a952f139b8148390b6b2562ac，manifest adb3ecbfb984871fc67d25d204157af9804594f537e809a86d15692daf93b6c0，source/runtime31，04:42:22+08至05:22:22，2题各3轮/200请求/2400秒，AZ glm-5.3-flash low。探索性诊断，不是普通U。首题tool/sr_pipeline v1真实发布后，call_51eb6396c7f643daaf790156在Python以单个路径字符串成功调用，hash b412aaaf61e54e5555088071d3fdac37710e62372acbc173443510176cc47e40。后续dict、kwargs和无参尝试失败；boundary6的memory错误声称无参调用正确，并把当前输入的失败错误外推为早期实验从未成功。保留该成功回执反证，不接受审阅自述替代事实。当前未见consult/Workflow，不能称完整闭环。

窄修预测：read_component及发布回执按需返回实际绑定契约：源码始终接收一个位置参数；native为{args:object}，Python为name(payload)，Workflow为ctx.runTool(name,object)；不自动展开dict、不支持包装器kwargs/省略参数，源码作者负责适配。保留现有ABI及历史标量Python调用，不强制发布/研究，不替Agent修工具。现有native说明已描述dict；新增信息专门在读源码及发布边界消除源码默认值造成的误解。无新增管理轮，非tool组件返回不变。预测后继实测能识别接口不匹配并自主修订或放弃；若仍反复误用或只有文本修订，行为假设不通过。原fast23不热改。
绑定契约修复功能回归：node --experimental-transform-types --test --test-concurrency=1 tests/kernel_host_pi_codeact.test.ts，36/36通过（35.94秒）。覆盖tool读取的单参数/不展开说明及memory读取不附加该字段。真实行为效果未验证。

### fast23终态与fast24
fast23正常all_units_submitted，126准入/0在途，单调1971.892秒。六次有效提交NMSE依次0.003468530523030864、0.37284923640546164、0、1、1.358251044343889e-7、3.309342137325418。工具sr_pipeline v1真实成功后，v2出现矩阵维度错误（call_d44d99fba66047209d397686），v3在call_46e3c62431ef4adcb09238d0成功，source hash b9e276ca62ba877acaa2063452f3b9ed4f0ddfaef843eed9bd66a8b68db46967。最后提交call_616de12e940844709777f932把sin(x0)与x1²的系数互换，实际评分3.309；不能用工具内部0.000196替代提交评分。末次工程审阅误称正确提交，策略审阅后来实测纠正并发布v5直接输出expression，但无后继执行。v4修dict包装同样无后继验证。无consult/Workflow，未声明parent_id；固定轮次不是自主分支预算分配。四层：局部功能通过；工具修订执行局部链有证，三贡献全链未通过；完整自主采用未通过；净收益未验证。美元未知。产物/opt/v015/fast-diagnostic-23及audit。
fast24计划仅采用6d0fec7绑定契约说明修复，source/runtime32 Linux ad18b8d2d2b90a4cd81aca6616fb0ae9af7da469，其余保持fast23协议，空Session，不注入sr_pipeline或v5，不拼接旧轨迹。独立探索性诊断，继续保留零研究与错误提交反证。
fast24冻结manifest 6496072dd0cdf366383d49b661c8b844debb92615f9e94737da173c674263102，05:13:38+08至05:53:38；review截止05:58:38。真实运行已启动，尚未验收。

### fast24运行中：候选状态没有随TASK请求直接交付
真实task-requests首个input3有portfolio路径及round2/3，但没有candidate_portfolio，也未携带前轮1.274系数；TASK重复搜索同一道已NMSE0的题。代码sync(input)保存了portfolio，审阅/consult可取得，但runner发送的prompt只含task.json，不能将状态落盘称为TASK已看到。局部修复：同题模式将现成portfolio一并放入当前TASK消息，默认单轮不变，不新增计算/模型轮/强制选父代。预测实际provider请求包含当前题候选及指标，换题清空；重复求解仍可能是模型选择，不能保证研究或Workflow采用。原fast24不热改。现有scripted smoke曾从测试进程直接读取portfolio文件，未检查provider收到内容；改为从实际消息取候选并校验文件一致，防止继续以磁盘存在代替曝光。
候选实际交付检查：Linux source33/runtime33，test_same_instance_rounds_real_pi通过（4.99秒），实际Pi+脚本provider从messages读取候选，核对跨题隔离和parent_id回写。仅证明曝光/接线，不证明真实选择或收益。
fast24开发者主动诊断停止：确认TASK候选交付缺口后，在第三结算后SIGINT收尾，未等预算耗尽，属协议偏离并保留全部证据。task4已开始但无提交，49准入/1在途完成未知，单调556.965秒，三次同题提交NMSE0。审阅误称独立实例泛化，不能采信。无consult/Workflow/自建可执行方法。fast25只改变TASK候选交付，source33/runtime33，主9bbe8c1/Linux eb52a4fbb20e1b5f547e9397038d474b958b35c4；其余同fast24，空Session，仍为诊断。
fast25冻结manifest 7aa30222bcc0c00503a702431abcc90f4d220f9286f97699baac1a6ec80ff489，05:23:31+08至06:03:31，review截止06:08:31；真实运行启动。

### fast25实测与共用候选身份投影（实施前）
真实input3已含candidate_portfolio、action-1及先前表达式；TASK提交action-2明确parent_id=action-1。boundary4策略实测sr_screen v1单参接口失败，自行发布v2并在python_inspect成功；后继input5含工具schema、记忆v3和实验提案，TASK仍重载数据并再次尝试pandas。故曝光成立但采用未成立，不再把该绕行归咎于未送达。
另一确定投影缺口：fast25 adapt-requests中工程boundary2/4均无candidate_portfolio，策略有；工程将下一轮称为new instance，无法直接辨认同题复测。将现有brief.candidate_portfolio移至shared，保持数据内容、权限、预算与决策权不变；无portfolio的域不新增内容。预测两个审阅均收到同题身份、候选与实际评分，减少把重复题当独立泛化的错误；不预言此修复能强迫研究或Workflow。增加的输入仅现有portfolio一份，无新管理轮；fast25快照保持不变。
共用候选投影功能检查：kernel_workflow_feedback_budget.test.ts 25/25通过（0.83秒），两轨保留身份与精确分数，无portfolio时字段缺省。真实新快照效果尚未验证。

### fast25终态与fast26协议
fast25 all_units_submitted，69准入/0在途，单调978.430秒；6次有效提交NMSE为0、0、0、1.233369151273901e-7、1.2099951167531862e-5、1.2333692920937203e-7。sr_screen v2在TASK call_c110f8f21d5d4c0daa149634及第6单元成功复用，输出进入sr_evaluate拟合与提交。支持工具修复→后继执行→反馈的局部链和L1，不支持三项完整闭环；无consult及可执行Workflow。action-5真实退化，工程称score约-1.2e-7与回执不符；末次策略纠正残差/重复候选问题但memory v7没有后继执行。不同表达式的系数混用、同题重复、已曝光记忆间歇不采用均保留。四层：局部功能通过；完整链未通过；完整自主采用未通过；净收益未验证。美元未知。产物/opt/v015/fast-diagnostic-25及audit。
fast26仅改变共用候选投影bf8e895，Linux cd923c581f8d3f92243e8540b47066e83b11e4c7，source/runtime34；同2题×3轮、200请求、2400秒、seed73418、AZ glm-5.3-flash low、诊断调度、空方法Session。检查工程与策略实际请求都含同题候选；不得拼接fast25工具/记忆。无研究/Workflow仍判未闭环，不强制调用。
fast26冻结manifest 059c6ae50ecc7b015a5a692055727a16c43a1b8d592449e93cfaf9c675fb703b，05:40:07+08至06:20:07，review截止06:25:07。

### fast26终态与工程回执自述隔离
fast26正常all_units_submitted，65准入/0在途，单调935.380秒。六提交有效，前三NMSE0，后三1.1571354582153676e-32。TASK Python19、sr_evaluate1、提交6；无consult或可执行Workflow。sr_fit首次发布因三位置参数不符合绑定契约被拒，随后provider 502终止该工程pass；没有成功的自建工具执行。共享portfolio真实进入两轨审阅，后续同题保留正确，不能把重复提交作为方法探索。完整三贡献闭环未通过，净收益未验证，美元未知。产物/opt/v015/fast-diagnostic-26/runs/S及audit。
反证：unit4实际347.2822秒/19请求，提交自述one probe/2 requests；boundary8工程据此称方法成本达标。真实请求已含客观计量，故不是事实未送达。最终策略识别重复实例不构成新实例验证并保留finding，但仍把unit4当作一次验证；无后继输入。
局部修复：工程latest_receipt原将decision/hypothesis与评价字段并排且未标自述；现移动至submitter_report，明确未核实执行或计量，紧邻既有task_execution。保留原话、不做语义自动裁决、无新决策或工具，其他轨道不变。预测是减少自述代替计量，不能预言该投影足以带来研究/Workflow。26/26针对性测试通过；真实行为效果待验证。fast27采用新快照，保持fast26任务、模型、low、seed、2题×3轮、200请求/2400秒和空方法Session，不拼接旧轨迹；仍是探索性诊断。

### fast27终态及长度中断恢复
fast27主d4171b4/Linux7ed2188，manifest47d00f9455720b34030a2f95d0486d45082ef2909f70cada59690ee1b68ba70b，source/runtime35。task4 no_submission，44请求/0在途，单调714.469秒，前三提交NMSE0。最后公开assistant stopReason=length，没有提交；剩156请求及1664秒。前三轮审阅正确读取8/2/3实际请求，但同题重复不能证明成本收益。无consult/自建可执行Workflow，完整闭环未通过。
确认runner把长度截断与正常无提交都立即终止，缺少Frontier已有的有限续接。新增仅针对length的最多两次同Session续接，成功提交、正常stop、额度耗尽及收尾时间不足不续接；不降低thinking，不指定研究或方法。续接请求、时间均计入原单元与全局预算，记录recovery.jsonl。预测长度截断后可继续现有任务；闭环采用仍独立验收。5/5边界测试通过。fast28保持原任务、模型及协议，只改变恢复行为，新快照不覆写fast27。

### fast28终态与发布时间误归因
fast28主2d5741e/Linux7c5a7e6，manifest027aa57ca1202d38940fbbac5d2902aa5f499875f33a77fe58512b5b69a55f0c，source/runtime36，AZ glm-5.3-flash low。all_units_submitted，75准入/0在途，单调1114.271秒。六提交NMSE依次0.0001994803478055024、1.3395153960853672e-14、同值、0、0、0。TASK每单元秒数/请求为195.343/16、144.019/10、12.381/1、67.059/5、22.348/2、53.703/4；全局包含审阅75请求，美元未知。无recovery.jsonl，长度恢复真实分支本批未触发。首次工程pass遇502，后续审阅完成。24次Python、6提交，无consult或Workflow；对既有sr_evaluate的停用性重定义不是自主可执行方法闭环。
反证核查：最终策略称sr_solved_fastpath active但shown=0疑似未注入；process-evidence和evolution显示其首次创建在boundary12、最后TASK input11之后，未有后继输入。故该指控不能作为注入故障证据。组件registry已有publication_sequence来源但投影丢弃，现补回这一客观字段，不增加语义裁决或新审批。预测审阅可区分刚发布无机会与已发布未曝光；是否正确理解仍需真实验证。测试覆盖已知发布与历史未知，不将缺失值填0。
三贡献完整链未通过，完整自主采用未通过，净收益未验证。局部任务反馈和文字修订存在，不能替代研究—可执行发布—执行—反馈—修订后再执行。原日志保留/opt/v015/fast-diagnostic-28/runs/S及audit。

### fast29预注册：增加同一Session内的方法迁移机会
27/27发布时间投影检查通过。fast26–28仅两题各三轮，多轮已经达到数值精确解；合理保留最优解不能要求研究/Workflow，最后发布又缺后继机会。下一诊断保留相同任务定义、评分器、seed、模型、low、200请求/2400秒、审阅频率及空初始化，将独立实例数由2增加至4，各3轮。这是机会分布实验，合并上述纯事实投影修复，不能据此分离两者的因果效果。目标仍是同Session三贡献完整闭环，不指定方法、研究调用或组件创建。预算/时间先到正常停止；若仍只内联求解和文字记忆，明确机会调整不充分，不继续把零采用当接线错误。保留每轮分母、精确解合理不改、研究未发生及新版本无后继机会。不同批次不得拼接成成功。

### fast29终态与候选选择执行缺口（2026-12-21）
fast29主a14e9bd/Linux cdd5378ca067c50fd6e8dc875256d8456067f62c，manifest d2af6db88a20600666ed6042f5e4c6169846343fb7ddcf673833081dcaecb6d6，source/runtime37，AZ glm-5.3-flash low。all_units_submitted，155准入/0在途，单调2312.170秒；12提交均有效，四题各三轮，NMSE分别为1.1553991800690042e-32、1.594300965722946e-8、1.1827076111449773e-7、0，各题重复值。美元费用未知。产物/opt/v015/fast-diagnostic-29/runs/S及audit。
真实采用：boundary14发布greedy_select v1（hash a4d3fd15917e2afd14fb31e4f30ed6201164dc3f606afbcdf52a56b64bab19f1），input19的Python call_d643a337a5a246c1a2fb73c6读取本题512行训练数据，嵌套调用记录匹配hash，输出选择的两项随后进入fit/score及提交，验证NMSE0。两次外层调用则一次缺y失败，一次仅玩具探针。unit10实际12请求/163.482秒，提交自述零错误/~7请求错误；final策略查证后修订experiment_verdict_audit v2，但无后继新题验证。无consult、无可执行Workflow。局部工具采用有证；完整链与完整自主采用未通过；净收益未验证。
主要结构限制：快速任务有portfolio和parent_id，但runner完全不消费已有parentSelection controls，因此缺少原Frontier策略选候选到后继输入的路径。未观察到Agent尝试该控制，不能把零研究归因于此，也不预测修复必闭环。
窄修：仅候选多轮模式复用controls及adapt-ack，按root/best/diverse/latest/keep_draft/当前candidate_id提供下一轮starting material，写current.json和实际TASK消息。保留劣势分支，不强制提交，parent_id仍由Agent声明；换题不带旧候选，未知引用明确unresolved。best按误差/复杂度，diverse按Pareto最小复杂度，keep_draft仅指已提交末候选。无新增模型轮、方法初始化或强制研究。增加选择事实及所选正文，替代TASK自行查选资料；receipt/portfolio反馈到既有审阅；退役恢复root。
6/6功能测试通过；真实Pi+脚本provider将检查ADAPT发布latest到下一请求及跨题隔离。fast30拟单因素采用该修复，其他同fast29四题×三轮/200请求/2400秒/seed73418/low/空Session，仍是探索性诊断。无策略选择/研究/Workflow则假设不获支持。B/C/D质量待办保持开放。

fast30冻结：主89bb7a8/Linux ae6c1c838af69fc3d07f898120bd84cae11bcd7f，manifest 46ab0b1acd61a971b2f48c51260f5a802dcf7e89b83987d22ea611ebab139a68，07:23:14+08至08:03:14，review截止08:08:14。source/runtime38，真实Pi+脚本provider的候选选择/跨题隔离检查1/1通过（4.85秒）；仅接线证据。真实运行已启动，采用与闭环待验。

### fast30运行中：既有审阅事实在默认投影丢失

实际adapt-requests首轮dossier从boundary2到20均没有decision_facts；host已计算reviews_completed等统计及repeated_state_churn，却只传入legacy路径。当前sr_method_sweep已从v1修订到v7，无consult/Workflow，不能把文字修订数当作执行进展，也不能断言遗漏导致零采用。
局部修复将同一decisionFacts传入默认双轨共享投影，不新增提醒、门禁、组件、语义裁决或模型轮次。预测仅是两轨真实请求可见已有客观统计；若仍只修改文字，则不支持其足以改变采用行为。fast30快照保持不变。功能检查首次64项63通过，唯一失败为旧测试仍从latest_receipt.hypothesis读取，未随此前M1迁移到submitter_report；修正旧断言后定向3/3通过，新共享投影测试通过。该修复尚无真实provider验收，不据此升级默认或宣称完整闭环。

### fast30终态与fast31验证边界
fast30正常all_units_submitted，107准入/0在途，单调1600.074秒，12有效提交。四题各三轮NMSE依次为0、1.23336914076361e-7、2.858298812405769e-21、0。TASK计36请求，余71请求包括审阅及其他非TASK开销；费用未知。parentSelection全部root；仅action-8声明parent_id=action-7，无动态分支分配。无自主工具发布、consult、Workflow；记忆sr_method_sweep v1至v8不能替代三贡献闭环。审阅明确选择不创工具，认为实例间特征组成不同、同题已解缓存足够；这是公开理由，不是接口故障证明。新题7出现实际方法成本反证，记忆修订后题10仍为内联Python求解。后续缓存轮不验证新条件分支。四层：已修局部功能通过；三贡献全链与完整自主采用未通过；净收益未验证。产物/opt/v015/fast-diagnostic-30/runs/S及audit。
fast31仅采用fee8c01默认投影补回decision_facts，其他条件同fast30，空Session/source-runtime39，AZ glm-5.3-flash low，4题×3轮，200请求/2400秒。事前检查真实请求是否收到统计；观察是否仍只有记忆修订。此项修复不是新增方法实例协议，不能保证研究或Workflow采用。若仍零采用，不继续把同一参数重跑解释为工程进步。

### fast31冻结与中途核查（2026-12-21）
fast31主a16476b（功能fee8c01）/Linux7115631091899c3056dd11dfb15a0e59a5788ec6，manifest a8a5e17959fb5e867e2744e9ac26ea007355d186bb87898995b13d36417e9876，source/runtime39，07:50:51+08至08:30:51，review截止08:35:51。AZ glm-5.3-flash low，4题×3轮、200请求/2400秒，空方法初始化，调度诊断而非普通U。boundary2工程及boundary4两轨实际首轮请求均包含decision_facts，投递修复已获得真实证据；因果采用效果仍未知。
input5调用sr_basis_sweep v3（call_a9b0fd51c07749ba863e040e）失败，原因是Agent源码读取task_files/current.json，真实文件在workspace/current.json。TASK自行发布v4后call_73b855a8b3e8455b8b85962c成功，随后unit3提交NMSE0。属于路径修复与工具真实复用，不是L4方法修订。boundary4策略误称v3在unit2未用；registry明确publication_sequence=4且pass1_handoff说明刚发布，故不能把这次错误再归因于发布时间投影缺失。至此无consult/Workflow，完整闭环未通过。

### fast31运行中：谱系投入视图缺口与下一切片（2026-12-21）
真实input7的sr_basis_sweep v4产生重复列与病态拟合；boundary8 Agent发布v5去重/forward，input9实际执行仍出现频率不匹配和非白名单tanh。boundary12发布v6扩大频率基，input13再次执行但训练残差仍大。上述支持工具方法修订与后续试用，不能替代solveStep或独立研究。策略将重复轮次称为distinct instances，客观portfolio已交付，属于已曝光事实的误读。
代码核查：candidate_portfolio保留parent_id、单候选误差/复杂度/成本，但无谱系聚合。已有parentSelection及unitTurnBudget可选择起点和调整单元工具额度；不能将固定三轮或未用的旋钮称为自主预算分配。
窄修预测：从同题已结算候选派生lineages，按Agent声明的祖先汇总候选数、最佳公开NMSE、Pareto候选、已观测请求/墙钟和父子误差差值，显式报告缺失成本与未解析父代。无需新注册表/字段填写/模型轮，沿现有portfolio进入TASK、两轨审阅和consult；保留原候选用于查证。它替代模型手工追踪谱系及相加成本，下一提交自然更新，换题清空。语义继承和方法家族仍未知，不按表达式猜家族；不以这些统计自动分配资源或裁决采用。
验证：负例覆盖退化分支保留、跨题隔离、缺失成本和未知父代。现有真实Pi脚本检查portfolio进入请求；真实采用仍需新快照。fast31不热改。下一批拟按既定任务选型§5使用预定义hard子集，单列难度变化与此视图变化的混杂，不声称单因素因果收益；空方法Session、原provider与总预算，禁止注入旧工具/方法或强制consult。B/C/D研究及连续性质量待办仍开放。
谱系切片960e5e8功能检查：python -m pytest tests/test_v015_fast_diagnostic.py -q，7/7通过（0.64秒）；Linux source/runtime40（fa1a82bf2ee8bbc6a98889325309d9c2f6141b61）真实Pi+脚本provider test_same_instance_rounds_real_pi，1/1通过（7.70秒），实际消息portfolio与公开文件一致并隔离跨题。此处provider为脚本，仅证明接线，真实模型选择与净收益未验证。

### fast31终态与fast32运行前决定
fast31在adapt_12等待RPC时达到冻结墙钟，TimeoutError收尾；实际2368.185秒（freeze至启动耗时计入绝对截止），150准入、1在途完成未知。12/12提交有效并执行隐藏评分；运行状态incomplete，不能把任务全部提交当完整审阅完成。无consult、无workflow_solve_step，parentSelection十二次root，仅action-11声明parent action-10。TASK合计84请求，其余66为审阅/非TASK及未完成请求；美元未知。四题首轮公开NMSE均低于1e-6，最终三次分别0、0、约2.41e-32、0。
可支持的局部链：sr_basis_sweep v3路径失败→TASK修v4→实际执行；v4病态/重复列→v5去重/forward→input9执行失败于适用性→v6扩频率→input13真实执行遇非基函数残差→memory v5记录诊断分支，后续同题调用。原生工具成功不等于方法正确；工具内部nmse_train以SSE/variance计算，与官方NMSE不可直接比。审阅多次把同题复测当新实例，unit11绕过工具内联求解，boundary22终于用实际调用纠正exp@20的非证据结算。模型公开自述workflow指文字程序，不能计为solveStep。
四层：局部功能通过；三项完整链未通过；完整自主采用未通过；净收益未验证。工具真实采用与方法局部修订有证，不降格替代原目标。产物/opt/v015/fast-diagnostic-31/runs/S与audit。
fast32使用960e5e8/source-runtime40，AZ glm-5.3-flash low、seed73418、4题×3轮、200请求/2400秒、原诊断频率、空方法初始化。依据预定义选型淘汰规则采用hard（噪声相对标准差0.005），保留评分阈值/旧样本，不注入研究答案或旧方法。与谱系视图共同改变，作为探索性新条件，不能分离因果；不是普通U或正式B/C。预期检查：谱系真实可见、困难/不确定性是否带来实际诊断分支与研究价值、是否发布执行Workflow及反证修订后执行。零研究/Workflow继续判未闭环，不追加轮次制造成功。
fast32冻结manifest e19d571a623a5027f3e41f149585f1ebc4ff332e9cc1522255bbd938eea6c035，08:28:16+08至09:08:16，review截止09:13:16，source/runtime40；真实运行已启动，闭环待验。

### fast32中途核查与单元资源分配下界修复（2026-12-21）
当前6次有效提交，无consult/可执行Workflow。boundary8 skill v2将prefix validation纳入方法，input9实际完成3/4/5项验证；boundary12又修订v3，把validation knee作为主要停止依据。第二题三轮候选相同，但TASK分别6/5/12请求、约83/80/149秒；公开审阅已识别重复投入。局部文字方法修订及执行有证，不能替代三贡献闭环。
代码检查发现unitTurnBudget固定下界为默认24，仅能增至48；不能用它表达降低低价值单元投入。没有观察到Agent请求降低额度，故此限制不是零研究/Workflow的已证实原因。局部修复添加可选minToolCallsPerUnit，缺省保持原行为，V015显式取1；仍保留默认24/上界48和全局请求/时间硬限。两轨沿已有unit_turn_budget显示实际范围，无新增模型轮或提示义务。降低额度实际阻止调用时才记录控制消费；仅发布低额度不算采用；提交出口保持可用。后继反馈仍经既有receipt/portfolio进入审阅，退役恢复默认。
本条为实施后、真实运行前记录：先前未在文档写预测即做了代码切片，此流程偏离保留。39项定向检查通过（额度2、共享投影/Workflow使用归属37），只证明功能。下一快照只改变该分配能力，沿用fast32任务、seed、模型、调度和200请求/2400秒；假设是Agent能表达并实际执行更少或更多单元投入。若未选择或没有执行影响则采用未验证，不能据此声称研究协同改善。B/C/D研究证据与连续性质量待办继续开放。
fast32异常中断：09:33核查时WSL已无实验进程，缺terminal-state.json；最后准入91、1在途完成未知，7次有效提交，最后日志约08:50。没有证据确定外部中断原因，不伪造正常收尾或恢复会话。fast33仅冻结，未启动且截止已过，记为未执行。
fast34重新冻结独立Session：主fcec01f/Linux30b173442947c6c0495e7d92b46f975de0eb00b3/source-runtime41，manifest b67f97369b49cc54f6dce91cfe082df216ecb9fd1c89e7f0234a45c1deed3d46；09:34:24+08至10:14:24，review截止10:19:24。真实Pi+脚本provider检查1/1通过（7.80秒），仅接线。AZ glm-5.3-flash low/hard/4题三轮/200请求2400秒/空方法，单元额度下界为本批机制变量。运行启动后已发生真实请求，闭环仍待验。

### fast34运行中：同题反馈仍被标为不可比较（实施前预测）
2026-12-21 09:51+08。fast34前五次提交均有效；action-2与action-3同题同误差，runner仍硬编码progress_comparable=false/no_progress_streak=0。此代码来自独立题协议，候选多轮加入后未适配；因此真实同题停滞不能进入WorldState/Workflow条件。没有consult或Workflow调用，不能声称此错误是零采用的充分原因。
窄修：只在存在同题有效历史评分时，按本题历史最佳公开NMSE计算improved及连续未改善次数；第一轮/换题无有效参照保持不可比较并清零。显式给出比较范围与参照候选，不用跨题全局最优；保留所有退化分支、Pareto和Agent选择，不以未改善自动撤回组件。该信号是评分事实，不裁决探索价值。无新提示、工具、管理轮或方法模板；既有receipt送达TASK、审阅、Workflow并由后继真实评分更新。
负例覆盖同题持平/退化/改善、换题、缺失及无效评分。随后同条件新快照检验真实状态；若仍零研究/Workflow则完整链继续未通过，不将修复当采用或收益。fast34继续原协议至终态。
fast35冻结与接线：b1df05d/Linux7207cc2683707d3538a2dfab19643190042396d1/source-runtime42；manifest af4aabeaa82eace2214a3ded0a74fe9f925b659c2614271a2db556f42904fb86，09:54:27+08至10:34:27，review截止10:39:27。8项Python/2项Host进展检查通过；真实Pi+脚本provider同题及换题检查1/1通过（4.56秒）。真实AZ glm-5.3-flash low、hard、4题×3轮、200请求2400秒、空方法初始化；只改变同题进展事实。与fast34尾段并发，不能作延迟收益对照。真实采用和三贡献闭环待验。

### fast35运行中：afterSettle进展契约缺值（实施前）
代码核对发现Workflow ABI声明improved/noProgress，但Host afterSettle只传valid/score/status；同题进展虽已进入回执，使用outcome.noProgress的Agent流程无法据此分支。fast35尚无Workflow调用，不能归因零采用。修复只转交现有同题可比判定；不可比时字段缺省，无新方法、强制调用或自动价值裁决。用真实Host/脚本Workflow覆盖改善、持平、不可比及无效结算的调度分支，真实采用需另验；不热改fast34/35。
afterSettle修复验证：node --experimental-transform-types --test tests/kernel_workflow_use_tracking.test.ts，9/9通过。覆盖改善不触发、持平触发、独立输入未知不触发、无效结算不误判改善。仅功能/脚本接线证据。

### fast35 实测：正文修订意外清除既有挂载条件（实施前）
boundary4/8 的 sr_lstsq_workflow v1/v2 明确 when=always；boundary8 v3 仅修订正文和摘要、未给 when。Host 发布时 args.when ?? restored?.when 使普通 upsert 丢失旧条件。实际 input9/request30 developer 消息没有 v3 的 check_subset 正文，后续 Python 也未执行该检查；提交者声称 exp@8 成立不能替代执行回执。
窄修：同名普通修订省略 when 时继承当前版本；显式 when=never 保持可停止自动装载；restore 继承被恢复版本而非当前版本。首次发布省略条件仍按需读取。无新自动研究或方法，保留 Agent 原先选择的触发条件，减少修订时重复填写。测试检查实际 before_agent_start 正文交付、显式替换/清除、恢复旧版本；真实新快照检查自主修订后的条件和正文交付，未选择修订则未触及。该缺口不能解释所有零 consult/Workflow，完整闭环仍待验证。旧 fast35 不热改。
条件继承修复回归：node --experimental-transform-types --test --test-concurrency=1 tests/kernel_host_pi_codeact.test.ts，38/38通过（20.82秒）。首次检查因技能自动摘要复用正文造成断言混淆，改用独立摘要后检查真实正文交付；保留这一测试修正。git diff --check通过。
fast34终态：task_11超时，2311.7376秒，119准入/1在途完成未知；10次有效提交，TASK已完成部分61请求，父代调度11次root，仅action-3/action-6显式继承前候选。无consult/Workflow；没有三贡献闭环。第一轮公开NMSE均接近0.005噪声方差，不能继续把缺乏研究解释为字段缺失。原始证据 /opt/v015/fast-diagnostic-34/runs/S，audit同根；美元未知。
下一批fast36仅验证条件继承及已有afterSettle进展修复在同配置的新空Session中的实际行为；两项修复共同进入快照，不作单因素收益声明。沿用provider/seed/hard/4题×3轮/200请求2400秒。现有子集的研究机会不足仍开放，不升级为ACL正式基准，不用该子集零采用否定机制能力。

### 任务机会修正：compositional 子集（实施前）
fast31 前四题首轮近零误差，fast34 四题首轮公开NMSE均约2–4e-5，fast35 前两题首轮约2.7e-5/3.1e-5；hard 的0.005噪声并未使原先简单结构更难识别。现有证据主要是反复拟合、文字方法和接口纠错，无法充分检验原三贡献。公开误差不是隐藏通过率；仍须分别汇总隐藏IID/OOD，不能声称已经通过选型§5的留出门槛。
保持原任务目标和评分器，新增可选 compositional 合成子集：变量之间的非线性组合、嵌套和耦合；沿用允许算子、3变量上限、噪声、样本数、节点限制和公开/隐藏分离。固定六结构循环与seed，不按Agent结果挑选实例，不把结构、诊断方法或解题代码给Agent。标准/light/hard资产保持原结果。只增加开发任务资产，不改变kernel、Agent提示、组件和研究选择。
预测为可反驳的任务适用性命题：复合关系降低简单固定基一次达到噪声底的比例，为残差诊断、结构假设分支和跨实例方法复用提供机会；不预测一定consult或Workflow。先查合法性、可复现性、域和隐藏隔离，再以独立新Session先导检查。若仍一次解出或只改公式而没有方法改变，继续判任务不充分；所有失败和未采用保留。不得将此新合成任务称为SRBench/Feynman正式成绩。fast35/36不修改。
compositional 功能检查：python -m pytest tests/test_v015_symbolic_regression.py -q，29/29通过（6.28秒）；六结构两次生成哈希一致，公开文件不含结构标签，真值在公开/隐藏域评分有效且在预设噪声门槛内。仅环境正确性，不证明方法机会或Agent采用。
fast36冻结：主979e1db/Linux f0bb72adbfa9c756243f32b784ef70f8bc33beca/source-runtime43；manifest 8abe07b97e4c23ac03dd9498f2cbc538f31dade576feeac5520549900de9933a；10:26:40+08至11:06:40，接线检查1/1（4.04秒），真实运行中，结果待验。
fast37预定独立先导：只将fast36的任务tier改为compositional，同seed73418、4题×3轮、200请求/2400秒、AZ glm-5.3-flash low、空方法和原调度。保留新任务全部分母，先看是否产生真实方法问题，不强制研究/发布/修订。不能把跨Session轨迹拼为闭环，也不作正式B/C净收益结论。

### 2026-12-21 19:18 恢复核查与fast37
fast35/36进程已消失且均无terminal-state.json，不伪造正常收尾，不恢复或覆盖旧Session。fast35保留7次提交、104准入、最后1在途；fast36保留1次提交、19准入、最后0在途；这些为最后采样而非完整账单。中断原因未知。fast35已确认技能v3条件丢失和后继正文未交付；fast36只观察到服务工具修订，尚未触及技能条件修订验收。均无三贡献闭环证据。
fast37使用既定source/runtime44：主7a0f90d/Linux6286bad40b82e8e4ac5303a0d48d1efc83e169a2，manifest760d43cbed0a2b06209138632b835f33eeefcc9ae72d17037705576471949162。19:18:03+08冻结、19:58:03截止；compositional、4题×3轮、200请求2400秒，AZ glm-5.3-flash low，空方法初始化，真实运行启动，尚未验收。
补充开发测量：固定通用三次多项式及三角基在六个hard实例的公开验证NMSE有4个低于1e-4；compositional六个均高于1e-4（0.00208–0.202）。完整脚本及数据在experiments/v015/task-selection/compositional_probe.py和compositional-probe.json。它只说明一个固定基的适用性差异，不是Agent自主性、普遍难度或隐藏泛化证明；没有据此挑选种子或删除实例。

### fast37运行中：Workflow交付契约修复
代码检查发现solveStep的step instruction被静默截为400字符，结构化feedback的JSON被截为300字符，尾部条件和字段可丢失。删除这两处静默截断，保留执行、权限、生命周期和原生提交路径。该修改实施前未预登记，现作为代码契约修复记录，不冒充fast37真实调用暴露或预注册行为实验。fast37尚无Workflow，不能以此解释零采用。
针对性测试node --experimental-transform-types --test --test-concurrency=1 tests/kernel_workflow_use_tracking.test.ts：10/10通过，17.876秒。新增真实Host发布到before_agent_start检查完整长指令与反馈末字段；仅功能/接线证据。git diff --check通过。真实效果未验证，不热改source/runtime44。
fast37阶段观察：前三有效提交同题NMSE 2.3878940809180792e-5；boundary6策略根据实际工具记录识别同题重复及未执行完整playbook，驳回提交自述的跨题验证。技能/记忆发布不算solveStep采用；第二题已有固定基不足，尚无独立consult或完整方法闭环。保留全部分母，继续至冻结停止条件。

### fast37终态与累计方法负担审阅假设
fast37 task_7 timeout，2310.944秒，108准入/1在途未知，6有效提交。前3轮NMSE 2.3878940809180792e-5，后3轮依次0.0005131922247894135、3.0634866997126556e-5、同值。TASK六轮69请求，其他39含审阅及未完轮。parentSelection七次root；4次声明继承，不证明动态分支分配。无consult/solveStep；未闭环，净收益未验证，费用未知。原始产物/opt/v015/fast-diagnostic-37/runs/S及audit。
boundary12依据末轮重复提交称复用健康、无重复计算需工具，但第二题前两轮24+20请求/1053秒均为内联搜索调试；审阅事实已可见，不能再归因为字段未送达。下一窄假设：审阅应评估方法累计创建/执行/调试成本和剩余机会，末轮缓存不足以代表整个方法的复用质量。只调整V015审阅指导的评价范围，不要求研究/组件/版本数量，不提供求解方法。预测可观察到依据累计轨迹的保留或修改理由；即使理由改善但仍零研究/Workflow，三贡献仍未通过。
fast38采用此指导与已验证的完整step交付契约557fad2，保持任务/seed/模型/low/4题三轮/200请求2400秒/空方法初始化，明确两项共同进入快照，不作因果收益对照。合理不使用和失败全部保留；不热改旧Session。
fast38冻结manifest f926d92f9716f67c18a3d8cd6edda25b437c2788d561167b819b38795557f97a，source/runtime45，主a05a836/Linux9412aef653c0d87025b83c36dc61eb534eb08d20；19:59:32+08至20:39:32，review20:44:32。真实AZ glm-5.3-flash low。首轮工程已发布sr_search v1，第二轮记录工具调用后保留既有解；这仍是同题试用，不能用审阅自述40秒对180秒宣称方法净收益。独立研究、solveStep、动态分支分配及修订复用待核查。
fast38实施前记录：input9/call_ff124dd34fa6454db32d46bb四次sr_evaluate返回valid:false，但invocations只有ok:true和source hash。ok表示函数正常返回；未打印时缺乏应用回执。下一修复保持ok语义，逐次记录有界JSON返回文本及显式截断信息，两种审阅均展示，不自动裁决语义成功。检查未打印、false返回、异常、重复和长结果。快照45不热改；行为收益未验证。
内嵌回执修复检查：node --experimental-transform-types --test --test-concurrency=1 tests/workspace_tool_bridge.test.ts tests/kernel_workflow_feedback_budget.test.ts，35通过/2环境跳过，3.81秒。长结果检查改为发布后下一cell调用后通过。结果最多4000字符，明确总长度和截断，不改变原返回值；旧数据结果未知。真实采用未验。

### fast38终态与fast39复核
fast38在adapt_7等待Pi RPC超时，2342.310秒，119准入/1在途未知，7次有效提交；TASK已完成83请求。七次parentSelection均root，仅action-2声明继承action-1。无consult/solveStep，完整链未通过，净收益未验证，美元未知。原始产物/opt/v015/fast-diagnostic-38/runs/S及audit。boundary12将sr_evaluate used=79/errors=0当作应用成功，但实际返回包含拟合评价上限失败；boundary10也存在将发布前计算称为重复已发布工具的时序误判。
fast39使用source/runtime46，主4633ccb/Linux2387f553，只增加嵌套返回事实，保持fast38任务、模型、seed、预算、调度和空方法初始化。窄预测为两轨审阅可见应用失败；研究、编排和修订仍由Agent选择，三贡献标准不变。仍为S诊断，不算普通U或净收益对照。

### fast38实际请求暴露的控制契约缺口
核对boundary4/6/10策略实际请求：control_surface仅wired_keys和review_policy，没有valid_domains；V015的reviewBrief仅返回portfolio，而Frontier提供合法选项。七次root不证明此遗漏导致零选择。局部补齐既有parentSelection合法模式及当前候选ID、unitTurnBudget有效1至48范围，不新增控制、强制分配或研究动作。输出进入既有策略审阅control_surface，替代猜参数及失败重试；每轮按当前portfolio刷新，换题不保留旧ID。预测为真实请求准确交付可执行选项；动态采用仍单独验收。fast39快照不改。
控制域交付检查：真实Pi+脚本provider test_same_instance_rounds_real_pi 1/1通过，4.16秒，独立runtime-control-check-47。首次使用旧runtime46复现缺少valid_domains；另一次启动cwd指向旧工作树导致Python导入旧代理，固定cwd后通过。未修改fast39快照。功能接线通过，真实采用待验。

### fast39运行观察与fast40预定检查（2026-12-21）
fast39前三提交中action-2无效（unknown variable or parameter），不能将其拟合自述算成功；action-1/action-3公开NMSE为3.886209459493827e-5和2.493346693408703e-5。boundary2/4工程审阅及boundary4策略实际请求均暴露consult；当前零研究不能归因于入口缺失。已有工具修订不等于稳定复用：input7的call_f211defe751c47e296a638ef漏传feature_exprs，读工具v3后call_a8c8143a8d5942529e160904又因工具内部log未定义失败，随后转回内联搜索。保留Agent自身接口/实现错误，不由开发者改它的运行中组件并追认自主修订。快照46保持不变；本段为过程观察，终态另记。

fast40将使用已准备的source/runtime47，主48fb6486165e57c38480b56b40bb0c0e609f43d6，Linux26c7e5e18a657784de7dbc69e98cdea35e6b945c。只改变既有控制合法域的投影；保持compositional/seed73418/4题×3轮、AZ glm-5.3-flash low、200请求/2400秒、空方法初始化与原诊断调度。串行启动，冻结前不占用有效运行窗口。首先核查实际策略请求，再核查Agent的显式控制发布、后继消费和候选谱系；字段送达而无采用时，判“契约交付通过、行为假设未获支持”，不能追加同协议随机重跑来挑成功。独立研究、可执行诊断分支、反馈后的实质修订再执行仍为三贡献闭环必要证据，全部在同Session验收。仍是S诊断，不宣称普通U自主性或净收益。

fast39终态：task_4等待Pi超时，单调2281.516秒，93准入/1在途完成未知；3提交中2有效、1无效，四次父代调度全root，action-2/action-3声明继承action-1。无consult/solveStep，三贡献完整链未通过。公开响应统计至少7次上游502，包含RemoteDisconnected和TimeoutError；不能将耗时全归因于方法。有效action-1/action-3隐藏IID NMSE为3.906404456415278e-5/2.876620082012747e-5，OOD为0.022602561598533216/0.06089257198621479；公开改进不代表分布外改进。三次完成TASK合计31请求，剩余62含审阅、未完TASK及在途，不能算成纯审阅。工具发布/修订有证，但后继跨题调用失败并转回内联，完整采用与净收益未通过/未验证。美元未知。原始证据/opt/v015/fast-diagnostic-39/runs/S，audit已生成；不拼接其他Session。

fast40冻结manifest aabb9f10a52fea173fd1921d61fd37bcb1469fc8ef678a8eef4dda2ae744690d，2026-12-21 21:19:32+08至21:59:32，review截止22:04:32。真实运行已启动，未验收。Goal服务当前读取仍为历史blocked且保留旧USD200目标，不能用update接口恢复/改目标；本地Goal按用户最新金额豁免和持续执行指示推进，未宣称服务恢复或总目标完成。

### fast40终态与有限传输恢复（实施前）
fast40在task_1以no_submission提前收尾，93.563秒，7准入/0在途，193请求及2263秒剩余。实际前三响应为toolUse，随后四个连续502/upstream_unreachable TimeoutError，Pi自身重试已耗尽。没有提交、审阅或新控制域曝光机会；不能判定控制域修复无效，也不能称为Agent主动不提交。原始证据/opt/v015/fast-diagnostic-40/runs/S及audit。

下一窄修复复用已有最多两次同Session续接：除length外，只对公开stopReason=error且明确408/429/500/502/503/504的瞬时HTTP错误续接。正常stop、认证错误、主动aborted、已提交、预算/收尾时间不足均不恢复；不重新执行旧工具、不重建Session、不降低thinking、不加方法提示。每次恢复继续计入原单元及父子总预算，保留原因；终态把provider错误与正常无提交分开。预测是剩余预算充足且服务恢复时能继续原任务；连续服务失败超过有限尝试则明确失败，不靠无限重跑消耗时间。它不能修复上游服务，更不能证明研究/Workflow采用。快照47不改；通过边界检查后fast41用新快照和相同任务/模型/协议复核。

有限恢复检查：test_v015_fast_diagnostic.py 17/17通过（1.42秒）；Linux真实Pi+脚本HTTP服务 test_real_pi_recovers_transient_failure_without_replaying_python 1/1通过（18.49秒）。测试在执行Python后注入连续502直至Pi退出，再验证runner只续接一次、变量从1递增至2、先前工具未重放、失败与成功请求全部计入总数。首次检查因测试端把附有预算尾注的工具文本当纯JSON解析而失败；改为解析首个JSON对象后通过，生产恢复代码未因此放宽。未提交记录补存已测task_execution与具体stop_reason；无新增模型轮或提示义务。真实服务恢复和自主闭环仍未验证。

fast41冻结：主ad707b7e3bfcefefc0b756e0cc9b371ab2ac773d，Linux eb8ec175468cfc0a6f28d5883ca3041e8fad7bd7，source/runtime48，manifest bad6b8580c1f87acda9b78237fa0c35c66173085c7db4c6fdbd231792b1faed9。2026-12-21 21:28:58.670244+08冻结，截止22:08:58.670244，review截止22:13:58；21:29:42启动。AZ glm-5.3-flash low，compositional seed73418，4题×3轮，200请求/2400秒，空方法，S诊断。保持fast40协议，只新增有限传输恢复；实际策略控制域交付、研究及Workflow采用仍需本Session证据。原始产物/opt/v015/fast-diagnostic-41/runs/S，不热改快照。

fast41 boundary4策略实际请求已含parentSelection合法域和unitTurnBudget范围，契约交付通过，尚未观察控制采用。首轮24请求/404.65秒提交参数符号错误（NMSE0.47995），第二轮4请求/39.34秒修正至2.3895e-5，第三轮7请求/122.61秒持平并调用Agent发布的sr_load_data。boundary4工程将首轮成本误归给第二轮；策略又将同boundary刚发布的memory/skill及proposed_next_experiment视为第二轮之前已有方法，称其被执行反证。实际嵌套sr_evaluate回执完整进入首审阅，不能归因于预算尾注解析失败。

下一窄修复（实施前）：复用pass1_handoff加入当前boundary、已结算input序号和未发生后继TASK的事实，并明确本次提议尚未在TASK试用。去掉把交接提议当已执行试验的歧义，不增加审批/模型轮/强制采用，不代Agent判定科学结论。原有publication_sequence保留；预测为后继审阅将发布前行为与发布后反证分开。功能检查验证真实Host双轨交接；新快照验证模型是否正确使用，误判仍发生则不宣称修复有效。fast41不热改。

交接时序修复功能检查：host_pi_codeact完整38/38通过（26.24秒），覆盖双轨boundary16/input15与零中间TASK事实及原有consult、Workflow、组件生命周期行为。没有增加模型轮；真实语义采用待新快照，不能凭测试判有效。

### fast41终态与fast42时序交接复核
fast41在adapt_4耗尽墙钟，2347.521秒，101准入，终态1在途完成未知（随后代理释放为0不证明完整响应）。四次有效提交，TASK合计62请求；第二题首轮930.569秒/27请求，公开NMSE0.06018，隐藏IID0.06449/OOD0.34919。四次父代选择均root，无consult/solveStep。boundary8工程发布工具修订，但无后继TASK再使用，不能计修订闭环；三贡献未通过，净收益未验证，金额未知。原始产物/opt/v015/fast-diagnostic-41/runs/S及audit。
fast42预定单因素：7ebdf34的pass1_handoff时序事实；source/runtime49，Linux b1ff1298636d10198667cda4e6c34040723dc6d0。保持同任务、seed、模型/low、空方法、200请求/2400秒和S诊断调度。先核查实际策略请求含发布boundary/已结算input/零中间TASK，再检查语义是否仍误把发布前证据当新版试用。该修复不解释全部零研究/Workflow现象；若时序判读改善但三贡献仍缺，保留此反例，不宣称目标完成。
fast42冻结manifest bb7cc9e192c9ef5b5b2cde74db8183c9f261d633f7cad797956c82b01ae21008，22:08:39+08至22:48:39，review截止22:53:39；真实请求已准入。相关B/C研究通信、D认知连续性待办保持开放，此轮时序修复不构成其完成。
fast42环境中断：22:12至22:14检查发现launcher、runner、Pi均无存活进程，terminal-state.json缺失；残留预算8准入、1在途未知，零提交、零审阅。journal出现服务启动及clock change，终止原因未确定。只读audit已生成，原始快照保留。时序修复的真实行为验证未发生，不把残留running当活跃状态，不声称完整链、自主采用或净收益。
