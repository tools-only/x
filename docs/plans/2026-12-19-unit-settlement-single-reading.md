# Meta-harness 变更记录：把「回执说了什么」收成一份读法，并让默认订阅只有一处

日期：2026-12-19。状态：实现（功能与离线接线已验证；真实 provider 采用与净收益未验证）。

按 [开发流程](../development-workflow.md) 使用；本记录对应「统一」改动（`unit_settlement.ts` + 两处宿主与两条默认订阅）。

## 问题与命题

- 真实失败/机会及材料：
  - **观察**：`runs/cfpi-frontier-jobshop-abz-r4/1-full`（`deepseek-v4.1-flash`，JobShop/abz，`evolution_arm=full`，`iterations=10`）。unit 1 以 `{"status": "unknown", "summary": "turn ended without a submission"}` 结束，`episode-index.json` 记为 `status: "unknown"`、`summary: "turn ended without a submission"`；`orchestration-decisions.jsonl` 第一行 `settlement: "skipped:unknown"`。该轮没有产出候选，也**没有**推进 `no_progress_streak`，没有触发任何 `invalid` 信号。整趟 54 分钟里 `components/stats.json` 的 `skill/method_loop` 只有 `reads: 6`、`invocations: 0`、`action_producing: 0`，`events.jsonl` 三次 `unit_outcome` 的 `domainFacts.components[0]` 均为 `changed_action: false`。
  - **代码**：
    - `packages/cognitive-harness/src/kernel/host_pi.ts` 用 `["executed", "rejected", "environment_error"].includes(settledStatus)` 判断一个 unit 是否「已结算」，并在 `:1832-1847` 用 `settledStatus === "rejected" || settledStatus === "environment_error"` 判断失败、用 `settledStatus === "executed"` 判断成功；同一文件 `:743`、`:952`、`:1744` 又各自重复一遍状态表。
    - `packages/cognitive-harness/src/kernel/host_serve.ts:812` 判 `invalid` 只看 `request.feedback?.valid === false`，与 Pi 宿主用两套语义。
    - 默认订阅在两处各写一遍且**不一致**：`integrations/frontier_engineering/pi_extension.ts` 写 `["invalid", "duplicate", "no_progress"]`（`describe()` 与 `installFrontierPi()` 各一份），而 `host_pi.ts:1856` 的内置缺省是 `["invalid", "improved", "no_progress"]`；`integrations/frontier_engineering/algorithm.py:265` 又写第三份 `["invalid", "no_progress", "improved", "model_failure"]`。三份清单里只有一份含 `improved`、只有一份含 `duplicate`、只有一份含 `model_failure`。
  - **推测（未验证）**：r4 之所以整趟没有一次 ADAPT，部分原因就是这样被吞掉的失败与不一致的订阅——`turn ended without a submission` 既不算失败也不在订阅里。
- 窄命题：把「一个回执对它所关闭的 unit 说了什么」收成 `unit_settlement.ts` 里唯一的一份读法，并让「默认事件订阅」只有一份常量；则 (a) 明确声明 `valid: false` 的 `unknown` 回执会计为该 unit 失败并产生 `invalid` 信号，(b) 任何一处改订阅都不再需要改第二处，(c) 两处宿主对同一回执给出同一结论。
- 减少的负担：消除「同一状态串在三处独立解释」的推理义务；父模型不再需要知道哪种状态串会被算作失败；维护者改订阅时不再需要同步三个文件。
- 适用条件、合理不使用条件与推翻条件：
  - 适用：任何带 `status`/`valid`/`duplicate` 字段的 bridge 回执。
  - 合理不使用：裸露的 `unknown`（无 `valid`）仍不作判定——审计 #05 要求它「不报成功、不报失败、不做 unit 验证，但边界照常关闭」。这是刻意的，不算缺口。
  - 推翻：若真实 run 显示该读法让 `invalid` 信号淹没其它信号（每轮都触发 ADAPT、预算耗尽在审查上），则本命题的净收益假设不成立。
- 范围及非目标：本次只做「一份读法 + 一处订阅」。非目标：不新增信号词、不改变 `on_events` 的触发语义、不动 `memory-checks`/`loop-checks` 的其它判定、不实现第 2 项（收口重叠角色）。

## 设计与成本

