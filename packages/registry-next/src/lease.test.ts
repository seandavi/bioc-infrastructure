import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { rewritesDue } from "./lease.ts";
import { materialize, materializeChecks } from "./materialize.ts";
import { publish, putCasObject, putPackageVersion } from "./store.ts";
import { testBucket } from "./testr2.ts";
import { testDb } from "./testdb.ts";

const db = await testDb();
const sql = db.sql;
after(() => db.close());

// One package with two versions, each with a Windows binary. current() says which one is published now.
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
for (const v of ["1.0", "2.0"]) {
  for (const f of ["src", "win"]) await putCasObject(sql, { sha256: sha(f + v), md5: sha(f + v).slice(0, 32), size_bytes: 10 });
  await putPackageVersion(sql, { src_sha256: sha(`src${v}`), package: "p", version: v, description: { Package: "p", Version: v, License: "MIT" } });
  await publish(sql, { bioc_version: "3.25", repo: "bioc", src_sha256: sha(`src${v}`), origin: "r-universe", archs: ["linux"],
    binaries: [{ os: "win", r_minor: "4.7", filename: `p_${v}.zip`, sha256: sha(`win${v}`) }] });
}
const current = async (v: string) => {
  await sql`update publications set superseded_at = now() where version <> ${v}`;
  await sql`update publications set superseded_at = null where version = ${v}`;
};
const write = (bucket: R2Bucket) => materialize(bucket, sql, "3.25", "bioc");
const checks = (bucket: R2Bucket) => materializeChecks(bucket, sql, "3.25", "bioc");
const due = async () => (await rewritesDue(sql)).map((r) => `${r.bioc_version}/${r.repo}${r.held ? " held" : ""}`);
// As if ten minutes had passed since the holder last renewed it.
const expire = () => sql`update repo_writes set leased_until = now() - interval '1 second' where lease is not null`;
beforeEach(() => sql`truncate repo_writes, pointer_sync`);

// What is in the bucket, and that it is what one undisturbed rewrite of the database as it is makes.
type Objects = ReturnType<typeof testBucket>["objects"];
const contents = (o: Objects) => Object.fromEntries([...o].map(([k, x]) => [k, [sha(Buffer.from(x.bytes).toString("latin1")), x.customMetadata]]).sort());
async function assertRight(o: Objects, message: string) {
  const [before] = await sql`select pending from pointer_sync`, fresh = testBucket();
  await write(fresh.bucket);
  assert.deepEqual(contents(o), contents(fresh.objects), message);
  assert.equal(before.pending, 0, message);
}

// A bucket that calls `on` around its n-th operation, and notes every operation.
type Op = { op: string; key: string };
function watched(bucket: R2Bucket, on: (n: number, when: "before" | "after", o: Op) => unknown) {
  const ops: Op[] = [];
  const wrap = (op: string) => async (arg: any, ...rest: unknown[]) => {
    const o = { op, key: String(arg.prefix ?? arg) }, n = ops.length + 1;
    ops.push(o);
    await on(n, "before", o);
    const r = await (bucket as any)[op](arg, ...rest);
    await on(n, "after", o);
    return r;
  };
  return { ops, bucket: { head: wrap("head"), put: wrap("put"), delete: wrap("delete"), list: wrap("list") } as unknown as R2Bucket };
}

// What is in the bucket, what the older rewrite reads, and what is published by the time of the newer one.
const ORDERS = [["2.0", "1.0", "2.0"], ["1.0", "2.0", "1.0"], ["1.0", "1.0", "2.0"], ["2.0", "2.0", "1.0"]];
async function prepared([stored, read]: string[]) {
  const store = testBucket();
  await current(stored);
  await write(store.bucket);
  await current(read);
  return store;
}
async function operations(order: string[]) {
  const w = watched((await prepared(order)).bucket, () => {});
  await write(w.bucket);
  return w.ops;
}

test("two rewrites that overlap, at every operation of the first: the last word is the database's", async () => {
  for (const order of ORDERS) {
    const ops = await operations(order);
    assert.ok(ops.length > 10);
    // After the last one too: nothing is left to write, and the lease is not released yet.
    for (let at = 1; at <= ops.length + 1; at++) {
      const name = `${order} at ${at}`, store = await prepared(order);
      let second: string[] | undefined;
      const w = watched(store.bucket, async (n, when) => {
        if (n !== Math.min(at, ops.length) || when !== (at > ops.length ? "after" : "before") || second) return;
        second = [];
        await current(order[2]);
        second = await write(store.bucket);
        assert.deepEqual([second, await due()], [[], ["3.25/bioc held"]], `${name}: left to the first`);
      });
      await write(w.bucket);
      assert.ok(second, name);
      assert.deepEqual(await due(), [], name);
      await assertRight(store.objects, name);
    }
  }
});

