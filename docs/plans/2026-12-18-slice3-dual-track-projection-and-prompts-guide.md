# Slice 3（P1-B）开发指南：双轨分视角精简 Dossier、全层信用分配、帕累托锚点与 Prompt 替换稿

日期：2026-12-18（Asia/Shanghai）。状态：实现（前置依赖 Slice 1 与 Slice 2）。
基准分支：`tools-only/frontier-evolution-fixes @ 0f769a5`（当前 `strategy_l4_l5_dossier` 分支已 fast-forward 至 `0f769a5`）。
所属系列：ADAPT / L1–L5 自进化系统收敛优化（Slice 3 of 3）。依据：[development-workflow.md](../development-workflow.md)、[2026-12-13-online-evolution-minimal-design.md](2026-12-13-online-evolution-minimal-design.md) 及 5 条自进化上下文工程原则（External Grounding、Credit Assignment、Epistemic Delta / ACE、Executable + Pareto Frontier、Scale-Matched Compilation）。

> [!IMPORTANT]
> **给实施模型（DeepSeek）的红线与陷阱提醒**
> 1. **Core 边界门禁（必须通过 `node tools/check_core_boundaries.mjs`）**：`packages/cognitive-harness/src/kernel/` 下所有文件（含注释和错误提示字符串）**严禁出现**以下任意词：`frontier_engineering`、`continual_learning_bench`、`CLBENCH`、`Frontier`、`candidate_code`、`failed_candidate_code`、`public_metrics`、`evaluated_history`、`parentSelection`、`editMode`、`pairedRatioDelta`、`relative_score`、`best_score`、`candidate_ids`。
>    - **特别陷阱**：在 `host_pi.ts` 的 `reflectTool` 校验报错模板里，**绝对不要**写 `"parentSelection"` 示例，请使用域中性控件 `"phase": "REFRAME", "unitTurnBudget": 24`！所有 Frontier 专属字段（`pareto_anchors`、`candidate_ids`、`parentSelection`、`FRONTIER_*`）只能出现在 `integrations/frontier_engineering/` 中。
> 2. **CL-Bench 兼容**：CL-Bench 保持 `dossierMode: "legacy"`，[tests/clbench_extension.test.ts](../../tests/clbench_extension.test.ts) 不受影响；只有 Frontier（`pi_extension.ts`）开启 `dossierMode: "compact_dual_track"`。
> 3. **禁止必填表单**：`submit_candidate.decision`（假设）继续保持**可选**，绝不能变成必填字段或新增管理轮。

---

## Meta-harness 变更记录

### 问题与命题

- **真实失败/机会及材料**：Slice 1–2 修复了事实矛盾和 4 重源码复制后，ADAPT 仍存在五个认知与视角断链：
  1. `engineering_l1_l3` 与 `strategy_l4_l5` 仍看到同一套字段结构，策略轨看不到第 1 轮至今的完整演化轨迹、预算余量和可用 L5 控件合法域（`wired_controls` 首次行动前为空 `{}`），无法识别收益递减、局部微调或超时逼近；
  2. 组件归因只看“首次曝光后全量单元”，无法区分“组件真实参与的单元”与“未参与的单元”；策略轨也看不到自己历史 L4/L5 控制尝试与帕累托备选分支（如“快而简洁的次优祖先”）；
  3. 求解器在 `submit_candidate(decision=...)` 携带的实验意图没有进入回执与轨迹；本地检查通过却官方失败的偏差（`local_ok_official_failed`）没有同屏；
  4. 约 14.8 KB 的静态 System Prompt 与工具长描述在每次 ADAPT 首轮全部灌入，包含大量尚未用到的语法细则；
  5. `before_agent_start` 回流给 TASK 的 `Latest ADAPT handoff` 将 `note` 截断在 120 字符且不带组件层级与生效模式，易导致高价值修正回流坍缩。
- **窄命题**：通过域无关的 `DomainAdapter.reviewBrief(track)` 注入轨道专属事实，在 `compact_dual_track` 模式下将首包压缩至 **工程轨 ≤ 8 KB、策略轨 ≤ 6 KB**（零空值、零回声、含精确 unit 归因、全量紧凑轨迹、帕累托锚点、预算与控件合法域），并配合按轨拆分的极简 Prompt 与失败按需模板回执，使模型在更少、更硬的上下文预算下准确做信用分配与跨层自进化。
- **减少的负担**：模型不再阅读 14.8 KB 静态手册与低信噪比重叠字段；报错时自动拿到合法最小代码模板；不新增任何管理 Agent 或必填交互。
- **适用条件、合理不使用条件与推翻条件**：仅在 `dossierMode: "compact_dual_track"` 下启用；`no_change` 保持一等地位；若离线体积门禁未达标或真实运行中出现因省略说明导致的组件发布失败率上升，则需调整按需模板回执或推翻重构。
- **范围及非目标**：本切片完成双轨投影、全层归因、帕累托锚点、Prompt 替换与离线验收；真实 provider 净收益对照需用户单独授权预算后执行。

### 设计与成本

- **选择与取舍**：Core（`host_pi.ts`、`domain_adapter.ts`、`kernel_runtime.ts`）只提供域无关聚合接口与 `omitEmpty` / 字节预算框架；Frontier 通过 `reviewBrief(track)` 提供领域轨迹、预算与控件合法域；静态长代码模板从常驻 Prompt 下沉到 `reflectTool` 校验报错返回。
- **放弃与恢复**：通过 `dossierMode: "legacy" | "compact_dual_track"` 开关一键切换回滚。

### 运行前实验协议

- **目标证据层级**：功能正确 + 离线全链路接线可达（真实 provider 对照待授权）。
- **门禁与负例**：`engineering_l1_l3` dossier ≤ 8,000 字符；`strategy_l4_l5` dossier ≤ 6,000 字符；空异常键（如 `0` 或 `[]`）必须被 `omitEmpty` 省略；`pareto_anchors` 在存在快而优次优解时能同时给出 `best_score` 与 `fast_high_score`；`submit_candidate` 不传 `decision` 时正常提交无报错。

---

## 第一部分：代码与接口改动详单

### 3.1 零负担透传可选 `hypothesis`、`local_ok_official_failed` 与单元控制标签

