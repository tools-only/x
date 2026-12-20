# fast08 公开轨迹阶段审阅（运行中）

审阅时间：2026-12-20，约 20:50–20:53（Asia/Shanghai）。此为阶段报告，非最终验收。主运行仍由主代理监控。

## 范围与来源

- 只读审阅修复提交 `2ffdefae8eb70614efd3d5b93aa9d49b726683fc`。
- 真实运行来源：`/opt/v015/fast-diagnostic-08/runs/S` 的 sanitized `rpc-events.jsonl`、`harness_pi/task-requests.jsonl`、`harness_pi/evolution.jsonl`、`history.jsonl`。未读取 raw session、隐藏推理或 private 真值。
- fast08 使用旧冻结快照；`2ffdefa` 不能回填为本运行已生效。下述行号是 JSONL 从 1 开始的物理行号。运行继续追加不会改变已有行号。
- 请求记录为发送前公开投影，本文不将其单独等同于代理转发完成或模型语义采用。

## 1. 修复代码审阅

`host_pi.ts` 的 `baseInjected` 从 `!item.when` 改为 `!item.when || item.kind === "memory" && matchesWhen(item.when, ws)`。改动局部、语义符合条件 memory 自动装配目标。原有 P2、eligible、非 probation、policy 精确版本/hash 选择条件均保留。prompt/skill 和 Workflow 显式挂载路径未改动。

新增测试覆盖 always、满足条件、不满足条件、retired。未在本审阅中重跑测试；policy 精确匹配、probation、phase 跨输入变化、injection 事件尚没有本提交新增的显式回归断言。代码保留这些过滤条件，不能因此声称所有边界已有新测试证明。

## 2. 第三题 → v3：发现与修订成立，下一题正文交付断裂

第三题 input_sequence=5 的首个请求确实包含 v2 正文。实际代码证据：

- rpc 4144–4145：三项基础特征拟合 R²=0.950049720625591。
- rpc 4449–4732：参数化三角项尝试未解决残差；这不是仅凭提交者声称的失败。
- rpc 6112–6364：显式尝试 products/ratios，先发生变量维度错误，随后修复并执行；不能省略失败成本。
- rpc 8614–9162：探索含分母结构并拟合，最终参数化分母方案训练平方误差约 7.66e-31。
- rpc 9462–9512：公开 validation 计算与 sr_evaluate 验证；history 第三项 NMSE=0。
- evolution 第39行（boundary_sequence=6）：发布 v3，明确加入 ratio-feature 方法，`when=always`；回执 condition_matches_now=true、eligible=true、execution_confirmed=false。

因此，存在任务反证推动方法内容修订的公开行动链。但 input_sequence=7 的全部13个请求（task-requests 第34–46行）均没有 `MEMORY sr_fit_playbook` 正文。请求只有 handoff 摘要及 pinned experiment 等局部材料。旧代码过滤所有带 when 的基础 memory，却仅补入 matched skills/prompts，是确定性原因。

第四题成功和“v3 held”的自述不能证明 v3 正文采用；其新增 ratio 分支也未被该题调用。不能排除模型使用了摘要、历史或原有方法，因此结论是 **正文自动交付失败，修订分支后继采用未证实**，而非“模型完全不知道方法”。

## 3. 第五题 → v6：真实反例存在，但复盘有过度概括

input_sequence=9 的首次请求包含 v5 正文，同时 pinned exp@8 仍要求检验 v4。需明确区分实际上下文版本与计划版本。

公开动作支持失败而非精确求解：rpc 17799–17800 的参数化余弦方案最大训练误差 0.0929888；rpc 21702–21703 最终整数频率 cos(x0)…cos(4*x0) 级数的最大训练误差 0.00685873。rpc 21811–21812 的 sr_evaluate 被24调用额度拒绝。history 第五项 NMSE=8.79380897115401e-7、complexity=37。低 NMSE 是近似拟合，**不是预定 residual<1e-12 / validation NMSE=0 的达成**。

evolution 第61行（boundary_sequence=10）发布 v6，加入谐波升级与合并 Python 调用的预算经验。这是跨任务事实之后的内容修订，非同一边界随意版本递增。但修订正文有三项失真，应作为自主反思质量问题保留：

1. 将全部任务概括成“all scored ~0”，容易掩盖精确恢复标准的失败。
2. 描述为先估计频率约2.9，再拟合其谐波；实际最终提交使用整数频率1–4，并非2.9的倍频。
3. 写成“24 python calls + 1 sr_evaluate”，实际 sr_evaluate 正是因为共享24工具调用额度耗尽被拒绝，不能据此形成额外调用额度的规则。

这些是 Agent 自行发布的总结，不是运行时或审阅者认可的事实。M1 的计划/自述/回执分离仍有必要，但正确投影并不能保证 Agent 正确推断。

## 4. v6 后继采用：已交付，不足以证明新分支复用

