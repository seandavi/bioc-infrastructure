#!/usr/bin/env bash
#
# sync.sh end to end in rsync mode: a real rsync against a local source tree,
# with rclone, curl and gen-manifest.sh stubbed. No network, no credentials.
# Pins that a run which pulled and never uploaded is caught up by the next one
# (#303).
#
#   ./test-sync.sh
set -euo pipefail

here=$(dirname "$(readlink -f "$0")")
t=$(mktemp -d); trap 'rm -rf "$t"' EXIT
mkdir -p "$t/bin" "$t/src" "$t/work" "$t/out"

# sync.sh finds its helpers next to itself, so run a copy beside a stub manifest.
cp "$here/sync.sh" "$here/repair-drift.sh" "$here/cf-purge.sh" "$here/rsync-filter" "$t/work/"
printf '#!/bin/sh\n' > "$t/work/gen-manifest.sh"

# Records which keys sync.sh asks rclone to copy and delete; moves nothing.
cat > "$t/bin/rclone" <<'STUB'
#!/usr/bin/env bash
cmd=$1 from="" plain=""
while (($#)); do
  case $1 in
    --missing-on-dst) : > "$2" ;;
    --differ) seq "${DRIFT:-0}" > "$2" ;;
    --files-from) from=$2 ;;
    --header-upload) [[ $2 != *text/plain* ]] || plain=1 ;;
  esac
  shift
done
case $cmd in
  copy) cat "$from" >> "$OUT/copy"; [[ -z $plain ]] || cat "$from" >> "$OUT/plain" ;;
  delete) cat "$from" >> "$OUT/delete" ;;
  sync) echo "whole bucket" >> "$OUT/sync" ;;
  rcat) cat > /dev/null; echo rcat >> "$OUT/rcat" ;;
esac
STUB
# Pulls for real, then reports RSYNC_RC if set: the mirror has the files and
# the run ends before uploading them. A run killed mid-pull ends the same way.
real_rsync=$(command -v rsync)
cat > "$t/bin/rsync" <<STUB
#!/bin/sh
"$real_rsync" "\$@"; rc=\$?
exit "\${RSYNC_RC:-\$rc}"
STUB
printf '#!/bin/sh\necho %s\n' "'{\"success\":true,\"result\":[{\"id\":\"z\"}]}'" > "$t/bin/curl"
chmod +x "$t/bin/"* "$t/work/"*.sh

run() { # run [VAR=value...] -- one sync.sh run; resets what the rclone stub recorded
  rm -f "$t/out/"*
  sleep 1 # logs are named to the second, and a replay orders runs by log name
  (cd "$t/work" && env PATH="$t/bin:$PATH" OUT="$t/out" CLOUDFLARE_API_TOKEN=test \
    RSYNC_SRC="$t/src/" DEST="$t/mirror" PURGE_TARGETS=example.org:example.org \
    CF_PURGE_SLEEP=0 "$@" ./sync.sh) > "$t/stdout" 2>&1
}
expect() { # expect <label> <copy|plain|delete> <expected keys...>
  local label=$1 which=$2; shift 2
  local want got
  want=$(printf '%s\n' "$@" | sed '/^$/d' | sort -u)
  got=$(sort -u "$t/out/$which" 2>/dev/null || true)
  [[ $want == "$got" ]] ||
    { echo "FAIL $label ($which)"; diff <(echo "$want") <(echo "$got"); cat "$t/stdout"; exit 1; }
}

# 1. A good run uploads what it pulled.
mkdir -p "$t/src/packages/3.24" "$t/src/packages/3.25" # links are only made to what exists
ln -s 3.24 "$t/src/packages/release"; ln -s 3.25 "$t/src/packages/devel"
echo a > "$t/src/a.txt"; echo b > "$t/src/back.txt"; echo o > "$t/src/old.txt"
run
expect "first run" copy a.txt back.txt old.txt
expect "first run" delete

