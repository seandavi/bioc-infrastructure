// The candidates against a real database and an in-memory bucket.
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import app from "./index.ts";
import { candidates, rebuilds, refreshCandidates } from "./candidates.ts";
import { parseDcf } from "./dcf.ts";
import { writeDue } from "./due.ts";
import { dueRepos, publish, putCasObject, putPackageVersion } from "./store.ts";
import type { BinaryIn } from "./store.ts";
import { testDb } from "./testdb.ts";
import { testBucket } from "./testr2.ts";

const db = await testDb(), sql = db.sql, tmp = mkdtempSync(join(tmpdir(), "candidates-"));
after(async () => { await db.close(); rmSync(tmp, { recursive: true, force: true }); });
let store = testBucket();
beforeEach(async () => {
  store = testBucket();
  await sql`truncate cas_objects, build_runs, waiting_builds, bioc_versions, repo_writes, pointer_sync cascade`;
  await sql`insert into bioc_versions (bioc_version, r_minor, role, universe) values
    ('3.23', '4.6', null, null), ('3.24', '4.6', 'release', 'bioc-release'), ('3.25', '4.7', 'devel', 'bioc')`;
  await sql`insert into repo_writer values (true, now()) on conflict (one) do update set leased_until = now()`;
});

const sha = (b: string | Uint8Array) => createHash("sha256").update(b).digest("hex");
async function blob(bytes: string | Uint8Array): Promise<string> {
  const s = sha(bytes);
  await store.bucket.put(`cas/${s}`, bytes);
  await putCasObject(sql, { sha256: s, md5: createHash("md5").update(bytes).digest("hex"), size_bytes: bytes.length });
  return s;
}
function tarball(pkg: string, version: string, desc: string): Uint8Array {
  const d = join(tmp, sha(pkg + version + desc));
  mkdirSync(join(d, pkg), { recursive: true });
  writeFileSync(join(d, pkg, "DESCRIPTION"), `Package: ${pkg}\nVersion: ${version}\nLicense: MIT\n${desc}`);
  return execFileSync("tar", ["-czf", "-", "--owner=0", "--group=0", "-C", d, pkg]);
}

