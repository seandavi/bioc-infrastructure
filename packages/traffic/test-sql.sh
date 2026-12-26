#!/usr/bin/env bash
# The SQL check files and the justfile's rollup and spike recipes, on made-up rows
# (sql/check_fixture.sql): no logs, salt or DB-IP data needed. Needs just and duckdb.
set -euo pipefail
tmp=$(mktemp -d "${TMPDIR:-/tmp}/test-sql.XXXXXX"); trap 'rm -rf "$tmp"' EXIT
cp -r "$(dirname "$0")"/{justfile,sql} "$tmp"; cd "$tmp"
mv sql/check_fixture.sql sql/access.sql
sed -i "s#/data/davsean/tmp#$tmp#g" justfile sql/*.sql
mkdir -p bin ipref/dbip ipref/crawlers out
printf '#!/bin/sh\necho no-salt\n' > bin/gcloud; chmod +x bin/gcloud
export PATH="$tmp/bin:$PATH" CHECK_IPREF=ipref BIOC_ROLLUPS="$tmp/out"
export TZ=UTC   # so that current_date below is the rollups' UTC day

fail() { echo "FAIL: $*" >&2; exit 1; }
q() { duckdb -noheader -list -c "$1"; }
is() { local got; got=$(q "$2"); [ "$got" = "$3" ] || fail "$1: got '$got', want '$3'"; echo "ok: $1"; }

for f in client_class client_class_v1 download_client; do just duckdb -c ".read sql/${f}_check.sql"; done
just duckdb -c ".read sql/rollup_tier.sql" -c ".read sql/rollup_merge_check.sql"

versions="SELECT string_agg(DISTINCT rule_version, ',') FROM 'out/%s.parquet'"
hosting="SELECT DISTINCT client_class FROM 'out/%s.parquet' WHERE dimension = 'page' AND value = '/page1' AND client_class IS NOT NULL"
clients="SELECT string_agg(DISTINCT grain || ' ' || rule_version, ',' ORDER BY grain || ' ' || rule_version) FROM 'out/window_clients.parquet'"

# What the timers run while the day tier is v0 must not need ipref.py's data.
export CHECK_IPREF=no-such-directory
just rollup minute
just rollup hour --full
just rollup hour
just rollup hour --since-yesterday
is "minute.json is v0" "SELECT rule_version FROM 'out/minute.json'" v0   # the parquet has no rows at most times of day
is "hour is v0" "$(printf "$versions" hour)" v0
is "hour.json is v0" "SELECT rule_version FROM 'out/hour.json'" v0
is "v0 calls the hosting ASN human" "$(printf "$hosting" hour)" human_browser

# No stored day tier: the window clients are v0 too.
just rollup-clients
is "no stored day tier means v0 window clients" "$clients" "day v0,hour v0"

# Logs without a request in the window: the tiers have no rows, and stay v0 when traffic returns.
export CHECK_EMPTY=1
just rollup minute
just rollup hour --full
cp out/hour.parquet out/day.parquet
just rollup hour --since-yesterday
just rollup day --since-yesterday
is "no requests, no rows" "SELECT count(*) FROM (SELECT requests FROM read_parquet(['out/minute.parquet', 'out/hour.parquet',
   'out/day.parquet', 'out/window_clients.parquet']))" 0
for tier in minute hour day; do is "an empty $tier.json is v0" "SELECT rule_version FROM 'out/$tier.json'" v0; done

# No complete UTC day, so --full cannot start a v1 day tier: it says so and writes nothing.
before=$(sha256sum out/*)
for CHECK_EMPTY in 1 today; do
  if CHECK_IPREF=ipref just rollup day --full 2> err; then fail "--full built a day tier without a complete day"; fi
  grep -q 'no requests in any complete UTC day' err || fail "wrong error: $(cat err)"
  [ "$before" = "$(sha256sum out/*)" ] || fail "a refused --full wrote a file"
done
echo "ok: --full without a complete UTC day is refused"
unset CHECK_EMPTY
just rollup hour --since-yesterday
just rollup day --since-yesterday
is "traffic after an empty window is counted, in v0" "SELECT (SELECT count(*) > 0 FROM 'out/hour.parquet'), ($(printf "$versions" hour)),
   (SELECT max(t) = current_date FROM 'out/day.parquet'), ($(printf "$versions" day))" "true|v0|true|v0"
rm out/day.* out/window_clients.*

# A day tier as the previous release left it: v0, with a row for the unfinished day.
just duckdb -c ".read sql/rollup_tier.sql" -c "
  COPY (FROM rollup_tier('day', date_trunc('day', now() AT TIME ZONE 'UTC') - INTERVAL 90 DAY,
                         now() AT TIME ZONE 'UTC', per_bucket := true, version := 'v0'))
    TO 'out/day.parquet'"
cp out/day.parquet v0.parquet
just rollup day --since-yesterday
is "a stored v0 day tier stays v0" "$(printf "$versions" day)" v0
is "and day.json says so" "SELECT rule_version FROM 'out/day.json'" v0
is "and its window clients too" "$clients" "day v0,hour v0"
is "and it still has a row for today" "SELECT max(t) = current_date FROM 'out/day.parquet'" true
is "and its window clients count today" "SELECT requests = (SELECT sum(requests) FROM 'out/day.parquet' WHERE dimension = 'overall' AND client_class IS NULL)
   FROM 'out/window_clients.parquet' WHERE grain = 'day' AND client_class IS NULL" true
is "finished days are unchanged" "SELECT count(*) FROM (((FROM 'out/day.parquet' WHERE t < current_date) EXCEPT ALL FROM 'v0.parquet')
   UNION ALL ((FROM 'v0.parquet' WHERE t < current_date) EXCEPT ALL FROM 'out/day.parquet'))" 0

export CHECK_IPREF=ipref
just rollup day --full
is "--full moves the day tier to v1" "$(printf "$versions" day)" v1
is "and day.json" "SELECT rule_version FROM 'out/day.json'" v1
is "and its window clients, not the hour tier's" "$clients" "day v1,hour v0"
is "no row for the unfinished day" "SELECT max(t) = current_date - 1 FROM 'out/day.parquet'" true
is "v1 calls the hosting ASN automated" "$(printf "$hosting" day)" likely_automated
is "window clients count whole days" "SELECT requests, clients FROM 'out/window_clients.parquet' WHERE grain = 'day' AND client_class IS NULL" "203|4"
cp out/day.parquet v1.parquet; cp out/window_clients.parquet v1_clients.parquet
day_diff="SELECT count(*) FROM ((FROM 'out/day.parquet' EXCEPT ALL FROM 'v1.parquet')
   UNION ALL (FROM 'v1.parquet' EXCEPT ALL FROM 'out/day.parquet'))"
clients_diff="SELECT count(*) FROM ((FROM 'out/window_clients.parquet' WHERE grain = 'day' EXCEPT ALL FROM 'v1_clients.parquet')
   UNION ALL (FROM 'v1_clients.parquet' WHERE grain = 'day' EXCEPT ALL FROM 'out/window_clients.parquet'))"
just rollup day --since-yesterday
is "an incremental v1 run = --full" "$day_diff" 0

# This month's DB-IP release arrives today and calls the person's network a hosting one: finished
# days keep their class, in the stored tier, in a rebuild and in the window clients.
release=$(q "SELECT strftime(current_date - 1, '%Y-%m')")
q "COPY (SELECT * REPLACE ('$release' AS dbip_release, CASE asn WHEN 7922 THEN 150436 ELSE asn END AS asn,
                           replace(as_org, 'Comcast', 'Byteplus') AS as_org)
         FROM 'ipref/dbip/dbip-2026-09.parquet')
   TO 'ipref/dbip/dbip-$release.built-$(q 'SELECT current_date').parquet' (FORMAT parquet)"
is "a new release counts from today" "$(cat sql/ipref.sql) SET VARIABLE ipref_root = 'ipref';
   SELECT dbip_release_for(current_date - 1), dbip_release_for(current_date)" "2026-09|$release"
just rollup day --since-yesterday
is "it leaves the stored v1 tier alone" "$day_diff" 0
is "and its window clients" "$clients_diff" 0
just rollup day --full
is "and a rebuild says the same" "$day_diff" 0

# Two versions in one tier: refuse, and leave the stored files alone.
q "COPY (FROM 'v1.parquet' WHERE t >= current_date - 5 UNION ALL FROM 'v0.parquet' WHERE t < current_date - 5) TO 'out/day.parquet'"
before=$(sha256sum out/*.parquet out/*.json)
if just rollup day --since-yesterday 2> err; then fail "a mixed tier was accepted"; fi
grep -q 'mixes rule versions: rebuild it with --full' err || fail "wrong error: $(cat err)"
[ "$before" = "$(sha256sum out/*.parquet out/*.json)" ] || fail "a refused run changed the stored files"
if just duckdb -c ".read sql/rollup_tier.sql" -c "FROM rollup_merge('day', 'v0.parquet',
     TIMESTAMP '2020-01-01', current_date - 1, current_date, 'v1')" > /dev/null 2> err; then
  fail "rollup_merge kept v0 rows in a v1 tier"
fi
grep -q 'has rows that are not v1' err || fail "wrong error: $(cat err)"
echo "ok: mixed versions are refused"

day=$(q "SELECT current_date - 1")
just spike "$day 14:00" "$day 15:00" | tee spike.md
squash() { tr -s ' ' < spike.md; }
for row in '| overall | all | 64 | 1.0 | 64.0 |' '| asn | AS150436 Byteplus | 63 | 0.0 | NULL |' \
           '| ua_family | spikebot | 62 | 0.0 | NULL |' '| ua_family | #-#-#-#-bot | 1 | 0.0 | NULL |' \
           '| path | /spike | 50 | 0.0 | NULL |' '| path | /ip/#.#.#.# | 2 | 0.0 | NULL |' \
           '| path | /ip/host-#-#-#-# | 1 | 0.0 | NULL |' '| path | (other characters) | 7 | 0.0 | NULL |' \
           '| path | /packages/#.#/bioc/src/contrib/limma_#.#.#.tar.gz | 1 | 1.0 | 1.0 |'; do
  squash | grep -qF "$row" || fail "spike: no row $row"
done
# Whatever was planted, no digit and no character outside the plain ones comes from a client.
if squash | grep -Ei '^\| (path|ua_family) \|' | cut -d'|' -f3 | grep -v '^ (other characters) $' \
   | LC_ALL=C grep '[^A-Za-z_/.+# ()-]'; then fail "spike printed a number or an unusual character"; fi
# 25 hours would overlap its own baseline.
if just spike "$day 00:00" "$(q 'SELECT current_date') 01:00" > /dev/null 2> err; then fail "spike took 25 hours"; fi
grep -q 'at most 24 hours' err || fail "wrong error: $(cat err)"
echo "test-sql: all ok"
