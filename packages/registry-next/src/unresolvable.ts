// Published packages that cannot be installed, because a hard dependency is nowhere to be had (#168). The gate
// judges a package once, when it is a candidate: a dependency that CRAN archives later, or a copy from
// bioconductor.org, which passes no gate, is seen only here. A report: it withdraws and blocks nothing.
import type { Sql } from "postgres";
import { approveByDeps } from "./gate.ts";
import type { Origin } from "./gate.ts";
import { knownExternal, published } from "./store.ts";

// `needs`: the first of its requirements that is not met, in the gate's words.
export type Unresolvable = { package: string; version: string; origin: Origin; needs: string };

// The gate's deps rule over all that is published, for each version r-universe builds: of those alone are the
// external names kept up to date. A version is read again only when something was published in it, or its names
// were read again (daily), since its row was written; otherwise this is one small query.
// Without external names (#286) every CRAN package would seem missing, or, by the gate's reading, none: so
// `packages` is null, for not known. Returns the versions whose report it wrote.
export async function checkUnresolvable(sql: Sql): Promise<string[]> {
  const due = await sql`select v.bioc_version
    from bioc_versions v left join version_revisions r using (bioc_version) left join unresolvable u using (bioc_version)
    where v.universe is not null and (u.bioc_version is null
      or (u.revision, u.names_at) is distinct from (coalesce(r.revision, 0), v.names_at))
    order by 1`;
  const checked: string[] = [];
  for (const { bioc_version } of due) if (await check(sql, bioc_version)) checked.push(bioc_version);
  return checked;
}

// Repeatable read, so that the revision, the names and the publications are of one moment, and the revision
// noted is the one that was checked: a change made meanwhile is seen by the next call. Under it Postgres also
// refuses (40001) to write over a report that another check wrote since that moment. That report then stays:
// false, and the next call checks again if there is still something to check.
async function check(sql: Sql, v: string): Promise<boolean> {
  try {
    await sql.begin("isolation level repeatable read", async (tx) => {
      const [{ revision, names_at }] = await tx`select coalesce(r.revision, 0)::text as revision, v.names_at::text as names_at
        from bioc_versions v left join version_revisions r using (bioc_version) where v.bioc_version = ${v}`;
      const known = await knownExternal(tx, v);
      let packages: Unresolvable[] | null = null;
      if (known) {
        const all = await published(tx, v);
        packages = approveByDeps(Object.entries(all).map(([name, p]) => ({ package: name, ...p })), all, known).blocked
          .map((b) => ({ package: b.package, version: b.version, origin: all[b.package].origin, needs: b.needs }))
          .sort((a, b) => (a.package < b.package ? -1 : 1));
      }
      // Through text: the client sends a timestamptz parameter in milliseconds, which would never equal names_at again.
      await tx`insert into unresolvable (bioc_version, revision, names_at, packages)
        values (${v}, ${revision}::bigint, ${names_at}::text::timestamptz, ${packages && tx.json(packages)})
        on conflict (bioc_version) do update set revision = excluded.revision, names_at = excluded.names_at,
          packages = excluded.packages, checked_at = now()`;
    });
    return true;
  } catch (e) {
    if ((e as { code?: string }).code === "40001") return false;
    throw e;
  }
}

export type UnresolvableDoc = { bioc_version: string; revision: number; checked_at: Date; packages: Unresolvable[] | null };
// What the last check found; undefined for a version not checked yet, or that r-universe no longer builds.
export async function unresolvable(sql: Sql, bioc_version: string): Promise<UnresolvableDoc | undefined> {
  const [row] = await sql`select u.bioc_version, u.revision::float8 as revision, u.checked_at, u.packages
    from unresolvable u join bioc_versions v using (bioc_version) where u.bioc_version = ${bioc_version} and v.universe is not null`;
  return row as UnresolvableDoc | undefined;
}
