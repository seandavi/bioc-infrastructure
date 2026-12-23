import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { connect } from "./db.ts";
import { MIGRATIONS, migrate } from "./migrations.ts";
import { testDb } from "./testdb.ts";
import {
  addBinaries, biocVersion, biocVersions, casDoc, changedSince, knownExternal, packageDoc, parseBiocConfig,
  pendingBinaryChecks, publish, published, PublishRefused, putCasObject, putPackageVersion, recordBinaryChecks,
  recordDecisions, repoRows, setBiocVersions, setKnownExternal, UnknownBinaries,
} from "./store.ts";
import type { DecisionRow } from "./store.ts";

const db = await testDb();
// The Worker's own client settings (fetch_types off), so these tests cover what production runs.
const open = () => connect({ HYPERDRIVE: { connectionString: db.url } });
const sql = open();
after(async () => { await sql.end(); await db.close(); });

const hex = (s: string, n = 64) => createHash("sha256").update(s).digest("hex").slice(0, n);

// A source tarball in the store: its CAS object and package_versions row.
async function source(pkg: string, version: string, salt = "") {
  const sha = hex(`${pkg}_${version}${salt}`);
  await putCasObject(sql, { sha256: sha, md5: hex(sha, 32), size_bytes: 1000 });
  await putPackageVersion(sql, {
    src_sha256: sha, package: pkg, version,
    description: { Package: pkg, Version: version, Imports: "stats", License: "MIT", Title: "T" },
  });
  return sha;
}
const blob = async (name: string) => {
  const sha = hex(name);
  await putCasObject(sql, { sha256: sha, size_bytes: 10 });
  return sha;
};
const pub = (src_sha256: string, origin: "r-universe" | "bioc-build" | "bioconductor" = "r-universe") =>
  ({ bioc_version: "3.24", repo: "bioc", src_sha256, origin, archs: ["linux"] });
const current = async (pkg: string) =>
  db.sql`select version, origin from publications where package = ${pkg} and superseded_at is null`;

const CONFIG = `
release_version: "3.24"
devel_version: "3.25"
r_ver_for_bioc_ver:
  "3.22": "4.5"
  "3.23": "4.5"
  "3.24": "4.6"
  "3.25": "4.6"
bioc_version_for_r_ver:
  "4.6": "3.24"
`;

test("parseBiocConfig reads the roles and the R line of each version", () => {
  const c = parseBiocConfig(CONFIG);
  assert.equal(c.release, "3.24");
  assert.equal(c.devel, "3.25");
  assert.deepEqual(c.r, { "3.22": "4.5", "3.23": "4.5", "3.24": "4.6", "3.25": "4.6" });
  assert.equal(c.ruRelease, "3.24", "without r_universe_* keys, the roles");
  assert.equal(c.ruDevel, "3.25");
});

// As config.yaml read on 2026-11-25: r-universe has rolled ahead of the roles, and the version it
// builds as devel has no R line yet.
const ROLL = `r_universe_release_version: "3.24"
r_universe_devel_version: "3.25"
release_version: "3.23"
devel_version: "3.24"
r_ver_for_bioc_ver:
  "3.9": "3.6"
  "3.10": "3.6"
  "3.23": "4.6"
  "3.24": "4.6"
release_dates:
  "1.0": "1/5/2001"
`;

test("parseBiocConfig: an unmapped version takes its R line from the two-versions-per-R cadence", () => {
  const c = parseBiocConfig(ROLL);
  assert.deepEqual([c.release, c.devel, c.ruRelease, c.ruDevel], ["3.23", "3.24", "3.24", "3.25"]);
  // 3.23 and 3.24 share R 4.6, so 3.25 starts the next R.
  assert.deepEqual(c.r, { "3.9": "3.6", "3.10": "3.6", "3.23": "4.6", "3.24": "4.6", "3.25": "4.7" });
  // 3.25 is the first version on R 4.7, so an unmapped 3.26 shares it.
  const second = parseBiocConfig(ROLL.replace('  "3.24": "4.6"', '  "3.24": "4.6"\n  "3.25": "4.7"')
    .replace('r_universe_devel_version: "3.25"', 'r_universe_devel_version: "3.26"'));
  assert.equal(second.r["3.26"], "4.7");
  assert.throws(() => parseBiocConfig("release_version: 3.1\ndevel_version: 3.2\n"), /no r_ver_for_bioc_ver/);
});

test("release dates are read month first; an impossible one is skipped, and a known one is kept", async () => {
  const dates = `release_dates: # old info
  "3.22": "4/7/2025"
  "3.23": "04/29/2026"
  "3.24": "11/31/2026"
release_last_built_dates:
  "3.25": "1/1/2026"
`;
  assert.deepEqual(parseBiocConfig(CONFIG + dates).released, { "3.22": "2025-04-07", "3.23": "2026-04-29" });
  await setBiocVersions(sql, CONFIG + dates);
  await setBiocVersions(sql, CONFIG);
  assert.deepEqual((await db.sql`select bioc_version, released::text from bioc_versions where released is not null
    order by 1`).map((r) => [r.bioc_version, r.released]), [["3.22", "2025-04-07"], ["3.23", "2026-04-29"]]);
});

