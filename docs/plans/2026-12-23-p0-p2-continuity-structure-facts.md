# P0–P2：持久工作引用、连续性与结构事实

日期：2026-12-23（Asia/Shanghai）。状态：实现候选；真实运行验收未进行。

## 问题与命题

- 机会及材料：基于 `0648c96` 的静态接线检查，TASK 的 Experiment State 卡会截断长 cache key，`note_need` 只进入 ADAPT 摘要，`next_step` 未进入 TASK 卡；CL 的默认 host 无显式 workspace policy，已写入的本地 ledger 不会自动读入卡；Frontier 的结构增量在轨迹行中已有，但总体搜索视图未提供其有界统计。没有本轮真实 provider 轨迹，不能把这些静态断点归因为分数停滞的唯一原因。
- 窄命题：复用现有 ledger/card/dossier，将可调用引用及 Agent 已写的未完成事项自动带回下一次 TASK，并以中性结构计数辅助 ADAPT 阅读历史，能降低手工重找工作和重复推导；是否改变搜索方向或收益须真实运行验证。
- 减负：减少被截断引用的恢复、跨 episode 手动回忆，以及逐行汇总结构改动的工作。合理不使用：无缓存、无未决事项、与当前任务无关的旧需求；反例：卡中 key 仍不可调用、未解决需求消失或占满上下文、ADAPT 将计数误当推荐、父子总成本上升而任务结果不变。
- 范围：P0 引用/反馈接线、P1 有界连续性、P2 结构事实；不改变统一模式对 host `task_demands` 的禁止、不改 parentSelection/默认审阅频率/CodeAct 执行模式、不实现 P3。

## 设计与成本

- 使用已有 `renderExperimentStateCard`、`summarizeExperimentLedger`、`search_topology`，不增加工具/schema/worker/门禁。保留统一模式不带 `task_demands`、`lifecycle_flag`、`cross_track_alert` 的宪法合同；Agent 自身的 `note_need` 是记录事实，不作为 host 优先级或触发信号。
- 路径：Agent 写 `cache_put`/`log_experiment`/`note_need` → host 在下一次 TASK 启动时按需读取磁盘、限长展示元数据与完整可调用键、未决需要和下一步 → Agent 自行选用 `cache_get`/实验或忽略 → 后续动作与回执仍在现有日志。ADAPT 读取结构计数和原有轨迹行，自行判断方向。过时需求沿现有迭代过滤/显式 `resolved_need` 退出，TTL 过期缓存不展示；长键不完整时整项省略。
- 常驻提示只在有 ledger/branches policy 或 ledger 文件存在时增加卡片内容；最多已有卡上限（通常 850/960 字符）。有 note 的 `no_change` ADAPT handoff 在后续 TASK 显示，不另加新块。CL 根目录 ledger 采取存在性检测，不强制改变其 legacy dossier 或工具配置。只展示缓存元数据，不注入 value。
- 权限与环境：沿用 run workspace、path guard 和缓存 TTL；本轮不改变组件身份/版本、动作权限、预算或真实环境边界。回退可还原这三处呈现逻辑，既有 ledger/cache 文件不删除。

## 运行前实验协议

- 目标：先功能与脚本接线；自主采用/净收益待单独授权的真实 provider 预算。比较器为固定 `0648c96` 与本候选的相同 runner、任务初态、provider/model、预算和环境；依赖的可调用引用修复需进入两臂共同基线后再分别评估 P1/P2 的行为影响，避免把三因素的收益混为一谈。
- 预测：候选 TASK 能完整读回选中键、Agent 的 next_step/未决 need 与 no-change handoff，统一 ADAPT 可见中性结构计数且不见 host `task_demands`；真实任务中若没有后续调用/行动改变，或总成本上升而任务效果不升，则不能支持优化命题。
- 待授权前固定两臂源码快照（含 diff/未跟踪依赖）、运行配置、模型/provider、任务/初态、相同父子总预算及时间上限；先做有价值缓存、无缓存、过期缓存、很长键、已解决/过时 need、结构不变等负例。以日志中“展示→选择→实际调用→后续行动”、任务结果、父子 token/耗时/管理轮判定；不以呈现数或调用数单独作为收益。

## 实现与验证

- 入口：`experiment_ledger.ts`、`host_pi.ts`、`pi_extension.ts`、`host_pi_compact_dossier.ts`；新增/更新针对性测试。当前候选仅为代码，未发起收费 run。
- 功能/相关回归：`node --experimental-transform-types --test --test-concurrency=1 tests/experiment_ledger_continuity.test.ts tests/kernel_host_pi_codeact.test.ts`：61/61 通过（含拥挤 PLATEAU 卡、完整 cache key、默认 CL ledger、无改动 handoff 和结构事实传入 compact dossier）；`node --experimental-transform-types --test tests/frontier_reasoning_projection.test.ts`：8/8 通过（新增 reviewBrief 结构事实与 unified 禁止 host demands 的断言）。`python -m pytest tests/test_harness_ctx_cache.py tests/test_frontier_cognitive_pi.py -q`：安装本地 pinned Pi 依赖后 19/19 通过；安装前 17/19 通过，两个失败分别是 staging `KeyError: 'task'` 和解析到全局 Pi 1.10.0 而非本地 0.87.0。`git diff --check` 通过。
- CL 扩展全套 `node --experimental-transform-types --test --test-concurrency=1 tests/clbench_extension.test.ts` 仍失败：包括 public-events 状态字段、组件呈现格式/截断、生命周期及 unknown receipt 断言；其中 handoff 测试期望 `tool/parse_receipt@v1 [auto on eval receipt]`，实际为 `tool/parse_receipt@v1[auto on eval receipt]`，该格式非本轮改动。当前未对固定基线另跑 CL 全套，不能断言全部为旧失败，也不能宣称 CL 全套回归通过；本轮新增的默认 ledger/no-change handoff host 集成断言通过。
- 真实对照、机会漏斗、语义连续性和父子成本：未验证；无 provider/environment 产物可链接。协议偏离：当前 P0–P2 同时作为实现交付，真实收益比较须先拆分主变量。

| 证据层级 | 状态 | Provider / environment | 产物及结论边界 |
| --- | --- | --- | --- |
| 功能正确 | 针对性检查通过；CL 全套未通过 | 本地 Node 61/61 + 8/8、Python 19/19；CL 全套存在多处失败 | 仅证明受测功能；未定性 CL 全套失败归属 |
| 全链路可达 | 脚本接线通过，真实链路未验证 | mock adapter/本地 fixture；无真实 provider | TASK 卡、handoff、compact dossier 可达；不推出自主行为 |
| 自主采用 | 未验证 | 未授权真实 provider | 不宣称采用 |
| 净收益 | 未验证 | 未授权配对真实运行 | 不宣称分数提升 |

## 交付决定

- 保持为实验性代码候选；不根据单测提升为已证实默认优化。下一可证伪检查是锁定快照和预算，在普通运行中追踪完整引用与未决事项是否真的影响 Agent 后续检索、结构选择及分数/总成本。
- 与延后事项 D（跨压缩连续性）及 B/C（父子成本、反馈到行动）相关，均不因本次本地检查关闭；参见 `docs/deferred-research-todos.md`。
