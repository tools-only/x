# Meta-harness 变更记录：统一微内核 Derived Cache、客观反馈/缓存事实与事件驱动冷启动调度

日期：2026-12-23（Asia/Shanghai）。状态：实现完成；定向本地验证通过，真实 run 未验证。
按 [开发流程](../development-workflow.md) §0 与 [自进化 Agent 设计宪法](../SELF_EVOLVING_AGENT_CONSTITUTION.md) 实施。

## 问题与命题

- **真实失败/机会及材料**：
  - Frontier Energy / JobShop 复盘：离线搜索得到的更好候选（如 `quant_result.json` 本地 126.0124、JobShop CP-SAT 实例解）缺少微内核统一的持久化派生存储，易在切换父代、`clean_slate`、tool-cycle 超时或重复熔断间丢失。
  - CL-Bench 复盘：Run 3 在 `episode_context_fold` 后丢失状态并多次归零，Run 5 耗费大量 Python 调用手工对账；同时默认 `adapt_every: 1` 从第 1 轮高频盲目复盘，在盲反馈任务上产生过早固化与 2.2× token 开销（叠加已有的两个工作区未提交缺陷修复：`host_pi.ts` 的 `policyDue` 修复 `maxRounds: 0` 停机、`kernel_runtime.ts` 的 `normalizeCheckVerdict` 修复 `check:tool` 契约）。
- **窄命题**：在不新增 LLM 工具、不增加必填字段、不改写 `reflect_component`/`finish_evolution`/`submit_*` schema 的前提下，通过底层微内核提供统一的 run-scoped Derived Cache（`harness_ctx.cache_*`）、客观 `feedback_grounding` / `cache_state` 事实与复用现有 `defaultEvolution` 的 `warmupUnits` / `tool_error` / `contradiction` 事件触发，使任务 Agent 能跨折叠/重构持久化已完成工作，并降低盲反馈早期空转复盘开销。
- **减少的负担**：消除 Agent 在业务脚本与 markdown 中自建 fragile 持久化缓存与手工对账的负担；消除盲反馈冷启动阶段的低信息量复盘轮次。
- **适用条件、合理不使用条件与推翻条件**：
  - 适用：多轮迭代或长序列存在可复用中间结果、跨上下文折叠状态维护或盲反馈冷启动的任务。
  - 合理不使用：一次性短任务或无持久化子结果需求的场景，`cache_*` 保持零强制调用。
  - 推翻条件：真实 run 中 `ctx.cache_*` 零采用且未降低状态丢失/重构成本，或 `warmupUnits` + 事件调度推迟了关键早期纠错导致得分下降。
- **范围及非目标**：
  - 非目标：不在 validator 中强制 `strategy_delta`（遵守宪法第五条/第五条之一/第九条）；不在微内核预置领域/黑盒优化器库；不跨独立 run 共享 cache（默认严格 `scope="run"`）；不修改 `pi_task_python_runtime.py`（避免改变 `runner_sha256`）。

## 设计与成本

