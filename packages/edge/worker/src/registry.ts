/**
 * The registry's repositories, served straight from its bucket (dev only,
 * `SiteConfig.registry`): `/packages/<v>/<repo>/src/contrib/...` and
 * `.../bin/...` for the versions registry-next publishes after the frozen
 * archive (ADR 0017), and their VIEWS. Index files are read as the registry
 * stored them; a package file through its pointer (filestore.ts). Contract:
 * https://seandavi.github.io/bioc-infrastructure/bucket-keys.html#package-file-pointers
 */
import { open, resolve } from "./filestore.ts";
import { contentType, isArchived } from "./keys.ts";

/** registry-next's `packages/versions.json`, as far as this Worker reads it. */
export interface RegistryVersions {
  release: string | null;
  devel: string | null;
  versions: Record<string, unknown>;
}

export const REGISTRY_VERSIONS_KEY = "packages/versions.json";

/** One request the registry answers. `path` is below /packages/, at the numbered version. */
export interface RegistryTarget {
  path: string;
  /** Asked for as release/devel, which moves on a roll: never immutable. */
  alias: boolean;
  /** PACKAGES, PACKAGES.gz, PACKAGES.rds or VIEWS: rewritten in place. */
  index: boolean;
}

const REPO_PATH = /^\/packages\/([^/]+)\/(bioc|data\/annotation|data\/experiment|workflows|books)\/((?:src\/contrib|bin)\/.+|VIEWS)$/;
const INDEXES = ["PACKAGES", "PACKAGES.gz", "PACKAGES.rds", "VIEWS"];

/**
 * The registry's file for a request path, or null when the path is not one of
 * its repository paths, or the version is not one it publishes (unknown to
 * versions.json, or in the frozen archive).
 */
export function registryTarget(path: string, vs: RegistryVersions): RegistryTarget | null {
  const m = REPO_PATH.exec(path);
  if (!m) return null;
  const [, asked, repo, rest] = m;
  const segs = rest.split("/");
  if (segs.some((s) => !s || s === "." || s === "..")) return null;
  const alias = asked === "release" || asked === "devel";
  const v = alias ? vs[asked as "release" | "devel"] : asked;
  if (!v || !Object.hasOwn(vs.versions, v) || isArchived(`packages/${v}/`)) return null;
  return { path: `${v}/${repo}/${rest}`, alias, index: INDEXES.includes(segs[segs.length - 1]) };
}

/**
 * One byte range of a file of `size` bytes: `{offset, length}`, "unsatisfiable"
 * (a 416), or null for the whole file -- no Range, or one this does not
 * support (several ranges, another unit), which RFC 9110 lets a server ignore.
 */
export function byteRange(header: string | null, size: number): { offset: number; length: number } | "unsatisfiable" | null {
  const m = /^bytes=(?:(\d+)-(\d*)|-(\d+))$/.exec(header?.trim() ?? "");
  if (!m || (m[2] && Number(m[2]) < Number(m[1]))) return null;
  const suffix = m[3] === undefined ? undefined : Number(m[3]);
  const first = suffix === undefined ? Number(m[1]) : size - Math.min(suffix, size);
  const last = suffix === undefined && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
  // Starting at or past the end, or a suffix of nothing (bytes=-0).
  if (first >= size) return "unsatisfiable";
  return { offset: first, length: last - first + 1 };
}

const etagMatches = (inm: string | null, etag: string) =>
  !!inm && (inm.trim() === "*" || inm.split(",").some((t) => t.trim().replace(/^W\//, "") === etag));

/**
 * The response for a target, or null when the registry has no such file.
 * `immutable`: the response may be kept in the edge cache under its path.
 */
export async function serveRegistry(
  req: Request,
  bucket: R2Bucket,
  t: RegistryTarget,
): Promise<{ res: Response; size: number | null; immutable: boolean } | null> {
  if (t.index) {
    const obj = await bucket.get(`packages/${t.path}`, { onlyIf: req.headers });
    if (!obj) return null;
    const headers = new Headers({ etag: obj.httpEtag, "cache-control": "public, max-age=300" });
    headers.set("content-type", obj.httpMetadata?.contentType ?? contentType(t.path));
    if (!("body" in obj)) return { res: new Response(null, { status: 304, headers }), size: null, immutable: false };
    headers.set("content-length", String(obj.size));
    const body = req.method === "HEAD" ? null : obj.body;
    return { res: new Response(body, { headers }), size: obj.size, immutable: false };
  }

  const f = await resolve(bucket, t.path);
  if (!f) return null;
  const immutable = f.immutable && !t.alias;
  // The sha256 is the strongest validator there is, and the pointer has it:
  // a revalidation is answered without reading the bytes.
  const etag = `"${f.sha256}"`;
  const headers = new Headers({
    "content-type": contentType(t.path),
    "accept-ranges": "bytes",
    etag,
    "cache-control": immutable ? "public, max-age=31536000, immutable" : "public, max-age=300",
  });
  if (etagMatches(req.headers.get("if-none-match"), etag)) {
    return { res: new Response(null, { status: 304, headers }), size: null, immutable };
  }
  const range = byteRange(req.headers.get("range"), f.size);
  if (range === "unsatisfiable") {
    headers.set("content-range", `bytes */${f.size}`);
    return { res: new Response(null, { status: 416, headers }), size: null, immutable };
  }
  if (req.method === "HEAD") {
    headers.set("content-length", String(f.size));
    return { res: new Response(null, { headers }), size: f.size, immutable };
  }
  const obj = await open(bucket, f.sha256, range ?? undefined);
  if (!obj) return null;
  if (!range) return { res: new Response(obj.body, { headers }), size: f.size, immutable };
  headers.set("content-length", String(range.length));
  headers.set("content-range", `bytes ${range.offset}-${range.offset + range.length - 1}/${f.size}`);
  return { res: new Response(obj.body, { status: 206, headers }), size: range.length, immutable };
}
