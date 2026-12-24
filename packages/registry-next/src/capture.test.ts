import { test, after } from "node:test";
import assert from "node:assert/strict";
import { OutOfSubrequests, buildManifest, captureLog, drain, fetchCheckLogs, isLogEntry, logBuild, metered, parseZipCentral, withoutLongLines } from "./capture.ts";
import { testDb } from "./testdb.ts";
import { testBucket } from "./testr2.ts";
import { randomBytes } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { PART_BYTES, putGzipStream } from "./compress.ts";

const db = await testDb();
after(() => db.close());

// A real zip built by `zip -X`: a deflated log, a deflated "tarball" standing in
// for the built package, and a stored entry. 412 bytes, so it doubles as the
// short-file case where the whole archive is smaller than the tail slab.
const FIXTURE_ZIP =
  "UEsDBBQAAAAIAKN8D12BzVauMgAAAEQBAAAWAAAAUGtnLlJjaGVjay8wMGNoZWNrLmxvZ9NSSM5ITc7OzEtXSK1I" +
  "zC3ISS1W0NPTU3ANCvIP4goqzctDkUpLzMxJTeHSGtWFpAsAUEsDBBQAAAAIAKN8D10TLUMbBwAAACwBAAAQAAAA" +
  "UGtnXzEuMC4wLnRhci5nequoGAXEAgBQSwMECgAAAAAAo3wPXeKcU6UHAAAABwAAAAsAAABwa2dkYXRhLnR4dHN0" +
  "b3JlZApQSwECHgMUAAAACACjfA9dgc1WrjIAAABEAQAAFgAAAAAAAAABAAAAoIEAAAAAUGtnLlJjaGVjay8wMGNo" +
  "ZWNrLmxvZ1BLAQIeAxQAAAAIAKN8D10TLUMbBwAAACwBAAAQAAAAAAAAAAEAAACggWYAAABQa2dfMS4wLjAudGFy" +
  "Lmd6UEsBAh4DCgAAAAAAo3wPXeKcU6UHAAAABwAAAAsAAAAAAAAAAAAAAKCBmwAAAHBrZ2RhdGEudHh0UEsFBgAA" +
  "AAADAAMAuwAAAMsAAAAAAA==";
const zip = Uint8Array.from(atob(FIXTURE_ZIP), (c) => c.charCodeAt(0));

test("parseZipCentral reads the directory without the rest of the archive", () => {
  const entries = parseZipCentral(zip, 0)!;
  assert.deepEqual(entries.map((e) => e.name),
    ["Pkg.Rcheck/00check.log", "Pkg_1.0.0.tar.gz", "pkgdata.txt"]);
  assert.deepEqual(entries.map((e) => [e.method, e.compressed, e.size, e.offset]),
    [[8, 50, 324, 0], [8, 7, 300, 102], [0, 7, 7, 155]], "deflated and stored both read");

  // The built package is ~99% of a real artifact and must not be fetched.
  assert.deepEqual(entries.filter((e) => isLogEntry(e.name)).map((e) => e.name),
    ["Pkg.Rcheck/00check.log", "pkgdata.txt"]);

  // The point of the whole thing: given only the tail, the offsets still resolve,
  // so the caller can range-fetch the entries it wants out of a 7.6MB archive.
  const from = 150; // directory starts at 203, so this slab holds it and nothing else
  const fromTail = parseZipCentral(zip.subarray(from), from)!;
  assert.deepEqual(fromTail.map((e) => e.offset), [0, 102, 155]);

  // A slab that misses part of the directory must say so rather than return half
  // of it — the caller re-fetches a larger one.
  assert.equal(parseZipCentral(zip.subarray(340), 340), null, "directory truncated");
  assert.equal(parseZipCentral(zip.subarray(0, 100), 0), null, "no end-of-directory record");
});

// Shaped like the real thing: GHA prefixes every line with a timestamp, the image
// digest is printed away from the image name, and dependencies appear only as
// tarball URLs. Verified against two real job logs (11 and 126 deps).
const JOB_LOG = [
  "2026-07-31T12:43:40.1Z ##[group]Run docker pull ghcr.io/r-universe-org/build-source:latest",
  "2026-07-31T12:43:41.2Z latest: Pulling from r-universe-org/build-source",
  "2026-07-31T12:43:47.3Z Digest: sha256:" + "b9".repeat(32),
  "2026-07-31T12:43:50.1Z trying URL 'https://p3m.dev/all/__linux__/resolute/latest/src/contrib/abind_1.4-8.tar.gz'",
  "2026-07-31T12:43:51.2Z trying URL 'https://p3m.dev/all/__linux__/resolute/latest/src/contrib/bit64_4.8.2.tar.gz'",
  "2026-07-31T12:43:52.3Z trying URL 'https://bioc.r-universe.dev/bin/linux/resolute-x86_64/4.6/src/contrib/msa_1.45.1.tar.gz'",
  // Only Linux installs from source. Windows and macOS pull binaries, and missing
  // these left 52% of jobs with no dependency versions at all.
  "2026-07-31T12:43:53.4Z trying URL 'https://cloud.r-project.org/bin/windows/contrib/4.7/utf8_1.2.6.zip'",
  "2026-07-31T12:43:54.5Z trying URL 'https://cloud.r-project.org/bin/macosx/big-sur-arm64/contrib/4.6/pillar_1.11.1.tgz'",
  "2026-07-31T12:44:01.9Z * DONE (abind)",
].join("\n");

