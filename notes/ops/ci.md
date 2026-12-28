# CI & Scheduled Jobs

Every GitHub Actions workflow in the public bioc repos, what it tests, how they relate, and whether it is green right now

One page for the question "what is red, and does it matter?" Status badges are
live. The table under [Workflows](#workflows) is generated at site build by
[`ci-inventory.py`](ci-inventory.py)
from the GitHub API, so it matches the workflows in each repo; the
description column is each workflow's leading comment block, so a workflow with
no header comment shows only its name. Everything else on this page is
hand-written.

## How the new-system workflows relate

```mermaid
flowchart LR
  subgraph RU[r-universe, upstream, no badges here]
    G[git.bioconductor.org<br/>maintainer push] --> CR[control-room<br/>hourly cron 25 * * * *]
    CR --> SY[sync<br/>bioc · bioc-release monorepos]
    SY --> BU[workflows/build.yml<br/>build + check]
    BU --> API[r-universe API<br/>bioc · bioc-release]
  end
  API -- poll every 15 min --> OB[(observations<br/>R2 obs/…)]
  OB --> GT{evaluate<br/>the gate}
  GT --> R[(propagated index<br/>/repo)]
  R --> F[freshness<br/>serves?]
  API --> RN[(registry-next<br/>/packages)]
  RN --> I[registry-next / install<br/>installs?]
  subgraph X[Experimental: standalone build path]
    M[bioc-manifest<br/>validate]
    D[bioc-build<br/>dispatch, manual → build-package → build.yml]
  end
  M -. read by .-> D
  D -. attested tarballs .-> P[publish] -.-> GT
  BO[bioconductor.org astro<br/>astro.yml · sync.yml] -- static site --> R2[(R2)]
  W[bioc-website<br/>site.yml, fallback] -. package-data snapshot .-> BO
  S[systemd bioc-sync<br/>master.bioconductor.org → R2<br/>+ purge, manifest] --> R2
  R2 --> E[bioc-edge worker]
  E --> H[health] & PA[parity<br/>vs master] & L[bioc-website<br/>links]
```

The r-universe components are not ours and have no badge on this page. A
stalled r-universe shows up here as **freshness** red on "latest observation
under 36 hours", since the registry polls its API and nothing else changes when
r-universe stops. bioc-build's `build.yml` is a pinned verbatim copy of
r-universe's, so the two build boxes run the same engine. bioc-manifest does not trigger bioc-build: bioc-build's
`dispatch.yml` is `workflow_dispatch` only, and its schedule is deferred until
the registry publisher is proven.

This diagram shows the new-system checks, not the production publishing path.
bioconductor.org's packages are still built by BBS (source tarballs) and mostly
r-universe (binaries), and reach R2 through the hourly `bioc-sync` from
master.bioconductor.org. The registry path above publishes only at the
registry's own host; switching to it is the
[registry switch](../plans/registry-switch.md) plan. The production path is on
[how bioconductor.org works](how-it-works.md#publishing).

Reading a red badge:

- **publish** red: the bioc-build → registry ingest broke. Experimental path; software packages from r-universe are unaffected.
- **freshness** red, publish green: the Worker is down, the observer stalled, or the served index is inconsistent (the #34 invariant).
- **registry-next / install** red: in the new registry's repositories, a package that passed the gate for Windows or macOS has no binary there, `PACKAGES` leaves out a file that `index.json` lists, or a package does not install or load: from source in r-universe's build image, or as a binary on Windows or macOS. The run summary names the package. It reads registry-next, which **freshness** does not watch.
- **health** or **parity** red: the served site, not the data plane. Health probes bioconductor.org (since 2026-09-29). Parity compares bioconductor.org with master.bioconductor.org path by path; the known differences are tracked in bioc-edge [#43](https://github.com/seandavi/bioc-edge/issues/43) to [#46](https://github.com/seandavi/bioc-edge/issues/46).
- **health / freshness** red: the mirror manifest, the site data snapshot or the download stats on bioconductor.org are too old, undated or unreachable; the run summary says which. When the host below or its timers stop, the manifest is too old first, after 12 hours, then the snapshot after 36, then the statistics after 60. The manifest staying recent while another is old means that one's own job stopped.
- **edge / dev check** red: dev.bioconductor.org only, never production. In the `deploy` job, the dev deploy of a merge that changed the Worker failed, or was not seen to finish within 15 minutes, and dev was not checked. In the `check` job, a known URL answered wrongly or a package did not install. It can also be green without a check: when GitHub's API could not be read to tell whether dev was deployed, `check` is skipped and the run summary says "Not verified".
- **links** red: link rot on the served site, a content problem.

## Scheduled jobs outside GitHub Actions

The systemd `--user` timers on onclappc02, following the platform
[scheduling convention](https://github.com/seandavi/monode/blob/main/infrastructure/SCHEDULING.md).
All of them run on that one host, from operations clones of `main`, not development
checkouts: `/data/davsean/bioc-ops/bioc-infrastructure` for the edge and traffic units, and a dedicated clone of
bioc-website for `bioc-site-refresh` and `bioc-site-packages` ([#43](https://github.com/seandavi/bioc-infrastructure/issues/43), ADR 0014).
There is no live status column: these alert on failure only (a GitHub issue
or an ntfy push), from the host itself. If the host is down, **health / freshness** in GitHub
Actions goes red once what `bioc-sync`, `bioc-site-packages` and `bioc-download-stats` publish
is too old. The other units have no such check.

| Unit | Repo | Cadence | What it does | On failure |
|---|---|---|---|---|
| [`bioc-sync`](https://github.com/seandavi/bioc-infrastructure/blob/main/packages/edge/systemd/bioc-sync.service) | bioc-edge | hourly | rsync from master.bioconductor.org to the local mirror, upload changes to R2, purge them from the edge cache, regenerate the mirror manifest | GitHub issue |
| [`bioc-ops-pull`](https://github.com/seandavi/bioc-infrastructure/blob/main/packages/edge/systemd/bioc-ops-pull.service) | bioc-infrastructure | every 20 min | Move the operations clone to the tip of `main`, once its CI passed | GitHub issue |
| [`bioc-site-packages`](https://github.com/seandavi/bioc-website/blob/main/ops/systemd/bioc-site-packages.service) | bioc-website | daily, 06:00 UTC (up to 30 min delay) | Refresh the package data for every version in the site data snapshot (3.23, 3.24 and, since 2026-11-24, 3.25; `ADD_RELEASE=<v>` adds one), upload it, and dispatch both site builds: `astro.yml` on seandavi/bioconductor.org, which serves production, and bioc-website's fallback `site.yml` | GitHub issue |
| [`bioc-site-refresh`](https://github.com/seandavi/bioc-website/blob/main/ops/systemd/bioc-site-refresh.service) | bioc-website | every 20 min | When Bioconductor/bioconductor.org `devel` moves: regenerate prose and assets into the site data snapshot, upload it, dispatch bioc-website's build. Since 2026-11-16 only that fallback build reads this part of the snapshot; production gets `devel` through `sync.yml` on seandavi/bioconductor.org. Keeps replaced snapshots in `/data/davsean/bioc-site-refresh/snapshots` | GitHub issue |
| [`bioc-reconcile`](https://github.com/seandavi/bioc-infrastructure/blob/main/packages/edge/systemd/bioc-reconcile.service) | bioc-edge | weekly, Sun 04:00 | Checksum drift check: does R2 match the local mirror | GitHub issue |
| [`bioc-logpush-check`](https://github.com/seandavi/bioc-infrastructure/blob/main/packages/traffic/systemd/bioc-logpush-check.service) | traffic | daily 07:15 | Alert if yesterday's Logpush access-log delivery to GCS is missing | GitHub issue |
| [`biocintel-refresh`](https://github.com/seandavi/bioc-intelligence/blob/main/systemd/biocintel-refresh.service) | bioc-intelligence | monthly, 1st 06:00 UTC | Enrichment pipeline: extract → link → enrich → marts → publish | ntfy |

Private repos with timers are not listed.

## Workflows

The repos that make up the new system and its platform services, active
workflows only. Dynamic workflows GitHub injects (Pages deploy, Copilot) are
excluded; which repos appear is the `GROUPS` map in the script.

A cron schedule is when GitHub may run a workflow, not when it will. `sync.yml` on
seandavi/bioconductor.org is scheduled `*/30`, but its scheduled runs were 4 to 12 hours apart
(measured 2026-11-24); dispatch it when an edit is waiting
([Building the site](astro-site-build.md#editing-content-where-and-how-long-it-takes)).

The list itself is not kept here, because it goes stale. `ci-inventory.py` writes it, with each workflow's
current badge, to `ci-inventory.md` (ignored by git):

```sh
cd notes/ops && GH_TOKEN=$(gh auth token) python3 ci-inventory.py
```
