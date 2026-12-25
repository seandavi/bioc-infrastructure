// Repository indexes (PACKAGES, VIEWS) rendered from the current publications. Pure: rows come
// from repoRows().
import { GATE_BAD, verGt } from "./gate.ts";
import type { Binary, RepoRow } from "./store.ts";

export type Sel = { os: string; r?: string; arch?: string; distro?: string };

// DCF: stanzas separated by blank lines, "Field: value", continuation lines indented. Only what
// the official VIEWS and PACKAGES use: no comments, no folded quoting.
export function parseDcf(text: string): Record<string, string>[] {
  const out: Record<string, string>[] = [];
  let rec: Record<string, string> = {};
  let field = "";
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) {
      if (Object.keys(rec).length) out.push(rec);
      rec = {}; field = "";
      continue;
    }
    if (/^\s/.test(line) && field) {
      // trim: a value too long for the field's line starts on the next one.
      rec[field] = `${rec[field]} ${line.trim()}`.trim();
      continue;
    }
    const i = line.indexOf(":");
    if (i < 0) continue;
    field = line.slice(0, i);
    rec[field] = line.slice(i + 1).trim();
  }
  if (Object.keys(rec).length) out.push(rec);
  return out;
}

// contrib.url() paths for source, Windows and macOS. On Linux contrib.url() asks for src/contrib/
// of whatever repository it is given, so Linux binaries get repositories of their own under
// bin/linux/{distro}-{arch}/{R minor}/ (ADR 0018), the arch spelled as R.version$arch spells it.
// ponytail: the Windows path is pinned to x86_64 because contrib.url() on Windows-on-ARM asks
// for this same directory, and mixing arm64 zips in would hand an ARM build to an x86 R.
const R_MINOR = /^\d+\.\d+$/;
const LINUX_DIR = /^([a-z][a-z0-9]*)-(x86_64|aarch64)$/;
// Exactly those directories: any other depth or macOS directory name is not a repository path.
export function parseRepoDir(p: string[]): Sel | null {
  if (p[0] === "src" && p[1] === "contrib" && p.length === 2) return { os: "src" };
  if (p[0] !== "bin") return null;
  const lx = p[1] === "linux" && p.length === 6 && p[4] === "src" && p[5] === "contrib" && R_MINOR.test(p[3])
    ? LINUX_DIR.exec(p[2]) : null;
  if (lx) return { os: "linux", distro: lx[1], arch: lx[2], r: p[3] };
  if (p[1] === "windows" && p[2] === "contrib" && p.length === 4 && R_MINOR.test(p[3]))
    return { os: "win", r: p[3], arch: "x86_64" };
  if (p[1] === "macosx" && p[3] === "contrib" && p.length === 5 && R_MINOR.test(p[4])
    && (p[2] === MAC_X86_DIR || p[2] === macArmDir(p[4])))
    return { os: "mac", arch: p[2], r: p[4] };
  return null;
}

// The directory of a Linux binary repository. The store spells arm64 as CRAN does; the path
// spells it as R.version$arch does (aarch64). An arch-less binary (no compiled code) is in both.
export const LINUX_ARCHS = ["x86_64", "arm64"] as const;
export const rArch = (arch: string) => (arch === "arm64" ? "aarch64" : arch);
export const linuxDir = (distro: string, arch: string, r: string) =>
  `bin/linux/${distro}-${rArch(arch)}/${r}/src/contrib`;

// ADR 0018: a Linux binary is listed in PACKAGES when r-universe's check of it did not fail
// (unknown passes), and it has no compiled code or loaded in the image it is for. The Worker
// serves an unlisted one all the same, for the checker to download.
export const linuxListed = (r: RepoRow, b: Binary) =>
  !GATE_BAD.has(b.check ?? "") && (!b.arch || (b.description ?? r.description).NeedsCompilation === "no" || b.load_ok === true);

// The one spelling of a binary slot: the R minor ("4.6.1" -> "4.6"), and the arch as CRAN names
// it, from r-universe's aarch64/amd64 or a platform triple's last part.
export const rMinor = (r: string) => r.split(".").slice(0, 2).join(".");

export const normArch = (s: string) => {
  const t = s.split("-").pop() ?? "";
  return t === "aarch64" ? "arm64" : t === "amd64" ? "x86_64" : t;
};

