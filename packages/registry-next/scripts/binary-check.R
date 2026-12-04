# In-image load check for compiled Linux binaries (ADR 0018, issue #271).
#
# Runs inside the bioconductor_docker image a Bioconductor version uses, on the
# architecture being checked. Asks registry-next for compiled binaries not yet
# checked in this image, installs each into a fresh library and loads it in a
# new R process, and writes ok/not ok to OUT_FILE. It holds no credentials and
# posts nothing: the packages it installs and loads are third-party code, so a
# separate job reports the file (scripts/binary-check-report.py).
#
# Environment:
#   REGISTRY_ORIGIN       registry-next origin (default the workers.dev Worker)
#   BIOC_VERSION          default 3.25
#   LIMIT                 binaries to ask for (default 150)
#   IMAGE                 bioconductor/bioconductor_docker@sha256:<digest of this arch>
#   OUT_FILE              results JSON, rewritten after each binary (default binary-check-results.json)
#   TIME_BUDGET_SECONDS   stop starting new binaries after this (default 4 h)
#   PENDING_FILE          read the pending JSON from this file instead of the registry
#   DEP_LIB               the dependency library shared across binaries (default a new temporary directory)
#   DEP_REPOS             comma-separated repositories for dependencies, replacing the defaults
# A pending binary may carry `url`, a full download URL that overrides
# REGISTRY_ORIGIN + path (for fixtures; see scripts/binary-check-fixture.sh).

env <- function(name, default = "") {
  v <- Sys.getenv(name)
  if (nzchar(v)) v else default
}
origin <- env("REGISTRY_ORIGIN", "https://bioc-registry-next.seandavi.workers.dev")
bioc <- env("BIOC_VERSION", "3.25")
image <- env("IMAGE")
pending_file <- env("PENDING_FILE")
out_file <- env("OUT_FILE", "binary-check-results.json")
deadline <- Sys.time() + as.numeric(env("TIME_BUDGET_SECONDS", "14400"))
arch <- R.version$arch # x86_64 | aarch64, the spelling the public Linux path uses
if (!nzchar(pending_file) && !nzchar(image)) stop("IMAGE is required unless PENDING_FILE is set")

pending <- if (nzchar(pending_file)) {
  jsonlite::fromJSON(pending_file, simplifyVector = FALSE)
} else {
  jsonlite::fromJSON(sprintf(
    "%s/api/v1/binary-checks/pending?bioc_version=%s&arch=%s&image=%s&limit=%s",
    origin, bioc, arch, URLencode(image, reserved = TRUE), env("LIMIT", "150")
  ), simplifyVector = FALSE)
}
stopifnot(identical(pending$arch, arch))
binaries <- pending$binaries
message(sprintf("%d pending %s binaries for Bioconductor %s (R %s)",
                length(binaries), arch, bioc, pending$r_minor))

results <- list()
save_results <- function() {
  writeLines(jsonlite::toJSON(list(image = image, arch = arch, results = results), auto_unbox = TRUE), out_file)
}
save_results()
if (!length(binaries)) quit(status = 0)

work <- tempfile("binary-check-")
deplib <- env("DEP_LIB", file.path(work, "deps"))
dir.create(deplib, recursive = TRUE, showWarnings = FALSE)
dir.create(work, showWarnings = FALSE)
# Cumulative across binaries; install.packages() sees what is already here.
.libPaths(c(deplib, .libPaths()))
distro_dir <- sub(".*/bin/linux/([^/]+)/.*", "\\1", binaries[[1]]$path) # resolute-x86_64
repos <- if (nzchar(env("DEP_REPOS"))) strsplit(env("DEP_REPOS"), ",")[[1]] else c(
  universe = sprintf("https://bioc.r-universe.dev/bin/linux/%s/%s/", distro_dir, pending$r_minor),
  # r-universe does not build annotation or experiment data packages.
  BioCann = sprintf("https://bioconductor.org/packages/%s/data/annotation", bioc),
  BioCexp = sprintf("https://bioconductor.org/packages/%s/data/experiment", bioc),
  CRAN = getOption("repos")[["CRAN"]]
)
base_pkgs <- rownames(installed.packages(priority = "base"))
fields <- c("Depends", "Imports", "LinkingTo")

# The requirements in a DESCRIPTION row's `which` fields: one row per package, with its
# version constraint (op "" when there is none). R and base packages are left out; an entry
# that does not parse keeps package NA, so it is never met.
requirements <- function(desc, which) {
  x <- desc[1, intersect(which, colnames(desc))]
  x <- trimws(unlist(strsplit(gsub("\\s+", " ", x[!is.na(x)]), ",")))
  x <- x[nzchar(x)]
  m <- regmatches(x, regexec("^([[:alnum:].]+) ?(\\( ?(>=|<=|==|!=|>|<) ?([^ )]+) ?\\))?$", x))
  part <- function(i) vapply(m, function(g) if (length(g)) g[[i]] else NA_character_, "")
  r <- data.frame(package = part(2), op = part(4), version = part(5))
  r[is.na(r$package) | !r$package %in% c("R", base_pkgs), , drop = FALSE]
}

