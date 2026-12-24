import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import app from "./index.ts";
import { MIGRATIONS } from "./migrations.ts";
import { checksDoc } from "./materialize.ts";
import {
  publish, putCasObject, putPackageVersion, recordDecisions, recordObservation, setBiocVersions, setBiocViewsVocab,
} from "./store.ts";
import type { JobRun } from "./store.ts";
import { testDb } from "./testdb.ts";
import { lossLog } from "./testproxy.ts";
import { testBucket } from "./testr2.ts";
import { gzip } from "./compress.ts";
import { gunzipSync } from "node:zlib";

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

test("registry.bioconductor.org serves neither maintenance nor repository files", async () => {
  const at = (host: string, path: string, init: RequestInit = {}) => app.request(`https://${host}${path}`, init, env);
  const admin = { method: "POST", headers: { "x-maint-key": "k" } };
  assert.equal((await at("registry.bioconductor.org", "/admin/migrate", admin)).status, 404, "even with the key");
  assert.equal((await at("registry.bioconductor.org", "/packages/3.24/bioc/src/contrib/PACKAGES")).status, 404);
  assert.equal((await at("registry.bioconductor.org", "/")).status, 200);
  assert.equal((await at("registry.bioconductor.org", "/api/v1/packages/release/S4Vectors")).status, 200);
  assert.equal((await at("bioc-registry-next.seandavi.workers.dev", "/admin/migrate", admin)).status, 200);
});

test("one current publication per package, whatever its repository", async () => {
  const sha = "a".repeat(64);
  await db.sql`insert into cas_objects (sha256, size_bytes) values (${sha}, 1)`;
  await db.sql`insert into package_versions (src_sha256, package, version, description)
    values (${sha}, 'limma', '4.0.0', '{}')`;
  const pub = (repo: string) => db.sql`insert into publications (bioc_version, repo, package, version, src_sha256, origin, revision)
    values ('3.24', ${repo}, 'limma', '4.0.0', ${sha}, 'r-universe', 1)`;
  await pub("bioc");
  await assert.rejects(pub("bioc"), /publications_current/);
  await assert.rejects(pub("workflows"), /publications_current/);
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

test("POST /gate decides against every repository of the version, not only the one named", async () => {
  // In 3.25, so the 3.24 revision the changes test counts is untouched.
  const sha = "f".repeat(64);
  await putCasObject(db.sql, { sha256: sha, size_bytes: 1 });
  await putPackageVersion(db.sql, { src_sha256: sha, package: "MovePkg", version: "2.0.0",
    description: { Package: "MovePkg", Version: "2.0.0", License: "MIT" } });
  await publish(db.sql, { bioc_version: "3.25", repo: "bioc", src_sha256: sha, origin: "r-universe", archs: ["linux"] });
  const out = await body(await gateReq({ bioc_version: "3.25", repo: "data/experiment", candidates: [
    { package: "MovePkg", version: "1.0.0", jobs: LINUX_OK },
    { package: "UsesMove", version: "1.0.0", jobs: LINUX_OK, desc: { Imports: "MovePkg (>= 2.0.0)" } },
  ] }));
  assert.equal(out.decisions.MovePkg.propagate, false);
  assert.match(out.decisions.MovePkg.reasons.find((r: { rule: string }) => r.rule === "version-gate").detail, /1.0.0 is not > 2.0.0/);
  assert.equal(out.decisions.UsesMove.propagate, true, "a dependency in another repository is published");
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
  // Nothing listens on port 1: a database that cannot be reached is a 503 on a public route, and a 500 on /admin.
  const down = { ...env, MAINT_KEY: "k", HYPERDRIVE: { connectionString: "postgres://x:y@127.0.0.1:1/x" } };
  const broken = { ...env, BUCKET: { get() { throw new Error("secret"); } } };
  const logged = console.error, log = lossLog();
  console.error = () => {};
  try {
    const res = await app.request("/status", {}, broken);
    assert.equal(res.status, 500);
    assert.equal(res.headers.get("access-control-allow-origin"), "*");
    assert.deepEqual(await body(res), { error: "internal server error" });
    const away = await app.request(`/api/v1/cas/${S4}`, {}, down);
    assert.deepEqual([away.status, away.headers.get("retry-after"), away.headers.get("access-control-allow-origin"), await body(away)],
      [503, "5", "*", { error: "the database cannot be reached now; try again" }]);
    assert.equal((await app.request("/admin/status", { headers: { "x-maint-key": "k" } }, down)).status, 500);
    assert.deepEqual(log.lines.map((l) => [l.step, l.attempt, l.gave_up, l.error]), [1, 2, 3].map((n) => ["GET /api/v1/cas/:sha256", n, n === 3, "ECONNREFUSED"]));
  } finally {
    console.error = logged;
    log.restore();
  }
});

test("GET /api/v1/packages resolves release, and 404s what was never published", async () => {
  const res = await app.request("/api/v1/packages/release/S4Vectors", {}, env);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("access-control-allow-origin"), "*");
  const doc = await body(res);
  assert.equal(doc.bioc_version, "3.24");
  assert.equal(doc.repo, "bioc");
  assert.equal(doc.current.repo, "bioc");
  assert.equal(doc.current.source.md5, "c".repeat(32));
  assert.equal((await app.request("/api/v1/packages/3.25/S4Vectors", {}, env)).status, 404);
  assert.equal((await app.request("/api/v1/packages/3.24/bioc/S4Vectors", {}, env)).status, 404, "the repository is not in the path");
  assert.equal((await app.request("/api/v1/packages/oldrel/S4Vectors", {}, env)).status, 400);
});

test("GET /api/v1/cas/{sha256}", async () => {
  const doc = await body(await app.request(`/api/v1/cas/${S4}`, {}, env));
  assert.deepEqual(doc.publications.map((p: { package: string; as: string }) => [p.package, p.as]), [["S4Vectors", "source"]]);
  assert.equal((await app.request(`/api/v1/cas/${"0".repeat(64)}`, {}, env)).status, 404);
});

test("GET / is a landing page pointing at the docs and status", async () => {
  const res = await app.request("/", {}, env);
  assert.equal(res.status, 200);
  const html = await res.text();
  for (const link of ['href="/docs"', 'href="/status"', 'href="/openapi.json"', 'href="/data/datapackage.json"']) assert.ok(html.includes(link), link);
});

test("POST /intake/hint is gone: a plain 404", async () => {
  const res = await app.request("/intake/hint", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ gh_repo: "seandavi/bioc-builder-toy", run_id: 1 }) }, env);
  assert.deepEqual([res.status, await res.text()], [404, "404 Not Found"]);
});

