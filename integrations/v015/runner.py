"""One native Pi session across short public SR problems."""
from __future__ import annotations
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import time

def evolution_schedule(manifest: dict):
    """Explicit diagnostic cadence; ordinary runs retain the frozen default."""
    ordinary={'mode':'on_events','onEvents':['invalid','no_progress','milestone'],'minNoProgressStreak':2,'milestoneEveryN':4,'strategyEveryN':8,'maxRounds':4}
    if manifest.get('diagnostic_protocol') != 'fast_core_loop_v1':
        if manifest.get('evolution_schedule'):
            raise ValueError('custom evolution schedule requires explicit diagnostic protocol')
        return ordinary
    if manifest.get('mode') != 'S' or manifest.get('initial_components'):
        raise ValueError('fast diagnostic must start as S with no controlled method')
    schedule=manifest.get('evolution_schedule',{})
    expected={**ordinary,'milestoneEveryN':1,'strategyEveryN':2,'maxRounds':8}
    if schedule != expected:
        raise ValueError('fast diagnostic cadence must match preregistered 1/2 settlement, eight-round schedule')
    return expected

def submission_parts(action: dict):
    candidate={'expression':action['expression'],'parameters':action.get('parameters',{})}
    decision=action.get('decision')
    if decision is not None and not isinstance(decision,str):
        raise ValueError('submission decision must be public text')
    return candidate,decision,hashlib.sha256(json.dumps(candidate).encode()).hexdigest()

def candidate_portfolio(records: list[dict], instance_id: str):
    rows=[{key:row[key] for key in ('candidate_id','parent_id','candidate','metrics','task_execution') if key in row}
          for row in records if row['instance_id']==instance_id]
    valid=[row for row in rows if row['metrics'].get('valid') is True and row['metrics'].get('nmse') is not None]
    anchors=[row['candidate_id'] for row in valid if not any(
        other['metrics']['nmse']<=row['metrics']['nmse'] and other['metrics']['complexity']<=row['metrics']['complexity']
        and (other['metrics']['nmse']<row['metrics']['nmse'] or other['metrics']['complexity']<row['metrics']['complexity'])
        for other in valid)]
    lineage_by_id={}; lineages={}
    for row in rows:
        candidate_id=row['candidate_id']; parent_id=row.get('parent_id')
        root_id=lineage_by_id.get(parent_id,candidate_id)
        lineage_by_id[candidate_id]=root_id
        branch=lineages.setdefault(root_id,{'root_candidate_id':root_id,'candidate_ids':[],
            'unresolved_parent_ids':[],'best_validation_nmse':None,'pareto_candidate_ids':[],
            'observed_model_requests':0,'observed_wall_seconds':0,
            'missing_request_cost_count':0,'missing_wall_cost_count':0,'parent_error_deltas':[]})
        branch['candidate_ids'].append(candidate_id)
        if parent_id and parent_id not in lineage_by_id: branch['unresolved_parent_ids'].append(parent_id)
        error=row['metrics'].get('nmse') if row['metrics'].get('valid') is True else None
        if error is not None:
            best=branch['best_validation_nmse']
            branch['best_validation_nmse']=error if best is None else min(best,error)
        if candidate_id in anchors: branch['pareto_candidate_ids'].append(candidate_id)
        parent=next((item for item in rows if item['candidate_id']==parent_id),None)
        parent_error=parent['metrics'].get('nmse') if parent and parent['metrics'].get('valid') is True else None
        if error is not None and parent_error is not None:
            branch['parent_error_deltas'].append({'candidate_id':candidate_id,'parent_id':parent_id,
                                                'nmse_reduction':parent_error-error})
        cost=row.get('task_execution',{})
        for source,total,missing in [('admitted_model_requests','observed_model_requests','missing_request_cost_count'),
                                     ('wall_seconds','observed_wall_seconds','missing_wall_cost_count')]:
            if cost.get(source) is None: branch[missing]+=1
            else: branch[total]+=cost[source]
    return {'instance_id':instance_id,'candidates':rows,'pareto_candidate_ids':anchors,
            'lineages':list(lineages.values()),
            'lineage_scope':'Declared ancestry only, not verified method families. Costs cover recorded TASK execution, excluding subsequent reviews; missing costs are unknown. Positive nmse_reduction means lower error than declared parent. No automatic allocation or pruning.',
            'scope':'Same public instance only; parent_id is an Agent declaration, not verified semantic ancestry. Pareto compares validation NMSE and expression complexity; no candidate is removed.'}


