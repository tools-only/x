# Meta-harness 变更记录：Pure Meta 与自进化运行条件底座（`tesla-pure-meta-v1`）

日期：2026-12-28（Asia/Shanghai）。状态：实现完成（待验证结果回填）。基线：`6a62e84`。分支：`tesla-pure-meta`。Tag：`tesla-pure-meta-v1`。

对照参考：`tesla-stage1-branch-lineage` (`c8b803f`)、`tesla-stage2-surrogate-verify` (`81f850b`)、`tesla-stage3-l4-prototype-mwle` (`2353591`) 保留在 `c_users_qi_desktop` 分支作为“含预设 Harness 补丁”对照臂；本分支仅保留纯粹的 **Meta 协议与自进化环境条件**。

## 问题与命题

- 真实失败/机会及材料：对照 [自进化 Agent 设计宪法](../SELF_EVOLVING_AGENT_CONSTITUTION.md)（第五、六、十条之一/之二）与根 `AGENTS.md`（`Services support, the agent decides`、`Derived analyses are the agent's to build`），Stage 1–3 中混入了宿主硬编码的搜索策略（`branch_protection_units=4`）、衍生分析工具（`surrogate_parity`）与命令黑名单（`ls/pwd/cat`）。此外基线 `6a62e84` 本身也存在宿主强制 `plateau_switch_after=2` 暗中覆写草稿的问题。
- 窄命题：只提供纯粹的运行环境条件与 Meta 表达原语——(1) 对齐 `FRONTIER_EVAL_PYTHON`；(2) 默认解除宿主强制 `plateau_switch_after=2` 覆写（交还给 Agent 的 L5 `parentSelection`）；(3) 通用 L4 隔离可写子工作区原语 `consult(isolated_workdir=true, seed_files=[...])`；(4) 通用客观路径 `success_predicate`（`metrics:<key>`、`breakdown:<key>`）；(5) 向 Agent 自建 L1 `preflight`/`invariant` 工具提供客观执行事实 `{sha256, target_sha256, unit_executions}`；(6) MWLE 对 `noisy=true` 样本中性结算（`reward=0`）。所有验证规则、代理校准统计、分支保护与切换策略均由 Agent 在运行时自行构建和演化。
- 减少的负担：移除宿主与 Agent 之间的策略打架与环境盲区，让 L1/L4/L5 真正具备自建所需 Harness 的物理条件。
- 适用条件、合理不使用条件与推翻条件：默认向后兼容；可与 `tesla-stage1/2/3` 在远端做配对对照。推翻条件：在无人工 Harness 补丁下，真实模型无法在预算内自主发现/构建等效能力，或总成本显著高于基线/人工补丁臂。
- 范围及非目标（刻意排除的 Harness 机制）：**不包含** `branch_protection_units`、`branch_frontier` 语义标签、`surrogate_parity` 内置计算、命令黑名单、`best`/`clean_slate` 原型硬编码、`branch_score`/`branchImproved` 耦合。

## 设计与成本

- 选择与取舍：全部改动复用既有 `consult` / `runNativePythonSubprocess` / `TrialController` / `EvolutionPolicyStore` / `preflight` 钩子；内核代码零任务名、零领域启发式。
- 生命周期：运行时只提供客观事实、隔离执行边界、统一计费与机械谓词求值；语义策略创建/试用/保留/撤回全部归 Agent。
- 首次获益路径：零新增常驻管理轮次与阻断门禁。
- 新增与移除：新增 `isolated_workdir`/`seed_files`、`metrics:<key>`/`breakdown:<key>`、`unit_executions`、`FRONTIER_EVAL_PYTHON`、`noisy` 中性结算；默认关闭 `plateau_switch_after`（`2 -> 0`）。
- 权限/版本/环境边界：`seed_files` 经 `guardRead` 校验；`write_isolated_file` 经 `relative` + `realpathSync` 阻止逃逸；主目标经防篡改回滚保护；ADAPT 阶段禁止 `isolated_workdir=true`。
- 放弃与恢复：可在配置中显式设 `plateau_switch_after=2`、`enable_isolated_consult=false` 或切回 `6a62e84`。

## 运行前实验协议

- 目标证据层级：本地功能/局部接线验证；远端目标为对比 `6a62e84`、`tesla-pure-meta-v1` 与 `tesla-stage3-l4-prototype-mwle` 的自主采用与净收益。
- 主要变量与比较器：纯自进化条件（`tesla-pure-meta-v1`）vs 原始基线（`6a62e84`）vs 含人工 Harness 补丁（`tesla-stage3-l4-prototype-mwle`）。
- 运行版本与预测：Tag `tesla-pure-meta-v1`；建议在 **STR**、**QC**、**WCS** 上配对跑。预测：Agent 具备自主创建内容绑定 `preflight`、隔离原型和子指标谓词的完整条件；若模型能力足够，纯 Meta 条件组应展现出更灵活的自主演化。
- 模型/provider/推理配置、任务和初态：待远端指定并固定。
- 独立样本与运行顺序：建议 ≥3 重复。
- 总预算与停止规则：沿用远端预算。
- 主要指标与判定标准：官方分数、父子总 token、自主创建的 L1/L4/L5 有效采用率、净收益。
- 负例：逃逸/越权 `seed_files` 被拒、ADAPT 隔离写入被拒、非法 predicate 路径被拒、普通非噪声无进展仍判 `-0.5`。
- 遥测及材料：`child-usage.jsonl` (`kind="consult_isolated"`)、`bound_use` (`via="precheck"`)、`predicate_declared`、`evolution_policy_update`。

