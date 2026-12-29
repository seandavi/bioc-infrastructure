# 0024 — Download statistics count R users, once a day

- **Status:** Accepted
- **Date:** 2026-12-28
- **Issues:** [#460](https://github.com/seandavi/bioc-infrastructure/issues/460) (the decision),
  [#450](https://github.com/seandavi/bioc-infrastructure/issues/450) (the measurements and the work)
- **Amends:** [ADR 0004](0004-download-statistics-are-generated-static-files.md): the paths and formats of its output
  contract stay, what the numbers count does not

## Context

The statistics counted every request for a package file, from anyone. In 2025 crawlers that pose as browsers started to
fetch every file of every package from millions of addresses, and the numbers stopped saying anything about most packages.

Average month, software packages, distinct IPs:

| | 2020 | 2022 | 2024 | 2025 | 2026, to Dec 28 |
|---|---:|---:|---:|---:|---:|
| All visitors, as published | 95,928 | 124,719 | 146,771 | 220,086 | 1,237,096 |
| R | 88,903 | 116,322 | 136,915 | 153,021 | 181,032 |
| R's share | 93% | 93% | 93% | 70% | 15% |

- **R users did not jump.** From July to August 2026 the published number went from 822,747 to 3,005,811, and R's from
  174,882 to 163,151.
- **Small packages were hit hardest.** Over December 2025 to November 2026, the median software package had a score of 705,
  and 10 counting R.
- **Repeated downloads were a second problem.** In August 2025 automated installations took software downloads from
  5.3 to 18.0 million. Counting an address, package, version and day once, R's went from 3.3 to 3.0 million.

Measured 2026-12-28 from the access logs with the rules in `packages/traffic/sql/download_client.sql`, version v2.

## Decision

1. **The public statistics count R users only**, from January 2020, where the logs start. That means requests identified as R by what its
   installers send (`install.packages`, BiocManager, pak, renv). Browsers, `curl`, `wget` and builds that say they are automated are not counted.
2. **A download counts once per address, package, version and day,** within a repository category (software, annotation, experiment, workflows).
3. **Everything switches together:** the pages, the download scores that `Rank` comes from, and the existing `.tab` files,
   with the same names and columns. Scripts keep working and get the new numbers.
4. **Before 2020 nothing changes.** Only the published totals exist, for all visitors. Every page says so.
5. **Small numbers are shown exactly**, zero included. A package or year that only others downloaded keeps its files and its
   place in the lists, with 0.
6. **The numbers for all visitors stay public** in `/packages/stats/all-visitors/`, so that a number quoted earlier can be
   checked. They are 12 files, three for each kind of package, and hold every number that the per-package files did.

### Why the all-visitor files are still updated

A frozen copy needs a date to freeze, a one-time step on the day of the switch, and a guard so that a lost copy is never made
again from the new numbers. Regenerating them needs none of that: the same queries give both, a rerun repairs both
(ADR 0004), and the health report can go on comparing the all-visitor total with the traffic rollups, which count the same
requests separately. It is also more honest: a correction to the logs reaches both.

## Why not something else

- **Better rules for crawlers.** They come once or twice each, from home networks, with ordinary browser user agents. Classifier
  v1 still called 138,000 of one August day's addresses human. R can be recognized by what it sends.
- **New files next to the old ones.** The first proposal. Scripts and `Rank` would have gone on with the crawlers' numbers.
- **"Fewer than 10" for small numbers.** The maintainer decided against it.

## Consequences

- **Popular packages keep their distinct IPs and their rank, and lose downloads.** The 100 highest-ranked software packages of
  Bioconductor 3.24 are the same ones. For the 100 with the highest scores, distinct IPs in November 2026 fell by 8% (median) and
  downloads by 37%, mostly because repeats no longer count.
- **Small packages drop a lot.** 1,553 of 3,214 software packages, removed ones included, score below 10, and 603 score 0.
  So do 1,725 of 2,665 annotation packages, most of them removed: of the 929 in 3.24, 5 score 0.
- **`Rank` changes most in the lower half.** The median software package in 3.24 moves 244 places of 2,489. Packages with equal
  scores share a rank, so it says little at the bottom of the list.
- **Numbers for 2020 to 2024 change too:** for software by 6 to 8% in distinct IPs, and by 30 to 40% in downloads.
- **Installations with conda are no longer counted.** Bioconda's data packages download from us with plain `curl`, which can't be told from
  other scripts. In an average month of 2025 that was 15,716 addresses for annotation packages, against 72,213 with R.
- **Still not counted, as before:** mirrors, r-universe, and most of conda. An address is still not a person.
- **`Rank` follows later than the files.** The site takes the scores at its next data refresh, nightly at 06:00 UTC and so before the
  statistics. How to run it by hand: [the data snapshot](../ops/astro-site-build.md#the-data-snapshot).
- **Old names answer with the new numbers.** 38 category totals under other names, such as `data-annotation/annotation_2020_stats.tab`,
  were in R2 and no longer generated. They are generated again, since nothing deletes files there.
- A new version of the rules changes published history. It needs a note on the pages, as this change does.

## What would reverse it

- **Crawlers that pose as R.** None of any size has been seen. The numbers for R users would then jump while the number of packages per
  address falls, as it did for browsers in 2026.
- **R's installers changing what they send**, so that the rules miss them. R's numbers would fall and the all-visitor numbers
  would not.
- **A better source**, such as installations that report themselves.

Going back is one change to `packages/traffic/download-stats.py`: the all-visitor numbers are computed on every run, and the next run
rewrites the same files.
