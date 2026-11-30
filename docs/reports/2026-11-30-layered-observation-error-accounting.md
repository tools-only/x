# Layered Python 失败与观察额度

日期：2026-11-30（Asia/Shanghai）。状态：局部修复，真实运行待核验。

## 问题与命题

用户报告另一台电脑的运行中 `max_rounds_exhausted=1`、四次 `observe_limit`、cycle 观察数从 `4/4` 到 `7/4`、segment 19–22 无动作并以 `idle` 结束；Python 有四次 error、四次 truncated、两次 kernel restart。两次 30 秒 cell timeout 含 `import numpy as np`。原始运行产物和配置尚未取得，因此这些事件的先后关系及错误内容未核实。代码中，Python 失败且未执行动作的调用仍增加 `observation_calls`，并可能触发观察上限。这是一个可独立定位的计数问题，不能据此解释全部纯观测 segment。

窄命题：Python cell 失败且没有动作时，保留错误及 Python 调用计数，但不消耗成功观察额度；随后成功的观察仍受原有上限约束。该修复减少错误恢复时的误结算。若真实轨迹的观察上限均来自成功观察，本改动不会改变这些上限，命题对该次 idle 无解释力。用户仍决定是否行动，额度提示允许根据证据选择行动或说明停止理由。

## 设计与成本

复用现有 `outcome.error` 边界，在观察计数和上限判定处排除失败。动作、错误、截断、kernel restart 与 runner idle 机制仍按原有路径记录和处理。没有新增字段、worker、管理轮或常驻门禁；只有现有观察提示改写。失败发生后下一调用由 Agent 决定，成功观察进入既有 cycle 计数，实际动作清零 cycle。行动回执仍由原路径反馈。此机制在每次行动后重置，运行结束时自然退出。

`max_rounds_exhausted` 是 evolution 未在限额内成功结束的退出原因。`truncated` 对应 Python 输出超过 4096 字符。30 秒 watchdog 中止 cell 后下次调用重建 kernel。当前没有跨电脑的 Python 环境、cell 全文和耗时分段，不能把 `numpy` 导入判定为超时根因，也不据此提高超时或 evolution 轮数。cycle 超额值来自跨 segment 保留的动作周期计数，runner 在连续无动作 segment 后按 idle 上限退出；这些行为目前只是代码解释，须与原始轨迹核对。

## 验证与证据边界

测试先在原计数逻辑下失败，修改后运行 `node --experimental-transform-types --test --test-name-pattern="failed Python cells do not consume|pure-observation calls are capped|action-cycle limit settles|pure observation accumulates across turns|rejected action does not reset" tests/arc_layered_extension.test.ts`，6 项通过。覆盖失败后同一 turn 的成功观察、跨 turn 的 cycle 上限、错误计数和行动后重置。`git diff --check` 通过。完整扩展测试为 106/110，通过本次相关项，四个 Phase 1 panel/工具反馈/stuck audit 测试失败；这些失败与本次修改的断言无交集，尚未做基线对照，整套测试不能声明通过。

| 证据层级 | 状态 | Provider / environment | 产物及边界 |
| --- | --- | --- | --- |
| 功能正确 | 定向通过 | Node test double，指定分支 | 失败 cell 不增加观察数，成功观察仍达到上限 |
| 全链路可达 | 未验证 | 另一台电脑的 Pi/bridge/native kernel 未取得 | 需要原始运行轨迹或新的有界接线运行 |
| 自主采用 | 未验证 | 原真实 provider 配置未知 | 需要查看后续模型选择和动作回执 |
| 净收益 | 未验证 | 无对照预算授权 | 需要独立、相近预算对照，含父子成本和任务进展 |

下一核验先读取原运行的 `summary.json`、`run-config.json`、`harness/layered.jsonl`、`harness/evolution-trace.jsonl`、相关 `session*.jsonl` 与 Python cell 全文，按时间关联失败、上限、evolution 和 idle。若错误与上限没有重叠，应转查成功观察重复、输出截断后的恢复及模型在续跑时收到的上下文。后续真实 provider 测试需要先固定模型、初态、比较版本、动作和时间/token 预算，记录成功动作、无效动作、延迟及所有失败片段；本轮未运行付费样本。

关联待办为 [ARC adapter 边界和动作周期](../deferred-research-todos.md#a-arc-adapter-职责边界主要待办)及 [跨压缩认知连续性](../deferred-research-todos.md#d-压缩后的认知连续性)，两项继续开放。现有脚本接线记录见 [Layered 优化记录](../plans/2026-11-29-layered-arc-runtime-optimization.md)。
