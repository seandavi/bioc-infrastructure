import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { checkStore, reportDue } from "./cleanup.ts";
import { storeObject } from "./ingest.ts";
import { dueFiles, dueLogs } from "./retention.ts";
import { publish, putCasObject, putPackageVersion, setBiocVersions, statusSnapshot } from "./store.ts";
import { testDb } from "./testdb.ts";
import { testBucket } from "./testr2.ts";

const db = await testDb(), sql = db.sql;
after(() => db.close());
await setBiocVersions(sql, `release_version: "3.24"\ndevel_version: "3.25"\nr_ver_for_bioc_ver:\n  "3.24": "4.6"\n  "3.25": "4.7"\n`);
beforeEach(() => sql`truncate cas_objects, build_runs, waiting_builds, capture_queue, job_runs, retention_reports cascade`);

const DAY = 864e5, ago = (days: number) => new Date(Date.now() - days * DAY);
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const object = (name: string) => putCasObject(sql, { sha256: sha(name), size_bytes: name.length });
const retention = async () => JSON.parse(JSON.stringify((await statusSnapshot(sql)).retention));

// Every table a cleanup could touch, as it is.
const TABLES = ["cas_objects", "package_versions", "publications", "published_artifacts", "build_runs", "build_files", "waiting_builds",
  "waiting_files", "job_runs", "capture_queue"];
const everything = async () => Object.fromEntries(await Promise.all(TABLES.map(async (t) =>
  [t, (await sql.unsafe(`select to_jsonb(x)::text as r from ${t} x order by 1`)).map((r) => r.r)])));

// A pushed build of `pkg`, `days` old, of the files named.
async function build(run: number, days: number, pkg: string, files: string[]) {
  for (const f of files) await object(f);
  await sql`insert into build_runs (gh_repo, run_id, run_attempt, builder, status, package, version, bioc_version, src_sha256, received_at, stored_at)
    values ('a/b', ${run}, 1, 'bioc-package-builder', 'stored', ${pkg}, '1.0', '3.24', ${sha(files[0])}, ${ago(days)}, ${ago(days)})`;
  for (const f of files) await sql`insert into build_files (gh_repo, run_id, run_attempt, artifact, file, sha256) values ('a/b', ${run}, 1, ${f}, ${f}, ${sha(f)})`;
}
async function log(builder: string, job: number, days: number, bytes: number | null) {
  await sql`insert into job_runs (builder, universe, job, package, config, bioc_version, built_at, first_obs_ts, last_obs_ts)
    values (${builder}, ${builder}, ${job}, 'p', 'source', '3.24', ${ago(days)}, ${ago(days)}, ${ago(days)})`;
  await sql`insert into capture_queue (builder, universe, job, kind, status, bytes) values (${builder}, ${builder}, ${job}, 'log', 'done', ${bytes})`;
}

test("the dry run reports what is due by class and builder, keeps the report, and changes nothing else", async () => {
  assert.deepEqual(await retention(), { due: null, store: null });
  // Replaced 100 days ago: two of its files are due, and the one the newer build shares is not.
  await build(1, 400, "p", ["src 1", "bin 1", "shared"]);
  await build(2, 100, "p", ["src 2", "shared"]);
  // r-universe's: a published binary replaced 100 days ago, and a build that still waits after 400 days.
  for (const [v, days] of [["1.0", 300], ["1.1", 100]] as const) {
    await object(`q ${v}`);
    await object(`q bin ${v}`);
    await putPackageVersion(sql, { src_sha256: sha(`q ${v}`), package: "q", version: v, description: {} });
    const { superseded } = await publish(sql, { bioc_version: "3.24", repo: "bioc", src_sha256: sha(`q ${v}`), origin: "r-universe", archs: ["win"],
      binaries: [{ os: "win", r_minor: "4.6", arch: "x86_64", filename: "q.zip", sha256: sha(`q bin ${v}`) }] });
    if (superseded) await sql`update publications set superseded_at = ${ago(days)} where id = ${superseded}`;
  }
  await object("waits");
  await sql`insert into waiting_builds (bioc_version, package, src_sha256, version, first_seen_at) values ('3.24', 'w', ${sha("waits")}, '1.0', ${ago(400)})`;
  await sql`insert into waiting_files (bioc_version, package, src_sha256, wanted, sha256) values ('3.24', 'w', ${sha("waits")}, ${sha("waits")}, ${sha("waits")})`;
  for (const [job, days, bytes] of [[1, 900, 50], [2, 800, null], [3, 10, 70]] as const) await log("r-universe", job, days, bytes);

  const before = await everything();
  const want = [
    { class: "files", builder: "bioc-package-builder", objects: 2, bytes: 10, unsized: 0 },
    { class: "files", builder: "r-universe", objects: 1, bytes: 9, unsized: 0 },
    { class: "logs", builder: "r-universe", objects: 2, bytes: 50, unsized: 1 },
  ];
  assert.deepEqual(await reportDue(sql, { daily: true }), want);
  assert.deepEqual(await everything(), before);
  const { due } = await retention();
  assert.deepEqual(due.due, want);
  assert.ok(Date.now() - Date.parse(due.at) < 60_000);

  // At most daily by the cron; by hand whenever it is asked for.
  assert.equal(await reportDue(sql, { daily: true }), null);
  await sql`update retention_reports set started_at = now() - interval '25 hours'`;
  await sql`delete from capture_queue`;
  assert.equal((await reportDue(sql, { daily: true }))!.length, 2);
  assert.equal((await reportDue(sql))!.length, 2);
  assert.equal((await retention()).due.due.length, 2, "the newest");
  assert.equal((await sql`select 1 from retention_reports`).length, 3);
});

