"""Three-pair B/C scheduling. Scientific eligibility is an external review.

No method discovery is inferred here. The package supplies both executable arms
and the same method text, with an explicit reviewer assertion of their relation.
"""
from __future__ import annotations
import argparse
import csv
import hashlib
import json
from pathlib import Path
import subprocess
import sys

ROOT=Path(__file__).resolve().parents[1]
sys.path[:0]=[str(ROOT),str(ROOT/"src")]

def load(path): return json.loads(path.read_text(encoding="utf-8"))
def sha(path): return hashlib.sha256(path.read_bytes()).hexdigest()

def validate_package(package):
    if package.get("method_source")!="S" or not package.get("S_run_id"):
        raise ValueError("formal B/C requires an observed S source")
    if not package.get("evidence_refs"):
        raise ValueError("method source evidence references are required")
    review=package.get("external_review",{})
    if not review.get("reviewer") or review.get("qualified") is not True or review.get("same_method_and_permissions") is not True:
        raise ValueError("independent explicit method/equivalence eligibility review is required")
    if not package.get("method_text") or not package.get("active_versions"):
        raise ValueError("actual read-back versions and method text are required")
    if not package.get("dual_path_precheck_refs"):
        raise ValueError("reviewed dual-path precheck evidence is required")
    for arm in ("B","C"):
        if not package.get("arms",{}).get(arm): raise ValueError("both executable arm packages are required")
    for ref in package["evidence_refs"]+package["dual_path_precheck_refs"]:
        path=Path(ref["path"])
        if not path.is_file() or sha(path)!=ref["sha256"]:
            raise ValueError("source evidence hash mismatch")
    for active in package["active_versions"]:
        if not all(active.get(k) for k in ("kind","name","version","body","body_sha256")):
            raise ValueError("incomplete active-version readback")
        if hashlib.sha256(active["body"].encode()).hexdigest()!=active["body_sha256"]:
            raise ValueError("active-version body hash mismatch")

def prepare_batch(spec_path:Path,out:Path):
    from tools.v015_experiment import prepare
    spec=load(spec_path); package=load(Path(spec["method_package"]))
    validate_package(package)
    if out.exists() and any(out.iterdir()): raise ValueError("batch output must be empty")
    out.mkdir(parents=True,exist_ok=True)
    if spec.get("mode")!="BC": raise ValueError("only the preregistered three-pair BC schedule is supported")
    if len(spec.get("pair_seeds",[]))!=3 or len(set(spec["pair_seeds"]))!=3:
        raise ValueError("three independent pair seeds are required")
    import shutil
    evidence=out/"source-evidence"; evidence.mkdir()
    frozen=[]
    for index,ref in enumerate(package["evidence_refs"]+package["dual_path_precheck_refs"]):
        target=evidence/f"{index}-{Path(ref["path"]).name}"; shutil.copyfile(ref["path"],target); frozen.append({"path":str(target),"sha256":sha(target)})
    n=len(package["evidence_refs"]); package["evidence_refs"]=frozen[:n]; package["dual_path_precheck_refs"]=frozen[n:]
    package_path=out/"method-package.json"
    package_path.write_text(json.dumps(package,indent=2),encoding="utf-8")
    schedule=[]
    pair_assets={}
    # Fixed order is a scientific protocol, not selected from observed outcomes.
    for pair,(seed,order) in enumerate(zip(spec["pair_seeds"],("BC","CB","BC")),1):
        for arm in order:
            run_id=f"p{pair}-{arm}"
            child={k:v for k,v in spec.items() if k not in ("method_package","pair_seeds")}
            child.update(mode=arm,batch_id=run_id,seed=seed,order=[run_id],units=min(int(spec.get("units",8)),8),
                max_model_calls=min(int(spec.get("max_model_calls",40)),40),max_wall_seconds=min(int(spec.get("max_wall_seconds",900)),900),
                initial_components=package["arms"][arm],method_text=package["method_text"],
                controlled_protocol={"method_source":"S","S_run_id":package["S_run_id"],"external_review":package["external_review"],"active_versions":package["active_versions"],"evidence_refs":package["evidence_refs"],"package_path":str(package_path),"package_sha256":sha(package_path)})
            child["dual_path_precheck_verified"]=True
            child["dual_path_precheck_refs"]=package["dual_path_precheck_refs"]
            # Explicit user waiver propagates to every child; otherwise retain
            # the original independent-arm amount protection.
            if child.get("amount_limit_waived") is not True and not 0<float(child.get("spend_cap",0))<=200:
                raise ValueError("each arm requires a cap in (0,200] USD unless amount_limit_waived=true")
            child_spec=out/f"{run_id}-spec.json"; child_spec.write_text(json.dumps(child,indent=2),encoding="utf-8")
            manifest=prepare(child_spec,out/run_id)
            # Same seed is insufficient evidence if the asset generator changes.
            # Compare the frozen public/private bytes before any arm is launched.
            assets={rel:hash_value for rel,hash_value in manifest["assets_files"].items() if rel!="manifest.json"}
            if pair in pair_assets and assets!=pair_assets[pair]:
                raise ValueError("paired task assets differ before execution")
            pair_assets[pair]=assets
            schedule.append({"pair":pair,"arm":arm,"run_id":run_id,"manifest":str(out/run_id/"manifest.json"),"manifest_sha256":sha(out/run_id/"manifest.json")})
    batch={"schema":"v015-bc-batch-v1","mode":"BC","schedule":schedule,"package_sha256":sha(out/"method-package.json"),"real_run_authorized":spec.get("real_run_authorized",False),"counterfactual_claim":"independent reconstruction from common frozen material; not lossless process forks"}
    (out/"batch.json").write_text(json.dumps(batch,indent=2),encoding="utf-8"); return batch

