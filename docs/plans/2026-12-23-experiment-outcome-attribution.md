# Meta-harness 变更记录：实验结算展示实际提交内容（Commit 1）

日期：2026-12-23（Asia/Shanghai）。状态：实现完成；本地定向验证与 F 日志回放通过，真实 run 未验证。
按 [开发流程](../development-workflow.md) 与 [变更模板](../templates/meta-harness-change.md) 填写；这是「最小化反馈闭环修复」三笔提交中的第一笔。

## 问题与命题

- **真实失败/机会及材料**：F 运行（`runs/fe-wave1-ready-20261223/002-F-r0-Cryptographic__SHA-256/harness_pi/experiment-outcomes.jsonl`）中 10 条 `resolved` 结算记录均已保存 `submitted_hypothesis`，但 TASK 的 `[Recent Experiment Outcomes]` 与 ADAPT 的 `l4_and_continuity.recent_experiments` 只展示固定时钉下的原计划 `test`，没有展示收到回执的实际提交。`exp@26` 的提交明确写明结构重写假设已在本地被否定并回退锚点，原计划仍显示「做一次大结构改动」；复盘依据原计划错误归因。旧代码见 `packages/cognitive-harness/src/kernel/host_pi.ts:4431` 与 `packages/cognitive-harness/src/kernel/host_pi_compact_dossier.ts:670`（均位于提交 `7919beb`）。
- **窄命题**：复用已落盘的 `submitted_hypothesis`，让 TASK 与 ADAPT 用同一格式化函数展示「回执判定/评分 + 原计划 + 实际提交」，不新增模型调用、工具、步骤或语义判断，使复盘不再把已否定的提交当成成功实验。
- **减少的负担**：消除父 Agent 回查提交记录或凭原计划推测实际提交的往返与误判；评分归属收到回执的那次提交。
- **适用条件、合理不使用条件与推翻条件**：适用于存在 `submitted_hypothesis` 的已结算实验；无该字段的旧记录明确标为 `submitted=unknown`，不推断；`expired`/`superseded` 保留原有单行状态。推翻条件：真实运行复盘仍错误引用原计划归因，或展示增加导致策略 dossier 预算/可读性回归。
- **范围及非目标**：只做 Commit 1（实验归因展示）。不修改评分口径、台账、缓存、工具执行结果、`note_need`、演化频率；假设是否成立仍由 Agent 判断，运行时不写「成立/否定」结论。

## 设计与成本

- **选择与取舍**：在 `host_pi_compact_dossier.ts` 导出纯函数 `formatExperimentOutcome()`（`:41`），TASK（`host_pi.ts:4435`）与 ADAPT（`host_pi_compact_dossier.ts:701`）共同调用。`resolved` 记录显示为三行：`exp@N [receipt: valid|invalid, score=..., eval=...]`、`Planned:`、`Submitted:`；`Planned` 取 `test`（90 字符上限），`Submitted` 取 `submitted_hypothesis`（120 字符上限），缺失时写 `Submitted: unknown (submitted=unknown)`。`expired`/`superseded` 等非 `resolved` 记录保持原有单行格式，避免额外膨胀。未复用 `hypothesis` 作为提交文本，因为它是钉住时的假设，不是提交内容。
- **生命周期**：实验结算写入 `experiment-outcomes.jsonl`（已有）→ 下一次 TASK 开始与 ADAPT 复盘读取最近记录（已有）→ 同一函数渲染。无新门禁、无新状态、无新幂等点。
- **首次获益路径**：Agent 在下一轮 TASK 或 ADAPT 的既有上下文中直接看到计划/提交差异，无需调用工具。
- **新增与移除**：新增 1 个导出纯函数、1 个单测文件、更新 1 个既有测试的期望格式；无新增常驻工具、字段、提示段落或管理轮次。TASK 每次最多 2 条、ADAPT 最多 4 条记录，`resolved` 每条由 1 行变 3 行（约 +120–200 字符）；策略 dossier 6000 字符硬上限与裁剪机制不变。
- **权限/版本/环境边界**：读写既有 `experiment-outcomes.jsonl` 不改权限与环境；无新 schema；保留 `host_pi.ts` 既有结算写入契约。
- **放弃与恢复**：纯展示改动，回退该函数调用即可恢复旧格式；历史 outcomes 文件不可变，重放可验证新旧格式。

## 运行前实验协议

- **目标证据层级**：本次完成 **功能正确** 与 **全链路可达（TASK/ADAPT 接线）**；**自主采用** 与 **净收益** 需独立真实运行验证。
- **主要变量与比较器**：同一 F 日志分别按旧版与新版格式渲染，检查复盘材料是否呈现提交与原计划差异；真实行为对照用 `7919beb` 基线 vs 本候选，保持其他因素不变。
- **运行版本与预测**：候选为 `7919beb` 工作树上的本变更；真实运行需在授权预算内另行执行。预期：复盘材料包含 `Submitted:`，`exp@26` 的本地否定事实可见；否定结果：材料仍只显示计划或无法区分计划/提交。
- **模型/provider/推理配置、任务和初态**：本次未启动真实 provider 运行；F 日志来自既有运行，仅作离线回放。真实对照的 provider/任务/初态待用户授权后固定。
- **独立样本与运行顺序**：本次无真实样本；下一笔提交/验证在相同基线快照上配对。
- **总预算与停止规则**：零新增 provider 调用；本地测试与日志回放为免费检查。
- **主要指标与判定标准**：格式断言通过、TASK 与 ADAPT 均包含提交内容、预算测试通过；真实运行观察 Agent 是否依据提交内容修正实验归因。
- **负例**：无 `submitted_hypothesis` 的历史记录显示 `submitted=unknown`；`expired`/`superseded` 保持原状态样式；超长提交被裁剪。
- **遥测及材料**：`tests/kernel_experiment_outcome_format.test.ts`（格式单元）、`tests/kernel_l3_l5_synergy.test.ts`（TASK/ADAPT 接线）、`tests/kernel_host_pi_codeact.test.ts`（dossier 预算）及 F 日志回放输出。

