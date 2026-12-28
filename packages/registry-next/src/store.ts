// Every query, as plain functions over a postgres client or transaction.
//
// Values that are arrays, bigints or timestamps cross the wire as JSON: the Worker's client runs
// with fetch_types off (src/db.ts), which leaves text[] parameters unserializable and text[]
// results unparsed, and bigints arrive as strings. JSON is typed the same either way.
import type { Sql, TransactionSql } from "postgres";
import { normArch, rMinor } from "./dcf.ts";
import { GATE_BAD, R_VER, verGt, versionGate } from "./gate.ts";
import type { Desc, Origin, Published } from "./gate.ts";
import { ASSIGNMENTS } from "./record.ts";
import { renderedCounts, renderedOf } from "./rendered.ts";

type Db = Sql | TransactionSql;

// Bioconductor's repositories within a version. The publications table checks the same list.
export const REPOS = ["bioc", "data/annotation", "data/experiment", "workflows", "books"] as const;

// Where raw evidence is served (index.ts). Absolute, so a link in a saved document still works.
const RAW_URL = "https://registry.bioconductor.org/raw";

export type Binary = {
  os: string; r_minor: string; arch: string; distro: string;
  filename: string; sha256: string; md5: string | null; size_bytes: number;
  check?: string | null;     // r-universe's check verdict of the binary; null when not known
  load_ok?: boolean | null;  // its newest binary_checks row's ok; null when never checked
  // Only on a binary served from an older publication, because this platform's build of the current
  // version has not passed (repoRows): that binary's own version and DESCRIPTION, for PACKAGES.
  version?: string; description?: Record<string, string>;
};
export type BinaryIn = Pick<Binary, "os" | "filename" | "sha256"> &
  Partial<Pick<Binary, "r_minor" | "arch" | "distro" | "check">> &
  { built_at?: string | null; build_url?: string | null };

// One current publication, with everything the repository indexes and a package page read.
export type RepoRow = {
  publication_id: number;
  repo: string;   // an attribute (#259): the repository whose files list it
  build_id?: string;   // the pushed build it came from (GET /v1/builds/{id}); absent for any other
  package: string; version: string; origin: Origin; bioccheck: string | null; archs: string[];
  published_at: string;
  description: Record<string, string>;     // every DESCRIPTION field, as read.dcf returns it
  files: Record<string, unknown>;
  meta: Record<string, unknown>;
  git_url: string | null; git_branch: string | null; git_commit: string | null;
  git_commit_at: string | null;
  source: { filename: string; sha256: string; md5: string | null; size_bytes: number };
  binaries: Binary[];
};

export async function putCasObject(sql: Db, o: {
  sha256: string; md5?: string | null; size_bytes: number; source_url?: string | null;
}): Promise<void> {
  // An object's bytes never change, so neither does its row, which PACKAGES is written from: a second put does nothing.
  await sql`insert into cas_objects (sha256, md5, size_bytes, source_url)
    values (${o.sha256}, ${o.md5 ?? null}, ${o.size_bytes}, ${o.source_url ?? null})
    on conflict do nothing`;
}

export type PackageVersionIn = {
  src_sha256: string; package: string; version: string; description: Record<string, string>;
  files?: Record<string, unknown>; meta?: Record<string, unknown>;
  git_url?: string | null; git_branch?: string | null; git_commit?: string | null;
  git_commit_at?: string | null;
};
export async function putPackageVersion(sql: Db, v: PackageVersionIn): Promise<void> {
  await sql`insert into package_versions
    (src_sha256, package, version, description, files, meta, git_url, git_branch, git_commit, git_commit_at)
    values (${v.src_sha256}, ${v.package}, ${v.version}, ${sql.json(v.description)},
      ${sql.json((v.files ?? {}) as never)}, ${sql.json((v.meta ?? {}) as never)},
      ${v.git_url ?? null}, ${v.git_branch ?? null}, ${v.git_commit ?? null}, ${v.git_commit_at ?? null})
    on conflict (src_sha256) do nothing`;
}

// ---------- Bioconductor versions ----------

