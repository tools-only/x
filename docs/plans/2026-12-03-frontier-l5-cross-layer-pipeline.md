# Frontier L5 跨层编排开发方案

> 实施时按 `superpowers:executing-plans` 逐阶段执行。每阶段先锁定失败用例，再实现、验证和提交，便于单独回退和做消融对照。

**日期** 2026-12-03（Asia/Shanghai）
**状态** Frontier 阶段 1–3 已实施并通过免费功能/接线检查，真实 provider 普通 full 实验已结束：未采用 L5，未证明编排收益。CL-Bench 按用户最新决定后移，其工作区草稿不计入本次交付。自主采用与净收益尚未验证。
**目标** 让 Agent 编写的 L5 策略把已结算的公开证据转化为下一候选的工作集、工具调用和有界恢复，并能从日志追到后续行动。
**架构** TypeScript `reduce` 根据只读快照返回策略。Frontier 宿主解析到精确组件版本，执行已授权钩子，收集有界回执。Python 驱动继续负责候选循环、官方评测和总预算。
**技术栈** TypeScript、QuickJS policy worker、Node runtime、Python Frontier adapter、现有隔离 Python executor、Node test runner 与 pytest。

按 [Meta-harness 开发流程](../development-workflow.md) 使用本文件作为本次唯一变更记录。实施时在相应阶段填入提交、命令退出结果和产物。

## 问题与命题

- **实际机会。** 8K full 运行从 71.28056 到 112.48486。Agent 发布并修订了 memory，发布了声明式 L5。两者进入后续真实 provider 请求，四个候选的调用回执均为空。可执行 TS 策略的 Frontier `view.outputs` 当前为空，`domainFacts` 没有原始分数或分项。已有 `controls.precheckTools` 会检查候选，失败诊断记录在后续历史中，当前候选没有带诊断的修复机会。证据见 [8K 评分与组件轨迹](../../runs/fe-energy-glm53-flash-full-20261203-unlimited/full/history.jsonl)、[结果](../../runs/fe-energy-glm53-flash-full-20261203-unlimited/full/result.json)。
- **首个窄命题。** 当结算后的现行策略选择了一个有效 checker，且下一候选草稿第一次未通过检查时，将精确诊断交给一次局部修复。修好的候选只送官方评测一次，下一次 L5 结算能读到原诊断、修复及评测回执。相比当前丢弃草稿再开启完整候选请求的路径，应减少有用草稿的丢失与重复上下文；无可修诊断或无预算时允许直接结束该候选。
- **推翻条件。** 脚本探针出现重复提交、运行未选中组件、下一策略看不到已发生输出、同边界重复收费或旧路径变行为，即为接线失败。真实对照若修复未提高预算内结果或同等质量下总成本，保留诊断能力，暂停默认接入。成功调用次数用来定位路径。
- **范围。** Frontier 优先。分阶段交付附件中的事实与回执、作者试跑、L1/L3 前置执行、DRAFT 检查和修复、L4 条件咨询、CL-Bench 适配。截断恢复与首次复盘时机各自评估。ARC 旧策略与依赖钉死沿用现有语义，任何新增 ARC 原生分析另议。无 EnergyStorage 专用指标或策略写入宿主和通用模板。

## 设计与成本

对比只补提示、直接铺开双域管线与复用现有 Frontier 门控。只补提示不会产生回执；双域同时加三类钩子会混淆效果，且两域的提交边界不同。首批复用 Frontier precheck，先贯通「结算 → 策略 → 检查 → 修复 → 评测 → 再结算」。后续钩子用同一回执契约。除已有条件外，宿主不从自然语言猜测何时运行工具或咨询。

**契约。** 延续 `// loop-policy-ts-v1` 和原有 `use`、`evolution`。对启用能力的非 ARC 宿主增加可选字段。阶段一只开放 `stage` 和 `pipeline.precheck`，其余字段在对应实现阶段开放。旧宿主显式拒绝未实现的钩子；旧策略省略字段仍按现行规则运行。

```ts
type StageDirective = { name: string; directive: string };
type PipelineHooks = {
  precheck?: { tools: string[]; maxRepairs?: 0 | 1 };
  beforeUnit?: Array<{ kind: "tool" | "skill"; name: string }>;
  consult?: { name: string; question?: string };
};
```

