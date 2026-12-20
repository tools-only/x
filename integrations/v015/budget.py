"""Conservative amount admission shared by every model path in one run."""
from __future__ import annotations

import json
import threading
import time
import os
from pathlib import Path
from decimal import Decimal
from typing import Any

from integrations.frontier_engineering.eval_state import StreamingBudgetProxy
from integrations.v015.public_evidence import public_evidence
from integrations.v015.request_correlation import request_digest, CorrelatedConnection, correlate_requests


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
    def __init__(self, *args: Any, pricing: dict[str, Any], cap_usd: float, amount_limit_waived: bool = False, budget_state_path: Path | None = None, **kwargs: Any):
        self.amount_limit_waived = amount_limit_waived
        self.per_request_reservation = Decimal(0) if amount_limit_waived else validate_pricing(pricing, cap_usd)
        self.cap_usd = Decimal('Infinity') if amount_limit_waived else Decimal(str(cap_usd))
        self.reserved_usd = Decimal(0)
        self.pricing = pricing
        self.forwarded_requests: list[dict[str, Any]] = []
        self._transport_lock=threading.Lock()
        self._amount_lock=threading.Lock()
        self._projection_lock=threading.Lock()
        self._admission_thread=threading.local()
        self.budget_state_path=budget_state_path
        super().__init__(*args, **kwargs)
        self._publish_budget()

    def budget_snapshot(self):
        with self._lock:
            return {"source":"proxy_admission","remainingModelCalls":max(0,self.max_model_calls-self.calls) if self.max_model_calls else None,"totalModelCalls":self.max_model_calls or None,"admittedModelCalls":self.calls,"rejectedModelCalls":self.rejected,"inflightModelCalls":self.reserved,"wallSecondsRemaining":max(0,self.deadline-time.monotonic()) if self.deadline!=float("inf") else None,"sampledAt":int(time.time()*1000),"snapshotScope":"admission snapshot before next request; next request not included","nextRequestIncluded":False}

    def _publish_budget(self):
        if self.budget_state_path is None: return
        # Serialize publication as well as sampling so concurrent parent/child
        # completions cannot replace a newer counter snapshot with an older one.
        with self._projection_lock:
            temporary=self.budget_state_path.with_suffix(".pending")
            temporary.write_text(json.dumps(self.budget_snapshot()),encoding="utf-8")
            os.replace(temporary,self.budget_state_path)

    def _try_acquire(self) -> tuple[bool, str | None]:
        # Parent lock is non-reentrant; amount admission owns this extra lock.
        import threading
        if not hasattr(self, "_amount_lock"):
            raise RuntimeError("amount lock must exist before serving")
        with self._amount_lock:
            if self.reserved_usd + self.per_request_reservation > self.cap_usd:
                with self._lock: self.rejected += 1
                self._admission_thread.admitted=False
                self._publish_budget()
                return False, "amount_budget_exhausted"
            # Base proxy counts calls+reserved, but calls already includes every
            # admitted request. In-flight work must not consume the same slot twice.
            with self._lock:
                reason=("wall_clock_budget_exhausted" if time.monotonic()>=self.deadline else
                        "model_call_budget_exhausted" if self.max_model_calls and self.calls>=self.max_model_calls else None)
                allowed=reason is None
                if allowed:
                    self.calls+=1; self.reserved+=1
                else:
                    self.rejected+=1; self.last_reject_reason=reason
            if allowed:
                self.reserved_usd += self.per_request_reservation
            self._admission_thread.admitted=allowed
            self._publish_budget()
            return allowed, reason

    def _release(self):
        # The base HTTP handler also calls release after a rejected admission.
        # That request must not decrement another thread's in-flight count.
        if getattr(self._admission_thread,"admitted",False):
            super()._release()
            self._admission_thread.admitted=False
        self._publish_budget()

    def start(self):
        import threading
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
        hook_digest=request_digest(payload)
        for key in ("max_tokens", "max_completion_tokens"):
            if key in payload and int(payload[key]) > limit:
                raise ValueError("request exceeds frozen output maximum")
        # Require an explicit output ceiling on every provider request.
        payload["max_tokens"] = min(int(payload.get("max_tokens", limit)), limit)
        body = json.dumps(payload, ensure_ascii=False).encode()
        # Save public payload only; authorization headers never enter evidence.
        with self._transport_lock:
            index=len(self.forwarded_requests)+1
            row={"request_index":index,"local_request_id":f"transport-{index}","connection_thread":threading.get_ident(),"path":path,"payload":public_evidence(payload),"hook_payload_sha256":hook_digest,"forwarded_payload_sha256":request_digest(payload),"response_state":"not_received","response_stream_completion":"unknown; body is not inspected by correlation"}
            self.forwarded_requests.append(row)
        try:
            connection=super()._open_upstream(method,path,headers,body)
        except BaseException as error:
            with self._transport_lock: row.update(response_state="transport_open_error",response_error_type=type(error).__name__)
            raise
        return CorrelatedConnection(connection,row,self._transport_lock)

    def correlate_hook_requests(self,hooks):
        with self._transport_lock: return correlate_requests(hooks,list(self.forwarded_requests))
