// Pure helpers for the check pages: no fetch, no DOM. Used at build time and by the job page.

export const REGISTRY = "https://bioc-registry-next.seandavi.workers.dev";
// Where BiocManager::install() gets packages today. The registry's own repositories are separate,
// so what the registry has not published may still be there.
export const SITE = "https://bioconductor.org";

// Repositories as checks.json names them, and as a URL segment.
export const REPOS = ["bioc", "data/annotation", "data/experiment", "workflows", "books"] as const;
export type Repo = (typeof REPOS)[number];
export const slug = (repo: string) => repo.replace("/", "-");
export const REPO_TITLE: Record<string, string> = {
  bioc: "Software", "data/annotation": "Annotation data", "data/experiment": "Experiment data",
  workflows: "Workflows", books: "Books",
};

// checks.json, as packages/registry-next writes it.
export type Job = {
  config: string; version: string | null; r: string | null; check: string | null;
  time_s: number | null; job: number | null; commit: string | null; gating: boolean;
};
export type Reason = { rule: string; ok: boolean; detail?: string };
export type Pkg = {
  package: string;
  published: { version: string; origin: string; published_at: string } | null;
  gate: { version: string; propagate: boolean; archs: string[]; reasons: Reason[]; decided_at: string } | null;
  jobs: Job[];
  failure: { version: string | null; commit: string | null; job: number; config: string | null } | null;
};
export type Checks = { bioc_version: string; repo: string; branch: string | null; gating_r: string | null; packages: Record<string, Pkg> };

// A version's branch: the release version builds RELEASE_x_y, the devel version builds devel.
export const branchFor = (version: string, devel: string) =>
  version === devel ? "devel" : `RELEASE_${version.replace(".", "_")}`;

// ---------- verdicts ----------

export const SEVERITY: Record<string, number> = { OK: 0, NOTE: 1, WARNING: 2, ERROR: 3, FAIL: 4, FAILURE: 4 };
export const sev = (check: string | null | undefined) => SEVERITY[check ?? ""] ?? -1;
// The CSS class and the one- or two-letter mark a cell shows.
export const cls = (check: string | null | undefined) =>
  sev(check) < 0 ? "none" : sev(check) === 4 ? "FAIL" : check!;
export const mark = (check: string | null | undefined) =>
  ({ OK: "OK", NOTE: "N", WARNING: "W", ERROR: "E", FAIL: "F", FAILURE: "F" } as Record<string, string>)[check ?? ""] ?? "·";
export const worst = (jobs: Pick<Job, "check">[]) =>
  jobs.reduce<string | null>((w, j) => (sev(j.check) > sev(w) ? j.check : w), null);

// ---------- configs ----------

// A source PACKAGES index as package -> version. Throws when it holds none: an error page served
// as a 200 must not read as an empty repository.
export function sourceVersions(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const stanza of text.split(/\r?\n\s*\r?\n/)) {
    const name = /^Package: *(\S+)/m.exec(stanza)?.[1], version = /^Version: *(\S+)/m.exec(stanza)?.[1];
    if (name && version) out.set(name, version);
  }
  if (!out.size) throw new Error("PACKAGES lists no packages");
  return out;
}

// A Maintainer field on one line, its address as "name at host", as on bioconductor.org's package pages.
export const maintainerText = (field: string) => field.trim().replace(/\s+/g, " ").replaceAll("@", " at ");

// A VIEWS index as package -> maintainer.
export function maintainers(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const stanza of text.split(/\r?\n\s*\r?\n/)) {
    const name = /^Package: *(\S+)/m.exec(stanza)?.[1], who = /^Maintainer:(.*(?:\r?\n[ \t].*)*)/m.exec(stanza)?.[1];
    if (name && who) out.set(name, maintainerText(who));
  }
  return out;
}

// Whether a maintainer's name or address contains the text, whatever its case, "@" typed or not.
export const byMaintainer = (maintainer: string, text: string) =>
  maintainer.toLowerCase().includes(text.trim().toLowerCase().replace(/\s*@\s*/g, " at ").trimEnd());

