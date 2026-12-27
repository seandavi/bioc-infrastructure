import json
from datetime import datetime, timedelta, timezone
from email.utils import format_datetime

import pytest

from bioc_health import report
from bioc_health.model import Status
from bioc_health.sources import endpoints, freshness

OK, WARN, FAIL = Status.OK, Status.WARN, Status.FAIL
NOW = datetime(2026, 12, 27, 18, tzinfo=timezone.utc)
URLS = {"manifest_url": "https://example.org/index.json", "site_data_url": "https://example.org/data.tar.zst",
        "stats_url": "https://example.org/stats/"}


def answer(status=200, body=b"", last_modified=None, error=None):
    return {"status": status, "body": body, "last_modified": last_modified, "error": error, "elapsed_ms": 50}


def manifest(generated):
    return answer(body=json.dumps({"generated": generated, "versions": {}}).encode())


def site_data(at):
    return answer(206, b"(", format_datetime(at, usegmt=True))


def stats(day):
    return answer(body=f"<I>Data as of {day:%a}. {day.day} {day:%b %Y}.</I>".encode())


def run(monkeypatch, th, **answers):
    """All three as published on a good day, apart from `answers`."""
    good = {"manifest": manifest("2026-12-27T17:31:37Z"), "site_data": site_data(NOW - timedelta(hours=11.6)),
            "stats": stats(NOW)}
    by_url = {URLS[f"{check}_url"]: r for check, r in (good | answers).items()}
    seen = []
    monkeypatch.setattr(freshness, "_probe", lambda ep: seen.append(ep) or by_url[ep["url"]])
    res = freshness.collect({"freshness": URLS, "thresholds": th}, NOW)
    return res, {f.id.split("/")[1]: f.status for f in res.findings}, seen


def test_fresh(monkeypatch, th):
    res, st, seen = run(monkeypatch, th)
    assert st == {"manifest": OK, "site_data": OK, "stats": OK}
    assert seen[1]["range"] == "bytes=0-0"  # never the 37 MB, nor the edge's copy
    assert "| manifest | 2026-12-27 17:31 | 0.5 | ok |" in report._freshness(res.data)


@pytest.mark.parametrize("check,hours,want", [
    ("manifest", 7.9, OK), ("manifest", 8, WARN), ("manifest", 11.9, WARN), ("manifest", 12, FAIL),
    ("site_data", 25.9, OK), ("site_data", 26, WARN), ("site_data", 35.9, WARN), ("site_data", 36, FAIL),
    # A clock a little ahead is fresh; a date that has not come yet is not.
    ("manifest", -0.05, OK), ("manifest", -0.1, FAIL), ("site_data", -0.05, OK), ("site_data", -0.1, FAIL),
])
def test_age(monkeypatch, th, check, hours, want):
    at = NOW - timedelta(hours=hours)
    r = manifest(at.isoformat()) if check == "manifest" else site_data(at)
    assert run(monkeypatch, th, **{check: r})[1][check] == want


@pytest.mark.parametrize("hours,want", [
    (39.9, OK), (40, WARN), (59.9, WARN), (60, FAIL), (-0.05, OK), (-0.1, FAIL),
])
def test_stats_age(th, hours, want):
    assert freshness.rules.freshness_status("stats", hours, th)[0] == want


@pytest.mark.parametrize("days_ago,want", [(0, OK), (1, WARN), (2, FAIL), (-1, FAIL)])
def test_stats_day(monkeypatch, th, days_ago, want):
    # At 18:00, hours after the day's run, so yesterday's date is already late.
    assert run(monkeypatch, th, stats=stats(NOW - timedelta(days=days_ago)))[1]["stats"] == want


@pytest.mark.parametrize("check,bad", [
    ("manifest", answer(body=b"{}")),
    ("manifest", answer(body=b"[]")),
    ("manifest", manifest(None)),
    ("manifest", manifest("yesterday")),
    ("manifest", manifest("2026-12-27T17:31:37")),  # no time zone
    ("manifest", answer(body=manifest("2026-12-27T17:31:37Z")["body"][:-1])),  # cut short
    ("manifest", answer(404, b"Not Found")),
    ("site_data", answer(206, b"(")),
    ("site_data", answer(206, b"(", "yesterday")),
    ("site_data", answer(200, b"(", format_datetime(NOW, usegmt=True))),  # the range was ignored
    ("stats", answer(body=b"<html></html>")),
    ("stats", answer(body=b"Data as of Wed. 99 Dec 2026")),
    ("stats", answer(500, b"")),
    *[(check, answer(None, error="timed out")) for check in ("manifest", "site_data", "stats")],
])
def test_no_date_fails(monkeypatch, th, check, bad):
    res, st, _ = run(monkeypatch, th, **{check: bad})
    assert st.pop(check) == FAIL and set(st.values()) == {OK}
    assert f"| {check} | – | – | fail |" in report._freshness(res.data)


def test_manifest_longer_than_the_default_read(monkeypatch, th):
    body = json.dumps({"generated": "2026-12-27T17:31:37Z", "symlinks": "x" * 2 * endpoints.MAX_BODY}).encode()

    class Response:
        status, headers = 200, {}
        def __enter__(self): return self
        def __exit__(self, *exc): pass
        def read(self, n): return body[:n]
    monkeypatch.setattr(endpoints.urllib.request, "urlopen", lambda req, timeout: Response())
    res = freshness.collect({"freshness": URLS, "thresholds": th}, NOW)
    assert res.findings[0].status == OK