// What this registry reads from bioconductor.org's config.yaml: the release and devel roles, the
// versions r-universe builds, and each version's R line. Line-oriented, not a YAML parser: the
// file's shape for these keys has been stable for a decade.
export function parseBiocConfig(yaml: string): {
  release: string; devel: string; ruRelease: string; ruDevel: string; r: Record<string, string>;
  released: Record<string, string>;   // ISO dates
} {
  const top = (k: string) => yaml.match(new RegExp(`^${k}:\\s*"?([\\d.]+)"?`, "m"))?.[1];
  const r: Record<string, string> = {};
  const block = yaml.split(/^r_ver_for_bioc_ver:.*$/m)[1] ?? "";
  for (const line of block.split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith("#")) continue;
    const m = line.match(/^\s+"?([\d.]+)"?\s*:\s*"?([\d.]+)"?/);
    if (!m) break; // the next top-level key ends the block
    r[m[1]] = m[2];
  }
  // "3.24": "11/26/2026", month first. A line that is not a real date is skipped: a typo there must
  // not stop the roles from moving.
  const released: Record<string, string> = {};
  const dates = (yaml.split(/^release_dates:.*$/m)[1] ?? "").split(/^[^\s#]/m)[0];
  for (const [, v, m, d, y] of dates.matchAll(/^\s+"?([\d.]+)"?\s*:\s*"?(\d{1,2})\/(\d{1,2})\/(\d{4})\b/gm)) {
    const iso = `${y}-${m.padStart(2, "0")}-${d.padStart(2, "0")}`, t = new Date(iso);
    if (!Number.isNaN(t.getTime()) && t.toISOString().startsWith(iso)) released[v] = iso;
  }
  const release = top("release_version"), devel = top("devel_version");
  if (!release || !devel) throw new Error("config.yaml: release_version or devel_version missing");
  // During a release roll r-universe builds a version ahead of bioconductor.org's roles.
  const ruRelease = top("r_universe_release_version") ?? release;
  const ruDevel = top("r_universe_devel_version") ?? devel;
  const known = Object.keys(r).sort((a, b) => (verGt(a, b) ? 1 : -1));
  if (!known.length) throw new Error("config.yaml: no r_ver_for_bioc_ver entries");
  // A version config.yaml has not mapped yet (r-universe builds the next devel before the file
  // says so): R advances every second Bioconductor version, so a version that follows two on the
  // same R takes the next R minor, and one that follows the first of a pair shares its R. That
  // holds for 25 of the 27 versions since 2.11 (2012); the two misses are R's major version
  // changes. ponytail: wrong at the next R major version, until config.yaml lists the version.
  const nextMinor = (v: string) => v.replace(/\d+$/, (m) => String(Number(m) + 1));
  for (const v of [release, devel, ruRelease, ruDevel].sort((a, b) => (verGt(a, b) ? 1 : -1))) {
    if (r[v]) continue;
    const last = known.at(-1)!, before = known.at(-2);
    r[v] = before !== undefined && r[before] === r[last] ? nextMinor(r[last]) : r[last];
    known.push(v);
  }
  return { release, devel, ruRelease, ruDevel, r, released };
}

export type BiocVersion = {
  bioc_version: string; r_minor: string; role: "release" | "devel" | null;
  universe: "bioc" | "bioc-release" | null;   // the r-universe universe that builds it
};

// Upserts every mapped version and moves the roles and universes, so exactly one version holds
// each. updated_at is touched on every call: it is when config.yaml was last read. Every call also marks every
// repository, whether anything changed or not. The cron makes one when the last that succeeded is more than a day old.
// So whatever is wrong in the files for a reason that marks nothing is put right after the next one, when the
// repository's turn comes: above all a write to R2 that landed after its tick had died and another had taken over (due.ts).
export async function setBiocVersions(sql: Sql, configYaml: string): Promise<BiocVersion[]> {
  const c = parseBiocConfig(configYaml);
  const rows = Object.entries(c.r).map(([bioc_version, r_minor]) => ({
    bioc_version, r_minor, released: c.released[bioc_version] ?? null,
    role: bioc_version === c.release ? "release" : bioc_version === c.devel ? "devel" : null,
    universe: bioc_version === c.ruRelease ? "bioc-release" : bioc_version === c.ruDevel ? "bioc" : null,
  }));
  await sql.begin(async (tx) => {
    // Roles and universes move first: their unique indexes are checked row by row, so a version
    // taking one in the upsert must not collide with the one giving it up.
    await tx`update bioc_versions b set role = null, universe = null
      where (b.role is not null or b.universe is not null) and not exists (
        select 1 from jsonb_to_recordset(${tx.json(rows)}) as x(bioc_version text, role text, universe text)
        where x.bioc_version = b.bioc_version
          and x.role is not distinct from b.role and x.universe is not distinct from b.universe)`;
    await tx`insert into bioc_versions (bioc_version, r_minor, role, universe, released)
      select x.bioc_version, x.r_minor, x.role, x.universe, x.released
      from jsonb_to_recordset(${tx.json(rows)})
        as x(bioc_version text, r_minor text, role text, universe text, released date)
      on conflict (bioc_version) do update set r_minor = excluded.r_minor, role = excluded.role,
        universe = excluded.universe, released = coalesce(excluded.released, bioc_versions.released),
        updated_at = now()`;
    await markDue(tx, "all");
  });
  return biocVersions(sql);
}

export async function biocVersions(sql: Db): Promise<BiocVersion[]> {
  return (await sql`select bioc_version, r_minor, role, universe from bioc_versions
    order by string_to_array(bioc_version, '.')::int[]`) as unknown as BiocVersion[];
}

// A numbered version, or the version currently holding the role 'release' or 'devel'.
export async function biocVersion(sql: Db, versionOrRole: string): Promise<BiocVersion | undefined> {
  const [row] = await sql`select bioc_version, r_minor, role, universe from bioc_versions
    where bioc_version = ${versionOrRole} or role = ${versionOrRole}`;
  return row as BiocVersion | undefined;
}

// ---------- the read model ----------

const DESC_FIELDS = [
  "Priority", "Depends", "Imports", "LinkingTo", "Suggests", "Enhances",
  "License", "OS_type", "NeedsCompilation",
] as const;
// The fields of a tarball's DESCRIPTION the gate reads.
export function descOf(description: Record<string, string>): Desc {
  const desc: Desc = {};
  for (const k of DESC_FIELDS) if (description[k]) desc[k] = description[k];
  return desc;
}

// Every repository's: the version rule and the dependencies span them, as publish() checks them.
export async function published(sql: Db, bioc_version: string): Promise<Published> {
  const rows = await sql`select p.package, p.version, p.origin, v.description
    from publications p join package_versions v on v.src_sha256 = p.src_sha256
    where p.bioc_version = ${bioc_version} and p.superseded_at is null`;
  const out: Published = {};
  for (const r of rows) out[r.package] = { version: r.version, origin: r.origin, desc: descOf(r.description) };
  return out;
}

// Every current publication of a version, across its repositories, with what the observer
// needs beyond published(): the row to top up, its families and the binary slots it fills.
export type CurrentPub = {
  repo: string; package: string; version: string; origin: Origin; desc: Desc;
  publication_id: number; archs: string[]; slots: string[];
};

export async function currentPublications(sql: Db, bioc_version: string): Promise<CurrentPub[]> {
  const rows = await sql`select p.repo, p.package, p.version, p.origin, v.description,
      p.id::float8 as publication_id, to_jsonb(p.archs) as archs,
      coalesce((select jsonb_agg(a.os || '|' || a.r_minor || '|' || a.arch || '|' || a.distro)
        from published_artifacts a where a.publication_id = p.id), '[]') as slots
    from publications p join package_versions v on v.src_sha256 = p.src_sha256
    where p.bioc_version = ${bioc_version} and p.superseded_at is null`;
  return rows.map((r) => ({ repo: r.repo, package: r.package, version: r.version, origin: r.origin,
    desc: descOf(r.description), publication_id: r.publication_id, archs: r.archs, slots: r.slots }));
}

// Each package's newest publication's repository, in any version: the repository a record with
// no evidence of its own falls back on (a failed build's names none), before bioc. checkRows
// reads the same.
export async function newestRepos(sql: Db): Promise<Map<string, string>> {
  const rows = await sql`select distinct on (package) package, repo from publications
    order by package, published_at desc, id desc`;
  return new Map(rows.map((r) => [r.package as string, r.repo as string]));
}

// undefined when the version has no names yet, which the gate reads as "do not block on
// unknown names".
export async function knownExternal(sql: Db, bioc_version: string): Promise<Set<string> | undefined> {
  const rows = await sql`select name from known_external_deps where bioc_version = ${bioc_version}`;
  return rows.length ? new Set(rows.map((r) => r.name as string)) : undefined;
}

// What the gate goes by changed here, for one version or for all, and r-universe may show nothing new for
// hours (#230): the newest observation of the universe that builds it is to be planned again. `replan` is a new
// value each time, and planned() clears only the one observe() read before it planned, so a change made while it
// runs is planned by the next call. A version no universe builds is never planned.
const planAgain = (tx: Db, bioc_version?: string) => tx`update bioc_versions set replan = gen_random_uuid()
  where universe is not null ${bioc_version ? tx`and bioc_version = ${bioc_version}` : tx``}`;

// observe() did all that `replan`, read before it planned, asked for.
export async function planned(sql: Db, replan: string): Promise<void> {
  await sql`update bioc_versions set replan = null where replan = ${replan}`;
}

// Replaces a version's names, and has it planned again whether they changed or not. refresh() calls this daily,
// so that also bounds how long anything planAgain() was not called for can wait.
export async function setKnownExternal(sql: Sql, bioc_version: string, names: string[]): Promise<void> {
  await sql.begin(async (tx) => {
    await tx`delete from known_external_deps where bioc_version = ${bioc_version}`;
    await tx`insert into known_external_deps (bioc_version, name)
      select ${bioc_version}, n from jsonb_array_elements_text(${tx.json(names)}) as n
      on conflict do nothing`;
    await tx`update bioc_versions set names_at = now() where bioc_version = ${bioc_version}`;
    await planAgain(tx, bioc_version);
  });
}

// The biocViews term hierarchy a version's tree.json is rendered from: {parent: [children]}, or
// undefined until refresh has read one.
export async function biocViewsVocab(sql: Db, bioc_version: string): Promise<Record<string, string[]> | undefined> {
  const [row] = await sql`select edges from biocviews_vocab where bioc_version = ${bioc_version}`;
  return row?.edges as Record<string, string[]> | undefined;
}

export async function setBiocViewsVocab(sql: Db, bioc_version: string, ref: string, edges: Record<string, string[]>) {
  await sql`insert into biocviews_vocab (bioc_version, ref, edges) values (${bioc_version}, ${ref}, ${sql.json(edges)})
    on conflict (bioc_version) do update set ref = excluded.ref, edges = excluded.edges, fetched_at = now()`;
}

// One binary as repoRows lists it, from a published_artifacts row `a` and its cas_objects row `b`.
const binaryJson = (sql: Db) => sql`jsonb_build_object(
  'os', a.os, 'r_minor', a.r_minor, 'arch', a.arch, 'distro', a.distro,
  'filename', a.filename, 'sha256', a.sha256, 'md5', b.md5, 'size_bytes', b.size_bytes,
  'check', a."check", 'load_ok', (select k.ok from binary_checks k where k.sha256 = a.sha256
    order by k.checked_at desc limit 1))`;

// The versions with publications and no vocabulary. Archived releases have no publications, so no tree.json either.
export async function versionsWithoutVocab(sql: Db): Promise<string[]> {
  return (await sql`select distinct bioc_version from publications p where superseded_at is null
    and not exists (select 1 from biocviews_vocab v where v.bioc_version = p.bioc_version)`).map((r) => r.bioc_version as string);
}

// A publication's build_id as a key of its own, only where there is one: what is written about every
// other publication does not change.
const buildId = (sql: Db) => sql`jsonb_strip_nulls(jsonb_build_object('build_id', p.build_id))`;

// One query for a whole repository: the binaries are a correlated aggregate over their primary
// key, not a query per package. A slot on the version's R line that the current publication does not
// fill keeps its newest superseded publication's binary, with that one's version and DESCRIPTION: a
// platform whose build failed lags behind the source instead of going without. Current binaries come
// first, so where both would land in one directory the current one is served.
// ponytail: a platform dropped on purpose (OS_type, UnsupportedPlatforms) keeps its last binary too.
// The gate does not drop one yet; when it does, end the lag there.
async function rowsWhere(sql: Db, where: ReturnType<Db>): Promise<RepoRow[]> {
  const rows = await sql`select jsonb_build_object(
      'publication_id', p.id, 'repo', p.repo, 'package', p.package, 'version', p.version, 'origin', p.origin,
      'bioccheck', p.bioccheck, 'archs', to_jsonb(p.archs), 'published_at', p.published_at,
      'description', v.description, 'files', v.files, 'meta', v.meta,
      'git_url', v.git_url, 'git_branch', v.git_branch, 'git_commit', v.git_commit,
      'git_commit_at', v.git_commit_at,
      'source', jsonb_build_object('filename', p.package || '_' || p.version || '.tar.gz',
        'sha256', c.sha256, 'md5', c.md5, 'size_bytes', c.size_bytes),
      'binaries', coalesce((select jsonb_agg(x.bin order by x.lag, x.os, x.r_minor, x.arch, x.distro) from (
          select false as lag, a.os, a.r_minor, a.arch, a.distro, ${binaryJson(sql)} as bin
          from published_artifacts a join cas_objects b on b.sha256 = a.sha256
          where a.publication_id = p.id
          union all
          (select distinct on (a.os, a.r_minor, a.arch, a.distro) true, a.os, a.r_minor, a.arch, a.distro,
              ${binaryJson(sql)} || jsonb_build_object('version', q.version, 'description', qv.description)
            from publications q
            join published_artifacts a on a.publication_id = q.id
            join cas_objects b on b.sha256 = a.sha256
            join package_versions qv on qv.src_sha256 = q.src_sha256
            where q.bioc_version = p.bioc_version and q.package = p.package and q.superseded_at is not null
              and a.r_minor = (select r_minor from bioc_versions where bioc_version = p.bioc_version)
              and not exists (select 1 from published_artifacts c where c.publication_id = p.id
                and (c.os, c.r_minor, c.arch, c.distro) = (a.os, a.r_minor, a.arch, a.distro))
            order by a.os, a.r_minor, a.arch, a.distro, q.id desc)) x), '[]')) || ${buildId(sql)} as r
    from publications p
    join package_versions v on v.src_sha256 = p.src_sha256
    join cas_objects c on c.sha256 = p.src_sha256
    where p.superseded_at is null and ${where}
    order by p.package`;
  return rows.map((x) => x.r as RepoRow);
}

// A version's current publications, or those of one repository.
export const repoRows = (sql: Db, bioc_version: string, repo?: string) =>
  rowsWhere(sql, repo ? sql`p.bioc_version = ${bioc_version} and p.repo = ${repo}` : sql`p.bioc_version = ${bioc_version}`);

// The source tarball of a superseded publication, for src/contrib/Archive/. Null when that
// version was never published here, or is still current (it is then in src/contrib itself).
// Whatever repository it was in: a package's archive follows it when it moves.
export async function archivedSource(
  sql: Db, bioc_version: string, pkg: string, version: string,
): Promise<{ sha256: string; origin: Origin } | null> {
  const [row] = await sql`select src_sha256, origin from publications
    where bioc_version = ${bioc_version} and package = ${pkg} and version = ${version}
      and superseded_at is not null order by id desc limit 1`;
  return row ? { sha256: row.src_sha256, origin: row.origin } : null;
}

// Every superseded source of a version whose package is at home in `repo`: the repository of its
// current publication, else of its newest one. One per package and version, the newest row's,
// as archivedSource() picks it.
export type ArchivedSource = { package: string; version: string; sha256: string; origin: Origin; size_bytes: number };
export async function archivedSources(sql: Db, bioc_version: string, repo: string): Promise<ArchivedSource[]> {
  return (await sql`with home as (select distinct on (package) package, repo from publications
      where bioc_version = ${bioc_version} order by package, superseded_at is null desc, id desc)
    select distinct on (p.package, p.version) p.package, p.version, p.src_sha256 as sha256, p.origin,
      c.size_bytes::float8 as size_bytes
    from publications p join home h using (package) join cas_objects c on c.sha256 = p.src_sha256
    where p.bioc_version = ${bioc_version} and p.superseded_at is not null and h.repo = ${repo}
    order by p.package, p.version, p.id desc`) as unknown as ArchivedSource[];
}

// ---------- the repositories whose files are due ----------

// In the transaction that changes what repositories' files show, and last in it: their files are to be written.
// due.ts writes them, and nothing else does. "all": every repository of every version that is published or that a
// universe builds, whether it has files yet or not, and any that ever had. For whatever can put a package in another
// repository's checks.json, which can be another version's (checkRows()): to say which costs more than to write them,
// since what did not change is only compared. The rows are locked in one order, and nothing is locked after them, so
// two transactions that mark cannot deadlock.
export async function markDue(tx: Db, repos: [string, string][] | "all"): Promise<void> {
  const which = repos === "all"
    ? tx`select v.bioc_version, r from (select bioc_version from bioc_versions where universe is not null
          union select bioc_version from publications) v, jsonb_array_elements_text(${tx.json(REPOS)}) r
        union select bioc_version, repo from repo_writes`
    : tx`select distinct x->>0, x->>1 from jsonb_array_elements(${tx.json(repos)}) x`;
  await tx`insert into repo_writes as w (bioc_version, repo, wanted)
    select v, r, 1 from (${which}) m(v, r) order by v, r
    on conflict (bioc_version, repo) do update set wanted = w.wanted + 1`;
}

// "3.25/bioc": changed in the database, and its files not written since, or not all of them.
export async function dueRepos(sql: Db): Promise<string[]> {
  return (await sql`select bioc_version || '/' || repo as r from repo_writes where wanted > written
    order by bioc_version, repo`).map((x) => x.r as string);
}

// What a repository's last rewrite left of its pointer changes (filestore.ts), for /status.
export async function setPointersPending(sql: Db, bioc_version: string, repo: string, pending: number): Promise<void> {
  await sql`insert into pointer_sync (bioc_version, repo, pending) values (${bioc_version}, ${repo}, ${pending})
    on conflict (bioc_version, repo) do update set pending = excluded.pending, synced_at = now()`;
}

// ---------- the write path ----------

// A publication publish() would not write: the version rule failed against the locked row, or
// the source is not in the store.
export class PublishRefused extends Error {}

export type PublishInput = {
  bioc_version: string; repo: string; src_sha256: string; origin: Origin;
  bioccheck?: string | null; archs: string[]; binaries?: BinaryIn[];
  build_id?: string | null;   // the pushed build it comes from (build_runs)
  // Its package_versions row, written in the same transaction, so that a publication that does not happen
  // leaves nothing said about its source. Without it the row must be there.
  source?: PackageVersionIn;
};

// Every binary is stored here, so this is where its slot gets its one spelling: a caller's
// "4.6.1"/"aarch64" and another's "4.6"/"arm64" must collide on the primary key, or the second
// would be served in place of the first.
async function insertBinaries(sql: Db, publication_id: number, binaries: BinaryIn[]): Promise<number> {
  if (!binaries.length) return 0;
  binaries = binaries.map((b) => ({ ...b, r_minor: rMinor(b.r_minor ?? ""), arch: normArch(b.arch ?? "") }));
  const added = await sql`insert into published_artifacts
      (publication_id, os, r_minor, arch, distro, filename, sha256, "check", built_at, build_url)
    select ${publication_id}, x.os, coalesce(x.r_minor, ''), coalesce(x.arch, ''), coalesce(x.distro, ''),
      x.filename, x.sha256, x."check", x.built_at, x.build_url
    from jsonb_to_recordset(${sql.json(binaries)})
      as x(os text, r_minor text, arch text, distro text, filename text, sha256 text, "check" text,
        built_at timestamptz, build_url text)
    on conflict do nothing returning 1`;
  return added.length;
}

// The version's next revision, as a statement to run inside the transaction that changes a
// publication. The upsert holds the version_revisions row lock until commit, so two changes to
// one version commit in revision order: a reader that sees revision N sees everything up to N,
// and a rolled-back change leaves no gap.
const bump = (tx: Db, bioc_version: string) =>
  tx`insert into version_revisions (bioc_version, revision) values (${bioc_version}, 1)
    on conflict (bioc_version) do update set revision = version_revisions.revision + 1
    returning revision`;

// ADR 0017: releases up to 3.22 are a closed archive, and it never grows. Their metadata is in
// archive_packages (archive.ts), never in publications.
export const isArchived = (bioc_version: string) => !verGt(bioc_version, "3.22");

// Which builder a package is assigned to, for a transaction that is about to publish or change it, which
// then holds off syncAssignments() until it commits. So once a new list is in the table, a Worker of
// before it, still running, can publish nothing against it.
const ASSIGNMENTS_LOCK = 7203116;
async function assignee(tx: Db, bioc_version: string, pkg: string): Promise<string | undefined> {
  await tx`select pg_advisory_xact_lock_shared(${ASSIGNMENTS_LOCK})`;
  return (await tx`select builder from assignments where bioc_version = ${bioc_version} and package = ${pkg}`)[0]?.builder;
}

// ASSIGNMENTS (record.ts) into the table that publish() and addBinaries() check. When that changes it, the
// newest observation of each universe is to be planned again: r-universe's build of a package given back
// to it may have been in it for days. The cron calls this once, first, and nothing else does: an older
// Worker's tick that is still running must not put its own list back. True: the list changed.
export async function syncAssignments(sql: Sql, list = ASSIGNMENTS): Promise<boolean> {
  return sql.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(${ASSIGNMENTS_LOCK})`;
    const want = tx`jsonb_to_recordset(${tx.json(list)}) as w(bioc_version text, package text, builder text)`;
    const gone = await tx`delete from assignments a where not exists (select 1 from ${want}
      where (w.bioc_version, w.package, w.builder) = (a.bioc_version, a.package, a.builder)) returning 1`;
    const added = await tx`insert into assignments (bioc_version, package, builder)
      select w.bioc_version, w.package, w.builder from ${want} on conflict do nothing returning 1`;
    if (!gone.length && !added.length) return false;
    await planAgain(tx);
    return true;
  }) as Promise<boolean>;
}

// THE write path. Package and version are those of the source tarball, so a publication can
// never name bytes of another package. In one transaction, serialized per (bioc_version,
// package) by an advisory lock so that a first publication is serialized too: re-check the
// version rule against the current row, supersede it, insert the new row, stamped with the
// version's next revision, and its binaries. A package assigned to a builder is published by that builder
// alone, and a pushed build only of a package assigned to its builder. The repository is an attribute (#259): the same
// bytes under another one move the current row, and a new version supersedes the row wherever
// it was. A no-op or a refusal leaves the revision alone. A new publication that is not observe()'s
// has the version planned again, for the r-universe builds that wait for it.
export async function publish(sql: Sql, p: PublishInput): Promise<{
  changed: boolean; publication_id: number; superseded?: number;
}> {
  if (isArchived(p.bioc_version)) throw new PublishRefused(`${p.bioc_version} is an archived release`);
  return sql.begin(async (tx) => {
    if (p.source) await putPackageVersion(tx, p.source);
    const [pv] = await tx`select package, version from package_versions where src_sha256 = ${p.src_sha256}`;
    if (!pv) throw new PublishRefused(`source ${p.src_sha256} is not in the store`);
    // gate()'s version-parse rule: a version verGt() cannot order would block every later one.
    if (!R_VER.test(pv.version)) throw new PublishRefused(`version-parse: ${pv.version}`);
    const producer = await assignee(tx, p.bioc_version, pv.package);
    if (producer ? producer !== p.origin : p.build_id)
      throw new PublishRefused(`assignment: ${pv.package} is ${producer ? `assigned to ${producer}` : "not assigned to a builder"}`);
    await tx`select pg_advisory_xact_lock(hashtextextended(
      ${p.bioc_version} || '/' || ${pv.package}, 7203114))`;
    // Locked before bump() takes the revision, the order addBinaries() takes them in: the other
    // order deadlocks a move against a top-up of the same row.
    const [cur] = await tx`select id::float8 as id, repo, version, src_sha256, origin from publications
      where bioc_version = ${p.bioc_version} and package = ${pv.package} and superseded_at is null
      for update`;
    if (cur && cur.version === pv.version && cur.src_sha256 === p.src_sha256 && cur.origin === p.origin) {
      if (cur.repo === p.repo) return { changed: false, publication_id: cur.id };
      await tx`with r as (${bump(tx, p.bioc_version)})
        update publications set repo = ${p.repo}, revision = r.revision from r where id = ${cur.id}`;
      await markDue(tx, "all");
      return { changed: true, publication_id: cur.id };
    }
    // The same rule gate() applied. r-universe's build replaces a seed at its own version; a seed does not,
    // nor does a pushed build: a builder of ours takes a package over with a new version, whatever is there.
    const vg = versionGate(pv.version, cur as { version: string; origin: Origin } | undefined,
      p.origin !== "bioconductor" && !p.build_id);
    if (!vg.ok) throw new PublishRefused(`version-gate: ${vg.detail}`);
    if (cur) await tx`update publications set superseded_at = now() where id = ${cur.id}`;
    const [row] = await tx`with r as (${bump(tx, p.bioc_version)})
      insert into publications
      (bioc_version, repo, package, version, src_sha256, origin, build_id, bioccheck, archs, revision)
      select ${p.bioc_version}, ${p.repo}, ${pv.package}, ${pv.version}, ${p.src_sha256}, ${p.origin},
        ${p.build_id ?? null}, ${p.bioccheck ?? null}, array(select f from unnest(array['linux', 'win', 'mac']) with ordinality as g(f, i)
          where ${tx.json(p.archs)}::jsonb ? f order by i), r.revision
      from r
      returning id::float8 as id`;
    await insertBinaries(tx, row.id, p.binaries ?? []);
    // Only observe() publishes r-universe's builds, and its plan has their dependents in it already.
    if (p.origin !== "r-universe") await planAgain(tx, p.bioc_version);
    // It takes the package out of the checks.json where its jobs or its gate decisions had it, and in any version it
    // can be where one of its failed builds is listed from now on (checkRows()).
    await markDue(tx, "all");
    return cur ? { changed: true, publication_id: row.id, superseded: cur.id }
      : { changed: true, publication_id: row.id };
  }) as never;
}

// Additive top-up of a current publication: binaries only for slots it lacks (a filled slot is
// never replaced), archs widened, in gate-family order, and the repository set when `repo` is
// given (a new classification of the same version). null when the publication is not current
// (the row lock waits out a concurrent publish(), and then sees it superseded), or when its package
// is assigned to another builder now. A binary added, an arch widened or a move takes the version's next revision.
export async function addBinaries(
  sql: Sql, publication_id: number, binaries: BinaryIn[], archs: string[], repo?: string,
): Promise<{ added: number; archs: string[] } | null> {
  return sql.begin(async (tx) => {
    const [p] = await tx`select bioc_version, package, origin from publications where id = ${publication_id}`;
    const producer = p && await assignee(tx, p.bioc_version, p.package);
    if (!p || (producer && producer !== p.origin)) return null;
    const [old] = await tx`select to_jsonb(archs) as archs, repo from publications
      where id = ${publication_id} and superseded_at is null for update`;
    if (!old) return null;
    const [row] = await tx`update publications set repo = ${repo ?? old.repo}, archs = array(
        select f from unnest(array['linux', 'win', 'mac']) with ordinality as g(f, i)
        where f = any(archs) or ${tx.json(archs)}::jsonb ? f order by i)
      where id = ${publication_id}
      returning to_jsonb(archs) as archs, bioc_version, repo`;
    const added = await insertBinaries(tx, publication_id, binaries);
    if (added || row.repo !== old.repo || JSON.stringify(row.archs) !== JSON.stringify(old.archs)) {
      const [r] = await bump(tx, row.bioc_version);
      await tx`update publications set revision = ${r.revision} where id = ${publication_id}`;
      await markDue(tx, row.repo === old.repo ? [[row.bioc_version, row.repo]] : "all");
    }
    return { added, archs: row.archs };
  }) as never;
}

// The current publications of a version whose revision is above `since`, and the version's
// revision (0 before its first publication), read in one statement so both come from one
// snapshot. Resuming from the returned revision misses nothing: changes commit in revision order
// (bump()). Version-wide, not per repository: a move is a row whose repo changed, which a reader
// filtering by repository would never see leave.
// ponytail: only current rows, because nothing withdraws a publication yet. A withdrawal path
// must stamp the withdrawn row with a superseded_revision and return it here as a tombstone.
export async function changedSince(sql: Db, bioc_version: string, since: number): Promise<{
  revision: number; packages: { package: string; repo: string; version: string; revision: number }[];
}> {
  const [row] = await sql`select
      coalesce((select revision from version_revisions where bioc_version = ${bioc_version}), 0)::float8 as revision,
      coalesce((select jsonb_agg(jsonb_build_object('package', package, 'repo', repo, 'version', version, 'revision', revision)
          order by revision, package)
        from publications where bioc_version = ${bioc_version} and superseded_at is null
          and revision > ${since}), '[]') as packages`;
  return { revision: row.revision, packages: row.packages };
}

export type DecisionRow = {
  bioc_version: string; repo: string; package: string; version: string; origin: Origin;
  propagate: boolean; archs: string[]; reasons: { rule: string; ok: boolean; detail?: string }[];
};

// A decision is stored only when it differs from the latest one for the same package version,
// so the table is a history of changes. One statement for a whole wave. Returns how many it
// stored. A package version given twice keeps its last decision, and the lock makes concurrent
// calls take turns: each would otherwise miss the other's uncommitted rows and store its own.
export async function recordDecisions(sql: Sql, rows: DecisionRow[]): Promise<number> {
  rows = [...new Map(rows.map((r) => [`${r.bioc_version}\0${r.package}\0${r.version}`, r])).values()];
  if (!rows.length) return 0;
  return sql.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(7203115)`;
    const stored = await tx`insert into gate_decisions
      (bioc_version, repo, package, version, origin, propagate, archs, reasons)
    select x.bioc_version, x.repo, x.package, x.version, x.origin, x.propagate,
      array(select jsonb_array_elements_text(x.archs)), x.reasons
    from jsonb_to_recordset(${tx.json(rows as never)}) as x(bioc_version text, repo text, package text,
      version text, origin text, propagate boolean, archs jsonb, reasons jsonb)
    where not exists (
      select 1 from (
        select d.repo, d.propagate, d.archs, d.reasons from gate_decisions d
        where d.bioc_version = x.bioc_version and d.package = x.package and d.version = x.version
        order by d.decided_at desc, d.id desc limit 1) l
      where l.repo = x.repo and l.propagate = x.propagate and to_jsonb(l.archs) = x.archs and l.reasons = x.reasons)
    returning 1`;
    // checks.json has a package's latest decision, which can also say which repository's file the package is in.
    if (stored.length) await markDue(tx, "all");
    return stored.length;
  }) as never;
}

