import json
from decimal import Decimal
import pytest
import os
import sys
from integrations.v015.budget import validate_pricing, AmountBudgetProxy
from tools.v015_experiment import prepare, verify_manifest, paid_admission
from tools.v015_audit import audit

def pricing():
    return dict(currency='USD',verified_source='offline-fixture',complete_upper_bound_verified=True,billing_group="offline",model_limits_source="offline-fixture",cache_read_usd_per_million=1,cache_write_usd_per_million=1,input_usd_per_million=1,output_usd_per_million=2,context_limit=1000,max_output=100)

def test_pricing_conservative():
    assert validate_pricing(pricing(),200)==Decimal('0.0012')
    for cap in (0,201,float('nan')):
        with pytest.raises(ValueError): validate_pricing(pricing(),cap)
    with pytest.raises((ValueError,KeyError)): validate_pricing({k:v for k,v in pricing().items() if k != "cache_write_usd_per_million"},200)
    with pytest.raises(ValueError): validate_pricing({k:v for k,v in pricing().items() if k != "complete_upper_bound_verified"},200)

def test_prepare_frozen_assets_and_no_paid_authorization(tmp_path):
    spec=tmp_path/'spec.json'; spec.write_text(json.dumps(dict(mode='S',model='glm-5.3-flash',seed=3,units=2,spend_cap=200,pricing=pricing())))
    out=tmp_path/'out'; manifest=prepare(spec,out)
    assert len(manifest['assets']['instances'])==2
    verify_manifest(out/'manifest.json')
    with pytest.raises(ValueError,match='authorized'): paid_admission(manifest)
    manifest['real_run_authorized']=True
    with pytest.raises(ValueError,match='isolation'): paid_admission(manifest)
    (out/'assets/public/extra.txt').write_text('changed')
    with pytest.raises(ValueError,match='assets changed'): verify_manifest(out/'manifest.json')

def test_amount_reservations_not_released_on_failure():
    import threading
    proxy=AmountBudgetProxy('http://localhost:1','',pricing=pricing(),cap_usd=.002,max_model_calls=10)
    proxy._amount_lock=threading.Lock()
    assert proxy._try_acquire()[0]
    proxy._release()
    assert proxy._try_acquire()==(False,'amount_budget_exhausted')
    assert proxy.reserved_usd==Decimal('.0012')

def test_pricing_rejects_unknown_or_multi_completion_fields():
    proxy=AmountBudgetProxy("http://localhost:1","",pricing=pricing(),cap_usd=1)
    for payload in ({"n":2},{"unknown_field":1}):
        with pytest.raises(ValueError): proxy._open_upstream("POST","/chat/completions",{},json.dumps(payload).encode())

def test_audit_never_keyword_adoption(tmp_path):
    (tmp_path/'manifest.json').write_text(json.dumps({'batch_id':'test'}))
    state=tmp_path/'runs/U/harness_pi'; state.mkdir(parents=True)
    (state/'public-events.jsonl').write_text(json.dumps({'type':'input','sequence':1})+'\n')
    (state/'process-evidence.jsonl').write_text(json.dumps({'input_sequence':1,'type':'tool','summary':'autonomously discovered revised and used V2 successfully'})+'\n')
    rows=audit(tmp_path/'manifest.json',tmp_path/'audit')
    assert len(rows)==1
    assert set(rows[0]['verdict'].values())=={'unknown'}

