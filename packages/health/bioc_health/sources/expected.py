"""What should be published against what registry-next has, for what r-universe builds, release and devel (#379).

Three records of the same packages, kept by different systems: Bioconductor's git (the manifest
and the commit feeds), r-universe (what it built) and registry-next (what it saw and decided, in
each repository's checks.json). A package the registry blocks, or whose build failed, is accounted
for; one that has silently stopped moving is what this finds.
"""

from __future__ import annotations

import json
import re
import tempfile
import urllib.error
import urllib.request
import xml.etree.ElementTree as ET
from collections import defaultdict
from collections.abc import Callable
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
# _failure holds a job, a commit and a date only when _jobs, _commit and _created are asked for too.
UNIVERSE_FIELDS = "RemoteRef,RemoteSha,_published,_created,_commit,_jobs,_failure"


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


def _job_known(url: str) -> Callable[[int], bool]:
    """Whether the registry has a job at all, under whatever version."""
    def known(job: int) -> bool:
        try:
            _fetch(f"{url}/{job}")
        except urllib.error.HTTPError as exc:
            if exc.code == 404:
                return False
            raise
        return True
    return known


def collect(cfg: dict, now: datetime) -> SourceResult:
    c = cfg["expected"]
    versions = json.loads(_fetch(f"{c['packages_url']}/versions.json"))
    # By universe, not by role: in a release roll r-universe builds a version ahead of the roles.
    builds = {x["universe"]: v for v, x in versions["versions"].items() if x["universe"]}
    findings, data = [], {"universes": []}
    with ThreadPoolExecutor(max_workers=6) as pool:
        for universe, role in (("bioc-release", "release"), ("bioc", "devel")):
            v = builds.get(universe)
            if v is None:
                findings.append(Finding(f"{NAME}/{universe}/version", NAME, Status.FAIL,
                                        f"{universe}: the registry maps no version to it, so nothing it builds is taken in"))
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
            fs, row = evaluate(universe, v, manifest.result(), parse_feed(feed.result()), built, checks, now,
                               cfg["thresholds"], rolling=versions[role] != v, job_known=_job_known(c["jobs_url"]))
            findings += fs
            data["universes"].append(row)
    return SourceResult(NAME, findings, data)


def _names(names: list[str], n: int = 8) -> str:
    return ", ".join(names[:n]) + (f" and {len(names) - n} more" if len(names) > n else "")