meets <- function(have, op, want) {
  !nzchar(op) || isTRUE(tryCatch(
    do.call(op, list(package_version(have), package_version(want))),
    error = function(e) FALSE
  ))
}

# The requirements in reqs, and recursively in the installed packages they name, that the
# libraries do not meet: the package is missing, or the copy that loads (the first on
# .libPaths()) has a version outside the constraint.
unmet <- function(reqs) {
  ip <- installed.packages(noCache = TRUE)
  ip <- ip[!duplicated(ip[, "Package"]), , drop = FALSE]
  rownames(ip) <- ip[, "Package"]
  bad <- reqs[0, ]
  seen <- character()
  while (nrow(reqs)) {
    r <- reqs[1, ]
    reqs <- reqs[-1, ]
    if (is.na(r$package) || !r$package %in% rownames(ip) ||
        !meets(ip[r$package, "Version"], r$op, r$version)) {
      bad <- rbind(bad, r)
    } else if (!r$package %in% seen) {
      seen <- c(seen, r$package)
      reqs <- rbind(reqs, requirements(ip[r$package, , drop = FALSE], c("Depends", "Imports")))
    }
  }
  bad
}

tail_chars <- function(lines, n = 2000) {
  s <- paste(lines, collapse = "\n")
  if (nchar(s) > n) substr(s, nchar(s) - n + 1, nchar(s)) else s
}

r_cmd <- function(args, libs, timeout) {
  out <- suppressWarnings(system2(
    file.path(R.home("bin"), "R"), args, stdout = TRUE, stderr = TRUE,
    env = sprintf("R_LIBS=%s", paste(libs, collapse = ":")), timeout = timeout
  ))
  list(ok = is.null(attr(out, "status")) || attr(out, "status") == 0, out = out)
}

checked <- 0
for (b in binaries) {
  if (Sys.time() > deadline) {
    message("time budget spent; leaving the rest for the next run")
    break
  }
  label <- sprintf("%s %s", b$package, b$version)
  file <- file.path(work, basename(b$path))
  url <- if (is.null(b$url)) paste0(origin, b$path) else b$url
  got <- tryCatch(download.file(url, file, mode = "wb", quiet = TRUE), error = function(e) 1)
  if (got != 0 || tools::sha256sum(file) != b$sha256) {
    message(label, ": SKIP download failed or sha256 mismatch")
    next
  }

  exdir <- file.path(work, "desc")
  # An unreadable tarball gets no requirements; R CMD INSTALL then reports it.
  reqs <- tryCatch({
    untar(file, files = file.path(b$package, "DESCRIPTION"), exdir = exdir)
    requirements(read.dcf(file.path(exdir, b$package, "DESCRIPTION")), fields)
  }, error = function(e) requirements(matrix(character(), 1, 0), fields))
  unlink(exdir, recursive = TRUE)
  # Missing or too old (or too new): install from the repositories, which also installs what
  # the new packages need; then look again, since an upgrade can bring requirements of its own.
  for (round in 1:3) {
    bad <- unmet(reqs)
    if (!nrow(bad) || all(is.na(bad$package))) break
    try(install.packages(unique(na.omit(bad$package)), lib = deplib, repos = repos,
                         dependencies = fields, Ncpus = parallel::detectCores(), quiet = TRUE))
  }
  bad <- unmet(reqs)
  if (nrow(bad)) {
    # Not the binary's fault: leave it unreported so a later run retries it.
    message(label, ": SKIP requirements not met: ",
            paste(ifelse(nzchar(bad$op), sprintf("%s (%s %s)", bad$package, bad$op, bad$version), bad$package),
                  collapse = ", "))
    unlink(file)
    next
  }

  testlib <- file.path(work, "test")
  dir.create(testlib)
  inst <- r_cmd(c("CMD", "INSTALL", "-l", testlib, shQuote(file)), c(testlib, deplib), 600)
  run <- if (inst$ok) {
    r_cmd(c("--no-save", "--quiet", "-e", shQuote(sprintf("suppressPackageStartupMessages(library(%s))", b$package))),
          c(testlib, deplib), 600)
  } else inst
  unlink(c(testlib, file), recursive = TRUE)

  message(label, if (run$ok) ": ok" else ": NOT OK")
  results[[length(results) + 1]] <- list(
    sha256 = b$sha256, ok = run$ok, detail = if (run$ok) "" else tail_chars(run$out)
  )
  save_results()
  checked <- checked + 1
}
message(sprintf("checked %d of %d; results in %s", checked, length(binaries), out_file))