test("setBiocVersions moves the roles so exactly release and devel hold them", async () => {
  await setBiocVersions(sql, CONFIG);
  const roles = async () => Object.fromEntries((await biocVersions(sql)).map((v) => [v.bioc_version, v.role]));
  assert.deepEqual(await roles(), { "3.22": null, "3.23": null, "3.24": "release", "3.25": "devel" });
  // The roll: devel becomes release and a new devel appears, in one update.
  await setBiocVersions(sql, CONFIG.replace('"3.24"\ndevel_version: "3.25"', '"3.25"\ndevel_version: "3.26"')
    .replace('  "3.25": "4.6"', '  "3.25": "4.6"\n  "3.26": "4.7"'));
  assert.deepEqual(await roles(), { "3.22": null, "3.23": null, "3.24": null, "3.25": "release", "3.26": "devel" });
  assert.equal((await biocVersion(sql, "devel"))?.r_minor, "4.7");
  assert.equal((await biocVersion(sql, "3.24"))?.r_minor, "4.6");
  assert.equal(await biocVersion(sql, "9.9"), undefined);
  // A release roll as config.yaml has it: universes move ahead of the roles.
  const rolled = await setBiocVersions(sql, ROLL);
  assert.deepEqual(rolled.filter((v) => v.role || v.universe).map((v) => [v.bioc_version, v.r_minor, v.role, v.universe]), [
    ["3.23", "4.6", "release", null], ["3.24", "4.6", "devel", "bioc-release"], ["3.25", "4.7", null, "bioc"],
  ]);
  await setBiocVersions(sql, CONFIG); // back to the fixture for the route tests below
  assert.deepEqual((await biocVersions(sql)).filter((v) => v.universe).map((v) => [v.bioc_version, v.universe]),
    [["3.24", "bioc-release"], ["3.25", "bioc"]]);
});

test("knownExternal is undefined until a version has names, then exactly the last set", async () => {
  assert.equal(await knownExternal(sql, "3.24"), undefined);
  await setKnownExternal(sql, "3.24", ["Matrix", "org.Hs.eg.db", "Matrix"]);
  await setKnownExternal(sql, "3.24", ["Matrix", "GO.db"]);
  assert.deepEqual([...(await knownExternal(sql, "3.24"))!].sort(), ["GO.db", "Matrix"]);
  await setKnownExternal(sql, "3.24", []);
});

test("putCasObject is idempotent and fills a missing md5, never replaces one", async () => {
  const sha = hex("cas-1");
  await putCasObject(sql, { sha256: sha, size_bytes: 5 });
  await putCasObject(sql, { sha256: sha, size_bytes: 5, md5: "a".repeat(32) });
  await putCasObject(sql, { sha256: sha, size_bytes: 5, md5: "b".repeat(32) });
  const [row] = await db.sql`select md5 from cas_objects where sha256 = ${sha}`;
  assert.equal(row.md5, "a".repeat(32));
});

test("publish: first, no-op, upgrade, and every refusal of the version rule", async () => {
  const v1 = await source("limma", "3.60.0"), v2 = await source("limma", "3.61.0");
  const first = await publish(sql, { ...pub(v1), binaries: [{ os: "win", r_minor: "4.6", arch: "x86_64", filename: "limma_3.60.0.zip", sha256: await blob("w") }] });
  assert.equal(first.changed, true);
  assert.equal(first.superseded, undefined);
  assert.deepEqual(await publish(sql, pub(v1)), { changed: false, publication_id: first.publication_id });
  const up = await publish(sql, pub(v2));
  assert.equal(up.superseded, first.publication_id);
  // Downgrade, same version from another producer, and same version with other bytes: refused.
  await assert.rejects(publish(sql, pub(v1)), PublishRefused);
  await assert.rejects(publish(sql, pub(v2, "bioc-build")), /version-gate: 3.61.0 is not > 3.61.0 \(r-universe\)/);
  await assert.rejects(publish(sql, pub(await source("limma", "3.61.0", "rebuilt"))), PublishRefused);
  await assert.rejects(publish(sql, pub(hex("nothing"))), /not in the store/);
  assert.deepEqual([...await current("limma")], [{ version: "3.61.0", origin: "r-universe" }]);
});

test("publish: a same-version build replaces a bioconductor seed, once", async () => {
  const seed = await source("BiocFileCache", "3.2.0", "seed"), ours = await source("BiocFileCache", "3.2.0");
  await publish(sql, pub(seed, "bioconductor"));
  assert.equal((await publish(sql, pub(ours, "bioc-build"))).changed, true);
  await assert.rejects(publish(sql, pub(seed, "bioconductor")), PublishRefused);
  assert.deepEqual([...await current("BiocFileCache")], [{ version: "3.2.0", origin: "bioc-build" }]);
});

// The point of the transaction: two producers publishing one package at once, on separate
// connections, end with one current row at the higher version, whichever reaches the lock first,
// and whether or not a row existed before.
test("publish: concurrent publishes of one package never downgrade and leave one current row", async () => {
  const a = open(), b = open();
  try {
    for (let i = 0; i < 10; i++) {
      for (const order of ["low-first", "high-first"]) {
        const pkg = `race${i}${order === "low-first" ? "L" : "H"}`;
        if (i % 2) await publish(sql, pub(await source(pkg, "0.9.0"))); // half start from a row
        const lo = pub(await source(pkg, "1.0.0")), hi = pub(await source(pkg, "2.0.0"));
        const [x, y] = order === "low-first" ? [lo, hi] : [hi, lo];
        const res = await Promise.allSettled([publish(a, x), publish(b, y)]);
        for (const r of res)
          if (r.status === "rejected") assert.ok(r.reason instanceof PublishRefused, String(r.reason));
        assert.deepEqual([...await current(pkg)], [{ version: "2.0.0", origin: "r-universe" }], pkg);
      }
    }
    // Two producers racing the identical first publication: one writes, the other is a no-op.
    const same = pub(await source("twin", "1.0.0"));
    const res = await Promise.all([publish(a, same), publish(b, same)]);
    assert.deepEqual(res.map((r) => r.changed).sort(), [false, true]);
    assert.equal(res[0].publication_id, res[1].publication_id);
  } finally {
    await a.end(); await b.end();
  }
});

