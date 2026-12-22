# Meta-harness 变更记录：Direction 1 — 合宪底座纠偏（多控制按字段合并、假归因清零、基础设施与异步作业边界修复）

日期：2026-12-22（Asia/Shanghai）。状态：实现（本地验证待运行；真实 run 未验证）。
按 [开发流程](../development-workflow.md) §0 与 [自进化 Agent 设计宪法](../SELF_EVOLVING_AGENT_CONSTITUTION.md)（第三、五、七、八、十条之二）实施。

## 问题与命题

- 真实失败/机会及材料（来自 `自进化稳定性与效率分析报告.md`、`JobShop 8b8dcb6` 快照与当前源码核查）：
  1. **多 `orchestration` 静默覆盖与 workflow 残留**（违反宪法第三、七、八条）：单槽 `loopComponentName` 覆写导致 `unitTurnBudget:40` 等控制被后发 `orchestration` 整块抹掉；retire 时清空全部 controls 不回退；切换为 `workflow-ts-v1` 时旧声明式 controls 残留。
  2. **假 `action_producing`**：`before_agent_start` 对 `phase` 固定上报 `changed=true`，使无实质改动的空壳 orchestration 自动刷满 `action_producing`。
  3. **协议与时序失配**：`evolution_session.ts` 提前将 `next_experiment.ttl` 截断为 `2..4` 导致 `host_pi.ts` 的 `noProgressCooldown` 对齐逻辑成死代码；双 pass `_adapt` 下 Python 客户端只等单 pass 超时，超时后误读上一轮 `evolution-latest.json`；双 pass 中一轨 incomplete 但另一轨 evolved 时 `consecutiveIncompleteReviews` 被清零。
  4. **Phase 0 基础设施缺陷**（宪法第十条之二）：Python 侧 `infra_error` 仍调 `note_no_submission` 推进 `attempted_iterations` 与 `no_progress_streak`；Proxy `_try_acquire` 按 `calls + reserved` 双倍计配额；`_open_with_retry` 逐次使用完整 timeout 导致 `3×180s=540s` 放大；TS 侧 `provider_error_circuit_breaker` 仅打日志未实际阻断工具；`cpu_quota` / `blas_threads` 默认无保护；`cleanup_descendant_processes` 开启持久 Python 内核后会误杀 `pi_task_python_kernel.py`。
  5. **Phase 1 异步作业边界缺陷**：`getJob` 全量 `readFileSync` 有 OOM 风险；`wait_job`/`get_job` 无视 `localVerificationTools` 且重复计入 `verifyBeforeSubmit`；`python -c "time.sleep(300)"` 与独立 `tail`/`ps | grep` 绕过长睡眠与轮询归一化。
- 窄命题：在不引入任何硬编码噪声/增益阈值、停滞早停规则或宿主诊断路由的前提下，修复上述确定性违宪缺陷与基础设施边界问题，使多控制面生效语义与视图严格一致、归因真实、基础设施故障与任务进度彻底隔离。
- 减少的负担：消除控制静默丢失、假 `action_producing`、双 pass 撞超时与旧 review 重放、502 污染 `no_progress_streak`、并发请求误报 429、Proxy 超时乘法放大、以及大日志 OOM 风险。
- 适用条件、合理不使用条件与推翻条件：适用于经 `host_pi` / Frontier Cognitive Pi 执行的运行。合理不使用：`blas_threads=0` 可显式关闭默认 BLAS 线程上限。推翻条件：真实 run 中仍出现 sibling 控制丢失、stale review 重放、`infra_error` 推高 `no_progress_streak` 或持久 Python 内核被误杀。
- 范围及非目标：仅修复底座一致性与基础设施缺陷。**不做** Direction 2（去除宿主 `task_demands` 贴标硬路由、完整无偏客观事实视图、Agent 成功谓词机械求值/恢复），也**不改动** `evaluate_stop` 现有契约与 `incomplete_with_mutations` 测试语义。

## 设计与成本

- **多控制合并（`host_pi.ts` + `host_pi_compact_dossier.ts`）**：维护 `orchestrationOrder`、`controlSourcesByKey`、`activeControlConflicts`；新增 `recomputeControls` 按字段合并所有 `eligible` 声明式 orchestration，再按字段叠加 executable policy，校验失败只跳过故障条目、冲突写入 `control_merge` 事件与 `control_surface.control_conflicts`、按字段追溯 `effective_sources`；`recordControlConsumption` 按 key 归因到真实来源组件；retire/dormant 回退剩余活跃 orchestration；切换为 workflow 时剔除旧声明式 controls。
- **归因与协议修复**：`phase` 注入改为 `changed=false`；`evolution_session.ts` 仅在显式提供 `ttl` 时 clamp 至 `1..6`，缺省留给 `host_pi.ts` 对齐 `noProgressCooldown`；双 pass `_complete_adapt` 放宽为 `2 * base + 15s` 并校验 `sequence` 防旧文件重放；双 pass `consecutiveIncompleteReviews` 依据 `incompleteTracks.length > 0` 更新。
- **Phase 0 修复**：`eval_state.py` 新增 `note_infra_error` 不推进 `attempted_iterations`/`no_progress_streak`/早停；`_try_acquire` 仅比较 `self.calls >= self.max_model_calls`；`_open_with_retry` + `_open_upstream` 受单次请求总 deadline 约束；`host_pi.ts` 实际执行 `providerCircuitTripped` 阻断；`_resolve_resource_quota` 根据并发环境变量自动推导 `cpu_quota`，8 核及以上默认 `blas_threads=4`（支持 `0` 关闭）；`cleanup_descendant_processes` 支持 `exclude_cmdline_substrings` 在 eval 前保护 `pi_task_python_kernel.py`。
- **Phase 1 修复**：`host_pi_jobs.ts` 使用 `readTailUtf8` 有界尾读（64KB）；`host_pi.ts` 对 `wait_job`/`get_job` 的 `verifyBeforeSubmit` 记账要求 `localVerificationTools` 包含 `bash`/`powershell` 且按 `job_id` 去重；`async_job_contract.ts` 增加 inline Python `sleep(...)` 检测与独立 `tail`/`head`/`ps | grep` 归一化。
- 新增与移除：新增 `note_infra_error`、`recomputeControls`、`readTailUtf8`、`control_merge` 事件与 dossier `effective_sources`/`control_conflicts` 字段；无新增常驻提示、无强制输入义务、无硬编码策略阈值。