test("withoutLongLines drops the long lines and keeps the rest as it was", () => {
  const cases: [string, string][] = [["", ""], ["ab\n\ncd", "ab\n\ncd"], ["long\nab\n", "ab\n"], ["ab\nlong\ncd", "ab\ncd"],
    ["ab\nlong", "ab\n"], ["long\nlong\nabc\nlong\n", "abc\n"], ["long", ""]];
  for (const [text, want] of cases) assert.equal(withoutLongLines(text, 3), want, JSON.stringify(text));
  const empty = "\n".repeat(16_000_000), before = process.memoryUsage().heapUsed;
  assert.equal(withoutLongLines(empty).length, empty.length);
  assert.ok(process.memoryUsage().heapUsed - before < 32_000_000, "millions of lines are not listed");
});

test("buildManifest recovers the image and resolved dependency versions", () => {
  const m = buildManifest(JOB_LOG);
  assert.equal(m.image, `ghcr.io/r-universe-org/build-source@sha256:${"b9".repeat(32)}`,
    "pinned by digest, not by the :latest tag it was pulled with");
  assert.deepEqual(m.deps,
    { abind: "1.4-8", bit64: "4.8.2", msa: "1.45.1", utf8: "1.2.6", pillar: "1.11.1" },
    "source .tar.gz, Windows .zip and macOS .tgz all parse");
  assert.deepEqual(m.repos, [
    "https://bioc.r-universe.dev",
    "https://cloud.r-project.org",
    "https://p3m.dev/all/__linux__/resolute/latest",
  ]);

  // A log with no install section must not claim the build had no dependencies —
  // captureLog uses this emptiness to decide not to write a manifest at all.
  const none = buildManifest("2026-07-31T12:43:40.1Z nothing to see");
  assert.equal(none.image, undefined);
  assert.deepEqual(none.deps, {});
  assert.deepEqual(none.repos, []);

  // A line made to be slow to search is not searched: this one took a second, and grows with its square.
  const from = Date.now();
  assert.deepEqual(buildManifest(`https://a${"/src/a".repeat(1_000_000)}\n${JOB_LOG}`), m);
  assert.ok(Date.now() - from < 2_000);

  // An image with no digest line is not a pin, so it is not recorded as one.
  assert.equal(buildManifest("pulled ghcr.io/r-universe-org/build-source:latest").image, undefined);

  // Windows and macOS run on GitHub-hosted runners, not in a container, so there
  // is no digest. The runner image is the only environment they can be pinned to,
  // and without this fallback half the jobs would record none at all.
  const hosted = [
    "2026-07-31T12:43:40.1Z ##[group]Runner Image",
    "2026-07-31T12:43:40.2Z Image: windows-2025-vs2026",
    "2026-07-31T12:43:40.3Z Version: 20260628.158.1",
    "2026-07-31T12:43:41.1Z trying URL 'https://cloud.r-project.org/bin/windows/contrib/4.7/utf8_1.2.6.zip'",
  ].join("\n");
  const h = buildManifest(hosted);
  assert.equal(h.image, "windows-2025-vs2026@20260628.158.1");
  assert.deepEqual(h.deps, { utf8: "1.2.6" });
});

// The head of a failed build's log, as r-universe's workflow prints its inputs (#316: BAGS's job
// 140433444047). The variables are printed as JSON, then again in each step's env.
const SHA = "4f226cbef5b9629f4ed5a8b90dbeb9db8fae3158";
const failedLog = (branch: string, ref = SHA) => [
  "2026-11-27T09:55:13.2877026Z ##[group] Inputs",
  "2026-11-27T09:55:13.2878104Z   universe: bioc-release",
  "2026-11-27T09:55:13.2879270Z   repository: https://github.com/bioc/BAGS",
  `2026-11-27T09:55:13.2880641Z   ref: ${ref}`,
  "2026-11-27T09:55:13.2885514Z   variables: {",
  `  "UPSTREAMBRANCH": "${branch}",`,
  '  "PKGTYPE": "",',
  "}",
  `2026-11-27T09:56:59.5432265Z   UPSTREAMBRANCH: ${branch}`,
  '2026-11-27T09:57:48.7187814Z ##[command]/usr/bin/docker run -e "UPSTREAMBRANCH" -e "PKGTYPE" ghcr.io/r-universe-org/build-source',
  `2026-11-27T09:57:48.9806243Z CommitRef: ${ref}`,
].join("\n");

