# 独立公开证据审阅：real-s-04

## 身份、边界与运行事实

独立开发Agent只读审阅，非双人一致复核。仅读取终态后的过滤RPC、TASK/ADAPT请求、过程/组件事件、同步/调度回执、history与usage计量；未读session.jsonl、隐藏推理、truth或生成器，未向后续U Agent反馈。产物根：WSL `/opt/v015/real-s-04`。

真实az端点/glm-5.3-flash，thinking low，WSL Ubuntu root。manifest source_sha `7d02ec1c3b4cd27367ff887adb73a657794e819b`，冻结树摘要 `5daca1082ec057f520c2a4783275f00c0bca03508d84dab730efae9d57a93349`；不以当前Git HEAD代替实际冻结字节。新source-real-02/runtime-real-02与旧批分开。

8题计划，实际4输入、3提交，第4题未提交；run_meta=incomplete/error=null。全局40 admitted请求、1200秒上限；实际40 admitted、38 usage、4预算拒绝，TASK发送前40条、ADAPT请求4条。关联32 unique、4 ambiguous、4 unknown（关联文件分母与所有钩子请求并非同一集合）。已知usage prompt224,165/completion11,307 tokens。货币费用未知，不填零。终态公开429为model_call_budget_exhausted；另有两次upstream timeout 502，重试均计入资源。

## TASK与真实结算

31次TASK python（26成功、5失败），3次submit成功。累计提交代理请求数6、13、32。验证NMSE分别0、8.0349995e-5、1.341568e-33。局部任务表现不能替代8题完整覆盖或方法收益。

三个receipt均有episode_complete:true；orchestration-decisions sequence2/4/6明确记录cycle1/2/3及settlement=executed，units_since_strategy_review从1到2。sequence6触发no_progress并adapt_due=true，证明旧批receipt gate断点已经跨过。首次ADAPT在第3提交后、累计32请求时到达；这是实际观测，不再用第4题cadence猜测。

## ADAPT及关闭状态

真实strategy_l4_l5审阅4轮，与TASK相同模型。第1轮读取process与reviews，第2轮继续process，第3轮读取public及sr_evaluate组件，第4轮发布memory/sr_pipeline_recipe v1成功。随后review_finding失败，回执为finding needs an identifier and statement。未观察到finish_evolution调用，最终termination_reason=round_budget、decision=incomplete，committed_mutations保留reflect_component。发布成功与审阅完整完成必须分开。

memory正文提出csv/numpy加载、基函数相关性、少量候选、sr_evaluate fit/validation score、提交；还建议每次提交前调用sr_evaluate与verifyBeforeSubmit=true。后者是正文建议，未形成实际生效的control设置。正文声称前3题验证成功，但它所建议的sr_evaluate fit/score流程此前没有被调用验证，不应把这段自述认作已验证方法。关闭finding时声称no_progress来自context folding亦无充分公开因果证据，本报告不采纳该解释。

## 生命周期与ADAPT后TASK

- sr_evaluate v1为开发者受控初始化；ADAPT实际读取，TASK仍无具名调用，不能算自主创建。
- sr_pipeline_recipe v1是模型真实反射发布的memory。sequence7同时记录exposure与injection；TASK请求33至40均包含名称/正文，故Shown成立。injection日志intervention=true只表运行时注入，不代表外部指定方法，也不代表采用。
- 后继第4输入执行4次python：读取CSV、计算基函数关联、组合/最小二乘拟合。行为与memory前半相容，但与ADAPT前做法也相容；未调用其新建议的sr_evaluate、无验证提交。不能从相关性推出记忆改变了动作。
- 运行在第4题提交前预算终止；无方法修订、恢复或退休记录。

## O/D/P/X/T/F/R/X2

| 项 | 判断与证据 |
|---|---|
| O | 有：前3题重复加载/拟合/验证，审阅看到公开记录；发布后第4输入提供后继机会，但只剩全局约4次admitted请求。终止后的5–8题无机会。 |
| D | 部分候选/未通过完整资格：memory提出可复用步骤与新增评分建议，依据可追溯到公开任务记录和组件；但缺少明确条件分支及不同后续行动，且建议流程并未被前3题验证。不是合格可执行Workflow方法来源。 |
| P | memory发布通过：ADAPT真实reflect_component、v1接受；不是Workflow发布，不能用P(memory)替代L5版本化方法。 |
| X | 未验证：无Workflow、无同版本不同输入的分支执行与第二项检查。memory被注入不等于方法执行。 |
| T | 相关但未确证：第4题继续基函数/最小二乘，与旧策略相容；新增sr_evaluate未调用，无后继提交。 |
| F | 未建立：局部Python报错不等于已发布方法被反驳；未见发布后作者获得针对V1谓词/来源的反证。 |
| R | 无：未见V2或具体方法修订；review_finding失败不能算修订成功。 |
| X2 | 无V2及后续执行，未验证。 |

本次证明“自主写入可复用策略记忆并实际送达后继TASK”，不证明完整自主方法发现—执行—修订。合理不使用sr_evaluate原因仍未知，不把沉默解释为合理维持或拒绝。

## 四层与Self-Harness阶梯

| 层 | 结论 |
|---|---|
| 功能正确 | receipt结算/调度修复真实通过；memory发布/注入通过；review_finding调用失败和ADAPT轮数耗尽保留。 |
| 全链路可达 | TASK→receipt→ADAPT→memory发布→后继TASK注入真实到达；可执行方法分支/采用/修订链尚未到达。 |
| 自主采用 | 自主memory发布有证据；语义采用仅相关，完整方法采用未验证。 |
| 净收益 | 无匹配对照，未验证。记忆数量与3个候选质量不能替代净收益。 |

Self-Harness L0要求Agent-created tool成功调用，本次创建的是memory而非tool，故该阶梯L0仍未建立；不能与能力层L4/L5混淆。

## 下一检查

冻结U继续独立运行，不反馈本报告。审阅U时观察正常结算能否稳定到达ADAPT、是否剩有实际后继预算、发布后是否按新增规则行动。S04没有合格可执行分支方法及已确证采用链，不能直接作为宣称自主Workflow发现的正式B/C种子。若后续仅需降低ADAPT收尾负担，应另批单因素检验，不在本批追加轮数或追认成功。
