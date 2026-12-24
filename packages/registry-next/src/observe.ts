// An r-universe observation, turned into publications. poll() archives what r-universe reports;
// this reads the newest archive back from BUCKET. planWave() is the pure part;
// observe() runs it against the database a bounded batch at a time, and every step is safe to
// repeat, so calling it until `remaining` is 0 is the whole backfill.
import type { Sql } from "postgres";
import type { Env } from "./db.ts";
import { readObservation } from "./compress.ts";
import {
  GATE_FAMILIES, binaryArtifacts, depConstraints, describe, gate, isoOrNull, packageNames, passingFamilies,
  waveGateConfig,
} from "./gate.ts";
import type { Desc, Family, GateInput, GateJob, ObsBinary, Published } from "./gate.ts";
import { binaryIn, ingestSource, openArtifact, storeObject } from "./ingest.ts";
import type { SourceExtra } from "./ingest.ts";
import {
  REPOS,
  addBinaries, biocVersions, currentPublications, knownExternal, latestObservation, markProcessed, newestRepos, planned, publish,
  recordDecisions, recordObservation, setBiocVersions, setBiocViewsVocab, setKnownExternal, versionsWithoutVocab,
} from "./store.ts";
import { parseBiocViewsVocab } from "./metadata.ts";
import { ASSIGNMENTS, assignedTo } from "./record.ts";
import { recordWaiting } from "./waiting.ts";
import type { Waiting } from "./waiting.ts";
import type { BinaryIn, BiocVersion, CurrentPub, DecisionRow, JobRow, JobRun } from "./store.ts";

// The fields of an r-universe /api/packages record this reads.
export type ObsRecord = {
  _type?: string;   // "failure": no source was ever built, and _jobs are the failed build's
  Package?: string; Version?: string; _sha256?: string; _status?: string; _filesize?: number;
  License?: string; NeedsCompilation?: string; Priority?: string; OS_type?: string;
  _dependencies?: { package: string; version?: string; role: string }[];
  _jobs?: ObsJob[];
  _failure?: { version?: string; commit?: { id?: string }; job?: ObsJob | null };
  _binaries?: ObsBinary[];
  _bioc?: { repository?: string }[];
  biocViews?: string;
  RemoteUrl?: string; RemoteRef?: string; RemoteSha?: string;
  _commit?: { time?: number };
  _vignettes?: { filename?: string; title?: string }[];
  _devurl?: string; _upstream?: string; _sysdeps?: unknown; _bioccheck?: unknown;
  _buildurl?: string; _created?: string; _expires?: string; _distro?: string;
};
export type ObsJob = GateJob & { job?: number; time?: number; artifact?: string };

export type Candidate = {
  bioc_version: string; repo: string; repo_by: Classified["by"]; package: string; version: string; desc: Desc;
  src_sha256: string; size: number | null; bioccheck: string | null; archs: Family[];
  binaries: BinaryIn[]; git: SourceExtra; meta: Record<string, unknown>;
};
export type TopUp = {
  bioc_version: string; repo: string; package: string; publication_id: number;
  binaries: BinaryIn[]; archs: string[]; widened: boolean;
  moved: boolean;   // repo is not the current row's: the same version, classified anew
};
export type Plan = {
  bioc_version: string; decisions: DecisionRow[]; approved: Candidate[]; topups: TopUp[];
  waiting: Waiting[];   // what only the deps rule blocks, with the files to copy meanwhile
};

// A publication's repository is an attribute, not part of its identity (#259): r-universe's
// _bioc.repository when it names one; else the top-level biocViews term, Software winning over
// the others; else the package's previous repository; else bioc, as a fallback. `by` says which.
const VIEW_REPOS: Record<string, string> = {
  Software: "bioc", AnnotationData: "data/annotation", ExperimentData: "data/experiment", Workflow: "workflows",
};
export type Classified = { repo: string; by: "r-universe" | "biocViews" | "previous" | "fallback" };
export function classify(r: ObsRecord, previous?: string): Classified {
  const said = r._bioc?.[0]?.repository;
  if ((REPOS as readonly string[]).includes(said ?? "")) return { repo: said!, by: "r-universe" };
  const tops = new Set((r.biocViews ?? "").split(/[\s,]+/).map((t) => VIEW_REPOS[t]).filter(Boolean));
  if (tops.has("bioc")) return { repo: "bioc", by: "biocViews" };
  if (tops.size === 1) return { repo: [...tops][0], by: "biocViews" };
  if (previous) return { repo: previous, by: "previous" };
  return { repo: "bioc", by: "fallback" };
}

