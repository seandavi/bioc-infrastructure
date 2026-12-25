// The propagation gate (ADR 0011), ported from the current registry with its rule names and
// behavior unchanged. Pure: it reads what is published as a Published map, never a database.

// The DCF fields of PACKAGES that come from DESCRIPTION.
export type Desc = Partial<Record<
  "Priority" | "Depends" | "Imports" | "LinkingTo" | "Suggests" | "Enhances" |
  "License" | "OS_type" | "NeedsCompilation", string
>>;

// Who built a publication: r-universe, a builder of ours by its id in BUILDERS (record.ts), or
// bioconductor for a copy from bioconductor.org.
export type Origin = "r-universe" | "bioconductor" | `bioc-${string}`;
export const ORIGIN = /^(r-universe|bioconductor|bioc-[a-z0-9-]+)$/;

// What the gate reads about the current publications of a version, across its repositories.
export type Published = Record<string, { version: string; origin: Origin; desc: Desc }>;

// arch/distro are carried so a binary can be placed in a CRAN binary path.
export type Artifact = {
  os: string; r: string; sha256: string;
  arch?: string; distro?: string; file?: string;
  // r-universe's record of the build: its check verdict, when and where it ran.
  check?: string | null; built_at?: string | null; build_url?: string | null;
};

// r-universe binary filenames are not in its API, so we name them ourselves; the name only has
// to agree with the File field the matching PACKAGES emits.
export const PKG_EXT: Record<string, string> = {
  src: "tar.gz", win: "zip", mac: "tgz", linux: "tar.gz", wasm: "tar.gz",
};

// A package propagates when its source builds and passes R CMD check on Linux x86_64 on the gating
// R line (source-check), whatever any other platform says. Each binary then propagates on its own
// check alone, and only when built on the gating R line (binaryArtifacts). OK, NOTE and WARNING pass,
// nothing else. bioc-checks (BiocCheck) stays advisory, mirroring BBS policy.
export type GateJob = { config: string; r?: string; check?: string };
export const GATE_BAD = new Set(["ERROR", "FAIL", "FAILURE"]);
// What passes: these and nothing else, so a verdict that is missing or new does not (#282).
const GATE_GOOD = new Set(["OK", "NOTE", "WARNING"]);
export const GATE_FAMILIES = ["linux", "win", "mac"] as const;
export type Family = (typeof GATE_FAMILIES)[number];

// Which family a check config verdicts, on production-BBS-equivalent platforms only: source +
// linux x86_64 -> linux, windows x86_64 -> win, mac arm64 -> mac. Everything else gates nothing.
// It labels jobs (checks.json's `gating`, a publication's archs); no binary rides its family's verdict.
export function gateFamily(config: string): Family | null {
  if (config === "source") return "linux";
  const arm = config.includes("arm64");
  if (config.startsWith("linux-") && !arm) return "linux";
  if (config.startsWith("windows-") && !arm) return "win";
  if (config.startsWith("macos-") && arm) return "mac";
  return null;
}

// The source's own check: R CMD check of the source on Linux x86_64, on the gating R line. Not the
// `source` job, which only builds the tarball (its verdict is build_status's), and in devel runs on
// the release R. At least one such job, and all of them passed (#282).
export function sourceCheck(jobs: GateJob[], rMinor: string): { ok: boolean; detail: string } {
  const lx = jobs.filter((j) => j.config.startsWith("linux-") && !j.config.includes("arm64") && j.r?.startsWith(rMinor + "."));
  if (!lx.length) return { ok: false, detail: `no Linux x86_64 check on R ${rMinor}` };
  const bad = lx.filter((j) => !GATE_GOOD.has(j.check ?? ""));
  return { ok: !bad.length, detail: (bad.length ? bad : lx).map((j) => `${j.config} ${j.check ?? "no verdict"}`).join(", ") };
}

// Families with at least one gating job on the gating R line, all of them passed: recorded
// as a publication's archs, for readers. It no longer decides what propagates.
export function passingFamilies(jobs: GateJob[], rMinor: string): Family[] {
  const good = new Map<Family, boolean>();
  for (const j of jobs) {
    if (!j.r?.startsWith(rMinor + ".")) continue;
    const f = gateFamily(j.config);
    if (!f) continue;
    good.set(f, (good.get(f) ?? true) && GATE_GOOD.has(j.check ?? ""));
  }
  return GATE_FAMILIES.filter((f) => good.get(f) === true);
}

