"""Load check for compiled Linux binaries, each in a container of its own (ADR 0018, issues #271 and #370).

    IMAGE=bioconductor/bioconductor_docker@sha256:<digest of this arch> python3 scripts/binary-check.py

Runs on a machine with Docker, on the architecture being checked. Asks registry-next for the compiled
binaries not yet checked in IMAGE, installs and loads each in its own container of that image, and writes
ok or not to OUT_FILE. It has no credentials and posts nothing: scripts/binary-check-report.py does.

This program opens no package file and runs no package code. Containers do both, and what a container
says is its exit code and the end of its output, both read here. A container (see Docker.run) has no
privileges, and can write only to its own memory-backed /tmp. It reaches the internet, since some packages
download a file when they load, but no other container, nor this machine or its network (Docker.network).
A dependency is installed once, in a container that can also write its own directory of the store and
nothing else; every container sees the store read-only, and in its library only the packages it needs.

Only an exit code that the check's own script gives is a verdict. A failed download, a dependency that
does not install or an error of Docker's is not one: the binary is left out, and stays pending. Nor is a
failure to load whose output says that a connection failed (OFFLINE).

Environment:
  IMAGE                 bioconductor/bioconductor_docker@sha256:<digest>
  REGISTRY_ORIGIN       registry-next origin (default the workers.dev Worker)
  BIOC_VERSION          default 3.25
  LIMIT                 binaries to ask for (default 150)
  OUT_FILE              results JSON, rewritten after each binary (default binary-check-results.json)
  TIME_BUDGET_SECONDS   start nothing new after this (default 4 h)
  JOBS                  containers at once (default one per CPU, as far as memory allows)
  DNS                   the containers' resolver (default 1.1.1.1), for a network that allows only its own
  RECHECK               "true": take binaries already checked too, to try this script out

Standard library only.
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
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse
import urllib.request

HARD = ("Depends", "Imports", "LinkingTo")
NAME = re.compile(r"[A-Za-z][A-Za-z0-9.]*")
VERSION = re.compile(r"\d+([.-]\d+)*")
REQUIREMENT = re.compile(r"([A-Za-z][A-Za-z0-9.]*) ?(?:\( ?(>=|<=|==|!=|>|<) ?([^ )]+) ?\))?")

MEMORY_GB = 3           # for each container; as many run at once as fit in the machine's
# Compiling rstan takes over 3. Should installs together want more than there is, the kernel stops one of
# them (OOM_FIRST), never a check: an install that failed is no verdict.
INSTALL_MEMORY_GB = 8
OOM_FIRST = ("--oom-score-adj", "1000")
CHECK_SECONDS = 600     # to install and load one binary
INSTALL_SECONDS = 3600  # to install one dependency, compiling it if there is no binary
DETAIL = 2000           # characters of output kept, as the registry keeps them
# What the scripts below exit with. Docker and a shell have codes of their own (1, 125 to 127, 137),
# so an error of theirs is never read as one of these.
DONE, FAILED = 10, 11

# What R, curl and the system say when there was no connection or the server had an error of its own. Not a
# 404: that file is gone for users too.
OFFLINE = re.compile(rb"could(n't| not) (resolve|connect)|failed to connect|timeout was reached|timed out"
                     rb"|connection (reset|refused)|temporary failure in name resolution"
                     rb"|HTTP (status was '|error |status |)(429|5\d\d)\b", re.I)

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

    @contextlib.contextmanager
    def network(self, name):
        """The internet for one container, as its --network: a Docker network of its own, and in it a container
        that runs nothing of a package's and has the privilege to say what cannot be reached from there."""
        # ponytail: Docker's default address pools hold about 30 networks; give them subnets if JOBS nears that.
        def docker(*args):
            p = subprocess.run(["docker", *args], capture_output=True)
            if p.returncode:
                raise RuntimeError(f"docker {args[0]}: exit {p.returncode}{quoted(p.stderr)}")

        name += "-net"
        own = subprocess.run(["hostname", "-I"], capture_output=True, text=True, check=True).stdout.split()
        try:
            docker("network", "create", "--label", self.label, "--ipv6=false", name)
            docker("run", "--detach", "--name", name, "--label", self.label, "--pull", "never", "--network", name,
                   "--dns", self.dns, "--user", "0", "--cap-drop", "ALL", "--cap-add", "NET_ADMIN", "--read-only",
                   self.image, "sleep", "infinity")
            docker("exec", name, "python3", "-I", "-c", ROUTES_PY, self.dns, *BLOCKED, *(a for a in own if ":" not in a))
            yield f"container:{name}"
        finally:
            subprocess.run(["docker", "rm", "-f", name], capture_output=True)
            subprocess.run(["docker", "network", "rm", name], capture_output=True)

    def run(self, command, mounts=(), env=None, seconds=None, keep=4 * DETAIL, network=False,
            stderr=subprocess.STDOUT, memory=MEMORY_GB, options=()):
        """Runs `command` in a new container. Returns (exit code, the last `keep` bytes of its output),
        the code "timeout" when it was still running after `seconds` (CHECK_SECONDS). A negative code or one of Docker's
        own means that Docker failed."""
        name = f"{self.label.replace('=', '-')}-{next(self.count)}"
        with self.network(name) if network else contextlib.nullcontext("none") as joined:
            p = subprocess.Popen([
                "docker", "run", "--rm", "--name", name, "--label", self.label, "--pull", "never",
                "--network", joined, "--read-only", "--tmpfs", "/tmp:rw,exec,nosuid,nodev,size=2g",
                "--user", f"{os.getuid()}:{os.getgid()}", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
                "--memory", f"{memory}g", "--memory-swap", f"{memory}g", "--cpus", "1", "--pids-limit", "512", *options,
                # Else Docker keeps all of the output on the disk.
                "--log-driver", "none", "--workdir", "/tmp",
                *(x for k, v in {"HOME": "/tmp", **(env or {})}.items() for x in ("--env", f"{k}={v}")),
                *(x for m in mounts for x in ("--volume", m)),
                self.image, *command,
            ], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=stderr)
            timed_out = threading.Event()

            def stop():
                # Nothing to kill: the container never started, or has just ended.
                if subprocess.run(["docker", "kill", name], capture_output=True).returncode == 0:
                    timed_out.set()
                else:
                    p.kill()

            timer = threading.Timer(seconds or CHECK_SECONDS, stop)
            timer.start()
            tail = b""
            with p:
                while chunk := p.stdout.read1(1 << 16):
                    tail = (tail + chunk)[-keep:]
            timer.cancel()
            return "timeout" if timed_out.is_set() else p.returncode, tail

    def remove_all(self):
        """Any container or network a failed Docker command left."""
        ids = subprocess.run(["docker", "ps", "-aq", "--filter", f"label={self.label}"],
                             capture_output=True, text=True).stdout.split()
        if ids:
            subprocess.run(["docker", "rm", "-f", *ids], capture_output=True)
        subprocess.run(["docker", "network", "prune", "--force", "--filter", f"label={self.label}"], capture_output=True)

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