export function matchSel(b: Pick<Binary, "os" | "r_minor" | "arch" | "distro">, s: Sel): boolean {
  if (b.os !== s.os) return false;
  if (s.r && rMinor(b.r_minor) !== s.r) return false;
  // A package with no compiled code builds one arch-independent binary and r-universe omits
  // the arch for it, so an arch-less binary is valid for every arch, not for none.
  if (s.arch && b.arch && normArch(s.arch) !== normArch(b.arch)) return false;
  if (s.distro && s.distro !== b.distro) return false;
  return true;
}

// CRAN renamed the macOS arm64 directory at R 4.6 (big-sur-arm64 -> sonoma-arm64) and
// Bioconductor followed. Intel stayed put.
export const macArmDir = (r: string) => (verGt(r, "4.5") ? "sonoma-arm64" : "big-sur-arm64");
export const MAC_X86_DIR = "big-sur-x86_64";

// The fields tools::write_PACKAGES() writes, in its order, then File. Archs (mac fat binaries)
// is left out, as the current registry does.
export const packagesFields = [
  "Package", "Version", "Priority", "Depends", "Imports", "LinkingTo", "Suggests", "Enhances",
  "License", "License_is_FOSS", "License_restricts_use", "OS_type", "MD5sum",
  "NeedsCompilation", "File",
] as const;

// A row whose DESCRIPTION was never captured is skipped: a stanza with no Depends line would
// claim the package has no dependencies.
// Package and Version alone are not a captured DESCRIPTION.
export const described = (r: RepoRow) =>
  Object.entries(r.description).some(([k, v]) => k !== "Package" && k !== "Version" && v.trim() !== "");

// DCF forbids bare newlines in a value.
const dcfValue = (s: string) => s.replace(/\s+/g, " ").trim();

// One record per package that has a file in the selected directory, with only the fields it has.
export function packagesRecords(rows: RepoRow[], sel: Sel): Record<string, string>[] {
  const out: Record<string, string>[] = [];
  for (const r of [...rows].sort((a, b) => cmp(a.package, b.package))) {
    if (!described(r)) continue;
    const f = sel.os === "src" ? r.source
      : r.binaries.find((b) => matchSel(b, sel) && (b.os !== "linux" || linuxListed(r, b)));
    if (!f) continue;
    // A binary lagging behind the source (repoRows) is listed as what it is: its own version and fields.
    const lag = sel.os === "src" ? undefined : (f as Binary).version ? f as Binary : undefined;
    const own = lag ? { description: lag.description ?? {}, version: lag.version! } : r;
    const all: Record<string, string | null | undefined> = {
      ...own.description, Package: r.package, Version: own.version, MD5sum: f.md5, File: f.filename,
    };
    const rec: Record<string, string> = {};
    // A whitespace-only value is left out, as write_PACKAGES() leaves it NA.
    for (const k of packagesFields) {
      const v = dcfValue(all[k] ?? "");
      if (v) rec[k] = v;
    }
    out.push(rec);
  }
  return out;
}

export function packagesDcf(rows: RepoRow[], sel: Sel): string {
  const stanzas = packagesRecords(rows, sel).map((rec) =>
    Object.entries(rec).map(([k, v]) => `${k}: ${v}`).join("\n"));
  return stanzas.length ? stanzas.join("\n\n") + "\n" : "";
}

// Code-point order, as R's sort in the C locale; localeCompare would vary by runtime.
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

// ---------- VIEWS ----------
// The DCF file at each repository root that BiocPkgTools and biocViews parse: PACKAGES fields
// plus descriptive metadata, vignettes, git provenance, per-platform paths and first-order
// reverse dependencies within these rows. Not emitted yet: Rank, dependencyCount,
// hasREADME/hasNEWS/hasINSTALL/hasLICENSE, Rfiles, htmlDocs, htmlTitles.

// Multi-line values are legal DCF as continuation lines.
const viewsValue = (s: string) => s.replace(/\r?\n\s*/g, "\n    ").trim();