type O = { v?: string; desc?: string; configs?: Record<string, string>; reasons?: string[]; record?: object; began?: string; commit?: string };
// A pushed build; configs: config -> verdict, each with a binary unless the source failed.
async function pushed(run: number, pkg: string, version: string, o: O = {}): Promise<Record<string, string>> {
  const v = o.v ?? "3.25", r = v === "3.25" ? "4.7.0" : "4.6.2", files: Record<string, string> = {};
  const ok = (o.configs?.source ?? "OK") === "OK";
  if (ok) files.source = await blob(tarball(pkg, version, o.desc ?? "NeedsCompilation: yes\n"));
  const jobs = Object.entries({ source: "OK", ...o.configs }).map(([config, verdict]) => ({ config, verdict, started_at: o.began ?? "2026-12-25T00:00:00Z" }));
  const record = { status: ok ? "ok" : "failed:source", source: { commit: o.commit ?? "c".repeat(40) }, skip: null, jobs, ...o.record };
  await sql`insert into build_runs (gh_repo, run_id, run_attempt, builder, status, trust, reasons, package, version, bioc_version, src_sha256, record, received_at)
    values ('o/b', ${run}, 1, 'bioc-package-builder', 'stored', 'report', ${sql.json(o.reasons ?? [])}, ${pkg}, ${version}, ${v},
      ${files.source ?? null}, ${sql.json(record)}, now())`;
  for (const config of ok ? Object.keys(o.configs ?? {}).filter((c) => c !== "source") : []) {
    files[config] = await blob(`${run} ${config}`);
    const [, os, arch] = /^([a-z]+)-.*-(x86_64|arm64)$/.exec(config)!;
    await sql`insert into build_files (gh_repo, run_id, run_attempt, artifact, config, file, sha256, os, distro, arch, r_version)
      values ('o/b', ${run}, 1, ${config}, ${config}, 'any', ${files[config]}, ${os}, ${os === "windows" ? "windows" : "resolute"}, ${arch}, ${r})`;
  }
  return files;
}
async function published(pkg: string, version: string, o: { v?: string; origin?: "r-universe" | "bioconductor"; binaries?: BinaryIn[]; imports?: string } = {}) {
  const src_sha256 = await blob(`${pkg} ${version} ${o.v}`);
  await putPackageVersion(sql, { src_sha256, package: pkg, version, description: { Package: pkg, Version: version, License: "MIT", NeedsCompilation: "yes", ...(o.imports ? { Imports: o.imports } : {}) } });
  await publish(sql, { bioc_version: o.v ?? "3.25", repo: "bioc", src_sha256, origin: o.origin ?? "r-universe", archs: ["linux"], binaries: o.binaries ?? [] });
  return src_sha256;
}
// An r-universe build the gate holds back; `here`: which of its files were copied, of its source and one Windows binary.
async function held(pkg: string, version: string, here = [true, true], tried = 1) {
  const src = `held ${pkg} ${version}`, win = `${src} win`, shas = [sha(src), sha(win)];
  for (const [i, b] of [src, win].entries()) if (here[i]) await blob(b);
  const detail = { description: { License: "MIT" }, binaries: [{ os: "win", r_minor: "4.7", arch: "x86_64", distro: "", filename: `${pkg}_${version}.zip`, sha256: shas[1] }] };
  await sql`insert into waiting_builds (bioc_version, package, src_sha256, version, detail) values ('3.25', ${pkg}, ${shas[0]}, ${version}, ${sql.json(detail)})`;
  for (const [i, s] of shas.entries()) await sql`insert into waiting_files (bioc_version, package, src_sha256, wanted, sha256, attempts)
    values ('3.25', ${pkg}, ${shas[0]}, ${s}, ${here[i] ? s : null}, ${tried})`;
  return shas;
}
const refresh = () => refreshCandidates(store.bucket, sql);
const list = async (v = "3.25") => (await candidates(sql, v)).map((c) => `${c.package} ${c.version} ${c.builder}`);
const write = async () => { await sql`update repo_writer set leased_until = now()`; return (await writeDue(store.bucket, sql)).written; };
const env = () => ({ HYPERDRIVE: { connectionString: db.url }, BUCKET: store.bucket });
const get = (path: string) => app.request(`https://registry.bioconductor.org${path}`, {}, env());
const packages = async (dir: string, v = "3.25") => {
  const res = await get(`/candidates/${v}/${dir}/PACKAGES`);
  return res.ok ? Object.fromEntries(parseDcf(await res.text()).map((r) => [r.Package, r])) : null;
};

test("the newest version wins, whoever built it and whatever the gate says; of equal ones a pushed build, then the newest", async () => {
  await published("aa", "1.9");
  await held("aa", "1.10");
  await published("bb", "1.0");
  await pushed(1, "bb", "1.0");
  await pushed(2, "bb", "1.0", { desc: "NeedsCompilation: yes\nImports: aa\n" });
  await pushed(3, "bb", "0.9");
  await published("cc", "2.0");
  await pushed(4, "cc", "1.9.9");
  await published("seed", "1.0", { origin: "bioconductor" });
  await published("old", "1.0", { v: "3.24" });
  await published("closed", "1.0", { v: "3.23" });
  await refresh();
  assert.deepEqual(await list(), ["aa 1.10 r-universe", "bb 1.0 bioc-package-builder", "cc 2.0 r-universe"]);
  assert.equal((await candidates(sql, "3.25"))[1].build_id, "2-1");
  assert.deepEqual([await list("3.24"), await list("3.23")], [["old 1.0 r-universe"], []], "no version has another's");
  assert.deepEqual((await dueRepos(sql)).filter((r) => r.endsWith("/candidates")), ["3.24/candidates", "3.25/candidates"]);
  await sql`update repo_writes set written = wanted`;
  assert.deepEqual([await refresh(), await dueRepos(sql)], [{ read: 0, changed: 0 }, []], "nothing new, nothing written");
});

