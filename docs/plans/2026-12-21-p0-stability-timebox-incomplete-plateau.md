# Meta-harness 变更记录：P0 确定性止血（Shell 时间盒、Incomplete Review 语义保真、无进展与 Plateau 计数）

日期：2026-12-21（Asia/Shanghai）。状态：实现（功能验证通过；真实 run 未验证）。
按 [开发流程](../development-workflow.md) 使用；本记录对应三切片路线图中的 Slice 1（后续 Slice 2 为 CodeAct 实验台账 + 上下文瘦身 + 可续分支，Slice 3 为 Plateau 切换协议 + ADAPT 冷却节流）。

## 问题与命题

- 真实失败/机会及材料（基于 `HEAD` `fcfef53` 与 Frontier `opt6`/`opt7` 实跑复盘）：
  1. **无界本地 Shell 执行导致长时锁死**：`opt7` 中增量解码器随机校验脚本在无超时保护下运行 22+ 分钟（99.7% CPU），阻塞整轮。当前 `packages/cognitive-harness/src/kernel/host_pi.ts` 仅对 `runNativePythonSubprocess`（`python_probe`）设置了超时查杀，Pi 内置 `bash`/`powershell` 工具在模型未显式传 `timeout` 时无默认超时，`FrontierPiConfig` / `buildWorkspacePolicy` 也没有配置或钳制默认/最大 shell 超时。
  2. **未完成 Review 被改写为 `"evolved"` 掩盖空转**：`opt7` 3/3 review 均因 `round_budget` 终止（`note=""`，仅含 mutation）；`opt6` 7 次 review 中 3 次 `incomplete`（含 mutation）。当前 `host_pi.ts` 的 `pass1Handoff` 与双 pass 合并 `mergedDecision`，以及 `integrations/frontier_engineering/pi_algorithm.py` 的 `_complete_adapt`，均以 `changed.length > 0 ? "evolved" : ...` 覆盖 `incomplete`，导致 `reviewNoChangeStreak` 被误清零。
  3. **无进展与 Plateau 事实被屏蔽**：`pi_algorithm.py` 在 `action is None` 的非重复 `no_submission` 分支只发 receipt，未调用 `tracker` 记录尝试与递增 `no_progress_streak`；`eval_state.py` 的 `select_parent_for_submission` / `plan_parent` 在 `keep_draft` / `latest` 早退，且 `pi_algorithm.py` 的 `select_parent_for_control` 对显式 `root` / sha 选择直接返回，均未上报 `plateau_active` 及被屏蔽原因（`plateau_suppressed_by`）。
- 窄命题：在不改变核心契约与 `keep_draft` 现有语义的前提下，补齐（a）shell 工具的默认/最大/墙钟钳制超时、（b）`incomplete` review 决定保真、（c）`no_submission` 计数与 `plateau_active` / `plateau_suppressed_by` 如实投影，则运行态不再被单个无超时 shell 脚本无限拖死，ADAPT 与 TASK/结果产物能够准确区分“完成进化”与“半截中断”，且无进展与 plateau 被屏蔽的事实对后续切片和诊断完全可见。
- 减少的负担：消除人工排查 22+ 分钟卡死、伪 `"evolved"` 掩盖空转及 plateau 长期显示为 0 的诊断成本；不增加新模型回合、不新增必填字段或门禁。
- 适用条件、合理不使用条件与推翻条件：适用 —— 所有通过 `host_pi.ts` 挂载 `bash`/`powershell` 且执行 Frontier Pi 闭环的运行。合理不使用 —— 配置显式把 `bash_timeout_seconds` 和 `max_bash_timeout_seconds` 设为 `0`/`null` 时禁用 shell 超时钳制；已完成（非 `incomplete`）且包含组件变更的 review 仍记为 `"evolved"`；`keep_draft` 仍保持工作区草稿（Slice 1 不强行覆写）。推翻条件 —— 若真实 run 中正常本地基准因 120s 默认超时频繁被误杀且模型无法显式传递更高 `timeout`（≤300s），或 `incomplete` 标记导致现有调度出现意外停摆。
- 范围及非目标：仅修改 `packages/cognitive-harness/src/kernel/host_pi.ts`、`integrations/frontier_engineering/pi_algorithm.py`、`integrations/frontier_engineering/pi_extension.ts`、`integrations/frontier_engineering/eval_state.py` 及对应单测。不实现 Slice 2（`harness_ctx` CodeAct 台账/可续分支/上下文瘦身）和 Slice 3（强制 Plateau 切换/ADAPT 冷却）；不启动付费真实 provider run；`packages/cognitive-harness` 保持领域无关。

