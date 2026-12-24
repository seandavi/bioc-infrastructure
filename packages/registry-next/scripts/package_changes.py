# /// script
# dependencies = ["duckdb==2.0.0"]
# ///
"""Build history/package_changes.parquet: one row each time a package's r-universe
record changes or the package disappears, diffed from the archived snapshots in obs/ of the
bioc-registry bucket. Served at /data/history/package_changes.parquet (README, "Package history").

TRANSITIONAL (#343): the current registry's file, carried over unchanged so its readers keep
working; the build history product (#347) replaces it. Copied from the current registry's builder
rather than shared, so neither package names the other's source; that copy goes when it retires.

    uv run scripts/package_changes.py                 # R2: needs R2_ACCOUNT_ID,
                                                      # R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY
    uv run scripts/package_changes.py --root DIR      # local tree laid out like the bucket
    uv run scripts/package_changes.py --selftest [DIR]   # leaves its small bucket in DIR (new or empty)

Incremental: each run reads the current file, takes the snapshots newer than the
newest obs_ts it holds, and rewrites the file. Rerunning over the same snapshots adds
nothing. The bucket starts from the current registry's file, copied in on 2026-11-26, so the
first run catches up from there.

A snapshot with no packages is r-universe's fault, not the removal of every package: it is left out, with a
warning that names it, and the next snapshot is compared with the one before it. It gets no row, so while
nothing newer has one, each run reads it, and warns, again.

The file holds changes that the snapshots left in obs/ may no longer show, so a run that cannot read
all of it fails and leaves it as it was. Only a --root without the file starts from the first snapshot;
in R2 a missing file is an error too, to be put right by copying one in.

Every run then writes the file's entry in the data catalog, OUT_KEY's name with .resource.json: one
resource of /data/datapackage.json (README, "Data catalog"), described from the file as stored, so a
run that finds nothing new writes the same entry again, and one after a failed write puts it right.
"""
import argparse
import contextlib
import gzip
import hashlib
import io
import json
import os
import re
import sys
import tempfile
from pathlib import Path
from unittest import mock

import duckdb

UNIVERSES = ["bioc", "bioc-release"]
OUT_KEY = "history/package_changes.parquet"
ENTRY_KEY = "history/package_changes.resource.json"
# A snapshot is ~31MB of JSON, and a batch is parsed whole: 35 at once peaked at
# 7.2GB, 8 fit under a 2GB memory limit.
BATCH = 8
# Gzipped (.json.gz) since #182, plain (.json) before; DuckDB decompresses by the name.
TS = re.compile(r"/(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z)-[0-9a-f]+\.json(?:\.gz)?$")

SCHEMA = """
CREATE TABLE changes (
  universe VARCHAR, obs_ts TIMESTAMPTZ, package VARCHAR, version VARCHAR,
  sha256 VARCHAR, record_md5 VARCHAR, removed BOOLEAN,
  -- VARCHAR rather than JSON: parquet's JSON type reaches arrow readers as an
  -- extension type, and a plain string reads the same everywhere.
  record VARCHAR
)"""

# The catalog entry, a Data Resource of the Data Package standard 2.0 (datapackage.org), without what is read
# from the file. grain, refresh, stability and schema_version are ours: the standard allows other properties.
# Raise schema_version when a column is renamed, removed, or changes its type or meaning.
ENTRY = {
    "name": "package-changes",
    "title": "Changes to each package's r-universe record",
    "description": "Both r-universe universes, since 2026-08-08. Transitional: a build history, one row per build"
    " attempt from every builder, will replace it (https://github.com/seandavi/bioc-infrastructure/issues/347).",
    "type": "table",
    "path": f"https://registry.bioconductor.org/data/{OUT_KEY}",
    "format": "parquet",
    "mediatype": "application/vnd.apache.parquet",
    "grain": "One row each time a package's record changed, or the package disappeared, in a universe",
    "refresh": "daily",
    "stability": "transitional",
    "schema_version": 1,
}
# column: (its Table Schema type, what it is)
COLUMNS = {
    "universe": ("string", "The r-universe universe: bioc builds devel, bioc-release the release"),
    "obs_ts": ("datetime", "When the snapshot that first showed the change was taken (UTC)"),
    "package": ("string", "The package's name"),
    "version": ("string", "Its version; null when removed, or when it never built"),
    "sha256": ("string", "Its source package's sha256; null when removed, or when it never built"),
    "record_md5": ("string", "md5 of record; null when removed"),
    "removed": ("boolean", "Whether the package was gone from the universe"),
    "record": ("string", "r-universe's whole record as JSON text, in r-universe's shape; null when removed"),
}

