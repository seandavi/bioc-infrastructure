import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BUILDERS, RecordV2, hint, judge, sweep } from "./intake.ts";
import type { Builder, GhRun } from "./intake.ts";
import { testDb } from "./testdb.ts";
import { testBucket } from "./testr2.ts";

const db = await testDb();
const sql = db.sql;
const tmp = mkdtempSync(join(tmpdir(), "intake-test-"));
after(async () => {
  await db.close();
  rmSync(tmp, { recursive: true, force: true });
});

const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
let n = 0;
const dir = () => { const d = join(tmp, `d${n++}`); mkdirSync(d, { recursive: true }); return d; };
function tgz(pkg: string, version: string): Buffer {
  const d = dir();
  mkdirSync(join(d, pkg));
  writeFileSync(join(d, pkg, "DESCRIPTION"), `Package: ${pkg}\nVersion: ${version}\nLicense: Artistic-2.0\nbiocViews: Software\n`);
  return execFileSync("tar", ["-czf", "-", "--owner=0", "--group=0", "-C", d, pkg]);
}
// A real zip, as upload-artifact writes one: files at the top level, deflated unless `stored`.
function zip(files: Record<string, Uint8Array | string>, stored = false): Uint8Array {
  const d = dir();
  for (const [name, body] of Object.entries(files)) writeFileSync(join(d, name), body);
  execFileSync("zip", ["-q", "-X", ...(stored ? ["-0"] : []), join(d, "a.zip"), ...Object.keys(files)], { cwd: d });
  return new Uint8Array(readFileSync(join(d, "a.zip")));
}

const toy = BUILDERS[0];
const REPO = toy.gh_repo, API = `https://api.github.com/repos/${REPO}`;
const run = (id: number, o: Partial<GhRun> = {}): GhRun => ({
  id, run_attempt: 1, status: "completed", path: toy.workflow, head_branch: "main",
  repository: { full_name: REPO }, ...o,
});

const src = tgz("Toy", "1.0.0"), bin = new TextEncoder().encode("a linux binary");
const record = (id: number, o: Record<string, unknown> = {}) => ({
  schema_version: "2",
  builder: { id: "bioc-builder-toy", trust: "publish", gh_repo: REPO, run_id: id, run_attempt: 1 },
  package: "Toy", version: "1.0.0", status: "ok",
  source: { git_url: "https://git.bioconductor.org/packages/Toy", ref: "devel", branch: "devel", commit: "a".repeat(40) },
  bioc_branch: "devel",
  tarball: { file: "Toy_1.0.0.tar.gz", sha256: sha(src), size_bytes: src.length, artifact: "package-source" },
  jobs: [{ job_id: 1, name: "build / Source", config: "source", verdict: "OK" }],
  binaries: [{
    file: "Toy_1.0.0_R_x86_64-pc-linux-gnu.tar.gz", sha256: sha(bin), size_bytes: bin.length,
    artifact: "package-docker-devel-x86_64", os: "linux", distro: "resolute", arch: "x86_64",
    config: "docker-devel-x86_64", r_version: "4.7.0", check: "OK", job_id: 2,
    image: `bioconductor/bioconductor_docker@sha256:${"b".repeat(64)}`, source_sha256: sha(src),
  }],
  ...o,
});

