import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DB_SOCKETS, connect } from "./db.ts";
import { COPIES, branchVersion, classify, jobRuns, observe, planWave, refresh, storeBinaries } from "./observe.ts";
import { poll } from "./poll.ts";
import type { ObsRecord } from "./observe.ts";
import type { Assignment } from "./record.ts";
import {
  biocVersions, biocViewsVocab, dueRepos, jobDoc, knownExternal, packageDoc, publish, putCasObject, putPackageVersion, setBiocVersions,
  setKnownExternal, statusSnapshot,
} from "./store.ts";
import { writeDue } from "./due.ts";
import { drain } from "./capture.ts";
import { FILES_PER_TICK, copyWaiting } from "./waiting.ts";
import { FILE_DAYS, dueFiles } from "./retention.ts";
import { MIGRATIONS } from "./migrations.ts";
import type { BiocVersion, CurrentPub } from "./store.ts";
import { testDb } from "./testdb.ts";
import { testBucket } from "./testr2.ts";

const db = await testDb();
const sql = connect({ HYPERDRIVE: { connectionString: db.url } });
const tmp = mkdtempSync(join(tmpdir(), "observe-test-"));
after(async () => { await sql.end(); await db.close(); rmSync(tmp, { recursive: true, force: true }); });

// Fixtures go in before the first test() so the after() hook cannot run ahead of them.
const CONFIG = `r_universe_release_version: "3.24"
r_universe_devel_version: "3.25"
release_version: "3.23"
devel_version: "3.24"
r_ver_for_bioc_ver:
  "3.23": "4.6"
  "3.24": "4.6"
  "3.25": "4.6"
`;
await setBiocVersions(sql, CONFIG);

const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

// ---------- planWave, pure ----------

const VERSIONS: BiocVersion[] = [
  { bioc_version: "3.23", r_minor: "4.6", role: "release", universe: null },
  { bioc_version: "3.24", r_minor: "4.6", role: "devel", universe: "bioc-release" },
  { bioc_version: "3.25", r_minor: "4.6", role: null, universe: "bioc" },
];
const OK = [{ config: "source", r: "4.6.2", check: "OK" }, { config: "linux-release-x86_64", r: "4.6.2", check: "OK" }];
const bin = (os: string, version: string, fill: string, arch?: string) =>
  ({ os, r: "4.6.2", version, status: "success", check: "OK", fileid: `https://r2.ropensci.org/${fill.repeat(64)}`, arch });
const r = (Package: string, Version: string, o: Partial<ObsRecord> & { imports?: string[]; repository?: string } = {}): ObsRecord => ({
  Package, Version, _sha256: createHash("sha256").update(`${Package}_${Version}`).digest("hex"),
  _status: "success", _jobs: OK, RemoteRef: "RELEASE_3_24", License: "MIT",
  _dependencies: (o.imports ?? []).map((p) => ({ package: p, role: "Imports" })),
  _bioc: o.repository ? [{ repository: o.repository }] : undefined, ...o,
});
const pub = (repo: string, pkg: string, version: string, o: Partial<CurrentPub> = {}): CurrentPub =>
  ({ repo, package: pkg, version, origin: "r-universe", desc: {}, publication_id: 1, archs: ["linux"], slots: [], ...o });

test("branchVersion: RELEASE_x_y, and HEAD or devel as what the bioc universe builds", () => {
  assert.equal(branchVersion("RELEASE_3_24", VERSIONS), "3.24");
  assert.equal(branchVersion("HEAD", VERSIONS), "3.25");
  assert.equal(branchVersion("devel", VERSIONS), "3.25");
  assert.equal(branchVersion(undefined, VERSIONS), undefined);
  assert.equal(branchVersion("main", VERSIONS), undefined);
});

test("planWave: a version per branch, leftovers and unbuildable records ignored", () => {
  const plans = planWave([
    r("a", "1.0", { RemoteRef: "HEAD" }), r("b", "1.0"), r("c", "1.0", { RemoteRef: "RELEASE_3_23" }),
    r("d", "1.0", { RemoteRef: undefined }), r("e", "1.0", { _sha256: undefined }),
  ], VERSIONS, {}, {});
  assert.deepEqual(plans.map((p) => [p.bioc_version, p.approved.map((c) => c.package)]), [["3.25", ["a"]], ["3.24", ["b"]]]);
});

test("planWave: repository from _bioc, and dependencies across a version's repositories", () => {
  const [plan] = planWave([
    r("sw", "1.0", { imports: ["expdata", "Matrix"] }),
    r("expdata", "2.0", { repository: "data/experiment" }),
    r("book", "1.0", { repository: "books" }),
    r("needsAnno", "1.0", { imports: ["org.Hs.eg.db"] }),
    r("needsGhost", "1.0", { imports: ["ghost"] }),
  ], VERSIONS, { "3.24": [pub("data/annotation", "org.Hs.eg.db", "3.22.0", { origin: "bioconductor" })] },
  { "3.24": new Set(["Matrix"]) });
  assert.deepEqual(plan.approved.map((c) => [c.package, c.repo]),
    [["expdata", "data/experiment"], ["book", "books"], ["needsAnno", "bioc"], ["sw", "bioc"]]);
  const ghost = plan.decisions.find((d) => d.package === "needsGhost")!;
  assert.equal(ghost.propagate, false);
  assert.match(ghost.reasons.at(-1)!.detail!, /ghost/);
});

test("planWave: candidate details, recorded decisions, and top-ups", () => {
  const winOk = [...OK, { config: "windows-release-x86_64", r: "4.6.2", check: "OK" }];
  const [plan] = planWave([
    r("new", "2.0", {
      _jobs: [...OK, { config: "bioc-checks", r: "4.6.2", check: "WARNING" }], _filesize: 1234,
      _binaries: [bin("linux", "2.0", "1", "aarch64"), bin("win", "2.0", "2")], RemoteUrl: "https://github.com/bioc/new",
      RemoteSha: "f".repeat(40), _commit: { time: 1795515656 }, _vignettes: [{ filename: "v.html", title: "V" }],
      _devurl: "https://github.com/someone/new", _bioccheck: { error: 0, warning: 1, note: 2 },
    }),
    r("steady", "1.0"),
    r("broken", "1.0", { _jobs: [{ config: "linux-release-x86_64", r: "4.6.2", check: "ERROR" }] }),
    r("failing", "1.1", { _jobs: [{ config: "linux-release-x86_64", r: "4.6.2", check: "ERROR" }] }),
    // Published at this version with linux only; windows passes now and has a binary.
    r("late", "1.0", { _jobs: winOk, _binaries: [bin("linux", "1.0", "3", "x86_64"), bin("linux", "1.0", "9", "x86_64"), bin("win", "1.0", "4")] }),
    r("full", "1.0", { _binaries: [bin("linux", "1.0", "5", "x86_64")] }),
  ], VERSIONS, { "3.24": [
    pub("bioc", "steady", "1.0"), pub("bioc", "broken", "1.0"), pub("bioc", "failing", "1.0"),
    pub("bioc", "late", "1.0", { publication_id: 7, slots: ["linux|4.6|x86_64|"] }),
    pub("bioc", "full", "1.0", { slots: ["linux|4.6|x86_64|"] }),
  ] }, {});
  const c = plan.approved[0];
  assert.equal(c.package, "new");
  assert.deepEqual({ size: c.size, bioccheck: c.bioccheck, archs: c.archs, git: c.git }, {
    size: 1234, bioccheck: "WARNING", archs: ["linux"],
    git: { git_url: "https://github.com/bioc/new", git_branch: "RELEASE_3_24", git_commit: "f".repeat(40),
      git_commit_at: "2026-11-24T10:20:56.000Z" },
  });
  assert.deepEqual(c.binaries, [{ os: "linux", r_minor: "4.6", arch: "arm64", distro: "", filename: "new_2.0.tar.gz", sha256: "1".repeat(64),
    check: "OK", built_at: null, build_url: null }, { os: "win", r_minor: "4.6", arch: "", distro: "", filename: "new_2.0.zip",
    sha256: "2".repeat(64), check: "OK", built_at: null, build_url: null }],
    "each binary on its own check: the win build passed though no win job says so");
  assert.deepEqual(c.meta, { vignettes: [{ filename: "v.html", title: "V" }], devurl: "https://github.com/someone/new",
    bioccheck: { error: 0, warning: 1, note: 2 } });
  // Only versions the version rule let in are recorded: steady and broken sit at their published
  // version (broken failing another rule too); failing is a new version that fails.
  assert.deepEqual(plan.decisions.map((d) => [d.package, d.propagate]), [["new", true], ["failing", false]]);
  assert.deepEqual(plan.topups, [{ bioc_version: "3.24", repo: "bioc", package: "late", publication_id: 7, archs: ["linux", "win"], widened: true, moved: false,
    binaries: [{ os: "win", r_minor: "4.6", arch: "", distro: "", filename: "late_1.0.zip", sha256: "4".repeat(64),
      check: "OK", built_at: null, build_url: null }] }]);
});

test("planWave: an assignment takes out its package and version, and changes nothing else in the wave", () => {
  const records = [
    r("lib", "2.0", { _binaries: [bin("linux", "2.0", "1", "x86_64")] }), r("user", "1.0", { imports: ["lib"] }),
    { ...r("strict", "1.0"), _dependencies: [{ package: "lib", version: ">= 2.0", role: "Imports" }] },
    r("late", "1.0", { _binaries: [bin("linux", "1.0", "3", "x86_64")] }), r("moved", "1.0", { repository: "workflows" }),
    r("mine", "1.0", { _binaries: [bin("linux", "1.0", "4", "x86_64")] }), r("bad", "1.0", { _status: "failure" }),
    r("lib", "2.1", { RemoteRef: "HEAD" }), r("other", "1.0", { RemoteRef: "HEAD" }),
  ];
  const pubs = { "3.24": [pub("bioc", "lib", "1.0"), pub("bioc", "late", "1.0"), pub("bioc", "moved", "1.0"), pub("bioc", "mine", "1.0")] };
  const plan = (a?: Assignment[]) => planWave(records, VERSIONS, pubs, {}, a);
  const before = plan([]);
  assert.deepEqual(plan(), before, "the list shipped is empty");
  assert.deepEqual(plan([{ package: "elsewhere", bioc_version: "3.24", builder: "bioc-x" }]), before);
  assert.deepEqual(plan([{ package: "late", bioc_version: "3.23", builder: "bioc-x" }]), before, "another version's");
  // mine: no top-up. Nothing depends on it, so the rest is what it was.
  const without = (p: string) => before.map((x) => ({ ...x, decisions: x.decisions.filter((d) => d.package !== p),
    approved: x.approved.filter((c) => c.package !== p), topups: x.topups.filter((t) => t.package !== p) }));
  assert.deepEqual(plan([{ package: "mine", bioc_version: "3.24", builder: "bioc-x" }]), without("mine"));
  assert.equal(before.flatMap((p) => p.topups).filter((t) => t.package === "mine").length, 1);
  // lib 2.0 is not coming, so what needs it is not approved on the strength of it; 3.25's lib is untouched.
  const [v324, v325] = plan([{ package: "lib", bioc_version: "3.24", builder: "bioc-x" }]);
  assert.deepEqual(v324.approved.map((c) => c.package), ["user"]);
  assert.match(v324.decisions.find((d) => d.package === "strict")!.reasons.at(-1)!.detail!, /lib \(>= 2\.0\), published 1\.0/);
  assert.deepEqual(v325, before[1]);
});

