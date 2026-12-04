import { test, after } from "node:test";
import assert from "node:assert/strict";
import app from "./index.ts";
import { MIGRATIONS } from "./migrations.ts";
import { checksDoc } from "./materialize.ts";
import { publish, putCasObject, putPackageVersion, recordDecisions, recordObservation, setBiocVersions } from "./store.ts";
import type { JobRun } from "./store.ts";
import { testDb } from "./testdb.ts";
import { testBucket } from "./testr2.ts";

const db = await testDb();
const fresh = await testDb({ migrate: false });
after(async () => { await db.close(); await fresh.close(); });
const env = { HYPERDRIVE: { connectionString: db.url }, MAINT_KEY: "k" };

// Fixtures go in before the first test() so the after() hook cannot run ahead of them.
const CONFIG = `release_version: "3.24"\ndevel_version: "3.25"\nr_ver_for_bioc_ver:\n  "3.24": "4.6"\n  "3.25": "4.6"\n`;
await setBiocVersions(db.sql, CONFIG);
const S4 = "b".repeat(64);
await putCasObject(db.sql, { sha256: S4, md5: "c".repeat(32), size_bytes: 1 });
await putPackageVersion(db.sql, { src_sha256: S4, package: "S4Vectors", version: "0.50.1",
  description: { Package: "S4Vectors", Version: "0.50.1", License: "Artistic-2.0" } });
await publish(db.sql, { bioc_version: "3.24", repo: "bioc", src_sha256: S4, origin: "r-universe", archs: ["linux"] });

test("migrations apply once and are idempotent through the route", async () => {
  const post = (key?: string) => app.request("/admin/migrate", { method: "POST", headers: key ? { "x-maint-key": key } : {} },
    { ...env, HYPERDRIVE: { connectionString: fresh.url } });
  assert.equal((await post()).status, 403);
  assert.equal((await post("wrong")).status, 403);
  assert.deepEqual(await (await post("k")).json(), { applied: MIGRATIONS.map((m) => m.id) });
  assert.deepEqual(await (await post("k")).json(), { applied: [] });
  const rows = await fresh.sql`select id from schema_migrations order by id`;
  assert.deepEqual(rows.map((r) => r.id), MIGRATIONS.map((m) => m.id));
});

test("an unset maintenance key closes the admin routes", async () => {
  const res = await app.request("/admin/migrate", { method: "POST", headers: { "x-maint-key": "" } },
    { HYPERDRIVE: env.HYPERDRIVE });
  assert.equal(res.status, 403);
});

test("one current publication per package and repository", async () => {
  const sha = "a".repeat(64);
  await db.sql`insert into cas_objects (sha256, size_bytes) values (${sha}, 1)`;
  await db.sql`insert into package_versions (src_sha256, package, version, description)
    values (${sha}, 'limma', '4.0.0', '{}')`;
  const pub = () => db.sql`insert into publications (bioc_version, repo, package, version, src_sha256, origin, revision)
    values ('3.24', 'bioc', 'limma', '4.0.0', ${sha}, 'r-universe', 1)`;
  await pub();
  await assert.rejects(pub(), /publications_current/);
});

// Response bodies are JSON whose shape the assertions check.
const body = (r: Response) => r.json() as Promise<any>;
const gateReq = (body: unknown) => app.request("/gate", {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
}, env);
const LINUX_OK = [{ config: "linux-x86_64", r: "4.6.1", check: "OK" }];

test("POST /gate decides against the current publications, with gating_r from bioc_versions", async () => {
  const res = await gateReq({ bioc_version: "release", repo: "bioc", candidates: [
    { package: "IRanges", version: "2.60.0", jobs: LINUX_OK, desc: { Imports: "S4Vectors (>= 0.51.0)" } },
    { package: "S4Vectors", version: "0.50.1", jobs: LINUX_OK },
  ] });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("access-control-allow-origin"), "*");
  const out = await body(res);
  assert.deepEqual(out.config, { gating_r: "4.6", bioccheck: "advisory", replace_seed: true });
  assert.deepEqual(out.approved, []);
  assert.match(out.decisions.IRanges.reasons.at(-1).detail, /S4Vectors \(>= 0.51.0\), published 0.50.1/);
  assert.equal(out.decisions.S4Vectors.reasons.find((r: { rule: string }) => r.rule === "version-gate").ok, false);
});

