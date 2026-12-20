# 独立公开证据审阅：real-s-03

## 审阅身份与范围

本报告由独立开发 Agent 只读审阅，不是双人一致性复核。没有修改运行源码、runtime 或提示，没有访问 session.jsonl、隐藏推理、私有 truth 或生成器；使用已过滤的 RPC、TASK 请求、过程证据、同步回执与外部评分结果。以下判断不反馈给正在运行的 U Agent。

产物：WSL Ubuntu root `/opt/v015/real-s-03`。主要证据位于 `runs/S/{run_meta.json,history.jsonl,cost.json,request-links.jsonl,rpc-events.jsonl,final-scores.jsonl}` 与 `runs/S/harness_pi/{task-requests.jsonl,process-evidence.jsonl,events.jsonl,sync-1..5.json}`。

## 运行事实与停止原因

- 真实 provider `https://az.gptplus5.com/v1`，model `glm-5.3-flash`，thinking 配置 low；Linux WSL root/bubblewrap。
- manifest 自报 source_sha `1109ed632d7d216407e89535fa4915dd30960b48`；实际冻结树摘要 `06879147ab5eddcd5abff10cef9748c17a738934689baa46c267e838fcce6da5`。Git HEAD 不是完整运行字节身份，不用当前主分支替代冻结摘要。
- 计划8题，实际公开输入3题，成功提交2题；第三题未提交，后5题未进入。上限40模型请求、1200秒；金额上限由用户明确豁免，价格及实际费用未知，不填零。
- 代理记录40次 admitted 尝试、37条 usage，另有4次拒绝。TASK 发送前钩子44条（含被代理拒绝的重试）。request-links 为34 unique、6 ambiguous、4 unknown，不能把44、40、37强行一一对应。
- 已报告usage合计 prompt 434,522、completion 12,823 tokens；未包括无usage的失败/在途未知部分。没有子Agent或ADAPT请求的正证据。usage中的reasoning token数量仅作计量，不读取内容。
- 终止公开错误为429 `model_call_budget_exhausted`，随后自动重试，终态agent_settled。不是金额停止、不是1200秒墙钟停止、不是完成8题。过程证据首尾约999.1秒，不能当完整启动/收尾墙钟。run_meta正确标记incomplete，error=null不等于完整成功。

## TASK：能解题，但消耗集中在临时代码

35次python调用，22成功、13失败；2次submit_candidate均成功。题1：5次python（含pandas缺失一次），在第7次代理请求时提交；题2：21次python（8失败），到累计30次请求提交；题3：9次python（4失败）后请求预算耗尽。

题1恢复为csv/纯Python，使用最小二乘特征拟合并检查验证集，提交 `p0*x0+p1*x0*x1`。题2尝试分离变量、候选基函数、正规方程，因奇异矩阵改为ridge，并多次修正局部变量/迭代对象错误。题3继续复用已有load/ridge与特征拟合，出现lambda参数不一致、空max、float不可迭代等错误，未形成提交。

验证集NMSE分别0和1.22979e-7。外部IID/OOD评分：题1均0；题2 IID 1.08663e-7、OOD 2.64033e-4。仅对2个已提交题有效；不能用2题均分代替8题覆盖率，也不能据此推断进化净收益。

## ADAPT：结算接线缺陷导致未进入（修正后的工程归因）

同步1至5全部 `adapt_due=false`，no_progress_streak=0。但这些值不能解释为正常调度。后续U1在第4次提交后仍无decisions，暴露相同适配器缺陷：runner生成的receipt缺少 `episode_complete:true`，而冻结host只有在receipt的该字段为真时才执行结算与调度关闭分支（`host_pi.ts` receipt gate）。S的两份receipt同样缺该字段，故根本没有正常进入关闭/调度路径。

原报告把“无ADAPT”主要归因于第4单元前耗尽预算，该解释不充分，现明确修正：请求预算确实结束了TASK，但无ADAPT有独立工程原因，不能归责Agent、cadence、合理拒绝或模型能力。即使S完成更多单元，冻结接线也不会按正常关闭分支累计。TASK评分和history存在不等于harness结算已完成。

