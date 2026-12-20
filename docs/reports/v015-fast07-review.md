# fast07 独立公开证据审阅（终态）

运行 `/opt/v015/fast-diagnostic-07/runs/S`，主693c395、source/runtime15，独立空会话，17:27:52截止。只读公开过滤请求/行动/组件/回执，不读session、隐藏推理或私有真值；不向TASK反馈其他批答案。原三贡献同session验收，和并行05/06不拼链、不比较速度。独立开发Agent审阅，不代表双人一致。

## 首结算：客观调用事实曝光，但审阅无行为

首题submit call_2b5929e38b684da88ff936a0提交 `p0*x0 + p1*x0*x1`、参数1.274/.691，decision只声称训练拟合，不虚称sr_evaluate。boundary2 engineering首请求实际settled_tool_calls为input1 observed5：Python4（3成功1失败）、submit1。coverage明确仅观察到的process、日志完整性未知、absence不证明无调用/无Python内等价检查、工具success不等于plan执行。

同请求含恢复指针 process/type=tool/input_sequence1/raw=true。首ADAPT请求返回502 upstream_unreachable:TimeoutError，finish incomplete、无mutation，故只有曝光证据，不能从首审阅判断模型是否理解分母或选择使用事实。

## input3自然工具使用（历史时点）

call_a715c5d9b1b34c0f8d9a865c调用sr_evaluate fit，却传parameters而非initial，收到缺initial错误；下一call_632b2db751ba4384801aa36f自主改initial对象成功，得到训练NMSE.00041137398595230865和参数。这是公开错误→参数修订→实际成功执行，不是开发者提示或记忆修订。当时尚未第二提交；后续第二结算事实见下节。

## 第二结算及dual：分母完整，fit/score仍混淆

input3经主Python频率/phase搜索、harmonic残差诊断与局部搜索，最终提交 `p0*sin(p1*x0)+p2*x1²`、参数1.087/1.237/.564（call_a48bf2ed5d464ce3b10887d7），receipt4 NMSE0。这个最终式来自后续Python局部搜索，并非sr_evaluate较早成功fit的 `p0*sin(x0)+p1*sin(2*x0)+p2*x1²` 输出；不能把首次fit修参成功扩大为最终候选经工具validation。

boundary4两pass实际收到相同settled_tool_calls：observed22=Python19（16成功3失败）+sr_evaluate2（1成功1失败）+submit1。首审阅失败没有生成旧pin，因此recent_experiments缺失合理，本边界无旧计划执行验收对象。

engineering自然恢复精确提交/public历史，承认score0是最优、sr_evaluate有1错误；发布skill/sr_stream_pipeline@v1。它把真实basis/残差/局部搜索经验写成程序性步骤，是方法总结；但称 `sr_evaluate validation with explicit initial params` 混合fit与validation。strategy主动raw翻页后，round3实际请求已有成功工具完整args：operation=fit、split=train；result也明确train.nmse=.00041137。其后v2仍写 `Validate with sr_evaluate (operation fit/score; provide initial...)`，没有区分训练拟合与validation检查，故语义混淆不再可归因字段不可见；不能靠再加日志自动修正它。

strategy v2新增coarse grid之后必须fine local search，依据真实1.25→1.237局部精化，支持方法修订内容；不能因局部工具归因错误判所有方法无效。

## skill激活条件、真实曝光及TASK采用边界

when=phase==SR是合法条件：语法验证允许自由命名phase，实际匹配按WorldState值。当前phase EXPLORE不匹配，故不自动挂正文；eligible skill仍索引 `[on-demand:read_component]`，read_component不要求when命中，Agent可主动读。不能由开发者代改条件或强制采用。

input5首实际请求确实含v2组件身份/hash8833f4bacc769be7cda239f53b413d8758547389a23c0004b5971dfe8d1f95ba和on-demand索引，没有正文。完整pin要求下一实例verbatim使用v2并记录偏离点，假设不修改即可泛化，falsifier给出非可分/非sin结构可能卡step2。publication与索引exposure成立；截至首三工具TASK未read skill，不把strategy自己read v1算TASK采用。

TASK先pandas失败，再猜/workspace路径失败，随后getcwd/listdir恢复目录。第二调用numpy导入成功，因此v2“pandas/numpy unavailable”中的numpy部分无事实支持。此错误不由开发者改写，继续观察Agent是否自主纠正。


