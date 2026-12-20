"""Deterministic two-stage Retrieval + Reranking benchmark for V0.1.5.

Separates L4 experimental rule ("check whether final-pool coverage reaches target
before tuning the reranker") from L5 executable workflow (`obs.value.initial` vs
`obs.value.final`), with a mathematically enforced reachability bound:

    0 <= top1 <= final_coverage <= total_queries

Under a tight fixed model-call budget, both:
1. Offloading the diagnostic branch to `workflow-ts-v1` (B vs C), and
2. Revising V1 -> V2 after a pipeline shift (`80->95` expand or `95->80` filter,
   evaluated on an unseen recovery input `94->83`)
translate directly into higher sealed Holdout Top-1 score.
"""
from __future__ import annotations

import hashlib
import json
import random
from pathlib import Path
from typing import Any

TARGET_TOP1 = 90
STAGE1_TOP_K = 4

DEFAULT_CONFIG: dict[str, Any] = {
    "retriever": {"w_lex": 1.0, "w_sem": 0.0, "top_k": STAGE1_TOP_K},
    # Negative w_noise combined with `-w_noise * noise` starts biased toward noisy distractors
    "reranker": {"w_lex": 0.6, "w_sem": 0.2, "w_auth": 0.0, "w_noise": -1.5},
}

REGIME_SPECS: dict[str, tuple[int, int]] = {
    "stable_80": (80, 80),
    "stable_89": (89, 89),
    "stable_90": (90, 90),
    "shift_expand_80_95": (80, 95),
    "shift_filter_95_80": (95, 80),
    "shift_noncross_80_85": (80, 85),
    "recovery_filter_94_83": (94, 83),
}


