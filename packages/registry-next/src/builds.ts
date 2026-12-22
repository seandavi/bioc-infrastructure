// Pushed builds (push.ts) turned into publications, for the packages assigned to their builder
// (ASSIGNMENTS, record.ts). decide() reads and writes nothing, so that publishBuilds(), the cron's
// step, and preview() cannot differ. What the record says of itself is checked against the bucket and
// git.bioconductor.org wherever that is possible; check verdicts are not, they are the package job's
// own claim (ADR 0021).
import type { Sql } from "postgres";
import { ZIP_HEADER_SLACK, ZIP_TAIL, parseZipCentral, zipData } from "./capture.ts";
import type { ZipEntry } from "./capture.ts";
import type { Env } from "./db.ts";
import { normArch } from "./dcf.ts";
import { gate, isoOrNull, PKG_EXT, waveGateConfig } from "./gate.ts";
import type { Family, GateInput, GateJob, Origin, Published, Reason } from "./gate.ts";
import { ingestSource } from "./ingest.ts";
import type { SourceExtra } from "./ingest.ts";
import { branchVersion, classify, slot } from "./observe.ts";
import type { WriteRepos } from "./observe.ts";
import { ASSIGNMENTS, BUILDERS, assignedTo, recordText } from "./record.ts";
import type { RecordV2, Trust } from "./record.ts";
import {
  CHECK_DISTRO, biocVersions, branchOf, currentPublications, descOf, knownExternal, newestRepos, publish, recordDecisions,
} from "./store.ts";
import type { BinaryIn, BiocVersion, CurrentPub } from "./store.ts";
import { checkedDescription, inspectTarball } from "./tarball.ts";

type Bucket = Pick<Env, "BUCKET">;
export type Outcome = "published" | "waiting" | "superseded" | "rejected";
// The record is as it was sent, fields RecordV2 does not know (`inherited`, `skip`) included.
export type BuildRow = {
  gh_repo: string; run_id: number; run_attempt: number; builder: string; trust: Trust; reasons: string[]; record: RecordV2;
};
const COLS = (sql: Sql) => sql`b.gh_repo, b.run_id::float8 as run_id, b.run_attempt, b.builder, b.trust, b.reasons, b.record`;
const BUILD_ID = (sql: Sql) => sql`b.run_id || '-' || b.run_attempt`;
const idOf = (b: BuildRow) => `${b.run_id}-${b.run_attempt}`;
const runUrl = (b: BuildRow) => `https://github.com/${b.gh_repo}/actions/runs/${b.run_id}/attempts/${b.run_attempt}`;

const str = (v: unknown) => (typeof v === "string" ? v : null);
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
// Reasons are public. A record's own words are repeated only when they have the shape expected of them:
// anything else may hold what its author did not mean to publish.
const say = (v: unknown, shape: RegExp, otherwise: string) => (shape.test(str(v) ?? "") ? str(v)! : otherwise);

// ---------- what the record alone decides ----------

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
  return { reasons, version };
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

// ---------- the files ----------

// A file's bytes could not be had, which says nothing about them.
class Unavailable extends Error {}
const io = <T>(p: Promise<T>): Promise<T> => p.catch((e) => { throw new Unavailable(message(e)); });

const DESCRIPTION_MAX = 1 << 20, CENTRAL_MAX = 16 << 20;
// ponytail: a file is at most 100 MB here (FILE_MAX in push.ts), but can unpack to a thousand times
// that. No R package comes near this; a package that does needs its own limit.
const UNPACKED_MAX = 1_000_000_000;

// `use` on the stored object's bytes. A failure to read them is Unavailable, whatever `use` makes of it.
async function reading<T>(bucket: R2Bucket, sha256: string, use: (body: ReadableStream<Uint8Array>) => Promise<T>): Promise<T> {
  const obj = await io(bucket.get(`cas/${sha256}`));
  if (!obj) throw new Unavailable(`cas/${sha256} is not in the bucket`);
  const r = (obj.body as ReadableStream<Uint8Array>).getReader();
  let broke = false;
  const body = new ReadableStream<Uint8Array>({
    async pull(c) {
      try {
        const { done, value } = await r.read();
        if (done) c.close();
        else c.enqueue(value);
      } catch (e) {
        broke = true;
        throw e;
      }
    },
    cancel: (e) => r.cancel(e),
  });
  try {
    return await use(body);
  } catch (e) {
    throw broke ? new Unavailable(message(e)) : e;
  }
}

