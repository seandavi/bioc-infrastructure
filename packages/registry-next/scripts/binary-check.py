"""Load check for compiled Linux binaries, each in a container of its own (ADR 0018, issues #271 and #370).

    IMAGE=bioconductor/bioconductor_docker@sha256:<digest of this arch> python3 scripts/binary-check.py

Runs on a machine with Docker, on the architecture being checked. Asks registry-next for the compiled
binaries not yet checked in IMAGE, installs and loads each in its own container of that image, and writes
ok or not to OUT_FILE. It has no credentials and posts nothing: scripts/binary-check-report.py does.

This program opens no package file and runs no package code. Containers do both, and what a container
says is its exit code and the end of its output, both read here. A container (see Docker.run) has no
privileges, and can write only to its own memory-backed /tmp. It reaches the internet, since some packages
download a file when they load, but no other container, nor this machine or its network (Docker.network).
A dependency is installed once, in a container that can also write its own directory of the store. Every
container sees, read-only, the installed directories of the packages it needs and no others.

Only an exit code that the check's own script gives is a verdict, and "not ok" takes two of them: what does
not load is tried again a moment later. A timeout, a failed download, a dependency that does not install, a
kill by the kernel or an error of Docker's is not one: the binary is left out, and stays pending. Nor is a
failure to load whose output says that a connection failed or that there was no space (AMBIGUOUS).

The run stays within the machine: what runs at once fits in its memory, downloads have a limit and are deleted
once used, and nothing starts when the disk is nearly full or when a container could not be removed.

Environment:
  IMAGE                 bioconductor/bioconductor_docker@sha256:<digest>
  REGISTRY_ORIGIN       registry-next origin (default the workers.dev Worker)
  BIOC_VERSION          default 3.25
  LIMIT                 binaries to ask for (default 150)
  OUT_FILE              results JSON, rewritten after each binary (default binary-check-results.json)
  TIME_BUDGET_SECONDS   start nothing new after this (default 4 h)
  JOBS                  containers at once (default one per CPU), as far as memory allows
  DNS                   the containers' resolver (default 1.1.1.1), for a network that allows only its own
  RECHECK               "true": take binaries already checked too, to try this script out

Needs curl. Standard library only.
"""
import concurrent.futures
import contextlib
import graphlib
import hashlib
import itertools
import json
import os
import pathlib
import platform
import re
import select
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse

from registry_request import request

HARD = ("Depends", "Imports", "LinkingTo")
NAME = re.compile(r"[A-Za-z][A-Za-z0-9.]*")
VERSION = re.compile(r"\d+([.-]\d+)*")
REQUIREMENT = re.compile(r"([A-Za-z][A-Za-z0-9.]*) ?(?:\( ?(>=|<=|==|!=|>|<) ?([^ )]+) ?\))?")

MEMORY_GB = 3           # for each container
INSTALL_MEMORY_GB = 8   # for a dependency that did not install with that: compiling rstan takes over 3
HOST_MEMORY_GB = 1.5    # left for this machine itself, Docker and the containers that hold a network
CHECK_SECONDS = 600     # to install one binary, and as long again to load it
AGAIN_SECONDS = 20      # between a failed load and the second one
INSTALL_SECONDS = 3600  # to install one dependency, compiling it if there is no binary
START_SECONDS = 120     # for a container to start
CONTROL_SECONDS = 60    # for any other Docker command
MIN_FREE_GB = 5         # of disk: with less, nothing new starts
# Downloads by this script, for one file and for the whole run; the run's seconds are added up over all files.
FILE_GB, FILE_SECONDS = 3, 900
RUN_GB, RUN_SECONDS = 30, 7200
DETAIL = 2000           # characters of output kept, as the registry keeps them
# What the scripts below exit with. Docker and a shell have codes of their own (1, 125 to 127, 137),
# so an error of theirs is never read as one of these.
DONE, FAILED, KILLED, LATE = 10, 11, 12, 13

