# The parts, as a picture

A picture of the new Bioconductor ecosystem: the domain names, Workers and buckets, with each box linking to its explanation

Since 2026-09-28 (about 20:09 UTC), `bioconductor.org` is answered by a Cloudflare Worker,
`bioc-site`, reading from an R2 bucket, also named `bioc-site`. The legacy server,
`master.bioconductor.org`, is still running and still produces the package repositories. The
Worker's bucket is refreshed from it every hour.


![The domain names, Workers and buckets of the new system, and what copies into what](../diagrams/ecosystem.svg)

## What each box is

| Box | What it is | Read more |
|---|---|---|
| `bioconductor.org`, `www.`, `next.` | Three hostnames answered by the same Worker, so they serve the same content | [Hosts](how-it-works.md#hosts) |
| `bioc-dev.cancerdatasci.org` | Serves pull-request previews of the site at `/_pr/<n>/` | [Hosts](how-it-works.md#hosts) |
| Worker `bioc-site` | Answers each request from the site build first and the mirror second. It applies redirects and caches responses at the edge | [Serving](how-it-works.md#serving), [Edge cache](https://github.com/seandavi/bioc-infrastructure/blob/main/notes/ops/cache.md) |
| R2 `bioc-site` | The private bucket the Worker reads. It holds the mirror of master's package repositories and every site build | [Terms](how-it-works.md#terms) |
| `master.bioconductor.org` | The legacy server. The mirror is copied from it | [Terms](how-it-works.md#terms) |
| Worker `bioc-registry`, R2 `bioc-prop`, `bioc-registry.seandavi.workers.dev` | The registry: observes r-universe, applies the propagation gate and publishes its own repository. It is not in the path that serves `bioconductor.org` | [Propagation gate](propagation-gate.md), [Registry switch](https://github.com/seandavi/bioc-infrastructure/blob/main/notes/plans/registry-switch.md) |
| Worker `bioc-prop` | A stub that returns a 301 redirect to `bioc-registry` | [Cloudflare account migration](https://github.com/seandavi/bioc-infrastructure/blob/main/notes/plans/cloudflare-account-migration.md) |
| r-universe | Builds most Windows and macOS binaries and supplies package metadata | [Publishing](how-it-works.md#publishing) |
| `Bioconductor/bioconductor.org` | The upstream git repository for prose pages and assets | [The site](how-it-works.md#the-site) |
| OSN archive bucket | Holds package archives for releases 3.22 and older. `packages.bioconductor.org` redirects to it | [R2 migration](https://github.com/seandavi/bioc-infrastructure/blob/main/notes/records/r2-migration.md) |
| GCS `bioc-u24-logs`, Analytics Engine | Per-request logs delivered by Logpush, and request metrics | [ADR 0003](https://github.com/seandavi/bioc-infrastructure/blob/main/notes/adr/0003-request-logging-after-the-cloudflare-cutover.md) |
| `bioc-sync`, `bioc-reconcile` | Hourly copy of master into R2, and a weekly checksum check of R2 against the local copy | [Publishing](how-it-works.md#publishing), [Scheduled jobs](https://github.com/seandavi/bioc-infrastructure/blob/main/notes/ops/ci.md#scheduled-jobs-outside-github-actions) |
| Site CI (`astro.yml` on seandavi/bioconductor.org) | Builds the site with Astro on every push to `astro`, every pull request, every sync from Bioconductor/bioconductor.org `devel` and the nightly data refresh, and publishes it to R2. bioc-website's CI still builds the fallback | [The site](how-it-works.md#the-site) |
| Health and parity checks | Daily comparison of `bioconductor.org` with master, and a health check | [Scheduled jobs](https://github.com/seandavi/bioc-infrastructure/blob/main/notes/ops/ci.md#scheduled-jobs-outside-github-actions) |
| `bioc-traffic` | Classifies requests in the logs by traffic class and computes package download statistics and traffic rollups from them. It writes the `/packages/stats/` file tree on a daily timer and uploads it, `.tab` files and HTML pages, to R2, where the Worker serves them | [Traffic report](https://github.com/seandavi/bioc-infrastructure/blob/main/notes/records/traffic-2026-09-30.md) |

The page [How bioconductor.org works](how-it-works.md) has the full request order, the
glossary and the caching rules. If something looks wrong, see
[Reporting a problem](https://seandavi.github.io/bioc-infrastructure/report.html).

*Drawn from the repository docs, not from the live Cloudflare account. Other
`bioconductor.org` subdomains (git., support., code. and so on) are not shown.*
