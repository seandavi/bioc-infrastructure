import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { fillBuildVersions } from "./builds.ts";
import { BUILDERS } from "./record.ts";
import { FILE_DAYS, LOG_MONTHS, dueFiles, dueLogs } from "./retention.ts";
import { addBinaries, biocVersions, publish, putCasObject, putPackageVersion, setBiocVersions } from "./store.ts";
import { recordWaiting } from "./waiting.ts";
import { testDb } from "./testdb.ts";

const db = await testDb(), sql = db.sql;
after(() => db.close());
beforeEach(() => sql`truncate cas_objects, build_runs, capture_queue, job_runs, bioc_versions, waiting_builds cascade`);

const DAY = 864e5, NOW = new Date("2027-06-01T00:00:00Z");
const ago = (days: number) => new Date(+NOW - days * DAY);
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const OLD = FILE_DAYS + 1;

// 3.25 is devel; 3.24 closes when 3.25 is released.
const versions = (released325?: string) => setBiocVersions(sql, `release_version: "3.24"\ndevel_version: "3.25"
r_ver_for_bioc_ver:\n  "3.23": "4.6"\n  "3.24": "4.6"\n  "3.25": "4.7"
release_dates:\n  "3.24": "04/29/2026"\n${released325 ? `  "3.25": "${released325}"\n` : ""}`);

const object = (name: string) => putCasObject(sql, { sha256: sha(name), size_bytes: name.length });
type B = {
  builder?: string; pkg?: string; v?: string | null; files?: string[]; status?: string;
  trust?: string; outcome?: string; failed?: string[];
};
// A pushed build, stored `days` before NOW. Its files: the first is the source package.
async function build(run: number, days: number, o: B = {}) {
  const builder = o.builder ?? "bioc-package-builder", files = o.files ?? [`src ${run}`, `bin ${run}`], status = o.status ?? "stored";
  for (const f of files) await object(f);
  const [tarball, ...binaries] = files.map((f) => ({ file: f, sha256: sha(f) }));
  const key = [`seandavi/${builder}`, run, 1] as const, stored = status === "stored";
  await sql`insert into build_runs (gh_repo, run_id, run_attempt, builder, status, trust, package, version, bioc_version, src_sha256,
      outcome, decision, record, received_at, stored_at)
    values (${key[0]}, ${run}, 1, ${builder}, ${status}, ${o.trust ?? "publish"}, ${o.pkg ?? "p"}, '1.0', ${o.v === undefined ? "3.24" : o.v},
      ${stored && tarball ? tarball.sha256 : null}, ${o.outcome ?? null}, ${sql.json((o.failed ?? []).map((rule) => ({ rule, ok: false, detail: "x" })))},
      ${sql.json({ tarball: tarball ?? null, binaries })}, ${ago(days)}, ${stored ? ago(days) : null})`;
  if (stored) for (const f of files) await sql`insert into build_files (gh_repo, run_id, run_attempt, artifact, file, sha256)
    values (${key[0]}, ${run}, 1, ${f}, ${f}, ${sha(f)})`;
}
// A publication `days` before NOW, of a source and one Windows binary.
async function published(version: string, days: number, o: { origin?: "r-universe" | "bioconductor"; bin?: string } = {}) {
  const src = `src p ${version}`, bin = o.bin ?? `bin p ${version}`;
  await object(src);
  await object(bin);
  await putPackageVersion(sql, { src_sha256: sha(src), package: "p", version, description: { Package: "p", Version: version } });
  const { publication_id, superseded } = await publish(sql, { bioc_version: "3.24", repo: "bioc", src_sha256: sha(src),
    origin: o.origin ?? "r-universe", archs: ["linux"], binaries: [{ os: "win", r_minor: "4.6", arch: "x86_64", filename: bin, sha256: sha(bin) }] });
  await sql`update publications set published_at = ${ago(days)} where id = ${publication_id}`;
  if (superseded) await sql`update publications set superseded_at = ${ago(days)} where id = ${superseded}`;
}
// r-universe's build `src`, copied `days` before NOW while it waited for a dependency, with its files.
async function copied(src: string, days: number, o: { pkg?: string; files?: string[]; waiting?: boolean; replaced?: number } = {}) {
  const pkg = o.pkg ?? "p", files = [src, ...o.files ?? []];
  await sql`insert into waiting_builds (bioc_version, package, src_sha256, version, waiting, first_seen_at, replaced_at)
    values ('3.24', ${pkg}, ${sha(src)}, '1.0', ${o.waiting ?? true}, ${ago(days)}, ${o.replaced === undefined ? null : ago(o.replaced)})`;
  for (const f of files) {
    await object(f);
    await sql`insert into waiting_files (bioc_version, package, src_sha256, wanted, sha256) values ('3.24', ${pkg}, ${sha(src)}, ${sha(f)}, ${sha(f)})`;
  }
}
const names = new Map<string, string>();
const due = async (at = NOW) => (await dueFiles(sql, at)).map((d) => names.get(d.key) ?? d.key);
const key = (name: string) => { names.set(`cas/${sha(name)}`, name); return name; };
for (const n of [1, 2, 3, 4, 5]) { key(`src ${n}`); key(`bin ${n}`); }
for (const v of ["1.0", "1.1", "1.2"]) { key(`src p ${v}`); key(`bin p ${v}`); }
key("shared");

