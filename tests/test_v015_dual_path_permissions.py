"""Actual OS boundary mismatch fixture; not a workspace path-policy proof."""
import json
import shutil
import subprocess
import sys
from pathlib import Path
import pytest
from integrations.v015.isolation import python_command

@pytest.mark.skipif(sys.platform!='linux' or not shutil.which('bwrap'),reason='real Linux namespace required')
def test_one_sided_readability_makes_effective_permissions_incomparable(tmp_path):
    left=tmp_path/'left'; right=tmp_path/'right'
    for root in (left,right): (root/'public').mkdir(parents=True)
    asset=left/'public'/'public-measurement.txt'; asset.write_text('visible-value')
    kernel=tmp_path/'kernel.py'; kernel.write_text('pass')
    source='import pathlib,json; p=pathlib.Path('+repr(str(asset))+'); print(json.dumps({"readable":p.exists(),"value":p.read_text() if p.exists() else None}))'
    facts=[]
    for workspace in (left,right):
        result=subprocess.run(python_command(workspace,workspace/'public',kernel,['-c',source]),capture_output=True,text=True,timeout=10,check=True)
        facts.append(json.loads(result.stdout))
    assert facts==[{'readable':True,'value':'visible-value'},{'readable':False,'value':None}]
    # Same source, path and effective tool args; different actual readable roots.
    # Preserve non-comparability, rather than mounting the asset for the denied arm.
    assert facts[0]!=facts[1]