test("logBuild: the commit and branch a job's own log names; empty is devel only in the bioc universe", () => {
  assert.deepEqual(logBuild(failedLog("RELEASE_3_24"), "bioc-release"), { ref: SHA, branch: "RELEASE_3_24" });
  assert.deepEqual(logBuild(failedLog(""), "bioc"), { ref: SHA, branch: "devel" });
  assert.deepEqual(logBuild(failedLog(""), "bioc-release"), { ref: SHA, branch: null });
  assert.deepEqual(logBuild(JOB_LOG, "bioc"), { ref: null, branch: null }, "a log without the inputs says nothing");
});

// ---------- a stand-in for GitHub ----------

const API = "https://api.github.com/repos/r-universe";
const BLOB = "https://blob.example/artifact.zip";
// Per URL: a status, a log body (with its length, as GitHub sends it), or the fixture zip behind a
// redirect. `blobFails` gives the blob host a status for a request, by "HEAD" or by range start.
// Every call is recorded.
const gh: Record<string, number | string> = {};
const blobFails: Record<string, number> = {};
const calls: string[] = [];
const github = (async (u: string, init: RequestInit = {}) => {
  const method = init.method ?? "GET";
  const range = new Headers(init.headers).get("range");
  calls.push(`${method} ${u}${range ? ` ${range}` : ""}`);
  if (u === BLOB) {
    const [, a, b] = /^bytes=(\d+)-(\d+)$/.exec(range ?? "") ?? [];
    const fail = blobFails[method === "HEAD" ? "HEAD" : a];
    if (fail) return new Response("", { status: fail });
    if (method === "HEAD") return new Response(null, { headers: { "content-length": String(zip.length) } });
    return new Response(zip.slice(Number(a), Number(b) + 1), { status: 206 });
  }
  const g = gh[u];
  if (g === "zip") return new Response(null, { status: 302, headers: { location: BLOB } });
  if (typeof g === "string") return new Response(g, { headers: { "content-length": String(Buffer.byteLength(g)) } });
  return new Response("", { status: g ?? 404 });
}) as typeof fetch;

test("fetchCheckLogs: the text entries out of the artifact by range, never the built package", async () => {
  gh[`${API}/bioc/actions/artifacts/77/zip`] = "zip";
  calls.length = 0;
  const logs = (await fetchCheckLogs("bioc", "77", "t", github))!;
  assert.deepEqual(Object.keys(logs), ["00check.log", "pkgdata.txt"]);
  assert.match(logs["00check.log"], /^\* checking examples \.\.\. ERROR\n/);
  assert.equal(logs["00check.log"].length, 324);
  assert.equal(logs["pkgdata.txt"], "stored\n");
  assert.ok(!calls.some((c) => c.includes("bytes=102-")), "the tarball entry is not fetched");
  assert.equal(await fetchCheckLogs("bioc", "78", "t", github), null, "404: expired");
  gh[`${API}/bioc/actions/artifacts/79/zip`] = 500;
  await assert.rejects(fetchCheckLogs("bioc", "79", "t", github), /no redirect \(HTTP 500\)/);
});

test("fetchCheckLogs: a failure at the blob host throws, never null (gone) or an entry short (partial)", async () => {
  gh[`${API}/bioc/actions/artifacts/77/zip`] = "zip";
  // The directory's slab starts at 0 (the fixture is smaller than it), and 00check.log is entry 0
  // too, so the stored entry at 155 stands for "an entry".
  for (const [at, status, what] of [["HEAD", 503, /HEAD HTTP 503/], ["0", 500, /directory HTTP 500/],
    ["155", 429, /pkgdata\.txt HTTP 429/]] as const) {
    blobFails[at] = status;
    try { await assert.rejects(fetchCheckLogs("bioc", "77", "t", github), what, at); } finally { delete blobFails[at]; }
  }
  const down = (async () => { throw new TypeError("fetch failed"); }) as typeof fetch;
  await assert.rejects(fetchCheckLogs("bioc", "77", "t", down), /fetch failed/, "network");
  // Terminal: an artifact the blob host reports no length for.
  const lengthless = (async (u: string, init: RequestInit = {}) =>
    init.method === "HEAD" ? new Response(null) : github(u, init)) as typeof fetch;
  assert.equal(await fetchCheckLogs("bioc", "77", "t", lengthless), null);
});

