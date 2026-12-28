// How long what the registry stores is kept (#385): the one definition of the policy, as a query per class
// of object that returns what is due, each object (dueFiles(), dueLogs()) or their number (countDue()). It
// deletes nothing; cleanup.ts reports the number (#388).
//
// What a thing is, and whether it was published, decides; which builder made it never does. Only bytes
// expire. There is no query, because they are kept forever, for: records; source packages that were ever
// published, their docs/ and rendered/; check output; build environments; and what is no builder's output (VIEWS files
// of archived releases, packages/, pkg/, obs/, history/).
import type { Sql, TransactionSql } from "postgres";
import { captureKey } from "./capture.ts";
import { BUILDERS } from "./record.ts";

export const FILE_DAYS = 90;     // a package file, from when it was replaced or can no longer be published
export const LOG_MONTHS = 18;    // a job's log, from when the job finished

// An object that is due. `since`: when its time started. `builder`: whose reference let go of it last, for a
// report; `bytes` is null where the size was not recorded yet (POST /admin/capture-sizes).
export type Due = { key: string; bytes: number | null; builder: string; reason: string; since: Date };

type Db = Sql | TransactionSql;

// A builder's id in SQL, as what tells builders apart: its repository's id on GitHub, which a rename does not
// change, so what is built under the new name replaces what was built under the old. Any other id is itself.
const REPO_IDS = Object.fromEntries(BUILDERS.map((b) => [b.id, String(b.gh_repo_id)]));
const oneBuilder = (sql: Db, id: ReturnType<Db>) => sql`coalesce(${sql.json(REPO_IDS)}::jsonb->>${id}, ${id})`;

// Package files: cas/ objects that nothing holds any more. Every reference to an object is a row of `refs`,
// with when it let go (null: it still holds), and an object is due FILE_DAYS after the last one did. A new
// table that refers to cas_objects must be added here.
//
// | Reference                        | Lets go when                                                        |
// |----------------------------------|---------------------------------------------------------------------|
// | a published source, a VIEWS file | never                                                               |
// | a published binary               | a newer publication of the package replaces the one it is part of,  |
// |                                  | and has a binary for that platform: until then the old one is      |
// |                                  | served in its place (repoRows())                                    |
// | a file of a pushed build         | a newer build with files, of the same builder, package and version, |
// |                                  | replaces it; or, for a build that only waits for a dependency, its  |
// |                                  | Bioconductor version closes: the next one is released               |
// | a file of an r-universe build    | the same: r-universe shows another build in its place; or, while    |
// | that waited, copied or not       | the gate holds it back, its Bioconductor version closes             |
// | a file of a candidate            | never: another build takes the candidate's place first              |
//
// The same builder: renamed or not (oneBuilder()). Age alone never makes a file due, nor does a build that
// failed without files replace one. binary_checks also refers to files, but holds none: a check is a record
// about a file. An object that no row refers to is not returned: the policy does not say when its time would
// start.
const filesDue = (sql: Db, at: Date) => sql`with builds as (
      select b.gh_repo, b.run_id, b.run_attempt, b.builder, b.package, b.bioc_version, b.src_sha256, b.outcome, b.decision,
        coalesce(b.stored_at, b.received_at, b.first_seen_at) as arrived,
        case when b.status = 'incomplete' then b.record end as unfinished,
        -- Rows stay when their files expire, so a build goes on replacing the ones before it.
        exists (select 1 from build_files f where (f.gh_repo, f.run_id, f.run_attempt) = (b.gh_repo, b.run_id, b.run_attempt)) as has_files
      from build_runs b),
    versions as (select bioc_version, lead(released) over (order by string_to_array(bioc_version, '.')::int[]) as next_released
      from bioc_versions),
    at as (
      select b.*, min(arrived) filter (where has_files and package is not null and bioc_version is not null)
          over (partition by ${oneBuilder(sql, sql`builder`)}, package, bioc_version order by run_id, run_attempt
            rows between 1 following and unbounded following) as newer,
        case when outcome = 'waiting' and decision @> '[{"rule": "deps", "ok": false}]'
          then v.next_released::timestamp at time zone 'utc' end as closing
      from builds b left join versions v using (bioc_version)),
    -- Never before the build itself arrived: an older run can be delivered after a newer one.
    ended as (
      select *, case when newer is not null then greatest(arrived, newer) end as replaced,
        case when closing is not null then greatest(arrived, closing) end as closed
      from at),
    build_refs as (
      select e.builder, e.replaced, e.closed, f.sha256 as ref from ended e join build_files f
        on (f.gh_repo, f.run_id, f.run_attempt) = (e.gh_repo, e.run_id, e.run_attempt) where f.sha256 is not null
      union all select e.builder, e.replaced, e.closed, e.src_sha256 from ended e where e.src_sha256 is not null
      -- An unfinished build's files are here, and only its record names them.
      union all select e.builder, e.replaced, e.closed, x->>'sha256' from ended e, jsonb_array_elements(jsonb_build_array(e.unfinished->'tarball') || (e.unfinished->'binaries')) x
        where e.unfinished is not null and x->>'sha256' is not null
      -- By wanted: a file can be here for another reason before the build's own copy step has run.
      union all select 'r-universe', b.replaced_at, case when b.waiting and v.next_released is not null
            then greatest(b.first_seen_at, v.next_released::timestamp at time zone 'utc') end, f.wanted
        from waiting_files f join waiting_builds b using (bioc_version, package, src_sha256) left join versions v using (bioc_version)),
    refs as (
      select src_sha256 as sha256, null as builder, null::timestamptz as since, null as reason from package_versions
      union all select sha256, null, null, null from archive_views where sha256 is not null
      union all select src_sha256, null, null, null from candidates
      union all select x->>'sha256', null, null, null from candidates, jsonb_array_elements(binaries) x
      union all select a.sha256, p.origin, p.superseded_at, 'a newer version was published'
        from published_artifacts a join publications p on p.id = a.publication_id where a.sha256 is not null
      -- The slots the current publication does not fill, on the version's R line. Every older binary of such a slot is
      -- held, not only the newest, which is the one served. When the slot is filled, the time counts from the replacement.
      union all select a.sha256, null, null, null
        from publications p join publications q on q.bioc_version = p.bioc_version and q.package = p.package and q.superseded_at is not null
          join published_artifacts a on a.publication_id = q.id join bioc_versions v on v.bioc_version = p.bioc_version and v.r_minor = a.r_minor
        where p.superseded_at is null and a.sha256 is not null and not exists (select 1 from published_artifacts c
          where c.publication_id = p.id and (c.os, c.r_minor, c.arch, c.distro) = (a.os, a.r_minor, a.arch, a.distro))
      union all select ref, builder, least(replaced, closed), case when replaced <= closed or closed is null
          then 'a newer build replaced it' else 'waited until its Bioconductor version closed' end
        from build_refs),
    free as (
      select sha256, max(since) as since, (array_agg(builder order by since desc, builder))[1] as builder,
        (array_agg(reason order by since desc, builder))[1] as reason
      from refs group by sha256 having bool_and(since is not null))
    select 'cas/' || f.sha256 as key, c.size_bytes::float8 as bytes, f.builder, f.reason, f.since
    from free f join cas_objects c using (sha256)
    where f.since <= ${at}::timestamptz - make_interval(days => ${FILE_DAYS})`;