@pytest.mark.skipif(sys.platform!="linux" or not os.environ.get("V015_RUNTIME_ROOT"), reason="requires audited Linux bubblewrap runtime")
def test_real_pi_local_sse_smoke(tmp_path,monkeypatch):
    import importlib.util
    from experiments.v015.symbolic_regression.task import prepare_assets
    from integrations.frontier_engineering.pi_launcher import resolve_pi_cli
    from integrations.v015.runner import run_session
    from pathlib import Path
    repo=Path(__file__).resolve().parents[1]
    module_spec=importlib.util.spec_from_file_location('v015_mock',repo/'tests/test_frontier_cognitive_pi.py')
    mock=importlib.util.module_from_spec(module_spec); module_spec.loader.exec_module(mock)
    def responder(body):
        tools={tool["function"]["name"] for tool in body.get("tools",[])}
        if "finish_evolution" in tools:
            return mock._tool_turn("review-finish","finish_evolution",{"decision":"unchanged","note":"No component change is justified by this scripted diagnostic."})
        # Two provider requests per task invocation expose the fixed TASK prompt.
        completed=sum(message.get('role')=='assistant' and any(call.get('function',{}).get('name')=='sr_evaluate' for call in message.get('tool_calls',[])) for message in body['messages'])
        submitted=sum(message.get('role')=='assistant' and any(call.get('function',{}).get('name')=='submit_candidate' for call in message.get('tool_calls',[])) for message in body['messages'])
        if completed <= submitted:
            return mock._tool_turn('eval-'+str(len(body['messages'])),'sr_evaluate',{'args':{'expression':'x0'}})
        return mock._tool_turn('call-'+str(len(body['messages'])),'submit_candidate',{'expression':'x0','decision':'Scripted public account: evaluated x0; no semantic adoption claim.'})
    with mock.MockSSEServer(responder) as server:
        monkeypatch.setenv('V015_OFFLINE_KEY','offline')
        runtime=Path(os.environ["V015_RUNTIME_ROOT"])
        cli=resolve_pi_cli({"algorithm":{"pi_cli":str(runtime/"node_modules/@earendil-works/pi-coding-agent/dist/cli.js")}},runtime); assets=prepare_assets(tmp_path/'assets',seed=3,count=5)
        m={'batch_id':'offline-smoke','mode':'S','order':['S'],'source_root':str(repo),'source_tree_digest':'offline','assets':assets,'model':'mock','endpoint':server.base,'credential_env':'V015_OFFLINE_KEY','pricing':pricing(),'spend_cap':1,'stop_rules':{'max_model_calls':4,'max_wall_seconds':90},'sampling':{},'isolation_claim':'offline scripted smoke','isolation_mode':'none','pi_cli':{'path':str(cli.cli_path)}}
        m["runtime_root"]=str(runtime)
        m["stop_rules"]={"max_model_calls":16,"max_wall_seconds":120}
        (tmp_path/'manifest.json').write_text(json.dumps(m))
        output=run_session(tmp_path/'manifest.json',m)
        history=[json.loads(line) for line in (output/'history.jsonl').read_text().splitlines()]
        assert len(history)==5
        assert all(row['task_execution']['wall_seconds'] > 0 for row in history)
        assert all(row['task_execution']['admitted_model_requests'] == 2 for row in history)
        assert all(row["episode_complete"] is True for row in history)
        assert all(row['hypothesis']==row['decision']=='Scripted public account: evaluated x0; no semantic adoption claim.' for row in history)
        assert all(set(row['candidate'])=={'expression','parameters'} for row in history)
        sync2=json.loads((output/"harness_pi/sync-4.json").read_text())
        assert sync2["units_since_l4_l5_action"]==2
        sync4=json.loads((output/"harness_pi/sync-8.json").read_text())
        assert sync4["adapt_due"] is True
        decisions=[json.loads(line) for line in (output/"harness_pi/orchestration-decisions.jsonl").read_text().splitlines()]
        assert decisions
        assert (output/"harness_pi/adapt-ack.json").exists()
        adapt_positions=[i for i,request in enumerate(server.requests) if any(tool["function"]["name"]=="finish_evolution" for tool in request.get("tools",[]))]
        assert adapt_positions
        assert any(i>adapt_positions[0] and any(tool["function"]["name"]=="submit_candidate" for tool in request.get("tools",[])) for i,request in enumerate(server.requests))
        import re
        for index,request in enumerate(server.requests):
            text=json.dumps(request["messages"])
            budget=re.search(r"Global request budget: model_calls_left=(\d+); admitted=(\d+)/16",text)
            assert budget, text
            is_adapt=any(tool['function']['name']=='finish_evolution' for tool in request.get('tools',[]))
            if is_adapt:
                assert 'ADAPT request snapshot' in text
                assert (int(budget[1]),int(budget[2]))==(16-index,index)
            else:
                assert 'task invocation snapshot; fixed for all provider turns in this invocation' in text
                assert 'remaining is at sampled_at, subsequent requests consume it' in text
                # Each task takes evaluate -> submit, so its second request
                # retains the first request's explicitly labeled snapshot.
                start=index if index==0 or index-1 in adapt_positions or index%2==0 and index<adapt_positions[0] else index-1
                if index>adapt_positions[0]: start=index if index==adapt_positions[0]+1 else index-1
                assert (int(budget[1]),int(budget[2]))==(16-start,start)
        assert history[0]['action_id']!=history[1]['action_id']
        names={tool["function"]["name"] for tool in server.requests[0]["tools"]}
        assert {"read","write","edit","bash"}.isdisjoint(names)
        assert {"python","reflect_component","submit_candidate","sr_evaluate"} <= names
        links=[json.loads(line) for line in (output/"request-links.jsonl").read_text().splitlines()]
        assert any(link["status"]=="unique" for link in links)
        forwarded=[json.loads(line) for line in (output/"forwarded-requests.jsonl").read_text().splitlines()]
        assert all(row["response_status"]==200 and row["response_state"]=="headers_received" for row in forwarded)

