import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { archiveRecords, decodeViews } from "./archive.ts";
import { connect } from "./db.ts";
import app from "./index.ts";
import { PublishRefused, publish, putCasObject, putPackageVersion, setBiocVersions } from "./store.ts";
import { testDb } from "./testdb.ts";
import { testBucket } from "./testr2.ts";

const db = await testDb();
const sql = connect({ HYPERDRIVE: { connectionString: db.url } });
const realFetch = globalThis.fetch;
after(async () => {
  globalThis.fetch = realFetch;
  await sql.end();
  await db.close();
});
await setBiocVersions(sql, `release_version: "3.24"\ndevel_version: "3.25"\nr_ver_for_bioc_ver:
  "1.8": "2.3"\n  "2.5": "2.10"\n  "3.5": "3.4"\n  "3.22": "4.5"\n  "3.23": "4.6"\n  "3.24": "4.6"\n  "3.25": "4.7"\n`);

// Records as bioconductor.org's VIEWS files have them, some fields left out.
const ACGH_18 = `Package: aCGH
Version: 1.6.0
Depends: R (>= 1.8.0), cluster, survival, multtest, sma
Title: Classes and functions for Array Comparative Genomic
        Hybridization data.
source.ver: src/contrib/aCGH_1.6.0.tar.gz
`;
const GLAD_18 = `Package: GLAD
Version: 1.6.0
Author: Philippe Hupé
Maintainer: Philippe Hupé <glad@curie.fr>
`;
const ACGH_322 = `Package: aCGH
Version: 1.88.0
Depends: R (>= 2.10), cluster, survival, multtest
Imports: Biobase, grDevices, graphics, methods, stats, splines, utils
mac.binary.big-sur-arm64.ver:
        bin/macosx/big-sur-arm64/contrib/4.5/aCGH_1.88.0.tgz
`;
const latin1 = (s: string) => new Uint8Array(Buffer.from(s, "latin1"));
const utf8 = (s: string) => new TextEncoder().encode(s);

// bioconductor.org, as a map from "{version}/{repo}" to its VIEWS; anything else is a 404.
const site: Record<string, Uint8Array> = {};
globalThis.fetch = (async (u: string) => {
  const b = site[/^https:\/\/bioconductor\.org\/packages\/(.+)\/VIEWS$/.exec(u)?.[1] ?? ""];
  return b ? new Response(b as Uint8Array<ArrayBuffer>) : new Response("<html>", { status: 404 });
}) as typeof fetch;

const { bucket, objects } = testBucket();
const env = { HYPERDRIVE: { connectionString: db.url }, MAINT_KEY: "k", BUCKET: bucket };
const call = async (bioc_version: string, repo: string) => {
  const r = await app.request(`/admin/import-archive?bioc_version=${bioc_version}&repo=${repo}`,
    { method: "POST", headers: { "x-maint-key": "k" } }, env);
  return { http: r.status, ...(await r.json() as Record<string, unknown>) } as Record<string, unknown>;
};
// xmin moves when a row is rewritten, even to the same values.
const state = async () => JSON.stringify([
  await sql`select xmin::text, * from archive_views order by bioc_version, repo`,
  await sql`select xmin::text, * from archive_packages order by bioc_version, package, repo, version`,
]);
const description = async (v: string, pkg: string) => (await sql`select description from archive_packages
  where bioc_version = ${v} and package = ${pkg}`)[0].description;

test("decodeViews: UTF-8, or Latin-1 when it is not", () => {
  assert.match(decodeViews(latin1(GLAD_18)), /^Author: Philippe Hupé$/m);
  assert.match(decodeViews(utf8(GLAD_18)), /^Author: Philippe Hupé$/m);
});

test("archiveRecords refuses a file it cannot take whole", () => {
  assert.throws(() => archiveRecords(utf8("<html><body>\n")), /no records/);
  assert.throws(() => archiveRecords(utf8(`${ACGH_18}\nPackage: x\n`)), /record 2 has no Package or no Version/);
  assert.throws(() => archiveRecords(utf8(`${ACGH_18}\n${ACGH_18}`)), /aCGH 1\.6\.0 is listed twice/);
});

test("a release's metadata round-trips, and its VIEWS is kept as fetched", async () => {
  site["1.8/bioc"] = latin1(`${ACGH_18}\n${GLAD_18}`);
  site["3.22/bioc"] = utf8(ACGH_322);
  const sha256 = createHash("sha256").update(site["1.8/bioc"]).digest("hex");
  assert.deepEqual(await call("1.8", "bioc"),
    { http: 200, bioc_version: "1.8", repo: "bioc", status: "imported", records: 2, sha256, repeated: [] });
  assert.deepEqual(objects.get(`cas/${sha256}`)!.bytes, site["1.8/bioc"]);
  await call("3.22", "bioc");
  assert.deepEqual(await description("1.8", "aCGH"), {
    Package: "aCGH", Version: "1.6.0", Depends: "R (>= 1.8.0), cluster, survival, multtest, sma",
    Title: "Classes and functions for Array Comparative Genomic Hybridization data.",
    "source.ver": "src/contrib/aCGH_1.6.0.tar.gz",
  });
  assert.equal((await description("1.8", "GLAD")).Maintainer, "Philippe Hupé <glad@curie.fr>");
  const late = await description("3.22", "aCGH");
  assert.equal(late.Imports, "Biobase, grDevices, graphics, methods, stats, splines, utils");
  assert.equal(late["mac.binary.big-sur-arm64.ver"], "bin/macosx/big-sur-arm64/contrib/4.5/aCGH_1.88.0.tgz");
});

