-- Known user agent -> download_client_v2. Fails (non-zero exit) on the first mismatch.
WITH cases(ua, bot_category, expected) AS (VALUES
    ('libcurl/8.18.0', NULL, 'r'),
    ('R/4.6.2 R (4.6.2 x86_64-pc-linux-gnu x86_64 linux-gnu)', NULL, 'r'),
    ('R%20(4.6.2%20x86_64-pc-linux-gnu%20x86_64%20linux-gnu)', NULL, 'r'),
    ('renv (1.3.1); R (4.6.2 x86_64-pc-linux-gnu x86_64 linux-gnu)', NULL, 'r'),
    ('RStudio Desktop (2026.9.0.174); R (4.6.1 x86_64-w64-mingw32 x86_64 mingw32)', NULL, 'r'),
    ('httr2/1.3.0 r-curl/8.3.0 libcurl/8.18.0', NULL, 'r'),
    ('uvr/0.4.1', NULL, 'r'),
    ('R/4.6.2 R (4.6.2 x86_64-pc-linux-gnu x86_64 linux-gnu) on GitHub Actions', NULL, 'ci'),
    ('renv (1.3.1); R/4.6.2 R (4.6.2 x86_64-pc-linux-gnu x86_64 linux-gnu) on GitHub Actions', NULL, 'ci'),
    ('R%20(4.6.2%20x86_64-pc-linux-gnu)%20on%20GitHub%20Actions', NULL, 'ci'),
    ('bioconda/bioconda-utils', NULL, 'ci'),
    ('Mozilla/5.0 (X11; Linux x86_64) R/4.3.3', NULL, 'other'),
    ('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36', NULL, 'other'),
    ('R (4.6.2 x86_64-pc-linux-gnu x86_64 linux-gnu) Geminibot', NULL, 'other'),
    ('libcurl/8.18.0', 'AI Assistant', 'other'),
    ('curl/8.21.0', NULL, 'curl'),
    ('curl/8.21.0', 'AI Assistant', 'other'),
    ('curl/8.21.0 Geminibot', NULL, 'other'),
    ('Wget/1.25.0', NULL, 'other'),
    ('ureq/3.1.0', NULL, 'other'),
    (NULL, NULL, 'other')
),
got AS (
    SELECT *, download_client_v2(client_ua_v0(ua), client_class_v0(ua, '/packages/3.24/bioc/src/contrib/limma_4.0.0.tar.gz',
                                                                  'GET', bot_category := bot_category)) AS actual
    FROM cases
)
SELECT CASE WHEN count(*) FILTER (WHERE actual IS DISTINCT FROM expected) = 0
            THEN 'download_client_v2: ' || count(*) || ' cases ok'
            ELSE error('download_client_v2 mismatch: ' || string_agg(coalesce(ua, 'NULL') || ' → ' || actual
                       || ' (expected ' || expected || ')', '; ') FILTER (WHERE actual IS DISTINCT FROM expected)) END AS result
FROM got;
