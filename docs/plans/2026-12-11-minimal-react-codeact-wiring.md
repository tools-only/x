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
- 证据层级（追加轮）：功能正确=已验证（同上免费检查）；全链路可达=已验证（脚本化 + 真实 provider 的 r1/r2/r3 运行）；自主采用=**未达成**（r1/r2/r3 三个 run 均为零 orchestration 变更、零 consult；r3 的入口文本 22/22 propose 送达仍无采用）；净收益=未验证（八次运行预算/延迟参数不一致，且分数的运行间波动大于版本差异）。
### r3 收尾（新入口 + 定时器修复，`4edd0ed`）

`result.json`：`best_score=102.39572391570955`（candidate_005，`throughput_geom_mean_mbps` 102.40，8Mbit 2418.8 / 8Kbit 4.33，validate 10/10）、`evaluated_candidates=7`、`unique_evaluated_candidates=4`、`duplicate_evaluated_candidates=3`、`model_calls=44`、`failed_model_calls=1`、`attempted_iterations=8`、`stop_reason=duplicate_plateau_circuit_breaker`（`duplicate_of=candidate_005.cpp`，连续 3 次重复提交）、`completed=false`、`elapsed_seconds=4425.4`、`usage={"prompt_tokens":686242,"completion_tokens":85843,"total_tokens":772085}`。

不重复的四个候选：25.41 → 30.34 → 77.68 → 64.40 → **102.40**；随后三次提交都是 candidate_005 的字节副本（91.81 / 91.80 / 89.72），触发 duplicate 熔断。同一份 artifact 三次权威评测给出 89.72–102.40（≈11.5% 波动），agent 自己把这条写成了 `memory/score_noise_floor`。

自主发布（全部 L1/L2/L4 tool+skill，零 L5、零 consult）：`tool/compile_preflight` v1（unit2，trial 2 次干预后未给结论）、`tool/eval_digest` v1→v4（unit3/5/6/7，unit5 promoted、unit7 rolled_back、unit8 又发 v4）、`tool/record_submitted_sha` v1、`tool/no_duplicate_submission` v1（L4，unit8）、`memory/sha256_bottleneck_8kbit` v1→v3、`memory/score_noise_floor` v1→v2、`skill/single_factor_edit` v1→v2、`skill/method_loop` v1（内核播种）。

任务侧行为（22 次 `python_eval` + 1 次 `read_component`，consult 0）显示 plan 阶段文本确实在驱动实验设计，且引入了测量噪声意识：
- it3 decision：`Single-factor edit per skill/single_factor_edit: replaced istreambuf_iterator char-by-char stdin read with fread (1MB buffer)…`
- it4：`Profiling separated the rivals: trivial spawn floor ~1.0ms, our binary ~1.8ms (earlier 4.4ms reading was contention noise)…`
- it6：`Both bench cells hit compute timeouts, so no new separating evidence was produced this unit…`
- it7：`Plan-stage separating observations landed this unit: (1) local 1KB e2e = 1.003ms → 7.97 Mbps, confirming the ~7.9 Mbps 8kbit ceiling…`
- it8：`Plan-stage conclusions this unit: (1) 8kbit arm is spawn-bound — our code adds ~0ms to per-call cost (full 1.092ms vs trivial 1.101ms)…`

### 64.40 → 102.40 的分解（本地重测，非模型调用）

问题：`candidate_004`（64.40）到 `candidate_005`（102.40）涨了 59%，是代码改动还是评测噪声？

重测方法：把 000/002/003/004/005 五个候选各跑 5 次 `frontier_eval/run_eval.py`（交错执行，同一台机器、同一时段），取中位数；另做裸进程计时（每候选 5×50 次 1KB、5×10 次 1MB）确认机制。

| 候选 | 8Kbit 中位 | 8Mbit 中位 | geom 中位 | geom 区间 | 区间宽度 |
| --- | --- | --- | --- | --- | --- |
| 000 | 2.51 | 262.6 | 25.9 | 23.9–26.1 | 8.6% |
| 002 | 2.49 | 301.0 | 27.2 | 26.8–27.8 | 3.6% |
| 003 | 2.59 | 1609.7 | 64.0 | 62.6–68.4 | 9.1% |
| 004 | 2.69 | 1667.3 | 67.7 | 64.4–68.9 | 6.6% |
| 005 | **3.66** | **2092.0** | **87.4** | 87.1–89.5 | 2.7% |