test("GET /docs renders /openapi.json with Scalar", async () => {
  const res = await app.request("/docs", {}, env);
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") ?? "", /text\/html/);
  assert.match(await res.text(), /url: '\/openapi.json'/);
});

test("GET /openapi.json is generated from the routes", async () => {
  const doc = await body(await app.request("/openapi.json", {}, env));
  assert.deepEqual(Object.keys(doc.paths).sort(), [
    "/api/v1/binary-checks/pending",
    "/api/v1/cas/{sha256}",
    "/api/v1/changes/{bioc_version}",
    "/api/v1/jobs/{job}",
    "/api/v1/metadata/{bioc_version}/packages.json",
    "/api/v1/metadata/{bioc_version}/tree.json",
    "/api/v1/packages/{bioc_version}/{package}",
    "/api/v1/unresolvable/{bioc_version}",
    "/builds/{job}",
    "/checks/{job}",
    "/data/datapackage.json",
    "/data/history/package_changes.parquet",
    "/gate",
    "/logs/{job}",
    "/raw/builds/{job}", "/raw/checks/{job}", "/raw/logs/{job}",
    "/raw/obs/{universe}/{day}/{file}",
    "/status",
    "/v1/builds", "/v1/builds/{id}", "/v1/builds/{id}/files/{sha256}",
    "/v1/builds/{id}/jobs/{job_id}/check", "/v1/builds/{id}/jobs/{job_id}/log",
    "/v1/observations",
  ]);
  // packages.json is documented field by field, not as an open object.
  const rec = doc.components.schemas.PackageRecord;
  assert.deepEqual(rec.required, ["Package", "Version"]);
  assert.deepEqual(rec.properties.Depends, { type: "array", items: { type: "string" } });
  assert.deepEqual(rec.properties.dependsOnMe, { type: "array", items: { type: "string" } });
  assert.deepEqual(rec.properties.hasNEWS, { type: "boolean" });
  assert.deepEqual(rec.properties.Title, { type: "string" });
  assert.deepEqual(doc.paths["/api/v1/metadata/{bioc_version}/packages.json"].get.responses["200"]
    .content["application/json"].schema, { type: "object", additionalProperties: { $ref: "#/components/schemas/PackageRecord" } });
  assert.deepEqual(Object.keys(doc.components.schemas.Status.properties), ["generated_at", "cron", "capture", "observations", "coverage", "unresolvable", "origin_bioconductor", "pointers", "unresolved_failures", "pushed_builds", "waiting_copies", "retention"]);
  assert.deepEqual(Object.keys(doc.components.schemas.Status.properties.cron.items.properties), ["step", "at", "ok", "code", "counts"]);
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
  // The same three under /raw/, their address since #346.
  for (const path of ["/logs/123", "/checks/123", "/builds/123", "/logs/124", "/logs/12a"]) {
    const [old, raw] = [await get(path), await get(`/raw${path}`)];
    assert.deepEqual([raw.status, raw.headers.get("content-type"), raw.headers.get("cache-control"), raw.headers.get("access-control-allow-origin"), await raw.text()],
      [old.status, old.headers.get("content-type"), old.headers.get("cache-control"), "*", await old.text()], path);
  }
  for (const path of ["/logs/12a", "/checks/-1", "/logs/bioc/123"]) {
    const res = await get(path);
    assert.ok(res.status === 400 || res.status === 404, path);
  }
});

