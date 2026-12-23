# Meta-harness 变更记录：普通工具的执行结果与调用契约（Commit 2）

日期：2026-12-23（Asia/Shanghai）。状态：实现完成；本地定向验证通过，真实 run 未验证。
按 [开发流程](../development-workflow.md) 与 [变更模板](../templates/meta-harness-change.md) 填写；这是「最小化反馈闭环修复」三笔提交中的第二笔。

## 问题与命题

- **真实失败/机会及材料**：F 运行中出现 `tool/preflight@v1` 调用 46 次、调用错误 9 次、`reported_ok=false` 27 次（`empty_source` 23、`compile` 4）的工具，但复盘组件统计只显示调用数与调用错误，不显示工具自己返回的 `ok`/`stage`；同时动态工具描述只有泛化的名称与参数模板，Agent 需要猜测参数结构。工具返回 `{"ok": false, ...}` 是检查器正常完成并报告候选错误，不是调用失败。
- **窄命题**：在通用挂载 Python 工具执行边界提取顶层布尔 `ok` 与有界 `stage`，作为客观结果写入既有 `bound_use` 与 `process-evidence` 事件，并在既有复盘组件统计中暴露 `reported_ok_false`/`reported_stage`；动态工具描述优先附加已有短 docstring，否则在出现首个 `reported_ok !== false` 的成功调用后附加一个成功调用样例。`reported_ok=false` 不计为 `invocation_errors`、不触发失败生命周期或回滚。
- **减少的负担**：Agent 无需从工具文本猜测调用契约，也无需从错误堆栈判断检查器发现候选错误还是工具损坏；复盘可直接看到失败阶段分布与调用错误比例。
- **适用条件、合理不使用条件与推翻条件**：适用于挂载的 Agent-authored Python 工具返回 JSON 对象；无 `ok` 字段时不产生 `reported_ok`，无 `stage` 时不产生阶段计数。非挂载内置工具不经过该提取。推翻条件：真实运行中统计或样例误导 Agent 修改正常工具，或 `reported_ok=false` 仍被生命周期误判为失败。
- **范围及非目标**：只做 Commit 2。不改事件归因评分口径、缓存、反证、`note_need` 或演化频率；不把工具报告内容解释为组件质量结论。

## 设计与成本

- **选择与取舍**：在 `host_pi.ts` 现有 `result()` 上增加可选 `details`，挂载工具返回 `reported` 字段；`tool_execution_end` 仅从 `details` 重新校验并转发 `reported_ok`/`reported_stage` 到已有 `process-evidence` 工具事件；`review_evidence.ts` 按既有组件版本累计，`host_pi_compact_dossier.ts` 的 `buildComponentRegistry` 输出新增字段。复用现有 bound_use/process/registry 三层，不新开旁路文件或数据库。
- **生命周期**：挂载工具执行 → 提取结果事实 → `bound_use` / `process-evidence` → `reviewEvidence` 聚合组件版本 → dossier `components` 行；动态描述在定义、版本变化或成功调用后经 `mountTool` 重新注册。无新门禁、无新管理轮。
- **首次获益路径**：定义工具后下一次工具调用即可看到短 docstring；首次成功调用后下一次调用看到成功样例；下一次 ADAPT 复盘的组件统计中出现 `invocations`、`errors`、`reported_ok_false`、`reported_stage`。
- **新增与移除**：新增 1 个变更记录、3 个纯 helper、每行组件统计最多 2 个有界字段（`reported_ok_false` 与最多 64 字符阶段名）、动态描述最多 240 字符 docstring 或 120 字符样例（输出值/参数各自裁剪）；无新增常驻工具、模型调用或回合。
- **权限/版本/环境边界**：无新权限、环境变量或 schema 版本；沿用现有工具执行与事件写入边界；事件字段经长度限制。
- **放弃与恢复**：移除 `details` 传递与统计字段即可恢复旧行为；事件为追加写入，历史记录不可变，重放仍可验证。

## 运行前实验协议

- **目标证据层级**：本次完成 **功能正确** 与 **全链路可达（工具执行 → 事件 → 复盘统计/描述重注册）**；**自主采用** 与 **净收益** 需真实运行验证。
- **主要变量与比较器**：工具结果事实的展示与描述附加；真实行为对照以 `8fbaa33`（Commit 1 后）为基线，其他因素不变。
- **运行版本与预测**：候选为 `8fbaa33` 工作树上的本变更；真实运行需在授权预算内另行执行。预期：Agent 下一次调用能看到 docstring 或成功样例，复盘能看到报告失败与调用错误分开；否定结果：样例仍无法减少参数猜测，或 `reported_ok=false` 被当成调用失败。
- **模型/provider/推理配置、任务和初态**：本次未启动真实 provider 运行；仅本地 Node 测试。真实对照的 provider/任务/初态待授权后固定。
- **独立样本与运行顺序**：本次无真实样本；下一笔验证在相同基线快照上配对。
- **总预算与停止规则**：零新增 provider 调用；本地测试为免费检查。
- **主要指标与判定标准**：定向断言通过；`bound_use` 与 `process-evidence` 含报告字段；`reported_ok=false` 时 `errors=0`、生命周期不为 `failing`；下一次描述出现样例。真实运行观察工具调用错误率、Agent 是否调整参数。
- **负例**：无 docstring/样例时不追加文本；`reported_ok=false` 不生成成功样例；旧版工具事件无报告字段时统计缺省；超长 docstring/样例被裁剪。
- **遥测及材料**：`tests/clbench_review_evidence.test.ts`（聚合字段）、`tests/kernel_host_pi_codeact.test.ts`（执行、事件、描述、dossier 端到端与 Slice 6 注册表）、`tests/kernel_experiment_outcome_format.test.ts`、`tests/kernel_l3_l5_synergy.test.ts`、`tools/check_core_boundaries.mjs`。

