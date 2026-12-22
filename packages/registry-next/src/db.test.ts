// Lost database connections (#372): cut by a proxy before a statement, between its description and its
// run, and after it was applied; closed and reset.
import { after, afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { Unavailable, connect, lost, retry } from "./db.ts";
import { publish, putCasObject, putPackageVersion } from "./store.ts";
import { testDb } from "./testdb.ts";
import { cutProxy, lossLog } from "./testproxy.ts";
import type { Cut, How } from "./testproxy.ts";

const db = await testDb(), proxy = await cutProxy(db.url);
await db.sql`create table marks (id int primary key, n int not null default 1)`;
after(async () => { await proxy.close(); await db.close(); });

let log: ReturnType<typeof lossLog>;
beforeEach(() => { log = lossLog(); proxy.cuts = []; proxy.always = undefined; proxy.how = "close"; proxy.made = 0; });
afterEach(() => log.restore());
const client = () => connect({ HYPERDRIVE: { connectionString: proxy.url } }, "IAD");

const WHEN = ["before", "described", "after"] as const, HOW: How[] = ["close", "reset"];
const each = (f: (when: typeof WHEN[number]) => Promise<void>) => async () => {
  for (const how of HOW) for (const when of WHEN) {
    proxy.how = how;
    proxy.made = 0;
    log.lines.length = 0;
    await db.sql`truncate marks`;
    await f(when).catch((e) => { throw new Error(`${how} ${when}: ${e.message}`, { cause: e }); });
  }
};

test("a statement whose connection is lost is run again on a new one, and each loss is one line", each(async (when) => {
  const sql = client();
  const cut: Cut = { at: /insert into marks/, when };
  proxy.cuts = [cut, cut];
  const rows = await retry(sql, "mark", () => sql`insert into marks (id) values (${1}) on conflict do nothing returning id`);
  // Applied by the first try and its answer lost: the statement has to be one that can be repeated.
  assert.equal(rows.length, when === "after" ? 0 : 1);
  assert.equal((await db.sql`select * from marks`).length, 1);
  assert.equal(proxy.made, 2);
  assert.deepEqual(log.lines.map((l) => [l.event, l.step, l.attempt, l.colo, l.gave_up]), [["db_lost", "mark", 1, "IAD", false], ["db_lost", "mark", 2, "IAD", false]]);
  const t = Date.now();
  await sql.end({ timeout: 5 });
  assert.ok(Date.now() - t < 1000, "the lost client does not hold up the end of the request");
}));

test("a transaction whose connection is lost is all or nothing, and leaves a client that works", each(async (when) => {
  for (const at of [/insert into marks/, /update marks/, /commit\0/]) {
    if (when === "described" && at.source.includes("commit")) continue; // it has no parameters: the same as after
    await db.sql`truncate marks`;
    const sql = client();
    proxy.cuts = [{ at, when }];
    const add = () => sql.begin(async (tx) => {
      await tx`insert into marks (id) values (${1}) on conflict (id) do update set n = marks.n + 1`;
      await tx`update marks set n = n + ${10} where id = ${1}`;
    });
    await assert.rejects(add(), lost);
    const applied = when === "after" && at.source.includes("commit");
    assert.deepEqual((await db.sql`select n from marks`).map((r) => r.n), applied ? [11] : [], String(at));
    // postgres.js alone may give this to the lost connection, which answers nothing for 30 seconds.
    assert.equal((await sql`select ${2}::int as two`)[0].two, 2);
    await sql.end({ timeout: 5 });
  }
}));

test("an error of the statement's own is not retried, and rolls its transaction back", async () => {
  const sql = client();
  let runs = 0;
  await assert.rejects(retry(sql, "x", () => sql.begin(async (tx) => {
    runs++;
    await tx`insert into marks (id) values (${7})`;
    await tx`select 1 / ${0}::int`;
  })), /division by zero/);
  assert.equal(runs, 1);
  assert.equal((await db.sql`select * from marks where id = 7`).length, 0);
  assert.equal(proxy.sessions > 0 && log.lines.length, 0);
  await sql.end();
});

test("publish(), cut at each of its statements and repeated, publishes once with one revision", async () => {
  const sha = (n: number) => n.toString(16).padStart(64, "0");
  const statements = [/^Q.{4}begin/s, /from package_versions/, /xact_lock_shared/, /from assignments/, /hashtextextended/, /for\s+update/, /insert into publications/, /insert into published_artifacts/, /commit\0/];
  let n = 1;
  for (const how of HOW) for (const when of WHEN) for (const at of statements) {
    const src = sha(n), bin = sha(n + 1), name = `p${n}`, version = `9.${n}`;
    n += 2;
    for (const s of [src, bin]) await putCasObject(db.sql, { sha256: s, size_bytes: 1 });
    await putPackageVersion(db.sql, { src_sha256: src, package: name, version: "1.0", description: { Package: name } });
    proxy.how = how;
    proxy.made = 0;
    proxy.cuts = [{ at, when }];
    const sql = client();
    await retry(sql, "publish", () => publish(sql, { bioc_version: version, repo: "bioc", src_sha256: src, origin: "r-universe", archs: ["win"],
      binaries: [{ os: "win", r_minor: "4.6", arch: "", distro: "", filename: "x.zip", sha256: bin }] }));
    assert.equal(proxy.made, 1, String(at));
    const [r] = await db.sql`select (select count(*) from publications where bioc_version = ${version})::int as pubs,
      (select revision from version_revisions where bioc_version = ${version})::int as revision,
      (select count(*) from published_artifacts where sha256 = ${bin})::int as binaries`;
    assert.deepEqual({ ...r }, { pubs: 1, revision: 1, binaries: 1 }, `${how} ${when} ${at}`);
    await sql.end({ timeout: 5 });
  }
});

test("a database that stays away is given up on within seconds, by the inner retry alone", async () => {
  const sql = client(), t = Date.now();
  proxy.always = { at: /select/, when: "before" };
  await assert.rejects(retry(sql, "outer", () => retry(sql, "inner", () => sql`select 1`)), (e: Error) => e instanceof Unavailable && /^database unavailable: write CONNECTION_CLOSED/.test(e.message));
  assert.ok(Date.now() - t < 5000);
  assert.deepEqual(log.lines.map((l) => [l.step, l.attempt, l.gave_up]), [["inner", 1, false], ["inner", 2, false], ["inner", 3, false], ["inner", 4, true]]);
  await sql.end({ timeout: 5 });
});

test("sessions closed before they are ready: postgres.js reconnects without end, retry() does not wait for it", async () => {
  const sql = client();
  proxy.always = { when: "startup" };
  const t = Date.now();
  await assert.rejects(retry(sql, "x", () => sql`select 1`, 300), Unavailable);
  assert.ok(Date.now() - t < 5000);
  proxy.always = undefined;
  assert.equal((await retry(sql, "x", () => sql`select 1 as one`))[0].one, 1);
  await sql.end({ timeout: 5 });
});

test("lost(): the driver's, Postgres's and Hyperdrive's words for it, and nobody else's", () => {
  const e = (o: object, message = "x") => Object.assign(new Error(message), o);
  for (const x of [e({ code: "CONNECTION_CLOSED" }), e({ code: "CONNECT_TIMEOUT" }), e({ code: "57P01" }), e({ code: "08006" }), e({ code: "58000" }),
    e({ code: "ECONNRESET", query: "select 1" }), e({ query: "select 1" }, "Network connection lost.")]) assert.ok(lost(x), JSON.stringify(x));
  // R2 and fetch() fail with the same words, and a repeat of the database's part would not help.
  for (const x of [e({}, "Network connection lost."), e({ code: "ECONNRESET" }), e({ code: "23505", query: "insert" }), e({ code: "UNDEFINED_VALUE" }), new Unavailable(e({})), "CONNECTION_CLOSED", null])
    assert.ok(!lost(x), String(x));
});
