// Pushed builds (push.ts) turned into publications, for the packages assigned to their builder
// (ASSIGNMENTS, record.ts). decide() reads and writes nothing, so that publishBuilds(), the cron's
// step, and preview() cannot differ. What the record says of itself is checked against the bucket and
// git.bioconductor.org wherever that is possible; check verdicts are not, they are the package job's
// own claim (ADR 0021). The line that holds: a package can misreport itself, never another package, and
// what is missing or unknown is never read as good (README, "What is trusted").
import type { Sql } from "postgres";
import { Unavailable, installedPackage, reading } from "./binaries.ts";
import { OutOfSubrequests, metered } from "./capture.ts";
import type { Env } from "./db.ts";
import { normArch, rMinor } from "./dcf.ts";
import { GATE_BAD, gate, isoOrNull, PKG_EXT, waveGateConfig } from "./gate.ts";
import type { Family, GateInput, GateJob, Origin, Published, Reason } from "./gate.ts";
import { readSource } from "./ingest.ts";
import type { SourceExtra } from "./ingest.ts";
import { slotDirs } from "./materialize.ts";
import { branchVersion, classify, slot } from "./observe.ts";
import type { WriteRepos } from "./observe.ts";
import { ASSIGNMENTS, BUILDERS, assignedTo, recordText } from "./record.ts";
import type { RecordV2, Trust } from "./record.ts";
import {
  CHECK_DISTRO, biocVersions, branchOf, currentPublications, descOf, knownExternal, newestRepos, publish, recordDecisions,
} from "./store.ts";
import type { BinaryIn, BiocVersion, CurrentPub, PublishInput } from "./store.ts";
import { PUSHED, inspectTarball } from "./tarball.ts";

type Bucket = Pick<Env, "BUCKET">;
export type Outcome = "published" | "waiting" | "superseded" | "rejected" | "failed";
// The record is as it was sent, fields RecordV2 does not know (`inherited`, `skip`) included.
export type BuildRow = {
  gh_repo: string; run_id: number; run_attempt: number; builder: string; trust: Trust; reasons: string[]; record: RecordV2;
};
const COLS = (sql: Sql) => sql`b.gh_repo, b.run_id::float8 as run_id, b.run_attempt, b.builder, b.trust, b.reasons, b.record`;
const BUILD_ID = (sql: Sql) => sql`b.run_id || '-' || b.run_attempt`;
const BRANCH_OF = (sql: Sql) => sql`(b.record->'source'->>'branch')`;
const idOf = (b: BuildRow) => `${b.run_id}-${b.run_attempt}`;
const runUrl = (b: BuildRow) => `https://github.com/${b.gh_repo}/actions/runs/${b.run_id}/attempts/${b.run_attempt}`;

const str = (v: unknown) => (typeof v === "string" ? v : null);
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
// Reasons are public. A record's own words are repeated only when they have the shape expected of them:
// anything else may hold what its author did not mean to publish.
const say = (v: unknown, shape: RegExp, otherwise: string) => (shape.test(str(v) ?? "") ? str(v)! : otherwise);

// ---------- what the record alone decides ----------

// A config's binaries are r-universe's workflow's; the docker-* ones, built in bioconductor_docker,
// are evidence only (ADR 0018).
const CONFIG = /^(linux|windows|macos)-([a-z]+)-(x86_64|arm64)$/;
const OS: Record<string, Family> = { linux: "linux", windows: "win", macos: "mac" };
const VERDICT = /^(OK|NOTE|WARNING|ERROR|FAIL|FAILURE)$/;

// Why nothing can be concluded from what the record says of a config's job; null when its verdict stands,
// a bad one included. Nothing is filled in for it: a job that does not say has not passed.
function doubt(rec: RecordV2, config: string, r_minor: string): string | null {
  const jobs = rec.jobs.filter((j) => j.config === config), [j] = jobs;
  if (jobs.length !== 1) return `the record has ${jobs.length ? "more than one" : "no"} job for it`;
  const verdict = say(j.verdict, VERDICT, ""), r = say(j.r_version, /^\d+\.\d+\.\d+$/, "");
  if (!verdict) return "its job gives no verdict known here";
  if (!r) return "its job does not say its R version";
  if (rMinor(r) !== r_minor) return `its job ran R ${r}, not ${r_minor}`;
  if (!GATE_BAD.has(verdict) && j.conclusion !== "success")
    return `its job says ${verdict}, but ended with ${say(j.conclusion, /^[a-z_]{1,20}$/, "no conclusion")}`;
  return null;
}
const passed = (rec: RecordV2, config: string, r_minor: string) =>
  doubt(rec, config, r_minor) === null && !GATE_BAD.has(str(rec.jobs.find((j) => j.config === config)!.verdict)!);

