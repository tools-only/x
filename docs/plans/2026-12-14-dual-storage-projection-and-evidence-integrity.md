# Meta-harness 变更记录：双存储统一投影、去宿主机械背书、内部失败与外部错误分离

日期：2026-12-14（Asia/Shanghai）。状态：实现（工程验证通过、真实 run 未验证）。
按 [开发流程](../development-workflow.md) 使用。可判定内容；不适用项附一句理由。

## 问题与命题

- 真实失败/机会及材料：
  - 双存储（实测，非缺陷）：`<root>/harness` 下并存两套证据存储 —— kernel 的 `facts.json`（`FactLedger`）与 host 的 `fact-ledger.json`、`episode-index.json`；`host_pi.ts` 另在更外层 root 写 `episode-index.json`。用本改动的 `readProjectedRunStorage` 扫描 `session-closed-loop/runs/` 下 27 个真实 run dir（其中 5 个同时有 `facts.json` 与 `fact-ledger.json`）：投影 217 条记录，**没有任何 id 出现在两个存储里，冲突数 0**。原因是两个写入者的键空间按构造就不相交：kernel 侧 `continuity_state.ts:58` 写 `unit_<unitId>_<provenance>`（真实样例 `run/unit_4_evaluator`），host 侧 `host_serve.ts:443` 写 `pass-<n>`（真实样例 `run/pass-4`）；同一次失败落成两个不同 id，从不重合。另：`kernel_runtime.ts:47` 构造了 `EpisodeStore(<runDir>/episodes.json)` 但从未 `.append`（该文件内 `episodes.append` 计数为 0，`continuity_state.ts` 只读），真实 run dir 里没有任何 `episodes.json`，因此 kernel 侧 episode 分支目前在生产路径不可达，仅由 fixture 覆盖；episode 文件的真实写入者只有 `host_serve.ts:439`（`harness/episode-index.json`）与 `host_pi.ts:635`（root `episode-index.json`）。
  - 因此这一项是**增量能力，不是对已观测缺陷的修复**：投影只读、给每条记录标注写入者与覆盖，让读取方在一个稳定 id 下看清来源；冲突/对齐分支只被 fixture 触发（`tests/kernel_fact_projection.test.ts:64` 用同一个 key 构造两侧，真实写入者从不会这样），不是被真实数据验证的路径。
  - 机械背书：`kernel_runtime.ts` 曾把校验器返回的局部布尔 `ok` 直接升格为 `supported`/`counterexample`（`value.ok ? "supported" : "counterexample"`），`world_state.ts` 再把 `proof.outcome === "supported"` 直接印成 `SupportedLaws`，`control_plane.ts` 用 `receipt.ok` 计本地验证，`host_serve.ts` 用 `!error` 决定 `empirically_verified`。观察与推测分开：这些代码路径可读，实际被"利用"到什么程度需真实 run 使用记录，未验证。
  - 内部失败：`workspace_tool_bridge.py::_cell` 把编译错误、未解析依赖、运行期异常都塞进同一个 `error` 字符串；`error === null` 只说明外层 cell 正常返回，不代表有东西真的跑过或被量到。
- 窄命题：若把（a）两套证据存储投影成统一只读记录（标注写入者与覆盖，不合并）、（b）校验结论只接受显式 `status` + 完整覆盖、（c）外层 `error` 与内层编译/校验失败分开记账，则 Agent 与宿主不再把"局部布尔/空错误"当成已支持结论或已完成的本地验证，世界状态与过程证据里的每条结论都能追到它的检查者、目标与覆盖。
- 减少的负担：Agent 不再需要自己翻两套文件判断记录由谁写入、覆盖面多大；宿主不再需要在缺失证据时替 Agent 猜测结论是否成立。
- 适用条件、合理不使用条件与推翻条件：适用 —— 有 memory `verify` 声明、有 precheck/consult 探针、有恢复路径读取历史证据。合理不使用 —— 直接 `store.recordProof` 写入且带 `evidenceRefs` 的结论仍按原样列为 SupportedLaws（直接证据不经过宿主翻译）；无 `checks` 的旧 receipts 不改变既有渲染；不需要跨存储看来源时可直接读原文件，投影不是必经路径。推翻 —— 若真实 run 中 Agent 因 `unknown` 结论增多而停止使用校验器、或投影（`source: "storage"`）从未被查询，则本改动无净收益。
- 范围及非目标：只改 `world_state.ts`、`kernel_runtime.ts`、`process_evidence.ts`、`control_plane.ts`、`host_serve.ts`（最小接入）、新增 `fact_projection.ts` 与测试、`index.ts` 一行导出。不改动既有存储文件路径（`tests/test_frontier_cognitive_adapter.py:2073-2074` 与 `tests/clbench_domain_policy.test.ts:116` 仍按原路径读取），不做破坏性迁移，不改 `tools/check_core_boundaries.mjs`。

