import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { drain } from "./capture.ts";
import { dispatchChecksPublish, liveRevisions } from "./dispatch.ts";
import { writeDue } from "./due.ts";
import { materialize } from "./materialize.ts";
import {
  REPOS, addBinaries, dueRepos, markDue, publish, putCasObject, putPackageVersion, recordBinaryChecks, recordDecisions, recordObservation,
  setBiocVersions,
} from "./store.ts";
import type { DecisionRow, JobRow, JobRun } from "./store.ts";
import { testBucket } from "./testr2.ts";
import { testDb } from "./testdb.ts";

const db = await testDb();
const sql = db.sql;
after(() => db.close());

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
async function source(pkg: string, version: string) {
  for (const f of ["src", "bin"]) await putCasObject(sql, { sha256: sha(f + pkg + version), md5: sha(f + pkg + version).slice(0, 32), size_bytes: 10 });
  await putPackageVersion(sql, { src_sha256: sha(`src${pkg}${version}`), package: pkg, version, description: { Package: pkg, Version: version, License: "MIT", NeedsCompilation: "yes" } });
}
const pub = (pkg: string, version: string, repo = "bioc", bioc_version = "3.25") => publish(sql, { bioc_version, repo,
  src_sha256: sha(`src${pkg}${version}`), origin: "r-universe", archs: ["linux"],
  binaries: [{ os: "win", r_minor: "4.7", filename: `${pkg}_${version}.zip`, sha256: sha(`bin${pkg}${version}`) }] });
for (const v of ["1.0", "2.0"]) await source("p", v), await pub("p", v);
// Every repository of these versions.
const every = (...versions: string[]) => versions.flatMap((v) => REPOS.map((r) => `${v}/${r}`)).sort();

type Objects = ReturnType<typeof testBucket>["objects"];
const contents = (o: Objects) => Object.fromEntries([...o].map(([k, x]) => [k, [sha(Buffer.from(x.bytes).toString("latin1")), x.customMetadata]]).sort());
// What one undisturbed rewrite of the database as it is makes, in an empty bucket.
async function right(bioc_version = "3.25", repo = "bioc") {
  const fresh = testBucket();
  await materialize(fresh.bucket, sql, bioc_version, repo);
  return contents(fresh.objects);
}
// As if the lease's time had passed.
const expire = () => sql`update repo_writer set leased_until = now()`;
const free = async () => (await sql`select 1 from repo_writer where leased_until <= now()`).length === 1;
const current = (v: string) => sql.begin(async (tx) => {
  await tx`update publications set superseded_at = now() where package = 'p' and version <> ${v}`;
  await tx`update publications set superseded_at = null where package = 'p' and version = ${v}`;
  await markDue(tx, [["3.25", "bioc"]]);
});
beforeEach(async () => {
  await sql`truncate repo_writes, repo_writer, pointer_sync`;
  await sql`insert into repo_writer (leased_until) values ('epoch')`;
});

// A bucket that calls `on` around its n-th operation, and notes every operation.
type Op = { op: string; key: string };
function watched(bucket: R2Bucket, on: (n: number, when: "before" | "after", o: Op) => unknown = () => {}) {
  const ops: Op[] = [];
  const wrap = (op: string) => async (arg: any, ...rest: unknown[]) => {
    const o = { op, key: String(arg.prefix ?? arg) }, n = ops.push(o);
    await on(n, "before", o);
    const r = await (bucket as any)[op](arg, ...rest);
    await on(n, "after", o);
    return r;
  };
  return { ops, bucket: { head: wrap("head"), put: wrap("put"), delete: wrap("delete"), list: wrap("list") } as unknown as R2Bucket };
}

// What is in the bucket, what the older tick reads, and what is published by the time of the newer one.
const ORDERS = [["2.0", "1.0", "2.0"], ["1.0", "2.0", "1.0"], ["1.0", "1.0", "2.0"], ["2.0", "2.0", "1.0"]];
async function prepared([stored, read]: string[]) {
  const store = testBucket();
  await current(stored);
  await writeDue(store.bucket, sql);
  await current(read);
  return store;
}
async function operations(order: string[]) {
  const w = watched((await prepared(order)).bucket);
  await writeDue(w.bucket, sql);
  assert.ok(w.ops.length > 10);
  return w.ops;
}