// The jobs every build has: the source package's, and per platform the one the gate reads its family's
// verdict from. The builder names its R versions `devel` and `release`, and builds for macOS on a released
// R only: the release's R line, which every second devel version is on too. Never by what the record's jobs
// are called: a build does not choose what it must show. An arm64 job, there when the package has compiled
// code, decides about its own binary alone.
function needed(version: BiocVersion, versions: BiocVersion[]): string[] {
  const r = version.r_minor === versions.find((v) => v.universe === "bioc-release")?.r_minor ? "release" : "devel";
  return ["source", `linux-${r}-x86_64`, `windows-${r}-x86_64`, ...(r === "release" ? ["macos-release-arm64"] : [])];
}

const BRANCH = /^(devel|RELEASE_\d+_\d+)$/;
// Who a package is assigned to: assignedTo(), or for a preview the builder that built it.
type ProducerOf = (pkg: string, bioc_version: string, builder: string) => string | undefined;

const assigned: ProducerOf = (pkg, bioc_version) => assignedTo(pkg, bioc_version);

// Every rule that needs only the build's row, the lists in record.ts and bioc_versions. A field that
// is not in the record fails its rule and says what the builder must add: silence is not a "no".
export function claims(b: BuildRow, versions: BiocVersion[], producerOf: ProducerOf = assigned): { reasons: Reason[]; version?: BiocVersion } {
  const rec = b.record, reasons: Reason[] = [];
  const rule = (name: string, ok: boolean, detail: string) => reasons.push({ rule: name, ok, detail });
  const known = BUILDERS.find((x) => x.id === b.builder && x.gh_repo === b.gh_repo);
  // Trust counts as it was when the build came in, so a builder that becomes trusted starts afresh.
  const then = b.trust === "publish" || b.reasons.length > 0;
  rule("builder", known?.trust === "publish" && then, `build ${idOf(b)} of ${b.builder}`
    + (!known ? ", which is not an allowlisted builder now" : known.trust !== "publish" ? ", whose builds are reports"
      : then ? "" : ", received while its builds were reports"));
  rule("source", !b.reasons.length, b.reasons.join("; ") || "the package's repository on git.bioconductor.org");

  const branch = say(rec.source.branch, BRANCH, "");
  const v = branchVersion(branch, versions), version = versions.find((x) => x.universe && x.bioc_version === v);
  rule("branch", !!version, version ? `${branch} is ${version.bioc_version}`
    : `${branch || "the record's branch"} is not the branch of a Bioconductor version being built`);
  const producer = version && rec.package ? producerOf(rec.package, version.bioc_version, b.builder) : undefined;
  rule("assignment", producer === b.builder, producer ? `assigned to ${producer}` : "the package is not assigned to a builder in this version");

  rule("attempt", b.run_attempt === 1, `run attempt ${b.run_attempt}` + (b.run_attempt === 1 ? "" : "; only a fresh run is published"));
  const inherited = [...(rec.tarball ? [rec.tarball] : []), ...rec.jobs, ...rec.binaries].map((x) => (x as { inherited?: unknown }).inherited);
  rule("inherited", inherited.every((x) => x === false), inherited.every((x) => x === false) ? "every job ran in this attempt"
    : inherited.includes(true) ? "holds results of an earlier attempt"
    : "the record does not say: the builder must add `inherited` to its tarball, jobs and binaries");
  const input = (name: string, v: unknown) => rule(name, v === null || v === "", v === null || v === "" ? "none"
    : v === undefined ? `the record does not say: the builder must add \`${name}\`, as the run was given it, empty for none`
    : `built with a \`${name}\``);
  input("skip", rec.skip);
  input("subdir", rec.source.subdir);
  if (version) rule("universe", rec.universe === version.universe, rec.universe === version.universe ? `dependencies from ${version.universe}`
    : str(rec.universe) === null ? "the record does not say: the builder must add `universe`, where dependencies came from"
    : `dependencies are not from ${version.universe}, this branch's own`);
  // A build that failed is not short of evidence; the gate's build-status turns it down.
  if (version && rec.status === "ok") {
    const missing = needed(version, versions).flatMap((config) => {
      const why = doubt(rec, config, version.r_minor) ?? (config === "source" && !passed(rec, config, version.r_minor) ? "its job failed" : null);
      return why ? [`${config}: ${why}`] : [];
    });
    rule("evidence", !missing.length, missing.join("; ") || "every job a build must have says how it ended");
  }
  return { reasons, version };
}

// The Bioconductor version of each build recorded without one: before the column, by the Worker of before
// while it still ran on the new schema, or before bioc_versions knew the version. Null stays for a branch
// that is no Bioconductor version's. `devel` is the version it is now, so this must run within a release.
export async function fillBuildVersions(sql: Sql, versions: BiocVersion[]): Promise<void> {
  const branch = sql`coalesce(record->'source'->>'branch', record->>'bioc_branch')`;
  for (const { ref } of await sql`select distinct ${branch} as ref from build_runs where bioc_version is null and ${branch} is not null`) {
    const v = branchVersion(ref, versions);
    if (v) await sql`update build_runs set bioc_version = ${v} where bioc_version is null and ${branch} = ${ref}`;
  }
}

