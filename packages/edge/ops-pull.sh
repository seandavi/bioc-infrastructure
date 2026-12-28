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

# Not yet: try again at the next run. After a day of that, someone has to look.
wait_for() {
  echo "waiting at ${old:0:7} for ${new:0:7}: $1"
  (($(date +%s) - $(git log -1 --format=%ct "$new") < 86400)) || { echo "for more than a day" >&2; exit 1; }
  exit 0
}

# Runs of the push itself. A commit's scheduled runs (health, parity) judge the
# live site, not the commit. seams.yml runs on every push, so no runs at all
# means GitHub has not started them. It creates a push's runs within seconds of
# each other; the five minutes are so that a late one is not missed.
runs=$(gh run list --commit "$new" --event push --limit 100 --json workflowName,status,conclusion,createdAt)
verdict=$(jq -r '
  if length == 0 then "CI has not started"
  elif any(.[]; .status != "completed") then "CI has not finished"
  elif any(.[]; .conclusion | IN("success", "skipped", "neutral") | not) then "failed"
  elif any(.[]; now - (.createdAt | fromdate) < 300) then "CI started less than 5 minutes ago"
  else "passed" end' <<< "$runs")
case $verdict in
  passed) ;;
  failed) echo "staying at ${old:0:7}: CI on ${new:0:7} did not pass: $(jq -c 'map({workflowName, conclusion})' <<< "$runs")" >&2; exit 1 ;;
  CI*) wait_for "$verdict" ;;
  *) echo "no answer about CI on ${new:0:7}: $runs" >&2; exit 1 ;;
esac

# After the slow calls, so as little as possible can start in between. One that
# does keeps the script it opened: git replaces files, it does not rewrite them.
units=$(systemctl --user list-units 'bioc-*.service' --state=active,activating,reloading,deactivating --plain --no-legend)
for u in $(awk '{print $1}' <<< "$units"); do
  [[ $u != bioc-ops-pull.service ]] || continue
  dir=$(systemctl --user show -p WorkingDirectory --value "$u")
  [[ $dir/ != "$root"/* ]] || wait_for "$u is running"
done

git merge -q --ff-only "$new"
echo "moved ${old:0:7} -> ${new:0:7}"
# The unit files are symlinks into the clone. This picks up changed ones; a new
# unit is still linked and enabled by hand.
systemctl --user daemon-reload
