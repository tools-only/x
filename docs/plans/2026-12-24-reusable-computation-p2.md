# 可复用计算（P2）：执行身份、复用键、重复标签与结果持久化

日期：2026-12-24（Asia/Shanghai）。状态：实现候选；真实 provider 运行验收与性能收益未验证。承接 [证据投影修正与 claim 卫生](2026-12-24-evidence-projection-and-claim-hygiene.md)（基线 `363df44`），按 [变更记录模板](../templates/meta-harness-change.md) 填写。

## 问题与命题

- 真实失败/机会及材料：现有重复检测只有 `artifactSha256` 字节比较（`control_plane.beforeToolCall`、`host_serve`、`frontier_engineering/eval_state.py` 的 `sha256` 查重）；语义等价但字节不同的提交会被当成新计算，而字节相同的语义重测只有硬阻断、没有区分“字节重复”与“语义重复”两种事实。`ctx.cache_*` 只提供手工 key/value 读取写入，没有显式执行身份与复用键辅助；已发布工具即使声明为纯计算也每次重新执行；job 只有日志 `log_ref`，终态结果没有可引用的 `result_ref`，也没有可选的 checkpoint/lineage 记录。以上为代码事实，未做真实 provider 轨迹测量。
- 窄命题：把 `artifactHash`（字节、审计）与 `executionIdentity = equivalenceKey ?? artifactHash`（复用）分离，用 `executionIdentity + input_version + params + seed + env_version + evaluator_version + scope` 组成复用键，并且只在三类明确执行边界（adapter evaluator submission、显式 `pure: true` 的已发布工具组件、`ctx.cache_reuse`/`ctx.cache_*`）查询/写入持久结果，可在不改变核心预算/权限门禁的前提下让相同计算跳过重算，同时把字节重复保留为硬门禁、语义重复只记为事实。
- 减少的负担：Agent 不必在重复提交或重复调用同一纯计算时重算/重新等待；ADAPT/TASK 能从事件里看到复用命中/未命中发生在哪一层；显式语义复测（新 seed、噪声复测）不再被字节门禁强行挡住；job 结果有持久引用可恢复。
- 适用条件、合理不使用与推翻条件：仅当调用边界显式提供等价身份或 `pure: true` 时启用；未声明等价身份时保持旧行为（字节重复仍阻断，普通工具不缓存）。合理不使用：随机 seed、改变 params/scope/env/evaluator version 的复测必须 miss 并真实执行；不承诺外层缓存能消除 Python cell 内部循环（例如 30k 次调用）中的重复。推翻条件：相同复用键在改变 seed/params/scope 后仍命中、语义重复被错误硬阻断、或缓存命中导致字节重复门禁失效。
- 范围及非目标：新增 `computation_reuse.ts`、`control_plane` 重复标签、host submission 显式 reuse 边界、`pure` 工具组件结果复用、`harness_ctx` 的 identity/reuse_key/cache_reuse 辅助、`FrontierEvalTracker` 重复标签、job manager 可选 `result_ref/checkpoint_ref/resumed_from`。非目标：不新增 `resume_job`（shell job 没有真实可恢复执行边界；`resumed_from` 仅记录 lineage）、不改预算/权限/版本门禁、不改变默认调度或新增 Agent 必填字段、不改冻结旧 ARC 路径。

## 设计与成本

