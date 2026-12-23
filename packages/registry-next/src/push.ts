// Finished builds pushed by an allowlisted builder (ADR 0021, #166): build record v2, then each
// file of it the registry does not have. A build is `incomplete` until every file is stored, then
// `stored` for good. What each of its jobs wrote (#384) comes after, and `stored` does not wait for it.
// build_runs can still hold rows of the pull that came before pushes (#297), `ingested`, `refused` or
// `failed`, with no received_at: a push replaces the last two.
//
// Nothing here publishes: builds.ts does, later, from the cron. So the source tarball is not opened
// either: package_versions and docs/ hold what publications serve, and their first writer wins, so a
// report must never write them.
import { HTTPException } from "hono/http-exception";
import type { Sql, TransactionSql } from "postgres";
import type { Env } from "./db.ts";
import { fateOf } from "./builds.ts";
import type { Fate } from "./builds.ts";
import { MANIFEST_SCAN, TEXT, captureKey, putManifest } from "./capture.ts";
import { NotGzip, TooLong, gunzip, putGzipStream, readHead } from "./compress.ts";
import { isoOrNull } from "./gate.ts";
import { storeObject } from "./ingest.ts";
import { branchVersion } from "./observe.ts";
import { BUILDERS, RECORD_MAX, judge, notJsonb, parseRecord, recordBranch, recordFiles, recordText } from "./record.ts";
import type { Builder, RecordV2, Run, Trust } from "./record.ts";
import { verifyToken } from "./oidc.ts";
import { biocVersions } from "./store.ts";

// Cloudflare's own limit on a request body; larger files need ADR 0020's presigned uploads.
const FILE_MAX = 100_000_000;

