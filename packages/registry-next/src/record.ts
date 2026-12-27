// Build record v2 (#288), what a builder pushes (push.ts), and the allowlist of builders: which
// workflow may push, and how far its records are trusted. Pure. The docs site's build-record page
// describes every field and limit here: change it in the same pull request.
// This z, so that /openapi.json can name RecordV2 whichever module loads first.
import { z } from "@hono/zod-openapi";
import { R_PKG } from "./gate.ts";
import type { Origin } from "./gate.ts";

export type Trust = "report" | "publish";
// One allowlist entry. A push's token must be of this workflow on this branch, of a run started by
// `event`, from a job in the GitHub environment `environment`: that names the one job that delivers,
// where the workflow alone does not.
export type Builder = {
  id: Exclude<Origin, "r-universe" | "bioconductor">;   // the origin of what it publishes
  // Known by the number, which stays when the repository moves to another owner. Of the name only what comes
  // after the owner has to be the one here.
  gh_repo: string; gh_repo_id: number; workflow: string; branch: string; event: string; environment: string;
  trust: Trust;
};
// ponytail: in code, so a change to who may build is a reviewed pull request. Moves to
// bioc-manifest when it has a schema for builders (#289).
// One repository under two names: bioc-builder-toy becomes bioc-package-builder. A token has the name of
// the moment, so both are here before the rename, and the old one stays for the builds stored under it.
export const BUILDERS: Builder[] = (["bioc-builder-toy", "bioc-package-builder"] as const).map((id) => ({
  id, gh_repo: `seandavi/${id}`, gh_repo_id: 1472217773,
  workflow: ".github/workflows/build-package.yml", branch: "main", event: "workflow_dispatch", environment: "registry-push",
  trust: "report",
}));

// Which builder publishes a package in a Bioconductor version, in place of r-universe. Being assigned
// a package and being trusted to publish are independent, and a build needs both. An assigned
// package's r-universe records are still observed but publish nothing; with the line gone, the newest
// observation is planned again (syncAssignments(), store.ts, which keeps the list where publish() checks
// it). A line is a reviewed pull request, as BUILDERS is.
export type Assignment = { package: string; bioc_version: string; builder: Builder["id"] };
export const ASSIGNMENTS: Assignment[] = [];
export const assignedTo = (pkg: string, bioc_version: string, list = ASSIGNMENTS): Builder["id"] | undefined =>
  list.find((a) => a.package === pkg && a.bioc_version === bioc_version)?.builder;

const SHA256 = z.string().regex(/^[0-9a-f]{64}$/);
// Names are capped so that an accepted record always fits the indexes on build_runs and build_files.
const NAME_MAX = 255, FILES_MAX = 64;
const Name = z.string().min(1).max(NAME_MAX);
const PkgFile = z.object({ file: Name, sha256: SHA256, size_bytes: z.number().int().nonnegative(), artifact: Name });
// The fields of record v2 this reads; the rest is kept as written. A failed build's record
// (status `failed:*`) may name no package, version, commit or tarball.
export const RecordV2 = z.looseObject({
  schema_version: z.literal("2"),
  builder: z.looseObject({ id: z.string(), gh_repo: z.string(), run_id: z.number().int(), run_attempt: z.number().int() }),
  package: z.string().max(NAME_MAX).regex(R_PKG).nullable(),
  version: z.string().max(NAME_MAX).regex(/^\d+([.-]\d+)+$/).nullable(),
  status: z.string(),
  source: z.looseObject({
    git_url: z.string().nullable(), branch: z.string().nullable().optional(),
    commit: z.string().regex(/^[0-9a-f]{40}$/).nullable(),
  }),
  tarball: PkgFile.nullable(),
  jobs: z.array(z.looseObject({})),
  binaries: z.array(PkgFile.extend({
    os: z.string().nullable(), distro: z.string().nullable(), arch: z.string().nullable(),
    config: z.string().nullable(), r_version: z.string().nullable(), check: z.string().nullable(),
    image: z.string().nullable().optional(), source_sha256: SHA256.nullable().optional(),
  })),
}).refine((r) => r.status !== "ok" || (r.package && r.version && r.source.commit && r.tarball),
  "an ok record names its package, version, commit and tarball")
  .refine((r) => recordFiles(r).length <= FILES_MAX, `a record names at most ${FILES_MAX} files`)
  .refine((r) => new Set(recordFiles(r).map((f) => `${f.sha256} ${f.size_bytes}`)).size === new Set(recordFiles(r).map((f) => f.sha256)).size,
    "a record gives one sha256 two sizes");
