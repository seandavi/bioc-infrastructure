import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { crc32, deflateRawSync } from "node:zlib";
import app from "./index.ts";
import { BUILDS_PER_TICK, branchHead, claims, publishBuilds } from "./builds.ts";
import type { BuildRow } from "./builds.ts";
import { OutOfSubrequests } from "./capture.ts";
import { DB_SOCKETS, connect, drop, lost } from "./db.ts";
import { observe } from "./observe.ts";
import { ASSIGNMENTS, BUILDERS, RecordV2, assignedTo } from "./record.ts";
import { materialize } from "./materialize.ts";
import {
  addBinaries, biocVersions, pendingBinaryChecks, publish, putCasObject, putPackageVersion, setBiocVersions, setKnownExternal, syncAssignments,
} from "./store.ts";
import { testDb } from "./testdb.ts";
import { cutProxy, lossLog } from "./testproxy.ts";
import { testBucket } from "./testr2.ts";

const db = await testDb();
const sql = db.sql, tmp = mkdtempSync(join(tmpdir(), "builds-test-"));
const quiet = console.error, realFetch = globalThis.fetch;
console.error = () => {};
after(async () => {
  console.error = quiet;
  globalThis.fetch = realFetch;
  await db.close();
  rmSync(tmp, { recursive: true, force: true });
});
await setBiocVersions(sql, `release_version: "3.24"\ndevel_version: "3.25"\nr_ver_for_bioc_ver:\n  "3.23": "4.6"\n  "3.24": "4.6"\n  "3.25": "4.7"\n`);
const VERSIONS = await biocVersions(sql);

// What bioc-builder-toy really wrote: runs 50965836137 (gesel, devel) and 50958858261 (DNABarcodes,
// RELEASE_3_24, before records had `skip`). The files here are small ones of our own, in the places of the real ones.
type Rec = Record<string, any>;
const real = (name: string): Rec => JSON.parse(readFileSync(new URL(`./fixtures/record-${name}.json`, import.meta.url), "utf8"));
const GESEL = real("gesel"), HEAD = GESEL.source.commit as string;
const toy = BUILDERS[0];

// ---------- packages ----------

const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
let n = 0;
function tgz(files: Record<string, string>): Buffer {
  const d = join(tmp, String(n++));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(d, dirname(path)), { recursive: true });
    writeFileSync(join(d, path), text);
  }
  return execFileSync("tar", ["-czf", "-", "--owner=0", "--group=0", "-C", d, ...new Set(Object.keys(files).map((p) => p.split("/")[0]))]);
}
// `o`: what a hostile one gets wrong.
type Zip = { mode?: Record<string, number>; local?: Record<string, string>; crc?: number; count?: number; comment?: string; short?: boolean };
function zip(files: Record<string, string> | [string, string][], o: Zip = {}): Buffer {
  const parts: Buffer[] = [], central: Buffer[] = [], list = Array.isArray(files) ? files : Object.entries(files);
  let at = 0;
  for (const [name, text] of list) {
    const data = deflateRawSync(text), inner = o.local?.[name] ?? name, crc = o.crc ?? crc32(text);
    const local = Buffer.alloc(30 + inner.length), dir = Buffer.alloc(46 + name.length);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(8, 8); local.writeUInt32LE(crc, 14); local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(text.length, 22); local.writeUInt16LE(inner.length, 26); local.write(inner, 30);
    dir.writeUInt32LE(0x02014b50, 0); dir.writeUInt16LE(8, 10); dir.writeUInt32LE(crc, 16); dir.writeUInt32LE(data.length, 20); dir.writeUInt32LE(text.length, 24);
    dir.writeUInt16LE(name.length, 28); dir.writeUInt32LE(((o.mode?.[name] ?? 0o100644) << 16) >>> 0, 38); dir.writeUInt32LE(at, 42); dir.write(name, 46);
    parts.push(local, data); central.push(dir); at += local.length + data.length;
  }
  if (o.short) central.at(-1)!.writeUInt32LE(0, 0);
  const end = Buffer.alloc(22), size = central.reduce((s, c) => s + c.length, 0), n = o.count ?? list.length;
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(n, 8); end.writeUInt16LE(n, 10); end.writeUInt32LE(size, 12); end.writeUInt32LE(at, 16);
  end.writeUInt16LE(o.comment?.length ?? 0, 20);
  return Buffer.concat([...parts, ...central, end, Buffer.from(o.comment ?? "")]);
}
const PLATFORMS: Record<string, string> = {
  "linux x86_64": "x86_64-pc-linux-gnu", "linux arm64": "aarch64-unknown-linux-gnu", "windows x86_64": "x86_64-w64-mingw32",
  "windows arm64": "aarch64-w64-mingw32", "macos x86_64": "x86_64-apple-darwin20", "macos arm64": "aarch64-apple-darwin23",
};
const built = (pkg: string, version: string, r: string, os: string, platform: string, more: Record<string, string> = platform ? { "libs/x.so": "x" } : {}) => {
  const files = Object.fromEntries(Object.entries({ "R/x": "x", "Meta/package.rds": "x", ...more,
    DESCRIPTION: `Package: ${pkg}\nVersion: ${version}\nBuilt: R ${r}; ${platform}; 2026-12-22 02:57:07 UTC; ${os === "windows" ? "windows" : "unix"}\n` })
    .map(([k, v]) => [`${pkg}/${k}`, v]));
  return os === "windows" ? zip(files) : tgz(files);
};

// ---------- a registry with one push in it ----------

let store = testBucket();
let heads: Record<string, string> = {}, gitDown = false, asked: string[] = [], onAsk: (nth: number) => void = () => {};
const git = (async (u: string) => {
  const m = /^https:\/\/git\.bioconductor\.org\/packages\/([^/]+)\/info\/refs\?service=git-upload-pack$/.exec(u);
  assert.ok(m, `only git is asked: ${u}`);
  asked.push(m[1]);
  onAsk(asked.length);
  if (gitDown) throw new Error("connect ETIMEDOUT");
  const line = (s: string) => (s.length + 5).toString(16).padStart(4, "0") + s + "\n";
  const refs = Object.entries(heads).filter(([k]) => k.startsWith(`${m[1]}/`)).map(([k, c]) => `${c} refs/heads/${k.split("/")[1]}`);
  return new Response(refs.length ? `${line("# service=git-upload-pack")}0000${refs.map((r, i) => line(i ? r : `${r}\0side-band agent=git/2.33.0`)).join("")}0000`
    : `${line("# service=git-upload-pack")}0000${line("ERR FATAL: DENIED by fallthru")}`);
}) as unknown as typeof fetch;

// The real record as another package's, version's or commit's, with files that are what it says. `edit`
// has the last word.
const SAID = "Title: T\nDescription: D.\nLicense: MIT\nAuthor: A\nMaintainer: A <a@b.c>\n";
type O = { pkg?: string; version?: string; commit?: string; from?: Rec; desc?: string; source?: Buffer; files?: Record<string, Buffer>; trust?: string; reasons?: string[]; attempt?: number; edit?: (r: Rec) => void };
async function build(run: number, o: O = {}): Promise<Rec> {
  const from = o.from ?? GESEL, pkg = o.pkg ?? from.package, version = o.version ?? from.version;
  const rec: Rec = JSON.parse(JSON.stringify(from).replaceAll(from.package, pkg).replaceAll(from.version, version));
  rec.skip = "";
  Object.assign(rec.builder, { run_id: run, run_attempt: o.attempt ?? 1 });
  if (o.commit) rec.source.commit = o.commit;
  const put = async (f: Rec, bytes: Buffer) => {
    Object.assign(f, { sha256: sha(bytes), size_bytes: bytes.length });
    await store.bucket.put(`cas/${f.sha256}`, bytes, { sha256: f.sha256 });
    await putCasObject(sql, { sha256: f.sha256, size_bytes: bytes.length });
  };
  await put(rec.tarball, o.source ?? tgz({
    [`${pkg}/DESCRIPTION`]: `Package: ${pkg}\nVersion: ${version}\n${SAID}NeedsCompilation: yes\n${o.desc ?? ""}`
      + `git_last_commit: ${rec.source.commit.slice(0, 7)}\ngit_last_commit_date: 2026-12-14\n`,
    [`${pkg}/inst/doc/b.Rmd`]: "---\nvignette: >\n  %\\VignetteIndexEntry{All of {it}}\n---\n", [`${pkg}/inst/doc/b.html`]: "<html>", [`${pkg}/inst/doc/a.Rmd`]: "no entry",
    [`${pkg}/NEWS.md`]: `run ${run}`,
  }));
  for (const b of rec.binaries) {
    const [, os, arch] = /^(\w+?)-.*-(x86_64|arm64)$/.exec(b.config)!;
    await put(b, o.files?.[b.config] ?? built(pkg, version, b.r_version, os === "docker" ? "linux" : os, PLATFORMS[`${os === "docker" ? "linux" : os} ${arch}`]));
    b.source_sha256 = rec.tarball.sha256;
  }
  o.edit?.(rec);
  RecordV2.parse(rec);
  await sql`insert into build_runs (gh_repo, run_id, run_attempt, builder, status, trust, reasons, package, version, record, received_at, stored_at)
    values (${toy.gh_repo}, ${run}, ${o.attempt ?? 1}, ${toy.id}, 'stored', ${o.trust ?? "publish"}, ${sql.json(o.reasons ?? [])},
      ${rec.package}, ${rec.version}, ${sql.json(rec)}, now(), now())`;
  return rec;
}

