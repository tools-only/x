"""Public-only reflected scorer using the standalone safe evaluator."""
from pathlib import Path

def local_component(public_root:Path,workspace:Path):
    """Same pure public evaluator callable natively and through Workflow."""
    body = """def sr_evaluate(args):
    import json, sys
    from pathlib import Path
    root = Path("task_files").resolve()
    sys.path.insert(0, str(root / "_evaluation"))
    from public_eval import score_public, fit_constants
    current = json.loads(Path("current.json").read_text())
    iid = str(args.get("instance_id", current["instance_id"]))
    instance = (root / iid).resolve()
    if instance.parent != root.resolve() or not instance.is_dir():
        return {"ok": False, "error": "unknown public instance"}
    if args.get("operation", "score") == "fit":
        return fit_constants(instance, args["expression"], args.get("initial", {}))
    return score_public(instance, args["expression"], args.get("parameters"), args.get("split", "validation"))
"""
    return {"op":"define","kind":"tool","name":"sr_evaluate","summary":"Public evaluator; args instance_id (default current), operation score|fit, expression, parameters or initial, split train|validation. fit uses train only. Hidden scoring unavailable.","body":body}
