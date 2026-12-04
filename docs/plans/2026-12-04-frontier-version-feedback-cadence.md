# Frontier 第二批：组件证据回流与候选间复盘

日期：2026-12-04（Asia/Shanghai）。状态：实现完成，免费功能/接线验证；自主采用与净收益未验证。第一批基线为 7af3fb0。

## 问题与命题

当前 runtime 的 shown 是不含 hash 的 id，used 将任意 read_component 记作使用，memory/prompt 的候选上下文注入未进入 used；自动 pipeline 回执未统一进入组件使用反馈。algorithm 将主要证据留在 history，但下一 evolve 只投影 shown/used 与动作回执引用。无 L5 的默认配置可以在基线后及每个候选后复盘；同一评分的第二轮只要求发布变化，未要求新增测试证据。现有远端真实 trace 不在本地，本次诊断以当前生产代码和已有报告为依据。

窄命题：复用精确版本与现有 receipts/pipeline_outputs，将每个已评候选的可见、选择、读取/调用/注入、失败与公开分项成绩自动汇入下一 evolve 的紧凑回执；默认每三个已评新候选复盘，新的 invalid/组件故障/持续停滞提前唤醒。减少模型自行拼接日志和重复空复盘的负担。曝光不算使用，调用不算改变行动，因果影响未知。

范围为 Frontier runtime/algorithm 与针对性测试。不改 CL-Bench，不扩建 worker/必填报告，不移除未授权的3失败/2review/1consult边界。工具、请求、总墙钟无限语义与第一批保持一致。

## 设计与成本

复用组件 exact refs、shown/used、action receipts、pipeline_outputs、activeUse 和 history/N；由宿主记录机械事实，模型判断保留/修订/撤回。不新增模型请求类别或强制组件配额。下一 propose 记录已交付内容与实际候选提交的连接，官方 evaluator 仍是评分权威；下一 evolve 消费自上次复盘以来的短回执，旧内容按 history/N 恢复。组件失效/撤回后不继续使用旧 binding；所有历史保留，不回退环境。

默认 cadence 在未存在有效 L5 evolution 时启用，尊重 evolution_start_after；L5 everyNUnits/onEvents/maxRounds 与必要 host 约束沿用。相同组件版本和故障去重；没有新测试或依赖修复证据不在同一候选二次复盘，保留 runtime continuation_stop 原因。无限时间不编码为0，不触发 budget_low。

## 运行前实验协议

只做免费本地 Node/Python 测试和脚本 HTTP provider 的生产入口诊断，不启动真实付费 provider。覆盖发布后后续 propose/评分/下一 evolve；工具失败、只曝光、未选择、无变化、精确版本更新、memory/prompt注入、skill读取、child父接收、默认/L5调度及无限预算。所有调用是脚本引导，只能支持功能/接线。自主采用和净收益需要另获预算的普通 provider 对照，测父子总 token、延迟、管理轮和候选成绩。

## 实现与验证

实际入口为 algorithm.py 的生产 run() 与 runtime.ts；context.py 仅做抽取。发布 applied 带精确 hash，候选 component_usage 按版本记录 shown/selected/reads/uses/failures，changed_action 恒为 unknown，不能将成功执行推断为行为贡献。tool 只在成功 bound invocation 计用；checker 返回 rejected 代表执行成功但诊断拒绝，分别保留两项事实。skill 读取、run_skill 的父接收、subagent consult 父输入接收、memory/prompt 候选请求实时注入分别记用。普通读取 tool/role 不计调用。precheck 与局部修复回执并回同一候选；自动 hook 的使用仅在其回执实际进入父请求时记录。

L5 候选回执保存 source/resolved/stage/evolution/controls、单元、原始提案与最终评测代码 hash（checker修复后更新），评分历史绑定实际候选路径；history/N 可读取完整回执。下一 evolve 自动携带自上次复盘以来最多3500字符抽取，优先最新和失败，余项明确标记遗漏并提供最多12条历史引用，避免长回执常驻。该回执替代父模型自行拼接使用日志，不新增必填字段/报告或模型摘要；下一次真实评测使其刷新，已消费历史退休到按需引用。所有保留/修订/撤回由模型提交 changes；本地脚本演示撤回后下一候选不再注入 memory，不能当自主采用。

