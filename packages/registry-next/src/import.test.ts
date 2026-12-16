// TEMPORARY (#322): deleted with import.ts.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "./db.ts";
import { importLegacy } from "./import.ts";
import app from "./index.ts";
import { ingestSource, storeObject } from "./ingest.ts";
import { changedSince, publish, setBiocVersions } from "./store.ts";
import { testDb } from "./testdb.ts";
import { testBucket } from "./testr2.ts";

const db = await testDb();
const sql = connect({ HYPERDRIVE: { connectionString: db.url } });
const tmp = mkdtempSync(join(tmpdir(), "import-test-"));
// The route calls the global fetch: bioconductor.org below. No test reaches the network.
const realFetch = globalThis.fetch;
after(async () => {
  globalThis.fetch = realFetch;
  await sql.end();
  await db.close();
  rmSync(tmp, { recursive: true, force: true });
});

await setBiocVersions(sql, `release_version: "3.24"\ndevel_version: "3.25"\nr_ver_for_bioc_ver:\n  "3.24": "4.6"\n  "3.25": "4.7"\n`);

const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const md5 = (b: Uint8Array) => createHash("md5").update(b).digest("hex");

let n = 0;
function tgz(pkg: string, version: string, extra = ""): Buffer {
  const dir = join(tmp, `t${n++}`);
  mkdirSync(join(dir, pkg), { recursive: true });
  writeFileSync(join(dir, pkg, "DESCRIPTION"), `Package: ${pkg}\nVersion: ${version}\nLicense: Artistic-2.0\nbiocViews: AnnotationData\n${extra}`);
  return execFileSync("tar", ["-czf", "-", "--owner=0", "--group=0", "-C", dir, pkg]);
}

// master.bioconductor.org, as a map from URL to body, with its length. Every fetch is counted,
// a HEAD as "HEAD <url>".
const B = "https://master.bioconductor.org/packages/3.25/data/annotation/src/contrib";
const site: Record<string, Uint8Array | string | (() => Uint8Array)> = {};
const hits: Record<string, number> = {};
const f = (async (u: string, init?: RequestInit) => {
  const head = init?.method === "HEAD", k = head ? `HEAD ${u}` : u;
  hits[k] = (hits[k] ?? 0) + 1;
  const p = site[u];
  if (p === undefined) return new Response("", { status: 404 });
  const b = typeof p === "function" ? p() : typeof p === "string" ? new TextEncoder().encode(p) : p;
  return new Response(head ? null : b, { headers: { "content-length": String(b.length) } });
}) as typeof fetch;
globalThis.fetch = f;
const stanza = (pkg: string, version: string, gz: Uint8Array) => `Package: ${pkg}\nVersion: ${version}\nMD5sum: ${md5(gz)}\n`;
const offer = (...pkgs: [string, string, Uint8Array][]) => {
  site[`${B}/PACKAGES`] = pkgs.map(([p, v, gz]) => stanza(p, v, gz)).join("\n");
  for (const [p, v, gz] of pkgs) site[`${B}/${p}_${v}.tar.gz`] = gz;
};

const { bucket, objects } = testBucket();
const env = { HYPERDRIVE: { connectionString: db.url }, MAINT_KEY: "k", BUCKET: bucket };
const call = (q: string) => app.request(`/admin/import-legacy?${q}`, { method: "POST", headers: { "x-maint-key": "k" } }, env);
const current = async (pkg: string) => (await sql`select version, origin, repo, src_sha256 from publications
  where bioc_version = '3.25' and package = ${pkg} and superseded_at is null`).map((r) => ({ ...r }));
const revision = async () => (await changedSince(sql, "3.25", 0)).revision;
// Bytes in the store, as a 3.24 seed or an r-universe build left them.
async function keep(gz: Uint8Array, pkg: string, version: string) {
  await storeObject(bucket, sql, sha(gz), async () => ({ body: new Blob([gz]).stream(), size: gz.length }), null);
  await ingestSource(bucket, sql, sha(gz), {}, { package: pkg, version });
}
async function build(pkg: string, version: string, repo = "bioc") {
  const gz = tgz(pkg, version);
  await keep(gz, pkg, version);
  await publish(sql, { bioc_version: "3.25", repo, src_sha256: sha(gz), origin: "r-universe", archs: ["linux"] });
}

