# Meta-harness 变更记录：路线 B — 脱离 incumbent 出口、L1 模块化 Python 库与 L4 干净视角升级

日期：2026-12-22（Asia/Shanghai）。状态：实现完成（本地验证待运行；真实 run 未验证）。
按 [开发流程](../development-workflow.md) §0 与 [自进化 Agent 设计宪法](../SELF_EVOLVING_AGENT_CONSTITUTION.md) 实施。

## 问题与命题

- 真实机会（延续 Energy / Frontier 复盘，继路线 A `e47b4f4` 之后）：
  1. **Incumbent 实现引力**：每轮 Task 默认把 `best` 或 `init.py` 写进工作区，缺乏零风险、仅保留接口契约的干净起草出口；
  2. **L1 能力载体偏小**：单函数 `def <name>(args)` 契约适合微型 guard，不适合沉淀多函数/类求解库、可行域投影器或校准评测器；
  3. **L4 独立视角能力受限**：`consult(readonly_verify=true)` 缺少 `list_workspace_files` / `read_process_evidence`，且 `python_probe` 缺少受保护目标文件回滚守卫，默认只有 4 轮。
- 窄命题：在不引入平行新框架、零领域硬编码的前提下，复用现有层补齐三个通用引擎：
  1. **L5 `parentSelection: "clean_slate"`**：通过 stdlib `ast` 生成仅含顶层公开函数/类签名与 docstring 的接口骨架（剔除 incumbent 实现体、常量与 helper import），`./.archive/best<ext>` 与脏草稿备份完全保留；
  2. **L1 `role: "library"`**：可版本化的多函数/类 Python 模块，不占用 LLM JSON 工具列表，直接导出至 `.harness_tools/<name>.py` 供 `import`，带 fail-open 函数级调用遥测（`HARNESS_TOOL_USE_LOG`）、`test_args` 预发布实测与 `success_predicate` 回滚清理；
  3. **L4 `consult(readonly_verify=true)` 升级**：复用 `listWorkspaceFiles`、`executeReadProcessEvidence` 与 `snapshotProtectedTargets`/`verifyAndRevertProtectedTargets`，并将 Frontier 默认 `maxVerifyRounds` 升至 `10`（超时按轮数弹性放宽至 `120s..300s`）。

## 改动清单

- `integrations/frontier_engineering/eval_state.py`：新增 `build_clean_slate_stub`。
- `integrations/frontier_engineering/pi_extension.ts`：`PARENT_SELECTION_MODES` 与 `control_valid_domains.parentSelection` 新增 `"clean_slate"`；`consultPolicy.maxVerifyRounds` 升至 `10`。
- `integrations/frontier_engineering/pi_algorithm.py`：接线 `clean_slate` 分支与 `_prompt_text` 客观提示。
- `packages/cognitive-harness/src/layered_orchestration_contract.ts`：`TOOL_ROLES` 新增 `"library"`。
- `packages/cognitive-harness/src/workspace_tool_bridge.ts`：`validatePythonTool(name, source, role?)` 支持 `library` 多函数/类校验。
- `packages/cognitive-harness/src/kernel/evolution_gate.ts`：向 `validatePythonTool` 透传 `role`。
- `packages/cognitive-harness/src/kernel/host_pi.ts`：实现 `role: "library"` 导出包装、跳过 LLM mount、`test_args` 实测；升级 `consult(readonly_verify=true)` 工具集与受保护文件守卫。
- `integrations/frontier_engineering/pi_adapt_prompt_unified.md`：简述 `role="library"`、`consult(readonly_verify=true)` 与 `parentSelection: "clean_slate"` 三项领域无关能力。

## 验证结果

- `npm run check:boundaries` → **PASS**（`70 core files, 2 integrations (continual_learning_bench, frontier_engineering), 3 single-source artifacts verified.`）
- Node 核心/适配器 9 文件（`kernel_component_lifecycle`、`kernel_host_pi_codeact` 54/54、`kernel_async_jobs`、`kernel_control_plane`、`kernel_unit_settlement`、`kernel_l3_l5_synergy`、`kernel_workflow_use_tracking`、`kernel_slice_a_diagnostics`、`domain_adapters`）→ **112/112 PASS**（`68.3s`）
- Frontier pytest 3 文件（`test_frontier_pi_infra`、`test_frontier_pi_recovery` 36/36、`test_frontier_cognitive_pi`）：`test_frontier_pi_infra` + `test_frontier_cognitive_pi` 在上一轮 **71/71 passed, 2 skipped**；补齐 `eval_state.py` 中 `import ast` 后重跑 `test_frontier_pi_recovery.py` → **36 passed in 44.37s**（合计 **107 passed, 2 skipped, 0 failed**）。

| 证据层级 | 状态 | Provider / environment | 产物及结论边界 |
| --- | --- | --- | --- |
| 功能正确 | 通过 | 本地 Node + Python/pytest | `check:boundaries` PASS；Node 112/112 PASS；pytest 107 passed / 2 skipped / 0 failed |
| 全链路可达 | 通过（工程夹具层 + 本地 Pi 1.10.0 RPC） | `installPiHost` + `FrontierPiAdapter` + `eval_state.build_clean_slate_stub` + pinned Pi CLI | `clean_slate` 接口骨架剥离实现体与常量；`role="library"` 跳过 LLM mount、导出 `.harness_tools/<name>.py`、函数级遥测与 `success_predicate` 回滚清理通过；`consult(readonly_verify=true)` 暴露列表/证据工具并回滚篡改目标文件 |
| 自主采用 | 未验证 | — | 需真实 provider 运行验证 Agent 是否主动调用 `clean_slate`、`role="library"` 与 `consult(readonly_verify=true)` |
| 净收益 | 未验证 | — | 需真实 provider（先核查 `run_meta.json` 中 `codemode_active` / `pi_version`）配对实验验证 |
