import {
  candidates,
  cacheControl,
  cacheUrl,
  servedType,
  withServedType,
  previewElsewhere,
  decodePath,
  notModified,
  redirectFor,
  logQuery,
  accessRecord,
  listablePrefix,
  packageShortUrlTarget,
  packageVignetteTarget,
  htmlDirTarget,
  isStatsPath,
  statsKey,
  statsNeedsSlash,
  bookShortUrl,
  needsSlash,
  previewHref,
  previewKeys,
  previewRest,
  buildKeys,
  requestKeys,
  probeKeys,
  isChecksPath,
  checksResponse,
  configVersions, contentPath, packagePath,
  isGone,
  contentResponse,
  siteConfig,
  inSiteBucket,
  withNoindex,
  ROBOTS_DISALLOW_ALL,
  notFoundCacheKey,
  NOT_FOUND_TTL,
  stagingPath,
  renderIndex,
  resolveLinks,
  withLiveVersions,
  linuxBinaryPath,
  linuxResponseHeaders,
  LINKS_KEY,
  ROUTES_KEY,
  type Links,
  type Redirects,
  type Routes,
  type SiteConfig,
} from "./keys.ts";
import { docType, docsKeys, docsTarget, renderedHeaders, unwantedScript } from "./docs.ts";
import { byteRange, REGISTRY_VERSIONS_KEY, registryTarget, serveRegistry, type RegistryVersions } from "./registry.ts";
import redirects from "./redirects.json";
import linuxBinaries from "./linux-binaries.json";
import { WorkflowEntrypoint, type WorkflowStep, type WorkflowEvent } from "cloudflare:workers";
import {
  approvalOutcome,
  detectDrift,
  notify,
  readPair,
  redirectVersionBound,
  rollInstanceId,
  DEFAULTS as ROLL_DEFAULTS,
  type Approval,
  type ReleaseRollParams,
} from "./workflows/release-roll.ts";

interface Env {
  /** Production's one bucket. Dev binds SITE and ARCHIVE instead (bucketFor). */
  BUCKET?: R2Bucket;
  /** The builders' keys (inSiteBucket). Falls back to BUCKET. */
  SITE?: R2Bucket;
  /** The mirror, the frozen archive and everything else. Falls back to BUCKET. */
  ARCHIVE?: R2Bucket;
  /** Which SiteConfig (keys.ts). Unset is production. */
  SITE_ENV?: string;
  LOGS?: AnalyticsEngineDataset;
  NOT_FOUND_KEY?: string;
  RELEASE_ROLL?: Workflow<ReleaseRollParams>;
  /** Where the release-roll alert posts. Unset = log only. */
  NOTIFY_URL?: string;
  /** registry-next's bucket, read only (dev: SiteConfig.registry). */
  REGISTRY?: R2Bucket;
  /** The assets-only Worker holding the checks pages (dev). */
  CHECKS?: Fetcher;
  /** The assets-only Worker holding the content build (contentPath). */
  CONTENT?: Fetcher;
  /** The assets-only Worker holding the package build (packagePath). */
  PACKAGES?: Fetcher;
}

/** The binding a key is read from: see inSiteBucket. Production has only BUCKET. */
function bucketFor(env: Env, key: string): R2Bucket {
  return ((inSiteBucket(key) ? env.SITE : env.ARCHIVE) ?? env.BUCKET)!;
}

/**
 * Small R2 objects the Worker steers by — upstream state, not configuration,
 * so checking them into the repo would mean a deploy per change. sync.sh
 * publishes the symlink map on every pull; site CI moves `site/latest`; an
 * operator writes `_routes.json` to flip a strangler route.
 *
 * Memoised per isolate rather than per request. Isolates are reused across
 * many requests, so this is roughly one Class B op per isolate per TTL. The
 * TTL is the lag between a write landing in the bucket and the Worker
 * following it.
 *
 * The *absence* of the object is cached too. Storing only successes means a
 * missing object never populates the cache, so every subsequent request
 * re-fetches it -- and this runs before the cache lookup, so that is an
 * R2 round trip on the hot path of every request including cache hits.
 * Measured: 146-159ms TTFB against 44-50ms once the map resolves.
 *
 * A read failure is different from a genuine absence: keep the last good
 * value rather than replacing it with nothing, which for the symlink map
 * would 404 every /packages/release/ URL on the site. Only back off from
 * retrying every request if we have something to serve meanwhile.
 */
function bucketCache<T>(
  key: string,
  parse: (o: R2ObjectBody) => Promise<T>,
  ttl = 300_000,
  bucket: (env: Env) => R2Bucket = (env) => bucketFor(env, key),
) {
  return memo(ttl, async (env) => {
    const obj = await bucket(env).get(key);
    return obj ? await parse(obj) : null;
  });
}

/** bucketCache's memo, for any load that throws on failure. */
function memo<T>(ttl: number, load: (env: Env) => Promise<T | null>) {
  let cache: { at: number; v: T | null } | null = null;
  return async (env: Env): Promise<T | null> => {
    if (cache && Date.now() - cache.at < ttl) return cache.v;
    try {
      cache = { at: Date.now(), v: await load(env) };
    } catch {
      if (cache) cache = { at: Date.now(), v: cache.v };
    }
    return cache?.v ?? null;
  };
}

