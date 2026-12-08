# Meta-harness 开发设计方案：Frontier 自进化闭环直接修复（收敛版）

日期：2026-12-08（Asia/Shanghai）。状态：**设计收敛完成，待逐批授权实施（未修改运行时代码，四层证据未验证）**。
工作树基线：分支 `tools-only/integrate_arc_frontier_features-3`，`HEAD = 2c006ad`。
按 [开发流程](../development-workflow.md) 与 [变更模板](../templates/meta-harness-change.md) 维护。关联：[最小自进化系统设计](./2026-12-05-minimal-self-evolution-kernel.md) · [Batch 1 工程加固](./2026-12-08-frontier-self-evolution-batch1.md) · [延后研究待办 A/C/D](../deferred-research-todos.md)。

---

## 一、问题与命题

### 1.1 真实观测与 `2c006ad` 中的 5 处真实闭环断链

**证据声明**：运行现象来自用户在第三方 Frontier 评测上的汇总报告（未读取任何题库/评分器源码，未运行付费实验）；代码断点来自对 `2c006ad` 源码的核查。

第三方 Frontier 运行暴露的 10 项问题（平台期缺高阶探索、423 候选中 126 个重复、组件展示 1014 次仅用 10 次、`wireless` 无 `bwrap` 失能、`robotics` 157k–170k 返回空停在第 3 候选、演化被 102400 卡死、缓存/改 docstring/no-op 保分；评审未闭环、上下文反杀演化、双循环脱节、缺系统防重复、缺因果归因），在代码里对应 **5 处具体断链**：

