// Builds pulled from an allowlisted builder's GitHub Actions runs (#297). The run, its artifacts
// and its record.json (build record v2, #288) are read with the registry's own token; nothing a
// builder sends is trusted. A builder's last job may hint at its run (POST /intake/hint), and the
// cron's sweep finds the runs a hint missed. Every package file the record names is copied from
// its artifact into cas/, and R2 refuses bytes that do not hash to the record's sha256.
//
// ponytail: records only. Nothing here publishes: a `publish`-trust record is stored with its
// trust, and feeding the gate from build_runs is the `candidates` work in #297.
import type { Sql, TransactionSql } from "postgres";
// This z, so that /openapi.json can name RecordV2 whichever module loads first.
import { z } from "@hono/zod-openapi";
import { parseZipCentral } from "./capture.ts";
import type { ZipEntry } from "./capture.ts";
import type { Env } from "./db.ts";
import { R_PKG } from "./gate.ts";
import { ingestSource, storeObject } from "./ingest.ts";
import type { Opened } from "./ingest.ts";

export type Trust = "report" | "publish";
// One allowlist entry. The hint names only a repository and a run; this decides which workflow
// and branch count and how the run is read (`adapter`). r-universe's adapter is #297's next step.
export type Builder = {
  id: string; gh_repo: string; gh_repo_id: number; workflow: string; branch: string; adapter: "record-v2"; trust: Trust;
};
// ponytail: in code, so a change to who may build is a reviewed pull request. Moves to
// bioc-manifest when it has a schema for builders (#289).
export const BUILDERS: Builder[] = [{
  id: "bioc-builder-toy", gh_repo: "seandavi/bioc-builder-toy", gh_repo_id: 1472217773,
  workflow: ".github/workflows/build-package.yml", branch: "main", adapter: "record-v2", trust: "report",
}];

const SHA256 = z.string().regex(/^[0-9a-f]{64}$/);
const PkgFile = z.object({ file: z.string().min(1), sha256: SHA256, size_bytes: z.number().int().nonnegative(), artifact: z.string().min(1) });
// The fields of record v2 this reads; the rest is kept as written. A failed build's record
// (status `failed:*`) may name no package, version, commit or tarball.
export const RecordV2 = z.looseObject({
  schema_version: z.literal("2"),
  builder: z.looseObject({ id: z.string(), gh_repo: z.string(), run_id: z.number().int(), run_attempt: z.number().int() }),
  package: z.string().regex(R_PKG).nullable(),
  version: z.string().regex(/^\d+([.-]\d+)+$/).nullable(),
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
  "an ok record names its package, version, commit and tarball");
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
  if (!canonical || url !== canonical) reasons.push(`source is ${url}, not ${canonical}`);
  return { trust: b.trust === "publish" && !reasons.length ? "publish" : "report", reasons };
}

// Every package file the record names: the tarball, then the binaries, each by its artifact.
export const recordFiles = (rec: RecordV2) => [
  ...(rec.tarball ? [{ ...rec.tarball, config: "source" }] : []),
  ...rec.binaries,
];

type RunKey = Pick<GhRun, "id" | "run_attempt">;
export const runUrl = (b: Builder, run: RunKey) => `https://github.com/${b.gh_repo}/actions/runs/${run.id}/attempts/${run.run_attempt}`;

// The record's files into build_files, once their bytes are in cas/.
export async function insertFiles(sql: Sql | TransactionSql, b: Builder, run: RunKey, rec: RecordV2) {
  for (const x of recordFiles(rec)) {
    const bin = "os" in x ? x : null;
    await sql`insert into build_files (gh_repo, run_id, run_attempt, artifact, config, file, sha256,
        os, distro, arch, r_version, "check", image, source_sha256)
      values (${b.gh_repo}, ${run.id}, ${run.run_attempt}, ${x.artifact}, ${x.config ?? null}, ${x.file}, ${x.sha256},
        ${bin?.os ?? null}, ${bin?.distro ?? null}, ${bin?.arch ?? null}, ${bin?.r_version ?? null},
        ${bin?.check ?? null}, ${bin?.image ?? null}, ${bin?.source_sha256 ?? null})
      on conflict do nothing`;
  }
}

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
  record: RecordV2 | Record<string, unknown> | null; package: string | null; version: string | null;
  src_sha256: string | null;
};
const RECORD_MAX = 1_000_000;
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

// false when the run was recorded meanwhile, by a push or by another pull: only a failure is replaced.
async function save(sql: Sql, b: Builder, run: GhRun, r: Row): Promise<boolean> {
  const saved = await sql`insert into build_runs (gh_repo, run_id, run_attempt, builder, status, trust, reasons, error,
      head_branch, package, version, src_sha256, record)
    values (${b.gh_repo}, ${run.id}, ${run.run_attempt}, ${b.id}, ${r.status}, ${r.trust}, ${sql.json(r.reasons)},
      ${r.error}, ${run.head_branch}, ${r.package}, ${r.version}, ${r.src_sha256}, ${r.record ? sql.json(r.record as never) : null})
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
  const finish = async (r: Row, files = 0): Promise<IntakeResult> => {
    if (!await save(sql, b, run, r)) return (await recorded())!;
    return { ...key, status: r.status, trust: r.trust, reasons: r.reasons, package: r.package, version: r.version,
      files, ...(r.error ? { error: r.error } : {}) };
  };
  const refuse = (reason: string, record: Row["record"] = null) => finish({
    status: "refused", trust: null, reasons: [reason], error: null, record, package: null, version: null, src_sha256: null,
  });
  if (run.repository.full_name !== b.gh_repo || run.path !== b.workflow) return refuse(`run is not of ${b.gh_repo}/${b.workflow}`);

  let rec: RecordV2 | undefined;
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
    const raw: unknown = JSON.parse(await new Response((await zip.open(entry)).body).text());
    const parsed = RecordV2.safeParse(raw);
    if (!parsed.success) return refuse(`record.json: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
      raw && typeof raw === "object" ? raw as Record<string, unknown> : null);
    rec = parsed.data;
    // The record of an earlier attempt, while this one has not written its own.
    if (rec.builder.run_id === run.id && rec.builder.run_attempt < run.run_attempt && run.status !== "completed")
      return { ...key, status: "no_record" };
    const j = judge(b, run, rec);
    if ("refused" in j) return refuse(j.refused, rec);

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
    if (rec.tarball)
      await ingestSource(env.BUCKET, sql, rec.tarball.sha256, {
        git_url: rec.source.git_url, git_branch: rec.source.branch ?? null, git_commit: rec.source.commit,
      }, { package: rec.package!, version: rec.version! });
    const result = await finish({
      status: "ingested", trust: j.trust, reasons: j.reasons, error: null, record: rec,
      package: rec.package, version: rec.version, src_sha256: rec.tarball?.sha256 ?? null,
    }, files.length);
    if (result.status === "ingested") await insertFiles(sql, b, run, rec);
    return result;
  } catch (e) {
    // Retried by the sweep. A sha256 mismatch is one of these: R2 refuses the put.
    return finish({
      status: "failed", trust: null, reasons: [], error: message(e), record: rec ?? null,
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
