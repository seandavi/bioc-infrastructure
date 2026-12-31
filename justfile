# Root checks: the commands of each package's test workflow in .github/workflows/.
# CI runs them per package, on ubuntu, only when that package changes; `just check` runs them all.
# Run one package with e.g. `just edge`. Deploy and data recipes stay in the packages' own justfiles.
#
# Needs: Node 22.18+, uv, R, rclone, rsync, jq, bc, duckdb, just, GNU tools (the shell tests are written for Linux), and
# for registry-next Postgres 18's initdb and pg_ctl on PATH, or TEST_DATABASE_URL naming a throwaway Postgres 18 on
# localhost. DATABASE_URL is ignored.

default:
    @just --list

# once per checkout
install:
    cd packages/checks && npm ci
    cd packages/registry && npm ci
    cd packages/registry-next && npm ci
    cd packages/edge/worker && npm install --no-audit --no-fund

check: seams checks docs edge health registry registry-client registry-next traffic

# seams.yml
seams:
    ./check-seams.sh

# checks-test.yml
checks:
    cd packages/checks && npm test

# docs-test.yml
docs:
    cd packages/docs && python3 ../../notes/check-links.py
    cd packages/docs && ./test-mirror-sync.sh

# edge-test.yml
edge:
    cd packages/edge/worker && npm run typecheck
    cd packages/edge && node --test worker/test.ts
    cd packages/edge && node --test worker/test-release-roll.ts
    cd packages/edge && ./test-itemize.sh
    cd packages/edge && ./test-sync.sh
    cd packages/edge && ./test-ops-pull.sh
    cd packages/edge && ./test-cf-purge.sh
    cd packages/edge && ./test-parity.sh
    cd packages/edge && ./test-dev-check.sh
    cd packages/edge && ./test-cutover-diff.sh
    cd packages/edge && ./test-gen-manifest.sh
    cd packages/edge && for f in *.sh inventory/*.sh; do bash -n "$f"; done

# health-test.yml
health:
    cd packages/health && uv run --python 3.12 --with pytest pytest tests -q

# registry-test.yml (type errors outside src/ come from workers-types and are not gated)
registry:
    cd packages/registry && npm test
    cd packages/registry && uv run --script scripts/package_changes.py --selftest
    cd packages/registry && if npx tsc -p . --noEmit 2>&1 | grep -E '^src/'; then exit 1; fi

# registry-client-test.yml
registry-client:
    cd packages/registry-client && uv run --locked --python 3.11 pytest -q
    cd packages/registry-client && uv run --locked --python 3.11 ruff check
    cd packages/registry-client && uv run --locked --python 3.11 pyright

# Script tests that run real containers are skipped unless BINARY_CHECK_IMAGE names a
# bioconductor_docker image (CI does).
#
# registry-next-test.yml: unit and database tests, data catalog, script tests.
# The database tests create and drop databases, so they never use the caller's DATABASE_URL: they use
# TEST_DATABASE_URL if it is on localhost, and otherwise a temporary cluster that is removed afterwards.
registry-next:
    #!/usr/bin/env bash
    set -euo pipefail
    unset DATABASE_URL
    url="${TEST_DATABASE_URL:-}"
    if [ -n "$url" ]; then
        # No commas (a list of hosts) and no query string.
        loopback='^postgres(ql)?://([^@/?#,]*@)?(localhost|127\.0\.0\.1)(:[0-9]+)?(/[^?#,@]*)?$'
        [[ $url =~ $loopback ]] || { echo "TEST_DATABASE_URL must be on localhost or 127.0.0.1, with no query string" >&2; exit 1; }
    else
        command -v initdb >/dev/null && command -v pg_ctl >/dev/null \
          || { echo "registry-next: put Postgres 18's initdb and pg_ctl on PATH, or set TEST_DATABASE_URL" >&2; exit 1; }
        pg=$(mktemp -d)
        trap 'pg_ctl -D "$pg/data" -m immediate stop >/dev/null 2>&1 || true; rm -rf "$pg"' EXIT
        # A password, because other users of this machine can reach the port.
        node -e 'console.log(require("crypto").randomBytes(16).toString("hex"))' > "$pg/password"
        port=$(node -e 'const s = require("net").createServer().listen(0, "127.0.0.1", () => { console.log(s.address().port); s.close(); })')
        initdb -D "$pg/data" -U postgres --auth=scram-sha-256 --pwfile="$pg/password" --encoding=UTF8 --no-sync >/dev/null
        pg_ctl -D "$pg/data" -l "$pg/log" -w -o "-h 127.0.0.1 -p $port -k '' -c timezone=UTC -c max_connections=300 -c fsync=off" start >/dev/null \
          || { cat "$pg/log" >&2; exit 1; }
        url="postgres://postgres:$(cat "$pg/password")@127.0.0.1:$port/postgres"
    fi
    cd packages/registry-next
    npm run typecheck
    DATABASE_URL="$url" npm test
    d=$(mktemp -d)
    uv run --script scripts/package_changes.py --selftest "$d"
    node --experimental-strip-types scripts/sample-catalog.ts "$d"
    uvx --from 'frictionless[pandas,parquet]==5.21.0' frictionless validate "$d/datapackage.json" --skip-errors byte-count,hash-count
    python3 -m unittest discover -s scripts

# traffic-test.yml
traffic:
    cd packages/traffic && for s in $(grep -l -- '--self-check' *.py); do echo "== $s"; TMPDIR="${TMPDIR:-/tmp}" ./"$s" --self-check || exit 1; done
    cd packages/traffic && ./test-sql.sh
