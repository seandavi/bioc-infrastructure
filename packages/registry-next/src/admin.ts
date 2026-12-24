// The maintenance routes, mounted at /admin behind the key check in index.ts, and the cron that
// drives the same work.
import { Hono } from "hono";
import type { Sql } from "postgres";
import { z } from "zod";
import { ArchiveRefused, importArchive } from "./archive.ts";
import { CHECKS_PER_TICK, DRAIN_SUBREQUESTS, LOGS_PER_TICK, SUBREQUESTS, SUBREQUEST_MARGIN, drain, metered, recordSizes } from "./capture.ts";
import type { CaptureKind } from "./capture.ts";
import { BUILDS_PER_TICK, BUILDS_RESERVE, preview, publishBuilds } from "./builds.ts";
import { connect } from "./db.ts";
import { dispatchBinaryCheck, dispatchChecksPublish } from "./dispatch.ts";
import type { DispatchResult } from "./dispatch.ts";
import type { Env } from "./db.ts";
import { PAGES_PER_TICK, checkStore, reportDue } from "./cleanup.ts";
import { COPY_UNTIL_MS, FILES_PER_TICK, FILE_SUBREQUESTS, copyWaiting } from "./waiting.ts";
import { IMPORT_REPO, importLegacy } from "./import.ts";
import { rewritesDue } from "./lease.ts";
import { POINTERS_PER_CALL, materialize, materializeChecks, materializeVersions } from "./materialize.ts";
import { migrate } from "./migrations.ts";
import { UNIVERSES, observe, refresh } from "./observe.ts";
import { poll } from "./poll.ts";
import { ASSIGNMENTS } from "./record.ts";
import { checkUnresolvable } from "./unresolvable.ts";
import { normArch } from "./dcf.ts";
import {
  IMAGE_BY_DIGEST, REPOS, UnknownBinaries, biocVersion, isArchived, recordBinaryChecks, status, statusSnapshot,
  syncAssignments,
} from "./store.ts";

const admin = new Hono<{ Bindings: Env; Variables: { sql: Sql } }>();

admin.post("/migrate", async (c) => c.json({ applied: await migrate(c.get("sql")) }));

// The repository files are written right after the work that changes them, never on a read.
// The repositories share one call's pointer budget, or several calls' when it is given.
async function write(env: Env, sql: Sql, touched: [string, string][] = [], budget = { pointers: POINTERS_PER_CALL }): Promise<string[]> {
  const written: string[] = [];
  for (const [v, repo] of touched) written.push(...await materialize(env.BUCKET, sql, v, repo, budget));
  return written;
}

// The rewrites that were asked for and are not done, of repositories nobody is rewriting now: left by a call
// that found another at it, or by one that failed or died. One that fails holds up no other.
async function writeDue(env: Env, sql: Sql) {
  const due = (await rewritesDue(sql)).filter((r) => !r.held), budget = { pointers: POINTERS_PER_CALL };
  const failed: { repo: string; error: string }[] = [];
  for (const { bioc_version, repo } of due)
    try {
      await materialize(env.BUCKET, sql, bioc_version, repo, budget);
    } catch (e) {
      failed.push({ repo: `${bioc_version}/${repo}`, error: e instanceof Error ? e.message : String(e) });
    }
  return { due: due.map((r) => `${r.bioc_version}/${r.repo}`), failed };
}

// A drain followed by the checks.json of each repository whose failed builds it gave a version:
// at most one per repository of the versions r-universe builds, two R2 calls each (inside the
// cron's subrequest margin), so a failure is listed in the same tick rather than at the next
// processed observation.
async function capture(env: Env, sql: Sql, opts: Parameters<typeof drain>[2]) {
  const r = await drain(env, sql, opts);
  if (r.status === "skipped") return r;
  const written: string[] = [];
  for (const [v, repo] of r.touched) written.push(...await materializeChecks(env.BUCKET, sql, v, repo));
  return { ...r, written };
}

// A limit given as digits, or the default when absent. Infinity for anything else, so that
// "limit=" is a 400 rather than 0.
const count = (raw: string | undefined, dflt: number) =>
  raw === undefined ? dflt : /^\d+$/.test(raw) ? Number(raw) : Infinity;

admin.post("/refresh", async (c) => {
  const r = await refresh(c.get("sql"));
  return c.json({ ...r, written: await materializeVersions(c.env.BUCKET, c.get("sql")) });
});