# One universe, one batch of snapshots. A package's rows are numbered by snapshot
# (seq), with its latest row from earlier runs as seq 0. A snapshot row is a change
# when the record differs from the previous snapshot's or the package was absent from
# it; a package is removed at seq+1 when it is missing from the next snapshot.
DIFF = """
CREATE OR REPLACE TEMP TABLE snaps AS
SELECT strptime(regexp_extract(filename, '(\\d{4}-\\d\\d-\\d\\dT[\\d:.]+Z)-[0-9a-f]+\\.json(\\.gz)?$', 1),
                '%Y-%m-%dT%H:%M:%S.%gZ')::TIMESTAMPTZ AS obs_ts,
       filename, json->>'Package' AS package, md5(json::VARCHAR) AS record_md5, json AS record
FROM read_json_objects($files, format = 'array', filename = true);

CREATE OR REPLACE TEMP TABLE seqs AS
SELECT obs_ts, row_number() OVER (ORDER BY obs_ts) AS seq FROM (SELECT DISTINCT obs_ts FROM snaps);

CREATE OR REPLACE TEMP TABLE present AS
SELECT 0 AS seq, package, record_md5 FROM changes
WHERE universe = $u
QUALIFY row_number() OVER (PARTITION BY package ORDER BY obs_ts DESC) = 1 AND NOT removed
UNION ALL
SELECT seq, package, record_md5 FROM snaps JOIN seqs USING (obs_ts);

CREATE OR REPLACE TEMP TABLE walked AS
SELECT *, lag(seq) OVER w AS prev_seq, lag(record_md5) OVER w AS prev_md5, lead(seq) OVER w AS next_seq
FROM present WINDOW w AS (PARTITION BY package ORDER BY seq);

INSERT INTO changes
SELECT $u, s.obs_ts, s.package, s.record->>'Version', s.record->>'_sha256', s.record_md5, false, s.record::VARCHAR
FROM walked w JOIN seqs q ON q.seq = w.seq JOIN snaps s ON s.obs_ts = q.obs_ts AND s.package = w.package
WHERE w.seq > 0 AND (w.prev_seq IS DISTINCT FROM w.seq - 1 OR w.prev_md5 IS DISTINCT FROM w.record_md5)
UNION ALL
SELECT $u, q.obs_ts, w.package, NULL, NULL, NULL, true, NULL
FROM walked w JOIN seqs q ON q.seq = w.seq + 1
WHERE w.next_seq IS DISTINCT FROM w.seq + 1;
"""


def connect(root: str | None) -> tuple[duckdb.DuckDBPyConnection, str]:
    # Isolated: ~/.duckdb/stored_secrets on onclappc02 breaks clients that lack its secret types.
    db = duckdb.connect(config={"secret_directory": tempfile.mkdtemp()})
    # obs keys are UTC; without this a TIMESTAMPTZ cast reads them as local time.
    db.execute("SET TimeZone = 'UTC'")
    # Uncapped, DuckDB takes most of the machine; at 2GB a batch still fits.
    db.execute("SET memory_limit = '4GB'")
    if root:
        return db, root.rstrip("/")
    db.execute(
        "CREATE SECRET r2 (TYPE r2, KEY_ID ?, SECRET ?, ACCOUNT_ID ?)",
        [os.environ["R2_ACCESS_KEY_ID"], os.environ["R2_SECRET_ACCESS_KEY"], os.environ["R2_ACCOUNT_ID"]],
    )
    return db, "r2://bioc-registry"