- `stage.name` 最多 40 字符，`directive` 最多 300 字符，仅替换下一单元的一小段阶段提示。Frontier 保留原 `parentSelection`、`editMode`、`allowConsult`。沿用 `controls.precheckTools`，作为零修复的兼容入口。两种检查配置同时出现时明确拒绝并回报冲突，避免执行两遍。新 `precheck` 省略 `maxRepairs` 时按 1，显式 0 关闭修复。单单元至多 2 个前置项、2 个 checker、1 次咨询，均计入原有预算。
- `view.domainFacts` 由最新结算组装。Frontier 给出 `valid`、原始 `score`、原始 `bestScore`、`improved`、`pairedRatioDelta`、`noProgressStreak`、`candidateCount`、有界公开 `metrics`、`lastFailureKind`。配对运行中原始最佳分和配对排名口径分开，缺值用 `null`，不把无评测当成零分。CL 的只读视图只用公开 episode/receipt、矛盾计数和已生效 digest 状态。
- `view.outputs` 由上一已结算单元的实际回执生成。键为 `tool/<name>`、`skill/<name>`、`subagent/<name>` 或 `precheck/<name>`。值含 `unitId`、精确 `ref`、`status`、`summary`、`receiptId`，检查器额外带第一次检查和修复后检查的状态。未执行没有输出条目，预算跳过写事件。热视图最多 6 条、单条摘要 512 字符、总量 4 KiB；路由到父模型时仅给相关回执。完整有界回执留在运行日志，组件改版后旧输出仍可作历史证据，不能冒充新版本结果。
- 名字在边界一次解析为 `{kind,name,version,hash}`，执行时比对绑定与活动状态。工具须在 `use.tools.componentAllow`，skill 与其绑定工具都须在工作集中，consult 须在 `use.subagent.offer` 且宿主允许。保留层开关、试用/回退、子调用原预算、环境隔离和官方评测权。语义拦截仅由 Agent 已选择的 checker 给出，不设宿主通用质量门。
- **边界与恢复。** 策略在单元结算时读证据并生成下一单元配置。若同一次结算后的 `evolve` 发布、修订或撤下策略，在下一 `propose` 前刷新当前绑定。以 `(unitId, policy hash)` 缓存策略结果；同一评分不重复写历史、派发工具或推进试用窗。先验证域控制和精确引用，再提交策略状态。运行结果无效时给出回执并回到默认配置。工具钩子用 `unitId + policyHash + phase + componentHash` 关联同一次执行，重复边界和已有完成回执不得重发；未确定是否已发出的付费咨询标为不确定，不自动重放。策略被撤下后，下一边界解除绑定；保留已提交候选和历史证据。
- **审计与代价。** 复用 `history.jsonl` 与现有模型 trace 的 request ID。运行事件命名空间 `orchestration`，含 policy ref、unit、stage、结构化触发事实/回执引用、所选 hook、实际执行状态、修复/评测 ID、下一动作、演化是否到期及试用结论。人类可读的 `orchestration-trace.jsonl` 如需要从现有日志导出。区分策略请求、宿主执行、下一动作和结果；模型自行解释的因果关系只作为假设。没有适用钩子不增加模型往返。预检修复或咨询会增加至多一次正常请求，计失败与重试开销；优先保护下一候选提交额度。

## 实施任务与完成门槛

### 1. Frontier 结算快照、无副作用策略预览

- **文件与用例。** 修改 `packages/cognitive-harness/src/layered_orchestration_abi.d.ts`、`layered_orchestration_contract.ts`、`domain_policy.ts` 和 `integrations/frontier_engineering/runtime.ts`；在 `tests/frontier_domain_policy.test.ts` 覆盖公开字段、空指令、旧策略、无变更预览、同 pass 不重复结算和发布后立即进入下一候选。先让测试因 `domainFacts.metrics` 缺失或当前策略时序不符而失败。
- **实现。** 复用 QuickJS worker 做 `test_policy`，它用与真实结算相同的 view、解析器和域约束，返回有界 effective 预览；不提交状态、版本、试用记录，也不执行钩子。先实现可选阶段注入和 `precheck` 参数解析，再联接写盘；现行运行入口回归通过后提交。ABI 源变动时验证旧源码重新编译，既有组件版本引用继续有效。
- **验收。** 不含新字段的 ARC 策略、非 ARC `use:{}` 继承以及显式 `[]` 均维持旧结果；无权钩子明确报错。执行 `node --experimental-transform-types --test --test-concurrency=1 tests/layered_orchestration_contract.test.ts tests/domain_policy_defaults.test.ts tests/frontier_domain_policy.test.ts tests/clbench_domain_policy.test.ts`，预期 0 失败。

### 2. L1 工具试跑与 checker 修复闭环