test("two ticks that overlap, at every operation of the first: the second writes nothing, and what it brought is written by the next", async () => {
  for (const order of ORDERS) {
    const ops = await operations(order);
    // After the last one too, when nothing is left to write and the lease is not given back yet.
    for (let at = 1; at <= ops.length + 1; at++) {
      const name = `${order} at ${at}`, store = await prepared(order);
      let second: unknown;
      await writeDue(watched(store.bucket, async (n, when) => {
        if (n !== Math.min(at, ops.length) || when !== (at > ops.length ? "after" : "before") || second) return;
        second = "running";
        await current(order[2]);
        const other = watched(store.bucket);
        second = [await writeDue(other.bucket, sql), other.ops.length];
      }).bucket, sql);
      assert.deepEqual(second, [{ held: true, due: ["3.25/bioc"], written: [], failed: [] }, 0], name);
      assert.deepEqual(await dueRepos(sql), ["3.25/bioc"], `${name}: whatever the first had read by then`);
      assert.deepEqual((await writeDue(store.bucket, sql)).written, ["3.25/bioc"], name);
      assert.deepEqual([contents(store.objects), await dueRepos(sql)], [await right(), []], name);
    }
  }
});

test("a tick that dies, or an operation that fails, at every operation: due until the lease has run out, then written", async () => {
  for (const order of ORDERS)
    for (const dies of [true, false])
      for (let at = 1, ops = (await operations(order)).length; at <= ops; at++) {
        const name = `${order} ${dies ? "dies" : "fails"} at ${at}`, store = await prepared(order);
        await new Promise<void>((over, no) => {
          writeDue(watched(store.bucket, (n, when) => {
            if (n < at || when !== "before") return;
            if (!dies && n === at) throw new Error("R2 is down");
            if (dies) return over(), new Promise(() => {}); // nothing after it either
          }).bucket, sql).then((r) => (assert.deepEqual(r.failed, [{ repo: "3.25/bioc", error: "R2 is down" }], name), over())).catch(no);
        });
        assert.deepEqual([(await writeDue(store.bucket, sql)).held, await dueRepos(sql)], [true, ["3.25/bioc"]], name);
        await expire();
        assert.deepEqual((await writeDue(store.bucket, sql)).written, ["3.25/bioc"], name);
        assert.deepEqual([contents(store.objects), await free()], [await right(), true], name);
      }
});

test("the lease outlives the 15 minutes of the tick that has it, from before its first write", async () => {
  const store = await prepared(["1.0", "2.0"]);
  const minutes: number[] = [];
  await writeDue(watched(store.bucket, async (n) => {
    if (n === 1) minutes.push(Number((await sql`select extract(epoch from leased_until - now()) / 60 as m from repo_writer`)[0].m));
  }).bucket, sql);
  assert.ok(minutes[0] > 19.9 && minutes[0] <= 20, String(minutes));
});

test("the first tick of all writes nothing for as long as a lease lasts, and marks every repository", async () => {
  await sql`truncate repo_writes, repo_writer`;
  const store = testBucket();
  const both = await Promise.all([writeDue(store.bucket, sql), writeDue(store.bucket, sql)]);
  assert.deepEqual([both.map((r) => r.held), store.objects.size, await dueRepos(sql), await free()], [[true, true], 0, every("3.25"), false]);
  // The old Worker's last tick is the first to publish to a repository, marks nothing, and dies before its files are whole.
  await source("late", "1.0");
  await pub("late", "1.0", "workflows");
  await sql`update repo_writes set wanted = 1`;
  await store.bucket.put("packages/3.25/workflows/index.json", "{}");
  await expire();
  assert.deepEqual((await writeDue(store.bucket, sql)).written.sort(), every("3.25"));
  const files = Object.entries(contents(store.objects)).filter(([k]) => k.includes("3.25/workflows/"));
  assert.deepEqual(Object.fromEntries(files), await right("3.25", "workflows"));
  assert.ok(store.objects.has("pkg/3.25/workflows/src/contrib/late_1.0.tar.gz"));
});

