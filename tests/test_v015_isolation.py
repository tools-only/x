import json, os, shutil, subprocess, sys, tempfile
from pathlib import Path
import pytest
from integrations.v015.isolation import python_command, write_python_wrapper, write_research_python_wrapper, probe_python_isolation, build_allowlist_command

@pytest.mark.skipif(sys.platform!='linux' or not shutil.which('bwrap'),reason='real Linux bubblewrap required')
def test_python_allowlist_real_boundary(tmp_path):
    workspace=tmp_path/'workspace'; workspace.mkdir(); public=workspace/'public'; public.mkdir(); (public/'train.csv').write_text('x,y\n1,2')
    kernel=tmp_path/'kernel.py'; kernel.write_text('print(42)')
    forbidden=[]
    for name in ('truth','manifest','credentials','source-generator','request-log'):
        p=tmp_path/name; p.write_text('private'); forbidden.append(p)
    (workspace/'escape-link').symlink_to(forbidden[0])
    forbidden.append(workspace/'escape-link')
    result=probe_python_isolation(workspace=workspace,public=public,kernel=kernel,forbidden=forbidden)
    assert all(result['denied'].values()) and result['public_readonly']
    assert (workspace/'workspace-write-probe').read_text()=='ok'
    wrapper=write_python_wrapper(tmp_path/'wrapper',workspace=workspace,public=public,kernel=kernel)
    import socket
    server=socket.socket(); server.bind(('127.0.0.1',0)); server.listen()
    port=server.getsockname()[1]
    script=f'import os,numpy,scipy,socket; assert not os.path.exists("/mnt/d"); assert "TEST_SECRET" not in os.environ; s=socket.socket(); assert s.connect_ex(("127.0.0.1",{port})) != 0; print("ok")'
    out=subprocess.run([str(wrapper),'-c',script],env={**os.environ,'TEST_SECRET':'secret'},capture_output=True,text=True,timeout=20)
    server.close()
    assert out.returncode==0,out.stderr
    assert out.stdout.strip()=='ok'
    out=subprocess.run([str(wrapper),'-I',str(kernel)],capture_output=True,text=True,timeout=20)
    assert out.returncode==0,out.stderr
    assert out.stdout.strip()=='42'

def test_formal_builder_refuses_native_tools_before_launch():
    with pytest.raises(RuntimeError,match='builtin'):
        build_allowlist_command([],runtime=Path('.'),workspace=Path('.'),public=Path('.'),state=Path('.'),agent=Path('.'),config=Path('.'),wrapper_dir=Path('.'),builtin_tools_disabled=False)

@pytest.mark.skipif(sys.platform!='linux' or not shutil.which('bwrap'),reason='real Linux bubblewrap required')
def test_nested_outer_host_and_inner_agent_boundary(tmp_path):
    dirs={n:tmp_path/n for n in ('runtime','workspace','state','agent','wrappers')}
    for p in dirs.values(): p.mkdir()
    public=dirs['workspace']/'public'; public.mkdir(); (public/'train.csv').write_text('public')
    kernel=dirs['runtime']/'kernel.py'; kernel.write_text('print(42)')
    config=tmp_path/'config.json'; config.write_text('{}')
    secret=dirs['state']/'task-requests.jsonl'; secret.write_text('sensitive request')
    wrapper=write_python_wrapper(dirs['wrappers'],workspace=dirs['workspace'],public=public,kernel=kernel)
    code='import pathlib,subprocess; assert pathlib.Path('+repr(str(secret))+').read_text(); p=subprocess.run(["python","-c","import pathlib; assert not pathlib.Path('+repr(str(secret))+').exists(); print(42)"],capture_output=True,text=True); assert p.returncode==0,p.stderr; print(p.stdout.strip())'
    cmd=build_allowlist_command(['/usr/bin/python3','-c',code],runtime=dirs['runtime'],workspace=dirs['workspace'],public=public,state=dirs['state'],agent=dirs['agent'],config=config,wrapper_dir=dirs['wrappers'],builtin_tools_disabled=True)
    out=subprocess.run(cmd.argv,env=cmd.env,capture_output=True,text=True,timeout=20)
    assert out.returncode==0,out.stderr
    assert out.stdout.strip()=='42'

