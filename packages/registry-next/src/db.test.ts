// Lost database connections (#372): cut by a proxy before a statement, between its description and its
// run, and after it was applied; closed and reset.
import { after, afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import type { Sql } from "postgres";
import app from "./index.ts";
import { lost, retry } from "./db.ts";
import type { Env } from "./db.ts";
import { testDb } from "./testdb.ts";
import { cutProxy, lossLog } from "./testproxy.ts";
import type { How } from "./testproxy.ts";

const db = await testDb(), proxy = await cutProxy(db.url);
await db.sql`create table marks (id int primary key, n int not null default 1)`;
after(async () => { await proxy.close(); await db.close(); });

let log: ReturnType<typeof lossLog>;
beforeEach(() => { log = lossLog(); proxy.how = "close"; reset(); });
afterEach(() => log.restore());
function reset() {
  Object.assign(proxy, { cuts: [], always: undefined, made: 0, sessions: 0, peak: 0 });
  log.lines.length = 0;
}

// retry(c, run) in a route. `error` is what it threw when that is not a Response of its own.
const env = { HYPERDRIVE: { connectionString: proxy.url } };
async function go(run: (sql: Sql) => PromiseLike<unknown>) {
  let error: unknown;
  const a = new Hono<{ Bindings: Env }>().get("/mark/:id", async (c) => c.json(await retry(c, run) as object));
  a.onError((e, c) => { error = e; return c.json({}, (e as { status?: 503 }).status ?? 500); });
  const res = await a.request("/mark/1", {}, env as unknown as Env);
  return { status: res.status, body: await res.json(), after: res.headers.get("retry-after"), error };
}

const WHEN = ["before", "described", "after"] as const, HOW: How[] = ["close", "reset"];
const each = (f: (when: typeof WHEN[number], what: string) => Promise<void>) => async () => {
  for (const how of HOW) for (const when of WHEN) {
    proxy.how = how;
    await db.sql`truncate marks`;
    reset();
    await f(when, `${how} ${when}`);
  }
};
// Nothing of a try is left, or comes back later.
async function nothingLeft(what: string) {
  const n = proxy.sessions;
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual([proxy.sessions, proxy.open, proxy.peak], [n, 0, 1], what);
}

test("a statement whose connection is lost is run again on a new client, and each loss is one line", each(async (when, what) => {
  const cut = { at: /insert into marks/, when };
  proxy.cuts = [cut, cut];
  const used = new Set<Sql>();
  const r = await go((sql) => (used.add(sql), sql`insert into marks (id) values (${1}) on conflict do nothing returning id`));
  // Applied by the first try and its answer lost: the statement has to be one that can be repeated.
  assert.deepEqual([r.status, r.body], [200, when === "after" ? [] : [{ id: 1 }]], what);
  assert.equal((await db.sql`select * from marks`).length, 1);
  assert.deepEqual([proxy.made, proxy.sessions, used.size], [2, 3, 3], what);
  assert.deepEqual(log.lines.map((l) => [l.event, l.step, l.attempt, l.gave_up]), [["db_lost", "GET /mark/:id", 1, false], ["db_lost", "GET /mark/:id", 2, false]]);
  await nothingLeft(what);
}));

test("a transaction whose connection is lost is all or nothing, and done again", each(async (when, what) => {
  for (const at of [/insert into marks/, /update marks/, /commit\0/]) {
    if (when === "described" && at.source.includes("commit")) continue; // it has no parameters: the same as after
    await db.sql`truncate marks`;
    reset();
    proxy.cuts = [{ at, when }];
    const r = await go((sql) => sql.begin(async (tx) => {
      await tx`insert into marks (id) values (${1}) on conflict (id) do update set n = marks.n + 1`;
      await tx`update marks set n = n + ${10} where id = ${1}`;
      return {};
    }));
    assert.deepEqual([r.status, proxy.made], [200, 1], `${what} ${at}`);
    const twice = when === "after" && at.source.includes("commit"); // the first was committed
    assert.deepEqual((await db.sql`select n from marks`).map((x) => x.n), [twice ? 22 : 11], `${what} ${at}`);
    await nothingLeft(`${what} ${at}`);
  }
}));

test("an error of the statement's own is not retried, also when the connection is lost in its rollback", async () => {
  const fail = () => go((sql) => sql.begin(async (tx) => {
    await tx`insert into marks (id) values (${7})`;
    await tx`select 1 / ${0}::int`;
  }));
  for (const how of HOW) for (const when of [undefined, "before", "after"] as const) {
    reset();
    proxy.how = how;
    if (when) proxy.cuts = [{ at: /rollback/, when }];
    const r = await fail();
    assert.deepEqual([r.status, proxy.made, proxy.sessions, log.lines.length], [500, when ? 1 : 0, 1, 0], `${how} ${when}`);
    assert.match((r.error as Error).message, /division by zero/);
    assert.equal((await db.sql`select * from marks where id = 7`).length, 0);
    await nothingLeft(`${how} ${when}`);
  }
});

test("a database that stays away is given up on after three tries: 503, Retry-After", async () => {
  proxy.always = { at: /select 1/, when: "before" };
  const t = Date.now(), r = await go((sql) => sql`select 1`);
  assert.deepEqual([r.status, r.after], [503, "5"]);
  assert.ok(Date.now() - t < 3000, "nothing waits for a dead client");
  assert.deepEqual(log.lines.map((l) => [l.attempt, l.gave_up, l.error]), [[1, false, "CONNECTION_CLOSED"], [2, false, "CONNECTION_CLOSED"], [3, true, "CONNECTION_CLOSED"]]);
  await nothingLeft("503");
});

// retry() needs a route to send one statement at a time: with a second one waiting, the driver would open
// another session for it, seen here as a third.
test("every public route that reads the database is retried, and leaves no session behind", async () => {
  await db.sql`insert into bioc_versions (bioc_version, r_minor, role) values ('3.25', '4.7', 'devel')`;
  await db.sql`insert into bioc_versions (bioc_version, r_minor, role) values ('3.24', '4.6', 'release')`;
  const routes: [string, RequestInit?][] = [
    ["/v1/builds/1-1"], ["/api/v1/packages/devel/limma"], ["/api/v1/changes/devel"], ["/api/v1/metadata/devel/packages.json"],
    ["/api/v1/metadata/devel/tree.json"], [`/api/v1/cas/${"0".repeat(64)}`], ["/api/v1/jobs/1"],
    [`/api/v1/binary-checks/pending?bioc_version=devel&arch=x86_64&image=bioconductor/bioconductor_docker@sha256:${"0".repeat(64)}`],
    ["/api/v1/rendered/pending?renderer=1&bioc_version=devel"],
    ["/packages/3.25/bioc/src/contrib/Archive/limma/limma_1.0.0.tar.gz"],
    ["/gate", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ bioc_version: "devel", repo: "bioc", candidates: [{ package: "a", version: "1.0.0", jobs: [] }] }) }],
  ];
  const BUCKET = { get: async () => null, head: async () => null };
  for (const [path, init] of routes) {
    const ask = async () => { const r = await app.request(path, init, { ...env, BUCKET } as unknown as Env); return [r.status, await r.text()]; };
    reset();
    const usual = await ask();
    assert.ok(usual[0] === 200 || usual[0] === 404, `${path}: ${usual}`);
    assert.equal(proxy.sessions, 1, path);
    reset();
    proxy.cuts = [{ at: /select|with /, when: "before" }];
    assert.deepEqual(await ask(), usual, path);
    assert.deepEqual([proxy.made, proxy.sessions], [1, 2], path);
    await nothingLeft(path);
  }
});

test("lost(): the driver's words for it, and nobody else's", () => {
  const e = (o: object, message = "x") => Object.assign(new Error(message), o);
  for (const x of [e({ code: "CONNECTION_CLOSED" }), e({ code: "CONNECT_TIMEOUT" }),
    e({ code: "ECONNRESET", query: "select 1" }), e({ query: "select 1" }, "Network connection lost.")]) assert.ok(lost(x), JSON.stringify(x));
  // R2 and fetch() fail with the same words. What the server or Hyperdrive answers is an answer.
  for (const x of [e({}, "Network connection lost."), e({ code: "ECONNRESET" }), e({ code: "23505", query: "insert" }), e({ code: "UNDEFINED_VALUE" }), e({ code: "57P01", query: "select 1" }), e({ code: "58000", query: "select 1" }), "CONNECTION_CLOSED", null])
    assert.ok(!lost(x), String(x));
});