test("a write or a delete of a dead tick that lands after another took over: wrong until the daily refresh, then right", async () => {
  await setBiocVersions(sql, V);
  for (const lands of ["put", "delete"] as const) {
    // The dead tick was writing 2.0 over 1.0, or 1.0 over 2.0, when it sent its last request.
    await sql`truncate repo_writes`;
    const store = await prepared(["1.0", "2.0"]);
    if (lands === "delete") await writeDue(store.bucket, sql), await current("1.0");
    let late: (() => Promise<unknown>) | undefined;
    await new Promise<void>((over, no) => {
      const dying = { ...store.bucket } as any;
      for (const op of ["put", "delete"] as const) dying[op] = (...a: unknown[]) => {
        if (late) return new Promise(() => {});
        if (op !== lands || (op === "put" && a[0] !== "packages/3.25/bioc/src/contrib/PACKAGES")) return (store.bucket as any)[op](...a);
        late = () => (store.bucket as any)[op](...a);
        over();
        return new Promise(() => {});
      };
      writeDue(dying, sql).catch(no);
    });
    await expire();
    await current(lands === "put" ? "1.0" : "2.0");
    assert.deepEqual((await writeDue(store.bucket, sql)).written, ["3.25/bioc"], lands);
    const good = await right();
    const bioc = () => Object.fromEntries(Object.entries(contents(store.objects)).filter(([k]) => k.includes("3.25/bioc/")));
    assert.deepEqual(bioc(), good, lands);
    await late!();
    assert.deepEqual([(await writeDue(store.bucket, sql)).due, await free()], [[], true], `${lands}: nothing knows`);
    assert.notDeepEqual(bioc(), good, `${lands}: and the files are wrong`);
    await setBiocVersions(sql, V);
    await writeDue(store.bucket, sql);
    assert.deepEqual(bioc(), good, lands);
  }
});

test("of two refreshes at once, the later one to commit marks too, whatever it had read", async () => {
  await setBiocVersions(sql, V);
  await sql`update repo_writes set written = wanted`;
  const other = await sql.reserve();
  try {
    // Another refresh has moved 3.25 to R 4.7 and has not committed: the second waits for the row, to put 4.6 back.
    await other`begin`;
    await other`update bioc_versions set r_minor = '4.7' where bioc_version = '3.25'`;
    const second = setBiocVersions(sql, V);
    for (let i = 0; !(await sql`select 1 from pg_locks where not granted and database = (select oid from pg_database where datname = current_database())
        or (not granted and locktype = 'transactionid')`).length; i++) {
      assert.ok(i < 500, "the second never waited");
      await new Promise((r) => setTimeout(r, 10));
    }
    await other`commit`;
    await second;
  } finally {
    other.release();
  }
  assert.equal((await sql`select r_minor from bioc_versions where bioc_version = '3.25'`)[0].r_minor, "4.6");
  assert.ok((await dueRepos(sql)).includes("3.25/bioc"));
});