// ---------- git.bioconductor.org ----------

// The commit a branch of a package is at now, from git's own ref advertisement. Throws when the
// server does not say, for whatever reason: a package or branch it does not have included.
export async function branchHead(pkg: string, branch: string, f: typeof fetch): Promise<string> {
  const what = `git.bioconductor.org/packages/${pkg}`;
  const res = await f(`https://${what}/info/refs?service=git-upload-pack`, { redirect: "manual", signal: AbortSignal.timeout(10_000) });
  if (res.status !== 200) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`${what}: HTTP ${res.status}`);
  }
  // Refusals are a 200 too, with an ERR line and no flush packet (0000) at the end.
  const refs = await recordText(res.body);
  if (!refs?.trimEnd().endsWith("0000")) throw new Error(`${what}: not a whole list of refs`);
  const m = new RegExp(`^(?:0000)?[0-9a-f]{4}([0-9a-f]{40}) refs/heads/${branch}(?:\\0.*)?$`, "m").exec(refs);
  if (!m) throw new Error(`${what}: no branch ${branch}`);
  return m[1];
}

// Whether a build's commit is its branch's head now, and what that makes of the build when it is not.
async function atHead(b: BuildRow, f: typeof fetch): Promise<{ otherwise: "superseded" | "waiting"; reason: Reason }> {
  const { commit, branch } = b.record.source;
  try {
    const head = await branchHead(b.record.package!, branch!, f), ok = head === commit;
    return { otherwise: "superseded", reason: { rule: "commit", ok,
      detail: `${branch} is at ${head}` + (ok ? "" : `, and this is a build of ${commit ?? "no commit"}`) } };
  } catch (e) {
    if (e instanceof OutOfSubrequests) throw e;
    console.error("builds", idOf(b), message(e));
    return { otherwise: "waiting", reason: { rule: "commit", ok: false, detail: `git.bioconductor.org did not say what ${branch} is at; asked again` } };
  }
}

// ---------- the files ----------

// A pushed build's Linux binaries are not published at all until what README.md, "Before a pushed build's
// Linux binaries", lists is settled: a published one is served at its path, and handed to the load check
// (scripts/binary-check.py), whether listed or not. Not even one without compiled code, which the check
// leaves alone: "none" is a rule that can be seen to hold.
const LINUX_BINARIES: boolean = false;

// DESCRIPTION's Built: "R 4.7.0; x86_64-pc-linux-gnu; 2026-12-22 02:57:07 UTC; unix". The platform is
// empty when the package has no compiled code, and the binary is then for every architecture.
const BUILT = /^R (\d+\.\d+)\.\d+; *([^;]*?) *; *([^;]*?) *; *(unix|windows)$/;
const PLATFORM: Record<Family, RegExp> = {
  linux: /^(x86_64|aarch64)-[a-z]+-linux-gnu$/, win: /^(x86_64|aarch64)-w64-mingw32$/, mac: /^(x86_64|aarch64)-apple-darwin[\d.]*$/,
};

// One binary of the record as it would be published, read from the file itself. Throws, saying why, when it
// is not to be: its own job did not pass, or the file is not what its place in the record means it to be.
async function binaryOf(bucket: R2Bucket, b: BuildRow, bin: RecordV2["binaries"][number], r_minor: string): Promise<BinaryIn> {
  const rec = b.record, [, sys, , arch] = CONFIG.exec(bin.config!)!, os = OS[sys];
  const why = doubt(rec, bin.config!, r_minor);
  if (why) throw new Error(why);
  const verdict = str(rec.jobs.find((j) => j.config === bin.config)!.verdict)!;
  if (GATE_BAD.has(verdict)) throw new Error(`its job's verdict is ${verdict}`);
  if (rec.binaries.filter((x) => x.config === bin.config).length > 1) throw new Error("the record has more than one file for it");
  if (bin.source_sha256 !== rec.tarball!.sha256) throw new Error("the record does not say it was built from this source package");
  if (os === "linux" && bin.distro !== CHECK_DISTRO) throw new Error(`not built on ${CHECK_DISTRO}`);
  const { description: d, libs } = await installedPackage(bucket, os, bin.sha256, rec.package!);
  if (d.Package !== rec.package || d.Version !== rec.version) throw new Error(`holds ${d.Package} ${d.Version}`);
  const [, r, platform, at, type] = BUILT.exec(d.Built) ?? [];
  if (!r) throw new Error(`cannot read its Built field, ${JSON.stringify(d.Built.slice(0, 200))}`);
  if (r !== r_minor) throw new Error(`built with R ${r}, not ${r_minor}`);
  if (type !== (os === "win" ? "windows" : "unix") || (platform && normArch(PLATFORM[os].exec(platform)?.[1] ?? "") !== arch))
    throw new Error(`built for ${platform || type}, not ${sys} ${arch}`);
  if (!platform && libs) throw new Error("has compiled code in libs/, but its Built field names no platform");
  if (os === "linux" && !LINUX_BINARIES) throw new Error("no pushed build's Linux binary is published yet");
  // One without compiled code is for every architecture, unless the job of another did not pass.
  const others = rec.jobs.map((j) => str(j.config) ?? "").filter((c) => CONFIG.exec(c)?.[1] === sys);
  return {
    os, r_minor: r, arch: platform || !others.every((c) => passed(rec, c, r_minor)) ? arch : "", distro: os === "linux" ? CHECK_DISTRO : "",
    filename: `${rec.package}_${rec.version}.${PKG_EXT[os]}`, sha256: bin.sha256,
    check: verdict, built_at: isoOrNull(at), build_url: runUrl(b),
  };
}