const linksMap = bucketCache(LINKS_KEY, (o) => o.json<Links>());
const symlinks = async (env: Env): Promise<Links> => (await linksMap(env)) ?? {};
// 60s, not 300: this TTL is how long a route flip -- and more importantly a
// rollback -- takes to reach every isolate.
const routesTable = bucketCache(ROUTES_KEY, (o) => o.json<Routes>(), 60_000);
/** The route table: `_routes.json`, or the config's default when the bucket has none. */
const routesFor = async (env: Env): Promise<Routes | null> =>
  (await routesTable(env)) ?? siteConfig(env.SITE_ENV).routes;
// Which versions the registry publishes, and which are release and devel.
const registryVersions = bucketCache(REGISTRY_VERSIONS_KEY, (o) => o.json<RegistryVersions>(), 60_000, (env) => env.REGISTRY!);

// One reader per pointer key; a deployment only ever uses its own.
const pointers = new Map<string, (env: Env) => Promise<string | null>>();
/** The build id this deployment's pointer (`site/latest`, `site/dev`) names. */
function latestSha(env: Env): Promise<string | null> {
  const k = siteConfig(env.SITE_ENV).pointerKey;
  let read = pointers.get(k);
  if (!read) pointers.set(k, (read = bucketCache(k, async (o) => (await o.text()).trim(), 60_000)));
  return read(env);
}

/** The build sha the route table currently points at, or null if unset. `"latest"` follows this deployment's pointer. */
async function buildSha(env: Env, routes: Routes | null): Promise<string | null> {
  if (!routes?.prefixes?.length) return null;
  if (routes.build && routes.build !== "latest") return routes.build;
  return latestSha(env);
}

/** Does a page exist, by probeKeys: the mirror key in production, the build (and the archive) in dev. */
async function has(env: Env, key: string): Promise<boolean> {
  const cfg = siteConfig(env.SITE_ENV);
  if (cfg.registry && env.REGISTRY) {
    const vs = await registryVersions(env);
    const t = vs && docsTarget(`/${key}`, vs);
    if (t) {
      for (const k of await docsKeys(env.REGISTRY, t)) if (await env.REGISTRY.head(k)) return true;
      return false;
    }
  }
  const sha = cfg.mirrorFallback ? null : await buildSha(env, await routesFor(env));
  for (const k of probeKeys(key, sha, cfg)) if (await bucketFor(env, k).head(k)) return true;
  return false;
}

// A build's release/devel never change (the id is immutable), so one read per
// build per isolate; a failed read isn't kept, so the next request retries.
let buildLive: { sha: string; v: Promise<{ release: string | null; devel: string | null }> } | null = null;
function liveOf(env: Env, sha: string) {
  if (buildLive?.sha !== sha) {
    const text = async (k: string) => {
      const key = `site/${sha}/${k}`;
      return (await (await bucketFor(env, key).get(key))?.text())?.trim() ?? null;
    };
    const v = Promise.all([text("bioc-version"), text("bioc-devel-version")]).then(([release, devel]) => ({ release, devel }));
    v.catch(() => { if (buildLive?.v === v) buildLive = null; });
    buildLive = { sha, v };
  }
  return buildLive.v;
}

const packagesLive = memo(60_000, async (env) => {
  const res = await env.PACKAGES!.fetch("https://bioconductor.org/config.yaml");
  const live = res.ok ? configVersions(await res.text()) : null;
  if (!live) throw new Error(`config.yaml from the package Worker: ${res.status}`); // keeps the last good pair
  return live;
});

/** The symlink map with release/devel taken from the build being served (withLiveVersions). */
let merged: { base: Links; sha: string; links: Links } | null = null;
async function liveLinks(env: Env): Promise<Links> {
  const base = await symlinks(env);
  // The package Worker has the pages, so its build says which versions they are.
  const live = env.PACKAGES ? await packagesLive(env) : null;
  if (live) {
    const id = `${live.release} ${live.devel}`;
    if (merged?.base !== base || merged.sha !== id) merged = { base, sha: id, links: withLiveVersions(base, live) };
    return merged.links;
  }
  const sha = await buildSha(env, await routesFor(env));
  if (!sha) return base;
  if (merged?.base === base && merged.sha === sha) return merged.links;
  try {
    merged = { base, sha, links: withLiveVersions(base, await liveOf(env, sha)) };
    return merged.links;
  } catch {
    return base; // the mirror's links until the read works; not memoised, so retried
  }
}

export default {
  /**
   * The clock for the release-roll guard (docs/adr/0007). Cheap fetch-and-check
   * inline; a Workflow instance only when the pair has actually drifted past
   * what this deploy serves. Cron Triggers do not retry a failed invocation --
   * a transient fetch error here just waits for the next fire.
   */
  async scheduled(_event: ScheduledController, env: Env, _ctx: ExecutionContext): Promise<void> {
    if (!env.RELEASE_ROLL) return;
    const pair = await readPair();
    if (!detectDrift(pair, redirectVersionBound(redirects as Redirects)).drifted) return;
    // get-then-create rather than trusting create's duplicate semantics: an
    // instance already raised for this exact pair (see rollInstanceId) means
    // there is nothing new to react to.
    const id = rollInstanceId(pair);
    const existing = await env.RELEASE_ROLL.get(id).catch(() => null);
    if (!existing) await env.RELEASE_ROLL.create({ id, params: {} });
  },

  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const cfg = siteConfig(env.SITE_ENV);
    if (!cfg.noindex) return serve(req, env, ctx, cfg);
    if (new URL(req.url).pathname === "/robots.txt") {
      return new Response(ROBOTS_DISALLOW_ALL, { headers: { "content-type": "text/plain; charset=utf-8" } });
    }
    return withNoindex(await serve(req, env, ctx, cfg));
  },
};