test("a budget too small: shared evenly, never passed, and every repository gets there", async () => {
  const at = (i: number) => `3.${40 + i}`, N = 6;
  try {
    // The first has 1,500 pointers to write, the others one or two.
    await sql`insert into cas_objects (sha256, size_bytes) select md5(n::text) || md5('x' || n), 1 from generate_series(1, 1500) n`;
    await sql`insert into package_versions (src_sha256, package, version, description)
      select md5(n::text) || md5('x' || n), 'q' || n, '1.0', '{"License": "MIT"}' from generate_series(1, 1500) n`;
    await sql`insert into publications (bioc_version, repo, package, version, src_sha256, origin, archs, revision)
      select ${at(0)}, 'bioc', 'q' || n, '1.0', md5(n::text) || md5('x' || n), 'r-universe', '{linux}', 1 from generate_series(1, 1500) n`;
    for (let i = 1; i < N; i++) await pub("p", "1.0", "bioc", at(i));
    const all = Array.from({ length: N }, (_, i) => `${at(i)}/bioc`), store = testBucket();
    await sql`truncate repo_writes`;
    await markDue(sql, all.map((r) => r.split("/") as [string, string]));
    const tick = async (budget: number) => {
      const w = watched(store.bucket), r = await writeDue(w.bucket, sql, budget);
      assert.ok(w.ops.length <= budget, `${w.ops.length} of ${budget}`);
      assert.deepEqual(r.failed, []);
      return r.written;
    };
    assert.deepEqual(await tick(399), [], "not one could be sure to end");
    // The others are done. The first gets a share, then all that these left, and stays due.
    assert.deepEqual(await tick(1500), all.slice(1));
    assert.deepEqual(await dueRepos(sql), [all[0]]);
    const [{ pending }] = await sql`select pending from pointer_sync where bioc_version = ${at(0)}`;
    assert.ok(pending < 600, `${pending} of 1500 left`);
    // With one more change in each, 500 is enough for two at a time at most: those that waited longest.
    await markDue(sql, all.map((r) => r.split("/") as [string, string]));
    const seen: string[] = [];
    let ticks = 0;
    for (; (await dueRepos(sql)).length && ticks < 40; ticks++) {
      const [longest] = await sql`select bioc_version || '/' || repo as r from repo_writes where wanted > written order by tried_at, 1 limit 1`;
      const before = (await sql`select tried_at from repo_writes where bioc_version || '/' || repo = ${longest.r}`)[0].tried_at;
      seen.push(...await tick(500));
      assert.ok((await sql`select tried_at from repo_writes where bioc_version || '/' || repo = ${longest.r}`)[0].tried_at > before, "the longest without a try");
    }
    assert.deepEqual([[...seen].sort(), await dueRepos(sql)], [all, []], `${ticks} ticks`);
    for (const r of all) {
      const [v] = r.split("/"), mine = Object.entries(contents(store.objects)).filter(([k]) => k.startsWith(`pkg/${v}/`) || k.startsWith(`packages/${v}/`));
      assert.deepEqual(Object.fromEntries(mine), await right(v), r);
    }
  } finally {
    await sql`delete from published_artifacts where publication_id in (select id from publications where bioc_version like '3.4%')`;
    await sql`delete from publications where bioc_version like '3.4%'`;
  }
});

// r-universe rebuilds packages of both versions in every tick, which marks every repository each time.
test("a rebuild wave: the large repositories keep up at least as well as before #369, and checks-publish is dispatched for", async () => {
  const LARGE = ["3.24", "3.25"], repos = every("3.23", ...LARGE), store = testBucket();
  let n = 0;
  const build = async (count: number) => {
    const ids = sql`select md5('z' || n) || md5('y' || n) as sha, 'z' || n as package from generate_series(${n + 1}::int, ${n += count}::int) n`;
    await sql`insert into cas_objects (sha256, size_bytes) select sha, 1 from (${ids}) i`;
    await sql`insert into package_versions (src_sha256, package, version, description) select sha, package, '1.0', '{"License": "MIT"}' from (${ids}) i`;
    await sql`insert into publications (bioc_version, repo, package, version, src_sha256, origin, archs, revision)
      select v, 'bioc', package, '1.0', sha, 'r-universe', '{linux}', 1 from (${ids}) i, jsonb_array_elements_text(${sql.json(LARGE)}) v`;
    await sql`insert into version_revisions (bioc_version, revision) select v, 1 from jsonb_array_elements_text(${sql.json(LARGE)}) v
      on conflict (bioc_version) do update set revision = version_revisions.revision + 1`;
    await markDue(sql, repos.map((r) => [r.slice(0, 4), r.slice(5)]));
  };
  const pointers = (v: string) => [...store.objects.keys()].filter((k) => k.startsWith(`pkg/${v}/bioc/`)).length;
  const dispatched: number[] = [], gh = (async () => new Response(null, { status: 204 })) as unknown as typeof fetch;
  try {
    await setBiocVersions(sql, V);
    await sql`truncate repo_writes, workflow_dispatches`;
    // The ticks that a failure or a full budget cost before this.
    await build(1000);
    for (let tick = 0; tick < 5; tick++) {
      await build(500);
      await sql`analyze publications, package_versions, cas_objects`; // else the reads below take seconds
      // The large ones always sixth and eleventh, behind small ones.
      await sql`update repo_writes set tried_at = null`;
      const before = LARGE.map(pointers), w = watched(store.bucket);
      assert.deepEqual((await writeDue(w.bucket, sql, 3000)).failed, []);
      assert.ok(w.ops.length <= 3000, String(w.ops.length));
      // Before, a tick made up to 1,000 changes for each universe.
      for (const [i, v] of LARGE.entries())
        assert.ok(pointers(v) >= Math.min(n, before[i] + 1000), `tick ${tick}, ${v}: ${before[i]}, then ${pointers(v)} of ${n}`);
      const r = await dispatchChecksPublish({ GITHUB_DISPATCH_TOKEN: "t" }, sql, gh, Date.parse(OBS) + tick * 15 * 60_000);
      if (r.status === "dispatched") dispatched.push(tick);
    }
    assert.deepEqual(await dueRepos(sql), []);
    // Every hour, as when nothing is held back, and for the revisions of that tick.
    assert.deepEqual(dispatched, [0, 4]);
    assert.deepEqual((await sql`select revisions from workflow_dispatches`)[0].revisions, await liveRevisions(sql));
    assert.deepEqual(Object.keys(await liveRevisions(sql)).sort(), LARGE);
  } finally {
    await sql`delete from publications where package like 'z%'`;
    await sql`delete from version_revisions where bioc_version = '3.24'`;
  }
});

