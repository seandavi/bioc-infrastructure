// Finished builds pushed by an allowlisted builder (ADR 0021, #166): build record v2, then each
// file of it the registry does not have. A build is `incomplete` until every file is stored, then
// `stored` for good. build_runs can still hold rows of the pull that came before pushes (#297),
// `ingested`, `refused` or `failed`, with no received_at: a push replaces the last two.
//
// Nothing here publishes: builds.ts does, later, from the cron. So the source tarball is not opened
// either: package_versions and docs/ hold what publications serve, and their first writer wins, so a
// report must never write them.
import { HTTPException } from "hono/http-exception";
import type { Sql, TransactionSql } from "postgres";
import { retry } from "./db.ts";
import type { Env } from "./db.ts";
import { fateOf } from "./builds.ts";
import type { Fate } from "./builds.ts";
import { storeObject } from "./ingest.ts";
import { BUILDERS, RECORD_MAX, judge, notJsonb, parseRecord, recordFiles, recordText } from "./record.ts";
import type { Builder, RecordV2, Run, Trust } from "./record.ts";
import { verifyToken } from "./oidc.ts";

// Cloudflare's own limit on a request body; larger files need ADR 0020's presigned uploads.
const FILE_MAX = 100_000_000;

type Status = "incomplete" | "stored";
export type Receipt = {
  id: string; status: Status; missing: string[]; trust: Trust; reasons: string[];
  package: string | null; version: string | null;
};
export type Build = Receipt & {
  builder: string; gh_repo: string; run_id: number; run_attempt: number;
  received_at: string; stored_at: string | null;
  publication: Fate;
};
export type Caller = { b: Builder; run: Run };

const err = (status: 401 | 403 | 404 | 409 | 413 | 422, message: string) => new HTTPException(status, { message });
const idOf = (run: Run) => `${run.id}-${run.run_attempt}`;

// Who is calling: the allowlisted builder, and the one run its token speaks for.
export async function caller(authorization: string | undefined): Promise<Caller> {
  const c = await verifyToken(authorization);
  // The repository's id too: a repository deleted and made again keeps the name, not the id.
  const b = BUILDERS.find((x) => x.gh_repo === c.repository && String(x.gh_repo_id) === c.repository_id
    && `${x.gh_repo}/${x.workflow}@refs/heads/${x.branch}` === c.workflow_ref);
  if (!b) throw err(403, `not an allowlisted builder: ${c.workflow_ref} of repository ${c.repository} (${c.repository_id})`);
  if (c.event_name !== b.event) throw err(403, `a ${c.event_name} run may not push, only ${b.event}`);
  // The repository, workflow and run are the same for every job of the run that can ask for a
  // token; the environment names the one that delivers.
  if (c.environment !== b.environment) throw err(403, `the job is not in the ${b.environment} environment`);
  if (c.job_workflow_ref !== undefined && c.job_workflow_ref !== c.workflow_ref)
    throw err(403, `the job is of another workflow: ${c.job_workflow_ref}`);
  return { b, run: { id: Number(c.run_id), run_attempt: Number(c.run_attempt) } };
}

type File = { file: string; sha256: string; size_bytes: number; artifact: string };
// The size of each of the files that is stored, by sha256.
const storedSizes = async (sql: Sql, files: File[]) => new Map((await sql`select sha256, size_bytes::float8 as size
  from cas_objects where sha256 = any(${`{${files.map((f) => f.sha256).join(",")}}`}::text[])`).map((r) => [r.sha256 as string, r.size as number]));
// The sha256 of each file not stored yet, once each, in the record's order.
const missingOf = (files: File[], have: Map<string, number>) => [...new Set(files.map((f) => f.sha256))].filter((s) => !have.has(s));
// A stored file of another size than the record gives means the record is wrong.
function checkSizes(files: File[], have: Map<string, number>) {
  for (const f of files)
    if (have.has(f.sha256) && have.get(f.sha256) !== f.size_bytes)
      throw err(422, `${f.file}: size_bytes is ${f.size_bytes}, but ${f.sha256} has ${have.get(f.sha256)} bytes`);
}