test("any repository other than data/annotation, and an unknown version, are refused", async () => {
  for (const q of ["bioc_version=3.25&repo=bioc", "bioc_version=3.25&repo=data/experiment", "bioc_version=3.25",
    "bioc_version=9.99&repo=data/annotation"]) {
    const res = await call(q);
    assert.equal(res.status, 400, q);
    assert.match((await res.json() as { error: string }).error, /repo must be data\/annotation/);
  }
  assert.equal((await call("bioc_version=3.25&repo=data/annotation&limit=51")).status, 400);
  assert.equal((await app.request("/admin/import-legacy?bioc_version=3.25&repo=data/annotation", { method: "POST" }, env)).status, 403);
  assert.deepEqual(hits, {}, "nothing fetched");
});

test("a version whose annotation PACKAGES is a 404 is absent", async () => {
  assert.deepEqual(await importLegacy({ BUCKET: bucket }, sql, "3.24", { fetch: f }), { status: "absent" });
});

test("an import stores the tarball with its URL, publishes origin bioconductor, bumps the revision and writes the files; again does nothing", async () => {
  const gz = tgz("org.Xx.eg.db", "3.23.0");
  offer(["org.Xx.eg.db", "3.23.0", gz]);
  const before = await revision();
  const res = await call("bioc_version=devel&repo=data/annotation");
  assert.equal(res.status, 200);
  const r = await res.json() as any;
  assert.deepEqual({ ...r, written: undefined }, {
    status: "done", imported: [{ package: "org.Xx.eg.db", version: "3.23.0" }], reused: 0, downloaded: 1, failed: [],
    remaining: 0, next: "org.Xx.eg.db", touched: [["3.25", "data/annotation"]], written: undefined,
  });
  assert.ok(r.written.includes("packages/3.25/data/annotation/src/contrib/PACKAGES"));
  assert.match(new TextDecoder().decode(objects.get("packages/3.25/data/annotation/src/contrib/PACKAGES")!.bytes), /Package: org.Xx.eg.db/);
  assert.equal(hits[`${B}/org.Xx.eg.db_3.23.0.tar.gz`], 2, "hashed, then stored");
  assert.ok(objects.has(`cas/${sha(gz)}`));
  const [cas] = await sql`select source_url from cas_objects where sha256 = ${sha(gz)}`;
  assert.equal(cas.source_url, `${B}/org.Xx.eg.db_3.23.0.tar.gz`);
  const [pv] = await sql`select description, files, git_commit from package_versions where src_sha256 = ${sha(gz)}`;
  assert.deepEqual([pv.description.biocViews, pv.files.top.includes("DESCRIPTION"), pv.git_commit], ["AnnotationData", true, null]);
  const [p] = await sql`select origin, bioccheck, to_jsonb(archs) as archs, revision::int as revision from publications
    where bioc_version = '3.25' and package = 'org.Xx.eg.db' and superseded_at is null`;
  assert.deepEqual({ ...p }, { origin: "bioconductor", bioccheck: null, archs: [], revision: before + 1 });
  assert.equal(await revision(), before + 1);
  assert.equal((await sql`select count(*)::int as n from job_runs`)[0].n, 0, "no build record");

  const again = await importLegacy({ BUCKET: bucket }, sql, "3.25", { fetch: f });
  assert.deepEqual(again, { status: "done", imported: [], reused: 0, downloaded: 0, failed: [], remaining: 0, next: null, touched: [] });
  assert.equal(hits[`${B}/org.Xx.eg.db_3.23.0.tar.gz`], 2, "not fetched again");
  assert.equal(await revision(), before + 1);
});

