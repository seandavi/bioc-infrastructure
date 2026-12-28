-- download_client v2 — which tool fetched a package file (seandavi/bioc-infrastructure#450).
-- Load after sql/client_class.sql. Check: sql/download_client_check.sql
--
--   download_client_v2(client_ua_v0(cs_user_agent), client_class)  ->  'r', 'ci', 'curl' or 'other'
--
-- For package files only, beside client_class, not a new version of it: v0 and the traffic
-- rollups keep their classes. It names what is counted instead of what is not. Crawlers with
-- browser user agents and residential addresses cannot be told from people, R can.
--
-- 'r': what R's installers send, checked against a local server with R 4.6.2 (2026-12-26):
--   libcurl/8.18.0                             install.packages, BiocManager, remotes. R's libcurl
--                                              method replaces a user agent that starts with
--                                              "R (" by this, so without it a third of R is lost.
--   R/4.6.2 R (4.6.2 x86_64-pc-linux-gnu ...)  the same where HTTPUserAgent is set (rocker, setup-r)
--   R (4.6.2 x86_64-pc-linux-gnu ...)          pak, the curl package
--   renv (1.3.1); R (4.6.2 ...)                renv
--   uvr/0.4.1                                  uvr, an R package installer (from its source)
--   client_class_v0 finds all but the last. Its package_client also takes 'Mozilla/5.0 (X11; Linux
--   x86_64) R/4.3.3' and the like, which none of these tools sends: not counted.
-- 'ci': automated builds that say so: R on GitHub Actions ('R/4.6.2 R (...) on GitHub Actions', set by
--   r-lib/actions/setup-r), and client_class 'ci' (r-universe, bioconda-utils, EasyBuild...). Other CI
--   that sends R's plain user agent cannot be told from a person's R, and is 'r'. v1 had no 'ci': the
--   first was 'r', the second 'other'.
-- 'curl': plain curl. Bioconda's data packages download with it when they are installed
--   (installBiocDataPackage.sh), and so does every other script, so it is counted apart from R.
--   R with download.file.method = "curl" is here too.
-- 'other': the rest. wget (also R's "wget" method), and ureq/x.y, probably the rv installer but a
--   general Rust library: 142 addresses with uvr's in November 2026.
--
-- Changing a rule means a new version: download-stats.py rebuilds the months that have another.
CREATE OR REPLACE MACRO download_client_rule_version() AS 'v2';

CREATE OR REPLACE MACRO download_client_v2(u, client_class) AS CASE
    WHEN client_class = 'ci' OR (client_class = 'package_client' AND contains(u, 'on github actions')) THEN 'ci'
    WHEN client_class = 'package_client' AND NOT starts_with(u, 'mozilla') THEN 'r'
    WHEN client_class = 'unknown' AND regexp_matches(u, '^uvr/[0-9]') THEN 'r'
    -- By class too: curl from a verified crawler is an ai_crawler, not a script.
    WHEN client_class = 'likely_automated' AND regexp_matches(u, '^curl/[0-9.]+(-dev)?$') THEN 'curl'
    ELSE 'other' END;
