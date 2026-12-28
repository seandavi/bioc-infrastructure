// The documents that have to be rendered from a source package (#353): its reference manual, its citation and
// plain-text NEWS. A GitHub Actions workflow asks here what is pending, renders it where there is no credential, and
// sends what came of it (README, "Rendered documents"). This keeps the documents, under rendered/ in the bucket, and
// which there are, with why the others are not.
import type { Sql, TransactionSql } from "postgres";
import { contentType, fixedLength } from "./ingest.ts";
import { hasDescription } from "./store.ts";

export const RENDERED = ["manual.pdf", "citation.html", "NEWS"] as const;
export type Rendered = (typeof RENDERED)[number];
export const RENDERED_MAX = 64 << 20;

type Db = Sql | TransactionSql;

// The version of the renderer (scripts/render-docs.py and its image). Raise it, and deploy this Worker, when a change there
// should show in documents that are there already: every current source is then pending again. Only here, so that what
// is dispatched and what the workflow is given agree, also when it is lowered again.
export const RENDERER = 1;

// A source is pending while one of its documents was not tried by this renderer or a newer one. One that was missed counts
// as tried for a day, so that what cannot be fetched or started keeps neither the others waiting nor the workflow running.
const isPending = (sql: Db, sha256: ReturnType<Db>, renderer: number) => sql`(select count(*) from rendered_documents r
  where r.src_sha256 = ${sha256} and r.renderer >= ${renderer}
    and (r.status <> 'missed' or r.rendered_at > now() - interval '1 day')) < ${RENDERED.length}`;

// The current sources, whose files are served, of one version, or of devel and release: each once, though both may have it.
const pendingRows = (sql: Db, renderer: number, bioc_version?: string) => sql`
  select distinct on (p.src_sha256) p.package, p.version, p.bioc_version, p.repo, p.src_sha256 as sha256, v.role
  from publications p join bioc_versions v using (bioc_version) join package_versions s using (src_sha256)
  where p.superseded_at is null and ${bioc_version ? sql`p.bioc_version = ${bioc_version}` : sql`v.role is not null`}
    and ${hasDescription(sql, sql`s.description`)} and ${isPending(sql, sql`p.src_sha256`, renderer)}
  order by p.src_sha256, v.role`;

export type PendingSource = { package: string; version: string; bioc_version: string; repo: string; sha256: string; size_bytes: number };
export async function pendingSources(sql: Db, q: { renderer?: number; bioc_version?: string; limit: number }): Promise<PendingSource[]> {
  return await sql`select package, version, bioc_version, repo, sha256, size_bytes::float8 as size_bytes
    from (${pendingRows(sql, q.renderer ?? RENDERER, q.bioc_version)}) x join cas_objects c using (sha256)
    order by role, repo, package limit ${q.limit}` as unknown as PendingSource[];
}
export const pendingSourceCount = async (sql: Db): Promise<number> =>
  (await sql`select count(*)::int as n from (${pendingRows(sql, RENDERER)}) x`)[0].n;

export type RenderResult = { sha256: string; doc: Rendered; renderer: number }
  & ({ status: "ok"; size: number; body: ReadableStream<Uint8Array> } | { status: "failed" | "missed"; reason: string } | { status: "none" });

// Keeps one result: the document first, then its row, so that a call that dies in between leaves it pending.
// "unknown": no such source. "older": a newer renderer has been here, or came while this one's document was stored.
// ponytail: in that last case the row is the newer one's and the bytes are this one's. The workflow runs one at a time; if
// others ever send too, make the put conditional on the object's etag.
export async function saveRendered(bucket: R2Bucket, sql: Sql, r: RenderResult): Promise<"saved" | "unknown" | "older"> {
  const [source] = await sql`select d.renderer from package_versions v
    left join rendered_documents d on d.src_sha256 = v.src_sha256 and d.doc = ${r.doc} where v.src_sha256 = ${r.sha256}`;
  if (!source) return "unknown";
  if (source.renderer > r.renderer) return "older";
  const key = `rendered/${r.sha256}/${r.doc}`;
  if (r.status === "ok")
    await bucket.put(key, fixedLength(r.body, r.size),
      { httpMetadata: { contentType: contentType(r.doc) }, customMetadata: { renderer: String(r.renderer) } });
  // ponytail: "none" leaves the NEWS of an older renderer, which goes on being served. There is only one renderer so far, so
  // there is no such file. Settle it when RENDERER is first raised: deleting from the bucket needs the maintainer's approval.
  const saved = await sql`insert into rendered_documents (src_sha256, doc, renderer, status, reason, bytes)
    values (${r.sha256}, ${r.doc}, ${r.renderer}, ${r.status}, ${"reason" in r ? r.reason : null}, ${r.status === "ok" ? r.size : null})
    on conflict (src_sha256, doc) do update set renderer = excluded.renderer, status = excluded.status, reason = excluded.reason,
      bytes = case when excluded.status in ('ok', 'none') then excluded.bytes else rendered_documents.bytes end, rendered_at = now()
      where rendered_documents.renderer <= excluded.renderer
    returning 1`;
  return saved.length ? "saved" : "older";
}

// For one package's page: what there is of a source, and why the rest is not.
export const renderedOf = (sql: Db, sha256: string) => sql`select doc, status, reason, renderer, bytes::float8 as bytes, rendered_at
  from rendered_documents where src_sha256 = ${sha256} order by doc collate "C"`;

// For /status, per release and devel version: its current sources, those pending, and each document's outcomes.
export async function renderedCounts(sql: Db) {
  return [...await sql`with s as materialized (select distinct v.bioc_version, v.role, p.src_sha256
        from bioc_versions v join publications p using (bioc_version) join package_versions d using (src_sha256)
        where v.role is not null and p.superseded_at is null and ${hasDescription(sql, sql`d.description`)})
    select bioc_version, count(*)::int as sources, count(*) filter (where ${isPending(sql, sql`s.src_sha256`, RENDERER)})::int as pending,
      (select coalesce(jsonb_agg(d order by d.doc collate "C", d.status), '[]') from (select r.doc, r.status, count(*)::int as count
        from s x join rendered_documents r using (src_sha256) where x.bioc_version = s.bioc_version group by 1, 2) d) as documents
    from s group by bioc_version, role order by role`];
}