test("what a failed repository still has under way counts against the same budget", async () => {
  const at = ["3.50", "3.51"];
  try {
    // 150 directories each, and of the second 1,000 pointers besides.
    await sql`insert into cas_objects (sha256, size_bytes) select md5('w' || n) || md5('v' || n), 1 from generate_series(1, 1000) n`;
    await sql`insert into package_versions (src_sha256, package, version, description)
      select md5('w' || n) || md5('v' || n), 'w' || n, '1.0', '{"License": "MIT"}' from generate_series(1, 1000) n`;
    for (const v of at) {
      await sql`insert into publications (bioc_version, repo, package, version, src_sha256, origin, archs, revision)
        select ${v}, 'bioc', 'w' || n, '1.0', md5('w' || n) || md5('v' || n), 'r-universe', '{linux}', 1 from generate_series(1, ${v === at[0] ? 1 : 1000}::int) n`;
      await sql`insert into published_artifacts (publication_id, os, r_minor, filename, sha256)
        select p.id, 'win', '4.' || n, 'w1_1.0.zip', p.src_sha256 from publications p, generate_series(1, 150) n where p.bioc_version = ${v} and p.package = 'w1'`;
    }
    await sql`truncate repo_writes`;
    await markDue(sql, at.map((v) => [v, "bioc"]));
    const store = testBucket();
    let failed = false;
    const slow = watched(store.bucket, async (_, when, o) => {
      if (when !== "before" || !o.key.startsWith("packages/3.50/")) return;
      if (!failed && o.key.includes("PACKAGES")) throw failed = true, new Error("R2 is down");
      await new Promise((r) => setTimeout(r, 5));
    });
    const r = await writeDue(slow.bucket, sql, 1200);
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(r.failed[0].error, "R2 is down");
    assert.ok(slow.ops.length <= 1200, `${slow.ops.length} of 1200`);
    // And it gets there, though the index files of one alone are more than half of what a tick has.
    let ticks = 0;
    for (; (await dueRepos(sql)).length && ticks < 10; ticks++) await expire(), await writeDue(store.bucket, sql, 1200);
    assert.deepEqual(await dueRepos(sql), [], `${ticks} ticks`);
  } finally {
    await sql`delete from published_artifacts where publication_id in (select id from publications where bioc_version like '3.5_')`;
    await sql`delete from publications where bioc_version like '3.5_'`;
  }
});

test("one repository that fails holds up no other", async () => {
  await source("other", "1.0");
  await pub("other", "1.0", "workflows");
  await sql`truncate repo_writes`;
  await markDue(sql, [["3.25", "bioc"], ["3.25", "workflows"]]);
  const { bucket } = testBucket();
  const r = await writeDue(watched(bucket, (_, __, o) => { if (o.key === "packages/3.25/bioc/VIEWS") throw new Error("HTTP 500"); }).bucket, sql);
  assert.deepEqual([r.written, r.failed.map((f) => f.repo), await free()], [["3.25/workflows"], ["3.25/bioc"], false]);
});