- **文件与用例。** 修改 `integrations/frontier_engineering/runtime.ts`、`algorithm.py`；扩充 `tests/test_frontier_cognitive_adapter.py` 和 `tests/frontier_domain_policy.test.ts`。固定脚本场景：checker 拒绝草稿 → proposer 收到精确诊断并提交局部修复 → 重检通过 → 官方 evaluator 仅收到修复版 → 下一次 `reduce` 用回执切换阶段。
- **实现。** 加 `evolve.test_tool`，使用与实际 `run_tool`/precheck 相同的限时隔离 executor。明确允许受控顶层导入和字面量常量，兼容原单参数函数；不支持的顶层语句给出可修复诊断，显式保留进程、文件和网络边界。作者测试只用当前公开候选及有界指标样本。工具可由 Agent 直接发布，作者测试为按需路径。先复用官方 evaluator 之前已有的 precheck 调用，再把失败回执传给一次修复请求，绑定同一 draft hash 和 checker 版本。修复后的候选重检一次；成功只结算一份候选，失败保留旧 best，记一条拒绝单元且官方评测计数为零。终局拒绝占一个已结算搜索单元；修复不会另开候选单元。复用候选失败上限并分别记录候选尝试、结算单元、官方 evaluator 次数，避免通过预检绕过总轮数。兼容旧 `precheckTools` 计数和拒绝行为。
- **负例与验收。** 合法草稿零修复；策略未选择 checker、版本失效、试跑无副作用、工具异常、一次修复仍不通过、无额度、重入边界，以及 evaluator 带回真实反证。权限/版本错误不得把草稿错送官方 evaluator；具体 fail-closed 或试用回退沿用有效策略的阻断配置并可见。运行 Node 两个定向文件和 `PYTHONUTF8=1 python -m pytest -q tests/test_frontier_cognitive_adapter.py`（Windows PowerShell 先设置对应环境变量）。执行成功时以真实 Node runtime、脚本 HTTP provider、mock evaluator 标记为接线证据。提交该小闭环后再加入更多钩子。

首条接线探针用通用草稿和一个检查器，不读取评测器源码。脚本 provider 明确排出失败、修复与提交顺序，验证如下可观察结果。

```text
pass 1 已结算 -> 策略 A@v1 选择 checker@v1，阶段 VERIFY
unit 2 propose -> draft a；checker@v1 拒绝，receipt r1
unit 2 repair(r1, draft a) -> draft b；checker@v1 通过，receipt r2
evaluator(draft b) -> valid, score S；只执行一次
pass 2 reduce -> view.outputs["precheck/checker"] 指向 r1/r2；
                策略依据实际结果切到下一阶段
负例 -> 修复额度 0 或重检失败时，evaluator 调用次数为 0
```

### 3. L1/L3 前置执行、L4 咨询与演化节流

- **文件与用例。** 改 `runtime.ts`、`algorithm.py`、对应的 Frontier TS/Python 测试；共享 `domain_policy.ts` 只处理类型化策略及精确引用。先用测试要求前置输出出现在真实首个 proposer payload，并且下一次 `reduce` 确实读到回执；再验证禁用咨询不发 HTTP、同模型顾问结果回到父轮并实际改变下一试验。
- **实现。** 统一调用现有执行器。L1 前置接收选定父候选和已结算的公开证据。L3 若显式绑定唯一 `tool:<name>`，用一次确定性调用，回执记录 skill 与 tool 的版本；普通文本 skill 保留手动路径。互不混用：无有效绑定的 skill 不能进自动前置。L4 仅在策略返回且原 offer/permission/预算充足时执行一次；保留下一父请求额度，失败或不可用时带短回执继续主任务。复用 `everyNUnits`、`onEvents`、`maxRounds`；周期/唤醒基于实际结算，记录 due 或 skip 原因，对未接线事件给出诊断。运行成功后提交。
- **验收。** 合成通用 fixture 使用版本化 memory、一个 L1 checker、一个 tool-backed skill 和一个同模型 role，展示「前置结果或检查失败 → 调整下一阶段工作集/操作 → 有预算才咨询 → 反馈给父模型 → 重新结算」；同时包含一轮无需咨询、无额外请求。模板在 `evolve` 提供按需可读的非空示例，使用 `view.components`、真实公开 fields、一个已选 checker 和条件式咨询，不含 benchmark 名称、指标权重或候选内容。

### 4. CL-Bench 映射与恢复策略分别交付

- **CL 文件与用例。** 改 `integrations/continual_learning_bench/extension.ts`、`adapt_prompt.md`，检查 `tests/clbench_domain_policy.test.ts` 与 `tests/clbench_extension.test.ts`。在 episode 边界把已同步公开事件映射到同一回执契约，让有效 mode/stage 生效的前提与 LoopSpec 解耦。只给下一 TASK 在已同步输入后选定的 digest/tool-backed skill；遇到既有 role 与新钩子同一版本时执行一次。复用 `submit_response` 原 checker 路径执行未提交草稿，修复仍由 Agent 发起，失败时只回诊断、保持 pending 边界、避免重复提交；真正提交后的环境回执不可重写。保留 ADAPT consult 禁止、TASK 的已有权限和 CL 公开信息边界。CL 自动咨询另设接入门槛，只有在 TASK 宿主能取得选定模型、统一计入父子预算并取消子调用时才开放。用脚本确认下一 TASK 看到 digest、失败诊断与阶段，以及矛盾/节流确实改变 ADAPT 调度。按窗口先上线 digest+mode，再单独启用草稿修复。
- **截断恢复文件与用例。** 单独改 `integrations/frontier_engineering/runtime.ts` 和已有 `test_length_recovery...`。固定匹配请求，比较当前恢复与最小可见交接（当前公开反馈、已有决策和动作回执）。如仍缺关键信息，再对比有界、明确标为未验证的推理片段。把 `reasoning_content` 发送与 provider 是否利用分别测量。保留允许空变更的语义、一次恢复机会与原预算。恢复和首轮 `evolve` 的触发时机分开评估，后者先比较 baseline 后与首候选后两种条件。

