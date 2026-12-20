import copy
import shutil
import sys
import pytest
from integrations.v015.environment import collect_environment, verify_environment

def test_verify_environment_refuses_selected_file_or_version_change(monkeypatch):
    frozen={'format':'v1','outer':{'python':{'sha256':'a'}},'inner':{},'bwrap':'1'}
    monkeypatch.setattr('integrations.v015.environment.collect_environment',lambda:copy.deepcopy(frozen))
    assert verify_environment(frozen)==frozen
    changed=copy.deepcopy(frozen); changed['outer']['python']['sha256']='changed'
    with pytest.raises(ValueError,match='outer'):
        verify_environment(changed)

@pytest.mark.skipif(sys.platform!='linux' or not shutil.which('bwrap'),reason='Linux inner probe required')
def test_real_outer_and_inner_fingerprints_are_bounded_and_repeatable():
    value=collect_environment()
    assert verify_environment(value)==value
    for runtime in ('outer','inner'):
        assert len(value[runtime]['python']['sha256'])==64
        assert set(value[runtime]['libraries'])=={'numpy','scipy','numpy.core._multiarray_umath','scipy.linalg._fblas'}
        assert all(len(lib['sha256'])==64 for lib in value[runtime]['libraries'].values())
    assert value['inner']['python']['executable']=='/usr/bin/python3'
    assert 'not complete /usr' in value['scope']
