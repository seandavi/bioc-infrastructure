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

/** A file's bytes, whole or one byte range; null if they are missing. */
export async function open(
  bucket: R2Bucket,
  sha256: string,
  range?: { offset: number; length: number },
): Promise<R2ObjectBody | null> {
  return bucket.get(`cas/${sha256}`, range ? { range } : undefined);
}
