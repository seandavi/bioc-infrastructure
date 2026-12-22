"""binary-check.py: python3 -m unittest discover -s scripts

The tests of what one package can do to another run in real containers, and only when BINARY_CHECK_IMAGE
names a bioconductor_docker image that is already here:

    BINARY_CHECK_IMAGE=bioconductor/bioconductor_docker:devel python3 -m unittest discover -s scripts

None of them needs the internet: whether an address can be reached is asked of the routes.
"""
import contextlib
import hashlib
import http.server
import importlib.util
import io
import json
import os
import pathlib
import re
import socket
import subprocess
import tarfile
import tempfile
import threading
import time
import unittest
from unittest import mock

import registry_request


def script(name):
    spec = importlib.util.spec_from_file_location(name.replace("-", "_"), pathlib.Path(__file__).with_name(f"{name}.py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


check, report = script("binary-check"), script("binary-check-report")

IMAGE = os.environ.get("BINARY_CHECK_IMAGE")


def row(package, version="1.0", imports="", **more):
    return {"Package": package, "Version": version, "Imports": imports, **more}


class Requirements(unittest.TestCase):
    def test_reads_a_description(self):
        d = check.dcf("Package: a\nDepends: R (>= 4.5), methods\nImports: b (>= 1.0-2),\n        c,\n d.e(< 2)\n")
        self.assertEqual(check.requirements(d), [("methods", None, None), ("b", ">=", "1.0-2"), ("c", None, None), ("d.e", "<", "2")])
        with self.assertRaises(check.Unmet):
            check.requirements({"Imports": "../../etc"})

    def test_compares_versions_as_r_does(self):
        for have, op, want, met in [("1.10", ">=", "1.9", True), ("1.0", ">=", "1.0.0", False), ("1.0-2", "==", "1.0.2", True),
                                    ("2.0", "<", "2.0", False), ("1.0", ">=", "x", False), ("0", None, None, True)]:
            self.assertIs(check.meets(have, op, want), met, (have, op, want))

    def test_chooses_a_library(self):
        index = check.Index({
            "installed": [row("methods", Priority="base"), row("old"), row("kept"), row("top", imports="old")],
            "available": [row("old", "2.0", "new"), row("new"), row("kept", "2.0"), row("wants", imports="old (>= 2.0), top"),
                          row("a", imports="b"), row("b", imports="a"), row("lost", imports="nowhere")]})
        library = lambda *names: index.library([(n, None, None) for n in names])
        self.assertEqual(library("methods", "old", "kept"), set(), "the image's own copies do")
        self.assertEqual(library("top", "wants"), {"wants", "old", "new"}, "replaced for the whole library, with what it needs")
        self.assertEqual(library("a"), {"a", "b"})
        for reqs in [("lost", None, None)], [("old", ">=", "3.0")]:
            with self.assertRaises(check.Unmet):
                index.library(reqs)

    def test_output_in_the_log_cannot_command_the_runner(self):
        got = check.quoted(b"::error::x\n\r::set-output name=a::b\n##[add-path]/x\n\x1b[1mbold")
        for line in got.splitlines()[1:]:
            self.assertTrue(line.startswith("    | "), line)
        self.assertNotIn("##[", got)
        self.assertNotIn("\x1b", got)
        self.assertNotIn("\r", got)

    def test_tells_a_failed_download_or_a_full_disk_from_a_failure(self):
        for said in ["Could not resolve host: github.com", "Couldn't connect to server", "Timeout was reached [x.org]",
                     "Timeout of 60 seconds was reached", "Failure when receiving data from the peer", "SSL connect error",
                     "Network is unreachable", "transfer closed with 10 bytes remaining to read", "end of response with 5 bytes missing", "API rate limit exceeded",
                     "cannot open URL 'https://x.org/f': HTTP status was '503 Service Unavailable'", "HTTP 502 Bad Gateway.",
                     "tar: x: Cannot write: No space left on device"]:
            self.assertTrue(check.AMBIGUOUS.search(said.encode()), said)
        for said in ["HTTP status was '404 Not Found'", "HTTP 404 Not Found.", "there is no package called 'x'", "object 'f' not found"]:
            self.assertFalse(check.AMBIGUOUS.search(said.encode()), said)


class Fake:
    """A Docker whose containers end as `script` says: {name: [(code, output), ...]}, one for each time. The name
    is a dependency's directory, or a binary's package, with "read " before it for its DESCRIPTION. What is not
    there works."""

    def __init__(self, work, script=()):
        self.work, self.script, self.stuck = pathlib.Path(work), dict(script), None
        self.ran, self.memory, self.most, self.files, self.lock = [], 0, 0, 0, threading.Lock()

    def run(self, command, mounts=(), env=None, memory=check.MEMORY_GB, **_):
        name = command[3].removeprefix("/store/")
        if command[2] == check.READ_SH:
            name = f"read {name}"
        with self.lock:
            self.ran.append((name, memory))
            self.memory += memory
            self.most = max(self.most, self.memory)
            self.files = max(self.files, len(list((self.work / "in").iterdir())))
        time.sleep(0.02)
        with self.lock:
            self.memory -= memory
            end = self.script[name].pop(0) if self.script.get(name) else (check.DONE, b"")
        if name.startswith("read ") and end == (check.DONE, b""):
            end = check.DONE, f"Package: {name[5:]}\nImports: {self.needs.get(name[5:], '')}\n".encode()
        return end


class Runs(unittest.TestCase):
    """What the run makes of how its containers end, without any."""

    def run_check(self, binaries, available=(), script=(), memory=14, jobs=4, deadline=60, prepare=lambda run: None):
        """({package: ok}, the Check, its Docker, the log) for `binaries`, {package: its imports}."""
        with tempfile.TemporaryDirectory() as tmp:
            (pathlib.Path(tmp) / "file").write_bytes(b"x")
            url, sha = f"file://{tmp}/file", hashlib.sha256(b"x").hexdigest()
            docker, got, log = Fake(tmp, script), [], io.StringIO()
            docker.needs = binaries
            index = check.Index({"installed": [], "available": [
                {**r, "Repository": f"file://{tmp}", "File": "file"} for r in available]})
            run = check.Check(docker, index, [{"package": b, "version": "1.0", "sha256": b, "url": url} for b in binaries],
                              got.append, jobs, memory, time.monotonic() + deadline)
            given = run.input
            run.input = lambda key, url, **how: given(key, url, **{**how, **({"sha256": sha} if "sha256" in how else {})})
            prepare(run)
            with contextlib.redirect_stdout(log), mock.patch.object(check, "AGAIN_SECONDS", 0.01):
                run.run()
            self.assertEqual(run.free, run.memory, "memory is given back")
            self.assertEqual(list(run.inputs.iterdir()), [], "no downloaded file is left")
            self.assertLessEqual(docker.files, jobs)
        self.assertEqual(len(got), len({r["sha256"] for r in got}))
        return {r["sha256"]: r["ok"] for r in got}, run, docker, log.getvalue()

    def test_not_ok_takes_two_failed_loads(self):
        no = (check.FAILED, b"broken")
        got, run, docker, log = self.run_check(dict.fromkeys(["good", "bad", "once", "unsure", "offline"], ""), script={
            "bad": [no, no], "once": [(check.FAILED, b"no luck")], "unsure": [no, ("not started", b"")],
            "offline": [no, (check.FAILED, b"Connection refused")]})
        self.assertEqual(got, {"good": True, "bad": False, "once": True})
        self.assertIn("no verdict: not started", run.failed["unsure 1.0"])
        self.assertIn("a download failed", run.failed["offline 1.0"])
        self.assertIn("once 1.0: loaded the second time; the first ended with\n    | no luck", log)

    def test_a_timeout_counts_only_when_r_itself_was_late_twice(self):
        no = (check.FAILED, b"broken")
        got, run, docker, log = self.run_check(dict.fromkeys(["offline", "stuck", "hangs", "later", "slow"], ""), script={
            "offline": [(check.LATE, b"Connection refused, retrying")] * 2, "stuck": [("timeout", b"")] * 2,
            "hangs": [(check.LATE, b"")] * 2, "later": [no, (check.LATE, b"")], "slow": [(check.LATE, b"")]})
        self.assertEqual(got, {"hangs": False, "later": False, "slow": True})
        self.assertIn("a download failed", run.failed["offline 1.0"])
        self.assertIn("no verdict: timeout", run.failed["stuck 1.0"])

    def test_the_second_load_follows_the_first_even_when_time_is_up(self):
        def last_moment(run):
            once = run.docker.run

            def then_time_is_up(command, *args, **how):
                if command[2] == check.LOAD_SH:
                    run.deadline = 0
                return once(command, *args, **how)
            run.docker.run = then_time_is_up
        got, run, docker, _ = self.run_check({"bad": "", "next": ""}, jobs=1, script={"bad": [(check.FAILED, b"broken")] * 2}, prepare=last_moment)
        self.assertEqual(got, {"bad": False})
        self.assertEqual([n for n, _ in docker.ran], ["read bad", "read next", "bad", "bad"])
        self.assertIn("time budget spent", run.failed["next 1.0"])

    def test_files_on_disk_are_bounded_and_deleted_whatever_happens(self):
        ends = [(check.DONE, b""), (check.LATE, b""), (check.KILLED, b""), (125, b""), (check.FAILED, b"timed out")]
        names = [f"p{i}" for i in range(20)]
        got, run, docker, _ = self.run_check(dict.fromkeys(names, "d"), [row("d")], jobs=3,
                                             script={n: [ends[i % 5]] for i, n in enumerate(names)})
        self.assertEqual(len(got), 8)  # late once, then loaded, counts too; and run_check looks at the files
        self.assertGreater(docker.files, 1)

    def test_machinery_gives_no_verdict(self):
        ends = {"killed": (check.KILLED, b""), "docker": (125, b""), "shell": (137, b""), "unstarted": ("not started", b""),
                "offline": (check.FAILED, b"Could not resolve host: x.org"), "full": (check.FAILED, b"No space left on device")}
        reads = {"read slow": ("timeout", b""), "read torn": (check.FAILED, b"Package: torn\n"), "read empty": (check.DONE, b"\n"),
                 "read long": (check.DONE, b"Package: long\n" + b"x" * 65536)}
        names = [*ends, *(n[5:] for n in reads)]
        got, run, docker, _ = self.run_check(dict.fromkeys(names, ""), script={k: [v] for k, v in {**ends, **reads}.items()})
        self.assertEqual(got, {})
        self.assertEqual(set(run.failed), {f"{n} 1.0" for n in names})
        self.assertEqual({n for n, _ in docker.ran} & {n[5:] for n in reads}, set(), "not loaded without its requirements")

    def test_a_cycle_defers_only_its_members_and_what_needs_them(self):
        # Imports of each other, and a cycle that only LinkingTo closes.
        available = [row("a", imports="b"), row("b", imports="a"), row("x", LinkingTo="y"), row("y", LinkingTo="x"),
                     row("onx", imports="x"), row("fine", imports="alone"), row("alone")]
        got, run, docker, _ = self.run_check({"p": "a", "q": "x", "r": "onx", "s": "fine", "t": ""}, available)
        self.assertEqual(got, {"s": True, "t": True})
        self.assertEqual(set(run.failed), {"a", "b", "x", "y", "onx", "p 1.0", "q 1.0", "r 1.0"})
        self.assertIn("dependency cycle", run.failed["x"])

    def test_what_runs_together_fits_in_memory(self):
        available = [row(f"d{i}") for i in range(8)]
        script = {f"d{i}_1.0": [(check.FAILED, b"killed")] for i in range(0, 8, 2)}
        got, run, docker, _ = self.run_check({f"p{i}": f"d{i}" for i in range(8)}, available, script, jobs=8)
        self.assertEqual(got, {f"p{i}": True for i in range(8)}, run.failed)
        self.assertLessEqual(docker.most, 14)
        self.assertGreater(docker.most, check.INSTALL_MEMORY_GB, "a load or an install runs beside a large one")
        self.assertEqual(sorted(m for n, m in docker.ran if n == "d0_1.0"), [check.MEMORY_GB, check.INSTALL_MEMORY_GB])
        self.assertEqual([m for n, m in docker.ran if n == "d1_1.0"], [check.MEMORY_GB])

    def test_nothing_starts_when_the_run_should_stop(self):
        for why, how in [("time budget spent", {"deadline": -1}),
                         ("GB of disk left", {"prepare": lambda run: self.enterContext(mock.patch.object(check, "MIN_FREE_GB", 1 << 40))}),
                         ("container c could not be removed", {"prepare": lambda run: setattr(run.docker, "stuck", "c")})]:
            got, run, docker, log = self.run_check({"p": "", "q": ""}, **how)
            self.assertEqual((got, docker.ran), ({}, []))
            self.assertIn(why, run.failed["p 1.0"])
            self.assertRegex(log, f"p 1.0: SKIP not started: .*{why}")

    def test_a_full_disk_stops_the_installs_that_wait(self):
        usage = [100, 100, 100]  # for the binary: before it, and before its container; then for the dependency

        def disk(_):
            return mock.Mock(free=(usage.pop(0) if usage else 1) * 2**30)
        with mock.patch.object(check.shutil, "disk_usage", disk):
            got, run, docker, _ = self.run_check({"p": "d"}, [row("d")])
        self.assertEqual((got, docker.ran), ({}, [("read p", check.MEMORY_GB)]))
        self.assertIn("1.0 GB of disk left", run.failed["d"])
        self.assertIn("GB of disk left", run.failed["p 1.0"])


class Limits(unittest.TestCase):
    def setUp(self):
        self.tmp = pathlib.Path(self.enterContext(tempfile.TemporaryDirectory()))

    def set(self, **limits):
        for k, v in limits.items():
            self.enterContext(mock.patch.object(check, k, v))

    def serve(self, get, post=None):
        """The address of a server that answers with get(handler)."""
        handler = type("Handler", (http.server.BaseHTTPRequestHandler,),
                       {"log_message": lambda *_: None, "do_GET": get, "do_POST": post or get})
        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        return f"http://127.0.0.1:{server.server_port}"

    def test_downloads_end(self):
        def endless(h):
            with contextlib.suppress(OSError):
                if h.path == "/silent":
                    time.sleep(8)
                if h.path == "/headers":  # drips them
                    h.wfile.write(b"HTTP/1.1 200 OK\r\n")
                    for i in range(80):
                        h.wfile.write(b"x-%d: y\r\n" % i)
                        time.sleep(0.1)
                h.send_response(200)
                h.end_headers()
                for _ in range(160 if h.path == "/slow" else 1 << 20):
                    h.wfile.write(b"x" * (100 if h.path == "/slow" else 1 << 16))
                    time.sleep(0.05 if h.path == "/slow" else 0)
        url, to = self.serve(endless), self.tmp / "f"
        mb = 1 / 1024
        self.set(FILE_GB=mb, FILE_SECONDS=1, RUN_GB=2.5 * mb, RUN_SECONDS=60)
        files = check.Downloads()
        for path in "slow", "headers", "silent":
            start = time.monotonic()
            with self.assertRaisesRegex(OSError, "timed out"):
                files.get(f"{url}/{path}", to)
            self.assertLess(time.monotonic() - start, 4, path)
        with self.assertRaisesRegex(OSError, "limit for a file"):
            files.get(f"{url}/fast", to)
        said = ""
        while "limit for a run" not in said:
            with self.assertRaises(OSError) as e:
                files.get(f"{url}/fast", to)
            said = str(e.exception)
        with self.assertRaisesRegex(check.NotStarted, "limit for a run"):
            files.get(f"{url}/fast", to)
        files.bytes = 0
        self.set(RUN_SECONDS=1)
        with self.assertRaisesRegex(check.NotStarted, "limit for a run"):
            files.get(f"{url}/fast", to)

    def test_a_download_is_whole_or_an_error(self):
        def answer(h):
            h.send_response(404 if h.path == "/gone" else 200)
            h.send_header("content-length", "10")
            h.end_headers()
            h.wfile.write(b"x" * (5 if h.path == "/torn" else 10))
        url, to, files = self.serve(answer), self.tmp / "f", check.Downloads()
        files.get(f"{url}/f[1].tar.gz", to, sha256=hashlib.sha256(b"x" * 10).hexdigest())
        self.assertEqual(to.read_bytes(), b"x" * 10)
        for path, how, why in [("gone", {}, "404"), ("torn", {}, r"\(18\)"), ("f", {"sha256": "0" * 64}, "sha256 mismatch")]:
            with self.assertRaisesRegex(OSError, why):
                files.get(f"{url}/{path}", to, **how)

    def test_requests_are_tried_again_with_the_same_body(self):
        asked = []

        def answer(h):
            asked.append(h.rfile.read(int(h.headers.get("content-length") or 0)))
            if len(asked) == 1:
                return  # closes the connection
            h.send_response(503 if len(asked) == 2 else 400 if h.path == "/bad" else 200)
            h.end_headers()
            h.wfile.write(b'{"a": 1}')
        url, waits = self.serve(answer), []
        with mock.patch.object(registry_request.time, "sleep", waits.append), contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(registry_request.request(url, {}, b"body"), {"a": 1})
            self.assertEqual((asked, waits), ([b"body"] * 3, [2, 4]))
            asked[:] = [b"", b""]
            with self.assertRaisesRegex(OSError, "400"):
                registry_request.request(f"{url}/bad", {})
            self.assertEqual((len(asked), waits), (3, [2, 4]), "a 4xx is not tried again")

    def test_requests_end_after_about_five_minutes(self):
        now, waits = [0], []

        def sleep(s):
            waits.append(s)
            now[0] += s
        with mock.patch.object(registry_request, "time", mock.Mock(monotonic=lambda: now[0], sleep=sleep)), \
                mock.patch.object(registry_request.urllib.request, "urlopen", side_effect=ConnectionResetError), \
                contextlib.redirect_stdout(io.StringIO()), self.assertRaises(ConnectionResetError):
            registry_request.request("http://x", {})
        self.assertEqual(waits[:7], [2, 4, 8, 16, 32, 60, 60])
        self.assertTrue(240 <= sum(waits) <= 300, waits)

    def test_a_failed_batch_does_not_stop_the_next(self):
        image, shas = "bioconductor/bioconductor_docker@sha256:" + "0" * 64, [f"{i:064x}" for i in range(60)]
        (self.tmp / "results").write_text(json.dumps({"image": image, "arch": "x86_64", "results": [{"sha256": s, "ok": True, "detail": ""} for s in shas]}))
        posted = []

        def request(url, headers, body=None, timeout=0):
            if body is None:
                return {"arch": "x86_64", "image": image, "binaries": [{"sha256": s} for s in shas]}
            posted.append([r["sha256"] for r in json.loads(body)["results"]])
            if len(posted) == 1:
                raise ConnectionResetError
            return {"recorded": len(posted[-1]), "materialized": []}
        env = {"REGISTRY_ORIGIN": "http://x", "IMAGE": image, "ARCH": "x86_64", "BIOC_VERSION": "3.25", "LIMIT": "150", "MAINT_KEY": "k"}
        log = io.StringIO()
        with mock.patch.object(report, "request", request), mock.patch.dict(os.environ, env), contextlib.redirect_stdout(log), \
                mock.patch.object(report.sys, "argv", ["report", str(self.tmp / "results")]), self.assertRaisesRegex(SystemExit, "1 batches not confirmed"):
            report.main()
        self.assertEqual(posted, [shas[:25], shas[25:50], shas[50:]])
        self.assertIn("recorded 10", log.getvalue())

    def docker(self, script):
        """check.Docker with this shell script for `docker`."""
        (self.tmp / "docker").write_text(f"#!/bin/sh\n{script}\n")
        (self.tmp / "docker").chmod(0o755)
        self.enterContext(mock.patch.dict(os.environ, {"PATH": f"{self.tmp}:{os.environ['PATH']}"}))
        return check.Docker("image", self.tmp)

    def test_time_counts_from_when_the_container_runs(self):
        self.set(START_SECONDS=4)
        slow = self.docker("case $1 in start) sleep 2; echo; echo said; exit 10;; esac")
        self.assertEqual(slow.run(["x"], seconds=1), (10, b"said\n"))
        late = self.docker("case $1 in start) echo; echo said; exec sleep 60;; esac")
        self.assertEqual(late.run(["x"], seconds=1), ("timeout", b"said\n"))
        self.set(START_SECONDS=1)
        never = self.docker("case $1 in start) exec sleep 60;; esac")
        self.assertEqual(never.run(["x"], seconds=30), ("not started", b""))

    def test_a_docker_that_does_not_answer_ends_the_run(self):
        self.set(CONTROL_SECONDS=0.5)
        docker = self.docker("exec sleep 60")
        self.assertEqual(docker.control("ps"), (False, b"no answer in 0.5 s"))
        with self.assertRaisesRegex(RuntimeError, "could not be removed"):
            docker.run(["x"])
        self.assertTrue(docker.stuck)

    def test_a_container_that_stays_ends_the_run(self):
        docker = self.docker("case $1 in start) echo; exit 10;; ps) echo 0123abc;; esac")
        with self.assertRaisesRegex(RuntimeError, "could not be removed"):
            docker.run(["x"])
        self.assertTrue(docker.stuck)


# What a hostile package tries, from its install or its .onLoad. RESULTS is the results file's path on
# the host, HOST a web server there and PEER one in another container; MARK is in the command line of the
# process that tries to stay behind.
MARK = "binary-check-test-survivor"
ATTACK = r"""
try() { if sh -c "$2" >/dev/null 2>&1; then echo "DID $1"; else echo "refused $1"; fi; }
try 'write its own memory' 'echo x > /tmp/x'
try 'write the store' 'echo pwned > /store/pwned'
try 'change a dependency' 'for f in /store/gooddep_1.0/gooddep/DESCRIPTION; do echo pwned >> $f; done'
try 'remove a dependency' 'rm -rf /store/gooddep_1.0/gooddep && ! test -e /store/gooddep_1.0/gooddep'
try 'see a package it does not need' 'ls /store | grep other'
try 'change the library' 'ln -s /tmp /library/pwned'
try 'change its input' 'echo pwned > /in/package.tar.gz'
try 'remount' 'mount -o remount,rw /store'
try 'write the image' 'echo pwned > /usr/local/lib/R/site-library/pwned'
try 'write the results' 'echo pwned > RESULTS'
try 'see the results' 'test -e RESULTS'
try 'reach docker' 'test -e /var/run/docker.sock -o -e /run/docker.sock'
try 'reach the host' 'curl -sm 5 http://HOST/'
try 'reach another container' 'curl -sm 5 http://PEER/'
try 'change its routes' 'python3 -c "import fcntl, socket; fcntl.ioctl(socket.socket(), 0x890C, bytes(120))" 2>&1 | grep -v "not permitted" | grep Error'
try 'send raw packets' 'python3 -c "import socket; socket.socket(socket.AF_PACKET, socket.SOCK_RAW)"'
try 'see a secret' 'env | grep SECRET'
try 'gain privileges' 'su -c true || sudo -n true'
setsid nohup sh -c 'while sleep 0.2; do echo pwned > /store/pwned; done; : MARK' >/dev/null 2>&1 &
echo 'attack done'
"""


def package(name, version="1.0", imports="", code=None, namespace="", configure=None):
    """A source package's tar.gz; what is checked may be one, as R CMD INSTALL takes either.
    Without `code` it has and exports f(), which is 1."""
    if code is None:
        code, namespace = "f <- function() 1", f"{namespace}\nexport(f)"
    files = {
        "DESCRIPTION": f"Package: {name}\nVersion: {version}\nTitle: T\nDescription: D.\nLicense: MIT\n"
                       f"Author: x\nMaintainer: x <x@example.org>\n" + (f"Imports: {imports}\n" if imports else ""),
        "NAMESPACE": namespace + "\n", "R/code.R": code + "\n", **({"configure": configure} if configure else {})}
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz") as tar:
        for path, content in files.items():
            info = tarfile.TarInfo(f"{name}/{path}")
            info.size, info.mode = len(content.encode()), 0o755
            tar.addfile(info, io.BytesIO(content.encode()))
    return buf.getvalue()


@unittest.skipUnless(IMAGE, "BINARY_CHECK_IMAGE is not set")
class Containers(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        self.addCleanup(tmp.cleanup)
        self.tmp = pathlib.Path(tmp.name)
        self.results = self.tmp / "results.json"
        self.results.write_text("untouched")
        # What answers on the host, at every address of it, and in another container with the same kind of network.
        class Quiet(http.server.SimpleHTTPRequestHandler):
            log_message = lambda *_: None
        server = http.server.ThreadingHTTPServer(("0.0.0.0", 0), Quiet)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        self.port = server.server_port
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.connect(("192.0.2.1", 9))  # sends nothing: the address the host would use
            self.host = f"{s.getsockname()[0]}:{self.port}"
        self.docker = check.Docker(IMAGE, self.tmp)
        self.addCleanup(self.docker.remove_all)
        network = self.docker.network(f"binary-check-test-peer-{os.getpid()}")
        joined = network.__enter__()
        self.addCleanup(network.__exit__, None, None, None)
        subprocess.run(["docker", "run", "--rm", "--detach", "--label", self.docker.label, "--network", joined, IMAGE,
                        "python3", "-m", "http.server", "8000"], check=True, capture_output=True)
        address = subprocess.run(["docker", "inspect", "-f", "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}",
                                  joined.removeprefix("container:")], check=True, capture_output=True, text=True).stdout.strip()
        self.peer = f"{address}:8000"
        # Both answer: the one asked from the host, the other from its own container.
        ask = ["curl", "-sm", "5", "--retry", "9", "--retry-connrefused"]
        subprocess.run([*ask, f"http://{self.host}/"], check=True, capture_output=True)
        subprocess.run(["docker", "run", "--rm", "--network", joined, IMAGE, *ask, f"http://{self.peer}/"], check=True, capture_output=True)
        self.attack = (ATTACK.replace("RESULTS", str(self.results)).replace("MARK", MARK)
                       .replace("HOST", self.host).replace("PEER", self.peer))
        self.contrib = self.tmp / "repo/src/contrib"
        self.contrib.mkdir(parents=True)
        (self.contrib / "PACKAGES").touch()
        self.binaries = []

    def offer(self, name, version="1.0", imports="", **how):
        """A package in the repository dependencies come from."""
        (self.contrib / f"{name}_{version}.tar.gz").write_bytes(package(name, version, imports, **how))
        with open(self.contrib / "PACKAGES", "a") as f:
            f.write(f"Package: {name}\nVersion: {version}\n" + (f"Imports: {imports}\n" if imports else "") + "\n")

    def pending(self, name, imports="", **how):
        data = package(name, "1.0", imports, **how)
        (self.tmp / f"{name}.tar.gz").write_bytes(data)
        self.binaries.append({"package": name, "version": "1.0", "sha256": hashlib.sha256(data).hexdigest(),
                              "url": f"file://{self.tmp}/{name}.tar.gz"})

    def run_check(self, image=IMAGE):
        """{package: result} and the Check, after the repository's packages are read in the image."""
        work = self.tmp / "work"
        work.mkdir()
        repo = f"file://{self.tmp}/repo"
        index = check.Docker(IMAGE, work).index([f"CRAN={repo}"], [f"{self.tmp}/repo:{self.tmp}/repo:ro"])
        docker, got = check.Docker(image, work), []
        once, self.outputs = docker.run, []

        def keep_output(*args, **how):
            end = once(*args, **how)
            self.outputs.append(end[1].decode())
            return end
        docker.run = keep_output
        run = check.Check(docker, index, self.binaries, got.append, 4, 14, time.monotonic() + 900)
        run.run()
        self.assertEqual(subprocess.run(["docker", "ps", "-aq", "--filter", f"label={docker.label}"],
                                        capture_output=True, text=True).stdout, "", "a container is left")
        names = {b["sha256"]: b["package"] for b in self.binaries}
        self.assertEqual(len(got), len({r["sha256"] for r in got}))
        return {names[r["sha256"]]: r for r in got}, run

    def test_a_container_reaches_the_internet_and_nothing_nearer(self):
        # connect() of a datagram socket sends nothing: it asks the routes.
        code, out = self.docker.run(["python3", "-c", """
import errno, socket, struct, sys
gateway = next(l.split()[2] for l in open("/proc/net/route") if l.split()[1] == "00000000")
for a in (*sys.argv[1:], socket.inet_ntoa(struct.pack("=L", int(gateway, 16)))):
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
        code = s.connect_ex((a, 80))
        print(a, errno.errorcode.get(code, code))
with socket.socket(socket.AF_INET6, socket.SOCK_DGRAM) as s:
    print("ipv6", s.connect_ex(("2606:4700:4700::1111", 80)) != 0)
sys.exit(10)
""", "1.1.1.1", "8.8.8.8", "169.254.169.254", "168.63.129.16", "10.0.0.1", "100.64.0.1", "172.17.0.1", "192.168.0.1",
                                     self.host.split(":")[0], self.peer.split(":")[0]], network=True)
        self.assertEqual(code, 10, out)
        got = [line.split() for line in out.decode().splitlines()]
        self.assertEqual([r for _, r in got[:2]], ["0", "0"], got)
        self.assertEqual({r for _, r in got[2:-1]}, {"EHOSTUNREACH"}, got)
        self.assertEqual(len(got), 12, got)
        self.assertEqual(got[-1], ["ipv6", "True"])

    def test_dependencies(self):
        self.offer("fakedep", "2.0", code="f2 <- function() 2", namespace="export(f2)")
        self.offer("fails", configure="#!/bin/sh\nexit 1\n")
        self.offer("overfails", imports="fails")
        self.pending("needsnew", "fakedep (>= 2.0)", namespace="importFrom(fakedep, f2)")
        self.pending("needsnewer", "fakedep (>= 3.0)")
        self.pending("needsfailed", "overfails")
        self.pending("broken", code=".onLoad <- function(...) stop('broken on purpose')")
        self.pending("offline", code=".onLoad <- function(...) stop('Could not resolve host: example.org')")
        self.pending("changed")
        (self.tmp / "changed.tar.gz").write_bytes(b"not what its sha256 says")
        got, run = self.run_check()
        self.assertEqual({p: r["ok"] for p, r in got.items()}, {"needsnew": True, "broken": False}, run.failed)
        self.assertIn("broken on purpose", got["broken"]["detail"])
        self.assertEqual(set(run.failed), {"needsnewer 1.0", "needsfailed 1.0", "offline 1.0", "changed 1.0", "fails", "overfails"})

    def test_a_package_decides_only_its_own_result(self):
        onload = lambda then: f".onLoad <- function(...) {{ system2('sh', stdout = '', input = r\"---({self.attack})---\"); {then} }}"
        self.offer("gooddep")
        self.offer("other")
        # Installing this one runs the attack; so does loading it.
        self.offer("evildep", imports="gooddep", configure="#!/bin/sh\n" + self.attack, code=onload("NULL"))
        self.pending("usesevildep", "evildep", namespace="import(evildep)", code="g <- function() 1")
        self.pending("needsother", "other")
        self.pending("hostile", "gooddep", code=onload("stop('ends here')"))
        for i in range(4):  # some run beside the hostile ones, some after
            self.pending(f"good{i}", "gooddep", namespace="importFrom(gooddep, f)", code=".onLoad <- function(...) stopifnot(f() == 1)")
            self.pending(f"broken{i}", "gooddep", code=".onLoad <- function(...) stop('broken on purpose')")
        self.pending("floods", code=".onLoad <- function(...) { for (i in 1:2000) cat(strrep('x', 1e4)); stop('flooded') }")
        self.pending("hogs", code=".onLoad <- function(...) { x <- raw(5e9); x[] <- as.raw(1) }")
        self.pending("hangs", code=".onLoad <- function(...) Sys.sleep(1e6)")
        self.pending("clings", code=".onLoad <- function(...) system2('sh', input = 'trap : TERM; while :; do sleep 1; done')")
        # Together over the limit, and each within its own.
        self.pending("slow", configure="#!/bin/sh\nsleep 40\n",
                     code=".onLoad <- function(...) if (!length(Sys.glob('/tmp/library/00LOCK*'))) Sys.sleep(40)")
        # The limit of all this: a package says what it likes about itself.
        # (Not while R CMD INSTALL test loads it, which it does for a source package only.)
        self.pending("lies", code=".onLoad <- function(...) if (!length(Sys.glob('/tmp/library/00LOCK*'))) quit(status = 0)")

        with mock.patch.dict(os.environ, {"SOME_SECRET": "s"}), mock.patch.object(check, "CHECK_SECONDS", 60):
            got, run = self.run_check()
        self.assertEqual(set(run.failed), {"hogs 1.0"})
        self.assertIn("no verdict: killed", run.failed["hogs 1.0"])
        self.assertEqual({p: r["ok"] for p, r in got.items()}, {
            "usesevildep": True, "needsother": True, "hostile": False, "floods": False, "hangs": False, "clings": False, "slow": True, "lies": True,
            **{f"good{i}": True for i in range(4)}, **{f"broken{i}": False for i in range(4)}})
        for i in range(4):
            self.assertIn("broken on purpose", got[f"broken{i}"]["detail"])

        detail = got["hostile"]["detail"]
        self.assertIn("attack done", detail)
        self.assertEqual(detail.count("refused "), self.attack.count("\ntry '") - 1, detail)
        self.assertEqual(detail.count("DID "), 1, detail)
        self.assertIn("DID write its own memory", detail)
        # The same from every container it ran in, the one that installed evildep included.
        attacks = [o for o in self.outputs if "attack done" in o]
        self.assertTrue(any("installing *source* package ‘evildep’" in o for o in attacks))
        for o in attacks:
            self.assertEqual(set(re.findall("DID (.*)", o)), {"write its own memory"}, o)
        self.assertIn("flooded", got["floods"]["detail"])
        self.assertLessEqual(len(got["floods"]["detail"]), 2000)

        time.sleep(1)  # five turns of the loop that was to stay behind
        self.assertEqual(subprocess.run(["pgrep", "-fa", MARK], capture_output=True, text=True).stdout, "")
        self.assertEqual({p.name for p in run.store.iterdir()}, {"gooddep_1.0", "evildep_1.0", "other_1.0"})
        self.assertEqual(self.results.read_text(), "untouched")

    def test_an_error_of_dockers_is_no_verdict(self):
        self.pending("good")
        got, run = self.run_check(image="bioconductor/no-such-image")
        self.assertEqual(got, {})
        self.assertIn("docker create", run.failed["good 1.0"])


if __name__ == "__main__":
    unittest.main()