test("captureLog: a log without a length is retried, not read as text", async () => {
  const { bucket, objects } = testBucket();
  const lengthless = (async () => new Response(JOB_LOG)) as unknown as typeof fetch;
  await assert.rejects(captureLog(bucket, "bioc", "6", "t", lengthless), /no content-length/);
  const bad = (async () => new Response(JOB_LOG, { headers: { "content-length": "12x" } })) as unknown as typeof fetch;
  await assert.rejects(captureLog(bucket, "bioc", "6", "t", bad), /no content-length/);
  assert.equal(objects.size, 0);
});

test("metered: every fetch, redirect hop and R2 call is counted, and the cap is never passed", async () => {
  const { bucket } = testBucket();
  const m = metered(bucket, github, 4);
  await m.bucket.put("k", "v");
  await m.fetch(`${API}/bioc/actions/artifacts/77/zip`, { redirect: "manual" });
  assert.equal(m.used(), 2);
  await m.fetch(`${API}/bioc/actions/jobs/1/logs`); // followed: the API and its redirect
  assert.equal(m.left(), 0);
  calls.length = 0;
  await assert.rejects(m.bucket.head("k"), /budget of 4 spent/);
  await assert.rejects(m.fetch(BLOB, { method: "HEAD" }), /budget of 4 spent/);
  assert.deepEqual(calls, [], "not made");
});

// `bucket`, with the names of the calls that reach it, those on its multipart uploads included.
function recorded(bucket: R2Bucket) {
  const made: string[] = [];
  const on = <T extends object>(o: T): T => new Proxy(o, {
    get(t, p) {
      const v = Reflect.get(t, p);
      return typeof v !== "function" ? v : async (...a: unknown[]) => {
        made.push(String(p));
        const r = await v.apply(t, a);
        return p === "createMultipartUpload" ? on(r) : r;
      };
    },
  });
  return { made, bucket: on(bucket) };
}

test("metered: a log streamed in several parts is charged for every call its upload makes", async () => {
  const { bucket, objects } = testBucket();
  const r = recorded(bucket);
  const whole = JOB_LOG + "\n" + randomBytes(18_000_000).toString("base64"); // 24 MB, 18 MB gzipped
  const m = metered(r.bucket, (async () => new Response(whole, { headers: { "content-length": String(whole.length) } })) as unknown as typeof fetch);
  await captureLog(m.bucket, "bioc", "9", "t", m.fetch, m.left);
  assert.deepEqual(r.made, ["createMultipartUpload", "uploadPart", "uploadPart", "uploadPart", "complete", "put"]);
  assert.equal(m.used(), 2 + r.made.length, "the API, its redirect, and each R2 call");
  assert.equal(stored(objects.get("logs/bioc/9.txt")!), whole);
});

test("metered: the budget running out part way through an upload still aborts it", async () => {
  const { bucket, objects } = testBucket();
  const r = recorded(bucket), m = metered(r.bucket, github, 3);
  const body = new Blob([randomBytes(5_000)]).stream();
  await assert.rejects(putGzipStream(m.bucket, "k", body, {}, 1024), OutOfSubrequests);
  assert.deepEqual(r.made, ["createMultipartUpload", "uploadPart", "uploadPart", "abort"]);
  assert.equal(m.used(), 4, "the abort is counted, past the cap");
  assert.equal(objects.size, 0);
});

// A stored capture's text: gzip since #182.
const stored = (o: { bytes: Uint8Array; httpMetadata: Record<string, string> }) => {
  assert.equal(o.httpMetadata.contentEncoding, "gzip");
  return gunzipSync(o.bytes).toString();
};

test("captureLog: a log is stored gzipped, marked so, under the same key", async () => {
  const { bucket, objects } = testBucket();
  const f = (async () => new Response(JOB_LOG, { headers: { "content-length": String(JOB_LOG.length) } })) as unknown as typeof fetch;
  const saved = await captureLog(bucket, "bioc", "4", "t", f), o = objects.get("logs/bioc/4.txt")!;
  assert.deepEqual(saved, { text: JOB_LOG, bytes: o.bytes.length, env_bytes: objects.get("builds/bioc/4.json")!.bytes.length });
  assert.equal(o.httpMetadata.contentType, "text/plain; charset=utf-8");
  assert.equal(stored(o), JOB_LOG);
  assert.ok(o.bytes.length < JOB_LOG.length);
});

