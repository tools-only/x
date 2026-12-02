# ARC L5 开发迁入共享 Cognitive Core

日期：2026-12-02（Asia/Shanghai）。状态：补丁候选，回归结果分层记录。依据 [开发流程](../development-workflow.md)；本记录只覆盖迁移补丁，不宣称模型收益。

## 问题与命题

- 机会：ARC 的 `claude/l5-on-qwen27b-cognitive` 位于 `89ad04099e984cc5b2873876638441d8a1327e1e`，共同点 `f22f9385d7993848f365744d497f0f916c5238a2` 后有 RESET 展示/执行调整（`396861d`）和能力门限放宽（`89ad040`）两个提交。当前 `main` 为 `b4a0b51b3e4654158edf31e1703a3eb0008ac944`，已经提取 canonical Core，并叠加尚未提交的 [共享宿主](2026-12-02-shared-harness-host.md)。整文件覆盖旧 `demo` 会恢复第二份 Core 或丢失宿主/类型修复。
- 窄命题：按源路径映射迁入两项已提交增量，ARC 下一实际调用能使用新动作展示、编排和能力规则，同时三端继续引用同一 Core，Frontier/CL-Bench 不继承 ARC 环境变量和文本过滤。
- 减少的负担：不再维护两个 Core；ARC 优化只修改 adapter/入口和显式通用选项，保留原 runner。
- 推翻条件：旧 shim 恢复实现、宿主/截止期修复丢失、非 ARC 文本被过滤、默认公共门限改变、预算/版本/权限回归，或补丁不能从声明基线复现，均不接受。
- 范围：准备可审阅迁移补丁及免费回归。未经另行授权不提交、合并、推送或运行付费实验；不改旧 L5 工作树的未提交内容；不读取游戏源码。

## 设计与成本

- 复用：七个旧 `demo` Core 文件映射到 `packages/cognitive-harness/src/`。兼容重导出继续只保留一份实现。保留共享宿主、子预算、sessionDeadline、Frontier 发布事务、CL-Bench 证据截止点。
- 边界：退休的 ARC RESET 编排字段保持旧源码可编译、有效策略忽略；普通 Core 文本不因含 reset 一词被过滤，ARC 展示过滤留在 adapter。verification 容量/反例数、progress evolution 通过实例选项配置；ARC 开关只在 ARC 侧读取，公共默认保留。动作 token、环境预算、失败回执及不可回滚环境历史保持。
- 生命周期：Agent 创作的组件仍经版本/绑定/回放检查进入下一轮。新反例更新 lineage；progress trial 最多延长一次，替换前强制结算；未进展、失败和超时仍进入现有反馈。RESET 显式调用由 ARC runner 启用 bridge 兼容选项，其他 runner 默认不变。
- 首次获益路径：不新增模型决策、表单、worker 或常驻工具；保留现有创作→发布→下一轮投影/调用路径。两策略卡、验证容量、episodic 容量及 reframer inspect 采用源分支 ARC 开关；新增运行成本/收益尚未测量。
- 放弃/恢复：保存迁移前 tracked+untracked 快照和 SHA256；交付前置宿主补丁与独立迁移补丁、逆向检查和应用说明。恢复仅改变代码/组件未来配置，不能回退环境。

## 运行前实验协议

- 层级：目标是功能和有脚本引导的生产接线。真实 provider、自主采用、净收益不在本轮预算内。
- 比较器：迁移前现场（main+b4a0b51+未提交宿主）为负例基线；先迁入源行为测试观察红阶段，再迁生产实现。类型/边界检查、Core/ARC/Frontier/CL-Bench 回归及 L5 scripted-provider smoke 必须新跑。
- 环境：Windows 本地 Node、Python、checkout Pi 0.87.0；smoke 用 mock ARC SDK + 本地脚本 provider，不消耗付费模型。保留 `--no-context-files`。
- 预算/停止：免费命令；约 10 分钟单批上限，长命令后台运行。失败保留日志，修复当前范围内的断点；不以修改生产超时掩盖失败。不安装或修改外部 CL-Bench 环境。
- 判定：受影响行为/权限/预算/兼容测试零未解释失败；三端契约无新增回归；补丁在隔离临时目录的声明基线上可应用，并重建相同文件。缺依赖的检查单列未验证。
- 负例：默认公共 Core 不读 ARC 开关；普通 reset 文本保留；严格/放宽选项并存；单/双独立反例；已回滚候选；无进展/超时额度；RESET 隐藏但显式执行且计费；旧编排兼容、依赖退役与下一轮 fallback。
- 材料：`runs/arc-core-migration-20261202/manifest.json`、`before/` 为保全点，`source-diffs/` 为源增量，`candidate-diffs/` 为换行归一化候选。最终补丁和验证日志在同一目录，交付索引在本记录增量更新。

## 实现与验证

- 保全点：HEAD `b4a0b51`，分支 main；保全现有 modified/untracked，未包含凭据。归一化后仅 extension import 有文本冲突；该冲突保留 `HarnessHost` 并移除退休 gate import。
- 迁移用例先红 11 项，应用实现后同一筛选通过 11 项。绿色复跑覆盖了原日志，原始失败留在会话记录。统一 tsc、边界检查和 `git diff --check` 均通过。
- Core/CL-Bench Node 回归 95/95。ARC Node 首跑 302/304，两项编排发布遇到 worker timeout，单独复跑 extension 文件 155/155，超时根因未确定。
- Python 合跑 131 通过、3 跳过、14 失败。失败集中在冻结路径 `test_arc_agi_3_e2e.py`，详见 `runs/arc-core-migration-20261202/python-1.log`。

| 证据层级 | 状态 | Provider / environment | 产物及结论边界 |
| --- | --- | --- | --- |
| 功能正确 | 定向通过，广泛回归未全绿 | 本地 Node / Python | 迁移契约通过，ARC 首跑超时与冻结路径失败见上 |
| 全链路可达 | 脚本情境通过 | Pi 0.87.0 / mock ARC SDK / scripted provider | `smoke-1.log` 和 `l5-smoke/` 记录实际装配、后续投影及 bridge 动作 |
| 自主采用 | 未验证 | 未运行真实 provider | 无付费预算 |
| 净收益 | 未验证 | 无独立对照 | 不从测试数/门限放宽推断收益 |

## 交付决定

- 交付可审阅候选。`01-shared-host.patch` 保存宿主前置改动，`02-arc-l5-migration.patch` 迁入 ARC 增量。应用顺序见补丁目录 `README.md`，往返校验结果与 SHA256 见 `patch-verify.json`。
- 保留 ARC worker 超时和冻结路径失败记录。全量 pytest 结果单列在补丁目录，当前证据不足以宣布全局回归通过。
- 关联 [deferred §A](../deferred-research-todos.md#a-arc-adapter-职责边界主要待办)：此次具体迁移处理 ARC 开关/展示与公共机制边界，不勾选广义职责拆分或官方环境语义核实全部完成。
