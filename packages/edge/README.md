# bioc-edge

Serving `bioconductor.org` from Cloudflare R2 behind a Worker.

[![test](https://github.com/seandavi/bioc-infrastructure/actions/workflows/edge-test.yml/badge.svg)](https://github.com/seandavi/bioc-infrastructure/actions/workflows/edge-test.yml)
[![health](https://github.com/seandavi/bioc-infrastructure/actions/workflows/edge-health.yml/badge.svg)](https://github.com/seandavi/bioc-infrastructure/actions/workflows/edge-health.yml)
![storage](https://img.shields.io/badge/storage-Cloudflare%20R2-F38020)
![runtime](https://img.shields.io/badge/runtime-Workers-F38020)
![BiocManager](https://img.shields.io/badge/BiocManager%3A%3Ainstall()-verified-2EA043)

Serving **bioconductor.org** since 2026-09-28 (the Worker is named `bioc-site`); `bioc-dev.cancerdatasci.org`
is the same Worker on a second hostname, used for PR previews.

---

## Why

Bioconductor's origin runs off an EBS volume, and crawlers exhaust its IOPS. The traffic
that hurts is not page views — it is bots pulling hundred-megabyte lecture videos out of
`/help/course-materials/`, where a single directory holds **711 MB of `.mp4` against 2 MB
of HTML**. Roughly 400:1, from two years of materials alone.

Large immutable files behind a CDN with free egress is what object storage is for. Three
things follow:

- **No disk in the serving path.** Object reads at CDN scale are routine for R2 and fatal
  for one EBS volume.
- **Egress is free**, so the videos stop being expensive as well as slow.
- **Freshness comes from purging, not expiry.** The edge holds content for a year and the
  sync purges exactly the keys that changed — so the cache absorbs the long tail instead
  of re-fetching everything every ten minutes.

## What comes from where

```mermaid
flowchart LR
  subgraph src[Sources]
    W["<b>the upstream docroot host</b><br/>rrsync over SSH<br/>1,351,530 files<br/>447 GB"]
    O["<b>OSN</b><br/>anonymous S3<br/>301,217 objects<br/>4.66 TB"]
  end

  M["<b>local mirror</b><br/>staging on disk"]
  R[("<b>R2</b> · bioc-site<br/>1.65M objects · 5.1 TB<br/><i>private, no public access</i>")]
  K["<b>Worker</b><br/>symlink resolution · redirects<br/>ranges · conditional GETs · cache"]

  subgraph out[Consumers]
    B["browsers"]
    RR["<b>R</b><br/>BiocManager::install()"]
    MI["<b>mirror operators</b><br/>/api/v1/manifest"]
  end

  W -- "rsync delta<br/>hourly" --> M
  M -- "rclone --files-from<br/>+ purge changed URLs" --> R
  O -- "one-time copy<br/>done, verified" --> R
  R --> K
  K --> B
  K --> RR
  K --> MI

  classDef s fill:#eef4ff,stroke:#4a6fa5,color:#12263f
  classDef c fill:#f3fbf4,stroke:#3d8b47,color:#12263f
  classDef m fill:#fff8e8,stroke:#b8860b,color:#12263f
  class W,O s
  class B,RR,MI c
  class M,R,K m
  style src fill:transparent,stroke:#c8d1da,stroke-dasharray:4 3
  style out fill:transparent,stroke:#c8d1da,stroke-dasharray:4 3
```

`the upstream docroot host` is reachable only by `rrsync` — no shell, no sftp — so every sync stages
through a local mirror. That constraint is also why the pull computes the delta itself
rather than asking R2 what changed, which at 1.35M objects would mean a `HEAD` per object
on every run.

## How the sync stays cheap

```mermaid
flowchart LR
  A["rsync<br/><i>size + mtime</i>"] -->|"1.35M → thousands"| B["rclone --checksum<br/><i>MD5 vs R2 ETag</i>"]
  B -->|"thousands → what<br/>actually changed"| C["upload"]
  C --> D["purge exactly<br/>those URLs"]
  classDef n fill:#f6f8fa,stroke:#57606a,color:#12263f
  class A,B,C,D n
```

Two filters, because neither alone is right. rsync is cheap but coarse — it flags any file
whose mtime moved, so a rebuild that rewrote identical bytes looks changed. The checksum
pass is precise but only affordable over a short candidate list. Purging off the second
stage rather than the first is what stops a nightly rebuild from purging the whole zone.

## Object storage has no symlinks

The docroot has **145**, and the load-bearing ones are not the obvious ones.
`packages/release` is two of them; roughly 150 are R-version aliases inside `contrib/`
(`.../contrib/4.7 → 4.6`) — how one build serves two R versions, and the path
`install.packages()` actually walks.

They are never uploaded. The sync publishes `_symlinks.json` and the Worker resolves paths
against it per request, so a release roll is **data, not a deploy**. Getting this wrong
fails quietly: every browse URL keeps working while installs break.

Two entries don't come from master. While a build is served, `packages/release` and
`packages/devel` are that build's `site/<id>/bioc-version` and `site/<id>/bioc-devel-version`,
which it writes from `config.yaml` (`withLiveVersions()` in `worker/src/keys.ts`). So the
package aliases flip with `site/latest`, together with the build's package pages, not when
master's symlinks do. The `checkResults/` and `books/` aliases still come from master.

## Linux binaries come from the registry

For the versions in `worker/src/linux-binaries.json` (3.25), `/packages/<v>/<repo>/bin/linux/`
is not in R2: the Worker proxies it to registry-next, which owns those files
([ADR 0018](https://github.com/seandavi/bioc-infrastructure/blob/main/notes/adr/0018-linux-binaries-live-under-a-distro-arch-r-path-container-names-are-aliases.md)).
BiocManager's container repository, `/packages/<v>/container-binaries/<name>/src/contrib/`, is
an alias row in the same file, rewritten to `bioc/bin/linux/<distro>-<arch>/<R minor>/`. Both
run before the redirect table, so 3.24 and earlier, and names without a row, keep their GCS
redirect. Adding a version or an image name is an edit to that file and a deploy.

## The dev environment

`env.dev` in `worker/wrangler.jsonc` is a second deployment of the same code, `bioc-site-dev`
([ADR 0019](https://github.com/seandavi/bioc-infrastructure/blob/main/notes/adr/0019-workers-builders-and-content-deploy-on-their-own.md)):
builds from its own bucket at the `site/dev` pointer, releases up to 3.22 from `bioc-site`, no
mirror fallback, `noindex`, the checks pages at `/checks/`, and the repository files of 3.23 on
(`src/contrib/`, `bin/`, `VIEWS`) straight from registry-next's bucket by their pointers
(`worker/src/registry.ts`, `worker/src/filestore.ts`). `SITE_ENV=dev` selects that
behaviour (`siteConfig()` in `worker/src/keys.ts`); unset is production. Every bucket's keys are on
the [bucket key contract](https://github.com/seandavi/bioc-infrastructure/blob/main/notes/ops/bucket-keys.md) page.
Deploy with `npx wrangler deploy --env dev` once its bucket exists.

## The API

`/api/v1/manifest/` — a published file list, so anyone can mirror with **no credentials**.

| | |
|---|---|
| `GET /api/v1/manifest/index.json` | versions, symlink map, object counts, generated-at |
| `GET /api/v1/manifest/<version>/<repo>.tsv.gz` | `path` · `size` · `md5`, one object per line |

Ten manifests, covering release (3.23) and devel (3.24) across `bioc`, `data/annotation`,
`data/experiment`, `workflows` and `books`.

## Mirroring

```mermaid
flowchart LR
  I["fetch<br/>index.json"] --> F["fetch repo<br/>manifest"]
  F --> S["rclone :http:<br/>--files-from"]
  S --> L["replay<br/>symlinks"]
  L --> V["verify<br/>size + md5"]
  classDef n fill:#f3fbf4,stroke:#3d8b47,color:#12263f
  class I,F,S,L,V n
```

No credentials, no S3 tokens, no custom client. Full procedure in **[MIRRORS.md](MIRRORS.md)**.

> [!WARNING]
> `packages/release/` is **not a key in the bucket** — the Worker resolves it per request.
> A sync scoped to that prefix lists zero objects, and with `sync` semantics that
> **deletes an operator's entire existing mirror**. Use the manifest, and `copy` rather
> than `sync`. MIRRORS.md leads with this.

## Status

Measured, not projected.

| | |
|---|---|
| R2 | 1,652,759 objects · 5.1 TB · 0 upload errors |
| Docroot | 1,351,530 files · 447 GB |
| OSN archive | 301,217 objects · 4.66 TB · verified, 0 differences |
| Symlink map | 145 entries |
| `BiocManager::install()` | 8/8 against the mirror |
| Cost | ~$80/month, of which the archive is ~$70 |

## Layout

| Path | |
|---|---|
| **[MIGRATION.md](MIGRATION.md)** | The plan, the measurements, and every decision with its reasoning |
| **[MIRRORS.md](MIRRORS.md)** | Runbook for mirror operators |
| `worker/` | The Worker. `node --test worker/test.ts`, no build step |
| `sync.sh` | Mirror → R2 + purge. `RSYNC_SRC=…` for the delta path, `RECONCILE=1` for drift |
| `repair-drift.sh` | Uploads and purges what the weekly reconcile found missing or different |
| `rsync-filter` | **What the mirror includes.** The scope decision, in one file |
| `gen-manifest.sh` | Publishes `/api/v1/manifest/` |
| `cutover-diff.sh` | Diffs bioc-dev against production |
| `test-biocmanager.R` | Acceptance test for the R install path |
| `dev-check.sh` | Checks dev after a deploy: `deploy <sha>` waits for that commit's deploy, `urls` requests the URLs in `dev-check-urls.tsv` |
| `inventory/` | Snapshots of upstream and R2, plus a DuckDB query layer over both |
| `inventory/db.sh` | One command for reconciliation queries — see `inventory/views.sql` |
| `ops-pull.sh` | Moves the ops clone to the tip of `main` once its CI passed |
| `systemd/` | Sync, reconcile, ops-clone and failure-notice units; installed on onclappc02 from the ops clone (see `systemd/README.md`) |

Tests: `./test-itemize.sh`, `./test-cutover-diff.sh`, `node --test worker/test.ts`, and
`cd worker && npm run typecheck`. CI runs all four.

`./test-inventory-views.sh` covers the query layer and is run by hand — it needs `duckdb`,
which is not on the CI runner.

## Not in scope

- **AnnotationHub (10.1 TiB) and ExperimentHub (593 GiB)**, despite sharing the OSN bucket.
  Different service, fetched by their own R packages through a metadata database. See
  [bioc-cloudflare#28](https://github.com/seandavi/bioc-cloudflare/issues/28).
- **Anything dynamic** — search, BiocViews queries, live build reports.

## Note

Findings about the upstream site go to the Bioconductor team first, before being
discussed here: see the `upstream` label in the
[issue tracker](https://github.com/seandavi/bioc-infrastructure/issues?q=label%3Aupstream).

Credentials never live here; `./make-env.sh` pulls them from Secret Manager into a
gitignored `.env`.
