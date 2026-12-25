-- Dashboard rollups, one tier at a time (seandavi/bioc-traffic#10). DuckDB.
--
-- Load after sql/access.sql and the classifiers (`just duckdb` loads them):
--   FROM rollup_tier('hour', TIMESTAMP '2026-09-29', TIMESTAMP '2026-09-30')
--
-- One long table per tier: t, dimension, value, client_class, rule_version, requests, bytes,
-- clients. Grouping sets, so NULL means "all": client_class NULL is every class, t NULL is the
-- whole window. clients (distinct client_id) is exact per row and does not add across rows.
--
-- Dimensions: overall ('all'), status_class ('2xx'), status, country (Cloudflare era only;
-- CloudFront rows have none, not 'unknown'), ua_family, page, referrer (host), cache
-- (x_edge_result_type), package and bioc_version (package downloads only). page, referrer,
-- ua_family and package keep their top_n values over the window, by requests; the rest
-- is '(other)'. per_bucket := true (the hour and day tiers) keeps the top_n per t instead and
-- drops the t NULL rows, so each t depends only on its own requests and a stored tier can be
-- updated a few buckets at a time (rollup_merge, #19).
--
-- Production traffic only. Two classifier versions are in use (rollup_rule_version), so publish
-- with rule_version. v0's classes also step at the 2026-09-28 cutover for classifier reasons:
-- the CloudFront era has no ASN or bot label (#11 comment).

-- The classifier version a new or --full tier uses. v1 judges an address by its whole UTC day,
-- so only the day tier can use it: in the minute and hour tiers the class of a request would
-- change as its day goes on, after its bucket was stored.
CREATE OR REPLACE MACRO rollup_rule_version(grain) AS CASE grain WHEN 'day' THEN 'v1' ELSE 'v0' END;

-- Where a tier brought up to t ends: at t in v0, at the UTC midnight before it in v1, which calls
-- too many requests of an unfinished day human (8% too many for 2026-12-22 as of 10:30 UTC).
CREATE OR REPLACE MACRO rollup_end(t, version) AS CASE version WHEN 'v0' THEN t ELSE date_trunc('day', t) END;

-- The one rule_version in a stored tier. An incremental run continues in it, so a tier changes
-- version only when --full rebuilds all of it. A tier with no rows is v0: a window without traffic
-- must neither lose the version nor start v1.
CREATE OR REPLACE MACRO rollup_stored_version(stored) AS (
    SELECT CASE WHEN count(DISTINCT rule_version) > 1
                THEN error(stored || ' mixes rule versions: rebuild it with --full')
                ELSE coalesce(max(rule_version), 'v0') END
    FROM read_parquet(stored));

-- Coarse client software, for the dashboard: R, curl, python, the browser, or the bot's own
-- name. u is client_ua_v0(ua). Not a class: a browser UA can be a crawler (client_class).
CREATE OR REPLACE MACRO ua_family_v0_(u) AS CASE
    WHEN u IS NULL OR u IN ('', '-') THEN '(none)'
    WHEN regexp_matches(u, '(^|[ ;])r \([0-9]|(^| )r/[0-9]|rstudio|^renv |biocmanager|r-curl/|'
                        || 'httr2?/') THEN 'R'
    WHEN regexp_matches(u, '^libcurl/') THEN 'libcurl'
    WHEN regexp_matches(u, '^curl/') THEN 'curl'
    WHEN regexp_matches(u, '^wget/') THEN 'wget'
    WHEN regexp_matches(u, 'python|aiohttp') THEN 'python'
    WHEN regexp_matches(u, '[a-z0-9_-]*(bot|spider|crawler)')
        THEN regexp_extract(u, '[a-z0-9_-]*(bot|spider|crawler)')
    WHEN regexp_matches(u, 'go-http-client') THEN 'go'
    WHEN regexp_matches(u, '^java/|okhttp|apache-httpclient') THEN 'java'
    WHEN regexp_matches(u, 'headlesschrome') THEN 'headless chrome'
    WHEN regexp_matches(u, 'edg/') THEN 'Edge'
    WHEN regexp_matches(u, 'opr/|^opera') THEN 'Opera'
    WHEN regexp_matches(u, 'firefox/|fxios/') THEN 'Firefox'
    WHEN regexp_matches(u, 'chrome/|crios/') THEN 'Chrome'
    WHEN regexp_matches(u, 'safari/') THEN 'Safari'
    WHEN regexp_matches(u, 'msie |trident/') THEN 'IE'
    ELSE 'other'
END;

CREATE OR REPLACE MACRO ua_family_v0(ua) AS ua_family_v0_(client_ua_v0(ua));

-- The fixed package-download definition (DOWNLOADS_SQL in cloudfront-logs-to-parquet.py, the
-- downloads view in sql/downloads.sql): tarball and binary URIs, the status codes it counts,
-- no HEAD. Keep all three in step.
CREATE OR REPLACE MACRO package_download_v0(uri, status, method) AS
    regexp_matches(uri, '^/+packages/+[^/]+/+(bioc|workflows|data/+experiment|data/+annotation)'
                        || '/+(bin|src)/+.*_.*\.(tar\.gz|zip|tgz)$')
    AND status IN ('200', '301', '302', '307', '308') AND method <> 'HEAD';

-- Production requests of the UTC days d0..d1, classified by version, with every rollup dimension
-- derived. The classifier is picked by name through query(), so v0 never binds v1, which fails
-- without ipref.py's data. version must be a constant or a variable.
CREATE OR REPLACE MACRO hits(d0, d1, version) AS TABLE
SELECT ts,
       -- ponytail: a 64-bit hash of client_id for count(DISTINCT); collisions ~n²/2^65, nil
       -- at millions of clients.
       hash(client_id) AS client_key,
       TRY_CAST(sc_bytes AS BIGINT) AS bytes,
       client_class,
       'all' AS overall,
       left(sc_status, 1) || 'xx' AS status_class,
       sc_status AS status,
       cf_country AS country,
       ua_family_v0(cs_user_agent) AS ua_family,
       cs_uri_stem AS page,
       coalesce(nullif(lower(regexp_extract(cs_referer, '^[a-zA-Z][a-zA-Z0-9+.-]*://([^/:?#]+)', 1)),
                       ''), '(none)') AS referrer,
       -- CloudFront says Hit/Miss/RefreshHit/Error, Cloudflare HIT/MISS/PASS/RANGE.
       upper(x_edge_result_type) AS cache,
       CASE WHEN package_download_v0(cs_uri_stem, sc_status, cs_method)
            THEN regexp_extract(cs_uri_stem, '/([^/_]+)_[^/]*\.(tar\.gz|zip|tgz)$', 1) END AS package,
       CASE WHEN package_download_v0(cs_uri_stem, sc_status, cs_method)
            THEN regexp_extract(cs_uri_stem, '^/+packages/+([^/]+)/', 1) END AS bioc_version
FROM query('FROM classified_access_' || version || '(DATE ''' || d0 || ''', DATE ''' || d1 || ''')')
WHERE production;

-- Tier windows: minute grain for 6 h, hour for 30 d, day for 90 d.
CREATE OR REPLACE MACRO rollup_window(grain) AS CASE grain
    WHEN 'minute' THEN INTERVAL 6 HOUR
    WHEN 'hour' THEN INTERVAL 30 DAY
    WHEN 'day' THEN INTERVAL 90 DAY
    ELSE error('grain must be minute, hour or day') END;

-- How far back an incremental run recomputes: whatever upstream can have rewritten since the
-- last run. The 15-min Parquet timer rewrites the current and previous UTC hour, so hourly runs
-- redo 3 hours; the 08:00 UTC re-seal rewrites yesterday, so the daily run (after it) redoes
-- yesterday and today, for the day tier and, with --since-yesterday, the hour tier. Change
-- these with the Parquet timers.
CREATE OR REPLACE MACRO rollup_late(grain) AS CASE grain
    WHEN 'hour' THEN INTERVAL 2 HOUR
    WHEN 'day' THEN INTERVAL 1 DAY
    ELSE error('grain must be hour or day') END;

-- Where an incremental run starts: rollup_late back from t1, or since if earlier, or the last
-- stored t if runs were missed; never before t0. NULLs are ignored.
CREATE OR REPLACE MACRO rollup_start(grain, t0, t1, last_t, since := NULL) AS
    greatest(t0, least(last_t, date_trunc(grain, t1 - rollup_late(grain)), since));

-- version NULL is rollup_rule_version(grain).
CREATE OR REPLACE MACRO rollup_tier(grain, t0, t1, top_n := 25, per_bucket := false,
                                    version := NULL) AS TABLE
WITH h AS (
    FROM hits(CAST(t0 AS DATE), CAST(t1 - INTERVAL 1 MICROSECOND AS DATE),
              coalesce(version, rollup_rule_version(grain)))
    WHERE ts >= t0 AND ts < t1
),
long AS NOT MATERIALIZED (
    UNPIVOT (SELECT date_trunc(grain, ts) AS t, client_key, bytes, client_class, overall, status_class, status, country,
                    ua_family, page, referrer, cache, package, bioc_version FROM h)
    ON overall, status_class, status, country, ua_family, page, referrer, cache, package, bioc_version
    INTO NAME dimension VALUE value
),
top AS (
    SELECT CASE WHEN per_bucket THEN t END AS top_t, dimension, value AS top_value
    FROM long
    WHERE dimension IN ('page', 'referrer', 'ua_family', 'package')
    GROUP BY top_t, dimension, value
    QUALIFY row_number() OVER (PARTITION BY top_t, dimension ORDER BY count(*) DESC, value) <= top_n
),
folded AS (
    SELECT long.t, long.dimension,
           CASE WHEN long.dimension IN ('page', 'referrer', 'ua_family', 'package') AND top_value IS NULL
                THEN '(other)' ELSE value END AS v,
           client_class, client_key, bytes
    FROM long LEFT JOIN top ON long.dimension = top.dimension AND long.value = top.top_value
                           AND top.top_t IS NOT DISTINCT FROM CASE WHEN per_bucket THEN long.t END
),
-- One row per client first: a plain GROUP BY spills well, and the DISTINCT below then sees
-- far fewer rows. Straight off folded, a 30 d hour tier took 50 min at 32 GB; this is ~6x
-- faster, same output. (approx_count_distinct was faster still but ~10% off per hour.)
per_client AS (
    SELECT t, dimension, v, client_class, client_key, count(*) AS requests, sum(bytes) AS bytes
    FROM folded
    GROUP BY ALL
)
SELECT t, dimension, v AS value, client_class,
       coalesce(version, rollup_rule_version(grain)) AS rule_version,
       CAST(sum(requests) AS BIGINT) AS requests, CAST(sum(bytes) AS BIGINT) AS bytes,
       count(DISTINCT client_key) AS clients
FROM per_client
GROUP BY GROUPING SETS ((t, dimension, v, client_class), (t, dimension, v))
UNION ALL
-- The whole-window rows, t NULL; per_bucket tiers skip them.
SELECT NULL, dimension, v, client_class, coalesce(version, rollup_rule_version(grain)),
       CAST(sum(requests) AS BIGINT), CAST(sum(bytes) AS BIGINT), count(DISTINCT client_key)
FROM per_client
WHERE NOT per_bucket
GROUP BY GROUPING SETS ((dimension, v, client_class), (dimension, v))
ORDER BY dimension, t NULLS FIRST, requests DESC;

-- A stored per_bucket tier brought up to t1: its rows in [t0, ti) kept, [ti, t1) recomputed,
-- rows before t0 (past retention) dropped. Equals rollup_tier(grain, t0, t1, per_bucket := true,
-- version := version) as long as nothing before ti changed upstream since the stored file was
-- written. version is the stored tier's (rollup_stored_version); keeping a row of any other
-- version is an error.
CREATE OR REPLACE MACRO rollup_merge(grain, stored, t0, ti, t1, version) AS TABLE
FROM (SELECT * REPLACE (CASE WHEN rule_version = version THEN rule_version
                             ELSE error(stored || ' has rows that are not ' || version
                                        || ': rebuild it with --full') END AS rule_version)
      FROM read_parquet(stored) WHERE t >= t0 AND t < ti
      UNION ALL
      FROM rollup_tier(grain, ti, t1, per_bucket := true, version := version))
ORDER BY dimension, t, requests DESC;

-- Exact distinct clients over a tier's window ending at t1 (hour 30 d, day 90 d), overall and
-- per client_class (NULL: all classes). The tiers no longer carry window rows, and summed
-- per-t clients double-count. A scan of the whole window, so the daily run computes it, not the
-- hourly one. version should be the tier's own; NULL is rollup_rule_version(grain).
CREATE OR REPLACE MACRO rollup_window_clients(grain, t1, version := NULL) AS TABLE
WITH per_client AS (
    SELECT client_class, client_key, count(*) AS requests, sum(bytes) AS bytes
    FROM hits(CAST(t1 - rollup_window(grain) AS DATE), CAST(t1 - INTERVAL 1 MICROSECOND AS DATE),
              coalesce(version, rollup_rule_version(grain)))
    WHERE ts >= date_trunc(grain, t1 - rollup_window(grain)) AND ts < t1
    GROUP BY ALL
)
SELECT grain AS grain, date_trunc(grain, t1 - rollup_window(grain)) AS window_start, client_class,
       coalesce(version, rollup_rule_version(grain)) AS rule_version,
       CAST(sum(requests) AS BIGINT) AS requests, CAST(sum(bytes) AS BIGINT) AS bytes,
       count(DISTINCT client_key) AS clients
FROM per_client
GROUP BY GROUPING SETS ((client_class), ())
HAVING count(*) > 0   -- () makes a row even of no requests
ORDER BY client_class NULLS FIRST;
