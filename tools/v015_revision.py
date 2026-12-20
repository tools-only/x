"""Conditional V1/V2 reconstruction. Eligibility is reviewed, never inferred."""
from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT), str(ROOT / "src")]


def load(path):
    return json.loads(Path(path).read_text(encoding="utf-8"))


def sha(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def validate_package(package):
    """Check immutable provenance and explicit review, not semantic truth."""
    from tools.v015_experiment import verify_manifest
    if package.get("schema") != "v015-revision-package-v1":
        raise ValueError("unsupported revision package")
    manifest_path = Path(package["source_manifest"]).resolve(strict=True)
    if sha(manifest_path) != package.get("source_manifest_sha256"):
        raise ValueError("source manifest changed")
    source = verify_manifest(manifest_path)
    if (source.get("mode") not in ("S", "U") or source.get("real_run_authorized") is not True
            or source.get("method_source") in ("scripted_diagnostic", "developer")
            or source.get("model") in (None, "mock", "scripted")):
        raise ValueError("R requires a real S/U source, never scripted provenance")
    run_id = package.get("source_run_id")
    if not run_id or source.get("order") != [run_id]:
        raise ValueError("source run identity is not unique")
    run = manifest_path.parent / "runs" / run_id
    meta = load(run / "run_meta.json")
    if meta.get("batch_id") != source["batch_id"] or meta.get("model") != source["model"]:
        raise ValueError("source runtime identity differs")
    if not (run / "forwarded-requests.jsonl").is_file():
        raise ValueError("actual provider forwarding evidence is required")
    if not (run / "forwarded-requests.jsonl").read_text(encoding="utf-8").strip():
        raise ValueError("empty provider evidence")
    review = package.get("independent_review", {})
    claims = ("qualified", "autonomous_v2", "substantive_method_revision", "v1_executed",
              "counterevidence_delivered_before_revision", "complete_dependencies",
              "same_permissions", "common_input_unseen", "source_refs_checked")
    if (not review.get("reviewer") or not package.get("author")
            or review["reviewer"] == package["author"] or any(review.get(k) is not True for k in claims)):
        raise ValueError("independent explicit eligibility review is required")
    boundary = package.get("boundary", {})
    if (boundary.get("mode") != "reconstruction" or boundary.get("visible_state") != "fresh_session_empty_workspace"
            or boundary.get("common_materials") != [] or not boundary.get("unrestored_process_state")):
        raise ValueError("only explicit common-material reconstruction is supported")
    # Do not open hidden scores, private assets, session chains or hidden reasoning.
    allowed = {"process-evidence.jsonl", "public-events.jsonl", "history.jsonl", "initialization.json", "evolution.jsonl"}
    required = ("v1_execution", "counterevidence", "counterevidence_delivery", "v2_publication", "v2_activation", "v2_readback", "review")
    refs = package.get("evidence", {})
    for role in required:
        ref = refs.get(role, {})
        path = Path(ref.get("path", "")).resolve(strict=True)
        if role != "review" and (not path.is_relative_to(run) or path.name not in allowed):
            raise ValueError("source evidence must be a public source-run artifact")
        if sha(path) != ref.get("sha256"):
            raise ValueError("revision evidence hash mismatch")
        if not ref.get("locator"):
            raise ValueError("exact public evidence locator required")
        if role != "review":
            line = ref.get("line")
            lines = path.read_text(encoding="utf-8").splitlines()
            if not isinstance(line, int) or not 1 <= line <= len(lines):
                raise ValueError("exact public JSONL line required")
            record = json.loads(lines[line - 1])
            canonical = json.dumps(record, sort_keys=True, ensure_ascii=False).encode()
            if hashlib.sha256(canonical).hexdigest() != ref.get("record_sha256"):
                raise ValueError("source record changed")
    versions = package.get("versions", {})
    hashes = []
    for arm in ("R1", "R2"):
        version = versions.get(arm, {})
        if not version.get("active_versions") or not version.get("components"):
            raise ValueError("both full dependency packages and active readbacks are required")
        refs_by_name = {}
        for active in version["active_versions"]:
            if not all(active.get(k) for k in ("kind", "name", "version", "body", "body_sha256", "component_hash")):
                raise ValueError("incomplete version readback")
            if hashlib.sha256(active["body"].encode()).hexdigest() != active["body_sha256"]:
                raise ValueError("readback body hash mismatch")
            identity = (active["kind"], active["name"])
            if identity in refs_by_name:
                raise ValueError("ambiguous dependency identity")
            refs_by_name[identity] = active
        for component in version["components"]:
            active = refs_by_name.pop((component.get("kind"), component.get("name")), None)
            if component.get("op") != "define" or active is None or component.get("body") != active["body"]:
                raise ValueError("activation differs from reviewed complete readback")
        if refs_by_name:
            raise ValueError("dependency missing from activation package")
        hashes.append(hashlib.sha256(json.dumps(version["components"], sort_keys=True).encode()).hexdigest())
        role = "v1_execution" if arm == "R1" else "v2_publication"
        ref = refs[role]
        record = json.loads(Path(ref["path"]).read_text(encoding="utf-8").splitlines()[ref["line"] - 1])
        primary = version.get("primary")
        active = next((a for a in version["active_versions"] if a["name"] == primary), None)
        if active is None:
            raise ValueError("primary active version missing")
        if arm == "R1":
            completed_tool = (record.get("type") == "workflow_tool_call" and record.get("entrypoint") == "solveStep"
                              and record.get("phase") == "complete" and record.get("ok") is True)
            if active["kind"] == "tool" and completed_tool:
                identity = (record.get("tool"), record.get("tool_version"), record.get("tool_hash"))
            elif active["kind"] == "orchestration" and (completed_tool or
                    (record.get("type") == "workflow_solve_step" and isinstance(record.get("tools_run"), int)
                     and record["tools_run"] > 0 and any(t.get("ok") is True for t in record.get("tools", [])))):
                identity = (record.get("component"), record.get("version"), record.get("hash"))
            else:
                identity = None
            if identity != (active["name"], active["version"], active["component_hash"]):
                raise ValueError("V1 requires exact successful execution identity")
        else:
            # TASK process events and ADAPT evolution events have distinct public schemas.
            adapt = Path(ref["path"]).name == "evolution.jsonl"
            args = record.get("arguments" if adapt else "args", {})
            if (record.get("type") != "tool" or record.get("name" if adapt else "tool") != "reflect_component"
                    or record.get("ok") is not True or args.get("op") not in ("define", "redefine")
                    or (args.get("kind"), args.get("name"), args.get("body")) !=
                       (active["kind"], active["name"], active["body"])):
                raise ValueError("V2 requires successful reflection with exact body")
            publication = version.get("publication_identity", {})
            if publication != {"kind": active["kind"], "name": active["name"], "version": active["version"], "hash": active["component_hash"]}:
                raise ValueError("V2 readback identity not bound")
            activation_ref = refs["v2_activation"]
            activation = json.loads(Path(activation_ref["path"]).read_text(encoding="utf-8").splitlines()[activation_ref["line"] - 1])
            if (activation.get("type") != "component_change" or activation.get("op") not in ("define", "redefine")
                    or (activation.get("kind"), activation.get("name"), activation.get("version")) !=
                       (active["kind"], active["name"], active["version"])):
                raise ValueError("V2 actual publication version differs")
            read_ref = refs["v2_readback"]
            read_event = json.loads(Path(read_ref["path"]).read_text(encoding="utf-8").splitlines()[read_ref["line"] - 1])
            texts = read_event.get("result", {}).get("content", [])
            read_adapt = Path(read_ref["path"]).name == "evolution.jsonl"
            if (read_event.get("type") != "tool" or read_event.get("name" if read_adapt else "tool") != "read_component"
                    or read_event.get("ok") is not True or len(texts) != 1 or texts[0].get("type") != "text"):
                raise ValueError("successful public V2 readback is required")
            readback = json.loads(texts[0]["text"])
            if any(readback.get(k) != v for k, v in {**publication, "body": active["body"]}.items()):
                raise ValueError("actual V2 readback differs from dependency package")
    if hashes[0] == hashes[1]:
        raise ValueError("V1 and V2 packages are identical")
    return source


def prepare_revision(spec_path: Path, out: Path):
    from tools.v015_experiment import prepare
    spec = load(spec_path)
    package = load(spec["revision_package"])
    source = validate_package(package)
    if spec.get("mode") != "R" or spec.get("order", ["R1", "R2"]) != ["R1", "R2"]:
        raise ValueError("R schedule must be fixed R1 then R2")
    if out.exists() and any(out.iterdir()):
        raise ValueError("revision output must be empty")
    if spec.get("amount_limit_waived") is not True and not 0 < float(spec.get("spend_cap", 0)) <= 200:
        raise ValueError("each R arm requires an explicit cap in (0,200] USD")
    if spec.get("seed", 73418) == source.get("seed", 73418):
        raise ValueError("R requires new unseen common task input")
    out.mkdir(parents=True, exist_ok=True)
    # Freeze the source references; source runtime identity remains hash-bound.
    evidence_dir = out / "source-evidence"
    evidence_dir.mkdir()
    for role, ref in package["evidence"].items():
        target = evidence_dir / (role + "-" + Path(ref["path"]).name)
        shutil.copyfile(ref["path"], target)
        ref["original_path"] = ref["path"]
        ref["frozen_path"] = str(target)
    package_path = out / "revision-package.json"
    package_path.write_text(json.dumps(package, indent=2), encoding="utf-8")
    schedule = []
    common_assets = None
    for arm in ("R1", "R2"):
        run_id = "run-" + hashlib.sha256((out.name + arm).encode()).hexdigest()[:12]
        child = {k: v for k, v in spec.items() if k not in ("revision_package",)}
        child.update(mode=arm, batch_id=run_id, order=[run_id],
                     units=min(int(spec.get("units", 4)), 4),
                     max_model_calls=min(int(spec.get("max_model_calls", 12)), 12),
                     max_wall_seconds=min(int(spec.get("max_wall_seconds", 300)), 300),
                     initial_components=package["versions"][arm]["components"],
                     revision_protocol={"package_path": str(package_path), "package_sha256": sha(package_path),
                                        "arm": arm, "boundary": package["boundary"],
                                        "claim": "full dependency package effect; common-material reconstruction, not a process fork"})
        child_spec = out / (arm + "-spec.json")
        child_spec.write_text(json.dumps(child, indent=2), encoding="utf-8")
        manifest = prepare(child_spec, out / arm)
        assets = {k: v for k, v in manifest["assets_files"].items() if k != "manifest.json"}
        if common_assets is not None and assets != common_assets:
            raise ValueError("R arms do not have identical frozen task assets")
        common_assets = assets
        path = out / arm / "manifest.json"
        schedule.append({"arm": arm, "run_id": run_id, "manifest": str(path), "manifest_sha256": sha(path)})
    batch = {"schema": "v015-revision-batch-v1", "mode": "R", "schedule": schedule,
             "package_sha256": sha(package_path), "real_run_authorized": spec.get("real_run_authorized", False),
             "boundary": package["boundary"], "semantic_verdict": "unknown",
             "source_X2": "not inferred or backfilled by this experiment"}
    (out / "batch.json").write_text(json.dumps(batch, indent=2), encoding="utf-8")
    return batch


def validate_child(manifest):
    protocol = manifest.get("revision_protocol", {})
    path = Path(protocol.get("package_path", ""))
    if not path.is_file() or sha(path) != protocol.get("package_sha256"):
        raise ValueError("revision package missing or changed")
    package = load(path)
    validate_package(package)
    arm = manifest.get("mode")
    if arm not in ("R1", "R2") or protocol.get("arm") != arm:
        raise ValueError("invalid revision arm")
    if manifest.get("initial_components") != package["versions"][arm]["components"]:
        raise ValueError("revision activation does not match reviewed version")
    if protocol.get("boundary") != package["boundary"]:
        raise ValueError("revision state boundary changed")
    for ref in package["evidence"].values():
        if sha(ref["frozen_path"]) != ref["sha256"]:
            raise ValueError("frozen revision evidence changed")


def run_revision(path: Path):
    from tools.v015_experiment import verify_manifest, paid_admission
    batch = load(path)
    if batch.get("schema") != "v015-revision-batch-v1" or batch.get("real_run_authorized") is not True:
        raise ValueError("qualified R batch execution is not authorized")
    if sha(path.parent / "revision-package.json") != batch["package_sha256"]:
        raise ValueError("revision package changed")
    if [e["arm"] for e in batch["schedule"]] != ["R1", "R2"]:
        raise ValueError("revision schedule changed")
    common = None
    for entry in batch["schedule"]:
        child_path = Path(entry["manifest"])
        if sha(child_path) != entry["manifest_sha256"]:
            raise ValueError("revision manifest changed")
        manifest = verify_manifest(child_path)
        shared = {key: manifest.get(key) for key in ("model", "endpoint", "sampling", "pricing", "spend_cap",
                  "amount_limit_waived", "stop_rules", "runtime_files", "environment", "source_tree_digest",
                  "scorer_digest", "prompt_digest", "tool_hashes", "seed", "tier")}
        shared["assets"] = {k: v for k, v in manifest["assets_files"].items() if k != "manifest.json"}
        if common is not None and shared != common:
            raise ValueError("revision arms differ outside reviewed dependency packages")
        common = shared
        paid_admission(manifest)
    for entry in batch["schedule"]:
        child_path = Path(entry["manifest"])
        manifest = verify_manifest(child_path)
        subprocess.run([sys.executable, str(Path(manifest["source_root"]) / "tools/v015_experiment.py"), "run", "--manifest", str(child_path)], check=True)


def audit_revision(path: Path, out: Path):
    batch = load(path)
    rows = []
    for entry in batch["schedule"]:
        root = Path(entry["manifest"]).parent / "runs" / entry["run_id"]
        meta = load(root / "run_meta.json") if (root / "run_meta.json").exists() else {}
        cost = load(root / "cost.json") if (root / "cost.json").exists() else {}
        package = load(path.parent / "revision-package.json")
        initial_path = root / "harness_pi/initialization.json"
        actual = load(initial_path) if initial_path.exists() else []
        expected = package["versions"][entry["arm"]]["components"]
        published = [r.get("component") for r in actual]
        # Readback payload is retained for independent version/activation review.
        rows.append({"arm": entry["arm"], "status": meta.get("status", "not_run"), "cost": cost,
                     "publication_package_matches": published[1:] == expected if actual else None,
                     "active_readback": actual, "active_version_verdict": "requires_independent_review",
                     "initialization_ref": str(root / "harness_pi/initialization.json"),
                     "quality_ref": str(root / "final-scores.jsonl"), "semantic_verdict": "unknown"})
    out.parent.mkdir(parents=True, exist_ok=True)
    report = {"boundary": batch["boundary"], "arms": rows, "source_X2": "not inferred",
              "claim": "local full-package reconstruction only; actual activation/action require independent review"}
    out.write_text(json.dumps(report, indent=2), encoding="utf-8")
    return report


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    prep = commands.add_parser("prepare"); prep.add_argument("--spec", type=Path, required=True); prep.add_argument("--out", type=Path, required=True)
    run = commands.add_parser("run"); run.add_argument("--batch", type=Path, required=True)
    audit = commands.add_parser("audit"); audit.add_argument("--batch", type=Path, required=True); audit.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    if args.command == "prepare": prepare_revision(args.spec.resolve(), args.out.resolve())
    elif args.command == "run": run_revision(args.batch.resolve())
    else: audit_revision(args.batch.resolve(), args.out.resolve())
