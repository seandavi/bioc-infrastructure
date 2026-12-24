"""Report binary-check results to registry-next (ADR 0018, issue #271).

    MAINT_KEY=... IMAGE=bioconductor/bioconductor_docker@sha256:<digest> IMAGE_TAG=devel \\
      ARCH=x86_64 BIOC_VERSION=3.25 LIMIT=150 python3 scripts/binary-check-report.py results.json

results.json is what scripts/binary-check.py wrote in the check job. That job installed and
loaded third-party packages, so its file is untrusted: this runs in a separate job, with the
maintenance key, and runs no package code. It takes from the file only results that are well
formed and name a binary that GET /api/v1/binary-checks/pending, asked here with the same
arch, image and limit, still lists; everything else is dropped. Then it posts the rest to
POST /admin/binary-checks in batches of 25. A batch that fails for good does not stop the next ones; the job
then fails. Standard library only.
"""
import http.client
import json
import os
import re
import sys
import urllib.parse

from registry_request import request

SHA256 = re.compile(r"[0-9a-f]{64}")
IMAGE = re.compile(r"bioconductor/bioconductor_docker@sha256:[0-9a-f]{64}")
ARCHES = {"x86_64", "aarch64"}
MAX_FILE = 10_000_000  # 500 results of 2,000 characters is about 1 MB
BATCH = 25
UA = {"user-agent": "bioc-registry-next binary-check-report"}


def select(artifact, image, arch, pending):
    """The artifact's results to report: well formed, for this image and arch, sha256 in pending
    (a set), each sha256 once, detail cut to its last 2,000 characters. Raises ValueError for an
    artifact that is not {image, arch, results: [...]} for this image and arch."""
    if not (isinstance(artifact, dict) and isinstance(artifact.get("results"), list)):
        raise ValueError("artifact is not an object with a results list")
    if artifact.get("image") != image or artifact.get("arch") != arch:
        raise ValueError("artifact is for another image or arch")
    out, seen = [], set()
    for r in artifact["results"]:
        if not isinstance(r, dict):
            continue
        sha, ok, detail = r.get("sha256"), r.get("ok"), r.get("detail", "")
        if not (isinstance(sha, str) and SHA256.fullmatch(sha) and sha in pending and sha not in seen):
            continue
        if not isinstance(ok, bool) or not isinstance(detail, str):
            continue
        seen.add(sha)
        # Lone surrogates and NUL would not survive the trip into Postgres text.
        detail = detail[-2000:].encode("utf-8", "replace").decode("utf-8").replace("\x00", "")
        out.append({"sha256": sha, "ok": ok, "detail": detail})
    return out


def main():
    path = sys.argv[1]
    origin = os.environ["REGISTRY_ORIGIN"].rstrip("/")
    image, arch = os.environ["IMAGE"], os.environ["ARCH"]
    bioc, limit, key = os.environ["BIOC_VERSION"], os.environ["LIMIT"], os.environ["MAINT_KEY"]
    if not IMAGE.fullmatch(image) or arch not in ARCHES:
        sys.exit(f"bad IMAGE or ARCH: {image!r} {arch!r}")
    if not os.path.exists(path):
        print(f"::notice::no results file for {arch}; nothing to report")
        return
    with open(path, "rb") as f:
        raw = f.read(MAX_FILE + 1)
    if len(raw) > MAX_FILE:
        sys.exit("results file is too large")
    try:
        artifact = json.loads(raw)
    except (ValueError, RecursionError):
        sys.exit("results file is not JSON")

    q = urllib.parse.urlencode({"bioc_version": bioc, "arch": arch, "image": image, "limit": limit})
    listed = request(f"{origin}/api/v1/binary-checks/pending?{q}", UA)
    if listed.get("arch") != arch or listed.get("image") != image:
        sys.exit("pending response is for another arch or image")
    pending = {b["sha256"] for b in listed["binaries"]}

    try:
        results = select(artifact, image, arch, pending)
    except ValueError as e:
        sys.exit(str(e))
    # Counts only: the file's strings are untrusted and could carry workflow commands.
    n = len(artifact["results"])
    print(f"{n} results in the file, {len(results)} to report, {n - len(results)} dropped")

    failed = 0
    for i in range(0, len(results), BATCH):
        body = {"image": image, "image_tag": os.environ.get("IMAGE_TAG") or None, "arch": arch,
                "results": results[i:i + BATCH]}
        try:
            # Replayed whole on an error: it records the same rows and rewrites the repositories' files again, so
            # it also heals a try that did the first and not the second.
            reply = request(f"{origin}/admin/binary-checks", {**UA, "content-type": "application/json", "x-maint-key": key},
                            json.dumps(body).encode(), timeout=300)
        except (OSError, http.client.HTTPException, ValueError) as e:
            failed += 1
            print(f"::error::batch {i // BATCH + 1} not confirmed: {type(e).__name__} {getattr(e, 'code', '')}", flush=True)
            continue
        due = f"; left to another call's rewrite: {', '.join(reply['due'])}" if reply.get("due") else ""
        print(f"recorded {reply.get('recorded')}; materialized {', '.join(reply.get('materialized', []))}{due}", flush=True)
    if failed:
        sys.exit(f"{failed} batches not confirmed. What was not recorded is still pending. If a batch was recorded and "
                 f"the files were not rewritten, POST /admin/materialize does that, as does the repository's next change.")


if __name__ == "__main__":
    main()
