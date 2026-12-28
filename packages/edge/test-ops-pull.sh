#!/usr/bin/env bash
#
# ops-pull.sh against a local clone, with gh and systemctl stubbed: which commits
# it moves to, and when it waits or fails. No network, no credentials.
#
#   ./test-ops-pull.sh
set -euo pipefail

here=$(dirname "$(readlink -f "$0")")
t=$(mktemp -d); trap 'rm -rf "$t"' EXIT
export GIT_CONFIG_GLOBAL=/dev/null GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
mkdir "$t/bin"
printf '#!/bin/sh\n[ "$4" = "$TIP" ] && cat "$RUNS"\n' > "$t/bin/gh"
cat > "$t/bin/systemctl" <<'E2'
#!/bin/sh
case "$2" in
  list-units) echo "bioc-ops-pull.service loaded activating start x"; echo "bioc-other.service loaded active running x"
    [ -z "${BUSY:-}" ] || echo "bioc-sync.service loaded activating start x" ;;
  show) case "$6" in bioc-other.service) echo /somewhere/else ;; *) echo "$CLONE/packages/edge" ;; esac ;;
  daemon-reload) echo reload >> "$RELOADS" ;;
esac
E2
chmod +x "$t/bin/"*

git init -q -b main "$t/up"; mkdir -p "$t/up/packages/edge"
cp "$here/ops-pull.sh" "$t/up/packages/edge/"
git -C "$t/up" add . && git -C "$t/up" commit -qm 1
git clone -q "$t/up" "$t/ops"
export CLONE="$t/ops" RUNS="$t/runs" RELOADS="$t/reloads"

land() { git -C "$t/up" commit -q --allow-empty -m "$1"; TIP=$(git -C "$t/up" rev-parse HEAD); export TIP; }
check() { # check <label> <want exit> <moved|stays> [VAR=value]
  local label=$1 want=$2 where=$3 rc=0 before; shift 3
  before=$(git -C "$t/ops" rev-parse HEAD)
  env PATH="$t/bin:$PATH" "$@" "$t/ops/packages/edge/ops-pull.sh" > "$t/out" 2>&1 || rc=$?
  [[ $where == stays ]] || before=$TIP
  [[ $rc == "$want" && $(git -C "$t/ops" rev-parse HEAD) == "$before" ]] ||
    { echo "FAIL $label: exit $rc, want $want, $where"; cat "$t/out"; exit 1; }
}
run() { printf '{"workflowName":"%s","status":"%s","conclusion":"%s","createdAt":"%s"}' "$1" "$2" "$3" "${4:-2026-01-01T00:00:00Z}"; }

TIP=none; export TIP
check "up to date" 0 stays
land 2
echo "[]" > "$RUNS"; check "CI not started" 0 stays
: > "$RUNS"; check "gh said nothing" 1 stays
echo "[$(run seams completed success "$(date -u +%Y-%m-%dT%H:%M:%SZ)")]" > "$RUNS"; check "CI just started" 0 stays
echo "[$(run seams completed success),$(run test in_progress "")]" > "$RUNS"; check "CI running" 0 stays
echo "[$(run seams completed success),$(run test completed failure)]" > "$RUNS"; check "CI failed" 1 stays
echo "[$(run seams completed success),$(run test completed cancelled)]" > "$RUNS"; check "CI cancelled" 1 stays
echo "[$(run seams completed success),$(run test completed skipped)]" > "$RUNS"
check "a unit is running" 0 stays BUSY=1
[[ ! -f $RELOADS ]] || { echo "FAIL reloaded without moving"; exit 1; }
check "CI passed" 0 moved
[[ -f $RELOADS ]] || { echo "FAIL units not reloaded"; exit 1; }
# A commit made in the clone is never merged over or thrown away.
git -C "$t/ops" commit -q --allow-empty -m local; land 3
check "diverged" 128 stays
git -C "$t/ops" reset -q --hard HEAD~1
GIT_COMMITTER_DATE="$(date -d '2 days ago')" land 4
check "blocked for days" 1 stays BUSY=1
echo "[]" > "$RUNS"; check "CI never started" 1 stays
echo ok
