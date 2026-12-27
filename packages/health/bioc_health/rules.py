"""Pure classification functions. No I/O and no duckdb, so tests need neither.

`th` is always the `[thresholds]` table of config.toml.
"""

from __future__ import annotations

import calendar
import json
import re
from datetime import date, datetime
from itertools import zip_longest

from .model import Status

# Float comparisons on derived ratios (0.55 - 0.40 = 0.15000000000000002) must not
# flip a boundary; compare after rounding to this many places.
_PLACES = 9


def _ge(a: float, b: float) -> bool:
    return round(a, _PLACES) >= round(b, _PLACES)


# --- host ---------------------------------------------------------------------------


def disk_status(free_pct: float, th: dict) -> Status:
    if free_pct < th["disk_free_fail_pct"]:
        return Status.FAIL
    if free_pct < th["disk_free_warn_pct"]:
        return Status.WARN
    return Status.OK


def log_accumulation_status(n_files: int, n_bytes: int, th: dict) -> Status:
    if n_files > th["log_files_warn"] or n_bytes > th["log_bytes_warn"]:
        return Status.WARN
    return Status.OK


# --- endpoints ----------------------------------------------------------------------


def endpoint_status(
    ep: dict, status: int | None, body: bytes, elapsed_ms: float, error: str | None, th: dict
) -> tuple[Status, str]:
    """Classify one probe of a `[[endpoints]]` entry; returns (status, reason)."""
    if error is not None:
        return Status.FAIL, f"request failed: {error}"
    if status != ep["expect_status"]:
        return Status.FAIL, f"HTTP {status}, expected {ep['expect_status']}"
    text = body.decode("utf-8", "replace")
    prefix = ep.get("expect_body_prefix")
    if prefix is not None and not text.lstrip().startswith(prefix):
        return Status.FAIL, f"body does not start with {prefix!r}"
    contains = ep.get("expect_body_contains")
    if contains is not None and contains not in text:
        return Status.FAIL, f"body does not contain {contains!r}"
    if elapsed_ms > th["endpoint_slow_ms"]:
        return Status.WARN, f"slow: {elapsed_ms:.0f} ms"
    return Status.OK, f"HTTP {status} in {elapsed_ms:.0f} ms"


# --- systemd ------------------------------------------------------------------------


def unit_status(
    active_state: str, last_job_result: str | None, failures: int, since: str | None = None
) -> tuple[Status, str]:
    """(status, title) for a service. The title omits the unit name. `since` is when the
    unit entered its current state; a failed state lasts until reset-failed, so say how long."""
    if active_state == "failed" or last_job_result == "failed":
        when = f" since {since}" if since and active_state == "failed" else ""
        return Status.FAIL, f"failed{when} (state {active_state}, last job {last_job_result})"
    if active_state in ("activating", "reloading"):
        return Status.INFO, f"running ({active_state})"
    if failures > 0:
        return Status.WARN, f"recovered: {failures} failures in last 24h"
    return Status.OK, f"ok ({active_state})"


def timer_status(active: bool) -> Status:
    return Status.OK if active else Status.FAIL


# --- checkouts ----------------------------------------------------------------------


def checkout_status(
    branch: str | None, default: str, head: str, tip: str, dirty: int,
    changed_here: int | None = None, here: str = ".",
) -> tuple[Status, str]:
    """`changed_here`: files under the unit's directory (`here`) that differ between HEAD and
    tip; None when unknown. A checkout behind only on other paths runs current code: info."""
    if not branch:
        return Status.FAIL, f"detached HEAD; units run this tree, expected {default}"
    if branch != default:
        return Status.FAIL, f"on branch {branch}, not {default}; units run this tree"
    if head != tip and changed_here == 0:
        return Status.INFO, f"HEAD behind GitHub {default} tip; nothing under {here} changed"
    if head != tip:
        n = "" if changed_here is None else f"; {changed_here} file(s) under {here} changed"
        return Status.WARN, f"HEAD differs from GitHub {default} tip{n}"
    if dirty > 0:
        return Status.WARN, f"{dirty} uncommitted changes to tracked files"
    return Status.OK, f"on {default} at GitHub tip, clean"


# --- issues / PRs -------------------------------------------------------------------

