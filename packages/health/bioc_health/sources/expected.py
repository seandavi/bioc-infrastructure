"""What should be published against what registry-next has, for release and devel (#379).

Three records of the same packages, kept by different systems: Bioconductor's git (the manifest
and the commit feeds), r-universe (what it built) and registry-next (what it saw and decided, in
each repository's checks.json). A package the registry blocks, or whose build failed, is accounted
for; one that has silently stopped moving is what this finds.
"""

from __future__ import annotations

import json
import re
import tempfile
import urllib.request
import xml.etree.ElementTree as ET
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from pathlib import Path

from .. import rules
from ..model import Finding, SourceResult, Status
from ..run import run

NAME = "expected"
USER_AGENT = "bioc-health/1 (+https://github.com/seandavi/bioc-infrastructure)"
TIMEOUT_S = 180
REPOS = ("bioc", "data/annotation", "data/experiment", "workflows", "books")
MANIFEST_FILES = ("software", "data-annotation", "data-experiment", "workflows", "books")
# _failure holds a commit and a date only when _commit and _created are asked for too.
UNIVERSE_FIELDS = "RemoteRef,RemoteSha,_published,_created,_commit,_failure"


def _fetch(url: str) -> bytes:
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(req, timeout=TIMEOUT_S) as resp:
        return resp.read()


def _manifest(url: str, branch: str) -> set[str]:
    with tempfile.TemporaryDirectory() as d:
        run(["git", "clone", "--quiet", "--depth", "1", "--branch", branch, url, d], timeout=TIMEOUT_S)
        return {p for f in MANIFEST_FILES
                for p in re.findall(r"^Package:\s*(\S+)", (Path(d) / f"{f}.txt").read_text(), re.M)}


def parse_feed(xml: bytes) -> dict[str, tuple[datetime, str]]:
    """Each package's newest commit: (commit date, sha). The feed is newest first, but not relied on."""
    newest: dict[str, tuple[datetime, str]] = {}
    for item in ET.fromstring(xml).iter("item"):
        pkg = item.findtext("title", "").strip()
        at = datetime.strptime(item.findtext("pubDate", "").strip(), "%Y-%m-%d %H:%M:%S %z")
        if pkg not in newest or at > newest[pkg][0]:
            newest[pkg] = (at, item.findtext("guid", "").strip())
    return newest


def _ts(s: str) -> datetime:
    return datetime.fromisoformat(s.replace("Z", "+00:00"))


def _hours(now: datetime, then: datetime) -> float:
    return (now - then).total_seconds() / 3600


def collect(cfg: dict, now: datetime) -> SourceResult:
    c = cfg["expected"]
    versions = json.loads(_fetch(f"{c['packages_url']}/versions.json"))
    findings, data = [], {"versions": []}
    with ThreadPoolExecutor(max_workers=6) as pool:
        for role in ("release", "devel"):
            v = versions[role]
            universe = versions["versions"][v]["universe"]
            if universe is None:  # during a release roll a role's version may have no universe
                findings.append(Finding(f"{NAME}/{role}/universe", NAME, Status.WARN,
                                        f"{role} {v}: no r-universe universe builds it, so nothing is compared"))
                continue
            branch = "devel" if role == "devel" else "RELEASE_" + v.replace(".", "_")
            manifest = pool.submit(_manifest, c["manifest_url"], branch)
            feed = pool.submit(_fetch, c[f"{role}_feed"])
            # Before the registry's files, so that a build published in between is not one it missed.
            built = json.loads(_fetch(
                f"https://{universe}.r-universe.dev/api/packages?limit=100000&fields={UNIVERSE_FIELDS}"))
            checks = {}
            for doc in pool.map(lambda r, v=v: json.loads(_fetch(f"{c['packages_url']}/{v}/{r}/checks.json")), REPOS):
                checks.update(doc["packages"])
            fs, row = evaluate(role, v, manifest.result(), parse_feed(feed.result()), built, checks, now,
                               cfg["thresholds"])
            findings += fs
            data["versions"].append(row)
    return SourceResult(NAME, findings, data)


def _names(names: list[str], n: int = 8) -> str:
    return ", ".join(names[:n]) + (f" and {len(names) - n} more" if len(names) > n else "")


