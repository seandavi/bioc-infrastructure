import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { MIN_GAP, RENDER_DOCS, dispatchRenderDocs } from "./dispatch.ts";
import app from "./index.ts";
import { RENDERER, renderedCounts, saveRendered } from "./rendered.ts";
import { publish, putCasObject, putPackageVersion, setBiocVersions } from "./store.ts";
import { testDb } from "./testdb.ts";
import { testBucket } from "./testr2.ts";

const db = await testDb();
after(() => db.close());
const store = testBucket();
const env = { HYPERDRIVE: { connectionString: db.url }, MAINT_KEY: "k", BUCKET: store.bucket };
const hex = (s: string) => createHash("sha256").update(s).digest("hex");

await setBiocVersions(db.sql, `release_version: "3.24"\ndevel_version: "3.25"\nr_ver_for_bioc_ver:\n  "3.23": "4.5"\n  "3.24": "4.6"\n  "3.25": "4.6"\n`);
async function put(pkg: string, version: string, bioc_version: string, repo = "bioc") {
  const sha = hex(`${pkg}-${version}`);
  await putCasObject(db.sql, { sha256: sha, size_bytes: 7 });
  await putPackageVersion(db.sql, { src_sha256: sha, package: pkg, version, description: { Package: pkg, Version: version, License: "MIT" } });
  await publish(db.sql, { bioc_version, repo, src_sha256: sha, origin: "r-universe", archs: [] });
  return sha;
}
await put("a", "1.0", "3.24");
const a = await put("a", "1.1", "3.24"), b = await put("b", "2.0", "3.25"), old = await put("old", "1.0", "3.23");
const both = await put("both", "1.0", "3.24", "data/annotation");
await put("both", "1.0", "3.25", "data/annotation");

// Its files are not served, so it can never be rendered.
const bare = hex("bare");
await putCasObject(db.sql, { sha256: bare, size_bytes: 7 });
await putPackageVersion(db.sql, { src_sha256: bare, package: "bare", version: "1.0", description: { Package: "bare", Version: "1.0" } });
await publish(db.sql, { bioc_version: "3.25", repo: "bioc", src_sha256: bare, origin: "r-universe", archs: [] });

const pending = async (q: string) => {
  const res = await app.request(`/api/v1/rendered/pending?${q}`, {}, env);
  return [res.status, await res.json() as any] as const;
};
const names = async (q: string) => (await pending(q))[1].sources.map((s: any) => `${s.bioc_version}/${s.package}_${s.version}`);
const send = async (sha: string, doc: string, q: string, body = "", headers: Record<string, string> = {}) => {
  const res = await app.request(`/admin/rendered/${sha}/${doc}?${q}`,
    { method: "POST", headers: { "x-maint-key": "k", "content-length": String(Buffer.byteLength(body)), ...headers }, body }, env);
  return [res.status, await res.json() as any] as const;
};

test("pending: the current sources, devel's first, each once", async () => {
  assert.deepEqual(await names("renderer=1"), ["3.25/b_2.0", "3.25/both_1.0", "3.24/a_1.1"]);
  assert.deepEqual(await names("renderer=1&limit=1"), ["3.25/b_2.0"]);
  assert.deepEqual(await names("renderer=1&bioc_version=release"), ["3.24/a_1.1", "3.24/both_1.0"]);
  assert.deepEqual((await pending("renderer=1&bioc_version=3.23"))[1], { renderer: 1, sources: [{ package: "old", version: "1.0", bioc_version: "3.23",
    repo: "bioc", sha256: old, size_bytes: 7, path: "/packages/3.23/bioc/src/contrib/old_1.0.tar.gz" }] });
  assert.equal((await pending(""))[1].renderer, RENDERER);
  for (const bad of ["renderer=0", "renderer=x", "renderer=1&limit=501", "renderer=1&bioc_version=x"]) assert.equal((await pending(bad))[0], 400, bad);
});