// GitHub as a map from URL to JSON or to a zip, which is served the way GitHub serves artifacts:
// a redirect to blob storage, whose ranges answer 206. Every fetch is logged.
const gh: Record<string, unknown> = {}, blobs: Record<string, Uint8Array> = {}, calls: string[] = [];
let artifactId = 100;
function offer(r: GhRun, artifacts: Record<string, Uint8Array>) {
  gh[`${API}/actions/runs/${r.id}`] = r;
  gh[`${API}/actions/runs/${r.id}/artifacts?per_page=100`] = {
    artifacts: Object.entries(artifacts).map(([name, z]) => {
      const id = artifactId++;
      blobs[`https://blob.example/${id}`] = z;
      return { id, name, expired: false, created_at: `2026-12-18T00:00:${String(id % 60).padStart(2, "0")}Z` };
    }),
  };
}
const f = (async (u: string, init?: RequestInit) => {
  const head = init?.method === "HEAD", range = (init?.headers as Record<string, string> | undefined)?.range;
  calls.push(head ? `HEAD ${u}` : range ? `${u} ${range}` : u);
  const art = /\/actions\/artifacts\/(\d+)\/zip$/.exec(u);
  if (art) {
    assert.equal(init?.redirect, "manual");
    const loc = `https://blob.example/${art[1]}`;
    return blobs[loc] ? new Response(null, { status: 302, headers: { location: loc } }) : new Response("", { status: 404 });
  }
  if (u.startsWith("https://blob.example/")) {
    assert.ok(!(init?.headers as Record<string, string> | undefined)?.authorization, "no token to the blob host");
    const b = blobs[u];
    if (head) return new Response(null, { headers: { "content-length": String(b.length) } });
    const [, a, z] = /^bytes=(\d+)-(\d+)$/.exec(range!)!.map(Number);
    return new Response(b.slice(a, z + 1), { status: 206 });
  }
  if (gh[u] === undefined) return new Response("", { status: 404 });
  return Response.json(gh[u]);
}) as typeof fetch;

const full = (id: number, rec: object = record(id)) => ({
  record: zip({ "record.json": JSON.stringify(rec) }),
  "package-source": zip({ "Toy_1.0.0.tar.gz": src, "pkgdata.txt": "TARGET=source\n" }, true),
  "package-docker-devel-x86_64": zip({ "Toy_1.0.0_R_x86_64-pc-linux-gnu.tar.gz": bin, "pkgdata.txt": "TARGET=linux\n" }),
});

test("judge: the allowlist and the run decide trust, never the record", () => {
  const pub: Builder = { ...toy, trust: "publish" };
  const rec = RecordV2.parse(record(1));
  assert.deepEqual(judge(pub, run(1), rec), { trust: "publish", reasons: [] });
  assert.deepEqual(judge(toy, run(1), rec), { trust: "report", reasons: [] }, "a report builder's records stay report");
  assert.deepEqual(judge(pub, run(1, { path: ".github/workflows/other.yml" }), rec),
    { refused: `run is not of ${REPO}/${toy.workflow}` });
  assert.deepEqual(judge(pub, run(2), rec), { refused: "record.json names another run" }, "a record copied from another run");
  assert.deepEqual(judge(pub, run(1, { head_branch: "fix/x" }), rec),
    { trust: "report", reasons: ["run is on fix/x, not main"] });
  const fork = RecordV2.parse(record(1, { source: { git_url: "https://github.com/someone/Toy", commit: "a".repeat(40) } }));
  assert.deepEqual(judge(pub, run(1), fork),
    { trust: "report", reasons: ["source is not the package's repository on git.bioconductor.org"] });
});

test("RecordV2: an ok record names its tarball; a failed one may name nothing", () => {
  assert.equal(RecordV2.safeParse(record(1, { tarball: null })).success, false);
  assert.equal(RecordV2.safeParse(record(1, { status: "failed:resolve", package: null, version: null, tarball: null,
    binaries: [], source: { git_url: "https://git.bioconductor.org/packages/Toy", commit: null } })).success, true);
  assert.equal(RecordV2.safeParse(record(1, { schema_version: "1" })).success, false);
});

const env = { BUCKET: testBucket().bucket, GITHUB_TOKEN: "t" };