// ---------- the marks ----------

const V = `release_version: "3.24"\ndevel_version: "3.25"\nr_ver_for_bioc_ver:\n  "3.23": "4.6"\n  "3.24": "4.6"\n  "3.25": "4.6"\n`;
const OBS = "2026-12-20T00:00:00Z", COMMIT = "a".repeat(40);
const LIVE = every("3.24", "3.25");
const job = (package_: string, o: Partial<JobRow> = {}): JobRow => ({ package: package_, repo: "bioc", config: "source", bioc_version: "3.25",
  version: "1.0", r: "4.6.2", check: "OK", time_s: 1, job: 7, artifact: null, ...o });
const observed = async (n: number, jobs: JobRow[], runs: JobRun[] = []) => {
  const at = new Date(+new Date(OBS) + n * 1000);
  await sql`insert into observations (universe, digest, obs_ts, r2_key) values ('bioc', ${`d${n}`}, ${at}, 'k') on conflict do nothing`;
  await recordObservation(sql, { universe: "bioc", digest: `d${n}`, obs_ts: at }, jobs, runs);
};
const decision = (pkg: string, o: Partial<DecisionRow> = {}): DecisionRow => ({ bioc_version: "3.25", repo: "workflows", package: pkg, version: "1.0",
  origin: "r-universe", propagate: false, archs: [], reasons: [], ...o });
const failed: JobRun = { job: 99, package: "broken", version: "1.0", src_sha256: null, config: "source", r: null, check: "ERROR", time_s: null,
  artifact: null, bioc_version: null, commit: COMMIT, failure: true, built_at: null, expires_at: null };

// Every kind of change to what a repository's files show, each on the database that the ones before it left.
const CHANGES: [string, () => Promise<unknown>][] = [
  ["a repository's first decision", () => recordDecisions(sql, [decision("book", { repo: "books" })])],
  ["a changed R line", () => setBiocVersions(sql, V.replace('"3.25": "4.6"', '"3.25": "4.7"'))],
  ["a changed universe", () => setBiocVersions(sql, `r_universe_devel_version: "3.24"\nr_universe_release_version: "3.23"\n${V}`)],
  ["and back", () => setBiocVersions(sql, V)],
  ["a new version", () => pub("m", "2.0")],
  ["a new version elsewhere", () => pub("m", "3.0", "workflows")],
  ["a move", () => pub("m", "3.0", "bioc")],
  ["a top-up", async () => addBinaries(sql, await id("m"), [{ os: "linux", r_minor: "4.6", arch: "x86_64", distro: "resolute", filename: "m_3.0.tar.gz", sha256: sha("binm1.0") }], [])],
  ["a move by top-up", async () => addBinaries(sql, await id("m"), [], [], "data/experiment")],
  ["a load check", () => recordBinaryChecks(sql, `i@sha256:${"1".repeat(64)}`, null, "x86_64", [{ sha256: sha("binm1.0"), ok: true, detail: null }])],
  ["a decision", () => recordDecisions(sql, [decision("blocked")])],
  ["a decision for another repository", () => recordDecisions(sql, [decision("blocked", { repo: "bioc" })])],
  ["a first publication, out of another repository's checks", () => pub("blocked", "1.0", "data/experiment")],
  ["an observation's jobs", () => observed(1, [job("m"), job("gone", { bioc_version: "3.24" })])],
  ["an observation without them", () => observed(2, [job("m", { check: "ERROR" })], [failed])],
  ["a failed build given its version", async () => {
    await sql`update capture_queue set status = 'done' where job <> 99`;
    const f = (async () => {
      const text = `2026-12-16T12:47:00.0000000Z   ref: ${COMMIT}\n  "UPSTREAMBRANCH": "",\n`;
      return new Response(text, { headers: { "content-length": String(text.length) } });
    }) as unknown as typeof fetch;
    const r = await drain({ BUCKET: testBucket().bucket, GITHUB_TOKEN: "t" }, sql, { fetch: f, checks: 0 });
    if (r.status === "stopped") throw new Error(r.stopped.error);
  }],
  ["a first publication in another version, which is where the failed build is then listed", () => pub("broken", "1.0", "workflows", "3.24")],
  ["its move", () => pub("broken", "1.0", "data/experiment", "3.24")],
  ["its new version elsewhere", () => pub("broken", "2.0", "books", "3.24")],
];
const id = async (pkg: string) => Number((await sql`select id from publications where package = ${pkg} and bioc_version = '3.25' and superseded_at is null`)[0].id);
const files = async () => Object.fromEntries(await Promise.all(LIVE.map(async (r) => {
  const [, v, repo] = /^([^/]+)\/(.+)$/.exec(r)!;
  return [r, JSON.stringify(await right(v, repo))];
})));