test("the same bytes again change nothing; other bytes, or none, are refused", async () => {
  const before = await state(), was = site["1.8/bioc"];
  const again = await call("1.8", "bioc");
  assert.deepEqual([again.http, again.status, again.records], [200, "unchanged", 2]);
  site["1.8/bioc"] = utf8(ACGH_18);
  assert.equal((await call("1.8", "bioc")).http, 409);
  delete site["1.8/bioc"];
  assert.equal((await call("1.8", "bioc")).http, 409);
  site["1.8/bioc"] = was;
  assert.equal(await state(), before);
});

test("a package listed twice keeps every record and is reported", async () => {
  // 2.5: GenomicFeatures in two repositories. 3.5: greengenes13.5MgDb at two versions in one file.
  site["2.5/bioc"] = utf8("Package: GenomicFeatures\nVersion: 0.2.0\n");
  site["2.5/data/experiment"] = utf8("Package: GenomicFeatures\nVersion: 0.0.9\n");
  site["3.5/data/annotation"] = utf8("Package: greengenes13.5MgDb\nVersion: 0.99.0\nsource.ver: src/contrib/greengenes13.5MgDb_1.0.0.tar.gz\n\nPackage: greengenes13.5MgDb\nVersion: 1.0.0\n");
  assert.deepEqual((await call("2.5", "bioc")).repeated, []);
  assert.deepEqual((await call("2.5", "data/experiment")).repeated, [{ package: "GenomicFeatures",
    listings: [{ repo: "bioc", version: "0.2.0" }, { repo: "data/experiment", version: "0.0.9" }] }]);
  const r = await call("3.5", "data/annotation");
  assert.equal(r.records, 2);
  assert.deepEqual(r.repeated, [{ package: "greengenes13.5MgDb",
    listings: [{ repo: "data/annotation", version: "0.99.0" }, { repo: "data/annotation", version: "1.0.0" }] }]);
});

test("a repository without VIEWS is recorded as absent, and imported if one appears", async () => {
  assert.deepEqual(await call("3.22", "books"), { http: 200, bioc_version: "3.22", repo: "books", status: "absent" });
  assert.equal((await call("3.22", "books")).status, "absent");
  const [row] = await sql`select sha256 from archive_views where bioc_version = '3.22' and repo = 'books'`;
  assert.equal(row.sha256, null);
  site["3.22/books"] = utf8("Package: OSCA\nVersion: 1.0.0\n");
  assert.equal((await call("3.22", "books")).status, "imported");
});

test("only archived releases, and known repositories, are imported", async () => {
  for (const [v, r] of [["3.23", "bioc"], ["release", "bioc"], ["9.9", "bioc"], ["", "bioc"], ["3.22", "nope"], ["3.22", ""]])
    assert.equal((await call(v, r)).http, 400, `${v} ${r}`);
});

test("publish() refuses an archived release and leaves no trace of it", async () => {
  const src_sha256 = "a".repeat(64);
  await putCasObject(sql, { sha256: src_sha256, md5: null, size_bytes: 1, source_url: null });
  await putPackageVersion(sql, { src_sha256, package: "aCGH", version: "1.99.0", description: { Package: "aCGH", Version: "1.99.0" } });
  const p = { repo: "bioc", src_sha256, origin: "r-universe" as const, archs: ["linux"] };
  for (const bioc_version of ["1.8", "3.22"])
    await assert.rejects(publish(sql, { ...p, bioc_version }), PublishRefused);
  assert.equal((await publish(sql, { ...p, bioc_version: "3.23" })).changed, true);
  assert.deepEqual([...await sql`select distinct bioc_version from publications`], [{ bioc_version: "3.23" }]);
  assert.deepEqual([...await sql`select distinct bioc_version from version_revisions`], [{ bioc_version: "3.23" }]);
});

test("release_packages: archived and live releases in one shape, listed told from having a source", async () => {
  // 3.5 as imported above, with BGmix as removed packages are: still in VIEWS, without a source.ver.
  site["3.5/bioc"] = utf8("Package: BGmix\nVersion: 1.62.0\nPackageStatus: Deprecated\n\nPackage: aCGH\nVersion: 1.54.0\nsource.ver: src/contrib/aCGH_1.54.0.tar.gz\nMD5sum: abc\n");
  await call("3.5", "bioc");
  const rows = await sql`select bioc_version, package, version, origin, has_source, md5 from release_packages
    where bioc_version in ('3.5', '3.23') order by string_to_array(bioc_version, '.')::int[], package collate "C", version`;
  assert.deepEqual(rows.map((r) => Object.values(r)), [
    ["3.5", "BGmix", "1.62.0", "archive", false, null],
    ["3.5", "aCGH", "1.54.0", "archive", true, "abc"],
    ["3.5", "greengenes13.5MgDb", "0.99.0", "archive", false, null],
    ["3.5", "greengenes13.5MgDb", "1.0.0", "archive", true, null],
    ["3.23", "aCGH", "1.99.0", "r-universe", true, null],
  ]);
});