# 2. A run that pulls and then ends before the upload step: nothing reaches R2.
echo index > "$t/src/PACKAGES"; echo tarball > "$t/src/new.tar.gz"; echo t > "$t/src/tmp.txt"
rm "$t/src/back.txt" "$t/src/old.txt"
if run RSYNC_RC=30; then echo "FAIL a failed rsync must fail the run"; cat "$t/stdout"; exit 1; fi
[[ -f $t/mirror/PACKAGES ]] || { echo "FAIL the failed run should have pulled PACKAGES"; exit 1; }
expect "failed run" copy
expect "failed run" delete

# 3. The next run's rsync sees PACKAGES and new.tar.gz as current, so only the
#    replay of run 2's log uploads them, and deletes old.txt. Checked against
#    the mirror: tmp.txt was pulled by run 2 and is gone again, and back.txt
#    was deleted by run 2 and is back, so replaying that delete would remove a
#    live file.
rm "$t/src/tmp.txt"; echo back-again > "$t/src/back.txt"
run
expect "run after a failed one" copy PACKAGES new.tar.gz back.txt
expect "run after a failed one" plain PACKAGES
expect "run after a failed one" delete old.txt tmp.txt

# 4. A log is replayed until its delta reaches R2, not forever.
run
expect "steady state" copy
expect "steady state" delete

# 5. Without RSYNC_SRC there is nothing safe to do. The old CRAWL=1 mode ran
#    `rclone sync` on the whole bucket, which deletes every key the docroot
#    lacks, packages/stats/ and api/ among them (#146).
if run RSYNC_SRC= CRAWL=1; then echo "FAIL no RSYNC_SRC must fail the run"; cat "$t/stdout"; exit 1; fi
for which in sync copy delete; do expect "no RSYNC_SRC" "$which"; done

# 6. Upstream loses more than DELETE_MAX files (#461). R2 is not touched, and
#    later runs, whose own rsync has nothing left to delete, refuse as well,
#    however old the logs get. 23 is what rsync exits with in production.
mkdir -p "$t/src/many"; for i in {1..5}; do echo "$i" > "$t/src/many/$i.txt"; done
run
rm "$t/src/many/"*; echo later > "$t/src/later.txt"
rm "$t/work/sync.uploaded" # a refusal holds without it too
for i in 1 2 3; do
  if run DELETE_MAX=2 RSYNC_RC=23; then echo "FAIL run $i passed a loss over DELETE_MAX"; cat "$t/stdout"; exit 1; fi
  for which in copy delete rcat; do expect "over DELETE_MAX, run $i" "$which"; done
  [[ $(cat "$t/work/"sync-*.log.refused | sort -u | wc -l) == 5 ]] || { echo "FAIL .refused should list all 5"; exit 1; }
  touch -d '20 days ago' "$t/work/"sync-*.log
done
#    Allowed once by hand, everything held back goes through.
run DELETE_MAX=5
expect "override" delete many/{1..5}.txt
expect "override" copy later.txt
[[ -z $(find "$t/work" -name 'sync-*.log' -mtime +14) ]] || { echo "FAIL uploaded logs should be pruned"; exit 1; }
#    A lost version link is one deletion, and refused too.
rm "$t/src/packages/release"
if run; then echo "FAIL a missing packages/release must fail the run"; exit 1; fi
expect "no release link" rcat
ln -s 3.99 "$t/src/packages/release"
if run; then echo "FAIL a dangling packages/release must fail the run"; exit 1; fi
expect "dangling release link" rcat
rm "$t/src/packages/release"; ln -s 3.24 "$t/src/packages/release"

# 7. The frozen archive is out of the sync (#263): upstream's changes, additions and losses there reach neither the
#    mirror nor R2. Course materials are pulled, and never deleted. A live release follows upstream.
frozen=(packages/{1.9,2.14,3.0,3.9,3.10,3.19,3.22}/x/PACKAGES checkResults/{1.9,2.14,3.0,3.19,3.22}/x.html
  packages/json/{2.5,3.22}/x.json books/3.{12,22}/x.html)
