# bioc-health

On-demand, read-only health check of the bioc-* stack: bioc-edge (sync, R2, Worker),
bioc-traffic (Logpush → hourly Parquet → rollups and download stats), bioc-registry, bioc-registry-next,
the site builder (seandavi/bioconductor.org, branch `astro`) and the seandavi/bioc-* repos. The collector gathers every signal into `bundle.json` and
`report.md`; the `bioc-health` agent skill (`.agents/skills/bioc-health/`) runs it
and turns the report into a triaged assessment. Nothing is posted, filed or restarted.
This is the detectors-plus-digest slice of #43.

Run it on onclappc02, where the units, the Parquet and the checkouts live.

```sh
./collect.py                                # every source
./collect.py --only systemd,issues          # a subset
./collect.py --now 2026-10-03T12:00Z        # pretend time, for reproducible reruns
./collect.py --config my.toml --out /some/dir
```

It is a `uv run --script` (Python ≥ 3.11, duckdb). Output goes to
`$TMPDIR/bioc-health/<UTC stamp>/` (`/tmp` when `TMPDIR` is unset), never into a
repo: this repo is public. The last stdout line is the absolute path of `report.md`.

| Exit | Meaning |
|---|---|
| 0 | nothing worse than warn |
| 1 | at least one fail or error finding |
| 2 | bad command line or config; no source ran |

## Sources

Every threshold lives in `config.toml`. Statuses, worst first: error (the check itself
broke), fail, warn, info, ok.

