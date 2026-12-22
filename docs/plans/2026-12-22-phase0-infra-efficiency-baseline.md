# Meta-harness 变更记录：Phase 0 基础设施效率基线修复（Proxy 错误治理 + 孤儿进程清理 + CPU/线程配额）

日期：2026-12-22（Asia/Shanghai）。状态：实现与工程验证完成（真实 provider 复测未验证）。
按 [开发流程](../development-workflow.md) 使用。本文记录效率优化总路线（Phase 0 → Phase 1 异步 Job 原语 → Phase 2 review/队列治理 → Phase 3 上下文折叠）中的 **Step 1 / Phase 0 确定性基础设施基线修复**；Phase 1–3 不在本次实现范围内。

## 问题与命题

- 真实失败/机会及材料：
  - 观察（`JobShop 8b8dcb6`，15:08 快照，运行约 3h20m，日志口径约 10,406s）：
    - 模型 502 超时 11 次 × 120s ≈ 1,321s（0 token，占模型耗时 ~27%、总墙钟 ~13%），但汇总字段 `failed_model_calls=0` 未暴露。
    - 阻塞 `sleep/poll` 轮询 31 次 ≈ 4,268s（~71 分钟，多次达到 280–300s bash 上限）。
    - 官方评估 8 次累计 ~1,252s，耗时轨迹 `40.8s → 146.1s → 276.8s → 315.5s → 350.2s`，后期回落到 `39–43s`。
    - 模型调用 P50 5.7s、P90 97.2s、max 300.2s；23 次 >60s 调用累计 ~2,312s 仅消耗 ~270k token。
  - 观察（`Frontier lite`，运行约 3h54m，0/10 完成）：192 核机器 load average ~375（接近 2× 过载），同时运行 4 个 lite 任务 + 1 个 JobShop。
  - 代码事实（`8b8dcb6`）：
    1. `StreamingBudgetProxy`（`integrations/frontier_engineering/eval_state.py`）硬编码 `timeout=120.0`（`pi_algorithm.py` 未透传 `cfg.llm.timeout`），`_try_acquire()` 预扣额度后 502 不退还；`_proxy_request` 在 `not allowed` 分支误调 `_release()`；`pi_algorithm.py` 从未把 `proxy.upstream_errors` 同步到 `tracker.record_model_usage(failed=...)`。
    2. `host_pi.ts` 的 `message_end` 恒定上报 `recordModelOutcome({ ok: true })`，`pi_extension.ts` 未配置 `maxConsecutiveProviderErrors`，`ControlPlane` 熔断器形同虚设；502 导致的空轮次可能按普通 `unknown`/`valid: false` 计入 `invalid` 并触发 ADAPT review。
    3. `cleanup_descendant_processes`（`integrations/frontier_engineering/pi_launcher.py`）仅按 `/proc` 的 `ppid` 树清理 `pi.pid` 后代，`nohup ... &` 脱离父壳被 PID 1 收养后彻底逃逸清理。
    4. `pi_launcher.py` 仅透传 `OMP_NUM_THREADS`/`OPENBLAS_NUM_THREADS`/`MKL_NUM_THREADS` 而不钳制，缺乏 `FRONTIER_CPU_QUOTA` / BLAS 线程配额注入。
  - 推测：`nohup` 孤儿进程叠加 5 个并发任务无线程配额放大了官方评估耗时（40.8s → 350.2s）；proxy 120s 断流 + 无退避重试与上游排队叠加放大了 502 损耗。需在真实运行中验证。
- 窄命题：在 Frontier Cognitive Pi 运行路径上，修复 proxy 分段超时/有限重试/预算退还/熔断/延迟遥测、打通 `failed_model_calls` 与 `infra_error` 隔离、补齐基于 `FRONTIER_RUN_SCOPE` 的孤儿进程清理及可配置 CPU/BLAS 线程配额后，基础设施故障不再被掩盖或误计为任务失败，脱离父树的后台孤儿可在评测前与退出时被回收，且所有后续实验臂共享一个干净、可归因的确定性基线。
- 减少的负担：消除 `failed_model_calls=0` 假零统计、502 误扣模型调用预算与误唤 ADAPT review、孤儿进程抢占官方评测 CPU 的隐蔽干扰，以及开发/排障时缺少 TTFB vs total 拆分的盲区。
- 适用条件、合理不使用条件与推翻条件：
  - 适用：所有 Frontier Cognitive Pi 运行（`evolution_arm=full|fixed|...`）。
  - 合理不使用：`cpu_quota` / `blas_threads` 为 `None` 且环境未设时，不强行改写线程数；bare `StreamingBudgetProxy` 默认 `max_retries=0`、`circuit_breaker_threshold=0` 保持既有单测语义兼容，由 `pi_algorithm.py` 显式开启 `max_retries=2`、`circuit_breaker_threshold=5`。
  - 推翻条件：真实运行中 `failed_model_calls` 仍与 502 脱节、502 仍触发 `invalid` ADAPT review、或清理误杀宿主/自身进程组。
