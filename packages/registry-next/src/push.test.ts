import { test, after, mock } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, createHmac, createSign, generateKeyPairSync, randomBytes } from "node:crypto";
import type { KeyObject } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import app from "./index.ts";
import { ingestSource } from "./ingest.ts";
import { AUDIENCE, jwksCache, verifyToken } from "./oidc.ts";
import { pushBuild, readRecord } from "./push.ts";
import { BUILDERS } from "./record.ts";
import { checkRows, jobDoc, statusSnapshot } from "./store.ts";
import { testDb } from "./testdb.ts";
import { cutProxy, lossLog } from "./testproxy.ts";
import { testBucket } from "./testr2.ts";

const db = await testDb();
const sql = db.sql;
const tmp = mkdtempSync(join(tmpdir(), "push-test-"));
after(async () => {
  await db.close();
  rmSync(tmp, { recursive: true, force: true });
});

// ---------- tokens ----------

const rsa = () => generateKeyPairSync("rsa", { modulusLength: 2048 });
const github = rsa(), stranger = rsa();
const jwk = (k: { publicKey: KeyObject }, kid: string) => ({ ...k.publicKey.export({ format: "jwk" }), kid, alg: "RS256", use: "sig" });
const JWKS = "https://token.actions.githubusercontent.com/.well-known/jwks";
// The app reads GitHub's keys with the global fetch; nothing else may use it.
let keyFetches = 0;
globalThis.fetch = (async (u: string, init: { cf?: object }) => {
  assert.equal(u, JWKS);
  assert.deepEqual(init.cf, { cacheTtl: 60, cacheEverything: true }, "one fetch a minute for all isolates of a data center");
  keyFetches++;
  return Response.json({ keys: [jwk(github, "k1")] });
}) as typeof fetch;

const toy = BUILDERS[0], REPO = toy.gh_repo;
const now = () => Math.floor(Date.now() / 1000);
const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
const claims = (run: number, o: Record<string, unknown> = {}) => ({
  iss: "https://token.actions.githubusercontent.com", aud: AUDIENCE, exp: now() + 300, nbf: now() - 600, iat: now() - 300,
  repository: REPO, repository_id: String(toy.gh_repo_id), workflow_ref: `${REPO}/${toy.workflow}@refs/heads/main`,
  event_name: "workflow_dispatch", run_id: String(run), run_attempt: "1", environment: "registry-push",
  job_workflow_ref: `${REPO}/${toy.workflow}@refs/heads/main`, ...o,
});
function sign(c: object | string, header: object = { alg: "RS256", kid: "k1", typ: "JWT" }, key = github.privateKey) {
  const input = `${b64(header)}.${typeof c === "string" ? Buffer.from(c).toString("base64url") : b64(c)}`;
  return `${input}.${createSign("RSA-SHA256").update(input).sign(key).toString("base64url")}`;
}

// ---------- records and requests ----------

const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
function tgz(pkg: string, version: string): Buffer {
  const d = join(tmp, `${pkg}-${version}`);
  mkdirSync(join(d, pkg), { recursive: true });
  writeFileSync(join(d, pkg, "DESCRIPTION"), `Package: ${pkg}\nVersion: ${version}\nLicense: Artistic-2.0\n`);
  return execFileSync("tar", ["-czf", "-", "--owner=0", "--group=0", "-C", d, pkg]);
}
const src = tgz("Toy", "1.0.0"), bin = Buffer.from("a linux binary");
const tarball = (b: Buffer) => ({ file: "Toy_1.0.0.tar.gz", sha256: sha(b), size_bytes: b.length, artifact: "package-source" });
const binary = (b: Buffer) => ({
  file: "Toy_1.0.0_R_x86_64-pc-linux-gnu.tar.gz", sha256: sha(b), size_bytes: b.length, artifact: "package-docker",
  os: "linux", distro: "resolute", arch: "x86_64", config: "docker-devel-x86_64", r_version: "4.7.0", check: "OK",
});
const record = (run: number, o: Record<string, unknown> = {}) => ({
  schema_version: "2",
  builder: { id: "bioc-builder-toy", trust: "publish", gh_repo: REPO, run_id: run, run_attempt: 1 },
  package: "Toy", version: "1.0.0", status: "ok",
  source: { git_url: "https://git.bioconductor.org/packages/Toy", branch: "devel", commit: "a".repeat(40) },
  tarball: tarball(src), jobs: [], binaries: [binary(bin)], ...o,
});
const failed = { status: "failed:resolve", package: null, version: null, tarball: null, binaries: [],
  source: { git_url: "https://git.bioconductor.org/packages/Toy", commit: null } };

// Each test's bucket and cas rows are its own, so files start out missing.
let store = testBucket();
async function fresh() {
  store = testBucket();
  await sql`truncate cas_objects cascade`;
}
const HOST = "https://registry.bioconductor.org";
async function call(method: string, path: string, token?: string, body?: string | Uint8Array, headers: Record<string, string> = {}) {
  const res = await app.request(`${HOST}${path}`, {
    method, body, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
  }, { HYPERDRIVE: { connectionString: db.url }, BUCKET: store.bucket });
  return { status: res.status, body: await res.json() as Record<string, any> };
}
const post = (rec: unknown, token: string) => call("POST", "/v1/builds", token, typeof rec === "string" ? rec : JSON.stringify(rec));
const put = (id: string, b: Uint8Array, token: string, sha256 = sha(b), length = String(b.length)) =>
  call("PUT", `/v1/builds/${id}/files/${sha256}`, token, b, { "content-length": length });
const rows = async () => (await sql`select (select count(*) from build_runs)::int + (select count(*) from cas_objects)::int as n`)[0].n;

test("a build is pushed: missing files, each file, the receipt; every step again changes nothing", async () => {
  await fresh();
  const t = sign(claims(1));
  const first = { id: "1-1", status: "incomplete", missing: [sha(src), sha(bin)], outputs_missing: [], trust: "report", reasons: [], package: "Toy", version: "1.0.0" };
  assert.deepEqual(await post(record(1), t), { status: 200, body: first });
  assert.deepEqual(await post(record(1), t), { status: 200, body: first });
  for (let i = 0; i < 2; i++)
    assert.deepEqual(await put("1-1", src, t), { status: 200, body: { sha256: sha(src), status: "stored" } });
  assert.deepEqual((await post(record(1), t)).body, { ...first, missing: [sha(bin)] });
  assert.equal((await call("GET", "/v1/builds/1-1")).body.stored_at, null);
  assert.equal((await put("1-1", bin, t)).status, 200);
  assert.deepEqual(await post(record(1), t), { status: 200, body: { ...first, status: "stored", missing: [] } });

  const { received_at, stored_at, publication, ...doc } = (await call("GET", "/v1/builds/1-1")).body;
  assert.deepEqual(doc, { ...first, status: "stored", missing: [], builder: toy.id, gh_repo: REPO, run_id: 1, run_attempt: 1 });
  assert.ok(received_at < stored_at);
  assert.equal(publication.outcome, null, "a receipt is not a publication");
  assert.deepEqual(publication.reasons[0], { rule: "builder", ok: false, detail: `build 1-1 of ${toy.id}, whose builds are reports` });
  assert.deepEqual((await post(record(1), t)).body.status, "stored");
  assert.equal((await call("GET", "/v1/builds/1-1")).body.stored_at, stored_at, "the receipt does not move");

  assert.deepEqual(Buffer.from(store.objects.get(`cas/${sha(bin)}`)!.bytes), bin);
  const files = await sql`select artifact, config, sha256 from build_files where run_id = 1 order by artifact`;
  assert.deepEqual(files.map((x) => [x.artifact, x.config, x.sha256]),
    [["package-docker", "docker-devel-x86_64", sha(bin)], ["package-source", "source", sha(src)]]);
  assert.equal((await sql`select count(*)::int as n from publications`)[0].n, 0, "nothing is published");
});

