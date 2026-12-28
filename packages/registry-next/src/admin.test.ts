import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cron, errorCode } from "./admin.ts";
import { writeDue } from "./due.ts";
import app from "./index.ts";
import { ASSIGNMENTS } from "./record.ts";
import { REPOS } from "./store.ts";
import { testDb } from "./testdb.ts";
import { testBucket } from "./testr2.ts";

const db = await testDb();
const tmp = mkdtempSync(join(tmpdir(), "admin-test-"));
// The routes call the global fetch; no test reaches the network.
const realFetch = globalThis.fetch;
const pages: Record<string, string | Uint8Array> = {
  "https://bioconductor.org/config.yaml":
    `r_universe_release_version: "3.24"\nr_universe_devel_version: "3.25"\nrelease_version: "3.23"\n` +
    `devel_version: "3.24"\nr_ver_for_bioc_ver:\n  "3.23": "4.6"\n  "3.24": "4.6"\n`,
  "https://cloud.r-project.org/src/contrib/PACKAGES": "Package: Matrix\nVersion: 1.7\n",
  "https://bioconductor.org/packages/3.24/workflows/src/contrib/PACKAGES": "Package: rnaseqGene\nVersion: 1.0\n",
  "https://bioconductor.org/packages/3.24/data/annotation/src/contrib/PACKAGES": "Package: org.Hs.eg.db\nVersion: 1.0\n",
  "https://bioconductor.org/packages/3.24/data/experiment/src/contrib/PACKAGES": "Package: airway\nVersion: 1.0\n",
  "https://bioconductor.org/packages/3.24/books/src/contrib/PACKAGES": "Package: OSCA\nVersion: 1.0\n",
  "https://raw.githubusercontent.com/Bioconductor/biocViews/RELEASE_3_24/inst/dot/biocViewsVocab.dot": "BiocViews -> Software;\n",
  "https://raw.githubusercontent.com/Bioconductor/biocViews/devel/inst/dot/biocViewsVocab.dot": "BiocViews -> Software;\n",
};
// Pages by URL without its query; bytes with their length, as r-universe's store sends them.
globalThis.fetch = (async (u: string) => {
  const p = pages[u.split("?")[0]];
  if (p === undefined) return new Response("", { status: 404 });
  return new Response(p, typeof p === "string" ? {} : { headers: { "content-length": String(p.length) } });
}) as typeof fetch;
after(async () => {
  globalThis.fetch = realFetch;
  await db.close();
  rmSync(tmp, { recursive: true, force: true });
});

const store = testBucket();
const env = { HYPERDRIVE: { connectionString: db.url }, MAINT_KEY: "k", BUCKET: store.bucket };
const call = (path: string, method = "POST", key = "k") =>
  app.request(path, { method, headers: { "x-maint-key": key } }, env);
