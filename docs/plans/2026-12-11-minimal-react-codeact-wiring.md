# Meta-harness 变更记录：决策点单槽方法 + 发布即可达（ReAct–CodeAct 最小接线）

日期：2026-12-11（Asia/Shanghai）。状态：实现 + 免费检查（功能/接线已验；自主采用与净收益未验）。
按 [开发流程](../development-workflow.md) 使用。承接 `2026-12-10-b-plan-stage-method-prior.md`（那里只做了"计划阶段 + 方法先验 + 回放闸门"），本文只补它的三个断点。

## 问题与命题

- 真实失败/机会及材料：
  - 断点 A（方法双真值）：默认 workflow 的计划指令把方法写死成提示词段落（`workflow_runtime.ts` 的 plan step instruction），同时 `method_skill.ts` 的 `METHOD_SKILL_WHEN` 手抄同一条件 `hypotheses<1 || no_progress>=1`，`WORKFLOW_CONFIG.planWhenHypothesesBelow=1` 又是第三份。改写方法只能整段重写 workflow，而重写要过回放闸门（`kernel_runtime.ts` publish 的 workflowTrial 分支）——成本远高于改写一段方法文本。
  - 断点 B（发布≠可达）：`matchesWhen(when)` 缺省返回 false（`world_state.ts`），因此一个按 L4 发布、只想"在计划阶段起作用"的方法组件，只要作者没自己写 when 就永不挂载，只出现在索引里；而 when 词表只有机械计数，无法表达"在计划阶段"。
  - 断点 C（CodeAct 回执缺产物与权限）：`runConsultSlice` 的一次性 python 探针在 `mkdtemp` 内执行、结束即删，父循环只拿到结论却拿不到产生结论的程序；收尾提示要求子代理给"final verdict"，越过了"子代理不做宣告、父做决定"的边界。
- 窄命题：把方法文本收敛为一个可补丁的 workflow 配置槽，把"发布 L4 方法"绑定到计划阶段（无需作者写 when），并在计划阶段的同一决策点并列"隔离研究委派"与"控制流编辑"两条入口时，agent 在不重写 workflow 的情况下就能替换计划方法，且新发布的方法在下一个决策点必然被挂载而非停留在索引里。
- 减少的负担：父模型不再需要（a）为改一句方法而重写整份 workflow 候选（含回放成本），（b）为让方法生效手写一条与 workflow 条件对齐的 when，（c）在 afterSettle 才想起可以改控制流。管理往返与常驻预算零增长（不新增 step，不新增门禁）。
- 适用条件、合理不使用条件与推翻条件：适用 = 计划条件成立（无可用假设或 `no_progress>=1`）。合理不使用 = 已有活假设且在推进（计划阶段不触发；L4 方法不注入，零成本）；方法已足够时的零次 workflow_patch 属正常。推翻 = 计划阶段成本上升而候选有效率/分数无改善；或 L4 方法组件持续被挂载却从不改变行动；或 decision entries 在真实轨迹中被证明只是噪声。
- 范围及非目标：只做本记录"设计与成本"列出的四类改动。不做：L4 统一委派路径重构（afterSettle 的 runAgent 仍是 deferred_to_evolve 语义）、serve 路径 workflowTrial 接线（`workflow_trial` 仍只在配置了回放集的调用方生效）、`ctx.research` 新原语、L3 发布回执的"仅索引可达"显式声明。

## 设计与成本

- 选择与取舍：
  1. **单槽而非新组件种类**：`WORKFLOW_CONFIG.planMethod`（null = 用 `PLAN_METHOD_FALLBACK`）。改一句方法 = 一个 keys 级 `workflow_patch`，沿用既有 `applyWorkflowPatch` 白名单与既有 `revise + workflow_patch` 路径，新增代码面最小；不引入"方法组件类型"或第二个配置源。
  2. **单真值而非对齐**：导出 `PLAN_GATE = { whenExpr, hypothesesBelow, noProgressAtLeast }`；`METHOD_SKILL_WHEN` 直接引用 `PLAN_GATE.whenExpr`，workflow 模板用 `${PLAN_GATE.hypothesesBelow}` / `${PLAN_GATE.noProgressAtLeast}` 插值。对齐变成引用，漂移不可能。
  3. **发布即建入口（针对断点 B）**：计划阶段挂载 `ctx.components("skill").filter(item => item.layer === "L4")` 的全部方法，与 `ctx.matched("skill")` 去重合并。理由：层标签已经是 Agent 的意图声明（`capability_model.ts` 的 L4=Decision & Experiment Strategy），让计划阶段消费它比重写 when 词表便宜得多，也不会与"when 为机械计数"的既有约束冲突。
  4. **决策点两条入口（针对 ReAct/CodeAct 分工）**：`PLAN_DECISION_ENTRIES` 在计划阶段同一 instruction 内并列：(1) 把"区分性观测"委派给子代理，回执只回结论不回轨迹（ReAct 决策、CodeAct 执行）；(2) 当障碍是阶段顺序而非当前候选时，发一次 workflow edit。这替代了原先只在 evolve 复盘里出现的"patch L5 when control flow needs adjustment"（问题导向、事后）。
  5. **CodeAct 回执**：探针源码持久化到 `harness/consult_probes/<requestId>-<n>.py` 并在回执里给 `probe_ref`；收尾提示改为四段（问题与干预 / 关键观测 / 未覆盖 / 产物引用）并明写"父决定结论"，把宣告权留在主环。