async function readRecord(body: ReadableStream<Uint8Array> | null): Promise<{ text: string; rec: RecordV2 }> {
  const text = await recordText(body);
  if (text === null) throw err(422, `record: over ${RECORD_MAX} bytes`);
  let parsed;
  try {
    parsed = parseRecord(text);
  } catch {
    throw err(422, "record: not JSON");
  }
  if ("error" in parsed) throw err(422, `record: ${parsed.error}`);
  return { text, rec: parsed.rec };
}

// What the schema leaves open.
function checkFiles(rec: RecordV2, files: File[]) {
  const big = files.filter((f) => f.size_bytes > FILE_MAX);
  if (big.length)
    throw err(413, `over the ${FILE_MAX / 1e6} MB a file may have here: ${big.map((f) => `${f.file} (${f.size_bytes} bytes)`).join(", ")}`);
  if (rec.tarball && !(rec.package && rec.version)) throw err(422, "record: a tarball needs its package and version");
  // build_files holds one package file per artifact.
  if (new Set(files.map((f) => f.artifact)).size < files.length) throw err(422, "record: two files name the same artifact");
}

// The record's files into build_files, once their bytes are in cas/.
async function insertFiles(tx: TransactionSql, { b, run }: Caller, rec: RecordV2) {
  await tx`insert into build_files (gh_repo, run_id, run_attempt, artifact, config, file, sha256,
      os, distro, arch, r_version, "check", image, source_sha256)
    select ${b.gh_repo}, ${run.id}, ${run.run_attempt}, x.*
    from jsonb_to_recordset(${tx.json(recordFiles(rec) as never)}) as x(artifact text, config text, file text, sha256 text,
      os text, distro text, arch text, r_version text, "check" text, image text, source_sha256 text)
    on conflict do nothing`;
}

// POST /v1/builds. The first call records the build; any call that finds every file stored
// finishes it, and says so again each time after.
export async function pushBuild(sql: Sql, { b, run }: Caller, body: ReadableStream<Uint8Array> | null): Promise<Receipt> {
  const { text, rec } = await readRecord(body);
  const j = judge(b, run, rec);
  if ("refused" in j) throw err(403, j.refused);
  const files = recordFiles(rec);
  checkFiles(rec, files);
  // Safe to repeat: the row is inserted once, and finished once, whoever asks.
  return retry(sql, "push/record", () => recordBuild(sql, { b, run }, { text, rec, files, ...j }));
}

async function recordBuild(sql: Sql, { b, run }: Caller, { text, rec, files, trust, reasons }: {
  text: string; rec: RecordV2; files: File[]; trust: Trust; reasons: string[];
}): Promise<Receipt> {
  const have = await storedSizes(sql, files), missing = missingOf(files, have);
  checkSizes(files, have);
  const key = sql`gh_repo = ${b.gh_repo} and run_id = ${run.id} and run_attempt = ${run.run_attempt}`;
  try {
    await sql`insert into build_runs (gh_repo, run_id, run_attempt, builder, status, trust, reasons,
        head_branch, package, version, record, received_at)
      values (${b.gh_repo}, ${run.id}, ${run.run_attempt}, ${b.id}, 'incomplete', ${trust}, ${sql.json(reasons)},
        ${b.branch}, ${rec.package}, ${rec.version}, ${text}::text::jsonb, now())
      on conflict (gh_repo, run_id, run_attempt) do update set status = excluded.status, trust = excluded.trust,
        reasons = excluded.reasons, error = null, package = excluded.package, version = excluded.version,
        record = excluded.record, received_at = excluded.received_at, updated_at = now()
      where build_runs.status in ('failed', 'refused')`;
  } catch (e) {
    throw notJsonb(e) ? err(422, `record: ${(e as Error).message}`) : e;
  }
  // The whole text as jsonb, unknown fields and all: only key order and whitespace do not count.
  const [row] = await sql`select status, trust, reasons, record = ${text}::text::jsonb as same from build_runs where ${key}`;
  if (!row.same) throw err(409, `build ${idOf(run)} was recorded with a different record`);
  const receipt = (status: Status): Receipt => ({
    // `missing` was read before the row: another call may have finished the build in between.
    id: idOf(run), status, missing: status === "stored" ? [] : missing,
    trust: row.trust, reasons: row.reasons, package: rec.package, version: rec.version,
  });
  if (row.status === "stored") return receipt("stored");
  if (missing.length) return receipt("incomplete");

  // Two identical calls can both get here; the second changes nothing. An `ingested`
  // row with this same record is finished here too, and so gets its receipt.
  await sql.begin(async (tx) => {
    const won = await tx`update build_runs set status = 'stored', src_sha256 = ${rec.tarball?.sha256 ?? null}, error = null,
      received_at = coalesce(received_at, now()), stored_at = now(), updated_at = now() where ${key} and status <> 'stored' returning 1`;
    if (won.length) await insertFiles(tx, { b, run }, rec);
  });
  return receipt("stored");
}