// Where bioconductor.org lists a package among one version's repositories: null when it lists it
// nowhere, undefined when that is not known because an index is missing. The registry can file a
// package under another repository than bioconductor.org does, so its own is only looked at first.
export function onSite(indexes: { repo: string; live: Map<string, string> | null }[], pkg: string, repo: string) {
  const at = [...indexes].sort((a, b) => Number(b.repo === repo) - Number(a.repo === repo)).find((t) => t.live?.has(pkg));
  if (at) return { repo: at.repo, version: at.live!.get(pkg)! };
  return indexes.some((t) => !t.live) ? undefined : null;
}

// The legacy report of a repository's newest build, or of one package in it.
export const legacyReport = (version: string, repo: string, pkg?: string) =>
  `${SITE}/checkResults/${version}/${slug(repo)}-LATEST/${pkg ? `${pkg}/` : ""}`;

// A package's own page on bioconductor.org, given the repository bioconductor.org files it under.
// Books have theirs elsewhere.
export const landingPage = (version: string, repo: string, pkg: string) =>
  repo === "books" ? `${SITE}/books/${version}/${pkg}/` : `${SITE}/packages/${version}/${repo}/html/${pkg}.html`;

// ---------- finding a package ----------

// packages.json, as this site's build writes it.
export type PackageIndex = { branch: string; repo: string; packages: string[] }[];
export type Hit = { pkg: string; branch: string; repo: string };

// Packages whose name contains the text, whatever its case: the exact name first, then names that
// start with it, then the rest, each by name with its branches together. An empty text finds nothing.
export function searchPackages(index: PackageIndex, text: string): Hit[] {
  const q = text.trim().toLowerCase();
  if (!q) return [];
  const rank = (pkg: string) => { const n = pkg.toLowerCase(); return n === q ? 0 : n.startsWith(q) ? 1 : 2; };
  return index.flatMap(({ branch, repo, packages }) =>
    packages.filter((pkg) => pkg.toLowerCase().includes(q)).map((pkg) => ({ pkg, branch, repo })))
    .sort((a, b) => rank(a.pkg) - rank(b.pkg) || a.pkg.localeCompare(b.pkg));
}

// An address's query string with these parameters set, or removed when empty. Others stay.
export function withParams(search: string, params: Record<string, string>): string {
  const p = new URLSearchParams(search);
  for (const [k, v] of Object.entries(params)) if (v) p.set(k, v); else p.delete(k);
  return p.size ? `?${p}` : "";
}

export type Config =
  | { kind: "platform"; os: "linux" | "macos" | "windows"; line: "oldrel" | "release" | "devel"; arch: "x86_64" | "arm64" }
  | { kind: "source" | "bioccheck" | "wasm" | "other" };

// A pushed build's setup job has no config.
export function parseConfig(config: string | null): Config {
  if (!config) return { kind: "other" };
  const m = /^(linux|macos|windows)-(oldrel|release|devel)-(x86_64|arm64)$/.exec(config);
  if (m) return { kind: "platform", os: m[1] as never, line: m[2] as never, arch: m[3] as never };
  if (config === "source") return { kind: "source" };
  if (config === "bioc-checks") return { kind: "bioccheck" };
  if (config.startsWith("wasm")) return { kind: "wasm" };
  return { kind: "other" };
}

const OS_RANK = { linux: 2, macos: 3, windows: 4 }, LINE_RANK = { oldrel: 0, release: 1, devel: 2 };
// Column order: BiocCheck, source, then Linux, macOS, Windows by R line and arch, then wasm.
export function configKey(config: string): string {
  const c = parseConfig(config);
  if (c.kind === "platform") return `${OS_RANK[c.os]}${LINE_RANK[c.line]}${c.arch === "x86_64" ? 0 : 1}`;
  return { bioccheck: "000", source: "100", wasm: "800", other: `9${config}` }[c.kind];
}
export const sortConfigs = (configs: Iterable<string>) =>
  [...new Set(configs)].sort((a, b) => configKey(a).localeCompare(configKey(b)));

// A short column header, two lines: "lin\nrel x86".
export function shortConfig(config: string): string {
  const c = parseConfig(config);
  if (c.kind === "platform")
    return `${{ linux: "lin", macos: "mac", windows: "win" }[c.os]}\n${{ oldrel: "old", release: "rel", devel: "dev" }[c.line]} ${c.arch === "x86_64" ? "x86" : "arm"}`;
  return { source: "src", bioccheck: "Bioc\nCheck", wasm: "wasm", other: config }[c.kind];
}

