// What GitHub Actions deletes: each build job's log (~90 days) and its check artifact (the
// record's _expires, ~100 days), copied into BUCKET from capture_queue before they go, with the
// build environment read out of the log. A missed one is unrecoverable, so a failure stops the
// drain and the row waits, backing off, rather than being passed.
import type { Sql } from "postgres";
import type { Env } from "./db.ts";
import { PART_BYTES, gzip, putGzipStream, readHead } from "./compress.ts";
import { branchVersion } from "./observe.ts";
import { biocVersions, checkRows, markDue } from "./store.ts";
import type { BiocVersion } from "./store.ts";

// GitHub allows 5,000 requests an hour per token, and the current registry spends ~2,400 of
// them on the same token until it is turned off. A log costs one api.github.com call and a check
// one (its ranges go to the blob host the API redirects to), so at four ticks an hour these
// defaults spend at most 400 more.
export const LOGS_PER_TICK = 50;
export const CHECKS_PER_TICK = 50;
// Job logs above this are streamed to R2 instead of read as text (captureLog).
const LOG_TEXT_MAX = 16_000_000;
export const MANIFEST_SCAN = 8_000_000;

const ghHeaders = (token: string) => ({ "user-agent": "bioc-registry-next", authorization: `Bearer ${token}` });

export const TEXT = { contentType: "text/plain; charset=utf-8", contentEncoding: "gzip" };

// A saved log: its text (its head, for one streamed to R2), and the stored sizes of it and of the build
// environment read from it, null when it named none.
export type SavedLog = { text: string; bytes: number; env_bytes: number | null };

// The log when saved, null when the job is gone upstream. Throws when the walk should stop and
// retry later. Stored gzipped (#182), so `left`, the subrequests the caller can still spend, is
// asked before a streamed log, whose parts can be claimed only once its length is known.
export async function captureLog(
  bucket: R2Bucket, universe: string, job: string, token: string, f: typeof fetch, left: () => number = () => Infinity,
): Promise<SavedLog | null> {
  const gh = await f(
    `https://api.github.com/repos/r-universe/${universe}/actions/jobs/${job}/logs`,
    { headers: ghHeaders(token) }
  );
  // Only 404/410 (already expired upstream) is terminal; callers move past those
  // rather than wedging on a dead job. Anything else must stop the walk. Treating it
  // as terminal is how an expired token (401 on every job) walked the mark through
  // two months of logs, saving none (#69).
  if (gh.status === 404 || gh.status === 410) return null;
  if (!gh.ok) throw new Error(`HTTP ${gh.status}`);
  const key = captureKey("log", universe, job);
  // A missing length is a retry, not "small": read as text, a lengthless 226MB log would take the
  // isolate down exactly as the streaming below exists to prevent (as openArtifact does).
  const raw = gh.headers.get("content-length");
  const len = raw !== null && /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(len)) {
    await gh.body?.cancel().catch(() => {});
    throw new Error(`job ${job} log: no content-length`);
  }
  let text: string, bytes: number;
  if (gh.body && len > LOG_TEXT_MAX) {
    // Streamed, so the log is kept whole without being held in memory. A flood of
    // compiler warnings reaches 226MB (bioc job 121603050065, RcppEigen templates),
    // and reading that as text exceeded the isolate's 128MB on every run, wedging
    // the bioc cursor from 2026-10-26 to 2026-11-12. The manifest is read from the
    // head, which is where the dependency installs are, kept as it streams past.
    // At most one part per PART_BYTES of log and one more (gzip adds under 0.1% to bytes it cannot
    // compress), the upload's start and end, and the manifest: a log saved without its manifest
    // is taken for a finished capture by the next drain.
    if (left() < Math.ceil(len / PART_BYTES) + 4) {
      await gh.body.cancel().catch(() => {});
      throw new OutOfSubrequests(`job ${job} log: ${len} bytes need more subrequests than are left`);
    }
    const head = new Uint8Array(Math.min(len, MANIFEST_SCAN));
    let seen = 0;
    const tap = new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, c) {
        if (seen < head.length) head.set(chunk.subarray(0, head.length - seen), seen);
        seen += chunk.length;
        c.enqueue(chunk);
      },
      // What FixedLengthStream did before the log was compressed: a short body stores nothing.
      flush(c) {
        if (seen !== len) c.error(new Error(`job ${job} log: ${seen} bytes, content-length ${len}`));
      },
    });
    bytes = await putGzipStream(bucket, key, gh.body.pipeThrough(tap), TEXT);
    text = new TextDecoder().decode(head.subarray(0, Math.min(seen, head.length)));
  } else {
    text = await gh.text();
    bytes = (await bucket.put(key, await gzip(text), { httpMetadata: TEXT })).size;
  }
  return { text, bytes, env_bytes: await putManifest(bucket, universe, job, text) };
}

