// The candidates (#440): per package of a version that is being built, the newest version from any trusted builder,
// whether the gate lets it through or not, as a repository for build jobs at /candidates/{bioc_version}/. The published
// repository cannot be that: two packages that need each other's new version would hold each other back for good.
// Nothing here publishes, or decides anything about what is published.
import { Hono } from "hono";
import type { Sql } from "postgres";
import { OutOfSubrequests } from "./capture.ts";
import { Unavailable, reading } from "./binaries.ts";
import type { Env } from "./db.ts";
import { LINUX_ARCHS, depNames, matchSel, packagesDcf, packagesFields, packagesRecords, parseRepoDir } from "./dcf.ts";
import { publishChanged, resolveFile } from "./filestore.ts";
import { GATE_BAD, PKG_EXT } from "./gate.ts";
import { TEXT, binaryDirs, gzip, packageFiles, put } from "./materialize.ts";
import { packagesRds } from "./rds.ts";
import { notFound, serveBytes } from "./repo.ts";
import { CHECK_DISTRO, biocVersion, markDue, setPointersPending } from "./store.ts";
import type { RepoRow } from "./store.ts";
import { PUSHED, inspectTarball } from "./tarball.ts";

// Its name among the repositories whose files are due (due.ts). Not one of REPOS: nothing is published in it.
export const CANDIDATES = "candidates";

// Source packages read per tick, and what that may cost: each is one get.
export const READS_PER_TICK = 20;

// A pushed build that can be a candidate: whole, of the package's own repository, with nothing skipped. Its binaries are not
// opened: whatever installs one runs the package's code anyway, in a build job that is thrown away.
// ponytail: reads every stored record each tick, some 34 more a day; an indexed column when that is slow.
const usable = (sql: Sql) => sql`b.status = 'stored' and b.received_at is not null and b.src_sha256 is not null
  and b.bioc_version is not null and b.reasons = '[]' and coalesce(b.record->>'skip', '') = ''
  and coalesce(b.record->'source'->>'subdir', '') = ''`;
// Versions compare part by part, as R does.
const parts = (sql: Sql, version: ReturnType<Sql>) => sql`string_to_array(replace(${version}, '-', '.'), '.')::numeric[]`;

// The DESCRIPTION fields of pushed builds' source packages that do not have them yet, newest build first. What cannot
// be read now is tried again; what is not a package of that name and version never is.
async function readDescriptions(bucket: R2Bucket, sql: Sql, limit: number): Promise<number> {
  const rows = await sql`select * from (select distinct on (b.bioc_version, b.package) b.package, b.version, b.src_sha256, b.description, b.run_id
      from build_runs b join bioc_versions v using (bioc_version) where ${usable(sql)} and v.universe is not null
      order by b.bioc_version, b.package, ${parts(sql, sql`b.version`)} desc, b.run_id desc, b.run_attempt desc) n
    where description is null order by run_id desc limit ${limit}`;
  let read = 0;
  for (const { package: pkg, version, src_sha256 } of rows) {
    let description: Record<string, string> = {};
    try {
      const d = (await reading(bucket, src_sha256, (body) => inspectTarball(body, { expect: { package: pkg, version }, limits: PUSHED }))).description;
      description = Object.fromEntries(packagesFields.flatMap((k) => (d[k] ? [[k, d[k]]] : [])));
    } catch (e) {
      if (e instanceof OutOfSubrequests) break;
      console.error("candidates", pkg, version, e instanceof Error ? e.message : String(e));
      if (e instanceof Unavailable) continue;
    }
    await sql`update build_runs set description = ${sql.json(description)} 
      where (src_sha256, package, version) = (${src_sha256}, ${pkg}, ${version})`;
    read++;
  }
  return read;
}

