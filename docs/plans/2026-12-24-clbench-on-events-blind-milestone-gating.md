# Meta-harness 变更记录：CL-Bench on_events 盲反馈里程碑门控与声明式调度判定

日期：2026-12-24（Asia/Shanghai）。状态：实现完成；本地定向验证通过，真实 provider 未验证。

## 问题与命题

- 真实失败/机会及材料：CL-Bench 盲反馈任务（不返回分数）下，`on_events` 的 `milestoneEveryN` 仍在每个里程碑边界触发 ADAPT；而 `observe()` 内 ADAPT 同步等待，造成父子模型调用与墙钟阻塞。另，声明式 orchestration 只要含 `adapt_on_failure` 即被 `hasDeclarativeAdaptSchedule` 判为有调度，回退到 legacy `adapt_every=1`，绕过 `on_events`。
- 窄命题：在不改默认事件订阅、不新增工具/schema/门控的前提下：①`milestone` 事件可选要求至少一条有分回执（`milestoneRequiresScoredFeedback`，仅 CL-Bench on_events 启用）；②只有显式 `adapt_every` 才覆盖 `on_events`。
- 减少的负担：盲反馈任务上的无信息量边界 ADAPT（同步阻塞下一轮 TASK）。
- 适用/不使用/推翻：适用于 `on_events` + 盲反馈任务；显式 `adapt_every` 或失败/矛盾/工具错误事件仍可唤醒；有分任务的里程碑行为不变。若真实运行中盲门控导致需要的早期纠错被推迟或得分下降，则推翻。
- 范围及非目标：只改调度判定与测试；不改 `observe()` 同步等待结构、不移植 ablation 开关、不实现 guarded_search。

## 设计与成本

- 选择与取舍：在现有 `feedackGroundingOf`（从 `buildBoundaryDossier` 抽出复用）+ `on_events` 策略上加一个可选布尔；零新存储、零新常驻提示。
- 首次获益路径：无父模型决策；CL-Bench on_events 运行自然生效。
- 新增与移除：`PiHostOptions.defaultEvolution.milestoneRequiresScoredFeedback?`（默认 false）；`hasDeclarativeAdaptSchedule` 改为 `hasExplicitDeclarativeAdaptEvery`。
- 权限/版本/环境边界：保持既有 Pi/路径/预算边界。
- 放弃与恢复：`milestoneRequiresScoredFeedback=false` 恢复旧里程碑；移除该字段恢复旧声明式判定。

## 运行前实验协议

- 目标证据层级：功能正确 + 本地接线；真实 provider 自主采用/净收益未验证。
- 主要变量与比较器：盲反馈下 on_events（门控）vs legacy；授权后观察 ADAPT 触发次数、父子 token/墙钟与得分。
- 预测：盲回执不触发 milestone；失败事件、有分 milestone、显式 `adapt_every` 仍触发。
- 负例：盲回执不触发；rejected 触发；有分 milestone 触发；`adapt_on_failure`-only 不退回每边界；显式 `adapt_every` 覆盖；默认配置不受影响。

## 实现与验证

- 改动入口：`packages/cognitive-harness/src/kernel/host_pi.ts`（`milestoneRequiresScoredFeedback`、`hasExplicitDeclarativeAdaptEvery`、抽出 `feedbackGroundingOf` 并在边界复用）；`integrations/continual_learning_bench/extension.ts`（on_events 开启门控）；`tests/clbench_domain_policy.test.ts`（更新并新增 2 例）。
- 功能/相关回归：`node --experimental-transform-types --test --test-concurrency=1 tests/clbench_domain_policy.test.ts` → 16/16 PASS；`tests/kernel_host_pi_codeact.test.ts` → 70/70 PASS。
- 真实 run 对照、机会漏斗、语义连续性、成本与任务结果：未测（未授权付费运行）。
- 协议偏离：`check_core_boundaries.mjs` 报 4 条既有 `best_score` 领域契约问题（`host_pi.ts:2202/4077/4078`、`task_state.ts:546`），不在本次改动行，未处理。

| 证据层级 | 状态 | Provider / environment | 产物及结论边界 |
| --- | --- | --- | --- |
| 功能正确 | 定向通过 | 本地 Node 25.5 + test fixtures | 只证明调度判定与接线；不代表真实采用 |
| 全链路可达 | 本地接线通过，真实链路未验证 | 本地 host fixture；无真实 provider | `on_events` 边界结算路径可达 |
| 自主采用 | 未验证 | — | 需真实运行观察触发分布 |
| 净收益 | 未验证 | — | 需固定快照配对（on_events vs legacy） |

## 交付决定

- 保持实验候选；默认仅在 CL-Bench on_events 启用门控。
- 下一可证伪检查：授权后在 `orchestration-decisions.jsonl` 核对盲任务 `adapt_due` 与 `trigger_signals` 分布、ADAPT 次数、父子 token/墙钟与得分。
- 关联 backlog：父子成本/上下文连续性条目；未关闭。