test("planWave: what the gate holds back waits, with its source and the binaries of the version's R line, checks passed or not", () => {
  const old = { ...bin("linux", "1.0", "2", "x86_64"), r: "4.5.3" };
  const blocked = (pkg: string, o: Partial<ObsRecord> = {}) => r(pkg, "1.0", { imports: ["ghost"], ...o });
  const records = [
    blocked("waits", { _binaries: [bin("linux", "1.0", "1", "x86_64"), old, bin("wasm", "1.0", "3"), { ...bin("win", "1.0", "4"), check: "ERROR" },
      bin("linux", "0.9", "5", "x86_64")] }),
    blocked("bad", { _jobs: [{ config: "source", r: "4.6.2", check: "ERROR" }] }), blocked("steady"), r("good", "1.0"), blocked("mine"),
  ];
  const plan = (list: Assignment[]) => planWave(records, VERSIONS, { "3.24": [pub("bioc", "steady", "1.0")] }, { "3.24": new Set(["Matrix"]) }, list)[0];
  const p = plan([{ package: "mine", bioc_version: "3.24", builder: "bioc-x" }]);
  assert.deepEqual(p.waiting.map((w) => [w.package, w.version, w.src_sha256, w.files]), [
    ["waits", "1.0", records[0]._sha256, [records[0]._sha256, "1".repeat(64), "4".repeat(64)]],
    ["bad", "1.0", records[1]._sha256, [records[1]._sha256]]]);
  assert.deepEqual([p.waiting[0].detail.description.Imports, p.waiting[0].detail.binaries.map((b) => [b.os, b.r_minor, b.sha256[0]])],
    ["ghost", [["linux", "4.6", "1"], ["win", "4.6", "4"]]]);
  assert.deepEqual(p.approved.map((c) => c.package), ["good"]);
  assert.deepEqual(plan([]).waiting.map((w) => w.package), ["waits", "bad", "mine"]);
});

test("planWave: a Linux binary's slot includes its distro, and carries r-universe's check, date and run", () => {
  const lx = (fill: string, distro: string) => ({ ...bin("linux", "1.0", fill, "x86_64"), distro, check: "NOTE",
    date: "2026-12-03T09:29:12.000Z", buildurl: "https://github.com/r-universe/bioc/actions/runs/1" });
  const [plan] = planWave([r("lx", "1.0", { _binaries: [lx("6", "resolute"), lx("7", "noble")] })], VERSIONS,
    { "3.24": [pub("bioc", "lx", "1.0", { publication_id: 3, slots: ["linux|4.6|x86_64|resolute"] })] }, {});
  assert.deepEqual(plan.topups.map((t) => t.binaries), [[{
    os: "linux", r_minor: "4.6", arch: "x86_64", distro: "noble", filename: "lx_1.0.tar.gz", sha256: "7".repeat(64),
    check: "NOTE", built_at: "2026-12-03T09:29:12.000Z", build_url: "https://github.com/r-universe/bioc/actions/runs/1",
  }]], "resolute's slot is filled; noble's is not");
});

test("planWave: one current row per package, whatever its repository, for the version rule and deps", () => {
  const [plan] = planWave([
    r("moved", "1.1", { repository: "books" }),      // was in bioc: supersedes that row
    r("stale", "0.9", { repository: "books" }),      // bioc has 1.0: not newer, wherever it goes
    r("needs", "1.0", { imports: ["moved"] }),
  ], VERSIONS, { "3.24": [pub("bioc", "moved", "1.0"), pub("bioc", "stale", "1.0")] }, {});
  assert.deepEqual(plan.approved.map((c) => [c.repo, c.package]), [["books", "moved"], ["bioc", "needs"]]);
});

test("planWave: a published version classified anew moves, as a top-up", () => {
  const [plan] = planWave([
    r("exp", "1.0", { biocViews: "ExperimentData, Homo_sapiens" }),   // published under the bioc fallback
    r("kept", "1.0", { biocViews: "AnnotationData, ExperimentData" }), // ambiguous: stays where it was
  ], VERSIONS, { "3.24": [pub("bioc", "exp", "1.0", { publication_id: 3 }), pub("data/annotation", "kept", "1.0")] }, {});
  assert.deepEqual(plan.topups, [{ bioc_version: "3.24", repo: "data/experiment", package: "exp", publication_id: 3,
    binaries: [], archs: ["linux"], widened: false, moved: true }]);
});

test("classify: r-universe, then the top-level biocViews term, then the previous repository, then bioc", () => {
  const c = (o: Partial<ObsRecord>, previous?: string) => classify({ Package: "p", ...o }, previous);
  assert.deepEqual(c({ _bioc: [{ repository: "books" }], biocViews: "Software" }), { repo: "books", by: "r-universe" });
  assert.deepEqual(c({ _bioc: [{ repository: "cran" }], biocViews: "Workflow" }), { repo: "workflows", by: "biocViews" },
    "a repository r-universe names that is not one of ours is no answer");
  assert.deepEqual(c({ biocViews: "AnnotationData,\n  Homo_sapiens" }, "bioc"), { repo: "data/annotation", by: "biocViews" });
  assert.deepEqual(c({ biocViews: "ExperimentData Cancer" }), { repo: "data/experiment", by: "biocViews" });
  assert.deepEqual(c({ biocViews: "Workflow, GeneExpression" }), { repo: "workflows", by: "biocViews" });
  assert.deepEqual(c({ biocViews: "Software, Microarray" }), { repo: "bioc", by: "biocViews" });
  assert.deepEqual(c({ biocViews: "Workflow, Software" }, "workflows"), { repo: "bioc", by: "biocViews" }, "Software wins");
  assert.deepEqual(c({ biocViews: "ExperimentData, Software" }), { repo: "bioc", by: "biocViews" });
  assert.deepEqual(c({ biocViews: "AnnotationData, ExperimentData" }, "data/experiment"), { repo: "data/experiment", by: "previous" });
  assert.deepEqual(c({ biocViews: "AnnotationData, ExperimentData" }), { repo: "bioc", by: "fallback" });
  assert.deepEqual(c({ biocViews: "Homo_sapiens" }, "data/annotation"), { repo: "data/annotation", by: "previous" });
  assert.deepEqual(c({}), { repo: "bioc", by: "fallback" });
  assert.deepEqual(c({ biocViews: "SoftwareX, Softwares" }), { repo: "bioc", by: "fallback" }, "terms match whole");
});

test("planWave: a bad commit time is no time, not an error", () => {
  const [plan] = planWave([r("a1", "1.0", { _commit: { time: 1e20 } }), r("b1", "1.0", { _commit: { time: NaN } })], VERSIONS, {}, {});
  assert.deepEqual(plan.approved.map((c) => c.git.git_commit_at), [null, null]);
});

test("planWave: a record named like an Object.prototype member is a package like any other", () => {
  const [plan] = planWave([r("constructor", "1.0")], VERSIONS, { "3.24": [pub("bioc", "other", "1.0")] }, {});
  assert.deepEqual(plan.approved.map((c) => c.package), ["constructor"]);
});

// ---------- observe, against a database, a test bucket and a stand-in for r-universe ----------

const store = testBucket();
const env = { BUCKET: store.bucket };
// r-universe: each universe's /api/packages body, and the artifact store by sha256.
const snapshots: Record<string, string> = {};
const upstream = new Map<string, Uint8Array>();
const fetched: string[] = [];
const ru = (async (u: string) => {
  fetched.push(u);
  const api = /^https:\/\/([^.]+)\.r-universe\.dev\/api\/packages\?/.exec(u);
  if (api && snapshots[api[1]]) return new Response(snapshots[api[1]]);
  const b = upstream.get(u.replace("https://r2.ropensci.org/", ""));
  if (b) return new Response(b, { headers: { "content-length": String(b.length) } });
  return new Response("", { status: 404 });
}) as typeof fetch;
const noNetwork = ru;

let n = 0;
// A real source tarball of `pkg`, in r-universe's store, as a record.
async function source(universe: string, pkg: string, version: string, o: Partial<ObsRecord> & { imports?: string[]; repository?: string; content?: string } = {}) {
  const dir = join(tmp, `s${n++}`);
  const name = o.content ?? pkg;
  mkdirSync(join(dir, name), { recursive: true });
  const imports = o.imports?.length ? `Imports: ${o.imports.join(", ")}\n` : "";
  writeFileSync(join(dir, name, "DESCRIPTION"), `Package: ${name}\nVersion: ${version}\n${imports}License: MIT\n`);
  writeFileSync(join(dir, name, "NEWS"), `${name} ${version}`);
  const gz = execFileSync("tar", ["-czf", "-", "--owner=0", "--group=0", "-C", dir, name]);
  upstream.set(sha(gz), gz);
  return r(pkg, version, { ...o, _sha256: sha(gz) });
}
async function blob(text: string) {
  const b = new TextEncoder().encode(text);
  upstream.set(sha(b), b);
  return sha(b);
}
// r-universe now reports `records` for the universe, and poll() archives them.
async function observed(universe: string, records: ObsRecord[]) {
  snapshots[universe] = JSON.stringify(records);
  const p = await poll(env, sql, universe, ru);
  assert.equal(p.status, "archived");
  return p.digest;
}
const current = async (version: string) => (await db.sql`select package, version, repo from publications
  where bioc_version = ${version} and superseded_at is null order by package`).map((x) => `${x.repo}/${x.package}@${x.version}`);

