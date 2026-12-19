import hashlib
import json
from pathlib import Path
import pytest
from tools.v015_batch import validate_package,prepare_batch,run_batch,audit_pairs

def package(tmp):
    evidence=tmp/"public-record.json"; evidence.write_text("public evidence")
    ref={"path":str(evidence),"sha256":hashlib.sha256(evidence.read_bytes()).hexdigest()}
    body="method body"
    return {"method_source":"S","S_run_id":"s01","evidence_refs":[ref],"dual_path_precheck_refs":[ref],"external_review":{"reviewer":"offline fixture reviewer","qualified":True,"same_method_and_permissions":True},"method_text":"fixed common method","active_versions":[{"kind":"skill","name":"observed","version":1,"body":body,"body_sha256":hashlib.sha256(body.encode()).hexdigest()}],"arms":{"B":[{"op":"define","kind":"orchestration","name":"b","body":"B"}],"C":[{"op":"define","kind":"orchestration","name":"c","body":"C"}]}}

def test_package_requires_explicit_external_review_and_real_version(tmp_path):
    p=package(tmp_path); validate_package(p)
    p["external_review"]["qualified"]=False
    with pytest.raises(ValueError): validate_package(p)
    p["external_review"]["qualified"]=True; p["active_versions"][0]["body"]="changed"
    with pytest.raises(ValueError): validate_package(p)

def test_three_pair_schedule_independent_caps_and_negative_audit(tmp_path,monkeypatch):
    p=package(tmp_path); method=tmp_path/"method.json"; method.write_text(json.dumps(p))
    spec=tmp_path/"spec.json"; spec.write_text(json.dumps({"mode":"BC","method_package":str(method),"pair_seeds":[4,5,6],"spend_cap":200,"units":8,"max_model_calls":40,"max_wall_seconds":900,"real_run_authorized":False}))
    def fake_prepare(path,out):
        from experiments.v015.symbolic_regression.task import prepare_assets
        from tools.v015_experiment import digest_files
        out.mkdir(); m=json.loads(path.read_text()); prepare_assets(out/"assets",seed=m["seed"],count=2)
        m["assets_files"]=digest_files(out/"assets"); (out/"manifest.json").write_text(json.dumps(m)); return m
    monkeypatch.setattr("tools.v015_experiment.prepare",fake_prepare)
    batch=prepare_batch(spec,tmp_path/"batch")
    assert [x["arm"] for x in batch["schedule"]]==list("BCCBBC")
    assert len({x["manifest"] for x in batch["schedule"]})==6
    for entry in batch["schedule"]:
        child=json.loads(Path(entry["manifest"]).read_text()); assert child["spend_cap"]==200; assert child["method_text"]==p["method_text"]
    with pytest.raises(ValueError,match="not authorized"): run_batch(tmp_path/"batch/batch.json")
    rows=audit_pairs(tmp_path/"batch/batch.json",tmp_path/"pairs.csv")
    assert len(rows)==6 and all(r["status"]=="not_run" and r["semantic_adoption"]=="unknown" for r in rows)