async function serve(req: Request, env: Env, ctx: ExecutionContext, cfg: SiteConfig): Promise<Response> {
  const t0 = Date.now();
  if (req.method !== "GET" && req.method !== "HEAD") {
    return new Response("Method Not Allowed", {
      status: 405,
      headers: { allow: "GET, HEAD" },
    });
  }

  const url = new URL(req.url);
  const path = decodePath(url.pathname);
  if (path === null) return new Response("Bad Request", { status: 400 });

  // ADR 0018: Linux binaries are the registry's, proxied from it. Ahead of
  // the redirect table, which still sends 3.25's container-binaries/ to
  // GCS, and of the mirror, which holds none.
  const linux = linuxBinaryPath(path, linuxBinaries);
  // Dev: the registry's repositories from its bucket, Linux binaries and
  // their container aliases included, ahead of the proxy.
  if (cfg.registry && env.REGISTRY) {
    const res = (await registryFile(req, env, ctx, url, linux ?? path, t0)) ?? (await registryDoc(req, env, ctx, path, t0));
    if (res) return res;
  }
  if (linux) return linuxBinary(req, env, ctx, linux, t0);

  // The checks pages (packages/checks), from their own Worker at the same path.
  // Never in the edge cache: a deployment there does not purge it.
  if (env.CHECKS && isChecksPath(path)) {
    const res = checksResponse(await env.CHECKS.fetch(url.href, assetsInit(req)).catch(() => new Response("Bad Gateway", { status: 502 })));
    log(env, ctx, req, res.status, "CHECKS", res, t0);
    return res;
  }

  // Stats data files and pages from R2, never the edge cache (they are not purged).
  if (statsNeedsSlash(path)) {
    log(env, ctx, req, 308, "REDIRECT", null, t0);
    return new Response(null, {
      status: 308,
      headers: { location: url.origin + path + "/" + url.search, "cache-control": "public, max-age=3600" },
    });
  }
  const sk = statsKey(path);
  if (sk) {
    const { res, size } = await fromR2(req, env, [sk]);
    if (res.status !== 404) {
      log(env, ctx, req, res.status, "MISS", res, t0, size ?? null);
      return res;
    }
  }

  // Ahead of everything else: the redirect table, the short-URL rule and
  // the edge cache would all answer these paths wrongly.
  if (isStatsPath(path)) {
    log(env, ctx, req, 404, "MISS", null, t0);
    return notFound(env);
  }

  if (previewElsewhere(path, url.hostname)) {
    log(env, ctx, req, 404, "MISS", null, t0);
    return notFound(env);
  }

  // PR previews bypass the redirect table, the symlink map and the edge
  // cache: the prefix is rewritten on every push to the PR, so a cached
  // preview page is exactly the stale artifact a reviewer must never see.
  // HTML gets its root-absolute links rewritten under /_pr/<n>/ so clicking
  // through a preview stays in the preview (build output is unaware it is
  // served from a subpath). JS-constructed URLs are not caught; that is the
  // residual case wildcard-subdomain previews would close.
  const links = await liveLinks(env);
  let preview = previewKeys(path, links);
  let previewPrefix = preview ? `/_pr/${/^\/_pr\/(\d+)/.exec(path)![1]}` : null;
  // /_latest/ is the staging view of the same machinery: the build CI last
  // published, at its final URLs, before any prefix is flipped to it. No
  // pointer yet (site/latest unwritten) falls through to the mirror's 404.
  if (!preview && stagingPath(path)) {
    const sha = await latestSha(env);
    if (sha) {
      preview = buildKeys(previewRest(path), `site/${sha}/`, links);
      previewPrefix = "/_latest";
    }
  }
  if (preview) {
    let { res } = await fromR2(req, env, preview);
    // Pages the PR build does not contain — legacy mirror content, other
    // releases, checkResults — fall through to the production resolution,
    // so a reviewer can navigate the whole site without leaving the
    // preview. The link rewrite below applies to that HTML too, keeping
    // navigation inside /_pr/<n>/ either way.
    if (res.status === 404) {
      const fallback = candidates(previewRest(path), links);
      ({ res } = await fromR2(req, env, fallback));
    }
    const headers = new Headers(res.headers);
    headers.set("cache-control", "no-cache");
    let out = new Response(res.body, { status: res.status, headers });
    if (res.status === 200 && (headers.get("content-type") ?? "").includes("text/html")) {
      const prefix = previewPrefix!;
      const rewrite = (attr: string) => ({
        element(el: { getAttribute(n: string): string | null; setAttribute(n: string, v: string): void }) {
          const v = el.getAttribute(attr);
          const next = v && previewHref(v, prefix);
          if (next) el.setAttribute(attr, next);
        },
      });
      out = new HTMLRewriter()
        .on("a[href], link[href], area[href]", rewrite("href"))
        .on("img[src], script[src], iframe[src], source[src]", rewrite("src"))
        .on("form[action]", rewrite("action"))
        // Astro islands load their code from these attributes, not src.
        .on("astro-island[component-url]", rewrite("component-url"))
        .on("astro-island[renderer-url]", rewrite("renderer-url"))
        .transform(out);
    }
    log(env, ctx, req, res.status, "PREVIEW", res, t0);
    return out;
  }

  // Production answers many of these with a multi-hop chain that downgrades
  // to plaintext http along the way (MIGRATION.md, "Redirects"). One hop
  // instead: same destination, no downgrade. worker/gen-redirects.ts is
  // what produced redirects.json from inventory/htaccess-20260730.conf.
  if (isGone(path)) {
    const page = await notFound(env);
    page.headers.set("cache-control", "public, max-age=3600");
    log(env, ctx, req, 410, "GONE", null, t0);
    return new Response(req.method === "HEAD" ? null : page.body, { status: 410, headers: page.headers });
  }
  const redirect = redirectFor(path, redirects as Redirects);
  if (redirect) {
    log(env, ctx, req, redirect.status, "REDIRECT", null, t0);
    return new Response(null, {
      status: redirect.status,
      headers: { location: redirect.to, "cache-control": "public, max-age=3600" },
    });
  }

  // Ahead of the mirror: it holds wget's copies of some of these redirects'
  // bodies (books/OSCA), which would otherwise be served in place.
  const book = await bookRedirect(env, path, links);
  if (book) {
    log(env, ctx, req, 302, "REDIRECT", null, t0);
    return book;
  }

  // The site's pages come from their own Workers, ahead of the edge cache: a copy
  // there of the full build's page would shadow them.
  let asked = false;
  for (const [name, worker, at] of [
    ["CONTENT", env.CONTENT, contentPath(path)],
    ["PACKAGES", env.PACKAGES, packagePath(path, links)],
  ] as const) {
    if (!worker || !at) continue;
    asked = true;
    const res = await fromContent(req, worker, url.origin + at, path, name.toLowerCase());
    // A directory URL without its slash, which the build in R2 may not have yet.
    if (res === "slash") return slashRedirect(env, ctx, req, url, t0);
    if (res) {
      log(env, ctx, req, res.status, name, res, t0);
      return res;
    }
  }

  // Bindings bypass the edge HTTP cache entirely, so without this every
  // request is a billed Class B op against R2. Range requests skip the
  // cache to keep the 206 path simple.
  const ranged = req.headers.has("range");
  const cache = caches.default;

  // The strangler route table: a flipped prefix tries the Astro build's
  // keys first, with the mirror candidates still behind them so pages the
  // build lacks fall through. Keys carry the sha, so moving the pointer --
  // or rolling back -- invalidates the edge cache by construction.
  // With the mirror fallback off (dev), the mirror candidates are only
  // archived releases (requestKeys).
  const routes = await routesFor(env);
  const sha = await buildSha(env, routes);
  const { keys, lookup } = requestKeys(path, links, routes, sha, cfg);

  // Entries are keyed by resolved object, not request URL, so at most a
  // couple of local lookups -- and /help/, /help and /help/index.html all
  // land on the same one. On a routed path the build keys are matched, plus
  // only the mirror keys no build can own (mirrorOnly): any other mirror
  // entry cached before a build added that page would shadow it. So HTML the
  // build lacks still skips the edge cache; package files don't (#35).
  if (!ranged) {
    for (const key of lookup) {
      const cached = await cache.match(cacheUrl(url.origin, key));
      if (cached) {
        const hit = withServedType(key, cached);
        if (needsSlash(path, key)) return slashRedirect(env, ctx, req, url, t0);
        if (notModified(req, hit)) {
          log(env, ctx, req, 304, "HIT", null, t0);
          return new Response(null, { status: 304, headers: hit.headers });
        }
        log(env, ctx, req, hit.status, "HIT", hit, t0);
        return req.method === "HEAD"
          ? new Response(null, { status: hit.status, headers: hit.headers })
          : hit;
      }
    }
  }
  // After the positive lookup, so a real file cached since always wins.
  const negUrl = cacheUrl(url.origin, notFoundCacheKey(path, sha));
  // Safe for a path the content Worker was asked for: it is asked first every
  // time, so an entry here never hides a page that is new there.
  if (!ranged) {
    const hit = await cache.match(negUrl);
    if (hit) {
      const miss = new Response(req.method === "HEAD" ? null : hit.body, hit);
      if (asked) miss.headers.set("cache-control", "no-store");
      log(env, ctx, req, 404, "HIT", miss, t0);
      return miss;
    }
  }

  let { res, key, size } = await fromR2(req, env, keys);
  if (res.status === 404) {
    const listed = await listing(env, keys);
    if (listed) ({ res, key } = listed);
    else {
      const links = await liveLinks(env);
      const redir = (await packageRedirect(env, path, links)) ?? (await htmlDirRedirect(env, path, links));
      if (redir) {
        log(env, ctx, req, 302, "REDIRECT", null, t0);
        return redir;
      }
    }
  }

  // Only write what a later lookup can read. Before the slash redirect, so
  // repeating a slashless directory URL doesn't pay for its listing each time
  // (where the lookup has the page's key: see listing()).
  const slash = needsSlash(path, key);
  if (key && lookup.includes(key) && res.status === 200 && req.method === "GET" && !ranged) {
    ctx.waitUntil(cache.put(cacheUrl(url.origin, key), slash ? res : res.clone()));
  }
  if (slash) return slashRedirect(env, ctx, req, url, t0);
  // A final 404: nothing matched, no listing, no package redirect. Kept here, but
  // not by the client for a path the content Worker was asked for: its miss may
  // last only as long as its deployment takes to reach every location.
  if (!key && res.status === 404 && req.method === "GET" && !ranged) {
    res = new Response(res.body, res);
    res.headers.set("cache-control", `public, max-age=60, s-maxage=${NOT_FOUND_TTL}`);
    ctx.waitUntil(cache.put(negUrl, res.clone()));
  }
  if (asked && res.status === 404) {
    res = new Response(res.body, res);
    res.headers.set("cache-control", "no-store");
  }
  log(env, ctx, req, res.status, ranged ? "RANGE" : "MISS", res, t0, size ?? null);
  return res;
}