// ---------- Linux binary load checks (ADR 0018) ----------

// The compiled Linux binaries of a version's current publications still to be load-checked in
// `image`: one R minor, arch (CRAN's spelling) and distro, a DESCRIPTION captured (the Worker
// serves nothing else), r-universe's check not failed, and no row for that image yet. By package
// name; the caller orders them by dependency.
// ponytail: one distro, the one r-universe and bioconductor_docker build on; a query parameter
// when there is a second.
export const CHECK_DISTRO = "resolute";
// described() of dcf.ts, in SQL: the files of a package without a captured DESCRIPTION are not served.
export const hasDescription = (sql: Db, description: ReturnType<Db>) => sql`exists (select 1 from jsonb_each_text(${description}) e
  where e.key not in ('Package', 'Version') and e.value ~ '[^[:space:]]')`;
export type PendingBinary = { package: string; version: string; repo: string; sha256: string; filename: string; desc: Desc };
export async function pendingBinaryChecks(sql: Db, q: {
  bioc_version: string; r_minor: string; arch: string; distro: string; image: string;
}): Promise<PendingBinary[]> {
  const rows = await sql`select p.package, p.version, p.repo, a.sha256, a.filename,
      jsonb_strip_nulls(jsonb_build_object('Depends', v.description->>'Depends', 'Imports', v.description->>'Imports',
        'LinkingTo', v.description->>'LinkingTo')) as "desc"
    from publications p
    join package_versions v on v.src_sha256 = p.src_sha256
    join published_artifacts a on a.publication_id = p.id
    where p.bioc_version = ${q.bioc_version} and p.superseded_at is null
      and a.os = 'linux' and a.r_minor = ${q.r_minor} and a.arch = ${q.arch} and a.distro = ${q.distro}
      and coalesce(v.description->>'NeedsCompilation', '') <> 'no'
      and coalesce(a."check", '') not in (select jsonb_array_elements_text(${sql.json([...GATE_BAD])}))
      and ${hasDescription(sql, sql`v.description`)}
      and not exists (select 1 from binary_checks k where k.sha256 = a.sha256 and k.image = ${q.image})
    order by p.package`;
  return rows as unknown as PendingBinary[];
}

