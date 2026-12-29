#!/usr/bin/env bash
#
# Push the local mirror to R2, then purge exactly the objects that changed.
#
#   RSYNC_SRC=$RSYNC_SRC ./sync.sh
#                                      pull from the upstream docroot host, push only what moved
#   RECONCILE=1 ./sync.sh              report where R2 differs from the mirror
#   DRY_RUN=1 ./sync.sh                report what would change, change nothing
#
# rsync computes the delta while pulling, and we feed only those keys to
# rclone. A full `rclone sync` of 3.7M objects would be pathological: R2's
# ListObjectsV2 returns size/ETag/LastModified but not user metadata, and
# rclone keeps mtime in user metadata -- so a modtime comparison forces a HEAD
# per object. 3.7M Class B ops per run, hours before a byte moves.
#
# It would also delete every key the docroot lacks: packages/stats/, api/,
# archive.bioconductor.org/, the site builds. So nothing here syncs the bucket
# as a whole; deletions are only ever the keys rsync itself deleted.
#
# Worker cache entries are keyed by resolved R2 object key (cacheUrl() in
# worker/src/keys.ts), so the keys reported as changed map 1:1 onto the
# URLs to purge. Keying on request URLs instead would mean purging every URL
# form that resolves to an object -- /help/, /help and /help/index.html.
set -euo pipefail

BUCKET=${BUCKET:-bioc-site}
DEST=${DEST:-mirror}
# What the pull includes, as rsync filter rules. Kept in a file rather than
# inline because it is the scope decision, not a tuning knob -- see the header
# of ./rsync-filter for what is dropped and what it costs.
RSYNC_FILTER=${RSYNC_FILTER:-$(dirname "$0")/rsync-filter}
# How many changed URLs are still worth purging one at a time, rather than
# giving up and dropping the whole edge cache. The mechanics of the purge
# itself -- batch size, pacing, retries -- live in cf-purge.sh.
#
# The old ceiling of 300 came with a rationale written when this bucket held
# 507 objects: past a few hundred changes, purging the zone was fewer API calls
# than purging each URL. That reasoning does not survive the bucket growing to
# 1.65M objects. A zone purge now discards the entire edge cache, so every one
# of those objects refills from R2 on next request -- and the cache is the
# whole point of the architecture, not an optimisation on top of it.
#
# 10,000 is 100 requests and ~13 seconds of rate budget. Past that a zone purge
# genuinely is simpler, and a change that large should have a human attached
# anyway -- a release roll drops ~129k objects in one run.
PURGE_MAX=${PURGE_MAX:-10000}
# Which hosts get purged: PURGE_TARGETS in cf-purge.sh.
#
# How many deletions a run may pass on to R2 (#461). Past that, upstream more
# likely lost a volume than removed files, so the run fails before touching R2
# and every later run fails too, until upstream is repaired or someone has
# looked and allows it once: DELETE_MAX=<n> ./sync.sh. The most in one run
# over the two weeks to 2026-12-27 was 100. A release roll needs the override.
DELETE_MAX=${DELETE_MAX:-1000}

. "$(dirname "$0")/cf-purge.sh"

[[ -n ${RSYNC_SRC:-} || -d $DEST ]] ||
  { echo "no mirror at $DEST" >&2; exit 1; }
: "${CLOUDFLARE_API_TOKEN:?run: ./make-env.sh && set -a && . ./.env && set +a}"

log=sync-$(date +%Y%m%dT%H%M%S).log

# Reconciliation. RSYNC_SRC mode trusts rsync's delta and never looks at the
# bucket, so a failed upload or a hand-edited object diverges silently and
# forever. This is the pass that catches it, and it is why the delta mode is
# safe to run hourly.
#
# --checksum, not the default size+modtime: R2 returns the MD5 as the ETag on
# single-part uploads, so both sides of the comparison come out of the bucket
# LIST -- no HEAD per object. It costs a full local read to hash 488 GB, which
# is exactly why this is a weekly job and not the hourly one.
if [[ -n ${RECONCILE:-} ]]; then
  # rclone check exits non-zero when it finds differences, which is the
  # interesting case, not an error -- so don't let set -e eat it.
  rclone check "$DEST" "r2:$BUCKET" --checksum --checkers 32 \
    --missing-on-dst "$log.missing" --differ "$log.differ" || true
  echo "drift: $(wc -l < "$log.missing") missing on R2, $(wc -l < "$log.differ") differing"
  echo "re-upload with: rclone copy $DEST r2:$BUCKET --checksum --files-from <(cat $log.missing $log.differ) --no-traverse, then purge them"
  # A failure, so that bioc-notify files an issue: 22,000 stale files were found
  # and listed two weeks in a row, and nobody was told (#477). A few can be left
  # by a run that failed just before; the next one uploads them.
  n=$(cat "$log.missing" "$log.differ" | wc -l)
  ((n <= ${RECONCILE_MAX:-100})) || { echo "R2 differs from the mirror in $n files" >&2; exit 1; }
  exit
fi