export type RecordV2 = z.infer<typeof RecordV2>;
// The Bioconductor branch a record's build is of, whose version is build_runs.bioc_version: null when it
// names none. fillBuildVersions() (builds.ts) reads the same two fields.
export const recordBranch = (rec: RecordV2): string | null =>
  rec.source.branch ?? (typeof rec.bioc_branch === "string" ? rec.bioc_branch : null);

// The entry that the repository, by its name and number of now, stands for, under that name.
export function builderOf(gh_repo: string, gh_repo_id: string): Builder | undefined {
  const b = BUILDERS.find((x) => String(x.gh_repo_id) === gh_repo_id && x.gh_repo.split("/")[1] === gh_repo.split("/")[1]);
  return b && { ...b, gh_repo };
}

export type Run = { id: number; run_attempt: number };

// The registry's trust in a record pushed by one run of builder b. A record naming another run is
// refused. A source other than git.bioconductor.org's repository of that package (the builder
// takes any git URL, forks included; #297) lowers it to `report`.
export function judge(b: Builder, run: Run, rec: RecordV2): { refused: string } | { trust: Trust; reasons: string[] } {
  if (rec.builder.gh_repo !== b.gh_repo || rec.builder.run_id !== run.id || rec.builder.run_attempt !== run.run_attempt)
    return { refused: "the record names another run" };
  const reasons: string[] = [];
  const canonical = rec.package ? `https://git.bioconductor.org/packages/${rec.package}` : null;
  const url = rec.source.git_url?.replace(/\.git$/, "") ?? null;
  // Reasons are public, and the URL is the builder's: it may hold a credential, so it is not repeated.
  if (!canonical || url !== canonical) reasons.push("source is not the package's repository on git.bioconductor.org");
  return { trust: b.trust === "publish" && !reasons.length ? "publish" : "report", reasons };
}

// Every package file the record names: the tarball, then the binaries, each by its artifact.
export const recordFiles = <T extends object, B>(rec: { tarball: T | null; binaries: B[] }) => [
  ...(rec.tarball ? [{ ...rec.tarball, config: "source" }] : []),
  ...rec.binaries,
];

// ---------- reading a record ----------

export const RECORD_MAX = 1_000_000;
// The text of a record, or null once it passes RECORD_MAX bytes: nothing past that is read, so
// a body without a length cannot fill memory.
export async function recordText(body: ReadableStream<Uint8Array> | null): Promise<string | null> {
  const utf8 = new TextDecoder();
  let text = "", size = 0;
  for await (const chunk of body ?? []) {
    if ((size += chunk.length) > RECORD_MAX) return null; // leaving the loop cancels the stream
    text += utf8.decode(chunk, { stream: true });
  }
  return text + utf8.decode();
}

// Throws on text that is not JSON.
export function parseRecord(text: string): { rec: RecordV2 } | { error: string } {
  const parsed = RecordV2.safeParse(JSON.parse(text));
  return parsed.success ? { rec: parsed.data }
    : { error: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") };
}

// JSON that jsonb cannot hold: class 22, data exception (\u0000 in a string, a number out of
// range), or 54, program limit exceeded (nested too deep).
export const notJsonb = (e: unknown) => /^(22|54)/.test((e as { code?: string }).code ?? "");
