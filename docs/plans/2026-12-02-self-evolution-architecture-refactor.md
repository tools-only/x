# Meta-harness 变更记录：自进化架构重构——带执行权、回放门禁、结果信用与谱系记忆的策略搜索器

日期：2026-12-02（Asia/Shanghai）。状态：本地实现与离线验证已完成（基于 `origin/claude/l5-on-qwen27b-cognitive` @ `23a3518`）。
按 [开发流程](../development-workflow.md) 维护。

## 问题与命题

- 真实失败/机会及材料：在 `23a3518` 上，自进化仍以文本工件改写为核心，存在八个结构性缺陷：（1）目标函数以 `reflect_component` / `finish_evolution` 成功为验收，不与关卡结果联动；（2）护栏多写为 `memory`/`prompt` 建议，L5 `EffectivePolicy` 仅有 `use`/`flow` 无动作拦截权，`preflight` 仅单槽且可无账本绕过；（3）反馈反转，solver 违规触发 `voluntaryResets >= 2` 后策略卡被标为 `quarantined` 并误当 `Falsified` 喂给 `reframer`；（4）`HEAD.json` 单槽覆盖、无搜索谱系与失败签名记忆，导致原地震荡重采样；（5）`StepFact` 缺 `actor_origin` 来源标注、演化读截断预览且超时快进 `lastEvoTraceIndex`；（6）除语法检查外无提交前历史回放或 `reset-first` 静态门禁，0 support 规则标 `unscoped` 放行；（7）12 类高频 `EvolutionBoundary` 无试用锁且自动 `host-reframer` 启用多轮 `allow_inspect`，与动作层 `reset_churn` 互相喂养；（8）`scope="level"` 默认碎片化且 `scope="game"` 换关一刀切 `probation`。
- 窄命题：在保持 `AGENTS.md`（通用不拟合 ARC、同模型 Agent-native、runtime 管机械事实与执行、Agent 管语义假设）的前提下，依次落盘（Phase 1）动作 `actor_origin` 与合规/认知双轨反馈 + 可执行多 Guard 权限；（Phase 2）提交前 `_T` 历史轨迹反事实干跑、双帧 `completion_check` 校验、0-support `verify` 拒绝与静态 `reset-first` 门禁；（Phase 3）`lineage.json` 谱系去重 + `CognitiveCore` 试用窗锁/结果适应度/自动回滚 + 高频边界降频；（Phase 4）持久化三层阶段记忆、`timedOut` 不丢未读轨迹、及跨关无坐标 Guard/不变量乐观激活，能在本地可复现场景下阻断病态策略提交、消除违规反杀护栏、并自动回滚退化变更。
- 减少的负担：用 runtime 机械执行 Guard、回放验证、试用窗结算、自动回滚与阶段记忆压实，替代人工读日志猜因果、重复重写护栏散文与高频中途审计打断。
- 适用条件、合理不使用条件与推翻条件：适用于存在已录过渡 `_T`、可定义只读 Guard/谓词的在线运行；首次无可回放过渡或明确 `GAME_OVER` 恢复与 `replay_prefix` 时合理不阻断。若门禁误杀历史进展步（`blocked_progress_steps > 0`）仍放行、合规违规仍把护栏标 `Falsified`、或退化试用窗无法回滚到父版本，则命题被推翻。
- 范围及非目标：修改 `demo/arc_layered_prelude.py`、`demo/arc_layered_python.ts`、`demo/arc_layered_components.ts`、`demo/arc_layered_context.ts`、`demo/layered_cognitive_core.ts`、`demo/layered_orchestration_*`、`demo/arc_layered_extension.ts` 及对应 Node/Python 测试与文档；不改冻结旧 ARC 路径，不执行付费真实 provider ARC 运行。

## 设计与成本

- 选择与取舍：复用既有 `LayeredComponents`、`CognitiveCore`、`PolicyCoordinator`、`ContinuitySnapshot` 和 `arc_layered_prelude.py` RPC/kernel 通道，不另起平行栈，也不往 `submit_actions` 添加记忆/计划旁路字段。
- 生命周期：
  - Phase 1：`submit_actions` 执行前求值合并的 `active_guards` 与 `preflight_tools`，记录 `guard_events`（`blocked` / `overridden` + 绕过后结果）与 `StepFact.actor_origin`；runtime 单独写入 `compliance` 账本，不再将非合规计入 `epistemic_falsified`。
  - Phase 2：提交 `memory`/`skill`/`prompt`/`orchestration`/`preflight`/`completion_check` 前，runtime 同步执行静态门禁与 `_T` 确定性回放干跑，误拦历史进展步或 0-support 全败规则直接拒绝写入 `HEAD`。
  - Phase 3：每次有效演化提交进入 `CognitiveCore` 试用窗并写入 `lineage.json`；窗期内锁定常规元演化；结算根据 `PassFacts`/过渡统计自动 `promoted` 或 `restore` 回滚至 `parent_version` 并记忆 `failure_signature`。
  - Phase 4：`attempt_end` / `trial_closed` / `compaction` / `level_complete` 边界压实 `EpisodicMemoryStore` 注入演化与跨压缩连续性视图；超时不推进 `lastEvoTraceIndex`；换关保持无坐标 `confirmed` 不变量与 `preflight` Guard 乐观激活（`cross_level_watch`），遇首反例快速降级。