@pytest.mark.skipif(sys.platform!="linux" or not os.environ.get("V015_RUNTIME_ROOT"), reason="requires audited Linux bubblewrap runtime")
def test_real_pi_recovers_transient_failure_without_replaying_python(tmp_path,monkeypatch):
    import importlib.util
    from io import BytesIO
    from pathlib import Path
    from urllib.error import HTTPError
    from experiments.v015.symbolic_regression.task import prepare_assets
    from integrations.v015.runner import run_session
    repo=Path(__file__).resolve().parents[1]
    spec=importlib.util.spec_from_file_location('recovery_mock',repo/'tests/test_frontier_cognitive_pi.py')
    mock=importlib.util.module_from_spec(spec); spec.loader.exec_module(mock)
    runtime=Path(os.environ['V015_RUNTIME_ROOT'])
    original=AmountBudgetProxy._open_upstream
    failed=[]; continued=[]
    def open_upstream(self,method,path,headers,data):
        body=json.loads(data)
        has_result=any(m.get('role')=='tool' for m in body['messages'])
        recovering=any(m.get('role')=='user' and 'transient HTTP error' in str(m.get('content','')) for m in body['messages'])
        if has_result and not recovering:
            failed.append(502)
            raise HTTPError('http://localhost/scripted',502,'Bad Gateway',{},BytesIO(b'{"error":{"message":"scripted temporary outage"}}'))
        if recovering: continued.append(body)
        return original(self,method,path,headers,data)
    monkeypatch.setattr(AmountBudgetProxy,'_open_upstream',open_upstream)
    monkeypatch.setenv('V015_OFFLINE_KEY','offline')
    def responder(body):
        results=[m for m in body['messages'] if m.get('role')=='tool']
        if not results:
            return mock._tool_turn('initialize-counter','python',{'code':'recovery_counter = 1\nprint(recovery_counter)'})
        if len(results)==1:
            return mock._tool_turn('reuse-counter','python',{'code':'recovery_counter += 1\nprint(recovery_counter)'})
        # The host appends the remaining wall budget after the JSON tool result.
        assert json.JSONDecoder().raw_decode(results[-1]['content'])[0]['text'].strip()=='2'
        return mock._tool_turn('submit-recovered','submit_candidate',{'expression':'x0'})
    with mock.MockSSEServer(responder) as server:
        assets=prepare_assets(tmp_path/'assets',seed=3,count=1)
        m={'batch_id':'recovery-smoke','mode':'S','order':['S'],'source_root':str(repo),'source_tree_digest':'offline','assets':assets,'model':'mock','endpoint':server.base,'credential_env':'V015_OFFLINE_KEY','pricing':pricing(),'spend_cap':1,'stop_rules':{'max_model_calls':20,'max_wall_seconds':120},'sampling':{},'isolation_claim':'scripted transport diagnostic','isolation_mode':'none','runtime_root':str(runtime),'pi_cli':{'path':str(runtime/'node_modules/@earendil-works/pi-coding-agent/dist/cli.js')}}
        path=tmp_path/'manifest.json'; path.write_text(json.dumps(m))
        output=run_session(path,m)
        terminal=json.loads((output/'terminal-state.json').read_text())
        recovery=[json.loads(line) for line in (output/'recovery.jsonl').read_text().splitlines()]
        assert terminal['stop_reason']=='all_units_submitted'
        assert len(recovery)==1 and recovery[0]['reason']=='transient_provider_error'
        assert failed and continued
        assert terminal['transport']['admittedModelCalls']==len(failed)+len(server.requests)
        assert len(server.requests)==3, 'previously executed Python must not be replayed'