def download(url, to, agent=UA["user-agent"], sha256=None):
    h = hashlib.sha256()
    with urllib.request.urlopen(urllib.request.Request(url, headers={"user-agent": agent}), timeout=120) as r, \
            open(to, "wb") as f:
        while chunk := r.read(1 << 20):
            h.update(chunk)
            f.write(chunk)
        size = r.headers.get("content-length")
        if size and int(size) != f.tell():
            raise OSError(f"{url}: {f.tell()} of {size} bytes")
    if sha256 and h.hexdigest() != sha256:
        raise OSError(f"{url}: sha256 mismatch")


# ---------- the check ----------

class Check:
    """Checks `binaries` ({package, version, sha256, url}), calling record({sha256, ok, detail}) for each verdict."""

    def __init__(self, docker, index, binaries, record, jobs, deadline):
        self.docker, self.index, self.binaries, self.record = docker, index, binaries, record
        self.jobs, self.deadline = jobs, deadline
        self.store, self.inputs, self.libraries = (docker.work / d for d in ("store", "in", "libraries"))
        for d in (self.store, self.inputs, self.libraries):
            d.mkdir()
        self.failed = {}  # dependency: why it is not there

    def directory(self, pkg):
        return f"{pkg}_{self.index.available[pkg]['Version']}"

    def mounts(self, key, packages):
        """This container's input file, the store, and a library of links to `packages` in it."""
        library = self.libraries / key
        library.mkdir()
        for p in packages:
            (library / p).symlink_to(f"/store/{self.directory(p)}/{p}")
        return [f"{self.inputs / key}:/in:ro", f"{self.store}:/store:ro", f"{library}:/library:ro"]

    def fetch(self, key, url, **how):
        (self.inputs / key).mkdir()
        download(url, self.inputs / key / "package.tar.gz", **how)

    def read(self, b):
        """Downloads a binary; returns the packages its library needs."""
        if not NAME.fullmatch(b["package"]):
            raise Unmet("not a package name")
        self.fetch(b["sha256"], b["url"], sha256=b["sha256"])
        code, out = self.docker.run(
            ["bash", "-c", f'tar --occurrence=1 -xzOf /in/package.tar.gz "$0/DESCRIPTION" 2>/dev/null | head -c 65536; exit {DONE}',
             b["package"]], [f"{self.inputs / b['sha256']}:/in:ro"], keep=1 << 16)
        if code not in (DONE, "timeout"):
            raise RuntimeError(f"docker: exit {code}{quoted(out)}")
        # A file that cannot be read has no requirements; R CMD INSTALL then says what is wrong with it.
        return self.index.library(requirements(dcf(out.decode("utf-8", "replace")) if code == DONE else {}))

    def install(self, pkg, needs):
        """One dependency into the store. R CMD INSTALL only unpacks a binary, but a source package runs
        its own code and that of the packages it needs."""
        for p in needs:
            if p in self.failed:
                raise Unmet(f"{p}, which did not install")
        row, key = self.index.available[pkg], self.directory(pkg)
        self.fetch(key, f"{row['Repository']}/{row.get('File') or key + '.tar.gz'}", agent=self.index.agent)
        (self.store / key).mkdir()
        # At the path it is used from, since a package may keep it. Its temporary files can outgrow memory.
        # Compiling some fetches a library (tiledb).
        code, out = self.docker.run(
            ["bash", "-c", f'mkdir "$TMPDIR" && R CMD INSTALL -l "$0" /in/package.tar.gz && exit {DONE}; exit {FAILED}', f"/store/{key}"],
            [*self.mounts(key, needs), f"{self.store / key}:/store/{key}:rw"],
            {"R_LIBS": "/library", "TMPDIR": f"/store/{key}/.tmp"}, INSTALL_SECONDS, network=True, memory=INSTALL_MEMORY_GB, options=OOM_FIRST)
        shutil.rmtree(self.inputs / key, ignore_errors=True)
        if code != DONE:
            raise RuntimeError(f"install ended with {code}{quoted(out)}")

    def load(self, b, needs):
        """One binary's result, or an exception when there is no verdict."""
        for p in needs:
            if p in self.failed:
                raise Unmet(f"{p}, which did not install")
        code, out = self.docker.run(
            ["bash", "-c", "mkdir /tmp/library || exit 1; "
             "R CMD INSTALL -l /tmp/library /in/package.tar.gz && "
             f"R --no-save --quiet -e 'suppressPackageStartupMessages(library({b['package']}))' && exit {DONE}; exit {FAILED}"],
            self.mounts(b["sha256"], needs), {"R_LIBS": "/tmp/library:/library"}, network=True)
        shutil.rmtree(self.inputs / b["sha256"], ignore_errors=True)
        if code == "timeout":
            return {"sha256": b["sha256"], "ok": False, "detail": text(out + f"\nstopped after {CHECK_SECONDS} s".encode())}
        if code == FAILED and OFFLINE.search(out):
            raise RuntimeError(f"no verdict: a download failed{quoted(out)}")
        if code not in (DONE, FAILED):
            raise RuntimeError(f"no verdict: exit {code}{quoted(out)}")
        return {"sha256": b["sha256"], "ok": code == DONE, "detail": "" if code == DONE else text(out)}

    def attempt(self, label, f, *args):
        """f(*args), or None with the reason in the log and in `failed`: what goes wrong with one package
        stops only what needs it."""
        try:
            if time.monotonic() > self.deadline:
                raise Unmet("time budget spent")
            return f(*args)
        except Unmet as e:
            why = f"requirements not met: {e}"
        except Exception as e:  # whatever it is, it is no verdict
            why = f"{type(e).__name__}: {e}"
        self.failed[label] = why
        print(f"{label}: SKIP {why}", flush=True)
        return None

    def run(self):
        by_label = {f"{b['package']} {b['version']}": b for b in self.binaries}
        with concurrent.futures.ThreadPoolExecutor(self.jobs) as pool:
            read = list(pool.map(lambda x: self.attempt(x[0], self.read, x[1]), by_label.items()))
            checks = {label: needs for label, needs in zip(by_label, read) if needs is not None}

            # Every dependency's own library, LinkingTo included, down to those that need nothing more.
            installs, todo = {}, [p for needs in checks.values() for p in needs]
            while todo:
                p = todo.pop()
                if p in installs:
                    continue
                try:
                    installs[p] = self.index.library(requirements(self.index.available[p]))
                    if p in installs[p]:
                        raise Unmet("itself")
                except Unmet as e:
                    installs[p], self.failed[p] = set(), f"requirements not met: {e}"
                    print(f"{p}: SKIP {self.failed[p]}", flush=True)
                todo += installs[p]
            print(f"{len(checks)} binaries to load, {len(installs)} dependencies to install", flush=True)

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
                        print(f"{node}: {'ok' if result['ok'] else 'NOT OK'}", flush=True)
                    order.done(node)