// The DESCRIPTION of a Windows binary, by range: the directory at the end of the zip, then the one entry.
async function zipDescription(bucket: R2Bucket, sha256: string, pkg: string): Promise<Record<string, string>> {
  const key = `cas/${sha256}`;
  const size = (await io(bucket.head(key)))?.size;
  if (size === undefined) throw new Unavailable(`${key} is not in the bucket`);
  const range = async (offset: number, length: number) => {
    const o = await io(bucket.get(key, { range: { offset, length: Math.min(length, size - offset) } }));
    if (!o) throw new Unavailable(`${key} is not in the bucket`);
    return new Uint8Array(await io(o.arrayBuffer()));
  };
  let entries: ZipEntry[] | null = null;
  for (let n = ZIP_TAIL; !entries && n <= CENTRAL_MAX; n *= 16) {
    const from = Math.max(0, size - n);
    entries = parseZipCentral(await range(from, size - from), from);
    if (!from) break;
  }
  if (!entries?.length) throw new Error("not a zip that can be read");
  // install.packages() installs every directory a zip holds, so one beside the package's is another package.
  const out = entries.find((e) => !e.name.startsWith(`${pkg}/`) || /\\|(^|\/)\.\.(\/|$)/.test(e.name));
  if (out) throw new Error(`${JSON.stringify(out.name)} is outside ${pkg}/`);
  const [e, second] = entries.filter((x) => x.name === `${pkg}/DESCRIPTION`);
  if (!e || second || e.compressed > DESCRIPTION_MAX || e.offset >= size) throw new Error(`does not hold one ${pkg}/DESCRIPTION`);
  const data = zipData(await range(e.offset, 30 + ZIP_HEADER_SLACK + e.compressed), e);
  if (!data) throw new Error(`${pkg}/DESCRIPTION cannot be read`);
  // recordText stops at a megabyte, however much more the entry unpacks to.
  const text = await recordText(data);
  if (text === null) throw new Error("DESCRIPTION is too large");
  return checkedDescription(text, pkg);
}

// A config's binaries are r-universe's workflow's; the docker-* ones, built in bioconductor_docker,
// are evidence only (ADR 0018).
const CONFIG = /^(linux|windows|macos)-[a-z]+-(x86_64|arm64)$/;
const OS: Record<string, Family> = { linux: "linux", windows: "win", macos: "mac" };
// DESCRIPTION's Built: "R 4.7.0; x86_64-pc-linux-gnu; 2026-12-22 02:57:07 UTC; unix". The platform is
// empty when the package has no compiled code, and the binary is then for every architecture.
const BUILT = /^R (\d+\.\d+)\.\d+; *([^;]*?) *; *([^;]*?) *; *(unix|windows)$/;
const PLATFORM: Record<Family, RegExp> = {
  linux: /^(x86_64|aarch64)-[a-z]+-linux-gnu$/, win: /^(x86_64|aarch64)-w64-mingw32$/, mac: /^(x86_64|aarch64)-apple-darwin[\d.]*$/,
};

