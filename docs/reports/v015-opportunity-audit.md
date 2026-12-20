# 原三目标与 fast02 input5 的独立机会审计

独立开发 Agent 审阅；只读公开请求、工具参数/结果和设计，不读 session、隐藏推理或私有真值。此审计不向运行中的 TASK 提供方法反馈。

## 目标与证据基础

原目标以 `docs/plans/2026-12-12-session-closed-loop.md:134–136` 和 `2026-12-13-online-evolution-minimal-design.md:10–12` 为准：自进化 kernel 闭环、科学方法落实为执行并反馈修订、ReAct 主环与隔离 CodeAct 研究协同。后者还要求在同一 session 内贯通，不能把不同运行拼成完整成功。

M1 是这些结论的证据基础，不是新的研究贡献。fast03 boundary4 的 engineering 请求只有 latest_receipt，没有原实验 plan，Agent 却称 hypothesis confirmed；因此补齐两 pass 的共享计划、提交原话和客观回执是必要合同修复。实际曝光正确只支持功能和可达性，不能直接推出发现、采用或收益。

## fast02 input5：逐阶段机会

证据根：`/opt/v015/fast-diagnostic-02/runs/S/harness_pi/`，公开 `task-requests.jsonl` 中 input_sequence=5 的首次请求，以及 `process-evidence.jsonl` 同 input 的工具记录。

| 时点 | 当时已有材料 | 仍未产生的材料 | 现有能力与边界 |
|---|---|---|---|
| solveStep / 首 TASK 请求前 | 当前公开任务 id、train/validation 路径、变量 x0/x1、domain、operators；公开 CSV 已授权；既有 L4 策略记忆及下一实验 pin | 当前候选表达式/参数、拟合残差、basis 适配结果 | runTool 可执行已发布的 L1，工具可自行读当前公开 CSV；ctx.state 只有 WorldState，不直接含完整 SR prompt/path，可借工具默认 current 取数。已有 sr_evaluate 需要候选，不能在没有候选时直接做 fit/score。 |
| 首 Python `call_10ae7e3955d947c487e39a3c` 返回 | CSV 列名、512 行、y 样本，变量已载入主 Python | basis 的有效性及最佳候选 | 主 TASK 可以继续计算或 consult；此时 solveStep 已结束。 |
| 第二 Python `call_00f70fa85a6f4d8691aa910a` 返回 | greedy 所选 basis、系数、训练残差 24.9619856051199 | 扩展 interaction 是否改善、validation 结果 | 首个具体“旧 basis 不足，接下来扩展还是另查”的分支已有观测。主 TASK 可以执行或委托研究；没有题内重新进入 solveStep 的机制。 |
| `call_3a8b81de801140da8318fab2` 及后继 | 扩 interaction 后残差 0.08960326752977626；更多候选/切片诊断输出 | 最终提交、结算、下一审阅、修订及新机会执行 | 全部实际程序均为主 TASK Python；没有 consult/子回执链，也没有 Workflow。 |

L4 `memory/sr_pipeline_strategy@v1` 的实际曝光及后继 greedy/lstsq 程序支持“方法文字与行动对应”的部分证据。原第二目标允许实际实验/检查/可执行程序，不能把这种对应完全抹去；但它尚未建立 06 的编排卸载、反证修订和净收益，也不能因为记忆标为 L4 就将它叫作可执行 L5。

## 最早断点和表达范围

1. **数据不缺，封装与选择未发生。** 题首已有公开数据。若 Agent 自主发布“读数据→basis/greedy→返回残差/候选”的 L1，下一题 Workflow 能 runTool 取证、依据结果选择另一检查，再把输出交 TASK。这是现有 V0.1.5 可表达的机会；当时只有 sr_evaluate 与 L4 memory，没有该 L1/Workflow，故没有 D/P/X，不能由开发者补写后归为自主发现。
2. **具体 sr_evaluate 分支在题内才出现。** 当前 expression/parameters 是主 TASK 计算后才有的。若主张在这些任意题内时点自动反复编排，现有题首 solveStep 和只装载材料的 ctx.step 无法表达。这正是 06 第 206 行的 V0.2 边界，须先证明需要，不能因零采用直接升级或把题内能力当已实现。
3. **研究协同有独立真实机会。** 首次残差返回后，主 TASK 的原生 consult(readonly_verify=true) 可以委托独立读 CSV、执行公开程序并回传 probe_ref，父环再决定候选/检查。它不受题首 solveStep 时机限制。fast02 没有调用，因此是有机会但未选择，不能以主环 Python 替代第三贡献。
4. **Workflow 研究链尚有窄接线差异。** `workflow_abi.d.ts` AgentOptions 有 readonlyVerify，但 host_pi.ts solveStep 的 runAgent handler 未把该值转给 consult 的最后参数。不能将 Workflow.runAgent 宣称为已具 python_probe；原生 TASK consult 的 readonly_verify 路径可用。此为只读发现，未在本审计修改运行源码。

## 下一可证伪观察与防偏离

fast04 先核实际 engineering/strategy 请求均同时见到原 plan、提交原话、客观回执和截断/未知边界；再逐 input 记录已有数据、候选生成时刻、可执行检查、是否值得委托和剩余预算。等待 Agent 自己选择保留、替代、封装或修订，保留合理不使用与无机会。

延长墙钟只扩大观察窗口，不自动产生编排/研究贡献；M1 修复正确不等于模型能正确总结；自然 memory v2 不等于反证驱动的方法 V2；工具数量、提交高分和源码可读都不能替代调用、返回、后继行动及反馈。若新运行仍只主环搜索，应报告原三目标尚未贯通，不能缩成“有记忆发布”成功，也不能增加强制创建或方法答案来制造通过。

