/** Symlink path (no leading slash) -> raw target, exactly as stored on disk. */
export type Links = Record<string, string>;

/** The generated map, published to R2 by `sync.sh` on every pull. */
export const LINKS_KEY = "_symlinks.json";

/**
 * Collapse "." and ".." against a flat keyspace. Returns null if the path
 * climbs above the docroot -- R2 has no such key, and following it would be
 * resolving a link that points outside the tree we mirror.
 */
function normalize(p: string): string | null {
  const out: string[] = [];
  for (const seg of p.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (!out.length) return null;
      out.pop();
      continue;
    }
    out.push(seg);
  }
  return out.join("/");
}

/**
 * Follow symlinks in a key, because object storage has none.
 *
 * The docroot has 248, and the load-bearing ones are not the two release
 * pointers: ~150 are R-version aliases inside `contrib/`
 * (`packages/3.23/bioc/bin/windows/contrib/4.7 -> 4.6`), which is how one
 * build serves two R versions. Those are the `install.packages()` path, so
 * dropping them breaks installs on the aliased version -- silently, since the
 * browse path keeps working.
 *
 * Longest prefix wins, then repeat, because links chain:
 *   packages/lindsey/release/html   (lindsey/release -> ../release/lindsey)
 *   -> packages/release/lindsey/html  (packages/release -> 3.23)
 *   -> packages/3.23/lindsey/html
 *
 * On anything it cannot follow -- an absolute target escaping the docroot, a
 * cycle (`bioc-20120924 -> bioc-LATEST/` where bioc-LATEST points back), a
 * climb above root -- it stops and returns what it has. That key then simply
 * misses and 404s, which is the right answer: the unresolved path is a
 * symlink, and symlinks are never uploaded, so nothing is there either way.
 */
export function resolveLinks(key: string, links: Links, maxHops = 8): string {
  let p = key;
  for (let hop = 0; hop < maxHops; hop++) {
    const segs = p.split("/");
    let at = -1;
    for (let i = segs.length; i > 0; i--) {
      if (segs.slice(0, i).join("/") in links) {
        at = i;
        break;
      }
    }
    if (at < 0) return p;

    const target = links[segs.slice(0, at).join("/")];
    if (target.startsWith("/")) return p; // absolute: outside the mirror
    const dir = segs.slice(0, at - 1).join("/");
    const next = normalize(`${dir}/${target}/${segs.slice(at).join("/")}`);
    // `stable -> .` resolves to its own parent and makes no progress; a cycle
    // makes progress but never terminates. maxHops covers the second.
    if (next === null || next === p) return p;
    p = next;
  }
  return p;
}

/**
 * URL path -> candidate R2 keys, in priority order.
 *
 * Keys mirror live URLs exactly (leading slash stripped), which is what
 * `wget --mirror` writes to disk and `rclone sync` uploads unchanged.
 *
 * Link resolution runs *after* the index.html expansion, not before, because
 * links land on both sides of it: `packages/release` is a directory link that
 * only shows up in the prefix, while `packages/lindsey/index.html` is a link
 * on the file the expansion just produced.
 */
export function candidates(pathname: string, links: Links = {}): string[] {
  const p = pathname.replace(/^\/+/, "");
  let out: string[];

  // Directory-style: /help/ -> help/index.html
  if (p === "" || p.endsWith("/")) out = [p + "index.html"];
  else {
    // Has a file extension: serve it directly.
    const last = p.slice(p.lastIndexOf("/") + 1);
    // Version directories (/books/3.23, /packages/3.24) look dotted but are
    // directories. ponytail: dotted directory names other than versions still
    // resolve as files; widen the pattern if one turns up.
    if (last.includes(".") && !/^\d+(?:\.\d+)+$/.test(last)) out = [p];
    // Extensionless: /help/faq -> help/faq.html, then help/faq/index.html,
    // then the bare key. The bare form is last but necessary: wget saves a
    // redirect's body under the *requested* path, so shortcuts like
    // /books/OSCA land in the mirror as extensionless HTML files.
    else out = [p + ".html", p + "/index.html", p];
  }

  // ponytail: resolved only. The unresolved key is never also worth trying --
  // if a path resolves, the original was a symlink and was never uploaded.
  const resolved = out.map((k) => resolveLinks(k, links));
  const archived = resolved
    .map((k) => archiveFallback(k, links))
    .filter((k): k is string => k !== null);
  return [...new Set([...resolved, ...archived])];
}

/**
 * Prefix the OSN archive lands under in R2. Contingent on the transfer in the
 * "migrate the OSN archive" issue, which has not run -- until it does, this
 * fallback costs one extra R2 lookup on a request that was going to 404
 * anyway, and returns nothing. Mirrors the source layout
 * (`<bucket>/archive.bioconductor.org/packages/...`) so the copy is a
 * straight prefix map rather than a rename.
 */
const ARCHIVE_PREFIX = "archive.bioconductor.org";

/**
 * The live build's release and devel override the mirror's `packages/release`
 * and `packages/devel` links. The build writes them from config.yaml
 * (`bioc-version`, `bioc-devel-version`) and renders its package pages'
 * release/devel chrome and canonicals from the same two values, so the aliases
 * flip with the `site/latest` pointer instead of whenever master's symlinks
 * do. Anything that isn't a version leaves the mirror's link alone. Only the
 * package tree: checkResults/ and books/ aliases are the build system's.
 */
export function withLiveVersions(
  links: Links,
  live: { release?: string | null; devel?: string | null } | null,
): Links {
  const ver = (v: string | null | undefined): v is string => typeof v === "string" && /^\d+\.\d+$/.test(v);
  if (!live || (!ver(live.release) && !ver(live.devel))) return links;
  const out = { ...links };
  if (ver(live.release)) out["packages/release"] = live.release;
  if (ver(live.devel)) out["packages/devel"] = live.devel;
  return out;
}

/**
 * Source tarballs for releases 1.8-3.22 live in the archive, not the docroot;
 * upstream .htaccess 302s out to OSN for them. Since the archive is being
 * migrated into R2 rather than redirected to, that becomes a key mapping: try
 * the archive prefix as a last-resort candidate.
 *
 * Which versions count as "current" comes from the symlink map, not a
 * constant. `packages/release` and `packages/devel` are entries in
 * _symlinks.json precisely so a release roll is data, not a deploy -- and
 * hardcoding the pair here would reintroduce exactly the coupling that map
 * exists to remove, then misroute every request for the newly-current release
 * until someone shipped a code change.
 *
 * With no map we cannot tell current from archived, so we add no candidate at
 * all. A wrong archive key is a silently wrong 200 if that object exists;
 * a missing one is only a 404 we were already going to serve.
 */
