# Predicting what a package update breaks, and how our builds compare with r-universe's

Measured on 2026-12-26. Can source alone say which packages a new version of another package breaks, before anything is built? The tool is
[`api-impact.yml`](https://github.com/seandavi/bioc-package-builder#what-a-new-version-breaks) in bioc-package-builder.

## Where the evidence is

| What | Where | Since |
|---|---|---|
| Predictions, written before the outcome, for every new candidate version that others depend on | branch [`evidence`](https://github.com/seandavi/bioc-package-builder/tree/evidence) of bioc-package-builder, hourly | 2026-12-26 |
| Outcomes: build records, check output and logs of both builders | the [registry](../../../../packages/registry-next/README.md), by its retention policy | see there |
| The replay of the past below | this directory | 2026-08-08 to 2026-12-26 |

The replay was made knowing the outcomes, and the tool was changed because of it (`internal` was added). It is a reason to try this, not proof.
Only the predictions on the branch can be that.

## How to judge the predictions

Fixed now, before there are any:

1. **Prediction.** A dependent is *flagged* when `found` has `import`, `use` or `internal`; *blocked* when it is in `downstream`. `base`, `headers` and
   `arguments` are counted apart.
2. **Outcome.** The dependent's first build after the update, by either builder, within 14 days, when its last build before was good. It counts as
   *broken by the update* only when the log names something that the update removed. Dependents with no such build are *not tested*, and are reported as that.
3. **Report all four:** right, false alarm, missed, and not tested.
4. **Against r-universe:** time from the update to the first failed build that shows the break, for each builder; time from commit to finished build;
   and verdicts that differ for the same commit and platform, with whose fault each was.
5. **Report what does not favor us** next to what does.

Made precise later the same day, before anything was scored, for the script that applies them
([`scorecard.py`](https://github.com/seandavi/bioc-package-builder/blob/main/scripts/scorecard.py), monthly from 2027-01-15, results in `scores/` on the branch `evidence`):

- Both builders' builds of a package are one row in time: "the last build before" and "the first build after" may be of different builders. Only source and Linux jobs count,
  because r-universe has no other platform in common with us for every version.
- A name in a log without its package (`object 'x' not found`) counts only if it has 8 characters or more, or one that is not a letter or digit. The same for flagged packages and others.
- A failure has one cause: the update whose package the log names, or else the latest that removed the name.
- A dependent that failed, but not because of the update, was tested and is a false alarm.

Since then our scheduler also builds the flagged packages, 20 a day at most. So it will show more of those breaks than r-universe, by design: compare the time only for breaks that both showed.

## The replay

**338 updates in devel** of the 52 packages that at least 15 others depend on directly and that had 4 or more versions. Old sources are from git, by the commit
in r-universe's record; dependents are as they were at the time of the update.

- 14 updates removed an export, and 3 removed an internal function that another package used with `:::`.
- The same package differs by update. `DelayedArray` 0.41.1 flagged 26 direct dependents, 0.39.7 flagged 5, and its other updates removed no exports. `edgeR` had 19 updates;
  two removed exports, which none of its dependents used.
- `DelayedArray` 0.41.1: the logs show 14 newly failing packages that it broke. 7 were flagged, 5 were blocked, and 2 were missed: `SPOTlight` and
  `TrajectoryUtils` only suggest a package that broke.
- The other 13 removals broke one more (`scMerge`), which was flagged. The other new failures whose log could be read had another cause.
- 11 flagged dependents were good before and built again within 14 days: 8 failed, 3 did not. The others are not tested.
- Changed arguments: 23 of 117 newly failed, and 41 of 336 dependents of the same updates that were not flagged. No log had an "unused argument" error.

**154 updates on CRAN** since 2026-08-08 of the 287 packages that at least 10 Bioconductor packages use directly: 9 removed an export, and one of them flagged
anything, `rvest` 1.1.0 (`ELMER` and `TCGAbiolinks`). Dependents are as they are now, so one that has adapted since is not counted.

## Our builds and r-universe's

34 commits that both built, from 2026-12-22 to 2026-12-25 (`results/latency.csv`), median minutes. `igvShiny` is in the file and left out here: its commit was two days old when either saw it.

| | Ours | r-universe |
|---|---|---|
| Commit to finished build | 128 | 382 |

Ours was first for 33 of 34. It is three days with a holiday, and commit dates can be earlier than the push. Most of the difference is in noticing the commit;
once started, r-universe's builds were a little faster.

**What does not favor us:**

- `rvest` 1.1.0 came out on 2026-12-15. Neither builder noticed until 2026-12-24, when `ELMER`'s maintainer pushed a change.
- Neither builds every dependent when a package changes. r-universe has a job that triggers rebuilds of dependents. Ours only rebuilds failed ones, so breaks in packages
  that passed stay unseen until something else starts a build.
- Ours built `ELMER` 8 times from 2026-12-24 to 2026-12-26, on two branches, with the same failure.

## Which package a failure waits for

Measured on 2027-01-02, for [bioc-package-builder#55](https://github.com/seandavi/bioc-package-builder/issues/55). When a log says that `x` is not exported by `P`, the failure
waits for those of the failed package's dependencies, at any depth, that have `importFrom(P, x)`. All 675 failed runs of our builder from 2026-12-18 to 2027-01-02
(02:41 UTC); 197 name a missing export (`results/waits.csv`).

- 194 of the 197 are explained, by 3 packages at most. 103 wait only for packages that are not direct dependencies, and `DelayedMatrixStats` is behind 162.
- 14 of the 15 packages waited for failed in their own build on the same provider. `scMerge` has no failed build here.
- The scheduler's rule on that day, a new version of a direct dependency, would not have built those 103 again when the culprit is fixed.

**What does not favor it:**

- The rule was made knowing these failures. It is a reason to try it, not proof.
- 186 of the 197 are one event, `DelayedArray` 0.41.1. The other five providers' failures are nearly all the package's own or a direct dependency's, so transitive breaks are tested
  on one event.
- 3 are not explained: `Cepo` and `consensusDE`, which broke themselves and have no candidate to read, and `AlpsNMR`.
- The other 478 failures have other causes, and it says nothing about them.
- Sources and dependencies are as they were on 2027-01-02, not at the time of each failure.

Comparing all imports with what packages export now, without logs, gave 81 hits in 3.25, most of them false: exports cannot be read reliably from source (`ProtGenerics`).

## Files

`BUILDER` is a checkout of bioc-package-builder. Run in this order from an empty directory with
[`package_changes.parquet`](https://registry.bioconductor.org/data/history/package_changes.parquet) as `changes.parquet` and CRAN's `PACKAGES` as `cran.txt`, in an environment with
scip-r and duckdb. `internals.py` and `cran.py` need this directory on `PYTHONPATH`. They were written for one use and are kept as they ran, except for paths.

| Script | What |
|---|---|
| `history.py`, `updates.py` | the packages, their versions, and what each update changed: `results/updates.csv` |
| `dependents.py`, `score.py` | the dependents' sources at the time; what was flagged, and what their next builds did: `results/dependents.csv` |
| `causes.py` | why those builds failed, from the registry's logs |
| `internals.py` | internal functions that are gone and were used elsewhere |
| `cran.py` | the same for CRAN: `results/cran.txt` |
| `waits_imports.py`, `waits_score.py` | what each candidate imports by name; which of them each failure waits for: `results/waits.txt`, `results/waits.csv` |

`results/dependents.csv` has the 34 updates that changed something in the 10 packages with a removal, and in it the dependents that were flagged or newly failed.