const env = () => ({ HYPERDRIVE: { connectionString: db.url }, BUCKET: store.bucket, MAINT_KEY: "k" });
const written: string[][] = [];
// A tick: the cron takes the list over first (admin.test.ts).
const step = async (o: { limit?: number; bucket?: R2Bucket; write?: (r: [string, string][]) => Promise<string[]> } = {}) => {
  await syncAssignments(sql);
  return publishBuilds({ BUCKET: o.bucket ?? store.bucket }, sql, { limit: o.limit, fetch: git, write: o.write ?? (async (r) => { written.push(...r); return []; }) });
};
const files = (r: [string, string][]) => Promise.all(r.map(([v, repo]) => materialize(store.bucket, sql, v, repo))).then((x) => x.flat());
const get = async (path: string, init: RequestInit = {}) => {
  const res = await app.request(path, init, env());
  return { status: res.status, body: await res.json() as any };
};
// GET /v1/builds/{id}: the outcome and the rules that failed.
async function fate(run: number, attempt = 1): Promise<[string | null, string[]]> {
  const { publication: p } = (await get(`/v1/builds/${run}-${attempt}`)).body;
  return [p.outcome, p.reasons.filter((r: any) => !r.ok).map((r: any) => r.rule)];
}
const why = async (run: number, rule: string) =>
  (await get(`/v1/builds/${run}-1`)).body.publication.reasons.find((r: any) => r.rule === rule)?.detail as string;
const current = async () => (await sql`select package, version, origin, bioc_version, build_id from publications
  where superseded_at is null order by 1, 4`).map((r) => ({ ...r }));
const assign = (pkg: string, bioc_version = "3.25") => ASSIGNMENTS.push({ package: pkg, bioc_version, builder: toy.id });
async function published(pkg: string, version: string, o: { bioc_version?: string; origin?: "r-universe" | "bioconductor"; desc?: Record<string, string> } = {}) {
  const s = sha(Buffer.from(`${pkg} ${version}`));
  await putCasObject(sql, { sha256: s, size_bytes: 1 });
  await putPackageVersion(sql, { src_sha256: s, package: pkg, version, description: { Package: pkg, Version: version, License: "MIT", ...o.desc } });
  await publish(sql, { bioc_version: o.bioc_version ?? "3.25", repo: "bioc", src_sha256: s, origin: o.origin ?? "r-universe", archs: ["linux"],
    binaries: ["4.6", "4.7"].map((r_minor) => ({ os: "win", r_minor, arch: "x86_64", filename: `${pkg}_${version}.zip`, sha256: s })) });
}

beforeEach(async () => {
  store = testBucket();
  await sql`truncate cas_objects, build_runs, gate_decisions, observations, jobs, job_runs, known_external_deps, assignments, pointer_sync cascade`;
  BUILDERS[0] = { ...toy, trust: "publish" };
  ASSIGNMENTS.length = 0;
  heads = { "gesel/devel": HEAD, "gesel/RELEASE_3_24": "b".repeat(40) };
  gitDown = false;
  asked = [];
  onAsk = () => {};
  written.length = 0;
});

// ---------- the lists ----------

const shipped = JSON.stringify(ASSIGNMENTS);
test("nothing is assigned yet and bioc-builder-toy only reports; every assignment is one, to a builder there is", () => {
  assert.deepEqual([shipped, toy.trust], ["[]", "report"]);
  const list = JSON.parse(shipped) as typeof ASSIGNMENTS;
  assert.equal(new Set(list.map((a) => `${a.package} ${a.bioc_version}`)).size, list.length);
  for (const a of list) assert.ok(BUILDERS.some((b) => b.id === a.builder), a.builder);
  assign("gesel");
  assert.deepEqual([assignedTo("gesel", "3.25"), assignedTo("gesel", "3.24"), assignedTo("limma", "3.25")], [toy.id, undefined, undefined]);
});

// ---------- the record alone ----------

const row = (record: Rec, o: Partial<BuildRow> = {}): BuildRow => ({ gh_repo: toy.gh_repo, run_id: record.builder.run_id,
  run_attempt: 1, builder: toy.id, trust: "publish", reasons: [], record: record as RecordV2, ...o });
const all = () => toy.id;
const failing = (b: BuildRow) => claims(b, VERSIONS, all).reasons.filter((r) => !r.ok);

test("claims: a real record passes; one from before the builder wrote `skip` lacks only that", () => {
  assert.deepEqual([GESEL.skip, failing(row(GESEL))], [null, []]);
  const before = real("DNABarcodes");
  assert.deepEqual(failing(row(before)).map((r) => [r.rule, r.detail]),
    [["skip", "the record does not say: the builder must add `skip`, as the run was given it, empty for none"]]);
  assert.deepEqual(failing(row({ ...before, skip: "" })), []);
  assert.equal(claims(row(before), VERSIONS, all).version?.bioc_version, "3.24");
});