// A config by the name a reader knows, without its R line: the pages show one line only.
export function configName(config: string | null): string {
  const c = parseConfig(config);
  if (c.kind === "platform") return `${{ linux: "Linux", macos: "macOS", windows: "Windows" }[c.os]} ${c.arch}`;
  return { source: "source", bioccheck: "BiocCheck", wasm: "wasm", other: config ?? "setup" }[c.kind];
}

// The accessible name of a cell's link, whose own text is only a mark: "AMARETTO, Linux x86_64,
// ERROR, gating".
export const jobName = (pkg: string, j: Pick<Job, "config" | "check" | "gating">) =>
  [pkg, configName(j.config), j.check ?? "no verdict", ...(j.gating ? ["gating"] : [])].join(", ");

// The pages show a version's own R line only: a platform job counts when its R minor version is
// the gating R (3.25: 4.7). Source, BiocCheck and wasm stay whatever R they ran on, since
// r-universe runs them on one R line for every branch.
export const onGatingR = (j: { config: string | null; r: string | null }, gatingR: string | null) =>
  parseConfig(j.config).kind !== "platform" || !gatingR || j.r?.split(".").slice(0, 2).join(".") === gatingR;

// A job page's other configs: those that count for this Bioconductor version, and platform jobs
// that ran on another R line.
export function siblingGroups<T extends Pick<Job, "config" | "r">>(siblings: T[], gatingR: string | null) {
  const sorted = [...siblings].sort((a, b) => configKey(a.config).localeCompare(configKey(b.config)));
  return { main: sorted.filter((s) => onGatingR(s, gatingR)), other: sorted.filter((s) => !onGatingR(s, gatingR)) };
}

// ---------- a package's standing ----------

// The upstream version: what r-universe last built (every job of a build shares it).
export const upstream = (p: Pkg) => p.jobs.find((j) => j.version)?.version ?? p.gate?.version ?? null;
export const sourceJob = (p: Pkg) => p.jobs.find((j) => j.config === "source");

// The failed job to open first. The source job comes before any platform, gating or not: when it
// fails, even if only on the vignettes, r-universe reports the whole build as failed, which the gate
// turns down. Then the worst gating job. Never an advisory job.
export function firstFailure(p: Pkg): Job | null {
  const source = sourceJob(p);
  if (source && sev(source.check) >= 3) return source;
  return p.jobs.filter((j) => j.gating && sev(j.check) >= 3).sort((a, b) => sev(b.check) - sev(a.check))[0] ?? null;
}

// A failed rule in words, only from what the gate recorded then: its detail names the R line it
// judged, and a family can fail while one of its platforms passed.
const refusal = ({ rule, detail = "failed" }: Reason) =>
  rule === "build-status" ? `the build's status was "${detail}", not "success"`
  : rule === "families" ? detail.replace("no family", "no platform family")
  : rule === "source-check" ? `its check on Linux did not pass (${detail})`
  : rule === "deps" ? `it ${detail.replace(/^needs/, "needed").replace("which is not in this repository", "which was not in the new registry")}`
  : `${rule}: ${detail}`;

// What is wrong with a package, in the order a maintainer should read it: why the gate turned its
// version down, then the failed builds to look at. The gate's record names no job, and a job of the
// same version may be a rebuild from after the decision, so no job is ever given as its reason.
export type Problem = { text: string; job?: number; link?: string };
export function problems(p: Pkg): Problem[] {
  const out: Problem[] = [], g = p.gate?.propagate === false ? p.gate : null;
  if (g) out.push({ text: `The gate turned down ${g.version} on ${g.decided_at.slice(0, 10)}: ${g.reasons.filter((r) => !r.ok).map(refusal).join("; ")}.` });
  const f = p.failure, shown = p.jobs.find((j) => j.commit);
  if (f) {
    // r-universe also rebuilds a commit it built before, so this need not be a newer commit.
    const rebuilt = p.jobs.some((j) => j.commit === f.commit);
    const at = `${f.version} (${f.commit?.slice(0, 7)})`;
    const what = !shown ? `build of ${at}` : `${rebuilt ? "later build of the same commit" : "newer commit"}, ${at},`;
    const below = !shown ? "" : `, so the results below are for ${rebuilt ? "the build before it" : `${shown.version} (${shown.commit!.slice(0, 7)})`}`;
    out.push({ text: `${g ? "Separately, a" : "A"} ${what} failed on ${f.config} and left no package to check${below}.`,
      job: f.job, link: "Open the failed job" });
  }
  const j = firstFailure(p);
  if (j?.job) out.push({
    text: `${g ? "Separately, in" : "In"} the results below, ${j.config === "source" ? "the source job" : "a gating job"} failed.${g ? " The gate may have judged another run." : ""}`,
    job: j.job, link: `Open the ${configName(j.config)} job (${j.check})` });
  return out;
}