: "${RSYNC_SRC:?is unset; refusing to run. Set it (see make-env.sh)}"

# rsync is the only way in: the upstream docroot host is rrsync-locked, so nothing else can
# even enumerate it. Since it has to run anyway, let it compute the delta.
#
# %i is an 11-char itemize code, %n the path relative to $DEST -- which is
# exactly what `rclone --files-from` wants. Splitting on `|` is safe: no path
# in the docroot contains one (inventory/README.md, "Access notes").
mkdir -p "$DEST"
[[ -f $RSYNC_FILTER ]] || { echo "no filter file at $RSYNC_FILTER" >&2; exit 1; }
# rsync's exit code needs interpreting, not trusting. 23 means "some files
# could not be transferred" and 24 means "some vanished before transfer" --
# both are *normal* against a live docroot that is being rebuilt underneath
# us, and 23 is permanent here: a dozen upstream files have been unreadable
# since before this project started (they 403 from production too).
#
# Under set -e an unhandled 23 aborts the script the instant rsync returns,
# so nothing after this point runs: no upload, no deletion, no symlink map,
# no purge. The delta sync would fail on every run while looking like it
# merely had a warning. Measured: a real run exited 23 after 21 minutes
# having done nothing but the pull.
set +e
rsync -a --delete --out-format='%i|%n' \
  --filter="merge $RSYNC_FILTER" \
  ${DRY_RUN:+--dry-run} \
  "$RSYNC_SRC" "$DEST/" > "$log" 2> "$log.err"
rc=$?
set -e
case $rc in
  0) ;;
  23|24) echo "rsync exit $rc: $(grep -c 'Permission denied\|vanished' "$log.err" || true) files skipped (unreadable or vanished) -- see $log.err" ;;
  *) echo "rsync failed, exit $rc -- aborting before touching R2" >&2
     tail -3 "$log.err" >&2; exit $rc ;;
esac

# `>f` = file content received. This is a *superset* of what R2 needs, and
# the difference is not academic: rsync's quick check is size+mtime, so a
# file the builder rewrote with identical bytes still itemizes `>f..t......`
# and lands here. checkResults/ regenerates nightly across 2.6M files -- taken
# at face value that is 2.6M pointless uploads and a nightly full-zone purge.
# (`.f` is attribute-only, e.g. `.f...p.....` for chmod. Not a transfer.)
#
# Deletions of directories carry a trailing slash; object storage has no
# directories, so drop them.
cand=$(mktemp) gone=$(mktemp) links=$(mktemp) extless=$(mktemp)
trap 'rm -f "$cand" "$gone" "$links" "$extless"' EXIT
awk -F'|' '$1 ~ /^>f/         {print $2}' "$log" > "$cand"
awk -F'|' '$1 ~ /^\*deleting/ && $2 !~ /\/$/ {print $2}' "$log" > "$gone"

# A run that ends after pulling but before its uploads finish -- killed by
# the unit's TimeoutStartSec during a long pull, an rsync error, a failed
# rclone -- leaves files in the mirror that R2 lacks, and no later rsync
# offers them again: to rsync they are current. Two such runs in a row left
# 3.25 data/annotation without its PACKAGES for a day (#303).
#
# So sync.uploaded names the last log whose delta reached R2, and every log
# after it is replayed with this run's. A replayed log is history, not state,
# hence the checks against the mirror: a file it pulled may be gone since,
# and one it deleted may be back.
#
# No sync.uploaded (the first run with this code) replays nothing. To replay
# by hand, write the name of the last good run's log into it.
last=$(cat sync.uploaded 2>/dev/null || true)
for f in sync-*.log; do
  [[ -n $last && $f > $last && $f < $log ]] || continue
  echo "replaying $f: its delta never reached R2"
  awk -F'|' '$1 ~ /^>f/         {print $2}' "$f" |
    while IFS= read -r k; do [[ ! -f $DEST/$k ]] || printf '%s\n' "$k"; done >> "$cand"
  awk -F'|' '$1 ~ /^\*deleting/ && $2 !~ /\/$/ {print $2}' "$f" |
    while IFS= read -r k; do [[ -e $DEST/$k || -L $DEST/$k ]] || printf '%s\n' "$k"; done >> "$gone"
done
sort -u -o "$cand" "$cand"; sort -u -o "$gone" "$gone"

# After the replay, so a refused loss is counted again by every later run: a
# refusal leaves sync.uploaded alone. Not rsync's --max-delete: the next run
# would carry on from where it stopped, and its exit 25 is hidden by the 23 that
# every run here ends with.
#
# Nothing is uploaded either: the symlink map and the indexes describe the same
# damaged tree. The two links are checked by name because losing them is one
# deletion each, and every BiocManager install goes through them.
n_gone=$(wc -l < "$gone")
if ((n_gone > DELETE_MAX)); then
  cp "$gone" "$log.refused"
  [[ -s sync.uploaded ]] || echo "${log%.log}" > sync.uploaded # sorts just before $log: the next run replays it
  echo "refusing: $n_gone deletions, more than DELETE_MAX=$DELETE_MAX. R2 not touched. They are listed in $log.refused;" \
    "what to do is in notes/ops/operations.md, \"The sync refuses to delete\"" >&2
  exit 1
