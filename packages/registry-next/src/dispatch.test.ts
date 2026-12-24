import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { connect } from "./db.ts";
import {
  BINARY_CHECK, CHECKS_PUBLISH, MIN_GAP, SAFETY_NET, binaryCheckDue, checksPublishDue, dispatchBinaryCheck,
  dispatchChecksPublish, dispatchWorkflow,
} from "./dispatch.ts";
import { markDue, publish, putCasObject, putPackageVersion, recordBinaryChecks, setBiocVersions } from "./store.ts";
import { testDb } from "./testdb.ts";

const NOW = Date.parse("2026-12-16T12:00:00Z");
const ago = (ms: number) => new Date(NOW - ms);

test("binaryCheckDue: binaries pending and no dispatch within MIN_GAP", () => {
  assert.equal(binaryCheckDue(3, undefined, NOW), true, "never dispatched");
  assert.equal(binaryCheckDue(0, undefined, NOW), false, "nothing pending");
  assert.equal(binaryCheckDue(3, { at: ago(MIN_GAP - 1), revisions: {} }, NOW), false, "a run was dispatched recently");
  assert.equal(binaryCheckDue(3, { at: ago(MIN_GAP), revisions: {} }, NOW), true);
});

test("checksPublishDue: a live version's revision moved, or the safety net; never within MIN_GAP", () => {
  const last = (age: number, revisions: Record<string, number> = { "3.24": 5, "3.25": 9 }) => ({ at: ago(age), revisions });
  assert.equal(checksPublishDue({ "3.24": 5 }, undefined, NOW), true, "never dispatched");
  assert.equal(checksPublishDue({ "3.24": 5, "3.25": 9 }, last(MIN_GAP), NOW), false, "nothing moved");
  assert.equal(checksPublishDue({ "3.24": 5, "3.25": 10 }, last(MIN_GAP), NOW), true, "devel moved");
  assert.equal(checksPublishDue({ "3.24": 5, "3.25": 9, "3.26": 1 }, last(MIN_GAP), NOW), true, "a new live version");
  assert.equal(checksPublishDue({ "3.24": 5, "3.25": 10 }, last(MIN_GAP - 1), NOW), false, "dispatched recently");
  assert.equal(checksPublishDue({ "3.24": 5, "3.25": 9 }, last(SAFETY_NET), NOW), true, "the safety net");
});

test("dispatchWorkflow posts a workflow_dispatch on main and throws on refusal", async () => {
  const calls: [string, RequestInit][] = [];
  const f = (async (url: string, init: RequestInit) => {
    calls.push([url, init]);
    return new Response(null, { status: calls.length === 1 ? 204 : 403 });
  }) as unknown as typeof fetch;
  await dispatchWorkflow("tok", BINARY_CHECK, { bioc_version: "3.25" }, f);
  assert.equal(calls[0][0],
    "https://api.github.com/repos/seandavi/bioc-infrastructure/actions/workflows/registry-next-binary-check.yml/dispatches");
  assert.equal(calls[0][1].method, "POST");
  assert.equal((calls[0][1].headers as Record<string, string>).authorization, "Bearer tok");
  assert.deepEqual(JSON.parse(calls[0][1].body as string), { ref: "main", inputs: { bioc_version: "3.25" } });
  await assert.rejects(dispatchWorkflow("tok", CHECKS_PUBLISH, {}, f), /HTTP 403/);
});

const db = await testDb();
const sql = connect({ HYPERDRIVE: { connectionString: db.url } });
after(async () => { await sql.end(); await db.close(); });
const hex = (s: string) => createHash("sha256").update(s).digest("hex");

// A fetch that records each dispatch and answers `status`.
function github(status = 204) {
  const sent: { workflow: string; inputs: unknown }[] = [];
  const f = (async (url: string, init: RequestInit) => {
    sent.push({ workflow: url.split("/").at(-2)!, inputs: JSON.parse(init.body as string).inputs });
    return new Response(null, { status });
  }) as unknown as typeof fetch;
  return { f, sent };
}
const env = { GITHUB_DISPATCH_TOKEN: "tok\n" };

async function put(pkg: string, bioc_version: string, binaries = false) {
  const sha = hex(`src-${pkg}-${bioc_version}`);
  await putCasObject(sql, { sha256: sha, size_bytes: 1 });
  await putPackageVersion(sql, { src_sha256: sha, package: pkg, version: "1.0",
    description: { Package: pkg, Version: "1.0", License: "MIT", NeedsCompilation: "yes" } });
  const bin = binaries ? await Promise.all(["x86_64", "arm64"].map(async (arch) => {
    const b = hex(`bin-${pkg}-${arch}`);
    await putCasObject(sql, { sha256: b, size_bytes: 1 });
    return { os: "linux", r_minor: "4.6", arch, distro: "resolute", filename: "x.tar.gz", sha256: b, check: "OK" };
  })) : undefined;
  await publish(sql, { bioc_version, repo: "bioc", src_sha256: sha, origin: "r-universe", archs: ["linux"], binaries: bin });
}

