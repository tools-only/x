"""Extractive public context; canonical documents and history remain recoverable."""
from __future__ import annotations

import json
from pathlib import Path
import re
from typing import Any


def prepare_task_context(primary: Path, agent_files: list[Path], constraints: str) -> tuple[str, str, dict[str, str]]:
    files = list(dict.fromkeys(path.resolve() for path in [primary, *agent_files]
                               if path.is_file() and path.suffix.lower() in (".md", ".txt")))
    available = {str(path).casefold() for path in files}
    sources: dict[str, str] = {}
    selected: list[str] = []
    normalized = set()
    constraint_text = " ".join(constraints.split())
    for path in files:
        body = path.read_text(encoding="utf-8-sig")
        name = "task/" + path.relative_to(primary.resolve().parent).as_posix()
        sources[name] = body
        base = re.sub(r"[._-][a-z]{2}(?:[-_](?:[a-z]{2}|[a-z]{4}))?$", "", path.stem, flags=re.I)
        if base != path.stem and str(path.with_stem(base)).casefold() in available:
            continue
        text = " ".join(body.split())
        if not text or text in normalized or path != primary.resolve() and constraint_text and text in constraint_text:
            continue
        normalized.add(text)
        selected.append(name)
    if constraints and constraint_text not in normalized:
        sources["task/constraints"] = constraints
        selected.append("task/constraints")
    index = ", ".join(selected)
    full = "\n\n".join(f"[{name}]\n{sources[name]}" for name in selected)
    if len(full) > 24000:
        full = full[:23000] + "\n[Document excerpt; read_context retrieves full public sources.]\n" + index[:800]

    primary_text = sources.get(f"task/{primary.name}", "")
    headings = list(re.finditer(r"(?m)^#{1,3}\s+.+$", primary_text))
    extracts = [constraints] if constraints else []
    for position, heading in enumerate(headings):
        if re.search(r"goal|objective|interface|contract|constraint|requirement|submission|input|output|目标|接口|约束|要求|输入|输出",
                     heading.group(), re.I):
            end = headings[position + 1].start() if position + 1 < len(headings) else len(primary_text)
            extracts.append(primary_text[heading.start():end].strip())
    if not extracts:
        extracts = [primary_text or full]
    names = []
    for name in selected:
        if len(", ".join([*names, name])) > 600:
            break
        names.append(name)
    footer = "\nSources: " + ", ".join(names) + "\nread_context(name,offset) returns full text; omit name to list sources."
    prefix = "Extractive task header; omitted details remain available through read_context.\n"
    budget = max(0, 3000 - len(prefix) - len(footer) - 2 * len(extracts))
    share = max(1, budget // len(extracts))
    review = prefix + "\n\n".join(text[:share] for text in extracts) + footer
    return full, review[:3000], sources


def compact_history(path: Path, latest_iteration: int | None = None, max_chars: int = 8000) -> str:
    if not path.is_file():
        return ""
    rows: list[dict[str, Any]] = []
    best: list[int] = []
    for line in path.read_text(encoding="utf-8").splitlines():
        event = json.loads(line)
        if event.get("candidate"):
            row = {"iter": event["iteration"], "candidate": Path(event["candidate"]).name,
                   "valid": event.get("valid"), "score": event.get("score"), "best": event.get("best_score"),
                   "metrics": {key: value for key, value in event.get("metrics", {}).items()
                               if key not in ("valid", "combined_score")},
                   "ref": f"history/{event['iteration']}"}
            if event.get("improved"):
                best.append(len(rows))
            if event.get("paired", {}).get("relative_score") is not None:
                row["relative_score"] = event["paired"]["relative_score"]
            if event["iteration"] != latest_iteration:
                if event.get("decision"):
                    row["decision"] = event["decision"][:200]
                if event.get("validation_diagnostic"):
                    row["diagnostic"] = event["validation_diagnostic"][:1000]
            if event.get("components_used"):
                row["used"] = event["components_used"]
            rows.append(row)
        elif event.get("kind") == "harness_evolution":
            rows.append({"kind": "review", "after": event.get("after_iteration"),
                         "applied": event.get("applied", []),
                         "ref": f"review/{event['review_id']}" if event.get("review_id") else None})
        elif event.get("kind") in ("model_failure", "protocol_failure"):
            rows.append({"kind": "failure", "iter": event.get("iteration"),
                         "op": event.get("operation"), "diagnostic": str(event.get("error", ""))[-500:]})
    encoded = [json.dumps(row, ensure_ascii=False) for row in rows]
    candidates = [i for i, row in enumerate(rows) if "candidate" in row]
    failures = [i for i, row in enumerate(rows) if row.get("valid") is False or row.get("kind") == "failure"]
    priority = [*(candidates[-1:]), *(failures[-1:]), *best[-1:], *(candidates[:1]), *range(len(rows) - 1, -1, -1)]
    selected: set[int] = set()
    size = 0
    for i in priority:
        if i not in selected and size + len(encoded[i]) + bool(selected) <= max_chars:
            selected.add(i)
            size += len(encoded[i]) + (len(selected) > 1)
    return "\n".join(encoded[i] for i in sorted(selected))


def component_feedback(path: Path, after_iteration: int, max_chars: int = 3500) -> dict[str, Any]:
    rows = [event for line in path.read_text(encoding="utf-8").splitlines()
            if (event := json.loads(line)).get("candidate") and event["iteration"] > after_iteration]
    if not rows or not any(row.get("component_usage") or row.get("orchestration") for row in rows):
        return {}
    feedback: dict[str, Any] = {"since": after_iteration, "history_refs": [f"history/{row['iteration']}" for row in rows[-12:]],
                               "omitted": len(rows), "candidates": []}
    ordered = [rows[-1], *reversed([row for row in rows[:-1] if not row["valid"]]), *reversed(rows[:-1])]
    included: dict[int, dict[str, Any]] = {}
    for row in ordered:
        index = row["iteration"]
        if index in included:
            continue
        components = sorted(row.get("component_usage", []), key=lambda item: (not item["failures"], not item["uses"]))
        detail = {"history": f"history/{index}", "valid": row["valid"], "score": row["score"],
                  "metrics": {}, "components": [], "other_components": len(components)}
        trial = {**feedback, "candidates": [*included.values(), detail]}
        if len(json.dumps(trial, ensure_ascii=False)) > max_chars:
            continue
        included[index] = detail
        if row.get("orchestration"):
            detail["orchestration"] = {key: value for key, value in row["orchestration"].items()
                                       if key in ("source", "phase", "stage", "evolution", "next_action")}
            if len(json.dumps(trial, ensure_ascii=False)) > max_chars:
                del detail["orchestration"]
        for key, value in row.get("metrics", {}).items():
            if key in ("valid", "combined_score"):
                continue
            detail["metrics"][key] = value
            if len(json.dumps(trial, ensure_ascii=False)) > max_chars:
                del detail["metrics"][key]
        for item in components:
            detail["components"].append({**item, "version": f"{item['ref']['kind']}/{item['ref']['name']}@v{item['ref']['version']}"})
            if len(json.dumps(trial, ensure_ascii=False)) > max_chars:
                detail["components"].pop()
            else:
                detail["other_components"] -= 1
    feedback["candidates"] = [included[index] for index in sorted(included)]
    feedback["omitted"] -= len(included)
    return feedback
