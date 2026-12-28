import tomllib
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

import pytest

from bioc_health import rules
from bioc_health.model import Status

OK, INFO, WARN, FAIL = Status.OK, Status.INFO, Status.WARN, Status.FAIL
NOW = datetime(2026, 10, 3, 12, 0, tzinfo=timezone.utc)


@pytest.mark.parametrize("expr,hours", [
    ("17 6 * * *", 24),
    ("47 */3 * * *", 3), ("37 7 * * 1", 168), ("7,37 * * * *", 1), ("0 0 1 * *", 744),
])
def test_cron_period_hours(expr, hours):
    assert rules.cron_period_hours(expr) == hours


@pytest.mark.parametrize("age,stale", [
    (timedelta(hours=2 * 24 + 6), False),
    (timedelta(hours=2 * 24 + 6, minutes=1), True),
    (None, True),
])
def test_schedule_stale(age, stale):
    newest = None if age is None else NOW - age
    assert rules.schedule_stale(newest, NOW, 24, 6) is stale


@pytest.mark.parametrize("conclusion,experimental,want", [
    ("failure", False, FAIL), ("failure", True, WARN), ("cancelled", False, WARN),
    ("success", False, OK), (None, False, INFO),
])
def test_actions_status(conclusion, experimental, want):
    assert rules.actions_status(conclusion, experimental) == want


@pytest.mark.parametrize("age,want", [(29.9, FAIL), (30, FAIL), (30.1, INFO)])
def test_actions_status_old_latest_run_is_info(age, want, th):
    assert th["actions_latest_max_age_days"] == 30
    assert rules.actions_status("failure", False, age, th["actions_latest_max_age_days"]) == want
    assert rules.actions_status("success", False, age, th["actions_latest_max_age_days"]) == OK


@pytest.mark.parametrize("state,last,failures,want", [
    ("failed", "failed", 3, FAIL),
    ("inactive", "failed", 1, FAIL),
    ("inactive", "done", 2, WARN),
    ("activating", "done", 0, INFO),
    ("inactive", "done", 0, OK),
])
def test_unit_status(state, last, failures, want):
    assert rules.unit_status(state, last, failures)[0] == want


def test_unit_status_failed_says_since_when():
    since = "Sun 2026-11-15 11:26:27 UTC"
    assert since in rules.unit_status("failed", None, 0, since)[1]
    assert "since" not in rules.unit_status("inactive", "failed", 1, since)[1]


@pytest.mark.parametrize("lag,want", [(1, OK), (2, WARN), (3, WARN), (4, FAIL)])
def test_parquet_lag_status(lag, want, th):
    assert rules.parquet_lag_status(lag, th) == want


@pytest.mark.parametrize("n,median,want", [
    (0, 1000, FAIL), (290, 1000, WARN), (300, 1000, OK), (3010, 1000, WARN), (500, None, INFO),
])
def test_volume_status(n, median, want, th):
    assert rules.volume_status(n, median, th) == want


def _totals(n=100_000, n5xx=0, n404=15_000, hit=50_000, hitmiss=100_000, p95=1.0):
    return {"n": n, "n5xx": n5xx, "n404": n404, "hit": hit, "hitmiss": hitmiss, "p95": p95}


def _checks(cur, base, hourly, th):
    return {check: st for st, check, _ in rules.traffic_quality(cur, base, hourly, th)}


@pytest.mark.parametrize("n5xx,want", [(990, WARN), (1000, FAIL), (90, OK)])
def test_traffic_quality_5xx_share(n5xx, want, th):
    assert _checks(_totals(n5xx=n5xx), _totals(), [], th)["5xx"] == want


@pytest.mark.parametrize("hour_n,want", [(999, OK), (1000, WARN)])
def test_traffic_quality_5xx_hot_hour(hour_n, want, th):
    # 1.5% of one hour, but the 24 h share stays under the warn line.
    hourly = [{"n": hour_n, "n5xx": round(hour_n * 0.015)}]
    assert _checks(_totals(n5xx=15), _totals(), hourly, th)["5xx"] == want


@pytest.mark.parametrize("cur_hit,want", [(40_000, WARN), (40_100, OK)])
def test_traffic_quality_hit_ratio_drop(cur_hit, want, th):
    # Baseline 55%; 40% is a 15-point drop, 40.1% a 14.9-point drop.
    assert _checks(_totals(hit=cur_hit), _totals(hit=55_000), [], th)["cache"] == want


def test_traffic_quality_404_rise_and_latency(th):
    got = _checks(_totals(n404=25_000, p95=2.1), _totals(n404=15_000, p95=1.0), [], th)
    assert (got["404"], got["latency"]) == (WARN, WARN)


def test_traffic_quality_empty_baseline_keeps_only_absolute_5xx(th):
    got = rules.traffic_quality(_totals(n5xx=2000, hit=0), None, [], th)
    assert got[0][:2] == (FAIL, "5xx")
    assert {(st, check) for st, check, _ in got[1:]} == {(INFO, "cache"), (INFO, "404"), (INFO, "latency")}


