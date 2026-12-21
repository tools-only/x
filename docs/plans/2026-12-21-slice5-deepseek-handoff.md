# Slice 5 Engineering Handoff（交给 DeepSeek 执行）

日期：2026-12-21（Asia/Shanghai）。状态：Handoff / 待实现（按 `Slice 5a → 5b → 5c` 顺序落地）。
基线分支：`layered_harness_gap_analysis` @ `7d74068`（Slices 1–4 已完成并通过本地功能验证）。

> **如何使用本文档**：本文档自包含全部上下文、架构设计、字段契约、避坑清单和验收命令。实现前先阅读 `AGENTS.md`、`docs/development-workflow.md`（§0）和 `docs/templates/meta-harness-change.md`，并维护一份变更记录（建议 `docs/plans/2026-12-21-slice5-solution-lineage-and-views.md`）。**不要**修改本文档未授权的模块，**不要**在未经用户明确授权时启动付费真实 provider 运行。

---

## 1. 背景与目标

### 1.1 问题根因
真实运行观测表明（`failed_model_calls=0`）：
- 当前自进化能稳定推进到 `98.5–98.8`，但容易卡在独立参数/资源微调（如连续增加 worker / 时间预算换取 `+0.1` 级别微增），难以自主发现“该切换求解结构”。
- 复盘 `opt10 / opt12 / opt13` 的机制实际采用情况发现一条关键规律：
  - **自动沉淀并直接进入视野的事实有用**（自动 official 台账、review plan、`eval_s/600s` 利用率与 `headroom`、CPU/valid 统计、plateau 状态）；
  - **靠 Agent 自觉填表/维护的机制基本空转**（`record_experiment` 仅 0–2 次、`workflow memo` 0 次、`diminishing_returns` 0 次触发）。
- 同时，虽然 `mirror_archive()` 早已将历史提交源码只读镜像到 `.archive/candidate_00X.py`，但台账（`trajectory_rows`）和视图并未将**历史解法源码、AST 结构变更、成本利用率、运行期热点画像、本地分支爬坡趋势**串联起来。

### 1.2 核心原则（Agent-Native + 外部卸载）
- **给环境、不加约束**：只增强环境事实与确定性分析/测量原语，不增加强制审批门、强制填表、或任何领域/算法/solver 策略提示。
- **外部确定性程序卸载机械负担**：AST 结构 diff、边际收益/预算占比计算、Pareto 锚点、运行期 `cProfile` 画像、重复测速与方差/分项聚合、本地落账、Review Pin 追踪全部由外部脚本自动完成。
- **Push + Pull 双保险**：
  - **Push 层（下限保障，100% 自动生效）**：Task Agent 热卡和 Strategy Review brief 直接投影结构变更谱系、预算压力、编辑分布和 `work/` 分支爬坡趋势；
  - **Pull 层（上限放大，极简高杠杆）**：`harness_ctx.py` 聚焦少量好记的 CodeAct 原语（`solutions`、`solution_view`/`read_solution`、`diff_solutions`、`extract_symbol`、`cost_gain_view`、`run_bench`、`profile`）。

### 1.3 已在 `7d74068` 落地的内容（严禁重做或破坏）
- **Slice 1**：`bash` / `powershell` 默认 120s / 上限 300s 超时注入、墙钟钳制、嵌套 `codemode` 覆盖与审计；`decision="incomplete"` 保真与 `incomplete_with_mutations`；权威 `note_no_submission`、`plateau_active`、`plateau_switch_after`、`plateau_suppressed_by`。
- **Slice 2**：纯 stdlib `packages/cognitive-harness/src/harness_ctx.py`（只读镜像到 `.harness_tools/harness_ctx.py`，挂载至 `PYTHONPATH`）；`packages/cognitive-harness/src/kernel/experiment_ledger.ts`；slim prompt 与 `.archive/last_draft*` 草稿保护。
- **Slice 3**：ADAPT 冷却退避（`noGainBackoffAfter` / `noGainCooldownUnits`）；`max_keep_draft_without_improvement=3` 有界释放；`PLATEAU(...)` 决策协议行。
- **Slice 4**：收紧 `eval_state.py` 的基线/root duplicate 与 `is_root` 豁免；`review-continuation.json`（仅 `incomplete` 落盘，干净完成删除）与可选 `evidence_refs` / `partial_findings`；dossier 截断恢复（`task_anchor_recovery` / `diagnostic_recovery` / `note_truncated` / `omitted_sections` / 保护块）；纯结构 `artifact_digest`、`workspace_inventory`、`run_health`、`official_eval_budget`。

