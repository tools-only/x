import threading
from integrations.v015.budget import AmountBudgetProxy

def test_explicit_amount_waiver_keeps_request_limit_without_fake_price():
    proxy=AmountBudgetProxy('http://localhost:1','',pricing={'max_output':4096},cap_usd=None,amount_limit_waived=True,max_model_calls=2)
    proxy._amount_lock=threading.Lock()
    assert proxy._try_acquire()[0]
    proxy._release()
    assert proxy._try_acquire()[0]
    proxy._release()
    assert proxy._try_acquire()[0] is False
    assert proxy.amount_limit_waived
