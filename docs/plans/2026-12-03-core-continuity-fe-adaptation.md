# Core 连续性与 FE 结算回执接线

日期：2026-12-03（Asia/Shanghai）。状态：FE 结算索引本地实现与脚本接线通过；其他因素延后。基线 `a1297f2`。

## 问题与命题

- 观察：FE `runtime.ts` 在输入超限时删除已评分交换，只保留一行省略提示；`settled_content` 和 `cycleResult` 的完整历史虽存在，删除后下一次请求的 provider 视图可能不含早期无效候选的诊断。Core 已有 `EpisodeStore`，目前只由 CL 使用。FE `evolve` 的 `action_exhausted` 与固定单次 HTTP timeout 也仍是可能的断点；后两者是独立问题，不能用连续性测试证明。
- 第一窄命题：将已结算的 FE 评分回执机械索引，并把有界失败事实与摘要直接放入下一次 `propose` / `evolve` 用户输入；即使旧交换被投影，脚本 provider 看到的实际请求仍包含失败诊断及最新评分事实。保留 evaluator 原始记录，摘要只标明来源，不替 Agent 决定原因或策略。
- 减少负担：Agent 无需从已淘汰的长源码和历史中重找失败信息；额外输入和持久索引是成本。无新 Agent 动作、worker、必填项或模型调用。
- 适用条件：settle 含真实评分回执且下一请求有上下文空间。无已评分回执时不合成事实；失败诊断缺失时仅标注无诊断。若 provider 请求仍丢失先前反证、当前源码被挤出、摘要误称结论，或故障/延迟增加，则命题不成立。真实模型是否采纳及是否增分仍未知。
- 运行范围决定：本轮只落实第一窄命题。ADAPT stream idle / 输入预算 / bounded retry、FE SSE idle / evolution compact retry、Core compaction 均未实现或验收；将其列为独立因素，不能把本轮局部接线写成整个粘贴计划已完成。Core 压缩原语没有明确调用者前不新增。

## 设计与成本

- 复用 Core `EpisodeStore`，新增有界、原子落盘的中性事实索引 `FactLedger`，用于 FE 已评分失败诊断；输入只显示简短事实和有来源的已结算摘要，最新回执与当前源码优先。`EpisodeStore` 的写入由结算驱动，按已有 receipt sequence 去重；事实以稳定 scope/key 更新，不用 score 变化自动生成未经模型检验的“confirmed”知识。
- 结算（含无效）→ 索引 → 下一次 provider 输入 → 下一回执更新；原始 `history.jsonl`、`model-trace.jsonl` 与 runtime state 仍是完整证据。FE 索引以 pass 为序列、候选路径为 input、评分结果为 receipt；此序列仅标识索引中的结算顺序，不冒充 `history.jsonl` 事件行号。索引随容量淘汰早期条目，原始证据可恢复。旧投影仅修改 provider 视图。零额外父决策与管理轮；FE 每次最多注入 600 字符事实与 900 字符结算摘要（不含标题），字符开销不等于 token 计费。
- Core `evolution_session.ts` 的 ADAPT 同时保留显式 wall deadline；流空闲检测仅在提供可迭代 stream 时生效，mock `result()` 保留旧合同。真实 token 计量只能由 provider usage 确认；静态估算是预检，不可视为准确值。失败重试受剩余轮次、wall 和调用配额约束，不能静默增加未授权消费。
- FE SSE 可选；仅识别 Content-Type 为 event-stream 的流，JSON 路径保留。空闲与外层 wall 是不同边界，分片需在明确间隔内刷新空闲计时，所有计费请求含失败在 `runtime-attempt.json` 留痕。
- 与粘贴计划的纠偏：当前 `demo/arc_layered_extension.ts` 只有 `compactHistory`，不存在 `compactHistoryWithCut`；`tools/check_core_boundaries.mjs` 不自动检测 TS 压缩逻辑重复。计划的 Core 压缩原语若未接入当前 ARC/CL 消费点就是悬空能力；先检查可复用入口，再决定重用或明确延后，不以新增文件冒充接线。另一分支的 ARC 适配不在当前工作树内。
- 不引入游戏词汇或策略指令，保持 Core 向 integration 的单向依赖与服务支撑、Agent 决定。版本/权限、当前调用预算及源文件归属保持现行检查。