## 设计与成本

- 选择与取舍：在不改存储位置的前提下加一层只读投影（`projectRunEvidence` / `readProjectedRunStorage`，外部可读 `fact:`/`episode:` 稳定 id、`source`、`coverage`）；由于实测 27 个真实 run 中两套存储的 id 互斥，这一层目前是增量能力而非缺陷修复，冲突分支只由 fixture 覆盖 —— 保留它是因为它便宜、只读、且让未来任何写入者重合时仍可追踪；校验路径统一为 `checker@version -> target -> result [coverage n]`，`ok` 布尔只留作 witness；`classifyKernelRun`/`supportsVerification` 在 `process_evidence.ts` 内集中分类，宿主只消费分类结果。没有更小改动能同时满足"不改路径""不丢历史""区分内外失败"三项约束。
- 生命周期：记录由 kernel/host 各自写入（不新增写入方，键空间保持互斥）→ 投影在读取时按需生成（`read_process_evidence` 的 `source: "storage"`，宿主未额外调度）→ 校验结论由 `automatic()` 的 verify 分支记录进 receipt `payload.checks` → `world_state` 回读 receipt 重建覆盖 → 宿主在 consult 返回 `verification_check` 与 `epistemic_status`。kernel 侧 `episodes.json` 分支无写入者，投影对它是"存在则读"，不视为生产路径。退役条件：若真实 run 显示该投影未被查询且 `checks` 行未被引用，则保留调用点（`source: "storage"`、`Checks (...)` 行）而不拆除。
- 首次获益路径：Agent 调 `read_process_evidence(source="storage")` 或在 WorldState 里读 `Checks` 行 → 看到检查者与覆盖不足 → 决定补一次显式校验而不是继续假设。
- 新增与移除：新增一个可查询证据源、WorldState 一行 `Checks` 渲染、receipt `payload.checks`、trace `kernel_inner_failure` 行、process evidence 两个计数（`innerFailureChecks`）；移除宿主对局部布尔的结论翻译。常驻提示只增加一句来源说明（`storage (...)`），无新门禁、无新 worker、无新必填字段。
- 权限/版本/环境边界：`beforeToolCall` 的 `verifyBeforeSubmit` 门禁保留，但现在只有"干净运行"才计数（内层失败不计）；预算、版本、权限检查未改动。
- 放弃与恢复：若真实 run 显示结论长期停在 `unknown` 导致任务退化，回退点是 `kernel_runtime.ts` verify 分支与 `world_state.ts` 的 `supported` 判定（两处独立可回）；历史 `events.jsonl` 不受影响，可重放重建。

## 运行前实验协议

- 目标证据层级：本次只到"功能正确"与"全链路可达"（单元测试 + 脚本化边界测试）。自主采用与净收益未验证。
- 主要变量与比较器：主要假设 —— 显式结论 + 覆盖门槛使宿主不再产出无覆盖的 `SupportedLaws`/`empirically_verified`。比较器为改动前后同一套 `tests/kernel_*.test.ts`（163 → 173，新增 10 条针对本改动）。无真实 provider 对照臂。
- 运行版本与预测：工作树 `tools-only/se-semantics-projection` 基线提交 2463a2a，脏树 diff 见本记录"改动入口"。预测：既有 163 条全部保持通过；若失败则说明门槛过严（例如直接 `recordProof` 的合法结论被降级）。
- 模型/provider/推理配置、任务和初态：未运行真实 provider；脚本化 serve/consult 边界由 `tests/kernel_host_serve_resilience.test.ts` 提供。
- 独立样本与运行顺序：不适用（无真实样本）。
- 总预算与停止规则：仅本地测试，无付费调用。
- 主要指标与判定标准：`node --experimental-transform-types --test --test-concurrency=1 tests/kernel_*.test.ts` 通过率 100%，新增测试覆盖三项命题；允许的退化：无。
- 负例：无 memory 声明的 run、无 `checks` 的旧 receipt、校验器缺失（`@unavailable`）、内层编译失败但外层 `ok`、只读投影遇到缺失/损坏文件。
- 遥测及材料：`harness/model-trace.jsonl` 的 `kernel_inner_failure` 行、`process-evidence.jsonl` 的 `precheck_checks`、`events.jsonl` 的 receipt `payload.checks`。

