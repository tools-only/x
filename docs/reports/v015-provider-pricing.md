# AZ glm-5.3-flash provider pricing evidence

Update 2026-12-20: the user explicitly waived fee accounting and monetary limits for real validation. The unknown prices below remain unknown but no longer block that explicitly authorized run mode; request/time/isolation limits still apply. This is not evidence that the service is free.

Checked read-only endpoints on 2026-12-19 using the configured `az` provider. Credentials are not recorded here or in run artifacts. No model completion or other paid request was made.

## Observed pricing

`GET https://az.gptplus5.com/api/pricing` reports for `glm-5.3-flash`: `model_ratio=0.2`, `completion_ratio=3.5`, and `cache_ratio=0.2875`. Enabled groups are `cc`, `default`, `svip`, and `vip`. The same response exposes `group_ratio` values including `cc=1`, `default=1`, and a public maximum of `2` for `azure-gpt`; it does not expose ratios for `svip` or `vip`, nor a cache write ratio. The pricing response is versioned `a42d372ccf0b5dd13ecf71203521f9d2`.

`GET /api/status` reports `quota_per_unit=500000` and quota display type `USD`. `GET /api/usage/token` reports model limits disabled and no selected group. Account balance and concurrent usage are omitted from artifacts and cannot establish this experiment's consumption.

## Cost ceiling determination

A complete per-request or per-run USD upper bound is **not verified**. The public response does not establish the active group for this credential, does not publish `svip`/`vip` group ratios, and does not publish cache-write pricing. The visible group value `2` is therefore only an observed public ratio, not a safe bound for this run. Do not start paid experiments until the run manifest has an independently authorized conservative spend ceiling and a stop mechanism that does not rely on account balance deltas.

## Evidence files

- `runs/v015-pricing/pricing-glm-5.3-flash.json`
- `runs/v015-pricing/status.json`
- `runs/v015-pricing/usage-token-sanitized.json`

The evidence files are sanitized and contain no key, token, prompt, response, or private account balance.

## Model availability and context limits

`GET /v1/models` lists `glm-5.3-flash`, owned by `custom`, with OpenAI and Anthropic endpoint types. No context window, maximum output length, RPM, or TPM metadata is returned; those limits remain unverified. The selected row is retained in `runs/v015-pricing/models-glm-5.3-flash.json`.

## Conditional unit-price calculation

A conditional legacy-quota calculation is `quota=(input+output*completion_ratio)*model_ratio*group_ratio`, followed by `USD=quota/500000`. Under that interpretation and group ratio 1, the observed AZ values imply input USD0.40/M, output USD1.40/M, and cache-read USD0.115/M. Group ratio 2 would double these values; it is not established as the credential's group or as a complete ceiling. This formula is an explicit calculation assumption, not a verified AZ deployment contract. Cache-write rates and possible expression-based pricing remain unknown.

The New API documentation site was reachable, but the retrieved client-rendered document did not expose enough formula text to verify this calculation. Therefore no external documentation is used to upgrade the AZ cost-ceiling conclusion.

## Query boundary

The user or AZ platform must provide dated authoritative evidence for the actual billing group/multiplier including fallback routing; USD upper bounds for input/output/cache-read/every cache-write type plus additional charges; and context/output limits for the exact model/endpoint. No key or private account export is needed. A dedicated platform-enforced USD200 run limit may support enforcement, but cannot be inferred from shared account balance. Until evidence and the shared stop mechanism are verified, complete_upper_bound_verified stays false and paid execution remains blocked. The conditional group-1 calculation does not replace evidence. See [the runbook](v015-runbook.md) for offline reproduction and BC/R restrictions.

Only read-only GETs to pricing, status, usage/token and models were used. No unbounded token logs or management endpoints were queried. No access-control failure was bypassed. The `/v1/models` request initially returned an incomplete transfer; a subsequent ordinary GET succeeded.
