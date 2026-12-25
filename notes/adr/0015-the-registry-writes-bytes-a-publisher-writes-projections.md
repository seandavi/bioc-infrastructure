# 0015 — The registry writes bytes; a publisher writes projections

- **Status:** Accepted (the decision); the open questions below are settled in the child issues
- **Date:** 2026-12-03
- **Revisits:** the "derived files are emitted when database state changes" line of the registry v2
  design ([#213](https://github.com/seandavi/bioc-infrastructure/issues/213))
- **Amended:** 2026-12-03 ([#259](https://github.com/seandavi/bioc-infrastructure/issues/259)): the
  revision is per Bioconductor version, not per `(bioc_version, repo)`, because a publication's
  repository is an attribute of it, not part of its identity

## Context

registry-next ([#213](https://github.com/seandavi/bioc-infrastructure/issues/213)) keeps state in
Postgres and bytes in R2. Today it also writes the derived public files: `materialize()` renders
`PACKAGES*`, `VIEWS`, `index.json` and `checks.json` from the database, and `observe` writes them
before it marks an observation processed. That keeps files and database consistent, but it ties the
Worker's ingest to every public file, and it leaves no place to hold a publication back.

Three new requirements push on this:

- A package that passes the gate should be on the site within about two minutes, which means
  rendering one package's page and its dependents, not rebuilding the site.
- A new Bioconductor version's repository must stay unpublished while its packages are ingested
  (a version's repository holds only that version's packages), so ingest and publication must be
  separable events.
- The landing pages need a metadata artifact (`packages.json`, `tree.json`) the registry does not
  yet publish, and more than one consumer will want it (the site, the mirror, the registry's own
  repository URLs).

## Decision

Split writes by whether they can change.

- **The registry writes immutable, content-addressed bytes**, at ingest, because the tarball is
  already open: `cas/{sha256}`, `docs/{sha256}/…`, and the captured `logs/`, `checks/`, `builds/`.
- **A publisher writes every mutable projection** of the database to the public bucket: the repository
  indexes, `packages.json`, `tree.json` and the package landing pages. It purges the edge cache for
  what it changed.
- **Publication is revisioned.** Each Bioconductor version carries an integer revision (amended by
  [#259](https://github.com/seandavi/bioc-infrastructure/issues/259); first written as one per
  `(bioc_version, repo)`). `publish()` increments it in the same transaction that changes the
  publication, and stamps the row with it. A repository is a filter on what changed, not a
  sequence of its own.
  The publisher asks the registry for "everything changed since revision N", renders those packages
  and the pages that depend on them, writes them, and records the revision it wrote through. A
  change that lands mid-run leaves the numbers unequal, so the next run picks it up.
- **The projections are also pure routes of the registry.** The same render functions answer
  `GET` requests, so any output can be inspected without writing it.

The registry still never reads a projection back to make a decision, and consumers still read plain
HTTP files and need no database credentials.

## Consequences

- `observe` stops writing derived files. The coupling it provided is replaced by the revision.
- A repository can be ingested and withheld: a version is published when the publisher is told to
  write it, which is the release-roll gate.
- The public keys are the seam. The publisher is the only component that knows which public keys
  exist, and they are documented, as the repository rules require.
- One more component to deploy and monitor. A failed publisher leaves the registry correct and the
  site stale, and the gap is measurable as registry revision minus written revision.

## Open, to settle in the child issues

- Per-publication revision column or a change-log table. The column is the starting point.
- The rule for dependents: reverse-dependency lists, category pages and `BiocViews` change when other
  packages change.
- Who owns cache purges and the release-roll gate.
- Whether r-universe can notify us, or we poll every minute (an unchanged digest is a no-op).

## What would reverse this

If rendering and writing cannot meet the two-minute target as a separate step, or the revision
bookkeeping proves more fragile than the coupling it replaced, put the writes back in the registry
and keep the pure routes. The targets are the test.
