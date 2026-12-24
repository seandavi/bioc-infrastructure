#!/usr/bin/env bash
#
# After a deploy of bioc-site-dev, does dev.bioconductor.org still answer as it should?
# .github/workflows/edge-dev-check.yml runs both parts; either runs by hand.
#
#   ./dev-check.sh deploy <sha>   wait for that commit's deploy (needs gh)
#   ./dev-check.sh urls           request the URLs in dev-check-urls.tsv, once each
#
# Public GETs only.
set -uo pipefail

DEV=${DEV:-https://dev.bioconductor.org}
URLS=${URLS:-$(dirname "$(readlink -f "$0")")/dev-check-urls.tsv}
REPO=${REPO:-seandavi/bioc-infrastructure}
UA='bioc-edge-dev-check (+https://github.com/seandavi/bioc-infrastructure)'
WAIT_MAX=${WAIT_MAX:-900} # seconds; deploys have finished within two minutes of the merge
WAIT_STEP=${WAIT_STEP:-15}
SETTLE=${SETTLE:-60}

# check_run <sha> -> "<status> <conclusion>", or nothing when there is no such check run.
# Cloudflare Workers Builds posts one on each commit it deploys. The Worker itself names no
# version in its responses, so this is the public sign that a deploy happened.
check_run() {
  timeout 30 gh api "repos/$REPO/commits/$1/check-runs?check_name=Workers%20Builds%3A%20bioc-site-dev" --jq \
    '[.check_runs[] | select(.app.slug == "cloudflare-workers-and-pages")][0] // empty | "\(.status) \(.conclusion)"'
}

# wait_deploy <sha>: 0 when that commit's deploy succeeded, 1 when it failed or GitHub shows none
# finished in time, 3 when GitHub's API could not be read, which says nothing about the deploy.
wait_deploy() {
  local sha=$1 run='' last='' start=$SECONDS
  while :; do
    if ! run=$(check_run "$sha"); then
      last=''
    else
      case $run in
        'completed success')
          echo "bioc-site-dev was deployed from $sha; giving it ${SETTLE}s to reach every location"
          sleep "$SETTLE"
          return 0 ;;
        completed*)
          echo "::error::the deploy of bioc-site-dev from $sha ended as '${run#completed }'. Dev was not checked: it does not serve this commit."
          return 1 ;;
        ?*) last="the build is still '${run% *}'" ;;
        *) last='no check run from Workers Builds appeared' ;;
      esac
    fi
    ((SECONDS - start >= WAIT_MAX)) && break
    sleep "$WAIT_STEP"
  done
  if [[ -z $last ]]; then
    echo "::warning::could not tell whether bioc-site-dev was deployed from $sha: GitHub's check runs could not be read when the ${WAIT_MAX}s wait ended. Dev was not checked."
    return 3
  fi
  echo "::error::no finished deploy of bioc-site-dev from $sha after ${WAIT_MAX}s: $last. Dev was not checked: it may not serve this commit."
  return 1
}

# probe <path> [curl args] -> "status|content type|redirect target|bytes|content range", and curl's exit code:
# a transfer cut short prints a good line too.
# --retry repeats timeouts and 5xx, not a 404, which dev caches for 10 minutes.
probe() {
  curl -s -o /dev/null -D - --max-time 60 --retry 2 --retry-delay 5 -A "$UA" "${@:2}" \
    -w '%{http_code}|%{content_type}|%{redirect_url}|%{size_download}' "$DEV$1" |
    # The headers of each attempt, then the -w line. (curl's own %header{} needs 7.84.)
    awk '{ sub(/\r$/, "") } /^HTTP\// { range = "" } tolower($1) == "content-range:" { range = $2 " " $3 }
      { line = $0 } END { print line "|" range }'
}

# verdict <want status> <want type or target> <probe line> -> ok, or what is wrong
verdict() {
  local status type to bytes range
  IFS='|' read -r status type to bytes range <<<"$3"
  if [[ $status != "$1" ]]; then
    echo "status $status, expected $1"
    [[ $status != 404 ]] || echo "         (dev caches a 404 for 10 minutes: if this was just fixed, run again after that)"
  elif [[ $status == 3* ]]; then
    [[ $to == "$DEV$2" ]] && echo ok || echo "redirects to '$to', expected $DEV$2"
  elif [[ ${type%%;*} != "$2" ]]; then
    echo "type '$type', expected $2"
  elif [[ $status == 206 && $bytes != 100 ]]; then
    echo "$bytes bytes for a range of 100"
  elif [[ $status == 206 && $range != 'bytes 0-99/'* ]]; then
    echo "asked for bytes 0-99, sent '$range'"
  elif [[ $bytes == 0 ]]; then
    echo "empty body"
  else
    echo ok
  fi
}

check_urls() {
  local status want path range line v n=0 failed=0
  while IFS=$'\t' read -r status want path || [[ -n $status ]]; do
    [[ -z $status || $status == \#* ]] && continue
    n=$((n + 1))
    range=()
    [[ $status == 206 ]] && range=(-r 0-99)
    if line=$(probe "$path" "${range[@]}"); then
      v=$(verdict "$status" "$want" "$line")
    else
      v="the transfer failed, curl exit $? ($line)"
    fi
    if [[ $v == ok ]]; then echo "ok       $status $path"; else echo "WRONG    $path: $v"; failed=$((failed + 1)); fi
  done <"$URLS"
  echo "$n URLs on $DEV, $failed wrong"
  ((n > 0 && failed == 0))
}

if [[ ${BASH_SOURCE[0]} == "$0" ]]; then
  case ${1:-} in
    deploy) wait_deploy "${2:?commit sha}" ;;
    urls) check_urls ;;
    *) echo "usage: $0 deploy <sha> | urls" >&2; exit 2 ;;
  esac
fi