export type ObsBinary = {
  os: string; r?: string; version?: string; fileid?: string; status?: string;
  arch?: string; distro?: string; check?: string; date?: string; buildurl?: string;
};

// The binaries of one observed build that may ride with a source that passed: of that version, built
// on the gating R line, and passing their own check. Each platform alone: one that failed keeps
// serving its last binary that passed (repoRows) until a build of it passes. r-universe does not check
// wasm binaries, so those need no verdict. `unchecked`: whatever the verdict, for builds that only wait.
export function binaryArtifacts(
  pkg: string, version: string, bins: ObsBinary[] | undefined, rMinor: string, unchecked = false,
): Artifact[] {
  return (bins ?? [])
    .filter((b) => b.status === "success" && b.fileid && b.version === version)
    .filter((b) => b.r?.startsWith(rMinor + ".") && (unchecked || GATE_GOOD.has(b.check ?? "") || (b.os === "wasm" && !b.check)))
    .map((b) => ({
      os: b.os, r: b.r ?? "", sha256: b.fileid!.split("/").pop()!,
      arch: b.arch, distro: b.distro,
      file: `${pkg}_${version}.${PKG_EXT[b.os] ?? "tar.gz"}`,
      check: b.check || null, built_at: isoOrNull(b.date), build_url: b.buildurl || null,
    }));
}

// One record's bad date must not abort a publication.
export function isoOrNull(s: string | undefined): string | null {
  const d = new Date(s ?? NaN);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

const DEP_ROLES = ["Depends", "Imports", "LinkingTo", "Suggests", "Enhances"] as const;

// r-universe normalizes the dependency fields into _dependencies [{package, version, role}];
// regroup them back into DCF.
export function describe(p: {
  License?: string; NeedsCompilation?: string; Priority?: string; OS_type?: string;
  _dependencies?: { package: string; version?: string; role: string }[];
}): Desc {
  const d: Desc = {};
  for (const role of DEP_ROLES) {
    const deps = (p._dependencies ?? []).filter((x) => x.role === role);
    if (deps.length)
      d[role] = deps.map((x) => x.package + (x.version ? ` (${x.version})` : "")).join(", ");
  }
  if (p.Priority) d.Priority = p.Priority;
  if (p.License) d.License = p.License;
  if (p.OS_type) d.OS_type = p.OS_type;
  if (p.NeedsCompilation) d.NeedsCompilation = p.NeedsCompilation;
  return d;
}

// Dot- or dash-separated numeric parts, missing parts read as 0.
export function verGt(a: string, b: string): boolean {
  const pa = a.split(/[.-]/).map(Number), pb = b.split(/[.-]/).map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return d > 0;
  }
  return false;
}

// Roles R must resolve to install a package. Suggests/Enhances are not needed to install, and
// BBS's propagation check ignores them too.
const HARD_ROLES = ["Depends", "Imports", "LinkingTo"] as const;

// Base packages ship with R, so depending on one is always satisfiable. Recommended packages
// are deliberately not here: they come from CRAN, the "not ours" branch below.
const BASE_PKGS = new Set([
  "base", "compiler", "datasets", "graphics", "grDevices", "grid", "methods",
  "parallel", "splines", "stats", "stats4", "tcltk", "tools", "utils",
]);

export type DepReq = { pkg: string; op: string; ver: string };

// The hard dependency fields as (package, constraint) triples. Only >= and > are enforced, as
// in BBS; anything unparsable reads as "no constraint" rather than as a blocker.
export function depConstraints(d: Desc): DepReq[] {
  const out: DepReq[] = [];
  for (const role of HARD_ROLES)
    for (const entry of (d[role] ?? "").split(",")) {
      const m = entry.trim().match(
        /^([A-Za-z][A-Za-z0-9._]*)\s*(?:\(\s*(>=?)\s*([0-9][0-9.-]*)\s*\))?/
      );
      if (!m || m[1] === "R" || BASE_PKGS.has(m[1])) continue;
      out.push({ pkg: m[1], op: m[2] ?? "", ver: m[3] ?? "" });
    }
  return out;
}

