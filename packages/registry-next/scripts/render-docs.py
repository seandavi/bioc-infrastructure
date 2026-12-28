"""Renders the documents that a source tarball does not hold as files (#353): the reference manual, the citation and NEWS.

    python3 scripts/render-docs.py limma_4.0.1.tar.gz new-directory

Writes to the directory, as bioconductor.org has them:
  manual.pdf     R CMD Rd2pdf, with R's own title
  citation.html  the fragment that a package page includes
  NEWS           as plain text, from NEWS.Rd, NEWS.md or NEWS
  render.json    for each of them {ok, seconds, log}, or {ok: false, none: true} for the NEWS of a package whose NEWS
                 file is missing or blank. Written last: without it, the run says nothing about the package.
Exits 1 when one of them failed. The package's README says what `ok` does and does not promise.

Help pages and CITATION files run code of the package. That happens in a container (Docker.run of binary-check.py)
without a network, a credential or a directory of this machine, and with limits on memory, CPU, processes and time.
Each document has a container of its own, so that the code one runs cannot change another. What comes out is read as
data: the container's exit code says how it went, and its output is a log, a NUL and the document.
The package is not installed there, nor what it depends on, except the few packages whose help page macros others use.

IMAGE is the image (default bioc-render-docs), built from render-docs.Dockerfile. Standard library only.
"""
import importlib.util
import json
import os
import pathlib
import select
import subprocess
import sys
import time

spec = importlib.util.spec_from_file_location("binary_check", pathlib.Path(__file__).with_name("binary-check.py"))
check = importlib.util.module_from_spec(spec)
spec.loader.exec_module(check)

# A change here or to the image that should show in documents that are there already needs a higher RENDERER in
# src/rendered.ts (README, "Rendered documents").
DOCS = ("manual.pdf", "citation.html", "NEWS")
# Of everything a document's container writes. Package pages take no citation of 50,000 characters or more.
MAX_BYTES = {"manual.pdf": 64 << 20, "citation.html": 64 << 10, "NEWS": 8 << 20}
LOG_BYTES = 8000      # of a log, half from its start and half from its end
DOC_SECONDS = 300     # to make a document
SECONDS = 400         # for its container, which unpacks the package first
NO_NEWS = 3           # the exit code that says so