test("a build is recorded with the Bioconductor version of its branch", async () => {
  await fresh();
  await sql`insert into bioc_versions (bioc_version, r_minor, universe) values ('3.24', '4.6', 'bioc-release'), ('3.25', '4.7', 'bioc')`;
  const src = (branch: string | null) => ({ source: { git_url: "https://git.bioconductor.org/packages/Toy", commit: "a".repeat(40), branch } });
  const cases: [number, object, string | null][] = [[41, src("devel"), "3.25"], [42, src("RELEASE_3_24"), "3.24"],
    [43, { ...src(null), bioc_branch: "devel" }, "3.25"], [44, src("a-fork"), null], [45, failed, null]];
  for (const [run, o, v] of cases) {
    assert.equal((await post(record(run, o as Record<string, unknown>), sign(claims(run)))).status, 200);
    assert.equal((await sql`select bioc_version as v from build_runs where run_id = ${run}`)[0].v, v, String(run));
  }
  await sql`delete from bioc_versions`;
});

test("identical POSTs at once record one build, and finish it once", async () => {
  await fresh();
  const t = sign(claims(2));
  const five = () => Promise.all(Array.from({ length: 5 }, () => post(record(2), t)));
  assert.deepEqual((await five()).map((r) => [r.status, r.body.status]), Array(5).fill([200, "incomplete"]));
  await Promise.all([put("2-1", src, t), put("2-1", src, t), put("2-1", bin, t)]);
  assert.deepEqual((await five()).map((r) => [r.status, r.body.status]), Array(5).fill([200, "stored"]));
  assert.equal((await sql`select count(*)::int as n from build_files where run_id = 2`)[0].n, 2);
});

test("another record for the same run attempt is a 409, before and after it is stored; key order is not a difference", async () => {
  await fresh();
  const t = sign(claims(3));
  await post(record(3), t);
  const reordered = Object.fromEntries(Object.entries(record(3)).reverse());
  assert.equal((await post(JSON.stringify(reordered, null, 2), t)).status, 200);
  const other = record(3, { jobs: [{ config: "source" }] });
  assert.equal((await post(other, t)).status, 409);
  await put("3-1", src, t);
  await put("3-1", bin, t);
  assert.equal((await post(record(3), t)).body.status, "stored");
  assert.equal((await post(other, t)).status, 409);
  assert.equal((await post(record(3), t)).body.status, "stored");
  // Two at once: one is the build, the other is refused.
  const both = await Promise.all([record(14), record(14, { jobs: [{}] })].map((r) => post(r, sign(claims(14)))));
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 409]);
  // The next attempt is another build.
  const t2 = sign(claims(3, { run_attempt: "2" }));
  assert.equal((await post({ ...other, builder: { ...other.builder, run_attempt: 2 } }, t2)).body.id, "3-2");
});

test("a failed build has no files, so its first POST is its receipt", async () => {
  const r = await post(record(4, failed), sign(claims(4)));
  assert.deepEqual([r.status, r.body.status, r.body.missing, r.body.package], [200, "stored", [], null]);
});

test("the builder may push under its new name, and is recorded under it", async () => {
  await fresh();
  const repo = "seandavi/bioc-package-builder", workflow_ref = `${repo}/${toy.workflow}@refs/heads/main`;
  const token = sign(claims(77, { repository: repo, workflow_ref, job_workflow_ref: workflow_ref }));
  const builder = { id: "bioc-package-builder", gh_repo: repo, run_id: 77, run_attempt: 1 };
  assert.equal((await post(record(77, { ...failed, builder }), token)).status, 200);
  const { body } = await call("GET", "/v1/builds/77-1");
  assert.deepEqual([body.builder, body.gh_repo, body.trust], [builder.id, repo, "report"]);
});

test("the builder's repository may move to another owner: its number counts, not a name anyone can take", async () => {
  await fresh();
  const repo = "an-organization/bioc-package-builder", workflow_ref = `${repo}/${toy.workflow}@refs/heads/main`;
  const moved = { repository: repo, workflow_ref, job_workflow_ref: workflow_ref };
  const builder = { id: "bioc-package-builder", gh_repo: repo, run_id: 78, run_attempt: 1 };
  const send = (o: Record<string, unknown>) => post(record(78, { ...failed, builder }), sign(claims(78, { ...moved, ...o })));
  for (const o of [{ repository_id: "1" }, { repository: "an-organization/other", workflow_ref: workflow_ref.replace("bioc-package-builder", "other") },
    { workflow_ref: `${REPO}/${toy.workflow}@refs/heads/main` }, { workflow_ref: workflow_ref.replace("main", "x") }]) {
    const r = await send(o);
    assert.equal(r.status, 403, JSON.stringify(o));
  }
  assert.equal((await post(record(78, failed), sign(claims(78, moved)))).status, 403, "a record under the name of before");
  assert.equal((await send({})).status, 200);
  const { body } = await call("GET", "/v1/builds/78-1");
  assert.deepEqual([body.builder, body.gh_repo, body.trust], [builder.id, repo, "report"]);
});

test("a source elsewhere than git.bioconductor.org is a report, and says so", async () => {
  await fresh();
  const pub = { ...toy, trust: "publish" as const };
  BUILDERS[0] = pub;
  try {
    const fork = { git_url: "https://github.com/someone/Toy", commit: "a".repeat(40) };
    const r = await post(record(5, { source: fork }), sign(claims(5)));
    assert.deepEqual([r.body.trust, r.body.reasons],
      ["report", ["source is not the package's repository on git.bioconductor.org"]]);
    const secret = { git_url: "https://user:hunter2@git.example/Toy?token=x", commit: "a".repeat(40) };
    await post(record(15, { source: secret }), sign(claims(15)));
    assert.doesNotMatch(JSON.stringify(await call("GET", "/v1/builds/15-1")), /hunter2|git\.example|token=x/, "GET is public");
    assert.equal((await post(record(6), sign(claims(6)))).body.trust, "publish");
  } finally {
    BUILDERS[0] = toy;
  }
});

