// What a stored file of a pushed build really is, read from cas/ (builds.ts). Every read is bounded, and an
// archive that two readers could unpack to two different things is refused: the R that installs it is not
// this code.
import { crc32 } from "node:zlib";
import { OutOfSubrequests, ZIP_HEADER_SLACK, zipData } from "./capture.ts";
import type { ZipEntry } from "./capture.ts";
import type { Family } from "./gate.ts";
import { PUSHED, checkedDescription, inspectTarball, pathCheck } from "./tarball.ts";
import type { Limits } from "./tarball.ts";

// A file's bytes could not be had, which says nothing about them.
export class Unavailable extends Error {}
const unavailable = (e: unknown) => (e instanceof OutOfSubrequests ? e : new Unavailable(e instanceof Error ? e.message : String(e)));
const io = <T>(p: Promise<T>): Promise<T> => p.catch((e) => { throw unavailable(e); });

// `use` on the stored object's bytes. A failure to read them is Unavailable, whatever `use` makes of it.
export async function reading<T>(bucket: R2Bucket, sha256: string, use: (body: ReadableStream<Uint8Array>) => Promise<T>): Promise<T> {
  const obj = await io(bucket.get(`cas/${sha256}`));
  if (!obj) throw new Unavailable(`cas/${sha256} is not in the bucket`);
  const r = (obj.body as ReadableStream<Uint8Array>).getReader();
  let broke = false;
  const body = new ReadableStream<Uint8Array>({
    async pull(c) {
      try {
        const { done, value } = await r.read();
        if (done) c.close();
        else c.enqueue(value);
      } catch (e) {
        broke = true;
        throw e;
      }
    },
    cancel: (e) => r.cancel(e),
  });
  try {
    return await use(body);
  } catch (e) {
    throw broke ? unavailable(e) : e;
  }
}

const DESCRIPTION_MAX = 1 << 20, CENTRAL_MAX = 16 << 20;
const u16 = (b: Uint8Array, p: number) => b[p] | (b[p + 1] << 8);
const u32 = (b: Uint8Array, p: number) => (u16(b, p) | (u16(b, p + 2) << 16)) >>> 0;
const differs = (what: string) => new Error(`not a zip that can be read whole: ${what}`);

// Every entry of a zip, from its directory. The directory must be all there is between the last entry and
// the end record, that record the last 22 bytes (so no comment, and no zip64), and count what it holds.
type Entry = ZipEntry & { flags: number; crc: number };
async function zipEntries(size: number, range: (offset: number, length: number) => Promise<Uint8Array>): Promise<Entry[]> {
  const end = size < 22 ? null : await range(size - 22, 22);
  if (!end || u32(end, 0) !== 0x06054b50) throw differs("it does not end as one does");
  const total = u16(end, 10), length = u32(end, 12), start = u32(end, 16);
  if (u32(end, 4) !== 0 || u16(end, 8) !== total || u16(end, 20) !== 0 || !length || start + length !== size - 22 || length > CENTRAL_MAX)
    throw differs("its end record does not fit it");
  const dir = await range(start, length), names = new TextDecoder(), out: Entry[] = [];
  let p = 0;
  for (; p + 46 <= length && u32(dir, p) === 0x02014b50; ) {
    const n = u16(dir, p + 28), type = dir[p + 41] >> 4;
    const e = { name: names.decode(dir.subarray(p + 46, p + 46 + n)), flags: u16(dir, p + 8), method: u16(dir, p + 10),
      crc: u32(dir, p + 16), compressed: u32(dir, p + 20), size: u32(dir, p + 24), offset: u32(dir, p + 42) };
    // The top four bits of the Unix mode: none given, a directory or a file.
    if (![0, 4, 8].includes(type)) throw new Error(`${JSON.stringify(e.name.slice(0, 200))} is a link or a special file`);
    if (e.offset + 30 + e.compressed > start) throw differs(`${JSON.stringify(e.name.slice(0, 200))} is not in it`);
    out.push(e);
    p += 46 + n + u16(dir, p + 30) + u16(dir, p + 32);
  }
  if (p !== length || out.length !== total) throw differs("its directory is cut short");
  return out;
}

