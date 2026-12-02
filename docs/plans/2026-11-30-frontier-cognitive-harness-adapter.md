# Frontier-Eng × Cognitive Harness 适配记录

日期：2026-11-30（Asia/Shanghai）。状态：实验适配进行中；真实 Frontier 候选闭环和 L4 自主版本修订已有证据，真实 L5 自主采用与净收益未验证。各次实验及局限见文末增量记录。

## 问题与命题

`codex/qwen27b-cognitive-harness` 的在线自进化目前由 ARC 专用 extension 驱动。已检查 Frontier-Eng `bafa7d5`：任务接口提供 `initial_program_path()` 和 `evaluate_program(program_path)`；算法接口为 `Algorithm.run(task)`，由 `registry_algorithms.py` 注册并通过 Hydra `algorithm` 配置选择。直接注册 ARC extension 无法运行工程任务，也不能证明 L1–L5 harness 的在线修改对工程得分有益。

窄命题：在相同模型、任务、初始候选和总预算下，让任务 Agent 在线修订自身 L1–L5 harness，并在后续候选生成中实际使用修订，能提高预算内最佳有效分数或降低达到同等分数的总成本。主要关注 L4 策略与 L5 编排的增量作用。

## 接口与职责

- Frontier-Eng 持有任务、初始程序、冻结 evaluator、候选隔离、全局资源限制和最终评分。适配算法只通过 `Task.initial_program_path()` 与 `Task.evaluate_program(program_path)` 取得初始候选和提交候选；不得修改任务/评估器。
- `unified` 任务从 benchmark-local 元数据读取初始程序、公开材料和评估命令；adapter 必须限制任务 Agent 只读这些公开材料。评估结果含 `metrics`，可选 `artifacts`；以 `valid` 和 `combined_score` 为标准反馈字段，其余字段保留为任务事实，不改变评分。
- Agent 用当前工作模型分析任务、编写候选程序及判断 harness 修改。边界演化使用同一模型，不接入更强的外部模型。任务程序与 harness 定义分别存储和版本化。
- L1–L3 可创建或修订观察工具、状态投影、假说/验证组件；L4 可修订策略、Skill、子目标与实验方法；L5 可修订现有 `LoopSpec` 的阶段、方法绑定与有界配额。下一 pass 必须加载新版本并记录它是否改变了实际工作。
- 保留现有 `LayeredComponents` 的版本、引用及恢复语义，复用 `layered_loop.ts` 的解析和闸门逻辑。抽取 ARC extension 内的演化回合后，工程适配器提供候选、评分、失败、预算和进展事实；不得把 ARC 帧/关卡语义带入公共核心。

生命周期：初始候选评分 → 任务 pass 提出并评估候选 → 带候选 ID 的 evaluator 结果进入 `PassResult` → 边界 Agent 自主决定修改或不修改组件 → 后续 pass 装配并使用版本 → 新评分和成本反馈至下一边界 → 保留、修订、恢复或停止。评分只认冻结 evaluator 返回的有效候选。组件被写入或展示不能算成功使用。

## 实验协议（运行前固定）

- 主比较：固定 harness、OpenEvolve、ABMCTS、ShinkaEvolve、完整 Cognitive Harness；同任务、同底层模型、同初始程序、同 evaluator 版本。外部三方法的结果代表完整搜索系统表现，不能单独归因于 harness 进化。
- 因果消融：固定 L1–L5；仅 L1–L3；L1–L3 + L4；L1–L3 + L5；完整 L1–L5。冻结 harness 不冻结任务状态、反馈读取或候选程序修改。其余组件及任务权限尽量保持一致。
- 先一个低依赖任务验证语义闭环，再预先选定不同领域的探索任务。确认集与预算在看结果前固定。任务级运行独立重置 harness；留出任务检验冻结版本迁移。
- 共同硬预算至少包含 evaluator 调用、父子模型输入/输出 token、墙钟；失败、重试与演化调用计入。迭代数不单独作为等价预算。付费 provider 运行及其预算另行明确。
- 主任务指标：预算内最佳有效分数及随总成本变化的曲线；辅以有效候选率、时间、总 token 和失败率。自进化指标：修改、装配、实际使用、改变后续行动、反馈、修订/退役链条，含合理不修改。
- 推翻条件：同预算独立对照中，完整方法未优于固定 harness，或收益被 L1–L3/额外预算解释，或 L4/L5 修改未进入后续实际执行。

## 实现顺序与成本

1. 固定 Frontier-Eng 仓库提交和任务清单，读取算法注册、模型调用与评估输出协议。
2. 从 ARC extension 抽取可复用的 Agent 组件/演化操作；保证 ARC 原路径继续使用同一核心。
3. 增加 Frontier 算法入口与工程任务环境适配，完成初始候选和一次评分的无模型路径。
4. 接通任务 Agent、在线组件变更、下一 pass 生效及失败恢复；把所有调用纳入共同预算。
5. 冻结实验配置后执行接线检查及真实 provider 对照，分别报告功能、全链路、自主采用和净收益。

不增加新的常驻管理 Agent、运行时审批或任务特定策略提示。首次收益仍需 Agent 识别机会、改动、下一 pass 实用与评分反馈；简单任务可合理不修改 harness。ARC 的源代码和任务专用规则不进入工程任务上下文。

## 当前证据

当前代码入口为 `integrations/frontier_engineering/__main__.py`，在当前进程注册 `cognitive_harness`，无需修改 Frontier 源码；`algorithm.py` 负责候选与 evaluator；`runtime.ts` 复用本仓库的 `LayeredComponents` 和 `LoopSpec`。官方 Frontier 仓库固定在本次检查的 `bafa7d5`。从 Frontier 根目录运行时需把两个仓库加入 `PYTHONPATH`，例如：

```bash
cd /path/to/Frontier-Engineering
PYTHONPATH=/path/to/layered-harness:/path/to/Frontier-Engineering \
  /path/to/driver/bin/python -m integrations.frontier_engineering \
  task=unified task.benchmark=Cryptographic/SHA-256 \
  algorithm=openevolve algorithm.name=cognitive_harness algorithm.iterations=0 \
  paths.repo_root=/path/to/Frontier-Engineering \
  run.output_dir=/tmp/fe-cognitive-sha-zero
```

`iterations=0` 只评分初始候选，不调用模型。正数迭代要求与 Frontier 相同的 `OPENAI_API_BASE`、`OPENAI_API_KEY`、`OPENAI_MODEL`；每次候选评估之后，Agent 自主决定最多一次组件修订，后续候选读取最新组件。`max_model_calls` 是算法配置的硬上限，默认 `2 * iterations`。组件被展示只记 `components_shown`，不据此宣称语义使用。

当前初版的 L1–L3 组件正文仅作为模型上下文；Agent-authored Python 工具尚未在工程任务中自动发布和调用。L5 的 `goal`、`mode`、`method` 进入下一候选的决策输入；`max_actions_per_pass` 与 `no_progress_after` 决定后续演化边界。L4/L5 真正改变行动和得分的证据仍需真实 provider 轨迹核对。

| 层级 | 状态 | Provider / environment | 产物及边界 |
| --- | --- | --- | --- |
| 功能正确 | 通过（已测边界） | Windows Python / Node 22；Linux Python / Node 22，脚本 provider | 两个 `unittest` 测试通过；测试检查评分反馈、组件修订、后续输入以及 L5 对演化边界的影响；不覆盖 L1–L3 可执行工具语义。 |
| 全链路可达 | 通过（初版候选循环） | WSL Debian 12 / Frontier `bafa7d5` / SHA-256 真实 evaluator；零迭代无 provider，三迭代脚本 provider | `/tmp/fe-cognitive-sha-zero/result.json`、`history.jsonl`：零迭代有效基线 `29.807952802227906`；真实 Frontier CLI 的三迭代回归测试见 `tests/test_frontier_cognitive_adapter.py`，四次有效评分，新 L5 版本进入后续模型输入，演化边界依次落在迭代 0、2。脚本 provider 不证明 Agent 自主决定。 |
| 自主采用 | 未验证 | 无可用已授权真实 provider 凭据与付费预算 | 脚本 provider 明确指定变更，不可作为自主采用；仅 `components_shown`，没有行动改变的证据。 |
| 净收益 | 未验证 | 无独立对照 | 无任务收益声明 |

另以 Frontier 原生 `frontier_eval.run_eval` 在同一 SHA-256 baseline 上得到有效分数 `23.99156575798536`（`/tmp/fe-sha-metrics.json`）。两次吞吐分数不同，说明单次计时不可当作收益；应以独立重复与统一预算比较。Windows 下 WirelessChannelSimulation 的直接 evaluator 尝试返回无效，故选择 Linux SHA-256 作为接线样本。运行时必须指定 `paths.repo_root` 或从 Frontier 仓库根目录调用，否则 benchmark 元数据无法定位。WSL 的 `uv` 已安装最小 Hydra 驱动环境；Windows Git Bash 有 `uv` 不等同于具备 Linux 依赖与隔离环境。

已验收范围是 Frontier 工程任务候选评分和在线 L5 修订后展示的接线；不是最初设计的完整 cognitive harness 迁移。L1–L3 Agent-authored tool 发布/调用、L4/L5 行动归因、总 token/墙钟公平预算及失败恢复仍待实现或验证。真实 provider 实验前需选定模型、调用/费用上限及对照协议；不能从本次测试推出搜索质量或自进化净收益。

关联 `docs/deferred-research-todos.md` A（环境边界）、B/C（父子工作和总成本）、D（上下文连续性）；这些问题仍开放，不因适配接口存在而视为解决。

## 2026-11-30 GPT-5.4 真实 provider 尝试与阻断

用户指定 `D:\autoresearch_pi_project\.env` 的 `OPENAI_API_BASE`/`OPENAI_API_KEY`、模型 `gpt-5.4`，并要求启用 reasoning projection、action-cycle settlement、Prime P1–P4。仅将密钥作为进程环境传递，未复制到仓库或运行日志。WSL Frontier `bafa7d5`、`Cryptographic/SHA-256`、两次独立初始目录 `/tmp/fe-cognitive-gpt54-20261130-1` 和 `-2`，每次上限 `iterations=2`、`max_model_calls=4`、`max_tokens=8192`。两次基线 evaluator 均有效，分别为 `31.989145075198515` 与 `30.198914233845574`，可见吞吐计时波动；其后首个 evolve 请求都被上游网关拒绝：HTTP 503 `model_not_found`，报错为 `No available channel for model gpt-5.4 under group vip (distributor)`。没有成功的模型响应、提案、组件修订或 task 改进，故不能称为真实模型验收。

配置审计另发现该工程适配器当前**没有**上述三类开关的有效接线：`reasoningProjection` 在 ARC extension 内只对 az/Qwen 的 `openai-completions` 分支生效；Prime P1–P4 的运行路径也在 ARC extension 中，未接到 `integrations/frontier_engineering`；Frontier 候选程序评估并不等同于 Pi action-cycle settlement。不能把设置 ARC 环境变量误报为已启用。下一步须先让工程适配器实现并测试这些机制的相应语义，然后在确有 `gpt-5.4` 可用通道的配置及明确运行上限下重新开始新运行，不复用两次失败目录。

## 2026-11-30 工程运行时增量接线

