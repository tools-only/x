# X 内容 IP 流水线

目标：为「AI 及相关内容分享 IP」提供每日内容的生产、审核、发布、指标反馈闭环。设计映射自 `docs/plans/2026-12-02-self-evolution-architecture-refactor.md` 的四阶段自进化架构。

运行入口是 `workflow.md`：它定义每日的 S1 追踪 → S2 选题 → S3 成稿 → S4 门禁 → S5 发布 → S6 反馈，以及 S7 周期演化。workflow 本身按其演化协议版本化，历史在 `workflow-lineage.jsonl`。Orca 每日 09:00（Asia/Shanghai）自动化按它执行。

## 目录

- `workflow.md`：每日 workflow 定义（演化对象）。
- `workflow-lineage.jsonl`：workflow 版本谱系，每次修改一行（motivation、change、claim、trial_window、verdict）。
- `config.json`：流水线配置。所有者已授权自主发布并选定 Chrome GUI 通道，`publishing.enabled` 为 `true`（不走 X API，不读取 Cookie）。
- `sources.json`：本地信息源资源库，仅存来源元数据（稳定 ID、名称、入口、类型、关注范围、入库理由、启用状态及可选的示例入口）。`rss` 和 `hn_algolia` 自动抓取，`web` 由 agent 每日查看。新增或暂停来源在这里维护，不在这里保存抓取内容。
- `drafts/`：每条草稿一个 Markdown 文件，front matter 记录 id、状态、主题、来源。
- `runs/<date>/`：每日运行产物——`digest.jsonl`/`digest.md`（S1 追踪结果）、`selection.md`（S2 选题与放弃理由）、`retro.md`（S7 复盘）。
- `ledger/content-ledger.jsonl`：内容账本，追加写入。每行一个事件：`drafted` / `reviewed` / `publishing` / `published` / `retired`，带 `actor_origin`（`owner` / `agent`）。
- `ledger/metrics.jsonl`：指标账本，追加写入。每行一条已发布推文的指标快照：likes、replies、reposts、impressions、采集时间。
- `scripts/check_drafts.py`：发布前检查。对草稿做重复、长度与关键词检查。
- `scripts/fetch_sources.py`：S1 信息源追踪，读取 `sources.json` 中启用的 RSS/API 来源，按稳定 `source_id` 标记条目，并在当日 digest 列出需要 agent 研读的 `web` 来源。
- `scripts/x_api.py`：旧的官方 API 辅助脚本，当前发布通道已改为 Chrome GUI，不再是每日路径（保留仅作历史参考，未删除以避免误改）。

来源库是长期维护的入口目录。`runs/<date>/digest.*` 是每日选题处理材料，不属于来源库；复盘时按 `source_id` 统计来源的可用性、相关候选、入选和发布后的表现，具体维护规则见 `workflow.md`。

## 状态流

```
draft → reviewed → publishing → published
                 ↘ retired（重复、过时或指标差）
```

- `draft`：agent 生成，未经人审。
- `reviewed`：agent 自检通过（check_drafts.py）。
- `publishing`：已向官方 API 发起发布尝试，未知结果须先核对。
- `published`：已发到 X，账本记录 tweet id 与时间。
- `retired`：不再发布；账本记录原因，哈希进入拦截名单。

## 四阶段映射

| 自进化架构 | 内容流水线 |
| --- | --- |
| Phase 1 actor_origin + 双账本 + 可执行 guard | 账本区分 owner/agent 来源；check_drafts.py 与 x_api.py 是发布前的可执行 guard |
| Phase 2 预提交回放 | 新草稿与全部历史账本比对，拦截重复与已知失败模式 |
| Phase 3 lineage | 每条内容的版本、结果、淘汰原因都在账本；retired 哈希不得重新发布 |
| Phase 4 阶段记忆 | metrics.jsonl 汇总出高互动主题/句式，写回 topics 配置供下轮选题 |

## 证据分层（沿用 docs/development-workflow.md）

- 功能正确：check_drafts.py 对正负例的本地运行结果。
- 链路可达：从草稿生成到账本记录的完整本地流程。
- 真实采纳：首次真实发布、帖子 URL 与所有者授权记录。
- 净收益：发布后指标相对基线的变化。未验证的层级保持「未验证」标注。