def evaluate(universe: str, version: str, manifest: set[str], feed: dict[str, tuple[datetime, str]],
             built: list[dict], checks: dict[str, dict], now: datetime, th: dict, rolling: bool = False,
             job_known: Callable[[int], bool] = lambda job: False) -> tuple[list[Finding], dict]:
    """`rolling`: r-universe builds this version ahead of the site's roles, which the commit feed follows."""
    findings: list[Finding] = []

    def add(check: str, status: Status, title: str, **evidence):
        findings.append(Finding(f"{NAME}/{universe}/{check}", NAME, status, f"{version}: {title}",
                                evidence=evidence))

    # Every build job and commit the registry shows any trace of, whatever it decided.
    traces = {p: [*(x.get("jobs") or []), x.get("failure") or {}] for p, x in checks.items()}
    jobs = {p: {t.get("job") for t in ts} for p, ts in traces.items()}
    commits = {p: {t.get("commit") for t in ts} for p, ts in traces.items()}
    ref = "RELEASE_" + version.replace(".", "_")

    def of_version(r: dict) -> bool:
        """Not a leftover: a universe keeps the previous release's build of a package not built since."""
        got = r.get("RemoteRef") or ""
        return got == ref if universe == "bioc-release" else bool(got) and not got.startswith("RELEASE_")

    def failure(r: dict) -> tuple[int | None, datetime] | None:
        f = r.get("_failure")
        return f and ((f.get("job") or {}).get("job"), _ts(f.get("date") or r["_published"]))

    # 1. r-universe built it, and the registry has no trace of it. By job, since a commit is built
    # again and again: its first build being known says nothing of the last.
    missed: dict[str, float] = {}
    current = [r for r in built if of_version(r)]
    for r in current:
        ids = {j["job"] for j in r.get("_jobs") or [] if j.get("job")}
        if ids - jobs.get(r["Package"], set()):
            missed[r["Package"]] = _hours(now, _ts(r["_published"]))
    failures = {r["Package"]: f for r in built if (f := failure(r))}
    for p, (job, at) in failures.items():
        h = _hours(now, at)
        # A failure does not say its version: one of an earlier release is under that version instead.
        if job and job not in jobs.get(p, set()) and not (h > th["expected_missed_warn_hours"] and job_known(job)):
            missed[p] = max(missed.get(p, 0.0), h)
    late = sorted((p for p, h in missed.items() if h > th["expected_missed_warn_hours"]), key=lambda p: -missed[p])
    oldest = max(missed.values(), default=0.0)
    add("missed-builds", rules.expected_age_status(oldest, th),
        f"the registry has no trace of {len(late)} r-universe build(s), the oldest from {oldest:.0f} h ago: {_names(late)}"
        if late else f"every r-universe build over {th['expected_missed_warn_hours']} h old is in the registry",
        hours={p: round(missed[p], 1) for p in late})

    # 2. The gate let it through, and it is not what is published: another version, or still the
    # copy from bioconductor.org that a build of the same version replaces.
    stuck = {p: _hours(now, _ts(x["gate"]["decided_at"])) for p, x in checks.items()
             if (x.get("gate") or {}).get("propagate")
             and ((x.get("published") or {}).get("version") != x["gate"]["version"]
                  or x["published"].get("origin") == "bioconductor")}
    late = sorted((p for p, h in stuck.items() if h > th["expected_missed_warn_hours"]), key=lambda p: -stuck[p])
    add("approved-unpublished", rules.expected_age_status(max(stuck.values(), default=0.0), th),
        f"{len(late)} approved but not published: {_names(late)}" if late else "everything approved is published",
        hours={p: round(stuck[p], 1) for p in late})

    # 3. r-universe itself: is it building this version, does it know the packages, does it follow
    # the commits? Leftovers do not count, or their rebuilds would hide that this version stopped.
    times = [_ts(r["_published"]) for r in current] + [at for _, at in failures.values()]
    quiet = _hours(now, max(times)) if times else None
    add("universe-quiet", rules.expected_quiet_status(quiet, th),
        "r-universe lists no builds" if quiet is None else f"r-universe's newest build is {quiet:.0f} h old")
    known = {r["Package"] for r in current} | failures.keys()
    share = len(manifest & known) / len(manifest)
    # A roll starts with nothing built.
    low = Status.WARN if rolling else Status.FAIL
    add("universe-coverage", low if share < th["expected_universe_share_fail"] else Status.OK,
        f"r-universe has built or tried {len(manifest & known)} of the manifest's {len(manifest)} packages")
    lo, hi = th["expected_commit_min_hours"], th["expected_commit_max_hours"]
    recent = {p: sha for p, (at, sha) in feed.items() if p in manifest and lo <= _hours(now, at) <= hi}
    by_universe = {r["Package"]: r.get("RemoteSha") for r in current}
    unbuilt = sorted(p for p, sha in recent.items() if sha not in commits.get(p, set()) and sha != by_universe.get(p))
    if rolling:
        unbuilt = []
        add("commits-unbuilt", Status.INFO, "not compared: the commit feed follows another version during a release roll")
    else:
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

    row = {"universe": universe, "version": version, "manifest": len(manifest), "published": counts["published"],
           "blocked": counts["blocked"], "failed": counts["failed"], "unexplained": len(silent),
           "missed": len(missed), "unbuilt": len(unbuilt)}
    return findings, row
