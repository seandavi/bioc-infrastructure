import { test, after } from "node:test";
import assert from "node:assert/strict";
import app from "./index.ts";
import { publish, putCasObject, putPackageVersion, recordDecisions, setBiocVersions, setPointersPending, statusSnapshot } from "./store.ts";
import { testDb } from "./testdb.ts";
import { testBucket } from "./testr2.ts";

const db = await testDb();
after(() => db.close());
// As the cron writes it: Dates as ISO strings.
const snapshot = async () => {
  const { generated_at, ...s } = JSON.parse(JSON.stringify(await statusSnapshot(db.sql)));
  assert.ok(Date.now() - Date.parse(generated_at) < 60_000);
  return s;
};

test("GET /status serves the cron's snapshot without querying the database, 503 before there is one", async () => {
  const store = testBucket();
  // Nothing listens on port 1: any query would fail the request.
  const env = { HYPERDRIVE: { connectionString: "postgres://nobody@127.0.0.1:1/none" }, BUCKET: store.bucket };
  const none = await app.request("/status", {}, env);
  assert.equal(none.status, 503);
  assert.deepEqual(await none.json(), { error: "no status yet" });
  const doc = JSON.stringify({ generated_at: "2026-12-04T12:00:00.000Z", cron: [] });
  await store.bucket.put("status.json", doc, { httpMetadata: { contentType: "application/json" } });
  for (let i = 0; i < 3; i++) {
    const res = await app.request("/status", {}, env);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "application/json");
    assert.equal(res.headers.get("access-control-allow-origin"), "*");
    assert.equal(res.headers.get("cache-control"), "public, max-age=60");
    assert.equal(await res.text(), doc);
  }
});

test("the status snapshot of an empty database", async () => {
  assert.deepEqual(await snapshot(), {
    cron: [], capture: { queue: [], gone_total: 0, gone_last_7d: 0, oldest_pending_expires_at: null, margin_days: null },
    observations: [], coverage: [], unresolvable: [], origin_bioconductor: [], pointers: [], unresolved_failures: [], pushed_builds: { assigned: 0, builds: [] },
    waiting_copies: [], rendered: [], retention: { due: null, store: null },
  });
});

test("the status snapshot counts failed builds with no version in each universe's newest recorded observation", async () => {
  await db.sql`insert into observations (universe, digest, obs_ts, r2_key, recorded_at) values
    ('bioc-release', 'f1', '2026-12-16T13:00:00Z', 'k', now()), ('bioc-release', 'f2', '2026-12-16T14:00:00Z', 'k', now()),
    ('bioc-release', 'f3', '2026-12-16T15:00:00Z', 'k', null)`;
  // Counted: 1. Not: one with a version, one gone from the feed since, and a build.
  await db.sql`insert into job_runs (universe, job, package, failure, bioc_version, first_obs_ts, last_obs_ts) values
    ('bioc-release', 1, 'HMP2Data', true, null, '2026-12-16T14:00:00Z', '2026-12-16T14:00:00Z'),
    ('bioc-release', 2, 'spatialLIBD', true, '3.24', '2026-12-16T14:00:00Z', '2026-12-16T14:00:00Z'),
    ('bioc-release', 3, 'old', true, null, '2026-12-16T13:00:00Z', '2026-12-16T13:00:00Z'),
    ('bioc-release', 4, 'built', false, null, '2026-12-16T14:00:00Z', '2026-12-16T14:00:00Z')`;
  assert.deepEqual((await snapshot()).unresolved_failures, [{ universe: "bioc-release", count: 1 }]);
  await db.sql`delete from job_runs`;
  await db.sql`delete from observations`;
});

