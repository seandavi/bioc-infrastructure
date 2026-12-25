import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { resolveFile } from "./filestore.ts";
import { materialize, materializeVersions } from "./materialize.ts";
import { addBinaries, publish, putCasObject, putPackageVersion, recordBinaryChecks, setBiocVersions } from "./store.ts";
import { testBucket } from "./testr2.ts";
import { testDb } from "./testdb.ts";

const db = await testDb();
const sql = db.sql;
after(() => db.close());

const hex = (s: string, n = 64) => createHash("sha256").update(s).digest("hex").slice(0, n);
async function source(pkg: string, version: string) {
  const sha = hex(`${pkg}_${version}`);
  await putCasObject(sql, { sha256: sha, md5: hex(sha, 32), size_bytes: 1000 });
  await putPackageVersion(sql, {
    src_sha256: sha, package: pkg, version,
    description: { Package: pkg, Version: version, License: "MIT", NeedsCompilation: "no" },
  });
  return sha;
}
const blob = async (name: string) => {
  const sha = hex(name);
  await putCasObject(sql, { sha256: sha, size_bytes: 10, md5: hex(name, 32) });
  return sha;
};
const pub = (src_sha256: string, binaries: { os: string; r_minor: string; arch?: string; filename: string; sha256: string }[] = []) =>
  publish(sql, { bioc_version: "3.24", repo: "bioc", src_sha256, origin: "r-universe", archs: ["linux"], binaries });
const text = async (b: R2Bucket, key: string) => (await b.get(key))!.text();
const P = "packages/3.24/bioc/";

test("materialize writes every index, only what changed, and empties a binary directory that lost its files", async () => {
  const { bucket } = testBucket();
  const v1 = await source("limma", "3.60.0");
  await pub(v1, [
    { os: "win", r_minor: "4.6", filename: "limma_3.60.0.zip", sha256: await blob("w") },
    { os: "mac", r_minor: "4.6.1", filename: "limma_3.60.0.tgz", sha256: await blob("m") }, // arch-less
  ]);
  await pub(await source("edgeR", "4.0.0"));

  const keys = await materialize(bucket, sql, "3.24", "bioc");
  const dirs = ["src/contrib", "bin/windows/contrib/4.6", "bin/macosx/sonoma-arm64/contrib/4.6", "bin/macosx/big-sur-x86_64/contrib/4.6"];
  assert.deepEqual(keys, [...dirs.flatMap((d) => ["PACKAGES", "PACKAGES.gz", "PACKAGES.rds"].map((f) => `${P}${d}/${f}`)),
    `${P}VIEWS`, `${P}checks.json`, `${P}index.json`].sort());

  const src = await text(bucket, `${P}src/contrib/PACKAGES`);
  assert.match(src, new RegExp(`Package: limma\\nVersion: 3.60.0\\n[^]*MD5sum: ${hex(v1, 32)}\\n`));
  assert.match(src, /Package: edgeR/);
  assert.deepEqual(gunzipSync(Buffer.from(await (await bucket.get(`${P}src/contrib/PACKAGES.gz`))!.arrayBuffer())).toString(), src);
  for (const d of dirs.slice(1)) {
    const t = await text(bucket, `${P}${d}/PACKAGES`);
    assert.match(t, /Package: limma/);
    assert.doesNotMatch(t, /edgeR/);
  }
  assert.equal((await bucket.head(`${P}src/contrib/PACKAGES.rds`))!.httpMetadata!.contentType, "application/octet-stream");
  assert.equal((await bucket.head(`${P}VIEWS`))!.httpMetadata!.contentType, "text/plain; charset=utf-8");
  assert.equal(Object.keys(JSON.parse(await text(bucket, `${P}index.json`))).join(), "edgeR,limma");

  assert.deepEqual(await materialize(bucket, sql, "3.24", "bioc"), [], "nothing changed, nothing written");

  // A new limma changes the source index and the binary-less directories' content, nothing for edgeR alone.
  await pub(await source("limma", "3.61.0"));
  const after = await materialize(bucket, sql, "3.24", "bioc");
  assert.ok(after.includes(`${P}src/contrib/PACKAGES`) && after.includes(`${P}index.json`));
  assert.ok(after.includes(`${P}bin/windows/contrib/4.6/PACKAGES`), "the binary is gone, so the directory is emptied");
  assert.equal(await text(bucket, `${P}bin/windows/contrib/4.6/PACKAGES`), "");
  assert.deepEqual(await materialize(bucket, sql, "3.24", "bioc"), []);
});

