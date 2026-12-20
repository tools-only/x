# 01　第一阶段最小闭环 · 让 Agent 根据后续行动修订自己的方法

[目录](README.md) · [实验协议](04-evaluation.md) · 基线 `5cd671c8` · 拟议 V0.1

## 1. 最小命题与范围

在同一次 Frontier 任务里，Agent 能否自主改写一条准备工作的方法，让下一次 TASK 真实使用它，再根据执行后果维持、修订或撤下？首个重点观察的是 **Agent 写出的 Workflow 如何改变下一单元的取证方式**。

上一版选择 `parentSelection`，因为当时 Pi 尚未执行 `solveStep`。新基线已经支持单元开始时执行自定义 Workflow，能直接观察 Agent 如何组织实验。第一阶段因此优先沿用这条更接近方法进化的路径。搜索起点仍可作为独立诊断，见附录。两者不作为本轮必须同时完成的改动。

只补一条关系：**本次准备工作实际做了什么，下一步用了什么，结果怎样进入下一次策略审阅。** 不新增工具、长期记忆库、独立评审 Agent 或第二条提交路径。不要求每次审阅都写实验、改策略或生成 V2。

## 2. 已有的实验、执行、收尾和编译能力

`K` 指 `packages/cognitive-harness/src/kernel/`，`F` 指 `integrations/frontier_engineering/`。以下行号均来自 `5cd671c8`。

| 位置 | 基线行为 | 判断边界 |
| --- | --- | --- |
| `src/evolution_session.ts` 73–124、`K/host_pi.ts` 1346–1409 | B1 允许 ADAPT 在结束时选填 `next_experiment`。同一时刻只有一个有效实验，双轨时优先策略轨，未提供则取工程轨 | 固定下一次检验意图，未生成可复用方法也可以使用 |
| `K/host_pi.ts` 1973–2013、2661–2691，`K/host_pi_compact_dossier.ts` 335–348、398–437 | 注入当前实验和近期结果，结算后写入历史，策略审阅可见 | 与后续回执相邻不等于真的照做 |
| `K/host_pi.ts` 1764–1863、2544–2585、2643–2691 | B2 在 input 同步时运行非默认 Workflow，真实调用工具，投影指令、摘要，按名称挂载组件 | `step` 返回 staged，`submit` 延后到原生提交。工具执行、模型采用、正式提交是不同事件 |
| `F/pi_algorithm.py` 39–49、1281–1289、1350–1403 | 长任务为收尾预留时间，初次等待、重试与降级均使用剩余时间计算 | 最后一轮可能没有后续使用机会，不能记作拒绝采用 |
| `src/layered_orchestration_worker.ts` 8–178、236–323，`K/kernel_runtime.ts` 525–550 | 编译器补齐类型检查所需的 ABI 和入口签名，Kernel 读取编译元数据，缺失可选入口提前返回 | 三种声明形态均有测试。Kernel 跳过不计成功，仍需核对 Host 额外统计 |

表中 `src/` 以 `packages/cognitive-harness/` 为根。已有能力不重复建设。

## 3. 一条从 V1 到 V2 的真实可观察路径

以下为假想轨迹。假设 TASK 已有可用的对照工具与方法 skill，反射可直接引用。无此依赖时可选择更简单的准备方式。

| 边界 | 工作内容 | 应当能核查什么 |
| --- | --- | --- |
| 单元 4 结束 | Agent 发现每轮都花时间重新组织同类对照，而且局部测量与官方成绩不一致 | 真实工作历史与冲突证据 |
| ADAPT | 发布 `sample_check@v1`，安排下一轮先取证。可选地 pin 一次新样本检验 | 组件身份与版本，独立的实验 ID。两者可单独出现 |
| 单元 5 开始 | 先装载本轮代码，再执行 V1 的 `runTool`，将观测和适用方法交给 TASK | 工具真实返回、组件挂载和实际请求。不能让当前 `solveStep` 倒改已经选好的父版本 |
| TASK | 读到异常后调整实验样本，生成并提交候选 | 检查实际调用参数、执行结果、候选差异及动作 ID。仅有提示文本不够 |
| 官方回执 | 候选有效，但出现新的反例 | B1 可以 resolved。保留“检验是否执行”与“假设是否成立”两个独立问题 |
| 下一次适用审阅 | Agent 用本次反例修订 V1，新增一种样本覆盖检查，或判断无修改价值 | 修改内容与证据之间的明确联系。无新证据不强迫生成 V2 |
| 再下一次适用输入 | V2 真正执行，改变所用样本或后续分支 | 用实际返回与行动证明二次生效，净收益另作对照 |

