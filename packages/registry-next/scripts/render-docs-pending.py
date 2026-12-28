"""Renders the documents of the source packages that registry-next lists as pending (#353).

    IMAGE=bioc-render-docs python3 scripts/render-docs-pending.py new-directory

Downloads each and has render-docs.py write its documents and render.json to new-directory/<sha256 of the source>/. It has
no credential and sends nothing: scripts/render-docs-report.py does, in another job. For a package that could not be
downloaded, or whose containers did not start, render.json says `missed`; one that the run did not get to has none, and stays
pending. This program opens no package file; the containers do.

Environment:
  IMAGE                 built from render-docs.Dockerfile
  REGISTRY_ORIGIN       registry-next origin (default the workers.dev Worker)
  BIOC_VERSION          only this version's (default: devel's, then the release's)
  LIMIT                 source packages to ask for, at most 500 (default 300)
  TIME_BUDGET_SECONDS   start nothing new after this (default 45 min)
  JOBS                  packages at once (default one per CPU, as far as memory allows)
  RENDER_AGAIN          "true": take those rendered already too, to try this out

Needs curl. Standard library only.
"""
import collections
import concurrent.futures
import contextlib
import importlib.util
import json
import os
import pathlib
import re
import shutil
import sys
import tempfile
import threading
import time
import urllib.parse

from registry_request import request

spec = importlib.util.spec_from_file_location("render_docs", pathlib.Path(__file__).with_name("render-docs.py"))
render = importlib.util.module_from_spec(spec)
spec.loader.exec_module(render)
check = render.check

MAX_OUTPUT = 2 << 30  # bytes of all that a run renders, after which nothing new starts; 300 packages are about 0.1 GB
UA = {"user-agent": "bioc-registry-next render-docs"}


class Run:
    """What the packages rendered at once share: Docker, the downloads and the disk."""

    def __init__(self, out, work, docker, deadline):
        self.out, self.work, self.docker, self.deadline = out, work, docker, deadline
        self.downloads, self.lock = check.Downloads(), threading.Lock()
        self.coming, self.written = 0, 0  # bytes: of the downloads that are there or under way, and of what was rendered

    @contextlib.contextmanager
    def room(self, size):
        """Keeps room on the disk for a download of `size` bytes, and MIN_FREE_GB for all else."""
        with self.lock:
            if shutil.disk_usage(self.work).free - self.coming - size < check.MIN_FREE_GB * 2**30:
                raise OSError("not enough room on the disk")
            self.coming += size
        try:
            yield
        finally:
            with self.lock:
                self.coming -= size

    def may_start(self):
        """Raises NotStarted when the run takes no new work."""
        if self.docker.stuck:
            raise check.NotStarted(f"container {self.docker.stuck} could not be removed")
        if time.monotonic() > self.deadline:
            raise check.NotStarted("time budget spent")
        if self.written > MAX_OUTPUT:  # those running can add one package's MAX_BYTES each
            raise check.NotStarted(f"{self.written} bytes rendered already")

    def one(self, source, url):
        """Renders one source package; returns how that went, in a word or two."""
        target, tarball = self.out / source["sha256"], self.work / source["sha256"]

        def says(**entry):
            shutil.rmtree(target, ignore_errors=True)
            target.mkdir()
            (target / "render.json").write_text(json.dumps(dict.fromkeys(render.DOCS, {"ok": False, **entry})))

        try:
            self.may_start()
            if source["size_bytes"] > check.FILE_GB * 2**30:
                says(log=f"not rendered: the source package is over {check.FILE_GB} GB")
                return "too large"
            with self.room(source["size_bytes"]):
                try:
                    self.downloads.get(url, tarball, sha256=source["sha256"])
                    render.main(tarball, target, self.docker)
                finally:
                    tarball.unlink(missing_ok=True)
            return "rendered"
        except check.NotStarted as e:
            return f"not started: {e}"
        except (SystemExit, Exception) as e:  # stops this package only
            if isinstance(e, SystemExit) and (target / "render.json").exists():
                return "a document failed"
            says(missed=True, log=f"{type(e).__name__}: {e}")
            return f"missed: {type(e).__name__}: {e}"
        finally:
            if target.exists():
                with self.lock:
                    self.written += sum(f.stat().st_size for f in target.iterdir())


def main(out):
    out = pathlib.Path(out)
    out.mkdir()
    start = time.monotonic()
    deadline = start + float(os.environ.get("TIME_BUDGET_SECONDS") or 2700)
    origin = os.environ.get("REGISTRY_ORIGIN", "https://bioc-registry-next.seandavi.workers.dev").rstrip("/")
    q = {"limit": os.environ.get("LIMIT") or "300"}
    if os.environ.get("RENDER_AGAIN") == "true":
        q["renderer"] = 999999  # nothing was rendered by a version this high, so everything is pending for it
    if os.environ.get("BIOC_VERSION"):
        q["bioc_version"] = os.environ["BIOC_VERSION"]
    sources = request(f"{origin}/api/v1/rendered/pending?{urllib.parse.urlencode(q)}", UA)["sources"]
    if not all(re.fullmatch("[0-9a-f]{64}", s["sha256"]) for s in sources):
        sys.exit("the list of pending packages is not one")
    memory = os.sysconf("SC_PAGE_SIZE") * os.sysconf("SC_PHYS_PAGES") / 2**30 - check.HOST_MEMORY_GB
    jobs = int(os.environ.get("JOBS") or max(1, min(os.cpu_count(), int(memory / check.MEMORY_GB))))
    print(f"{len(sources)} source packages to render, {jobs} at once", flush=True)
    went = collections.Counter()
    # On the same disk as the results, so that there is one to watch.
    with tempfile.TemporaryDirectory(prefix="render-docs-", dir=out.resolve().parent) as work:
        docker = render.Docker(os.environ.get("IMAGE") or "bioc-render-docs", work)
        run = Run(out, pathlib.Path(work), docker, deadline)
        try:
            with concurrent.futures.ThreadPoolExecutor(jobs) as pool:
                futures = {pool.submit(run.one, s, origin + s["path"]): s for s in sources}
                for f in concurrent.futures.as_completed(futures):
                    s, how = futures[f], f.result()
                    went[how.split(":")[0]] += 1
                    if how != "rendered":
                        print(f"{s['package']} {s['version']}: {how}", flush=True)
        finally:
            docker.remove_all()
    print(f"{dict(went)} in {time.monotonic() - start:.0f} s; {run.written / 2**20:.0f} MB rendered; {run.downloads}")


if __name__ == "__main__":
    main(*sys.argv[1:])