// PUT /v1/builds/{id}/files/{sha256}. R2 checks the bytes against the sha256. For a file already
// stored the body is not read, whatever it holds: `stored` says that the bytes with this sha256 are
// here, which is true, and nothing sent can change them.
export async function pushFile(
  env: Pick<Env, "BUCKET">, sql: Sql, { b, run }: Caller, id: string, sha256: string,
  contentLength: string | undefined, body: ReadableStream<Uint8Array> | null,
): Promise<void> {
  if (id !== idOf(run)) throw err(403, `the token is for build ${idOf(run)}, not ${id}`);
  // Nothing reads the body until storeObject() has asked the database and R2 whether the file is there. Once
  // it is in R2 a loss needs no body: the object is found there, by the retry or by the client's next PUT.
  const [row] = await retry(sql, "push/file", () => sql`select record from build_runs where gh_repo = ${b.gh_repo}
    and run_id = ${run.id} and run_attempt = ${run.run_attempt} and received_at is not null`);
  if (!row) throw err(404, `no build ${id}: POST its record to /v1/builds first`);
  const file = recordFiles(row.record as RecordV2).find((f) => f.sha256 === sha256);
  if (!file) throw err(422, `the record of build ${id} names no file ${sha256}`);
  if (contentLength !== String(file.size_bytes))
    throw err(422, `${file.file}: content-length is ${contentLength ?? "missing"}, the record says ${file.size_bytes}`);
  try {
    await storeObject(env.BUCKET, sql, sha256, async () => ({ body: body ?? new Blob([]).stream(), size: file.size_bytes }),
      `https://github.com/${b.gh_repo}/actions/runs/${run.id}/attempts/${run.run_attempt}`);
  } catch (e) {
    // R2's BadDigest, by its code or its wording ("The SHA-256 checksum you specified did not match ...").
    if (/\b10037\b|sha-?256.*match/i.test((e as Error).message)) throw err(422, `${file.file}: the bytes do not hash to ${sha256}`);
    throw e;
  }
  // The object's own size: it may have been stored before this call, or be one R2 held without a row.
  checkSizes([file], await retry(sql, "push/size", () => storedSizes(sql, [file])));
}

// GET /v1/builds/{id}: a pushed build, or null. A run id is unique across GitHub.
export async function build(sql: Sql, id: string): Promise<Build | null> {
  const m = /^([1-9]\d{0,14})-([1-9]\d{0,8})$/.exec(id);
  const [row] = m ? await sql`select status, builder, gh_repo, package, version, trust, reasons, record, received_at, stored_at,
      outcome, decision, decided_at from build_runs where run_id = ${m[1]} and run_attempt = ${m[2]} and received_at is not null` : [];
  if (!m || !row) return null;
  const { record, received_at, stored_at, outcome, decision, decided_at, ...rest } = row, files = recordFiles(record as RecordV2);
  return {
    ...rest, id, run_id: Number(m[1]), run_attempt: Number(m[2]),
    missing: row.status === "stored" ? [] : missingOf(files, await storedSizes(sql, files)),
    received_at: received_at.toISOString(), stored_at: stored_at?.toISOString() ?? null,
    publication: await fateOf(sql, { ...row, run_id: Number(m[1]), run_attempt: Number(m[2]) } as Parameters<typeof fateOf>[1]),
  } as Build;
}
