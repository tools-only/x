"""AST semantic diff and lightweight search-diversity guard."""

from __future__ import annotations

import ast
import hashlib
from pathlib import Path

CATEGORY_RULES = (
    (("sampling/", "sampler"), "sampling_runtime"),
    (("custom_ops/", "ascend", "npu_graph", "aclgraph", "triton", "attention"), "ascend_ops_graph"),
    (("sglang/srt/managers", "sglang/srt/mem_cache", "scheduler", "mem_cache", "batch"), "scheduler_batching"),
    (("vocoder", "code2wav", "streaming"), "vocoder_streaming"),
    (("qwen_tts", "talker", "code_predictor"), "talker_decode"),
    (("http", "api_server", "entrypoints"), "http_shell"),
)


def _normalized_python(path: Path) -> str:
    tree = ast.parse(path.read_text(encoding="utf-8"))
    class RemoveDocumentation(ast.NodeTransformer):
        def visit_Expr(self, node):
            if isinstance(node.value, ast.Constant) and isinstance(node.value.value, str):
                return None
            return self.generic_visit(node)

        def visit_ImportFrom(self, node):
            return None if node.module == "__future__" else node

    normalized = RemoveDocumentation().visit(tree)
    # Canonicalize bound identifiers while preserving binding/use relationships.
    # Collapsing every name to one token would hide x+y -> x+x changes.
    names = {}
    for node in ast.walk(normalized):
        if isinstance(node, ast.Name) and isinstance(node.ctx, ast.Store):
            names.setdefault(node.id, f"v{len(names)}")
        elif isinstance(node, ast.arg):
            names.setdefault(node.arg, f"v{len(names)}")
    for node in ast.walk(normalized):
        if isinstance(node, ast.Name) and node.id in names:
            node.id = names[node.id]
        elif isinstance(node, ast.arg) and node.arg in names:
            node.arg = names[node.arg]
    return ast.dump(normalized, annotate_fields=True, include_attributes=False)


def analyze_proposal_diff(pristine_or_parent_dir: str | Path, working_dir: str | Path, changed_paths: list[str]) -> dict:
    before, after = Path(pristine_or_parent_dir), Path(working_dir)
    material = []
    for rel in sorted(changed_paths):
        left_path, right_path = before / rel, after / rel
        if rel.endswith(".py"):
            left = _normalized_python(left_path) if left_path.is_file() else ""
            right = _normalized_python(right_path) if right_path.is_file() else ""
        else:
            left = hashlib.sha256(left_path.read_bytes()).hexdigest() if left_path.is_file() else ""
            right = hashlib.sha256(right_path.read_bytes()).hexdigest() if right_path.is_file() else ""
        if left != right:
            material.append((rel, left, right))
    digest = hashlib.sha256(repr(material).encode()).hexdigest() if material else ""
    joined = " ".join(p for p, _, _ in material).lower()
    category = next((category for tokens, category in CATEGORY_RULES if any(token in joined for token in tokens)), "other")
    return {"is_cosmetic_or_noop": not material, "semantic_diff_hash": digest, "category": category}


def category_is_saturated(stats: dict, category: str, model_npu_pct: float) -> bool:
    entry = stats.get(category, {})
    return bool(entry.get("saturated")) or (category == "http_shell" and int(entry.get("consecutive_no_improvement", 0)) >= 2 and model_npu_pct > 80.0)