// What PACKAGES, VIEWS and a package's page are written from, and R CMD build always writes. A source
// without one would replace a version that has it.
const FIELDS = ["Title", "Description", "License", "Author", "Maintainer", "NeedsCompilation"];

// The vignettes R CMD build made, as r-universe's records list them: each source in inst/doc that has
// a \VignetteIndexEntry, by the file it became.
const TITLE = /\\VignetteIndexEntry\{((?:[^{}]|\{[^{}]*\})*)\}/;
function vignettesOf(titles: Map<string, string>, instDoc: string[]): { filename: string; title: string }[] {
  const have = new Set(instDoc);
  return [...titles].sort(([a], [b]) => (a < b ? -1 : 1)).flatMap(([file, title]) => {
    const stem = file.replace(/\.[^.]+$/, "");
    const filename = [`${stem}.html`, `${stem}.pdf`, stem].find((x) => have.has(x));
    return filename ? [{ filename, title }] : [];
  });
}

// ---------- the decision ----------

type State = { current: CurrentPub[]; known: Set<string> | undefined };
type Ctx = {
  bucket: R2Bucket; sql: Sql; f: typeof fetch;   // both on the build's own budget
  versions: BiocVersion[]; producerOf: ProducerOf;
  full: boolean;   // go on after a rule fails, to say all there is to say
  state: (bioc_version: string) => Promise<State>;
};
function context(env: Bucket, sql: Sql, versions: BiocVersion[], f: typeof fetch, producerOf: ProducerOf, full: boolean) {
  const states = new Map<string, Promise<State>>();
  const state = (v: string) => {
    if (!states.has(v)) states.set(v, Promise.all([currentPublications(sql, v), knownExternal(sql, v)])
      .then(([current, known]) => ({ current, known })));
    return states.get(v)!;
  };
  return { ctx: { bucket: env.BUCKET, sql, f, versions, producerOf, full, state } satisfies Ctx, forget: () => states.clear() };
}

export type Decision = {
  outcome: "publish" | Exclude<Outcome, "published">;
  reasons: Reason[];
  bioc_version: string | null; repo: string | null; archs: Family[]; bioccheck: string | null;
  current: CurrentPub | null;       // what the package has now
  binaries: BinaryIn[]; source: SourceExtra;
};
const LEFT_OUT = "binary/";   // the rules that decide about one binary, not about the build

// A job in doubt is a failure of its family, not a job that never was.
const gateJobs = (rec: RecordV2, r_minor: string): GateJob[] => rec.jobs.flatMap((j) => (str(j.config) === null ? []
  : [{ config: str(j.config)!, r: str(j.r_version) ?? undefined, check: doubt(rec, str(j.config)!, r_minor) ? "FAILURE" : str(j.verdict)! }]));