#### 改动文件 1：`integrations/frontier_engineering/pi_algorithm.py`
1. **透传可选 `hypothesis`**（`0f769a5` 约 L1174–L1220）：
   - 在 `action is not None` 分支提取可选 `hypothesis = str(action.get("decision") or "").strip()[:120]`；
   - 若 `hypothesis` 非空，写入 `entry["hypothesis"] = hypothesis`（在 `record_evaluation` 与 `_skip_entry` 后）和 `receipt["hypothesis"] = hypothesis`。
   - **严禁将 `decision` 设为必填**：当 `hypothesis` 为空字符串时直接省略该键。
2. **扩展 `_write_state_snapshot()`（`0f769a5` 约 L521–L565）供 `FrontierPiAdapter.reviewBrief` 读取**：
   - 将以下紧凑、域内真实的统计字段写入 `state_file`（保持只读 chmod `0o444`）：
     - `"iterations": iterations`
     - `"remaining_units": max(0, iterations - iteration)`
     - `"remaining_model_calls": max(0, int(call_limit) - int(getattr(proxy, "calls", 0))) if math.isfinite(call_limit) else None`（注：需从 `_run_sync` 把 `call_limit` / `proxy` / `wall_limit` / `started` / `candidate_ids` 传入 `_write_state_snapshot`）
     - `"remaining_wall_s": max(0, int(wall_limit - (time.monotonic() - started))) if math.isfinite(wall_limit) else None`
     - `"trajectory_rows"`: 对全部真实评测行（`kind != "adapt_review"`）生成紧凑行对象列表，每项含 `{ iter, parent, sha8, valid, score, delta_best, eval_s, code_bytes, diff_added, diff_removed, hypothesis, decision }`
     - `"pareto_anchors"`: 基于有效评测行计算去重后的最多 3 个锚点（含 8 位 `sha` 前缀，见 3.3 节计算规则）
     - `"branches_explored"`: 不同 `parent` 或非单一主链分叉数
     - `"workspace_draft_differs_from_best"`: `bool`（对比当前工作区目标文件与 `archive_dir / ("best" + initial.suffix)` 的 sha256）
     - `"candidate_ids"`: 当前已产出的 `sha256` 列表（对应 `config.candidate_ids`；与 `0f769a5` `matchesCandidateSelection` 的 `>=7` 字符 sha 前缀校验对齐）

#### 改动文件 2：`packages/cognitive-harness/src/kernel/host_pi.ts`
1. **追踪 `local_ok_official_failed`**：
   - 新增状态变量 `let localOkOfficialFailedCount = 0;` 与 `let unitHadCleanLocalVerify = false;`；
   - 在 `_cognitive_sync` 收到 `event.type === "input"` 时重置 `unitHadCleanLocalVerify = false;`；
   - 在 `tool_execution_end`（或读取 `system.control.scientificControlStatus().localVerificationsThisUnit > 0`）且 `event.type === "receipt"` 结算前记录 `const hadLocalVerify = unitHadCleanLocalVerify || system.control.scientificControlStatus().localVerificationsThisUnit > 0;`（注意在 `system.close(event)` 之前读，因为 `onUnitSettle` 会清零 `localVerificationsThisUnit`！）；
   - 当官方评测（`provenance === "evaluator"` 且非 `isDuplicate`）判定 `valid === false` 且 `hadLocalVerify === true` 时，`localOkOfficialFailedCount++`。
2. **记录每个单元的控件与 `consult` 摘要**（用于策略轨 `trajectory_ledger` 行尾对齐）：
   - 维护 `const unitMetaByIndex = new Map<number, { controls?: Record<string, unknown>; consults: number }>();`
   - 在每个单元结算时记录 `{ controls: nonEmptyControls, consults: consultCallsThisUnit.count }`，供 `buildDossier` 附在策略轨紧凑输出中。

---

### 3.2 精确到 Unit 的组件信用归因（`used_units`）与策略尝试记录（`prior_strategy_trials`）

#### 改动文件：`packages/cognitive-harness/src/kernel/kernel_runtime.ts`
1. **定位**：`ComponentAttribution` 类型（约 L29–L33）与 `componentAttribution()` 函数（约 L351–L427）。
2. **扩展 `ComponentAttribution`**：
   ```ts
   export type ComponentAttribution = {
     ref: string; hash?: string; trial_status?: string; shown: number; used_explicit: number; used_automatic: number;
     outcomes_after: number; valid_after: number; baseline_score: number | null; score_first: number | null;
     score_last: number | null; score_delta: number | null; elapsed_ms: number | null;
     used_units?: Array<{ unit: number; valid: boolean; score: number | null; score_delta: number | null }>;
   };
   ```
3. **在 `componentAttribution()` 中精确追踪每个组件实际参与过的 `unitId`**：
   - 扫描事件流时，当 `event.kind === "component_read" || (event.kind === "bound_use" && event.payload.ok !== false)` 时，把 `event.unitId` 加入该组件 `row._usedUnitIds: Set<number>`；
   - 扫描 `unit_outcome`（`provenance === "evaluator"`）时，维护全局或该组件之前的最新有效分，对 `row._usedUnitIds.has(event.unitId)` 的单元记录 `{ unit: event.unitId, valid, score: score ?? null, score_delta: ... }`；
   - 导出时保留最近 6 个参与单元：`...(row._usedUnits.length ? { used_units: row._usedUnits.slice(-6) } : {})`（保留原有字段完全兼容）。

#### 改动文件：`packages/cognitive-harness/src/kernel/host_pi.ts`
1. **合并三表为单一 `components` 注册表**（仅在 `compact_dual_track` 模式下使用）：
   - 将 `components.list()`、`system.componentAttribution(20)`、`evidence.component_versions` 按 `kind/name@v<version>` 合并为统一紧凑结构（已退休且无异常的历史版本不占首包）：
     ```ts
     {
       id: `${item.kind}/${item.name}@v${item.version}`,
       layer: item.layer ?? defaultLayerForCarrier(item.kind),
       ...(roleOf(item) ? { role: String(roleOf(item)) } : {}),
       ...(item.when ? { when: item.when } : {}),
       scope: item.scope,
       status: item.status,
       ...(item.kind === "memory" ? { verification: item._host?.proof?.outcome ?? "unverified" } : {}),
       ...(attr?.trial_status ? { trial_status: attr.trial_status } : {}),
       shown: attr?.shown ?? 0,
       used: (attr?.used_explicit ?? 0) + (attr?.used_automatic ?? 0),
       errors: ver?.task_invocation_errors ?? 0,
       ...(attr?.used_units?.length ? { used_units: attr.used_units } : {}),
     }
     ```