test("an md5 that does not match PACKAGES stores and publishes nothing, and after moves past it", async () => {
  const bad = tgz("BSgenome.Bad", "1.0.0"), good = tgz("BSgenome.Good", "1.0.0");
  offer(["BSgenome.Bad", "1.0.0", bad], ["BSgenome.Good", "1.0.0", good]);
  site[`${B}/PACKAGES`] = (site[`${B}/PACKAGES`] as string).replace(md5(bad), "0".repeat(32));
  const before = await revision();
  const one = await importLegacy({ BUCKET: bucket }, sql, "3.25", { fetch: f, limit: 1 });
  assert.ok(one.status === "partial");
  assert.deepEqual(one.failed.map((x) => x.package), ["BSgenome.Bad"]);
  assert.match(one.failed[0].error, /md5 is [0-9a-f]{32}, PACKAGES says 0{32}/);
  assert.equal(objects.has(`cas/${sha(bad)}`), false);
  assert.deepEqual(await current("BSgenome.Bad"), []);
  assert.equal(await revision(), before);
  assert.deepEqual([one.remaining, one.next], [1, "BSgenome.Bad"]);

  const two = await importLegacy({ BUCKET: bucket }, sql, "3.25", { fetch: f, limit: 1, after: one.next! });
  assert.ok(two.status === "done");
  assert.deepEqual(two.imported, [{ package: "BSgenome.Good", version: "1.0.0" }]);
});

test("a real build is never replaced, at its version or below; an older import is", async () => {
  await build("TxDb.Same", "1.0.0", "data/annotation");
  await build("TxDb.Older", "0.9.0");
  const imp = tgz("TxDb.Imp", "1.0.0");
  offer(["TxDb.Same", "1.0.0", tgz("TxDb.Same", "1.0.0")], ["TxDb.Older", "1.0.0", tgz("TxDb.Older", "1.0.0")],
    ["TxDb.Imp", "1.0.0", imp]);
  const first = await importLegacy({ BUCKET: bucket }, sql, "3.25", { fetch: f });
  assert.ok(first.status === "done");
  assert.deepEqual(first.imported.map((x) => x.package), ["TxDb.Imp"]);
  assert.equal(hits[`${B}/TxDb.Same_1.0.0.tar.gz`], undefined);
  assert.equal(hits[`${B}/TxDb.Older_1.0.0.tar.gz`], undefined);
  assert.deepEqual((await current("TxDb.Same")).map((p) => [p.version, p.origin]), [["1.0.0", "r-universe"]]);
  assert.deepEqual((await current("TxDb.Older")).map((p) => [p.version, p.origin]), [["0.9.0", "r-universe"]]);

  // bioconductor.org moves on: the import is replaced by the newer copy.
  const newer = tgz("TxDb.Imp", "1.0.1");
  offer(["TxDb.Imp", "1.0.1", newer]);
  const second = await importLegacy({ BUCKET: bucket }, sql, "3.25", { fetch: f });
  assert.ok(second.status === "done");
  assert.deepEqual(second.imported, [{ package: "TxDb.Imp", version: "1.0.1" }]);
  assert.deepEqual((await current("TxDb.Imp")).map((p) => [p.version, p.origin]), [["1.0.1", "bioconductor"]]);

  // A real build of the same version then replaces the import, by publish()'s own rule.
  await build("TxDb.Imp", "1.0.1", "data/annotation");
  assert.deepEqual((await current("TxDb.Imp")).map((p) => [p.version, p.origin]), [["1.0.1", "r-universe"]]);
  const third = await importLegacy({ BUCKET: bucket }, sql, "3.25", { fetch: f });
  assert.ok(third.status === "done" && third.imported.length === 0);
});