### 1.4 明确非目标（严禁引入）
- 不引入 Host 侧第二套手动台账工具（如 `record_experiment` / `read_experiments`）。
- 不引入实测 0 使用的 `workflow observe() / memoGet / memoSet`。
- 本轮不新增 `diminishing_returns` 强制 review 触发器（留待 Phase 4 根据真实 run 数据离线标定）。
- 不向任何代码、prompt、schema 或测试断言注入游戏名、具体实例名或 solver 策略提示（如“并行/精英/增量/邻域”等）。
- 不膨胀纯文本 `user prompt`，并保持 compact dossier 硬上限。

---

## 2. 硬性不变量与仓库规则（动手前必读）

1. **核心边界检查（`tools/check_core_boundaries.mjs` L48）**：
   `packages/cognitive-harness/src/kernel/` 下所有文件（含 `experiment_ledger.ts`、`host_pi.ts`、`host_pi_compact_dossier.ts`）**严禁**出现以下正则命中的任何单词（包括注释和字符串）：
   ```text
   \b(?:frontier_engineering|continual_learning_bench|CLBENCH|Frontier|candidate_code|failed_candidate_code|public_metrics|evaluated_history|parentSelection|editMode|pairedRatioDelta|relative_score|best_score|candidate_ids)\b
   ```
   因此在 kernel 代码里必须使用**领域无关命名**：`top_score`、`top_solution`、`score`、`pareto_tags: ["top_score", "fast_high", "compact_high", "distinct_branch"]`、`radar_frontier` 等，**绝对不要**写 `best_score` / `relative_score` / `candidate_ids` / `Frontier`。
2. **`packages/cognitive-harness/src/harness_ctx.py` 约束**：
   - 100% 纯 Python stdlib，零第三方依赖。
   - 兼容 Python 3.10+（严禁 PEP 701 在 f-string 内嵌套相同引号）。
   - 跨平台 Windows / Linux 安全：调用 `os.getloadavg()` 前必须检查 `hasattr(os, "getloadavg")`，CPU 计时优先使用跨平台的 `time.process_time()` / 子进程安全封装（不强依赖 `resource` 模块）。
3. **只读归档路径约束**：
   - `output_dir/candidates/...` 位于 `pi_extension.ts` L355 的 `denyPaths` 中，**绝对不要**把该路径暴露给 Agent。
   - 历史解法路径统一使用工作区相对路径 `.archive/candidate_00X.py`（或初始版本 `.archive/initial.py` / 最优 `.archive/best.py`）。
4. **Dossier 硬预算约束**：
   - `COMPACT_DOSSIER_LIMITS.strategy_l4_l5 = 6000`
   - `COMPACT_DOSSIER_LIMITS.engineering_l1_l3 = 8000`
   - 绝不能突破这两个上限。
5. **Windows PowerShell 5.1 注意**：本地 Shell 环境若为 PowerShell 5.1，链式命令用 `;` 并检查 `$LASTEXITCODE`，不要用 `&&` / `||`。

---

## 3. 三层信息架构总览

```text
Layer 1: 权威磁盘层（全自动维护，0 常驻 token 成本）
  ├─ .frontier_state.json         ← 官方 solutions[]（含 AST 结构与变更、预算%、负载、Pareto 4 锚点、edit_mix、radar_frontier）
  ├─ .archive/candidate_00X.py    ← 只读历史源码镜像（与 solutions[].archive_file 一一对应）
  └─ work/experiment_ledger.jsonl ← 本地实验账本（ctx.run_bench 自动写 + ctx.log_experiment 可选写）
         │
         ├──► Layer 2: Push 雷达视图（按角色定制、去重、硬字符上限）
         │      ├─ Task Agent 热卡（experiment_ledger.ts，≤850 chars / plateau ≤960 chars）
         │      ├─ Strategy Review 视图（pi_extension.ts + host_pi_compact_dossier.ts，≤6000 chars）
         │      └─ Engineering Review 视图（保持聚焦执行健康与当前代码结构，≤8000 chars）
         │
         └──► Layer 3: Pull CodeAct 分析与组合工作台（import harness_ctx as ctx）
                └─ solutions / solution_view / read_solution / diff_solutions / extract_symbol
                   cost_gain_view / run_bench / profile / branches（含趋势） / plateau_view
```

**针对红队审查补入的 3 项关键能力**：
1. **运行期热点透视 `ctx.profile(...)`**：AST 只能说明“改了什么”，`cProfile` + CPU/墙钟比才能回答“548s 到底花在哪了”。
2. **对抗结构重写“死亡谷”的分支爬坡趋势**：新架构第 1 版常低于微调多轮的老 `best`；在热卡 `work:` 行和 `ctx.branches()` 中投影活跃分支最近 3 次本地分数/耗时趋势，让“陡峭爬升的新分支”与“触顶的老 `best`”并排可见。
3. **官方若不吐逐实例时的兜底**：`ctx.run_bench(...)` 原生支持按 case 聚合 `median / spread / elapsed_median_s / time_share_pct / worst_cases`。