test("POST /gate: 400 for a malformed body, and for an unknown version without gating_r", async () => {
  assert.equal((await gateReq({ bioc_version: "3.24", repo: "bioc", candidates: [] })).status, 400);
  assert.equal((await gateReq({ bioc_version: "3.24", repo: "cran", candidates: [{ package: "a", version: "1", jobs: [] }] })).status, 400);
  const c = [{ package: "a", version: "1.0", jobs: LINUX_OK }];
  const unknown = await gateReq({ bioc_version: "3.99", repo: "bioc", candidates: c });
  assert.equal(unknown.status, 400);
  assert.match((await body(unknown)).error, /unknown bioc_version 3.99/);
  const given = await gateReq({ bioc_version: "3.99", repo: "bioc", candidates: c, config: { gating_r: "4.6" } });
  assert.equal((await body(given)).decisions.a.propagate, true);
});

test("POST /gate takes null where the current registry does, and refuses a name twice or not a package name", async () => {
  const ok = await gateReq({ bioc_version: "3.24", repo: "bioc", candidates: [{ package: "nulls", version: "1.0",
    jobs: [...LINUX_OK, { config: "bioc-checks", r: null, check: null }], source_git_url: null, stream: null }] });
  assert.equal(ok.status, 200);
  assert.equal((await body(ok)).decisions.nulls.propagate, true);
  const twice = await gateReq({ bioc_version: "3.24", repo: "bioc", candidates: [
    { package: "A", version: "1.0", jobs: LINUX_OK }, { package: "A", version: "0.9", jobs: [] }] });
  assert.equal(twice.status, 400);
  assert.match((await body(twice)).error, /duplicate package in candidates/);
  for (const name of ["__proto__", "1abc", "a_b"]) {
    const bad = await gateReq({ bioc_version: "3.24", repo: "bioc", candidates: [{ package: name, version: "1.0", jobs: [] }] });
    assert.equal(bad.status, 400, name);
  }
});

test("errors are {error} JSON with CORS; a 500 says nothing of its cause", async () => {
  const bad = await app.request("/gate", { method: "POST", headers: { "content-type": "application/json" }, body: "{bad" }, env);
  assert.equal(bad.status, 400);
  assert.equal(bad.headers.get("access-control-allow-origin"), "*");
  assert.ok((await body(bad)).error);
  // Nothing listens on port 1, so the query fails with a connection error.
  const down = { ...env, HYPERDRIVE: { connectionString: "postgres://x:y@127.0.0.1:1/x" } };
  const logged = console.error;
  console.error = () => {};
  try {
    const res = await app.request(`/api/v1/cas/${S4}`, {}, down);
    assert.equal(res.status, 500);
    assert.equal(res.headers.get("access-control-allow-origin"), "*");
    assert.deepEqual(await body(res), { error: "internal server error" });
  } finally {
    console.error = logged;
  }
});

test("GET /api/v1/packages resolves release, and 404s what was never published", async () => {
  const res = await app.request("/api/v1/packages/release/bioc/S4Vectors", {}, env);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("access-control-allow-origin"), "*");
  const doc = await body(res);
  assert.equal(doc.bioc_version, "3.24");
  assert.equal(doc.current.source.md5, "c".repeat(32));
  assert.equal((await app.request("/api/v1/packages/3.24/data/annotation/S4Vectors", {}, env)).status, 404);
  assert.equal((await app.request("/api/v1/packages/oldrel/bioc/S4Vectors", {}, env)).status, 400);
});

test("GET /api/v1/cas/{sha256}", async () => {
  const doc = await body(await app.request(`/api/v1/cas/${S4}`, {}, env));
  assert.deepEqual(doc.publications.map((p: { package: string; as: string }) => [p.package, p.as]), [["S4Vectors", "source"]]);
  assert.equal((await app.request(`/api/v1/cas/${"0".repeat(64)}`, {}, env)).status, 404);
});