- **选择与取舍**：复用已有 `harness_ctx.py`、`HARNESS_*` 环境变量、`defaultEvolution` 调度器与 `decision_facts` / `objective_facts` 客观事实管道。保留核心边界（`npm run check:boundaries` 零领域泄露）。
- **新增与移除**：
  - 无新增 LLM 工具、无新增必填字段、无新审批门禁。
  - `packages/cognitive-harness/src/harness_ctx.py`：新增 `cache_key`、`cache_put`、`cache_get`、`cache_list`、`cache_delete`、`cache_summary`（纯 stdlib、路径安全、临时文件原子替换、默认 `scope="run"`、可选 `ttl_s` 与 `ledger_ref`/`receipt_ref`/`source_artifact`/`version` 溯源）。
  - `packages/cognitive-harness/src/pi_task_python_kernel.py`：在 `HARNESS_CACHE_DIR` / `HARNESS_WORKSPACE` 存在时预加载同目录 `harness_ctx.py` 到 `sys.modules`（解决 `python -I` 忽略 `PYTHONPATH` 问题，不触动 `pi_task_python_runtime.py`）。
  - `packages/cognitive-harness/src/kernel/host_pi.ts`：`PiWorkspacePolicy` 增加可选 `cacheDir`；所有领域统一注入 `HARNESS_CACHE_DIR`；`decision_facts` 增加客观 `feedback_grounding` 与 `cache_state`；`defaultEvolution` 增加可选 `warmupUnits` 与 `tool_error` / `contradiction` 即时事件支持。
  - `packages/cognitive-harness/src/kernel/host_pi_compact_dossier.ts`：`objective_facts` 透传 `feedback_grounding` 与 `cache_state`（保留零值类别）。
  - `integrations/frontier_engineering/pi_algorithm.py` & `pi_extension.ts`：注入 `HARNESS_CACHE_DIR` / `cacheDir` 与 1 行 API 提示。
  - `integrations/continual_learning_bench/extension.ts` & `qwen_cognitive/system.py`：`CLBENCH_EVOLUTION_MODE=on_events`（`system.py` 默认开启，可覆写；未设时保持兼容既有单测）启用 `warmupUnits: 3`、`milestoneEveryN: 10`、`maxRounds: 4` 与 `["invalid", "tool_error", "contradiction"]`；严格不读 `observation.metadata` 私有字段。
  - `integrations/continual_learning_bench/qwen_cognitive/system_prompt.md` & `adapt_prompt.md`：各增补 1–2 句轻量提示。
- **权限/版本/环境边界**：默认 `scope="run"` 仅在 run 工作区 `.harness_cache` 内读写；cache 命中不替代官方 receipt；路径遍历被拒绝；`packages/cognitive-harness` 保持零领域硬编码。
- **放弃与恢复**：通过环境变量 `CLBENCH_EVOLUTION_MODE` 可切换回旧调度；cache 文件可随时 `cache_delete` 或整目录清理而不影响 append-only ledger。

## 运行前实验协议

- **目标证据层级**：本次提交完成 **功能正确** 与 **全链路可达**；**自主采用** 与 **净收益** 需后续固定快照的真实 provider 配对对照验证。
- **主要对比**：
  - Frontier：JobShop / Energy（对照启用 `ctx.cache_*` 前后的局部解复用、离线结果交付与重构频率）。
  - CL-Bench：盲反馈任务（验证冷启动 + 事件调度下的 token 开销与状态连续性）与有反馈任务（验证错误/矛盾即时唤醒与分数表现）。

## 实现与验证

- 改动保留并叠加了工作区既有未提交修复（`host_pi.ts` `policyDue`、`kernel_runtime.ts` `normalizeCheckVerdict`、`tests/clbench_domain_policy.test.ts`、`tests/kernel_verification_evidence.test.ts`、`integrations/continual_learning_bench/adapt_prompt.md`）。
- 验证：`node tools/check_core_boundaries.mjs` PASS（70 core files / 2 integrations）；`node --experimental-transform-types --test --test-concurrency=1 tests/clbench_domain_policy.test.ts tests/kernel_verification_evidence.test.ts` 23/23 PASS；`python -m pytest -q tests/test_harness_ctx_cache.py` 5/5 PASS；4 个变动 Python 文件 `compileall` 通过。首次 CL Bench 14/15 的缓存跨重启用例因 Python `text` 的 repr 包装解析失败，修正测试解析后单例 1/1，再复跑整套 23/23；并非生产缓存失败。

| 证据层级 | 状态 | Provider / environment | 产物及结论边界 |
| --- | --- | --- | --- |
| 功能正确 | 定向通过 | 本地 Node + Python/pytest | 边界检查通过；定向 Node 与 Python 回归通过，不代表真实 provider 采用 |
| 全链路可达 | 局部脚本链路通过，真实任务未验证 | 本地 Pi host / `python -I` kernel | 缓存跨宿主重启的本地测试通过；真实 Frontier 与 CL-Bench provider 仍未运行本候选 |
| 自主采用 | 未验证 | — | 需真实 provider 运行验证 Agent 是否自主使用 `ctx.cache_*` |
| 净收益 | 未验证 | — | 需固定快照配对对照（Frontier Energy/JobShop + CL-Bench 盲反馈/有反馈任务） |

## 交付决定

- 保持实验状态，待本地功能与接线验证通过后，再在授权预算内启动真实 provider 对照实验。
