// One rewrite of a repository's files at a time (#369): a lease per (bioc_version, repo) in repo_writes, and
// a count of the rewrites asked for, so that whoever finds the lease held can leave.
//
// `wanted` goes up by one with every call, before anything else, and after the caller's own changes are
// committed. `written` is the `wanted` that was read before the rows of the last whole rewrite were. So
// wanted > written means that a rewrite is due, whatever became of the calls that asked for it: they left it
// to the holder, failed or died.
import type { Sql } from "postgres";

// A holder renews its lease before each phase of its work, so a phase may take this long. As long as a
// capture's (capture.ts), and what a repository waits for when its holder dies.
// ponytail: checked between phases, not on every write; see hold().
const LEASE = "10 minutes";
// The most a holder writes when others keep asking: once, and once more. What is due then is the cron's.
const ROUNDS = 2;

class LeaseLost extends Error {}

// Renews the lease and returns `wanted`. Throws when another call has taken the lease, which it can only do
// once the lease has run out. What a holder still writes after losing it is therefore at most the rest of a
// phase that took longer than LEASE, and alone() then asks for the files to be written again.
export type Hold = () => Promise<number>;

// Every promise settled, then the first failure thrown: so nothing is still being written when a lease is released.
export async function settled(ps: Promise<unknown>[]): Promise<void> {
  const failed = (await Promise.allSettled(ps)).find((r) => r.status === "rejected");
  if (failed) throw failed.reason;
}

// Runs write() with the repository to itself and returns the keys it wrote. While another call holds the lease,
// writes nothing and returns none: that call, or the cron, then writes what this one asked for. `whole`: write()
// writes every file of the repository; one that does not answers for its own call only, never for another's.
// No connection or transaction is kept for the lease: each statement here is on its own.
export async function alone(
  sql: Sql, bioc_version: string, repo: string, whole: boolean, write: (hold: Hold) => Promise<string[]>,
): Promise<string[]> {
  const lease = crypto.randomUUID(), written = new Set<string>();
  const key = sql`bioc_version = ${bioc_version} and repo = ${repo}`, mine = sql`${key} and lease = ${lease}`;
  const hold: Hold = async () => {
    const [r] = await sql`update repo_writes set leased_until = now() + ${LEASE}::interval where ${mine} returning wanted`;
    if (!r) throw new LeaseLost(`${bioc_version}/${repo}: the lease was taken by another rewrite`);
    return r.wanted;
  };
  try {
    const [r] = await sql`insert into repo_writes as w (bioc_version, repo, wanted, lease, leased_until)
      values (${bioc_version}, ${repo}, 1, ${lease}, now() + ${LEASE}::interval)
      on conflict (bioc_version, repo) do update set wanted = w.wanted + 1,
        lease = case when w.leased_until > now() then w.lease else excluded.lease end,
        leased_until = case when w.leased_until > now() then w.leased_until else excluded.leased_until end
      returning lease = ${lease} as mine`;
    if (!r.mine) return [];
    for (let round = 1, more = true; more; round++) {
      const covers = await hold();
      for (const k of await write(hold)) written.add(k);
      // Released in the same statement that looks for a later call: one that comes after it finds the lease free.
      const again = sql`${whole && round < ROUNDS} and wanted > ${covers}`;
      const [done] = await sql`update repo_writes set
          written = case when ${whole} or written = ${covers - 1} then ${covers} else written end,
          lease = case when ${again} then lease end, leased_until = case when ${again} then leased_until end
        where ${mine} returning lease is not null as more`;
      if (!done) throw new LeaseLost(`${bioc_version}/${repo}: the lease was taken by another rewrite`);
      more = done.more;
    }
  } catch (e) {
    if (!(e instanceof LeaseLost)) {
      // If this fails too, the lease runs out by itself.
      await sql`update repo_writes set lease = null, leased_until = null where ${mine}`.catch(() => {});
      throw e;
    }
    // Its last phase may have written over the other's files, so they are written once more.
    console.warn(e.message);
    await sql`update repo_writes set wanted = wanted + 1 where ${key}`;
  }
  return [...written].sort();
}

// The repositories with a rewrite due, and whether a call holds the lease now.
export async function rewritesDue(sql: Sql): Promise<{ bioc_version: string; repo: string; held: boolean }[]> {
  return (await sql`select bioc_version, repo, coalesce(leased_until > now(), false) as held from repo_writes
    where wanted > written order by bioc_version, repo`) as never;
}