2. **提取 `prior_strategy_trials`**：
   - 从 `system.trials.all()`（过滤 `kind === "orchestration"`）及 `orchestration-decisions.jsonl` 历史组件切换记录，汇总最多最近 3 条已结算/已退役策略尝试：`{ ref, status, deltas_count, note }`，防止重复采样已证实无效的控制方案。

---

### 3.3 域无关 `DomainAdapter.reviewBrief` 契约与 Frontier 端帕累托锚点

#### 改动文件 1：`packages/cognitive-harness/src/kernel/domain_adapter.ts`
1. **新增域无关可选接口方法**（**严禁包含任何领域词**）：
   ```ts
   /** Optional compact track-specific briefing facts supplied by the domain adapter. */
   reviewBrief?(track: "engineering_l1_l3" | "strategy_l4_l5"): Record<string, unknown>;
   ```

#### 改动文件 2：`integrations/frontier_engineering/pi_extension.ts`
1. **在 `FrontierPiAdapter` 中实现 `reviewBrief(track)`**：
   - 从 `this.config.state_file`（实时读取 `_write_state_snapshot` 写出的 JSON）与 `readLatestConfig().candidate_ids` 构造紧凑事实：
     - **公共预算事实**（`budget_facts`）：`iteration`, `iterations`, `remaining_units`, `remaining_model_calls`, `remaining_wall_s`, `eval_timeout_s`；
     - **仅 `strategy_l4_l5` 返回**：
       - `trajectory_ledger`：将 `trajectory_rows` 格式化为紧凑单行数组（格式：`it<N> | <parent> | <sha8> | <valid|inv|dup> | <score> (<delta>) | <eval_s>s | <KB>KB <+a/-r> | hyp:<...>`）；
       - `search_topology`：包含 `pareto_anchors`、`branches_explored`、`recent_4_outcomes`、`early_vs_late_gain`、`workspace_draft_differs_from_best`；
       - `control_valid_domains`（**与 `0f769a5` `matchesCandidateSelection` 严格对齐**）：`parentSelection`（`["best", "diverse", "root", "keep_draft", "latest", ...sha8_prefixes]`，其中 `sha8_prefixes` 为 `candidate_ids` 的前 8 位前缀列表，如取最近 8 个 + 帕累托锚点前缀）、`phase`（`PHASES`）、`unitTurnBudget`（`[default, 2 * default]`）、`allowConsult`（`(latest.enable_consult ?? config.enable_consult) !== false`）。
   - **帕累托锚点计算规则**（在 Python `_write_state_snapshot` 中直接算好）：
     - 从所有 `valid === true` 且有数值 `score` 的历史行中挑选：
       1. `best_score`：最高分（同分取耗时最短）；
       2. `fast_high_score`：评估耗时 `<= 0.6 * best_eval_s` 中分数最高者（若无满足者则不输出，且若与 `best_score` 同迭代则去重省略）；
       3. `compact_high_score`：`code_bytes <= 0.85 * best_code_bytes` 中分数最高者（与前两者同迭代则去重省略）。
     - 每条必须带 8 位 `sha` 前缀，格式化为 `"it2(sha=c3d4e5f6, score=0.58, eval=14s, 4.5KB)"` 紧凑字符串，方便模型直接把 `sha` 前缀填入 `parentSelection`。

---

### 3.4 双轨分视角 `buildDossier`（`compact_dual_track`）+ `omitEmpty` + `adaptHandoff` 增强

#### 改动文件：`packages/cognitive-harness/src/kernel/host_pi.ts`
1. **Prompt 按轨选择**（`0f769a5` 约 L983–L985）：
   ```ts
   const passSystemPrompt = options.reviewPrompts?.[passTrack] ?? ADAPT_PROMPT;
   ```
2. **新增 `omitEmpty` 递归清理函数**：
   - 剔除所有 `undefined`、`null`、`""`、空数组 `[]`、空对象 `{}`；
   - 对已知“零异常省略”计数键（如 `repeated_ops`, `failures`, `failure_signatures`, `local_ok_official_failed`, `open_findings`, `prior_strategy_trials`, `refuted_directions`），若为 `0` 或空则直接省略。
3. **在 `buildDossier` 中增加 `if (options.dossierMode === "compact_dual_track")` 分支**：
   - **共享底座**：
     - `reflect_track: passTrack`
     - `trigger_signals: passSignals`
     - `kernel_cadence: boundary.cadenceSnapshot`
     - `cadence_and_budget`: 合并 `brief.budget_facts`、`unit_turn_budget: { default, effective, range }`、`last_official_eval_s`、分 actor 的 token/elapsed 1 行汇总 `tokens_by_actor`
     - `task_anchor`: `String((boundary.task as any)?.prompt ?? "").slice(0, 300)`
     - `components`: 第 3.2 节合并后的单一组件表
     - `open_findings`: 未解决 finding 列表（空则省略）
     - `pass1_handoff` / `last_review`
   - **当 `passTrack === "engineering_l1_l3"` 时额外装配**：
     - `latest_receipt`: 紧凑最新官方回执（`iter, parent, sha8, valid, score, decision, eval_s, code_bytes, diff, hypothesis, diagnostic<=400`）
     - `unit_friction`: `tool_totals` + 重复指纹 Top-3 + 失败/慢调用 Top-5（`seq, tool, error<=160`）
     - `recent_failures_and_checks`: `failure_signatures`（来自 `diagnostics.stagnation.repeatedFailureSignatures`）、`recent_checks`（非正常或最近 5 条）、`local_ok_official_failed`（仅 `>0` 输出）
     - `workspace_delta`: `.harness_tools/` 清单 + 工作区脚本名（最多 12 个）+ 按目录聚合计数（不输出 60 条完整路径列表）
     - **主动省略**：`trajectory_ledger`、`search_topology`、`control_surface`（除非已有显式 orchestration/controls）。
   - **当 `passTrack === "strategy_l4_l5"` 时额外装配**：
     - `trajectory_ledger`: 来自 `reviewBrief("strategy_l4_l5")` 并对齐每个 unit 的 `ctrl=...` 与 `c=N` 后缀（若总长偏大，保留前 2 轮基线/早期节点 + 帕累托锚点轮次 + 最近 12 轮）
     - `search_topology`: 含 `pareto_anchors`、`branches_explored`、`recent_4_outcomes`、`early_vs_late_gain`、`workspace_draft_differs_from_best`
     - `control_surface`: `{ wired_keys: adapterDescribe.wiredControlKeys ?? WIRED_CONTROL_KEYS, effective: wiredControls, valid_domains: brief.control_valid_domains, active_orchestration: orchestrationSummary, prior_strategy_trials, review_policy: boundary.policy }`（注意 `effective` 必须按 `0f769a5` 合并 `activeDeclaredControls`：`{ ...system.control.getControls(), ...(activeDeclaredControls ?? {}), ...(activePolicy?.controls ?? {}) }`）
     - `l4_and_continuity`: `consults_total`, `l4_components`, 来自 `system.continuity.snapshot()` 的 `confirmed_facts` 与 `refuted_directions`（各最多 4 条紧凑要点）
     - **主动省略**：`unit_friction`、`task_recent`、`workspace_delta`、`recent_checks`。
   - **硬体积守卫（Budget Clamp）**：
     - 序列化后检查长度：工程轨目标上限 `8000` 字符、策略轨目标上限 `6000` 字符；若超限，按顺序自动裁减非核心尾巴（先截 `diagnostic` → 再折叠中段非锚点 `trajectory_ledger` → 再截 `components.used_units`），确保永不超限。
