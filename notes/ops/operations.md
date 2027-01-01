# Operations: who runs what, runbooks, open decisions

*2026-09-30*

This page is for whoever has to keep `bioconductor.org` running on the new stack. How a
request is answered and how content is published is on
[how bioconductor.org works](how-it-works.md); this page covers who operates each part,
what to do when something breaks, what is waiting on a decision, and the biggest risks.
Facts here were checked on 2026-09-30; the units, runbook paths and site-build fallback were
rechecked on 2026-12-01.

## Who operates what

**One person operates the new stack: Sean Davis ([seandavi@gmail.com](mailto:seandavi@gmail.com)).
No backup operator is named anywhere.** If Sean Davis is unavailable, nobody else has documented
access to the Cloudflare account, the sync host, or the credentials the sync uses.

| Component | Where it runs | Operated by | How a failure is noticed |
|---|---|---|---|
| `bioconductor.org` DNS zone, `bioc-site` Worker, R2 bucket `bioc-site` | Cloudflare, on a personal account. Moving to a Bioconductor account is [deferred](../plans/cloudflare-account-migration.md) | Sean Davis | bioc-edge [`health.yml`](https://github.com/seandavi/bioc-infrastructure/actions/workflows/edge-health.yml), daily, from GitHub Actions |
| `bioconductor.org` DNS records | YAML in [Bioconductor/dns](https://github.com/Bioconductor/dns), applied to the Cloudflare zone by octoDNS when a PR merges. See [change a DNS record](#change-dns) | Bioconductor core team: lshep, vjcitn, jwokaty, seandavi (code owners; two approvals per change) | The repo's nightly drift check fails when Cloudflare and the YAML disagree |
| Registrar and the Route53 zone kept as the DNS rollback target | AWS | Not recorded on this site | None |
| `bioc-sync` (hourly), `bioc-reconcile` (weekly, Sunday 04:00) | systemd user units on onclappc02, running from the ops clone `/data/davsean/bioc-ops/bioc-infrastructure/packages/edge` | Sean Davis | A GitHub issue in bioc-infrastructure titled `bioc-sync.service is failing` (or `bioc-reconcile…`), opened or commented on by `bioc-notify@` |
| `bioc-ops-pull` (every 20 min): moves that ops clone to the tip of `main` once its CI passed | systemd user unit on onclappc02 | Sean Davis | The same `bioc-notify@` issue. It also fails while CI on the tip of `main` is red |
| `bioc-logpush-check` (daily 07:15 local) | systemd user unit on onclappc02, from `/data/davsean/bioc-ops/bioc-infrastructure/packages/traffic` | Sean Davis | The same `bioc-notify@` issue in bioc-infrastructure |
| Site build and publish (`site/<id>`, `site/latest`) | GitHub Actions on the `astro` branch of seandavi/bioconductor.org (`astro.yml`), on every push to `astro`, every sync from `devel` and the nightly data refresh. bioc-website's `site.yml` still builds as the fallback, with its `PUBLISH_LATEST` off | Sean Davis | A red [`astro.yml` run](https://github.com/seandavi/bioconductor.org/actions/workflows/astro.yml); a conflicted or failing `devel` sync opens a PR in seandavi/bioconductor.org |
| Site data snapshot (`_ci/site-data.tar.zst`: the package data the build reads) | R2. Package data refreshed nightly by `bioc-site-packages`; prose for the fallback build by `bioc-site-refresh` on every upstream push | Sean Davis | Both open an issue on failure |
| bioc-registry Worker (not in the serving path) | Cloudflare, deployed by hand with `wrangler deploy` | Sean Davis | bioc-registry [`freshness.yml`](https://github.com/seandavi/bioc-infrastructure/actions/workflows/registry-freshness.yml), daily |
| master.bioconductor.org and the Bioconductor Build System (BBS) | Legacy servers | Bioconductor core team | bioc-edge [`parity.yml`](https://github.com/seandavi/bioc-infrastructure/actions/workflows/edge-parity.yml) compares production with master daily |

The failure notices go to one GitHub issue per unit; a repeat failure adds a comment rather
than a new issue. Nothing closes the issue when the unit recovers, so close it by hand. The
notices run on onclappc02 itself, so if that host is down no issue is filed. Then
[`health-freshness.yml`](https://github.com/seandavi/bioc-infrastructure/actions/workflows/health-freshness.yml),
in GitHub Actions, goes red: at the latest once the mirror manifest is 12 hours old and the next
run has started. Every scheduled job and its badge is listed in
[CI & scheduled jobs](ci.md).

Credentials for the sync and purge scripts come from Secret Manager into a gitignored `.env`
in `packages/edge` (`./make-env.sh`), in the ops clone for the units and in your own checkout
for the runbooks below. Automating detection and routine fixes is planned in
[bioc-infrastructure#43](https://github.com/seandavi/bioc-infrastructure/issues/43).

## Runbooks

All commands run from `packages/edge` in a checkout of `main` on onclappc02 unless stated:
a worktree of your own, not the ops clone the units run from. For commands that
call the Cloudflare API, load the credentials first:

```sh
./make-env.sh && set -a && . ./.env && set +a
```

A Bioconductor release roll has its own page: [Release runbook](release-runbook.md).

None of these procedures has been rehearsed on production as a drill. The M1 item
"Rollback rehearsed and written up" is still open on the [roadmap](../plans/roadmap.md).

<a id="deploy-worker"></a>

### Deploy the Worker

Deploys are manual; there is no deploy from CI yet (an open M0 item).

1. Note the version that is live now, so you can return to it:
   `cd worker && npx wrangler deployments list`
2. Deploy: `just deploy-worker` (runs `npx wrangler deploy` in `worker/`). The routes come
   from `worker/wrangler.jsonc`, and a deploy replaces the Worker's routes with that list,
   so a route added in the dashboard disappears on the next deploy.
3. Check: `curl -sI https://bioconductor.org/ | grep -iE '^server|x-bioc-build'`
   shows `server: cloudflare` and `x-bioc-build: content`, and a package index still answers:
   `curl -sI https://bioconductor.org/packages/release/bioc/src/contrib/PACKAGES`.
4. Run the probe now rather than waiting for tomorrow's:
   `gh workflow run edge-health.yml -R seandavi/bioc-infrastructure`.

<a id="rollback-worker"></a>

### Roll back the Worker

1. `cd worker && npx wrangler deployments list` and pick the last good version ID.
2. `npx wrangler rollback <version-id> -m "<reason>"`.
3. Check as in step 3 above. A rollback changes which Worker version runs; R2 content,
   `_routes.json` and the edge cache are untouched.

<a id="rollback-site"></a>

### Roll back the site build

**Content pages** come from the `bioc-content` Worker, not from the build below. In `packages/edge/worker`,
pick the last good version with `npx wrangler deployments list --name bioc-content` and run
`npx wrangler rollback <version-id> --name bioc-content -m "<reason>"`. It takes about 30 seconds to reach
everyone, and lasts until the next build of that Worker. A page that the bad version *added* stays up if the
full build already has it too: pin the last good full build as well, as below. To stop using that Worker altogether,
[roll back the edge Worker](#rollback-worker) to a version without the `CONTENT` binding: the full build
in R2 then answers for every page, and `x-bioc-build` names its id, not `content`.

**Package pages, search and `/next/`** come from the `bioc-packages` Worker, and roll back the same way with
`--name bioc-packages`. An old version can link to package files that have been replaced since. Without the
`PACKAGES` binding, the full build in R2 answers, and `x-bioc-build` names its id, not `packages`.

**Everything else**, such as `/config.yaml`, the sitemaps and which versions are release and devel: the Worker serves whichever build `_routes.json` names. `"latest"` follows the `site/latest`
pointer, which `astro.yml` on seandavi/bioconductor.org moves on every `astro` build while that
repository's `PUBLISH_LATEST` variable is `true`.

1. Find the last good build id. Each successful run names it in its summary
   (`Published s3://bioc-site/site/<id>`): `gh run list -R seandavi/bioconductor.org -w astro.yml -b astro`.
   For bioc-website's fallback builds, use `gh run list -R seandavi/bioc-website -w site.yml`.
   An id is `<sha>-<snapshot hash>`.
2. Write the route table with that sha pinned:
   ```sh
   echo '{"build": "<good id>", "prefixes": ["/"]}' > routes.json
   npx wrangler r2 object put bioc-site/_routes.json --file routes.json --remote
   ```
3. Within about a minute, `curl -sI https://bioconductor.org/config.yaml | grep x-bioc-build` shows the
   pinned id. No purge is needed: build pages are cached under their build's id.
4. To undo, write `{"build": "latest", "prefixes": ["/"]}` the same way. While the pin is in
   place, new builds publish but are not served.

To hand production back to bioc-website rather than pin one build, set
`PUBLISH_LATEST` to `false` on seandavi/bioconductor.org and `true` on seandavi/bioc-website,
then write a bioc-website build id to `site/latest`
([Building the site](astro-site-build.md#how-a-build-reaches-production)). bioc-website's
renderer labels the newest version in the snapshot devel and the one before it release. Since
release day (2026-11-26) that is `config.yaml`'s pair, 3.25 and 3.24, so its builds are a
correct fallback again. They stop being one when the next devel (3.26) is added to the
snapshot ahead of the next release.

An empty `prefixes` list, or no `_routes.json`, makes the mirror serve everything: the
legacy pages copied from master. That is the fallback if no build is good.

<a id="failed-sync"></a>

### A failed sync

A failed `bioc-sync` opens (or comments on) the issue `bioc-sync.service is failing` in
bioc-infrastructure, with the run's journal and log files.

1. Read the issue, or `journalctl --user -u bioc-sync.service -n 100`.
2. If rsync failed (the log says "aborting before touching R2") or the run was killed (the
   journal says "start operation timed out"; the unit allows six hours), nothing in R2
   changed, but the mirror holds whatever rsync had pulled by then. Fix the cause (the log
   and `.err` file say what rsync hit), then run one now:
   `systemctl --user start bioc-sync.service`. Rsync exits 23 and 24 (unreadable or vanished
   files) are expected and do not fail the run.
3. The next run that reaches the upload step also uploads what the failed runs pulled: it
   prints `replaying sync-….log` for each one. `sync.uploaded`, next to the logs, names the
   last log whose changes reached R2, and every log after it is replayed. To replay from an
   earlier run, write that run's log name into `sync.uploaded` before starting the sync.
   Logs are kept for 14 days. For anything older, or if in doubt, run the checksum pass,
   which reports what is missing or different in R2 and prints the `rclone copy` command
   that re-uploads it: `systemctl --user start bioc-reconcile.service`. It hashes the whole
   local mirror and takes hours (the unit allows 12); it holds the mirror lock, so hourly
   syncs skip while it runs.
4. If the purge step failed, the files are in R2 but the edge may still serve old copies.
   Purge the keys from the run's log ([below](#purge)).
5. When a run succeeds (`systemctl --user status bioc-sync.service`), close the issue.
6. If package files were missing from bioconductor.org meanwhile, look for r-universe builds that
   failed because of it, and ask for them to be rebuilt: r-universe builds a package again only
   when it has a new commit. Two such builds
   [held back 370 packages](../incidents/2026-12-14-devel-annotation.md). A list of them is
   [#444](https://github.com/seandavi/bioc-infrastructure/issues/444); until then, look at the logs
   of failed builds from that time.

A missed hour is caught up by the timer (`Persistent=true`). `bioc-reconcile` failing to get
the lock within two hours also files an issue.

<a id="purge"></a>

### Purge the edge cache

The hourly sync purges what it changes, so a manual purge is for when that did not happen.

```sh
. ./cf-purge.sh
cf_purge_keys packages/3.23/bioc/src/contrib/PACKAGES   # storage keys: 3.23, not release
```

`cf_purge_keys` purges each key on all four hosts in both zones. Check with `curl -sI` for
`cf-cache-status: MISS`. The rate limit is shared with the running sync; read
[Purging on the edge-cache page](cache.md#purging) before purging more than a few hundred
URLs or a whole zone.

<a id="yank"></a>

### Pull a bad package

The mirror in R2 follows master: the hourly sync copies master with deletions, so a file
removed from master is deleted from R2 and purged on the next run, together with the
updated `PACKAGES`. **The lasting fix is removing the package on master**, which is the core
team's BBS process, not something this stack controls.

If users must stop receiving the file before that happens:

1. Delete each copy from R2 by its storage key (numeric version, not `release`; source
   tarball and each binary are separate keys):
   `rclone delete r2:bioc-site/packages/3.23/bioc/src/contrib/<pkg>_<ver>.tar.gz`
2. Purge the same keys: `cf_purge_keys packages/3.23/bioc/src/contrib/<pkg>_<ver>.tar.gz`.
3. Check the URL returns 404.

What this does and does not do, from how `sync.sh` works (checked 2026-09-30; not yet done
on production):

- `PACKAGES` still lists the package until master's index changes, so installs fail with a
  download error instead of installing the bad file.
- The hourly sync uploads only files that changed on master, so it does not put the file
  back unless master's copy changes. The weekly reconcile will list it as missing from R2;
  do not run the re-upload command it prints for that key.
- Mirrors that already synced the file keep it.

<a id="sync-refused-deletions"></a>

### The sync refuses to delete

`bioc-sync` fails with "refusing: N deletions" when upstream has lost more than 1,000 files since the
last upload, and with "packages/release link is missing or leads nowhere" (or `devel`) when a version link is broken
([#461](https://github.com/seandavi/bioc-infrastructure/issues/461)). Nothing in R2 has changed, and
nothing more is uploaded until this is resolved: the site keeps serving what it had. The local
mirror has already lost the files.

1. See what went: the newest `sync-<time>.log.refused`, in the unit's directory, lists every held
   deletion.
2. **Upstream is damaged:** wait for it to be repaired. The next sync pulls the files back and
   carries on by itself.
3. **The removal is intended**, as in a release roll: allow it once, with a limit somewhat above
   the count, holding the lock the timer's runs use:

   ```sh
   cd /data/davsean/bioc-ops/bioc-infrastructure/packages/edge
   (set -a; . ./.env; set +a; DELETE_MAX=<n> flock "$XDG_RUNTIME_DIR/bioc-mirror.lock" ./sync.sh)
   ```

Don't delete the `sync-*.log` files or `sync.uploaded` meanwhile: they are how later runs know what
is being held.

`course-packages/` and `help/course-materials/` are never deleted, whatever upstream does: the `P`
rules in `packages/edge/rsync-filter`. To remove one of those files, delete it by hand from both the
mirror and R2.

<a id="frozen-archive"></a>

### Change a file of a release up to 3.22

Don't, except to take down something that must not be served. These releases are closed
([ADR 0017](../adr/0017-releases-up-to-3-22-are-a-closed-frozen-archive.md)). Since 2026-12-28 the sync leaves them out
(`packages/edge/rsync-filter`), and R2 refuses to overwrite or delete them for anyone: bucket locks on `bioc-site`, listed in
`packages/edge/archive-locks.json` ([#263](https://github.com/seandavi/bioc-infrastructure/issues/263)). New files can still be added
under those prefixes; nothing should.

To take a file down, with the maintainer's approval:

1. Find its keys in R2. There may be two: `packages/<v>/…`, and `archive.bioconductor.org/packages/<v>/…`, where the packages
   of most of these releases are.
2. For each key, find the rule whose prefix covers it in `archive-locks.json` (`archive-osn` for the second kind), and remove it:
   `npx wrangler r2 bucket lock remove bioc-site --id <id>`
3. Delete the file from the mirror and every key from R2. Purge every key with `cf_purge_keys`: the edge caches a file under the
   key it came from, for up to a year. Check that the URL is a 404.
4. Put all the rules back, and check that they are there:
   `npx wrangler r2 bucket lock set bioc-site --file archive-locks.json`, then
   `npx wrangler r2 bucket lock list bioc-site`

`lock set` replaces every rule of the bucket, so a lock on anything else in `bioc-site` belongs in that file too.

<a id="drift"></a>

### The weekly check finds drift

`bioc-reconcile` fails when more than 100 files in R2 differ from the mirror or are missing
([#477](https://github.com/seandavi/bioc-infrastructure/issues/477)). `sync-<time>.log.differ` and `.missing`, in the unit's
directory, list them. To upload them from the mirror, purge them and compare again:

```sh
cd /data/davsean/bioc-ops/bioc-infrastructure/packages/edge
(set -a; . ./.env; set +a; flock "$XDG_RUNTIME_DIR/bioc-mirror.lock" ./repair-drift.sh sync-<time>.log)
systemctl --user reset-failed bioc-reconcile.service
```

It deletes nothing. Close the issue that `bioc-notify` opened once the last line says 0 differences.
A release up to 3.22 in the list is not drift to repair but damage: find out what changed first.

<a id="change-dns"></a>

### Change a DNS record

Since 2026-12-08, every record in the `bioconductor.org` zone is in
`zones/bioconductor.org.yaml` in [Bioconductor/dns](https://github.com/Bioconductor/dns), managed with
[octoDNS](https://github.com/octodns/octodns). To add, change or remove a record:

1. Open a pull request in [Bioconductor/dns](https://github.com/Bioconductor/dns) that edits the YAML. The repository README has examples
   for A, CNAME, TXT, MX and Cloudflare-proxied records.
2. CI lints and validates the file and comments the plan: the exact creates, updates and
   deletes Cloudflare will see.
3. Two of the code owners approve, and the PR merges. CI applies the plan to Cloudflare.

CI uses a Cloudflare API token that can edit DNS records in this zone and nothing else.
Zone settings, Worker routes, page rules, the apex NS records and the registrar are not
managed there. Records that Worker custom domains create (`reviewer`) are marked `ignored`.

Don't edit records in the Cloudflare dashboard: the next merge reverts the edit, and the
nightly drift check fails until the YAML matches.

<a id="rollback-dns"></a>

### Roll back DNS

The Route53 zone and CloudFront are kept as the rollback target, and records are frozen
until 2026-10-12: change no DNS record in either zone, or make the same change in both.

- **The Worker is the problem, DNS is fine:** switch the `bioconductor.org` and `www`
  records to DNS only in the Cloudflare dashboard. Traffic goes straight to CloudFront and <!-- docs-check: ok -->
  the legacy servers within 300 s. Steps:
  [flip the site, rollback](../records/dns-cutover.md#3-flip-the-site-m1-proper).
- **Cloudflare's DNS service is the problem:** put the Route53 nameservers back at the
  registrar. Most resolvers follow within an hour, some take a day. Steps and the four
  nameservers: [change the nameservers](../records/dns-cutover.md#2-change-the-nameservers).

A dashboard edit made during an emergency must be copied into the YAML in
[Bioconductor/dns](https://github.com/Bioconductor/dns) right after, or the next merge
there undoes it ([change a DNS record](#change-dns)).

Both depend on master and CloudFront still running, which they will until
[M2](../plans/roadmap.md).

## Decisions pending

Collected from the pages that raise them, as of 2026-09-30. "Not named" means the source
page names nobody who decides.

| Decision | Who decides | Source |
|---|---|---|
| A backup operator for the new stack | Not named | This page |
| Owner, super administrators and billing for a Bioconductor Cloudflare account | Not named | [Cloudflare account migration](../plans/cloudflare-account-migration.md) |
| Core team sign-off on M1, and the upstream security findings | Bioconductor core team; no person named | [Roadmap M1](../plans/roadmap.md) |
| `www.`, `secure.` and satellite hostnames; plain-HTTP behaviour; the apex SPF record; the 18 undecided hosts | Bioconductor core team; no person named | [DNS runbook, open questions](../records/dns-cutover.md#open-questions-for-the-core-team) |
| Registry switch: lagging versions, stale binaries, mirror operators, documentation files | Not named | [Registry switch, decisions needed](../plans/registry-switch.md#decisions-needed) |
| Build home for annotation, experiment-data and workflow packages | Bioconductor core team with the r-universe track; no person named | [Roadmap M2](../plans/roadmap.md) |
| Download statistics surface and continuity | Not named | [Roadmap M2](../plans/roadmap.md) |
| Search design | Not named | [Roadmap M3](../plans/roadmap.md) |
| Whether to point website reports filed in Bioconductor/bioconductor.org to this repo | Bioconductor core team | [bioc-infrastructure#43](https://github.com/seandavi/bioc-infrastructure/issues/43) |

<a id="risks"></a>

## Top risks

1. **One operator, no backup.** Every component in the table above with a named operator,
   except the legacy servers, has the same one. Access, credentials and the knowledge of these runbooks sit with one
   person.
2. **A personal Cloudflare account** holds the zone, the Worker and the R2 bucket. The
   [account migration](../plans/cloudflare-account-migration.md) is deferred, and nobody is named to
   own the new account.
3. **One host runs the sync.** It runs from an ops clone of `main`, not a dev checkout. If onclappc02 is down, package updates
   stop reaching `bioconductor.org` and no failure issue is filed. The site keeps serving
   what is in R2.
4. **master is still in the path.** It is the source of every package update. (`/packages/stats/`
   no longer is: it is served from R2.) It retires only after [M2](../plans/roadmap.md).
5. **No rollback has been rehearsed.** The steps above are written from the code and the
   cutover runbook. The DNS rollback target lasts only while the record freeze and the
   legacy servers do.
6. **Deploys are manual.** The Worker and the registry deploy from a workstation with
   `wrangler deploy`; CD from CI is an open M0 item.
