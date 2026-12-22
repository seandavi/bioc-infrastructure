// Finished builds pushed by an allowlisted builder (ADR 0021, #166): build record v2, then each
// file of it the registry does not have. A build is `incomplete` until every file is stored, then
// `stored` for good. It shares build_runs, build_files and the allowlist with the pull (intake.ts):
// whichever records a run attempt first keeps it, except that a push replaces a pull that failed
// or was refused.
//
// ponytail: records only, as intake.ts. Nothing here publishes, whatever the trust.
import { HTTPException } from "hono/http-exception";
import type { Sql } from "postgres";
import type { Env } from "./db.ts";
import { BadSource, ingestSource, storeObject } from "./ingest.ts";
import { BUILDERS, RecordV2, insertFiles, judge, recordFiles, runUrl } from "./intake.ts";
import type { Builder, GhRun, Trust } from "./intake.ts";
import { verifyToken } from "./oidc.ts";

// Cloudflare's own limit on a request body; larger files need ADR 0020's presigned uploads.
const FILE_MAX = 100_000_000;
const RECORD_MAX = 1_000_000;

type Status = "incomplete" | "stored";
export type Receipt = {
  id: string; status: Status; missing: string[]; trust: Trust; reasons: string[];
  package: string | null; version: string | null;
};
export type Build = Receipt & {
  builder: string; gh_repo: string; run_id: number; run_attempt: number;
  received_at: string; stored_at: string | null;
};
export type Caller = { b: Builder; run: Omit<GhRun, "status"> };

const err = (status: 401 | 403 | 404 | 409 | 413 | 422, message: string) => new HTTPException(status, { message });
const idOf = (run: { id: number; run_attempt: number }) => `${run.id}-${run.run_attempt}`;

// Who is calling: the allowlisted builder, and the one run its token speaks for.
export async function caller(authorization: string | undefined): Promise<Caller> {
  const c = await verifyToken(authorization);
  // The repository's id too: a repository deleted and made again keeps the name, not the id.
  const b = BUILDERS.find((x) => x.gh_repo === c.repository && String(x.gh_repo_id) === c.repository_id
    && `${x.gh_repo}/${x.workflow}@refs/heads/${x.branch}` === c.workflow_ref);
  if (!b) throw err(403, `not an allowlisted builder: ${c.workflow_ref} of repository ${c.repository} (${c.repository_id})`);
  if (/^pull_request/.test(c.event_name)) throw err(403, `a ${c.event_name} run may not push`);
  return { b, run: {
    id: Number(c.run_id), run_attempt: Number(c.run_attempt), path: b.workflow, head_branch: b.branch,
    repository: { full_name: b.gh_repo },
  } };
}

// The sha256 of each file not stored yet, once each, in the record's order. A stored object of
// another size than the record gives means the record is wrong.
async function missingOf(sql: Sql, rec: RecordV2): Promise<string[]> {
  const files = recordFiles(rec);
  const have = new Map((await sql`select sha256, size_bytes::float8 as size from cas_objects
    where sha256 = any(${`{${files.map((f) => f.sha256).join(",")}}`}::text[])`).map((r) => [r.sha256 as string, r.size as number]));
  for (const f of files)
    if (have.has(f.sha256) && have.get(f.sha256) !== f.size_bytes)
      throw err(422, `${f.file}: size_bytes is ${f.size_bytes}, but ${f.sha256} has ${have.get(f.sha256)} bytes`);
  return [...new Set(files.map((f) => f.sha256))].filter((s) => !have.has(s));
}

