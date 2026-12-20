# V0.1.5 快速核心闭环独立公开审阅

## 范围

独立开发Agent审阅，非双人一致。仅读取 `/opt/v015/fast-diagnostic-01/runs/S` 的公开 process-evidence、events、public-events、history、组件、请求与预算；不读 session、隐藏推理、private truth 或 final-scores，不反馈运行模型。fast01由 source/runtime08、主 aaed7d9 启动；fast02与fast03终态亦在本报告内，以下按时序保留观察。

## fast01 已观察的两结算链

首题 input1：7次模型请求后提交 `1.274*x0 + 0.691*x0*x1`，validation NMSE=0、complexity=9。初始化 `sr_evaluate@v1` 是受控组件，不计自主创建。首结算 milestone 进入 engineering ADAPT；自然读取公开 process/list workspace 后发生 SSE `Stream ended without finish_reason`，ADAPT error/incomplete，无 mutation。这是流完整性错误，公开证据无法区分上游、传输或代理原因，不能解释为Agent拒绝研究。

第二题先尝试 pandas（环境不可用），随后使用 csv/numpy 探索候选。首次 `sr_evaluate fit` 误传 parameters，返回 `provide at least one initial...`；接着传数组得到 `parameters must be an object`；再传带多余p3的对象得到精确参数名错误；最后删除p3成功拟合，训练NMSE=0。Agent据公开错误回执修正调用，属于工具合同学习，不是V2方法。成功提交 `p0*sin(p1*x0)+p2*x1**2`，validation NMSE=0、complexity=12。

第二结算触发engineering ADAPT：读取process/findings/public、读取 `sr_evaluate` 与 `public_eval.py` 分页，发布 `memory/sr_eval_usage@v1`（hash `ca10ed799799d07004eebc3b12bb33901b737a6f35ae3fe1b9001b93bf858d66`），并pin `exp@4`。memory进入下一input的公开请求和component injection。其正文准确记录部分API约束，但错误声称“两题均由fit再score达NMSE0”，而第一题没有sr_evaluate调用、第二题仅fit后提交且没有score调用；“Score/fit on validation”与fit仅train也混淆。因此该记忆不能作为已验证方法。

随后strategy_l4_l5审阅确实触发，首请求因 `502 upstream_unreachable: TimeoutError` error/incomplete、无mutation。L4/L5到达过但未完成，不是未触发。下一题首两次fit正确执行，随后继续numpy探索；截至fast01停止前超过pin的5-call预算目标，尚无validation score/提交，不能判实验反证或自主修订。

## 三项目标证据

1. **自进化kernel：部分链成立。** 真实反馈→Agent公开错误修正→ADAPT发布memory→下一input曝光并实际使用numpy/正确fit顺序成立；自主创建的是L2记忆，不是L4/L5方法；尚无该记忆导致收益的对照。
2. **L4科学方法→L5执行：未成立。** 观察和经验被总结为memory并pin，但pin实验没有在5次调用内完成预期validation验证；没有可执行Workflow、V2、反证后的方法修订或后继成功验证。
3. **ReAct+CodeAct研究环：未成立。** 所有公开计算均为主TASK Python/sr_evaluate；无consult、readonly_verify、python_probe或父环接收子研究回执后改变行动。

## 分层结论

功能与链路：组件发布、注入、工具回执、ADAPT调度和SSE尾部诊断可核实。自主采用：记忆曝光及后续行为相符，但因先前已有numpy替代行为，因果采用未知。净收益：没有配对对照、独立重复或完成pin后继，未验证。fast01不能启动B/C/R或宣称三项创新通过。

## 51e8bf6 修复独立评估

修复将SR `decision`作为可选公开说明保留在原action，runner拆分数学candidate和decision，只有candidate/parameters进入评分和哈希，receipt再以`hypothesis`保存原话；缺失decision保持None。该合同满足“记录但不裁决”的M1边界，不能把说明字段当执行真值。SSE代理转发已收字节，遇截断不合成finish；新增七类尾部测试覆盖完整、分片、无换行、断chunk及真正缺finish。

fast02与fast03终态已在本报告续写；新修复不等同真实收益。


## fast02 历史时点的公开轨迹（终态见后文）

独立空session，主51e8bf6、Linux4693f48e74155978f941ee03f68067b85e582db9，source/runtime09；15:55绝对截止。首题8次准入后提交线性最小二乘候选，validation0。decision原话确实进入receipt.hypothesis；评分candidate仍仅expression/parameters。首ADAPT自然读process及sr_evaluate源码，发布 `memory/python_env_constraints@v1`，三轮显式finish。

记忆声称“no pandas/scipy、numpy+stdlib only”。公共轨迹仅有pandas缺失，没有scipy尝试/错误，首TASK载荷没有scipy/numpy/stdlib环境声明；开发冻结指纹明确inner scipy1.11.4可用。故“no scipy”是无公开依据的泛化，不是已证实的环境合同；开发者未改Agent记忆、未提示纠正。