- 首次获益路径：Guard/Policy 在提交即经过 `_T` 回放校验并获得 `submit_actions` 执行权，后续动作无需再靠文字提醒即可拦截已知高危/无效行为，并在试用窗自动归因。
- 新增与移除：新增 `actor_origin`、`EffectivePolicy.guards`、`guard_events`、`lineage.json`、`EpisodicMemoryStore`、`ActiveTrial`；移除策略卡因 `voluntaryResets >= 2` 自动 `quarantined` 的反馈反转、`verify` 0-support 的 `unscoped` 写入放行、及宿主自动 `host-reframer-frontier` 的默认 `allow_inspect: true`；收拢 `method_drift`/`repeated_surprise` 中途打断。
- 权限/版本/环境边界：保持同模型、不读游戏源码、工作区 AGENTS.md 不入玩法上下文、`Policy` ABI 可选字段兼容与 `HEAD.json` / `lineage.json` / `episodic-memory.json` 原子写入。
- 放弃与恢复：试用窗退化自动回滚到 `parent_version`（或 retire v1）；新关 `cross_level_watch` 首遇有效绕过或反例立即降级；环境历史与已用动作预算不可回退。

## 运行前实验协议

- 目标证据层级：本轮目标是**功能正确**与**本地脚本全链路可达**；**自主采用**与**净收益**保留为未验证（无付费真实 provider 授权）。
- 主要变量与比较器：以 `origin/claude/l5-on-qwen27b-cognitive` (`23a3518`) 为基线，分 Phase 1→4 增量验证。
- 模型/provider/推理配置、任务和初态：本地 Node test runner + pytest + 合成/真实 WASI kernel（零付费模型调用）。
- 总预算与停止规则：纯本地离线验证；若既有 L5 编排契约测试破坏或回放污染内核全局状态超过局部可修范围，则停止重规划。
- 主要指标与判定标准：全量 `arc_layered_*.test.ts`、`layered_*.test.ts` 与 Python layered 测试通过；新增正负例测试覆盖四大支柱。
- 负例：门禁误拦历史进展步、违规触发策略卡误判 `Falsified`、全败 0-support `verify`、重复提交已回滚哈希、演化超时丢轨迹、带硬编码坐标项跨关乐观激活。
- 遥测及材料：日志事件 `strategy_compliance_gap`、`evolution_auto_rollback`、`evolution_promoted`、`guard_cross_level_demoted` 与持久化 `lineage.json`、`episodic-memory.json`。

## 实现与验证