// One binary of the record as it would be published, read from the file itself. Throws, saying why,
// when the file is not what its place in the record means it to be.
async function binaryOf(bucket: R2Bucket, b: BuildRow, bin: RecordV2["binaries"][number], r_minor: string): Promise<BinaryIn> {
  const rec = b.record, [, sys, arch] = CONFIG.exec(bin.config!)!, os = OS[sys];
  if (bin.source_sha256 !== rec.tarball!.sha256) throw new Error("the record does not say it was built from this source package");
  const job = rec.jobs.find((j) => j.config === bin.config);
  if (!job) throw new Error("the record has no job for it");
  if (os === "linux" && bin.distro !== CHECK_DISTRO) throw new Error(`not built on ${CHECK_DISTRO}`);
  const d = os === "win" ? await zipDescription(bucket, bin.sha256, rec.package!)
    : (await reading(bucket, bin.sha256, (body) => inspectTarball(body, { maxUnpacked: UNPACKED_MAX }))).description;
  if (d.Package !== rec.package || d.Version !== rec.version) throw new Error(`holds ${d.Package} ${d.Version}`);
  const [, r, platform, at, type] = BUILT.exec(d.Built ?? "") ?? [];
  if (!r) throw new Error(d.Built ? `cannot read its Built field, ${JSON.stringify(d.Built)}` : "is not a built package: no Built field");
  if (r !== r_minor) throw new Error(`built with R ${r}, not ${r_minor}`);
  if (type !== (os === "win" ? "windows" : "unix") || (platform && normArch(PLATFORM[os].exec(platform)?.[1] ?? "") !== arch))
    throw new Error(`built for ${platform || type}, not ${sys} ${arch}`);
  return {
    os, r_minor: r, arch: platform && arch, distro: os === "linux" ? CHECK_DISTRO : "",
    filename: `${rec.package}_${rec.version}.${PKG_EXT[os]}`, sha256: bin.sha256,
    check: str(job.verdict), built_at: isoOrNull(at), build_url: runUrl(b),
  };
}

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
  bucket: R2Bucket; sql: Sql; f: typeof fetch; versions: BiocVersion[]; producerOf: ProducerOf;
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

// A job that says nothing (lost before it could) is a failure of its family, not a job that never was.
const gateJobs = (rec: RecordV2, r_minor: string): GateJob[] => rec.jobs.flatMap((j) => (str(j.config) === null ? []
  : [{ config: str(j.config)!, r: str(j.r_version) ?? `${r_minor}.`, check: str(j.verdict) ?? "FAILURE" }]));

// What would become of build b, and every rule's result, in order. The first rule that fails decides
// the outcome, so going on (`full`) never changes it: superseded when a newer commit or build stands in
// its place, waiting when a later look can end differently, else rejected.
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
      if (e instanceof Unavailable) {
        console.error("builds", idOf(b), file, e.message);
        add("waiting", { rule, ok: false, detail: `${file}: could not be read from the store; tried again` });
      } else add("rejected", { rule, ok: false, detail: `${file}: ${message(e).slice(0, 300)}` });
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

  try {
    const head = await branchHead(pkg, branch, ctx.f);
    add("superseded", { rule: "commit", ok: head === commit, detail: head === commit ? `${branch} is at ${head}`
      : `${branch} is at ${head}, and this is a build of ${commit ?? "no commit"}` });
  } catch (e) {
    console.error("builds", idOf(b), message(e));
    add("waiting", { rule: "commit", ok: false, detail: `git.bioconductor.org did not say what ${branch} is at; asked again` });
  }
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
  const run = (desc: GateInput["desc"]) => gate([{ ...input, desc }], waveGateConfig(version.r_minor), published, known).decisions[pkg];
  // Once without the dependencies, which only the source package tells: most refusals need no file.
  const first = run({});
  d.archs = first.archs;
  d.bioccheck = input.jobs.find((j) => j.config === "bioc-checks")?.check ?? null;
  add("rejected", ...first.reasons.filter((r) => r.rule !== "deps"));
  if (!rec.tarball || stop()) return d;

  const titles = new Map<string, string>(), read: { desc?: GateInput["desc"] } = {};
  await fromFile("source-tarball", "the source package", async () => {
    const { description, files } = await reading(bucket, rec.tarball!.sha256, (body) => inspectTarball(body, {
      expect: { package: pkg, version: rec.version! }, maxUnpacked: UNPACKED_MAX,
      onDoc(path, bytes) {
        const file = /^inst\/doc\/([^/]+)$/.exec(path)?.[1];
        const title = file && !/\.(html|pdf|R)$/.test(file) && TITLE.exec(new TextDecoder().decode(bytes))?.[1];
        if (title) titles.set(file, title);
      },
    }));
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
    const m = CONFIG.exec(bin.config ?? "");
    if (!m || !d.archs.includes(OS[m[1]])) continue;
    // A rule per file, so that the reason names the one that is wrong.
    await fromFile(`binary/${bin.config}`, "the file", async () => {
      const x = await binaryOf(bucket, b, bin, version.r_minor);
      // A package without compiled code has one binary for every architecture: the first.
      if (!slots.has(slot(x))) slots.set(slot(x), x);
      return `${x.os}, R ${x.r_minor}, ${x.arch || "any architecture"}`;
    });
    if (stop()) return d;
  }
  d.binaries = [...slots.values()];
  return d;
}