本节覆盖前述配置审计后的实现，不追溯改变两次失败运行的解释。工程适配器现在显式传递 `prime_p1`–`prime_p4`（默认开启，可通过 `+algorithm.prime_p1=false` 等消融）；P1 是 Agent 修订的单参数 Python 工具，在 Linux `bubblewrap` 无网络、只读系统目录及临时工作目录内调用并记录回执；P2 提供 memory/skill 版本、按需读取，绑定的 skill 方法进入下一提案上下文；P3 将 Frontier 的一次候选评估转换为工程 `PassResult`，只结算一次、驱动 `LoopSpec` graph 和演化边界；P4 的 prompt 进入后续系统上下文，同模型 `consult` 消耗共享模型调用预算。各层的具体工程语义并非 ARC 环境的同一执行体，不能用“Prime 完整等价移植”描述。`read_component` 计读，成功 `run_tool`/`consult` 才计调用；展示单列，不推断任务因果贡献。

reasoning projection 复用 `SettledReasoningProjection`，将网关返回的 `reasoning_content` 作为无签名 thinking，对候选提交和工具调用配对回执；只有已结算的真实候选评分作为 executed 锚点，检索及失败/无动作不会触发投影。保护最近两次完整交换，并达到原模块 12000 字符阈值才删旧 reasoning；canonical 记录仍留在 `runtime-state.json`。实际是否收到 `gpt-5.4` 的 `reasoning_content`、该网关是否接受历史 reasoning 字段，尚未验证；不可把开关开启解释成投影已发生。当前 stdout 的 `projected_reasoning_chars` 只统计实际进入后续消息的被省略字符。

| 层级 | 状态 | 证据与限制 |
| --- | --- | --- |
| 功能正确 | 部分通过 | Windows 定向单测检查 P2 读取、P4 consult 与预算、P3 无进展及投影负例/正例；Linux 定向单测另执行 P1 `bubblewrap` 工具。原 reasoning 模块的四项 Node 测试通过。工具仅适用当前 Linux/bwrap 环境，尚未实现 `@tool` 自动发布与 live Python session；L2 memory `verify` 未接。 |
| 全链路可达 | 脚本 provider 通过 | WSL Debian 12 / Frontier `bafa7d5` / SHA-256 evaluator 的三迭代脚本运行：四个有效评分，L5 变更被下一轮读取，演化边界在 0、2；另有隔离 P1 工具运行测试。这些是脚本接线证据，不是模型自主选择。 |
| 自主采用 | 阻断，未验证 | 指定 `.env` 网关在两次真实 runner 失败后，又以单次有界 `gpt-5.4` 可用性探针返回 HTTP 503 `model_not_found` / no available channel；停止重试，未改用其他模型冒称。没有任何真实模型的自进化轨迹。 |
| 净收益 | 未验证 | 没有同模型、同任务与总预算的独立对照；不可从单次 SHA-256 吞吐评分得出收益。 |

当前预算硬约束为候选 evaluator 次数（`iterations + 1`）和模型调用次数（`max_model_calls`）；token 与墙钟只有记录/单次 subprocess 超时，没有全局硬上限。失败的模型调用会终止本次运行，不会生成 `result.json`；此时 history 和 stderr 是诊断产物，不是完整比较样本。后续真实实验需先恢复指定模型通道，再固定 token/墙钟/费用上限与对照，避免将这个实现阶段当成净收益结论。待办 A 关乎 environment/Agent runtime 边界，B/C 的 child 通信与成本、D 的跨投影认知连续性仍开放。

## 2026-11-30 后续修订与复验

P2 的 skill 不再仅作为模型输入中的方法文本：任务 Agent 可在候选轮显式 `run_skill`，用同一模型、技能正文与当前候选取得建议回执，再自行决定候选；该调用与 L4 `consult` 共享 `max_model_calls` 预算。成功回执才记录 skill invocation，文本展示或方法绑定仍不算实际调用。工程 skill 是一次隔离的模型建议调用，不等价于 ARC 中包含环境动作权限的完整技能执行。P3 的无效候选评分保留为 pass 失败事实，但它的配对回执标记 `isError` 且 `acted.executed=0`，不会作为 reasoning projection 的有效执行锚点；有效候选仍可在保护最近两次完整交换及达到阈值后触发投影。

P3 结算现在在每次 evaluator 评分后进入 `settle` 或 `evolve`：若 L5 的 `max_actions_per_pass` 尚未到达演化边界，则 `settle` 零模型调用地更新 graph、进展计数和候选回执；到边界时 `evolve` 在同一结算上允许 Agent 修订组件。这避免把非演化轮的候选评分遗漏于投影与行动循环，也保留 L5 边界对模型成本的控制。

WSL Debian 12 / Frontier `bafa7d5` / Linux Node 22 上重跑五项适配单测，包含真实 SHA-256 evaluator 加脚本 provider 三迭代、P1 隔离工具、P2 skill 实际调用、P3 失败锚点及 P4 同模型 consult，均通过；原 reasoning 模块四项 Node 测试、TS syntax check 与 Python 编译也通过。新负例验证失败候选不卸载旧 reasoning，而实际 `gpt-5.4` 是否返回 reasoning、是否接受历史字段和连续性效果仍未验证。`runtime-state.json` 仅保留最近的 transcript/settled 窗口，不能声称整个推理历史持久归档。

四层结论保持区分：**功能**在上述有限工程语义上通过；**全链路**为真实 Frontier evaluator 加脚本 provider 可达；**真实 provider 自主采用**仍因指定网关的 `gpt-5.4` HTTP 503 通道错误阻断；**净收益**没有同预算对照，未验证。不得把这些接线测试称为 Prime P1–P4 与 ARC 完全等价，也不能宣称完整 L1–L5 自进化验收。L1 `@tool` 自动发布/live Python、L2 `verify`、全局 token/墙钟硬预算与失败请求成本入账仍未实现；恢复可用通道后应先做有界真实 provider 预检，再冻结多任务对照协议。

## 2026-11-30 GLM-5.3-Flash 真实运行诊断

用户改用 `glm-5.3-flash`，沿用指定 `.env` 网关。WSL Frontier `bafa7d5` / `Cryptographic/SHA-256` 的四个独立输出目录为 `/tmp/fe-cognitive-glm53flash-20261130-{1,2,3,4}`；首轮各自的基线 evaluator 有效，分数依次为 28.8445、30.0597、28.8948、31.2323（吞吐计时波动，不能横向视作改进）。所有实验均设置 `reasoning_projection=true`、Prime P1–P4 开启；候选预算分别为最多 2、1、1、1 次，模型调用上限 4、2、2、2。未达到任何模型驱动的候选评分。

第 1 次演化请求返回 HTTP 成功但模型 content 为空，原错误无法显示 finish reason；单次短提示网关探针证明该模型可返回 content 与 `reasoning_content`。第 2 次在 180 秒子进程上限内没有返回；于是接入 Frontier `llm.timeout` 至 Node fetch，并传入配置温度。第 3 次以 8192 输出上限和 90 秒请求上限超时。第 4 次以 2048 输出上限在超时前返回 `finish_reason=length`、reasoning 长度 8462 字符而 content 为空。短输出预算可被模型推理耗尽；长输出预算在该完整任务上下文下超过请求时限。诊断后停止重复运行，未将短探针成功误报为任务 Agent 成功，也未使用其他模型。

本组真实 provider 证据仅证明网关可调用且在实际工程演化请求处出现推理预算/延迟瓶颈。`runtime-state.json` 未形成模型答复及组件变更；`history.jsonl` 仅有初始评分，均无 `result.json`，故自主采用与净收益仍未验证。下一次应先明确该模型在此请求上的可用输出/延迟窗口及总 token/墙钟/费用硬预算，并在有界小样本中检验一次有效演化再做对照。失败请求没有可用 usage，不能当作零成本。

## 2026-12-01 最新分支适配增量

实施分支 `codex/frontier-cognitive-core` 从 `codex/qwen27b-cognitive-harness` 的 `f4fd082` 建立。此前适配文件取自旧适配工作树，已在此分支调整并复验；旧工作树的未跟踪文件保留原状。目标是让 Frontier 使用同一组件版本库、Loop 判据和推理投影，同时使 ARC 的 pass 判据实际调用通用 Core。窄命题是：共享证据/结算边界可减少两个 runtime 重写相同结算规则的负担，同时不改变 ARC 现有 pass 结果；Frontier 评分进入后续模型上下文和在线组件修订。反例是 ARC pass 回归失败、真实 Frontier evaluator 无法评分、或修订后的编排不影响后续候选。

`demo/layered_cognitive_core.ts` 提供无领域词的 `EvidenceRecord`、pass 结算、近因视图和推理投影入口；ARC 的 `arc_layered_extension.ts` 使用其 `settleLoopPass`，保留原有组件管理、演化、冷却和候选路径；Frontier 的 `env_adapter.ts` 映射 evaluator 反馈，`runtime.ts` 消费同一 Core。Frontier 的 `algorithm.py` 仍只通过公开 `Task.initial_program_path()` 和冻结的 `Task.evaluate_program()` 执行任务；组件变更由同模型演化回合提出，下一次候选读最新版本。模型失败会计入至少一次调用、保留失败行和恢复提示；失败调用缺少服务端 usage，实际 token 成本未知。`max_wall_seconds` 仅在 evaluator/模型调用之间检查，不能中断执行中的 evaluator；调用级 timeout 仍独立生效。模型调用和 evaluator 次数上限可执行，严格全局 token 上限尚未实现。

设计中的自动 `digest`/`checker` 绑定、语义试用期的真实证明、强制工具面、自动 `reframer`、跨压缩 continuity snapshot 以及 CL-bench/ScienceWorld 同核迁移**尚未实现**。它们改变 Agent 自主判断与成本结构，不能用新增空接口或脚本输出冒充闭环。此次仍使用已有 ARC 组件语义；Frontier 工具须由 Agent 定义并主动调用，isolated Python 工具没有自动读取 evaluator 产物。L4/L5 能在工程演化回合变更并进入后续候选上下文，是否改善候选仍无真实 provider 证据。

运行前验证协议：使用 Frontier `bafa7d5` 的 `Cryptographic/SHA-256`，先 `iterations=0` 无模型，后脚本 provider 三迭代（包括一次 L5 变更）；ARC 用既有 137 项 extension/reasoning 测试守住 pass 行为。负例含无效候选不锚定 reasoning projection、组件版本不可用、模型空答复/超时、预算耗尽。真实模型消融须另行预先固定任务集合、同模型/推理设置、evaluator 和完整 L1–L5 对照配置、调用/时间/费用与顺序；脚本轨迹只证明 wiring。实验净收益的主指标为有效最佳分数随 evaluator 次数、父子总 token 和墙钟变化，重点核对 L4/L5 修改是否实际改变行动；跨任务的 OpenEvolve、ABMCTS、ShinkaEvolve 比较尚未启动。

| 证据层级 | 状态 | Provider / environment | 产物及边界 |
| --- | --- | --- | --- |
| 功能正确 | 通过（已测切片） | Windows Node 25 / Python、WSL ExoCLI Python/Node | `tests/layered_cognitive_core.test.ts` 2 项通过；`tests/arc_layered_extension.test.ts` 与 reasoning 合计 137 项通过；WSL 定向适配 5 项通过。 |
| 全链路可达 | 通过（脚本 provider） | Frontier `bafa7d5` / SHA-256 真 evaluator，WSL ExoCLI | `tests/test_frontier_cognitive_adapter.py` 三迭代四次有效评分，L5 修订在下一候选读取。临时测试目录自动清理；没有永久运行报告。 |
| 自主采用 | 未验证 | 旧 GLM-5.3-Flash 的四次失败预检属于旧代码 | 本分支没有新增真实 provider 运行；不能继承旧实验的成功声明。 |
| 净收益 | 未验证 | 无同预算独立对照 | SHA-256 单次吞吐波动明显，不作提升声明。 |