// What would become of build b, and every rule's result, in order. The first rule that fails decides
// the outcome, so going on (`full`) never changes it: superseded when a newer commit or build stands in
// its place, waiting when a later look can end differently, else rejected. A binary/ rule is not one of
// them: it says that and why the build is published without that binary.
async function decide(ctx: Ctx, b: BuildRow): Promise<Decision> {
  const { sql, bucket } = ctx, rec = b.record;
  const { reasons, version } = claims(b, ctx.versions, ctx.producerOf);
  const d: Decision = { outcome: reasons.every((r) => r.ok) ? "publish" : "rejected", reasons,
    bioc_version: version?.bioc_version ?? null, repo: null, archs: [], bioccheck: null, current: null, binaries: [], source: {} };
  const add = (kind: Decision["outcome"], ...rs: Reason[]) => {
    reasons.push(...rs);
    if (d.outcome === "publish" && rs.some((r) => !r.ok)) d.outcome = kind;
  };
  const stop = () => d.outcome !== "publish" && !ctx.full;
  // The bytes of `file`, or why not: what they hold is final, not getting them is not.
  const fromFile = async (rule: string, file: string, read: () => Promise<string>) => {
    try {
      add("rejected", { rule, ok: true, detail: await read() });
    } catch (e) {
      if (e instanceof OutOfSubrequests) throw e;
      if (e instanceof Unavailable) {
        console.error("builds", idOf(b), file, e.message);
        add("waiting", { rule, ok: false, detail: `${file}: could not be read from the store; tried again` });
      } else if (rule.startsWith(LEFT_OUT)) reasons.push({ rule, ok: false, detail: `left out: ${message(e).slice(0, 300)}` });
      else add("rejected", { rule, ok: false, detail: `${file}: ${message(e).slice(0, 300)}` });
    }
  };
  if (!version || !rec.package || !rec.version || stop()) return d;
  const pkg = rec.package, commit = rec.source.commit, branch = rec.source.branch!;

  // Of several builds of one commit the newest eligible one counts, failed or not.
  const newer = (await sql`select ${COLS(sql)} from build_runs b where b.gh_repo = ${b.gh_repo} and b.package = ${pkg}
      and b.status = 'stored' and b.received_at is not null and b.run_id > ${b.run_id}
      and b.record->'source'->>'commit' = ${commit} and b.record->'source'->>'branch' = ${branch}
    order by b.run_id desc limit 20` as unknown as BuildRow[]).find((x) => claims(x, ctx.versions, ctx.producerOf).reasons.every((r) => r.ok));
  add("superseded", { rule: "newest", ok: !newer, detail: newer ? `build ${idOf(newer)} of the same commit is newer` : "the newest build of its commit" });
  if (stop()) return d;

  const head = await atHead(b, ctx.f);
  add(head.otherwise, head.reason);
  if (stop()) return d;

  const { current, known } = await ctx.state(version.bioc_version);
  const published: Published = {};
  for (const p of current) published[p.package] = p;
  d.current = current.find((p) => p.package === pkg) ?? null;
  // A published package stays where it is: r-universe says which repository that is, a record does not.
  const previous = d.current?.repo ?? (await newestRepos(sql)).get(pkg);
  d.repo = previous ?? "bioc";
  const input: GateInput = {
    package: pkg, version: rec.version, origin: b.builder as Origin, desc: {}, jobs: gateJobs(rec, version.r_minor),
    build_status: rec.status === "ok" ? "success" : say(rec.status, /^failed:[a-z-]{1,40}$/, "failed"),
  };
  // As publish() does: a pushed build does not replace a seed at its own version.
  const config = { ...waveGateConfig(version.r_minor), replace_seed: false };
  const run = (desc: GateInput["desc"]) => gate([{ ...input, desc }], config, published, known).decisions[pkg];
  // Once without the dependencies, which only the source package tells: most refusals need no file.
  const first = run({});
  d.archs = first.archs;
  d.bioccheck = input.jobs.find((j) => j.config === "bioc-checks")?.check ?? null;
  add("rejected", ...first.reasons.filter((r) => r.rule !== "deps"));
  if (!rec.tarball || stop()) return d;

  const titles = new Map<string, string>(), read: { desc?: GateInput["desc"] } = {};
  await fromFile("source-tarball", "the source package", async () => {
    const { description, files } = await reading(bucket, rec.tarball!.sha256, (body) => inspectTarball(body, {
      expect: { package: pkg, version: rec.version! }, limits: PUSHED,
      onDoc(path, bytes) {
        const file = /^inst\/doc\/([^/]+)$/.exec(path)?.[1];
        const title = file && !/\.(html|pdf|R)$/.test(file) && TITLE.exec(new TextDecoder().decode(bytes))?.[1];
        if (title) titles.set(file, title.slice(0, 500));
      },
    }));
    const without = FIELDS.filter((k) => !description[k]?.trim());
    if (without.length) throw new Error(`its DESCRIPTION has no ${without.join(", ")}`);
    d.repo = d.current?.repo ?? classify({ biocViews: description.biocViews }, previous).repo;
    const vignettes = vignettesOf(titles, files.instDoc), last = description.git_last_commit ?? "";
    d.source = {
      git_url: `https://git.bioconductor.org/packages/${pkg}`, git_branch: branch, git_commit: commit,
      // The builder writes the commit's date into DESCRIPTION, to the day; git's list of refs has none.
      git_commit_at: last.length > 6 && commit?.startsWith(last) ? isoOrNull(description.git_last_commit_date) : null,
      meta: { ...(vignettes.length ? { vignettes } : {}), buildurl: runUrl(b) },
    };
    read.desc = descOf(description);
    return `${pkg} ${rec.version}`;
  });
  if (read.desc) add("waiting", ...run(read.desc).reasons.filter((r) => r.rule === "deps"));
  if (stop()) return d;

  const slots = new Map<string, BinaryIn>();
  for (const bin of rec.binaries) {
    if (!CONFIG.test(bin.config ?? "")) continue;
    await fromFile(`${LEFT_OUT}${bin.config}`, "the file", async () => {
      const x = await binaryOf(bucket, b, bin, version.r_minor);
      // Of two for every architecture, the first.
      if (!slots.has(slot(x))) slots.set(slot(x), x);
      return `${x.os}, R ${x.r_minor}, ${x.arch || "any architecture"}`;
    });
    if (stop()) return d;
  }
  d.binaries = [...slots.values()];
  return d;
}