- 范围及非目标：
  - 本次范围：Phase 0.1（Proxy 与 provider 错误治理）+ Phase 0.2（孤儿清理与 CPU/线程配额）。
  - 非目标：Phase 1 异步 Job 原语（`start_job`/`wait_job`/`get_job`/`cancel_job`）、Phase 2 ADAPT 增量证据门禁与队列防饥饿、Phase 3 上下文轮询折叠与 compaction 实验。

## 设计与成本

- 选择与取舍：全部复用现有组件做向后兼容扩展（`StreamingBudgetProxy`、`cleanup_descendant_processes`、`ControlPlane` 既有 `maxConsecutiveProviderErrors`、`host_pi.ts` `message_end` 与结算分支），不新增常驻 worker、不改 `unit_settlement.ts` 核心契约、不使用有线程死锁风险的 `preexec_fn`。
- 生命周期：
  - Proxy 请求：`_circuit_open` 快速失败（503，不扣额度）→ `_try_acquire` → 连接/读取分段超时 → 仅在未写出响应头前对瞬态网络/502/503/504 做有界退避重试 → 终态失败则 `_refund_call` + `_record_upstream_failure` + 记录延迟样本 → `pi_algorithm.py` 同步 `failed_model_calls` 与 `proxy_telemetry`。
  - Turn 结束：若属于 provider/infra 错误，回执标记 `status: "environment_error"` + `infra_error: true`；`host_pi.ts` 隔离该回执，不推进 `reviewBoundary`/`noProgressStreak`、不触发 ADAPT review。
  - 进程清理：每次运行生成唯一 `FRONTIER_RUN_SCOPE` 注入子环境；官方 eval 前及 `finally` 中除 `ppid` 树外额外扫描 `/proc/*/environ` 匹配该 token 的孤儿进程并安全清理（显式排除自身 PID/PGID 与 `root_pid`/PGID）。
- 首次获益路径：零额外父模型决策轮次；所有修复均在宿主与运行时机械执行。
- 新增与移除：
  - 新增配置默认值（`pi_algorithm.py` `DEFAULTS`）：`llm_timeout_seconds: 180.0`、`proxy_max_retries: 2`、`proxy_circuit_breaker_threshold: 5`、`max_consecutive_provider_errors: 5`、`cpu_quota: None`、`blas_threads: None`。
  - 新增遥测字段：`proxy_telemetry`（含 `refunded_calls`、`upstream_timeouts`、`upstream_5xx`、`upstream_retries`、`ttfb_ms_p50/p90`、`total_ms_p50/p90`）、`run_scope`、`cpu_quota`、`blas_threads`；`process` 事件新增 `provider_error`、`provider_error_circuit_breaker`、`infra_error_isolated`。
  - 无新增常驻提示、无新增工具 schema、无新增管理轮。
- 权限/版本/环境边界：`build_clean_env` 仍严格剥离全部秘密变量；`syncFrontierEnv` 仅放行既有前缀与 6 个线程上限环境变量；`npm run check:boundaries` 保持通过。
- 放弃与恢复：可通过配置项 `proxy_max_retries=0`、`proxy_circuit_breaker_threshold=0`、`max_consecutive_provider_errors=0`、`cpu_quota=None` 单独关闭各策略。

## 运行前实验协议

- 目标证据层级：本次授权范围为**功能正确 + 全链路可达（工程诊断与接线验证）**；真实 provider 的**自主采用 / 净收益**待授权预算后按配对对照运行验证。
- 主要变量与比较器：确定性基础设施修复作为后续所有对照臂的共同基线；无新行为策略对照臂。
- 运行版本与预测：基于 commit `8b8dcb6` 工作树实施；预测单测覆盖 502 重试、预算退还、熔断、遥测、孤儿匹配、线程配额、`failed_model_calls` 同步与 `infra_error` 隔离全部通过，且既有边界检查与回归测试不回退。
- 模型/provider/推理配置、任务和初态：工程诊断使用本地 mock HTTP 上游、`FakeProxy`/`FakeKernel` 与 Node 测试夹具；无真实 provider 调用。
- 独立样本与运行顺序：单测与边界检查套件顺序执行。
- 总预算与停止规则：纯本地零费用检查；如任一既有测试暴露接口假设冲突或边界检查失败，则立即回到规划评审。
- 主要指标与判定标准：目标 pytest 套件、目标 Node 测试套件、`npm run check:boundaries` 全部 exit 0。
- 负例：耗尽重试后退还额度但不破坏后续正常请求、熔断开启时 503 不耗额度、`_collect_scoped_pids` 拒绝前缀误匹配与自身 PID、`infra_error` 不推进 `noProgressStreak`/`reviewBoundary`、`400 stream_options` 回退逻辑不受影响。
- 遥测及材料：pytest/node 命令行输出与 `git diff`。

