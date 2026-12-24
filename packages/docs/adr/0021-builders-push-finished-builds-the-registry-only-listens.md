# 0021 — Builders push finished builds; the registry only listens

- **Status:** Draft, in use. While it is a draft, this ADR is edited in place and each edit is
  dated under [Revisions](#revisions).
- **Date:** 2026-12-21
- **Issues:** [#357](https://github.com/seandavi/bioc-infrastructure/issues/357) (our own builds),
  [#166](https://github.com/seandavi/bioc-infrastructure/issues/166) (push endpoint),
  [#288](https://github.com/seandavi/bioc-infrastructure/issues/288) (build record v2),
  [#297](https://github.com/seandavi/bioc-infrastructure/issues/297) (builds from GitHub Actions)
- **Amends:** [ADR 0010](https://seandavi.github.io/bioc-infrastructure/adr/0010-two-new-repos-for-the-build-system-and-the-manifest-name.html)
  (the dispatcher moves out of the registry),
  [ADR 0018](https://seandavi.github.io/bioc-infrastructure/adr/0018-linux-binaries-live-under-a-distro-arch-r-path-container-names-are-aliases.html)
  (whose Linux binaries, for an assigned package) and
  [ADR 0020](https://seandavi.github.io/bioc-infrastructure/adr/0020-bytes-bypass-the-worker-one-ingest-path-provenance-per-producer.html)
  (producers push; pulling moves into adapters)

How it all works, with diagrams: [How packages are built and delivered](https://seandavi.github.io/bioc-infrastructure/build-system/index.html).

## Context

The registry finds builds itself. It polls r-universe, reads GitHub Actions runs, and copies logs
before GitHub deletes them. So it holds code and credentials for each builder's conventions, and a
change at r-universe can break it.

We also want to build some packages ourselves (#357). That needs something to decide what to build,
and ADR 0010 put that dispatcher in the registry. Then one service would decide both what to build
and what users may install.

## Decision

### Two systems, one crossing

| | Build system | Registry |
|---|---|---|
| Question it answers | What should be built? | What may users install? |
| Remembers | Its own attempts | What it accepted and published |
| Responsible for | Noticing commits, building, delivering until it has a receipt | Checking identity and files, the gate, publishing |

What crosses is a finished build: [build record v2](https://seandavi.github.io/bioc-infrastructure/build-record.html)
(#288) and the files it names. The registry answers with a receipt. It does not know that a scheduler
exists, and the scheduler never asks it what to build. If either is down, the other keeps working.

### The push

Two routes, both safe to repeat:

1. `POST /v1/builds` with the record. The registry checks who is calling, stores the record, and
   answers with a build `id`, a `status` and `missing`: the sha256 of each file it does not have.
2. `PUT /v1/builds/{id}/files/{sha256}` for each missing file. Only files the record names are
   taken, and R2 refuses bytes that do not match the sha256.

The builder then repeats the first call. With nothing missing, the build is `stored` and the answer
is the **receipt**. Pushing a stored build again returns the same receipt. A different record for
the same run attempt is refused with 409. `GET /v1/builds/{id}` is public.

A receipt means stored, not published. The gate
([ADR 0011](https://seandavi.github.io/bioc-infrastructure/adr/0011-one-propagation-gate-for-every-producer.html))
decides separately, and its reasons stay public.

Files go through the Worker up to 100 MB. Larger ones need the presigned uploads and the mover of
ADR 0020, which are not built yet; until then such a build is refused with that reason.

### Identity

A builder on GitHub sends its Actions OIDC token, so it stores no secret. The registry verifies the
signature against GitHub's published keys and checks the issuer, audience, expiry, repository,
workflow file and branch against its allowlist. The token's run id and attempt must be the
record's, so a token can only push its own run.

The push runs in its own job. Jobs that run package code never get permission to request the token.

A build counts for publishing only if its builder is trusted to publish and is the one assigned to
that package, in that Bioconductor version. Every other build is kept as a report. A package has one
producer at a time: while it is assigned to a builder of ours, r-universe's builds of it are recorded
and publish nothing.

The token says which run delivered a build, not that what the build says is true. Check verdicts are
the package job's own claim, as on r-universe: that job runs the package's code, which can write any
result. A package can misreport itself, but it must not be able to affect another package. And what is
missing or unknown is never read as good: a build without a verdict or an R version from every job it must
have is not published.

So before publishing, the registry checks for itself what it can: that the commit is the branch's head
on git.bioconductor.org at that moment, that the source tarball is that package and version, and that
each binary is a built package of the same name, version, platform and R line. A record that does not
say what it must (whether platforms were skipped, for one) is not published. The build's page says which rule
stopped it.

A binary that failed, or is not what it should be, is left out, and the source still published. For an
assigned package the Linux binaries are to be the builder's own, from r-universe's workflow and image, in
the layout and with the load check of
[ADR 0018](https://seandavi.github.io/bioc-infrastructure/adr/0018-linux-binaries-live-under-a-distro-arch-r-path-container-names-are-aliases.html),
which takes them from r-universe. Until that check runs each package apart from the others, they are not
published. Those built in the container image stay evidence.

### The scheduler

It lives with the build workflow, as a Cloudflare Worker with one Durable Object. The object holds
the scheduler's state in its own SQLite storage, wakes itself by alarm, and handles one event at a
time, so two triggers cannot start the same build twice. It also streams live state to the builder
dashboard. Its GitHub credential can start workflows in the builder's repository and nothing else.

It builds when the commit wanted differs from the commit last tried:

- **Bioconductor's commit feeds** every few minutes, for speed;
- **a sweep of every branch head** on git.bioconductor.org every few hours, for correctness;
- **a setting we change on purpose**, for a new R version or container image;
- **a person**, at any time.

There are no automatic retries: a failed build waits for a new commit, a changed setting or a person,
until [#365](https://github.com/seandavi/bioc-infrastructure/issues/365) defines which failures a
retry can fix.
A finished build without a receipt is reported as undelivered.

### r-universe becomes an adapter

An adapter watches r-universe, turns its builds into records and pushes them like any builder. The
registry's polling, observing and log capture move into it. This happens last, beside the current
code until the results match.

## Consequences

- The registry no longer reads builders' GitHub Actions runs. That way in had no identity check: a
  package's job could upload a false record and have it stored before the real push. The registry
  loses its r-universe code, log capture included, once the adapter is in place.
- A registry that only listens cannot tell "no commits" from "the builder died". The health check
  has to compare what should be published with what is.
- The registry trusts the adapter's account of r-universe's builds. Each record links to the
  original run so that it can be checked.
- Leaf packages, which no other Bioconductor package depends on, can move first: their
  dependencies still come from r-universe. Moving core packages needs a repository of the latest
  good builds, on the build side.

## Open

- Where the assignment of packages to builders lives. The manifest is the natural place; the trial
  uses a list in the registry's code, empty for now.
- The adapter's credential, since a Worker has no Actions token.
- Pushing logs and check output with the build, in place of capture.

## Revisions

- 2026-12-21: first draft.
- 2026-12-21: the scheduler's state is in a Durable Object, not D1.
- 2026-12-21: no automatic retries until #365 defines failure categories; the first draft had one
  after an infrastructure failure.
- 2026-12-21: what the registry checks before it publishes, one producer per package and version, and
  whose Linux binaries an assigned package has: none, until the load check runs packages apart.
- 2026-12-21: check verdicts are the package job's own claim; the registry's pull of builders' GitHub
  Actions runs is removed.
- 2026-12-22: link to the page that explains the system.
- 2026-12-23: link to the page that describes build record v2.