## 运行前实验协议

1. **免费探针。** 阶段一使用 Windows 类型与契约测试。Frontier 接线使用 WSL ExoCLI、实际 Node runtime、脚本 HTTP provider 和 mock scorer，核对 provider payload、精确 ref、真实 checker 回执、官方 evaluator 的 mock 调用次数与下一候选行为。CL 用 Pi hook fixture 和可用的脚本 smoke。零真实 provider 请求。门槛为预设正反例全数符合语义，零重复提交、零预算越界。
2. **机制对照，待预算授权。** 同一已结算前缀、同一份 Agent 产出的组件、同模型、同起点、同提示和权限，仅切换策略的管线执行。保留现行可执行 L5 作为主要对照，避免把整个 L5 层和管线实现混同。以 `l1_l4` 作为第二个问题的整层消融，提交计划中固定比较目的。冻结同一 runner/evaluator、网关和模型设置，优先沿用本次的 GLM 与 32K/1200 秒。预拟探索预算为每臂 4 个结算单元、1800 秒墙钟、父子模型请求合计最多 16 次，并采用相同失败停止规则。一对最多 32 次，确认实验另行授权预算。先一对确认有判别力，再做每题至少三对独立运行，AB/BA 交替、串行；EnergyStorage 与一个未用于设计的稳定质量类任务，原样报告采样不可完全对齐的限制。
3. **自主采用，独立证据。** 去掉预设策略和指定调用顺序，在普通 full 运行中核对 Agent 自主选中机会、编写、验证、发布、执行、消费结果并据反馈修订或合理关闭。组件来源、试跑权限、阶段边界及每次合理不使用都保留。预设策略有实际触发只支持机制可达，不能计作自主创作。
4. **判定与成本。** 主指标是固定墙钟/总请求下的最佳有效原始分及有效候选率，辅助看达到预注册分数阈值的父子总 token 与墙钟。建议保留门槛为配对结果中位数满足之一：分数不低于对照的 98%、已报告总 token 至少少 10%，且墙钟不增加；或分数至少提高 2%、总 token 和墙钟各不增加超过 5%。以缺测用量和不确定性做敏感性判断，不满足阈值、上下文变长而未替代已有工作或试跑回合过多则继续实验或撤下。不得以 hook 调用、组件数量、报告覆盖率替代收益。

## 实施与验证记录

| 证据层级 | 当前状态 | 实施后填写 |
| --- | --- | --- |
| 功能正确 | Frontier 定向通过 | Windows：14 项 Node 契约/域策略测试；36 项 Python 通过，4 项平台跳过；tsc、核心边界检查及 diff 检查通过。CL 不在本次验收范围。 |
| 全链路可达 | 脚本情境通过 | WSL ExoCLI：4 项真实 Node/bwrap/脚本 HTTP probe；1 项真实 Python driver→Node→bwrap→mock evaluator→下一策略测试。通过修复版本评分一次，原拒绝/重检回执均保留；无真实 provider 采用结论。 |
| 自主采用 | 本次未采用 L5 | AZ / GLM-5.3-flash：自主发布 memory 和 tool，后续 proposer 收到两者；tool 无调用，未发布 orchestration，管线事件为 0。不能计作跨层管线自主采用。 |
| 净收益 | 未证实 | 新 32K 最佳分较旧 32K +1.00%，已报告 token +4.96%，均只完成 2/4 个候选；历史独立样本、失败用量缺测，不支持因果收益或预设保留门槛结论。 |

每阶段执行相关上表定向命令，并在共享边界或 host 变动时运行 `node node_modules/typescript/bin/tsc -p tsconfig.harness.json` 与 `node tools/check_core_boundaries.mjs`。检查 `git diff --check`。记录具体环境、脚本 provider 与真实 evaluator 的区别，失败/取消/未知用量和协议偏离。确认入口回归后独立提交各阶段；回退策略层时保留官方评分历史和既有组件版本。

### Frontier 实施记录与当前真实实验

