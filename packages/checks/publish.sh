#!/usr/bin/env bash
# Build the checks pages for /checks/ and publish them to the checks/ prefix of $CHECKS_BUCKET,
# which the dev bioc-site Worker serves at /checks/. Key contract:
# https://seandavi.github.io/bioc-infrastructure/bucket-keys.html
# The prefix is overwritten in place: `rclone sync` also deletes pages the new build no longer
# has, such as a removed package's.
#
#   CHECKS_BUCKET=bioc-web ./publish.sh
#
# Needs an rclone remote for R2 with write access to that bucket ($RCLONE_REMOTE, default r2).
set -euo pipefail
cd "$(dirname "$0")"

bucket=${CHECKS_BUCKET:-}
if [[ -z $bucket ]]; then
  echo "CHECKS_BUCKET is unset: name the bucket to publish to" >&2
  exit 2
fi
# A bare R2 bucket name only: a path (bioc-site/x) would slip past the check below.
if [[ ! $bucket =~ ^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$ ]]; then
  echo "CHECKS_BUCKET must be a bare bucket name, got: $bucket" >&2
  exit 2
fi
# bioc-site is production's bucket; nothing there reads checks/ and nothing here may write it.
if [[ $bucket == bioc-site ]]; then
  echo "refusing to publish to bioc-site" >&2
  exit 2
fi

CHECKS_BASE=/checks npm run build
./check-base.sh dist /checks
[[ -f dist/index.html ]] || { echo "dist/index.html missing; not publishing" >&2; exit 1; }
rclone sync --checksum dist/ "${RCLONE_REMOTE:-r2}:$bucket/checks/"
