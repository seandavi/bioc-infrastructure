import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import app from "./index.ts";
import type { Origin } from "./gate.ts";
import { changedSince, publish, putCasObject, putPackageVersion, setBiocVersions, setKnownExternal, statusSnapshot } from "./store.ts";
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
const changes = () => changedSince(db.sql, "3.24", 0);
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

// The client, but `change` is made right after the first statement that has `text` in it, in a transaction or not.
function changing(text: string, change: () => Promise<unknown>) {
  let changed = false;
  const wrap = (client: any): any => new Proxy(client, {
    apply(fn, self, args) {
      const query = Reflect.apply(fn as any, self, args) as any;
      if (changed || !args[0].raw?.join("").includes(text)) return query;
      changed = true;
      return query.then(async (rows: unknown) => { await change(); return rows; });
    },
    get: (c, key) => key === "begin" ? (mode: string, run: (tx: any) => unknown) => c.begin(mode, (tx: any) => run(wrap(tx))) : c[key],
  });
  return wrap(db.sql) as typeof db.sql;
}

test("a change during a check is seen by the next one", async () => {
  await add("3.24", "another", "1.0.0");
  // After the check has read the names.
  const racing = changing("known_external_deps", () => setKnownExternal(db.sql, "3.24", ["cranPkg"]));
  assert.deepEqual(await checkUnresolvable(racing), ["3.24"]);
  assert.deepEqual(await listed("3.24"), [], "of the names of before");
  assert.deepEqual(await checkUnresolvable(db.sql), ["3.24"]);
  assert.deepEqual(await listed("3.24"), ["ENmix r-universe"]);
});

test("a report lists what was published at its revision, whenever a publication is committed during the check", async () => {
  // After the query for what is due, the one for the revision, and the one for the names.
  for (const [i, [text, seen]] of ([["left join unresolvable", true], ["as names_at", false], ["known_external_deps", false]] as const).entries()) {
    await add("3.24", `due${i}`, "1.0.0");
    const before = (await changes()).revision, late = `late${i}`;
    assert.deepEqual(await checkUnresolvable(changing(text, () => add("3.24", late, "1.0.0", { Imports: "nowhere" }))), ["3.24"]);
    const { body } = await get("3.24");
    assert.deepEqual([body.revision, body.packages.some((p: any) => p.package === late)], [before + (seen ? 1 : 0), seen], text);
    assert.deepEqual(await checkUnresolvable(db.sql), seen ? [] : ["3.24"]);
    assert.ok((await listed("3.24")).includes(`${late} r-universe`));
  }
});

test("a delayed check does not replace the report of a newer one", async () => {
  await add("3.24", "due", "1.0.0");
  const delayed = changing("known_external_deps", async () => {
    await add("3.24", "newer", "1.0.0", { Imports: "nowhere" });
    assert.deepEqual(await checkUnresolvable(db.sql), ["3.24"]);
  });
  assert.deepEqual(await checkUnresolvable(delayed), []);
  assert.equal((await get("3.24")).body.revision, (await changes()).revision);
  assert.ok((await listed("3.24")).includes("newer r-universe"));
  assert.deepEqual(await checkUnresolvable(db.sql), []);
});

test("a release roll: a version r-universe no longer builds is not reported, one with nothing published yet is", async () => {
  await setBiocVersions(db.sql, CONFIG("3.25", "3.26"));
  assert.deepEqual(await checkUnresolvable(db.sql), ["3.26"]);
  assert.equal((await get("3.24")).status, 404);
  assert.deepEqual(await counts(), { "3.25": { "r-universe": 1 }, "3.26": null });
  assert.equal((await get("devel")).body.revision, 0);
});