def evaluate(role: str, version: str, manifest: set[str], feed: dict[str, tuple[datetime, str]],
             built: list[dict], checks: dict[str, dict], now: datetime, th: dict) -> tuple[list[Finding], dict]:
    findings: list[Finding] = []

    def add(check: str, status: Status, title: str, **evidence):
        findings.append(Finding(f"{NAME}/{role}/{check}", NAME, status, f"{role} {version}: {title}",
                                evidence=evidence))

    # Every commit the registry shows any trace of, whatever it decided.
    seen = {p: {j.get("commit") for j in x.get("jobs") or []} | {(x.get("failure") or {}).get("commit")}
            for p, x in checks.items()}
    # A universe also holds leftovers: the previous release's build of a package not built since.
    ref = "RELEASE_" + version.replace(".", "_")

    def of_version(r: dict) -> bool:
        got = r.get("RemoteRef") or ""
        return got == ref if role == "release" else bool(got) and not got.startswith("RELEASE_")

    # 1. r-universe built it, and the registry has no trace of it.
    missed: dict[str, float] = {}
    for r in built:
        p, fail = r["Package"], r.get("_failure")
        if of_version(r) and r.get("RemoteSha") and r["RemoteSha"] not in seen.get(p, set()):
            missed[p] = _hours(now, _ts(r["_published"]))
        if fail and fail["commit"]["id"] not in seen.get(p, set()):
            missed[p] = max(missed.get(p, 0.0), _hours(now, _ts(fail["date"])))
    late = sorted((p for p, h in missed.items() if h > th["expected_missed_warn_hours"]), key=lambda p: -missed[p])
    oldest = max(missed.values(), default=0.0)
    add("missed-builds", rules.expected_age_status(oldest, th),
        f"the registry has no trace of {len(late)} r-universe build(s), the oldest from {oldest:.0f} h ago: {_names(late)}"
        if late else f"every r-universe build over {th['expected_missed_warn_hours']} h old is in the registry",
        hours={p: round(missed[p], 1) for p in late})

    # 2. The gate let it through, and it is not what is published.
    stuck = {p: _hours(now, _ts(x["gate"]["decided_at"])) for p, x in checks.items()
             if (x.get("gate") or {}).get("propagate")
             and (x.get("published") or {}).get("version") != x["gate"]["version"]}
    late = sorted((p for p, h in stuck.items() if h > th["expected_missed_warn_hours"]), key=lambda p: -stuck[p])
    add("approved-unpublished", rules.expected_age_status(max(stuck.values(), default=0.0), th),
        f"{len(late)} approved but not published: {_names(late)}" if late else "everything approved is published",
        hours={p: round(stuck[p], 1) for p in late})

    # 3. r-universe itself: is it building, does it know the packages, does it follow the commits?
    times = [_ts(r["_published"]) for r in built if r.get("_published")]
    times += [_ts(r["_failure"]["date"]) for r in built if r.get("_failure")]
    quiet = _hours(now, max(times)) if times else None
    add("universe-quiet", rules.expected_quiet_status(quiet, th),
        "r-universe lists no builds" if quiet is None else f"r-universe's newest build is {quiet:.0f} h old")
    known = {r["Package"] for r in built}
    share = len(manifest & known) / len(manifest)
    add("universe-coverage", Status.FAIL if share < th["expected_universe_share_fail"] else Status.OK,
        f"r-universe has a record of {len(manifest & known)} of the manifest's {len(manifest)} packages")
    lo, hi = th["expected_commit_min_hours"], th["expected_commit_max_hours"]
    recent = {p: sha for p, (at, sha) in feed.items() if p in manifest and lo <= _hours(now, at) <= hi}
    by_universe = {r["Package"]: r.get("RemoteSha") for r in built}
    unbuilt = sorted(p for p, sha in recent.items() if sha not in seen.get(p, set()) and sha != by_universe.get(p))
    add("commits-unbuilt", rules.expected_unbuilt_status(len(unbuilt), len(recent), th),
        f"{len(unbuilt)} of {len(recent)} packages last committed to {lo} to {hi} h ago are not built from that commit"
        + (f": {_names(unbuilt)}" if unbuilt else ""), packages=unbuilt)
    feed_days = min((_hours(now, at) for at, _ in feed.values()), default=float("inf")) / 24
    add("feed", Status.WARN if feed_days > th["expected_feed_quiet_warn_days"] else Status.OK,
        f"the newest commit in Bioconductor's feed is {feed_days:.1f} days old")

    # 4. Every package Bioconductor lists is published, or the registry says why it is not.
    counts: dict[str, int] = defaultdict(int)
    silent = []
    for p in sorted(manifest):
        x = checks.get(p) or {}
        if x.get("published"):
            counts["published"] += 1
        elif (x.get("gate") or {}).get("propagate") is False:
            counts["blocked"] += 1
        elif x.get("failure"):
            counts["failed"] += 1
        else:
            silent.append(p)
    n = rules.expected_silent_status(len(silent), th)
    add("unexplained", n, f"{len(silent)} of the manifest's {len(manifest)} packages are not in the registry, "
        f"published, blocked or failed: {_names(silent)}" if silent
        else "every package in the manifest is published, or the registry says why not",
        packages=silent, not_in_universe=[p for p in silent if p not in known])

    row = {"role": role, "version": version, "manifest": len(manifest), "published": counts["published"],
           "blocked": counts["blocked"], "failed": counts["failed"], "unexplained": len(silent),
           "missed": len(missed), "unbuilt": len(unbuilt)}
    return findings, row
