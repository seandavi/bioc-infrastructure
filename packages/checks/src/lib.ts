// Pure helpers for the check pages: no fetch, no DOM. Used at build time and by the job page.

export const REGISTRY = "https://bioc-registry-next.seandavi.workers.dev";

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

export type Config =
  | { kind: "platform"; os: "linux" | "macos" | "windows"; line: "oldrel" | "release" | "devel"; arch: "x86_64" | "arm64" }
  | { kind: "source" | "bioccheck" | "wasm" | "other" };

export function parseConfig(config: string): Config {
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

// The pages show a version's own R line only: a platform job counts when its R minor version is
// the gating R (3.25: 4.7). Source, BiocCheck and wasm stay whatever R they ran on, since
// r-universe runs them on one R line for every branch.
export const onGatingR = (j: Pick<Job, "config" | "r">, gatingR: string | null) =>
  parseConfig(j.config).kind !== "platform" || !gatingR || j.r?.split(".").slice(0, 2).join(".") === gatingR;

// ---------- a package's standing ----------

// The upstream version: what r-universe last built (every job of a build shares it).
export const upstream = (p: Pkg) => p.jobs.find((j) => j.version)?.version ?? p.gate?.version ?? null;
export const sourceJob = (p: Pkg) => p.jobs.find((j) => j.config === "source");

export type Standing = "current" | "blocked" | "never" | "behind";
// current: users get what upstream built; blocked: a newer version failed the gate, users keep an
// older one; never: nothing published in this version; behind: newer upstream, no gate decision yet.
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
    case "never": return p.gate?.propagate === false ? "never propagated here" : "not published here";
    case "blocked": return `stuck on ${p.published!.version}; ${up} failed the gate`;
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
  "build-status": "r-universe built the package: the source tarball exists.",
  families: "At least one platform family passed every gating job: Linux (source and Linux x86_64), Windows x86_64 or macOS arm64, on the gating R line. Only passing families get binaries.",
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
  published: "Packages users can install from this repository now.",
  blocked: "Upstream has a newer version, the gate turned it down, so users keep an older one.",
  never: "Built by r-universe, but no version has ever passed the gate in this Bioconductor version.",
  srcfail: "The source build failed, so there is no tarball to check or install.",
  newer: "The maintainer's latest commit failed before producing a build; the results shown are for the last build that worked.",
  usersGet: "The version installed by BiocManager::install() from this repository.",
  upstream: "The version r-universe last built from the package's git branch.",
  share: "Each bar is one config: how the packages it built ended, as a share of all it built.",
  cells: "One cell per package and config, linked to that job. Outlined cells gate. OK passed; N note; W warning; E error; F failed; · not built.",
  bioccheck: "BiocCheck: Bioconductor's package guidelines. Advisory.",
  wasm: "WebAssembly build for webR. Advisory.",
  checkOutput: "The ERROR, WARNING and NOTE sections of 00check.log, worst first, from the check artifact copied before GitHub expires it.",
  buildEnv: "The container image and every dependency version installed for this job, read from its log. Changed versions since the last passing job of the same config are highlighted: a likely cause when a package starts failing without a commit.",
  siblings: "The same package version on every other config. The outlined one is this job.",
} as const;