test("an arm64 binary is only in the arm64 directory", async () => {
  const { bucket } = testBucket();
  const sha = await source("Rsamtools", "2.0.0");
  await pub(sha, [{ os: "mac", r_minor: "4.6", arch: "arm64", filename: "Rsamtools_2.0.0.tgz", sha256: await blob("rs") }]);
  await materialize(bucket, sql, "3.24", "bioc");
  assert.match(await text(bucket, `${P}bin/macosx/sonoma-arm64/contrib/4.6/PACKAGES`), /Package: Rsamtools/);
  assert.equal(await bucket.head(`${P}bin/macosx/big-sur-x86_64/contrib/4.6/PACKAGES`), null);
});

test("materializeVersions writes versions.json once", async () => {
  const { bucket } = testBucket();
  await setBiocVersions(sql, `release_version: "3.24"\ndevel_version: "3.25"\nr_ver_for_bioc_ver:\n  "3.24": "4.6"\n  "3.25": "4.6"\n`);
  assert.deepEqual(await materializeVersions(bucket, sql), ["packages/versions.json"]);
  assert.deepEqual(JSON.parse(await text(bucket, "packages/versions.json")), {
    release: "3.24", devel: "3.25",
    // Without r_universe_* keys in config.yaml, the release and devel versions are the ones built.
    versions: {
      "3.24": { r_minor: "4.6", role: "release", universe: "bioc-release" },
      "3.25": { r_minor: "4.6", role: "devel", universe: "bioc" },
    },
  });
  assert.deepEqual(await materializeVersions(bucket, sql), []);
});