test("the counts are the policy queries' own, summed in the database: no row per due object comes back", async () => {
  await build(1, 400, "p", ["src 1", "bin 1", "bin 2"]);
  await build(2, 100, "p", ["src 2"]);
  for (let i = 1; i <= 40; i++) await log(i % 2 ? "r-universe" : "bioc-package-builder", i, 700 + i, i % 3 ? i : null);
  const rows: number[] = [];
  const counting = new Proxy(sql, { apply(target, _, args) {
    const q: any = Reflect.apply(target as never, undefined, args), then = q?.then;
    if (then && Array.isArray(args[0]?.raw))
      q.then = (f: (r: unknown[]) => unknown, no: unknown) => then.call(q, (r: unknown[]) => { rows.push(r.length); return f(r); }, no);
    return q;
  } });
  const report = (await reportDue(counting))!;
  assert.ok(rows.length > 0 && Math.max(...rows) <= 2, `rows per query: ${rows}`);
  const sums = new Map<string, number[]>();
  for (const [name, due] of [["files", await dueFiles(sql)], ["logs", await dueLogs(sql)]] as const)
    for (const d of due) {
      const n = sums.get(`${name} ${d.builder}`) ?? [0, 0, 0];
      sums.set(`${name} ${d.builder}`, [n[0] + 1, n[1] + (d.bytes ?? 0), n[2] + Number(d.bytes === null)]);
    }
  assert.equal(sums.size, 3);
  assert.deepEqual(new Map(report.map((r) => [`${r.class} ${r.builder}`, [r.objects, r.bytes, r.unsized]])), sums);
});

test("a report that fails is not made again until a day later, and says so meanwhile", async () => {
  await sql`alter table capture_queue rename to capture_queue_away`;
  try {
    await assert.rejects(reportDue(sql, { daily: true }), /capture_queue/);
  } finally {
    await sql`alter table capture_queue_away rename to capture_queue`;
  }
  await assert.rejects(reportDue(sql, { daily: true }), /has not finished/);
  assert.equal((await retention()).due, null);
  await sql`update retention_reports set started_at = now() - interval '25 hours'`;
  assert.deepEqual(await reportDue(sql, { daily: true }), []);
  assert.equal(await reportDue(sql, { daily: true }), null);
  assert.deepEqual((await sql`select kind from retention_reports`).length, 1);
  // By hand at once, whatever became of the last one.
  await sql`update retention_reports set finished_at = null`;
  assert.deepEqual(await reportDue(sql), []);
  assert.equal(await reportDue(sql, { daily: true }), null);
});

// `n` objects in the bucket with their rows, all two days old.
async function stored(n: number) {
  const store = testBucket(), names = Array.from({ length: n }, (_, i) => sha(`object ${i}`)).sort();
  await sql`insert into cas_objects (sha256, size_bytes, created_at) select x, 3, ${ago(2)} from jsonb_array_elements_text(${sql.json(names)}) x`;
  for (const s of names) await store.bucket.put(`cas/${s}`, "abc");
  await store.bucket.put("casual/not-ours", "x");
  const age = () => { for (const o of store.objects.values()) o.uploaded = ago(2); };
  age();
  return { ...store, names, age };
}