test("publish: one current row per (version, package), whatever the repository", async () => {
  const a1 = await source("moving", "1.0.0"), a2 = await source("moving", "2.0.0");
  const first = await publish(sql, pub(a1));
  // The same bytes classified anew: the row moves, keeping its id and binaries, at a new revision.
  const rev = async () => (await changedSince(sql, "3.24", 0)).revision;
  const before = await rev();
  const moved = await publish(sql, { ...pub(a1), repo: "data/experiment" });
  assert.deepEqual(moved, { changed: true, publication_id: first.publication_id });
  assert.equal(await rev(), before + 1, "a move takes the next revision");
  assert.deepEqual((await publish(sql, { ...pub(a1), repo: "data/experiment" })).changed, false);
  // A new version under another repository supersedes it there.
  const up = await publish(sql, { ...pub(a2), repo: "bioc" });
  assert.equal(up.superseded, first.publication_id);
  assert.deepEqual([...await db.sql`select repo, version from publications where package = 'moving' and superseded_at is null`],
    [{ repo: "bioc", version: "2.0.0" }]);
  await assert.rejects(publish(sql, { ...pub(a1), repo: "data/experiment" }), PublishRefused, "the version rule spans repositories");
  // addBinaries moves a row too.
  assert.ok(await addBinaries(sql, up.publication_id, [], [], "workflows"));
  assert.deepEqual((await repoRows(sql, "3.24", "workflows")).map((r) => r.package), ["moving"]);
  assert.equal((await packageDoc(sql, "3.24", "moving"))!.repo, "workflows");
});

test("addBinaries fills empty slots only, widens archs, and ignores a superseded publication", async () => {
  const v1 = await source("SparseArray", "1.13.3");
  const w1 = await blob("sa-w1"), w2 = await blob("sa-w2"), m1 = await blob("sa-m1");
  const { publication_id } = await publish(sql, { ...pub(v1), archs: ["win"],
    binaries: [{ os: "win", r_minor: "4.6", arch: "x86_64", filename: "SparseArray_1.13.3.zip", sha256: w1 }] });
  const t = await addBinaries(sql, publication_id, [
    { os: "win", r_minor: "4.6", arch: "x86_64", filename: "SparseArray_1.13.3.zip", sha256: w2 },
    { os: "mac", r_minor: "4.6", arch: "arm64", filename: "SparseArray_1.13.3.tgz", sha256: m1 },
  ], ["mac", "linux"]);
  assert.deepEqual(t, { added: 1, archs: ["linux", "win", "mac"] });
  const [row] = await repoRows(sql, "3.24", "bioc").then((rs) => rs.filter((r) => r.package === "SparseArray"));
  assert.deepEqual(row.binaries.map((b) => [b.os, b.sha256]), [["mac", m1], ["win", w1]]);
  await publish(sql, pub(await source("SparseArray", "1.13.4")));
  assert.equal(await addBinaries(sql, publication_id, [], ["linux"]), null);
});

test("recordDecisions stores a decision only when it changed", async () => {
  const d = (o: Partial<DecisionRow> = {}): DecisionRow => ({
    bioc_version: "3.24", repo: "bioc", package: "edgeR", version: "4.10.1", origin: "r-universe",
    propagate: false, archs: [], reasons: [{ rule: "deps", ok: false, detail: "needs X" }], ...o,
  });
  const wave = Array.from({ length: 2500 }, (_, i) => d({ package: `p${i}` }));
  assert.equal(await recordDecisions(sql, wave), 2500);
  assert.equal(await recordDecisions(sql, wave), 0);
  assert.equal(await recordDecisions(sql, [d(), d({ package: "p1", propagate: true, archs: ["linux"], reasons: [] })]), 2);
  assert.equal(await recordDecisions(sql, [d({ package: "p1", propagate: true, archs: ["linux"], reasons: [] })]), 0);
  assert.equal(await recordDecisions(sql, [d({ package: "p1" })]), 1, "flipping back is a change too");
});

test("published, repoRows, packageDoc and casDoc read the current state", async () => {
  const sha = await source("S4Vectors", "0.50.1"), w = await blob("s4-win");
  await putCasObject(sql, { sha256: w, size_bytes: 10, md5: "c".repeat(32) });
  await publish(sql, { ...pub(sha), bioccheck: "OK",
    binaries: [{ os: "win", r_minor: "4.6", arch: "x86_64", filename: "S4Vectors_0.50.1.zip", sha256: w }] });
  const p = await published(sql, "3.24");
  assert.deepEqual(p.S4Vectors, { version: "0.50.1", origin: "r-universe", desc: { Imports: "stats", License: "MIT" } });

  const row = (await repoRows(sql, "3.24", "bioc")).find((r) => r.package === "S4Vectors")!;
  assert.deepEqual(row.source, { filename: "S4Vectors_0.50.1.tar.gz", sha256: sha, md5: hex(sha, 32), size_bytes: 1000 });
  assert.deepEqual(row.binaries, [{ os: "win", r_minor: "4.6", arch: "x86_64", distro: "", filename: "S4Vectors_0.50.1.zip", sha256: w, md5: "c".repeat(32), size_bytes: 10,
    check: null, load_ok: null }]);
  assert.deepEqual(row.archs, ["linux"]);
  assert.equal(typeof row.publication_id, "number");
  assert.equal(await packageDoc(sql, "3.24", "nope"), null);

  await recordDecisions(sql, [{ bioc_version: "3.24", repo: "bioc", package: "limma", version: "3.62.0",
    origin: "r-universe", propagate: false, archs: [], reasons: [{ rule: "families", ok: false }] }]);
  const doc = (await packageDoc(sql, "3.24", "limma"))!;
  assert.equal(doc.current?.version, "3.61.0");
  assert.deepEqual(doc.history.map((h: { version: string }) => h.version), ["3.61.0", "3.60.0"]);
  assert.ok(doc.history[1].superseded_at);
  assert.equal(doc.decisions[0].version, "3.62.0");

  const cas = (await casDoc(sql, w))!;
  assert.equal(cas.md5, "c".repeat(32));
  assert.deepEqual(cas.publications.map((x: { package: string; as: string }) => [x.package, x.as]), [["S4Vectors", "win"]]);
  assert.equal((await casDoc(sql, sha))!.publications[0].as, "source");
  assert.equal(await casDoc(sql, hex("unknown")), null);
});