关联 `docs/deferred-research-todos.md` A：环境 adapter 只映射公开评分事实，Agent runtime 管组件与结算；B/C 的 child 通信和父子总成本未完成；D 的压缩连续性仍需检查下一次真实 provider 输入与决策。这些待办保持开放。交付决定：保留为实验适配，不宣称 M0/M1 全项验收；下一可证伪检查是有费用上限的真实模型短预检，先确认演化返回结构化更改，再启动同预算消融。

## 2026-12-01 真实任务短运行

用户请求真实任务运行，使用指定 `D:\autoresearch_pi_project\.env` 的网关与此前指定的 `glm-5.3-flash`。WSL ExoCLI / Frontier `bafa7d5` / `Cryptographic/SHA-256`，输出 `/tmp/fe-cognitive-core-glm53-20261201-r1/`；固定 `iterations=1`、`max_model_calls=2`、`max_wall_seconds=240`、`llm.max_tokens=4096`、`llm.timeout=90`，reasoning projection 与 Prime P1–P4 均开启。密钥只通过环境变量传入，不写入仓库。

真实 evaluator 对初始候选返回 `valid=1`、`combined_score=15.006417988871135`（一次吞吐测量，不与旧目录分数作收益比较）。演化模型请求返回空正文，runtime 拒绝作为结构化变更；恢复后候选模型请求在 90 秒超时。`result.json` 记录 `model_calls=2`、`failed_model_calls=2`、`elapsed_seconds=193.97`、`usage={}`；`history.jsonl` 保留初始评分及两条失败。没有生成或评估模型候选，`runtime-state.json` 的恢复字段不代表自主采用。由于失败请求缺少 usage，实际模型 token/计费未知，不可按零计算。

四层结论：功能和真实 evaluator 接线仍成立；真实 provider 已触达工程演化与候选入口，但**自主修改 L4/L5 失败**，净收益未验证。此次不追加同模型付费重试；下一实验应先用独立且有界的结构化响应预检确认该通道在工程上下文长度、输出/推理配置与超时下能给出正文，再预设对照预算。`max_wall_seconds` 当前只在调用间检查，运行中单次请求仍由 `llm.timeout` 控制。

## 2026-12-01 真实模型阻断修复

本次针对上节的失败转移，不提高请求超时或盲目重试。候选回合优先接受短的 `edits` 精确替换协议，仍兼容完整 `code` 输出；每个 `find` 必须非空且在当前代码恰好出现一次，顺序应用后才写候选，歧义或缺失不进入 evaluator。它减少必须一次输出完整程序的负担，但并不保证 `glm-5.3-flash` 在当前长上下文及推理设置下返回正文。空正文错误保留 `finish_reason`、reasoning 字符数、输入字符数及耗时；请求失败保留操作、耗时和输入字符数，历史不再截断诊断尾部。失败请求的 usage 仍未知，`model_calls` 对失败多回合仅保守计数，不能据此宣称精确成本。

四层证据：功能正确为通过（短编辑、缺失/歧义负例、空正文诊断和现有适配测试）；全链路可达为通过（WSL Frontier SHA-256 真实 evaluator 加脚本 provider，六项适配测试）；真实 provider 自主采用和净收益均未验证。本次未新增付费模型运行，旧真实失败不因代码修复而变成成功。下一步须在明确费用/调用上限下做一次新运行，确认 evolve 产生可解析正文、propose 形成并评分真实候选；若仍在 evolve 空正文或超时，应先处理该网关的推理/输入预算，而不是据脚本测试推断可跑通。

## 2026-12-01 目标续跑记录

在同一 WSL Frontier SHA-256 任务、`glm-5.3-flash` 与指定 `.env` 网关中，`r2` 使用两次模型调用、每次 120 秒、8192 输出 token。真实模型在 evolve 自主新增 L2 memory（`sha256_iter0_diagnosis`，含 4204 reasoning token），证明这一层的模型驱动改动可达；后续 propose 输入膨胀到 53409 字符并超时。诊断发现 `runtime-state.json` 的 `settlement.evidence.scopeId` 完整重复任务说明，最近 transcript 又携带前一次 evolve 的完整用户上下文，连同 `history.jsonl` 重复发送。去掉结算的重复 evidence 和历史用户消息后，`r3` 的 evolve/propose 输入分别降到 8067/13837 字符，但两次均在 120 秒超时。短输入并不能消除该网关的尾部延迟或推理输出耗尽问题。

`r4` 将单次超时提升到 300 秒、最多两次调用（总墙钟上限 650 秒）；evolve 返回了结构化变更，但组件名不符合版本库约束，故未装配；propose 在约 165 秒返回 `finish_reason=length`，29154 字符 reasoning、空正文。已将组件命名约束直接告知演化 Agent，未自动改名代替 Agent 的语义决定。另一任务 `ReactionOptimisation/dtlz2_pareto` 的基线 evaluator 无效且两次模型请求超时，不能用作任务成功证据。

目前真实 provider 的 L2 自主创建已有一次证据，L4/L5 自主修改及后续有效候选仍缺。功能与脚本接线保持通过；真实任务提升和净收益未验证。继续实验须限制请求次数和费用，并验证一个同时包含合法演化与有效候选评分的轨迹；GLM 网关的高延迟与大量 reasoning 消耗是当前实测阻断。

复核运行参数还发现 Python `_runtime` 原来固定 180 秒 subprocess 上限，即使 `llm.timeout=300`，也可能先于 Node 请求上限终止，令失败计量不清。现按单次模型请求超时加 15 秒启动/序列化余量设置子进程上限；定向测试先红后绿，Windows 七项（Linux 限定两项跳过），此前 WSL 六项通过。此项只修正超时语义，不增加调用次数，也不能证明 GLM 会在 300 秒内输出有效候选。

## 2026-12-01 真实模型闭环达到的边界

`r5` 对相同 SHA-256 任务设置 `reasoning_effort=low`，两次模型调用在 108.5 秒内返回正文，但网关输出中混入说明/伪 JSON；原始日志只保留解析异常，未保存原文，无法将模型意图推断成合法变更。随后将模型契约写成明确的 JSON 对象示例，并可选传递 `response_format={type:json_object}`。`r6` 启用低推理配置时网关两次返回 HTTP 502，属于外部通道错误。没有从这些失败中虚构候选。

`r7` 仍使用 `D:\autoresearch_pi_project\.env` 的 `glm-5.3-flash`，Frontier `bafa7d5`、SHA-256、`iterations=1`、`max_model_calls=2`、单次 timeout 120 秒、输出 4096 token、`reasoning_effort=low`、JSON response、Prime P1–P4 和 reasoning projection 开启。产物 `/tmp/fe-cognitive-core-glm53-20261201-r7/{history.jsonl,result.json,harness/components/memory/sha256_opt_guidance/v1.json,candidates/}`。真实模型在 evaluator 基线评分后自主新增 L2 memory v1，下一次候选请求展示它；模型提交的不同 C++ 候选由 Frontier 真 evaluator 判为有效，得分 26.4885，基线 29.9628。两次模型调用均成功，报告 9754 total token（其中 evolve 2295、propose 7459），墙钟 45.5 秒。该次候选退步，best 仍为初始程序；展示 memory 不等于确认它实际改变了候选决策。配置启用的 P1/P3/P4 分别有能力接线/评估结算/prompt 注入条件，但本次未见工具、subagent、L4/L5 自主创建或调用；reasoning projection 开启而实际卸载 0 字符。

四层结论：功能正确为通过（定向测试）；Frontier 真 evaluator 和真模型的完整候选循环可达；L2 自主创建有一次观测，L4/L5 编排进化及语义采用仍未验证；净收益未验证，且该候选分数低于本次基线。下一检查应针对 L4/L5 的真实自主版本变更与后续行动影响，在预定义调用、token 和墙钟预算内做同模型对照。不能把一次有效评分解释成自进化提升任务。

## 2026-12-01 L4 策略闭环与边界

真实 `r7` 只写 L2，定位到 Frontier 演化系统提示的唯一具体 JSON 示例也指定 L2 memory，虽然文字允许 L4/L5。改为显式给出 L4 策略与 L5 LoopSpec 的用途，保留 Agent 根据评分选择其他层或不修改。适配测试新增脚本 L4 策略展示及 L5 改动影响下一候选的证据；在 Frontier `bafa7d5` 的真实 SHA-256 evaluator 上 WSL 八项测试通过。`max_wall_seconds` 现在也限制单次模型请求的剩余墙钟；进行中的 evaluator 仍不能由此中断。

真实 GLM-5.3-Flash 探索样本 `/tmp/fe-cognitive-core-glm53-20261201-l45/`（`iterations=3`、最多六次模型调用、600 秒）在初始有效评分 32.9064 后，自主创建 `memory/sha256_optimize_strategy` L4；下一候选展示它但被 evaluator 判无效，第三次模型请求网络 `TypeError` 失败，最终只有两次评分。失败请求用量未知，不作为零成本。该轨迹还揭示：L4 修订返回默认 LoopSpec 时，Python runner 错误地把其默认 `max_actions_per_pass=12` 当作 L5 修订应用，导致下一次评估后不再触发演化；现仅在实际应用 `orchestration` 变更时更新 pass cadence，WSL 八项回归通过。

修复墙钟限制后的独立探索样本 `/tmp/fe-cognitive-core-glm53-20261201-l45b/`（同任务、`iterations=3`、最多六次模型调用、360 秒、单次 100 秒，低推理、JSON response、Prime P1–P4 与投影开启）产生真实 L4 `memory/sha256_opt_strategy@v1`。三个后续候选均展示该策略，且由 Frontier evaluator 判有效；评分依次为基线 28.8888、48.8773、57.5001、59.3946，四次模型调用、报告 36,330 total tokens、136.2 秒。组件展示及改动同向并不能单独证明模型按策略执行，更不能把速度差全归因于 L4：随机种子、候选代码、基线吞吐波动及没有同预算消融都是混杂。该样本没有 L5 自主修订，也没有发生 reasoning 卸载。

四层状态：**功能正确**为已测切片通过（Windows 六项可运行测试，Linux 八项含真 evaluator）；**全链路可达**为通过（真实 Frontier evaluator + 真实 provider 的 L4 发布、展示、有效候选及评分）；**自主采用**为 L4 创建和后续展示有一次正例，真实语义使用/重复性不确定，L5 仍只通过脚本测试；**净收益**未验证。下一步冻结同预算、同任务的无进化与 L1–L3 消融对照，另设能触发循环失效的任务验证 L5 自主修订及下一步实际生效。`docs/deferred-research-todos.md` A 的 adapter/runtime 边界仍开放，B/C 的 child 成本与通信以及 D 的投影后认知连续性也未由此次样本解决。

## 2026-12-01 L4 反馈修订复验

新增完整 runner 回归：L4 memory 发布后维持每次评分后的演化机会，随后 L5 LoopSpec 修改 `max_actions_per_pass=2` 才改变节奏；脚本 provider 检查两次变更分别在评分 0、1 后应用，后续候选读到两个组件。WSL Frontier 环境九项定向测试通过。此前有 L4 发布后的演化跳过，此检查覆盖了实际失败转移。