如果准备工具已经替代父模型原先的一段重复操作，记录为自动执行产生的直接变化。只有充分证据时才进一步主张 TASK 采用了结论。若 Agent 丢弃结果并重新测量，应检查新测量是否有不同目的。

## 4. 用现有接口表达改变

**B1 可选实验。** 下面是 `finish_evolution` 的 `next_experiment` 参数示例。保留 `decision` 和 `note` 原语义。实验本身不会替 Agent 发布 Workflow。

```json
{
  "hypothesis": "局部改善只出现在已反复使用的样本上",
  "test": "在独立样本和原样本上配对比较同一组候选",
  "expected": "新样本上的改善幅度更小",
  "falsifier": "两组结果在测量误差内一致",
  "ttl": 2
}
```

**B2 可复用方法。** Agent 用现有 `reflect_component` 发布或修改 `kind="orchestration"` 的正文。示例只演示接口，不给普通实验预置工具、策略、样本或阈值。`compare_samples` 和 `paired_check` 是假想的 Agent 自建依赖。

```typescript
// workflow-ts-v1
export const solveStep = async ctx => {
  const r = await ctx.runTool("compare_samples", {});
  if (!r.ok) return await ctx.step({ instruction: "Inspect the failed probe before relying on it." });
  return await ctx.step({ skills: ["paired_check"], feedback: r.value });
};
```

这里 `ctx.runTool` 可真实执行。`ctx.step` 只收集模型请求材料，返回值不含模型草稿。示例只含 `solveStep`，故意用于检查下一节的调度继承问题。未修复前不能假设该示例会再次触发 ADAPT。不要用强制追加一个总是调用 `evolve` 的钩子掩盖问题。

## 5. 首批工程改动

### A. 先保证下一次适用审阅仍然可达

1. `K/kernel_runtime.ts` 529–534 已在可选入口缺失时返回 `skipped: true`。`K/host_pi.ts` 2120–2157 调用 `afterSettle` 却未读取此返回值，随后按 `wfEvolve` 设置轮次。2212–2215 又直接按轮次取 due。结果是只有 `solveStep` 的 Workflow 可能截断默认审阅。[04 的四组 Host 对照](04-evaluation.md) 已复现这一情形。
2. Host 应区分缺失、异常、显式接管三态。缺失时使用已计算的默认事件和冷却逻辑。异常时记故障并按允许的默认路径恢复。正常执行的自定义钩子尊重其调度意图，不能把没有请求解释为缺失。运行结束、无有效结算、关闭进化或预算耗尽优先。
3. `K/host_pi.ts` 2278 还会按 orchestration 存在写一次成功调用。对 Workflow 保留 Kernel 的真实入口统计，Host 只记调度决定。不要删除声明式控制或其他 Policy 各自需要的使用记录。
4. 单元开始时 `ctx.evolve` 只设置 `plan.evolveRequested`，不能据此声称审阅已执行。首版独立记录未消费的请求。若验证表明确需启用，优先并入下一正常边界，在单独实验中评估。无需新增即时交权接口。

### B. 只改变反馈能否归属到真实使用

- **准备时。** 从实际执行的对象取名称、版本、哈希，沿用单元和输入序号。把 `workflow_solve_step` 与 `bound_use`、`component_injection` 对齐。同一单元有多次调用时，以实际调用身份区分。区分返回成功、工具报错、材料被截断和引用未装载。
- **执行时。** 关联原生 TASK 已产生的工具结果和提交动作。B1 的实验 ID 仅在当时有效时附带，不能按最近一次文件内容倒填。没有执行证据则标为未知。无需 TASK 额外维护字段。
- **结算时。** 在 `system.close` 前关联本单元实际使用的版本，复用官方回执。重复、无提交、超时、未知裁决和错误单列。不得用结算后新发布的版本追认旧结果。
- **反馈时。** 用原有策略 dossier 中最近一行替换重复信息，表达版本、实际操作、后续证据引用和回执。B1 已有的结果摘要仅引用一次。若缺乏可靠证据，保留未知，语义由 Agent 解释。压缩后检查真实模型请求。
- **退出时。** 已完成的实验不继续占用活跃位置。组件由 Agent 按证据修订、恢复或退休。未声明成功谓词时仅作临时比较，不自动判优。没有后续机会的版本记为未验证，任务结束后归档。