- 选择与取舍：复用现有 `harnessCacheDir` 下的 `reuse/<reuseKey>.json` 持久文件（原子写入，key 仅 hex，防路径穿越），与 Python `harness_ctx` 使用同一 canonical JSON 复用键；不另建服务或注册表。`PiSubmissionPrepResult` 增加可选 `equivalenceKey`（兼容 `equivalence_key`/`artifactHash` 别名）及 `input_version/params/seed/env_version/evaluator_version/scope`；`getEvaluatedHashes` 可附 `evaluatedIdentities`。`ControlPlane.beforeToolCall` 对字节重复返回 `duplicateKind: duplicate:byte` 并保持阻断；语义重复返回 `action: allow` + `duplicateKind: duplicate:semantic`（仅事实）。`reflect_component(tool)` 增加可选 `pure`、`equivalence_key`、`reuse` 元数据；显式 `pure: true` 的原生挂载工具在成功执行后按复用键存储结果，后续命中直接返回存储值且不重新执行 Python。Job manager 在终态写 `<job_id>_result.txt` 并把 `result_ref` 放入 summary（可用既有 `read_folded_output` 读取）；`checkpoint_ref`/`resumed_from` 仅存续 provenance，`resumed_from` 必须指向本管理器或持久结果存在的 job。
- 生命周期：adapter 提交 → 准备阶段给出字节 hash 与可选语义身份 → 查询复用缓存并记录 `computation_reuse` 事件（boundary=`adapter_evaluator`）→ 字节重复仍由 `duplicate_submission_blocked [duplicate:byte]` 阻断；语义重复记录 `duplicate_submission_semantic` 后继续提交 → receipt 到达后把结果写入复用缓存并登记已评估执行身份。纯工具调用 → 查询缓存 → miss 执行并存储结果，hit 直接返回并在 `bound_details`/`computation_reuse` 中标记 `reuse_hit`。`ctx.cache_reuse` → `reuse_key` 查询 `cache_get` → 命中返回 `reuse_hit: True`，否则执行 `compute()` 并 `cache_put`。
- 首次获益路径：Agent 只需在发布纯计算工具时可选声明 `pure: true`（及可选 reuse 元数据）；adapter 在 prepare 阶段可选提供 `equivalenceKey`/seed/params/scope；Python 侧可选调用 `ctx.cache_reuse`。未声明时无新增义务、行为不变。
- 新增与移除：无新常驻提示块；`reflect_component` 描述新增一句 pure/reuse 说明；process-evidence 新增 `computation_reuse`、`duplicate_submission_semantic` 事件和 `duplicate_kind` 字段；`AsyncJobSummary` 增加可选字段。移除无。
- 权限/版本/环境边界：job 并发、wall 时限、workspace 路径、ADAPT 工具禁表、`--no-context-files`、proposal/权限逻辑均未放宽；复用键包含 evaluator/env/input version 与 scope，改变任一维度即 miss；semantic 重复不绕过字节门禁（相同字节仍先被 `duplicate:byte` 阻断，除非显式 `allow_retest`）。
- 放弃与恢复：删除 `reuse` 缓存目录或忽略新增可选字段即可回到旧行为；job 结果文件为 best-effort 持久化，不引入恢复协议。

## 运行前实验协议

- 目标证据层级：功能正确与本地接线；真实 provider 自主采用、任务收益和成本未授权未测。
- 主要变量与比较器：同一执行身份跨不同字节哈希的复用命中 vs 同身份改变 seed/params/scope 的 miss；`duplicate:byte` 阻断 vs `duplicate:semantic` 仅事实；与本记录基线 `363df44` 的旧行为对照。
- 运行版本与预测：本地 worktree 快照；预测为显式复用键下相同计算只执行一次、改变任一复用维度或未声明边界时仍执行；否定条件见上。
- 模型/provider/推理配置、任务和初态：未授权真实运行，待授权后固定。
- 独立样本与运行顺序：未授权。
- 总预算与停止规则：未授权付费运行；本地测试预算有限。
- 主要指标与判定标准：功能断言、进程事件边界/hit-miss 标签、缓存文件与结果文件持久化、旧测试回归；不以本地测试宣称性能收益。
- 负例：相同字节重复、无 `equivalenceKey` 的普通工具调用、改变 seed/params/scope/input_version/env_version/evaluator_version、未知 `resumed_from`、缓存 key 路径穿越、语义重复后续正常提交。
- 遥测及材料：`process-evidence.jsonl` 的 `computation_reuse` / `duplicate_submission_*`，`reuse/<key>.json`，`<job_id>_result.txt`。

## 实现与验证