test("aa build that is not whole, not the package's own, or not what it says is no candidate", async () => {
  await held("untried", "1.0", [true, false], 0);
  await held("nosource", "1.0", [false, true]);
  await held("nowin", "1.0", [true, false]);
  await pushed(1, "fork", "1.0", { reasons: ["not the package's repository"] });
  await pushed(2, "skipped", "1.0", { record: { skip: "windows" } });
  await pushed(3, "failed", "1.0", { configs: { source: "ERROR" } });
  await pushed(4, "liar", "1.0");
  await sql`update build_runs set version = '9.0' where package = 'liar'`;
  const error = console.error;
  console.error = () => {};
  try { await refresh(); } finally { console.error = error; }
  assert.deepEqual(await list(), ["nowin 1.0 r-universe"]);
  assert.equal((await refresh()).read, 0, "what cannot be used is read once");
});

test("a held build that r-universe replaces stays until the new one is copied", async () => {
  await published("pp", "1.0");
  await held("pp", "1.1");
  await refresh();
  await sql`update waiting_builds set waiting = false, replaced_at = now() where version = '1.1'`;
  await held("pp", "1.2", [false, false], 0);
  await refresh();
  assert.deepEqual(await list(), ["pp 1.1 r-universe"]);
  await sql`update waiting_builds set replaced_at = now() - interval '2 days' where version = '1.1'`;
  await refresh();
  assert.deepEqual(await list(), ["pp 1.0 r-universe"], "what replaced it never came");
});

test("the files: every binary whatever its checks said, a source where Linux has none, and only this version's R line", async () => {
  const f = await pushed(1, "xx", "1.0", { configs: { "linux-devel-x86_64": "ERROR", "windows-devel-x86_64": "ERROR", "windows-devel-arm64": "OK", "docker-devel-arm64": "OK" } });
  const pure = await pushed(2, "pure", "1.0", { desc: "NeedsCompilation: no\n", configs: { "linux-devel-x86_64": "OK" } });
  await published("two", "1.0", { binaries: [{ os: "win", r_minor: "4.6", arch: "x86_64", filename: "two_1.0.zip", sha256: await blob("old R") }] });
  await refresh();
  assert.deepEqual((await candidates(sql, "3.25")).map((c) => c.since), [null, null, null], "not before they can be installed");
  assert.ok((await write()).includes("3.25/candidates"));
  assert.ok((await candidates(sql, "3.25")).every((c) => c.since));

  const lx = (arch: string) => `bin/linux/resolute-${arch}/4.7/src/contrib`, file = async (path: string) => sha(new Uint8Array(await (await get(`/candidates/3.25/${path}`)).arrayBuffer()));
  assert.deepEqual(Object.keys((await packages("src/contrib"))!), ["pure", "two", "xx"]);
  assert.deepEqual(Object.keys((await packages("bin/windows/contrib/4.7"))!), ["xx"]);
  assert.equal(await packages("bin/windows/contrib/4.6"), null);
  for (const arch of ["x86_64", "aarch64"]) assert.deepEqual(Object.keys((await packages(lx(arch)))!), ["pure", "two", "xx"]);
  assert.equal(await file("bin/windows/contrib/4.7/xx_1.0.zip"), f["windows-devel-x86_64"], "never the arm64 one");
  assert.equal(await file(`${lx("x86_64")}/xx_1.0.tar.gz`), f["linux-devel-x86_64"]);
  assert.equal(await file(`${lx("aarch64")}/xx_1.0.tar.gz`), f.source);
  assert.equal(await file(`${lx("aarch64")}/pure_1.0.tar.gz`), pure["linux-devel-x86_64"]);
  assert.equal((await packages(lx("aarch64")))!.xx.MD5sum, (await packages("src/contrib"))!.xx.MD5sum);
  for (const path of ["src/contrib/xx_9.tar.gz", "VIEWS", "../xx", "src/contrib/PACKAGES.txt"]) assert.equal((await get(`/candidates/3.25/${path}`)).status, 404, path);
  assert.equal((await get("/packages/3.25/bioc/src/contrib/PACKAGES")).status, 404, "the public host still has no published repository");

  // A new version: its files, and the one before still there for a job that has read the old index.
  await pushed(3, "xx", "1.1");
  await refresh();
  await write();
  assert.equal((await packages("src/contrib"))!.xx.Version, "1.1");
  assert.equal(await file("src/contrib/xx_1.0.tar.gz"), f.source);
});

