# 独立公开证据审阅：real-u2-01..03

## 范围与身份

独立开发Agent审阅，非双人一致性复核。01/02仅在run_meta终态后读取已过滤RPC、TASK/ADAPT请求、公开过程/组件事件、同步/调度回执、history、实验结果和usage计量。未读session.jsonl、隐藏推理、truth或生成器；不向运行Agent反馈，不改冻结源码/runtime。03现已终态，本报告已补齐全部三次独立运行。

WSL根 `/opt/v015/real-u2-01`、`/opt/v015/real-u2-02`、`/opt/v015/real-u2-03`。真实az/glm-5.3-flash、thinking low、Ubuntu root，新快照摘要均为 `5daca1082ec057f520c2a4783275f00c0bca03508d84dab730efae9d57a93349`。每次60请求、1800秒、8题；金额豁免不代表费用为零，实际费用未知。

## 三运行分母与资源

| 运行 | 状态 | 输入/计划题 | 提交 | 代理admitted/usage/拒绝 | 首次ADAPT |
|---|---|---|---:|---|---|
| 01 | incomplete，request budget停止 | 5/8 | 4 | 60/60/5 | 第3提交后，累计48请求 |
| 02 | incomplete，request budget停止 | 5/8 | 4 | 60/58/4 | 第4提交后，累计46请求 |
| 03 | incomplete，request budget停止 | 5/8 | 4 | 60/60/4 | 第3提交后，累计45请求 |

总计划为3独立运行/24题，实际15输入、12提交；三次全部incomplete。01关联55 unique、4 unknown；02关联52 unique、4 ambiguous、4 unknown。关联条数不强行等同代理、TASK或ADAPT请求分母。02有2次公开upstream timeout 502；两次最终均出现model_call_budget_exhausted 429。

## U2-01：完整关闭的策略记忆发布，未证明采用

TASK有51次python（43成功8失败）、4次提交，累计提交请求7、30、48、59。验证NMSE为0、1.46486e-16、1.89810e-17、0。第5题无提交。

第3题后的sequence6真实ADAPT读取process/findings/reviews，第三轮发布memory/sr_workflow_recipes v1，第四轮finish_evolution成功；decision=evolved、termination=explicit_finish。它提出bin profiles、polynomial residuals、greedy feature组合、nonlinear LS与验证后提交，并自行安排next_experiment：在下一题按记忆执行，比较首次好拟合的调用/token负担。

第4题sequence7注入记忆；11份后续TASK请求包含记忆。后继TASK先再导入pandas失败，改csv/numpy后做基函数/乘积候选与最小二乘，6次python后提交，验证NMSE0。行为与部分recipe相容，但也是既有常用解题方式；“更少调用”同时被不同题难度混杂。没有可靠证据证明记忆改变了特定决策。

experiment-outcomes的exp@6记录resolved/valid/score0，但无submitted_hypothesis，且没有完成所要求的同口径调用/token比较；resolved不是“按计划执行”或假设成立。第4题后sequence8再次ADAPT读取证据与记忆，随后请求预算429，decision=incomplete/error，无新修改。第一次ADAPT的成功关闭与第二次不完整保留。

ADAPT声称sr_evaluate used once，但公开bound_use为空、无具名调用；不能仅凭审阅自述认定调用。初始化工具仍属开发者，不计Agent创建。

## U2-02：记忆后显式使用工具，但因果收益未知

TASK有40次python（35成功5失败）、4次提交；公开过程另有sr_evaluate成功20次、失败1次。提交累计请求7、16、40、46，验证NMSE为6.17419e-7、2.13234e-7、0.00585147、0。第5题无提交。

第4题后的sequence8真实ADAPT读取公开检查/过程/receipt、public_eval源码和sr_evaluate定义。第四轮发布memory/sr_playbook v1成功，随后round_budget/incomplete，无finish_evolution。内容是fit/score循环、候选函数族、残差相关性及参数名一致约束，并非版本化可执行Workflow。正文声称用sr_evaluate加载CSV与该工具实际接口不一致，不能照单验收为准确方法文档。