- 用户最新决定：CL-Bench 后移，优先 Frontier 真实实验。已有 CL 草稿保留在工作区，暂不提交或用于本次运行。截断恢复和首次 evolve 时机不额外调整。
- 分支 `codex/l5-cross-layer-pipeline`，基于 `5b66a4c`。保留此前的无限请求支持，本次真实运行继续设 `max_model_calls=null`；四个原 EnergyStorage 启动脚本不纳入提交。
- 真实隔离执行器共用于 `run_tool`、作者 `test_tool`、前置工具及 checker，支持受控计算模块导入和字面量常量。WSL 冷启动证明原 2 秒域编译上限会失败，故非 ARC 域编译入口给 10 秒启动窗口；ARC 缺省及 QuickJS 执行限制不变。
- 免费命令已执行：`node --experimental-transform-types --test --test-concurrency=1 tests/layered_orchestration_contract.test.ts tests/domain_policy_defaults.test.ts tests/frontier_domain_policy.test.ts`（14/14）；`python -m pytest -q tests/test_frontier_cognitive_adapter.py tests/test_frontier_pipeline.py`（36 通过、4 平台跳过）；WSL `node --experimental-transform-types --test --test-concurrency=1 tests/frontier_pipeline.test.ts`（4/4）；`PYTHONPATH=. python3 tests/test_frontier_pipeline.py`（1/1）；`tsc -p tsconfig.harness.json`、`node tools/check_core_boundaries.mjs`、`git diff --check`（退出 0）。
- 本次用户已授权真实 Frontier 验证，沿用无全局模型请求上限。首跑使用 GLM-5.3-flash / AZ、32K 输出、1200 秒请求超时、temperature 0.7、无传输重试、4 个候选单元、1800 秒总墙钟；父子与失败调用均计费统计。新启动器 `tools/run_frontier_pipeline_experiment.py` 将 Frontier 和共享核心源码冻结进运行目录再启动，不预置组件或指定 Agent 调用顺序。
- 独立只读审阅未发现普通 full 启动阻断项；发现 `stage_shift` 唤醒漏接，已补齐阶段比较并以专门驱动测试通过。3 项 cadence/checker 定向测试退出 0。
- 首次启动未进入 provider：WSL Git 无法解析 Windows worktree 的绝对 gitdir；已在启动器把 gitdir 转换到挂载路径。保留原空启动目录作为失败证据。`-r1` 使用系统 Python 时缺少 hydra，启动前即退出且无模型请求；已改用上一轮的 `/root/fe-lean/bin/python`，启动器增加解释器预检和显式 `--output` 参数。实际运行 `runs/fe-energy-glm53-flash-full-20261203-l5-pipeline-r2`，不覆盖运行历史。
- 真实实验启动：`wsl -d ExoCLI -- /root/fe-lean/bin/python tools/run_frontier_pipeline_experiment.py --output runs/fe-energy-glm53-flash-full-20261203-l5-pipeline-r2`。基线有效分 71.28056205398363；运行源码与全部源文件 hash 见运行目录 `source/` 和 `manifest.json`。
- 固定历史参考为上一 32K full：106.30347496389302、2 个候选、7 次模型调用、133534 总 token、1801.72 秒；8K 的 112.48486 只作额外历史参考。新跑与历史跑是独立采样，首先检查自主采用及结果，不能单独识别 pipeline 的因果收益。若未选择可执行策略/钩子，如实记录对应断点，不把分数上涨归为编排收益。

### 真实运行结果（Frontier / AZ / GLM-5.3-flash）

运行已正常退出，返回码 0。结果与原始 trace 均保留在 [实验目录](../../runs/fe-energy-glm53-flash-full-20261203-l5-pipeline-r2/manifest.json)，结构化比较见 [analysis.json](../../runs/fe-energy-glm53-flash-full-20261203-l5-pipeline-r2/analysis.json)。冻结源码 commit 为 `7c32aa7`，运行入口记录解释器 `/root/fe-lean/bin/python`。全部 35 个快照源文件与 manifest hash 匹配；实际起始候选与两个历史参考的 SHA-256 均为 `fae9f81e7465a2def7010cdaaa90fdc87a0f5d51ec2d4b3cc7d3dfc3910d6a32`。

| 运行 | 最佳有效原始分 | 新候选完成 | 模型请求 | 已报告总 token | 墙钟秒 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 旧 8K full（不同输出配置） | 112.48486361809933 | 4/4 | 13 | 176582 | 1271.64 |
| 旧 32K full（主要历史参考） | 106.30347496389302 | 2/4 | 7 | 133534 | 1801.72 |
| 新管线 32K full | 107.36915091718528 | 2/4 | 5 | 140155 | 1801.22 |

- 候选分数为 `71.28056205398363 → 90.00800777360861 → 107.36915091718528`，三次均有效（含基线），官方 evaluator 调用 3 次；未出现 checker 拒绝/修复，也没有工具、skill 或 child consult 调用。终止原因 `wall_budget_exhausted`，`completed=false`，并非模型请求上限。
- 第一次基线后复盘用了 615.632 秒、42373 token，返回空 changes；第二次复盘用了 331.704 秒、32389 token，自主发布 L2 `charging_landscape@v1` 和 L1 `stage_times@v1`。下一 proposer 的实际 payload 暴露两组件，memory 内容进入上下文；没有 tool 调用回执或执行结果，不能把发布/曝光算作工具使用。
- 第三次复盘在剩余墙钟 163.453 秒处超时，没有响应/usage，且未发布修订。成功响应报告 45725 prompt token、94430 completion token，其中 92194 为 reasoning（已包含于 completion，不能再相加）。已报告复盘成本 74762 token，候选请求成本 65393 token；失败片段用量未知。历史参考也有失败调用缺测，所以表中均为“已报告”，不当作完整计费总量。
- Agent memory 与 tool 把 `time_score` 截到 1、由此推定综合分约 100 的上限；真实第二候选回执却为 `time_score=1.1474017059720723`、综合分 107.36915。该假设已被公开回执反驳，但最终复盘超时，产物未修订。第二候选自己的 decision 把上限当待验证假设，不能据此说它盲从 memory；工具未调用，也无工具计算收益证据。
- 采用断点：普通 full 并未创作 L5，没有 policy 选择、hook 执行或消费结果的真实链路。免费受控探针证明功能/接线，不能替代这里缺失的自主采用。分数 +1.00% 不可归为 L5 的贡献，且已报告 token 增加 4.96%，本轮没有达到任何净收益证明。
- 后续优先采用独立单因素对照：比较“基线后立即 evolve”与“首个新候选评分后首次 evolve”，其他设置不变，检验能否把空复盘消耗的预算用于更多有效候选。该实验与 L5 执行机制分开，未在本次末尾自动启动新付费运行。