// An image named by its digest, as the checker reports it: bioconductor/bioconductor_docker@sha256:….
export const IMAGE_BY_DIGEST = /^[a-z0-9][a-z0-9._\/-]*@sha256:[0-9a-f]{64}$/;

export type BinaryCheck = { sha256: string; ok: boolean; detail: string | null };

// Upserts one image's load checks and returns the (version, repository) pairs whose current
// publications hold those binaries, whose files are then due. Throws UnknownBinaries,
// writing nothing, when a sha256 is not a published Linux binary.
export class UnknownBinaries extends Error {}
export async function recordBinaryChecks(sql: Sql, image: string, image_tag: string | null, arch: string,
  results: BinaryCheck[]): Promise<[string, string][]> {
  return sql.begin(async (tx) => {
    const shas = tx.json(results.map((r) => r.sha256));
    const [{ unknown }] = await tx`select coalesce(jsonb_agg(s), '[]') as unknown
      from jsonb_array_elements_text(${shas}) as s
      where not exists (select 1 from published_artifacts a where a.sha256 = s and a.os = 'linux')`;
    if (unknown.length) throw new UnknownBinaries(`not a published Linux binary: ${unknown.join(", ")}`);
    await tx`insert into binary_checks (sha256, image, image_tag, arch, ok, detail)
      select x.sha256, ${image}, ${image_tag}, ${arch}, x.ok, x.detail
      from jsonb_to_recordset(${tx.json(results)}) as x(sha256 text, ok boolean, detail text)
      on conflict (sha256, image) do update set image_tag = excluded.image_tag, arch = excluded.arch,
        ok = excluded.ok, detail = excluded.detail, checked_at = now()`;
    const touched = await tx`select distinct p.bioc_version, p.repo from publications p
      join published_artifacts a on a.publication_id = p.id
      where p.superseded_at is null and a.sha256 in (select jsonb_array_elements_text(${shas}))
      order by 1, 2`;
    const repos = touched.map((t): [string, string] => [t.bioc_version, t.repo]);
    await markDue(tx, repos);
    return repos;
  }) as never;
}