test("observe: five candidates in a dependency chain, two per call, published in order", async () => {
  const winSha = await blob("a win zip");
  const chain = [
    await source("bioc-release", "Ax", "1.0", { _binaries: [
      { os: "win", r: "4.6.2", version: "1.0", status: "success", check: "OK", fileid: `x/${winSha}`, arch: "x86_64" },
    ], _jobs: [...OK, { config: "windows-release-x86_64", r: "4.6.2", check: "OK" }] }),
    await source("bioc-release", "Bx", "1.0", { imports: ["Ax"] }),
    await source("bioc-release", "Cx", "1.0", { imports: ["Bx"] }),
    await source("bioc-release", "Dx", "1.0", { imports: ["Cx", "Ax"] }),
    await source("bioc-release", "Ex", "1.0", { imports: ["Dx"], repository: "workflows" }),
  ];
  const digest = await observed("bioc-release", [...chain].reverse());
  const pubs: string[][] = [];
  for (let i = 0; i < 3; i++) {
    const res = await observe(env, sql, "bioc-release", { limit: 2, fetch: noNetwork });
    assert.equal(res.digest, digest);
    assert.deepEqual(res.failed, []);
    assert.equal(res.remaining, [3, 1, 0][i]);
    assert.equal(res.status, i < 2 ? "partial" : "processed");
    pubs.push(res.published!.map((p) => p.package));
    if (i === 2) assert.deepEqual(res.touched, [["3.24", "workflows"]]);
  }
  assert.deepEqual(pubs, [["Ax", "Bx"], ["Cx", "Dx"], ["Ex"]]);
  assert.deepEqual(await observe(env, sql, "bioc-release", { limit: 2, fetch: noNetwork }), { status: "unchanged", digest });
  assert.deepEqual(await current("3.24"), ["bioc/Ax@1.0", "bioc/Bx@1.0", "bioc/Cx@1.0", "bioc/Dx@1.0", "workflows/Ex@1.0"]);
  const bins = await db.sql`select a.os, a.arch, a.sha256 from published_artifacts a join publications p on p.id = a.publication_id
    where p.package = 'Ax'`;
  assert.deepEqual(bins.map((b) => [b.os, b.arch, b.sha256]), [["win", "x86_64", winSha]]);
  assert.ok(store.objects.has(`cas/${winSha}`));
  const [pv] = await db.sql`select meta, git_branch from package_versions where package = 'Ex'`;
  assert.equal(pv.git_branch, "RELEASE_3_24");
  const decisions = await db.sql`select package from gate_decisions where bioc_version = '3.24' and propagate`;
  assert.equal(decisions.length, 5, "each approval recorded once, however many calls it took");
});

test("observe: a source with no bytes stops what needs it, and the next call retries it", async () => {
  // P's linux binary is not in r-universe's store: it is left out, not fatal.
  const P = await source("bioc", "Px", "1.0", { RemoteRef: "HEAD", _binaries: [
    { os: "linux", r: "4.6.2", version: "1.0", status: "success", check: "OK", fileid: `x/${"e".repeat(64)}`, arch: "x86_64" }] });
  const Q = await source("bioc", "Qx", "1.0", { RemoteRef: "HEAD", imports: ["Px"] });
  const R = await source("bioc", "Rx", "1.0", { RemoteRef: "HEAD", imports: ["Qx"] });
  const S = await source("bioc", "Sx", "1.0", { RemoteRef: "HEAD" });
  const qBytes = upstream.get(Q._sha256!)!;
  upstream.delete(Q._sha256!);
  await observed("bioc", [P, Q, R, S]);
  const first = await observe(env, sql, "bioc", { limit: 10, fetch: noNetwork });
  assert.deepEqual(first.published!.map((p) => p.package), ["Px", "Sx"]);
  assert.deepEqual(first.failed, [{ package: "Qx", error: "source bytes are not available" }]);
  assert.equal(first.remaining, 2);
  assert.equal(first.status, "partial");
  upstream.set(Q._sha256!, qBytes);
  const second = await observe(env, sql, "bioc", { limit: 10, fetch: noNetwork });
  assert.deepEqual(second.published!.map((p) => p.package), ["Qx", "Rx"]);
  assert.equal(second.status, "processed");
  assert.equal(second.topped_up, 0, "P's missing binary was tried again and is still missing");
  assert.ok(fetched.includes(`https://r2.ropensci.org/${"e".repeat(64)}`), "r-universe was asked for it");
  assert.equal((await db.sql`select 1 from published_artifacts a join publications p on p.id = a.publication_id
    where p.package = 'P'`).length, 0);
  assert.deepEqual(await current("3.25"), ["bioc/Px@1.0", "bioc/Qx@1.0", "bioc/Rx@1.0", "bioc/Sx@1.0"]);
});

test("observe: a tarball holding another package is refused", async () => {
  const T = await source("bioc", "Tx", "1.0", { RemoteRef: "HEAD", content: "Impostor" });
  await observed("bioc", [T]);
  const res = await observe(env, sql, "bioc", { limit: 10, fetch: noNetwork });
  assert.deepEqual(res.published, []);
  assert.match(res.failed![0].error, /source tarball is Impostor 1.0, not Tx 1.0/);
  assert.deepEqual(await current("3.25"), ["bioc/Px@1.0", "bioc/Qx@1.0", "bioc/Rx@1.0", "bioc/Sx@1.0"]);
});

test("observe: what is published is due with it, whatever becomes of the rest of the observation", async () => {
  const U = await source("bioc", "Uu", "1.0", { RemoteRef: "HEAD" });
  const V = await source("bioc", "Vv", "1.0", { RemoteRef: "HEAD", repository: "workflows" });
  const digest = await observed("bioc", [U, V]);
  const written = () => db.sql`update repo_writes set written = wanted`;
  assert.equal((await observe(env, sql, "bioc", { limit: 0, fetch: noNetwork })).status, "partial");
  assert.ok((await dueRepos(sql)).includes("3.25/bioc"), "for its jobs and the gate's decisions");
  await written();
  assert.equal((await observe(env, sql, "bioc", { limit: 1, fetch: noNetwork })).status, "partial");
  assert.ok((await dueRepos(sql)).includes("3.25/bioc"));
  await written();
  // The next one stops after its publication.
  await db.sql`alter table observations add constraint nope check (processed_at is null) not valid`;
  await assert.rejects(observe(env, sql, "bioc", { limit: 1, fetch: noNetwork }), /nope/);
  await db.sql`alter table observations drop constraint nope`;
  assert.ok((await dueRepos(sql)).includes("3.25/workflows"));
  assert.equal((await db.sql`select processed_at from observations where digest = ${digest}`)[0].processed_at, null);
  await written();
  const done = await observe(env, sql, "bioc", { limit: 1, fetch: noNetwork });
  assert.deepEqual([done.status, done.published, await dueRepos(sql)], ["processed", [], []], "nothing left to publish, and nothing new to write");
});

test("observe: a new observation replaces the universe's jobs and tops up a published version", async () => {
  const jobs = async () => (await db.sql`select package, config, bioc_version, r, "check", time_s, job::text, artifact
    from jobs where universe = 'bioc-release' order by package, config`).map((x) => ({ ...x }));
  assert.deepEqual((await jobs()).map((j) => j.package), ["Ax", "Ax", "Ax", "Bx", "Bx", "Cx", "Cx", "Dx", "Dx", "Ex", "Ex"]);
  const winA = await blob("a newer win build, same version");
  const winB = await blob("B's first win build");
  const pkgs = await db.sql`select package, src_sha256 from publications where bioc_version = '3.24'`;
  const src = Object.fromEntries(pkgs.map((p) => [p.package, p.src_sha256]));
  const winJob = { config: "windows-release-x86_64", r: "4.6.2", check: "OK", job: 138738173549, time: 184.4, artifact: "149" };
  await observed("bioc-release", [
    // A's win slot is filled: the newer build must not replace it.
    { ...r("Ax", "1.0"), _sha256: src.Ax, _jobs: [...OK, winJob],
      _binaries: [{ os: "win", r: "4.6.2", version: "1.0", status: "success", check: "OK", fileid: `x/${winA}`, arch: "x86_64" }] },
    { ...r("Bx", "1.0", { imports: ["Ax"] }), _sha256: src.Bx, _jobs: [...OK, winJob],
      _binaries: [{ os: "win", r: "4.6.2", version: "1.0", status: "success", check: "OK", fileid: `x/${winB}`, arch: "amd64" }] },
  ]);
  const res = await observe(env, sql, "bioc-release", { limit: 10, fetch: noNetwork });
  assert.deepEqual({ status: res.status, topped_up: res.topped_up, published: res.published, touched: res.touched },
    { status: "processed", topped_up: 1, published: [], touched: [["3.24", "bioc"]] });
  const after = await jobs();
  assert.deepEqual([...new Set(after.map((j) => j.package))], ["Ax", "Bx"]);
  assert.deepEqual(after.find((j) => j.package === "Bx" && j.config === "windows-release-x86_64"), {
    package: "Bx", config: "windows-release-x86_64", bioc_version: "3.24", r: "4.6.2", check: "OK", time_s: 184,
    job: "138738173549", artifact: "149",
  });
  const bins = await db.sql`select p.package, p.archs::text, a.arch, a.sha256 from published_artifacts a
    join publications p on p.id = a.publication_id where p.package in ('Ax', 'Bx') order by 1`;
  assert.deepEqual(bins.map((b) => [b.package, b.archs, b.arch, b.sha256]),
    [["Ax", "{linux,win}", "x86_64", (await db.sql`select sha256 from published_artifacts where filename = 'Ax_1.0.zip'`)[0].sha256],
     ["Bx", "{linux,win}", "x86_64", winB]]);
  assert.notEqual(bins[0][3], winA);
});