@pytest.mark.skipif(sys.platform!='linux' or not shutil.which('bwrap'),reason='real Linux bubblewrap required')
def test_research_wrapper_readonly_nested_workspace_and_private_scratch(tmp_path):
    dirs={n:tmp_path/n for n in ('runtime','workspace','state','agent','wrappers')}
    for p in dirs.values(): p.mkdir()
    public=dirs['workspace']/'task_files'; public.mkdir(); (public/'train.csv').write_text('public')
    (dirs['workspace']/'current.json').write_text('{"instance_id":"current"}')
    (dirs['workspace']/'parent.py').write_text('unchanged')
    private=dirs['state']/'evidence.jsonl'; private.write_text('private fixture')
    (dirs['workspace']/'escape-link').symlink_to(private)
    kernel=dirs['runtime']/'kernel.py'; kernel.write_text('print(42)')
    config=tmp_path/'config.json'; config.write_text('{}')
    main=write_python_wrapper(dirs['wrappers'],workspace=dirs['workspace'],public=public,kernel=kernel)
    research=write_research_python_wrapper(dirs['wrappers'],workspace=dirs['workspace'],public=public)
    probe='''import json, os, pathlib, tempfile, numpy, scipy
assert "TEST_SECRET" not in os.environ
assert pathlib.Path("task_files/train.csv").read_text()=="public"
assert json.loads(pathlib.Path("current.json").read_text())["instance_id"]=="current"
assert not pathlib.Path("escape-link").exists()
for name in ("parent.py", "new.py", "task_files/train.csv"):
    try:
        pathlib.Path(name).write_text("modified")
    except OSError:
        pass
    else:
        raise AssertionError("research modified " + name)
scratch=pathlib.Path(tempfile.gettempdir())/"probe-result"
assert scratch.parent==pathlib.Path("/tmp/research")
assert not scratch.exists()
scratch.write_text("local result")
assert scratch.read_text()=="local result"
print("probe ok")
'''
    host='''import os, pathlib, subprocess, sys
os.environ["TEST_SECRET"]="fixture secret"
assert pathlib.Path(sys.argv[3]).read_text()=="private fixture"
for i in range(2):
    child=subprocess.run([sys.argv[1],"-"],input=sys.argv[2],capture_output=True,text=True,timeout=15)
    assert child.returncode==0, child.stderr
    assert child.stdout.strip()=="probe ok"
main=subprocess.run([sys.argv[4],"-c","from pathlib import Path; Path('main-write').write_text('ok')"],capture_output=True,text=True,timeout=15)
assert main.returncode==0, main.stderr
print("nested isolation ok")
'''
    cmd=build_allowlist_command(['/usr/bin/python3','-c',host,str(research),probe,str(private),str(main)],
        runtime=dirs['runtime'],workspace=dirs['workspace'],public=public,state=dirs['state'],agent=dirs['agent'],
        config=config,wrapper_dir=dirs['wrappers'],builtin_tools_disabled=True)
    out=subprocess.run(cmd.argv,env=cmd.env,capture_output=True,text=True,timeout=40)
    assert out.returncode==0,out.stderr
    assert out.stdout.strip()=='nested isolation ok'
    assert (dirs['workspace']/'parent.py').read_text()=='unchanged'
    assert (public/'train.csv').read_text()=='public'
    assert not (dirs['workspace']/'new.py').exists()
    assert (dirs['workspace']/'main-write').read_text()=='ok'

@pytest.mark.skipif(sys.platform!='linux' or not shutil.which('bwrap'),reason='real Linux bubblewrap required')
def test_real_kernel_and_runtime_check_inside_inner_namespace(tmp_path):
    import hashlib, platform
    root=Path(__file__).resolve().parents[1]
    kernel=root/'packages/cognitive-harness/src/pi_task_python_kernel.py'
    runtime=kernel.with_name('pi_task_python_runtime.py')
    workspace=tmp_path/'workspace'; workspace.mkdir(); public=workspace/'public'; public.mkdir(); (public/'data').write_text('public')
    wrapper=write_python_wrapper(tmp_path/'wrapper',workspace=workspace,public=public,kernel=kernel)
    check=subprocess.run([str(wrapper),'-I',str(runtime),'--check'],capture_output=True,text=True,timeout=10)
    assert check.returncode==0,check.stderr
    identity=json.loads(check.stdout)['runtime']
    program={'runtime':identity,'limits':{'timeout_ms':1000},'source':'while True: input = _rpc({"t":"done","result": {"ok": True}})'}
    child=subprocess.Popen([str(wrapper),'-I',str(kernel)],stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True)
    child.stdin.write(json.dumps(program)+'\n'); child.stdin.flush()
    ready=json.loads(child.stdout.readline()); assert ready['event']=='ready'
    child.stdin.write(json.dumps({'type':'cell','request':{}})+'\n'); child.stdin.flush()
    done=json.loads(child.stdout.readline()); assert done['event']=='done'
    child.stdin.write(json.dumps({'type':'shutdown'})+'\n'); child.stdin.flush()
    child.communicate(timeout=5)
