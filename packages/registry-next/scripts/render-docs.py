"""Renders the documents that a source tarball does not hold as files (#353): the reference manual, the citation and NEWS.

    python3 scripts/render-docs.py limma_4.0.1.tar.gz new-directory

Writes to the directory, as bioconductor.org has them:
  manual.pdf     R CMD Rd2pdf, with R's own title
  citation.html  the fragment that a package page includes
  NEWS           as plain text, from NEWS.Rd, NEWS.md or NEWS
  render.json    for each of them {ok, seconds, log}, or {ok: false, none: true} for the NEWS of a package without one
Exits 1 when one of them failed.

Help pages and CITATION files run code of the package. That happens in a container (Docker.run of binary-check.py)
without a network, a credential or a directory of this machine, and with limits on memory, CPU, processes and time.
What comes out of it is read as data: a tar archive, of which only regular files with these four names are kept.
The package is not installed there, nor what it depends on, except the few packages whose help page macros others use.

IMAGE is the image (default bioc-render-docs), built from render-docs.Dockerfile. Standard library only.
"""
import importlib.util
import io
import json
import os
import pathlib
import sys
import tarfile

DOCS = ("manual.pdf", "citation.html", "NEWS")
MAX_BYTES = 64 << 20  # of everything a container writes
DOC_SECONDS = 300     # for each document
SECONDS = 1000        # for the container

# r-universe adds to the source: extra/, and in DESCRIPTION, which the manual shows, the system libraries and where the
# source is. The last becomes what Bioconductor's own builds write there. R's citation() needs it for the DOI.
RENDER_SH = r"""
exec 3>&1 >/dev/null 2>&1
mkdir /tmp/src /tmp/out && cd /tmp/src || exit 1
tar --no-same-owner --no-same-permissions -xzf /in.tar.gz || exit 1
dir=$(echo */DESCRIPTION) && dir=${dir%/DESCRIPTION} && [ -f "$dir/DESCRIPTION" ] || exit 1
rm -rf "$dir/extra"
perl -0pi -e 's{^Config/pak/sysreqs:.*\n([ \t].*\n)*}{}m;
              s{^RemoteUrl: https://github.com/bioc/}{git_url: https://git.bioconductor.org/packages/}m
              && s{^RemoteRef:}{git_branch:}m && s{^RemoteSha: (.{7}).*}{git_last_commit: $1}m' "$dir/DESCRIPTION"
export doc
render() {
  doc=$1 start=$(date +%s); shift
  timeout -k 10 "$SECONDS_EACH" "$@" >"/tmp/$doc.log" 2>&1 </dev/null
  code=$?
  # Else a manual without the text that the package's macros make.
  grep -q "Rd macro package .* is not installed" "/tmp/$doc.log" && code=1
  [ $code = 0 ] || rm -f "/tmp/out/$doc"
  echo "$code $(($(date +%s) - start))" >"/tmp/out/$doc.exit"
  { head -c 4000 "/tmp/$doc.log"; tail -c +4001 "/tmp/$doc.log" | tail -c 4000; } >"/tmp/out/$doc.log"  # R's part, LaTeX's end
}
# --internals and A4, as R CMD check makes the manuals on bioconductor.org. Without help pages the manual is DESCRIPTION
# alone: Rd2pdf stops when there are none, so it gets an internal one to leave out. Code in help pages that needs the
# package or others installed was run by R CMD build, which keeps those pages in build/stage23.rdb.
export _RD2PDF_USE_BUILT_STAGE23_RD_DB_IF_AVAILABLE_=TRUE R_PAPERSIZE=a4
internals=--internals
ls "$dir"/man/*.[Rr]d "$dir"/man/unix/*.[Rr]d | grep -q . ||
  { internals= && mkdir -p "$dir/man" && printf '\\name{none}\\title{none}\\keyword{internal}\n' >"$dir/man/none.Rd"; }
render manual.pdf R CMD Rd2pdf --batch --no-preview $internals --output=/tmp/out/manual.pdf "$dir"
render citation.html Rscript --vanilla -e "$TEXT_R" "$dir"
ls "$dir"/NEWS "$dir"/NEWS.md "$dir"/inst/NEWS "$dir"/inst/NEWS.md "$dir"/inst/NEWS.Rd | grep -q . &&
  render NEWS Rscript --vanilla -e "$TEXT_R" "$dir"
tar -C /tmp/out -c . >&3
"""
# What the biocViews package does for bioconductor.org (extractCitations and getNEWSFromFile).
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
  text <- if (!is.na(file <- first("inst/NEWS.Rd"))) capture.output(print(tools:::.build_news_db_from_package_NEWS_Rd(file)))
    else if (!is.na(file <- first("NEWS.md", "inst/NEWS.md"))) capture.output(print(tools:::.build_news_db_from_package_NEWS_md(file)))
    else readLines(first("NEWS", "inst/NEWS"), warn = FALSE)
}
writeLines(text, file.path("/tmp/out", Sys.getenv("doc")), useBytes = TRUE)
"""


def binary_check():
    spec = importlib.util.spec_from_file_location("binary_check", pathlib.Path(__file__).with_name("binary-check.py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def files(archive):
    """The files of a container's archive, by name. The package may have written it, so nothing else in it counts."""
    names = {f"./{doc}{end}" for doc in DOCS for end in ("", ".exit", ".log")}
    with tarfile.open(fileobj=io.BytesIO(archive), mode="r:") as tar:
        # A sparse file can say that it is far larger than the archive.
        return {m.name[2:]: tar.extractfile(m).read() for m in tar
                if m.name in names and m.type == tarfile.REGTYPE and not m.sparse and m.size <= len(archive)}


def results(found):
    """What render.json says, of what files() found."""
    report = {}
    for doc in DOCS:
        if f"{doc}.exit" not in found:
            report[doc] = {"ok": False, "none": True}
            continue
        code, seconds = found[f"{doc}.exit"].split()
        ok = code == b"0" and bool(found.get(doc)) and (doc != "manual.pdf" or found[doc].startswith(b"%PDF-"))
        log = found.get(f"{doc}.log", b"").decode("utf-8", "replace")
        report[doc] = {"ok": ok, "seconds": int(seconds), "log": f"{log}\ntimed out" if code in (b"124", b"137") else log}
    return report


def main(tarball, out):
    out = pathlib.Path(out)
    out.mkdir()
    docker = binary_check().Docker(os.environ.get("IMAGE") or "bioc-render-docs", out)
    code, archive = docker.run(["bash", "-c", RENDER_SH], [f"{pathlib.Path(tarball).resolve()}:/in.tar.gz:ro"],
                               {"TEXT_R": TEXT_R, "SECONDS_EACH": str(DOC_SECONDS)}, SECONDS, MAX_BYTES, stderr=None)
    if code != 0:
        sys.exit(f"{tarball}: the container ended with {code}")
    found = files(archive)
    report = results(found)
    for doc in DOCS:
        if report[doc]["ok"]:
            (out / doc).write_bytes(found[doc])
    (out / "render.json").write_text(json.dumps(report, indent=1))
    failed = [doc for doc in DOCS if not report[doc]["ok"] and not report[doc].get("none")]
    if failed:
        sys.exit(f"{tarball}: failed: {', '.join(failed)}")


if __name__ == "__main__":
    main(*sys.argv[1:])