- 生命周期：计划条件成立 → workflow 在该次 step 注入 `planMethod` 文本 + decision entries + L4 方法正文 → 模型行动（可能委派/补丁）→ 结算反馈 → 演化环节可 `workflow_patch {planMethod}` 或 `revise` 方法组件。失败路径：补丁键越界/超 600 字符 → `applyWorkflowPatch` 抛错，发布被拒；方法组件 `when` 写坏不影响计划阶段注入（这正是本次要保证的），但它在计划阶段之外的阶段仍按 when 生效。
- 首次获益路径：无假设的首个单元即命中计划阶段；父决策新增零步（内容并入原有 step），移除"为改方法而重写 workflow"这一类候选。
- 新增与移除：新增 1 个 workflow 配置键（`planMethod`）、1 个导出常量组（`PLAN_GATE`）、1 个导出文本常量（`PLAN_DECISION_ENTRIES` / `PLAN_METHOD_FALLBACK`）、计划阶段 1 次组件过滤、action guide 与 evolve 提示各若干措辞、探针文件写入。移除：plan 指令内的硬编码方法正文（改为可由配置覆盖的回退文本）、consult 的"final verdict"收尾要求。常驻提示：`planMethod` 与 decision entries 只在计划阶段注入（原方法正文同样只在计划阶段注入），常驻字数不变；`evolutionCooperation` 行长度不变（措辞替换）。
- 权限/版本/环境边界：`planMethod` 只经 `applyWorkflowPatch` 白名单写入（≤600 字符或 null），仍受 workflow 编译沙箱与既有 dry-run/回放闸门约束；`layer:"L4"` 注入受 `autoMountSkills` 开关约束；consult 仍受 `consults` 上限、`modelCalls+2` 预算与只读工具绑定约束。
- 放弃与恢复：`planMethod: null` 即回到内置方法文本（一键回退）；decision entries 段为独立常量，可从模板删除；探针文件只增不改，不影响判定。

## 运行前实验协议

- 目标证据层级：功能正确（已验）+ 全链路可达（已验，脚本化 serve 路径）+ 自主采用（未验）+ 净收益（未验）。
- 主要变量与比较器：当前版（含本次接线）vs `seed_method_skill:false` + 默认 workflow（`planMethod` 回退文本）；同一 provider/模型/任务/初态。
- 模型/provider/推理配置、任务和初态：本轮未做真实 provider 运行，未消耗付费预算。
- 独立样本与运行顺序：未开始；建议 3 组配对、交错顺序。
- 总预算与停止规则：待用户授权付费预算后定。
- 主要指标与判定标准：计划阶段动作数与挂钟增量、候选有效率/主分、L4 方法 `shown → injected → changed_action`、`workflow_patch` 出现次数与是否被采纳。
- 负例：有活假设时的零注入（已由测试固定）；L4 方法 `when:"never"` 仍能在计划阶段到达（已由测试固定）；`planMethod` 非法值被拒（白名单校验，未单独断言）。
- 遥测及材料：`component_exposure`/`component_read`/`bound_use`/`publication`/`workflow_trial` 事件已有；缺 `planMethod` 是否被补丁过的显式计数（可从 publication body 差异读出，未加字段）。

## 实现与验证