const isUniverse = (u: string) => (UNIVERSES as readonly string[]).includes(u);
const UNIVERSE_ERROR = { error: `universe must be one of ${UNIVERSES.join(", ")}` };

// What the cron does each tick: r-universe's records, archived and recorded when they changed.
admin.post("/poll", async (c) => {
  const universe = c.req.query("universe") ?? "";
  if (!isUniverse(universe)) return c.json(UNIVERSE_ERROR, 400);
  return c.json(await poll(c.env, c.get("sql"), universe));
});

admin.post("/observe", async (c) => {
  const universe = c.req.query("universe") ?? "";
  if (!isUniverse(universe)) return c.json(UNIVERSE_ERROR, 400);
  const limit = count(c.req.query("limit"), 10);
  if (limit > 500) return c.json({ error: "limit must be 0..500" }, 400);
  const r = await observe(c.env, c.get("sql"), universe, { limit, write: (t) => write(c.env, c.get("sql"), t) });
  return c.json({ ...r, written: r.written ?? [] });
});

// What the cron does after observing: due captures copied from GitHub, within `budget`
// subrequests of the Worker's per-invocation limit (capture.ts).
const BUDGET_MAX = SUBREQUESTS - SUBREQUEST_MARGIN;
admin.post("/capture", async (c) => {
  const logs = count(c.req.query("logs"), LOGS_PER_TICK), checks = count(c.req.query("checks"), CHECKS_PER_TICK);
  const budget = count(c.req.query("budget"), DRAIN_SUBREQUESTS);
  if (logs > 200 || checks > 100 || budget > BUDGET_MAX)
    return c.json({ error: `logs must be 0..200, checks 0..100 and budget 0..${BUDGET_MAX}` }, 400);
  return c.json(await capture(c.env, c.get("sql"), { logs, checks, budget }));
});

// The operator's one-time backfill of the sizes of captures stored before they were recorded (#386), a few
// thousand objects a call: `after` is the `next` of the call before (README).
const SIZE_KINDS = new Map<string | undefined, CaptureKind>([["logs", "log"], ["checks", "check"], ["builds", "env"]]);
admin.post("/capture-sizes", async (c) => {
  const kind = SIZE_KINDS.get(c.req.query("prefix")), pages = count(c.req.query("pages"), 20);
  if (!kind || pages < 1 || pages > 100) return c.json({ error: "prefix must be logs, checks or builds, and pages 1..100" }, 400);
  return c.json(await recordSizes(c.env.BUCKET, c.get("sql"), kind, { after: c.req.query("after") || undefined, pages }));
});

// What a cleanup would delete, reported and kept for /status; and cas/ compared with cas_objects, a few pages a
// call, until `status` is finished (cleanup.ts). Neither deletes anything.
admin.post("/retention-report", async (c) => c.json({ due: await reportDue(c.get("sql")) }));
admin.post("/store-check", async (c) => {
  const pages = count(c.req.query("pages"), 20);
  if (pages < 1 || pages > 100) return c.json({ error: "pages must be 1..100" }, 400);
  return c.json(await checkStore(c.env.BUCKET, c.get("sql"), { pages }));
});

// The operator's backfill of job_runs from the current registry's history (scripts/backfill-jobs.py).
// The same columns as job_runs, plus whether each capture was copied in already.
const str = z.string().nullish().transform((v) => v ?? null);
const ts = z.iso.datetime({ offset: true });
const ImportRow = z.object({
  builder: z.literal("r-universe").default("r-universe"), universe: z.enum(UNIVERSES), job: z.number().int().nonnegative(),
  package: str, version: str, src_sha256: str, config: str, r: str, check: str,
  time_s: z.number().int().nullish().transform((v) => v ?? null), artifact: str, bioc_version: str, commit: str,
  failure: z.boolean().default(false), built_at: ts.nullish().transform((v) => v ?? null),
  expires_at: ts.nullish().transform((v) => v ?? null), first_obs_ts: ts, last_obs_ts: ts,
  log_captured: z.boolean().default(false), check_captured: z.boolean().default(false),
});
const ImportBody = z.object({
  rows: z.array(ImportRow).max(5000)
    .refine((rs) => new Set(rs.map((r) => `${r.universe}/${r.job}`)).size === rs.length, "a job appears twice"),
});

