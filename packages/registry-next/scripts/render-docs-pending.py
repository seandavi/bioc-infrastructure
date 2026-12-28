"""Renders the documents of the source packages that registry-next lists as pending (#353).

    IMAGE=bioc-render-docs python3 scripts/render-docs-pending.py new-directory

Downloads each and has render-docs.py write its documents and render.json to new-directory/<sha256 of the source>/. It has
no credential and sends nothing: scripts/render-docs-report.py does, in another job. A package that could not be downloaded, or
whose containers did not start, has no render.json and stays pending. This program opens no package file; the containers do.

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
import importlib.util
import json
import os
import pathlib
import re
import sys
import tempfile
import time
import urllib.parse

from registry_request import request

spec = importlib.util.spec_from_file_location("render_docs", pathlib.Path(__file__).with_name("render-docs.py"))
render = importlib.util.module_from_spec(spec)
spec.loader.exec_module(render)
check = render.check

UA = {"user-agent": "bioc-registry-next render-docs"}


def one(source, url, out, work, downloads, deadline):
    """Renders one source package; returns how that went, in a word or two."""
    if time.monotonic() > deadline:
        return "not started: time budget spent"
    target, tarball = out / source["sha256"], work / source["sha256"]
    if source["size_bytes"] > check.FILE_GB * 2**30:
        target.mkdir()
        failed = {"ok": False, "log": f"not rendered: the source package is over {check.FILE_GB} GB"}
        (target / "render.json").write_text(json.dumps(dict.fromkeys(render.DOCS, failed)))
        return "too large"
    try:
        downloads.get(url, tarball, sha256=source["sha256"])
        render.main(tarball, target)
        return "rendered"
    except check.NotStarted as e:
        return f"not started: {e}"
    except SystemExit:  # which render.json explains, when there is one
        return "a document failed" if (target / "render.json").exists() else "no result: a container did not start"
    except Exception as e:  # stops this package only
        return f"no result: {type(e).__name__}: {e}"
    finally:
        tarball.unlink(missing_ok=True)


def main(out):
    out = pathlib.Path(out)
    out.mkdir()
    start = time.monotonic()
    deadline = start + float(os.environ.get("TIME_BUDGET_SECONDS") or 2700)
    origin = os.environ.get("REGISTRY_ORIGIN", "https://bioc-registry-next.seandavi.workers.dev").rstrip("/")
    # Nothing was rendered by a version this high, so everything is pending for it.
    renderer = 999999 if os.environ.get("RENDER_AGAIN") == "true" else render.RENDERER
    q = {"renderer": renderer, "limit": os.environ.get("LIMIT") or "300"}
    if os.environ.get("BIOC_VERSION"):
        q["bioc_version"] = os.environ["BIOC_VERSION"]
    sources = request(f"{origin}/api/v1/rendered/pending?{urllib.parse.urlencode(q)}", UA)["sources"]
    if not all(re.fullmatch("[0-9a-f]{64}", s["sha256"]) for s in sources):
        sys.exit("the list of pending packages is not one")
    memory = os.sysconf("SC_PAGE_SIZE") * os.sysconf("SC_PHYS_PAGES") / 2**30 - check.HOST_MEMORY_GB
    jobs = int(os.environ.get("JOBS") or max(1, min(os.cpu_count(), int(memory / check.MEMORY_GB))))
    print(f"{len(sources)} source packages to render, {jobs} at once", flush=True)
    downloads, went = check.Downloads(), collections.Counter()
    with tempfile.TemporaryDirectory(prefix="render-docs-") as work, concurrent.futures.ThreadPoolExecutor(jobs) as pool:
        futures = {pool.submit(one, s, origin + s["path"], out, pathlib.Path(work), downloads, deadline): s for s in sources}
        for f in concurrent.futures.as_completed(futures):
            s, how = futures[f], f.result()
            went[how.split(":")[0]] += 1
            if how != "rendered":
                print(f"{s['package']} {s['version']}: {how}", flush=True)
    print(f"{dict(went)} in {time.monotonic() - start:.0f} s; {downloads}")


if __name__ == "__main__":
    main(*sys.argv[1:])
