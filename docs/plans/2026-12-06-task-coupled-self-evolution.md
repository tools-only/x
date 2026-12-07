# Meta-harness 变更记录：最小任务–自进化闭环打通（止损搭便车、理清真实介入、暂缓厚重外围机制）

日期：2026-12-06（Asia/Shanghai）。状态：**设计收敛（精简版），待实施交接**。
工作树基线：分支 `integrate_arc_frontier_features`，`HEAD = 9ab5465`，保留未提交现场 `M packages/cognitive-harness/src/kernel/host_serve.ts` 与 `?? tests/test_frontier_empty_truncation.py`（**严禁回退或删除**）。
按 [开发流程](../development-workflow.md) 执行：“真实问题 → 窄命题 → 一次只改一个主要因素；最小闭环未证实前，不叠加厚重外围机制。”

---

## 一、诚实复盘：为什么先砍掉厚重机制，只盯最小闭环？

对 `9ab5465` 源码（`trial_controller.ts`、`kernel_runtime.ts`、`host_serve.ts`）与实跑观测（候选分 `19.0853 -> 57.4950`，落盘了 `memory/skill/orchestration` 但 `components_used` 为空）核对后，真正卡住“任务闭环 ↔ 自进化闭环”的**最小断点只有两个**：

1. **归因断点（假晋升 + 假跨任务污染）**：
   - [trial_controller.ts:26-41](../../packages/cognitive-harness/src/kernel/trial_controller.ts#L26-L41) 只要窗口内最高分不低于基线就判 `promoted` 并自动 `markLibrary`。哪怕组件在试用窗内 **0 次触发/介入**，只要模型同期把 C++ 写快了，组件也会搭便车晋升并污染跨任务 `library`。
2. **介入断点（组件停留在被动文本，未真实进入任务路径）**：
   - [host_serve.ts:528](../../packages/cognitive-harness/src/kernel/host_serve.ts#L528) 已把 `skill` 正文全文注入 `Active harness`，却在 L920–927 要求模型再多花一次动作和额外模型调用调 `run_skill` 才记入 `used`；
   - [host_serve.ts:440](../../packages/cognitive-harness/src/kernel/host_serve.ts#L440) 的默认编排示例仍是静态 JSON `LoopSpec` 而非可执行 `loop-policy-ts-v1`，导致发出的 `orchestration` 未进入可执行策略引擎；
   - 现有 `components_used` 未统一归集所有真实系统介入（`checker/preflight` 预检执行、`digest` 状态折叠、`memory.verify` 对账、Workspace `@tool` 调用、`loop-policy-ts-v1` 实际改变工作集/调度），导致事后无法一眼区分“纯任务优化”与“组件实际介入”。

**因此显式暂缓的厚重机制（最小闭环跑通前不做）**：两阶段 Confirm 独立确认评估、四类失败分类计费、每候选预算/早停开关、跨任务库晋升协议、复杂瓶颈成本排序器。这些属于外围加固，不能替代最小闭环本身的成立。

---

## 二、最小闭环窄命题与改动清单（仅改现有文件，不新增模块）

- **窄命题**：仅做 3 处外科手术式修改（不新增核心模块、不加常驻说教提示、不强迫造组件），即可确保：① 0 介入组件无法搭便车晋升或污染 `library`；② 所有真实介入任务路径的组件动作（预检拦截、工具调用、摘要折叠、验证对账、可执行策略生效）统一记入可审计的 `interventions` 事实，与同期任务结果并列呈现；③ 消除 `host_serve.ts` 中“全文注入又要求 `run_skill`”与“示例导向静态 JSON 编排”的接口摩擦。
- **最小验证闭环标准（可证伪）**：
  - **离线必过**：① 0 介入但高分 → `Trial` 判 `inconclusive`（不得 `promoted`）；② 单任务 `promoted` 不自动进 `library`；③ 真实介入（如 `checker` 拦截坏候选或 `@tool` 执行）→ `interventions > 0` 并正确结算 `promoted / rolled_back`；④ 退化即回滚父版本并拒绝同哈希重采样。
  - **后续真实短窗判据（待用户另行授权预算）**：任务中出现真实失败 → Agent 自愿发布并挂载可执行组件 → 后续任务单元触发真实介入并改变行动（如拦截坏提交或替代重复脚本）→ 对比任务结果与总成本。若真实模型依然 0 介入，则直接暴露“模型为何不愿发布可执行组件”的真问题，而不是被厚重外围代码掩盖。

### 具体 3 处代码改动（总计约 80–120 行）

1. **堵死搭便车与自动污染（`packages/cognitive-harness/src/kernel/trial_controller.ts` & `kernel_runtime.ts`）**：
   - `TrialOutcome` 增加必填/默认 0 字段 `interventions?: number`（本单元内该试用组件被真实执行/触发/拦截/策略生效的次数）；
   - `TrialController.record()`：窗口结算时若未退化，但累计 `interventions === 0`，**必须判为 `inconclusive`**（转 `probation`，不判 `promoted`）；
   - 移除 `trial_controller.ts:41` 的自动 `markLibrary` 与 `kernel_runtime.ts:215-216` 的单任务试用自动 `promoteToLibrary`（组件默认只留在当前任务 `store` 内，跨任务 `library` 晋升留待显式跨运行验证阶段）。
2. **统一“真实介入”事实归集（`packages/cognitive-harness/src/kernel/kernel_runtime.ts` & `host_serve.ts`）**：
   - 在单元结算（`close()` / `settle`）时，从 `EventLog` 机械统计每个组件在本单元的三项最小事实：`shown`（是否暴露）、`interventions`（真实执行次数：`bound_use`、`precheck`、`digest`、`memory.verify`、`loop-policy-ts-v1` 求值生效、`component_read`）、`changed_action`（是否实际拦截了提交、报错降级、或改变了活跃工作集/调度）；
   - 将该组件的 `interventions` 直接传给 `trials.record(...)`，并在单元回执与 `process-evidence` 中输出清晰字段，一眼区分“模型直接优化了候选”还是“组件真实介入了任务”。
3. **清理 `host_serve.ts` 两处阻碍真实介入的接口摩擦（`packages/cognitive-harness/src/kernel/host_serve.ts`）**：
   - 修正 `orchestration` 载体说明与示例（L439–440）：示例优先展示极简可执行的 `// loop-policy-ts-v1` 形态，不再把静态 JSON `LoopSpec` 作为主示例，避免模型写出的 `orchestration` 无法进入可执行策略路径；
   - 修正 `skill` 展示/读取口径：在 `Active harness` 中对 `skill` 只展示紧凑索引（名称 + 摘要，而非全文倾倒），需要时通过已有 `read_component`（或 `run_skill`）显式读取并计入 `interventions`，既省上下文 token，又让 `skill` 是否被实际读取可真实观测。

---

## 三、免费离线验收与红线

- **严禁触碰**：`demo/arc_thin_*`、`demo/pi_arc_agi_3_*`、`demo/arc_layered_*`；不回退现有 `host_serve.ts` 截断修复与 `tests/test_frontier_empty_truncation.py`；**不运行任何付费模型请求**；不新增常驻说教提示或强制组件发布门禁；不在 Core 引入领域硬编码。
- **免费验证命令（PowerShell，工作区根目录）**：
  - `npx tsc -p tsconfig.harness.json`
  - `npm run check:boundaries`
  - `$k=(Get-ChildItem tests/kernel_*.test.ts).FullName; node --experimental-transform-types --test --test-concurrency=1 $k`
  - `node --experimental-transform-types --test --test-concurrency=1 tests/clbench_extension.test.ts tests/domain_adapters.test.ts`
  - `$env:PYTHONPATH="src"; python -m pytest tests/test_frontier_cognitive_adapter.py tests/test_frontier_empty_truncation.py -q --tb=short`
  - `python tools/smoke_clbench_cognitive.py`
  - `git diff --check`

---

## 四、实现与验证

| 证据层级 | 状态 | Provider / environment | 产物及结论边界 |
| :--- | :--- | :--- | :--- |
| 功能正确 | 通过（本地离线单测） | Windows / Node + Python | `kernel_*.test.ts` 60/60 通过；`clbench_extension.test.ts` + `domain_adapters.test.ts` + `frontier_domain_policy.test.ts` 41/41 通过（含新增 L5 `checker` 继承/显式 `[]` 关闭、`Latest ADAPT handoff` 与自动角色标注）。 |
| 全链路可达 | 通过（本地脚本链路；Frontier WSL/Linux 隔离用例在 Windows 跳过） | Windows（scripted HTTP + mock CL-Bench + Toy） | `tsc -p tsconfig.harness.json`、`npm run check:boundaries`（49 core files）、`python tools/smoke_clbench_cognitive.py`、`git diff --check` 全过；`pytest tests/test_frontier_cognitive_adapter.py tests/test_frontier_empty_truncation.py` 57 passed, 11 skipped（Windows 无 WSL `FRONTIER_CHECK_WSL_DISTRO` / Linux `bwrap` 时跳过沙箱用例，包括新建的 workspace checker 继承执行用例；L5 继承已在 `frontier_domain_policy.test.ts` 本地验证）。 |
| 自主采用 | 未验证 | AZ / 真实 provider 尚未运行 | 仅完成透明契约、handoff 可见性与无缝继承接线；真实模型是否因此自主选用/复用能力仍未观测。 |
| 净收益 | 未验证 | — | 需在授权预算下运行配对对照实验，以任务指标与全口径总成本裁决。 |

### 2026-12-06 增量补充：解题态 ↔ 自进化态双向透明与自动挂载继承

- **改动文件**：
  - [host_serve.ts](../../packages/cognitive-harness/src/kernel/host_serve.ts)：① 在 `allowedLayers.length > 0 && allowedCarriers.length > 0` 时，于 `propose` 系统提示加入解题态与自进化态协同目标及“优先复用已挂载能力”说明（`allowed_evolution_layers: []` 对照臂保持干净）；② 在 `evolve` 系统提示明示产出将通过 `Latest evolution handoff` 与 `Active harness` 交付给下一解题轮；③ 持久化 `state.lastEvolutionHandoff`（含 `reflect_component` 与 `python_eval @tool` 产出），在下一 `propose` 渲染 `Latest evolution handoff` 并为 `Active harness` 条目追加执行/调用标签（`auto-runs before submission` / `auto-runs on inputs/receipts` / `callable as ...` / `index only`）；④ 在 `settle` 记录 `ownsPrecheck`（仅当显式设置 `controls.precheckTools` 或非空 `guards.preflightTools`），使省略它们的 `loop-policy-ts-v1` 在 `op="precheck"` 时自动继承已选中的工作区 `checker/preflight` 工具，显式 `precheckTools: []` 仍关闭。
  - [runtime.ts](../../integrations/frontier_engineering/runtime.ts)：补齐 `workspaceInstructions` 中 `role="digest"`（`{raw,sequence,receipt?}`）与 `role="preflight"` 契约，并更新 `policyInstructions` 继承说明。
  - [host_pi.ts](../../packages/cognitive-harness/src/kernel/host_pi.ts)、[system_prompt.md](../../integrations/continual_learning_bench/qwen_cognitive/system_prompt.md)、[adapt_prompt.md](../../integrations/continual_learning_bench/adapt_prompt.md)：ADAPT 结束写入 `changed_components` 至 `evolution-latest.json`，`before_agent_start` 向 TASK 注入 `Latest ADAPT handoff` 并为 `Available components` 标注 `[auto-runs on input/receipt]` / `[auto-runs before submission]` / `[callable in python]` / `[read_component or harness.run_skill on demand]`；在 TASK 与 ADAPT 提示补齐双向协同说明。
  - 测试：[frontier_domain_policy.test.ts](../../tests/frontier_domain_policy.test.ts)、[clbench_extension.test.ts](../../tests/clbench_extension.test.ts)、[test_frontier_cognitive_adapter.py](../../tests/test_frontier_cognitive_adapter.py)。
- **2026-12-06 `allow_agent_stop` 可选开关**：在 [host_serve.ts](../../packages/cognitive-harness/src/kernel/host_serve.ts) 与 [algorithm.py](../../integrations/frontier_engineering/algorithm.py) 新增 `allow_agent_stop`（默认 `true`）；设为 `false` 时，`systemMessage` 不再暴露 `{"stop":true...}` 提前结束搜索指令，且拒绝 `propose`/`evolve`/`settle` 提前终止，并在 `test_frontier_cognitive_adapter.py` 补充 `test_allow_agent_stop_false_omits_stop_instruction_and_rejects_early_stop`（`57 passed, 11 skipped`、`frontier_domain_policy.test.ts` `9/9`、`tsc`、`check:boundaries`、`git diff --check` 全绿）。
### 2026-12-06 实跑后最小修复：预算、JSON 工具挂载与旧策略 controls

- 实跑暴露的窄命题：无限调用预算不应误报剩余 1 次；`changes` 发布的 Python 工具须进入既有 workspace 绑定路径；旧 JSON 的 `controls` 不应被成功发布后静默忽略。不新增机制、不重跑付费实验。
- `host_serve.ts`：`remaining_model_calls: null` 在实际 provider 输入中显示 `unmetered`；有限数值与省略时默认 1 的原合同不变。
- `evolution_gate.ts`：JSON 工具 add/revise 复用 `workspaceToolCandidate` 生成源码/runtime 绑定和 workspace/role 元数据，restore 保留历史版本元数据；非法 role 拒绝发布。旧 JSON orchestration 含 `controls` 时明确拒绝并提示 `// loop-policy-ts-v1`；支持的 LoopSpec/review 字段不变，失败批次保持事务原子性。
- RED→GREEN：新增预算 provider 输入测试先复现误报；新增工具角色落盘测试先复现 workspace 缺失；新增旧 controls 批次测试先复现未拒绝。随后修复并通过。现有自动 checker 继承用例改为通过真实 `applyChanges` 发布，确认 JSON 工具可进入预检执行路径。
- 本地验证：`tsc -p tsconfig.harness.json`、`npm run check:boundaries`、`git diff --check` 通过；`kernel_*.test.ts` + `frontier_domain_policy.test.ts` + `workspace_tool_bridge.test.ts` + `clbench_extension.test.ts` + `domain_adapters.test.ts` 共 **109 passed, 2 skipped**；Frontier Python 两文件 **57 passed, 11 skipped**；CL scripted smoke 通过。Node experimental 类型转换及 Git CRLF 提示仍存在。
- 全仓验证未结案：`node --experimental-transform-types --test --test-concurrency=1 tests/*.test.ts` 与 `PYTHONPATH=src python -m pytest -q --tb=short` 已启动，已观察到其他测试失败，尚未得到最终统计；完整日志分别位于本机临时目录 `frontier-three-fixes-node.log`、`frontier-three-fixes-pytest.log`，不得称全仓全绿。新上下文审查因服务 429 未执行，不能将其算作通过。
- 证据边界：修复及本地发布→预检可达已验证；真实模型修复后自主采用和净收益未验证。未提交、未推送，保留原工作树改动及已有实验快照。

### 2026-12-07 P0/P1 增量实施（尚未整体结案）

- 已完成并观察 RED→GREEN：对象动作指纹及嵌套回执预览、OpenAI/Anthropic usage 归一化、同单元 receipt/settlement 失败事实去重；evolve 接收并看到失败候选源码；Pi 工具角色显式清除和 restore 覆写；Serve propose prompt 实际请求后的注入记录；precheck 精确组件执行事件与独立 requestId。
- 新增 `refresh_policy`，复用现有策略求值但发出 `scope_changed`，不重放 receipt/close、Trial 或 `unit_closed`，不增加或重置 review schedule/剩余轮数。Frontier algorithm 每次成功 evolve 后零模型调用刷新 controls、guards 与下一轮工作集；保留上次 runtime-attempt 成本记录。回归先复现未识别操作及 adapter 缺少刷新，再通过；测试核对下一真实 scripted provider 输入的选中/排除正文、下一 propose edit_mode、结算/Trial/复盘计数不变。
- 最新相关回归：Node 115 tests，113 passed、2 skipped、0 failed；`tsc -p tsconfig.harness.json` 与 boundaries 通过（49 core files、2 integrations、3 single-source artifacts）。Python Frontier 两文件 57 passed、11 skipped。日志：本机 Claude 临时任务 `bv58lpkym.output`、`bp4085zxx.output`。这些是相关回归，不是全仓通过声明。
- 2026-12-07 字段补齐：`UnitOutcome` 增加 `checks` / `failureSignature`；Frontier settlement 保留预检明细、失败诊断签名及 `domainFacts.proposalRequestId/precheckRequestId`。algorithm 将 proposal ID 传入 precheck，并将返回的 precheck ID 随评估反馈传回 settlement；Serve 的逐项 checks、执行事件及汇总 receipt 共用预检 requestId。Core/Pi 对实际选中并注入的 prompt/memory 记录 `injected/intervention`，Pi 使用同一精确哈希选择集渲染与记账，skill 索引不计介入。各断点新增回归并观察 RED→GREEN。
- 本次相关回归：Node 116 tests，114 passed、2 skipped、0 failed（本机临时目录 `frontier-fields-node.log`）；Python Frontier 两文件 57 passed、11 skipped；tsc、boundaries、git diff --check 通过（仍有 Node experimental / CRLF 提示）。不是全仓验证；Windows 预检崩溃 fixture 不证明成功沙箱执行。
- 仍待完成：非 workspace 自动预检、Core/Pi 注入的更完整负例、review elapsed_ms、settledContext 外层重复事实删除、Gate 任意 host 元数据保留、补充精确成功/拒绝/崩溃预检测试、全仓失败归档与独立审查。现有 Windows 预检 fixture 的 `bwrap ENOENT` 仅证明崩溃可审计，不证明该沙箱成功执行。
- 本轮仅免费 scripted/local 验证；未新增或重启付费实验，未中断既有实验，未提交、未推送。功能与局部接线按上述范围验证；自主采用、净收益及流式挂起修复仍未验证。

### 2026-12-07 真实十轮审计：运行阻塞，任务与自进化闭环未验收

- 产物：`D:/layered-harness/runs/frontier-fields-10-eue2bd83`。沿用历史成功配置 `frontier-rsi-local-repair-20261205-150322`：ExoCLI WSL / bubblewrap / openevolve 0.2.26，`Cryptographic/SHA3-256`、`glm-5.3-flash`、10 iterations；max_tokens、timeout、max_model_calls、max_wall_seconds、max_candidate_attempts、evolution_timeout 均为 null，max_turns=6、allow_agent_stop=false。未预置组件、未强迫发布或使用。max_turns 是动作上限，不是 token/时间上限；评分器自身 timeout_budget_s=300 与 Harness 请求/总时间预算不同。
- 真实结果：baseline 正确性 10/10、score=45.25366373741148；iteration 1 为 `action_exhausted`（最终提交轮仍返回 Python 动作）；iteration 2 编译成功但正确性 0/10、score=0。失败反馈和精确失败源码进入真实 evolve；六个 Python 动作后返回 `changes=[]`，组件目录为空。内建 workspace_python 使用不算 Agent 发布组件的采用；空 changes 后没有组件 handoff，不能据此判定交付丢失。
- Agent 问题：独立 Python 实现的正确结果被当作生成 C++ 正确性的依据；实际 lane 命名/索引与 Theta 分组不一致。Agent 复盘猜测评分器使用旧构建，但免费独立沙箱将精确 SHA256 `5f255bfabe5ac4d2e2d7bfee0d458b8e5e2d714a98b9a083a27c1a49014bbd80` 的提交以 g++ -O3 -std=c++17 编译后，empty/abc 输出完全复现评分器错误，136-byte 输入亦错误。临时产物 `/tmp/frontier-audit-67v8iazs`；未修改评分器或实验快照。这证明未验证实际提交字节，而非本地环境不支持执行；不证明强制发布组件能改善表现。
- 已观察的系统归因断点：`events.jsonl` seq4 输入 unit2，提案失败未结算；seq19 下一输入 unit3，seq21 precheck unit3；seq22 evaluator receipt / seq23 unit_outcome 却为 unit2；seq39 下一输入再次 unit3。Serve 按 continuity+1 创建输入，algorithm 在提案异常/协议错误后直接 continue，而 adapter receipt/close 取 pass_result.pass，两套编号失配。缺陷会危及精确介入/Trial 归因，但本轮没有 authored component，不能声称已观察到具体 Trial 误晋升。错误已进入后续输入/历史，不是完全隐藏；缺的是一致单元关联与失败边界处理。修复须保持 evaluator 事实真实性，不将未提交提案伪造为评分失败，也不暗中改变复盘策略。
- 请求阻塞：`model-trace.jsonl` request_id=`6d3303b2-1684-4131-987b-c2d1e8018cf3` call2 于 2026-12-06T17:23:25.819Z 发起，276582ms 收到 HTTP 200 headers，276584ms 收到首 body chunk；2026-12-06T21:03:41Z 检查仍无完成事件或 result.json。WSL runner PID38155、Node PID39866 存活；后续 ss 观察该 Node TCP ESTABLISHED、Recv-Q=0、bytes_received=111176、lastrcv=13763816ms。首 body chunk 不等于首语义 token。现有日志不记录后续 chunk/event/finish_reason/[DONE] 进度，不能据此确定 provider、代理、网络或 parser 哪一层为根因。无 timeout 时没有请求计时器；不擅加截止时间、杀进程或重复付费运行。独立研究代理因 429 未执行，不算通过审查。
- 四层结论：历史本地功能回归结果见上，不代表新缺陷已修复；真实链路已到达评分和复盘但十轮未完成；自主发布/采用未观察到；净收益未验证。任务—自进化 gap 尚未填平，不能把全部 Agent 错误归因于底层，也不能因编译/沙箱可用就宣称系统支撑充分。
- 下一窄验证：免费回归覆盖失败提案后 proposal/precheck/receipt/outcome 的一致身份且不制造 evaluator 结果；另以 scripted SSE 覆盖分片、finish_reason、[DONE]、提前 EOF/abort 并补不含密钥的传输进度观测，保持 unlimited-time 语义。需恢复现有挂起请求或新增付费轨迹时先明确处置范围，保留原快照。

### 2026-12-07 用户授权中止挂起运行并原配置重跑

- 用户明确选择“允许中止并重跑”。2026-12-07T00:52:04Z 为旧目录 `frontier-fields-10-eue2bd83` 写入 `interruption.json` 后，仅向 runner38155 及其后代 39866/39888/39889/39890 发送 SIGTERM；随后确认这些进程均退出。旧快照、日志、失败记录及未完成请求成本保持保留；该实验未完成十轮，不算成功。
- 新产物目录 `D:/layered-harness/runs/frontier-restart-10-emb33rsf`，复用原 `launch.py`，ExoCLI runner PID45842，manifest 状态 running。已机械核对 10 iterations、六项 Harness token/time/model/candidate/evolution 限额均为 null；保留 max_turns=6、allow_agent_stop=false、不预置组件、不强迫采用。404 个源码文件哈希与旧快照完全相同，故这是原配置重跑，不是编号关联或 SSE 缺陷修复后的验收。启动核对时尚无 history.jsonl；任务结果、自主采用、净收益待实际日志，不以启动成功替代完成。

- **历史注记（保留原隔离诊断记录）****：原生诊断曾复现 `/bin/sh` 启动错误 `WinError 2`。临时探针将评分器的 shell 路径映射到本地 Git sh，并对临时基线源启用二进制 stdin。官方评分器和基线文件未改动，诊断成绩仅适用于该配置。当前 Unified shell 分支复制父进程环境，候选执行隔离尚未验证。原生 Python workspace 原型允许根目录读取，历史探针已读到评分器源码。启动 AZ 实验前需验证候选进程和 Python workspace 的凭据、评分器文件及子进程隔离。