## 实现与验证

- **改动入口及实际行为**：
  - `packages/cognitive-harness/src/kernel/host_pi.ts:458-493`：`conciseJson`、`boundToolDocstring`、`reportedFieldsFromValue`、`boundedReportedFields`；`:1451` 将界定的报告字段写入工具 process 事件；`:2745-2782` 拼接 docstring/样例描述、重新注册挂载工具，执行后记录 `reported`，仅在 `reported_ok !== false` 时保存当前版本的样例。
  - `packages/cognitive-harness/src/kernel/review_evidence.ts:35,46,58-61`：按任务工具调用累计 `reported_ok === false` 与裁剪后的 `reported_stage`，与 `task_invocation_errors` 分开。
  - `packages/cognitive-harness/src/kernel/host_pi_compact_dossier.ts:79-93,145,162,200`：组件统计行（含历史版本）输出 `reported_ok_false`/`reported_stage`；仅有报告失败的活动也保留。
- **功能/相关回归检查**：
  - `node --experimental-transform-types --test --test-concurrency=1 tests/clbench_review_evidence.test.ts tests/kernel_host_pi_codeact.test.ts` → 59/59 PASS（含新增报告结果单测、挂载工具端到端测试与更新的 Slice 6 注册表测试）。
  - `node --experimental-transform-types --test --test-concurrency=1 tests/kernel_experiment_outcome_format.test.ts tests/kernel_l3_l5_synergy.test.ts` → 9/9 PASS。
  - `node tools/check_core_boundaries.mjs` → PASS（70 core files / 2 integrations / 3 single-source artifacts）。
- **真实 run 对照**：未执行（需授权真实 provider 运行）；本地测试只证明提取、接线与统计展示，不证明真实行为收益。
- **机会漏斗与断点**：机会来自 F 运行中 46 次 preflight 调用与 9 次调用错误的对比；本次把工具结果事实接入既有复盘统计并补充动态描述；真实运行中 Agent 是否采用样例、是否重新设计参数待验证。
- **语义与连续性**：没有新增语义判断；`reported_ok=false` 作为事实保留，不改变调用成功率或生命周期失败判定。
- **成本与任务结果**：零新增模型调用/工具调用/管理轮；每条事件最多新增 2 个短字段，每条动态描述最多新增 1 个 240 字符内说明；未做真实任务结果对照。
- **协议偏离**：无。

| 证据层级 | 状态 | Provider / environment | 产物及结论边界 |
| --- | --- | --- | --- |
| 功能正确 | 定向通过 | 本地 Node 25.5.0 + `--experimental-transform-types` | 报告字段聚合、事件传递、描述更新、dossier 行与边界检查通过；不代表真实 provider 采用 |
| 全链路可达 | 本地链路验证通过，真实运行未验证 | 本地 host / 测试事件流 | 挂载工具执行 → bound_use/process-evidence → reviewEvidence → dossier components 已接通；未在新真实运行中验证 |
| 自主采用 | 未验证 | — | 需真实运行观察 Agent 是否读取样例/docstring 并改变参数 |
| 净收益 | 未验证 | — | 需在授权预算内对 `8fbaa33` 与候选做真实运行配对，关注调用错误率与参数修正 |

## 交付决定

- **已支持和未支持的声明**：支持「挂载工具报告结果被提取、与调用失败分开统计、成功样例/短 docstring 进入动态描述」在本地测试与事件链路中成立；不支持「已减少真实调用错误或提升任务得分」——真实运行未做。
- **决定与依据**：保留该改动作为 Commit 2 候选；功能与接线证据充分，符合最小改动和零新语义门禁原则。下一笔为 Commit 3（Cache、反证、主动需求接入现有上下文）。
- **累积结论**：确认工具自报结果可作为客观事实进入既有复盘，而不影响失败生命周期；未确认真实运行中 Agent 如何使用该信息。
- **剩余验证与下一可证伪检查**：在下一轮真实运行中检查动态描述是否出现样例/docstring、Agent 是否据此修正参数，以及复盘是否区分 `reported_ok=false` 与调用错误；若仍未采用，定位为可见性/提示问题。
- **关联 backlog**：无 backlog 状态变更。