// ---------- the cron's step ----------

// Builds looked at per tick, and the subrequests they may use: a build is a few R2 reads, git's list
// of refs, and when published a put per document and the repository's files.
export const BUILDS_PER_TICK = 10;
export const BUILDS_SUBREQUESTS = 2_000;
// A build whose look never ended this many times in a row (it took the Worker down with it) is left
// alone, so that it cannot do that to every tick.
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
  const versions = await biocVersions(sql);
  // Lists change with a deploy, so a build that only they rule out is not looked at, not rejected.
  const wanted = ASSIGNMENTS.flatMap((a) => {
    const b = BUILDERS.find((x) => x.id === a.builder && x.trust === "publish");
    const v = versions.find((x) => x.bioc_version === a.bioc_version);
    return b && v?.universe ? [{ package: a.package, gh_repo: b.gh_repo, branch: branchOf(v.universe, v.bioc_version) }] : [];
  });
  const rows = !wanted.length ? [] : await sql`select ${COLS(sql)} from build_runs b
    join jsonb_to_recordset(${sql.json(wanted)}) as w(package text, gh_repo text, branch text)
      on w.package = b.package and w.gh_repo = b.gh_repo and w.branch = b.record->'source'->>'branch'
    where b.status = 'stored' and b.received_at is not null and coalesce(b.outcome, 'waiting') = 'waiting' and b.attempts < ${ATTEMPTS}
      and not exists (select 1 from publications p where p.build_id = ${BUILD_ID(sql)})
    order by b.decided_at nulls first, b.run_id limit ${opts.limit ?? BUILDS_PER_TICK}` as unknown as BuildRow[];
  const { ctx, forget } = context(env, sql, versions, opts.fetch ?? fetch, assigned, false);

  for (const b of rows) {
    const id = idOf(b), key = sql`gh_repo = ${b.gh_repo} and run_id = ${b.run_id} and run_attempt = ${b.run_attempt}`;
    const settle = (outcome: Outcome, reasons: Reason[]) => sql`update build_runs set outcome = ${outcome},
      decision = ${sql.json(reasons as never)}, decided_at = now(), attempts = 0 where ${key}`;
    out.considered++;
    let reasons: Reason[] = [];
    try {
      await sql`update build_runs set attempts = attempts + 1, decided_at = now() where ${key}`;
      const d = await decide(ctx, b);
      reasons = d.reasons;
      const { package: pkg, version, tarball } = b.record;
      // As planWave() records them: only what the version rule let in. And only what is known: a rule
      // that could not be decided is not a verdict on the package.
      const failed = reasons.find((r) => !r.ok)?.rule;
      if (reasons.some((r) => r.rule === "version-gate" && r.ok) && (d.outcome !== "waiting" || failed === "deps"))
        await recordDecisions(sql, [{ bioc_version: d.bioc_version!, repo: d.repo!, package: pkg!, version: version!,
          origin: b.builder as Origin, propagate: d.outcome === "publish", archs: d.archs, reasons }]);
      if (d.outcome !== "publish") {
        await settle(d.outcome, reasons);
        out[d.outcome]++;
        continue;
      }
      // The reasons first: published is what a publication with its build_id says, from its commit on.
      await settle("waiting", reasons);
      await ingestSource(env.BUCKET, sql, tarball!.sha256, d.source, { package: pkg!, version: version! });
      await publish(sql, { bioc_version: d.bioc_version!, repo: d.repo!, src_sha256: tarball!.sha256, origin: b.builder as Origin,
        build_id: id, bioccheck: d.bioccheck, archs: d.archs, binaries: d.binaries });
      forget();
      out.published.push({ id, bioc_version: d.bioc_version!, repo: d.repo!, package: pkg!, version: version! });
    } catch (e) {
      fail(id, e);
      await settle("waiting", [...reasons, { rule: "registry", ok: false, detail: "an error in the registry; tried again" }])
        .catch((x) => console.error("builds", id, message(x)));
    }
  }

  // The files of what was published now, or by a call that stopped before this.
  const unwritten = await sql`select p.bioc_version, p.repo, jsonb_agg(p.id) as ids from publications p
    join build_runs b on p.build_id = ${BUILD_ID(sql)} where b.outcome is distinct from 'published' group by 1, 2`;
  for (const u of unwritten) {
    try {
      out.written.push(...await (opts.write ?? (async () => []))([[u.bioc_version, u.repo]]));
      await sql`update build_runs b set outcome = 'published', decided_at = p.published_at from publications p
        where p.build_id = ${BUILD_ID(sql)} and p.id in (select jsonb_array_elements(${sql.json(u.ids)})::bigint)`;
    } catch (e) {
      fail(`${u.bioc_version}/${u.repo}`, e);
    }
  }
  return out;
}