type Status = "incomplete" | "stored";
// A job whose log has not arrived. It never keeps a build from being stored.
export type MissingOutput = { job_id: number; kind: "log" };
export type Receipt = {
  id: string; status: Status; missing: string[]; outputs_missing: MissingOutput[]; trust: Trust; reasons: string[];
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

// ---------- jobs ----------

type RecordJob = Record<string, unknown> & { job_id: number };
// The jobs a record names by a usable id, once each. The inherited ones too, which ran in an earlier attempt:
// a push that failed can be made again by running only the last jobs again, and then every other one is
// inherited. GitHub lists such a job under a new id with its old times, and serves its log there, so one job
// can have a row, and a log, per attempt: what asks which job is newest goes by when it finished.
function recordJobs(rec: RecordV2): RecordJob[] {
  const jobs = rec.jobs.filter((j): j is RecordJob => Number.isSafeInteger(j.job_id) && (j.job_id as number) > 0 && (j.job_id as number) < 1e15);
  return [...new Map(jobs.map((j) => [j.job_id, j])).values()];
}

// Each of them into job_runs, once. `failure` stays false there: it is r-universe's _failure, a newer commit's
// build beside the one it shows.
async function insertJobs(sql: Sql, { b, run }: Caller, rec: RecordV2, jobs: RecordJob[], bioc_version: string | null) {
  const str = (v: unknown) => (typeof v === "string" ? v : null);
  const when = (v: unknown) => (/^\d{4}-/.test(str(v) ?? "") ? isoOrNull(v as string) : null);
  const rows = jobs.map((j) => {
    const from = when(j.started_at), to = when(j.completed_at);
    return { job: j.job_id, config: str(j.config), r: str(j.r_version), check: str(j.verdict), built_at: to,
      time_s: from && to ? Math.min(Math.max(0, Math.round((Date.parse(to) - Date.parse(from)) / 1000)), 1e9) : null };
  });
  await sql`insert into job_runs (builder, universe, job, package, version, src_sha256, config, r, "check", time_s,
      bioc_version, commit, built_at, build_id, first_obs_ts, last_obs_ts)
    select ${b.id}, ${b.id}, x.job, ${rec.package}, ${rec.version}, ${rec.tarball?.sha256 ?? null}, x.config, x.r, x."check", x.time_s,
      ${bioc_version}, ${rec.source.commit}, x.built_at, ${idOf(run)}, now(), now()
    from jsonb_to_recordset(${sql.json(rows)}) as x(job bigint, config text, r text, "check" text, time_s integer, built_at timestamptz)
    on conflict do nothing`;
}

async function outputsMissing(sql: Sql, builder: string, jobs: RecordJob[]): Promise<MissingOutput[]> {
  const have = new Set((await sql`select job::float8 as job from capture_queue where builder = ${builder} and universe = ${builder}
    and kind = 'log' and status = 'done' and job in (select jsonb_array_elements(${sql.json(jobs.map((j) => j.job_id))})::bigint)`)
    .map((r) => r.job as number));
  return jobs.filter((j) => !have.has(j.job_id)).map((j) => ({ job_id: j.job_id, kind: "log" }));
}

// ---------- the build ----------

// POST /v1/builds. The first call records the build; any call that finds every file stored
// finishes it, and says so again each time after.
export async function pushBuild(sql: Sql, { b, run }: Caller, body: ReadableStream<Uint8Array> | null): Promise<Receipt> {
  const { text, rec } = await readRecord(body);
  const j = judge(b, run, rec);
  if ("refused" in j) throw err(403, j.refused);
  const files = recordFiles(rec);
  checkFiles(rec, files);
  const have = await storedSizes(sql, files), missing = missingOf(files, have);
  checkSizes(files, have);
  const key = sql`gh_repo = ${b.gh_repo} and run_id = ${run.id} and run_attempt = ${run.run_attempt}`;
  const bioc_version = branchVersion(recordBranch(rec) ?? undefined, await biocVersions(sql)) ?? null;
  try {
    await sql`insert into build_runs (gh_repo, run_id, run_attempt, builder, status, trust, reasons,
        head_branch, package, version, bioc_version, record, received_at)
      values (${b.gh_repo}, ${run.id}, ${run.run_attempt}, ${b.id}, 'incomplete', ${j.trust}, ${sql.json(j.reasons)},
        ${b.branch}, ${rec.package}, ${rec.version}, ${bioc_version}, ${text}::text::jsonb, now())
      on conflict (gh_repo, run_id, run_attempt) do update set status = excluded.status, trust = excluded.trust,
        reasons = excluded.reasons, error = null, package = excluded.package, version = excluded.version,
        bioc_version = excluded.bioc_version,
        record = excluded.record, received_at = excluded.received_at, updated_at = now()
      where build_runs.status in ('failed', 'refused')`;
  } catch (e) {
    throw notJsonb(e) ? err(422, `record: ${(e as Error).message}`) : e;
  }
  // The whole text as jsonb, unknown fields and all: only key order and whitespace do not count.
  const [row] = await sql`select status, trust, reasons, record = ${text}::text::jsonb as same from build_runs where ${key}`;
  if (!row.same) throw err(409, `build ${idOf(run)} was recorded with a different record`);
  // On every call: a build can have been recorded by the Worker of before.
  const jobs = recordJobs(rec);
  await insertJobs(sql, { b, run }, rec, jobs, bioc_version);
  const outputs_missing = await outputsMissing(sql, b.id, jobs);
  const receipt = (status: Status): Receipt => ({
    // `missing` was read before the row: another call may have finished the build in between.
    id: idOf(run), status, missing: status === "stored" ? [] : missing, outputs_missing,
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

// The record of the caller's build `id`, once it was pushed.
async function pushedRecord(sql: Sql, { b, run }: Caller, id: string): Promise<RecordV2> {
  if (id !== idOf(run)) throw err(403, `the token is for build ${idOf(run)}, not ${id}`);
  const [row] = await sql`select record from build_runs where gh_repo = ${b.gh_repo} and run_id = ${run.id}
    and run_attempt = ${run.run_attempt} and received_at is not null`;
  if (!row) throw err(404, `no build ${id}: POST its record to /v1/builds first`);
  return row.record as RecordV2;
}

// PUT /v1/builds/{id}/files/{sha256}. R2 checks the bytes against the sha256. For a file already
// stored the body is not read, whatever it holds: `stored` says that the bytes with this sha256 are
// here, which is true, and nothing sent can change them.
export async function pushFile(
  env: Pick<Env, "BUCKET">, sql: Sql, who: Caller, id: string, sha256: string,
  contentLength: string | undefined, body: ReadableStream<Uint8Array> | null,
): Promise<void> {
  const { b, run } = who;
  const file = recordFiles(await pushedRecord(sql, who, id)).find((f) => f.sha256 === sha256);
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
  checkSizes([file], await storedSizes(sql, [file]));
}

// ---------- what its jobs wrote ----------

// A log gzipped, and unpacked: GitHub's largest seen is 226 MB. Check output: its text in all and per file,
// and the JSON that carries it, whose escapes take room too. One file of it is held in memory, of a log none.
const LOG_MAX = 50_000_000, LOG_UNPACKED = 1_000_000_000;
const CHECK_TEXT = 16_000_000, CHECK_FILE = 4_000_000, CHECK_JSON = 24_000_000, CHECK_FILES = 10_000;

// What may follow what in a check output, outside its strings: N a file's name, T its text, ^ the start.
const CHECK_SHAPE = new Set(["^{", "{N", "N:", ":T", "T,", ",N", "T}"]);

// A check output as sent, a JSON object of file name -> text, checked and passed on a string at a time. JSON.parse
// only ever sees one string, of a length already counted. Parsed whole, 24 MB of "[]," took 500 MB in workerd, and
// a valid one up to 240 (measured 2026-12-23); this takes a heap of 48.
async function* checkOutput(body: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
  const utf8 = new TextDecoder(), bytes = new TextEncoder();
  let last = "^", files = 0, size = 0, name = "";
  // The string being read: as sent, its length (an escape counts as one), and where in an escape it is.
  let inside = false, raw = "", n = 0, escaped = false, hex = 0;
  for await (const chunk of gunzip(body, CHECK_JSON)) {
    let from = 0;
    for (let i = 0; i < chunk.length; i++) {
      const c = chunk[i];
      if (!inside) {
        if (c === 0x20 || c === 0x0a || c === 0x0d || c === 0x09) continue;
        inside = c === 0x22;
        const next = !inside ? String.fromCharCode(c) : last === ":" ? "T" : "N";
        if (!CHECK_SHAPE.has(last + next)) throw err(422, "check: not a JSON object of file name -> text, with a file");
        [last, from, raw, n] = [next, i, "", 0];
      } else if (escaped) [escaped, hex] = [false, c === 0x75 ? 4 : 0];
      else if (hex) hex--;
      else if (c !== 0x22) {
        escaped = c === 0x5c;
        if (++n > CHECK_FILE) throw err(413, `check: ${last === "T" ? name.slice(0, 200) : "a file name"} is over ${CHECK_FILE} bytes`);
      } else {
        inside = false;
        raw += utf8.decode(chunk.subarray(from, i + 1));
        let text: string;
        try {
          text = JSON.parse(raw);
        } catch {
          throw err(422, "check: not JSON");
        }
        if (last === "N") {
          name = text;
          if (++files > CHECK_FILES) throw err(413, `check: over ${CHECK_FILES} files`);
        } else {
          const length = bytes.encode(text).length;
          if (length > CHECK_FILE) throw err(413, `check: ${name.slice(0, 200)} is over ${CHECK_FILE} bytes`);
          if ((size += length) > CHECK_TEXT) throw err(413, `check: over ${CHECK_TEXT} bytes of text`);
        }
        yield bytes.encode(last === "T" ? `:${raw}` : `${files > 1 ? "," : "{"}${raw}`);
      }
    }
    if (inside) raw += utf8.decode(chunk.subarray(from), { stream: true });
  }
  if (last !== "}") throw err(422, "check: not JSON");
  yield bytes.encode("}");
}

// workerd has it, its types do not.
const streamFrom = (x: AsyncIterable<Uint8Array>) =>
  (ReadableStream as unknown as { from(x: AsyncIterable<Uint8Array>): ReadableStream<Uint8Array> }).from(x);

// PUT /v1/builds/{id}/jobs/{job_id}/{log,check}: one job's log or check output, gzipped, kept as r-universe's
// are (capture.ts) under the builder's id. It is unpacked, within limits, and packed again here, so what is
// stored can be read. The first one stays: for a job that has one, the body is not read, and of several at once
// the first complete one is kept.
export async function pushOutput(
  env: Pick<Env, "BUCKET">, sql: Sql, who: Caller, id: string, job_id: string, kind: "log" | "check",
  head: { type: string | undefined; length: string | undefined }, body: ReadableStream<Uint8Array> | null,
): Promise<void> {
  const rec = await pushedRecord(sql, who, id), universe = who.b.id, key = captureKey(kind, universe, job_id);
  if (!recordJobs(rec).some((j) => String(j.job_id) === job_id))
    throw err(422, `the record of build ${id} names no job ${job_id}`);
  if ((await sql`select 1 from capture_queue where builder = ${universe} and universe = ${universe} and job = ${job_id}
    and kind = ${kind}`).length) return;
  if (head.type !== "application/gzip") throw err(422, `content-type is ${head.type ?? "missing"}, not application/gzip`);
  if (!/^\d{1,15}$/.test(head.length ?? "")) throw err(422, `content-length is ${head.length ?? "missing"}`);
  const max = kind === "log" ? LOG_MAX : CHECK_JSON;
  if (Number(head.length) > max) throw err(413, `${kind}: over ${max} bytes gzipped`);
  // The object and its row, in one transaction that inserts the row first: another call's insert waits for this one
  // to commit, and then does nothing, or takes over when it failed or died. So the row is never seen before the
  // object is there, nor as 'pending'. True when this call wrote it.
  // ponytail: Postgres gives up on a call that is silent for a minute; one whose R2 request still lands after that
  // could replace the log of the next. Keep the etag in the row if that is ever seen.
  const settle = (store?: () => Promise<unknown>) => sql.begin(async (tx) => {
    await tx`set local idle_in_transaction_session_timeout = '60s'`;
    if (!(await tx`insert into capture_queue (builder, universe, job, kind, status, done_at)
      values (${universe}, ${universe}, ${job_id}, ${kind}, 'done', now()) on conflict do nothing returning 1`).length) return false;
    // There without a row: from a call that stopped before it committed.
    let stored = await env.BUCKET.head(key);
    const wrote = !stored;
    if (!stored) {
      await store!();
      stored = await env.BUCKET.head(key);
    }
    const env_bytes = kind === "check" ? null
      : await putManifest(env.BUCKET, universe, job_id, (await readHead(env.BUCKET, key, MANIFEST_SCAN))!);
    await tx`update capture_queue set bytes = ${stored!.size}, env_bytes = ${env_bytes}
      where builder = ${universe} and universe = ${universe} and job = ${job_id} and kind = ${kind}`;
    return wrote;
  }) as Promise<boolean>;
  if (await env.BUCKET.head(key)) await settle();
  else {
    const sent = body ?? new Blob([]).stream();
    try {
      await (kind === "log" ? putGzipStream(env.BUCKET, key, gunzip(sent, LOG_UNPACKED), TEXT, undefined, settle)
        : putGzipStream(env.BUCKET, key, streamFrom(checkOutput(sent)), { contentType: "application/json" }, undefined, settle));
    } catch (e) {
      if (e instanceof TooLong) throw err(413, `${kind}: ${e.message}`);
      if (e instanceof NotGzip) throw err(422, `${kind}: not whole gzip: ${e.message}`);
      throw e;
    }
  }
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
    outputs_missing: await outputsMissing(sql, row.builder, recordJobs(record as RecordV2)),
    received_at: received_at.toISOString(), stored_at: stored_at?.toISOString() ?? null,
    publication: await fateOf(sql, { ...row, run_id: Number(m[1]), run_attempt: Number(m[2]) } as Parameters<typeof fateOf>[1]),
  } as Build;
}