/** What to pass on of a request to an assets-only Worker, which ignores Range. */
function assetsInit(req: Request): RequestInit {
  const headers = new Headers();
  for (const h of ["if-none-match", "if-modified-since"]) {
    const v = req.headers.get(h);
    if (v !== null) headers.set(h, v);
  }
  // manual: a followed 307 would answer a slashless directory URL in place.
  return { method: req.method, headers, redirect: "manual" };
}

/**
 * The content or package Worker's answer for `url`, null to serve the path from the buckets,
 * or "slash" when all it lacks is its trailing slash.
 */
async function fromContent(req: Request, content: Fetcher, url: string, path: string, build: string): Promise<Response | "slash" | null> {
  try {
    const up = await content.fetch(url, assetsInit(req));
    const res = contentResponse(path, up, build);
    if (!res) {
      await up.body?.cancel();
      const to = up.headers.get("location");
      return up.status === 307 && to && !path.endsWith(".html") && new URL(to, url).href === `${url}/` ? "slash" : null;
    }
    const range = req.headers.get("range");
    if (res.status !== 200 || req.method !== "GET" || !range || req.headers.has("if-range")) return res;
    // ponytail: the whole file in memory for a part of it. An asset is 25 MiB at most, ours 3 MB.
    const bytes = await res.arrayBuffer();
    const r = byteRange(range, bytes.byteLength);
    res.headers.delete("content-length");
    res.headers.set("accept-ranges", "bytes");
    if (!r) return new Response(bytes, res);
    if (r === "unsatisfiable") {
      return new Response(null, { status: 416, headers: { "content-range": `bytes */${bytes.byteLength}` } });
    }
    res.headers.set("content-range", `bytes ${r.offset}-${r.offset + r.length - 1}/${bytes.byteLength}`);
    return new Response(bytes.slice(r.offset, r.offset + r.length), { status: 206, headers: res.headers });
  } catch {
    return null;
  }
}