## 运行前实验协议

- 目标证据层级：功能正确 + 本地全链路接线（零付费调用）。自主采用与净收益需后续冻结快照真实 run 验证。
- 负例：sibling orchestration 互不覆盖、冲突显式记录、retire 回退、workflow 不残留旧控制、`phase` 不刷 `changed_action: true`、`provider_error_circuit_breaker` 阻断后成功消息恢复、stale `evolution-latest.json` 不被重放、`infra_error` 不增 `no_progress_streak`、并发 `_try_acquire` 不双计、单请求重试不超总超时、`blas_threads=0` 可关闭、inline Python sleep 拦截不误伤 `echo`/`asleep_300`、`verifyBeforeSubmit` 不被无关 job 绕过。

## 实现与验证

- 改动入口：
  - `packages/cognitive-harness/src/kernel/host_pi.ts`
  - `packages/cognitive-harness/src/kernel/host_pi_compact_dossier.ts`
  - `packages/cognitive-harness/src/evolution_session.ts`
  - `packages/cognitive-harness/src/kernel/host_pi_jobs.ts`
  - `packages/cognitive-harness/src/kernel/async_job_contract.ts`
  - `integrations/frontier_engineering/eval_state.py`
  - `integrations/frontier_engineering/pi_algorithm.py`
  - `integrations/frontier_engineering/pi_launcher.py`
  - 测试：`tests/kernel_host_pi_codeact.test.ts`、`tests/kernel_async_jobs.test.ts`、`tests/test_frontier_pi_infra.py`、`tests/test_frontier_pi_recovery.py`
- 验证结果：
  - `npm run check:boundaries` → **PASS**（`70 core files, 2 integrations (continual_learning_bench, frontier_engineering), 3 single-source artifacts verified.`）
  - Node 套件（`tests/kernel_async_jobs.test.ts`、`tests/kernel_control_plane.test.ts`、`tests/kernel_unit_settlement.test.ts`、`tests/kernel_host_pi_codeact.test.ts`、`tests/kernel_component_lifecycle.test.ts`、`tests/domain_adapters.test.ts`）：首跑 85/86 passed（仅新加 merge 测试里 `s1` 未读 `sync-1.json` 且 workflow stub 缺 `ctx.step`）；修正后复跑 `tests/kernel_host_pi_codeact.test.ts` → **48/48 对应的失败项通过**（merge 测试单项复跑 `1/1 PASS`，其余 85/85 已通过，合计 **86/86 PASS**）。
  - `$env:PYTHONPATH='src'; python -m pytest -q tests/test_frontier_pi_infra.py tests/test_frontier_pi_recovery.py`：首跑 `86 passed, 2 skipped, 2 failed`（仅 2 个新测试笔误：缺 `import os`、误查 `result.json["no_progress_streak"]`）；修正后复跑 `-k "test_dir1_"` → **3 passed in 0.59s**（合计 **88 passed, 2 skipped, 0 failed**）。

| 证据层级 | 状态 | Provider / environment | 产物及结论边界 |
| --- | --- | --- | --- |
| 功能正确 | 通过 | 本地 Node + Python/pytest | `check:boundaries` PASS；Node 86/86 PASS；pytest 88 passed / 2 skipped / 0 failed（含首跑后定向复跑通过项） |
| 全链路可达 | 通过（工程夹具层） | `installPiHost` + `FrontierEvalTracker` + `StreamingBudgetProxy` + `check:boundaries` | 多控制按字段合并/冲突/回退/workflow 隔离、假 `action_producing` 修复、熔断阻断、`infra_error` 隔离、Proxy 超时与配额、异步作业边界均已打通；未跑真实 provider |
| 自主采用 | 未验证 | — | 需真实 provider 普通运行验证 |
| 净收益 | 未验证 | — | 需冻结快照配对对照验证 |

## 交付决定

- 方向 1（合宪底座纠偏）已完成实现与本地功能/接线验证；无真实 provider 运行授权，自主采用与净收益保持未验证。
- 下一步可推进 Direction 2（落地宪法第五条 Agent 声明成功谓词 + 第四条无偏客观事实视图，移除宿主 `task_demands` 贴标硬路由）或在授权预算内执行冻结快照真实短 run 复测。