# What R, curl and the system say when there was no connection, the server had an error of its own or a limit
# of the server's or the container's was reached. Not a 404: that file is gone for users too.
AMBIGUOUS = re.compile(rb"could(n't| not) (resolve|connect)|failed to connect|time-?out (of \d+ seconds )?was reached|timed out"
                       rb"|connection (reset|refused|closed|was closed|aborted)|(network is|host is) (unreachable|down)|no route to host"
                       rb"|SSL connect error|receiving data from the peer|transfer closed|bytes missing|recv failure|unexpected eof"
                       rb"|temporary failure in name resolution|name or service not known|rate limit"
                       rb"|HTTP (status was '|error |status |)(429|5\d\d)\b"
                       rb"|no space left on device|cannot allocate memory", re.I)

# Prints DESCRIPTION of package $0, or fails: a part of one would be read as fewer requirements.
READ_SH = f"""
set -o pipefail
tar --occurrence=1 -xzOf /in/package.tar.gz "$0/DESCRIPTION" 2>/dev/null | head -c 65536 && exit {DONE}
exit {FAILED}
"""
# Installs a dependency at $0, the path it is used from, since a package may keep it. Its temporary files can
# outgrow memory.
INSTALL_SH = f"""
mkdir "$TMPDIR" && R CMD INSTALL -l "$0" /in/package.tar.gz && exit {DONE}
exit {FAILED}
"""
# Installs and loads package $0, each within $1 seconds. The kernel may have killed a process that R started, and
# not R. What does not end when its time is up is killed too: Docker.run has the last word.
LOAD_SH = f"""
mkdir /tmp/library || exit 1
timeout -k 10 "$1" R CMD INSTALL -l /tmp/library /in/package.tar.gz &&
  timeout -k 10 "$1" R --no-save --quiet -e "suppressPackageStartupMessages(library($0))" && exit {DONE}
code=$?
[ $code = 124 ] && exit {LATE}
[ $code = 137 ] && exit {KILLED}
grep -qs '^oom_kill [1-9]' /sys/fs/cgroup/memory.events && exit {KILLED}
exit {FAILED}
"""

# Where this machine, its network and its cloud's services are: private, shared and link-local addresses, and
# the one public address Azure, where GitHub's runners are, has a service at. Docker.network adds this
# machine's own, which may be public.
BLOCKED = ("10.0.0.0/8", "100.64.0.0/10", "169.254.0.0/16", "172.16.0.0/12", "192.168.0.0/16", "168.63.129.16/32")
# Run in a network namespace. Its first argument is the resolver, which stays reachable; the others become
# unreachable, and so does the gateway, which is this machine, except as the way out. The image has no `ip`,
# so this is SIOCADDRT, with RTF_UP and RTF_GATEWAY or RTF_REJECT.
ROUTES_PY = """
import fcntl, ipaddress, socket, struct, sys
def add(net, flags, via="0.0.0.0"):
    net = ipaddress.ip_network(net)
    address = lambda a: struct.pack("=HH4s8x", socket.AF_INET, 0, socket.inet_aton(str(a)))
    fcntl.ioctl(s, 0x890B, struct.pack("@L16s16s16sHhLPhPLLH", 0, address(net.network_address), address(via),
                                       address(net.netmask), 1 | flags, *[0] * 8))
s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
rows = [line.split() for line in open("/proc/net/route")]
gateway = socket.inet_ntoa(struct.pack("=L", int(next(r[2] for r in rows if r[1] == "00000000"), 16)))
add(sys.argv[1], 2, gateway)
for net in {*sys.argv[2:], gateway}:  # this machine's addresses may include the gateway
    add(net, 0x200)
"""

UA = {"user-agent": "bioc-registry-next binary-check"}

# What the image has installed and what the repositories offer, as R itself selects it. No package code
# runs. Arguments: name=url, the repositories to use before the image's own CRAN.
INDEX_R = """
repos <- do.call(c, lapply(strsplit(commandArgs(TRUE), "=", fixed = TRUE), function(x) setNames(x[2], x[1])))
if (!"CRAN" %in% names(repos)) repos <- c(repos, getOption("repos")["CRAN"])
rows <- function(m, cols) as.data.frame(m[!duplicated(m[, "Package"]), cols, drop = FALSE], row.names = FALSE)
cols <- c("Package", "Version", "Depends", "Imports", "LinkingTo")
cat(jsonlite::toJSON(list(
  agent = getOption("HTTPUserAgent"),
  installed = rows(installed.packages(), c(cols, "Priority")),
  available = rows(available.packages(repos = repos), c(cols, "File", "Repository"))
), auto_unbox = TRUE))
"""


