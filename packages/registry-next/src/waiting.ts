// r-universe's builds that the gate holds back, for a dependency (#387) or by any other rule (#440), copied while
// they wait: r-universe deletes a build's files within days of replacing it, a dependency can take months, and
// build jobs use them meanwhile (candidates.ts).
// observe() says which they are; the cron copies their files last in a tick, a few at a time. Nothing here
// publishes or decides anything. When the dependency comes, observe() publishes the package as any other,
// and storeObject() finds the files already here.
import type { Sql } from "postgres";
import type { Env } from "./db.ts";
import type { Desc } from "./gate.ts";
import { openArtifact, storeObject } from "./ingest.ts";
import { COPIES } from "./observe.ts";
import type { BinaryIn } from "./store.ts";

type BuildKey = { bioc_version: string; package: string; src_sha256: string };
// `files`: the sha256 of the source package and of each binary to keep with it.
// `detail`: what a repository index needs to list the build.
export type Waiting = BuildKey & { version: string; files: string[]; detail: { description: Desc; binaries: BinaryIn[] } };

// What an observation says of waiting builds: `shown` is the build r-universe has now of every package it
// showed, `waiting` those that wait. A build is replaced when r-universe shows another in its place, whatever
// becomes of that one; a package that is not shown changes nothing. Files that a build no longer lists are
// forgotten, unless they are here, copied or not: retention.ts counts those from the moment they are written here.
//
// `planned_at`: when the call that planned this read the observation. Calls can overlap (the cron's, an
// operator's), and one that finishes late changes nothing once a newer observation, or a later plan of this
// one, is recorded. One that is only archived does not count: this call's builds could then never be listed.
export async function recordWaiting(
  sql: Sql, o: { universe: string; digest: string; planned_at: Date }, shown: BuildKey[], waiting: Waiting[],
): Promise<void> {
  await sql.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(7203117)`;
    if ((await tx`select 1 from observations o join observations n using (universe)
      where (o.universe, o.digest) = (${o.universe}, ${o.digest}) and n.waiting_at is not null
        and (n.obs_ts, n.seen_at, n.waiting_at) > (o.obs_ts, o.seen_at, ${o.planned_at}::timestamptz) limit 1`).length) return;
    const w = tx`jsonb_to_recordset(${tx.json(waiting)}) as w(bioc_version text, package text, version text, src_sha256 text, files jsonb, detail jsonb)`;
    await tx`with s as (
        select s.*, exists (select 1 from ${w} where (w.bioc_version, w.package, w.src_sha256) = (s.bioc_version, s.package, s.src_sha256)) as waits
        from jsonb_to_recordset(${tx.json(shown)}) as s(bioc_version text, package text, src_sha256 text))
      update waiting_builds b set waiting = b.src_sha256 = s.src_sha256 and s.waits,
        replaced_at = case when b.src_sha256 <> s.src_sha256 then coalesce(b.replaced_at, now()) end
      from s where (b.bioc_version, b.package) = (s.bioc_version, s.package)
        and (b.waiting, b.replaced_at is null) is distinct from (b.src_sha256 = s.src_sha256 and s.waits, b.src_sha256 = s.src_sha256)`;
    await tx`insert into waiting_builds (bioc_version, package, src_sha256, version, detail)
      select w.bioc_version, w.package, w.src_sha256, w.version, w.detail from ${w}
      on conflict (bioc_version, package, src_sha256) do update set detail = excluded.detail
      where waiting_builds.detail is distinct from excluded.detail`;
    await tx`delete from waiting_files f using ${w} where (f.bioc_version, f.package, f.src_sha256) = (w.bioc_version, w.package, w.src_sha256)
      and f.sha256 is null and not w.files ? f.wanted and not exists (select 1 from cas_objects c where c.sha256 = f.wanted)`;
    await tx`insert into waiting_files (bioc_version, package, src_sha256, wanted)
      select w.bioc_version, w.package, w.src_sha256, x from ${w}, jsonb_array_elements_text(w.files) x on conflict do nothing`;
    await tx`update observations set waiting_at = ${o.planned_at} where universe = ${o.universe} and digest = ${o.digest}`;
  });
}

// A tick's share: 60 files, about 400 MB of what waited when this began (2,430 files, 16 GB), so some ten hours
// for all of it. Each file is a head, a get that may be redirected, and a put.
export const FILES_PER_TICK = 60;
export const FILE_SUBREQUESTS = 4;
// None is started later than this into a tick, and one that takes longer than FILE_MS is given up, so that a
// tick ends well within the 15 minutes a scheduled run has. 4 minutes is 4 MB/s for the largest there was, 1 GB.
export const COPY_UNTIL_MS = 8 * 60_000;
const OPEN_MS = 30_000, FILE_MS = 4 * 60_000;

export type CopyResult = { copied: number; gone: number; failed: { sha256: string; error: string }[] };

// Copies up to `files` of what waiting builds still lack, COPIES at a time (observe.ts says why no more), and
// starts none after `until`, nor after a failure: one that stalled still holds its connections. An attempt is counted, and the next one set for later, before it is made: a file
// that fails, or takes the Worker down with it, lets the others go first. Later is 15 minutes, doubling up to a
// day, also for a file that r-universe does not have (`gone`), which stops nothing.
export async function copyWaiting(
  env: Pick<Env, "BUCKET">, sql: Sql, opts: { files?: number; until?: number; fetch?: typeof fetch } = {},
): Promise<CopyResult> {
  const f = opts.fetch ?? fetch, until = opts.until ?? Infinity, out: CopyResult = { copied: 0, gone: 0, failed: [] };
  for (let left = opts.files ?? FILES_PER_TICK; left > 0 && Date.now() < until && !out.failed.length; ) {
    const batch = await sql`update waiting_files f set attempts = f.attempts + 1,
        next_attempt_at = now() + least(interval '15 minutes' * power(2, least(f.attempts, 7)), interval '1 day')
      from (select f.* from waiting_files f join waiting_builds b using (bioc_version, package, src_sha256)
          join bioc_versions v using (bioc_version)
        where f.sha256 is null and f.next_attempt_at <= now() and b.waiting and v.universe is not null
        order by f.next_attempt_at, f.bioc_version, f.package, f.wanted <> f.src_sha256, f.wanted
        limit ${Math.min(COPIES, left)} for update of f skip locked) c
      where (f.bioc_version, f.package, f.src_sha256, f.wanted) = (c.bioc_version, c.package, c.src_sha256, c.wanted)
      returning f.bioc_version, f.package, f.src_sha256, f.wanted`;
    if (!batch.length) break;
    left -= batch.length;
    await Promise.all(batch.map(async (x) => {
      const row = sql`(bioc_version, package, src_sha256, wanted) = (${x.bioc_version}, ${x.package}, ${x.src_sha256}, ${x.wanted})`;
      let error: string;
      try {
        if (await storeObject(env.BUCKET, sql, x.wanted, () => openArtifact(x.wanted, f), `https://r2.ropensci.org/${x.wanted}`,
          (size) => (size ? FILE_MS : OPEN_MS))) {
          await sql`update waiting_files set sha256 = wanted, last_error = null where ${row}`;
          out.copied++;
          return;
        }
        error = "r-universe does not have it";
        out.gone++;
      } catch (e) {
        error = e instanceof Error ? e.message : String(e);
        out.failed.push({ sha256: x.wanted, error });
      }
      await sql`update waiting_files set last_error = ${error} where ${row}`;
    }));
  }
  return out;
}
