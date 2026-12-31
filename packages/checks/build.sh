#!/usr/bin/env bash
# Build the checks pages into dist/, which wrangler.jsonc deploys as the bioc-checks Worker.
#   CHECKS_BASE=/checks ./build.sh     # the path they are served under; /checks is the default
set -euo pipefail
cd "$(dirname "$0")"
export CHECKS_BASE=${CHECKS_BASE:-/checks}
rm -rf dist
npx astro build
./check-base.sh dist "$CHECKS_BASE"
[[ -f dist$CHECKS_BASE/index.html ]] || { echo "dist$CHECKS_BASE/index.html missing" >&2; exit 1; }
# The Worker's own address used to have the pages at /.
{
  echo "/ $CHECKS_BASE/ 302"
  for d in dist"$CHECKS_BASE"/*/; do
    d=$(basename "$d")
    [[ $d == _astro ]] || printf '%s\n' "/$d $CHECKS_BASE/$d/ 302" "/$d/* $CHECKS_BASE/$d/:splat 302"
  done
} >dist/_redirects
