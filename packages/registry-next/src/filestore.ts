// The package-file pointers: one empty R2 object per servable package file, at
// pkg/{bioc_version}/{repo}/{path under the repository}, whose custom metadata names its bytes in
// cas/{sha256}. A reader resolves a public path with one head() and opens cas/{sha256}, without
// parsing an index. The key contract is in the docs site's bucket-keys page; this module is the
// only code here that writes or reads pkg/.
//
// A `path` is the public path below /packages/: "3.24/bioc/src/contrib/limma_3.61.0.tar.gz".
import { settled } from "./lease.ts";

export type PackageFile = {
  sha256: string;
  size: number;
  origin: string;      // the publication's origin: r-universe, a builder of ours, or bioconductor for a seed
  immutable: boolean;  // its bytes never change at this path; false for a seed, which a build replaces
};

const PREFIX = "pkg/";
const SHA256 = /^[0-9a-f]{64}$/;

// Custom metadata is strings only.
const toMeta = (f: PackageFile): Record<string, string> =>
  ({ sha256: f.sha256, size: String(f.size), origin: f.origin, immutable: String(f.immutable) });

const fromMeta = (m: Record<string, string> | undefined): PackageFile | null =>
  m && SHA256.test(m.sha256 ?? "") && /^\d+$/.test(m.size ?? "")
    ? { sha256: m.sha256, size: Number(m.size), origin: m.origin ?? "", immutable: m.immutable === "true" }
    : null;

export async function publishFile(bucket: R2Bucket, path: string, file: PackageFile): Promise<void> {
  await bucket.put(PREFIX + path, "", { customMetadata: toMeta(file) });
}

export async function unpublishFile(bucket: R2Bucket, paths: string | string[]): Promise<void> {
  const keys = [paths].flat().map((p) => PREFIX + p);
  // R2 deletes at most 1000 keys a call.
  for (let i = 0; i < keys.length; i += 1000) await bucket.delete(keys.slice(i, i + 1000));
}

// The file served at `path`, or null. A pointer whose metadata is not well formed is no file.
export async function resolveFile(bucket: R2Bucket, path: string): Promise<PackageFile | null> {
  return fromMeta((await bucket.head(PREFIX + path))?.customMetadata);
}

// Making the pointers under `prefix` ("3.24/bioc/") exactly `files` takes two calls, with the index
// files written between them: publishChanged() before, for what the new indexes name, and
// unpublishStale() after, for what the old ones did. So an index never names a file already gone,
// wherever a rewrite stops (#368). Both are only for the holder of the repository's lease (lease.ts, #369).
// Together they make at most `budget.pointers` changes (each may be one R2 call, and a Worker
// invocation has a subrequest limit); the budget is decremented by what was done, so callers can
// share one.

// Publishes the pointers that are missing or differ. Returns how many the budget left undone, and
// the paths with a pointer that are no longer in `files`. `hold` renews the lease, or throws when it is lost.
export async function publishChanged(
  bucket: R2Bucket, prefix: string, files: Map<string, PackageFile>, budget: { pointers: number },
  hold: () => Promise<unknown> = async () => {},
): Promise<{ left: number; stale: string[] }> {
  const have = new Map<string, Record<string, string> | undefined>();
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ prefix: PREFIX + prefix, cursor, include: ["customMetadata"] });
    for (const o of page.objects) have.set(o.key.slice(PREFIX.length), o.customMetadata);
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);

  const same = (a: Record<string, string> | undefined, b: Record<string, string>) =>
    !!a && Object.keys(b).every((k) => a[k] === b[k]) && Object.keys(a).length === Object.keys(b).length;
  const publish = [...files].filter(([p, f]) => !same(have.get(p), toMeta(f)));
  const now = publish.slice(0, Math.max(0, budget.pointers));
  budget.pointers -= now.length;
  // ponytail: one put per pointer, four in flight (the database's idle sockets share the
  // request's six connections, db.ts); R2 has no batch put.
  for (let i = 0; i < now.length; i += 4) {
    if (i % 400 === 0) await hold(); // thousands of them can take minutes
    await settled(now.slice(i, i + 4).map(([p, f]) => publishFile(bucket, p, f)));
  }
  return { left: publish.length - now.length, stale: [...have.keys()].filter((p) => !files.has(p)) };
}

// Unpublishes publishChanged()'s stale paths, once no index names them. Returns how many the budget
// left undone: all of them when it did not reach every new pointer.
export async function unpublishStale(bucket: R2Bucket, stale: string[], budget: { pointers: number }): Promise<number> {
  const gone = stale.slice(0, Math.max(0, budget.pointers));
  budget.pointers -= gone.length;
  await unpublishFile(bucket, gone);
  return stale.length - gone.length;
}
