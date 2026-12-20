# 独立公开证据审阅：real-s-05

## 范围与身份

独立开发Agent终态后只读审阅，非双人一致复核。只读过滤TASK/ADAPT请求、公开过程事件、同步、history、usage及请求关联；没有读取session.jsonl、隐藏推理、私有truth、隐藏评分或生成器，没有向运行中U反馈。只新增本报告，不改源码或旧运行产物。根目录：WSL `/opt/v015/real-s-05/runs/S`。

实际source-real-03/runtime-real-03冻结树摘要 `a04795fd828cef2ad84efebd12254525548f77c8cf133b03634a34e2ceafbbcc`。父任务标识实现提交446f3c4；manifest另记source_sha `581559354f94c9266b56c2955cb7135792eb5f68`，不把Git字段等同完整运行字节身份。provider az/glm-5.3-flash、thinking low、WSL Ubuntu root。

## 分母、停止与资源

8题计划，5输入，4提交，第5无提交，后3题未进入。run_meta=incomplete/error=null。第1–4题在累计6、14、33、38次代理准入时提交，验证NMSE依次0.01981449、0、0、0。解题质量与方法进化分开报告。

上限40请求/1200秒；实际40 admitted、40条usage、5拒绝；TASK发送前42条、ADAPT请求3条。关联38 unique、4 unknown；关联并未覆盖所有不同采集面，不能强行合并。usage已报告prompt218,234、completion10,674 tokens；可能缺失败、取消或在途用量，不能把40条usage视为完整账单。实际费用、完整token/缓存计费成本未知，不填零。最终ADAPT遇429 model_call_budget_exhausted，后继TASK无剩余准入，停止不是正常完成8题。

## 07进展事实、预算和ABI核对

**进展。** 四份有效receipt均有progress_comparable:false、no_progress_streak:0。sync1–9全部streak0，units_since_strategy_review随四次结算到4；第四题sequence8只因milestone触发engineering_l1_l3审阅。没有跨题improved或伪no_progress触发。TASK公开请求中的WorldState也均为no_progress=0，修复行为与目标相符。

**预算。** ADAPT三份请求依次显示余量2、1、0，对应admitted38/39/40，并标明时间戳和next_request_included=false。发布后TASK第5题显示0，没有旧版仅计TASK的虚假余量。

TASK题内提示仍是题首快照：第1题请求1与6都显示40/0 admitted，第2题请求14仍显示34/6，第3题请求33仍显示26/14，第4题请求38显示7/33。它含sampled_at及next_request_included=false，不能据此声称每个TASK请求实时刷新；文字“admission snapshot before next request”容易被读成实时。题内余量滞后是保留缺口，ADAPT后刷新已证明。

**ABI。** 42份TASK请求和3份ADAPT请求均可定位workflow-ts-v1、solveStep、afterSettle、ctx.runTool说明；说明实际送达。没有可执行Workflow尝试/编译失败/发布/执行，故只能确认知道接口的材料已发送，不能推断模型理解或采用。说明额外token未有独立精确计量，不能用总token差异归因说明成本。

## TASK、ADAPT及生命周期

TASK有34次python（29成功5失败）、4次提交；没有具名sr_evaluate、Agent工具或Workflow调用。共享Python临时代码参与真实拟合。

首次ADAPT在第4提交累计38请求后开始，只有2次剩余准入；第一轮读process/checks，第二轮upsert memory/kernel_no_pandas v1成功，正文称kernel无pandas、改用numpy并在多步分析前验证import。第三次请求预算429，decision=incomplete/error，未finish_evolution。发布被提交保留，不能因未收尾抹去，也不能声称完整审阅完成。

后继第5输入sequence9记录memory injection，TASK请求39–42中能定位该记忆。但这些请求均在总余量0时被拒绝，没有后继python/提交/公开采用动作。因而Created→Shown成立，Called/Covered未建立；不是Agent合理不使用或拒用，而是发布后没有付费执行机会。

初始化sr_evaluate仍是开发者受控服务，不计自主创建。memory记录环境约束，有公开ModuleNotFoundError依据，但它不是求解方法的条件分支/检查规则，也不是L4/L5方法创新实例。

## O/D/P/X/T/F/R/X2

| 项 | 结论 |
|---|---|
| O | 前4题有重复加载/拟合及环境错误的普通机会，ADAPT有阅读/发布机会；发布后第5题虽有input但剩余准入0，不具可执行后继机会。 |
| D | 发现并保存pandas缺失这一环境事实；未发现合格可复用实验判据或可执行分支方法。 |
| P | memory v1模型真实反射接受；不是Workflow发布。 |
| X | 无可执行方法版本，未验证。 |
| T | 记忆送达，但预算0且无后继行动；未验证，不把展示计采用。 |
| F | pandas错误先于记忆，是事实依据；没有已执行V1遭到的新反证。 |
| R | 无V2或实质方法修订。 |
| X2 | 无V2且无可执行后继预算，未验证。 |

## 四层验收与S资格

功能正确：独立题进展、真实结算/里程碑、ADAPT逐请求预算与memory发布/注入有证据；TASK题内资源投影仍滞后。全链路：TASK→结算→ADAPT→memory→后继请求可达，方法执行/采用/修订链未到达。自主采用：只有环境记忆自主保存，语义使用未验证。净收益：无对照，不能由3个零误差候选或新增说明宣称收益。无Agent-created tool成功使用，Self-Harness L0未建立。

**S不合格。** 无合格方法条件、Workflow、分支执行或TASK采用；不能启动依赖该S来源的正式B/C，也不能从后续U事后挑选样例替换S。R同样无V1→F→V2条件。

下一最小检查是先记录当前正常里程碑到达时剩余请求的结构性约束（本次2），并修正TASK题内预算快照的明确陈旧语义或实时刷新接线；两者应单因素分批，不给Agent方法答案、不改变成功定义、不延长本批预算。

### TASK预算说明勘误

S05的TASK题内提示虽然包含时间戳，但没有明确标注“题首/本次invocation固定”，不能视为已充分告知陈旧范围。公开分段是#1–6=40/0、#7–14=34/6、#15–33=26/14、#34–38=7/33；ADAPT则为2/38、1/39、0/40逐请求刷新。旧的一请求一题scripted smoke掩盖了多请求问题，应归工程说明缺陷，不归模型预算判断能力。后续修复必须另批记录。