@pytest.mark.skipif(sys.platform!="linux" or not os.environ.get("V015_RUNTIME_ROOT"), reason="requires audited Linux bubblewrap runtime")
def test_same_instance_rounds_real_pi(tmp_path,monkeypatch):
    import importlib.util
    from pathlib import Path
    from experiments.v015.symbolic_regression.task import prepare_assets
    from integrations.v015.runner import run_session
    repo=Path(__file__).resolve().parents[1]
    spec=importlib.util.spec_from_file_location('portfolio_mock',repo/'tests/test_frontier_cognitive_pi.py')
    mock=importlib.util.module_from_spec(spec); spec.loader.exec_module(mock)
    runtime=Path(os.environ['V015_RUNTIME_ROOT'])
    monkeypatch.setenv('V015_OFFLINE_KEY','offline')
    attempts=[]
    strategy_domains=[]
    def responder(body):
        names={t['function']['name'] for t in body.get('tools',[])}
        if 'finish_evolution' in names:
            for message in body.get('messages',[]):
                if message.get('role')!='user': continue
                content=message.get('content','')
                if isinstance(content,list): content='\n'.join(part.get('text','') for part in content if isinstance(part,dict))
                try: dossier=json.loads(content)
                except ValueError: continue
                if dossier.get('reflect_track')=='strategy_l4_l5':
                    domains=dossier['control_surface']['valid_domains']
                    ids=[row['candidate_id'] for row in dossier['candidate_portfolio']['candidates']]
                    assert domains['parentSelection']==['root','best','diverse','latest','keep_draft',*ids]
                    assert domains['unitTurnBudget']['min']==1 and domains['unitTurnBudget']['max']==48
                    strategy_domains.append(domains)
            calls=[call for message in body.get('messages',[]) for call in message.get('tool_calls',[])]
            if not any(call.get('function',{}).get('name')=='reflect_component' for call in calls):
                return mock._tool_turn('select-parent','reflect_component',{'op':'upsert','kind':'orchestration','name':'parent_router','body':{'controls':{'parentSelection':'latest'}}})
            return mock._tool_turn('finish','finish_evolution',{'decision':'unchanged','note':'scripted wiring diagnostic'})
        delivered=[]
        starting=[]
        for message in body.get('messages',[]):
            content=message.get('content','')
            if isinstance(content,list): content='\n'.join(part.get('text','') for part in content if isinstance(part,dict))
            for line in content.splitlines():
                if line.startswith('Current candidate_portfolio: '):
                    delivered.append(json.loads(line.split(': ',1)[1]))
                if line.startswith('Selected starting candidate: '):
                    starting.append(json.loads(line.split(': ',1)[1]))
        assert delivered, 'candidate state must reach the actual provider request'
        portfolio=delivered[-1]
        assert portfolio==json.loads((tmp_path/'runs/S/workspace/task_files/candidate-portfolio.json').read_text())
        assert starting
        if portfolio['candidates']:
            assert starting[-1]['requested']=='latest'
            assert starting[-1]['candidate']['candidate_id']==portfolio['candidates'][-1]['candidate_id']
        else:
            assert starting[-1]['candidate'] is None
        # Parent is chosen from the actual provider input, not test-side file access.
        args={'expression':'x0'}
        if portfolio['candidates']: args['parent_id']=portfolio['candidates'][0]['candidate_id']
        attempts.append(portfolio)
        return mock._tool_turn('submit-'+str(len(attempts)),'submit_candidate',args)
    with mock.MockSSEServer(responder) as server:
        assets=prepare_assets(tmp_path/'assets',seed=3,count=2)
        m={'batch_id':'portfolio-smoke','isolation_claim':'scripted diagnostic','mode':'S','order':['S'],'source_root':str(repo),'source_tree_digest':'offline','assets':assets,'model':'mock','endpoint':server.base,'credential_env':'V015_OFFLINE_KEY','pricing':pricing(),'spend_cap':1,'stop_rules':{'max_model_calls':16,'max_wall_seconds':120},'sampling':{},'isolation_mode':'none','runtime_root':str(runtime),'pi_cli':{'path':str(runtime/'node_modules/@earendil-works/pi-coding-agent/dist/cli.js')},'diagnostic_protocol':'fast_core_loop_v1','rounds_per_instance':2,'diagnostic_deadline_unix':__import__('time').time()+120,'evolution_schedule':{'mode':'on_events','onEvents':['invalid','no_progress','milestone'],'minNoProgressStreak':2,'milestoneEveryN':1,'strategyEveryN':2,'maxRounds':8}}
        path=tmp_path/'manifest.json'; path.write_text(json.dumps(m))
        output=run_session(path,m)
        rows=[json.loads(s) for s in (output/'history.jsonl').read_text().splitlines()]
        assert len(rows)==4
        assert strategy_domains, 'legal controls must reach a real strategy request'
        assert [len(p['candidates']) for p in attempts]==[0,1,0,1]
        assert rows[0]['instance_id']==rows[1]['instance_id']!=rows[2]['instance_id']==rows[3]['instance_id']
        assert rows[1]['parent_id']==rows[0]['candidate_id']
        assert rows[3]['parent_id']==rows[2]['candidate_id']
        assert rows[2]['parent_id'] is None
        assert all(r['metrics']['valid'] for r in rows)
        assert [r['progress_comparable'] for r in rows]==[False,True,False,True]
        assert [r['no_progress_streak'] for r in rows]==[0,1,0,1]

