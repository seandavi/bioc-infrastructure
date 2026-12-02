# bioc-checks

Build and check result pages for Bioconductor, built from registry-next's data
([#242](https://github.com/seandavi/bioc-infrastructure/issues/242)). **Status: pilot.** It is a
static Astro site served from its own Worker, apart from the bioconductor.org build.

| Page | Path | From |
|---|---|---|
| Branches and repositories | `/` | every `checks.json` |
| Repository report: counts, per-platform verdicts, every package × config, with filters | `/{branch}/{repo}/` (`bioc`, `data-annotation`, `data-experiment`, `workflows`, `books`) | `packages/{version}/{repo}/checks.json` |
| Package: what users get, the gate's decision, the check matrix | `/{branch}/package/{pkg}/` | the same `checks.json` |
| One build job: check output by section, build environment against the last passing job, log | `/job/?id={job}` | `/api/v1/jobs/{job}`, `/checks/{job}`, `/builds/{job}`, read in the browser |

`{branch}` is `devel` or `RELEASE_x_y`, from `packages/versions.json`. Package names are unique
across a version's repositories, so a package path needs no repository. The package and
repository pages are static HTML; the job page is one static page because jobs accumulate
without bound.

Everything is read over HTTP from bioc-registry-next's documented routes, so nothing here
depends on the registry's source. Set `REGISTRY` to build against another registry.

## Layout

| path | what |
|---|---|
| `src/lib.ts` | pure helpers: config order and labels, a package's standing, the R CMD check log parser, dependency diff |
| `src/data.ts` | build-time reads of `versions.json` and every `checks.json` |
| `src/pages/` | the pages above, plus a 404 |
| `src/lib.test.ts` | `node:test` for `lib.ts` |

## Development

```bash
npm ci
npm test            # lib.ts, no network
npm run build       # fetches checks.json for release and devel: ~7,000 pages in ~10 s
npx astro preview
```

## Deploying

Manual, by the maintainer, as every Worker here: `npm run build && npx wrangler deploy`
(Worker `bioc-checks`, static assets only). The pages show the data as of the build, which the
header states; rebuild to refresh. ponytail: no scheduled rebuild yet. Add one, or rebuild on
registry events, when the pages have readers.

[Apache License 2.0](LICENSE)