- 改动入口及实际行为：
  - `packages/cognitive-harness/src/kernel/workflow_runtime.ts`：导出 `PLAN_METHOD_FALLBACK`、`PLAN_DECISION_ENTRIES`、`PLAN_GATE`；`applyWorkflowPatch` 接受 `planMethod`（null 或 ≤600 字符串），配置类型注解同步；`DEFAULT_WORKFLOW_V0` 用 `PLAN_GATE` 插值计划门、`planMethod ?? PLAN_METHOD_FALLBACK` 组成 instruction、`ctx.components("skill").filter(item => item.layer === "L4")` 在计划阶段合并进 skills。
  - `packages/cognitive-harness/src/kernel/method_skill.ts`：`METHOD_SKILL_WHEN = PLAN_GATE.whenExpr`（删除手抄条件）。
  - `packages/cognitive-harness/src/kernel/host_serve.ts`：action guide 增加 `workflow_patch`/`planMethod` 说明；consult 说明改为"委派有界调查、只回结论、别委派自己能做的决定"；`[WORKFLOW-MOUNTED ${item.layer ?? "L3"} skill/...]` 按真实层标注；evolve 提示点明 `WORKFLOW_CONFIG.planMethod` 是"改方法"的最小单元；探针源码持久化 + 四段回执契约。
  - `tests/kernel_workflow_runtime.test.ts`：新增"plan 阶段可补丁方法槽 + 两条决策入口 + 无触发器 L4 方法仍到达计划阶段"；serve 路径测试补充"计划文本与两条入口进入首个模型回合（seeded 与 baseline 各一次）"。
- 功能/相关回归检查（仓库根，免费）：
  - `node --experimental-transform-types --test --test-concurrency=1 tests/kernel_workflow_runtime.test.ts` → 15/15（含上述新增；`host_serve integrates…` 与 `serve path shows the kernel-seeded method prior…` 均通过）。
  - 与 `tests/kernel_evolution_gate.test.ts` 合跑 → 32/32。
  - `tests/kernel_host_serve_resilience.test.ts tests/kernel_toy_e2e.test.ts tests/kernel_context_compiler.test.ts` → 54/54。
  - `PYTHONPATH=src python -m autoresearch_pi.cli arc-thin-smoke --root runs/kernel-min-react-codeact-2026-12-11{b,c,d}` → 无 `"ok": false`（b 版 32 个检查为 true）。
  - `npx tsc -p tsconfig.harness.json --noEmit` → `host_serve.ts` 15 个既有错误；把我的 4 个文件 stash 后错误数与文件完全相同（15，全在 `host_serve.ts` 的 metrics ratio / `expectation` 元数据），已恢复，非本次引入。
- 机会漏斗与断点：机会分母 = 每个进入计划条件成立的 step；识别 = workflow 无条件注入（不经 agent 判断）；投入 = 方法正文与两条入口进入同一次 step；候选 = agent 是否输出 `EXPECTING:` / 是否调用 consult / 是否 `workflow_patch`；装配 = L4 方法在计划阶段无条件挂载；语义使用 = 未测（需真实运行看 `bound_use` 与后续 action 变化）；合理不使用 = 有活假设时不注入（已测）。
- 语义与连续性：本轮只验证脚本化 serve 路径下文本确实进入首个模型回合（`Two moves are available before acting` 在 seeded 与非 seeded 两臂都出现）；未测真实模型是否因此改变行动。
- 成本与任务结果：未测（无付费运行）。脚本化 serve 测试的两处额外时间是流程开销，不代表 token 成本。
- 协议偏离：本次同时改了三处（单槽、L4 注入、回执/措辞），未按"一次一个主要因素"拆成独立运行验证；因此本次只能声明功能与接线，不能声明任何一处带来收益。下一步若做真实 provider 对照，应固定其余两项只变 `planMethod` 或只变 L4 注入。

| 证据层级 | 状态 | Provider / environment | 产物及结论边界 |
| --- | --- | --- | --- |
| 功能正确 | 已验证 | node 25.5 + scripted provider（本地） | 15/15、32/32、54/54；arc-thin-smoke 无失败项 |
| 全链路可达 | 已验证（脚本化 serve 路径） | `integrations/frontier_engineering/runtime.ts` → `serveHost` | 计划文本、两条入口、L4 方法、`probe_ref` 均进入模型回合；未跨真实 provider |
| 自主采用 | 未验证 | 待真实运行 | 需看 `workflow_patch`/`consult` 是否由 agent 自发调用 |
| 净收益 | 未验证 | 待真实运行 | 需配对比较动作数、挂钟、候选有效率 |

## 交付决定