// The build environment a log names, stored beside it. Its size, null when the log names none.
export async function putManifest(bucket: R2Bucket, universe: string, job: string, log: string): Promise<number | null> {
  const manifest = buildManifest(log);
  // Skipped when it found nothing: a log with no install section says nothing
  // about the build, and an empty manifest would read as "no dependencies"
  // rather than "not recorded".
  if (!manifest.image && !Object.keys(manifest.deps).length) return null;
  return (await bucket.put(captureKey("env", universe, job), JSON.stringify(manifest), {
    httpMetadata: { contentType: "application/json" },
  })).size;
}

// The commit and branch a build job's own log says it built (#316). r-universe's workflow
// inputs name the commit (`ref:`) and the universe's UPSTREAMBRANCH variable the branch, empty
// when the universe builds the default one: devel, for the bioc universe. An r-universe record
// names no branch for a failed build, so this is the only evidence of its Bioconductor version.
// Null where the log does not say.
export function logBuild(log: string, universe: string): { ref: string | null; branch: string | null } {
  const ref = /^\S+\s+ref: ([0-9a-f]{40})\s*$/m.exec(log)?.[1] ?? null;
  const up = /\bUPSTREAMBRANCH"?: "?([\w.-]*)/.exec(log)?.[1];
  return { ref, branch: up || (up === "" && universe === "bioc" ? "devel" : null) };
}
// Where the workflow inputs are: the first lines of the log.
const LOG_HEAD = 64 * 1024;

// ---------- check-log capture ----------
// captureLog stores the GHA *job* log: the runner's own output — docker pulls,
// dependency installs, compiler noise. A 9.1MB one measured here holds six
// "* checking" lines and no check verdict at all. What a maintainer actually reads
// is in the job's uploaded artifact:
//
//   00check.log      R CMD check's verdict and every failing section
//   00install.out    the build log for that platform
//   *-Ex.Rout        the example transcript (.fail when examples errored)
//   tests/*.Rout     the test transcript (.Rout.fail when tests errored)
//   00BiocCheck.log  BiocCheck's report, on the bioc-checks config
//   build.log        wasm builds
//
// These expire with the artifact — the observation's _expires is the deadline,
// ~100 days out — so a missed one is unrecoverable, exactly like a job log.
//
// The artifact is a zip holding up to 7.6MB of built package around ~65KB of that
// text (measured across 24 jobs: mean 65KB, max 356KB). Fetching them whole would
// be ~11GB/day, so only the text entries are pulled: HEAD for the length, one
// range for the central directory at the end, one per wanted entry. The blob host
// the API redirects to honours ranges but NOT the suffix form — `bytes=-65536`
// comes back 200 with the entire file — which is why the length is looked up
// rather than assumed.
const ZIP_TAIL = 64 * 1024;
// A local file header repeats the name and carries its own extra field, so the
// data does not begin where the central directory alone can say. Over-fetching by
// this much and reading the real lengths costs ~1KB an entry against a second
// round trip for every one of them.
export const ZIP_HEADER_SLACK = 1024;
// Upstream text, so it needs a ceiling: one pathological transcript must not take
// down the isolate that is also running poll and observe.
const MAX_LOG_BYTES = 4_000_000;

