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
