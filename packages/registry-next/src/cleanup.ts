// The cleanup of what retention.ts says is due (#388), as a dry run only: nothing here deletes an object,
// changes a row that is about one, or writes to the bucket. Two reports, each kept in retention_reports and
// shown as counts on /status: what is due, and whether cas/ and cas_objects agree.
import type { Sql } from "postgres";
import { countDue } from "./retention.ts";
import type { DueCount } from "./retention.ts";

// ---------- what is due ----------

// What a cleanup would delete now, by class and builder; one that has nothing due is left out. The cron passes
// `daily`, and gets null while the last report is less than a day old. An attempt is a row before it is made, so
// one that fails, or takes the Worker down with it, is not made again on every tick; until the day is over that
// is an error, so that the cron's step goes on showing it.
export async function reportDue(sql: Sql, opts: { daily?: boolean } = {}): Promise<DueCount[] | null> {
  if (opts.daily) {
    const [last] = await sql`select finished_at from retention_reports where kind = 'due' and started_at > now() - interval '1 day'
      order by id desc limit 1`;
    if (last?.finished_at) return null;
    if (last) throw new Error("the last retention report has not finished; the next is made a day after it began");
  }
  const [{ id }] = await sql`insert into retention_reports (kind, report) values ('due', '{}')
    on conflict (kind) where finished_at is null do update set started_at = now() returning id::text as id`;
  const report = [...await countDue(sql, "files"), ...await countDue(sql, "logs")];
  await sql`update retention_reports set finished_at = now(), report = ${sql.json({ due: report })} where id = ${id}`;
  return report;
}

// ---------- does the bucket hold what the database says ----------

// Of an object without a row, or a row without its object: how many, and the first of them by name.
type Found = { objects: number; bytes: number; examples: string[] };
export type StoreReport = { note: string; listed: number; orphans: Found; missing: Found };
export type StoreCheck = StoreReport & { status: "finished" | "partial" | "not_due" };
// Every report says what it is, wherever it is read. A file can be adopted at any time after it was made.
const NOTE = "Candidates, as of when they were compared. Verify each again, in the database and the bucket, before acting on it: this is not a list to delete.";

// A check under way keeps every one it found, to look at the orphans again when it ends.
// ponytail: all of them in one jsonb, written again with each page; a table of their own if they are ever thousands.
type Entry = { key: string; bytes: number };
type Progress = { listed: number; orphans: Entry[]; missing: Entry[] };

export const PAGES_PER_TICK = 10;   // of 1,000 objects: about 62 in all when this began
const EXAMPLES = 100;
// A file is uploaded before its row is written, and a push can come while a page is being compared.
const RECENT_MS = 24 * 3_600_000;

// cas/ listed page by page, each compared both ways with the rows of cas_objects in the same stretch of names. At most
// `pages` a call; the next call goes on after the last name compared, and one that finds no check under way begins one.
// Days can pass between two calls, and storeObject() adopts an object without a row that it needs. So when the last
// page is compared the orphans are looked up again: one that has a row by now, or that a waiting build wants
// (waiting.ts will adopt it, and r-universe may have lost it), is none.
// The cron passes `monthly`: it begins none within 30 days of the last. Two calls at once do not count a page twice.
export async function checkStore(bucket: R2Bucket, sql: Sql, opts: { pages: number; monthly?: boolean }): Promise<StoreCheck> {
  const empty: Progress = { listed: 0, orphans: [], missing: [] };
  const found = (l: Entry[]): Found =>
    ({ objects: l.length, bytes: l.reduce((n, x) => n + x.bytes, 0), examples: l.slice(0, EXAMPLES).map((x) => x.key) });
  const report = (p: Progress): StoreReport => ({ note: NOTE, listed: p.listed, orphans: found(p.orphans), missing: found(p.missing) });
  const open = () => sql`select id::text as id, after, report from retention_reports where kind = 'store' and finished_at is null`;
  let [run] = await open();
  if (!run) {
    if (opts.monthly && (await sql`select 1 from retention_reports where kind = 'store' and started_at > now() - interval '30 days' limit 1`).length)
      return { ...report(empty), status: "not_due" };
    await sql`insert into retention_reports (kind, report) values ('store', ${sql.json(empty)}) on conflict do nothing`;
    [run] = await open();
    if (!run) return { ...report(empty), status: "partial" };   // another call began it and is done with it
  }
  let after = run.after as string | null, done = false;
  const now = run.report as Progress;
  for (let i = 0; i < opts.pages && !done; i++) {
    const page = await bucket.list({ prefix: "cas/", ...(after === null ? {} : { startAfter: after }) });
    const last = page.objects.at(-1)?.key;
    if (page.truncated && last === undefined) throw new Error("cas/: an empty page that is not the last");
    done = !page.truncated;
    // Read after the listing, so that a row written meanwhile is seen. As bytes, which is how R2 orders names.
    // ponytail: reads the whole table a page, some 60,000 rows; an index on this expression when that is slow.
    const name = sql`('cas/' || sha256) collate "C"`;
    const rows = new Map((await sql`select ${name} as key, size_bytes::float8 as bytes, created_at from cas_objects
      where ${after === null ? sql`true` : sql`${name} > ${after}`} and ${done ? sql`true` : sql`${name} <= ${last!}`} order by 1`)
      .map((r) => [r.key as string, r]));
    const recent = Date.now() - RECENT_MS, there = new Set(page.objects.map((o) => o.key));
    now.listed += page.objects.length;
    for (const o of page.objects) if (!rows.has(o.key) && +o.uploaded < recent) now.orphans.push({ key: o.key, bytes: o.size });
    for (const [key, r] of rows) if (!there.has(key) && +r.created_at < recent) now.missing.push({ key, bytes: r.bytes });
    if (done) now.orphans = await stillOrphans(sql, now.orphans);
    const mine = await sql`update retention_reports set after = ${last ?? after}, report = ${sql.json(done ? report(now) : now)},
        finished_at = case when ${done} then now() end
      where id = ${run.id} and finished_at is null and after is not distinct from ${after} returning 1`;
    if (!mine.length) return { ...report(now), status: "partial" };   // another call has compared this page
    after = last ?? after;
  }
  return { ...report(now), status: done ? "finished" : "partial" };
}

async function stillOrphans(sql: Sql, orphans: Entry[]): Promise<Entry[]> {
  const known = new Set((await sql`select x.key from jsonb_array_elements_text(${sql.json(orphans.map((o) => o.key))}) as x(key)
    where exists (select 1 from cas_objects c where c.sha256 = substr(x.key, 5))
      or exists (select 1 from waiting_files f join waiting_builds b using (bioc_version, package, src_sha256)
        where f.wanted = substr(x.key, 5) and b.waiting)`).map((r) => r.key as string));
  return orphans.filter((o) => !known.has(o.key));
}
