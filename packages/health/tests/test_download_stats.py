from datetime import datetime, timezone

import pytest

from bioc_health.model import Status
from bioc_health.run import CommandError
from bioc_health.sources import download_stats

NOW = datetime(2026, 12, 23, 20, tzinfo=timezone.utc)
# As `rclone lsf` prints them, in the host's own time zone. Only pages must be from the data date on.
FILES = {"bioc/bioc_2026_stats.tab": "2026-10-16T13:00:00-06:00", "index.html": "2026-12-22T18:00:00-07:00",
         "static/barchart.js": "2026-10-16T13:00:00-06:00"}


@pytest.fixture
def tree(tmp_path):
    for name in FILES:
        (tmp_path / name).parent.mkdir(exist_ok=True)
        (tmp_path / name).write_text("")
    (tmp_path / "DATA_AS_OF").write_text("2026-12-23\n")
    return tmp_path


def listing(files):
    return "".join(f"{k}\t{v}\n" for k, v in files.items())


@pytest.mark.parametrize("uploaded,want", [
    (FILES | {"gone_stats.tab": "2026-10-16T13:00:00-06:00"}, Status.OK),  # extra files stay in R2: the upload never deletes
    ({k: v for k, v in FILES.items() if k != "bioc/bioc_2026_stats.tab"}, Status.FAIL),
    (FILES | {"index.html": "2026-12-22T03:00:00-07:00"}, Status.FAIL),
])
def test_upload(monkeypatch, tree, th, uploaded, want):
    monkeypatch.setattr(download_stats, "run", lambda cmd, timeout: listing(uploaded))
    assert download_stats._upload(tree, "r2:x", NOW.date(), 9, th).status == want


def test_upload_listing_failure_is_an_error(monkeypatch, tree, th):
    def fail(cmd, timeout):
        raise CommandError(cmd, 1, "no remote")
    monkeypatch.setattr(download_stats, "run", fail)
    assert download_stats._upload(tree, "r2:x", NOW.date(), 9, th).status == Status.ERROR


@pytest.mark.parametrize("answer,want", [
    ({"status": 200, "body": b"Data as of Wed. 23 Dec 2026", "error": None}, Status.OK),
    ({"status": 200, "body": b"Data as of Tue. 22 Dec 2026", "error": None}, Status.FAIL),
    ({"status": 404, "body": b"", "error": None}, Status.FAIL),
    ({"status": None, "body": b"", "error": "timed out"}, Status.ERROR),
])
def test_served_page(monkeypatch, tree, th, answer, want):
    monkeypatch.setattr(download_stats, "_probe", lambda ep: answer)
    f = download_stats._served("page", "https://example.org/", download_stats.rules.parse_stats_page_date,
                               NOW.date(), 9, th)
    assert f.status == want
