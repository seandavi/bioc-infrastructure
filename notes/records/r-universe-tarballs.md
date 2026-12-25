# What r-universe Adds to a Source Tarball

*2026-12-21*

> [!NOTE]
> **A dated reading of code, not a published specification**
>
> Read on **2026-12-21** from
> [`r-universe-org/build-source`](https://github.com/r-universe-org/build-source) at
> [`5c4d940`](https://github.com/r-universe-org/build-source/tree/5c4d940652e78bcaef48483725f1c8fc8ac082ec),
> and checked against tarballs the registry holds. `build-source` can change without notice.

Bioconductor's software, experiment data and workflow packages are
[built on r-universe](builder-transition.md), and the registry stores the source tarballs that
come out. Those tarballs are **not** what `R CMD build` alone produces: r-universe edits
`DESCRIPTION` before the build, changes how vignettes are rendered during it, and adds an
`extra/` directory after it. This page says which
files are standard R, which are r-universe's, and what to watch for when using them.

## Where each file comes from

| Path in the tarball | Made by |
|---|---|
| `inst/doc/*`, `build/vignette.rds` | `R CMD build`, but with r-universe's theme in place of the author's format for R Markdown and Quarto vignettes |
| `NEWS`, `NEWS.md`, `inst/NEWS.Rd`, `inst/CITATION`, `README.md` | The package's own source |
| `extra/manual.pdf` | r-universe, by running `R CMD Rd2pdf` with its own title |
| `extra/citation.html`, `.txt`, `.json`, `.cff` | r-universe, from R's `citation()`; the `.cff` from the `cffr` package |
| `extra/NEWS.html`, `extra/NEWS.txt` | r-universe, with R's internal NEWS parser |
| `extra/<package>.html` | r-universe: the whole manual as one HTML page |
| `extra/readme.html`, `extra/readme.md` | r-universe, from the README in the package's repository |
| `extra/contents.json` | r-universe: the metadata behind its own package pages |

*Files in an r-universe source tarball, by origin*

## The order of the build

All of this is in
[`entrypoint.sh`](https://github.com/r-universe-org/build-source/blob/5c4d940652e78bcaef48483725f1c8fc8ac082ec/entrypoint.sh):

1. **Edit the source.** `Repository`, `Date/Publication`, `RemoteUrl`, `RemoteRef` and
   `RemoteSha` are written into `DESCRIPTION`. In the first 50 lines of `NEWS.md`,
   "(development version)" becomes the version number.
2. **Build** with `R CMD build --no-manual`, with the vignette engines replaced (below). Data
   packages also get `--resave-data=best`.
3. **Install** the package, then generate the `extra/` files.
4. **Repack.** `assemble-tarball.sh` unpacks the tarball, merges `extra/` in, and writes it again
   with top-level files, `extra/` and `inst/doc/` first, so r-universe's site can read them from
   the start of a large file.

## Things to watch for

**Vignettes are in r-universe's theme.** During `R CMD build`,
[`replace_rmarkdown_engine()`](https://github.com/r-universe-org/build-source/blob/5c4d940652e78bcaef48483725f1c8fc8ac082ec/R/articles.R)
swaps the output format the author chose, such as BiocStyle, for r-universe's own HTML page. That
page loads CSS and JavaScript from `r-universe.dev`, and Bootstrap, jQuery and MathJax from
cdnjs. In a sample from 3.24 software, all 61 R Markdown and all 8 Quarto vignettes were like
this, and none of the copies on bioconductor.org were. Sweave (`.Rnw`) vignettes aren't
covered by the override. Tracked in
[#355](https://github.com/seandavi/bioc-infrastructure/issues/355).

**The manual is branded.** The first page of `extra/manual.pdf` is titled "Package: limma (via
r-universe)", where R's default is "Package 'limma'". The text is hard-coded, with no option to
change it. In the three manuals checked (limma, DESeq2, GEOquery) it appears on page 1 only.

**Some HTML loads files from r-universe.** `extra/NEWS.html` takes its stylesheet from
`r-universe.dev`, and `extra/<package>.html` also refers to r-universe. `NEWS.txt` and the
citation files did not in the same three packages.

**The citation page has a different shape.** Bioconductor's `citation.html` is a fragment holding
the reference, which the package page inserts. r-universe's is a complete HTML document that also
includes the BibTeX entry.

**Citations can be rewritten.** For a package with no `inst/CITATION`, r-universe replaces the URL
in the generated citation. For sources on `github.com/bioc` it becomes the package's
bioconductor.org page.

**Files can be missing.** A package without NEWS has no `extra/NEWS.*`. If the vignettes fail to
build, r-universe records the error and builds the tarball again with `--no-build-vignettes`.

**PDF vignettes can become HTML.** Some packages whose R Markdown vignettes are PDFs on
bioconductor.org have only HTML from r-universe, for example AlpsNMR, Anaquin and ASAFE in 3.24.

**Not every tarball in the registry has `extra/`.** Nearly all annotation packages,
and everything in 3.23, were copied from bioconductor.org.

**Of our own builders, one inherits this.** `bioc-build` keeps its own copy of the
action. `bioc-package-builder` (formerly `bioc-builder-toy`) makes its source packages
with plain `R CMD build`.

## What we do about it

- **`extra/` is not a contract.** Nothing on bioconductor.org should link to an `extra/` path or
  depend on its layout. The manual, NEWS and citation are documents with their own public URLs,
  whichever builder made the tarball.
- **Bioconductor should render its own manual, citation and NEWS** from the source tarball. A
  script in `packages/registry-next` (`scripts/render-docs.py`) does this for one tarball; nothing runs it
  or stores the results yet: [#353](https://github.com/seandavi/bioc-infrastructure/issues/353).

Vignettes are different: rendering one again needs the package, its dependencies and the time to
run its code, so their theme has to be fixed in the build.

The generators of the other three are R's own, so they need nothing from r-universe. As a test, `R CMD Rd2pdf` with
its default title, run on the registry's limma and GEOquery tarballs with `extra/` removed, gave
unbranded manuals in about 6 and 2 seconds.