test("captureLog: a log over the text ceiling is streamed to R2 gzipped, and its manifest read from the head", async () => {
  const { bucket, objects } = testBucket();
  const whole = JOB_LOG + "\n" + "warning: ignoring attributes\n".repeat(600_000); // ~17 MB
  const big = (async () => new Response(whole, { headers: { "content-length": String(whole.length) } })) as unknown as typeof fetch;
  const head = await captureLog(bucket, "bioc", "5", "t", big);
  assert.equal(head!.bytes, objects.get("logs/bioc/5.txt")!.bytes.length);
  assert.equal(head!.text, whole.slice(0, 8_000_000), "the head it kept as it streamed");
  assert.equal(stored(objects.get("logs/bioc/5.txt")!), whole);
  assert.deepEqual(JSON.parse(new TextDecoder().decode(objects.get("builds/bioc/5.json")!.bytes)), buildManifest(JOB_LOG));

  // A body shorter than its content-length stores nothing, as FixedLengthStream did.
  const short = (async () => new Response(whole, { headers: { "content-length": String(whole.length + 1) } })) as unknown as typeof fetch;
  await assert.rejects(captureLog(bucket, "bioc", "7", "t", short), /bytes, content-length/);
  assert.ok(!objects.has("logs/bioc/7.txt"));

  // Its parts are counted before it streams: not enough left is OutOfSubrequests, and nothing stored.
  await assert.rejects(captureLog(bucket, "bioc", "8", "t", big, () => 4), OutOfSubrequests);
  assert.ok(!objects.has("logs/bioc/8.txt"));
});

// ---------- drain, against the database ----------

const queue = async () => (await db.sql`select job::int, kind, status, attempts, last_error,
  round(extract(epoch from next_attempt_at - now()) / 60)::int as wait_min, done_at is not null as done
  from capture_queue order by job, kind`).map((r) => ({ ...r }));
const enqueue = (job: number, kind: string, o: { artifact?: string; expires?: string; universe?: string } = {}) =>
  db.sql`insert into capture_queue (universe, job, kind, artifact, expires_at)
    values (${o.universe ?? "bioc"}, ${job}, ${kind}, ${o.artifact ?? null}, ${o.expires ?? null})`;

test("drain: without a token it does nothing and says so", async () => {
  await enqueue(1, "log");
  const { bucket } = testBucket();
  assert.deepEqual(await drain({ BUCKET: bucket }, db.sql, { fetch: github }), { status: "skipped", reason: "no GITHUB_TOKEN" });
  assert.deepEqual(await drain({ BUCKET: bucket, GITHUB_TOKEN: " \n" }, db.sql, { fetch: github }),
    { status: "skipped", reason: "no GITHUB_TOKEN" });
  await db.sql`delete from capture_queue`;
});

test("drain: saved is done, gone upstream is gone, already in the bucket is done without asking", async () => {
  const { bucket, objects } = testBucket();
  await enqueue(10, "log");
  await enqueue(11, "log");
  await enqueue(12, "log", { universe: "bioc-release" });
  await enqueue(10, "check", { artifact: "77" });
  await enqueue(11, "check", { artifact: "78" });
  gh[`${API}/bioc/actions/jobs/10/logs`] = JOB_LOG;
  await bucket.put("logs/bioc-release/12.txt", "copied from the current registry");
  await bucket.put("builds/bioc-release/12.json", "{}");
  calls.length = 0;
  const r = await drain({ BUCKET: bucket, GITHUB_TOKEN: "t\n" }, db.sql, { fetch: github });
  assert.deepEqual(r, { status: "drained", done: 2, gone: 2, present: 1, touched: [] });
  assert.ok(!calls.some((c) => c.includes("/12/")), "job 12 was not asked for");
  assert.deepEqual((await queue()).map((q) => [q.job, q.kind, q.status, q.done]), [
    [10, "check", "done", true], [10, "log", "done", true], [11, "check", "gone", true], [11, "log", "gone", true],
    [12, "log", "done", true],
  ]);
  const size = (key: string) => objects.get(key)!.bytes.length;
  assert.deepEqual((await db.sql`select job::int, kind, bytes::int, env_bytes::int from capture_queue order by job, kind`).map((q) => Object.values(q)), [
    [10, "check", size("checks/bioc/10.json"), null], [10, "log", size("logs/bioc/10.txt"), size("builds/bioc/10.json")],
    [11, "check", null, null], [11, "log", null, null], [12, "log", 32, 2]], "sizes as stored; a copy's too");
  assert.equal(stored(objects.get("logs/bioc/10.txt")!), JOB_LOG);
  assert.ok(objects.has("builds/bioc/10.json"));
  assert.equal(objects.get("checks/bioc/10.json")!.httpMetadata.contentType, "application/json");
  assert.deepEqual(Object.keys(JSON.parse(stored(objects.get("checks/bioc/10.json")!))),
    ["00check.log", "pkgdata.txt"]);
  assert.deepEqual(await drain({ BUCKET: bucket, GITHUB_TOKEN: "t" }, db.sql, { fetch: github }),
    { status: "drained", done: 0, gone: 0, present: 0, touched: [] }, "nothing pending");
  await db.sql`delete from capture_queue`;
});