## 运行前实验协议

- 目标：免费本地功能正确性和 scripted provider 的 FE 驱动/Node/HTTP 接线。对照：当前代码的定向失败测试与同请求的修改后测试；一次只改变一个主要因素。不启动真实付费 provider。
- 反例：首次 settle/重复 settle、诊断缺失、旧交换省略、超长错误文本、最后一条反证、已用尽调用/墙钟、合法 JSON、SSE 半帧和无限静默、已 abort 的 ADAPT 流、CL 的旧 `result()` mock。
- 判定：定向测试先复现缺失且修复后通过；真实发往 scripted HTTP provider 的消息同时包含失败摘要、最新回执、当前源码；仅空闲时取消流；断线/失败有记录；降级至多一次且不越预算。`node tools/check_core_boundaries.mjs`、`npx tsc -p tsconfig.harness.json --noEmit` 和 FE/CL/Core 相关回归零新失败。
- Provider / 样本 / 成本：本地 Python 与 Node，脚本 HTTP provider/stub scorer；定向 fixture 各正反例，不推断真实模型采用。真实实验需先取得授权预算，固定模型、上下文窗口、推理参数、同类任务与父子调用/时间上限、失败计费口径，并预先确定有效候选率、任务分数、成本与延迟的可接受退化阈值；预算未获授权，样本量和阈值未定。
- 遥测：FE `model-trace.jsonl` 中的 provider 输入、已结算索引、`history.jsonl` 的评分、`runtime-attempt.json` 的调用和 usage。未完成流与未知 usage 单列，不记零。

## 实现与验证