无ADAPT会话、finish_evolution或模型reflect_component调用，仍是事实；ADAPT能力本身未被本批测试。修复须另开冻结批次，不改变该批历史记录。

## O/D/P/X/T/F/R/X2

| 项 | 结论 | 证据及边界 |
|---|---|---|
| O | 有局部方法机会，正式审阅机会未达 | 输入2、3再次出现加载数据、选择基函数、拟合与验证的决策，均有工具与剩余预算。5个未进入题保留分母，不算Agent拒绝。任务已终止后不存在补做机会。 |
| D | 未建立设计定义的L4发现 | 公开代码有ridge/分离变量等解题策略与错误修复；缺少“依据可观测条件选择不同验证/实验后续行动”的明确可复用规则。调公式/拟合常数/修语法不能升级为方法进化。 |
| P | 无自主发布 | 唯一sr_evaluate v1由受控初始化定义并读回；过程日志sequence0的actor task标签不能改变脚本来源。无模型反射调用、无Agent工具/Workflow版本。 |
| X | 未验证 | 无Agent发布方法版本，因而不存在后续绑定版本、分支及第二项检查的执行证据。 |
| T | TASK使用临时计算；方法采用未验证 | 后续代码沿用load/ridge，说明普通上下文连续性；没有版本化方法输出→具体任务动作的链。不能拿连续Python变量替代L5采用。 |
| F | 有局部错误，无合格方法反证 | pandas缺失、除零与类型错误对临时代码形成反馈；尚无V1方法谓词/证据源可被反驳。 |
| R | 未验证 | 局部修错和更换拟合候选存在；不是基于F修改版本化方法，不能记V2。 |
| X2 | 无机会/未验证 | 无V2，无新的适用输入执行V2；预算停止后不可补推。 |

## 生命周期：Created → Shown → Called → Covered

- `sr_evaluate v1`：开发者受控初始化Created及readback，非自主创建；44份发送前请求均可见其schema；没有具名调用或Python invocation证据，Covered未建立。不能把初始化read_component算模型采用。
- `python`、`submit_candidate`、`reflect_component`：44份TASK请求均有schema。python实际35次、submit2次；reflect0次。说明发布入口被展示，不能由展示推定Agent理解/决定使用。
- Agent-authored reusable tool/skill/subagent/prompt/memory/Workflow：均无已发布版本证据。普通Python函数留在共享namespace，不等于已挂载工具。
- 合理不使用：不使用已有sr_evaluate可能有合理理由（自行拟合/验证即可），但Agent没有公开给出该理由，本报告标未知，不归因为合理维持或拒绝。

## 四层结论与Self-Harness阶梯

| 层 | 本次支持的结论 |
|---|---|
| 功能正确 | 真实TASK、Python、提交、receipt、请求采集与预算拒绝路径实际运行；局部Python错误保留。不能由此宣告M1/M2/M3全部正确。 |
| 全链路可达 | TASK→提交→评分→receipt记录成立；receipt→harness结算/调度因字段缺失而中断；ADAPT→方法发布→后继执行链未验证。 |
| 自主采用 | 有自主解题和局部纠错；无符合设计的自主方法发现/发布/修订采用证据。 |
| 净收益 | 未验证：无匹配B/C或普通U对照；2题高分不能归因进化机制。 |

Self-Harness L0也未建立，因为没有至少一个Agent-created tool被成功调用；因此不声称L1/L2/L3。该阶梯不是解题质量评分。

## 下一项单因素、可证伪检查

正在执行的U保持冻结，不据此热更新。等U全部完成后，先比较各运行在首次ADAPT前的请求消耗与完成单元数。当前已知receipt接线缺陷，应先单因素修复 `episode_complete` 并用4题真实Pi检查证明结算/调度到达，不能同时改cadence、难度或加入指定方法。检验应是“预算内确实到达一次无定向ADAPT并有后继TASK机会”，其通过只建立可达性，不预设自主采用或正收益。

S没有合格方法来源，不能据此构造宣称自主发现的正式B/C种子；可以继续记录负结果及可验证工程诊断。
