// Text the registry archives is stored gzipped (#182): r-universe snapshots, job logs and check
// output. A bioc snapshot is 31 MB of JSON and 5 MB gzipped. Objects written before that stay as
// they are, so every reader here takes both forms.
//
// Two conventions, by who reads the object:
// - obs/ keys end in .gz, with no Content-Encoding: readers over the S3 API (DuckDB, rclone)
//   detect the compression from the name, and an HTTP client cannot undo it behind their back.
// - logs/ and checks/ keep their keys and are marked Content-Encoding: gzip in the object's HTTP
//   metadata: only this Worker's routes read them, and it decides per request how to send them.

import { Readable, pipeline } from "node:stream";
import { createGunzip, createGzip } from "node:zlib";
import type { Gunzip, Gzip } from "node:zlib";

const enc = new TextEncoder();

export async function gzip(data: string | Uint8Array): Promise<Uint8Array> {
  const body = new Blob([typeof data === "string" ? enc.encode(data) : data]).stream();
  return new Uint8Array(await new Response(body.pipeThrough(new CompressionStream("gzip"))).arrayBuffer());
}

// Bytes that are not (whole) gzip, and ones that unpack to more than their reader takes.
export class NotGzip extends Error {}
export class TooLong extends Error {}

// `body` through a node:zlib (de)compressor. Not Compression/DecompressionStream: workerd's take every write at
// once and hold what comes out (measured 2026-12-23), so a small body that unpacks to a gigabyte was in memory
// whole, however slowly it was read. These stop taking when nobody reads.
function through(body: ReadableStream<Uint8Array>, z: Gzip | Gunzip, max = Infinity): ReadableStream<Uint8Array> {
  pipeline(Readable.fromWeb(body as never), z, () => {});   // a failure of either reaches the reader below
  const chunks = z[Symbol.asyncIterator]();
  let size = 0;
  return new ReadableStream<Uint8Array>({
    async pull(c) {
      try {
        const { done, value } = await chunks.next();
        if (done) return c.close();
        if ((size += value.length) > max) throw new TooLong(`unpacks to over ${max} bytes`);
        c.enqueue(value);
      } catch (e) {
        z.destroy();
        throw /^Z_/.test((e as { code?: string }).code ?? "") ? new NotGzip((e as Error).message) : e;
      }
    },
    cancel() { z.destroy(); },
  }, { highWaterMark: 0 });
}

export const gunzip = (body: ReadableStream<Uint8Array>, max?: number) => through(body, createGunzip(), max);

const isGzip = (obj: R2Object) => obj.httpMetadata?.contentEncoding === "gzip";

// An observation's records, from either key form: obs/….json.gz (gzip) or obs/….json (plain).
export async function readObservation<T>(bucket: R2Bucket, key: string): Promise<T | null> {
  const obj = await bucket.get(key);
  if (!obj) return null;
  if (!key.endsWith(".gz")) return obj.json<T>();
  return new Response(gunzip(obj.body)).json() as Promise<T>;
}

// At most the first `n` bytes of a capture's text, null when there is none. A gzipped object
// cannot be read by range, so either form is streamed until `n` bytes and abandoned: one get.
export async function readHead(bucket: R2Bucket, key: string, n: number): Promise<string | null> {
  const obj = await bucket.get(key);
  if (!obj) return null;
  return new TextDecoder().decode(await take(isGzip(obj) ? gunzip(obj.body) : obj.body, n));
}

async function take(s: ReadableStream<Uint8Array>, n: number): Promise<Uint8Array> {
  const r = s.getReader(), out = new Uint8Array(n);
  let got = 0;
  while (got < n) {
    const { done, value } = await r.read();
    if (done) break;
    const v = value.subarray(0, n - got);
    out.set(v, got);
    got += v.length;
  }
  await r.cancel().catch(() => {});
  return out.subarray(0, got);
}

// Parts of a multipart upload must be at least 5 MiB, and R2 wants all but the last the same size.
export const PART_BYTES = 8 * 1024 * 1024;

// `body` gzipped into `key`, streamed: the compressed length is not known in advance, and R2's
// put() needs a stream of known length. Up to one part it is a single put; past that a multipart
// upload, aborted if anything fails. Returns the compressed size. `settle` is given the one call that makes
// the object appear, and may leave it out, with false.
export async function putGzipStream(
  bucket: R2Bucket, key: string, body: ReadableStream<Uint8Array>, httpMetadata: R2HTTPMetadata,
  partBytes = PART_BYTES, settle = async (store: () => Promise<unknown>): Promise<boolean> => { await store(); return true; },
): Promise<number> {
  const meta = { ...httpMetadata, contentEncoding: "gzip" };
  const r = through(body, createGzip()).getReader();
  const buf = new Uint8Array(partBytes);
  let pending: Uint8Array | undefined, eof = false;
  // The next part into buf, its length: under partBytes only at the end.
  const fill = async () => {
    let n = 0;
    while (n < partBytes) {
      if (!pending) {
        const x = await r.read();
        if (x.done) { eof = true; break; }
        pending = x.value;
      }
      const v = pending.subarray(0, partBytes - n);
      buf.set(v, n);
      n += v.length;
      pending = v.length < pending.length ? pending.subarray(v.length) : undefined;
    }
    return n;
  };
  // Whether the stream has nothing after a full buf, so that one put holds it all.
  const atEnd = async () => {
    if (eof || pending) return eof;
    const x = await r.read();
    if (x.done) eof = true;
    else pending = x.value;
    return eof;
  };
  let n = await fill();
  if (n < partBytes || await atEnd()) {
    await settle(() => bucket.put(key, buf.slice(0, n), { httpMetadata: meta }));
    return n;
  }
  const up = await bucket.createMultipartUpload(key, { httpMetadata: meta });
  try {
    const parts: R2UploadedPart[] = [];
    let size = 0;
    while (n) {
      parts.push(await up.uploadPart(parts.length + 1, buf.slice(0, n)));
      size += n;
      n = eof ? 0 : await fill();
    }
    if (!await settle(() => up.complete(parts))) await up.abort().catch(() => {});
    return size;
  } catch (e) {
    await up.abort().catch(() => {});
    await r.cancel().catch(() => {});
    throw e;
  }
}

// Whether a request's Accept-Encoding takes gzip (q above 0, by name or by *).
export function acceptsGzip(header: string | null | undefined): boolean {
  let gz: number | undefined, any: number | undefined;
  for (const part of (header ?? "").split(",")) {
    const [name, ...params] = part.trim().toLowerCase().split(";");
    const q = params.map((p) => /^\s*q=([\d.]+)\s*$/.exec(p)?.[1]).find((v) => v !== undefined);
    const w = q === undefined ? 1 : Number(q);
    if (name === "gzip" || name === "x-gzip") gz = w;
    else if (name === "*") any = w;
  }
  return (gz ?? any ?? 0) > 0;
}

// A stored capture as a response: a gzipped one sent as gzip to a client that takes it, and
// decompressed here for one that does not, so a plain curl still gets text.
export function captureResponse(obj: R2ObjectBody, acceptEncoding: string | null | undefined, headers: Record<string, string>): Response {
  if (!isGzip(obj)) return new Response(obj.body, { headers });
  const h = { ...headers, vary: "accept-encoding" };
  if (!acceptsGzip(acceptEncoding)) return new Response(gunzip(obj.body), { headers: h });
  // encodeBody "manual": the bytes are already gzip, so the runtime must send them as they are.
  return new Response(obj.body, { headers: { ...h, "content-encoding": "gzip" }, encodeBody: "manual" } as ResponseInit);
}