第5题sequence9注入记忆，14份后续TASK请求包含它。随后具名调用sr_evaluate fit多次，第一条以parameters代替initial失败，改为initial后成功，并遍历候选/精炼常数；bound_use记录确认真实绑定调用。相较此前无具名调用，这一后继行为与记忆强调fit接口相对应，支持“相关/可能采用”，但没有控制对照排除TASK自行发现接口；未完成第5提交，不能证明任务净收益。参数错误恢复是局部修复，不是memory V2。

## O/D/P/X/T/F/R/X2（逐运行）

| 项 | 01 | 02 | 03 |
|---|---|---|---|
| O | 前3题重复方法机会；发布后题4有预算，题5预算终止。 | 前4题重复机会；发布后题5有预算。 | 见下文03完整审阅。 |
| D | 自主总结可复用步骤，有公开成功轨迹依据；缺少条件—判别证据—不同分支的完整规则，未达合格L4/L5方法发现。 | 自主总结fit/score策略与参数约束，部分接口叙述不准确；非完整分支方法发现。 | 见下文03完整审阅。 |
| P | memory v1自主发布通过，第一次finish通过。 | memory v1自主发布通过，审阅incomplete仍保留修改。 | 见下文03完整审阅。 |
| X | 无可执行Workflow版本，未验证分支/第二检查。 | 无Workflow；工具调用真实，但不是所发布memory的程序执行证据。 | 见下文03完整审阅。 |
| T | 后继行动与旧策略相容，相关但未确证；实验resolved不替代语义采用。 | 后继新增具名fit调用有对应性，相关/可能采用；因果改变未确证。 | 见下文03完整审阅。 |
| F | 有Python错误，但无针对已发布方法的合格反证。 | initial参数错误是接口使用反例；未形成被作者接收并修订memory的完整证据。 | 见下文03完整审阅。 |
| R | 无V2，第二次ADAPT预算错误退出。 | 无V2，仅TASK修正参数。 | 见下文03完整审阅。 |
| X2 | 无V2，未验证。 | 无V2，未验证。 | 见下文03完整审阅。 |

## 生命周期、四层与结论（01/02暂定）

两次均有memory Created→Shown，01只支持相关使用，02有对应的新工具行动。无Agent创建工具或Workflow版本；sr_evaluate为受控服务，真实调用不能替代Agent-created tool条件，所以Self-Harness L0仍未建立。不能把memory名字含workflow当成Workflow。

功能层：结算/调度、真实ADAPT、记忆发布/注入均已到达；01显式收尾和再次错误退出、02轮数耗尽分别记录。全链路层：TASK→ADAPT→记忆→后继TASK成立，可执行方法→分支→反馈→V2链未到达。自主采用层：自主记忆总结成立，02语义对应较强但未证因果。净收益层：未验证，不把题间调用减少或不同运行分数当对照。

03终态后独立补齐如下；没有根据01/02给03提示或热改。两次尚无合格自主可执行方法来源，不能强制生成B/C方法包或把记忆调用相关性包装为完整方法进化。

## U2-03：发现提交选择问题并发布skill，未真正执行

5输入4提交，累计提交请求7、20、45、55；验证NMSE分别0、0、1.91825e-5、0。48次python（39成功9失败），无具名sr_evaluate调用。60 admitted、60usage、4拒绝；关联52 unique/4 unknown；TASK请求56、ADAPT请求8。终态incomplete，request预算停止。

首次ADAPT在第三题结算sequence6，累计45请求。前两轮读取过程、公开反馈和sr_evaluate。第三轮初次skill发布失败，memory/sr_heuristics_2d v1成功；第四轮去掉不支持字段后skill/sr_submit_gate v1成功，审阅round_budget/incomplete。失败后重发是schema兼容修复，原失败未形成有效版本，不算V1→V2方法修订。

skill提出：比较最优2–3候选，低残差者优先，再做validation score才提交；依据是第三题已有7.36249e-12的Fourier展开训练残差，却提交验证NMSE1.91825e-5的表达式。公开Python结果支持“有更低训练残差表示”的事实，但不支持“找到了精确闭式公式”：Fourier展开可能更复杂，训练残差与validation NMSE也非同一量。故这是有依据的问题发现候选，而非已证更优候选的结论。

