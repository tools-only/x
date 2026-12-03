# FE 候选协议恢复：上下文上限与 action 结算

日期：2026-12-03（Asia/Shanghai）。状态：本地实现与脚本验证；真实 provider 验证待授权。

## 问题与命题

- 用户测试报告：fixed 臂曾出现 69,633 输入 token 加 32,768 输出额度超过 102,400 窗口，77 次 propose 未进测评；full 臂有 97 次 propose 在 `max_turns=4` 内只得到 action、未提交候选。这些数字是用户对原测试的报告，非本次复跑产物。
- 窄命题：若旧候选源码可在结算后折叠、当前请求按剩余上下文限制输出额度，并给最后一次 action 一次受全局调用/墙钟约束的提交机会，则上述两种协议失败的候选损失在相同条件下下降；不能据此推断任务收益。
- 减少的负担：不让重复旧源码占据输入，也不让可用回执仅因本地轮次边界报废；不新增 Agent 选择步骤、worker、常驻任务提示或发布门禁。
- 条件与反证：保留当前源码和最近结算事实；如果真实 provider 仍大量返回上下文 400，若最后提交仍只有 action，或投影使下一决策丢失必要反证，则需要修订。预算/时间不足时合理不追加模型调用；超大单条当前输入无法靠删旧消息解决。
- 范围：仅 FE 请求组装、候选 action 结算及 Python 驱动失败记账。L4/L5 是否自主产生、组件有效性和 CL 行为不在本改动证明范围。

## 设计与成本

- 在 `reasoning_projection.ts` 对已有 `settled_content` 做独立于 reasoning 开关的旧源码投影，最近两次已评分提交保留完整内容；签名/加密/redacted 消息不折叠。`runtime.ts` 按需进一步折叠旧提交、淘汰更早已评分交换，同时保持当前源码；这些仅改变发给 provider 的视图，canonical 历史保持可恢复。评分回执优先于可压缩旧源码。
- 新 `context_window_tokens` 由驱动配置传入（本测试环境默认 102400，可覆盖），初始按输入 UTF-8 字节估计并预留余量；实际 `usage.prompt_tokens` 或可解析的上下文 HTTP 400 校准状态。错误反馈允许至多一次、且在剩余调用和墙钟内的重试；这不是精确 tokenizer，也不保证任意 provider 的错误格式均可恢复。输出上限缩小时可能影响长代码提交，须观察真实候选有效率。
- 最后一轮 action 后，只有全局预算和墙钟允许才再发一次明确要求提交的请求；若仍不结算，返回 `action_exhausted` 和原 action 回执。Python 驱动记 `protocol_failure`、消耗调用及 usage；propose 可进入下一迭代，evolve 不把失败误记为成功发布。没有无预算调用、静默组件发布或人工替 Agent 选择组件。
- 反馈环：下一 propose 读取评分历史与保留回执，下一轮根据是否有有效候选继续；action 回执进入当前最终提交调用，失败收据进入 `history.jsonl` 供诊断。旧源码在被评分并超过最近两次保留窗口后退休；运行时压缩仅用于当前 provider 输入。
- 入口/退出：`algorithm.py` 的 propose/evolve payload → `runtime.ts` 的 `projectFrontierHistory` 与 `callModel` → 模型回复/回执 → 驱动计账与评分。预算、超时、版本及现有 component 权限检查仍保持；runtime state 的校准比例跨冷启动 op 使用。配置归属与更广义 adapter 依赖方向仍是 `docs/deferred-research-todos.md` §A 的开放项。

## 运行前实验协议