test("observe: a new version in another repository supersedes, a reclassified version moves, both repositories due", async () => {
  const [{ src_sha256: bx }] = await db.sql`select src_sha256 from publications
    where bioc_version = '3.24' and package = 'Bx' and superseded_at is null`;
  await observed("bioc-release", [
    await source("bioc-release", "Ax", "1.1", { repository: "data/experiment" }),
    { ...r("Bx", "1.0", { imports: ["Ax"], biocViews: "Workflow, GeneExpression" }), _sha256: bx },
  ]);
  const res = await observe(env, sql, "bioc-release", { limit: 10, fetch: noNetwork });
  assert.deepEqual(res.published?.map((p) => [p.package, p.repo, p.repo_by]), [["Ax", "data/experiment", "r-universe"]]);
  assert.equal(res.topped_up, 1);
  assert.deepEqual(res.touched?.map((t) => t.join("/")).sort(), ["3.24/bioc", "3.24/data/experiment", "3.24/workflows"]);
  assert.deepEqual((await current("3.24")).filter((x) => /\/(Ax|Bx)@/.test(x)), ["data/experiment/Ax@1.1", "workflows/Bx@1.0"]);
  const [{ repo }] = await db.sql`select repo from jobs where universe = 'bioc-release' and package = 'Bx' limit 1`;
  assert.equal(repo, "workflows", "jobs carry the same classification");
});

test("database sockets and concurrent copies leave a write its connection", () => {
  // Six open connections per Worker request. Each copy in progress holds a read; if those and
  // the idle database sockets take all six, no write can open and the request never finishes.
  assert.ok(DB_SOCKETS + COPIES < 6, `${DB_SOCKETS} sockets + ${COPIES} reads leave no connection for a write`);
});

test("storeBinaries: three copies at a time, results in input order, a missing one left out", async () => {
  const shas = await Promise.all([0, 1, 2, 3, 4, 5, 6].map((i) => blob(`concurrent ${i}`)));
  upstream.delete(shas[4]); // r-universe 404s it
  // The earlier binaries are the slower ones, so finishing order is not input order.
  let open = 0, most = 0;
  const slow = (async (u: string) => {
    open++; most = Math.max(most, open);
    const i = shas.findIndex((s) => u.endsWith(s));
    await new Promise((res) => setTimeout(res, (7 - i) * 5));
    open--;
    return ru(u);
  }) as typeof fetch;
  const bins = shas.map((s, i) => ({ os: "linux", r_minor: "4.6", arch: `a${i}`, filename: `x${i}.tar.gz`, sha256: s }));
  const kept = await storeBinaries({ BUCKET: store.bucket }, sql, bins, slow);
  assert.deepEqual(kept, bins.filter((_, i) => i !== 4));
  assert.equal(most, 3);
  for (const s of shas) assert.equal(store.objects.has(`cas/${s}`), s !== shas[4]);
});

test("jobRuns: each job once, a newer commit's failed build too, bad dates as none", () => {
  const runs = jobRuns([
    { Package: "a", Version: "1.0", _sha256: "s".repeat(64), RemoteRef: "RELEASE_3_24", RemoteSha: "c".repeat(40),
      _created: "2026-11-20T01:02:03Z", _expires: "2027-02-28T00:00:00.000Z",
      _jobs: [{ config: "source", r: "4.6.2", check: "OK", job: 11, time: 61.6, artifact: "901" },
        { config: "linux-release-x86_64", job: 12, artifact: "" }, { config: "wasm-release" }],
      _failure: { version: "1.1", commit: { id: "d".repeat(40) }, job: { config: "source", check: "FAILURE", job: 13, artifact: "903" } } },
    { Package: "b", Version: "2.0", RemoteRef: "HEAD", _created: "not a date", _jobs: [{ config: "source", job: 11 }] },
    { Package: "never", _failure: { job: null } },
  ], VERSIONS);
  assert.deepEqual(runs, [
    { job: 11, package: "a", version: "1.0", src_sha256: "s".repeat(64), config: "source", r: "4.6.2", check: "OK",
      time_s: 62, artifact: "901", bioc_version: "3.24", commit: "c".repeat(40), failure: false,
      built_at: "2026-11-20T01:02:03.000Z", expires_at: "2027-02-28T00:00:00.000Z" },
    { job: 12, package: "a", version: "1.0", src_sha256: "s".repeat(64), config: "linux-release-x86_64", r: null, check: null,
      time_s: null, artifact: null, bioc_version: "3.24", commit: "c".repeat(40), failure: false,
      built_at: "2026-11-20T01:02:03.000Z", expires_at: "2027-02-28T00:00:00.000Z" },
    { job: 13, package: "a", version: "1.1", src_sha256: null, config: "source", r: null, check: "FAILURE",
      time_s: null, artifact: "903", bioc_version: null, commit: "d".repeat(40), failure: true,
      built_at: null, expires_at: null },
  ]);
});

// #316's fixtures, as bioc-release reported them on 2026-12-16 with the poller's fields. BAGS
// never built a source: a failure-only record whose one job is also its _failure.job. Cepo still
// shows its 3.23 source (RemoteRef RELEASE_3_23) beside a 3.24 commit's failed build.
const BAGS_JOB = { job: 140433444047, time: 190, config: "source", r: "4.6.2", check: "ERROR", artifact: "15188645038" };
const BAGS_COMMIT = "4f226cbef5b9629f4ed5a8b90dbeb9db8fae3158";
const BAGS: ObsRecord = {
  _type: "failure", Package: "BAGS", _created: "2026-11-27T09:58:29.617Z", _jobs: [BAGS_JOB],
  _failure: { version: "2.54.0", commit: { id: BAGS_COMMIT }, job: BAGS_JOB },
};
const CEPO_JOB = { job: 140930043565, time: 275, config: "source", r: "4.6.2", check: "ERROR", artifact: "15256723116" };
const CEPO_COMMIT = "d486dd97a92891e4d98375447f97def3ef7e94a0";
const CEPO: ObsRecord = {
  Package: "Cepo", Version: "1.18.0", _sha256: "c51939e59c7fe0b7cd86f9366da0049a2081027e5e7717a436a4f345dbf3ea58",
  _status: "failure", RemoteRef: "RELEASE_3_23", RemoteSha: "e536185e38d71dbf135c3fa835fdf80aa1c2fdbc",
  _created: "2026-10-31T11:40:12.000Z", _expires: "2027-02-08T13:06:27.000Z", _bioc: [{ repository: "bioc" }],
  _jobs: [{ job: 124526529512, time: 316, config: "source", r: "4.6.1", check: "ERROR", artifact: "13041650723" }],
  _failure: { version: "1.20.0", commit: { id: CEPO_COMMIT }, job: CEPO_JOB },
};

test("jobRuns (#316): a failure-only record's job is the failure, and no failed build takes the older source's branch", () => {
  const runs = jobRuns([BAGS, CEPO], VERSIONS);
  // A source record's job that is also its _failure.job is the failure too.
  assert.equal(jobRuns([{ ...CEPO, _jobs: [CEPO_JOB] }], VERSIONS)[0].failure, true);
  assert.deepEqual(runs.map((x) => [x.job, x.package, x.failure, x.version, x.commit, x.check, x.bioc_version]), [
    [140433444047, "BAGS", true, "2.54.0", BAGS_COMMIT, "ERROR", null],
    [124526529512, "Cepo", false, "1.18.0", "e536185e38d71dbf135c3fa835fdf80aa1c2fdbc", "ERROR", "3.23"],
    [140930043565, "Cepo", true, "1.20.0", CEPO_COMMIT, "ERROR", null],
  ]);
});

test("observe: job_runs on first sight, then only last_obs_ts moves; captures queued for new jobs", async () => {
  const runs = async () => (await db.sql`select job::int, package, version, "check", artifact, failure, built_at,
    first_obs_ts, last_obs_ts from job_runs where universe = 'bioc' and job between 500 and 599 order by job`).map((x) => ({ ...x }));
  const queue = async () => (await db.sql`select job::int, kind, artifact, status from capture_queue
    where universe = 'bioc' and job between 500 and 599 order by job, kind`).map((x) => Object.values(x).join(" "));
  // On a branch no version is built from, so nothing is published: only the build record.
  const rec = (Package: string, o: Partial<ObsRecord>): ObsRecord => ({ Package, Version: "1.0", RemoteRef: "main", ...o });
  await observed("bioc", [
    rec("j1", { _jobs: [{ config: "source", check: "OK", job: 501, artifact: "a501" }, { config: "linux-devel-x86_64", job: 502 }],
      _failure: { version: "1.1", job: { config: "source", check: "FAILURE", job: 503, artifact: "a503" } } }),
  ]);
  assert.equal((await observe(env, sql, "bioc", { fetch: noNetwork })).status, "processed");
  const first = await runs();
  assert.deepEqual(first.map((x) => [x.job, x.failure, x.version]), [[501, false, "1.0"], [502, false, "1.0"], [503, true, "1.1"]]);
  assert.ok(first.every((x) => +x.first_obs_ts === +x.last_obs_ts));
  assert.deepEqual(await queue(), ["501 check a501 pending", "501 log  pending", "502 log  pending",
    "503 check a503 pending", "503 log  pending"]);

  // A later observation: 501 again (its verdict reported differently), 502 gone, 504 new.
  await db.sql`update capture_queue set status = 'done' where job = 501 and kind = 'log'`;
  await new Promise((res) => setTimeout(res, 5));
  await observed("bioc", [
    rec("j1", { Version: "1.2", _jobs: [{ config: "source", check: "WARNING", job: 501, artifact: "other" }, { config: "linux-devel-x86_64", job: 504 }] }),
  ]);
  const obs = (await db.sql`select obs_ts from observations where universe = 'bioc' order by obs_ts desc limit 1`)[0].obs_ts;
  assert.equal((await observe(env, sql, "bioc", { fetch: noNetwork })).status, "processed");
  // Observed again before it is processed: re-planned, not recorded again.
  await db.sql`update observations set processed_at = null where universe = 'bioc' and obs_ts = ${obs}`;
  await db.sql`delete from jobs where universe = 'bioc' and job = 504`;
  await observe(env, sql, "bioc", { fetch: noNetwork });
  assert.equal((await db.sql`select 1 from jobs where universe = 'bioc' and job = 504`).length, 0);
  const second = await runs();
  const [r501] = second, was = first[0];
  assert.deepEqual({ ...r501, last_obs_ts: was.last_obs_ts }, was, "nothing but last_obs_ts changes");
  assert.equal(+r501.last_obs_ts, +obs);
  assert.ok(r501.last_obs_ts > was.last_obs_ts);
  assert.deepEqual(+second[1].last_obs_ts, +first[1].last_obs_ts, "502 was not seen again");
  assert.deepEqual(second.map((x) => x.job), [501, 502, 503, 504]);
  assert.equal(+second[3].first_obs_ts, +obs);
  assert.deepEqual(await queue(), ["501 check a501 pending", "501 log  done", "502 log  pending",
    "503 check a503 pending", "503 log  pending", "504 log  pending"]);
  assert.deepEqual((await db.sql`select job::int from jobs where universe = 'bioc' order by config`).map((x) => x.job), [501]);
});

