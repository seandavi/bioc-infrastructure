// TEMPORARY (#322): a one-time import of a version's data/annotation from bioconductor.org, the
// exception to the no-seeding decision (#261). Only master builds annotation packages until
// our own builders do (#289), so the registry copies master.bioconductor.org's tarballs as
// they are: origin "bioconductor", the source URL on the stored object, no build record, no commit.
// A real build of that version or a newer one replaces an import through publish(); nothing here
// ever replaces a real build. Delete this file, its route and its README section when /status
// counts no origin "bioconductor" publications in the live releases.
import { createHash } from "node:crypto";
import type { Sql } from "postgres";
import type { Env } from "./db.ts";
import { parseDcf } from "./dcf.ts";
import { R_VER, verGt } from "./gate.ts";
import { fixedLength, ingestSource, storeObject } from "./ingest.ts";
import { publish, putCasObject } from "./store.ts";

export const IMPORT_REPO = "data/annotation";
// R2's limit for one put, in decimal bytes so it holds under either reading of "5 GB". A larger
// tarball (four in 3.25, about 6 GB each) goes up in parts of PART_BYTES.
export const MAX_PUT_BYTES = 5_000_000_000;
const PART_BYTES = 512 * 1024 * 1024;
type Sizes = { maxPut: number; partBytes: number };

export type ImportResult = { status: "absent" } | {
  status: "partial" | "done";
  imported: { package: string; version: string }[];
  reused: number;             // of those, published from bytes already stored, without a download
  downloaded: number;
  failed: { package: string; error: string }[];
  remaining: number;          // packages after `next` not attempted because the limit ran out
  next: string | null;        // the last package attempted: pass it as `after` to move on
  touched: [string, string][];
};

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

// `body` (`size` bytes) into `key` as a multipart upload, each part a slice of the one stream,
// so nothing is held but a chunk. R2 verifies no sha256 on a multipart object, so the bytes are
// hashed on the way and the upload is aborted, leaving no object, unless they are `sha256`.
// ponytail: no stall deadline, unlike storeObject(); a stalled call hangs until the operator
// stops it, and the next call starts the package over.
async function putParts(
  bucket: R2Bucket, key: string, body: ReadableStream<Uint8Array>, size: number, sha256: string, partBytes: number,
): Promise<void> {
  const src = body.getReader(), hash = createHash("sha256");
  let carry: Uint8Array | undefined;
  const slice = (len: number) => {
    let left = len;
    return new ReadableStream<Uint8Array>({
      async pull(c) {
        let v = carry;
        carry = undefined;
        if (!v) {
          const r = await src.read();
          if (r.done) return c.error(new Error(`${key}: the second fetch ended early`));
          v = r.value;
        }
        if (v.length > left) {
          carry = v.subarray(left);
          v = v.subarray(0, left);
        }
        left -= v.length;
        hash.update(v);
        c.enqueue(v);
        if (!left) c.close();
      },
    });
  };
  const up = await bucket.createMultipartUpload(key);
  try {
    const parts: R2UploadedPart[] = [];
    for (let n = 1, done = 0; done < size; n++) {
      const len = Math.min(partBytes, size - done);
      parts.push(await up.uploadPart(n, fixedLength(slice(len), len)));
      done += len;
    }
    const got = hash.digest("hex");
    if (got !== sha256 || carry?.length || !(await src.read()).done)
      throw new Error(`${key}: the second fetch is not the bytes the first one hashed`);
    await up.complete(parts);
  } catch (e) {
    await up.abort().catch(() => {});
    await src.cancel().catch(() => {});
    throw e;
  }
}

// The bytes at `url` into cas/{sha256}, streamed twice and never held: once to hash them
// (PACKAGES gives an md5, checked here, but no sha256), then into R2. An md5 mismatch stores
// nothing.
async function storeUrl(
  bucket: R2Bucket, sql: Sql, url: string, f: typeof fetch, md5: string | undefined, sizes: Sizes,
): Promise<string> {
  if (!md5) throw new Error(`${url}: PACKAGES has no MD5sum`);
  const res = await f(url);
  if (!res.ok || !res.body) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`${url}: HTTP ${res.status}`);
  }
  const sha = createHash("sha256"), m = createHash("md5");
  let size = 0;
  const r = res.body.getReader();
  for (;;) {
    const { done, value } = await r.read();
    if (done) break;
    size += value.length;
    sha.update(value);
    m.update(value);
  }
  const sha256 = sha.digest("hex"), got = m.digest("hex");
  if (md5.toLowerCase() !== got) throw new Error(`${url}: md5 is ${got}, PACKAGES says ${md5}`);
  const again = async () => {
    const res = await f(url);
    if (!res.ok || !res.body) throw new Error(`${url}: HTTP ${res.status} on the second fetch`);
    return res.body;
  };
  // One put, which R2 verifies against the sha256.
  if (size <= sizes.maxPut)
    await storeObject(bucket, sql, sha256, async () => ({ body: await again(), size }), url);
  else if (!(await sql`select 1 from cas_objects where sha256 = ${sha256}`).length) {
    await putParts(bucket, `cas/${sha256}`, await again(), size, sha256, sizes.partBytes);
    await putCasObject(sql, { sha256, md5: got, size_bytes: size, source_url: url });
  }
  return sha256;
}