发布后第四题有5次python（含重复pandas失败），普通拟合后提交成功；skill名称在11份后续请求可见，但无read_component(skill)、无实际skill调用/fit-race/validation复核链。因此Created→Shown成立，Called/Covered未建立；TASK没有明确执行其新提交规则。

第二次ADAPT在第四题后sequence8，创建新的memory/sr_heuristics_3d v1并显式finish成功，未改2D记忆或skill。它解释2D记忆尚未遇到新的2D验证机会，增加3D范围策略。第5输入注入3D记忆，5份请求可见，只有1次python读数据后预算终止，无提交。新增不同名称/范围的记忆不是V2；没有同一旧规则的反证→具体修订→新机会再生效链。

03的O成立（审阅前重复问题，发布后第4/5输入）；D有“候选选择门槛”局部正证据但含训练/验证混用和闭式过度判断；P为2 memory+1 skill接受；X未建立；T仅可见/相关；F是发布前提交选择问题，不是已发布V1被反驳；R/X2未建立。

## 全批汇总与资格决定

| 指标 | 01 | 02 | 03 | 合计 |
|---|---:|---:|---:|---:|
| admitted模型请求 | 60 | 60 | 60 | 180 |
| usage记录 | 60 | 58 | 60 | 178 |
| 预算拒绝 | 5 | 4 | 4 | 13 |
| TASK发送前请求 | 59 | 60 | 56 | 175 |
| ADAPT请求记录 | 6 | 4 | 8 | 18 |
| 输入/提交 | 5/4 | 5/4 | 5/4 | 15/12（计划24题） |
| ADAPT会话 | 2 | 1 | 2 | 5 |
| 显式finish成功/轮数耗尽/错误 | 1/0/1 | 0/1/0 | 1/1/0 | 2/2/1 |
| 自主memory发布 | 1 | 1 | 2 | 4 |
| 自主skill发布 | 0 | 0 | 1 | 1 |
| 自主tool/Workflow/V2 | 0/0/0 | 0/0/0 | 0/0/0 | 0/0/0 |
| python成功/失败 | 43/8 | 35/5 | 39/9 | 117/22 |
| 具名受控sr_evaluate成功/失败 | 0/0 | 20/1 | 0/0 | 20/1 |

代理180、175 TASK+18 ADAPT=193记录不可直接相加作费用；包含拒绝、失败、不同钩子覆盖。usage与独立关联仍存在未知项。全批关联159 unique、4 ambiguous、12 unknown；真实费用未核实，不填零。

3/3达到真实ADAPT、3/3自主发布并注入记忆，说明结算修复后可达性稳定；不是3/3完整方法进化。0/3自主可执行Workflow，0/3方法V2，0/3完整D/P/X/T/F/R/X2链；skill 1/3但未执行。不能把0个合格方法从分母删除。

**正式B/C不启动：** 预注册要求合格S来源及独立资格审阅。S04仅有memory，无合格可执行分支方法/确证TASK采用链，条件未满足。不得把U03较有趣的skill改称S、从U中事后挑成功来绕过来源约束。后续若研究问题改为“声明式提交门槛是否有用”，需另立新协议，不继承旧B/C标签。

**R不启动：** 没有已执行V1在真实新机会遭反证、Agent据此形成V2并有再机会的完整链。schema重发、不同范围新记忆、TASK参数纠错都不满足条件R。

## 下一最小机制检查建议

最近的真实断点是03发布了提交检查skill，但其when引用SUBMIT/VERIFY，实际没有read_component/执行证据；先单因素核验声明式skill的when与真实loop phase是否相交、索引内容是否足以让TASK按需读取。必要时仅修领域无关的“可用skill→实际合适调用点”接线，不预置SR方法、不强制使用、不增加奖励发布的指标。可证伪目标是Agent自己发布的检查，在下一个适用机会能被看见、主动读取并实际影响取证；若合理不使用，保留原因。

同时报告预算结构：首次ADAPT在45–48请求时才到达的两次运行，只剩12–15全局请求；再次审阅与TASK竞争预算。仅作为下一独立单因素候选，不在本批加额外轮次或把请求减少归因净收益。五个ADAPT有两个round_budget，说明收尾负担亦值得后续检查，但不能与skill调用点同时修改。