def run(root: str | None) -> None:
    db, base = connect(root)
    out = f"{base}/{OUT_KEY}"
    db.execute(SCHEMA)
    # Never decided from a failed read: DuckDB raises IOException for a missing file and for an outage alike.
    exists = not root or Path(out).exists()
    if exists:
        db.execute(f"INSERT INTO changes SELECT * FROM read_parquet('{out}')")
    else:
        print(f"no {out} yet: starting from the first snapshot", file=sys.stderr)

    added = 0
    for u in UNIVERSES:
        (last,) = db.execute(
            "SELECT strftime(max(obs_ts) AT TIME ZONE 'UTC', '%Y-%m-%dT%H:%M:%S.%gZ') FROM changes WHERE universe = ?",
            [u],
        ).fetchone()
        keys = sorted(
            f for (f,) in db.execute(f"SELECT file FROM glob('{base}/obs/{u}/dt=*/*.json*')").fetchall()
            if (m := TS.search(f)) and (last is None or m.group(1) > last)
        )
        for i in range(0, len(keys), BATCH):
            batch = keys[i : i + BATCH]
            before = db.execute("SELECT count(*) FROM changes").fetchone()[0]
            params = {"files": batch, "u": u}
            for stmt in filter(str.strip, DIFF.split(";\n")):
                db.execute(stmt, {k: v for k, v in params.items() if f"${k}" in stmt})
            read = {TS.search(f).group(1) for (f,) in db.execute("SELECT DISTINCT filename FROM snaps").fetchall()}
            for f in batch:
                if TS.search(f).group(1) not in read:
                    # A workflow command: GitHub shows it on the run's page.
                    print(f"::warning title=Empty snapshot left out::{f} holds no packages", flush=True)
            n = db.execute("SELECT count(*) FROM changes").fetchone()[0] - before
            added += n
            print(f"{u} {TS.search(batch[0]).group(1)}: {len(batch)} snapshots, {n} rows", file=sys.stderr)

    if added:
        # Counted again from the stored file: a short read, or another run's write since, must not lose rows.
        stored = db.execute(f"SELECT count(*) FROM read_parquet('{out}')").fetchone()[0] if exists else 0
        total = db.execute("SELECT count(*) FROM changes").fetchone()[0]
        if total < stored + added:
            sys.exit(f"not writing {out}: it holds {stored} rows and this run adds {added}, but only {total} would be written")
        if root:
            Path(out).parent.mkdir(parents=True, exist_ok=True)
        # Sorted so a reader after one package touches only that package's row groups;
        # small row groups because a record is ~10KB of JSON.
        db.execute(
            f"COPY (SELECT * FROM changes ORDER BY universe, package, obs_ts) TO '{out}'"
            " (FORMAT parquet, COMPRESSION zstd, ROW_GROUP_SIZE 4096)"
        )
        print(f"wrote {out}: +{added} rows", file=sys.stderr)
    else:
        print("nothing new", file=sys.stderr)
    if added or exists:
        write_entry(db, base)


def write_entry(db: duckdb.DuckDBPyConnection, base: str) -> None:
    # Read back, so the entry describes what is stored, whichever run wrote it.
    size, sha256, updated = db.execute(
        "SELECT octet_length(content), sha256(content), strftime(last_modified AT TIME ZONE 'UTC', '%Y-%m-%dT%H:%M:%SZ')"
        f" FROM read_blob('{base}/{OUT_KEY}')"
    ).fetchone()
    entry = {
        **ENTRY,
        "last_updated": updated,
        "bytes": size,
        "hash": f"sha256:{sha256}",
        "schema": {"fields": [{"name": n, "type": t, "description": d} for n, (t, d) in COLUMNS.items()]},
    }
    db.execute(f"COPY (SELECT encode(?)) TO '{base}/{ENTRY_KEY}' (FORMAT blob)", [json.dumps(entry, indent=2) + "\n"])
    print(f"wrote {base}/{ENTRY_KEY}: the file is {size} bytes, last updated {updated}", file=sys.stderr)