export function archiveFallback(key: string, links: Links = {}): string | null {
  const m = key.match(/^packages\/(\d+\.\d+)\//);
  if (!m) return null;
  const current = new Set(
    ["packages/release", "packages/devel"]
      .map((k) => links[k])
      .filter((v): v is string => typeof v === "string"),
  );
  if (current.size === 0 || current.has(m[1])) return null;
  return `${ARCHIVE_PREFIX}/${key}`;
}

/**
 * Directories the origin autoindexes, as an R2 prefix -- or null.
 *
 * Almost nothing in the docroot lists: `citations/`, `html/`, `style/`,
 * `bin/windows/contrib/4.6/`, even `src/contrib/` itself all 403. Probing
 * production found only these on (the vhost that sets it is not in
 * `inventory/`, so this is measured rather than ported):
 *
 *   packages/<ver>/<repo>/src/contrib/Archive/         172 package dirs in 3.23
 *   packages/<ver>/<repo>/src/contrib/Archive/<pkg>/   the archived tarballs
 *   rss/
 *   checkResults/<ver>/<report>/<pkg>/raw-results/             linked from every report page
 *   checkResults/<ver>/<report>/<pkg>/raw-results/<builder>/   its logs, at most 8 files
 *
 * checkResults/ needs a numeric version: links are resolved before this runs.
 *
 * The tarballs under Archive/ were always mirrored -- only the generated page
 * was missing, so the directory 404'd while the file under it served fine
 * (issue #59). `<repo>` is one segment (`bioc`) or two (`data/annotation`).
 *
 * Scoped deliberately, not generalised to "any directory that misses": the
 * docroot has ~1.35M of them, and listing all of them would publish that many
 * crawlable pages the origin does not serve.
 */
const LISTABLE = [
  /^(?:archive\.bioconductor\.org\/)?packages\/[^/]+\/[^/]+(?:\/[^/]+)?\/src\/contrib\/Archive\/(?:[^/]+\/)?$/,
  /^rss\/$/,
  /^checkResults\/\d+\.\d+\/[^/]+\/[^/]+\/raw-results\/(?:[^/]+\/)?$/,
];

export function listablePrefix(key: string): string | null {
  if (!key.endsWith("index.html")) return null;
  const prefix = key.slice(0, -"index.html".length);
  return LISTABLE.some((re) => re.test(prefix)) ? prefix : null;
}

const escape = (s: string) =>
  s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

/**
 * mod_autoindex's output, near enough: a heading and a list of links.
 *
 * Links are absolute where Apache's are relative, because this page also
 * answers the no-trailing-slash form of the URL -- Apache 301s that to the
 * slash form first, and relative hrefs would resolve one directory too high
 * without the redirect.
 *
 * Size but no date. R2 knows when an object was *uploaded*, which is when this
 * mirror copied it, not when the builder wrote it -- and a listing of 2019
 * tarballs all dated last month is worse than one dated not at all.
 */
export function renderIndex(
  prefix: string,
  dirs: string[],
  files: { name: string; size: number }[],
): string {
  const parent = prefix.replace(/[^/]+\/$/, "");
  const row = (name: string, href: string, right = "") =>
    `<li><a href="/${href}">${escape(name)}</a>${right}</li>`;
  return [
    "<!DOCTYPE html>",
    `<html><head><title>Index of /${escape(prefix)}</title></head><body>`,
    `<h1>Index of /${escape(prefix)}</h1><ul>`,
    parent ? row("Parent Directory", parent) : "",
    ...[...dirs].sort().map((d) => row(d + "/", prefix + encodeURIComponent(d) + "/")),
    ...[...files]
      .sort((a, b) => (a.name < b.name ? -1 : 1))
      .map((f) => row(f.name, prefix + encodeURIComponent(f.name), `  ${f.size}`)),
    "</ul></body></html>",
  ]
    .filter(Boolean)
    .join("\n");
}

/**
 * The four repos master probes when resolving a package short URL, in an
 * order that cannot matter: a package name exists in one repo per release.
 */
export const PKG_REPOS = ["bioc", "data/annotation", "data/experiment", "workflows"];

/**
 * Package short URLs -- /packages/<pkg> and /packages/<ver>/<pkg> -- are
 * Apache rewrites on master, and they are NOT in the captured .htaccess:
 * the rule lives elsewhere in the vhost config, so gen-redirects.ts can
 * never emit it (issue #74). Measured on production (2026-08-08):
 *
 *   /packages/DECIPHER        302 -> /packages/release/bioc/html/DECIPHER.html
 *   /packages/3.23/DECIPHER   302 -> /packages/3.23/bioc/html/DECIPHER.html
 *   /packages/affydata        302 -> .../data/experiment/html/affydata.html
 *   /packages/rnaseqGene      302 -> .../workflows/html/rnaseqGene.html
 *   /packages/OSCA.intro      302 -> /about/removed-packages/   (books too)
 *
 * A bare short URL tries release and then devel on master. Production sent
 * devel-only packages to removed-packages instead (issue
 * seandavi/bioc-infrastructure#50). Measured 2026-10-05:
 *
 *   master /packages/BenchHub 302 -> /packages/devel/bioc/html/BenchHub.html
 *   prod   /packages/BenchHub 302 -> /about/removed-packages/  (before fix;
 *                                    also BiocDuckDB, AnVILVRS)
 *   both   /packages/limma    302 -> /packages/release/bioc/html/limma.html
 *   both   /packages/NotARealPackage99 302 -> /about/removed-packages/
 *
 * An explicit version probes only that version, and a miss is a plain 404,
 * as on master (issue #141). Measured 2026-12-16:
 *
 *   master /packages/release/NoSuchThing.html 404   (prod and dev 302'd it to
 *   master /packages/3.23/BiocManager         404    removed-packages before
 *   master /packages/release/limma.html       404    the fix)
 *   master /packages/NoSuchThing.html         302 -> /about/removed-packages/
 *   master /packages/NoSuch.pdf               302 -> /about/removed-packages/
 *
 * So the removed-packages fallback is for the bare form only, whatever the
 * name looks like: dotted names are real packages (org.Hs.eg.db), and master
 * sends a bare *.html miss there too.
 *
 * The version segment stays literal in the target (`release`, `devel`, or
 * numeric), exactly as master emits it; the symlink map resolves it on the
 * next request. The package pattern is R's own (letters, digits, dots,
 * letter first), so paths this never matched keep 404ing as before.
 */
const SHORT_URL = /^packages\/(?:(\d+\.\d+|release|devel)\/)?([A-Za-z][A-Za-z0-9.]*)\/?$/;

export function packageShortUrl(pathname: string): { ver: string; pkg: string } | null {
  const m = SHORT_URL.exec(pathname.replace(/^\/+/, ""));
  return m ? { ver: m[1] ?? "release", pkg: m[2] } : null;
}

/**
 * Where a package short URL redirects, given `exists` (an R2 HEAD in the
 * Worker). A bare /packages/<pkg> probes release across PKG_REPOS, then devel,
 * and no hit is removed-packages. An explicit version probes only itself, and
 * no hit is null (a 404). Null when the path is not a short URL.
 */
export async function packageShortUrlTarget(
  pathname: string,
  links: Links,
  exists: (key: string) => Promise<boolean>,
): Promise<string | null> {
  const short = packageShortUrl(pathname);
  if (!short) return null;
  const bare = !/^\/*packages\/(?:\d+\.\d+|release|devel)\//.test(pathname);
  for (const ver of bare ? ["release", "devel"] : [short.ver]) {
    for (const repo of PKG_REPOS) {
      const target = `packages/${ver}/${repo}/html/${short.pkg}.html`;
      if (await exists(resolveLinks(target, links))) return `/${target}`;
    }
  }
  return bare ? "/about/removed-packages/" : null;
}

/**
 * Vignette short URLs, the other half of master's package rewrite (also not
 * in the captured .htaccess). Measured on master, 2026-10-27:
 *
 *   /packages/3.24/BiocCheck/vignettes/BiocCheck.html
 *     302 -> /packages/3.24/bioc/vignettes/BiocCheck/inst/doc/BiocCheck.html
 *   /packages/BenchHub/vignettes/v01_intro_trio.html   (devel-only)
 *     302 -> /packages/devel/bioc/vignettes/BenchHub/inst/doc/v01_intro_trio.html
 *   /packages/3.24/affydata/vignettes/affydata.pdf -> .../data/experiment/...
 *   missing file, missing package, subdirectories, /man/, /inst/doc/  404
 *
 * Same version probing as packageShortUrlTarget, but master checks the file
 * itself and a miss is a plain 404, not removed-packages: so null on a miss.
 * The contributions book links this form (bioc-website#29).
 */
const VIGNETTE_URL = /^packages\/(?:(\d+\.\d+|release|devel)\/)?([A-Za-z][A-Za-z0-9.]*)\/vignettes\/([^/]+)$/;

export async function packageVignetteTarget(
  pathname: string,
  links: Links,
  exists: (key: string) => Promise<boolean>,
): Promise<string | null> {
  const m = VIGNETTE_URL.exec(pathname.replace(/^\/+/, ""));
  if (!m) return null;
  const [, ver, pkg, file] = m;
  for (const v of ver ? [ver] : ["release", "devel"]) {
    for (const repo of PKG_REPOS) {
      const target = `packages/${v}/${repo}/vignettes/${pkg}/inst/doc/${file}`;
      if (await exists(resolveLinks(target, links))) return `/${target}`;
    }
  }
  return null;
}

/**
 * master's "x.html is not a file but x/ is a directory" rule (the
 * `RewriteRule ^.*$ %1/ [R=301]` gen-redirects.ts skips): measured
 * 2026-10-27, master /about/mirrors/mirror-how-to.html 301 ->
 * /about/mirrors/mirror-how-to/. candidates() maps x.html only to itself, so
 * without this every legacy .html link to a page that became a directory
 * 404s -- including redirect targets copied from .htaccess (issue #3). The
 * key to probe after a miss, and where to send the client; null when the
 * path is not *.html.
 */
export function htmlDirTarget(pathname: string): { key: string; location: string } | null {
  const m = /^\/*(.+)\.html$/.exec(pathname);
  return m && !m[1].endsWith("/") ? { key: `${m[1]}/index.html`, location: `/${m[1]}/` } : null;
}

/**
 * Book short URLs, from books/.htaccess (served from R2 as a plain object,
 * so none of its rules ran): /books/OMA -> /books/release/OMA/ when the
 * release build has it, else /books/devel/OMA/. Version and alias directories
 * are real directories there and never short URLs.
 */
const BOOK_SHORT = /^books\/([^/]+)\/?$/;

export function bookShortUrl(pathname: string): string | null {
  const m = BOOK_SHORT.exec(pathname.replace(/^\/+/, ""));
  return m && !/^(?:\d+\.\d+|release|devel)$/.test(m[1]) ? m[1] : null;
}

/**
 * True when a slashless request was answered by a directory index. Apache
 * redirects /checkResults to /checkResults/ before serving the index
 * (DirectorySlash); serving it in place instead makes every relative href
 * resolve one directory too high.
 */
export function needsSlash(path: string, key: string | null): boolean {
  return !!key && key.endsWith("index.html") && !path.endsWith("/") && !path.endsWith("index.html");
}

/**
 * The download-stats tree, which bioc-traffic generates and uploads to R2
 * (bioc-traffic#28). Answered from R2 alone: a miss is a 404, never the
 * redirect table or the edge cache. master used to answer it from its private
 * webstats host (issue #16). Trailing slash required: bare /packages/stats is a
 * package short URL on master (302 -> /about/removed-packages/), and
 * packageRedirect already reproduces that.
 */
export function isStatsPath(path: string): boolean {
  return path.startsWith("/packages/stats/");
}

/** The stats categories; each has a listing page at /packages/stats/<cat>.html. */
const STATS_CATS = ["bioc", "data-annotation", "data-experiment", "workflows"];

/**
 * True for /packages/stats/<cat> and /packages/stats/<cat>/<pkg> without the
 * slash. master 308s the first to http://master.bioconductor.org/... (wrong
 * scheme and host) and serves the second as-is, where the page's relative .tab
 * links resolve one level up and 404. The Worker 308s both, on the request's host.
 */
export function statsNeedsSlash(path: string): boolean {
  if (!path.startsWith("/packages/stats/")) return false;
  const segs = path.slice("/packages/stats/".length).split("/");
  if (!STATS_CATS.includes(segs[0])) return false;
  return segs.length === 1 || (segs.length === 2 && !!segs[1] && !/\.(tab|html)$/.test(segs[1]) && segs[1] !== "..");
}

/**
 * The R2 key for a stats file, or null: .tab data files and /packages/stats/static/*
 * as-is, and the HTML pages by directory (bioc-traffic's key contract):
 *   /packages/stats/            -> packages/stats/index.html
 *   /packages/stats/<cat>/      -> packages/stats/<cat>/index.html
 *   /packages/stats/<cat>/<pkg>/ -> packages/stats/<cat>/<pkg>/index.html
 * An explicit .../index.html maps to the same key (the pages link to
 * /packages/stats/index.html and bioc/index.html). The category listings are
 * /packages/stats/<cat>.html as-is, except bioc.html, which on master is the
 * same page as index.html. Directory paths without the slash are
 * statsNeedsSlash(). A miss on any key is a 404 (isStatsPath()).
 */
export function statsKey(path: string): string | null {
  if (!path.startsWith("/packages/stats/")) return null;
  if (path.endsWith(".tab") || path.startsWith("/packages/stats/static/")) return path.slice(1);
  if (path === "/packages/stats/bioc.html") return "packages/stats/index.html";
  if (STATS_CATS.some((c) => path === `/packages/stats/${c}.html`)) return path.slice(1);
  if (path.endsWith("/index.html")) path = path.slice(0, -"index.html".length);
  const segs = path.slice("/packages/stats/".length).split("/");
  const slash = segs[segs.length - 1] === "";
  if (slash) segs.pop();
  if (segs.length > 2 || segs.some((x) => !x || x === "." || x === "..")) return null;
  if (!slash) return null;
  return ["packages/stats", ...segs, "index.html"].join("/");
}

/** Shape of worker/src/redirects.json -- see worker/gen-redirects.ts. */
export interface Redirects {
  /** A bare string is a 301; so is a prefix rule without a status. */
  exact: Record<string, string | Redirect>;
  prefix: { from: string; to: string; keepSuffix: boolean; status?: number }[];
}

export interface Redirect {
  to: string;
  status: number;
}

/**
 * Path -> redirect target and status, or null to fall through to R2.
 *
 * `exact` first because it is O(1) and the common case (an old bookmark for
 * one specific URL). Among `prefix` entries, the longest `from` wins -- a
 * specific rule ("/overview/coredevs") over a catch-all it is also a prefix
 * of ("/overview") -- the same result Apache's first-matching-RewriteRule-
 * wins produced, since `[R]` ends rule processing at the first match. Found
 * by scanning rather than trusting array order: the generator emits `prefix`
 * longest-first for a readable diff, but correctness shouldn't depend on a
 * second file keeping that sort intact.
 */
export function redirectFor(path: string, redirects: Redirects): Redirect | null {
  const exact = redirects.exact[path];
  if (exact) return typeof exact === "string" ? { to: exact, status: 301 } : exact;
  let best: Redirects["prefix"][number] | null = null;
  for (const rule of redirects.prefix) {
    if (path.startsWith(rule.from) && (!best || rule.from.length > best.from.length)) best = rule;
  }
  if (!best) return null;
  const to = best.keepSuffix ? best.to + path.slice(best.from.length) : best.to;
  return { to, status: best.status ?? 301 };
}

const TYPES: Record<string, string> = {
  html: "text/html; charset=utf-8",
  css: "text/css; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  json: "application/json",
  svg: "image/svg+xml",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  ico: "image/x-icon",
  pdf: "application/pdf",
  txt: "text/plain; charset=utf-8",
  tab: "text/plain; charset=utf-8",
  // BiocInstaller.dcf: the build uploads it untyped, and it is not HTML.
  dcf: "text/plain; charset=utf-8",
  xml: "application/xml",
  gz: "application/gzip",
  tgz: "application/gzip",
  zip: "application/zip",
  woff2: "font/woff2",
  // Pagefind's search index, gzipped; static assets name no type for it.
  pf_meta: "application/gzip",
  pf_index: "application/gzip",
  pf_filter: "application/gzip",
  pf_fragment: "application/gzip",
  pagefind: "application/gzip", // its WebAssembly, also gzipped
};

/**
 * Fallback for objects stored without Content-Type. R2 returns no type at
 * all in that case, so the browser sniffs or downloads. Extensionless keys
 * default to HTML because that is what they are -- flattened redirects.
 */
export function contentType(key: string): string {
  const last = key.slice(key.lastIndexOf("/") + 1);
  if (VERSION_FILES.has(last)) return TYPES.txt;
  const dot = last.lastIndexOf(".");
  return TYPES[dot > 0 ? last.slice(dot + 1).toLowerCase() : ""] ?? "text/html; charset=utf-8";
}

/**
 * The type to send for an object stored as `stored`. rclone stores an
 * extension it does not know (.dcf) as octet-stream, which browsers download
 * (issue #142), so a text extension we know wins over that. HTML does not:
 * it is also contentType()'s answer for an extension it has never heard of.
 */
export function servedType(key: string, stored: string | null): string {
  if (stored && stored !== "application/octet-stream") return stored;
  const known = contentType(key);
  return stored && (!known.startsWith("text/") || known === TYPES.html) ? stored : known;
}

/**
 * An edge-cached response with servedType()'s answer. Entries cached before a
 * type was corrected live for up to a year, and nothing purges an archived
 * release's files, so the correction has to apply to hits as well.
 */
export function withServedType(key: string, res: Response): Response {
  const stored = res.headers.get("content-type");
  const type = servedType(key, stored);
  if (type === stored) return res;
  const out = new Response(res.body, res);
  out.headers.set("content-type", type);
  return out;
}

/**
 * Query string for logging: no leading `?`, and bounded.
 *
 * Bounded is the load-bearing part. Analytics Engine caps the total size of a
 * datapoint's blobs, and an oversized write is rejected -- the same silent
 * data loss that cost us the whole IP-range field on the v1 dataset. A query
 * string is attacker-controlled and unbounded, so without a cap one crawler
 * sending a multi-kilobyte query would stop the *entire request* from being
 * logged, blinding exactly the analysis this field exists to support.
 *
 * The documented cap is 16 KB across all blobs in a data point, so 256 is not
 * near it -- the bound is chosen for signal, not headroom. A real UTM set runs
 * ~100 chars, so 256 keeps every legitimate query intact while making a
 * deliberately huge one cheap to store and obvious in the data. Truncation is
 * marked so a clipped value is never mistaken for a complete one.
 */
export function logQuery(search: string, max = 256): string {
  const q = search.startsWith("?") ? search.slice(1) : search;
  return q.length <= max ? q : q.slice(0, max) + "...[truncated]";
}

/**
 * Cache key for a resolved R2 key, rather than for the request URL.
 *
 * /help/, /help and /help/index.html all resolve to one object, so keying on
 * the object gives them one shared cache entry instead of three. It also
 * makes cache purging 1:1 with the keys rclone reports as changed -- keying
 * on request URLs would mean guessing every URL form that maps to an object.
 */
export function cacheUrl(origin: string, key: string): string {
  return `${origin}/${key}`;
}

/**
 * ponytail: R2 is a flat keyspace, so "a/../b" is a literal key that simply
 * misses rather than escaping anything. Decode only to reject malformed
 * percent-escapes early. The one normalization is Apache's: runs of slashes
 * collapse, so old links like /packages//release/... serve 200 (issue #27).
 */
export function decodePath(pathname: string): string | null {
  try {
    return decodeURIComponent(pathname).replace(/\/{2,}/g, "/");
  } catch {
    return null;
  }
}

// .htaccess <FilesMatch> Cache-Control overrides (inventory/htaccess-
// 20260730.conf:18-44) for files the build regenerates faster than the
// default browser TTL would reveal -- PACKAGES/VIEWS drive `install.
// packages()`, gitlog.xml and config.yaml are build metadata. Checked
// against the basename only, first match wins, same as contentType().
// Not ported: the blanket `ExpiresByType text/html A600` -- this repo
// already decided HTML's browser TTL deliberately (5 min, MIGRATION.md
// §Cache), and that decision predates and overrides this port.
const SHORT_LIVED: [(name: string) => boolean, number][] = [
  [(n) => ["PACKAGES", "PACKAGES.gz", "PACKAGES.rds", "VIEWS"].includes(n), 30],
  [(n) => n === "BiocInstaller.dcf", 60],
  [(n) => n === "config.yaml", 30],
  [(n) => n.endsWith("gitlog.xml"), 30],
  [(n) => n.endsWith(".rss"), 300],
  [(n) => n.endsWith(".svg"), 30],
  [(n) => n.endsWith(".csv"), 30],
];

/**
 * Only version-stamped archives are safe to mark `immutable`.
 *
 * This site's CSS and JS carry no content hash (`style/base/colors.css`, not
 * `colors.a1b2c3.css`), so `immutable` would hide a fix from returning
 * visitors for the whole browser TTL -- and purging clears the edge, never
 * browsers. Package archives are version-stamped in the filename, so they
 * genuinely never change.
 *
 * The edge holds everything for a year regardless; freshness comes from
 * purge-on-sync, so the browser TTL stays short for anything mutable --
 * SHORT_LIVED narrows that further for files that regenerate faster than
 * the 5 min default (PACKAGES on every build, not just every sync).
 */
export function cacheControl(key: string): string {
  // Rewritten daily by bioc-traffic's upload, which purges nothing: freshness
  // is this TTL, as for listing() pages, never purge-on-sync. The Worker does
  // not put these in Cloudflare's cache, so browsers get max-age=300 and
  // s-maxage only bounds other shared caches.
  if (key.startsWith("packages/stats/")) return "public, max-age=300, s-maxage=3600";
  if (/\.(tar\.gz|tgz|tar\.bz2|zip)$/.test(key)) {
    return "public, max-age=31536000, s-maxage=31536000, immutable";
  }
  const name = key.slice(key.lastIndexOf("/") + 1);
  const short = SHORT_LIVED.find(([test]) => test(name));
  return `public, max-age=${short ? short[1] : 300}, s-maxage=31536000`;
}

/**
 * Does a cached response satisfy the client's validators?
 *
 * A cache hit returns a stored Response, so nothing revalidates it against
 * the request -- without this every revalidation after max-age transfers the
 * whole body again. Last-Modified carries this for HTML, whose ETag the zone
 * strips before it reaches the client.
 */
export function notModified(req: Request, res: Response): boolean {
  const strip = (t: string) => t.trim().replace(/^W\//, "");
  const inm = req.headers.get("if-none-match");
  const etag = res.headers.get("etag");
  if (inm && etag) {
    if (inm === "*" || inm.split(",").some((t) => strip(t) === strip(etag))) return true;
  }
  const ims = req.headers.get("if-modified-since");
  const lm = res.headers.get("last-modified");
  if (ims && lm) {
    const a = Date.parse(lm);
    const b = Date.parse(ims);
    if (!Number.isNaN(a) && !Number.isNaN(b) && a <= b) return true;
  }
  return false;
}

/**
 * Wire bytes, where we can know them without changing what we send.
 *
 * Deliberately does not set Content-Length anywhere to make this easier: the
 * zone compresses text/html at the edge, downstream of us, so a length we
 * derived here would be wrong on exactly the responses it is hardest to notice
 * on. Unknown is recorded as null rather than guessed -- a fabricated zero
 * would silently understate transfer volume forever.
 */
function bytesOf(res: Response | null, size: number | null): number | null {
  if (!res) return null;
  const len = res.headers.get("content-length");
  if (len) return Number(len);
  const r = rangeOf(res);
  if (r) return r.end - r.start + 1;
  // A streamed R2 body carries no Content-Length, so a full 200 GET -- every
  // tarball download, i.e. the thing the statistics are actually about -- would
  // otherwise record null forever. The object size is the body length for that
  // case and only that case: a HEAD sends no body, and anything else either
  // set a length above or genuinely has none.
  if (size !== null && res.status === 200 && res.body !== null) return size;
  return null;
}

/**
 * PR preview builds: bioconductor-website CI publishes each pull request's
 * Astro build under `preview/pr-<n>/` and deletes it when the PR closes.
 * `/_pr/<n>/...` serves that prefix. Pages are real `.html` files (Astro
 * `build.format: 'file'`), so an extensionless segment is a directory URL:
 * try `<path>.html` first, then `<path>/index.html`.
 *
 * ponytail: path-based previews; internal root-absolute links escape to the
 * mirrored legacy site. Wildcard-subdomain previews when a DNS-capable token
 * exists (bioconductor-website issue tracker).
 */
export function previewKeys(path: string, links: Links = {}): string[] | null {
  const m = /^\/_pr\/(\d{1,6})(\/.*)?$/.exec(path);
  if (!m) return null;
  return buildKeys(m[2] ?? "/", `preview/pr-${m[1]}/`, links);
}

/**
 * URL path (site-root form, leading slash) -> candidate keys inside an Astro
 * build prefix (`preview/pr-<n>/` or `site/<sha>/`). Pages are real `.html`
 * files (Astro `build.format: 'file'`), so an extensionless segment is a
 * directory URL: try `<path>.html` first, then `<path>/index.html`.
 */
export function buildKeys(rest: string, base: string, links: Links = {}): string[] | null {
  const r = rest.replace(/^\//, "");
  // R2 keys are literal so `..` cannot traverse, but reject it anyway: a key
  // containing dot segments can only be a probe, never a build artifact.
  if (r.split("/").some((s) => s === "." || s === "..")) return null;
  const cands =
    r === "" || r.endsWith("/")
      ? [`${r}index.html`, ...(r ? [`${r.slice(0, -1)}.html`] : [])]
      : /\.[A-Za-z0-9_-]+$/.test(r.split("/").pop()!)
        ? [r]
        : [`${r}.html`, `${r}/index.html`];
  // Builds emit real versions (packages/3.23/...), never the release/devel
  // aliases, so resolve the symlink map before looking in the build prefix.
  return cands.map((c) => base + resolveLinks(c, links));
}

/** The one host that serves previews (`/_pr/<n>/`, `/_latest/`). */
export const PREVIEW_HOST = "bioc-dev.cancerdatasci.org";

/**
 * A preview path on any other host: unreviewed content must not appear under
 * the production domain (issue #48), so these get the site's 404.
 */
export function previewElsewhere(path: string, host: string): boolean {
  return host !== PREVIEW_HOST && /^\/(?:_pr\/\d{1,6}|_latest)(\/|$)/.test(path);
}

/** The site-root path inside a preview URL: "/_pr/5/news/" -> "/news/". */
export function previewRest(path: string): string {
  return /^\/(?:_pr\/\d{1,6}|_latest)(\/.*)?$/.exec(path)?.[1] ?? "/";
}

/**
 * The staging view: `/_latest/...` serves the build `site/latest` points at,
 * through the same serving path as a PR preview (link rewriting, no-cache,
 * mirror fallthrough). The whole new site is browsable at its final URLs
 * before any prefix is flipped to it — previews/staging via prefix pointers,
 * no new infra (docs/adr/0008).
 */
export function stagingPath(path: string): boolean {
  return /^\/_latest(\/|$)/.test(path);
}

/**
 * The strangler route table (docs/adr/0008): which URL prefixes the Astro
 * build owns, everything else stays on the mirror. Data in R2, not code, so a
 * flip — or a rollback — is an object write, never a deploy.
 *
 *   { "build": "latest", "prefixes": ["/help/", "/about/"] }
 *
 * `build` is `"latest"` (follow the `site/latest` pointer CI moves on every
 * main push) or a pinned sha — pinning is the one-line rollback when a bad
 * build lands in `latest`. No table object, or an empty prefix list, means
 * nothing is flipped: the mirror serves everything, which is the safe default.
 */
export const ROUTES_KEY = "_routes.json";
export const LATEST_KEY = "site/latest";
export const DEV_KEY = "site/dev";

export interface Routes {
  build?: string;
  prefixes: string[];
}

/**
 * How one deployment of this Worker serves (ADR 0019: dev and production
 * differ by configuration, never by branch). Picked by the `SITE_ENV` var;
 * unset is production. The bucket key contract both read is
 * https://seandavi.github.io/bioc-infrastructure/bucket-keys.html
 */
export interface SiteConfig {
  /** The build pointer that `"build": "latest"` in the route table follows. */
  pointerKey: string;
  /** The route table when the bucket holds no `_routes.json`. */
  routes: Routes | null;
  /** Serve the mirror where the build has no file. Off: only archived releases (isArchived) are read from it. */
  mirrorFallback: boolean;
  /** `X-Robots-Tag: noindex` on every response and a disallow-all robots.txt. */
  noindex: boolean;
  /** Serve the registry's repository files from its bucket (registry.ts), the REGISTRY binding. */
  registry: boolean;
}

const SITE_CONFIGS: Record<string, SiteConfig> = {
  prod: { pointerKey: LATEST_KEY, routes: null, mirrorFallback: true, noindex: false, registry: false },
  dev: {
    pointerKey: DEV_KEY,
    routes: { build: "latest", prefixes: ["/"] },
    mirrorFallback: false,
    noindex: true,
    registry: true,
  },
};

/** The config for a `SITE_ENV` value. An unknown name throws: a typo must not quietly serve as production. */
export function siteConfig(name = "prod"): SiteConfig {
  if (!Object.hasOwn(SITE_CONFIGS, name)) throw new Error(`unknown SITE_ENV: ${name}`);
  return SITE_CONFIGS[name];
}

/**
 * Keys the site's builders own: builds and their pointers, the route table.
 * They are read from the SITE binding; every other key (the mirror, the
 * archive, stats, the symlink map, the 404 page) from ARCHIVE. In production both bindings are the one `bioc-site` bucket.
 */
export function inSiteBucket(key: string): boolean {
  return key === ROUTES_KEY || key.startsWith("site/");
}

/** The newest release in the frozen archive (ADR 0017): this one and every earlier one. */
const LAST_ARCHIVED: [number, number] = [3, 22];

/**
 * True for a mirror key of an archived release (ADR 0017): its packages,
 * its check results, and the OSN archive copy of either. With the mirror
 * fallback off these are the only mirror keys served.
 *
 * ponytail: packages/ and checkResults/ only. Add books/<ver>/ if the
 * archive is meant to cover the legacy per-release books too.
 */
export function isArchived(key: string): boolean {
  const m = /^(?:archive\.bioconductor\.org\/)?(?:packages|checkResults)\/(\d+)\.(\d+)\//.exec(key);
  if (!m) return false;
  const [major, minor] = [Number(m[1]), Number(m[2])];
  return major < LAST_ARCHIVED[0] || (major === LAST_ARCHIVED[0] && minor <= LAST_ARCHIVED[1]);
}

/**
 * Every key a request may be answered from, in order, and the ones worth an
 * edge-cache lookup (cacheKeys). Production: the build under a routed
 * prefix, then the mirror. With the mirror fallback off, the mirror
 * candidates shrink to archived releases.
 */
export function requestKeys(
  path: string,
  links: Links,
  routes: Routes | null,
  sha: string | null,
  cfg: SiteConfig,
): { routed: string[] | null; mirror: string[]; keys: string[]; lookup: string[] } {
  const all = candidates(path, links);
  const mirror = cfg.mirrorFallback ? all : all.filter(isArchived);
  let routed = routes && sha ? routedKeys(path, routes, sha, links) : null;
  // buildKeys never tries an extensionless path as it is. With no mirror copy
  // behind it, the build's version files need exactly that (issue #198).
  if (routed && !cfg.mirrorFallback && VERSION_FILES.has(path.slice(1))) routed = [`site/${sha}${path}`];
  return { routed, mirror, keys: routed ? [...routed, ...mirror] : mirror, lookup: cacheKeys(routed, mirror) };
}

/**
 * The keys probed for "does this page exist" (the short-URL, book and
 * x.html redirects). Production: the mirror key itself. Mirror fallback off:
 * the key in the build, then the mirror key only for an archived release.
 */
export function probeKeys(key: string, sha: string | null, cfg: SiteConfig): string[] {
  if (cfg.mirrorFallback) return [key];
  return [...(sha ? [`site/${sha}/${key}`] : []), ...(isArchived(key) ? [key] : [])];
}

/** The checks pages' addresses. Without the CHECKS binding (production) they are paths like any other. */
export const isChecksPath = (path: string): boolean => path === "/checks" || path.startsWith("/checks/");

/** The checks Worker's answer as ours: its redirects and its own 404 page too. */
export function checksResponse(res: Response): Response {
  const out = new Response(res.body, res);
  // A page can be missing for about 30 s after a deployment, so a 404 is not kept.
  out.headers.set("cache-control", res.status >= 400 ? "no-store" : "public, max-age=300");
  return out;
}

/** Directories the package build owns, not the content Worker (issue #478), each with its slashless form. */
const PACKAGE_BUILD = ["/packages", "/next", "/pagefind", "/help/search", "/developers/help_wanted", "/developers/new_packages"];

/** Directories no site build holds: asking the content Worker first would only slow them (4M requests a week in production). */
const NOT_BUILT = ["/checkResults", "/books", "/shields", "/_ci"];

/**
 * Files that name the release and devel versions. They must change together with
 * /packages/release/ and devel/, which follow the package build's (liveLinks):
 * BiocManager reads config.yaml.
 */
const LIVE_VERSION_FILES = new Set(["/bioc-version", "/bioc-devel-version", "/config.yaml", "/js/versions.js"]);

/** Pages retired without a successor (issue #187): a 410, ahead of the mirror, which still has them. */
const GONE = new Set(["/dashboard", "/developers/gitlog", "/rss/new_packages.rss"]);
export const isGone = (path: string): boolean => GONE.has(path.replace(/\/(index\.html)?$|\.html$/, ""));

/**
 * What to ask the content Worker (the CONTENT binding) for, or null when the
 * path is not its. Encoded, and in the form an assets-only Worker answers with
 * 200 rather than 307: `x/index.html` is `x/`, `x.html` is `x`. The content
 * build's sitemap lacks the package pages, so sitemaps stay with the package
 * build too.
 */
export function contentPath(path: string): string | null {
  const p = assetForm(path);
  if (p === null) return null;
  if (p === "/robots.txt" || LIVE_VERSION_FILES.has(p) || /^\/sitemap[^/]*\.xml$/.test(p)) return null;
  if ([...PACKAGE_BUILD, ...NOT_BUILT].some((d) => p === d || p.startsWith(`${d}/`))) return null;
  return encodePath(p);
}

/** The form of a path an assets-only Worker answers with 200; null for one it must not be asked. */
function assetForm(path: string): string | null {
  // As buildKeys: dot segments are only probes, and the URL we build would collapse them.
  // Checked after the rewrite too: `...html` would become one, and `.html` a directory.
  const p = path.replace(/\/index\.html$/, "/").replace(/\.html$/, "");
  const bad = path.endsWith("/.html") || [path, p].some((x) => x.split("/").some((s) => s === "." || s === ".."));
  return bad ? null : p;
}

const encodePath = (p: string): string => p.split("/").map(encodeURIComponent).join("/");

/**
 * The only shapes the package build has under /packages/<version>/: the version's
 * and each repository's index, BiocViews, and the landing pages. Package files,
 * vignettes and indexes are most of the traffic there, and are not asked for.
 */
const PACKAGE_PAGE = /^\/packages\/\d+\.\d+(?:\/(?:BiocViews)?|(?:\/(?:bioc|workflows|books|data\/annotation|data\/experiment))(?:\/|\/html\/[^/]+)?)?$/;

/**
 * What to ask the package Worker (the PACKAGES binding) for, or null when the
 * path is not its. release/ and devel/ are resolved here: the build has only
 * numbered versions. Which versions those are stays with the build in R2, and so
 * do the files that say so (LIVE_VERSION_FILES) and the sitemaps, so that they
 * all change together at a release. /_astro/ is in both builds, whose pages can
 * name different hashes while one is behind; the content Worker is asked first.
 */
export function packagePath(path: string, links: Links): string | null {
  if (path.split("/").some((s) => s === "." || s === "..")) return null; // resolving would collapse them
  let real = "/" + resolveLinks(path.slice(1), links);
  // Resolving an alias drops a trailing slash; asked without it, the answer would be a redirect to this same URL.
  if (path.endsWith("/") && !real.endsWith("/")) real += "/";
  const p = assetForm(real);
  if (p === null) return null;
  if (p === "/next/") return "/next"; // next.html, beside the folder next/
  if (p.startsWith("/packages")) return PACKAGE_PAGE.test(p) && !isArchived(`${real.slice(1)}/`) ? encodePath(p) : null;
  const its = p.startsWith("/_astro/") || PACKAGE_BUILD.some((d) => p === d || p.startsWith(`${d}/`));
  return its ? encodePath(p) : null;
}

/**
 * The content or package Worker's answer as ours, or null to serve the path from the
 * buckets: a miss, a redirect or an error there. Never for the edge cache: for
 * about 30 s a deployment answers from a mix of the old and new version.
 */
export function contentResponse(path: string, res: Response, build = "content"): Response | null {
  if (res.status !== 200 && res.status !== 206 && res.status !== 304) return null;
  const out = new Response(res.body, res);
  const key = path.slice(1);
  // A 304 names no type, and a guess would replace the one the client has stored.
  if (res.status !== 304) out.headers.set("content-type", servedType(key, res.headers.get("content-type")));
  out.headers.set("cache-control", cacheControl(key));
  out.headers.set("x-bioc-build", build);
  return out;
}

/** robots.txt for a deployment that must not be indexed. */
export const ROBOTS_DISALLOW_ALL = "User-agent: *\nDisallow: /\n";

/** The response with `X-Robots-Tag: noindex` added; status, body and other headers as they were. */
export function withNoindex(res: Response): Response {
  const out = new Response(res.body, res);
  out.headers.set("x-robots-tag", "noindex");
  return out;
}

/**
 * R2 keys only the mirror can ever hold. Under a routed prefix, a mirror key
 * is normally kept out of the edge cache: once a later build adds the same
 * page, a cached mirror copy would shadow it. These can't be shadowed. The
 * build emits HTML and its own assets, and under packages/ only .html (all
 * 7,604 files of build 039eb70b). Without this, every tarball, PACKAGES,
 * VIEWS and config.yaml request went to R2 once / was routed (issue #35).
 *
 * Cached under the plain key, which is what sync.sh purges on every change,
 * so package updates still expire them. Deliberately a short explicit list: a
 * wrong "no" costs only a miss, a wrong "yes" can serve a stale page.
 * config.yaml and BiocInstaller.dcf left the list when the build began
 * emitting them (Bioconductor/bioconductor.org#446): a cached mirror copy,
 * hours behind devel, would shadow the build's. BioC_mirrors.csv left it for
 * the same reason, when the build began writing it from config.yaml's
 * mirrors. bioc-version and bioc-devel-version stay, because with the mirror
 * behind the build the build's copies are never looked up (requestKeys).
 */
const VERSION_FILES = new Set([
  "bioc-version",
  "bioc-devel-version",
]);

export function mirrorOnly(key: string): boolean {
  // Old releases resolve into the one-time OSN archive copy (archiveFallback).
  // Same rule inside it; nothing ever rewrites or purges it, and it doesn't
  // need to: it is immutable.
  if (key.startsWith(`${ARCHIVE_PREFIX}/`)) key = key.slice(ARCHIVE_PREFIX.length + 1);
  if (VERSION_FILES.has(key)) return true;
  if (key.startsWith("checkResults/")) return true;
  return (key.startsWith("packages/") || key.startsWith("books/")) && !key.endsWith(".html");
}

/**
 * Edge-cache key for a 404, by request path (issue #38). A 404 walks every
 * candidate key, maybe a LIST and four HEADs, then fetches the 404 page: several
 * R2 reads for nothing, and probes and crawlers repeat them per location. The
 * build sha is in the key, so a build that adds the page expires it.
 *
 * ponytail: expiry for mirror additions is the TTL alone (NOT_FOUND_TTL), since
 * sync.sh purges by object key and this is keyed by path -- a file published
 * right after someone asked for it 404s for up to that long at that location.
 * If that ever matters, have sync.sh purge _404/ for keys rclone reports as new.
 */
export const NOT_FOUND_TTL = 600;

export function notFoundCacheKey(path: string, sha: string | null): string {
  return `_404/${sha ?? "-"}${path}`;
}

/**
 * Keys worth an edge-cache lookup. Unrouted: every mirror candidate. Routed:
 * the build's keys (sha-scoped, so they invalidate themselves), then only
 * the mirror candidates that are mirrorOnly.
 */
export function cacheKeys(routed: string[] | null, mirror: string[]): string[] {
  return routed ? [...routed, ...mirror.filter(mirrorOnly)] : mirror;
}

/**
 * Candidate keys inside `site/<sha>/` when the path is under a flipped
 * prefix, else null. A table prefix owns everything beneath it; `/help/`
 * also claims the slashless `/help`, which the mirror answers with the same
 * page. Prepended to the mirror candidates rather than replacing them, so a
 * page the build does not contain falls through to production resolution —
 * a flip never has to wait for full coverage of its prefix.
 */
export function routedKeys(
  path: string,
  routes: Routes,
  sha: string,
  links: Links = {},
): string[] | null {
  if (!sha || !routes.prefixes.some((p) => path.startsWith(p) || path + "/" === p)) return null;
  return buildKeys(path, `site/${sha}/`, links);
}

/**
 * Rewrite one URL attribute for a preview page: root-absolute paths get the
 * preview prefix so navigation stays inside the PR's build instead of
 * escaping onto the mirrored legacy site. Everything else — external,
 * protocol-relative, fragments, already-prefixed — returns null (leave as is).
 */
export function previewHref(value: string, prefix: string): string | null {
  if (!value.startsWith("/") || value.startsWith("//")) return null;
  if (value === prefix || value.startsWith(`${prefix}/`)) return null;
  return prefix + value;
}

/** `Content-Range: bytes 0-99/1234` -> the CloudFront sc_range_start/end pair. */
export function rangeOf(res: Response | null): { start: number; end: number } | null {
  const m = /^bytes (\d+)-(\d+)\//.exec(res?.headers.get("content-range") ?? "");
  return m ? { start: Number(m[1]), end: Number(m[2]) } : null;
}

/**
 * The record, as a plain object so it can be asserted on.
 *
 * Field names are CloudFront's, verbatim, from FIELDS in
 * cloudfront-logs-to-parquet.py. Calibrating the two series across the cutover
 * overlap is then a column-for-column comparison rather than a mapping
 * exercise -- and the mapping is the part that would rot.
 *
 * `null` means "this edge cannot know it", never zero. A fabricated zero in
 * sc_bytes or time_taken would understate transfer and latency forever, and
 * would look like real data while doing it.
 */
function logCf(cf: Record<string, unknown>): Record<string, unknown> {
  const { tlsExportedAuthenticator, tlsClientRandom, tlsClientAuth, ...kept } = cf;
  return kept;
}

export function accessRecord(
  req: Request,
  status: number,
  cacheStatus: string,
  res: Response | null,
  t0: number | null,
  size: number | null = null,
) {
  const cf = req.cf as IncomingRequestCfProperties | undefined;
  const url = new URL(req.url);
  const now = Date.now();
  const contentRange = rangeOf(res);
  return {
      type: "access",
      v: 1,

      // date and time are deliberately not split out: they are derivable from
      // ts, and splitting here would be a derived column at ingest (ADR 0002).
      ts: now,
      x_edge_location: cf?.colo ?? null,
      // Body bytes. CloudFront counts headers too, so this runs slightly low
      // against sc_bytes -- a known, constant-ish offset rather than a gap.
      sc_bytes: bytesOf(res, size),
      c_ip: req.headers.get("cf-connecting-ip"),
      cs_method: req.method,
      cs_host: url.host,
      cs_uri_stem: url.pathname,
      sc_status: status,
      cs_referer: req.headers.get("referer"),
      cs_user_agent: req.headers.get("user-agent"),
      cs_uri_query: url.search,
      // Deliberately not collected. CloudFront logs cookies, but this is a
      // static site that sets none, and starting to retain them would put
      // third-party tokens into a permanent archive for no analytical gain.
      // Collection is a separate act from filtering a copy -- see #69.
      cs_cookie: null,
      x_edge_result_type: cacheStatus,
      x_edge_request_id: req.headers.get("cf-ray"),
      x_host_header: req.headers.get("host"),
      cs_protocol: url.protocol.replace(":", ""),
      // Request bytes are not exposed to a Worker.
      cs_bytes: null,
      time_taken: t0 === null ? null : now - t0,
      x_forwarded_for: req.headers.get("x-forwarded-for"),
      ssl_protocol: cf?.tlsVersion ?? null,
      ssl_cipher: cf?.tlsCipher ?? null,
      x_edge_response_result_type: cacheStatus,
      cs_protocol_version: cf?.httpProtocol ?? null,
      // CloudFront field-level encryption. No analogue, kept for column parity.
      fle_status: null,
      fle_encrypted_fields: null,
      c_port: null,
      // Not separable from time_taken at the edge.
      time_to_first_byte: null,
      x_edge_detailed_result_type: cacheStatus,
      sc_content_type: res?.headers.get("content-type") ?? null,
      sc_content_len: res?.headers.get("content-length") ?? null,
      sc_range_start: contentRange?.start ?? null,
      sc_range_end: contentRange?.end ?? null,

      // Beyond CloudFront -- things Cloudflare hands us for nothing. Kept in a
      // separate block so the parity set above stays recognisable.
      cf_country: cf?.country ?? null,
      cf_continent: cf?.continent ?? null,
      cf_asn: cf?.asn ?? null,
      cf_as_organization: cf?.asOrganization ?? null,
      cf_client_tcp_rtt: cf?.clientTcpRtt ?? null,
      cf_client_accept_encoding: cf?.clientAcceptEncoding ?? null,

      // And then the whole thing, verbatim.
      //
      // We get one shot at this: a field not written here is not recoverable
      // later, and enumerating what we think Cloudflare exposes guarantees we
      // miss whatever it adds next. So do not enumerate -- keep the object.
      // Costs a few hundred bytes per request and removes the entire class of
      // "we should have logged that".
      //
      // Named fields above are kept anyway: they are the calibration surface
      // against CloudFront and should not move if Cloudflare renames something
      // in here. This is deliberate duplication.
      //
      // Only Cloudflare's own inferences about the connection go in. Request
      // headers do not: those carry user-supplied secrets (cookies,
      // authorization) that have no business in a permanent archive.
      //
      // Minus three per-connection fields, dropped by name so anything new
      // still lands. They were ~32% of every record and group nothing: the
      // exported authenticator and client random are unique per connection,
      // and tlsClientAuth is empty because the site never asks for a client
      // certificate (issue #30).
      cf: cf ? logCf(cf as unknown as Record<string, unknown>) : null,
  };
}

/** Shape of worker/src/linux-binaries.json (ADR 0018). */
export interface LinuxBinaries {
  /** The registry that owns bin/linux/ for `versions`; the Worker proxies to it. */
  origin: string;
  versions: string[];
  /** version -> container-binaries name -> `<distro>-<arch>/<R minor>` under bioc/bin/linux/. */
  aliases: Record<string, Record<string, string>>;
}

/**
 * ADR 0018: the registry path a Linux-binary request proxies to, or null to
 * fall through to the rest of the Worker. Two shapes:
 *
 *   /packages/<v>/<repo>/bin/linux/...                        (v in `versions`)
 *   /packages/<v>/container-binaries/<name>/src/contrib/<rest> (an alias row)
 *
 * An alias is rewritten to bioc/bin/linux/<dir>/src/contrib/<rest>, not
 * redirected: BiocManager probes the container URL for PACKAGES.gz. Unknown
 * names and other versions return null, so 3.24 and earlier keep their
 * redirect-table answer. Object.hasOwn because the names come from the URL:
 * "constructor" must not find Object.prototype's.
 */
export function linuxBinaryPath(path: string, cfg: LinuxBinaries): string | null {
  const alias = /^\/packages\/([^/]+)\/container-binaries\/([^/]+)\/src\/contrib\/(.*)$/.exec(path);
  if (alias) {
    const [, v, name, rest] = alias;
    const rows = Object.hasOwn(cfg.aliases, v) ? cfg.aliases[v] : null;
    return rows && Object.hasOwn(rows, name) ? `/packages/${v}/bioc/bin/linux/${rows[name]}/src/contrib/${rest}` : null;
  }
  const m = /^\/packages\/([^/]+)\/(.+?)\/bin\/linux\//.exec(path);
  return m && cfg.versions.includes(m[1]) && PKG_REPOS.includes(m[2]) ? path : null;
}

const LINUX_RESPONSE_HEADERS = ["etag", "content-type", "cache-control", "content-length", "accept-ranges", "content-range"];

/** The registry's response headers the Worker passes on for a Linux binary. */
export function linuxResponseHeaders(upstream: Headers): Headers {
  const out = new Headers();
  for (const h of LINUX_RESPONSE_HEADERS) {
    const v = upstream.get(h);
    if (v !== null) out.set(h, v);
  }
  // fetch() decodes a compressed body, so an encoded response's length is not
  // the length of the body the Worker sends on.
  if (upstream.has("content-encoding")) out.delete("content-length");
  return out;
}