test("a build nothing replaced keeps its files whatever its age; a newer one with files starts its 90 days", async () => {
  await versions();
  await build(1, 1000);
  assert.deepEqual(await due(), []);
  await build(2, OLD, { files: [] });
  assert.deepEqual(await due(), [], "a failed build without files replaces nothing");
  await build(3, FILE_DAYS - 1);
  assert.deepEqual(await due(), [], "replaced 89 days ago");
  assert.deepEqual((await due(new Date(+NOW + DAY))).sort(), ["bin 1", "src 1"], "90 days, not from when it was built");
  const [d] = (await dueFiles(sql, new Date(+NOW + DAY))).filter((x) => x.key === `cas/${sha("bin 1")}`);
  assert.deepEqual(d, { key: `cas/${sha("bin 1")}`, bytes: 5, builder: "bioc-package-builder", reason: "a newer build replaced it",
    since: ago(FILE_DAYS - 1) });
});

test("what replaces a build is of the same builder, package and Bioconductor version, and all here", async () => {
  await versions();
  await build(1, 500);
  await build(2, OLD, { pkg: "q" });
  await build(3, OLD, { v: "3.25" });
  await build(4, OLD, { builder: "another" });
  await build(5, OLD, { status: "incomplete" });
  await build(6, OLD, { v: null });
  assert.deepEqual(await due(), []);
  // An older run delivered after a newer one was replaced from the day it came.
  await build(7, OLD + 5);
  await sql`update build_runs set stored_at = ${ago(10)} where run_id = 1`;
  assert.deepEqual((await due()).sort(), ["bin 5", "src 5"], "the unfinished build's, named by its record alone");
});

test("a build blocked only by a dependency: kept while its version is open, 90 days once the next is released", async () => {
  await versions();
  const waits = { outcome: "waiting", failed: ["deps"] };
  await build(1, 400, waits);
  assert.deepEqual(await due(), [], "waited 400 days");
  await versions("12/31/2027");
  assert.deepEqual(await due(), [], "the next release is announced, not out");
  await versions("03/04/2027");  // 89 days before NOW
  assert.deepEqual(await due(), []);
  await versions("03/03/2027");
  assert.deepEqual((await due()).sort(), ["bin 1", "src 1"]);
  assert.match((await dueFiles(sql, NOW))[0].reason, /waited until/);
  // Only such a build: a report, and one that failed its own checks, go when they are replaced.
  await build(2, 400, { pkg: "report", trust: "report" });
  await build(3, 400, { pkg: "bad", outcome: "rejected", failed: ["families"] });
  await build(4, 400, { pkg: "git", outcome: "waiting", failed: ["commit"] });
  assert.deepEqual((await due()).sort(), ["bin 1", "src 1"]);
  // Published after all: the source for good, the binary while it is current.
  await putPackageVersion(sql, { src_sha256: sha("src 1"), package: "p", version: "1.0", description: {} });
  assert.deepEqual(await due(), ["bin 1"]);
});

