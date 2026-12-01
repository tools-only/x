"""Actual pinned Pi / production bridge / WASI L5 wiring probe; no paid provider."""
import json
import sys
from pathlib import Path
ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'src'))
from autoresearch_pi.arc_layered_e2e import run_arc_layered_e2e
root = Path(sys.argv[1])
run_arc_layered_e2e(root, game='ls20', arc_root=ROOT, pi_provider='offline-arc-layered-smoke', pi_model='scripted',
    profile='qwen27b-harness', provider_extension=ROOT/'tools/arc_layered_smoke_provider.ts',
    bridge_python=Path(sys.executable), bridge_module_paths=(ROOT/'tools/mock_arc_sdk',),
    max_actions=12, max_reported_tokens=1000000, count_cache=True, wall_seconds=180, idle_timeout=45,
    max_output_tokens=2048, extension_env={'ARC_LAYERED_SMOKE_SCRIPT':'l5', 'ARC_LAYERED_ORCHESTRATION_TS':'1',
        'ARC_LAYERED_EVOLUTION':'0','ARC_LAYERED_CONSULT':'0','ARC_LAYERED_NO_IMAGE':'1',
        'PI_PROVIDER_TEXT_BYTES_PER_TOKEN':'1'})
rows = [json.loads(line) for line in (root/'harness/layered.jsonl').read_text(encoding='utf-8').splitlines()]
requests = [json.loads(line) for line in (root/'smoke-requests.jsonl').read_text(encoding='utf-8').splitlines()]
assert any(row['kind']=='orchestration_applied' for row in rows), 'no activation'
assert any('ORCHESTRATION TS' in (row.get('last_user') or '') and 'L5_WIRE_CHECKPOINT' in (row.get('last_user') or '') for row in requests), 'no actual projected input'
assert any(row['kind']=='orchestration_invalidated' for row in rows), 'no fallback'
assert any(row['kind']=='pass_result' for row in rows), 'no pass closure'
print(json.dumps({'smoke':'passed','requests':len(requests),'root':str(root)}))