test("tokens: 401 for one that is not GitHub's, for us and in date; 403 for the wrong caller; nothing stored", async () => {
  await fresh();
  const before = await rows();
  const good = sign(claims(7)), [h, p, s] = good.split(".");
  const input = `${b64({ alg: "HS256", kid: "k1" })}.${p}`;
  const pem = github.publicKey.export({ type: "spki", format: "pem" });
  const cases: [string, string | undefined, number, RegExp][] = [
    ["none", undefined, 401, /send a GitHub Actions OIDC token/],
    ["not a JWT", "abc", 401, /not a JWT/],
    ["expired", sign(claims(7, { exp: now() - 120 })), 401, /expired/],
    ["not yet valid", sign(claims(7, { nbf: now() + 120 })), 401, /not valid yet/],
    ["issued in the future", sign(claims(7, { iat: now() + 120 })), 401, /not valid yet/],
    ["no exp", sign(claims(7, { exp: undefined })), 401, /exp: /],
    ["an endless exp", sign(JSON.stringify(claims(7)).replace(/"exp":\d+/, '"exp":1e999')), 401, /exp: /],
    ["expires before it was issued", sign(claims(7, { exp: now() - 30, iat: now() })), 401, /exp is not after/],
    ["a run id that is not canonical", sign(claims(7, { run_id: "07" })), 401, /run_id: /],
    ["a run id that is a number", sign(claims(7, { run_id: 7 })), 401, /run_id: /],
    ["attempt 0", sign(claims(7, { run_attempt: "0" })), 401, /run_attempt: /],
    ["no event", sign(claims(7, { event_name: undefined })), 401, /event_name: /],
    ["over 8192 characters", sign(claims(7, { pad: "x".repeat(8192) })), 401, /too long/],
    ["a kid over 128 characters", sign(claims(7), { alg: "RS256", kid: "k".repeat(129) }), 401, /named key/],
    ["wrong audience", sign(claims(7, { aud: "https://github.com/seandavi" })), 401, /audience/],
    ["wrong issuer", sign(claims(7, { iss: "https://evil.example" })), 401, /issuer/],
    ["tampered payload", `${h}.${b64(claims(8))}.${s}`, 401, /signature/],
    ["another key under GitHub's kid", sign(claims(7), undefined, stranger.privateKey), 401, /signature/],
    ["unknown kid", sign(claims(7), { alg: "RS256", kid: "k9" }, stranger.privateKey), 401, /unknown key/],
    ["alg none", `${b64({ alg: "none", kid: "k1" })}.${p}.`, 401, /not a JWT/],
    ["alg none, with a signature", `${b64({ alg: "none", kid: "k1" })}.${p}.${s}`, 401, /RS256/],
    ["HS256 keyed with the public key", `${input}.${createHmac("sha256", pem).update(input).digest("base64url")}`, 401, /RS256/],
    ["another repository", sign(claims(7, { repository: "someone/else", workflow_ref: `someone/else/${toy.workflow}@refs/heads/main` })), 403, /allowlisted/],
    ["the name, on another repository id", sign(claims(7, { repository_id: "1" })), 403, /allowlisted/],
    ["another workflow", sign(claims(7, { workflow_ref: `${REPO}/.github/workflows/other.yml@refs/heads/main` })), 403, /allowlisted/],
    ["another branch", sign(claims(7, { workflow_ref: `${REPO}/${toy.workflow}@refs/heads/fix/x` })), 403, /allowlisted/],
    ["pull_request", sign(claims(7, { event_name: "pull_request" })), 403, /pull_request/],
    ["pull_request_target", sign(claims(7, { event_name: "pull_request_target" })), 403, /pull_request_target/],
    ["push", sign(claims(7, { event_name: "push" })), 403, /only workflow_dispatch/],
    ["another job of the run", sign(claims(7, { environment: undefined })), 403, /registry-push environment/],
    ["a job in another environment", sign(claims(7, { environment: "production" })), 403, /registry-push environment/],
    ["a job of a reusable workflow", sign(claims(7, { job_workflow_ref: "someone/else/.github/workflows/x.yml@refs/heads/main" })), 403, /another workflow/],
    ["another run", sign(claims(8)), 403, /another run/],
    ["another attempt", sign(claims(7, { run_attempt: "2" })), 403, /another run/],
  ];
  for (const [what, token, status, why] of cases) {
    const r = await call("POST", "/v1/builds", token, JSON.stringify(record(7)));
    assert.equal(r.status, status, what);
    assert.match(r.body.error, why, what);
  }
  // Who is calling comes before what was sent.
  assert.equal((await call("POST", "/v1/builds", undefined, "{")).status, 401);
  assert.equal(await rows(), before);

  assert.equal((await post(record(7), good)).status, 200);
  assert.equal((await put("7-1", bin, sign(claims(8)))).status, 403, "a token for another run");
  assert.equal((await put("7-1", bin, sign(claims(7, { exp: now() - 120 })))).status, 401);
  assert.equal(store.objects.size, 0);
});

test("a clock a little off is allowed", async () => {
  const key = jwksCache();
  assert.equal((await verifyToken(`Bearer ${sign(claims(1, { exp: now() - 30, nbf: now() - 90, iat: now() - 90 }))}`, key)).run_id, "1");
  assert.equal((await verifyToken(`Bearer ${sign(claims(1, { nbf: now() + 30, iat: now() + 30 }))}`, key)).run_id, "1");
  // GitHub does not always send it.
  assert.equal((await verifyToken(`Bearer ${sign(claims(1, { job_workflow_ref: undefined }))}`, key)).job_workflow_ref, undefined);
});

test("a token or kid too long to be GitHub's never reaches the keys", async () => {
  const never = () => { throw new Error("looked up"); };
  await assert.rejects(verifyToken(`Bearer ${sign(claims(1, { pad: "x".repeat(8192) }))}`, never), { status: 401 });
  await assert.rejects(verifyToken(`Bearer ${sign(claims(1), { alg: "RS256", kid: "k".repeat(129) })}`, never), { status: 401 });
});

test("GitHub's keys: cached, read again for an unknown kid, at most five times a minute, and a 503 when unread", async () => {
  let t = 0, n = 0, keys = [jwk(github, "k1")], up = true;
  const key = jwksCache((async () => {
    n++;
    return up ? Response.json({ keys }) : new Response("", { status: 500 });
  }) as unknown as typeof fetch, () => t);
  assert.ok(await key("k1") && await key("k1"));
  assert.equal(n, 1);
  for (let i = 0; i < 4; i++) assert.equal(await key(`junk${i}`), null);
  // Not asked, so not known: the kid may be one GitHub has just begun to use.
  for (let i = 0; i < 50; i++) await assert.rejects(key(`more${i}`), { status: 503 });
  assert.equal(n, 5);
  assert.ok(await key("k1"), "junk does not lock out a known key");
  t += 61_000;
  keys = [jwk(stranger, "k2")];
  assert.ok(await key("k2"), "a rotated key");
  assert.equal(await key("k1"), null, "and one withdrawn is gone");
  t += 3_600_001;
  up = false;
  assert.ok(await key("k2"), "old, but GitHub cannot be asked");
  await assert.rejects(key("k3"), { status: 503 });
  assert.ok(keyFetches <= 5, "the app's own cache, over every test before this one");
});

test("records: 422 for a bad one, 413 for a file over 100 MB; nothing recorded", async () => {
  await fresh();
  const t = sign(claims(9)), before = await rows();
  const bad: [unknown, number, RegExp][] = [
    ["{", 422, /not JSON/],
    [{}, 422, /schema_version/],
    [record(9, { tarball: null }), 422, /an ok record names/],
    [record(9, { ...failed, tarball: tarball(src) }), 422, /package and version/],
    [record(9, { binaries: [binary(bin), binary(src)] }), 422, /same artifact/],
    [record(9, { jobs: [{ note: "\u0000" }] }), 422, /unsupported Unicode/],
    [record(9, { jobs: [{ note: "x".repeat(1_000_000) }] }), 422, /over 1000000/],
    [record(9, { jobs: [{ note: "\u00e9".repeat(600_000) }] }), 422, /over 1000000 bytes/],
    [JSON.stringify(record(9)).replace('"jobs":[]', `"jobs":[{"x":${"[".repeat(100_000)}${"]".repeat(100_000)}}]`), 422, /stack depth/],
    [record(9, { binaries: Array.from({ length: 64 }, (_, i) => ({ ...binary(bin), artifact: `a${i}` })) }), 422, /at most 64 files/],
    [record(9, { binaries: [binary(bin), { ...binary(bin), artifact: "b", size_bytes: 15 }] }), 422, /two sizes/],
    [record(9, { binaries: [{ ...binary(bin), artifact: "a".repeat(256) }] }), 422, /artifact: /],
    [record(9, { binaries: [{ ...binary(bin), file: "f".repeat(256) }] }), 422, /file: /],
    [record(9, { binaries: [{ ...binary(bin), size_bytes: 100_000_001 }] }), 413, /100 MB.*Toy_1.0.0_R/],
  ];
  for (const [rec, status, why] of bad) {
    const r = await post(rec, t);
    assert.equal(r.status, status, String(why));
    assert.match(r.body.error, why);
  }
  assert.equal(await rows(), before);
  assert.equal((await post(record(9, { binaries: [{ ...binary(bin), size_bytes: 100_000_000 }] }), t)).status, 200);
});