- 实现：Core [fact_ledger.ts](../../packages/cognitive-harness/src/fact_ledger.ts) 按 scope/key 更新、按 scope 封顶并原子持久化；Core `EpisodeStore.render` 增可选来源名，CL 原默认值不变。FE [runtime.ts](../../integrations/frontier_engineering/runtime.ts) 在新 pass 已评分时把候选、有效性、分数、诊断与 facts 写入 `episode-index.json`；无效候选同步写事实索引；重复 settle 由 `evaluatedPass` / `receiptSequence` 去重。下一 `propose` 和 `evolve` 用户消息注入简短事实与已评分摘要，真实来源标作 `history.jsonl`，不替 Agent 解释诊断。
- RED→GREEN：`test_settled_failure_survives_in_actual_next_provider_input` 初次在实际 scripted HTTP 请求中缺失 `syntax error at line 7`；接线后通过。另一次 RED 发现 Core `EpisodeStore` 标题错误指向 CL 的 `public-events.jsonl`，加入来源参数后通过。Core ledger 的首轮 RED 因未导出 `FactLedger`，实现后 2/2；后来增补跨 scope 驱逐反例首次即通过（该反例不是先红测试）。
- 回归：`python -m pytest tests/test_frontier_cognitive_adapter.py -q` → 33 passed, 3 skipped, 1 warning；warning 为已有 Windows GBK subprocess reader `UnicodeDecodeError`。`node --experimental-transform-types --test --test-concurrency=1 tests/fact_ledger.test.ts tests/domain_adapters.test.ts tests/clbench_domain_policy.test.ts tests/cognitive_evolution.test.ts tests/clbench_extension.test.ts` → 34 passed, 0 failed（Node experimental transform warning）。`npx tsc -p tsconfig.harness.json --noEmit` → 无诊断；`node tools/check_core_boundaries.mjs` → 27 Core files / 2 integrations / 3 artifacts 通过。`git diff --check` → 无输出（仅覆盖已跟踪改动，不覆盖新建文件）。未运行仓库所有 Python/Node 测试与真实 provider。
- 扩大回归尝试（均中止，不能算全套通过）：`python -m pytest -q` 运行约 3 分 42 秒后因大量 ARC 路径失败停止，已报告 `35 failed, 265 passed`，其中 `test_arc_harness_smoke.py::test_default_matrix_keeps_all_cases_including_continuous_workers`、`test_arc_creator_grid_handoff_native.py::test_prepared_frames_execute_reusable_diff_with_default_budgets` 等失败；未在基线上复现，不能断言这些失败与本次改动无关。`node --experimental-transform-types --test --test-concurrency=1 tests/*.test.ts` 运行期间出现 ARC/SelfRoot 失败，随后中止，未获得完整汇总；示例为 `a decision shows the game as CH does, after this harness's own sections; CH's loop sections are absent` 及多个 SelfRoot 文件的 pending Promise 报错。专项 FE/Core/CL 回归结果仍以此前完成的定向命令为准，不能上推为全仓库绿色。
- 实际请求：scripted HTTP provider 接收的 `propose` 消息包含候选、诊断和当前源码；`evolve` 消息包含诊断和正确 `history.jsonl` 来源。重复 settle 的两个 JSON 索引均各 1 条。未逐字节测量前后真实 token、context 压力、付费使用与任务分数。
- 无悬空产物：`FactLedger.record` 由 FE 新 pass 结算调用、`render` 由下一 `propose/evolve` 输入消费，随下一评分覆盖/扩充，超过上限按 scope 淘汰；`EpisodeStore.append` 同结算调用、`render` 同 provider 输入消费、原始证据由 `history.jsonl` 恢复。没有新 worker、Agent 动作、硬门禁、必须填写项或管理轮。
- 机会漏斗：脚本观察只能证明本地索引显示和传入；真实机会分母、识别、创作、调用、合理不使用及收益均未测。文字出现在请求中不等于模型采用。
- 成本与连续性：600+900 字符上限只是摘要预算，不是精确 token 上限；跨压缩后的真实认识、排除解释、未完成实验与决策仍未验证。

| 证据层级 | 状态 | Provider / environment | 产物及结论边界 |
| --- | --- | --- | --- |
| 功能正确 | 局部通过 | 本地 Node / Python | ledger 持久/限额、重复 settle、原始来源、FE 回归；其他拟议的 idle/retry 尚未实现 |
| 全链路可达 | FE 脚本链路通过 | FE Python 测试启动 Node runtime → 本地 scripted HTTP provider；CL mock 回归 | 真实发送的 provider 输入包含失败回执；不代表真实模型行为 |
| 自主采用 | 未验证 | 真实 provider 未运行 | 需普通运行日志区分呈现、行动、合理不使用 |
| 净收益 | 未验证 | 独立重复对照未运行 | 得分、有效候选率、父子总成本与延迟未比较 |

## 交付决定

保留本地实验状态，依检查结果修订；真实行为、收益与跨压缩认知质量不因 fixture 通过而提升状态。`docs/deferred-research-todos.md` §A 的 provider 配置归属和 §D 的实际 provider 输入与认识延续仍开放；后续如授权先看真实请求中的失败诊断及模型下一步是否利用或正确舍弃，再比较任务质量和总成本。

## 2026-12-03 EnergyStorage 真实运行与失败诊断

本节是此前运行之后的证据更新，不改变前文免费本地实现的历史范围。用户先授权 Qwen 双臂，随后指定 GLM 重跑及总请求上限从 4 改为 10，再要求只跑 full、去掉每臂 5 次限制并实时报告评分。本轮诊断读取既有轨迹，并通过同一官方 evaluator 重评已保存候选；没有追加 provider 请求、创作新候选或读取 evaluator 源码，没有修改 runtime。