### 反馈后的效率配置（尚未启动新的付费运行）

用户指出 30 分钟只完成两轮。已依照真实 trace 定位：两次成功复盘 947.336 秒，末次复盘超时 163.453 秒；两次候选生成共 683.250 秒，已知输出 94430 token 中 reasoning 为 92194（97.63%）。评测只有三次且单次约 0.3 秒，主要延迟不在 evaluator 或本地 hook 执行。

为便于单独配置复盘，驱动新增三个可选 operator 参数：`evolution_start_after`（默认 0，保持旧行为）、`evolution_max_tokens` 和 `evolution_reasoning_effort`（缺省继承 llm）。现有 `evolution_timeout` 继续表示每次复盘模型请求超时，不改变其语义。

启动器默认 `--profile throughput`，旧对照可显式指定 `--profile matched`：

| 参数 | matched（刚完成运行） | throughput（待真实验证） |
| --- | --- | --- |
| 首次复盘 | 基线之后 | 至少一个新候选评分后 |
| proposer max_tokens / reasoning_effort | 32768 / provider 默认 | 8192 / low |
| evolve max_tokens / reasoning_effort | 32768 / provider 默认 | 4096 / low |
| proposer / evolve 单请求超时 | 1200 / 1200 秒 | 180 / 90 秒 |
| 全局请求数 / 墙钟 / 新候选目标 | 无上限 / 1800 秒 / 4 | 无上限 / 1800 秒 / 4 |

这是一套实用效率配置，同时改变时机与生成预算，不能称为隔离 L5 的单因素对照，也尚无真实质量或速度结论。回归测试先观察到基线依然触发复盘（pass 1、2，失败），实现后只在 pass 2 触发；同时验证复盘独立 token/effort/timeout 覆盖、不修改 proposer 配置、无全局请求上限及完成候选目标。CL-Bench 继续后移。完整 Frontier Python 回归为 38 passed / 4 平台跳过；核心边界检查、启动器 py_compile 与 diff 检查通过。

### 2026-12-04：Frontier 复盘输入去重与轮次隔离（P0-1/2/3、P1-1）

**问题与命题。** 用户要求落实四项输入优化。复核真实 trace：首次 evolve system 9902 字符；三次复盘（实际请求序号 1/3/5）的旧 reasoning 分别为 0/88179/139079 字符，最后一次输入估算为 68262 token。输入重复与传输膨胀属实；“60%–70% 低价值”“零信息损失”“缓存可达 70%”“15–45 秒”均不是现有证据能保证的结论。provider 报告的 prompt token 与宿主估算不同，旧 reasoning 是否被计费或利用不能仅由字段长度推断。

**窄命题与生命周期。** 新复盘只收到一次任务头、完整行的公开轨迹、最新例外详情、当前组件与简短上次结果；同一未结束复盘中的动作/工具/咨询回执保留，已结束轮次不携带隐藏思考。原始文档、长 decision、完整动作回执和协议说明通过 `read_context` 按需恢复。这样替代反复传输说明书、旧思考和多份相同评分；不新增模型摘要调用、worker 或必填总结。没有需要恢复的细节时无额外请求；任务结束后热上下文退休，canonical history/trace 留作证据。

**实现与完整性。** `context.py` 按解析后的路径与文本去重；有主文档才移出同名语言镜像，独有语言文档保留。propose 保留原技术文档预算，evolve 使用最多 3000 字符的抽取头，所有获准公开原文均可分页读取。compact JSONL 保留 scalar metrics、候选/最佳分、200 字符历史 decision、失败诊断及变更 refs；当前 decision/完整诊断只在最新详情出现。轨迹按完整 JSON 行限长，优先保留最新、最近失败、最佳与基线。旧 usage、完整路径及重复 settlement/loop 不进入热轨迹。固定 system+任务位于前缀；动态策略、作者 prompt、工作集和预算进入末尾 user。保留最小非空 L5 模板，完整 ABI/carrier 示例在 `guide/components`、`guide/orchestration` 按需提供。分层权限、精确版本、预算、同模型咨询和官方 evaluator 均沿用原边界。

