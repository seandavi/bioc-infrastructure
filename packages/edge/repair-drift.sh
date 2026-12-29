#!/usr/bin/env bash
#
# Upload what a reconcile found missing or different in R2, as sync.sh would have,
# purge it, and compare again. Never deletes. Run from the operations clone, with
# the lock the sync uses (notes/ops/operations.md, "The weekly check finds drift"):
#
#   flock "$XDG_RUNTIME_DIR/bioc-mirror.lock" ./repair-drift.sh sync-<time>.log
set -euo pipefail
here=$(dirname "$(readlink -f "$0")"); log=$1
BUCKET=${BUCKET:-bioc-site} DEST=${DEST:-mirror}
. "$here/cf-purge.sh"
: "${CLOUDFLARE_API_TOKEN:?run: set -a; . ./.env; set +a}"
work=$(mktemp -d); trap 'rm -rf "$work"' EXIT

sort -u "$log.missing" "$log.differ" | while IFS= read -r k; do
  [[ ! -f $DEST/$k ]] || printf '%s\n' "$k"
done > "$work/keys"
[[ -s $work/keys ]] || { echo "nothing to repair"; exit 0; }
# Extensionless files first, typed: see sync.sh.
awk -F/ '$NF !~ /\./' "$work/keys" > "$work/extless"
copy=(rclone copy "$DEST" "r2:$BUCKET" --no-traverse --checksum --transfers 32 --log-level INFO --log-file "$work/log")
[[ ! -s $work/extless ]] || "${copy[@]}" --files-from "$work/extless" --header-upload "Content-Type: text/plain; charset=utf-8"
"${copy[@]}" --files-from "$work/keys"

mapfile -t changed < <(sed -n 's/.*INFO  : \(.*\): \(Copied\|Updated\).*/\1/p' "$work/log" | sort -u)
echo "uploaded ${#changed[@]} of $(wc -l < "$work/keys")"
# In parts, because cf_purge_keys purges the whole zone above PURGE_MAX.
for ((i = 0; i < ${#changed[@]}; i += 5000)); do cf_purge_keys "${changed[@]:i:5000}"; done
rclone check "$DEST" "r2:$BUCKET" --checksum --no-traverse --files-from "$work/keys"