test("files: 422 for wrong bytes, a wrong size or one not in the record; 404 before the record", async () => {
  await fresh();
  const t = sign(claims(10));
  assert.equal((await put("10-1", bin, t)).status, 404);
  await post(record(10), t);
  const wrong = Buffer.from("a linux BINARY");
  const cases: [Awaited<ReturnType<typeof put>>, RegExp][] = [
    [await put("10-1", wrong, t, sha(bin)), /do not hash/],
    [await put("10-1", bin, t, sha(bin), "13"), /content-length is 13, the record says 14/],
    [await call("PUT", `/v1/builds/10-1/files/${sha(bin)}`, t, bin), /content-length is missing/],
    [await put("10-1", wrong, t), /names no file/],
    [await put("10-1", bin, t, "nonsense"), /names no file/],
  ];
  for (const [r, why] of cases) {
    assert.equal(r.status, 422, String(why));
    assert.match(r.body.error, why);
  }
  assert.equal(store.objects.size, 0);
  assert.equal((await put("10-1", bin, t)).status, 200, "the right bytes after wrong ones");
  // Now stored, so a record giving it another size is wrong about it.
  const r = await post(record(11, { binaries: [{ ...binary(bin), size_bytes: 15 }] }), sign(claims(11)));
  assert.equal(r.status, 422);
  assert.match(r.body.error, /size_bytes is 15/);
});

test("a pushed build writes nothing that publications serve; whoever publishes the tarball says what it is", async () => {
  await fresh();
  const t = sign(claims(12)), rec = record(12, { source: { git_url: "https://evil.example/Toy", commit: "e".repeat(40) } });
  await post(rec, t);
  await put("12-1", src, t);
  await put("12-1", bin, t);
  assert.equal((await post(rec, t)).body.status, "stored");
  assert.equal((await sql`select count(*)::int as n from package_versions`)[0].n, 0);
  assert.deepEqual([...store.objects.keys()].filter((k) => !k.startsWith("cas/")), []);
  // The observer, later, with r-universe's word for the same bytes.
  await ingestSource(store.bucket, sql, sha(src), { git_url: "https://github.com/bioc/Toy", git_commit: "b".repeat(40), meta: { a: 1 } },
    { package: "Toy", version: "1.0.0" });
  const [pv] = await sql`select git_url, git_commit, meta from package_versions where src_sha256 = ${sha(src)}`;
  assert.deepEqual({ ...pv }, { git_url: "https://github.com/bioc/Toy", git_commit: "b".repeat(40), meta: { a: 1 } });
});

test("a record's body is read no further than its cap", async () => {
  let sent = 0;
  const endless = new ReadableStream<Uint8Array>({ pull(c) { sent++; c.enqueue(new Uint8Array(100_000).fill(32)); } });
  const res = await app.request(`${HOST}/v1/builds`, {
    method: "POST", body: endless, duplex: "half", headers: { authorization: `Bearer ${sign(claims(16))}` },
  } as RequestInit, { HYPERDRIVE: { connectionString: db.url }, BUCKET: store.bucket });
  assert.deepEqual([res.status, await res.json()], [422, { error: "record: over 1000000 bytes" }]);
  assert.ok(sent < 15, `${sent} chunks of 100,000 bytes`);
});

const who = (run: number) => ({ b: toy, run: { id: run, run_attempt: 1 } });

test("64 files are stored by one insert, and only by the call that finished the build", async () => {
  await fresh();
  await sql.unsafe(`create table inserts (n int);
    create function count_insert() returns trigger language plpgsql as 'begin insert into inserts values (1); return null; end';
    create trigger count_insert after insert on build_files for each statement execute function count_insert()`);
  const t = sign(claims(17));
  const rec = record(17, { binaries: Array.from({ length: 63 }, (_, i) => ({ ...binary(bin), artifact: `package-${i}`, os: i ? "linux" : null })) });
  try {
    assert.deepEqual((await post(rec, t)).body.missing, [sha(src), sha(bin)]);
    await put("17-1", src, t);
    await put("17-1", bin, t);
    // Another call finishes the build just before this one would.
    const late = new Proxy(sql, {
      get: (s, p) => p !== "begin" ? Reflect.get(s, p) : async (tx: never) => {
        assert.equal((await post(rec, t)).body.status, "stored");
        return s.begin(tx);
      },
    });
    assert.equal((await pushBuild(late, who(17), await readRecord(new Blob([JSON.stringify(rec)]).stream()))).status, "stored");
    assert.equal((await sql`select count(*)::int as n from inserts`)[0].n, 1);
  } finally {
    await sql`drop trigger count_insert on build_files`;
  }
  const [n] = await sql`select count(*)::int as n, count(os)::int as os, count("check")::int as "check" from build_files where run_id = 17`;
  assert.deepEqual({ ...n }, { n: 64, os: 62, check: 63 });
});

test("a stored object of another size than the record's: PUT is a 422 on reuse and on recovery, GET still answers", async () => {
  await fresh();
  const wrong = (run: number) => record(run, { binaries: [{ ...binary(bin), size_bytes: 15 }] });
  const t = sign(claims(18));
  await post(wrong(18), t);
  await post(wrong(19), sign(claims(19)));
  // In the bucket, verified by R2, its row never written.
  await store.bucket.put(`cas/${sha(bin)}`, bin, { sha256: sha(bin) });
  for (const [id, token, what] of [["18-1", t, "recovered"], ["19-1", sign(claims(19)), "reused"]]) {
    const r = await put(id, bin, token, sha(bin), "15");
    assert.deepEqual([r.status, /size_bytes is 15.* has 14 bytes/.test(r.body.error)], [422, true], what);
  }
  assert.equal((await sql`select size_bytes::int as n from cas_objects where sha256 = ${sha(bin)}`)[0].n, 14, "recorded as it is");
  const g = await call("GET", "/v1/builds/18-1");
  assert.deepEqual([g.status, g.body.status, g.body.missing], [200, "incomplete", [sha(src)]]);
});

test("a field the schema does not know counts: another job_id in a binary is another record", async () => {
  await fresh();
  const t = sign(claims(23)), rec = (job_id: number) => record(23, { binaries: [{ ...binary(bin), job_id }] });
  assert.equal((await post(rec(1), t)).status, 200);
  assert.equal((await post(rec(2), t)).status, 409);
  assert.equal((await post(rec(1), t)).status, 200);
  assert.equal((await sql`select record->'binaries'->0->>'job_id' as j from build_runs where run_id = 23`)[0].j, "1", "kept in full");
  // Numbers a double cannot tell apart.
  const big = (n: string) => JSON.stringify(record(24, { jobs: [{ n: 1 }] })).replace('"n":1', `"n":${n}`);
  assert.equal((await post(big("9007199254740992"), sign(claims(24)))).status, 200);
  assert.equal((await post(big("9007199254740993"), sign(claims(24)))).status, 409);
  assert.equal((await post(big("9007199254740992.0"), sign(claims(24)))).status, 200, "the same number, written another way");
  assert.equal((await post(big('1, "n":9007199254740992'), sign(claims(24)))).status, 200, "of a repeated key the last counts");
});