---

## 4. Slice 5a 详细设计：解法结构谱系 + Push 雷达 + CodeAct 对比组合原语

### 4.1 `integrations/frontier_engineering/pi_algorithm.py`

#### (a) AST 结构快照与变更分类
在 `_artifact_digest`（当前 L811）附近新增/抽取两个纯 stdlib `ast` 辅助函数：
- `_structure_snapshot(text: str, *, suffix: str = ".py") -> dict[str, Any]`：
  - 提取：
    - `lines`: 行数
    - `bytes`: UTF-8 字节数
    - `imports`: 最多 16 个顶层导入模块名（去重保序）
    - `constants`: `dict[str, str]`，最多 12 个模块级全大写常量，仅保留**短标量字面量**（`int`/`float`/`bool`/`None` 或长度 `<=24` 的 `str`；跳过列表/字典/大常量）
    - `symbols`: 最多 24 个顶层 `def` / `async def` / `class`，每项：
      ```json
      {
        "kind": "def",
        "name": "solve",
        "sig": "(data)",
        "lines": [12, 68],
        "body_hash": "1a2b3c4d"
      }
      ```
      其中 `body_hash` 用 `ast.dump(node, include_attributes=False)` 的 SHA256 前 8 位（**确保能精确区分 `constants_only` 与 `body_edit`**；对 `class` 可附带方法名列表）。
    - 非 `.py` 或语法错误时优雅降级（仅返回 `lines`/`bytes` 与可选 `parse_error`）。
- `_compute_structure_delta(parent_struct: dict | None, cur_struct: dict | None, diff_added: int | None, diff_removed: int | None) -> dict[str, Any]`：
  - **纯 AST `change_kind` 自动判定规则**（100% 领域无关）：
    1. 若 `parent_struct` 为空或无 `symbols` → `"initial"`；
    2. 若出现新增/删除顶层符号（`added_symbols` 或 `removed_symbols` 非空）、新增 `imports`、或（`changed_symbols` 数量 `>= 2` 且 `(diff_added + diff_removed) / max(1, parent_lines) >= 0.25`）→ `"structural_edit"`；
    3. 若顶层符号集合、各符号 `body_hash` 与 `imports` 全部未变，仅模块级 `constants` 值发生改变（或仅字面量变更）→ `"constants_only"`；
    4. 其他情况（已有符号体变更但未增删顶层符号/导入）→ `"body_edit"`。
  - 返回字段：
    ```json
    {
      "change_kind": "constants_only",
      "added_symbols": [],
      "removed_symbols": [],
      "changed_symbols": [],
      "changed_constants": { "NUM_WORKERS": ["32", "56"] },
      "added_imports": [],
      "diff_added": 4,
      "diff_removed": 4
    }
    ```
  - *注意*：序列化进 `history.jsonl` / `.frontier_state.json` 时各列表保持有界（`added/removed/changed_symbols` 各 `<= 12`，`changed_constants` `<= 8`）。

#### (b) 在官方评估落盘处绑定归档路径、结构快照与 Pin 引用
- 初始基线记录（约 L1467）：计算基线 `structure`、`structure_delta`（`change_kind="initial"`），记录 `archive_file`（使用工作区相对路径，先核实基线在 `.archive/` 中的实际文件名；若镜像写入前尚未存在，确保能一致定位 `.archive/initial<suffix>` 或 `.archive/best<suffix>`，绝不指向 `output_dir/candidates/...`）。
- 每次提交评估记录（L1794–1842）：
  - `archive_file`: `f".archive/{candidate_path.name}"`（与 L1883 `mirror_archive(candidates_dir, archive_dir)` 完全一致）；
  - `structure`: 当版 `_structure_snapshot(action["code"], suffix=initial.suffix)`；
  - `structure_delta`: 相对 `parent_text` 的 `_compute_structure_delta(...)`；
  - `review_pin_ref`: 若当前有激活的 review pin / `parent` 携带对应 id，记录其短 id（可选字段，无则省略）；
  - 写入 `entry`（同时覆盖 confirmation loop 中的 `entry` 及 `duplicate_submission` 的 skip entry，以便追踪结构与重复）。

