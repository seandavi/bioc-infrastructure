import hashlib
import os
from datetime import datetime, timezone

import pytest

from bioc_health.model import Finding, Status
from bioc_health.run import CommandError
from bioc_health.sources import download_stats

NOW = datetime(2026, 12, 23, 20, tzinfo=timezone.utc)
TAB = "Year\tMonth\tNb_of_distinct_IPs\tNb_of_downloads\n2026\tDec\t1\t{}"
TEXTS = {"bioc/bioc_stats.tab": TAB.format(5), "index.html": "Data as of Wed. 23 Dec 2026", "static/barchart.js": "//"}
FILES = {name: hashlib.md5(text.encode()).hexdigest() for name, text in TEXTS.items()}  # as rclone lists them


@pytest.fixture
def tree(tmp_path):
    write_tree(tmp_path / "stats", TEXTS, "2026-12-23", age_h=9)
    return tmp_path / "stats"


def write_tree(tree, texts, as_of, age_h):
    for name, text in (texts | {"DATA_AS_OF": f"{as_of}\n"}).items():
        (tree / name).parent.mkdir(parents=True, exist_ok=True)
        (tree / name).write_text(text)
    generated = NOW.timestamp() - age_h * 3600
    os.utime(tree / "DATA_AS_OF", (generated, generated))


def listing(files):
    return "".join(f"{k}\t{v}\n" for k, v in files.items())


@pytest.mark.parametrize("uploaded,want", [
    (FILES, Status.OK),
    (FILES | {"gone_stats.tab": "0" * 32}, Status.WARN),  # the upload never deletes: old numbers stay public
    ({k: v for k, v in FILES.items() if k != "bioc/bioc_stats.tab"}, Status.FAIL),
    (FILES | {"bioc/bioc_stats.tab": "0" * 32}, Status.FAIL),  # older contents, whatever the pages' date
])
def test_upload(monkeypatch, tree, th, uploaded, want):
    monkeypatch.setattr(download_stats, "run", lambda cmd, timeout: listing(uploaded))
    assert download_stats._upload(tree, "r2:x", 9, th).status == want


def test_upload_listing_failure_is_an_error(monkeypatch, tree, th):
    def fail(cmd, timeout):
        raise CommandError(cmd, 1, "no remote")
    monkeypatch.setattr(download_stats, "run", fail)
    assert download_stats._upload(tree, "r2:x", 9, th).status == Status.ERROR


@pytest.mark.parametrize("answer,want", [
    ({"status": 200, "body": b"Data as of Wed. 23 Dec 2026", "error": None}, Status.OK),
    ({"status": 200, "body": b"Data as of Tue. 22 Dec 2026", "error": None}, Status.FAIL),
    ({"status": 200, "body": b"<html></html>", "error": None}, Status.FAIL),
    ({"status": 404, "body": b"", "error": None}, Status.FAIL),
    ({"status": None, "body": b"", "error": "timed out"}, Status.ERROR),
])
def test_served_page(monkeypatch, tree, th, answer, want):
    monkeypatch.setattr(download_stats, "_probe", lambda ep: answer)
    f = download_stats._served("page", "https://example.org/",
                               lambda text: str(download_stats.rules.parse_stats_page_date(text)), "2026-12-23", 9, th)
    assert f.status == want


@pytest.fixture
def site(monkeypatch, tree, th):
    """A config whose bioconductor.org and R2 both have the fixture tree, fully published."""
    def probe(ep):
        body = TEXTS.get(ep["url"].removeprefix("https://example.org/") or "index.html")
        return {"status": 200 if body else 404, "body": (body or "").encode(), "error": None}
    monkeypatch.setattr(download_stats, "_probe", probe)
    monkeypatch.setattr(download_stats, "run", lambda cmd, timeout: listing(FILES))
    monkeypatch.setattr(download_stats, "_rollup", lambda *a: Finding("download_stats/rollup/downloads", "download_stats", Status.OK, ""))
    monkeypatch.setattr(download_stats.time, "sleep", lambda s: None)
    return {"download_stats": {"url": "https://example.org/", "tree": str(tree), "r2": "r2:x", "rollup": "x"},
            "thresholds": th}


def statuses(cfg):
    return [f.status for f in download_stats.collect(cfg, NOW).findings]


def test_collect(site):
    assert statuses(site) == [Status.OK] * 4


def test_served_tab_with_an_older_earlier_month(monkeypatch, site, tree):
    # A late backfill changed November; December and the pages' date are the same.
    new = TAB.format(5) + "\n2026\tNov\t1\t7"
    write_tree(tree, {"bioc/bioc_stats.tab": new}, "2026-12-23", age_h=9)
    monkeypatch.setattr(download_stats, "run", lambda cmd, timeout: listing(
        FILES | {"bioc/bioc_stats.tab": hashlib.md5(new.encode()).hexdigest()}))
    assert statuses(site) == [Status.FAIL, Status.OK, Status.OK, Status.OK]