test("binary slots have one spelling: an R patch version or a uname arch fills the same slot", async () => {
  const { publication_id } = await publish(sql, { ...pub(await source("Rhtslib", "3.6.0")), archs: ["mac", "win"],
    binaries: [{ os: "mac", r_minor: "4.6.1", arch: "aarch64", filename: "Rhtslib_3.6.0.tgz", sha256: await blob("rh-m1") },
      { os: "win", r_minor: "4.6", arch: "amd64", filename: "Rhtslib_3.6.0.zip", sha256: await blob("rh-w1") }] });
  const [{ archs }] = await db.sql`select archs::text from publications where id = ${publication_id}`;
  assert.equal(archs, "{win,mac}", "archs in gate-family order, as addBinaries() keeps them");
  const t = await addBinaries(sql, publication_id, [
    { os: "mac", r_minor: "4.6", arch: "big-sur-arm64", filename: "Rhtslib_3.6.0.tgz", sha256: await blob("rh-m2") },
    { os: "win", r_minor: "4.6.2", arch: "x86_64", filename: "Rhtslib_3.6.0.zip", sha256: await blob("rh-w2") },
  ], []);
  assert.equal(t!.added, 0, "both slots were filled");
  const [row] = (await repoRows(sql, "3.24", "bioc")).filter((r) => r.package === "Rhtslib");
  assert.deepEqual(row.binaries.map((b) => [b.os, b.r_minor, b.arch, b.sha256]),
    [["mac", "4.6", "arm64", hex("rh-m1")], ["win", "4.6", "x86_64", hex("rh-w1")]]);
});

test("publish refuses a version verGt() cannot order, and a seed never replaces a seed", async () => {
  await assert.rejects(publish(sql, pub(await source("oddver", "1.0a"))), /version-parse: 1.0a/);
  assert.equal((await current("oddver")).length, 0);
  await publish(sql, pub(await source("seeded", "1.0.0", "s1"), "bioconductor"));
  await assert.rejects(publish(sql, pub(await source("seeded", "1.0.0", "s2"), "bioconductor")),
    /version-gate: 1.0.0 is not > 1.0.0 \(bioconductor\)/);
  assert.equal((await publish(sql, pub(await source("seeded", "1.0.0"), "bioc-build"))).changed, true);
});

test("recordDecisions: a package version given twice keeps its last, and concurrent calls store once", async () => {
  const d = (o: Partial<DecisionRow> = {}): DecisionRow => ({
    bioc_version: "3.24", repo: "bioc", package: "dup", version: "1.0", origin: "r-universe",
    propagate: false, archs: [], reasons: [{ rule: "families", ok: false }], ...o,
  });
  assert.equal(await recordDecisions(sql, [d(), d({ propagate: true, archs: ["linux"], reasons: [] })]), 1);
  const rows = await db.sql`select propagate from gate_decisions where package = 'dup'`;
  assert.deepEqual(rows.map((r) => r.propagate), [true]);
  const a = open(), b = open();
  try {
    const wave = Array.from({ length: 500 }, (_, i) => d({ package: `race${i}` }));
    const n = await Promise.all([recordDecisions(a, wave), recordDecisions(b, wave)]);
    assert.equal(n[0] + n[1], 500);
  } finally {
    await a.end(); await b.end();
  }
});

test("migration 0008 puts every existing publication and version at revision 1", async () => {
  const old = await testDb({ migrate: false });
  try {
    for (const m of MIGRATIONS.slice(0, MIGRATIONS.findIndex((m) => m.id === "0008_revisions")))
      await old.sql.unsafe(m.sql);
    await old.sql`insert into cas_objects (sha256, size_bytes) values (${hex("m")}, 1)`;
    await old.sql`insert into package_versions (src_sha256, package, version, description) values (${hex("m")}, 'm', '1.0', '{}')`;
    for (const [v, repo, superseded] of [["3.24", "bioc", "2026-01-01T00:00:00Z"], ["3.24", "bioc", null], ["3.25", "books", null]])
      await old.sql`insert into publications (bioc_version, repo, package, version, src_sha256, origin, superseded_at)
        values (${v}, ${repo}, 'm', '1.0', ${hex("m")}, 'r-universe', ${superseded})`;
    await old.sql.unsafe(MIGRATIONS.find((m) => m.id === "0008_revisions")!.sql);
    assert.deepEqual((await old.sql`select bioc_version, revision::int from version_revisions order by 1`)
      .map((r) => [r.bioc_version, r.revision]), [["3.24", 1], ["3.25", 1]]);
    assert.deepEqual((await old.sql`select distinct revision::int from publications`).map((r) => r.revision), [1]);
  } finally {
    await old.close();
  }
});

// The schema before migration `id`, as migrate() left it.
async function schemaBefore(id: string) {
  const old = await testDb({ migrate: false }), before = MIGRATIONS.slice(0, MIGRATIONS.findIndex((m) => m.id === id));
  await migrate(old.sql, before);
  return old;
}

