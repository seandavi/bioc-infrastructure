-- What made a spike in traffic: a window's requests by ASN, UA family and path, against the same
-- clock time on the days before (#130). DuckDB, after sql/rollup_tier.sql; `just spike` runs it:
--   CREATE TEMP TABLE spike_hits AS FROM spike_window(TIMESTAMP '2026-12-22 14:00', TIMESTAMP '2026-12-22 15:00');
--   FROM spike('spike_hits');
-- spike_hits holds addresses, so keep it in memory; spike() returns only aggregates.

-- Clients write addresses into URLs and user agents, in more spellings than a pattern can list,
-- so no digit of either is ever printed: every number is '#', with the hex letters touching it.
-- That takes any IPv4 address, and the numbers of any IPv6 one, whatever separates its parts.
-- ponytail: an address encoded as letters (base64, or hex without a digit) still shows as those
-- letters; print only the paths' first segments if that ever matters.
CREATE OR REPLACE MACRO spike_mask_(s) AS regexp_replace(s, '[0-9a-f]*[0-9][0-9a-f]*', '#', 'gi');

-- A path is printed only if all of it is plain characters: no percent escapes (which can spell
-- anything), colons or non-ASCII digits.
CREATE OR REPLACE MACRO spike_path_(path) AS
    CASE WHEN regexp_full_match(path, '[A-Za-z0-9_/.+-]*') THEN spike_mask_(path)
         ELSE '(other characters)' END;

-- Production requests in [t0, t1), days_back 0, and in the same window 1..days days earlier.
CREATE OR REPLACE MACRO spike_window(t0, t1, days := 7) AS TABLE
SELECT date, year, month, c_ip, cf_asn,
       (epoch_us(t1) - epoch_us(ts) - 1) // 86400000000 AS days_back,
       ua_family_v0(cs_user_agent) AS ua_family, cs_uri_stem AS path
FROM access
WHERE production AND ts >= t0 - to_days(days) AND ts < t1
  AND access_in_days_(year, month, date, t0 - to_days(days), t1)
  AND ts >= t0 - to_days(CAST((epoch_us(t1) - epoch_us(ts) - 1) // 86400000000 AS INTEGER))
  -- Longer, and the baseline windows would overlap the window itself.
  AND CASE WHEN t1 <= t0 + INTERVAL 1 DAY THEN true ELSE error('the window can be at most 24 hours') END;

-- One 'overall' row, then per dimension the top_n values with the most requests over baseline.
-- baseline is the mean over the earlier days that have any requests, so a day missing from the
-- logs does not lower it. fold is NULL for a value never seen in the baseline. Paths that differ
-- only in their numbers, such as two versions of a package, are one value.
CREATE OR REPLACE MACRO spike(src, top_n := 15) AS TABLE
WITH org AS (SELECT asn, arg_max(as_org, dbip_release) AS as_org FROM dbip('*') GROUP BY asn),
h AS (
    SELECT days_back, 'all' AS overall,
           coalesce('AS' || ad.asn || coalesce(' ' || as_org, ''), '(unknown)') AS asn,
           spike_mask_(ua_family) AS ua_family, spike_path_(path) AS path
    FROM query_table(src) s
    LEFT JOIN client_address_v1(DATE '2020-01-01', DATE '9999-12-31', src := src) ad USING (date, c_ip)
    LEFT JOIN org ON org.asn = ad.asn
),
counts AS (
    SELECT dimension, value, count(*) FILTER (WHERE days_back = 0) AS requests,
           count(*) FILTER (WHERE days_back > 0)
           / (SELECT nullif(count(DISTINCT days_back), 0) FROM h WHERE days_back > 0) AS baseline
    FROM (UNPIVOT h ON overall, asn, ua_family, path INTO NAME dimension VALUE value)
    GROUP BY dimension, value
)
SELECT dimension, value, requests, round(baseline, 1) AS baseline,
       round(requests / nullif(baseline, 0), 1) AS fold
FROM counts
WHERE requests > 0
QUALIFY row_number() OVER (PARTITION BY dimension
                           ORDER BY requests - coalesce(baseline, 0) DESC, value) <= top_n
ORDER BY dimension <> 'overall', dimension, requests - coalesce(baseline, 0) DESC, value;