## 实现与验证

- 改动入口及实际行为：
  - `packages/cognitive-harness/src/kernel/fact_projection.ts`（新）：`projectFactRecord`、`projectEpisodeRecord`、`projectRunEvidence`、`readProjectedRunStorage`；id `fact:<scope>/<key>`、`episode:<receiptSequence>`；`coverage` 只描述证据跨度；同 id 多份保留并标 `conflict: true`（该分支在本树 27 个真实 run 上从未触发，仅由 fixture 覆盖）；缺失或损坏文件降级为 absent。
  - `packages/cognitive-harness/src/process_evidence.ts`：`classifyKernelRun` / `supportsVerification`；`ProcessCheck` 增加可选 `outcome`/`failure`/`diagnostic`；`acceptedChecks` 只计干净检查，新增 `innerFailureChecks`。
  - `packages/cognitive-harness/src/kernel/kernel_runtime.ts`：verify 循环改为逐检查记录 `checker/target/result/witness/coverage`，局部布尔降级为 `unknown`，`outcome` 默认不再为 `supported`；receipt `payload.checks` 落盘。
  - `packages/cognitive-harness/src/kernel/world_state.ts`：belief 增加 `checks`/`coverage`；`supportedLaws` 需显式结论且覆盖完整；新增 `Checks (n): checker -> target -> result [coverage n(, incomplete)]` 行。
  - `packages/cognitive-harness/src/kernel/control_plane.ts`：本地验证仅在 `ok && outcome==="ok" && failure==="none"` 时计数。
  - `packages/cognitive-harness/src/kernel/host_serve.ts`：precheck/consult 接入分类；`epistemic_status` 改由 `supportsVerification` 决定并附 `verification_check`；`read_process_evidence` 新增只读 `storage` 源。
  - `packages/cognitive-harness/src/index.ts`：导出 `fact_projection.ts`。
- 功能/相关回归检查：
  - `node --experimental-transform-types --test --test-concurrency=1 tests/kernel_*.test.ts` → tests 173, pass 173, fail 0（基线为 163/163）。
  - 新增 `tests/kernel_fact_projection.test.ts`（4 条）与 `tests/kernel_verification_evidence.test.ts`（5 条）；`tests/process_evidence.test.ts` 增 2 条、2 处 deepEqual 补 `innerFailureChecks`；`tests/kernel_host_serve_resilience.test.ts` 增 1 条 `read_process_evidence source=storage` 脚本化 serve 测试。
  - 相邻套件 `tests/kernel_control_plane|host_serve_resilience|workflow_runtime|event_log|diagnostic_snapshot|clbench_extension`：100/100 通过。
  - `node tools/check_core_boundaries.mjs`：与本改动前相同的 3 条既有违规（`host_serve.ts` 的领域字段过滤/简报/`evaluated_history`），未新增。
  - 既有失败（与本改动无关，改动前 stash 验证同样失败）：`tests/frontier_domain_policy.test.ts` 6 条、`tests/ppt_demo.test.ts` 与 `tests/clbench_domain_policy.test.ts` 共 8 条，均因 `integrations/` 侧未在本工作树同步。