test("migrations 0018 and 0019: the Worker of before goes on publishing on them, and no table is read under a lock that shuts it", async () => {
  const old = await schemaBefore("0018_publish_pushed_builds");
  try {
    const run = (o: string) => old.sql`insert into build_runs (gh_repo, run_id, run_attempt, builder, status) values ('a/b', ${o}, 1, 'x', 'stored')`;
    const pub = async (pkg: string) => { // as the Worker of before writes one
      await old.sql`insert into cas_objects (sha256, size_bytes) values (${hex(pkg)}, 1)`;
      await old.sql`insert into package_versions (src_sha256, package, version, description) values (${hex(pkg)}, ${pkg}, '1.0', '{}')`;
      return old.sql`insert into publications (bioc_version, repo, package, version, src_sha256, origin, bioccheck, archs, revision)
        values ('3.24', 'bioc', ${pkg}, '1.0', ${hex(pkg)}, 'r-universe', null, '{linux}', 1)`;
    };
    await pub("a");
    await run("1");
    const [first, online] = MIGRATIONS.slice(MIGRATIONS.findIndex((m) => m.id === "0018_publish_pushed_builds"));
    const upto = MIGRATIONS.slice(0, MIGRATIONS.indexOf(online) + 1);
    const checks = async () => (await old.sql`select convalidated as v from pg_constraint
      where conname in ('build_runs_outcome_check', 'publications_origin_check')`).map((r) => r.v);
    await migrate(old.sql, MIGRATIONS.slice(0, MIGRATIONS.indexOf(first) + 1));
    assert.deepEqual([await checks(), (await old.sql`select to_regclass('publications_build') as i`)[0].i], [[false, false], null], "0018 reads no table");
    await pub("b");
    await run("2");
    await assert.rejects(old.sql`update publications set origin = 'someone'`, /publications_origin_check/, "new rows are checked all the same");
    await assert.rejects(old.sql`update build_runs set outcome = 'other'`, /build_runs_outcome_check/);

    // 0019 goes on under the Worker's own locks, and after a call that died in it.
    await old.sql`update publications set build_id = '1-1' where package in ('a', 'b')`;
    await assert.rejects(migrate(old.sql, upto), { code: "23505" });
    assert.equal((await old.sql`select indisvalid as v from pg_index where indexrelid = 'publications_build'::regclass`)[0].v, false);
    await old.sql`update publications set build_id = null`;
    assert.deepEqual(await migrate(old.sql, upto), [online.id]);
    assert.equal((await old.sql`select indisvalid as v from pg_index where indexrelid = 'publications_build'::regclass`)[0].v, true);
    assert.deepEqual(await checks(), [true, true]);
    assert.ok(online.online!.every((s) => /\bconcurrently\b|\bvalidate constraint\b/.test(s)));
    await pub("c");
    assert.deepEqual(await migrate(old.sql, upto), []);
  } finally {
    await old.close();
  }
});

test("migrations 0021 and 0022: the Worker of before goes on writing on them, and no table is read under a lock that shuts it", async () => {
  const old = await schemaBefore("0021_retention");
  try {
    await old.sql`insert into cas_objects (sha256, size_bytes) values (${hex("a")}, 1)`;
    await old.sql`insert into package_versions (src_sha256, package, version, description) values (${hex("a")}, 'a', '1.0', '{}')`;
    // As the Worker of before writes a build, a publication, a job and its capture.
    const write = async (n: number) => {
      await old.sql`insert into build_runs (gh_repo, run_id, run_attempt, builder, status, package, version, src_sha256)
        values ('a/b', ${n}, 1, 'x', 'stored', 'a', '1.0', ${hex("a")})`;
      await old.sql`insert into build_files (gh_repo, run_id, run_attempt, artifact, file, sha256) values ('a/b', ${n}, 1, 's', 'f', ${hex("a")})`;
      const [p] = await old.sql`insert into publications (bioc_version, repo, package, version, src_sha256, origin, revision)
        values (${`3.${n}`}, 'bioc', 'a', '1.0', ${hex("a")}, 'r-universe', 1) returning id`;
      await old.sql`insert into published_artifacts (publication_id, os, filename, sha256) values (${p.id}, 'win', 'f', ${hex("a")})`;
      await old.sql`insert into job_runs (universe, job, first_obs_ts, last_obs_ts) values ('bioc', ${n}, now(), now())`;
      await old.sql`insert into capture_queue (universe, job, kind) values ('bioc', ${n}, 'log')`;
      await old.sql`update capture_queue set status = 'done', done_at = now(), last_error = null, lease = null where job = ${n}`;
    };
    await write(24);
    const [first, online] = MIGRATIONS.slice(MIGRATIONS.findIndex((m) => m.id === "0021_retention"));
    const upto = (m: typeof first) => MIGRATIONS.slice(0, MIGRATIONS.indexOf(m) + 1);
    // A column with a default or a NOT NULL, or a checked constraint, would read or rewrite the table.
    const files = async () => (await old.sql`select oid::regclass::text as t, relfilenode from pg_class
      where relname in ('build_runs', 'build_files', 'published_artifacts', 'capture_queue') order by 1`).map((r) => r.relfilenode);
    const before = await files();
    assert.deepEqual(await migrate(old.sql, upto(first)), [first.id]);
    assert.deepEqual(await files(), before, "no table is written anew");
    const checked = async () => (await old.sql`select convalidated as v from pg_constraint where conname like '%_expired_check'`).map((r) => r.v);
    assert.deepEqual(await checked(), [false, false]);
    await write(25);
    assert.deepEqual(await migrate(old.sql, upto(online)), [online.id]);
    assert.deepEqual(await checked(), [true, true]);
    assert.deepEqual((await old.sql`select indrelid::regclass::text as t, indisvalid as v from pg_index
      where indexrelid in ('build_files_sha256'::regclass, 'build_runs_src_sha256'::regclass) order by 1`).map((r) => [r.t, r.v]),
      [["build_files", true], ["build_runs", true]]);
    assert.ok(online.online!.every((s) => /\bconcurrently\b|\bvalidate constraint\b/.test(s)));
    await write(26);
    assert.deepEqual(await migrate(old.sql, upto(online)), []);
  } finally {
    await old.close();
  }
});