// Null for anything terminal: the API's 404/410 (expired, or never existed), an artifact with no
// length, a zip whose directory does not parse. Every other failure, at any hop, throws so the
// row is retried: a null there marks the job gone, and a skipped entry saves it partial, done.
export async function fetchCheckLogs(
  universe: string, artifact: string, token: string, f: typeof fetch,
): Promise<Record<string, string> | null> {
  // The API answers 302 to a signed blob URL, and that URL — not the API — is
  // what serves ranges, so the hop is taken by hand instead of followed.
  const res = await f(
    `https://api.github.com/repos/r-universe/${universe}/actions/artifacts/${artifact}/zip`,
    { headers: ghHeaders(token), redirect: "manual" }
  );
  if (res.status === 403 && res.headers.get("x-ratelimit-remaining") === "0")
    throw new Error("rate limited");
  // 404/410 is terminal — the artifact expired or never existed — and the cursor
  // should move past it. Anything else without a redirect is NOT terminal, and
  // must throw: a silent null there would march the cursor through the whole
  // backlog marking every job unavailable, burning the one chance to capture it.
  if (res.status === 404 || res.status === 410) return null;
  const url = res.headers.get("location");
  if (!url) throw new Error(`artifact ${artifact}: no redirect (HTTP ${res.status})`);

  const head = await f(url, { method: "HEAD" });
  if (!head.ok) throw new Error(`artifact ${artifact}: HEAD HTTP ${head.status}`);
  const total = Number(head.headers.get("content-length") ?? 0);
  if (!total) return null;

  const from = Math.max(0, total - ZIP_TAIL);
  const tail = await f(url, { headers: { range: `bytes=${from}-${total - 1}` } });
  if (!tail.ok) throw new Error(`artifact ${artifact}: directory HTTP ${tail.status}`);
  const entries = parseZipCentral(new Uint8Array(await tail.arrayBuffer()), from);
  if (!entries) return null;

  const logs: Record<string, string> = {};
  for (const e of entries) {
    if (!isLogEntry(e.name) || e.size > MAX_LOG_BYTES) continue;
    const end = Math.min(total - 1, e.offset + 30 + ZIP_HEADER_SLACK + e.compressed);
    const part = await f(url, { headers: { range: `bytes=${e.offset}-${end}` } });
    if (!part.ok) throw new Error(`artifact ${artifact}: ${e.name} HTTP ${part.status}`);
    const buf = new Uint8Array(await part.arrayBuffer());
    const data = zipData(buf, e);
    if (!data) continue; // slack was not enough
    const bytes = new Uint8Array(await new Response(data).arrayBuffer());
    // Flattened: "GeneGA.Rcheck/00check.log" and "tests/testthat.Rout.fail" are
    // unambiguous by basename, and the .Rcheck prefix is just the package name.
    logs[e.name.split("/").pop()!] = new TextDecoder().decode(bytes);
  }
  return logs;
}

// The stored size when saved, null when it is gone upstream. Throws as captureLog does.
export async function captureCheck(
  bucket: R2Bucket, universe: string, job: string, artifact: string, token: string, f: typeof fetch,
): Promise<number | null> {
  const logs = await fetchCheckLogs(universe, artifact, token, f);
  if (!logs || !Object.keys(logs).length) return null;
  return (await bucket.put(captureKey("check", universe, job), await gzip(JSON.stringify(logs)), {
    httpMetadata: { contentType: "application/json", contentEncoding: "gzip" },
  })).size;
}

// ---------- build manifest ----------
// The job log is the only place a build's inputs are written down: the image it
// ran in, and the resolved version of every dependency it installed. Nothing else
// has them — r-universe's _rundeps is names without versions, and the check
// artifact records only the R revision and the OS. That makes this the difference
// between "the check failed" and "the check can be re-run", since a check that
// broke without the package changing broke because a dependency moved.
//
// Bioconductor's build system publishes the equivalent per builder as
// R-instpkgs.html — and 404s it as soon as a release is archived, so the versions
// behind an archived report are already unrecoverable there.
//
// Extracted once at capture rather than left in place, because the alternative is
// every consumer regexing a log that runs to 9MB.
export type BuildManifest = { image?: string; repos: string[]; deps: Record<string, string> };

// Holds only the stretches between long lines, never a list of all lines: a package can print millions.
export function withoutLongLines(text: string, max = 2_000): string {
  let kept = "", from = 0;
  for (let at = 0; at < text.length;) {
    let end = text.indexOf("\n", at);
    if (end < 0) end = text.length;
    if (end - at > max) {
      kept += text.slice(from, at);
      from = end + 1;
    }
    at = end + 1;
  }
  return kept + text.slice(from);
}