**否定用例与免费验证。** 覆盖翻译只有单份、镜像含独有细节可恢复、长文档、原始历史大于 8K、完整 JSON 行、旧反证保留、同轮动作 reasoning/回执可达、新轮清理、动态反馈/组件变化时前缀逐字相同、最新 metrics 只出现一次、能力开关和既有 checker/consult/发布回归。新增测试先观察到模块缺失和 system 大于 3000 的失败，再实现。实际 provider 的 cache、latency、采用和净收益继续未验证，未启动新付费运行。

**离线回放实测。** 使用历史 EnergyStorage full 臂的公开分数轨迹、实际 Node 请求组装和本地脚本 HTTP 服务，回放请求 1/3/5。可见输入字符分别为 36,684 → 6,637（−81.9%）、44,706 → 8,169（−81.7%）、51,107 → 12,503（−75.5%）；system 由 9,902 降至 2,963 字符，复盘任务头为 1,960 字符。跨结算轮的旧 reasoning 从 0/88,179/139,079 降为 0/0/0，三次静态前缀逐字一致。见 [回放测量](../../runs/fe-context-replay-20261204/measurement.json)。功能和脚本链路已核实；同一 pass 的 `continue:true` 仍携带当前动作回执，结束或进入新 pass 后清理。没有新增付费请求，真实 token、缓存命中、耗时、关键证据的自主恢复与使用、得分和端到端净收益均待验证。下一步用相同模型、推理配置和候选/时间预算对照 `72f9675`，分别比较请求成本和时延、评分与关键反证是否影响后续行动。

### 2026-12-04：复盘空转与组件发布恢复（context-v4）

**问题与命题。** [真实 context-v3](../../runs/fe-energy-glm53-flash-full-20261204-context-v3/full/result.json) 在 AZ `glm-5.3-flash` 上完成 4 个候选，最佳 115.6921，总耗时 1341.1 秒，已报告 148616 tokens。9 次复盘请求累计 730.8 秒，3 次返回 `length`。其中一次复盘提交缺省层级的 memory 和 tool，tool 被错当成 L3 后整批回滚。前两项改动分别检验：合法缺省层级可以发布，非法组合可在同一轮修正；推迟首次复盘并降低复盘生成预算，可以减少复盘总耗时和截断，同时完成候选目标。

**设计与实际入口。** Frontier 按 kind 分配缺省层级，tool 为 L1、subagent 为 L4、orchestration 为 L5，其余沿用 L3。显式层级和当前臂的权限继续校验。批次暂存失败即回滚；runtime 在 `model-trace.jsonl` 写入 `publication_rejected`，有本轮回合、请求和墙钟余量时，将变更序号、组件、提交层级和允许层级回给同一复盘，允许一次低推理修正；预算不足或修正仍失败时由现有失败路径结算，继续下一候选。成功提交进入原有版本装配与下一步反馈。合法批次不增加模型请求。事件驱动默认复盘和 L5 扩展留待独立实验。

**运行协议。** 可用固定源码的 `tools/run_frontier_pipeline_experiment.py --profile context-v4` 或本地 v4 启动器。仍使用 Frontier WSL 虚拟环境、同一任务和模型、4 个新候选、1800 秒、无全局请求上限、候选 8192 tokens 和 provider 默认推理档。首次复盘在第一个候选评分后，复盘 4096 tokens / low。以 context-v3 为探索性参考，观察是否完成四个候选、最佳分数差、复盘总耗时、截断次数和真实使用回执。一次复跑不能分别归因于复盘时机、生成配置或发布修复。L5 的因果收益另用匹配配置的 `l1_l4` 重复对照；普通 full 运行仅观察策略是否在后续轮调度具体组件版本和消费回执，无采用时保留漏斗证据。

**验证。** Windows 本地脚本 provider 先复现 L3 拒绝，修改后验证两次模型请求内原子发布 memory 与 L1 tool，修正请求发出时没有部分版本；预算不足的显式非法层级和第二项非法回滚继续通过。Frontier Python 43 通过、3 跳过。WSL ExoCLI Node pipeline 6 项通过，覆盖 checker、consult 与回执接线。类型、核心边界及启动器语法检查通过。本次功能与脚本链路已验证；新配置的真实采用、耗时与净收益尚待运行。真实 provider 的父子使用成本和压缩后的连续性仍关联 [延后研究 §C/§D](../deferred-research-todos.md)。

### 2026-12-04：有新评分才重复复盘

**观察与命题。** [context-v4 模型轨迹](../../runs/fe-energy-glm53-flash-full-20261204-context-v4/full/harness/model-trace.jsonl) 在同一评分后出现连续 20 次 `changes:[], continue:true`。这些请求已报告 168458 tokens、336.4 秒，期间没有新候选评分。模型的 decision 已写明需要先评估下一候选，但宿主只采纳了 continue。窄命题是空批次结算与每份评分两轮上限能归还候选生成时间，同时保留发布、工具核验及短决策供下一步使用。

