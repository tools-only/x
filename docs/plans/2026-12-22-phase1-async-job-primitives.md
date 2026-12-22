# Meta-harness 变更记录：Phase 1 Host 级受管异步 Job 原语与微内核契约

日期：2026-12-22（Asia/Shanghai）。状态：实现与工程验证完成（真实 provider 对照未验证）。
按 [开发流程](../development-workflow.md) 使用。本文记录效率优化总路线（[Phase 0](2026-12-22-phase0-infra-efficiency-baseline.md) → **Phase 1 异步 Job 原语** → Phase 2 review/队列治理 → Phase 3 上下文折叠）中的 **Phase 1**。

## 问题与命题

- 真实失败/机会及材料：
  - 观察（`JobShop 8b8dcb6`，运行约 10,406s）：
    - `sleep/poll` 轮询 31 次，累计约 `4,268s`（~71 分钟），超过有效模型推理时间（~3,551s）；其中 7 次等待 ≥ 280s。
    - 日志中 Agent 启动后台长计算（`nohup python work/cpsat... &` 等），因只有同步 `bash`（默认 120s、上限 300s）和 25-turn 预算，被迫用 `sleep 300; cat/grep/ls` 手工模拟异步等待，并多次在 300s 处被杀或拖到最后一个 turn 来不及提交。
    - `sleep 300; grep...`、`sleep 290; ls...`、`sleep 280 && ...` 的 `arg_key` 不同，绕过 `ControlPlane` 的 `maxIdenticalToolRepeats=4`。
  - 代码事实（`8b8dcb6`）：`host_pi.ts` 仅暴露同步 `bash`/`powershell`，无异步任务生命周期与完成事件投影；`control_plane.ts` 的 `stableFingerprint` 对原始参数哈希，无法识别变参轮询循环。
- 窄命题：在 Host 层提供受管异步作业工具（`start_job` / `wait_job(timeout_s<=60)` / `get_job` / `cancel_job`），在微内核层定义领域无关的作业状态/事件契约与投影协议，配合自动完成通知、`wait_job`/`get_job` 独立等待配额、`sleep > 60s` 拦截与轮询命令归一化指纹后，Agent 可在不阻塞主循环的前提下执行长计算并及时获取完成通知，且提交/停机前自动清理残留进程。
- 减少的负担：消除 `nohup ... &` + `sleep 300; grep` 的手工调度、300s 超时重跑、turn 预算浪费和“等到最后没时间提交”；避免 L1–L3 自进化出宿主 plumbing。
- 适用条件、合理不使用条件与推翻条件：
  - 适用：需要运行耗时 > 60s 的本地搜索/编译/基准测试的任务（`workspacePolicy.asyncJobs.enabled = true`，Frontier 默认开启）。
  - 合理不使用：短耗时（≤ 60s）本地验证与检查仍直接使用同步 `bash`；`[Background Jobs]` 在无任务时零输出（零常驻 prompt 成本）。
  - 推翻条件：真实运行中 Agent 仍反复触发 `sleep` 轮询或无法通过 `start_job`/`wait_job` 正常推进；`wait_job` 超时误杀后台进程；自动清理未回收任务子进程或误伤宿主进程；`sleep` 拦截/归一化误伤正常实验命令。
- 范围及非目标：
  - 本次范围：Phase 1 微内核异步作业契约、Host `ManagedJobManager`、`host_pi.ts` 接线、Frontier 默认配置开关与单元/集成测试。
  - 非目标：Phase 2 ADAPT 增量证据门禁与队列公平调度、Phase 3 轮询历史折叠与上下文压缩、持久 Python REPL async task/future。

## 设计与成本

- 职责边界与取舍：
  - **微内核**（`async_job_contract.ts` + `event_log.ts`）：领域无关的 `AsyncJobState`/`AsyncJobSummary`/`AsyncJobPolicy` 类型、`[Background Jobs]` 与 `[background_job_completed]` 投影、`detectLongBlockingSleep`、`normalizeToolArgsForRepeat`、以及 `job_started`/`job_completed`/`job_canceled` 事件类型；不含任何 `child_process`/PID/PGID/shell 逻辑。
  - **Host Runtime**（`host_pi_jobs.ts` + `host_pi.ts`）：跨平台进程组管理（POSIX `bash -lc` + detached PGID kill，Windows `cmd.exe` + `taskkill /F /T`）、实时追加日志直写既有 `folded_artifacts/` 目录（零重复存储，直接复用 `read_folded_output(ref)`）。
  - **L1–L3**：不承担通用进程管理或轮询 plumbing。
- 无悬空产物生命周期闭环：