@pytest.mark.skipif(sys.platform!="linux" or not os.environ.get("V015_RUNTIME_ROOT"), reason="requires audited Linux bubblewrap runtime")
def test_controlled_workflow_and_native_evaluator_equivalent(tmp_path,monkeypatch):
    import importlib.util
    from pathlib import Path
    from experiments.v015.symbolic_regression.task import prepare_assets
    from integrations.frontier_engineering.pi_launcher import resolve_pi_cli
    from integrations.v015.runner import run_session
    repo=Path(__file__).resolve().parents[1]
    spec=importlib.util.spec_from_file_location("v015_mock_equivalence",repo/"tests/test_frontier_cognitive_pi.py")
    mock=importlib.util.module_from_spec(spec); spec.loader.exec_module(mock)
    runtime=Path(os.environ["V015_RUNTIME_ROOT"])
    cli=resolve_pi_cli({"algorithm":{"pi_cli":str(runtime/"node_modules/@earendil-works/pi-coding-agent/dist/cli.js")}},runtime); monkeypatch.setenv("V015_OFFLINE_KEY","offline")
    args={"expression":"x0","split":"train"}
    raw_outputs=[]
    for arm in ("native","workflow"):
        root=tmp_path/arm; root.mkdir(); assets=prepare_assets(root/"assets",seed=3,count=1)
        def respond(body):
            if arm=="native" and not any(m.get("role")=="tool" for m in body["messages"]):
                return mock._tool_turn("probe","sr_evaluate",{"args":args})
            return mock._tool_turn("submit","submit_candidate",{"expression":"x0"})
        with mock.MockSSEServer(respond) as server:
            workflow = "// workflow-ts-v1\nexport async function solveStep(ctx) { const result = await ctx.runTool('sr_evaluate', "+json.dumps(args)+"); await ctx.step({instruction:JSON.stringify(result)}); return {ok:true}; }"
            initial=[] if arm=="native" else [{"op":"define","kind":"orchestration","name":"diagnostic","summary":"Scripted dual-path diagnostic; not autonomous evidence","body":workflow}]
            m={"batch_id":arm,"mode":"S","order":["S"],"source_root":str(repo),"source_tree_digest":"offline","assets":assets,"model":"mock","endpoint":server.base,"credential_env":"V015_OFFLINE_KEY","pricing":pricing(),"spend_cap":1,"initial_components":initial,"method_source":"scripted_diagnostic","stop_rules":{"max_model_calls":5,"max_wall_seconds":90},"sampling":{},"isolation_claim":"offline scripted smoke","isolation_mode":"none","pi_cli":{"path":str(cli.cli_path)}}
            m["runtime_root"]=str(runtime)
            (root/"manifest.json").write_text(json.dumps(m)); output=run_session(root/"manifest.json",m)
            processes=[json.loads(s) for s in (output/"harness_pi/process-evidence.jsonl").read_text().splitlines()]
            if arm=="native":
                events=[json.loads(s) for s in (output/"rpc-events.jsonl").read_text().splitlines()]
                matching=[e for e in events if e.get("type")=="tool_execution_end" and e.get("toolName")=="sr_evaluate"]
                assert matching
                result=matching[0]["result"]
                assert result.get("isError") is not True, result
                raw_outputs.append(json.loads(result["content"][0]["text"]))
            else:
                matching=[e for e in processes if e.get("type")=="workflow_tool_call" and e.get("phase")=="complete"]
                assert matching, processes
                assert matching[0]["ok"] is True
                raw_outputs.append(json.loads(matching[0]["summary"]))
    # Both paths really invoked the same versioned reflected component; semantic
    # autonomy and downstream benefit are deliberately outside this scripted gate.
    assert len(raw_outputs)==2
    for key in ("valid","nmse","mse","complexity","points","split"):
        assert raw_outputs[0][key]==raw_outputs[1][key]