@pytest.mark.parametrize("age,want", [(0.4, OK), (0.6, WARN), (1.1, FAIL)])
def test_rollup_age_status(age, want, th):
    assert rules.rollup_age_status("minute", age, th) == want


@pytest.mark.parametrize("days,want", [(0, OK), (1, OK), (2, WARN), (3, FAIL)])
def test_stats_as_of_status(days, want, th):
    today = date(2026, 10, 3)
    assert rules.stats_as_of_status(today - timedelta(days=days), today, th) == want


# bioc_2026_stats.tab, 2026-10-15: live (master, frozen at the cutover) and generated.
LIVE_TAB = "Year\tMonth\tNb_of_distinct_IPs\tNb_of_downloads\n2026\tAug\t3006475\t18140559\n" \
           "2026\tSep\t1975291\t20726042\n2026\tOct\t268\t1809\n2026\tNov\t0\t0\n2026\tall\t7276817\t89147291"
GEN_TAB = LIVE_TAB.replace("268\t1809", "2084538\t11628120")


def test_parse_stats_tab():
    got = rules.parse_stats_tab(LIVE_TAB)
    assert got[2026, 10] == 1809 and got[2026, 9] == 20726042 and len(got) == 4  # 'all' skipped


@pytest.mark.parametrize("tab,want", [(LIVE_TAB, FAIL), (GEN_TAB, OK)])
def test_stats_month_status_issue_114(tab, want, th):
    assert rules.stats_month_status(rules.parse_stats_tab(tab), date(2026, 10, 15), th)[0] == want


@pytest.mark.parametrize("cur,want", [(1125, OK), (1124, WARN), (750, WARN), (749, FAIL)])
def test_stats_month_status_boundaries(cur, want, th):
    # 30-day September at 100/day; 2026-10-16 has 15 complete days, so 1500 expected.
    d = {(2026, 9): 3000, (2026, 10): cur}
    assert rules.stats_month_status(d, date(2026, 10, 16), th)[0] == want


def test_stats_month_status_edges(th):
    assert rules.stats_month_status({}, date(2026, 10, 2), th)[0] == OK  # too early
    # 2026-01-03 after two holidays: 0.43 of December's pace, with nothing wrong.
    assert rules.stats_month_status({(2025, 12): 3100, (2026, 1): 86}, date(2026, 1, 3), th)[0] == OK
    assert rules.stats_month_status({(2025, 12): 3100, (2026, 1): 86}, date(2026, 1, 6), th)[0] == FAIL
    assert rules.stats_month_status({(2026, 10): 5}, date(2026, 10, 9), th)[0] == FAIL  # no last month
    assert rules.stats_month_status({(2025, 12): 0, (2026, 1): 5}, date(2026, 1, 9), th)[0] == INFO
    # January compares with last year's December.
    assert rules.stats_month_status({(2025, 12): 3100, (2026, 1): 800}, date(2026, 1, 9), th)[0] == OK


@pytest.mark.parametrize("branch,head,tip,dirty,want", [
    ("feature/x", "a", "a", 0, FAIL),
    (None, "a", "a", 0, FAIL),
    ("main", "a", "b", 0, WARN),
    ("main", "a", "a", 2, WARN),
    ("main", "a", "a", 0, OK),
])
def test_checkout_status(branch, head, tip, dirty, want):
    assert rules.checkout_status(branch, "main", head, tip, dirty)[0] == want


@pytest.mark.parametrize("changed,want", [(0, INFO), (1, WARN), (None, WARN)])
def test_checkout_status_behind_only_elsewhere_is_info(changed, want):
    assert rules.checkout_status("main", "main", "a", "b", 0, changed, "packages/edge")[0] == want


def test_pr_checks_failing_reads_runs_and_contexts():
    rollup = [
        {"__typename": "CheckRun", "name": "test", "conclusion": "SUCCESS"},
        {"__typename": "CheckRun", "name": "lint", "conclusion": "TIMED_OUT"},
        {"__typename": "StatusContext", "context": "ci/legacy", "state": "ERROR"},
        {"__typename": "StatusContext", "context": "ci/ok", "state": "SUCCESS"},
    ]
    assert rules.pr_checks_failing(rollup) == ["lint", "ci/legacy"]


@pytest.mark.parametrize("failing,mergeable,age,draft,want", [
    ([], "CONFLICTING", 1, False, WARN),
    (rules.pr_checks_failing([{"context": "ci", "state": "ERROR"}]), "MERGEABLE", 1, False, WARN),
    ([], "MERGEABLE", 15, False, INFO),
    ([], "MERGEABLE", 15, True, OK),
])
def test_pr_status(failing, mergeable, age, draft, want, th):
    assert rules.pr_status(failing, mergeable, age, draft, th)[0] == want


