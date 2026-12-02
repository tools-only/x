# Meta-harness 变更记录：S0 减少默认动作摩擦与观测丢失

日期：2026-12-02（Asia/Shanghai）。状态：实现完成、本地功能检查通过；采用与收益未验证。基线：`89ad04099e984cc5b2873876638441d8a1327e1e`。

## 问题与命题

- 已见事实：`demo/arc_env_adapter.ts` 默认启用 `deterministicGraphFriction`；`demo/arc_layered_extension.ts` 默认暴露 UNDO、折叠前序纯观测结果，并在 observe 上限强制停工具与条件触发 host reframer。`docs/reports/2026-11-29-layered-a0-fold-cycle.md` 的单次真实运行中，前序观测确实在 provider 上下文被压缩为短投影，但无保留原文的匹配对照。默认图边阻断、UNDO 和自动咨询的真实净负担尚未量化。
- 窄命题：在相同动作/模型/预算下关闭可选的图边拦截、前序观测折叠与 observe 硬限，并隐藏未主动启用的 UNDO，可避免无授权的停批、历史分析消失和强制辅助往返；软阈值仅提示行动机会。PNG 补齐像素尺寸至 16 的倍数只保证传输布局，不预设 token/cache 节省。
- 减负：降低父 Agent 因不必要的停批、重读消失的观测以及自动 host consult 带来的轮次和 child 成本；保留简短非阻塞计数供 Agent 决策。
- 适用/非适用及推翻：仅 layered 路径及相关运行选项；需要旧比较行为时可显式启用相应旗标。若匹配的真实运行中有效进展或总成本（含父子）未改善、已有信息被错误丢弃或关键安全校验被放松，则否定默认改动的净收益命题。一个 bundled S0 差异不能单独归因到子因素。
- 范围：仅 S0 默认/提示/PNG/活跃投影和对应测试；不修改 Pi native compaction、Python 跨关重置、新 Prompt 体系、状态机模型或环境 action 接口。

## 设计与成本

- 优先删除硬性工具拦截和自动主导建议，复用现有 observe/cycle 计数提示与日志；不增加 worker、常驻表单或必填字段。`ARC_LAYERED_UNDO=1`、`ARC_LAYERED_GRAPH_FRICTION=1`、`ARC_LAYERED_FOLD_PRE_ACTION=1` 为显式 opt-in；其它已有权限、预算、版本、环境边界原样保留。
- 生命周期：Python 调用后 runtime 在 tool result 附实际 observe 计数，超过阈值仍允许继续；Agent 下一次决定何时调用 `submit_actions`。提交环境 action 后已有 cycle 计数重置，反馈进入后续观测。提示过时于下次 action；图边列表只读输出由现有投影展示。UNDO、图边阻断和前序纯观测折叠可分别显式开启；observe 硬限与观测次数自动咨询已删除，不能由旗标恢复。
- 字段/成本：PNG 左/上留白可能变大，须比较实际图像字节和 token；计数提示只在纯观测时产生，避免每轮常驻。活跃工具顺序固定，`[NEW]` 状态仍由组件持久元数据表达而不反复闪烁。无新的父 Agent 义务。

## 运行前实验协议

- 本切片授权目标：功能与能运行的 mock 接线；真实 provider 自主采用/净收益未授权。对照为固定提交 `89ad040` 与 S0，后续如需要归因再逐旗标消融。
- Provider/environment：本地 Node tests 用 mock Python 与真实 projection 函数；真实对照拟用相同 provider/model、相同任务与独立初态，具体配置须按用户授权在运行前冻结。不得用脚本 provider 宣称模型行为。
- 本地预算：只运行针对性 Node/Python 测试；不执行付费 provider。真实预算/样本：未授权，运行顺序、重复次数、父子 token/时间/动作上限需授权前确定。停止规则：任一预算/环境完整性异常立即停；无法定量时只报告未验证。
- 指标：可重复的合法折返不被默认阻止；观测正文跨 acting 的 context 投影是否保留；过阈值 Python 调用是否真正执行且不自动 consult；显式旧旗标是否恢复；PNG 像素宽高是否为 16 的倍数。真实对照另测进度、无效动作、父子 token/cache、墙钟、管理轮次、失败/pending 与连续性。可接受的任务效果退化：无预先许可，不可事后用 token 节省抵销进度损失。
- 负例：显式 UNDO 仍可用；图边显式开启仍执行保护；带文本/图片的纯观测不被意外删除；错误 Python cell 不计 observe；没有 harness components 时不添加 panel；超阈值但持续计算时不触发 host-reframer。
- 遥测：既有 `harness/layered.jsonl`、`harness/context.jsonl`、`harness/usage.jsonl` 可诊断展示及调用；S0 只通过真实 run 的后续动作才能评价采取和改变行动。缺少跨分支真实对照和 PNG provider 输入计量。

## 实现与验证

- `demo/arc_layered_extension.ts` 默认隐藏 UNDO、关闭图边摩擦及行动前纯观测折叠；保留非阻断 observe/cycle 计数提示，删除 observe 硬停和仅因阈值而自动咨询；固定 `ACTIVE HARNESS` 顺序并移除 `[NEW]` 闪烁；PNG 默认 scale 8 且宽高补齐至 16 的倍数。`demo/arc_env_adapter.ts` 同步将确定性图边摩擦改为显式开启，system harness prompt 修正宽 `expect` 说明。对应 Node 测试覆盖默认与 opt-in、软阈值、投影及 PNG。
- 本地验证命令：`node --experimental-transform-types --test --test-concurrency=1 --test-reporter=spec tests/arc_layered_extension.test.ts tests/arc_layered_python.test.ts`（262/262 通过，退出码 0）；`git diff --check`（无空白错误）。此前一次完整回归出现 6 项失败：5 项 orchestration worker timeout 和 1 项 `orchestration_applied` 数量 0≠1；图边测试单独重跑通过，未改代码后的完整重跑 262 项通过。该偶发失败保留为环境/调度相关未定位风险，不据此宣称稳定性已证实。不运行付费 provider。`docs/deferred-research-todos.md` A 的投影/动作边界与 D 的关键认知保留仍开放；本地检查不勾选质量项。

| 证据层级 | 状态 | Provider / environment | 产物及结论边界 |
| --- | --- | --- | --- |
| 功能正确 | 通过本地定向检查 | Node 测试 / mock Python 与受控 fixture | 默认和显式开启路径、非阻断阈值、固定投影及 PNG 断言；不代表真实 provider 行为 |
| 全链路可达 | 未验证 | 实际 Pi/bridge + mock SDK/provider 尚未运行 | 本地测试只覆盖函数与部分接线 |
| 自主采用 | 未验证 | 真实 provider 未授权 | 无自然运行 |
| 净收益 | 未验证 | 真实 provider 匹配对照未授权 | 无因果收益声明 |

## 交付决定

保持 S0 为独立实验状态；只有针对性免费检查通过后才能声明实现正确。下一可证伪检查是用户授权后预注册的真实 provider 成对运行，检查 action 进度、管理轮、缓存与父子总成本；未授权前不运行。关联 deferred-research-todos A（adapter/投影边界）及 D（前缀/认知连续性）仍开放。