test("observe: a reverted observation is planned and recorded again as the newest", async () => {
  const before = (await db.sql`select last_obs_ts from job_runs where universe = 'bioc' and job = 502`)[0].last_obs_ts;
  await new Promise((res) => setTimeout(res, 5));
  // The first of the two observations above, reported again.
  await observed("bioc", [
    { Package: "j1", Version: "1.0", RemoteRef: "main",
      _jobs: [{ config: "source", check: "OK", job: 501, artifact: "a501" }, { config: "linux-devel-x86_64", job: 502 }],
      _failure: { version: "1.1", job: { config: "source", check: "FAILURE", job: 503, artifact: "a503" } } },
  ]);
  assert.equal((await observe(env, sql, "bioc", { fetch: noNetwork })).status, "processed");
  const [r] = await db.sql`select last_obs_ts from job_runs where universe = 'bioc' and job = 502`;
  assert.ok(r.last_obs_ts > before);
  assert.deepEqual((await db.sql`select job::int from jobs where universe = 'bioc' order by config`).map((x) => x.job), [502, 501]);
});

const VOCAB = (ref: string) => `https://raw.githubusercontent.com/Bioconductor/biocViews/${ref}/inst/dot/biocViewsVocab.dot`;
test("refresh: versions, then known names and the biocViews vocabulary per version r-universe builds; a 404 version keeps no names", async () => {
  const pkgs = (...names: string[]) => names.map((x) => `Package: ${x}\nVersion: 1.0\n`).join("\n");
  const pages: Record<string, string> = {
    "https://bioconductor.org/config.yaml": CONFIG,
    "https://cloud.r-project.org/src/contrib/PACKAGES": pkgs("Matrix", "ggplot2"),
    "https://bioconductor.org/packages/3.24/data/annotation/src/contrib/PACKAGES": pkgs("org.Hs.eg.db"),
    "https://bioconductor.org/packages/3.24/data/experiment/src/contrib/PACKAGES": pkgs("airway"),
    "https://bioconductor.org/packages/3.24/workflows/src/contrib/PACKAGES": pkgs("rnaseqGene"),
    "https://bioconductor.org/packages/3.24/books/src/contrib/PACKAGES": pkgs("OSCA"),
    [VOCAB("RELEASE_3_24")]: "digraph G {\nBiocViews -> Software;\nSoftware -> Technology;\n}",
    [VOCAB("devel")]: "digraph G {\nBiocViews -> Software;\nSoftware -> Technology;\nSoftware -> ShinyApps;\n}",
  };
  const f = (async (u: string) => (u in pages ? new Response(pages[u]) : new Response("", { status: 404 }))) as typeof fetch;
  const out = await refresh(sql, { fetch: f });
  assert.deepEqual(out.known, { "3.24": 6, "3.25": "not on bioconductor.org yet" });
  assert.deepEqual([...(await knownExternal(sql, "3.24"))!].sort(), ["Matrix", "OSCA", "airway", "ggplot2", "org.Hs.eg.db", "rnaseqGene"]);
  assert.equal(await knownExternal(sql, "3.25"), undefined);
  // The vocabulary at each version's branch: devel for the version the bioc universe builds.
  assert.deepEqual(out.vocab, { "3.24": 2, "3.25": 2 });
  assert.deepEqual(await biocViewsVocab(sql, "3.25"), { BiocViews: ["Software"], Software: ["Technology", "ShinyApps"] });
  // A failed or empty one keeps the previous.
  pages[VOCAB("RELEASE_3_24")] = "digraph G {}";
  delete pages[VOCAB("devel")];
  const noVocab = await refresh(sql, { fetch: f });
  assert.match(String(noVocab.vocab["3.24"]), /failed, previous vocabulary kept: .*no terms/);
  assert.match(String(noVocab.vocab["3.25"]), /failed, previous vocabulary kept: .*HTTP 404/);
  assert.deepEqual(await biocViewsVocab(sql, "3.24"), { BiocViews: ["Software"], Software: ["Technology"] });
  assert.equal((await biocViewsVocab(sql, "3.25"))!.Software.length, 2);
  // One Bioconductor source missing, or answering with no packages, keeps the previous names.
  const WF = "https://bioconductor.org/packages/3.24/workflows/src/contrib/PACKAGES";
  delete pages[WF];
  const missing = await refresh(sql, { fetch: f });
  assert.match(String(missing.known["3.24"]), /failed, previous names kept: workflows: no packages/);
  assert.equal((await knownExternal(sql, "3.24"))!.size, 6);
  pages[WF] = "";
  assert.match(String((await refresh(sql, { fetch: f })).known["3.24"]), /workflows: no packages/);
  assert.equal((await knownExternal(sql, "3.24"))!.size, 6);
  // So does an empty CRAN.
  pages[WF] = pkgs("rnaseqGene");
  pages["https://cloud.r-project.org/src/contrib/PACKAGES"] = "";
  const again = await refresh(sql, { fetch: f });
  assert.match(String(again.known["3.24"]), /failed/);
  assert.equal((await knownExternal(sql, "3.24"))!.size, 6);
  assert.deepEqual((await biocVersions(sql)).filter((v) => v.universe).map((v) => v.bioc_version), ["3.24", "3.25"]);
});

test("refresh: a version r-universe does not build gets its release branch's vocabulary once, if it has publications", async () => {
  await db.sql`delete from biocviews_vocab`;
  const src_sha256 = "9".repeat(64), old = VOCAB("RELEASE_3_23"), dot = "BiocViews -> Software;\n";
  await putCasObject(sql, { sha256: src_sha256, size_bytes: 1 });
  await putPackageVersion(sql, { src_sha256, package: "Old", version: "1.0", description: { Package: "Old", Version: "1.0" } });
  await publish(sql, { bioc_version: "3.23", repo: "bioc", src_sha256, origin: "bioconductor", archs: [] });
  const pages: Record<string, string> = {
    // 3.22 is known, and has no publications.
    "https://bioconductor.org/config.yaml": CONFIG.replace('  "3.23"', '  "3.22": "4.5"\n  "3.23"'),
    [VOCAB("RELEASE_3_24")]: dot, [VOCAB("devel")]: dot,
  };
  let asked: string[] = [];
  const run = async () => {
    asked = [];
    const { vocab } = await refresh(sql, { fetch: (async (u: string) => {
      if (u.includes("/biocViews/")) asked.push(u);
      return u in pages ? new Response(pages[u]) : new Response("", { status: 404 });
    }) as typeof fetch });
    return vocab;
  };
  // It fails alone, and is tried again by the next refresh.
  const failed = await run();
  assert.deepEqual([failed["3.24"], failed["3.25"]], [1, 1]);
  assert.match(String(failed["3.23"]), /^failed.*HTTP 404/);
  assert.equal(await biocViewsVocab(sql, "3.23"), undefined);
  pages[old] = dot;
  assert.deepEqual(await run(), { "3.23": 1, "3.24": 1, "3.25": 1 });
  assert.deepEqual(await biocViewsVocab(sql, "3.23"), { BiocViews: ["Software"] });
  assert.ok(asked.includes(old) && !asked.includes(VOCAB("RELEASE_3_22")));
  assert.deepEqual(await run(), { "3.24": 1, "3.25": 1 });
  assert.ok(!asked.includes(old), "loaded: not fetched again");
});

// A failed build's job log, as r-universe's workflow writes its inputs (shape of BAGS's and Cepo's).
const failedLog = (pkg: string, ref: string, branch: string) => [
  "2026-11-27T09:55:13.2877026Z ##[group] Inputs",
  "2026-11-27T09:55:13.2878104Z   universe: bioc-release",
  `2026-11-27T09:55:13.2879270Z   repository: https://github.com/bioc/${pkg}`,
  `2026-11-27T09:55:13.2880641Z   ref: ${ref}`,
  "2026-11-27T09:55:13.2885514Z   variables: {",
  `  "UPSTREAMBRANCH": "${branch}",`,
  "}",
  `2026-11-27T09:56:59.5432265Z   UPSTREAMBRANCH: ${branch}`,
  "2026-11-27T09:58:29.1000000Z ERROR: package build failed",
].join("\n");

