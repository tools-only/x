# Core 域策略接入 CL-Bench 与 Frontier-Eng

日期：2026-12-03（Asia/Shanghai）。状态：实现及本地验证；真实运行待验证。遵循 [开发流程](../development-workflow.md)。

## 问题与命题

- 真实机会：`cognitive-20261201-202441-6f286cd9` 的 90-scan 轨迹有 84 版手工 memory 修订、389 次模型调用；`9b302f69` 的调度始终为 `component: null, adapt_every: 1`。Frontier-Eng 的历史消融中，固定逐候选 evolve 消耗提案预算，L5 phase 没有候选执行权。原始证据和局限见 [适配分析](2026-12-02-frontier-clbench-l1l5-fit-analysis.md) 与 [决策事实](2026-12-02-l5-opportunity-decision-facts.md)。这说明可执行调度和有界上下文值得实验，尚不证明新策略会被自主创建或提高分数。
- 窄命题：当 Agent 发布合法的 L5 策略时，Core 能按公开回执调度 ADAPT、组装组件及试用回滚；CL 的已结算 episode 可收束旧对话，FE 可在现有 JSON edits/code 执行路径选择父候选、编辑粒度和预检。后续同预算真实对照应同时降低无效演化成本并保持或提高任务质量。
- 减少的负担：重复整理已结算历史、固定频率 ADAPT、FE 每轮无条件演化，以及失败策略的重复试用。Agent 仍决定创作、发布和语义判断；自动摘要不替代未完成实验的语义 consolidation。
- 适用及反例：无 Agent 发布策略时保持旧调度；合法策略可以选择不使用组件或跳过演化。若真实任务分数下降、总父子成本不降、关键反证或未完成工作在换页后不可用，命题被推翻。本轮范围是本地实现与脚本验证；无付费 provider 预算。

## 设计与成本

- 先复用 `da87043` 的 `HarnessHost` 与 `tsconfig.harness.json`，再加通用 `domain_policy`、`domain_trial` 和有界 `episodic_store`。ARC 原调用保持可选扩展字段；FE 保持 `runtime.ts` 的 JSON 候选路径。域白名单在 adapter 边界校验，非法控制回退默认值。
- 机会 → 候选：公开事件与成本事实进入 ADAPT dossier，Agent 自主定义组件；编译、版本和依赖校验由 Core 执行。装配 → 使用：CL 的 episode sync 调用策略，调节后续审查、工作集和换页；FE 的 settle/propose/evolve 路径消费控制值。反馈 → 退场：公开结果推进有界试用窗，失败版本退回父版本并记录 lineage；不可回滚已经发生的环境动作。
- 首次获益需要 Agent 创作并发布可执行策略，然后一个公开结算事件；无需额外管理 Agent。新增可选 ABI 字段、域决策记录、episode 索引和候选档案；没有强制提示或新审核环。每次 policy 求值、预检、索引读写有运行成本，真实墙钟及 token 影响未测量。
- CL 原始公开事件落盘，system prompt 注入有限索引及最新组件反馈；Pi `context` hook 仅在已结算 episode 后且检测到新查询时折叠旧消息，保留当前查询及其反馈。旧私有推理、未保存实验不能保证跨折叠保留；扩展仍拒绝恢复多事件旧 run。FE 预检仅对已装配工具生效，失败候选不会送入昂贵评估。所有策略试用以本 rollout 私有状态为界。

## 运行前实验协议

- 本轮目标：功能正确与脚本链路接线；自主采用和净收益不在授权预算内。
- 后续确认实验：冻结代码、同 provider/model/推理配置与任务 schedule；CL 以旧版固定 ADAPT 对照新策略，先做一个短探索性运行，再进行独立重复的确认样本；FE 在同任务、总调用与墙钟预算下比较 fixed、L1–L3、L1–L5、full，以及 bare_pi 外参照，B–C–B 配对避免单次计时误判。具体样本数、模型、预算、退化阈值须在付费运行授权前预先固定；不得事后选择胜出的样本。
- 主要指标：任务分数及有效率、CL gain、FE 最佳有效配对分、父子总 input/output/reasoning token、调用次数、缓存/计费可得值、墙钟、管理轮、无效动作、上下文换页前后反证与未完成实验。失败、超时和 pending 一并计入。触发不足、无策略发布、预检误报、策略回滚、反证后的合理不使用均作为负例。
- 若 score/gain 下降超出预设容忍度或总成本并未改善，应停止默认推广并检查具体断裂转移；同一主要因素逐次修订。

## 实现与验证

- `packages/cognitive-harness/src/` 增加通用宿主、域策略求值、试用窗、episode 索引和 ABI；`integrations/continual_learning_bench/extension.ts` 消费域决策、反证、churn、索引及上下文换页；`integrations/frontier_engineering/runtime.ts` 和 `algorithm.py` 消费预算、父候选、edit mode 与预检控制。跨域 adapter 合同由 `tests/domain_adapters.test.ts` 等覆盖。
- 本地 Node 定向 8 文件：56 passed、0 failed；Frontier Python：24 passed、3 skipped、1 个 Windows GBK 日志读取 warning。`node tools/check_core_boundaries.mjs` 通过（26 Core files、2 integrations、3 single-source artifacts）；`git diff --check` 无 whitespace 错误。
- `tsc -p tsconfig.harness.json` 在本目标分支未通过：约 93 行诊断，主要来自现有 ARC demo 类型与 CL extension 工具返回签名；新增 `domain_policy`、`domain_trial`、`episodic_store`、`harness_host`、FE runtime 无诊断。`da87043` 的工作树同配置检查通过，但它的 ARC/CL 文件与本分支不同；不能把其通过移植为本分支结果。此问题作为明确未完成的集成 gate，后续应在不改变旧 ARC 运行语义的前提下逐项对齐类型。
- 脚本测试证明对给定策略、回执、查询的机械分支及 `context` hook 返回值；尚无实际 provider 请求 payload、Agent 自主发布、跨重启恢复或任务得分的证据。一次 CL 边界折叠可能丢失没有持久化的私有实验，须用真实后续输入及决策检查。

| 证据层级 | 状态 | Provider / environment | 产物及结论边界 |
| --- | --- | --- | --- |
| 功能正确 | 定向通过；统一类型 gate 失败 | 本地 Node/Python scripted | 上述测试、边界检查；类型诊断未清零 |
| 全链路可达 | 部分通过 | mock Pi extension / scripted algorithm | sync、context hook、settle/propose 的接线；真实 provider 请求未核实 |
| 自主采用 | 未验证 | 无真实 provider 运行 | 不声称 L1/L5 自主创建或调用 |
| 净收益 | 未验证 | 无匹配预算真实对照 | 不声称节省 token 或提高 score |

## 交付决定

保持实验状态。实现了域控制的机械入口和试用恢复，定向行为通过；统一类型 gate 与真实链路、认知连续性、自主采用和净收益仍需验证。下一项可证伪检查是修复本分支全量类型诊断，并以脚本 Pi provider 捕获折叠后的实际输入，确认旧反证、待办实验和当前查询均可见；付费对照需另定预算和阈值。关联 [adapter 边界 §A 与连续性 §D](../deferred-research-todos.md)。
