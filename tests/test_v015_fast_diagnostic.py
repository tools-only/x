import pytest
from integrations.v015.runner import evolution_schedule

def test_ordinary_cadence_unchanged():
    schedule=evolution_schedule({'mode':'U'})
    assert (schedule['milestoneEveryN'],schedule['strategyEveryN'],schedule['maxRounds'])==(4,8,4)

def test_fast_cadence_explicit_and_method_free():
    schedule={**evolution_schedule({'mode':'U'}),'milestoneEveryN':1,'strategyEveryN':2,'maxRounds':8}
    manifest={'mode':'S','diagnostic_protocol':'fast_core_loop_v1','evolution_schedule':schedule}
    assert evolution_schedule(manifest)==schedule
    for patch in ({'mode':'U'},{'initial_components':[{'kind':'skill'}]},{'evolution_schedule':{**schedule,'maxRounds':9}}):
        with pytest.raises(ValueError): evolution_schedule({**manifest,**patch})
    with pytest.raises(ValueError): evolution_schedule({'mode':'S','evolution_schedule':schedule})
