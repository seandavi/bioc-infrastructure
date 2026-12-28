# bioc-registry-next

The Bioconductor package registry, replacing the current one ([`packages/registry`](../registry)).
Design and plan: [#213](https://github.com/seandavi/bioc-infrastructure/issues/213); its public
surface: [#301](https://github.com/seandavi/bioc-infrastructure/issues/301).

**Status:** deployed since 2026-11-25, and partly in production. bioconductor.org's edge serves 3.25's
Linux and container binaries from it (#271), so breaking it breaks binary installs in 3.25 devel
containers. The rest of bioconductor.org still reads the current registry, which keeps running and is
not changed by anything here. Nothing here depends on the current registry, and the Worker has no
binding to its bucket ([#233](https://github.com/seandavi/bioc-infrastructure/issues/233)): this one
polls r-universe, keeps its own record of every build job and copies their logs itself.

What differs from the current registry:

- **State is in Postgres** (PlanetScale, through Cloudflare Hyperdrive), not in JSON objects that
  several code paths read, change and write back. A publication is one transaction.
- **R2 holds bytes and published files only**: `cas/{sha256}` for every artifact, the
  repository indexes and a pointer per package file (`pkg/`) written from the database, the r-universe snapshots (`obs/`) and the
  captured build output (`logs/`, `checks/`, `builds/`). Readers still need nothing but HTTP.
- **Publications are keyed by Bioconductor version and package** (`3.24` + `limma`), not by
  r-universe universe name. The repository (`bioc`, `data/experiment`, …) is an attribute of a
  publication and a filter, not part of its identity
  ([#259](https://github.com/seandavi/bioc-infrastructure/issues/259)).
- **Package metadata is read from the source tarball** when it enters the store, so it describes
  the published version whatever a builder reports later.

## Hostnames

One Worker, two names:

| Name | Serves |
|---|---|
| <https://registry.bioconductor.org> | the public data: the landing page, `/docs`, `/openapi.json`, `/status`, `/gate`, `/api/…`, `/raw/…`, `/v1/observations`, `/data/…`; and the builders' routes, `/v1/builds…`. `/admin/*` and `/packages/*` answer 404. |
| <https://bioc-registry-next.seandavi.workers.dev> | everything, including `/admin/*` (maintenance) and `/packages/*`, which the edge reads to serve repository files on bioconductor.org |

Packages are installed from bioconductor.org, never from either name here: one install URL is one
place to pin (#301). `registry.bioconductor.org` is the Worker's custom domain (`wrangler.jsonc`), so
a deploy creates its DNS record and certificate; [Bioconductor/dns](https://github.com/Bioconductor/dns)
lists the name as octoDNS-ignored. The commands below use the workers.dev name.

## Layout

| path | what |
|---|---|
| `src/migrations.ts` | the schema, as append-only migrations, and `migrate()` |
| `src/db.ts` | bindings, the database client, and `retry()` for a [lost connection](#lost-database-connections) |
| `src/index.ts` | the Worker: a Hono app whose routes also generate `/openapi.json` |
| `src/gate.ts` | the propagation gate ([ADR 0011](https://github.com/seandavi/bioc-infrastructure/blob/main/notes/adr/0011-one-propagation-gate-for-every-producer.md)), pure |
| `src/store.ts` | every query, including `publish()`, the one write path for a publication |
| `src/dcf.ts` | `PACKAGES` and `VIEWS` rendered from the current publications, the repository paths and the Linux listing rule, pure |
| `src/metadata.ts` | `packages.json` and `tree.json`, the landing pages' metadata, rendered from the current publications (and the biocViews vocabulary), pure |
| `src/materialize.ts` | writes a repository's files to R2 from the database, only when their bytes changed |
| `src/due.ts` | the cron's step that writes the files of the repositories that are due, and the only one that does ([below](#who-writes-them-and-when)) |
| `src/filestore.ts` | the package-file pointers (`pkg/`): the only code that writes or reads them |
| `src/repo.ts` | serves those files at `/packages/{version}/{repo}/…`; reads R2 only, except the `Archive/` fallback |
| `src/ingest.ts` | bytes into `cas/{sha256}`, and a source tarball's facts and documents out of it |
| `src/poll.ts` | the sweep: r-universe's package records archived to `obs/` and recorded in `observations` when they changed |
| `src/observe.ts` | an r-universe observation turned into publications (`planWave()` is the pure part) and into the build record (`jobRuns()`), and `refresh()` of versions and known names |
| `src/waiting.ts` | r-universe's builds that the gate holds back: which they are, and their files copied meanwhile ([below](#builds-the-gate-holds-back)) |
| `src/candidates.ts` | the newest build of each package from any trusted builder, published or not, as a repository for build jobs, and the failed builds worth another try ([below](#candidates)) |
| `src/unresolvable.ts` | the published packages whose hard dependencies cannot be resolved, checked again when something changed; a report |
| `src/rendered.ts` | the documents rendered from the source packages: what is pending, and what is kept of a result ([below](#rendered-documents)) |
| `src/record.ts` | build record v2, the allowlist of builders, which packages are assigned to which, and how far a record is trusted, pure |
| `src/push.ts` | builds pushed by an allowlisted builder: the record, its files, the receipt, its jobs' logs and check output ([below](#pushing-a-build)) |
| `src/builds.ts` | pushed builds of assigned packages decided and published ([below](#publishing-a-pushed-build)), and the preview of it |
| `src/binaries.ts` | what a stored file of a pushed build really is: bounded reads of its archive, and what is refused in one |
| `src/oidc.ts` | GitHub Actions OIDC tokens verified against GitHub's published keys |
| `src/capture.ts` | job logs, check output and build environments copied from GitHub, draining `capture_queue` |
| `src/retention.ts` | how long stored files and logs are kept: a query per class of what is due ([below](#retention)) |
| `src/cleanup.ts` | the cleanup as a dry run: what is due, reported, and `cas/` compared with the database ([below](#the-dry-run)) |
| `src/admin.ts` | the `/admin/*` routes and the cron |
| `src/dispatch.ts` | this repository's binary check, checks pages and render docs workflows, started by the cron ([below](#workflow-dispatch)) |
| `src/archive.ts` | the metadata of releases 1.8 to 3.22, from their `VIEWS` files ([below](#archived-releases-metadata)) |
| `src/import.ts` | **temporary:** one version's `data/annotation` imported from master.bioconductor.org ([below](#temporary-annotation-import-from-masterbioconductororg)) |
| `scripts/package_changes.py` | **transitional:** `history/package_changes.parquet` rebuilt from `obs/`, daily ([Package history](#package-history-transitional)), and its [catalog](#data-catalog) entry |
| `scripts/sample-catalog.ts` | CI only: the catalog of a small sample bucket, for the `frictionless` validator |
| `scripts/backfill-jobs.py` | one-time: the current registry's job history into `job_runs` and `capture_queue` |
| `scripts/diff-packages-json.py` | the `packages.json` route's output diffed against bioconductor.org's, per field |
| `scripts/render-docs.py`, `scripts/render-docs.Dockerfile` | one source tarball's reference manual, citation and plain-text NEWS, rendered in containers ([below](#rendered-documents)) |
| `scripts/render-docs-pending.py` | that for the source packages that are pending; runs package code, so it has no key and sends nothing |
| `scripts/render-docs-report.py` | checks and cleans what the other made, and sends it, with the key; runs no package code |
| `scripts/install-canary.R` | the daily check that what the repositories list installs and loads ([below](#install-canary)) |
| `scripts/db-loss.py` | how often the database connection is lost, as a client and as the Worker sees it |
| `src/testproxy.ts` | a TCP proxy that cuts a test's database connections at a given statement |
| `src/testdb.ts` | a fresh database per test file, migrated unless asked not to be |
| `src/*.test.ts` | `node:test` suites; database tests need `DATABASE_URL` |

## API

The OpenAPI document at `/openapi.json` is generated from the route definitions. Public routes
send `access-control-allow-origin: *`. `{bioc_version}` is a number (`3.24`), `release` /
`devel`, or a branch (`RELEASE_3_24`), resolved through the `bioc_versions` table. Readers see
branches, not r-universe universes, which stay inside the poller and the bucket's capture keys. The exceptions
are about r-universe's snapshots themselves: `/v1/observations`, `/raw/obs/`, the package history and `/status`.

| Route | What |
|---|---|
| `GET /` | A landing page: what the registry is, links to the API reference, status and source, and an install example. |
| `GET /docs` | The API reference: `/openapi.json` rendered by Scalar in the browser. |
| `POST /gate` | Read-only, and a simulation of the gate's policy: would candidates with these verdicts propagate, and if not why. It believes the body and looks at no build, so it does not say that a pushed build is eligible: `GET /v1/builds/{id}` does. Body `{bioc_version, repo, candidates, config?}`; candidates are checked against the version's publications in every repository, as `publish()` checks them, so a downgrade across a move is refused; same decision and response shape as the current registry's `/gate`, and `simulation: true`. A candidate's `origin` is `r-universe` (the default) or a builder's id; for a package [assigned](#publishing-a-pushed-build) to a builder, an `assignment` rule says that only that builder's build propagates. `config.gating_r` defaults to the version's R line; 400 when the version is unknown and none is given, or a candidate's package is not an R package name or appears twice. Every error, here and on `/api`, is `{error}` JSON. |
| `GET /api/v1/packages/{bioc_version}/{package}` | One package: its `repo` (`bioc`, `data/annotation`, `data/experiment`, `workflows` or `books`), current publication, history, latest gate decisions, its `checks.json` entry (so a blocked package says why) and `rendered`: per [rendered document](#rendered-documents) of its source `{doc, status, reason, renderer, bytes, rendered_at}`. 404 if never published, gated or built in that version, and no failed build of it is known to be that version's. |
| `GET /api/v1/changes/{bioc_version}?since=N` | The version's current publications whose revision is above `N` (default 0), in revision order, across every repository: `{revision, since, packages: [{package, repo, version, revision}]}`. Resume from the `revision` it returns. There is no `repo` filter: a consumer keeping per-repository outputs tracks where it last wrote each package, and sees a move as a changed `repo`. See [Revisions](#revisions). 400 for a `since` that is not a non-negative integer. |
| `GET /api/v1/candidates/{bioc_version}` | What build jobs take dependencies from ([below](#candidates)): `{bioc_version, packages: [{package, version, builder, build_id, since}]}`, `build_id` null for r-universe's, `since` null until the repository has the version. |
| `GET /candidates/{bioc_version}/…` | That repository's files: `PACKAGES`, `PACKAGES.gz` and `PACKAGES.rds`, and the package files they name. A minute of cache. |
| `GET /api/v1/rebuilds/{bioc_version}` | Pushed builds that failed and have a new version of a direct dependency since: `{bioc_version, builds: [{package, version, commit, build_id, because: [{package, version, since}]}]}` ([below](#candidates)). |
| `GET /api/v1/unresolvable/{bioc_version}` | The version's current publications whose hard dependencies (`Depends`, `Imports`, `LinkingTo`) cannot be resolved, by the gate's `deps` rule: `{bioc_version, revision, checked_at, packages: [{package, version, origin, needs}]}`, `needs` being the first requirement that is not met. A report: they stay published and listed. `packages` is null, for not known, while the version has no external names ([#286](https://github.com/seandavi/bioc-infrastructure/issues/286)). A package that needs one of these, and nothing else that is missing, is not itself listed. `revision` is the one that was checked, at the cron's last tick after a change. 404 for a version r-universe does not build, or not checked yet. |
| `GET /api/v1/metadata/{bioc_version}/packages.json?repo=` | `packages.json` in the shape bioconductor.org publishes it for the landing pages, rendered from the current publications: one repository's with `repo`, every repository's without. Fields and omissions: [packages.json](#packagesjson). 400 for an unknown `repo`. `scripts/diff-packages-json.py` diffs it against the live file. |
| `GET /api/v1/metadata/{bioc_version}/tree.json` | `tree.json`, the biocViews category hierarchy the package browser draws, in the shape bioconductor.org publishes it, rendered from the version's vocabulary and its current publications. See [tree.json](#treejson). 404 for a version with no vocabulary yet. |
| `GET /api/v1/cas/{sha256}` | One stored object and every publication that references it, as source or binary. |
| `GET /api/v1/jobs/{job}` | One build job by its GitHub Actions job id (r-universe's `_jobs[].job` or `_failure.job.job`): its `job_runs` row with `branch` (`devel` or `RELEASE_x_y`) in place of the universe, `siblings` (each config's newest job for the same package version), `last_pass` (the newest OK/NOTE/WARNING job of the same config before it, or null), `captured` (`{log, check}`: `pending`, `done`, `gone` or null) and `raw` (`{log, check, build}`: the absolute address of each under `/raw/`). The three addresses are always given, and one with nothing stored answers 404: not captured yet or never, a log since expired, a log that names no build environment. A job of a [pushed build](#pushing-a-build) also has its `build_id`; `siblings` and `last_pass` are of the same builder, by when the jobs finished. Five minutes of cache. 404 if never seen; 400 for a `job` that is not digits. |
| `GET /raw/logs/{job}` | One build job's GitHub Actions log, `text/plain`, whoever built it. A job id is unique across GitHub, so the path names the job alone. Sent `Content-Encoding: gzip` to a client whose `Accept-Encoding` takes gzip, when it is stored gzipped (every capture since [#182](https://github.com/seandavi/bioc-infrastructure/issues/182)), and as plain text otherwise, under the same `ETag` made weak (`W/"…"`). 404 `{error}` until captured; 400 for a `job` that is not digits. `/logs/{job}`, `/checks/{job}` and `/builds/{job}`, without `/raw`, are the same three routes and stay. |
| `GET /raw/checks/{job}` | That job's check output (`00check.log`, `00install.out`, test transcripts, …) as JSON keyed by file name. Same rules, gzip included. |
| `GET /raw/builds/{job}` | That job's build environment, `{image, repos, deps}`, read from its log: the image digest or runner and every dependency version installed. Same rules; absent when the log has no install section. |
| `GET /v1/observations?universe=&since=&limit=100` | The [snapshots of r-universe](#observing-r-universe) in the `observations` table, oldest first: `{observations: [{universe, obs_ts, digest, url}], next}`. `digest` is the sha256 of the uncompressed JSON, `url` its address under `/raw/obs/`. Each filter is optional: `universe` is `bioc` or `bioc-release`; `since`, a UTC date or timestamp, takes only later ones. At most `limit` (1..1000), and any others with the last one's `obs_ts`. A full page has `next`, to pass as `since`; it is null otherwise. Only the table is read, so an object under `obs/` that has no row there is not listed. `since` filters by time and is not a change feed: a snapshot gets its time before it is stored and listed, so when two polls overlap the older one can be listed after the newer, and a reader already past its time never gets it. To keep up, ask again from well before the newest one you have, and leave out each `url` you have seen. 400 for a bad parameter. |
| `GET /raw/obs/{universe}/dt={date}/{file}` | One of those snapshots, whole or by one byte range (206; 416 when it starts past the end), as stored: gzip (`application/gzip`, with no `Content-Encoding`) when the name ends in `.gz`, else JSON. 404 `{error}` for a key that is not in the table, whatever the bucket holds: so also for the earlier address of a snapshot that r-universe went back to, which is listed once, at its newest time. Sent `no-store`, so that no cached copy outlives its address. |
| `GET /api/v1/binary-checks/pending?bioc_version=&arch=&image=&limit=100` | For the load checker ([Linux binaries](#linux-binaries)): the compiled Linux binaries (`resolute`, the version's R line, `arch` `x86_64` or `aarch64`) of the version's current publications whose r-universe check is not `ERROR`/`FAIL` and that have no load check for `image` (`<repository>@sha256:<digest>`). `{bioc_version, r_minor, arch, image, binaries: [{package, version, sha256, repo, path}]}`, `path` being where this Worker serves the file; at most `limit` (1..500), each after the pending binaries it depends on (`Depends`, `Imports`, `LinkingTo`), else by name. 400 for a bad parameter, 404 for a version with no R line. |
| `GET /api/v1/rendered/pending?renderer=&bioc_version=&limit=100` | For the workflow that [renders documents](#rendered-documents): the current source packages of devel and then of the release, or of `bioc_version`, with a captured `DESCRIPTION`, that version `renderer` of the renderer (the registry's own by default) or a newer one has not tried for every document. One that was `missed` is left out for a day. `{renderer, sources: [{package, version, bioc_version, repo, sha256, size_bytes, path}]}`, each source once, at most `limit` (1..500). 400 for a bad parameter, 404 for a role no version holds. |
| `POST /v1/builds` | A builder pushes a finished build. `Authorization: Bearer` a GitHub Actions OIDC token; the body is the build record v2. 200 `{id, status: "incomplete"\|"stored", missing: [sha256], outputs_missing: [{job_id, kind: "log"}], trust, reasons, package, version}`, `id` being `<run_id>-<run_attempt>`; `stored` is the receipt, whatever `outputs_missing` lists. Idempotent. 401 for a missing, invalid or expired token; 403 for a caller not on the allowlist or a record of another run; 409 when the run attempt was recorded with a different record; 413 when the record names a file over 100 MB; 422 for a bad record; 503 when GitHub's signing keys or [the database](#lost-database-connections) cannot be reached: send the same again. See [Pushing a build](#pushing-a-build). |
| `PUT /v1/builds/{id}/files/{sha256}` | One file the build's record names, as the body, with its `Content-Length`. Same token. 200 `{sha256, status: "stored"}`, repeated or not. 401, 403 and 503 as above; 404 before the record is pushed; 422 for a file the record does not name, or a length or bytes that do not match it. |
| `PUT /v1/builds/{id}/jobs/{job_id}/log`<br>`PUT /v1/builds/{id}/jobs/{job_id}/check` | What one job of the build wrote, gzipped, with `Content-Type: application/gzip` and its `Content-Length`: its log as plain text, or its check output as a JSON object of file name to text. Same token. 200 `{job_id, kind, status: "stored"}`, repeated or not: once it is stored, sending it again changes nothing. 401, 403 and 503 as above; 404 before the record is pushed; 413 past a [limit](#logs-and-check-output); 422 for a job the record does not name, a wrong header, or a body that is not whole gzip or not such JSON. |
| `GET /v1/builds/{id}` | Public: `{id, status, builder, gh_repo, run_id, run_attempt, package, version, trust, reasons, missing, outputs_missing, received_at, stored_at, publication}`. `publication` is `{outcome, reasons: [{rule, ok, detail}], decided_at}`: whether and why the build was or was not published, `published` meaning that the repository's files are written ([below](#publishing-a-pushed-build)). 404 for a build that was not pushed. |
| `GET /data/datapackage.json` | The [data catalog](#data-catalog): the files under `/data/`, a Data Package 2.0 descriptor. Five minutes of cache. 404 `{error}` until a producer has described its file. |
| `GET /data/history/package_changes.parquet` | **Transitional.** Every change to a package's r-universe record, both universes, one Parquet file; whole or by byte range, CORS-open. 404 until first built. See [Package history](#package-history-transitional). |
| `GET /status` | Is the registry healthy and is the build record keeping up: the cron's last outcome per step, the capture queue, the newest observation per universe and the release and devel versions' coverage, as of the cron's last tick (`status.json` in the bucket; 503 `{error}` before the first). Counts, timestamps and fixed error codes only; a minute of cache. A contract: see [GET /status](#get-status). |
| `POST /admin/migrate` | Applies pending migrations in order: each in a transaction of its own, waiting at most 5 seconds for a table another transaction holds; an `online` one (an index built concurrently, a constraint validated) statement by statement. On a 500, call it again: it goes on from what is applied. Needs `x-maint-key`, as every `/admin` route does. |
| `POST /admin/refresh` | Reads bioconductor.org's `config.yaml` into `bioc_versions`, then the package names CRAN and Bioconductor's other repositories publish into `known_external_deps`, per version r-universe builds. Per version, every source must list packages (or all four Bioconductor ones 404: no names yet); otherwise the previous names are kept. Then each such version's biocViews vocabulary into `biocviews_vocab` ([tree.json](#treejson)), and that of any other version with publications that has none; one that fails or has no terms keeps the previous. Has every repository's files [written again](#who-writes-them-and-when). Returns `{versions, known, vocab, written, due}`, `written` being `versions.json` when it changed. |
| `POST /admin/poll?universe=bioc\|bioc-release` | Fetches the universe's records from r-universe and, when they differ from the newest observation, archives them to `obs/` and records the observation. Returns `{status: "archived"\|"unchanged", digest, key?}`. |
| `POST /admin/observe?universe=bioc\|bioc-release&limit=10` | Brings the database and the store up to date with the newest observation `poll` archived, at most `limit` publications and top-ups per call. Returns `{status, digest, published, topped_up, failed, remaining, touched, due}`. `due`, here and below: the [repositories whose files the cron has still to write](#who-writes-them-and-when), whoever changed them. |
| `POST /admin/capture?logs=50&checks=50&budget=1500` | Copies at most `logs` (0..200) logs and `checks` (0..100) check outputs from GitHub, failed builds' logs first, then soonest to expire, within `budget` (0..9500) subrequests. Returns `{status: "drained"\|"stopped"\|"out_of_subrequests", done, gone, present, touched, due, stopped?, released?}` (`touched`: the `[bioc_version, repo]` pairs whose `checks.json` lists a failed build that the drain gave its version), or `{status: "skipped"}` without `GITHUB_TOKEN`. See [Build record and capture](#build-record-and-capture). |
| `POST /admin/capture-sizes?prefix=logs&pages=20&after=` | One-time: the sizes of captures stored before they were recorded, from listing `logs/`, `checks/` or `builds/`, `pages` (1..100) of 1,000 objects a call. Returns `{listed, updated, unmatched, next}` (`unmatched`: objects no row is about); pass `next` back as `after` until it is null. See [Retention](#retention). |
| `POST /admin/retention-report` | [The dry run](#the-dry-run)'s report of what a cleanup would delete now: `{due: [{class, builder, objects, bytes, unsized}]}`. Kept for `/status`. Deletes nothing. |
| `POST /admin/store-check?pages=20` | Compares `cas/` with `cas_objects`, `pages` (1..100) of 1,000 objects a call, going on where the last call stopped. Returns `{status: "partial"\|"finished", note, listed, orphans, missing}`, the last two `{objects, bytes, examples}` with the first 100 names, all of them candidates to verify again and never a list to delete; a call after `finished` begins anew. Deletes nothing. |
| `POST /admin/import-jobs` | Body `{rows: [...]}`, at most 5,000: `job_runs` rows (`universe`, `job`, `first_obs_ts`, `last_obs_ts` required) with optional `log_captured` and `check_captured`. A known job only widens its first and last `obs_ts`. Captures are queued `done` when captured, `gone` when not and `expires_at` has passed, else `pending`; a `done` capture is never downgraded. Returns `{rows, inserted, updated, capture: {pending, done, gone}}`. For `scripts/backfill-jobs.py`. |
| `POST /admin/binary-checks` | The load checker's results. Body `{image, image_tag, arch, results: [{sha256, ok, detail}]}`, `arch` `x86_64` or `aarch64`, 1 to 500 results, each `sha256` once; a `detail` over 2,000 characters keeps its last 2,000. Upserts `binary_checks` (one row per binary and image). Returns `{recorded, due: ["3.25/bioc"]}`: every repository whose current publications hold one of those binaries, which the [cron](#who-writes-them-and-when) then writes. 400 for a bad body or a `sha256` that is not a published Linux binary (nothing recorded). |
| `POST /admin/rendered/{sha256}/{doc}?renderer=1&status=ok` | What came of rendering one [document](#rendered-documents) (`manual.pdf`, `citation.html` or `NEWS`) of the source package `sha256`, with a `Content-Length`. `status` `ok`: the body is the document, at most 64 MiB, kept at `rendered/{sha256}/{doc}`. `failed`: the body is the reason, of which the last 2,000 characters are kept. `missed`: the same, of a try that said nothing about the package, which is pending again after a day. `none`, for `NEWS` only: the package has none, and a `NEWS` kept before is deleted. Safe to repeat. The caller has checked the document; this route does not look into it. Returns `{sha256, doc, status}`. 400 for a bad call, 404 for no such source, 409 when a newer renderer has sent this document, 413 when it is too large. |
| `POST /admin/import-legacy?bioc_version=3.25&repo=data/annotation&limit=5&after=` | **Temporary.** Imports at most `limit` (0..50) annotation packages after `after` from master.bioconductor.org. 400 for any `repo` but `data/annotation`. Returns `{status, imported, reused, downloaded, failed, remaining, next, touched, due}` (`reused`: published from bytes already stored, without a download), or `{status: "absent"}` when the version has no annotation `PACKAGES`. See [Temporary: annotation import](#temporary-annotation-import-from-masterbioconductororg). |
| `POST /admin/import-archive?bioc_version=3.22&repo=bioc` | Imports one repository of an archived release (up to 3.22) from its `VIEWS`, metadata only. Returns `{bioc_version, repo, status: "imported"\|"unchanged", records, sha256, repeated}`, or `{…, status: "absent"}` when there is no such `VIEWS`. `repeated` lists each package of this repository that the release lists more than once: `{package, listings: [{repo, version}]}`. 400 for any other version or an unknown repository. 409, and nothing changed, for a file that is not the one imported before or that cannot be read whole. See [Archived releases' metadata](#archived-releases-metadata). |
| `POST /admin/materialize?bioc_version=3.24&repo=bioc` | Has one repository's files written from the database by the [cron](#who-writes-them-and-when): 202 `{due}`. What changes a repository does this itself; this is for a change to how the files are rendered, which otherwise shows when the repository is written after the next daily refresh. |
| `GET /admin/builds/preview?limit=10&after=` | What the cron would decide about pushed builds were each package assigned to the builder that built it, with every rule that fails and not only the first. Writes nothing. The newest stored build of each package and branch after `after` (`<package>@<branch>`), `limit` (1..10) of them, or the builds named by `id=<run_id>-<run_attempt>` (repeated or comma-separated, at most 10). Returns `{assumes, builds, next}`; pass `next` back as `after`. See [Preview](#preview). |
| `GET /admin/status` | Current publications per version, repository and origin; stored objects and bytes; the latest observation per universe; `due`, as `["3.25/bioc"]`. |

### GET /status

What `packages/health` reads (its `registry_next` source), so its shape is a contract: fields may
be added, none renamed or removed without changing that source in the same pull request.
`/openapi.json` has the schema (`Status`). Timestamps are ISO 8601 UTC.

The cron computes the document once per tick, after its steps, and writes it to the bucket as
`status.json`; the route serves that object and never queries the database. `generated_at` is when
it was computed. Until the cron has written one the route is 503 `{error}`.

```json
{
  "generated_at": "…",
  "cron": [{"step": "capture", "at": "…", "ok": true, "code": null, "counts": {"done": 50, "gone": 0, "present": 0}}],
  "capture": {
    "queue": [{"kind": "log", "status": "pending", "count": 120, "last_24h": 0}],
    "gone_total": 12,
    "gone_last_7d": 0,
    "oldest_pending_expires_at": "…",
    "margin_days": 41.3
  },
  "observations": [{"universe": "bioc", "obs_ts": "…", "processed_at": "…"}],
  "coverage": [{"role": "release", "bioc_version": "3.24", "publications": {"bioc": 2300}, "blocked": 12,
                "blocked_by_rule": {"source-check": 9, "deps": 4}}],
  "unresolvable": [{"bioc_version": "3.24", "checked_at": "…", "by_origin": {"r-universe": 4, "bioconductor": 4}}],
  "origin_bioconductor": [{"bioc_version": "3.24", "repo": "data/annotation", "publications": 912}],
  "pointers": [{"bioc_version": "3.24", "repo": "bioc", "pending": 0, "synced_at": "…"}],
  "unresolved_failures": [{"universe": "bioc", "count": 0}],
  "pushed_builds": {"assigned": 0, "builds": [{"outcome": null, "count": 44}]},
  "waiting_copies": [{"bioc_version": "3.24", "builds": 114, "builds_copied": 80, "files": 436, "files_copied": 310,
                      "files_failing": 1, "bytes_copied": 4100000000}],
  "rendered": [{"bioc_version": "3.25", "sources": 3100, "pending": 2800,
                "documents": [{"doc": "manual.pdf", "status": "ok", "count": 299}, {"doc": "manual.pdf", "status": "failed", "count": 1}]}],
  "retention": {
    "due": {"at": "…", "due": [{"class": "files", "builder": "r-universe", "objects": 120, "bytes": 410000000, "unsized": 0}]},
    "store": {"started_at": "…", "finished_at": "…", "note": "Candidates, …", "listed": 61944, "orphans": {"objects": 2, "bytes": 81000},
              "missing": {"objects": 0, "bytes": 0}}
  }
}
```

- `cron`: one row per step, upserted each time the step runs (`cron_state`): `assignments`, `refresh` (only when
  `config.yaml` is a day old), `versions`, `poll/{universe}`, `observe/{universe}`,
  `candidates`, `rewrites`, `dispatch/binary-check`, `dispatch/checks-publish`, `dispatch/render-docs`, `capture`, `builds`, `unresolvable`, `retention`, `store-check` and `copy`. A step that stops running stays listed
  with the time it last ran.
  `at` is when the step finished; the newest `at` is when the cron last ran. Each row is exactly
  `{step, at, ok, code, counts}`. An error's message never appears here (it can name hosts, URLs or
  tokens); it goes to the Worker's log, and `code` classifies it:

  | `code` | When |
  |---|---|
  | `http_<status>` | an upstream answered with that HTTP status (other than 429) |
  | `rate_limited` | HTTP 429, or a message saying rate limit |
  | `timeout` | a timeout or abort |
  | `database` | a Postgres error or a failed connection to it |
  | `no_token` | `capture` skipped: no `GITHUB_TOKEN`; a `dispatch/*` step skipped: no `GITHUB_DISPATCH_TOKEN` |
  | `error` | anything else |

  `code` is null when `ok`. A step is not ok when it threw, and also: `refresh` when any version's
  external names or biocViews vocabulary failed (the previous ones are kept), `observe` when any package failed (one left
  for the next tick by the batch limit is fine), `capture` when the drain stopped on an error or was
  skipped, `retention` when the last report failed (the step stays so until the next is made, a day later), `rewrites` when a repository failed, or some are due while another tick [holds the lease](#who-writes-them-and-when) (`held`), `dispatch/*` when GitHub refused the dispatch or it was skipped, `builds` when any build or
  repository failed (one that waits is fine), `copy` when a file could not be copied (one r-universe no longer has is
  counted `gone`, and is fine). The code is the first failure's. `counts` per step (empty when the step threw):
  `assignments` `{assigned, changed}` (`changed` 1 when the list was not what the last tick had), `refresh` `{versions, failed_versions}` (versions with either failure), `versions` `{written}`, `poll` `{archived}` (1 or 0),
  `observe` `{published, topped_up, failed, remaining}`, `candidates` `{read, changed}` source packages and packages, `rewrites` `{due, written, failed}` repositories, `dispatch/binary-check` `{pending, dispatched}`,
  `dispatch/checks-publish` `{dispatched}`, `dispatch/render-docs` `{pending, dispatched}` (`pending` only when an hour has passed since the last one), `capture` `{done, gone, present}`,
  `builds` `{considered, published, waiting, superseded, rejected, failed}`, `copy` `{copied, gone, failed}` files,
  `unresolvable` `{checked}` versions (0 when nothing changed since the last check), `retention` `{reported, due}` (`reported` 1 in the tick that made a report, and only then `due`, its objects), `store-check`
  `{listed, orphans, missing}` so far, and `{listed: 0}` alone while none is due.
- `capture.queue`: r-universe's `capture_queue` rows by `kind` and `status` (a pushed build's outputs are never queued), with `last_24h` the ones settled
  (`done_at`) in the last 24 hours. `oldest_pending_expires_at` is the soonest upstream expiry of a
  pending row, and `margin_days` the days left until it (negative once passed); both null with
  nothing pending. `gone_total` counts the captures that expired upstream uncaptured, and
  `gone_last_7d` those settled gone in the last 7 days.
- `observations`: each universe's newest observation; `processed_at` null while `observe` has not
  finished it. Planning it [again](#observing-r-universe) does not set it back.
- `coverage`: the versions holding the `release` and `devel` roles: current publications by
  repository, and `blocked`, the packages whose latest gate decision in that version does not
  propagate, also counted by each rule that failed (`blocked_by_rule`; one package can fail
  several).
- `unresolvable`: per version r-universe builds, the current publications whose hard dependencies cannot be
  resolved, by origin (`{}`: none), which `GET /api/v1/unresolvable/{bioc_version}` names. The gate judges a
  package before it is published, so it does not see a dependency that CRAN archives later; nor does it judge copies
  from bioconductor.org, or unknown names while a version has no external names. `by_origin` is null when the version has no external names to check
  against: that is not a zero. `checked_at` is the last time something had changed, a publication or the daily
  reading of those names, not the last tick ([#168](https://github.com/seandavi/bioc-infrastructure/issues/168)).
- `origin_bioconductor`: current publications copied from bioconductor.org (`origin:
  "bioconductor"`) per version and repository, every version, a pair with none left out. The
  [annotation import](#temporary-annotation-import-from-masterbioconductororg) is deleted when the
  live releases have none.
- `pointers`: every version and repository that has ever published, with the
  [pointer](#package-file-pointers) changes its last rewrite left undone (`pending`) and when that
  was (`synced_at`); both null when it has not been rewritten since pointers existed. The
  fallback in `src/repo.ts` is deleted when every row is 0
  ([#330](https://github.com/seandavi/bioc-infrastructure/issues/330)).
- `unresolved_failures`: per universe with a recorded observation, the failed builds in its newest
  one whose Bioconductor version is still unknown: the log is not captured yet, is gone, or does not
  name the failure's commit and a branch ([Build record and capture](#build-record-and-capture)).
  No `checks.json` lists them; they are only at `/api/v1/jobs/{job}`. Normally 0 after a tick
  ([#261](https://github.com/seandavi/bioc-infrastructure/issues/261)).
- `pushed_builds`: `assigned`, how many packages (per version) are assigned to a builder of ours, and
  `builds`, the stored [pushed builds](#publishing-a-pushed-build) by `outcome`, null for those not
  decided. `GET /v1/builds/{id}` says why for each.
- `waiting_copies`: per version, r-universe's builds [that the gate holds back](#builds-the-gate-holds-back)
  (`builds`), those with every file copied (`builds_copied`), and their files. `files_failing` are not copied yet and
  failed the last time; they are tried again. A version with none is left out.
- `rendered`: for devel and the release, their current source packages with a captured `DESCRIPTION` (`sources`), those the
  renderer has not tried for every document (`pending`; not one that was missed in the last day), and the outcome of each
  document's last try ([Rendered documents](#rendered-documents)).
- `retention`: the newest reports of [the dry run](#the-dry-run), null before the first. `due` is what the policy would delete,
  by class (`files`, `logs`) and builder, those with nothing left out; `unsized` objects have no recorded size and are not in `bytes`.
  `store` is the last whole comparison of `cas/` with the database: `orphans` are objects without a row, `missing` rows
  without their object, which is a file lost. Both are candidates to verify again, as its `note` says.

### Repository files

`materialize(bucket, sql, bioc_version, repo)` writes, under `packages/{bioc_version}/{repo}/`:
`src/contrib/` and every `bin/windows/contrib/{r}/`, `bin/macosx/{dir}/contrib/{r}/` and
`bin/linux/{distro}-{arch}/{r}/src/contrib/` that has a binary (`PACKAGES`, `PACKAGES.gz`,
`PACKAGES.rds`), `VIEWS`, `index.json` and `checks.json`. A Linux `PACKAGES` lists only what the
listing rule allows ([Linux binaries](#linux-binaries)).

What an r-universe build publishes: the source when its build succeeded (`build-status`) and R CMD
check of it on Linux x86_64, on the version's gating R line, has no `ERROR` or `FAIL`
(`source-check`), whatever any other platform says. Then each binary of that version on its own: built
on the gating R line, and its own check not failed. A binary for another R line is not published, and
wasm and arm64 binaries need their own check too. A platform whose binary failed lags: its directory
keeps listing the newest earlier publication's binary for that slot in the same Bioconductor version,
with that binary's own `Version` and DESCRIPTION fields in `PACKAGES`, until a top-up adds the current
version's. The source is always the current version. `index.json` lists such a binary with its
`version` and `description`.
`materializeVersions` writes `packages/versions.json`:
`{ release, devel, versions: { "3.24": { r_minor, role } } }`. An object is written only when its
md5 differs from the stored etag, so unchanged files keep their etag. The repository's
new [pointers](#package-file-pointers) are written first, then `index.json`, then the other files, and
the pointers of files no longer served are deleted last, so a rewrite that stops partway has not
deleted a pointer that `PACKAGES` or `VIEWS` still needs. That holds because [no two rewrites
overlap](#who-writes-them-and-when). `PACKAGES` and `VIEWS` can also
name a file the budget left without a pointer, which the Worker resolves through `index.json`. The
files are never edited by hand and never read back to decide anything.

`index.json` is an object keyed by package name; each value is the package's current `RepoRow`
(`src/store.ts`): `publication_id`, `repo`, `package`, `version`, `origin`, `bioccheck`, `archs`,
`published_at`, `description`, `files`, `meta`, `git_url`, `git_branch`, `git_commit`,
`git_commit_at`, `source` and `binaries` (each with `os`, `r_minor`, `arch`, `distro`,
`filename`, `sha256`, `md5`, `size_bytes`, `check`, the builder's check verdict of the binary or
null, and `load_ok`, its newest load check's result or null). `origin` is who built it: `r-universe`,
`bioconductor` for a copy from bioconductor.org, or the id of a builder of ours, and then there is a
`build_id` too, for `GET /v1/builds/{id}`. Fields may be added; none will be
renamed.

`checks.json` is the repository's build and check view, for the check pages
([#242](https://github.com/seandavi/bioc-infrastructure/issues/242)):
`{bioc_version, repo, branch, gating_r, packages}`. `packages` is keyed by name and holds every
package the repository publishes, has gated, has jobs for or has a failed build of (one whose
source build failed, so it has no tarball and is never gated, included). A package is in one
repository's file: its current publication's, else its latest gate decision's, else its jobs',
else, for a failed build alone, the repository its universe's jobs are classified under, else its
newest publication's in any version, else `bioc`. Each entry has `repo`,
`published` (`{version, origin, published_at}`, with `build_id` for a pushed build, or null), `gate` (the latest decision,
`{version, propagate, archs, reasons, decided_at}`, or null), `jobs` (the newest observation's
verdict per config for this version, r-universe's whoever built what is published: `config`, `version`, `r`, `check`, `time_s`, `job`, `commit`,
and `gating`, true when the config verdicts a gate family on `gating_r`) and `failure` (a newer
commit's failed build while r-universe still shows it, `{version, commit, job, config, check}`,
or null; its log and check output are at `/logs/{job}` and `/checks/{job}`). When a
[pushed build](#publishing-a-pushed-build) is what is published there is also `pushed`, `{build_id,
builder, jobs}`: what that build's own jobs said, kept apart from r-universe's `jobs`. A failed build is
in a version's file only once its own log has named that version's branch
([Build record and capture](#build-record-and-capture)). It is written with the other files. Fields may
be added; none will be renamed.

`GET`/`HEAD /packages/{version}/{repo}/…` serves them, `version` being a number or
`release`/`devel`. Index files come from R2 as stored (`etag`, 304 on `if-none-match`, five
minutes of cache). A package file is resolved by its [pointer](#package-file-pointers) to
`cas/{sha256}` and streamed; one without a pointer yet is resolved through `index.json`, or for
`Archive/` through the database, until the backfill is done
([#330](https://github.com/seandavi/bioc-infrastructure/issues/330)). One well-formed byte `Range` is a 206 and an unsatisfiable one a 416; any other `Range`
gets the whole file. The cache header is immutable only at a numbered version's path for a file
that is not a seed (a build replaces a seed under the same name); `release`/`devel` paths and
seeds get five minutes. A Linux binary is served at its path whether or not its `PACKAGES` lists
it, so the load checker can download it.
`src/contrib/Archive/{package}/{package}_{version}.tar.gz` serves a superseded source; its
fallback is the one route that queries the database.

### Who writes them, and when

One step of the cron, `rewrites` (`src/due.ts`), and nothing else
([#369](https://github.com/seandavi/bioc-infrastructure/issues/369)). Of two rewrites of a repository that overlap, one
could put older files over the other's, or delete a pointer that the other's `PACKAGES` needs.

- **What changes a repository marks it, in the same transaction** (`markDue()`, `src/store.ts`; the table `repo_writes`), so
  nothing that was committed can be left out of the files because a call failed or died. Load checks, and a top-up that moves
  nothing, mark the repositories that hold the binaries. Everything else marks all: the five repositories of every version that is
  published or that a universe builds, with files or not yet. That is a publication, a move, gate decisions, an observation's
  jobs, a failed build given its version and imported jobs. Each can put a package in another repository's `checks.json`,
  in another version too, and to write one that did not change only compares it. So a version that a universe has begun to build
  has empty indexes before its first publication.
- **The daily refresh of `config.yaml` marks everything**, changed or not. That puts right whatever a mark did not say, but
  not within 24 hours for sure: the first tick more than a day after the last refresh that succeeded makes the next one, and
  each repository is then written when its turn comes, as below. When bioconductor.org does not answer, nothing is marked until
  it does; `/status` has the step `refresh` not ok meanwhile.
- **A tick writes the repositories that are due**, right after it has observed. It counts the marks before it reads the rows,
  so a change made while it writes leaves the repository due. So does a pointer that is still pending.
- **One tick at a time.** The step holds one lease, for 20 minutes. Cloudflare ends a scheduled invocation after
  [15 minutes](https://developers.cloudflare.com/workers/platform/limits/#wall-time-limits-by-invocation-type), so when a
  lease has run out its holder is dead. The other five are for a request to R2 that was on its way then.
  R2 names no limit for those, and nothing stops one that lands later still: it could put an old index over a new one, or
  delete a pointer that is needed again, and the file would stay wrong until the repository is next written, at the latest
  after the next daily refresh. None has been seen. An HTTP request has no such end, which is why no `/admin` route writes repository files. (`refresh` writes
  `versions.json`, which is no repository's file: every tick compares it and puts it right.)
- **The budget** is 5,000 subrequests a tick, or what the invocation has left if that is less, known before the first
  repository is begun, and one meter counts them for all. Each gets an even share, and what it does not use goes to the next. The
  one without a try for the longest is first, so what a tick does not reach comes first in a later one. What is left when
  each has had its turn goes, in the same way, to those that still have pointers pending. So small repositories that are
  marked in every tick, as in a wave of rebuilds, do not keep a large one from finishing. A turn is begun only with 400 left.
  Up to 9,490 are there before the poll (6,490 with a package assigned to a builder), and the 50 packages that the two observe
  steps can take need about 4,000 by estimate (a package's dozen files, four each, its source and its documents).
- **What it costs** to write all when nothing changed: about 80 R2 list and 270 head requests on 2026-12-23, for the 15
  repositories there were, which is a twentieth of a cent. In every tick of a month it would be 1.30 dollars, at R2's list prices.
- **When a repository fails**, the others are still written and it stays due. The lease is then left to run out, because a
  write may still be on its way, so the next tick writes nothing (`held`) and the one after it tries again.

So a change shows in the files at the tick that made it, when `observe` did, and otherwise at the next: within 15 minutes as a
rule, and up to 45 after a failure or a tick that died. That goes for what the `/admin` routes, the load checker, the capture step and
pushed builds change. Each route answers with what is `due`; to wait for the files:

```bash
until curl -sf -H "x-maint-key: $MAINT_KEY" "https://bioc-registry-next.seandavi.workers.dev/admin/status" \
  | jq -e '.due == []'; do sleep 60; done
```

### Package-file pointers

Every package file a repository serves has a pointer: an empty R2 object at
`pkg/{bioc_version}/{repo}/{path}`, `{path}` being where it is served below the repository
(`src/contrib/limma_3.61.0.tar.gz`, `bin/linux/noble-x86_64/4.6/src/contrib/…`,
`src/contrib/Archive/limma/limma_3.60.0.tar.gz`), whose custom metadata is `sha256`, `size`,
`origin` and `immutable` (`"true"` unless a seed). A reader of the bucket resolves a file with
one `head()` and reads `cas/{sha256}`, with no index to parse and no database. The key contract
is the docs site's
[bucket key contract](https://github.com/seandavi/bioc-infrastructure/blob/main/notes/ops/bucket-keys.md#package-file-pointers);
`src/pointer-contract.json` is its fixture, which `src/filestore.test.ts` checks this package
writes, and which the edge Worker's tests read from a copy.

`src/filestore.ts` alone writes and reads them: `publishFile`, `unpublishFile`, `resolveFile`,
and the two halves of a rewrite, `publishChanged` and `unpublishStale`. `materialize` calls the
first with the repository's files (`packageFiles()`: each
described source, each binary in every directory it lands in, listed in `PACKAGES` or not, and the
superseded sources of the packages at home in the repository, the repository of their current
publication, else of their newest) to publish what is new or changed, then writes the index files,
then calls the second to delete what is no longer served. Together they make at most a budget of
changes per rewrite, the [share](#who-writes-them-and-when) of that turn less 300 for the other files, and delete
nothing while a new pointer is left to write. What is left is
`pending` in `pointer_sync`, which `/status` reports, and the repository stays due.

**Backfill**, also after a change to how the files are rendered: mark every version and repository that `/status`'s
`pointers` lists, once, then wait until nothing is [due](#who-writes-them-and-when).

```bash
for vr in 3.24/bioc 3.24/data/experiment …; do  # every row of /status's `pointers`
  curl -sf -X POST -H "x-maint-key: $MAINT_KEY" \
    "https://bioc-registry-next.seandavi.workers.dev/admin/materialize?bioc_version=${vr%%/*}&repo=${vr#*/}"
done
```

A tick makes at most 4,700 pointer changes, so if all of them change, 3.24's `bioc` alone (27,500 files on 2026-12-23) takes an
hour and a half. Then
[#330](https://github.com/seandavi/bioc-infrastructure/issues/330) deletes the fallback.

`publish()` in `src/store.ts` takes a per-package lock,
re-checks the version rule against the current row, and supersedes it, all in one transaction.
Two producers publishing the same package at once end with one current row, never a downgrade.
A version has one current row per package whatever its repository: a new version supersedes the
row in any repository, and the same bytes under another repository move the row.
`src/contrib/Archive/` serves a package's superseded sources whichever repository they were in.

### Linux binaries

[ADR 0018](https://github.com/seandavi/bioc-infrastructure/blob/main/notes/adr/0018-linux-binaries-live-under-a-distro-arch-r-path-container-names-are-aliases.md)
([#271](https://github.com/seandavi/bioc-infrastructure/issues/271)). r-universe's Linux binaries
of each published source are stored like the others: a `published_artifacts` row keyed by
`(publication_id, os, r_minor, arch, distro)`, with r-universe's `check` verdict, `built_at` and
`build_url` (the GitHub Actions run) from its binary record (null for binaries stored before
migration `0011`). `arch` is CRAN's spelling (`x86_64`, `arm64`), empty for a package without
compiled code, whose one binary serves both architectures. Each `(distro, arch, R minor)` is a
repository of its own, the arch spelled as `R.version$arch` spells it:

```
/packages/3.25/bioc/bin/linux/resolute-x86_64/4.7/src/contrib/PACKAGES
/packages/3.25/bioc/bin/linux/resolute-aarch64/4.7/src/contrib/PACKAGES
```

A Linux binary is listed in `PACKAGES` when its `check` is not `ERROR` or `FAIL` (null, unknown,
is allowed), and it has no compiled code (no `arch`, or `NeedsCompilation: no`) or its newest
`binary_checks` row is `ok`. `binary_checks` holds one row per binary and image digest: did the
binary install and `library()` load in that `bioconductor_docker` image. The checker (a GitHub
Actions workflow) asks `GET /api/v1/binary-checks/pending` what to check, downloads each binary
from its `path` here, and reports through `POST /admin/binary-checks`; the next tick writes the
repositories holding those binaries. A binary that fails stays unlisted, and R installs the
package from source.

### Install canary

`.github/workflows/registry-next-install.yml` runs `scripts/install-canary.R` every day, for 3.24 and
3.25 from source on Linux and as binaries on Windows, and for 3.24 as binaries on arm64 macOS
(r-universe builds none for R 4.7). It tries a fixed set of compiled packages and a sample seeded by
the date, with CRAN as the only other repository. It fails when:

- a package whose published version passed the gate for the platform (`archs`) has no binary there,
  still so after 12 minutes. A package with `OS_type: unix` has none on Windows by R's own rule, and
  is reported instead;
- `index.json` lists a file for the platform that `PACKAGES` lacks, also after 12 minutes; or
- a package whose dependencies are all available does not install or load.

A package that did not pass the gate for the platform, or needs one that has no binary, is not a
failure: the run summary counts them, and names each missing dependency that is in the registry
([#284](https://github.com/seandavi/bioc-infrastructure/issues/284)). A package known not
to install for a reason of its own goes in the script's `KNOWN`, by version, so that its next
version is tried again.

### Repository classification

`classify()` in `src/observe.ts` sets a publication's repository
([#259](https://github.com/seandavi/bioc-infrastructure/issues/259)), and says which rule decided
(`repo_by` in `/admin/observe`'s `published`):

1. r-universe's `_bioc[0].repository`, when it is one of the five;
2. else the top-level `biocViews` term: `Software` → `bioc` (it wins over the others),
   `AnnotationData` → `data/annotation`, `ExperimentData` → `data/experiment`, `Workflow` →
   `workflows`, when exactly one of these is there;
3. else the package's current repository in that version;
4. else, for a build job's row only (`jobs`, which places a failed build alone in `checks.json`),
   the package's newest publication's repository in any version: a failed build's record names no
   branch, `_bioc` or `biocViews` ([#261](https://github.com/seandavi/bioc-infrastructure/issues/261));
5. else `bioc`, as a fallback. A package published in no version (TCGAWorkflow) lands here until
   the manifest's declared repository is read
   ([#301](https://github.com/seandavi/bioc-infrastructure/issues/301)).

A published version classified anew moves, as a top-up, and both repositories' files are
rewritten. Migration `0009` left one current row per package where there were two, preferring the
row that is not `bioc` (the old fallback), then the newest.

### Revisions

Each Bioconductor version (`3.24`) has a revision, in `version_revisions`
([ADR 0015](https://github.com/seandavi/bioc-infrastructure/blob/main/notes/adr/0015-the-registry-writes-bytes-a-publisher-writes-projections.md),
amended by [#259](https://github.com/seandavi/bioc-infrastructure/issues/259)).
A `publish()` that changes something, and an `addBinaries()` that adds a binary, widens `archs`
or moves the row to another repository, take the next one in their own transaction and stamp the
publication with it; a no-op or refused publish takes none. The increment holds the version's row
until commit, so changes commit in revision order and the numbers have no gaps: a reader that has
seen revision N has seen everything up to N, and `GET /api/v1/changes/…?since=N` hands it the
rest, across every repository; a move between repositories is a change like any other. Publications
from before revisions existed are revision 1. Nothing withdraws a publication yet; when something
does, the changes route will need to report it.

### packages.json

An object keyed by package name, in the shape bioconductor.org publishes for the landing pages
([reproducing the package pages](https://github.com/seandavi/bioc-infrastructure/blob/main/notes/records/reproducing-package-pages.md)).
A field with no value is omitted, never null; a package with no DESCRIPTION beyond its name is
left out, as `VIEWS` leaves it out. `/openapi.json` has the schema (`PackageRecord`).

| Field | From |
|---|---|
| `Package`, `Version`, `git_branch` | the publication |
| `Depends`, `Imports`, `Suggests`, `Enhances`, `LinkingTo`, `biocViews` | arrays: the DESCRIPTION field split on commas, each entry as written (`R (>= 4.1.0)`) |
| `Title`, `Description`, `License`, `Author`, `Maintainer`, `URL`, `BugReports`, `SystemRequirements`, `PackageStatus`, `Video`, `Config/Bioconductor/UnsupportedPlatforms` | the DESCRIPTION field, line breaks folded to one space, as `read.dcf()` folds them |
| `source.ver`, `win.binary.ver`, `mac.binary.{dir}.ver` | the paths `PACKAGES` serves, for the binaries built for the version's own R line (`bioc_versions.r_minor`: 3.24 is R 4.6), so 3.24's arm64 one is under `sonoma-arm64`; absent when there is none for that line. `VIEWS` names the same paths. |
| `vignettes`, `vignetteTitles` | the builder's vignette list as `vignettes/{package}/inst/doc/{file}`, in its order; a vignette with no title is kept, and `vignetteTitles` is then omitted, as the live file has it (NADfinder) |
| `Rfiles` | the tarball's `inst/doc/*.R`, same prefix |
| `hasREADME`, `hasNEWS`, `hasINSTALL`, `hasLICENSE` | booleans from the tarball's file inventory; omitted when it has none |
| `dependsOnMe`, `importsMe`, `suggestsMe`, `linksToMe` | the packages, in any repository of the version, whose `Depends`, `Imports`, `Suggests` or `LinkingTo` name it, sorted ignoring case; CRAN's are not in yet (#257) |

Left out on purpose:

| Field | Why |
|---|---|
| `dependencyCount` | deferred to #257: the published count is the recursive hard-dependency closure, CRAN included, and the registry holds no CRAN edges. The renderer copes without it (the live file lacks it on about 7% of packages). |
| `Rank` | download ranks are a separate input, not in the registry (#252) |
| `Archs` | a repository-build artifact (mac fat binaries) the registry does not record |
| `MD5sum`, `NeedsCompilation`, `git_url`, `git_last_commit`, `git_last_commit_date`, `Date/Publication`, `VignetteBuilder`, `OS_type`, `License_is_FOSS`, `License_restricts_use`, `organism`, `Built` | read by nothing, per the consumer audit |

### tree.json

The biocViews category hierarchy, as bioconductor.org publishes it
([reproducing the package pages](https://github.com/seandavi/bioc-infrastructure/blob/main/notes/records/reproducing-package-pages.md#treejson-the-category-hierarchy);
[#256](https://github.com/seandavi/bioc-infrastructure/issues/256)). `/openapi.json` has the schema
(`TreeNode`). Two inputs:

- **The vocabulary**, `inst/dot/biocViewsVocab.dot` in
  [Bioconductor/biocViews](https://github.com/Bioconductor/biocViews), pinned to the version's
  branch: `devel` for the version the `bioc` universe builds, `RELEASE_x_y` for every other.
  `refresh` reads it (daily, with `config.yaml`) into `biocviews_vocab` as `{parent: [children]}`:
  every time for the versions r-universe builds, and once for any other version with publications here
  (3.23, [#323](https://github.com/seandavi/bioc-infrastructure/issues/323)). The route is a 404 for the
  rest, the archived releases among them.
- **The assignments**, each current publication's `biocViews` field, for the packages
  `packages.json` renders.

An array of four roots, `Software` (`bioc`), `AnnotationData` (`data/annotation`),
`ExperimentData` (`data/experiment`) and `Workflow` (`workflows`), each left out when its repository has
no packages. Books are in none, as bioconductor.org's `bioc/packages.json` has none. Every package
belongs to its repository's root, biocViews or not. Children are sorted by name ignoring case. A node is

```json
{"data": "GeneExpression (639)", "attr": {"packageList": "a4Classif,acde,…", "id": "GeneExpression"}, "children": […]}
{"childnum": 0, "data": "MetagenomeAssembly", "children": […]}
```

The count in `data` is cumulative over the term's subtree; `packageList` holds only the packages
filed directly under the term, sorted ignoring case, unless there are none, when it holds the
cumulative set (`ChipManufacturer`). A term with no packages below it at all has no count and no
`attr`. Rendered from bioconductor.org's own 3.23 and 3.24 `packages.json` with the matching
vocabulary, the output equals the published `tree.json` (500 of 500 nodes, children in order).

## Observing r-universe

Every 15 minutes `poll()` fetches each universe's records from
`https://{universe}.r-universe.dev/api/packages`, with the build-relevant fields only (`FIELDS` in
`src/poll.ts`: volatile ones such as `_score` would change the digest on every poll). The body is
hashed, not parsed. When its sha256 differs from the universe's newest observation it goes to
`obs/{universe}/dt={YYYY-MM-DD}/{ts}-{digest12}.json.gz`, gzipped, and a row into `observations`
(its `r2_key` is that key). The digest is the uncompressed body's. Snapshots archived before
[#182](https://github.com/seandavi/bioc-infrastructure/issues/182), and those copied in from the
current registry, keep its key shape, `….json`, uncompressed, and are not rewritten; every reader
here takes both. The `.gz` objects carry no `Content-Encoding`: S3-API readers such as DuckDB
decompress by the name, so a glob for `*.json` alone misses the new ones. A body that reverts to an older observation's digest is archived again and
that row is reset to it, so it is planned and recorded again as the newest.

`observe()` then reads the newest observation back from the bucket. Its records map to
Bioconductor versions by branch (`RELEASE_3_24` is 3.24, `HEAD` is whatever the `bioc` universe
builds) and to repositories by `classify()` ([Repository classification](#repository-classification)).
The first call on an observation records its jobs (below). Each call re-plans from the database,
gates each version's records against its publications across every repository, publishes in dependency order, and tops up binaries a
published version gained since. Source and binary bytes are copied from r-universe's store
(`r2.ropensci.org/{sha256}`). Every step is safe to repeat, so the first backfill is a loop:

```bash
until curl -sf -X POST -H "x-maint-key: …" "https://bioc-registry-next.seandavi.workers.dev/admin/observe?universe=bioc-release&limit=20" \
  | tee /dev/stderr | grep -Eq '"status":"(processed|unchanged)"'; do :; done
```

That is the database's part. The files follow, and the backfill is done when nothing is [due](#who-writes-them-and-when) any more.

Run one universe at a time. Each call parses a 30 MB observation, and two calls that land in the
same isolate exceed its memory: both fail with error 1102 (seen on 2026-11-25; the loop above just
retries). Measured on the first backfill with `limit=25`: about 3.5 seconds a package when its
bytes were already stored, 6.5 when they had to be copied.

A candidate whose source bytes are gone keeps `remaining` above 0 (it is retried, and only what
depends on it waits), so watch `failed` rather than loop blindly.

A package assigned to a builder of ours is left out of that plan, in the version it is assigned in: its
jobs are recorded, and nothing of it is gated, published, topped up or moved
([Publishing a pushed build](#publishing-a-pushed-build)). When the assignments change, the newest
observation of each universe is planned again.

A package can also be waiting for something that r-universe's records do not show arriving. So a version's newest
observation is planned again, by the next `observe()`, when `refresh` writes the version's known external names (daily,
changed or not), and when anything but `observe()` publishes a new version of a package in it: a pushed build, or the
annotation import ([#230](https://github.com/seandavi/bioc-infrastructure/issues/230)). A change made while an
`observe()` runs is planned by the one after it.

### Builds the gate holds back

[#387](https://github.com/seandavi/bioc-infrastructure/issues/387). r-universe deletes a build's files within days of
replacing it, and a package can wait months for a dependency. So a build that is newer than what is published and that
the gate holds back, by whatever rule ([#440](https://github.com/seandavi/bioc-infrastructure/issues/440)), is copied while
it waits. Copying publishes nothing and changes no decision. Build jobs use the copies: [Candidates](#candidates).

- **Which:** each `observe()` ends by writing `waiting_builds`, a row per build (its source package) with whether it
  still waits and since when r-universe has shown another in its place, and `waiting_files`, a row per file. The files are the source
  package and the binaries, their checks passed or not, for the version's own R line. Publishing also takes
  the wasm binaries; those are not copied ahead, and are missing if r-universe has lost them.
- **The newest observation decides.** Calls can overlap; one that finishes late changes nothing here once a newer
  observation, or a later plan of the same one, is recorded.
- **When:** the cron's last step, `copy`, so nothing that is published waits for it: at most 60 files a tick, 3 at a
  time, none started later than 8 minutes into the tick. On 2026-12-23 there were 2,430 files, 16 GB, so about 10 hours.
- **A failed copy** is tried again after 15 minutes, doubling up to a day, while the build waits. A failure other than
  "r-universe does not have it" ends the tick's copying. Neither keeps an observation from being processed.
- **When the dependency arrives** the package is published as any other, and a file that is in `cas/` is not
  fetched. That needs r-universe to list the build still; a build it has replaced is not published.

### Candidates

[#440](https://github.com/seandavi/bioc-infrastructure/issues/440). What our builds take their Bioconductor dependencies from:
per package the newest version from any trusted builder, whether it is published or not. The published repository cannot be
that. Two packages that need each other's new version would hold each other back for good, as `S4Arrays` 1.15.6 and
`HDF5Array` 1.43.3 did on 2026-12-25. It publishes nothing and changes no decision. **It is for build jobs: packages in it can be broken.**

- **Which:** of a version that r-universe builds, the current publications (copies from bioconductor.org left out), the
  [builds the gate holds back](#builds-the-gate-holds-back) once each of their files was copied or tried (one that r-universe has replaced, for
  a day at most, until the new one is here), and the pushed builds that have
  a source package, are of the package's own repository, and skipped nothing. The highest version is the candidate. Of equal ones a
  pushed build comes first, because its source package is plain `R CMD build` of the commit, and of those the newest.
- **One Bioconductor version per repository**, and only that version's builds in it.
- **Where:** `/candidates/{bioc_version}/`, a numbered version, with `src/contrib/` and the binary directories of the version's own
  R line. Every binary is listed whatever its checks said. A package with no Linux binary for an architecture has its source package in that
  directory, so that R compiles it and does not take an older version's binary. There are no binaries for Windows on ARM: R-devel looks for them in `bin/windows/clang-aarch64/`, which is not served yet.
- **When:** the cron's step `candidates` brings the table up to date after `observe`, and [`rewrites`](#who-writes-them-and-when)
  writes the files as those of a repository named `candidates`. A pushed build is there about 15 minutes after it is stored. The index files are written only when every file they name
  can be served. The file of a version that was replaced stays, for jobs that have read the index before.
- `GET /api/v1/candidates/{bioc_version}` lists them, with `since`: from when the repository had that version.
- `GET /api/v1/rebuilds/{bioc_version}` lists the pushed builds that may end otherwise now: the newest build of its package, failed in anything but
  BiocCheck, with a direct dependency that has had another candidate version since the build began. Another build of
  the same version does not count, so packages that need each other come to rest. The registry starts nothing (ADR 0021): the scheduler of bioc-package-builder reads this.

The cron first takes over the [assignments](#publishing-a-pushed-build) if they changed. Then it refreshes `config.yaml` when it is a day old, rewrites `versions.json` if it differs,
then polls and observes each universe (at most 25 publications each per tick, enough for steady
state and a release roll's rebuild wave), writes [the files that are due](#who-writes-them-and-when), [dispatches](#workflow-dispatch) the workflows that are
due, drains the capture queue, publishes [pushed builds](#publishing-a-pushed-build), makes
[the dry run](#the-dry-run)'s reports when they are due and copies files of
[builds the gate holds back](#builds-the-gate-holds-back). A failed step is logged and does not stop the next; a failed poll still
observes what the last one archived. Each step's outcome is kept in `cron_state`, and the tick ends
by writing `status.json`, which [`GET /status`](#get-status) serves; failing to record either does
not stop the cron.

Seeding from bioconductor.org was removed (#233). The publications it made (`origin:
"bioconductor"`) stay, and an r-universe build of that version or a newer one still replaces one.
The one exception since is the temporary [annotation import](#temporary-annotation-import-from-masterbioconductororg).

## TEMPORARY: annotation import from master.bioconductor.org

**Temporary, and deleted when `/status`'s `origin_bioconductor` has no row for the release or
devel version** (`src/import.ts`, its test, the `/admin/import-legacy` route and this section).

Only master builds annotation packages; r-universe doesn't (size). Without this import, 3.25 would
have no `data/annotation` at all until our own builders make those packages
([#289](https://github.com/seandavi/bioc-infrastructure/issues/289)). [#322](https://github.com/seandavi/bioc-infrastructure/issues/322)
decided a one-time import, as an explicit exception to no seeding
([#261](https://github.com/seandavi/bioc-infrastructure/issues/261)), for annotation only.

What it does, per package of the version's annotation `src/contrib/PACKAGES` on
master.bioconductor.org (bioconductor.org itself lacked most 3.25 tarballs on 2026-12-16), in
name order, that the version does not publish at that version or newer in any repository:
when an object is already stored for that package and version with the md5 `PACKAGES` gives and
the size master reports (a `HEAD`), that object is used and nothing is downloaded; otherwise the
tarball is streamed once to hash it and check the md5, then again into `cas/{sha256}` with its
URL as `source_url`, and its DESCRIPTION and file inventory are read from the stored bytes. Then
it goes through `publish()` with `origin: "bioconductor"`, no `archs`, no
`bioccheck`, no build record and no commit, so the version's revision moves and the repository's
files are [due](#who-writes-them-and-when). A tarball over 5 GB, R2's limit for one put, goes up as a multipart upload
in 512 MiB parts, hashed on the way and aborted unless the sha256 matches the first pass.
A current publication from a real build is never replaced, at any version; an older import is.
A real build of that version or newer replaces an import (`publish()`'s seed rule). The
candidates are recomputed from the database on every call, so the import resumes where it
stopped and is a no-op once done.

3.25 on 2026-12-16: 917 packages, 95.3 GB; 131 over 100 MB, 11 over 1 GB and 4 over 5 GB
(`MafDb.gnomAD.r2.1.*` and `SNPlocs.Hsapiens.dbSNP155.*`, about 6 GB each, the multipart ones).
916 have the same md5 as in 3.24, whose seeds are stored, so a few downloads are expected:
`miRBaseVersions.db` (a new version), the four over 5 GB (3.24 never stored them) and any 3.24
seed that failed. A reused package is a few queries and one `HEAD`. A downloaded one costs about
10 subrequests (two downloads, R2 head, put and read back, one put per document) of the 10,000 a
call may make; what bounds a call is CPU (`limits.cpu_ms` 300,000): each byte is hashed twice on
the way in and decompressed and hashed again on inspection, so a 6 GB package is a large share of
one call.

Run it by hand; there is no cron. Pass `next` back as `after`, so a package that fails every
time is passed, not retried forever; loop until `remaining` is 0:

```bash
after= limit=50
while r=$(curl -sf -X POST -H "x-maint-key: $MAINT_KEY" \
    "https://bioc-registry-next.seandavi.workers.dev/admin/import-legacy?bioc_version=3.25&repo=data/annotation&limit=$limit&after=$after"); do
  echo "$r" | jq -c '{status, imported: (.imported|length), reused, downloaded, failed, remaining, next}'
  [ "$(echo "$r" | jq .remaining)" = 0 ] && break
  after=$(echo "$r" | jq -r .next)
done
```

At `limit=50` that is 19 calls for 917 packages. A call that fails outright (a 5xx, or CPU
exceeded on a batch holding large tarballs) has published what it finished; the loop stops, and
re-running it with the same `after` and `limit=1` takes the large ones one at a time (the
candidates are recomputed, so nothing published is repeated); then back to 50. If one package
alone exceeds a call's CPU, pass its name as `after` to skip it and report it. Finally run the
loop once more with no `after`: it retries only what failed. `GET /admin/status` and `/status`'s
`origin_bioconductor` count the result. The files are written when nothing is [due](#who-writes-them-and-when) any more.

## Archived releases' metadata

Releases up to 3.22 are a closed archive
([ADR 0017](https://github.com/seandavi/bioc-infrastructure/blob/main/notes/adr/0017-releases-up-to-3-22-are-a-closed-frozen-archive.md)):
their package files are not here, and `publish()` refuses those versions. Their metadata is
([#302](https://github.com/seandavi/bioc-infrastructure/issues/302)), in two tables. **Query the
`release_packages` view, not the tables** ([below](#questions-across-releases)). No route reads
any of them yet.

- `archive_packages`: one row per record of `https://bioconductor.org/packages/{version}/{repo}/VIEWS`,
  its fields in `description` as the file gives them. File paths are relative to the repository. A
  field the file lacks is absent.
- `archive_views`: one row per release and repository, with the file's URL and `sha256`; the file as
  fetched is `cas/{sha256}`. `sha256` is null where bioconductor.org has no `VIEWS`: `workflows`
  before 3.7, and `books` in every archived release (that says nothing about whether the release
  had books). `imported_at` is not a publication date.

**A release can list a package twice**, so a row's key is the version, repository, package and
package version, and a reader must choose. In 16 cases a package is in two repositories of one
release (`GenomicFeatures` in 2.5: `bioc` 0.2.0 and `data/experiment` 0.0.9), and
`greengenes13.5MgDb` has two versions in the annotation file of 3.5 and 3.6, where
`packages.json` has the newer. The import keeps them all and reports them as `repeated`.

Run it by hand, once, after `/admin/migrate` and with the versions known (`/admin/refresh`). It is
200 short calls, stops at the first error, and can be run again: an imported repository is
`unchanged`, with the same counts.

```bash
MAINT_KEY=$(gcloud secrets versions access latest --project cdsci-infra --secret cdsci-bioc-registry-next-maint-key)
for v in 1.8 1.9 2.{0..14} 3.{0..22}; do for repo in bioc data/annotation data/experiment workflows books; do
  curl -sS --fail-with-body -X POST -H "x-maint-key: $MAINT_KEY" \
    "https://bioc-registry-next.seandavi.workers.dev/admin/import-archive?bioc_version=$v&repo=$repo" || break 2
  echo
done; done | tee import-archive.jsonl
jq -s 'map(.records // 0) | add' import-archive.jsonl   # 91788
```

A changed file is refused rather than imported over the old one. To read the files again, after a
parser fix say, empty both tables in a migration and repeat the loop.

### Questions across releases

The `release_packages` view has every release from 1.8 to devel in one shape: `bioc_version`, `repo`,
`package`, `version`, `origin` (`archive` up to 3.22), `has_source`, `md5` (the source tarball's),
`git_url`, `git_branch`, `git_commit` and `description`. `bioc_versions.released` has the release
dates, from `config.yaml`; one can be in the future.

- **Listed is not installable.** `VIEWS` keeps the records of packages removed during a release.
  `has_source` is false for the 559 records for whose version `VIEWS` names no source tarball. By
  `has_source`, 70 software packages of 3.21 are not in 3.22; by listing alone, 39. Some of the 559
  still have a Windows or macOS binary. It agrees with each release's source `PACKAGES` but for two
  packages, where `VIEWS` has an older version: `cn.farms` in 2.9 (1.3.5, not 1.3.6) and
  `BiocInstaller` in 3.0 (1.16.3, not 1.16.5).
- **An archived release is its final state.** `VIEWS` does not record the versions a release had
  before its last. From 3.23 on, the view has the current publication; `publications` has the rest.
- **The first release here is not when a package was accepted**: releases before 1.8 have no `VIEWS`.
- `description` has the `DESCRIPTION` fields under the same names on both sides, but archived ones
  also have what `VIEWS` adds (file paths, reverse dependencies, `vignettes`), and only live ones
  keep their line breaks.

```sql
-- A package's history, with dates
select bioc_version, released, repo, version, has_source
from release_packages join bioc_versions using (bioc_version)
where package = 'limma' order by string_to_array(bioc_version, '.')::int[];
-- Software removed between two releases
select package from release_packages where bioc_version = '3.21' and repo = 'bioc' and has_source
except select package from release_packages where bioc_version = '3.22' and has_source;
```

## Build record and capture

`job_runs` holds every build job ever seen, append only: one row per `(builder, universe, job)`,
with the package, version, source sha256, config, R version, verdict, time, artifact id,
Bioconductor version, commit, `_created` as `built_at` and `_expires` as `expires_at`. A newer
commit's failed build, which r-universe shows only in `_failure`, is a row with `failure` true and
its own version and commit, and so are the jobs of a record that never built a source
(`_type: "failure"`), whose `_jobs` repeat `_failure.job`. A row is inserted on first sight;
afterwards only `last_obs_ts` moves, except that a job first recorded as a build becomes the
failure it was (its log is then captured again, from the bucket).

A failed build's `bioc_version` is not read from its record: the record's `RemoteRef` is the
retained older source's, if there is one (Cepo's 3.24 failure beside its 3.23 source), and
`_failure` names no branch ([#316](https://github.com/seandavi/bioc-infrastructure/issues/316)).
It is null until its log is captured; the drain then reads the workflow inputs at the head of the
log, the commit (`ref:`) and the universe's `UPSTREAMBRANCH`, and sets the version of that branch
only when the commit is the failure's. An empty `UPSTREAMBRANCH` is devel in the `bioc` universe
(the version it builds then, as a `HEAD` source's is) and unknown in `bioc-release`. A version the
log does not establish stays null: the job is still at `/api/v1/jobs/{job}`, under no version.
`GET /api/v1/packages/…` sees a version set this way at once, and the drain returns the
`(bioc_version, repo)` pairs whose `checks.json` is to list such a failure, which the next tick
[writes](#who-writes-them-and-when).
Migration `0013` repaired the rows recorded before this: it forgets every failed build's version,
requeues the log of each one captured, and has each universe's newest observation recorded and
planned again (which publishes nothing that is already published).
`jobs` stays the newest observation's verdict per package and config.

Each new job queues a `log` capture, and a `check` capture when it has an artifact, in the same
transaction (`capture_queue`). `drain()` takes due rows, failed builds' logs first (they have no
`expires_at`, and their version waits on them), then soonest `expires_at` first, and copies:

- the GitHub Actions job log to `logs/{universe}/{job}.txt` (streamed above 16 MB), and the build
  environment read from it to `builds/{universe}/{job}.json`;
- the check artifact's text entries, fetched by range out of the zip, to
  `checks/{universe}/{job}.json`.

A pushed build's jobs and outputs are in the same tables and under the same keys, with its builder's id as both
`builder` and `universe`, and are never queued: [Logs and check output](#logs-and-check-output).

Logs and check output are stored gzipped under those same keys, with `Content-Encoding: gzip` in
the object's HTTP metadata ([#182](https://github.com/seandavi/bioc-infrastructure/issues/182)); the
routes send them on gzipped or decompress them for the client. A log above 16 MB is compressed as it
streams, into a multipart upload of 8 MiB parts. Each part, and the upload's start and end, counts
against the drain's budget, and the upload is started only when enough is left for the log's length;
one that fails is aborted even when the budget is spent. Captures copied in from the current
registry, or saved before #182, stay uncompressed and are read as they are. `builds/` manifests are
small and stay plain JSON.

A row whose object is already in the bucket is done without a GitHub call. A job or artifact
gone upstream (404/410 from the API) is `gone`, as is an artifact with no length or a zip that
does not parse. Any other failure, at any hop, a rate limit or a bad token included, stops the
drain: that row waits 15 minutes, doubling per attempt up to a day, and the rest are left for
the next drain. A log GitHub sends without a length is such a failure, not read as text.

A drain leases what it claims for ten minutes, under a token of its own, and writes a row only
while it still holds that lease and the row is pending; a drain that outlives its lease changes
nothing that another drain or `/admin/import-jobs` has since settled.

Every fetch (each redirect hop included) and every R2 call is a subrequest, and Workers Paid
allows 10,000 an invocation (`limits.subrequests` is not set in `wrangler.jsonc`). A drain counts
its own against a budget and stops short of it, releasing the rest of its batch with no attempt
counted (`out_of_subrequests`). The cron counts what refresh, poll, observe and the repository files spent and gives
the drain the rest, less a margin of 500 and what the steps after it are to have; by hand the default is 1,500. The cron drains 50 logs and 50 checks a tick, about 400 GitHub API calls an hour,
next to the current registry's ~2,400 on the same token (GitHub allows 5,000).

Capture needs the read-only GitHub token as the Worker secret `GITHUB_TOKEN`; without it the
drain does nothing and says so.

### Backfill from the current registry

Done on 2026-11-26, from an operator's machine (the Worker has no binding to the current
registry's bucket). Kept because every step is safe to repeat: re-run the copy and the import once
more just before the current registry stops, to pick up what it captured in between. `r2:` below is an rclone remote for the Cloudflare
account's R2.

1. Deploy, then `POST /admin/migrate` (0006 adds `job_runs` and `capture_queue`).
2. Copy the current registry's snapshots, captures and history into this bucket, server side:

   ```bash
   for p in obs logs checks builds history; do rclone copy "r2:bioc-prop/$p" "r2:bioc-registry/$p"; done
   ```

   `obs/` comes first: observations recorded before this change point at keys there.
3. Import the job history, marking what was copied as captured:

   ```bash
   rclone lsf -R --files-only r2:bioc-registry/logs > captured.txt
   rclone lsf -R --files-only r2:bioc-registry/checks >> captured.txt
   rclone copyto r2:bioc-registry/history/package_changes.parquet package_changes.parquet
   uv run --with duckdb --with httpx scripts/backfill-jobs.py package_changes.parquet --captured captured.txt --dry-run
   MAINT_KEY=… uv run --with duckdb --with httpx scripts/backfill-jobs.py package_changes.parquet \
     --captured captured.txt --base https://bioc-registry-next.seandavi.workers.dev
   ```

   The key is read from the environment only, never from the command line. `HEAD` jobs get no
   `bioc_version` (the file does not say which version devel was then).
4. Set the GitHub token, so the cron captures what is still pending:

   ```bash
   gcloud secrets versions access latest --secret=cdsci-github-actions-read-token --project=cdsci-infra \
     | tr -d '\r\n' | npx wrangler secret put GITHUB_TOKEN
   ```

## Retention

**Nothing is deleted yet**, and there is no code that would: what is due is only [reported](#the-dry-run)
([#388](https://github.com/seandavi/bioc-infrastructure/issues/388)). The policy is
[ADR 0022](https://github.com/seandavi/bioc-infrastructure/blob/main/notes/adr/0022-records-are-permanent-only-bytes-expire-whoever-built-them.md)'s, and `src/retention.ts` is its one
definition, a query per class that returns what is due, with key, bytes and reason:

| Class | Query | Due |
|---|---|---|
| Package files, `cas/` | `dueFiles()` | 90 days after the last thing that held the file let go of it |
| Job logs, `logs/` | `dueLogs()` | 18 months after the job finished, except the newest log of each builder, package, Bioconductor version and config |

Records, sources that were published and their `docs/` and `rendered/`, check output and build environments are kept forever, so
there is no query for them. Builders that `BUILDERS` (`src/record.ts`) gives the same `gh_repo_id` are one builder
under two names, so a build from bioc-package-builder replaces one from bioc-builder-toy. What holds a file, and until when:

- **A publication** holds its source forever, and each binary until a newer publication of the package replaces it.
  On the version's R line, that publication must have a binary for the platform: until then the old one is
  [still served](#repository-files).
- **A pushed build** holds its files until a newer build of the same builder, package and Bioconductor version is
  stored with files. One that only waits for a dependency (`outcome` `waiting`, rule `deps`) also lets go when its
  version closes: when the next version is released (`bioc_versions.released`).
- An unfinished build holds the files that have arrived, which only its record names.
- **A build of r-universe's that waited** (`waiting_files`) holds its files as a pushed build does: until r-universe
  shows another build in its place, or, while the gate holds it back, its version closes. It holds them from
  the moment `observe()` records it, by `wanted`, since a file can be in `cas/` before the build's own copy step runs.
  The foreign key to `cas_objects` is on `sha256`, set by that step, so it does not guard a file before then.

A build's own age never matters, nor who built it. `binary_checks` rows are records and hold nothing, but their foreign
key still refers to the file. A file that no row refers to is not returned: the policy has no rule for one.

What the queries need, besides what was there:

- `build_runs.bioc_version`, set when a build is pushed. The cron's `builds` step fills it where it is null and the
  record's branch is a version's, the rows of before included.
- `expired_at` on `build_files`, `published_artifacts` and `capture_queue`. An expired file's `sha256` moves to
  `expired_sha256`, which ends the row's reference to `cas_objects`. An expired capture stays `done`.
- `capture_queue.bytes` and, on a log's row, `env_bytes` for its build environment: sizes as stored, written with each
  capture. For what was stored before, after the deploy (about 1.27 million objects, 13 calls at 100 pages):

  ```bash
  for prefix in logs checks builds; do
    after=; while :; do
      r=$(curl -sf -X POST -H "x-maint-key: $MAINT_KEY" -G --data-urlencode "after=$after" \
        "https://bioc-registry-next.seandavi.workers.dev/admin/capture-sizes?prefix=$prefix&pages=100") || break 2
      echo "$prefix $r"; after=$(jq -r '.next // empty' <<< "$r"); [ "$after" ] || break
    done
  done
  ```

  Safe to repeat. It changes a row only when its size differs.

### The dry run

`src/cleanup.ts` makes two reports, keeps each as a row of `retention_reports`, and shows the newest on
[`/status`](#get-status). It writes nothing else, in the database or the bucket.

- **What is due**, by class and builder, in objects and bytes: once a day by the cron, or by `POST /admin/retention-report`.
  The policy's own queries are summed in PostgreSQL (`countDue()`). A report that fails is not repeated on the next tick but a day
  later, and the step is not ok until then. Measured on PostgreSQL 18 with 4 MB `work_mem` and one process: 1.8 s for the logs of
  430,000 jobs, none due; 7 s with 1,000,000 due logs besides; 6 s for the 300,000 files of 100,000 builds. Hyperdrive ends a query at 60 s.
- **Whether `cas/` and `cas_objects` agree.** The cron begins a comparison 30 days after the last one began and does 10 pages a
  tick, so about 62,000 objects take seven ticks; `POST /admin/store-check` does it by hand. It goes by name, page by page, and notes the
  last name compared, so it can stop anywhere. It reports objects without a row and rows without an object. Whatever is
  younger than a day is ignored, because a file is uploaded before its row is written. When the last page is compared, the
  orphans of every page are looked up again: one that has a row by now, or that a build still waiting wants, is dropped.
  **What is left are candidates**, as the report's `note` says: an old object can be adopted at any moment, by a push or by a
  waiting build's copy, so each must be verified again before anything is done about it. The first 100 names of each kind
  are in the route's answer and in the table:

  ```sql
  select finished_at, report->>'note' as note, report->'missing' as missing, report->'orphans' as orphans
  from retention_reports where kind = 'store' order by id desc limit 1;
  ```

## Pushing a build

[ADR 0021](https://github.com/seandavi/bioc-infrastructure/blob/main/notes/adr/0021-builders-push-finished-builds-the-registry-only-listens.md):
a builder delivers its own build, and keeps trying until it has a receipt. What it sends is
[build record v2](https://seandavi.github.io/bioc-infrastructure/build-record.html): one record per run
attempt, failed builds too, naming every package file built with its sha256. The registry reads
nothing from the builder's GitHub Actions run. bioc-package-builder (formerly bioc-builder-toy) pushes
today.

1. `POST /v1/builds` with the record. The answer lists the files the registry does not have.
2. `PUT /v1/builds/{id}/files/{sha256}` for each of them.
3. The same `POST` again. With nothing missing it answers `status: "stored"`: the receipt. A failed
   build that names no files gets it on the first call.

- **The allowlist** is `BUILDERS` in `src/record.ts`: per GitHub repository, its
  workflow, the branch that counts, the event and environment a pushing job must have, and the trust
  level (`report` or `publish`). A change to who may build is a pull request. The repository is known by its id,
  so it may move to another owner without a change here, and what it built before stays its own. Its name
  without the owner must stay the same: under another one it is another builder.
- **Identity.** The builder's job asks GitHub for an OIDC token (`permissions: id-token: write`) with
  audience `https://registry.bioconductor.org`, so it holds no secret. The registry checks the
  signature against GitHub's keys, the issuer, the audience and the dates (a minute of clock
  difference is allowed), then the repository, its id, the workflow file, the branch and the event
  (`workflow_dispatch`) against `BUILDERS`. The token's run and attempt must be the record's. A token is
  short-lived: ask for a new one when the registry answers 401 `expired`.
- **The job** that pushes must be in the GitHub environment its `BUILDERS` entry names
  (`environment: registry-push` for bioc-package-builder). Any job with `id-token: write` can get a
  token, and the environment is what tells the job that delivers from the others of the run.
- **One record per run attempt.** Records are compared as whole JSON values, fields the schema does
  not know included; key order and whitespace do not matter. A different record is a 409; a re-run of
  the workflow is another attempt, and so another build.
- **Limits.** A record is at most 1,000,000 bytes and names at most 64 files, each with an artifact
  name of its own; a package, version, file or artifact name is at most 255 characters. Files go
  through the Worker, so none may be over 100 MB (100,000,000 bytes); a record naming a larger one is
  refused with 413. A refused record is not recorded.
- **`stored` for a file** says that the bytes with that sha256 are here. For a file the registry
  already holds, a `PUT` answers 200 without reading its body: the store is addressed by content, so
  nothing sent can change it. The record's size is still checked against the stored object's.
- **What a file holds** is not looked at: a tarball that is not the package the record names is stored
  and gets its receipt. [Publishing](#publishing-a-pushed-build) checks that.
- **Trust** is the allowlist's ([`judge()`](src/record.ts)); the record's own `builder.trust` is
  ignored. It is lowered to `report` when the record's `source.git_url` is not
  `https://git.bioconductor.org/packages/{package}` (the builder takes any URL, forks included).
  `reasons` says so without repeating the URL: reasons are public.
- **Tables.** `build_runs`, one row per run attempt with the whole record, status, trust and reasons;
  `build_files`, each stored file keyed by artifact (two configs can build the same file name). The
  registry used to pull runs from GitHub itself, so older rows can have status `ingested`, `refused`
  or `failed` and no `received_at`. A push replaces a `refused` or `failed` one; an `ingested` one
  with the same record gets its receipt at once.

### Logs and check output

[#384](https://github.com/seandavi/bioc-infrastructure/issues/384). Once the record is recorded, the builder sends
what each of its jobs wrote, for every job in the record, `inherited` or not:

4. `PUT /v1/builds/{id}/jobs/{job_id}/log`: the job's log, gzipped.
5. `PUT /v1/builds/{id}/jobs/{job_id}/check`: for a job that has any, its check output, a gzipped JSON object of
   file name to text (`00check.log`, `00install.out`, `*.Rout`, `*.fail`, `00BiocCheck.log`, `build.log`).

- **They never hold a build up.** `stored` depends on package files alone, and a build that failed at `source`, which
  has none, is stored at once. `outputs_missing` lists every job in the record whose log has not arrived. No check output is ever
  listed, since a job may have none.
- **Sending again is safe.** Once an output is recorded, sending it again is a 200 that changes nothing, also after
  the log has expired. The row is written last, after the object and the build environment, and no transaction is
  open while R2 is read or written. An upload that dies therefore leaves no row, and at worst an object, which the
  next one overwrites. If two overlap, either may be the one kept.
- **Limits**, past which the answer is 413. The builder shortens what is larger, and says in the text how much it cut.

  | | Gzipped | Unpacked |
  |---|---|---|
  | `log` | 50 MB | 1 GB |
  | `check` | 24 MB | 16 MB of text, 4 MB per file, 10,000 files; 24 MB as JSON, escapes included |

- **What is stored** is unpacked within those limits and gzipped again: `logs/{builder}/{job}.txt`,
  `checks/{builder}/{job}.json` and, where the log names its dependencies, `builds/{builder}/{job}.json`. `/logs`,
  `/checks`, `/builds` and `/api/v1/jobs` answer for these jobs as for r-universe's. The text is a package's to
  choose, so it is served as plain text or JSON only, with `nosniff`.
- **Inherited jobs count.** When a push fails and only the run's last jobs are run again, every other job of the new
  attempt is inherited, and this is the only way their logs still arrive. GitHub lists an inherited job under a new
  id with its original times, so one real job can have two `job_runs` rows and two logs, one per attempt pushed. That
  is harmless, because pushed jobs are ordered by when they finished, then by id. Retention's newest log is the one
  under the higher id, whose text is the same, or the other while only that one has arrived; the spare goes 18 months
  after the job finished. `siblings` has one job per config, and an old run pushed again does not become the newest.
  `last_pass` takes only jobs that finished earlier, so never the same job under its other id.
- **Tables.** Every `POST` puts the record's jobs in `job_runs`, with `build_id`, unless they are there.
  An output's `capture_queue` row is written `done`, once it is in the bucket. `failure` is false for all of them: it
  means r-universe's failed build of a newer commit.
- **Nothing said about r-universe's jobs changes.** `checks.json`, gate decisions, `/status`'s capture queue and a job's
  `siblings` and `last_pass` are of one builder. Were a record to name a job of r-universe's, the routes give
  r-universe's.

A push publishes nothing, whatever the trust: a receipt means stored. `package_versions` and `docs/`
are not written either: they hold what publications serve, and the first writer of a row wins, so a
report must not write them.

A build whose files never all arrive stays `incomplete`; nothing removes it or raises an alarm yet.

## Publishing a pushed build

**No package is assigned to a builder yet**, so nothing is published from here.

`ASSIGNMENTS` in `src/record.ts` says which builder publishes a package in a Bioconductor version, one
line each (`{ package: "gesel", bioc_version: "3.25", builder: "bioc-package-builder" }`), changed by pull
request like `BUILDERS`. A build is published only when its builder is trusted to (`trust: "publish"`)
**and** assigned that package and version. Neither implies the other. While a package is assigned:

- r-universe's builds of it are still observed and recorded, and publish nothing, even when nothing of
  the builder's has passed yet, or its builder is not trusted to publish. The package keeps the
  publication it has until a newer version of the builder's passes.
- **Taking a package over, or giving it back, takes a version bump.** The version rule has no exception:
  the producer that takes over publishes nothing until it has a version newer than the published one. Not
  even a copy from bioconductor.org is replaced at its own version, as r-universe's builds may.
- Taking the line out gives the package back to r-universe. The first tick after the deploy plans the
  newest observation of each universe again, so a newer version r-universe already has is published
  then, without waiting for the next observation.

The list is copied to the table `assignments` by the cron's first step, and `publish()` and
`addBinaries()` check that table in their own transactions, so a Worker of before the change that is still
running cannot publish against it.

### What is trusted

**A package can misreport itself, as on r-universe. It must not be able to affect another package, and what
is missing or unknown is never read as good.** That is the line
([ADR 0021](https://github.com/seandavi/bioc-infrastructure/blob/main/notes/adr/0021-builders-push-finished-builds-the-registry-only-listens.md)),
and these are its limits:

- **The package's own word**, since the jobs that say it run the package's code: every check verdict and R
  version, and that a binary was built from the source it names. A package can pass itself, and pack
  something else than its commit holds, under its own name. No supervisor or signed manifest says otherwise.
- **The builder's workflow's word**, which package code cannot change: the run, the commit it was asked to
  build, what was skipped, where dependencies came from, how each job ended, the distribution.
- **Checked by the registry itself:** the branch, the commit against git.bioconductor.org, the package,
  the version, and what every published file is.
- **Never filled in.** A job every build must have (`source`, Linux and Windows x86_64, and macOS arm64 on a
  released R, that is, on the R line of the current release; the Bioconductor version decides which, never the
  record) that is absent, twice there, without a verdict or an R version, with a verdict not known here, or that says it passed when the job did not end in success, makes the build unpublishable. So does a
  platform whose dependencies could not be installed, when its job ends before it says its R version.
- **Archives** are refused when two programs could unpack them to two things: links and special files, a
  path twice (by case too, for Windows and macOS), a second DESCRIPTION, anything outside the package's
  directory, a zip whose directory is not whole or not what its DESCRIPTION's own header says, a tar that
  goes on after its end. And past the limits (`PUSHED` in `src/tarball.ts`): 1 GB unpacked, 50,000
  entries, 4 MB of names, 500 documents. r-universe's archives are read as before, without any of this.

### The rules

The cron's last step looks at up to 10 builds a tick, the one longest without a look first. Each goes
through these rules, in this order; the first that fails decides its outcome. Every result is in
`GET /v1/builds/{id}`, `publication.reasons`, and, once the version rule has let the version in, all but the
`binary/` ones in the package's gate decisions.

| Rule | What must be so | Else |
|---|---|---|
| `builder` | The builder is trusted to publish, and was when the build came in. | rejected; not looked at while its builds are reports |
| `source` | The source is the package's repository on git.bioconductor.org. | rejected |
| `branch` | `source.branch` is `devel` or the `RELEASE_x_y` of a version being built, by `bioc_versions`. | rejected |
| `assignment` | The package is assigned to this builder in that version. | not looked at |
| `attempt`, `inherited` | Run attempt 1, with nothing taken over from an earlier one. | rejected |
| `skip`, `subdir` | Nothing skipped, and not a subdirectory: null or `""` in the record. | rejected |
| `universe` | Dependencies came from the branch's own universe. | rejected |
| `evidence` | Every job a build must have says how it ended ([above](#what-is-trusted)). | rejected |
| `newest` | No newer build of the same commit that passes the rules above, whatever became of it. | superseded |
| `commit` | The commit is what git.bioconductor.org says the branch is at now. Asked at each look, and again right before the write. | superseded; waiting when git does not answer |
| `build-status`, `source-check`, `bioccheck`, `version-parse`, `version-gate` | The [gate](https://github.com/seandavi/bioc-infrastructure/blob/main/notes/adr/0011-one-propagation-gate-for-every-producer.md), as for r-universe, but for seeds (above). BiocCheck is advisory. | rejected |
| `source-tarball` | The stored tarball is that package and version, and has what serving it needs: `Title`, `Description`, `License`, `Author`, `Maintainer`, `NeedsCompilation`. | rejected |
| `deps` | The gate's dependency rule, on the tarball's own DESCRIPTION. | waiting |
| `binary/{config}` | That config's own job passed, and its file is an installed package (`Meta/package.rds`, `Built`) of that name and version, for that platform and the version's R line; with no platform in `Built`, it has no `libs/`; the record says it was built from this tarball. | **left out**, and the build published without it; waiting when the file cannot be read from the store |

- **Outcomes.** `waiting` is looked at again next tick; `superseded` and `rejected` are final: another
  build is another run. `published` is said once the repository's files are written; between the
  publication's transaction and that it is `waiting`, for the rule `files`. `null` is not decided:
  `reasons` then has the rules that need only the record. A file that cannot be read from the store, or an
  error here, is `waiting`, never a verdict; after errors in five looks in a row the build is `failed` and
  not looked at again. To try it again:
  `update build_runs set outcome = null, attempts = 0 where run_id = …`.
- **A field the record leaves out** fails its rule, and the detail says what the builder must add.
- **Binaries** go in r-universe's slots, under its file names, each by its own job's verdict: arm64's job
  decides about the arm64 file, whatever x86_64's said, and the other way round. A file without compiled code
  is for every architecture, or only for its own when another architecture's job did not pass. The `docker-*`
  ones are kept as evidence and neither read nor published. A builder builds for the version's own R line
  only, so the binaries r-universe adds for other R versions, and its wasm ones, are not there for an
  assigned package.
- **No Linux binary of a pushed build is published yet** (`LINUX_BINARIES` in `src/builds.ts`), so users on
  Linux compile an assigned package from source. The `linux-*` files are read and reported on like the
  others, and then left out. The [load check](#linux-binary-load-check) now runs each package apart;
  [what else must hold first](#before-a-pushed-builds-linux-binaries).
- **Metadata** comes from the tarball: vignettes from their `\VignetteIndexEntry` lines, the commit's
  date from the `git_last_commit_date` the builder writes, if `git_last_commit` is the commit. A published
  package stays in its repository; a new one is classified by `biocViews`.
- **Publishing** writes the tarball's documents to `docs/`, asks git once more, and calls `publish()`: one
  transaction for the `package_versions` row and the publication, whose row has the builder's id as `origin`
  and the build's as `build_id`. The repository's files follow. Every step can be repeated, and a call
  stopped anywhere is finished by the next. A build that fails holds up no other, and each has a budget of
  subrequests of its own; the repository's files and `status.json` are on none of theirs.

### Preview

`GET /admin/builds/preview` runs the same decision on stored builds as if each package were assigned to
its builder, goes on after a rule fails, and writes nothing. It looks at the branches the cron would, and at
no more builds a call than a tick does. Per build: `outcome` (`publish`, `waiting`, `superseded` or
`rejected`), `failed` (the rules that fail), `left_out` (the configs whose binary would not be published),
`reasons`, what would be published (`repo`, `archs`, `binaries`, `source`), `current`, and `slots`, as
`os|R|arch|distro`:

| `slots` | |
|---|---|
| `claimed` | what the record says it built (`docker-*` aside) |
| `served` | of those, what a reader of this registry's repository would get. Windows arm64 is stored and in no directory, so never here |
| `lost` | what such a reader gets now and would not any more |
| `bioconductor_org` | `{served, lost}`: the part of those two that bioconductor.org takes from this registry today, 3.25's Linux binaries. Its source, Windows and macOS files come from the current registry, whatever is assigned here |

```bash
after=; while :; do
  r=$(curl -sf -H "x-maint-key: $MAINT_KEY" "https://bioc-registry-next.seandavi.workers.dev/admin/builds/preview?after=$after") || break
  jq -r '.builds[] | [.id, .package, .version, .outcome, (.failed // [] | join(",")), (.left_out // [] | join(","))] | @tsv' <<< "$r"
  after=$(jq -r '.next // empty' <<< "$r"); [ "$after" ] || break
done
```

## Data catalog

`GET /data/datapackage.json` lists the bulk data products
([#345](https://github.com/seandavi/bioc-infrastructure/issues/345)), as a
[Data Package 2.0](https://datapackage.org/standard/data-package/) descriptor with one resource per product. Each has the
standard's `path` (the file's full address, since DuckDB cannot glob over HTTP), `format`, `mediatype`, `bytes`, `hash`
(`sha256:…`) and `schema` (the columns), and these of our own:

| Property | |
|---|---|
| `grain` | what one row is |
| `refresh` | how often the producer runs |
| `last_updated` | when the file was last written; a run that finds nothing new does not write it |
| `stability` | `transitional`: another product will replace this one |
| `schema_version` | raised when a column is renamed, removed, or changes its type or meaning |

**Each producer writes its own entry**, a JSON object beside its file: `history/package_changes.resource.json` for
`history/package_changes.parquet`. The route puts together the entries that `ENTRIES` in `src/index.ts` names, leaves out
one that is not there yet, and never lists the bucket.

The file is written first and described from what is then stored. For a moment, and for five minutes of cache, `bytes` and
`hash` can be those of the file before; if a run dies between the two, until the next run, which writes the entry whether
or not it finds anything new.

`registry-next / test` validates a sample: the producer's self-test leaves a small bucket, the Worker's own route makes its
catalog, and `frictionless` checks the descriptor, and the columns against the file. It does not count the bytes of a Parquet
file, and reports that as an error, so those two checks are off here and the self-test makes them itself.

```bash
uv run --script scripts/package_changes.py --selftest "$DIR"   # a new directory
node --experimental-strip-types scripts/sample-catalog.ts "$DIR"
uvx --from 'frictionless[pandas,parquet]==5.21.0' frictionless validate "$DIR/datapackage.json" --skip-errors byte-count,hash-count
```

## Package history (transitional)

`GET /data/history/package_changes.parquet` serves the current registry's package history file,
carried over so its readers keep working when that registry retires (#343). One row each time a
package's r-universe record changes, or the package disappears, in either universe. The columns
and the row rule are the current registry's, unchanged (`universe`, `obs_ts`, `package`,
`version`, `sha256`, `record_md5`, `removed`, `record`); `record` is r-universe's whole record as
JSON text, so its contents change when r-universe's do. Rows are sorted by `universe, package,
obs_ts` in row groups of 4,096, so a reader after one package reads only its part of the file.

`scripts/package_changes.py` rebuilds it from the `obs/` snapshots in this bucket, `.json` and
`.json.gz` alike (the workflow
`registry-next / package changes`, daily at 05:41 UTC, needing an R2 token that can write
`bioc-registry`). Each run takes only snapshots newer than the file's newest row. A run that cannot read
the whole file, or does not find it, fails and writes nothing: it never starts the history over. A snapshot
with no packages is taken for an upstream fault, not for the removal of every package: it is left out, and the
run warns with its key. The file it
started from is the current registry's, copied in on 2026-11-26; both registries archive the same
fields (`FIELDS` in `src/poll.ts`), so continuing it from this bucket's snapshots should add no
rows that the change itself did not cause.

```sql
-- DuckDB: one row per job, for one package
SELECT obs_ts, j.config, j.check, j.job
FROM 'https://registry.bioconductor.org/data/history/package_changes.parquet',
     unnest(from_json(record->'_jobs', '[{"job":"BIGINT","config":"VARCHAR","check":"VARCHAR"}]')) AS t(j)
WHERE universe = 'bioc' AND package = 'limma'
ORDER BY obs_ts;
```

It is r-universe's shape, not the registry's. The build history product (#347), one row per build
attempt from every builder, replaces it; then this file and its builder go.

## Workflow dispatch

GitHub's `schedule` slipped by 7 to 22 hours at an hourly cron, so the cron starts three of this
repository's workflows itself with `workflow_dispatch` on `main`
([ADR 0020](https://github.com/seandavi/bioc-infrastructure/blob/main/notes/adr/0020-bytes-bypass-the-worker-one-ingest-path-provenance-per-producer.md),
[#327](https://github.com/seandavi/bioc-infrastructure/issues/327)):

| Workflow | Dispatched when |
|---|---|
| `registry-next-binary-check.yml` | the devel version has compiled Linux binaries not yet checked in the image last used for their architecture (every one, before the first check), with `bioc_version` the devel version |
| `checks-publish.yml` | a release or devel revision moved since the last dispatch and none of that version's repository files is [due](#who-writes-them-and-when), or 6 hours passed |
| `registry-next-render-docs.yml` | a current source package of devel or the release has a [document](#rendered-documents) that the renderer has not tried, or missed over a day ago |

None is dispatched within an hour of its last dispatch (`workflow_dispatches` keeps the time,
and the revisions checks-publish was dispatched for), and each workflow's concurrency group makes
a run dispatched while one is going wait for it. A refused dispatch is recorded only as the step's
outcome on [`GET /status`](#get-status), and the next tick tries again; it never stops the cron.

The dispatch needs the Worker secret `GITHUB_DISPATCH_TOKEN`: a fine-grained personal access token
with access to `seandavi/bioc-infrastructure` only and the repository permission **Actions: Read
and write** (metadata read is added with it). It is not the capture token, which stays read-only.
Without it the three steps report `no_token` and nothing is dispatched. The maintainer creates the
token, stores it in Google Secret Manager as `cdsci-bioc-registry-next-dispatch-token`, then:

```bash
gcloud secrets versions access latest --secret=cdsci-bioc-registry-next-dispatch-token --project=cdsci-infra \
  | tr -d '\r\n' | npx wrangler secret put GITHUB_DISPATCH_TOKEN
```

## Linux binary load check

A compiled Linux binary is listed in `PACKAGES` only after it loads in the `bioconductor_docker`
image for its Bioconductor version and architecture
([ADR 0018](https://github.com/seandavi/bioc-infrastructure/blob/main/notes/adr/0018-linux-binaries-live-under-a-distro-arch-r-path-container-names-are-aliases.md)).
The workflow `registry-next / binary check`, [dispatched by the cron](#workflow-dispatch), resolves the image tag (`devel` for 3.25) to
per-architecture digests, then on x86_64 and aarch64 runs `scripts/binary-check.py`, which asks
`GET /api/v1/binary-checks/pending` for unchecked binaries and checks each in a container of its own,
from that image by digest:

1. **What it needs.** Its `Depends`, `Imports` and `LinkingTo`, version constraints included and
   recursively, from the image where the image's copy will do, else from r-universe's Linux binaries,
   Bioconductor's annotation and experiment data repositories and the image's CRAN.
2. **Its dependencies**, each installed once for the run, in a container of its own. One that does not install
   is tried once more, with 8 GB of memory instead of 3.
3. **The check.** A new container installs the binary into an empty library and runs `library()` in a new R
   process. Its exit code is the verdict, with the last 2,000 characters of its output for a failure. It can
   reach the internet, since a package may download a file each time it is loaded (waddR does).
4. **What did not load, once more**, 20 seconds later and in a new container. It is recorded as failed only
   when it fails both times. The log says when the second one passed.

**A failure of the machinery is no verdict.** Only two results are: that it loaded,
and that it did not, as the check's own script says with its exit code. For anything else the binary is not
recorded, the log says why, and a later run tries it again:

- a download, a dependency's installation or Docker failed, or the package's `DESCRIPTION` could not be read;
- the container did not start, or the kernel killed something in it, as it does over 3 GB of memory;
- it does not load, and its output (the last MB) says that a connection failed, a server had an error or there
  was no space (`AMBIGUOUS` in the script; a 404 is a failure). That is told from the text alone: a package that
  hides the reason is recorded as failed.

R has ten minutes to install the binary and ten more to load it, counted from when the container runs. Late twice is
recorded as failed, so that a package that hangs on a new image does not stay listed on an old result.

A binary that needs over 3 GB to load, or whose server is gone for good, is thus tried in every run. The
registry's list does not rotate: outside a change of image a handful are pending, and each one skipped is in the log.

**The run stays within the machine.** What stops for a limit stays pending, with that reason in the log:

| Limit | Value |
|---|---|
| Containers at once | One per CPU, as long as their memory limits fit in the machine's memory less 1.5 GB |
| A dependency's installation | 1 hour |
| Downloads by the script | 3 GB and 15 min for a file; 30 GB and 2 h, added up over all files, for a run |
| Downloaded files on disk | One per container at once: each is fetched when its turn comes and deleted after |
| Free disk | With under 5 GB, nothing new starts |
| New work | None after four hours. The second load of what has just failed is not new |
| Docker | 2 min for a container to start, 1 min for any other command |
| The image's download | 15 min |

When Docker does not confirm that a container is gone, the run takes no new work, reports what it has and
fails. Packages in a dependency cycle, and those that need them, are left out; the others are checked.

### What a package can do

Each container has a read-only image, a network of its own, no Linux capabilities, no way to gain privileges, an
unprivileged user, no secret or token, no Docker socket, and limits on memory, CPU, processes and time. It sees
its own file, the directories of the installed dependencies it needs, and a library of links to them, all
read-only, and writes only to its own `/tmp`, in memory. A dependency being installed can also write the directory
it is installed to, which no other container sees until it is done. The results file is written outside, by a
program that opens no package file; when a container's first process ends, so does everything it started.

**The network**, the same for a check and for an installation, reaches the internet and nothing nearer. Each
container is alone in a Docker network, where private, shared and link-local addresses, Azure's service address (168.63.129.16) and every address of the
machine itself are unreachable: other containers, the machine's own services, and the cloud's metadata. A
second container in that network, which runs nothing of a package's, sets those routes; the package's has no
privilege to change them. There is no IPv6. The one exception is the resolver, 1.1.1.1 unless `DNS` names
another. IPv4 broadcasts are not stopped either: they reach the machine's end of that one container's network, and so
any service there that listens for them. No other container is in that network, and nothing on a GitHub runner
listens for broadcasts that matters here, so the check adds no firewall rules. So:

- **A package can misreport its own result.** Its code runs in the process that is asked whether it loads.
  `ok` means that it says it loads, not that it is safe.
- **It can do the same to a package that depends on it**, whose process loads its code too, as it does for
  every user of that package. It reaches no other.
- **It can use the internet** as any program on a GitHub runner can, and send out what it sees: its own files
  and the installed dependencies, all public.
- **It can cost time.** Installing a dependency from source can use up to an hour of a CPU, or fill the
  machine's disk: what a container writes or downloads itself is not counted while it runs. What is then not
  checked stays pending; no verdict changes.
- The containers share the machine's kernel. A package that breaks out of one could forge the results of
  that run, but not reach the key, which is in another job on another machine.

That other job, `report`, runs no package code and holds the repository secret `REGISTRY_NEXT_MAINT_KEY`. It
asks `GET /api/v1/binary-checks/pending` itself, with the same architecture, image and limit, keeps only
well-formed results for binaries that list still names, and sends them to `POST /admin/binary-checks` in
batches of 25 (`scripts/binary-check-report.py`). Both jobs try a request again for about five minutes when the
connection fails or the registry answers with a 5xx, with the same body; a batch that still fails does not stop
the next ones, and fails the job. Recording and rewriting the repository's files are two steps: when the first
is done the repository is [due](#who-writes-them-and-when), and the cron does the second. A binary that newly enters the first `limit` pending
between the two jobs has its result dropped and is checked again next run. The workflow skips both jobs
while the secret is not set.

### Before a pushed build's Linux binaries

`LINUX_BINARIES` in `src/builds.ts` stays `false` until, besides the isolation above, these are settled:

- **What the check never sees.** A binary without compiled code, or whose source says `NeedsCompilation: no`,
  is listed without a load check. For r-universe's that rests on its build; for a pushed one, on the
  package's own word.
- **Which dependencies it is checked with.** They come from r-universe, not from this registry. Once a
  package is assigned, the build others are checked with is not the one that is served beside them.

### Trying it

```bash
# The tests: what a hostile package can reach, dependencies, and failures of Docker's, in real containers
BINARY_CHECK_IMAGE=bioconductor/bioconductor_docker:devel python3 -m unittest discover -s scripts
# The check itself, on this machine. DNS=<resolver> where the network does not let 1.1.1.1 through
IMAGE=bioconductor/bioconductor_docker@sha256:<digest> RECHECK=true LIMIT=5 JOBS=4 python3 scripts/binary-check.py
# A branch's check in GitHub Actions: posts nothing, and takes binaries already checked too
gh workflow run registry-next-binary-check.yml --ref BRANCH -f dry_run=true -f limit=150
```

`registry-next / test` runs the first on every pull request. The last one's results are the run's artifacts,
`binary-check-x86_64` and `binary-check-aarch64`.

## Rendered documents

A source package does not hold its reference manual, its citation as HTML or, often, its NEWS as plain text. They are
rendered from it ([#353](https://github.com/seandavi/bioc-infrastructure/issues/353)) by
`.github/workflows/registry-next-render-docs.yml`, which the cron [dispatches](#workflow-dispatch), and kept at
`rendered/{sha256 of the source}/manual.pdf`, `citation.html` and `NEWS`. The dev site serves them
([key contract](https://github.com/seandavi/bioc-infrastructure/blob/main/notes/ops/bucket-keys.md#package-documents)).

Help pages and `CITATION` files run the package's code, so, as for the [load check](#linux-binary-load-check), that happens away from
any credential:

| Job | Runs package code | Has the key | Does |
|---|---|---|---|
| `render` | yes, in containers without a network | no | asks what is [pending](#api), downloads each source, renders it (`scripts/render-docs-pending.py`) and uploads the results as an artifact |
| `report` | no | `REGISTRY_NEXT_MAINT_KEY`, the binary check's | checks and cleans the artifact, and sends each document or its failure to `POST /admin/rendered/…` (`scripts/render-docs-report.py`) |

**What `report` takes from the artifact:** only source packages that the registry, asked again, lists as pending, and in each only files
by their expected name, regular ones and no links, up to 64 MiB for a manual, 8 MiB for NEWS and 64 KiB for a citation (package pages take none over 50,000 characters). `render` has the same limits. A manual starts with
`%PDF-` and ends with `%%EOF`; the others are UTF-8, not blank and without a NUL. What does not pass is recorded as failed.

**The citation is HTML that the package's authors write,** and package pages include it. So `report` writes it anew: the tags of R's own
citations (`p em strong b i a br code sup sub`), no attribute but an `http(s)` `href`, and all text escaped. The elements `script` and
`style` are dropped with what is in them, of any other the text is kept, and tags nest 32 deep at most. One that the parser cannot read is recorded as failed. The dev site also sends it with a `Content-Security-Policy` that
runs nothing. These checks do not promise that:

- **a document is right.** The PDF is not parsed, and the package's own code can write any text and link into its own documents.
- **a PDF is safe.** It may hold links and actions of the authors', as on bioconductor.org today.

**Outcomes** are in `rendered_documents`, a row per source and document: `ok`, `none` (NEWS only: no NEWS file, or only blank ones), `failed` or
`missed`, these two with the `reason`. A failure is not tried again by the same renderer. `missed` says nothing about the package: it could not be downloaded, there was no
room for it on the disk, or a container did not start. It is tried again a day later, so it keeps neither the others waiting nor the workflow running. A source over 3 GB (four annotation packages of 3.25) is not downloaded and is recorded as failed. The counts are on
[`GET /status`](#get-status), a package's own outcomes in `rendered` at `/api/v1/packages/{bioc_version}/{package}`, and all failures:

```sql
select p.bioc_version, p.repo, p.package, r.doc, r.reason from rendered_documents r join publications p using (src_sha256)
where r.status = 'failed' and p.superseded_at is null order by 1, 2, 3;
```

**Making them again:** raise `RENDERER` in `src/rendered.ts` and deploy this Worker, once the change to the renderer is on `main`. Every current source is then pending
again, and the cron dispatches the workflow. Lowered again, it asks for nothing that a newer renderer has done. A new document replaces the old one. When the new renderer fails, the
document that an earlier one made stays, and is served, though the row says `failed`. A result of an older renderer than the row's is refused.

**Batches and backfill:** a run takes at most 300 source packages (45 minutes of starting new ones, 30 GB of downloads, 2 GB of documents, and 5 GB of the disk left free), and starts at most once an hour while something is
pending. So the backfill is the same thing as the steady state, in this order: 3.25 (devel), then 3.24 (the release), each by
repository (`bioc`, `books`, `data/annotation`, `data/experiment`, `workflows`). A source that both versions have is rendered once. With about 3,100 sources in 3.25 and 3,670 in
3.24, about 900 of them shared, that is 20 full runs or more, so about a day (an estimate: no run was timed in GitHub Actions yet). To stop it, `gh workflow disable registry-next-render-docs.yml`; the step
`dispatch/render-docs` is then not ok. 3.23 has no role any more, so it is rendered only by hand, one batch per run:

```bash
gh workflow run registry-next-render-docs.yml -f bioc_version=3.23 -f limit=500
```

On a machine with Docker, without sending anything (`RENDER_AGAIN=true` takes those rendered already too):

```bash
docker build -t bioc-render-docs -f scripts/render-docs.Dockerfile scripts
IMAGE=bioc-render-docs LIMIT=10 python3 scripts/render-docs-pending.py new-directory
IMAGE=bioc-render-docs python3 scripts/render-docs.py limma_4.0.1.tar.gz another-new-directory   # one tarball
```

## Development

```bash
docker run -d --name regnext-pg -e POSTGRES_PASSWORD=test -p 127.0.0.1:55432:5432 postgres:18
export DATABASE_URL=postgres://postgres:test@127.0.0.1:55432/postgres
npm ci
npm test            # each test file creates and drops its own database
npm run typecheck
```

The files of real builds are too large to keep here. To run the decision on some, in the same tests:

```bash
gh run download 50965836137 -R seandavi/bioc-package-builder -n delivery -D "$TMPDIR/runs/50965836137"   # one directory per run
DELIVERIES="$TMPDIR/runs" node --test --experimental-strip-types src/builds.test.ts
```

`npm run dev` needs the same URL as
`CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE`, and `MAINT_KEY` in `.dev.vars`.

## Operations

Deploys are manual, by the maintainer, from a clean checkout of `origin/main` (ADR 0019):

```bash
git worktree add --detach ../deploy origin/main && cd ../deploy/packages/registry-next
npm ci
npx wrangler deployments status   # an untagged active version may hold changes not on main
npx wrangler deploy --tag "$(git rev-parse --short HEAD)"   # only when no migration is pending: else go on below
```

When one is pending, do this instead of that last line. The schema is applied by the Worker itself, and
**before** the new code takes traffic: publishing and the repository files need it, while the code of before
runs on the new schema (migrations only add). A version that is uploaded and not deployed answers at its
preview URL, on the same database, bucket and secrets:

```bash
npx wrangler versions upload --tag "$(git rev-parse --short HEAD)"   # prints the Version ID and its preview URL
V=…   # the Version ID
curl -sf -X POST -H "x-maint-key: $MAINT_KEY" "https://${V%%-*}-bioc-registry-next.seandavi.workers.dev/admin/migrate"
npx wrangler versions deploy "$V@100%" --yes   # only when the migrations are applied
```

Call `/admin/migrate` from one place only: two calls at once can leave an `online` migration recorded and its
index missing. The answer lists the migrations that call applied; go on only when it is not an error (call it
again if it is) and the ids expected are in `schema_migrations`. The cron keeps running the deployed version
until the last line. That line does not change routes or cron triggers: a change to those in `wrangler.jsonc`
needs `wrangler triggers deploy` too.

The deploy that applies `0026_replan` has one more step. The Worker it replaces does not ask for packages to be
[planned again](#observing-r-universe) when it adds a dependency they wait for, and a tick it began can go on for
15 minutes after the deploy. So 20 minutes after the last line above, refresh once:

```bash
curl -sf -X POST -H "x-maint-key: $MAINT_KEY" "https://bioc-registry-next.seandavi.workers.dev/admin/refresh"
```

The next tick then plans every version whose `known` in the answer is a number; call it again for one that says
`failed`. Without this step the daily refresh does the same, up to a day later.

The deploy that applies `0028_repo_writes` goes from a Worker that writes repository files in every tick and in `/admin`
requests, without a [lease](#who-writes-them-and-when), to one that has it. The version to replace, and
to go back to, is `9fea2ce` (`npx wrangler deployments status` shows it), the last before
[#368](https://github.com/seandavi/bioc-infrastructure/issues/368), so this deploy also brings that change:

1. Before the last line above, stop everything else that writes through `/admin`: any loop, import or other maintenance by hand, and
   the binary checks. The loop must print `0` for each status; for anything else, an error included, wait and run it again. Cloudflare sets no end to an
   HTTP request, so nothing else guards against one that the old Worker is still at.

   ```bash
   gh workflow disable registry-next-binary-check.yml
   for s in requested waiting pending queued in_progress; do   # each counted by GitHub, over all runs
     echo "$s $(gh api "repos/seandavi/bioc-infrastructure/actions/workflows/registry-next-binary-check.yml/runs?status=$s" --jq .total_count)"
   done
   ```

   Then deploy, to 100%, never to a part of the traffic. The step `dispatch/binary-check` may be not ok until step 3.
2. Then wait. The new Worker's first tick writes no files: it takes the lease, and marks every repository. The old Worker's last tick
   began before it, so has ended when that lease runs out 20 minutes later. `/status` shows `rewrites` as `held` for
   two ticks. The third, as a rule, writes every repository from the database, which also puts right whatever overlap there ever was. What is
   published in that half hour shows after it.
   Every repository means those without a publication too, so also one that the old Worker's last tick was the first to publish to.
3. Check that `rewrites` is ok and that `due` in `GET /admin/status` is `[]`. Then `gh workflow enable registry-next-binary-check.yml`,
   and check 3.25, whose Linux binaries bioconductor.org serves from here: `gh workflow run registry-next-binary-check.yml -f dry_run=true -f limit=20` downloads and loads some and
   posts nothing, and `gh workflow run registry-next-install.yml` does the other platforms.

**Going back** to a version from before it. The old Worker ignores the lease and the marks, so stop the cron while the two change
places and until all is rewritten:

1. In the checkout set `"crons": []` in `wrangler.jsonc`, and run `npx wrangler triggers deploy`. Stop all other maintenance and
   the binary checks, as in step 1 above. They stay off until step 6.
2. Deploy the old version (`npx wrangler versions deploy <its Version ID>@100% --yes`; this can be done at once). It leaves the cron stopped.
3. Wait 35 minutes: Cloudflare takes up to 15 to stop a cron everywhere, and a tick begun then has up to 15 more. Then `generated_at` in
   `/status`, which a tick writes last, must be more than 20 minutes old, and step 1's loop above must again print `0` for each status. Otherwise go on waiting.
4. Only now, when nothing writes any more, take the list of what to repair, and from the database. `/status` does not have a
   repository without a publication, nor what was published after its last snapshot, and the old Worker does not know what is due:

   ```bash
   rm -f repair.txt
   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -At > repair.new <<'SQL'
   select bioc_version || '/' || repo from repo_writes
   union
   select v.bioc_version || '/' || r.repo
     from (select bioc_version from publications
           union select bioc_version from bioc_versions where universe is not null) v,
       (values ('bioc'), ('data/annotation'), ('data/experiment'), ('workflows'), ('books')) r(repo)
   order by 1;
   SQL
   [ $? = 0 ] && [ -s repair.new ] && mv repair.new repair.txt   # there is no repair.txt unless the query worked
   ```

   Without a `repair.txt`, stop and run it again: the cron must not come back before the repair. It has five lines for each version. Rewrite them all, one after the other, with the loop that the old version's README has under
   "Backfill", its first line being `for vr in $(cat repair.txt); do`. Run it once, from one place.
5. Run `delete from repo_writer` on the database, so that going forward again begins with step 2 above.
6. When the loop has ended for every line, `gh workflow enable registry-next-binary-check.yml`, check 3.25 as in step 3 above, and put
   the cron back: `"crons": ["*/15 * * * *"]` and `npx wrangler triggers deploy`. Other maintenance may go on.

The deploy that applies `0030_rendered_documents` needs nothing besides the usual order: the workflow file must be on `main` first (it is, in the
checkout to deploy from), then the upload, the migration through its preview URL, and the deploy. The next tick dispatches the first batch of
[rendered documents](#rendered-documents). Going back needs nothing either: the version before ignores the table, and no longer dispatches the workflow.

| Resource | Name |
|---|---|
| Worker | `bioc-registry-next`, custom domain `registry.bioconductor.org` |
| R2 bucket | `bioc-registry` |
| Hyperdrive config | `bioc-registry-db` (query caching disabled) |
| Database | `bioc_registry`, on the shared PlanetScale Postgres cluster |
| Database URL | Google Secret Manager, `cdsci-bioc-registry-database-url` |
| Maintenance key | Google Secret Manager, `cdsci-bioc-registry-next-maint-key`; the Worker secret `MAINT_KEY` |
| GitHub token (read-only) | Google Secret Manager, `cdsci-github-actions-read-token`; the Worker secret `GITHUB_TOKEN` |
| GitHub dispatch token (Actions write, this repository only) | Google Secret Manager, `cdsci-bioc-registry-next-dispatch-token`; the Worker secret `GITHUB_DISPATCH_TOKEN` |

### Lost database connections

The Worker's sessions through Hyperdrive are now and then closed with a statement in flight, most often where it
runs at IAD ([#372](https://github.com/seandavi/bioc-infrastructure/issues/372)), but elsewhere too
([#398](https://github.com/seandavi/bioc-infrastructure/issues/398)). Why is not known. The statement may have been
applied. A public route that only reads, and the routes of a [push](#pushing-a-build), whose writes change nothing
the second time, run it again on a new client, at most twice; then the answer is 503 with `Retry-After`. Any other
error is a 500, and so is a lost connection on `/admin`. The cron runs nothing again within a tick.

Each loss on those routes is one line in the Worker's log:
`{"event":"db_lost","step","attempt","colo","elapsed_ms","gave_up","error"}`. `colo` is where the request entered
Cloudflare; where the Worker ran is in the response's `cf-placement`. To count them:

```bash
python3 scripts/db-loss.py probe --minutes 20                    # what a client sees from here
npx wrangler tail bioc-registry-next --format json > tail.json   # then Ctrl-C
python3 scripts/db-loss.py count tail.json                       # what the Worker saw
```

The database answers on the Postgres ports only. A network that blocks outbound 5432 cannot reach
it with `psql`; the Worker always can, through Hyperdrive, and Google Cloud Shell works for
ad hoc SQL.

[Apache License 2.0](LICENSE)
