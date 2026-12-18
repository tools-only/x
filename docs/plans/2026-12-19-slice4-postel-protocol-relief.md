# Slice 4 变更记录：宿主遵守 Postel 法则——把协议税从 ADAPT 身上收回

日期：2026-12-19（Asia/Shanghai）。状态：实现 + 离线验证完成；真实 provider 净收益未验证。
按 [开发流程](../../docs/development-workflow.md) 使用；沿用 [Slice 3 指南](2026-12-18-slice3-dual-track-projection-and-prompts-guide.md) 的分轨 Dossier、双 Prompt 与渐进式披露基线。

## 问题与命题

- 真实失败/机会及材料：Slice 1–3 之后 ADAPT 的首包已从 ~100 KB 压到 7–10 KB，输入侧不再逼模型做 ETL；但输出侧仍把宿主簿记压给模型。观察自当前代码（`packages/cognitive-harness/src/kernel/host_pi.ts` 的 `reflectTool` 与 `packages/cognitive-harness/src/kernel/evolution_gate.ts` 的 `publish`）：① 命名必须精确匹配 `^[a-z][a-z0-9_]{0,40}$`，否则 `arc_layered_components.ts:584` 抛 `component name must be lowercase letters, digits or underscore`；② `define` 撞名、`redefine` 不存在各自报错，模型要自己查组件表决定 op；③ `{"controls": {...}}` 被 `evolution_gate.ts:313-314` 以 "legacy orchestration top-level controls…" 整批拒绝，模型必须记住多套一层 `policy`；④ sensor 在 input 相位没有 `receipt` 键，模型必须记住写 `args.get('receipt')`；⑤ checker 只认 `{'status': 'supported'|'counterexample'|'unknown', 'witness'}`,写 `{'ok': true}` 会被降级成 unknown；⑥ ADAPT 只有 `maxRounds = 6`，一次格式失误就吃掉一轮深度元思考。以上均为代码观察，非真实 run 统计。
- 窄命题：当 ADAPT 用自然写法的名字、op 或声明式控制对象提交组件时，宿主在同一工具调用内把这些表面差异折叠到规范形式，使该轮不因协议形状失败；被折叠的调用与规范写法产生同一个已发布组件。
- 减少的负担：每个 ADAPT pass 少 1–2 轮纯格式重试（`maxRounds = 6` 中最多占 1/3），Prompt 中段落级的命名/包装/返回键备忘可删。
- 适用条件、合理不使用条件与推翻条件：适用于 `reflect_component` 工具面与 checker 结果解析；不适用于语义拒绝（策略无效、候选曾被回滚、相位错误）——那些仍消耗预算轮并且**不应**被宽限。推翻：若真实 run 中 ADAPT 的格式失败本就接近 0 或宽限轮被用来反复试错而降低决策质量，则本条负收益。
- 范围及非目标：不改 `LayeredComponents` 存储层的 `NAME` 校验与 `evolution_gate` 的显式 legacy 拒绝（仍服务于直接调用 gate 的批量路径与测试）；不改 Prompt 的 `when=` 词表；不合并 sensor/digest/checker/invariant 角色（用户列出的第 2 项，本次未做）。

## 设计与成本

- 选择与取舍：在宿主工具面做归一化，而不是放宽 store 契约。`normalizeComponentName()` 放在 `arc_layered_components.ts` 并导出，供 `evolution_gate.ts`、`host_pi.ts`、`workspace_tool_bridge.ts` 共用同一套折叠规则（幂等；空输入返回空串；数字开头加 `c_` 前缀；截断 41 字符）。`upsert` 与错侧 op 的路由在 `reflectTool.execute` 内用一次 `components.current(kind, name)` 探针完成，不新增存储状态。对象 body 在该处 `JSON.stringify`，再由新增的 `canonicalDeclarativeBody()` 把只含 controls 的对象改写为 `{"policy":{"controls":{...}}}`——只有 controls 的对象被改写，含 `guards/use/flow/evolution` 的对象保持原样并继续撞 gate 的显式拒绝。checker 同义词表 `VERDICT_SYNONYMS` 与 `normalizeCheckVerdict()` 放在 `kernel_runtime.ts` 与已有 `VERIFY` 解析同处；`{ok: bool}` 只有在同时给出 witness/reason 时才升格为判决，裸 `{ok: true}` 保持 `unknown`，避免把本地布尔当证据。sensor 参数改为恒带键 `receipt: null`（input 相位）而非条件展开。格式宽限在 `evolution_session.ts` 内实现：`formatGraceRounds`（默认 2），纯格式轮不推进 `spent`，并记录 `format_grace` 事件。
- 生命周期：机会（ADAPT pass 内的工具调用）→ 宿主折叠（工具执行内，无额外往返）→ 证据（`format_grace` 事件、发布结果内容、`components` 版本）→ 反馈（下一轮 Dossier 的 `components`/`open_findings` 显示已发布版本）→ 失败（语义拒绝不宽限，仍扣轮）。
- 首次获益路径：ADAPT 决策 → 一次 `reflect_component`（自然写法）→ 宿主折叠并发布 → 下一轮 Dossier 出现新组件。合并的步骤：模型不再先查组件表判断 define/redefine，不再手工转义 JSON，不再背诵命名正则。
- 新增与移除：新增 `format_grace` 事件类型与工具结果上的 `format_error` 标记（不进入 Prompt 的常驻字段）；新增 Dossier 可选键 `cross_track_alert`（仅在触发时出现，占一行 <60 字符）；从工程 Prompt 移除命名正则、角色返回键细节、sensor 双相位键差异；从策略 Prompt 移除 2400B 上限与双层包装要求。
- 权限/版本/环境边界：P1/P2/P3 prime 检查、reserved 名单、`validateControls`、可执行策略编译与 dry-run、workflow 编译、候选回滚检查全部保留；`format_error` 只影响预算计费，不影响任何校验结果。
- 放弃与恢复：若真实 run 显示宽限被滥用，把 `formatGraceRounds` 置 0 即恢复旧计费；若折叠掩盖了真实的命名意图冲突，`normalizeComponentName` 的调用点在生产路径上可单独退回。

