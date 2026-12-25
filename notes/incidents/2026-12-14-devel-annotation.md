# Two failed builds that held back 370 packages

*2026-12-25*

> [!NOTE]
> **A dated record**
>
> What happened between 2026-12-14 and 2026-12-25, with the counts as of 2026-12-25. All times are UTC. r-universe
> has not rebuilt the packages yet, so the number that a rebuild releases is a prediction. The real one will be added here.

For about 36 hours in December, part of the devel (3.25) annotation repository was missing from
bioconductor.org. We repaired it. Nine days after that, about half of the devel packages that
[the registry](https://seandavi.github.io/bioc-infrastructure/propagation-gate.html) was holding back were still waiting because of it.

## What happened

| When | What |
|---|---|
| Dec 14, 16:33 | `packages/devel/data/annotation` starts to answer 404. Upstream had replaced a link with a real repository of 95 GB. Two hourly sync runs in a row were stopped by their time limit after pulling files and before uploading them, and the next run did not know that they were missing. |
| Dec 14, about 22:15 | r-universe builds `BSgenome`. Its examples need `BSgenome.Celegans.UCSC.ce2`, which cannot be installed. The check fails. |
| Dec 15, 16:16 | r-universe checks `rtracklayer`. Its tests need `BSgenome.Hsapiens.UCSC.hg19`. The check fails. |
| Dec 15, 19:53 | The repository's indexes are back. Most of the package files are not. |
| Dec 16, about 04:20 | The rest is uploaded by hand. The outage is over, and the sync now uploads what a stopped run left behind. |
| Dec 25 | The packages held back are traced to these two builds. Our own builder builds the same two commits, and both pass. |

*The outage and the two builds. The sync's side of it is in [#303](https://github.com/seandavi/bioc-infrastructure/issues/303).*

## Why it outlasted the repair

r-universe builds a package again when it has a new commit. Neither package has had one since, so their last builds are still the
failed ones. Neither had been published in 3.25 before, so there was no earlier version for other packages to use.
The gate does not publish a package whose dependencies are not there, and a great many packages need these two,
directly or through others.

| Devel software packages | |
|---|---:|
| Held back | 745 |
| Only because of a dependency | 526 |
| Of those, released if `rtracklayer` passes | 173 |
| Of those, released if `BSgenome` passes too | 370 |

*Packages held back in 3.25 on 2026-12-25. The last two rows come from applying the gate's dependency rule to the packages' declared dependencies, and assume that nothing else changes.*

At least 15 more packages have a last build that failed in those days with failed downloads from the same repository, among them
`plyranges`, `OUTRIDER`, `raer` and `sesame`. Some of them may have other problems as well.

## How we know

- The logs of both failed builds show that the annotation repository could not be read, and name the missing package
  ([rtracklayer](https://registry.bioconductor.org/logs/152692578569),
  [BSgenome](https://registry.bioconductor.org/logs/152067874684)).
- On Dec 25 our builder built the same commits with the repository in place. The source package, and the checks on Linux and Windows, passed for
  both ([rtracklayer](https://github.com/seandavi/bioc-package-builder/actions/runs/51816180509),
  [BSgenome](https://github.com/seandavi/bioc-package-builder/actions/runs/51818889951)). `rtracklayer` has a BiocCheck error,
  which is advisory. These builds are reports: the registry publishes nothing from them.

## Why it took so long to see

The status page had the number of packages held back, and how many of them for a dependency. In a new devel
version both are expected to be high. Nothing said that about half of them led to two packages, or that those two were built during an outage of ours.
On Dec 21 `rtracklayer` was found to be holding back one package, and the reason was understood, but not how many others it held.
It came out on Dec 25 from a different question: how long a package takes to get through the gate. Nine in ten of those that pass at the first look
are published within 15 minutes of being built, but more than a third of the recent devel versions had been waiting for days.

## What changes

- The [runbook for a failed sync](../ops/operations.md#failed-sync) now ends with the builds that failed meanwhile.
- [#444](https://github.com/seandavi/bioc-infrastructure/issues/444): a list of those builds, from the registry's records.
- [#443](https://github.com/seandavi/bioc-infrastructure/issues/443): the packages that hold back the most others on the status page, and a warning when one holds
  back very many.

An outage is over when what it broke works again, not when the files are back.
