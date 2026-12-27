"""Preflight API probe for RQ5 reasoning_effort / thinking verification.

Defaults to --dry-run (zero API calls). Pass --run-live to send one short
reasoning prompt per configured level and inspect usage.reasoning_tokens.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

PROBE_PROMPT = (
    "A box contains 3 red, 4 blue, and 5 green balls. "
    "Two balls are drawn without replacement. "
    "Compute the exact probability they are different colors as a reduced fraction, "
    "and briefly verify by computing the complement."
)


def _load_dotenv_keys(dotenv_path: Path | None) -> dict[str, str]:
    values: dict[str, str] = {}
    if dotenv_path is None or not dotenv_path.is_file():
        return values
    for raw_line in dotenv_path.read_text(encoding="utf-8-sig").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, val = line.split("=", 1)
        values[key.strip()] = val.strip().strip('"').strip("'")
    return values


def _extract_usage(payload: dict[str, Any]) -> dict[str, int | None]:
    usage = payload.get("usage") if isinstance(payload.get("usage"), dict) else {}
    details = usage.get("completion_tokens_details") if isinstance(usage.get("completion_tokens_details"), dict) else {}
    prompt_tokens = usage.get("prompt_tokens")
    completion_tokens = usage.get("completion_tokens")
    total_tokens = usage.get("total_tokens")
    reasoning_tokens = usage.get("reasoning_tokens", details.get("reasoning_tokens"))
    return {
        "prompt_tokens": int(prompt_tokens) if isinstance(prompt_tokens, (int, float)) else None,
        "completion_tokens": int(completion_tokens) if isinstance(completion_tokens, (int, float)) else None,
        "total_tokens": int(total_tokens) if isinstance(total_tokens, (int, float)) else None,
        "reasoning_tokens": int(reasoning_tokens) if isinstance(reasoning_tokens, (int, float)) else None,
    }


def _recommend(results: list[dict[str, Any]]) -> dict[str, Any]:
    usable = [row for row in results if row.get("ok") and row.get("usage", {}).get("reasoning_tokens") is not None]
    if len(usable) < 2:
        return {
            "status": "unverified",
            "reason": "fewer than two levels returned reasoning_tokens",
            "suggested_e0": None,
            "suggested_e1": None,
        }
    sorted_rows = sorted(usable, key=lambda row: row["usage"]["reasoning_tokens"])
    low_row, high_row = sorted_rows[0], sorted_rows[-1]
    low_r = int(low_row["usage"]["reasoning_tokens"])
    high_r = int(high_row["usage"]["reasoning_tokens"])
    distinct = high_r > low_r
    completion_includes_reasoning = all(
        (row["usage"]["completion_tokens"] or 0) >= (row["usage"]["reasoning_tokens"] or 0)
        for row in usable
    )
    return {
        "status": "ok" if distinct else "flat",
        "distinct_reasoning_levels": distinct,
        "reasoning_token_range": [low_r, high_r],
        "completion_includes_reasoning_heuristic": completion_includes_reasoning,
        "suggested_e0": low_row["level"],
        "suggested_e1": high_row["level"],
        "note": (
            "Levels show distinct reasoning_tokens; safe to lock E0/E1 for RQ5."
            if distinct
            else "reasoning_tokens did not separate levels; provider may ignore reasoning_effort or use binary thinking on/off."
        ),
    }


def _post_chat(base_url: str, api_key: str, body: dict[str, Any], timeout_s: float) -> dict[str, Any]:
    url = base_url.rstrip("/") + "/chat/completions"
    req = urllib.request.Request(
        url,
        data=json.dumps(body).encode("utf-8"),
        headers={
            "Authorization": f"Bearer {api_key}",
            "Content-Type": "application/json",
        },
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=timeout_s) as resp:
        return json.loads(resp.read().decode("utf-8"))


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--model", required=True, help="Model ID to probe.")
    parser.add_argument("--levels", default="low,medium,high", help="Comma-separated reasoning_effort levels.")
    parser.add_argument("--base-url", default=None, help="OpenAI-compatible API base URL.")
    parser.add_argument("--api-key", default=None, help="API key (prefer env var or --dotenv).")
    parser.add_argument("--dotenv", type=Path, default=None, help="Optional .env file path.")
    parser.add_argument("--max-tokens", type=int, default=2048)
    parser.add_argument("--timeout", type=float, default=60.0)
    parser.add_argument("--output", type=Path, default=None)
    parser.add_argument("--dry-run", action="store_true", help="Print probe payloads without calling API (default).")
    parser.add_argument("--run-live", action="store_true", help="Execute live API probe calls.")
    args = parser.parse_args(argv)

    levels = [part.strip() for part in args.levels.split(",") if part.strip()]
    if not levels:
        parser.error("--levels must specify at least one level")
    if args.run_live and args.dry_run:
        parser.error("choose either --dry-run or --run-live")

    dotenv = _load_dotenv_keys(args.dotenv)
    base_url = (
        args.base_url
        or os.environ.get("OPENAI_API_BASE")
        or os.environ.get("ARC_OPENAI_API_BASE")
        or dotenv.get("OPENAI_API_BASE")
        or dotenv.get("ARC_OPENAI_API_BASE")
        or ""
    )
    api_key = (
        args.api_key
        or os.environ.get("OPENAI_API_KEY")
        or os.environ.get("ARC_OPENAI_API_KEY")
        or dotenv.get("OPENAI_API_KEY")
        or dotenv.get("ARC_OPENAI_API_KEY")
        or ""
    )

    if not args.run_live:
        plan = {
            "mode": "dry_run",
            "model": args.model,
            "base_url_configured": bool(base_url),
            "api_key_configured": bool(api_key),
            "levels": levels,
            "requests": [
                {
                    "model": args.model,
                    "reasoning_effort": level,
                    "max_tokens": args.max_tokens,
                    "messages": [{"role": "user", "content": PROBE_PROMPT}],
                }
                for level in levels
            ],
        }
        text = json.dumps(plan, indent=2, ensure_ascii=False)
        if args.output:
            args.output.parent.mkdir(parents=True, exist_ok=True)
            args.output.write_text(text, encoding="utf-8")
        print(text)
        return 0

    if not base_url or not api_key:
        parser.error("OPENAI_API_BASE and OPENAI_API_KEY are required for --run-live")

    results: list[dict[str, Any]] = []
    for level in levels:
        body = {
            "model": args.model,
            "reasoning_effort": level,
            "max_tokens": args.max_tokens,
            "messages": [{"role": "user", "content": PROBE_PROMPT}],
        }
        try:
            response = _post_chat(base_url, api_key, body, args.timeout)
            usage = _extract_usage(response)
            choice = (response.get("choices") or [{}])[0]
            results.append({
                "level": level,
                "ok": True,
                "finish_reason": choice.get("finish_reason"),
                "usage": usage,
            })
        except (urllib.error.HTTPError, urllib.error.URLError, TimeoutError, ValueError) as exc:
            results.append({
                "level": level,
                "ok": False,
                "error": f"{type(exc).__name__}: {exc}",
            })

    report = {
        "mode": "live",
        "model": args.model,
        "levels": levels,
        "results": results,
        "recommendation": _recommend(results),
    }
    text = json.dumps(report, indent=2, ensure_ascii=False)
    if args.output:
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(text, encoding="utf-8")
    print(text)
    return 0


if __name__ == "__main__":
    sys.exit(main())