class Unmet(Exception):
    """A requirement that neither the image nor the repositories meet."""


class NotStarted(Exception):
    """The run takes no new work now, or none of this kind."""


# ---------- requirements ----------

def dcf(text):
    """The fields of a DESCRIPTION, continuation lines joined."""
    fields, key = {}, None
    for line in text.splitlines():
        if line[:1] in (" ", "\t"):
            if key:
                fields[key] += " " + line.strip()
        elif ":" in line:
            key, _, value = line.partition(":")
            fields[key] = value.strip()
    return fields


def requirements(desc, fields=HARD):
    """[(package, op, version)] of a DESCRIPTION's or index row's fields; op is None without a constraint."""
    out = []
    for entry in ",".join(desc.get(f) or "" for f in fields).split(","):
        entry = " ".join(entry.split())
        if not entry:
            continue
        m = REQUIREMENT.fullmatch(entry)
        if not m:
            raise Unmet(f"unreadable requirement {entry[:100]!r}")
        if m[1] != "R":
            out.append(m.groups())
    return out


def meets(have, op, want):
    """R's package_version comparison: numbers between dots and dashes, and 1.0 < 1.0.0."""
    if op is None:
        return True
    if not (VERSION.fullmatch(have) and VERSION.fullmatch(want)):
        return False
    a, b = ([int(n) for n in re.split("[.-]", v)] for v in (have, want))
    return {">=": a >= b, "<=": a <= b, "==": a == b, "!=": a != b, ">": a > b, "<": a < b}[op]


class Index:
    """What the image has and what the repositories offer: INDEX_R's rows by package name."""

    def __init__(self, raw):
        self.agent = raw.get("agent") or UA["user-agent"]
        rows = {k: {r["Package"]: r for r in raw[k] if NAME.fullmatch(r["Package"]) and VERSION.fullmatch(r["Version"])}
                for k in ("installed", "available")}
        self.base = {p for p, r in rows["installed"].items() if r.get("Priority") == "base"}
        self.installed, self.available = rows["installed"], rows["available"]

    def library(self, reqs):
        """The packages to add to the image's own for `reqs` to be met, recursively through Depends and
        Imports, version constraints included. The image's copy is used unless a constraint rules it out."""
        replaced = set()
        while True:
            chosen, todo = {}, list(reqs)
            while todo:
                pkg, op, version = todo.pop()
                if pkg in self.base:
                    continue
                own = pkg in self.installed and pkg not in replaced
                row = (self.installed if own else self.available).get(pkg)
                if row is None or not meets(row["Version"], op, version):
                    if not own:
                        raise Unmet(f"{pkg} ({op} {version})" if op else pkg)
                    replaced.add(pkg)
                    break  # choose again without the image's copy
                if pkg not in chosen:
                    chosen[pkg] = own
                    todo += requirements(row, ("Depends", "Imports"))
            else:
                return {p for p, own in chosen.items() if not own}


# ---------- containers ----------

