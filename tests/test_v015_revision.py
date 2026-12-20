import json
from pathlib import Path
import pytest
from tools.v015_revision import validate_package, run_revision, audit_revision

def test_revision_refuses_unqualified_package():
    with pytest.raises(ValueError):
        validate_package({})

def test_revision_refuses_unauthorized_run(tmp_path):
    path = tmp_path / 'batch.json'
    path.write_text(json.dumps({'schema':'v015-revision-batch-v1','real_run_authorized':False}))
    with pytest.raises(ValueError, match='authorized'):
        run_revision(path)

def test_revision_audit_preserves_unknown_and_not_run(tmp_path):
    package = {'versions':{'R1':{'components':[]},'R2':{'components':[]}}}
    (tmp_path/'revision-package.json').write_text(json.dumps(package))
    batch = {'boundary':{'mode':'reconstruction'},'schedule':[{'arm':a,'run_id':'opaque-'+a,'manifest':str(tmp_path/a/'manifest.json')} for a in ['R1','R2']]}
    path=tmp_path/'batch.json'; path.write_text(json.dumps(batch))
    report=audit_revision(path,tmp_path/'audit.json')
    assert [r['status'] for r in report['arms']]==['not_run','not_run']
    assert all(r['semantic_verdict']=='unknown' for r in report['arms'])
    assert report['source_X2']=='not inferred'

def qualified_package(tmp_path, monkeypatch):
    import hashlib
    import tools.v015_experiment as experiment
    from tools.v015_revision import sha
    source=dict(mode='U',real_run_authorized=True,model='real-fixture',batch_id='source',order=['observed'],seed=1)
    manifest=tmp_path/'source/manifest.json'; manifest.parent.mkdir(); manifest.write_text(json.dumps(source))
    monkeypatch.setattr(experiment,'verify_manifest',lambda path:source)
    run=manifest.parent/'runs/observed'; run.mkdir(parents=True)
    (run/'run_meta.json').write_text(json.dumps(dict(batch_id='source',model='real-fixture')))
    (run/'forwarded-requests.jsonl').write_text('{}')
    versions={}
    for arm,n in [('R1',1),('R2',2)]:
        body='def check(args): return '+str(n)
        active=dict(kind='tool',name='check',version=n,body=body,body_sha256=hashlib.sha256(body.encode()).hexdigest(),component_hash='component-'+str(n))
        versions[arm]=dict(primary='check',active_versions=[active],components=[dict(op='define',kind='tool',name='check',body=body)])
    active=versions['R2']['active_versions'][0]
    versions['R2']['publication_identity']=dict(kind='tool',name='check',version=2,hash=active['component_hash'])
    records=[dict(type='workflow_tool_call',entrypoint='solveStep',phase='complete',ok=True,tool='check',tool_version=1,tool_hash='component-1'),dict(type='receipt',score=0),dict(type='delivery',input_sequence=2),dict(type='tool',tool='reflect_component',ok=True,args=versions['R2']['components'][0]),dict(type='component_change',op='define',kind='tool',name='check',version=2)]
    records.append(dict(type='tool',tool='read_component',ok=True,result={'content':[{'type':'text','text':json.dumps(dict(kind='tool',name='check',version=2,hash='component-2',body=active['body']))}]}))
    path=run/'process-evidence.jsonl'; path.write_text(chr(10).join(json.dumps(r) for r in records))
    refs={}
    roles=['v1_execution','counterevidence','counterevidence_delivery','v2_publication','v2_activation','v2_readback']
    for i,role in enumerate(roles):
        refs[role]=dict(path=str(path),sha256=sha(path),locator='line '+str(i+1),line=i+1,record_sha256=hashlib.sha256(json.dumps(records[i],sort_keys=True,ensure_ascii=False).encode()).hexdigest())
    review=tmp_path/'review.json'; review.write_text('{}')
    refs['review']=dict(path=str(review),sha256=sha(review),locator='whole')
    claims=['qualified','autonomous_v2','substantive_method_revision','v1_executed','counterevidence_delivered_before_revision','complete_dependencies','same_permissions','common_input_unseen','source_refs_checked']
    return dict(schema='v015-revision-package-v1',source_manifest=str(manifest),source_manifest_sha256=sha(manifest),source_run_id='observed',author='task',independent_review=dict(reviewer='other',**{k:True for k in claims}),boundary=dict(mode='reconstruction',visible_state='fresh_session_empty_workspace',common_materials=[],unrestored_process_state=['KV cache','process state']),versions=versions,evidence=refs)

def test_revision_exact_identity_and_unsupported_state(tmp_path,monkeypatch):
    import copy
    from tools.v015_revision import validate_package
    package=qualified_package(tmp_path,monkeypatch)
    validate_package(package)
    for change in [lambda p:p['versions']['R1']['active_versions'][0].update(version=11),lambda p:p['boundary'].update(common_materials=['unrestored file']),lambda p:p['versions']['R2']['components'][0].update(body='replacement'),lambda p:p['independent_review'].update(reviewer='task')]:
        bad=copy.deepcopy(package); change(bad)
        with pytest.raises(ValueError): validate_package(bad)