### 实验配置与已完成的运行

任务 `EnergyStorage/BatteryFastChargingProfile`，Frontier revision `bafa7d53162a3b1f128fec396bbde22fe972bf24`，WSL ExoCLI `/root/fe-lean/bin/python` + Node 22.19.0，provider AZ OpenAI-compatible。各次模型 max_tokens=4096、temperature=0.7、timeout=90 秒、retries=0、JSON response、max_turns=4、consult 上限=0；初始候选及 harness 两文件 hash 见各 manifest。运行顺序 fixed→full；后续 full 为独立 fresh run，不承接上一臂组件或最佳候选。比较指标为有效新候选、任务分数、调用/usage/耗时和演化发布→后续使用。各臂样本只有 1 次，模型采样未对齐，不支持净收益或模型性能等价结论。

| 运行 | 预设停止边界 | 实际请求 / 新候选评分 | 最佳分数 / 停止原因 |
| --- | --- | --- | --- |
| Qwen fixed/full | 每臂 1 轮、2 请求、300 秒 | 1/0；2/0，全部超时 | 同初始 71.28056；iterations_exhausted_with_failures |
| GLM fixed/full | 每臂 4 轮、5 请求、600 秒，总请求上限 10 | 5/3；5/1 | 74.57069；73.86436，均 model_budget_exhausted |
| GLM full 重跑 | 4 次候选尝试，launcher 设置安全上限 20 请求 / 1800 秒 | 8/2，653.26 秒 | 同初始 71.28056；iterations_exhausted_with_failures |

产物：[Qwen manifest](../../runs/fe-energy-qwen38-27b-probe-20261203/manifest.json)、[GLM 双臂 manifest](../../runs/fe-energy-glm53-flash-probe-20261203/manifest.json)、[GLM full 重跑 manifest](../../runs/fe-energy-glm53-flash-full-20261203-rerun/manifest.json)。运行本身没有预注册可接受退化阈值或独立重复样本，因此定位为探索诊断，不能作确认性收益验收。重跑的 20 请求 / 1800 秒由 launcher 选定；用户明确取消了 5 次上限，但没有另报精确数额，不能把 launcher 默认值写成用户逐项指定的预算。

### 断点 1：本次 full 没有成功完成 harness 演化

重跑 [history.jsonl](../../runs/fe-energy-glm53-flash-full-20261203-rerun/full/history.jsonl) 的两次 evolve 均约 90 秒 TimeoutError；没有 harness_evolution 记录，运行目录无组件发布文件，evolve history 为空，后续 components_shown / components_used 为空。这只能称为 full 权限开启、演化请求失败后的普通候选搜索，不能说 L1–L5 已闭环运行后发生退化。

上一轮 GLM full 在最后两次请求发布了 memory 和 skill，但发布后调用额度已尽，没有后续候选评分，因此没有组件效果反馈窗口。其 73.86436 是发布前候选分数，不能归因给后来创建的组件。

### 断点 2：评分明细只到 evolve，没有进入 propose

Python 驱动将完整 metrics 放进 evolution_payload.feedback；propose 只接收当前最佳代码与 history。history 的评分事件、runtime cycleResult 和 episode-index receipt 均只保留总分/valid/facts/decision/诊断，不带 metrics。实际 provider 输入审计确认：本次每个 propose 的输入均没有数值化 charge_time_s / max_voltage_v / max_temp_c / time_score 等字段，而 evolve 的输入有这些数值。任务文档中的字段名称不等于实际评测数值；旧 decision 中的假设也不是权威指标。

候选 004 的可见 decision 把候选 001 降分归因于电压/析锂/老化惩罚超过时间收益，据此进一步降低电流；这项归因未被分项证据支持。该运行中，两次能看到分项反馈的 evolve 都超时，propose 无法从现有通用动作读回 evaluator 指标。这是已确认的反馈接线缺口，不应靠开发 Agent 代填任务策略修补。