// ---------- the cron's step ----------

// Builds looked at per tick, and what looking may cost in subrequests: each its own budget, so that one
// takes nothing from the next, and none is started that the step could not pay for. An ordinary build
// takes a few dozen; one at every limit, 500 documents (PUSHED) and 64 files, less than its budget.
// BUILDS_RESERVE is the step's part of the invocation's limit, the repository files' included.
export const BUILDS_PER_TICK = 10;
export const BUILD_SUBREQUESTS = 800, LOOKS_SUBREQUESTS = 3_000;
export const BUILDS_RESERVE = LOOKS_SUBREQUESTS + 1_500;
// A build taken up this many times in a row without coming to an end (an error here, or it took the Worker
// down with it) is given up, and says so: it would otherwise do that to every tick.
const ATTEMPTS = 5;

export type BuildsResult = {
  considered: number; published: { id: string; bioc_version: string; repo: string; package: string; version: string }[];
  waiting: number; superseded: number; rejected: number; failed: { id: string; error: string }[]; written: string[];
};

// Decides the stored builds of assigned packages, the one longest without a look first, and publishes
// what passes: each on its own, so that one that fails, or waits, holds up no other. A build is done
// with once it is published and its repository's files are written, or superseded or rejected; stopped
// anywhere, the next call goes on from what the database says.
// ponytail: one at a time, not gated as a wave, so a package that needs another's new version is
// published a call later than it.
export async function publishBuilds(
  env: Bucket, sql: Sql, opts: { limit?: number; fetch?: typeof fetch; write?: WriteRepos } = {},
): Promise<BuildsResult> {
  const out: BuildsResult = { considered: 0, published: [], waiting: 0, superseded: 0, rejected: 0, failed: [], written: [] };
  const fail = (id: string, e: unknown) => {
    console.error("builds", id, message(e));
    out.failed.push({ id, error: message(e) });
  };
  // Stored and not decided for good.
  const open = sql`b.status = 'stored' and b.received_at is not null and coalesce(b.outcome, 'waiting') = 'waiting'
    and not exists (select 1 from publications p where p.build_id = ${BUILD_ID(sql)})`;
  const given_up: Reason = { rule: "registry", ok: false, detail: `an error in the registry, ${ATTEMPTS} times in a row; not tried again` };
  await sql`update build_runs b set outcome = 'failed', decided_at = now(), decision = (select coalesce(jsonb_agg(r), '[]')
      from jsonb_array_elements(coalesce(b.decision, '[]')) r where r->>'rule' <> 'registry') || ${sql.json([given_up] as never)}
    where ${open} and b.attempts >= ${ATTEMPTS}`;
  const versions = await biocVersions(sql);
  await fillBuildVersions(sql, versions);
  // Lists change with a deploy, so a build that only they rule out is not looked at, not rejected.
  const wanted = ASSIGNMENTS.flatMap((a) => {
    const b = BUILDERS.find((x) => x.id === a.builder && x.trust === "publish");
    const v = versions.find((x) => x.bioc_version === a.bioc_version);
    return b && v?.universe ? [{ package: a.package, gh_repo: b.gh_repo, branch: branchOf(v.universe, v.bioc_version) }] : [];
  });
  const rows = !wanted.length ? [] : await sql`select ${COLS(sql)} from build_runs b
    join jsonb_to_recordset(${sql.json(wanted)}) as w(package text, gh_repo text, branch text)
      on w.package = b.package and w.gh_repo = b.gh_repo and w.branch = ${BRANCH_OF(sql)}
    where ${open} order by b.decided_at nulls first, b.run_id limit ${opts.limit ?? BUILDS_PER_TICK}` as unknown as BuildRow[];
  const { ctx, forget } = context(env, sql, versions, opts.fetch ?? fetch, assigned, false);

  let spent = 0;
  for (const b of rows) {
    if (spent + BUILD_SUBREQUESTS > LOOKS_SUBREQUESTS) break;
    const id = idOf(b), key = sql`gh_repo = ${b.gh_repo} and run_id = ${b.run_id} and run_attempt = ${b.run_attempt}`;
    const m = metered(env.BUCKET, opts.fetch ?? fetch, BUILD_SUBREQUESTS);
    // `attempts` goes back to 0 only where a look has come to its end.
    const settle = (outcome: Outcome, reasons: Reason[], ended: boolean) => sql`update build_runs set outcome = ${outcome},
      decision = ${sql.json(reasons as never)}, decided_at = now(), attempts = case when ${ended} then 0 else attempts end where ${key}`;
    out.considered++;
    let reasons: Reason[] = [];
    try {
      await sql`update build_runs set attempts = attempts + 1, decided_at = now() where ${key}`;
      const d = await decide({ ...ctx, bucket: m.bucket, f: m.fetch }, b);
      reasons = d.reasons;
      const { package: pkg, version, tarball } = b.record;
      let source: PublishInput["source"];
      if (d.outcome === "publish") {
        source = await readSource(m.bucket, tarball!.sha256, d.source, { package: pkg!, version: version! }, PUSHED);
        // Asked again now that every file is read, right before the write. What is left is the time from
        // git's answer to publish()'s commit, a few queries: a push to the branch in it makes this the build
        // of the commit before, published as if it had come a moment sooner. git has no lock to close that
        // with, and the next build supersedes it.
        const { otherwise, reason } = await atHead(b, m.fetch);
        reasons[reasons.findIndex((r) => r.rule === reason.rule)] = reason;
        if (!reason.ok) d.outcome = otherwise;
      }
      // As planWave() records them: only what the version rule let in. And only verdicts on the package:
      // not a rule that could not be decided, a build whose commit is no longer the one, or a binary left out.
      const verdict = reasons.filter((r) => !r.rule.startsWith(LEFT_OUT)), failed = verdict.find((r) => !r.ok)?.rule;
      if (reasons.some((r) => r.rule === "version-gate" && r.ok) && (["publish", "rejected"].includes(d.outcome) || failed === "deps"))
        await recordDecisions(sql, [{ bioc_version: d.bioc_version!, repo: d.repo!, package: pkg!, version: version!,
          origin: b.builder as Origin, propagate: d.outcome === "publish", archs: d.archs, reasons: verdict }]);
      if (d.outcome !== "publish") {
        await settle(d.outcome, reasons, true);
        out[d.outcome]++;
        continue;
      }
      // The reasons first: from its commit on, the publication is what says how the build ended.
      await settle("waiting", reasons, false);
      await publish(sql, { bioc_version: d.bioc_version!, repo: d.repo!, src_sha256: tarball!.sha256, origin: b.builder as Origin,
        build_id: id, bioccheck: d.bioccheck, archs: d.archs, binaries: d.binaries, source });
      forget();
      out.published.push({ id, bioc_version: d.bioc_version!, repo: d.repo!, package: pkg!, version: version! });
      await sql`update build_runs set attempts = 0 where ${key}`;
    } catch (e) {
      fail(id, e);
      await settle("waiting", [...reasons, { rule: "registry", ok: false, detail: "an error in the registry; tried again" }], false)
        .catch((x) => console.error("builds", id, message(x)));
    } finally {
      spent += m.used();
    }
  }

  // The files of what was published now, or by a call that stopped before this, on no build's budget.
  // Written means every one of them: a rewrite can leave package files for the next (pointer_sync), or be
  // left to another call that has the repository (repo_writes).
  const unwritten = await sql`select p.bioc_version, p.repo, jsonb_agg(p.id) as ids from publications p
    join build_runs b on p.build_id = ${BUILD_ID(sql)} where b.outcome is distinct from 'published' group by 1, 2`;
  for (const u of unwritten) {
    try {
      out.written.push(...await (opts.write ?? (async () => []))([[u.bioc_version, u.repo]]));
      await sql`update build_runs b set outcome = 'published', decided_at = p.published_at from publications p
        where p.build_id = ${BUILD_ID(sql)} and p.id in (select jsonb_array_elements(${sql.json(u.ids)})::bigint)
          and not exists (select 1 from pointer_sync s where (s.bioc_version, s.repo) = (${u.bioc_version}, ${u.repo}) and s.pending > 0)
          and not exists (select 1 from repo_writes w where (w.bioc_version, w.repo) = (${u.bioc_version}, ${u.repo}) and w.wanted > w.written)`;
    } catch (e) {
      fail(`${u.bioc_version}/${u.repo}`, e);
    }
  }
  return out;
}