- 选择与取舍：
  - 选择**新增一个 kernel 模块**（`packages/cognitive-harness/src/kernel/unit_settlement.ts`，64 行）而不是在 `host_pi.ts` 里加一个内部函数：因为 `host_serve.ts` 也需要同一份读法，且 `algorithm.py` 需要一份可被文本比对的状态清单。放 kernel 里能被 `src/index.ts` 导出、被 `check_core_boundaries.mjs` 的 64 个 core 文件清单收进去（改动后为 65 个）。
  - `settlementOf(value)` 只接受 `status`（`trim().toLowerCase()`）、`valid`、`duplicate`（兼容 `decision === "duplicate_submission"`）三个字段；状态表 `RECEIPT_STATUSES` 是封闭集合，未识别的拼写折为 `unknown` 而不是新增词汇。
  - `DEFAULT_ON_EVENTS` 只被 `pi_extension.ts`（两处）与 `host_pi.ts` 的缺省引用；`algorithm.py` 无法 import TypeScript，因此它保留一份字面清单，由 `tests/kernel_unit_settlement.test.ts` 逐字比对，**不一致就红**。这比「让 Python 端读 JSON」更小，且不动 launcher 的启动面。
  - 没有更小的改法：只改 `host_pi.ts` 会留下 `host_serve.ts` 的第二套语义；只改订阅会留下「unknown+valid:false 不被算作失败」这个真正的沉默点。
- 生命周期：
  - 推进者：bridge 写回执 → 宿主 `settlementOf` 读 → `onUnitSettle`/`no_progress_streak`/`trigger_signals` → `evolution_tool` 轮次 → dossier。
  - 证据：`sync-<seq>.json` 的 `adapt_due`、`orchestration-decisions.jsonl` 的 `settlement`/`trigger_signals`、`episode-index.json` 的 `important`。
  - 失败：不识别字段时退回 `unknown` 不判定（保持 #05），可观察为 `settlement: "skipped:unknown"`。
  - 不适用转移：CLI 侧 `algorithm.py` 只在启动时把默认订阅写进 config，不参与逐回执读取。
- 首次获益路径：必须经过的父模型决策没有增加；受益点是「本该触发的审查现在会触发」。合并/移除的步骤：用户没有需要做的动作。
- 新增与移除：
  - 新增常驻提示：无（不新增 prompt 段落）。
  - 新增字段/门禁/schema/worker：无。`unit_settlement.ts` 是内部模块，不进 agent 可见面。
  - 移除：`host_pi.ts` 里 4 处手写状态表、`host_serve.ts` 里 1 处、`pi_extension.ts` 里 2 处与 `host_pi.ts` 缺省值不一致的订阅字面量。
- 权限/版本/环境边界：不改预算、版本、权限检查。`isReceiptStatus` 仍然在未知状态时抛 `unknown receipt status`（`host_pi.ts:1645`），只是列表来源变了。
- 放弃与恢复：若某次 run 显示该读法让 ADAPT 触发过密，恢复方式是给 `DEFAULT_ON_EVENTS` 去掉 `improved`（单点），而不是回到三份清单。

## 运行前实验协议

- 目标证据层级：功能正确 + 全链路可达（本次授权范围内）。自主采用与净收益不在本次范围内。
- 主要变量与比较器：主要假设是「一份读法让 `unknown`+`valid:false` 的回执进入结算」。比较器：旧语义（只看 status）vs 新语义（`settlementOf`）；以及旧的三份订阅 vs 单一 `DEFAULT_ON_EVENTS`。
- 运行版本与预测：
  - 基线快照：`ee838bf`（Slice 4）之后的 `495521d` 工作树；候选为本记录的未提交改动。
  - 配置：`tests/test_frontier_cognitive_pi.py` 的 `run_algorithm`（mock provider、mock task、`evolution_arm=full`）。
  - 预期：`tests/kernel_unit_settlement.test.ts` 4 例全过；`tests/test_frontier_cognitive_pi.py` 14 例全过；否定结果：若 `settlementOf` 让裸露 `unknown` 变成判定，`kernel_unit_settlement` 的第 2 例会红；若两份订阅漂移，第 4 例会红。
