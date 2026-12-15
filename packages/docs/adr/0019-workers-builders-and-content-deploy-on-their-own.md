# 0019 — Workers, builders and content deploy on their own, automatically

- **Status:** Draft, in use. While it is a draft, this ADR is edited in place and each edit is
  dated under [Revisions](#revisions). It becomes Accepted, and immutable, when the evidence under
  [What would settle it](#what-would-settle-it) is in.
- **Date:** 2026-12-15
- **Revisits:** the repository rule "CI never deploys a Worker. Deploys are manual, by the
  maintainer" (`AGENTS.md`), and the manual deploy sections of the package READMEs
- **Related:** [ADR 0014](https://seandavi.github.io/bioc-infrastructure/adr/0014-one-platform-repo-the-website-build-and-manifest-stay-separate.html)
  (repository layout),
  [ADR 0015](https://seandavi.github.io/bioc-infrastructure/adr/0015-the-registry-writes-bytes-a-publisher-writes-projections.html)
  (the registry writes bytes, a publisher writes projections),
  [ADR 0016](https://seandavi.github.io/bioc-infrastructure/adr/0016-the-standalone-site-is-the-astro-branch-fed-by-the-registry.html)
  (the standalone site)

## Context

The standalone site ([ADR 0016](https://seandavi.github.io/bioc-infrastructure/adr/0016-the-standalone-site-is-the-astro-branch-fed-by-the-registry.html),
[#252](https://github.com/seandavi/bioc-infrastructure/issues/252)) is moving to its own
environment, `dev.bioconductor.org`, with its own Worker deployment and its own R2 bucket. That
lets it change quickly while production keeps serving, and while master still exists to compare
against. Changing quickly needs deploys that don't wait for a person.

As of 2026-12-15:

- Every Worker (`bioc-site`, `bioc-registry-next`, `bioc-checks`) is deployed by hand with
  `wrangler deploy`. The last three `bioc-site` deployments carry no tag or message, so which
  commit is live can't be read from the deployment list.
- The scheduled jobs on the operations host run from a clone of `main` that is pulled by hand. It
  was 11 days behind `main` that day.
- The site's content and its builder share the `astro` branch of `seandavi/bioconductor.org`, and a
  merge there is a production deploy. The checks pages and the download statistics are built in
  this repository.
- Agents make most changes here. Deploying should not need the maintainer.

Three kinds of change move through this system, at different rates, from different places. Today
nothing says how they may depend on each other, so a deploy of one can break another without any
test noticing.

## Decision

### Three kinds of change

| Kind | What it is | Where it lives | What it produces |
|---|---|---|---|
| **Worker** | Code that answers requests: routing, redirects, which bytes to serve | this repository (`packages/edge/worker`, `packages/registry-next`) | a deployed Worker version |
| **Builder** | Code that turns data and content into files | the site build in the `astro` branch; the checks build, the publisher and the statistics generator here | files under documented R2 keys, then a pointer move |
| **Content** | Prose, `config.yaml`, assets and data files that editors change | the `astro` branch, owned by path | nothing by itself: its builder runs |

### They meet only at documented interfaces

| From → to | Interface | Documented in |
|---|---|---|
| Content → builder | frontmatter, the components content may use, the fields of `config.yaml` | the site repository |
| Builder → Worker | **the R2 key contract**: build prefixes, pointers (`site/latest`, the dev pointer), `_routes.json`, the special files (404 page, `config.yaml`, `bioc-version`), `checks/` | this repository, one page per bucket |
| Registry → builders | the HTTP API | `src/openapi.ts` in registry-next |
| Worker → users | public URLs and redirects | [ADR 0013](https://seandavi.github.io/bioc-infrastructure/adr/0013-redirects-land-on-content-or-they-go.html), the parity known-differences file |

This extends the existing seam rule (packages meet only through documented R2 keys and HTTP
artifacts) to content and to the site repository.

### No change needs two kinds to deploy at once

A change to an interface goes in three steps, each its own pull request, each deploying alone:

1. **Expand.** The consumer learns the new form and still accepts the old one.
2. **Migrate.** The producer switches to the new form.
3. **Contract.** The consumer drops the old form.

A content change never needs builder code in the same pull request unless both are in one
repository and one build. Content and builder share the `astro` branch, so a change to both is one
pull request and one build, which is the only exception.

### Deploys are automatic, and agents run them

- **Workers deploy through Cloudflare Workers Builds** (the repository connected to each Worker,
  with a root directory and build watch paths per package). No credential for deploying lives in
  GitHub.
- **A merge to `main` deploys the dev environment** (`wrangler deploy --env dev`). Branches other
  than `main` may get previews of the dev Worker only.
- **Production follows dev, with the same commit, after the checks on dev pass.** Deploying
  production from a laptop is for a rollback only.
- **Builders publish from CI** after their checks pass, by writing their keys and then moving their
  pointer. CI writing to R2 is not a Worker deploy. Content follows its builder.
- **The operations host follows `main`.** Each scheduled unit pulls `main` (fast-forward only)
  before it starts, never during a run, and only a commit whose CI on `main` passed.
- **Agents deploy without asking**, through these paths. The maintainer approves the things in the
  next list.

### What still needs the maintainer

- A database migration that the running code can't tolerate (registry-next applies its Postgres
  migrations by hand today)
- A change to a Cloudflare Workflow class while instances may be in flight (the release roll can
  wait 72 hours for approval)
- DNS changes (in `Bioconductor/dns`), new buckets, new credentials, and deleting R2 data
- The production cutover itself ([ADR 0016](https://seandavi.github.io/bioc-infrastructure/adr/0016-the-standalone-site-is-the-astro-branch-fed-by-the-registry.html))

### What CI has to prove

Before a deploy:

1. Each package's tests and type checks, and `./check-seams.sh`.
2. **Key-contract tests on both sides.** The Worker's tests run against a fixture tree that follows
   the key contract. Each builder's CI checks that its output follows it.

After a deploy to dev, before production follows:

3. A fixed URL set drawn from the access logs: status, content type, redirect target.
4. `parity.sh` against dev, with its hostnames swapped.
5. `BiocManager::install()` against dev.

A failure stops production from following, and opens an issue.

## Consequences

- The maintainer stops being the deploy step. Their review moves to the interfaces and to the
  list above.
- Every Worker deploy traces to a commit.
- CI carries more weight. The key-contract tests and the checks after a deploy are new work, and
  the first thing to build.
- Dev and production stay one codebase on `main`. They differ by configuration (a Wrangler
  environment, a bucket, whether the mirror fallback is on), never by a long-lived branch.
- The `AGENTS.md` rule changes from "CI never deploys a Worker" to "Workers deploy through Workers
  Builds; production follows dev". That change lands with the first Worker connected, not with this
  draft.

## Open, to settle with practice

- **How production follows dev.** Candidates: the checks on dev fast-forward a `prod` branch that
  the production Worker's build watches (credentials stay in Cloudflare), or production uploads a
  version and the checks promote it. Try the first.
- **Whether previews isolate R2.** Cloudflare's documentation states automatic isolation only for
  Durable Objects and Containers, and says to override bindings in the preview settings. Until
  that is verified, previews are off for any Worker bound to a production bucket.
- **Gradual rollout.** Cloudflare can split traffic between versions. Start at 100% with an
  automatic rollback on a failed check, and add a percentage step if a regression gets past the
  checks.
- **Where the key contract lives for the site repository's CI**, which can't import this
  repository: a published fixture, or a vendored copy that a check compares.
- **registry-next migrations in the pipeline**, run before the code that needs them.

## What would settle it

Accept this ADR when the dev Worker, the checks build and the site build have each deployed
automatically for two weeks, and record for that period:

- deploys per kind, and the time from merge to live
- regressions on dev, and how many the checks caught before production followed
- rollbacks, and interface changes done as expand, migrate, contract

## What would reverse it

If regressions reach production that the checks after a deploy should have caught, and adding
checks doesn't close the gap, production goes back to a manual promotion while dev stays
automatic.

## Revisions

- 2026-12-15: first draft.