- 改动入口及实际行为：
  - Phase 1（来源归因、多 Guard 运行期执行与合规/认识双轨分离）：
    - `demo/layered_orchestration_abi.d.ts`、`demo/layered_orchestration_contract.ts`、`demo/layered_orchestration_coordinator.ts`：新增可选 `ActionGuards` / `EffectiveGuards`（`resetPolicy`, `minUntriedBeforeReset`, `minDiscoveryFollowups`, `blockKnownNoop`, `blockKnownFatalEdge`, `preflightTools`, `hardFatalGuard`）校验与依赖版本绑定。
    - `demo/arc_layered_prelude.py`、`demo/arc_layered_python.ts`：增加 `StepFact.actor_origin`（`solver_voluntary` / `game_over_recovery` / `host_replay_prefix` / `env_reset` / `action`）、`env_reset_detected`、`active_guards` 合并求值、`preflight_tools` 多槽执行与 `guard_events` 遥测（含 `hardFatalGuard` 不可覆盖门禁）。
    - `demo/arc_layered_components.ts`、`demo/arc_layered_extension.ts`：新增 `GuardComplianceBucket` / `recordGuardEvent` / `isGuardOverlyStrict`；`Atomic Evidence Ledger` 与 `computeResetAudit` 输出 `origin=`；`consult` 将 `Compliance / Guard Ledger` 与 `Falsified` 分离；移除 `voluntaryResets >= 2` 自动把策略卡标 `quarantined` 的反馈反转，改为 `[COMPLIANCE_GAP]` 与 `strategy_compliance_gap` 事件；更新 `RESET_CHURN` 提示要求通过可执行护栏收敛而非改写散文。
  - Phase 2（无副作用 `_T` 历史回放与提交前门禁）：
    - `demo/arc_layered_prelude.py`、`demo/arc_layered_python.ts`：新增零副作用 `_dry_run_guard_replay` / `dryRunGuardReplay`（以 `_host` 快照隔离运行）与 `_dry_run_completion_check` / `dryRunCompletionCheck`。
    - `demo/layered_orchestration_coordinator.ts`、`demo/arc_layered_components.ts`、`demo/arc_layered_extension.ts`：新增 `validatePolicyCandidate` 静态拒绝无条件 `reset-first` 策略；拒绝 0-support 且全败的 `verify` 规则；提交 `orchestration`（TS/LoopSpec）或 `preflight` / `completion_check` 工具前校验拦截历史进展步或双帧反例失败即拒绝写入 `HEAD`（工具标为 `variant_broken`）。
  - Phase 3（失败谱系、试用窗适应度与自动回滚、审计降频）：
    - `demo/arc_layered_components.ts`：持久化原子 `lineage.json`（`recordLineage`, `updateLineageVerdict`, `isCandidateRejected`, `renderLineageSummary`, `componentBodyHash`），阻止已回滚/证伪候选哈希重采样。
    - `demo/layered_cognitive_core.ts`、`demo/arc_env_adapter.ts`、`demo/arc_layered_extension.ts`：新增 `ActiveTrial`（默认 8 动作试用窗锁 `trial_window_active`，基于 `level_ups` / `newStates` / `churnRate` 基线增量判定 `promoted` / `rolled_back` / `superseded`）；触发自动 `restore` 到 `parent_version`（或 `retire`）并交付 `AUTO-ROLLBACK:` 回执；默认 `correctiveMax = 4`；收拢 `cognitiveAudits < 2` 与冷却 10 步且进展期静音；`host-reframer-frontier` 设为 `allow_inspect: false`。
  - Phase 4（三层阶段记忆、`timedOut` 保轨与跨关乐观延续）：
    - `demo/arc_layered_context.ts`：在 `AtomicTransitionSummary` 透传可选 `actorOrigin`，新增持久化 `EpisodicMemoryStore`（原子写入、保留 `level_complete` 且总长封顶 24 条、`renderForEvolution` / `renderForContinuity` / `latestWinAnatomy`）。
    - `demo/arc_layered_components.ts`：导出 `isCoordinateFree`；`onLevelTransition` 保持无坐标 `scope="game"` `confirmed` 记忆与 `# role: preflight` 工具在线并标记 `cross_level_watch`，结算或反例清除该标记。
    - `demo/arc_layered_extension.ts`：在 `attempt_end` / `trial_closed` / `compaction` / `level_complete` 写入 `harness/episodic-memory.json`（`lastWinAnatomySummary` 从持久化恢复），在不突破 `maxDossierChars` 下注入演化 dossier 与压缩摘要；超时且 `mutations.length === 0` 时保留 `lastEvoTraceIndex`；新关 `cross_level_watch` preflight 首遇有效进展绕过立即降级 `probation` 并记录 `guard_cross_level_demoted`。
- 功能/相关回归检查（均在最终代码与测试编辑后于本工作树运行）：
  - Node 全量分层测试（19 个测试文件：`arc_layered_*.test.ts` 与 `layered_*.test.ts`）：
    - 命令：`$files = (Get-ChildItem tests/arc_layered_*.test.ts, tests/layered_*.test.ts).FullName; node --experimental-transform-types --test --test-concurrency=1 $files`
    - 结果：`371 passed, 0 failed, 0 skipped`（duration `90690ms`）。注：同步将两处受 Phase 3 既有设计预期约束影响的既有扩展测试对齐新契约（`verify_contradiction` 上限由 3 调整为 2；`orchestrationTs` 拒绝 consult 测试推进 8 个非进展步以先结算 8 动作试用窗再触发 `no_progress_since_evolution`）。
  - Python 全量分层测试（4 个测试文件：`test_arc_layered_budgets.py`, `test_arc_layered_evolution.py`, `test_arc_layered_experiments.py`, `test_arc_layered_real_launcher.py`）：
    - 命令：`$env:PYTHONPATH = "src"; $pyFiles = (Get-ChildItem tests/test_*layered*.py).FullName; python -m pytest $pyFiles -q --tb=short`
    - 结果：`38 passed in 1.17s`（0 failed, 0 skipped）。
