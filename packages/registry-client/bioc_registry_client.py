"""bioc-registry: ask the Bioconductor package registry what it published, what it blocked and why.

Read-only, and only the registry's documented public routes (its /openapi.json).
"""

import argparse
import http.client
import json
import os
import sys
import urllib.error
import urllib.request
from collections.abc import Iterable, Iterator
from datetime import UTC, datetime
from typing import Any
from urllib.parse import quote

DEFAULT_URL = "https://registry.bioconductor.org"
# The one place that names the versioned root, which may move to /v1 (#344).
API = "/api/v1"
# Cloudflare refuses urllib's default User-Agent (403, error code 1010).
USER_AGENT = "bioc-registry-client"
FAILED = {"ERROR", "FAIL", "FAILURE"}

Doc = dict[str, Any]


class RegistryError(Exception):
    pass


def chunks(base: str, path: str) -> Iterator[bytes]:
    url = base.rstrip("/") + path
    try:
        request = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
        with urllib.request.urlopen(request, timeout=60) as response:
            while chunk := response.read(1 << 16):
                yield chunk
            # read(n), unlike read(), does not raise when the connection closes early.
            if response.length:
                raise RegistryError(f"{url}: the connection closed with {response.length} bytes still to come")
    except urllib.error.HTTPError as e:
        try:
            body = e.read().decode(errors="replace")
        except (OSError, http.client.HTTPException) as unread:
            body = str(unread)
        try:
            detail = json.loads(body)["error"]
        except (ValueError, KeyError, TypeError):
            detail = body.strip()[:200]
        raise RegistryError(f"{url}: HTTP {e.code}: {detail}") from e
    # No connection, a timeout, a broken response, or not a URL.
    except (OSError, http.client.HTTPException, ValueError) as e:
        raise RegistryError(f"{url}: {e}") from e


def fetch(base: str, path: str) -> bytes:
    return b"".join(chunks(base, path))


def get(base: str, path: str) -> Doc:
    body = fetch(base, path)
    try:
        return json.loads(body)
    except ValueError as e:
        raise RegistryError(f"{base.rstrip('/')}{path}: not JSON") from e


def package(args: argparse.Namespace) -> Doc:
    return get(args.url, f"{API}/packages/{quote(args.version, safe='')}/{quote(args.name, safe='')}")


def when(ts: str | None) -> str:
    return f"{ts[:16].replace('T', ' ')} UTC" if ts else "never"


def table(rows: Iterable[Iterable[object]]) -> list[str]:
    """Rows as indented, aligned columns; None is a dash."""
    cells = [["-" if c is None or c == "" else str(c) for c in row] for row in rows]
    widths = [max(map(len, column)) for column in zip(*cells, strict=True)]
    return ["  " + "  ".join(c.ljust(w) for c, w in zip(row, widths, strict=True)).rstrip() for row in cells]


def counts(by_name: dict[str, int]) -> str:
    return ", ".join(f"{name} {n}" for name, n in by_name.items()) or "none"


def status(args: argparse.Namespace) -> tuple[Doc, list[str]]:
    d = get(args.url, "/status")
    age = datetime.now(UTC) - datetime.fromisoformat(d["generated_at"])
    failing = [s for s in d["cron"] if not s["ok"]]
    out = [
        f"as of {when(d['generated_at'])} ({age.total_seconds() / 60:.0f} minutes ago)",
        f"cron: {len(d['cron']) - len(failing)} of {len(d['cron'])} steps ok",
        *table((s["step"], s["code"], when(s["at"])) for s in failing),
        "coverage",
    ]
    for c in d["coverage"]:
        total = sum(c["publications"].values())
        out += [
            f"  {c['bioc_version']} ({c['role']}): {total} published ({counts(c['publications'])})",
            f"    {c['blocked']} blocked (by failing rule: {counts(c['blocked_by_rule'])})",
        ]
    out += ["newest observation of each r-universe universe"]
    out += table(
        (o["universe"], when(o["obs_ts"]), f"processed {when(o['processed_at'])}") for o in d["observations"]
    )
    pending = {q["kind"]: q["count"] for q in d["capture"]["queue"] if q["status"] == "pending"}
    unmeasured = sum(p["pending"] is None for p in d["pointers"])  # not rewritten since pointers existed
    undecided = sum(b["count"] for b in d["pushed_builds"]["builds"] if b["outcome"] is None)
    out += [
        "queues",
        f"  captures pending: {counts(pending)}; lost in the last 7 days: {d['capture']['gone_last_7d']}",
        f"  package-file pointers pending: {sum(p['pending'] or 0 for p in d['pointers'])}"
        + (f"; repositories not yet measured: {unmeasured}" if unmeasured else ""),
        f"  failed builds with no known Bioconductor version: {sum(u['count'] for u in d['unresolved_failures'])}",
        f"  pushed builds not decided: {undecided}",
        *(
            f"  {w['bioc_version']} builds waiting for a dependency: {w['builds']} ({w['builds_copied']} copied)"
            for w in d.get("waiting_copies", [])  # newer than the rest of /status
        ),
        "current publications copied from bioconductor.org (origin: bioconductor)",
        *table((o["bioc_version"], o["repo"], o["publications"]) for o in d["origin_bioconductor"]),
    ]
    return d, out


