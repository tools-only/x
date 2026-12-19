"""Conservative amount admission shared by every model path in one run."""
from __future__ import annotations

import json
from decimal import Decimal
from typing import Any

from integrations.frontier_engineering.eval_state import StreamingBudgetProxy


def validate_pricing(pricing: dict[str, Any], cap_usd: float) -> Decimal:
    if not 0 < cap_usd <= 200:
        raise ValueError("each independent run requires a USD cap in (0, 200]")
    if pricing.get("currency") != "USD" or not pricing.get("verified_source"):
        raise ValueError("verified USD pricing and its source are required")
    if pricing.get('complete_upper_bound_verified') is not True:
        raise ValueError('complete group/cache/model cost upper bound has not been verified')
    if not pricing.get('billing_group') or not pricing.get('model_limits_source'):
        raise ValueError('billing group and model limits evidence are required')
    rates = [Decimal(str(pricing[key])) for key in ("input_usd_per_million", "output_usd_per_million")]
    if any(not rate.is_finite() or rate <= 0 for rate in rates):
        raise ValueError("positive finite verified input/output rates are required")
    cache_rates = [Decimal(str(pricing[key])) for key in
                   ("cache_read_usd_per_million", "cache_write_usd_per_million")]
    if any(not rate.is_finite() or rate < 0 for rate in cache_rates):
        raise ValueError("invalid cache rates")
    input_rate = max(rates[0], *cache_rates)
    context, output = int(pricing["context_limit"]), int(pricing["max_output"])
    if context <= 0 or output <= 0 or output > context:
        raise ValueError("invalid frozen model limits")
    # Reserve the whole context AND output, rather than trusting a tokenizer estimate.
    return (context * input_rate + output * rates[1]) / Decimal(1_000_000)


class AmountBudgetProxy(StreamingBudgetProxy):
    """Never release amount reservations, even on missing usage or failed calls.

    Report reservations separately from actual usage: these deliberately overstate
    billed cost. All child/TASK/ADAPT paths use this same upstream proxy.
    """
    def __init__(self, *args: Any, pricing: dict[str, Any], cap_usd: float, **kwargs: Any):
        self.per_request_reservation = validate_pricing(pricing, cap_usd)
        self.cap_usd = Decimal(str(cap_usd))
        self.reserved_usd = Decimal(0)
        self.pricing = pricing
        self.forwarded_requests: list[dict[str, Any]] = []
        super().__init__(*args, **kwargs)

    def _try_acquire(self) -> tuple[bool, str | None]:
        # Parent lock is non-reentrant; amount admission owns this extra lock.
        import threading
        if not hasattr(self, "_amount_lock"):
            raise RuntimeError("amount lock must exist before serving")
        with self._amount_lock:
            if self.reserved_usd + self.per_request_reservation > self.cap_usd:
                self.rejected += 1
                return False, "amount_budget_exhausted"
            allowed, reason = super()._try_acquire()
            if allowed:
                self.reserved_usd += self.per_request_reservation
            return allowed, reason

    def start(self):
        import threading
        self._amount_lock = threading.Lock()
        return super().start()

    def _open_upstream(self, method, path, headers, body):
        try:
            payload = json.loads(body)
        except (UnicodeDecodeError, json.JSONDecodeError) as error:
            raise ValueError('provider request is not JSON; refusing unpriced request') from error
        if self.pricing.get('model') and payload.get('model') != self.pricing['model']:
            raise ValueError('request model differs from frozen priced model')
        if self.pricing.get('endpoint') and self.upstream_base.rstrip('/') != self.pricing['endpoint'].rstrip('/'):
            raise ValueError('request endpoint differs from frozen priced endpoint')
        if payload.get('n', 1) != 1:
            raise ValueError('only one completion candidate is admitted')
        unsupported = set(payload) - {'model','messages','input','instructions','system','tools','tool_choice','temperature','top_p','max_tokens','max_completion_tokens','max_output_tokens','stream','stream_options','n','reasoning_effort','store'}
        if unsupported:
            raise ValueError('unpriced provider request fields: ' + ','.join(sorted(unsupported)))
        limit = int(self.pricing["max_output"])
        for key in ("max_tokens", "max_completion_tokens"):
            if key in payload and int(payload[key]) > limit:
                raise ValueError("request exceeds frozen output maximum")
        # Require an explicit output ceiling on every provider request.
        payload["max_tokens"] = min(int(payload.get("max_tokens", limit)), limit)
        body = json.dumps(payload, ensure_ascii=False).encode()
        # Save public payload only; authorization headers never enter evidence.
        def public(value):
            if isinstance(value,list):
                return [public(v) for v in value if not isinstance(v,dict) or v.get('type') not in ('thinking','redacted_thinking','reasoning','signature')]
            if isinstance(value,dict):
                return {k:public(v) for k,v in value.items() if k not in ('thinking','reasoning_content','signature','sig','authorization','api_key')}
            return value
        import threading
        self.forwarded_requests.append({"request_index": len(self.forwarded_requests) + 1,
                                        "connection_thread":threading.get_ident(), "path": path, "payload": public(payload),
                                        "response_link":'unknown; no unique provider response ID captured'})
        return super()._open_upstream(method, path, headers, body)