test("the status snapshot: cron steps, the capture queue, observations and coverage", async () => {
  await setBiocVersions(db.sql,
    `release_version: "3.24"\ndevel_version: "3.25"\nr_ver_for_bioc_ver:\n  "3.23": "4.5"\n  "3.24": "4.6"\n  "3.25": "4.6"\n`);
  // Two current publications in 3.24 (bioc, data/experiment), one superseded, one in 3.23 (no role);
  // and copies from bioconductor.org: one current in 3.23, one replaced by a build in 3.24.
  const rows: [number, string, string, string, string, "r-universe" | "bioconductor"][] = [
    [1, "a", "1.0", "bioc", "3.24", "r-universe"], [2, "a", "1.1", "bioc", "3.24", "r-universe"],
    [3, "b", "1.0", "data/experiment", "3.24", "bioconductor"], [5, "b", "1.0", "data/experiment", "3.24", "r-universe"],
    [4, "c", "1.0", "bioc", "3.23", "r-universe"], [6, "d", "1.0", "data/annotation", "3.23", "bioconductor"]];
  for (const [i, pkg, version, repo, v, origin] of rows) {
    const sha = String(i).repeat(64);
    await putCasObject(db.sql, { sha256: sha, size_bytes: 1 });
    await putPackageVersion(db.sql, { src_sha256: sha, package: pkg, version, description: { Package: pkg, Version: version } });
    await publish(db.sql, { bioc_version: v, repo, src_sha256: sha, origin, archs: origin === "r-universe" ? ["linux"] : [] });
  }
  const no = (rule: string) => ({ rule, ok: false }), yes = (rule: string) => ({ rule, ok: true });
  const d = (package_: string, version: string, propagate: boolean, reasons: { rule: string; ok: boolean }[], v = "3.25") =>
    ({ bioc_version: v, repo: "bioc", package: package_, version, origin: "r-universe" as const, propagate, archs: [], reasons });
  // x: blocked, then a newer version passed, so not blocked. y: two failing rules. z: one.
  await recordDecisions(db.sql, [d("x", "1.0", false, [no("families")]), d("y", "1.0", false, [no("families"), no("deps"), yes("version-parse")]),
    d("z", "1.0", false, [no("build-status")]), d("w", "1.0", false, [no("families")], "3.23")]);
  await recordDecisions(db.sql, [d("x", "1.1", true, [yes("families")])]);

  const soon = new Date(Date.now() + 2.5 * 864e5);
  await db.sql`insert into capture_queue (universe, job, kind, status, expires_at, done_at) values
    ('bioc', 1, 'log', 'pending', ${soon}, null),
    ('bioc', 1, 'check', 'pending', ${new Date(Date.now() + 30 * 864e5)}, null),
    ('bioc', 2, 'log', 'done', null, now()),
    ('bioc', 3, 'log', 'done', null, now() - interval '2 days'),
    ('bioc', 4, 'log', 'gone', null, now()),
    ('bioc', 5, 'check', 'gone', null, now() - interval '3 days'),
    ('bioc', 6, 'log', 'gone', null, now() - interval '8 days')`;
  await db.sql`insert into observations (universe, digest, obs_ts, r2_key, processed_at) values
    ('bioc', 'old', '2026-11-01T00:00:00Z', 'k', '2026-11-01T00:05:00Z'),
    ('bioc', 'new', '2026-11-02T00:00:00Z', 'k', null)`;
  await db.sql`insert into cron_state values ('capture', now(), false, 'http_401', ${db.sql.json({ done: 0, gone: 0, present: 0 })})`;
  // A step the cron no longer has.
  await db.sql`insert into cron_state values ('intake', now() - interval '3 days', false, 'no_token', '{}')`;
  // A step that died: still listed.
  await db.sql`insert into cron_state values ('versions', now() - interval '3 days', true, null, '{}')`;

  const s = await snapshot();
  assert.deepEqual(s.cron.map((c: any) => [c.step, c.ok, c.code, c.counts]), [
    ["capture", false, "http_401", { done: 0, gone: 0, present: 0 }], ["versions", true, null, {}]]);
  assert.deepEqual(s.capture.queue, [
    { kind: "check", status: "gone", count: 1, last_24h: 0 },
    { kind: "check", status: "pending", count: 1, last_24h: 0 },
    { kind: "log", status: "done", count: 2, last_24h: 1 },
    { kind: "log", status: "gone", count: 2, last_24h: 1 },
    { kind: "log", status: "pending", count: 1, last_24h: 0 },
  ]);
  assert.deepEqual([s.capture.gone_total, s.capture.gone_last_7d], [3, 2]);
  assert.equal(s.capture.oldest_pending_expires_at, soon.toISOString());
  assert.equal(s.capture.margin_days, 2.5);
  assert.deepEqual(s.observations, [{ universe: "bioc", obs_ts: "2026-11-02T00:00:00.000Z", processed_at: null }]);
  assert.deepEqual(s.coverage, [
    { role: "release", bioc_version: "3.24", publications: { bioc: 1, "data/experiment": 1 }, blocked: 0, blocked_by_rule: {} },
    { role: "devel", bioc_version: "3.25", publications: {}, blocked: 2,
      blocked_by_rule: { families: 1, deps: 1, "build-status": 1 } },
  ]);
  assert.deepEqual(s.origin_bioconductor, [{ bioc_version: "3.23", repo: "data/annotation", publications: 1 }]);
  // Every repository that has published; pending is null until a rewrite records it.
  await setPointersPending(db.sql, "3.24", "bioc", 120);
  assert.deepEqual((await snapshot()).pointers.map((p: any) => [p.bioc_version, p.repo, p.pending, !!p.synced_at]), [
    ["3.23", "bioc", null, false], ["3.23", "data/annotation", null, false],
    ["3.24", "bioc", 120, true], ["3.24", "data/experiment", null, false],
  ]);
});
