# Meta-harness 变更记录：Wave 3-A 单 Session 在线自进化修复（W3-1/W3-2/W3-4/W3-5 + Core Boundaries）

日期：2026-12-15（Asia/Shanghai）。状态：Phase 1 实现与工程验证完成（未启动付费运行）。
基线：`tools-only/w3-converged` `a53b3ad` + fast-forward `W3-3` (`2f1fc61`)。
交接源：`C:\Users\qi\.orca\bots\agy\memory\2026-12-15-external-harness-handoff.md`。

## 问题与命题

- 真实失败/机会及材料（`D:\layered-harness\runs\stagec-frontier-paired-r2`）：
  1. **W3-1 (`L3 = 0`)**：`2-full` 中 `skill/method_loop` 在 `stats.json` 为 `reads=9 / invocations=0`，模型自建 `skill/score_noise_gate`、`skill/split_startup_vs_steady`（无 `when`）在 `propose` 中从未被调用（`invocations=0`）；`consult` 在两臂均为 0。检查 `host_serve.ts` 发现：
     - 被动挂载（`matchedSkills` `:1088`、`workflow` `:2653`）与 `read_component`（`:2444`）仅调用 `recordRead`，不产生 `invocations`（此口径正确，不可将 `reads` 虚增为 `invocations`）。
     - `run_skill`（`:2468-2485`）是唯一 skill invocation 入口，但强制发起完整 `callModel` 子调用（额外模型调用+延迟）且仅限 `propose`；模型缺乏零额外模型调用的直接 `run_skill` 绑定路径。
     - `run_tool`（`:2502`）记录了 `recordInvocation`，但遗漏 `bound_use` 与 `used.push(...)`。
     - 匿名 `consult`（`:1905-1908`）成功后未计入 `used`（`components_used`）；且 `actionExamples`（`:952`）末尾提示 `"Do not delegate a decision you can already make."` 抑制委派。
  2. **W3-2 (`carrierCounts` 恒全 0)**：`host_serve.ts:1048` 从 `visible` 读取 `(item as { carrier?: string }).carrier`，但 `Component` 字段为 `kind`，导致 `r2` 全部 31+ 条 `context_report` 的 `carrierCounts` 全 0。
  3. **W3-4 (`evolve` 元数据缺失报错不可操作)**：`r2` `2-full/harness/process-evidence.jsonl` 出现两次 `invalid component changes: ... missing required change metadata: rationale, use_when, expectation` 导致演化回合报废；`evolution_gate.ts` 与 `host_serve.ts` 未共享单一事实源 `REQUIRED_METADATA`，错误文案缺少逐字段语义说明与重试指引。
  4. **W3-5 (`CLBENCH_EVOLUTION` 硬编码与溯源)**：`integrations/continual_learning_bench/qwen_cognitive/system.py:238` 硬编码 `"CLBENCH_EVOLUTION": "1"`，无法运行 `public-history-without-reflection`（`0`）配对基线；`run_meta.json` 缺少 worktree/patch 溯源字段。
  5. **Core Boundaries 残余违例**：`host_serve.ts:1213`（`best_score`/`relative_score`/`paired`/`score`）与 `:2087`（`evaluated_history`）包含任务域字段。
- 窄命题：在不将主动读取（`reads`）虚增为 `invocations`、不引入任务域硬编码的前提下，补齐 `run_skill` 轻量直接调用路径、`run_tool`/匿名 `consult` 遥测与提示可达性，修复 `carrierCounts`、`REQUIRED_METADATA` 可操作恢复、`CLBENCH_EVOLUTION` 开关与 core boundary 违例，使 scripted replay 与单测全部通过且 `check_core_boundaries.mjs` 归零。
- 减少的负担：消除 `run_skill` 强制子调用开销、`evolve` 元数据缺字段整轮报废、以及手动核对 `carrierCounts`/worktree 溯源的人工成本。
- 适用条件、合理不使用条件与推翻条件：当任务无需调用已发布 skill 或无需委派 `consult` 时，`invocations = 0` 仍为合法合理不使用；若仅通过把被动 `reads` 改记为 `invocations` 才使指标大于 0，则直接推翻本方案。
- 范围及非目标：本轮仅覆盖 Phase 1（Zero Paid Runs），不启动付费真实模型运行（Phase 2/3 需用户授权）。

## 设计与成本

- 选择与取舍：
  - W3-1：`run_skill` 保留有 `input` 时的子模型调用兼容路径；当省略 `input` 时直接返回 skill active procedure 并记录 `recordInvocation("skill", ...)` + `bound_use` + `used`（0 额外模型调用）；同步补齐 `run_tool` 的 `bound_use`/`used`、匿名 `consult` 的 `used`、以及 `actionExamples`/`propose` 提示中的 `run_skill`/`consult` 引导。
  - W3-2：`buildContextReport()` 将 `.carrier` 改为 `.kind`。
  - W3-4：`evolution_gate.ts` 导出 `REQUIRED_METADATA` 与 `METADATA_FIELD_DESCRIPTIONS`，`validateChanges` 与 `host_serve.ts` prompt 共同派生；保持 `add`/`revise` 必填三字段、`retire`/`restore` 仅需 `rationale`、`[]` 豁免。
  - W3-5：`system.py` 读取 `os.environ.get("CLBENCH_EVOLUTION", "1")` 并透传至 `host_pi.ts` / `extension.ts`，同时在 `run_meta` 旁补充 worktree/patch 溯源信息（不替换 `manifest.json` `source_hashes`）。
  - Core Boundaries：将 `best_score`/`relative_score`/`paired`/`score` 下沉至 `integrations/frontier_engineering/` `reservedMetricKeys()`；`host_serve.ts:2087` 复用 `adapter.publicContext?.()` / `workspaceContext`。