#### (c) 升级 `_trajectory_rows`（L643）与 `_pareto_anchors`（L678），新增 `solutions[]` / `edit_mix` / `radar_frontier`
- 新增 `_solution_lineage(history_rows, *, eval_timeout_s: float | None = None) -> list[dict[str, Any]]`：
  - 按 `eval_rows`（过滤 `kind == "adapt_review"`）构建 `solutions[]`，每项含：
    - 定位：`iter`、`sha8`、`parent`、`parent_iter`（可从 `parent` sha/路径映射回时填入）、`parent_sha8`、`archive_file`
    - 评测与成本：`valid`、`decision`、`score`、`delta_vs_parent`、`delta_best`、`eval_s`、`eval_budget_pct`（`round(eval_s / eval_timeout_s * 100, 1)`，仅 `eval_timeout_s > 0` 时）、`delta_eval_s`（相对 parent 或上一有效评估）、`gain_per_100s`（仅 `delta_eval_s > 1` 且 `delta_vs_parent` 非空时计算，避免除零放大噪声）
    - 结构：`code_bytes`、`diff_added`、`diff_removed`、`structure`（可省略过长字段但保留 `lines`/`imports`/`constants`/`symbols`）、`structure_delta`
    - 元信息：`pareto_tags`、`hypothesis`、`review_pin_ref`、`eval_host_load`（Slice 5b 填入）、`public_breakdown`（Slice 5b 填入）
- 保持 `snapshot["trajectory_rows"]` 向后兼容（可继续保留原有字段并补齐 `eval_budget_pct` / `change_kind` / `archive_file` / `structure_delta_summary`）。
- 升级 `_pareto_anchors(history_rows)`：
  - 支持最多 4 个锚点，使用领域无关标签：`top_score`、`fast_high`（`eval_s <= 0.6 * top.eval_s` 中最高分）、`compact_high`（`code_bytes <= 0.85 * top.code_bytes` 中最高分）、`distinct_branch`（与 `top_score` 顶层符号集合 Jaccard 距离最大——且距离 `> 0`——的有效解中最高分）。
  - 每个锚点附带 `archive_file` 及相对 `top_score` 的简要符号差异计数（如 `sym_jaccard_dist`）。
  - 将命中的锚点标签回填到 `solutions[i]["pareto_tags"]`。
- 新增 `_edit_mix_summary(solutions)`：
  ```json
  {
    "total": { "initial": 1, "constants_only": 2, "body_edit": 1, "structural_edit": 1 },
    "recent_4": { "constants_only": 3, "body_edit": 1, "structural_edit": 0 }
  }
  ```
- 在 `_write_state_snapshot`（L933）写入：
  - `solutions`
  - `edit_mix`
  - `radar_frontier`（**领域无关**，直接供 kernel `experiment_ledger.ts` 读取，严禁含 `best_score`）：
    ```json
    {
      "top_iter": 5,
      "top_score": 98.7112,
      "top_sha8": "a1b2c3d4",
      "top_eval_s": 547.8,
      "top_budget_pct": 91.3,
      "headroom_s": 52.2,
      "fast_anchor": { "iter": 2, "score": 98.17, "eval_s": 180.0, "budget_pct": 30.0 },
      "distinct_anchor": { "iter": 3, "score": 98.1, "eval_s": 310.0, "budget_pct": 51.7 },
      "evals_valid": 5,
      "evals_invalid": 0,
      "active_pin": { "id": "pin#2", "summary": "..." }
    }
    ```
- 精简 `_prompt_text`（L1072–1102）：
  - 当热卡已经展示 lineage 时，不重复铺陈相同 3 行（保留极简 1 行回退仅用于未挂热卡的最小测试环境，或保持净字符不增）；
  - 更新 `CodeAct state:` 单行提示为：`ctx.solutions()`, `ctx.diff_solutions(a, b)`, `ctx.extract_symbol(ref, name)`, `ctx.run_bench(...)`, `ctx.profile(...)`。

### 4.2 `packages/cognitive-harness/src/kernel/experiment_ledger.ts`

> **红线**：务必遵守 §2.1 禁用词列表！本文件绝对不能出现 `best_score` / `relative_score` / `candidate_ids` / `Frontier` 等词。