test("a file of two builds goes 90 days after the last of them let go", async () => {
  await versions();
  await build(1, 500, { files: ["src 1", "shared"] });
  await build(2, 300, { files: ["src 2", "shared"] });
  assert.deepEqual(await due(), ["src 1"], "the newest build holds it");
  await build(3, OLD);
  assert.deepEqual((await due()).sort(), ["shared", "src 1", "src 2"]);
  assert.equal((await dueFiles(sql, NOW)).find((d) => d.key === `cas/${sha("shared")}`)!.since.getTime(), +ago(OLD));
  // Another package's build of the same bytes holds it as well.
  await build(4, 1, { pkg: "q", files: ["src 4", "shared"] });
  assert.deepEqual((await due()).sort(), ["src 1", "src 2"]);
});

test("a published binary goes 90 days after a newer version is published; its source, and what is current, never", async () => {
  await versions();
  await published("1.0", 900);
  assert.deepEqual(await due(), [], "the last binary of a release");
  await published("1.1", 200, { bin: "shared" });
  assert.deepEqual(await due(), ["bin p 1.0"]);
  await published("1.2", FILE_DAYS - 1);
  assert.deepEqual(await due(), ["bin p 1.0"]);
  assert.deepEqual((await due(new Date(+NOW + DAY))).sort(), ["bin p 1.0", "shared"]);
  // Built again, and not replaced there yet: the build holds what the publication let go of.
  await build(1, 3, { files: ["src 1", "shared"] });
  assert.deepEqual(await due(new Date(+NOW + DAY)), ["bin p 1.0"]);
  // binary_checks is a record about the file, not a reason to keep it.
  await sql`insert into binary_checks (sha256, image, ok) values (${sha("bin p 1.0")}, 'i', true)`;
  assert.deepEqual(await due(), ["bin p 1.0"]);
});

test("the same builds and publications from two builders get the same answer", async () => {
  await versions("03/01/2027");
  const story = async (builder: string, at: number) => {
    const f = (s: string) => key(`${builder} ${s}`);
    const o = (pkg: string, name: string, more: B = {}): B => ({ builder, pkg, files: [f(`${name} src`), f(`${name} bin`)], ...more });
    await build(at + 1, 400, o("a", "replaced"));
    await build(at + 2, OLD, o("a", "newest"));
    await build(at + 3, 400, o("b", "waited", { outcome: "waiting", failed: ["deps"] }));
    await build(at + 4, 400, o("c", "report", { trust: "report" }));
    await build(at + 5, 400, o("d", "unfinished", { status: "incomplete" }));
    await build(at + 6, OLD, o("d", "finished"));
    for (const [j, days] of [[1, 900], [2, 700], [3, 10]])
      await job(builder, at + j, days);
  };
  await story("bioc-package-builder", 100);
  await story("another-builder", 200);
  const answer = async (builder: string, at: number) => ({
    files: (await dueFiles(sql, NOW)).filter((d) => d.builder === builder)
      .map((d) => [names.get(d.key)!.slice(builder.length + 1), d.bytes! - builder.length, d.reason, +d.since]).sort(),
    logs: (await dueLogs(sql, NOW)).filter((d) => d.builder === builder)
      .map((d) => [Number(/(\d+)\.txt$/.exec(d.key)![1]) - at, d.bytes, d.reason, +d.since]),
  });
  const a = await answer("bioc-package-builder", 100);
  assert.deepEqual(a, await answer("another-builder", 200));
  assert.deepEqual(a.files.map((x) => x[0]), ["replaced bin", "replaced src", "unfinished bin", "unfinished src", "waited bin", "waited src"]);
  assert.deepEqual(a.logs.map((x) => x[0]), [1, 2]);
  // And a publication, from r-universe or a copy.
  for (const origin of ["r-universe", "bioconductor"] as const) {
    await sql`truncate cas_objects, build_runs cascade`;
    await published("1.0", 300, { origin });
    await published("1.1", OLD, { origin });
    assert.deepEqual((await dueFiles(sql, NOW)).map((d) => [names.get(d.key), d.builder]), [["bin p 1.0", origin]]);
  }
});