def published_line(d: Doc) -> str:
    c = d["current"]
    if not c:
        return "published: nothing"
    return f"published: {c['version']} in {c['repo']}, from {c['origin']}, {when(c['published_at'])}"


def pkg(args: argparse.Namespace) -> tuple[Doc, list[str]]:
    d = package(args)
    c, checks = d["current"], d["checks"] or {}
    out = [f"{d['package']} in Bioconductor {d['bioc_version']}", published_line(d)]
    if c and c["git_url"]:
        out.append(f"  built from {c['git_url']} {c['git_branch'] or ''} {c['git_commit'] or ''}".rstrip())
    # `failure` is a build after the one `jobs` lists.
    newest = checks.get("failure") or next(iter(checks.get("jobs") or []), None)
    if newest:
        failed = f", source build failed (job {newest['job']})" if checks.get("failure") else ""
        out.append(f"upstream: {newest['version']} at {newest['commit']}{failed}")
    if c:
        source = c["source"]
        rows = (
            [("source", None, None, None, None, source["size_bytes"], source["filename"])] if source else []
        )
        rows += [
            (b["os"], b["distro"], b["arch"], f"R {b['r_minor']}", b["check"], b["size_bytes"], b["filename"])
            for b in c["binaries"]
        ]
        if rows:
            out += ["files", *table([("os", "distro", "arch", "R", "check", "bytes", "file"), *rows])]
    return d, out


def why(args: argparse.Namespace) -> tuple[Doc, list[str]]:
    d = package(args)
    checks = d["checks"] or {}
    decision: Doc | None = next(iter(d["decisions"]), None)  # newest first
    failure: Doc | None = checks.get("failure")
    # Every failed job: this route does not say which ones the gate counts (checks.json's `gating` does).
    jobs = [j for j in checks.get("jobs") or [] if j["check"] in FAILED]
    result = {
        "bioc_version": d["bioc_version"],
        "package": d["package"],
        "published": checks.get("published"),
        "decision": decision,
        "failing_rules": [r for r in decision["reasons"] if not r["ok"]] if decision else [],
        "failed_jobs": jobs,
        "failure": failure,
    }
    out = [f"{d['package']} in Bioconductor {d['bioc_version']}", published_line(d)]
    if decision:
        verdict = "propagates" if decision["propagate"] else "blocked"
        out.append(f"gate: {decision['version']} {verdict}, decided {when(decision['decided_at'])}")
        out += table(("ok" if r["ok"] else "FAILED", r["rule"], r.get("detail")) for r in decision["reasons"])
    else:
        out.append("gate: no decision")
    if jobs and not (decision and decision["propagate"]):
        out.append("failed jobs (the gate does not count them all)")
        out += table((j["job"], j["config"], j["check"], f"R {j['r']}", j["version"]) for j in jobs)
    if failure:
        out.append(
            f"latest build failed: {failure['version']} at {failure['commit']}, "
            f"{failure['config']} {failure['check']} (job {failure['job']})"
        )
    return result, out