const body = (r: Response) => r.json() as Promise<any>;
// What marks every repository, of the two versions there are.
const ALL = ["3.24", "3.25"].flatMap((v) => REPOS.map((r) => `${v}/${r}`)).sort();
const allWritten = () => db.sql`update repo_writes set written = wanted`;
const repoFiles = () => [...store.objects.keys()].filter((k) => /^(pkg|packages\/[^/]+)\//.test(k));

// One source tarball in r-universe's store, and bioc-release reporting it.
mkdirSync(join(tmp, "demo"));
writeFileSync(join(tmp, "demo", "DESCRIPTION"), "Package: demo\nVersion: 1.0.0\nImports: Matrix\nLicense: MIT\n");
const gz = execFileSync("tar", ["-czf", "-", "--owner=0", "--group=0", "-C", tmp, "demo"]);
const sha = createHash("sha256").update(gz).digest("hex");
pages[`https://r2.ropensci.org/${sha}`] = gz;
const RU = "https://bioc-release.r-universe.dev/api/packages";
pages[RU] = JSON.stringify([{
  Package: "demo", Version: "1.0.0", _sha256: sha, _status: "success", RemoteRef: "RELEASE_3_24",
  _dependencies: [{ package: "Matrix", role: "Imports" }], _bioc: [{ repository: "bioc" }],
  _jobs: [{ config: "linux-release-x86_64", r: "4.6.2", check: "OK" }],
}]);
const d1 = createHash("sha256").update(pages[RU]).digest("hex");

test("the admin routes need the maintenance key", async () => {
  for (const [path, method] of [["/admin/status", "GET"], ["/admin/refresh", "POST"], ["/admin/poll?universe=bioc", "POST"],
    ["/admin/capture", "POST"], ["/admin/retention-report", "POST"], ["/admin/store-check", "POST"], ["/admin/import-jobs", "POST"],
    ["/admin/observe?universe=bioc", "POST"]])
    assert.equal((await call(path, method, "wrong")).status, 403, path);
});

test("POST /admin/refresh, /admin/poll, /admin/observe and GET /admin/status drive a backfill", async () => {
  const refreshed = await body(await call("/admin/refresh"));
  assert.deepEqual(refreshed.due, ALL, "published or not");
  await allWritten();
  assert.deepEqual(refreshed.known, { "3.24": 5, "3.25": "not on bioconductor.org yet" });
  assert.deepEqual(refreshed.vocab, { "3.24": 1, "3.25": 1 });

  assert.equal((await call("/admin/poll?universe=cran")).status, 400);
  const polled = await body(await call("/admin/poll?universe=bioc-release"));
  assert.equal(polled.status, "archived");
  assert.equal(polled.digest, d1);
  assert.deepEqual(await body(await call("/admin/poll?universe=bioc-release")), { status: "unchanged", digest: d1 });

  assert.equal((await call("/admin/observe?universe=cran")).status, 400);
  for (const limit of ["x", "", " ", "-1", "1.5", "501"])
    assert.equal((await call(`/admin/observe?universe=bioc&limit=${limit}`)).status, 400, `limit=${limit}`);
  const res = await call("/admin/observe?universe=bioc-release&limit=5");
  assert.equal(res.status, 200);
  assert.deepEqual(await body(res), {
    status: "processed", digest: d1, topped_up: 0, failed: [], remaining: 0, touched: [["3.24", "bioc"]],
    published: [{ bioc_version: "3.24", repo: "bioc", repo_by: "r-universe", package: "demo", version: "1.0.0" }],
    due: ALL,
  });
  assert.deepEqual(await body(await call("/admin/observe?universe=bioc-release")),
    { status: "unchanged", digest: d1, due: ALL });
  await allWritten();
  assert.equal((await call("/admin/materialize?bioc_version=3.24&repo=nope")).status, 400);
  const asked = await call("/admin/materialize?bioc_version=3.24&repo=books");
  assert.deepEqual([asked.status, await body(asked)], [202, { due: ["3.24/books"] }]);
  assert.deepEqual(repoFiles(), [], "no route writes a repository's files");

  const st = await body(await call("/admin/status", "GET"));
  assert.deepEqual(st.due, ["3.24/books"]);
  assert.deepEqual(st.publications, [{ bioc_version: "3.24", repo: "bioc", origin: "r-universe", current: 1 }]);
  assert.deepEqual(st.cas, { objects: 1, bytes: gz.length });
  assert.equal(st.observations.length, 1);
  assert.equal(st.observations[0].digest, d1);
  assert.ok(st.observations[0].processed_at);
});

test("POST /admin/capture drains the queue by hand, within limits", async () => {
  for (const q of ["logs=201", "checks=101", "logs=x", "checks=", "budget=9501", "budget=-1"])
    assert.equal((await call(`/admin/capture?${q}`)).status, 400, q);
  assert.deepEqual(await body(await call("/admin/capture")), { status: "skipped", reason: "no GITHUB_TOKEN" });
  // A queued log, and GitHub serving it.
  await db.sql`insert into capture_queue (universe, job, kind) values ('bioc', 42, 'log')`;
  pages["https://api.github.com/repos/r-universe/bioc/actions/jobs/42/logs"] = new TextEncoder().encode("the log");
  const res = await app.request("/admin/capture?logs=5&checks=0", { method: "POST", headers: { "x-maint-key": "k" } },
    { ...env, GITHUB_TOKEN: "t" });
  assert.deepEqual(await body(res), { status: "drained", done: 1, gone: 0, present: 0, touched: [], due: ["3.24/books"] });
  assert.ok(store.objects.has("logs/bioc/42.txt"));

  // A failed build in bioc-release's newest observation, given 3.24 by its log: its repository is due, and the cron
  // then lists it.
  await allWritten();
  const commit = "a".repeat(40);
  await db.sql`insert into job_runs (universe, job, package, version, config, "check", commit, failure, first_obs_ts, last_obs_ts)
    select 'bioc-release', 43, 'failed', '2.0.0', 'source', 'ERROR', ${commit}, true, max(obs_ts), max(obs_ts)
    from observations where universe = 'bioc-release' and recorded_at is not null`;
  await db.sql`insert into capture_queue (universe, job, kind) values ('bioc-release', 43, 'log')`;
  pages["https://api.github.com/repos/r-universe/bioc-release/actions/jobs/43/logs"] =
    new TextEncoder().encode(`2026-12-16T12:47:00.0000000Z   ref: ${commit}\n  "UPSTREAMBRANCH": "RELEASE_3_24",\n`);
  const attributed = await body(await app.request("/admin/capture?logs=5&checks=0",
    { method: "POST", headers: { "x-maint-key": "k" } }, { ...env, GITHUB_TOKEN: "t" }));
  assert.deepEqual([attributed.touched, attributed.due], [[["3.24", "bioc"]], ALL]);
  await db.sql`insert into repo_writer (leased_until) values ('epoch')`;
  await writeDue(store.bucket, db.sql);
  const checks = JSON.parse(new TextDecoder().decode(store.objects.get("packages/3.24/bioc/checks.json")!.bytes));
  assert.equal(checks.packages.failed.failure.job, 43);
});

test("POST /admin/import-jobs: job_runs widened, captures queued by what was copied, done never downgraded", async () => {
  const post = (b: unknown) => app.request("/admin/import-jobs",
    { method: "POST", headers: { "x-maint-key": "k", "content-type": "application/json" }, body: JSON.stringify(b) }, env);
  const row = (job: number, o: Record<string, unknown> = {}) => ({ universe: "bioc", job, package: "p", version: "1.0",
    config: "source", first_obs_ts: "2026-09-01T00:00:00Z", last_obs_ts: "2026-09-02T00:00:00Z", ...o });
  const FUTURE = new Date(Date.now() + 864e5).toISOString(), PAST = "2026-01-01T00:00:00Z";
  for (const bad of [null, {}, { rows: [row(1), row(1)] }, { rows: [row(1, { universe: "cran" })] },
    { rows: [row(1, { first_obs_ts: "yesterday" })] }, { rows: [row(-1)] }, { rows: Array.from({ length: 5001 }, (_, i) => row(i)) }])
    assert.equal((await post(bad)).status, 400, JSON.stringify(bad).slice(0, 80));
  const queue = async () => (await db.sql`select job::int, kind, status, attempts from capture_queue
    where job between 900 and 999 order by job, kind`).map((q) => Object.values(q).join(" "));

  assert.deepEqual(await body(await post({ rows: [
    row(900, { artifact: "a900", expires_at: FUTURE, log_captured: true }),
    row(901, { artifact: "a901", expires_at: PAST, failure: true }),
    row(902),
  ] })), { rows: 3, inserted: 3, updated: 0, capture: { pending: 2, done: 1, gone: 2 } });
  assert.deepEqual(await queue(), ["900 check pending 0", "900 log done 0", "901 check gone 0", "901 log gone 0", "902 log pending 0"]);
  const [r901] = await db.sql`select failure, expires_at from job_runs where job = 901`;
  assert.deepEqual([r901.failure, r901.expires_at.toISOString()], [true, "2026-01-01T00:00:00.000Z"]);

  // Seen again, wider and with other values: only the bounds move. 900's log stays done, its
  // check is now copied; 901's are now copied; 902's pending row keeps its attempts.
  await db.sql`update capture_queue set attempts = 3 where job = 902`;
  assert.deepEqual(await body(await post({ rows: [
    row(900, { version: "9.9", artifact: "a900", expires_at: FUTURE, first_obs_ts: "2026-08-01T00:00:00Z", check_captured: true }),
    row(901, { artifact: "a901", expires_at: PAST, log_captured: true, check_captured: true, last_obs_ts: "2026-08-15T00:00:00Z" }),
    row(902),
  ] })), { rows: 3, inserted: 0, updated: 3, capture: { pending: 0, done: 3, gone: 0 } });
  assert.deepEqual(await queue(), ["900 check done 0", "900 log done 0", "901 check done 0", "901 log done 0", "902 log pending 3"]);
  const runs = await db.sql`select job::int, version, first_obs_ts, last_obs_ts from job_runs where job in (900, 901) order by job`;
  // checks.json gets the commit of a job it lists from here, whether the job failed or not.
  await db.sql`update jobs set job = 41 where package = 'demo'`;
  const { checks: { repo, jobs } } = await body(await call("/api/v1/packages/3.24/demo", "GET"));
  assert.deepEqual([repo, jobs.map((j: any) => [j.job, j.commit])], ["bioc", [[41, null]]]);
  await allWritten();
  await post({ rows: [] });
  assert.deepEqual((await body(await call("/admin/status", "GET"))).due, []);
  await post({ rows: [row(41, { universe: "bioc-release", commit: "c".repeat(40) })] });
  assert.equal((await body(await call("/api/v1/packages/3.24/demo", "GET"))).checks.jobs[0].commit, "c".repeat(40));
  assert.ok((await body(await call("/admin/status", "GET"))).due.includes("3.24/bioc"));
  assert.deepEqual(runs.map((r) => [r.job, r.version, r.first_obs_ts.toISOString().slice(0, 10), r.last_obs_ts.toISOString().slice(0, 10)]),
    [[900, "1.0", "2026-08-01", "2026-09-02"], [901, "1.0", "2026-09-01", "2026-09-02"]]);
});

test("POST /admin/capture-sizes: sizes from a listing of the bucket, page by page, and nothing else changed", async () => {
  for (const q of ["", "prefix=cas", "prefix=logs&pages=0", "prefix=logs&pages=101"])
    assert.equal((await call(`/admin/capture-sizes?${q}`)).status, 400, q);
  await db.sql`delete from capture_queue`;
  const at = "2026-10-01T00:00:00.000Z";
  await db.sql`insert into capture_queue (builder, universe, job, kind, status, done_at) select 'r-universe', 'bioc', n, k, 'done', ${at}
    from generate_series(1, 1001) n, unnest(array['log', 'check']) k`;
  await db.sql`insert into capture_queue (builder, universe, job, kind, status, bytes) values
    ('b', 'b', 1, 'log', 'done', 3), ('b', 'b', 2, 'log', 'done', 9)`;
  const { bucket } = testBucket(), e = { ...env, BUCKET: bucket };
  for (let j = 1; j <= 1001; j++) await bucket.put(`logs/bioc/${j}.txt`, "x".repeat(j % 7));
  for (const [k, v] of [["logs/b/1.txt", "new"], ["logs/b/2.txt", "new"], ["logs/bioc/5000.txt", ""], ["logs/odd", ""],
    ["checks/bioc/1.json", "ab"], ["builds/bioc/1.json", "abcd"]]) await bucket.put(k, v);
  const run = async (q: string) => body(await app.request(`/admin/capture-sizes?${q}`, { method: "POST", headers: { "x-maint-key": "k" } }, e));
  const first = await run("prefix=logs&pages=1");
  assert.deepEqual([first.listed, first.updated, first.unmatched], [1000, 998, 1], "one was right already, one has no row");
  assert.deepEqual(await run(`prefix=logs&pages=1&after=${encodeURIComponent(first.next)}`), { listed: 5, updated: 4, unmatched: 1, next: null });
  assert.deepEqual(await run("prefix=logs"), { listed: 1005, updated: 0, unmatched: 2, next: null }, "again");
  assert.deepEqual(await run("prefix=checks"), { listed: 1, updated: 1, unmatched: 0, next: null });
  assert.deepEqual(await run("prefix=builds"), { listed: 1, updated: 1, unmatched: 0, next: null });
  const rows = await db.sql`select builder, kind, bytes::int, env_bytes::int, status, done_at from capture_queue where job = 1 order by builder, kind`;
  assert.deepEqual(rows.map((r) => [r.builder, r.kind, r.bytes, r.env_bytes, r.status, r.done_at?.toISOString() ?? null]), [
    ["b", "log", 3, null, "done", null], ["r-universe", "check", 2, null, "done", at], ["r-universe", "log", 1, 4, "done", at]]);
  await db.sql`delete from capture_queue`;
});

test("cron: a failed refresh stops neither versions.json nor observation", async () => {
  await db.sql`update bioc_versions set updated_at = now() - interval '2 days'`;
  const config = pages["https://bioconductor.org/config.yaml"];
  delete pages["https://bioconductor.org/config.yaml"]; // bioconductor.org is down
  store.objects.delete("packages/versions.json");      // and the last write of it was lost
  pages[RU] = JSON.stringify([...JSON.parse(pages[RU] as string), { Package: "nobuild", _type: "failure" }]);
  const d2 = createHash("sha256").update(pages[RU]).digest("hex");
  const log = console.log;
  console.log = () => {};
  try { await cron(env); } finally { console.log = log; pages["https://bioconductor.org/config.yaml"] = config; }
  assert.ok(store.objects.has("packages/versions.json"));
  const [o] = await db.sql`select processed_at from observations where digest = ${d2}`;
  assert.ok(o?.processed_at, "polled and observed despite the failed refresh");
});

test("cron: each step's outcome is in cron_state and the status.json GET /status serves", async () => {
  const steps = await db.sql`select step, ok, code, counts from cron_state order by step`;
  const by = Object.fromEntries(steps.map((s) => [s.step, s]));
  assert.deepEqual(Object.keys(by),
    ["assignments", "builds", "candidates", "capture", "copy", "dispatch/binary-check", "dispatch/checks-publish", "dispatch/render-docs", "observe/bioc", "observe/bioc-release", "poll/bioc",
      "poll/bioc-release", "refresh", "retention", "rewrites", "store-check", "unresolvable", "versions"]);
  assert.deepEqual([by.refresh.ok, by.refresh.code, by.refresh.counts], [false, "http_404", {}], "bioconductor.org was down");
  assert.deepEqual([by["poll/bioc"].ok, by["poll/bioc"].code], [false, "http_404"], "no bioc universe page in the fixtures");
  assert.deepEqual([by["poll/bioc-release"].ok, by["poll/bioc-release"].code, by["poll/bioc-release"].counts], [true, null, { archived: 1 }]);
  assert.deepEqual(Object.keys(by["observe/bioc-release"].counts), ["failed", "published", "remaining", "topped_up"]);
  assert.deepEqual([by.builds.ok, by.builds.counts],
    [true, { considered: 0, published: 0, waiting: 0, superseded: 0, rejected: 0, failed: 0 }]);
  assert.deepEqual([by.capture.ok, by.capture.code, by.capture.counts], [false, "no_token", {}]);
  assert.deepEqual([by.copy.ok, by.copy.counts], [true, { copied: 0, gone: 0, failed: 0 }]);
  assert.deepEqual([by.retention.counts, by["store-check"].counts], [{ reported: 1, due: 0 }, { listed: 1, orphans: 0, missing: 0 }]);
  assert.deepEqual([by.unresolvable.ok, by.unresolvable.counts], [true, { checked: 2 }]);
  assert.deepEqual([by.assignments.ok, by.assignments.counts], [true, { assigned: 0, changed: 0 }]);
  assert.deepEqual([by.rewrites.ok, by.rewrites.counts], [true, { due: 11, written: 11, failed: 0 }]);
  for (const d of ["dispatch/binary-check", "dispatch/checks-publish", "dispatch/render-docs"])
    assert.deepEqual([by[d].ok, by[d].code, by[d].counts], [false, "no_token", {}]);
  const obj = store.objects.get("status.json");
  assert.equal(obj?.httpMetadata.contentType, "application/json");
  const s = await body(await app.request("/status", {}, env));
  assert.ok(s.generated_at);
  assert.deepEqual(s.cron.map((c: any) => Object.keys(c)), steps.map(() => ["step", "at", "ok", "code", "counts"]));
  assert.deepEqual(s.cron.map((c: any) => [c.step, c.ok, c.code, c.counts]), steps.map((c) => [c.step, c.ok, c.code, c.counts]));
});

test("cron: what is due is written; while another tick has the lease it says so, and one that fails stays due", async () => {
  const index = "packages/3.24/bioc/index.json", again = () => call("/admin/materialize?bioc_version=3.24&repo=bioc");
  const rewrites = async () => { const s = stepOf(await status(), "rewrites"); return [s.ok, s.code, s.counts]; };
  await quietCron(); // with the refresh that failed above, which marks every repository
  assert.deepEqual(await rewrites(), [true, null, { due: 11, written: 11, failed: 0 }]);
  store.objects.delete(index);
  await again();
  await db.sql`update repo_writer set leased_until = now() + interval '1 minute'`;
  await quietCron();
  assert.deepEqual([await rewrites(), store.objects.has(index)], [[false, "held", { due: 1, written: 0, failed: 0 }], false]);
  await db.sql`update repo_writer set leased_until = now()`;
  await quietCron();
  assert.deepEqual([await rewrites(), store.objects.has(index)], [[true, null, { due: 1, written: 1, failed: 0 }], true]);
  await quietCron();
  assert.deepEqual(await rewrites(), [true, null, { due: 0, written: 0, failed: 0 }]);
  await again();
  store.objects.delete(index);
  const put = async (k: string, ...a: unknown[]) => { if (k === index) throw new Error("HTTP 500"); return (store.bucket.put as Function)(k, ...a); };
  await quietCron(undefined, undefined, { ...env, BUCKET: { ...store.bucket, put } as unknown as R2Bucket });
  assert.deepEqual(await rewrites(), [false, "http_500", { due: 1, written: 0, failed: 1 }]);
  await db.sql`update repo_writer set leased_until = now()`;
  await quietCron();
  assert.deepEqual([await rewrites(), store.objects.has(index)], [[true, null, { due: 1, written: 1, failed: 0 }], true]);
});

// Runs the cron with console output silenced; with `fail`, any URL it matches throws `err`.
async function quietCron(fail?: RegExp, err?: Error, e: typeof env = env, limit?: number) {
  const f = globalThis.fetch, log = console.log, error = console.error;
  if (fail) globalThis.fetch = (async (u: string, i?: RequestInit) => { if (fail.test(u)) throw err; return f(u, i); }) as typeof fetch;
  console.log = console.error = () => {};
  try { await cron(e, limit); } finally { globalThis.fetch = f; console.log = log; console.error = error; }
}
const status = async () => body(await app.request("/status", {}, env));
const stepOf = (s: any, step: string) => s.cron.find((c: any) => c.step === step);

test("cron: /status carries codes and counts, never an error's text", async () => {
  const secret = new Error("connect to db-internal.corp.example:5432 via https://admin:hunter2@mirror.example/x?token=ghp_FAKE0123456789 failed");
  const leaks = (text: string) => ["db-internal", "corp.example", "hunter2", "admin:", "mirror.example", "ghp_FAKE", "token="]
    .filter((x) => text.includes(x));
  // A step that throws: config.yaml, and both polls.
  await db.sql`update bioc_versions set updated_at = now() - interval '2 days'`;
  await quietCron(/config\.yaml|r-universe\.dev/, secret);
  let s = await status();
  assert.deepEqual([stepOf(s, "refresh").ok, stepOf(s, "refresh").code], [false, "error"]);
  assert.deepEqual([stepOf(s, "poll/bioc-release").ok, stepOf(s, "poll/bioc-release").code], [false, "error"]);
  assert.deepEqual(leaks(JSON.stringify(s)), []);
  // Refresh's per-version "failed, previous names kept", a refused dispatch and capture's stopped.error.
  await db.sql`update bioc_versions set updated_at = now() - interval '2 days'`;
  await db.sql`insert into capture_queue (universe, job, kind, expires_at) values ('bioc', 777, 'log', now() + interval '30 days')`;
  await quietCron(/cloud\.r-project\.org|api\.github\.com/, secret,
    { ...env, GITHUB_TOKEN: "t", GITHUB_DISPATCH_TOKEN: "d" } as typeof env);
  s = await status();
  const refresh = stepOf(s, "refresh");
  assert.deepEqual([refresh.ok, refresh.code, refresh.counts.failed_versions > 0], [false, "error", true]);
  assert.equal(typeof refresh.counts.versions, "number");
  // A dispatch that failed stops neither the cron nor capture after it.
  assert.deepEqual([stepOf(s, "dispatch/checks-publish").ok, stepOf(s, "dispatch/checks-publish").code], [false, "error"]);
  assert.deepEqual([stepOf(s, "capture").ok, stepOf(s, "capture").code], [false, "error"]);
  assert.deepEqual(Object.keys(stepOf(s, "capture").counts), ["done", "gone", "present"]);
  assert.deepEqual(leaks(JSON.stringify(s)), []);
  const rows = await db.sql`select row_to_json(c)::text as t from cron_state c`;
  assert.deepEqual(leaks(rows.map((r) => r.t).join()), []);
  await db.sql`delete from capture_queue where job = 777`;
});

test("cron: a vocabulary that failed to load makes refresh not ok, counted per version", async () => {
  await db.sql`update bioc_versions set updated_at = now() - interval '2 days'`;
  await quietCron(/raw\.githubusercontent\.com/, new Error("HTTP 503"));
  const refresh = stepOf(await status(), "refresh");
  assert.deepEqual([refresh.ok, refresh.code, refresh.counts.failed_versions], [false, "http_503", 2]);
});

test("errorCode: a fixed classification of an error", () => {
  const pg = Object.assign(new Error("relation does not exist"), { name: "PostgresError", code: "42P01" });
  const cases: [unknown, string][] = [
    [new Error("https://x.example/a: HTTP 503"), "http_503"], [new Error("HTTP 429"), "rate_limited"],
    [new Error("API rate limit exceeded for 10.0.0.1"), "rate_limited"], [pg, "database"],
    [Object.assign(new Error("write CONNECT_TIMEOUT db:5432"), { code: "CONNECT_TIMEOUT" }), "database"],
    [Object.assign(new Error("signal"), { name: "TimeoutError" }), "timeout"], [new Error("socket timed out"), "timeout"],
    ["failed, previous names kept: https://x.example/PACKAGES: HTTP 500", "http_500"], [new Error("boom"), "error"],
  ];
  for (const [e, want] of cases) assert.equal(errorCode(e), want, String(e));
});

test("cron: observe is ok when the limit leaves work for the next tick, not ok when a package failed", async () => {
  // A new package whose tarball is not in r-universe's store.
  const recs = JSON.parse(pages[RU] as string).filter((p: any) => p.Package === "demo");
  pages[RU] = JSON.stringify([...recs, { ...recs[0], Package: "demo2", _sha256: "e".repeat(64) }]);
  await quietCron(undefined, undefined, env, 0);
  let o = stepOf(await status(), "observe/bioc-release");
  assert.deepEqual([o.ok, o.code, o.counts.failed, o.counts.remaining > 0], [true, null, 0, true], "partial by the limit");
  await quietCron();
  o = stepOf(await status(), "observe/bioc-release");
  assert.deepEqual([o.ok, o.code, o.counts.failed], [false, "error", 1]);
});

test("cron: copies the files of a build that waits for a dependency, once what can be published is", async () => {
  const [demo] = JSON.parse(pages[RU] as string).filter((p: any) => p.Package === "demo");
  const bytes = new TextEncoder().encode("a source package"), waits = createHash("sha256").update(bytes).digest("hex");
  pages[`https://r2.ropensci.org/${waits}`] = bytes;
  pages[RU] = JSON.stringify([demo, { ...demo, Package: "waits", _sha256: waits, _dependencies: [{ package: "ghost", role: "Imports" }] }]);
  await quietCron();
  const s = await status(), o = stepOf(s, "observe/bioc-release");
  assert.deepEqual([o.ok, o.counts.remaining], [true, 0]);
  assert.deepEqual(stepOf(s, "copy").counts, { copied: 1, gone: 0, failed: 0 });
  assert.ok(stepOf(s, "copy").at >= stepOf(s, "builds").at);
  assert.deepEqual(s.waiting_copies, [{ bioc_version: "3.24", builds: 1, builds_copied: 1, files: 1, files_copied: 1, files_failing: 0,
    bytes_copied: bytes.length }]);
  assert.equal((await db.sql`select 1 from publications where package = 'waits'`).length, 0);
});

test("POST /admin/retention-report and /admin/store-check: kept for /status, which the cron does not repeat the same day", async () => {
  for (const q of ["pages=0", "pages=101", "pages=x"]) assert.equal((await call(`/admin/store-check?${q}`)).status, 400, q);
  await db.sql`truncate retention_reports`;
  assert.deepEqual(await body(await call("/admin/retention-report")), { due: [] });
  const r = await body(await call("/admin/store-check"));
  assert.deepEqual([r.status, r.missing.objects], ["finished", 0]);
  await quietCron();
  const s = await status();
  assert.deepEqual([stepOf(s, "retention").counts, stepOf(s, "store-check").counts], [{ reported: 0 }, { listed: 0 }]);
  assert.deepEqual([s.retention.due.due, s.retention.store.listed], [[], r.listed]);
  assert.equal((await db.sql`select 1 from retention_reports`).length, 2);
});

test("cron: takes ASSIGNMENTS over first, and plans the newest observations again when it changed", async () => {
  const long_ago = "2000-01-01T00:00:00.000Z";
  await db.sql`update observations set processed_at = ${long_ago}, waiting_at = ${long_ago}`;
  const untouched = async () => (await db.sql`select distinct on (universe) waiting_at from observations order by universe, obs_ts desc`)
    .every((r) => r.waiting_at?.toISOString() === long_ago);
  await quietCron();
  assert.equal(await untouched(), true, "the same list");
  ASSIGNMENTS.push({ package: "nosuch", bioc_version: "3.24", builder: "bioc-builder-toy" });
  try {
    await quietCron();
    assert.deepEqual(stepOf(await status(), "assignments").counts, { assigned: 1, changed: 1 });
    assert.deepEqual([...await db.sql`select package, bioc_version, builder from assignments`].map((r) => ({ ...r })), ASSIGNMENTS);
    assert.equal(await untouched(), false);
  } finally {
    ASSIGNMENTS.length = 0;
  }
  await quietCron();
  assert.equal((await db.sql`select 1 from assignments`).length, 0);
});

test("cron: a failure to record a step's outcome does not stop the cron", async () => {
  await db.sql`alter table cron_state rename to cron_state_away`;
  const log = console.log, err = console.error;
  console.log = console.error = () => {};
  try { await cron(env); } finally {
    console.log = log; console.error = err;
    await db.sql`alter table cron_state_away rename to cron_state`;
  }
});