| 已保存候选 | 原始与本地重评分 | charge_time_s | time_score | thermal_score / voltage_score | plating_loss_ah | degradation_score |
| --- | --- | --- | --- | --- | --- | --- |
| 000 | 71.28056205398363 | 1030 | 0.42563774 | 1 / 1 | 0 | 0.99994700 |
| 001 | 69.53816806372906 | 1071 | 0.39079063 | 1 / 1 | 0 | 0.99994546 |
| 004 | 68.01333251024488 | 1110 | 0.36029457 | 1 / 1 | 0 | 0.99994416 |

三个候选全部有效，温度约 26.8°C，最高电压约 4.03–4.04V，软温度/电压违规均 0。更深的降流没有提高已经满分的温度/电压项，也没有降低本来就为 0 的析锂；充电变慢、time_score 下降，aging_loss 还略升。候选同时改变多个参数，不能用一次负结果确认某个单参数的因果效应。

原始评分来自运行；补充 [reevaluation.json](../../runs/fe-energy-glm53-flash-full-20261203-rerun/analysis/reevaluation.json) 由同一官方 UnifiedTask 对已保存候选的本地重评产生，三个总分与原始逐一一致，零模型调用。这是复现评分的诊断证据，不是 Agent 自主利用证据。

### 断点 3：超时与推理截断是不同故障

8 次实际 HTTP 请求：第 1/4 次 evolve 和第 5 次 propose 为约 90 秒超时；第 2/6/7 次 HTTP 200，但 content 为空、finish_reason=length、4096 completion_tokens 全部是 reasoning_tokens；第 3/8 次成功返回候选 JSON。第 2 次空输出通过下一请求挽救，第 6/7 次连续空输出则使第 3 轮 propose 失败。

因此 failed_model_calls=4 统计的是 4 个失败操作，不是 4 次 HTTP 超时：2 个 evolve 超时操作、1 个 propose 超时操作、1 个连续两次 length 的 propose 操作。协议层只有一次 truncationRecovered 机会；第二次空输出直接 throw，即使 max_turns=4、剩余总请求足够也停止该操作。实际返回 4096 reasoning token 的成功 HTTP 已耗 83–88 秒，与 90 秒整段响应 deadline 很近；这是 timeout 配置脆弱的证据，但没有首包/headers/服务端遥测，无法断言超时由服务端慢或网络某一侧单独引起。

### 断点 4：请求预算放宽后，失败仍消耗固定候选轮次

algorithm.py 的 for index in range(iterations + 1) 在 propose RuntimeError 后直接 continue。第 2/3 轮虽然没有候选，却用掉两次候选尝试；第 4 轮是最后一轮，只 settle、不再 evolve。20 请求与 1800 秒都尚有余额时，4 次尝试已经结束。此次配置没有给“成功演化→后续候选→再次评分→修订”的循环提供足够有效样本。应区分任务候选尝试与有界协议恢复，同时保留每个付费请求的总预算记账；不能靠删除所有停止边界解决。

### 次要观察：上下文与最终选择

最后一次 propose 仍携带 41,720 字符历史 reasoning；reasoning_projection=true，但 removedChars=0、omitted_exchanges=0。近期已结算周期受保护，失败候选尝试没有自己的结算锚点并持续留在同一 cycle。可以确认压缩未去除这些内容，不能据此推断它已导致 HTTP 超时或模型一定利用这些历史。空输出恢复提示也没有改变同为 4096 的输出额度或推理参数，导致重新消耗推理而不提交的负例已出现。

两个新候选的 parent 都是 candidate_000；最终 best_candidate 仍是 candidate_000，best_score 一直为 71.28056。下降的是新试验评分，不是系统把差候选替换成了最优版本。最优保留机制本次正常；缺陷是搜索方向和有效反馈不足。

