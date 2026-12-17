# Meta-harness 变更记录：Frontier 原生 Workspace CodeAct 去沙箱与赋能型 L4/L5 纠偏设计

日期：2026-12-17（Asia/Shanghai）。状态：设计（待实施）。  
基线参考：`tools-only/frontier-evolution-fixes` @ `db9c257`（并核对 `433bc33` 诊断报告）。  
遵循：[开发流程 §0](../development-workflow.md)（稳定演进与四面同步）、[自进化设计宪法 v2.3](../SELF_EVOLVING_AGENT_CONSTITUTION.md)（Art. 3-1、Art. 10-3）。

---

## 1. 问题与命题

### 1.1 真实失败与跨源材料（观察、局部复现与代码缺陷分开）

| 证据来源 | 核实事实 | 暴露的核心问题 |
| :--- | :--- | :--- |
| 远端 Frontier 对照（JobShop/abz、Quantum） | 20 轮 178 次模型调用中元层占 55 次（30.9%：11 次演化、28 次 review、17 次 `reflect_component`）；iter 1 拿到 96.78 串行 Tabu 后持续 10KB→10.4KB 微调；`SIGALRM` 被预检判 `"illegal off the main thread"` 后模型将 `multiprocessing` 一并视为不安全；同期 DSH（原生 bash 3600s）与 Hermes（`terminal.backend=local` 600s+后台）在**无并发提示**下自发测 `nproc`/本地成对基准并涌现出 192 核 `os.fork` / CP-SAT 热启动；Quantum 全程 0 提升。 | ① 沙箱/防御叙事引发风险规避；② 元层高频夺权 + 单血统覆盖锁死局部最优；③ 本地长时真实实验与评测环境割裂。 |
| 本机同任务历史日志（`stagec-d73f493-jobshop-abz-v1`） | 第 2 次提交被 5s 自动预检软超时拒绝（`precheck_rejection`），第 3 次模型被迫为通过 5s 预检修改求解器时间分配；29 次 propose 中 23 次含重复工作流表态；14 次 evolve 占 27.9% 总 token / 23.6% 模型耗时。 | 搜索路径会锁定后续评价器：强首解训练出的检查器/技能反过来封杀初始化更重的新架构。 |
| 现行代码核查（`db9c257` 实查，5 个 P0/P1 真 Bug） | ① `pi_algorithm.py:_receipt_for` 顶层发回执且缺 `iteration`，`pi_extension.ts:85-137` 读 `raw.feedback` 且缺轮号时自增 `unitId`，把**成功评测结成 `valid=false, score=null`**；② `host_pi.ts:509,543` 窗口写反（`<= seq` 又 `>= seq`），`unit_tool_summary` 恒为 0；③ `host_pi.ts:1215` 忽略 `noProgressCooldown` 数值；④ `pi_algorithm.py:330` 写 `Edit only {target_name}` 与 `[Execution Surface]` 矛盾；⑤ `host_pi.ts:772-787` 的 L4 `consult` `python_probe` **未执行 Python**，而是丢给 `tools: []` 的 LLM 脑补。 | 底座信号失真、L4 失去实证能力、L5 冷却失效、提示自相矛盾——不先清零这些真相 Bug，任何对照实验结论都会被污染。 |

### 1.2 核心定位厘清：4 种机制的范围与取舍（设计对齐）

为避免实现再次偏离设计预期，明确本架构中 4 种机制的职责边界（**不贪多，只留有不可替代净收益的**）：

