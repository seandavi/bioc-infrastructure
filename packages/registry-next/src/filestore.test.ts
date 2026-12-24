import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { publishChanged, publishFile, resolveFile, unpublishFile, unpublishStale } from "./filestore.ts";
import type { PackageFile } from "./filestore.ts";
import { packageFiles } from "./materialize.ts";
import type { ArchivedSource, RepoRow } from "./store.ts";
import { testBucket } from "./testr2.ts";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const f = (s: string, origin = "r-universe"): PackageFile => ({ sha256: sha(s), size: s.length, origin, immutable: origin !== "bioconductor" });

// Both halves of a rewrite's pointer changes, with no index between them: the changes left undone.
async function sync(bucket: R2Bucket, prefix: string, files: Map<string, PackageFile>, budget: { pointers: number }) {
  const { left, stale } = await publishChanged(bucket, prefix, files, budget);
  return left + await unpublishStale(bucket, stale, budget);
}

test("publishFile, resolveFile and unpublishFile", async () => {
  const { bucket, objects } = testBucket();
  const path = "3.24/bioc/src/contrib/limma_3.61.0.tar.gz";
  assert.equal(await resolveFile(bucket, path), null);
  await publishFile(bucket, path, f("limma"));
  assert.deepEqual(await resolveFile(bucket, path), f("limma"));
  assert.equal(objects.get(`pkg/${path}`)!.bytes.length, 0, "a pointer has no body");
  await publishFile(bucket, "3.24/bioc/src/contrib/seed_1.0.tar.gz", f("seed", "bioconductor"));
  assert.equal((await resolveFile(bucket, "3.24/bioc/src/contrib/seed_1.0.tar.gz"))!.immutable, false);
  await unpublishFile(bucket, [path]);
  assert.equal(await resolveFile(bucket, path), null);
  // Not a pointer: no file.
  await bucket.put("pkg/3.24/bioc/src/contrib/x_1.0.tar.gz", "", { customMetadata: { sha256: "nothex", size: "1" } });
  assert.equal(await resolveFile(bucket, "3.24/bioc/src/contrib/x_1.0.tar.gz"), null);
});

test("publishChanged, then unpublishStale: what is new or changed, then the rest, within a shared budget", async () => {
  const { bucket } = testBucket();
  const puts: string[] = [];
  const watched = { ...bucket, put: (k: string, ...a: unknown[]) => (puts.push(k), (bucket.put as Function)(k, ...a)) } as unknown as R2Bucket;
  const files = new Map([["3.24/bioc/src/contrib/a_1.tar.gz", f("a")], ["3.24/bioc/src/contrib/b_1.tar.gz", f("b")],
    ["3.24/bioc/src/contrib/c_1.tar.gz", f("c")]]);
  // A neighbor that shares the prefix's start is not under it.
  await publishFile(bucket, "3.24/biocother/src/contrib/z_1.tar.gz", f("z"));

  const budget = { pointers: 2 };
  assert.equal(await sync(watched, "3.24/bioc/", files, budget), 1, "one left for lack of budget");
  assert.equal(budget.pointers, 0);
  assert.equal(await sync(watched, "3.24/bioc/", files, budget), 1, "an empty budget writes nothing");
  assert.equal(await sync(watched, "3.24/bioc/", files, { pointers: 10 }), 0);
  assert.equal(puts.length, 3);
  assert.equal(await sync(watched, "3.24/bioc/", files, { pointers: 10 }), 0);
  assert.equal(puts.length, 3, "unchanged pointers are not written again");

  // b changes bytes, c goes: b's write first, and c's removal only by unpublishStale().
  files.set("3.24/bioc/src/contrib/b_1.tar.gz", f("b2"));
  files.delete("3.24/bioc/src/contrib/c_1.tar.gz");
  const one = { pointers: 1 };
  assert.deepEqual(await publishChanged(watched, "3.24/bioc/", new Map([...files, ["3.24/bioc/src/contrib/d_1.tar.gz", f("d")]]), one),
    { left: 1, stale: ["3.24/bioc/src/contrib/c_1.tar.gz"] });
  assert.equal(await unpublishStale(watched, ["3.24/bioc/src/contrib/c_1.tar.gz"], one), 1, "nothing goes while a new pointer waits");
  assert.ok(await resolveFile(bucket, "3.24/bioc/src/contrib/c_1.tar.gz"));
  const left = { pointers: 10 };
  assert.equal(await sync(watched, "3.24/bioc/", files, left), 0);
  assert.equal(left.pointers, 9);
  assert.deepEqual((await resolveFile(bucket, "3.24/bioc/src/contrib/b_1.tar.gz"))!.sha256, sha("b2"));
  assert.equal(await resolveFile(bucket, "3.24/bioc/src/contrib/c_1.tar.gz"), null);
  assert.ok(await resolveFile(bucket, "3.24/biocother/src/contrib/z_1.tar.gz"), "left alone");
});