test("GET /logs and /checks: a capture stored gzipped is sent as gzip when accepted, as text otherwise", async () => {
  const { bucket } = testBucket();
  await bucket.put("logs/bioc/125.txt", await gzip("a gzipped log"), { httpMetadata: { contentEncoding: "gzip" } });
  await bucket.put("checks/bioc/125.json", await gzip(JSON.stringify({ "00check.log": "Status: OK" })),
    { httpMetadata: { contentEncoding: "gzip" } });
  const get = (path: string, headers: Record<string, string> = {}) => app.request(path, { headers }, { ...env, BUCKET: bucket });
  const gz = await get("/logs/125", { "accept-encoding": "gzip, br" });
  assert.equal(gz.status, 200);
  assert.equal(gz.headers.get("content-encoding"), "gzip");
  assert.equal(gz.headers.get("content-type"), "text/plain; charset=utf-8");
  assert.equal(gz.headers.get("access-control-allow-origin"), "*");
  assert.equal(gunzipSync(new Uint8Array(await gz.arrayBuffer())).toString(), "a gzipped log");
  const text = await get("/logs/125");
  assert.equal(text.headers.get("content-encoding"), null);
  assert.equal(await text.text(), "a gzipped log");
  // A strong ETag may not be shared between content codings: the text's is weak.
  for (const [path, key] of [["/logs/125", "logs/bioc/125.txt"], ["/checks/125", "checks/bioc/125.json"]]) {
    const { httpEtag } = (await bucket.head(key))!;
    assert.equal((await get(path, { "accept-encoding": "gzip" })).headers.get("etag"), httpEtag);
    assert.equal((await get(path)).headers.get("etag"), `W/${httpEtag}`);
  }
  // One stored uncompressed has one form, and keeps its own.
  await bucket.put("logs/bioc/126.txt", "a plain log");
  for (const accept of ["gzip", "identity"])
    assert.equal((await get("/logs/126", { "accept-encoding": accept })).headers.get("etag"), (await bucket.head("logs/bioc/126.txt"))!.httpEtag);
  assert.deepEqual(await (await get("/checks/125")).json(), { "00check.log": "Status: OK" });
});

test("GET /data/history/package_changes.parquet: whole, by range, HEAD, CORS, and 404 before the first build", async () => {
  const { bucket } = testBucket();
  const get = (headers: Record<string, string> = {}, method = "GET") =>
    app.request("https://registry.bioconductor.org/data/history/package_changes.parquet", { method, headers }, { ...env, BUCKET: bucket });
  assert.equal((await get()).status, 404);
  await bucket.put("history/package_changes.parquet", "PAR1-0123456789-PAR1");
  const whole = await get({ origin: "https://example.org" });
  assert.equal(whole.status, 200);
  assert.equal(whole.headers.get("content-type"), "application/vnd.apache.parquet");
  assert.equal(whole.headers.get("accept-ranges"), "bytes");
  assert.equal(whole.headers.get("content-length"), "20");
  assert.equal(whole.headers.get("access-control-allow-origin"), "*");
  assert.match(whole.headers.get("access-control-expose-headers") ?? "", /content-range/);
  assert.equal(await whole.text(), "PAR1-0123456789-PAR1");
  // A Parquet reader reads the footer first (a suffix range), then the row groups it needs.
  const tail = await get({ range: "bytes=-4" });
  assert.equal(tail.status, 206);
  assert.equal(tail.headers.get("content-range"), "bytes 16-19/20");
  assert.equal(await tail.text(), "PAR1");
  const mid = await get({ range: "bytes=5-9" });
  assert.equal(mid.headers.get("content-range"), "bytes 5-9/20");
  assert.equal(await mid.text(), "01234");
  assert.equal((await get({ range: "bytes=20-" })).status, 416);
  const head = await get({}, "HEAD");
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("content-length"), "20");
});