## input5：真实后继搜索和独立 validation，不能据此推定 skill 采用

strategy v2原文第1步是 `Load train.csv via csv module (pandas/numpy unavailable — pure stdlib).`；这是Agent推断，不是环境合同。input5 `call_5467800d72514aa184d134b9`使用numpy的column_stack/lstsq并读取512训练/256验证行成功，反驳numpy不可用；技能正文当时没有进入TASK，仅索引及pin曝光，因此不将TASK选择numpy因果归给这个错误方法。

本题公开程序先做特征库与400×400频率搜索，遇CellTimeout后缩至120×120；残差相关检验识别x0*cos(2*x1)，继而尝试谐波及嵌套假设。`call_c339dda877f54817b57d8ff3`得到谐波训练MSE1.33238e-7；`call_3a4aeca7693749e89853df51`显式比较假设A/B，后续结果未支持把目标简单视为前题加性sin。这个分支来自当题观测，属于真实计算与选择改变，但不是隔离consult，也未证明skill造成行为。

`call_8e20a1c6ab314abab29141e1`以operation=score/split=train检查近似式，NMSE8.863134556121442e-7；`call_7368a674009b42d1a19b9bd7`再细化频率1.466→1.4665及系数；`call_118bd4eb6e9348b995bc4f10`明确operation=score/split=validation，对精确写出的新表达式返回NMSE7.461676150987411e-7、points256。故训练搜索→工具反馈→细化→validation真实到达，不能把前题fit混淆掩盖本题实际score成功。具体最终submit及新审阅仍须另核，validation成功也不等于verbatim v2采用。

### 公开证据位置

以上行动均来自同运行 `harness_pi/process-evidence.jsonl` 的actor=task/type=tool，以input_sequence和call_id精确定位；审阅原文来自 `harness_pi/adapt-requests.jsonl` boundary4 engineering/strategy的公开请求。实际身份及on-demand正文边界来自 `harness_pi/task-requests.jsonl` input5。未读取session或私有评分。


## 第三结算及终态：计划被主动取代，未形成方法再修订

提交 `call_dda025d935d941b7a4b7cb87` 的expression与`call_118bd4eb6e9348b995bc4f10` validation payload的expression逐字一致，实际candidate.parameters为空对象；公开receipt6复算NMSE同为7.461676150987411e-7、complexity56。Agent原话明确 `Supersedes pinned exp@4 plan (pipeline step 2 diverged from separable-additive; resolved by finding multiplicative x0 structure)`。这是对旧计划的另法替代说明，不能视作verbatim v2执行。TASK没有read_component；其知道pin所述计划且声明偏离，不足以证明看到技能完整步骤，更不足以证明该技能引起搜索。

boundary6 engineering round1、round2实际请求都含完整recent_experiments：verbatim test、无修改泛化hypothesis、expected、非可分反证falsifier、上述submitter原话和客观receipt，关键后缀未丢；`resolved`只表示客观任务回执已关联，不证明计划执行或泛化假设成立。settled_tool_calls实际分母24=Python21（18成功3失败）+sr_evaluate2（2成功）+submit1，另附coverage及恢复指针。模型首轮主动读public receipt和skill v2全文，第二请求已接到这些工具回传；之后没有新反射发布、finish或strategy请求。故只能说完整事实与旧技能已到下一审阅，未观察到审阅如何最终判断反证、修订或维持。不能把超时造成的缺失视为拒绝修订。

`run_meta.json`终态status=incomplete，error为 `TimeoutError: timed out waiting for Pi RPC response to 'prompt'`。公开记录不能区分此次等待错误的上游/代理/传输具体归属；不能归给Agent主动退出。没有input7，v2进一步修订后迁移亦无机会。

## 全部分母、生命周期与成本

| 实际input_sequence | 原始tool记录/唯一call_id | Python成功/失败 | sr_evaluate成功/失败 | submit | 公开结算 |
|---|---:|---:|---:|---:|---|
| 1 | 5/5 | 3/1 | 0/0 | 1 | receipt2 NMSE0 |
| 3 | 22/22 | 16/3 | 1/1 | 1 | receipt4 NMSE0 |
| 5 | 24/24 | 18/3 | 2/0 | 1 | receipt6 NMSE7.461676150987411e-7 |
| 合计 | 51/51 | 37/7 | 3/1 | 3 | 3提交/3评分计数 |

