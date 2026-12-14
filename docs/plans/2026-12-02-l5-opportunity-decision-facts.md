# Meta-harness 变更记录：L5 机会场景与预算/停滞事实同屏（FE 演化输入 + CL ADAPT dossier）

日期：2026-12-02（Asia/Shanghai）。状态：实现（功能/接线已验证；采用与收益未验证）。
来源：[L1–L5 适配分析](2026-12-02-frontier-clbench-l1l5-fit-analysis.md) §4 条件 2/4、§8 检查 4。按 [开发流程](../development-workflow.md) 填写。

## 问题与命题

- 真实失败/机会及材料：FE 真实实验中 L5 自主采用仅出现一次，且发生在提示显式解释 L4/L5 之后（[2026-11-30 适配记录](2026-11-30-frontier-cognitive-harness-adapter.md)）；CL 真实 rollout 零采用（[2026-11-27 记录](2026-11-27-clbench-qwen-cognitive-system.md)）。观察：两 bench 的 L5 机会文案描述模式（"同一阶段反复停滞""发现从未进入验证"），但对应的观测值不在模型可见输入里——FE 的 `remaining_model_calls`/`max_wall_ms` 只用于强制中断（runtime.ts 原 249/250 行），`state.noProgress` 只存在 runtime-state.json；CL 的审查无变更连击、回执失败连击可从 reviews/public 记录推导但未聚合展示。推测（非观察）：模型未把抽象模式与自身处境对上号，是识别环节断点之一。
- 窄命题：演化输入把机会模式与观测事实同屏后，演化 Agent 能直接对照屏上数值判断各层（尤其 L5）机会是否成立，L5 自主考虑/修改率相对"仅靠显式解释"基线上移；事实不支持时 `{"changes":[]}`/`no_change` 照常成立。
- 减少的负担：演化 Agent 不再从 History/receipts 自行重建停滞连击与剩余预算（或在不可见时盲判）；不新增父决策步骤、必填字段或管理往返。
- 适用条件：每个演化边界无条件展示（FE 每次 evolve op；CL 每个到期 ADAPT 边界）。合理不使用：事实无连击、预算充裕 → 不改动仍是显式命名的有效结论。推翻条件：真实 provider 运行中事实条未被回复引用且 L5 考虑率不动（shown→acted-on 漏斗仍断）；或出现显示压力型翻修（无事实支撑的 L5 修改上升、可比分数下降）。
- 范围及非目标：仅 FE evolve 输入与 CL ADAPT dossier/提示；ARC 路径不动（已有 facts 与覆盖行）。计数是对既有记录的机械聚合（连击、计数），不是新增内置语义分析；不改 `arc_action`、不改运行时决策权归属。

## 设计与成本

- 选择与取舍：考虑过扩展 core `actionContextStrip`（`EvidenceContextStripData` 加预算/连击字段），弃用——其标签面向 TASK 行动语境，改 core 会让 ARC 被动继承显示变化；两 bench 的事实来自各自 bench-local 记录（request 字段、reviews/public JSONL），故在各自集成内就地拼装，core 零改动。
- 新增与移除：FE 在 evolve 用户消息"Pass settlement"与"History"之间加一行 `Decision facts: pass=…; phase=…; no_progress_streak=…; remaining_model_calls=…; remaining_wall_seconds=…`（分母取 settlement 的权威 `max_iterations`；`remaining_model_calls` 缺省显示强制口径 1，仅 wall 缺省为 unmetered）；系统提示 Review inputs 加一条说明、L1–L5 列表后加一句绑定语（同句保留 `{"changes":[]}`）。CL 在 dossier `review_policy` 后加 `decision_facts`：`reviews_completed`、`reviews_with_changes`、`consecutive_reviews_without_change`（按 review 记录 `decision !== "evolved"` 回数）、`consecutive_failed_public_receipts`（公共回执 rejected/environment_error 连击）、`open_findings_without_followup_check`；adapt_prompt.md L5 条目后加一段绑定语（同段保留 `no_change`）。无移除。
- 首次获益路径与生命周期（loop-bound 核算）：输出无请求即进入演化输入（FE 用户消息/CL dossier）→ 演化 Agent 下一个真实动作就是演化回复，构成直接反馈位；替代的工作是从原始历史重建连击/预算；使用度量取 run 日志（FE model-trace.jsonl、CL evolution.jsonl）中回复是否引用事实、L5 操作是否与事实匹配、`no_change` 是否在预算充裕时被事实支持；退场即删除该显示行/字段（显示件，无持久状态）。
- 权限/版本/环境边界：不触碰预算强制逻辑（强制仍在 callModel/会话超时处）；CL 事实只读已同步边界内记录，不读未来事件；域中性措辞，无任务专名。
- 放弃与恢复：若推翻条件成立则撤下两处显示与绑定语；无环境副作用需回退。