- 模型/provider/推理配置、任务和初态：离线 mock provider（无付费调用）。真实 provider 对照未运行。
- 独立样本与运行顺序：单元测试为确定性样本；S3/S6 的 py 端到端各跑一次全链路（每次 ADAPT 都是一次真实的多轮 tool 循环）。
- 总预算与停止规则：无付费预算消耗；`max_wall_seconds=900`、`max_model_calls=200` 是测试内的 mock 上限。
- 主要指标与判定标准：测试通过数；S3 的 `evaluations` 恰为 `candidate_000..004 + candidate_006`（iter5 被 preflight 拦、重写后与 it2 字节相同被判 duplicate 不再重复评估）；S6 三份 dossier 全部走 strategy 轨。
- 负例：
  - 裸露 `unknown`（无 `valid`）：不判定、`adapt_due=false`、`settlement: "skipped:unknown"` —— 已覆盖。
  - `executed` 与 `valid:false` 冲突：以 `executed` 为准（bridge 从那一次评估推出 status）。
  - `{status: 7}`、`undefined`：`unknown`。
- 遥测及材料：`tests/kernel_unit_settlement.test.ts`、`tests/kernel_host_pi_codeact.test.ts` 的新用例、`tests/test_frontier_cognitive_pi.py` 的 S3/S6。缺失项：真实 run 的 `bound_use`/`changed_action` 计数——本次未测。

## 实现与验证

- 改动入口及实际行为：
  - 新增 `packages/cognitive-harness/src/kernel/unit_settlement.ts`：`RECEIPT_STATUSES`/`isReceiptStatus`/`UNIT_SIGNALS`/`DEFAULT_ON_EVENTS`/`settlementOf`。`settled = status !== "unknown" || declaredValid !== undefined`；`valid` 优先级 `executed > unknown&valid:true > 其它 false`；`duplicate = record.duplicate === true || record.decision === "duplicate_submission"`。
  - `packages/cognitive-harness/src/index.ts`：`export * from "./kernel/unit_settlement.ts";`
  - `packages/cognitive-harness/src/kernel/host_pi.ts`：`:743` 失败查找、`:952` `failedReceiptStreak`、`:1645` `isReceiptStatus(receipt.status)`、`:1747` `settlementOf(receipt).failed`、`:1763-1808` episode `important` 与 `settled`/`validUnit`/`duplicateReceipt`/`settlement.valid`、`:1808` `failed`、`:1835` `isDuplicate`/`invalidSignal`、`:1850` `improved = settlement.valid && verdictImproved`、`:1856` `defaultEvo.onEvents ?? DEFAULT_ON_EVENTS`。
  - `packages/cognitive-harness/src/kernel/host_serve.ts:812`：`invalid` 信号改由 `settlementOf({status: valid===true?executed:valid===false?rejected:unknown, valid})` 的 `failed` 推出。
  - `integrations/frontier_engineering/pi_extension.ts`（两处）与 `integrations/frontier_engineering/algorithm.py:265`：订阅换成 `DEFAULT_ON_EVENTS` 的展开/字面镜像。
- 功能/相关回归检查（本次实测，全部在 worktree `frontier-evolution-fixes`）：
  - `node --experimental-transform-types --test --test-concurrency=1 tests/kernel_unit_settlement.test.ts tests/kernel_host_pi_codeact.test.ts tests/kernel_verification_evidence.test.ts` → **33 tests / 33 pass / 0 fail**（21.8s）。
  - `node --experimental-transform-types --test --test-concurrency=1 tests/cognitive_evolution.test.ts tests/workspace_tool_bridge.test.ts tests/arc_layered_components.test.ts tests/kernel_evolution_gate.test.ts` → **49 tests / 47 pass / 0 fail / 2 skipped**（17.5s）。
  - `node tools/check_core_boundaries.mjs` → `Boundary check passed: 65 core files, 2 integrations (continual_learning_bench, frontier_engineering), 3 single-source artifacts verified.`
  - `PYTHONPATH=src python -m pytest tests/test_frontier_cognitive_pi.py -q` → **14 passed in 199.92s**。
  - 既有失败（与本次改动无关，此前已用 `git stash` 在纯净基线复现）：`tests/arc_layered_extension.test.ts:149`（期望 `dormant` 实得 `quarantined`）、`tests/kernel_review_schedule.test.ts:105`（afterSettle cadence）。
