import pytest
from integrations.v015.runner import evolution_schedule
from integrations.v015.runner import submission_parts
from integrations.v015.runner import candidate_portfolio
from integrations.v015.runner import select_candidate_parent
from integrations.v015.runner import candidate_progress
from integrations.v015.runner import unsubmitted_turn_reason


def test_progress_uses_same_instance_best_and_resets_between_problems():
    rows=[]
    for name,error,expected in [('a',1,(False,0)),('a',1,(True,1)),('a',2,(True,2)),
                                ('a',0.5,(True,0)),('b',10,(False,0)),('b',9,(True,0))]:
        metrics={'valid':True,'nmse':error}
        progress=candidate_progress(rows,name,metrics)
        assert (progress['progress_comparable'],progress['no_progress_streak'])==expected
        rows.append(dict(instance_id=name,candidate_id=str(len(rows)),metrics=metrics,**progress))
    assert candidate_progress(rows,'b',{'valid':False,'nmse':None})['no_progress_streak']==1
    assert candidate_progress(rows,'b',{'valid':True,'nmse':None})['improved'] is False
    assert candidate_progress([dict(instance_id='c',metrics={'valid':False,'nmse':None})],
                              'c',{'valid':True,'nmse':1})['progress_comparable'] is False
    assert candidate_progress(rows,'b',{'valid':True,'nmse':8})['progress_reference']['nmse']==9


def test_parent_selection_preserves_exploration_and_problem_boundary():
    rows=[dict(instance_id='a',candidate_id=name,candidate={'expression':'x0'},
               metrics={'valid':True,'nmse':error,'complexity':size})
          for name,error,size in [('accurate',0.01,20),('small',0.1,3),('losing',1,30)]]
    portfolio=candidate_portfolio(rows,'a')
    assert select_candidate_parent(portfolio,'best')['candidate']['candidate_id']=='accurate'
    assert select_candidate_parent(portfolio,'diverse')['candidate']['candidate_id']=='small'
    assert select_candidate_parent(portfolio,'losing')['candidate']['candidate_id']=='losing'
    assert select_candidate_parent(portfolio,'latest')['candidate']['candidate_id']=='losing'
    assert select_candidate_parent(portfolio,'root')['candidate'] is None
    assert select_candidate_parent(portfolio,'other_problem')['status']=='unresolved'
    assert select_candidate_parent(candidate_portfolio(rows,'b'),'accurate')['candidate'] is None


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

def test_lineage_costs_preserve_losses_unknowns_and_instance_boundary():
    def row(name, parent, error, cost=None, instance='a'):
        return dict(instance_id=instance,candidate_id=name,parent_id=parent,
                    metrics={'valid':True,'nmse':error,'complexity':5},task_execution=cost or {})
    rows=[row('a1',None,1,{'wall_seconds':2,'admitted_model_requests':3}),
          row('a2','a1',2,{'wall_seconds':4,'admitted_model_requests':5}),
          row('a3','a2',0.5),row('other',None,0,instance='b'),row('orphan','other',4)]
    result=candidate_portfolio(rows,'a')
    first,orphan=result['lineages']
    assert first['candidate_ids']==['a1','a2','a3']
    assert first['best_validation_nmse']==0.5
    assert first['pareto_candidate_ids']==['a3']
    assert first['observed_model_requests']==8 and first['observed_wall_seconds']==6
    assert first['missing_request_cost_count']==first['missing_wall_cost_count']==1
    assert [r['nmse_reduction'] for r in first['parent_error_deltas']]==[-1,1.5]
    assert orphan['unresolved_parent_ids']==['other']
    assert orphan['parent_error_deltas']==[]
    assert candidate_portfolio(rows,'missing')['lineages']==[]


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

def test_interrupted_turn_recovery_is_bounded_and_preserves_session_budget():
    import ast
    import time
    from pathlib import Path
    from types import SimpleNamespace
    source=Path('integrations/v015/runner.py').read_text()
    tree=ast.parse(source)
    loop=next(n for n in ast.walk(tree) if isinstance(n,ast.For) and isinstance(n.target,ast.Name) and n.target.id=='recovery')
    code=compile(ast.fix_missing_locations(ast.Module(body=[loop],type_ignores=[])),'runner-recovery','exec')
    length={'type':'agent_end','messages':[{'role':'assistant','stopReason':'length'}]}
    transient={'type':'agent_end','messages':[{'role':'assistant','stopReason':'error','errorMessage':'502: upstream_unreachable'}]}
    submitted={'type':'tool_execution_end','toolName':'submit_candidate','result':{'details':{'candidate':{'expression':'x0'}}}}
    for initial,responses,calls,remaining,expected in [([length],[[submitted]],0,60,1),([length],[[length],[length]],0,60,2),([transient],[[submitted]],0,60,1),([transient],[[transient],[transient]],0,60,2),([transient,submitted],[],0,60,0),([transient],[],10,60,0),([transient],[],0,40,0),([submitted],[],0,60,0),([length],[],10,60,0),([length],[],0,40,0),([{'type':'agent_end','messages':[{'role':'assistant','stopReason':'stop'}]}],[],0,60,0)]:
        sent=[]; logged=[]; replies=iter(responses)
        kernel=SimpleNamespace(send=lambda *a,**kw:sent.append((a,kw)),wait_for_agent_events=lambda **kw:next(replies))
        scope=dict(kernel=kernel,events=list(initial),proxy=SimpleNamespace(calls=calls),stop={'max_model_calls':10},deadline=time.monotonic()+remaining,time=time,output=Path('.'),index=4,append=lambda *a:logged.append(a),unsubmitted_turn_reason=unsubmitted_turn_reason)
        exec(code,scope)
        assert len(sent)==len(logged)==expected
        assert all(a[0]==('prompt',) for a in sent)
        if responses and responses[0]==[submitted]: assert submitted in scope['events']


@pytest.mark.parametrize('stop,error,expected',[
    ('error','502: upstream_unreachable','transient_provider_error'),
    ('error','HTTP 503 unavailable','transient_provider_error'),
    ('error','429: rate limited','transient_provider_error'),
    ('error','401: unauthorized','provider_error'),
    ('error','403: budget denied','provider_error'),
    ('error','unknown error mentions 502','provider_error'),
    ('aborted','502: cancelled','provider_aborted'),
    ('stop','502: quoted in normal response','no_submission'),
    ('length','','output_length_limit'),
])
def test_unsubmitted_stop_uses_actual_last_assistant_result(stop,error,expected):
    old={'type':'message_end','message':{'role':'assistant','stopReason':'error','errorMessage':'502: old'}}
    last={'type':'agent_end','messages':[{'role':'assistant','stopReason':stop,'errorMessage':error}]}
    assert unsubmitted_turn_reason([old,last])==expected
    assert unsubmitted_turn_reason([])=='no_submission'