// The candidates table brought up to date, and the repositories that changed marked. Of equal versions a pushed build
// comes first, since it is plain R CMD build of the commit (r-universe rewrites the package), then what is published.
// A copy from bioconductor.org is no build, so it is left to the fallback.
export async function refreshCandidates(bucket: R2Bucket, sql: Sql, limit = READS_PER_TICK): Promise<{ read: number; changed: number }> {
  const read = await readDescriptions(bucket, sql, limit);
  const os = sql`case split_part(f.config, '-', 1) when 'windows' then 'win' when 'macos' then 'mac' else 'linux' end`;
  const changed = await sql.begin(async (tx) => {
    const rows = await tx`with builds as (
        select b.bioc_version, b.package, b.version, b.builder, b.run_id || '-' || b.run_attempt as build_id, b.src_sha256, b.description,
          0 as rank, b.run_id::numeric * 1000 + b.run_attempt as newest,
          -- r-universe's workflow's configs; the docker-* ones are built elsewhere. One without compiled code is for every architecture.
          (select coalesce(jsonb_agg(jsonb_build_object('os', ${os}, 'r_minor', substring(f.r_version from '^\\d+\\.\\d+'),
              'arch', case when b.description->>'NeedsCompilation' = 'no' then '' else f.arch end,
              'distro', case when f.config like 'linux-%' then f.distro else '' end,
              'filename', b.package || '_' || b.version || '.' || (${tx.json(PKG_EXT)}::jsonb->>(${os})), 'sha256', f.sha256) order by f.config), '[]')
            from build_files f where (f.gh_repo, f.run_id, f.run_attempt) = (b.gh_repo, b.run_id, b.run_attempt)
              and f.config ~ '^(linux|windows|macos)-[a-z]+-(x86_64|arm64)$' and f.sha256 is not null) as binaries
        from build_runs b where ${usable(sql)} and b.description <> '{}'
        union all
        select p.bioc_version, p.package, p.version, p.origin, p.build_id, p.src_sha256, v.description, 1, p.id,
          (select coalesce(jsonb_agg(jsonb_build_object('os', a.os, 'r_minor', a.r_minor, 'arch', a.arch, 'distro', a.distro,
              'filename', a.filename, 'sha256', a.sha256) order by a.os, a.arch, a.distro), '[]')
            from published_artifacts a where a.publication_id = p.id and a.os <> 'wasm' and a.sha256 is not null)
        from publications p join package_versions v on v.src_sha256 = p.src_sha256
        where p.superseded_at is null and p.origin <> 'bioconductor'
        union all
        -- Once each of its files was copied or tried: those that are here. One that r-universe has just replaced stays until the
        -- build in its place is copied, for a day at most.
        select w.bioc_version, w.package, w.version, 'r-universe', null, w.src_sha256, w.detail->'description', 2, 0,
          (select coalesce(jsonb_agg(jsonb_build_object('os', x->'os', 'r_minor', x->'r_minor', 'arch', x->'arch', 'distro', x->'distro',
              'filename', x->'filename', 'sha256', x->'sha256') order by n), '[]')
            from jsonb_array_elements(w.detail->'binaries') with ordinality e(x, n) join cas_objects c on c.sha256 = x->>'sha256')
        from waiting_builds w where (w.waiting or w.replaced_at > now() - interval '1 day') and w.detail is not null
          and exists (select 1 from cas_objects c where c.sha256 = w.src_sha256)
          and not exists (select 1 from waiting_files f where (f.bioc_version, f.package, f.src_sha256) = (w.bioc_version, w.package, w.src_sha256)
            and f.sha256 is null and f.attempts = 0)),
      best as (
        select distinct on (b.bioc_version, b.package) b.bioc_version, b.package, b.version, b.builder, b.build_id, b.src_sha256,
          (select coalesce(jsonb_object_agg(k, d), '{}') from jsonb_each(b.description) as e(k, d)
            where k in (select jsonb_array_elements_text(${tx.json(packagesFields)}))) as description,
          -- The version's own R line, which its builds run on.
          (select coalesce(jsonb_agg(x order by n), '[]') from jsonb_array_elements(b.binaries) with ordinality as e(x, n)
            where x->>'r_minor' = v.r_minor) as binaries
        from builds b join bioc_versions v using (bioc_version) where v.universe is not null
        order by b.bioc_version, b.package, ${parts(sql, sql`b.version`)} desc, b.rank, b.newest desc),
      gone as (delete from candidates c using bioc_versions v where v.bioc_version = c.bioc_version and v.universe is not null
        and not exists (select 1 from best b where (b.bioc_version, b.package) = (c.bioc_version, c.package)) returning c.bioc_version),
      new as (insert into candidates as c (bioc_version, package, version, builder, build_id, src_sha256, description, binaries)
        select * from best
        on conflict (bioc_version, package) do update set version = excluded.version, builder = excluded.builder, build_id = excluded.build_id,
          src_sha256 = excluded.src_sha256, description = excluded.description, binaries = excluded.binaries,
          since = case when c.version = excluded.version then c.since end
        where (c.version, c.builder, c.build_id, c.src_sha256, c.description, c.binaries) is distinct from
          (excluded.version, excluded.builder, excluded.build_id, excluded.src_sha256, excluded.description, excluded.binaries)
        returning c.bioc_version)
      select bioc_version, count(*)::int as n from (select * from gone union all select * from new) x group by 1`;
    if (rows.length) await markDue(tx, rows.map((r) => [r.bioc_version, CANDIDATES]));
    return rows.reduce((n, r) => n + r.n, 0);
  });
  return { read, changed };
}