// ---------- documents ----------

// One package of a version, whatever its repository; `repo` is the current row's, else the one
// its checks.json entry is under.
export async function packageDoc(sql: Db, bioc_version: string, pkg: string) {
  const key = sql`bioc_version = ${bioc_version} and package = ${pkg}`;
  const [current] = await rowsWhere(sql, sql`p.bioc_version = ${bioc_version} and p.package = ${pkg}`);
  const [{ history }] = await sql`select coalesce(jsonb_agg(jsonb_build_object(
      'repo', repo, 'version', version, 'origin', origin, 'src_sha256', src_sha256,
      'published_at', published_at, 'superseded_at', superseded_at) || ${buildId(sql)}
      order by published_at desc, id desc), '[]') as history
    from publications p where ${key}`;
  // Its checks.json entry: why a gated or built but never published package is not served.
  const [checks] = await checkRows(sql, bioc_version, null, pkg);
  if (!current && !history.length && !checks) return null;
  // ponytail: the latest 20 decisions across versions; page it if a package page needs more.
  const [{ decisions }] = await sql`select coalesce(jsonb_agg(jsonb_build_object(
      'repo', repo, 'version', version, 'origin', origin, 'propagate', propagate, 'archs', to_jsonb(archs),
      'reasons', reasons, 'decided_at', decided_at) order by decided_at desc, id desc), '[]') as decisions
    from (select * from gate_decisions where ${key} order by decided_at desc, id desc limit 20) d`;
  const repo = current?.repo ?? checks?.repo ?? history[0]?.repo;
  const rendered = current ? [...await renderedOf(sql, current.source.sha256)] : [];
  return { bioc_version, repo, package: pkg, current: current ?? null, history, decisions, checks: checks ?? null, rendered };
}