test("drain: another builder's rows are never taken, whatever their state", async () => {
  const { bucket, objects } = testBucket();
  await db.sql`insert into capture_queue (builder, universe, job, kind, artifact, status, next_attempt_at) values
    ('bioc-package-builder', 'bioc-package-builder', 13, 'log', null, 'pending', now() - interval '1 day'),
    ('bioc-package-builder', 'bioc-package-builder', 13, 'check', '77', 'pending', now() - interval '1 day'),
    ('bioc-package-builder', 'bioc', 14, 'log', null, 'pending', now() - interval '1 day')`;
  calls.length = 0;
  assert.deepEqual(await drain({ BUCKET: bucket, GITHUB_TOKEN: "t" }, db.sql, { fetch: github }),
    { status: "drained", done: 0, gone: 0, present: 0, touched: [] });
  assert.deepEqual([calls, objects.size], [[], 0]);
  assert.equal((await db.sql`select 1 from capture_queue where lease is null and status = 'pending'`).length, 3);
  await db.sql`delete from capture_queue`;
});

test("drain: a failed build's log, as captured, sets its version when the log's commit is the failure's", async () => {
  const { bucket } = testBucket();
  const failed = (job: number, commit: string) => db.sql`insert into job_runs
    (universe, job, package, version, config, "check", commit, failure, first_obs_ts, last_obs_ts)
    values ('bioc-release', ${job}, 'BAGS', '2.54.0', 'source', 'ERROR', ${commit}, true, now(), now())`;
  await failed(60, SHA);
  await failed(61, "c".repeat(40));
  await db.sql`insert into job_runs (universe, job, package, bioc_version, first_obs_ts, last_obs_ts)
    values ('bioc-release', 62, 'BAGS', '3.23', now(), now())`;
  for (const j of [60, 61, 62]) {
    await enqueue(j, "log", { universe: "bioc-release" });
    gh[`${API}/bioc-release/actions/jobs/${j}/logs`] = failedLog("RELEASE_3_24");
  }
  assert.deepEqual(await drain({ BUCKET: bucket, GITHUB_TOKEN: "t" }, db.sql, { fetch: github }),
    { status: "drained", done: 3, gone: 0, present: 0, touched: [] });
  assert.deepEqual((await db.sql`select job::int, bioc_version from job_runs where job in (60, 61, 62) order by job`)
    .map((r) => [r.job, r.bioc_version]), [[60, "3.24"], [61, null], [62, "3.23"]], "another commit: unknown; a build: untouched");
  await db.sql`delete from capture_queue`;
  await db.sql`delete from job_runs`;
});

test("drain: soonest expiry first; a failure stops it, backs that row off and releases the rest", async () => {
  const { bucket } = testBucket();
  await enqueue(20, "log", { expires: "2027-01-03T00:00:00Z" });
  await enqueue(21, "log", { expires: "2027-01-01T00:00:00Z" });
  await enqueue(22, "log");
  await enqueue(23, "log", { expires: "2027-01-02T00:00:00Z" });
  for (const j of [20, 21, 22, 23]) gh[`${API}/bioc/actions/jobs/${j}/logs`] = `log ${j}`;
  gh[`${API}/bioc/actions/jobs/23/logs`] = 403; // rate limited
  calls.length = 0;
  const env = { BUCKET: bucket, GITHUB_TOKEN: "t" };
  const r = await drain(env, db.sql, { fetch: github });
  assert.deepEqual(r, { status: "stopped", done: 1, gone: 0, present: 0, touched: [],
    stopped: { universe: "bioc", job: "23", kind: "log", error: "HTTP 403" } });
  assert.deepEqual(calls, [`GET ${API}/bioc/actions/jobs/21/logs`, `GET ${API}/bioc/actions/jobs/23/logs`]);
  // Minutes until due, for what is still pending.
  assert.deepEqual((await queue()).map((q) => [q.job, q.status, q.attempts, q.last_error, q.status === "pending" ? q.wait_min : null]), [
    [20, "pending", 0, null, 0], [21, "done", 0, null, null], [22, "pending", 0, null, 0], [23, "pending", 1, "HTTP 403", 15],
  ]);
  // The next drain goes on with the rest; 23 is not due yet.
  calls.length = 0;
  assert.deepEqual(await drain(env, db.sql, { fetch: github, logs: 1 }), { status: "drained", done: 1, gone: 0, present: 0, touched: [] });
  assert.deepEqual(calls, [`GET ${API}/bioc/actions/jobs/20/logs`], "a limit of one log, the soonest to expire");
  // Each further failure doubles the wait, up to a day.
  await db.sql`update capture_queue set next_attempt_at = now() where job = 23`;
  await drain(env, db.sql, { fetch: github, logs: 1 });
  assert.deepEqual((await queue()).filter((q) => q.job === 23).map((q) => [q.attempts, q.wait_min]), [[2, 30]]);
  await db.sql`update capture_queue set next_attempt_at = now(), attempts = 9 where job = 23`;
  await drain(env, db.sql, { fetch: github, logs: 1 });
  const [q23] = (await queue()).filter((q) => q.job === 23);
  assert.deepEqual([q23.attempts, q23.wait_min], [10, 24 * 60]);
  assert.deepEqual((await queue()).map((q) => q.status), ["done", "done", "pending", "pending"]);
  await db.sql`delete from capture_queue`;
});