// ---------- what is said about it ----------

// What bioconductor.org's edge takes from this registry today: the Linux and container binaries of these
// versions (README, "Status"). Its other files still come from the current registry.
const ON_BIOCONDUCTOR_ORG = { os: "linux", bioc_versions: ["3.25"] };

// The binary slots of a preview: what the record says it built; which of those a reader of this registry's
// repository would be served, and which of today's not any more; and the part of both that
// bioconductor.org takes from here.
function slotsOf(rec: RecordV2, binaries: BinaryIn[], current: CurrentPub | null, bioc_version: string | null) {
  const claimed = rec.binaries.flatMap((x) => {
    const m = CONFIG.exec(x.config ?? "");
    return m ? [slot({ os: OS[m[1]], r_minor: rMinor(x.r_version ?? ""), arch: m[3], distro: m[1] === "linux" ? x.distro ?? "" : "", filename: "", sha256: "" })] : [];
  });
  const inRepo = (s: string) => {
    const [os, r_minor, arch, distro] = s.split("|");
    return slotDirs({ os, r_minor, arch, distro }).length > 0;
  };
  const served = binaries.map(slot).filter(inRepo), lost = (current?.slots ?? []).filter((s) => inRepo(s) && !served.includes(s));
  const there = (list: string[]) => list.filter((s) =>
    s.startsWith(`${ON_BIOCONDUCTOR_ORG.os}|`) && ON_BIOCONDUCTOR_ORG.bioc_versions.includes(bioc_version ?? ""));
  return { claimed, served, lost, bioconductor_org: { served: there(served), lost: there(lost) } };
}