### M1有效真实负例：计划被主动另法取代

首ADAPT pin exp@2要求下一题对candidate调用fit并比较。第二题模型用原生numpy贪心特征+最小二乘提交，decision明确：`Pinned fit experiment superseded: direct lstsq already recovers parameters; submitting hand-fit values.`。该题没有sr_evaluate fit调用；validation NMSE1.2333796e-7。原话随receipt.hypothesis保存，experiment_resolved valid=true、improved=null；resolved只代表收到结算，不代表fit计划执行或假设成立。提交说明、实际tool记录及客观回执必须分开判。

第二engineering ADAPT读v1并发布v2，新增来自真实CellTimeoutError的轻量cell/分阶段/缓存经验，但保留no scipy错误。v2是L2记忆增补，不能称方法V2。显式finish后strategy_l4_l5 pass自然续行，读取process（包括offset4翻页）、public/checks、sr_evaluate组件，第5轮自主发布 `memory/sr_pipeline_strategy@v1`，layer=L4；第6轮显式finish并pin exp@4，要求下题执行greedy-whitelist+lstsq、可选sr_evaluate precheck。

L4正文“proven2/2”与handoff“sr_evaluate2uses0errors”均超出事实：前两题没有sr_evaluate工具执行，只有组件读取。其经验总结不等于有效因果证明。没有L5可执行Workflow。下一input5的L2v2与L4v1均实际注入，首动作读取当前二维数据；该时点后继执行/反证/修订尚未发生，终态范围见后文。所有计算仍在主TASK，无consult/python_probe，不能计研究协同。


### 已定位的runtime归因缺陷：源码读取被当成功使用

strategy/engineering boundary4的实际公开dossier.components报告 `tool/sr_evaluate@v1 shown:0 used:1 errors:0`。同时components/stats.json明确total.invocations=0、ok=0，只有reads。`kernel_runtime.ts` 的componentAttribution分支把component_read和successful bound_use统一递增used_explicit；`host_pi_compact_dossier.ts`再直接投影used。初始化read带TASK actor，故不受review过滤。这是确定runtime口径缺陷：工具源码读取不等于成功绑定调用。模型“2uses”的具体数字和成功性夸大仍是模型进一步推断，但不能把全部误归因解释为模型自行混淆，因为输入已含used1误导。后续修复不追溯改变fast02冻结语义。

第三题L4后继执行已看到：构造幂/三角/指数候选basis、逐候选numpy lstsq、greedy forward selection；多cell扩交互项，均主环Python。初始basis残差较大，增加interaction逐步降低；没有超时，但尚无validation precheck/提交。与L4方法内容对应的执行关联成立，不能因此说L5编排卸载或净收益成立。


## fast01/02终态与中止分母

fast01终态cancelled，外部engineering_fix_new_snapshot恢复metadata；两提交、三输入，代理最后快照46准入0拒绝。缓冲usage/transport未恢复，cost usage空列表代表未知，绝不能报告零tokens/零费用。TASK python28次（24成功4失败）、sr_evaluate6次（3成功3失败）、提交2；无consult/probe/Workflow，memory1。

fast02因归因确定缺陷改新快照而KeyboardInterrupt终止，status=incomplete；两提交、三输入，41准入0拒绝，usage36条可知prompt196,923/completion12,933；取消/在途等完整用量与金额未知。TASK python22次（20成功2失败）、提交2、sr_evaluate执行0；ADAPT三次显式finish、memory三次发布（L2v1、L2v2、L4v1）。后继第三题执行greedy basis、多cell扩展及切片诊断，无timeout、无validation/提交，未回到审阅，因此不能结算方法失败或V2。

fast01/02均为指定cadence快速诊断，并非普通U样本或B/C；中止不能作为模型自主放弃，亦不从已分配运行中剔除。两个快照及后续fast03不能拼成同一session的三创新成功闭环。


## fast03 最终独立审阅

运行 `/opt/v015/fast-diagnostic-03/runs/S`，source/runtime10、主bd088b1，冻结树digest `7d10424527723627f219f12ca0786fcffc9e459a2cf979e85c8d8198877de899`。真实az/glm-5.3-flash。最终status=incomplete，error=TimeoutError: timed out waiting for Pi agent turn；runner保留收尾窗口，最后预算快照0在途、墙钟余约44.92秒。没有请求额度耗尽：23/180准入、0拒绝，21条usage，已知prompt92,887/completion5,740/total98,627 tokens；未知取消/失败用量与实际费用不记零。三次输入、两次提交（累计6/16请求），validation NMSE0及1.229788075e-7；未读取隐藏评分内容。TASK发送前16条，关联16 unique；ADAPT发送前7条，不能将其再加至23准入。

### 归因修复真实通过，模型仍有矛盾自述

