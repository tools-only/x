# X-bot 仓库 Git 约定

- `.gitignore` 里已有顶层 `runs/` 忽略规则，会同时忽略 `content-pipeline/runs/`。这是本仓库历史约定（运行产物不进 Git）。
- 内容流水线的可复现真值进 Git：workflow、config、sources、drafts、ledger、scripts。
- 运行产物留在本地：runs/<date>/（digest、selection、publish-body、retro）。复盘点子若产生 workflow 修改，把结论写进 workflow-lineage.jsonl（会进 Git），而非只留在 runs。
- 不要改 .gitignore 来追踪 runs/；每日自动化直接读本地文件。
