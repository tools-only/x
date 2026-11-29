# Meta-harness 变更记录：折叠重复压缩与 action-cycle 观测边界

日期：2026-11-29。状态：实现/功能验证/真实运行诊断；净收益未验证。

## 问题与命题

- 真实失败/机会及材料：Layered ARC 会话中，重复观测结果可被重复折叠，同一 action cycle 内跨轮纯观测未被统一计数；实际运行 `runs/a0-fold-scripted-20261129/` 暴露的是接线验证机会，不是新失败证据。观察：folding 每次重投影可能重复消耗上下文估计；推测：单调投影可避免该抖动。当前代码 `demo/arc_layered_extension.ts`。
- 窄命题：当 `ARC_LAYERED_MONOTONIC_FOLD=1` 时，已折叠 toolResult 在后续 context 请求中保持同一投影，不被重复折叠；跨 turn 的纯观测在同一 action cycle 内累计，实际 action 提交后重置，从而减少重复上下文处理并在提交动作前给出可观察边界。
- 减少的负担：减少 folding/eviction 后重复 fold 计算与重复投影；父 Agent 无需自行记住“这轮已检查多少次”，由 runtime 在工具结果中提供 action-cycle 计数。
- 适用条件、合理不使用条件与推翻条件：适用 opt-in Layered 路径；`recoverableFold` 或新旧 session 输入不同时不适用。若 provider 无法在 nudge 后合并检查并提交动作，或真实运行中 fold 抖动与观测开销未下降，则推翻保留依据。
- 范围及非目标：本次只改 Layered runtime 的 folding 与观测边界提示，不新增分析能力，不改 `arc_action`，不处理历史 frame、checkpoint 或 session 恢复。

## 设计与成本

- 选择与取舍：复用 `toolCallId` 作为单调投影键，只在 opt-in 时启用；cycle 计数放在 python 工具结果内，不新增常驻字段。避免引入新 worker 或表单。
- 生命周期：opt-in 开启后由 runtime 自动投影和计数；action 后自动重置；eviction 清除对应 key；关闭环境变量即恢复旧行为。无等待外部反馈的转移。
- 首次获益路径：合并后下一次 Layered provider 运行可直接读取新配置；保留决策依赖下述功能结果与后续真实运行。
- 新增与移除：新增 opt-in 环境变量、`CycleMetrics`、折叠投影 map、工具结果中的 cycle nudge；移除重复 fold 行为。无新增父 Agent 常驻义务。
- 权限/版本/环境边界：不改动 credential、model resolution 或环境权限检查；仅真实 Layered qwen27b 配置启用 opt-in。
- 放弃与恢复：负收益时关闭 `ARC_LAYERED_MONOTONIC_FOLD`；环境历史不可回退，功能可回滚。

## 运行前实验协议

- 目标证据层级：本次验证功能与全链路 mock 接线；真实运行仅诊断 opt-in 机制是否生效，不验证净收益。
- 主要变量与比较器：`ARC_LAYERED_MONOTONIC_FOLD=0/1`；旧 per-turn observe 行为为对照；其他配置保持不变。
- 模型/provider/推理配置、任务和初态：mock ARC SDK 与 scripted provider 用于 smoke；真实运行使用 qwen3.8-27b / az、真实 ARC `su15`，但运行中途进程被暂停且日志停止，故不构成完整对照样本。
- 独立样本与运行顺序：未定义真实样本；后续应使用同任务、同初态的成对运行。
- 总预算与停止规则：真实运行预算由用户授权；进程暂停后新增运行需再次授权。
- 主要指标与判定标准：mock 层检查 fold 稳定性、eviction 后状态、cycle 事件与计数；真实层需比较无效动作、重复观测、任务进度和总成本。
- 负例：新旧 session 不复用 fold map；纯观测达到 cycle 上限时终止并要求下一次提交动作；action 后 cycle 清零。
- 遥测及材料：`fold`、`evict`、`python`、`observe_limit` 已记录；cycle 字段进入 `observe_limit`。缺少 provider 采用、任务结果和成本对照。

## 实现与验证

- 改动入口及实际行为：`demo/arc_layered_extension.ts` 增加 monotonic fold、action-cycle metrics 与 nudge；四个 Layered prompt 描述一次脚本内检查并提交动作；`config/arc-layered-real-az-qwen27b.json` 启用 opt-in；测试覆盖跨 turn 累计、action 重置、eviction 清理和新 session 不共享 map。`python_calls` 计数包含本次 action 提交调用本身，因此 action 后重置为 1；下一 segment 的 `before_agent_start` 通过 pending batch 保留该边界。
- 功能/相关回归检查：scripted smoke 已通过，产物 `runs/a0-fold-scripted-20261129/`；extension 测试见下方表后说明。
- 机会漏斗与断点：该机会来自既有 A0 方案，非在线 run 自动识别；未测量自动机会分母。
- 语义与连续性：折叠仅改变工具结果投影，cycle 计数只作为事实提示；不保存、推断或注入研究结论。
- 成本与任务结果：mock 层无真实任务收益；真实运行记录到 94 次 completed provider 调用（66 parent + 36 evolution），reported token 合计 input 1,681,216、output 191,184、cache_read 1,027,584、reasoning 164,292、total 2,899,984；5 次 failed 调用 cost unknown，不能计为零。
- 协议偏离：真实运行启动后进程被暂停，`harness/layered.jsonl` 与 `harness/context.jsonl` 于 2026-11-29T13:38:10Z 停止；不能继续判定运行后行为。

