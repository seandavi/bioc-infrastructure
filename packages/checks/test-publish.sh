#!/usr/bin/env bash
# publish.sh must refuse every bucket value that isn't a bare, non-production name,
# before it builds or syncs anything.
set -u
cd "$(dirname "$0")"
fail=0
for b in "" bioc-site bioc-site/checks "bioc-site " ../x BIOC-SITE "r2:bioc-site"; do
  CHECKS_BUCKET="$b" ./publish.sh >/dev/null 2>&1
  rc=$?
  [[ $rc == 2 ]] || { echo "FAIL: CHECKS_BUCKET='$b' exited $rc, want 2"; fail=1; }
done
exit $fail