| 机制 / 产物 | 无须询问进入主循环的入口 | 替代的工作 | 下一步真实行动反馈 | 退出 / 清理时机 |
| --- | --- | --- | --- | --- |
| `start_job` 运行态与日志 | `before_agent_start` 的 `[Background Jobs]` 块（仅在有运行中或未读完成任务时注入） | `nohup ... &` + `ps`/`ls` | `wait_job` / `get_job` / `read_folded_output(log_ref)` | `cancel_job` / 超时 / `submit_candidate` / `stop_search` / 新 unit / `session_shutdown` 自动终止 |
| 任务完成通知 | 任意后续 `tool_result` 自动附带 `[background_job_completed]` 与 `log_ref`（一次性消费） | 盲猜唤醒时机 + `sleep 300; grep log` | Agent 读取日志摘要或 `read_folded_output(ref)` 后修订代码/提交 | 投递一次后标记 `announced = true` |
| `sleep > 60s` 拦截与轮询归一化 | `tool_call` 硬阻断并返回引导回执；归一化指纹触发既有 `maxIdenticalToolRepeats` | 变参 `sleep 300/290/280` 空转 | 引导转向 `start_job` + `wait_job(<=60)` | 仅针对 `bash`/`powershell` 轮询意图命令生效 |

- 新增与移除：
  - 新增文件：`packages/cognitive-harness/src/kernel/async_job_contract.ts`、`packages/cognitive-harness/src/kernel/host_pi_jobs.ts`。
  - 新增可选工具（仅在 `asyncJobs.enabled` 时注册）：`start_job`、`wait_job`、`get_job`、`cancel_job`。
  - 新增 `[Execution Surface]` 单行摘要（启用时）与 `[Background Jobs]` 动态块（仅非空时出现）。
  - 新增独立等待配额 `maxWaitCallsPerUnit`（默认 `8`）与连续零新增输出告警 `maxConsecutiveIdleWaits`（默认 `3`）。
- 权限/版本/环境边界：`start_job` 复用 `guardRead` 校验 `cwd`、复用 `commandMentionsDeny` 记录 `job_audit`；`npm run check:boundaries` 保持零领域泄漏。
- 放弃与恢复：配置 `enable_async_jobs: false` 可完整关闭工具注册与 `sleep` 拦截；任意时刻 `cancel_job` / `submit_candidate` / `session_shutdown` 均强制回收运行中任务。

## 运行前实验协议

- 目标证据层级：本次授权范围为**功能正确 + 全链路可达（工程诊断与接线验证）**；真实 provider 的**自主采用 / 净收益**待授权预算后与 Phase 0 基线配对对照。
- 主要变量与比较器：Phase 1 开关（`enable_async_jobs=true`）对比 Phase 0 基线（`enable_async_jobs=false`）。
- 运行版本与预测：基于 Phase 0 工作树实施；预测所有新增 Node/Python 测试及 `npm run check:boundaries` 全部通过。
- 模型/provider/推理配置、任务和初态：工程诊断使用本地真实短寿命 `node -e` 子进程与 `installPiHost` 夹具；无真实 provider 调用。
- 独立样本与运行顺序：单测与边界检查套件顺序执行。
- 总预算与停止规则：纯本地零费用检查；若既有测试或边界扫描失败则立即排查。
- 主要指标与判定标准：`tests/kernel_async_jobs.test.ts`、既有 kernel Node 测试、目标 Frontier pytest、`npm run check:boundaries` 全部 exit 0。
- 负例：短 `wait_job` 超时绝不杀进程、超过并发上限报错、超 `max_wall_s` 转为 `timed_out`、二次 `tool_result` 不重复投递完成通知、无任务时 `[Background Jobs]` 为空、`python bench.py --seed 1` vs `--seed 2` 不被归一化误伤、`asleep`/`sleep 10` 不被拦截、提交/关机自动取消运行中任务。
- 遥测及材料：`process-evidence.jsonl` 中 `job_started`/`job_completed`/`job_canceled`/`job_audit`/`blocking_sleep_blocked` 事件，`event_log.ts` 对应事件类型，测试输出与 `git diff`。

## 实现与验证

- 改动入口及实际行为：
  - `packages/cognitive-harness/src/kernel/async_job_contract.ts`（新增）：纯领域无关契约层（`AsyncJobState`/`AsyncJobSummary`/`AsyncJobPolicy`、`isTerminalJobState`、`formatBackgroundJobsBlock`、`formatJobCompletionNotice`、`detectLongBlockingSleep`、`normalizeToolArgsForRepeat`）。
  - `packages/cognitive-harness/src/kernel/event_log.ts`：扩展 `KernelEventKind` 增加 `job_started` / `job_completed` / `job_canceled`。
  - `packages/cognitive-harness/src/kernel/host_pi_jobs.ts`（新增）：`ManagedJobManager`，支持 POSIX（`bash -lc` + detached PGID kill）与 Windows（`cmd.exe /d /s /c "${command}"` + `windowsVerbatimArguments: true` + `taskkill /F /T`）；实时追加日志直写 `folded_artifacts/<job_id>.txt`，零重复存储。
  - `packages/cognitive-harness/src/kernel/host_pi.ts`：按 `workspacePolicy.asyncJobs.enabled` 条件注册 `start_job`/`wait_job`/`get_job`/`cancel_job`；注入 `[Execution Surface]` 单行摘要、`[Background Jobs]` 动态块（仅非空时出现）与 `tool_result` 一次性 `[background_job_completed]` 通知；在 `tool_call` 中拦截 `sleep > 60s`、对轮询意图命令做参数归一化指纹、为 `wait_job`/`get_job` 提供独立等待配额（默认 `8`）与 `idle_wait_warning`；在 `submit_candidate`/`stop_search`/新 unit/`session_shutdown` 自动取消运行中任务。
  - `packages/cognitive-harness/src/index.ts`：导出 `async_job_contract.ts` 与 `host_pi_jobs.ts`。
  - `integrations/frontier_engineering/pi_extension.ts` 与 `pi_algorithm.py`：默认开启 `enable_async_jobs=True`、`max_concurrent_jobs=2`、`max_job_wall_seconds=600`、`max_job_wait_seconds=60`、`block_long_sleep_seconds=60` 并透传至 `frontier-pi-config.json`。
  - 联调测试捕获并修复的跨平台 bug：`host_pi_jobs.ts` 在 Windows 下调用 `cmd.exe /d /s /c` 时未加外层引号与 `windowsVerbatimArguments: true`，导致内嵌引号命令（如 `node -e "console.log('...')"`）被 `cmd.exe` 转义损坏；已修复并验证通过。
