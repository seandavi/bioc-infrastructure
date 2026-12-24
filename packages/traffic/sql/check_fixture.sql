-- Made-up access rows and address ranges for test-sql.sh, which puts this file in place of
-- sql/access.sql in its own copy of the package. Needs sql/ipref.sql for ip_num.
--
-- Per day, from 10 days back to today: one person, 12 requests from a hosting ASN only v1 knows
-- (v0 calls them human_browser, v1 likely_automated), one R client. Plus a crawler's 50 requests
-- in yesterday's 14:00 hour, for the spike query, and 13 more with addresses in the path or user
-- agent. Addresses are the ones the v1 check looks up. The ranges go to ipref/, and are read from
-- CHECK_IPREF, so that a test can run without them.
.read sql/ipref.sql
SET VARIABLE ipref_root = getenv('CHECK_IPREF');  -- CHECK_EMPTY=1: no requests at all; today: only today's

-- Ranges run to the next row's start, as ipref.py's do; NULL where nobody is known.
COPY (
    SELECT '2026-09' AS dbip_release, 4 AS ip_version, 0::UBIGINT AS first_hi,
           ip_num(first)::UBIGINT AS first_lo, 0::UBIGINT AS last_hi,
           coalesce(lead(ip_num(first)) OVER (ORDER BY ip_num(first)) - 1, 4294967295)::UBIGINT AS last_lo,
           asn, as_org, NULL::VARCHAR AS country
    FROM (VALUES ('0.0.0.0', NULL::BIGINT, NULL), ('23.24.0.0', 7922, 'Comcast'), ('23.25.0.0', NULL, NULL),
                 ('45.78.192.0', 150436, 'Byteplus'), ('45.78.193.0', NULL, NULL),
                 ('66.249.66.0', 15169, 'Google'), ('66.249.67.0', NULL, NULL)) t(first, asn, as_org)
) TO 'ipref/dbip/dbip-2026-09.parquet' (FORMAT parquet);
COPY (
    SELECT DATE '2026-10-23' AS fetched, 'google' AS operator, 'googlebot' AS list,
           NULL::VARCHAR AS creation_time, '66.249.66.0/27' AS prefix, 4 AS ip_version,
           0::UBIGINT AS first_hi, ip_num('66.249.66.0')::UBIGINT AS first_lo,
           0::UBIGINT AS last_hi, ip_num('66.249.66.31')::UBIGINT AS last_lo
) TO 'ipref/crawlers/crawlers-2026-10-23.parquet' (FORMAT parquet);

CREATE OR REPLACE TABLE access AS
WITH d AS (SELECT CAST(now() AT TIME ZONE 'UTC' AS DATE) - CAST(n AS INTEGER) AS day, n FROM range(11) t(n)),
ua AS (SELECT 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36' AS chrome,
              'R (4.6.1 x86_64-pc-linux-gnu x86_64 linux-gnu)' AS r),
rows AS (
    SELECT day + INTERVAL 1 MINUTE AS ts, '23.24.1.1' AS c_ip, NULL AS cf_asn, chrome AS cs_user_agent,
           '/about/' AS cs_uri_stem FROM d, ua
    UNION ALL
    SELECT day + to_minutes(i * 5), '45.80.0.1', 197540, chrome, '/page' || i FROM d, ua, range(12) r(i)
    UNION ALL
    SELECT day + INTERVAL 14 HOUR, '23.24.1.2', 7922, r, '/packages/3.22/bioc/src/contrib/limma_3.66.0.tar.gz'
    FROM d, ua WHERE n > 0
    UNION ALL
    SELECT day + INTERVAL 14 HOUR + to_minutes(i), '45.78.192.10', NULL, 'SpikeBot/1.0', '/spike'
    FROM d, ua, range(50) r(i) WHERE n = 1
    UNION ALL
    SELECT day + INTERVAL 14 HOUR, '45.78.192.10', NULL, agent, uri
    FROM d, (VALUES ('SpikeBot/1.0', '/ip/45.78.192.10'), ('SpikeBot/1.0', '/ip/45%2E78%2e192%2E10'),
                    ('SpikeBot/1.0', '/ip/2001:db8::7'), ('SpikeBot/1.0', '/ip/2001%3Adb8%3A%3A7'),
                    ('SpikeBot/1.0', '/ip/::ffff:45.78.192.10'), ('SpikeBot/1.0', '/ip/host-45-78-192-10'),
                    ('SpikeBot/1.0', '/ip/%34%35.%37%38.%31%39%32.%31%30'), ('SpikeBot/1.0', '/ip/%2534%2535%252E78.192.10'),
                    ('SpikeBot/1.0', '/ip/４５.７８.１９２.１０'), ('SpikeBot/1.0', '/ip/760135690'),
                    ('SpikeBot/1.0', '/ip/2d4ec00a'), ('SpikeBot/1.0', '/ip/45/78/192/10'),
                    ('45-78-192-10-bot', '/ip/45.78.192.10')) v(agent, uri) WHERE n = 1
)
SELECT ts, CAST(ts AS DATE) AS date, year(ts) AS year, month(ts) AS month, 'cloudflare' AS era,
       c_ip, sha256(c_ip) AS client_id, cs_user_agent, cs_uri_stem, 'GET' AS cs_method,
       '200' AS sc_status, '1000' AS sc_bytes, NULL::VARCHAR AS cs_referer, 'HIT' AS x_edge_result_type,
       true AS production, CAST(cf_asn AS BIGINT) AS cf_asn, NULL::VARCHAR AS bot_category, 'US' AS cf_country
FROM rows WHERE ts < now() AT TIME ZONE 'UTC' AND CASE coalesce(getenv('CHECK_EMPTY'), '')
    WHEN '' THEN true WHEN 'today' THEN ts >= CAST(now() AT TIME ZONE 'UTC' AS DATE) ELSE false END;