test("migrate() gives up on a table another transaction holds, applies nothing, and works when called again", async () => {
  const old = await testDb({ migrate: false });
  try {
    const before = MIGRATIONS.slice(0, MIGRATIONS.findIndex((m) => m.id === "0017_pushed_builds"));
    await old.sql`create table schema_migrations (id text primary key, applied_at timestamptz not null default now())`;
    for (const m of before) {
      await old.sql.unsafe(m.sql);
      await old.sql`insert into schema_migrations (id) values (${m.id})`;
    }
    const pending = MIGRATIONS.slice(before.length).map((m) => m.id);
    await old.sql.begin(async (tx) => {
      await tx`insert into build_runs (gh_repo, run_id, run_attempt, builder, status) values ('a/b', 1, 1, 'x', 'ingested')`;
      const waited = new Promise((_, no) => { setTimeout(no, 15_000, new Error("still waiting")).unref(); });
      await assert.rejects(Promise.race([migrate(old.sql), waited]), { code: "55P03" }); // lock_not_available
    });
    assert.equal((await old.sql`select count(*)::int as n from schema_migrations`)[0].n, before.length);
    assert.equal((await old.sql`select 1 from information_schema.columns where table_name = 'build_runs' and column_name = 'received_at'`).length, 0);
    assert.deepEqual(await migrate(old.sql), pending);
  } finally {
    await old.close();
  }
});

test("migration 0009 leaves one current row per (version, package), preferring a classified one", async () => {
  const old = await testDb({ migrate: false });
  try {
    for (const m of MIGRATIONS.slice(0, MIGRATIONS.findIndex((m) => m.id === "0009_repo_is_an_attribute")))
      await old.sql.unsafe(m.sql);
    await old.sql`insert into cas_objects (sha256, size_bytes) values (${hex("d")}, 1)`;
    await old.sql`insert into package_versions (src_sha256, package, version, description) values (${hex("d")}, 'd', '1.0', '{}')`;
    const rows: [string, string, string][] = [
      ["exp", "bioc", "2026-03-01"], ["exp", "data/experiment", "2026-01-01"],   // bioc fallback loses, though newer
      ["two", "workflows", "2026-01-01"], ["two", "books", "2026-02-01"],         // neither bioc: the newest
      ["three", "bioc", "2026-01-01"], ["three", "workflows", "2026-01-02"], ["three", "data/annotation", "2026-01-03"],
      ["lone", "bioc", "2026-01-01"],
    ];
    for (const [pkg, repo, at] of rows)
      await old.sql`insert into publications (bioc_version, repo, package, version, src_sha256, origin, published_at, revision)
        values ('3.24', ${repo}, ${pkg}, '1.0', ${hex("d")}, 'r-universe', ${at}, 1)`;
    await old.sql.unsafe(MIGRATIONS.find((m) => m.id === "0009_repo_is_an_attribute")!.sql);
    assert.deepEqual((await old.sql`select package, repo from publications where superseded_at is null order by 1`)
      .map((r) => [r.package, r.repo]),
      [["exp", "data/experiment"], ["lone", "bioc"], ["three", "data/annotation"], ["two", "books"]]);
    await assert.rejects(old.sql`insert into publications (bioc_version, repo, package, version, src_sha256, origin, revision)
      values ('3.24', 'workflows', 'lone', '1.0', ${hex("d")}, 'r-universe', 1)`, /publications_current/);
  } finally {
    await old.close();
  }
});

// A version of its own, so the revisions the other tests stamp do not count here.
const rv = (src_sha256: string, origin: "r-universe" | "bioconductor" = "r-universe") =>
  ({ ...pub(src_sha256, origin), bioc_version: "3.99", repo: "workflows" });
const changes = (since: number) => changedSince(sql, "3.99", since);
const revision = async () => (await changes(0)).revision;

test("revision: a change takes the next one, a no-op or a refusal leaves it, addBinaries bumps it", async () => {
  assert.deepEqual(await changes(0), { revision: 0, packages: [] });
  const a1 = await source("rvA", "1.0.0"), a2 = await source("rvA", "2.0.0");
  const { publication_id } = await publish(sql, rv(a1));
  assert.equal(await revision(), 1);
  assert.equal((await publish(sql, rv(a1))).changed, false);
  assert.equal(await revision(), 1, "a no-op publish");
  await assert.rejects(publish(sql, rv(await source("rvA", "0.5.0"))), PublishRefused);
  await assert.rejects(publish(sql, rv(hex("rv-missing"))), PublishRefused);
  assert.equal(await revision(), 1, "a refused publish");
  const w = await blob("rv-w");
  const bin = { os: "win", r_minor: "4.6", arch: "x86_64", filename: "rvA_1.0.0.zip", sha256: w };
  // The publication itself is stamped, so a reader resuming from the old revision sees it.
  const stamped = async (since: number, rev: number) =>
    assert.deepEqual(await changes(since),
      { revision: rev, packages: [{ package: "rvA", repo: "workflows", version: "1.0.0", revision: rev }] });
  assert.equal((await addBinaries(sql, publication_id, [bin], []))!.added, 1);
  await stamped(1, 2);
  assert.equal((await addBinaries(sql, publication_id, [bin], ["linux"]))!.added, 0);
  assert.equal(await revision(), 2, "nothing added, archs unchanged");
  await addBinaries(sql, publication_id, [], ["win"]);
  await stamped(2, 3);
  await publish(sql, rv(a2));
  assert.deepEqual(await changes(0),
    { revision: 4, packages: [{ package: "rvA", repo: "workflows", version: "2.0.0", revision: 4 }] });
  assert.equal(await addBinaries(sql, publication_id, [bin], ["mac"]), null);
  assert.equal(await revision(), 4, "a superseded publication");
});

