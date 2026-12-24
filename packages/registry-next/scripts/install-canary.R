# The daily install canary (.github/workflows/registry-next-install.yml), for one Bioconductor
# version on the platform it runs on: source packages on Linux, binaries on Windows and macOS.
#   REPOSITORIES=https://…/packages BIOC_VERSION=3.24 Rscript scripts/install-canary.R
# It fails when a package that passed the gate here has no binary, when index.json lists a file for
# this platform that PACKAGES leaves out, or when a package that has everything it needs does not
# install and load. A package that did not pass the gate here, or needs one that has no binary, is
# reported and not tried.

# Compiled packages tried every day, where they can be installed.
FIXED <- c("limma", "edgeR", "SparseArray", "HDF5Array", "DropletUtils")

# Packages known not to install, as package_version, by platform type, with the reason. They and
# what needs them are not tried. A new version is tried again, so an entry expires by itself.
cytolib <- "bundles Boost.Filesystem sources that do not compile against the headers of BH 1.93"
NADIA <- "calls reactable while it installs, but only suggests it"
KNOWN <- list(source = c(cytolib_2.26.0 = cytolib, cytolib_2.27.0 = cytolib,
                         NADIA_1.0.1 = NADIA, NADIA_1.1.0 = NADIA),
              windows = c(), macosx = c())

# Names in `listed` (name -> version, from index.json) that `db` (PACKAGES) lacks at that version.
not_in_packages <- function(listed, db) {
  names(listed)[!paste(names(listed), listed) %in% paste(db[, "Package"], db[, "Version"])]
}

# Packages in `index` whose published version passed the gate for `os` and that are not in `listed`.
passed_not_listed <- function(index, os, listed) {
  setdiff(names(Filter(function(p) os %in% unlist(p$archs), index)), names(listed))
}

# Packages in `index` that declare OS_type: unix. R builds no Windows binary of one, though
# r-universe's check on Windows, which is what the gate reads, can pass.
unix_only <- function(index) names(Filter(function(p) identical(p$description$OS_type, "unix"), index))

# For each package, what it needs, directly or not, that is neither in `db` nor part of R.
unmet <- function(pkgs, db, which) {
  have <- c(rownames(db), rownames(installed.packages(priority = "high")), "R")
  lapply(tools::package_dependencies(pkgs, db, which, recursive = TRUE), setdiff, have)
}

local({  # the rules above, checked at every start
  row <- function(p, v, i) c(Package = p, Version = v, Depends = NA, Imports = i, LinkingTo = NA)
  db <- rbind(a = row("a", "1.0", "b, stats"), b = row("b", "1.0", "gone"), c = row("c", "1.0", NA))
  stopifnot(
    identical(not_in_packages(c(a = "1.0", b = "1.1", d = "1.0"), db), c("b", "d")),
    identical(unmet(c("a", "c"), db, "Imports"), list(a = "gone", c = character())))
  # Neither `lost` nor `failed` has a file here, and only `lost` passed the gate.
  index <- list(ok = list(archs = list("linux", "win")), lost = list(archs = list("linux", "win")),
                failed = list(archs = list("linux")),
                unix = list(archs = list("win"), description = list(OS_type = "unix")))
  stopifnot(
    identical(passed_not_listed(index, "win", c(ok = "1.0")), c("lost", "unix")),
    identical(unix_only(index), "unix"))
})

say <- function(...) {
  line <- paste0(...)
  cat(line, "\n", sep = "")
  cat(line, "\n\n", sep = "", file = Sys.getenv("GITHUB_STEP_SUMMARY", nullfile()), append = TRUE)
}

root <- Sys.getenv("REPOSITORIES")
bioc <- Sys.getenv("BIOC_VERSION")
r_minor <- sub("[.][0-9]+$", "", as.character(getRversion()))
platform <- switch(Sys.info()[["sysname"]], Linux = "source", Windows = "windows", Darwin = "macosx")
os <- c(source = "linux", windows = "win", macosx = "mac")[[platform]]  # as index.json names it
type <- if (platform == "source") "source" else "binary"
# LinkingTo is needed only to compile.
needs <- c("Depends", "Imports", if (type == "source") "LinkingTo")
# CRAN alone from the machine's own repositories: r-universe's image lists Bioconductor's too, and
# what the registry lacks would then install from there.
repos <- c(BIOC = sprintf("%s/%s/bioc", root, bioc), CRAN = getOption("repos")[["CRAN"]])
options(timeout = 900, Ncpus = parallel::detectCores())
install.packages("jsonlite", repos = repos["CRAN"], type = type)