新的独立真实 GLM 样本 `/tmp/fe-cognitive-core-glm53-20261201-l45c/` 预定 SHA-256、`iterations=3`、`max_model_calls=6`、`max_wall_seconds=360`、单请求 100 秒、4096 输出 token、低推理 JSON、P1–P4/投影开启。初始 21.2717；第一次候选无效（0 分），模型在下一次评分后自主将 L4 策略 `sha256_small_input_strategy` 修订到 v2；第二次候选有效 28.9176，策略又修订到 v3；末次候选有效 26.6437，best 保留 28.9176。六次请求全成功，报告 43,340 total tokens、124.3 秒。v2 正文记载验证 2/10 的失败，v3 记载有效候选与小输入吞吐瓶颈，故显示了基于反馈的策略版本更新；后续候选展示该组件，但语义遵循和因果收益仍需评估。L5 未被真实模型选中，不能用脚本路径代替。与上一样本分数差异受独立任务吞吐波动影响，不能相互比较为收益。

复核 L5 `mode` 实际生效发现 `compileLoopGraph(spec, previous)` 在旧 phase 仍属于新 phases 时优先保留旧 phase，故 Agent 即使显式把 LoopSpec 改为 `mode=REFRAME`，也可能仍沿旧相位。现在仅在发生 orchestration 变更且新 spec 显式包含 mode 时重建 graph；定向回归检查下一候选看到 `Current phase: REFRAME`。这是脚本接线修复，尚无真实 provider 自主 L5 样本。

## 2026-12-01 本轮复核及真实任务

复跑 WSL ExoCLI / Frontier `bafa7d5` 定向九项测试，全部通过；其中真实 SHA-256 evaluator 与脚本 provider 检查 L5 节奏，另在 runner 的 L4→L5 连续变更测试中断言 `mode=REFRAME` 出现在下一次候选模型输入。首次误用 `unittest discover` 而未设置 `PYTHONPATH` 导致三个导入失败、真实 runner 测试跳过；设置仓库与 Frontier 路径和 `FRONTIER_ENGINEERING_ROOT` 后完整重跑通过，此为测试环境配置，不是产品缺陷。

预定一次有界真实探索：同一 `.env` 网关的 `glm-5.3-flash`、SHA-256、三次候选、最多六次模型请求、360 秒墙钟、单次 100 秒、4096 输出 token、低推理 JSON、P1–P4 与 reasoning projection 开启。`/tmp/fe-cognitive-core-glm53-20261201-l5d/` 的 runner 正常退出；基线有效 25.7380，候选 1 有效 28.3524，候选 2 有效 68.2856，候选 3 无效（0），best 保留 68.2856。模型在评分 0、1、2 后自主发布并连续修订 L4 `memory/sha256_opt_strategy` v1→v2→v3，后续候选展示策略；无 L5 自主修订、无组件显式调用，投影移除 0 字符。六次模型请求均有 usage；失败模型调用 0。分数与同一运行基线的差异不构成策略语义使用或净收益证明，计时评分和候选程序本身均是混杂。

分层状态：功能正确与真实 evaluator/真实 provider 候选评分链路通过；L4 自主版本修订及下一候选展示有正例，L5 自主采用和行动归因未验证；同预算独立消融、总成本与净收益未验证。下一可证伪实验应预先固定能产生编排失效反馈的任务与 budget，并记录 L5 是否由 Agent 自主选择、是否改变实际 phase/cadence 和下次行动；若合理不选则保留负例。A 的 adapter 边界、B/C 的 child 总成本和 D 的跨投影连续性仍开放。

## 2026-12-01 消融臂与 L5 探索

新增 `algorithm.evolution_arm`：`fixed`、`l1_l3`、`l1_l4`、`l1_l5`、`full`，默认 `full`。禁用层在 runtime 发布前拒绝；`fixed` 仍进行确定性任务反馈结算，不发演化模型请求。演化提示按臂提供允许的 JSON 示例与选择说明，避免 L5-only 臂受到 L4 正例诱导；Agent 仍可返回 `changes:[]`。WSL Frontier `bafa7d5` 环境十一项适配测试通过（含真实 SHA-256 evaluator + 脚本 provider），共享 Core 两项 Node 测试通过。脚本 L5 变更可影响后续 phase 与 cadence，不代表真实模型自主选择。

一次有界探索 `/tmp/fe-cognitive-core-glm53-20261201-l5arm/` 使用用户指定 `.env` 网关的 `glm-5.3-flash`、SHA-256、`l1_l5`、三个候选上限、六次请求上限、360 秒墙钟、单请求 100 秒、4096 输出 token、低推理 JSON、P1–P4 与投影开启。基线有效 28.4926；第一次演化自主返回空变更，第一次候选有效 31.3988，第二次演化自主发布 L2 `sha256_small_input_strategy@v1`；下一候选请求在约 10.6 秒后以 `TypeError` 失败，未获后续评分。共计四次请求（一失败），已报告 14573 token，失败请求用量未知，墙钟约 110 秒。此次没有 L5 自主变更；L2 在末次失败请求前已装配，但无可归因的后续有效行动。它是探索样本，不与其他独立运行的吞吐分数拼成净收益比较。运行时的 `TypeError` 只定位到网络 fetch 边界，未获底层原因；不可断言是任务代码或服务端故障。

四层状态：功能正确为定向测试通过；真实 Frontier evaluator 与真实模型评分链路通过；L4 自主发布/修订已有先前真实正例，L5 在本次允许的臂中未被选择，语义使用与重复性仍不确定；净收益未验证。当前尚未完成固定预算、独立重复的消融矩阵，也未证明真实 L5 自主进化；不要将接线或单次分数上升称为完整验收。下一次确认性实验应先固定任务、运行顺序、预算与成本口径，再运行 `fixed`/`l1_l3`/`l1_l5`/`full`，保留失败请求及合理不修订样本。A 的通用 Core/adapter 边界，B/C 的 child 总成本，D 的投影后认知连续性仍开放。

## 2026-12-01 失败请求预算结算

复核 `l5arm` 失败路径发现 Python runner 原来对任何异常仅计一次模型调用，而 Node 同一回合可进行多次工具/child 模型调用；已经收到 usage 的响应若随后解析或发布失败也会丢失。因此 Node 在每次请求前及收到响应 usage 后写入该回合 `runtime-attempt.json`，Python 对成功或失败回合统一按此记录计调用与已返回 usage；纯 `settle` 不计调用。一次空正文后的两回合失败负例验证两次调用和 9+11 tokens 均入账。WSL 适配测试十二项通过。网关未返回 usage 的失败请求仍标注未知，不能当作零成本；进程强制终止恰好发生在计数文件写入前的极窄窗口也不能提供精确服务端计费证明。

随后补上 subprocess 超时边界：进入非 `settle` 回合前清除上次 attempt，超时转换为可恢复的 `RuntimeError`，避免误把上一回合 usage 计入本次；相关负例及 Frontier 适配十三项测试通过。真实模型路径没有在这项修复后重新运行，故不能推断网关 `TypeError` 已消失。

ARC 兼容性复核：`arc_layered_extension`、`arc_layered_reasoning`、`layered_loop`、共享 Core 四组 Node 测试共 153 项通过。该检查仅覆盖这些模块的定向回归，不代替 ARC 真实 provider 行为或 Frontier L5 自主采用证据。

## 2026-12-01 下一次有界 L5 预检协议（运行前）

沿用用户此前指定的 `.env` 网关、`glm-5.3-flash`、Frontier `bafa7d5` 的 SHA-256；只允许 L1–L3/L5 演化，`iterations=2`、`max_model_calls=4`、`max_wall_seconds=240`、单请求 90 秒、4096 输出 token、低推理 JSON、P1–P4 与投影开启，输出独立目录。先看模型是否自主选择 L5，且后续候选输入是否包含新 phase/goal 或演化边界改变；若未选择、请求失败、预算耗尽，均记负例，不强迫修订或据分数声称收益。最多两次候选评分和四次模型请求；该探索不代替同预算多臂确认性对照，失败请求 usage 未返回时标未知。

## 2026-12-01 L5 真实预检结果

预登记的运行在 WSL ExoCLI / Frontier `bafa7d5` / `Cryptographic/SHA-256` 完成，产物为 `/tmp/fe-cognitive-core-glm53-20261201-l5preflight/{history.jsonl,result.json,harness/components/orchestration/current/v1.json,harness/runtime-state.json,candidates/}`。使用指定 `.env` 网关的 `glm-5.3-flash`，`l1_l5`、两次候选、最多四次模型调用、240 秒墙钟、单请求 90 秒、4096 输出 token、低推理 JSON，Prime P1–P4 与 reasoning projection 均开启。首次从 Windows PowerShell 启动时凭据未传入 WSL，立即报缺少 API key，未产生模型调用；改由 WSL 进程读取同一 `.env` 后运行成功。密钥未写入产物或仓库。

初始候选有效，评分 30.2411。模型在评分 0 后自主发布 `orchestration/current@v1`（L5），将下一 pass 的 `goal` 指向 8Kbits 瓶颈、`mode` 设为 `EXPLOIT`、`method` 指向小输入路径的优化思路；`runtime-state.json` 的 graph 随之更新。迭代 1、2 的候选记录均列出 `orchestration/current` 已展示，且由真实 evaluator 判为有效，分别评分 32.9948、63.8448。该组件的 `max_iterations=3` 没有扩大外部固定的两次候选预算，正文中的自由文本 `cadence` 不作为 Python runner 的执行参数；可确认的是 goal/mode/method 进入后续决策上下文，不能仅凭展示证明模型按所述方法行动。运行报告三次模型调用、16,774 total tokens（其中输入 15,596、输出 1,178）、约 79.5 秒、失败调用 0；未发生 reasoning 卸载（0 字符），无 P1 工具或 P4 child 实际调用。

四层结论：**功能正确**在既有 13 项 Frontier 定向测试与 153 项 ARC/Core 回归范围内通过；**全链路可达**由本次真实 provider 自主 L5 发布、版本装配、后续候选展示及 Frontier 评分证明；**自主采用**确认 L5 修改及后续暴露，候选决策对 L5 正文的语义使用和因果贡献仍不确定；**净收益**未验证。三个分数属于一次顺序搜索，候选代码改动、计时波动和额外模型成本均是混杂，不能从分数增长归因于 L5。下一项确认性检查须先固定任务、样本顺序和总预算，比较 `fixed`、`l1_l3`、`l1_l5`、`full` 的独立重复运行；此处不为补足净收益而追加未预登记的付费调用。延后事项 A 的 adapter/runtime 边界，B/C 的 child 成本与通信，D 的投影后认知连续性仍未由本次预检关闭。

## 2026-12-01 四臂对照预注册

问题：真实 L4/L5 组件已创建并展示，但尚无同预算反事实证据证明其改变候选或改善任务。负担是在线演化请求、额外上下文和版本管理；若没有相应的有效分数/成本改善，不应把组件数当作收益。此次先固定协议并做无模型评分噪声检查；付费矩阵只在用户另行确认总费用/调用预算后执行，不能用前一探索运行冒充对照样本。

