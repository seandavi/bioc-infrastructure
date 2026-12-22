# 0020 — Bytes bypass the Worker; one ingest path; provenance per producer

- **Status:** Draft, in use. While it is a draft, this ADR is edited in place and each edit is
  dated under [Revisions](#revisions).
- **Date:** 2026-12-16
- **Issues:** [#166](https://github.com/seandavi/bioc-infrastructure/issues/166) (push endpoint,
  presigned uploads), [#289](https://github.com/seandavi/bioc-infrastructure/issues/289) (our own
  builders), [#297](https://github.com/seandavi/bioc-infrastructure/issues/297) (artifacts from
  GitHub Actions), [#322](https://github.com/seandavi/bioc-infrastructure/issues/322) (the
  temporary annotation import)
- **Related:** [ADR 0011](https://seandavi.github.io/bioc-infrastructure/adr/0011-one-propagation-gate-for-every-producer.html)
  (one gate),
  [ADR 0015](https://seandavi.github.io/bioc-infrastructure/adr/0015-the-registry-writes-bytes-a-publisher-writes-projections.html)
  (the registry writes bytes),
  [ADR 0019](https://seandavi.github.io/bioc-infrastructure/adr/0019-workers-builders-and-content-deploy-on-their-own.html)
  (deploys)

## Context

registry-next moves every artifact's bytes inside a Worker request. It downloads the file, hashes
it, reads DESCRIPTION out of the tarball and writes `cas/{sha256}`. That works for the typical
package, and fails for large ones.

The evidence is the 3.25 annotation import on 2026-12-16 (#322). It covered 917 packages, 95 GB in
total, with 11 files over 1 GB and 4 of about 6 GB. Most calls finished in 30 to 90 seconds
because they reused bytes already stored for 3.24. The calls that carried the 6 GB files failed on
the Worker's limits: three timed out after about 10 minutes (error 1102) and four returned 500.
They got through on retry, after about 70 minutes in all. The import worked, but the design does
not hold up for files this size.

Three more producers need to move bytes into the registry: our own builders (#289), the core
team's annotation builds (r-universe cannot build them because of their size), and artifacts
copied from GitHub Actions (#297). Some producers push their bytes. For others, nobody pushes
anything, and the registry has to pull them: legacy files from master, and r-universe artifacts.

GitHub's `schedule` trigger is unreliable at the frequencies we need. The hourly
`registry-next-binary-check` workflow's last twelve scheduled runs came 7 to 22 hours apart
(2026-12-09 to 12-16).

## Decision

### Workers decide; they never carry large bytes

The registry Worker is the control plane. It authenticates producers, records declarations, hands
out presigned URLs, commits verified objects and runs the gate. Moving, hashing and inspecting the
bytes of a large artifact happens outside any Worker, in **the mover**.

### One ingest path, entered two ways

1. **Declare.** A declaration names the package, version, repository, size, sha256 and md5, and
   the source. It reaches the registry in one of two ways:
   - **push:** the producer has the bytes. The registry returns presigned URLs for a staging key,
     multipart for large files, and the producer uploads straight to R2.
   - **pull:** nobody pushes. The declaration carries a source URL (master, a GitHub artifact).
2. **Move and verify.** The mover takes pending declarations from the registry. For a pull it
   streams the bytes from the source into staging, and for a push it reads the staged object. In
   one pass it computes size, sha256 and md5 and extracts DESCRIPTION and the file list.
3. **Commit.** The mover reports back. The registry checks the report against the declaration,
   copies the object to `cas/{sha256}` inside R2, records it and hands the candidate to the gate. A
   mismatch is rejected and the staged object is deleted.

Small artifacts may keep the Worker path while it stays within the Worker's limits. Size alone
must never decide whether an artifact can enter.

### The byte layer is shared; provenance is per producer

Every producer goes through the same integrity checks: declared sizes and hashes, verified before
commit. What a publication must carry beyond the bytes depends on the producer:

| Producer | Provenance it must carry |
|---|---|
| Our builders, the core team's annotation builds (push) | builder identity (OIDC), commit, per-platform verdicts, logs |
| r-universe artifacts (pull) | the r-universe job and commit, as observed today |
| Legacy import from master (pull, temporary) | `origin: bioconductor` and the source URL, nothing more |

The builders' contract stays strict. A legacy file shares the byte path and never weakens that
contract.

### The mover is a command-line tool that GitHub Actions runs

The mover is the `ingest work` command of a small Python client for the registry,
`packages/registry-client`. It uses only the standard library (`hashlib`, streaming `tarfile`,
`urllib`), and its other commands are read-only introspection (`status`, `pkg`, `why`, `job`,
`changes`). It runs in a GitHub Actions workflow. It runs the same way in a container or on a
laptop, so where it runs is a deployment detail. The registry's queue and result routes are the
contract.

### Cloudflare decides when; GitHub runs it

Workflows that have to run promptly are triggered by `workflow_dispatch`, not `schedule`:

- the registry dispatches the mover when it queues a declaration;
- the registry's own cron (every 15 minutes, and punctual) dispatches again when the queue is not
  empty and no run is recent;
- the workflow has a concurrency group, and each run drains the queue until it is empty or a time
  budget runs out.

Daily and weekly checks that tolerate a few hours of slip may stay on `schedule`.

## Consequences

- The size of a file no longer decides whether it can enter the registry.
- The legacy import (#322) becomes a client of the ingest path, and its special route can go.
- The registry needs a GitHub token that can dispatch this repository's workflows.
- The mover adds a queue (`/status` reports its depth and the age of the oldest item) and a
  credential that can write only the registry's bucket.
- Ingest from Actions waits 20 to 60 seconds for a runner to start. That is fine for large files.
  The two-minute target of ADR 0016 relies on small artifacts staying on the Worker path.

## Open

- Whether R2 checks a declared sha256 itself during multipart uploads, which would let the mover
  skip re-reading pushed objects.
- Whether DESCRIPTION is extracted by the mover or declared by the producer and confirmed by the
  mover.
- The size above which an artifact must take the mover path.
- Cloudflare Containers as the mover's runtime, if Actions' start-up time or dependence on GitHub
  becomes a problem.

## Revisions

- 2026-12-16: first draft, after the 3.25 annotation import.
- 2026-12-21: [ADR 0021](https://seandavi.github.io/bioc-infrastructure/adr/0021-builders-push-finished-builds-the-registry-only-listens.html) amends this one. Every
  producer pushes; fetching from r-universe moves into an adapter outside the registry. Files up to
  100 MB are pushed through the Worker.