test("drain: a failed build's log comes ahead of the expiry order, in the claim and in the batch", async () => {
  const { bucket } = testBucket();
  // A failure has no expiry, so by expiry alone it would wait behind every other log.
  await enqueue(25, "log", { expires: "2027-01-01T00:00:00Z" });
  await enqueue(26, "log");
  await enqueue(27, "log", { expires: "2027-01-02T00:00:00Z" });
  await db.sql`insert into job_runs (universe, job, package, failure, first_obs_ts, last_obs_ts)
    values ('bioc', 26, 'HMP2Data', true, now(), now())`;
  for (const j of [25, 26, 27]) gh[`${API}/bioc/actions/jobs/${j}/logs`] = `log ${j}`;
  const env = { BUCKET: bucket, GITHUB_TOKEN: "t" };
  calls.length = 0;
  await drain(env, db.sql, { fetch: github, logs: 1 });
  assert.deepEqual(calls, [`GET ${API}/bioc/actions/jobs/26/logs`], "a limit of one log: the failure's");
  await db.sql`update capture_queue set status = 'pending', done_at = null, next_attempt_at = now() where job = 26`;
  // Claimed together, the failure is still taken first (an empty bucket, so each is asked for).
  calls.length = 0;
  await drain({ ...env, BUCKET: testBucket().bucket }, db.sql, { fetch: github });
  assert.deepEqual(calls.map((c) => /jobs\/(\d+)/.exec(c)![1]), ["26", "25", "27"]);
  await db.sql`delete from capture_queue`;
  await db.sql`delete from job_runs`;
});

test("drain: claimed rows are skipped by a concurrent drain", async () => {
  const { bucket } = testBucket();
  await enqueue(30, "log");
  gh[`${API}/bioc/actions/jobs/30/logs`] = "log 30";
  let release!: () => void;
  const held = new Promise<void>((res) => { release = res; });
  const slow = (async (u: string, init?: RequestInit) => { await held; return github(u, init); }) as typeof fetch;
  const env = { BUCKET: bucket, GITHUB_TOKEN: "t" };
  const first = drain(env, db.sql, { fetch: slow });
  await new Promise((res) => setTimeout(res, 50));
  assert.deepEqual(await drain(env, db.sql, { fetch: github }), { status: "drained", done: 0, gone: 0, present: 0, touched: [] });
  release();
  assert.deepEqual(await first, { status: "drained", done: 1, gone: 0, present: 0, touched: [] });
  await db.sql`delete from capture_queue`;
});

test("drain: a drain whose lease ran out changes nothing once another drain or an import settled the row", async () => {
  const { bucket } = testBucket();
  await enqueue(40, "log");
  await enqueue(41, "log");
  gh[`${API}/bioc/actions/jobs/40/logs`] = "log 40";
  let release!: () => void;
  const held = new Promise<void>((res) => { release = res; });
  // Drain A is held at GitHub, which then fails it.
  const slow = (async () => { await held; return new Response("", { status: 502 }); }) as unknown as typeof fetch;
  const env = { BUCKET: bucket, GITHUB_TOKEN: "t" };
  const first = drain(env, db.sql, { fetch: slow, logs: 1 });
  await new Promise((res) => setTimeout(res, 50));
  // Its lease on 40 runs out; drain B takes 40 and saves it, and an import marks 41 done.
  await db.sql`update capture_queue set next_attempt_at = now() - interval '1 hour' where job = 40`;
  assert.deepEqual(await drain(env, db.sql, { fetch: github, logs: 1 }), { status: "drained", done: 1, gone: 0, present: 0, touched: [] });
  await db.sql`update capture_queue set status = 'done', done_at = now(), lease = null where job = 41`;
  release();
  assert.equal((await first).status, "stopped");
  assert.deepEqual((await queue()).map((q) => [q.job, q.status, q.attempts, q.last_error]),
    [[40, "done", 0, null], [41, "done", 0, null]], "A's failure is not recorded against either");
  // And a late success is not recorded over a row that is no longer pending or no longer A's.
  await enqueue(42, "log");
  gh[`${API}/bioc/actions/jobs/42/logs`] = "log 42";
  const held2 = new Promise<void>((res) => { release = res; });
  const slow2 = (async (u: string, init?: RequestInit) => { await held2; return github(u, init); }) as typeof fetch;
  const second = drain(env, db.sql, { fetch: slow2, logs: 1 });
  await new Promise((res) => setTimeout(res, 50));
  await db.sql`update capture_queue set status = 'gone', done_at = now(), lease = null where job = 42`;
  release();
  assert.deepEqual(await second, { status: "drained", done: 1, gone: 0, present: 0, touched: [] });
  assert.deepEqual((await queue()).filter((q) => q.job === 42).map((q) => q.status), ["gone"]);
  assert.equal((await db.sql`select count(*)::int as n from capture_queue where lease is not null`)[0].n, 0);
  await db.sql`delete from capture_queue`;
});