## 实现与验证

- 改动入口及实际行为：
  - `integrations/frontier_engineering/eval_state.py`：为 `StreamingBudgetProxy` 增加 `connect_timeout` / `timeout` 分段超时、`max_retries`（默认 `0` 保持兼容）+ 指数退避重试（仅在未写出响应头前对瞬态网络错误和 `502/503/504` 重试）、`_refund_call()` 预算退还、`circuit_breaker_threshold` / `circuit_breaker_cooldown` 熔断（开启时直接返 `503 upstream_circuit_open` 不耗额度）、修复 `not allowed` 分支误调 `_release()`、新增 `telemetry_summary()`（含 `refunded_calls`、`upstream_timeouts`、`upstream_5xx`、`upstream_retries`、`ttfb_ms_p50/p90`、`total_ms_p50/p90`）。
  - `integrations/frontier_engineering/pi_launcher.py`：扩展 `_PASSTHROUGH_ENV` 放行 6 个线程上限变量与 `FRONTIER_RUN_SCOPE`/`FRONTIER_CPU_QUOTA`/`FRONTIER_BLAS_THREADS`；新增 `build_resource_quota_env(...)`；新增 `_collect_scoped_pids(...)` / `_linux_proc_environ_map(...)` 升级 `cleanup_descendant_processes(..., run_scope=...)`，按精确 `NUL` 分隔 `FRONTIER_RUN_SCOPE=<token>` 回收脱离 `ppid` 树的 `nohup` 孤儿，并显式排除自身 PID/PGID 与 `root_pid`/PGID（未使用有线程死锁风险的 `preexec_fn`）。
  - `integrations/frontier_engineering/pi_algorithm.py`：新增默认配置 `llm_timeout_seconds=180.0`、`proxy_max_retries=2`、`proxy_circuit_breaker_threshold=5`、`max_consecutive_provider_errors=5`、`cpu_quota=None`、`blas_threads=None`；透传 `cfg.llm.timeout` / 重试 / 熔断参数至 `StreamingBudgetProxy`；新增 `sync_proxy_accounting()` 在每轮末尾及 `finally` 同步 `failed_model_calls` 与 `proxy_telemetry` 并落盘 `result.json` / `run_meta.json`；熔断开启时跳过无效 nudge；将上游/infra 失败无提交轮次标记为 `status: "environment_error"` + `infra_error: true`；为每次运行生成 `run_scope`、注入 CPU/BLAS 配额并钳制 `FRONTIER_HOST_CPUS`（同时记录 `FRONTIER_PHYSICAL_CPUS`）；在评测前与 `finally` 执行 `run_scope` 孤儿清理。
  - `integrations/frontier_engineering/pi_extension.ts`：`FrontierPiConfig` 新增 `max_consecutive_provider_errors` 并接入 `controlBudgets`（默认 `5`，显式 `0` 关闭）；`syncFrontierEnv` 放行 6 个线程上限环境变量。
  - `packages/cognitive-harness/src/kernel/host_pi.ts`：`message_end` 识别 `stopReason === "error"` / `errorMessage`，记录 `provider_error` 并上报 `system.control.recordModelOutcome({ ok: false, errorSignature })`，触及阈值时记录 `provider_error_circuit_breaker`；**联调测试捕获真实接线漏洞**：放行无 `action_id` 的 `environment_error` + `infra_error: true` 回执（否则 line 2403 会抛 `receipt does not match a submitted proposal`）；在结算分支隔离 `infra_error: true`（不推进 `reviewBoundary`/`noProgressStreak`、不触发 ADAPT review、记录 `infra_error_isolated`）。
