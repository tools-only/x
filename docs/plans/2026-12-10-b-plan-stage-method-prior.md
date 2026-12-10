# Meta-harness 变更记录：计划阶段 + 方法先验 + L5 回放闸门（Plan B）

日期：2026-12-10。状态：实现 + 真实 provider 单请求探针（采用侧初测，收益未验证）。
按 [开发流程](../development-workflow.md) 使用。本文只记录 Plan B；Plan A（发布元数据门禁、组件普查、演化纪律行）由另一 session 在 d9e28aa 提交。

## 问题与命题

- 真实失败/机会及材料：`docs/plans/2026-12-06-task-coupled-self-evolution.md` 的真实运行审计 —— 候选分数 19.08→57.50 而 `components_used` 为空（搭便车）；`docs/plans/2026-12-09-workflow-v0-behavioral-probe.md` 的探针 —— 只发布 tool/memory/skill，没有任何 workflow 编辑，L5 从未被使用。对照 harness2：其 harness 树（技能+脚本）与方法由同一份可执行控制流承载，采纳前有探测；我们这里"方法"只存在于提示词段落里，L5 编排不是方法载体，任务与方法之间没有连接点。
- 窄命题：当证据库没有可用假设或进度停滞时，由 L5 控制流自己决定进入计划阶段，并把领域无关的方法契约作为一次 L4 技能挂载到该阶段；被编辑的 workflow 在有固定回放集的部署中必须先通过回放才能接管循环。此时计划质量进入下一轮行动，而非停留在事后复盘文字。
- 减少的负担：父模型不再需要自己判断"该不该规划"（内核按世界状态判定）；方法不再靠常驻提示反复付费（仅在计划条件成立时挂载）；workflow 编辑不再只靠事后观察决定去留。
- 适用条件、合理不使用条件与推翻条件：适用 = 证据中没有未验证假设，或 `no_progress_streak>=1`。合理不使用 = 已有假设且仍在推进（计划阶段不触发，方法技能不匹配，零常驻成本）。推翻 = 计划阶段动作数与耗时上升而候选有效率、子指标或分数无改善；或方法技能持续被挂载却从不被引用/改变行动。
- 范围及非目标：只做 B1（计划阶段）、B1'（方法先验种子）、B2（演化提示的 L5 优先行）、B3（发布前回放闸门）。不新增 workflow 原语、不新增 schema、不改 settle 判定、不实现打分盲化断言与跨任务重验证（见 backlog）。

## 设计与成本

- 选择与取舍：计划阶段复用**同一次** `ctx.step`（条件参数 `instruction`/`effort`），不新增第二次 step —— `solveStep` 返回 `ok:false` 会中止整轮（`host_serve.ts` 内 workflow 结果处理），额外 step 会把"计划失败"变成新的整轮失败源。方法以 L4 技能承载而非写进编排源码，因为技能可被 agent `reflect_component` 修订/退役，且注入只有一次；编排源码改动需要回放。种子走 `store.reflect` 而非 `gate.publish`，让它作为固定先验立即生效，不进入 probation 队列。
- 生命周期：计划条件（世界状态）→ 内核决定 → 技能挂载进该次 step → 模型的 `EXPECTING:` 行进入下一次行动 → 结算把结果与预期对照 → 演化环节决定保留/修订/退役方法技能或 workflow。失败路径：技能被退役或改坏 → `store.current` 存在即不再重播种子；workflow 回放不通过 → 发布被拒并记录 `workflow_trial` 事件。
- 首次获益路径：首次机会出现在任何尚无未验证假设的单元（首轮即命中）。父决策新增为零；合并 = 计划内容进入原本就有的首次 step。
- 新增与移除：新增 1 个 workflow 配置键（`planWhenHypothesesBelow`，默认 1，可被 workflow 补丁调整）、1 个可选内核开关 `seedMethodSkill`（host_serve 默认开、直接调用内核的调用方默认关）、1 个 L4 技能（约 1KB，仅在计划条件成立时注入）、演化提示 2 行。移除：无。
- 权限/版本/环境边界：种子受 `allowedCarriers`（skill）与 `allowedLayers`（L4）双重约束；`when` 表达式经 `validateWhenExpr` 校验；回放闸门只在 `workflowTrial` 配置时生效（当前 serve 路径未配置，因此线上行为不变）。
- 放弃与恢复：方法技能可被 `retire`/`revise`，退役后不再重播；workflow 候选被回放拒绝即不发布，`workflow_trial` 事件保留证据用于后续判定。

## 运行前实验协议

- 目标证据层级：功能正确 + 全链路可达（已完成）；自主采用与净收益（未验证）。
- 主要变量与比较器：B1'/B2/B3 全开 vs `seed_method_skill:false` + 默认 workflow（同模型、同任务、同初态）。
- 模型/provider/推理配置、任务和初态：待定（真实 provider，需授权预算）。
- 独立样本与运行顺序：同一任务集，交错顺序，至少 3 组配对。
- 总预算与停止规则：按会话预算；父+子计算、挂钟、管理轮分别计。
- 主要指标与判定标准：候选有效率、主分、子指标、动作数、挂钟；方法技能 shown→invoked→changed_action；workflow 编辑通过回放的比例。
- 负例：计划条件不成立时的零成本（已由测试固定）；方法技能被挂载但未被引用；回放不可用时应明确不使用。
- 遥测及材料：`publication`/`component_exposure`/`component_read`/`bound_use`/`workflow_trial` 事件已有；缺 planned-step 计数与 EXPECTING 行回收（下一步补）。