export async function casDoc(sql: Db, sha256: string) {
  const [object] = await sql`select jsonb_build_object('sha256', sha256, 'md5', md5,
      'size_bytes', size_bytes, 'source_url', source_url, 'created_at', created_at) as o
    from cas_objects where sha256 = ${sha256}`;
  if (!object) return null;
  const [{ publications }] = await sql`select coalesce(jsonb_agg(jsonb_build_object(
      'bioc_version', p.bioc_version, 'repo', p.repo, 'package', p.package, 'version', p.version,
      'origin', p.origin, 'as', x.as_, 'filename', x.filename,
      'published_at', p.published_at, 'superseded_at', p.superseded_at)
      order by p.published_at desc, p.id), '[]') as publications
    from (select id, 'source' as as_, package || '_' || version || '.tar.gz' as filename
            from publications where src_sha256 = ${sha256}
          union all
          select publication_id, os, filename from published_artifacts where sha256 = ${sha256}) x
    join publications p on p.id = x.id`;
  return { ...object.o, publications };
}

// ---------- the build record, read ----------

// The git branch a universe's builds of a version come from: r-universe's bioc universe builds
// devel, bioc-release a RELEASE_x_y branch. Readers see branches, never universes.
export const branchOf = (universe: string, bioc_version: string | null) =>
  universe === "bioc" ? "devel" : bioc_version ? `RELEASE_${bioc_version.replace(".", "_")}` : null;

export type CheckJob = {
  config: string; version: string | null; r: string | null; check: string | null;
  time_s: number | null; job: number | null; commit: string | null;
};
export type CheckRow = {
  package: string; repo: string;
  published: { version: string; origin: Origin; published_at: string; build_id?: string } | null;
  gate: { version: string; propagate: boolean; archs: string[]; reasons: DecisionRow["reasons"]; decided_at: string } | null;
  jobs: CheckJob[];   // r-universe's, whoever built what is published
  // The build a pushed publication came from, and what its own jobs said; absent for any other.
  pushed?: { build_id: string; builder: string; jobs: Omit<CheckJob, "time_s">[] };
  failure: { version: string | null; commit: string | null; job: number; config: string | null; check: string | null } | null;
};

// Every package a repository publishes, has gated, has jobs for or has a failed build of (one
// whose source build failed has no tarball, so it is never gated), with what users get, the
// latest gate decision, the newest observation's job verdicts for this version and a newer
// commit's failed build while r-universe still shows it. A failed build is this version's only
// when its own log said so (capture.ts), never by the record's older source (#316). One query
// per repository (every repository with null), or per package with `pkg`. A package is in one
// repository: its current publication's, else its latest gate decision's, else its jobs', else
// (a failed build alone) the repository its universe's jobs are classified under, else its newest
// publication's in any version (as newestRepos), else bioc.
export async function checkRows(sql: Db, bioc_version: string, repo: string | null, pkg?: string): Promise<CheckRow[]> {
  const one = pkg ? sql`and package = ${pkg}` : sql``;
  const rows = await sql`with seen as (select max(o.obs_ts) as ts from observations o
      join bioc_versions b on b.universe = o.universe
      where b.bioc_version = ${bioc_version} and o.recorded_at is not null),
    pkgs as (
      select * from (select distinct on (package) package, repo from (
        select package, repo, 1 as o from publications where bioc_version = ${bioc_version} and superseded_at is null ${one}
        union all select * from (select distinct on (package) package, repo, 2 from gate_decisions
          where bioc_version = ${bioc_version} ${one} order by package, decided_at desc, id desc) d
        union all select package, repo, 3 from jobs where bioc_version = ${bioc_version} and repo is not null ${one}
        union all select f.package, coalesce((select j.repo from jobs j where j.universe = f.universe
            and j.package = f.package and j.repo is not null order by j.config limit 1),
            (select p.repo from publications p where p.package = f.package
              order by p.published_at desc, p.id desc limit 1), 'bioc'), 4
          from job_runs f, seen where f.builder = 'r-universe' and f.failure and f.bioc_version = ${bioc_version}
            and f.last_obs_ts = seen.ts and f.package is not null ${one}
      ) x order by package, o) y ${repo ? sql`where repo = ${repo}` : sql``})
    select jsonb_build_object('package', k.package, 'repo', k.repo,
      'published', (select jsonb_build_object('version', p.version, 'origin', p.origin, 'published_at', p.published_at)
          || ${buildId(sql)}
        from publications p where p.bioc_version = ${bioc_version} and p.package = k.package
          and p.superseded_at is null),
      'gate', (select jsonb_build_object('version', d.version, 'propagate', d.propagate, 'archs', to_jsonb(d.archs),
          'reasons', d.reasons, 'decided_at', d.decided_at)
        from gate_decisions d where d.bioc_version = ${bioc_version} and d.package = k.package
        order by d.decided_at desc, d.id desc limit 1),
      'jobs', (select coalesce(jsonb_agg(jsonb_build_object('config', j.config, 'version', j.version, 'r', j.r,
          'check', j."check", 'time_s', j.time_s, 'job', j.job, 'commit', r.commit) order by j.config), '[]')
        from jobs j left join job_runs r on r.builder = 'r-universe' and r.universe = j.universe and r.job = j.job
        where j.bioc_version = ${bioc_version} and j.package = k.package),
      'failure', (select jsonb_build_object('version', f.version, 'commit', f.commit, 'job', f.job, 'config', f.config,
          'check', f."check")
        from job_runs f, seen where f.builder = 'r-universe' and f.failure and f.bioc_version = ${bioc_version} and f.package = k.package
          and f.last_obs_ts = seen.ts
        order by f.first_obs_ts desc, f.job desc limit 1))
      || coalesce((select jsonb_build_object('pushed', jsonb_build_object('build_id', p.build_id, 'builder', b.builder,
          'jobs', (select coalesce(jsonb_agg(jsonb_build_object('config', j->'config', 'version', p.version, 'r', j->'r_version',
              'check', j->'verdict', 'job', j->'job_id', 'commit', b.record->'source'->'commit') order by j->>'config'), '[]')
            from jsonb_array_elements(b.record->'jobs') j where j->>'config' is not null)))
        from publications p join build_runs b on b.run_id = split_part(p.build_id, '-', 1)::bigint
          and b.run_attempt = split_part(p.build_id, '-', 2)::int and b.builder = p.origin
        where p.bioc_version = ${bioc_version} and p.package = k.package and p.superseded_at is null), '{}') as r
    from pkgs k order by k.package`;
  return rows.map((x) => x.r as CheckRow);
}

