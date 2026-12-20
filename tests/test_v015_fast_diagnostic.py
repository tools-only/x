import pytest
from integrations.v015.runner import evolution_schedule
from integrations.v015.runner import submission_parts
from integrations.v015.runner import candidate_portfolio


def test_portfolio_keeps_losing_branches_and_separates_problems():
    def row(i,error,size,instance='a',parent=None):
        return dict(instance_id=instance,candidate_id=i,parent_id=parent,candidate={'expression':'x0'},
                    metrics=dict(valid=True,nmse=error,complexity=size),task_execution={'wall_seconds':1})
    rows=[row('a1',1,10),row('a2',2,5,parent='a1'),row('a3',3,12),row('b1',0,1,'b')]
    result=candidate_portfolio(rows,'a')
    assert [r['candidate_id'] for r in result['candidates']]==['a1','a2','a3']
    assert result['pareto_candidate_ids']==['a1','a2']
    assert result['candidates'][1]['parent_id']=='a1'
    assert candidate_portfolio(rows,'missing')['candidates']==[]
    rows.append({**row('bad',0,1),'metrics':{'valid':False,'nmse':None}})
    assert candidate_portfolio(rows,'a')['pareto_candidate_ids']==['a1','a2']

def test_decision_is_public_experiment_account_not_math_identity(tmp_path):
    from experiments.v015.symbolic_regression.task import prepare_assets,score_public
    assets=prepare_assets(tmp_path,seed=3,count=1)
    candidate,decision,digest=submission_parts({'expression':'x0','decision':'Skipped the pinned trial after observing invalid parameters.'})
    assert decision.startswith('Skipped')
    assert set(candidate)=={'expression','parameters'}
    assert score_public(assets['instances'][0]['public_dir'],**candidate)['valid']
    assert digest==submission_parts({'expression':'x0','decision':'Actually ran a different trial.'})[2]
    assert submission_parts({'expression':'x0'})[1] is None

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
