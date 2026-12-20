import json
import time
from concurrent.futures import ThreadPoolExecutor
import pytest
from integrations.v015.budget import AmountBudgetProxy

def proxy(tmp_path,limit):
    return AmountBudgetProxy("http://unused","SECRET_SENTINEL",pricing={},cap_usd=0,amount_limit_waived=True,max_model_calls=limit,deadline=time.monotonic()+60,budget_state_path=tmp_path/"budget.json")

@pytest.mark.parametrize("limit,admitted,expected",[(40,36,4),(60,52,8),(60,50,10),(60,49,11),(60,59,1)])
def test_review_boundary_total_remaining(tmp_path,limit,admitted,expected):
    p=proxy(tmp_path,limit)
    for _ in range(admitted):
        assert p._try_acquire()[0]; p._release()
    snapshot=json.loads((tmp_path/"budget.json").read_text())
    assert snapshot["remainingModelCalls"]==expected
    assert snapshot["admittedModelCalls"]==admitted
    assert snapshot["nextRequestIncluded"] is False
    assert "SECRET_SENTINEL" not in json.dumps(snapshot)

def test_retry_reject_concurrency_and_interrupted_review(tmp_path):
    p=proxy(tmp_path,8)
    # All paths use admission, including retry/failed ADAPT/child requests.
    with ThreadPoolExecutor(max_workers=12) as pool:
        admitted=list(pool.map(lambda _:p._try_acquire()[0],range(12)))
    assert sum(admitted)==8
    snapshot=json.loads((tmp_path/"budget.json").read_text())
    assert snapshot["remainingModelCalls"]==0
    assert snapshot["admittedModelCalls"]==8 and snapshot["rejectedModelCalls"]==4
    # A terminal in-flight snapshot must not invent completion or refund.
    assert snapshot["inflightModelCalls"]==8
    p._release()
    assert p.budget_snapshot()["remainingModelCalls"]==0
    assert p.budget_snapshot()["inflightModelCalls"]==8
    assert p._try_acquire()[0] is False

def test_rejected_handler_release_preserves_other_inflight(tmp_path):
    import threading
    p=proxy(tmp_path,1)
    assert p._try_acquire()[0]
    def rejected_handler():
        assert not p._try_acquire()[0]
        p._release()
    thread=threading.Thread(target=rejected_handler); thread.start(); thread.join()
    assert p.budget_snapshot()["inflightModelCalls"]==1
    p._release()
    snapshot=p.budget_snapshot()
    assert snapshot["inflightModelCalls"]==0 and snapshot["remainingModelCalls"]==0