- **修复 `empty` 盲区**：在 `renderExperimentStateCard`（L192–254）中，只有当本地 `rows`、`branches`、`drafts`、`!plateauActive` **且** `snap.solutions`（及 `snap.radar_frontier`）均为空时，才返回 `empty` 提示。
- **提升字符上限（保持严格硬上限）**：默认 `850` chars，`plateauActive` 时 `960` chars（可通过 `options.maxChars` 覆盖）。
- **分支爬坡趋势提取**：在 `summarizeExperimentLedger` 和 `renderExperimentStateCard` 中，按 `branch` / `artifact_ref` 聚合最近 3 条数值分数（从 `row.metrics.score` / `row.metrics.median` / `row.score` 读取）和耗时，生成 `local_trend`（如 `n=3: 97.2->98.1->98.5` 或 `median=98.4±0.12, n=3`）。
- **推荐雷达渲染格式**：
  ```text
  [Solution & Experiment Radar (CodeAct: import harness_ctx as ctx)]
  frontier: top=it5(98.71, 548s/600s=91%, sha=a1b2c3d4) | fast=it2(98.17, 30%) | evals=5v/0i | headroom=52s
  lineage:
    it5<-it4 98.71(+0.11) 548s(91%) [constants_only: NUM_WORKERS=32->56] .archive/candidate_005.py
    it4<-it3 98.60(+0.43) 505s(84%) [body_edit: worker_search (+38/-12)] .archive/candidate_004.py
    it3<-it2 98.17(+0.14) 410s(68%) [structural_edit: +neighbor_ops] .archive/candidate_003.py
  work: work/hybrid_v1.py [97.2->98.1->98.5, n=3, 42s] | refuted: fixed_seed_sweep
  pin: pin#2 verify quality/sec <=400s
  PLATEAU(streak=..., ...): ...
  pull: ctx.solutions(), ctx.diff_solutions(a,b), ctx.extract_symbol(ref,fn), ctx.run_bench(...), ctx.profile(...)
  ```
  按可用字符预算优雅截断（保留 `frontier` 与 `PLATEAU` 关键信息优先，超长时先收紧 `lineage` 行数与摘要长度）。

### 4.3 `integrations/frontier_engineering/pi_extension.ts` 与 `packages/cognitive-harness/src/kernel/host_pi_compact_dossier.ts`

- **`pi_extension.ts`（`reviewBrief` L264–343）**：
  - 去掉同时塞 `brief.trajectory_rows` 和 `brief.trajectory_ledger` 两份重复数据的做法：保留结构化的 `brief.trajectory_rows`（每行已携带 `eval_budget_pct`、`change_kind`、`structure_delta_summary`、`archive_file`、`pareto_tags`）。
  - 在 `brief.search_topology` 中新增（仅来自 `.frontier_state.json`，纯事实）：
    - `edit_mix`: `state.edit_mix`
    - `cost_gain_summary`: `{ early_gain, late_gain, latest_budget_pct, headroom_s, eval_s_trend }`
    - `pareto_anchors`: 最多 4 类锚点（带 `archive_file` 与符号差异计数）
    - `evidence_and_noise`: `{ eval_host_load_recent, local_spread_recent, public_breakdown_summary, pin_adherence }`
  - 保留 `plateau_active`、`plateau_switch_after`、`plateau_switches`、`keep_draft_no_improve_streak`、`plateau_suppressed_by`。
- **`host_pi_compact_dossier.ts`**：
  - **关键避坑**：`buildCompactDossier`（L508–540）是显式挑字段投影的，任何新增在 `reviewBrief` 上的字段如果没在这里接出，都会被静默丢弃！
  - 更新 `formatLedgerRow`（L206–219）：当行内存在 `eval_budget_pct`、`change_kind`、`archive_file`、`structure_delta_summary` 时紧凑输出（例：`it5 | it4 | a1b2c3d4 | valid | 98.71 (+0.11) | 548s/91% | 15.8KB +4/-4 [constants_only: NUM_WORKERS=32->56] candidate_005.py`）；字段缺失时保持对老测试行完全向后兼容。
  - 在 `dossier.search_topology`（L511–517）中显式投影：`edit_mix`、`cost_gain_summary`、`evidence_and_noise`、`plateau_active`、`plateau_suppressed_by`。
  - 保持 Step 1–5 裁剪与 `<= 6000` 硬上限：超长时优先折叠中间非锚点 lineage 行，尽量保留 `edit_mix` 和 `pareto_anchors`。

### 4.4 `packages/cognitive-harness/src/harness_ctx.py`（Slice 5a 原语）

新增以下纯 stdlib、Python 3.10+ 兼容方法（保留既有 `state/official_ledger/local_ledger/ledger/log_experiment/branches/refuted_directions/plateau_view/artifact_digest/run_health` 向后兼容）：

1. `solutions(limit: int | None = None, valid_only: bool = False) -> list[dict[str, Any]]`
   - 读取 `state().get("solutions")`，若缺失则回退到 `official_ledger()`。
2. `solution_view(ref: int | str = "best") -> dict[str, Any]` 与 `read_solution(ref: int | str = "best") -> str`
   - 内部实现 `_resolve_solution_ref(ref)` 支持：
     - `int`（如 `2`）或 `"it2"` → 按 `iter` 匹配；
     - `"best"` / `"top"` → 最高有效分（或 `HARNESS_BEST_FILE`）；
     - `"fast"` / `"compact"` / `"distinct"` → 按 `pareto_tags` 匹配；
     - 7+ 位 hex sha 前缀 → 按 `sha8` 匹配；
     - `./work/...` 或 `.archive/...` 相对路径 → **必须校验解析后的真实路径留在 workspace 内**（防止路径逃逸）。
