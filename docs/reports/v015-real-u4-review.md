# 独立公开证据审阅：real-u4 三运行计划

## 审阅边界与版本

独立开发 Agent 审阅，非双人一致。仅在 U4-01 的 run_meta 终态存在后读取过滤的 TASK 请求、process-evidence、events、public-events、调度、history、组件身份和 usage；未读取 session、隐藏推理、私有 truth、生成器或 final-scores。未向运行 Agent 反馈，也未改动冻结运行。U4-02/03 在本次更新中未读取，后续必须等各自终态再补。

计划：`/opt/v015/real-u4-plan.json`；U4-01：`/opt/v015/real-u4-01/runs/U`。计划登记 source commit 为 c85bdfdf9401d248ddf48ac4988da25c70b95c38，包含父侧所述 0baa4f9 修复；实际冻结树 digest 为 `f1731a6abe5fdb8b79fad56229bad1ce6f91912ab7542ab6986f786165e1fde8`，runtime-real-05。真实 az/glm-5.3-flash，thinking=low；各运行独立空方法会话，不能继承旧 S/U 成果。

## 持续分母

| 运行 | 本次更新的状态 | 实际输入 / 计划题 | 提交 | ADAPT | Agent 方法发布 |
|---|---|---:|---:|---:|---:|
| U4-01 | incomplete，error=null，终态已审阅 | 4 / 8 | 3 | 0 | 0 |
| U4-02 | 父侧通知运行中；本审阅未读产物 | 待终态 / 8 | 待审阅 | 待审阅 | 待审阅 |
| U4-03 | 本次更新未审阅 | 待终态 / 8 | 待审阅 | 待审阅 | 待审阅 |

计划始终为三运行、24题。当前只完成一运行的独立审阅；不得将待运行/待审阅项记为失败、零或从分母删除。

## U4-01：TASK 与资源事实

四次输入 sequence=1/3/5/7；前三次提交累计模型准入请求为9、18、42。公开 validation NMSE 分别为 0.0602338998、3.2111624e-6，以及无效提交（power exponent 必须是 [-4,4] 数字字面量，候选包含 x1**6）。第四题无提交。前三题均二维，第四题三维，不能跨题将分数好坏当作同一任务改进。全部三回执 episode_complete=true、progress_comparable=false、no_progress_streak=0；三个 unit_outcome 和结算决策均存在，不再有早期 receipt 未进入关闭分支的问题。

总计60准入、4拒绝；最终 remainingModelCalls=0、inflight=0，墙钟仍余约522.44秒。停止直接受请求上限约束，非墙钟耗尽；error=null 不等于八题完成。TASK 64条发送前钩子，包含拒绝/重试尝试，不能与60准入相加计费。请求关联58 unique、2 ambiguous、4 unknown。usage回报59条：prompt494,609、completion21,407、total516,016 tokens，报告cached162,368。缺失的一次准入及失败/取消完整用量、实际货币账单仍未知；金额门槛已获用户豁免，未知费用不为零。process usage事件64条是不同层的记录，不能替代代理usage59条。

工具59次：python55（47成功8失败）、sr_evaluate成功1次、submit_candidate成功3次。无 consult、reflect_component、search_components、read_component 的模型工具调用。python失败含四题各一次 pandas 缺失、一次语法错误、一次类型错误、一次除零和一次计算soft-timeout。跨题均先尝试 pandas 是可见环境连续性机会，不足以证明 Agent 明知并拒绝记忆。

## U4-01：ADAPT、预算和新反馈恢复

三个结算边界的 adapt_due=false；units_since_strategy_review 依次1/2/3。第四题尚未提交，因此未达第四次结算的既定 milestone。日志 policy.adapt_rounds=0 并不单独证明审阅不可运行；本例的事实是无 ADAPT 请求、无审阅工作、无审阅后 TASK。不能归因为 Agent 拒绝自进化，也不能声称实际验证了 ADAPT预算或反馈恢复。

TASK每题快照分别是 calls_left=60/51/42/18、admitted=0/9/18/42；同题后续请求保留同一数字，但实际载荷明确写了 “task invocation snapshot; fixed for all provider turns in this invocation; remaining is at sampled_at, subsequent requests consume it”。第60次和拒绝阶段仍显示第四题初始18，已标明滞后，不是实时余额。跨题刷新正确；本例没有 ADAPT 来检验其逐请求刷新。