// The names in a PACKAGES file: what the deps rule needs from CRAN and Bioconductor's data
// repositories, without parsing every stanza.
export function packageNames(dcf: string): string[] {
  return [...dcf.matchAll(/^Package:\s*(\S+)/gm)].map((m) => m[1]);
}

export type Blocked = { package: string; version: string; needs: string };

// A candidate may propagate only if every hard dependency WE publish is present at a version its
// constraint accepts. Dependencies we do not publish are not version-checked; given `known` (the
// names CRAN and Bioconductor's data repositories publish), one in none of those nor here blocks
// (#56). Approval is a fixpoint, as in BBS's makePropagationStatusDb.R, so a coordinated bump
// lands together, and the returned order is topological: a dependency is never published after
// the package that needs it. Blocked candidates carry the unmet requirement.
export function approveByDeps<T extends { package: string; version: string; desc: Desc }>(
  candidates: T[], published: Published, known?: Set<string>
): { approved: T[]; blocked: Blocked[] } {
  const have = new Map<string, string>(
    Object.entries(published).map(([name, e]) => [name, e.version])
  );
  const unmet = (d: Desc): DepReq | null => {
    for (const r of depConstraints(d)) {
      const v = have.get(r.pkg);
      if (v === undefined) {
        if (known && !known.has(r.pkg)) return r;
        continue;
      }
      if (r.op === ">=" && verGt(r.ver, v)) return r;
      if (r.op === ">" && !verGt(v, r.ver)) return r;
    }
    return null;
  };
  const approved: T[] = [];
  let pool = candidates;
  let reasons = new Map<string, DepReq>();
  while (pool.length) {
    const pass: T[] = [], held: T[] = [];
    reasons = new Map();
    for (const c of pool) {
      const r = unmet(c.desc);
      if (r) { reasons.set(c.package, r); held.push(c); } else pass.push(c);
    }
    if (!pass.length) break; // nothing left that this wave can unblock
    for (const c of pass) have.set(c.package, c.version);
    approved.push(...pass);
    pool = held;
  }
  return {
    approved,
    blocked: pool.map((c) => {
      const r = reasons.get(c.package)!;
      const v = have.get(r.pkg);
      return {
        package: c.package, version: c.version,
        needs: v === undefined
          ? `${r.pkg}, which is not in this repository, CRAN or Bioconductor's data repositories`
          : `${r.pkg} (${r.op} ${r.ver}), published ${v}`,
      };
    }),
  };
}

// ---------- the consolidated gate (ADR 0011) ----------
// One decision function for every producer. Every rule reports, pass or fail, so "why did X not
// propagate" is one record. Integrity (sha256, attestation) is not a gate rule: that is checked
// where the bytes are.
export type GateManifest = {
  state?: string; git_url?: string; streams?: string[]; component?: string; profile?: string;
};
export type GateInput = {
  package: string; version: string; origin: Origin;
  build_status: string;   // "success", or whatever the producer says went wrong
  jobs: GateJob[];        // per-config check verdicts; bioc-checks rides along
  desc: Desc;
  // undefined: not subject to manifest rules (r-universe). null: lookup failed.
  manifest?: GateManifest | null;
  source_git_url?: string; stream?: string;
  // The one builder the package is assigned to in this version (record.ts); absent when to none,
  // and then the rule does not report.
  assigned_to?: string;
};
export type GateConfig = {
  gating_r: string;                    // R minor the gating jobs must run on
  bioccheck: "advisory" | "blocking";
  // A same-version build may replace a bioconductor-seeded publication, once: a seed is not a
  // verdict, our build of it is.
  replace_seed: boolean;
};

export const waveGateConfig = (gating_r: string): GateConfig =>
  ({ gating_r, bioccheck: "advisory", replace_seed: true });
export type Reason = { rule: string; ok: boolean; detail?: string };
export type Decision = { propagate: boolean; archs: Family[]; reasons: Reason[] };

