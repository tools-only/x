"""发布前检查：对 drafts/ 的草稿做重复、长度与关键词检查。

用法（在 content-pipeline/ 目录）::

    python scripts/check_drafts.py            # 检查全部草稿
    python scripts/check_drafts.py --id tweet-2026-12-02-001

通过的草稿打印 PASS；失败打印 FAIL 与原因，退出码 1。
本脚本只读草稿与账本，不写任何文件，不访问网络。
"""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import sys
import unicodedata
from pathlib import Path

PIPELINE_ROOT = Path(__file__).resolve().parent.parent
DRAFTS_DIR = PIPELINE_ROOT / "drafts"
LEDGER_PATH = PIPELINE_ROOT / "ledger" / "content-ledger.jsonl"
CONFIG_PATH = PIPELINE_ROOT / "config.json"


def parse_draft(path: Path) -> dict:
    """解析草稿文件：YAML 风格 front matter + 正文。"""
    text = path.read_text(encoding="utf-8-sig")
    match = re.match(r"^---\n(.*?)\n---\n(.*)$", text, re.DOTALL)
    if not match:
        raise ValueError(f"{path.name}: 缺少 front matter")
    meta = {}
    for line in match.group(1).splitlines():
        key, _, value = line.partition(":")
        meta[key.strip()] = value.strip()
    return {"meta": meta, "body": match.group(2).strip(), "path": path}


def normalized_hash(body: str) -> str:
    """规范化正文后取哈希：小写、去空白与标点，用于重复检测。"""
    normalized = "".join(
        ch for ch in unicodedata.normalize("NFKC", body).lower()
        if not unicodedata.category(ch).startswith(("P", "Z", "C"))
    )
    return hashlib.sha256(normalized.encode("utf-8")).hexdigest()


def weighted_length(body: str) -> int:
    """X 的字符计数：CJK 等宽字符按 2 计，其余按 1 计（URL 简化为原样计数）。"""
    total = 0
    for ch in body:
        total += 2 if unicodedata.east_asian_width(ch) in ("W", "F") else 1
    return total


def load_ledger_hashes() -> dict[str, str]:
    """返回账本中仍生效的 published / retired 内容哈希；作废发布不计重复。"""
    hashes: dict[str, str] = {}
    invalidated: set[str] = set()
    if not LEDGER_PATH.exists():
        return hashes
    for line in LEDGER_PATH.read_text(encoding="utf-8").splitlines():
        if not line.strip():
            continue
        event = json.loads(line)
        if event.get("event") == "publish_record_invalidated" and event.get("url"):
            invalidated.add(event["url"])
        if event.get("event") in ("published", "retired") and event.get("content_hash"):
            hashes[event["content_hash"]] = event["event"]
    if invalidated:
        for line in LEDGER_PATH.read_text(encoding="utf-8").splitlines():
            if not line.strip():
                continue
            event = json.loads(line)
            if event.get("event") == "published" and event.get("url") in invalidated:
                hashes.pop(event.get("content_hash"), None)
    return hashes


def check_draft(draft: dict, config: dict, ledger_hashes: dict[str, str],
                seen_hashes: dict[str, str]) -> list[str]:
    """返回该草稿的失败原因列表；空列表表示通过。"""
    failures = []
    body = draft["body"]
    name = draft["path"].name

    if not body:
        failures.append("正文为空")
        return failures

    length = weighted_length(body)
    limit = config["max_tweet_weighted_length"]
    if length > limit:
        failures.append(f"加权长度 {length} 超过 {limit}")

    for keyword in config["blocked_keywords"]:
        if keyword in body:
            failures.append(f"包含受限关键词「{keyword}」")

    content_hash = normalized_hash(body)
    if content_hash in ledger_hashes:
        failures.append(f"与账本中 {ledger_hashes[content_hash]} 内容重复")
    if content_hash in seen_hashes:
        failures.append(f"与本批草稿 {seen_hashes[content_hash]} 重复")
    seen_hashes[content_hash] = name

    return failures


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--id", help="只检查指定 id 的草稿")
    args = parser.parse_args()

    config = json.loads(CONFIG_PATH.read_text(encoding="utf-8"))
    ledger_hashes = load_ledger_hashes()

    paths = sorted(DRAFTS_DIR.glob("*.md"))
    if args.id:
        paths = [p for p in paths if p.stem == args.id]
        if not paths:
            print(f"未找到草稿 {args.id}", file=sys.stderr)
            return 1

    seen_hashes: dict[str, str] = {}
    failed = False
    for path in paths:
        draft = parse_draft(path)
        failures = check_draft(draft, config, ledger_hashes, seen_hashes)
        status = draft["meta"].get("status", "?")
        if failures:
            failed = True
            print(f"FAIL {path.name} (status={status}): " + "; ".join(failures))
        else:
            print(f"PASS {path.name} (status={status}, "
                  f"length={weighted_length(draft['body'])})")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