test("hint: a run's files are copied from its artifacts and recorded; a second hint copies nothing", async () => {
  offer(run(1), full(1));
  const r = await hint(env, sql, REPO, 1, f);
  assert.deepEqual(r, { status: "ingested", gh_repo: REPO, run_id: 1, run_attempt: 1, trust: "report", reasons: [],
    package: "Toy", version: "1.0.0", files: 2 });
  assert.ok(await env.BUCKET.head(`cas/${sha(src)}`) && await env.BUCKET.head(`cas/${sha(bin)}`));
  // What publications serve is not a report's to write.
  assert.equal((await sql`select count(*)::int as n from package_versions`)[0].n, 0);
  assert.equal((await env.BUCKET.list({ prefix: "docs/" })).objects.length, 0);
  const files = await sql`select artifact, config, sha256, distro, image from build_files where run_id = 1 order by artifact`;
  assert.deepEqual(files.map((x) => [x.artifact, x.config, x.sha256]),
    [["package-docker-devel-x86_64", "docker-devel-x86_64", sha(bin)], ["package-source", "source", sha(src)]]);
  const [row] = await sql`select status, trust, src_sha256, record from build_runs where run_id = 1`;
  assert.deepEqual({ ...row }, { status: "ingested", trust: "report", src_sha256: sha(src), record: record(1) }, "the record in full");

  calls.length = 0;
  assert.equal((await hint(env, sql, REPO, 1, f))?.status, "ingested");
  assert.deepEqual(calls, [`${API}/actions/runs/1`], "answered from the database after reading the run");
});

test("hint: an unknown repository costs no GitHub call; an unknown run is null", async () => {
  calls.length = 0;
  assert.equal(await hint(env, sql, "someone/else", 1, f), null);
  assert.deepEqual(calls, []);
  assert.equal(await hint(env, sql, REPO, 999, f), null);
});

test("a file whose bytes do not match the record fails the run, nothing of it recorded but the failure, and the sweep retries it", async () => {
  // A binary not stored yet: one already in cas/ is never fetched again.
  const bin2 = new TextEncoder().encode("another linux binary"), BIN = "Toy_1.0.0_R_x86_64-pc-linux-gnu.tar.gz";
  const rec = record(2);
  rec.binaries = [{ ...rec.binaries[0], sha256: sha(bin2), size_bytes: bin2.length }];
  offer(run(2), { ...full(2, rec), "package-docker-devel-x86_64": zip({ [BIN]: "other bytes" }) });
  const r = await hint(env, sql, REPO, 2, f);
  assert.equal(r?.status, "failed");
  assert.match(r!.error!, /sha256/);
  assert.equal(await env.BUCKET.head(`cas/${sha(bin2)}`), null);
  assert.equal((await sql`select count(*)::int as n from build_files where run_id = 2`)[0].n, 0);
  // Right bytes upstream (a flaky download, say), the sweep takes it again.
  offer(run(2), { ...full(2, rec), "package-docker-devel-x86_64": zip({ [BIN]: bin2 }) });
  gh[`${API}/actions/workflows/build-package.yml/runs?status=completed&per_page=30`] = { workflow_runs: [run(1), run(2)] };
  assert.deepEqual(await sweep(env, sql, f), { status: "swept", ingested: 1, refused: 0, failed: 0 });
  const [row] = await sql`select status, tries from build_runs where run_id = 2`;
  assert.deepEqual({ ...row }, { status: "ingested", tries: 2 });
  assert.deepEqual(await sweep(env, sql, f), { status: "swept", ingested: 0, refused: 0, failed: 0 }, "nothing left");
});

test("the result and its files are recorded together: files that cannot be fail the run, and the sweep tries it again", async () => {
  offer(run(6), full(6));
  await sql.unsafe(`create function no_files() returns trigger language plpgsql as 'begin raise exception ''no files today''; end';
    create trigger no_files before insert on build_files for each statement execute function no_files()`);
  const r = await hint(env, sql, REPO, 6, f);
  assert.deepEqual([r?.status, r?.error], ["failed", "no files today"]);
  await sql`drop trigger no_files on build_files`;
  gh[`${API}/actions/workflows/build-package.yml/runs?status=completed&per_page=30`] = { workflow_runs: [run(6)] };
  assert.deepEqual(await sweep(env, sql, f), { status: "swept", ingested: 1, refused: 0, failed: 0 });
  assert.equal((await sql`select count(*)::int as n from build_files where run_id = 6`)[0].n, 2);
});