test("GET /openapi.json is generated from the routes", async () => {
  const doc = await body(await app.request("/openapi.json", {}, env));
  assert.deepEqual(Object.keys(doc.paths).sort(), [
    "/api/v1/cas/{sha256}",
    "/api/v1/changes/{bioc_version}/bioc",
    "/api/v1/changes/{bioc_version}/books",
    "/api/v1/changes/{bioc_version}/data/annotation",
    "/api/v1/changes/{bioc_version}/data/experiment",
    "/api/v1/changes/{bioc_version}/workflows",
    "/api/v1/jobs/{job}",
    "/api/v1/metadata/{bioc_version}/bioc/packages.json",
    "/api/v1/metadata/{bioc_version}/books/packages.json",
    "/api/v1/metadata/{bioc_version}/data/annotation/packages.json",
    "/api/v1/metadata/{bioc_version}/data/experiment/packages.json",
    "/api/v1/metadata/{bioc_version}/workflows/packages.json",
    "/api/v1/packages/{bioc_version}/bioc/{package}",
    "/api/v1/packages/{bioc_version}/books/{package}",
    "/api/v1/packages/{bioc_version}/data/annotation/{package}",
    "/api/v1/packages/{bioc_version}/data/experiment/{package}",
    "/api/v1/packages/{bioc_version}/workflows/{package}",
    "/builds/{job}",
    "/checks/{job}",
    "/gate",
    "/logs/{job}",
  ]);
  // packages.json is documented field by field, not as an open object.
  const rec = doc.components.schemas.PackageRecord;
  assert.deepEqual(rec.required, ["Package", "Version"]);
  assert.deepEqual(rec.properties.Depends, { type: "array", items: { type: "string" } });
  assert.deepEqual(rec.properties.dependsOnMe, { type: "array", items: { type: "string" } });
  assert.deepEqual(rec.properties.hasNEWS, { type: "boolean" });
  assert.deepEqual(rec.properties.Title, { type: "string" });
  assert.deepEqual(doc.paths["/api/v1/metadata/{bioc_version}/bioc/packages.json"].get.responses["200"]
    .content["application/json"].schema, { type: "object", additionalProperties: { $ref: "#/components/schemas/PackageRecord" } });
});

test("GET /logs, /checks and /builds serve captures by job id alone, from the bucket only", async () => {
  const { bucket } = testBucket();
  await bucket.put("logs/bioc/123.txt", "a job log");
  await bucket.put("checks/bioc-release/123.json", JSON.stringify({ "00check.log": "Status: OK" }));
  await bucket.put("builds/bioc/123.json", JSON.stringify({ repos: [], deps: { abind: "1.4-8" } }));
  const get = (path: string) => app.request(path, {}, { ...env, BUCKET: bucket });
  const log = await get("/logs/123");
  assert.equal(log.status, 200);
  assert.equal(log.headers.get("content-type"), "text/plain; charset=utf-8");
  assert.equal(log.headers.get("cache-control"), "public, max-age=31536000, immutable");
  assert.equal(log.headers.get("access-control-allow-origin"), "*");
  assert.equal(await log.text(), "a job log");
  const check = await get("/checks/123");
  assert.equal(check.headers.get("content-type"), "application/json");
  assert.deepEqual(await check.json(), { "00check.log": "Status: OK" });
  assert.deepEqual(await body(await get("/builds/123")), { repos: [], deps: { abind: "1.4-8" } });
  for (const path of ["/logs/124", "/checks/124", "/builds/124"]) {
    const res = await get(path);
    assert.equal(res.status, 404, path);
    assert.deepEqual(await res.json(), { error: "not found" });
  }
  for (const path of ["/logs/12a", "/checks/-1", "/logs/bioc/123"]) {
    const res = await get(path);
    assert.ok(res.status === 400 || res.status === 404, path);
  }
});