export function buildManifest(log: string): BuildManifest {
  // What is looked for stands on short lines, and the patterns below take time quadratic in a line's length:
  // hours, for one of 8 MB that a package made for it.
  log = withoutLongLines(log);
  // Name and digest are captured independently: a job pulls one image, and the
  // "Digest:" line docker prints does not repeat the name next to it.
  const image = /((?:ghcr|docker)\.io\/[a-z0-9._\-/]+):[a-z0-9._-]+/i.exec(log)?.[1];
  const digest = /Digest: (sha256:[a-f0-9]{64})/.exec(log)?.[1];
  // Windows and macOS jobs run on GitHub-hosted runners rather than in a
  // container, so there is no digest to pin. The runner image name and version
  // are the closest equivalent GitHub publishes, and without this half the jobs
  // would record no environment at all.
  const runner = /\bImage: (\S+)[\s\S]{0,400}?\bVersion: (\S+)/.exec(log);
  const deps: Record<string, string> = {};
  const repos = new Set<string>();
  // Dependencies arrive as plain package downloads, so each URL carries both the
  // resolved version and the repo it resolved from. The repo matters on its own:
  // p3m's ".../latest" is a moving snapshot, so it pins nothing and the versions
  // here are the only record of what "latest" meant that day.
  //
  // All three layouts, because only Linux installs from source. Windows and macOS
  // pull binaries out of bin/{windows,macosx}/…/contrib/{r}/ as .zip and .tgz, and
  // matching src/contrib alone missed 52% of jobs — the half where a
  // platform-specific failure most needs to know what it was built against.
  for (const m of log.matchAll(
    // The optional directory after contrib/ is the R minor, which only the binary
    // layouts carry: src/contrib/pkg.tar.gz but bin/windows/contrib/4.7/pkg.zip.
    /(https?:\/\/[\w.\-/]+?)\/(?:src|bin)\/[\w.\-/]*?contrib\/(?:[\w.]+\/)?([A-Za-z][\w.]*)_([0-9][\w.\-]*)\.(?:tar\.gz|tgz|zip)/g
  )) {
    repos.add(m[1]);
    deps[m[2]] = m[3];
  }
  const pin = image && digest ? `${image}@${digest}` : runner ? `${runner[1]}@${runner[2]}` : undefined;
  return { ...(pin ? { image: pin } : {}), repos: [...repos].sort(), deps };
}

// ---------- zip central directory ----------
// A zip's index sits at the END of the file, which is what makes fetching part of
// one possible: read the last slab, find the end-of-central-directory record, and
// every entry's name, size and byte offset falls out without touching the rest. A
// GHA check artifact is up to 7.6MB of built package tarball wrapped around ~65KB
// of logs, and the logs are the only part worth keeping.
//
// ponytail: no zip64. Offsets go 0xFFFFFFFF past 4GB or 65,535 entries, and these
// artifacts are single-digit MB with under ten files. Add it if that ever changes.
export type ZipEntry = { name: string; method: number; compressed: number; size: number; offset: number };

// `tailStart` is the absolute offset `tail` begins at, so a directory that fell
// outside the slab can be detected rather than misread. Null means "fetch more".
export function parseZipCentral(tail: Uint8Array, tailStart: number): ZipEntry[] | null {
  const dv = new DataView(tail.buffer, tail.byteOffset, tail.byteLength);
  const u16 = (p: number) => dv.getUint16(p, true);
  const u32 = (p: number) => dv.getUint32(p, true);
  let eocd = -1;
  // Scanning backwards finds the real record first when a stored file happens to
  // contain the signature bytes.
  for (let p = tail.length - 22; p >= 0; p--)
    if (u32(p) === 0x06054b50) { eocd = p; break; }
  if (eocd < 0) return null;
  const cdSize = u32(eocd + 12);
  const start = u32(eocd + 16) - tailStart;
  if (start < 0 || start + cdSize > tail.length) return null;
  const entries: ZipEntry[] = [];
  const dec = new TextDecoder();
  let p = start;
  while (p + 46 <= start + cdSize && u32(p) === 0x02014b50) {
    const n = u16(p + 28);
    entries.push({
      name: dec.decode(tail.subarray(p + 46, p + 46 + n)),
      method: u16(p + 10),
      compressed: u32(p + 20),
      size: u32(p + 24),
      offset: u32(p + 42),
    });
    p += 46 + n + u16(p + 30) + u16(p + 32); // + extra field + comment
  }
  return entries;
}

// An entry's bytes, unpacked as they are read, from `buf`, which starts at its local header. Null when
// buf ends before the entry does.
export function zipData(buf: Uint8Array, e: ZipEntry): ReadableStream<Uint8Array> | null {
  const start = 30 + (buf[26] | (buf[27] << 8)) + (buf[28] | (buf[29] << 8));
  if (start + e.compressed > buf.length) return null;
  const data = new Response(buf.slice(start, start + e.compressed)).body!;
  return e.method === 0 ? data : data.pipeThrough(new DecompressionStream("deflate-raw"));
}