每次正常工作不新增模型轮、常驻工具、硬性动作门槛或必填字段。新增成本主要是事件关联与摘要投影。两臂后台采集相同，仅改变反馈可见性。若健康即退出文案确有影响，另做单因素实验。

## 附录 · 独立的父版本选择诊断

原来的 `parentSelection` 仍可用于验证某项 L5 控制是否改变下一轮代码起点。它发生在 `solveStep` 之前，不能用 Workflow 材料挂载推断父版本变化。不要在同一条主实验中强制发布两种 orchestration。

```typescript
// loop-policy-ts-v1
export function initialState() { return null; }
export function reduce(_event, state, view) {
  const n = view.cadenceFacts?.noProgressStreak ?? 0;
  return { state, policy: {
    use: {}, flow: { onSettle: "inherit" },
    controls: { parentSelection: n >= 3 ? "root" : "best" }
  } };
}
```

**先解决默认配置与策略协议的冲突。** 本文样例不声明 `evolution`，自身返回值能通过基线校验。把 Frontier 的默认调度整包合入后，`validateResult` 会拒绝 `minNoProgressStreak`、`milestoneEveryN` 和 `strategyEveryN`。局部策略引擎探针已复现返回默认策略、丢失控制值。沿 `kernel_runtime.ts` 269–285、`policy_engine.ts` 10–28 可见回退风险，真实 Pi 是否在目标运行中触发仍需验证。不能假定“省略 evolution”已安全继承。

拟议修正为只把 Agent 声明的合法 Policy 送入策略校验。默认节拍参数留给 Host，未声明调度时沿用 Host 已算出的事件与冷却结果，已声明时按原有协议执行。保留默认配置的类型和合法性检查，不扩宽 Agent 可写字段。回归必须同时看到 `parentSelection` 保留、下一次正常审阅仍可触发，以及非法自定义字段依然被拒绝。

### 可选的控制归属诊断

1. **产生控制时**，Host 从实际执行的策略取得 `kind/name/version/hash`，绑定产生该决定的结算序号。任何覆盖都绑定最后一个实际提供该值的来源。失败回退与无策略时明确记为默认，不能借用当前组件列表末项。
2. **交接时**，`sync` 与成功的 ADAPT 返回沿用 controls，仅平行携带可选来源元数据。由 Python 端同时保存值与来源。过期确认、失败确认、重新启动和恢复默认均不能遗留旧来源。`_complete_adapt` 会重写确认文件，归属应随已读取的返回值传递。
3. **应用时**，在下一次选父版本前冻结本轮决定。先对同一状态做无副作用的默认预览，再执行一次真实选择。可复用 `plan_parent`，需验证其对本轮模式与真实选择等价。预览不推进轮换计数，不复制文件，不跑第二次评测。若上一个版本含状态或无法可靠预览，旧版本对比标为未知。默认预览仅回答“与默认有无差异”。
4. **落地时**，核对实际工作区文件哈希。对 `keep_draft` 或 `latest` 取保留草稿的哈希。缺档、模糊前缀、备份或同步异常均保留实际落点及错误。不能确认完整性时不把错误工作区当成成功起点。
5. **结算时**，由迭代、输入序号和动作标识把实际起点与候选、官方回执关联。无提交、重复、失败、没有裁决与成功分别记录。重放的同一回执不重复计入窗口。
6. **下一次审阅时**，轨迹中仅用一行替换原有重复控制摘要，完整证据按引用检索。保留最近一次相关应用与结果，跨折叠时检查实际模型输入。审阅机会沿用当前节奏，不额外请求一次模型。

建议把以下事实分别放入现有输入事实、回执与过程日志，按需拼出下列开发视图。它不是发给 Agent 填写的 JSON 协议。

```json
{
  "iteration": 5,
  "input_sequence": 9,
  "source": {"name": "branch_choice", "version": 1, "hash": "<policy hash>"},
  "requested": "<B prefix>",
  "applied": "archive",
  "workspace_sha": "<B>",
  "default_preview_sha": "<R>",
  "candidate_sha": "<C>",
  "receipt_sequence": 10,
  "score": 0.709
}
```

示例中哈希均为占位符。磁盘保存完整身份，模型只看无歧义短引用。前后两次控制恰好相同、默认预览相同、TASK 复用该起点和官方收益属于四个不同问题。

本附录中的父版本对照仅适用于另行验证搜索策略时。首批闭环无需增加父版本预览或新的策略组件。