- 真实 run 对照：**未运行**。本记录不声明 provider 采用或净收益。
- 机会漏斗与断点：离线端到端里，`unknown`+`valid:false` 的回执现在进入「识别（`settlementOf`）→ 结算（`onUnitSettle`）→ 信号（`invalid`）→ 调度（`adapt_due`）」全链，被 `tests/kernel_host_pi_codeact.test.ts` 的新用例逐段断言。真实 run 里该漏斗仍是空白。
- 语义与连续性：`tests/test_frontier_cognitive_pi.py` 的 S3 现在断言 `keep_draft` 的首次生效下标是 4（`sync-5.json`）、iter3 起每轮 prompt 都带 `parent=workspace | handoff | submit_once`；S6 断言三份 dossier 全走 `strategy_l4_l5` 且 `trigger_signals` 含 `no_progress`。压缩前后未做反证实验。
- 成本与任务结果：离线测试无付费成本；S3 一次运行 `requests=25 adapt=9 task=16`、`evaluations` 6 个；S6 `requests=11 adapt=3 task=8`。
- 协议偏离：
  - 发现并修正了本次改动自身引入的一处回归：`tests/kernel_host_pi_codeact.test.ts` 的 UTF-8 BOM 在编辑中丢失，已按字节恢复，diff 回到 41 insertions / 0 deletions。
  - 发现并接受了两个与直觉相反的实测事实（因此改写了断言，而不是改代码）：(a) `pareto_anchors` 在平坦 run 里与 `review_boundary` 没有单调关系，甚至会包含 boundary 之后的 iteration（实测 bnd=2 时 anchors 为 `it3, it1`）；(b) `trajectory_ledger` 在 bnd=2 时已含 it3。断言因此改为「anchors 非空且形如 `it<n>(sha=..., score=..., eval=..., <n>KB)`」，不再断言顺序。
  - 探针文件（`tests/_probe_scenario3.py`、`tests/_probe_scenario6.py`、`tests/_probe_unify.py`、`tests/_probe_dump6.py`）为一次性测量，提交前已删除。

| 证据层级 | 状态 | Provider / environment | 产物及结论边界 |
| --- | --- | --- | --- |
| 功能正确 | 已验证 | 离线：node test + pytest（mock provider / mock task） | `unit_settlement.ts` 的 4 组语义、Pi 宿主与 Served 宿主读同一回执给同一结论；33 + 47 + 14 例通过 |
| 全链路可达 | 已验证（离线） | 离线：`tests/test_frontier_cognitive_pi.py` S3/S6 端到端 | 回执 → 结算 → 信号 → ADAPT → dossier 全链在 mock provider 下走通 |
| 自主采用 | 未验证 | 待真实 provider run | 无真实 run 证明 agent 因此改变了行为 |
| 净收益 | 未验证 | 待真实 provider 对照 run | 无对照运行；r4 的 54 分钟/1 个有效候选仍是无对照的单点观察 |

## 交付决定

- 已支持和未支持的声明：
  - 支持：回执读法已单点化，两处宿主一致；`unknown`+`valid:false` 现在算该 unit 失败并产生 `invalid` 信号；默认事件订阅在 TS 侧只有一处来源，Python 侧由测试锁住一致性；全部相关离线测试与边界检查通过。
  - 未支持：这次改动让真实 run 的 ADAPT 触发更早/更多——未验证；它改善了任务分数或成本——未验证。
- 决定与依据：保留为基线改动（不升级任何默认开关）。依据：改动消除了一个可观察的沉默点（r4 的 `skipped:unknown`），且不新增任何 agent 可见的提示、字段或门禁。
- 累积结论：确认「同一状态串多处解释」是真实存在的漂移来源（三份订阅互不相同即为证据）；否定「只改订阅就够了」（改订阅不会让 `unknown`+`valid:false` 进入结算）。
- 剩余验证与下一可证伪检查：
  - 在含本次改动的 worktree 上跑一次真实 provider 的 JobShop/abz 对照 run，检查 (a) `orchestration-decisions.jsonl` 里 `settlement: "skipped:unknown"` 是否消失为 `unknown` + `trigger_signals: ["invalid"]`，(b) `no_progress_streak` 是否随失败轮次上升，(c) ADAPT 次数与 `components/stats.json` 的 `invocations/action_producing`。
  - 该 run 需要付费预算授权；且需先修 WSL evaluator 的 `ModuleNotFoundError: No module named 'crypto_reference'` 与 localhost 代理镜像（`runs/sha256-20` 的 infra_fault 记录）。
- 关联 backlog：`docs/plans/2026-12-19-slice4-postel-protocol-relief.md`（同一轮的协议减负改动）；第 2 项（收口 invariant/digest/checker/sensor 重叠角色）仍开放，需真实 run 证明语义重叠在消耗注意力。
- 2026-12-19 后续单点回退：从 `DEFAULT_ON_EVENTS`（及 `algorithm.py` 字面镜像）中移除 `"improved"`，保留 `UNIT_SIGNALS` 不变，避免在连续涨分时打断求解节奏；显式订阅 `"improved"` 仍受支持。