| Source | Checks |
|---|---|
| `issues` | Per repo: open issues and PRs, issues closed and PRs merged in the activity window. A PR with failing checks or merge conflicts warns; a non-draft PR idle past `pr_stale_days` is info. Info lists of new and stale issues. |
| `actions` | Per workflow on the default branch: latest conclusion (fail, or warn in `experimental_repos`; info once the latest run is older than `actions_latest_max_age_days`), failure streak, last success, failed jobs and a log tail; disabled workflows; scheduled workflows that have not run in twice their cron period plus `actions_cron_grace_hours`. |
| `systemd` | Every `systemd --user` unit matching `unit_globs`: state (a failed unit says since when; a failed `bioc-notify@` names the `reset-failed` command), start-job results in the last `window_hours`, the journal tail of a failed run, and timers that are not active. |
| `checkouts` | The git tree each unit runs (its `WorkingDirectory`): on the default branch (else fail), at GitHub's tip and clean (else warn; behind the tip with nothing changed under the unit's directory is info, from GitHub's compare API). Never fetches. |
| `access_logs` | Hourly Parquet freshness and gaps; per-hour volume against the median of the same hour on earlier days; 24 h 5xx share, hit ratio, 404 share and p95 latency against that baseline, with top 5xx/404 paths; rollup and download-stats freshness. Aggregates and paths only, never per-client columns. |
| `host` | Free space on `disk_paths`; accumulated sync logs. |
| `endpoints` | The bioc-edge `health.yml` probes of bioconductor.org, plus BiocManager's `config.yaml`, `BiocInstaller.dcf` and the bioc-registry release `PACKAGES`: status, body check, latency. The live `bioc_<year>_stats.tab`: this month's downloads against last month's, pro-rated to the complete days so far, once there are `stats_month_min_days` (#114). The stats still reach back before 2020: the 2009 total in `bioc_stats.tab` and one package's 2019 file. |
| `download_stats` | The published `/packages/stats/` against the tree `packages/traffic` generates daily (#117). What bioconductor.org serves: the whole live all-years `bioc_stats.tab` and the "Data as of" date on the HTML index, which upload separately. What is in R2: every generated file, with the same contents (MD5s, from the listing); warn when `stats_upload_extra_warn` files there are no longer generated, as from an incomplete tree: nothing deletes them, so their old numbers stay public. A tree regenerated during the check is checked again from the start. Differences are info until `stats_upload_grace_hours` after generation, then fail. The tree's downloads by all visitors this month (`all-visitors/`) against the traffic rollups' count of the same requests, so a changed definition shows, or either count going to zero; a rollup without downloads is a fail once it covers a complete day of the month, and otherwise not compared, as is one older than the tree. A tree with `all-visitors/` must have all of its files. The main tables' downloads, by R users, must be above zero and not above that total. Distinct clients are not compared, since no rollup counts them by month. Needs this host's files and its `rclone` remote, which it only lists. |
| `registry_next` | bioc-registry-next's public `GET /status` (`[registry_next] url`; its shape is documented in that package's README). Fail when no cron step ran in `registry_cron_stale_minutes`; warn per step not ok, with its error code (never the message, which /status does not publish); the oldest pending capture's days before it expires upstream (warn under `capture_margin_warn_days`, fail under `capture_margin_fail_days`); warn when captures went `gone` in the last 7 days (`gone_last_7d`, so reports up to a week apart still see a loss; the source keeps no state between reports); warn when a universe's newest observation has waited unprocessed past `observation_lag_warn_hours`. Info: publications and blocked packages by failing rule for release and devel. An unreachable `/status` is a fail. (#265) |
| `expected` | What should be published against what registry-next has, for the release and devel versions r-universe builds, from Bioconductor's git (the manifest and the commit feeds), r-universe's package API and the registry's `checks.json`. **The registry missed something**: an r-universe build job, failed or not, that the registry shows no trace of, or a version the gate approved that is not published (`expected_missed_*`). **r-universe stopped**: no new build (`expected_universe_quiet_*`), few of the manifest's packages built or tried, or most packages committed to two to seven days ago not built from that commit. **No explanation**: manifest packages neither published, blocked nor failed; info for a few, since some are never on r-universe. A blocked package is not a finding. In a release roll, when r-universe is a version ahead of the site, commits are not compared. It does not check what bioconductor.org serves. (#379) |
| `freshness` | How old the things the host's timers publish are, read from bioconductor.org alone: `generated` in the mirror manifest (every sync that finishes writes it), `Last-Modified` of the site data snapshot (every nightly refresh uploads it anew, changed or not) and the download stats' "Data as of" day, counted from 00:00 UTC. Warn and fail ages are in `freshness_age_hours`. A date that is missing, malformed or in the future is a fail, and so is an unreachable URL. A change to the site's prose rewrites the snapshot too, so its age can hide a nightly refresh that failed, but not a host that is down. (#462) |

Cross-references (`bioc_health/crossref.py`) compare `<unit> is failing` issues filed by
`bioc-notify@` in `failure_issue_repo` with live unit state: an issue whose unit has
recovered (`stale-issue`, close it by hand), a failing unit with no issue (`unfiled`),
and an issue naming a unit that is not loaded (`unknown-unit`). An issue for a unit that
is still failing is attached to that unit's finding as a ref.

`expected` and `registry_next` need nothing from this host, so they also run daily in GitHub Actions
(`.github/workflows/health-expected.yml`): red means a fail, and the run's summary has the report.
A warn does not turn it red.

`freshness` runs every 3 hours in GitHub Actions (`.github/workflows/health-freshness.yml`), under the same
rules. It is the check for the host itself: a host that is down cannot report its own failures. Its workflow
is separate from the daily one so that its badge and its failure email mean only that.

## Layout

- `collect.py`: CLI; runs the selected sources concurrently. A source that raises becomes
  one error finding; the others still report.
- `bioc_health/rules.py`: every classification, as pure functions; `tests/` pins their
  boundaries against the shipped `config.toml`.
- `bioc_health/sources/<name>.py`: one module per source, each `collect(cfg, now) -> SourceResult`.
- `bioc_health/report.py`: renders `bundle.json` to `report.md`.

Tests: `uv run --python 3.12 --with pytest pytest tests -q` from `packages/health` (also the `health / test` workflow
in `.github/workflows/health-test.yml`).