| 机制 | 在本架构中的定位 | 覆盖范围 | 明确取舍 |
| :--- | :--- | :--- | :--- |
| **ReAct**（离散工具循环） | 外层离散交互与强边界动作 | `read`/`edit`/`write`、`submit_candidate`、`consult`、`reflect_component` / `finish_evolution` | **保留作主干骨架**。凡有外部副作用、计费边界、审计要求的动作保持离散契约。 |
| **Native Workspace CodeAct** | **L0 真实执行与实验底座** | 在持久 `workspace/` 中直接用原生 Linux `bash` + 完整宿主机 Python/编译器/多核生态编写与运行求解器、环境探测、成对本地对比脚本、性能剖析 | **核心采纳，淘汰受限 `python_eval` 盒与嵌套 `bwrap`**。工作区脚本 + 原生 `bash` 本身就是语义无损的 CodeAct。 |
| **L4 + L5 策略与通用编排**（脱锚子 Agent + 赋能型 Code-as-Policy） | **跨盆地跃迁的通用方法论引擎**（区别于偏盆地内收敛复用的 L1–L3） | **L4**：脱离主上下文锚定的独立/并行研究与反证视角（必须拥有真实只读工作区 + 真实子进程实证能力）；<br>**L5**：全局搜索拓扑与科学方法论调度（解耦 `best` 交付锚点与探索工作稿分支、平台期调起 L4 探索/反证、动态调配重构回合预算与复评策略） | **坚定保留并纠偏重构**。拆除实现跑偏产生的“限制性门禁/合规监工（`single_lever`/5s 假阴性预检/高频打断）”，补齐真正**扩展探索空间与方法论条件**的赋能型原语。 |
| **Codemode**（Pi 1.10.0 QuickJS 编排） | 跨异构工具/多子 Agent 并发扇出与输出降噪胶水 | 当 L5 需要一次并发扇出多个 L4 或多个外部 MCP 工具并过滤结果时使用 | **当前 Frontier 阶段暂不开启**（保持 `enable_codemode=False`）。单机 Linux 下原生 `bash` 跑 Python 脚本已能完成本地并发对照与日志过滤，留作后期多 L4 并发消融项。 |

### 1.3 窄命题与减少的负担

- **核心命题**：在 Frontier 工程优化任务中，清零 5 个接线/假执行 Bug 后，将 L0 切换为**无内层沙箱的纯 Workspace 原生 Linux CodeAct**、清理 TASK 侧内部元层与防御性噪音、大幅降频 ADAPT，并将 L4/L5 纠偏为**“真实子进程实证 + 交付锚点与探索草稿解耦 + 平台期赋能调度”**，能够在**不注入任何任务或并发提示**的前提下：
  1. 消除因受限解释器/沙箱/正则拦截导致的环境假阴性；
  2. 将元层模型调用占比从 ~30% 压降至 ≤10%，恢复解题轮次的工程师心智；
  3. 让模型更早通过原生 `bash` 产出有决策价值的本地成对对比证据，并在平台期具备借由 L4 实证与独立草稿分支跳出局部最优的结构条件。
- **减少的负担**：
  - 彻底移除 TASK 侧受限 `python_eval` 盒、`bwrap` 嵌套默认开启、`bash` 关键字正则拦截；
  - 从每轮 TASK `before_agent_start` 移除 4 块只属于运维/ADAPT 的常驻文本（`Current review policy`、`Active workflow`、`Wired by this Pi host`、`Wired L5 controls`）；
  - 取消 `improved` 触发的顺风期 ADAPT 打断；
  - 取消每轮强制用单一 `best` 覆盖未完成探索草稿的硬耦合。
- **范围及非目标**：
  - **在范围内**：仅修改现有 6 个核心文件（`pi_algorithm.py`、`pi_extension.ts`、`pi_launcher.py`、`eval_state.py`、`host_pi.ts`、`pi_adapt_prompt.md`）及对应单测，**不新建重型框架或新子系统**。
  - **非目标**：不硬编码任何领域策略/并发/求解器提示；不自研容器或运行时沙箱（硬隔离归外层容器/评测基础设施或独立低权限 Unix 用户）；本次不默认开启 Pi 1.10.0 `codemode`；不新增专用领域 `evaluate_candidate` 工具。

---

## 2. 最小化改造设计（覆盖全部问题，按 3 个清晰层次组织）

> **最小化原则**：所有改动严格复用 `cognitive_pi` 现有模块与核心契约（`packages/cognitive-harness/src/kernel/` 保持 100% 领域无关，继续通过 `node tools/check_core_boundaries.mjs`）。

### 层次 0：清零 5 个真相接线与假执行 Bug（必选公共基线，Wave 0）

