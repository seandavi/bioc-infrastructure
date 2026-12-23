// The cleanup of what retention.ts says is due (#388), as a dry run only: nothing here deletes an object,
// changes a row that is about one, or writes to the bucket. Two reports, each kept in retention_reports and
// shown as counts on /status: what is due, and whether cas/ and cas_objects agree.
import type { Sql } from "postgres";
import { dueFiles, dueLogs } from "./retention.ts";

// ---------- what is due ----------

// `unsized`: objects of no recorded size yet, which `bytes` therefore leaves out (POST /admin/capture-sizes).
export type DueCount = { class: "files" | "logs"; builder: string; objects: number; bytes: number; unsized: number };

// What a cleanup would delete now, by class and builder; one that has nothing due is left out. The cron passes
// `daily`, and gets null while the last report is less than a day old.
export async function reportDue(sql: Sql, opts: { daily?: boolean } = {}): Promise<DueCount[] | null> {
  if (opts.daily && (await sql`select 1 from retention_reports where kind = 'due' and started_at > now() - interval '1 day' limit 1`).length)
    return null;
  const counts = new Map<string, DueCount>();
  for (const [name, due] of [["files", await dueFiles(sql)], ["logs", await dueLogs(sql)]] as const)
    for (const d of due) {
      const key = `${name}/${d.builder}`;
      const n = counts.get(key) ?? { class: name, builder: d.builder, objects: 0, bytes: 0, unsized: 0 };
      counts.set(key, { ...n, objects: n.objects + 1, bytes: n.bytes + (d.bytes ?? 0), unsized: n.unsized + Number(d.bytes === null) });
    }
  const report = [...counts.keys()].sort().map((k) => counts.get(k)!);
  await sql`insert into retention_reports (kind, finished_at, report) values ('due', now(), ${sql.json({ due: report })})`;
  return report;
}

// ---------- does the bucket hold what the database says ----------

// Of an object without a row, or a row without its object: how many, and the first of them by name.
type Found = { objects: number; bytes: number; examples: string[] };
export type StoreReport = { listed: number; orphans: Found; missing: Found };
export type StoreCheck = StoreReport & { status: "finished" | "partial" | "not_due" };

export const PAGES_PER_TICK = 10;   // of 1,000 objects: about 62 in all when this began
const EXAMPLES = 100;
// A file is uploaded before its row is written, and a push can come while a page is being compared.
const RECENT_MS = 24 * 3_600_000;

// cas/ listed page by page, each compared both ways with the rows of cas_objects in the same stretch of names. At most
// `pages` a call; the next call goes on after the last name compared, and one that finds no check under way begins one.
// The cron passes `monthly`: it begins none within 30 days of the last. Two calls at once do not count a page twice.
export async function checkStore(bucket: R2Bucket, sql: Sql, opts: { pages: number; monthly?: boolean }): Promise<StoreCheck> {
  const nothing = (): Found => ({ objects: 0, bytes: 0, examples: [] });
  const empty: StoreReport = { listed: 0, orphans: nothing(), missing: nothing() };
  const open = () => sql`select id::text as id, after, report from retention_reports where kind = 'store' and finished_at is null`;
  let [run] = await open();
  if (!run) {
    if (opts.monthly && (await sql`select 1 from retention_reports where kind = 'store' and started_at > now() - interval '30 days' limit 1`).length)
      return { ...empty, status: "not_due" };
    await sql`insert into retention_reports (kind, report) values ('store', ${sql.json(empty)}) on conflict do nothing`;
    [run] = await open();
    if (!run) return { ...empty, status: "partial" };   // another call began it and is done with it
  }
  let after = run.after as string | null, done = false;
  const report = run.report as StoreReport;
  const add = (to: Found, key: string, bytes: number) => {
    to.objects++;
    to.bytes += bytes;
    if (to.examples.length < EXAMPLES) to.examples.push(key);
  };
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
    report.listed += page.objects.length;
    for (const o of page.objects) if (!rows.has(o.key) && +o.uploaded < recent) add(report.orphans, o.key, o.size);
    for (const [key, r] of rows) if (!there.has(key) && +r.created_at < recent) add(report.missing, key, r.bytes);
    const mine = await sql`update retention_reports set after = ${last ?? after}, report = ${sql.json(report)},
        finished_at = case when ${done} then now() end
      where id = ${run.id} and finished_at is null and after is not distinct from ${after} returning 1`;
    if (!mine.length) return { ...report, status: "partial" };   // another call has compared this page
    after = last ?? after;
  }
  return { ...report, status: done ? "finished" : "partial" };
}