// "R (>= 4.0)" is a constraint on R itself, not a dependency edge.
export function depNames(v?: string): string[] {
  return (v ?? "")
    .split(",")
    .map((s) => s.trim().split(/[\s(]/, 1)[0])
    .filter((s) => s && s !== "R");
}

const VIEWS_DESC = [
  "Depends", "Suggests", "Imports", "LinkingTo", "Enhances", "License", "OS_type", "Priority",
] as const;
const VIEWS_META = [
  "NeedsCompilation", "Title", "Description", "biocViews", "Author", "Maintainer", "URL",
  "BugReports", "SystemRequirements", "VignetteBuilder", "Date",
] as const;

// A package's source and binary paths within its repository. The binary each PACKAGES directory
// serves (matchSel), so a record never points at a file PACKAGES leaves out. Two mac builds
// share a filename and differ only by arch; an arch-less binary is arch-independent and stands
// in for both. VIEWS names the arm64 path `mac.binary.ver`; packages.json by its directory, as
// it does the Intel one. A package has binaries for several R lines (r-universe builds oldrel,
// release and devel); the paths name the version's own line (bioc_versions.r_minor), and none
// when the version has no R line or the package no binary for it.
export function repoPaths(r: RepoRow, r_minor: string | null, macArmKey?: string): Record<string, string | undefined> {
  const pick = (os: string, arch: string) =>
    r_minor ? r.binaries.find((b) => b.filename && matchSel(b, { os, arch, r: r_minor })) : undefined;
  const win = pick("win", "x86_64"), macArm = pick("mac", "arm64"), macX86 = pick("mac", "x86_64");
  const armDir = r_minor && macArmDir(r_minor);
  return {
    "source.ver": `src/contrib/${r.source.filename}`,
    "win.binary.ver": win ? `bin/windows/contrib/${r_minor}/${win.filename}` : undefined,
    [macArmKey ?? `mac.binary.${armDir}.ver`]: macArm
      ? `bin/macosx/${armDir}/contrib/${r_minor}/${macArm.filename}`
      : undefined,
    [`mac.binary.${MAC_X86_DIR}.ver`]: macX86
      ? `bin/macosx/${MAC_X86_DIR}/contrib/${r_minor}/${macX86.filename}` : undefined,
  };
}

export function viewsDcf(rows: RepoRow[], r_minor: string | null): string {
  const sorted = rows.filter(described).sort((a, b) => cmp(a.package, b.package));
  // A Map, so a dependency named like an Object.prototype member (constructor) is just a name.
  const rev = new Map(sorted.map((r) => [r.package, { dependsOnMe: [] as string[], importsMe: [] as string[], suggestsMe: [] as string[] }]));
  for (const r of sorted) {
    const d = r.description;
    for (const p of depNames(d.Depends)) rev.get(p)?.dependsOnMe.push(r.package);
    for (const p of depNames(d.Imports)) rev.get(p)?.importsMe.push(r.package);
    for (const p of depNames(d.Suggests)) rev.get(p)?.suggestsMe.push(r.package);
  }

  const stanzas: string[] = [];
  for (const r of sorted) {
    const d = r.description;
    const vigs = Array.isArray(r.meta.vignettes)
      ? (r.meta.vignettes as { filename?: string; title?: string }[]) : [];
    const vigFiles = vigs.map((v) => v.filename).filter(Boolean);
    const vigTitles = vigs.map((v) => v.title).filter(Boolean);
    const rec: Record<string, string | null | undefined> = {
      Package: r.package,
      Version: r.version,
      ...Object.fromEntries(VIEWS_DESC.map((k) => [k, d[k]])),
      MD5sum: r.source.md5,
      ...Object.fromEntries(VIEWS_META.map((k) => [k, d[k]])),
      git_url: r.git_url,
      git_branch: r.git_branch,
      git_last_commit: r.git_commit,
      git_last_commit_date: r.git_commit_at?.slice(0, 10),
      ...repoPaths(r, r_minor, "mac.binary.ver"),
      vignettes: vigFiles.length ? vigFiles.join(", ") : undefined,
      vignetteTitles: vigTitles.length ? vigTitles.join(", ") : undefined,
      dependsOnMe: rev.get(r.package)!.dependsOnMe.join(", ") || undefined,
      importsMe: rev.get(r.package)!.importsMe.join(", ") || undefined,
      suggestsMe: rev.get(r.package)!.suggestsMe.join(", ") || undefined,
    };
    stanzas.push(
      Object.entries(rec)
        .map(([k, v]) => [k, viewsValue(v ?? "")])
        .filter(([, v]) => v)
        .map(([k, v]) => `${k}: ${v}`)
        .join("\n")
    );
  }
  return stanzas.length ? stanzas.join("\n\n") + "\n" : "";
}