| # | 文件与位置 | 当前缺陷 | 最小修复 |
| :--- | :--- | :--- | :--- |
| **B1** | [pi_algorithm.py:_receipt_for](file:///C:/Users/qi/orca/workspaces/layered-harness/frontier-evolution-fixes/integrations/frontier_engineering/pi_algorithm.py#L413-L432) & [pi_extension.ts:85-137](file:///C:/Users/qi/orca/workspaces/layered-harness/frontier-evolution-fixes/integrations/frontier_engineering/pi_extension.ts#L85-L137) | `_receipt_for` 顶层平铺 `valid/score` 且缺 `iteration`；`FrontierPiAdapter` 读 `raw.feedback` 并在缺 `iteration` 时自增 `currentUnit`，导致成功提交被内核结成 `valid=false, score=null`。 | `_receipt_for` 显式携带 `iteration`；`FrontierPiAdapter.onReceipt / closeUnit` 兼容顶层与 `raw.feedback` 双结构，且无 `iteration` 时复用 `currentUnit` 而非盲目递增（仅 `onInput` 递增）。 |
| **B2** | [host_pi.ts:509,542-545](file:///C:/Users/qi/orca/workspaces/layered-harness/frontier-evolution-fixes/packages/cognitive-harness/src/kernel/host_pi.ts#L509-L555) | `processEvents` 截到 `<= boundary.sequence`，`unitToolSummary` 又过滤 `>= boundary.sequence`，漏掉整个任务轮工具调用，恒返回 0。 | `unitToolSummary` 统计窗口改为 `(previousReceiptSequence, boundary.sequence]`（即本轮 `input` 之后到当前 `receipt` 之间的全部工具事件）。 |
| **B3** | [host_pi.ts:1214-1218](file:///C:/Users/qi/orca/workspaces/layered-harness/frontier-evolution-fixes/packages/cognitive-harness/src/kernel/host_pi.ts#L1214-L1218) | `cooldown` 忽略 `defaultEvo.noProgressCooldown` 数值，误读 `everyNUnits ?? 1`。 | 正确解析 `typeof defaultEvo.noProgressCooldown === "number" ? defaultEvo.noProgressCooldown : ...`，并支持 `minNoProgressStreak`（默认 `1`，Frontier 设为 `2`）。 |
| **B4** | [pi_algorithm.py:327-332](file:///C:/Users/qi/orca/workspaces/layered-harness/frontier-evolution-fixes/integrations/frontier_engineering/pi_algorithm.py#L327-L332) | 写死 `Edit only {target_name}` 与 `[Execution Surface]` 矛盾，且强推调用 L1 / `consult`。 | 替换为极简中性三句话（见 §2.2），明确工作区可持久写/跑实验脚本、可整文件重写、仅提交指定目标文件。 |
| **B5** | [host_pi.ts:772-787](file:///C:/Users/qi/orca/workspaces/layered-harness/frontier-evolution-fixes/packages/cognitive-harness/src/kernel/host_pi.ts#L772-L787) | L4 `consult(..., readonly_verify=true)` 的 `python_probe` 未跑 Python，而是把代码交给 `tools: []` 的 LLM 脑补输出。 | 改为调用统一真实子进程执行器（见 §2.1），以宿主机真实 `python3`（`cwd=workspaceRoot`，独立进程组可整组 `killpg`，默认超时 60s，输出截断至合理上限并保留 `probe_ref` 落盘）真正执行探测脚本。 |

---

### 层次 1：L0 纯 Workspace 原生 CodeAct + 去心理沙箱噪音 + 降频 ADAPT（Wave 1）

#### 2.1 去内部沙箱，保留 2 项“零摩擦工程卫生”
1. **默认纯 Workspace 运行（对齐 DSH / Hermes `local` 后端）**：
   - [pi_algorithm.py](file:///C:/Users/qi/orca/workspaces/layered-harness/frontier-evolution-fixes/integrations/frontier_engineering/pi_algorithm.py#L37-L51)：默认 `isolation_mode = "container"`、`enable_python_tool = False`、`enable_codemode = False`。
   - **仅保留 2 项对模型无感、零能力损耗的卫生机制**：
     - 凭证剥离：`StreamingBudgetProxy` + `build_clean_env()`（LLM API Key 物理不进子进程 env）；
     - 进程组回收：`use_process_group=True` + `start_new_session=True` + `kill_process_group`（防止多核并发留下孤儿进程打爆评测机）。
   - [pi_launcher.py](file:///C:/Users/qi/orca/workspaces/layered-harness/frontier-evolution-fixes/integrations/frontier_engineering/pi_launcher.py#L631-L636)：若显式指定 `isolation_mode="bwrap"`，补上 `--tmpfs /dev/shm`，消除 Python `multiprocessing` 信号量崩溃。
2. **统一真实子进程执行器（替代受限 5s `PythonKernel` 工作线程）**：
   - [pi_extension.ts](file:///C:/Users/qi/orca/workspaces/layered-harness/frontier-evolution-fixes/integrations/frontier_engineering/pi_extension.ts#L155-L166)：`localVerificationTools: ["bash", "powershell"]`，`enablePythonTool: config.enable_python_tool === true`（默认关）。
   - [host_pi.ts](file:///C:/Users/qi/orca/workspaces/layered-harness/frontier-evolution-fixes/packages/cognitive-harness/src/kernel/host_pi.ts#L160-L165) 新增一个 ~40 行的轻量真实子进程执行 helper `runNativePythonSubprocess(source, fnName, args, { cwd, timeoutMs })`（独立 `spawn` + `detached: true` + 超时 `killpg` 整组清理，使用与宿主机/评测器相同的 Python 解释器）：
     - 当 `enablePythonTool === false` 时，所有 L1 工具调用、`preflight`/`invariant`/`checker`（[L476](file:///C:/Users/qi/orca/workspaces/layered-harness/frontier-evolution-fixes/packages/cognitive-harness/src/kernel/host_pi.ts#L476)、[L893](file:///C:/Users/qi/orca/workspaces/layered-harness/frontier-evolution-fixes/packages/cognitive-harness/src/kernel/host_pi.ts#L893)、[L1631](file:///C:/Users/qi/orca/workspaces/layered-harness/frontier-evolution-fixes/packages/cognitive-harness/src/kernel/host_pi.ts#L1631)）以及 L4 `consult` 的 `python_probe`（[L772](file:///C:/Users/qi/orca/workspaces/layered-harness/frontier-evolution-fixes/packages/cognitive-harness/src/kernel/host_pi.ts#L772)）**全部走该真实子进程**，不再出现主线程 `SIGALRM` 报错、缺库或 5s 硬限假阴性。
     - **区分检查器异常与候选拒绝**：若自设 `preflight` 发生超时或自身运行时异常，返回明确的 `preflight_error (candidate not evaluated; revise or retire preflight)` 作用域说明，避免把检查器缺陷误判为目标运行环境限制。
3. **`bash` 去正则拦截改审计日志 + 放宽本地长实验容忍**：
   - [host_pi.ts:388-389](file:///C:/Users/qi/orca/workspaces/layered-harness/frontier-evolution-fixes/packages/cognitive-harness/src/kernel/host_pi.ts#L388-L389)：移除 `commandMentionsDeny` 对 `bash` 命令的阻断，改为向 `process-events.jsonl` 记录 `{ type: "bash_audit", command, sequence }` 供事后审计；保留 `read`/`write`/`edit` 对 `readonlyPaths` 和工作区外写入的防手滑保护。
   - 单次本地实验容忍：确保 Pi `bash` 与 RPC 单轮等待不提前掐断真实本地对比基准（外层以剩余墙钟与显式单次超时控制，并在结束时按进程组回收）。

#### 2.2 清理 TASK 侧“心理沙箱”与内部元层噪音（Silent-by-Default Meta）
1. **[host_pi.ts:1423-1494](file:///C:/Users/qi/orca/workspaces/layered-harness/frontier-evolution-fixes/packages/cognitive-harness/src/kernel/host_pi.ts#L1423-L1494)（`before_agent_start` 净化）**：
   - TASK 侧常驻 systemPrompt **删除**以下 4 块内部运维/调试信息（保留在 ADAPT dossier 与日志中，不在解题轮展示）：
     - `Current review policy: ...`
     - `Active workflow: ...`
     - `Wired by this Pi host: afterSettle only ...`
     - `Wired L5 controls -> next iteration: ...`
   - 清理工具描述与 `[Execution Surface]` 中的防御/恐吓词汇（`sandbox`、`isolated consultant`、`guard`），用中性工程描述替代：
     - `consult` 描述：[L748](file:///C:/Users/qi/orca/workspaces/layered-harness/frontier-evolution-fixes/packages/cognitive-harness/src/kernel/host_pi.ts#L748) 改为 `"You are a clean-context independent reviewer/researcher. Challenge assumptions with concrete evidence, read workspace files, or run verification probes when useful."`
     - `submit_candidate` 描述：[pi_extension.ts:221](file:///C:/Users/qi/orca/workspaces/layered-harness/frontier-evolution-fixes/integrations/frontier_engineering/pi_extension.ts#L221) 改为 `"Submit a workspace candidate file for the slow external evaluation. Verify locally with bash first; pass allow_retest=true only to re-check evaluation noise."`
2. **[pi_algorithm.py:327-332](file:///C:/Users/qi/orca/workspaces/layered-harness/frontier-evolution-fixes/integrations/frontier_engineering/pi_algorithm.py#L327-L332)（TASK 末段极简化）**：
   ```text
   You can create, edit, and run programs or local benchmarks in the workspace with bash.
   The verified best solution is kept read-only in ./.archive/best<ext> for comparison; other workspace files persist across iterations.
   When ready, call submit_candidate once (defaults to {target_name}, or pass a workspace path; full rewrites are welcome).
   ```

#### 2.3 降频 ADAPT（顺风期零打断）
- [pi_extension.ts:100,211](file:///C:/Users/qi/orca/workspaces/layered-harness/frontier-evolution-fixes/integrations/frontier_engineering/pi_extension.ts#L211)：
  - 默认 `defaultEvolution` 改为：
    ```ts
    { mode: "on_events", onEvents: ["invalid", "no_progress"], minNoProgressStreak: 2, noProgressCooldown: 3, maxRounds: 2 }
    ```
  - 效果：分数正常提升（`improved`）期间 **0 次元层打断**；仅在提交失效或连续 ≥2 轮无进展且距上次审阅 ≥3 轮时才启动轻量 ADAPT。

---

### 层次 2：赋能型 L4 + L5 最小原语（打破局部最优，Wave 2）

在不引入复杂新引擎的前提下，用极小改动把 L4 和 L5 还原为**“跳出局部最优的通用策略方法论”**：

1. **L5 原语一：解耦“最佳已验证交付解（`best`）”与“跨轮探索工作稿（`draft`）”**
   - [eval_state.py](file:///C:/Users/qi/orca/workspaces/layered-harness/frontier-evolution-fixes/integrations/frontier_engineering/eval_state.py#L662-L690) & [pi_algorithm.py:630-634](file:///C:/Users/qi/orca/workspaces/layered-harness/frontier-evolution-fixes/integrations/frontier_engineering/pi_algorithm.py#L630-L634)：
     - 每次 `best` 更新时，同步写入一份只读对比锚点 `./.archive/best<ext>`（例如 `./.archive/best.py`），让任何本地脚本可直接对 `./.archive/best.py` 与当前草稿做同输入成对基准比较；
     - `parentSelection` 新增 **`"keep_draft"`** 模式（与 `"best"` / `"diverse"` / `"root"` / `"latest"` / `<candidate_id>` 并列）：选为 `"keep_draft"` 时**不覆盖**当前 `workspace_target`，允许需要多轮打磨的新算法架构连续演进；
     - 当触发 `"best"` / `"root"` / `"diverse"` 覆盖 `workspace_target` 且工作稿与父本不同字节时，自动把旧工作稿备份为 `./.archive/last_draft_iter<N><ext>`，确保未完成重构绝不静默丢失。
   - [pi_extension.ts:93-97,237-248](file:///C:/Users/qi/orca/workspaces/layered-harness/frontier-evolution-fixes/integrations/frontier_engineering/pi_extension.ts#L237-L248)：
     - `submit_candidate(path=...)` 放宽为允许提交 `workspace_root` 内的任意有效目标草稿文件（如 `draft_v2.py`），默认仍为 `{target_name}`——支持模型在工作区内同时维护多个算法族文件、本地 PK 后直接提交胜者。
2. **L5 原语二：赋能型回合预算调度（`unitTurnBudget`）**
   - [pi_extension.ts:101,251](file:///C:/Users/qi/orca/workspaces/layered-harness/frontier-evolution-fixes/integrations/frontier_engineering/pi_extension.ts#L101) & [host_pi.ts:272](file:///C:/Users/qi/orca/workspaces/layered-harness/frontier-evolution-fixes/packages/cognitive-harness/src/kernel/host_pi.ts#L272)：
     - 在 `wiredControlKeys` 中新增 `unitTurnBudget`（受总墙钟与总调用上限硬保护，允许在 `[default, 2 * default]` 区间内为平台期架构重构轮次动态扩展单轮可用工具调用步数），替代过去只能靠紧缩门禁干预的单一控制面。
     - 同步移除 `verifyBeforeSubmit` 的强硬阻断默认推荐（仅作为显式可选机制，不再诱导 ADAPT 优先加门禁）。
3. **L4 赋能：真实实证型独立探索/反证视角**
   - 依托 B5 修复后的真实子进程 `python_probe` + `read_workspace_file`，L4 `consult(..., readonly_verify=true)` 具备完整的只读代码检视与真实本地小实验能力；
   - 保持 `consult` 对主 Agent 随时可按需拉取，并允许 L5/ADAPT 在连续停滞的平台期通过 `adaptHandoff` / 控制建议（例如切到 `parentSelection: "keep_draft"` 或 `"root"` + 扩大 `unitTurnBudget` + 建议用独立干净视角做假设反证）引导跳出当前盆地。
4. **Agent 入口同步（宪法 Art. 3-1）**：
   - 更新 [pi_adapt_prompt.md](file:///C:/Users/qi/orca/workspaces/layered-harness/frontier-evolution-fixes/integrations/frontier_engineering/pi_adapt_prompt.md#L1-L45)：
     - 移除过时的 `in-process Python tool` / `publish_tool` 描述；
     - 明确 **L1–L3 管复用与客观取证，L4–L5 管跳出局部最优的通用策略与搜索拓扑**；
     - 明确**禁止把 L3/L5 用作限制求解器探索步幅的记账约束或短超时硬门禁**（如“每次只能改一个超参”）；平台期优先使用赋能型原语（`parentSelection="keep_draft"|"root"|"diverse"`、`unitTurnBudget`、沉淀 `.harness_tools/` 本地基准工具、引导干净上下文 L4 实证挑战），无明确高杠杆改进时必须以 `unchanged` 零修改退出。

---

## 3. 设计成本与边界核对

| 维度 | 核对结论 |
| :--- | :--- |
| **改动文件数** | 仅 6 个现有源码/提示文件（`host_pi.ts`、`pi_extension.ts`、`pi_algorithm.py`、`pi_launcher.py`、`eval_state.py`、`pi_adapt_prompt.md`）+ 对应测试文件，**0 个新子系统**。 |
| **Core 领域中立性** | `packages/cognitive-harness/src/kernel/host_pi.ts` 中新增的子进程执行器、窗口修复、冷却修复、`bash_audit`、`unitTurnBudget` 全部 100% 领域无关；Frontier 专属路径/默认值全部留在 `integrations/frontier_engineering/`。 |
| **安全与环境边界** | API Key 仍由 `StreamingBudgetProxy` + `build_clean_env` 物理隔离；僵尸进程由 `kill_process_group` 整组清理；`task_files/`、`.archive/` 保持文件系统只读；隐藏测试集隔离由外层容器/评测基础设施或独立 Unix 用户负责，同机开发测试配合 `bash_audit` 审计日志（实验报告如实标注 `isolation_mode=container (workspace/audit-only)`）。 |
| **可回退性** | 每个 Wave 均可独立通过配置开关或单 commit 回退（`enable_python_tool`、`isolation_mode`、`defaultEvolution` 均保持向后兼容）。 |

---

## 4. 运行前实验协议（遵循 §0 单因子演进，避免混杂归因）

### 4.1 离线免费门禁（功能正确 + 全链路可达，实施后立即运行）
1. `node tools/check_core_boundaries.mjs` → 0 违规。
2. TS + Python 回归与新增强断言测试：
   - **B1 断言**：`FrontierPiAdapter` 接收顶层回执（成功 / 失败 / 异常）后，内核 `events.jsonl` 中 input/receipt/close 共用同一 `unitId`，且成功提交结为 `valid=true` + 精确 `score`。
   - **B2 断言**：ADAPT dossier 的 `unit_tool_summary.calls > 0` 且准确统计本轮 `bash`/`read`/`edit` 次数与耗时。
   - **B3 断言**：`improved` 不触发 ADAPT；`no_progress` 严格满足 `minNoProgressStreak=2` 与 `noProgressCooldown=3`。
   - **B4 + 去噪断言**：发往模型的真实 TASK `systemPrompt` 与 `userPrompt` **不含** `Current review policy`、`Active workflow`、`Wired by this Pi host`、`Wired L5 controls`、`Edit only`、`sandbox`、`isolated consultant`。
   - **B5 + 真实子进程断言**：`enable_python_tool=False` 下，`preflight`、L1 工具与 L4 `consult(readonly_verify=true)` 的 `python_probe` 均在真实独立 Python 子进程中执行，`signal.signal(signal.SIGALRM, ...)` 与标准库子进程均成功返回，无 `"illegal off the main thread"` 错误；`preflight` 自身超时返回明确 `preflight_error` 而不伪装成候选非法。
   - **Wave 2 赋能原语断言**：`./.archive/best<ext>` 只读锚点更新、`parentSelection="keep_draft"` 跨轮不覆盖草稿、`submit_candidate(path="draft_v2.py")` 正常提交且记录准确哈希、`unitTurnBudget` 在上限内正确生效。

### 4.2 远端真实 Provider 分波次 A/B 验收（自主采用 + 净收益，付费预算待用户授权）
为避免一次混入过多因素导致不可归因，建议按**两步对照**（共用已修好 Wave 0 5 个 Bug 的基线快照，防止脏基线污染）：

- **实验 1（Wave 1 主因素：L0 原生 Workspace CodeAct + 去噪 + 降频 ADAPT）**
  - 对照组 A：`Wave 0`（仅修 5 个真相 Bug，保留原 `bwrap`/5s `python_eval`/原 prompt/原高频 ADAPT）；
  - 实验组 B：`Wave 0 + Wave 1`（纯 Workspace + 真实子进程 + 去噪 + 降频 ADAPT）；
  - 任务与预算：先在 JobShop/abz（以及 1 个停滞任务如 Quantum）跑配对对照，固定同一模型/provider/推理设置、相同总墙钟与调用上限；
  - 观测主指标：① 首次产出有决策价值的本地成对对比证据的轮次/耗时；② 元层调用与 token 占比（预期 ≤10%）；③ 是否出现自发硬件/环境探测与跨算法族重构尝试；④ 截止预算的最佳有效正式分数与总父子成本。
- **实验 2（Wave 2 主因素：赋能型 L4 实证 + L5 搜索拓扑解耦与预算调度）**
  - 对照组 B（Wave 1 胜出基线） vs 实验组 C（`Wave 1 + Wave 2`）；
  - 观测主指标：① 平台期后是否能保留并迭代新架构草稿（不再被单亲 `best` 覆盖）；② L4 `consult` 带真实 `python_probe` 实证被采用并促成主线切换/证伪的次数；③ 平台期后的分数突破幅度与父子总耗时。
- **负例与推翻条件**：
  - 若在短任务/低收益场景下引入 Wave 2 导致无效探索增多、总成本上升且中位正式分下降，则保持 `keep_draft` 与 `unitTurnBudget` 为平台期按需触发，不提升为顺风期默认。

---

## 5. 实现与验证状态

| 证据层级 | 状态 | Provider / environment | 产物及结论边界 |
| :--- | :--- | :--- | :--- |
| 功能正确 | 未验证（待实施） | 本地 Node + Python 离线测试 | 计划覆盖 5 个 Bug 修复 + Wave 1/2 单元测试与边界检查 |
| 全链路可达 | 未验证（待实施） | 本地真实 Pi CLI RPC + 脚本模型 | 计划验证 TASK/ADAPT 真实请求载荷、子进程 `SIGALRM`、草稿保留与提交链路 |
| 自主采用 | 未验证 | 待授权远端真实 Provider 运行 | 仅真实 run 日志可证明模型是否自发本地成对对比、采用 L4 实证与跳出局部最优 |
| 净收益 | 未验证 | 待授权远端配对 A/B 运行 | 须按父子总成本、总耗时与有效正式分对比，不以离线测试或单次样本替代 |

---

## 6. 交付决定与关联 Backlog

- **当前状态**：已完成跨源诊断、4 种机制定位校准与最小化设计收敛；尚未修改运行代码。
- **推荐下一步**：
  1. 先在 `tools-only/frontier-evolution-fixes` 实施 **Wave 0 + Wave 1 + Wave 2** 代码改造（6 个文件，保持开关可按 Wave 独立消融），跑通全部离线功能与全链路强断言门禁；
  2. 冻结快照后，按 §4.2 在远端授权预算下先跑实验 1（Wave 1）、再跑实验 2（Wave 2）。
- **关联 Backlog**（[deferred-research-todos.md](../deferred-research-todos.md)）：
  - **B / C（子 Agent 研究与父子通信）**：本设计通过修复 L4 `python_probe` 真实子进程执行，先解决单 L4 独立实证可用性；多 L4 并发扇出（及可选 Pi `codemode` 胶水）留作后续验证项。
  - **D（上下文压缩与跨轮连续性）**：本设计通过 `./.archive/best<ext>` + `keep_draft` 保留未完成探索草稿与工作区实验脚本，降低换父本/压缩导致的实验状态丢失风险；压缩前后反证保留仍需真实长跑验证。
