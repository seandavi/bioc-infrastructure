"""binary-check.py: python3 -m unittest discover -s scripts

The tests of what one package can do to another run in real containers, and only when BINARY_CHECK_IMAGE
names a bioconductor_docker image that is already here:

    BINARY_CHECK_IMAGE=bioconductor/bioconductor_docker:devel python3 -m unittest discover -s scripts

None of them needs the internet: whether an address can be reached is asked of the routes.
"""
import hashlib
import http.server
import importlib.util
import io
import os
import pathlib
import socket
import subprocess
import tarfile
import tempfile
import threading
import time
import unittest
from unittest import mock

spec = importlib.util.spec_from_file_location("check", pathlib.Path(__file__).with_name("binary-check.py"))
check = importlib.util.module_from_spec(spec)
spec.loader.exec_module(check)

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

    def test_tells_a_failed_download_from_a_failure(self):
        for said in ["Could not resolve host: github.com", "Couldn't connect to server", "Timeout was reached [x.org]",
                     "cannot open URL 'https://x.org/f': HTTP status was '503 Service Unavailable'", "HTTP 502 Bad Gateway."]:
            self.assertTrue(check.OFFLINE.search(said.encode()), said)
        for said in ["HTTP status was '404 Not Found'", "HTTP 404 Not Found.", "there is no package called 'x'", "object 'f' not found"]:
            self.assertFalse(check.OFFLINE.search(said.encode()), said)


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
        run = check.Check(docker, index, self.binaries, got.append, 4, time.monotonic() + 600)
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
        # Installing this one runs the attack; so does loading it.
        self.offer("evildep", imports="gooddep", configure="#!/bin/sh\n" + self.attack, code=onload("NULL"))
        self.pending("usesevildep", "evildep", namespace="import(evildep)", code="g <- function() 1")
        self.pending("hostile", "gooddep", code=onload("stop('ends here')"))
        for i in range(4):  # some run beside the hostile ones, some after
            self.pending(f"good{i}", "gooddep", namespace="importFrom(gooddep, f)", code=".onLoad <- function(...) stopifnot(f() == 1)")
            self.pending(f"broken{i}", "gooddep", code=".onLoad <- function(...) stop('broken on purpose')")
        self.pending("floods", code=".onLoad <- function(...) { for (i in 1:2000) cat(strrep('x', 1e4)); stop('flooded') }")
        self.pending("hogs", code=".onLoad <- function(...) { x <- raw(5e9); x[] <- as.raw(1) }")
        self.pending("hangs", code=".onLoad <- function(...) Sys.sleep(1e6)")
        # The limit of all this: a package says what it likes about itself.
        # (Not while R CMD INSTALL test loads it, which it does for a source package only.)
        self.pending("lies", code=".onLoad <- function(...) if (!length(Sys.glob('/tmp/library/00LOCK*'))) quit(status = 0)")

        with mock.patch.dict(os.environ, {"SOME_SECRET": "s"}), mock.patch.object(check, "CHECK_SECONDS", 60):
            got, run = self.run_check()
        self.assertEqual(run.failed, {})
        self.assertEqual({p: r["ok"] for p, r in got.items()}, {
            "usesevildep": True, "hostile": False, "floods": False, "hogs": False, "hangs": False, "lies": True,
            **{f"good{i}": True for i in range(4)}, **{f"broken{i}": False for i in range(4)}})
        for i in range(4):
            self.assertIn("broken on purpose", got[f"broken{i}"]["detail"])

        detail = got["hostile"]["detail"]
        self.assertIn("attack done", detail)
        self.assertEqual(detail.count("refused "), self.attack.count("\ntry '") - 1, detail)
        self.assertEqual(detail.count("DID "), 1, detail)
        self.assertIn("DID write its own memory", detail)
        self.assertIn("flooded", got["floods"]["detail"])
        self.assertLessEqual(len(got["floods"]["detail"]), 2000)
        self.assertIn("stopped after 60 s", got["hangs"]["detail"])

        time.sleep(1)  # five turns of the loop that was to stay behind
        self.assertEqual(subprocess.run(["pgrep", "-fa", MARK], capture_output=True, text=True).stdout, "")
        self.assertEqual({p.name for p in run.store.iterdir()}, {"gooddep_1.0", "evildep_1.0"})
        self.assertEqual(self.results.read_text(), "untouched")

    def test_an_error_of_dockers_is_no_verdict(self):
        self.pending("good")
        got, run = self.run_check(image="bioconductor/no-such-image")
        self.assertEqual(got, {})
        self.assertIn("docker: exit 125", run.failed["good 1.0"])


if __name__ == "__main__":
    unittest.main()