expected_r <- jsonlite::fromJSON(paste0(root, "/versions.json"))$versions[[bioc]]$r_minor
if (!identical(expected_r, r_minor)) stop("Bioconductor ", bioc, " is for R ", expected_r, ", this is R ", r_minor)
say("## ", bioc, " ", platform, ", R ", r_minor)

# The version of each package in `index` that has a file for this platform.
list_here <- function(index) {
  arch <- c("", if (R.version$arch == "aarch64") "arm64" else R.version$arch)
  here <- function(b) b$os == os && b$r_minor == r_minor && b$arch %in% arch
  if (type == "binary") index <- Filter(function(p) any(vapply(p$binaries, here, NA)), index)
  vapply(index, function(p) p$version, "")
}

# The two files are written one after the other and cached for five minutes each, so a package
# published just now can be in one and not yet in the other. Only a lasting difference counts.
# Every source package is listed, so `absent` can only name binaries.
for (try in 1:3) {
  index <- jsonlite::fromJSON(paste0(repos[["BIOC"]], "/index.json"), simplifyVector = FALSE)
  listed <- list_here(index)
  published <- available.packages(repos = repos["BIOC"], type = type, filters = list(), ignore_repo_cache = TRUE)
  missing <- not_in_packages(listed, published)
  absent <- passed_not_listed(index, os, listed)
  unix <- if (os == "win") intersect(absent, unix_only(index))
  lost <- setdiff(absent, unix)
  if (!length(c(missing, lost)) || try == 3) break
  cat("not in PACKAGES yet:", missing, "\nno binary yet:", lost, "\n")
  Sys.sleep(360)
}
if (length(missing)) {
  say("**In index.json but not in PACKAGES** (", length(missing), "): ", paste(missing, collapse = ", "))
}
if (length(lost)) {
  say("**Passed the gate for this platform but has no binary here** (", length(lost), "): ", paste(lost, collapse = ", "))
}
if (length(unix)) {
  say("Passed the gate for this platform, but R builds no Windows binary of a package with `OS_type: unix` (",
      length(unix), "): ", paste(unix, collapse = ", "))
}

db <- available.packages(repos = repos, type = type, ignore_repo_cache = TRUE)
known <- intersect(names(KNOWN[[platform]]), paste(db[, "Package"], db[, "Version"], sep = "_"))
for (k in known) say("Known not to install: `", k, "`: ", KNOWN[[platform]][[k]])
db <- db[!paste(db[, "Package"], db[, "Version"], sep = "_") %in% known, , drop = FALSE]

lacks <- unmet(intersect(names(listed), rownames(db)), db, needs)
eligible <- names(lacks)[lengths(lacks) == 0]
say(length(listed), " packages listed, ", length(eligible), " with every dependency available.",
    if (type == "binary") paste0(" ", length(index) - length(listed) - length(absent), " more did not pass the gate for this platform."))
blocking <- sort(table(unlist(lacks)), decreasing = TRUE)
ours <- blocking[names(blocking) %in% names(index)]
if (length(ours)) {
  say("In the registry but not usable here (no file for this platform, or known not to install), ",
      "with how many packages need each: ", paste0(names(ours), " (", ours, ")", collapse = ", "))
}
if (length(blocking) > length(ours)) {
  say(length(blocking) - length(ours), " more dependencies are in neither this repository nor CRAN, ",
      "most of them annotation and experiment data packages.")
}
for (p in setdiff(FIXED, eligible)) {
  say("Not tried: ", p, ", ", if (length(lacks[[p]])) paste("needs", paste(lacks[[p]], collapse = ", "))
      else "not published for this platform")
}

# Seeded by the date, so a rerun on the same day tries the same packages.
set.seed(as.integer(Sys.Date()))
pool <- setdiff(eligible, FIXED)
picks <- c(intersect(FIXED, eligible), sample(pool, min(if (type == "source") 3 else 10, length(pool))))
if (!length(picks)) stop("nothing to install")
say("Installing: ", paste(picks, collapse = ", "))
install.packages(picks, repos = repos, type = type)

# install.packages() only warns when a package fails; loading it is the test.
problems <- unlist(lapply(setNames(nm = picks), function(p) {
  tryCatch({ loadNamespace(p); NULL }, error = conditionMessage)
}))
for (p in names(problems)) say("**Failed:** ", p, ": ", problems[[p]])
say(length(picks) - length(problems), " of ", length(picks), " installed and loaded.")
if (length(missing) || length(lost) || length(problems)) quit(status = 1)
