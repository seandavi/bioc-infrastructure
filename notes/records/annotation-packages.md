# Where Annotation Packages Come From

*2026-12-24*

Most annotation packages are not in Bioconductor's manifest and are not built by the build
system. They are built elsewhere and copied into the package repository by hand. Of the 929
published for 3.24, the manifest lists 53.

This matters for two things: the manifest can't serve as the list of annotation packages, and
retiring master ([#3](https://github.com/seandavi/bioc-infrastructure/issues/3)) removes the only
place the others are kept up to date
([#322](https://github.com/seandavi/bioc-infrastructure/issues/322)).

Numbers on this page were measured on 2026-12-24 with
[`evidence/annotation-sources.py`](https://github.com/seandavi/bioc-infrastructure/blob/main/notes/records/evidence/annotation-sources.py).

<a id="gap"></a>

## The gap

"The manifest" here is `data-annotation.txt` in Bioconductor's
[admin/manifest](https://git.bioconductor.org/admin/manifest), the list the build system reads.
"Published" is the repository's `PACKAGES` index on bioconductor.org.

| | 3.21 | 3.22 | 3.23 | 3.24 | 3.25 (devel) |
|---|---:|---:|---:|---:|---:|
| Listed in the manifest | 47 | 49 | 49 | 54 | 56 |
| Published | 928 | 928 | 928 | 929 | 920 |
| **Published, not listed** | **881** | **879** | **879** | **876** | **864** |

One package is listed but not published: `JASPAR`, in 3.24. None of the unlisted packages has a
`git_url` in `VIEWS`, in any of the five versions.

## Two ways in

1. **Through git and the manifest.** The Bioconductor Build System (BBS) builds the packages
   listed in `data-annotation.txt`, and propagation copies the results into the repository.
2. **By hand.** Someone builds the package elsewhere, copies the tarball into the repository's
   `src/contrib`, removes the old version, and runs the job that regenerates the indexes. BBS
   documents this in
   [Add-annotation-pkgs-HOWTO](https://github.com/Bioconductor/BBS/blob/devel/Doc/Add-annotation-pkgs-HOWTO.md).

BBS treats the second route as unfinished business. Its
[3.25 configuration](https://github.com/Bioconductor/BBS/blob/devel/propagation/3.25/prepareRepos-data-annotation.config)
still says:

> Change this to "FALSE" when all data annotation packages are in the manifest and thus are going
> thru the "data-annotation" builds.

<a id="who-builds"></a>

## Who builds the unlisted packages

From the README of the
[BioconductorAnnotationPipeline](https://github.com/Bioconductor/BioconductorAnnotationPipeline),
a set of scripts run partly by hand on an EC2 instance. "Changed" counts packages whose version
changed, or that first appeared, between 3.21 and 3.24.

| Family | Unlisted in 3.24 | Changed | Built by |
|---|---:|---:|---|
| `org.*.db` | 19 | 19 | the pipeline |
| `*.db0` | 19 | 19 | the pipeline |
| `GO.db`, `PFAM.db` | 2 | 2 | the pipeline |
| `TxDb.*` | 48 | 16 | the pipeline, for those made from UCSC tracks |
| `BSgenome.*` | 113 | 0 | Hervé Pagès |
| `SNPlocs.*`, `XtraSNPlocs.*` | 8 | 0 | Hervé Pagès |
| `*cdf`, `*probe` | 211 | 0 | dropped from the pipeline as of Bioconductor 3.5 |
| other `*.db`, mostly microarray chips | 187 | 2 | chip packages dropped from the pipeline as of 3.5, though rebuilt once for 3.13 |
| `pd.*` (array platform designs) | 169 | 0 | not covered by the README |
| `EnsDb.*` | 7 | 0 | not covered by the README |
| everything else | 93 | 4 | not covered by the README |
| **Total** | **876** | **62** | |

So 814 of the 876 are the same version in all four releases: files carried forward, not
packages anyone is rebuilding.

<a id="consequences"></a>

## What this means for the new stack

- **The manifest is not an inventory of annotation.** Anything that takes its package list from
  the manifest, including the YAML mirror in
  [bioc-manifest](https://github.com/seandavi/bioc-manifest), misses core packages such as
  `org.Hs.eg.db` and `BSgenome.Hsapiens.UCSC.hg38`. For these, the published repository is the
  only list we found.
- **registry-next has copies, not a source.** It imported 3.25's annotation packages once, from
  master, on 2026-12-16 ([#322](https://github.com/seandavi/bioc-infrastructure/issues/322)).
  Later updates on master don't reach it unless the import is run again.
- **Replacing the hand-copy route is mostly about a few dozen packages.** The unchanged ones need
  to be kept and carried into each release. The ones that change need a builder, or a way for
  whoever builds them to upload the result
  ([#166](https://github.com/seandavi/bioc-infrastructure/issues/166)).

## Open questions

For the core team; nothing we found in public answers them:

- How are the unlisted packages carried into a new release, and who decides what to drop? The
  `CHRLOC` packages went in 3.24, and 12 `TxDb` packages in 3.25.
- Is there a list of them kept anywhere other than the repository itself?
- Who builds the families the README doesn't cover, when they need an update?
- Should they be added to the manifest? They would need a field saying they have no git
  repository, so the build system doesn't try to build them. That field is one argument for the
  YAML format proposed in [bioc-manifest#3](https://github.com/seandavi/bioc-manifest/issues/3).
