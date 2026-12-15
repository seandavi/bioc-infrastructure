#!/usr/bin/env bash
# Fail if a build in DIR links outside BASE: a root-absolute href, src or action in the HTML,
# or an href built in the job page's script. Run on a build made with CHECKS_BASE=BASE.
#
#   ./check-base.sh dist /checks
set -euo pipefail
dir=${1:?usage: check-base.sh DIR BASE}
base=${2:?usage: check-base.sh DIR BASE}
base=${base%/}/

escaped=$( { grep -rhoE '(href|src|action)="/[^"]*"' "$dir" --include='*.html' || true
             grep -rhoE 'href:`/[^`]*`' "$dir" --include='*.js' || true; } |
           grep -vE "^(href|src|action)[=:][\"\`]${base}|^(href|src|action)=\"//" || true)
if [[ -n $escaped ]]; then
  echo "links outside $base:" >&2
  sort <<<"$escaped" | uniq -c | sort -rn | head -20 >&2
  exit 1
fi
echo "every link in $dir is under $base"