test("a copied build of r-universe's gets the same answer as a pushed one: held while it waits, 90 days once replaced or closed", async () => {
  await versions();
  for (const f of ["ru src", "ru bin"]) key(f);
  const answer = async () => (await dueFiles(sql, NOW)).map((d) => [names.get(d.key)!.slice(-3), d.reason, +d.since]).sort();
  const waits = { outcome: "waiting", failed: ["deps"] };
  // The same story twice, each time told of a pushed build and then of a copied one.
  const same = async (pushed: () => Promise<unknown>, ru: () => Promise<unknown>) => {
    await sql`truncate build_runs, waiting_builds cascade`;
    await pushed();
    const a = await answer();
    await sql`truncate build_runs, waiting_builds cascade`;
    await ru();
    assert.deepEqual(await answer(), a);
    return a.length;
  };
  const mine = { files: ["ru src", "ru bin"] }, theirs = { files: ["ru bin"] };
  const waited = () => same(() => build(1, 400, { ...mine, ...waits }), () => copied("ru src", 400, theirs));
  assert.equal(await waited(), 0, "waited 400 days");
  assert.equal(await same(async () => { await build(1, 400, mine); await build(2, OLD); },
    () => copied("ru src", 400, { ...theirs, waiting: false, replaced: OLD })), 2);
  assert.equal(await same(async () => { await build(1, 400, mine); await build(2, FILE_DAYS - 1); },
    () => copied("ru src", 400, { ...theirs, waiting: false, replaced: FILE_DAYS - 1 })), 0);
  await versions("03/03/2027");
  assert.equal(await waited(), 2, "its version closed 90 days ago");
  assert.equal((await dueFiles(sql, NOW))[0].builder, "r-universe");
  assert.equal(await same(() => build(1, 400, { ...mine, outcome: "rejected", failed: ["families"] }),
    () => copied("ru src", 400, { ...theirs, waiting: false })), 0, "fails its own checks now: only a newer build replaces it");
  // Published: the publication holds its source for good, and the build still holds its binary.
  await sql`truncate build_runs, waiting_builds cascade`;
  await copied("ru src", 400, { ...theirs, waiting: false, replaced: OLD });
  await putPackageVersion(sql, { src_sha256: sha("ru src"), package: "p", version: "1.0", description: {} });
  assert.deepEqual(await due(), ["ru bin"]);
});

test("a file that a waiting build wants counts from when that is recorded, not from when its copy step runs", async () => {
  await versions();
  await build(1, 400, { files: ["src 1", "shared"] });
  await build(2, OLD);
  await object("ru src");
  const record = (src: string, files: string[]) => {
    const b = { bioc_version: "3.24", package: "w", src_sha256: sha(src) };
    return recordWaiting(sql, { universe: "bioc-release", digest: "d", planned_at: NOW }, [b], [{ ...b, version: "1.0", files: files.map(sha), detail: { description: {}, binaries: [] } }]);
  };
  assert.deepEqual((await due()).sort(), ["shared", "src 1"]);
  await record("ru src", ["ru src", "shared", "not here"]);
  assert.equal((await sql`select 1 from waiting_files where sha256 is null`).length, 3, "nothing is copied yet");
  assert.deepEqual(await due(), ["src 1"]);
  // No longer listed by its build, a file that is here is held as a copied one is; one that is not here is forgotten.
  await record("ru src", ["ru src"]);
  assert.deepEqual((await sql`select wanted from waiting_files order by wanted`).map((x) => x.wanted), [sha("ru src"), sha("shared")].sort());
  assert.deepEqual(await due(), ["src 1"]);
  // Replaced before it was copied: 90 days from then.
  await record("ru src 2", ["ru src 2"]);
  await sql`update waiting_builds set first_seen_at = ${ago(300)}, replaced_at = ${ago(FILE_DAYS - 1)} where replaced_at is not null`;
  key("ru src");
  assert.deepEqual(await due(), ["src 1"]);
  await sql`update waiting_builds set replaced_at = ${ago(FILE_DAYS)} where replaced_at is not null`;
  assert.deepEqual((await due()).sort(), ["ru src", "shared", "src 1"]);
});