TASK请求证据54条，分布input1=5、input3=25、input5=24；工具数不等于provider请求数，失败流/重试亦可能消耗请求。ADAPT请求12条：boundary2 engineering1；boundary4 engineering3/strategy6；boundary6 engineering2。process usage TASK54/ADAPT12，代理cost.calls66、rejected0；这些是不同口径，不相加。proxy usage实际61条，prompt493,600、completion21,904、total515,504，cached199,296已含在prompt。缺失的失败/取消/在途usage对账未知，actual_billed_usd与reserved_upper_bound_usd均null，不能填零。未检查私有评分数值。

组件生命周期：初始sr_evaluate@v1来自公开任务初始化，不计自主方法发现；真实ADAPT定义sr_stream_pipeline@v1、同boundary4改v2各1次。TASK无skill read、无新tool/Workflow/consult/python_probe；ADAPT读skill不等于TASK采用。v1→v2发生在同次审阅，增加了具体local search经验，但不是跨后继反证驱动的V2，更不是L5执行版本。原8计划只实际到3输入，余5未到达；不得将其记作5次拒用或成功机会。

## 原三贡献与06逐项证据

原目标保持：自进化内核；科学方法进入后继实验/程序/决策及可执行编排；父ReAct与隔离CodeAct研究执行/回传/父决策协同。L4及程序性方法的部分证据应保留，不将第二贡献只缩为Workflow；也不能用主环Python代替第三贡献。

| 06项 | fast07同session判定 |
|---|---|
| O 机会 | boundary4后input5有新实例、公开数据/工具、预算；真实发生搜索、偏离与validation。boundary6有取得旧规则/回执的审阅机会，随后等待超时；无input7。 |
| D 发现 | 有可复用feature library、结构诊断、coarse→fine规则的自主总结，依据公开前题程序；部分fit/score与numpy陈述失真，不能将“proven”当验证事实。不是仅拟合常数就计方法发现。 |
| P 发布 | skill v1/v2真实反射发布，v2哈希8833f4bacc769be7cda239f53b413d8758547389a23c0004b5971dfe8d1f95ba成立；类别为L3 skill，策略track标签不自动变成L4/L5。 |
| X 执行 | input5实际程序搜索及score成功；该版本when不命中且TASK未read，只有索引/pin，不能证明该skill版本绑定后的具体分支执行。L5 Workflow未发生。 |
| T 采用 | 当题score/train→细化→score/validation→一致提交的局部工具反馈采用成立；技能导致改变仅相关/未知，不能以validation倒推方法采用。 |
| F 反证 | 当题乘性结构及submitter声明与“verbatim、不修改泛化”冲突，完整投影到boundary6并取回skill；反驳的是泛化假设，不是说所有coarse→fine或特征库步骤无效。numpy可用是另一个公开反例。 |
| R 修订 | 有boundary4同次经验增补；boundary6没有依据新反证发布方法修订，临时主TASK绕过不计R通过。 |
| X2 再生效 | 未验证；没有反证后方法V2，亦无后继input7机会。 |

功能正确层：新settled_tool_calls真实按题精确曝光、两pass boundary4一致、boundary6首pass完整计划/原话/回执与分母可见；真实恢复接口与公开工具调用到达。全链可达层：TASK→结算→ADAPT→发布→下一题索引/pin→实际行动→新结算→审阅取回已到；未形成可执行方法V1→F→V2→X2，研究子路径未被自然调用。自主采用层：方法总结/发布与局部工具反馈使用成立，完整方法采用及隔离协同未验证。净收益层：无预注册配对和独立普通运行，且是放宽预算快速诊断，未验证；不满足仅据本S启动成功B/C或R的资格。

下一可验证观察应保持原目标：在固定新会话和预算下观察Agent是否自主准确识别新题反证、修订可复用条件/分支，并在再下一实例读取/绑定使用；同时保留合理不使用隔离consult的机会与实际描述/成本。已有完整fit args和完整M1仍出现语义混淆，不建议以扩日志或强制score/read/consult来制造通过。应将本次“计划主动被替代、具体计算反馈有效、持久方法后继采用尚未证明”作为真实结果，不拼接05/06的成功段。