- 负例验证覆盖：
  - `reset-first` 策略在静态/协调器与 `reflect_component` 提交期被拒绝；
  - 0-support 且反例大于 0 的 `verify` 规则被提交门禁拒绝；
  - 误拦历史进展步的 `orchestration` 策略与双帧不一致的 `completion_check` / 抛错 `preflight` 工具在干跑回放中被拦截；
  - 已回滚组件完全相同哈希在后续演化中再提交被 `Lineage gate rejected` 拒绝；
  - 带硬编码坐标 `(12, 8)` / `x=4, y=9` / `grid[3][4]` 的 `preflight` 工具换关仍落入 `probation`，而无坐标 `preflight` 工具在被有效进展绕过后立即 `guard_cross_level_demoted` 降级 `probation`；
  - `evolution_round` 超时且 0 变更时，下轮 `FAST_REPAIR` dossier 仍保留超时前未审计动作轨迹并控制总长在 `maxDossierChars` 内。
- 机会漏斗与断点：本地测试使用合成 mock/scripted provider 与本地 WASI/Python 环境，仅验证机制功能与跨模块全链路接线；真实模型在实战中是否自主采纳可执行 `guards` / `preflight`、是否触发正确退化回滚及其净收益均未测量。
- 语义与连续性：本地测试验证了 `episodic-memory.json` 在 `level_complete`、`attempt_end`、`trial_closed`、`compaction` 落盘与重构注入 `dossier` / 压缩摘要，及 `actorOrigin`、`Compliance / Guard Ledger`、`lineage.json` 跨重开保持语义一致；真实超长会话压缩后的认知连续性尚待真实运行评估。
- 成本与任务结果：未运行任何付费真实 provider ARC 评测，真实父子总成本、通关率与净延迟收益未测。

| 证据层级 | 状态 | Provider / environment | 产物及结论边界 |
| --- | --- | --- | --- |
| 功能正确 | 已验证（本地） | Windows 本地 Node + Python（mock/scripted + Python kernel prelude） | 19 个 Node 分层测试文件 `371/371` 通过，4 个 Python 分层测试文件 `38/38` 通过 |
| 全链路可达 | 已验证（本地离线链路） | Windows 本地集成测试（prelude ↔ TS bridge ↔ coordinator ↔ components ↔ context ↔ extension） | Phase 1–4 端到端离线集成用例覆盖提交门禁、Guard 执行与绕过回传、试用窗自动回滚、谱系拦截、阶段记忆注入与跨关降级 |
| 自主采用 | 未验证 | 未运行真实模型 | 无真实 provider/ARC 上模型自主产出并调用可执行护栏、完成检验与回滚收敛的观测 |
| 净收益 | 未验证 | 未运行真实 provider/ARC | 无配对基线对照下的通关率、RESET 频次与父子总成本净收益数据 |

## 交付决定

- 已支持和未支持的声明：
  - 已支持：在本地可复现离线链路中，自进化链路具备 `actor_origin` 来源可审计、可执行多 Guard 拦截与合规/认识双轨账本、`reset-first` 静态门禁与零副作用 `_T` 历史回放拒绝、`lineage.json` 死胡同哈希拦截、`CognitiveCore` 试用窗自动结算与父版本回滚、高频中途审计降频，以及持久化 `EpisodicMemoryStore` 阶段记忆注入、超时保轨与 `cross_level_watch` 乐观跨关延续。
  - 未支持：尚不能宣称已在真实 ARC 游戏与真实 LLM provider 上实现更高通关率、更低总成本或稳定的模型自主采用。
- 决定与依据：Phase 1–4 全部本地目标与离线回归（409/409）通过，具备进入对照实验前提；依据 `docs/development-workflow.md`，不提前越层宣称净收益，保留分支改动待授权实测验证。
- 剩余验证与下一可证伪检查：在用户授权预算下，以 `origin/claude/l5-on-qwen27b-cognitive` (`23a3518`) 为对照基线，在相同真实模型与保留集 ARC 关卡上运行对照，测量（1）门禁拒绝/合规拦截占比、（2）回滚触发与死胡同重采样减少量、（3）单位关卡进度与 voluntary RESET 比率及父子总成本。
- 关联 backlog：[延后研究待办 A/D](../deferred-research-todos.md)（本轮涉及适配器执行边界 A 与压缩/跨关连续性 D，相关开放项继续保留）。
