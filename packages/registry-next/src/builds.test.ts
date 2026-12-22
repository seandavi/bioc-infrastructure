import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { deflateRawSync } from "node:zlib";
import app from "./index.ts";
import { branchHead, claims, publishBuilds } from "./builds.ts";
import type { BuildRow } from "./builds.ts";
import { observe } from "./observe.ts";
import { ASSIGNMENTS, BUILDERS, RecordV2, assignedTo } from "./record.ts";
import { materialize } from "./materialize.ts";
import { biocVersions, pendingBinaryChecks, publish, putCasObject, putPackageVersion, setBiocVersions, setKnownExternal } from "./store.ts";
import { testDb } from "./testdb.ts";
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

// What bioc-builder-toy really wrote: runs 50957742733 (gesel, devel) and 50958858261 (DNABarcodes,
// RELEASE_3_24). The files here are small ones of our own, in the places of the real ones.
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
function zip(files: Record<string, string>): Buffer {
  const parts: Buffer[] = [], central: Buffer[] = [];
  let at = 0;
  for (const [name, text] of Object.entries(files)) {
    const data = deflateRawSync(text), local = Buffer.alloc(30 + name.length), dir = Buffer.alloc(46 + name.length);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(name.length, 26); local.write(name, 30);
    dir.writeUInt32LE(0x02014b50, 0); dir.writeUInt16LE(8, 10); dir.writeUInt32LE(data.length, 20); dir.writeUInt32LE(text.length, 24);
    dir.writeUInt16LE(name.length, 28); dir.writeUInt32LE(at, 42); dir.write(name, 46);
    parts.push(local, data); central.push(dir); at += local.length + data.length;
  }
  const end = Buffer.alloc(22), size = central.reduce((s, c) => s + c.length, 0);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt32LE(size, 12); end.writeUInt32LE(at, 16);
  return Buffer.concat([...parts, ...central, end]);
}
const PLATFORMS: Record<string, string> = {
  "linux x86_64": "x86_64-pc-linux-gnu", "linux arm64": "aarch64-unknown-linux-gnu", "windows x86_64": "x86_64-w64-mingw32",
  "windows arm64": "aarch64-w64-mingw32", "macos x86_64": "x86_64-apple-darwin20", "macos arm64": "aarch64-apple-darwin23",
};
const built = (pkg: string, version: string, r: string, os: string, platform: string) => {
  const files = { [`${pkg}/R/x`]: "x", [`${pkg}/DESCRIPTION`]: `Package: ${pkg}\nVersion: ${version}\nBuilt: R ${r}; ${platform}; 2026-12-22 02:57:07 UTC; ${os === "windows" ? "windows" : "unix"}\n` };
  return os === "windows" ? zip(files) : tgz(files);
};

// ---------- a registry with one push in it ----------

let store = testBucket();
let heads: Record<string, string> = {}, gitDown = false, asked: string[] = [];
const git = (async (u: string) => {
  const m = /^https:\/\/git\.bioconductor\.org\/packages\/([^/]+)\/info\/refs\?service=git-upload-pack$/.exec(u);
  assert.ok(m, `only git is asked: ${u}`);
  asked.push(m[1]);
  if (gitDown) throw new Error("connect ETIMEDOUT");
  const line = (s: string) => (s.length + 5).toString(16).padStart(4, "0") + s + "\n";
  const refs = Object.entries(heads).filter(([k]) => k.startsWith(`${m[1]}/`)).map(([k, c]) => `${c} refs/heads/${k.split("/")[1]}`);
  return new Response(refs.length ? `${line("# service=git-upload-pack")}0000${refs.map((r, i) => line(i ? r : `${r}\0side-band agent=git/2.33.0`)).join("")}0000`
    : `${line("# service=git-upload-pack")}0000${line("ERR FATAL: DENIED by fallthru")}`);
}) as unknown as typeof fetch;