test("drain: the subrequest budget running out releases what is left, without an attempt", async () => {
  const { bucket, objects } = testBucket();
  for (const j of [50, 51, 52]) {
    await enqueue(j, "log");
    gh[`${API}/bioc/actions/jobs/${j}/logs`] = `log ${j}`;
  }
  await enqueue(50, "check", { artifact: "77" });
  gh[`${API}/bioc/actions/artifacts/77/zip`] = "zip";
  const env = { BUCKET: bucket, GITHUB_TOKEN: "t" };
  // A log with no manifest spends 4 (R2 head, the API and its redirect, the put) but needs 6
  // left to start, so 10 is two logs and not a third.
  calls.length = 0;
  assert.deepEqual(await drain(env, db.sql, { fetch: github, budget: 10 }),
    { status: "out_of_subrequests", done: 2, gone: 0, present: 0, touched: [], released: 2 });
  assert.equal(calls.length, 2, "two logs fetched");
  assert.ok(!objects.has("logs/bioc/52.txt"));
  assert.deepEqual((await queue()).map((q) => [q.job, q.kind, q.status, q.attempts, q.status === "pending" ? q.wait_min : null]), [
    [50, "check", "pending", 0, 0], [50, "log", "done", 0, null], [51, "log", "done", 0, null], [52, "log", "pending", 0, 0],
  ]);
  // A check stopped part way writes nothing and is released the same way: R2 head and the API
  // (1 each), HEAD (2, as a fetch that may follow a redirect), and the directory's range is past 5.
  calls.length = 0;
  assert.deepEqual(await drain(env, db.sql, { fetch: github, logs: 0, budget: 5 }),
    { status: "out_of_subrequests", done: 0, gone: 0, present: 0, touched: [], released: 1 });
  assert.deepEqual(calls, [`GET ${API}/bioc/actions/artifacts/77/zip`, `HEAD ${BLOB}`]);
  assert.ok(!objects.has("checks/bioc/50.json"));
  assert.deepEqual((await queue()).filter((q) => q.kind === "check").map((q) => [q.status, q.attempts, q.wait_min]),
    [["pending", 0, 0]]);
  assert.equal((await db.sql`select count(*)::int as n from capture_queue where lease is not null`)[0].n, 0);
  await db.sql`delete from capture_queue`;
});

test("drain: a log that grows gzipped is not saved without its manifest when the budget is one short", async () => {
  const { bucket, objects } = testBucket();
  // Three parts' worth exactly, of bytes gzip can only add to: stored, it takes four.
  const install = Buffer.from(JOB_LOG + "\n"), whole = Buffer.concat([install, randomBytes(3 * PART_BYTES - install.length)]);
  const f = (async () => new Response(whole, { headers: { "content-length": String(whole.length) } })) as unknown as typeof fetch;
  const env = { BUCKET: bucket, GITHUB_TOKEN: "t" };
  await enqueue(70, "log");
  // R2 head, the API and its redirect, the upload's start, four parts and its end, and the manifest: 10.
  assert.deepEqual(await drain(env, db.sql, { fetch: f, budget: 9 }),
    { status: "out_of_subrequests", done: 0, gone: 0, present: 0, touched: [], released: 1 });
  assert.deepEqual([...objects.keys()], [], "neither: the next drain would take the log for a finished capture");
  assert.deepEqual(await drain(env, db.sql, { fetch: f, budget: 10 }), { status: "drained", done: 1, gone: 0, present: 0, touched: [] });
  assert.ok(objects.get("logs/bioc/70.txt")!.bytes.length > 3 * PART_BYTES, "it did grow");
  const [row] = await db.sql`select status, env_bytes::int from capture_queue where job = 70`;
  assert.deepEqual({ ...row }, { status: "done", env_bytes: objects.get("builds/bioc/70.json")!.bytes.length });
  await db.sql`delete from capture_queue`;
});