/**
 * Pass a Linux-binary request through to the registry: status, body and the
 * headers R and caches use. The Worker adds no caching of its own: the
 * registry's cache-control stands. A registry that cannot be reached is a
 * 502; for PACKAGES.gz that makes BiocManager leave the container repository
 * out, so packages install from source.
 */
async function linuxBinary(req: Request, env: Env, ctx: ExecutionContext, path: string, t0: number): Promise<Response> {
  const headers = new Headers();
  for (const h of ["if-none-match", "range"]) {
    const v = req.headers.get(h);
    if (v !== null) headers.set(h, v);
  }
  let up: Response;
  try {
    up = await fetch(linuxBinaries.origin + path, { method: req.method, headers });
  } catch {
    log(env, ctx, req, 502, "PROXY", null, t0);
    return new Response("Bad Gateway", { status: 502 });
  }
  const res = new Response(req.method === "HEAD" ? null : up.body, {
    status: up.status,
    headers: linuxResponseHeaders(up.headers),
  });
  log(env, ctx, req, res.status, "PROXY", res, t0);
  return res;
}

/**
 * A registry repository path (registry.ts), or null to fall through. A
 * numbered version's immutable package file goes in the edge cache under its
 * path; index files and release/devel paths change in place and never do.
 */
async function registryFile(req: Request, env: Env, ctx: ExecutionContext, url: URL, path: string, t0: number): Promise<Response | null> {
  const vs = await registryVersions(env);
  const t = vs && registryTarget(path, vs);
  if (!t) return null;
  const ranged = req.headers.has("range");
  const cache = caches.default;
  const ck = cacheUrl(url.origin, `registry/${t.path}`);
  if (!t.index && !t.alias && !ranged) {
    const hit = await cache.match(ck);
    if (hit) {
      const status = notModified(req, hit) ? 304 : hit.status;
      log(env, ctx, req, status, "HIT", hit, t0);
      return status === 304 || req.method === "HEAD" ? new Response(null, { status, headers: hit.headers }) : hit;
    }
  }
  const out = await serveRegistry(req, env.REGISTRY!, t);
  if (!out) {
    log(env, ctx, req, 404, "MISS", null, t0);
    return notFound(env);
  }
  if (out.immutable && out.res.status === 200 && req.method === "GET" && !ranged) {
    ctx.waitUntil(cache.put(ck, out.res.clone()));
  }
  log(env, ctx, req, out.res.status, ranged ? "RANGE" : "MISS", out.res, t0, out.size);
  return out.res;
}

/**
 * A package's document (docs.ts), or null to fall through. The path stays the
 * same when the package's next version replaces it, so five minutes of cache
 * and never the edge's.
 */