- 任务与环境：Frontier `bafa7d5`、`Cryptographic/SHA-256`、当前适配分支同一未提交代码快照；`glm-5.3-flash`、指定 `.env` 网关、低推理、JSON response、4096 输出 token、单请求 90 秒，Prime P1–P4 与 reasoning projection 开启。正式矩阵前固定代码快照及其 hash；不同代码版本的运行不合并。
- 四臂：`fixed`（不发演化请求）、`l1_l3`、`l1_l5`、`full`。每臂独立从原始程序启动，候选上限两次（另加初始评分）、每次模型调用上限四次、墙钟上限 240 秒。`fixed` 模型调用较少，按实际父子总 token/时间和 evaluator 次数分别比较，不把空转调用补齐；这比较的是同一任务尝试资源上限下的机制净值，不是同 token 的纯算法效果。
- 独立样本与顺序：目标至少两轮，每轮四臂，轮 1 顺序 `fixed → l1_l3 → l1_l5 → full`，轮 2 逆序 `full → l1_l5 → l1_l3 → fixed`，共八次独立运行。事先指定且逐一保留所有失败与无变更样本；没有固定模型随机种子时，不声称逐 token 配对。首次四臂只作可行性/成本预检，不据单轮作净收益结论。
- 总资源上界：八次最多 28 次模型请求（每轮 `fixed` 最多两次，其余每臂最多四次）及 24 次 evaluator 评分（包含八次初始评分）；各次墙钟上限 240 秒、请求超时 90 秒。4096 是单次输出上限，**不是**输入 token 或费用的硬上限；当前 runner 无全局 token/货币硬上限，失败请求的 usage 可能未知。因此总费用阈值须用户确认且能在网关侧限制之后才能启动付费矩阵。每次运行以唯一目录保存 Hydra 配置、`history.jsonl`、`result.json`、组件版本和候选；缺失 usage 不当作零。
- 预定分析：主指标为有效 `best_score` 在相同 evaluator 次数与实际总模型 token、墙钟下的分布；记录有效候选率、失败/超时、每次组件 Created/Shown/Called/Covered、L4/L5 后续请求和候选差异，及父子调用总成本。一个组件仅展示或单次分数上升不足以认定语义使用或收益。若模型不修改、候选无效、请求失败、评分波动或预算截断，均保留为负例。若同预算下 `full` 未优于 `fixed` 或提升仅由 L1–L3 解释，则主要自进化收益命题不获支持；样本两轮仍只提供初步估计，不外推到其他 benchmark。

无模型评分噪声预检已完成：三个独立初始候选目录 `/tmp/fe-cognitive-matrix-noise-20261201-{a,b,c}/` 的真实 evaluator 分数分别为 30.4386、30.1580、31.3133，区间宽 1.1553 分，模型调用均为零。这是固定代码的短期计时波动估计，不足以定义跨时段误差条或统计显著性。后续矩阵应同时报告每次自身基线到最佳的差、有效性与成本，不仅横比绝对分数。付费四臂尚未启动；当前仅完成协议和无模型预检，不能称为对照结果。

## 2026-12-01 四臂对照执行结果

用户明确要求启动后，按上述顺序执行八次独立运行。驱动 `tools/run_frontier_cognitive_matrix.py` 写入 `/tmp/fe-cognitive-matrix-20261201/manifest.json`，每个目录有 Hydra 配置、`history.jsonl`、`result.json`、候选、组件及驱动 stdout/stderr。Frontier revision 为 `bafa7d53162a3b1f128fec396bbde22fe972bf24`；适配源文件 SHA-256 写在 manifest 中，基础提交 `f4fd0828310a6bdfc53eca9884889da459a3e18b`，工作树未提交。所有运行使用 `.env` 中的同一网关及 `glm-5.3-flash`；没有报告任何密钥值。驱动额外 300 秒 subprocess 上限保护每次运行。下表评分是 Frontier evaluator 的单次吞吐结果；delta 是本次运行内部 best 减初始评分。

| 顺序/臂 | 初始 → best（delta） | 评分次数/有效候选 | 模型请求/失败 | 已报告 tokens | 墙钟秒 | 组件与停止情况 |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| 01 fixed | 28.085 → 30.655 (+2.571) | 3 / 2 | 2 / 0 | 11,322 | 58.7 | 无组件；末候选无效 |
| 02 l1_l3 | 29.862 → 61.615 (+31.753) | 3 / 1 | 4 / 0 | 25,405 | 109.8 | 两条 L2 memory，首候选无效，后候选有效 |
| 03 l1_l5 | 32.166 → 32.166 (+0) | 1 / 0 | 2 / 1 | 9,166 + 失败调用未知 | 38.3 | L2 memory 已创建；首次 propose 的 `find` 不唯一，未产生候选评分 |
| 04 full | 28.981 → 28.981 (+0) | 2 / 0 | 4 / 1 | 25,417 + 失败调用未知 | 80.9 | 两条 memory；首候选无效，后续 propose 的 `find` 不唯一 |
| 05 full | 28.913 → 29.127 (+0.213) | 2 / 1 | 4 / 1 | 31,353 + 失败调用未知 | 147.5 | L4 memory v1→v2；后续 propose 的 JSON 截断/解析失败 |
| 06 l1_l5 | 31.236 → 56.916 (+25.679) | 3 / 2 | 4 / 0 | 24,641 | 116.2 | 首轮不修改；评分 1 后创建 L5，末候选展示该版本并有效 |
| 07 l1_l3 | 31.215 → 59.836 (+28.621) | 3 / 1 | 4 / 0 | 23,375 | 77.4 | L2 memory v1→v2；末候选无效 |
| 08 fixed | 31.437 → 33.069 (+1.632) | 3 / 1 | 2 / 0 | 12,874 | 77.8 | 无组件；首候选无效 |

总计 26 次模型请求（低于预登记 28 上界），其中三次失败；20 次 evaluator 评分（低于 24 上界），八个初始候选均有效。各目录的 `result.json` 已报告 token 总量合计 163,553；其中失败请求无 usage，真实消耗与费用可能更高，且没有货币计费记录。`03`、`04`、`05` 在模型/候选协议层提前停止，故按计划保留，不把缺失第二个候选解释为模型策略效果。当前 runtime 把“L2 已展示”或 “L4 策略没有调用”写成模型可见证据，但这里没有独立的候选语义使用证明；`05` 的 v2 在终止前没有后续评分。`06` 的 L5 `mode=REFRAME`、goal/method 已发布，末候选可见；单凭该候选的得分不能归因于编排。

**功能正确**：先前 13 项 Frontier 定向测试和 153 项 ARC/Core 回归通过；本矩阵暴露了提案 `find` 歧义及截断 JSON 的失败路径，拒绝无效候选并记录失败符合边界，但任务尝试中断。**全链路可达**：真实模型、真实 Frontier evaluator、在线 L2/L4/L5 版本化和后续展示均出现。**自主采用**：L4 修订和 L5 发布有样本，L5 后续候选展示；显式调用及对候选的语义覆盖/归因不足。**净收益**：本矩阵不支持“full 优于 fixed”，两次 full 都未完成第二候选、best 增量 0 与 0.213，同时成本更高；l1_l3 的两次增量较高，但只有两例、不同候选有效率和顺序/评分波动，不能推出一般优势。自进化收益命题在此预算和任务上**未得到支持**，亦不能把失败导致的短运行等同于正常完成的同成本性能对比。下一单因素检查应先降低短编辑协议的无效提案率，冻结修复版后重新预注册，不能事后剔除三个失败样本或把新代码与当前矩阵拼在一起。

延后事项 A 的 Agent runtime/adapter 边界，B/C 的 child 总成本与通信，D 的投影后认知连续性仍开放；这八次运行没有实际 P1 工具/P4 child 成功调用，也没有观察到 reasoning projection 卸载，不能因开关开启视为采用或收益。

## 2026-12-01 候选格式恢复与 full 单臂复验协议（运行前）

旧矩阵的 04/05 `full` 因 `find` 歧义和截断 JSON 在仍有模型回合时提前中止；两例保留为协议缺陷的诊断样本，不纳入修复版方法收益比较。改动仅在 `propose` 的既有回合和模型调用上限内，将候选格式或精确匹配失败作为简短回执返回同一模型；保留唯一匹配检查，不自行猜测编辑位置。若下一回复仍无效或预算耗尽，原样失败并计已发请求。新增格式恢复负例与完整适配测试共 14 项通过，脚本模型仅证明功能及接线。

运行一次独立 `full` 探索：Frontier `bafa7d5` / SHA-256、指定 `.env` 网关的 `glm-5.3-flash`、`iterations=2`、`max_model_calls=5`（含格式修复的共享预算）、`max_turns=4`、`max_wall_seconds=240`、单请求 90 秒、4096 输出 token、低推理及 JSON response，Prime P1–P4、reasoning projection 开启。独立输出目录 `/tmp/fe-cognitive-full-formatfix-20261201-r1`；记录源码 hash、初始与候选评分、格式回执、L4/L5 创建及后续展示、模型调用/usage 和失败。超过预算或真实网关失败即停止，不追加重试。该单臂检验格式修复后能否完成真实候选评分和自进化路径，不与旧代码的其他臂混算净收益。

## 2026-12-01 full 单臂复验结果

`/tmp/fe-cognitive-full-formatfix-20261201-r1/manifest.json` 记录 Frontier revision 和当前源码 hash；`01-full/history.jsonl`、`result.json` 保留失败。初始程序由真实 evaluator 判有效（10/10 验证，score 31.3431）。首次 `evolve` 在 10.6 秒后由 Node fetch 报 `TypeError`，随后 `propose` 在 62.5 秒后同类失败；两次请求都未得到响应或 usage。runner 正常完成失败记账：两次模型请求、两次失败、没有候选评分、77.8 秒墙钟，已返回 token 不可测，实际费用未知。未触发格式恢复路径；本次对真实 provider 的修复有效性**无判别力**，不能把它计作方法效果或与旧矩阵其它臂比较，也不能声称真实 full 通过。

四层状态：候选格式恢复的功能测试及适配全套 14 项通过；真实 Frontier 初始评分链路通过，但此次模型调用链路失败；真实模型自主采用与净收益在本轮未验证。按预定停止规则不追加付费重试。下一独立实验先定位网关 `TypeError`（网络/代理/TLS/超时的底层原因），再冻结配置、重新预登记 full 与相同版本基线；旧格式缺陷样本及此次网关失败样本均保留为诊断记录。

## 2026-12-01 网关失败诊断与有限恢复

诊断起点是 `r1` 两次 Node `fetch` 仅报告 `TypeError`，没有服务端 HTTP 响应或 usage；旧 catch 丢弃 `error.cause`，不能从该日志判断 TLS、连接、超时或代理。用不含凭据的相同主机 `POST /v1/chat/completions` 连接探针做 12 次，Node 返回 9 次 HTTP 401（证明已连到服务端）、2 次 `UND_ERR_CONNECT_TIMEOUT`、1 次 15 秒超时；Node `https.request` 对照有 11 次 HTTP 401、1 次超时。该匿名探针不会生成模型响应或计费，但证明 WSL 到网关的连接/响应偶发不稳定；`r1` 的两次失败**不能逆推**都是连接超时，因为此前 cause 未记录。代理变量未设置，DNS 探针只解析到 IPv4，尚无证据将故障归于代理、DNS 或 TLS。

修复分两层：Node 失败回执只写底层 `cause.code`，不写错误消息或 URL/请求头，避免凭据泄露；`UND_ERR_CONNECT_TIMEOUT` 在同一回合最多重试一次，且必须仍有共享模型请求及墙钟预算。任何其他错误、HTTP 非 2xx、空正文或无预算均不按该规则重试；失败尝试计入 `model_calls`，成功响应的 usage 单独记录。用注入连接超时的红灯回归证明旧路径失败，修复后有预算则第二次请求成功并计两次调用；单请求预算则仍失败，保留 cause code。WSL 全套 16 项适配测试通过（含真实 Frontier evaluator + 脚本 provider）；此证据覆盖本地协议及已观测的一类连接错误，**尚无真实模型复验**，不能宣称网关已修好或 full 方法有收益。后续 A 的 runtime/adapter 边界与 D 的跨投影连续性仍开放。

## 2026-12-01 连接修复后的付费 full 单臂预注册

