"""bioc-registry-next's public GET /status: the cron's last outcome per step, the capture
queue's margin before GitHub deletes what is still pending, observation lag and coverage."""

from __future__ import annotations

import json
import urllib.error
import urllib.request
from datetime import datetime

from .. import rules
from ..model import Finding, SourceResult, Status

NAME = "registry_next"
USER_AGENT = "bioc-health/1 (+https://github.com/seandavi/bioc-infrastructure)"
TIMEOUT_S = 30


def _fetch(url: str) -> dict:
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(req, timeout=TIMEOUT_S) as resp:
        return json.load(resp)


def _ts(s: str | None) -> datetime | None:
    return datetime.fromisoformat(s.replace("Z", "+00:00")) if s else None


def collect(cfg: dict, now: datetime) -> SourceResult:
    url = cfg["registry_next"]["url"]
    try:
        doc = _fetch(url)
    except (urllib.error.URLError, OSError, ValueError) as exc:
        reason = f"HTTP {exc.code}" if isinstance(exc, urllib.error.HTTPError) else str(getattr(exc, "reason", exc))
        return SourceResult(NAME, [Finding(f"{NAME}/status/fetch", NAME, Status.FAIL,
                                           f"GET /status failed: {reason}", refs=[url])], {})
    return SourceResult(NAME, evaluate(doc, now, cfg["thresholds"], url), doc)


def evaluate(doc: dict, now: datetime, th: dict, url: str) -> list[Finding]:
    findings = []
    cron = doc["cron"]
    newest = max((_ts(c["at"]) for c in cron), default=None)
    st = rules.registry_cron_status(newest, now, th)
    age = "never" if newest is None else f"{(now - newest).total_seconds() / 60:.0f} min ago"
    findings.append(Finding(f"{NAME}/cron/last-run", NAME, st, f"cron last ran {age}",
                            evidence={"newest_at": newest.isoformat() if newest else None}, refs=[url]))
    for c in cron:
        findings.append(Finding(
            f"{NAME}/cron/{c['step']}", NAME, Status.OK if c["ok"] else Status.WARN,
            f"cron step {c['step']}: {'ok' if c['ok'] else 'not ok'} at {c['at'][:16]}",
            detail=None if c["ok"] else json.dumps(c["detail"]), evidence=c,
        ))

    cap = doc["capture"]
    oldest = _ts(cap["oldest_pending_expires_at"])
    # From the report's now, not the Worker's margin_days, so a --now rerun is reproducible.
    margin = None if oldest is None else (oldest - now).total_seconds() / 86400
    findings.append(Finding(
        f"{NAME}/capture/margin", NAME, rules.capture_margin_status(margin, th),
        "capture: nothing pending" if margin is None
        else f"capture: oldest pending expires upstream in {margin:.1f} days",
        evidence={"oldest_pending_expires_at": cap["oldest_pending_expires_at"]},
    ))
    # ponytail: "gone grew" is read as gone in the last 24 hours, from /status alone, so the
    # source keeps no state between reports. Compare with the previous bundle if that is too coarse.
    gone = sum(q["last_24h"] for q in cap["queue"] if q["status"] == "gone")
    findings.append(Finding(
        f"{NAME}/capture/gone", NAME, Status.WARN if gone else Status.OK,
        f"capture: {gone} gone upstream uncaptured in the last 24 h",
        evidence={"queue": cap["queue"]},
    ))

    for o in doc["observations"]:
        lag = 0.0 if o["processed_at"] else (now - _ts(o["obs_ts"])).total_seconds() / 3600
        findings.append(Finding(
            f"{NAME}/observe/{o['universe']}", NAME, rules.observation_lag_status(lag, th),
            f"{o['universe']}: newest observation {'processed' if o['processed_at'] else f'unprocessed for {lag:.1f} h'}",
            evidence=o,
        ))

    for v in doc["coverage"]:
        pubs = sum(v["publications"].values())
        findings.append(Finding(
            f"{NAME}/coverage/{v['role']}", NAME, Status.INFO,
            f"{v['role']} {v['bioc_version']}: {pubs} published, {v['blocked']} blocked",
            evidence=v,
        ))
    return findings