## 设计与成本

- 选择与取舍：
  - **Shell 超时**：复用 Pi `tool_call` 事件支持原地修改 `event.input` 的现有契约，在 `host_pi.ts` 集中处理 `defaultShellTimeoutSeconds` / `maxShellTimeoutSeconds` / 墙钟剩余钳制，并同步记录到 `bash_audit`（含 `timeout_s` 与 `timeout_patched`）；覆盖顶层和 `codemode` 嵌套调用，不另写包装工具。
  - **Review 决定保真**：沿用现有 `evolution-latest.json`、`adapt-handoff.json` 与 `history.jsonl` 字段，保持 `mutations` / `changed_components` 原样，仅修正 `decision` 覆盖逻辑并新增诊断字段 `incomplete_with_mutations`（双 pass 额外含 `incomplete_tracks`）。
  - **No-progress / Plateau 事实投影**：在 `FrontierEvalTracker` 新增 `is_plateau_active()` 与 `note_no_submission()`；保留 `keep_draft` / `latest` / 显式 parent 的既有行为，仅附加 `plateau_active` 与 `plateau_suppressed_by` 事实，并同步到 `status()`、`.frontier_state.json`、`FRONTIER_NO_PROGRESS_STREAK` / `FRONTIER_PLATEAU_ACTIVE`、prompt `facts` 与 strategy `reviewBrief`。
- 生命周期：
  - Shell 超时：`tool_call` 钩子注入/钳制 `input.timeout` → Pi 内置 shell backend 执行定时查杀 → `bash_audit` 落盘审计。
  - Incomplete 决定：`evolution_session` 返回 `incomplete` → `host_pi.ts` 写入 `evolution-latest.json` 保留 `incomplete` → `pi_algorithm._complete_adapt` 同步写入 `adapt-handoff.json` 与 `history.jsonl` → 后续 `reviewNoChangeStreak` 不再被误清零。
  - No-progress / Plateau：`no_submission` 经 `note_no_submission` 落盘并更新连败 → `select_parent_for_*` / `plan_parent` 标注 `plateau_active` / `plateau_suppressed_by` → 注入 `.frontier_state.json`、`FRONTIER_*` 环境变量、prompt facts 与 strategy dossier。
- 首次获益路径：TASK 发出未带 `timeout` 的 `bash` 脚本时立即受 120s 保护；下次 ADAPT 超时/耗尽 round 后立即在产物中可见 `incomplete`；下次 `no_submission` 或 `keep_draft` 处于平台期时立即在 state/env/dossier 中可见 `plateau_active`。
- 新增与移除：新增可选配置 `defaultShellTimeoutSeconds`/`maxShellTimeoutSeconds`（core）、`bash_timeout_seconds`/`max_bash_timeout_seconds`（Frontier，默认 120/300）；新增诊断字段 `timeout_s`/`timeout_patched`、`incomplete_with_mutations`/`incomplete_tracks`、`plateau_active`/`plateau_switch_after`/`plateau_suppressed_by`、`FRONTIER_NO_PROGRESS_STREAK`/`FRONTIER_PLATEAU_ACTIVE`。无新增工具、worker、门禁或额外管理轮次。
- 权限/版本/环境边界：保留既有路径读写守卫、`bash_audit`、组件版本校验和 `keep_draft` 策略语义；`packages/cognitive-harness` 不出现任何 Frontier/领域特定词。
- 放弃与恢复：三项修改彼此独立且均为向后兼容增量，可分别按文件/配置回退（如将 `bash_timeout_seconds`/`max_bash_timeout_seconds` 设为 `0`）。

## 运行前实验协议