// ---------- the repository's files ----------

// As repoRows() gives a repository's, for the functions that render one. Every binary is listed, whatever its checks
// said: load_ok is what lists a Linux one. Where a build has none for Linux, its source package stands in, so that R
// compiles it there and does not take an older version's binary.
async function candidateRows(sql: Sql, bioc_version: string, r_minor: string): Promise<RepoRow[]> {
  const rows = await sql`select c.package, c.version, c.builder as origin, c.description,
      jsonb_build_object('filename', c.package || '_' || c.version || '.tar.gz', 'sha256', s.sha256, 'md5', s.md5, 'size_bytes', s.size_bytes) as source,
      (select coalesce(jsonb_agg(x || jsonb_build_object('md5', o.md5, 'size_bytes', o.size_bytes, 'load_ok', true) order by n), '[]')
        from jsonb_array_elements(c.binaries) with ordinality as e(x, n) join cas_objects o on o.sha256 = x->>'sha256') as binaries
    from candidates c join cas_objects s on s.sha256 = c.src_sha256 where c.bioc_version = ${bioc_version} order by c.package`;
  return (rows as unknown as RepoRow[]).map((r) => ({ ...r, binaries: [...r.binaries, ...LINUX_ARCHS
    .map((arch) => ({ os: "linux", r_minor, arch, distro: CHECK_DISTRO }))
    .filter((slot) => !r.binaries.some((b) => matchSel(b, { ...slot, r: r_minor })))
    .map((slot) => ({ ...slot, ...r.source, load_ok: true }))] }));
}

// Writes one version's candidates, as materialize() does a repository, and only for writeDue() (due.ts) too. The indexes
// wait until every file they name can be served. A pointer whose file is no longer listed stays, for jobs that read the
// index before. ponytail: nothing removes those, some 60,000 empty objects a year; delete them by age when listing
// the pointers takes too long.
export async function materializeCandidates(bucket: R2Bucket, sql: Sql, bioc_version: string, budget = { pointers: Infinity }): Promise<string[]> {
  const r_minor = (await biocVersion(sql, bioc_version))!.r_minor;
  const rows = await candidateRows(sql, bioc_version, r_minor);
  const prefix = `${CANDIDATES}/${bioc_version}/`, written: string[] = [];
  // packageFiles() puts the version first; and a file here is never immutable: another build of the version can take its name.
  const files = new Map([...packageFiles(bioc_version, CANDIDATES, rows, [])].map(([path, f]) =>
    [prefix + path.slice(`${bioc_version}/${CANDIDATES}/`.length), { ...f, immutable: false }]));
  const { left } = await publishChanged(bucket, prefix, files, budget);
  // Empty indexes, not stale ones, where nothing is left, as materialize() does.
  const had = (await bucket.list({ prefix })).objects.flatMap((o) => /^(.*)\/PACKAGES(?:\.gz|\.rds)?$/.exec(o.key.slice(prefix.length))?.[1] ?? []);
  if (!left) for (const dir of new Set(["src/contrib", ...rows.flatMap((r) => binaryDirs(r.binaries)), ...had])) {
    const sel = parseRepoDir(dir.split("/"));
    if (!sel) continue;
    const text = packagesDcf(rows, sel);
    await put(bucket, `${prefix}${dir}/PACKAGES`, text, TEXT, written);
    await put(bucket, `${prefix}${dir}/PACKAGES.gz`, await gzip(new TextEncoder().encode(text)), "application/gzip", written);
    await put(bucket, `${prefix}${dir}/PACKAGES.rds`, await packagesRds(packagesRecords(rows, sel), packagesFields), "application/octet-stream", written);
  }
  // From now on a build can install these.
  if (!left) await sql`update candidates c set since = now() from jsonb_to_recordset(${sql.json(rows.map((r) => ({ package: r.package, version: r.version })))})
    as x(package text, version text) where c.bioc_version = ${bioc_version} and c.since is null and (c.package, c.version) = (x.package, x.version)`;
  await setPointersPending(sql, bioc_version, CANDIDATES, left);
  return written;
}

