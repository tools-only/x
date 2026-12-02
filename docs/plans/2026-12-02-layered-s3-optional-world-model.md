# Meta-harness 变更记录：可选 Agent 世界模型回放、早停与有界搜索

日期：2026-12-02（Asia/Shanghai）。状态：本地功能验收通过；真实 provider 自主采用及净收益未验证。基线：`89ad04099e984cc5b2873876638441d8a1327e1e`。

## 问题与命题

- 真实机会及材料：当前 `demo/arc_layered_prelude.py` 能加载 Agent 写的 `work/model.py` 中的 `predict(frame, action)` 并回测逐格误差，`submit_actions` 在批次后回显误差；没有 Agent 可调用的历史首次失配诊断、带隐藏状态的转换模型、批次失配即停或有界路径搜索。`demo/arc_layered_python.ts` 已从工作区加载模型源码并使用独立 CPython kernel；这些是代码可核对的能力缺口，不是经真实 Provider 证明的任务失败。旧离线模型实验见 `docs/deferred-research-todos.md` C：未达新颖留出步预测门槛，因此本能力不应宣称 Agent 自会创造准确模型。
- 窄命题：当 Agent 自行写出与当前关记录转移一致的状态模型并主动调用搜索时，服务能给出有限动作候选；当它主动执行多步 batch 且模型预言未知/失配时，真实回执会立即停批并给首个反例，使后续动作可据此修正模型。没有模型时不增加 Python 调用/动作门禁。
- 减少的负担：历史手动逐帧核查、重复编写 BFS、在已证伪规则下继续执行整批动作。新增维护成本仅在 Agent 写模型且主动调用服务时发生；守护每个行动后多一次 Agent 模型计算，需测量。
- 合理不使用：短路径能直接行动、历史尚无验证样本、状态空间爆炸、模型不可稳定预测时不用模型或显式 `use_model_guard=False`。推翻条件：服务不能隔离超时；无模型出现行为变化；模型与历史一致仍误阻正常行动；真实运行增加的维护/计算超过减少的动作或父子总成本。
- 范围：独立 S3 分支，仅 Python 模型服务和必要的 TS worker 桥接；不改 S0/S1/S2、不修改游戏源码、不写特定游戏知识、不自动执行搜索路径。

## 设计与成本

- 复用现有 `work/model.py` 扫描、`PythonKernel`、`submit_actions` 回执和 `Frame`。完整 `initial_state(frame)`, `step(state, action)`, `render(state)` 三元接口优先；兼容旧 `predict(frame, action)` 直接帧接口。缺失函数或异常返回明确诊断，不冒充已验证。
- `test_world_model()` 从当前关第一个帧（或最近 RESET 之后）重放转移，含状态和格子 `-1` 通配符，返回 checked/exact/first_mismatch；0 个样本不算通过。模型源码或依赖文件更新、历史变化即废弃旧通过状态。
- `WorldModelStop` 只有历史通过后生效；每步动作后按 render 对照真实状态，未知允许这步探测后停批；失配停批并在现有环境回执给差异样本。`use_model_guard=False` 是 Agent 的显式旁路，预算/权限/环境/版本保护仍有效。RESET、已 GAME_OVER 等环境语义不由世界模型决策。
- `plan_with_model(goal="win", max_nodes=20000, max_depth=64, timeout_s=10)` 对用户模型执行 BFS，最多 64 个候选动作/状态，节点、深度、时间和独立 kernel 生命周期共同限界；只返回计划。默认只枚举离散有效动作；参数化动作须由 Agent 在模型内提供 `candidate_actions(state)`。不内置由画面猜坐标的派生分析。
- 输出回路：模型由 Agent 写入工作区后现有装载通知显示；Agent 主动调用 `test_world_model` 获取首次反例并修订模型；`WorldModelStop` 经 `submit_actions` 回执无请求地给真实首个反例并在下一个观察轮被看到；搜索结果只在 Agent 主动调用后出现，随后由 Agent 选择动作。删除或改写模型会使模型证据失效并停用守护；无模型能力自然退出。误报成本与合理不用均进入后续真实日志核查。
- 仅增 Python API 与可选模型回执，无常驻系统提示、额外管理 Agent、强制 review 或外部 LLM 成本。搜索的独立进程增加启动时间和内存；实测计入工具墙钟，不假定免费算力。保持所有原有动作授权和批次停止条件。