test("a holder that outlives its lease: writes at most the rest of its phase, deletes nothing after it, and has the files written again", async () => {
  const phase = ({ op, key }: Op) => op === "delete" ? "delete" : key.startsWith("pkg/") ? "pointers" : /\/PACKAGES(\.|$)/.test(key) ? "PACKAGES"
    : /VIEWS|checks\.json/.test(key) ? "VIEWS" : "index.json";
  for (const order of ORDERS) {
    const ops = await operations(order);
    for (let at = 1; at <= ops.length; at++) {
      const name = `${order} at ${at}`, store = await prepared(order);
      let lost = Infinity;
      const w = watched(store.bucket, async (n, when) => {
        if (n !== at || when !== "before") return;
        await expire();
        await current(order[2]);
        assert.ok((await write(store.bucket)).length || order[1] === order[2] || order[0] === order[2], name);
        assert.deepEqual(await due(), [], `${name}: the second did all of it`);
        lost = w.ops.length;
      });
      const warn = console.warn;
      console.warn = () => {};
      try { await write(w.bucket); } finally { console.warn = warn; }
      const later = w.ops.slice(lost);
      assert.ok(later.every((o) => phase(o) === phase(ops[at - 1])), `${name}: ${JSON.stringify(later)}`);
      assert.ok(!later.some((o) => o.op === "delete"), name);
      assert.deepEqual(await due(), ["3.25/bioc"], `${name}: due again, and nobody holds it`);
      await write(store.bucket);
      assert.deepEqual(await due(), [], name);
      await assertRight(store.objects, name);
    }
  }
});

test("a holder that died: others leave the repository until the lease runs out, and its rewrite stays due", async () => {
  const store = await prepared(["1.0", "2.0"]);
  await new Promise<void>((reached) => {
    void write(watched(store.bucket, (_, __, o) => o.key.endsWith("index.json") ? (reached(), new Promise(() => {})) : null).bucket);
  });
  assert.deepEqual(await due(), ["3.25/bioc held"]);
  assert.deepEqual(await write(store.bucket), []);
  assert.deepEqual(await checks(store.bucket), []);
  await expire();
  assert.deepEqual(await due(), ["3.25/bioc"], "for the cron");
  assert.ok((await write(store.bucket)).length);
  assert.deepEqual(await due(), []);
  await assertRight(store.objects, "after the lease");
});

test("a rewrite that fails: the lease is free once nothing is being written any more, and the rewrite stays due", async () => {
  const store = await prepared(["1.0", "2.0"]);
  let writing = 0;
  const w = watched(store.bucket, async (_, when, o) => {
    if (o.op !== "put" || !o.key.includes("PACKAGES")) return;
    if (when === "after") return void writing--;
    if (o.key.endsWith("src/contrib/PACKAGES")) throw new Error("R2 is down");
    writing++;
    await new Promise((r) => setTimeout(r, 50));
  });
  await assert.rejects(write(w.bucket), /R2 is down/);
  assert.equal(writing, 0);
  assert.deepEqual(await due(), ["3.25/bioc"]);
  await write(store.bucket);
  await assertRight(store.objects, "at once");
});

test("a holder that is always asked again writes twice and leaves the rest to the cron", async () => {
  const store = await prepared(["1.0", "2.0"]);
  let asked = 0;
  await write(watched(store.bucket, async (_, when, o) => {
    if (when === "after" && o.op === "head" && o.key.endsWith("checks.json")) asked++, await write(store.bucket);
  }).bucket);
  assert.deepEqual([asked, await due()], [2, ["3.25/bioc"]]);
  await write(store.bucket);
  assert.deepEqual(await due(), []);
});

test("checks.json alone answers for itself, never for a whole rewrite that is due", async () => {
  const store = await prepared(["1.0", "2.0"]);
  await checks(store.bucket);
  assert.deepEqual(await due(), []);
  // Asked for while it holds the lease, and before it.
  await checks(watched(store.bucket, async (n, when) => {
    if (n === 1 && when === "before") assert.deepEqual(await write(store.bucket), []);
  }).bucket);
  assert.deepEqual(await due(), ["3.25/bioc"]);
  await checks(store.bucket);
  assert.deepEqual(await due(), ["3.25/bioc"]);
  await write(store.bucket);
  assert.deepEqual(await due(), []);
  await assertRight(store.objects, "after the whole one");
});