_BAD_CHECK = {"FAILURE", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE", "ERROR"}


def pr_checks_failing(rollup: list[dict] | None) -> list[str]:
    """Names of failing checks in a `statusCheckRollup` (CheckRuns and StatusContexts)."""
    out = []
    for c in rollup or []:
        verdict = c.get("conclusion") or c.get("state") or ""
        if verdict.upper() in _BAD_CHECK:
            out.append(c.get("name") or c.get("context") or "?")
    return out


def pr_status(
    failing_checks: list[str], mergeable: str | None, updated_age_days: float, is_draft: bool,
    th: dict,
) -> tuple[Status, str]:
    problems = []
    if failing_checks:
        problems.append("failing checks: " + ", ".join(failing_checks))
    if mergeable == "CONFLICTING":
        problems.append("merge conflicts")
    if problems:
        return Status.WARN, "; ".join(problems)
    if not is_draft and updated_age_days > th["pr_stale_days"]:
        return Status.INFO, f"no activity for {updated_age_days:.0f} days"
    return Status.OK, "ok"


# --- actions ------------------------------------------------------------------------

FAILED_CONCLUSIONS = {"failure", "timed_out", "startup_failure"}


def actions_status(
    conclusion: str | None, experimental: bool, age_days: float | None = None,
    max_age_days: float | None = None,
) -> Status:
    """`age_days`: age of the latest completed run. Past `max_age_days` it is history, not state."""
    if conclusion is None:
        return Status.INFO
    if conclusion in ("success", "skipped", "neutral"):
        return Status.OK
    if age_days is not None and max_age_days is not None and age_days > max_age_days:
        return Status.INFO
    if conclusion in FAILED_CONCLUSIONS:
        return Status.WARN if experimental else Status.FAIL
    return Status.WARN  # cancelled, action_required, anything new


def cron_period_hours(expr: str) -> float:
    """Coarse period of a five-field cron. Errs short, which only makes staleness stricter."""
    _m, h, dom, _mon, dow = expr.split()
    if dow != "*":
        return 168
    if dom != "*":
        return 744
    if re.fullmatch(r"\d+", h):
        return 24
    if m := re.fullmatch(r"\*/(\d+)", h):
        return int(m[1])
    return 1


def schedule_stale(
    newest_run_at: datetime | None, now: datetime, period_h: float, grace_h: float
) -> bool:
    if newest_run_at is None:
        return True
    return (now - newest_run_at).total_seconds() / 3600 > 2 * period_h + grace_h


# --- access logs --------------------------------------------------------------------


def parquet_lag_status(lag_hours: float, th: dict) -> Status:
    if lag_hours >= th["parquet_lag_fail_hours"]:
        return Status.FAIL
    if lag_hours >= th["parquet_lag_warn_hours"]:
        return Status.WARN
    return Status.OK


def volume_status(n: int, baseline_median: float | None, th: dict) -> Status:
    if n == 0:
        return Status.FAIL
    if not baseline_median:
        return Status.INFO
    ratio = n / baseline_median
    if ratio < th["volume_ratio_low"] or ratio > th["volume_ratio_high"]:
        return Status.WARN
    return Status.OK


def _share(num: int, den: int) -> float | None:
    return num / den if den else None


def traffic_quality(
    cur: dict, base: dict | None, hourly: list[dict], th: dict
) -> list[tuple[Status, str, str]]:
    """24 h quality against the baseline: (status, check id, title) per check.

    `cur`/`base` carry totals n, n5xx, n404, hit, hitmiss and p95; `hourly` carries
    per-hour n and n5xx. An empty baseline leaves only the absolute 5xx rule.
    """
    out: list[tuple[Status, str, str]] = []

    s5 = _share(cur["n5xx"], cur["n"]) or 0.0
    hot = [
        h for h in hourly
        if h["n"] >= th["err5xx_hour_min_requests"]
        and _ge(h["n5xx"] / h["n"], th["err5xx_hour_share_warn"])
    ]
    if _ge(s5, th["err5xx_share_fail"]):
        out.append((Status.FAIL, "5xx", f"5xx share {s5:.3%} over 24h"))
    elif _ge(s5, th["err5xx_share_warn"]):
        out.append((Status.WARN, "5xx", f"5xx share {s5:.3%} over 24h"))
    elif hot:
        out.append((Status.WARN, "5xx", f"5xx share >= {th['err5xx_hour_share_warn']:.0%} in {len(hot)} hour(s)"))
    else:
        out.append((Status.OK, "5xx", f"5xx share {s5:.3%} over 24h"))

    if not base or not base.get("n"):
        for check in ("cache", "404", "latency"):
            out.append((Status.INFO, check, "no baseline"))
        return out

    cur_hit, base_hit = _share(cur["hit"], cur["hitmiss"]), _share(base["hit"], base["hitmiss"])
    if cur_hit is None or base_hit is None:
        out.append((Status.INFO, "cache", "no HIT/MISS requests to compare"))
    else:
        drop = (base_hit - cur_hit) * 100
        st = Status.WARN if _ge(drop, th["hit_ratio_drop_points"]) else Status.OK
        out.append((st, "cache", f"hit ratio {cur_hit:.1%} vs baseline {base_hit:.1%}"))

    c404, b404 = cur["n404"] / cur["n"], base["n404"] / base["n"]
    rise = (c404 - b404) * 100
    st = Status.WARN if _ge(rise, th["share404_rise_points"]) else Status.OK
    out.append((st, "404", f"404 share {c404:.1%} vs baseline {b404:.1%}"))

    cp, bp = cur.get("p95"), base.get("p95")
    if cp is None or not bp:
        out.append((Status.INFO, "latency", "no p95 to compare"))
    else:
        st = Status.WARN if cp > th["p95_ratio_warn"] * bp else Status.OK
        out.append((st, "latency", f"p95 time_taken {cp:.2f}s vs baseline {bp:.2f}s"))
    return out


def rollup_age_status(grain: str, age_h: float, th: dict) -> Status:
    warn, fail = th["rollup_age_hours"][grain]
    if age_h >= fail:
        return Status.FAIL
    if age_h >= warn:
        return Status.WARN
    return Status.OK


def stats_as_of_status(as_of: date, today: date, th: dict) -> Status:
    age = (today - as_of).days
    if age > th["stats_as_of_fail_days"]:
        return Status.FAIL
    if age > th["stats_as_of_warn_days"]:
        return Status.WARN
    return Status.OK


# --- published download stats --------------------------------------------------------


def parse_stats_tab(text: str) -> dict[tuple[int, int], int]:
    """(year, month) -> downloads from a /packages/stats/ .tab file; 'all' rows skipped."""
    out = {}
    for line in text.splitlines()[1:]:
        f = line.split("\t")
        if len(f) == 4 and f[1] in calendar.month_abbr[1:]:
            out[int(f[0]), list(calendar.month_abbr).index(f[1])] = int(f[3])
    return out


def stats_month_too_early(today: date, th: dict) -> bool:
    return today.day - 1 < th["stats_month_min_days"]


def stats_month_status(downloads: dict[tuple[int, int], int], today: date, th: dict) -> tuple[Status, str]:
    """This month's published downloads against last month's, pro-rated to the complete days
    so far. Catches a month that stops counting (bioc-infrastructure#114), not a slow one.
    Pro-rating assumes the file covers every complete day; generation runs daily, so early in
    the month a day of lag alone can push the ratio under the warn line (a WARN, not a FAIL)."""
    if stats_month_too_early(today, th):
        return Status.OK, f"day {today.day}: too early in the month to compare"
    days = today.day - 1
    prev = (today.year, today.month - 1) if today.month > 1 else (today.year - 1, 12)
    cur, last = downloads.get((today.year, today.month)), downloads.get(prev)
    if cur is None or last is None:
        return Status.FAIL, "no row for this month or last"
    if not last:
        return Status.INFO, "no downloads last month to compare with"
    expected = last * days / calendar.monthrange(*prev)[1]
    ratio = cur / expected
    reason = f"{cur:,} downloads this month, {expected:,.0f} expected from last month ({ratio:.2f}x)"
    if ratio < th["stats_month_ratio_fail"]:
        return Status.FAIL, reason
    if ratio < th["stats_month_ratio_warn"]:
        return Status.WARN, reason
    return Status.OK, reason


def parse_stats_page_date(text: str) -> date:
    """The day in a /packages/stats/ page's "Data as of Wed. 23 Dec 2026" line."""
    m = re.search(r"Data as of \w+\. (\d+ \w+ \d{4})", text)
    if not m:  # not an older page but a wrong one, so no grace period
        raise ValueError("no 'Data as of' date")
    return datetime.strptime(m[1], "%d %b %Y").date()


def stats_served_status(served: str, generated: str, age_h: float, th: dict) -> tuple[Status, str]:
    """Text read from bioconductor.org against the same text in the generated tree.
    `age_h`: hours since the tree was generated; the upload and the edge cache need some."""
    if served == generated:
        return Status.OK, "as generated"
    s, g = next((s, g) for s, g in zip_longest(served.split("\n"), generated.split("\n")) if s != g)
    reason = f"{s!r:.80}, but {g!r:.80} was generated {age_h:.1f} h ago (first difference)"
    return (Status.INFO if age_h < th["stats_upload_grace_hours"] else Status.FAIL), reason


def stats_upload_status(
    generated: int, missing: int, stale: int, extra: int, age_h: float, th: dict
) -> tuple[Status, str]:
    """Generated files that are not in R2, those whose contents there differ, and `extra` files
    in R2 that are no longer generated: many of those mean an incomplete tree."""
    if not generated:
        return Status.FAIL, "the generated tree has no files"
    reason = (f"{missing:,} of {generated:,} generated files missing, {stale:,} outdated, "
              f"{extra:,} no longer generated; {age_h:.1f} h after generation")
    if (missing or stale) and age_h >= th["stats_upload_grace_hours"]:
        return Status.FAIL, reason
    if extra >= th["stats_upload_extra_warn"]:
        return Status.WARN, reason
    return (Status.INFO if missing or stale else Status.OK), reason


def stats_rollup_status(
    published: int, days: int, before: int, through: int, behind: bool, th: dict
) -> tuple[Status, str]:
    """This month's downloads in the stats against the traffic rollups' count of the same
    requests, so a changed definition shows. The stats end partway through their last day and
    the rollup later, so the total belongs between the rollup's sum `before` that day and
    `through` it. `days`: the month's days before that one that the rollup has any traffic for,
    so it should have their downloads too, whatever its file's age. `behind`: the rollup was
    written before the stats, so it can end earlier."""
    if not published:  # their last day is the last one with a download, so there is at least one
        return Status.FAIL, "no downloads this month"
    if days and not before:
        return Status.FAIL, f"{published:,} downloads this month, but none in the rollup's {days} complete days"
    if not through:  # as on the 1st, before that day's rollup
        return Status.INFO, "the rollup has no complete day of this month; not compared"
    if behind:  # a rollup that stays behind is access_logs' finding
        return Status.INFO, "the rollup is older than this tree; not compared"
    drift = max(before - published, published - through, 0) / through
    reason = f"{published:,} downloads this month, {before:,} to {through:,} in the rollup ({drift:.1%} outside)"
    if _ge(drift, th["stats_rollup_drift_fail"]):
        return Status.FAIL, reason
    return (Status.WARN if _ge(drift, th["stats_rollup_drift_warn"]) else Status.OK), reason


# --- freshness of what the operations host publishes ---------------------------------


def parse_manifest_generated(body: bytes) -> datetime:
    """`generated` in the mirror manifest's index.json."""
    return datetime.fromisoformat(json.loads(body)["generated"])


def freshness_status(check: str, age_h: float, th: dict) -> tuple[Status, str]:
    """A date in the future, past what clocks differ by, would pass as fresh until it came: fail."""
    warn, fail = th["freshness_age_hours"][check]
    if age_h < -th["freshness_clock_skew_minutes"] / 60:
        return Status.FAIL, f"{-age_h:.1f} h in the future"
    reason = f"{max(age_h, 0):.1f} h old"
    if age_h >= fail:
        return Status.FAIL, f"{reason}, limit {fail} h"
    return (Status.WARN if age_h >= warn else Status.OK), reason


# --- registry-next ------------------------------------------------------------------


def registry_cron_status(newest_at: datetime | None, now: datetime, th: dict) -> Status:
    """Fail when no cron step has run within registry_cron_stale_minutes."""
    if newest_at is None or (now - newest_at).total_seconds() / 60 > th["registry_cron_stale_minutes"]:
        return Status.FAIL
    return Status.OK


def capture_margin_status(margin_days: float | None, th: dict) -> Status:
    """Days until the oldest pending capture expires upstream; None: nothing pending."""
    if margin_days is None:
        return Status.OK
    if margin_days < th["capture_margin_fail_days"]:
        return Status.FAIL
    if margin_days < th["capture_margin_warn_days"]:
        return Status.WARN
    return Status.OK


def observation_lag_status(lag_hours: float, th: dict) -> Status:
    """Hours the newest observation has waited unprocessed (0 once processed)."""
    return Status.WARN if lag_hours > th["observation_lag_warn_hours"] else Status.OK


# --- expected against published -------------------------------------------------------


def expected_age_status(hours: float, th: dict) -> Status:
    """Hours the oldest build has gone unnoticed, or the oldest approval unpublished (0: none)."""
    if hours > th["expected_missed_fail_hours"]:
        return Status.FAIL
    return Status.WARN if hours > th["expected_missed_warn_hours"] else Status.OK


def expected_quiet_status(hours: float | None, th: dict) -> Status:
    """Hours since r-universe last published a build or a failure; None: it lists none."""
    if hours is None or hours > th["expected_universe_quiet_fail_hours"]:
        return Status.FAIL
    return Status.WARN if hours > th["expected_universe_quiet_warn_hours"] else Status.OK


def expected_unbuilt_status(unbuilt: int, recent: int, th: dict) -> Status:
    """A few packages always lag; most of them lagging is r-universe not following commits."""
    if not unbuilt:
        return Status.OK
    if recent < th["expected_unbuilt_min_packages"]:
        return Status.INFO
    share = unbuilt / recent
    if _ge(share, th["expected_unbuilt_share_fail"]):
        return Status.FAIL
    return Status.WARN if _ge(share, th["expected_unbuilt_share_warn"]) else Status.INFO


def expected_silent_status(n: int, th: dict) -> Status:
    """Manifest packages the registry says nothing about. A few are never built upstream."""
    if n > th["expected_unexplained_fail"]:
        return Status.FAIL
    if n > th["expected_unexplained_warn"]:
        return Status.WARN
    return Status.INFO if n else Status.OK