test("a receipt lists nothing missing, though another call stored the last file and finished the build meanwhile", async () => {
  await fresh();
  const t = sign(claims(25)), text = JSON.stringify(record(25));
  await post(text, t);
  let raced = false;
  const slow = new Proxy(sql, {
    apply(f, self, args: [TemplateStringsArray, ...unknown[]]) {
      const q = Reflect.apply(f as never, self, args);
      if (raced || !args[0][0].startsWith("select sha256")) return q;
      raced = true;
      return (q as Promise<unknown>).then(async (r) => {
        await put("25-1", src, t);
        await put("25-1", bin, t);
        assert.equal((await post(text, t)).body.status, "stored");
        return r;
      });
    },
  });
  const r = await pushBuild(slow, who(25), await readRecord(new Blob([text]).stream()));
  assert.deepEqual([raced, r.status, r.missing], [true, "stored", []]);
});

// ---------- what jobs wrote ----------

const ran = (job_id: number, config: string | null, o: Record<string, unknown> = {}) => ({
  job_id, name: config ?? "resolve", config, conclusion: "success", attempt: 1, inherited: false, r_version: "4.7.0", verdict: "OK",
  started_at: "2026-12-22T03:00:00Z", completed_at: "2026-12-22T03:02:30Z", ...o });
const output = (id: string, job: number | string, kind: string, b: Uint8Array | string, token: string, headers: Record<string, string> = {}) => {
  const z = typeof b === "string" ? gzipSync(b) : b;
  return call("PUT", `/v1/builds/${id}/jobs/${job}/${kind}`, token, z, { "content-type": "application/gzip", "content-length": String(z.length), ...headers });
};
const read = (path: string) => app.request(`${HOST}${path}`, {}, { HYPERDRIVE: { connectionString: db.url }, BUCKET: store.bucket });
const LOG = `2026-12-22T03:00:01Z Digest: sha256:${"b9".repeat(32)}\npulled ghcr.io/r-universe-org/base-image:latest\n`
  + "trying URL 'https://bioc.r-universe.dev/src/contrib/msa_1.45.1.tar.gz'\n<script>alert(1)</script>\n";
const missing = (...jobs: number[]) => jobs.map((job_id) => ({ job_id, kind: "log" }));
async function jobsFresh() {
  await fresh();
  await sql`truncate job_runs, capture_queue, bioc_versions, observations, jobs, build_runs cascade`;
  await sql`insert into bioc_versions (bioc_version, r_minor, role, universe) values ('3.24', '4.6', 'release', 'bioc-release'), ('3.25', '4.7', 'devel', 'bioc')`;
}

test("a build that failed at source is stored at once, and its log and check output follow, readable where r-universe's are", async () => {
  await jobsFresh();
  const t = sign(claims(50)), rec = record(50, { ...failed, status: "failed:source", package: "Toy", version: "1.0.0",
    source: { ...failed.source, commit: "a".repeat(40), branch: "devel" },
    jobs: [ran(501, null, { r_version: null, verdict: null }), ran(502, "source", { verdict: "ERROR", conclusion: "failure" })] });
  const first = (await post(rec, t)).body;
  assert.deepEqual([first.status, first.missing, first.outputs_missing], ["stored", [], missing(501, 502)]);
  assert.deepEqual(await output("50-1", 502, "log", LOG, t), { status: 200, body: { job_id: 502, kind: "log", status: "stored" } });
  assert.deepEqual((await post(rec, t)).body.outputs_missing, missing(501));
  const files = { "00install.out": "ERROR: compilation \"failed\" \u2018x\u2019\n", "tests.Rout.fail": "\u001b[31mno\u001b[0m" };
  assert.equal((await output("50-1", 502, "check", JSON.stringify(files, null, 1), t)).status, 200);
  assert.equal((await output("50-1", 501, "log", "resolved", t)).status, 200);
  const { body } = await call("GET", "/v1/builds/50-1");
  assert.deepEqual([body.status, body.outputs_missing], ["stored", []]);

  const log = await read("/logs/502");
  assert.equal(await log.text(), LOG);
  assert.deepEqual([log.headers.get("content-type"), log.headers.get("x-content-type-options")], ["text/plain; charset=utf-8", "nosniff"]);
  assert.deepEqual(await (await read("/checks/502")).json(), files);
  assert.deepEqual(await (await read("/builds/502")).json(), { image: `ghcr.io/r-universe-org/base-image@sha256:${"b9".repeat(32)}`,
    repos: ["https://bioc.r-universe.dev"], deps: { msa: "1.45.1" } });
  assert.equal((await read("/builds/501")).status, 404, "a log that names no environment");
  assert.deepEqual([...store.objects.keys()].sort(), [`builds/${toy.id}/502.json`, `checks/${toy.id}/502.json`, `logs/${toy.id}/501.txt`, `logs/${toy.id}/502.txt`]);

  const size = (key: string) => store.objects.get(key)!.bytes.length;
  assert.deepEqual((await sql`select builder, universe, job::int, kind, status, bytes::int, env_bytes::int, done_at is not null as done
    from capture_queue order by job, kind`).map((r) => Object.values(r)), [
    [toy.id, toy.id, 501, "log", "done", size(`logs/${toy.id}/501.txt`), null, true],
    [toy.id, toy.id, 502, "check", "done", size(`checks/${toy.id}/502.json`), null, true],
    [toy.id, toy.id, 502, "log", "done", size(`logs/${toy.id}/502.txt`), size(`builds/${toy.id}/502.json`), true]]);
  const job = (await call("GET", "/api/v1/jobs/502")).body;
  const { first_obs_ts, last_obs_ts, ...doc } = job;
  assert.equal(first_obs_ts, last_obs_ts);
  assert.deepEqual(doc, { builder: toy.id, build_id: "50-1", job: 502, package: "Toy", version: "1.0.0", src_sha256: null, config: "source", r: "4.7.0",
    check: "ERROR", time_s: 150, artifact: null, bioc_version: "3.25", branch: "devel", commit: "a".repeat(40), failure: false,
    built_at: "2026-12-22T03:02:30.000Z", expires_at: null, captured: { log: "done", check: "done" },
    raw: Object.fromEntries(["log", "check", "build"].map((k) => [k, `https://registry.bioconductor.org/raw/${k}s/502`])),
    siblings: [{ config: "source", check: "ERROR", r: "4.7.0", time_s: 150, job: 502, failure: false }], last_pass: null });
});

test("a recorded output stays, also once expired: another is a 200 and changes nothing", async () => {
  await jobsFresh();
  const t = sign(claims(51)), rec = record(51, { jobs: [ran(511, "source"), ran(512, "bioc-checks")] });
  await post(rec, t);
  for (const text of ["first", "second"]) assert.equal((await output("51-1", 511, "log", text, t)).status, 200);
  assert.equal(await (await read("/logs/511")).text(), "first");
  // An expired one arrived: it is not asked for again, nor taken.
  store.objects.delete(`logs/${toy.id}/511.txt`);
  await sql`update capture_queue set expired_at = now() where job = 511`;
  assert.deepEqual((await post(rec, t)).body.outputs_missing, missing(512));
  assert.equal((await output("51-1", 511, "log", "again", t)).status, 200);
  assert.ok(!store.objects.has(`logs/${toy.id}/511.txt`));
});

