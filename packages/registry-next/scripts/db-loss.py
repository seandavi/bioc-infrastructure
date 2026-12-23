#!/usr/bin/env python3
"""How often the Worker loses its database connection (issue #372). Read-only; standard library only.

    python3 scripts/db-loss.py probe --minutes 20
        GETs one public route that reads the database, each time on a new connection, and counts what a
        client sees: failures, by status, by where the request entered Cloudflare (the end of cf-ray) and by where
        the Worker ran (cf-placement). Run it from where the traffic comes from: GitHub's runners enter at IAD,
        where most of the losses of 2026-12-22 were.
    npx wrangler tail bioc-registry-next --format json > tail.json     # as long as you like, then Ctrl-C
    python3 scripts/db-loss.py count tail.json ...
        What the Worker saw. Before the retries (#372) a loss is a 500 with the driver's error; since, each
        loss is a `db_lost` line, most of them behind a 200.

Run both before and after a deploy, at the same time of day: the probe alone shows only what the retries
did not hide, and losses come in bursts, so an hour without one says little.
"""
import argparse
import collections
import json
import re
import sys
import time
import urllib.error
import urllib.request

URL = "https://registry.bioconductor.org/v1/builds/1-1"  # no such build: one query, and a 404 of ours
DRIVER = re.compile(r"CONNECTION_(CLOSED|DESTROYED|ENDED)|CONNECT_TIMEOUT|Network connection lost")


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


def invocations(text):
    """The JSON objects of a tail, which are printed one after the other."""
    at, decoder = 0, json.JSONDecoder()
    while text[at:at + 1].isspace():
        at += 1
    while at < len(text):
        try:
            one, at = decoder.raw_decode(text, at)
        except ValueError:  # cut off by Ctrl-C
            return
        yield one
        while text[at:at + 1].isspace():
            at += 1


def tally(tails):
    n, hit, failed, by = 0, 0, 0, collections.Counter()
    for one in (i for t in tails for i in invocations(t)):
        n += 1
        event = one.get("event") or {}
        status = (event.get("response") or {}).get("status")
        colo = ((event.get("request") or {}).get("cf") or {}).get("colo")
        lost = 0
        for m in (str(x) for log in one.get("logs", []) for x in log.get("message") or []):
            if m.startswith('{"event":"db_lost"'):
                line, lost = json.loads(m), lost + 1
                by[(line["step"], line["colo"], "gave up" if line["gave_up"] else "tried again")] += 1
            elif status == 500 and DRIVER.search(m):
                lost += 1
                by[("(before #372)", colo, "500")] += 1
        hit += lost > 0
        failed += lost > 0 and status in (500, 503)
    return n, hit, failed, by


def count(paths):
    tails = []
    for p in paths:
        with open(p) as f:
            tails.append(f.read())
    n, hit, failed, by = tally(tails)
    print(f"{n} invocations, {hit} lost a connection, {failed} answered 500 or 503 for it")
    for (step, colo, end), c in by.most_common():
        print(f"  {c:6} {step} {colo or '-'} {end}")


def selftest():
    line = json.dumps({"event": "db_lost", "step": "push/file", "attempt": 1, "colo": "IAD", "elapsed_ms": 60, "gave_up": False, "error": "x"}, separators=(",", ":"))
    one = lambda status, *m: json.dumps({"event": {"request": {"cf": {"colo": "IAD"}}, "response": {"status": status}}, "logs": [{"message": [x]} for x in m]}, indent=2)
    tail = "\n".join([one(200), one(200, line, line), one(500, "Error: write CONNECTION_CLOSED x:5432"), one(503, line), one(500, "a bug")]) + '\n{"cut'
    n, hit, failed, by = tally([tail])
    assert (n, hit, failed) == (5, 3, 2), (n, hit, failed)
    assert by == {("push/file", "IAD", "tried again"): 3, ("(before #372)", "IAD", "500"): 1}, by


if __name__ == "__main__":
    a = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    s = a.add_subparsers(dest="what", required=True)
    p = s.add_parser("probe")
    p.add_argument("--url", default=URL)
    p.add_argument("--minutes", type=float, default=20)
    p.add_argument("--every", type=float, default=1, help="seconds between requests")
    s.add_parser("count").add_argument("tail", nargs="+")
    s.add_parser("selftest")
    o = a.parse_args()
    if o.what == "probe":
        probe(o.url, o.minutes, o.every)
    elif o.what == "count":
        count(o.tail)
    else:
        selftest()
        print("ok", file=sys.stderr)