// Everything that is not the built package. The tarball is ~99% of an artifact's
// bytes and, for anything that propagated, is already in the CAS; the rest is text
// worth keeping whatever upstream adds to it next — today that is 00check.log,
// 00install.out, 00BiocCheck.log, output.log, build.log and the *.Rout transcripts.
export const isLogEntry = (name: string) =>
  !name.endsWith("/") && !/\.(tar\.gz|tgz|zip)$/i.test(name);

// ---------- subrequests ----------
// Workers Paid allows 10,000 subrequests an invocation (limits.subrequests is not set in
// wrangler.jsonc; developers.cloudflare.com/workers/platform/limits, read 2026-11-26), and every
// fetch, every hop of a redirect it follows, and every R2 call counts. Past the limit the Worker
// throws, so a drain is given a budget and stops short of it.
export const SUBREQUESTS = 10_000;
// Left for what the budget cannot see: the database sockets and the drain's own bookkeeping.
export const SUBREQUEST_MARGIN = 500;
// A drain's budget when none is given: the default 50 logs (6 each) and 50 checks (~15 each) fit.
export const DRAIN_SUBREQUESTS = 1_500;
// The most a log held as text can spend (R2 head, the API and its redirect, the put, the
// manifest's put; one already in the bucket, its head, the manifest's and, a failed build's, a get of
// its first lines), claimed before starting it so it never stops between writing the log and its manifest.
// A streamed log's multipart upload is claimed once its length is known (captureLog's `left`). A
// check writes only at the end, so one stopped part way leaves nothing behind.
const LOG_SUBREQUESTS = 6;

export class OutOfSubrequests extends Error {}

// `bucket` (and the multipart uploads it creates) and `f`, counted against `cap`: a call that would
// pass it throws OutOfSubrequests instead of being made. An upload's abort is counted but always
// sent, so that running out part way leaves no upload behind; SUBREQUEST_MARGIN covers it.
// ponytail: a followed redirect is charged as two subrequests; GitHub's and r2.ropensci.org's
// are one hop. Charge more if a longer chain ever shows up.
export function metered(bucket: R2Bucket, f: typeof fetch, cap = Infinity) {
  let used = 0;
  const take = (n: number) => {
    if (used + n > cap) throw new OutOfSubrequests(`subrequest budget of ${cap} spent`);
    used += n;
  };
  const counted = <T extends object>(on: T): T => new Proxy(on, {
    get(t, p) {
      const v = Reflect.get(t, p);
      return typeof v !== "function" ? v : async (...a: unknown[]) => {
        if (p === "abort") used++;
        else take(1);
        const r = await v.apply(t, a);
        return p === "createMultipartUpload" ? counted(r) : r;
      };
    },
  });
  return {
    bucket: counted(bucket),
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      take(init?.redirect === "manual" ? 1 : 2);
      return f(input, init);
    }) as typeof fetch,
    used: () => used,
    left: () => cap - used,
  };
}

// ---------- the queue ----------

// `env` is the build environment read from a log, which has no row of its own.
const CAPTURE_PATHS = { log: ["logs", "txt"], check: ["checks", "json"], env: ["builds", "json"] } as const;
export type CaptureKind = keyof typeof CAPTURE_PATHS;
export const captureKey = (kind: CaptureKind, universe: string, job: string) =>
  `${CAPTURE_PATHS[kind][0]}/${universe}/${job}.${CAPTURE_PATHS[kind][1]}`;

type Claimed = {
  builder: string; universe: string; job: string; kind: "log" | "check"; artifact: string | null;
  failure: boolean;   // the job is a failed build's, whose Bioconductor version its log decides
};
// touched: the (bioc_version, repo) pairs whose checks.json lists a failed build this drain gave
// its Bioconductor version, which are due for it.
type Counts = { done: number; gone: number; present: number; touched: [string, string][] };
export type DrainResult =
  | { status: "skipped"; reason: string }
  | (Counts & { status: "drained" })
  | (Counts & { status: "stopped"; stopped: { universe: string; job: string; kind: string; error: string } })
  | (Counts & { status: "out_of_subrequests"; released: number });

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

