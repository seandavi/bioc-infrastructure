import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import app from "./index.ts";
import type { Origin } from "./gate.ts";
import { publish, putCasObject, putPackageVersion, setBiocVersions, setKnownExternal, statusSnapshot } from "./store.ts";
import { testDb } from "./testdb.ts";
import { checkUnresolvable } from "./unresolvable.ts";

const db = await testDb();
after(() => db.close());
const CONFIG = (release: string, devel: string) => `release_version: "${release}"\ndevel_version: "${devel}"\nr_ver_for_bioc_ver:
  "3.23": "4.6"\n  "3.24": "4.6"\n  "3.25": "4.7"\n  "3.26": "4.7"\n`;
await setBiocVersions(db.sql, CONFIG("3.24", "3.25"));

async function add(bioc_version: string, pkg: string, version: string, desc: Record<string, string> = {}, origin: Origin = "r-universe") {
  const sha = createHash("sha256").update(`${bioc_version} ${pkg} ${version}`).digest("hex");
  await putCasObject(db.sql, { sha256: sha, size_bytes: 1 });
  await putPackageVersion(db.sql, { src_sha256: sha, package: pkg, version, description: { Package: pkg, Version: version, ...desc } });
  await publish(db.sql, { bioc_version, repo: "bioc", src_sha256: sha, origin, archs: [] });
}
const get = async (v: string) => {
  const res = await app.request(`/api/v1/unresolvable/${v}`, {}, { HYPERDRIVE: { connectionString: db.url } });
  return { status: res.status, body: await res.json() as any };
};
const listed = async (v: string) => (await get(v)).body.packages?.map((p: any) => `${p.package} ${p.origin}`) ?? null;
const counts = async () => Object.fromEntries((await statusSnapshot(db.sql)).unresolvable.map((u) => [u.bioc_version, u.by_origin]));
const NEEDS = (dep: string) => `${dep}, which is not in this repository, CRAN or Bioconductor's data repositories`;

test("published packages whose hard dependencies cannot be resolved, by version and origin; null without external names", async () => {
  assert.equal((await get("3.24")).status, 404, "not checked yet");
  await setKnownExternal(db.sql, "3.24", ["cranPkg", "RPMM"]);
  await add("3.24", "limma", "4.0.0", { Depends: "R (>= 4.1), methods", Imports: "cranPkg" });
  await add("3.24", "ENmix", "1.0.0", { Imports: "limma (>= 3.0), RPMM", Suggests: "nowhere" });
  await add("3.24", "old", "1.0.0", { LinkingTo: "limma (>= 5.0)" });
  await add("3.24", "org.db", "1.0.0", { Depends: "BSgenome" }, "bioconductor");
  await add("3.24", "usesOld", "1.0.0", { Imports: "old" });
  await add("3.25", "devel1", "1.0.0", { Imports: "nowhere" });
  assert.deepEqual(await checkUnresolvable(db.sql), ["3.24", "3.25"]);

  const { body } = await get("release");
  assert.ok(Date.parse(body.checked_at));
  assert.deepEqual({ ...body, checked_at: 0 }, { bioc_version: "3.24", revision: 5, checked_at: 0, packages: [
    { package: "old", version: "1.0.0", origin: "r-universe", needs: "limma (>= 5.0), published 4.0.0" },
    { package: "org.db", version: "1.0.0", origin: "bioconductor", needs: NEEDS("BSgenome") }] });
  assert.equal((await get("3.25")).body.packages, null, "not known is not none");
  assert.deepEqual(await counts(), { "3.24": { "r-universe": 1, bioconductor: 1 }, "3.25": null });
  assert.equal((await get("3.23")).status, 404, "r-universe does not build it");
});

test("a version is checked again when its names are read again or something was published, and only then", async () => {
  assert.deepEqual(await checkUnresolvable(db.sql), []);
  // CRAN archives RPMM after ENmix was published: the gate never sees that.
  await setKnownExternal(db.sql, "3.24", ["cranPkg"]);
  assert.deepEqual(await checkUnresolvable(db.sql), ["3.24"]);
  assert.deepEqual(await listed("3.24"), ["ENmix r-universe", "old r-universe", "org.db bioconductor"]);
  // The dependencies arrive.
  await add("3.24", "limma", "5.0.0", { Imports: "cranPkg" });
  await add("3.24", "BSgenome", "1.0.0");
  assert.deepEqual(await checkUnresolvable(db.sql), ["3.24"]);
  assert.deepEqual(await listed("3.24"), ["ENmix r-universe"]);
  await setKnownExternal(db.sql, "3.24", ["cranPkg", "RPMM"]);
  await setKnownExternal(db.sql, "3.25", ["cranPkg"]);
  assert.deepEqual(await checkUnresolvable(db.sql), ["3.24", "3.25"]);
  assert.deepEqual([await listed("3.24"), await listed("3.25")], [[], ["devel1 r-universe"]]);
  assert.deepEqual(await counts(), { "3.24": {}, "3.25": { "r-universe": 1 } });
  assert.deepEqual(await checkUnresolvable(db.sql), []);
});

test("a change during a check is seen by the next one", async () => {
  // After the check has read what is due, before it reads the names.
  let changed = false;
  const racing = new Proxy(db.sql, { apply(sql, self, args) {
    const query = Reflect.apply(sql, self, args) as any;
    if (changed || !args[0].raw?.join("").includes("known_external_deps")) return query;
    changed = true;
    return query.then(async (rows: unknown) => { await setKnownExternal(db.sql, "3.24", ["cranPkg"]); return rows; });
  } });
  await add("3.24", "another", "1.0.0");
  assert.deepEqual(await checkUnresolvable(racing), ["3.24"]);
  assert.deepEqual(await listed("3.24"), [], "of the names of before");
  assert.deepEqual(await checkUnresolvable(db.sql), ["3.24"]);
  assert.deepEqual(await listed("3.24"), ["ENmix r-universe"]);
});

test("a release roll: a version r-universe no longer builds is not reported, one with nothing published yet is", async () => {
  await setBiocVersions(db.sql, CONFIG("3.25", "3.26"));
  assert.deepEqual(await checkUnresolvable(db.sql), ["3.26"]);
  assert.equal((await get("3.24")).status, 404);
  assert.deepEqual(await counts(), { "3.25": { "r-universe": 1 }, "3.26": null });
  assert.equal((await get("devel")).body.revision, 0);
});