// One entry's bytes, once its own header says what the directory did and they have the size and CRC given.
async function zipRead(e: Entry, range: (offset: number, length: number) => Promise<Uint8Array>): Promise<Uint8Array> {
  const buf = await range(e.offset, 30 + ZIP_HEADER_SLACK + e.compressed), n = u16(buf, 26);
  const same = buf.length >= 30 && u32(buf, 0) === 0x04034b50 && u16(buf, 6) === e.flags && u16(buf, 8) === e.method
    && new TextDecoder().decode(buf.subarray(30, 30 + n)) === e.name
    // Bit 3: sizes and CRC come after the data, and the header has none.
    && (e.flags & 8 || (u32(buf, 14) === e.crc && u32(buf, 18) === e.compressed && u32(buf, 22) === e.size));
  if (!same) throw differs(`${e.name} is not as its directory says`);
  const data = e.flags & 1 || ![0, 8].includes(e.method) ? null : zipData(buf, e);
  if (!data) throw new Error(`${e.name} cannot be read`);
  const out = new Uint8Array(e.size);
  let at = 0;
  for await (const chunk of data) {
    if (at + chunk.length > e.size) throw differs(`${e.name} is larger than it says`);
    out.set(chunk, at);
    at += chunk.length;
  }
  if (at !== e.size || crc32(out) !== e.crc) throw differs(`${e.name} is not as its directory says`);
  return out;
}

export type Installed = { description: Record<string, string>; libs: boolean };

// A binary package: what R CMD INSTALL --build leaves, one installed package in a directory of its name.
// install.packages() installs every directory an archive holds, so nothing may be beside it.
// ponytail: Meta/package.rds, which R itself reads, is there but not compared with DESCRIPTION. One that
// says something else is the package misreporting itself.
export async function installedPackage(bucket: R2Bucket, os: Family, sha256: string, pkg: string, limits: Limits = PUSHED): Promise<Installed> {
  let meta = false, libs = false;
  const seen = (rel: string, dir: boolean) => {
    if (rel === "Meta/package.rds" && !dir) meta = true;
    if (/^libs(\/|$)/i.test(rel)) libs = true;
  };
  let description: Record<string, string>;
  if (os === "win") {
    const key = `cas/${sha256}`, size = (await io(bucket.head(key)))?.size;
    if (size === undefined) throw new Unavailable(`${key} is not in the bucket`);
    const range = async (offset: number, length: number) => {
      const o = await io(bucket.get(key, { range: { offset, length: Math.min(length, size - offset) } }));
      if (!o) throw new Unavailable(`${key} is not in the bucket`);
      return new Uint8Array(await io(o.arrayBuffer()));
    };
    const entries = await zipEntries(size, range), check = pathCheck(limits, true);
    let unpacked = 0;
    for (const e of entries) {
      const dir = e.name.endsWith("/"), path = dir ? e.name.slice(0, -1) : e.name, segs = path.split("/");
      if (segs[0] !== pkg || (segs.length === 1 && !dir) || segs.some((s) => !s || s === "." || s === ".."))
        throw new Error(`${JSON.stringify(e.name.slice(0, 200))} is outside ${pkg}/`);
      if ((unpacked += e.size) > limits.unpacked) throw new Error(`unpacks to over ${limits.unpacked} bytes`);
      check(path, dir);
      seen(segs.slice(1).join("/"), dir);
    }
    const e = entries.find((x) => x.name === `${pkg}/DESCRIPTION`);
    if (!e) throw new Error(`has no ${pkg}/DESCRIPTION`);
    if (e.size > DESCRIPTION_MAX || e.compressed > DESCRIPTION_MAX) throw new Error("DESCRIPTION is too large");
    description = checkedDescription(new TextDecoder().decode(await zipRead(e, range)), pkg);
  } else {
    description = (await reading(bucket, sha256, (body) =>
      inspectTarball(body, { limits, fold: os === "mac", onEntry: seen }))).description;
  }
  if (!description.Built) throw new Error("is not a built package: no Built field");
  if (!meta) throw new Error("is not a built package: no Meta/package.rds");
  return { description, libs };
}
