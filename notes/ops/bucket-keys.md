# Bucket key contract

*2026-12-15*

The `bioc-site` Worker answers requests from R2 keys that other jobs write: the site build, the
mirror sync, the checks pages, the download statistics. Those keys are the interface between
builders and the Worker ([ADR 0019](../adr/0019-workers-builders-and-content-deploy-on-their-own.md)).
This page writes both sides down, for each bucket. A change to any key here changes the
producer, the Worker and this page in the same pull request, in the order
expand, migrate, contract (ADR 0019).

## The buckets at a glance

*Checked 2026-12-27.*

| Bucket | What it holds | Who writes it | Who reads it |
|---|---|---|---|
| `bioc-site` | Everything production serves: the mirror of master, the frozen archive, production's site builds, download statistics, control files | the mirror sync, the statistics job and the nightly site data job, on the operations host; the site build CI, in GitHub Actions (and bioc-website's, the fallback builder, for previews); the release-roll Workflow | the production Worker; the dev Worker, for releases up to 3.22 and a few shared keys |
| `bioc-web` | What only dev serves: dev's site builds | the site build CI, with a key for this bucket only | the dev Worker |
| `bioc-registry` | The new registry: package bytes, pointers, repository indexes, documents (the tarballs' own and rendered ones), logs | the registry-next Worker; a scheduled GitHub Actions job, for `history/` | registry-next; the dev Worker. Production gets Linux binaries from it through registry-next, over HTTP |
| `bioc-prop` | The first registry's archive | the first registry's Worker (`packages/registry`) and its scheduled GitHub Actions jobs | the same Worker |
| `bioc-access-logs` | Access logs as Parquet, traffic rollups, a copy of published statistics | the traffic jobs on the operations host | analysis; nothing on the site |

A package file's path to a user:

- **Production:** master → hourly sync → `bioc-site` → Worker.
- **Dev:** a build → registry-next's gate → `bioc-registry` → Worker.

A web page's path to a user:

- **Production:** the `astro` branch → GitHub Actions → `site/<id>/` in `bioc-site`, then the
  `site/latest` pointer → Worker.
- **Dev:** the same, into `bioc-web`, with the `site/dev` pointer.
- **Content pages, in both:** the `astro` branch → Cloudflare Workers Builds →
  [the content Worker](#content-worker) → Worker. The build above answers only if that one does not.

So in production, packages and web pages share a bucket, and the key the site build CI holds for it can
also write and delete packages. Dev keeps them apart.
[#70](https://github.com/seandavi/bioc-infrastructure/issues/70) is about doing the same in production.

## Two deployments, one Worker

The same code in `packages/edge/worker` runs as two Workers. They differ by configuration only:
the `SITE_ENV` variable picks a `SiteConfig` (`src/keys.ts`), and `wrangler.jsonc` picks the
buckets.

| | Production (`bioc-site`) | Dev (`bioc-site-dev`, `wrangler deploy --env dev`) |
|---|---|---|
| Hosts | bioconductor.org, www, next, bioc-dev.cancerdatasci.org | dev.bioconductor.org and its workers.dev address |
| Builders' keys (binding `SITE`) | `bioc-site` | `bioc-web` |
| Mirror and archive (binding `ARCHIVE`) | `bioc-site` | `bioc-site`, read only |
| Registry's repositories (binding `REGISTRY`) | not bound: Linux binaries proxy to registry-next | `bioc-registry`, read only: [package-file pointers](#package-file-pointers) |
| Build pointer | `site/latest` | `site/dev` |
| Content pages (binding `CONTENT`) | the [content Worker](#content-worker) `bioc-content` | `bioc-content-dev` |
| Package pages (binding `PACKAGES`) | the [package Worker](#package-worker) `bioc-packages` | `bioc-packages-dev` |
| Route table when `_routes.json` is absent | nothing routed: the mirror serves | `{"build": "latest", "prefixes": ["/"]}` |
| Mirror fallback | on: any path the build lacks | off: only releases up to 3.22 ([ADR 0017](../adr/0017-releases-up-to-3-22-are-a-closed-frozen-archive.md)) |
| `/checks/` (binding `CHECKS`) | a mirror path like any other | the `bioc-checks` Worker, at the same path |
| Indexing | normal | `X-Robots-Tag: noindex` on every response; `/robots.txt` disallows everything |
| Analytics Engine dataset | `bioc_site_requests_v3` | `bioc_site_dev_requests_v1` |
| Release-roll guard, Logpush | yes | no |

Production binds one bucket as `BUCKET`; `SITE` and `ARCHIVE` both fall back to it. Which binding
a key is read from is decided by the key itself (`inSiteBucket`): `site/` and
`_routes.json` from `SITE`, everything else from `ARCHIVE`.

<a id="content-worker"></a>

## The content Workers

`bioc-content` (production) and `bioc-content-dev` are assets-only Workers that hold the content build
(Astro, `build.format: 'file'`). Cloudflare Workers Builds deploys each from the `astro` branch. The edge
Worker reaches its own through the service binding `CONTENT`.

The **package build**, the full build at `site/<id>/`, owns `/packages/`, `/next/`, `/pagefind/`,
`/help/search`, `/developers/help_wanted`, `/developers/new_packages` and `/sitemap*.xml`.
`/checks/`, the registry's files, download statistics, previews, redirects and `/robots.txt` are
handled as before. `/checkResults/`, `/books/`, `/shields/` and `/_ci/` are in no build, so they are not
asked for. Every other path is asked of `CONTENT` first, ahead of the edge cache
(`contentPath` in `src/keys.ts`):

- `x/index.html` is asked as `x/` and `x.html` as `x`, the forms it answers with 200. The method,
  `If-None-Match` and `If-Modified-Since` are passed on. It ignores `Range`, so the edge Worker cuts the part
  out itself.
- A 200, 206 or 304 is the response, with this Worker's `Cache-Control` and content type rules and
  `x-bioc-build: content`.
- Its redirect from a directory URL without the slash becomes this Worker's 302.
- Anything else, or an error, falls through to the package build. That is still a full build, so a page
  deleted from the content stays visible until the next full build replaces it.
- `/config.yaml` and `/js/versions.js` stay with the package build, so that they name a new release with the
  same build that moves `/packages/release/` and `/packages/devel/`. So do `/bioc-version` and
  `/bioc-devel-version`, whose mirror copies production still serves.

Pinning a build in `_routes.json` does not roll back content pages. For those, deploy an earlier version
of the content Worker, or remove the `CONTENT` binding: the full build in R2 then answers.

Its responses are never put in the edge cache: for about 30 seconds after it deploys, requests get a mix
of the old and new version. A 404 for a path it was asked for is kept at the edge, which costs nothing
because the content Worker is asked first every time, but clients are told not to keep it.

<a id="package-worker"></a>

### The package Workers

`bioc-packages` (production) and `bioc-packages-dev` hold the package build: the full build with the content build's pages removed
([seandavi/bioconductor.org#40](https://github.com/seandavi/bioconductor.org/pull/40)). Production's is
made from the nightly snapshot of bioconductor.org's package data, dev's from registry-next
([#493](https://github.com/seandavi/bioc-infrastructure/issues/493)). Both are built on a merge to `astro`, and every
night by `astro.yml`. Through the binding `PACKAGES`, it is asked for the package build's directories above in the same way, after `CONTENT`
(`packagePath` in `src/keys.ts`), and answers with `x-bioc-build: packages`:

- Under `/packages/` it is asked only for the version and repository indexes, `BiocViews.html` and the landing
  pages, never for package files, vignettes or a release up to 3.22.
- Which versions are release and devel, `/config.yaml`, `/js/versions.js`, the version files and the sitemaps stay
  with the build in R2, so they change together at a release.
- So do the short addresses, `/packages/<name>`: a new package's works once the build in R2 has its page too.
- `/_astro/` is in both builds: a file `CONTENT` lacks is asked of `PACKAGES`.
- Anything else falls through to the build in R2. Removing the binding is the way back.

`bioc-web` is a working name. The bucket name appears in one place in code, the `env.dev`
block of `packages/edge/worker/wrangler.jsonc`. It was created on 2026-12-15.

## `bioc-web`: the dev bucket

| Key | Written by | What the Worker does with it |
|---|---|---|
| `site/<id>/…` | the site build CI (`astro` branch of seandavi/bioconductor.org), once per build | Serves it. A URL path maps to `site/<id>/<path>.html`, then `site/<id>/<path>/index.html` (Astro `build.format: 'file'`); a path with an extension maps to itself. A build prefix is never rewritten. |
| `site/<id>/bioc-version`, `site/<id>/bioc-devel-version` | the same build | `/packages/release/` and `/packages/devel/` point at these versions. Served at `/bioc-version` and `/bioc-devel-version` as `text/plain`; production serves the mirror's copies there instead. |
| `site/dev` | the site build CI, after every key of the build is written | Text: one build id; surrounding whitespace is ignored. The build that `"build": "latest"` serves. Read at most once a minute per isolate. |
| `_routes.json` | the maintainer, to pin a build | Optional. `{"build": "<id>", "prefixes": ["/"]}` pins a build, the rollback. `"build": "latest"` follows `site/dev`. Read at most once a minute per isolate. |

Nothing else in this bucket is read. A request that the content Worker does not answer and that matches no build key, is not an archived
release and is not a registry repository file (from `bioc-registry`, below) is a 404 that can be
seen
([ADR 0016](../adr/0016-the-standalone-site-is-the-astro-branch-fed-by-the-registry.md)).

## `bioc-site`: production's bucket, and the archive

| Key | Written by | Production reads | Dev reads |
|---|---|---|---|
| Mirror keys: the URL path without its leading `/` (`packages/…`, `checkResults/…`, `books/…`, `help/…`) | `sync.sh` on the operations host, hourly, from master's docroot | any path the build lacks | only `packages/<v>/…` and `checkResults/<v>/…` with `<v>` up to 3.22 |
| `archive.bioconductor.org/packages/<v>/…` | a one-time copy of the OSN archive | for versions that aren't release or devel | for `<v>` up to 3.22 |
| `_symlinks.json` | `sync.sh` | the symlink map (release and devel aliases, R-version aliases in `contrib/`) | the same |
| `packages/stats/…`, with the numbers for all visitors in `packages/stats/all-visitors/` | bioc-traffic, daily | `/packages/stats/` | the same, until bioc-traffic also writes to the dev bucket |
| `help/404/index.html` (`NOT_FOUND_KEY`) | `sync.sh` | the body of every 404 | the same |
| `site/<id>/…`, `site/latest` | the site build CI | the build, at the `site/latest` pointer | no |
| `_routes.json` | the maintainer; today `{"build": "latest", "prefixes": ["/"]}` | the route table | no |
| `preview/pr-<n>/…` | the site build CI, per pull request | `/_pr/<n>/` on the preview host | no |
| `_ci/site-data.tar.zst` | bioc-website's pipeline, nightly | served as a mirror key | no |
| `_ops/release-roll/…` | the release-roll Workflow ([ADR 0007](../adr/0007-cloudflare-workflows-for-the-release-roll-guard.md)) | written, not served | no |

The mirror keys are the live mirror: `sync.sh` keeps them in step with master, and production
falls back to them only while master exists. Releases up to 3.22 are frozen in place, under the same
keys: since 2026-12-28 the sync leaves them out, and bucket locks refuse to overwrite or delete them
(`packages/edge/archive-locks.json`,
[runbook](operations.md#frozen-archive)). Both Workers read them there.

<a id="package-file-pointers"></a>

## Package-file pointers in `bioc-registry`

registry-next ([`packages/registry-next`](https://github.com/seandavi/bioc-infrastructure/tree/main/packages/registry-next))
owns the `bioc-registry` bucket. It stores every artifact's bytes once, at `cas/{sha256}`, and
writes, for each package file it serves, a **pointer** that maps the file's public path to its
bytes. A reader can serve a repository's files with no index to parse and no database.

| Key | Written by | What a reader does with it |
|---|---|---|
| `pkg/{bioc_version}/{repo}/{path}` | registry-next, when it rewrites the repository (`materialize`) | The pointer of the file served at `/packages/{bioc_version}/{repo}/{path}`. An empty object; its custom metadata says which bytes to serve and how (below). |
| `cas/{sha256}` | registry-next, when an artifact enters the store, or an archived release's `VIEWS` file is imported | The bytes. Never changes once written; `etag` is its md5. |
| `packages/{bioc_version}/{repo}/…` index files: `src/contrib/` and each binary directory's `PACKAGES`, `PACKAGES.gz`, `PACKAGES.rds`; `VIEWS`; `index.json`; `checks.json` | the same rewrite, after the new pointers; the rules below say when stale ones are deleted | Served as stored. Rewritten in place, so never immutable. |
| `pkg/candidates/{bioc_version}/{path}`, `candidates/{bioc_version}/…` index files | registry-next, when the [candidates](https://github.com/seandavi/bioc-infrastructure/blob/main/packages/registry-next/README.md#candidates) change | The same two kinds of key for `/candidates/{bioc_version}/{path}`, which only build jobs use. No `Archive/`, `VIEWS`, `index.json` or `checks.json`; never immutable; pointers are not deleted. |
| `packages/versions.json` | registry-next, when `config.yaml` changes | `{release, devel, versions}`: which numbered version `release` and `devel` stand for. |

`{bioc_version}` is always a number (`3.24`); `release` and `devel` are resolved through
`packages/versions.json`. `{repo}` is `bioc`, `data/annotation`, `data/experiment`, `workflows`
or `books`. `{path}` is one of:

- `src/contrib/{package}_{version}.tar.gz`, a current source;
- `bin/windows/contrib/{r}/{file}`, `bin/macosx/{dir}/contrib/{r}/{file}` and
  `bin/linux/{distro}-{arch}/{r}/src/contrib/{file}`, a current binary in each directory it lands
  in, whether its `PACKAGES` lists it or not (a Linux binary waiting for its load check,
  [ADR 0018](../adr/0018-linux-binaries-live-under-a-distro-arch-r-path-container-names-are-aliases.md));
- `src/contrib/Archive/{package}/{package}_{version}.tar.gz`, a superseded source, only under the
  repository the package is at home in: that of its current publication, else of its newest.

Custom metadata, all strings:

| Field | Value |
|---|---|
| `sha256` | 64 lowercase hex digits: the bytes are `cas/{sha256}` |
| `size` | the file's length in bytes, decimal, so a reader answers `Range` without reading `cas/` first |
| `origin` | the publication's origin: `r-universe`, `bioconductor` for a copy from bioconductor.org, or the id of a builder of ours (`bioc-package-builder`) |
| `immutable` | `"true"` when the bytes at this numbered-version path never change; `"false"` for a copy from bioconductor.org, which a build of the same version replaces under the same name. A `release`/`devel` path is never immutable: it moves on a roll. |

A pointer whose `sha256` or `size` is not well formed is no file. Fields may be added; none will
be renamed.

The rules a reader may rely on:

- A rewrite writes a repository's new pointers before its index files. When it deletes the pointers
  of files it no longer serves depends on the registry-next that is deployed:
  - **Until the registry-next deploy that contains both
    [#368](https://github.com/seandavi/bioc-infrastructure/issues/368) and
    [#369](https://github.com/seandavi/bioc-infrastructure/issues/369)**, it deletes them before it
    writes the index files. The old index files can name a file whose pointer is gone until the
    rewrite replaces them or, if it stops partway, until a later rewrite does.
  - **From that deploy on**, it deletes them last, after the index files. As long as a repository's
    rewrites do not overlap, no pointer is deleted before the indexes that replace the ones naming
    its file are written, even when a rewrite stops partway.
- Until that same deploy, nothing stops two rewrites of a repository from overlapping. One can then
  delete a pointer that the other's indexes need, and `pending` can say 0. The next rewrite of the
  repository that overlaps no other puts it back, budget permitting. From that deploy on, only one step
  of registry-next's cron rewrites repositories, one tick at a time, so a change can take until the
  next tick to show, as a rule 15 minutes. One case is left: a request to R2 of a tick that died can land after
  the next one has written. What it makes wrong stays so until the repository is next written, at the latest when its
  turn comes after the next daily refresh that succeeds.
- An index can name a file that has no pointer yet, or whose pointer still names the bytes it
  replaced: a rewrite changes at most a budget of pointers, and writes the index files even when that
  ran out. Later rewrites write the rest. This can happen to a new publication after the backfill
  too; [#330](https://github.com/seandavi/bioc-infrastructure/issues/330) decides whether the indexes
  should wait.
- A pointer changes only when its file does (a new build, or a seed replaced); the bytes it names
  never do.
- **Until the backfill is done**, a file can still lack a pointer: registry-next writes at most a
  budget of pointers per call, and its own serving resolves a file without one from `index.json`.
  `/status`'s `pointers` shows what is pending, per version and repository; when all are 0,
  [#330](https://github.com/seandavi/bioc-infrastructure/issues/330) removes that fallback and a
  missing pointer means 404.

`packages/registry-next/src/pointer-contract.json` is the fixture: the pointers registry-next
writes for a small repository, which its tests check it writes. A reader's tests read a copy.

### Read by the dev Worker

The dev Worker (`SiteConfig.registry`) binds `bioc-registry` read only as `REGISTRY` and serves
`/packages/{v}/{repo}/src/contrib/…`, `…/bin/…` and `…/VIEWS` from it, ahead of the Linux-binary
proxy and the container-binaries aliases (which it rewrites first). It does so for every `{v}` in
`packages/versions.json`'s `versions` after the frozen archive (3.23 on), `release` and `devel`
resolved through the same file. `PACKAGES`, `PACKAGES.gz`, `PACKAGES.rds` and `VIEWS` are served
as stored (`etag`, 304, five minutes of cache). Any other file is resolved by its pointer
(`worker/src/filestore.ts`, the only code there that reads `pkg/` or `cas/`) and streamed from
`cas/{sha256}`:

- `etag` is `"{sha256}"`, so a revalidation is a 304 from the pointer alone; `HEAD` reads only
  the pointer too.
- One well-formed byte `Range` is a 206 (the pointer's `size` bounds it), an unsatisfiable one a
  416; anything else gets the whole file.
- An `immutable` file at a numbered version's path gets a year's `immutable` cache header and is
  kept in the edge cache under its path; other files get five minutes and are not.
- No pointer and no index file is the site's 404.

Production binds nothing of this bucket and keeps proxying Linux binaries to registry-next.

<a id="package-documents"></a>

## Package documents in `bioc-registry`

registry-next copies the documents of every source tarball it publishes out of the tarball, unchanged:

| Key | Holds |
|---|---|
| `docs/{sha256}/{path}` | one file of the source tarball `cas/{sha256}`, at its path inside the package: everything under `inst/doc/`; `NEWS*`, `README*`, `INSTALL*`, `LICENSE*`, `LICENCE*` and `CITATION` at the top; `inst/NEWS*`, `inst/CITATION`, `build/vignette.rds`. `Content-Type` is set. A file over 20 MB is left out. |

What has to be rendered from the package is apart from them, so that a file of the tarball and a rendered one never share a name
([#353](https://github.com/seandavi/bioc-infrastructure/issues/353)):

| Key | Holds |
|---|---|
| `rendered/{sha256}/manual.pdf` | the reference manual, by `R CMD Rd2pdf` |
| `rendered/{sha256}/citation.html` | the citation, the HTML fragment that a package page includes: only `p em strong b i a br code sup sub`, with no attribute but an `http(s)` `href` on `a` |
| `rendered/{sha256}/NEWS` | NEWS as plain text, from `NEWS.Rd`, `NEWS.md` or `NEWS` |

registry-next writes one when its render workflow, which runs at most once an hour, sends it. So it comes some time after the package is published, and any
of the three can be missing: not rendered yet, failed, or a package without NEWS. `GET https://registry.bioconductor.org/api/v1/packages/{v}/{package}` says which, and why, in `rendered`.
Custom metadata `renderer` is the version of the renderer that made it. A newer one replaces the object under the same key, so these are never immutable. Nothing deletes them.

They are all found by the tarball's `sha256`, which a [source pointer](#package-file-pointers) has. They
are kept as long as the tarball.

The dev Worker serves them where bioconductor.org has them, for the same versions as the repositories
(`worker/src/docs.ts`). It finds the tarball by listing `pkg/{v}/{repo}/src/contrib/{package}_`.

| Path under `/packages/{v}/{repo}/` | From, the first that exists |
|---|---|
| `vignettes/{package}/inst/doc/{file}` | `inst/doc/{file}` |
| `manuals/{package}/man/{package}.pdf` | `rendered/{sha256}/manual.pdf` |
| `citations/{package}/citation.html` | `rendered/{sha256}/citation.html` |
| `news/{package}/NEWS` | `rendered/{sha256}/NEWS`, then `NEWS.md`, `inst/NEWS.md`, `NEWS`, `inst/NEWS` |
| `readmes/{package}/README` | `README`, `README.md`, `README.org` |
| `install/{package}/INSTALL` | `INSTALL`, `INSTALL.md` |
| `licenses/{package}/LICENSE` | `LICENSE`, `LICENSE.md`, `LICENCE` |

Vignettes, manuals and citations are sent under their own type, the rest as plain text. From a vignette's HTML the Worker removes scripts loaded from
`r-universe.dev` (which start r-universe's analytics,
[#355](https://github.com/seandavi/bioc-infrastructure/issues/355)), `plausible.io` and `polyfill.io`.

A rendered document is sent with `X-Content-Type-Options: nosniff`, and the citation also with
`Content-Security-Policy: default-src 'none'; sandbox`, because its text is the package's. One that is missing is a 404. Production does
not read these keys: it serves master's documents.

<a id="captured-output"></a>

## Captured build output in `bioc-registry`

What each build job wrote, kept because GitHub deletes it. Written once, never changed, and read over HTTP
(`https://registry.bioconductor.org/logs/{job}`, `/checks/{job}`, `/builds/{job}`), not from the bucket.

| Key | Holds |
|---|---|
| `logs/{source}/{job}.txt` | the GitHub Actions log |
| `checks/{source}/{job}.json` | the check output, a JSON object of file name to text |
| `builds/{source}/{job}.json` | the build environment read from the log: image, repositories, dependency versions |

`{job}` is the GitHub Actions job id. `{source}` is the r-universe universe that ran the job (`bioc`,
`bioc-release`), whose output registry-next copies from GitHub, or the id of the builder that pushed it with its
build (`bioc-package-builder`,
[#384](https://github.com/seandavi/bioc-infrastructure/issues/384)). Logs and check output are gzipped,
with `Content-Encoding: gzip` in the object's metadata; those from before
[#182](https://github.com/seandavi/bioc-infrastructure/issues/182) are plain.

## Checked by

- `packages/edge/worker/test.ts`: the key mapping for both configurations, and that the
  production configuration maps a fixed set of paths to the same keys as before the dev
  configuration existed.
- `packages/checks/check-base.sh`, run by `build.sh`: no link in a `/checks/` build escapes
  `/checks/`.
- `packages/registry-next/src/filestore.test.ts`: registry-next writes exactly the pointers of
  `src/pointer-contract.json`.
- `packages/edge/worker/test.ts`: the dev Worker serves every pointer of its copy,
  `worker/pointer-contract.json`, with the cache rule its metadata gives; `./check-seams.sh`
  fails when the two copies differ.
