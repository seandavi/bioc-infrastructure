import copy
import json
import urllib.error
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest

from bioc_health import report
from bioc_health.model import Status
from bioc_health.sources import registry_next

OK, INFO, WARN, FAIL = Status.OK, Status.INFO, Status.WARN, Status.FAIL
NOW = datetime(2026, 12, 4, 12, 0, tzinfo=timezone.utc)
URL = "https://example.org/status"
FIXTURE = json.loads((Path(__file__).parent / "fixtures" / "registry_next_status.json").read_text())


def iso(dt):
    return dt.isoformat().replace("+00:00", "Z")


def run(monkeypatch, th, doc=None, now=NOW):
    def fetch(url):
        assert url == URL
        if isinstance(doc, Exception):
            raise doc
        return doc if doc is not None else FIXTURE
    monkeypatch.setattr(registry_next, "_fetch", fetch)
    res = registry_next.collect({"registry_next": {"url": URL}, "thresholds": th}, now)
    return res, {f.id.removeprefix("registry_next/"): f.status for f in res.findings}


def test_healthy_fixture(monkeypatch, th):
    res, st = run(monkeypatch, th)
    assert st == {
        "cron/last-run": OK, "cron/capture": OK, "cron/observe/bioc": OK, "cron/poll/bioc": OK,
        "capture/margin": OK, "capture/gone": OK, "observe/bioc": OK, "observe/bioc-release": OK,
        "coverage/release": INFO, "coverage/devel": INFO,
    }
    assert res.status == INFO
    assert "| release | 3.24 | 2730 | 12 | source-check 9, deps 4 |" in report._registry_next(res.data)


@pytest.mark.parametrize("minutes,want", [(45, OK), (46, FAIL)])
def test_cron_stale(monkeypatch, th, minutes, want):
    assert th["registry_cron_stale_minutes"] == 45
    doc = copy.deepcopy(FIXTURE)
    for c in doc["cron"]:
        c["at"] = iso(NOW - timedelta(minutes=minutes))
    assert run(monkeypatch, th, doc)[1]["cron/last-run"] == want


def test_cron_never_ran(monkeypatch, th):
    doc = copy.deepcopy(FIXTURE) | {"cron": []}
    assert run(monkeypatch, th, doc)[1]["cron/last-run"] == FAIL


def test_step_not_ok(monkeypatch, th):
    doc = copy.deepcopy(FIXTURE)
    doc["cron"][0] |= {"ok": False, "code": "http_401"}
    res, st = run(monkeypatch, th, doc)
    assert st["cron/capture"] == WARN
    assert "not ok (http_401)" in next(f for f in res.findings if f.id.endswith("cron/capture")).title
    assert "| capture | 2026-12-04 11:50 | False | http_401 |" in report._registry_next(res.data)


@pytest.mark.parametrize("days,want", [(14, OK), (13.9, WARN), (3, WARN), (2.9, FAIL), (-1, FAIL), (None, OK)])
def test_capture_margin(monkeypatch, th, days, want):
    assert (th["capture_margin_warn_days"], th["capture_margin_fail_days"]) == (14, 3)
    doc = copy.deepcopy(FIXTURE)
    doc["capture"]["oldest_pending_expires_at"] = None if days is None else iso(NOW + timedelta(days=days))
    assert run(monkeypatch, th, doc)[1]["capture/margin"] == want


@pytest.mark.parametrize("last_7d,want", [(0, OK), (2, WARN)])
def test_gone_in_the_last_week(monkeypatch, th, last_7d, want):
    # gone_total alone (the fixture's 12, all older) does not warn.
    doc = copy.deepcopy(FIXTURE)
    doc["capture"]["gone_last_7d"] = last_7d
    assert run(monkeypatch, th, doc)[1]["capture/gone"] == want


@pytest.mark.parametrize("hours,processed,want", [(2, False, OK), (2.1, False, WARN), (30, True, OK)])
def test_observation_lag(monkeypatch, th, hours, processed, want):
    assert th["observation_lag_warn_hours"] == 2
    doc = copy.deepcopy(FIXTURE)
    o = doc["observations"][1]
    o["obs_ts"] = iso(NOW - timedelta(hours=hours))
    o["processed_at"] = iso(NOW) if processed else None
    assert run(monkeypatch, th, doc)[1]["observe/bioc-release"] == want


@pytest.mark.parametrize("exc", [urllib.error.URLError("timed out"),
                                 urllib.error.HTTPError(URL, 500, "err", {}, None)])
def test_unreachable(monkeypatch, th, exc):
    res, st = run(monkeypatch, th, exc)
    assert st == {"status/fetch": FAIL}
    assert report._registry_next(res.data) == "_no status_\n"
