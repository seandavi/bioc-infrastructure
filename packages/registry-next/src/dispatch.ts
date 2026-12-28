// The GitHub workflows the cron starts with workflow_dispatch, because GitHub's schedule slipped
// by 7 to 22 hours (#327; ADR 0020, "Cloudflare decides when; GitHub runs it"). Each dispatch is
// recorded in workflow_dispatches, and no workflow is dispatched again within MIN_GAP of the
// last, so the cron does not pile runs up; the workflows' concurrency groups keep any that do
// overlap from running at once.
import type { Sql } from "postgres";
import type { Env } from "./db.ts";
import { pendingSourceCount } from "./rendered.ts";
import { CHECK_DISTRO, biocVersion, pendingBinaryChecks } from "./store.ts";

export const DISPATCH_REPO = "seandavi/bioc-infrastructure";
export const BINARY_CHECK = "registry-next-binary-check.yml";
export const CHECKS_PUBLISH = "checks-publish.yml";
export const RENDER_DOCS = "registry-next-render-docs.yml";
const HOUR = 3_600_000;
// The schedules these replace were hourly.
export const MIN_GAP = HOUR;
// checks-publish runs this often even when no revision moved: its pages also show builds that
// published nothing.
export const SAFETY_NET = 6 * HOUR;

export type LastDispatch = { at: Date; revisions: Record<string, number> };

export const binaryCheckDue = (pending: number, last: LastDispatch | undefined, now: number): boolean =>
  pending > 0 && (!last || now - +last.at >= MIN_GAP);

// Due when a live version's revision differs from the one last dispatched for, or the safety net
// is reached; never within MIN_GAP of the last dispatch.
export function checksPublishDue(revisions: Record<string, number>, last: LastDispatch | undefined, now: number): boolean {
  if (!last) return true;
  const age = now - +last.at;
  if (age < MIN_GAP) return false;
  return age >= SAFETY_NET || Object.entries(revisions).some(([v, r]) => last.revisions[v] !== r);
}

// One workflow_dispatch on main. Throws `HTTP <status>` unless GitHub accepted it, which needs a
// token with Actions write on DISPATCH_REPO.
export async function dispatchWorkflow(token: string, workflow: string, inputs: Record<string, string>,
  f: typeof fetch): Promise<void> {
  const res = await f(`https://api.github.com/repos/${DISPATCH_REPO}/actions/workflows/${workflow}/dispatches`, {
    method: "POST",
    headers: { "user-agent": "bioc-registry-next", authorization: `Bearer ${token}`,
      accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" },
    body: JSON.stringify({ ref: "main", inputs }),
  });
  await res.body?.cancel().catch(() => {});
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
}

const lastDispatch = async (sql: Sql, workflow: string): Promise<LastDispatch | undefined> =>
  (await sql`select at, revisions from workflow_dispatches where workflow = ${workflow}`)[0] as LastDispatch | undefined;

const recordDispatch = (sql: Sql, workflow: string, now: number, revisions: Record<string, number> = {}) =>
  sql`insert into workflow_dispatches (workflow, at, revisions) values (${workflow}, ${new Date(now)}, ${sql.json(revisions)})
    on conflict (workflow) do update set at = excluded.at, revisions = excluded.revisions`;

// The devel version's compiled Linux binaries not yet checked, on both architectures, in the image
// the checker last used there (every one, before its first check). The workflow checks devel only.
// ponytail: a new devel image is noticed with the next pending binary, not on its own.
export async function pendingBinaryCount(sql: Sql): Promise<{ bioc_version: string | null; pending: number }> {
  const v = await biocVersion(sql, "devel");
  if (!v) return { bioc_version: null, pending: 0 };
  let pending = 0;
  for (const arch of ["x86_64", "arm64"]) {
    const [last] = await sql`select image from binary_checks where arch = ${arch} order by checked_at desc limit 1`;
    pending += (await pendingBinaryChecks(sql, { bioc_version: v.bioc_version, r_minor: v.r_minor, arch,
      distro: CHECK_DISTRO, image: last?.image ?? "" })).length;
  }
  return { bioc_version: v.bioc_version, pending };
}

// The release and devel versions' revisions (ADR 0015), of those whose repository files are all written: the checks
// pages are built from the files, so a revision that they do not show yet is not one to build for.
export async function liveRevisions(sql: Sql): Promise<Record<string, number>> {
  const rows = await sql`select r.bioc_version, r.revision::float8 as revision from version_revisions r
    join bioc_versions v using (bioc_version) where v.role is not null
      and not exists (select 1 from repo_writes w where w.bioc_version = r.bioc_version and w.wanted > w.written)`;
  return Object.fromEntries(rows.map((r) => [r.bioc_version, r.revision]));
}

export type DispatchResult = { status: "skipped" } | { status: "dispatched" | "not_due"; counts: Record<string, number> };

// Trimmed as capture.ts trims GITHUB_TOKEN: a secret piped into `wrangler secret put` keeps its newline.
const dispatchToken = (env: Pick<Env, "GITHUB_DISPATCH_TOKEN">) => env.GITHUB_DISPATCH_TOKEN?.trim();

export async function dispatchBinaryCheck(env: Pick<Env, "GITHUB_DISPATCH_TOKEN">, sql: Sql, f: typeof fetch,
  now = Date.now()): Promise<DispatchResult> {
  const token = dispatchToken(env);
  if (!token) return { status: "skipped" };
  const { bioc_version, pending } = await pendingBinaryCount(sql);
  if (!bioc_version || !binaryCheckDue(pending, await lastDispatch(sql, BINARY_CHECK), now))
    return { status: "not_due", counts: { pending, dispatched: 0 } };
  await dispatchWorkflow(token, BINARY_CHECK, { bioc_version }, f);
  await recordDispatch(sql, BINARY_CHECK, now);
  return { status: "dispatched", counts: { pending, dispatched: 1 } };
}

export async function dispatchChecksPublish(env: Pick<Env, "GITHUB_DISPATCH_TOKEN">, sql: Sql, f: typeof fetch,
  now = Date.now()): Promise<DispatchResult> {
  const token = dispatchToken(env);
  if (!token) return { status: "skipped" };
  const revisions = await liveRevisions(sql), last = await lastDispatch(sql, CHECKS_PUBLISH);
  if (!checksPublishDue(revisions, last, now))
    return { status: "not_due", counts: { dispatched: 0 } };
  await dispatchWorkflow(token, CHECKS_PUBLISH, {}, f);
  await recordDispatch(sql, CHECKS_PUBLISH, now, { ...last?.revisions, ...revisions });
  return { status: "dispatched", counts: { dispatched: 1 } };
}

// Documents to render (rendered.ts). The workflow asks what is pending itself: a batch, devel's before release's, so
// an hourly run at most is also how a backfill goes.
export async function dispatchRenderDocs(env: Pick<Env, "GITHUB_DISPATCH_TOKEN">, sql: Sql, f: typeof fetch,
  now = Date.now()): Promise<DispatchResult> {
  const token = dispatchToken(env);
  if (!token) return { status: "skipped" };
  const last = await lastDispatch(sql, RENDER_DOCS);
  if (last && now - +last.at < MIN_GAP) return { status: "not_due", counts: { dispatched: 0 } };  // not counted for nothing
  const pending = await pendingSourceCount(sql);
  if (!pending) return { status: "not_due", counts: { pending, dispatched: 0 } };
  await dispatchWorkflow(token, RENDER_DOCS, {}, f);
  await recordDispatch(sql, RENDER_DOCS, now);
  return { status: "dispatched", counts: { pending, dispatched: 1 } };
}
