// Lost database connections (#372): cut by a proxy before a statement, between its description and its
// run, and after it was applied; closed and reset.
import { after, afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import type { Sql } from "postgres";
import { DB_SOCKETS, Unavailable, connect, drop, lost, read, retry } from "./db.ts";
import { publish, putCasObject, putPackageVersion } from "./store.ts";
import { testDb } from "./testdb.ts";
import { cutProxy, lossLog } from "./testproxy.ts";
import type { Cut, How } from "./testproxy.ts";

const db = await testDb(), proxy = await cutProxy(db.url);
await db.sql`create table marks (id int primary key, n int not null default 1)`;
after(async () => { await proxy.close(); await db.close(); });

let log: ReturnType<typeof lossLog>;
beforeEach(() => { log = lossLog(); proxy.cuts = []; proxy.always = undefined; proxy.how = "close"; proxy.made = proxy.sessions = proxy.peak = 0; });
afterEach(() => log.restore());
const env = { HYPERDRIVE: { connectionString: proxy.url } }, client = () => connect(env);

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
  const cut: Cut = { at: /insert into marks/, when };
  proxy.cuts = [cut, cut];
  let last: Sql | undefined;
  const rows = await retry("mark", "IAD", (n) => (last = connect(env, n)), (sql) => sql`insert into marks (id) values (${1}) on conflict do nothing returning id`);
  // Applied by the first try and its answer lost: the statement has to be one that can be repeated.
  assert.equal(rows.length, when === "after" ? 0 : 1);
  assert.equal((await db.sql`select * from marks`).length, 1);
  assert.equal(proxy.made, 2);
  assert.deepEqual(log.lines.map((l) => [l.event, l.step, l.attempt, l.colo, l.gave_up]), [["db_lost", "mark", 1, "IAD", false], ["db_lost", "mark", 2, "IAD", false]]);
  const t = Date.now();
  await last!.end({ timeout: 5 });
  assert.ok(Date.now() - t < 1000, "the lost clients do not hold up the end of the request");
}));

test("a transaction whose connection is lost is all or nothing, says so, and throws nothing else", each(async (when) => {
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
    const t = Date.now();
    await drop(sql);
    assert.ok(Date.now() - t < 1000);
    await assert.rejects(sql`select 1`, /CONNECTION_ENDED/, "an ended client opens nothing");
  }
}));

test("an error of the statement's own is not retried, and rolls its transaction back", async () => {
  let runs = 0;
  await assert.rejects(read(env, "x", null, (sql) => sql.begin(async (tx) => {
    runs++;
    await tx`insert into marks (id) values (${7})`;
    await tx`select 1 / ${0}::int`;
  })), /division by zero/);
  assert.equal(runs, 1);
  assert.equal((await db.sql`select * from marks where id = 7`).length, 0);
  assert.equal(proxy.sessions > 0 && log.lines.length, 0);
});

test("publish(), cut at each of its statements and called again by a later tick, publishes once with one revision", async () => {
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
    const once = async () => {
      const sql = client();
      try {
        await publish(sql, { bioc_version: version, repo: "bioc", src_sha256: src, origin: "r-universe", archs: ["win"],
      binaries: [{ os: "win", r_minor: "4.6", arch: "", distro: "", filename: "x.zip", sha256: bin }] });
      } finally { await sql.end({ timeout: 0 }); }
    };
    await assert.rejects(once(), lost, `${how} ${when} ${at}`);
    await once();
    assert.equal(proxy.made, 1, String(at));
    const [r] = await db.sql`select (select count(*) from publications where bioc_version = ${version})::int as pubs,
      (select revision from version_revisions where bioc_version = ${version})::int as revision,
      (select count(*) from published_artifacts where sha256 = ${bin})::int as binaries`;
    assert.deepEqual({ ...r }, { pubs: 1, revision: 1, binaries: 1 }, `${how} ${when} ${at}`);
  }
});

test("a database that stays away is given up on after three tries, and nothing of them goes on", async () => {
  const t = Date.now(), used: Sql[] = [];
  proxy.always = { at: /select/, when: "before" };
  // Two statements at once, each on a socket of its own: the one that is not lost first must not go on.
  let after = 0;
  const run = async (sql: Sql) => {
    used.push(sql);
    await Promise.all([sql`select 1`, sql`select 2`.then(() => sql`insert into marks (id) values (99)`).then(() => after++)]);
  };
  await assert.rejects(retry("x", null, (n) => connect(env, n), run), (e: Error) => e instanceof Unavailable && !lost(e) && /^database unavailable: write CONNECTION_CLOSED/.test(e.message));
  assert.ok(Date.now() - t < 5000);
  assert.deepEqual(log.lines.map((l) => [l.step, l.attempt, l.gave_up]), [["x", 1, false], ["x", 2, false], ["x", 3, true]]);
  assert.equal(used.length, 3);
  assert.ok(proxy.peak <= DB_SOCKETS, `${proxy.peak} sockets`);
  const n = proxy.sessions;
  proxy.always = undefined;
  for (const sql of used) await assert.rejects(sql`select 1`, /CONNECTION_ENDED/);
  await new Promise((r) => setTimeout(r, 200));
  assert.deepEqual([proxy.sessions, proxy.open, after], [n, 0, 0], "nothing is opened again");
});

test("lost(): the driver's words for it, and nobody else's", () => {
  const e = (o: object, message = "x") => Object.assign(new Error(message), o);
  for (const x of [e({ code: "CONNECTION_CLOSED" }), e({ code: "CONNECT_TIMEOUT" }),
    e({ code: "ECONNRESET", query: "select 1" }), e({ query: "select 1" }, "Network connection lost.")]) assert.ok(lost(x), JSON.stringify(x));
  // R2 and fetch() fail with the same words. What the server or Hyperdrive answers is an answer.
  for (const x of [e({}, "Network connection lost."), e({ code: "ECONNRESET" }), e({ code: "23505", query: "insert" }), e({ code: "UNDEFINED_VALUE" }), new Unavailable("x"), e({ code: "57P01", query: "select 1" }), e({ code: "58000", query: "select 1" }), "CONNECTION_CLOSED", null])
    assert.ok(!lost(x), String(x));
});