def test_revision_prepare_waiver_common_assets_and_tamper(tmp_path,monkeypatch):
    import tools.v015_experiment as experiment
    from tools.v015_revision import prepare_revision,validate_child
    package=qualified_package(tmp_path,monkeypatch)
    p=tmp_path/'package.json'; p.write_text(json.dumps(package))
    spec=tmp_path/'spec.json'; spec.write_text(json.dumps(dict(mode='R',seed=2,amount_limit_waived=True,revision_package=str(p))))
    def prepare(path,out):
        child=json.loads(path.read_text());out.mkdir();child['assets_files']={'public/file':'same','private/file':'same','manifest.json':str(out)};(out/'manifest.json').write_text(json.dumps(child));return child
    monkeypatch.setattr(experiment,'prepare',prepare)
    batch=prepare_revision(spec,tmp_path/'revision')
    for entry in batch['schedule']:
        child=json.loads(Path(entry['manifest']).read_text());validate_child(child)
        assert child['amount_limit_waived'] is True
        assert child['max_model_calls']==12 and child['max_wall_seconds']==300
        assert child['order'][0].startswith('run-')
    child['initial_components'][0]['body']='changed'
    with pytest.raises(ValueError,match='activation'):validate_child(child)


def test_workflow_identity_does_not_use_tool_hash(tmp_path,monkeypatch):
    import hashlib
    import copy
    from tools.v015_revision import sha,validate_package
    package=qualified_package(tmp_path,monkeypatch)
    active=package['versions']['R1']['active_versions'][0]
    active['kind']='orchestration'
    package['versions']['R1']['components'][0]['kind']='orchestration'
    ref=package['evidence']['v1_execution']; path=Path(ref['path'])
    records=[json.loads(line) for line in path.read_text().splitlines()]
    records[0]=dict(type='workflow_tool_call',entrypoint='solveStep',phase='complete',ok=True,component='check',version=1,hash='component-1',tool='other',tool_version=99,tool_hash='different')
    def update():
        path.write_text(chr(10).join(json.dumps(r) for r in records))
        for role,r in package['evidence'].items():
            if role=='review':continue
            r['sha256']=sha(path)
            r['record_sha256']=hashlib.sha256(json.dumps(records[r['line']-1],sort_keys=True,ensure_ascii=False).encode()).hexdigest()
    update();validate_package(package)
    records[0]['hash']='wrong';update()
    with pytest.raises(ValueError,match='execution identity'):validate_package(package)
    records[0]=dict(type='workflow_solve_step',component='check',version=1,hash='component-1',tools_run=1,tools=[{'ok':True}])
    update();validate_package(package)

def test_revision_mismatched_common_assets_refused(tmp_path,monkeypatch):
    import tools.v015_experiment as experiment
    from tools.v015_revision import prepare_revision
    package=qualified_package(tmp_path,monkeypatch)
    path=tmp_path/'package.json';path.write_text(json.dumps(package))
    spec=tmp_path/'spec.json';spec.write_text(json.dumps(dict(mode='R',seed=2,spend_cap=200,revision_package=str(path))))
    def prepare(path,out):
        child=json.loads(path.read_text());out.mkdir();child['assets_files']={'public/file':child['mode']};(out/'manifest.json').write_text(json.dumps(child));return child
    monkeypatch.setattr(experiment,'prepare',prepare)
    with pytest.raises(ValueError,match='identical frozen'):prepare_revision(spec,tmp_path/'out')

def test_adapt_evolution_publication_and_readback_format(tmp_path,monkeypatch):
    import hashlib
    from tools.v015_revision import sha,validate_package
    package=qualified_package(tmp_path,monkeypatch)
    refs=package['evidence']
    source=Path(refs['v2_publication']['path'])
    rows=[json.loads(line) for line in source.read_text().splitlines()]
    publication=rows[refs['v2_publication']['line']-1]
    publication['name']=publication.pop('tool')
    publication['arguments']=publication.pop('args')
    readback=rows[refs['v2_readback']['line']-1]
    readback['name']=readback.pop('tool')
    readback['arguments']={'kind':'tool','name':'check','version':2}
    path=source.parent/'evolution.jsonl'
    events=[publication,readback]
    path.write_text(chr(10).join(json.dumps(r) for r in events))
    for role,line in [('v2_publication',1),('v2_readback',2)]:
        refs[role]=dict(path=str(path),sha256=sha(path),line=line,locator='line '+str(line),record_sha256=hashlib.sha256(json.dumps(events[line-1],sort_keys=True,ensure_ascii=False).encode()).hexdigest())
    validate_package(package)
    events[0]['ok']=False
    path.write_text(chr(10).join(json.dumps(r) for r in events))
    for role,line in [('v2_publication',1),('v2_readback',2)]:
        refs[role].update(sha256=sha(path),record_sha256=hashlib.sha256(json.dumps(events[line-1],sort_keys=True,ensure_ascii=False).encode()).hexdigest())
    with pytest.raises(ValueError,match='successful reflection'):validate_package(package)

def test_prepare_only_workflow_is_not_execution(tmp_path,monkeypatch):
    import hashlib
    from tools.v015_revision import sha,validate_package
    package=qualified_package(tmp_path,monkeypatch)
    package['versions']['R1']['active_versions'][0]['kind']='orchestration'
    package['versions']['R1']['components'][0]['kind']='orchestration'
    ref=package['evidence']['v1_execution'];path=Path(ref['path'])
    rows=[json.loads(line) for line in path.read_text().splitlines()]
    rows[0]=dict(type='workflow_solve_step',component='check',version=1,hash='component-1',tools_run=0,tools=[])
    path.write_text(chr(10).join(json.dumps(r) for r in rows))
    for role,r in package['evidence'].items():
        if role=='review':continue
        r.update(sha256=sha(path),record_sha256=hashlib.sha256(json.dumps(rows[r['line']-1],sort_keys=True,ensure_ascii=False).encode()).hexdigest())
    with pytest.raises(ValueError,match='execution identity'):validate_package(package)
