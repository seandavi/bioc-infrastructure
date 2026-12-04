# 0016 — The standalone site is the astro branch, fed by the registry

- **Status:** Accepted (the direction); cutover is a separate, manual decision
- **Date:** 2026-12-03
- **Revisits:** [ADR 0006](https://seandavi.github.io/bioc-infrastructure/adr/0006-old-releases-and-their-checkresults-are-archival.html) in part
  (what "archival" means once the registry can hold old releases)

## Context

bioconductor.org is assembled from three sources. The prose pages (about 500) come from the site's
own content repository. The current release's package pages (about 7,000) are built from a
package-data snapshot that originates in the legacy build system and master. Everything else (older
releases' pages, vignettes, manuals, check results, tarballs) is served from a mirror of master's
docroot, as a fallback behind the site build. Backfilling and fixing the live site means working
with all three while the legacy side still produces the data.

The `astro` branch of `seandavi/bioconductor.org` already builds the site with Astro. It holds the
content and a converter, previews every pull request, publishes each build to the bucket, and has a
freeze runbook that makes the content the maintained form. It is the natural home for a site that does
not depend on the legacy side.

## Decision

Build the standalone site in the `astro` branch, as its successor.

- **Package data comes from the registry only.** The snapshot step is replaced by the registry's
  metadata artifact ([ADR 0015](https://seandavi.github.io/bioc-infrastructure/adr/0015-the-registry-writes-bytes-a-publisher-writes-projections.html)).
  There is no fallback to the mirror in the standalone build, so a gap is a 404 that can be seen.
- **Content stays in the same repository and has its own ownership**, by path (code owners and
  path-filtered workflows), so content pull requests keep separate review. Content and the components it
  uses change in one pull request.
- **Past releases are served from artifacts the registry holds.** They are still frozen: nothing is
  rebuilt. Artifacts are ingested as they exist, so old releases' pages are archives re-hosted from the
  registry, not reproductions. ADR 0006's "frozen, not reproduced" stands; what changes is where the
  frozen bytes live.
- **Two latency targets are acceptance criteria:** a package that passes the gate is on the site within
  two minutes, and a merged content change within three. The slow checks run after publication, and
  rollback is a pointer change (`site/latest`).
- **Cutover is a separate, manual step** and happens only after a URL diff against the live site shows
  that every difference is deliberate.

## Consequences

- No bundle contract between content and renderer, because they share a repository. Governance is by
  path, not by repository.
- The legacy converter and the content sync from upstream remain until the freeze, then go.
- The backfill of previous releases becomes the main body of work, ordered newest first and bounded by
  measured demand.
- Pages that cannot be rebuilt (the oldest releases, which have no `packages.json`) are served as static
  archive.

## Open

- Whether the `astro` branch becomes the upstream default branch or stays in the maintainer's fork.
  This decides who edits content and where issues live.
- How far back the backfill goes, from the mirror manifest and the download logs.
- The set of data-driven components the content references, and who owns their data shapes.