def selftest(root: Path) -> None:
    out, entry = root / OUT_KEY, root / ENTRY_KEY

    def described() -> dict:
        e = json.loads(entry.read_text())
        assert (e["bytes"], e["hash"]) == (out.stat().st_size, "sha256:" + hashlib.sha256(out.read_bytes()).hexdigest()), e
        return e

    def snap(ts: str, pkgs: list[dict], gz: bool = True) -> None:
        d = root / "obs" / "bioc" / f"dt={ts[:10]}"
        d.mkdir(parents=True, exist_ok=True)
        if gz:
            (d / f"{ts}-abcdef012345.json.gz").write_bytes(gzip.compress(json.dumps(pkgs).encode()))
        else:  # as archived before #182
            (d / f"{ts}-abcdef012345.json").write_text(json.dumps(pkgs))

    a1 = {"Package": "A", "Version": "1.0", "_jobs": [{"job": 1, "check": "OK"}]}
    a2 = {"Package": "A", "Version": "1.0", "_jobs": [{"job": 2, "check": "OK"}]}  # a rerun
    b = {"Package": "B", "Version": "2.0"}
    c = {"Package": "C", "_type": "failure", "_failure": {"job": None}}  # never built
    run(str(root))  # an empty bucket: no file, so no entry
    assert not out.exists() and not entry.exists()
    snap("2026-08-08T00:00:00.000Z", [a1, b], gz=False)
    snap("2026-08-08T00:15:00.000Z", [a1, b, c])  # one batch, both forms
    run(str(root))  # two runs, so state has to carry across them
    snap("2026-08-09T00:00:00.000Z", [a2, c])  # B gone
    run(str(root))
    before = described()
    entry.unlink()  # as before the first run that writes one, or after a run that died between the two
    run(str(root))  # nothing new: must add nothing, and still describe the file
    assert described() == before
    # Empty, and the newest: named, and nobody is removed.
    empty = "2026-08-09T12:00:00.000Z"
    snap(empty, [])
    with contextlib.redirect_stdout(io.StringIO()) as said:
        run(str(root))
    assert said.getvalue().startswith("::warning ") and empty in said.getvalue(), said.getvalue()
    assert described() == before
    snap("2026-08-10T00:00:00.000Z", [a2, b, c])  # B back; the next run gets past the empty one

    # With that snapshot to add, a run that cannot read the whole file must fail and change nothing.
    def refused(error: type[BaseException], edit, as_root: str | None = str(root)) -> None:
        stored = {p: p.read_bytes() for p in (out, entry) if p.exists()}
        real, _ = connect(str(root))
        db = mock.Mock(execute=lambda sql, *args: real.execute(edit(sql), *args))
        with mock.patch.dict(globals(), connect=lambda _: (db, str(root))):
            try:
                run(as_root)
            except error:
                pass
            else:
                raise AssertionError("the run did not fail")
        assert {p: p.read_bytes() for p in (out, entry) if p.exists()} == stored

    def unreadable(sql: str) -> str:
        if sql.startswith("INSERT INTO changes SELECT * FROM read_parquet"):
            raise duckdb.IOException("injected")
        return sql

    refused(duckdb.IOException, unreadable)
    refused(SystemExit, lambda sql: sql + " LIMIT 1" if sql.startswith("INSERT INTO changes SELECT * FROM read_parquet") else sql)
    aside = out.rename(out.with_suffix(".aside"))
    refused(duckdb.IOException, lambda sql: sql, as_root=None)  # no file in the bucket
    aside.rename(out)
    run(str(root))
    assert described()["hash"] != before["hash"]

    db = duckdb.connect()
    db.execute("SET TimeZone = 'UTC'")
    got = db.execute(
        f"SELECT strftime(obs_ts AT TIME ZONE 'UTC', '%dT%H:%M'), package, removed, record->>'$._jobs[0].job'"
        f" FROM '{root}/{OUT_KEY}' ORDER BY obs_ts, package"
    ).fetchall()
    assert got == [
        ("08T00:00", "A", False, "1"),
        ("08T00:00", "B", False, None),
        ("08T00:15", "C", False, None),
        ("09T00:00", "A", False, "2"),
        ("09T00:00", "B", True, None),
        ("10T00:00", "B", False, None),
    ], got
    types = {"VARCHAR": "string", "BOOLEAN": "boolean", "TIMESTAMP WITH TIME ZONE": "datetime"}
    cols = db.execute(f"DESCRIBE SELECT * FROM '{out}'").fetchall()
    assert [(c[0], types[c[1]]) for c in cols] == [(f["name"], f["type"]) for f in described()["schema"]["fields"]], cols
    print("selftest ok", file=sys.stderr)


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--root", help="local directory laid out like the bucket")
    ap.add_argument("--selftest", nargs="?", const="", metavar="DIR", help="test on a small bucket, left in DIR if given")
    a = ap.parse_args()
    if a.selftest is None:
        run(a.root)
    else:
        # The daily workflow runs this too: a warning about a made-up snapshot must not reach its page.
        with contextlib.redirect_stdout(io.StringIO()):
            selftest(Path(a.selftest or tempfile.mkdtemp()))
