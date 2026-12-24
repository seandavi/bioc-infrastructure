# The daily install canary (.github/workflows/registry-next-install.yml), for one Bioconductor
# version on the platform it runs on: source packages on Linux, binaries on Windows and macOS.
#   REPOSITORIES=https://…/packages BIOC_VERSION=3.24 Rscript scripts/install-canary.R
# It fails when index.json lists a file for this platform that PACKAGES leaves out, or when a
# package that has everything it needs does not install and load. A package that has no binary
# here, or needs one that has none, is reported and not tried.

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

# For each package, what it needs, directly or not, that is neither in `db` nor part of R.
unmet <- function(pkgs, db, which) {
  have <- c(rownames(db), rownames(installed.packages(priority = "high")), "R")
  lapply(tools::package_dependencies(pkgs, db, which, recursive = TRUE), setdiff, have)
}

local({  # the two rules above, checked at every start
  row <- function(p, v, i) c(Package = p, Version = v, Depends = NA, Imports = i, LinkingTo = NA)
  db <- rbind(a = row("a", "1.0", "b, stats"), b = row("b", "1.0", "gone"), c = row("c", "1.0", NA))
  stopifnot(
    identical(not_in_packages(c(a = "1.0", b = "1.1", d = "1.0"), db), c("b", "d")),
    identical(unmet(c("a", "c"), db, "Imports"), list(a = "gone", c = character())))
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
  os <- c(windows = "win", macosx = "mac")[platform]
  arch <- c("", if (R.version$arch == "aarch64") "arm64" else R.version$arch)
  here <- function(b) b$os == os && b$r_minor == r_minor && b$arch %in% arch
  if (type == "binary") index <- Filter(function(p) any(vapply(p$binaries, here, NA)), index)
  vapply(index, function(p) p$version, "")
}

# The two files are written one after the other and cached for five minutes each, so a package
# published just now can be in one and not yet in the other. Only a lasting difference counts.
for (try in 1:3) {
  index <- jsonlite::fromJSON(paste0(repos[["BIOC"]], "/index.json"), simplifyVector = FALSE)
  listed <- list_here(index)
  published <- available.packages(repos = repos["BIOC"], type = type, filters = list(), ignore_repo_cache = TRUE)
  missing <- not_in_packages(listed, published)
  if (!length(missing) || try == 3) break
  cat("not in PACKAGES yet:", missing, "\n")
  Sys.sleep(360)
}
if (length(missing)) {
  say("**In index.json but not in PACKAGES** (", length(missing), "): ", paste(missing, collapse = ", "))
}

db <- available.packages(repos = repos, type = type, ignore_repo_cache = TRUE)
known <- intersect(names(KNOWN[[platform]]), paste(db[, "Package"], db[, "Version"], sep = "_"))
for (k in known) say("Known not to install: `", k, "`: ", KNOWN[[platform]][[k]])
db <- db[!paste(db[, "Package"], db[, "Version"], sep = "_") %in% known, , drop = FALSE]

lacks <- unmet(intersect(names(listed), rownames(db)), db, needs)
eligible <- names(lacks)[lengths(lacks) == 0]
say(length(listed), " packages listed, ", length(eligible), " with every dependency available.")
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
sampled <- sample(setdiff(eligible, FIXED), min(if (type == "source") 3 else 10, length(eligible)))
picks <- c(intersect(FIXED, eligible), sampled)
if (!length(picks)) stop("nothing to install")
say("Installing: ", paste(picks, collapse = ", "))
install.packages(picks, repos = repos, type = type)

# install.packages() only warns when a package fails; loading it is the test.
problems <- unlist(lapply(setNames(nm = picks), function(p) {
  tryCatch({ loadNamespace(p); NULL }, error = conditionMessage)
}))
for (p in names(problems)) say("**Failed:** ", p, ": ", problems[[p]])
say(length(picks) - length(problems), " of ", length(picks), " installed and loaded.")
if (length(missing) || length(problems)) quit(status = 1)
