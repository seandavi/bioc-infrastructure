"""The published download stats against the tree they are generated from: does
bioconductor.org serve today's files, did the whole tree reach R2, and does this month's
total agree with the traffic rollups, which count the same downloads separately (#117).

Reads only: public GETs, an R2 listing, and local files."""

from __future__ import annotations

import subprocess
from datetime import date, datetime, timezone
from pathlib import Path

from .. import rules
from ..model import Finding, SourceResult, Status
from ..run import CommandError, run
from .endpoints import _probe

NAME = "download_stats"
UPLOADED_SUFFIXES = {".tab", ".html", ".js"}  # stats-upload's include list; DATA_AS_OF stays local
ROLLUP_SQL = """
SELECT CAST(max(t) AS DATE),
       coalesce(sum(requests) FILTER (dimension = 'package' AND t < $as_of), 0),
       coalesce(sum(requests) FILTER (dimension = 'package' AND t <= $as_of), 0)
FROM read_parquet($path) WHERE client_class IS NULL AND t >= date_trunc('month', $as_of)
"""


def collect(cfg: dict, now: datetime) -> SourceResult:
    sc, th = cfg["download_stats"], cfg["thresholds"]
    tree = Path(sc["tree"])
    as_of = date.fromisoformat((tree / "DATA_AS_OF").read_text().strip())
    age_h = (now.timestamp() - (tree / "DATA_AS_OF").stat().st_mtime) / 3600
    month = (as_of.year, as_of.month)
    tab = f"bioc/bioc_{as_of.year}_stats.tab"
    findings = [
        _served("tab", sc["url"] + tab, lambda text: rules.parse_stats_tab(text).get(month),
                rules.parse_stats_tab((tree / tab).read_text())[month], age_h, th),
        _served("page", sc["url"], rules.parse_stats_page_date, as_of, age_h, th),
        _upload(tree, sc["r2"], as_of, age_h, th),
        _rollup(tree, sc["rollup"], as_of, th),
    ]
    return SourceResult(NAME, findings, {
        "as_of": as_of.isoformat(), "generated_h_ago": round(age_h, 1),
        "checks": [{"check": f.id.split("/", 1)[1], "status": str(f.status), "result": f.title} for f in findings],
    })


def _served(check: str, url: str, parse, generated, age_h: float, th: dict) -> Finding:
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


def _upload(tree: Path, r2: str, as_of: date, age_h: float, th: dict) -> Finding:
    fid = f"{NAME}/r2/upload"
    try:
        # Both from the paged listing alone, without a request per package or per file.
        listing = run(["rclone", "lsf", "-R", "--files-only", "--fast-list", "--use-server-modtime",
                       "--format", "pt", "--time-format", "2006-01-02T15:04:05Z07:00",
                       "--separator", "\t", r2], timeout=300)
    except (CommandError, OSError, subprocess.TimeoutExpired) as exc:
        return Finding(fid, NAME, Status.ERROR, f"cannot list the uploaded stats: {exc}")
    uploaded = dict(line.split("\t") for line in listing.splitlines())
    generated = {str(p.relative_to(tree)) for p in tree.rglob("*") if p.suffix in UPLOADED_SUFFIXES}
    missing = sorted(generated - uploaded.keys())
    # Every page carries the data date, so each is uploaded again on that day or later. Most .tab
    # files never change; the pages go up after them, and only if they all did.
    # ponytail: upload dates, not contents; hashing the 85,000 local files takes minutes.
    stale = sorted(k for k in generated & uploaded.keys() if k.endswith(".html")
                   and datetime.fromisoformat(uploaded[k]).astimezone(timezone.utc).date() < as_of)
    st, reason = rules.stats_upload_status(len(generated), len(missing), len(stale), age_h, th)
    extra = len(uploaded.keys() - generated)
    return Finding(fid, NAME, st, f"stats in R2: {reason}" + (f"; {extra} in R2 are no longer generated" if extra else ""),
                   detail="\n".join((missing + stale)[:20]) or None,
                   evidence={"generated": len(generated), "missing": missing[:20], "stale": stale[:20], "extra": extra})


def _rollup(tree: Path, path: str, as_of: date, th: dict) -> Finding:
    import duckdb  # here, so the tests of the other checks do not need it

    published = sum(rules.parse_stats_tab(p.read_text())[as_of.year, as_of.month]
                    for p in tree.glob(f"*/*_{as_of.year}_stats.tab"))
    newest, before, through = duckdb.connect().execute(ROLLUP_SQL, {"path": path, "as_of": as_of}).fetchone()
    st, reason = rules.stats_rollup_status(published, newest, int(before), int(through), as_of, th)
    return Finding(f"{NAME}/rollup/downloads", NAME, st, f"generated stats: {reason}",
                   evidence={"published": published, "rollup_before": int(before), "rollup_through": int(through)})