1. **活不到闭环**：
   - 上下文只压缩旧历史、不管本轮大源码与回执（[host_serve.ts](../../packages/cognitive-harness/src/kernel/host_serve.ts#L705-L767)、[#L1255](../../packages/cognitive-harness/src/kernel/host_serve.ts#L1255)），`prompt` 正文重复塞两次（[#L680](../../packages/cognitive-harness/src/kernel/host_serve.ts#L680)），`anchors()` 全量展开（[continuity_state.ts](../../packages/cognitive-harness/src/kernel/continuity_state.ts#L101-L107) 经 [semantic_compaction.ts](../../packages/cognitive-harness/src/semantic_compaction.ts#L35-L36) 越压越大）；HTTP 400 重试粗暴截为 `[0, last]` 易丢掉 `Task + code`（[host_serve.ts](../../packages/cognitive-harness/src/kernel/host_serve.ts#L884-L894)）；大输入空 `content` 不重试（[#L936-L939](../../packages/cognitive-harness/src/kernel/host_serve.ts#L936-L939)），连错 3 次停在第 3 候选（[algorithm.py](../../integrations/frontier_engineering/algorithm.py#L260-L269)），`evolve` 报错直接退出（[#L526-L540](../../integrations/frontier_engineering/algorithm.py#L526-L540)）。
   - Linux 下沙箱硬编码 `bwrap`（[python_workspace.ts](../../packages/cognitive-harness/src/kernel/python_workspace.ts#L41-L55)、[host_serve.ts](../../packages/cognitive-harness/src/kernel/host_serve.ts#L183-L199)），`getWorkspace()` 失败不缓存（[#L117-L124](../../packages/cognitive-harness/src/kernel/host_serve.ts#L117-L124)）；`precheck` 因沙箱不可用抛错时，[algorithm.py](../../integrations/frontier_engineering/algorithm.py#L360-L376) 把候选直接判 `valid: 0` 并跳过官方评测。
2. **纵容重复与假改**：
   - [algorithm.py](../../integrations/frontier_engineering/algorithm.py#L355-L399) 计算了字节 `duplicate_of`，却不拦截、照常评测并计入 `evaluated_candidates`，且 `score_record_improved` 未排除重复体，评测波动可刷新 `best_score`；仅查字节哈希也拦不住改 docstring/注释/空行的保分提交。
3. **`evolve` 瞎着眼评审，且拧不动下一轮 `propose`**：
   - [algorithm.py](../../integrations/frontier_engineering/algorithm.py#L428-L431) 算好了 `parent -> candidate` 的 `diff`，却被 [host_serve.ts](../../packages/cognitive-harness/src/kernel/host_serve.ts#L315) 的 `filter(([key]) => key !== "diff")` 直接删掉；
   - `handoffBlock` 与 `Active harness` 埋在数万字 `Task + code` 最底部（[host_serve.ts](../../packages/cognitive-harness/src/kernel/host_serve.ts#L656)）；已定义的 `openQuestions`（[continuity_state.ts](../../packages/cognitive-harness/src/kernel/continuity_state.ts#L7-L10)、[#L70-L82](../../packages/cognitive-harness/src/kernel/continuity_state.ts#L70-L82)）未接入主循环；
   - [evolution_gate.ts](../../packages/cognitive-harness/src/kernel/evolution_gate.ts#L169-L173) 强制模型手写完整 TS `// loop-policy-ts-v1` 才能改 `controls`；[algorithm.py](../../integrations/frontier_engineering/algorithm.py#L281-L284) 的 `diverse` 只选非 `best` 最高分（往往仍是近亲）；
   - `propose` 暴露无法调用的 `subagent`（[host_serve.ts](../../packages/cognitive-harness/src/kernel/host_serve.ts#L640)、[#L668](../../packages/cognitive-harness/src/kernel/host_serve.ts#L668)、[#L1123](../../packages/cognitive-harness/src/kernel/host_serve.ts#L1123)），且漏记 `memory` 的 `injected` 回执（[#L927-L929](../../packages/cognitive-harness/src/kernel/host_serve.ts#L927-L929)）。
4. **新检查器上线前不验真**：`evolve` 发布的 `checker`/`preflight` 未经历史有效样本检验就直接进入下轮拦截。
5. **考核记账失真**：[trial_controller.ts](../../packages/cognitive-harness/src/kernel/trial_controller.ts#L7-L16) 只有单一槽位，[kernel_runtime.ts](../../packages/cognitive-harness/src/kernel/kernel_runtime.ts#L100-L108) 批发布相互 `superseded`；[host_serve.ts](../../packages/cognitive-harness/src/kernel/host_serve.ts#L262) 在提案失败后 `unitId` 与 [kernel_runtime.ts](../../packages/cognitive-harness/src/kernel/kernel_runtime.ts#L257) 结算错位。

### 1.2 窄命题、减少的负担与范围界定

- **窄命题**：用通用机制直接修通上述 5 处断链（不写死题目/关键词、不加魔法数字阈值、不造旁路状态）——即让 `propose` 与 `evolve` 在大输入和无 `bwrap` 下稳定运行、在提交前拦住同义重复、让 `evolve` 看得到 `diff` 并能低门槛控制 `propose` 的探索与假设验证、让新检查器先用历史档案验真再挂载、并将考核对齐到准确 `unitId` 与独立组件槽位——即可打通“解题 ↔ 演化”闭环。
- **减少的负担**：模型不再因大输入空回或 `bwrap` 缺失反复试错，也不用写完整 TS 才能切父本/重写模式；重复与误杀检查器在送评前被挡住；`evolve` 与 `propose` 直接共用 `openQuestions` 与真实 `diff`。
- **适用、合理不使用与推翻条件**：
  - 适用：基于 `packages/cognitive-harness/src/kernel/` 与 `integrations/frontier_engineering/` 的任务；
  - 合理不使用：`{"changes": []}` 或不修改 `Policy` 永远合法；0 历史样本时历史回放安全跳过；
  - 推翻条件：出现 [check_core_boundaries.mjs](../../tools/check_core_boundaries.mjs) 越界；降级丢失核心任务或最新失败事实；规范哈希或历史回放误杀结构/语义不同的合法提交；真实对照（待后续授权）闭环未改善。
- **范围与非目标**：仅改 `packages/cognitive-harness/src/kernel/`、`integrations/frontier_engineering/` 及对应测试；不触碰冻结 ARC 路径（`demo/arc_thin_*`、`demo/pi_arc_agi_3_*`、`demo/arc_layered_*`），不添加症状关键字黑名单、强制组件产量或第 7 类载体，本阶段不执行付费运行。

---

## 二、设计与成本：只做直接打通闭环的 5 项通用修复

将全部改动收敛为 **4 个单因素可验证批次（B1–B4）**，全部沿用既有的 `Event`、`Component`、`role`、`Policy` 与 `Host` 服务。

### 2.1 修复 1（B1）：让 `propose` 与 `evolve` 活下来（上下文止爆 + 无 `bwrap` 可用）

1. **上下文按优先级瘦身与保核心重试**（[host_serve.ts](../../packages/cognitive-harness/src/kernel/host_serve.ts)、[continuity_state.ts](../../packages/cognitive-harness/src/kernel/continuity_state.ts)、[semantic_compaction.ts](../../packages/cognitive-harness/src/semantic_compaction.ts)、[algorithm.py](../../integrations/frontier_engineering/algorithm.py)）：
   - 消除 `prompt` 正文在 `systemMessage` 与 `Active harness` 的双重注入；跨轮历史只留每周期简洁元数据摘要；给 `anchors()` 与单条 `Action receipt` 设上界（超长内容留头尾并附 `read_process_evidence` 指针）。
   - 将每次请求块按优先级组织（**不可删：系统契约/任务目标/最新失败与 `openQuestions`；可降级为索引：当前工件源码 → 组件与诊断详情 → 历史回执**）：预检超窗、HTTP 400 或大输入返回空 `content` 时，**按统一比例缩容重排（逐级把可降级区转为索引/大纲并引导在沙箱读 `candidate_code` 或 `read_process_evidence`）并带低推理挡位重试一次**，彻底替换掉会丢弃 `Task + code` 的 `[0, last]` 截断；`evolve` 超限走同一降级重试。
2. **无 `bwrap` 照样跑自进化核与预检，基建故障不误杀**（新增 `wasi_python_kernel.ts`、修改 [python_workspace.ts](../../packages/cognitive-harness/src/kernel/python_workspace.ts)、[host_serve.ts](../../packages/cognitive-harness/src/kernel/host_serve.ts)、[algorithm.py](../../integrations/frontier_engineering/algorithm.py)）：
   - 利用仓库已有 [python.wasm](../../package.json#L9) 与 Node 内置 `node:wasi`，在 `worker_threads` 中提供零宿主机文件/env/网络、仅挂载 `/scratch` 的持久化 WASI CPython 核（与 `PythonKernel` 行协议同构，直接兼容 [workspace_tool_bridge.py](../../packages/cognitive-harness/src/workspace_tool_bridge.py)）。
   - 启动一次性探测并缓存两项能力：**自进化执行核**（有可用宿主隔离则用之，无 `bwrap` 自动使用 WASI 并如实告知纯 stdlib 边界）与**宿主算力**（`bwrap`/Windows Sandbox 不可用时诚实关闭，不反复报错）。
   - 全链路明确区分“沙箱/进程跑不起来的基础设施故障（`infra_fault`）”与“工具完成执行并返回 `ok: false`”：基础设施故障只写入事件日志并**放行至官方评测**，不再判候选 `valid: 0`。

### 2.2 修复 2（B2）：提交门口掐死重复与假改

- **可选规范哈希接口**（[domain_adapter.ts](../../packages/cognitive-harness/src/kernel/domain_adapter.ts) & `integrations/frontier_engineering/`）：在 `DomainAdapter` 增加可选 `canonicalArtifactHash?(artifact)`（及 `artifactDistance?(a, b)`）。Frontier 实现通用语言归一化：Python 用 `ast` 去 docstring 后序列化；C-like 源码词法去 `//`/`/* */` 注释与非字符串空白；其余去空行与首尾空白。
- **轮内拦截 + 严禁刷新最优分**（[runtime.ts](../../integrations/frontier_engineering/runtime.ts) & [algorithm.py](../../integrations/frontier_engineering/algorithm.py)）：在 `propose` 提交边界同时比对历史字节 `sha256` 与 `canonical_sha256`（含父本），命中即当轮打回要求实质修改，不送 `paired_score`、不扣 `evaluated_candidates`；耗尽重改记 `duplicate_rejected`（设安全跳过上限）。修补 `score_record_improved`，强制要求非字节重复且非规范重复。
- **通用重复信号**（[diagnostic_snapshot.ts](../../packages/cognitive-harness/src/kernel/diagnostic_snapshot.ts) & [policy_engine.ts](../../packages/cognitive-harness/src/kernel/policy_engine.ts#L5-L6)）：`DiagnosticSnapshot` 汇总重复/规范等价被拦计数与相对父代编辑距离，`PolicyEvent.signals` 增加 `"repetition"` 信号及时触发 `evolve`（不写死任何领域反作弊关键词或字面量字节阈值）。

### 2.3 修复 3（B3）：真正打通 `evolve → propose` 闭环 + 检查器上线前历史试跑验真

1. **让 `evolve` 看到真实 `diff`**：移除 [host_serve.ts](../../packages/cognitive-harness/src/kernel/host_serve.ts#L315) 对 `diff` 的过滤，将最近候选相对父本的紧凑 `diff`（超长截断并附 `read_process_evidence(source="candidate")`）直接注入 `evolve`。
2. **让 `evolve` 低门槛拧动下一轮探索方向**：
   - 在 [evolution_gate.ts](../../packages/cognitive-harness/src/kernel/evolution_gate.ts#L169-L173) 与 [domain_policy.ts](../../packages/cognitive-harness/src/domain_policy.ts) 允许 `orchestration` 载体同时接受可执行 `// loop-policy-ts-v1` 与符合 [layered_orchestration_contract.ts](../../packages/cognitive-harness/src/layered_orchestration_contract.ts#L47-L164) 同一 `validateResult`/`resolvePolicy` 契约的**声明式 `Policy` JSON**——无需手写 TS 即可直接修改 `controls`（如 `parentSelection`、`editMode`）、工作集与 `evolution`，且完整纳入版本管理与 Trial 考核（零旁路）。
   - 修复 [algorithm.py](../../integrations/frontier_engineering/algorithm.py#L281-L284) 的 `parentSelection = "diverse"`：基于 `artifactDistance` 与谱系在有效非最优候选中挑选结构差异最大/未充分探索分支（全库同质则回退 `root`）。
3. **接通已有 `openQuestions` 并置顶到 `propose`**：打通 [continuity_state.ts](../../packages/cognitive-harness/src/kernel/continuity_state.ts#L70-L82) 的 `openQuestions` 读写，`evolve` 可开设/更新/关闭问题；处于 `open` 的问题置顶展示在下一轮 `propose` 最前方（不再埋在源码之后）；`settle` 自动将本轮结果引用追加到活跃问题回传给下次 `evolve`。
4. **按能力暴露与补全记账**：[host_serve.ts](../../packages/cognitive-harness/src/kernel/host_serve.ts#L640) 按当前操作真实具备的调用能力过滤展示（`propose` 不展示不可调的 `subagent`）；为 `memory` 注入补齐 `injected: true` 回执（[#L927-L929](../../packages/cognitive-harness/src/kernel/host_serve.ts#L927-L929)）。
5. **新检查器历史试跑验真**：在 `DomainAdapter` 增加可选 `replaySamples?(log)`，挂载 `evolve` 发布的 `checker`/`preflight`/`digest`/`memory[verify]` 前，在隔离核内对已有历史样本免费回放一遍：崩溃或误杀任一历史有效样本时，当场在 `evolve` 轮内退回反例样本 ID 要求修订（0 历史样本跳过）。

### 2.4 修复 4（B4）：把考核与归因账算准

- **单调 `unitId` 与 `abort_unit`**：`algorithm.py` 分配单调 `unit_id` 贯穿全链；提案失败或重复跳过发零模型调用的 `op: "abort_unit"`（`provenance: "host"`）闭合该单元，杜绝编号漂移与伪造失效。
- **多槽位并发 `TrialController`**（[trial_controller.ts](../../packages/cognitive-harness/src/kernel/trial_controller.ts) & [kernel_runtime.ts](../../packages/cognitive-harness/src/kernel/kernel_runtime.ts)）：按 `${kind}/${name}` 并行跟踪多个活跃试用（兼容旧单槽位存档），并在多组件同期试用时标注 `confounded_by`。
- **分载体归因投影**（[process_evidence.ts](../../packages/cognitive-harness/src/process_evidence.ts) & [event_log.ts](../../packages/cognitive-harness/src/kernel/event_log.ts)）：分开呈现工具回放/在线拦截数、`memory` 验证证明数、`orchestration` 策略切换前后指标对比，而纯文字 `prompt`/`skill`/`subagent` 明确标为 `associational_only`（不将同窗关联冒充为因果净收益）。

### 2.5 Core 边界与生命周期摘要

- **Core / Adapter 隔离**：严格遵守 [check_core_boundaries.mjs](../../tools/check_core_boundaries.mjs#L47-L48)，`packages/cognitive-harness/src/kernel/` 中只出现通用概念（`artifact`、`ExecutionOutcome`、`canonicalArtifactHash`、`openQuestions`、`Policy`、`abort_unit`、`activeTrials`），所有 Frontier 特定字段映射（如 Python/C++ 归一化细节、`parentSelection`/`editMode`/`paired_score`）全部保留在 `integrations/frontier_engineering/`。
- **生命周期与成本**：所有修复均零额外常驻模型轮次；沿用既有 `modelCallLimit` / `maxWallMs` / `maxTurns` 上限与 `EvolutionGate` 原子事务回滚；不增加新组件种类或强制创作门禁。

---

## 三、闭环验收剧本与运行前实验协议

- **目标证据层级**：当前为**设计收敛完成（四层均“未验证”）**；每个批次按 B1 → B2 → B3 → B4 依次完成免费离线功能+链路回归后，再等待用户授权预算开展真实对照。
- **核心闭环验收剧本（离线先验证全链可达，后续作为真实对照判据）**：
  1. **无 `bwrap` 存活与隔离**：屏蔽 `bwrap` 时自动启用 WASI 核跑通 `python_eval` + `@tool` + `preflight` 且禁止读宿主机路径；禁用 WASI 时基础设施错误放行权威评测而非判 `valid: 0`。
  2. **超大输入与窄窗存活**：`propose` 输入 180k 工件及 `evolve` 长累积上下文触发降级与空回复重试后仍保留任务主干并完成有效交付。
  3. **防重复保真**：原样提交、Python 改 docstring、C++ 改注释在 `propose` 轮内全部打回；耗尽重试记 `duplicate_rejected` 且评测波动不可刷高 `best_score`。
  4. **完整闭环联动**：无进展/重复触发 `evolve` → `evolve` 真实看到候选 `diff` 与重复信号 → 写入 `openQuestions` + 声明式 `Policy`（切换 `diverse`/`rewrite`）或通过历史试跑门禁的 `preflight` → 下一轮 `propose` 顶部立刻看到该问题、实际获得异质/根父本或激活 `preflight` → `settle` 准确将结果回填 `openQuestions` 并独立考核各组件 Trial（正确标出 `confounded_by` 与 `associational_only`）。
- **负例覆盖**：0 改动不动点（`changes: []`）、合法 1 行实质修改不被误拦、0 历史样本时回放跳过、`abort_unit` 不伪造 `evaluator` 失效、误杀历史有效样本的 `checker` 在轮内被退回。
- **免费离线校验命令（工作区根目录，PowerShell，`PYTHONPATH=src`）**：
  - `npx tsc -p tsconfig.harness.json`、`npm run check:boundaries`、`git diff --check`
  - `$k=(Get-ChildItem tests/kernel_*.test.ts).FullName; node --experimental-transform-types --test --test-concurrency=1 $k`
  - `node --experimental-transform-types --test --test-concurrency=1 tests/frontier_domain_policy.test.ts tests/workspace_tool_bridge.test.ts tests/domain_adapters.test.ts tests/clbench_extension.test.ts`
  - `$env:PYTHONPATH="src"; python -m pytest tests/test_frontier_cognitive_adapter.py tests/test_frontier_empty_truncation.py -q --tb=short`
- **真实模型实验协议**：基线 `2c006ad` vs 迭代版本；模型、任务集、预算与停止规则**待用户后续另行授权确认**。

---

## 四、实现与验证状态与交付决定

| 证据层级 | 状态 | Provider / environment | 产物及结论边界 |
| :--- | :--- | :--- | :--- |
| 功能正确 | 未验证 | 无（设计收敛完成） | 待 B1–B4 实施后通过本地单测与负例验证 |
| 全链路可达 | 未验证 | 无（设计收敛完成） | 待 B1–B4 实施后通过 mock HTTP + 真实 `runtime.ts`/`algorithm.py` 验证 |
| 自主采用 | 未验证 | 无（设计收敛完成） | 待离线通过后在用户授权预算下跑真实对照 |
| 净收益 | 未验证 | 无（设计收敛完成） | 待同预算独立重复对照评估任务得分与总成本 |

- **已支持与未支持的声明**：已完成 `2c006ad` 源码断链核查与设计收敛；未改动任何运行时源码，四层证据均未验证。
- **决定与下一步**：确认后立即从 **B1（上下文止爆与保核心重试 + WASI 自进化核与 `infra_fault` 隔离）** 开始实施并跑通本地离线验收。
- **关联 backlog**：关联 [延后研究待办](../deferred-research-todos.md) 的 **A（适配器与沙箱执行边界）** 与 **D（有界上下文与跨降级连续性）**；本设计不改变其未完成状态。