# r-universe adds to the source: extra/, and in DESCRIPTION, which the manual shows, the system libraries and where the
# source is. The last becomes what Bioconductor's own builds write there. R's citation() needs it for the DOI, and gives none
# to a package whose Repository is another than Bioconductor, as r-universe's devel packages have it.
RENDER_SH = r"""
exec 3>&1 >/tmp/log 2>&1 </dev/null
finish() {
  { head -c $((LOG_BYTES / 2)) /tmp/log; tail -c +$((LOG_BYTES / 2 + 1)) /tmp/log | tail -c $((LOG_BYTES / 2)); } | tr -d '\0' >&3  # R's part, LaTeX's end
  printf '\0' >&3
  [ "$1" != 0 ] || cat "/tmp/out/$doc" >&3 || exit 1
  exit "$1"
}
mkdir /tmp/src /tmp/out && cd /tmp/src || finish 1
# Without the data, which can be gigabytes and no document needs.
tar --no-same-owner --no-same-permissions --anchored --no-wildcards-match-slash --exclude='*/data' --exclude='*/inst/extdata' \
  -xzf /in.tar.gz || finish 1
dir=$(echo */DESCRIPTION) && dir=${dir%/DESCRIPTION}
[ -f "$dir/DESCRIPTION" ] || { echo "not one directory with a DESCRIPTION"; finish 1; }
rm -rf "$dir/extra"
perl -0pi -e 's{^Config/pak/sysreqs:.*\n([ \t].*\n)*}{}m;
              s{^Repository: https://[\w-]+\.r-universe\.dev/?\n}{}m;
              s{^RemoteUrl: https://github.com/bioc/}{git_url: https://git.bioconductor.org/packages/}m
              && s{^RemoteRef:}{git_branch:}m && s{^RemoteSha: (.{7}).*}{git_last_commit: $1}m;
              s{^git_branch: HEAD$}{git_branch: devel}m' "$dir/DESCRIPTION"
render() {
  timeout -k 10 "$DOC_SECONDS" "$@" 3>&-
  code=$?
  # Else a manual without the text that the package's macros make.
  grep -q "Rd macro package .* is not installed" /tmp/log && code=1
  case $code in 0 | 124 | 137) finish $code ;; *) finish 1 ;; esac  # the package's code may exit with NO_NEWS
}
case $doc in
manual.pdf)
  # --internals and A4, as R CMD check makes the manuals on bioconductor.org. Without help pages the manual is DESCRIPTION
  # alone: Rd2pdf stops when there are none, so it gets an internal one to leave out. Code in help pages that needs the
  # package or others installed was run by R CMD build, which keeps those pages in build/stage23.rdb.
  export _RD2PDF_USE_BUILT_STAGE23_RD_DB_IF_AVAILABLE_=TRUE R_PAPERSIZE=a4
  internals=--internals
  ls "$dir"/man/*.[Rr]d "$dir"/man/unix/*.[Rr]d 2>/dev/null | grep -q . ||
    { internals= && mkdir -p "$dir/man" && printf '\\name{none}\\title{none}\\keyword{internal}\n' >"$dir/man/none.Rd"; }
  render R CMD Rd2pdf --batch --no-preview $internals --output=/tmp/out/manual.pdf "$dir" ;;
NEWS)
  # The first that is not blank, in the order of TEXT_R. A blank file is none, and does not hide another; one that cannot
  # be read may hold NEWS. R's readLines drops what follows a NUL in a line, so a NUL has to be found before R reads.
  found=
  [ ! -d "$dir/inst" ] || [ -x "$dir/inst" ] || { echo "inst cannot be read"; finish 1; }
  for file in "$dir"/inst/NEWS.Rd "$dir"/NEWS.md "$dir"/inst/NEWS.md "$dir"/NEWS "$dir"/inst/NEWS; do
    [ ! -d "$file" ] || rm -rf "$file"
    [ -e "$file" ] || [ -L "$file" ] || continue
    LC_ALL=C grep -qaP '\0' "$file"
    case $? in 0) echo "$file has a NUL in it"; finish 1 ;; 1) ;; *) finish 1 ;; esac
    grep -q '[^[:space:]]' "$file"
    case $? in 0) found=1; break ;; 1) rm -f "$file" ;; *) finish 1 ;; esac
  done
  [ "$found" ] || finish "$NO_NEWS" ;;
esac
render Rscript --vanilla -e "$TEXT_R" "$dir"
"""
# What the biocViews package does for bioconductor.org (extractCitations and getNEWSFromFile), but for two kinds of NEWS:
# a NEWS.md in which R finds no version is given as it is, where biocViews writes "NULL", and one that is not UTF-8 is
# taken for Windows-1252, where biocViews copies the bytes.
TEXT_R = r"""
dir <- commandArgs(TRUE)[1]
first <- function(...) Filter(file.exists, file.path(dir, c(...)))[1]
if (Sys.getenv("doc") == "citation.html") {
  meta <- packageDescription(dir, lib.loc = ".")
  file <- first("inst/CITATION")
  x <- if (is.na(file)) citation(dir, lib.loc = ".", auto = meta) else readCitationFile(file, meta)
  text <- capture.output(print(x, style = "html"))
  text <- text[!startsWith(text, "\\Sexpr")]
} else {
  news <- if (!is.na(file <- first("inst/NEWS.Rd"))) tools:::.build_news_db_from_package_NEWS_Rd(file)
    else if (!is.na(file <- first("NEWS.md", "inst/NEWS.md"))) tools:::.build_news_db_from_package_NEWS_md(file)
  if (is.null(news)) {
    text <- readLines(first("NEWS.md", "inst/NEWS.md", "NEWS", "inst/NEWS"), warn = FALSE)
    other <- !validUTF8(text)
    text[other] <- iconv(text[other], "CP1252", "UTF-8", sub = "byte")
  } else text <- capture.output(print(news))
}
writeLines(text, file.path("/tmp/out", Sys.getenv("doc")), useBytes = TRUE)
"""


