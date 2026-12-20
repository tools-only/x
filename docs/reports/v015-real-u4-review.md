# 独立公开证据审阅：real-u4 三运行计划

## 审阅边界与版本

独立开发 Agent 审阅，非双人一致。仅在 U4-01 的 run_meta 终态存在后读取过滤的 TASK 请求、process-evidence、events、public-events、调度、history、组件身份和 usage；未读取 session、隐藏推理、私有 truth、生成器或 final-scores。未向运行 Agent 反馈，也未改动冻结运行。U4-02/03 在本次更新中未读取，后续必须等各自终态再补。

计划：`/opt/v015/real-u4-plan.json`；U4-01：`/opt/v015/real-u4-01/runs/U`。计划登记 source commit 为 c85bdfdf9401d248ddf48ac4988da25c70b95c38，包含父侧所述 0baa4f9 修复；实际冻结树 digest 为 `f1731a6abe5fdb8b79fad56229bad1ce6f91912ab7542ab6986f786165e1fde8`，runtime-real-05。真实 az/glm-5.3-flash，thinking=low；各运行独立空方法会话，不能继承旧 S/U 成果。

## 持续分母

| 运行 | 本次更新的状态 | 实际输入 / 计划题 | 提交 | ADAPT | Agent 方法发布 |
|---|---|---:|---:|---:|---:|
| U4-01 | incomplete，error=null，终态已审阅 | 4 / 8 | 3 | 0 | 0 |
| U4-02 | incomplete，error=null，终态已审阅 | 5 / 8 | 4 | 1（4轮，未完整结束） | 1 memory |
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


## U4-02 独立续审：有自然证据查询与记忆发布，无执行方法

仅在 `/opt/v015/real-u4-02/runs/U/run_meta.json` 终态后审阅同样的公开边界；未读 U4-03。冻结 digest 与 U4-01 相同。当前已审两运行共9输入、7提交，完整计划仍为三运行24题。

### TASK、结算和成本

五次输入 sequence1/3/5/7/9，四次提交累计准入4/25/45/53；公开 validation NMSE 为0、1.129899e-6、0.0010485484、0。第五题未提交。四个独立题回执均完整关闭，progress_comparable=false、streak0。第四结算 sequence8 仅 milestone 触发 engineering_l1_l3 ADAPT。原生 TASK python52次（41成功11失败）、提交4次，无 sr_evaluate 调用、无 consult。前四题各自首调用均尝试缺失的 pandas。

60准入、4拒绝；usage60条，prompt394,135、completion18,856、total412,991 tokens，cached160,960。60 TASK钩子加4 ADAPT钩子含拒绝尝试，不能相加作为准入。关联56 unique、4 unknown；最终余0请求、0在途，墙钟余665.62秒。实际货币账单及usage完整计费口径未知，不将其填零。停止是请求额度耗尽；incomplete/error=null不代表八题完成。

### ADAPT 首次机会与自然反馈查询

首次ADAPT尚余7请求（已准入53/60），四轮实际快照逐次7/6/5/4，标签均为ADAPT request snapshot，约43.7秒。第四轮保存memory成功，但review_finding参数使用id而不满足工具实际所需标识，回执 `finding needs an identifier and statement`；随后round_budget结束，decision=incomplete，没有显式finish。该schema错误不应被解释成已关闭审阅问题。ADAPT后剩3次准入机会。

本次确实由模型自然调用read_process_evidence四次，而非开发脚本恢复：

| 轮次 | 请求 | 实际公开返回与下一步 |
|---|---|---|
| 1 | process，from_tail=true，limit20 | total158但returned1，只得到当前ADAPT usage，next_offset=1；未继续该分页游标。 |
| 2 | process，input_sequence=6，limit8 | total0。第三题工具实际属输入sequence5，6是结算边界；不能说成功恢复第三题工具证据。 |
| 2 | checks，from_tail=true，limit10 | 返回四条调度边界，含milestone；这证实看到调度，不是方法执行回执。 |
| 3 | findings，limit10 | total0。 |