3. `diff_solutions(ref_a: int | str, ref_b: int | str = "best", *, mode: str = "summary", symbol: str | None = None, max_lines: int = 200) -> dict[str, Any] | str`
   - `mode="summary"`：返回双方指标并排对比 + AST `added/removed/changed_symbols` + `changed_constants` + `change_kind`；
   - `mode="symbols"`：列出所有变化符号及在 `a`/`b` 中的行号范围与行数增减；
   - `mode="unified"`：返回标准 unified diff（`symbol` 指定时仅 diff 该顶层函数/类源码块，截断到 `max_lines`）。
4. `extract_symbol(ref: int | str, symbol_name: str) -> str`
   - 用 `ast.parse` 定位顶层 `def` / `async def` / `class`（包含装饰器 `decorator_list` 起始行到 `end_lineno`），精确返回完整源码文本；未找到时抛出清晰 `KeyError` 并列出可用顶层符号名。
5. `cost_gain_view() -> dict[str, Any]`
   - 汇总 `per_iter`（`iter/score/delta_vs_parent/eval_s/eval_budget_pct/gain_per_100s/change_kind/eval_host_load`）、`edit_mix`、`pareto_anchors`、`public_breakdown_latest`、`local_spread_recent`。
6. 增强 `branches()` 与 `plateau_view()`：
   - `branches()` 对每个 `./work/` 分支附带 `local_trend`（最近最多 3 条本地实验的 `score/median` 与 `wall_s`）和 `structure_delta_vs_best`；
   - `plateau_view()` 合并 `edit_mix` 与 `cost_gain_summary`。
7. 更新 `help()`，精简列出核心原语。

---

## 5. Slice 5b 详细设计：运行期 Profiling + 分项降噪测速 + 官方公开透传

### 5.1 `integrations/frontier_engineering/pi_algorithm.py`
1. **跨平台宿主机负载采样 `_sample_host_load() -> dict[str, Any]`**：
   - 安全读取 `os.getloadavg()`（若平台不支持则省略 `load_1m/5m/15m`，不抛异常）与 `os.cpu_count()`。
   - 在 `_evaluate`（L1238）调用 `task.evaluate_program(candidate)` 前后各采样一次，记录 `eval_host_load: { load_1m_before, load_1m_after, host_cpus }` 到返回 dict 与 history row，并透传到 `solutions[]` 和 Strategy Review `evidence_and_noise`。
2. **官方公开回执有界透传 `_extract_public_breakdown(raw: Any, metrics: dict[str, Any]) -> dict[str, Any] | None`**：
   - **背景**：当前 L464–466 `_compact_eval_summary` 过滤掉了 `metrics` 里的嵌套 dict/list，L1204–1258 `_evaluate` 在 `valid=True` 时忽略了 `raw.artifacts`。
   - **做法**：即使 `valid=True`，也有界提取：
     - `metrics` 中有价值的嵌套 dict/list（剔除大日志/源码字符串字段）；
     - `raw.artifacts` 中非敏感、非错误日志/非大文本的结构化键（如长度合理的 JSON/dict/list 或标量指标）。
     - 严格限制：单键最多 32 项，整块 JSON 序列化 `<= 4096` 字节，超限记录 `truncated: true`。
   - **落盘位置**：`entry["public_breakdown"]` → `.frontier_state.json` `solutions[].public_breakdown`（**绝不**直接塞进纯文本 `_prompt_text`）。
   - *诚实边界*：若底层 `task.evaluate_program()` 本身只返回聚合分而不返回逐实例明细，这里自然返回 `None`，不造假也不越界读私有源码。

### 5.2 `packages/cognitive-harness/src/harness_ctx.py`（Slice 5b 原语）
1. **`ctx.profile(target, *args, top_n: int = 12, sort_by: str = "cumtime", timeout_s: float = 60.0, cwd: str | None = None) -> dict[str, Any]`**：
   - 纯 stdlib `cProfile` + `pstats`。
   - 支持两类 `target`：
     - **Python callable**：当前进程内 `cProfile.Profile()` 运行（记录 `wall_s = time.perf_counter()`、`cpu_s = time.process_time()`、`cpu_wall_ratio`）；
     - **命令序列（`list[str]` / `str`）或 `.py` 脚本路径**：子进程执行 `sys.executable -m cProfile -o <tmp.prof> ...` 并强制 `timeout_s` 超时回收，再由 `pstats.Stats` 解析。
   - 返回结构：
     ```json
     {
       "ok": true,
       "wall_s": 4.12,
       "cpu_s": 3.95,
       "cpu_wall_ratio": 0.96,
       "host_cpus": 16,
       "top_functions": [
         { "func": "eval_fn", "file": "solver.py", "line": 42, "calls": 12000, "tottime_s": 2.8, "cumtime_s": 3.4, "pct_cum": 82.5 }
       ]
     }
     ```