test("GET /data/datapackage.json: the producers' entries as stored, without listing the bucket; 404 before the first", async () => {
  const { bucket } = testBucket();
  bucket.list = () => { throw new Error("listed"); };
  const get = () => app.request("https://registry.bioconductor.org/data/datapackage.json", {}, { ...env, BUCKET: bucket });
  await bucket.put("history/package_changes.parquet", "PAR1");
  const none = await get();
  assert.deepEqual([none.status, await none.json()], [404, { error: "not found" }], "a file whose producer has not described it yet");
  const entry = { name: "package-changes", path: "https://registry.bioconductor.org/data/history/package_changes.parquet", stability: "transitional", other: 1 };
  await bucket.put("history/package_changes.resource.json", JSON.stringify(entry));
  const res = await get();
  assert.deepEqual([res.status, res.headers.get("access-control-allow-origin"), res.headers.get("cache-control")], [200, "*", "public, max-age=300"]);
  const doc = await body(res);
  assert.equal(doc.$schema, "https://datapackage.org/profiles/2.0/datapackage.json");
  assert.deepEqual(doc.resources, [entry]);
  assert.match((await body(await app.request("/openapi.json", {}, env))).info.description, /\(\/data\/datapackage\.json\)/);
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
  assert.deepEqual(s4.failure, { version: "0.52.0", commit: "def", job: 13, config: "linux-release-x86_64", check: "ERROR" });
  assert.equal(doc.packages.BiocSet.published, null);
  assert.deepEqual(doc.packages.BiocSet.jobs, []);
  assert.equal(JSON.stringify(doc).includes("\"universe\""), false, "readers see branches, not universes");
});