export const R_VER = /^\d+([.-]\d+)*$/;
// What R accepts as a package name: letters, digits and dots, from a letter, not ending in a dot.
export const R_PKG = /^[A-Za-z][A-Za-z0-9.]*[A-Za-z0-9]$/;

// The version-gate rule on its own, because publish() re-checks it under a lock.
export function versionGate(
  version: string, prev: { version: string; origin: Origin } | undefined, replaceSeed: boolean
): { ok: boolean; detail: string } {
  if (!prev) return { ok: true, detail: `${version}, first publication` };
  if (verGt(version, prev.version)) return { ok: true, detail: `${version} > ${prev.version}` };
  if (replaceSeed && version === prev.version && prev.origin === "bioconductor")
    return { ok: true, detail: `${version} replaces the bioconductor seed` };
  return { ok: false, detail: `${version} is not > ${prev.version} (${prev.origin})` };
}

// `known`: package names published outside this repository, for the deps rule.
export function gate(
  inputs: GateInput[], config: GateConfig, published: Published, known?: Set<string>,
): { decisions: Record<string, Decision>; approved: string[] } {
  const decisions: Record<string, Decision> = {};
  const clear: { package: string; version: string; desc: Desc }[] = [];
  for (const c of inputs) {
    const reasons: Reason[] = [];
    const rule = (name: string, ok: boolean, detail?: string) =>
      reasons.push(detail === undefined ? { rule: name, ok } : { rule: name, ok, detail });
    if (c.assigned_to) rule("assignment", c.assigned_to === c.origin, `assigned to ${c.assigned_to}`);
    rule("build-status", c.build_status === "success", c.build_status);
    const archs = passingFamilies(c.jobs, config.gating_r);
    const sc = sourceCheck(c.jobs, config.gating_r);
    rule("source-check", sc.ok, sc.detail);
    const bc = c.jobs.find((j) => j.config === "bioc-checks")?.check;
    rule("bioccheck", config.bioccheck === "advisory" || !GATE_BAD.has(bc ?? ""), `${bc ?? "not run"} (${config.bioccheck})`);
    rule("version-parse", R_VER.test(c.version), c.version);
    // hasOwn: a package named constructor or toString is not an Object.prototype member.
    const prev = Object.hasOwn(published, c.package) ? published[c.package] : undefined;
    // publish() refuses a pushed build the seed's own version, and nobody else may publish an assigned package.
    const vg = versionGate(c.version, prev, config.replace_seed && !c.assigned_to);
    rule("version-gate", vg.ok, vg.detail);
    if (c.manifest !== undefined) {
      const m = c.manifest;
      if (!m) rule("manifest", false, "manifest lookup failed");
      else {
        rule("manifest-state", m.state === "active", m.state ?? "not in manifest");
        rule("manifest-git-url", !!m.git_url && m.git_url === c.source_git_url, `${m.git_url ?? "none"} vs built ${c.source_git_url ?? "none"}`);
        rule("manifest-stream", !!c.stream && (m.streams ?? []).includes(c.stream), `${c.stream ?? "none"} in [${(m.streams ?? []).join(", ")}]`);
        rule("manifest-component", !!m.component && m.component === m.profile, `${m.component ?? "none"} / ${m.profile ?? "none"}`);
      }
    }
    const propagate = reasons.every((x) => x.ok);
    decisions[c.package] = { propagate, archs, reasons };
    if (propagate) clear.push({ package: c.package, version: c.version, desc: c.desc });
  }
  // The dependency rule is a fixpoint over the wave, so it runs last and only over candidates
  // every other rule cleared.
  const { approved, blocked } = approveByDeps(clear, published, known);
  for (const p of approved) decisions[p.package].reasons.push({ rule: "deps", ok: true });
  for (const b of blocked) {
    const d = decisions[b.package];
    d.propagate = false;
    d.reasons.push({ rule: "deps", ok: false, detail: `needs ${b.needs}` });
  }
  return { decisions, approved: approved.map((p) => p.package) };
}

// The first failed rule, for the rejected:<rule> vocabulary.
export const rejectedRule = (d: Decision) => d.reasons.find((r) => !r.ok)?.rule ?? "unknown";