@pytest.mark.parametrize("ep,status,body,ms,want", [
    ({"expect_status": 200}, 404, b"", 10, FAIL),
    ({"expect_status": 200, "expect_body_prefix": "Package:"}, 200, b"\n  Package: a\n", 10, OK),
    ({"expect_status": 200, "expect_body_prefix": "Package:"}, 200, b"<html>", 10, FAIL),
    ({"expect_status": 404, "expect_body_contains": "<title>"}, 404, b"Not Found", 10, FAIL),
    ({"expect_status": 200}, 200, b"", 5001, WARN),
])
def test_endpoint_status(ep, status, body, ms, want, th):
    assert rules.endpoint_status(ep, status, body, ms, None, th)[0] == want


def test_endpoint_status_network_error(th):
    assert rules.endpoint_status({"expect_status": 200}, None, b"", 0, "timed out", th)[0] == FAIL


@pytest.mark.parametrize("free,want", [(4.9, FAIL), (5, WARN), (15, OK)])
def test_disk_status(free, want, th):
    assert rules.disk_status(free, th) == want


@pytest.mark.parametrize("text,want", [
    ("<I>Data as of Wed. 23 Dec 2026.</I>", date(2026, 12, 23)), ("<i>Data as of Fri. 1 Jan 2027</i>", date(2027, 1, 1)),
])
def test_parse_stats_page_date(text, want):
    assert rules.parse_stats_page_date(text) == want


@pytest.mark.parametrize("text", ["", "<html></html>", "Data as of Wed. 99 Dec 2026"])
def test_parse_stats_page_date_malformed(text):
    with pytest.raises(ValueError):
        rules.parse_stats_page_date(text)


@pytest.mark.parametrize("served,age,want", [
    ("a\nb\nc", 9, OK), ("a\nx\nc", 1.9, INFO), ("a\nx\nc", 2, FAIL),
    ("", 9, FAIL), ("a\nb", 9, FAIL), ("a\nb\nc\n", 9, FAIL),  # empty, cut short, longer
])
def test_stats_served_status(served, age, want, th):
    assert rules.stats_served_status(served, "a\nb\nc", age, th)[0] == want


def test_stats_served_status_names_the_first_difference(th):
    assert rules.stats_served_status("a\nx\ny", "a\nb\nc", 9, th)[1].startswith("'x', but 'b' ")


@pytest.mark.parametrize("generated,missing,stale,extra,age,want", [
    (100, 0, 0, 0, 9, OK), (100, 1, 0, 0, 1.9, INFO), (100, 1, 0, 0, 2, FAIL), (100, 0, 1, 0, 2, FAIL),
    (100, 0, 0, 99, 9, OK), (100, 0, 0, 100, 9, WARN), (100, 1, 0, 100, 1.9, WARN), (100, 1, 0, 100, 2, FAIL),
    (0, 0, 0, 0, 9, FAIL),
])
def test_stats_upload_status(generated, missing, stale, extra, age, want, th):
    assert rules.stats_upload_status(generated, missing, stale, extra, age, th)[0] == want


@pytest.mark.parametrize("published,want", [
    (900, OK), (1000, OK), (950, OK),  # anywhere in the day the stats end in
    (1019, OK), (1020, WARN), (1100, FAIL), (881, OK), (880, WARN), (800, FAIL),
])
def test_stats_rollup_status_boundaries(published, want, th):
    assert rules.stats_rollup_status(published, 22, 900, 1000, False, th)[0] == want


@pytest.mark.parametrize("published,days,before,through,behind,want", [
    (500, 2, 200, 200, True, INFO),  # before the daily rollup
    (500, 0, 0, 0, True, INFO), (500, 0, 0, 0, False, INFO),  # the same on the 1st, whatever the file's age
    (500, 2, 0, 0, True, FAIL), (500, 2, 0, 0, False, FAIL),  # complete days without their package counts
    (500, 2, 0, 600, True, FAIL),  # only the last day has them
    (500, 0, 0, 600, False, OK),  # the 1st, after the rollup
    (0, 0, 0, 600, False, FAIL), (0, 2, 0, 0, False, FAIL), (0, 2, 200, 200, True, FAIL),
])
def test_stats_rollup_status_zero_or_behind(published, days, before, through, behind, want, th):
    assert rules.stats_rollup_status(published, days, before, through, behind, th)[0] == want


@pytest.mark.parametrize("name", ["download stats back to 2009", "package download stats for 2019"])
def test_stats_history_endpoints(name, th):
    cfg = tomllib.loads((Path(__file__).parents[1] / "config.toml").read_text())
    ep = next(e for e in cfg["endpoints"] if e["name"] == name)
    body = f"Year\tMonth\tNb_of_distinct_IPs\tNb_of_downloads\n{ep['expect_body_contains']}"
    assert rules.endpoint_status(ep, 200, body.encode(), 100, None, th)[0] == OK
    truncated = b"Year\tMonth\tNb_of_distinct_IPs\tNb_of_downloads\n2020\tall\t1\t1"
    assert rules.endpoint_status(ep, 200, truncated, 100, None, th)[0] == FAIL
    assert rules.endpoint_status(ep, 404, b"", 100, None, th)[0] == FAIL
