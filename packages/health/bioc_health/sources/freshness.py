"""How old the things a host's timers publish are, from public GETs alone, so it can run where
that host's failure cannot stop it: the mirror manifest (hourly), the site data snapshot
(nightly) and the download stats (daily) (#462)."""

from __future__ import annotations

from datetime import datetime, time, timezone
from email.utils import parsedate_to_datetime

from .. import rules
from ..model import Finding, SourceResult, Status
from .endpoints import _probe

NAME = "freshness"


def _manifest_at(r: dict) -> datetime:
    return rules.parse_manifest_generated(r["body"])


def _site_data_at(r: dict) -> datetime:
    return parsedate_to_datetime(r["last_modified"])


def _stats_at(r: dict) -> datetime:
    day = rules.parse_stats_page_date(r["body"].decode("utf-8", "replace"))
    return datetime.combine(day, time(), timezone.utc)


def collect(cfg: dict, now: datetime) -> SourceResult:
    fc, th = cfg["freshness"], cfg["thresholds"]
    findings = [
        # The whole index is parsed, and it grows with the symlink map (14 KB in December 2026).
        _check("manifest", "mirror manifest", {"url": fc["manifest_url"], "max_body": 1 << 20},
               200, _manifest_at, now, th),
        # One byte of 37 MB. A range also goes past the edge cache, which nothing purges for this
        # file: a HEAD could answer with the date of a copy cached months ago.
        _check("site_data", "site data snapshot", {"url": fc["site_data_url"], "range": "bytes=0-0"},
               206, _site_data_at, now, th),
        _check("stats", "download stats", {"url": fc["stats_url"]}, 200, _stats_at, now, th),
    ]
    return SourceResult(NAME, findings, {"checks": [f.evidence | {"status": str(f.status)} for f in findings]})


def _check(check: str, title: str, ep: dict, expect_status: int, parse, now: datetime, th: dict) -> Finding:
    fid, evidence = f"{NAME}/{check}/age", {"check": check, "at": None, "age_h": None}
    r = _probe(ep)
    st, reason = rules.endpoint_status({"expect_status": expect_status}, r["status"], r["body"],
                                       r["elapsed_ms"], r["error"], th)
    if st >= Status.FAIL:
        return Finding(fid, NAME, st, f"{title}: {reason}", evidence=evidence, refs=[ep["url"]])
    try:
        at = parse(r)
        if at.tzinfo is None:
            raise ValueError(f"no time zone in {at}")
        at = at.astimezone(timezone.utc)
    except (KeyError, TypeError, ValueError) as exc:  # no date is no proof that anything ran
        return Finding(fid, NAME, Status.FAIL, f"{title}: no usable date: {exc!r}", evidence=evidence, refs=[ep["url"]])
    age_h = (now - at).total_seconds() / 3600
    st, reason = rules.freshness_status(check, age_h, th)
    return Finding(fid, NAME, st, f"{title}: {reason}, dated {at:%Y-%m-%d %H:%M}",
                   evidence=evidence | {"at": at.isoformat(), "age_h": round(age_h, 1)}, refs=[ep["url"]])
