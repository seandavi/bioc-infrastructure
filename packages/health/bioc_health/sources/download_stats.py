"""The published download stats against the tree they are generated from: does
bioconductor.org serve today's files, did the whole tree reach R2, and does this month's
total for all visitors agree with the traffic rollups, which count the same downloads
separately (#117). The main tables count R users once a day (ADR 0024), which no rollup does,
so they may only not exceed that total or be zero.

Reads only: public GETs, an R2 listing, and local files."""

from __future__ import annotations

import hashlib
import subprocess
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime
from pathlib import Path

from .. import rules
from ..model import Finding, SourceResult, Status
from ..run import CommandError, run
from .endpoints import _probe

NAME = "download_stats"
UPLOADED_SUFFIXES = {".tab", ".html", ".js"}  # stats-upload's include list; DATA_AS_OF stays local
# The all-visitor tables (ADR 0024), all required once a tree has their directory.
ALL_VISITOR_TOTALS = [f"{c}_stats.tab" for c in ("bioc", "data-annotation", "data-experiment", "workflows")]
ALL_VISITOR_FILES = ["index.html", *ALL_VISITOR_TOTALS] + [
    f"{p}_{kind}.tab" for p in ("bioc", "annotation", "experiment", "workflows") for kind in ("pkg_stats", "pkg_scores")]
ROLLUP_SQL = """
SELECT count(DISTINCT t) FILTER (t < $as_of),
       coalesce(sum(downloads) FILTER (t < $as_of), 0), coalesce(sum(downloads), 0)
FROM (SELECT t, CASE WHEN dimension = 'package' AND client_class IS NULL THEN requests END AS downloads
      FROM read_parquet($path)
      WHERE t BETWEEN date_trunc('month', $as_of) AND $as_of)
"""


def collect(cfg: dict, now: datetime) -> SourceResult:
    """Every finding from one generation of the tree. The daily run swaps in a new tree, which is
    missing for a moment, so start over if that happened during the check. Runs are a day apart,
    so once is enough; a tree that is really missing raises the second time."""
    as_of_file = Path(cfg["download_stats"]["tree"]) / "DATA_AS_OF"
    try:
        generation = as_of_file.stat().st_mtime_ns
        result = _check(cfg, now)
        if as_of_file.stat().st_mtime_ns == generation:
            return result
    except OSError:
        time.sleep(1)
    return _check(cfg, now)


def _check(cfg: dict, now: datetime) -> SourceResult:
    sc, th = cfg["download_stats"], cfg["thresholds"]
    tree = Path(sc["tree"])
    as_of = date.fromisoformat((tree / "DATA_AS_OF").read_text().strip())
    generated_at = (tree / "DATA_AS_OF").stat().st_mtime
    age_h = (now.timestamp() - generated_at) / 3600
    # The file with every year: a new year's own file is a 404 until its first upload.
    tab = "bioc/bioc_stats.tab"
    findings = [
        _served("tab", sc["url"] + tab, str, (tree / tab).read_text(), age_h, th),  # all of it: any month can change
        _served("page", sc["url"], lambda text: str(rules.parse_stats_page_date(text)), str(as_of), age_h, th),
        _upload(tree, sc["r2"], age_h, th),
        _rollup(tree, sc["rollup"], as_of, generated_at, th),
    ]
    return SourceResult(NAME, findings, {
        "as_of": as_of.isoformat(), "generated_h_ago": round(age_h, 1),
        "checks": [{"check": f.id.split("/", 1)[1], "status": str(f.status), "result": f.title} for f in findings],
    })


def _served(check: str, url: str, parse, generated: str, age_h: float, th: dict) -> Finding:
    fid, title = f"{NAME}/served/{check}", f"served stats {check}"
    r = _probe({"url": url})
    if r["error"] is not None:  # the check could not run
        return Finding(fid, NAME, Status.ERROR, f"{title}: request failed: {r['error']}", refs=[url])
    if r["status"] != 200:
        return Finding(fid, NAME, Status.FAIL, f"{title}: HTTP {r['status']}", refs=[url])
    try:
        served = parse(r["body"].decode("utf-8", "replace"))
    except ValueError as exc:
        return Finding(fid, NAME, Status.FAIL, f"{title}: malformed: {exc}", refs=[url])
    st, reason = rules.stats_served_status(served, generated, age_h, th)
    return Finding(fid, NAME, st, f"{title}: {reason}", refs=[url])


