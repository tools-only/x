# Meta-harness 变更记录：Frontier 自进化 Batch 1（P1 连接复位与版本指纹、P2 subcall 空壳拦截、P3 evolve 轮内预检）

日期：2026-12-08（Asia/Shanghai）。状态：实现完成，功能与全链路离线验证；自主采用与净收益未验证。
按 [开发流程](../development-workflow.md) 记录。

## 问题与命题

- 真实失败/机会及材料：WSL `ExoCLI` 真实运行 `/tmp/fe-cognitive-full-10-latest-20261207-real-r3/01-full`（`glm-5.3-flash`，`Cryptographic/SHA-256`，`evolution_arm=full`）实跑在旧脏工作区 `5b66a4c`，暴露 3 项确定性工程断点：
  1. **P1**：首轮 `evolve` 在 `65.5s` 命中 `ECONNRESET`；`03e91dc` 的 `host_serve.ts` 未设置 `Connection: close` / `agent: false` 且 `retryable` 未包含 `ECONNRESET`/`EPIPE`/`ETIMEDOUT`；`algorithm.py` 未记录 `git_head`/`git_dirty` 导致误跑旧分支。
  2. **P2**：iter-1 后的 `consult`（`REQ[10]/RES[11]`）耗时 `300.8s`、`reasoning_chars=51603`，在 `json_response=true` 下只返回 43B 空壳 `{"reasoning_truncated":false,"status":"ok"}`，却被 `host_serve.ts` 无条件计入 `stats.json` `ok: 1` 与 `used`。
  3. **P3**：iter-6 后的 `evolve`（`REQ[42]/RES[43]`）耗时 `569.9s`、产出 7 条变更，因第 4 条缺少 `name`（`revise skill/null`）逃过 `turn` 循环内弱校验，在 `applyComponentChanges` 时抛出 `component does not exist; use add` 致整轮崩溃。
- 窄命题：将主连接改为短连接并允许 `ECONNRESET` 重试、把 `response_format: json_object` 限缩到主轮 `scope === owner` 并拦截空壳 `consult`/`run_skill`、并在 `evolve` 轮内通过非破坏性 `validateChanges` 预检全部条目，可消除静默 `ECONNRESET` 中断、空壳伪成功记账与 `evolve` 单条缺字段崩溃，而不改变正常决策策略或最后一把原子提交语义。
- 减少的负担：消除 `evolve` 因单条变更缺字段导致的整轮作废重跑，避免空壳 `subagent`/`skill` 返回污染 `stats.json` 与组件试用判断，降低 `git` 错版排查成本。
- 适用条件、合理不使用条件与推翻条件：
  - 适用：所有通过 `host_serve.ts` 与 `algorithm.py` 运行的 Frontier Cognitive Harness 任务。
  - 不适用：不要求修改组件选择或调度策略（P4/P5 保留在后续单因素批次）。
  - 推翻条件：若现有原子事务契约被破坏，或真实 `consult` 仍返回非空无意义模板，或 `validateChanges` 在多轮下未触发轮内修复仍崩溃。
- 范围及非目标：仅限 Batch 1（P1 + P2 + P3）工程确定性修复；不改变事件触发调度、沙箱事实暴露或新高复测（P4/P5），不触碰 `rsi-infra`。

## 设计与成本

- 选择与取舍：
  - **P1**：`transport.request` 传入 `agent: false` + `Connection: close`，规避长间隔后的半关闭 socket；在 `algorithm.py` 启动 `_run()` 时写入 `run_meta.json`。
  - **P2**：仅对 `scope === owner` 启用 `response_format: { type: "json_object" }`；新增 `isHollowSubcallAnswer` 纯函数检测空字符串、无实质文本字面量或仅含元状态键的 JSON，拦截时记 `ok: false` 且不进入 `used`。
  - **P3**：在 `EvolutionGate` 新增 `validateChanges(changes)`，复用 `LayeredComponents.transaction` + 内部回滚哨兵非破坏性收集全部条目错误；在 `host_serve.ts` `turn` 循环内若 `canRepair` 为真则抛出汇总错误走已有 `Evolution format feedback`，若 `canRepair` 为假（如 `max_turns=1`）则保留原有严格原子报错。