## 实现与验证

- 改动入口：`integrations/frontier_engineering/pi_launcher.py`、`pi_algorithm.py`、`pi_extension.ts`、`pi_adapt_prompt_unified.md`、`packages/cognitive-harness/src/kernel/domain_adapter.ts`、`trial_controller.ts`、`kernel_runtime.ts`、`evolution_policy.ts`、`host_pi.ts`。
- 功能/相关回归检查：
  - `node --experimental-transform-types --test --test-concurrency=1 tests/kernel_host_pi_codeact.test.ts tests/kernel_pure_meta_primitives.test.ts tests/kernel_evolution_policy_and_economics.test.ts tests/kernel_core_ablations.test.ts tests/kernel_unit_settlement.test.ts tests/kernel_workflow_use_tracking.test.ts tests/frontier_reasoning_projection.test.ts`：134/134 通过。
  - `python -m pytest tests/test_frontier_pi_recovery.py tests/test_frontier_pi_infra.py tests/test_harness_ctx_cache.py tests/test_frontier_pure_meta_env.py -q`：110 通过（2 skipped，17 个既有 Windows GBK subprocess 解码 warning）。
  - `npm run check:boundaries`：本次改动文件零新增违规（4 条均为基线 `6a62e84` 既有 `best_score` 引用）。
- 真实 run 对照：未运行。
- 机会漏斗与断点：未运行。
- 语义与连续性：待远端验证。
- 成本与任务结果：未测。
- 协议偏离：无付费运行。

| 证据层级 | 状态 | Provider / environment | 产物及结论边界 |
| --- | --- | --- | --- |
| 功能正确 | 通过 | 本地 Node + pytest | Node 134/134 通过，Python 110 通过（2 skipped） |
| 全链路可达 | 局部接线通过；真实链路未验证 | 本地 host_pi + child mock | 不声称真实 Pi/provider 全闭环 |
| 自主采用 | 未验证 | 无真实 provider 运行 | 待远端实验 |
| 净收益 | 未验证 | 无配对真实运行 | 待远端实验 |

## 交付决定

- 已支持和未支持的声明：仅支持代码实现与本地检查；不声明自主采用或净收益。
- 决定与依据：作为纯 Meta / 底座条件参考版本打 tag `tesla-pure-meta-v1`。
- 累积结论：待远端回填。
- 剩余验证与下一可证伪检查：远端三臂对照实验（`6a62e84` vs `tesla-pure-meta-v1` vs `tesla-stage3-l4-prototype-mwle`）。
- 关联 backlog：涉及 `docs/deferred-research-todos.md` 中 A/B/C/D，不关闭待办。

## v2 增补：台账去 Harness 化（`tesla-pure-meta-v2`）

- **改动范围**：
  1. `packages/cognitive-harness/src/kernel/experiment_ledger.ts`：移除 `buildPlateauLine()` 的命令式策略文案（仅保留客观计数 `PLATEAU(streak=..., suppressed_by=..., tried_levers=[...])`）；移除空卡对 `ctx.plateau_view()` 与 `./work/` 的指令提示；移除 `radarSummaryLines` 中基于 `0.6*eval_s` 的 `fast=` 锚点标签，并支持直接从原始 `solutions[]` 计算 `top` 与 `evals=valid/invalid`。
  2. `integrations/frontier_engineering/pi_algorithm.py`：新增 `DEFAULTS["emit_derived_ledger_views"] = False`，默认不再向 `state.json` 写入 `task_demands`、`pareto_anchors`、`edit_mix`、`radar_frontier` 及 `pareto_tags`，保留全部原始客观事实（`solutions`、`trajectory_rows`、`official_eval_budget`、`run_health` 等）；移除 `_prompt_text` 中的 `./work/` 策略建议句。
  3. `integrations/frontier_engineering/pi_extension.ts`：`reviewBrief` 省略空的 `pareto_anchors` / `radar_frontier`；`runtimeEnvHint` 仅列出原始台账与存储 API。
  4. `packages/cognitive-harness/src/harness_ctx.py`：`help()` 将 `plateau_view()` / `cost_gain_view()` 降格为末尾可选 legacy 备注（保留函数兼容旧测试）。
  5. `packages/cognitive-harness/src/fact_ledger.ts`、`control_plane.ts`、`pi_extension.ts`：将 `FactLedger.render()` 排序优先级开放为可反射 L5 控制键 `factPriorityOrder`（遵循宪法第六条之四）。
- **验证状态**：
  - Node（9 文件：`fact_ledger`、`experiment_ledger_continuity`、`kernel_host_pi_codeact`、`kernel_pure_meta_primitives`、`kernel_evolution_policy_and_economics`、`kernel_core_ablations`、`kernel_unit_settlement`、`kernel_workflow_use_tracking`、`frontier_reasoning_projection`）：**143/143 通过**。
  - Python（4 文件：`test_frontier_pi_recovery`、`test_frontier_pi_infra`、`test_harness_ctx_cache`、`test_frontier_pure_meta_env`）：初跑 109 通过/2 失败（空 `pareto_tags` 残留及旧 Slice 2 测试硬编码 `./work/` 提示断言），修复后复跑对应测试与 `test_slice5a` 5/5 通过；全集 **111 通过（2 skipped，17 个既有 GBK warning）**。
  - `npm run check:boundaries`：**零新增违规**（仅剩基线 `6a62e84` 既有 4 条 `best_score` 引用）。
- **四层证据边界**：功能正确（通过）、全链路可达（局部接线通过，真实链路未验证）、自主采用（未验证）、净收益（未验证）。