// One build job: its row, the other configs' newest jobs for the same package version, the
// newest passing job of the same config before it, both of the same builder, and what has been captured.
// Null when unknown. Newest is by when the registry first saw a job, but for a pushed build's by when it
// finished: a later attempt pushes the job again under another id (push.ts), and that is not a job before it.
// A job id is one builder's; were another's record to claim it, r-universe's own stands.
// Job ids are bigint; GitHub's are far below 2^53, so they are read as numbers.
// `raw` is where the job's evidence is served, whether or not any is stored: capture_queue tells how a capture
// went, not which bytes the bucket holds (a log captured again is pending while its first copy is there).
export async function jobDoc(sql: Db, job: number) {
  const [run] = await sql`select builder, universe, job::float8 as job, package, version, src_sha256, config, r, "check",
      time_s, artifact, bioc_version, commit, failure, built_at, expires_at, first_obs_ts, last_obs_ts, build_id
    from job_runs where job = ${job} order by builder <> 'r-universe', builder, universe limit 1`;
  if (!run) return null;
  const same = sql`builder = ${run.builder} and universe = ${run.universe} and package = ${run.package}`;
  const at = run.build_id ? sql`coalesce(built_at, first_obs_ts)` : sql`first_obs_ts`;
  const before = run.build_id ? sql`${at} < ${run.built_at ?? run.first_obs_ts}` : sql`${at} <= ${run.first_obs_ts}`;
  const siblings = await sql`select distinct on (config) config, "check", r, time_s, job::float8 as job, failure
    from job_runs where ${same} and version is not distinct from ${run.version}
      and bioc_version is not distinct from ${run.bioc_version} and config is not null
    order by config, ${at} desc, job desc`;
  const [last_pass] = await sql`select job::float8 as job, version, commit, "check", r, built_at from job_runs
    where ${same} and config = ${run.config} and job <> ${run.job} and ${before}
      and "check" in ('OK', 'NOTE', 'WARNING')
    order by ${at} desc, job desc limit 1`;
  const captured = Object.fromEntries((await sql`select kind, status from capture_queue
    where builder = ${run.builder} and universe = ${run.universe} and job = ${run.job}`).map((c) => [c.kind, c.status]));
  const { universe, build_id, ...rest } = run;
  // A pushed build's branch is its record's; r-universe's jobs have no build_id.
  const [pushed] = build_id ? await sql`select coalesce(record->'source'->>'branch', record->>'bioc_branch') as branch from build_runs
    where builder = ${run.builder} and run_id || '-' || run_attempt = ${build_id} and run_id = split_part(${build_id}, '-', 1)::bigint` : [];
  return {
    ...rest, ...(build_id ? { build_id } : {}), branch: build_id ? pushed?.branch ?? null : branchOf(universe, run.bioc_version),
    captured: { log: captured.log ?? null, check: captured.check ?? null },
    raw: { log: `${RAW_URL}/logs/${run.job}`, check: `${RAW_URL}/checks/${run.job}`, build: `${RAW_URL}/builds/${run.job}` },
    siblings: [...siblings], last_pass: last_pass ?? null,
  };
}

// ---------- observations ----------

export type JobRow = {
  package: string; repo: string; config: string; bioc_version: string | null; version: string | null;
  r: string | null; check: string | null; time_s: number | null; job: number | null; artifact: string | null;
};

// One build job as job_runs keeps it (without builder, universe and the obs_ts bounds).
export type JobRun = {
  job: number; package: string | null; version: string | null; src_sha256: string | null; config: string | null;
  r: string | null; check: string | null; time_s: number | null; artifact: string | null; bioc_version: string | null;
  commit: string | null; failure: boolean; built_at: string | null; expires_at: string | null;
};

export type Observation = {
  digest: string; r2_key: string; obs_ts: Date; processed_at: Date | null; recorded_at: Date | null;
  waiting_at: Date | null;   // when the plan its waiting builds were recorded from began (waiting.ts)
  read_at: Date;
  replan: string | null;   // set: to be planned again, processed or not (planAgain())
};

// The universe's newest observation, as poll() archived it.
export async function latestObservation(sql: Db, universe: string): Promise<Observation | undefined> {
  const [row] = await sql`select digest, r2_key, obs_ts, processed_at, recorded_at, waiting_at, clock_timestamp() as read_at,
      (select replan from bioc_versions v where v.universe = o.universe) as replan
    from observations o where universe = ${universe} order by obs_ts desc, seen_at desc limit 1`;
  return row as Observation | undefined;
}

// Observations after `since`, oldest first: `limit` of them, and any more with the last one's obs_ts, so that
// going on from that obs_ts skips none of them. A snapshot seen again is one row, at its newest obs_ts and key.
// Not a change feed: poll() takes obs_ts before it stores the snapshot, so a row can appear behind a newer one.
export async function observationsSince(sql: Db, o: { universe?: string; since: Date; limit: number }) {
  const rows = await sql`select universe, obs_ts, digest, r2_key from observations
    where obs_ts > ${o.since} ${o.universe ? sql`and universe = ${o.universe}` : sql``}
    order by obs_ts fetch first ${o.limit} rows with ties`;
  return rows.map(({ r2_key, ...r }) => ({ ...r, url: `${RAW_URL}/${r2_key}` })) as
    { universe: string; obs_ts: Date; digest: string; url: string }[];
}

export async function isObservation(sql: Db, universe: string, r2_key: string): Promise<boolean> {
  return (await sql`select 1 from observations where universe = ${universe} and r2_key = ${r2_key} limit 1`).length > 0;
}

// An observation's jobs, once (recorded_at is the marker), in one transaction: that universe's
// jobs replaced by its verdicts, with rows of packages it no longer holds deleted; every job
// new to job_runs inserted, the rest only moving last_obs_ts; and a log capture queued for each
// new job, a check capture for each new job with an artifact. The one exception: a job recorded
// as a build's before its failure record was read (#316) becomes the failure, with the failure's
// version and commit and its Bioconductor version unknown, and its log is captured again (from
// the bucket, when it is there) for the drain to read that version from. false: already recorded.
export async function recordObservation(sql: Sql, o: {
  universe: string; digest: string; obs_ts: Date | string;
}, jobs: JobRow[], runs: JobRun[]): Promise<boolean> {
  return sql.begin(async (tx) => {
    const [mine] = await tx`update observations set recorded_at = now()
      where universe = ${o.universe} and digest = ${o.digest} and recorded_at is null returning 1`;
    if (!mine) return false;
    await tx`with x as (
        select * from jsonb_to_recordset(${tx.json(jobs as never)}) as x(package text, repo text, config text,
          bioc_version text, version text, r text, "check" text, time_s integer, job bigint, artifact text)),
      gone as (delete from jobs j where j.universe = ${o.universe}
        and not exists (select 1 from x where x.package = j.package and x.config = j.config))
      insert into jobs (universe, package, repo, config, bioc_version, version, r, "check", time_s, job, artifact, obs_ts)
      select ${o.universe}, package, repo, config, bioc_version, version, r, "check", time_s, job, artifact, ${o.obs_ts}
      from x
      on conflict (universe, package, config) do update set repo = excluded.repo, bioc_version = excluded.bioc_version,
        version = excluded.version, r = excluded.r, "check" = excluded."check", time_s = excluded.time_s,
        job = excluded.job, artifact = excluded.artifact, obs_ts = excluded.obs_ts`;
    await tx`with x as (
        select * from jsonb_to_recordset(${tx.json(runs as never)}) as x(job bigint, version text, commit text, failure boolean)),
      became as (update job_runs r set failure = true, version = x.version, commit = x.commit, src_sha256 = null,
          bioc_version = null, built_at = null, expires_at = null
        from x where x.failure and not r.failure and r.builder = 'r-universe' and r.universe = ${o.universe} and r.job = x.job
        returning r.builder, r.universe, r.job)
      update capture_queue q set status = 'pending', next_attempt_at = now(), done_at = null, lease = null
      from became b where (q.builder, q.universe, q.job) = (b.builder, b.universe, b.job) and q.kind = 'log'
        and q.status = 'done'`;
    // xmax = 0 only on a row this statement inserted, not on one the conflict updated.
    await tx`with x as (
        select * from jsonb_to_recordset(${tx.json(runs as never)}) as x(job bigint, package text, version text,
          src_sha256 text, config text, r text, "check" text, time_s integer, artifact text, bioc_version text,
          commit text, failure boolean, built_at timestamptz, expires_at timestamptz)),
      runs as (insert into job_runs (universe, job, package, version, src_sha256, config, r, "check", time_s,
          artifact, bioc_version, commit, failure, built_at, expires_at, first_obs_ts, last_obs_ts)
        select ${o.universe}, job, package, version, src_sha256, config, r, "check", time_s, artifact, bioc_version,
          commit, coalesce(failure, false), built_at, expires_at, ${o.obs_ts}, ${o.obs_ts} from x
        on conflict (builder, universe, job) do update set last_obs_ts = greatest(job_runs.last_obs_ts, excluded.last_obs_ts)
        returning builder, universe, job, artifact, expires_at, xmax = 0 as fresh)
      insert into capture_queue (builder, universe, job, kind, artifact, expires_at)
      select builder, universe, job, 'log', null, expires_at from runs where fresh
      union all
      select builder, universe, job, 'check', artifact, expires_at from runs where fresh and artifact is not null
      on conflict do nothing`;
    await markDue(tx, "all");
    return true;
  }) as Promise<boolean>;
}

