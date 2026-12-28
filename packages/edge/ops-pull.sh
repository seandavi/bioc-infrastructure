#!/usr/bin/env bash
#
# Move the operations clone, which every edge and traffic unit runs from, to the
# tip of `main` (ADR 0019, #309). Run by bioc-ops-pull.timer.
#
# Only a commit whose CI on `main` passed, only as a fast-forward, and never
# while one of the units is running from the clone. Exit 0 when up to date or
# when it is worth waiting for the next run; exit 1, and so a GitHub issue, when
# someone has to look: CI failed on the tip, or the clone cannot fast-forward.
#
# Rollback: revert on `main`. To hold the clone where it is meanwhile:
# systemctl --user stop bioc-ops-pull.timer
set -euo pipefail
root=$(git -C "$(dirname "$(readlink -f "$0")")" rev-parse --show-toplevel)
cd "$root"

git fetch -q origin main
old=$(git rev-parse HEAD) new=$(git rev-parse origin/main)
[[ $old != "$new" ]] || exit 0

# Runs of the push itself. A commit's scheduled runs (health, parity) judge the
# live site, not the commit. seams.yml runs on every push, so no runs at all
# means GitHub has not started them yet.
runs=$(gh run list --commit "$new" --event push --limit 100 --json workflowName,status,conclusion)
if jq -e 'length == 0 or any(.[]; .status != "completed")' <<< "$runs" > /dev/null; then
  echo "waiting: CI on ${new:0:7} has not finished"
  exit 0
fi
failed=$(jq -r '[.[] | select(.conclusion | IN("success", "skipped", "neutral") | not) | .workflowName] | join(", ")' <<< "$runs")
if [[ -n $failed ]]; then
  echo "staying at ${old:0:7}: CI on ${new:0:7} did not pass: $failed" >&2
  exit 1
fi

# After the slow calls, so as little as possible can start in between.
for u in $(systemctl --user list-units 'bioc-*.service' --state=active,activating,reloading,deactivating --plain --no-legend | awk '{print $1}'); do
  [[ $u != bioc-ops-pull.service ]] || continue
  if [[ $(systemctl --user show -p WorkingDirectory --value "$u")/ == "$root"/* ]]; then
    echo "waiting: $u is running"
    exit 0
  fi
done

git merge -q --ff-only "$new"
echo "moved ${old:0:7} -> ${new:0:7}"
# The unit files are symlinks into the clone. This picks up changed ones; a new
# unit is still linked and enabled by hand.
systemctl --user daemon-reload