export type Standing = "current" | "blocked" | "never" | "behind";
// All about the registry, not bioconductor.org. current: it has what upstream built; blocked: a
// newer version failed the gate, so it keeps an older one; never: it has published nothing in this
// version; behind: newer upstream, no gate decision yet.
export function standing(p: Pkg): Standing {
  if (!p.published) return "never";
  const up = upstream(p);
  if (!up || up === p.published.version) return "current";
  if (p.gate && p.gate.version === up && !p.gate.propagate) return "blocked";
  return "behind";
}

// Filter tags a repository row carries, for the chips.
export function tags(p: Pkg): string[] {
  const t: string[] = [standing(p)];
  if (p.jobs.some((j) => j.gating && sev(j.check) >= 3)) t.push("gatefail");
  if (sev(sourceJob(p)?.check) >= 3) t.push("srcfail");
  if (p.failure) t.push("newer");
  return t;
}

// One line on where a package stands, for the repository table and the package page.
export function note(p: Pkg): string {
  const up = upstream(p);
  switch (standing(p)) {
    case "never": return p.gate?.propagate === false ? `${p.gate.version} failed the gate` : "not in the new registry";
    case "blocked": return `new registry keeps ${p.published!.version}; ${up} failed the gate`;
    case "behind": return `${up} not gated yet`;
    default: return p.failure ? `newer ${p.failure.version} failed on ${p.failure.config}` : "up to date";
  }
}

// ---------- check output ----------

export type Section = { verdict: "ERROR" | "WARNING" | "NOTE"; check: string; text: string };

// The ERROR, WARNING and NOTE sections of an R CMD check log ("* checking X ... VERDICT"),
// worst first, each with the lines that follow it. The verdict may sit on the header line or
// alone on a later line, as R prints it after a long-running step.
export function checkSections(log: string): Section[] {
  const out: Section[] = [];
  let cur: { check: string; verdict: string; lines: string[] } | null = null;
  const flush = () => {
    if (cur && ["ERROR", "WARNING", "NOTE"].includes(cur.verdict))
      out.push({ verdict: cur.verdict as Section["verdict"], check: cur.check, text: cur.lines.join("\n").trimEnd() });
  };
  for (const line of log.split(/\r?\n/)) {
    const h = /^\* (checking .*?|\S.*?)(?: \.\.\.(?: (.*))?)?$/.exec(line);
    if (h && line.startsWith("* ")) {
      flush();
      // A timed step prints its times first: "... [8s/6s] NOTE".
      const v = (h[2] ?? "").replace(/^\[[^\]]*\]\s*/, "").trim();
      cur = { check: h[1], verdict: /^(ERROR|WARNING|NOTE)\b/.exec(v)?.[1] ?? v, lines: [] };
    } else if (cur) {
      const alone = /^ ?(ERROR|WARNING|NOTE)$/.exec(line);
      if (alone && !["ERROR", "WARNING", "NOTE"].includes(cur.verdict)) cur.verdict = alone[1];
      else cur.lines.push(line);
    }
  }
  flush();
  return out.sort((a, b) => sev(b.verdict) - sev(a.verdict));
}

// "Status: 1 ERROR, 3 WARNINGs, 2 NOTEs", if the log has one.
export const statusLine = (log: string) => /^Status: .*$/m.exec(log)?.[0] ?? null;