test("a call that is not a result is refused and changes nothing", async () => {
  assert.equal((await send(a, "NEWS", "renderer=1&status=ok", "x", { "x-maint-key": "no" }))[0], 403);
  for (const [sha, doc, q, body, headers, status] of [
    ["x", "NEWS", "renderer=1&status=ok", "x", {}, 400],
    [a.toUpperCase(), "NEWS", "renderer=1&status=ok", "x", {}, 400],
    [a, "index.html", "renderer=1&status=ok", "x", {}, 400],
    [a, "NEWS", "status=ok", "x", {}, 400],
    [a, "NEWS", "renderer=1&status=fine", "x", {}, 400],
    [a, "NEWS", "renderer=1&status=ok", "", {}, 400],
    [a, "NEWS", "renderer=1&status=ok", "x", { "content-length": "" }, 400],
    [a, "manual.pdf", "renderer=1&status=ok", "x", { "content-length": String((64 << 20) + 1) }, 413],
    [a, "manual.pdf", "renderer=1&status=failed", " \n", {}, 400],
    [a, "manual.pdf", "renderer=1&status=failed", "x".repeat(10_001), {}, 413],
    [a, "manual.pdf", "renderer=1&status=none", "", {}, 400],
    [a, "manual.pdf", "renderer=1&status=missed", "", {}, 400],
    [hex("nothing"), "NEWS", "renderer=1&status=ok", "x", {}, 404],
  ] as [string, string, string, string, Record<string, string>, number][])
    assert.equal((await send(sha, doc, q, body, headers))[0], status, `${doc} ${q} ${body.slice(0, 9)}`);
  assert.equal(store.objects.size, 0);
  assert.equal((await db.sql`select * from rendered_documents`).length, 0);
});

test("results are kept, and a source is pending until each of its documents was tried", async () => {
  assert.deepEqual(await send(a, "manual.pdf", "renderer=1&status=ok", "%PDF-"), [200, { sha256: a, doc: "manual.pdf", status: "ok" }]);
  assert.deepEqual(await send(a, "NEWS", "renderer=1&status=none"), [200, { sha256: a, doc: "NEWS", status: "none" }]);
  assert.ok((await names("renderer=1")).includes("3.24/a_1.1"), "its citation is not there");
  assert.equal((await send(a, "citation.html", "renderer=1&status=failed", `\0${"x".repeat(2000)}Error: no é`))[0], 200);
  assert.ok(!(await names("renderer=1")).includes("3.24/a_1.1"));
  const o = store.objects.get(`rendered/${a}/manual.pdf`)!;
  assert.deepEqual([o.httpMetadata, o.customMetadata], [{ contentType: "application/pdf" }, { renderer: "1" }]);
  assert.deepEqual([...store.objects.keys()], [`rendered/${a}/manual.pdf`]);

  const { rendered } = await (await app.request("/api/v1/packages/3.24/a", {}, env)).json() as any;
  assert.deepEqual(rendered.map((r: any) => [r.doc, r.status, r.renderer, r.bytes, r.reason?.length, r.reason?.slice(-11)]), [
    ["NEWS", "none", 1, null, undefined, undefined], ["citation.html", "failed", 1, null, 2000, "Error: no é"], ["manual.pdf", "ok", 1, 5, undefined, undefined]]);
  assert.deepEqual(await renderedCounts(db.sql), [
    { bioc_version: "3.25", sources: 2, pending: 2, documents: [] },
    { bioc_version: "3.24", sources: 2, pending: 1, documents: [{ doc: "NEWS", status: "none", count: 1 },
      { doc: "citation.html", status: "failed", count: 1 }, { doc: "manual.pdf", status: "ok", count: 1 }] }]);
});

test("a newer renderer makes everything again; what it cannot make stays as it was, and an older one comes too late", async () => {
  assert.ok((await names("renderer=2")).includes("3.24/a_1.1"));
  assert.equal((await send(a, "manual.pdf", "renderer=2&status=failed", "timed out"))[0], 200);
  const [row] = await db.sql`select status, reason, renderer, bytes::int as bytes from rendered_documents where doc = 'manual.pdf'`;
  assert.deepEqual({ ...row }, { status: "failed", reason: "timed out", renderer: 2, bytes: 5 });
  assert.ok(store.objects.has(`rendered/${a}/manual.pdf`));
  assert.equal((await send(a, "manual.pdf", "renderer=1&status=ok", "%PDF-old"))[0], 409);
  assert.equal(store.objects.get(`rendered/${a}/manual.pdf`)!.bytes.length, 5);
  // The registry's own renderer is still 1, as after a revert: what a newer one has done is done.
  assert.equal((await renderedCounts(db.sql))[1].pending, 1);
});

