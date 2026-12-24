"""Canned responses, trimmed from the live registry's. No test leaves this machine."""

import io
import json
import subprocess
import sys
import threading
import tracemalloc
import urllib.error
import urllib.request
from collections.abc import Iterator
from email.message import Message
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import pytest

import bioc_registry_client as client

SHA = "c5d9e289d568fe8025117f56f7b6b987a2a82c24"
BLOCKED: dict[str, Any] = {
    "bioc_version": "3.25",
    "repo": "bioc",
    "package": "adSplit",
    "current": {
        "repo": "bioc",
        "version": "1.85.0",
        "origin": "r-universe",
        "published_at": "2026-11-29T00:31:00.1+00:00",
        "git_url": "https://github.com/bioc/adSplit",
        "git_branch": "HEAD",
        "git_commit": "257784c3",
        "source": {"filename": "adSplit_1.85.0.tar.gz", "size_bytes": 406883},
        "binaries": [
            {"os": "win", "distro": "", "arch": "x86_64", "r_minor": "4.7", "check": None}
            | {"filename": "adSplit_1.85.0.zip", "size_bytes": 365705}
        ],
    },
    "decisions": [
        {
            "version": "1.85.1",
            "propagate": False,
            "decided_at": "2026-12-12T11:45:50.3+00:00",
            "reasons": [
                {"ok": False, "rule": "build-status", "detail": "failure"},
                {"ok": True, "rule": "deps"},
            ],
        },
        {"version": "1.85.0", "propagate": True, "decided_at": "2026-11-28T00:15:51.8+00:00", "reasons": []},
    ],
    "checks": {
        "published": {"version": "1.85.0"},
        "failure": None,
        # No `gating` here, unlike checks.json.
        "jobs": [
            {"job": 1, "config": "linux-devel-x86_64", "check": "WARNING", "r": "4.7.0"}
            | {"version": "1.85.1", "commit": SHA},
            {"job": 2, "config": "source", "check": "ERROR", "r": "4.6.2"}
            | {"version": "1.85.1", "commit": SHA},
        ],
    },
}
NEVER_BUILT: dict[str, Any] = {
    "bioc_version": "3.25",
    "package": "adductomicsR",
    "current": None,
    "decisions": [],
    "checks": {
        "published": None,
        "jobs": [],
        "failure": {"job": 3, "config": "source", "check": "ERROR", "version": "1.31.0", "commit": SHA},
    },
}
STATUS: dict[str, Any] = {
    "generated_at": "2026-12-23T23:45:42.966Z",
    "cron": [
        {"step": "poll/bioc", "at": "2026-12-23T23:45:40.6Z", "ok": True, "code": None},
        {"step": "capture", "at": "2026-12-23T23:45:41.6Z", "ok": False, "code": "rate_limited"},
    ],
    "capture": {"queue": [{"kind": "log", "status": "pending", "count": 7}], "gone_last_7d": 0},
    "observations": [{"universe": "bioc", "obs_ts": "2026-12-23T16:30:43.9Z", "processed_at": None}],
    "coverage": [
        {"role": "devel", "bioc_version": "3.25", "publications": {"bioc": 1760, "books": 1}}
        | {"blocked": 885, "blocked_by_rule": {"deps": 635}}
    ],
    "origin_bioconductor": [{"bioc_version": "3.25", "repo": "data/annotation", "publications": 917}],
    "pointers": [{"pending": None}, {"pending": 4}],
    "unresolved_failures": [{"universe": "bioc", "count": 0}],
    "pushed_builds": {"assigned": 0, "builds": [{"outcome": None, "count": 84}]},
    "waiting_copies": [{"bioc_version": "3.24", "builds": 114, "builds_copied": 80}],
}
JOB: dict[str, Any] = {
    "builder": "r-universe",
    "job": 2,
    "package": "adSplit",
    "version": "1.85.1",
    "config": "source",
    "check": "ERROR",
    "r": "4.6.2",
    "time_s": 336,
    "commit": SHA,
    "branch": "devel",
    "captured": {"log": "done", "check": None},
    "last_pass": None,
    "siblings": [{"job": 2, "config": "source", "check": "ERROR", "r": "4.6.2"}],
}
CHANGES = {
    "revision": 1565,
    "since": 1564,
    "packages": [{"repo": "bioc", "package": "gDRcore", "version": "1.13.41", "revision": 1565}],
}
ROUTES: dict[str, Any] = {
    "/status": STATUS,
    "/api/v1/packages/devel/adSplit": BLOCKED,
    "/api/v1/packages/devel/adductomicsR": NEVER_BUILT,
    "/api/v1/jobs/2": JOB,
    "/logs/2": b"a log\n",
    "/checks/2": {"00check.log": "* checking"},
    "/api/v1/changes/devel?since=1564": CHANGES,
}