test("revision: a publish that fails after taking its revision rolls it back", async () => {
  const [f1, f2] = [await source("rvF", "1.0.0"), await source("rvF", "2.0.0")];
  await publish(sql, rv(f1));
  const before = await revision();
  // The binaries go in after the revision is taken; one naming bytes not in the store fails the insert.
  const bad = { os: "win", r_minor: "4.6", arch: "x86_64", filename: "rvF_2.0.0.zip", sha256: hex("rvF-not-stored") };
  await assert.rejects(publish(sql, { ...rv(f2), binaries: [bad] }), /published_artifacts/);
  assert.equal(await revision(), before);
  assert.deepEqual([...await current("rvF")], [{ version: "1.0.0", origin: "r-universe" }]);
  await publish(sql, rv(f2));
  assert.deepEqual((await changes(before)).packages,
    [{ package: "rvF", repo: "workflows", version: "2.0.0", revision: before + 1 }]);
});

test("revision: concurrent publishes are gap-free, and resuming from the returned revision misses nothing", async () => {
  const before = await changes(0);
  const conns = [open(), open(), open(), open()];
  try {
    const names = Array.from({ length: 24 }, (_, i) => `rvC${i}`);
    const shas = await Promise.all(names.map((n) => source(n, "1.0.0")));
    // A reader polls while the writers run; whatever it is handed, it resumes from.
    let seen = before.revision;
    const got = new Map<string, number>();
    let done = false;
    const reader = (async () => {
      while (!done) {
        const c = await changes(seen);
        for (const p of c.packages) {
          assert.ok(p.revision > seen && p.revision <= c.revision);
          got.set(p.package, p.revision);
        }
        seen = c.revision;
      }
    })();
    // Two repositories, one version: one sequence.
    await Promise.all(shas.map((s, i) => publish(conns[i % conns.length], { ...rv(s), repo: i % 2 ? "data/experiment" : "workflows" })));
    done = true;
    await reader;
    const after = await changes(before.revision);
    assert.equal(after.revision, before.revision + names.length);
    assert.deepEqual(after.packages.map((p) => p.revision),
      names.map((_, i) => before.revision + i + 1), "one revision each, no gaps");
    for (const p of (await changes(seen)).packages) got.set(p.package, p.revision);
    assert.deepEqual([...got.keys()].sort(), [...names].sort(), "the reader missed nothing");
    assert.deepEqual((await changes(after.revision)).packages, []);
    const all = await changes(0);
    assert.deepEqual(all.packages.map((p) => p.package).sort(), ["rvA", "rvF", ...names].sort(), "since=0 is every current package");
  } finally {
    await Promise.all(conns.map((c) => c.end()));
  }
});

// publish()'s move and addBinaries() both lock the publication and then version_revisions; in
// the other order, one waits on the other's publication while holding the revision: 40P01.
test("revision: a move and a top-up of one publication, concurrently, never deadlock", async () => {
  const a = open(), b = open();
  try {
    const src = await source("rvM", "1.0.0");
    const { publication_id } = await publish(sql, rv(src));
    for (let i = 0; i < 20; i++) {
      const bin = { os: "win", r_minor: `4.${i}`, arch: "x86_64", filename: "rvM_1.0.0.zip", sha256: await blob(`rvM-${i}`) };
      const before = await revision();
      await Promise.all([
        publish(a, { ...rv(src), repo: i % 2 ? "workflows" : "books" }),
        addBinaries(b, publication_id, [bin], []),
      ]);
      assert.equal(await revision(), before + 2, `round ${i}`);
    }
  } finally {
    await a.end(); await b.end();
  }
});

test("the latest decision of a package version is one index probe", async () => {
  const [ix] = await db.sql`select indexdef from pg_indexes where indexname = 'gate_decisions_version'`;
  assert.match(ix?.indexdef ?? "", /\(bioc_version, package, version, decided_at DESC, id DESC\)/);
});

test("migration 0011 keeps every binary, keys a slot by its distro too, and adds binary_checks", async () => {
  const old = await testDb({ migrate: false });
  try {
    for (const m of MIGRATIONS.slice(0, MIGRATIONS.findIndex((m) => m.id === "0011_linux_binaries")))
      await old.sql.unsafe(m.sql);
    const [src, b1, b2] = [hex("lx-src"), hex("lx-1"), hex("lx-2")];
    for (const h of [src, b1, b2]) await old.sql`insert into cas_objects (sha256, size_bytes) values (${h}, 1)`;
    await old.sql`insert into package_versions (src_sha256, package, version, description) values (${src}, 'lx', '1.0', '{}')`;
    const [{ id }] = await old.sql`insert into publications (bioc_version, repo, package, version, src_sha256, origin, revision)
      values ('3.25', 'bioc', 'lx', '1.0', ${src}, 'r-universe', 1) returning id`;
    await old.sql`insert into published_artifacts (publication_id, os, r_minor, arch, distro, filename, sha256)
      values (${id}, 'linux', '4.7', 'x86_64', 'resolute', 'lx_1.0.tar.gz', ${b1})`;
    await old.sql.unsafe(MIGRATIONS.find((m) => m.id === "0011_linux_binaries")!.sql);
    assert.deepEqual((await old.sql`select sha256, "check", built_at, build_url from published_artifacts`).map((r) => ({ ...r })),
      [{ sha256: b1, check: null, built_at: null, build_url: null }]);
    await old.sql`insert into published_artifacts (publication_id, os, r_minor, arch, distro, filename, sha256)
      values (${id}, 'linux', '4.7', 'x86_64', 'noble', 'lx_1.0.tar.gz', ${b2})`;
    await assert.rejects(old.sql`insert into published_artifacts (publication_id, os, r_minor, arch, distro, filename, sha256)
      values (${id}, 'linux', '4.7', 'x86_64', 'noble', 'lx_1.0.tar.gz', ${b1})`, /published_artifacts_pkey/);
    const img = `bioconductor/bioconductor_docker@sha256:${"0".repeat(64)}`;
    await old.sql`insert into binary_checks (sha256, image, ok) values (${b1}, ${img}, true)`;
    await assert.rejects(old.sql`insert into binary_checks (sha256, image, ok) values (${b1}, ${img}, false)`, /binary_checks_pkey/);
    await assert.rejects(old.sql`insert into binary_checks (sha256, image, ok) values (${hex("nope")}, ${img}, true)`, /foreign key/);
  } finally {
    await old.close();
  }
});