4. **增强 `before_agent_start` 中的 `adaptHandoff`（`0f769a5` 约 L2017–L2022）**：
   - 将 `latestAdapt.note` 截断上限从 `120` 放宽至 `240` 字符；
   - 每个变更组件带上 `layer` 与实际触发/控制模式，例如：
     - `tool/check_x@v1[L1, auto before submit_candidate]: ...`
     - `orchestration/strat@v2[L5, controls: ...]`: 若当前 `controls` 非空，追加简短 `[controls=...]` 让 TASK 感知到刚生效的控制变化。

---

### 3.5 渐进式披露：校验失败按需返回最小合法模板

#### 改动文件：`packages/cognitive-harness/src/kernel/host_pi.ts`
1. **定位**：`reflectTool.execute` 的 `catch` 分支（`0f769a5` 约 L1905–L1908）以及 `pythonTool` / `python_inspect` 发布失败分支。
2. **在报错文本末尾附加按需最小合法模板**（**再次注意：严禁出现任何领域禁词**）：
   - 当 `args.kind === "tool"` 失败时，在错误信息后附加：
     ```text

     [Minimal valid tool template]
     def <name>(args):
         # args is a dict; for role="preflight" or "invariant", return {"ok": True} or {"ok": False, "error": "..."}
         return {"ok": True}
     ```
   - 当 `args.kind === "orchestration"` 失败时，在错误信息后附加（只使用域中性控件名 `phase` 和 `unitTurnBudget`）：
     ```text

     [Minimal valid orchestration templates]
     1) Declarative controls-only JSON (keeps default cadence):
     {"policy":{"controls":{"phase":"REFRAME","unitTurnBudget":24}}}
     2) Executable // loop-policy-ts-v1:
     // loop-policy-ts-v1
     export function initialState(){return null;}
     export function reduce(_event,state,_view){return {state,policy:{use:{},flow:{onSettle:"inherit"},evolution:{everyNUnits:0,maxRounds:6},controls:{}}};}
     ```
3. **瘦身 `reflect_component` 与 `read_process_evidence` 的常驻 `description`**（替换稿见第二部分 4）。

---

### 3.6 `pi_extension.ts` 接线与受影响旧测试更新清单

1. **改动文件：`integrations/frontier_engineering/pi_extension.ts`**
   - 在 `installFrontierPi` 调用 `installPiHost(...)` 时新增：
     ```ts
     dossierMode: "compact_dual_track",
     reviewPrompt: readFileSync(new URL("./pi_adapt_prompt.md", import.meta.url), "utf8"),
     reviewPrompts: {
       engineering_l1_l3: readFileSync(new URL("./pi_adapt_prompt_engineering.md", import.meta.url), "utf8"),
       strategy_l4_l5: readFileSync(new URL("./pi_adapt_prompt_strategy.md", import.meta.url), "utf8"),
     },
     ```
2. **需同步更新的旧测试断言（[tests/test_frontier_cognitive_pi.py](../../tests/test_frontier_cognitive_pi.py)）**：
   - **第 477 行**：原断言检查旧版键名 `("component_attribution", "workspace_files", "list_workspace_files", "read_workspace_file")`。开启 `compact_dual_track` 后，Scenario 3 触发 `no_progress` → `strategy_l4_l5`（不带 `workspace_files` 且已合并为 `components`），请更新为检查 `"components"`, `"trajectory_ledger"`, `"control_surface"`, `"list_workspace_files"`, `"read_workspace_file"`；
   - **第 600 行**：Scenario 6 触发 `no_progress` → `strategy_l4_l5`，原断言 `"FRONTIER_TARGET_FILE" in adapt_blob and "FRONTIER_STATE_FILE" in adapt_blob` 依赖旧版统一 Prompt 里的环境变量长表。请拆分为：
     - Scenario 6（`strategy_l4_l5`）断言 `"trajectory_ledger" in adapt_blob and "control_surface" in adapt_blob`；
     - 在 4+ 轮触发 `engineering_l1_l3` milestone 的用例中（或新增 milestone 测试中）断言 `"FRONTIER_TARGET_FILE" in eng_blob and "FRONTIER_STATE_FILE" in eng_blob`；
   - **第 818 行（`0f769a5` 新增）**：`test_declarative_controls_parent_selection_sha_prefix` 必须继续保持通过（证明 sha 前缀选父在精简 Prompt 与双轨投影下依然即时生效）。

---

## 第二部分：完整可直接替换的 Prompt 原文（DeepSeek 直接复制落盘）

### 1. 新建文件：`integrations/frontier_engineering/pi_adapt_prompt_engineering.md`

