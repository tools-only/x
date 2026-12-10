"""Verify every live published event in the ledger against the public oEmbed endpoint."""
import json
import os
import http.client
import pathlib
import sys
import time
import urllib.parse
import urllib.error
import urllib.request

LEDGER = pathlib.Path(__file__).resolve().parent.parent / "ledger" / "content-ledger.jsonl"


def live_published_events():
    state = {}
    for line in LEDGER.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line:
            continue
        event = json.loads(line)
        if event.get("event") == "published":
            state[event["id"]] = event
        elif event.get("event") in ("unpublished", "publish_record_invalidated"):
            state.pop(event["id"], None)
    return state


def tweet_exists(url):
    os.environ.setdefault("HTTP_PROXY", os.environ.get("HTTPS_PROXY", "http://127.0.0.1:15236"))
    query = urllib.parse.urlencode({"url": url})
    for attempt in range(3):
        request = urllib.request.Request(
            f"https://publish.twitter.com/oembed?{query}",
            headers={"User-Agent": "Mozilla/5.0"},
        )
        try:
            with urllib.request.urlopen(request, timeout=20) as response:
                return response.status == 200
        except urllib.error.HTTPError as error:
            if error.code in (429, 500, 502, 503, 504):
                time.sleep(2 ** attempt)
                continue
            return False
        except (urllib.error.URLError, TimeoutError, http.client.RemoteDisconnected):
            time.sleep(2 ** attempt)
    return False


def main():
    failed = []
    for draft_id, event in sorted(live_published_events().items()):
        ok = tweet_exists(event["url"])
        print(("PASS" if ok else "FAIL"), draft_id, event["url"])
        if not ok:
            failed.append(draft_id)
    if failed:
        print("FAILED:", ", ".join(failed))
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