// Due rows of one kind, failed builds' logs first (a failure is listed under no version until its
// log is read, and has no expiry), then soonest upstream expiry, leased to this drain for ten
// minutes so a concurrent drain skips them. Every later write to a row requires the drain's lease
// and a pending status, so a drain that outlived its lease, after another drain or an import
// settled the row, changes nothing.
// ponytail: a lease, not a transaction held across the GitHub calls; a drain that dies leaves
// its rows to whichever drain runs after the lease.
async function claim(sql: Sql, lease: string, kind: "log" | "check", n: number): Promise<Claimed[]> {
  const rows = await sql`update capture_queue q set lease = ${lease}, next_attempt_at = now() + interval '10 minutes'
    from (select builder, universe, job, kind from capture_queue
      where status = 'pending' and builder = 'r-universe' and kind = ${kind} and next_attempt_at <= now()
      order by ${kind === "log" ? sql`exists (select 1 from job_runs r where r.failure
          and (r.builder, r.universe, r.job) = (capture_queue.builder, capture_queue.universe, capture_queue.job)) desc,` : sql``}
        expires_at nulls last, next_attempt_at limit ${n} for update skip locked) c
    where (q.builder, q.universe, q.job, q.kind) = (c.builder, c.universe, c.job, c.kind)
    returning q.builder, q.universe, q.job::text as job, q.kind, q.artifact, q.expires_at,
      exists (select 1 from job_runs r where (r.builder, r.universe, r.job) = (q.builder, q.universe, q.job)
        and r.failure) as failure`;
  const due = (r: { expires_at?: Date | null; failure?: boolean }) =>
    kind === "log" && r.failure ? -Infinity : r.expires_at ? +r.expires_at : Infinity;
  return [...rows].sort((a, b) => due(a) - due(b)) as unknown as Claimed[];
}

// At most `logs` logs and `checks` checks, within `budget` subrequests. Saved: done. Already in
// BUCKET (the operator copied the current registry's captures in): done, without asking GitHub.
// Gone upstream: gone. Any other failure, a rate limit included, stops the drain: that row backs
// off (15 minutes doubling per attempt, at most a day) and the rest of the batch is released for
// the next drain. The budget running out releases what is left too, without counting an attempt.
export async function drain(
  env: Pick<Env, "BUCKET" | "GITHUB_TOKEN">, sql: Sql,
  opts: { logs?: number; checks?: number; budget?: number; fetch?: typeof fetch } = {},
): Promise<DrainResult> {
  // Trimmed because the obvious way to set this secret — piping `gcloud secrets
  // versions access` into `wrangler secret put` — stores the trailing newline,
  // and a header value containing one throws "Invalid header value" on every fetch.
  const token = env.GITHUB_TOKEN?.trim();
  if (!token) return { status: "skipped", reason: "no GITHUB_TOKEN" };
  const m = metered(env.BUCKET, opts.fetch ?? fetch, opts.budget ?? DRAIN_SUBREQUESTS);
  const lease = crypto.randomUUID();
  const batch = [
    ...await claim(sql, lease, "log", opts.logs ?? LOGS_PER_TICK),
    ...await claim(sql, lease, "check", opts.checks ?? CHECKS_PER_TICK),
  ];
  const n = { done: 0, gone: 0, present: 0 };
  const touched = new Map<string, [string, string]>();
  const counts = () => ({ ...n, touched: [...touched.values()] });
  let versions: BiocVersion[] | undefined;
  // What this drain still holds, back to due now.
  const release = async () => (await sql`update capture_queue set lease = null, next_attempt_at = now()
    where lease = ${lease} and status = 'pending'`).count;
  for (const c of batch) {
    const mine = sql`builder = ${c.builder} and universe = ${c.universe} and job = ${c.job} and kind = ${c.kind}
      and lease = ${lease} and status = 'pending'`;
    if (c.kind === "log" && m.left() < LOG_SUBREQUESTS)
      return { status: "out_of_subrequests", ...counts(), released: await release() };
    try {
      const key = captureKey(c.kind, c.universe, c.job);
      let log: string | null = null, bytes: number | null = null, env_bytes: number | null = null;
      const have = await m.bucket.head(key);
      if (have) {
        bytes = have.size;
        if (c.kind === "log") env_bytes = (await m.bucket.head(captureKey("env", c.universe, c.job)))?.size ?? null;
      } else if (c.kind === "log") {
        const got = await captureLog(m.bucket, c.universe, c.job, token, m.fetch, m.left);
        if (got) ({ text: log, bytes, env_bytes } = got);
      } else if (c.artifact !== null) bytes = await captureCheck(m.bucket, c.universe, c.job, c.artifact, token, m.fetch);
      const saved = have ? "present" : bytes !== null && "done";
      // A failed build's Bioconductor version, from its own log: the branch the log names, only
      // when the log's commit is the failure's. Otherwise unknown (null).
      if (saved && c.kind === "log" && c.failure) {
        log ??= (await readHead(m.bucket, key, LOG_HEAD)) ?? "";
        const { ref, branch } = logBuild(log, c.universe);
        versions ??= await biocVersions(sql);
        const v = branchVersion(branch ?? undefined, versions) ?? null;
        const repos = await sql.begin(async (tx) => {
          const run = tx`builder = ${c.builder} and universe = ${c.universe} and job = ${c.job} and failure`;
          const [was] = await tx`select bioc_version from job_runs where ${run} for update`;
          const set = await tx`update job_runs set bioc_version = case when commit = ${ref} then ${v}::text end
            where ${run} returning package, bioc_version`;
          // Its repository as checkRows places it: that checks.json now lists the failure.
          const found: [string, string][] = [];
          for (const { package: pkg, bioc_version } of set)
            if (pkg && bioc_version)
              for (const row of await checkRows(tx, bioc_version, null, pkg)) found.push([bioc_version, row.repo]);
          if (set.length && set[0].bioc_version !== was.bioc_version) await markDue(tx, "all");
          return found;
        }) as [string, string][];
        for (const r of repos) touched.set(r.join("\0"), r);
      }
      await sql`update capture_queue set status = ${saved ? "done" : "gone"}, done_at = now(), last_error = null,
        bytes = ${bytes}, env_bytes = ${env_bytes}, lease = null where ${mine}`;
      n[saved || "gone"]++;
    } catch (e) {
      if (e instanceof OutOfSubrequests) return { status: "out_of_subrequests", ...counts(), released: await release() };
      const error = message(e);
      await sql`update capture_queue set attempts = attempts + 1, last_error = ${error}, lease = null,
        next_attempt_at = now() + least(interval '15 minutes' * power(2, least(attempts, 7)), interval '1 day')
        where ${mine}`;
      await release();
      return { status: "stopped", ...counts(), stopped: { universe: c.universe, job: c.job, kind: c.kind, error } };
    }
  }
  return { status: "drained", ...counts() };
}