const haveR = spawnSync("Rscript", ["--version"]).error === undefined;
test("available.packages reads the materialized src/contrib", { skip: haveR ? false : "Rscript is not on PATH; R check skipped" }, async () => {
  const { bucket } = testBucket();
  await materialize(bucket, sql, "3.24", "bioc");
  const dir = mkdtempSync(join(tmpdir(), "mat-"));
  try {
    mkdirSync(join(dir, "contrib"));
    for (const f of ["PACKAGES", "PACKAGES.gz", "PACKAGES.rds"])
      writeFileSync(join(dir, "contrib", f), Buffer.from(await (await bucket.get(`${P}src/contrib/${f}`))!.arrayBuffer()));
    execFileSync("Rscript", ["-e", `ap <- available.packages(contriburl = "file://${dir}/contrib", type = "source", filters = list())
      stopifnot(ap["limma","Version"] == "3.61.0", ap["edgeR","Version"] == "4.0.0", ap["Rsamtools","Version"] == "2.0.0")`],
      { encoding: "utf8" });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("pointers, then index.json, are written first; odd binaries and keys do not stop the rest; a stray PACKAGES.rds is emptied", async () => {
  const { bucket, objects } = testBucket();
  const order: string[] = [];
  const watched = { ...bucket, list: bucket.list.bind(bucket), head: bucket.head.bind(bucket),
    put: (k: string, ...a: unknown[]) => (order.push(k), (bucket.put as Function)(k, ...a)) } as unknown as R2Bucket;
  await db.sql`update publications set superseded_at = now() where bioc_version = '3.24' and repo = 'bioc'`;
  await pub(await source("noR", "1.0"), [{ os: "win", r_minor: "", filename: "noR_1.0.zip", sha256: await blob("noR") }]);
  // Left by hand or by an older layout, and by a run that died after PACKAGES.rds.
  await bucket.put(`${P}bin/windows/contrib/4.6/extra/PACKAGES`, "x");
  await bucket.put(`${P}bin/macosx/big-sur-x86_64/contrib/4.5/PACKAGES.rds`, "stale");
  const keys = await materialize(watched, sql, "3.24", "bioc");
  const first = order.findIndex((k) => k.startsWith("packages/"));
  assert.equal(order[first], `${P}index.json`);
  assert.ok(first > 0 && order.slice(first).every((k) => k.startsWith("packages/")), "every pointer before any index file");
  assert.ok(keys.includes(`${P}src/contrib/PACKAGES`));
  assert.equal(new TextDecoder().decode(objects.get(`${P}bin/windows/contrib/4.6/extra/PACKAGES`)!.bytes), "x", "left alone");
  assert.ok(keys.includes(`${P}bin/macosx/big-sur-x86_64/contrib/4.5/PACKAGES`));
  assert.notEqual(new TextDecoder().decode(objects.get(`${P}bin/macosx/big-sur-x86_64/contrib/4.5/PACKAGES.rds`)!.bytes), "stale");
  assert.ok(!keys.some((k) => k.includes("contrib//") || k.endsWith("contrib/PACKAGES") && k.includes("bin/")));
});

test("each repository's files list exactly the packages with that repo, and follow a move", async () => {
  const { bucket } = testBucket();
  const at = (repo: string) => ({ bioc_version: "3.25", repo, origin: "r-universe" as const, archs: ["linux"] });
  const exp = await source("expPkg", "1.0.0");
  await publish(sql, { ...at("bioc"), src_sha256: await source("swPkg", "1.0.0") });
  await publish(sql, { ...at("bioc"), src_sha256: exp });
  await publish(sql, { ...at("workflows"), src_sha256: await source("wfPkg", "1.0.0") });
  const names = async (repo: string) => {
    await materialize(bucket, sql, "3.25", repo);
    const src = await text(bucket, `packages/3.25/${repo}/src/contrib/PACKAGES`);
    return [...src.matchAll(/^Package: (.+)$/gm)].map((m) => m[1]).sort();
  };
  assert.deepEqual(await names("bioc"), ["expPkg", "swPkg"]);
  assert.deepEqual(await names("workflows"), ["wfPkg"]);
  assert.deepEqual(await names("data/experiment"), []);
  // Classified anew: it leaves bioc's files and enters data/experiment's.
  await publish(sql, { ...at("data/experiment"), src_sha256: exp });
  assert.deepEqual(await names("bioc"), ["swPkg"]);
  assert.deepEqual(await names("data/experiment"), ["expPkg"]);
  assert.deepEqual(Object.keys(JSON.parse(await text(bucket, "packages/3.25/data/experiment/index.json"))), ["expPkg"]);
});

test("Linux binaries: a repository per distro, R arch and R minor; pure R in both arches, compiled once it loads", async () => {
  const { bucket } = testBucket();
  const at = { bioc_version: "3.26", repo: "bioc", origin: "r-universe" as const, archs: ["linux"] };
  const lx = async (name: string, arch: string, check = "OK") =>
    ({ os: "linux", r_minor: "4.7", arch, distro: "resolute", filename: `${name}_1.0.0.tar.gz`, sha256: await blob(`lx-${name}-${arch}`), check });
  const compiled = await source("cmp", "1.0.0");
  await db.sql`update package_versions set description = description || '{"NeedsCompilation": "yes"}' where src_sha256 = ${compiled}`;
  await publish(sql, { ...at, src_sha256: compiled, binaries: [await lx("cmp", "x86_64"), await lx("cmp", "arm64")] });
  await publish(sql, { ...at, src_sha256: await source("pure", "1.0.0"), binaries: [await lx("pure", "")] });
  await publish(sql, { ...at, src_sha256: await source("bad", "1.0.0"), binaries: [await lx("bad", "", "ERROR")] });

  const L = "packages/3.26/bioc/bin/linux/";
  const keys = await materialize(bucket, sql, "3.26", "bioc");
  for (const d of ["resolute-x86_64/4.7", "resolute-aarch64/4.7"])
    for (const f of ["PACKAGES", "PACKAGES.gz", "PACKAGES.rds"]) assert.ok(keys.includes(`${L}${d}/src/contrib/${f}`), `${d}/${f}`);
  const names = async (d: string) => [...(await text(bucket, `${L}${d}/src/contrib/PACKAGES`)).matchAll(/^Package: (.+)$/gm)].map((m) => m[1]);
  assert.deepEqual(await names("resolute-x86_64/4.7"), ["pure"], "compiled waits for its load check; ERROR is never listed");
  assert.deepEqual(await names("resolute-aarch64/4.7"), ["pure"]);
  assert.match(await text(bucket, `${L}resolute-x86_64/4.7/src/contrib/PACKAGES`), /File: pure_1.0.0.tar.gz/);

  const IMG = `bioconductor/bioconductor_docker@sha256:${"3".repeat(64)}`;
  await recordBinaryChecks(sql, IMG, "devel", "x86_64", [{ sha256: hex("lx-cmp-x86_64"), ok: true, detail: null }]);
  await materialize(bucket, sql, "3.26", "bioc");
  assert.deepEqual(await names("resolute-x86_64/4.7"), ["cmp", "pure"]);
  assert.deepEqual(await names("resolute-aarch64/4.7"), ["pure"], "loaded on x86_64 says nothing of arm64");
});

test("pointers: every served file, Archive under the package's home repository, following a move", async () => {
  const { bucket } = testBucket();
  const at = (repo: string) => ({ bioc_version: "3.27", repo, origin: "r-universe" as const, archs: ["linux"] });
  await publish(sql, { ...at("bioc"), src_sha256: await source("mv", "1.0") });
  await publish(sql, { ...at("bioc"), src_sha256: await source("mv", "1.1"),
    binaries: [{ os: "win", r_minor: "4.7", filename: "mv_1.1.zip", sha256: await blob("mv-win") }] });
  await materialize(bucket, sql, "3.27", "bioc");
  const has = async (path: string) => (await resolveFile(bucket, `3.27/${path}`))?.sha256 ?? null;
  assert.equal(await has("bioc/src/contrib/mv_1.1.tar.gz"), hex("mv_1.1"));
  assert.equal(await has("bioc/bin/windows/contrib/4.7/mv_1.1.zip"), hex("mv-win"));
  assert.equal(await has("bioc/src/contrib/Archive/mv/mv_1.0.tar.gz"), hex("mv_1.0"));
  assert.equal((await resolveFile(bucket, "3.27/bioc/src/contrib/mv_1.1.tar.gz"))!.size, 1000);

  // A new version in workflows: its archive moves with it, and bioc's pointers go.
  await publish(sql, { ...at("workflows"), src_sha256: await source("mv", "1.2") });
  await materialize(bucket, sql, "3.27", "bioc");
  await materialize(bucket, sql, "3.27", "workflows");
  for (const p of ["bioc/src/contrib/mv_1.1.tar.gz", "bioc/bin/windows/contrib/4.7/mv_1.1.zip", "bioc/src/contrib/Archive/mv/mv_1.0.tar.gz"])
    assert.equal(await has(p), null, p);
  assert.equal(await has("workflows/src/contrib/mv_1.2.tar.gz"), hex("mv_1.2"));
  assert.equal(await has("workflows/src/contrib/Archive/mv/mv_1.0.tar.gz"), hex("mv_1.0"));
  assert.equal(await has("workflows/src/contrib/Archive/mv/mv_1.1.tar.gz"), hex("mv_1.1"));
  const [s] = await sql`select pending from pointer_sync where bioc_version = '3.27' and repo = 'workflows'`;
  assert.equal(s.pending, 0);
});

test("a platform whose build failed lags: its last passing binary is served at its own version until one passes", async () => {
  const { bucket } = testBucket();
  // A version of its own, on R 4.8, so no other test's rows or roles are touched.
  await sql`insert into bioc_versions (bioc_version, r_minor) values ('3.31', '4.8') on conflict do nothing`;
  const at = { bioc_version: "3.31", repo: "bioc", origin: "r-universe" as const, archs: ["linux"] };
  const d = "packages/3.31/bioc/", has = async (path: string) => (await resolveFile(bucket, `3.31/bioc/${path}`))?.sha256 ?? null;
  await publish(sql, { ...at, src_sha256: await source("lag", "1.0.0"), binaries: [
    { os: "win", r_minor: "4.8", filename: "lag_1.0.0.zip", sha256: await blob("lag-win-1") },
    { os: "win", r_minor: "4.7", filename: "lag_1.0.0.zip", sha256: await blob("lag-win-1-r47") },
    { os: "mac", r_minor: "4.8", filename: "lag_1.0.0.tgz", sha256: await blob("lag-mac-1") }] });
  // 1.0.1: the source and macOS passed, Windows did not.
  const { publication_id } = await publish(sql, { ...at, src_sha256: await source("lag", "1.0.1"), binaries: [
    { os: "mac", r_minor: "4.8", filename: "lag_1.0.1.tgz", sha256: await blob("lag-mac-2") }] });
  await materialize(bucket, sql, "3.31", "bioc");
  assert.match(await text(bucket, `${d}src/contrib/PACKAGES`), /Package: lag\nVersion: 1\.0\.1\n/, "the source is the newest");
  assert.match(await text(bucket, `${d}bin/macosx/big-sur-x86_64/contrib/4.8/PACKAGES`), /Version: 1\.0\.1\n[^]*File: lag_1\.0\.1\.tgz/);
  assert.match(await text(bucket, `${d}bin/windows/contrib/4.8/PACKAGES`), /Package: lag\nVersion: 1\.0\.0\n[^]*File: lag_1\.0\.0\.zip/,
    "Windows lags at the version that last passed");
  assert.equal(await has("bin/windows/contrib/4.8/lag_1.0.0.zip"), hex("lag-win-1"));
  assert.equal(await bucket.get(`${d}bin/windows/contrib/4.7/PACKAGES`), null, "another R line's binary does not lag");

  // Windows passes at 1.0.1: the lag ends, and the old binary is no longer served.
  await addBinaries(sql, publication_id, [{ os: "win", r_minor: "4.8", filename: "lag_1.0.1.zip", sha256: await blob("lag-win-2") }], ["win"]);
  await materialize(bucket, sql, "3.31", "bioc");
  assert.match(await text(bucket, `${d}bin/windows/contrib/4.8/PACKAGES`), /Package: lag\nVersion: 1\.0\.1\n[^]*File: lag_1\.0\.1\.zip/);
  assert.equal(await has("bin/windows/contrib/4.8/lag_1.0.1.zip"), hex("lag-win-2"));
  assert.equal(await has("bin/windows/contrib/4.8/lag_1.0.0.zip"), null);
});

test("a rewrite that stops between its steps leaves no index naming a file without a pointer, and says what is pending", async () => {
  const { bucket, objects } = testBucket();
  const at = { bioc_version: "3.28", repo: "bioc", origin: "r-universe" as const, archs: ["linux"] };
  const win = async (v: string) => [{ os: "win", r_minor: "4.8", filename: `stop_${v}.zip`, sha256: await blob(`stop-win-${v}`) }];
  await publish(sql, { ...at, src_sha256: await source("stop", "1.0"), binaries: await win("1.0") });
  await materialize(bucket, sql, "3.28", "bioc");
  await publish(sql, { ...at, src_sha256: await source("stop", "1.1"), binaries: await win("1.1") });

  const dirs = [["src/contrib", "tar.gz"], ["bin/windows/contrib/4.8", "zip"]];
  const pointers = (v: string) => dirs.map(([dir, ext]) => objects.has(`pkg/3.28/bioc/${dir}/stop_${v}.${ext}`));
  const listed = () => dirs.map(([dir]) =>
    /^Version: (.+)$/m.exec(new TextDecoder().decode(objects.get(`packages/3.28/bioc/${dir}/PACKAGES`)!.bytes))![1]);
  const pending = async () => (await sql`select pending from pointer_sync where bioc_version = '3.28' and repo = 'bioc'`)[0].pending;
  // Fails the change to the key that ends in `stop`, and looks at the bucket after every other one.
  const watched = (stop: string | null) => {
    const change = (f: Function) => async (keys: string | string[], ...a: unknown[]) => {
      if (stop && [keys].flat().some((k) => k.endsWith(stop))) throw new Error(`stopped at ${stop}`);
      const r = await f(keys, ...a);
      listed().forEach((v, d) => assert.ok(pointers(v)[d], `${dirs[d][0]}/PACKAGES names ${v}, which has no pointer, after ${keys}`));
      return r;
    };
    return { ...bucket, put: change(bucket.put), delete: change(bucket.delete) } as unknown as R2Bucket;
  };

  // Before the indexes, after PACKAGES, and at the removal: both versions' files are there.
  for (const [stop, version] of [["index.json", "1.0"], ["VIEWS", "1.1"], ["src/contrib/stop_1.0.tar.gz", "1.1"]]) {
    await assert.rejects(materialize(watched(stop), sql, "3.28", "bioc"), /stopped at/);
    assert.deepEqual(listed(), [version, version], stop);
    assert.deepEqual([...pointers("1.0"), ...pointers("1.1")], [true, true, true, true], stop);
    assert.equal(await pending(), 2, `${stop}: the two stale pointers are still to go`);
  }
  await materialize(watched(null), sql, "3.28", "bioc");
  assert.deepEqual([...pointers("1.0"), ...pointers("1.1")], [false, false, true, true]);
  assert.equal(await pending(), 0);
});

test("a budget too small for the new pointers removes none; the next rewrites finish", async () => {
  const { bucket } = testBucket();
  const at = { bioc_version: "3.29", repo: "bioc", origin: "r-universe" as const, archs: ["linux"] };
  await publish(sql, { ...at, src_sha256: await source("few", "1.0") });
  await materialize(bucket, sql, "3.29", "bioc");
  await publish(sql, { ...at, src_sha256: await source("few", "1.1") });
  const has = async (path: string) => !!await resolveFile(bucket, `3.29/bioc/src/contrib/${path}`);
  const rewrite = async (pointers: number) => {
    await materialize(bucket, sql, "3.29", "bioc", { pointers });
    return (await sql`select pending from pointer_sync where bioc_version = '3.29' and repo = 'bioc'`)[0].pending;
  };
  // Two to write (few_1.1 and few_1.0 in Archive/), one to remove.
  assert.equal(await rewrite(1), 2);
  assert.ok(await has("few_1.0.tar.gz"));
  assert.equal(await rewrite(1), 1);
  assert.ok(await has("few_1.0.tar.gz") && await has("few_1.1.tar.gz") && await has("Archive/few/few_1.0.tar.gz"));
  assert.equal(await rewrite(1), 0);
  assert.ok(!await has("few_1.0.tar.gz"));
});
