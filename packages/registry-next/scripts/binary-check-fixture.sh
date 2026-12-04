#!/usr/bin/env bash
# Offline regression fixture for scripts/binary-check.R, run inside the image, from packages/registry-next:
#
#   docker run --rm --network none --platform linux/amd64 -v "$PWD:/w:ro" -w /w \
#     bioconductor/bioconductor_docker:devel bash scripts/binary-check-fixture.sh
#
# fakedep 1.0 is already in the dependency library; a local repository has fakedep 2.0.
#   needsnew    Imports fakedep (>= 2.0): fakedep must be upgraded, then it loads: ok
#   needsnewer  Imports fakedep (>= 3.0): no repository has it: skipped, not reported
#   broken      fails in .onLoad: reported not ok
set -euo pipefail
fx=$(mktemp -d)
script=$PWD/scripts/binary-check.R

# pkg name version imports namespace [zzz.R body]
pkg() {
  local d=$fx/src/$1
  mkdir -p "$d/R"
  printf 'Package: %s\nVersion: %s\nTitle: Fixture\nDescription: Fixture.\nLicense: MIT\nAuthor: x\nMaintainer: x <x@example.org>\n%s' \
    "$1" "$2" "${3:+Imports: $3
}" > "$d/DESCRIPTION"
  printf '%s\n' "$4" > "$d/NAMESPACE"
  printf '%s\n' "${5:-f0 <- function() 0}" > "$d/R/zzz.R"
  tar -czf "$fx/$1_$2.tar.gz" -C "$fx/src" "$1"
  rm -rf "$d"
}

pkg fakedep 1.0 "" 'export(f1)' 'f1 <- function() 1'
mkdir -p "$fx/deps" "$fx/probe"
R CMD INSTALL -l "$fx/deps" "$fx/fakedep_1.0.tar.gz" >/dev/null
pkg fakedep 2.0 "" 'export(f1, f2)' 'f1 <- function() 1; f2 <- function() 2'
mkdir -p "$fx/repo/src/contrib"
mv "$fx/fakedep_2.0.tar.gz" "$fx/repo/src/contrib/"
Rscript -e "tools::write_PACKAGES('$fx/repo/src/contrib', type = 'source')"
pkg needsnew 1.0 "fakedep (>= 2.0)" 'importFrom(fakedep, f2)'
pkg needsnewer 1.0 "fakedep (>= 3.0)" 'importFrom(fakedep, f2)'
pkg broken 1.0 "" '' '.onLoad <- function(...) stop("broken on purpose")'

# The fixture catches the bug: with fakedep 1.0 alone, needsnew does not install and load.
if R_LIBS=$fx/deps R CMD INSTALL -l "$fx/probe" "$fx/needsnew_1.0.tar.gz" >/dev/null 2>&1; then
  echo "fixture broken: needsnew loads against fakedep 1.0"; exit 1
fi

sha() { sha256sum "$fx/$1_1.0.tar.gz" | cut -d' ' -f1; }
entry() {
  printf '{"package":"%s","version":"1.0","sha256":"%s","repo":"bioc","path":"/packages/3.25/bioc/bin/linux/resolute-%s/4.7/src/contrib/%s_1.0.tar.gz","url":"file://%s/%s_1.0.tar.gz"}' \
    "$1" "$(sha "$1")" "$(uname -m)" "$1" "$fx" "$1"
}
printf '{"bioc_version":"3.25","r_minor":"4.7","arch":"%s","image":"","binaries":[%s,%s,%s]}' \
  "$(uname -m)" "$(entry needsnew)" "$(entry needsnewer)" "$(entry broken)" > "$fx/pending.json"

PENDING_FILE=$fx/pending.json DEP_LIB=$fx/deps DEP_REPOS=file://$fx/repo OUT_FILE=$fx/out.json \
  Rscript "$script"

NEEDSNEW=$(sha needsnew) BROKEN=$(sha broken) Rscript -e "
  r <- jsonlite::fromJSON('$fx/out.json')\$results
  print(r[, c('sha256', 'ok')])
  stopifnot(nrow(r) == 2,
            r\$ok[r\$sha256 == Sys.getenv('NEEDSNEW')],
            !r\$ok[r\$sha256 == Sys.getenv('BROKEN')],
            grepl('broken on purpose', r\$detail[r\$sha256 == Sys.getenv('BROKEN')]),
            packageVersion('fakedep', lib.loc = '$fx/deps') == '2.0')
  cat('fixture passed\n')
"
