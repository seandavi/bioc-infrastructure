// Writes a repository's files to R2 from the database. The files are the only thing readers
// touch, and nothing ever reads them back to make a decision.
import { createHash } from "node:crypto";
import type { Sql } from "postgres";
import {
  LINUX_ARCHS, MAC_X86_DIR, linuxDir, macArmDir, packagesDcf, packagesFields, packagesRecords, parseRepoDir, rMinor, viewsDcf,
} from "./dcf.ts";
import { packagesRds } from "./rds.ts";
import { gateFamily } from "./gate.ts";
import { biocVersion, biocVersions, branchOf, checkRows, repoRows } from "./store.ts";
import type { RepoRow } from "./store.ts";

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

// The binary directories a row's binaries land in. An arch-less mac or Linux binary serves
// both arches; one with no R version, or a Linux one with no distro, has no directory.
function binaryDirs(r: RepoRow): string[] {
  return r.binaries.flatMap((b) => {
    const v = rMinor(b.r_minor);
    if (!v) return [];
    if (b.os === "win") return [`bin/windows/contrib/${v}`];
    if (b.os === "linux") return b.distro ? (b.arch ? [b.arch] : LINUX_ARCHS).map((a) => linuxDir(b.distro, a, v)) : [];
    if (b.os !== "mac") return [];
    const arm = `bin/macosx/${macArmDir(v)}/contrib/${v}`, x86 = `bin/macosx/${MAC_X86_DIR}/contrib/${v}`;
    return !b.arch ? [arm, x86] : /arm64|aarch64/.test(b.arch) ? [arm] : [x86];
  });
}

// Returns the keys it wrote.
export async function materialize(bucket: R2Bucket, sql: Sql, bioc_version: string, repo: string): Promise<string[]> {
  const rows = await repoRows(sql, bioc_version, repo);
  const base = `packages/${bioc_version}/${repo}/`;
  const written: string[] = [];

  // index.json first: the Worker resolves every file PACKAGES or VIEWS names through it, so a
  // reader never sees an index naming a file it cannot serve.
  await put(bucket, `${base}index.json`, JSON.stringify(Object.fromEntries(rows.map((r) => [r.package, r]))),
    "application/json", written);

  // A directory that had files and no longer has a binary gets empty indexes, not stale ones,
  // whichever of its three files an interrupted run left behind.
  const dirs = new Set(["src/contrib", ...rows.flatMap(binaryDirs)]);
  for (const o of (await bucket.list({ prefix: `${base}bin/` })).objects) {
    const m = /^(.*)\/PACKAGES(?:\.gz|\.rds)?$/.exec(o.key.slice(base.length));
    if (m) dirs.add(m[1]);
  }
  // ponytail: one list() page (1000 keys) is plenty for the three index files of a few dozen directories.

  await Promise.all([...dirs].map(async (dir) => {
    // Not a directory the Worker serves (written by hand, or by an older layout): left alone.
    const sel = parseRepoDir(dir.split("/"));
    if (!sel) return;
    const text = packagesDcf(rows, sel);
    await Promise.all([
      put(bucket, `${base}${dir}/PACKAGES`, text, TEXT, written),
      put(bucket, `${base}${dir}/PACKAGES.gz`, await gzip(enc.encode(text)), "application/gzip", written),
      put(bucket, `${base}${dir}/PACKAGES.rds`, await packagesRds(packagesRecords(rows, sel), packagesFields),
        "application/octet-stream", written),
    ]);
  }));
  await put(bucket, `${base}VIEWS`, viewsDcf(rows, (await biocVersion(sql, bioc_version))?.r_minor ?? null), TEXT, written);
  await put(bucket, `${base}checks.json`, JSON.stringify(await checksDoc(sql, bioc_version, repo)), "application/json", written);
  return written.sort();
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