def job(args: argparse.Namespace) -> tuple[Doc, list[str]]:
    j = get(args.url, f"{API}/jobs/{args.id}")
    base, captured, last = args.url.rstrip("/"), j["captured"], j["last_pass"]
    out = [
        f"{j['package']} {j['version']}, {j['config']}: {j['check']}",
        *table(
            [
                ("branch", j["branch"]),
                ("commit", j["commit"]),
                ("R", j["r"]),
                ("seconds", j["time_s"]),
                ("builder", j["builder"]),
                ("log", f"{base}/logs/{args.id} (capture: {captured['log'] or 'none'})"),
                ("check output", f"{base}/checks/{args.id} (capture: {captured['check'] or 'none'})"),
                ("last pass", f"{last['version']} at {last['commit']} (job {last['job']})" if last else None),
            ]
        ),
        "every config of this version",
        *table((s["job"], s["config"], s["check"], s["r"]) for s in j["siblings"]),
    ]
    if args.log and args.json:
        j["log"] = fetch(args.url, f"/logs/{args.id}").decode(errors="replace")
    elif args.log:  # written as it arrives: a log can be larger than memory
        for chunk in chunks(args.url, f"/logs/{args.id}"):
            sys.stdout.buffer.write(chunk)
        out = []
    if args.check:
        j["check_output"] = get(args.url, f"/checks/{args.id}")
        out = [line for name, text in j["check_output"].items() for line in (f"==> {name} <==", text)]
    return j, out


def changes(args: argparse.Namespace) -> tuple[Doc, list[str]]:
    d = get(args.url, f"{API}/changes/{quote(args.version, safe='')}?since={args.since}")
    rows = [(p["revision"], p["repo"], p["package"], p["version"]) for p in d["packages"]]
    return d, [*table(rows), f"{len(rows)} changed since {d['since']}; now at revision {d['revision']}"]


def natural(text: str) -> int:
    # The registry's routes take at most 15 digits.
    if not (text.isascii() and text.isdigit()) or int(text) >= 10**15:
        raise argparse.ArgumentTypeError(f"not a whole number of at most 15 digits: {text}")
    return int(text)


def parser() -> argparse.ArgumentParser:
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument("--json", action="store_true", help="print JSON instead of text")
    common.add_argument(
        "--url",
        default=os.environ.get("BIOC_REGISTRY_URL") or DEFAULT_URL,
        help="the registry (default: $BIOC_REGISTRY_URL, else %(default)s)",
    )
    versioned = argparse.ArgumentParser(add_help=False)
    versioned.add_argument(
        "-v", "--version", required=True, metavar="VER", help="3.24, release, devel or RELEASE_3_24"
    )

    top = argparse.ArgumentParser(prog="bioc-registry", description=(__doc__ or "").partition("\n")[0])
    sub = top.add_subparsers(required=True, metavar="COMMAND")

    def command(run: Any, text: str, *parents: argparse.ArgumentParser) -> argparse.ArgumentParser:
        p = sub.add_parser(run.__name__, help=text, description=text, parents=[*parents, common])
        p.set_defaults(run=run)
        return p

    command(status, "is the registry healthy, and what does it hold")
    command(pkg, "what is published of a package, its upstream and its files", versioned).add_argument("name")
    command(why, "the gate's latest decision on a package, and the rule that failed", versioned).add_argument(
        "name"
    )
    p = command(job, "one build job: its verdict, commit, log and check output")
    p.add_argument("id", type=natural, help="a GitHub Actions job id, as `why` prints")
    output = p.add_mutually_exclusive_group()
    output.add_argument("--log", action="store_true", help="print the job's log")
    output.add_argument("--check", action="store_true", help="print the job's check output, every file")
    p = command(changes, "what was published after a revision", versioned)
    p.add_argument(
        "--since", type=natural, default=0, metavar="N", help="the revision (default: 0, everything)"
    )
    return top


def main(argv: list[str] | None = None) -> int:
    args = parser().parse_args(argv)
    try:
        doc, lines = args.run(args)
        for line in [json.dumps(doc, indent=2, ensure_ascii=False)] if args.json else lines:
            print(line)
        sys.stdout.flush()
    except RegistryError as e:
        print(f"bioc-registry: {e}", file=sys.stderr)
        return 1
    except BrokenPipeError:  # `bioc-registry job ID --log | head`
        os.dup2(os.open(os.devnull, os.O_WRONLY), sys.stdout.fileno())
    return 0


if __name__ == "__main__":
    sys.exit(main())
