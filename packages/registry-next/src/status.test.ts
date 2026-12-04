import { test, after } from "node:test";
import assert from "node:assert/strict";
import app from "./index.ts";
import { publish, putCasObject, putPackageVersion, recordDecisions, setBiocVersions } from "./store.ts";
import { testDb } from "./testdb.ts";

const db = await testDb();
after(() => db.close());
const env = { HYPERDRIVE: { connectionString: db.url } };
const get = () => app.request("/status", {}, env);

test("GET /status on an empty database", async () => {
  const res = await get();
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("access-control-allow-origin"), "*");
  assert.equal(res.headers.get("cache-control"), "public, max-age=60");
  assert.deepEqual(await res.json(), {
    cron: [], capture: { queue: [], oldest_pending_expires_at: null, margin_days: null }, observations: [], coverage: [],
  });
});

test("GET /status: cron steps, the capture queue, observations and coverage", async () => {
  await setBiocVersions(db.sql,
    `release_version: "3.24"\ndevel_version: "3.25"\nr_ver_for_bioc_ver:\n  "3.23": "4.5"\n  "3.24": "4.6"\n  "3.25": "4.6"\n`);
  // Two current publications in 3.24 (bioc, data/experiment), one superseded, one in 3.23 (no role).
  const rows: [number, string, string, string, string][] = [[1, "a", "1.0", "bioc", "3.24"], [2, "a", "1.1", "bioc", "3.24"],
    [3, "b", "1.0", "data/experiment", "3.24"], [4, "c", "1.0", "bioc", "3.23"]];
  for (const [i, pkg, version, repo, v] of rows) {
    const sha = String(i).repeat(64);
    await putCasObject(db.sql, { sha256: sha, size_bytes: 1 });
    await putPackageVersion(db.sql, { src_sha256: sha, package: pkg, version, description: { Package: pkg, Version: version } });
    await publish(db.sql, { bioc_version: v, repo, src_sha256: sha, origin: "r-universe", archs: ["linux"] });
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
    ('bioc', 4, 'log', 'gone', null, now())`;
  await db.sql`insert into observations (universe, digest, obs_ts, r2_key, processed_at) values
    ('bioc', 'old', '2026-11-01T00:00:00Z', 'k', '2026-11-01T00:05:00Z'),
    ('bioc', 'new', '2026-11-02T00:00:00Z', 'k', null)`;
  await db.sql`insert into cron_state values ('capture', now(), false, ${db.sql.json({ error: "HTTP 401" })})`;

  const s = await (await get()).json() as any;
  assert.deepEqual(s.cron.map((c: any) => [c.step, c.ok, c.detail]), [["capture", false, { error: "HTTP 401" }]]);
  assert.deepEqual(s.capture.queue, [
    { kind: "check", status: "pending", count: 1, last_24h: 0 },
    { kind: "log", status: "done", count: 2, last_24h: 1 },
    { kind: "log", status: "gone", count: 1, last_24h: 1 },
    { kind: "log", status: "pending", count: 1, last_24h: 0 },
  ]);
  assert.equal(s.capture.oldest_pending_expires_at, soon.toISOString());
  assert.equal(s.capture.margin_days, 2.5);
  assert.deepEqual(s.observations, [{ universe: "bioc", obs_ts: "2026-11-02T00:00:00.000Z", processed_at: null }]);
  assert.deepEqual(s.coverage, [
    { role: "release", bioc_version: "3.24", publications: { bioc: 1, "data/experiment": 1 }, blocked: 0, blocked_by_rule: {} },
    { role: "devel", bioc_version: "3.25", publications: {}, blocked: 2,
      blocked_by_rule: { families: 1, deps: 1, "build-status": 1 } },
  ]);
});