用户授权启动付费模型运行。仅启动一次新代码快照的 `full`，独立目录 `/tmp/fe-cognitive-full-transportfix-20261201-r1/`；同一 Frontier SHA-256、指定 `.env` 网关、`glm-5.3-flash`，两次候选上限、五次共享模型请求上限（含连接超时重试和格式回执）、240 秒墙钟、单请求 90 秒、低推理 JSON、4096 输出 token，Prime P1–P4 和 reasoning projection 全开。driver 另设 300 秒 subprocess 上限并记录源码 SHA-256。先验检验：能否得到真实模型正文、有效候选评分以及 L4/L5 修改和下次候选暴露；任何失败或预算截断均记录，停止后不追加运行。单次结果只作链路及自主行为诊断，不能和旧代码样本比较净收益。

## 2026-12-01 连接修复后付费 full 结果

实际运行目录 `/tmp/fe-cognitive-full-transportfix-20261201-r1/`，manifest 记录 Frontier `bafa7d53162a3b1f128fec396bbde22fe972bf24` 及源码 hash。真实 SHA-256 evaluator 对初始与两次候选均判有效（各 10/10 校验）；评分依次 28.7100、47.5006、59.2883，best 相对本次初始 +30.5783。模型请求 5 次、失败 0、已报告 prompt 24,666 / completion 4,170 / total 28,836 tokens，151.7 秒；driver 正常退出。第一次演化包含两次模型请求，属于已计入共享预算的回合内行为，未发生失败后的连接重试或格式修复，因此本次证明的是**修复版链路可运行**，不能单独证明重试策略对真实故障有效。

Agent 在初始评分后创建 L4 `memory/sha256_opt_strategy@v1`，第一次候选评分后修订为 v2；两个后续候选分别展示组件，两份候选代码确实与前版不同，并由 evaluator 验证。日志中 `components_used=[]`，未有显式 read；展示、候选差异和分数上升仍不足以证明 L4 正文造成了行动改变。未创建 L5 组件，也未观察到 reasoning projection 卸载（各次 0 字符），不能把启用 P1–P4/投影等同实际调用或收益。

四层状态：功能正确为 16 项适配测试通过；全链路可达为真实 provider 两次有效候选及真实 Frontier evaluator 评分通过；自主采用有 L4 创建、修订与后续暴露的正例，语义使用和 L5 自主选择未验证；净收益未验证。旧代码的 `full` 格式缺陷样本及网关失败样本留作诊断，不能与本次拼作相同版本对照。下一步若评价净收益，需预先冻结此版本，用同预算的独立 `fixed`、L1–L3、L1–L5 与 `full` 重复对照，并计全部模型请求、失败和 evaluator 波动。

## 2026-12-01 六臂消融设计修订（尚未实施或运行）

用户要求在 `fixed` 前加入真正的裸 Pi Agent，并取消「一次边界演化最多一项组件变更」的设定。这里的 `bare_pi` 是 Pi 原生任务 Agent，使用同一模型网关与可用的常规编辑/命令工具，在隔离的 Frontier 工作副本内阅读公开任务材料、编辑被允许的候选程序并请求同一个冻结 evaluator 评分；禁用本项目的 cognitive harness、组件注入、演化 prompt 和 Prime 插件。不能把当前 JSON `propose` 循环关闭演化后改名为裸 Pi。Pi 按 `--no-context-files` 启动，避免读取开发仓库 AGENTS.md；只交付 benchmark 的公开任务说明与评估接口。须在实现时核查其真实工具、权限、模型 API、会话与预算日志，不预设 Pi 的一轮等于一次 JSON 模型请求。

| 顺序 | 实验臂 | 作用 |
| --- | --- | --- |
| 1 | `bare_pi` | 原生 Pi Agent 自主编辑与试验，作为实用裸 Agent 参照；它与后五臂的运行时接口不同。 |
| 2 | `fixed` | 同一 Frontier cognitive 候选循环与结算，但不发 harness 演化请求；隔离自进化总效果。 |
| 3 | `l1_l3` | 允许 L1–L3 在线进化；作为 L4/L5 增量的共同底座。 |
| 4 | `l1_l4` | L1–L3 加 L4 策略进化。 |
| 5 | `l1_l5` | L1–L3 加 L5 编排进化。 |
| 6 | `full` | L1–L5 全部允许，检查联合效果。 |

主因果对比使用后五臂，`bare_pi` 是外部系统参照，不能把 `full − bare_pi` 归因于自进化：Pi 的工具、对话机制和候选生成路径本身不同。采用相同 Frontier revision、公开任务/初态、模型及推理配置、evaluator、候选次数和墙钟上限；模型请求、总 token（含 Pi 与全部 child）、工具时间与失败计入实际成本。`bare_pi` 的编辑/评估工具必须在任务允许路径内工作，候选在相同 evaluator 中判分；如果 Pi 不能使用相同模型配置或成本口径，应单列并停止以其作为公平量化对照。

演化策略不设「每次只调用一次 evolve」或「一个回复最多一项变更」。Agent 可以在反馈/新证据后连续提出多项相互依赖的组件操作，甚至在下一候选前进行多个演化回合；`changes:[]` 仍是合理选择。边界的模型请求、token、墙钟和 evaluator 预算保持共享、可计量，不给自进化臂额外免费回合。多操作批次需先校验层权限、名称、版本引用、正文和依赖顺序，再原子发布或明确失败回执；失败批次不能留下部分已生效组件。下一候选加载最终有效版本，并记录每项操作及其实际暴露、使用和反馈。当前 `runtime.ts` 明确限制 `changes.length > 1`，Python runner 也只在部分评分边界调用一次 `evolve`；因此这一节是**新的实验要求，不是当前实现已支持的行为**。实施前应先移除两处人为限制，增加多变更/多回合及失败原子性的测试，然后冻结源码快照再运行新矩阵。

先完成裸 Pi 接线与多轮多变更功能验收，做六臂各一次的成本/可行性预检；任何协议修复都重新冻结版本，预检不并入确认集。确认阶段建议三个独立区组，每组六臂，共 18 次，按预登记的轮换顺序降低机器负载与时段影响。每臂从原始程序和空 harness 启动；以相同 evaluator 次数、模型总成本和墙钟分别展示有效最佳分数曲线及无效/失败率，不只比较最终 best。重点对比 `l1_l4 − l1_l3`、`l1_l5 − l1_l3`、`full` 的联合效果及 `full − fixed` 的总净值；L5 若没有实际触发，另用预先固定的多次受挫任务诊断自主编排，不将诱导样本混入主结果。旧四臂矩阵和单次修复版 `full` 仅作探索证据。

## 2026-12-01 六臂接线验收与执行边界

实现：`bare_pi` 使用原生 Pi 0.87.0、隔离的可写候选工作目录、只读依赖和本地请求计数代理，候选由 Frontier 冻结 evaluator 评分。它不加载 cognitive harness、Prime 或开发仓库上下文；Pi 的 CLI、工具调用与 JSONL 保存为独立外部参照。后五臂允许 Agent 单回复批量操作；先在组件副本验证和发布，失败批次不影响当前 HEAD；`continue:true` 可在同一评分后继续演化，不增加 evaluator 次数，直到 Agent 停止或共同请求/墙钟预算耗尽。演化层与组件类型同时检查，不能借标记 L1 发表 L5 编排。旧节所述“尚未实施”是当时状态，不代表此增量之后的状态。

验收：WSL 的 22 项 Frontier 定向测试通过，包括批次回滚、多回合与原生 Pi 脚本 provider/冻结 evaluator；ARC/Core/Loop 相关 164 项 Node 回归通过。六臂 `iterations=0`、模型调用 0 的真实 Frontier SHA-256 evaluator 预检全部退出 0，manifest `/tmp/fe-six-arm-preflight-20261201-v2/manifest.json`；各臂独立基线评分约 24.84–28.02，反映吞吐计时波动而不是方法差异。原生 Pi 的脚本测试证明一次真实 CLI 请求、模型 usage 与候选送评分，不证明 GLM 通道可靠或其实际改码。

四层状态：**功能正确**为上述定向范围通过；**全链路可达**为真实 Frontier 零模型评分及脚本 Pi/多轮演化接线通过，六臂付费链路未验；**自主采用**仅沿用此前版本的 L4/L5 真实探索证据，新多轮与裸 Pi 路径未测真实 provider；**净收益**未验证。本轮不把六个零模型分数当消融结果。`bare_pi` 的原生工具和后五臂的 JSON 候选接口不同，作为外部参照单列。A 的 adapter 边界、B/C 的 child 总成本、D 的投影后连续性仍开放。

付费执行须在新代码快照与显式预算下另行启动：探索预检为 SHA-256 六臂各一次、每臂最多两次新候选评分、四次模型请求、240 秒墙钟、单请求 90 秒、GLM-5.3-Flash/低推理/4096 输出 token、原指定 `.env`，共最多 24 次请求与 1440 秒墙钟；`bare_pi` 的网关用量、工具和失败一并记账。这个上限不是费用上限，尚无单价/实际计费上限；未获单独预算确认前不启动。18 次确认矩阵暂不授权、不执行。任何 paid precheck 都不并入确认集，协议修复后必须重新冻结。

## 2026-12-01 六臂付费探索预检结果

按“先验收再执行”顺序，六臂零模型真实 evaluator 与脚本接线验收通过后，使用上述四请求/两候选/240 秒每臂上限，运行六个独立 SHA-256 探索样本。Frontier revision、源码 SHA-256、臂顺序和成本记录见 `/tmp/fe-six-arm-paid-precheck-20261201-r1/manifest.json`；每臂目录保留 `history.jsonl`、候选和 driver 输出。共实际 20 次模型请求（含失败），没有启动 18 次确认集。每次初始评分受独立吞吐计时波动影响；不能直接比较不同臂的最终绝对分数。

| 臂 | 有效评分轨迹（无效记 0） | 请求/失败 | 观察 |
| --- | --- | --- | --- |
| `bare_pi` | 27.09 → 45.95 | 4/1 | 原生 Pi 修改候选并由 Frontier 评分；代理未收到 usage 字段，Pi JSONL 有 provider-reported token 数，费用未知。 |
| `fixed` | 24.93 | 2/1 | 候选请求连接超时两次，没有新候选。 |
| `l1_l3` | 21.82 | 4/2 | 演化和候选请求均遇失败，未产生组件或新评分。 |
| `l1_l4` | 24.79 → 25.85 | 4/1 | L4 memory v1/v2 分别进入后续上下文；第二候选请求失败。 |
| `l1_l5` | 22.39 → 0 → 0 | 4/1 | L5 orchestration v1 发布；两个后续候选无效，另一次演化失败。 |
| `full` | 25.68 → 28.09 | 4/1 | 同一批次发布 memory、skill、L5 orchestration；下一演化失败。 |

这批样本证明批量组件发布和真实模型/真实 evaluator 全链路可达，也记录了真实 provider 的 L4/L5 自主创建；没有观测到新版本多轮连续演化的真实正例。`bare_pi` 与 JSON 候选臂是不同工具协议，且本次代理 usage 缺失、网关连接失败不均衡，不能估算可靠的父子总成本或因果净收益。`full` 未显示优于裸 Pi 的分数；这也不是自进化劣势的可识别估计。功能正确仍以定向测试为准；全链路可达有真实任务正例；自主采用限于组件创建与暴露，语义使用及合理不使用待审；净收益未验证。本轮不追加付费重试。下一步先诊断网关连接与 bare Pi usage 口径，再冻结新版本及跨任务区组、费用上限，才可申请确认矩阵。