// An object already stored for this package and version (3.25's annotation is almost all 3.24's
// bytes), matched by PACKAGES' md5 and the size master reports for the file. Any mismatch, or no
// size, is null: the caller downloads and verifies as for a new file.
async function stored(sql: Sql, url: string, f: typeof fetch, p: Record<string, string>): Promise<string | null> {
  if (!p.MD5sum) return null;
  const rows = await sql`select c.sha256, c.size_bytes::float8 as size from package_versions v
    join cas_objects c on c.sha256 = v.src_sha256
    where v.package = ${p.Package} and v.version = ${p.Version} and c.md5 = ${p.MD5sum.toLowerCase()}`;
  if (!rows.length) return null;
  const head = await f(url, { method: "HEAD" });
  await head.body?.cancel().catch(() => {});
  const len = head.ok ? head.headers.get("content-length") : null;
  return (len && rows.find((r) => r.size === Number(len))?.sha256) || null;
}

// At most `limit` packages of master.bioconductor.org's PACKAGES for (bioc_version, data/annotation),
// in name order after `after`, that the version does not publish at that version or newer, in
// any repository. A current publication from a real build is never touched, whatever its
// version; an older import is replaced. The candidates are recomputed from the database on every
// call, so the import resumes where it stopped, and a call that finds nothing left does nothing.
// One package failing is reported and skipped; pass `next` as `after` to move past it.
export async function importLegacy(
  env: Pick<Env, "BUCKET">, sql: Sql, bioc_version: string,
  opts: { limit?: number; after?: string; fetch?: typeof fetch; sizes?: Sizes } = {},
): Promise<ImportResult> {
  const f = opts.fetch ?? fetch, limit = opts.limit ?? 5, after = opts.after ?? "";
  const sizes = opts.sizes ?? { maxPut: MAX_PUT_BYTES, partBytes: PART_BYTES };
  // master.bioconductor.org: bioconductor.org lacks most 3.25 annotation tarballs (#322).
  const base = `https://master.bioconductor.org/packages/${bioc_version}/${IMPORT_REPO}/src/contrib`;
  const res = await f(`${base}/PACKAGES`);
  if (res.status === 404) {
    await res.body?.cancel().catch(() => {});
    return { status: "absent" };
  }
  if (!res.ok) throw new Error(`${base}/PACKAGES: HTTP ${res.status}`);
  const cur = new Map((await sql`select package, version, origin from publications
    where bioc_version = ${bioc_version} and superseded_at is null`).map((r) => [r.package as string, r]));
  // ponytail: read once per call, not under publish()'s lock. A real build of an older version
  // published between this read and an import's publish() would be superseded by it; none exists
  // for annotation until our own builders do them (#289), whose builds replace imports anyway.
  const wanted = (p: Record<string, string>) => {
    const c = cur.get(p.Package);
    return !c || (c.origin === "bioconductor" && verGt(p.Version, c.version));
  };
  // Code-unit order, as Postgres "C" and R's C locale sort these ASCII names.
  const todo = parseDcf(await res.text())
    .filter((p) => p.Package && R_VER.test(p.Version ?? "") && p.Package > after && wanted(p))
    .sort((a, b) => (a.Package < b.Package ? -1 : 1));
  const batch = todo.slice(0, limit);

  const imported: { package: string; version: string }[] = [];
  const failed: { package: string; error: string }[] = [];
  let reused = 0;
  for (const p of batch) {
    try {
      const url = `${base}/${p.Package}_${p.Version}.tar.gz`;
      const have = await stored(sql, url, f, p);
      const src_sha256 = have ?? await storeUrl(env.BUCKET, sql, url, f, p.MD5sum, sizes);
      await ingestSource(env.BUCKET, sql, src_sha256, {}, { package: p.Package, version: p.Version });
      await publish(sql, {
        bioc_version, repo: IMPORT_REPO, src_sha256, origin: "bioconductor", bioccheck: null, archs: [],
      });
      imported.push({ package: p.Package, version: p.Version });
      if (have) reused++;
    } catch (e) {
      failed.push({ package: p.Package, error: message(e) });
    }
  }
  const remaining = todo.length - batch.length;
  return {
    status: remaining ? "partial" : "done", imported, reused, downloaded: imported.length - reused, failed, remaining,
    next: batch.at(-1)?.Package ?? (opts.after || null),
    touched: imported.length ? [[bioc_version, IMPORT_REPO]] : [],
  };
}
