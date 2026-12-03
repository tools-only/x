"""X 官方 API 发布与已发布帖子的指标回读。

配置 X_API_KEY、X_API_SECRET、X_ACCESS_TOKEN、X_ACCESS_TOKEN_SECRET
为具有读写权限的用户上下文 OAuth 1.0a 凭据。不要将凭据写入仓库。
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import hmac
import json
import os
import sys
import time
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import quote, urlsplit, parse_qsl
from uuid import uuid4

import requests
from requests.auth import AuthBase

from check_drafts import (CONFIG_PATH, DRAFTS_DIR, LEDGER_PATH,
                          check_draft, load_ledger_hashes, normalized_hash,
                          parse_draft)

ROOT = Path(__file__).resolve().parent.parent
METRICS_PATH = ROOT / "ledger" / "metrics.jsonl"
API = "https://api.x.com/2"


class OAuth1(AuthBase):
    """签署 X API 的 OAuth 1.0a 用户上下文请求。"""

    def __init__(self, key: str, secret: str, token: str, token_secret: str):
        self.key, self.secret, self.token, self.token_secret = key, secret, token, token_secret

    def __call__(self, prepared: requests.PreparedRequest) -> requests.PreparedRequest:
        params = {
            "oauth_consumer_key": self.key,
            "oauth_nonce": uuid4().hex,
            "oauth_signature_method": "HMAC-SHA1",
            "oauth_timestamp": str(int(time.time())),
            "oauth_token": self.token,
            "oauth_version": "1.0",
        }
        url = urlsplit(prepared.url)
        encode = lambda value: quote(str(value), safe="~-._")
        pairs = list(parse_qsl(url.query, keep_blank_values=True)) + list(params.items())
        normalized = "&".join(f"{encode(k)}={encode(v)}" for k, v in sorted(
            pairs, key=lambda pair: (encode(pair[0]), encode(pair[1]))))
        base_url = f"{url.scheme}://{url.netloc}{url.path}"
        base = "&".join(encode(part) for part in
                        (prepared.method.upper(), base_url, normalized))
        key = f"{encode(self.secret)}&{encode(self.token_secret)}"
        params["oauth_signature"] = base64.b64encode(hmac.new(
            key.encode(), base.encode(), hashlib.sha1).digest()).decode()
        prepared.headers["Authorization"] = "OAuth " + ", ".join(
            f'{encode(k)}="{encode(v)}"' for k, v in sorted(params.items()))
        return prepared


def events() -> list[dict]:
    return [json.loads(line) for line in LEDGER_PATH.read_text(encoding="utf-8").splitlines()
            if line.strip()]


def append_event(path: Path, event: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a", encoding="utf-8") as output:
        output.write(json.dumps(event, ensure_ascii=False) + "\n")
        output.flush()
        os.fsync(output.fileno())


def auth() -> OAuth1:
    names = ("X_API_KEY", "X_API_SECRET", "X_ACCESS_TOKEN", "X_ACCESS_TOKEN_SECRET")
    missing = [name for name in names if not os.getenv(name)]
    if missing:
        raise ValueError("缺少 X 官方 API 用户授权环境变量: " + ", ".join(missing))
    return OAuth1(*(os.environ[name] for name in names))


def request(method: str, endpoint: str, credentials: OAuth1, **kwargs) -> dict:
    response = requests.request(method, API + endpoint, auth=credentials,
                                timeout=25, **kwargs)
    response.raise_for_status()
    return response.json()


def publish(draft_id: str, credentials: OAuth1) -> None:
    config = json.loads(CONFIG_PATH.read_text(encoding="utf-8"))
    if not config["publishing"]["enabled"]:
        raise ValueError("publishing.enabled=false，发布已关闭")
    path = DRAFTS_DIR / f"{draft_id}.md"
    if not path.is_file() or path.stem != draft_id:
        raise ValueError("草稿 ID 无效或不存在")
    draft = parse_draft(path)
    if draft["meta"].get("id") != draft_id:
        raise ValueError("草稿文件与元数据 ID 不一致")
    if draft["meta"].get("status") != "reviewed":
        raise ValueError("仅可发布 reviewed 草稿")
    prior = events()
    if any(event["id"] == draft_id and event["event"] in ("publishing", "published")
           for event in prior):
        raise ValueError("已有发布尝试或成功记录，请核对 X 后再处理")
    failures = check_draft(draft, config, load_ledger_hashes(), {})
    if failures:
        raise ValueError("发布检查未通过: " + "; ".join(failures))
    digest = normalized_hash(draft["body"])
    if not any(event["id"] == draft_id and event["event"] == "reviewed"
               and event.get("content_hash") == digest for event in prior):
        raise ValueError("当前正文与已审核版本不一致")

    account = request("GET", "/users/me", credentials)["data"]
    expected = config["publishing"].get("account_id")
    if not expected:
        raise ValueError("请先在 config.json 设置目标 X account_id")
    if account["id"] != expected:
        raise ValueError("X 授权账号与配置的 account_id 不一致")

    # 在网络请求前落盘。超时或进程退出后须人工核对结果，避免重试重复发布。
    append_event(LEDGER_PATH, {"event": "publishing", "id": draft_id,
                               "actor_origin": "agent", "content_hash": digest,
                               "at": datetime.now(timezone.utc).isoformat()})
    result = request("POST", "/tweets", credentials, json={"text": draft["body"]})["data"]
    tweet_id = result["id"]
    append_event(LEDGER_PATH, {"event": "published", "id": draft_id,
                               "actor_origin": "agent", "content_hash": digest,
                               "tweet_id": tweet_id, "account_id": account["id"],
                               "url": f"https://x.com/{account['username']}/status/{tweet_id}",
                               "at": datetime.now(timezone.utc).isoformat()})
    path.write_text(path.read_text(encoding="utf-8").replace(
        "status: reviewed\n", "status: published\n", 1), encoding="utf-8")
    print(f"已发布 https://x.com/{account['username']}/status/{tweet_id}")


def collect_metrics(credentials: OAuth1) -> None:
    published = [event for event in events() if event["event"] == "published"]
    for event in published:
        if "tweet_id" not in event:
            continue
        result = request("GET", f"/tweets/{event['tweet_id']}", credentials,
                         params={"tweet.fields": "public_metrics,non_public_metrics"})["data"]
        public = result.get("public_metrics", {})
        private = result.get("non_public_metrics", {})
        append_event(METRICS_PATH, {
            "id": event["id"], "tweet_id": event["tweet_id"],
            "at": datetime.now(timezone.utc).isoformat(),
            "likes": public.get("like_count"), "replies": public.get("reply_count"),
            "reposts": public.get("retweet_count"),
            "impressions": private.get("impression_count"),
        })
        print(f"已采集 {event['tweet_id']} 指标")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("identity")
    sub.add_parser("metrics")
    sub.add_parser("publish").add_argument("draft_id")
    args = parser.parse_args()
    try:
        credentials = auth()
        if args.command == "identity":
            account = request("GET", "/users/me", credentials)["data"]
            print(f"@{account['username']} ({account['id']})")
        elif args.command == "publish":
            publish(args.draft_id, credentials)
        else:
            collect_metrics(credentials)
    except (ValueError, requests.RequestException, KeyError, OSError) as error:
        print(f"X API 操作失败: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
