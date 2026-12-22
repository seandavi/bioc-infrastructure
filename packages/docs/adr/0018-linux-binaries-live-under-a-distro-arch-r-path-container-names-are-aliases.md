# 0018 — Linux binaries live under a distro, architecture and R path; container names are aliases

- **Status:** Accepted
- **Date:** 2026-12-04
- **Issue:** [#271](https://github.com/seandavi/bioc-infrastructure/issues/271)
- **Applies:** [ADR 0011](https://seandavi.github.io/bioc-infrastructure/adr/0011-one-propagation-gate-for-every-producer.html)
  (one gate),
  [ADR 0015](https://seandavi.github.io/bioc-infrastructure/adr/0015-the-registry-writes-bytes-a-publisher-writes-projections.html)
  (the registry writes bytes)
- **Amended by:** [ADR 0021](https://seandavi.github.io/bioc-infrastructure/adr/0021-builders-push-finished-builds-the-registry-only-listens.html)
  (draft): a package assigned to a builder of ours takes its Linux binaries from that builder, built
  by r-universe's workflow in r-universe's image, once the load check runs each package apart; none
  until then

## Context

On Linux, R's `contrib.url()` always asks a repository for `src/contrib/`. Nothing in the path
says which distribution, architecture or R version a binary was built for, so a repository that
serves Linux binaries has to carry those in its own URL, and there is no standard for how.

Bioconductor has one Linux binary repository today, for its Docker images. BiocManager adds
`https://bioconductor.org/packages/<bioc>/container-binaries/<name>` ahead of the normal
repositories when it runs in a container whose `BIOCONDUCTOR_DOCKER_VERSION` matches the
Bioconductor version, and only if that repository's `PACKAGES.gz` exists. `<name>` is the image's
`BIOCONDUCTOR_NAME` (default `bioconductor_docker`), or `TERRA_R_PLATFORM` on Terra. R then keeps
the highest version of each package across repositories, and the first repository on a tie, so a
package missing from the container repository installs from source.

As of 2026-12-04:

- The container repository exists only for 3.23 (4,403 packages, built by
  `r-container-binaries-k8s-builder` into GCS, Linux x86_64 only). For 3.24 (release) and 3.25
  (devel), `PACKAGES.gz` is a 404, BiocManager leaves the repository out, and every Bioconductor
  package compiles from source in the container. CRAN packages are not affected: the images take
  them from Posit's binary repository for the same Ubuntu release.
- Image names are not consistent. The devel image sets
  `BIOCONDUCTOR_NAME=bioconductor_docker_devel-$TARGETARCH`, one name per architecture. The
  `RELEASE_3_24` image sets `bioconductor_docker` for both architectures, so a compiled binary
  served under that name is wrong for one of them.
- r-universe builds Linux binaries for one distribution, Ubuntu 26.04 (`resolute`), for x86_64 and
  aarch64, for R release (4.6) and devel (4.7), in both the `bioc` and `bioc-release` universes.
  Both `bioconductor_docker` images (`devel`, `RELEASE_3_24`) are `resolute`. r-universe's image is
  `FROM ubuntu:resolute`; `bioconductor_docker` is `FROM rocker/rstudio`. They share the Ubuntu
  release but not the set of installed system libraries.
- In bioc-builder-toy, r-universe's Linux binaries of S4Vectors, BiocBaseUtils and
  VariantAnnotation installed and loaded in `bioconductor_docker:devel` on both architectures.
  Three packages; loading is not checking.

## Decision

- **Canonical layout.** Linux binaries are served at

  ```
  /packages/<bioc>/bioc/bin/linux/<distro>-<arch>/<R minor>/src/contrib/
  /packages/3.25/bioc/bin/linux/resolute-x86_64/4.7/src/contrib/
  ```

  `<distro>` is the distribution's codename (`VERSION_CODENAME` in `/etc/os-release`), `<arch>`
  is R's name for the architecture (`R.version$arch`: `x86_64`, `aarch64`), and `<R minor>` is
  `major.minor`. This is r-universe's layout, so the opt-in for Linux users outside a container is
  the `repos` setting r-universe documents, with bioconductor.org as the host.
- **Container repository names are aliases.** `container-binaries/<name>/` is an edge alias to a
  canonical path, kept as data (a row per name), not as a second copy of the files. An image name
  that does not identify an architecture (`bioconductor_docker` in `RELEASE_3_24`) aliases to a
  `PACKAGES` that lists only packages without compiled code (`NeedsCompilation: no`), which are
  the same on every architecture.
- **The binaries are r-universe's, through registry-next.** For each source publication, the
  registry takes r-universe's Linux binary of that same source and publishes it beside the source.
  A Linux binary is advisory: a missing or failed one never blocks propagation, and the package
  installs from source.
- **Compiled binaries are listed only after they load in the image they are for.** A binary with
  compiled code is written to `PACKAGES` once it installs and `library()` succeeds in the
  `bioconductor_docker` image matching its Bioconductor version and architecture. Packages
  without compiled code are listed without the check.
- **Scope.** The software repository (`bioc`) only; r-universe does not build annotation,
  experiment or workflow packages, and those are almost all pure R. 3.25 first, then 3.24 for
  packages without compiled code. 3.23 and earlier keep the existing container repository and
  its GCS redirect.

## Consequences

- The layout is a public URL contract. Paths are never renamed: a new distribution, architecture
  or R version is a new directory, and a retired one is frozen in place.
- registry-next serves files into production for the first time. The mirror sync and its weekly
  reconcile have to treat `bin/linux/` under the live versions as registry-owned, not as orphans.
- The container repository for 3.24 onward comes from r-universe, not from the k8s builder. That
  builder and the images belong to the core team, so continuing to run it, and moving release
  images to one `BIOCONDUCTOR_NAME` per architecture, are their decisions. Per-architecture names
  are what lets compiled binaries reach release containers.
- A binary that installs but behaves differently goes unnoticed: a package whose configure script
  turned off an optional feature because r-universe's image lacked a library that
  `bioconductor_docker` has. The load check does not catch this.
- R 4.7 binaries are built against a daily R-devel until R 4.7.0 is released, and may need
  rebuilding during the cycle.
- Storage grows by two architectures per live version, and the mirror manifest lists the new
  files; mirror operators may leave `bin/linux/` out.

## Alternatives considered

- **Container names as the storage path.** It ties the files to one set of image names, which
  already differ between release and devel, and gives Linux users outside a container nothing
  they can compute.
- **Choosing binaries by user agent**, as Posit's package manager does. The edge cache and every
  mirror would have to vary on it.
- **Building in the container** (the k8s builder, or bioc-builder-toy's Docker job, moved into
  bioc-build). It avoids the system-library mismatch, at the cost of a second build system that
  has to build in dependency order. It stays the fallback for packages that fail the load check,
  if there are enough of them to matter.

## What would reverse this

A load-check failure rate high enough that most compiled packages fall back to source, or
evidence that the optional-feature case is common, would make building in the container the
better source of the files. The layout would stay; only the producer behind it would change.
