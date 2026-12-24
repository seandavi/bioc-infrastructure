// Writes a repository's files to R2 from the database. The files are the only thing readers
// touch, and nothing ever reads them back to make a decision.
import { createHash } from "node:crypto";
import type { Sql } from "postgres";
import {
  LINUX_ARCHS, MAC_X86_DIR, described, linuxDir, macArmDir, matchSel, packagesDcf, packagesFields, packagesRecords,
  parseRepoDir, rMinor, viewsDcf,
} from "./dcf.ts";
import { publishChanged, unpublishStale } from "./filestore.ts";
import type { PackageFile } from "./filestore.ts";
import { alone, settled } from "./lease.ts";
import type { Hold } from "./lease.ts";
import { packagesRds } from "./rds.ts";
import { gateFamily } from "./gate.ts";
import { archivedSources, biocVersion, biocVersions, branchOf, checkRows, repoRows, setPointersPending } from "./store.ts";
import type { ArchivedSource, RepoRow } from "./store.ts";

const TEXT = "text/plain; charset=utf-8";
const enc = new TextEncoder();

const gzip = async (b: Uint8Array) =>
  new Uint8Array(await new Response(new Blob([b]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer());

// Writes only when the md5 differs from the stored etag (R2's etag of a plain put is the md5),
// so an unchanged file keeps its etag and downstream caches stay valid.
async function put(bucket: R2Bucket, key: string, body: string | Uint8Array, contentType: string, written: string[]) {
  const bytes = typeof body === "string" ? enc.encode(body) : body;
  const have = await bucket.head(key);
  if (have?.etag === createHash("md5").update(bytes).digest("hex")) return;
  await bucket.put(key, bytes, { httpMetadata: { contentType } });
  written.push(key);
}

// The directories binaries land in. An arch-less mac or Linux binary serves
// both arches; one with no R version, or a Linux one with no distro, has no directory.
type Slot = Pick<RepoRow["binaries"][number], "os" | "r_minor" | "arch" | "distro">;
function binaryDirs(binaries: Slot[]): string[] {
  return binaries.flatMap((b) => {
    const v = rMinor(b.r_minor);
    if (!v) return [];
    if (b.os === "win") return [`bin/windows/contrib/${v}`];
    if (b.os === "linux") return b.distro ? (b.arch ? [b.arch] : LINUX_ARCHS).map((a) => linuxDir(b.distro, a, v)) : [];
    if (b.os !== "mac") return [];
    const arm = `bin/macosx/${macArmDir(v)}/contrib/${v}`, x86 = `bin/macosx/${MAC_X86_DIR}/contrib/${v}`;
    return !b.arch ? [arm, x86] : /arm64|aarch64/.test(b.arch) ? [arm] : [x86];
  });
}

// Where a repository serves a binary: the directories it lands in that the Worker serves, and that it
// matches. None for one only stored, Windows on ARM's.
export const slotDirs = (b: Slot) =>
  binaryDirs([b]).filter((dir) => {
    const sel = parseRepoDir(dir.split("/"));
    return !!sel && matchSel(b, sel);
  });

// Every package file a repository serves, by its path below /packages/: each described source
// in src/contrib/, each binary in every directory it lands in (listed in that PACKAGES or not:
// the load checker downloads unlisted Linux binaries), the first matching binary when two would
// land in one, and the superseded sources of the packages at home here in
// src/contrib/Archive/{package}/. A seed's file is not immutable: a build replaces it.
export function packageFiles(
  bioc_version: string, repo: string, rows: RepoRow[], archived: ArchivedSource[],
): Map<string, PackageFile> {
  const base = `${bioc_version}/${repo}/`;
  const file = (sha256: string, size: number, origin: string): PackageFile =>
    ({ sha256, size, origin, immutable: origin !== "bioconductor" });
  const out = new Map<string, PackageFile>();
  for (const r of rows) {
    // PACKAGES skips a row whose DESCRIPTION was never captured, so its files are not served.
    if (!described(r)) continue;
    out.set(`${base}src/contrib/${r.source.filename}`, file(r.source.sha256, r.source.size_bytes, r.origin));
    for (const dir of new Set(binaryDirs(r.binaries))) {
      // Not a directory the Worker serves (an odd R version or distro spelling): no file there.
      const sel = parseRepoDir(dir.split("/"));
      const b = sel && r.binaries.find((x) => matchSel(x, sel));
      if (b) out.set(`${base}${dir}/${b.filename}`, file(b.sha256, b.size_bytes, r.origin));
    }
  }
  for (const a of archived)
    out.set(`${base}src/contrib/Archive/${a.package}/${a.package}_${a.version}.tar.gz`, file(a.sha256, a.size_bytes, a.origin));
  return out;
}

// Pointer changes one rewrite may make (filestore.ts): steady state is a handful, and a backfill
// is POST /admin/materialize in a loop.
export const POINTERS_PER_CALL = 1000;

// Returns the keys of the index files it wrote; pointer changes are counted in pointer_sync.
// `budget` may be shared by several calls, each taking what it uses. One rewrite of a repository at a
// time (lease.ts): while another call has it, this writes nothing and leaves the rewrite to that call or
// the cron. rewritesDue() has the repository until it is done.
export const materialize = (
  bucket: R2Bucket, sql: Sql, bioc_version: string, repo: string, budget = { pointers: POINTERS_PER_CALL },
): Promise<string[]> => alone(sql, bioc_version, repo, true, (hold) => rewrite(bucket, sql, bioc_version, repo, budget, hold));

async function rewrite(
  bucket: R2Bucket, sql: Sql, bioc_version: string, repo: string, budget: { pointers: number }, hold: Hold,
): Promise<string[]> {
  const rows = await repoRows(sql, bioc_version, repo);
  const base = `packages/${bioc_version}/${repo}/`;
  const written: string[] = [];

  // New pointers first: PACKAGES and VIEWS name files, and a reader resolves a file by its pointer.
  // Stale ones last, once no index names their files. Until then they count as pending, so a
  // rewrite that stops in between leaves that said.
  const files = packageFiles(bioc_version, repo, rows, await archivedSources(sql, bioc_version, repo));
  const { left, stale } = await publishChanged(bucket, `${bioc_version}/${repo}/`, files, budget, hold);
  await hold();
  await setPointersPending(sql, bioc_version, repo, left + stale.length);

  // index.json before PACKAGES and VIEWS: serving falls back to it for a file the budget left
  // without a pointer, so the indexes may name those too (until #330 removes the fallback).
  await put(bucket, `${base}index.json`, JSON.stringify(Object.fromEntries(rows.map((r) => [r.package, r]))),
    "application/json", written);

  // A directory that had files and no longer has a binary gets empty indexes, not stale ones,
  // whichever of its three files an interrupted run left behind.
  const dirs = new Set(["src/contrib", ...rows.flatMap((r) => binaryDirs(r.binaries))]);
  for (const o of (await bucket.list({ prefix: `${base}bin/` })).objects) {
    const m = /^(.*)\/PACKAGES(?:\.gz|\.rds)?$/.exec(o.key.slice(base.length));
    if (m) dirs.add(m[1]);
  }
  // ponytail: one list() page (1000 keys) is plenty for the three index files of a few dozen directories.

  await hold();
  await settled([...dirs].map(async (dir) => {
    // Not a directory the Worker serves (written by hand, or by an older layout): left alone.
    const sel = parseRepoDir(dir.split("/"));
    if (!sel) return;
    // All three made before the first is written, so that no write is under way that settled() does not know of.
    const text = packagesDcf(rows, sel), gz = await gzip(enc.encode(text));
    const rds = await packagesRds(packagesRecords(rows, sel), packagesFields);
    await settled([
      put(bucket, `${base}${dir}/PACKAGES`, text, TEXT, written),
      put(bucket, `${base}${dir}/PACKAGES.gz`, gz, "application/gzip", written),
      put(bucket, `${base}${dir}/PACKAGES.rds`, rds, "application/octet-stream", written),
    ]);
  }));
  await hold();
  await put(bucket, `${base}VIEWS`, viewsDcf(rows, (await biocVersion(sql, bioc_version))?.r_minor ?? null), TEXT, written);
  written.push(...await writeChecks(bucket, sql, bioc_version, repo));
  if (stale.length) {
    await hold();
    await setPointersPending(sql, bioc_version, repo, left + await unpublishStale(bucket, stale, budget));
  }
  return written;
}

// A repository's checks.json alone, for what changes only it: a failed build given its version
// by capture.ts. Returns the key when written. Under the same lease, and left to its holder in the same way.
export const materializeChecks = (bucket: R2Bucket, sql: Sql, bioc_version: string, repo: string): Promise<string[]> =>
  alone(sql, bioc_version, repo, false, () => writeChecks(bucket, sql, bioc_version, repo));

async function writeChecks(bucket: R2Bucket, sql: Sql, bioc_version: string, repo: string): Promise<string[]> {
  const written: string[] = [];
  await put(bucket, `packages/${bioc_version}/${repo}/checks.json`,
    JSON.stringify(await checksDoc(sql, bioc_version, repo)), "application/json", written);
  return written;
}

export async function materializeVersions(bucket: R2Bucket, sql: Sql): Promise<string[]> {
  const vs = await biocVersions(sql);
  const doc = {
    release: vs.find((v) => v.role === "release")?.bioc_version ?? null,
    devel: vs.find((v) => v.role === "devel")?.bioc_version ?? null,
    versions: Object.fromEntries(vs.map((v) => [v.bioc_version, { r_minor: v.r_minor, role: v.role, universe: v.universe }])),
  };
  const written: string[] = [];
  await put(bucket, "packages/versions.json", JSON.stringify(doc), "application/json", written);
  return written;
}

// The build and check view of one repository: every package it publishes or has gated, keyed by
// name, with what users get, the gate's latest word and each config's newest verdict. A job is
// gating when its config verdicts a gate family on the version's gating R line.
export async function checksDoc(sql: Sql, bioc_version: string, repo: string) {
  const v = await biocVersion(sql, bioc_version);
  const gating_r = v?.r_minor ?? null;
  const packages = Object.fromEntries((await checkRows(sql, bioc_version, repo)).map((p) => [p.package, {
    ...p, jobs: p.jobs.map((j) => ({ ...j,
      gating: !!gating_r && gateFamily(j.config) !== null && !!j.r?.startsWith(gating_r + ".") })),
  }]));
  return { bioc_version, repo, branch: v?.universe ? branchOf(v.universe, bioc_version) : null, gating_r, packages };
}