- 本轮目标限功能正确与 scripted 全链路接线；对照是同一 scripted provider 下修改前的定向红灯与修改后绿灯。主要变量为上下文/源码投影以及 action 最后结算；二者分别有测试，不据同一测试归因任务收益。
- 脚本 fixture 覆盖 102400 上限、69633 输入与 32768 请求输出，四轮 action/有无额外全局调用，HTTP 400 校准与跨 op 恢复，重复大源码保留旧评分回执，驱动继续评分下一候选及 evolve 失败记账。负例：余额耗尽时不得继续调用；保留当前源码和签名 payload。
- 未授权付费真实 provider 实验，故未预设模型/任务独立样本数和预算，不得从本记录声称自主采用或净收益。若获授权，先冻结 provider 模型、真实上下文窗口、推理配置、fixed/full 初态及预算；用独立重复对照比较 HTTP 400、action_exhausted、有效候选/评分、总输入输出 reasoning、延迟及父子总成本，失败/pending 一并计入。明确允许的有效率退化阈值后再跑，不能事后挑选指标。

## 实现与验证

- 修改：`integrations/frontier_engineering/runtime.ts`、`reasoning_projection.ts`、`algorithm.py`；测试 `tests/frontier_reasoning_projection.test.ts`、`test_frontier_cognitive_adapter.py`。没有更改 CL 或冻结 ARC 路径。
- 2026-12-03 Windows/Node 25.5.0、Python 本地 scripted HTTP provider：`python -m pytest tests/test_frontier_cognitive_adapter.py -q` → 32 passed、3 skipped、1 warning（既有测试 reader thread 的 GBK UnicodeDecodeError）；`node --experimental-transform-types --test --test-concurrency=1 tests/frontier_reasoning_projection.test.ts` → 6 passed。`git diff --check` 无输出。定向新测试在关键修复前曾观察到对应红灯，修复后绿灯；中途增强旧回执断言先失败，再收紧投影的目标输出预留后通过。
- 链路证据仅覆盖 Python 驱动 + 真 Node 子进程 + scripted HTTP provider 和 stub scorer 的路径，不覆盖真实 FE provider 自主行动或完整 benchmark 性能；预估输入、实际 token 使用与省略交换在模型 trace 留证。`protocol_failure` 是失败记账，不算评分或演化采用。
- 机会漏斗：用户报告的两类协议失败是待复测基线；本次 fixture 证明模拟机会时可恢复/可记录。真实普通运行中 L4/L5 识别、创作、装配、语义使用及合理不使用的分母均未知；本轮没有 agent 自主使用证据。
- 偏离：保留旧评分回执的断言暴露了原先把整次交换淘汰的问题，因此投影阶段以请求额度的 75% 作为目标，实际 `max_tokens` 仍按剩余窗口上限计算；这是新的启发式，需在真实 provider 验证输出充分性。reader thread 的 GBK 警告不属于本次协议修复。

| 证据层级 | 状态 | Provider / environment | 产物及结论边界 |
| --- | --- | --- | --- |
| 功能正确 | 通过（上述 fixture 范围） | 本地 Python、Node 与 scripted HTTP provider | 32 passed/3 skipped；投影 6 passed；含预算、回执、校准和恢复负例 |
| 全链路可达 | 局部通过；真实链未验证 | Python 驱动、Node runtime、脚本 HTTP provider、stub scorer | 从 propose/evolve 请求到候选评分/失败记账可达；非真实 FE provider |
| 自主采用 | 未验证 | 真实 provider 未运行 | 不能以 scripted action/提交证明 Agent 自主采用，更不能据此判 L4/L5 成败 |
| 净收益 | 未验证 | 独立对照未运行 | 有效候选、得分、token、时间和父子总成本无真实可比数据 |

## 交付决定

保留为 FE 测试环境候选协议恢复的本地实现；不声称 fixed/full 原 77/97 次失败已在真实 provider 上清零，也不声称 L1–L5 效益。下一项可证伪检查是获预算授权后的同配置真实 provider 小规模重复对照：确认实际 prompt token 与输出配额、旧回执/反证可见、action 后结算率及有效候选率，再决定保留或修订启发式。§A provider 配置归属仍开放，不因这次 payload 传参关闭。