## 运行前实验协议

- 目标证据层级：本次只达到「功能正确 + 离线全链路接线」；自主采用与净收益需真实 provider 运行。
- 主要变量与比较器：一个主要假设——ADAPT pass 内格式失败轮次占比下降。比较器：旧版（`584de9c`）对同一批任务的 ADAPT 事件序列中的格式失败计数；判据为格式失败轮占比与 pass 总轮次。
- 运行版本与预测：基线 `584de9c`；候选为本次工作树（脏树 diff 见提交）。预测：格式失败轮次下降且完成决策（`apply`/`no_change`）比率不降。
- 模型/provider/推理配置、任务和初态：待定；需与 Slice 3 分轨配置一致（Frontier 工程轨 + 策略轨，`maxRounds = 6`）。
- 独立样本与运行顺序：待定；建议探索样本与确认样本分开。
- 总预算与停止规则：需用户授权付费预算。
- 主要指标与判定标准：ADAPT 格式失败轮占比、每 pass 有效决策数、父子总成本与延迟；接受的退化：无。
- 负例：语义拒绝（策略无效、候选回滚）必须仍扣轮——已在 `tests/cognitive_evolution.test.ts` 覆盖为「非 format_error 结果把 formatOnly 置 false」。
- 遥测及材料：`format_grace` 事件、工具结果 `format_error` 标记、`components` 版本与 `format_error` 比例可从 `process-evidence.jsonl` 统计。

## 实现与验证

- 改动入口及实际行为：
  - `packages/cognitive-harness/src/arc_layered_components.ts`：新增并导出 `normalizeComponentName()`。
  - `packages/cognitive-harness/src/kernel/evolution_gate.ts`：先折叠 `change.name` 再校验，空则报 `component name is required`。
  - `packages/cognitive-harness/src/kernel/host_pi.ts`：`reflectTool` 参数表新增 `upsert`、`body` 接受对象；execute 前部做名称折叠 / op 路由 / 对象 body 序列化 / `canonicalDeclarativeBody`；空名早退；`FORMAT_FAILURE` 容忍 `Error:` 前缀并纳入 `component name must be…`；失败返回经 `formatRejection` 打 `format_error: true`；tool description 同步说明折叠与 upsert。
  - `packages/cognitive-harness/src/kernel/kernel_runtime.ts`：`CheckVerdict`、`VERDICT_SYNONYMS`、`normalizeCheckVerdict()`；sensor 参数恒带 `receipt` 键；checker 结果改走归一化。
  - `packages/cognitive-harness/src/kernel/host_pi_compact_dossier.ts`：新增并导出 `crossTrackAlert()`，`shared.cross_track_alert` 经 `omitEmpty` 自动消失。
  - `packages/cognitive-harness/src/evolution_session.ts`：`format_error` 透传、`formatGraceRounds`（默认 2）、`format_grace` 事件。
  - `packages/cognitive-harness/src/workspace_tool_bridge.ts`：工具名先折叠再校验。
  - `integrations/frontier_engineering/pi_adapt_prompt_engineering.md` / `pi_adapt_prompt_strategy.md`：删除命名正则、角色返回键细节、双层包装与字节上限，新增 `## Looking across the boundary` 一段说明 `cross_track_alert`。