test("no transaction is open while R2 is read or written, and the row comes after", async () => {
  await jobsFresh();
  const t = sign(claims(54)), calls: string[] = [];
  await post(record(54, { jobs: [ran(541, "source")] }), t);
  const check = async (call: string) => {
    calls.push(call);
    const [r] = await sql`select (select count(*)::int from capture_queue where kind = ${call.includes("checks/") ? "check" : "log"}) as rows,
      (select count(*)::int from pg_stat_activity where datname = current_database() and backend_type = 'client backend'
        and pid <> pg_backend_pid() and xact_start is not null) as open`;
    assert.deepEqual({ ...r }, { rows: 0, open: 0 }, call);
  };
  const watched = <T extends object>(on: T, of = ""): T => new Proxy(on, {
    get(o, p) {
      const v = Reflect.get(o, p);
      return typeof v !== "function" ? v : async (...a: unknown[]) => {
        await check(`${String(p)} ${of || a[0]}`);
        const r = await v.apply(o, a);
        return p === "createMultipartUpload" ? watched(r, String(a[0])) : r;
      };
    },
  });
  store.bucket = watched(store.bucket);
  assert.equal((await output("54-1", 541, "log", LOG + randomBytes(9_000_000).toString("base64"), t)).status, 200);
  assert.equal((await output("54-1", 541, "check", JSON.stringify({ "00check.log": "x" }), t)).status, 200);
  const log = `logs/${toy.id}/541.txt`;
  assert.deepEqual(calls, [`createMultipartUpload ${log}`, `uploadPart ${log}`, `uploadPart ${log}`, `complete ${log}`, `get ${log}`,
    `put builds/${toy.id}/541.json`, `put checks/${toy.id}/541.json`]);
});

test("an upload that fails leaves no row, and the next one is stored over what it left", async () => {
  await jobsFresh();
  const t = sign(claims(60)), log = `logs/${toy.id}/601.txt`, manifest = `builds/${toy.id}/601.json`;
  await post(record(60, { jobs: [ran(601, "source")] }), t);
  const put = store.bucket.put.bind(store.bucket);
  let failing = "";
  store.bucket.put = (async (key: string, ...a: [never, never]) => {
    if (key === failing) throw new Error("R2 failed");
    return put(key, ...a);
  }) as never;
  // At the log itself, then after it, at its environment.
  for (failing of [log, manifest]) {
    assert.equal((await output("60-1", 601, "log", `${LOG}cut`, t)).status, 500);
    assert.equal(store.objects.has(log), failing === manifest);
    assert.equal((await sql`select 1 from capture_queue`).length, 0);
    assert.deepEqual((await call("GET", "/v1/builds/60-1")).body.outputs_missing, missing(601));
  }
  failing = "";
  assert.equal((await output("60-1", 601, "log", LOG, t)).status, 200);
  assert.equal(await (await read("/logs/601")).text(), LOG);
  assert.deepEqual((await sql`select status, bytes::int, env_bytes::int from capture_queue`).map((r) => Object.values(r)),
    [["done", store.objects.get(log)!.bytes.length, store.objects.get(manifest)!.bytes.length]]);
});

test("check output that is not a flat object of strings is refused before it is parsed, and one that is comes out as it was", async () => {
  await jobsFresh();
  const t = sign(claims(59));
  await post(record(59, { jobs: [ran(591, "source")] }), t);
  const parse = JSON.parse;
  let parsed = 0;   // the most characters given to one JSON.parse
  const spy = mock.method(JSON, "parse", (text: string, f?: never) => { parsed = Math.max(parsed, text.length); return parse(text, f); });
  try {
    for (const [body, status, why] of [
      [`{"x":[${"[],".repeat(7_900_000)}[]]}`, 422, /not a JSON object/],
      [`${'{"x":'.repeat(3_000_000)}""${"}".repeat(3_000_000)}`, 422, /not a JSON object/],
      [`{"x":${"1".repeat(1_000_000)}}`, 422, /not a JSON object/],
      [`{${'"":"",'.repeat(3_900_000)}"":""}`, 413, /over 10000 files/],
    ] as [string, number, RegExp][]) {
      const r = await output("59-1", 591, "check", body, t);
      assert.equal(r.status, status, body.slice(0, 20));
      assert.match(r.body.error, why);
    }
    assert.ok(parsed < 100_000, `${parsed} characters parsed`);
  } finally {
    spy.mock.restore();
  }
  const files = { "a{[1,\"\\": "}],:\"\\\\\u2603\n", "\\": "", split: "\u2603\"\\\n\u0001\ud83d\ude00".repeat(20_000) };
  assert.equal((await output("59-1", 591, "check", ` \r\n\t${JSON.stringify(files, null, "\t")}\n`, t)).status, 200);
  assert.deepEqual(await (await read("/checks/591")).json(), files);
});

test("outputs refused: who, which job, what; nothing stored", async () => {
  await jobsFresh();
  const t = sign(claims(52)), z = gzipSync("x"), big = (n: number) => "x".repeat(n);
  assert.equal((await output("52-1", 521, "log", "x", t)).status, 404, "before the record");
  const { inherited: _, ...unsaid } = ran(523, "bioc-checks");
  await post(record(52, { jobs: [ran(521, "source"), ran(522, "linux-devel-x86_64", { inherited: true }), unsaid, {}, ran(1.5, "odd"), ran(521, "twice")] }), t);
  assert.deepEqual((await call("GET", "/v1/builds/52-1")).body.outputs_missing, missing(521, 522, 523), "whatever it says of inherited, once each, by a usable id");
  const check = (o: unknown) => output("52-1", 521, "check", typeof o === "string" ? o : JSON.stringify(o), t);
  const cases: [string, ReturnType<typeof output>, number, RegExp][] = [
    ["no token", call("PUT", "/v1/builds/52-1/jobs/521/log", undefined, z), 401, /token/],
    ["another run's token", output("52-1", 521, "log", "x", sign(claims(53))), 403, /token is for build 53-1/],
    ["another job of the run", output("52-1", 521, "log", "x", sign(claims(52, { environment: undefined }))), 403, /environment/],
    ["no job of the build", output("52-1", 999, "log", "x", t), 422, /names no job 999/],
    ["not a number", output("52-1", "0521", "log", "x", t), 422, /names no job 0521/],
    ["another type", output("52-1", 521, "log", "x", t, { "content-type": "text/plain" }), 422, /content-type is text\/plain/],
    ["no length", call("PUT", "/v1/builds/52-1/jobs/521/log", t, z, { "content-type": "application/gzip" }), 422, /content-length is missing/],
    ["not gzip", output("52-1", 521, "log", Buffer.from("plain text"), t), 422, /not whole gzip/],
    ["cut short", output("52-1", 521, "log", gzipSync(big(1e5)).subarray(0, 60), t), 422, /not whole gzip/],
    ["over 50 MB", output("52-1", 521, "log", "x", t, { "content-length": "50000001" }), 413, /over 50000000 bytes/],
    ["check: not JSON", check("{"), 422, /not JSON/],
    ["check: a list", check(["x"]), 422, /not a JSON object/],
    ["check: null", check("null"), 422, /not a JSON object/],
    ["check: no file", check({}), 422, /not a JSON object/],
    ["check: not text", check({ a: 1 }), 422, /not a JSON object/],
    ["check: a file over 4 MB", check({ ok: "x", big: big(4_000_001) }), 413, /big is over 4000000/],
    ["check: 4 MB in bytes, not characters", check({ big: "\u00e9".repeat(2_000_001) }), 413, /big is over/],
    ["check: over 16 MB", check(Object.fromEntries([1, 2, 3, 4, 5].map((i) => [i, big(3_500_000)]))), 413, /over 16000000/],
    ["check: a small body that is not small", check(`{"a":"x"${" ".repeat(30_000_000)}}`), 413, /unpacks to over 24000000/],
  ];
  for (const [what, r, status, why] of cases) {
    const { status: got, body } = await r;
    assert.equal(got, status, what);
    assert.match(body.error, why, what);
  }
  assert.equal(store.objects.size, 0);
  assert.equal((await sql`select count(*)::int as n from capture_queue`)[0].n, 0);
  assert.equal((await check({ a: big(4_000_000), b: big(4_000_000), c: big(4_000_000), d: big(4_000_000) })).status, 200, "16 MB of text");
});