def main():
    origin = os.environ.get("REGISTRY_ORIGIN", "https://bioc-registry-next.seandavi.workers.dev").rstrip("/")
    bioc, limit, image = os.environ.get("BIOC_VERSION", "3.25"), os.environ.get("LIMIT", "150"), os.environ["IMAGE"]
    out_file = pathlib.Path(os.environ.get("OUT_FILE", "binary-check-results.json"))
    memory = os.sysconf("SC_PAGE_SIZE") * os.sysconf("SC_PHYS_PAGES") / 2**30
    jobs = int(os.environ.get("JOBS") or max(1, min(os.cpu_count(), int(memory / (MEMORY_GB + 0.5)))))
    start = time.monotonic()
    arch = platform.machine()  # x86_64 | aarch64, as R.version$arch and the public Linux path spell it

    # Nothing was checked in an image that does not exist, so everything is pending in it.
    asked = re.sub(r"[0-9a-f]{64}$", "0" * 64, image) if os.environ.get("RECHECK") == "true" else image
    q = urllib.parse.urlencode({"bioc_version": bioc, "arch": arch, "image": asked, "limit": limit})
    with urllib.request.urlopen(urllib.request.Request(f"{origin}/api/v1/binary-checks/pending?{q}", headers=UA),
                                timeout=120) as r:
        pending = json.load(r)
    if pending["arch"] != arch:
        sys.exit("pending response is for another arch")
    binaries = [{**b, "url": origin + b["path"]} for b in pending["binaries"]]
    print(f"{len(binaries)} pending {arch} binaries for Bioconductor {bioc} (R {pending['r_minor']}); {jobs} containers at once", flush=True)

    results = []

    def record(*result):
        results.extend(result)
        part = out_file.with_suffix(".part")
        part.write_text(json.dumps({"image": image, "arch": arch, "results": results}))
        part.replace(out_file)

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
        try:
            Check(docker, docker.index(repos), binaries, record, jobs,
                  start + float(os.environ.get("TIME_BUDGET_SECONDS", "14400"))).run()
        finally:
            docker.remove_all()
    print(f"checked {len(results)} of {len(binaries)} in {time.monotonic() - start:.0f} s; results in {out_file}")


if __name__ == "__main__":
    main()