// The build record of 3.24 (built by bioc-release, so branch RELEASE_3_24) over two observations:
// a passing linux job for S4Vectors 0.50.1, then 0.51.0 failing linux, with a newer commit's
// failed build still shown. BiocSet was gated and never published.
const run = (job: number, config: string, check: string, version = "0.51.0", o: Partial<JobRun> = {}): JobRun => ({
  job, package: "S4Vectors", version, src_sha256: null, config, r: "4.6.2", check, time_s: 100, artifact: null,
  bioc_version: "3.24", commit: version === "0.50.1" ? "old" : "abc", failure: false, built_at: null, expires_at: null, ...o,
});
const observeJobs = async (digest: string, obs_ts: string, runs: JobRun[]) => {
  await db.sql`insert into observations (universe, digest, obs_ts, r2_key) values ('bioc-release', ${digest}, ${obs_ts}, 'k')`;
  const jobs = runs.filter((x) => !x.failure).map((x) => ({ package: x.package!, repo: "bioc", config: x.config!, bioc_version: x.bioc_version,
    version: x.version, r: x.r, check: x.check, time_s: x.time_s, job: x.job, artifact: x.artifact }));
  await recordObservation(db.sql, { universe: "bioc-release", digest, obs_ts }, jobs, runs);
};
await observeJobs("d1", "2026-11-01T00:00:00Z", [run(5, "linux-release-x86_64", "OK", "0.50.1"), run(4, "source", "OK", "0.50.1")]);
await observeJobs("d2", "2026-11-02T00:00:00Z", [
  run(10, "source", "OK"), run(11, "linux-release-x86_64", "ERROR", "0.51.0", { artifact: "99" }),
  run(12, "macos-release-x86_64", "OK"), run(13, "linux-release-x86_64", "ERROR", "0.52.0", { failure: true, commit: "def" }),
  // Its source build failed: jobs, but no tarball, so never gated or published.
  run(20, "source", "ERROR", "2.0.0", { package: "Broken" }),
]);
await recordDecisions(db.sql, [
  { bioc_version: "3.24", repo: "bioc", package: "S4Vectors", version: "0.51.0", origin: "r-universe", propagate: false, archs: [],
    reasons: [{ rule: "families", ok: false, detail: "no family passed on R 4.6" }] },
  { bioc_version: "3.24", repo: "bioc", package: "BiocSet", version: "1.0.0", origin: "r-universe", propagate: false, archs: [], reasons: [] },
]);

test("checks.json: every published or gated package, its gate, its newest verdicts and a newer failed commit", async () => {
  const doc = await checksDoc(db.sql, "3.24", "bioc");
  assert.equal(doc.branch, "RELEASE_3_24");
  assert.equal(doc.gating_r, "4.6");
  // limma is published by an earlier test; BiocSet only gated; Broken only built.
  assert.deepEqual(Object.keys(doc.packages), ["BiocSet", "Broken", "limma", "S4Vectors"]);
  assert.deepEqual(doc.packages.Broken.jobs.map((j) => [j.config, j.check, j.gating]), [["source", "ERROR", true]]);
  assert.equal(doc.packages.Broken.gate, null);
  const s4 = doc.packages.S4Vectors;
  assert.equal(s4.published!.version, "0.50.1");
  assert.equal(s4.gate!.version, "0.51.0");
  assert.equal(s4.gate!.propagate, false);
  assert.deepEqual(s4.jobs.map((j) => [j.config, j.check, j.job, j.commit, j.gating]), [
    ["linux-release-x86_64", "ERROR", 11, "abc", true],
    ["macos-release-x86_64", "OK", 12, "abc", false],
    ["source", "OK", 10, "abc", true],
  ]);
  assert.deepEqual(s4.failure, { version: "0.52.0", commit: "def", job: 13, config: "linux-release-x86_64" });
  assert.equal(doc.packages.BiocSet.published, null);
  assert.deepEqual(doc.packages.BiocSet.jobs, []);
  assert.equal(JSON.stringify(doc).includes("\"universe\""), false, "readers see branches, not universes");
});

test("GET /api/v1/packages answers for a package gated or built but never published, with why", async () => {
  // BiocSet is only gated and Broken only built, by the checks.json test's fixtures.
  const gated = await body(await app.request("/api/v1/packages/3.24/bioc/BiocSet", {}, env));
  assert.equal(gated.current, null);
  assert.deepEqual(gated.history, []);
  assert.equal(gated.checks.package, "BiocSet");
  assert.ok(gated.checks.gate);
  const built = await body(await app.request("/api/v1/packages/3.24/bioc/Broken", {}, env));
  assert.deepEqual(built.checks.jobs.map((j: { check: string }) => j.check), ["ERROR"]);
  const s4 = await body(await app.request("/api/v1/packages/3.24/bioc/S4Vectors", {}, env));
  assert.equal(s4.checks.published.version, "0.50.1");
  assert.equal((await app.request("/api/v1/packages/3.24/bioc/NeverSeen", {}, env)).status, 404);
});