// Planned again, it keeps the time it was first processed.
export async function markProcessed(sql: Db, universe: string, digest: string): Promise<void> {
  await sql`update observations set processed_at = now()
    where universe = ${universe} and digest = ${digest} and processed_at is null`;
}

// Counts for a human driving a backfill.
export async function status(sql: Db) {
  const publications = await sql`select bioc_version, repo, origin, count(*)::int as current
    from publications where superseded_at is null group by 1, 2, 3 order by 1, 2, 3`;
  const [cas] = await sql`select count(*)::int as objects, coalesce(sum(size_bytes), 0)::float8 as bytes
    from cas_objects`;
  const observations = await sql`select distinct on (universe) universe, digest, obs_ts, seen_at, processed_at
    from observations order by universe, obs_ts desc, seen_at desc`;
  return { publications: [...publications], cas, observations: [...observations] };
}

// GET /status (#265): counts and timestamps only, one query per group. The cron computes this
// once per tick into status.json, so no request runs these aggregates.
// The capture queue is what is copied from GitHub: a pushed build's outputs are stored, never queued.
// ponytail: the capture group is one scan of capture_queue per tick; if that table outgrows it,
// keep the counts in cron_state from the drain instead.
export async function statusSnapshot(sql: Db) {
  // `intake` left the cron with the pull (ADR 0021); its last row stays. Named, not aged out: a step
  // that stops running must stay visible here.
  const cron = await sql`select step, at, ok, code, counts from cron_state where step <> 'intake' order by step`;
  const queue = await sql`select kind, status, count(*)::int as count,
      count(*) filter (where done_at > now() - interval '24 hours')::int as last_24h,
      count(*) filter (where done_at > now() - interval '7 days')::int as last_7d,
      min(expires_at) filter (where status = 'pending') as oldest_expires_at
    from capture_queue where builder = 'r-universe' group by 1, 2 order by 1, 2`;
  const observations = await sql`select distinct on (universe) universe, obs_ts, processed_at
    from observations order by universe, obs_ts desc, seen_at desc`;
  // A package is blocked when its latest decision in the version does not propagate; it counts
  // under each rule that failed.
  const coverage = await sql`with v as (select bioc_version, role from bioc_versions where role is not null),
      latest as (select distinct on (d.bioc_version, d.package) d.bioc_version, d.propagate, d.reasons
        from gate_decisions d join v using (bioc_version)
        order by d.bioc_version, d.package, d.decided_at desc, d.id desc)
    select v.role, v.bioc_version,
      (select coalesce(jsonb_object_agg(repo, n), '{}') from (select repo, count(*)::int as n from publications p
        where p.bioc_version = v.bioc_version and p.superseded_at is null group by repo) x) as publications,
      (select count(*)::int from latest l where l.bioc_version = v.bioc_version and not l.propagate) as blocked,
      (select coalesce(jsonb_object_agg(rule, n), '{}') from (select r->>'rule' as rule, count(*)::int as n
        from latest l, jsonb_array_elements(l.reasons) r
        where l.bioc_version = v.bioc_version and not l.propagate and not (r->>'ok')::boolean group by 1) x) as blocked_by_rule
    from v order by v.role desc`;
  // Copies from bioconductor.org still current (#322): the import is deleted when these reach zero
  // in the live releases.
  const origin_bioconductor = await sql`select bioc_version, repo, count(*)::int as publications
    from publications where superseded_at is null and origin = 'bioconductor' group by 1, 2 order by 1, 2`;
  // Every repository that has ever published, with its pointer changes left undone as of its last
  // rewrite; null when it has not been rewritten since pointers existed.
  const pointers = await sql`select r.bioc_version, r.repo, s.pending, s.synced_at
    from (select distinct bioc_version, repo from publications) r left join pointer_sync s using (bioc_version, repo)
    order by string_to_array(r.bioc_version, '.')::int[], r.repo`;
  // Failed builds in each universe's newest recorded observation whose Bioconductor version is
  // still unknown: their log is not captured yet, is gone, or does not establish it (capture.ts).
  // No checks.json lists them.
  const unresolved_failures = await sql`select o.universe, count(f.job)::int as count
    from (select universe, max(obs_ts) as ts from observations where recorded_at is not null group by 1) o
    left join job_runs f on f.universe = o.universe and f.last_obs_ts = o.ts and f.failure and f.bioc_version is null
    group by 1 order by 1`;
  // Pushed builds (builds.ts), by what was decided; null: nothing yet, for most because their package
  // is not assigned to their builder. A published one counts once its files are written.
  const pushed = await sql`select outcome, count(*)::int as count from build_runs
    where status = 'stored' and received_at is not null group by 1 order by 1`;
  // r-universe's builds that the gate holds back, and how far copying their files is (waiting.ts).
  const waiting_copies = await sql`select bioc_version, count(*)::int as builds,
      count(*) filter (where f.copied = f.files)::int as builds_copied, sum(f.files)::int as files,
      sum(f.copied)::int as files_copied, sum(f.failing)::int as files_failing, sum(f.bytes)::float8 as bytes_copied
    from waiting_builds b join bioc_versions v using (bioc_version)
    cross join lateral (select count(*) as files, count(x.sha256) as copied, count(x.last_error) as failing,
        coalesce(sum(c.size_bytes), 0) as bytes
      from waiting_files x left join cas_objects c using (sha256)
      where (x.bioc_version, x.package, x.src_sha256) = (b.bioc_version, b.package, b.src_sha256)) f
    where b.waiting and v.universe is not null group by 1 order by min(string_to_array(bioc_version, '.')::int[])`;
  // Published packages that cannot be installed (unresolvable.ts), counted from what the last check stored.
  const unresolvable = await sql`select bioc_version, u.checked_at, case when u.packages is not null then
      (select coalesce(jsonb_object_agg(origin, n), '{}') from (select x->>'origin' as origin, count(*)::int as n
        from jsonb_array_elements(u.packages) x group by 1) o) end as by_origin
    from unresolvable u join bioc_versions v using (bioc_version)
    where v.universe is not null order by string_to_array(bioc_version, '.')::int[]`;
  // The cleanup's dry run (cleanup.ts): the newest whole report of each kind, without its examples.
  const reports = await sql`select distinct on (kind) kind, started_at, finished_at, report from retention_reports
    where finished_at is not null order by kind, id desc`;
  const due = reports.find((r) => r.kind === "due"), compared = reports.find((r) => r.kind === "store");
  const counts = ({ objects, bytes }: { objects: number; bytes: number }) => ({ objects, bytes });
  const pending = queue.filter((q) => q.oldest_expires_at).map((q) => +q.oldest_expires_at);
  const oldest = pending.length ? new Date(Math.min(...pending)) : null;
  const gone = queue.filter((q) => q.status === "gone");
  return {
    generated_at: new Date(),
    cron: [...cron],
    capture: {
      queue: queue.map(({ kind, status, count, last_24h }) => ({ kind, status, count, last_24h })),
      gone_total: gone.reduce((n, q) => n + q.count, 0),
      gone_last_7d: gone.reduce((n, q) => n + q.last_7d, 0),
      oldest_pending_expires_at: oldest,
      margin_days: oldest ? Math.round((+oldest - Date.now()) / 864e4) / 10 : null,
    },
    observations: [...observations],
    coverage: [...coverage],
    unresolvable: [...unresolvable],
    origin_bioconductor: [...origin_bioconductor],
    pointers: [...pointers],
    unresolved_failures: [...unresolved_failures],
    pushed_builds: { assigned: ASSIGNMENTS.length, builds: [...pushed] },
    waiting_copies: [...waiting_copies],
    rendered: await renderedCounts(sql),
    retention: {
      due: due ? { at: due.finished_at, due: due.report.due } : null,
      store: compared ? { started_at: compared.started_at, finished_at: compared.finished_at, note: compared.report.note, listed: compared.report.listed,
        orphans: counts(compared.report.orphans), missing: counts(compared.report.missing) } : null,
    },
  };
}
