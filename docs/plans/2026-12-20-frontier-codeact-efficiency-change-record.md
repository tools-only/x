# Meta-harness 变更记录：CodeAct 提示改为完整局部实验，并修正包装工具误记验证

日期：2026-12-20（Asia/Shanghai）。状态：实现，待真实运行评估。按 [开发流程](../development-workflow.md) 填写；设计依据 [Frontier 执行效率优化](2026-12-20-frontier-codeact-efficiency.md) §5–§6。

## 问题与命题

- 真实机会与材料：用户提供的 bc02df0 运行分析（9654 秒）显示 Bash 365 次 4135 秒、TASK 540 次 10.81M 输入、CodeAct 70 次仅 106.2 秒、ADAPT 707 秒、其他工具 365 秒、官方评测 248 秒；32 次 Bash 至少 60 秒，其中 20 次至少 100 秒。原始 `session.jsonl` 未在本工作树核验，累计耗时与总墙钟可能重叠，量级仅作情景参考，不是实测结论。
- 可检验的解释：当前 codemode 分支的 `batching_line` 示范 `Promise.all([tools.read, tools.bash])`，支持的是短操作聚合，没有展示"一次程序完成一项局部实验"。这是推测的解释，提示文本本身不能证明模型行为原因。
- 第二个机会来自代码阅读：`pi_extension.ts` 的 `localVerificationTools` 含 `"codemode"`，而 `host_pi.ts` 在工具成功结束时把该工具记为一次干净的本地验证。仅凭外层包装工具名推断有效验证，与仓库"不能仅凭外层工具名推断有效验证"的要求冲突；这是通过阅读代码得到的确定缺陷，不是运行观察。
- 窄命题甲（E1）：若 codemode 启用时提示改用"完整局部实验"示例，Agent 会把可预见的取数、执行、分支和比较交给一次程序调用，在同一冻结版本、不新增工具和路由的前提下缩短关键路径；若真实运行中提示已可见但请求数或总墙钟无变化，则推翻该命题。
- 窄命题乙：移除外层包装工具的"本地验证"资格后，纯只读 codemode 批次不再满足 `verifyBeforeSubmit`，只有实际内层 bash/powershell 成功才算验证；若真实运行中内层工具结果未独立上报、导致合法验证被漏记，应恢复并改为按内层工具名统计。
- 减少的负担：目标是减少父模型在同一实验上的决策往返与长测重跑，不新增工具、不新增常驻义务、不强制路由。
- 范围与非目标：只替换已有示例文本并新增一个配置臂，默认仍走计划案 §5 文本；不改 `submit_candidate` 提交路径、评测器、工具调用预算、ADAPT 节拍、并行和结果复用。E2/E3 只是准备，不在本轮落地。

## 设计与成本

- 选择与取舍：`integrations/frontier_engineering/pi_algorithm.py` 在 `DEFAULTS` 增加 `"codemode_prompt": "experiment"`，`_codemode_guidance(target_name, codemode_active)` 三臂输出——codemode 未启用时保持原 "single bash/Python script" 文案（与非 codemode 分支一致）；`"experiment"` 用计划案 §5 文案；`"batch"` 保留旧的 `Promise.all` 文案，便于 E0/E1 在同一冻结源码内切换。选择配置键而非新工具或新提示块，因为这是"提示文案可切换"的最小改动，对照组继续用原文，无需另起分支。
- 为何不能更小：完全不改文本只改配置无法切换两臂；直接在 codemode 分支替换文本会让 E0 对照组无原文可用，因此保留双臂。
- 生命周期：提示进入每次 TASK 请求的既有 `pi_algorithm.py:820` 拼接点；`run_meta` 两处写入 `codemode_prompt`，供事后按运行区分臂。下一次实际请求与官方回执用于判断是否采用，采用需真实后续行动。
- 首次获益路径：Agent 读到 codemode 指引 → 在同一轮内写完整实验程序 → 只回传比较、失败与证据路径 → 一次 `submit_candidate`。不合并的工具调用无需模型介入，因此减少父决策往返。
- 验证记账修正：`pi_extension.ts` 的 `localVerificationTools` 收敛为 `["bash", "powershell"]`。依据是 Pi 扩展文档说明经 `ctx.executeTool()` 的嵌套调用各自发出 `tool_execution_*` 事件，携带 `parentToolCallId`，toolName 为真实内层工具名；因此移除包装工具只去掉"外层成功即算验证"，方向更严格，宁可少记也不误记。
- 新增与移除：新增一个配置键和一个方法；移除一个误报的验证通道。常驻提示篇幅未增加（同一位置替换一行文本），没有新工具、门禁、表单、worker 或管理轮。
- 权限/版本/环境边界：不改变用户授权、子进程取消策略、评测边界与总墙钟/调用限制。`codemode_active` 仍由实际 CLI 版本与工具列表决定，不以 `enable_codemode` 推断。
- 放弃与恢复：若真实运行显示两臂无差异或分数下降，则恢复 `batch` 常量并撤下双臂；若内层验证漏记，则恢复 `"codemode"` 并改为按内层工具名统计。环境历史不可回退，需新样本。

## 运行前实验协议