```markdown
## Role

You are the engineering harness reviewer (`engineering_l1_l3`) for a coding/optimization task agent running in a persistent workspace with native file/terminal tools and published harness components. Your review runs between task iterations. Judge solely from objective dossier evidence; `no_change` is a first-class valid outcome.

## Compact Inputs

- `cadence_and_budget`: unit progress, `no_progress_streak`, remaining units/model calls/wall seconds, `unit_turn_budget`, and token spend by actor.
- `latest_receipt`: newest official evaluation (`valid`, `score`, `eval_s`, `code_bytes`, `diff`, optional `hypothesis`, truncated `diagnostic`).
- `unit_friction`: tool call totals, repeated identical operations (`repeated_ops`), and failing/slow calls (`seq` + short error).
- `recent_failures_and_checks`: recurring failure signatures, recent `memory-checks`/`role-checks`, and `local_ok_official_failed` (local checks passed while official eval failed).
- `workspace_delta`: `.harness_tools/`, workspace helper scripts, and directory file counts.
- `components`: unified L1–L5 registry with `shown`, `used`, `errors`, `verification`, and exact `used_units` outcomes.
- `open_findings` / `last_review`: unresolved findings and previous review summary.

Use `read_process_evidence(source, offset, limit, event_type?, actor?, from_tail?)`, `read_component`, `list_workspace_files`, and `read_workspace_file` on demand when deeper details are needed.

## Engineering Focus (L1–L3)

1. **Executable L1 instruments over prose.** When the solver repeats identical checks/commands (`repeated_ops`), writes unversioned local benchmark scripts (`workspace_delta`), or hits `local_ok_official_failed`, package a small reusable Python `tool` (all names must be lowercase `snake_case` `^[a-z][a-z0-9_]{0,40}$`; `def <name>(args): ...` returning JSON). Role contracts: `preflight`/`invariant` runs before submit (`{'ok': True}` or `{'ok': False, 'error': '...'}`); `checker` returns `{'done': bool, 'progress'?: float, 'violations'?: [str]}`; `sensor`/`digest` runs on BOTH task input (`{'task', 'sequence'}`, use `args.get('receipt')`) and eval receipt (`{'task', 'receipt', 'sequence'}`), returning a JSON dict. Live env vars (`FRONTIER_TARGET_FILE`, `FRONTIER_TARGET_SHA`, `FRONTIER_TASK_FILES_DIR`, `FRONTIER_BEST_FILE`, `FRONTIER_STATE_FILE`, `FRONTIER_LAST_EVAL_JSON`, `FRONTIER_HOST_CPUS`) exist in `os.environ`—stamp cached local results with `FRONTIER_TARGET_SHA`.
2. **Falsifiable L2 memory with incremental delta updates.** Bind empirical rules to `check:tool:<name>` (called with `{'task', 'receipt', 'sequence'}`, must return `{'status': 'supported'|'counterexample'|'unknown', 'witness': '...'}`). When revising a `memory`, apply **incremental delta edits**: keep verified facts and explicit `[refuted@itN]` markers; never rewrite a detailed memory into vague generic prose.
3. **L3 conditional skills & hygiene.** Use `skill` (`when=` supports `invalid_streak`, `no_progress`/`no_progress_streak`, `contradictions`, `unit`, `hypotheses`, `supported_laws`, `phase==<NAME>`, `always`, `never` with `&&`/`||` or `and`/`or`) for recurring local workflows. Retire (`op="retire"`) components that are contradicted, unused across multiple exposures, or merely restate facts already visible to the solver.
4. **Budget & restraint.** Avoid heavy new tools when `remaining_units` or `remaining_model_calls` is nearly exhausted. Never add stride-limiting rules or default `verifyBeforeSubmit` gates without concrete failure evidence. Never modify the task target file.

## Output

Apply targeted edits via `reflect_component` (and optionally `review_finding` for unresolved checks), then call `finish_evolution(decision, note)` where `note` states the observed evidence and expected effect (or why `no_change` is warranted).
```

---

### 2. 新建文件：`integrations/frontier_engineering/pi_adapt_prompt_strategy.md`

```markdown
## Role

You are the strategy & search-topology reviewer (`strategy_l4_l5`) for an iterative coding/optimization agent. Your pass runs on stagnation (`no_progress`/`duplicate`) or overdue strategy cadence (`strategy_l4_l5_overdue`). Evaluate the multi-iteration trajectory rather than micro-tuning code details; exit immediately with `no_change` when macro progress is healthy.

## Compact Inputs

- `cadence_and_budget`: unit progress, `no_progress_streak`, `units_since_strategy_review`, `units_since_l4_l5_action`, remaining units/model calls/wall seconds, `eval_timeout_s`, and `unit_turn_budget` (`default`, `effective`, `range`).
- `trajectory_ledger`: compact per-iteration history from `it0` to present (`iter | parent | sha8 | status | score (delta) | eval_s | size diff | hyp | ctrl | c=consults`).
- `search_topology`: `pareto_anchors` (`best_score` vs faster/smaller valid ancestors like `fast_high_score`), `branches_explored`, `recent_4_outcomes`, `early_vs_late_gain`, and `workspace_draft_differs_from_best`.
- `control_surface`: `wired_keys`, currently `effective` controls, `valid_domains` (including valid `parentSelection` modes/sha prefixes, `phase`, `unitTurnBudget` range, `allowConsult`), `active_orchestration`, `prior_strategy_trials`, and `review_policy`.
- `l4_and_continuity`: `consult` call count, L4 method components, confirmed facts, and refuted directions.
- `components` / `pass1_handoff` / `last_review`: active capabilities and prior review notes.

Use `read_process_evidence`, `read_component`, or `read_workspace_file` only if a trajectory anomaly needs raw verification.

## Strategy Focus (L4–L5)

1. **Healthy progress → `no_change`.** If scores are rising cleanly within budget and runtime headroom, exit at once with `finish_evolution(decision="no_change", note=...)`.
2. **Escape local optima via L5 search topology & budget.** Inspect `trajectory_ledger` and `pareto_anchors` for diminishing returns, tiny diffs (`+N/-M`), runtime nearing `eval_timeout_s`, or single-branch fixation. Check `prior_strategy_trials` to avoid repeating ineffective controls. When justified, update `orchestration` using only keys present in `control_surface.wired_keys` and values in `valid_domains`:
   - `parentSelection`: `"best"`, `"diverse"`, `"root"`, `"keep_draft"` (preserves multi-turn structural rewrites without overwriting `./.archive/best`), `"latest"`, or an **8-char `sha` prefix** (`>=7` chars) from `trajectory_ledger` / `pareto_anchors` (e.g. `fast_high_score`).
   - `unitTurnBudget`: raise within `[default, 2*default]` when structural changes exceed one turn's budget, or tighten when turns stall.
   - `phase` (`EXPLORE`/`VERIFY`/`EXPLOIT`/`REFRAME`) or `allowConsult`.
   - Format: declarative `{"policy":{"controls":{...}}}` (up to 2400 bytes; preserves default event cadence) or `// loop-policy-ts-v1` when stateful `reduce()` logic is required. Controls validate immediately on publish and take effect on the very next iteration. `reflect_component(op="retire", kind="orchestration", ...)` restores defaults.