## 运行前实验协议

- 目标证据层级：本次交付到功能正确 + 接线可达；自主采用与净收益留待真实 provider 运行（需用户授权预算，当前未授权，记为缺失实验）。
- 主要变量与比较器：同一 arm/model/预算下，旧提示（无事实条）对比新提示（有事实条）；FE 用 `evolution_arm` l1_l5/full 与 2026-11-30 既有记录对照，CL 用 `CLBENCH_EVOLUTION=1` rollout 对照 2026-11-27/12-02 记录。
- 主要指标与判定：每次运行 L5 自主修改/考虑次数；`no_change` 伴随事实引用的比例（负例保留的证据）；可比分数与父子总成本不劣化。负例情境：预算尽头边界（期望不改或仅低成本改动）、无连击边界（期望不强行 L5）。
- 遥测及材料：FE model-trace.jsonl 已记录完整 messages（事实条在案）；CL evolution.jsonl/orchestration-decisions.jsonl 已记录 dossier 驱动的回合与调度决定；无需新增测量。

## 实现与验证

- 改动入口及实际行为：[runtime.ts](../../integrations/frontier_engineering/runtime.ts)（decisionFacts 拼装、Review inputs 一条、绑定语、evolve 用户消息插行）；[extension.ts](../../integrations/continual_learning_bench/extension.ts)（runPendingEvolution 内三项连击计数与 `decision_facts` 入 dossier）；[adapt_prompt.md](../../integrations/continual_learning_bench/adapt_prompt.md)（L5 后绑定段）。主要因素一个：机会模式与观测事实是否同屏。
- 功能/相关回归检查（Windows 11，worktree 已链 node_modules junction）：
  - `node --experimental-transform-types --test --test-concurrency=1 tests/clbench_extension.test.ts` → 21 pass / 0 fail；含新增断言：首个 dossier `decision_facts` 全零（负例：无连击不虚报），次个 dossier `reviews_completed=1`、`consecutive_reviews_without_change=1`、`open_findings_without_followup_check=1`。
  - `PYTHONPATH=src python -m pytest tests/test_frontier_cognitive_adapter.py -q` → 23 passed / 3 skipped；含新增断言：evolve#1 消息 `pass=1/4; phase=EXPLOIT; no_progress_streak=0; remaining_model_calls=10; remaining_wall_seconds=unmetered`，evolve#3 消息 `no_progress_streak=2`，系统提示绑定语在场。（输出中 GBK 解码告警为本机中文区域子进程捕获的既有环境噪声，非本变更引入。）
- 机会漏斗与断点：本变更作用于"识别"环节（事实上屏）；投入/候选/装配/语义使用仍由演化 Agent 决定，未加任何强制；合理不使用在两处提示中显式保留。
- 协议偏离：无；驱动侧 `remaining_model_calls`/`max_wall_ms` 本就随 evolve 请求下发（algorithm.py 223-236 行），仅补显示。

| 证据层级 | 状态 | Provider / environment | 产物及结论边界 |
| --- | --- | --- | --- |
| 功能正确 | 已验证（离线） | 本地 scripted HTTP / fixture streamSimple，Windows 11 + node experimental-transform-types + conda Python | 上述两套测试；仅证明事实条按既有记录正确拼装与插入 |
| 全链路可达 | 已验证（离线接线） | 同上：pytest 驱动 runtime 子进程全 op 流、node:test 驱动 extension 完整 sync→ADAPT 边界 | 事实条随真实请求字段（driver 已下发）到达模型消息/dossier；真实 runner CLI 端到端未另跑 |
| 自主采用 | 未验证 | 待真实 provider 运行 | 事实条被引用、L5 考虑率变化均无证据；不得宣称 |
| 净收益 | 未验证 | 待真实 provider 运行 | 分数/成本影响未知 |

## 交付决定

- 已支持的声明：实现与离线接线完成——两 bench 的演化输入在真实事实（预算、连击、未验证发现计数）与机会文案同屏，且不改变决策权与预算强制。未支持：采用率上移、任何收益。
- 决定与依据：保留并进入待实验状态；改动为单因素（同屏与否），与分析 §8 检查 4 一一对应。
- 剩余验证与下一可证伪检查：按上节协议跑真实 provider 对照（需用户授权预算）；判定口径即 §8 检查 4 原文——"L5 自主修改率是否从'仅提示显式化后出现一次'上移；负例（合理不选 L5）保留"。
- 关联 backlog：[分析文档](2026-12-02-frontier-clbench-l1l5-fit-analysis.md) §8 检查 4（本记录为其实现）；检查 1–3、5 状态不变。