@pytest.mark.parametrize("sums,rollup_age_h,want", [
    ((22, 4, 6), 8, Status.OK),
    ((22, 0, 0), 8, Status.FAIL),
    ((22, 0, 0), 10, Status.FAIL),  # an older file does not excuse lost package counts
    ((0, 0, 0), 10, Status.INFO),
    ((22, 2, 3), 10, Status.INFO),  # written before the tree, so it can end earlier the same day
    (None, 8, Status.ERROR),
])
def test_rollup(monkeypatch, tree, th, sums, rollup_age_h, want):
    write_tree(tree, {"bioc/bioc_2026_stats.tab": TAB.format(5)}, "2026-12-23", age_h=9)
    rollup = tree.with_name("day.parquet")
    if sums:
        rollup.write_text("")
        os.utime(rollup, (NOW.timestamp() - rollup_age_h * 3600,) * 2)
    monkeypatch.setattr(download_stats, "_rollup_sums", lambda path, as_of: sums)
    generated_at = (tree / "DATA_AS_OF").stat().st_mtime
    assert download_stats._rollup(tree, str(rollup), NOW.date(), generated_at, th).status == want


@pytest.mark.parametrize("r_users,everyone,want", [
    (2, 5, Status.OK),    # only the total for all visitors has to agree with the rollup
    (2, 2, Status.FAIL),  # 60% below it: the definition of the all-visitor numbers changed
    (0, 5, Status.FAIL),  # R users no longer counted
    (6, 5, Status.FAIL),
])
def test_rollup_compares_all_visitors(monkeypatch, tree, th, r_users, everyone, want):
    write_all_visitors(tree, r_users, everyone)
    assert rollup_status(monkeypatch, tree, th) == want


@pytest.mark.parametrize("name", ["workflows_stats.tab", "annotation_pkg_stats.tab", "bioc_pkg_scores.tab", "index.html"])
def test_rollup_needs_every_all_visitor_file(monkeypatch, tree, th, name):
    write_all_visitors(tree, 2, 5)
    (tree / "all-visitors" / name).unlink()
    assert rollup_status(monkeypatch, tree, th) == Status.FAIL


def write_all_visitors(tree, r_users, everyone):
    zero = TAB.format(0)
    write_tree(tree, {f"all-visitors/{name}": zero for name in download_stats.ALL_VISITOR_FILES} | {
        "all-visitors/bioc_stats.tab": TAB.format(everyone), "bioc/bioc_2026_stats.tab": TAB.format(r_users),
        "data-annotation/data-annotation_2026_stats.tab": zero,
        "data-annotation/annotation_2026_stats.tab": TAB.format(99),  # another name for the one above: not added
    }, "2026-12-23", age_h=9)


def rollup_status(monkeypatch, tree, th):
    rollup = tree.with_name("day.parquet")
    rollup.write_text("")
    os.utime(rollup, (NOW.timestamp() - 8 * 3600,) * 2)
    monkeypatch.setattr(download_stats, "_rollup_sums", lambda path, as_of: (22, 4, 6))
    generated_at = (tree / "DATA_AS_OF").stat().st_mtime
    return download_stats._rollup(tree, str(rollup), NOW.date(), generated_at, th).status


def test_first_data_of_a_year_before_its_upload(site, tree):
    text = TAB.format(5) + "\n2027\tJan\t1\t1"
    write_tree(tree, {"bioc/bioc_stats.tab": text, "bioc/bioc_2027_stats.tab": text}, "2027-01-01", age_h=0.25)
    assert statuses(site) == [Status.INFO, Status.INFO, Status.INFO, Status.OK]


@pytest.mark.parametrize("gap", [False, True])  # True: the check also sees the moment without a tree
def test_tree_swapped_during_the_check(monkeypatch, site, tree, gap):
    new = TEXTS | {"bioc/bioc_stats.tab": TAB.format(6), "index.html": "Data as of Thu. 24 Dec 2026"}

    def swap():
        if not tree.exists():
            write_tree(tree, new, "2026-12-24", age_h=0)

    def run(cmd, timeout):
        if (tree / "DATA_AS_OF").read_text() == "2026-12-23\n":
            tree.rename(tree.with_name("stats.old"))
            if not gap:
                swap()
        return listing(FILES)
    monkeypatch.setattr(download_stats, "run", run)
    monkeypatch.setattr(download_stats.time, "sleep", lambda s: swap())
    assert statuses(site) == [Status.INFO, Status.INFO, Status.INFO, Status.OK]


def test_missing_tree_is_not_hidden(site, tree):
    tree.rename(tree.with_name("gone"))
    with pytest.raises(FileNotFoundError):
        download_stats.collect(site, NOW)