// Dependency versions against the last passing job's, changed ones first.
export function depsDiff(cur: Record<string, string>, prev: Record<string, string> | null) {
  return Object.entries(cur)
    .map(([name, v]) => ({ name, v, prev: prev?.[name] ?? null, changed: !!prev && prev[name] !== v }))
    .sort((a, b) => Number(b.changed) - Number(a.changed) || a.name.localeCompare(b.name));
}

export const ago = (iso: string, now = Date.now()) => {
  const d = Math.round((now - Date.parse(iso)) / 86400000);
  return d <= 0 ? "today" : d === 1 ? "1 day ago" : `${d} days ago`;
};

// ---------- explanations, for the (i) hovers ----------

export const VERDICT_HELP: Record<string, string> = {
  OK: "R CMD check passed with nothing to report.",
  NOTE: "Passed, with remarks a maintainer may want to look at. Does not block propagation.",
  WARNING: "Passed, with problems that should be fixed. Does not block propagation.",
  ERROR: "R CMD check failed. Blocks propagation when the job gates.",
  FAIL: "The build or check did not finish (FAIL or FAILURE). Blocks propagation when the job gates.",
};

// The propagation gate's rules, as packages/registry-next's gate names them.
export const RULE_HELP: Record<string, string> = {
  "build-status": "The builder reported the whole build as a success. r-universe reports a failure when the source job fails, even if only on the vignettes.",
  "source-check": "R CMD check of the source package on Linux x86_64 passed, on the gating R line. Every binary goes by its own check; a platform that fails keeps its last binary that passed.",
  families: "The rule before source-check: at least one platform family passed every gating job on the gating R line.",
  bioccheck: "BiocCheck's verdict. Advisory: shown, never blocking.",
  "version-parse": "The version is a valid R package version.",
  "version-gate": "The version is newer than the one users get now. A package never goes backwards.",
  deps: "Every dependency is published in this version (or on CRAN), so the package can be installed.",
  manifest: "The package is in the Bioconductor manifest.",
  "manifest-state": "The manifest lists the package as active.",
  "manifest-git-url": "The build came from the git repository the manifest names.",
  "manifest-stream": "The build came from a branch the manifest allows.",
  "manifest-component": "The package's component matches its profile in the manifest.",
};

export const HELP = {
  gate: "Gating jobs decide whether a new version reaches users. A config gates when it decides a platform family (source and Linux x86_64, Windows x86_64, macOS arm64) and runs on this version's gating R line. Other configs are advisory.",
  gatingR: "The R version this Bioconductor version's gate judges. Linux, macOS and Windows results are shown for this R only; source, BiocCheck and wasm are shown whatever R they ran on.",
  live: "Packages in bioconductor.org's own source index when this page was built. This is what BiocManager::install() uses today.",
  published: "Packages the new registry has published. It is a pilot and separate from bioconductor.org, where users still get their packages.",
  blocked: "Upstream has a newer version, the gate turned it down, so the new registry keeps an older one. These packages are also counted as in the new registry.",
  never: "The new registry has published no version of these for this Bioconductor version. bioconductor.org may still have them.",
  srcfail: "The source build failed, so there is no tarball to check or install.",
  newer: "The maintainer's latest commit failed before producing a build; the results shown are for the last build that worked.",
  usersGet: "The source version bioconductor.org listed when this page was built. This is what BiocManager::install() uses today.",
  registry: "The newest version the new registry has published. The registry is a pilot: BiocManager::install() does not use it yet.",
  upstream: "The version r-universe last built from the package's git branch.",
  share: "Each bar is one config: how the packages it built ended, as a share of all it built.",
  cells: "One cell per package and config, linked to that job. Outlined cells gate. OK passed; N note; W warning; E error; F failed; · not built.",
  bioccheck: "BiocCheck: Bioconductor's package guidelines. Advisory.",
  wasm: "WebAssembly build for webR. Advisory.",
  checkOutput: "The ERROR, WARNING and NOTE sections of 00check.log, worst first, from the check artifact copied before GitHub expires it.",
  buildEnv: "The container image and every dependency version installed for this job, read from its log. Changed versions since the last passing job of the same config are highlighted: a likely cause when a package starts failing without a commit.",
  siblings: "The newest results for the same package version: platforms on the R version this Bioconductor version is checked on, plus source, BiocCheck and wasm on whatever R they ran on. The outlined one is this job.",
} as const;