test("pendingBinaryChecks: compiled, unfailed, unchecked Linux binaries of current publications; recordBinaryChecks", async () => {
  const IMG = `bioconductor/bioconductor_docker@sha256:${"1".repeat(64)}`, IMG2 = `bioconductor/bioconductor_docker@sha256:${"2".repeat(64)}`;
  const at = { bioc_version: "3.30", repo: "bioc", origin: "r-universe" as const, archs: ["linux"] };
  const lx = async (name: string, o: { arch?: string; r_minor?: string; check?: string } = {}) => ({
    os: "linux", r_minor: o.r_minor ?? "4.9", arch: o.arch ?? "x86_64", distro: "resolute",
    filename: "x.tar.gz", sha256: await blob(`bc-${name}`), check: o.check ?? "OK",
  });
  const put = async (pkg: string, version: string, description: Record<string, string>, binaries: Awaited<ReturnType<typeof lx>>[]) => {
    const sha = hex(`bc-src-${pkg}_${version}`);
    await putCasObject(sql, { sha256: sha, size_bytes: 1 });
    await putPackageVersion(sql, { src_sha256: sha, package: pkg, version, description });
    return publish(sql, { ...at, src_sha256: sha, binaries });
  };
  const yes = (o: Record<string, string> = {}) => ({ Package: "p", Version: "1", License: "MIT", NeedsCompilation: "yes", ...o });
  await put("zDep", "1.0", yes(), [await lx("zDep"), await lx("zDep-arm", { arch: "arm64" }), await lx("zDep-46", { r_minor: "4.8" })]);
  await put("aUser", "1.0", yes({ Imports: "zDep (>= 1.0), stats", LinkingTo: "zDep" }), [await lx("aUser", { check: "WARNING" })]);
  await put("mMid", "1.0", yes(), [await lx("mMid")]);
  await put("pureR", "1.0", yes({ NeedsCompilation: "no" }), [await lx("pureR", { arch: "" })]);
  await put("broken", "1.0", yes(), [await lx("broken", { check: "ERROR" })]);
  await put("undescribed", "1.0", {}, [await lx("undescribed")]);
  await put("old", "1.0", yes(), [await lx("old-1")]);
  await put("old", "2.0", yes(), [await lx("old-2")]);   // supersedes 1.0

  const q = (image = IMG, arch = "x86_64") =>
    pendingBinaryChecks(sql, { bioc_version: "3.30", r_minor: "4.9", arch, distro: "resolute", image });
  const pending = await q();
  assert.deepEqual(pending.map((p) => [p.package, p.version, p.sha256]),
    [["aUser", "1.0", hex("bc-aUser")], ["mMid", "1.0", hex("bc-mMid")], ["old", "2.0", hex("bc-old-2")], ["zDep", "1.0", hex("bc-zDep")]]);
  assert.deepEqual(pending[0], { package: "aUser", version: "1.0", repo: "bioc", sha256: hex("bc-aUser"), filename: "x.tar.gz",
    desc: { Imports: "zDep (>= 1.0), stats", LinkingTo: "zDep" } });
  assert.deepEqual((await q(IMG, "arm64")).map((p) => p.package), ["zDep"]);

  // Recorded for one image: gone from its queue, still in another's; the newest row is load_ok.
  await assert.rejects(recordBinaryChecks(sql, IMG, "devel", "x86_64",
    [{ sha256: hex("bc-zDep"), ok: true, detail: null }, { sha256: hex("bc-src-zDep_1.0"), ok: true, detail: null }]),
  (e) => e instanceof UnknownBinaries && /bc-src|not a published Linux binary/.test((e as Error).message));
  assert.equal((await q()).length, 4, "a refused call records nothing");
  assert.deepEqual(await recordBinaryChecks(sql, IMG, "devel", "x86_64", [
    { sha256: hex("bc-zDep"), ok: true, detail: null }, { sha256: hex("bc-mMid"), ok: false, detail: "error: libfoo.so" },
  ]), [["3.30", "bioc"]]);
  assert.deepEqual((await q()).map((p) => p.package), ["aUser", "old"]);
  assert.equal((await q(IMG2)).length, 4);
  const loaded = async (pkg: string) =>
    (await repoRows(sql, "3.30", "bioc")).find((r) => r.package === pkg)!.binaries.find((b) => b.arch === "x86_64" && b.r_minor === "4.9")!;
  assert.deepEqual([(await loaded("zDep")).load_ok, (await loaded("mMid")).load_ok, (await loaded("aUser")).load_ok], [true, false, null]);
  assert.equal((await loaded("aUser")).check, "WARNING");
  // Checked again in the same image: replaced. In a newer image: that row decides.
  await recordBinaryChecks(sql, IMG, "devel", "x86_64", [{ sha256: hex("bc-mMid"), ok: true, detail: null }]);
  assert.equal((await loaded("mMid")).load_ok, true);
  await recordBinaryChecks(sql, IMG2, "devel", "x86_64", [{ sha256: hex("bc-mMid"), ok: false, detail: "x" }]);
  assert.equal((await loaded("mMid")).load_ok, false);
  const [row] = await db.sql`select image_tag, arch, detail from binary_checks where sha256 = ${hex("bc-mMid")} and image = ${IMG2}`;
  assert.deepEqual({ ...row }, { image_tag: "devel", arch: "x86_64", detail: "x" });
});
