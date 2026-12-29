# bioc-checks

Build and check result pages for Bioconductor, built from registry-next's data
([#242](https://github.com/seandavi/bioc-infrastructure/issues/242)). **Status: pilot.** It is a
static Astro site served from its own Worker, apart from the bioconductor.org build.

| Page | Path | From |
|---|---|---|
| Package search over every branch and repository, and the list of repositories | `/` | every `checks.json`; the search reads `packages.json`, below, in the browser |
| Repository report: counts, per-platform verdicts, every package × config, with filters kept in the address (`?f=never&q=affy&m=name@host`, where `m` is the maintainer's name or email) | `/{branch}/{repo}/` (`bioc`, `data-annotation`, `data-experiment`, `workflows`, `books`) | `packages/{version}/{repo}/checks.json`; maintainers from the registry's `VIEWS` and its newest r-universe snapshot (`/v1/observations`) |
| Package: why the gate turned the version down and the failed job to open first, what bioconductor.org has and its page there, what the registry published, the gate's decision, the check matrix | `/{branch}/package/{pkg}/` | the same `checks.json`, and bioconductor.org's source `PACKAGES` |
| One build job: check output by section, build environment against the last passing job, log | `/job/?id={job}` | `/api/v1/jobs/{job}`, `/checks/{job}`, `/builds/{job}`, read in the browser |

`/packages.json` is the search index the build writes: the name of every package the registry has a
record of, by branch and repository (about 110 KB, 41 KB compressed). It is fetched on the first
search. Without JavaScript the search and the filters are hidden and the totals are plain text; the
repository pages still list every package. The job page needs JavaScript, and says so.

`{branch}` is `devel` or `RELEASE_x_y`, from `packages/versions.json`. Package names are unique
across a version's repositories, so a package path needs no repository. The package and
repository pages are static HTML; the job page is one static page because jobs accumulate
without bound.

Everything is read over HTTP from bioc-registry-next's documented routes, so nothing here
depends on the registry's source. Set `REGISTRY` to build against another registry.

**What users can install is only ever said from bioconductor.org's own `PACKAGES` files.** The
registry is not what `BiocManager::install()` uses yet, so a package it has not published may well
be on bioconductor.org. A 404 for either source shows as "no records" or "unknown"; any other error
fails the build, and the pages published before it stay up.

## Layout

| path | what |
|---|---|
| `src/lib.ts` | pure helpers: config order and labels, a package's standing, its problems and the failed job to open first, the package search, the R CMD check log parser, dependency diff |
| `src/data.ts` | build-time reads of `versions.json`, every `checks.json` and bioconductor.org's `PACKAGES` |
| `src/pages/` | the pages above, `packages.json`, and a 404 |
| `src/lib.test.ts` | `node:test` for `lib.ts` |
| `src/index-page.test.ts` | `node:test` for the front page's search script, run against a stub of the page |
| `src/no-script.test.ts` | `node:test`: no page has a control that needs a script to work, and the filter script turns the totals into buttons |
| `publish.sh`, `check-base.sh` | build for `/checks/` and publish to a site bucket ([below](#publishing-to-the-site-bucket)) |

## Development

```bash
npm ci
npm test            # lib.ts, the page scripts, publish.sh; no network
npm run build       # fetches checks.json for release and devel: ~7,000 pages in ~10 s
npx astro preview
```

## Deploying

Manual, by the maintainer, as every Worker here: `npm run build && npx wrangler deploy`
(Worker `bioc-checks`, static assets only). The pages show the data as of the build, which the
header states; rebuild to refresh. ponytail: no scheduled rebuild yet. Add one, or rebuild on
registry events, when the pages have readers.

## Publishing to the site bucket

The dev environment of bioconductor.org serves these pages at `/checks/`, from the `checks/` keys
of its bucket ([bucket key contract](https://github.com/seandavi/bioc-infrastructure/blob/main/notes/ops/bucket-keys.md)).

```bash
CHECKS_BUCKET=bioc-web ./publish.sh     # or: npm run publish:checks
```

`publish.sh` builds with `CHECKS_BASE=/checks` (Astro `base`; every link goes through
`import.meta.env.BASE_URL`), runs `check-base.sh` to fail on any link that escapes `/checks/`,
then `rclone sync --checksum dist/ <remote>:$CHECKS_BUCKET/checks/`. The prefix is overwritten
in place, and pages the build no longer has are deleted. It refuses to run when `CHECKS_BUCKET`
is unset or is `bioc-site`, production's bucket. Without `CHECKS_BASE` the build is the one the
`bioc-checks` Worker serves at `/`, unchanged.

CI publishes it when registry-next dispatches the workflow (a release or devel revision moved, at
most hourly, and at least every 6 hours; [#327](https://github.com/seandavi/bioc-infrastructure/issues/327)),
and on every change under `packages/checks/` (`.github/workflows/checks-publish.yml`). The credential is the `R2_WEB_*` secrets: an R2 token
with object read and write on `bioc-web` only, nothing else. Pages show the data as of the
build, which the header states.

[Apache License 2.0](LICENSE)
