"""Freeze and run V0.1.5 experiments without importing Frontier."""
from __future__ import annotations
import argparse
import hashlib
import json
from pathlib import Path
import subprocess
import sys
import shutil

REPO = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(REPO), str(REPO / 'src')]

def digest_files(root: Path, paths=None):
    paths = sorted(paths if paths is not None else (p for p in root.rglob('*') if p.is_file()))
    return {str(p.relative_to(root)).replace('\\','/'):hashlib.sha256(p.read_bytes()).hexdigest() for p in paths if '__pycache__' not in p.parts and p.suffix != '.pyc'}

def prepare(spec_path: Path, out: Path):
    from experiments.v015.symbolic_regression.task import prepare_assets
    from integrations.v015.environment import collect_environment
    from integrations.frontier_engineering.pi_launcher import resolve_pi_cli
    spec = json.loads(spec_path.read_text(encoding='utf-8'))
    if out.exists() and any(out.iterdir()):
        raise ValueError('prepare output must be empty')
    out.mkdir(parents=True, exist_ok=True)
    if spec.get('mode') not in ('S','U','B','C','BC','R','R1','R2'):
        raise ValueError('mode must be S/U/B/C/BC/R')
    if spec['mode'] == 'U' and spec.get('initial_components'):
        raise ValueError('U cannot load controlled initial components')
    unsupported=set(spec.get("sampling",{})) - {"thinking"}
    if unsupported:
        raise ValueError("sampling settings unsupported by this Pi driver: "+", ".join(sorted(unsupported)))
    files = subprocess.check_output(['git','ls-files','-z'],cwd=REPO).decode().split('\x00')
    # Include added implementation files as well as tracked sources. Exclude generated assets.
    files += subprocess.check_output(['git','ls-files','--others','--exclude-standard','-z'],cwd=REPO).decode().split('\x00')
    paths = [REPO/p for p in set(files) if p and (REPO/p).is_file() and not p.startswith(('runs/','reports/'))]
    snapshot=out/"snapshot"
    for path in paths:
        destination=snapshot/path.relative_to(REPO)
        destination.parent.mkdir(parents=True,exist_ok=True)
        shutil.copyfile(path,destination)
    # Hash the actual copied bytes; concurrent developer edits cannot make the
    # manifest describe bytes different from those the run will import.
    source=digest_files(snapshot)
    assets = prepare_assets(out/'assets', seed=int(spec.get('seed',73418)), count=int(spec.get('units',8)), tier=spec.get('tier','standard'))
    cli = resolve_pi_cli({'algorithm':spec.get('algorithm',{})}, REPO)
    runtime_files=digest_files(Path(spec["runtime_root"])) if spec.get("runtime_root") else {}
    for relative in runtime_files:
        if relative.startswith(("packages/cognitive-harness/src/","integrations/v015/")):
            if relative not in source or source[relative]!=runtime_files[relative]:
                raise ValueError("runtime code differs from frozen source: "+relative)
    manifest = {**spec, 'schema':'v015-manifest-v1', 'batch_id':spec.get('batch_id',out.name),
        'source_root':str(snapshot), 'development_source_root':str(REPO), 'source_sha':subprocess.check_output(['git','rev-parse','HEAD'],cwd=REPO,text=True).strip(),
        'source_files':source, 'source_tree_digest':hashlib.sha256(json.dumps(source,sort_keys=True).encode()).hexdigest(),
        'worktree_diff':subprocess.check_output(['git','diff','--binary','HEAD'],cwd=REPO,text=True),
        'assets':assets, 'assets_files':digest_files(out/'assets'),
        "runtime_files":runtime_files,
        "environment":collect_environment() if spec.get('runtime_root') else None,
        "prompt_digest":hashlib.sha256((snapshot/"integrations/v015/pi_extension.ts").read_bytes()).hexdigest(),
        "tool_hashes":{"sr_evaluate_factory":hashlib.sha256((snapshot/"integrations/v015/scorer.py").read_bytes()).hexdigest()},
        "scorer_digest":hashlib.sha256((snapshot/"experiments/v015/symbolic_regression/public_eval.py").read_bytes()).hexdigest(),
        "initial_state_digest":hashlib.sha256(json.dumps(spec.get("initial_components",[]),sort_keys=True).encode()).hexdigest(),
        'pi_cli':{'path':str(cli.cli_path),'version':cli.version},
        'pairs':spec.get('pairs',[]), 'order':spec.get('order',['S' if spec['mode']=='S' else 'U']),
        'sampling':spec.get('sampling',{}), 'pricing':spec.get('pricing'), 'spend_cap':spec.get('spend_cap',200),
        'stop_rules':{'max_model_calls':spec.get('max_model_calls',40),'max_wall_seconds':spec.get('max_wall_seconds',900)},
        'autonomy_verdict':'unverified', 'isolation_claim':'trusted agent policy boundary; no OS sandbox claim'}
    (out/'manifest.json').write_text(json.dumps(manifest,indent=2),encoding='utf-8')
    return manifest