test("the indexes wait for every pointer", async () => {
  for (let i = 0; i < 150; i++) await published(`p${i}`, "1.0");
  await refresh();
  await sql`update repo_writes set written = wanted where repo <> 'candidates'`;
  // Enough for one turn of 100 pointers, of 450.
  await writeDue(store.bucket, sql, 400);
  assert.equal(await packages("src/contrib"), null);
  assert.ok((await dueRepos(sql)).includes("3.25/candidates"));
  await write();
  assert.equal(Object.keys((await packages("src/contrib"))!).length, 150);
});

test("rebuilds: a failed build whose direct dependency has come since it began, once", async () => {
  const ago = "2020-01-01T00:00:00Z", soon = "2100-01-01T00:00:00Z", bad = { configs: { source: "ERROR" } };
  await published("dep", "1.0");
  await published("user", "1.0", { imports: "dep (>= 1.0), other" });
  await pushed(1, "user", "1.1", { ...bad, began: ago, commit: "aa".repeat(40) });          // needs what its candidate needs
  await pushed(2, "said", "1.0", { ...bad, began: ago, record: { dependencies: ["dep"] } });
  await pushed(3, "unrelated", "1.0", { ...bad, began: ago, record: { dependencies: ["nothing", "unrelated"] } });
  await pushed(4, "later", "1.0", { ...bad, began: soon, record: { dependencies: ["dep"] } });
  await pushed(5, "checks", "1.0", { configs: { "linux-devel-x86_64": "ERROR" }, began: ago, record: { dependencies: ["dep"] } });
  await pushed(6, "advice", "1.0", { configs: { "linux-devel-x86_64": "OK" }, began: ago, record: { dependencies: ["dep"] } });
  await sql`update build_runs set record = jsonb_set(record, '{jobs,1}', '{"config": "bioc-checks", "verdict": "ERROR"}') where package = 'advice'`;
  await pushed(10, "nodeps", "1.0", { began: ago, record: { dependencies: ["dep"], jobs: [{ config: "windows-devel-x86_64", verdict: null, conclusion: "failure", started_at: "2020-invalid" }] } });
  await sql`update build_runs set received_at = ${ago} where package = 'nodeps'`;
  await pushed(7, "fixed", "1.0", { ...bad, began: ago, record: { dependencies: ["dep"] } });
  await pushed(8, "fixed", "1.0", { began: ago, record: { dependencies: ["dep"] } });
  await refresh();
  assert.deepEqual(await rebuilds(sql, "3.25"), [], "not before the files are there");
  await write();
  const found = await rebuilds(sql, "3.25");
  assert.deepEqual(found.map((r) => [r.package, r.build_id, r.because.map((x) => `${x.package} ${x.version}`)]),
    [["checks", "5-1", ["dep 1.0"]], ["nodeps", "10-1", ["dep 1.0"]], ["said", "2-1", ["dep 1.0"]], ["user", "1-1", ["dep 1.0"]]]);
  const res = await get("/api/v1/rebuilds/devel");
  assert.deepEqual(await res.json(), { bioc_version: "3.25", builds: found });
  assert.equal(((await (await get("/api/v1/candidates/3.25")).json()) as { packages: unknown[] }).packages.length, 6);

  // Another build of the same version is no news, so two packages that need each other come to rest.
  const since = (await candidates(sql, "3.25")).find((c) => c.package === "dep")!.since;
  await pushed(9, "dep", "1.0");
  await refresh();
  await write();
  assert.deepEqual((await candidates(sql, "3.25")).filter((c) => c.package === "dep").map((c) => [c.builder, c.since]), [["bioc-package-builder", since]]);
});
