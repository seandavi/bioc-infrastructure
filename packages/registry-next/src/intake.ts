// Builds pulled from an allowlisted builder's GitHub Actions runs (#297). The run, its artifacts
// and its record.json (build record v2, #288) are read with the registry's own token; nothing a
// builder sends is trusted. A builder's last job may hint at its run (POST /intake/hint), and the
// cron's sweep finds the runs a hint missed. Every package file the record names is copied from
// its artifact into cas/, and R2 refuses bytes that do not hash to the record's sha256.
//
// ponytail: records only. Nothing here publishes: a `publish`-trust record is stored with its
// trust, and feeding the gate from build_runs is the `candidates` work in #297. So the source
// tarball is not opened either: package_versions and docs/ hold what publications serve, and their
// first writer wins, so a report must never write them. Publishing reads the tarball from cas/.
import type { Sql, TransactionSql } from "postgres";
// This z, so that /openapi.json can name RecordV2 whichever module loads first.
import { z } from "@hono/zod-openapi";
import { parseZipCentral } from "./capture.ts";
import type { ZipEntry } from "./capture.ts";
import type { Env } from "./db.ts";
import { R_PKG } from "./gate.ts";
import { storeObject } from "./ingest.ts";
import type { Opened } from "./ingest.ts";

export type Trust = "report" | "publish";
// One allowlist entry. The hint names only a repository and a run; this decides which workflow
// and branch count and how the run is read (`adapter`). r-universe's adapter is #297's next step.
// A pushed build's token must also be of a run started by `event`, from a job in the GitHub
// environment `environment`: that names the one job that delivers, where the workflow alone does not.
export type Builder = {
  id: string; gh_repo: string; gh_repo_id: number; workflow: string; branch: string; event: string; environment: string;
  adapter: "record-v2"; trust: Trust;
};
// ponytail: in code, so a change to who may build is a reviewed pull request. Moves to
// bioc-manifest when it has a schema for builders (#289).
export const BUILDERS: Builder[] = [{
  id: "bioc-builder-toy", gh_repo: "seandavi/bioc-builder-toy", gh_repo_id: 1472217773,
  workflow: ".github/workflows/build-package.yml", branch: "main", event: "workflow_dispatch", environment: "registry-push",
  adapter: "record-v2", trust: "report",
}];

const SHA256 = z.string().regex(/^[0-9a-f]{64}$/);
// Names are capped so that an accepted record always fits the indexes on build_runs and build_files.
const NAME_MAX = 255, FILES_MAX = 64;
const Name = z.string().min(1).max(NAME_MAX);
const PkgFile = z.object({ file: Name, sha256: SHA256, size_bytes: z.number().int().nonnegative(), artifact: Name });
// The fields of record v2 this reads; the rest is kept as written. A failed build's record
// (status `failed:*`) may name no package, version, commit or tarball.
export const RecordV2 = z.looseObject({
  schema_version: z.literal("2"),
  builder: z.looseObject({ id: z.string(), gh_repo: z.string(), run_id: z.number().int(), run_attempt: z.number().int() }),
  package: z.string().max(NAME_MAX).regex(R_PKG).nullable(),
  version: z.string().max(NAME_MAX).regex(/^\d+([.-]\d+)+$/).nullable(),
  status: z.string(),
  source: z.looseObject({
    git_url: z.string().nullable(), branch: z.string().nullable().optional(),
    commit: z.string().regex(/^[0-9a-f]{40}$/).nullable(),
  }),
  tarball: PkgFile.nullable(),
  jobs: z.array(z.looseObject({})),
  binaries: z.array(PkgFile.extend({
    os: z.string().nullable(), distro: z.string().nullable(), arch: z.string().nullable(),
    config: z.string().nullable(), r_version: z.string().nullable(), check: z.string().nullable(),
    image: z.string().nullable().optional(), source_sha256: SHA256.nullable().optional(),
  })),
}).refine((r) => r.status !== "ok" || (r.package && r.version && r.source.commit && r.tarball),
  "an ok record names its package, version, commit and tarball")
  .refine((r) => recordFiles(r).length <= FILES_MAX, `a record names at most ${FILES_MAX} files`)
  .refine((r) => new Set(recordFiles(r).map((f) => `${f.sha256} ${f.size_bytes}`)).size === new Set(recordFiles(r).map((f) => f.sha256)).size,
    "a record gives one sha256 two sizes");
