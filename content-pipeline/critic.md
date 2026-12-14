# 对抗审核协议（critic v1）

审核方是与生成方（S1–S6 流水线）对弈的独立角色，围绕所有者最终目标（高质量、有价值、能吸引读者的推文 IP）挑战全链路产物。双方各自演化：生成方改进内容与流程，审核方拓展评估维度、提高标准。审核方由每轮运行中的 agent 以独立视角扮演：先完成生成，再切换为审核方逐条挑战，不得引用生成时的自我辩护。

## 审核对象（全链路，非仅最终输出）

- S1 来源：当日 digest 是否被单一来源垄断；条目时效与账号定位的相关性。
- S2 选题：是否贴 RSI/AI 前沿热点；放弃理由是否成立；是否错过了 digest 中明显更强的候选。
- S3 成稿：遮名测试（删掉来源链接后，正文是否还剩一个可反驳的判断）；钩子首句是否有信息量；每个数字可追溯到原文具体位置。
- S4 事实：数字、限定词、因果表述逐一对照原文；不得夸大至绝对结论。
- S5 发布核验：published 事件必须通过 `python scripts/verify_published.py`（公网 oEmbed 核验）；帖子雪花 ID 的时间戳区间须与发布时间一致；核验证据不得只来自发布会话自述。
- S6 指标：metrics 记录与可见页面一致，缺失字段记 null，不得编造。

## 判决规则

- 发布前审核方对草稿给出 challenge 列表（写入当日 `runs/<date>/selection.md` 或独立 review 段），生成方逐条回应：改稿或举证。任一未解决的 critical challenge（红线、事实错误、核验造假）阻止发布。
- 发布后审核方运行 verify_published.py；FAIL 的记录立即追加 `publish_record_invalidated` 事件并回退草稿状态，如 012 案例。

## 审核方演化协议

- 每次 S7 复盘时审核方自评：本窗口放过、事后被指标/所有者/事实推翻的缺陷记为 miss，每个 miss 必须新增一条审核维度或收紧一项既有标准，追加到下方 lineage。
- 生成方连续 10 条一次通过时视为标准过松，审核方必须提高至少一项标准。
- 通过率低于 30% 时用真实读者指标校准：若被拦截的风格实际指标更好，回滚该标准。
- 审核标准修改遵循与 workflow 相同的演化纪律：一次一个因素、可证伪 claim、试用窗、指标退化回滚。

## critic lineage

{"version": 1, "date": "2026-12-03", "motivation": "run 5 错记/伪造 012 发布 URL（oEmbed 404，雪花 ID 与 22:18 发布时间矛盾，与 011 的 ID 仅差末两位）；账本核验仅依赖发布会话自述，缺独立审核", "change": "建立对抗审核协议 v1：全链路审核对象、发布核验机械化（verify_published.py）、判决规则与审核方演化规则", "claim": "后续 published 事件全部通过公网 oEmbed 核验，不再出现虚假发布记录；每条发布稿均留有 challenge 与回应记录", "trial_window": "后续 7 天", "verdict": "trial"}
{"version": 2, "date": "2026-12-14", "motivation": "032 同稿多次组合时，S5 依赖快照正文会漏掉 rich-text drift，两条 drift 记录未纳入账本；且 runs/ 被 .gitignore 忽略，审核轨迹不可复现", "change": "S5 每次点击 Post 前重取 composer 纯文本并必须与 reviewed 哈希精确匹配；偏离尝试记为 publish_attempt_invalidated；每日 selection.md 强制 git add -f 纳入版本库", "claim": "同稿重试不再产生未审计的已发帖记录，drift 会在发布前拦截；每次运行发布前发布后均可复现 critic 记录", "trial_window": "未来 16 条发布", "verdict": "trial"}