export async function dueFiles(sql: Db, at = new Date()): Promise<Due[]> {
  return await sql`${filesDue(sql, at)} order by since, key` as unknown as Due[];
}

// Job logs: LOG_MONTHS after the job finished, but for each builder, package, Bioconductor version and
// config the newest log there is stays, whatever its age. A job of no known version (an r-universe build that
// failed) counts with those of its universe. A job pushed again by a later attempt has a log under each id, with
// one finishing time: the highest id is the newest, and the other goes as an older log does.
const logsDue = (sql: Db, at: Date) => sql`with logs as (
      select q.builder, q.universe, q.job, q.bytes, coalesce(r.built_at, r.first_obs_ts) as finished,
        row_number() over (partition by ${oneBuilder(sql, sql`r.builder`)}, r.package,
            coalesce(r.bioc_version, ${oneBuilder(sql, sql`r.universe`)}), r.config
          order by coalesce(r.built_at, r.first_obs_ts) desc, r.job desc) as nth
      from capture_queue q join job_runs r using (builder, universe, job)
      where q.kind = 'log' and q.status = 'done' and q.expired_at is null)
    select universe, job::text as job, bytes::float8 as bytes, builder, finished as since from logs
    where nth > 1 and finished <= ${at}::timestamptz - make_interval(months => ${LOG_MONTHS})`;
export async function dueLogs(sql: Db, at = new Date()): Promise<Due[]> {
  const rows = await sql`${logsDue(sql, at)} order by since, job`;
  return rows.map((r) => ({ key: captureKey("log", r.universe, r.job), bytes: r.bytes, builder: r.builder,
    reason: `the job finished over ${LOG_MONTHS} months ago, and a newer log of its config is kept`, since: r.since }));
}

// How much of a class is due, by builder, added up in the database: the objects themselves can be a million.
// `unsized`: objects of no recorded size yet, which `bytes` therefore leaves out (POST /admin/capture-sizes).
export type DueCount = { class: "files" | "logs"; builder: string; objects: number; bytes: number; unsized: number };
export async function countDue(sql: Db, name: DueCount["class"], at = new Date()): Promise<DueCount[]> {
  const rows = await sql`select ${name}::text as class, builder, count(*)::int as objects, coalesce(sum(bytes), 0)::float8 as bytes,
      count(*) filter (where bytes is null)::int as unsized
    from (${name === "files" ? filesDue(sql, at) : logsDue(sql, at)}) d group by builder order by builder collate "C"`;
  return [...rows] as unknown as DueCount[];
}
