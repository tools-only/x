# Layered S2：可切换的简洁 Prompt v2

日期：2026-12-02（Asia/Shanghai）。状态：独立 opt-in 实验臂，功能检查通过；真实运行未验证。基线：`89ad04099e984cc5b2873876638441d8a1327e1e`。

按 [开发流程](../development-workflow.md) 执行。本记录只代表独立 S2 工作树；S0/S1/S3 与累积消融由协调会话处理。

## 问题与命题

- 观察：`demo/arc_env_adapter.ts:40` 固定加载旧 system prompt；`demo/arc_layered_extension.ts:551` 固定加载旧 state prompt；旧 harness system prompt 同时宣讲 `memo`、`work/claims/*.py`、`work/claims.json`、L3/L4 Memory 和很长的操作方法，且给出与当前实现不符的宽 `expect` 拒绝规则。`demo/arc_layered_extension.ts:145` 的 Evolution prompt 带有 33 条重型操作指令，`3571` 后的自动审计覆盖十余类边界。代码是实际机会证据；用户粘贴方案对成本及游戏收益的判断尚未用真实 provider 对照证实。
- 窄命题：在 Qwen harness profile、明确选用 v2 且不改变环境和预算边界的条件下，一个短而与真实 API 一致的 system/state/reframer/evolution 提示与低频自动审计，能减少常驻输入及非必要 child 管理轮，而不降低以后真实 provider 的有效任务进展。前半句可免费测试；后半句需真实对照。
- 减少的负担：消除提示冲突、无条件长流程、多种重复记忆协议、同一关不必要的自动审计；首次获益时无需父模型额外工具调用。
- 合理不使用：旧基线实验或未具备 S1/S3 服务时继续用旧提示或只显示已实现的预测接口。推翻条件：出现一个被提示诱导的不存在 API 调用、与观测不符的建议；或在固定预算真实对照下总成本与进展无净优势。
- 范围：独立新模板、显式 opt-in loader、低频 v2 Evolution、定向测试。S1 原生 compaction、S3 world model 服务、S0 默认摩擦变更不在此实现。

## 设计与成本

- 简化/复用：保留现有模板解析、事件/动作状态和 same-model budgeted child 调用；只替换 opt-in 文案，按真实标志渲染。原生 S1/S3 接口在本分支不存在，不能写入运行时系统提示。`arc_layered_compact.md` 给 S1 集成加载，独立 S2 中不主动调用；这项资产不算已采用。
- 生命周期：Qwen profile 且明确 env flag 时 runtime 读取 v2 system/state；状态只向父返回环境事实和当前动作摘要；父决定检验或行动。`consult(reframer)` 由父主动调用，同模型受共享预算记录约束；显式启用 Evolution 的 v2 臂只在单关连续至少 24 步无新进展时至多审计一次，产出一项变化或 `no_change`，随后父根据真实回执继续/修订。新关卡重新获得一次审计机会，不跨关强制复用。
- 成本：新 system 提示只常驻 v2 臂；状态模板每次观察输入；深度审计有 parent+child token 和墙钟成本，以原有 `usage.jsonl` 记录后才做净收益比较。独立 S2 不引入新工具、schema、权限门禁或 worker。旧 profile 和未选择 v2 的运行完全使用旧提示与触发。
- 权限边界：已有预算、版本、动作、工作区和主 agent 对组件的决定保持；自动审计没有环境动作权限。含 L1..L5 的开发约束不注入 Pi。保留可显式回退旧模板。
- 失败与恢复：模板读取失败时安装失败而不静默使用不一致的 fallback；无模型、关闭 consult/evolution、无预算或不适用边界时不调用 child。自动审计失败由现有回执记录，不将其视为任务进展。

## 运行前实验协议