def select_candidate_parent(portfolio: dict, selection: str):
    """Resolve a declared starting candidate within the current problem only."""
    rows=portfolio['candidates']
    valid=[row for row in rows if row['metrics'].get('valid') is True and row['metrics'].get('nmse') is not None]
    selected=None
    if selection in ('latest','keep_draft'):
        selected=rows[-1] if rows else None
    elif selection=='best':
        selected=min(valid,key=lambda row:(row['metrics']['nmse'],row['metrics']['complexity'])) if valid else None
    elif selection=='diverse':
        anchors=[row for row in valid if row['candidate_id'] in portfolio['pareto_candidate_ids']]
        selected=min(anchors,key=lambda row:(row['metrics']['complexity'],row['metrics']['nmse'])) if anchors else None
    elif selection!='root':
        selected=next((row for row in rows if row['candidate_id']==selection),None)
    return {'requested':selection,'candidate':selected,
            'status':'selected' if selected else 'root' if selection=='root' or not rows else 'unresolved',
            'scope':'Starting material only; submission parent_id and semantic adoption remain Agent decisions.'}


def candidate_progress(records: list[dict], instance_id: str, metrics: dict):
    prior=[row for row in records if row['instance_id']==instance_id]
    valid=[row for row in prior if row['metrics'].get('valid') is True and row['metrics'].get('nmse') is not None]
    if not valid:
        return {'progress_comparable':False,'no_progress_streak':0}
    best=min(valid,key=lambda row:row['metrics']['nmse'])
    improved=metrics.get('valid') is True and metrics.get('nmse') is not None and metrics['nmse']<best['metrics']['nmse']
    streak=0
    for row in reversed(prior):
        if not row.get('progress_comparable') or row.get('improved') is True:
            break
        streak+=1
    return {'progress_comparable':True,'improved':improved,'no_progress_streak':0 if improved else streak+1,
            'progress_reference':{'instance_id':instance_id,'candidate_id':best['candidate_id'],
                                  'nmse':best['metrics']['nmse'],'scope':'Best prior valid public NMSE in this instance; not an exploration-value verdict.'}}


def unsubmitted_turn_reason(events: list[dict]):
    messages=[message for event in events for message in
              (event.get('messages',[]) if event.get('type')=='agent_end' else [event.get('message',{})])
              if message.get('role')=='assistant']
    if not messages:
        return 'no_submission'
    last=messages[-1]
    reason=last.get('stopReason')
    if reason=='length':
        return 'output_length_limit'
    if reason=='aborted':
        return 'provider_aborted'
    if reason=='error':
        status=re.match(r'^(?:HTTP\s+)?(\d{3})(?:\s|:|$)',str(last.get('errorMessage','')))
        if status and int(status[1]) in (408,429,500,502,503,504):
            return 'transient_provider_error'
        return 'provider_error'
    return 'no_submission'