async function registryDoc(req: Request, env: Env, ctx: ExecutionContext, path: string, t0: number): Promise<Response | null> {
  const vs = await registryVersions(env);
  const t = vs && docsTarget(path, vs);
  if (!t) return null;
  const html = /\.html?$/i.test(path);
  // HTML is rewritten on the way out, so a range of what is stored is not a range of what is sent.
  const headers = new Headers(req.headers);
  if (html) headers.delete("range");
  const keys = await docsKeys(env.REGISTRY!, t);
  let { res, key, size } = await fromR2(new Request(req, { headers }), env, keys, env.REGISTRY);
  if (key) {
    res.headers.set("cache-control", "public, max-age=300");
    res.headers.set("content-type", t.text ? "text/plain; charset=utf-8" : docType(path, res.headers.get("content-type")));
    for (const [k, v] of Object.entries(renderedHeaders(key))) res.headers.set(k, v);
    if (html) {
      res.headers.delete("content-length");
      res.headers.delete("accept-ranges");
      size = undefined;
      if (res.status === 200 && res.body) {
        res = new HTMLRewriter()
          .on("script[src]", {
            element(el) {
              if (unwantedScript(el.getAttribute("src")!)) el.remove();
            },
          })
          .transform(res);
      }
    }
  }
  log(env, ctx, req, res.status, res.status === 206 ? "RANGE" : "MISS", res, t0, size ?? null);
  return res;
}

// ponytail: 302 like the origin's observed answer, not a 301 -- browsers keep 301s forever.
function slashRedirect(env: Env, ctx: ExecutionContext, req: Request, url: URL, t0: number): Response {
  log(env, ctx, req, 302, "REDIRECT", null, t0);
  return new Response(null, {
    status: 302,
    headers: { location: url.pathname + "/" + url.search, "cache-control": "public, max-age=3600" },
  });
}

async function fromR2(
  req: Request,
  env: Env,
  keys: string[],
  from?: R2Bucket,
): Promise<{ res: Response; key: string | null; size?: number }> {
  for (const key of keys) {
    let obj: R2Object | R2ObjectBody | null;
    try {
      obj = await (from ?? bucketFor(env, key)).get(key, { onlyIf: req.headers, range: req.headers });
    } catch (e) {
      // R2 throws on a range past the end of the object (10039); uncaught, the
      // client got a 500. Answer as Apache does (issue #28) -- typically a
      // client resuming a download it already has in full.
      if (!String(e).includes("(10039)")) throw e;
      const head = await (from ?? bucketFor(env, key)).head(key);
      if (!head) continue;
      return {
        res: new Response(null, {
          status: 416,
          headers: { "content-range": `bytes */${head.size}` },
        }),
        key: null,
      };
    }
    if (!obj) continue;

    const headers = new Headers();
    obj.writeHttpMetadata(headers);
    // R2 returns no Content-Type at all when the object was stored without
    // one, so derive it rather than letting the browser sniff.
    headers.set("content-type", servedType(key, headers.get("content-type")));
    headers.set("etag", obj.httpEtag);
    // Same value under a non-standard name. If this survives on text/html
    // while `etag` does not, the header is being removed downstream rather
    // than never set -- which is the whole question.
    headers.set("x-r2-etag", obj.httpEtag);
    // Second validator, because something in the zone strips ETag from
    // text/html. Last-Modified survives, and onlyIf already forwards
    // If-Modified-Since to R2, so conditional requests still 304.
    headers.set("last-modified", obj.uploaded.toUTCString());
    headers.set("accept-ranges", "bytes");
    headers.set("cache-control", cacheControl(key));
    // Which Astro build answered, when one did -- the observable a route flip
    // is verified and debugged by. Absent on mirror-served responses.
    if (key.startsWith("site/")) headers.set("x-bioc-build", key.split("/")[1]);

    // No body means a precondition failed. If-None-Match/If-Modified-Since
    // failing means "unchanged" (304); If-Match/If-Unmodified-Since failing
    // is a real conflict (412).
    if (!("body" in obj)) {
      const unchanged =
        req.headers.has("if-none-match") || req.headers.has("if-modified-since");
      return { res: new Response(null, { status: unchanged ? 304 : 412, headers }), key };
    }

    if (obj.range && req.headers.has("range")) {
      const r = obj.range as { offset?: number; length?: number; suffix?: number };
      const offset = r.suffix !== undefined ? obj.size - r.suffix : r.offset ?? 0;
      const length = r.suffix !== undefined ? r.suffix : r.length ?? obj.size - offset;
      headers.set("content-range", `bytes ${offset}-${offset + length - 1}/${obj.size}`);
      return { res: new Response(obj.body, { status: 206, headers }), key };
    }

    const body = req.method === "HEAD" ? null : obj.body;
    // Workers derives Content-Length from the body, so a bodyless HEAD drops
    // it -- while Apache sends it. Worse than uniformly missing: a HEAD that
    // hits the edge cache inherits the cached GET's headers and does have it,
    // so the header appears or vanishes depending on cache state.
    if (!body) headers.set("content-length", String(obj.size));
    return { res: new Response(body, { status: 200, headers }), key, size: obj.size };
  }

  return { res: await notFound(env), key: null };
}

/**
 * The directory listings Apache generates and object storage has none of.
 *
 * Runs only after every candidate key has missed, so the R2 LIST it costs
 * falls on requests that were going to 404 anyway -- and only on the few
 * prefixes `listablePrefix()` recognises. Returned under the `index.html`
 * candidate key. Under checkResults/ the cache lookup above checks that key, so
 * a location with a fresh copy does not list again. On a routed path the rss/
 * and Archive/ pages are not cached and list every time: their keys are HTML
 * a build could own (mirrorOnly), so a cached listing could shadow its page.
 */
