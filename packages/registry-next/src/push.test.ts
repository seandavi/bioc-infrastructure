import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, createHmac, createSign, generateKeyPairSync } from "node:crypto";
import type { KeyObject } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import app from "./index.ts";
import { BUILDERS, hint, sweep } from "./intake.ts";
import type { GhRun } from "./intake.ts";
import { AUDIENCE, jwksCache, verifyToken } from "./oidc.ts";
import { testDb } from "./testdb.ts";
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
globalThis.fetch = (async (u: string) => {
  assert.equal(u, JWKS);
  keyFetches++;
  return Response.json({ keys: [jwk(github, "k1")] });
}) as typeof fetch;

const toy = BUILDERS[0], REPO = toy.gh_repo;
const now = () => Math.floor(Date.now() / 1000);
const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
const claims = (run: number, o: Record<string, unknown> = {}) => ({
  iss: "https://token.actions.githubusercontent.com", aud: AUDIENCE, exp: now() + 300, nbf: now() - 5, iat: now() - 5,
  repository: REPO, repository_id: String(toy.gh_repo_id), workflow_ref: `${REPO}/${toy.workflow}@refs/heads/main`,
  event_name: "workflow_dispatch", run_id: String(run), run_attempt: "1", ...o,
});
function sign(c: object, header: object = { alg: "RS256", kid: "k1", typ: "JWT" }, key = github.privateKey) {
  const input = `${b64(header)}.${b64(c)}`;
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
  const first = { id: "1-1", status: "incomplete", missing: [sha(src), sha(bin)], trust: "report", reasons: [], package: "Toy", version: "1.0.0" };
  assert.deepEqual(await post(record(1), t), { status: 200, body: first });
  assert.deepEqual(await post(record(1), t), { status: 200, body: first });
  for (let i = 0; i < 2; i++)
    assert.deepEqual(await put("1-1", src, t), { status: 200, body: { sha256: sha(src), status: "stored" } });
  assert.deepEqual((await post(record(1), t)).body, { ...first, missing: [sha(bin)] });
  assert.equal((await call("GET", "/v1/builds/1-1")).body.stored_at, null);
  assert.equal((await put("1-1", bin, t)).status, 200);
  assert.deepEqual(await post(record(1), t), { status: 200, body: { ...first, status: "stored", missing: [] } });

  const { received_at, stored_at, ...doc } = (await call("GET", "/v1/builds/1-1")).body;
  assert.deepEqual(doc, { ...first, status: "stored", missing: [], builder: toy.id, gh_repo: REPO, run_id: 1, run_attempt: 1 });
  assert.ok(received_at < stored_at);
  assert.deepEqual((await post(record(1), t)).body.status, "stored");
  assert.equal((await call("GET", "/v1/builds/1-1")).body.stored_at, stored_at, "the receipt does not move");

  assert.deepEqual(Buffer.from(store.objects.get(`cas/${sha(bin)}`)!.bytes), bin);
  const files = await sql`select artifact, config, sha256 from build_files where run_id = 1 order by artifact`;
  assert.deepEqual(files.map((x) => [x.artifact, x.config, x.sha256]),
    [["package-docker", "docker-devel-x86_64", sha(bin)], ["package-source", "source", sha(src)]]);
  const [pv] = await sql`select package, git_commit from package_versions where src_sha256 = ${sha(src)}`;
  assert.deepEqual({ ...pv }, { package: "Toy", git_commit: "a".repeat(40) });
  assert.equal((await sql`select count(*)::int as n from publications`)[0].n, 0, "nothing is published");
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

test("a source elsewhere than git.bioconductor.org is a report, and says so", async () => {
  await fresh();
  const pub = { ...toy, trust: "publish" as const };
  BUILDERS[0] = pub;
  try {
    const fork = { git_url: "https://github.com/someone/Toy", commit: "a".repeat(40) };
    const r = await post(record(5, { source: fork }), sign(claims(5)));
    assert.deepEqual([r.body.trust, r.body.reasons],
      ["report", ["source is https://github.com/someone/Toy, not https://git.bioconductor.org/packages/Toy"]]);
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
    ["no exp", sign(claims(7, { exp: undefined })), 401, /no exp/],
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
  assert.equal((await verifyToken(`Bearer ${sign(claims(1, { exp: now() - 30, nbf: now() + 30, iat: now() + 30 }))}`, key)).run_id, "1");
});

test("GitHub's keys: cached, read again for an unknown kid, at most five times a minute, and a 503 when unreadable", async () => {
  let t = 0, n = 0, keys = [jwk(github, "k1")], up = true;
  const key = jwksCache((async () => {
    n++;
    return up ? Response.json({ keys }) : new Response("", { status: 500 });
  }) as unknown as typeof fetch, () => t);
  assert.ok(await key("k1") && await key("k1"));
  assert.equal(n, 1);
  for (let i = 0; i < 50; i++) assert.equal(await key(`junk${i}`), null);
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

test("a source tarball that is not the package it is named for never gets a receipt", async () => {
  await fresh();
  const other = tgz("Other", "2.0.0"), t = sign(claims(12)), rec = record(12, { tarball: tarball(other), binaries: [] });
  await post(rec, t);
  await put("12-1", other, t);
  const r = await post(rec, t);
  assert.deepEqual(r, { status: 422, body: { error: "Toy_1.0.0.tar.gz: source tarball is Other 2.0.0, not Toy 1.0.0" } });
  assert.equal((await call("GET", "/v1/builds/12-1")).body.status, "incomplete");
  assert.match((await sql`select error from build_runs where run_id = 12`)[0].error, /Other 2.0.0/);
});

test("a failure that is not the builder's is a 500, and the next POST finishes the build", async () => {
  await fresh();
  const t = sign(claims(13)), rec = record(13, { binaries: [] });
  await post(rec, t);
  await put("13-1", src, t);
  const bytes = store.objects.get(`cas/${sha(src)}`)!;
  store.objects.delete(`cas/${sha(src)}`);
  assert.deepEqual(await post(rec, t), { status: 500, body: { error: "internal server error" } });
  store.objects.set(`cas/${sha(src)}`, bytes);
  assert.equal((await post(rec, t)).body.status, "stored");
});

test("GET: 404 for an unknown id", async () => {
  for (const id of ["999-1", "1", "x", "1-1-1", "99999999999999999999-1"])
    assert.deepEqual(await call("GET", `/v1/builds/${id}`), { status: 404, body: { error: "not found" } });
});

test("/openapi.json has the three routes and the record's schema", async () => {
  const { body } = await call("GET", "/openapi.json");
  assert.deepEqual(Object.keys(body.paths["/v1/builds"]), ["post"]);
  assert.deepEqual(Object.keys(body.paths["/v1/builds/{id}/files/{sha256}"]), ["put"]);
  assert.deepEqual(Object.keys(body.paths["/v1/builds/{id}"]), ["get"]);
  assert.ok(body.components.schemas.BuildRecordV2.properties.tarball);
  assert.equal(body.components.securitySchemes.ActionsOidc.scheme, "bearer");
});

// ---------- beside the pull (intake.ts) ----------

// GitHub with runs that have completed and no artifacts, so the pull refuses each it looks at.
const run = (id: number): GhRun => ({
  id, run_attempt: 1, status: "completed", path: toy.workflow, head_branch: "main", repository: { full_name: REPO },
});
const API = `https://api.github.com/repos/${REPO}/actions`;
const gh = (ids: number[], onArtifacts?: () => Promise<unknown>) => (async (u: string) => {
  if (u.startsWith(`${API}/workflows/`)) return Response.json({ workflow_runs: ids.map(run) });
  if (u.endsWith("/artifacts?per_page=100")) {
    await onArtifacts?.();
    return Response.json({ artifacts: [] });
  }
  return Response.json(run(Number(u.split("/").pop())));
}) as typeof fetch;
const state = async (id: number) => (await sql`select status, tries, record is not null as has_record from build_runs where run_id = ${id}`).map((r) => ({ ...r }));

test("the sweep and the hint leave pushed builds alone, even one pushed while they read its run", async () => {
  await fresh();
  const env = { BUCKET: store.bucket, GITHUB_TOKEN: "t" };
  await post(record(20), sign(claims(20)));
  await post(record(21, failed), sign(claims(21)));
  const none = { status: "swept", ingested: 0, refused: 0, failed: 0 };
  assert.deepEqual(await sweep(env, sql, gh([20, 21])), none);
  assert.equal((await hint(env, sql, REPO, 20, gh([])))?.status, "incomplete");
  assert.equal((await hint(env, sql, REPO, 21, gh([])))?.status, "stored");
  assert.deepEqual(await sweep(env, sql, gh([22], () => post(record(22), sign(claims(22))))), none);
  for (const [id, status] of [[20, "incomplete"], [21, "stored"], [22, "incomplete"]] as const)
    assert.deepEqual(await state(id), [{ status, tries: 1, has_record: true }]);
});

test("a push replaces a pull that failed or was refused, and gives an ingested run its receipt", async () => {
  await fresh();
  const env = { BUCKET: store.bucket, GITHUB_TOKEN: "t" };
  assert.deepEqual(await sweep(env, sql, gh([30])), { status: "swept", ingested: 0, refused: 1, failed: 0 });
  assert.equal((await call("GET", "/v1/builds/30-1")).status, 404, "pulled, not pushed");
  assert.equal((await post(record(30), sign(claims(30)))).body.status, "incomplete");

  const rec = record(31, failed);
  await sql`insert into build_runs (gh_repo, run_id, run_attempt, builder, status, trust, record)
    values (${REPO}, 31, 1, ${toy.id}, 'ingested', 'report', ${sql.json(rec as never)})`;
  assert.equal((await post(record(31, { ...failed, status: "failed:build" }), sign(claims(31)))).status, 409);
  assert.equal((await state(31))[0].status, "ingested");
  assert.equal((await post(rec, sign(claims(31)))).body.status, "stored");
  assert.ok((await call("GET", "/v1/builds/31-1")).body.received_at);
});
