# Evidence for the build-capacity discussion

Scripts behind the measurements in
[#357](https://github.com/seandavi/bioc-infrastructure/issues/357), a discussion of what running
our own package builds would take. Nothing there is planned.

Run from an empty directory; they read and write `data/` in the current directory. `pull.py` needs
a logged-in `gh`. The others need `numpy`.

```sh
S=<this directory>
python3 $S/pull.py 2026-06-01 2026-12-21     # every build run and job, both universes (about 240 MB)
for u in bioc bioc-release; do               # the dependency graph, for dag.py
  curl -s https://$u.r-universe.dev/src/contrib/PACKAGES.gz | gunzip > data/PACKAGES-$u
done
uv run --with numpy python $S/analyze.py     # volume, job times, concurrency, queueing
uv run --with numpy python $S/summary.py     # per period: volume, list-price cost, concurrency
uv run --with numpy python $S/lag.py         # wait for a runner per platform; latency without macOS
uv run --with numpy python $S/windows.py     # observed latency against the replay, quiet and busy weeks
uv run --with numpy python $S/push.py        # the replay with commit-triggered builds only
uv run --with numpy python $S/dag.py         # a full rebuild in dependency order
uv run --with numpy python $S/incremental.py # daily rebuilds of what changed and what depends on it
uv run --with numpy python $S/sim.py         # the replay itself: self-checks, then the whole period
```

`results/` holds the output of each script except `pull.py` and `sim.py`, from data pulled on
2026-12-21. The end date is exclusive. The dependency graph is the one of that day, so `dag.py`
and `incremental.py` change if they are run later.

## Reading the output

- `full` is r-universe's build matrix. `own` has one R version per Bioconductor version and no
  WebAssembly; `lean` also drops Windows arm64.
- A pair such as `(60, 5)` is the limit on all jobs and on macOS jobs.
- Latency is in minutes, from trigger to last job finished: 50th, 90th, 95th, 99th percentile, maximum.
- r-universe has no macOS job for R-devel, so `own` uses its R-release job in its place.
- `incremental.py` counts one rebuild a day per affected package, with the `own` matrix, from the
  pushes of that day. It follows hard dependencies only (Depends, Imports, LinkingTo). "h" is
  job-hours; packages with no usable build in the data count as half an hour.

## What the data gets wrong

- A job cancelled in the queue reports the time it was queued as its start, so cancelled jobs
  (1%) are dropped.
- Rerunning failed jobs copies the ones that passed into the new attempt. Copies are dropped.
- `pull.py` reads the first 60 jobs of a run. 782 runs, all rerun at least twice, had more.
