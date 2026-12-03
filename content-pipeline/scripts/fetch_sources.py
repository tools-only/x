"""S1 信息源追踪：抓取启用的 RSS/API 来源，列出需要 agent 研读的网页来源。

用法（在 content-pipeline/ 目录）::

    python scripts/fetch_sources.py            # 抓取近 24h 条目
    python scripts/fetch_sources.py --hours 48

单个源失败只记录错误，不中断其余源。退出码 0 表示至少一个源成功。
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import sys
import urllib.request
import xml.etree.ElementTree as ET
from pathlib import Path

PIPELINE_ROOT = Path(__file__).resolve().parent.parent
SOURCES_PATH = PIPELINE_ROOT / "sources.json"
RUNS_DIR = PIPELINE_ROOT / "runs"

USER_AGENT = "x-bot-content-pipeline/1 (daily source tracker)"


def fetch(url: str) -> bytes:
    request = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(request, timeout=30) as response:
        return response.read()


def parse_hn_algolia(raw: bytes, since: dt.datetime) -> list[dict]:
    items = []
    for hit in json.loads(raw).get("hits", []):
        created = dt.datetime.fromisoformat(hit["created_at"].replace("Z", "+00:00"))
        if created < since:
            continue
        items.append({
            "title": hit.get("title") or "",
            "url": hit.get("url") or f"https://news.ycombinator.com/item?id={hit['objectID']}",
            "published": created.isoformat(),
            "extra": f"{hit.get('points', 0)} points, {hit.get('num_comments', 0)} comments",
        })
    return items


def parse_rss(raw: bytes, since: dt.datetime) -> list[dict]:
    """解析 RSS 2.0 或 Atom，时间无法解析的条目保留（由 agent 在 S2 自行判断新旧）。"""
    root = ET.fromstring(raw)
    ns = {"atom": "http://www.w3.org/2005/Atom"}
    entries = root.findall(".//item") or root.findall(".//atom:entry", ns)
    items = []
    for entry in entries:
        title = entry.findtext("title") or entry.findtext("atom:title", namespaces=ns) or ""
        link = entry.findtext("link") or ""
        if not link:
            link_el = entry.find("atom:link", ns)
            link = link_el.get("href") if link_el is not None else ""
        date_text = (entry.findtext("pubDate")
                     or entry.findtext("atom:published", namespaces=ns)
                     or entry.findtext("atom:updated", namespaces=ns) or "")
        published = None
        for parser in (dt.datetime.fromisoformat,
                       lambda s: dt.datetime.strptime(s, "%a, %d %b %Y %H:%M:%S %z"),
                       lambda s: dt.datetime.strptime(s, "%a, %d %b %Y %H:%M:%S %Z")):
            try:
                published = parser(date_text.strip())
                break
            except ValueError:
                continue
        if published is not None:
            if published.tzinfo is None:
                published = published.replace(tzinfo=dt.timezone.utc)
            if published < since:
                continue
        items.append({
            "title": title.strip(),
            "url": link.strip(),
            "published": published.isoformat() if published else date_text.strip(),
            "extra": "",
        })
    return items


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--hours", type=int, default=24, help="只保留最近 N 小时的条目")
    args = parser.parse_args()

    sources = json.loads(SOURCES_PATH.read_text(encoding="utf-8"))
    since = dt.datetime.now(dt.timezone.utc) - dt.timedelta(hours=args.hours)
    today = dt.date.today().isoformat()
    out_dir = RUNS_DIR / today
    out_dir.mkdir(parents=True, exist_ok=True)

    all_items = []
    errors = []
    web_sources = []
    for source in sources:
        if not source["enabled"]:
            continue
        if source["type"] == "web":
            web_sources.append(source)
            continue
        try:
            raw = fetch(source["url"])
            parse = parse_hn_algolia if source["type"] == "hn_algolia" else parse_rss
            items = parse(raw, since)
        except Exception as error:
            errors.append(f"{source['name']}: {error}")
            continue
        for item in items:
            item["source"] = source["name"]
            item["source_id"] = source["id"]
        limit = source.get("max_items", 30)
        items = items[:limit]
        all_items.extend(items)
        print(f"{source['name']}: {len(items)} 条")

    jsonl_path = out_dir / "digest.jsonl"
    jsonl_path.write_text(
        "".join(json.dumps(item, ensure_ascii=False) + "\n" for item in all_items),
        encoding="utf-8")

    md_lines = [f"# Digest {today}（近 {args.hours}h，共 {len(all_items)} 条）", ""]
    if web_sources:
        md_lines.extend(["## 需 agent 研读的网页来源", ""])
        for source in web_sources:
            md_lines.append(f"- [{source['id']}] {source['name']}：{source['url']}（{source['focus']}）")
        md_lines.append("")
    for error in errors:
        md_lines.append(f"- 抓取失败：{error}")
    for item in all_items:
        md_lines.append(f"- [{item['source']}] {item['title']}")
        detail = "  " + item["url"]
        if item["extra"]:
            detail += f"（{item['extra']}）"
        md_lines.append(detail)
    (out_dir / "digest.md").write_text("\n".join(md_lines) + "\n", encoding="utf-8")

    print(f"共 {len(all_items)} 条 → {jsonl_path}")
    for error in errors:
        print(f"失败：{error}", file=sys.stderr)
    return 0 if all_items else 1


if __name__ == "__main__":
    sys.exit(main())