def verify_manifest(path: Path):
    manifest=json.loads(path.read_text(encoding='utf-8'))
    for rel, expected in manifest['source_files'].items():
        target=Path(manifest['source_root'])/rel
        if not target.is_file() or hashlib.sha256(target.read_bytes()).hexdigest()!=expected:
            raise ValueError('frozen source changed: '+rel)
    if digest_files(path.parent/'assets') != manifest['assets_files']:
        raise ValueError('frozen assets changed')
    if manifest.get("runtime_root") and digest_files(Path(manifest["runtime_root"])) != manifest.get("runtime_files"):
        raise ValueError("frozen runtime changed")
    unsupported=set(manifest.get("sampling",{})) - {"thinking"}
    if unsupported: raise ValueError("unsupported sampling configuration")
    return manifest

def paid_admission(manifest):
    from integrations.v015.budget import validate_pricing
    if manifest.get('real_run_authorized') is not True:
        raise ValueError('real provider execution is not authorized')
    if manifest.get('isolation_verified') is not True:
        raise ValueError('task/source/private isolation has not been verified')
    if not manifest.get('environment'):
        raise ValueError('selected outer/inner runtime environment was not frozen')
    from integrations.v015.environment import verify_environment
    verify_environment(manifest['environment'])
    if manifest.get('amount_limit_waived') is not True:
        validate_pricing(manifest.get('pricing') or {}, float(manifest.get('spend_cap',0)))
    pricing = manifest.get('pricing') or {}
    if pricing.get('model') != manifest.get('model'):
        raise ValueError('pricing is not frozen for the requested model')
    if pricing.get('endpoint') != manifest.get('endpoint'):
        raise ValueError('pricing is not frozen for the requested endpoint')
    if manifest.get('mode') in ('BC','R'):
        raise ValueError('controlled initialization and dual-path precheck not yet verified; refuse paid BC/R')
    if manifest.get('mode') in ('R1','R2'):
        from tools.v015_revision import validate_child
        validate_child(manifest)
    if manifest.get("mode") in ("B","C"):
        protocol=manifest.get("controlled_protocol",{})
        from tools.v015_batch import validate_package
        package_path=Path(protocol.get("package_path",""))
        if not package_path.is_file() or hashlib.sha256(package_path.read_bytes()).hexdigest()!=protocol.get("package_sha256"):
            raise ValueError("controlled method package missing or changed")
        package=json.loads(package_path.read_text(encoding="utf-8")); validate_package(package)
        if manifest.get("initial_components")!=package["arms"][manifest["mode"]] or manifest.get("method_text")!=package["method_text"]:
            raise ValueError("controlled arm differs from reviewed package")
        if protocol.get("method_source")!="S" or not protocol.get("S_run_id") or protocol.get("external_review",{}).get("qualified") is not True:
            raise ValueError("formal controlled arm requires reviewed S method provenance")
        if manifest.get("dual_path_precheck_verified") is not True or not manifest.get("dual_path_precheck_refs"):
            raise ValueError("formal controlled arm requires frozen dual-path precheck evidence")

def main():
    parser=argparse.ArgumentParser(); commands=parser.add_subparsers(dest='command',required=True)
    prep=commands.add_parser('prepare'); prep.add_argument('--spec',type=Path,required=True); prep.add_argument('--out',type=Path,required=True)
    run=commands.add_parser('run'); run.add_argument('--manifest',type=Path,required=True)
    args=parser.parse_args()
    if args.command=='prepare':
        prepare(args.spec,args.out.resolve()); print(args.out/'manifest.json')
    else:
        manifest=verify_manifest(args.manifest); paid_admission(manifest)
        # A fresh interpreter imports runner/kernel from the frozen copy. It never
        # mixes a loaded development module with a copied source claim.
        subprocess.run([sys.executable,str(Path(manifest["source_root"])/"integrations/v015/runner.py"),"--manifest",str(args.manifest.resolve())],check=True)
if __name__=='__main__': main()