// What publishBuilds() would decide, were each package assigned to the builder that built it, with
// every rule that can be tried and not only up to the first that fails. Writes nothing. The builds
// named, or the newest stored one of each package and branch after `after`, "<package>@<branch>": of the
// branches that publishBuilds() looks at. Held to a tick's builds and budgets; `next` is where to go on.
export async function preview(env: Bucket, sql: Sql, opts: { ids?: string[]; limit?: number; after?: string; fetch?: typeof fetch }) {
  const limit = opts.limit ?? BUILDS_PER_TICK, versions = await biocVersions(sql), [pkg, branch] = (opts.after ?? "").split("@");
  const branches = versions.flatMap((v) => (v.universe ? [branchOf(v.universe, v.bioc_version)] : []));
  const rows = await (opts.ids
    ? sql`select ${COLS(sql)} from build_runs b where b.status = 'stored' and b.received_at is not null
        and ${BUILD_ID(sql)} in (select jsonb_array_elements_text(${sql.json(opts.ids)})) order by b.run_id, b.run_attempt`
    : sql`select distinct on (b.package, ${BRANCH_OF(sql)}) ${COLS(sql)} from build_runs b where b.status = 'stored' and b.received_at is not null
        and ${BRANCH_OF(sql)} in (select jsonb_array_elements_text(${sql.json(branches)})) and (b.package, ${BRANCH_OF(sql)}) > (${pkg}, ${branch ?? ""})
        order by b.package, ${BRANCH_OF(sql)}, b.run_id desc, b.run_attempt desc limit ${limit}`) as unknown as BuildRow[];
  const builds = [], f = opts.fetch ?? fetch;
  const { ctx } = context(env, sql, versions, f, (_pkg, _v, builder) => builder, true);
  let spent = 0, seen = 0;
  for (const b of rows) {
    if (spent + BUILD_SUBREQUESTS > LOOKS_SUBREQUESTS) break;
    seen++;
    const about = { id: idOf(b), builder: b.builder, package: b.record.package, version: b.record.version };
    const m = metered(env.BUCKET, f, BUILD_SUBREQUESTS);
    try {
      const { current, ...d } = await decide({ ...ctx, bucket: m.bucket, f: m.fetch }, b);
      const no = d.reasons.filter((r) => !r.ok).map((r) => r.rule);
      builds.push({
        ...about, ...d, failed: no.filter((r) => !r.startsWith(LEFT_OUT)), left_out: no.filter((r) => r.startsWith(LEFT_OUT)).map((r) => r.slice(LEFT_OUT.length)),
        current: current && { version: current.version, origin: current.origin },
        slots: slotsOf(b.record, d.binaries, current, d.bioc_version),
      });
    } catch (e) {
      builds.push({ ...about, error: message(e) });
    }
    spent += m.used();
  }
  const last = rows[seen - 1]?.record;
  return { assumes: "each package is assigned to the builder of its build", builds,
    ...(opts.ids ? { not_looked_at: rows.slice(seen).map(idOf) } : {}),
    next: !opts.ids && last && (seen < rows.length || rows.length === limit) ? `${last.package}@${last.source.branch}` : null };
}

export type Fate = { outcome: Outcome | null; reasons: Reason[]; decided_at: string | null };
// Why a stored build was or was not published, for GET /v1/builds/{id}: what was decided, else (null)
// the rules that need no more than the record, which is where a build of an unassigned package ends.
// Published is said once the repository's files are written, not at the publication's commit.
export async function fateOf(sql: Sql, b: BuildRow & { outcome: Outcome | null; decision: Reason[] | null; decided_at: Date | null }): Promise<Fate> {
  const decided = { outcome: b.outcome, reasons: b.decision ?? [], decided_at: b.decided_at?.toISOString() ?? null };
  if (b.outcome && b.outcome !== "waiting") return decided;
  const [p] = await sql`select 1 from publications where build_id = ${idOf(b)}`;
  if (p) return { ...decided, outcome: "waiting", reasons: [...decided.reasons.filter((r) => r.rule !== "registry"),
    { rule: "files", ok: false, detail: "accepted; the repository's files are still to be written" }] };
  const { reasons } = claims(b, await biocVersions(sql));
  return b.outcome && reasons.every((r) => r.ok) ? decided : { outcome: null, reasons, decided_at: null };
}