- **003 与 004 不可区分**（64.0 vs 67.7，区间大幅重叠）：删除 `iostream/iomanip/sstream` 头文件本身没有收益，run 里 003=77.68、004=64.40 的 17% 差距是测量波动。agent 在 it5 的 decision 里也自己这么判断（"both arms moved together (-17%), so include-removal was noise-equivalent"）。
- **005 真实领先 +29%**（67.7 → 87.4，区间不重叠）。改动是 `final_hash()` 从返回 `std::string` 改为写入 `char out[64]`，并删掉 `update(const std::string&)` 重载与全部 C++ 流头文件。
- **机制**：评测器每个计时迭代都 spawn 一次候选二进制（`benchmarks/_shared/crypto_eval.py` 的 `_run_case` 循环里每次 `_run_once`），所以进程启动成本进分母。`ldd` 显示 005 只链 `libc`，003/004 还链 `libstdc++`+`libgcc_s`+`libm`。裸计时（中位，微秒/次）：空壳 floor 834；004 1561（1KB）/3202（1MB）；005 **896**（1KB）/2374（1MB）。即省掉的是约 0.7ms 的动态链接与 C++ 静态初始化，1KB 情形几乎回到 spawn floor。
- **幅度**：8Kbit 2.69→3.66（+36%，spawn-bound 情形受益最大）、8Mbit 1667→2092（+25%，同一固定成本摊在 1MB 上）、geom 67.7→87.4（+29%）。哈希本身没有变快。
- **噪声占比**：run 内 005/004 = 1.59 倍，重测中位比 = 1.29 倍，其余约 1.23 倍来自两次单点测量（004 那次偏低约 5%，005 那次是同一 artifact 四次draw 里最高的 102.40，其余三次 91.81/91.80/89.72，重测中位 87.4）。所以 59% 的涨幅里约 4/5 是真实改动、1/5 是运气。
- **边界**：这是"每个调用一次进程"的评测形态带来的收益，属任务/评测器特性，不是 SHA-256 实现变快；换成本进程内循环复用的评测就会消失。真正的因果链是 agent 在 it4 自己量出 spawn floor（~1.0ms vs 自己 1.8ms），it5 提出"eliminate all C++ runtime types"并预测 8kbit 升到 3.5–4.0，实测 3.66。

**读法**：这是“方法与观测质量明显改善、分数仍在评估器噪声带内”的一次运行。best 102.40 与 r2 的 53.12、method_off 的 83.85 不可直接相减：同一 artifact 的评测波动已接近 12%，而三个 run 的预算/延迟参数不同、且不同版本的历史候选池不同。能确定的只有两件事：(a) 120s 定时器缺陷已消失（44 次调用仅 1 次失败，且是 runtime 流关闭而非超时）；(b) 新入口把 workflow 显式送进每个 propose 请求，仍没有换来任何一次 workflow 编辑或 consult。


## 追加（2026-12-11 晚）：真实 provider 八次运行对照，以及为什么不能据此下结论

任务/环境全部相同：Cryptographic/SHA-256、`algorithm=cognitive_harness`、`evolution_arm=full`、`llm.model=glm-5.3-flash`（`https://az.gptplus5.com/v1`）、WSL `ExoCLI` + `/root/fe-lean/bin/python`；差异只在代码版本与三项预算/延迟参数。产物原始目录在 `/tmp`（已删除的四个在删除前已复制到 `D:/layered-harness/runs/archive-2026-12-11/`，`result.json` 校验值一致）。

| 运行（代码） | 预算差异 | 各候选分数 | best | 有效/尝试 | 模型调用 | 失败调用 | 停止 | 耗时 | tokens |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `9fb3a48` r1（改动前） | `max_model_calls=320`, `llm.timeout=1200`, 工作流上限 120s | 29.44 / 48.12 / 66.70 / 64.06 / 59.39 / 66.42 | 66.70 | 5/7 | 35 | 2 | duplicate_plateau | 3832s | 464,359 |
| `9fb3a48` r3（改动前） | 同上 | 25.67 / 53.29 | 53.29 | 1/5 | 10 | 4 | consecutive_failures | 579s | — |
| `d9e28aa-fix` r2 | 同上 | 24.69 / 25.73 / 58.89 | 58.89 | 2/5 | 18 | 3 | consecutive_failures | 614s | 186,167 |
| `61858c2` r1（单键方法槽） | 同上 | 27.53 / 43.89 / 55.13 | 55.13 | 2/7 | 18 | 5 | consecutive_failures | 891s | 187,705 |
| `4edd0ed` r2（只修定时器，旧入口） | 同上 | 27.72 / 26.96 / 28.34 / 48.93 / 48.50 / 52.17 / 53.12 | 53.12 | 6/6 | 47 | 0 | duplicate_plateau | 4006s | 922,464 |
| `4edd0ed` r3（新 workflow 入口） | 同上 | 25.41 / 30.34 / 77.68 / 64.40 / 102.40 / 91.81 / 91.80 / 89.72 | **102.40** | 7/8（唯一 4） | 44 | 1 | duplicate_plateau（3 次重复 candidate_005） | 4425s | 772,085 |
| ablation `method_on`（内置方法开） | `max_model_calls=80`, `llm.timeout=null`, `max_wall_seconds=3600`, 120s 上限未修 | 27.82 | 27.82 | 0/3 | 4 | 3 | consecutive_failures | 369s | 8,772 |
| ablation `method_off`（内置方法关） | 同上 | 26.57 / 71.00 / 70.30 / 83.85 / 76.41 / 72.77 / 77.15 / 77.31 / 75.34 / 77.67 / 82.87 | 83.85 | 10/10 | 36 | 0 | iterations_exhausted | 1899s | 544,494 |