- 改动入口：`packages/cognitive-harness/src/kernel/computation_reuse.ts`（新，`executionIdentityOf`/`reuseKeyOf`/`readReuseEntry`/`writeReuseEntry`，index 导出）；`control_plane.ts`（`duplicateKind`、执行身份查重）；`host_pi.ts`（submission prepare/detail/process 事件与 receipt 后写入复用缓存；`reflect_component` 的 `pure`/`equivalence_key`/`reuse`；纯工具命中不执行；job 事件/描述）；`host_pi_jobs.ts` 与 `async_job_contract.ts`（`result_ref`/`checkpoint_ref`/`resumed_from`、终态结果文件）；`harness_ctx.py`（`execution_identity`/`reuse_key`/`cache_reuse` 与 help）；`integrations/frontier_engineering/eval_state.py`（duplicate_kind 与语义重复事实）、`pi_algorithm.py`（duplicate receipt/entry 标签）；测试 `tests/kernel_computation_reuse.test.ts`、`tests/test_harness_ctx_cache.py`、`tests/test_frontier_pi_infra.py`。
- 功能检查：`node --experimental-transform-types --test --test-concurrency=1 tests/kernel_computation_reuse.test.ts`：6/6 通过（复用键维度、字节/语义重复标签、adapter 同执行身份不同字节命中与 seed 变更 miss、字节重复硬阻断、纯工具跨字节版本命中/参数与 scope miss、job result_ref/checkpoint_ref/resumed_from 持久化与未知 lineage 拒绝）。`python -m pytest tests/test_harness_ctx_cache.py tests/test_frontier_pi_infra.py tests/test_frontier_pi_recovery.py -q`：102 passed、2 skipped、16 warnings（含既有 GBK subprocess reader 警告）。
- 相关回归：`node --experimental-transform-types --test --test-concurrency=1 --test-reporter=dot tests/kernel_computation_reuse.test.ts tests/kernel_control_plane.test.ts tests/kernel_host_pi_codeact.test.ts tests/kernel_async_jobs.test.ts tests/kernel_unit_settlement.test.ts tests/kernel_experiment_outcome_format.test.ts tests/frontier_reasoning_projection.test.ts tests/kernel_l3_l5_synergy.test.ts tests/domain_adapters.test.ts tests/kernel_slice_a_diagnostics.test.ts tests/kernel_workflow_use_tracking.test.ts tests/evolution_session_closeout.test.ts tests/experiment_ledger_continuity.test.ts`：全部通过（无失败输出）。`tests/clbench_extension.test.ts`：6 个基线既有失败（lines 199/293/517/1051/1162/1209）不变。`git diff --check`：无空白错误（仅 CRLF 提示）。`npx tsc --noEmit -p tsconfig.harness.json`：39 个基线既存错误（8 个既有文件），本次新增/修改模块未产生新的类型错误。
- 真实 run 对照、机会漏斗、语义与连续性、成本与任务结果：未测（未授权真实 provider）。特别地，未测量真实运行中重复计算究竟发生在 adapter evaluator、纯工具层还是 Python cell 内部循环；本实现不声称外层缓存能消除 cell 内循环（如 30k 次调用）。

| 证据层级 | 状态 | Provider / environment | 产物及结论边界 |
| --- | --- | --- | --- |
| 功能正确 | 本地通过 | 本地 Node/Python 测试 fixture | 执行身份/复用键、命中与 miss、重复标签、结果持久化；真实行为未测 |
| 全链路可达 | 本地接线通过；真实链路未验证 | 本地 fixture；无真实 provider | submission prepare→gate→process 事件→receipt 写缓存；纯工具→缓存；job→result 文件；ctx.cache_reuse |
| 自主采用 | 未验证 | 未授权真实 provider | 不宣称 Agent 会发布 `pure` 工具或使用 `cache_reuse` |
| 净收益 | 未验证 | 未授权配对运行 | 不宣称任务或父子成本改善 |

## 交付决定

- 已支持和未支持的声明：支持显式执行边界下的复用键、语义/字节重复分离、纯计算结果复用、`ctx.cache_reuse` 与 job 结果/lineage 引用；不支持真实采用、性能或成本收益声明。
- 决定与依据：保留为实验性实现候选；未新增 `resume_job`（无真实可恢复 shell job 边界）。
- 累积结论：本地测试确认同执行身份不同字节可命中、改变 seed/params/scope/环境/评测版本会 miss、语义重复不硬阻断而字节重复仍阻断；真实重复发生层级和收益仍未知。
- 剩余验证与下一可证伪检查：授权真实 provider 后，固定快照与预算，测量不同层（adapter evaluator / 纯组件 / Python cell 内部循环）的重复次数、命中后的成本与任务结果；若真实轨迹显示重复主要发生在 cell 内部，应转向在 Python 侧提供显式缓存调用点而非扩大外层缓存。
- 关联 backlog：与延后事项 B/C/D 的父子成本、连续性及可复用计算测量相关；未关闭 backlog 项。
