# In-image load check for compiled Linux binaries (ADR 0018, issue #271).
#
# Runs inside the bioconductor_docker image a Bioconductor version uses, on the
# architecture being checked. Asks registry-next for compiled binaries not yet
# checked in this image, installs each into a fresh library and loads it in a
# new R process, and reports ok/not ok back. A binary is listed in PACKAGES only
# after it loads here.
#
# Environment:
#   REGISTRY_ORIGIN       registry-next origin (default the workers.dev Worker)
#   BIOC_VERSION          default 3.25
#   LIMIT                 binaries to ask for (default 150)
#   IMAGE                 bioconductor/bioconductor_docker@sha256:<digest of this arch>
#   IMAGE_TAG             e.g. devel
#   MAINT_KEY             x-maint-key for POST /admin/binary-checks
#   TIME_BUDGET_SECONDS   stop starting new binaries after this (default 4 h)
#   PENDING_FILE          read the pending JSON from this file instead of the registry
#   DRY_RUN               non-empty: print the results instead of POSTing them
# A pending binary may carry `url`, a full download URL that overrides
# REGISTRY_ORIGIN + path (for fixtures).

env <- function(name, default = "") {
  v <- Sys.getenv(name)
  if (nzchar(v)) v else default
}
origin <- env("REGISTRY_ORIGIN", "https://bioc-registry-next.seandavi.workers.dev")
bioc <- env("BIOC_VERSION", "3.25")
image <- env("IMAGE")
image_tag <- env("IMAGE_TAG")
pending_file <- env("PENDING_FILE")
dry_run <- nzchar(env("DRY_RUN"))
deadline <- Sys.time() + as.numeric(env("TIME_BUDGET_SECONDS", "14400"))
arch <- R.version$arch # x86_64 | aarch64, the spelling the public Linux path uses
if (!dry_run && (!nzchar(image) || !nzchar(env("MAINT_KEY"))))
  stop("IMAGE and MAINT_KEY are required unless DRY_RUN is set")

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
if (!length(binaries)) quit(status = 0)

work <- tempfile("binary-check-")
deplib <- file.path(work, "deps")
dir.create(deplib, recursive = TRUE)
# Cumulative across binaries; install.packages() sees what is already here.
.libPaths(c(deplib, .libPaths()))
distro_dir <- sub(".*/bin/linux/([^/]+)/.*", "\\1", binaries[[1]]$path) # resolute-x86_64
repos <- c(
  universe = sprintf("https://bioc.r-universe.dev/bin/linux/%s/%s/", distro_dir, pending$r_minor),
  # r-universe does not build annotation or experiment data packages.
  BioCann = sprintf("https://bioconductor.org/packages/%s/data/annotation", bioc),
  BioCexp = sprintf("https://bioconductor.org/packages/%s/data/experiment", bioc),
  CRAN = getOption("repos")[["CRAN"]]
)
base_pkgs <- rownames(installed.packages(priority = "base"))
fields <- c("Depends", "Imports", "LinkingTo")

hard_deps <- function(desc) {
  x <- desc[1, intersect(fields, colnames(desc))]
  x <- unlist(strsplit(x[!is.na(x)], ","))
  x <- trimws(sub("\\(.*", "", x))
  setdiff(x[nzchar(x)], c("R", base_pkgs))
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

post <- function(results) {
  body <- list(image = image, image_tag = image_tag, arch = arch, results = results)
  json <- jsonlite::toJSON(body, auto_unbox = TRUE)
  if (dry_run) {
    cat(jsonlite::prettify(json), "\n")
    return(invisible())
  }
  h <- curl::new_handle(customrequest = "POST", postfields = as.character(json))
  curl::handle_setheaders(h, "content-type" = "application/json",
                          "x-maint-key" = env("MAINT_KEY"))
  res <- curl::curl_fetch_memory(paste0(origin, "/admin/binary-checks"), handle = h)
  reply <- rawToChar(res$content)
  if (res$status_code != 200) stop(sprintf("POST /admin/binary-checks: %d %s", res$status_code, reply))
  message("recorded: ", reply)
}

results <- list()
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
  # An unreadable tarball gets no dependencies; R CMD INSTALL then reports it.
  deps <- tryCatch({
    untar(file, files = file.path(b$package, "DESCRIPTION"), exdir = exdir)
    hard_deps(read.dcf(file.path(exdir, b$package, "DESCRIPTION")))
  }, error = function(e) character())
  unlink(exdir, recursive = TRUE)
  missing <- setdiff(deps, rownames(installed.packages()))
  if (length(missing)) {
    try(install.packages(missing, lib = deplib, repos = repos, dependencies = fields,
                         Ncpus = parallel::detectCores(), quiet = TRUE))
    missing <- setdiff(deps, rownames(installed.packages()))
  }
  if (length(missing)) {
    # Not the binary's fault: leave it unreported so a later run retries it.
    message(label, ": SKIP dependencies did not install: ", paste(missing, collapse = ", "))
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
  checked <- checked + 1
  if (length(results) == 25) {
    post(results)
    results <- list()
  }
}
if (length(results)) post(results)
message(sprintf("checked %d of %d", checked, length(binaries)))
