// The metadata of releases 1.8 to 3.22, from bioconductor.org's VIEWS files, without bytes of the
// packages (#302, ADR 0017). Tables of its own: nothing that gates, publishes, polls or writes
// repository files reads them, and publish() refuses these versions.
import { createHash } from "node:crypto";
import type { Sql } from "postgres";
import type { Env } from "./db.ts";
import { parseDcf } from "./dcf.ts";
import { storeObject } from "./ingest.ts";
import { isArchived } from "./store.ts";

// A VIEWS file the import will not take: not what an archived repository's file looks like, or not
// the bytes imported before.
export class ArchiveRefused extends Error {}

// A package the release lists more than once: in two repositories, or twice in one file.
export type Repeated = { package: string; listings: { repo: string; version: string }[] };
export type ArchiveResult = { bioc_version: string; repo: string } & (
  | { status: "absent" }
  | { status: "imported" | "unchanged"; records: number; sha256: string; repeated: Repeated[] }
);

// 1.8's and 1.9's software files are ISO-8859-1; every later one is UTF-8.
export function decodeViews(bytes: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    return new TextDecoder("iso-8859-1").decode(bytes);
  }
}

// The file's records, or an error: a frozen file that parses to nothing (an HTML page, say), or
// to a record without a name or version, is not one to import in part.
export function archiveRecords(bytes: Uint8Array): Record<string, string>[] {
  const recs = parseDcf(decodeViews(bytes));
  if (!recs.length) throw new ArchiveRefused("no records");
  const seen = new Set<string>();
  for (const [i, r] of recs.entries()) {
    if (!r.Package || !r.Version) throw new ArchiveRefused(`record ${i + 1} has no Package or no Version`);
    const key = `${r.Package} ${r.Version}`;
    if (seen.has(key)) throw new ArchiveRefused(`${key} is listed twice`);
    seen.add(key);
  }
  return recs;
}

// One repository of one archived release. The file as fetched goes to cas/, then its records and
// the snapshot row in one transaction. The same bytes again change nothing; other bytes are
// refused, since the archive is frozen. A 404 is recorded too, so a repository known to have no
// VIEWS differs from one never imported.
export async function importArchive(
  env: Pick<Env, "BUCKET">, sql: Sql, bioc_version: string, repo: string, f: typeof fetch = fetch,
): Promise<ArchiveResult> {
  if (!isArchived(bioc_version)) throw new ArchiveRefused(`${bioc_version} is not an archived release`);
  const at = { bioc_version, repo };
  const url = `https://bioconductor.org/packages/${bioc_version}/${repo}/VIEWS`;
  const snapshot = async () => (await sql`select sha256 from archive_views
    where bioc_version = ${bioc_version} and repo = ${repo}`)[0]?.sha256 as string | null | undefined;
  let have = await snapshot(), imported = false;
  const res = await f(url);
  if (res.status === 404) {
    await res.body?.cancel().catch(() => {});
    if (have) throw new ArchiveRefused(`${url} is gone, but ${have} was imported; nothing changed`);
    await sql`insert into archive_views (bioc_version, repo, source_url) values (${bioc_version}, ${repo}, ${url})
      on conflict do nothing`;
    return { ...at, status: "absent" };
  }
  // Exactly 200: a partial answer would be kept as the whole file.
  if (res.status !== 200) throw new Error(`${url}: HTTP ${res.status}`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const recs = archiveRecords(bytes);

  if (!have) {
    await storeObject(env.BUCKET, sql, sha256,
      async () => ({ body: new Blob([bytes]).stream(), size: bytes.length }), url);
    imported = await sql.begin(async (tx) => {
      // The row is the lock: a concurrent import waits here, then finds it filled and writes nothing.
      const [row] = await tx`insert into archive_views (bioc_version, repo, source_url, sha256)
        values (${bioc_version}, ${repo}, ${url}, ${sha256})
        on conflict (bioc_version, repo) do update set sha256 = excluded.sha256, imported_at = now()
          where archive_views.sha256 is null
        returning 1`;
      if (!row) return false;
      // Up to 5 MB of records; 500 a statement is about 1 MB.
      for (let i = 0; i < recs.length; i += 500)
        await tx`insert into archive_packages (bioc_version, repo, package, version, description)
          select ${bioc_version}, ${repo}, d->>'Package', d->>'Version', d
          from jsonb_array_elements(${tx.json(recs.slice(i, i + 500))}::jsonb) as d`;
      return true;
    }) as boolean;
    if (!imported) have = await snapshot();
  }
  if (!imported && have !== sha256)
    throw new ArchiveRefused(`${url} is now ${sha256}, but ${have} was imported; nothing changed`);

  const [{ records }] = await sql`select count(*)::int as records from archive_packages
    where bioc_version = ${bioc_version} and repo = ${repo}`;
  const repeated = await sql`select package,
      jsonb_agg(jsonb_build_object('repo', repo, 'version', version) order by repo, version) as listings
    from archive_packages where bioc_version = ${bioc_version}
    group by package having count(*) > 1 and bool_or(repo = ${repo}) order by package`;
  return { ...at, status: imported ? "imported" : "unchanged", records, sha256, repeated: [...repeated] as unknown as Repeated[] };
}
