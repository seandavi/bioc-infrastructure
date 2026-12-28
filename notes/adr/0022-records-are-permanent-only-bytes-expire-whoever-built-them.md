# 0022 — Records are permanent; only bytes expire, by the same rules for every builder

- **Status:** Accepted. Nothing is deleted yet: turning deletion on needs a separate approval, after the
  maintainer has reviewed a dry run ([#388](https://github.com/seandavi/bioc-infrastructure/issues/388)).
- **Date:** 2026-12-23, accepted 2026-12-28
- **Issues:** [#385](https://github.com/seandavi/bioc-infrastructure/issues/385) (the policy),
  [#384](https://github.com/seandavi/bioc-infrastructure/issues/384) (builders push logs and check
  output), [#386](https://github.com/seandavi/bioc-infrastructure/issues/386) (what the database must
  record), [#387](https://github.com/seandavi/bioc-infrastructure/issues/387) (copying r-universe
  builds that wait for a dependency),
  [#388](https://github.com/seandavi/bioc-infrastructure/issues/388) (the cleanup job)
- **Related:** [ADR 0011](0011-one-propagation-gate-for-every-producer.md)
  (one gate),
  [ADR 0021](0021-builders-push-finished-builds-the-registry-only-listens.md)
  (builders push)

## Context

The registry has no retention policy. Nothing it stores about a build is ever deleted. On 2026-12-23
its bucket held 844 GB, about $13 a month at R2's list price of $0.015 per GB-month. Its main
prefixes:

| Prefix | Objects | GB | Holds |
|---|---|---|---|
| `cas/` | 61,944 | 413 | Package files, each stored once by sha256 |
| `obs/` | 6,724 | 199 | r-universe API snapshots |
| `logs/` | 427,521 | 157 | Job logs |
| `checks/` | 412,097 | 48 | Check output |
| `docs/` | 70,136 | 13 | Documents read out of source packages |
| `builds/` | 427,449 | 1 | Build environments |

The job history starts on 2026-08-08. Since then logs have grown by roughly 1.1 GB a day and check
output by 0.35 GB. Building every software package on commits would add an estimated 0.65 GB of
package files a day.

Builds now come from more than one builder, and each upstream deletes on its own schedule:

- **GitHub** deletes our builders' logs and check output after 90 days, the maximum. After that we
  know that a build failed, but not why.
- **r-universe** deletes a replaced file within days. We asked for files that its API had listed on
  seven past dates and no longer lists, up to 60 of each kind and universe. Every one was a 404,
  including those still listed 6 days earlier.

A good build can also wait a long time. A package can pass all its own checks and be held back by the
gate's `deps` rule, because a dependency is not published yet. On 2026-12-23:

| | 3.25 | 3.24 |
|---|---|---|
| Blocked by `deps`, some by other rules too | 634 | 114 |
| Blocked **only** by `deps` | 633 | 114 |
| Half of those have waited at least | 24 days | 27 days |

## Decision

### Principles

1. **What a thing is, and whether it was published, decides how long it is kept.** Which builder made
   it never does.
2. **Records are permanent.** Only bytes expire. The record then says that they expired, when, and
   their sha256.
3. **The registry applies the policy**, from one definition in its code. Builders send no expiry
   dates. An upstream's own expiry is only a deadline for copying.
4. **When rules disagree, the longest wins.** A file is stored once and can belong to several builds,
   so it goes only when nothing that is kept refers to it.

### How long each class is kept

| Class | Kept | Clock starts |
|---|---|---|
| Records: build records, job verdicts, gate decisions, publications, binary checks | Forever | |
| Source packages that were ever published, and their `docs/` | Forever | |
| All other package files: published binaries, and source packages and binaries that were never published | 90 days | When the file is replaced, or can no longer be published |
| Check output and build environments | Forever | |
| Job logs | 18 months, about three Bioconductor releases | When the job finished |

### When the 90 days start

Age alone never expires a package file.

| Package file | The 90 days start when |
|---|---|
| Never published, whatever the reason: blocked by a gate rule, report-only, failed or incomplete | A newer build replaces it, or its Bioconductor version closes |
| Published binary | A newer version of its package is published |

- **A build is replaced** by a newer one of the same builder, package and Bioconductor version that
  has files. A failed build without files replaces nothing.
- **A newer build need not be a newer version.** The same version is sometimes built again, for example for
  a new R.
- **A Bioconductor version closes** when the next one is released.

These six points follow from the rule that the 90 days start when a file is replaced or can no longer be
published. They were proposed on 2026-12-23 and accepted with the policy on 2026-12-28.

1. **Closed version.** Nothing in a closed version can be published anymore, so the 90 days start
   for all its package files that were never published, whatever the reason.
2. **Any gate rule.** A build that passes its own checks but is blocked by any gate rule, not
   only `deps`, is kept like one blocked by a dependency.
3. **Published binary.** It is replaced when a newer version of its package is published, even if
   that version has no binary for the platform: the registry stops serving the old one then.
4. **Renamed builder.** A builder whose repository was renamed is the same builder.
5. **`docs/`.** The `docs/` of a source package are kept as long as the source.
6. **Files no row refers to.** The policy does not cover them. The orphan check reports them, and a
   person decides ([#388](https://github.com/seandavi/bioc-infrastructure/issues/388)).

### What stays whatever its age

- **A published binary that nothing replaced.** The final binaries of every closed release stay installable with
  BiocManager.
- **The newest log** for each builder, package, Bioconductor version and config. Failed r-universe
  builds whose Bioconductor version is unknown are grouped by universe.

### Only the maintainer turns deletion on

A cleanup job finds what is due and reports it, by class and by builder. It starts as a dry run. The
maintainer reviews the report and turns deletion on as a separate step. Before that, r-universe's
builds that wait only for a dependency must be copied (#387).

### What this does not cover

Archived releases' metadata, `packages/`, `pkg/` and `history/` are not build output from a builder.
`obs/` is r-universe's raw input, and `package_changes.parquet` is still rebuilt from it. It is decided
with [#347](https://github.com/seandavi/bioc-infrastructure/issues/347).

## Why not something else

- **Age alone.** It is simpler, but it would delete good builds that are still waiting for a
  dependency, and the current binaries of packages that rarely change.
- **Everything forever.** That is what happens today, and $13 a month does not force a change. But a
  replaced binary can go: `PACKAGES` lists only the current version, and the registry stops serving the
  old binary's path. The 90 days leave time to roll back, and the source stays, so the old version can
  be built again. Job logs are the class that grows fastest, and the newest of each kind stays.
- **The upstream's own expiry.** The same kind of file would then be kept for days or for 90 days,
  depending on who built it. r-universe's few days leave no time for a rollback, and GitHub's 90 days
  run from the build, not from its replacement.

## Consequences

- Deletion can wait: no job log is due before February 2028.
- Copying cannot wait, because the upstreams delete on their own schedules. Builders push their logs
  and check output with the build (#384), and the logs of builds already pushed have to be copied by
  mid-March 2027. Copying the r-universe builds that wait only for a dependency takes about 16 GB, or
  $0.24 a month (#387).
- 90 days after a binary is replaced, that version can be had only by building it from source.
- Check output has no limit in time and keeps growing. New logs and check output are stored gzipped
  since [#389](https://github.com/seandavi/bioc-infrastructure/pull/389), so the growth above should
  slow down. By how much is not measured.
- Expired is not missing. Readers get an answer that says "expired", not a plain 404. A builder that
  repeats a push whose files expired still gets its receipt and is not asked for them again.
- The cleanup job has to know every table that refers to a file, including any added later. It also has
  to be safe against a push that arrives while it deletes (#388).

## Open

To settle before deletion is turned on ([#388](https://github.com/seandavi/bioc-infrastructure/issues/388)), added 2026-12-28:

- **The wording of point 3.** Its reason no longer holds. Since
  [#381](https://github.com/seandavi/bioc-infrastructure/pull/381) (2026-12-25), a platform whose build of the new
  version failed keeps the old binary, and `PACKAGES` lists it, until a newer one passes there. The code keeps that binary as
  long as it is served. Nothing that `PACKAGES` lists may ever become due.
- **Closed versions.** Points 1 and 2 start the 90 days for every file that was never published. For pushed builds, the
  code does so only when the `deps` rule blocks them. It keeps more than the policy says.

Can wait:

- **A package that moves to another builder.** What starts the clock for its former builder's last build.
- **`obs/`.** How long it is kept, to be decided with [#347](https://github.com/seandavi/bioc-infrastructure/issues/347).
- **Check output.** Whether it needs to be kept forever: it grows by about 0.35 GB a day before compression,
  and is stored gzipped since [#389](https://github.com/seandavi/bioc-infrastructure/pull/389).
- **Rebuilds of the same version.** [#453](https://github.com/seandavi/bioc-infrastructure/issues/453) proposes to keep the
  files of extra rebuilds for about a week. That would be a later amendment. Until then the 90 days apply.

## Revisions

- 2026-12-23: first draft.
- 2026-12-23: six points moved from Open into the decision, as proposals. Whether check output is kept forever
  is now open.
- 2026-12-28: accepted by the maintainer, with the six points of 2026-12-23
  ([#385](https://github.com/seandavi/bioc-infrastructure/issues/385)). Three items added under Open: point 3's reason, closed
  versions, and rebuilds of the same version. The policy itself is unchanged.
