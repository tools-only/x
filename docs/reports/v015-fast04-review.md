# fast04 独立公开证据终态审阅

运行 `/opt/v015/fast-diagnostic-04/runs/S`，136c981e、source/runtime11，2026-12-20 16:17:40 启动，17:07 截止，180 请求、cadence1/2、空方法会话。本记录只读过滤公开请求/行动/回执/组件，不读 session、隐藏推理或私有真值，不向 TASK 注入审阅结论。独立开发 Agent 审阅，不代表双人一致。原三贡献保持不变；机会分析见 `v015-opportunity-audit.md`，不同运行不能拼成同一闭环。

## 首结算：真实提交错误与可恢复证据

input1 的 `submit_candidate`（call_1787af4168d141b6ad3995b3）实际提交 `p0*x0*(1 + p1*x1)`，参数 p0=1.274/p1=0.691。decision 自述拟合的是 `x0*(p0 + p1*x1)`，两式交互项系数不同。receipt2 的 validation NMSE=0.01981448975066058，与“精确”自述不符；目前无评分器或工具状态漂移错误证据，也不是参数四舍五入的确定问题。

engineering boundary2 首请求预算 173余/7已准入、sr_evaluate used0；当时无历史 pin/outcome，experiment_facts/recent_experiments 缺失不构成 M1 修复失败。ADAPT 主动读评分源码和公开 CSV，python_inspect 重拟合 train/validation 并调用 score_public，但复测的是 decision 中正确式，没有复测实际提交式。随后发布 memory/sr_submission_verification@v1，要求精确 payload 验证；finding 经两次格式错误后登记为 open，最后显式 finish 并 pin 下一实验。这是真实审阅程序，不是隔离 consult 研究协同。

精确曝光边界：round1 `read_process_evidence(source=process,from_tail=true,limit=20)` 的实际结果（round2请求中）只有当前 ADAPT usage：total17、returned1、next_offset1。Agent未翻页或筛 actor。round2 改读 public，实际结果（round3请求）为 input+receipt；它们无实际提交表达式，receipt.hypothesis 仅为原话。故不能说 Agent 已看到实际提交式后仍故意重测别式。

但证据入口存在：process 原记录含 actor=task/type=tool/tool=submit_candidate/input_sequence=1 及完整 args；`read_process_evidence(source=process,event_type=tool,actor=task,input_sequence=1,raw=true)` 可过滤并分页恢复（host_pi.ts 的读取与过滤未排除提交工具）。这是有入口而未恢复对象，不是完全不可读。默认尾页恢复负担与行为未翻页分别保留，不能将尚未看到数据全归模型。

## 后继窗口（暂态）

input3 已进入新独立题，先 pandas 失败后 csv/numpy 成功，继续主环拟合/特征搜索。首题 pin 指定原题精确公式，其跨到下一独立题的适用性不能预设，需看 Agent 是否主动说明替代。尚无第二结算，不验收计划执行、M1 两 pass 完整曝光、方法修订或收益。

## 第二结算：验证规则采用，原计划语义仍不充分

input3 的 `sr_evaluate` call_afe10fefb3e243ec9fe5613e 与 `submit_candidate` call_ac960eb7c20746c8be4c339a 的 expression 和四项 parameters 完全一致：`p0*sin(x0)+p1*x0+p2*x0**3+p3*x1**2`，2.89235377/-1.54930918/0.14283289/0.56399998。receipt4 NMSE 与 score 完全同为 1.2333850821245535e-7。decision 明确声明按 memory/sr_submission_verification 验证相同 payload；实际请求已注入该记忆，行为与自述相合，是可信的后继采用证据，仍不是净收益对照。

原 exp@2 的完整 plan 为 `Submit the verified expression/parameters verbatim; receipt should match the sr_evaluate score`；其 hypothesis 明确指定首题 `x0*(p0 + p1*x1)`、参数1.274/.691、预期~1e-32。新题提交不是该旧式，decision 没有明确说明跳过旧式。通用验证规则有效，不代表该具体实验假设通过。engineering 随后关闭 finding、称验证流程 confirmed，属其语义判断；不能由审计照单升级为方法收益。

boundary4 两 pass 的 round1 均真实看到 experiment_facts 的 resolved/原话/客观回执区分警示；engineering 的 recent_experiments 和 strategy 的 l4_and_continuity.recent_experiments 同为：

`exp@2 [resolved] plan:Submit the verified expr…; submitter:Fit via least squares ov…; receipt:executed valid score=-1.2333850821245535e-7`

