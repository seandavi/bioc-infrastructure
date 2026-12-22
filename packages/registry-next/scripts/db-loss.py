#!/usr/bin/env python3
"""How often the Worker loses its database connection (issue #372). Read-only; standard library only.

    python3 scripts/db-loss.py --minutes 20 --every 1

GETs one public route that reads the database, each time on a new connection, and counts what a client
sees: failures, by status, by where the request entered Cloudflare (the end of cf-ray) and by where the Worker
ran (cf-placement). Run it from where the traffic comes from: GitHub's runners enter at IAD, where the
losses were. They come in bursts, so an hour without one says little.
"""
import argparse
import collections
import time
import urllib.error
import urllib.request

URL = "https://registry.bioconductor.org/v1/builds/1-1"  # no such build: one query, and a 404 of ours


def probe(url, minutes, every):
    seen, slow, end = collections.Counter(), [], time.time() + minutes * 60
    while time.time() < end:
        t = time.time()
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers={"user-agent": "bioc-registry-next db-loss"}), timeout=60) as r:
                status, headers = r.status, r.headers
        except urllib.error.HTTPError as e:
            status, headers = e.code, e.headers
            e.close()
        except OSError as e:
            status, headers = type(e).__name__, {}
        took = time.time() - t
        seen[(status, (headers.get("cf-ray") or "").rpartition("-")[2], headers.get("cf-placement"))] += 1
        slow.append(took)
        if status not in (200, 404):
            print(time.strftime("%H:%M:%SZ", time.gmtime(t)), status, f"{took:.2f}s", headers.get("cf-ray"), headers.get("cf-placement"), flush=True)
        time.sleep(max(0, every - took))
    n = sum(seen.values())
    bad = sum(c for (s, *_), c in seen.items() if s not in (200, 404))
    print(f"{bad} of {n} failed; median {sorted(slow)[n // 2]:.2f}s, slowest {max(slow):.2f}s")
    for (status, colo, where), c in seen.most_common():
        print(f"  {c:6} {status} {colo or '-'} {where or '-'}")


if __name__ == "__main__":
    a = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    a.add_argument("--url", default=URL)
    a.add_argument("--minutes", type=float, default=20)
    a.add_argument("--every", type=float, default=1, help="seconds between requests")
    o = a.parse_args()
    probe(o.url, o.minutes, o.every)