input_sequence=11 的请求第74–77行均包含 v6 正文。其发布回执 when=null，因此旧代码也能注入，**并非本次条件 memory 修复生效的证明**。

截至本次阶段抽样，第六题前三次 Python 调用（rpc 22476–22981）执行基础特征相关性、log 项拟合、残差与 sqrt 项比较、联合最小二乘并直接读取公开 validation。最后输出最大训练误差约2.22e-15、validation NMSE约1.85e-30。

可判断沿用了既有基础拟合方法；尚未执行 v6 新增的谐波升级分支，也未使用 sr_evaluate 的提前拟合路径。三次调用相较第五题更少，不能归因于 v6 合并调用策略，因为任务本身不同且无需复杂升级。该阶段应记为 **v6正文交付已观察；新增方法后继采用未证实；净收益未验证**。

## 5. 三项贡献的阶段边界

| 贡献 | 已有公开证据 | 仍缺失 |
|---|---|---|
| 自进化内核 | Agent发布多版memory，部分正文进入后继请求；找到条件memory交付断点并完成局部代码修复 | 可执行组件发布→真实绑定执行→反证后修订→新输入复用；新修复真实验证 |
| 科学方法进化 | 第三、第五题真实失败推动方法内容扩充；有公开代码和结果支持，亦有错误复盘 | 修订新增分支在后继任务的真实执行与效果；方法可执行化；不能只用自述 |
| ReAct + CodeAct研究协同 | 接口和工程交接能力另有测试；本次轨迹暂无真实研究调用 | 自主委派→隔离子研究→证据返回→父采用→任务反馈整链 |

不得将前五题的高拟合质量或memory版本增长作为三项贡献已闭环。下一快照应验证已定位的条件memory交付修复；不应为填补零调用而强制委派、强制Workflow或注入方法答案。

## 6. 追加独立审阅：2026-12-20 21:00（运行仍未结束）

抽样时间 Unix `1797771601.946`。本次只追加既有公开证据，不把预期截止当终态。fast08 的 `run_meta.json`、`terminal-state.json` 均尚不存在；history 已有7条，预算快照136次 admitted、1次 inflight、44次余量。**尚不能给出fast08终态。**

### fast08 最新实际结果

- history第6条已结算NMSE=0，决策明确称仅使用v6步骤1–3，并跳过fit_constants。与前述代码核对一致，不能视为新增谐波分支被执行。
- history第7条NMSE=0，决策声称基础相关性与二项拟合解决；该自述不单独证明v7新增策略的因果贡献。
- evolution第66行发布v7，第84行发布v8；两者正文写“exact law each unit”，与第五题非零误差事实冲突。错误概括继续传播，不应纳入已验证方法事实。
- evolution第92、94行：`review_finding` 使用 `fnd-unit7-verified` 被反复拒绝，错误为“finding needs an identifier and statement”。第96–97行review称可能工具故障并退出。主实现当前schema已明确小写字母、数字和下划线、不允许连字符；需核对fast08冻结版本的实际schema。准确区分“入参标识不合契约”与“错误提示未指出具体字段”，不要直接接受Agent的工具故障判断。
- 本次新增的可核查发布仍全部为memory。没有把它们标为可执行组件发布，也没有把ADAPT自评当作研究协同。

### fast09 首个可执行组件尝试：发布被拒绝后放弃

fast09来源根：`/opt/v015/fast-diagnostic-09/runs/S`。抽样时history只有第1条已结算，NMSE=0；尚无终态，预算快照19次admitted。

`harness_pi/evolution.jsonl`第16行（boundary=2，round=6）：Agent自主尝试提交Python检查组件，参数为 `kind=check`、`name=tool:exact_fit_verified`、`role=checker`，正文函数名为 `check`。回执拒绝：`Error: invalid tool role`，并返回通用tool模板。第18–19行明确“Checker attempt rejected … skipped”，未修正后重试。

当前代码 `host_pi.ts` 对携带role的请求要求kind必须为tool；checker本身是合法tool role。因此本例首先是 **kind=check与role=checker组合不合法，错误文案把kind不匹配统称role错误**。不能解释为系统不支持checker，不能计为已发布可执行组件。名称前缀和函数名是否还会触发后续验证，本例未走到，保持待验证。

这个尝试证明Agent有创建执行型检查器的意图，断在发布边界；现有通用错误模板没有明确给出实际错误字段。最小改进方向是准确报告kind/role组合及合法契约，保留拒绝不合约发布，不自动改写方法、不强制重试。

另有语义风险：候选checker只检查传入的train_nmse/val_nmse数值，不重新计算评测；即使以后成功发布，也只能验证声明字段满足门槛，不能证明模型真的执行验证。且阈值1e-6不能被审阅者改称数学上的exact fit。

本轮结论维持：记忆修订已有公开证据，可执行组件完整生命周期未闭环，ReAct/CodeAct研究协同未获本次新增证据支持。fast08/09运行完成后需以终态和最后公开行动继续更新。
