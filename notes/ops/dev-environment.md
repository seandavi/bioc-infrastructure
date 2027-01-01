# Dev Environment: What Runs Where

*last changed 2026-12-30*

bioconductor.org now runs as two environments built from one codebase. **Production**
(`bioconductor.org`) keeps serving the site as it is, with master's files behind it.
**Dev** (`dev.bioconductor.org`) runs the end state: no master, package files from the
registry, and a bucket of its own. Dev is where the standalone site
([#252](https://github.com/seandavi/bioc-infrastructure/issues/252)) gets built, and comparing
it against production and master shows what is still missing before master can be turned off
([#3](https://github.com/seandavi/bioc-infrastructure/issues/3)). Setup is tracked in
[#307](https://github.com/seandavi/bioc-infrastructure/issues/307). The rules for deploys are
[ADR 0019](../adr/0019-workers-builders-and-content-deploy-on-their-own.md) (draft, in use).

<a id="fig-dev-environment"></a>

![Sources on the left (master, the bioconductor.org repository's astro branch, bioc-infrastructure's checks pages, registry-next) feed jobs (bioc-sync, astro.yml, checks-publish) that write two R2 buckets: bioc-site for production and bioc-web for dev. The bioc-site Worker reads bioc-site and serves bioconductor.org. The bioc-site-dev Worker reads bioc-web, plus releases up to 3.22 from bioc-site, and serves dev.bioconductor.org. registry-next serves Linux binaries to production now and package repositories to dev later.](../diagrams/dev-environment/dev-environment-light.svg)

*Figure 1. What runs where, 2026-12-15. Blue lines are the production path, green the dev path, amber the legacy side, violet the registry. Dashed lines are planned, not running yet.*

## The two environments

| | Production | Dev |
|---|---|---|
| Hostname | `bioconductor.org` (also `www`, `next`) | `dev.bioconductor.org` |
| Worker | `bioc-site` | `bioc-site-dev`, the same code with `SITE_ENV=dev` |
| Bucket it serves from | `bioc-site` | `bioc-web` (new), plus `bioc-site` for releases up to 3.22 only, read-only |
| Site pages | content pages from the `bioc-content` Worker; package pages, search and a few pages that need package data from the build `site/latest` points to | the same, from `bioc-content-dev` and `site/dev` ([which is which](bucket-keys.md#content-worker)) |
| Package files for 3.23 and later | master's copy, synced hourly | registry-next (planned); a 404 until then |
| Check results | BBS reports under `/checkResults/`, from master | the checks pages under `/checks/` |
| Missing file | falls back to master's copy | 404, so every gap shows |
| Search engines | indexed | `noindex`, and `robots.txt` disallows everything |

## Who writes what

| Job | Where its code lives | Writes | When |
|---|---|---|---|
| `bioc-sync` | this repo, `packages/edge` | master's docroot into `bioc-site` | hourly, on the operations host |
| `astro.yml` | `seandavi/bioconductor.org`, `astro` branch | a site build into `bioc-site`, then moves `site/latest` | on merge to `astro` |
| `astro.yml`, dev step | same | a site build into `bioc-web`, then moves `site/dev` | planned |
| `checks-publish` | this repo, `packages/checks` | the `bioc-checks` Worker, by starting its Cloudflare build | dispatched by registry-next when a revision moves (at most hourly, at least every 6 h). Cloudflare also builds on a merge that changes the folder |
| download statistics | this repo, `packages/traffic` | `packages/stats/` in `bioc-site` | nightly |

Each job writes only to its own keys ([bucket key contract](bucket-keys.md)). The dev
credential can write `bioc-web` and nothing else.

## Who deploys what

| What | How | Who |
|---|---|---|
| `bioc-site-dev` | Cloudflare Workers Builds, on a merge to `main` that changes the Worker. Once it sees that deploy succeed, [edge / dev check](https://github.com/seandavi/bioc-infrastructure/actions/workflows/edge-dev-check.yml) requests known URLs and installs a package | automatic |
| `bioc-site` (production) | `wrangler deploy` from a clean checkout of `main` | by hand, until production follows dev ([#309](https://github.com/seandavi/bioc-infrastructure/issues/309)) |
| Site content and pages | merging to `astro` in `seandavi/bioconductor.org` | content editors and the maintainer |
| Scheduled jobs | units on the operations host, running from a clone of `main` | follows `main` |

Agents may deploy dev without asking. Migrations, DNS, new buckets, credentials and deleting R2
data still need the maintainer.

## Where each kind of work goes

| You want to change | Work in | Track |
|---|---|---|
| A page's content | `seandavi/bioconductor.org`, `astro` branch | |
| How pages are rendered | the same repository | `track:dev` if it is for the standalone site |
| Routing, redirects, which bucket answers | this repo, `packages/edge/worker` | `track:prod`, `track:dev`, or both |
| Package data, the propagation gate | this repo, `packages/registry-next` | `track:dev` |
| The registry's command-line client | this repo, `packages/registry-client` | `track:dev` |
| Check result pages | this repo, `packages/checks` | `track:dev` |
| Sync, logs, statistics, health | this repo, `packages/edge`, `packages/traffic`, `packages/health` | `track:prod` or `track:ops` |

## The order of work

1. **Fill dev.** The site build publishes `site/dev`
   ([#307](https://github.com/seandavi/bioc-infrastructure/issues/307)), and registry-next serves the
   package repositories for 3.23 and later ([#252](https://github.com/seandavi/bioc-infrastructure/issues/252)
   phases 2 to 4).
2. **Compare.** URL diffs of dev against production and master. Every difference becomes a fix or
   a deliberate decision ([#308](https://github.com/seandavi/bioc-infrastructure/issues/308) lists
   the content with no source yet).
3. **Make production follow dev.** Deploy checks and a promotion step
   ([#309](https://github.com/seandavi/bioc-infrastructure/issues/309)).
4. **Cut over.** `bioconductor.org` takes dev's configuration, which is a change of settings, not
   of code. `bioc-site` stops syncing and stays as the frozen archive.
5. **Turn off master** ([#3](https://github.com/seandavi/bioc-infrastructure/issues/3)).