test("#316 repair: BAGS and Cepo, as stored before the fix, end up under 3.24 from their own logs; nothing published", async () => {
  // An unresolvable one: its log names another commit, so its version stays unknown.
  const UNRES_JOB = { job: 140000000001, config: "source", r: "4.6.2", check: "ERROR", artifact: "1" };
  const UNRES: ObsRecord = { _type: "failure", Package: "Unres", _jobs: [UNRES_JOB],
    _failure: { version: "1.0.0", commit: { id: "a".repeat(40) }, job: UNRES_JOB } };
  const fx = await source("bioc-release", "Fx", "1.0");
  await observed("bioc-release", [fx, BAGS, CEPO, UNRES]);
  assert.equal((await observe(env, sql, "bioc-release", { fetch: noNetwork })).status, "processed");
  assert.ok((await current("3.24")).includes("bioc/Fx@1.0"));
  // The rows as the code before #316 left them: BAGS's job recorded as a build, Cepo's failure
  // under its retained source's 3.23. Their logs were captured.
  await db.sql`update job_runs set failure = false, version = null, commit = null, bioc_version = null
    where job = ${BAGS_JOB.job}`;
  await db.sql`update job_runs set bioc_version = '3.23' where job = ${CEPO_JOB.job}`;
  await db.sql`update capture_queue set status = 'done', done_at = now()
    where job in (${BAGS_JOB.job}, ${CEPO_JOB.job}, ${UNRES_JOB.job})`;
  await store.bucket.put(`logs/bioc-release/${BAGS_JOB.job}.txt`, failedLog("BAGS", BAGS_COMMIT, "RELEASE_3_24"));
  await store.bucket.put(`logs/bioc-release/${CEPO_JOB.job}.txt`, failedLog("Cepo", CEPO_COMMIT, "RELEASE_3_24"));
  await store.bucket.put(`logs/bioc-release/${UNRES_JOB.job}.txt`, failedLog("Unres", "b".repeat(40), "RELEASE_3_24"));
  assert.equal(await packageDoc(sql, "3.24", "BAGS"), null, "the bug: no 3.24 lookup");
  const revision = async () => (await db.sql`select revision::int from version_revisions where bioc_version = '3.24'`)[0].revision;
  const pubs = async () => (await db.sql`select count(*)::int as n from publications`)[0].n;
  const [rev0, pubs0] = [await revision(), await pubs()];

  // The repair: migration 0013, then the cron's observe and capture.
  await db.sql.unsafe(MIGRATIONS.find((m) => m.id === "0013_failed_build_versions")!.sql);
  const again = await observe(env, sql, "bioc-release", { fetch: noNetwork });
  assert.deepEqual([again.status, again.published, again.topped_up], ["processed", [], 0]);
  assert.deepEqual([await revision(), await pubs()], [rev0, pubs0], "re-processing publishes nothing and takes no revision");
  const calls: string[] = [];
  const github = (async (u: string) => { calls.push(u); return new Response("", { status: 404 }); }) as typeof fetch;
  await drain({ BUCKET: store.bucket, GITHUB_TOKEN: "t" }, sql, { fetch: github, logs: 200, checks: 0 });
  for (const j of [BAGS_JOB.job, CEPO_JOB.job, UNRES_JOB.job])
    assert.ok(!calls.some((u) => u.includes(String(j))), `job ${j}'s log was read from the bucket, not GitHub`);

  // Discoverable by release and package: job, verdict, commit, and the captured output by job id.
  const bags = await packageDoc(sql, "3.24", "BAGS");
  assert.deepEqual([bags!.repo, bags!.current, bags!.history], ["bioc", null, []], "no publication inferred");
  assert.deepEqual(bags!.checks!.failure,
    { version: "2.54.0", commit: BAGS_COMMIT, job: BAGS_JOB.job, config: "source", check: "ERROR" });
  const cepo = await packageDoc(sql, "3.24", "Cepo");
  assert.deepEqual([cepo!.current, cepo!.history], [null, []]);
  assert.deepEqual(cepo!.checks!.failure,
    { version: "1.20.0", commit: CEPO_COMMIT, job: CEPO_JOB.job, config: "source", check: "ERROR" });
  const job = async (j: number) => (await jobDoc(sql, j)) as unknown as
    { bioc_version: string | null; branch: string | null; failure: boolean; captured: { log: string | null } };
  for (const j of [BAGS_JOB.job, CEPO_JOB.job]) {
    const doc = await job(j);
    assert.deepEqual([doc.bioc_version, doc.branch, doc.failure, doc.captured.log], ["3.24", "RELEASE_3_24", true, "done"]);
  }
  // Cepo's retained source build stays 3.23's, and 3.23 holds no failure of Cepo's.
  assert.equal((await job(124526529512)).bioc_version, "3.23");
  assert.equal((await db.sql`select 1 from job_runs where failure and bioc_version = '3.23'`).length, 0);
  // Unresolved: explicitly unknown, under no version.
  const unres = await job(UNRES_JOB.job);
  assert.deepEqual([unres.bioc_version, unres.branch, unres.failure], [null, null, true]);
  assert.equal(await packageDoc(sql, "3.24", "Unres"), null);
  assert.ok(!(await current("3.24")).some((p) => /BAGS|Cepo|Unres/.test(p)));
});

// #261's fixtures, as r-universe reported them on 2026-12-16 (jobs, versions and branches from
// the reconciliation; commits and the TCGAWorkflow job made up). Each is a failed build that
// r-universe rebuilt after the files were written.
const fail = (pkg: string, job: number, version: string, commit: string, o: Partial<ObsRecord> = {}): ObsRecord => {
  const j = { job, time: 200, config: "source", r: "4.6.2", check: "ERROR", artifact: String(job + 1) };
  return { _type: "failure", Package: pkg, _jobs: [j], _failure: { version, commit: { id: commit }, job: j }, ...o };
};
const RELEASE_FAILURES: ObsRecord[] = [
  fail("SingleMoleculeFootprinting", 153426473087, "2.8.0", "1".repeat(40)),
  fail("HMP2Data", 153426643868, "1.28.0", "2".repeat(40)),
  // A retained 3.23 source beside its 3.24 commit's failure.
  { ...fail("spatialLIBD", 153426709924, "1.26.1", "3".repeat(40)), _type: undefined, Version: "1.24.0",
    _sha256: "f".repeat(64), _status: "failure", RemoteRef: "RELEASE_3_23", _bioc: [{ repository: "bioc" }],
    _jobs: [{ job: 124000000001, config: "source", r: "4.6.1", check: "ERROR" }] },
  // In the manifest's workflows, and published in no version: still bioc (#301 §5).
  fail("TCGAWorkflow", 153426700001, "1.36.0", "4".repeat(40)),
];
const DEVEL_FAILURES: ObsRecord[] = [
  fail("mosaicsExample", 153426636169, "1.53.0", "5".repeat(40)),
  fail("shinyMethylData", 153426657524, "1.35.0", "6".repeat(40)),
];

test("#261: a failure-only package files under its newest publication's repository; capture lists it at once", async () => {
  // Earlier publications: HMP2Data and the 3.25 two in data/experiment, SingleMoleculeFootprinting in bioc.
  for (const [i, pkg, version, repo, v] of [[1, "HMP2Data", "1.26.0", "data/experiment", "3.23"],
    [2, "mosaicsExample", "1.52.0", "data/experiment", "3.24"], [3, "shinyMethylData", "1.34.0", "data/experiment", "3.24"],
    [4, "SingleMoleculeFootprinting", "2.6.0", "bioc", "3.23"]] as const) {
    const s = String(i).repeat(2).padEnd(64, "0");
    await putCasObject(sql, { sha256: s, size_bytes: 1 });
    await putPackageVersion(sql, { src_sha256: s, package: pkg, version, description: { Package: pkg, Version: version } });
    await publish(sql, { bioc_version: v, repo, src_sha256: s, origin: "bioconductor", archs: [] });
  }
  await db.sql`insert into repo_writer (leased_until) values ('epoch')`;
  const checks = (v: string, repo: string) => {
    const o = store.objects.get(`packages/${v}/${repo}/checks.json`);
    return o ? Object.keys(JSON.parse(new TextDecoder().decode(o.bytes)).packages) : [];
  };
  await observed("bioc-release", RELEASE_FAILURES);
  await observed("bioc", DEVEL_FAILURES);
  for (const u of ["bioc-release", "bioc"])
    assert.equal((await observe(env, sql, u, { fetch: noNetwork })).status, "processed");
  await writeDue(store.bucket, sql);
  // Not yet attributed: in no checks.json, and counted unresolved.
  assert.ok(!checks("3.24", "data/experiment").includes("HMP2Data"));
  assert.deepEqual((await statusSnapshot(sql)).unresolved_failures,
    [{ universe: "bioc", count: 2 }, { universe: "bioc-release", count: 4 }]);
  // The failures' jobs rows: the newest publication's repository, else bioc.
  assert.deepEqual(Object.fromEntries((await db.sql`select package, repo from jobs where package in
      ('HMP2Data', 'SingleMoleculeFootprinting', 'TCGAWorkflow', 'mosaicsExample', 'shinyMethylData')`)
    .map((x) => [x.package, x.repo])), {
    HMP2Data: "data/experiment", SingleMoleculeFootprinting: "bioc", TCGAWorkflow: "bioc",
    mosaicsExample: "data/experiment", shinyMethylData: "data/experiment",
  });

  // The logs, as GitHub serves them, naming each failure's own commit and branch.
  const logs = new Map<string, string>();
  for (const [u, recs, branch] of [["bioc-release", RELEASE_FAILURES, "RELEASE_3_24"], ["bioc", DEVEL_FAILURES, ""]] as const)
    for (const r of recs)
      logs.set(`https://api.github.com/repos/r-universe/${u}/actions/jobs/${r._failure!.job!.job}/logs`,
        failedLog(r.Package!, r._failure!.commit!.id!, branch));
  const github = (async (u: string) => {
    const t = logs.get(u);
    return t ? new Response(t, { headers: { "content-length": String(Buffer.byteLength(t)) } }) : new Response("", { status: 404 });
  }) as typeof fetch;
  const drained = await drain({ BUCKET: store.bucket, GITHUB_TOKEN: "t" }, sql, { fetch: github, logs: 200, checks: 0 });
  assert.ok(drained.status === "drained");
  assert.deepEqual(drained.touched.map((t) => t.join("/")).sort(), ["3.24/bioc", "3.24/data/experiment", "3.25/data/experiment"]);
  await writeDue(store.bucket, sql);

  // Listed without waiting for r-universe's feed to change, each under its repository.
  assert.ok(checks("3.24", "data/experiment").includes("HMP2Data"));
  assert.deepEqual(["SingleMoleculeFootprinting", "TCGAWorkflow", "spatialLIBD"].filter((p) => checks("3.24", "bioc").includes(p)),
    ["SingleMoleculeFootprinting", "TCGAWorkflow", "spatialLIBD"]);
  assert.deepEqual(["mosaicsExample", "shinyMethylData"].filter((p) => checks("3.25", "data/experiment").includes(p)),
    ["mosaicsExample", "shinyMethylData"]);
  const hmp = await packageDoc(sql, "3.24", "HMP2Data");
  assert.deepEqual([hmp!.repo, hmp!.checks!.failure!.job, hmp!.checks!.failure!.version],
    ["data/experiment", 153426643868, "1.28.0"]);
  assert.deepEqual((await statusSnapshot(sql)).unresolved_failures,
    [{ universe: "bioc", count: 0 }, { universe: "bioc-release", count: 0 }]);

  // With no jobs row to say, checkRows falls back on the newest publication itself.
  await db.sql`delete from jobs where package = 'HMP2Data'`;
  assert.equal((await packageDoc(sql, "3.24", "HMP2Data"))!.repo, "data/experiment");
});