test("what changes a repository's files marks it in the same transaction, or does not happen", async () => {
  await setBiocVersions(sql, V);
  for (const [p, v] of [["m", "1.0"], ["m", "2.0"], ["m", "3.0"], ["blocked", "1.0"], ["w", "1.0"], ["x", "1.0"], ["broken", "1.0"], ["broken", "2.0"]]) await source(p, v);
  await pub("m", "1.0");
  await pub("w", "1.0", "workflows");
  await pub("x", "1.0", "bioc", "3.24");
  for (const [name, change] of CHANGES) {
    // As if none had ever been marked.
    await sql`truncate repo_writes`;
    const before = await files();
    // Not marked: neither is the change made.
    await sql`alter table repo_writes add constraint nope check (wanted < 0) not valid`;
    await change().then(() => assert.fail(`${name}: not refused`), (e) => assert.match(String(e), /nope/, name));
    await sql`alter table repo_writes drop constraint nope`;
    assert.deepEqual(await files(), before, `${name}: not marked, so not made`);
    await sql`update capture_queue set next_attempt_at = now()`;
    await change();
    const now = await files(), changed = LIVE.filter((r) => now[r] !== before[r]), due = await dueRepos(sql);
    assert.ok(changed.length, `${name}: changes something`);
    assert.deepEqual(changed.filter((r) => !due.includes(r)), [], name);
  }
  // The same again changes nothing, and marks nothing.
  await sql`update repo_writes set written = wanted`;
  await pub("blocked", "1.0", "data/experiment");
  await addBinaries(sql, await id("m"), [], []);
  await recordDecisions(sql, [decision("blocked", { repo: "bioc" })]);
  assert.deepEqual(await dueRepos(sql), []);
  // But for the refresh, once a day: it marks all there are, those of a version that has only a universe too.
  await setBiocVersions(sql, `r_universe_devel_version: "3.26"\nr_universe_release_version: "3.24"\n${V}`);
  assert.deepEqual(await dueRepos(sql), every("3.24", "3.25", "3.26"));
});

test("the README's list of what to repair after going back: with a version of checks only, and one only marked", async () => {
  const [, query] = /<<'SQL'\n([^]*?)\n *SQL\n/.exec(readFileSync(new URL("../README.md", import.meta.url), "utf8"))!;
  await setBiocVersions(sql, `r_universe_devel_version: "3.26"\nr_universe_release_version: "3.24"\n${V}`);
  await sql`truncate repo_writes`;
  await markDue(sql, [["3.20", "bioc"]]);
  const list = (await sql.unsafe(query).values()).flat();
  assert.deepEqual(list, ["3.20/bioc", ...every("3.24", "3.25", "3.26")]);
  await markDue(sql, "all");
  assert.deepEqual(await dueRepos(sql), list);
});

test("transactions that mark the same repositories in other orders do not deadlock", async () => {
  const a: [string, string][] = [["3.24", "bioc"], ["3.25", "bioc"], ["3.25", "workflows"]];
  await Promise.all(Array.from({ length: 200 }, (_, i) => sql.begin((tx) => markDue(tx, i % 3 ? "all" : i % 2 ? a : [...a].reverse()))));
  assert.equal((await sql`select wanted from repo_writes where (bioc_version, repo) = ('3.25', 'bioc')`)[0].wanted, 200);
});