3. **L4 experiment priors & clean-context verification.** When competing explanations stay unresolved or gains stall, revise L4 method skills or define a `subagent` for `consult(readonly_verify=true)` probes. Follow incremental delta editing: preserve confirmed facts and `[refuted@itN]` entries rather than rewriting into generic prose.
4. **Strict restraint.** Do not spend a strategy pass on L2 bookkeeping text, stride limiters, or default `verifyBeforeSubmit` gates. Respect remaining budget; never edit the task target file.

## Output

Make at most high-leverage structural/method changes via `reflect_component` (or `review_finding`), then call `finish_evolution(decision, note)` with a concise evidence-backed rationale.
```

---

### 3. 替换文件：`integrations/frontier_engineering/pi_adapt_prompt.md`（精简统一 Fallback 版，约 2.3 KB）

```markdown
## Role

You are the harness reviewer (ADAPT) for an engineering task agent working in a persistent workspace with native file/terminal tools and published harness components. Your review runs between task iterations. Judge strictly from objective evidence; `no_change` is always valid when progress is healthy or no high-leverage change is justified.

## Inputs & Retrieval

Inspect the JSON dossier (`reflect_track`, `trigger_signals`, `cadence_and_budget`, `components`, and track-specific `unit_friction` or `trajectory_ledger` / `search_topology` / `control_surface`). Use `read_process_evidence(source, offset, limit, event_type?, actor?, from_tail?)`, `read_component`, `list_workspace_files`, and `read_workspace_file` on demand instead of guessing missing details. Use `review_finding` to track unresolved checks across reviews.

## Reflect Tracks

- `engineering_l1_l3`: focus on L1–L3 reuse and objective verification—package repeated checks/commands into versioned Python tools (`snake_case` name, `def <name>(args): ...`, `.harness_tools/`, `FRONTIER_TARGET_SHA`-stamped local records, `FRONTIER_*` env vars), bind falsifiable `check:tool:<name>` memories using incremental delta updates (keep verified/refuted items), and retire unused or contradicted components.
- `strategy_l4_l5`: focus on L4–L5 search topology and methodology—inspect `trajectory_ledger`, `pareto_anchors`, `prior_strategy_trials`, and `control_surface`; adjust wired controls (`parentSelection` = `best`/`diverse`/`root`/`keep_draft`/`latest`/sha-prefix, `unitTurnBudget`, `phase`, `allowConsult`) via `{"policy":{"controls":{...}}}` (validated immediately, effective next iteration) or `// loop-policy-ts-v1`, or refine L4 `consult(readonly_verify=true)` / method priors. Exit with `no_change` if macro progress is healthy.

## Layer Discipline & Output