def _upload(tree: Path, r2: str, age_h: float, th: dict) -> Finding:
    fid = f"{NAME}/r2/upload"
    try:
        # Names and MD5s, both from the paged listing alone, without a request per file.
        listing = run(["rclone", "lsf", "-R", "--files-only", "--fast-list", "--format", "ph",
                       "--separator", "\t", r2], timeout=300)
    except (CommandError, OSError, subprocess.TimeoutExpired) as exc:
        return Finding(fid, NAME, Status.ERROR, f"cannot list the uploaded stats: {exc}")
    uploaded = dict(line.split("\t") for line in listing.splitlines())
    files = [p for p in tree.rglob("*") if p.suffix in UPLOADED_SUFFIXES]
    with ThreadPoolExecutor(16) as pool:  # 85,000 small files: under a minute, mostly waiting on the disk
        md5s = pool.map(lambda p: hashlib.md5(p.read_bytes()).hexdigest(), files)
        generated = {str(p.relative_to(tree)): md5 for p, md5 in zip(files, md5s)}
    missing = sorted(generated.keys() - uploaded.keys())
    # Contents, as stats-upload compares them: a rerun can change files without a new data date.
    stale = sorted(k for k in generated.keys() & uploaded.keys() if generated[k] != uploaded[k])
    extra = len(uploaded.keys() - generated.keys())
    st, reason = rules.stats_upload_status(len(generated), len(missing), len(stale), extra, age_h, th)
    return Finding(fid, NAME, st, f"stats in R2: {reason}",
                   detail="\n".join((missing + stale)[:20]) or None,
                   evidence={"generated": len(generated), "missing": missing[:20], "stale": stale[:20], "extra": extra})


def _rollup(tree: Path, path: str, as_of: date, generated_at: float, th: dict) -> Finding:
    fid = f"{NAME}/rollup/downloads"
    # By directory name only: data-annotation/annotation_<year>_stats.tab is data-annotation_<year>_stats.tab again.
    main = _month([p for p in tree.glob(f"*/*_{as_of.year}_stats.tab") if p.name.startswith(f"{p.parent.name}_")], as_of)
    everyone = tree / "all-visitors"
    if everyone.is_dir():
        if missing := [f for f in ALL_VISITOR_FILES if not (everyone / f).is_file()]:
            return Finding(fid, NAME, Status.FAIL, f"generated stats: all-visitors/ lacks {', '.join(missing)}")
        published = _month([everyone / f for f in ALL_VISITOR_TOTALS], as_of)
    else:  # a tree from before ADR 0024, when the main tables counted everyone
        published = main
    if not 0 < main <= published:
        return Finding(fid, NAME, Status.FAIL, f"generated stats: {main:,} downloads by R users this month, "
                                               f"{published:,} by all visitors")
    try:
        behind = Path(path).stat().st_mtime < generated_at
        days, before, through = _rollup_sums(path, as_of)
    except Exception as exc:  # duckdb has its own error classes; the other checks still count
        return Finding(fid, NAME, Status.ERROR, f"cannot read the rollup: {exc}")
    st, reason = rules.stats_rollup_status(published, days, before, through, behind, th)
    return Finding(fid, NAME, st, f"generated stats: {reason}",
                   evidence={"published": published, "r_users": main, "rollup_days": days, "rollup_before": before, "rollup_through": through})


def _month(tables, as_of: date) -> int:
    return sum(rules.parse_stats_tab(p.read_text())[as_of.year, as_of.month] for p in tables)


def _rollup_sums(path: str, as_of: date) -> tuple[int, int, int]:
    """In `as_of`'s month: the days before that one with any traffic in the rollup, then the
    rollup's downloads before that day, and through it."""
    import duckdb  # here, so the tests do not need it

    days, before, through = duckdb.connect().execute(ROLLUP_SQL, {"path": path, "as_of": as_of}).fetchone()
    return days, int(before), int(through)