## 2026-12-01 Frontier 自进化提示

原提示在 `full` 只给 L4 的 JSON 示例，其余层的操作方式需要 Agent 从文字自行推断。现在按层展示能力的用途、适用场景及提交样例：L1 自动化重复计算，L2 保存观测，L3 复用步骤，L4 选择后续试验，L5 调整下一 pass 的目标、模式或方法。提示按实验臂和 Prime 开关展示当前能力，补充组件版本操作、空变更、批量提交和继续复盘的接口含义。候选提示与格式回执共用提交示例，权限、名称与版本校验、预算和执行边界由原运行时执行。

WSL 22 项定向回归通过。脚本 provider 捕获验证了 `full` 的请求包含五层示例，且消融臂和 Prime 开关按配置筛选示例。真实 Frontier SHA-256 evaluator 与脚本 provider 回归验证已发布组件进入后续候选并完成评分。此轮覆盖功能与接线。真实模型采用、上下文成本和同预算净收益仍需独立验证。

后续修订将演化层级和组件载体分开。旧提示给各层一个示例，导致 memory 重复出现，prompt 和 subagent 仅作为类型出现。现在 `full` 分别解释五层的改进目标，并为 prompt、memory、skill、tool、subagent、loop（`orchestration`）各展示一次提交和使用方式，示例仍按实验臂和 Prime 配置筛选。WSL 22 项回归通过，包括捕获实际发送给脚本 provider 的层级和载体清单，以及 Frontier SHA-256 evaluator 接线。真实模型的载体选择及其对任务的影响待验证。

## 2026-12-01 配对复评探索（无模型调用）

问题：六臂探索的 `candidate_000.cpp` 与 Frontier 原始程序 SHA-256 相同，但初始吞吐分数不同；单次绝对分数不能横向比较。窄命题：对已生成的候选，用同一版本的 Frontier evaluator 在相邻时间测 baseline–candidate–baseline（B–C–B），可识别初态计时波动和候选本身的局部相对分数；**不能**识别 harness 的因果效应。没有改变模型反馈或运行时，也没有新增 Agent 的常驻步骤。

运行前协议：只复评 `/tmp/fe-six-arm-paid-precheck-20261201-r1` 六臂保存的候选；拒绝初始程序 hash 不相同的样本；Frontier `bafa7d5`、SHA-256 原 evaluator、每个新候选三次独立 B–C–B，顺序隔轮反转，评分串行、无模型调用。主要指标是每次候选分数除以两个邻近有效基线的平均分；无效候选记无有效比值，保留 validity 与所有原始指标。`fixed`/`l1_l3` 没有新候选，不虚构比值。重复次数只量化**固定候选的测量变异**，不是三次独立 Agent 运行；旧探索样本不进入确认集。无模型成本；最多 15 组、45 次 evaluator 调用，若错误应停止而不覆盖输出。

执行脚本 `tools/reevaluate_frontier_ablation.py`；产物 `/tmp/fe-six-arm-paired-rescore-20261201-r2/{protocol.json,paired.jsonl}`。15 组均完成。`bare_pi` 唯一候选有效，三次相对比值 2.220、1.900、1.897（中位数 1.900）；`l1_l4` 1.132、1.003、1.057（中位数 1.057）；`full` 1.041、0.933、1.018（中位数 1.018）。`l1_l5` 两个候选各三次均无效；`fixed`、`l1_l3` 无新候选。邻近 baseline 的所有有效测量约 20.20–31.11，确认墙钟吞吐波动显著。仅检查了旧候选，不改变在线时噪声反馈、不证明裸 Pi 架构优越、不证明 L4/L5 有正或负净收益。`bare_pi` 与其余五臂还使用不同的候选接口；请求失败分布不均、Pi usage 字段缺失。

证据分层：功能正确——脚本完成 hash 校验与 45 次真实 evaluator 调用；全链路——保存候选可由同一 Frontier scorer 重评；自主采用——不适用，离线复评无模型；净收益——未验证。下一步需先定义固定任务与初态的区组、统一的在线反馈/稳定评分协议、失败和成本处理、跨 benchmark 的任务顺序及总付费预算，再运行全新独立 Agent 对照；不要把这些重复测量冒充独立样本。A 的 Core/adapter 边界未由复评解决，B/C 的 child 总成本与 D 的跨投影连续性亦未解决。

## 2026-12-01 正式消融第一区组运行前协议

用户要求对齐比较基础、解决无效候选问题并开始正式消融。诊断旧 `l1_l5` 两份候选：真 evaluator 编译和执行成功，但 10/10 正确性全部失败，空串已输出错误 digest；不是评测器随机误判，也不能强行将其判有效。原 runner 只将分数和 metrics 传给 Agent，丢失 evaluator 的首条错误明细；现在将公开的 `error_message` 和首条 `validate_detail` 限长回传给 Pi/演化 Agent，保留无效候选评分 0、允许下次在共享预算内修正。它不自动修补算法，也不保证所有模型候选有效。

比较口径：六臂从同一 SHA-256 初始程序 SHA-256 出发、空 harness、同一 Frontier `bafa7d5`、`glm-5.3-flash`、低推理 JSON、Prime P1–P4 与投影开启（裸 Pi 不加载 harness/Prime）、相同每臂两次新候选、最多四次模型请求和 240 秒墙钟、单次请求 90 秒、4096 output tokens。无效候选保留，次数和成本照计。首个基线只评一次记相对值 1；每个新候选在线 B–C–B，两个相邻有效 baseline 的均值作分母，候选/均值作为模型的在线反馈与 best 选择。原始绝对评分、有效率、调用/失败/usage、墙钟全留。允许零候选；不得填补缺失数据。B–C–B 增加 evaluator 负载，但模型调用预算不变；同一单机串行运行，避免六臂同时争用 CPU。第一区组顺序 `bare_pi,fixed,l1_l3,l1_l4,l1_l5,full`；后二组预定反序和旋转，只有第一区组完成且检查协议后再决定是否继续，不把探索旧样本并入确认集。

第一区组上限 6×4=24 次模型请求、6×240=1440 秒 runner 墙钟；本次用户「开始正式」作为有界启动授权，不视为无限付费或完成三组授权。若基线 hash 不同、评测器异常、预算/调用记账失效，则停止并将第一区组标作协议失败。若单臂网关失败，保留负例不补跑。Pi 对比是外部参照；后五臂比较同一候选协议。净收益需要三个独立区组及可靠成本，区组一完成也不作净收益断言。

进一步明确策略的作用范围。Skill 可编码局部步骤和决策，示例根据试验条件选择后续对照。Subagent 可在独立上下文承载一段策略，示例通过 `consult` 独立提出可区分的假设。同一模型的子调用接收任务、问题和评测历史。Loop 通过 `goal`、`phases`、`mode` 及可绑定 skill 的 `method` 表达整体解题方法和阶段规划。WSL 22 项回归通过，覆盖实际提示和真实 evaluator 的脚本接线。真实模型的策略采用、上下文成本和净收益待测。

### ADAPT 审核说明补齐

前版说明了组件提交方式，但 Agent 需要自行推断已有反馈如何用于逐层诊断，也缺少变更后复核作用的说明。新版明确目标、输入、输出、可优化对象、进化路径和效果复核。每层给出可从现有证据识别的改进机会，六种载体保留用途与示例。Agent 可在现有 summary 描述预期行为，再以版本展示、实际作用、候选有效性、可比评分和可用成本记录复核，结合结果判断保留、修订、停用或恢复。复用当前模型请求、评测、历史和变更协议。

脚本 provider 捕获用例在旧提示缺少六部分时失败，更新后通过并覆盖默认配置和消融筛选。WSL 22 项适配回归通过，包含真实 Frontier SHA-256 evaluator 与脚本 provider。该改动在正式第一区组进程退出后写入。真实模型采用及同预算净收益待测。

## 2026-12-01 正式第一区组结果与协议审计

冻结运行 `/tmp/fe-formal-paired-block1-20261201-r1/manifest.json`，Frontier `bafa7d53162a3b1f128fec396bbde22fe972bf24`；六臂 `candidate_000.cpp` 的 SHA-256 均为 `6cb25078462bc343b01fd65ac826eb78ec14a29be0166c722fc8c4456dbfd36d`。单机串行、同模型和相同上限，原始记录在各臂 `history.jsonl` 与 `result.json`。下表 best 是在线 baseline–candidate–baseline 相对比值，1.0 是原程序，不是 Mbps；Pi 是不同候选接口的外部参照。

| 臂 | 最佳相对比值 | 新候选与有效性 | 模型请求/失败 | 墙钟秒 |
| --- | ---: | --- | ---: | ---: |
| `bare_pi` | 1.978 | 1 个，有效 | 4/0 | 207.4 |
| `fixed` | 1.021 | 2 个，第二个无效 | 2/0 | 85.7 |
| `l1_l3` | 1.000 | 1 个有效但相对值 0.985 | 4/2 | 217.6 |
| `l1_l4` | 1.107 | 1 个有效 | 4/1 | 118.6 |
| `l1_l5` | 1.621 | 1 个有效 | 4/0 | 161.4 |
| `full` | 2.087 | 1 个有效 | 4/1 | 161.3 |

共 22 次实际模型请求；后五臂网关报告的 total tokens 分别为 14,410、30,334、34,216、29,012、36,510。Pi 代理三个成功响应的 `usage` 都是 null，Pi 会话日志也报告 0 token，且四次预算拒绝另记；因此不能作可靠的六臂 token/费用对照。`fixed` 第二候选由 evaluator 判无效，日志未取得具体诊断；不剔除该样本。`l1_l3` 的一次模型回复被 4096 token 截断导致 JSON 解析失败，另一次提交 `kind=L2` 而非组件载体；`l1_l4` 提交了无效组件 kind；`full` 的第二次演化未返回 `changes` 数组。这些均在冻结组中记失败，不能事后补跑。L4/L5 的创建和展示可见，`l1_l5` 发布了 orchestration；`full` 未创建 L5。组件的语义使用和收益归因未得到证明。

审计结论：相同初始源码和在线配对评分已对齐，但**相同请求上限不等于相同已消费成本**；裸 Pi usage 缺失，正式组又暴露演化格式协议失败。因此本组保留为有用的独立真实运行/协议诊断，不足以声明确认性净收益，也不与后续修复版合并统计。第二区组和第三区组不启动。四层证据分别为：定向功能测试通过；真实 Frontier/GLM 链路和配对评分通过；自主创建/展示 L4/L5 有限通过，实际利用不确定；净收益未验证。

组后仅针对已观测的 `kind=L2` 和缺少 `changes` 等演化格式问题，复用候选格式回执，在共享模型请求和墙钟预算内给 Agent 一次可用的结构错误反馈；层权限、批次原子性、无效计分不变。新测试验证错误回执、两次请求记账和成功发布，WSL 定向 23 项通过、1 项跳过。该修复**不在上述冻结源码哈希内**，也未重新付费验收；截断响应及已达预算无法被保证修复。下一次确认需重新冻结版本、修正 Pi usage 口径并预授权新的付费上限。A 的跨 adapter 边界、B/C 的 child 成本和 D 的跨投影连续性仍是开放问题。

## 2026-12-01 单任务 benchmark 参数适配与 GLM 全量运行