export const candidateFiles = new Hono<{ Bindings: Env }>();
candidateFiles.get("/:version{\\d+\\.\\d+}/:path{.+}", async (c) => {
  const { version, path } = c.req.param(), segs = path.split("/"), name = segs.pop()!;
  if (!parseRepoDir(segs)) return notFound();
  const key = `${CANDIDATES}/${version}/${path}`, headers = { "cache-control": "public, max-age=60" };
  if (/^PACKAGES(\.gz|\.rds)?$/.test(name)) {
    const obj = await c.env.BUCKET.get(key);
    return obj ? new Response(obj.body, { headers: { ...headers, etag: obj.httpEtag, "content-length": String(obj.size),
      "content-type": obj.httpMetadata?.contentType ?? "application/octet-stream" } }) : notFound();
  }
  const file = await resolveFile(c.env.BUCKET, key);
  return file ? serveBytes(c.req.header("range"), c.env.BUCKET, `cas/${file.sha256}`,
    { ...headers, "content-type": "application/octet-stream" }, file.size) : notFound();
});

// ---------- what is said about them ----------

export type Candidate = { package: string; version: string; builder: string; build_id: string | null; since: string | null };
export async function candidates(sql: Sql, bioc_version: string): Promise<Candidate[]> {
  return (await sql`select package, version, builder, build_id, since from candidates where bioc_version = ${bioc_version} order by package`)
    .map((r) => ({ ...r, since: r.since?.toISOString() ?? null }) as Candidate);
}

export type Rebuild = { package: string; version: string; commit: string; build_id: string; because: { package: string; version: string; since: string }[] };
// Pushed builds that failed and could end otherwise now: the newest of its package and version, with a direct
// dependency, suggested ones included, whose candidate is a version that came after the build began. A report: the
// registry starts no build (ADR 0021).
export async function rebuilds(sql: Sql, bioc_version: string): Promise<Rebuild[]> {
  const rows = await sql`select b.package, b.version, b.record->'source'->>'commit' as commit, b.run_id || '-' || b.run_attempt as build_id,
      b.record->'dependencies' as said, c.description,
      coalesce((select min((j->>'started_at')::timestamptz) from jsonb_array_elements(b.record->'jobs') j where j->>'started_at' ~ '^\\d{4}-\\d\\d-\\d\\dT[\\d:.]+Z$'), b.received_at) as began
    from (select distinct on (package) * from build_runs where bioc_version = ${bioc_version} and package is not null
        and status = 'stored' and received_at is not null and reasons = '[]' order by package, run_id desc, run_attempt desc) b
    left join candidates c on (c.bioc_version, c.package) = (${bioc_version}, b.package)
    where b.record->>'status' <> 'ok' or exists (select 1 from jsonb_array_elements(b.record->'jobs') j
      where j->>'config' <> 'bioc-checks' and (j->>'verdict' in (select jsonb_array_elements_text(${sql.json([...GATE_BAD])}))
        or j->>'conclusion' in ('failure', 'timed_out')))
    order by b.package`;
  const now = new Map((await candidates(sql, bioc_version)).map((c) => [c.package, c]));
  return rows.flatMap(({ said, description: d, began, ...b }) => {
    // The record's own list; one of before it had any: what the package's candidate needs, often its version before.
    const deps: unknown[] = Array.isArray(said) ? said
      : [d?.Depends, d?.Imports, d?.LinkingTo, d?.Suggests].flatMap((x) => depNames(x));
    const because = [...new Set(deps)].flatMap((p) => {
      const c = typeof p === "string" && p !== b.package ? now.get(p) : undefined;
      return c?.since && Date.parse(c.since) > +began ? [{ package: c.package, version: c.version, since: c.since }] : [];
    });
    return because.length ? [{ ...b, because } as Rebuild] : [];
  });
}