// ---------- builds that wait for a dependency (#387) ----------

// 3.24, whose known external names the refresh test above has set.
const copies = (o: Parameters<typeof copyWaiting>[2] = {}) => copyWaiting(env, sql, { fetch: ru, ...o });
const waitingFiles = async (pkg: string) => (await db.sql`select f.wanted, f.sha256, f.attempts, f.last_error, b.waiting, b.replaced_at
  from waiting_files f join waiting_builds b using (bioc_version, package, src_sha256) where package = ${pkg}
  order by b.first_seen_at, f.wanted <> f.src_sha256, f.wanted`).map((x) => ({ ...x }));
const win = (sha256: string, version = "1.0") => ({ _jobs: [...OK, { config: "windows-release-x86_64", r: "4.6.2", check: "OK" }],
  _binaries: [{ os: "win", r: "4.6.2", version, status: "success", check: "OK", fileid: `x/${sha256}`, arch: "x86_64" }] });
const observe324 = async (records: ObsRecord[]) => {
  await observed("bioc-release", records);
  return observe(env, sql, "bioc-release", { fetch: ru });
};
const due = async (days: number) => (await dueFiles(sql, new Date(Date.now() + days * 864e5))).map((d) => d.key.slice(4));

test("a good build blocked by a dependency for more than 90 days keeps its files, and is published from our copy when it arrives", async () => {
  const winSha = await blob("Waiter's win build");
  const waiter = await source("bioc-release", "Waiter", "1.0", { imports: ["Lateq"], ...win(winSha) });
  const published = async () => (await db.sql`select count(*)::int as n from publications`)[0].n;
  const before = await published();
  const res = await observe324([waiter]);
  assert.deepEqual([res.status, res.published, res.remaining], ["processed", [], 0], "the copy still to be made holds up nothing");
  const decisions = async () => (await db.sql`select id::int, propagate, reasons from gate_decisions where package = 'Waiter' order by id`).map((x) => ({ ...x }));
  const decided = await decisions();
  assert.deepEqual([decided.length, decided[0].propagate, decided[0].reasons.at(-1).rule], [1, false, "deps"]);
  assert.deepEqual((await statusSnapshot(sql)).waiting_copies, [{ bioc_version: "3.24", builds: 1, builds_copied: 0, files: 2, files_copied: 0,
    files_failing: 0, bytes_copied: 0 }]);

  assert.deepEqual(await copies(), { copied: 2, gone: 0, failed: [] });
  const size = upstream.get(waiter._sha256!)!.length + upstream.get(winSha)!.length;
  assert.deepEqual((await statusSnapshot(sql)).waiting_copies, [{ bioc_version: "3.24", builds: 1, builds_copied: 1, files: 2, files_copied: 2,
    files_failing: 0, bytes_copied: size }]);
  assert.deepEqual((await waitingFiles("Waiter")).map((x) => x.sha256), [waiter._sha256, winSha]);
  assert.deepEqual([await published(), await decisions()], [before, decided], "copying publishes and decides nothing");
  assert.equal((await db.sql`select 1 from package_versions where package = 'Waiter'`).length, 0);
  assert.deepEqual(await copies(), { copied: 0, gone: 0, failed: [] });

  // r-universe loses the files, and more than 90 days pass.
  for (const s of [waiter._sha256!, winSha]) upstream.delete(s);
  await db.sql`update waiting_builds set first_seen_at = now() - interval '200 days' where package = 'Waiter'`;
  await db.sql`update cas_objects set created_at = now() - interval '200 days'`;
  const kept = (list: string[]) => ![waiter._sha256!, winSha].some((s) => list.includes(s));
  assert.ok(kept(await due(0)) && kept(await due(1000)));

  fetched.length = 0;
  const dep = await source("bioc-release", "Lateq", "1.0");
  const done = await observe324([waiter, dep]);
  assert.deepEqual([done.status, done.published!.map((p) => p.package), done.failed], ["processed", ["Lateq", "Waiter"], []]);
  assert.ok(!fetched.some((u) => u.endsWith(waiter._sha256!) || u.endsWith(winSha)), "r-universe was not asked for them");
  assert.deepEqual((await db.sql`select a.sha256 from published_artifacts a join publications p on p.id = a.publication_id
    where p.package = 'Waiter' and p.superseded_at is null`).map((x) => x.sha256), [winSha]);
  assert.deepEqual((await statusSnapshot(sql)).waiting_copies, []);
  assert.ok(kept(await due(1000)), "nothing replaced it");
});

test("copyWaiting: a failed copy is tried again later, one that is gone too, and neither holds up another", async () => {
  await db.sql`delete from waiting_builds`;
  const recs = [];
  for (const p of ["Wa", "Wb", "Wc", "Wd", "We"]) recs.push(await source("bioc-release", p, "1.0", { imports: ["ghost"] }));
  assert.equal((await observe324(recs)).status, "processed");
  const [a, b] = recs.map((x) => x._sha256!), gone = upstream.get(b)!;
  upstream.delete(b);
  const broken = (async (u: string) => (u.endsWith(a) ? new Response("", { status: 503 }) : ru(u))) as typeof fetch;
  // The first batch has all three outcomes, and a failure ends the call.
  const first = await copies({ fetch: broken });
  assert.deepEqual([first.copied, first.gone, first.failed.map((x) => x.sha256)], [1, 1, [a]]);
  assert.match(first.failed[0].error, /HTTP 503/);
  assert.deepEqual(await copies({ fetch: broken }), { copied: 2, gone: 0, failed: [] }, "not those two: they are not due yet");
  const [s] = (await statusSnapshot(sql)).waiting_copies;
  assert.deepEqual([s.builds, s.builds_copied, s.files_copied, s.files_failing], [5, 3, 3, 2]);
  const next = async (p: string) => (await db.sql`select attempts, round(extract(epoch from next_attempt_at - now()) / 60)::int as minutes
    from waiting_files where package = ${p}`)[0];
  assert.deepEqual({ ...await next("Wa") }, { attempts: 1, minutes: 15 });
  upstream.set(b, gone);
  await db.sql`update waiting_files set next_attempt_at = now()`;
  assert.deepEqual((await copies({ fetch: broken, files: 1 })).failed.length, 1);
  assert.deepEqual({ ...await next("Wa") }, { attempts: 2, minutes: 30 });
  await db.sql`update waiting_files set next_attempt_at = now()`;
  assert.deepEqual(await copies(), { copied: 2, gone: 0, failed: [] });
  assert.deepEqual((await waitingFiles("Wa")).map((x) => [x.sha256, x.last_error]), [[a, null]]);
});

test("copyWaiting: within its budget and time, three at a time, and only while the build waits", async () => {
  await db.sql`delete from waiting_builds`;
  const recs: ObsRecord[] = [];
  for (let i = 0; i < 7; i++) recs.push(await source("bioc-release", `Vw${i}`, "1.0", { imports: ["ghost"] }));
  await observe324(recs);
  assert.deepEqual(await copies({ until: Date.now() }), { copied: 0, gone: 0, failed: [] });
  assert.equal((await db.sql`select 1 from waiting_files where attempts > 0`).length, 0, "no attempt is counted for what was not begun");
  let open = 0, most = 0;
  const slow = (async (u: string) => {
    most = Math.max(most, ++open);
    await new Promise((res) => setTimeout(res, 5));
    open--;
    return ru(u);
  }) as typeof fetch;
  assert.equal((await copies({ files: 4, fetch: slow })).copied, 4);
  assert.equal(most, COPIES);
  assert.ok(FILES_PER_TICK < 100);
  // Of the three left, one no longer needs what is missing and is published, one has another file, one is as it was.
  const waits = (await db.sql`select package from waiting_files where sha256 is null order by package`).map((x) => x.package);
  const extra = await blob("a win build that came later");
  await observe324(recs.map((x) => x.Package === waits[0] ? { ...x, _dependencies: [] }
    : x.Package === waits[1] ? { ...x, ...win(extra) } : x));
  assert.equal((await copies()).copied, 3);
  assert.deepEqual((await waitingFiles(waits[0])).map((x) => [x.sha256, x.waiting]), [[null, false]]);
  assert.equal((await waitingFiles(waits[1])).length, 2);
  // Gone from r-universe's record before it was copied: forgotten.
  const lost = "d".repeat(64);
  await observe324(recs.map((x) => (x.Package === waits[1] ? { ...x, ...win(lost) } : x)));
  assert.deepEqual((await copies()).gone, 1);
  await observe324(recs);
  assert.ok(!(await waitingFiles(waits[1])).some((x) => x.wanted === lost));
  assert.ok((await waitingFiles(waits[1])).some((x) => x.sha256 === extra), "a copied one is kept with its build");
});

test("a waiting build is replaced when r-universe shows another, also one that fails, and not when it shows none", async () => {
  await db.sql`delete from waiting_builds`;
  const one = await source("bioc-release", "Repl", "1.0", { imports: ["ghost"] });
  await observe324([one]);
  await copies();
  await observe324([await source("bioc-release", "Other", "1.0")]);
  assert.deepEqual((await waitingFiles("Repl")).map((x) => [x.waiting, x.replaced_at]), [[true, null]], "not shown: as it was");
  const two = await source("bioc-release", "Repl", "1.1", { imports: ["ghost"], _jobs: [{ config: "source", r: "4.6.2", check: "ERROR" }] });
  await observe324([two]);
  const [x] = await waitingFiles("Repl");
  assert.deepEqual([x.waiting, Date.now() - +x.replaced_at < 60_000], [false, true]);
  assert.ok(!(await due(FILE_DAYS - 1)).includes(one._sha256!));
  assert.ok((await due(FILE_DAYS + 1)).includes(one._sha256!));
  await observe324([{ ...two, _filesize: 1 }]);
  assert.equal(+(await waitingFiles("Repl"))[0].replaced_at, +x.replaced_at, "since the first time");
  await observe324([one]);
  assert.deepEqual((await waitingFiles("Repl")).map((y) => [y.waiting, !y.replaced_at]), [[true, true], [false, false]], "shown again");
});