2. **`ctx.run_bench(target, *, repeats: int = 3, timeout_s: float = 60.0, parse_fn=None, hypothesis: str = "", artifact: str | None = None, branch: str | None = None, lever_class: str | None = None, auto_log: bool = True, verdict: str | None = None, conclusion: str = "") -> dict[str, Any]`**：
   - 支持 `target` 为 Python callable 或命令（`list[str]` / `str`）。
   - 返回值解析约定（领域无关）：
     - 若返回 `int`/`float` → 视为总分 `score`；
     - 若返回 `dict` 含 `"score"` 与可选 `"cases"` dict → 记录总分并聚合 `"cases"`；
     - 若返回 `{case_id: number | {"score": ..., "elapsed_s": ...}}` → 逐 case 聚合；
     - 子进程 stdout 若提供 `parse_fn(stdout)` 则调用，否则尝试自动 `json.loads` 末行/全文 JSON。
   - 统计指标：`repeats` 次独立测量（每次均受 `timeout_s` 约束），计算 `score_stats = {median, min, max, spread, stdev}`、`wall_s`、`cpu_s`、`host_load`（前后采样）。
   - **按 case 自动聚合**（当存在结构化 case 结果时）：对每个 `case_id` 输出 `median / spread / elapsed_median_s / time_share_pct`，并按最差分数与最高耗时生成 `worst_cases`（Top 5）和 `slowest_cases`（Top 5）。
   - **`auto_log=True` 自动入账**：
     - 自动计算 `artifact`（若未传且 `branch` 或 `HARNESS_TARGET_FILE` 存在则自动推断）的 `code_sha12` 与相对 `best` 的 `structure_delta`（`change_kind` + 变更符号）；
     - 将结果以 `source="local_agent"` 追加写入 `work/experiment_ledger.jsonl`（带 `auto_logged: true` 标记，便于 Slice 5c 审计脚本区分自动 vs 手动写入）；
     - 超时/异常自动记 `verdict="invalid"` 并保留截断错误摘要，不丢记录。
   - 更新 `help()`。

---

## 6. Slice 5c 详细设计：离线 Adoption 审计脚本

新增 **`tools/audit_frontier_run.py`**（纯 stdlib，只读解析 run 目录）：
- CLI：`python tools/audit_frontier_run.py <run_dir> [--json]`
- 自动探测并容错读取（文件缺失时标记 `null`/`0`，不崩溃）：`history.jsonl`、`result.json`、`.frontier_state.json`、`work/experiment_ledger.jsonl`、`orchestration-decisions.jsonl`、`process-evidence.jsonl` / `events.jsonl`。
- 输出 4 组硬指标：
  1. **Stability**：`failed_model_calls`、`shell_timeouts`、`incomplete_reviews`、`same_track_continuations`、`keep_draft_releases`。
  2. **Adoption**：`harness_ctx` 导入次数、各方法调用次数（`solutions` / `diff_solutions` / `extract_symbol` / `run_bench` / `profile` / `log_experiment`）、`.archive/` 读取次数、`local_ledger_rows`（拆分为 `auto_logged` vs `manual`）、`review_pin_adherence`。
  3. **Structure & Search**：官方提交数（`valid` / `invalid` / `duplicate`）、`change_kind` 分布（`initial` / `constants_only` / `body_edit` / `structural_edit`）、`eval_budget_pct` 的 min/median/max、Pareto 锚点数、`host_load` 摘要。
  4. **Outcome & Efficiency**：initial/top 分数、总提升、review 后提升分布、总 `eval_s` / 墙钟时间。
- 新增单测 **`tests/test_audit_frontier_run.py`**（使用 `tmp_path` 构造合成 run 目录验证 4 组指标解析与缺失文件容错；明确标注仅验证脚本功能，不代表真实 provider 效果）。

---

## 7. 关键避坑清单（已对照 `7d74068` 核实）