test("claims: each rule, by what the record says and by what it leaves out", () => {
  const ok: Rec = { ...GESEL, skip: "" }, src = GESEL.source;
  const omit = (o: Rec, k: string) => Object.fromEntries(Object.entries(o).filter(([x]) => x !== k));
  const jobs = (config: string, o: Rec | null, from = ok): Rec => ({ ...from, jobs: from.jobs.flatMap((j: Rec) => (j.config !== config ? [j] : o ? [{ ...j, ...o }] : [])) });
  const LX = "linux-devel-x86_64", WIN = "windows-devel-x86_64", release: Rec = { ...real("DNABarcodes"), skip: "" };
  const cases: [string, Rec, Partial<BuildRow>, RegExp][] = [
    ["attempt", ok, { run_attempt: 2 }, /only a fresh run/],
    ["inherited", { ...ok, binaries: [{ ...ok.binaries[0], inherited: true }] }, {}, /earlier attempt/],
    ["inherited", { ...ok, jobs: [{ ...ok.jobs[0], inherited: true }] }, {}, /earlier attempt/],
    ["inherited", { ...ok, tarball: omit(ok.tarball, "inherited") }, {}, /must add `inherited`/],
    ["skip", { ...ok, skip: "macos docker" }, {}, /^built with a `skip`$/],
    ["skip", omit(ok, "skip"), {}, /must add `skip`/],
    ["subdir", { ...ok, source: { ...src, subdir: "pkg" } }, {}, /^built with a `subdir`$/],
    ["subdir", { ...ok, source: omit(src, "subdir") }, {}, /must add `subdir`/],
    ["universe", { ...ok, universe: "bioc-release" }, {}, /not from bioc,/],
    ["universe", omit(ok, "universe"), {}, /must add `universe`/],
    ["branch", { ...ok, source: { ...src, branch: "RELEASE_3_23" } }, {}, /RELEASE_3_23 is not/],
    ["branch", { ...ok, source: { ...src, branch: "RELEASE_9_99" } }, {}, /RELEASE_9_99 is not/],
    ["branch", { ...ok, source: { ...src, branch: "HEAD" } }, {}, /^the record's branch/],
    ["builder", ok, { trust: "report" }, /while its builds were reports/],
    ["builder", ok, { builder: "bioc-other" }, /not an allowlisted/],
    ["source", ok, { trust: "report", reasons: ["elsewhere"] }, /^elsewhere$/],
    // A job every build has: missing, silent, unknown or contradicting itself is not a pass.
    ["evidence", jobs(WIN, null), {}, /^windows-devel-x86_64: the record has no job for it$/],
    ["evidence", { ...ok, jobs: [] }, {}, /^source: .*no job.*; linux-devel-x86_64: .*; windows-devel-x86_64: .*no job/],
    ["evidence", { ...ok, jobs: [...ok.jobs, ok.jobs.find((j: Rec) => j.config === LX)] }, {}, /^linux-devel-x86_64: .*more than one/],
    ["evidence", jobs(LX, { verdict: null }), {}, /no verdict/],
    ["evidence", jobs(LX, { verdict: "FINE" }), {}, /no verdict/],
    ["evidence", jobs(LX, { r_version: null }), {}, /does not say its R version/],
    ["evidence", jobs(WIN, { r_version: null, verdict: "FAIL" }), {}, /does not say its R version/],
    ["evidence", jobs(LX, { r_version: "4.6.2" }), {}, /ran R 4\.6\.2, not 4\.7/],
    ["evidence", jobs(LX, { conclusion: "failure" }), {}, /says OK, but ended with failure/],
    ["evidence", jobs(LX, { conclusion: null }), {}, /says OK, but ended with no conclusion/],
    ["evidence", jobs("source", { verdict: "ERROR", conclusion: "failure" }), {}, /^source: its job failed$/],
    ["evidence", jobs("macos-release-arm64", null, release), {}, /^macos-release-arm64: .*no job/],
  ];
  for (const [rule, rec, o, detail] of cases) {
    const f = failing(row(rec, o));
    assert.equal(f[0]?.rule, rule);
    assert.match(f[0].detail!, detail);
  }
  // A job that failed is evidence, for the gate; so is a build that did. An arm64 one is not needed.
  for (const rec of [jobs(LX, { verdict: "ERROR", conclusion: "failure" }), jobs("linux-devel-arm64", null), jobs("windows-devel-arm64", { verdict: null }),
    { ...ok, status: "failed:source", jobs: [] }]) assert.deepEqual(failing(row(rec)), []);
  // Reasons are public, a record's free text is not.
  const secret = failing(row({ ...jobs(LX, { verdict: "hunter2" }), skip: "hunter2", universe: "hunter2", source: { ...src, branch: "hunter2", subdir: "hunter2" } }));
  assert.doesNotMatch(JSON.stringify(secret), /hunter2/);
  assert.doesNotMatch(JSON.stringify([failing(row(jobs(LX, { conclusion: "hunter 2" }))), failing(row(jobs(LX, { r_version: "hunter2" })))]), /hunter/);
});

test("branchHead: from git's list of refs, whole or not at all", async () => {
  assert.equal(await branchHead("gesel", "devel", git), HEAD);
  await assert.rejects(branchHead("gesel", "RELEASE_3_2", git), /no branch/, "not a prefix of RELEASE_3_24");
  await assert.rejects(branchHead("nosuch", "devel", git), /whole list/);
  const say = (body: string, status = 200) => (async () => new Response(body, { status })) as unknown as typeof fetch;
  await assert.rejects(branchHead("gesel", "devel", say(`003e${HEAD} refs/heads/devel\n`)), /whole list/, "cut short");
  await assert.rejects(branchHead("gesel", "devel", say("", 503)), /HTTP 503/);
});

// ---------- publishing ----------

// The rules that leave out the Linux binaries of every pushed build of gesel, for now.
const LINUX = GESEL.binaries.map((b: Rec) => `binary/${b.config}`).filter((c: string) => c.startsWith("binary/linux-"));

test("no Linux binary of a pushed build is served, or handed to the load check it would share with other packages", async () => {
  assign("gesel");
  await build(1, { files: { "linux-devel-arm64": built("gesel", "1.1.1", "4.7.0", "linux", "") } });
  await step({ write: files });
  assert.equal(LINUX.length, 2);
  for (const rule of LINUX) assert.match(await why(1, rule), /^left out: no pushed build's Linux binary is published until the load check/);
  assert.equal((await sql`select count(*)::int as n from published_artifacts where os = 'linux'`)[0].n, 0);
  for (const arch of ["x86_64", "arm64"])
    assert.deepEqual([...await pendingBinaryChecks(sql, { bioc_version: "3.25", r_minor: "4.7", arch, distro: "resolute", image: "i" })], []);
  assert.deepEqual([...store.objects.keys()].filter((k) => k.includes("/bin/linux/")), []);
  for (const arch of ["x86_64", "aarch64"])
    assert.equal((await app.request(`/packages/3.25/bioc/bin/linux/resolute-${arch}/4.7/src/contrib/gesel_1.1.1.tar.gz`, {}, env())).status, 404);
  assert.equal((await app.request("/packages/3.25/bioc/src/contrib/gesel_1.1.1.tar.gz", {}, env())).status, 200);
});

test("a build of an assigned package is published, with what the registry read itself", async () => {
  assign("gesel");
  const rec = await build(1);
  const r = await step({ write: files });
  assert.deepEqual([r.considered, r.failed, r.published], [1, [], [{ id: "1-1", bioc_version: "3.25", repo: "bioc", package: "gesel", version: "1.1.1" }]]);
  assert.deepEqual(await current(), [{ package: "gesel", version: "1.1.1", origin: toy.id, bioc_version: "3.25", build_id: "1-1" }]);

  const [pv] = await sql`select git_url, git_branch, git_commit, git_commit_at, meta from package_versions`;
  assert.deepEqual({ ...pv }, { git_url: "https://git.bioconductor.org/packages/gesel", git_branch: "devel", git_commit: HEAD,
    git_commit_at: new Date("2026-12-14"), meta: { vignettes: [{ filename: "b.html", title: "All of {it}" }],
      buildurl: "https://github.com/seandavi/bioc-builder-toy/actions/runs/1/attempts/1" } });
  assert.ok(store.objects.has(`docs/${rec.tarball.sha256}/inst/doc/b.html`));

  // r-universe's slots and file names for this R line.
  const { body } = await get("/api/v1/packages/3.25/gesel");
  assert.equal(body.current.build_id, "1-1");
  assert.equal(body.history[0].build_id, "1-1");
  assert.equal(body.checks.published.build_id, "1-1");
  const of = (config: string) => rec.binaries.find((b: Rec) => b.config === config).sha256;
  assert.deepEqual(body.current.binaries.map((b: any) => [b.os, b.r_minor, b.arch, b.distro, b.filename, b.sha256, b.check]), [
    ["win", "4.7", "arm64", "", "gesel_1.1.1.zip", of("windows-devel-arm64"), "OK"],
    ["win", "4.7", "x86_64", "", "gesel_1.1.1.zip", of("windows-devel-x86_64"), "OK"],
  ]);
  assert.match(await (await store.bucket.get("packages/3.25/bioc/bin/windows/contrib/4.7/PACKAGES"))!.text(), /Package: gesel/);
  assert.equal(store.objects.get("pkg/3.25/bioc/src/contrib/gesel_1.1.1.tar.gz")?.customMetadata.origin, toy.id);

  assert.deepEqual(await fate(1), ["published", LINUX]);
  const [d] = body.decisions;
  assert.ok(d.reasons.every((x: any) => x.ok), "the gate's decision is about the build, not a binary of it");
  assert.deepEqual([d.origin, d.propagate, d.archs, d.reasons[0].detail], [toy.id, true, ["linux", "win"], "build 1-1 of bioc-builder-toy"]);
  assert.deepEqual([(await step()).considered, (await sql`select count(*)::int as n from publications`)[0].n], [0, 1], "done with");
});

const slots = async () => (await sql`select os, arch, r_minor, distro, "check" from published_artifacts order by 1, 2`).map((x) => Object.values(x).join("|"));

test("each binary goes by its own job's verdict; one without compiled code is for every architecture whose job passed", async () => {
  assign("DNABarcodes", "3.24");
  const from = real("DNABarcodes");
  const run = async (version: string, noarch: boolean, bad: Record<string, Rec>) => {
    const commit = sha(Buffer.from(version)).slice(0, 40);
    heads["DNABarcodes/RELEASE_3_24"] = commit;
    const win = built("DNABarcodes", version, "4.6.2", "windows", "");
    await build(Number(version.split(".")[2]), { from, version, commit, files: noarch ? { "windows-release-x86_64": win, "windows-release-arm64": win } : {},
      edit: (r) => { for (const [c, o] of Object.entries(bad)) Object.assign(r.jobs.find((j: Rec) => j.config === c), o); } });
    await sql`truncate publications cascade`;
    assert.equal((await step()).published.length, 1, version);
    return slots();
  };
  const FAILED = { verdict: "ERROR", conclusion: "failure" }, mac = ["mac|arm64|4.6||OK", "mac|x86_64|4.6||OK"];
  assert.deepEqual(await run("1.44.1", false, {}), [...mac, "win|arm64|4.6||OK", "win|x86_64|4.6||OK"]);
  assert.deepEqual(await run("1.44.2", true, {}), [...mac, "win||4.6||OK"]);
  assert.deepEqual(await run("1.44.3", false, { "windows-release-arm64": FAILED, "macos-release-x86_64": { verdict: null } }), [mac[0], "win|x86_64|4.6||OK"]);
  assert.match(await why(3, "binary/windows-release-arm64"), /^left out: its job's verdict is ERROR$/);
  assert.match(await why(3, "binary/macos-release-x86_64"), /^left out: its job gives no verdict/);
  assert.deepEqual(await run("1.44.4", true, { "windows-release-arm64": FAILED }), [...mac, "win|x86_64|4.6||OK"], "not for the architecture it failed on");
  assert.deepEqual(await run("1.44.5", false, { "windows-release-x86_64": FAILED }), [...mac, "win|arm64|4.6||OK"]);
  assert.deepEqual((await sql`select to_jsonb(archs) as a from publications`)[0].a, ["linux", "mac"], "the family is x86_64's");
});

test("not assigned, assigned in another version, or by a builder that only reports: nothing is looked at, and GET says why", async () => {
  await build(1);
  const nothing = async (rules: string[]) => {
    const r = await step();
    assert.deepEqual([r.considered, asked, await current(), await fate(1)], [0, [], [], [null, rules]]);
    assert.equal((await sql`select count(*)::int as n from package_versions`)[0].n, 0);
  };
  await nothing(["assignment"]);
  assign("gesel", "3.24");
  await nothing(["assignment"]);
  assign("gesel");
  BUILDERS[0] = { ...toy };
  await nothing(["builder"]);
  assert.match(await why(1, "builder"), /whose builds are reports/);
  // The lists allow it again: no other step.
  BUILDERS[0] = { ...toy, trust: "publish" };
  assert.deepEqual(await fate(1), [null, []]);
  assert.equal((await step()).published.length, 1);
});

test("a build received while its builder only reported stays a report", async () => {
  assign("gesel");
  await build(1, { trust: "report" });
  assert.equal((await step()).rejected, 1);
  assert.deepEqual(await fate(1), ["rejected", ["builder"]]);
});

test("a devel commit labeled RELEASE_3_24 is not that branch's head", async () => {
  assign("gesel", "3.24");
  await build(1, { edit: (r) => { r.source.branch = "RELEASE_3_24"; r.universe = "bioc-release"; for (const j of r.jobs) j.r_version = "4.6.2"; } });
  assert.equal((await step()).superseded, 1);
  assert.deepEqual(await fate(1), ["superseded", ["commit"]]);
  assert.match(await why(1, "commit"), /^RELEASE_3_24 is at b{40}, and this is a build of d897/);
  assert.deepEqual(await current(), []);
});

test("an older commit is superseded; with git down everything waits, and is published when it is back", async () => {
  assign("gesel");
  await build(1, { commit: "a".repeat(40) });
  await build(2);
  gitDown = true;
  assert.equal((await step()).waiting, 2);
  assert.deepEqual(await fate(2), ["waiting", ["commit"]]);
  assert.doesNotMatch(await why(2, "commit"), /ETIMEDOUT/);
  assert.equal((await sql`select count(*)::int as n from gate_decisions`)[0].n, 0, "no verdict on the package");
  gitDown = false;
  const r = await step();
  assert.deepEqual([r.superseded, r.published.map((p) => p.id)], [1, ["2-1"]]);
  assert.equal((await step()).considered, 0);
});

test("of two builds of a commit the newest counts, even failed; one that is not eligible does not", async () => {
  assign("gesel");
  await build(1);
  await build(2, { edit: (r) => { for (const j of r.jobs) if (j.config !== "source") j.verdict = "ERROR"; } });
  await build(3, { edit: (r) => { r.skip = "windows"; } });
  const r = await step();
  assert.deepEqual([r.superseded, r.rejected, r.published], [1, 2, []]);
  assert.deepEqual([await fate(1), await fate(2), await fate(3)],
    [["superseded", ["newest"]], ["rejected", ["families"]], ["rejected", ["skip"]]]);
});

test("a tarball of another package, or of another version, is refused and leaves nothing behind", async () => {
  assign("gesel");
  await build(1, { source: tgz({ "limma/DESCRIPTION": `Package: limma\nVersion: 1.1.1\n${SAID}`, "limma/NEWS": "x" }) });
  assert.equal((await step()).rejected, 1);
  assert.deepEqual(await fate(1), ["rejected", ["source-tarball"]]);
  assert.match(await why(1, "source-tarball"), /limma 1\.1\.1, not gesel 1\.1\.1/);
  await build(2, { source: tgz({ "gesel/DESCRIPTION": `Package: gesel\nVersion: 9.9.9\n${SAID}` }) });
  await build(3, { source: Buffer.from("not a tarball") });
  assert.equal((await step()).rejected, 1);
  assert.equal((await sql`select count(*)::int as n from package_versions`)[0].n, 0);
  assert.deepEqual([...store.objects.keys()].filter((k) => k.startsWith("docs/")), []);
});

test("a source that serving needs more of, or that is not plainly one package, is refused and leaves nothing behind", async () => {
  assign("gesel");
  const D = `Package: gesel\nVersion: 1.1.1\n${SAID}NeedsCompilation: no\n`;
  const link = join(tmp, "link", "gesel");
  mkdirSync(link, { recursive: true });
  writeFileSync(join(link, "DESCRIPTION"), D);
  symlinkSync("/etc/passwd", join(link, "NEWS"));
  const cases: [Buffer, RegExp][] = [
    [tgz({ "gesel/DESCRIPTION": "Package: gesel\nVersion: 1.1.1\n" }), /has no Title, Description, License, Author, Maintainer, NeedsCompilation$/],
    [tgz({ "gesel/DESCRIPTION": D.replace("Title: T", "Title:") }), /has no Title$/],
    [tgz({ "gesel/DESCRIPTION": D, "limma/DESCRIPTION": D }), /outside gesel/],
    [execFileSync("tar", ["-czf", "-", "-C", dirname(link), "gesel"]), /NEWS" is a link/],
    [tgz({ "gesel/DESCRIPTION": D, ...Object.fromEntries(Array.from({ length: 501 }, (_, i) => [`gesel/inst/doc/${i}.R`, "x"])) }), /over 500 documents/],
  ];
  for (const [i, [source, detail]] of cases.entries()) {
    await sql`delete from build_runs`;
    await build(i + 1, { source });
    assert.equal((await step()).rejected, 1, String(detail));
    assert.match(await why(i + 1, "source-tarball"), detail);
  }
  assert.equal((await sql`select count(*)::int as n from package_versions`)[0].n, 0);
  assert.deepEqual([...store.objects.keys()].filter((k) => k.startsWith("docs/")), []);
});

test("a binary that is not what the record says is left out, with the reason; the rest is published", async () => {
  const lx = "linux-devel-x86_64", win = "windows-devel-x86_64", bin = (r: Rec, c: string) => r.binaries.find((b: Rec) => b.config === c);
  const D = (extra: string) => `Package: gesel\nVersion: 1.1.1\n${extra}`, META = { "gesel/Meta/package.rds": "x" };
  const BUILT = D("Built: R 4.7.0; x86_64-w64-mingw32; 2026-12-22 02:55:52 UTC; windows\n");
  const good: [string, string][] = [["gesel/DESCRIPTION", BUILT], ["gesel/Meta/package.rds", "x"], ["gesel/libs/x64/x.dll", "x"]];
  const NOARCH = D("Built: R 4.7.0; ; 2026-12-22 02:55:52 UTC; windows\n");
  const cases: [string, O, RegExp][] = [
    [lx, { files: { [lx]: built("limma", "1.1.1", "4.7.0", "linux", PLATFORMS["linux x86_64"]) } }, /holds limma 1\.1\.1/],
    [lx, { files: { [lx]: built("gesel", "1.1.0", "4.7.0", "linux", PLATFORMS["linux x86_64"]) } }, /holds gesel 1\.1\.0/],
    [lx, { files: { [lx]: built("gesel", "1.1.1", "4.7.0", "linux", PLATFORMS["linux arm64"]) } }, /built for aarch64-unknown-linux-gnu, not linux x86_64/],
    [lx, { files: { [lx]: built("gesel", "1.1.1", "4.7.0", "macos", PLATFORMS["macos x86_64"]) } }, /apple/],
    [lx, { files: { [lx]: built("gesel", "1.1.1", "4.6.2", "linux", PLATFORMS["linux x86_64"]) } }, /R 4\.6, not 4\.7/],
    [lx, { files: { [lx]: built("gesel", "1.1.1", "4.7.0", "linux", "", { "libs/x.so": "x" }) } }, /compiled code in libs/],
    [lx, { files: { [lx]: tgz({ "gesel/DESCRIPTION": D("License: MIT\n"), ...META }) } }, /not a built package: no Built/],
    [lx, { files: { [lx]: tgz({ "gesel/DESCRIPTION": D("Built: R 4.7.0; ; ; unix\n"), "gesel/R/x": "x" }) } }, /no Meta\/package\.rds/],
    [lx, { files: { [lx]: tgz({ "gesel/DESCRIPTION": D("Built: R 4.7.0; x86_64-pc-linux-gnu; ; unix\n"), "limma/DESCRIPTION": "x" }) } }, /outside gesel/],
    [lx, { edit: (r) => { bin(r, lx).source_sha256 = "0".repeat(64); } }, /built from this source package/],
    [lx, { edit: (r) => { bin(r, lx).distro = "noble"; } }, /not built on resolute/],
    [win, { edit: (r) => { r.binaries.push({ ...bin(r, win), artifact: "again" }); } }, /more than one file/],
    [win, { files: { [win]: built("gesel", "1.1.1", "4.7.0", "windows", PLATFORMS["windows arm64"]) } }, /not windows x86_64/],
    [win, { files: { [win]: built("limma", "1.1.1", "4.7.0", "windows", PLATFORMS["windows x86_64"]) } }, /outside gesel/],
    [win, { files: { [win]: zip([...good, ["limma/DESCRIPTION", "x"]]) } }, /"limma\/DESCRIPTION" is outside gesel/],
    [win, { files: { [win]: zip([...good, ["gesel/../limma/x", "x"]]) } }, /outside gesel/],
    [win, { files: { [win]: zip([...good, ["gesel/R\\x", "x"]]) } }, /not a plain path/],
    [win, { files: { [win]: zip([...good, ["gesel/DESCRIPTION", D("Built: R 4.7.0; ; ; windows\n")]]) } }, /holds "gesel\/DESCRIPTION" twice/],
    [win, { files: { [win]: zip([...good, ["gesel/meta/PACKAGE.rds", "x"]]) } }, /twice/],
    [win, { files: { [win]: zip([["gesel/R/x", "x"]]) } }, /has no gesel\/DESCRIPTION/],
    [win, { files: { [win]: zip([good[0]]) } }, /no Meta\/package\.rds/],
    [win, { files: { [win]: zip([["gesel/DESCRIPTION", NOARCH], good[1], good[2]]) } }, /compiled code in libs/],
    [win, { files: { [win]: zip([["gesel/DESCRIPTION", BUILT + "X: ".padEnd(50_000_000, "x")]]) } }, /too large/],
    [win, { files: { [win]: zip(good, { mode: { "gesel/libs/x64/x.dll": 0o120777 } }) } }, /x\.dll" is a link/],
    [win, { files: { [win]: zip(good, { local: { "gesel/DESCRIPTION": "limma/DESCRIPTION" } }) } }, /DESCRIPTION is not as its directory says/],
    [win, { files: { [win]: zip(good, { crc: 7 }) } }, /DESCRIPTION is not as its directory says/],
    [win, { files: { [win]: zip(good, { short: true }) } }, /cut short/],
    [win, { files: { [win]: zip(good, { count: 2 }) } }, /cut short/],
    [win, { files: { [win]: zip(good, { comment: "PK" }) } }, /does not end as one does/],
    [win, { files: { [win]: tgz({ "gesel/DESCRIPTION": BUILT }) } }, /not a zip/],
    [win, { files: { [win]: Buffer.from("PK") } }, /not a zip/],
  ];
  assign("gesel");
  for (const [i, [config, o, detail]] of cases.entries()) {
    const run = 100 + i;
    await sql`truncate build_runs, publications cascade`;
    await build(run, o);
    const r = await step();
    assert.deepEqual([r.published.length, r.failed], [1, []], String(detail));
    const [outcome, not] = await fate(run);
    assert.deepEqual([outcome, [...new Set(not)]], ["published", GESEL.binaries.map((b: Rec) => `binary/${b.config}`)
      .filter((x: string) => LINUX.includes(x) || x === `binary/${config}`)], String(detail));
    assert.match(await why(run, `binary/${config}`), detail);
    assert.equal((await slots()).includes("win|x86_64|4.7||OK"), config !== win, String(detail));
  }
  // docker-* is evidence, whatever it holds.
  await sql`truncate build_runs, publications cascade`;
  await build(200, { files: { "docker-devel-x86_64": Buffer.from("junk") } });
  assert.equal((await step()).published.length, 1);
  assert.equal((await slots()).length, 2);
});

test("a zip with a long directory is read whole", async () => {
  assign("gesel");
  const many = Object.fromEntries(Array.from({ length: 2000 }, (_, i) => [`help/${"x".repeat(40)}${i}`, ""]));
  await build(1, { files: { "windows-devel-x86_64": built("gesel", "1.1.1", "4.7.0", "windows", PLATFORMS["windows x86_64"], many) } });
  assert.equal((await step()).published.length, 1);
  assert.deepEqual(await slots(), ["win|arm64|4.7||OK", "win|x86_64|4.7||OK"]);
});

test("attempt 2 is never published", async () => {
  assign("gesel");
  await build(1, { attempt: 2 });
  assert.equal((await step()).rejected, 1);
  assert.deepEqual(await fate(1, 2), ["rejected", ["attempt"]]);
});

test("a seed is not replaced at its own version by a pushed build, in the gate or at the write", async () => {
  assign("gesel");
  await published("gesel", "1.1.1", { origin: "bioconductor" });
  const rec = await build(1);
  assert.equal((await step()).rejected, 1);
  assert.deepEqual(await fate(1), ["rejected", ["version-gate"]]);
  await putPackageVersion(sql, { src_sha256: rec.tarball.sha256, package: "gesel", version: "1.1.1", description: { Package: "gesel", Version: "1.1.1", License: "MIT" } });
  const p = { bioc_version: "3.25", repo: "bioc", src_sha256: rec.tarball.sha256, archs: [] };
  await assert.rejects(publish(sql, { ...p, origin: toy.id, build_id: "1-1" }), /version-gate/);
  await sql`delete from assignments`;
  assert.equal((await publish(sql, { ...p, origin: "r-universe" })).changed, true, "r-universe's still does");
});

test("the version rule is every producer's: a version r-universe published is not published again, and stays", async () => {
  assign("gesel");
  await published("gesel", "1.1.1");
  await build(1);
  assert.equal((await step()).rejected, 1);
  assert.deepEqual(await fate(1), ["rejected", ["version-gate"]]);
  assert.deepEqual((await current()).map((p) => [p.version, p.origin]), [["1.1.1", "r-universe"]]);
  assert.equal((await sql`select count(*)::int as n from gate_decisions`)[0].n, 0, "as for r-universe's, not a new verdict");
  heads["gesel/devel"] = "c".repeat(40);
  await build(2, { version: "1.1.2", commit: "c".repeat(40) });
  await step();
  assert.deepEqual((await current()).map((p) => [p.version, p.origin]), [["1.1.2", toy.id]]);
});

test("families: one that failed keeps its binary out, and all of them the build; BiocCheck is advisory", async () => {
  assign("gesel");
  await published("gesel", "1.0.0");
  const set = (config: string, o: Rec) => (r: Rec) => Object.assign(r.jobs.find((j: Rec) => j.config === config), o);
  await build(1, { edit: (r) => { set("windows-devel-x86_64", { verdict: "ERROR" })(r); set("bioc-checks", { verdict: "ERROR" })(r); } });
  await step();
  const [p] = await sql`select id, to_jsonb(archs) as archs, bioccheck from publications where superseded_at is null`;
  assert.deepEqual([p.archs, p.bioccheck], [["linux"], "ERROR"]);
  assert.deepEqual((await sql`select os, arch from published_artifacts where publication_id = ${p.id}`).map((x) => [x.os, x.arch]), [["win", "arm64"]]);

  heads["gesel/devel"] = "c".repeat(40);
  await build(2, { version: "1.1.2", commit: "c".repeat(40), edit: (r) => {
    set("linux-devel-x86_64", { verdict: "ERROR", conclusion: "failure" })(r);
    set("windows-devel-x86_64", { verdict: "FAIL" })(r);
  } });
  assert.equal((await step()).rejected, 1);
  assert.deepEqual(await fate(2), ["rejected", ["families"]]);
  const { decisions } = (await get("/api/v1/packages/devel/gesel")).body;
  assert.deepEqual([decisions[0].version, decisions[0].propagate, decisions[0].origin], ["1.1.2", false, toy.id]);

  // Lost before it could say anything: not a verdict on the package, and not a pass.
  await build(3, { version: "1.1.2", commit: "c".repeat(40), edit: set("linux-devel-x86_64", { verdict: null, r_version: null, conclusion: "cancelled" }) });
  assert.equal((await step()).rejected, 1);
  assert.deepEqual(await fate(3), ["rejected", ["evidence"]]);
});

test("a build waits for a dependency, and is published once it is there", async () => {
  assign("gesel");
  await setKnownExternal(sql, "3.25", ["Rcpp"]);
  await published("assorthead", "1.0.0");
  await build(1, { desc: "Imports: Rcpp, assorthead (>= 1.2)\n" });
  for (let i = 0; i < 3; i++) assert.equal((await step()).waiting, 1);
  assert.deepEqual(await fate(1), ["waiting", ["deps"]]);
  assert.equal((await sql`select count(*)::int as n from gate_decisions`)[0].n, 1, "recorded once");
  assert.equal((await sql`select count(*)::int as n from package_versions where package = 'gesel'`)[0].n, 0);
  await published("assorthead", "1.2.0");
  assert.equal((await step()).published.length, 1);
});

// ---------- failures ----------

test("stopped before the publication, or before the files: nothing half said, and the next call goes on", async () => {
  assign("gesel");
  const rec = await build(1);
  // publish() fails, part way through its transaction.
  await sql`alter table publications add constraint nope check (build_id is null) not valid`;
  const r = await step();
  await sql`alter table publications drop constraint nope`;
  assert.deepEqual([r.failed.map((f) => f.id), await current()], [["1-1"], []]);
  const rows = async () => (await sql`select count(*)::int as n from package_versions`)[0].n;
  assert.equal(await rows(), 0, "what is said about a source is said with its publication");
  assert.deepEqual(await fate(1), ["waiting", [...LINUX, "registry"]]);
  assert.doesNotMatch(JSON.stringify((await get("/v1/builds/1-1")).body), /nope/);

  const lost = await step({ write: async () => { throw new Error("R2 is down"); } });
  assert.deepEqual([lost.published.length, lost.failed.length, await rows()], [1, 1, 1]);
  assert.deepEqual(await fate(1), ["waiting", [...LINUX, "files"]], "not published until the files are there");
  assert.equal((await get("/v1/builds/1-1")).body.publication.reasons.filter((x: any) => x.rule === "commit").length, 1);
  const [before] = await sql`select id, published_at from publications`;
  // Its assignment gone meanwhile, its files are still written.
  ASSIGNMENTS.length = 0;
  assert.deepEqual([(await step()).considered, written], [0, [["3.25", "bioc"]]]);
  assert.deepEqual(await fate(1), ["published", LINUX]);
  written.length = 0;
  await step();
  assert.deepEqual(written, []);
  assert.deepEqual(await sql`select id, published_at from publications`.then((x) => [...x]), [before]);
  assert.equal((await sql`select src_sha256 from package_versions`)[0].src_sha256, rec.tarball.sha256);
});

test("files that a rewrite left for the next one are not written yet", async () => {
  assign("gesel");
  await build(1);
  const pending = (n: number) => async () => {
    await sql`insert into pointer_sync (bioc_version, repo, pending) values ('3.25', 'bioc', ${n}) on conflict (bioc_version, repo) do update set pending = excluded.pending`;
    return [];
  };
  await step({ write: pending(3) });
  assert.deepEqual(await fate(1), ["waiting", [...LINUX, "files"]]);
  await step({ write: pending(0) });
  assert.deepEqual(await fate(1), ["published", LINUX]);
});

test("the branch moves on while the files are read: git is asked again right before the write", async () => {
  assign("gesel");
  await build(1);
  onAsk = (nth) => { if (nth === 2) heads["gesel/devel"] = "c".repeat(40); };
  assert.equal((await step()).superseded, 1);
  assert.deepEqual(await fate(1), ["superseded", ["commit", ...LINUX]]);
  assert.match(await why(1, "commit"), /is at c{40}, and this is a build of/);
  await build(2, { version: "1.1.2", commit: "c".repeat(40) });
  asked = [];
  onAsk = (nth) => { gitDown = nth === 2; };
  assert.equal((await step()).waiting, 1);
  assert.deepEqual(await fate(2), ["waiting", ["commit", ...LINUX]]);
  assert.deepEqual([await current(), (await sql`select count(*)::int as n from package_versions`)[0].n, (await sql`select count(*)::int as n from gate_decisions`)[0].n], [[], 0, 0]);
  onAsk = () => {};
  gitDown = false;
  assert.equal((await step()).published.length, 1);
});

test("a build that cannot be read holds up no other; the one longest without a look comes first", async () => {
  assign("gesel");
  assign("limma");
  heads["limma/devel"] = HEAD;
  const bad = await build(1);
  await build(2, { pkg: "limma" });
  const bucket = new Proxy(store.bucket, { get: (t, p) => p === "get" ? async (k: string, o: never) => {
    if (k === `cas/${bad.tarball.sha256}`) throw new Error("R2 internal error");
    return t.get(k, o);
  } : Reflect.get(t, p) });
  assert.equal((await step({ limit: 1, bucket })).waiting, 1);
  assert.deepEqual(await fate(1), ["waiting", ["source-tarball"]]);
  assert.deepEqual((await step({ limit: 1, bucket })).published.map((p) => p.package), ["limma"]);
  assert.deepEqual((await step({ limit: 1 })).published.map((p) => p.package), ["gesel"]);
});

test("a build that keeps failing hard is given up after five looks, and says so", async () => {
  assign("gesel");
  assign("limma");
  heads["limma/devel"] = HEAD;
  await build(1);
  await sql`update build_runs set attempts = 4`;
  assert.equal((await step()).published.length, 1, "one that ended counts from zero");
  assert.equal((await sql`select attempts from build_runs`)[0].attempts, 0);

  await sql`truncate build_runs, publications cascade`;
  const bad = await build(1);
  // Its documents can never be written, or it spends its budget: neither is a verdict, nor a wait.
  const breaks = [new Error("R2 internal error"), new OutOfSubrequests("spent")];
  const bucket = (e: Error) => new Proxy(store.bucket, { get: (t, p) => p === "put" || p === "get" ? async (k: string, ...a: never[]) => {
    if (e instanceof OutOfSubrequests ? k === `cas/${bad.tarball.sha256}` : k.startsWith(`docs/${bad.tarball.sha256}/`)) throw e;
    return (t as any)[p](k, ...a);
  } : Reflect.get(t, p) });
  for (let i = 0; i < 5; i++) {
    assert.deepEqual((await step({ bucket: bucket(breaks[i % 2]) })).failed.map((f) => f.id), ["1-1"]);
    assert.equal((await fate(1))[0], "waiting");
  }
  await build(2, { pkg: "limma" });
  const r = await step({ bucket: bucket(breaks[0]) });
  assert.deepEqual([r.considered, r.failed, r.published.map((p) => p.package)], [1, [], ["limma"]]);
  assert.equal((await fate(1))[0], "failed");
  assert.match(await why(1, "registry"), /5 times in a row; not tried again/);
  assert.equal((await get("/v1/builds/1-1")).body.publication.reasons.filter((x: any) => x.rule === "registry").length, 1);
  // As the README says to.
  await sql`update build_runs set outcome = null, attempts = 0 where outcome = 'failed'`;
  assert.deepEqual((await step()).published.map((p) => p.package), ["gesel"]);
});

test("a lost database connection ends the call and counts against no build; the next call goes on (#372)", async () => {
  const proxy = await cutProxy(db.url), log = lossLog(), lossy = { HYPERDRIVE: { connectionString: proxy.url } };
  const step = async () => {
    const s = connect(lossy);
    try { return await publishBuilds({ BUCKET: store.bucket }, s, { fetch: git, write: files, again: () => connect(lossy, 1) }); }
    finally { await drop(s); }
  };
  const row = async () => (({ outcome, attempts }) => [outcome, attempts])((await sql`select outcome, attempts from build_runs`)[0]);
  const PUBLISH = /insert into publications/, COUNT = /update build_runs set attempts/;
  try {
    assign("gesel");
    await syncAssignments(sql);
    await build(1);
    await sql`update build_runs set attempts = 4`;
    // Where the look is counted, applied or not; in the look; and in publish().
    for (const how of ["close", "reset"] as const) for (const when of ["before", "after"] as const) for (const at of [COUNT, /from known_external_deps/, PUBLISH]) {
      Object.assign(proxy, { how, peak: 0, cuts: [{ at, when }] });
      await assert.rejects(step(), lost, `${how} ${when} ${at}`);
      assert.deepEqual([(await row())[1], proxy.cuts, (await current()).length], [4, [], 0], `${how} ${when} ${at}`);
      assert.ok(proxy.peak <= DB_SOCKETS);
    }
    // Lost again where the count is taken back, it stays.
    proxy.cuts = [{ at: PUBLISH, when: "before" }, { at: COUNT, when: "before" }];
    await assert.rejects(step(), lost);
    assert.deepEqual([await row(), log.lines.map((l) => l.step)], [["waiting", 5], ["cron/builds/attempts"]]);

    // publish()'s commit went through and only its answer was lost: published once, its files the next call's.
    await sql`update build_runs set attempts = 4`;
    proxy.cuts = [{ at: PUBLISH, when: "commit" }];
    await assert.rejects(step(), lost);
    assert.deepEqual([(await current()).map((p) => p.build_id), await row()], [["1-1"], ["waiting", 4]]);
    const r = await step();
    assert.deepEqual([r.considered, r.written.length > 0, await row()], [0, true, ["published", 4]]);

    // A verdict that was recorded stands.
    await sql`truncate build_runs, publications cascade`;
    await build(2, { edit: (r) => { for (const j of r.jobs) j.verdict = "ERROR"; } });
    proxy.cuts = [{ at: /update build_runs set outcome/, when: "after" }];
    await assert.rejects(step(), lost);
    assert.deepEqual(await row(), ["rejected", 0]);
  } finally {
    log.restore();
    await proxy.close();
  }
});

test("each build has a budget of its own: five of near the most documents leave each other enough, and no sixth is started that could not be paid for", async () => {
  const docs = (pkg: string) => tgz({ [`${pkg}/DESCRIPTION`]: `Package: ${pkg}\nVersion: 1.1.1\n${SAID}NeedsCompilation: no\n`,
    ...Object.fromEntries(Array.from({ length: 480 }, (_, i) => [`${pkg}/inst/doc/${i}.R`, pkg])) });
  for (let i = 1; i <= 6; i++) {
    assign(`pkg${i}`);
    heads[`pkg${i}/devel`] = HEAD;
    await build(i, { pkg: `pkg${i}`, source: docs(`pkg${i}`) });
  }
  const r = await step();
  assert.deepEqual([r.considered, r.published.length, r.failed], [5, 5, []]);
  assert.deepEqual((await step()).published.map((p) => p.package), ["pkg6"]);
});

// ---------- one producer ----------

test("r-universe on an assigned package: recorded, not published; given back, its newest observation is planned again", async () => {
  const src = tgz({ "gesel/DESCRIPTION": "Package: gesel\nVersion: 1.2.0\nLicense: MIT\n" });
  const ru = (async (u: string) => (u.endsWith(sha(src)) ? new Response(src, { headers: { "content-length": String(src.length) } })
    : new Response("", { status: 404 }))) as unknown as typeof fetch;
  await store.bucket.put("obs/one", JSON.stringify([{ Package: "gesel", Version: "1.2.0", _sha256: sha(src), _status: "success",
    RemoteRef: "HEAD", _jobs: [{ config: "linux-devel-x86_64", r: "4.7.0", check: "OK", job: 7 }], _binaries: [] }]));
  await sql`insert into observations (universe, digest, obs_ts, r2_key) values ('bioc', 'zero', now() - interval '1 day', 'gone'), ('bioc', 'one', now(), 'obs/one')`;
  await sql`update observations set processed_at = now() where digest = 'zero'`;
  const look = () => observe({ BUCKET: store.bucket }, sql, "bioc", { fetch: ru });
  assign("gesel");
  await build(1);
  await step();
  const a = await look();
  assert.deepEqual([a.status, a.published, a.topped_up], ["processed", [], 0]);
  assert.deepEqual((await current()).map((p) => [p.version, p.origin]), [["1.1.1", toy.id]]);
  const { checks, decisions } = (await get("/api/v1/packages/devel/gesel")).body;
  assert.deepEqual([checks.jobs.map((j: any) => [j.version, j.check]), decisions.map((d: any) => d.origin)], [[["1.2.0", "OK"]], [toy.id]]);

  assert.equal(await syncAssignments(sql), false, "the same list");
  assert.equal((await look()).status, "unchanged");
  ASSIGNMENTS.length = 0;
  assert.equal((await look()).status, "unchanged", "nothing new was observed");
  assert.equal(await syncAssignments(sql), true);
  assert.ok((await sql`select processed_at from observations where digest = 'zero'`)[0].processed_at, "only the newest");
  assert.equal((await look()).published?.length, 1);
  assert.deepEqual((await current()).map((p) => [p.version, p.origin]), [["1.2.0", "r-universe"]]);
});

test("one producer, at the write: whatever a Worker still believes, publish() and addBinaries() go by the table", async () => {
  await published("gesel", "1.0.0");
  const [{ id }] = await sql`select id::float8 as id from publications`;
  const bin = { os: "win", r_minor: "4.7", arch: "arm64", filename: "x", sha256: sha(Buffer.from("gesel 1.0.0")) };
  assign("gesel");
  // A transaction of before the change ends before the change does.
  let through = false;
  await sql.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock_shared(7203116)`;
    const sync = syncAssignments(sql).then(() => { through = true; });
    await new Promise((ok) => setTimeout(ok, 200));
    assert.equal(through, false);
    return [sync];
  });
  while (!through) await new Promise((ok) => setTimeout(ok, 10));
  await assert.rejects(published("gesel", "1.0.1"), /assignment: gesel is assigned to bioc-builder-toy/);
  assert.equal(await addBinaries(sql, id, [bin], ["win"]), null);
  assert.equal((await sql`select count(*)::int as n from published_artifacts`)[0].n, 2);
  // Another version's and another package's are nobody's.
  await published("gesel", "1.0.1", { bioc_version: "3.24" });
  await published("limma", "1.0.0");
  // And a pushed build needs the assignment there, not only in the list.
  await build(1);
  await sql`delete from assignments`;
  const r = await publishBuilds({ BUCKET: store.bucket }, sql, { fetch: git });
  assert.match(r.failed[0].error, /assignment: gesel is not assigned to a builder/);
  assert.equal((await addBinaries(sql, id, [bin], ["win"]))?.added, 1);
});

test("POST /gate says who an assigned package's builds must come from, and nothing new about others", async () => {
  const ask = async (origin?: string) => (await get("/gate", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ bioc_version: "devel", repo: "bioc", candidates: ["gesel", "limma"].map((p) => ({ package: p, version: "2.0",
      ...(origin ? { origin } : {}), jobs: [{ config: "source", r: "4.7.0", check: "OK" }] })) }) })).body;
  const before = await ask();
  assert.deepEqual(before.decisions.gesel, before.decisions.limma);
  assign("gesel");
  const then = await ask();
  assert.deepEqual(then.decisions.limma, before.decisions.limma);
  assert.deepEqual([then.approved, then.decisions.gesel.reasons[0]], [["limma"], { rule: "assignment", ok: false, detail: `assigned to ${toy.id}` }]);
  assert.equal((await ask(toy.id)).decisions.gesel.propagate, true);
  assert.equal(then.simulation, true);
  assert.match(JSON.stringify((await get("/openapi.json")).body.paths["/gate"].post), /does not say whether a stored one is published/);
  assert.match((await ask("someone")).error, /origin/);
});

test("checks.json keeps what a pushed build's own jobs said apart from r-universe's", async () => {
  assign("gesel");
  await sql`insert into jobs (universe, package, repo, config, bioc_version, version, r, "check", job, obs_ts)
    values ('bioc', 'gesel', 'bioc', 'linux-devel-x86_64', '3.25', '1.1.0', '4.7.0', 'ERROR', 7, now())`;
  await published("limma", "1.0.0");
  await build(1);
  await step({ write: files });
  const { packages } = JSON.parse(await (await store.bucket.get("packages/3.25/bioc/checks.json"))!.text());
  assert.deepEqual(packages.gesel.jobs.map((j: any) => [j.version, j.config, j.check]), [["1.1.0", "linux-devel-x86_64", "ERROR"]]);
  const { jobs, ...pushed } = packages.gesel.pushed;
  assert.deepEqual(pushed, { build_id: "1-1", builder: toy.id });
  assert.equal(jobs.length, GESEL.jobs.filter((j: Rec) => j.config).length);
  assert.deepEqual(jobs.find((j: any) => j.config === "bioc-checks"),
    { config: "bioc-checks", version: "1.1.1", r: "4.7.0", check: "WARNING", job: GESEL.jobs.find((j: Rec) => j.config === "bioc-checks").job_id, commit: HEAD });
  assert.equal("pushed" in packages.limma, false);
});

// ---------- the preview ----------

test("GET /admin/builds/preview: what would be decided and every reason, writing nothing", async () => {
  BUILDERS[0] = { ...toy };
  globalThis.fetch = git;
  heads["limma/devel"] = "c".repeat(40);
  await published("gesel", "1.1.0");
  await build(1, { trust: "report", version: "1.0.9" });
  await build(2, { trust: "report" });
  await build(3, { trust: "report", pkg: "limma", edit: (r) => { delete r.skip; } });
  const state = async () => JSON.stringify([await sql`select * from build_runs order by run_id`, await sql`select * from publications`,
    await sql`select count(*) from package_versions`, await sql`select * from gate_decisions`, [...store.objects.keys()]]);
  const before = await state(), key = { headers: { "x-maint-key": "k" } };
  assert.equal((await get("/admin/builds/preview")).status, 403);
  const { body } = await get("/admin/builds/preview", key);
  assert.deepEqual(body.builds.map((b: any) => [b.id, b.package, b.outcome, b.failed]), [
    ["2-1", "gesel", "rejected", ["builder"]], ["3-1", "limma", "rejected", ["builder", "skip", "commit"]]]);
  assert.deepEqual([body.builds[0].current, body.builds[0].left_out, body.next], [{ version: "1.1.0", origin: "r-universe" }, LINUX.map((x: string) => x.slice(7)), null]);
  const named = await get("/admin/builds/preview?id=1-1,2-1", key);
  assert.deepEqual(named.body.builds.map((b: any) => [b.version, b.failed]), [["1.0.9", ["builder", "version-gate"]], ["1.1.1", ["builder"]]]);
  const page = await get("/admin/builds/preview?limit=1", key);
  assert.deepEqual([page.body.builds.length, page.body.next], [1, "gesel@devel"]);
  assert.deepEqual((await get("/admin/builds/preview?limit=1&after=gesel@devel", key)).body.builds.map((b: any) => b.package), ["limma"]);
  for (const bad of ["limit=0", `limit=${BUILDS_PER_TICK + 1}`, "limit=x", "id=1", `id=${Array(BUILDS_PER_TICK + 1).fill("1-1")}`])
    assert.equal((await get(`/admin/builds/preview?${bad}`, key)).status, 400, bad);
  assert.equal(await state(), before);

  // And what it says is what happens once the lists say so.
  BUILDERS[0] = { ...toy, trust: "publish" };
  await sql`update build_runs set trust = 'publish'`;
  const [p] = (await get("/admin/builds/preview?id=2-1", key)).body.builds;
  assert.deepEqual([p.outcome, p.failed], ["publish", []]);
  assign("gesel");
  await step();
  const now = (await get("/v1/builds/2-1")).body.publication;
  assert.deepEqual([now.outcome, now.reasons], ["published", p.reasons]);
});

test("the preview: slots claimed, slots served and what bioconductor.org would serve; only branches the cron looks at", async () => {
  globalThis.fetch = git;
  const key = { headers: { "x-maint-key": "k" } }, s = sha(Buffer.from("gesel 1.0.0"));
  await published("gesel", "1.0.0");
  const [{ id }] = await sql`select id::float8 as id from publications`;
  await addBinaries(sql, id, [["linux", "4.7", "x86_64", "resolute"], ["linux", "4.7", "arm64", "resolute"], ["win", "4.7", "arm64", ""], ["wasm", "4.6", "", ""]]
    .map(([os, r_minor, arch, distro]) => ({ os, r_minor, arch, distro, filename: "x", sha256: s })), []);
  await build(1);
  // Newer, but of branches that nothing is published from; and one of the release.
  for (const [run, branch] of [[2, "RELEASE_3_23"], [3, "main"], [4, null]] as const) await build(run, { edit: (r) => { r.source.branch = branch; } });
  await build(5, { edit: (r) => { r.source.branch = "RELEASE_3_24"; } });
  const { builds } = (await get("/admin/builds/preview", key)).body;
  assert.deepEqual(builds.map((b: any) => [b.id, b.bioc_version]).sort(), [["1-1", "3.25"], ["5-1", "3.24"]]);
  const { claimed, ...rest } = builds.find((b: any) => b.id === "1-1").slots;
  assert.deepEqual(claimed.sort(), ["linux|4.7|arm64|resolute", "linux|4.7|x86_64|resolute", "win|4.7|arm64|", "win|4.7|x86_64|"]);
  assert.deepEqual(rest, { served: ["win|4.7|x86_64|"], lost: ["linux|4.7|arm64|resolute", "linux|4.7|x86_64|resolute", "win|4.6|x86_64|"],
    bioconductor_org: { served: [], lost: ["linux|4.7|arm64|resolute", "linux|4.7|x86_64|resolute"] } });
});

// The files of real runs, when there are any: DELIVERIES=<dir>, with a directory per run of what
// `gh run download <run> -R seandavi/bioc-builder-toy -n delivery -D <dir>/<run>` gives.
const DELIVERIES = process.env.DELIVERIES;
test("real deliveries: every binary is a built package, and the build passes but for its verdicts", { skip: !DELIVERIES }, async () => {
  for (const run of readdirSync(DELIVERIES!)) {
    const rec: Rec = JSON.parse(readFileSync(join(DELIVERIES!, run, "record.json"), "utf8")), pkg = rec.package;
    rec.skip ??= "";
    await sql`truncate build_runs, publications, assignments cascade`;
    ASSIGNMENTS.length = 0;
    assign(pkg, rec.source.branch === "devel" ? "3.25" : "3.24");
    heads[`${pkg}/${rec.source.branch}`] = rec.source.commit;
    for (const f of [rec.tarball, ...rec.binaries]) {
      const bytes = readFileSync(join(DELIVERIES!, run, "files", f.artifact, f.file));
      await store.bucket.put(`cas/${f.sha256}`, bytes, { sha256: f.sha256 });
      await putCasObject(sql, { sha256: f.sha256, size_bytes: bytes.length });
    }
    await sql`insert into build_runs (gh_repo, run_id, run_attempt, builder, status, trust, reasons, package, version, record, received_at, stored_at)
      values (${toy.gh_repo}, ${run}, 1, ${toy.id}, 'stored', 'publish', '[]', ${pkg}, ${rec.version}, ${sql.json(rec)}, now(), now())`;
    const r = await step(), bad = (await get(`/v1/builds/${run}-1`)).body.publication.reasons.filter((x: any) => !x.ok);
    quiet(run, pkg, rec.version, JSON.stringify([r.published.length, await slots(), bad.map((x: any) => `${x.rule}: ${x.detail}`)], null, 1));
    assert.deepEqual(r.failed, []);
    for (const x of bad) assert.match(x.detail, /until the load check|verdict is (ERROR|FAIL)|no family passed/);
  }
});
