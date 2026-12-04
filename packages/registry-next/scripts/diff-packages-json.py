"""Diff registry-next's packages.json against the one bioconductor.org publishes.

    python3 scripts/diff-packages-json.py https://<worker> 3.24 bioc
    python3 scripts/diff-packages-json.py https://<worker> 3.23 data/experiment --examples 5

Fetches {registry}/api/v1/metadata/{version}/packages.json?repo={repo} and
https://bioconductor.org/packages/json/{version}/{repo}/packages.json, then reports packages on
one side only and, per field over the packages on both, how many records lack it on our side,
have it only on ours, differ only in list order, or differ in value, with a few examples each.
Fields src/metadata.ts leaves out on purpose are listed apart, so the rest is what needs
explaining. Standard library only; reads public URLs, no credentials.
"""
import argparse
import json
import sys
import urllib.request
from collections import defaultdict

LIVE = "https://bioconductor.org/packages/json/{version}/{repo}/packages.json"
# What src/metadata.ts omits deliberately; see its header comment.
OMITTED = {
    "Rank", "dependencyCount", "Archs", "MD5sum", "NeedsCompilation", "git_url", "git_last_commit",
    "git_last_commit_date", "Date/Publication", "VignetteBuilder", "OS_type", "License_is_FOSS",
    "License_restricts_use", "organism", "Built",
}


def fetch(url):
    req = urllib.request.Request(url, headers={"user-agent": "bioc-registry-next diff-packages-json"})
    with urllib.request.urlopen(req, timeout=120) as r:
        return json.load(r)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("registry", help="registry-next base URL")
    ap.add_argument("version", help="Bioconductor version, e.g. 3.24")
    ap.add_argument("repo", help="bioc, data/annotation, data/experiment or workflows")
    ap.add_argument("--examples", type=int, default=3, help="examples per field and kind (default 3)")
    a = ap.parse_args()

    ours = fetch(f"{a.registry.rstrip('/')}/api/v1/metadata/{a.version}/packages.json?repo={a.repo}")
    live = fetch(LIVE.format(version=a.version, repo=a.repo))
    print(f"packages: ours {len(ours)}, live {len(live)}")
    for label, names in (("only live", sorted(live.keys() - ours.keys())), ("only ours", sorted(ours.keys() - live.keys()))):
        if names:
            print(f"  {label} ({len(names)}): {', '.join(names[:20])}{' …' if len(names) > 20 else ''}")

    # field -> kind -> [package, ...]
    diffs = defaultdict(lambda: defaultdict(list))
    both = sorted(ours.keys() & live.keys())
    for pkg in both:
        o, l = ours[pkg], live[pkg]
        for f in o.keys() | l.keys():
            if f not in o:
                diffs[f]["missing"].append(pkg)
            elif f not in l:
                diffs[f]["extra"].append(pkg)
            elif o[f] != l[f]:
                order = isinstance(o[f], list) and isinstance(l[f], list) and sorted(o[f]) == sorted(l[f])
                diffs[f]["order" if order else "value"].append(pkg)

    print(f"\nper field, over {len(both)} packages on both sides (missing = live has it, ours does not):")
    for group, fields in (("to explain", [f for f in diffs if f not in OMITTED]),
                          ("omitted on purpose", [f for f in diffs if f in OMITTED])):
        if not fields:
            continue
        print(f"\n[{group}]")
        for f in sorted(fields):
            kinds = diffs[f]
            print(f"{f}: " + ", ".join(f"{k} {len(v)}" for k, v in sorted(kinds.items())))
            if group == "omitted on purpose":
                continue
            for k in ("value", "order"):
                for pkg in kinds.get(k, [])[: a.examples]:
                    print(f"    {pkg}: ours {json.dumps(ours[pkg][f])[:200]}")
                    print(f"    {' ' * len(pkg)}  live {json.dumps(live[pkg][f])[:200]}")
            for k in ("missing", "extra"):
                if kinds.get(k):
                    print(f"    {k}: {', '.join(kinds[k][: a.examples])}")
    identical = len(both) - len({p for f in diffs if f not in OMITTED for v in diffs[f].values() for p in v})
    print(f"\n{identical} of {len(both)} shared packages identical outside the omitted fields")


if __name__ == "__main__":
    sys.exit(main())