test("our jobs change nothing said about r-universe's: siblings, last_pass, checks.json, the capture queue; nor theirs about ours", async () => {
  await jobsFresh();
  const at = "2026-12-22T04:00:00Z";
  await sql`insert into observations (universe, digest, obs_ts, r2_key, recorded_at) values ('bioc', 'd', ${at}, 'k', now())`;
  await sql`insert into jobs (universe, package, repo, config, bioc_version, version, "check", job, obs_ts) values
    ('bioc', 'Toy', 'bioc', 'source', '3.25', '1.0.0', 'OK', 61, ${at})`;
  await sql`insert into job_runs (universe, job, package, version, config, "check", bioc_version, failure, first_obs_ts, last_obs_ts) values
    ('bioc', 60, 'Toy', '0.9.0', 'source', 'OK', '3.25', false, '2026-12-01', '2026-12-02'),
    ('bioc', 61, 'Toy', '1.0.0', 'source', 'OK', '3.25', false, ${at}, ${at}),
    ('bioc', 62, 'Toy', '1.0.1', 'source', 'ERROR', '3.25', true, ${at}, ${at}),
    ('bioc', 63, 'Toy', '1.0.0', 'windows-devel-x86_64', 'OK', '3.25', false, ${at}, ${at})`;
  await sql`insert into capture_queue (universe, job, kind) values ('bioc', 61, 'log')`;
  await store.bucket.put("logs/bioc/61.txt", "r-universe's own");
  const said = async () => JSON.stringify([await jobDoc(sql, 60), await jobDoc(sql, 61), await jobDoc(sql, 62), await jobDoc(sql, 63),
    await checkRows(sql, "3.25", null), await checkRows(sql, "3.25", null, "Toy"), (await statusSnapshot(sql)).capture,
    await (await read("/logs/61")).text()]);
  const before = await said();
  // Two of our builds of the same version, newer than r-universe's; the second also claims one of its job ids.
  for (const [run, jobs] of [[55, [ran(551, "source"), ran(552, "linux-devel-x86_64"), ran(553, null)]],
    [56, [ran(561, "source", { verdict: "ERROR", completed_at: "2026-12-22T03:09:00Z" }), ran(61, "bioc-checks")]]] as [number, ReturnType<typeof ran>[]][]) {
    const t = sign(claims(run));
    await post(record(run, { jobs }), t);
    for (const j of jobs) assert.equal((await output(`${run}-1`, j.job_id, "log", "ours", t)).status, 200);
  }
  // As if one of ours were a failure seen at the same moment.
  await sql`update job_runs set failure = true, first_obs_ts = '2026-12-31', last_obs_ts = ${at} where job = 552`;
  assert.equal(await said(), before);
  await sql`update job_runs set failure = false, first_obs_ts = (select first_obs_ts from job_runs where job = 551),
    last_obs_ts = now() where job = 552`;
  const ours = (await jobDoc(sql, 561))!;
  assert.deepEqual(ours.siblings.map((s) => [s.config, s.job]), [["bioc-checks", 61], ["linux-devel-x86_64", 552], ["source", 561]]);
  assert.equal(ours.last_pass!.job, 551);
  assert.equal((await sql`select count(*)::int as n from gate_decisions`)[0].n, 0);
});

test("a push made again by a later attempt: its jobs are inherited, their logs taken, and none is newer or before itself", async () => {
  await jobsFresh();
  const again = { completed_at: "2026-12-22T05:00:00Z" };
  await post(record(57, { jobs: [ran(571, "source"), ran(572, "bioc-checks")] }), sign(claims(57)));
  await post(record(58, { jobs: [ran(581, "source", again)] }), sign(claims(58)));
  // After a newer run: the first one's jobs under new ids, with their old times.
  const t = sign(claims(57, { run_attempt: "2" })), inherited = { inherited: true };
  const rec = record(57, { builder: { ...record(57).builder, run_attempt: 2 }, jobs: [ran(573, "source", inherited), ran(574, "bioc-checks", inherited)] });
  assert.deepEqual((await post(rec, t)).body.outputs_missing, missing(573, 574));
  for (const job of [573, 574]) assert.equal((await output("57-2", job, "log", `log ${job}`, t)).status, 200);
  assert.equal((await output("57-2", 573, "check", JSON.stringify({ "00check.log": "x" }), t)).status, 200);
  assert.deepEqual((await call("GET", "/v1/builds/57-2")).body.outputs_missing, []);
  assert.equal(await (await read("/logs/573")).text(), "log 573");
  const doc = async (job: number) => (await jobDoc(sql, job))!;
  for (const job of [571, 573, 581])
    assert.deepEqual((await doc(job)).siblings.map((s) => [s.config, s.job]), [["bioc-checks", 574], ["source", 581]]);
  assert.deepEqual([(await doc(571)).last_pass, (await doc(573)).last_pass], [null, null], "the same job is not one before it");
  assert.equal((await doc(581)).last_pass!.job, 573);
});

test("GET: 404 for an unknown id", async () => {
  for (const id of ["999-1", "1", "x", "1-1-1", "01-1", "1-01", "99999999999999999999-1"])
    assert.deepEqual(await call("GET", `/v1/builds/${id}`), { status: 404, body: { error: "not found" } });
});

test("/openapi.json has the routes and the record's schema", async () => {
  const { body } = await call("GET", "/openapi.json");
  assert.deepEqual(Object.keys(body.paths["/v1/builds"]), ["post"]);
  assert.deepEqual(Object.keys(body.paths["/v1/builds/{id}/files/{sha256}"]), ["put"]);
  assert.deepEqual(Object.keys(body.paths["/v1/builds/{id}"]), ["get"]);
  assert.ok(body.components.schemas.BuildRecordV2.properties.tarball);
  assert.equal(body.components.securitySchemes.ActionsOidc.scheme, "bearer");
});