class Response(io.BytesIO):
    length = 0  # of an HTTPResponse: the bytes still to come


@pytest.fixture(autouse=True)
def registry(monkeypatch: pytest.MonkeyPatch) -> None:
    def urlopen(request: urllib.request.Request, timeout: float) -> Response:
        assert request.get_header("User-agent") == client.USER_AGENT
        path = request.full_url.removeprefix("https://registry.test")
        if path not in ROUTES:
            raise urllib.error.HTTPError(path, 404, "", Message(), io.BytesIO(b'{"error":"not found"}'))
        body = ROUTES[path]
        return Response(body if isinstance(body, bytes) else json.dumps(body).encode())

    monkeypatch.setattr("urllib.request.urlopen", urlopen)
    monkeypatch.setenv("BIOC_REGISTRY_URL", "https://registry.test/")


@pytest.mark.parametrize(
    ("command", "expected"),
    [
        ("status", ["1 of 2 steps ok", "rate_limited", "1761 published", "deps 635", "log 7"]),
        (
            "status",
            [
                "pointers pending: 4; repositories not yet measured: 1",
                "not decided: 84",
                "114 (80 copied)",
                "data/annotation  917",
                "processed never",
            ],
        ),
        (
            "pkg adSplit -v devel",
            ["published: 1.85.0 in bioc", f"upstream: 1.85.1 at {SHA}", "R 4.7", ".zip"],
        ),
        ("pkg adductomicsR -v devel", ["published: nothing", "source build failed (job 3)"]),
        (
            "why adSplit -v devel",
            ["gate: 1.85.1 blocked", "FAILED  build-status  failure", "2  source  ERROR"],
        ),
        ("why adductomicsR -v devel", ["gate: no decision", "latest build failed: 1.31.0"]),
        ("job 2", ["source: ERROR", SHA, "https://registry.test/logs/2 (capture: done)", "(capture: none)"]),
        ("job 2 --log", ["a log"]),
        ("job 2 --check", ["==> 00check.log <==\n* checking"]),
        ("changes -v devel --since 1564", ["gDRcore  1.13.41", "now at revision 1565"]),
    ],
)
def test_text(command: str, expected: list[str], capsys: pytest.CaptureFixture[str]) -> None:
    assert client.main(command.split()) == 0
    out = capsys.readouterr().out
    for text in expected:
        assert text in out


@pytest.mark.parametrize(
    ("command", "expected"),
    [
        ("status", STATUS),
        ("pkg adSplit -v devel", BLOCKED),
        ("job 2", JOB),
        ("job 2 --log", JOB | {"log": "a log\n"}),
        ("job 2 --check", JOB | {"check_output": {"00check.log": "* checking"}}),
        ("changes -v devel --since 1564", CHANGES),
        (
            "why adSplit -v devel",
            {
                "bioc_version": "3.25",
                "package": "adSplit",
                "published": {"version": "1.85.0"},
                "decision": BLOCKED["decisions"][0],
                "failing_rules": [{"ok": False, "rule": "build-status", "detail": "failure"}],
                "failed_jobs": [BLOCKED["checks"]["jobs"][1]],
                "failure": None,
            },
        ),
    ],
)
def test_json(command: str, expected: dict[str, Any], capsys: pytest.CaptureFixture[str]) -> None:
    assert client.main([*command.split(), "--json"]) == 0
    assert json.loads(capsys.readouterr().out) == expected