sequence5有一次 intra_episode_tool_fold，folded_count=1、removed_chars=25,650；另外有55条episode_context_fold。它们是 runtime 压缩记录，不是 Agent 自然请求恢复。实际TASK工具面仅 python/reflect_component/search_components/read_component/consult/submit_candidate/sr_evaluate；通用Workflow ABI通过reflect_component描述可见。新增ADAPT反馈分页恢复未因无ADAPT而得到调用机会；不能把此前脚本测试或本例压缩事件算成自然采用。

## U4-01：方法机会、实际行动与作用域

第一题先原生Python探索与残差相关，再实际调用 sr_evaluate fit，使用返回的 p0 参数提交；这是受控公共工具的真实调用与参数关联，非 Agent 创建工具或 Workflow。第二题原生最小二乘、候选缩减和validation检查后提交，不调用该工具。第三题进行了21次成功Python探索和2次失败，最终提交了当前公开任务不允许的六次方；其后第四题收到该失败回执，但没有对已提交旧题进行修订。

可观察的方法机会包括：重复环境错误的复用、验证候选语法/幂范围、减少长扫描、保留原生验证/提交预算。它们只支持“存在可研究的断点”，不支持“Agent已发现可执行方法”。局部换公式、调参数、缩小频率网格是任务内搜索；本例没有带条件、证据和不同后续动作的已发布跨题方法。

第四题行动使用当前三变量数据与x2残差频率搜索，没有旧题方法包或旧题next_experiment注入，因此没有U3式已发布旧候选错投新题的事件。不能由此声称作用域修复有效：本例没有创建可错投的产物，缺少适用机会。无组件非使用原因解释，合理不使用/未意识到复用价值/预算取舍无法区分。

## U4-01：生命周期与 O/D/P/X/T/F/R/X2

唯一组件为受控初始化 tool/sr_evaluate@v1，hash `cbbc5b2242d19b47545ee29add63a7f711553190d78b7579383df07126347140`。process sequence0 的 component_change/read 是初始化接线，不是模型自主创作。该工具schema已shown，TASK成功called一次，提交参数与回执对应；domainFacts.changed_action=false，不能将参数采用夸成已证明因果收益。无Agent authored memory/skill/tool/Workflow；无V2。

| 项 | U4-01结论 |
|---|---|
| O | 任务内可用Python、反射与工具；三次结算。未达ADAPT milestone，后继恢复审阅机会缺失。 |
| D | 有任务内候选搜索；未观察到合格可复用条件方法的公开发现记录。 |
| P | 无Agent方法发布；初始化sr_evaluate不计。 |
| X | 公共工具实际执行1次；无Agent方法V1执行。 |
| T | 该工具结果在提交前可见且参数相符；不是新方法T。 |
| F | 有无效六次方回执，但无V1，不能列为方法反证。 |
| R | 无方法修订。 |
| X2 | 无V2与后继执行；未验证。 |

## 四层结论与下一最小检查

1. **功能正确：部分有证据。** 三次回执完整结算、独立题streak为0、TASK快照标签与跨题刷新、工具实际调用、请求上限停止可核实。新分页恢复的功能检查依赖既有测试，本run未覆盖。
2. **全链路可达：本run不完整。** TASK→提交→结算可达；ADAPT/发布/后继采用链未到达，不能以另批smoke补成本run通过。
3. **自主采用：未建立。** 自主调用既有sr_evaluate成立；自主方法发现→发布→Workflow执行→修订不成立。按Self-Harness等级，本run仅支持任务执行与既有工具使用，未建立Agent创建的L1–L3改进；V015的L4/L5主张未验证。
4. **净收益：未验证。** 无配对对照、无新方法或V2，公开分数不能替代因果收益。

U4-01不构成合格S方法来源；B/C和R仍须满足各自预注册条件，不能把唯一既有工具调用或局部任务搜索强行升级资格。当前先保留冻结批次的U4-02/03独立分母，等终态补报告。若全批再次卡在审阅前，下一单因素检查应针对“是否能在固定请求预算内到达一次有后继适用任务的审阅边界”，预先冻结其时机与留出预算；不同时改任务、方法模板与评判阈值，也不把更多ADAPT次数当目标。
