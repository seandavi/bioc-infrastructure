import json
from datetime import datetime, timedelta, timezone

import pytest

from bioc_health import report
from bioc_health.model import Status
from bioc_health.sources import expected

OK, INFO, WARN, FAIL = Status.OK, Status.INFO, Status.WARN, Status.FAIL
NOW = datetime(2026, 12, 22, 17, 0, tzinfo=timezone.utc)
PKGS = [f"p{i}" for i in range(20)]


def ago(hours):
    return (NOW - timedelta(hours=hours)).isoformat().replace("+00:00", "Z")


def healthy():
    """Every package committed 60 h ago, built 50 h ago (p0 an hour ago) and published."""
    return {
        "manifest": set(PKGS),
        "feed": {p: (NOW - timedelta(hours=60), f"sha-{p}") for p in PKGS},
        "built": [{"Package": p, "RemoteRef": "HEAD", "RemoteSha": f"sha-{p}", "_jobs": [{"job": i}],
                   "_published": ago(1 if p == "p0" else 50)} for i, p in enumerate(PKGS, 1)],
        "checks": {p: {"jobs": [{"job": i, "commit": f"sha-{p}"}], "failure": None,
                       "published": {"version": "1.0", "origin": "r-universe"},
                       "gate": {"propagate": True, "version": "1.0", "decided_at": ago(49)}} for i, p in enumerate(PKGS, 1)},
    }


def run(s, th, universe="bioc", version="3.25", **kw):
    fs, row = expected.evaluate(universe, version, s["manifest"], s["feed"], s["built"], s["checks"], NOW, th, **kw)
    return {f.id.removeprefix(f"expected/{universe}/"): f.status for f in fs}, row


def test_healthy(th):
    st, row = run(healthy(), th)
    assert set(st.values()) == {OK}
    assert row["published"] == row["manifest"] == 20 and row["missed"] == row["unexplained"] == 0
    assert "| bioc | 3.25 | 20 | 20 | 0 | 0 | 0 | 0 | 0 |" in report._expected({"universes": [row]})


@pytest.mark.parametrize("hours,want", [(3, OK), (3.1, WARN), (12, WARN), (12.1, FAIL)])
def test_a_build_the_registry_never_noticed(th, hours, want):
    s = healthy()
    # The same commit built again: only the job is new.
    s["built"][3] |= {"_jobs": [{"job": 4}, {"job": 99}], "_published": ago(hours)}
    assert run(s, th)[0]["missed-builds"] == want


def test_a_failed_build_the_registry_never_noticed(th):
    s = healthy()
    s["built"][3]["_failure"] = {"version": "1.1", "date": ago(20), "job": {"job": 99}}
    assert run(s, th)[0]["missed-builds"] == FAIL
    assert run(s, th, job_known=lambda job: job == 99)[0]["missed-builds"] == OK  # another version's
    s["checks"]["p3"]["failure"] = {"job": 99, "commit": "bad"}
    assert run(s, th)[0]["missed-builds"] == OK
    s["built"][3]["_failure"] = {"version": "1.1"}  # a thin record is no crash
    assert run(s, th)[0]["missed-builds"] == OK


def test_another_versions_leftovers_do_not_count(th):
    s = healthy()
    for r in s["built"]:
        r["RemoteRef"] = "RELEASE_3_24"
    s["built"][3] |= {"RemoteRef": "RELEASE_3_23", "_jobs": [{"job": 99}]}
    st = run(s, th, "bioc-release", "3.24")[0]
    assert st["missed-builds"] == st["universe-coverage"] == OK
    s["built"][3]["RemoteRef"] = "RELEASE_3_24"
    assert run(s, th, "bioc-release", "3.24")[0]["missed-builds"] == FAIL
    # r-universe rebuilds only the old release now: its fresh builds do not hide that.
    for r in s["built"]:
        r |= {"RemoteRef": "RELEASE_3_23", "_published": ago(1)}
    st = run(s, th, "bioc-release", "3.24")[0]
    assert st["universe-quiet"] == st["universe-coverage"] == FAIL


def test_a_release_roll(th):
    s = healthy()
    s["feed"] = {p: (NOW - timedelta(hours=60), "other-version") for p in PKGS}
    s["built"] = s["built"][:5]
    st = run(s, th, rolling=True)[0]
    assert st["commits-unbuilt"] == INFO and st["universe-coverage"] == WARN