- 目标证据层级：功能正确（单元测试 + 边界检查）。全链路可达（真实 Pi runner）、自主采用与净收益待后续独立运行验证。
- 主要变量与比较器：针对三项确定性缺陷分别添加正负例单测，并与既有 Frontier / kernel 回归测试及 `tools/check_core_boundaries.mjs` 对比。
- 运行版本与预测：工作树 `layered_harness_gap_analysis`（基于 `fcfef53`）。预测：既有相关测试全部保持通过；新增测试精确验证超时注入/钳制、双/单 pass `incomplete` 保真、`no_submission` 计数及 `keep_draft` 下 `plateau_active` 投影。
- 模型/provider/推理配置、任务和初态：本轮无付费真实 provider 调用（本地确定性单测）。
- 独立样本与运行顺序：不适用（无真实 run 样本）。
- 总预算与停止规则：仅本地测试与边界检查，零付费调用。
- 主要指标与判定标准：指定 Node 与 pytest 套件 0 失败；`check_core_boundaries.mjs` 无新增违规。
- 负例：已完成并演化的 pass 仍记为 `"evolved"`；`bash` 显式传合理 timeout（如 45s）不被覆盖；未配置超时上限时不改动 `input.timeout`；`keep_draft` 仍返回 `applied == "keep_draft"`；未达 `plateau_switch_after` 时不设置 `plateau_suppressed_by`。
- 遥测及材料：`bash_audit`、`evolution-latest.json`、`adapt-handoff.json`、`history.jsonl`、`result.json`、`.frontier_state.json`、`FRONTIER_*` 环境变量。

## 实现与验证

- 改动入口及实际行为：
  - `packages/cognitive-harness/src/kernel/host_pi.ts`：
    - `PiWorkspacePolicy` 新增可选 `defaultShellTimeoutSeconds` / `maxShellTimeoutSeconds`；
    - `tool_call` 钩子对顶层与 `codemode` 嵌套 `bash`/`powershell` 调用原地注入/钳制 `input.timeout`（并受剩余墙钟 `maxWallMs - elapsedMs - 10s` 与下限 5s 约束），在 `bash_audit` 记录 `timeout_s` 与 `timeout_patched`；
    - `pass1Handoff` 与双 pass 合并 `mergedDecision` 保留 `incomplete`（不被局部 mutation 覆盖为 `"evolved"`），并在 `evolution-latest.json` 写出 `incomplete_with_mutations`（双 pass 额外含 `incomplete_tracks`）。
  - `integrations/frontier_engineering/pi_extension.ts`：
    - `FrontierPiConfig` 新增可选 `bash_timeout_seconds` / `max_bash_timeout_seconds` 并在 `buildWorkspacePolicy` 透传；
    - `reviewBrief("strategy_l4_l5")` 的 `search_topology` 透出 `plateau_active`、`plateau_switch_after`、`plateau_switches` 及条件字段 `plateau_suppressed_by`。
  - `integrations/frontier_engineering/eval_state.py`：
    - `FrontierEvalTracker` 新增 `is_plateau_active()` 与 `note_no_submission()`（递增 `attempted_iterations` 与 `no_progress_streak`，写 `history.jsonl` / `result.json` 并调用 `evaluate_stop`）；
    - `_write_result()`、`status()`、`select_parent_for_submission()`、`plan_parent()`、`_plateau_parent()` 透出 `plateau_switch_after` / `plateau_active`；保留 `keep_draft` / `latest` 的 `applied` 语义，并在平台期附带 `plateau_suppressed_by`。
  - `integrations/frontier_engineering/pi_algorithm.py`：
    - `DEFAULTS` 新增 `bash_timeout_seconds: 120`、`max_bash_timeout_seconds: 300`，并在 `_write_config` 透传（设为 `0`/`None` 可禁用）；
    - `_complete_adapt` 保留 `decision="incomplete"` 并写入 `incomplete_with_mutations`（以及可选 `termination_reason`、`incomplete_tracks`）；
    - `action is None` 的非重复 `no_submission` 分支调用 `tracker.note_no_submission(...)` 并附带 `no_progress_streak` 到 receipt；
    - `select_parent_for_control`、`_write_state_snapshot`、`_build_runtime_env`、`_prompt_text` 同步上报 `plateau_active`、`plateau_suppressed_by`、`FRONTIER_NO_PROGRESS_STREAK`、`FRONTIER_PLATEAU_ACTIVE`。
  - 测试：`tests/kernel_host_pi_codeact.test.ts` 新增 shell 超时注入/钳制/嵌套/审计/负例测试与单/双 pass `incomplete` 保真/正负例测试；`tests/test_frontier_pi_recovery.py` 新增 `_complete_adapt` `incomplete` 保真测试与 `note_no_submission` + `keep_draft` plateau 投影测试。