无有效 L5 evolution 时默认每3个已进入 evaluator 的新候选复盘，baseline 不计；evolution_start_after 仍是最低门槛。显式 evolution_every_n_units=1 保留旧基线/每候选诊断节奏，旧测试显式采用该配置。invalid 诊断、精确版本组件故障、3次持续停滞触发提前唤醒，已消费相同故障去重；新版本可重新唤醒。L5 everyNUnits/onEvents/maxRounds 保持自身意图，不加入模型调用类别触发。无限调用不会触发 budget_low，无限时间沿第一批 timeLeftMs=null、callsLeft/wallLeftMs省略的 ABI，不改为0。

同候选续轮仍需模型 continue:true、非空发布和原 host 预算；此外须有新成功 test_tool/test_policy 或修复依赖后整批验证通过的证据。相同测试回执 hash 在同一评分内去重，发布本身不够；空变化/早settle正常结束。原 no_changes/model_finished/round_limit/budget 原因优先保留，只有原本可续而无新证据时记 no_new_evidence。无任何强迫 continue 的提示。

免费检查：
- Windows：python -m pytest tests/test_frontier_version_feedback.py tests/test_frontier_context.py tests/test_frontier_cognitive_adapter.py tests/test_frontier_pipeline.py -q：47 passed / 4 Linux-only skipped。原始输出：[Windows Python](../../runs/fe-version-feedback-20261204/windows-python.txt)。
- Windows Node：frontier_pipeline、frontier_domain_policy、frontier_version_feedback 共11 passed / 3 Linux-only skipped。
- WSL ExoCLI / Node22 / bwrap：相同生产 runtime 的 pipeline + version_feedback 共10 passed；[Linux Node](../../runs/fe-version-feedback-20261204/linux-node.txt)。Python driver→Node→bwrap→修复→本地测试 evaluator→settle 的 unittest 另见 [Linux Python](../../runs/fe-version-feedback-20261204/linux-python.txt)。
- 类型检查 node node_modules/typescript/bin/tsc -p tsconfig.harness.json、node tools/check_core_boundaries.mjs、git diff --check 通过。最终版本反馈定向输出：[Python](../../runs/fe-version-feedback-20261204/feedback-python.txt)、[Node](../../runs/fe-version-feedback-20261204/feedback-node.txt)。
- 负例包括：工具失败/只读源码/未调用角色、未选择版本、撤回后不再注入、未使用组件仍展示、无变化结算、没有新证据不续轮、默认及L5 cadence、maxRounds=0、无限预算不唤醒budget_low、同版故障去重与新版本重新唤醒、持续停滞、checker修复前后回执及子结果父接收。
- 首轮回归发现旧fixture缺失完整checker ref/summary、依赖旧逐候选调度和applied无hash结构，已修订为完整生产契约。WSL无pytest，改用该文件原生unittest入口。未使用脚本顺序冒称模型自主采用；评分器为测试 double，未调用官方任务评测或付费 provider。

| 证据层级 | 状态 | Provider/environment | 边界 |
| --- | --- | --- | --- |
| 功能正确 | 通过 | Windows / WSL Node/Python | 精确版本、失败/未用与调度负例 |
| 全链路可达 | 通过（诊断环境） | 生产 driver/Node/bwrap + 脚本 HTTP + 测试 scorer | 发布→候选使用→评分→下一 evolve 可达；官方真实任务链未验证 |
| 自主采用 | 未验证 | 无新增真实 provider | 未授权付费运行 |
| 净收益 | 未验证 | 无对照 | 不从日志长度或调用数推断 |

## 交付决定

按功能/接线证据交付实现，采用与净收益保持实验状态；下一可证伪检查是普通运行是否自主使用版本回执修订组件，及相近预算下父子成本与成绩是否改善。关联 docs/deferred-research-todos.md §C/§D，保持开放。


## 其他硬限制审计（保留，待商讨）

除本批获授权调度外未移除限制：连续3次生成/协议或precheck失败终止；同评分最多2轮复盘；evolve默认最多1次consult；propose/evolve默认4/6轮且绝对上限8；precheck最多一次局部修复；L5新策略2个单元试用并可自动回滚；pipeline.beforeUnit最多2项。结构/输出完整性还有工具64KiB输出、component/schema大小、outputs最近6项/4096bytes和context窗口。工具执行、HTTP请求、整场墙钟和模型总调用默认无限由第一批负责，显式有限配置继续有效。上述剩余限制均未在本批擅自放开。真实父子token、缓存、延迟/评分净收益均未测，日志长度上限不是成本改善证明。