export type RecordV2 = z.infer<typeof RecordV2>;

// The fields of a GitHub workflow run this reads: from GET .../actions/runs/{id} or a listing.
export type GhRun = {
  id: number; run_attempt: number; status: string; path: string; head_branch: string | null;
  repository: { full_name: string };
};

// The registry's trust in one record of one run, from the allowlist and the run as GitHub
// reports it. A run of another workflow, or a record naming another run, is refused. Anything
// short of a Bioconductor build is downgraded to `report`: a branch other than the pinned one
// (feature branches are dispatched too), and a source other than git.bioconductor.org's
// repository of that package (the builder takes any git URL, forks included; #297).
export function judge(b: Builder, run: Omit<GhRun, "status">, rec: RecordV2): { refused: string } | { trust: Trust; reasons: string[] } {
  if (run.repository.full_name !== b.gh_repo || run.path !== b.workflow)
    return { refused: `run is not of ${b.gh_repo}/${b.workflow}` };
  if (rec.builder.gh_repo !== b.gh_repo || rec.builder.run_id !== run.id || rec.builder.run_attempt !== run.run_attempt)
    return { refused: "record.json names another run" };
  const reasons: string[] = [];
  if (run.head_branch !== b.branch) reasons.push(`run is on ${run.head_branch}, not ${b.branch}`);
  const canonical = rec.package ? `https://git.bioconductor.org/packages/${rec.package}` : null;
  const url = rec.source.git_url?.replace(/\.git$/, "") ?? null;
  // Reasons are public, and the URL is the builder's: it may hold a credential, so it is not repeated.
  if (!canonical || url !== canonical) reasons.push("source is not the package's repository on git.bioconductor.org");
  return { trust: b.trust === "publish" && !reasons.length ? "publish" : "report", reasons };
}

// Every package file the record names: the tarball, then the binaries, each by its artifact.
export const recordFiles = <T extends object, B>(rec: { tarball: T | null; binaries: B[] }) => [
  ...(rec.tarball ? [{ ...rec.tarball, config: "source" }] : []),
  ...rec.binaries,
];

type RunKey = Pick<GhRun, "id" | "run_attempt">;
export const runUrl = (b: Builder, run: RunKey) => `https://github.com/${b.gh_repo}/actions/runs/${run.id}/attempts/${run.run_attempt}`;

// The record's files into build_files, once their bytes are in cas/.
export async function insertFiles(tx: TransactionSql, b: Builder, run: RunKey, rec: RecordV2) {
  await tx`insert into build_files (gh_repo, run_id, run_attempt, artifact, config, file, sha256,
      os, distro, arch, r_version, "check", image, source_sha256)
    select ${b.gh_repo}, ${run.id}, ${run.run_attempt}, x.*
    from jsonb_to_recordset(${tx.json(recordFiles(rec) as never)}) as x(artifact text, config text, file text, sha256 text,
      os text, distro text, arch text, r_version text, "check" text, image text, source_sha256 text)
    on conflict do nothing`;
}

// ---------- reading a record ----------

export const RECORD_MAX = 1_000_000;
// The text of a record, or null once it passes RECORD_MAX bytes: nothing past that is read, so
// neither a body without a length nor a small zip entry that inflates to a large one fills memory.
export async function recordText(body: ReadableStream<Uint8Array> | null): Promise<string | null> {
  const utf8 = new TextDecoder();
  let text = "", size = 0;
  for await (const chunk of body ?? []) {
    if ((size += chunk.length) > RECORD_MAX) return null; // leaving the loop cancels the stream
    text += utf8.decode(chunk, { stream: true });
  }
  return text + utf8.decode();
}