- 本次目标：功能正确与局部接线；真实 provider 自主采用及净收益在获预算前均未验证。
- 比较器：同一 `89ad040` 基线的旧模板 arm 与 v2 opt-in，Evolution 关闭时先隔离文案因素；`EVOLUTION=1` 独立对比低频提示/触发。S0/S1/S3 集成后另行对比。
- 配置：仓库 `config/arc-layered-real-az-qwen27b.json` 的 Qwen profile 提供 future comparator，但真实 provider、任务集、样本数、独立重复、运行顺序、时间/动作/父子 token 预算须由用户在运行前授权和冻结；本工作不运行付费实验。
- 免费停止规则：测试失败先定位具体错误；没有 Pi/bridge 全链路测试时将该层标未验证。没有完整 provider 输入计量不得主张 token 成本结论。
- 主要指标（真实运行前须固定阈值）：总父+子输入/输出/缓存、墙钟及管理轮、首个有效动作延迟、任务得分/动作和完成关数、提示造成的不存在 API 调用、合理不使用与错误建议。若得分下降、预算超标或总成本无净改善，保留为实验而非默认优化。
- 负例：v2 关闭保留旧文案；S3 不存在时没有 `test_world_model`/`plan_with_model`；S1 不存在时不声称跨关 Python reset/原生压缩；关闭 evolution/consult 不出现自动 child；未行动状态仍可保留环境事实，GAME_OVER/预算不能被过滤。

## 实现与验证

- 改动入口：`demo/arc_env_adapter.ts` 选择 opt-in system 模板；`demo/arc_layered_extension.ts` 选择 state/reframer/Evolution 文案并限制 v2 自动审计；四个 `demo/prompts/arc_layered_*v2.md` / `arc_layered_compact.md` 文件提供文案，其中 compact 尚未接线。
- 功能/回归：本地 Node 运行 `node --experimental-transform-types --test --test-concurrency=1 tests/arc_layered_*.test.ts`：308 通过、0 失败，含四项 S2 定向测试。首次回归因工作树缺失 `typescript` 依赖而失败；恢复主工作区依赖并在本工作树独立 `npm ci --ignore-scripts --offline --no-audit --no-fund` 后重跑通过。Node 输出实验性 TypeScript 转换警告，PowerShell profile 因本机策略报错，不影响测试退出结果。
- 机会漏斗：模板选择/注入与模拟 child 调用可测；Pi 是否阅读、实际行动改变与合理不用需真实 provider。
- 语义/连续性：compact 模板只在 S1 集成后才有实际调用；本分支不能宣称摘要进入后续 provider 输入。
- 成本/任务结果：未运行真实 provider；父子 token、墙钟、管理轮与 ARC 动作结果均未测量，不是零。
- 协议偏离：无付费运行；本工作树未做实际 runner/bridge 接线验收。此前误把跨关边界写成 v2 自动审计触发，已按实现修正为每关深度停滞时最多一次。

| 证据层级 | 状态 | Provider / environment | 产物及结论边界 |
| --- | --- | --- | --- |
| 功能正确 | 通过 | 本地 Node，模拟 Pi/model 与 Python 环境；非真实 provider | `tests/arc_layered_prompt_v2.test.ts` 四项定向测试及 layered 回归 308/308；仅证明局部行为和兼容性 |
| 全链路可达 | 未验证 | 实际 Pi runner / bridge | 未执行；模拟接口不能替代全链路 |
| 自主采用 | 未验证 | 真实 provider | 无授权运行；没有后续决策/行动记录 |
| 净收益 | 未验证 | 真实 provider 对照 | 无授权运行；没有父子成本及任务结果配对数据 |

## 交付决定

- 保留独立 opt-in 实验臂：免费功能和回归检查通过；不能宣称真实模型已采用或优化有效。
- 下一可证伪检查：在预算、provider 与样本冻结后，先作旧提示/v2 的同模型配对 ARC 运行，比较整体进展与父子总成本；审阅实际后续 provider 输入中的提示事实与行动证据。
- 关联：[`../deferred-research-todos.md` A/D](../deferred-research-todos.md) 的 adapter/观察边界与压缩连续性保持开放；本独立 S2 不勾选完成。