kept=(help/course-materials/2013/x.pdf course-packages/x.zip)
live=(packages/{3.23,3.24,3.30}/x/PACKAGES checkResults/{3.23,3.30}/x.html help/x.html books/3.23/x.html packages/json/3.24/x.json)
for k in "${frozen[@]}"; do mkdir -p "$t/mirror/${k%/*}"; echo old > "$t/mirror/$k"; done
for k in "${frozen[@]}" "${kept[@]}" "${live[@]}"; do mkdir -p "$t/src/${k%/*}"; echo changed > "$t/src/$k"; done
echo new > "$t/src/packages/3.22/new.txt"
run
expect "changes upstream" copy "${kept[@]}" "${live[@]}"
expect "changes upstream" delete
for k in "${frozen[@]}" "${kept[@]}" "${live[@]}" packages/3.22/new.txt; do rm "$t/src/$k"; done
find "$t/src" -mindepth 1 -type d -empty -delete
mkdir -p "$t/src/packages/3.24" "$t/src/packages/3.25" # the version links must lead somewhere
run
expect "losses upstream" delete "${live[@]}"
ln -s 3.24 "$t/src/packages/3.22"; echo gone > "$t/src/packages/3.9"; mkdir -p "$t/src/books"; ln -s nowhere "$t/src/books/3.12"
run
expect "a link or a file in place of a release" delete
for k in "${frozen[@]}"; do [[ $(cat "$t/mirror/$k") == old ]] || { echo "FAIL the mirror's $k changed"; exit 1; }; done
for k in "${kept[@]}"; do [[ -f $t/mirror/$k ]] || { echo "FAIL the mirror lost $k"; exit 1; }; done

# 8. A reconcile that finds more than a little drift fails, so that someone is told (#477).
drift() { DRIFT=$1 run RECONCILE=1 RECONCILE_MAX=2; }
drift 2 || { echo "FAIL a little drift is not a failure"; cat "$t/stdout"; exit 1; }
if drift 3; then echo "FAIL drift must fail the reconcile"; exit 1; fi
grep -q 'differs from the mirror in 3 files' "$t/stdout" || { echo "FAIL the reconcile should say how much"; cat "$t/stdout"; exit 1; }

#    repair-drift.sh uploads what such a list names and the mirror has, and deletes nothing.
rm -f "$t/out/"*; echo x > "$t/mirror/NEWS"; echo x > "$t/mirror/drifted.html"
printf 'NEWS\ngone.html\n' > "$t/work/sync-1.log.missing"; echo drifted.html > "$t/work/sync-1.log.differ"
(cd "$t/work" && env PATH="$t/bin:$PATH" OUT="$t/out" CLOUDFLARE_API_TOKEN=test DEST="$t/mirror" ./repair-drift.sh sync-1.log) > "$t/stdout" 2>&1 ||
  { echo "FAIL repair-drift.sh"; cat "$t/stdout"; exit 1; }
expect "repair" copy NEWS drifted.html
expect "repair" plain NEWS
expect "repair" delete

# 9. Every prefix the filter freezes is locked in R2, and no live one is.
python3 - "$here/archive-locks.json" "${frozen[@]}" -- "${kept[@]}" "${live[@]}" packages/stats/x packages/3.23/x site/x <<'PY'
import json, sys
locks = [r["prefix"] for r in json.load(open(sys.argv[1]))["rules"] if r["enabled"]]
i = sys.argv.index("--")
locked = lambda k: any(k.startswith(p) for p in locks)
bad = [k for k in sys.argv[2:i] if not locked(k)] + [k for k in sys.argv[i + 1:] if locked(k)]
sys.exit(f"FAIL archive-locks.json is wrong about {bad}" if bad else 0)
PY

echo "ok"