- 功能/相关回归检查（本工作树通过 junction 链接共享 `node_modules`，`node_modules/` 已被 `.gitignore` 忽略）：
  - `node tools/check_core_boundaries.mjs` → **PASS**（`66 core files, 2 integrations (continual_learning_bench, frontier_engineering), 3 single-source artifacts verified.`）
  - `node --experimental-transform-types --test --test-concurrency=1 tests/kernel_host_pi_codeact.test.ts tests/kernel_unit_settlement.test.ts tests/domain_adapters.test.ts` → **PASS**（`tests 45, pass 45, fail 0, duration_ms 37849.8094`）
  - `$env:PYTHONPATH='src'; python -m pytest -q tests/test_frontier_pi_recovery.py tests/test_frontier_pi_infra.py tests/test_frontier_evolution_fixes.py` → **PASS**（`66 passed, 2 skipped in 181.88s`）
  - 备注：既有 `test_complete_adapt_preserves_mutations`（未改动）内部等待 `_adapt` 30s 超时，故整套 pytest 耗时约 3 分钟；新增的 `test_complete_adapt_preserves_incomplete_with_mutations` 在 `_AckKernel.send` 中直接写入 `adapt-ack.json` 以避免等待。
- 真实 run 对照：未验证（本轮未授权付费真实 provider 运行）。
- 机会漏斗与断点：Slice 1 属确定性防卡死与事实保真修复，不引入新组件机会漏斗；关键断点已用正负例单测覆盖。
- 语义与连续性：保留 `keep_draft` 现有行为；未完成 review 不再清零 `reviewNoChangeStreak`；`no_submission` 与平台期屏蔽事实落盘进入状态快照、环境变量与 strategy brief。
- 成本与任务结果：不适用（本地确定性测试）。
- 协议偏离：初次 `pytest` 因 60s 命令超时被截断，重跑并等待完成（`66 passed, 2 skipped`）；`node_modules` 初次在工作树缺失，按 `AGENTS.md` 建立 junction 至 `C:\Users\qi\orca\workspaces\layered-harness\frontier-evolution-fixes\node_modules` 后通过。

| 证据层级 | 状态 | Provider / environment | 产物及结论边界 |
| --- | --- | --- | --- |
| 功能正确 | 已验证 | 本地 Node v25.5.0（`--experimental-transform-types`）+ Python 3.12.7 / pytest 7.4.4 | `check_core_boundaries.mjs` PASS；Node 45/45 PASS；pytest 66 passed, 2 skipped, 0 failed。仅证明局部功能与契约正确 |
| 全链路可达 | 未验证 | — | 需真实 Pi runner + Frontier 评估链路端到端验证 |
| 自主采用 | 未验证 | — | 需真实 provider 普通运行验证 |
| 净收益 | 未验证 | — | 需配对真实 provider 运行对照 |

## 交付决定

- 已支持和未支持的声明：已支持“shell 默认/最大/墙钟钳制超时注入与审计”“单/双 pass `incomplete` review 决定保真”“`no_submission` 连败计数与 `keep_draft`/显式 parent 下 `plateau_active` 事实投影”三项功能实现及核心边界无回归；不支持任何真实 run 提分、自主采用或长期运行收益声明。
- 决定与依据：保留 Slice 1 实现，继续作为后续 Slice 2（CodeAct `harness_ctx` 实验台账 + 可续分支 + 上下文瘦身）的基础；暂不升级任何真实 run 默认结论。
- 累积结论：确认三个运行态硬断点均可向后兼容地局部修复而不破坏核心边界或 `keep_draft` 契约；仍未知 120s/300s 默认 shell 超时在真实长跑基准上的误杀率，以及真实模型看到 `plateau_active=true` 后的行为变化。
- 剩余验证与下一可证伪检查：进入 Slice 2 实现后，可在同一快照下用受控预算真实 Frontier run 验证（1）无超时本地脚本是否被 120s/300s 截断并正常恢复，（2）`incomplete` review 是否不再污染 `evolved` 统计，（3）`no_submission` / `plateau_active` 是否如实出现在结果产物中。
- 关联 backlog：无新增；与 `docs/deferred-research-todos.md` 中 D 项（上下文连续性）的后续 Slice 2（CodeAct 实验台账）衔接。