test("observe: an observation processed before waiting builds were recorded is planned once more; a failure to record them loses nothing", async () => {
  await db.sql`delete from waiting_builds`;
  await db.sql`update observations set waiting_at = null`;
  assert.equal((await db.sql`select 1 from observations where processed_at is null and universe = 'bioc-release'`).length, 0);
  assert.equal((await observe(env, sql, "bioc-release", { fetch: ru })).status, "processed");
  assert.equal((await waitingFiles("Repl")).length, 1);
  assert.equal((await observe(env, sql, "bioc-release", { fetch: ru })).status, "unchanged");
  await db.sql`alter table waiting_files rename to waiting_files_away`;
  const fine = await source("bioc-release", "Fine", "1.0");
  try {
    await assert.rejects(observe324([fine]), /waiting_files/);
    assert.ok((await current("3.24")).includes("bioc/Fine@1.0"));
    assert.equal((await db.sql`select 1 from observations where processed_at is null and universe = 'bioc-release'`).length, 0, "published, and processed");
  } finally {
    await db.sql`alter table waiting_files_away rename to waiting_files`;
  }
  assert.equal((await observe(env, sql, "bioc-release", { fetch: ru })).status, "processed");
});

// A client on which `meanwhile` runs when observe() has published what it planned, right before it marks the observation processed.
const beforeProcessed = (meanwhile: () => Promise<unknown>) => new Proxy(sql, {
  apply: (t, self, args) => String(args[0]).includes("update observations set processed_at")
    ? meanwhile().then(() => Reflect.apply(t, self, args)) : Reflect.apply(t, self, args),
}) as typeof sql;

// The first call has planned `records` and is held up there while `meanwhile` runs, then finishes.
const heldUp = async (records: ObsRecord[], meanwhile: () => Promise<unknown>) => {
  await observed("bioc-release", records);
  return observe(env, beforeProcessed(meanwhile), "bioc-release", { fetch: ru });
};
const states = async (pkg: string) => (await db.sql`select version, waiting, replaced_at is not null as replaced from waiting_builds
  where package = ${pkg} order by version`).map((x) => [x.version, x.waiting, x.replaced]);

test("an older observation that finishes late leaves the waiting builds as the newer one recorded them", async () => {
  await db.sql`delete from waiting_builds`;
  const [one, two, three] = [await source("bioc-release", "Late", "1.0", { imports: ["ghost"] }),
    await source("bioc-release", "Late", "1.1", { imports: ["ghost"] }), await source("bioc-release", "Late", "1.2", { imports: ["ghost"] })];
  await observe324([one]);
  await heldUp([one, await source("bioc-release", "Other", "1.0")], () => observe324([two]));
  assert.deepEqual(await states("Late"), [["1.0", false, true], ["1.1", true, false]]);
  assert.equal((await observe(env, sql, "bioc-release", { fetch: ru })).status, "unchanged");
  // A newer one that is only archived has recorded nothing yet, so this one still counts: its build could be lost before it is listed.
  await heldUp([three], () => observed("bioc-release", [two]));
  assert.deepEqual(await states("Late"), [["1.0", false, true], ["1.1", false, true], ["1.2", true, false]]);
  await observe(env, sql, "bioc-release", { fetch: ru });
  assert.deepEqual(await states("Late"), [["1.0", false, true], ["1.1", true, false], ["1.2", false, true]], "r-universe went back to 1.1");
});

test("of two calls on one observation, the one that planned last says what waits, whichever finishes last", async () => {
  await db.sql`delete from waiting_builds`;
  const twice = await source("bioc-release", "Twice", "1.0", { imports: ["latecomer"] });
  await heldUp([twice], async () => {
    await db.sql`insert into known_external_deps values ('3.24', 'latecomer')`;
    assert.deepEqual((await observe(env, sql, "bioc-release", { fetch: ru })).published!.map((p) => p.package), ["Twice"]);
  });
  assert.deepEqual(await states("Twice"), []);
});

// ---------- a dependency that arrives without a new observation (#230) ----------

test("observe: a two-level chain is published once its bottom is seeded, with no new observation", async () => {
  await setKnownExternal(sql, "3.24", ["Matrix"]);
  // affycoretools' case: r-universe cannot build what the chain rests on.
  const digest = await observed("bioc-release", [
    await source("bioc-release", "Top", "1.0", { imports: ["Middle"] }),
    await source("bioc-release", "Middle", "1.0", { imports: ["Bottom"] }),
    await source("bioc-release", "Bottom", "1.0", { _jobs: [{ config: "linux-release-x86_64", r: "4.6.2", check: "ERROR" }] }),
  ]);
  const look = (limit?: number) => observe(env, sql, "bioc-release", { fetch: ru, limit });
  assert.deepEqual([(await look()).published, (await look()).status], [[], "unchanged"]);
  const [blocked] = await db.sql`select reasons from gate_decisions where package = 'Middle' order by id desc limit 1`;
  assert.match(blocked.reasons.find((x: { rule: string; ok: boolean }) => x.rule === "deps" && !x.ok).detail, /Bottom/);

  const seed = async (bioc_version: string, version: string, origin: "bioconductor" | "r-universe") => {
    const src_sha256 = sha(new TextEncoder().encode(`Bottom ${version}`));
    await putCasObject(sql, { sha256: src_sha256, size_bytes: 1 });
    await putPackageVersion(sql, { src_sha256, package: "Bottom", version, description: { Package: "Bottom", Version: version } });
    return publish(sql, { bioc_version, repo: "bioc", src_sha256, origin, archs: [] });
  };
  await seed("3.23", "1.0", "bioconductor");
  await seed("3.25", "1.0", "bioconductor");
  assert.equal((await look()).status, "unchanged", "another version's publication");
  const observations = async () => (await statusSnapshot(sql)).observations;
  const before = await observations();
  await seed("3.24", "1.0", "bioconductor");
  assert.deepEqual(await observations(), before, "/status still has it processed, so its age is no lag");
  const again = async (limit?: number) => { const r = await look(limit); return [r.digest, r.status, r.published!.map((p) => p.package)]; };
  assert.deepEqual(await again(1), [digest, "partial", ["Middle"]]);
  assert.deepEqual(await again(), [digest, "processed", ["Top"]], "what the limit left is not forgotten");
  assert.equal((await look()).status, "unchanged", "its own publications do not have it planned again");
  assert.equal((await seed("3.24", "1.0", "bioconductor")).changed, false);
  assert.equal((await look()).status, "unchanged", "nor does publishing what is there");
  await seed("3.24", "1.1", "r-universe");
  assert.equal((await look()).status, "unchanged", "nor r-universe's build, which only observe() publishes");
});

test("observe: a new external name publishes what waits for it, with no new observation, and another version's plans nothing", async () => {
  await setKnownExternal(sql, "3.24", ["Matrix", "oldCran"]);
  await observed("bioc-release", [await source("bioc-release", "NeedsCran", "1.0", { imports: ["newCran"] })]);
  const look = () => observe(env, sql, "bioc-release", { fetch: ru });
  assert.deepEqual([(await look()).published, (await look()).status], [[], "unchanged"]);
  await setKnownExternal(sql, "3.25", ["newCran"]);
  assert.equal((await look()).status, "unchanged");
  await setKnownExternal(sql, "3.24", ["Matrix", "newCran"]);
  assert.deepEqual([...(await knownExternal(sql, "3.24"))!].sort(), ["Matrix", "newCran"]);
  assert.deepEqual((await look()).published!.map((p) => p.package), ["NeedsCran"]);
  assert.equal((await look()).status, "unchanged");
});

test("observe: the next refresh makes up for a name that the Worker of before 0026 wrote", async () => {
  await setKnownExternal(sql, "3.24", ["Matrix"]);
  await observed("bioc-release", [await source("bioc-release", "Rollout", "1.0", { imports: ["rolloutCran"] })]);
  const look = () => observe(env, sql, "bioc-release", { fetch: ru });
  assert.deepEqual((await look()).published, []);
  await db.sql`insert into known_external_deps values ('3.24', 'rolloutCran')`; // as it did: nothing says to plan again
  assert.equal((await look()).status, "unchanged");
  await setKnownExternal(sql, "3.24", ["Matrix", "rolloutCran"]); // the same names
  assert.deepEqual((await look()).published!.map((p) => p.package), ["Rollout"]);
  assert.equal((await look()).status, "unchanged");
});

test("observe: planned again, it is so until what waits is recorded too", async () => {
  await db.sql`delete from waiting_builds`;
  await setKnownExternal(sql, "3.24", ["Matrix"]);
  await observed("bioc-release", [await source("bioc-release", "Unlisted", "1.0", { imports: ["unlistedCran"] })]);
  const look = () => observe(env, sql, "bioc-release", { fetch: ru });
  await look();
  assert.deepEqual(await states("Unlisted"), [["1.0", true, false]]);
  await setKnownExternal(sql, "3.24", ["Matrix", "unlistedCran"]);
  await db.sql`alter table waiting_files rename to waiting_files_away`;
  try {
    await assert.rejects(look(), /waiting_files/);
  } finally {
    await db.sql`alter table waiting_files_away rename to waiting_files`;
  }
  assert.ok((await current("3.24")).includes("bioc/Unlisted@1.0"));
  assert.deepEqual(await states("Unlisted"), [["1.0", true, false]]);
  assert.equal((await look()).status, "processed");
  assert.deepEqual(await states("Unlisted"), [["1.0", false, false]]);
  assert.equal((await look()).status, "unchanged");
});

test("observe: a dependency that arrives while it runs is planned by the next call", async () => {
  await setKnownExternal(sql, "3.24", ["Matrix"]);
  await observed("bioc-release", [await source("bioc-release", "Overlap", "1.0", { imports: ["lateCran"] })]);
  // Committed after the call read what the gate goes by, and before it marks the observation processed: once
  // in the observation's first plan, and once in a plan that an earlier change asked for.
  const during = (names: string[]) =>
    observe(env, beforeProcessed(() => setKnownExternal(sql, "3.24", names)), "bioc-release", { fetch: ru });
  assert.deepEqual((await during(["Matrix", "other"])).published, []);
  assert.deepEqual((await during(["Matrix", "lateCran"])).published, []);
  const look = () => observe(env, sql, "bioc-release", { fetch: ru });
  assert.deepEqual((await look()).published!.map((p) => p.package), ["Overlap"]);
  assert.equal((await look()).status, "unchanged");
});