test("a renamed builder is one builder: what it makes under its new name replaces what it made under the old", async () => {
  await versions();
  const [old, now] = BUILDERS.map((b) => b.id);
  assert.equal(BUILDERS[0].gh_repo_id, BUILDERS[1].gh_repo_id);
  await build(1, 500, { builder: old });
  await build(2, OLD, { builder: now });
  assert.deepEqual((await dueFiles(sql, NOW)).map((d) => [names.get(d.key), d.builder]).sort(), [["bin 1", old], ["src 1", old]]);
  await job(old, 1, 900);
  await job(old, 2, 900, { v: null, config: "bioc-checks" });
  await job("another", 3, 100);
  assert.deepEqual(await logs(), []);
  await job(now, 4, 100);
  await job(now, 5, 100, { v: null, config: "bioc-checks" });
  assert.deepEqual(await logs(), [`logs/${old}/1.txt`, `logs/${old}/2.txt`]);
});

test("an expired file is no longer due, its row says when and which, and it replaces as before", async () => {
  await versions();
  await build(1, 500);
  await build(2, 400);
  await build(3, 1);
  const expire = (f: string) => sql`update build_files set sha256 = null, expired_sha256 = sha256, expired_at = now() where file = ${f}`;
  await assert.rejects(sql`update build_files set sha256 = null where file = 'bin 2'`, /build_files_expired_check/, "never without a trace");
  await assert.rejects(sql`update build_files set expired_at = now() where file = 'bin 2'`, /build_files_expired_check/);
  await expire("src 2");
  await expire("bin 2");
  await sql`update build_runs set src_sha256 = null where run_id = 2`;
  await sql`delete from cas_objects where sha256 in (${sha("src 2")}, ${sha("bin 2")})`;
  assert.deepEqual((await due()).sort(), ["bin 1", "src 1"], "build 2 still replaced build 1");
  await assert.rejects(sql`delete from cas_objects where sha256 = ${sha("bin 1")}`, /foreign key/, "a file with a reference");
});

// ---------- logs ----------

async function job(builder: string, id: number, days: number, o: {
  pkg?: string; v?: string | null; config?: string; universe?: string; built?: boolean; status?: string; kind?: string;
} = {}) {
  const universe = o.universe ?? builder, at = ago(days);
  await sql`insert into job_runs (builder, universe, job, package, config, bioc_version, built_at, first_obs_ts, last_obs_ts)
    values (${builder}, ${universe}, ${id}, ${o.pkg ?? "p"}, ${o.config ?? "source"}, ${o.v === undefined ? "3.24" : o.v},
      ${o.built === false ? null : at}, ${o.built === false ? at : NOW}, ${NOW}) on conflict do nothing`;
  await sql`insert into capture_queue (builder, universe, job, kind, status, bytes)
    values (${builder}, ${universe}, ${id}, ${o.kind ?? "log"}, ${o.status ?? "done"}, 10)`;
}
const R = { universe: "bioc-release" };
const logs = async (at = NOW) => (await dueLogs(sql, at)).map((d) => d.key);

test("a log goes 18 months after its job, but the newest of a package, version and config stays", async () => {
  assert.equal(LOG_MONTHS, 18);
  // A package that rarely changes: its one job is over four years old.
  await job("r-universe", 1, 1500, R);
  assert.deepEqual(await logs(), []);
  await job("r-universe", 2, 100, { ...R, config: "linux-release-x86_64" });
  await job("r-universe", 3, 100, { ...R, v: "3.25" });
  await job("r-universe", 4, 100, { ...R, pkg: "q" });
  await job("another", 5, 100);
  await job("r-universe", 6, 100, { ...R, status: "gone" });
  assert.deepEqual(await logs(), [], "none of these is a newer log of it");
  await job("r-universe", 7, 100, R);
  assert.deepEqual(await dueLogs(sql, NOW), [{ key: "logs/bioc-release/1.txt", bytes: 10, builder: "r-universe",
    reason: "the job finished over 18 months ago, and a newer log of its config is kept", since: ago(1500) }]);
  // Exactly 18 months; and its check output stays.
  await job("r-universe", 8, 0, R);
  await job("r-universe", 7, 0, { ...R, kind: "check" });
  const done = new Date(ago(100));
  done.setUTCMonth(done.getUTCMonth() + 18);
  assert.deepEqual(await logs(new Date(+done - 1)), ["logs/bioc-release/1.txt"]);
  assert.deepEqual(await logs(done), ["logs/bioc-release/1.txt", "logs/bioc-release/7.txt"]);
  await sql`update capture_queue set expired_at = now() where job = 1`;
  assert.deepEqual(await logs(), []);
});