- 真实 run 对照：本次未运行新的 provider 会话（任务不允许付费 run）。只用 `readProjectedRunStorage` 对 `session-closed-loop/runs/` 下已有的 27 个 run dir 做了一次只读测量（非新执行）：投影 217 条记录，0 个共享 id、0 个冲突，5 个目录同时含 `facts.json` 与 `fact-ledger.json`，没有任何目录含 `episodes.json`。结论：投影在真实产物上可运行，但未观测到需要对齐或合并的情形，它是能力而不是缺陷修复；verify/consult 的语义变更仍仅由脚本化边界测试支撑。
- 机会漏斗与断点：机会分母 = 每次 verify/precheck/consult；识别 = receipt `checks` 与 trace `kernel_inner_failure`；投入 = 每条检查一次 tool 调用（原本也已发生）；候选/装配 = WorldState `Checks` 行与 evidence `storage` 源；语义使用与反馈 = 未验证（需真实 run 观察 Agent 是否据此改动作）。
- 语义与连续性：本改动后，`unknown` 结论不再被渲染成 SupportedLaws；直接 `recordProof(..., evidenceRefs != [])` 仍为 SupportedLaws（保持既有契约）。压缩前后无新增反证需求。
- 成本与任务结果：无真实任务结果；单元测试为工程诊断，不构成净收益证据。
- 协议偏离：`innerFailureChecks` 为新字段，导致两处既有 deepEqual 断言需同步更新（已在同一提交内完成）；其余字段为可选，旧 fixture 不受影响。

| 证据层级 | 状态 | Provider / environment | 产物及结论边界 |
| --- | --- | --- | --- |
| 功能正确 | 已验证 | 本地 Node 25.5.0 + `--experimental-transform-types`；`session-closed-loop/runs/` 27 个既有 run dir（只读，无新 provider 会话） | 173/173 通过；投影在 27 个真实 run 上投影 217 条记录、0 共享 id、0 冲突 —— 仅证明函数与接线，不证明投影被需要 |
| 全链路可达 | 部分验证 | 脚本化 serve/consult 边界（`kernel_host_serve_resilience`，含新增的 `read_process_evidence source=storage` 脚本化 turn） | `storage` 源由 `tests/kernel_host_serve_resilience.test.ts` 的 "read_process_evidence source=storage returns the projected dual-store records with their writer" 走通真实 serve action（写 `facts.json`/`fact-ledger.json`/`episode-index.json` → 脚本 turn 获取 → 校验 id/source/sourceRef/coverage 与 `next_offset` 分页）；`verification_check` 仍只由脚本 consult 覆盖，未接真实 provider |
| 自主采用 | 未验证 | — | 需真实 run 观察 Agent 是否查询 `storage`、是否因 `unknown` 改动作 |
| 净收益 | 未验证 | — | 需真实 run 对照臂 |

## 交付决定

- 已支持和未支持的声明：支持"宿主不再把局部布尔翻成结论""内层失败不再计入本地验证""两套证据存储可被投影成带写入者与覆盖的只读记录"（均有单测）。投影这一项是能力而非修复：在 27 个真实 run dir（5 个同时含两套事实存储）上投影 217 条记录，0 个共享 id、0 个冲突，冲突/对齐路径只有 fixture 覆盖，kernel 侧 `episodes.json` 分支目前无生产写入者；不支持任何任务效果、成本收益或"修复了已观测缺陷"的声明。
- 决定与依据：保留为实现态，不升级任何默认；未做 commit/merge/push（任务约束）。
- 累积结论：确认了三条路径的机械翻译确实存在并可被单点移除；否定了"`error === null` 即可作为验证证据"这一隐含假设；否定了"两套存储会把同一事实写成两个互相矛盾的 id"这一先前的推测 —— 实测两套 ID 空间互斥（`unit_<id>_<provenance>` vs `pass-<n>`），且 kernel `episodes.json` 无写入者，所以投影目前只增加可追溯性；仍未知 Agent 在真实 run 中如何回应 `unknown` 结论与 `storage` 源。
- 剩余验证与下一可证伪检查：在同一源码快照上跑一次真实 provider 会话，统计（a）`verification_check.complete=false` 后下一步动作是否改变，（b）`read_process_evidence(source="storage")` 的实际调用与命中，（c）`SupportedLaws` 数量变化与任务得分的关系。预算需用户另行授权。
- 关联 backlog：无新增；`docs/deferred-research-todos.md` 的 D 项（上下文连续性）与本改动的投影读取点相关，但未在此实现其检查清单条目。