test("publishChanged reads every page of a long listing", async () => {
  const { bucket } = testBucket();
  const files = new Map(Array.from({ length: 2500 }, (_, i): [string, PackageFile] => [`3.24/bioc/src/contrib/p${i}_1.tar.gz`, f(`p${i}`)]));
  assert.equal(await sync(bucket, "3.24/bioc/", files, { pointers: 5000 }), 0);
  const budget = { pointers: 5000 };
  assert.equal(await sync(bucket, "3.24/bioc/", files, budget), 0);
  assert.equal(budget.pointers, 5000, "all 2500 seen as current");
});

// The key contract (bucket-keys in the docs site, "Package-file pointers"): the pointers these
// publications produce, by the rules here. The edge Worker's tests read a copy of this fixture.
// A change to it is a contract change: update the docs, the edge copy and its reader together.
const row = (pkg: string, version: string, origin: "r-universe" | "bioconductor", binaries: Partial<RepoRow["binaries"][0]>[]) => ({
  package: pkg, version, origin, repo: "bioc",
  description: { Package: pkg, Version: version, License: "MIT" },
  source: { filename: `${pkg}_${version}.tar.gz`, sha256: sha(`${pkg} source`), md5: null, size_bytes: `${pkg} source`.length },
  binaries: binaries.map((b) => ({ arch: "", distro: "", md5: null, ...b, sha256: sha(b.filename!), size_bytes: b.filename!.length })),
}) as unknown as RepoRow;

test("the pointer contract fixture", async () => {
  const rows = [
    row("limma", "3.61.0", "r-universe", [
      { os: "win", r_minor: "4.6", arch: "x86_64", filename: "limma_3.61.0.zip" },
      { os: "mac", r_minor: "4.6", filename: "limma_3.61.0.tgz" },  // arch-less: both macOS directories
      { os: "linux", r_minor: "4.6", arch: "arm64", distro: "noble", filename: "limma_3.61.0_R_aarch64.tar.gz" },
      { os: "linux", r_minor: "4.6", arch: "x86_64", distro: "noble", filename: "limma_3.61.0_R_x86_64.tar.gz" },
    ]),
    row("seeded", "1.0", "bioconductor", []),
  ];
  const archived: ArchivedSource[] = [
    { package: "limma", version: "3.60.0", sha256: sha("limma 3.60.0 source"), origin: "r-universe", size_bytes: 19 },
  ];
  const { bucket, objects } = testBucket();
  await sync(bucket, "3.24/bioc/", packageFiles("3.24", "bioc", rows, archived), { pointers: 100 });
  const written = Object.fromEntries([...objects].map(([key, o]) => [key, { size: o.bytes.length, customMetadata: o.customMetadata }]));
  const fixture = JSON.parse(readFileSync(new URL("./pointer-contract.json", import.meta.url), "utf8"));
  assert.deepEqual(written, fixture.objects);
});