test("GET /api/v1/packages answers for a package gated or built but never published, with why", async () => {
  // BiocSet is only gated and Broken only built, by the checks.json test's fixtures.
  const gated = await body(await app.request("/api/v1/packages/3.24/BiocSet", {}, env));
  assert.equal(gated.current, null);
  assert.deepEqual(gated.history, []);
  assert.equal(gated.checks.package, "BiocSet");
  assert.equal(gated.repo, "bioc", "from its gate decision");
  assert.ok(gated.checks.gate);
  const built = await body(await app.request("/api/v1/packages/3.24/Broken", {}, env));
  assert.deepEqual(built.checks.jobs.map((j: { check: string }) => j.check), ["ERROR"]);
  const s4 = await body(await app.request("/api/v1/packages/3.24/S4Vectors", {}, env));
  assert.equal(s4.checks.published.version, "0.50.1");
  assert.equal((await app.request("/api/v1/packages/3.24/NeverSeen", {}, env)).status, 404);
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

test("GET /api/v1/jobs/{job}: the address of its log, check and build environment, whatever the queue or the bucket says", async () => {
  const { bucket } = testBucket();
  const at = "https://registry.bioconductor.org/raw";
  const links = { log: `${at}/logs/11`, check: `${at}/checks/11`, build: `${at}/builds/11` };
  const set = (status: string, expired: string | null = null) =>
    db.sql`update capture_queue set status = ${status}, expired_at = ${expired} where job = 11`;
  const serves = () => Promise.all(Object.values(links).map(async (u) => (await app.request(u, {}, { ...env, BUCKET: bucket })).status));
  // The job's document never asks the bucket, so R2 failing does not fail it.
  const down = new Proxy({}, { get: () => () => Promise.reject(new Error("R2 is down")) }) as R2Bucket;
  const raw = async () => {
    const res = await app.request("/api/v1/jobs/11", {}, { ...env, BUCKET: down });
    assert.equal(res.status, 200);
    return (await body(res)).raw;
  };
  assert.deepEqual([await raw(), await serves()], [links, [404, 404, 404]], "nothing captured");
  await bucket.put("logs/bioc-release/11.txt", "log");
  await bucket.put("checks/bioc-release/11.json", "{}");
  await bucket.put("builds/bioc-release/11.json", "{}");
  // pending with the bytes there: a log queued again (recordObservation).
  for (const [status, expired] of [["done", null], ["pending", null], ["gone", null], ["done", "2026-12-01"]] as const) {
    await set(status, expired);
    assert.deepEqual([await raw(), await serves()], [links, [200, 200, 200]], `${status} ${expired}`);
  }
  await set("pending");
});

test("GET /v1/observations and /raw/obs: the snapshots in the table, gzipped or plain, and no other key", async () => {
  const { bucket } = testBucket();
  const at = "https://registry.bioconductor.org";
  const get = (path: string, headers: Record<string, string> = {}, method = "GET") =>
    app.request(path.startsWith("/") ? at + path : path, { headers, method }, { ...env, BUCKET: bucket });
  const plain = "obs/bioc/dt=2026-10-01/2026-10-01T00:00:00.000Z-aaaaaaaaaaaa.json";
  const gz = "obs/bioc/dt=2026-10-02/2026-10-02T00:00:00.000Z-bbbbbbbbbbbb.json.gz";
  const lost = "obs/bioc-release/dt=2026-10-02/2026-10-02T00:00:00.000Z-cccccccccccc.json.gz";
  const unlisted = "obs/bioc/dt=2026-10-03/2026-10-03T00:00:00.000Z-dddddddddddd.json";
  await bucket.put(plain, "[1]");
  await bucket.put(gz, await gzip("[2]"), { httpMetadata: { contentType: "application/json" } });
  await bucket.put(unlisted, "[3]");
  for (const [universe, digest, ts, key] of [["bioc", "o1", "2026-10-01", plain], ["bioc", "o2", "2026-10-02", gz], ["bioc-release", "o3", "2026-10-02", lost]])
    await db.sql`insert into observations (universe, digest, obs_ts, r2_key) values (${universe}, ${digest}, ${ts + "T00:00:00Z"}, ${key})`;

  const list = async (q: string) => body(await get(`/v1/observations?${q}`));
  const digests = (r: any) => r.observations.map((o: { digest: string }) => o.digest).sort();
  const all = await list("");
  // d1 and d2 are the job tests' fixtures, of bioc-release in November.
  assert.deepEqual([digests(all), all.next], [["d1", "d2", "o1", "o2", "o3"], null]);
  assert.deepEqual(all.observations[0], { universe: "bioc", obs_ts: "2026-10-01T00:00:00.000Z", digest: "o1", url: `${at}/raw/${plain}` });
  assert.deepEqual(digests(await list("universe=bioc")), ["o1", "o2"]);
  assert.deepEqual(digests(await list("since=2026-10-02")), ["d1", "d2"], "after, not at");
  assert.deepEqual(await list("since=2027-01-01T00:00:00Z"), { observations: [], next: null });
  assert.equal((await list("since=0000-01-01")).observations.length, 5);
  // Two snapshots of one moment are on one page, so that going on from its time skips neither.
  const pages = [];
  for (let next: string | null = "1970-01-01"; next;) {
    const page: any = await list(`limit=2&since=${next}`);
    pages.push(digests(page));
    next = page.next;
  }
  assert.deepEqual(pages, [["o1", "o2", "o3"], ["d1", "d2"], []]);
  for (const bad of ["universe=cran", "universe=", "since=", "since=yesterday", "since=2026-13-01", "limit=0", "limit=1001", "limit=x"])
    assert.equal((await get(`/v1/observations?${bad}`)).status, 400, bad);
  assert.equal((await get("/v1/observations")).headers.get("access-control-allow-origin"), "*");

  const p = await get(all.observations[0].url);
  assert.deepEqual([p.status, p.headers.get("content-type"), p.headers.get("cache-control"), await p.text()], [200, "application/json", "no-store", "[1]"]);
  // A gzip file, not JSON in gzip coding, whatever the client accepts: DuckDB and others unpack by the name.
  for (const accept of ["gzip", "identity"]) {
    const z = await get(`/raw/${gz}`, { "accept-encoding": accept });
    assert.deepEqual([z.status, z.headers.get("content-type"), z.headers.get("content-encoding"), z.headers.get("access-control-allow-origin")],
      [200, "application/gzip", null, "*"]);
    assert.equal(gunzipSync(new Uint8Array(await z.arrayBuffer())).toString(), "[2]");
  }
  const statuses = [];
  for (const range of ["bytes=1-1", "bytes=3-", "lines=1-1"]) statuses.push((await get(`/raw/${plain}`, { range })).status);
  assert.deepEqual(statuses, [206, 416, 200]);
  const op = (await body(await get("/openapi.json"))).paths["/raw/obs/{universe}/{day}/{file}"].get;
  assert.deepEqual([Object.keys(op.responses), op.parameters.find((q: { in: string }) => q.in === "header")?.name], [["200", "206", "404", "416"], "range"]);
  assert.equal((await get(`/raw/${plain.replace("=", "%3D")}`)).status, 200);
  assert.equal((await get(`/raw/${plain}`, {}, "HEAD")).headers.get("content-length"), "3");
  // In the bucket and not in the table, in the table and not in the bucket, another universe's.
  for (const key of [unlisted, lost, gz.replace("/bioc/", "/bioc-release/")]) {
    const res = await get(`/raw/${key}`);
    assert.deepEqual([res.status, res.headers.get("cache-control"), await res.json()], [404, null, { error: "not found" }], key);
  }
  // r-universe back at an earlier state: poll() moves the row, and the old address goes though its object is still there.
  const moved = gz.replaceAll("2026-10-02", "2026-10-04");
  await bucket.put(moved, await gzip("[2]"));
  await db.sql`update observations set r2_key = ${moved}, obs_ts = '2026-10-04T00:00:00Z' where digest = 'o2'`;
  assert.deepEqual([(await get(`/raw/${gz}`)).status, (await get(`/raw/${moved}`)).status, await bucket.head(gz) !== null], [404, 200, true]);
  for (const path of ["obs/bioc/dt=2026-10-01/%00.json", "obs/bioc/dt=2026-10-01/..%2f..%2fx.json", "obs/cran/dt=2026-10-01/x.json"])
    assert.equal((await get(`/raw/${path}`)).status, 400, path);
  await db.sql`delete from observations where digest in ('o1', 'o2', 'o3')`;
});

test("a branch name is accepted wherever a version is", async () => {
  const res = await app.request("/api/v1/packages/RELEASE_3_24/S4Vectors", {}, env);
  assert.equal(res.status, 200);
  assert.equal((await body(res)).bioc_version, "3.24");
});

test("GET /api/v1/changes: resolves versions, resumes from a revision, 400s a bad since", async () => {
  // The fixtures publish S4Vectors, then the first test inserts limma by hand at revision 1.
  const all = await body(await app.request("/api/v1/changes/release?since=0", {}, env));
  assert.equal(all.revision, 1);
  assert.equal(all.since, 0);
  assert.deepEqual(all.packages.map((p: { package: string }) => p.package).sort(), ["S4Vectors", "limma"]);
  assert.deepEqual(all.packages.find((p: { package: string }) => p.package === "S4Vectors"),
    { package: "S4Vectors", repo: "bioc", version: "0.50.1", revision: 1 });
  const res = await app.request("/api/v1/changes/RELEASE_3_24?since=1", {}, env);
  assert.equal(res.headers.get("access-control-allow-origin"), "*");
  assert.deepEqual(await body(res), { revision: 1, since: 1, packages: [] });
  assert.deepEqual((await body(await app.request("/api/v1/changes/3.24", {}, env))).packages.length, 2, "since defaults to 0");
  for (const q of ["since=-1", "since=1.5", "since=x", "since="]) {
    const bad = await app.request(`/api/v1/changes/3.24?${q}`, {}, env);
    assert.equal(bad.status, 400, q);
    assert.ok((await body(bad)).error);
  }
  assert.equal((await app.request("/api/v1/changes/oldrel", {}, env)).status, 400);
  assert.equal((await app.request("/api/v1/changes/3.24/bioc", {}, env)).status, 404, "the repository is not in the path");
});

test("GET /api/v1/changes: a move is a change, with the new repository and a new revision", async () => {
  // MovePkg 2.0.0 is in 3.25's bioc, from the /gate test.
  const before = (await body(await app.request("/api/v1/changes/3.25", {}, env))).revision;
  await publish(db.sql, { bioc_version: "3.25", repo: "data/experiment", src_sha256: "f".repeat(64), origin: "r-universe", archs: ["linux"] });
  const res = await body(await app.request(`/api/v1/changes/3.25?since=${before}&repo=bioc`, {}, env));
  assert.deepEqual(res, { revision: before + 1, since: before,
    packages: [{ package: "MovePkg", repo: "data/experiment", version: "2.0.0", revision: before + 1 }] },
    "the feed is version-wide: repo= filters nothing");
});

test("GET /api/v1/metadata/{bioc_version}/packages.json renders the current publications, filtered by repo", async () => {
  // A data/annotation package that depends on S4Vectors: a reverse edge across repositories.
  const org = "e".repeat(64);
  await putCasObject(db.sql, { sha256: org, size_bytes: 1 });
  await putPackageVersion(db.sql, { src_sha256: org, package: "org.Hs.eg.db", version: "3.22.0",
    description: { Package: "org.Hs.eg.db", Version: "3.22.0", License: "Artistic-2.0", Depends: "S4Vectors" } });
  await publish(db.sql, { bioc_version: "3.24", repo: "data/annotation", src_sha256: org, origin: "r-universe", archs: ["linux"] });
  const res = await app.request("/api/v1/metadata/release/packages.json?repo=bioc", {}, env);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("access-control-allow-origin"), "*");
  const doc = await body(res);
  // limma was inserted by hand with an empty DESCRIPTION, so it is left out, as VIEWS leaves it.
  assert.deepEqual(Object.keys(doc), ["S4Vectors"]);
  assert.deepEqual(doc.S4Vectors, { Package: "S4Vectors", Version: "0.50.1", License: "Artistic-2.0",
    "source.ver": "src/contrib/S4Vectors_0.50.1.tar.gz", dependsOnMe: ["org.Hs.eg.db"] });
  assert.deepEqual(Object.keys(await body(await app.request("/api/v1/metadata/3.24/packages.json?repo=data/annotation", {}, env))),
    ["org.Hs.eg.db"]);
  assert.deepEqual(Object.keys(await body(await app.request("/api/v1/metadata/3.24/packages.json", {}, env))).sort(),
    ["S4Vectors", "org.Hs.eg.db"], "no repo: every repository");
  assert.deepEqual(await body(await app.request("/api/v1/metadata/3.24/packages.json?repo=books", {}, env)), {});
  assert.equal((await app.request("/api/v1/metadata/3.24/packages.json?repo=cran", {}, env)).status, 400);
  assert.equal((await app.request("/api/v1/metadata/3.24/bioc/packages.json", {}, env)).status, 404);
});

test("GET /api/v1/metadata/{bioc_version}/tree.json renders the version's vocabulary over its publications", async () => {
  assert.equal((await app.request("/api/v1/metadata/3.25/tree.json", {}, env)).status, 404, "no vocabulary yet");
  assert.equal((await app.request("/api/v1/metadata/9.99/tree.json", {}, env)).status, 404);
  await setBiocViewsVocab(db.sql, "3.24", "RELEASE_3_24",
    { BiocViews: ["Software", "AnnotationData"], Software: ["Infrastructure"], AnnotationData: ["Organism"] });
  const res = await app.request("/api/v1/metadata/RELEASE_3_24/tree.json", {}, env);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("access-control-allow-origin"), "*");
  // S4Vectors (bioc) and org.Hs.eg.db (data/annotation) have no biocViews: each is its root's.
  assert.deepEqual(await body(res), [
    { data: "Software (1)", attr: { packageList: "S4Vectors", id: "Software" },
      children: [{ childnum: 0, data: "Infrastructure", children: [] }] },
    { data: "AnnotationData (1)", attr: { packageList: "org.Hs.eg.db", id: "AnnotationData" },
      children: [{ childnum: 0, data: "Organism", children: [] }] },
  ]);
});

