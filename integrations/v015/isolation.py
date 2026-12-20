from __future__ import annotations
import json, os, shlex, shutil, subprocess, sys
from pathlib import Path
from integrations.frontier_engineering.pi_launcher import IsolatedCommand, IsolationUnavailableError

def _base(network=False):
    if sys.platform != 'linux' or not shutil.which('bwrap'):
        raise IsolationUnavailableError('formal V0.1.5 runs require Linux bubblewrap')
    a=[shutil.which('bwrap'),'--die-with-parent','--new-session','--unshare-user','--unshare-pid','--unshare-ipc','--unshare-uts','--unshare-cgroup','--cap-drop','ALL','--clearenv','--ro-bind','/usr','/usr','--symlink','usr/bin','/bin','--symlink','usr/lib','/lib','--symlink','usr/lib64','/lib64','--proc','/proc','--dev','/dev','--tmpfs','/tmp','--dir','/home']
    if not network: a.append('--unshare-net')
    # Trusted outer Pi must be able to launch the inner namespace. It never
    # executes arbitrary shell; its model-authored Python is the inner child.
    if network:
        a.remove('--unshare-user')
        i=a.index('--cap-drop'); del a[i:i+2]
        a += ['--cap-add','CAP_SYS_ADMIN','--cap-add','CAP_SETUID','--cap-add','CAP_SETGID','--cap-add','CAP_SYS_CHROOT']
    if Path('/etc/ld.so.cache').exists(): a += ['--ro-bind','/etc/ld.so.cache','/etc/ld.so.cache']
    if Path('/etc/alternatives').exists(): a += ['--ro-bind','/etc/alternatives','/etc/alternatives']
    return a

def python_command(workspace:Path, public:Path, kernel:Path, args:list[str]):
    workspace,public,kernel=(p.resolve(strict=True) for p in (workspace,public,kernel))
    if not public.is_relative_to(workspace): raise ValueError('public assets must be under workspace')
    command=_base(False)+['--bind',str(workspace),str(workspace),'--ro-bind',str(public),str(public),'--ro-bind',str(kernel),str(kernel)]
    # Real persistent kernel loads this exact sibling; never mount its directory.
    runtime=kernel.with_name('pi_task_python_runtime.py')
    if kernel.name=='pi_task_python_kernel.py':
        runtime.resolve(strict=True)
        command += ['--ro-bind',str(runtime),str(runtime)]
    return command+['--setenv','PATH','/usr/bin:/bin','--setenv','HOME','/home','--setenv','PYTHONNOUSERSITE','1','--chdir',str(workspace),'--','/usr/bin/python3',*args]

def write_python_wrapper(directory:Path, *, workspace:Path, public:Path, kernel:Path):
    directory.mkdir(parents=True,exist_ok=True); prefix=python_command(workspace,public,kernel,[])
    target=directory/'python'; text='#!/bin/sh\nexec '+shlex.join(prefix)+' "$@"\n'; target.write_text(text); target.chmod(0o755); (directory/'python3').write_text(text); (directory/'python3').chmod(0o755); return target

def write_research_python_wrapper(directory:Path, *, workspace:Path, public:Path):
    """Create a standalone probe entry point with read-only task files.

    Each invocation gets private temporary storage at /tmp/research. Its cwd
    remains the task workspace so existing relative data references still work.
    Store this alongside the main wrapper in the outer Pi's allowed wrapper_dir.
    """
    workspace,public=(p.resolve(strict=True) for p in (workspace,public))
    if not public.is_relative_to(workspace): raise ValueError('public assets must be under workspace')
    prefix=_base(False)+['--ro-bind',str(workspace),str(workspace),
        '--dir','/tmp/research','--setenv','TMPDIR','/tmp/research',
        '--setenv','PATH','/usr/bin:/bin','--setenv','HOME','/home',
        '--setenv','PYTHONNOUSERSITE','1','--chdir',str(workspace),'--','/usr/bin/python3']
    directory.mkdir(parents=True,exist_ok=True)
    target=directory/'research-python'
    target.write_text('#!/bin/sh\nexec '+shlex.join(prefix)+' "$@"\n')
    target.chmod(0o755)
    return target

def build_allowlist_command(base:list[str], *, runtime:Path, workspace:Path, public:Path, state:Path, agent:Path, config:Path, wrapper_dir:Path, builtin_tools_disabled:bool):
    if not builtin_tools_disabled: raise IsolationUnavailableError('disable Pi builtin shell/file tools before formal execution')
    vals=[p.resolve(strict=True) for p in (runtime,workspace,public,state,agent,config,wrapper_dir)]; runtime,workspace,public,state,agent,config,wrapper_dir=vals
    roots=(runtime,workspace,state,agent,wrapper_dir)
    if any(a==b or a.is_relative_to(b) or b.is_relative_to(a) for i,a in enumerate(roots) for b in roots[i+1:]): raise ValueError('allowlist roots must be disjoint')
    if not public.is_relative_to(workspace): raise ValueError('public assets must be under workspace')
    for forbidden in ('experiments','tools','.git'):
        if (runtime/forbidden).exists(): raise ValueError(f'runtime copy contains forbidden directory: {forbidden}')
    a=_base(True)
    for p in (runtime,wrapper_dir): a += ['--ro-bind',str(p),str(p)]
    # Pi writes settings locks here; only local-proxy placeholders belong in it.
    for p in (workspace,state,agent): a += ['--bind',str(p),str(p)]
    a += ['--ro-bind',str(public),str(public),'--ro-bind',str(config),str(config)]
    env={'PATH':f'{wrapper_dir}:/usr/bin:/bin','HOME':'/home','PI_CODING_AGENT_DIR':str(agent),'FRONTIER_PI_CONFIG':str(config),'PYTHON':str(wrapper_dir/'python'),'PYTHONNOUSERSITE':'1'}
    for k,v in env.items(): a += ['--setenv',k,v]
    a += ['--chdir',str(workspace),'--',*base]
    return IsolatedCommand(argv=a,cwd=workspace,env={},metadata={'isolation_mode_effective':'bwrap-allowlist','agent_python_network':False,'builtin_tools_disabled':True,'trusted_pi_state_visible_to_host':True},bwrap_path=shutil.which('bwrap'))

def probe_python_isolation(*,workspace:Path,public:Path,kernel:Path,forbidden:list[Path]):
    if any(not path.exists() for path in forbidden):
        raise ValueError('isolation probe targets must exist on the parent host')
    source='''import json, pathlib, sys
paths=json.loads(sys.argv[1]); denied={}
for n in paths:
 denied[n]=not pathlib.Path(n).exists()
sample=pathlib.Path(sys.argv[2])
try: sample.write_text("changed"); ro=False
except OSError: ro=True
pathlib.Path("workspace-write-probe").write_text("ok")
print(json.dumps({"denied":denied,"public_readonly":ro,"workspace_writable":True}))'''
    sample=next(p for p in public.rglob('*') if p.is_file())
    out=subprocess.run(python_command(workspace,public,kernel,['-c',source,json.dumps([str(p) for p in forbidden]),str(sample)]),capture_output=True,text=True,timeout=20,check=True)
    result=json.loads(out.stdout)
    if not all(result['denied'].values()) or not result['public_readonly']: raise IsolationUnavailableError('agent Python boundary probe failed')
    return result