// Throws on text that is not JSON.
export function parseRecord(text: string): { rec: RecordV2 } | { error: string } {
  const parsed = RecordV2.safeParse(JSON.parse(text));
  return parsed.success ? { rec: parsed.data }
    : { error: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") };
}

// JSON that jsonb cannot hold: class 22, data exception (\u0000 in a string, a number out of
// range), or 54, program limit exceeded (nested too deep).
export const notJsonb = (e: unknown) => /^(22|54)/.test((e as { code?: string }).code ?? "");

// ---------- GitHub ----------

const API = "https://api.github.com/repos";
const ghHeaders = (token: string) => ({
  "user-agent": "bioc-registry-next", authorization: `Bearer ${token}`, accept: "application/vnd.github+json",
});
// null for 404: no such run, or not visible to the token.
async function ghJson<T>(f: typeof fetch, token: string, path: string): Promise<T | null> {
  const res = await f(`${API}/${path}`, { headers: ghHeaders(token) });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
  return res.json() as Promise<T>;
}
type GhArtifact = { id: number; name: string; expired: boolean; created_at: string };

// One artifact's zip, read by range: its directory once, then any entry streamed. The API
// redirects to blob storage, which rejects a forwarded Authorization header (#162), so the hop is
// taken by hand.
// ponytail: no zip64, so no entry over 4 GB; R2 takes 5 GB in one put. Files that big go through
// the mover (ADR 0020), not artifacts.
async function openZip(f: typeof fetch, token: string, gh_repo: string, id: number) {
  const res = await f(`${API}/${gh_repo}/actions/artifacts/${id}/zip`, { headers: ghHeaders(token), redirect: "manual" });
  if (res.status === 404 || res.status === 410) return null;
  const url = res.headers.get("location");
  if (!url) throw new Error(`artifact ${id}: no redirect (HTTP ${res.status})`);
  const range = async (from: number, to: number) => {
    const r = await f(url, { headers: { range: `bytes=${from}-${to}` } });
    if (r.status !== 206 || !r.body) throw new Error(`artifact ${id}: range HTTP ${r.status}`);
    return r;
  };
  const head = await f(url, { method: "HEAD" });
  if (!head.ok) throw new Error(`artifact ${id}: HEAD HTTP ${head.status}`);
  const total = Number(head.headers.get("content-length") ?? 0);
  if (!total) return null;
  const from = Math.max(0, total - 64 * 1024);
  const entries = parseZipCentral(new Uint8Array(await (await range(from, total - 1)).arrayBuffer()), from);
  if (!entries) throw new Error(`artifact ${id}: no zip directory`);
  // The entry's bytes, inflated; the local header is read first, since its name and extra field
  // can differ in length from the directory's.
  const open = async (e: ZipEntry): Promise<Opened> => {
    const h = new Uint8Array(await (await range(e.offset, e.offset + 29)).arrayBuffer());
    const dv = new DataView(h.buffer, h.byteOffset, h.byteLength);
    if (h.length < 30 || dv.getUint32(0, true) !== 0x04034b50) throw new Error(`artifact ${id}: ${e.name}: no local header`);
    const start = e.offset + 30 + dv.getUint16(26, true) + dv.getUint16(28, true);
    const body = (await range(start, start + e.compressed - 1)).body!;
    if (e.method === 0) return { body, size: e.size };
    if (e.method === 8) return { body: body.pipeThrough(new DecompressionStream("deflate-raw")), size: e.size };
    throw new Error(`artifact ${id}: ${e.name}: compression method ${e.method}`);
  };
  const entry = (file: string) => entries.find((e) => e.name.split("/").pop() === file) ?? null;
  return { entry, open };
}

// ---------- intake ----------

export type IntakeResult = {
  status: "ingested" | "refused" | "failed" | "no_record" | "incomplete" | "stored"; // the last two: pushed (push.ts)
  gh_repo: string; run_id: number; run_attempt: number;
  trust?: Trust | null; reasons?: string[]; package?: string | null; version?: string | null;
  files?: number; error?: string;
};
type Row = {
  status: "ingested" | "refused" | "failed"; trust: Trust | null; reasons: string[]; error: string | null;
  record: string | null;   // the JSON as read: the schema's projection would drop fields
  package: string | null; version: string | null; src_sha256: string | null;
};
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

// false when the run was recorded meanwhile, by a push or by another pull: only a failure is replaced.
async function save(sql: TransactionSql, b: Builder, run: GhRun, r: Row): Promise<boolean> {
  const saved = await sql`insert into build_runs (gh_repo, run_id, run_attempt, builder, status, trust, reasons, error,
      head_branch, package, version, src_sha256, record)
    values (${b.gh_repo}, ${run.id}, ${run.run_attempt}, ${b.id}, ${r.status}, ${r.trust}, ${sql.json(r.reasons)},
      ${r.error}, ${run.head_branch}, ${r.package}, ${r.version}, ${r.src_sha256}, ${r.record}::text::jsonb)
    on conflict (gh_repo, run_id, run_attempt) do update set status = excluded.status, trust = excluded.trust,
      reasons = excluded.reasons, error = excluded.error, package = excluded.package, version = excluded.version,
      src_sha256 = excluded.src_sha256, record = excluded.record, tries = build_runs.tries + 1, updated_at = now()
    where build_runs.status = 'failed' returning 1`;
  return saved.length > 0;
}

// One run of builder b, read and recorded. Idempotent: a run already ingested or refused is
// answered from the database; a failed one is tried again. A run without its record yet (a hint
// sent before the run ends, or a re-run's attempt still going) writes nothing unless the run has
// completed, when it never will have one.
export async function ingestRun(
  env: Pick<Env, "BUCKET" | "GITHUB_TOKEN">, sql: Sql, b: Builder, run: GhRun, f: typeof fetch = fetch,
): Promise<IntakeResult> {
  const token = env.GITHUB_TOKEN!;
  const key = { gh_repo: b.gh_repo, run_id: run.id, run_attempt: run.run_attempt };
  const recorded = async () => {
    const [done] = await sql`select status, trust, reasons, package, version, error from build_runs
      where gh_repo = ${b.gh_repo} and run_id = ${run.id} and run_attempt = ${run.run_attempt} and status <> 'failed'`;
    return done && { ...key, ...done } as IntakeResult;
  };
  const done = await recorded();
  if (done) return done;
  // The result and, for an ingested run, its files: both or neither, and only when this call's result
  // is the one recorded. Were the result saved alone, no later sweep would add the files.
  const finish = async (r: Row, ingested?: RecordV2): Promise<IntakeResult> => {
    const won = await sql.begin(async (tx) => {
      const saved = await save(tx, b, run, r);
      if (saved && ingested) await insertFiles(tx, b, run, ingested);
      return saved;
    });
    if (!won) return (await recorded())!;
    return { ...key, status: r.status, trust: r.trust, reasons: r.reasons, package: r.package, version: r.version,
      files: ingested ? recordFiles(ingested).length : 0, ...(r.error ? { error: r.error } : {}) };
  };
  const refuse = (reason: string, record: Row["record"] = null) => finish({
    status: "refused", trust: null, reasons: [reason], error: null, record, package: null, version: null, src_sha256: null,
  });
  if (run.repository.full_name !== b.gh_repo || run.path !== b.workflow) return refuse(`run is not of ${b.gh_repo}/${b.workflow}`);

  let rec: RecordV2 | undefined, text: string | null = null;
  try {
    const listed = await ghJson<{ artifacts: GhArtifact[] }>(f, token, `${b.gh_repo}/actions/runs/${run.id}/artifacts?per_page=100`);
    // A re-run's artifacts sit beside the earlier attempts' under the same names: the newest wins.
    const byName = new Map<string, GhArtifact>();
    for (const a of [...listed?.artifacts ?? []].filter((a) => !a.expired).sort((x, y) => x.created_at.localeCompare(y.created_at)))
      byName.set(a.name, a);
    const recordArtifact = byName.get("record");
    const zip = recordArtifact && await openZip(f, token, b.gh_repo, recordArtifact.id);
    const entry = zip?.entry("record.json");
    if (!zip || !entry || entry.size > RECORD_MAX) {
      if (run.status !== "completed") return { ...key, status: "no_record" };
      return refuse(entry ? "record.json is too large" : "no record artifact");
    }
    text = await recordText((await zip.open(entry)).body);
    if (text === null) return refuse("record.json is too large");
    const parsed = parseRecord(text);
    await sql`select ${text}::text::jsonb is null`; // throws now, not at whichever save comes later
    if ("error" in parsed) return refuse(`record.json: ${parsed.error}`, text);
    rec = parsed.rec;
    // The record of an earlier attempt, while this one has not written its own.
    if (rec.builder.run_id === run.id && rec.builder.run_attempt < run.run_attempt && run.status !== "completed")
      return { ...key, status: "no_record" };
    const j = judge(b, run, rec);
    if ("refused" in j) return refuse(j.refused, text);

    // Bytes first, so build_files never names an object that is not stored.
    const files = recordFiles(rec);
    const zips = new Map<string, Awaited<ReturnType<typeof openZip>>>();
    for (const file of files) {
      const stored = await storeObject(env.BUCKET, sql, file.sha256, async () => {
        const a = byName.get(file.artifact);
        if (!a) return null;
        if (!zips.has(file.artifact)) zips.set(file.artifact, await openZip(f, token, b.gh_repo, a.id));
        const z = zips.get(file.artifact), e = z?.entry(file.file);
        return z && e ? z.open(e) : null;
      }, runUrl(b, run));
      if (!stored) throw new Error(`artifact ${file.artifact} has no ${file.file}`);
    }
    return await finish({
      status: "ingested", trust: j.trust, reasons: j.reasons, error: null, record: text,
      package: rec.package, version: rec.version, src_sha256: rec.tarball?.sha256 ?? null,
    }, rec);
  } catch (e) {
    if (notJsonb(e)) return refuse(`record.json: ${message(e)}`);
    // Retried by the sweep. A sha256 mismatch is one of these: R2 refuses the put.
    return finish({
      status: "failed", trust: null, reasons: [], error: message(e), record: rec ? text : null,
      package: rec?.package ?? null, version: rec?.version ?? null, src_sha256: null,
    });
  }
}

// POST /intake/hint: "look at this run now". null when the repository is not allowlisted (no
// call to GitHub) or GitHub has no such run.
export async function hint(
  env: Pick<Env, "BUCKET" | "GITHUB_TOKEN">, sql: Sql, gh_repo: string, run_id: number, f: typeof fetch = fetch,
): Promise<IntakeResult | null> {
  const b = BUILDERS.find((x) => x.gh_repo === gh_repo);
  if (!b) return null;
  const run = await ghJson<GhRun>(f, env.GITHUB_TOKEN!, `${gh_repo}/actions/runs/${run_id}`);
  return run ? ingestRun(env, sql, b, run, f) : null;
}

// The cron's sweep: each builder's newest completed runs of its workflow, ingested when not yet,
// at most `limit` per tick across builders. A failed run is tried MAX_TRIES times.
// ponytail: the newest 30 runs per builder, no cursor; a builder running more than 30 between
// ticks needs one (#297's build_runs cursor).
const MAX_TRIES = 5;
export async function sweep(
  env: Pick<Env, "BUCKET" | "GITHUB_TOKEN">, sql: Sql, f: typeof fetch = fetch, limit = 5,
): Promise<{ status: "skipped" } | { status: "swept"; ingested: number; refused: number; failed: number }> {
  if (!env.GITHUB_TOKEN) return { status: "skipped" };
  const n = { ingested: 0, refused: 0, failed: 0 };
  for (const b of BUILDERS) {
    const wf = b.workflow.split("/").pop();
    const listed = await ghJson<{ workflow_runs: GhRun[] }>(f, env.GITHUB_TOKEN,
      `${b.gh_repo}/actions/workflows/${wf}/runs?status=completed&per_page=30`);
    const runs = listed?.workflow_runs ?? [];
    const seen = new Set((await sql`select run_id, run_attempt from build_runs where gh_repo = ${b.gh_repo}
      and run_id = any(${`{${runs.map((r) => r.id).join(",")}}`}::bigint[]) and (status <> 'failed' or tries >= ${MAX_TRIES})`)
      .map((r) => `${r.run_id}/${r.run_attempt}`));
    for (const run of runs) {
      if (limit <= 0) break;
      if (seen.has(`${run.id}/${run.run_attempt}`)) continue;
      limit--;
      const r = await ingestRun(env, sql, b, run, f);
      if (r.status in n) n[r.status as keyof typeof n]++;
    }
  }
  return { status: "swept", ...n };
}