test("the store check finds objects without a row and rows without an object, over several calls, and changes neither", async () => {
  const { bucket, objects, names, age } = await stored(2500);
  // Without a row: one on each page, and a name that is no sha256. Without an object: the first, one inside, the last.
  const orphans = [names[10], names[1500], names[2400]], missing = [names[0], names[1200], names[2499]];
  for (const s of orphans) await sql`delete from cas_objects where sha256 = ${s}`;
  for (const s of missing) objects.delete(`cas/${s}`);
  await bucket.put("cas/zz-not-a-sha", "12345");
  age();
  // Recent, so neither: uploaded and not recorded yet, and recorded since the page was listed.
  await bucket.put(`cas/${sha("being pushed")}`, "abc");
  await object("just recorded");
  const before = await everything(), held = [...objects.keys()];

  const first = await checkStore(bucket, sql, { pages: 1, monthly: true });
  assert.deepEqual([first.status, first.listed, first.orphans.objects, first.missing.objects], ["partial", 1000, 1, 1]);
  assert.equal((await retention()).store, null, "not while it is under way");
  const second = await checkStore(bucket, sql, { pages: 1, monthly: true });
  assert.deepEqual([second.status, second.listed, second.orphans.objects, second.missing.objects], ["partial", 2000, 2, 2]);
  const { status, note, ...last } = await checkStore(bucket, sql, { pages: 5, monthly: true });
  assert.equal(status, "finished");
  assert.deepEqual(last, { listed: 2499,
    orphans: { objects: 4, bytes: 14, examples: [...orphans, "zz-not-a-sha"].map((s) => `cas/${s}`) },
    missing: { objects: 3, bytes: 9, examples: missing.map((s) => `cas/${s}`) } });
  const { store } = await retention();
  assert.deepEqual([store.listed, store.orphans, store.missing], [2499, { objects: 4, bytes: 14 }, { objects: 3, bytes: 9 }]);
  assert.deepEqual([await everything(), [...objects.keys()]], [before, held]);

  // Monthly by the cron, by hand whenever; the last whole one stays on /status meanwhile.
  assert.equal((await checkStore(bucket, sql, { pages: 1, monthly: true })).status, "not_due");
  assert.equal((await checkStore(bucket, sql, { pages: 1 })).status, "partial");
  assert.equal((await retention()).store.listed, 2499);
  await sql`delete from retention_reports where finished_at is null`;
  await sql`update retention_reports set started_at = now() - interval '31 days'`;
  assert.equal((await checkStore(bucket, sql, { pages: 1, monthly: true })).status, "partial");
});

test("the store check: an orphan that was adopted, or is wanted by a waiting build, before the check ends is none", async () => {
  const { bucket, names, age } = await stored(2500);
  const [waited, given_up, orphan] = [names[3], names[4], names[5]];
  await sql`delete from cas_objects where sha256 in ${sql([waited, given_up, orphan])}`;
  // One that is on the first page, and that R2 has verified.
  let i = 0;
  while (sha(`pushed ${i}`) > names[900]) i++;
  const adopted = sha(`pushed ${i}`);
  await bucket.put(`cas/${adopted}`, `pushed ${i}`, { sha256: adopted });
  age();
  assert.equal((await checkStore(bucket, sql, { pages: 1 })).orphans.objects, 4);
  // A builder pushes the first; storeObject() finds the bytes there and only writes the row.
  assert.equal(await storeObject(bucket, sql, adopted, async () => null, null), true);
  // Two builds of r-universe's want the others. One still waits, so its copy step will adopt the bytes, maybe the last there are.
  for (const [s, waiting] of [[waited, true], [given_up, false]] as const) {
    await sql`insert into waiting_builds (bioc_version, package, src_sha256, version, waiting) values ('3.24', 'w', ${s}, '1.0', ${waiting})`;
    await sql`insert into waiting_files (bioc_version, package, src_sha256, wanted) values ('3.24', 'w', ${s}, ${s})`;
  }
  const done = await checkStore(bucket, sql, { pages: 5 });
  assert.equal(done.status, "finished");
  assert.deepEqual(done.orphans, { objects: 2, bytes: 6, examples: [`cas/${given_up}`, `cas/${orphan}`] });
  const [{ report }] = await sql`select report from retention_reports`;
  assert.deepEqual(report.orphans, done.orphans);
  for (const said of [report.note, done.note, (await retention()).store.note]) assert.match(said, /candidates.*again.*not a list to delete/i);
});

test("the store check: two calls at once count no page twice, and an empty bucket is every row missing", async () => {
  const { bucket, names } = await stored(1500);
  await sql`delete from cas_objects where sha256 = ${names[5]}`;
  await Promise.all([1, 2, 3].map(() => checkStore(bucket, sql, { pages: 1 })));
  while ((await checkStore(bucket, sql, { pages: 1 })).status !== "finished");
  const done = await sql`select report from retention_reports where finished_at is not null`;
  for (const { report } of done) assert.deepEqual([report.listed, report.orphans.objects, report.missing.objects], [1500, 1, 0]);
  await sql`delete from retention_reports`;
  const none = await checkStore(testBucket().bucket, sql, { pages: 1 });
  assert.deepEqual([none.status, none.listed, none.missing.objects, none.missing.examples.length], ["finished", 0, 1499, 100]);
});
