# bioc-checks

Build and check result pages for Bioconductor, built from registry-next's data
([#242](https://github.com/seandavi/bioc-infrastructure/issues/242)). **Status: pilot.** It is a
static Astro site served from its own Worker, apart from the bioconductor.org build. Paths below are
under `/checks`.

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
| `build.sh`, `check-base.sh` | the build for one path, and the check that no link escapes it ([below](#deploying)) |

## Development

```bash
npm ci
npm test            # lib.ts and the page scripts; no network
npm run build       # fetches checks.json for release and devel: ~7,000 pages in ~10 s
npx wrangler dev
```

## Deploying

Cloudflare Workers Builds deploys the `bioc-checks` Worker, which holds only these files: on a merge to
`main` that changes this folder, and when registry-next dispatches `checks-publish.yml` (a release or
devel revision moved, at most hourly, and at least every 6 hours;
[#327](https://github.com/seandavi/bioc-infrastructure/issues/327)). A branch that changes this folder
gets a preview at `https://<branch>-bioc-checks.seandavi.workers.dev/checks/`.

dev.bioconductor.org serves the pages at `/checks/`, through a service binding.

**The path is one setting.** `CHECKS_BASE` (default `/checks`) is the path in every link and the folder
in `dist/`. `build.sh` fails if a link escapes it. To serve the pages somewhere else, change it there,
and `isChecksPath` in `packages/edge/worker/src/keys.ts`, `BUILT` in the workflow and the package pages'
links (`checksUrl` in the site repository).

**Keep the time out of the pages.** Only files that changed are uploaded, so anything that differs on
every build belongs in a file of its own, as the build time does (`built.txt`). Write dates, not "3 days ago".

[Apache License 2.0](LICENSE)