- 功能/相关回归检查（全部为离线/夹具层级，不替代真实 run 验收）：
  - `node tools/check_core_boundaries.mjs` → passed（64 core files / 2 integrations / 3 single-source artifacts）。
  - `node --experimental-transform-types --test --test-concurrency=1 tests/cognitive_evolution.test.ts` → 6/6；新增 2 例：只含格式失败的轮不消耗预算（`maxRounds=1` 下仍跑满 2 轮并记录 1 个 `format_grace`）、宽限耗尽后格式失败成为普通轮（3 轮后 `decision = "incomplete"`）。
  - `tests/kernel_verification_evidence.test.ts` → 7/7；新增 2 例：`pass` / `failed` / `holds` / `{ok:true}+witness` 四组同义词落成 `supported`/`counterexample`；裸 `{ok:true}` 无 witness 保持 `unknown` 且 `coverage.complete = false`。
  - `tests/kernel_host_pi_codeact.test.ts` → 21/21；新增 3 例：`cross_track_alert` 两轨六种输入组合（含单次 invalid 不告警、告警不含建议词）、`My-Tool`→`my_tool` 折叠 + `define` 撞名路由为 redefine + `upsert` 路由 + 对象 body + `my-tool` 退休、缺失名称与 reserved 工具名带 `format_error` 标记。
  - `tests/kernel_evolution_gate.test.ts` / `tests/arc_layered_components.test.ts` / `tests/workspace_tool_bridge.test.ts` 合跑 → 64 tests / 62 pass / 0 fail。
  - 广域回归 `tests/cognitive_evolution.test.ts + kernel_verification_evidence + kernel_evolution_gate + arc_layered_components + arc_layered_extension + workspace_tool_bridge + kernel_review_schedule` → 220 tests / 216 pass / 2 fail，两例均为**改动前既有失败**（`arc_layered_extension.test.ts` 的 `'dormant'` vs `'quarantined'`；`kernel_review_schedule.test.ts` 的 afterSettle cadence），已用 `git stash` 在纯净基线上复现。
  - `PYTHONPATH=src python -m pytest tests/test_frontier_cognitive_pi.py -q` → 14 passed。
- 真实 run 对照：未执行（需用户授权付费预算）。本记录不主张自主采用或净收益。
- 机会漏斗与断点：机会分母 = ADAPT pass 的工具调用数；识别 = 格式失败轮；投入 = 宿主折叠（零往返）；候选 = 已发布组件；装配 = 下一轮 Dossier；语义使用 = 真实 run 中的后续行动；本层全部未测。
- 语义与连续性：跨轨告警是事实行而非建议行，Prompt 明确要求「Weigh it」，但真实 run 中是否据此跨层归因未验证。
- 成本与任务结果：离线检查无 provider 成本；真实成本未测。
- 协议偏离：无中途协议变更；`crossTrackAlert` 为便于直接单测由非导出改为导出（不影响运行时行为）；`formatGraceRounds` 在 `host_pi.ts` 的两处调用点未显式传值，走默认 2。

| 证据层级 | 状态 | Provider / environment | 产物及结论边界 |
| --- | --- | --- | --- |
| 功能正确 | 已验证（离线） | 本地 Node 25 / TS transform、pytest | 新增 7 个测试 + 220 例广域回归；只证明函数与接线 |
| 全链路可达 | 部分 | 同上 | `reflect_component` → gate → store → 下一轮 Dossier 的路径在 `kernel_host_pi_codeact.test.ts` 内跑通；真实 ARC 会话未跑 |
| 自主采用 | 未验证 | — | ADAPT 是否真的改用 `upsert` / 对象 body / 自然命名，需真实 run 事件统计 |
| 净收益 | 未验证 | — | 格式失败轮占比与决策质量需真实 provider 对照 |

## 交付决定

- 已支持和未支持的声明：支持「宿主折叠协议形状且不改变任何校验结果」；不支持「ADAPT 因此产出更好的组件」。
- 决定与依据：保留为默认行为并有测试覆盖；`formatGraceRounds` 默认 2（用户列出的第 4 项），无需配置即可生效。
- 累积结论：确认了格式失败与语义拒绝可以按 `format_error` 标记分离计费；确认了只含 controls 的声明式对象可在工具面安全改写而不放松 gate；仍未确认模型是否真的少交协议税。
- 剩余验证与下一可证伪检查：真实 provider 下运行同一批 Frontier 任务，统计 `format_grace` 事件数与格式失败轮占比；若占比接近 0 则本条可撤回。
- 关联 backlog：`docs/deferred-research-todos.md` 的 D 节（上下文压缩与连续性）与本条的 Dossier 输入侧相邻；本条不改变其状态。
