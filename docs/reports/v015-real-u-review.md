# 独立公开证据审阅：原始U1–U3计划（工程中止批次）

## 范围与身份

独立开发Agent只读复核，不是双人一致审阅。没有访问session.jsonl、隐藏思考、truth、生成器；没有向运行Agent反馈或修改冻结运行。只在U1的run_meta写出终态后读取过滤后的公开证据。U2/U3未启动，没有可审阅轨迹，不能伪造其终态。

WSL产物 `/opt/v015/real-u-01`；计划根 `/opt/v015/real-u-02`、`/opt/v015/real-u-03`。本地摘要 `runs/u-review/summary.json`，收集器 `runs/u-review/collect.py` 明确排除session/truth/生成器。

## 三运行分母与事实

| 运行 | 计划题数 | 实际输入 | 已提交 | 停止 | ADAPT |
|---|---:|---:|---:|---|---|
| U1 | 8 | 5 | 4 | 开发者SIGINT；run_meta KeyboardInterrupt/incomplete | 未进入，存在receipt接线缺陷 |
| U2 | 8 | 0 | 0 | 未启动；在顺序runner取消时保留计划 | 未验证 |
| U3 | 8 | 0 | 0 | 未启动；同上 | 未验证 |

总计划3个独立运行/24题，实际仅1个启动运行/5输入/4提交。不得把U2/U3视为失败轨迹，也不得只报告U1四个成功候选而删除未进入题。

U1真实provider az端点、glm-5.3-flash、thinking low，WSL Ubuntu root；冻结树摘要 `06879147ab5eddcd5abff10cef9748c17a738934689baa46c267e838fcce6da5`，与原S相同。请求上限60、墙钟1800秒。代理29 admitted尝试、27条usage、0预算拒绝；关联27 unique、2 ambiguous。已知usage prompt 281,527、completion 12,022 tokens；缺失/失败/在途及实际费用未知，不填零。终止不是预算耗尽：开发者诊断到接线缺陷后中断；公开RPC另出现一次upstream timeout 502，不能将其改写为唯一停止原因。

## TASK

23次python，15成功、8失败；4次submit均成功，无reflect/consult/具名sr_evaluate调用。四题累计提交请求数分别6、14、20、22。输入5已发生但未提交，停止时累计29请求。普通Python包含加载csv、numpy拟合、基函数选择与验证，并多次修正数组/形状/变量错误。题1试图导入pandas失败后恢复到csv；后续沿用同一Python namespace和拟合经验。

四个验证集NMSE依次1.337999e-7、1.594284e-8、0、0。这证明四个候选被外部评分且质量较好，不证明方法进化，也不是8题完整成功率。

## 首次ADAPT与工程归因

第4提交在累计22次代理请求时完成，后继第5输入已经发送；按配置milestoneEveryN=4本应提供调度检查的关键边界。然而sync1..9全部adapt_due=false，units_since_strategy_review=0；没有decisions或evolution文件。

已核对公开receipt：缺少 `episode_complete:true`。冻结host只有在该字段为真时执行receipt结算/调度关闭分支（`host_pi.ts` receipt gate）。故本批不是“模型不愿进化”或“cadence来不及”，而是任务适配器没有把已完成任务传入harness结算入口。第4题后无ADAPT是该断点的可观察反例。

首次ADAPT请求消耗不能填22或29：ADAPT从未开始，**未达到**；22是第4次提交累计请求，29是中止前代理累计请求。ADAPT发布、收尾、语义采用能力都未被本批激活检验。U2/U3继续同一接线只会复制无效实验，停止顺序runner是工程诊断行为，不能记为Agent自主安全退出。

## O/D/P/X/T/F/R/X2

| 项 | U1判断 | U2/U3判断 |
|---|---|---|
| O | 输入2–5有重复的数据加载/拟合/验证机会及工具预算；ADAPT机会被工程断点阻断。 | 未启动，无观测机会；保留计划分母。 |
| D | 未建立符合06定义的可复用条件—证据—后续行动规则；普通基函数/参数探索不计L4发现。 | 未验证。 |
| P | 无模型反射发布；sr_evaluate为开发者初始化，非自主。 | 未验证。 |
| X | 无自主方法版本及后继分支执行证据。 | 未验证。 |
| T | 有临时计算、Python上下文复用；无版本化方法语义采用证据。 | 未验证。 |
| F | 有局部报错和候选差异，但无被反驳的V1方法；不能将工程receipt缺陷算任务Agent所得方法反证。 | 未验证。 |
| R | 局部调式/修语法不计方法修订；未建立V1/V2。 | 未验证。 |
| X2 | 无V2且运行被中止；未验证。 | 未验证。 |

合理不使用未知：没有公开说明证明Agent认为已有工具不值得使用；同样不能把没有reflect解释为拒绝或能力不足。ADAPT未运行导致的方法机会缺失应归工程，不归Agent。

## 生命周期与四层验收

唯一受控sr_evaluate v1初始化Created/readback，无自主创建/调用/覆盖证据；普通python成功执行不等于发布工具。无Agent-created tool、Workflow、skill、subagent、prompt/memory版本链。Self-Harness L0未建立。

| 层 | 结论 |
|---|---|
| 功能正确 | TASK/Python/提交/外部评分有真实执行；receipt→harness结算契约失败，不能总评“功能全过”。 |
| 全链路可达 | TASK路径部分成立，结算/调度→ADAPT→方法→后继使用中断。 |
| 自主采用 | 未验证；该批不能衡量ADAPT后的采用概率。 |
| 净收益 | 未验证；不存在有效B/C，U2/U3未运行，禁止将U1/S差异当因果收益。 |

## 继续边界

本批作为工程反例保留，不拼入修复批次做同环境样本。下一单因素仅修复receipt的 `episode_complete:true`，在独立快照用4题真实Pi检查到达结算/调度/ADAPT并保留后继TASK机会；不同时调整难度、cadence、方法提示或奖励。验证可达后再依据新批公开证据审阅自主发现、执行与修订，不能要求制造正结论。
