# 0017 — Releases up to 3.22 are a closed, frozen archive

- **Status:** Accepted
- **Date:** 2026-12-04
- **Amended:** 2026-12-21 ([#302](https://github.com/seandavi/bioc-infrastructure/issues/302)): the
  registry can hold the metadata of releases 1.8 to 3.22, imported from their `VIEWS` files rather
  than the `packages.json` and `DESCRIPTION` files named below, in tables of its own. The archive's
  files and the serving rule are unchanged.
- **Amended:** 2026-12-28 ([#263](https://github.com/seandavi/bioc-infrastructure/issues/263)): the files are frozen in place, not
  copied. They stay under the mirror's keys in `bioc-site`; the sync leaves them out, and bucket locks refuse to overwrite or
  delete them.
- **Revisits:** [ADR 0016](0016-the-standalone-site-is-the-astro-branch-fed-by-the-registry.md)
  (where old releases' bytes live); applies
  [ADR 0006](0006-old-releases-and-their-checkresults-are-archival.md)

## Context

ADR 0016 said past releases would be served from artifacts the registry holds. The registry
(registry-next) holds 3.23 onward. Everything earlier was built by the legacy build system and
exists only in the mirror of master's docroot.

Those releases are still used. In November 2026's request logs (bots not filtered out), 3.18 to
3.22 each served between 0.2 and 3.4 million package downloads (3.19 alone 3.4 million), most
likely pinned containers, CI and older R installations. 2.5 to 3.13 are mostly page views with
few downloads, and releases before 2.5 have no `packages.json`.

## Decision

- **The archive is releases up to and including 3.22, and it is closed.** Their files are copied
  once from the mirror into a read-only archive location in R2 and never synced, rebuilt or
  edited. `install.packages()` against them keeps working byte for byte.
- **The serving rule is by version:** a request for an archived version is answered from the
  archive; any other version from the registry's published files.
- **Package pages for 2.5 to 3.22 are rendered by the site** from the frozen `packages.json` files,
  in the current design, linking vignettes and manuals into the archive. Releases before 2.5 are
  served as their existing HTML.
- **Releases the registry holds stay in the registry when they stop being live.** 3.23 and later
  are frozen in place, not moved into the archive, so the archive never grows.
- **No legacy build bytes are ingested into the registry.**

## Consequences

- The routing rule replaces the Worker's mirror fallback for these versions; the mirror sync stops
  covering them.
- Questions that span the whole history (when a package first appeared, how dependencies changed
  across releases) cannot be answered from the registry alone.

## What would reverse this

Those cross-release questions are wanted. If they become a real need (search, agents, the
contributor and maintainer views), import the archived releases' **metadata** into the registry
from the frozen `packages.json` and `DESCRIPTION` files, as archival publications, without their
bytes. That is an addition to this decision rather than a reversal of it; it is tracked separately.
