"""The real preset launcher must pass bounded-run controls to the production runner."""
import importlib.util
import json
import sys
from pathlib import Path


def test_real_preset_passes_budget_controls(tmp_path, monkeypatch):
    path = Path(__file__).resolve().parents[1] / 'tools/run_arc_layered_real.py'
    spec = importlib.util.spec_from_file_location('layered_real_launcher', path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    preset = dict(arc_root=str(tmp_path), credential_root=str(tmp_path),
                  base_url='http://localhost:9999/v1', api_key_env='KEY', api='openai-completions',
                  thinking_format='openai', game='controlled', provider='local', model='scripted',
                  thinking=None, profile='qwen27b-harness', config='api-research',
                  benchmark_only=False, extension_env={}, max_reported_tokens=1000000,
                  count_cache=True, wall_seconds=120, max_actions=10, max_output_tokens=4096)
    config = tmp_path / 'preset.json'
    config.write_text(json.dumps(preset), encoding='utf-8')
    monkeypatch.setattr(module, 'load_project_dotenv', lambda *a, **kw: {'OPENAI_API_BASE': preset['base_url'], 'KEY': 'local-fixture'})
    calls = []
    monkeypatch.setattr(module, 'run_arc_layered_e2e', lambda *a, **kw: calls.append(kw))
    monkeypatch.setattr(sys, 'argv', [str(path), '--root', str(tmp_path / 'run'), '--preset', str(config)])
    module.main()
    assert calls[0]['max_reported_tokens'] == 1000000
    assert calls[0]['count_cache'] is True
    assert calls[0]['wall_seconds'] == 120
    assert calls[0]['max_actions'] == 10
    assert calls[0]['max_output_tokens'] == 4096


def test_az_glm_preset_uses_supported_thinking_level():
    preset = json.loads((Path(__file__).resolve().parents[1] / 'config/arc-layered-real-az-glm53flash-l5.json').read_text(encoding='utf-8'))
    assert preset['thinking'] == 'high'