**边界与反馈。** 驱动拥有单份评分的复盘上限 2，L5 可用 `maxRounds` 收紧或设为 0；整场请求、候选和墙钟限额各自独立。成功发布且确实还有轮次、请求和墙钟余量时，模型可以要求一次续轮。空批次结算，已结束的复盘转录清理；最后一条短决策直接进入下一次候选输入，完整回执仍可按历史引用读取。现有回合内动作和发布修正沿用原预算。日志的 `continuation_stop` 记录 `no_changes`、`round_limit`、`model_finished` 或 `budget`，用于核对下一次请求是否进入候选生成。下一份评分产生后，新证据才进入下一次复盘。

**验证与对照。** 驱动用例重现空批次发起第二轮，并覆盖无全局请求上限、策略上限 0/1/5。脚本 provider 覆盖非空续轮时回执可达、空批次后决策交给 proposer、宿主封顶后已发布版本仍可用、复盘转录清理。Windows Frontier Python 44 项通过、3 项跳过，WSL ExoCLI pipeline 6 项通过，类型和核心边界通过。下一次真实 full 用相同 `context-v4` 参数与独立输出目录，比较完成的候选数、最佳分、复盘总秒数、请求和报告 token；空批次后仍出现同一评分复盘、两轮后未推进候选或决策丢失，都推翻该机制的预期。真实 provider 的速度、采用及净收益须另验证，与 [延后研究 §C/§D](../deferred-research-todos.md) 的通信成本和上下文连续性相关。

**context-v5 真实运行结果。** AZ / `glm-5.3-flash` 的 [冻结源码运行](../../runs/fe-energy-glm53-flash-full-20261204-context-v5/full/result.json) 完成 4/4 候选，最佳 110.9420，663.0 秒，17 次模型请求、101373 已报告 tokens；context-v4 为 3/4、103.6691、1800.6 秒、70 次、713704 tokens。真实回执记录到第 3 个评分后的第二轮 `continuation_stop=no_changes`，之后出现第 4 个候选评分。两个样本有运行重叠和 provider 波动，这些结果表明退出在本样本中到达了真实链路，差值不作为可重复的净收益归因。

### 2026-12-04：发布预检逐项返回整批诊断

**真实断点与命题。** [context-v5 请求轨迹](../../runs/fe-energy-glm53-flash-full-20261204-context-v5/full/harness/model-trace.jsonl) 中，同一批次的首次失败是 `memory/headroom-evidence` 名称非法；修正提交才报告第 3 项 `prompt/next_candidate_hypothesis` 不存在、不能 revise。唯一修正机会耗尽，整批没有发布。窄命题是将可独立定位的问题一次返回，有机会在原请求预算内完成发布，不新增常规模型往返或改变候选策略。

**实现与回路。** Frontier 沿用同一个暂存事务按提交顺序尝试每项变更。通过的暂存项对同批后续项可见，失败项带序号和组件名进入诊断，其他项继续检查。有任何拒绝项时丢弃整个暂存批次，把诊断写入原 `publication_rejected` 并在预算允许时放进同一轮唯一一次修正请求。合法批次一次提交，保留版本、层级和激活边界；失败重试仍使用现有复盘超时和回合限制。宿主不推断 `add` 或 `revise`，模型基于错误回执决定修正或放弃。

**验证与观察。** 使用本地脚本 provider 重现同批名称错误、非法显式层级及缺失修订目标。验收要求第二次请求收到三个诊断，同一批次内先 add 再 revise 的合法项不报错，而且修正请求发出前没有版本泄漏，重交后版本只按提交顺序发布一次。用既有用例验证低预算、禁用层和非法第二项的原子回滚。Windows Frontier Python 44 项通过、3 项跳过；WSL ExoCLI pipeline 6 项通过；类型及核心边界通过。后续真实 full 观察被拒后的同轮修复、下一候选是否看见组件以及父子总成本；没有真实修复样本时保持自主采用和净收益未验证。组件实际使用及 [延后研究 §C/§D](../deferred-research-todos.md) 的成本和连续性维持开放。

## 交付决定与后续

首个可交付里程碑为任务 1–2：Frontier 的 **公开事实 → Agent 策略 → L1 checker → 一次局部修复 → 官方评分 → 下一策略**。达到脚本接线门槛后才接入前置执行和咨询。共享 ABI 稳定并证明 Frontier 单元有用后再迁移 CL 边界。旧 32K 仅作历史参考，本次真实 full 为自主采用与运行结果探针，两者均不进入 matched-prefix 机制对照或确认性净收益统计。CL-Bench 按用户要求后移，保留两份未提交草稿。

[延后研究 §A/§C/§D](../deferred-research-todos.md) 的宿主边界、父子通信成本和真实 provider 输入连续性与本方案直接相关，继续保持开放。局部功能通过时只在此记录实际证据，后续真实对照通过再更新相应待办状态。
