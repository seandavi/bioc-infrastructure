// The documents that have to be rendered from a source package (#353): its reference manual, its citation and
// plain-text NEWS. A GitHub Actions workflow asks here what is pending, renders it where there is no credential, and
// sends what came of it (README, "Rendered documents"). This keeps the documents, under rendered/ in the bucket, and
// which there are, with why the others are not.
import type { Sql, TransactionSql } from "postgres";
import { contentType, fixedLength } from "./ingest.ts";

export const RENDERED = ["manual.pdf", "citation.html", "NEWS"] as const;
export type Rendered = (typeof RENDERED)[number];
export const RENDERED_MAX = 64 << 20;

type Db = Sql | TransactionSql;

// A source is pending while one of its documents was not tried by this renderer or a newer one. Without a renderer,
// the newest that has sent anything counts.
// ponytail: so a new renderer is seen with its first result, not when it is merged; start the workflow by hand then.
const isPending = (sql: Db, sha256: ReturnType<Db>, renderer?: number) => sql`(select count(*) from rendered_documents r
  where r.src_sha256 = ${sha256} and r.renderer >= ${renderer ?? sql`(select coalesce(max(renderer), 0) from rendered_documents)`}) < ${RENDERED.length}`;

export type PendingSource = { package: string; version: string; bioc_version: string; repo: string; sha256: string; size_bytes: number };
// The current sources of one version, or of devel and then release: each once, though both may have it.
export async function pendingSources(sql: Db, q: { renderer?: number; bioc_version?: string; limit: number }): Promise<PendingSource[]> {
  return await sql`select package, version, bioc_version, repo, sha256, size_bytes::float8 as size_bytes from (
      select distinct on (p.src_sha256) p.package, p.version, p.bioc_version, p.repo, p.src_sha256 as sha256, v.role
      from publications p join bioc_versions v using (bioc_version)
      where p.superseded_at is null and ${q.bioc_version ? sql`p.bioc_version = ${q.bioc_version}` : sql`v.role is not null`}
        and ${isPending(sql, sql`p.src_sha256`, q.renderer)}
      order by p.src_sha256, v.role) s join cas_objects c using (sha256)
    order by role, repo, package limit ${q.limit}` as unknown as PendingSource[];
}

export type RenderResult = {
  sha256: string; doc: Rendered; renderer: number;
} & ({ status: "ok"; size: number; body: ReadableStream<Uint8Array> } | { status: "failed"; reason: string } | { status: "none" });

// Keeps one result: the document first, then its row, so that a call that dies in between leaves it pending.
// "unknown": no such source. "older": a newer renderer has been here.
export async function saveRendered(bucket: R2Bucket, sql: Sql, r: RenderResult): Promise<"saved" | "unknown" | "older"> {
  const [source] = await sql`select d.renderer from package_versions v
    left join rendered_documents d on d.src_sha256 = v.src_sha256 and d.doc = ${r.doc} where v.src_sha256 = ${r.sha256}`;
  if (!source) return "unknown";
  if (source.renderer > r.renderer) return "older";
  if (r.status === "ok")
    await bucket.put(`rendered/${r.sha256}/${r.doc}`, fixedLength(r.body, r.size),
      { httpMetadata: { contentType: contentType(r.doc) }, customMetadata: { renderer: String(r.renderer) } });
  await sql`insert into rendered_documents (src_sha256, doc, renderer, status, reason, bytes)
    values (${r.sha256}, ${r.doc}, ${r.renderer}, ${r.status}, ${r.status === "failed" ? r.reason : null}, ${r.status === "ok" ? r.size : null})
    on conflict (src_sha256, doc) do update set renderer = excluded.renderer, status = excluded.status, reason = excluded.reason,
      bytes = coalesce(excluded.bytes, rendered_documents.bytes), rendered_at = now()`;
  return "saved";
}

// For one package's page: what there is of a source, and why the rest is not.
export const renderedOf = (sql: Db, sha256: string) => sql`select doc, status, reason, renderer, bytes::float8 as bytes, rendered_at
  from rendered_documents where src_sha256 = ${sha256} order by doc collate "C"`;

// For /status, per release and devel version: its current sources, those pending, and each document's outcomes.
export async function renderedCounts(sql: Db) {
  return [...await sql`with s as materialized (select distinct v.bioc_version, v.role, p.src_sha256
        from bioc_versions v join publications p using (bioc_version) where v.role is not null and p.superseded_at is null)
    select bioc_version, count(*)::int as sources, count(*) filter (where ${isPending(sql, sql`s.src_sha256`)})::int as pending,
      (select coalesce(jsonb_agg(d order by d.doc collate "C", d.status), '[]') from (select r.doc, r.status, count(*)::int as count
        from s x join rendered_documents r using (src_sha256) where x.bioc_version = s.bioc_version group by 1, 2) d) as documents
    from s group by bioc_version, role order by role`];
}