class Docker(check.Docker):
    def follow(self, name, seconds, keep, stderr):
        """As the load check's, which wants the end of any output. This script wants all of it, and stops at once with
        "too large" when that is more than `keep` bytes. Without an exit code there is no output."""
        p = subprocess.Popen(["docker", "start", "--attach", name], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=stderr)
        try:
            out, late, end = bytearray(), "not started", time.monotonic() + check.START_SECONDS
            while len(out) <= keep:
                left = end - time.monotonic()
                if left <= 0 or not select.select([p.stdout], [], [], left)[0]:
                    return late, b""
                chunk = os.read(p.stdout.fileno(), 1 << 16)
                if not chunk:
                    return (late, b"") if late == "not started" else (p.wait(check.CONTROL_SECONDS), bytes(out))
                if late == "not started":  # the empty line of Docker.run
                    chunk, late, end = chunk[1:], "timeout", time.monotonic() + seconds
                out += chunk
            return "too large", b""
        finally:
            p.kill()
            p.wait()
            p.stdout.close()


def malformed(doc, content):
    """Why this cannot be the document, or None. It finds what was cut short or is something else, not what is unsafe."""
    if doc == "manual.pdf":
        whole = content.startswith(b"%PDF-") and content.rstrip().endswith(b"%%EOF")
        return None if whole else "the document is not a whole PDF"
    try:
        text = content.decode("utf-8")
    except UnicodeDecodeError:
        return "the document is not UTF-8"
    return "the document has a NUL in it" if "\0" in text else None if text.strip() else "the document is empty"


def result(doc, code, output, seconds):
    """What render.json says of a document's container, and the document. The package may have written the output."""
    log, complete, content = output.partition(b"\0")
    if doc == "NEWS" and code == NO_NEWS and complete and not content:
        return {"ok": False, "none": True}, b""
    if code == 0:
        why = malformed(doc, content) if complete else "the output is incomplete"
    else:
        why = {"too large": f"the output is over {MAX_BYTES[doc]} bytes", "timeout": "timed out", 124: "timed out",
               137: "killed: out of time or memory"}.get(code, f"failed with exit code {code}")
    log = log[:LOG_BYTES].decode("utf-8", "replace") if complete else ""
    return {"ok": not why, "seconds": seconds, "log": f"{log}\n{why}".lstrip() if why else log}, content


def main(tarball, out, docker=None):
    tarball, out = pathlib.Path(tarball).resolve(strict=True), pathlib.Path(out)
    out.mkdir()
    docker = docker or Docker(os.environ.get("IMAGE") or "bioc-render-docs", out)
    report = {}
    for doc in DOCS:
        start = time.monotonic()
        code, output = docker.run(["bash", "-c", RENDER_SH], [f"{tarball}:/in.tar.gz:ro"], {
            "doc": doc, "TEXT_R": TEXT_R, "DOC_SECONDS": str(DOC_SECONDS), "NO_NEWS": str(NO_NEWS),
            "LOG_BYTES": str(LOG_BYTES)}, SECONDS, MAX_BYTES[doc], stderr=None)
        if code == "not started":  # which says nothing about the package
            sys.exit(f"{tarball}: the container for {doc} did not start")
        report[doc], content = result(doc, code, output, round(time.monotonic() - start))
        if report[doc]["ok"]:
            (out / doc).write_bytes(content)
    (out / "render.json").write_text(json.dumps(report, indent=1))
    failed = [doc for doc in DOCS if not report[doc]["ok"] and not report[doc].get("none")]
    if failed:
        sys.exit(f"{tarball}: failed: {', '.join(failed)}")


if __name__ == "__main__":
    main(*sys.argv[1:])