def test_approved_but_not_published(th):
    s = healthy()
    s["checks"]["p3"]["gate"] = {"propagate": True, "version": "1.1", "decided_at": ago(20)}
    assert run(s, th)[0]["approved-unpublished"] == FAIL
    s["checks"]["p3"]["gate"]["propagate"] = False  # blocked: an older version stays published
    assert run(s, th)[0]["approved-unpublished"] == OK
    s = healthy()
    s["checks"]["p3"]["published"]["origin"] = "bioconductor"  # the build did not replace the seed
    assert run(s, th)[0]["approved-unpublished"] == FAIL


@pytest.mark.parametrize("hours,want", [(36, OK), (37, WARN), (72, WARN), (73, FAIL)])
def test_r_universe_stopped_building(th, hours, want):
    s = healthy()
    for r in s["built"]:
        r["_published"] = ago(hours)
    assert run(s, th)[0]["universe-quiet"] == want


def test_r_universe_lists_nothing(th):
    st, _ = run(healthy() | {"built": []}, th)
    assert st["universe-quiet"] == st["universe-coverage"] == FAIL


@pytest.mark.parametrize("n,want", [(0, OK), (4, INFO), (5, WARN), (9, WARN), (10, FAIL)])
def test_commits_r_universe_never_built(th, n, want):
    s = healthy()
    for p in PKGS[:n]:
        s["feed"][p] = (NOW - timedelta(hours=60), "unbuilt")
    assert run(s, th)[0]["commits-unbuilt"] == want


def test_commits_too_new_too_old_or_unlisted_do_not_count(th):
    s = healthy()
    for p, h in (("p1", 47), ("p2", 169), ("not-in-manifest", 60)):
        s["feed"][p] = (NOW - timedelta(hours=h), "unbuilt")
    assert run(s, th)[0]["commits-unbuilt"] == OK


def test_a_dead_feed(th):
    s = healthy()
    s["feed"] = {"p1": (NOW - timedelta(days=8), "sha-p1")}
    assert run(s, th)[0]["feed"] == WARN
    assert run(healthy() | {"feed": {}}, th)[0]["feed"] == WARN


def test_a_blocked_or_failed_package_is_explained_and_a_silent_one_is_not(th):
    s = healthy()
    s["checks"]["p1"] |= {"published": None, "gate": {"propagate": False, "version": "1.0", "decided_at": ago(49)}}
    s["checks"]["p2"] |= {"published": None, "gate": None, "failure": {"commit": "sha-p2", "version": "1.0"}}
    st, row = run(s, th)
    assert st["unexplained"] == OK and (row["blocked"], row["failed"]) == (1, 1)
    del s["checks"]["p3"]
    assert run(s, th)[0]["unexplained"] == INFO
    for p in PKGS[4:15]:
        del s["checks"][p]
    assert run(s, th)[0]["unexplained"] == WARN


def test_parse_feed_keeps_each_packages_newest_commit():
    item = "<item><title>a</title><pubDate>{}</pubDate><guid>{}</guid></item>"
    xml = "<rss><channel>" + item.format("2026-12-20 10:00:00 +0100", "old") \
        + item.format("2026-12-21 10:00:00 -0500", "new") + "</channel></rss>"
    assert expected.parse_feed(xml.encode()) == {"a": (datetime(2026, 12, 21, 15, tzinfo=timezone.utc), "new")}


@pytest.mark.parametrize("devel_role,builds,unbuilt", [("3.25", "3.25", OK), ("3.24", "3.25", INFO)])
def test_collect_follows_what_the_universe_builds(monkeypatch, th, devel_role, builds, unbuilt):
    s = healthy()

    def fetch(url):
        if url.endswith("versions.json"):
            return json.dumps({"release": "3.23", "devel": devel_role,
                               "versions": {"3.23": {"universe": None}, builds: {"universe": "bioc"}}}).encode()
        if "r-universe" in url:
            assert "https://bioc.r-universe.dev/" in url
            return json.dumps(s["built"]).encode()
        if url.endswith("checks.json"):
            return json.dumps({"packages": s["checks"] if f"/{builds}/bioc/" in url else {}}).encode()
        assert url == "https://x/d"
        return b"<rss/>"
    monkeypatch.setattr(expected, "_fetch", fetch)
    monkeypatch.setattr(expected, "_manifest", lambda url, branch: s["manifest"] if branch == "devel" else set())
    cfg = {"expected": {"packages_url": "https://x/packages", "manifest_url": "m", "release_feed": "https://x/r",
                        "devel_feed": "https://x/d", "jobs_url": "https://x/jobs"}, "thresholds": th}
    st = {f.id: f.status for f in expected.collect(cfg, NOW).findings}
    assert st["expected/bioc-release/version"] == FAIL and st["expected/bioc/missed-builds"] == OK
    assert st["expected/bioc/commits-unbuilt"] == unbuilt
