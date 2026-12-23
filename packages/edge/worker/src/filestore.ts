/**
 * The registry's package files, by their pointers: the only code in this
 * Worker that reads `pkg/` or `cas/` in the bioc-registry bucket. The key
 * contract (pointer layout, metadata, `cas/{sha256}`) is
 * https://seandavi.github.io/bioc-infrastructure/bucket-keys.html#package-file-pointers
 *
 * A `path` is the public path below /packages/:
 * "3.24/bioc/src/contrib/limma_3.61.0.tar.gz".
 */

export interface PackageFile {
  sha256: string;
  size: number;
  /** r-universe, or bioconductor for a copy from bioconductor.org. */
  origin: string;
  /** The bytes at this numbered-version path never change. */
  immutable: boolean;
}

const SHA256 = /^[0-9a-f]{64}$/;

/** The file served at `path`, or null. A pointer whose metadata is not well formed is no file. */
export async function resolve(bucket: R2Bucket, path: string): Promise<PackageFile | null> {
  const m = (await bucket.head(`pkg/${path}`))?.customMetadata;
  if (!m || !SHA256.test(m.sha256 ?? "") || !/^\d+$/.test(m.size ?? "")) return null;
  return { sha256: m.sha256, size: Number(m.size), origin: m.origin ?? "", immutable: m.immutable === "true" };
}

/**
 * The sha256 of a package's current source in a repository ("3.24/bioc"), or
 * null. Its file name has the version, which a document's path does not, so
 * this lists instead of a head: no package name has a "_", so the prefix
 * matches this package only.
 *
 * ponytail: a LIST per document, dearer than a head and not cached here. Fine
 * for dev; for production's 2M a week, have the registry write a pointer
 * keyed by package.
 */
export async function listSource(bucket: R2Bucket, repo: string, pkg: string): Promise<string | null> {
  // workers-types leaves `include` out of R2ListOptions; the runtime needs it to return the metadata.
  const opts = { prefix: `pkg/${repo}/src/contrib/${pkg}_`, include: ["customMetadata"] } as R2ListOptions;
  const objects = [...(await bucket.list(opts)).objects];
  // Two only while a new version replaces the old one: the pointer written last.
  objects.sort((a, b) => b.uploaded.getTime() - a.uploaded.getTime());
  const sha256 = objects[0]?.customMetadata?.sha256 ?? "";
  return SHA256.test(sha256) ? sha256 : null;
}

/** A file's bytes, whole or one byte range; null if they are missing. */
export async function open(
  bucket: R2Bucket,
  sha256: string,
  range?: { offset: number; length: number },
): Promise<R2ObjectBody | null> {
  return bucket.get(`cas/${sha256}`, range ? { range } : undefined);
}