// RELEASE_x_y is x.y; HEAD and devel are whatever the bioc universe builds.
export function branchVersion(ref: string | undefined, versions: BiocVersion[]): string | undefined {
  const m = /^RELEASE_(\d+)_(\d+)$/.exec(ref ?? "");
  if (m) return `${m[1]}.${m[2]}`;
  if (ref === "HEAD" || ref === "devel") return versions.find((v) => v.universe === "bioc")?.bioc_version;
  return undefined;
}

// One binary per (os, R minor, arch, distro), as published_artifacts keys it.
export const slot = (b: BinaryIn) => `${b.os}|${b.r_minor}|${b.arch}|${b.distro}`;

// What the tarball cannot say about itself.
function metaOf(r: ObsRecord): Record<string, unknown> {
  const m: Record<string, unknown> = {};
  if (r._vignettes?.length) m.vignettes = r._vignettes.map((v) => ({ filename: v.filename, title: v.title }));
  const more = {
    devurl: r._devurl, upstream: r._upstream, sysdeps: r._sysdeps, bioccheck: r._bioccheck,
    buildurl: r._buildurl, created: r._created, distro: r._distro,
  };
  for (const [k, v] of Object.entries(more)) if (v !== undefined && v !== null) m[k] = v;
  return m;
}

// gate() orders approvals by dependency only for names it checks; with no known names for a
// version, a fellow candidate's dependency goes unchecked and can come out after the package
// that needs it. Order them here. Ready packages keep their input order.
export function depOrder<T extends { package: string; desc: Desc }>(cands: T[]): T[] {
  const left = new Map(cands.map((c) => [c.package, c]));
  const out: T[] = [];
  while (left.size) {
    const ready = [...left.values()].filter((c) =>
      !depConstraints(c.desc).some((d) => d.pkg !== c.package && left.has(d.pkg)));
    // Only a cycle leaves nothing ready, and R refuses circular hard dependencies.
    for (const c of ready.length ? ready : [...left.values()]) {
      out.push(c);
      left.delete(c.package);
    }
  }
  return out;
}