test("a tarball over one put's limit goes up in parts, hashed on the way; a second fetch with other bytes stores nothing", async () => {
  const big = tgz("SNPlocs.Big", "0.99.24"), swapped = tgz("SNPlocs.Swap", "0.99.24");
  const other = Buffer.from(swapped);
  other[other.length - 1] ^= 1; // same length, other bytes
  offer(["SNPlocs.Big", "0.99.24", big], ["SNPlocs.Swap", "0.99.24", swapped]);
  let fetched = 0;
  site[`${B}/SNPlocs.Swap_0.99.24.tar.gz`] = () => (fetched++ ? other : swapped);
  const sizes = { maxPut: 10, partBytes: 64 };
  assert.ok(big.length > 2 * sizes.partBytes);
  const r = await importLegacy({ BUCKET: bucket }, sql, "3.25", { fetch: f, sizes });
  assert.ok(r.status === "done");
  assert.deepEqual(r.imported, [{ package: "SNPlocs.Big", version: "0.99.24" }]);
  assert.deepEqual(Buffer.from(objects.get(`cas/${sha(big)}`)!.bytes), big);
  const [cas] = await sql`select md5, size_bytes::int as size, source_url from cas_objects where sha256 = ${sha(big)}`;
  assert.deepEqual({ ...cas }, { md5: md5(big), size: big.length, source_url: `${B}/SNPlocs.Big_0.99.24.tar.gz` });
  assert.deepEqual((await current("SNPlocs.Big")).map((p) => [p.version, p.origin]), [["0.99.24", "bioconductor"]]);

  assert.deepEqual(r.failed.map((x) => x.package), ["SNPlocs.Swap"]);
  assert.match(r.failed[0].error, /not the bytes the first one hashed/);
  assert.equal(objects.has(`cas/${sha(swapped)}`), false);
  assert.equal(objects.has(`cas/${sha(other)}`), false);
  assert.deepEqual(await current("SNPlocs.Swap"), []);
});

test("bytes already stored for that package and version are published without a download; any mismatch downloads and verifies", async () => {
  // Same bytes as stored: the md5, package, version and size all match.
  const same = tgz("hgu95av2.db", "3.13.0");
  await keep(same, "hgu95av2.db", "3.13.0");
  // Stored under this md5, but master's file is another size: downloaded, and its md5 fails.
  const resized = tgz("AnnoResized", "1.0.0");
  await keep(resized, "AnnoResized", "1.0.0");
  // Stored at this version, but master's bytes differ (another md5): downloaded and imported.
  const rebuilt = tgz("AnnoRebuilt", "1.0.0");
  await keep(tgz("AnnoRebuilt", "1.0.0", "Date: 2026-01-01\n"), "AnnoRebuilt", "1.0.0");
  offer(["hgu95av2.db", "3.13.0", same], ["AnnoResized", "1.0.0", resized], ["AnnoRebuilt", "1.0.0", rebuilt]);
  site[`${B}/AnnoResized_1.0.0.tar.gz`] = Buffer.concat([resized, Buffer.from("x")]);

  const before = await revision();
  const r = await importLegacy({ BUCKET: bucket }, sql, "3.25", { fetch: f });
  assert.ok(r.status === "done");
  assert.deepEqual(r.imported.map((x) => x.package), ["AnnoRebuilt", "hgu95av2.db"]);
  assert.deepEqual([r.reused, r.downloaded], [1, 1]);
  assert.deepEqual(r.failed.map((x) => x.package), ["AnnoResized"]);
  assert.match(r.failed[0].error, /md5 is/);
  assert.deepEqual([hits[`HEAD ${B}/hgu95av2.db_3.13.0.tar.gz`], hits[`${B}/hgu95av2.db_3.13.0.tar.gz`]], [1, undefined]);
  assert.deepEqual([hits[`HEAD ${B}/AnnoResized_1.0.0.tar.gz`], hits[`${B}/AnnoResized_1.0.0.tar.gz`]], [1, 1]);
  assert.deepEqual([hits[`HEAD ${B}/AnnoRebuilt_1.0.0.tar.gz`], hits[`${B}/AnnoRebuilt_1.0.0.tar.gz`]], [undefined, 2]);
  assert.deepEqual(await current("hgu95av2.db"), [{ version: "3.13.0", origin: "bioconductor", repo: "data/annotation", src_sha256: sha(same) }]);
  assert.deepEqual((await current("AnnoRebuilt")).map((p) => p.src_sha256), [sha(rebuilt)]);
  assert.deepEqual(await current("AnnoResized"), []);
  assert.equal(await revision(), before + 2);
});