### 真实运行事实

- 运行根：`runs/a0-fold-real-20261129-r1/`。配置快照 `run-config.json`：真实 ARC `su15`、az/qwen3.8-27b、medium thinking、Pi 0.87.0，`ARC_LAYERED_MONOTONIC_FOLD=1` 与 `ARC_LAYERED_EVOLUTION=1`。
- 源状态：本 worktree / 分支 `codex/layered-a0-fold-cycle` 上未提交改动（A0 monotonic fold、action-cycle、相关 prompt/test/config/report）。
- 进度与停止：level 1 `LEVEL_UP`，level 2 `LEVEL_UP`，level 3 在 step 67 `GAME_OVER`（segment 41）；其后 segment 42 evolution audit timeout 300,000 ms；segment 43 后 provider 请求连续 5 次 5 分钟失败（decision 62–66）。进程已暂停而非终止，日志停止时仍处于 game-over 后的审计/请求恢复路径。
- 任务结果：2/9 已见关卡通过，level 3 失败；这是单次探索样本，不能归因于本次 A0 改动。

| 证据层级 | 状态 | Provider / environment | 产物及结论边界 |
| --- | --- | --- | --- |
| 功能正确 | 已验证 | mock ARC SDK / scripted provider | 单元测试与 smoke 只证明实现和接线 |
| 全链路可达 | 已验证 | mock ARC SDK / scripted provider；真实链路通过 | `runs/a0-fold-scripted-20261129/`；真实链路见 `runs/a0-fold-real-20261129-r1/` |
| 自主采用 | 不确定 | qwen3.8-27b / az 真实 ARC，单次探索样本 | 模型响应了 cycle 计数并在 4 次内行动，但 run 暂停且无对照，不能声明一般采用 |
| 净收益 | 未验证 | 无对照真实运行 | 不得声明收益 |

### 真实观测证据

- Monotonic fold 触发：`harness/layered.jsonl` 记录 25 次 `fold`（`parts` 与 `pre_action_observe` 分布）。`harness/context.jsonl` 中已折叠 toolResult 稳定为 14–43 tokens；抽样的相邻 segment 中重复 toolResult 没有逐次变大。
- Pre-action observe 折叠：最后一次 acting 后，`harness/context.jsonl` 中纯观测 toolResult 只剩折叠后的短投影；未见 `[folded ...]` 计数随请求增加。
- Eviction 清理：segment 29 和 36 各一次 `evict`（26,311 / 46,911 tokens removed）；segment 36 evict 后后续 context 投影仍稳定，未见 evict 前 toolCallId 的 stale fold 恢复。
- Action-cycle：`session.jsonl` 有 16 条 cycle nudge，分布为 11 条 `[observe 1/4; action-cycle 1/4]`、4 条 `[observe 1/4; action-cycle 2/4]`、1 条 `[observe 1/4; action-cycle 3/4]`；`harness/layered.jsonl` 的 57 个 `python` 事件未触发 `observe_limit`。每次 action 后计数重置，符合实现边界。
- 采用证据边界：nudge 到达 provider 上下文；模型在达到 4 次上限前均提交 action，可视为响应了边界，但这是单次样本、无同初态对照，不能证明一般采用或收益。

### 运行异常（非本次 A0 命题）

- Evolution audit timeout：segment 40 与 42 各 300,000 ms 超时；segment 42 发生在 game-over 边界。
- Provider timeout/recovery：game-over 后 decision 62–66 连续 5 次 failed，`harness/usage.jsonl` 与 `harness/request-events.jsonl` 均标为 error；未知成本不等于零。
- Verify/strategy churn：`harness/evolution-trace.jsonl` 显示 strategy/rule 在 L1 counter=11、L2 counter=2 后被 contradicted，并从 v5 改到 v9；这是独立于 A0 的组件稳定性问题。

## 交付决定

- 已支持和未支持的声明：已支持 opt-in monotonic fold、跨 turn cycle 计数、mock 全链路，以及真实链路下 A0 机制的观测生效；不支持净收益，也不支持一般自主采用。进程暂停使 run 终态和恢复行为未验证。
- 决定与依据：保留为 opt-in；当前观测未推翻机制，但也未证明收益。
- 剩余验证与下一可证伪检查：先结束或恢复当前 run 并固化终态；然后需要用同初态的真实 qwen3.8-27b 开/关 `ARC_LAYERED_MONOTONIC_FOLD` 对照运行，预算需用户授权。主要检查无效/重复观测、重复 fold、任务进度和父子总成本；strategy churn 与 provider recovery 作为独立因素另行检查。
- 关联 backlog：`docs/deferred-research-todos.md` A 节的投影/action-cycle 项已部分完成；历史 frame、checkpoint、session 恢复未完成。