test("a pull that another pull beat records none of its files", async () => {
  offer(run(7), full(7));
  const beaten = (async (u: string, init?: RequestInit) => {
    await sql`insert into build_runs (gh_repo, run_id, run_attempt, builder, status, trust)
      values (${REPO}, 7, 1, ${toy.id}, 'ingested', 'report') on conflict do nothing`;
    return f(u, init);
  }) as typeof fetch;
  // The first call reads the run; the row appears once the pull has looked for one.
  let calls = 0;
  const r = await hint(env, sql, REPO, 7, ((u: string, i?: RequestInit) => (calls++ ? beaten : f)(u, i)) as typeof fetch);
  assert.equal(r?.status, "ingested");
  assert.equal((await sql`select count(*)::int as n from build_files where run_id = 7`)[0].n, 0);
});

test("a record.json that inflates past its cap, or that jsonb cannot hold, is refused", async () => {
  offer(run(8), { record: zip({ "record.json": " ".repeat(1_000_001) }) });
  assert.deepEqual((await hint(env, sql, REPO, 8, f))?.reasons, ["record.json is too large"]);
  // The zip's directory understates the size.
  const lying = zip({ "record.json": " ".repeat(3_000_000) });
  const dv = new DataView(lying.buffer, lying.byteOffset, lying.byteLength);
  for (let i = 0; i < lying.length - 4; i++) if (dv.getUint32(i, true) === 0x02014b50) dv.setUint32(i + 24, 100, true);
  offer(run(9), { record: lying });
  assert.deepEqual((await hint(env, sql, REPO, 9, f))?.reasons, ["record.json is too large"]);
  offer(run(10), full(10, record(10, { jobs: [{ note: "\u0000" }] })));
  const r = await hint(env, sql, REPO, 10, f);
  assert.equal(r?.status, "refused");
  assert.match(r!.reasons![0], /unsupported Unicode/);
});

test("a run without its record: nothing written while it runs, refused once it has completed", async () => {
  offer(run(3, { status: "in_progress" }), {});
  assert.deepEqual(await hint(env, sql, REPO, 3, f), { status: "no_record", gh_repo: REPO, run_id: 3, run_attempt: 1 });
  assert.equal((await sql`select count(*)::int as n from build_runs where run_id = 3`)[0].n, 0);
  offer(run(3), {});
  const r = await hint(env, sql, REPO, 3, f);
  assert.deepEqual([r?.status, r?.reasons], ["refused", ["no record artifact"]]);
});

test("a re-run still going keeps the earlier attempt's record from being read as its own", async () => {
  offer(run(4, { run_attempt: 2, status: "in_progress" }), full(4));
  assert.equal((await hint(env, sql, REPO, 4, f))?.status, "no_record");
  offer(run(4, { run_attempt: 2 }), full(4, record(4, { builder: { id: "x", gh_repo: REPO, run_id: 4, run_attempt: 2 } })));
  assert.equal((await hint(env, sql, REPO, 4, f))?.status, "ingested");
});

test("an invalid record is refused with what is wrong, and kept", async () => {
  offer(run(5), { record: zip({ "record.json": JSON.stringify(record(5, { tarball: null })) }) });
  const r = await hint(env, sql, REPO, 5, f);
  assert.equal(r?.status, "refused");
  assert.match(r!.reasons![0], /^record\.json: .*tarball/);
  assert.equal((await sql`select record->>'package' as p from build_runs where run_id = 5`)[0].p, "Toy");
});

test("POST /intake/hint: 400 for a bad body, 503 without a token, 404 for a repository not allowlisted", async () => {
  const { default: app } = await import("./index.ts");
  const e = { HYPERDRIVE: { connectionString: db.url }, BUCKET: env.BUCKET };
  const post = (body: unknown, x: object = e) => app.request("/intake/hint",
    { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }, x);
  assert.equal((await post({ gh_repo: REPO })).status, 400);
  assert.equal((await post({ gh_repo: REPO, run_id: 1 })).status, 503);
  const r = await post({ gh_repo: "someone/else", run_id: 1 }, { ...e, GITHUB_TOKEN: "t" });
  assert.deepEqual([r.status, await r.json()], [404, { error: "not an allowlisted builder's run" }]);
});