## 实现与验证

- 改动入口及实际行为：`packages/cognitive-harness/src/kernel/workflow_runtime.ts`（配置键 + 计划阶段条件参数）、`method_skill.ts`（幂等方法先验）、`kernel_runtime.ts`（`seedMethodSkill` 选项与种子发布事件、`publish` 的 workflow 回放闸门）、`host_serve.ts`（`seed_method_skill` 默认开、演化提示的 L5 优先行）。
- 功能/相关回归检查：`tests/kernel_workflow_runtime.test.ts` 13/13（含 4 个新增：种子幂等与悬挂条件、计划阶段只在空证据/停滞时触发、发布前回放接受/拒绝、serve 路径首轮提示必须含内核构造期写入的 method_loop 且 `seed_method_skill:false` 时不含）；`kernel_host_serve_resilience`、`kernel_toy_e2e`、`domain_adapters`、`clbench_domain_policy`、`kernel_context_compiler`、`kernel_evolution_gate` 合计 102/102。该回归测试已用修复前版本验证会失败（AssertionError: a component the kernel writes at construction must reach the first prompt），非事后补写的空测试。
- 机会漏斗与断点：计划阶段机会 = 每个单元首个 step。真实 provider 探针（`tools/plan_stage_probe.mjs`，产物 `D:/layered-harness/runs/plan-b-probe2`）：6 次 propose（az/deepseek-v4.1-flash，3× seeded / 3× baseline）中计划指令 6/6 进入提示；方法技能 3/3 在 seeded 臂挂载、0/3 在 baseline 臂；`EXPECTING:` 行 6/6 出现在模型回复中。未测：真实多轮运行中该条件命中率、方法技能 after-injection 的被引用率（本轮无 tool 调用，`bound_uses` 为空，属合理不使用——初态无证据可查）。
- 语义与连续性：计划契约要求模型输出 `EXPECTING:` 行，真实 provider 6/6 输出（例："EXPECTING: submission accepted and feedback reveals the real input/output contract"）；该行尚未被结构化抓取进结算/演化载荷（下一因素）。
- 成本与任务结果：单请求探针成本不可比但方向一致 —— seeded 臂 token 6837/2410/4732（prompt，含方法正文约 1KB 与一次额外往返）对 baseline 3963/4004/1908；挂钟 9.0–25.8s 对 11.6–22.2s。这是**每单元首个 step** 的成本，且仅当计划条件成立时产生；多轮运行总成本未测。
- 协议偏离：原计划的"额外一次 plan step"因整轮中止约束改为同一次 step 的条件参数；种子幂等判断由 `lineageFor` 改为 `current`（前者只记失败谱系，测试暴露）。

| 证据层级 | 状态 | Provider / environment | 产物及结论边界 |
| --- | --- | --- | --- |
| 功能正确 | 已验证 | 本地 mock / scripted provider | 3 个新测试 + 89 个内核回归通过 |
| 全链路可达 | 已验证（代码路径） | host_serve → kernel → workflow | `seed_method_skill` 默认开，serve 路径注入路径已接线；真实运行未观测 |
| 自主采用 | 部分（注入已实证，使用未验证） | az / deepseek-v4.1-flash，`D:/layered-harness/runs/plan-b-probe2` | 方法技能在 seeded 臂 3/3 注入提示、baseline 臂 0/3；无 bound_use（该轮无工具调用，属合理不使用）；EXPECTING 6/6 |
| 净收益 | 未验证 | 待真实 provider | 需要配对比较（全开 vs 关） |

## 交付决定

- 已支持和未支持的声明：支持"计划阶段与方法先验按世界状态条件挂载、种子幂等、workflow 编辑在配置回放集时先探后发"（功能/接线）；不支持任何采用率或收益声明。
- 决定与依据：保留为实验状态，合入前先跑一次真实 provider 的短程对照。
- 剩余验证与下一可证伪检查：多轮真实运行中记录 planned-step 次数、方法技能注入次数与 after-injection 使用率，并把 `EXPECTING:` 行结构化并入 evolve 载荷；若计划阶段只增加动作数/每单元 1–3k prompt token 而无子指标改善，则回退 `planWhenHypothesesBelow` 为 null。
- 探针复现：`COGNITIVE_MODEL_API_KEY=<key> node --experimental-transform-types tools/plan_stage_probe.mjs <artifact-dir> <api-base> <model> [--no-seed] [--trial=N]`
- 顺带修复（同一提交）：`host_serve` 的 `live` 快照原先在内核构造前取得，导致内核在构造期写入的方法先验对 `visible`/active panel 不可见 —— 真实探针首轮暴露（种子已发布但提示中没有正文），已把快照移到 `createSelfEvolutionSystem` 之后。
- 关联 backlog：`docs/deferred-research-todos.md`（打分盲化断言、库条目跨任务重验证、单元身份断言未实现）。