// ---------- what is said about it ----------

// What publishBuilds() would decide, were each package assigned to the builder that built it, with
// every rule that can be tried and not only up to the first that fails. Writes nothing. The builds
// named, or the newest stored one of each package after `after`.
export async function preview(env: Bucket, sql: Sql, opts: { ids?: string[]; limit?: number; after?: string; fetch?: typeof fetch }) {
  const limit = opts.limit ?? 10;
  const rows = await (opts.ids
    ? sql`select ${COLS(sql)} from build_runs b where b.status = 'stored' and b.received_at is not null
        and ${BUILD_ID(sql)} in (select jsonb_array_elements_text(${sql.json(opts.ids)})) order by b.run_id, b.run_attempt`
    : sql`select distinct on (b.package) ${COLS(sql)} from build_runs b where b.status = 'stored' and b.received_at is not null
        and b.package > ${opts.after ?? ""} order by b.package, b.run_id desc, b.run_attempt desc limit ${limit}`) as unknown as BuildRow[];
  const builds = [];
  const { ctx } = context(env, sql, await biocVersions(sql), opts.fetch ?? fetch, (_pkg, _v, builder) => builder, true);
  for (const b of rows) {
    const about = { id: idOf(b), builder: b.builder, package: b.record.package, version: b.record.version };
    try {
      const { current, ...d } = await decide(ctx, b), have = new Set(d.binaries.map(slot));
      builds.push({
        ...about, ...d, failed: d.reasons.filter((r) => !r.ok).map((r) => r.rule),
        current: current && { version: current.version, origin: current.origin },
        slots_added: [...have].filter((s) => !current?.slots.includes(s)), slots_lost: (current?.slots ?? []).filter((s) => !have.has(s)),
      });
    } catch (e) {
      builds.push({ ...about, error: message(e) });
    }
  }
  return { assumes: "each package is assigned to the builder of its build", builds,
    next: !opts.ids && rows.length === limit ? rows.at(-1)!.record.package : null };
}

export type Fate = { outcome: Outcome | null; reasons: Reason[]; decided_at: string | null };
// Why a stored build was or was not published, for GET /v1/builds/{id}: what was decided, else (null)
// the rules that need no more than the record, which is where a build of an unassigned package ends.
export async function fateOf(sql: Sql, b: BuildRow & { outcome: Outcome | null; decision: Reason[] | null; decided_at: Date | null }): Promise<Fate> {
  const [p] = await sql`select published_at from publications where build_id = ${idOf(b)}`;
  if (p) return { outcome: "published", reasons: b.decision ?? [], decided_at: p.published_at.toISOString() };
  const { reasons } = claims(b, await biocVersions(sql));
  const still = b.outcome && (b.outcome !== "waiting" || reasons.every((r) => r.ok));
  return still ? { outcome: b.outcome, reasons: b.decision ?? [], decided_at: b.decided_at?.toISOString() ?? null }
    : { outcome: null, reasons, decided_at: null };
}