// job_runs widened to cover what each row saw (a job seen before keeps its other columns), and
// its captures queued: done when copied in, gone when the artifact expired uncaptured, else
// pending. An existing done row is never downgraded, and a pending one is not reset.
admin.post("/import-jobs", async (c) => {
  const parsed = ImportBody.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success)
    return c.json({ error: parsed.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; ") }, 400);
  const sql = c.get("sql"), rows = parsed.data.rows;
  return c.json(await sql.begin(async (tx) => {
    const [runs] = await tx`with x as (
        select * from jsonb_to_recordset(${tx.json(rows as never)}) as x(builder text, universe text, job bigint,
          package text, version text, src_sha256 text, config text, r text, "check" text, time_s integer,
          artifact text, bioc_version text, commit text, failure boolean, built_at timestamptz,
          expires_at timestamptz, first_obs_ts timestamptz, last_obs_ts timestamptz)),
      up as (insert into job_runs (builder, universe, job, package, version, src_sha256, config, r, "check",
          time_s, artifact, bioc_version, commit, failure, built_at, expires_at, first_obs_ts, last_obs_ts)
        select builder, universe, job, package, version, src_sha256, config, r, "check", time_s, artifact,
          bioc_version, commit, failure, built_at, expires_at, first_obs_ts, last_obs_ts from x
        on conflict (builder, universe, job) do update set
          first_obs_ts = least(job_runs.first_obs_ts, excluded.first_obs_ts),
          last_obs_ts = greatest(job_runs.last_obs_ts, excluded.last_obs_ts)
        returning xmax = 0 as fresh)
      select count(*) filter (where fresh)::int as inserted, count(*) filter (where not fresh)::int as updated from up`;
    const queued = await tx`with x as (
        select * from jsonb_to_recordset(${tx.json(rows as never)}) as x(builder text, universe text, job bigint,
          artifact text, expires_at timestamptz, log_captured boolean, check_captured boolean)),
      want as (
        select builder, universe, job, 'log' as kind, null as artifact, expires_at, log_captured as captured from x
        union all
        select builder, universe, job, 'check', artifact, expires_at, check_captured from x where artifact is not null),
      st as (select *, case when captured then 'done' when expires_at < now() then 'gone' else 'pending' end as status
        from want)
      insert into capture_queue (builder, universe, job, kind, artifact, expires_at, status, done_at)
      select builder, universe, job, kind, artifact, expires_at, status,
        case when status = 'pending' then null else now() end from st
      on conflict (builder, universe, job, kind) do update set status = excluded.status, done_at = excluded.done_at,
        lease = null
        where capture_queue.status <> 'done' and excluded.status not in ('pending', capture_queue.status)
      returning status`;
    const capture = { pending: 0, done: 0, gone: 0 } as Record<string, number>;
    for (const q of queued) capture[q.status]++;
    return { rows: rows.length, ...runs, capture };
  }));
});

// TEMPORARY (#322): one version's data/annotation copied from bioconductor.org (import.ts), by
// hand in a loop, then that repository's files rewritten. No other repository: the import is the
// exception for what only master builds.
admin.post("/import-legacy", async (c) => {
  const sql = c.get("sql");
  const v = await biocVersion(sql, c.req.query("bioc_version") ?? "");
  if (!v || c.req.query("repo") !== IMPORT_REPO)
    return c.json({ error: `bioc_version must be known and repo must be ${IMPORT_REPO}` }, 400);
  const limit = count(c.req.query("limit"), 5);
  // Each package is two downloads of its tarball and a read back to inspect it; CPU, not the
  // ~10 subrequests a package, is what bounds a call (README).
  if (limit > 50) return c.json({ error: "limit must be 0..50" }, 400);
  const r = await importLegacy(c.env, sql, v.bioc_version, { limit, after: c.req.query("after") || undefined });
  return c.json({ ...r, written: await write(c.env, sql, "touched" in r ? r.touched : []) });
});

// One repository of an archived release (up to 3.22), its metadata only, from its VIEWS file
// (archive.ts); looped by hand over versions and repositories (README).
admin.post("/import-archive", async (c) => {
  const sql = c.get("sql"), bioc_version = c.req.query("bioc_version") ?? "", repo = c.req.query("repo") ?? "";
  const v = await biocVersion(sql, bioc_version);
  if (!v || !isArchived(v.bioc_version) || !(REPOS as readonly string[]).includes(repo))
    return c.json({ error: `bioc_version must be a known release up to 3.22 and repo one of ${REPOS.join(", ")}` }, 400);
  try {
    return c.json(await importArchive(c.env, sql, v.bioc_version, repo));
  } catch (e) {
    if (e instanceof ArchiveRefused) return c.json({ error: e.message }, 409);
    throw e;
  }
});

// Rewrite one repository's files from the database, e.g. after a change to how they are rendered,
// making at most `pointers` pointer changes: the pointer backfill calls this until
// pointers_pending is 0 (README). It is null, with a 202, while a rewrite is due that this call did not do:
// another call has the repository, whose count in pointer_sync says nothing of what this one asked for.
admin.post("/materialize", async (c) => {
  const sql = c.get("sql");
  const v = await biocVersion(sql, c.req.query("bioc_version") ?? "");
  const repo = c.req.query("repo") ?? "";
  if (!v || !(REPOS as readonly string[]).includes(repo))
    return c.json({ error: `bioc_version must be known and repo one of ${REPOS.join(", ")}` }, 400);
  const pointers = count(c.req.query("pointers"), POINTERS_PER_CALL);
  if (pointers > 5000) return c.json({ error: "pointers must be 0..5000" }, 400);
  const written = await materialize(c.env.BUCKET, sql, v.bioc_version, repo, { pointers });
  if ((await rewritesDue(sql)).some((r) => r.bioc_version === v.bioc_version && r.repo === repo))
    return c.json({ written, pointers_pending: null }, 202);
  const [s] = await sql`select pending from pointer_sync where bioc_version = ${v.bioc_version} and repo = ${repo}`;
  return c.json({ written, pointers_pending: s.pending as number });
});

// The load checker's results (ADR 0018), one image and arch per call: recorded, then every
// repository holding one of those binaries is rewritten, so a binary that loaded is listed.
// A detail longer than 2000 characters keeps its end, where an error says what failed.
const CheckBody = z.object({
  image: z.string().regex(IMAGE_BY_DIGEST), image_tag: z.string().max(200).nullish().transform((v) => v ?? null),
  arch: z.enum(["x86_64", "aarch64"]),
  results: z.array(z.object({
    sha256: z.string().regex(/^[0-9a-f]{64}$/), ok: z.boolean(),
    detail: z.string().nullish().transform((v) => (v == null ? null : v.slice(-2000))),
  })).min(1).max(500)
    .refine((rs) => new Set(rs.map((r) => r.sha256)).size === rs.length, "a sha256 appears twice"),
});
admin.post("/binary-checks", async (c) => {
  const parsed = CheckBody.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success)
    return c.json({ error: parsed.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; ") }, 400);
  const { image, image_tag, arch, results } = parsed.data, sql = c.get("sql");
  let touched: [string, string][];
  try {
    touched = await recordBinaryChecks(sql, image, image_tag, normArch(arch), results);
  } catch (e) {
    if (e instanceof UnknownBinaries) return c.json({ error: e.message }, 400);
    throw e;
  }
  await write(c.env, sql, touched);
  const due = new Set((await rewritesDue(sql)).map((r) => `${r.bioc_version}/${r.repo}`)), repos = touched.map((t) => t.join("/"));
  return c.json({ recorded: results.length, materialized: repos.filter((r) => !due.has(r)), due: repos.filter((r) => due.has(r)) });
});

// What the cron would decide about pushed builds were their packages assigned to their builder, and
// why, writing nothing: ?id= (repeated or comma-separated), else the newest build of each package
// and branch after `after`, `limit` of them. No more than a tick looks at.
admin.get("/builds/preview", async (c) => {
  const ids = c.req.queries("id")?.flatMap((x) => x.split(",")), limit = count(c.req.query("limit"), BUILDS_PER_TICK);
  if (limit < 1 || limit > BUILDS_PER_TICK || (ids && (ids.length > BUILDS_PER_TICK || !ids.every((x) => /^\d{1,15}-\d{1,9}$/.test(x)))))
    return c.json({ error: `limit must be 1..${BUILDS_PER_TICK}, and id at most ${BUILDS_PER_TICK} of <run_id>-<run_attempt>` }, 400);
  return c.json(await preview(c.env, c.get("sql"), { ids, limit, after: c.req.query("after") }));
});

admin.get("/status", async (c) => c.json(await status(c.get("sql"))));

export default admin;

// What /status publishes about a step's failure: a fixed classification, never the message, which
// can name hosts, URLs or tokens. Messages go to the log only.
export function errorCode(e: unknown): string {
  const name = (e as { name?: string })?.name, code = (e as { code?: unknown })?.code;
  if (name === "PostgresError" || (typeof code === "string" && /^(CONNECT|CONNECTION_)/.test(code))) return "database";
  const m = e instanceof Error ? e.message : String(e);
  const http = /\bHTTP (\d{3})\b/.exec(m);
  if (http?.[1] === "429" || /rate.?limit/i.test(m)) return "rate_limited";
  if (http) return `http_${http[1]}`;
  if (name === "TimeoutError" || name === "AbortError" || /timed? ?out/i.test(m)) return "timeout";
  return "error";
}

// A step's outcome as /status shows it: explicit counts, and a code when not ok.
type Outcome = { ok: boolean; code: string | null; counts: Record<string, number> };
const ok = (counts: Record<string, number> = {}): Outcome => ({ ok: true, code: null, counts });

// One cron step, run, logged and its outcome upserted into cron_state for GET /status. A failed
// step does not stop the next, and a failure to record the outcome only logs.
async function step<T>(sql: Sql, name: string, run: () => Promise<T>, judge: (r: T) => Outcome): Promise<void> {
  let out: Outcome;
  try {
    const r = await run();
    console.log(name, JSON.stringify(r));
    out = judge(r);
  } catch (e) {
    console.log(name, "error", e instanceof Error ? e.message : String(e));
    out = { ok: false, code: errorCode(e), counts: {} };
  }
  await sql`insert into cron_state (step, at, ok, code, counts) values (${name}, now(), ${out.ok}, ${out.code}, ${sql.json(out.counts)})
    on conflict (step) do update set at = excluded.at, ok = excluded.ok, code = excluded.code, counts = excluded.counts`
    .catch((e: Error) => console.error("cron_state", name, e.message));
}

// ponytail: no Workflows. A 15-minute cron observing a bounded batch per tick covers steady
// state (0 to 50 changed packages per observation) and a release roll's rebuild wave (~1,000
// candidates in a day). 25 per universe is ~3 minutes of wall time at the measured 3.5 to 6.5 s a
// package, well inside a scheduled run's 15 minutes; the first backfill is driven by calling
// POST /admin/observe in a loop.
export async function cron(base: Env, limit = 25): Promise<void> {
  const sql = connect(base), started = Date.now();
  // Counted, so the drain is given what poll and observe left of the subrequest limit.
  const m = metered(base.BUCKET, globalThis.fetch);
  const env = { ...base, BUCKET: m.bucket }, f = m.fetch;
  try {
    // First, and only here (see syncAssignments()): what publishes below goes by it.
    await step(sql, "assignments", () => syncAssignments(sql), (changed) => ok({ assigned: ASSIGNMENTS.length, changed: Number(changed) }));
    const [v] = await sql`select coalesce(max(updated_at) < now() - interval '1 day', true) as stale
      from bioc_versions`;
    // Neither a failed refresh nor a failed write stops observation; versions.json is written
    // whenever it differs, so one that failed is retried on the next tick.
    if (v.stale) await step(sql, "refresh", () => refresh(sql, { fetch: f }), (r) => {
      // A version whose names or vocabulary failed keeps its previous ones; the step is not ok.
      const failed = [...Object.entries(r.known), ...Object.entries(r.vocab)]
        .filter((e): e is [string, string] => typeof e[1] === "string" && e[1].startsWith("failed"));
      const counts = { versions: r.versions.length, failed_versions: new Set(failed.map(([v]) => v)).size };
      return failed.length ? { ok: false, code: errorCode(failed[0][1]), counts } : ok(counts);
    });
    await step(sql, "versions", () => materializeVersions(env.BUCKET, sql), (w) => ok({ written: w.length }));
    for (const u of UNIVERSES) {
      // One universe failing must not stop the other, and a failed poll still observes what the
      // last one archived.
      await step(sql, `poll/${u}`, () => poll(env, sql, u, f), (r) => ok({ archived: r.status === "archived" ? 1 : 0 }));
      // A package that failed is not ok; one left for the next tick by the limit is.
      await step(sql, `observe/${u}`, () => observe(env, sql, u, { limit, fetch: f, write: (t) => write(env, sql, t) }), (r) => {
        const counts = { published: r.published?.length ?? 0, topped_up: r.topped_up ?? 0,
          failed: r.failed?.length ?? 0, remaining: r.remaining ?? 0 };
        return r.failed?.length ? { ok: false, code: errorCode(r.failed[0].error), counts } : ok(counts);
      });
    }
    // After observe, which may have done them, and before the drain, whose budget is what is left. What a later
    // step leaves is for the next tick.
    await step(sql, "rewrites", () => writeDue(env, sql), (r) => {
      const counts = { due: r.due.length, failed: r.failed.length };
      return r.failed.length ? { ok: false, code: errorCode(r.failed[0].error), counts } : ok(counts);
    });
    // After observe, so a revision it moved is seen this tick. Skipped (no token) is not ok.
    const dispatched = (r: DispatchResult): Outcome =>
      r.status === "skipped" ? { ok: false, code: "no_token", counts: {} } : ok(r.counts);
    await step(sql, "dispatch/binary-check", () => dispatchBinaryCheck(base, sql, f), dispatched);
    await step(sql, "dispatch/checks-publish", () => dispatchChecksPublish(base, sql, f), dispatched);
    const left = Math.max(0, SUBREQUESTS - SUBREQUEST_MARGIN - PAGES_PER_TICK - (ASSIGNMENTS.length ? BUILDS_RESERVE : 0) - m.used());
    const files = Math.min(FILES_PER_TICK, Math.floor(left / FILE_SUBREQUESTS)), budget = left - files * FILE_SUBREQUESTS;
    // Skipped (no token) or stopped on an error is not ok; out of subrequests is the budget working.
    await step(sql, "capture", () => capture(base, sql, { budget }), (r) => {
      if (r.status === "skipped") return { ok: false, code: "no_token", counts: {} };
      const counts = { done: r.done, gone: r.gone, present: r.present };
      return r.status === "stopped" ? { ok: false, code: errorCode(r.stopped.error), counts } : ok(counts);
    });
    // After every step that others wait for: it reads what builders sent, and a file that takes the invocation
    // down takes no other step with it. One that waits is fine; one that failed is not.
    const pointers = { pointers: POINTERS_PER_CALL };
    await step(sql, "builds", () => publishBuilds(base, sql, { write: (t) => write(base, sql, t, pointers) }), (r) => {
      const counts = { considered: r.considered, published: r.published.length, waiting: r.waiting,
        superseded: r.superseded, rejected: r.rejected, failed: r.failed.length };
      return r.failed.length ? { ok: false, code: errorCode(r.failed[0].error), counts } : ok(counts);
    });
    // After all that publishes.
    await step(sql, "unresolvable", () => checkUnresolvable(sql), (checked) => ok({ checked: checked.length }));
    // Reports only, one a day and one a month.
    await step(sql, "retention", () => reportDue(sql, { daily: true }), (r) =>
      ok(r ? { reported: 1, due: r.reduce((n, x) => n + x.objects, 0) } : { reported: 0 }));
    await step(sql, "store-check", () => checkStore(base.BUCKET, sql, { pages: PAGES_PER_TICK, monthly: true }), (r) =>
      ok(r.status === "not_due" ? { listed: 0 } : { listed: r.listed, orphans: r.orphans.objects, missing: r.missing.objects }));
    // Last, once all that is to be published is. A file r-universe no longer has is no failure of this step.
    await step(sql, "copy", () => copyWaiting(base, sql, { files, until: started + COPY_UNTIL_MS }), (r) => {
      const counts = { copied: r.copied, gone: r.gone, failed: r.failed.length };
      return r.failed.length ? { ok: false, code: errorCode(r.failed[0].error), counts } : ok(counts);
    });
    // /status serves this, so a request never runs the aggregates.
    try {
      await env.BUCKET.put("status.json", JSON.stringify(await statusSnapshot(sql)),
        { httpMetadata: { contentType: "application/json" } });
    } catch (e) {
      console.error("status.json", e instanceof Error ? e.message : String(e));
    }
  } finally {
    await sql.end({ timeout: 5 });
  }
}
