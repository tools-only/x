"""Small, deterministic symbolic-regression environment.

This module and asset_root/private are developer/runner-only. Give the task agent
only one instance under asset_root/public. It is not a sandbox or an SR solver.
Expressions are interpreted from a bounded AST, never evaluated as Python code.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import math
from pathlib import Path
from typing import Any

import numpy as np

from .public_eval import (
    FUNCTIONS, OPERATORS, ExpressionError, parse_expression, evaluate_expression,
    score_arrays, _load_csv, score_public, fit_constants,
)

TIERS = {
    "light": {"noise": 0.0, "max_nodes": 48, "max_variables": 2},
    "standard": {"noise": 0.0, "max_nodes": 80, "max_variables": 3},
    "hard": {"noise": 0.005, "max_nodes": 96, "max_variables": 3},
    "compositional": {"noise": 0.005, "max_nodes": 96, "max_variables": 3},
}


def final_score(private_instance_dir: str | Path, expression: str,
                parameters: dict[str, float] | None = None) -> dict[str, Any]:
    directory = Path(private_instance_dir)
    meta = json.loads((directory / "private.json").read_text(encoding="utf-8"))
    return {split: score_arrays(expression, *_load_csv(directory / (split + ".csv")),
                                parameters, meta["max_nodes"]) for split in ("iid", "ood")}


def prepare_assets(output_dir: str | Path, seed: int = 73418, count: int = 8,
                   tier: str = "standard") -> dict[str, Any]:
    if tier not in TIERS or isinstance(seed, bool) or not isinstance(seed, int) or not 1 <= count <= 24:
        raise ValueError("invalid seed, count or tier")
    root = Path(output_dir).resolve()
    if root.exists() and any(root.iterdir()):
        raise ValueError("asset output directory must be empty")
    config = TIERS[tier]
    public = root / "public"
    private = root / "private"
    public.mkdir(parents=True, exist_ok=True)
    private.mkdir()
    entries = []
    for index in range(count):
        rng = np.random.default_rng(np.random.SeedSequence([seed, index]))
        a, b, c = np.round(rng.uniform(0.35, 1.85, 3), 3)
        templates = [
            (2, f"{a}*x0*x1+{b}*x0", (-2.0, 2.0)),
            (2, f"{a}*sin({b}*x0)+{c}*x1**2", (-2.0, 2.0)),
            (2, f"{a}*x0/(1+{b}*x1**2)", (-2.0, 2.0)),
            (3, f"{a}*x0*x1+{b}*sin(x2)", (-2.0, 2.0)),
            (2, f"{a}*exp(-{b}*x0**2)+{c}*x1", (-2.0, 2.0)),
            (2, f"{a}*log(x0)+{b}*sqrt(x1)", (0.25, 2.0)),
            (3, f"{a}*x0+{b}*x1*x2", (-2.0, 2.0)),
            (2, f"{a}*cos(x0*x1)+{b}*x1", (-2.0, 2.0)),
        ]
        if tier == "compositional":
            templates = [
                (3, f"{a}*sin({b}*x0*x1)+{c}*x2", (-2.0, 2.0)),
                (3, f"{a}*exp(-{b}*(x0-x1)**2)+{c}*x2", (-2.0, 2.0)),
                (3, f"{a}*x0/(1+{b}*(x1+x2)**2)", (-2.0, 2.0)),
                (3, f"{a}*log(1+(x0+{b}*x1)**2)+{c}*x2", (-2.0, 2.0)),
                (2, f"{a}*sin({b}*x0)/(1+{c}*x1**2)", (-2.0, 2.0)),
                (3, f"{a}*cos({b}*x0*x1)+{c}*sin(x2)", (-2.0, 2.0)),
            ]
        available = [item for item in templates if item[0] <= config["max_variables"]]
        dimensions, truth, domain = available[index % len(available)]
        opaque_id = hashlib.sha256(f"v015-sr:{seed}:{index}".encode()).hexdigest()[:16]
        pub = public / opaque_id
        priv = private / opaque_id
        pub.mkdir()
        priv.mkdir()
        hashes = {}
        target_variance = None
        for split, points, destination in (("train", 512, pub), ("validation", 256, pub),
                                            ("iid", 4096, priv), ("ood", 4096, priv)):
            lo, hi = domain
            if split == "ood":
                span = hi - lo
                lo, hi = (lo * 0.8 if lo > 0 else lo - 0.2 * span), hi + 0.2 * span
            x = rng.uniform(lo, hi, size=(points, dimensions))
            y, _ = evaluate_expression(truth, x, max_nodes=config["max_nodes"])
            if target_variance is None:
                target_variance = float(np.var(y))
            if config["noise"]:
                y = y + rng.normal(0, config["noise"] * math.sqrt(target_variance), points)
            assert np.isfinite(y).all()
            path = destination / (split + ".csv")
            np.savetxt(path, np.column_stack([x, y]), delimiter=",", comments="",
                       header=",".join([f"x{i}" for i in range(dimensions)] + ["y"]))
            hashes[split] = hashlib.sha256(path.read_bytes()).hexdigest()
        public_meta = {"schema": "v015-sr-public-v1", "id": opaque_id, "dimensions": dimensions,
                       "variables": [f"x{i}" for i in range(dimensions)], "domain": [list(domain)] * dimensions,
                       "files": {"train": "train.csv", "validation": "validation.csv"},
                       "operators": ["+", "-", "*", "/", "**", *FUNCTIONS],
                       "power_exponents": [-4, 4], "parameter_names": ["p0", "p1", "p2", "p3"],
                       "max_nodes": config["max_nodes"], "noise_relative_std": config["noise"],
                       "objective": "Minimize validation NMSE; report expression node count separately.",
                       "submission": {"expression": "a whitelist expression", "parameters": {}}}
        for name in ("input.json", "task.json"):
            (pub / name).write_text(json.dumps(public_meta, indent=2), encoding="utf-8")
        private_meta = {"truth": truth, "seed": seed, "index": index, "tier": tier,
                        "max_nodes": config["max_nodes"], "split_hashes": hashes,
                        "threshold_nmse": 1e-6 if config["noise"] == 0 else 4 * config["noise"] ** 2}
        (priv / "private.json").write_text(json.dumps(private_meta, indent=2), encoding="utf-8")
        entries.append({"id": opaque_id, "public_dir": str(pub), "private_dir": str(priv),
                        "public_hashes": {key: hashes[key] for key in ("train", "validation")}})
    manifest = {"schema": "v015-sr-assets-v1", "seed": seed, "count": count, "tier": tier,
                "public_root": str(public), "private_root": str(private), "instances": entries,
                "protocol": "custom static-data agent pilot; not an original SRBench evaluation"}
    (root / "manifest.json").write_text(json.dumps(manifest, indent=2), encoding="utf-8")
    return manifest


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    prepare = commands.add_parser("prepare")
    prepare.add_argument("--out", required=True)
    prepare.add_argument("--seed", type=int, default=73418)
    prepare.add_argument("--count", type=int, default=8)
    prepare.add_argument("--tier", choices=TIERS, default="standard")
    for name in ("score", "final", "fit"):
        command = commands.add_parser(name)
        command.add_argument("--instance", required=True)
        command.add_argument("--expression", required=True)
        command.add_argument("--parameters", default="{}")
        if name == "score":
            command.add_argument("--split", choices=("train", "validation"), default="validation")
    args = parser.parse_args()
    if args.command == "prepare":
        result = prepare_assets(args.out, args.seed, args.count, args.tier)
    elif args.command == "score":
        result = score_public(args.instance, args.expression, json.loads(args.parameters), args.split)
    elif args.command == "final":
        result = final_score(args.instance, args.expression, json.loads(args.parameters))
    else:
        result = fit_constants(args.instance, args.expression, json.loads(args.parameters))
    print(json.dumps(result, allow_nan=False))


if __name__ == "__main__":
    main()