fi
for l in packages/release packages/devel; do
  [[ -d $DEST/$l ]] || { echo "refusing: upstream's $l link is missing or leads nowhere. R2 not touched." >&2; exit 1; }
done

# So rclone is the second, precise filter. --checksum compares local MD5
# against R2's ETag and skips the byte-identical ones. Affordable only
# because it runs over the candidate list rather than the bucket: rsync cuts
# 3.7M objects to thousands, then this cuts thousands to what actually moved.
#
# --files-from makes rclone stat only the named keys instead of listing the
# bucket. Correct *because* the list is short; the same flag on a full sync
# is the disaster it exists to avoid.
#
# Symlinks are not passed (`>f` excludes rsync's `cL`), and rclone would skip
# them anyway without --links. That is intended: R2 has no symlinks and the
# Worker resolves them. Regenerate the map with `find $DEST -type l`.
#
# Files with no extension go up first, on their own, typed text/plain.
# rclone types by extension, so they would otherwise upload as octet-stream and
# download rather than render -- and the Worker's contentType() fallback
# cannot save them, because it only fires when the type is *missing*, not
# when it is wrong.
#
# They are real files and none of them are HTML: 35,743 in the filtered tree,
# overwhelmingly NEWS (27,065), LICENSE (7,122), README, plus the repository
# indexes R itself reads -- VIEWS, PACKAGES, DESCRIPTION. text/plain is the
# honest answer for all of them.
#
# First, because the --checksum copy below then sees them as current and
# will not overwrite the type.
awk -F/ '$NF !~ /\./' "$cand" > "$extless"

rlog=$log.rclone
: > "$rlog"
if [[ -z ${DRY_RUN:-} ]]; then
  [[ -s $extless ]] && rclone copy "$DEST" "r2:$BUCKET" --files-from "$extless" \
    --no-traverse --checksum --transfers 16 \
    --header-upload "Content-Type: text/plain; charset=utf-8" \
    --log-level INFO --log-file "$rlog"
  [[ -s $cand ]] && rclone copy "$DEST" "r2:$BUCKET" --files-from "$cand" \
    --no-traverse --checksum --transfers 16 --log-level INFO --log-file "$rlog"
  [[ -s $gone ]] && rclone delete "r2:$BUCKET" --files-from "$gone"
  echo "$log" > sync.uploaded
  # Two weeks of per-run logs is plenty to investigate a failure; the journal
  # keeps the unit's stdout regardless. Hourly runs otherwise pile up ~30 MiB/day.
  # Only here: a log not yet uploaded holds deletions the count above needs.
  find . -maxdepth 1 -name 'sync-*.log*' -mtime +14 -delete
fi

# Symlinks are upstream state, not configuration: bioc-LATEST links move
# nightly and contrib/ aliases appear whenever an R version rolls. Checking a
# map into the repo would mean a commit and a deploy per upstream change, so
# the run that observes a link is the run that publishes it. rsync recreated
# them locally, so the mirror already has the answer.
#
# Published last, deliberately. A map uploaded before the objects points at
# keys that do not exist yet.
find "$DEST" -type l -printf '%P\t%l\n' | LC_ALL=C sort |
  jq -R -s 'split("\n") | map(select(length > 0) | split("\t") | {(.[0]): .[1]}) | add // {}' \
  > "$links"
if [[ -z ${DRY_RUN:-} ]]; then
  rclone rcat "r2:$BUCKET/_symlinks.json" < "$links" \
    --header-upload "Content-Type: application/json"
fi
echo "$(jq 'length' < "$links") symlinks mapped"

# Regenerate the mirror manifest. Without this the published file list keeps
# describing whatever the last full load saw, so operators sync a stale set:
# missing new packages, fetching deleted ones, failing hashes on updated
# ones. ~72 LIST ops per run, about $0.23/month -- not worth making
# conditional on whether packages/ happened to change.
if [[ -z ${DRY_RUN:-} ]]; then
  "$(dirname "$0")/gen-manifest.sh" || echo "WARNING: manifest regeneration failed; the published one is now stale" >&2
fi

# Purge what rclone actually wrote, not what rsync offered. Using the
# candidate list here would purge thousands of URLs for a handful of real
# changes -- and blow past PURGE_MAX into a full zone purge most nights.
mapfile -t changed < <(
  { sed -n 's/.*INFO  : \(.*\): \(Copied\|Updated\).*/\1/p' "$rlog"; cat "$gone"; } | sort -u
)
echo "${#changed[@]} objects changed ($(wc -l < "$cand") rsync candidates, $(wc -l < "$gone") deleted)"

if [[ ${DRY_RUN:-} == 1 ]]; then
  printf '%s\n' "${changed[@]:0:20}"
  exit 0
fi
[[ ${#changed[@]} -gt 0 ]] || exit 0

cf_purge_keys "${changed[@]}"
