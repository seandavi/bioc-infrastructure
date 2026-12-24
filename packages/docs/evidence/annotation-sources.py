#!/usr/bin/env python3
"""Numbers behind annotation-packages.qmd: published annotation packages vs Bioconductor's manifest.

    python3 annotation-sources.py            # stdlib only; needs git and the network
"""
import re
import subprocess
import tempfile
import urllib.request

MANIFEST = "https://git.bioconductor.org/admin/manifest"
VERSIONS = {"3.21": "RELEASE_3_21", "3.22": "RELEASE_3_22", "3.23": "RELEASE_3_23",
            "3.24": "RELEASE_3_24", "3.25": "devel"}
FAMILIES = [  # first match wins
    ("org.*.db", r"org\..*\.db$"), ("*.db0", r".*\.db0$"), ("GO.db, PFAM.db", r"(GO|PFAM)\.db$"),
    ("TxDb.*", r"TxDb\."), ("EnsDb.*", r"EnsDb\."), ("BSgenome.*", r"BSgenome\."),
    ("SNPlocs.*, XtraSNPlocs.*", r"(Xtra)?SNPlocs\."), ("pd.*", r"pd\."), ("*cdf", r".*cdf$"),
    ("*probe", r".*probe$"), ("other *.db", r".*\.db$"), ("everything else", r""),
]


def records(url):
    """{package: {field: first line of value}} from a PACKAGES or VIEWS file."""
    request = urllib.request.Request(url, headers={"User-Agent": "bioc-infrastructure-docs"})
    text = urllib.request.urlopen(request, timeout=120).read().decode(errors="replace")
    parsed = (dict(re.findall(r"^([\w/@.-]+):[ \t]*(.*)$", s, re.M)) for s in re.split(r"\n\s*\n", text))
    return {r["Package"]: r for r in parsed if "Package" in r}


published, listed = {}, {}
with tempfile.TemporaryDirectory() as tmp:
    subprocess.run(["git", "clone", "-q", "--bare", MANIFEST, tmp], check=True)
    for v, branch in VERSIONS.items():
        txt = subprocess.run(["git", "-C", tmp, "show", f"{branch}:data-annotation.txt"],
                             check=True, capture_output=True, text=True).stdout
        listed[v] = set(re.findall(r"^Package:\s*(\S+)", txt, re.M))
        base = f"https://bioconductor.org/packages/{v}/data/annotation"
        published[v] = records(f"{base}/src/contrib/PACKAGES")
        views = records(f"{base}/VIEWS")
        unlisted = published[v].keys() - listed[v]
        print(f"{v}: listed {len(listed[v])}, published {len(published[v])}, unlisted {len(unlisted)} "
              f"(with git_url: {sum('git_url' in views.get(p, {}) for p in unlisted)}), "
              f"listed but unpublished {sorted(listed[v] - published[v].keys())}")

unlisted = published["3.24"].keys() - listed["3.24"]
span = ["3.21", "3.22", "3.23", "3.24"]
changed = {p for p in unlisted if len({published[v].get(p, {}).get("Version") for v in span}) > 1}
print(f"\n3.24 unlisted: {len(unlisted)}, of which {len(changed)} changed version or arrived since 3.21")
for family, _ in FAMILIES:
    members = {p for p in unlisted if next(f for f, r in FAMILIES if re.match(r, p)) == family}
    print(f"  {family}: {len(members)}, changed {len(members & changed)}")