test("one job under two ids, pushed by two attempts: one of its logs stays, the one that arrived if only one did", async () => {
  const b = "bioc-package-builder";
  await job(b, 1, 900);
  await job(b, 2, 700);
  await job(b, 3, 700, { status: "pending" });
  assert.deepEqual(await logs(), [`logs/${b}/1.txt`]);
  await sql`update capture_queue set status = 'done' where job = 3`;
  assert.deepEqual(await logs(), [`logs/${b}/1.txt`, `logs/${b}/2.txt`]);
  // The oldest job pushed again last is still the oldest.
  await job(b, 4, 900);
  assert.deepEqual(await logs(), [`logs/${b}/1.txt`, `logs/${b}/4.txt`, `logs/${b}/2.txt`]);
});

test("logs of failed builds of no known version count by universe, and by when they were seen", async () => {
  const f = { v: null, built: false };
  await job("r-universe", 1, 900, { ...f, universe: "bioc" });
  await job("r-universe", 2, 800, { ...f, universe: "bioc-release" });
  assert.deepEqual(await logs(), []);
  await job("r-universe", 3, 700, { ...f, universe: "bioc" });
  assert.deepEqual(await logs(), ["logs/bioc/1.txt"]);
});

test("an older binary is held while it is served for a platform the current version lacks", async () => {
  await versions();
  await published("1.0", 400);
  await object("src p 1.1");
  await putPackageVersion(sql, { src_sha256: sha("src p 1.1"), package: "p", version: "1.1", description: { Package: "p", Version: "1.1" } });
  const now = await publish(sql, { bioc_version: "3.24", repo: "bioc", src_sha256: sha("src p 1.1"), origin: "r-universe", archs: ["linux"], binaries: [] });
  await sql`update publications set superseded_at = ${ago(300)} where id = ${now.superseded!}`;
  assert.deepEqual(await due(), [], "Windows still gets 1.0");
  await object("bin p 1.1");
  await addBinaries(sql, now.publication_id, [{ os: "win", r_minor: "4.6", arch: "x86_64", filename: "bin p 1.1", sha256: sha("bin p 1.1") }], ["win"]);
  assert.deepEqual(await due(), ["bin p 1.0"]);
});

// ---------- the columns ----------

test("a build recorded without its version gets it from its branch, when that is a version's", async () => {
  await versions();
  const row = (run: number, record: object) => sql`insert into build_runs (gh_repo, run_id, run_attempt, builder, status, record)
    values ('a/b', ${run}, 1, 'x', 'stored', ${sql.json(record as never)})`;
  await row(1, { source: { branch: "devel" }, bioc_branch: "devel" });
  await row(2, { source: { branch: "RELEASE_3_24" } });
  await row(3, { source: { branch: null }, bioc_branch: "RELEASE_3_24" });
  await row(4, { source: { branch: "my-fork" } });
  await row(5, { source: { branch: null } });
  await fillBuildVersions(sql, await biocVersions(sql));
  const got = async () => (await sql`select bioc_version as v from build_runs order by run_id`).map((r) => r.v);
  assert.deepEqual(await got(), ["3.25", "3.24", "3.24", null, null]);
  // devel is another version by the next release; what is filled in stays.
  await setBiocVersions(sql, `release_version: "3.25"\ndevel_version: "3.26"\nr_ver_for_bioc_ver:\n  "3.25": "4.7"\n  "3.26": "4.7"\n`);
  await fillBuildVersions(sql, await biocVersions(sql));
  assert.deepEqual(await got(), ["3.25", "3.24", "3.24", null, null]);
});