因此两 pass 接线修复真实通过，但25字符截断抹去了具体动作和新题替代情况。engineering latest_receipt 保留完整新 decision，strategy 通过 pass1_handoff 得到验证一致结论；两者都没在 dossier 看见原完整 hypothesis/公式/参数。不能把字段存在称为完整计划送达。原文和投影的差异仍使“具体 pin 是否执行”的语义判断不充分，应标未知/未执行旧式，而不是由 resolved 推通过。

其他事实：该题主 Python 成功导入 scipy.optimize.least_squares；无 scipy 缺失证据。至第二结算无 consult/Workflow，研究计算仍为主环或 ADAPT python_inspect。

## L4 后继 input5：实际方法程序与迁移边界（暂态）

strategy boundary4 round4 自主发布 memory/strategy_sr_pipeline@v1，内容为 basis 最小二乘→残差相关→增项重拟合→精确 payload 验证。round5 给出可证伪预期与保留条件，主动反对 engineering 的 noise-floor 解释。它是有条件方法及反证设计，不因 layer=L4 就自动成为 L5。

input5 首实际请求完整注入该方法、验证记忆和下一实验 pin。pin 的 hypothesis 指向 unit2 残差，test 则要求下一独立题做残差增项，两者对象不同；新题失败只能直接挑战迁移适用性，不能倒推旧题原因。原生 consult 的 readonly_verify/独立 python_probe 说明及 schema 同时实际暴露，入口并未被隐藏。

实际程序：call_b41a85f2fe6f42dc9267c096 建 basis、lstsq、计算验证残差相关，train NMSE .040764/validation .044158，无>0.5相关项；call_887dde8ab121482cb294db21 扩 basis 后 validation .047772，最高相关 .291655，未达到 pin 的强相关/10x改善预期。随后 call_e4893cb811a74aa6b51407f8 转非线性结构搜索，但用函数参数个数减二产生零长 initial 并吞异常，空结果不代表结构均已有效检验。公开观察对应到新行动，但尚无同题修正完成/验证提交/新审阅。

这些计算真实由主 TASK Python 执行；尽管独立结构核查可交给已曝光 consult，尚无调用，不能用主环程序冒充第三贡献。亦无 Workflow/L1封装，不能据此称06编排卸载。

## 终态与三目标结论

用户工具中断后无存活 supervisor/runner/Pi，外部恢复 run_meta 标 interrupted、foreground_lifecycle_interruption；不是 Agent 自主退出，也未正常执行 runner finally。冻结 digest `75e494c5d3cf60e1dec22da55aa23d81feb628386189fd0fc9e78bb07f87dca2`。三输入/两提交，input5无后继提交、无该题结算或审阅，不能继续等待或把未完搜索判为方法失败。hidden_scored_units 未知，未读私有评分。

最终准入快照42请求、0拒绝、1在途最终结果未知；cost.json usage 空是代理缓冲未恢复，非零费用。公开 process 有41条usage，已知 input223393/output13831 tokens；不能替代完整计费/父子去重审计，实际 billed USD 未知。TASK工具25次：Python22、提交2、sr_evaluate1；consult/probe/Workflow均0。

| 原目标 | 本 run 支持 | 未完成 |
|---|---|---|
| 自进化 kernel | 真实提交反馈→自主验证记忆发布→实际注入→下一题工具验证/一致payload→客观一致receipt→审阅闭合局部finding | 无反证驱动的执行方法版本修订/退出及净收益；跨题分数差不能作方法收益 |
| L4科学方法→执行 | 自主L4残差方法、可证伪条件、下一题实际曝光、对应lstsq/残差程序、观察后扩basis并转结构搜索 | 后继验证/提交/反馈及方法修订未完成；无L5 Workflow卸载；新题观察不反证旧题残差来源 |
| ReAct+隔离CodeAct研究 | 原生consult及readonly_verify入口在实际请求曝光，有可委派计算机会 | 没有自然consult/子程序回执→父行动链；主环及ADAPT Python不能替代 |

四层分别为：局部功能及真实接线已有支持；TASK→ADAPT→组件→后继TASK链可达；通用精确payload规则的自主采用有明确自述及匹配行动，L4有部分实际执行；净收益无对照未验证。三目标完整同session链尚未完成。本run不与其他快照拼接验收，不把中断当自主放弃。

下一窄修应恢复完整 experiment_pinned 对象语义（hypothesis/test/expected/falsifier），而非只恢复test或放置指针：本例旧公式在hypothesis，test本身是通用的verbatim验证。M1两pass需展示足够判别信息并保留原话与客观证据分离；新快照不可追溯修复本run。保留当前已经发生的自主采用，不为零Workflow/consult强制创建或投喂方法答案。