| 运行 | 任务侧 action | consult | L5/orchestration 发布 | 其它发布 | 失败构成 |
| --- | --- | --- | --- | --- | --- |
| `9fb3a48` r1 | python_eval 19 | 0 | 0 | L4/skill 2、L1/tool 2、L2/memory 2、L4/memory 1、L4/tool 1、L3/skill 1 | 1 `workflow timeout` + 1 `action_exhausted` |
| `9fb3a48` r3 | python_eval 4 | 0 | 0 | L4/skill 1、L1/tool 1、L2/memory 1 | 4 `workflow timeout` |
| `d9e28aa-fix` r2 | python_eval 10 | 0 | 0 | L3/tool 2、L2/memory 2 | 3 `workflow timeout` |
| `61858c2` r1 | python_eval 8 | 0 | 0 | L4/skill 3、L1/tool 2、L3/memory 2 | 1 stream + 4 `workflow timeout` |
| `4edd0ed` r2 | python_eval 21 | 0 | 0 | L4/skill 4、L1/tool 3、L3/memory 4、L3/skill 2、L2/memory 2 | 无 |
| `4edd0ed` r3 | python_eval 17 | 0 | 0 | L4/skill 2、L1/tool 3、L2/memory 3、L3/skill 1 | 1 stream |
| ablation `method_on` | python_eval 1 | 0 | 0 | L4/skill 1 | 3 `workflow timeout` |
| ablation `method_off` | python_eval 13 + read_component 1 | 0 | **1（trial 回滚）** | L4/skill 2、L2/memory 6、L1/tool 1、L3/skill 2 | 无 |

**读表规则（重要）**

- 唯一可归属的因果：`workflowBudgetMs()` 修复。修复前六次运行共 15 次 `workflow timeout`（含 `9fb3a48` r1/r3、`d9e28aa-fix` r2、`61858c2` r1、ablation `method_on`），`model-trace.jsonl` 记录 `{"name":"AbortError","code":"ABORT_ERR","elapsed_ms":118893}`，而模型预算是 1,200,000ms。修复后 `4edd0ed` r2/r3 共 1 次失败（非 timeout）。
- 分数列不可直接横向比较：每组只有一个 run，温度 0.7，样本 n=1；且 `max_model_calls`（320 vs 80）、`llm.timeout`（1200 vs null）、`max_wall_seconds`（null vs 3600）在 ablation 与其它运行间不一致；`4edd0ed` r2/r3 还在此期间并发运行，共用同一台 16 核主机。
- ablation 两臂跑在 `4edd0ed` **之前**的代码：manifest 的 `source_hashes` 为 `host_serve 8703613a…` / `workflow_runtime 09dca042…`，当前工作树为 `dde8df4d…` / `e09b18ad…`；实测两臂 propose 提示均含旧入口文本（`when the obstacle is the stage order`）且**不含**新入口三分句。因此 `method_on` 的 3 次 timeout 是未修复代码的缺陷，不是"内置方法导致失败"。
- `method_off` 只关闭内置 plan 方法文本（`DEFAULT_WORKFLOW_WITHOUT_METHOD`），不关闭 agent 自写方法：该运行仍由 system 发布 `skill/method_loop` v1/v2，body 以 "Plan with evidence, not with the first plausible story." 开头。
- 唯一的自主 L5 出现在 `method_off`：unit 8 review 发布 `orchestration/default` v1，summary "Terminal hold policy: remaining attempts resubmit locked candidate_003 bytes, no planning or consult churn"，实际改动是 `WORKFLOW_CONFIG.planMethod` 单键；unit 9 trial（`baselineScore 83.85`，观测 unit9 `75.34`）→ unit 10 `rolled_back`。任务 agent 随后的 action 注释自述 "Terminal hold: another comment-only diff … to re-measure the locked best configuration"——**发布改变了下一步 action**（行为证据成立），但**净收益为负**（trial 回滚）。
- 入口文本的采用仍未达成：`4edd0ed` r3 的 22 个 propose 请求全部含 `Active workflow (L5 default@v0 …)` 与 "publish that workflow now so the next request runs it"，但仍是零 orchestration、零 consult。故"决策点入口"这一步的可证伪预言（首个计划回合出现发布或一行确认）在 r3 中**未实现**。

**这轮真正暴露的问题**：零 consult、零 workflow_patch 不只出现在旧代码，也出现在入口文本 100% 送达的新代码里。下一步不应继续加提示，而应先做一次"入口可达性"的直接测量：在同一任务上构造一个必须改阶段顺序才能继续的情形（例如把 checker 前的阶段顺序写进 plan 决策），或者把 workflow 编辑做成 plan 阶段的可执行原语（`ctx.evolve` 已在 `solveStep` 接线，但默认 workflow 从不调用），否则无法区分"入口不够显眼"与"agent 缺少编辑控制流的动机"。