def run_batch(path:Path):
    from tools.v015_experiment import paid_admission,verify_manifest
    batch=load(path); package_path=path.parent/"method-package.json"
    if sha(package_path)!=batch["package_sha256"]: raise ValueError("frozen method package changed")
    validate_package(load(package_path))
    if batch.get("real_run_authorized") is not True: raise ValueError("batch real execution is not authorized")
    # Preflight the whole batch before the first paid arm. No hidden partial admission.
    for entry in batch["schedule"]:
        manifest_path=Path(entry["manifest"])
        if sha(manifest_path)!=entry["manifest_sha256"]: raise ValueError("child manifest changed")
        paid_admission(verify_manifest(manifest_path))
    for entry in batch["schedule"]:
        manifest_path=Path(entry["manifest"]); manifest=verify_manifest(manifest_path); paid_admission(manifest)
        subprocess.run([sys.executable,str(Path(manifest["source_root"])/"tools/v015_experiment.py"),"run","--manifest",str(manifest_path)],check=True)

def audit_pairs(path:Path,out:Path):
    batch=load(path); rows=[]
    for entry in batch["schedule"]:
        root=Path(entry["manifest"]).parent/"runs"/entry["run_id"]
        cost=load(root/"cost.json") if (root/"cost.json").exists() else {}
        meta=load(root/"run_meta.json") if (root/"run_meta.json").exists() else {}
        rows.append({"pair":entry["pair"],"arm":entry["arm"],"status":meta.get("status","not_run"),"calls":cost.get("calls"),"actual_billed_usd":cost.get("actual_billed_usd"),"reserved_upper_bound_usd":cost.get("reserved_upper_bound_usd"),"quality_ref":str(root/"final-scores.jsonl") if (root/"final-scores.jsonl").exists() else "unknown","semantic_adoption":"unknown"})
    out.parent.mkdir(parents=True,exist_ok=True)
    with out.open("w",encoding="utf-8",newline="") as stream:
        writer=csv.DictWriter(stream,fieldnames=list(rows[0])); writer.writeheader(); writer.writerows(rows)
    return rows

if __name__=="__main__":
    p=argparse.ArgumentParser(); sub=p.add_subparsers(dest="command",required=True)
    prep=sub.add_parser("prepare"); prep.add_argument("--spec",type=Path,required=True); prep.add_argument("--out",type=Path,required=True)
    run=sub.add_parser("run"); run.add_argument("--batch",type=Path,required=True)
    audit=sub.add_parser("audit"); audit.add_argument("--batch",type=Path,required=True); audit.add_argument("--out",type=Path,required=True)
    a=p.parse_args()
    if a.command=="prepare": prepare_batch(a.spec.resolve(),a.out.resolve())
    elif a.command=="run": run_batch(a.batch.resolve())
    else: audit_pairs(a.batch.resolve(),a.out.resolve())