- 功能/相关回归检查：
  - `node --experimental-transform-types --test --test-concurrency=1 tests/kernel_async_jobs.test.ts`：`7 passed, 0 failed in 5.57s`（覆盖 `detectLongBlockingSleep`、`normalizeToolArgsForRepeat`、`formatBackgroundJobsBlock`、真实子进程非杀进程等待超时与 `read_folded_output` 恢复、并发上限/`cancel_job`/`timed_out`、一次性自动完成通知、长 `sleep` 拦截、归一化轮询熔断、`wait_job` 预算豁免与 `idle_wait_warning`、提交/停机自动清理）。
  - 既有 Node 测试（`tests/kernel_control_plane.test.ts`、`tests/kernel_unit_settlement.test.ts`、`tests/kernel_host_pi_codeact.test.ts`）：在同批运行中全部通过（53/53 pass；`kernel_async_jobs.test.ts` 修复后单独跑完 7/7 pass，合计 60/60）。
  - `python -m pytest tests/test_frontier_pi_infra.py tests/test_frontier_pi_recovery.py`：`82 passed, 2 skipped, 14 warnings in 38.56s`（含新增配置默认值与覆盖测试）。
  - `npm run check:boundaries`：exit 0（`Boundary check passed: 70 core files, 2 integrations (continual_learning_bench, frontier_engineering), 3 single-source artifacts verified.`）。
- 真实 run 对照：未运行（本次仅本地零费用工程实现与验证）。
- 机会漏斗与断点：待真实 run 验证。
- 语义与连续性：待真实 run 验证。
- 成本与任务结果：待真实 run 验证。
- 协议偏离：Windows `cmd.exe /d /s /c` 增加外层引号与 `windowsVerbatimArguments: true` 以避免内嵌引号被转义。

| 证据层级 | 状态 | Provider / environment | 产物及结论边界 |
| --- | --- | --- | --- |
| 功能正确 | 通过 | 本地真实子进程 `node -e` + pytest | 7/7 异步作业单测与集成测试、82 passed / 2 skipped Frontier pytest 全部通过 |
| 全链路可达 | 通过（工程夹具层） | `installPiHost` + `read_folded_output` + Frontier config + boundary check | 70 个 core 文件零领域泄漏；完整 `start_job → wait_job/tool_result → read_folded_output → submit/shutdown cancel` 闭环可达 |
| 自主采用 | 未验证 | 无真实 provider 运行 | 本次未授权付费运行 |
| 净收益 | 未验证 | 无真实 provider 对照 | 待与 Phase 0 基线配对对照 |

## 交付决定

- 已支持和未支持的声明：支持声明 Phase 1 代码实现、跨平台单测与工程接线验收完成；不支持声明已在真实 run 中消除 `sleep` 损耗或提升得分（均未实测）。
- 决定与依据：作为 Phase 1 实验候选保留（可通过 `enable_async_jobs: false` 一键回退至 Phase 0）。
- 累积结论：确认了 `folded_artifacts/` 与 `read_folded_output(ref)` 可直接复用为异步任务日志存储而无需第二套存储；确认了 Windows `cmd.exe /s /c` 必须使用外层引号 + `windowsVerbatimArguments: true`。仍未知：真实模型在 `JobShop` 等任务中收到长 `sleep` 拦截引导后能否一次顺利转用 `start_job`/`wait_job`，以及 `maxWaitCallsPerUnit=8` 在真实 25-turn 预算下是否合理。
- 剩余验证与下一可证伪检查：完成 Phase 0 真实基线复测后，在 JobShop 等含长本地搜索任务上开启 `enable_async_jobs=true` 做配对对照，核查阻塞 `sleep` 墙钟占比是否下降 > 70%、300s bash 超时重跑是否归零、Agent 是否自主使用 `start_job`/`wait_job` 且最终分数与总耗时不劣于基线。
- 关联 backlog：无直接 ARC backlog 项变更。
