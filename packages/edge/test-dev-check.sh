#!/usr/bin/env bash
# Pins dev-check.sh: what counts as a deploy, and what counts as a right answer. No network.
#   ./test-dev-check.sh
set -uo pipefail
source "$(dirname "$(readlink -f "$0")")/dev-check.sh"
fail=0
check() { # <label> <expected exit> <expected text> <command...>
  local label=$1 code=$2 text=$3 out got; shift 3
  out=$("$@" 2>&1); got=$?
  [[ $got == "$code" && $out == *"$text"* ]] || { echo "FAIL $label: exit $got, output [$out]"; fail=1; }
}
DEV=https://dev.example
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT

# --- the deploy --------------------------------------------------------------
# check_run answers the lines of $T/runs in turn, then repeats the last one.
sleep() { SECONDS=$((SECONDS + $1)); }
check_run() {
  local line; line=$(head -1 "$T/runs")
  [[ $(wc -l <"$T/runs") -gt 1 ]] && sed -i 1d "$T/runs"
  [[ $line == error ]] && return 1
  echo "$line"
}
WAIT_MAX=60 WAIT_STEP=15
deploy() { printf '%s\n' "$@" >"$T/runs"; wait_deploy abc; }
check "deployed"               0 "deployed from abc" deploy "completed success"
check "appears, runs, deploys" 0 "deployed from abc" deploy "" error "queued null" "in_progress null" "completed success"
check "deploy failed"          1 "ended as 'failure'" deploy "in_progress null" "completed failure"
check "deploy cancelled"       1 "ended as 'cancelled'" deploy "completed cancelled"
check "never appears"          1 "no check run from Workers Builds appeared" deploy ""
check "never finishes"         1 "still 'in_progress'" deploy "in_progress null"
# Not being able to ask is not a broken deploy: its own exit code, which the workflow does not make red.
check "API unreadable"         3 "::warning::could not tell" deploy error
check "API lost while waiting" 3 "::warning::could not tell" deploy "in_progress null" error
check "API back, no deploy"    1 "no check run from Workers Builds appeared" deploy error ""

# --- the URLs ----------------------------------------------------------------
check "type, charset ignored"  0 ok verdict 200 text/html "200|text/html; charset=utf-8||12"
check "wrong status"           0 "status 500" verdict 200 text/html "500|text/html||12"
check "unexpected 404"         0 "10 minutes" verdict 200 text/html "404|text/html||12"
check "no answer"              0 "status 000" verdict 200 text/html "000|||0"
check "wrong type"             0 "type 'application/octet-stream'" verdict 200 text/html "200|application/octet-stream||12"
check "empty body"             0 "empty body" verdict 200 text/html "200|text/html||0"
check "range"                  0 ok verdict 206 application/gzip "206|application/gzip||100"
check "range ignored"          0 "status 200" verdict 206 application/gzip "200|application/gzip||9999"
check "range too long"         0 "9999 bytes" verdict 206 application/gzip "206|application/gzip||9999"
check "redirect"               0 ok verdict 301 /help/ "301||https://dev.example/help/|0"
check "redirect elsewhere"     0 "redirects to" verdict 301 /help/ "301||https://other.example/help/|0"

# A body cut short still has the right status and type; only curl's exit code tells.
URLS=$T/urls
printf '200\ttext/html\t/cut\n' >"$URLS"
curl() { printf '200|text/html||1'; return "$curl_exit"; }
curl_exit=18
check "a cut transfer fails"   1 "curl exit 18" check_urls
curl_exit=0
check "a whole one does not"   0 "1 URLs on https://dev.example, 0 wrong" check_urls

probe() { [[ $1 == /good || "$*" == "/part -r 0-99" ]] && echo "$([[ $1 == /part ]] && echo 206 || echo 200)|text/html||100" || echo "404|text/html||9"; }
printf '# comment\n\n200\ttext/html\t/good\n206\ttext/html\t/part\n404\ttext/html\t/gone\n' >"$URLS"
check "all right"              0 "3 URLs on https://dev.example, 0 wrong" check_urls
printf '200\ttext/html\t/gone\n200\ttext/html\t/good\n' >"$URLS"
check "one wrong fails"        1 "2 URLs on https://dev.example, 1 wrong" check_urls
printf '# only a comment\n' >"$URLS"
check "an empty list fails"    1 "0 URLs" check_urls
URLS=$T/missing
check "a missing list fails"   1 "0 URLs" check_urls

[[ $fail == 0 ]] && echo "dev-check: all checks pass"
exit $fail
