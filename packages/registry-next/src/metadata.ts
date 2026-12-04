// packages.json, the landing pages' metadata artifact (ADR 0015), rendered from the current
// publications. Pure: rows come from repoRows(). The contract is the one the published file keeps
// (https://seandavi.github.io/bioc-infrastructure/reproducing-package-pages.html): an object keyed
// by package name; dependency, biocViews, vignette, Rfiles and reverse-dependency fields are
// arrays; the four has* fields are booleans; a field with no value is omitted, never null (the
// renderer dereferences URL without a guard).
//
// Field mapping, against the live 3.24 file:
// - Package, Version: the publication's.
// - Depends, Imports, Suggests, Enhances, LinkingTo, biocViews: the DESCRIPTION field split on
//   commas, each entry as written ("R (>= 4.1.0)").
// - Title, Description, License, Author, Maintainer, URL, BugReports, SystemRequirements,
//   PackageStatus, Video, Config/Bioconductor/UnsupportedPlatforms: the DESCRIPTION field, line
//   breaks folded to one space, as read.dcf() folds them.
// - git_branch: the publication's. source.ver, win.binary.ver, mac.binary.{dir}.ver: the paths
//   PACKAGES serves (repoPaths()).
// - vignettes, vignetteTitles: the builder's vignette list (meta.vignettes) as
//   vignettes/{package}/inst/doc/{file}, in its order, a pair only when it has both.
// - Rfiles: the tarball's inst/doc/*.R, same prefix. hasREADME, hasNEWS, hasINSTALL, hasLICENSE:
//   the tarball inventory (files.top, files.other); omitted when there is no inventory.
// - dependsOnMe, importsMe, suggestsMe, linksToMe: the packages in these rows whose Depends,
//   Imports, Suggests or LinkingTo name it, sorted ignoring case.
//
// Left out on purpose:
// - Rank: download ranks are not in the registry (a separate input, #252).
// - dependencyCount: the published one counts the whole recursive hard-dependency closure, CRAN
//   and base packages included; these rows hold one repository. A count of part of the graph
//   would be a wrong number, and the renderer copes without the field (the live file lacks it on
//   about 7% of packages).
// - Archs: a repository-build artifact (mac fat binaries) this registry does not record.
// - Read by nothing, per the consumer audit: MD5sum, NeedsCompilation, git_url, git_last_commit,
//   git_last_commit_date, Date/Publication, VignetteBuilder, OS_type, License_is_FOSS,
//   License_restricts_use, organism. Also Built, present on a few dozen live records only, from
//   a binary's DESCRIPTION.
// ponytail: reverse dependencies are within these rows only; the published file folds in the
// other repositories and CRAN. Fold them in when the publisher renders a version as a whole.
import { depNames, described, repoPaths } from "./dcf.ts";
import type { RepoRow } from "./store.ts";

export type PackageRecord = Record<string, string | string[] | boolean>;

const LISTS = ["Depends", "Imports", "Suggests", "Enhances", "LinkingTo", "biocViews"] as const;
const SCALARS = [
  "Title", "Description", "License", "Author", "Maintainer", "URL", "BugReports",
  "SystemRequirements", "PackageStatus", "Video", "Config/Bioconductor/UnsupportedPlatforms",
] as const;
const REVERSE = [
  ["Depends", "dependsOnMe"], ["Imports", "importsMe"], ["Suggests", "suggestsMe"], ["LinkingTo", "linksToMe"],
] as const;

const fold = (s: string) => s.replace(/\s*\n\s*/g, " ").trim();
const list = (s: string | undefined) => (s ?? "").split(",").map(fold).filter(Boolean);
const byName = (a: string, b: string) => {
  const x = a.toLowerCase(), y = b.toLowerCase();
  return x < y ? -1 : x > y ? 1 : a < b ? -1 : a > b ? 1 : 0;
};

export function packagesJson(rows: RepoRow[]): Record<string, PackageRecord> {
  // As in VIEWS: a row with no DESCRIPTION would claim the package has no dependencies.
  const sorted = rows.filter(described).sort((a, b) => byName(a.package, b.package));
  // A Map, so a dependency named like an Object.prototype member is just a name.
  const rev = new Map(sorted.map((r) => [r.package, new Map<string, string[]>()]));
  for (const r of sorted)
    for (const [field, key] of REVERSE)
      for (const p of depNames(r.description[field])) {
        const m = rev.get(p);
        if (m) m.set(key, [...(m.get(key) ?? []), r.package]);
      }

  const out: Record<string, PackageRecord> = {};
  for (const r of sorted) {
    const d = r.description;
    const rec: PackageRecord = { Package: r.package, Version: r.version };
    for (const k of LISTS) if (list(d[k]).length) rec[k] = list(d[k]);
    for (const k of SCALARS) if (d[k] && fold(d[k])) rec[k] = fold(d[k]);
    if (r.git_branch) rec.git_branch = r.git_branch;
    for (const [k, v] of Object.entries(repoPaths(r))) if (v) rec[k] = v;

    const doc = (f: string) => `vignettes/${r.package}/inst/doc/${f}`;
    const vigs = (Array.isArray(r.meta.vignettes) ? r.meta.vignettes as { filename?: string; title?: string }[] : [])
      .filter((v) => v.filename && v.title);
    if (vigs.length) {
      rec.vignettes = vigs.map((v) => doc(v.filename!));
      rec.vignetteTitles = vigs.map((v) => fold(v.title!));
    }
    const files = r.files as { top?: string[]; other?: string[]; instDoc?: string[] };
    if (Array.isArray(files.top)) {
      const top = new Set(files.top), other = files.other ?? [];
      rec.hasREADME = top.has("README") || top.has("README.md");
      rec.hasNEWS = ["NEWS", "NEWS.md"].some((f) => top.has(f)) || other.some((f) => f.startsWith("inst/NEWS"));
      rec.hasINSTALL = top.has("INSTALL");
      rec.hasLICENSE = top.has("LICENSE") || top.has("LICENCE");
    }
    const rfiles = (files.instDoc ?? []).filter((f) => f.endsWith(".R")).sort(byName);
    if (rfiles.length) rec.Rfiles = rfiles.map(doc);
    for (const [key, names] of rev.get(r.package)!) rec[key] = names;
    out[r.package] = rec;
  }
  return out;
}