// The real record as another package's, version's or commit's, with files that are what it says, and
// with `skip`, which the builder does not write yet. `edit` has the last word.
type O = { pkg?: string; version?: string; commit?: string; from?: Rec; desc?: string; source?: Buffer; files?: Record<string, Buffer>; trust?: string; reasons?: string[]; attempt?: number; edit?: (r: Rec) => void };
async function build(run: number, o: O = {}): Promise<Rec> {
  const from = o.from ?? GESEL, pkg = o.pkg ?? from.package, version = o.version ?? from.version;
  const rec: Rec = JSON.parse(JSON.stringify(from).replaceAll(from.package, pkg).replaceAll(from.version, version));
  Object.assign(rec, { skip: "" });
  Object.assign(rec.builder, { run_id: run, run_attempt: o.attempt ?? 1 });
  if (o.commit) rec.source.commit = o.commit;
  const put = async (f: Rec, bytes: Buffer) => {
    Object.assign(f, { sha256: sha(bytes), size_bytes: bytes.length });
    await store.bucket.put(`cas/${f.sha256}`, bytes, { sha256: f.sha256 });
    await putCasObject(sql, { sha256: f.sha256, size_bytes: bytes.length });
  };
  await put(rec.tarball, o.source ?? tgz({
    [`${pkg}/DESCRIPTION`]: `Package: ${pkg}\nVersion: ${version}\nLicense: MIT\nNeedsCompilation: yes\n${o.desc ?? ""}`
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
const step = (o: { limit?: number; bucket?: R2Bucket; write?: (r: [string, string][]) => Promise<string[]> } = {}) =>
  publishBuilds({ BUCKET: o.bucket ?? store.bucket }, sql, { limit: o.limit, fetch: git, write: o.write ?? (async (r) => { written.push(...r); return []; }) });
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
async function published(pkg: string, version: string, o: { bioc_version?: string; desc?: Record<string, string> } = {}) {
  const s = sha(Buffer.from(`${pkg} ${version}`));
  await putCasObject(sql, { sha256: s, size_bytes: 1 });
  await putPackageVersion(sql, { src_sha256: s, package: pkg, version, description: { Package: pkg, Version: version, License: "MIT", ...o.desc } });
  await publish(sql, { bioc_version: o.bioc_version ?? "3.25", repo: "bioc", src_sha256: s, origin: "r-universe", archs: ["linux"],
    binaries: ["4.6", "4.7"].map((r_minor) => ({ os: "win", r_minor, arch: "x86_64", filename: `${pkg}_${version}.zip`, sha256: s })) });
}

beforeEach(async () => {
  store = testBucket();
  await sql`truncate cas_objects, build_runs, gate_decisions, observations, jobs, job_runs, known_external_deps cascade`;
  BUILDERS[0] = { ...toy, trust: "publish" };
  ASSIGNMENTS.length = 0;
  heads = { "gesel/devel": HEAD, "gesel/RELEASE_3_24": "b".repeat(40) };
  gitDown = false;
  asked = [];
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

test("claims: the real records lack only `skip`; with it they pass", () => {
  for (const rec of [GESEL, real("DNABarcodes")]) {
    assert.deepEqual(failing(row(rec)).map((r) => [r.rule, r.detail]),
      [["skip", "the record does not say: the builder must add `skip`, as the run was given it, empty for none"]]);
    assert.deepEqual(failing(row({ ...rec, skip: "" })), []);
  }
  assert.equal(claims(row(real("DNABarcodes")), VERSIONS, all).version?.bioc_version, "3.24");
});

test("claims: each rule, by what the record says and by what it leaves out", () => {
  const ok: Rec = { ...GESEL, skip: "" }, src = GESEL.source;
  const omit = (o: Rec, k: string) => Object.fromEntries(Object.entries(o).filter(([x]) => x !== k));
  const cases: [string, Rec, Partial<BuildRow>, RegExp][] = [
    ["attempt", ok, { run_attempt: 2 }, /only a fresh run/],
    ["inherited", { ...ok, binaries: [{ ...ok.binaries[0], inherited: true }] }, {}, /earlier attempt/],
    ["inherited", { ...ok, jobs: [{ ...ok.jobs[0], inherited: true }] }, {}, /earlier attempt/],
    ["inherited", { ...ok, tarball: omit(ok.tarball, "inherited") }, {}, /must add `inherited`/],
    ["skip", { ...ok, skip: "macos docker" }, {}, /^built with a `skip`$/],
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
  ];
  for (const [rule, rec, o, detail] of cases) {
    const f = failing(row(rec, o));
    assert.equal(f[0]?.rule, rule);
    assert.match(f[0].detail!, detail);
  }
  // Reasons are public, a record's free text is not.
  const secret = failing(row({ ...ok, skip: "hunter2", universe: "hunter2", source: { ...src, branch: "hunter2", subdir: "hunter2" } }));
  assert.doesNotMatch(JSON.stringify(secret), /hunter2/);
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

test("a build of an assigned package is published, with what the registry read itself", async () => {
  assign("gesel");
  const rec = await build(1);
  const r = await step({ write: (rs) => Promise.all(rs.map(([v, repo]) => materialize(store.bucket, sql, v, repo))).then((x) => x.flat()) });
  assert.deepEqual([r.considered, r.failed, r.published], [1, [], [{ id: "1-1", bioc_version: "3.25", repo: "bioc", package: "gesel", version: "1.1.1" }]]);
  assert.deepEqual(await current(), [{ package: "gesel", version: "1.1.1", origin: toy.id, bioc_version: "3.25", build_id: "1-1" }]);

  const [pv] = await sql`select git_url, git_branch, git_commit, git_commit_at, meta from package_versions`;
  assert.deepEqual({ ...pv }, { git_url: "https://git.bioconductor.org/packages/gesel", git_branch: "devel", git_commit: HEAD,
    git_commit_at: new Date("2026-12-14"), meta: { vignettes: [{ filename: "b.html", title: "All of {it}" }],
      buildurl: "https://github.com/seandavi/bioc-builder-toy/actions/runs/1/attempts/1" } });
  assert.ok(store.objects.has(`docs/${rec.tarball.sha256}/inst/doc/b.html`));

  // r-universe's slots and file names for this R line, and r-universe's own workflow's binaries: not docker-*.
  const { body } = await get("/api/v1/packages/3.25/gesel");
  assert.equal(body.current.build_id, "1-1");
  assert.equal(body.history[0].build_id, "1-1");
  assert.equal(body.checks.published.build_id, "1-1");
  const of = (config: string) => rec.binaries.find((b: Rec) => b.config === config).sha256;
  assert.deepEqual(body.current.binaries.map((b: any) => [b.os, b.r_minor, b.arch, b.distro, b.filename, b.sha256, b.check]), [
    ["linux", "4.7", "arm64", "resolute", "gesel_1.1.1.tar.gz", of("linux-devel-arm64"), "OK"],
    ["linux", "4.7", "x86_64", "resolute", "gesel_1.1.1.tar.gz", of("linux-devel-x86_64"), "OK"],
    ["win", "4.7", "arm64", "", "gesel_1.1.1.zip", of("windows-devel-arm64"), "OK"],
    ["win", "4.7", "x86_64", "", "gesel_1.1.1.zip", of("windows-devel-x86_64"), "OK"],
  ]);
  // A compiled Linux binary waits for today's load check before it is listed.
  const [p] = await pendingBinaryChecks(sql, { bioc_version: "3.25", r_minor: "4.7", arch: "x86_64", distro: "resolute", image: "i" });
  assert.equal(p.sha256, of("linux-devel-x86_64"));
  const text = async (dir: string) => (await store.bucket.get(`packages/3.25/bioc/${dir}/PACKAGES`))!.text();
  assert.equal(await text("bin/linux/resolute-x86_64/4.7/src/contrib"), "");
  assert.match(await text("bin/windows/contrib/4.7"), /Package: gesel/);
  assert.equal(store.objects.get("pkg/3.25/bioc/src/contrib/gesel_1.1.1.tar.gz")?.customMetadata.origin, toy.id);

  assert.deepEqual(await fate(1), ["published", []]);
  const [d] = body.decisions;
  assert.deepEqual([d.origin, d.propagate, d.archs, d.reasons[0].detail], [toy.id, true, ["linux", "win"], "build 1-1 of bioc-builder-toy"]);
  assert.deepEqual([(await step()).considered, (await sql`select count(*)::int as n from publications`)[0].n], [0, 1], "done with");
});

test("a release build has macOS; a package without compiled code one binary for every architecture", async () => {
  assign("DNABarcodes", "3.24");
  const from = real("DNABarcodes");
  heads["DNABarcodes/RELEASE_3_24"] = from.source.commit;
  await build(1, { from, files: { "linux-release-x86_64": built("DNABarcodes", "1.44.0", "4.6.2", "linux", ""),
    "linux-release-arm64": built("DNABarcodes", "1.44.0", "4.6.2", "linux", "") } });
  await step();
  assert.deepEqual((await sql`select os, arch, r_minor, distro from published_artifacts order by 1, 2`).map((x) => Object.values(x)), [
    ["linux", "", "4.6", "resolute"], ["mac", "arm64", "4.6", ""], ["mac", "x86_64", "4.6", ""], ["win", "arm64", "4.6", ""], ["win", "x86_64", "4.6", ""]]);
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
  await build(1, { edit: (r) => { r.source.branch = "RELEASE_3_24"; r.universe = "bioc-release"; } });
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
  await build(2, { edit: (r) => { for (const j of r.jobs) j.verdict = "ERROR"; } });
  await build(3, { edit: (r) => { r.skip = "windows"; } });
  const r = await step();
  assert.deepEqual([r.superseded, r.rejected, r.published], [1, 2, []]);
  assert.deepEqual([await fate(1), await fate(2), await fate(3)],
    [["superseded", ["newest"]], ["rejected", ["families"]], ["rejected", ["skip"]]]);
});

test("a tarball of another package, or of another version, is refused and leaves nothing behind", async () => {
  assign("gesel");
  await build(1, { source: tgz({ "limma/DESCRIPTION": "Package: limma\nVersion: 1.1.1\nLicense: MIT\n", "limma/NEWS": "x" }) });
  assert.equal((await step()).rejected, 1);
  assert.deepEqual(await fate(1), ["rejected", ["source-tarball"]]);
  assert.match(await why(1, "source-tarball"), /limma 1\.1\.1, not gesel 1\.1\.1/);
  await build(2, { source: tgz({ "gesel/DESCRIPTION": "Package: gesel\nVersion: 9.9.9\nLicense: MIT\n" }) });
  await build(3, { source: Buffer.from("not a tarball") });
  assert.equal((await step()).rejected, 1);
  assert.equal((await sql`select count(*)::int as n from package_versions`)[0].n, 0);
  assert.deepEqual([...store.objects.keys()].filter((k) => k.startsWith("docs/")), []);
});

test("one binary that is not what the record says refuses the build", async () => {
  const lx = "linux-devel-x86_64", win = "windows-devel-x86_64", bin = (r: Rec, c: string) => r.binaries.find((b: Rec) => b.config === c);
  const D = (extra: string) => `Package: gesel\nVersion: 1.1.1\n${extra}`;
  const BUILT = "Built: R 4.7.0; x86_64-w64-mingw32; 2026-12-22 02:55:52 UTC; windows\n";
  const cases: [string, O, RegExp][] = [
    [lx, { files: { [lx]: built("limma", "1.1.1", "4.7.0", "linux", PLATFORMS["linux x86_64"]) } }, /holds limma 1\.1\.1/],
    [lx, { files: { [lx]: built("gesel", "1.1.0", "4.7.0", "linux", PLATFORMS["linux x86_64"]) } }, /holds gesel 1\.1\.0/],
    [lx, { files: { [lx]: built("gesel", "1.1.1", "4.7.0", "linux", PLATFORMS["linux arm64"]) } }, /built for aarch64-unknown-linux-gnu, not linux x86_64/],
    [lx, { files: { [lx]: built("gesel", "1.1.1", "4.7.0", "macos", PLATFORMS["macos x86_64"]) } }, /apple/],
    [lx, { files: { [lx]: built("gesel", "1.1.1", "4.6.2", "linux", PLATFORMS["linux x86_64"]) } }, /R 4\.6, not 4\.7/],
    [lx, { files: { [lx]: tgz({ "gesel/DESCRIPTION": D("License: MIT\n") }) } }, /not a built package/],
    [lx, { files: { [lx]: tgz({ "gesel/DESCRIPTION": D("Built: R 4.7.0; x86_64-pc-linux-gnu; ; unix\n"), "limma/DESCRIPTION": "x" }) } }, /outside gesel/],
    [lx, { edit: (r) => { bin(r, lx).source_sha256 = "0".repeat(64); } }, /built from this source package/],
    [lx, { edit: (r) => { bin(r, lx).distro = "noble"; } }, /not built on resolute/],
    [lx, { edit: (r) => { r.jobs = r.jobs.filter((j: Rec) => j.config !== lx); } }, /no job/],
    [win, { files: { [win]: built("gesel", "1.1.1", "4.7.0", "windows", PLATFORMS["windows arm64"]) } }, /not windows x86_64/],
    [win, { files: { [win]: built("limma", "1.1.1", "4.7.0", "windows", PLATFORMS["windows x86_64"]) } }, /outside gesel/],
    [win, { files: { [win]: zip({ "gesel/DESCRIPTION": D(BUILT), "limma/DESCRIPTION": "x" }) } }, /"limma\/DESCRIPTION" is outside gesel/],
    [win, { files: { [win]: zip({ "gesel/DESCRIPTION": D(BUILT), "gesel/../limma/x": "x" }) } }, /outside gesel/],
    [win, { files: { [win]: zip({ "gesel/R/x": "x" }) } }, /does not hold one gesel\/DESCRIPTION/],
    [win, { files: { [win]: zip({ "gesel/DESCRIPTION": D(BUILT) + "X: ".padEnd(50_000_000, "x") }) } }, /too large/],
    [win, { files: { [win]: tgz({ "gesel/DESCRIPTION": D(BUILT) }) } }, /not a zip/],
  ];
  assign("gesel");
  for (const [i, [config, o, detail]] of cases.entries()) {
    const run = 100 + i;
    await sql`delete from build_runs`;
    await build(run, o);
    const r = await step();
    assert.deepEqual([r.rejected, r.failed], [1, []], String(detail));
    assert.deepEqual(await fate(run), ["rejected", [`binary/${config}`]], String(detail));
    assert.match(await why(run, `binary/${config}`), detail);
  }
  assert.deepEqual(await current(), []);
  // docker-* is evidence, whatever it holds.
  await build(200, { files: { "docker-devel-x86_64": Buffer.from("junk") } });
  assert.equal((await step()).published.length, 1);
});

test("a zip's directory longer than the first read is read further back", async () => {
  assign("gesel");
  const many = Object.fromEntries(Array.from({ length: 2000 }, (_, i) => [`gesel/help/${"x".repeat(40)}${i}`, ""]));
  await build(1, { files: { "windows-devel-x86_64": zip({ "gesel/DESCRIPTION":
    "Package: gesel\nVersion: 1.1.1\nBuilt: R 4.7.0; x86_64-w64-mingw32; 2026-12-22 02:55:52 UTC; windows\n", ...many }) } });
  assert.equal((await step()).published.length, 1);
});

test("attempt 2 is never published", async () => {
  assign("gesel");
  await build(1, { attempt: 2 });
  assert.equal((await step()).rejected, 1);
  assert.deepEqual(await fate(1, 2), ["rejected", ["attempt"]]);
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

test("families: a failed platform keeps its binaries out, a job that says nothing has failed, BiocCheck is advisory", async () => {
  assign("gesel");
  await published("gesel", "1.0.0");
  const set = (config: string, o: Rec) => (r: Rec) => Object.assign(r.jobs.find((j: Rec) => j.config === config), o);
  await build(1, { edit: (r) => { set("windows-devel-x86_64", { verdict: "ERROR" })(r); set("bioc-checks", { verdict: "ERROR" })(r); } });
  await step();
  const [p] = await sql`select id, archs, bioccheck from publications where superseded_at is null`;
  assert.deepEqual([p.archs, p.bioccheck], [["linux"], "ERROR"]);
  assert.deepEqual((await sql`select distinct os from published_artifacts where publication_id = ${p.id}`).map((x) => x.os), ["linux"]);

  heads["gesel/devel"] = "c".repeat(40);
  await build(2, { version: "1.1.2", commit: "c".repeat(40), edit: (r) => {
    set("linux-devel-x86_64", { verdict: null, r_version: null, conclusion: "cancelled" })(r);
    set("windows-devel-x86_64", { verdict: "FAIL" })(r);
  } });
  assert.equal((await step()).rejected, 1);
  const { decisions } = (await get("/api/v1/packages/devel/gesel")).body;
  assert.deepEqual([decisions[0].version, decisions[0].propagate, decisions[0].origin], ["1.1.2", false, toy.id]);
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

test("stopped after the tarball is read in, after the publication, or before the files: the next call goes on", async () => {
  assign("gesel");
  const rec = await build(1);
  // The database goes away between ingestSource() and publish().
  const dies = new Proxy(sql, { get: (s, p) => p === "begin" ? async () => { throw new Error("connection to db-internal lost"); } : Reflect.get(s, p) });
  const r = await publishBuilds({ BUCKET: store.bucket }, dies as typeof sql, { fetch: git });
  assert.deepEqual([r.failed.map((f) => f.id), await current()], [["1-1"], []]);
  assert.deepEqual(await fate(1), ["waiting", ["registry"]]);
  assert.doesNotMatch(JSON.stringify((await get("/v1/builds/1-1")).body), /db-internal/);

  const lost = await step({ write: async () => { throw new Error("R2 is down"); } });
  assert.deepEqual([lost.published.length, lost.failed.length], [1, 1]);
  assert.deepEqual(await fate(1), ["published", []], "what the publication says, not the build's row");
  const [before] = await sql`select id, published_at from publications`;
  // Its assignment gone meanwhile, its files are still written.
  ASSIGNMENTS.length = 0;
  assert.deepEqual([(await step()).considered, written], [0, [["3.25", "bioc"]]]);
  written.length = 0;
  await step();
  assert.deepEqual(written, []);
  assert.deepEqual(await sql`select id, published_at from publications`.then((x) => [...x]), [before]);
  assert.equal((await sql`select src_sha256 from package_versions`)[0].src_sha256, rec.tarball.sha256);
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

test("a build whose look never ends is left alone after five", async () => {
  assign("gesel");
  await build(1);
  await sql`update build_runs set attempts = 4`;
  assert.equal((await step()).published.length, 1, "an ended look counts from zero");
  await sql`truncate publications cascade`;
  await sql`update build_runs set attempts = 5, outcome = null`;
  assert.equal((await step()).considered, 0);
});

// ---------- one producer ----------

test("r-universe on an assigned package: recorded, not published; unassigned, its next observation publishes", async () => {
  const src = tgz({ "gesel/DESCRIPTION": "Package: gesel\nVersion: 1.2.0\nLicense: MIT\n" });
  const ru = (async (u: string) => (u.endsWith(sha(src)) ? new Response(src, { headers: { "content-length": String(src.length) } })
    : new Response("", { status: 404 }))) as unknown as typeof fetch;
  const observation = async (digest: string) => {
    await store.bucket.put(`obs/${digest}`, JSON.stringify([{ Package: "gesel", Version: "1.2.0", _sha256: sha(src), _status: "success",
      RemoteRef: "HEAD", _jobs: [{ config: "linux-devel-x86_64", r: "4.7.0", check: "OK", job: 7 }], _binaries: [] }]));
    await sql`insert into observations (universe, digest, obs_ts, r2_key) values ('bioc', ${digest}, now(), ${`obs/${digest}`})`;
    return observe({ BUCKET: store.bucket }, sql, "bioc", { fetch: ru });
  };
  assign("gesel");
  await build(1);
  await step();
  const a = await observation("one");
  assert.deepEqual([a.status, a.published, a.topped_up], ["processed", [], 0]);
  assert.deepEqual((await current()).map((p) => [p.version, p.origin]), [["1.1.1", toy.id]]);
  const { checks, decisions } = (await get("/api/v1/packages/devel/gesel")).body;
  assert.deepEqual([checks.jobs.map((j: any) => [j.version, j.check]), decisions.map((d: any) => d.origin)], [[["1.2.0", "OK"]], [toy.id]]);

  ASSIGNMENTS.length = 0;
  assert.equal((await observation("two")).published?.length, 1);
  assert.deepEqual((await current()).map((p) => [p.version, p.origin]), [["1.2.0", "r-universe"]]);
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
  assert.match((await ask("someone")).error, /origin/);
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
  assert.deepEqual([body.builds[0].current, body.builds[0].slots_lost, body.builds[0].slots_added.length, body.next],
    [{ version: "1.1.0", origin: "r-universe" }, ["win|4.6|x86_64|"], 3, null]);
  const named = await get("/admin/builds/preview?id=1-1,2-1", key);
  assert.deepEqual(named.body.builds.map((b: any) => [b.version, b.failed]), [["1.0.9", ["builder", "version-gate"]], ["1.1.1", ["builder"]]]);
  const page = await get("/admin/builds/preview?limit=1", key);
  assert.deepEqual([page.body.builds.length, page.body.next], [1, "gesel"]);
  assert.deepEqual((await get("/admin/builds/preview?limit=1&after=gesel", key)).body.builds.map((b: any) => b.package), ["limma"]);
  for (const bad of ["limit=0", "limit=51", "limit=x", "id=1"]) assert.equal((await get(`/admin/builds/preview?${bad}`, key)).status, 400, bad);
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