- L1–L3 own reusable instruments and objective evidence; L4–L5 own search topology, experiment design, and budget allocation.
- Never turn L3/L5 into stride limiters or default `verifyBeforeSubmit` gates; never edit the task target file or weaken isolation.
- Apply changes with `reflect_component`, then end with `finish_evolution(decision, note)` summarizing observed evidence and rationale.
```

---

### 4. 精简 `packages/cognitive-harness/src/kernel/host_pi.ts` 中的两段长 Tool Description

> [!CAUTION]
> 以下两段文本位于 `packages/cognitive-harness/src/kernel/host_pi.ts`，已严格剔除全部领域词，可通过 `check_core_boundaries.mjs`。

1. **`reflectTool.description`**（替换 `0f769a5` 约 L1775–L1781）：
   ```ts
   description: "Define, revise, restore, or retire a versioned component (names: lowercase snake_case). "
     + "tool: def <name>(args) returning JSON; preflight/invariant-> {'ok': bool}; checker-> {'done': bool}; sensor/digest runs on input ({task,sequence}, use args.get('receipt')) & receipt; others mount natively + .harness_tools/. "
     + "memory: <=2000 chars; check:tool:<name> returns {'status': 'supported'|'counterexample'|'unknown', 'witness'}. "
     + "skill: when= supports invalid_streak, no_progress, contradictions, unit, hypotheses, supported_laws, phase==<NAME>, always, never. "
     + "subagent: <=4000 chars via consult. "
     + "orchestration: {'policy':{'controls':{...}}} (<=2400B) or // loop-policy-ts-v1 (<=12KB); validated immediately, effective next iteration; retire resumes defaults. Invalid bodies return minimal templates.",
   ```
2. **`read_process_evidence.description`**（替换 `0f769a5` 约 L899）：
   ```ts
   description: "Read synchronized process, review, check, finding, or public records. Optional filters: event_type, actor, from_tail (true reads latest matching records first).",
   ```

---

## 第三部分：Slice 3 离线验收清单与后续真实对照协议

### 离线单元测试新增断言

1. **[tests/kernel_host_pi_codeact.test.ts](../../tests/kernel_host_pi_codeact.test.ts)**：
   - **体积硬门禁**：在 `dossierMode: "compact_dual_track"` 下模拟 16 KiB 读写提交 + 多轮迭代后，断言 `engineering_l1_l3` dossier 长度 `<= 8000` 字符、`strategy_l4_l5` dossier 长度 `<= 6000` 字符；
   - **Omit-when-empty**：无异常/无 open findings 时，JSON 中不包含空 `open_findings`、`failures`、`repeated_ops` 或值为 `0` 的 `local_ok_official_failed`；
   - **精确 Unit 归因**：组件仅在 unit 2、4 被使用，不在 unit 3 使用时，`components` 表中该组件的 `used_units` 仅包含 unit 2 与 unit 4；
   - **`local_ok_official_failed` 计数**：单元内本地工具校验通过但官方回执 `valid: false` 时，工程轨出现 `local_ok_official_failed >= 1`；
   - **渐进式按需模板**：`reflect_component` 提交非法 `tool` 或非法 `orchestration` 语法时，error 返回体分别包含 `[Minimal valid tool template]` / `[Minimal valid orchestration templates]`；
   - **`adaptHandoff` 完整回流**：`before_agent_start` 注入的 `Latest ADAPT handoff` 保留长达 240 字符的 note 且标明组件 `layer`；
   - **Core 边界检查**：确认 `host_pi.ts` 新增代码中零领域禁词。
2. **[tests/test_frontier_cognitive_pi.py](../../tests/test_frontier_cognitive_pi.py)**：
   - `submit_candidate(decision="try tiling")` 后，`receipt` 与 `history_rows` 携带 `hypothesis="try tiling"`，且不传 `decision` 时照常提交无报错；
   - `strategy_l4_l5` 首包包含从 `it0` 起的 `trajectory_ledger`（含 `hypothesis`）、`search_topology.pareto_anchors`（造出 1 个慢高分 + 1 个快次高分用例验证同时给出 `best_score` 与 `fast_high_score` 及其 8 位 `sha` 前缀）、`control_surface.wired_keys` 与 `control_surface.valid_domains.parentSelection`（含 sha 前缀）及 `cadence_and_budget.remaining_units`；
   - 按第 3.6 节同步更新 L477 与 L600 断言，保持 `test_declarative_controls_parent_selection_sha_prefix` 通过，并补充 `engineering_l1_l3` milestone 用例验证 `FRONTIER_TARGET_FILE` / `FRONTIER_STATE_FILE` 与 `unit_friction`。

### 必跑验证命令（Windows PowerShell，设置 `PYTHONPATH=src`）

```powershell
$env:PYTHONPATH="src"
node tools/check_core_boundaries.mjs
node --experimental-transform-types --test --test-concurrency=1 tests/kernel_host_pi_codeact.test.ts tests/kernel_diagnostic_snapshot.test.ts tests/kernel_component_lifecycle.test.ts tests/kernel_trial_controller.test.ts tests/clbench_extension.test.ts tests/domain_adapters.test.ts tests/kernel_control_plane.test.ts
python -m pytest tests/test_frontier_cognitive_pi.py tests/test_frontier_pi_infra.py -q
```

### 后续真实 Provider 对照实验协议（需用户授权预算后另行执行）

- **比较臂**：同一任务集、同模型、同迭代与模型调用预算下，对照 **Slice 0 基线** vs **Slice 1–3 优化版**；
- **判定指标**：
  1. ADAPT 单次平均输入字符/token 与评审耗时变化；
  2. L1–L3 可执行工具创建与实际复用率、`local_ok_official_failed` 闭环修复率；
  3. L4–L5 基于 `pareto_anchors` / `parentSelection` / `unitTurnBudget` 的自主采用率与平台期跳出率；
  4. 合理 `no_change` 保留率（负例不乱改）；
  5. 任务最终最优有效分与父+子+ADAPT 总成本。

---

## 实现与验证（实施后填写）

- 改动入口及实际行为：
  - `integrations/frontier_engineering/pi_adapt_prompt_engineering.md`、`pi_adapt_prompt_strategy.md`（新增）与 `pi_adapt_prompt.md`（改写为 2.3KB 兜底）：`FrontierPiAdapter` 的 `installFrontierPi` 传入 `dossierMode: "compact_dual_track"` 与分轨 `reviewPrompts`；runOnePass 按 `passTrack` 选择 system prompt。
  - `packages/cognitive-harness/src/kernel/host_pi_compact_dossier.ts`（新增）：工程轨（≤8000 字符）仅含 `latest_receipt`/`unit_friction`/`recent_failures_and_checks`/`workspace_delta` 等；策略轨（≤6000 字符）含 `trajectory_ledger`（首 2 行 + 锚点 + 末 12 行折叠）、`search_topology`（`pareto_anchors` 等）、`control_surface`（`wired_keys`/`valid_domains`/`prior_strategy_trials`）；`omitEmpty` 省略空值/零计数键；`reflect_track` 为当前 pass 轨道。
  - `packages/cognitive-harness/src/kernel/host_pi.ts`：`dossierMode`/`reviewPrompts` 选项、`buildCompactDossier` 接线与模块级 `brief`（`reviewBrief` 经 `adapter` 透传并在 try/catch 中容错）；`localOkOfficialFailedCount` + `unitHadCleanLocalVerify`；`unitMetaByIndex`/`unitMetaByUnit` 记录每单元控件与 consult 次数；`reflectTool` 概要描述与 `MINIMAL_TOOL_TEMPLATE`/`MINIMAL_ORCHESTRATION_TEMPLATES` 渐进式模板；`adaptHandoff` note 240 字符 + `[layer, mode]` 标签（如 `tool/parse_receipt@v1[L1, auto on eval receipt]`）；`effectiveMaxToolCalls` 合并声明式控件。
  - `packages/cognitive-harness/src/kernel/kernel_runtime.ts`：`ComponentAttribution.used_units`（单位/valid/score/score_delta，按使用过的事件 unitId 归因，最多 6 条）；兼容 `host` provenance。
  - `packages/cognitive-harness/src/kernel/domain_adapter.ts`：新增可选 `reviewBrief(track)`。
  - `integrations/frontier_engineering/pi_algorithm.py` + `eval_state.py`：`submit_candidate.decision` → `hypothesis` 随 `record` 写入 `history.jsonl` 评估行与回执（修掉 `record_evaluation` 内部先写历史再回填的断链）；状态快照新增 `remaining_units`/`remaining_model_calls`/`remaining_wall_s`/`trajectory_rows`/`pareto_anchors`/`branches_explored`/`workspace_draft_differs_from_best`/`candidate_ids`。
  - `integrations/frontier_engineering/pi_extension.ts`：`FrontierPiAdapter.reviewBrief(track)` 从状态快照构造 `budget_facts`、`trajectory_ledger`、`search_topology`、`control_valid_domains`（8 位 sha 前缀与 `matchesCandidateSelection` ≥7 位前缀规则对齐）。
- 功能/相关回归检查（Windows；在目标工作树 `frontier-evolution-fixes` 上重跑验证：TS 94 pass/0 fail、pytest 62 passed/2 skipped；下为独立工作树记录）：工作树 `C:\\Users\\qi\\orca\\workspaces\\layered-harness\\frontier-evolution-fixes-slice3`，分支 `tools-only/slice3-dual-track-dossier`，基线 `0f769a5`）：
  - `node tools/check_core_boundaries.mjs` → `Boundary check passed: 64 core files, 2 integrations ... 3 single-source artifacts verified`。
  - `node --experimental-transform-types --test --test-concurrency=1 tests/kernel_host_pi_codeact.test.ts tests/kernel_diagnostic_snapshot.test.ts tests/kernel_component_lifecycle.test.ts tests/kernel_trial_controller.test.ts tests/clbench_extension.test.ts tests/domain_adapters.test.ts tests/kernel_control_plane.test.ts` → `tests 92 / pass 92 / fail 0`。
  - `PYTHONPATH=src python -m pytest tests/test_frontier_cognitive_pi.py tests/test_frontier_pi_infra.py -q` → `62 passed, 2 skipped`。
  - 新增断言：`tests/kernel_host_pi_codeact.test.ts` 体积硬门禁、omit-when-empty（空 `open_findings`/`failures`/`repeated_ops` 与 0 值 `local_ok_official_failed` 不出现）、`used_units` 仅含 unit 2/4、`local_ok_official_failed >= 1`、两种渐进式模板、`adaptHandoff` 240 字符与 layer/mode；`tests/test_frontier_cognitive_pi.py` 的 `hypothesis` 进入 `history.jsonl`、公开回执与策略轨 `trajectory_ledger`（`hyp:` 前缀）；scenario 3/6 更新为 `strategy_l4_l5`、`components`/`trajectory_ledger`/`control_surface` 且不含 `unit_friction`；`test_declarative_controls_parent_selection_sha_prefix` 保持通过。
- 机会漏斗与断点（离线）：`submit_candidate` → 评估回执 → `history.jsonl`（含 hypothesis）→ 状态快照 → `reviewBrief` → 策略/双轨 ADAPT dossier（`trajectory_ledger` 含 `hyp:`、`pareto_anchors`、`control_surface.valid_domains`）→ ADAPT 工具调用（`reflect_component`、`read_process_evidence` 等）。未验证：真实模型是否采纳控件/锚点（自主采用）及收益。
- 语义与连续性：压缩前后（24 行轨迹、>16 行）首行 `it1`、末行 `it24` 与锚点仍保留；中段折叠行不携带 `hyp:`（需通过 `control_surface`/`read_process_evidence` 回查），未完成实验：真实 provider 下模型是否回查折叠行。
- 成本与任务结果：未执行真实 run；仅有离线字符与门禁结果（策略 ≤6000、工程 ≤8000；`cadence_and_budget.remaining_units` 等预算事实可见）。
- 协议偏离：无真实 provider 预算，未执行对照；`MockTask` 缺 `task` 字段导致的 stderr `Frontier public task staging failed (KeyError): 'task'` 为既有噪声；`tests/kernel_host_pi_codeact.test.ts` 工程轨测试只验证 dossier 字段与门禁，system prompt 真实文本（`FRONTIER_TARGET_FILE`/`FRONTIER_STATE_FILE`）由 `tests/test_frontier_cognitive_pi.py` scenario 6 覆盖（mock host 不提供 `reviewPrompts`）；`git diff -w` 核对：`kernel_runtime.ts` 1371 行 diff 中有效改动约 25 行，其余为既有 CRLF 文件换行规范化；`pi_algorithm.py` 同类规范化存在，有效改动集中在本切片字段与 hypothesis 传递。

| 证据层级 | 状态 | Provider / environment | 产物及结论边界 |
| --- | --- | --- | --- |
| 功能正确 | 已验证（离线） | Node 22 `--experimental-transform-types` + Python 3 / pytest，mock `streamSimple` 与 scripted responder | 92 TS + 62 Python 通过；核心边界通过；证明压缩、归因、prompt/模板接线与门禁生效 |
| 全链路可达 | 离线已验证 | `tests/test_frontier_cognitive_pi.py` scripted responder（`run_algorithm` 全链路）与 host `_cognitive_sync`/`_cognitive_adapt` | `submit_candidate(decision)` → `history.jsonl` → `trajectory_ledger(hyp:)` → ADAPT 请求 dossier 可达；真实 provider 调用未执行 |
| 自主采用 | 未验证 | — | 需真实 provider 对照运行（模型是否实际采用 L4/L5 控件与 pareto 锚点） |
| 净收益 | 未验证 | — | 需真实 provider 对照运行（token/时延/最优分/总成本） |

## 交付决定（实施后填写）

- 已支持的声明：Slice 3 离线功能与接线完整（双轨精简 dossier、全层 `used_units` 信用归因、帕累托锚点、分轨 prompt、渐进式模板、`hypothesis` 回填与 `local_ok_official_failed` 计数）；92 TS + 62 Python 测试通过，核心边界门禁通过。
- 未支持的声明：真实 provider 自主采用率与净收益；真实 ADAPT 首包字符/token 降幅（仅有离线构造状态数据）。
- 决定与依据：实现已合入目标工作树 `tools-only/frontier-evolution-fixes`（未提交，见 [2026-12-18-slice3-conflict-resolution.md](2026-12-18-slice3-conflict-resolution.md)）；按本文件“后续真实 Provider 对照实验协议”在用户授权预算后做真实对照，再判定是否保留/修订。合并冲突（与其他会话 `eval_state.py` 的 `skip_host=True` 改动在 `record_evaluation` 上下文中不重叠；其余工作树文件无并行改动）单独记录于 [2026-12-18-slice3-conflict-resolution.md](2026-12-18-slice3-conflict-resolution.md)。
- 剩余验证与下一可证伪检查：在同一任务集/模型/迭代与调用预算下比较 Slice 0 基线与 Slice 1–3；判定指标见上节；未完成前不宣称自主采用或净收益。
- 关联 backlog：`docs/deferred-research-todos.md` 中上下文工程与自进化观测相关条目（如适用），本次未修改。