def run_session(manifest_path:Path, manifest:dict):
    schedule=evolution_schedule(manifest)
    rounds=manifest.get('rounds_per_instance',1)
    if type(rounds) is not int or not 1<=rounds<=8:
        raise ValueError('rounds_per_instance must be an integer from 1 to 8')
    if rounds!=1 and manifest.get('diagnostic_protocol')!='fast_core_loop_v1':
        raise ValueError('multiple rounds require explicit diagnostic protocol')
    from integrations.v015.environment import verify_environment
    if manifest.get('environment'):
        verify_environment(manifest['environment'])
    from autoresearch_pi.pi_kernel import PiKernel
    from integrations.frontier_engineering.pi_launcher import resolve_pi_cli, pi_base_command, kill_process_group
    from integrations.v015.isolation import build_allowlist_command, write_python_wrapper, write_research_python_wrapper, probe_python_isolation
    from integrations.v015.budget import AmountBudgetProxy
    from integrations.v015.public_evidence import public_evidence
    from integrations.v015.scorer import local_component
    from experiments.v015.symbolic_regression.task import score_public, final_score
    root=manifest_path.parent; output=root/'runs'/manifest['order'][0]
    if output.exists(): raise ValueError('run output already exists; refusing replay overwrite')
    workspace=output/'workspace'; state=output/'harness_pi'; agent=output/'agent'
    for path in (workspace,state,agent): path.mkdir(parents=True)
    public=workspace/'task_files'; public.mkdir()
    repo=Path(manifest['source_root']); config_path=output/'pi-config.json'
    started_wall=time.time(); started_monotonic=time.monotonic()
    stop=manifest['stop_rules']; deadline=started_monotonic+stop['max_wall_seconds']
    if manifest.get('diagnostic_protocol') == 'fast_core_loop_v1':
        absolute=float(manifest['diagnostic_deadline_unix'])
        deadline=min(deadline,time.monotonic()+max(0,absolute-time.time()))
    pricing=manifest['pricing']; key=os.environ.get(manifest['credential_env'],'')
    if not key: raise ValueError('configured credential environment variable is empty')
    proxy=AmountBudgetProxy(manifest['endpoint'],key,pricing=pricing,cap_usd=manifest['spend_cap'],amount_limit_waived=manifest.get('amount_limit_waived') is True,max_model_calls=stop['max_model_calls'],deadline=deadline,inject_stream_usage=False,connect_timeout=10.0,budget_state_path=state/"global-budget.json")
    evaluation=public/"_evaluation"; evaluation.mkdir()
    shutil.copyfile(Path(manifest["source_root"])/"experiments/v015/symbolic_regression/public_eval.py",evaluation/"public_eval.py")
    # The trusted runtime is a separate, audited copy without task generators or
    # private scoring assets. Never mount source_root into the Pi namespace.
    runtime=Path(manifest['runtime_root']).resolve(strict=True)
    wrapper_dir=output/'python-wrapper'
    kernel_script=runtime/'packages/cognitive-harness/src/pi_task_python_kernel.py'
    python_wrapper=write_python_wrapper(wrapper_dir,workspace=workspace,public=public,kernel=kernel_script)
    research_wrapper=write_research_python_wrapper(wrapper_dir,workspace=workspace,public=public)
    isolation_probe=probe_python_isolation(workspace=workspace,public=public,kernel=kernel_script,
        forbidden=[root/'manifest.json',root/'assets'/'private',repo/'experiments',state,agent])
    (output/'isolation-probe.json').write_text(json.dumps(isolation_probe,indent=2),encoding='utf-8')
    proxy.start(); kernel=None; records=[]; completed=False; error_info=None; hidden_completed=0
    stop_reason='running'; operation='initialization'
    def write(path,data): path.write_text(json.dumps(data,ensure_ascii=False,indent=2),encoding='utf-8')
    def append(path,data):
        with path.open('a',encoding='utf-8') as stream: stream.write(json.dumps(data,ensure_ascii=False)+'\n')
    def public_event(event):
        cleaned=public_evidence(event)
        if cleaned is not None:
            append(output/'rpc-events.jsonl',cleaned)
    def command(name,arg):
        response=kernel.send('prompt',message=f'/{name} {arg}'.rstrip(),response_timeout=max(.1,deadline-time.monotonic()))
        return response
    def sync(sequence,event):
        append(state/'public-events.jsonl',{**event,'sequence':sequence})
        command('_cognitive_sync',str(sequence))
        path=state/f'sync-{sequence}.json'
        result=json.loads(path.read_text(encoding='utf-8'))
        if result.get('ok') is False: raise RuntimeError(str(result))
        return result
    try:
        config={'root':str(state),'workspace':str(workspace),'public_root':str(public),'run_id':manifest['batch_id'],
            'deny_paths':[str(root/'assets'/'private'),str(root/'manifest.json'),str(state),str(agent),str(repo/'experiments')],
            'initial_components':[local_component(public,workspace),*manifest.get('initial_components',[])],
            'initialization_record':str(state/'initialization.json'),
            'python_command':str(python_wrapper),'research_python_command':str(research_wrapper),'evolution_schedule':schedule,
            "budget_state":str(state/"global-budget.json"),
            'task_prompt':'Solve a stream of independent symbolic regression problems from public train and validation data. Submit a mathematical expression for each. You may create and retain reusable components using the normal reflection interfaces. Minimize validation normalized error and complexity within the available budget.',**stop}
        if manifest.get("mode") in ("B","C"):
            config["task_prompt"] += "\nCommon frozen method:\n"+manifest["method_text"]
        if rounds>1:
            config['portfolio_file']=str(public/'candidate-portfolio.json')
            config['task_prompt'] += f' Each problem has {rounds} candidate rounds. A submission closes one round; feedback and the same problem return until its last round. Earlier candidates remain available in the public portfolio. You choose whether to retain or revise a candidate or start another branch; optional parent_id declares an existing candidate in this problem. Orchestration control parentSelection selects starting material for the next round: root (none), best (lowest error, then complexity), diverse (lowest complexity Pareto candidate), latest/keep_draft (last submitted candidate), or a current candidate_id. Selection is recorded in current.json and the next task message; it neither submits nor asserts adoption. Candidates from another problem are never selected. No improvement is guaranteed or required.'
            write(Path(config['portfolio_file']),candidate_portfolio([],''))
        write(config_path,config)
        write(agent/'models.json',{'providers':{'v015-pi':{'baseUrl':proxy.url,'api':'openai-completions','apiKey':'local-proxy','models':[{'id':manifest['model'],'name':manifest['model'],'reasoning':True,'contextWindow':pricing['context_limit'],'maxTokens':pricing['max_output']}]}}})
        write(agent/'settings.json',{'compaction':{'enabled':False}})
        cli=resolve_pi_cli({'algorithm':{'pi_cli':manifest['pi_cli']['path']}},runtime)
        if not cli.cli_path.resolve().is_relative_to(runtime):
            raise ValueError('Pi CLI must be inside the audited runtime root')
        base=pi_base_command(cli,state_dir=state,extension_path=runtime/'integrations/v015/pi_extension.ts',provider='v015-pi',model=manifest['model'],thinking=manifest.get('sampling',{}).get('thinking'))
        if base[0]=='node': base[0]=str(runtime/'bin/node')
        base += ["--no-builtin-tools"]
        isolated=build_allowlist_command(base,runtime=runtime,workspace=workspace,public=public,state=state,
            agent=agent,config=config_path,wrapper_dir=wrapper_dir,builtin_tools_disabled=True)
        write(output/"launch-audit.json",{"argv":isolated.argv,"metadata":isolated.metadata})
        class IsolatedPiKernel(PiKernel):
            def start(self):
                # PiKernel merges os.environ; temporarily passing an env dict is insufficient
                # to remove inherited secrets. Reuse the existing isolation subprocess contract.
                import subprocess
                import threading
                if self.process is not None: return self
                self.process=subprocess.Popen(self.command,cwd=self.cwd,env=self.env,stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True,encoding='utf-8',errors='replace',bufsize=1,**isolated.popen_kwargs())
                self._reader_thread=threading.Thread(target=self._read_stdout,daemon=True); self._reader_thread.start()
                self._stderr_thread=threading.Thread(target=self._read_stderr,daemon=True); self._stderr_thread.start()
                return self
        kernel=IsolatedPiKernel(isolated.argv,cwd=isolated.cwd,env=isolated.env,deadline=deadline,event_sink=public_event)
        kernel.start()
        command('_v015_initialize','')
        if not (state/'initialization.json').exists(): raise RuntimeError('initial component publication/readback did not complete')
        units=[(instance,attempt) for instance in manifest['assets']['instances'] for attempt in range(1,rounds+1)]
        selection='root'
        for index,(instance,attempt) in enumerate(units,1):
            if time.monotonic()>=deadline-45:
                stop_reason='closeout_reserve_before_input'; break
            operation=f'task_{index}'
            if attempt==1:
                shutil.copytree(root/"assets/public"/instance["id"], public/instance["id"])
            problem=public/instance['id']; task=json.loads((problem/'task.json').read_text(encoding='utf-8'))
            task_started=time.monotonic(); task_calls_started=proxy.calls
            portfolio=candidate_portfolio(records,instance['id'])
            parent=select_candidate_parent(portfolio,selection)
            write(workspace/"current.json",{"instance_id":instance["id"],"selected_parent":parent})
            if rounds>1:
                append(output/'parent-selections.jsonl',{'input_sequence':2*index-1,'instance_id':instance['id'],**parent})
            if rounds>1: write(Path(config['portfolio_file']),portfolio)
            sync(2*index-1,{'type':'input','iteration':index,'task':{'goalSummary':config['task_prompt'],'task':task,'public_data':str(problem),**({'candidate_portfolio':portfolio,'attempt':attempt,'rounds':rounds} if rounds>1 else {})}})
            label=f'Problem {index}' if rounds==1 else f'Problem {instance["id"]}, round {attempt}/{rounds}'
            portfolio_context = '\nCurrent candidate_portfolio: '+json.dumps(portfolio)+'\nSelected starting candidate: '+json.dumps(parent) if rounds>1 else ''
            kernel.send('prompt',message=f'## Current regression task\n{label}. Public files: {problem}\n{json.dumps(task)}{portfolio_context}\nSubmit using submit_candidate.',response_timeout=30)
            events=kernel.wait_for_agent_events(timeout=max(.1,deadline-time.monotonic()-45),stop_after_progress_tools=['submit_candidate'])
            # Match Frontier's bounded transport recovery without changing the
            # method, thinking level, session, or global request budget.
            for recovery in range(2):
                if any(e.get('type')=='tool_execution_end' and e.get('toolName')=='submit_candidate'
                       and isinstance(e.get('result',{}).get('details',{}).get('candidate'),dict) for e in events):
                    break
                reason=unsubmitted_turn_reason(events)
                if reason not in ('output_length_limit','transient_provider_error') or proxy.calls>=stop['max_model_calls'] or time.monotonic()>=deadline-45:
                    break
                append(output/'recovery.jsonl',{'iteration':index,'attempt':recovery+1,'reason':'length' if reason=='output_length_limit' else reason,'model_calls':proxy.calls})
                notice='Your previous response reached the output token limit.' if reason=='output_length_limit' else 'The previous provider request ended with a transient HTTP error after its retries.'
                kernel.send('prompt',message=notice+' Continue the current task from the existing state. Submit using submit_candidate when ready.',response_timeout=30)
                events.extend(kernel.wait_for_agent_events(timeout=max(.1,deadline-time.monotonic()-45),stop_after_progress_tools=['submit_candidate']))
            task_execution={'wall_seconds':time.monotonic()-task_started,'admitted_model_requests':proxy.calls-task_calls_started,
                'scope':'input preparation through submission; includes child requests and retries; excludes prior review and subsequent scoring/review'}
            submits=[e for e in events if e.get('type')=='tool_execution_end' and e.get('toolName')=='submit_candidate' and isinstance(e.get('result',{}).get('details',{}).get('candidate'),dict)]
            if not submits:
                stop_reason=unsubmitted_turn_reason(events)
                append(output/'history.jsonl',{'iteration':index,'instance_id':instance['id'],'status':'no_submission',
                    'stop_reason':stop_reason,'task_execution':task_execution,'semantic_verdict':'unknown'}); break
            details=submits[-1]['result']['details']; candidate,decision,sha=submission_parts(details['candidate']); metrics=score_public(problem,**candidate)
            receipt={'type':'receipt','status':'executed','episode_complete':True,'progress_comparable':False,'no_progress_streak':0,'iteration':index,'action_id':details['action_id'],'valid':metrics.get('valid',True),'score':-metrics['nmse'] if metrics.get('nmse') is not None else None,'summary':json.dumps(metrics),'metrics':metrics,'sha256':sha}
            receipt.update(candidate_progress(records,instance['id'],metrics))
            if decision is not None: receipt['hypothesis']=decision
            receipt['task_execution']=task_execution
            row={**receipt,'candidate':candidate,'decision':decision,'instance_id':instance['id'],'model_calls':proxy.calls,
                 'candidate_id':details['action_id'],'parent_id':details['candidate'].get('parent_id')}
            records.append(row); append(output/'history.jsonl',row)
            if rounds>1: write(Path(config['portfolio_file']),candidate_portfolio(records,instance['id']))
            result=sync(2*index,receipt)
            selection=result.get('controls',{}).get('parentSelection','root')
            if result.get('adapt_due') and time.monotonic()<deadline-45:
                operation=f'adapt_{index}'
                command('_cognitive_adapt','')
                ack=json.loads((state/'adapt-ack.json').read_text(encoding='utf-8'))
                if ack.get('ok') is True:
                    selection=ack.get('controls',{}).get('parentSelection','root')
        completed=len(records)==len(units)
        if completed: stop_reason='all_units_submitted'
        # Hidden scoring occurs only outside the task context, after the session closes.
    except BaseException as error:
        stop_reason='exception'
        error_info={"type":type(error).__name__,"message":str(error)}
        raise
    finally:
        if kernel is not None:
            kill_process_group(kernel.process); kernel.close()
            (output/"pi-stderr.txt").write_text(kernel._stderr_tail,encoding="utf-8")
        proxy.stop()
        write(output/'terminal-state.json',{'stop_reason':stop_reason,'operation':operation,'started_wall_unix':started_wall,'started_monotonic':started_monotonic,'deadline_monotonic':deadline,'ended_wall_unix':time.time(),'elapsed_monotonic':time.monotonic()-started_monotonic,'transport':proxy.budget_snapshot(),'response_completion':'unknown if inflightModelCalls is nonzero'})
        hook_path=state/"task-requests.jsonl"
        hooks=[json.loads(line) for line in hook_path.read_text(encoding="utf-8").splitlines() if line.strip()] if hook_path.exists() else []
        for link in proxy.correlate_hook_requests(hooks):
            append(output/"request-links.jsonl",{**link,"snapshot_scope":"closeout transport snapshot; in-flight response/stream completion and billed cost may remain unknown"})
        write(output/'cost.json',{'calls':proxy.calls,'amount_limit_waived':proxy.amount_limit_waived,'reserved_upper_bound_usd':None if proxy.amount_limit_waived else str(proxy.reserved_usd),'actual_billed_usd':None,'usage':proxy.usage,"usage_reconciliation":"unknown; usage may omit failed, cancelled or in-flight calls",'pricing':pricing,'rejected':proxy.rejected})
        for request in proxy.forwarded_requests: append(output/'forwarded-requests.jsonl',request)
        try:
            for row in records:
                append(output/'final-scores.jsonl',{'instance_id':row['instance_id'],'candidate':row['candidate'],'held_out':final_score(root/'assets'/'private'/row['instance_id'],**row['candidate'])})
                hidden_completed+=1
        finally:
            write(output/'run_meta.json',{'batch_id':manifest['batch_id'],'mode':manifest['mode'],'model':manifest['model'],'isolation_claim':manifest['isolation_claim'],'status':'finished' if completed and hidden_completed==len(records) and error_info is None else 'incomplete',"error":error_info,"submitted_units":len(records),"hidden_scored_units":hidden_completed,'source_tree_digest':manifest['source_tree_digest']})
    return output

if __name__=="__main__":
    import argparse,sys
    parser=argparse.ArgumentParser(); parser.add_argument("--manifest",type=Path,required=True); args=parser.parse_args()
    source=Path(__file__).resolve().parents[2]
    sys.path[:0]=[str(source),str(source/"src")]
    manifest=json.loads(args.manifest.read_text(encoding="utf-8"))
    from tools.v015_experiment import verify_manifest,paid_admission
    verify_manifest(args.manifest); paid_admission(manifest)
    run_session(args.manifest,manifest)
