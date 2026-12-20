"""Selected runtime fingerprints, not a claim that the whole /usr is frozen."""
from __future__ import annotations
import json
import subprocess
import sys

_PROBE = r'''import hashlib, importlib, json, pathlib, platform, sys
def file(path):
 p=pathlib.Path(path).resolve(strict=True)
 return {"path":str(p),"sha256":hashlib.sha256(p.read_bytes()).hexdigest()}
out={"python":{"version":platform.python_version(),"executable":sys.executable,**file(sys.executable)},"libraries":{}}
for name in ("numpy","scipy","numpy.core._multiarray_umath","scipy.linalg._fblas"):
 m=importlib.import_module(name)
 out["libraries"][name]={"version":str(getattr(m,"__version__","parent-package-version-above")),**file(m.__file__)}
print(json.dumps(out,sort_keys=True))
'''

def collect_environment() -> dict:
    """Probe the scoring interpreter and the actual inner Python command.

    Bounded files: interpreter, package entrypoints and two numeric native modules.
    Shared-library transitive dependencies and all other /usr files are unmeasured.
    """
    from integrations.v015.isolation import _base
    def probe(command):
        completed=subprocess.run(command,capture_output=True,text=True,timeout=30,check=True)
        return json.loads(completed.stdout)
    outer=probe([sys.executable,'-I','-c',_PROBE])
    inner=probe(_base(False)+['--setenv','PATH','/usr/bin:/bin','--','/usr/bin/python3','-I','-c',_PROBE])
    version=subprocess.run(['bwrap','--version'],capture_output=True,text=True,timeout=5,check=True).stdout.strip()
    return {'format':'v015-selected-environment-v1','outer':outer,'inner':inner,'bwrap':version,
        'scope':'selected executable/package/native-module files only; not complete /usr or transitive shared-library freeze'}

def verify_environment(frozen: dict) -> dict:
    actual=collect_environment()
    if actual != frozen:
        changed=[key for key in sorted(set(actual)|set(frozen)) if actual.get(key)!=frozen.get(key)]
        raise ValueError('frozen runtime environment differs: '+','.join(changed))
    return actual