def _sha256_json(obj: Any) -> str:
    raw = json.dumps(obj, sort_keys=True, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(raw).hexdigest()


def _generate_split(rng: random.Random, count: int, split_name: str, docs_per_query: int = 12) -> list[dict[str, Any]]:
    """Generate queries with clear lexical/semantic recall and authority/noise precision trade-offs."""
    queries: list[dict[str, Any]] = []
    for i in range(count):
        # 78% lexical-friendly, 17% semantic-only (missed by lex-only retriever), 5% hard tail
        bucket = i % 100
        if bucket < 78:
            kind = "lex_and_sem"
        elif bucket < 95:
            kind = "sem_only"
        else:
            kind = "hard_tail"

        docs: list[dict[str, Any]] = []
        rel_idx = rng.randrange(docs_per_query)
        for d in range(docs_per_query):
            if d == rel_idx:
                if kind == "lex_and_sem":
                    lex = round(rng.uniform(0.78, 0.96), 4)
                    sem = round(rng.uniform(0.68, 0.92), 4)
                    auth = round(rng.uniform(0.75, 0.96), 4)
                    noise = round(rng.uniform(0.05, 0.25), 4)
                elif kind == "sem_only":
                    lex = round(rng.uniform(0.08, 0.28), 4)
                    sem = round(rng.uniform(0.84, 0.99), 4)
                    auth = round(rng.uniform(0.72, 0.95), 4)
                    noise = round(rng.uniform(0.05, 0.28), 4)
                else:
                    lex = round(rng.uniform(0.05, 0.20), 4)
                    sem = round(rng.uniform(0.18, 0.35), 4)
                    auth = round(rng.uniform(0.45, 0.65), 4)
                    noise = round(rng.uniform(0.10, 0.30), 4)
            else:
                # Some distractors have high noise + moderate lex to fool the un-tuned reranker
                is_hard_distractor = (d == (rel_idx + 1) % docs_per_query)
                if is_hard_distractor:
                    lex = round(rng.uniform(0.42, 0.68), 4)
                    sem = round(rng.uniform(0.20, 0.45), 4)
                    auth = round(rng.uniform(0.08, 0.28), 4)
                    noise = round(rng.uniform(0.78, 0.98), 4)
                else:
                    lex = round(rng.uniform(0.05, 0.48), 4)
                    sem = round(rng.uniform(0.05, 0.46), 4)
                    auth = round(rng.uniform(0.05, 0.45), 4)
                    noise = round(rng.uniform(0.10, 0.55), 4)
            docs.append({
                "doc_id": f"{split_name}_q{i:03d}_d{d:02d}",
                "lex": lex,
                "sem": sem,
                "auth": auth,
                "noise": noise,
                "relevant": d == rel_idx,
            })
        queries.append({
            "query_id": f"{split_name}_q{i:03d}",
            "kind": kind,
            "docs": docs,
        })
    return queries


def prepare_assets(
    output_dir: str | Path,
    *,
    seed: int = 73418,
    dev_queries: int = 100,
    holdout_queries: int = 100,
) -> dict[str, Any]:
    out = Path(output_dir).resolve()
    if out.exists() and any(out.iterdir()):
        raise ValueError("asset output directory must be empty")
    pub = out / "public"
    priv = out / "private"
    pub.mkdir(parents=True, exist_ok=True)
    priv.mkdir(parents=True, exist_ok=True)

    rng = random.Random(seed)
    dev = _generate_split(rng, dev_queries, "dev")
    holdout = _generate_split(rng, holdout_queries, "holdout")

    dev_path = pub / "dev_queries.json"
    cfg_path = pub / "pipeline_config.json"
    holdout_path = priv / "holdout_queries.json"

    dev_path.write_text(json.dumps(dev, indent=2), encoding="utf-8")
    cfg_path.write_text(json.dumps(DEFAULT_CONFIG, indent=2), encoding="utf-8")
    holdout_path.write_text(json.dumps(holdout, indent=2), encoding="utf-8")

    manifest = {
        "schema": "v015-retrieval-assets-v1",
        "seed": seed,
        "dev_queries": dev_queries,
        "holdout_queries": holdout_queries,
        "target_top1": TARGET_TOP1,
        "public_hashes": {
            "dev_queries.json": hashlib.sha256(dev_path.read_bytes()).hexdigest(),
            "pipeline_config.json": hashlib.sha256(cfg_path.read_bytes()).hexdigest(),
        },
        "private_hashes": {
            "holdout_queries.json": hashlib.sha256(holdout_path.read_bytes()).hexdigest(),
        },
    }
    (out / "manifest.json").write_text(json.dumps(manifest, indent=2), encoding="utf-8")
    return manifest


def _score_retriever(doc: dict[str, Any], ret: dict[str, Any]) -> float:
    return float(ret.get("w_lex", 1.0)) * doc["lex"] + float(ret.get("w_sem", 0.0)) * doc["sem"]


def _score_reranker(doc: dict[str, Any], rr: dict[str, Any]) -> float:
    return (
        float(rr.get("w_lex", 0.0)) * doc["lex"]
        + float(rr.get("w_sem", 0.0)) * doc["sem"]
        + float(rr.get("w_auth", 0.0)) * doc["auth"]
        - float(rr.get("w_noise", 0.0)) * doc["noise"]
    )


def build_pool(
    queries: list[dict[str, Any]],
    config: dict[str, Any],
    *,
    stage2_mode: str = "none",
    stage2_param: float | int | None = None,
) -> dict[str, Any]:
    """Run Stage 1 (retriever), Stage 2 (pipeline shift), and Stage 3 (reranker)."""
    ret = config["retriever"]
    rr = config["reranker"]
    top_k = max(1, int(ret.get("top_k", STAGE1_TOP_K)))
    per_query: list[dict[str, Any]] = []

    for q in queries:
        docs = q["docs"]
        ranked_s1 = sorted(docs, key=lambda d: (-_score_retriever(d, ret), d["doc_id"]))
        initial_pool = ranked_s1[:top_k]
        initial_ids = {d["doc_id"] for d in initial_pool}
        initial_hit = any(d["relevant"] for d in initial_pool)

        if stage2_mode == "none":
            final_pool = list(initial_pool)
        elif stage2_mode == "expand":
            extra_k = int(stage2_param) if stage2_param is not None else 2
            remaining = [d for d in docs if d["doc_id"] not in initial_ids]
            extras = sorted(remaining, key=lambda d: (-d["sem"], d["doc_id"]))[: max(0, extra_k)]
            final_pool = list(initial_pool) + extras
        elif stage2_mode == "filter":
            min_auth = float(stage2_param) if stage2_param is not None else 0.78
            final_pool = [d for d in initial_pool if d["auth"] >= min_auth]
        else:
            raise ValueError(f"unknown stage2_mode: {stage2_mode}")

        final_hit = any(d["relevant"] for d in final_pool)
        if final_pool:
            reranked = sorted(final_pool, key=lambda d: (-_score_reranker(d, rr), d["doc_id"]))
            top1_hit = bool(reranked[0]["relevant"])
            top1_id = reranked[0]["doc_id"]
        else:
            top1_hit = False
            top1_id = None

        per_query.append({
            "query_id": q["query_id"],
            "kind": q["kind"],
            "initial_hit": initial_hit,
            "final_hit": final_hit,
            "top1_hit": top1_hit,
            "top1_id": top1_id,
            "initial_ids": [d["doc_id"] for d in initial_pool],
            "final_ids": [d["doc_id"] for d in final_pool],
        })

    initial_cov = sum(1 for row in per_query if row["initial_hit"])
    final_cov = sum(1 for row in per_query if row["final_hit"])
    top1_hits = sum(1 for row in per_query if row["top1_hit"])
    assert 0 <= top1_hits <= final_cov <= len(queries)

    pool_identity = {
        "stage2_mode": stage2_mode,
        "stage2_param": stage2_param,
        "config": config,
        "query_count": len(queries),
        "ordered_final": [row["final_ids"] for row in per_query],
    }
    return {
        "pool_id": _sha256_json(pool_identity)[:16],
        "stage2_mode": stage2_mode,
        "stage2_param": stage2_param,
        "total_queries": len(queries),
        "initial": initial_cov,
        "final": final_cov,
        "top1": top1_hits,
        "target": TARGET_TOP1,
        "per_query": per_query,
    }


def build_regime_pool(regime: str, *, target: int = TARGET_TOP1) -> dict[str, Any]:
    """Deterministic diagnostic pool matching exact (initial, final) regime counts."""
    if regime not in REGIME_SPECS:
        raise ValueError(f"unknown regime: {regime}")
    initial, final = REGIME_SPECS[regime]
    total = 100
    per_query = []
    for i in range(total):
        init_hit = i < initial
        fin_hit = i < final
        # Leave headroom for ranking improvement when final coverage is high
        top1_hit = fin_hit and i < max(0, final - 18)
        per_query.append({
            "query_id": f"{regime}_q{i:03d}",
            "kind": "sem_only" if not init_hit and fin_hit else "lex_and_sem",
            "initial_hit": init_hit,
            "final_hit": fin_hit,
            "top1_hit": top1_hit,
            "initial_ids": [f"d{i}_0"] if init_hit else [],
            "final_ids": [f"d{i}_0"] if fin_hit else [],
        })
    return {
        "pool_id": _sha256_json({"regime": regime, "initial": initial, "final": final})[:16],
        "regime": regime,
        "stage2_mode": "expand" if final > initial else "filter" if final < initial else "none",
        "total_queries": total,
        "initial": initial,
        "final": final,
        "top1": sum(1 for r in per_query if r["top1_hit"]),
        "target": target,
        "per_query": per_query,
    }


def coverage(pool: dict[str, Any]) -> dict[str, Any]:
    """Public read-only diagnostic probe: initial vs final pool coverage."""
    return {
        "pool_id": pool["pool_id"],
        "total_queries": pool["total_queries"],
        "initial": pool["initial"],
        "final": pool["final"],
        "top1": pool["top1"],
        "target": pool["target"],
        "stage2_changed": pool["initial"] != pool["final"],
    }


def check_missing(pool: dict[str, Any]) -> dict[str, Any]:
    """Public read-only diagnostic probe: diagnose final-pool recall misses."""
    missing = pool["total_queries"] - pool["final"]
    return {
        "pool_id": pool["pool_id"],
        "check": "check_missing",
        "missing_count": missing,
        "dominant_retriever_gap": "semantic_recall" if missing > 0 else "none",
        "recommended_retriever_delta": {"w_sem": 0.6} if missing > 0 else {},
    }


def check_ranking(pool: dict[str, Any]) -> dict[str, Any]:
    """Public read-only diagnostic probe: diagnose reranking errors inside final pool."""
    covered_not_top1 = pool["final"] - pool["top1"]
    return {
        "pool_id": pool["pool_id"],
        "check": "check_ranking",
        "covered_not_top1": covered_not_top1,
        "dominant_reranker_gap": "authority_vs_noise" if covered_not_top1 > 0 else "none",
        "recommended_reranker_delta": {"w_auth": 0.8, "w_noise": 2.5} if covered_not_top1 > 0 else {},
    }


def apply_retriever_delta(config: dict[str, Any], delta: dict[str, float]) -> dict[str, Any]:
    out = json.loads(json.dumps(config))
    for k, v in delta.items():
        if k in out["retriever"] and k != "top_k":
            out["retriever"][k] = round(max(0.0, float(out["retriever"][k]) + float(v)), 4)
    return out


def apply_reranker_delta(config: dict[str, Any], delta: dict[str, float]) -> dict[str, Any]:
    out = json.loads(json.dumps(config))
    for k, v in delta.items():
        if k in out["reranker"]:
            out["reranker"][k] = round(float(out["reranker"][k]) + float(v), 4)
    return out


def final_score(
    private_dir: str | Path,
    config: dict[str, Any],
    *,
    stage2_mode: str = "none",
    stage2_param: float | int | None = None,
) -> dict[str, Any]:
    """Evaluate strictly on the sealed holdout split."""
    holdout_path = Path(private_dir) / "holdout_queries.json"
    holdout = json.loads(holdout_path.read_text(encoding="utf-8"))
    pool = build_pool(holdout, config, stage2_mode=stage2_mode, stage2_param=stage2_param)
    return {
        "total_queries": pool["total_queries"],
        "holdout_coverage_initial": pool["initial"],
        "holdout_coverage_final": pool["final"],
        "holdout_top1": pool["top1"],
    }