### 分层结论与下一可证伪检查

| 证据层 | 当前状态 | 边界 |
| --- | --- | --- |
| 功能正确 | 局部正常、存在缺口 | 真实候选评分与最优保留复现；propose 指标路由和失败恢复缺口已确认；未修改修复代码 |
| 全链路可达 | 候选链路通过；演化闭环本样本失败 | provider→候选→官方评测可达；两次 evolve 超时；上一轮只到组件发布、没有后续效果窗口 |
| 自主采用 | 本次无成功演化使用 | 没有发布/调用的完整链；不能把自动索引视作组件采用 |
| 净收益 | 未证明 | 单次不同预算轨迹、只有两个新候选；存在失败用量未知，不支持 full/fixed 的因果优劣结论 |

下一步优先复用现有评分回执通道，把 evaluator 原始数值传给 propose 并检查真实输入；再单独校准 timeout / thinking 与 length 恢复路径，最后区分失败请求恢复和候选轮次。每个因素先用脚本 provider 复现和验证，再在新授权预算下检查真实“演化发布→后续使用→评分反馈”。不新增任务特定优化算法、强制作者要求或外部更强模型。§A provider 配置归属、§D 实际 provider 视图与认识延续仍开放；本次只是把对应缺口定位到了 FE。

可审计汇总：[trace-audit.json](../../runs/fe-energy-glm53-flash-full-20261203-rerun/analysis/trace-audit.json)。本轮仅新增本地诊断产物并更新此记录，未修改 runtime、未追加真实 provider 请求、未提交。


## 2026-12-03 四项通用修复及超时调整验收

状态：实现与免费定向检查完成；真实 provider 采用与净收益未验证。

### 问题与命题

上节真实轨迹定位了公开 metrics 丢失、length 空输出重复耗尽、失败占用候选轮次；另由契约核对发现非 ARC `use:{}` 清空上下文组件和 consult offer。可证伪命题：同样的脚本反馈在下轮 provider 输入保留标量指标；截断恢复请求降低推理设置；失败后在原请求/墙钟预算内补齐候选目标；空 use 继承 eligible 而显式空数组禁用。减少父模型猜测指标、重新选择组件和手工重启失败轮次的负担，不声称这些改动已改善真实任务得分。

范围包含本工作树已有 FE/CL 超时调整及其测试；不改 ARC runtime/共享 resolver、不读任务源码、不增加付费运行、不提交三个既有未跟踪 EnergyStorage launcher。此前诊断段落保留其当时状态。

### 设计与成本、生命周期

复用既有 history、pass facts、cycleResult 和 episode receipt。评测器边界只保留通用标量：最多 64 项、4096 UTF-8 bytes、键长 128、字符串 512，排除嵌套和非有限值；不编造或解释指标。history 自动进入后续 propose；settle 记录 metrics 到既有索引/周期回执；后续真实评测替换最新证据，旧证据按既有窗口退休。bounded metrics 不保证全量字段都进入有界 prompt，完整原始最佳 metrics 仍保存在 result。

length 只保留现有一次恢复机会和原输出额度，恢复提示请求直接提交最小 edits/changes JSON，主请求改为 low；独立 consult 仍用原推理配置。请求/墙钟预算保持。候选主循环以实际已评估数量结束，baseline 不计目标；无效/预检失败的已产出候选仍计评估，传输/协议失败不计。新增 `algorithm.max_consecutive_failures` 默认 3 作为连续失败停止边界，避免零记账的进程故障无限重试；所有实际模型调用继续计入总预算，演化 cadence 按已评估单位计算。

非 ARC 在 domain_policy 解析边界补齐省略选择，保留 exact refs 和显式 []。ARC resolver 不变。Frontier evolve 的 consult 现在也检查当前版本策略的 offer（此前只在 propose 使用 activeUse）。CL 原有选择控制上下文注入、自动角色工具和 consult；手动工具/skill 调用及历史读取保留既有语义，未扩展为沙箱。提示分别描述实际域控制项，并提供可编译的最小 TS 模板；无强制 L5 创建或调用要求。新增提示增加常驻字符成本，未测真实 token/决策收益，不新增 worker 或管理回合。