精确依据：`harness_pi/adapt-requests.jsonl` boundary_sequence2、engineering_l1_l3、round1的dossier.components为 `tool/sr_evaluate@v1 shown:0 used:0 errors:0`；boundary4的engineering/strategy round1亦保持used0。`components/stats.json`首审阅时reads1、invocations0、ok0；`process-evidence.jsonl`至终态没有sr_evaluate工具执行。源码读取和成功使用已正确分离，这一项真实修复通过。

同一首审阅round2却发布memory/sr_stream_lessons@v1（hash `bdec52db07a7f966432043d68dc5246be71ceb02753a904d9676076d0933c869`），正文称首题“verify NMSE=0 on validation via tool/sr_evaluate”。这与实际主环numpy验证不符；round3 finish note又明确tool stays on probation until actually used。故是公开记忆与handoff内部冲突；不能把它再归因于used0统计错误，更不能替Agent修成真实使用。

input3实际注入v1，模型用numpy feature-library、lstsq/subset/grid与本地validation，提交decision如实描述该计算；没有sr_evaluate precheck。experiment_resolved只结算公开回执。第二engineering审阅round2发布v2（hash `8325e4dcebd927fcdba705025420d644236bb2f7c88df859ce8832482beb8f1d`），加入subset pruning/refit步骤，round3却宣称hypothesis confirmed by receipt，未说明pin要求的sr_evaluate检查未执行。v2是L2记忆流程增补，不是经过反证修订的L4/L5方法V2。

### M1投影仍缺工程pass：明确下一断点

boundary4 engineering round1的实际dossier只有latest_receipt（包含提交方hypothesis原话与客观score），**没有exp@2、计划、recent_experiments或未执行警示**。因此该pass没有同时看到原计划与回执，不能把它的语义误判完全归模型。

同边界strategy round1则在l4_and_continuity.recent_experiments看到了：

`exp@2 [resolved] plan:Apply the recorded pipel…; submitter:Feature-library lstsq + …; receipt:executed valid score=-1.2297880750418746e-7`

该行区分计划、提交原话、客观回执，但两段强截断；因为有非空提交说明，不显示缺说明的unconfirmed提示。`receipt:executed`描述提交回执，并非计划已执行；目前没有直接写“计划确认”的runtime句。工程pass缺计划投影是确定工程缺口，strategy的语义混淆不能自动证明计划已执行。后续应将共享M1投影接到两个pass的同一事实位，明确resolved仅结算，不增加强制采用或runtime语义判断。本run没有热修该缺口，不宣称已修。

### 策略及后继机会

两个engineering审阅均3轮explicit_finish；boundary4 strategy_l4_l5真实开始，但首请求111.129秒后502 upstream_unreachable:TimeoutError，error/incomplete，无mutation。该传输失败不同于Agent主动不改。随后input5实际注入v2与exp@4，执行两次numpy数据读取/候选构造成功，未sr_evaluate验证、未提交便到等待超时；没有新回执，不可判方法反证或X2通过。

TASK python13次（11成功2失败）、提交2；无consult、python_probe、自创tool、skill、Workflow或L5执行。实际研究计算仍在主环，不属于第三项的隔离研究协同。

## 三创新与四层最终结论（原目标保持）

| 原创新目标 | 本轮支持 | 未建立的关键链 |
|---|---|---|
| 自进化kernel | 真实反馈、Agent memory发布/版本更新、后继输入实际注入及对应Python行动；归因口径修复真实验证 | 没有反证驱动的执行方法修订/退出及收益证明；不能将初始化工具算自主能力 |
| L4科学方法→L5执行 | fast02自然L4策略记忆发布并出现后继greedy程序；fast03有经验流程记忆增补 | 没有Agent可执行Workflow、方法V1→反证→实质V2→X2闭环；普通Python搜索不等于L5编排卸载 |
| ReAct主环+CodeAct研究环 | consult/readonly_verify/python_probe接线与真实bwrap stdin子程序诊断可用 | 三fast均没有自然consult/子程序回执→父行动→反馈链，不能用主环Python或scripted探针补足 |

**功能正确**：若干局部修复有真实证据，尤其decision→receipt原话、读取不计工具use；M1工程pass投影缺口仍未修。**全链可达**：TASK→结算→ADAPT→memory→后继TASK可达；策略传输失败和研究未选择保留未验证。**自主采用**：有经验记忆与对应后继行动，因果作用有限且夹杂错误总结；没有三目标同session完整协同。**净收益**：无B/C、无合格S/R、无匹配成本收益对照，未验证。三次固定诊断不能与旧U拼接成通过。

下一最小修复仅针对已证实的M1工程pass缺计划曝光：两个pass共享计划/提交原话/客观回执投影，保留无说明、主动替代与resolved负例，正确区分提交已执行与计划是否执行；随后冻结单一新快照验证真实输入及Agent后继行动。环境误泛化与记忆错误保持Agent可修，不能新增强制review、门禁或直接代写方法。后续仍须完成原三目标，不削弱为仅组件发布、读页成功或公式得分。