class Docker:
    def __init__(self, image, work, dns="1.1.1.1"):
        self.image, self.work, self.dns = image, pathlib.Path(work), dns
        self.label = f"bioc-binary-check={os.getpid()}-{time.time_ns()}"
        self.count = itertools.count()
        self.stuck = None  # the container that could not be removed: nothing may start after it

    def control(self, *args):
        """A Docker command that does not wait for a package: (whether it worked, its output)."""
        try:
            p = subprocess.run(["docker", *args], capture_output=True, timeout=CONTROL_SECONDS)
        except subprocess.TimeoutExpired:
            return False, f"no answer in {CONTROL_SECONDS} s".encode()
        return p.returncode == 0, p.stderr if p.returncode else p.stdout

    def must(self, *args):
        worked, out = self.control(*args)
        if not worked:
            raise RuntimeError(f"docker {args[0]}{quoted(out)}")

    def remove(self, name):
        """Returns once Docker says that the container is gone, however it ended."""
        for _ in range(3):
            self.control("rm", "--force", name)
            worked, out = self.control("ps", "--all", "--quiet", "--filter", f"name=^{name}$")
            if worked and not out.strip():
                return
            time.sleep(1)
        self.stuck = name
        raise RuntimeError(f"container {name} could not be removed")

    @contextlib.contextmanager
    def network(self, name):
        """The internet for one container, as its --network: a Docker network of its own, and in it a container
        that runs nothing of a package's and has the privilege to say what cannot be reached from there."""
        # ponytail: Docker's default address pools hold about 30 networks; give them subnets if JOBS nears that.
        name += "-net"
        own = subprocess.run(["hostname", "-I"], capture_output=True, text=True, check=True).stdout.split()
        try:
            self.must("network", "create", "--label", self.label, "--ipv6=false", name)
            self.must("run", "--detach", "--name", name, "--label", self.label, "--pull", "never", "--network", name,
                      "--dns", self.dns, "--user", "0", "--cap-drop", "ALL", "--cap-add", "NET_ADMIN", "--read-only",
                      self.image, "sleep", "infinity")
            self.must("exec", name, "python3", "-I", "-c", ROUTES_PY, self.dns, *BLOCKED, *(a for a in own if ":" not in a))
            yield f"container:{name}"
        finally:
            try:
                self.remove(name)
            finally:
                self.control("network", "rm", name)

    def run(self, command, mounts=(), env=None, seconds=None, keep=4 * DETAIL, network=False,
            stderr=subprocess.STDOUT, memory=MEMORY_GB):
        """Runs `command` in a new container, which is gone afterwards. Returns (exit code, the last `keep` bytes
        of its output), the code "timeout" when it was still running after `seconds` (CHECK_SECONDS), and "not
        started" when it was not running after START_SECONDS. Raises an exception when Docker fails."""
        name = f"{self.label.replace('=', '-')}-{next(self.count)}"
        with self.network(name) if network else contextlib.nullcontext("none") as joined:
            try:
                self.must(
                    "create", "--name", name, "--label", self.label, "--pull", "never",
                    "--network", joined, "--read-only", "--tmpfs", "/tmp:rw,exec,nosuid,nodev,size=2g",
                    "--user", f"{os.getuid()}:{os.getgid()}", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
                    "--memory", f"{memory}g", "--memory-swap", f"{memory}g", "--cpus", "1", "--pids-limit", "512",
                    # Else Docker keeps all of the output on the disk.
                    "--log-driver", "none", "--workdir", "/tmp",
                    *(x for k, v in {"HOME": "/tmp", **(env or {})}.items() for x in ("--env", f"{k}={v}")),
                    *(x for m in mounts for x in ("--volume", m)),
                    # The empty line says that the container runs.
                    self.image, "bash", "-c", 'echo; exec "$0" "$@"', *command)
                return self.follow(name, seconds or CHECK_SECONDS, keep, stderr)
            finally:
                self.remove(name)

    def follow(self, name, seconds, keep, stderr):
        """Starts a container and reads its output until it ends or its time is up."""
        p = subprocess.Popen(["docker", "start", "--attach", name], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=stderr)
        try:
            tail, late, end = b"", "not started", time.monotonic() + START_SECONDS
            while True:
                left = end - time.monotonic()
                if left <= 0 or not select.select([p.stdout], [], [], left)[0]:
                    return late, tail
                chunk = os.read(p.stdout.fileno(), 1 << 16)
                if not chunk:
                    return p.wait(CONTROL_SECONDS), tail
                if late == "not started" and chunk[:1] == b"\n":
                    chunk, late, end = chunk[1:], "timeout", time.monotonic() + seconds
                tail = (tail + chunk)[-keep:]
        finally:
            p.kill()
            p.wait()
            p.stdout.close()

    def remove_all(self):
        """Any container or network a failed Docker command left."""
        ids = self.control("ps", "--all", "--quiet", "--filter", f"label={self.label}")[1].decode().split()
        if ids:
            self.control("rm", "--force", *ids)
        self.control("network", "prune", "--force", "--filter", f"label={self.label}")

    def index(self, repos, mounts=()):
        # Runs R and jsonlite from the image, no package from elsewhere.
        code, out = self.run(["Rscript", "-e", INDEX_R, *repos], mounts, keep=1 << 28, network=True, stderr=None)
        if code != 0:
            raise RuntimeError(f"cannot read the image's packages and the repositories: exit {code}")
        return Index(json.loads(out))