| 编号 | 陷阱 | 规避方式 |
| :--- | :--- | :--- |
| 1 | `check_core_boundaries.mjs` L48 禁止词 | `packages/cognitive-harness/src/kernel/` 下严禁出现 `best_score`、`relative_score`、`candidate_ids`、`Frontier` 等单词（包括注释/字段名）。每次改完必跑 `node tools/check_core_boundaries.mjs`。 |
| 2 | `host_pi_compact_dossier.ts` 显式字段投影 | 仅改 `pi_extension.ts` 的 `reviewBrief` 不会自动进入 dossier；必须同步修改 `buildCompactDossier`（L508–540）与 `formatLedgerRow`（L206–219）。 |
| 3 | `denyPaths` 与 `mirror_archive` 时序 | `pi_extension.ts` L355 禁止访问 `output_dir/candidates/...`；台账只写工作区相对路径 `.archive/candidate_00X.py`，并与 L1883 `mirror_archive` 保持一致。 |
| 4 | 既有热卡字符上限测试 | `tests/kernel_host_pi_codeact.test.ts` 中对 `renderExperimentStateCard` 既有 `<= 700` / `<= 820` 断言，升级为 `850` / `960` 后同步更新断言并验证绝不越界。 |
| 5 | Python 3.10+ 与 Windows 兼容性 | `harness_ctx.py` 禁止 PEP 701 嵌套同引号 f-string；`os.getloadavg()` 加 `hasattr` 判断；`resource` 模块不要硬导入。 |
| 6 | 既有慢测试 | `tests/test_frontier_pi_recovery.py` 含 1 个刻意等待 ~30s 的旧测试，整组 pytest 约 35–45s 属正常；新增测试保持毫秒级/秒级。 |

---

## 8. 测试与验收命令

每个切片完成后执行以下检查（Windows PowerShell 语法示例）：

```powershell
# 1. 核心边界检查（必过）
node tools/check_core_boundaries.mjs

# 2. Node 相关测试（必过）
node --experimental-transform-types --test --test-concurrency=1 tests/cognitive_evolution.test.ts tests/kernel_unit_settlement.test.ts tests/domain_adapters.test.ts tests/kernel_host_pi_codeact.test.ts

# 3. Python 相关测试（必过）
$env:PYTHONPATH='src'; python -m pytest -q tests/test_harness_ctx.py tests/test_frontier_pi_recovery.py tests/test_frontier_pi_infra.py tests/test_audit_frontier_run.py
```

建议新增/扩充的测试覆盖点：
- **Slice 5a**：
  - `tests/test_frontier_pi_recovery.py`：AST `_structure_snapshot` / `_compute_structure_delta` 四类 `change_kind`（`initial` / `constants_only` / `body_edit` / `structural_edit`）、`solutions[]` 持久化（含 `archive_file`、`eval_budget_pct`、`gain_per_100s`）、Pareto 4 锚点（含 `distinct_branch`）、`edit_mix`、`radar_frontier`（无禁用词）。
  - `tests/kernel_host_pi_codeact.test.ts`：`renderExperimentStateCard` 在有官方 `solutions` 时不再输出 `empty`、展示 `lineage` 与 `work/` 分支本地爬坡趋势、严格满足 `<= 850` / `<= 960`；`buildCompactDossier` 透传 `edit_mix` / `cost_gain_summary` / `evidence_and_noise` / `plateau_active`、兼容老行格式、且策略轨严格 `<= 6000` chars。
  - `tests/test_harness_ctx.py`：`solutions()`、`solution_view()`、`read_solution()`（含路径逃逸拦截）、`diff_solutions(mode="summary"|"symbols"|"unified", symbol=...)`、`extract_symbol()`（含装饰器与缺失报错）、`cost_gain_view()`、`branches()` 趋势、`plateau_view()`。
- **Slice 5b**：
  - `tests/test_frontier_pi_recovery.py`：`_sample_host_load()` 跨平台安全、`_extract_public_breakdown()` 在 `valid=True` 时有界透传嵌套指标/artifacts 并截断超大字段。
  - `tests/test_harness_ctx.py`：`ctx.profile()`（callable + subprocess script + 超时保护）、`ctx.run_bench()`（callable + command + 多轮 median/spread + per-case 聚合与 worst_cases + 超时记 invalid + `auto_log` 自动落账且含 `code_sha12` 和 `structure_delta`）。
- **Slice 5c**：
  - `tests/test_audit_frontier_run.py`：合成完整 run 目录 + 缺失文件残缺目录两类测试。

---

## 9. 交付与提交规范

1. 按 3 个干净 commit 拆分：`Slice 5a`、`Slice 5b`、`Slice 5c`（不要把无关改动混入）。
2. 新建/更新变更记录 `docs/plans/2026-12-21-slice5-solution-lineage-and-views.md`（按 `docs/templates/meta-harness-change.md` 填写），**严格分开**四层证据：
   - `功能正确`：列出上述命令精确通过数；
   - `全链路可达`：`未验证`（除非真实 Pi runner 端到端跑过）；
   - `自主采用`：`未验证`（需真实 provider 普通运行）；
   - `净收益`：`未验证`（需冻结快照、控负载、同模型/同预算配对对照）。
3. **不要**自行启动付费真实 run；交付完成后提示用户可冻结快照并运行 `tools/audit_frontier_run.py` 验证采用率，后续依据实测执行 Pruning Gate（零采用且非安全护栏的机制直接删除或收窄）。
