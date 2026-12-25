// The one place that writes repository files (#369): a step of the cron. Everything else marks the repositories it
// changes, in the transaction that changes them (markDue(), store.ts), and leaves the files to the next tick.
//
// Two rewrites of a repository must not overlap: the older would put its files over the newer's, or delete a pointer
// that the newer's PACKAGES needs. So a tick writes only while it holds the one lease there is, and the lease outlives
// the tick: Cloudflare ends a scheduled invocation after 15 minutes of wall time
// (developers.cloudflare.com/workers/platform/limits, read 2026-12-23), and a tick starts before it asks for the lease.
// Once a lease has run out, its holder is therefore dead, and there is nothing to renew or to check before a write.
// This holds for the cron alone: an HTTP request has no such end, so no route may call writeDue().
// What a dead tick had sent to R2 can still land, and R2 names no limit for when. After the lease's last five minutes
// it could so put an old file over a new one, or delete a pointer that is needed again, with nothing due for it. That is
// not prevented, only repaired later: the next daily refresh that succeeds marks every repository (setBiocVersions(),
// store.ts), and a tick writes it when its turn comes.
import type { Sql } from "postgres";
import { metered } from "./capture.ts";
import { CANDIDATES, materializeCandidates } from "./candidates.ts";
import { materialize } from "./materialize.ts";
import { markDue } from "./store.ts";

// The 15 minutes, and five for a request to R2 that was on its way when they ended.
const LEASE = "20 minutes";
// What the step may spend in subrequests, and of that one repository: what a rewrite takes besides its pointer changes
// (3.24's bioc, the largest: 28 pages of pointers and 12 directories of index files on 2026-12-23, so about 110), and
// the pointer changes that are always left to it, so that every rewrite gets a repository further.
export const WRITES_SUBREQUESTS = 5_000;
const REWRITE = 300, SOME_POINTERS = 100;

export type Written = {
  held: boolean;       // another tick has the lease, or had it when it died; or the first tick's wait, below
  due: string[]; written: string[]; failed: { repo: string; error: string }[];
};

// Writes the files of the repositories that are due, the one that has waited longest since its last try first, within
// `budget` subrequests. Those with pointers still pending after that get more turns, for as long as the budget lasts. What
// is not reached, or not finished, stays due.
export async function writeDue(bucket: R2Bucket, sql: Sql, budget = WRITES_SUBREQUESTS): Promise<Written> {
  const mine = await sql.begin(async (tx) => {
    // The first tick to ask, ever, writes nothing for as long as a lease lasts, and marks everything: the tick before it
    // can be the old Worker's, which writes without asking and marks nothing. "all" has the repositories in it that
    // such a tick is only now the first to publish to.
    const [first] = await tx`insert into repo_writer (leased_until) values (now() + ${LEASE}::interval)
      on conflict do nothing returning 1`;
    if (first) {
      await markDue(tx, "all");
      return false;
    }
    return (await tx`update repo_writer set leased_until = now() + ${LEASE}::interval where leased_until <= now() returning 1`).length > 0;
  });
  const due = await sql`select bioc_version, repo, bioc_version || '/' || repo as name from repo_writes where wanted > written
    order by tried_at nulls first, bioc_version, repo`;
  const out: Written = { held: !mine, due: due.map((r) => r.name), written: [], failed: [] };
  if (!mine) return out;
  // One meter for all of them: what a repository that failed still has under way counts too, and nothing passes it.
  const m = metered(bucket, fetch, budget);
  for (let turns = [...due]; turns.length;) {
    const unfinished: typeof turns = [];
    for (const [i, turn] of turns.entries()) {
      const { bioc_version, repo, name } = turn;
      // An even share of what is left; what a repository does not use goes to those after it.
      const share = Math.max(REWRITE + SOME_POINTERS, Math.floor(m.left() / (turns.length - i)));
      if (m.left() < share) break;
      const row = sql`bioc_version = ${bioc_version} and repo = ${repo}`;
      try {
        // Read before the rows are, so that a change made from here on leaves the repository due.
        const [{ wanted }] = await sql`update repo_writes set tried_at = now() where ${row} returning wanted`;
        const pointers = { pointers: share - REWRITE };
        if (repo === CANDIDATES) await materializeCandidates(m.bucket, sql, bioc_version, pointers);
        else await materialize(m.bucket, sql, bioc_version, repo, pointers);
        const done = await sql`update repo_writes set written = ${wanted} where ${row}
          and exists (select 1 from pointer_sync s where (s.bioc_version, s.repo) = (${bioc_version}, ${repo}) and s.pending = 0) returning 1`;
        if (done.length) out.written.push(name);
        else unfinished.push(turn);
      } catch (e) {
        // No other turn in this tick: what this one still has under way would overlap it.
        out.failed.push({ repo: name, error: e instanceof Error ? e.message : String(e) });
      }
    }
    turns = unfinished;
  }
  // After a failure a write may still be on its way, so the lease is left to run out: the next tick then writes nothing.
  if (!out.failed.length) await sql`update repo_writer set leased_until = now()`;
  return out;
}