用户要求只运行完整 `full` 自进化方案、只跑 Frontier `Cryptographic/SHA-256`。新增 `tools/run_frontier_cognitive_matrix.py --benchmark-sha256-full`：单臂 `full`、官方 SHA-256 初始程序和 frozen evaluator、100 candidate iterations、temperature 0.7、max output 32768、单请求 timeout 60 秒、3 次重试且间隔 5 秒；P1–P4 与 reasoning projection 开启，关闭配对复评，不设实验墙钟。按 100 轮 × 每轮 proposal/evolve 各最多 4 个模型回合、含 retries 计算 3200 次请求硬上限。Frontier revision `bafa7d53162a3b1f128fec396bbde22fe972bf24`；未运行 OpenEvolve 对照臂或其他任务。为执行官方重试策略，runtime 现在重试请求超时、连接超时和 HTTP 429/5xx；Python watchdog 延长到覆盖请求 timeout × attempts、重试间隔与收尾时间。

真实运行 `/tmp/fe-cognitive-sha256-v1-100-full-20261201-r1/` 因首次 evolve 在 60 秒超时且 runtime 尚无官方重试，在基线后没有候选；`r2/` 的重试实现遭遇旧 Python 75 秒 watchdog，首个 evolve 同样未完成。修复 watchdog 后的 `/tmp/fe-cognitive-sha256-v1-100-full-20261201-r3/` 初始程序有效，原始分 30.0947；首个 evolve 的 4 次尝试均在 60 秒超时、usage 为空，下一次 propose 发起后停止。各超时请求的实际计费 usage 未知，不能计为零。功能层的 TS/Python 语法检查通过；真实 evaluator 的初始候选可运行。真实模型候选、自主演化、100 iterations、任务改善及净收益均未验证。实验未完成，未将初始分当作 full 结果。

结论：SHA-256 全量设置和 runner 已接入，GLM 5.3 Flash 当前网关在官方 60 秒 timeout 与 3 次 retries 配置下没有返回首个模型响应。继续完成同一协议需要上游恢复响应；若改为 GLM 专用更长 timeout/较小输出预算，必须在新记录中标明参数偏离，不能宣称与官方参数完全一致。

## 2026-12-01 子 session 对照集成

问题：Frontier 适配工作树从 `f4fd082` 分出后，`codex/qwen27b-cognitive-harness` 已更新至 `b5cece8`。直接覆盖会丢失 Frontier 的共享请求/墙钟预算、多轮批量演化，并把 ARC 单关配额和自动 consult 错套到工程任务。窄命题：共享 Core 接口和证据驱动的策略提示可吸收新改动，同时保持 Frontier 的多轮演化语义；若回归失败或出现额外无预算子调用，则推翻。

本次合并 Core 的 `CognitiveCore`/工具绑定推断及 ARC adapter 的 policy、演化意图与 action context strip；ARC extension 仍仅将原 pass settlement 接入共享 `settleLoopPass`，没有冒充已接通新的 ARC 自动绑定、超时恢复或 observation offload 流程。Frontier 在失败/未改善反馈时提示区分正确性修复与可判别试验，不把噪声评分视为因果结论；同模型子调用每次演化复盘默认最多一次，可由 `max_consults_per_evolution` 配置，仍计入原共享模型请求/墙钟预算。保持一次回复多项组件更改、`continue:true` 多轮复盘；不移植 ARC 单关 observe 限额、host 自动 consult 或专用 Python 前奏。HTTP 429/5xx 重试修正为在请求循环内部发生（先前检查位于 `break` 之后，不可达），连接错误安全记录实际错误码。没有新增 evaluator 评分或独立管理 Agent。

验证：Node 定向 Core/ARC extension 135 项通过；WSL Frontier 24 项通过、1 项跳过（含脚本 provider 对失败反馈策略提示、一次子调用限额及共享请求计数的检查）。此前集成前的 Battery 成功样本和正式 SHA-256 轨迹不能作为本版的自主采用或收益证据。功能正确限于定向范围；脚本 provider 链路可达，真实 provider 自主采用和净收益均未由本次改动重新验证。A 的环境边界、B/C 的 child 成本与通信质量、D 的跨投影认知连续性仍开放。

## 2026-12-01 移除组件正文长度上限后的 SHA-256 全量运行

问题：前次真实 GLM 回复尝试发布超过组件契约 600 字符的 Prompt，被 `arc_layered_components.ts` 的载体正文长度表拒绝。窄命题：组件契约只校验非空正文及载体自身结构；长正文应可发布和绑定。将六种自进化载体（memory、skill、prompt、subagent、tool、orchestration）的正文长度上限全部移除，保留非空校验、组件身份/版本和特定载体结构校验；没有向模型提示中增加新的发布规则。

按用户要求用 GLM-5.3-Flash 重新运行单臂 `full`，仅 Frontier `Cryptographic/SHA-256`：Frontier revision `bafa7d53162a3b1f128fec396bbde22fe972bf24`，100 candidate iterations、temperature 0.7、max output 32768、单 HTTP 尝试 timeout 1200 秒、3 次重试、每臂模型调用上限 3200；P1–P4 与 reasoning projection 开启，未设总墙钟上限。完整配置和运行产物位于 WSL `/tmp/fe-cognitive-sha256-v1-100-full-20261201-r7/`。用户此前将 GLM 专用请求 timeout 从 60 秒改为 20 分钟；因此除 timeout 外沿用该 benchmark 配置。

真实运行有效评估了 baseline `candidate_000.cpp`（21.4913）和一个新候选 `candidate_001.cpp`（53.0796），均通过 10/10 OpenSSL 校验；最终最佳绝对分为 53.0796（8Kbit stream 2.707 Mbps、8Mbit stream 1040.765 Mbps，几何平均）。候选经模型发布 orchestration `current@v1`、memory `sha256_baseline_facts@v1`、skill `sha256_optimize@v1`、tool `sha_score@v1`，后续候选实际调用了该 tool。这里是单次初始程序和单个优化候选的同机测量；未作在线配对，不能据此估计稳定收益或归因于 harness。超过 600 字符的拒绝在本次运行中不再出现；本次模型实际发布的组件列表未含 Prompt，因此不能声称长 Prompt 已被成功发布。

本次记录到 6 次模型调用，其中 2 次失败；可计量 usage 为 45,223 prompt、126,313 completion、共 171,536 tokens，run wall time 3713.7 秒。一次 evolution 回复消耗满 32,768 completion tokens 且只有 reasoning，没有 JSON 正文；失败恢复后继续尝试。下一次 propose 的响应也以 `finish_reason=length` 结束，达到 32,768 completion token 上限，输入约 231,552 字符；包含重试的该操作耗时 1774 秒。因两次失败后没有新的候选，100 iterations 仅完成 baseline 加 1 个候选，不是完整 100 项结果。超时尝试没有可用 usage，实际计费量可能高于日志汇总。

证据分层：功能正确——本次候选和真 evaluator 10/10 校验通过，运行时没有再报组件正文长度拒绝；完整链路——完整 `full` 提示与 Frontier evaluator 可达，L4/L5 等组件发布，生成候选并成功调用自进化工具；自主采用——在本次 GLM 运行中观察到上述发布和工具调用，但没有成功发布 Prompt，也没有推进完整迭代；净收益——未验证，只有一个优化候选且没有配对重测。100 项全量实验未完成。下一次最有判别力的实验是在相同任务和 harness 版本下处理 `finish_reason=length`/超长 reasoning 导致的无正文失败，再从干净输出目录重跑；应保留本次不完整记录，不把候选分数作为确认性结论。

## 2026-12-01 Frontier 结算投影与截断恢复

真实失败与命题：r7 在一个有效优化候选后两次收到只有 reasoning、输出耗尽 32768 token 的响应。失败请求序列化大小约 23 万字符，历史三段 reasoning 合计 187783 字符，投影移除量为零。命题是以真实 evaluator 结算作为 Frontier 的跨轮投影边界，并在既有请求预算内恢复截断，能够减少旧文本回传和单次失败造成的实验提前结束。输入缩短能否改善 GLM 当轮推理和任务收益仍待真实模型验证。

实现复用 runtime 的状态、格式反馈和 Python 迭代循环。候选生成和演化各有独立历史。候选只有收到有效 evaluator 回执才结算。纯观察、工具报错、格式错误、无效评分延续当前周期。演化以通过校验、完成发布且未请求继续的审查作为结算。未结算周期和最近两个已结算周期保留原推理。更早周期累积到 12,000 个可裁剪字符后批量移除明文推理，发送视图保留可见决定、工具调用与回执，并把旧源码和组件正文提交替换为轻量记录。当前最佳源码、组件和 LoopSpec 继续由现有入口注入。候选可选 `decision` 承载假设、预期与未完成问题，系统提示也引导通过可见文字和现有组件外化这些信息。无新增摘要模型调用。

`harness/model-trace.jsonl` 记录发送视图、原始 provider 响应、失败和各次调用归属，运行时状态另存主操作的已完成往返供恢复。`consult` 与 `run_skill` 只把可见答复交回发起方。当前覆盖 Frontier Chat Completions 消息顶层的 `reasoning_content`、`reasoning`、`thinking`，遇到签名或加密字段保留整条消息。原生 Anthropic Messages 和 OpenAI Responses 协议仍需适配及验证。本阶段实验仅使用脚本 provider 和本地 evaluator，新增付费预算为零。候选决定丢失、无效回执推动投影、近期推理消失、子调用推理进入父请求，任一项都推翻本次接线命题。

空正文 length 或截断 JSON 使用现有 max_turns 内一次恢复，所有 HTTP 尝试仍计入共享请求和墙钟预算。截断片段不作为已发布组件或已评分候选，恢复提示使用当前源码和工具回执重新请求提交。正常格式错误沿用原有修复路径。proposal 再失败后保留最佳候选并进入下一轮尝试，evolve 失败沿用已有保留组件与 settle 路径。最终结果和 matrix manifest 增加 planned_iterations、attempted_iterations、evaluated_candidates、completed、stop_reason，明确失败轮次不会变成已完成候选。Python watchdog 覆盖多回合请求与重试，并服从剩余墙钟预算。

参数选项：matrix 增加显式 `--reasoning-effort low|high|max` 并写入 manifest 和模型配置，支持后续单独检验网关的 GLM 推理档位；没有凭请求字段已发送就认定网关已生效。组件正文不限长。无需新增管理 Agent 或常驻审核步骤，额外模型调用只在截断恢复时发生并占原预算。新增的 decision 是可选信息出口，真实模型是否填写、后续是否利用尚待验收。

验证范围分四层。功能检查覆盖两周期保护、阈值批量裁剪、签名和加密内容、无效回执、截断后续写、原始归档和子调用隔离。接线检查用 WSL、真实 Frontier SHA-256 evaluator 与脚本 provider。自主采用、跨投影认知连续性、实际缓存命中、GLM 任务表现及净收益仍待同预算验证。有界真实实验应比较投影开关两组的实际输入、缓存读取 token、父子总成本、有效候选及分数，检查模型能否延续关键假设并越过 r7 的失败位置。C 的父子通信成本与 D 的语义连续性仍开放。

本轮验收：`node --experimental-transform-types --test tests/frontier_reasoning_projection.test.ts` 4/4 通过；WSL ExoCLI 使用 `/root/fe-lean/bin/python`、真实 `/root/frontier-engineering`，`unittest discover -s tests -p test_frontier_cognitive_adapter.py -q` 26/26 通过（64.5 秒，无跳过，含真实 SHA-256 evaluator）。实际请求测试经三个有效候选周期及一个无效候选，确认旧周期批量剥离、近期/无效后续保留，子代理私有推理只在原始 trace 中出现。回归另暴露重复 review 可能结算没有新 proposal 的空周期，已用当前周期存在 assistant 记录作为机械匹配条件修复。没有启动付费 GLM，也没有提交或推送 Git。