## 实现与验证

- **改动入口及实际行为**：
  - `packages/cognitive-harness/src/kernel/host_pi_compact_dossier.ts:41-64`：新增 `formatExperimentOutcome()`；`:700-702` ADAPT 的 `recent_experiments` 改用它。
  - `packages/cognitive-harness/src/kernel/host_pi.ts:2` 导入函数；`:4435` TASK 的 `[Recent Experiment Outcomes]` 改用它。
  - `tests/kernel_l3_l5_synergy.test.ts`：断言 TASK 与 strategy dossier 的新格式（`exp@2 [receipt: valid, score=96.5, eval=15s]` + `Planned:` + `Submitted:`）。
  - `tests/kernel_experiment_outcome_format.test.ts`：新增 resolved 归因、缺失提交、expired/superseded 保留三个用例。
- **功能/相关回归检查**：
  - `node --experimental-transform-types --test --test-concurrency=1 tests/kernel_experiment_outcome_format.test.ts tests/kernel_l3_l5_synergy.test.ts` → 9/9 PASS。
  - `node --experimental-transform-types --test --test-concurrency=1 tests/kernel_host_pi_codeact.test.ts` → 54/54 PASS（含 6000 字符策略 dossier 与预算用例）。
  - `node --experimental-transform-types --test --test-concurrency=1 tests/clbench_domain_policy.test.ts tests/kernel_workflow_feedback_budget.test.ts` → 27/27 PASS。
  - `node tools/check_core_boundaries.mjs` → PASS（70 core files / 2 integrations / 3 single-source artifacts）。
- **F 日志离线回放**（实际输出节选）：
  - `exp@12 [receipt: invalid, eval=2s]`，`Submitted: it7: compute-side optimization instead of pinned 2-stream interleaving ...`
  - `exp@26 [receipt: valid, score=112.49860714704708, eval=4s]`，`Planned: Build one candidate (... diff >100 lines vs anchor) implementing one big str…`，`Submitted: exp@26 structural-rewrite hypothesis FALSIFIED locally: rolling-16-word message-schedule scalar rewrite ...`
  - `exp@20`、`exp@34` 同样同时显示回执、原计划与实际提交。
  - 回放证明复盘材料能看到实际提交与原计划区别，`exp@26` 已本地否定的事实不再被原计划掩盖。
- **真实 run 对照**：未执行（需授权真实 provider 运行）；离线回放只证明格式与 TASK/ADAPT 读取链路，不证明真实行为收益。
- **机会漏斗与断点**：机会来自 F 复盘 10 条 `resolved` 均具备 `submitted_hypothesis`；本次接入 TASK 与 ADAPT；真实运行中是否被 Agent 采用及是否改变决策待验证。
- **语义与连续性**：没有新增语义判断；旧记录缺失提交文本时显式暴露未知，而不是退回计划伪装成提交。
- **成本与任务结果**：无新增模型调用、工具调用、管理轮次；仅既有上下文中每条约增加 2 行文本。未做真实任务结果对照。
- **协议偏离**：无；F 回放使用历史日志而非新运行。

| 证据层级 | 状态 | Provider / environment | 产物及结论边界 |
| --- | --- | --- | --- |
| 功能正确 | 定向通过 | 本地 Node 25.5.0 + `--experimental-transform-types` | 新增格式单测、TASK/ADAPT 接线断言、54 项 host 测试与边界检查通过；不代表真实 provider 采用 |
| 全链路可达 | 模板与 F 日志离线回放通过，真实运行未验证 | 本地 host / 历史 F 日志 | `experiment-outcomes.jsonl` → TASK prompt / ADAPT dossier 已接通；未在新真实运行中验证 |
| 自主采用 | 未验证 | — | 需真实运行观察复盘是否依据 `Submitted:` 修正实验判断 |
| 净收益 | 未验证 | — | 需在授权预算内对 `7919beb` 与候选做真实运行配对 |

## 交付决定

- **已支持和未支持的声明**：支持「回执评分的归属、原计划与实际提交同屏展示、缺省标记」在本地测试与 F 离线回放中成立；不支持「已改善真实任务得分/复盘决策」——真实运行未做。
- **决定与依据**：保留该改动作为 Commit 1 候选；功能与接线证据充分，符合最小改动和零新语义门禁原则。下一笔为 Commit 2（工具声明的执行结果与调用契约）。
- **累积结论**：确认了展示层的错误归因已可在既有数据上修复；未确认真实行为收益和是否需要在 Commit 2 中扩大 `Submitted` 截断长度。
- **剩余验证与下一可证伪检查**：在下一轮真实运行中检查 TASK/ADAPT 是否出现 `Submitted:`、是否仍有 Agent 将原计划当作提交结果的复盘记录；若出现则定位为采用/提示问题而非数据缺失。
- **关联 backlog**：`docs/plans/2026-12-23-unified-derived-cache-and-cadence.md` 的后续 Commit 2/3；无 backlog 状态变更。