## 运行前实验协议

- 目标证据层级：功能正确 + 全链路可达（scripted replay / 单元测试，零付费调用）；自主采用与净收益留待 Phase 2 真实配对运行。

## 实现与验证

- 改动入口及实际行为：
  - `packages/cognitive-harness/src/kernel/evolution_gate.ts`：导出 `REQUIRED_METADATA`、`METADATA_FIELD_DESCRIPTIONS`、`formatMetadataSchemaHint()`，使 `validateChanges`/`applyOneChange` 与 prompt 共享单一事实源，缺字段返回逐字段语义说明与可操作重试指引（`add`/`revise` 必填 3 字段，`retire`/`restore` 仅需 `rationale`，`[]` 豁免）。
  - `packages/cognitive-harness/src/kernel/host_serve.ts`：
    - W3-1：`run_skill` 新增无 `input` 直接绑定调用路径（0 额外模型调用，记录 `recordInvocation`、`bound_use` 与 `used`），保留有 `input` 时的子调用；补齐 `run_tool` 成功/失败 `bound_use` 与 `used`；匿名 `consult` 成功记入 `used.push("consult/transient")`；`actionExamples` 与 `propose` system 提示移除对 `consult` 的抑制并提示 `run_skill`/`run_tool`/`consult`。被动 `reads` 保持 `invocations = 0`。
    - W3-2：`buildContextReport()` 将 `.carrier` 改为 `.kind`。
    - W3-4：`evolve` prompt 通过 `formatMetadataSchemaHint()` 派生必填字段说明。
    - Core Boundaries：移除 `host_serve.ts:1213` 重复的领域 metric key 与 `:2087` 的 `evaluated_history` 解构，复用 `adapter.reservedMetricKeys?.()` 与 `publicContext()`/`objectiveContext()`。
  - `integrations/continual_learning_bench/qwen_cognitive/system.py`：读取 `CLBENCH_EVOLUTION`（默认 `"1"`）并透传至 `PiKernel` 与 `get_run_artifacts()`。
  - `integrations/frontier_engineering/algorithm.py`：`_repo_revision_meta()` 补充 `worktree_path`、`patch_bytes`、`patch_sha256` 至 `run_meta.json`。
- 功能/相关回归检查：
  - `node tools/check_core_boundaries.mjs`：**0 违例**（基线 2 → 0）。
  - `tsc -p tsconfig.harness.json --noEmit`：**16 errors**（与基线持平，0 新增）。
  - `node --experimental-transform-types --test tests/kernel_evolution_gate.test.ts tests/kernel_host_serve_resilience.test.ts tests/clbench_extension.test.ts tests/scratch_submission.test.ts`：**128/128 passed**。
  - `PYTHONUTF8=1 PYTHONPATH=src python -m pytest tests/test_frontier_cognitive_adapter.py -q`：**23 failed / 41 passed / 11 skipped**（与基线持平，0 回归）。
  - `PYTHONUTF8=1 PYTHONPATH=src D:\clbench-qwen-cognitive-https\.venv\Scripts\python.exe -m pytest tests/test_clbench_cognitive_timeout.py -q`：**11 passed**。

| 证据层级 | 状态 | Provider / environment | 产物及结论边界 |
| --- | --- | --- | --- |
| 功能正确 | 通过 | Node TS test + pytest (local) | W3-1/2/3/4/5 与 Core Boundaries 工程检查全过 |
| 全链路可达 | 通过 | Scripted replay (`host_serve` / `PiKernel` mock) | `invocations > 0`、`components_used`、`carrierCounts`、metadata 恢复、`CLBENCH_EVOLUTION` 透传已验证 |
| 自主采用 | 未验证 | 需 Phase 2 WSL `ExoCLI` (`glm-5.3-flash`) | 待用户授权付费运行 |
| 净收益 | 未验证 | 需 Phase 2 真实配对对照 | 待用户授权付费运行 |

## 交付决定

- 已支持和未支持的声明：Phase 1 全部代码实现与零付费工程/接线验证已完成；真实模型自主采用（`L3 > 0`）与净收益（L4）仍标记为未验证，待用户授权后进入 Phase 2 真实配对运行。
- 剩余验证与下一可证伪检查：在用户授权后于 WSL `ExoCLI` 运行 `Frontier-Eng Paired (fixed vs full)` 与 `CL-Bench Paired (CLBENCH_EVOLUTION=0 vs 1)`。
