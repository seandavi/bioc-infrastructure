// packages.json, the landing pages' metadata artifact (ADR 0015), rendered from the current
// publications. Pure: rows come from repoRows(). An object keyed by package name in the shape the
// published file keeps (https://seandavi.github.io/bioc-infrastructure/reproducing-package-pages.html);
// a field with no value is omitted, never null. README.md ("packages.json") has the field mapping
// and what is left out on purpose. dependencyCount is deferred to #257: the published count is the
// whole recursive hard-dependency closure, CRAN included, and the registry holds no CRAN edges.
// ponytail: reverse dependencies come from the version's own repositories only; the published
// file also folds in CRAN's. #257 adds the CRAN edges.
import { depNames, described, repoPaths } from "./dcf.ts";
import type { RepoRow } from "./store.ts";

export type PackageRecord = Record<string, string | string[] | boolean>;

export const LISTS = ["Depends", "Imports", "Suggests", "Enhances", "LinkingTo", "biocViews"] as const;
export const SCALARS = [
  "Title", "Description", "License", "Author", "Maintainer", "URL", "BugReports",
  "SystemRequirements", "PackageStatus", "Video", "Config/Bioconductor/UnsupportedPlatforms",
] as const;
export const REVERSE = [
  ["Depends", "dependsOnMe"], ["Imports", "importsMe"], ["Suggests", "suggestsMe"], ["LinkingTo", "linksToMe"],
] as const;

const fold = (s: string) => s.replace(/\s*\n\s*/g, " ").trim();
const list = (s: string | undefined) => (s ?? "").split(",").map(fold).filter(Boolean);
const byName = (a: string, b: string) => {
  const x = a.toLowerCase(), y = b.toLowerCase();
  return x < y ? -1 : x > y ? 1 : a < b ? -1 : a > b ? 1 : 0;
};

// rows: the repository's, rendered. r_minor: the version's R line, which the binary paths name.
// graph: the rows its reverse dependencies are read from, every repository of the version (the
// published file's dependsOnMe crosses repositories).
export function packagesJson(rows: RepoRow[], r_minor: string | null, graph: RepoRow[] = rows): Record<string, PackageRecord> {
  // As in VIEWS: a row with no DESCRIPTION would claim the package has no dependencies.
  const sorted = rows.filter(described).sort((a, b) => byName(a.package, b.package));
  // A Map, so a dependency named like an Object.prototype member is just a name.
  const rev = new Map(sorted.map((r) => [r.package, new Map<string, string[]>()]));
  for (const r of graph.filter(described).sort((a, b) => byName(a.package, b.package)))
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
    for (const [k, v] of Object.entries(repoPaths(r, r_minor))) if (v) rec[k] = v;

    const doc = (f: string) => `vignettes/${r.package}/inst/doc/${f}`;
    // Titles pair with files by position, so they are all or nothing: the published file lists
    // NADfinder's vignette without vignetteTitles.
    const vigs = (Array.isArray(r.meta.vignettes) ? r.meta.vignettes as { filename?: string; title?: string }[] : [])
      .filter((v) => v.filename);
    if (vigs.length) rec.vignettes = vigs.map((v) => doc(v.filename!));
    if (vigs.length && vigs.every((v) => v.title && fold(v.title)))
      rec.vignetteTitles = vigs.map((v) => fold(v.title!));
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