test("GET /api/v1/binary-checks/pending, then POST /admin/binary-checks lists what loaded", async () => {
  const { bucket } = testBucket();
  const benv = { ...env, BUCKET: bucket };
  const IMG = `bioconductor/bioconductor_docker@sha256:${"9".repeat(64)}`;
  const at = { bioc_version: "3.25", repo: "bioc", origin: "r-universe" as const, archs: ["linux"] };
  const put = async (pkg: string, desc: Record<string, string>, arch: string) => {
    const hash = (s: string) => createHash("sha256").update(s).digest("hex");
    const src = hash(`${pkg}-src`), bin = hash(`${pkg}-linux`);
    for (const sha of [src, bin]) await putCasObject(db.sql, { sha256: sha, size_bytes: 1 });
    await putPackageVersion(db.sql, { src_sha256: src, package: pkg, version: "1.0",
      description: { Package: pkg, Version: "1.0", License: "MIT", NeedsCompilation: "yes", ...desc } });
    await publish(db.sql, { ...at, src_sha256: src, binaries: [{ os: "linux", r_minor: "4.6", arch, distro: "resolute",
      filename: `${pkg}_1.0.tar.gz`, sha256: bin }] });
    return bin;
  };
  // Dependencies first, else by name: zz before aa, and both before mm, which needs aa.
  const zz = await put("zz", {}, "arm64");
  const aa = await put("aa", { Imports: "zz" }, "arm64");
  const mm = await put("mm", { LinkingTo: "aa (>= 1.0)" }, "arm64");
  await put("x86only", {}, "x86_64");
  const pending = (q: string) => app.request(`/api/v1/binary-checks/pending?${q}`, {}, benv);
  const q = `bioc_version=devel&arch=aarch64&image=${IMG}`;
  const res = await pending(q);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("access-control-allow-origin"), "*");
  const doc = await body(res);
  assert.deepEqual({ ...doc, binaries: doc.binaries.map((b: any) => b.package) },
    { bioc_version: "3.25", r_minor: "4.6", arch: "aarch64", image: IMG, binaries: ["zz", "aa", "mm"] });
  assert.deepEqual(doc.binaries[0], { package: "zz", version: "1.0", sha256: zz, repo: "bioc",
    path: "/packages/3.25/bioc/bin/linux/resolute-aarch64/4.6/src/contrib/zz_1.0.tar.gz" });
  assert.deepEqual((await body(await pending(`${q}&limit=2`))).binaries.map((b: any) => b.package), ["zz", "aa"]);
  for (const bad of ["arch=arm64", "limit=0", "limit=501", "limit=x", "image=bioconductor_docker:devel"])
    assert.equal((await pending(`${q}&${bad}`)).status, 400, bad);
  assert.equal((await pending(`bioc_version=3.25&image=${IMG}`)).status, 400, "arch is required");
  assert.equal((await pending(`bioc_version=9.99&arch=aarch64&image=${IMG}`)).status, 404);

  const post = (b: unknown, key = "k") => app.request("/admin/binary-checks", {
    method: "POST", headers: { "x-maint-key": key, "content-type": "application/json" }, body: JSON.stringify(b),
  }, benv);
  const ok = { image: IMG, image_tag: "devel", arch: "aarch64", results: [{ sha256: zz, ok: true }, { sha256: aa, ok: false, detail: "E".repeat(1990) + "the end" + "!".repeat(10) }] };
  assert.equal((await post(ok, "wrong")).status, 403);
  for (const b of [{}, { ...ok, arch: "arm64" }, { ...ok, image: "x" }, { ...ok, results: [] },
    { ...ok, results: [{ sha256: zz, ok: true }, { sha256: zz, ok: false }] }, { ...ok, results: [{ sha256: "z", ok: true }] }])
    assert.equal((await post(b)).status, 400, JSON.stringify(b).slice(0, 80));
  const unknown = await post({ ...ok, results: [{ sha256: "0".repeat(64), ok: true }] });
  assert.equal(unknown.status, 400);
  assert.match((await body(unknown)).error, /not a published Linux binary: 0{64}/);

  // While another call is rewriting the repository, it is recorded, and left to that one.
  await db.sql`insert into repo_writes (bioc_version, repo, wanted, lease, leased_until)
    values ('3.25', 'bioc', 1, gen_random_uuid(), now() + interval '1 minute')`;
  assert.deepEqual(await body(await post(ok)), { recorded: 2, materialized: [], due: ["3.25/bioc"] });
  await db.sql`update repo_writes set leased_until = now()`;
  assert.deepEqual(await body(await post(ok)), { recorded: 2, materialized: ["3.25/bioc"], due: [] });
  const [row] = await db.sql`select arch, detail from binary_checks where sha256 = ${aa}`;
  assert.equal(row.arch, "arm64", "stored in CRAN's spelling");
  assert.equal(row.detail.length, 2000);
  assert.ok(row.detail.endsWith("the end" + "!".repeat(10)), "a long detail keeps its end");
  const listed = (await bucket.get("packages/3.25/bioc/bin/linux/resolute-aarch64/4.6/src/contrib/PACKAGES"))!;
  assert.deepEqual([...(await listed.text()).matchAll(/^Package: (.+)$/gm)].map((m) => m[1]), ["zz"]);
  assert.deepEqual((await body(await pending(q))).binaries.map((b: any) => [b.package, b.sha256]), [["mm", mm]]);
});
