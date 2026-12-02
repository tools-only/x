# Layered ARC 的 RESET 展示与执行

日期：2026-12-02（Asia/Shanghai）。状态：本地实现和模拟接线通过。目标分支：`claude/l5-on-qwen27b-cognitive`。

## 问题与命题

当前 layered ARC 在动作列表主动展示 RESET，同时由发现状态、连续动作确认和编排守卫限制显式调用。用户要求按 Duck 的动作列表边界处理。可检验的命题是：求解器常规动作列表及编排契约不再暴露 RESET，授权求解器直接提交仍到达环境，每次照常记账。执行前无需额外确认或为 RESET 改写编排。

## 设计与成本

在 LayeredPython 的动作展示层过滤。layered runner 在启动 bridge 时启用显式 RESET，使执行不依赖公开动作列表，仍走统一的动作解析、授权和计费。移除 RESET 专用拦截及其编排接口。旧 LoopSpec 忽略退役字段，旧 TypeScript 源码仍可编译，执行时忽略退役守卫。保留其他动作守卫、预算、回放的状态校验、失败恢复提示和真实转移记录。执行回执和下一轮状态提供反馈。执行动作的实际环境语义仍由 ARC SDK 决定。

## 运行前实验协议

在本地用 Node、WASI Python 和模拟 ARC 验证。与此分支原行为比较，确认动作列表无 RESET，显式调用可连续执行，发现状态和旧编排配置不能拦截该动作。对照检查普通动作预检、GAME_OVER 恢复和耗尽预算。用仓库脚本验证 Pi/bridge 接线。无付费运行。

## 实现与验证

- 模拟接线的第一轮发现共用 bridge 从动作清单删去首步及连续 RESET，并将该清单用于执行校验。layered runner 启用显式 RESET 后，bridge 记录的动作顺序为 RESET、普通动作、RESET、RESET，模型请求中的 `Valid actions` 均无 RESET。
- Node 的动作约定、WASI、工具生命周期、编排及组件测试通过。pytest 覆盖 layered runner、bridge 租约和失败恢复；扩展到冻结运行器用例时出现 14 项失败，同一提交 `f22f938` 的未改动基线复现全部 14 项。
- 模拟接线产物位于 `runs/l5-reset-smoke-final-20261202-151142/`。检查 `bridge-events.jsonl` 的动作、`smoke-requests.jsonl` 的动作展示，以及 `harness/layered.jsonl` 的编排启用、pass 结束和依赖失效。

| 证据层级 | 状态 | Provider / environment | 产物及结论边界 |
| --- | --- | --- | --- |
| 功能正确 | 通过 | 夹具、WASI Python | 常规动作展示、显式执行、终态恢复、预检与编排回归 |
| 全链路可达 | 通过 | 脚本 provider、mock ARC SDK | Pinned Pi、WASI Python 和生产 bridge |
| 自主采用 | 未验证 | 真实 provider、ARC | 需在普通运行中观察 |
| 净收益 | 未验证 | 真实 provider、ARC | 需可比的独立对照 |

## 交付决定

交付当前分支改动。后续若需要验证模型会在合适时机自主使用 RESET，须另以获授权的真实 ARC 运行核查模型动作及代价。关联 [ARC adapter 待办](../deferred-research-todos.md#a-arc-adapter-职责边界主要待办) 的 RESET 展示、执行和环境语义边界。