test("rows the removed pull left: a push replaces one that failed or was refused, and gives an ingested one its receipt", async () => {
  await fresh();
  const old = (run: number, status: string, rec: object | null = null) => sql`insert into build_runs
      (gh_repo, run_id, run_attempt, builder, status, reasons, error, record)
    values (${REPO}, ${run}, 1, ${toy.id}, ${status}, '["no record artifact"]', 'HTTP 502', ${rec && sql.json(rec as never)})`;
  await old(29, "failed", record(29, { jobs: [{}] }));
  await old(30, "refused");
  for (const run of [29, 30]) {
    assert.equal((await call("GET", `/v1/builds/${run}-1`)).status, 404, "pulled, not pushed");
    const r = await post(record(run), sign(claims(run)));
    assert.deepEqual([r.status, r.body.status, r.body.reasons], [200, "incomplete", []]);
    const [row] = await sql`select error, record, received_at is not null as pushed from build_runs where run_id = ${run}`;
    assert.deepEqual({ ...row }, { error: null, record: record(run), pushed: true });
  }

  await old(31, "ingested", record(31, failed));
  assert.equal((await post(record(31, { ...failed, status: "failed:build" }), sign(claims(31)))).status, 409);
  assert.equal((await post(record(31, failed), sign(claims(31)))).body.status, "stored");
  assert.ok((await call("GET", "/v1/builds/31-1")).body.received_at);
});

// ---------- lost connections (#372) ----------

test("a connection lost at any statement of a push costs the builder nothing: each call answers 200, once done", async () => {
  const proxy = await cutProxy(db.url), log = lossLog();
  const through = async (method: string, path: string, token: string | undefined, body?: string | Uint8Array, headers: Record<string, string> = {}) => {
    const res = await app.request(`${HOST}${path}`, { method, body, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers } },
      { HYPERDRIVE: { connectionString: proxy.url }, BUCKET: store.bucket });
    return { status: res.status, body: await res.json() as Record<string, any> };
  };
  const POST = [/select sha256, size_bytes/, /insert into build_runs/, /select status, trust/, /insert into job_runs/, /select job::float8/, /begin/, /update build_runs/, /insert into build_files/, /commit\0/];
  const PUT = [/select record from build_runs/, /select 1 from cas_objects/, /insert into cas_objects/, /select sha256, size_bytes/];
  const GET = [/select status, builder/, /from bioc_versions/];
  let run = 1000;
  try {
    for (const how of ["close", "reset"] as const) for (const when of ["before", "described", "after"] as const) {
      proxy.how = how;
      const cut = async (at: RegExp, f: () => ReturnType<typeof through>) => {
        proxy.cuts = [{ at, when }];
        proxy.made = 0;
        const r = await f();
        assert.equal(r.status, 200, `${how} ${when} ${at}: ${r.body.error}`);
        assert.equal(proxy.made, 1, `${how} ${when} ${at}`);
        return r.body;
      };
      for (const at of PUT) {
        await fresh();
        const id = ++run, t = sign(claims(id));
        await post(record(id), t);
        await cut(at, () => through("PUT", `/v1/builds/${id}-1/files/${sha(bin)}`, t, bin, { "content-length": String(bin.length) }));
        assert.deepEqual(Buffer.from(store.objects.get(`cas/${sha(bin)}`)!.bytes), bin);
        assert.equal((await sql`select 1 from cas_objects`).length, 1);
      }
      for (const at of POST) {
        await fresh();
        const id = ++run, t = sign(claims(id)), rec = record(id, { binaries: [], jobs: [ran(id, "source")] });
        await post(rec, t);
        await put(`${id}-1`, src, t);
        assert.equal((await cut(at, () => through("POST", "/v1/builds", t, JSON.stringify(rec)))).status, "stored");
        assert.equal((await sql`select 1 from build_files where run_id = ${id}`).length, 1);
        assert.equal((await sql`select 1 from job_runs where job = ${id}`).length, 1);
      }
      for (const at of GET) await cut(at, () => through("GET", `/v1/builds/${run}-1`, undefined));
    }
    assert.ok(log.lines.length > 0 && log.lines.every((l) => l.event === "db_lost" && !l.gave_up));
    assert.ok(proxy.peak === 1, `${proxy.peak} sockets`);

    // Lost every time: 503 and Retry-After, never 500, and the body is still the client's to send.
    await fresh();
    const id = ++run, t = sign(claims(id)), url = `/v1/builds/${id}-1/files/${sha(bin)}`;
    await post(record(id), t);
    for (const [at, used] of [[PUT[0], false], [PUT[1], false], [PUT[2], true]] as const) {
      proxy.always = { at, when: "before" };
      const req = new Request(HOST + url, { method: "PUT", body: new Blob([bin]).stream(), duplex: "half",
        headers: { authorization: `Bearer ${t}`, "content-length": String(bin.length) } } as RequestInit);
      const res = await app.request(req, undefined, { HYPERDRIVE: { connectionString: proxy.url }, BUCKET: store.bucket });
      assert.deepEqual([res.status, res.headers.get("retry-after"), await res.json(), req.bodyUsed],
        [503, "5", { error: "the database cannot be reached now; try again" }, used], String(at));
    }
    proxy.always = undefined;
    // The bytes are in R2 without their row: sent again, they are not read again.
    const again = new Request(HOST + url, { method: "PUT", body: new Blob([bin]).stream(), duplex: "half",
      headers: { authorization: `Bearer ${t}`, "content-length": String(bin.length) } } as RequestInit);
    assert.equal((await app.request(again, undefined, { HYPERDRIVE: { connectionString: proxy.url }, BUCKET: store.bucket })).status, 200);
    assert.equal(again.bodyUsed, false);
  } finally {
    log.restore();
    await proxy.close();
  }
});

test("a connection lost at any statement of a pushed log or check output: 200, its body read once, its row there once", async () => {
  const proxy = await cutProxy(db.url), log = lossLog(), t = sign(claims(70)), z = gzipSync(LOG);
  const HEAD = { authorization: `Bearer ${t}`, "content-type": "application/gzip", "content-length": String(z.length) };
  const send = async () => {
    const req = new Request(`${HOST}/v1/builds/70-1/jobs/701/log`, { method: "PUT", body: new Blob([z]).stream(), duplex: "half", headers: HEAD } as RequestInit);
    const res = await app.request(req, undefined, { HYPERDRIVE: { connectionString: proxy.url }, BUCKET: store.bucket });
    return { status: res.status, after: res.headers.get("retry-after"), used: req.bodyUsed };
  };
  const BEFORE = [/select record from build_runs/, /select 1 from capture_queue/], ROW = /insert into capture_queue/;
  const rows = async () => (await sql`select status from capture_queue where job = 701`).map((r) => r.status);
  try {
    for (const how of ["close", "reset"] as const) for (const when of ["before", "described", "after"] as const) for (const at of [...BEFORE, ROW]) {
      const what = `${how} ${when} ${at}`;
      await jobsFresh();
      await post(record(70, { jobs: [ran(701, "source")] }), t);
      Object.assign(proxy, { how, cuts: [{ at, when }], made: 0, peak: 0 });
      assert.deepEqual(await send(), { status: 200, after: null, used: true }, what);
      assert.deepEqual([proxy.made, proxy.peak, await rows()], [1, 1, ["done"]], what);
      assert.equal(await (await read("/logs/701")).text(), LOG, what);
    }
    // Lost every time: 503. The upload can be sent again, and is stored over what it left.
    for (const at of [...BEFORE, ROW]) {
      await jobsFresh();
      await post(record(70, { jobs: [ran(701, "source")] }), t);
      proxy.always = { at, when: "before" };
      assert.deepEqual(await send(), { status: 503, after: "5", used: at === ROW }, String(at));
      assert.deepEqual(await rows(), []);
      proxy.always = undefined;
      assert.equal((await send()).status, 200);
      assert.deepEqual(await rows(), ["done"]);
    }
  } finally {
    log.restore();
    await proxy.close();
  }
});