这是自然发现/调用证据接口的真实可达证据，也暴露取证未命中的实际链路。未使用字符游标/精确Workflow身份查询，无Workflow记录可恢复，因此不验证大记录完整恢复或Workflow因果证据。首次尾查询只拿到自身usage、第二次筛到不存在工具的结算sequence，属于可定位的取证质量断点；仅凭本run不能把所有未取到证据都归工具错误，也不能称反馈恢复完整成功。

ADAPT另主动读取公开public_eval.py，首次返回截断后用start_line105/end_line216补读，看到语法、NMSE及fit_constants限制。此文件是公开评分工具，不是私有truth/生成器。

### 发布、真实后继行动与作用域

ADAPT发布 memory/sr_task_kernel_notes@v1，hash `c1b083bf2f8135253f951192ac6963c7dd0382c170c8ea18e5f91b39c71568f3`。内容归纳无pandas、用np.loadtxt读取CSV、变量/参数/函数/幂和节点限制、fit_constants参数精确匹配及执行预算，并建议先核实零score语义再怀疑评估器。该记忆是可跨题应用的环境与接口说明，没有固定旧题表达式或旧题数据路径；后继第五题二维，未观察到U3旧三变量候选错投。其score说明把score和NMSE表述混在一起；本批score实际为负NMSE，零值疑问未形成受控检查或已关闭finding。不能把记忆声明当工具正确性证明。

sequence9有component_exposure/injection，实际七条TASK发送前请求均含完整记忆内容。随后模型第一操作直接使用np.loadtxt读取当前第五题train/validation，无pandas；两次成功Python拟合后第三次因训练512行与验证256行拼接错误失败，随后额度用尽、无提交。

该行动与记忆推荐相符，但此前每题pandas失败后已经使用numpy，模型也有原生任务上下文，因此只能判“记忆实际交付，后继行为相符”，不能确认因记忆改变行动或减少请求。后继无拟合工具、无语法门控执行，没有机会检验记忆全部条款。无Agent tool、skill、Workflow、V2，也无next_experiment提交或已结算实验比较。唯一既有sr_evaluate仍是初始化组件，本运行未调用。

### O/D/P/X/T/F/R/X2 与四层

| 项 | U4-02结论 |
|---|---|
| O | 第四结算触发真实审阅，余7请求；保存后第五题尚余3次准入，存在有限适用机会。 |
| D | 自主归纳环境/接口约束，有可复用经验；未形成可执行分支方法或完整方法发现资格。 |
| P | memory实际发布v1，Agent所有权成立；非Workflow方法发布。 |
| X | 自然查询证据接口、读公开代码成立；后继用np.loadtxt与记忆相符，无V1执行方法。 |
| T | 证据返回实际进入后续ADAPT请求；记忆实际进入第五题TASK载荷；不能将空查询算恢复事实。 |
| F | 未观察到发布后针对该方法的合格新反证；第五题数组错误不直接反驳该记忆条款。 |
| R | 无方法V2或实质性修订。 |
| X2 | 不存在V2后继执行；未验证。 |

功能层：预算逐ADAPT请求刷新、结算、自然证据查询、memory发布/注入可核实。全链路层：TASK→ADAPT→保存→后继TASK可达，但审阅round_budget未完整结束，证据恢复命中不足。自主采用层：自然工具选择和环境记忆创作成立，后继语义采用只有关联；没有可执行方法/Workflow采用。净收益层：无匹配对照，未验证；L4/L5方法进化主张仍未建立。

U4-02不构成预注册的合格S来源，也没有R所需V1→反证→V2→新执行链。不能因为两道validation零误差而倒推出方法发现或净收益。下一最小检查线索是自然证据查询的输入序号/结算序号混淆，以及尾页被当前usage占据；应在全批冻结运行结束后定位，不向正在运行U4-03反馈，也不同时强制方法模板与改变预算。