## 运行前实验协议

- 本工作范围的目标是功能正确；本地 `LayeredPython`/真实 CPython kernel + 合成 bridge 可证明部分工具/动作接线，不能证明真实 ARC 全链、真实 provider 自主采用或收益。
- 比较器：固定 `89ad040` 的 `predict` 路径与独立 S3；集成后需要 S0+S1+S2 对照 S0+S1+S2+S3 的单因素对照。通过/失败/超时请求均按成本计入。
- 本地负例：无模型、坏接口、零历史、失配、未知、模型更新、依赖更新、无解、节点/深度/时间上限、卡住的 `step`、无有效候选、参数动作。默认不实际调用付费 provider。
- 真实实验仅在用户另行批准预算后制定固定 provider/model/推理设置、保留集、样本/初态/顺序、时间/动作/父子 token 上限和停止规则；没有这些值不启动。指标为通关/分数、动作和重复失败、父子 token/cache、首次有效行动延迟、工具墙钟与模型重写成本；不以工具使用频次作为收益。单样本不成立净收益。

## 实现与验证

- 已实现：`work/model.py` 可选状态接口、同关最近 RESET 后的历史重放与首次逐格反例、验证通过后的逐步批次守护和未知/失配停批、一次性只读 Python kernel 中的有界 BFS；保留 `predict` 既有路径。搜索只返回计划，不执行动作。新增 `plan_model`/`model_stop` RPC 连接宿主搜索及对外批次停止原因。
- `node --experimental-transform-types --test --test-concurrency=1 tests/arc_layered_python.test.ts`：110 passed，0 failed（真实 CPython kernel + 合成 bridge；含 RESET 后回放、未知、失配、超时及旧路径回归）。`python -m pytest tests/test_arc_layered_budgets.py tests/test_arc_layered_evolution.py tests/test_arc_layered_experiments.py tests/test_arc_layered_real_launcher.py`：38 passed。先前裸 `python -m pytest` 收集 1669 项后被手动中断（当时 1 passed），故不能声称全项目 Python suite 通过；一次错误文件名调用也未运行测试。Node 实验性类型转换警告及本机 PowerShell profile 禁止脚本的启动提示不影响断言，但输出并非无警告。
- 负例覆盖零历史不通过、模型编辑后旧验证失效、首次差异、未知只探测一步、节点限制、卡住的 `step` 超时后主 kernel 可用、搜索不增加环境动作计数、同关 RESET 前的失配不污染新回放。未逐项覆盖协议列出的坏接口、依赖更新、无解、深度/时间边界、无有效候选和参数动作；这些不视为已验证。

| 证据层级 | 状态 | Provider / environment | 产物及结论边界 |
| --- | --- | --- | --- |
| 功能正确 | 局部通过 | 本地 CPython kernel + 合成 bridge | `tests/arc_layered_python.test.ts` 110/110；相关 Python 文件 38/38；未覆盖的负例见上 |
| 全链路可达 | 局部接线通过，真实链未验证 | 本地 `LayeredPython`/CPython + 合成 bridge；实际 Pi/ARC runner 未运行 | RPC、动作回执和隔离超时可达；不能代替真实 ARC 全链 |
| 自主采用 | 未验证 | 真实 provider 尚未运行 | 无普通运行中 Agent 自写、调用与修订模型的日志 |
| 净收益 | 未验证 | 真实 provider 配对对照尚未运行 | 无任务结果、父子成本和墙钟的配对证据 |

## 交付决定

仅交付独立 S3 分支供集成及真实实验，不宣称性能提升或自主采用。`docs/deferred-research-todos.md` A 的 adapter/Agent runtime 分工、C 的模型可信度及 D 的跨压缩连续性仍开放；独立 S3 实现不勾选这些待办。真实 provider 对照须另获预算授权并预设阈值。