// ---------- sizes of what was stored before they were recorded ----------

// Pages of one kind's objects listed from the bucket, and their sizes written to the capture_queue rows that
// have another or none (#386). Changes nothing else, and is safe to repeat. `unmatched`: objects of no row.
// `next` is where to go on, null at the end.
export async function recordSizes(
  bucket: R2Bucket, sql: Sql, kind: CaptureKind, opts: { after?: string; pages: number },
): Promise<{ listed: number; updated: number; unmatched: number; next: string | null }> {
  const [dir, ext] = CAPTURE_PATHS[kind], out = { listed: 0, updated: 0, unmatched: 0, next: opts.after ?? null };
  const key = new RegExp(`^${dir}/([^/]+)/(\\d{1,15})\\.${ext}$`), column = kind === "env" ? sql`env_bytes` : sql`bytes`;
  // A pushed build's captures are kept under its builder's id in the universe's place.
  const same = sql`q.universe = x.universe and q.job = x.job and q.kind = ${kind === "check" ? "check" : "log"}
    and q.builder in ('r-universe', x.universe)`;
  for (let i = 0; i < opts.pages; i++) {
    const page = await bucket.list({ prefix: `${dir}/`, cursor: out.next ?? undefined });
    const rows = page.objects.flatMap((o) => {
      const m = key.exec(o.key);
      return m ? [{ universe: m[1], job: m[2], size: o.size }] : [];
    });
    const [n] = await sql`with x as (select * from jsonb_to_recordset(${sql.json(rows)}) as x(universe text, job bigint, size bigint)),
      up as (update capture_queue q set ${column} = x.size from x
        where ${same} and q.${column} is distinct from x.size returning 1)
      select (select count(*) from up)::int as updated, (select count(*) from x where not exists (select 1 from capture_queue q
        where ${same}))::int as matchless`;
    out.listed += page.objects.length;
    out.updated += n.updated;
    out.unmatched += n.matchless + page.objects.length - rows.length;
    out.next = page.truncated ? page.cursor : null;
    if (!out.next) break;
  }
  return out;
}