- 已支持的声明：方法文本可由一个 `workflow_patch` 键替换；L4 方法组件无需自写 when 即可在计划阶段到达；计划阶段在首个模型回合同时呈现"委派研究"与"编辑控制流"两条入口；探针程序作为产物持久化且回执按四段契约返回。以上均为接线级证据（脚本化 provider）。
- 未支持的声明：这些改动让 agent 更常演化方法、提升分数、降低成本。均未测。
- 决定与依据：保留实现（改动小、可一键回退、免费检查全绿、与既有回放/预算闸门不冲突）；不做真实 provider 对照，除非用户授权付费预算。
- 剩余验证与下一可证伪检查：在真实 provider 上跑同一任务 ≥3 组配对，只变 `planMethod`（默认 vs 由 agent 补齐丁），观察（a）补丁是否出现、（b）补丁后 plan 指令是否真的改变下一步 action、（c）动作数/挂钟/分数是否改变。若 (b) 不成立，说明决策点文本不是瓶颈，下一步应改回执结构与 L4 委派路径，而不是继续加提示。
- 关联 backlog：`docs/deferred-research-todos.md` 的 A（适配器边界）/B、C（父子通信）与 D（上下文连续性）——本次的 consult 回执契约与 `probe_ref` 属 B/C 的候选实现；if 未来做 `ctx.research` 原语，应在此记录上继续，而不是新增第二套委派路径。

## 追加（2026-12-11 下午）：决策点 workflow 入口，真实运行的第一个断点

- 真实失败：`evolution_arm=full` 的两个真实 provider 运行里 `harness/components/` 只有 `memory/ skill/ tool/`，没有任何 orchestration 组件，任务 agent 的 action 全是 `python_eval`。计划阶段的两条入口文本确实进入了每个模型回合（`model-trace.jsonl` 中 21 条请求含 `Two moves are available`），但 `workflow_patch` 与 `consult` 都是 0 次。第一个断点不是文本没送达，而是**送达的入口只覆盖了"控制流坏了"这一种情形**，而本轮没有任何一次 invalid/停滞把它点着（`attentionSignals` 只在 `no_progress_streak>=2` 点名 L5）。
- 窄命题：把入口从"当障碍是阶段顺序时"改成"每次计划都对照一次阶段顺序，并按结果二选一（发布 / 一行确认现有顺序已匹配）"，能让循环结构成为**每个计划回合的检查对象**，而不是停滞后的急救。可证伪：若下一轮真实运行的首个计划回合仍未出现 orchestration 变更，也未出现"已匹配"的一行，则该入口无效。
- 改动：
  - `packages/cognitive-harness/src/kernel/workflow_runtime.ts`：新增 `WORKFLOW_ENTRY`（说明 workflow 决定什么：阶段顺序、每阶段可咨询什么、开门条件；要求对照、并给出发布/一行确认两个出口），`PLAN_DECISION_ENTRIES` 与 `..._OFF` 都以它作第 (2) 条。
  - `packages/cognitive-harness/src/kernel/host_serve.ts`：evolve 的 Evolution path 段改为同一口径（把"能力有但循环到不了"扩展为"顺序/门位/多余的 stage"三类，并保留一行确认出口）；propose 请求新增 `Active workflow (L5 <name>@v<n> [default]; editable via // workflow-ts-v1; read_component for full source)` 头部（截 1400 字符），evolve 侧保持 4000 字符。
  - `tests/kernel_workflow_runtime.test.ts`：断言新入口三分句（`workflow declares the loop`、`publish that workflow now so the next request runs it`、`where it already matches, say so in one line`）、method-off 臂保留同一入口、evolve 头部新格式。
- 成本：入口是计划阶段文本，只在 `needsPlan`（无假设或 `no_progress>=1`）时付费；propose 侧 workflow 头部约 1400 字符/请求，属常驻成本，换的是"无需先读源码即可判断顺序是否匹配"。
- 免费检查：`kernel_workflow_runtime` 17/17；`kernel_evolution_gate + kernel_host_serve_resilience + kernel_toy_e2e + kernel_context_compiler` 71/71；`arc-thin-smoke --root runs/kernel-workflow-entry-2026-12-11b` 32 个检查全 true。
- 真实运行中同时发现的既有缺陷（已在本轮修复）：`host_serve` 的两处 `runWorkflow` 未传 `timeoutMs`，`executeWorkflow` 回落 120s，而请求给的单次模型预算是 1,200,000ms → 合法调用被 `AbortError` 掐断，r1 出现 5 次 `model_failure`（4 次 `workflow timeout`），三个 9fb3a48 基线同样被它主导。修复为 `workflowBudgetMs()`（按 `timeout_ms × max_turns + 60s`，`null`→不设限，再与剩余 wall 取小），r2 的 `request_error` 为 0，单次调用最长 213s 正常返回。
- 证据层级（追加轮）：功能正确=已验证（同上免费检查）；全链路可达=已验证（脚本化 + 真实 provider 的 r1/r2 运行）；自主采用=**未达成**（r1/r2 均零 orchestration 变更、零 consult）；净收益=未验证（r2 尚未跑满 10 候选）。