test("a newer renderer's row stays when an older one's document was being stored as it came", async () => {
  const sha = await put("race", "1.0", "3.23");
  const row = { sha256: sha, doc: "NEWS" as const };
  const slow = { ...store.bucket, put: async () => { await saveRendered(store.bucket, db.sql, { ...row, renderer: 2, status: "failed", reason: "newer" }); } };
  assert.equal(await saveRendered(slow as unknown as R2Bucket, db.sql, { ...row, renderer: 1, status: "ok", size: 1, body: new Blob(["x"]).stream() }), "older");
  const [r] = await db.sql`select renderer, status, reason from rendered_documents where src_sha256 = ${sha}`;
  assert.deepEqual({ ...r }, { renderer: 2, status: "failed", reason: "newer" });
});

test("none: the NEWS an earlier renderer made is not served any more", async () => {
  const sha = await put("news", "1.0", "3.23"), key = `rendered/${sha}/NEWS`;
  await send(sha, "NEWS", "renderer=1&status=ok", "old");
  assert.ok(store.objects.has(key));
  assert.equal((await send(sha, "NEWS", "renderer=2&status=none"))[0], 200);
  assert.ok(!store.objects.has(key));
  const [r] = await db.sql`select status, bytes from rendered_documents where src_sha256 = ${sha}`;
  assert.deepEqual({ ...r }, { status: "none", bytes: null });
});

test("a missed source makes way for the others, and is pending again a day later", async () => {
  assert.deepEqual(await names("limit=1"), ["3.25/b_2.0"]);
  for (const doc of ["manual.pdf", "citation.html", "NEWS"]) assert.equal((await send(b, doc, "renderer=1&status=missed", "HTTP 404"))[0], 200);
  assert.deepEqual(await names("limit=1"), ["3.25/both_1.0"]);
  assert.deepEqual((await renderedCounts(db.sql))[0], { bioc_version: "3.25", sources: 2, pending: 1,
    documents: ["NEWS", "citation.html", "manual.pdf"].map((doc) => ({ doc, status: "missed", count: 1 })) });
  await db.sql`update rendered_documents set rendered_at = now() - interval '25 hours' where src_sha256 = ${b}`;
  assert.deepEqual(await names("limit=1"), ["3.25/b_2.0"]);
});

test("dispatchRenderDocs: while something is pending, at most once an hour", async () => {
  const sent: string[] = [], now = Date.parse("2026-12-28T12:00:00Z");
  const f = (async (url: string, init: RequestInit) => {
    sent.push(`${url.split("/").at(-2)} ${init.body}`);
    return new Response(null, { status: 204 });
  }) as unknown as typeof fetch;
  const go = (at: number) => dispatchRenderDocs({ GITHUB_DISPATCH_TOKEN: "t" }, db.sql, f, at);
  assert.deepEqual(await dispatchRenderDocs({}, db.sql, f, now), { status: "skipped" });
  assert.deepEqual(await go(now), { status: "dispatched", counts: { pending: 2, dispatched: 1 } });
  assert.deepEqual(await go(now + MIN_GAP - 1), { status: "not_due", counts: { dispatched: 0 } }, "nor counted");
  for (const sha of [a, b, both]) for (const doc of ["manual.pdf", "citation.html", "NEWS"])
    assert.equal((await send(sha, doc, "renderer=1&status=ok", "x"))[0], sha === a && doc === "manual.pdf" ? 409 : 200);
  // Though one document is of renderer 2, and the others are not: a renderer that was reverted dispatches nothing.
  assert.deepEqual(await go(now + MIN_GAP), { status: "not_due", counts: { pending: 0, dispatched: 0 } });
  assert.deepEqual(sent, [`${RENDER_DOCS} {"ref":"main","inputs":{}}`]);
});