function parseRecord(body: string): RecordV2 {
  if (body.length > RECORD_MAX) throw err(422, `record: over ${RECORD_MAX} characters`);
  let raw: unknown;
  try {
    raw = JSON.parse(body);
  } catch {
    throw err(422, "record: not JSON");
  }
  const parsed = RecordV2.safeParse(raw);
  if (!parsed.success)
    throw err(422, `record: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
  return parsed.data;
}

// What the schema leaves open but storing needs.
function checkFiles(rec: RecordV2) {
  const files = recordFiles(rec);
  const big = files.filter((f) => f.size_bytes > FILE_MAX);
  if (big.length)
    throw err(413, `over the ${FILE_MAX / 1e6} MB a file may have here: ${big.map((f) => `${f.file} (${f.size_bytes} bytes)`).join(", ")}`);
  if (rec.tarball && !(rec.package && rec.version)) throw err(422, "record: a tarball needs its package and version");
  // build_files holds one package file per artifact.
  if (new Set(files.map((f) => f.artifact)).size < files.length) throw err(422, "record: two files name the same artifact");
}

// POST /v1/builds. The first call records the build; any call that finds every file stored
// finishes it, and says so again each time after.
export async function pushBuild(env: Pick<Env, "BUCKET">, sql: Sql, { b, run }: Caller, body: string): Promise<Receipt> {
  const rec = parseRecord(body);
  const j = judge(b, run, rec);
  if ("refused" in j) throw err(403, j.refused);
  checkFiles(rec);
  const missing = await missingOf(sql, rec);
  const key = sql`gh_repo = ${b.gh_repo} and run_id = ${run.id} and run_attempt = ${run.run_attempt}`;
  try {
    await sql`insert into build_runs (gh_repo, run_id, run_attempt, builder, status, trust, reasons,
        head_branch, package, version, record, received_at)
      values (${b.gh_repo}, ${run.id}, ${run.run_attempt}, ${b.id}, 'incomplete', ${j.trust}, ${sql.json(j.reasons)},
        ${run.head_branch}, ${rec.package}, ${rec.version}, ${sql.json(rec as never)}, now())
      on conflict (gh_repo, run_id, run_attempt) do update set status = excluded.status, trust = excluded.trust,
        reasons = excluded.reasons, error = null, package = excluded.package, version = excluded.version,
        record = excluded.record, received_at = excluded.received_at, updated_at = now()
      where build_runs.status in ('failed', 'refused')`;
  } catch (e) {
    // Class 22, data exception: JSON that jsonb cannot hold, such as \u0000 in a string.
    if (/^22/.test((e as { code?: string }).code ?? "")) throw err(422, `record: ${(e as Error).message}`);
    throw e;
  }
  // Compared as jsonb: neither key order nor whitespace makes a record different.
  const [row] = await sql`select status, trust, reasons, record = ${sql.json(rec as never)}::jsonb as same from build_runs where ${key}`;
  if (!row.same) throw err(409, `build ${idOf(run)} was recorded with a different record`);
  const receipt = (status: Status): Receipt => ({
    id: idOf(run), status, missing, trust: row.trust, reasons: row.reasons, package: rec.package, version: rec.version,
  });
  if (row.status === "stored") return receipt("stored");
  if (missing.length) return receipt("incomplete");

  if (rec.tarball)
    try {
      await ingestSource(env.BUCKET, sql, rec.tarball.sha256, {
        git_url: rec.source.git_url, git_branch: rec.source.branch ?? null, git_commit: rec.source.commit,
      }, { package: rec.package!, version: rec.version! });
    } catch (e) {
      if (!(e instanceof BadSource)) throw e;
      await sql`update build_runs set error = ${e.message}, updated_at = now() where ${key}`;
      throw err(422, `${rec.tarball.file}: ${e.message}`);
    }
  // Two identical calls can both get here; the second changes nothing. A run the pull ingested
  // with this same record is finished here too, and so gets its receipt.
  await sql.begin(async (tx) => {
    await tx`update build_runs set status = 'stored', src_sha256 = ${rec.tarball?.sha256 ?? null}, error = null,
      received_at = coalesce(received_at, now()), stored_at = now(), updated_at = now() where ${key} and status <> 'stored'`;
    await insertFiles(tx, b, run, rec);
  });
  return receipt("stored");
}

// PUT /v1/builds/{id}/files/{sha256}. R2 checks the bytes against the sha256.
export async function pushFile(
  env: Pick<Env, "BUCKET">, sql: Sql, { b, run }: Caller, id: string, sha256: string,
  contentLength: string | undefined, body: ReadableStream<Uint8Array> | null,
): Promise<void> {
  if (id !== idOf(run)) throw err(403, `the token is for build ${idOf(run)}, not ${id}`);
  const [row] = await sql`select record from build_runs where gh_repo = ${b.gh_repo} and run_id = ${run.id}
    and run_attempt = ${run.run_attempt} and received_at is not null`;
  if (!row) throw err(404, `no build ${id}: POST its record to /v1/builds first`);
  const file = recordFiles(row.record as RecordV2).find((f) => f.sha256 === sha256);
  if (!file) throw err(422, `the record of build ${id} names no file ${sha256}`);
  if (!body || contentLength !== String(file.size_bytes))
    throw err(422, `${file.file}: content-length is ${contentLength ?? "missing"}, the record says ${file.size_bytes}`);
  try {
    await storeObject(env.BUCKET, sql, sha256, async () => ({ body, size: file.size_bytes }), runUrl(b, run));
  } catch (e) {
    // R2's BadDigest, by its code or its wording ("The SHA-256 checksum you specified did not match ...").
    if (/\b10037\b|sha-?256.*match/i.test((e as Error).message)) throw err(422, `${file.file}: the bytes do not hash to ${sha256}`);
    throw e;
  }
}

// GET /v1/builds/{id}: a pushed build, or null. A run id is unique across GitHub.
export async function build(sql: Sql, id: string): Promise<Build | null> {
  const m = /^(\d{1,15})-(\d{1,9})$/.exec(id);
  const [row] = m ? await sql`select status, builder, gh_repo, package, version, trust, reasons, record, received_at, stored_at
    from build_runs where run_id = ${m[1]} and run_attempt = ${m[2]} and received_at is not null` : [];
  if (!m || !row) return null;
  const { record, received_at, stored_at, ...rest } = row;
  return {
    ...rest, id, run_id: Number(m[1]), run_attempt: Number(m[2]), missing: await missingOf(sql, record),
    received_at: received_at.toISOString(), stored_at: stored_at?.toISOString() ?? null,
  } as Build;
}
