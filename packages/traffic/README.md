# bioc-traffic

**Who actually uses Bioconductor?** This package turns every request to
[bioconductor.org](https://bioconductor.org) since 2020 into answers: which packages get
installed, by whom, and how much of the traffic is people at all.

About 7.5 billion requests from the CloudFront years, plus around 6 million a day since the
site moved to a Cloudflare Worker in September 2026, queried as one dataset.

## Not all traffic is people

A raw request count says little. So every request gets a **traffic class** from a versioned,
rule-based classifier:

> human browser · R / package client · mirror · CI · search crawler · AI crawler ·
> monitoring · likely automated

Some of what it turns up:

- **Most package downloads come from R, not browsers.** In July 2026, 81% of package
  downloads were R and related package clients, and about 10% came from browsers.
- **People are a minority of web traffic.** In one day of late-September traffic, browsers
  were about 20% of requests, R clients 31%, search and AI crawlers 10%, and other automated
  clients 34%.
- **Crawlers hide behind browser user agents.** In the first 19 minutes after the switch to
  Cloudflare, one crawler made 75% of all requests. It used ordinary Chrome user agents, sent
  from a cloud provider. Its crawl pattern was already 24% of all requests in July.
- **New ones show up.** A crawler fetching from Google Cloud now makes about a million
  requests a day, mostly build-report pages.

The numbers above and below come from classifier v0; the rules are in plain SQL
(`sql/client_class.sql`). v1 (`sql/client_class_v1.sql`) adds ASN for both eras, the crawlers'
published address ranges and per-day behavior by address and /24. It needs whole UTC days, so
only the day rollup and its 90-day distinct clients can use it, and they end at the last UTC
midnight. The minute and hour rollups and the download stats use v0. Every number carries its
rule version, so history recomputes when the rules improve.

## What it produces

- **Package download statistics, 2009 to today.** From 2020, computed from the logs across
  both eras, on the long-published `/packages/stats/` definition, plus separate human,
  package-client and automated columns. Before 2020, the published figures themselves,
  mirrored whole ([bioc-traffic#24](https://github.com/seandavi/bioc-traffic/issues/24)); where and why the two differ since 2020 is in
  [docs/published-comparison.md](docs/published-comparison.md).
- **A traffic dashboard's worth of rollups.** Per minute, hour and day, by class, status,
  country, page, referrer and package. A public dashboard built from them is next
  ([#131](https://github.com/seandavi/bioc-infrastructure/issues/131)).

## Privacy

The logs contain client IP addresses, and they never leave this pipeline. Distinct clients are
counted with a salted hash, and only aggregates are published. No log data is in this
repository.

## Third-party data

ASN and country by address, for the CloudFront years that logged only the address:
<a href='https://db-ip.com'>IP Geolocation by DB-IP</a>, CC BY 4.0, a monthly release from
2026-09 on. Plus the IP ranges Google, Bing, OpenAI and Anthropic publish for their crawlers.
Details in [THIRD_PARTY_NOTICES](THIRD_PARTY_NOTICES).

## Running it

The scripts run as systemd units on onclappc02, from the operations clone of `main` at
`/data/davsean/bioc-ops/bioc-infrastructure`; their unit files are in [`systemd/`](systemd).
Each script has a `--self-check`; CI (`traffic / test`) runs them all, and `test-sql.sh`, which
checks the SQL and the rollup recipes on made-up rows.

**What caused a spike?** `just spike '2026-12-22 14:00' '2026-12-22 15:00'` (UTC, at most a day)
lists the networks, user-agent families and paths that grew most against the same clock time on
the 7 days before. It prints aggregates only, never addresses.

### Moving the day tier to v1

A scheduled run keeps the rule version the stored day tier already has, and refuses a tier that
holds two. So updating the clone changes no class: the day tier and its window clients stay v0,
and say so, until someone rebuilds the tier with `just rollup day --full`. Before that, measure
the 90-day distinct-client scan, which the nightly job then runs in v1 every day. It has not been
measured, and what it spills goes to a disk other jobs share. Run it when that disk is quiet:

```sh
just ipref                                     # v1 needs current DB-IP and crawler ranges
export BIOC_ROLLUPS=$(mktemp -d /data/davsean/tmp/rollups-v1.XXXXXX)   # not the live directory
time just rollup-clients                       # v1, since there is no stored day tier here
du -sh /data/davsean/tmp/duckdb-rollups        # in another shell, repeatedly, while it runs
```

The nightly unit has one hour for everything. If the scan does not fit in that, or the disk
cannot take the spill every night, stop here and leave the tier on v0. Otherwise build the tier in
the same directory and move it into place, not around 10:30 UTC when the nightly job runs:

```sh
live=/data/davsean/bioc-traffic-rollups
cp $live/overall_day.parquet $BIOC_ROLLUPS/    # or it is recomputed from 2020
just rollup day --full                         # the tier and its window clients, v1
cp $live/day.parquet /data/davsean/day-v0.parquet          # to go back, copy this over the live one
mv $BIOC_ROLLUPS/{day,window_clients}.{parquet,json} $live/
```

After going back, the next run continues in v0.

## Related

- [edge](../edge/): the Cloudflare Worker that serves bioconductor.org and writes the access
  records.
- [docs](../docs/): the decisions behind it (ADRs), and how this fits with the package
  registry ([#67](https://github.com/seandavi/bioc-infrastructure/issues/67)).

[Apache 2.0](LICENSE).