test("GET /api/v1/jobs/{job}: the job, its branch, its siblings, the last passing job and its captures", async () => {
  const res = await app.request("/api/v1/jobs/11", {}, env);
  assert.equal(res.status, 200);
  const doc = await body(res);
  assert.equal(doc.branch, "RELEASE_3_24");
  assert.equal(doc.universe, undefined);
  assert.deepEqual([doc.job, doc.package, doc.version, doc.config, doc.check], [11, "S4Vectors", "0.51.0", "linux-release-x86_64", "ERROR"]);
  assert.deepEqual(doc.siblings.map((x: { config: string; job: number }) => [x.config, x.job]),
    [["linux-release-x86_64", 11], ["macos-release-x86_64", 12], ["source", 10]]);
  assert.deepEqual([doc.last_pass.job, doc.last_pass.version], [5, "0.50.1"]);
  assert.deepEqual(doc.captured, { log: "pending", check: "pending" });
  assert.equal((await app.request("/api/v1/jobs/999", {}, env)).status, 404);
  assert.equal((await app.request("/api/v1/jobs/1x", {}, env)).status, 400);
});

test("a branch name is accepted wherever a version is", async () => {
  const res = await app.request("/api/v1/packages/RELEASE_3_24/bioc/S4Vectors", {}, env);
  assert.equal(res.status, 200);
  assert.equal((await body(res)).bioc_version, "3.24");
});

test("GET /api/v1/changes: resolves versions, resumes from a revision, 400s a bad since", async () => {
  // The fixtures publish S4Vectors, then the first test inserts limma by hand at revision 1.
  const all = await body(await app.request("/api/v1/changes/release/bioc?since=0", {}, env));
  assert.equal(all.revision, 1);
  assert.equal(all.since, 0);
  assert.deepEqual(all.packages.map((p: { package: string }) => p.package).sort(), ["S4Vectors", "limma"]);
  assert.deepEqual(all.packages.find((p: { package: string }) => p.package === "S4Vectors"),
    { package: "S4Vectors", version: "0.50.1", revision: 1 });
  const res = await app.request("/api/v1/changes/RELEASE_3_24/bioc?since=1", {}, env);
  assert.equal(res.headers.get("access-control-allow-origin"), "*");
  assert.deepEqual(await body(res), { revision: 1, since: 1, packages: [] });
  assert.deepEqual((await body(await app.request("/api/v1/changes/3.24/bioc", {}, env))).packages.length, 2, "since defaults to 0");
  assert.deepEqual(await body(await app.request("/api/v1/changes/3.24/data/experiment?since=0", {}, env)),
    { revision: 0, since: 0, packages: [] });
  for (const since of ["-1", "1.5", "x", ""]) {
    const bad = await app.request(`/api/v1/changes/3.24/bioc?since=${since}`, {}, env);
    assert.equal(bad.status, 400, since);
    assert.ok((await body(bad)).error);
  }
  assert.equal((await app.request("/api/v1/changes/oldrel/bioc", {}, env)).status, 400);
});

test("GET /api/v1/metadata/{bioc_version}/{repo}/packages.json renders the current publications", async () => {
  // A data/annotation package that depends on S4Vectors: a reverse edge across repositories.
  const org = "e".repeat(64);
  await putCasObject(db.sql, { sha256: org, size_bytes: 1 });
  await putPackageVersion(db.sql, { src_sha256: org, package: "org.Hs.eg.db", version: "3.22.0",
    description: { Package: "org.Hs.eg.db", Version: "3.22.0", License: "Artistic-2.0", Depends: "S4Vectors" } });
  await publish(db.sql, { bioc_version: "3.24", repo: "data/annotation", src_sha256: org, origin: "r-universe", archs: ["linux"] });
  const res = await app.request("/api/v1/metadata/release/bioc/packages.json", {}, env);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("access-control-allow-origin"), "*");
  const doc = await body(res);
  // limma was inserted by hand with an empty DESCRIPTION, so it is left out, as VIEWS leaves it.
  assert.deepEqual(Object.keys(doc), ["S4Vectors"]);
  assert.deepEqual(doc.S4Vectors, { Package: "S4Vectors", Version: "0.50.1", License: "Artistic-2.0",
    "source.ver": "src/contrib/S4Vectors_0.50.1.tar.gz", dependsOnMe: ["org.Hs.eg.db"] });
  assert.deepEqual(Object.keys(await body(await app.request("/api/v1/metadata/3.24/data/annotation/packages.json", {}, env))),
    ["org.Hs.eg.db"]);
  assert.deepEqual(await body(await app.request("/api/v1/metadata/3.24/books/packages.json", {}, env)), {});
  assert.equal((await app.request("/api/v1/metadata/3.24/cran/packages.json", {}, env)).status, 404);
});