test("without GITHUB_DISPATCH_TOKEN nothing is read or dispatched", async () => {
  const gh = github();
  assert.deepEqual(await dispatchBinaryCheck({}, sql, gh.f, NOW), { status: "skipped" });
  assert.deepEqual(await dispatchChecksPublish({ GITHUB_DISPATCH_TOKEN: " " }, sql, gh.f, NOW), { status: "skipped" });
  assert.equal(gh.sent.length, 0);
});

test("dispatchBinaryCheck: the devel version's unchecked binaries, at most once per MIN_GAP", async () => {
  await setBiocVersions(sql,
    `release_version: "3.24"\ndevel_version: "3.25"\nr_ver_for_bioc_ver:\n  "3.23": "4.5"\n  "3.24": "4.6"\n  "3.25": "4.6"\n`);
  const gh = github();
  await put("rel", "3.24", true);
  assert.deepEqual(await dispatchBinaryCheck(env, sql, gh.f, NOW), { status: "not_due", counts: { pending: 0, dispatched: 0 } },
    "release binaries are not the workflow's");
  await put("dev", "3.25", true);
  assert.deepEqual(await dispatchBinaryCheck(env, sql, gh.f, NOW), { status: "dispatched", counts: { pending: 2, dispatched: 1 } });
  assert.deepEqual(gh.sent, [{ workflow: BINARY_CHECK, inputs: { bioc_version: "3.25" } }]);
  assert.equal((await dispatchBinaryCheck(env, sql, gh.f, NOW + MIN_GAP - 1)).status, "not_due", "a run was just dispatched");
  // Checked in the newest image on x86_64: one binary left.
  const IMG = `bioconductor/bioconductor_docker@sha256:${"1".repeat(64)}`;
  await recordBinaryChecks(sql, IMG, "devel", "x86_64", [{ sha256: hex("bin-dev-x86_64"), ok: true, detail: null }]);
  assert.deepEqual(await dispatchBinaryCheck(env, sql, gh.f, NOW + MIN_GAP), { status: "dispatched", counts: { pending: 1, dispatched: 1 } });
  await recordBinaryChecks(sql, IMG, "devel", "arm64", [{ sha256: hex("bin-dev-arm64"), ok: true, detail: null }]);
  assert.equal((await dispatchBinaryCheck(env, sql, gh.f, NOW + 3 * MIN_GAP)).status, "not_due", "all checked");
  assert.equal(gh.sent.length, 2);
});

// As if the cron had written every repository's files (due.ts).
const written = () => sql`update repo_writes set written = wanted`;

test("dispatchChecksPublish: when a live version's revision moved; a refused dispatch is not recorded", async () => {
  const gh = github();
  await written();
  assert.equal((await dispatchChecksPublish(env, sql, gh.f, NOW)).status, "dispatched", "never dispatched");
  assert.equal((await dispatchChecksPublish(env, sql, gh.f, NOW + MIN_GAP)).status, "not_due", "nothing moved");
  await put("old", "3.23");
  assert.equal((await dispatchChecksPublish(env, sql, gh.f, NOW + MIN_GAP)).status, "not_due", "3.23 is not live");
  await put("new", "3.25");
  await written();
  const refused = github(401);
  await assert.rejects(dispatchChecksPublish(env, sql, refused.f, NOW + MIN_GAP), /HTTP 401/);
  assert.equal((await dispatchChecksPublish(env, sql, gh.f, NOW + MIN_GAP)).status, "dispatched", "3.25 moved, retried");
  assert.equal((await dispatchChecksPublish(env, sql, gh.f, NOW + MIN_GAP + SAFETY_NET)).status, "dispatched", "the safety net");
  assert.deepEqual(gh.sent.map((s) => s.workflow), [CHECKS_PUBLISH, CHECKS_PUBLISH, CHECKS_PUBLISH]);
});

test("dispatchChecksPublish: a revision whose files are not written is neither dispatched for nor taken for done", async () => {
  await sql`truncate workflow_dispatches`;
  await written();
  const gh = github(), at = (n: number) => dispatchChecksPublish(env, sql, gh.f, NOW + n * MIN_GAP).then((r) => r.status);
  assert.equal(await at(0), "dispatched");
  await put("late", "3.25");
  assert.equal(await at(1), "not_due", "the pages would be built from the files of before");
  await sql`update repo_writes set written = wanted where bioc_version = '3.24'`;
  // The other version's moves meanwhile and is dispatched for, and so does the safety net: 3.25's stays to be done.
  await sql`update version_revisions set revision = revision + 1 where bioc_version = '3.24'`;
  assert.equal(await at(2), "dispatched");
  assert.equal(await at(8), "dispatched", "the safety net");
  await written();
  assert.equal(await at(9), "dispatched", "3.25's, now that the files are there");
  assert.equal(await at(10), "not_due");
  // 3.25 is due for something else than a revision, which was dispatched for: that stays known.
  await markDue(sql, [["3.25", "bioc"]]);
  await sql`update version_revisions set revision = revision + 1 where bioc_version = '3.24'`;
  await sql`update repo_writes set written = wanted where bioc_version = '3.24'`;
  assert.equal(await at(11), "dispatched");
  await written();
  assert.equal(await at(12), "not_due");
});