async function listing(env: Env, keys: string[]): Promise<{ res: Response; key: string } | null> {
  for (const key of keys) {
    const prefix = listablePrefix(key);
    if (!prefix) continue;

    const dirs: string[] = [];
    const files: { name: string; size: number }[] = [];
    // R2 caps a page at 1000. Archive/ holds 172 package directories today, so
    // one page covers it -- but a truncated listing is silently incomplete
    // content rather than an error, which is the failure this file exists to
    // avoid elsewhere. Page through instead of trusting the margin to hold.
    let cursor: string | undefined;
    do {
      const page = await bucketFor(env, prefix).list({ prefix, delimiter: "/", cursor });
      for (const p of page.delimitedPrefixes) dirs.push(p.slice(prefix.length, -1));
      for (const o of page.objects) files.push({ name: o.key.slice(prefix.length), size: o.size });
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
    // Nothing there is a real 404, not an empty page: every other prefix that
    // matches LISTABLE but holds nothing (devel before its first archived
    // build) should answer the way the origin does.
    if (!dirs.length && !files.length) continue;

    return {
      key,
      res: new Response(renderIndex(prefix, dirs, files), {
        headers: {
          "content-type": "text/html; charset=utf-8",
          // The one page on the site whose freshness is a TTL rather than a
          // purge. sync.sh purges the keys rclone wrote, and archiving a
          // tarball writes the tarball -- this page's key never changes, so it
          // would never be purged and a year-long s-maxage would freeze it.
          "cache-control": "public, max-age=300, s-maxage=3600",
        },
      }),
    };
  }
  return null;
}

/**
 * Master's package short URLs, reimplemented (issue #74; see packageShortUrl
 * in keys.ts for the measured behaviour). Runs only after every candidate key
 * has missed, so the up-to-eight R2 HEADs fall on requests that were going to
 * 404 anyway. 302 not 301, like master: which repo -- and whether the package
 * exists at all -- changes across releases. The probe resolves release/devel
 * through the symlink map, but the Location keeps the literal segment master
 * emits.
 */
async function packageRedirect(env: Env, path: string, links: Links): Promise<Response | null> {
  const exists = (key: string) => has(env, key);
  const to =
    (await packageVignetteTarget(path, links, exists)) ?? (await packageShortUrlTarget(path, links, exists));
  return to ? found(to) : null;
}

/** x.html missing but x/ a directory: 301 to x/, like master (htmlDirTarget). */
async function htmlDirRedirect(env: Env, path: string, links: Links): Promise<Response | null> {
  const t = htmlDirTarget(path);
  if (!t || !(await has(env, resolveLinks(t.key, links)))) return null;
  return new Response(null, { status: 301, headers: { location: t.location, "cache-control": "public, max-age=3600" } });
}

/** books/.htaccess: release first, then devel; no match falls through to a 404. */
async function bookRedirect(env: Env, path: string, links: Links): Promise<Response | null> {
  if (path === "/books" || path === "/books/") return found("/books/release/");
  const book = bookShortUrl(path);
  if (!book) return null;
  for (const v of ["release", "devel"]) {
    if (await has(env, resolveLinks(`books/${v}/${book}/index.html`, links))) {
      return found(`/books/${v}/${book}/`);
    }
  }
  return null;
}

/** 302 with master's TTL (Cache-Control: max-age=600, measured). */
function found(location: string): Response {
  return new Response(null, {
    status: 302,
    headers: { location, "cache-control": "public, max-age=600" },
  });
}

// The 404 page body, held per isolate like _routes.json: without this every
// uncached 404 cost one more R2 read just for its body (issue #38).
const notFoundPages = new Map<string, (env: Env) => Promise<string | null>>();

async function notFound(env: Env): Promise<Response> {
  const k = env.NOT_FOUND_KEY;
  let page = k ? notFoundPages.get(k) : undefined;
  if (k && !page) notFoundPages.set(k, (page = bucketCache(k, (o) => o.text())));
  const body = page ? await page(env) : null;
  const headers = new Headers({ "content-type": "text/html; charset=utf-8" });
  return new Response(body ?? "Not Found", { status: 404, headers });
}

/**
 * Per-request detail the zone dashboard cannot give us: which paths, which
 * crawlers, which ASNs. This is the open "is the bot traffic legitimate?"
 * question, and the only reason a Worker sits in the request path.
 *
 * Two sinks, one capture, and they are not interchangeable:
 *
 *   1. `console.log` -> Workers Trace Events Logpush -> R2. The complete,
 *      unsampled record download statistics are computed from. The trace
 *      envelope Logpush ships carries only URL, method, status and timing --
 *      no client IP, no user agent, no size -- so anything not written here
 *      is gone permanently and cannot be backfilled (ADR 0003).
 *   2. Analytics Engine. A dashboard, never the record: it samples, and the
 *      /24 truncation below is deliberate for the ranges question it answers.
 *
 * Do not "unify" these. Pointing statistics at the Analytics Engine shape
 * yields distinct-IP counts that are wrong and look entirely plausible.
 * Do not filter or aggregate in this function either -- it writes the record,
 * not a view of it (ADR 0002).
 */
function log(
  env: Env,
  ctx: ExecutionContext,
  req: Request,
  status: number,
  cacheStatus: string,
  res: Response | null = null,
  t0: number | null = null,
  size: number | null = null,
) {
  console.log(JSON.stringify(accessRecord(req, status, cacheStatus, res, t0, size)));

  if (!env.LOGS) return;
  const cf = req.cf as IncomingRequestCfProperties | undefined;

  // The open question is "distributed crawler activity across similar IP
  // ranges", which is a question about ranges, not individuals. Logging the
  // /24 (or /48) answers it without retaining full addresses.
  const ip = req.headers.get("cf-connecting-ip") ?? "";
  const range = ip.includes(":")
    ? ip.split(":").slice(0, 3).join(":") + "::/48"
    : ip.split(".").slice(0, 3).join(".") + ".0/24";
  ctx.waitUntil(
    Promise.resolve(
      env.LOGS.writeDataPoint({
        // Order is the schema. Appending only -- inserting a field would
        // shift every blob after it, so blob5 would silently start returning
        // user agents to a query that asked for cache status. The dataset
        // cannot be altered, so a mistake here is permanent for that dataset.
        blobs: [
          new URL(req.url).pathname,
          req.headers.get("user-agent") ?? "",
          cf?.country ?? "",
          String(cf?.asn ?? ""),
          cacheStatus,
          range,
          // blob7, new in v3. Separate from the path deliberately: the path is
          // what the client asked for, this is how. Two uses -- UTM
          // attribution, and spotting cache-busting query strings, which are
          // otherwise invisible because our cache key ignores the query, so
          // every variant collapses onto one path and reads as normal traffic.
          logQuery(new URL(req.url).search),
        ],
        doubles: [status],
        indexes: [String(cf?.asn ?? "")],
      }),
    ),
  );
}

/**
 * The release-roll guard (docs/adr/0007). Lives here rather than beside its
 * logic in workflows/release-roll.ts because a Workflow class must be exported
 * from wrangler's `main`, and because that module is also loaded by
 * `node --test`, which cannot resolve `cloudflare:workers`. Every decision in
 * this body is a call into that module's pure, tested functions; this is
 * binding plumbing only.
 *
 * Control flow between steps derives only from `event.payload` and step
 * returns -- never wall-clock time -- because replays re-execute it.
 */
export class ReleaseRollWorkflow extends WorkflowEntrypoint<Env, ReleaseRollParams> {
  async run(event: Readonly<WorkflowEvent<ReleaseRollParams>>, step: WorkflowStep) {
    const env = this.env;
    const p = { ...ROLL_DEFAULTS, ...event.payload };

    const drift = await step.do("detect", async () => {
      const pair = await readPair(p.originBase);
      const bound = redirectVersionBound(redirects as Redirects);
      return { pair, bound, ...detectDrift(pair, bound) };
    });
    if (!drift.drifted) return { outcome: "no-drift", ...drift };

    // Only a pointer crosses the step boundary. The key list itself is
    // unbounded and step outputs cap at 1 MiB.
    //
    // ponytail: one step, whole list in memory. ~129 LIST pages at 1000/page
    // for the 129k case in #34 -- I/O-bound, well inside the step's 1 GB state
    // and 30s *CPU* budget. If a prefix ever runs to millions, page into R2
    // incrementally across several steps instead of buffering.
    const plan = await step.do("plan-deletes", async () => {
      const manifestKey = `_ops/release-roll/${event.instanceId}/deletes.txt`;
      const keys: string[] = [];
      for (const prefix of p.atRiskPrefixes ?? []) {
        let cursor: string | undefined;
        do {
          const page = await env.BUCKET!.list({ prefix, cursor });
          for (const o of page.objects) keys.push(o.key);
          cursor = page.truncated ? page.cursor : undefined;
        } while (cursor);
      }
      await env.BUCKET!.put(manifestKey, keys.join("\n"));
      return { manifestKey, count: keys.length };
    });

    await step.do("alert-pending", () =>
      notify(env.NOTIFY_URL, `release roll detected: devel ${drift.pair.devel}, redirects bound ${drift.bound}. ` +
        `Missing versions: ${drift.missingRedirectVersions.join(", ")}. ` +
        `${plan.count} objects would be deleted (${plan.manifestKey}).`));

    // Buffered if the operator answers before we get here, so approving
    // straight off the alert does not race the instance.
    const approval = await step
      .waitForEvent<Approval>("approval", { type: "release-roll-approval", timeout: p.approvalTimeout })
      .then((e) => e.payload as Approval)
      .catch(() => null); // timeout throws; an unanswered alert is not consent

    const outcome = approvalOutcome(approval, plan.count, p.budget);
    if (outcome.act === "alert") {
      await step.do("alert-refused", () => notify(env.NOTIFY_URL, `release roll NOT applied: ${outcome.reason}`));
      return { outcome: "refused", reason: outcome.reason, ...plan };
    }

    // "Apply" is a record, not an action. Nothing here runs rsync or deletes an
    // object -- it publishes the approved decision, and the host-side sync is
    // what would read it. That gate does not exist in sync.sh yet.
    return await step.do("record-approval", async () => {
      const key = "_ops/release-roll/approved.json";
      const record = {
        at: new Date().toISOString(),
        instanceId: event.instanceId,
        pair: drift.pair,
        missingRedirectVersions: drift.missingRedirectVersions,
        deletes: plan,
        approval,
      };
      await env.BUCKET!.put(key, JSON.stringify(record, null, 2), {
        httpMetadata: { contentType: "application/json" },
      });
      return { outcome: "approved", key, reason: outcome.reason };
    });
  }
}