- 功能/相关回归检查：
  - `python -m pytest tests/test_frontier_pi_infra.py tests/test_frontier_pi_recovery.py`：`test_frontier_pi_infra.py` 54 passed / 2 skipped，`test_frontier_pi_recovery.py` 27 passed（含新增 6 + 3 项 Phase 0 回归测试；组合跑 `test_frontier_cognitive_pi.py` 时因 120s 命令超时在 12/14 处截断，随后单独跑完）。
  - `python -m pytest tests/test_frontier_cognitive_pi.py --tb=short`：`14 passed in 91.72s`（exit 0）。
  - `python -m pytest tests/test_frontier_evolution_fixes.py --tb=short`：`7 passed in 150.74s`（exit 0）。
  - `node --experimental-transform-types --test --test-concurrency=1 tests/kernel_control_plane.test.ts tests/kernel_unit_settlement.test.ts tests/kernel_host_pi_codeact.test.ts`：`53 passed, 0 failed` in 25.4s（含新增 Phase 0 `message_end` 熔断 + `infra_error` 隔离测试）。
  - `npm run check:boundaries`：exit 0（`Boundary check passed: 68 core files, 2 integrations (continual_learning_bench, frontier_engineering), 3 single-source artifacts verified.`）。
  - 另：`tests/kernel_review_schedule.test.ts` 单独复核为 `9 passed, 1 failed`；失败项 `a workflow afterSettle trigger cannot force a review onto a cycle the cadence did not claim`（line 128 `settled.review_schedule.due` 期望 `true` 实得 `false`）走的是本次未修改的 `integrations/frontier_engineering/runtime.ts` + `host_serve.ts` 路径。
- 真实 run 对照：未运行（本次仅本地零费用工程修复与验证，无付费真实 provider 运行授权）。
- 机会漏斗与断点：不适用（基础设施确定性修复，非 Agent 自主工具采用机制）。
- 语义与连续性：不适用（未改提示词或上下文压缩策略）。
- 成本与任务结果：待真实 run 验证。
- 协议偏离：在 `host_pi.ts` line 2401 增补了 `isUncommittedInfraError` 放行，原因是对接测试真实捕获了无 `action_id` 的 `environment_error` 回执会触发 `receipt does not match a submitted proposal` 异常。`pi_algorithm.py` 的 `sync_proxy_accounting()` 同时调用 `_write_run_meta()` 以确保 `finally` 中更新的 `proxy_telemetry` 落盘到 `run_meta.json`。另外 `tracker.note_no_submission` 对 `infra_error` 轮次仍会按既有逻辑记录历史条目，是否豁免其 Python 侧 `no_progress_streak` 留待真实复测确认。

| 证据层级 | 状态 | Provider / environment | 产物及结论边界 |
| --- | --- | --- | --- |
| 功能正确 | 通过 | 本地 mock / pytest + node --test | proxy 重试/退还/熔断/遥测、线程配额、`run_scope` 匹配、`failed_model_calls` 同步、`provider_error` 熔断与 `infra_error` 隔离均通过 |
| 全链路可达 | 通过（工程夹具层） | FakeProxy/FakeKernel + `installPiHost` + `npm run check:boundaries` | 无 `action_id` 的 `infra_error` 回执已打通 Python→TS 协议并捕获修复；`kernel_review_schedule.test.ts:105` 为未改路径既有失败 |
| 自主采用 | 未验证 | 无真实 provider 运行 | 本次未授权付费运行 |
| 净收益 | 未验证 | 无真实 provider 对照 | 待 Phase 0 基线真实复测 |

## 交付决定

- 已支持和未支持的声明：支持声明 Phase 0 代码实现、单测覆盖与工程接线验收完成；不支持声明已在真实 provider 上消除 502 损耗、降低 load 或提升分数（均未实测）。
- 决定与依据：保留为 Phase 0 共同基础设施基线候选，等待授权预算后的真实短 run 复测确认。
- 累积结论：确认了 `host_pi.ts:2403` 此前只放行 `unknown` 和 `isUncommittedDuplicate`，不放行 `environment_error` + `infra_error`；确认了 `StreamingBudgetProxy._proxy_request` 此前在 `not allowed` 分支多调了一次 `_release()`。仍未知：真实上游 502 中“排队/限流 TTFB 超时”与“连接/读超时”的精确占比，以及 `nohup` 孤儿清理在真实 Linux `JobShop` run 中实际回收的进程数。
- 剩余验证与下一可证伪检查：在授权预算内用本快照复测 JobShop 短 run，核对 `failed_model_calls` 与上游 502 日志对齐、官方 eval 耗时稳定性、机器 load average 及 `proxy_telemetry` TTFB/total 分布，并确认 `orphan_processes_cleaned`；随后进入 Phase 1（异步 Job 原语）单因素实验。
- 关联 backlog：无直接 ARC backlog 项变更。
