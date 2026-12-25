#!/usr/bin/env python3
"""Check links between this repository's Markdown files, their anchors, and packages/docs/redirects.tsv. No network."""
import re
import subprocess
import sys
from pathlib import Path
from urllib.parse import unquote

ROOT = Path(__file__).resolve().parent.parent
BLOB = re.compile(r"https://(?:github\.com/seandavi/bioc-infrastructure/(?:blob|tree)|raw\.githubusercontent\.com/seandavi/bioc-infrastructure)/main/")
FENCE = re.compile(r"^(?:> ?)*\s*(`{3,}|~{3,}).*?^(?:> ?)*\s*\1\s*$", re.S | re.M)


def slug(heading: str) -> str:
    """GitHub's anchor for a heading."""
    text = re.sub(r"!?\[([^\]]*)\]\([^)]*\)", r"\1", heading).replace("`", "").replace("*", "")
    return re.sub(r"[^\w\- ]", "", text.strip().lower()).replace(" ", "-")


def anchors(path: Path) -> set[str]:
    text, found = FENCE.sub("", path.read_text()), set()
    for heading in re.findall(r"^(?:> )*#{1,6} (.+?)\s*$", text, re.M):
        base = slug(heading)
        n = 0
        while (name := f"{base}-{n}" if n else base) in found:
            n += 1
        found.add(name)
    return found | set(re.findall(r'<a id="([^"]+)"', text))


def main() -> int:
    bad = []
    files = subprocess.run(["git", "ls-files", "-co", "--exclude-standard", "*.md", "*.qmd", "packages/docs/llms.txt"], cwd=ROOT, capture_output=True, text=True, check=True).stdout.split()
    for name in files:
        path = ROOT / name
        if not path.exists():
            continue
        text = re.sub(r"`[^`\n]*`", "``", FENCE.sub("", path.read_text()))
        for link in re.findall(r"\]\(([^)\s]+)", text) + re.findall(r"^\[[^\]]+\]:\s*(\S+)", text, re.M):
            ours = BLOB.match(link)
            # A site page's own relative links are Quarto's to check.
            if not ours and (re.match(r"[a-z]+:", link) or name.endswith(".qmd")):
                continue
            file, _, anchor = unquote(BLOB.sub("", link)).partition("#")
            target = ROOT / file if ours else (path.parent / file if file else path)
            if not target.exists():
                bad.append(f"{name}: {link}: no such file")
            elif anchor and target.suffix == ".md" and anchor not in anchors(target):
                bad.append(f"{name}: {link}: no such heading")
    for line in (ROOT / "packages/docs/redirects.tsv").read_text().splitlines():
        old, new = line.split("\t")
        if not (ROOT / "notes" / new).exists():
            bad.append(f"redirects.tsv: {old}: no notes/{new}")
        if any((ROOT / "packages/docs" / (old + end)).exists() for end in (".qmd", ".md")):
            bad.append(f"redirects.tsv: {old} is still a page")
    print("\n".join(bad) or f"links: {len(files)} files, all good")
    return bool(bad)


if __name__ == "__main__":
    assert slug("`tree.json`: the *category* hierarchy") == "treejson-the-category-hierarchy"
    sys.exit(main())