- 目标证据层级：本轮交付功能正确与脚本/冒烟接线；自主采用和净收益待真实运行。
- 主要变量与比较器：单一变量为 `codemode_prompt`（`experiment` 对比 `batch`），固定源码快照、provider/model/Pi CLI、任务与初态、容器资源、timeout、种子与预算。历史 bc02df0 只作辅助时间点，不能替代同 provider 对照。
- 运行版本与预测：冻结修复版源码与 Pi CLI，`run_meta` 记录 `pi_cli_version`、`codemode_active`、`codemode_prompt`；预期 E1 中每段实验的 TASK 请求中位数下降、总墙钟不升、官方最佳分不降。否定其假设的结果是同工作量下请求数不变，或分下降。
- 模型/provider/推理配置：真实运行前固定并记录，当前未选。引导/探针条件不写入任务提示。
- 独立样本与运行顺序：建议首轮 3 对固定输入筛查，先短程确认提示可见，再扩大样本；配对任务与种子对齐。
- 总预算与停止规则：需用户授权预算后填写；本轮不启动付费运行。
- 主要指标与判定标准：同预算官方最佳分与达到目标分的墙钟为主结果；请求数、输入输出 token、独占等待、重计算秒数、有效复用数、筛掉优质解比例为辅助。分数下降不能因变快而通过。
- 负例：合理不使用 codemode、纯只读批次、长测确实需要重跑、取消后复用已核实结果、并发改变限时解质量。
- 遥测及材料：既有 `run_meta`、Unit Economics、`process-evidence.jsonl`；缺失原始 `session.jsonl` 的运行标为无法核验。

## 实现与验证

- 改动入口：`integrations/frontier_engineering/pi_algorithm.py`（`DEFAULTS`、`_codemode_guidance`、`_prompt_text`、`run_meta`）；`integrations/frontier_engineering/pi_extension.ts`（`localVerificationTools`）；测试 `tests/test_frontier_codemode_guidance.py`、`tests/domain_adapters.test.ts`、`tests/kernel_host_pi_codeact.test.ts`。
- 功能/回归检查（Python 需 `PYTHONPATH=src;integrations;D:\agent\tmp\Frontier-Engineering`）：
  - `python -m pytest tests/test_frontier_codemode_guidance.py` → 5 passed；含 `tests/test_frontier_pi_infra.py` 时 53 passed、2 skipped。
  - `python -m pytest tests/test_frontier_cognitive_pi.py` → 14 passed（含真实 Pi 1.10.0 codemode 冒烟）。
  - `node --experimental-transform-types --test --test-concurrency=1 tests/kernel_host_pi_codeact.test.ts` → 25/25 passed，含新增"包装工具本身不满足 verifyBeforeSubmit"用例。
  - `node --experimental-transform-types --test --test-concurrency=1 tests/domain_adapters.test.ts` → 15/15 passed。
  - 全量 `tests/kernel_*.test.ts` → 328 tests、325 pass、3 fail；用 `git stash push -u` 跑基线确认同样 3 个失败为既有（evolve 畸形批次修复两例、afterSettle 强制审阅一例），非本次引入。
  - `node tools/check_core_boundaries.mjs` → 通过（67 core files, 2 integrations, 3 single-source artifacts）。
- 真实运行对照：未执行，需授权预算；本轮不能声明真实 provider 采用或收益。嵌套事件字段以 Pi 扩展文档为据，未在真实运行中抓包核对。
- 机会漏斗与断点：提示可见性可由 `run_meta.codemode_prompt` 与提示文本断言检查；真实读入、采用与后续行动未知。
- 语义与连续性：提示是同一拼接点的文本替换，压缩后是否仍保留需在真实运行中核对模型输入。
- 成本与任务结果：本轮无运行样本；新增成本为一次方法调用与一个配置键，可忽略。
- 协议偏离：无。

| 证据层级 | 状态 | Provider / environment | 产物及结论边界 |
| --- | --- | --- | --- |
| 功能正确 | 通过定向测试 | 本地 pytest / Node 定向用例 | 文案三臂、默认臂、互斥与验证记账用例通过；限于本地文本与模拟事件 |
| 全链路可达 | 脚本/冒烟接线通过；真实链路未验证 | 本地 mock Pi 与 pytest 夹具；真实 Runner 待测 | 提示进入 `_prompt_text` 与 `run_meta`；真实请求与生产日志待核对 |
| 自主采用 | 未验证 | 真实 provider 普通运行 | 待核对真实后续行动与请求数变化 |
| 净收益 | 未验证 | 受预算约束的独立对照 | 固定墙钟成绩与总成本待比较 |

## 交付决定

- 已支持和未支持的声明：实现与接线已通过本地测试；不声明真实 provider 自主采用或效率收益。
- 决定与依据：保留默认 `experiment` 臂以支持下一次真实运行采集，同时保留 `batch` 臂作为对照；验证记账收敛为 `["bash", "powershell"]` 作为更严格且与文档一致的修正。
- 累积结论：确认了两处可测改动已正确进入提示与策略构建路径；"Agent 会因此把完整实验交给程序"与"总墙钟下降"均未验证。
- 剩余验证与下一可证伪检查：在同冻结版本、同 provider、同预算下跑 E0/E1 配对，先核对短程请求中提示可见，再比较请求中位数与达标墙钟；若请求不变则按计划案 §6 定位未采用的具体步骤。
- 关联 backlog：无新增常驻义务；E2（等量工作夹具）、E3（复用/筛选/并发）与 E4（端到端）尚未开始。