// One record's bad number must not abort the whole observation.
function commitAt(time: number | undefined): string | null {
  const d = new Date(Number.isFinite(time) && time ? time * 1000 : NaN);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

// The build r-universe shows of each package, per version it builds.
function buildsShown(records: ObsRecord[], versions: BiocVersion[]): Map<string, Map<string, ObsRecord>> {
  const built = new Set(versions.filter((v) => v.universe).map((v) => v.bioc_version));
  const byVersion = new Map<string, Map<string, ObsRecord>>();
  for (const r of records) {
    if (!r.Package || !r.Version || !r._sha256) continue;
    // A version r-universe is not building is a leftover of a release roll.
    const v = branchVersion(r.RemoteRef, versions);
    if (!v || !built.has(v)) continue;
    if (!byVersion.has(v)) byVersion.set(v, new Map());
    byVersion.get(v)!.set(r.Package, r);
  }
  return byVersion;
}

export function planWave(
  records: ObsRecord[], versions: BiocVersion[],
  publishedByVersion: Record<string, CurrentPub[]>, knownByVersion: Record<string, Set<string> | undefined>,
  assignments = ASSIGNMENTS,
): Plan[] {
  const built = new Map(versions.filter((v) => v.universe).map((v) => [v.bioc_version, v]));
  const plans: Plan[] = [];
  for (const [bioc_version, recs] of buildsShown(records, versions)) {
    // Another builder's to publish (builds.ts). Left out here, before the gate, so that nothing is
    // approved for depending on a build that will not be published.
    for (const p of [...recs.keys()]) if (assignedTo(p, bioc_version, assignments)) recs.delete(p);
    if (!recs.size) continue;
    const r_minor = built.get(bioc_version)!.r_minor;
    const pubs = publishedByVersion[bioc_version] ?? [];
    // A package has one current row per version, whatever its repository: dependencies and the
    // version rule both read it.
    const current = new Map(pubs.map((p) => [p.package, p]));
    const merged: Published = {};
    for (const p of pubs) merged[p.package] = { version: p.version, origin: p.origin, desc: p.desc };
    const repoOf = (r: ObsRecord) => classify(r, current.get(r.Package!)?.repo);
    const inputs: GateInput[] = [...recs.values()].map((r) => ({
      package: r.Package!, version: r.Version!, origin: "r-universe",
      build_status: r._status ?? "", jobs: r._jobs ?? [], desc: describe(r),
    }));
    const { decisions, approved } = gate(inputs, waveGateConfig(r_minor), merged, knownByVersion[bioc_version]);
    // As the current registry records them: only versions the version rule let in, so not the
    // steady state of a package sitting at its published version.
    const recorded: DecisionRow[] = Object.entries(decisions)
      .filter(([, d]) => d.reasons.some((x) => x.rule === "version-gate" && x.ok))
      .map(([name, d]) => ({
        bioc_version, repo: repoOf(recs.get(name)!).repo, package: name, version: recs.get(name)!.Version!,
        origin: "r-universe", propagate: d.propagate, archs: d.archs, reasons: d.reasons,
      }));
    const candidates = approved.map((name): Candidate => {
      const r = recs.get(name)!;
      const archs = decisions[name].archs;
      const { repo, by } = repoOf(r);
      return {
        bioc_version, repo, repo_by: by, package: name, version: r.Version!, desc: describe(r),
        src_sha256: r._sha256!, size: r._filesize ?? null,
        bioccheck: r._jobs?.find((j) => j.config === "bioc-checks")?.check ?? null,
        archs, binaries: binaryArtifacts(name, r.Version!, r._binaries, archs).map(binaryIn),
        git: {
          git_url: r.RemoteUrl ?? null, git_branch: r.RemoteRef ?? null, git_commit: r.RemoteSha ?? null,
          git_commit_at: commitAt(r._commit?.time),
        },
        meta: metaOf(r),
      };
    });
    // Binaries a published version gained since (the current registry's topUpBinaries):
    // additive only, so a filled slot is never replaced and a passed family never withdrawn.
    const topups: TopUp[] = [];
    // A new classification of a published version moves it, as a top-up.
    for (const r of recs.values()) {
      const cur = current.get(r.Package!);
      const repo = repoOf(r).repo;
      if (!cur || cur.origin !== "r-universe" || cur.version !== r.Version) continue;
      const passing = passingFamilies(r._jobs ?? [], r_minor);
      const archs = GATE_FAMILIES.filter((f) => cur.archs.includes(f) || passing.includes(f));
      const have = new Set(cur.slots);
      const add: BinaryIn[] = [];
      for (const b of binaryArtifacts(r.Package!, cur.version, r._binaries, archs).map(binaryIn)) {
        if (have.has(slot(b))) continue;
        have.add(slot(b));
        add.push(b);
      }
      const widened = archs.length !== cur.archs.length, moved = repo !== cur.repo;
      if (add.length || widened || moved)
        topups.push({ bioc_version, repo, package: r.Package!, publication_id: cur.publication_id, binaries: add, archs, widened, moved });
    }
    // The gate asks about dependencies only once every other rule passed. Of the binaries, those for the
    // version's own R line: publishing takes the other lines' and wasm too, while r-universe has them.
    const waiting = Object.entries(decisions).filter(([, d]) => d.reasons.some((x) => x.rule === "deps" && !x.ok))
      .map(([name, d]): Waiting => {
        const r = recs.get(name)!;
        const bins = binaryArtifacts(name, r.Version!, r._binaries, d.archs).map(binaryIn)
          .filter((b) => b.os !== "wasm" && b.r_minor === r_minor);
        return { bioc_version, package: name, version: r.Version!, src_sha256: r._sha256!,
          files: [...new Set([r._sha256!, ...bins.map((b) => b.sha256)])] };
      });
    plans.push({ bioc_version, decisions: recorded, approved: depOrder(candidates), topups, waiting });
  }
  return plans;
}

export const UNIVERSES = ["bioc", "bioc-release"] as const;

export type ObserveResult = {
  status: "unchanged" | "partial" | "processed"; digest: string;
  published?: { bioc_version: string; repo: string; repo_by: Classified["by"]; package: string; version: string }[];
  topped_up?: number; failed?: { package: string; error: string }[]; remaining?: number;
  touched?: [string, string][]; written?: string[];
};

// Writes the repository files of (bioc_version, repo) pairs and returns the keys it wrote.
export type WriteRepos = (repos: [string, string][]) => Promise<string[]>;

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

// Copies binaries into the store COPIES at a time. The number is bounded by the Worker's six
// open connections, shared with the database sockets (see DB_SOCKETS in db.ts). Returns those
// whose bytes were found, in their order; a binary whose bytes are gone is left out, and a later
// top-up fills its slot if they return.
// ponytail: batches, not a pool; a pool only helps when one copy is much slower.
export const COPIES = 3;
export async function storeBinaries(
  env: Pick<Env, "BUCKET">, sql: Sql, bins: BinaryIn[], f: typeof fetch,
): Promise<BinaryIn[]> {
  const found: boolean[] = [];
  for (let i = 0; i < bins.length; i += COPIES) {
    // allSettled, so no copy is still running after this returns or throws.
    const batch = await Promise.allSettled(bins.slice(i, i + COPIES).map((b) => storeObject(env.BUCKET, sql, b.sha256,
      () => openArtifact(b.sha256, f), `https://r2.ropensci.org/${b.sha256}`)));
    for (const r of batch) {
      if (r.status === "rejected") throw r.reason;
      found.push(r.value);
    }
  }
  return bins.filter((_, i) => found[i]);
}

// Every job an observation shows, once each: the last build's jobs of each record, and a newer
// commit's failed build, which r-universe reports only in _failure (its tarball, build time and
// expiry are not the record's). A failure-only record's _jobs are that failed build's, and a job
// in both _jobs and _failure is the failure (#316). A failed build's Bioconductor version is
// unknown here: the record's RemoteRef is the retained older source's, if any, and the failure
// names no branch. capture.ts sets it from the job's own log.
export function jobRuns(records: ObsRecord[], versions: BiocVersion[]): JobRun[] {
  const runs = new Map<number, JobRun>();
  const add = (r: ObsRecord, j: ObsJob, failure: boolean) => {
    if (!Number.isSafeInteger(j.job) || (runs.has(j.job!) && (!failure || runs.get(j.job!)!.failure))) return;
    runs.set(j.job!, {
      job: j.job!, package: r.Package ?? null,
      version: (failure ? r._failure?.version : r.Version) ?? null,
      src_sha256: failure ? null : r._sha256 ?? null,
      config: j.config ?? null, r: j.r ?? null, check: j.check ?? null,
      time_s: Number.isFinite(j.time) ? Math.round(j.time!) : null, artifact: j.artifact || null,
      bioc_version: failure ? null : branchVersion(r.RemoteRef, versions) ?? null,
      commit: (failure ? r._failure?.commit?.id : r.RemoteSha) ?? null, failure,
      built_at: failure ? null : isoOrNull(r._created), expires_at: failure ? null : isoOrNull(r._expires),
    });
  };
  for (const r of records) {
    for (const j of r._jobs ?? []) add(r, j, r._type === "failure");
    if (r._failure?.job) add(r, r._failure.job, true);
  }
  return [...runs.values()];
}

export async function observe(
  env: Pick<Env, "BUCKET">, sql: Sql, universe: string,
  opts: { limit?: number; fetch?: typeof fetch; write?: WriteRepos } = {},
): Promise<ObserveResult> {
  const limit = opts.limit ?? 10, f = opts.fetch ?? fetch, write = opts.write ?? (async () => []);
  const obs = await latestObservation(sql, universe);
  if (!obs) throw new Error(`no observation of ${universe}: poll it first`);
  const { digest } = obs;
  if (obs.processed_at && obs.waiting_at && !obs.replan) return { status: "unchanged", digest };
  const versions = await biocVersions(sql);
  if (!versions.some((v) => v.universe)) throw new Error("no Bioconductor versions yet: run refresh first");
  const records = await readObservation<ObsRecord[]>(env.BUCKET, obs.r2_key);
  if (!records) throw new Error(`missing observation ${obs.r2_key}`);

  // Planned from the database as it is now, so an interrupted call loses nothing.
  const built = versions.filter((v) => v.universe).map((v) => v.bioc_version);
  const pubs: Record<string, CurrentPub[]> = {}, known: Record<string, Set<string> | undefined> = {};
  for (const v of built) [pubs[v], known[v]] = await Promise.all([currentPublications(sql, v), knownExternal(sql, v)]);
  // Each package's repository before this call, per version, so the repository a publication
  // moves out of is rewritten too.
  const before = new Map(built.map((v) => [v, new Map(pubs[v].map((p) => [p.package, p.repo]))]));

  if (!obs.recorded_at) {
    const jobs = new Map<string, JobRow>();
    // A record with no current publication in its version, a failed build's above all (it names no
    // branch), takes the package's newest publication's repository in any version as previous.
    const newest = await newestRepos(sql);
    for (const r of records) {
      const v = branchVersion(r.RemoteRef, versions) ?? null;
      const previous = (v ? before.get(v)?.get(r.Package!) : undefined) ?? newest.get(r.Package!);
      for (const j of r.Package ? r._jobs ?? [] : [])
        jobs.set(`${r.Package}\0${j.config}`, {
          package: r.Package!, repo: classify(r, previous).repo, config: j.config,
          bioc_version: v, version: r.Version ?? null, r: j.r ?? null, check: j.check ?? null,
          time_s: Number.isFinite(j.time) ? Math.round(j.time!) : null,
          job: j.job ?? null, artifact: j.artifact || null,
        });
    }
    await recordObservation(sql, { universe, digest, obs_ts: obs.obs_ts }, [...jobs.values()], jobRuns(records, versions));
  }

  const plans = planWave(records, versions, pubs, known);
  await recordDecisions(sql, plans.flatMap((p) => p.decisions));

  const open = (sha256: string, size?: number | null) => () => openArtifact(sha256, f, size);
  const store = (bins: BinaryIn[]) => storeBinaries(env, sql, bins, f);

  let budget = limit, remaining = 0, topped_up = 0;
  const published: NonNullable<ObserveResult["published"]> = [];
  const failed: NonNullable<ObserveResult["failed"]> = [];
  const touched = new Map<string, [string, string]>();
  const touch = (v: string, repo: string, pkg: string) => {
    for (const r of [repo, before.get(v)?.get(pkg)]) if (r) touched.set(`${v}\0${r}`, [v, r]);
  };
  for (const plan of plans) {
    // A dependency is never published after a package that needs it: what needs a candidate that
    // failed waits for the next call, and so does what needs that.
    const held = new Set<string>();
    for (const c of plan.approved) {
      if (budget <= 0 || depConstraints(c.desc).some((d) => held.has(d.pkg))) {
        held.add(c.package);
        remaining++;
        continue;
      }
      budget--;
      try {
        const src = `https://r2.ropensci.org/${c.src_sha256}`;
        if (!(await storeObject(env.BUCKET, sql, c.src_sha256, open(c.src_sha256, c.size), src)))
          throw new Error("source bytes are not available");
        await ingestSource(env.BUCKET, sql, c.src_sha256, { ...c.git, meta: c.meta }, c);
        await publish(sql, {
          bioc_version: c.bioc_version, repo: c.repo, src_sha256: c.src_sha256, origin: "r-universe",
          bioccheck: c.bioccheck, archs: c.archs, binaries: await store(c.binaries),
        });
        published.push({ bioc_version: c.bioc_version, repo: c.repo, repo_by: c.repo_by, package: c.package, version: c.version });
        touch(c.bioc_version, c.repo, c.package);
      } catch (e) {
        failed.push({ package: c.package, error: message(e) });
        held.add(c.package);
        remaining++;
      }
    }
  }
  for (const t of plans.flatMap((p) => p.topups)) {
    if (budget <= 0) { remaining++; continue; }
    budget--;
    try {
      const kept = await store(t.binaries);
      if (!kept.length && !t.widened && !t.moved) continue;
      if (await addBinaries(sql, t.publication_id, kept, t.archs, t.repo)) {
        topped_up++;
        touch(t.bioc_version, t.repo, t.package);
      }
    } catch (e) {
      failed.push({ package: t.package, error: message(e) });
      remaining++;
    }
  }
  // The files are written before the observation is marked processed, so a failed write is
  // retried. A call's own changes are written by it; the call that completes the observation
  // rewrites every repository of its versions, which covers a write an earlier call lost.
  // Unchanged files are not written again.
  const repos = new Map(touched);
  if (!remaining)
    for (const p of plans)
      for (const x of pubs[p.bioc_version] ?? []) repos.set(`${p.bioc_version}\0${x.repo}`, [p.bioc_version, x.repo]);
  const written = await write([...repos.values()]);
  // ponytail: a candidate whose bytes are gone for good keeps its observation to be planned, so each
  // call re-reads it until a newer observation replaces it (a few hours at most).
  if (!remaining) await markProcessed(sql, universe, digest);
  // After that, so that a failure here holds up nothing above; the next call then does it again.
  await recordWaiting(sql, { universe, digest, planned_at: obs.read_at }, [...buildsShown(records, versions)].flatMap(([bioc_version, recs]) =>
    [...recs.values()].map((r) => ({ bioc_version, package: r.Package!, src_sha256: r._sha256! }))), plans.flatMap((p) => p.waiting));
  if (!remaining && obs.replan) await planned(sql, obs.replan);
  return {
    status: remaining ? "partial" : "processed", digest, published, topped_up, failed, remaining,
    touched: [...touched.values()], written,
  };
}

const CONFIG_URL = "https://bioconductor.org/config.yaml";
const CRAN = "https://cloud.r-project.org/src/contrib/PACKAGES";
const KNOWN_REPOS = ["data/annotation", "data/experiment", "workflows", "books"];
// The biocViews term hierarchy, pinned to the version's branch: terms are added between
// releases, so devel's vocabulary against a release invents categories it does not have.
const vocabUrl = (ref: string) =>
  `https://raw.githubusercontent.com/Bioconductor/biocViews/${ref}/inst/dot/biocViewsVocab.dot`;

// config.yaml into bioc_versions, then for each version r-universe builds the package names
// CRAN and Bioconductor's other repositories publish, and its biocViews vocabulary (#256).
// All-or-nothing per version: a partial set would block whatever the missing source holds, so a
// failure keeps the previous names, and a failed or empty vocabulary keeps the previous one.
// A version r-universe no longer builds has a finished vocabulary, read once if it has none (#323).
export async function refresh(sql: Sql, opts: { fetch?: typeof fetch } = {}) {
  const f = opts.fetch ?? fetch;
  const text = async (url: string, missingOk = false) => {
    const res = await f(url);
    if (missingOk && res.status === 404) return null;
    if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
    return res.text();
  };
  const versions = await setBiocVersions(sql, (await text(CONFIG_URL))!);
  const known: Record<string, number | string> = {};
  const vocab: Record<string, number | string> = {};
  const loadVocab = async (v: string, ref: string) => {
    try {
      const edges = parseBiocViewsVocab((await text(vocabUrl(ref)))!);
      if (!Object.keys(edges).length) throw new Error(`${vocabUrl(ref)}: no terms`);
      await setBiocViewsVocab(sql, v, ref, edges);
      vocab[v] = Object.keys(edges).length;
    } catch (e) {
      vocab[v] = `failed, previous vocabulary kept: ${message(e)}`;
    }
  };
  const releaseBranch = (v: string) => `RELEASE_${v.replace(".", "_")}`;
  let cran: string[] | undefined;
  for (const { bioc_version: v, universe } of versions.filter((x) => x.universe)) {
    // The universe that builds devel (bioc) builds biocViews' devel branch too.
    await loadVocab(v, universe === "bioc" ? "devel" : releaseBranch(v));
    try {
      cran ??= packageNames((await text(CRAN))!);
      if (!cran.length) throw new Error(`${CRAN}: no packages`);
      const bioc = await Promise.all(KNOWN_REPOS.map((r) =>
        text(`https://bioconductor.org/packages/${v}/${r}/src/contrib/PACKAGES`, true)));
      // A version bioconductor.org does not have yet (devel, during a roll) has none of these.
      // CRAN alone would then block every package needing an annotation package, so the version
      // gets no names and, until it has some, the deps rule does not block on unknown ones.
      if (bioc.every((t) => t === null)) {
        known[v] = "not on bioconductor.org yet";
        continue;
      }
      const sets = bioc.map((t) => (t ? packageNames(t) : []));
      const empty = KNOWN_REPOS.filter((_, i) => !sets[i].length);
      if (empty.length) throw new Error(`${empty.join(", ")}: no packages`);
      const names = new Set([...cran, ...sets.flat()]);
      await setKnownExternal(sql, v, [...names]);
      known[v] = names.size;
    } catch (e) {
      known[v] = `failed, previous names kept: ${message(e)}`;
    }
  }
  for (const v of await versionsWithoutVocab(sql)) if (!(v in vocab)) await loadVocab(v, releaseBranch(v));
  return { versions, known, vocab };
}