def text(output, n=DETAIL):
    return output.decode("utf-8", "replace")[-n:]


def quoted(output, lines=8):
    """Package output for the job's log: no line can be read as a workflow command."""
    clean = "".join(c if c.isprintable() or c == "\n" else " " for c in text(output)).replace("##[", "## [")
    return "".join(f"\n    | {line}" for line in clean.splitlines()[-lines:])


class Downloads:
    """Files, within the limits for one and for all of a run."""

    def __init__(self):
        self.bytes, self.seconds, self.lock = 0, 0.0, threading.Lock()

    def get(self, url, to, agent=UA["user-agent"], sha256=None):
        if self.bytes > RUN_GB * 2**30 or self.seconds > RUN_SECONDS:
            raise NotStarted(f"{self} already, the limit for a run")
        h, size, start = hashlib.sha256(), 0, time.monotonic()
        # curl for its --max-time, which holds whatever the server does. Its --max-filesize does not, in older
        # versions, when the server does not say the size, so that is counted here.
        p = subprocess.Popen(["curl", "--disable", "--globoff", "--fail", "--silent", "--show-error", "--location",
                              "--max-time", str(FILE_SECONDS), "--user-agent", agent, "--url", url],
                             stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        try:
            with p, open(to, "wb") as f:
                try:
                    while chunk := p.stdout.read1(1 << 20):
                        size += len(chunk)
                        with self.lock:
                            self.bytes += len(chunk)
                        if size > FILE_GB * 2**30:
                            raise OSError(f"{url}: over the limit for a file, {FILE_GB} GB")
                        if self.bytes > RUN_GB * 2**30:
                            raise OSError(f"{url}: over the limit for a run, {RUN_GB} GB")
                        h.update(chunk)
                        f.write(chunk)
                    said = p.stderr.read()
                except BaseException:
                    p.kill()
                    raise
        finally:
            with self.lock:
                self.seconds += time.monotonic() - start
        if p.returncode:
            raise OSError(f"{url}: {text(said, 300).strip()}")
        if sha256 and h.hexdigest() != sha256:
            raise OSError(f"{url}: sha256 mismatch")

    def __str__(self):
        return f"{self.bytes / 2**30:.1f} GB downloaded in {self.seconds:.0f} s"


# ---------- the check ----------

class Check:
    """Checks `binaries` ({package, version, sha256, url}), calling record({sha256, ok, detail}) for each verdict.
    `jobs` containers run at once at most, and no more than fit together in `memory` GB."""

    def __init__(self, docker, index, binaries, record, jobs, memory, deadline):
        self.docker, self.index, self.binaries, self.record = docker, index, binaries, record
        self.jobs, self.memory, self.deadline = jobs, max(int(memory), MEMORY_GB), deadline
        self.free, self.changed, self.turn = self.memory, threading.Condition(), threading.Lock()
        self.downloads = Downloads()
        self.store, self.inputs, self.libraries = (docker.work / d for d in ("store", "in", "libraries"))
        for d in (self.store, self.inputs, self.libraries):
            d.mkdir()
        self.failed = {}  # dependency or binary: why there is no result

    def may_start(self, second=False):
        """Raises NotStarted when the run takes no new work. The second load of a binary is not new."""
        if self.docker.stuck:
            raise NotStarted(f"container {self.docker.stuck} could not be removed")
        if second:
            return
        if time.monotonic() > self.deadline:
            raise NotStarted("time budget spent")
        free = shutil.disk_usage(self.docker.work).free / 2**30
        if free < MIN_FREE_GB:
            raise NotStarted(f"{free:.1f} GB of disk left, under {MIN_FREE_GB}")

    @contextlib.contextmanager
    def room(self, memory=MEMORY_GB):
        """Waits until containers of `memory` GB, one at a time, fit beside those running."""
        with self.turn, self.changed:  # one waits at a time, so that small ones do not keep a large one waiting
            self.changed.wait_for(lambda: self.free >= memory)
            self.free -= memory
        try:
            self.may_start()
            yield
        finally:
            with self.changed:
                self.free += memory
                self.changed.notify_all()

    def directory(self, pkg):
        return f"{pkg}_{self.index.available[pkg]['Version']}"

    def mounts(self, key, packages):
        """This container's input file, the directories `packages` are installed in, and a library of links to them."""
        library = self.libraries / key
        if not library.exists():
            library.mkdir()
            for p in packages:
                (library / p).symlink_to(f"/store/{self.directory(p)}/{p}")
        return [f"{self.inputs / key}:/in:ro", f"{library}:/library:ro",
                *(f"{self.store / d}:/store/{d}:ro" for d in map(self.directory, sorted(packages)))]

    @contextlib.contextmanager
    def input(self, key, url, **how):
        """Downloads a container's input file, which is deleted afterwards: there are never more of them than `jobs`."""
        directory = self.inputs / key
        directory.mkdir()
        try:
            self.downloads.get(url, directory / "package.tar.gz", **how)
            yield
        finally:
            shutil.rmtree(directory, ignore_errors=True)

    def read(self, b):
        """The packages a binary's library needs. `load` downloads the file again: what to install first depends
        on all of them, and together they could fill the disk."""
        if not NAME.fullmatch(b["package"]):
            raise Unmet("not a package name")
        with self.input(b["sha256"], b["url"], sha256=b["sha256"]), self.room():
            code, out = self.docker.run(["bash", "-c", READ_SH, b["package"]], [f"{self.inputs / b['sha256']}:/in:ro"], keep=1 << 17)
        desc = dcf(out.decode("utf-8", "replace"))
        if code != DONE or len(out) >= 65536 or desc.get("Package") != b["package"]:
            raise RuntimeError(f"cannot read its DESCRIPTION: {code}, {len(out)} bytes")
        return self.index.library(requirements(desc))

    def install(self, pkg, needs):
        """One dependency into the store. R CMD INSTALL only unpacks a binary, but a source package runs
        its own code and that of the packages it needs, and may download more (tiledb)."""
        for p in needs:
            if p in self.failed:
                raise Unmet(f"{p}, which did not install")
        row, key = self.index.available[pkg], self.directory(pkg)
        target = self.store / key
        with self.input(key, f"{row['Repository']}/{row.get('File') or key + '.tar.gz'}", agent=self.index.agent):
            for memory in (MEMORY_GB, min(INSTALL_MEMORY_GB, self.memory)):
                target.mkdir()
                start = time.monotonic()
                with self.room(memory):
                    code, out = self.docker.run(
                        ["bash", "-c", INSTALL_SH, f"/store/{key}"], [*self.mounts(key, needs), f"{target}:/store/{key}:rw"],
                        {"R_LIBS": "/library", "TMPDIR": f"/store/{key}/.tmp"}, network=True, memory=memory,
                        seconds=min(INSTALL_SECONDS, max(1, self.deadline - time.monotonic())))
                if time.monotonic() - start > 60:
                    print(f"{pkg}: {time.monotonic() - start:.0f} s to install, waiting for memory included, with {memory} GB: {code}", flush=True)
                # What a failed one wrote could fill the disk.
                shutil.rmtree(target if code != DONE else target / ".tmp", ignore_errors=True)
                if code != FAILED:
                    break
        if code != DONE:
            raise RuntimeError(f"install ended with {code}{quoted(out)}")

    def load(self, b, needs):
        """One binary's result, or an exception when there is no verdict. "Not ok" takes two loads that failed or that
        R was still at when its time was up; the second follows at once, so that the end of the run cannot come between."""
        for p in needs:
            if p in self.failed:
                raise Unmet(f"{p}, which did not install")
        first = None
        with self.input(b["sha256"], b["url"], sha256=b["sha256"]), self.room():
            while True:
                code, out = self.docker.run(["bash", "-c", LOAD_SH, b["package"], str(CHECK_SECONDS)], self.mounts(b["sha256"], needs),
                                            {"R_LIBS": "/tmp/library:/library"}, network=True,
                                            seconds=2 * CHECK_SECONDS + 60, keep=1 << 20)  # all that AMBIGUOUS should see
                if code == DONE:
                    if first is not None:
                        print(f"{b['package']} {b['version']}: loaded the second time; the first ended with{quoted(first)}", flush=True)
                    return {"sha256": b["sha256"], "ok": True, "detail": ""}
                if code == "timeout":  # the container's, not R's: LOAD_SH should have ended by itself
                    raise RuntimeError(f"no verdict: timeout, the container did not end{quoted(out)}")
                if code == KILLED:
                    raise RuntimeError(f"no verdict: killed, over {MEMORY_GB} GB of memory or after its time{quoted(out)}")
                if code not in (FAILED, LATE):
                    raise RuntimeError(f"no verdict: {code}{quoted(out)}")
                if AMBIGUOUS.search(out):
                    raise RuntimeError(f"no verdict: a download failed, or there was no space{quoted(out)}")
                if code == LATE:
                    out += f"\nstopped after {CHECK_SECONDS} s".encode()
                if first is not None:
                    return {"sha256": b["sha256"], "ok": False, "detail": text(out)}
                first = out
                time.sleep(AGAIN_SECONDS)
                self.may_start(second=True)

    def attempt(self, label, f, *args):
        """f(*args), or None with the reason in the log and in `failed`: what goes wrong with one package
        stops only what needs it."""
        try:
            self.may_start()
            return f(*args)
        except NotStarted as e:
            why = f"not started: {e}"
        except Unmet as e:
            why = f"requirements not met: {e}"
        except Exception as e:  # whatever it is, it is no verdict
            why = f"{type(e).__name__}: {e}"
        self.fail(label, why)
        return None

    def fail(self, label, why):
        self.failed[label] = why
        print(f"{label}: SKIP {why}", flush=True)

    def dependencies(self, wanted):
        """{package: the packages its library needs} for `wanted` and all they need, LinkingTo included, without
        a cycle: what is in one, or needs what is, has failed."""
        installs, todo = {}, list(wanted)
        while todo:
            p = todo.pop()
            if p in installs:
                continue
            try:
                installs[p] = self.index.library(requirements(self.index.available[p]))
            except Unmet as e:
                installs[p] = set()
                self.fail(p, f"requirements not met: {e}")
            todo += installs[p]
        ordered = set()
        while ready := {p for p, needs in installs.items() if p not in ordered and needs <= ordered}:
            ordered |= ready
        for p in installs.keys() - ordered:
            self.fail(p, f"in a dependency cycle, or needs a package in one: {', '.join(sorted(installs[p] - ordered))}")
            installs[p] = set()
        return installs

    def run(self):
        by_label = {f"{b['package']} {b['version']}": b for b in self.binaries}
        with concurrent.futures.ThreadPoolExecutor(self.jobs) as pool:
            read = list(pool.map(lambda x: self.attempt(x[0], self.read, x[1]), by_label.items()))
            checks = {label: needs for label, needs in zip(by_label, read) if needs is not None}
            installs = self.dependencies(p for needs in checks.values() for p in needs)
            print(f"{len(checks)} binaries to load, {len(installs)} dependencies to install; {self.downloads}", flush=True)

            # A label has a space in it, so it is never a dependency's name.
            order = graphlib.TopologicalSorter({**installs, **checks})
            order.prepare()
            running = {}
            while order.is_active():
                for node in order.get_ready():
                    if node in checks:
                        f = pool.submit(self.attempt, node, self.load, by_label[node], checks[node])
                    else:
                        f = pool.submit(lambda p: None if p in self.failed else self.attempt(p, self.install, p, installs[p]), node)
                    running[f] = node
                for f in concurrent.futures.wait(running, return_when=concurrent.futures.FIRST_COMPLETED).done:
                    node, result = running.pop(f), f.result()
                    if result:
                        self.record(result)
                        print(f"{node}: {'ok' if result['ok'] else 'NOT OK, twice'}", flush=True)
                    order.done(node)


def main():
    origin = os.environ.get("REGISTRY_ORIGIN", "https://bioc-registry-next.seandavi.workers.dev").rstrip("/")
    bioc, limit, image = os.environ.get("BIOC_VERSION", "3.25"), os.environ.get("LIMIT", "150"), os.environ["IMAGE"]
    out_file = pathlib.Path(os.environ.get("OUT_FILE", "binary-check-results.json"))
    memory = os.sysconf("SC_PAGE_SIZE") * os.sysconf("SC_PHYS_PAGES") / 2**30
    memory -= HOST_MEMORY_GB
    jobs = int(os.environ.get("JOBS") or max(1, min(os.cpu_count(), int(memory / MEMORY_GB))))
    start = time.monotonic()
    arch = platform.machine()  # x86_64 | aarch64, as R.version$arch and the public Linux path spell it

    # Nothing was checked in an image that does not exist, so everything is pending in it.
    asked = re.sub(r"[0-9a-f]{64}$", "0" * 64, image) if os.environ.get("RECHECK") == "true" else image
    q = urllib.parse.urlencode({"bioc_version": bioc, "arch": arch, "image": asked, "limit": limit})
    pending = request(f"{origin}/api/v1/binary-checks/pending?{q}", UA)
    if pending["arch"] != arch:
        sys.exit("pending response is for another arch")
    binaries = [{**b, "url": origin + b["path"]} for b in pending["binaries"]]
    print(f"{len(binaries)} pending {arch} binaries for Bioconductor {bioc} (R {pending['r_minor']}); {jobs} containers at once, in {memory:.1f} GB of memory", flush=True)

    results = []

    def record(*result):
        results.extend(result)
        part = out_file.with_suffix(".part")
        try:
            part.write_text(json.dumps({"image": image, "arch": arch, "results": results}))
            part.replace(out_file)
        except OSError as e:  # a dependency being installed can fill the disk; the next time writes these too
            print(f"cannot write the results yet: {e}", flush=True)

    record()
    if not binaries:
        return
    distro = re.search(r"/bin/linux/([^/]+)/", binaries[0]["path"])[1]  # resolute-x86_64
    repos = [f"universe=https://bioc.r-universe.dev/bin/linux/{distro}/{pending['r_minor']}/",
             # r-universe does not build annotation or experiment data packages.
             f"BioCann=https://bioconductor.org/packages/{bioc}/data/annotation",
             f"BioCexp=https://bioconductor.org/packages/{bioc}/data/experiment"]
    # A hostile build can leave directories that cannot be removed; the runner is thrown away anyway.
    with tempfile.TemporaryDirectory(prefix="binary-check-", ignore_cleanup_errors=True) as work:
        docker = Docker(image, work, os.environ.get("DNS") or "1.1.1.1")
        free = lambda: f"{shutil.disk_usage(work).free / 2**30:.0f} GB of disk free"
        print(free(), flush=True)
        try:
            check = Check(docker, docker.index(repos), binaries, record, jobs, memory,
                          start + float(os.environ.get("TIME_BUDGET_SECONDS", "14400")))
            check.run()
            print(f"{check.downloads}; {free()}", flush=True)
        finally:
            docker.remove_all()
    record()
    print(f"checked {len(results)} of {len(binaries)} in {time.monotonic() - start:.0f} s; results in {out_file}")
    if docker.stuck:
        sys.exit(f"stopped taking new work: container {docker.stuck} could not be removed")


if __name__ == "__main__":
    main()