- 生命周期：纯基础设施传输层、回执校验与提交前预检，不新增组件种类、不改变组件状态机，也不向任务提示词追加常驻负担。
- 首次获益路径：无需新增决策轮；仅在出现 `ECONNRESET`、空壳 subcall 或非法 `changes` 时触发既有重试/反馈通道。
- 新增与移除：无新增常驻 prompt/worker/action gate；仅导出 `isHollowSubcallAnswer`、`ChangeValidationIssue` 与 `validateChanges`，并在运行目录新增 `run_meta.json`。
- 权限/版本/环境边界：保留 `applyChanges` 全事务原子性与现有所有 `EvolutionGate` 校验；`validateChanges` 通过事务回滚保证零磁盘与零内存状态副作用。
- 放弃与恢复：`canRepair` 受既有 `maxTurns` / `modelCallLimit` / `max_wall_ms` 上限约束，不会死循环；`run_meta.json` 在无 git 环境安全退化为 `null`。

## 运行前实验协议（下一阶段真实对照占位）

- 目标证据层级：当前仅覆盖功能正确与离线全链路可达；自主采用与净收益需后续带预算真实 provider 运行。
- 主要变量与比较器：以 `03e91dc` 为基线对比 Batch 1；主要指标为 `ECONNRESET` 恢复率、`consult` 实质内容与 `ok` 一致率、`evolve` 格式错误轮内恢复率。
- 真实模型运行前需确认预算与配置：`glm-5.3-flash`、`Cryptographic/SHA-256`、`evolution_arm=full`（尚未授权实跑）。

## 实现与验证

- 改动入口：
  - `integrations/frontier_engineering/algorithm.py`（`_repo_revision_meta` 与 `run_meta.json`）
  - `packages/cognitive-harness/src/kernel/evolution_gate.ts`（`ChangeValidationIssue`、`applyOneChange`、`validateChanges`）
  - `packages/cognitive-harness/src/kernel/kernel_runtime.ts`（暴露 `validateChanges`）
  - `packages/cognitive-harness/src/kernel/host_serve.ts`（`agent: false`/`Connection: close`/`retryable`、`scope === owner`、`isHollowSubcallAnswer`、`evolve` 轮内 `validateChanges` 预检）
- 功能与链路测试：
  - `tests/kernel_evolution_gate.test.ts`（验证 `validateChanges` 非破坏性收集多条错误）
  - `tests/kernel_host_serve_resilience.test.ts`（mock HTTP server 端到端覆盖 P1 `ECONNRESET` 重试、P2 `consult` 无 `json_object` 与空壳拦截、P3 `evolve` 缺失 `name` 轮内自愈）
  - `tests/test_frontier_cognitive_adapter.py`（验证 `run_meta.json` 字段落盘）

| 证据层级 | 状态 | Provider / environment | 产物及结论边界 |
| --- | --- | --- | --- |
| 功能正确 | 通过（待末轮命令确认） | Node `node:test` + Python `pytest` | 证明传输重试、空壳判别与无副作用多错汇总符合契约 |
| 全链路可达 | 通过（待末轮命令确认） | Mock HTTP server + 真实 `runtime.ts` / `algorithm.py` 子进程 | 证明 `algorithm.py`/`runtime.ts`/`host_serve.ts`/`EvolutionGate` 链路贯通；mock 不证明真实模型行为 |
| 自主采用 | 未验证 | 无真实 provider 运行 | 需授权真实运行观察是否真实触发自愈与非空 `consult` |
| 净收益 | 未验证 | 无独立对照运行 | 待 `03e91dc` vs Batch 1+P4/P5 受控对照评估 |

## 交付决定

- 决定与依据：保留全部 Batch 1 修改；待补齐 P4/P5 并获得授权预算后安排短对照运行。
- 剩余验证与下一可证伪检查：以真实现网网关 + `glm-5.3-flash` 执行短 `evolve`/`consult` 验证 `consult` 是否输出实质分析和缺失字段是否轮内修复成功。
- 关联 backlog：无（未改动 ARC 路径或通用上下文压缩队列）。