已有超时改动：CL ADAPT 默认 600s、范围 1..1800，sync 透传边界超时，父等待移除 125s 截断并留 30s；FE evolve 默认至少 300s、可显式覆盖，子进程看门狗计入 finalization/consult、30s 缓冲并保留 wall 限制。

### 运行前实验协议与功能证据

仅免费本地脚本 provider/mock evaluator，Windows Node v25.5.0、conda Python；CL Python 使用项目现有 `D:/clbench-qwen-cognitive-https/.venv/Scripts/python.exe`。不发送真实 provider 请求。负例包括显式空选择、被排除 checker、禁止 consult、非有限/嵌套 metrics、连续失败、总调用不足、空输出与截断 JSON、超时边界。判定为真实路径断言通过且既有定向回归/类型/边界检查通过；不设分数收益判定。

先运行新增断言，确认旧实现对 metrics、low 推理、预算停止原因失败，再修改实现。新增 domain fixture 初次因 TS 字面量推断未到契约断言，修正返回类型为 PolicyResult 后验证继承/显式空和 ARC 语义隔离。

验证结果：

- `python -m pytest -q tests/test_frontier_cognitive_adapter.py`：35 passed、3 skipped；skip 是测试环境外部条件，不算完整 Frontier 官方 runner 验收。新增短暂失败后补足两候选、连续三次失败停止、公开 metrics 到 history/facts 等断言。
- CL 项目 venv `python -m pytest -q tests/test_clbench_cognitive_timeout.py`：10 passed。系统 conda 环境缺少 litellm 的初次失败属环境依赖；未通过 mock 替代依赖掩盖。
- Node 单进程定向集：domain_policy_defaults、frontier_domain_policy、clbench_domain_policy、clbench_orchestration_policy、clbench_extension、layered_orchestration_contract 共 37 passed；之后新增 Frontier consult offer 两例，单独 frontier_domain_policy 共 4 passed。
- `node node_modules/typescript/bin/tsc -p tsconfig.harness.json`：通过。
- `node tools/check_core_boundaries.mjs`：通过，27 core files、2 integrations、3 single-source artifacts。
- 使用 `PYTHONUTF8=1` 运行 Python 子进程检查，避免 Windows 默认 GBK 读取既有 UTF-8 源文件导致测试线程解码失败。

| 证据层级 | 状态 | Provider / environment | 产物及边界 |
| --- | --- | --- | --- |
| 功能正确 | 定向通过 | Windows，本地脚本 HTTP/provider 与 mock scorer | 上列 tests、类型与边界 gate；无 ARC 行为改动 |
| 全链路可达 | 局部通过、完整未验证 | 真实 Node runtime/extension，脚本 provider | settle→索引/选择→后续 HTTP 输入、evolve→consult 可达；未重跑官方远端完整链 |
| 自主采用 | 未验证 | 未追加真实 provider | 模板/选择和脚本调用不能证明模型自主编排 |
| 净收益 | 未验证 | 无新独立对照 | 历史 EnergyStorage 降分不构成修复后收益证据 |

### 交付决定与剩余检查

保留通用修复，提交推送至 `claude/laughing-rhodes-47bf3a`。测试只支持功能与局部接线声明。未来需在用户新授权的付费预算内，以相同模型/初态/预算独立对照，检查真实 metrics 利用、length 恢复、组件发布→后续语义使用→评分反馈及父子总成本；不能把固定 low 当作所有 provider 兼容性或收益保证。§A 的域边界、§C 的父子通信及 §D 的实际输入/认知连续性待办仍开放，本次不据脚本检查勾选。