def test_an_error_is_one_line_on_stderr_and_exit_1(capsys: pytest.CaptureFixture[str]) -> None:
    assert client.main(["pkg", "a/b", "-v", "3.25"]) == 1
    out, err = capsys.readouterr()
    assert out == ""
    assert err == "bioc-registry: https://registry.test/api/v1/packages/3.25/a%2Fb: HTTP 404: not found\n"


@pytest.mark.parametrize("command", ["job 1000000000000000", "changes -v devel --since 1000000000000000"])
def test_a_number_the_routes_do_not_take_is_a_bad_command_line(command: str) -> None:
    with pytest.raises(SystemExit) as e:
        client.main(command.split())
    assert e.value.code == 2


def test_a_log_is_not_held_in_memory(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    log = b"0123456789abcde\n" * (1 << 20)  # 16 MiB
    monkeypatch.setitem(ROUTES, "/logs/2", log)
    with (tmp_path / "log").open("w") as stdout:
        monkeypatch.setattr("sys.stdout", stdout)
        tracemalloc.start()
        try:
            assert client.main(["job", "2", "--log"]) == 0
            peak = tracemalloc.get_traced_memory()[1]
        finally:
            tracemalloc.stop()
    assert (tmp_path / "log").read_bytes() == log
    assert peak < 1 << 20


class Truncating(BaseHTTPRequestHandler):
    """Declares 100 bytes more than it sends, then closes the connection."""

    def do_GET(self) -> None:
        body = {"/api/v1/jobs/2": json.dumps(JOB).encode(), "/logs/2": b"a log\n" * 100_000}.get(self.path, b"{")
        self.send_response(500 if "packages" in self.path else 200)
        self.send_header("Content-Length", str(len(body) + (0 if "jobs" in self.path else 100)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, format: str, *args: object) -> None:
        pass


@pytest.fixture
def truncating() -> Iterator[str]:
    with ThreadingHTTPServer(("127.0.0.1", 0), Truncating) as server:
        threading.Thread(target=server.serve_forever).start()
        yield f"http://127.0.0.1:{server.server_port}"
        server.shutdown()


def start(command: str, url: str) -> subprocess.Popen[bytes]:
    argv = [sys.executable, client.__file__, *command.split(), "--url", url]
    return subprocess.Popen(argv, stdout=subprocess.PIPE, stderr=subprocess.PIPE)


@pytest.mark.parametrize(
    ("command", "out", "expected"),
    [
        ("status", b"", b"/status: the connection closed with 100 bytes still to come"),
        ("pkg adSplit -v devel", b"", b"/adSplit: HTTP 500: IncompleteRead"),
        ("job 2 --log", b"a log\n" * 100_000, b"/logs/2: the connection closed with 100 bytes"),
        ("job 2 --log --json", b"", b"/logs/2: the connection closed with 100 bytes"),
    ],
)
def test_a_response_cut_short_is_an_error(command: str, out: bytes, expected: bytes, truncating: str) -> None:
    process = start(command, truncating)
    stdout, stderr = process.communicate(timeout=30)
    assert (process.returncode, stdout) == (1, out)
    assert stderr.startswith(b"bioc-registry: ") and stderr.count(b"\n") == 1
    assert expected in stderr


def test_a_reader_that_stops_early_is_not_an_error(truncating: str) -> None:
    process = start("job 2 --log", truncating)
    assert process.stdout and process.stderr
    assert process.stdout.readline() == b"a log\n"
    process.stdout.close()
    assert (process.wait(timeout=30), process.stderr.read()) == (0, b"")
    process.stderr.close()
