// node --test worker/test.ts
import test from "node:test";
import { execFileSync } from "node:child_process";
import { registerHooks } from "node:module";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import {
  candidates,
  cacheControl,
  cacheUrl,
  contentType,
  decodePath,
  notModified,
  logQuery,
  resolveLinks,
  archiveFallback,
  redirectFor,
  listablePrefix,
  packageShortUrl,
  packageShortUrlTarget,
  packageVignetteTarget,
  htmlDirTarget,
  isStatsPath,
  statsKey,
  statsNeedsSlash,
  bookShortUrl,
  needsSlash,
  previewKeys,
  previewElsewhere,
  previewHref,
  previewRest,
  buildKeys,
  routedKeys,
  mirrorOnly,
  cacheKeys,
  notFoundCacheKey,
  stagingPath,
  renderIndex,
  servedType,
  withServedType,
  accessRecord,
  withLiveVersions,
  linuxBinaryPath,
  linuxResponseHeaders,
  siteConfig,
  inSiteBucket,
  isArchived,
  requestKeys,
  probeKeys,
  isChecksPath,
  contentPath, packagePath,
  contentResponse,
  withNoindex,
  ROBOTS_DISALLOW_ALL,
  type Redirects,
} from "./src/keys.ts";
import { docType, docsKeys, docsTarget, renderedHeaders, unwantedScript } from "./src/docs.ts";
import { byteRange, registryTarget, serveRegistry, type RegistryTarget } from "./src/registry.ts";
import redirects from "./src/redirects.json" with { type: "json" };
import linuxBinaries from "./src/linux-binaries.json" with { type: "json" };

// Real entries from the 2026-07-30 docroot listing, not invented ones.
// `find mirror -type l -printf '%P\t%l\n'` is what sync.sh publishes.
const LINKS = {
  "packages/release": "3.23",
  "packages/devel": "3.24",
  "books/release": "3.23",
  "packages/3.23/bioc/bin/windows/contrib/4.7": "4.6",
  "packages/2.10/extra/bin/windows64": "windows",
  "packages/1.8/lindsey/bin/macosx/i386": "universal",
  "packages/lindsey/release": "../release/lindsey",
  "packages/lindsey/index.html": "release/index.html",
  "packages/lindsey/stable": ".",
  "packages/omegahat/1.6/src/contrib/Source": ".",
  "checkResults/3.10/bioc-LATEST": "bioc-20200415",
  "checkResults/2.10/bioc-20120924": "bioc-LATEST/",
  "LoriTempToRemove/data/annotation/VIEWS":
    "/the/live/docroot/packages/3.18/data/annotation/VIEWS",
};

test("directory paths get index.html", () => {
  assert.deepEqual(candidates("/"), ["index.html"]);
  assert.deepEqual(candidates("/help/"), ["help/index.html"]);
  assert.deepEqual(candidates("/help/course-materials/"), [
    "help/course-materials/index.html",
  ]);
});

test("paths with extensions are served as-is", () => {
  assert.deepEqual(candidates("/help/index.html"), ["help/index.html"]);
  assert.deepEqual(candidates("/packages/release/bioc/src/contrib/DESeq2_1.0.tar.gz"), [
    "packages/release/bioc/src/contrib/DESeq2_1.0.tar.gz",
  ]);
});

test("extensionless paths try .html then /index.html", () => {
  assert.deepEqual(candidates("/help/faq"), [
    "help/faq.html",
    "help/faq/index.html",
    "help/faq",
  ]);
});

test("a dot in a parent directory does not count as an extension", () => {
  // /packages/3.24/bioc must not be mistaken for a file named "3.24"
  assert.deepEqual(candidates("/packages/3.24/bioc"), [
    "packages/3.24/bioc.html",
    "packages/3.24/bioc/index.html",
    "packages/3.24/bioc",
  ]);
});

test("malformed percent-escapes are rejected, valid ones decoded", () => {
  assert.equal(decodePath("/help/%ZZ"), null);
  assert.equal(decodePath("/help/a%20b.html"), "/help/a b.html");
  // Apache collapses repeated slashes and serves the page (issue #27).
  assert.equal(
    decodePath("/packages//release/bioc/vignettes/limma/inst/doc/intro.html"),
    "/packages/release/bioc/vignettes/limma/inst/doc/intro.html",
  );
  assert.equal(decodePath("//packages///2.12/"), "/packages/2.12/");
});

test("immutable only for version-stamped archives", () => {
  // Unhashed asset names: a fix must not be hidden from returning visitors,
  // and purge cannot reach browsers.
  for (const k of ["style/base/colors.css", "js/bioconductor.js", "help/index.html"]) {
    assert.match(cacheControl(k), /max-age=300/);
    assert.doesNotMatch(cacheControl(k), /immutable/);
  }
  // Version is in the filename, so these really never change.
  assert.match(cacheControl("packages/DESeq2_1.44.0.tar.gz"), /immutable/);
  assert.match(cacheControl("packages/x_1.0.tgz"), /immutable/);
  // Edge TTL is uniform; freshness comes from purge-on-sync.
  for (const k of ["a/b.css", "a/b.tar.gz"]) assert.match(cacheControl(k), /s-maxage=31536000/);
});

test("short-lived filetypes get the .htaccess FilesMatch browser TTL", () => {
  // These regenerate on every build, not just every sync -- PACKAGES/VIEWS
  // drive install.packages(), so a stale copy is a broken install, not just
  // a stale page. .htaccess (inventory/htaccess-20260730.conf:18-44).
  assert.match(cacheControl("packages/3.24/bioc/src/contrib/PACKAGES"), /max-age=30(?!\d)/);
  assert.match(cacheControl("packages/3.24/bioc/VIEWS"), /max-age=30(?!\d)/);
  assert.match(cacheControl("BiocInstaller.dcf"), /max-age=60(?!\d)/);
  // .js/.json: the one case where the port gives a *longer* browser TTL
  // than this repo's own 5 min default -- js/bioconductor.js is not
  // immutable (unhashed name), but it does regenerate slower than HTML.
  // Unhashed JS stays on the short default even though upstream .htaccess
  // says A600: purge clears the edge, never browsers, so a longer browser
  // TTL is exactly how a fix stays hidden from returning visitors.
  assert.match(cacheControl("js/bioconductor.js"), /max-age=300(?!\d)/);
  assert.match(cacheControl("shields/foo.svg"), /max-age=30(?!\d)/);
  // Not a FilesMatch type: falls through to the ordinary 5 min default.
  assert.match(cacheControl("style/base/colors.css"), /max-age=300(?!\d)/);
});

test("extensionless keys stay reachable (flattened redirects)", () => {
  // wget saves a redirect body under the requested path, so /books/OSCA is
  // stored as an extensionless HTML file and must still resolve.
  assert.deepEqual(candidates("/books/OSCA"), [
    "books/OSCA.html",
    "books/OSCA/index.html",
    "books/OSCA",
  ]);
});

test("content type falls back rather than serving none", () => {
  assert.match(contentType("style/base/colors.css"), /^text\/css/);
  assert.equal(contentType("packages/x_1.0.tar.gz"), "application/gzip");
  assert.match(contentType("site/abc/BiocInstaller.dcf"), /^text\/plain/);
  assert.match(contentType("books/OSCA"), /^text\/html/); // extensionless
  assert.match(contentType("packages/3.24/bioc"), /^text\/html/); // dot is a dir
});

test("a known text extension beats a stored octet-stream; nothing else does (issue #142)", () => {
  const raw = "application/octet-stream";
  const dir = "checkResults/3.22/bioc-LATEST/limma/raw-results";
  assert.equal(servedType(`${dir}/info.dcf`, raw), "text/plain; charset=utf-8");
  assert.equal(servedType(`${dir}/nebbiolo2/checksrc-out.txt`, "text/plain"), "text/plain");
  // Packages, and names whose type is only contentType()'s HTML guess, stay as stored.
  for (const k of ["a_1.0.tar.gz", "a_1.0.tgz", "a_1.0.zip", "PACKAGES", "PACKAGES.rds", "x.bam"]) assert.equal(servedType(k, raw), raw, k);
  // Stored without a type: contentType(), as before.
  assert.equal(servedType("BiocInstaller.dcf", null), "text/plain; charset=utf-8");
  assert.equal(servedType("books/OSCA", null), "text/html; charset=utf-8");
});

test("a copy cached with the old type is corrected on a hit (issue #142)", async () => {
  const cached = (type: string) => new Response("body", { headers: { "content-type": type, etag: '"x"' } });
  const out = withServedType("checkResults/3.22/bioc-LATEST/limma/raw-results/info.dcf", cached("application/octet-stream"));
  assert.equal(out.headers.get("content-type"), "text/plain; charset=utf-8");
  assert.equal(out.headers.get("etag"), '"x"');
  assert.equal(await out.text(), "body");
  // Nothing to correct: the cached response itself.
  const pkg = cached("application/octet-stream");
  assert.equal(withServedType("packages/3.22/bioc/src/contrib/a_1.0.tar.gz", pkg), pkg);
});

test("the live build's release/devel override the mirror's package aliases only", () => {
  const mirror = { "packages/release": "3.23", "packages/devel": "3.24", "checkResults/release": "3.23" };
  const rolled = withLiveVersions(mirror, { release: "3.24", devel: "3.25" });
  assert.equal(resolveLinks("packages/release/bioc/html/limma.html", rolled), "packages/3.24/bioc/html/limma.html");
  assert.equal(resolveLinks("packages/devel/bioc/src/contrib/PACKAGES", rolled), "packages/3.25/bioc/src/contrib/PACKAGES");
  assert.equal(rolled["checkResults/release"], "3.23"); // the build system's, not the site's
  assert.equal(mirror["packages/release"], "3.23"); // not mutated
  // Nothing usable from the build: the mirror's links, as the same object.
  assert.equal(withLiveVersions(mirror, null), mirror);
  assert.equal(withLiveVersions(mirror, { release: null, devel: null }), mirror);
  assert.equal(withLiveVersions(mirror, { release: "<html>", devel: "" }), mirror);
  // One usable value overrides that one alias only.
  assert.deepEqual(withLiveVersions(mirror, { release: "3.24", devel: null }), { ...mirror, "packages/release": "3.24" });
});

test("release and devel resolve as prefixes, not just as whole paths", () => {
  assert.equal(
    resolveLinks("packages/release/bioc/html/DESeq2.html", LINKS),
    "packages/3.23/bioc/html/DESeq2.html",
  );
  assert.equal(resolveLinks("packages/devel/bioc/VIEWS", LINKS), "packages/3.24/bioc/VIEWS");
  assert.equal(resolveLinks("packages/release", LINKS), "packages/3.23");
  assert.equal(resolveLinks("books/release/OSCA/index.html", LINKS), "books/3.23/OSCA/index.html");
});

test("contrib R-version aliases resolve -- the install.packages() path", () => {
  // One build serves two R versions. Losing this 404s installs on 4.7 while
  // every browse URL keeps working, so it fails quietly.
  assert.equal(
    resolveLinks("packages/3.23/bioc/bin/windows/contrib/4.7/DESeq2_1.44.0.zip", LINKS),
    "packages/3.23/bioc/bin/windows/contrib/4.6/DESeq2_1.44.0.zip",
  );
  assert.equal(
    resolveLinks("packages/2.10/extra/bin/windows64/contrib/x.zip", LINKS),
    "packages/2.10/extra/bin/windows/contrib/x.zip",
  );
  assert.equal(
    resolveLinks("packages/1.8/lindsey/bin/macosx/i386/contrib/y.tgz", LINKS),
    "packages/1.8/lindsey/bin/macosx/universal/contrib/y.tgz",
  );
});

test("relative targets resolve against the link's own directory, and chain", () => {
  // lindsey/release -> ../release/lindsey, then packages/release -> 3.23
  assert.equal(
    resolveLinks("packages/lindsey/release/html/index.html", LINKS),
    "packages/3.23/lindsey/html/index.html",
  );
  // Three hops, starting from a link on a file rather than a directory:
  //   packages/lindsey/index.html  (-> release/index.html)
  //   packages/lindsey/release/index.html  (-> ../release/lindsey)
  //   packages/release/lindsey/index.html  (-> 3.23)
  //   packages/3.23/lindsey/index.html
  // The lindsey repo's landing page, which is what that path means.
  assert.equal(
    resolveLinks("packages/lindsey/index.html", LINKS),
    "packages/3.23/lindsey/index.html",
  );
});

test("self-referential links collapse instead of looping", () => {
  // `stable -> .` means packages/lindsey/stable/X is packages/lindsey/X.
  assert.equal(resolveLinks("packages/lindsey/stable/src", LINKS), "packages/lindsey/src");
  assert.equal(
    resolveLinks("packages/omegahat/1.6/src/contrib/Source/pkg_1.0.tar.gz", LINKS),
    "packages/omegahat/1.6/src/contrib/pkg_1.0.tar.gz",
  );
});

test("cycles and escapes stop rather than hang or leave the docroot", () => {
  // bioc-20120924 -> bioc-LATEST/ -> bioc-20200415 is fine, but a map where
  // the two point at each other must still terminate.
  const cyclic = { "a/x": "y", "a/y": "x" };
  assert.doesNotThrow(() => resolveLinks("a/x/f.html", cyclic));

  // Absolute target escapes the mirror. Left unresolved, so it 404s -- which
  // is right: the unresolved key is a symlink and was never uploaded.
  assert.equal(
    resolveLinks("LoriTempToRemove/data/annotation/VIEWS", LINKS),
    "LoriTempToRemove/data/annotation/VIEWS",
  );
  // Climbing above the docroot is refused the same way.
  assert.equal(resolveLinks("a/b/c.html", { "a/b": "../../../etc" }), "a/b/c.html");
});

test("candidates resolves links on both sides of the index.html expansion", () => {
  // Directory link: only visible in the prefix, before expansion.
  assert.deepEqual(candidates("/packages/release/bioc/", LINKS), [
    "packages/3.23/bioc/index.html",
  ]);
  // File link: only visible after the expansion produced index.html.
  assert.deepEqual(candidates("/packages/lindsey/", LINKS), ["packages/3.23/lindsey/index.html"]);
  // Extensionless expansion, each candidate resolved, duplicates collapsed.
  assert.deepEqual(candidates("/packages/release/bioc", LINKS), [
    "packages/3.23/bioc.html",
    "packages/3.23/bioc/index.html",
    "packages/3.23/bioc",
  ]);
});

test("no link map means unchanged behaviour", () => {
  // The map is loaded from R2 at runtime; if it is missing the Worker must
  // still serve every non-symlinked path exactly as before.
  assert.deepEqual(candidates("/help/faq"), ["help/faq.html", "help/faq/index.html", "help/faq"]);
  assert.equal(resolveLinks("packages/release/bioc", {}), "packages/release/bioc");
});

test("listablePrefix matches only the directories the origin autoindexes", () => {
  // Measured against production, not guessed: within packages/ only Archive/
  // and its per-package subdirectories return 200 on a directory URL.
  assert.equal(
    listablePrefix("packages/3.23/bioc/src/contrib/Archive/index.html"),
    "packages/3.23/bioc/src/contrib/Archive/",
  );
  assert.equal(
    listablePrefix("packages/3.23/bioc/src/contrib/Archive/DelayedArray/index.html"),
    "packages/3.23/bioc/src/contrib/Archive/DelayedArray/",
  );
  // Two-segment repos, and the archive prefix archiveFallback() produces.
  assert.equal(
    listablePrefix("packages/3.23/data/annotation/src/contrib/Archive/index.html"),
    "packages/3.23/data/annotation/src/contrib/Archive/",
  );
  assert.equal(
    listablePrefix("archive.bioconductor.org/packages/3.15/bioc/src/contrib/Archive/index.html"),
    "archive.bioconductor.org/packages/3.15/bioc/src/contrib/Archive/",
  );
  assert.equal(listablePrefix("rss/index.html"), "rss/");

  // Everything else 403s on the origin and must keep 404ing here -- listing
  // them would publish ~1.35M crawlable pages bioconductor.org does not serve.
  assert.equal(listablePrefix("packages/3.23/bioc/src/contrib/index.html"), null);
  assert.equal(listablePrefix("packages/3.23/bioc/citations/bedbaser/index.html"), null);
  assert.equal(listablePrefix("packages/3.23/bioc/bin/windows/contrib/4.6/index.html"), null);
  assert.equal(listablePrefix("style/index.html"), null);
  // A file under a listable directory is a file, not a listing.
  assert.equal(
    listablePrefix("packages/3.23/bioc/src/contrib/Archive/DelayedArray/DelayedArray_0.38.0.tar.gz"),
    null,
  );
});

test("raw-results/ and its builder directories list, in production and dev (issue #138)", () => {
  const links = { ...LINKS, "checkResults/release": "3.23" };
  const listed = (path: string, cfg = siteConfig()) => {
    const { keys, lookup } = requestKeys(path, links, PROD_ROUTES, "abc123", cfg);
    const key = keys.find((k) => listablePrefix(k));
    // A listing outside the edge-cache lookup would cost an R2 LIST per request.
    if (key) assert.ok(lookup.includes(key), key);
    return key ? { prefix: listablePrefix(key), slash: needsSlash(path, key) } : null;
  };
  const dir = "checkResults/3.23/bioc-LATEST/limma/raw-results/";
  assert.deepEqual(listed(`/${dir}`), { prefix: dir, slash: false });
  assert.deepEqual(listed(`/${dir}nebbiolo1/`), { prefix: `${dir}nebbiolo1/`, slash: false });
  assert.deepEqual(listed(`/${dir.slice(0, -1)}`), { prefix: dir, slash: true });
  assert.deepEqual(listed("/checkResults/release/bioc-LATEST/limma/raw-results"), { prefix: dir, slash: true });
  for (const p of ["/checkResults/", "/checkResults/3.23/", "/checkResults/3.23/bioc-LATEST/", "/checkResults/3.23/bioc-LATEST/limma/",
    `/${dir}nebbiolo1/deeper/`, `/${dir}info.dcf`, "/checkResults/nope/bioc-LATEST/limma/raw-results/"]) assert.equal(listed(p), null, p);
  // Dev has the archived releases' reports only.
  const old = "checkResults/3.22/bioc-LATEST/limma/raw-results/";
  assert.deepEqual(listed(`/${old}`, siteConfig("dev")), { prefix: old, slash: false });
  assert.equal(listed(`/${dir}`, siteConfig("dev")), null);
  // The other listings stay out of it with "/" routed: a cached one could shadow a build's page.
  for (const p of ["/rss/", "/packages/3.24/bioc/src/contrib/Archive/"]) {
    const { keys, lookup } = requestKeys(p, links, PROD_ROUTES, "abc123", siteConfig());
    const key = keys.find((k) => listablePrefix(k));
    assert.ok(key && !lookup.includes(key), p);
  }
});

/** The Worker itself, over a fake R2 bucket and edge cache. Node lacks `cloudflare:workers` and wants an attribute on JSON imports. */
async function workerOver(objects: Record<string, string>, bindings: Record<string, unknown> = {}) {
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === "cloudflare:workers") return { url: "data:text/javascript,export class WorkflowEntrypoint {}", shortCircuit: true };
      const found = next(specifier, context);
      return specifier.endsWith(".json") ? { ...found, importAttributes: { type: "json" } } : found;
    },
  });
  const { default: worker } = await import("./src/index.ts");
  hooks.deregister();

  const lists: string[] = [];
  const BUCKET = {
    get: async (key: string) =>
      key in objects
        ? {
            text: async () => objects[key], json: async () => JSON.parse(objects[key]),
            body: objects[key], size: objects[key].length, httpEtag: '"r2"', uploaded: new Date(0), writeHttpMetadata() {},
          }
        : null,
    head: async () => null,
    list: async ({ prefix }: { prefix: string }) => {
      lists.push(prefix);
      const under = Object.keys(objects).filter((k) => k.startsWith(prefix));
      return { delimitedPrefixes: [], objects: under.map((key) => ({ key, size: objects[key].length })), truncated: false };
    },
  };
  const entries = new Map<string, Response>();
  const cache = {
    match: async (url: string) => entries.get(url)?.clone(),
    put: async (url: string, res: Response) => void entries.set(url, res),
  };
  Object.assign(globalThis, { caches: { default: cache } });
  const send = async (path: string, init?: RequestInit) => {
    const pending: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => void pending.push(p) } as unknown as ExecutionContext;
    const res = await worker.fetch(new Request(`https://bioconductor.org${path}`, init), { BUCKET, ...bindings } as never, ctx);
    await Promise.all(pending);
    return res;
  };
  return { send, cache, lists };
}

test("the Worker corrects a cached .dcf's type, and a slashless listing fills the cache (issues #138, #142)", async (t) => {
  t.mock.method(console, "log", () => {}); // the access log
  const dir = "checkResults/3.22/bioc-LATEST/limma/raw-results/";
  const { send, cache, lists } = await workerOver({
    "_routes.json": JSON.stringify(PROD_ROUTES),
    "site/latest": "abc123",
    [`${dir}nebbiolo2/checksrc-out.txt`]: "log",
  });

  // Only in the cache, so anything but a hit is a 404.
  await cache.put(cacheUrl("https://bioconductor.org", `${dir}info.dcf`),
    new Response("Package: limma", { headers: { "content-type": "application/octet-stream", etag: '"x"' } }));
  for (const [init, status, body] of [
    [{}, 200, "Package: limma"],
    [{ method: "HEAD" }, 200, ""],
    [{ headers: { "if-none-match": '"x"' } }, 304, ""],
  ] as const) {
    const res = await send(`/${dir}info.dcf`, init);
    assert.equal(res.status, status);
    assert.equal(res.headers.get("content-type"), "text/plain; charset=utf-8", JSON.stringify(init));
    assert.equal(await res.text(), body);
  }

  const builder = `/${dir}nebbiolo2`;
  const redirect = await send(builder);
  assert.equal(redirect.status, 302);
  assert.equal(redirect.headers.get("location"), `${builder}/`);
  const page = await send(`${builder}/`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /checksrc-out\.txt/);
  assert.deepEqual(lists, [`${dir}nebbiolo2/`], "one LIST, for the first request");
});

test("contentPath: the address the assets Worker answers 200, or null for the package build's paths", () => {
  for (const [path, asked] of [
    ["/", "/"],
    ["/index.html", "/"],
    ["/about/", "/about/"],
    ["/about/index.html", "/about/"],
    ["/about", "/about"],
    ["/x/foo.html", "/x/foo"],
    ["/x/foo", "/x/foo"],
    ["/help/", "/help/"],
    ["/help/searching/", "/help/searching/"],
    ["/nextflow/", "/nextflow/"],
    ["/booksellers/", "/booksellers/"],
    // Encoded per segment, the assets Worker's canonical form.
    ["/a b/c?#%41.png", "/a%20b/c%3F%23%2541.png"],
  ]) assert.equal(contentPath(path), asked, path);
  for (const path of [
    "/packages", "/packages/", "/packages/release/bioc/html/limma.html", "/next", "/next/", "/next.html",
    "/pagefind/pagefind.js", "/help/search", "/help/search/", "/help/search.html", "/help/search/index.html",
    "/developers/help_wanted/", "/developers/new_packages.html", "/developers/new_packages/x",
    "/sitemap.xml", "/sitemap-0.xml", "/sitemap-index.xml", "/robots.txt",
    "/bioc-version", "/bioc-devel-version", "/config.yaml", "/js/versions.js",
    "/checkResults/", "/checkResults/3.24/", "/books/release/OSCA/", "/shields/build/release/bioc/limma.svg",
    "/x/../packages/limma", "/./about/", "/about/...html", "/about/..html", "/about/.html",
  ]) assert.equal(contentPath(path), null, path);
});

test("contentResponse: only 200, 206 and 304, with our cache rule and type", async () => {
  for (const status of [301, 302, 307, 404, 412, 416, 500]) assert.equal(contentResponse("/about/", new Response(null, { status })), null, `${status}`);
  const upstream = "public, max-age=0, must-revalidate";
  const page = contentResponse("/about/", new Response("page", { headers: { "content-type": "text/html", etag: '"c"', "cache-control": upstream } }))!;
  assert.equal(page.status, 200);
  assert.equal(await page.text(), "page");
  assert.equal(page.headers.get("cache-control"), "public, max-age=300, s-maxage=31536000");
  assert.equal(page.headers.get("content-type"), "text/html");
  assert.equal(page.headers.get("etag"), '"c"');
  assert.equal(page.headers.get("x-bioc-build"), "content");
  // The assets Worker names no type for an extensionless file.
  const version = contentResponse("/bioc-version", new Response(new Blob(["3.24"])))!;
  assert.equal(version.headers.get("content-type"), "text/plain; charset=utf-8");
  assert.equal(contentResponse("/bioc-version", new Response(null, { status: 304 }))!.headers.get("content-type"), null);
  assert.equal(contentResponse("/x.svg", new Response("s", { status: 206 }))!.status, 206);
  const index = contentResponse("/pagefind/fragment/en_1.pf_fragment", new Response(new Blob(["z"])), "packages")!;
  assert.equal(index.headers.get("content-type"), "application/gzip");
});

test("the Worker asks CONTENT before the buckets, and never caches its answer", async (t) => {
  t.mock.method(console, "log", () => {}); // the access log
  const asked: string[] = [];
  let answer: () => Response = () => new Response("content", { headers: { "content-type": "text/html" } });
  const CONTENT = {
    fetch: async (url: string, init: RequestInit) => {
      assert.equal(init.redirect, "manual");
      asked.push(`${init.method} ${new URL(url).pathname} ${new Headers(init.headers).get("range") ?? ""}`.trim());
      return answer();
    },
  };
  const objects = { "site/dev": "abc123", "site/abc123/about/index.html": "build" };
  const { send, cache } = await workerOver(objects, { SITE_ENV: "dev", CONTENT });
  const put = t.mock.method(cache, "put");

  const page = await send("/about/index.html", { headers: { range: "bytes=0-1" } });
  assert.equal(await page.text(), "co");
  assert.equal(page.headers.get("x-bioc-build"), "content");
  assert.equal(page.headers.get("x-robots-tag"), "noindex");
  assert.equal(page.status, 206);
  assert.equal(page.headers.get("content-range"), "bytes 0-1/7");
  assert.deepEqual(asked, ["GET /about/"]);
  const past = await send("/about/", { headers: { range: "bytes=7-" } });
  assert.equal(past.status, 416);
  assert.equal(past.headers.get("content-range"), "bytes */7");
  const changed = await send("/about/", { headers: { range: "bytes=0-1", "if-range": '"old"' } });
  assert.equal(await changed.text(), "content");
  await send("/about/");
  assert.equal(put.mock.callCount(), 0, "a CONTENT answer is not put in the edge cache");

  // A miss there, a redirect there or a failure there: the build, as before.
  for (const miss of [
    () => new Response(null, { status: 404 }),
    () => new Response(null, { status: 307, headers: { location: "/about/" } }),
    (): Response => { throw new Error("unreachable"); },
  ]) {
    answer = miss;
    const slash = await send("/about", { method: "HEAD" });
    assert.equal(slash.status, 302);
    assert.equal(slash.headers.get("location"), "/about/");
  }
  // A page the build in R2 lacks still gets its slash, but no other redirect is followed.
  answer = () => new Response(null, { status: 307, headers: { location: "/new-page/" } });
  assert.equal((await send("/new-page")).headers.get("location"), "/new-page/");
  answer = () => new Response(null, { status: 307, headers: { location: "https://example.org/" } });
  assert.equal((await send("/elsewhere")).status, 404);
  put.mock.resetCalls();
  answer = () => new Response(null, { status: 404 });
  for (const init of [{ method: "HEAD" }, { headers: { range: "bytes=0-1" } }]) {
    assert.equal((await send("/new-page/", init)).headers.get("cache-control"), "no-store");
  }
  const gone = await send("/new-page/");
  assert.equal(gone.status, 404);
  assert.equal(gone.headers.get("cache-control"), "no-store");
  // That 404 is kept at the edge, though not by the client...
  assert.equal(put.mock.callCount(), 1);
  const match = t.mock.method(cache, "match", async (u: string) =>
    String(u).includes("_404/") ? new Response("old", { status: 404, headers: { "cache-control": "public, max-age=60" } }) : undefined);
  const kept = await send("/new-page/");
  assert.equal(await kept.text(), "old");
  assert.equal(kept.headers.get("cache-control"), "no-store");
  // ...and does not hide the page once the content Worker has it.
  answer = () => new Response("new", { headers: { "content-type": "text/html" } });
  assert.equal(await (await send("/new-page/")).text(), "new");
  match.mock.restore();

  // The package build's paths are not asked, and their 404s are cached as before.
  asked.length = 0;
  assert.equal((await send("/next/nothing/")).status, 404);
  assert.deepEqual(asked, []);
  assert.equal(put.mock.callCount(), 2);
});

test("production: content from CONTENT when bound, the build without it or when it fails; retired pages answer 410", async (t) => {
  t.mock.method(console, "log", () => {});
  const objects = {
    "_routes.json": '{"build":"latest","prefixes":["/"]}', "site/latest": "abc123",
    "site/abc123/about/index.html": "build", "site/abc123/config.yaml": "release_version",
    "dashboard/index.html": "mirror", "help/publications/index.html": "mirror",
  };
  let up = true;
  const CONTENT = { fetch: async () => { if (!up) throw new Error("down"); return new Response("content"); } };
  const on = await workerOver(objects, { CONTENT });
  assert.equal(await (await on.send("/about/")).text(), "content");
  assert.equal(await (await on.send("/config.yaml")).text(), "release_version");
  for (const path of ["/dashboard", "/dashboard/", "/dashboard/index.html", "/dashboard.html", "/developers/gitlog/", "/rss/new_packages.rss"]) {
    assert.equal((await on.send(path)).status, 410, path);
  }
  const moved = await on.send("/help/publications/");
  assert.equal(moved.status, 301);
  assert.equal(moved.headers.get("location"), "https://impact.bioconductor.org/");
  up = false;
  assert.equal(await (await on.send("/about/")).text(), "build");
  const off = await workerOver(objects, {});
  assert.equal(await (await off.send("/about/")).text(), "build");
});

test("packagePath: the package build's pages in the Worker's form, and no package file", () => {
  const links = { "packages/release": "3.24", "packages/devel": "3.25" };
  for (const [path, asked] of [
    ["/packages/release/bioc/html/limma.html", "/packages/3.24/bioc/html/limma"],
    ["/packages/3.25/data/annotation/html/org.Hs.eg.db.html", "/packages/3.25/data/annotation/html/org.Hs.eg.db"],
    ["/packages/release", "/packages/3.24"], ["/packages/devel/", "/packages/3.25/"],
    ["/packages/release/BiocViews.html", "/packages/3.24/BiocViews"],
    ["/packages/3.24/workflows/index.html", "/packages/3.24/workflows/"], ["/packages/3.24/bioc", "/packages/3.24/bioc"],
    ["/next", "/next"], ["/next/", "/next"], ["/next.html", "/next"], ["/next/bioc/", "/next/bioc/"],
    ["/help/search/index.html", "/help/search/"], ["/pagefind/pagefind.js", "/pagefind/pagefind.js"],
    ["/packages/devel/books/html/OMA.html", "/packages/3.25/books/html/OMA"], ["/packages/3.25/books/", "/packages/3.25/books/"], ["/_astro/x.js", "/_astro/x.js"],
  ]) assert.equal(packagePath(path, links), asked, path);
  for (const path of [
    "/", "/about/", "/packages", "/packages/", "/packages/limma", "/packagesx/", "/packages/stats/bioc/limma/",
    "/packages/release/bioc/src/contrib/PACKAGES", "/packages/release/bioc/src/contrib/limma_4.0.1.tar.gz",
    "/packages/release/bioc/VIEWS", "/packages/release/bioc/html", "/packages/release/bioc/html/",
    "/packages/release/bioc/vignettes/limma/inst/doc/x.html", "/packages/3.22/bioc/html/limma.html",
    "/config.yaml", "/js/versions.js", "/bioc-version", "/robots.txt", "/sitemap.xml", "/packages/3.22", "/packages/3.22/",
    "/packages/3.24/../3.25/", "/packages/3.24/../x.html", "/packages/release/bioc/html/.html",
  ]) assert.equal(packagePath(path, links), null, path);
});

test("the Worker asks PACKAGES for package pages; version files and missing pages come from the build in R2", async (t) => {
  t.mock.method(console, "log", () => {});
  const files: Record<string, string> = {
    "/config.yaml": "release_version: 3.25",
    "/packages/3.24/bioc/html/limma": "new", "/_astro/p.js": "chunk", "/packages/3.24/": "index",
  };
  const asked: string[] = [];
  const PACKAGES = { fetch: async (u: string) => {
    const p = new URL(u).pathname;
    asked.push(p);
    return p in files ? new Response(files[p]) : new Response(null, { status: 404 });
  } };
  const CONTENT = { fetch: async () => new Response(null, { status: 404 }) };
  const { send } = await workerOver({
    "site/dev": "abc123", "site/abc123/packages/3.24/bioc/html/edgeR.html": "full build", "site/abc123/config.yaml": "release_version: 3.24",
  }, { SITE_ENV: "dev", CONTENT, PACKAGES });
  const page = await send("/packages/3.24/bioc/html/limma.html");
  assert.equal(await page.text(), "new");
  assert.equal(page.headers.get("x-bioc-build"), "packages");
  assert.equal(await (await send("/_astro/p.js")).text(), "chunk");
  assert.equal(await (await send("/packages/3.24/")).text(), "index");
  assert.equal(await (await send("/config.yaml")).text(), "release_version: 3.24");
  assert.equal(await (await send("/packages/3.24/bioc/html/edgeR.html")).text(), "full build");
  assert.equal((await send("/packages/3.24/bioc/html/nope.html")).headers.get("cache-control"), "no-store");
  asked.length = 0;
  await send("/packages/3.24/bioc/src/contrib/limma_1.0.tar.gz");
  assert.deepEqual(asked, []);
});

test("renderIndex links absolutely and sorts", () => {
  const html = renderIndex(
    "packages/3.23/bioc/src/contrib/Archive/DelayedArray/",
    [],
    [
      { name: "DelayedArray_0.38.1.tar.gz", size: 2 },
      { name: "DelayedArray_0.38.0.tar.gz", size: 1 },
    ],
  );
  // Absolute, because this page also answers the URL without the trailing
  // slash -- Apache 301s that first, and relative hrefs would resolve a
  // directory too high without the redirect.
  assert.match(
    html,
    /href="\/packages\/3\.23\/bioc\/src\/contrib\/Archive\/DelayedArray\/DelayedArray_0\.38\.0\.tar\.gz"/,
  );
  assert.ok(html.indexOf("0.38.0") < html.indexOf("0.38.1"));
  assert.match(html, /href="\/packages\/3\.23\/bioc\/src\/contrib\/Archive\/">Parent Directory/);
  // Subdirectories keep their trailing slash, or the link lands on the
  // extensionless-file candidate instead of the directory.
  assert.match(renderIndex("rss/", ["build"], []), /href="\/rss\/build\/">build\/</);
});

test("archiveFallback keys archived packages onto the migrated OSN layout", () => {
  // Real shape from .htaccess:65-83 -- versions before the current
  // release/devel pair had their src/contrib tarballs 302'd to OSN.
  assert.equal(
    archiveFallback("packages/2.10/bioc/src/contrib/DESeq_1.0.tar.gz", LINKS),
    "archive.bioconductor.org/packages/2.10/bioc/src/contrib/DESeq_1.0.tar.gz",
  );
  // The "Archive/" subpath (old versions-of-versions) is not special-cased
  // in the port -- same version gate, same key shape.
  assert.equal(
    archiveFallback("packages/3.15/bioc/src/contrib/Archive/DESeq2/DESeq2_1.20.0.tar.gz", LINKS),
    "archive.bioconductor.org/packages/3.15/bioc/src/contrib/Archive/DESeq2/DESeq2_1.20.0.tar.gz",
  );
  // Current release/devel are never archived -- their tarballs live in the
  // ordinary docroot mirror, same as everything else under packages/3.23/.
  assert.equal(archiveFallback("packages/3.23/bioc/html/DESeq2.html", LINKS), null);
  assert.equal(archiveFallback("packages/3.24/bioc/src/contrib/PACKAGES", LINKS), null);
  // Not a "packages/<version>/" path at all -- named repos (lindsey,
  // omegahat) and non-package prefixes (help/, checkResults/) don't match.
  assert.equal(archiveFallback("packages/lindsey/release/index.html", LINKS), null);
  assert.equal(archiveFallback("checkResults/3.10/bioc-LATEST/index.html", LINKS), null);

  // Which versions are current is read from the symlink map, not compiled
  // in. Roll release to 3.25 and 3.23 becomes archivable with no deploy --
  // the case a hardcoded pair would have got wrong until someone shipped.
  const rolled = { "packages/release": "3.25", "packages/devel": "3.26" };
  assert.equal(
    archiveFallback("packages/3.23/bioc/src/contrib/x.tar.gz", rolled),
    "archive.bioconductor.org/packages/3.23/bioc/src/contrib/x.tar.gz",
  );
  assert.equal(archiveFallback("packages/3.25/bioc/src/contrib/x.tar.gz", rolled), null);

  // No map means we cannot tell current from archived. Add nothing: a wrong
  // archive key would be a silently wrong 200, a missing one only the 404
  // we were already serving.
  assert.equal(archiveFallback("packages/2.10/bioc/src/contrib/x.tar.gz", {}), null);
});

test("package short URLs parse: bare, versioned, release/devel, trailing slash", () => {
  // Measured production behaviour, 2026-08-08 (issue #74).
  assert.deepEqual(packageShortUrl("/packages/DECIPHER"), { ver: "release", pkg: "DECIPHER" });
  assert.deepEqual(packageShortUrl("/packages/3.23/DECIPHER"), { ver: "3.23", pkg: "DECIPHER" });
  assert.deepEqual(packageShortUrl("/packages/3.23/DECIPHER/"), { ver: "3.23", pkg: "DECIPHER" });
  assert.deepEqual(packageShortUrl("/packages/devel/DECIPHER"), { ver: "devel", pkg: "DECIPHER" });
  // Dotted names are the case candidates() cannot help with: the last
  // segment reads as having an extension, so only the bare key was tried.
  assert.deepEqual(packageShortUrl("/packages/BSgenome.Hsapiens.UCSC.hg38"), {
    ver: "release",
    pkg: "BSgenome.Hsapiens.UCSC.hg38",
  });
});

test("bare package short URL falls back from release to devel (bioc-infrastructure#50)", async () => {
  // Fake R2: `has` lists the real keys; the symlink map resolves release/devel.
  const target = (path: string, ...has: string[]) =>
    packageShortUrlTarget(path, LINKS, async (key) => has.includes(key));
  const devel = "packages/3.24/bioc/html/BenchHub.html";
  const release = "packages/3.23/bioc/html/BenchHub.html";
  // Devel-only: release misses in every repo, devel hits; literal `devel` kept.
  assert.equal(await target("/packages/BenchHub", devel), "/packages/devel/bioc/html/BenchHub.html");
  // Both: release wins.
  assert.equal(await target("/packages/BenchHub", devel, release), "/packages/release/bioc/html/BenchHub.html");
  // Devel-only in a non-bioc repo is still found.
  assert.equal(
    await target("/packages/affydata", "packages/3.24/data/experiment/html/affydata.html"),
    "/packages/devel/data/experiment/html/affydata.html",
  );
  // Neither.
  assert.equal(await target("/packages/NotARealPackage99"), "/about/removed-packages/");
  // A bare miss that looks like a file still goes there: master, measured
  // 2026-12-16, sends /packages/NoSuchThing.html and /packages/NoSuch.pdf
  // to removed-packages too (#141).
  assert.equal(await target("/packages/NoSuchThing.html"), "/about/removed-packages/");
  assert.equal(await target("/packages/NoSuch.pdf"), "/about/removed-packages/");
  // Not a short URL.
  assert.equal(await target("/packages/3.23/bioc/html/BenchHub.html"), null);
});

test("explicit-version package short URLs probe only that version; a miss is a 404 as on master (#141)", async () => {
  const target = (path: string, ...has: string[]) =>
    packageShortUrlTarget(path, LINKS, async (key) => has.includes(key));
  const devel = "packages/3.24/bioc/html/BenchHub.html";
  const release = "packages/3.23/bioc/html/BenchHub.html";
  assert.equal(await target("/packages/release/BenchHub", devel), null);
  assert.equal(await target("/packages/devel/BenchHub", release), null);
  // Measured on master, 2026-12-16: each of these is a 404 there.
  for (const path of ["/packages/release/NoSuchThing.html", "/packages/release/BiocViews.html",
    "/packages/3.23/BiocManager", "/packages/release/limma.html", "/packages/release/NoSuch.tar.gz"]) {
    assert.equal(await target(path, devel, release), null, path);
  }
  assert.equal(await target("/packages/devel/BenchHub", devel, release), "/packages/devel/bioc/html/BenchHub.html");
  assert.equal(await target("/packages/3.23/BenchHub", devel, release), "/packages/3.23/bioc/html/BenchHub.html");
});

test("vignette short URLs redirect to inst/doc only when the file exists (bioc-website#29)", async () => {
  // Measured on master, 2026-10-27.
  const target = (path: string, ...has: string[]) =>
    packageVignetteTarget(path, LINKS, async (key) => has.includes(key));
  const bc = "packages/3.24/bioc/vignettes/BiocCheck/inst/doc/BiocCheck.html";
  assert.equal(
    await target("/packages/3.24/BiocCheck/vignettes/BiocCheck.html", bc),
    "/packages/3.24/bioc/vignettes/BiocCheck/inst/doc/BiocCheck.html",
  );
  // Literal devel kept; bare falls back from release to devel.
  assert.equal(
    await target("/packages/devel/BiocCheck/vignettes/BiocCheck.html", bc),
    "/packages/devel/bioc/vignettes/BiocCheck/inst/doc/BiocCheck.html",
  );
  assert.equal(
    await target("/packages/BiocCheck/vignettes/BiocCheck.html", bc),
    "/packages/devel/bioc/vignettes/BiocCheck/inst/doc/BiocCheck.html",
  );
  assert.equal(
    await target("/packages/3.23/affydata/vignettes/affydata.pdf", "packages/3.23/data/experiment/vignettes/affydata/inst/doc/affydata.pdf"),
    "/packages/3.23/data/experiment/vignettes/affydata/inst/doc/affydata.pdf",
  );
  // Misses are plain 404s (null), never removed-packages.
  assert.equal(await target("/packages/3.24/BiocCheck/vignettes/NoSuch.html", bc), null);
  assert.equal(await target("/packages/release/BiocCheck/vignettes/BiocCheck.html", bc), null);
  // Not this shape.
  for (const p of ["/packages/3.24/BiocCheck/vignettes/", "/packages/3.24/BiocCheck/vignettes/a/b.html", "/packages/3.24/BiocCheck/man/x.pdf", "/packages/3.24/bioc/html/BiocCheck.html"])
    assert.equal(await target(p, bc), null);
});

test("x.html that is a directory on master redirects to x/ (issue #3)", () => {
  assert.deepEqual(htmlDirTarget("/about/mirrors/mirror-how-to.html"), {
    key: "about/mirrors/mirror-how-to/index.html",
    location: "/about/mirrors/mirror-how-to/",
  });
  assert.equal(htmlDirTarget("/about/mirrors/"), null);
  assert.equal(htmlDirTarget("/about/mirrors/.html"), null);
  assert.equal(htmlDirTarget("/packages/release/bioc/src/contrib/PACKAGES"), null);
});

test("stats paths are answered from R2 alone; bare /packages/stats is not one", () => {
  // Measured on master and production, 2026-09-28 (issue #16).
  assert.equal(isStatsPath("/packages/stats/"), true);
  assert.equal(isStatsPath("/packages/stats/bioc/limma/"), true);
  assert.equal(isStatsPath("/packages/stats/bioc/limma/limma_stats.tab"), true);
  // Bare /packages/stats is a short URL on master (302 -> removed-packages),
  // which packageRedirect reproduces; oldstats is static and lives in R2.
  assert.equal(isStatsPath("/packages/stats"), false);
  assert.equal(isStatsPath("/packages/oldstats/"), false);
  assert.equal(isStatsPath("/packages/statsfoo/"), false);
});

test("stats .tab, HTML and static files are R2 keys (bioc-infrastructure#114)", () => {
  const k = statsKey;
  assert.equal(k("/packages/stats/bioc/DeMixT/DeMixT_2026_stats.tab"), "packages/stats/bioc/DeMixT/DeMixT_2026_stats.tab");
  assert.equal(k("/packages/stats/bioc/bioc_pkg_scores.tab"), "packages/stats/bioc/bioc_pkg_scores.tab");
  assert.equal(k("/packages/stats/static/barchart.js"), "packages/stats/static/barchart.js");
  assert.equal(k("/packages/stats/"), "packages/stats/index.html");
  assert.equal(k("/packages/stats/bioc/"), "packages/stats/bioc/index.html");
  assert.equal(k("/packages/stats/bioc/biodb/"), "packages/stats/bioc/biodb/index.html");
  assert.equal(k("/packages/stats/bioc/biodb"), null);   // statsNeedsSlash
  // Explicit index.html (the pages link to these) and the category listings.
  assert.equal(k("/packages/stats/index.html"), "packages/stats/index.html");
  assert.equal(k("/packages/stats/bioc/index.html"), "packages/stats/bioc/index.html");
  assert.equal(k("/packages/stats/bioc/biodb/index.html"), "packages/stats/bioc/biodb/index.html");
  assert.equal(k("/packages/stats/bioc.html"), "packages/stats/index.html");
  for (const c of ["data-annotation", "data-experiment", "workflows"]) {
    assert.equal(k(`/packages/stats/${c}.html`), `packages/stats/${c}.html`);
  }
  for (const c of ["bioc", "data-annotation", "data-experiment", "workflows"]) {
    assert.equal(statsNeedsSlash(`/packages/stats/${c}`), true, c);
  }
  // <cat>/<pkg> too: the page's relative .tab links need the slash. Dotted names are packages.
  for (const p of ["/packages/stats/bioc/biodb", "/packages/stats/data-annotation/org.Hs.eg.db"]) {
    assert.equal(statsNeedsSlash(p), true, p);
  }
  for (const p of ["/packages/stats", "/packages/stats/", "/packages/stats/bioc/", "/packages/stats/foo",
    "/packages/stats/bioc/biodb/", "/packages/stats/bioc/index.html", "/packages/stats/bioc/bioc_stats.tab",
    "/packages/stats/foo/bar", "/packages/stats/bioc/a/b", "/packages/stats/bioc/..", "/packages/statsx/bioc"]) {
    assert.equal(statsNeedsSlash(p), false, p);
  }
  for (const p of ["/packages/stats", "/packages/stats/bioc", "/packages/stats/foo.html",
    "/packages/stats/a/b/c/", "/packages/stats/bioc/../", "/packages/stats//", "/packages/oldstats/bioc/x_stats.tab",
    "/packages/oldstats/", "/packages/statsfoo/"]) {
    assert.equal(k(p), null, p);
  }
  // A miss is a 404 from the stats guard, not a fall through to the rest of the router.
  assert.equal(isStatsPath("/packages/stats/bioc/cn.mops_2026_stats.tab"), true);
  assert.equal(contentType("packages/stats/bioc/biodb/index.html"), "text/html; charset=utf-8");
  assert.equal(contentType("packages/stats/static/barchart.js"), "text/javascript; charset=utf-8");
  assert.equal(contentType("packages/stats/bioc/bioc_stats.tab"), "text/plain; charset=utf-8");
  // Not purged on upload: a short edge TTL, not the purge-backed year.
  for (const key of ["packages/stats/bioc/bioc_stats.tab", "packages/stats/bioc/biodb/index.html", "packages/stats/static/barchart.js"]) {
    assert.equal(cacheControl(key), "public, max-age=300, s-maxage=3600");
  }
});

test("package short URLs do not swallow real paths", () => {
  // Canonical landing pages and deeper paths pass through untouched.
  assert.equal(packageShortUrl("/packages/3.23/bioc/html/DECIPHER.html"), null);
  assert.equal(packageShortUrl("/packages/release/bioc/src/contrib/x_1.0.tar.gz"), null);
  // /packages itself is a real page, and a version alone is not a package.
  assert.equal(packageShortUrl("/packages"), null);
  assert.equal(packageShortUrl("/packages/3.23/"), null);
  // Names R forbids (hyphens, leading digit) stay 404s rather than probing.
  assert.equal(packageShortUrl("/packages/foo-bar"), null);
  assert.equal(packageShortUrl("/packages/3.23/2ndPkg"), null);
  assert.equal(packageShortUrl("/help/faq"), null);
});

test("candidates tries the archive fallback last, only for old versions", () => {
  // No archive fallback for the current pair -- resolveLinks already
  // produced the real key.
  assert.deepEqual(candidates("/packages/release/bioc/", LINKS), [
    "packages/3.23/bioc/index.html",
  ]);
  // Old version, extensionless: the archive fallback is appended after
  // every ordinary candidate form, not instead of them -- a docroot hit
  // (the html/vignette pages, which upstream never redirected) still wins.
  assert.deepEqual(candidates("/packages/2.10/bioc/vignettes/x", LINKS), [
    "packages/2.10/bioc/vignettes/x.html",
    "packages/2.10/bioc/vignettes/x/index.html",
    "packages/2.10/bioc/vignettes/x",
    "archive.bioconductor.org/packages/2.10/bioc/vignettes/x.html",
    "archive.bioconductor.org/packages/2.10/bioc/vignettes/x/index.html",
    "archive.bioconductor.org/packages/2.10/bioc/vignettes/x",
  ]);
});

test("redirectFor: exact wins over prefix, longest prefix wins over shorter", () => {
  const rs = {
    exact: { "/overview/acks.html": "/about/" },
    prefix: [
      // Deliberately out of length order, to prove redirectFor doesn't
      // depend on caller-supplied ordering the way the generator's own
      // sort guarantees for the real file.
      { from: "/overview", to: "/about", keepSuffix: true },
      { from: "/overview/coredevs", to: "/about/core-team/", keepSuffix: false },
    ],
  };
  // Exact beats prefix even though "/overview" is also a textual prefix of
  // "/overview/acks.html".
  assert.equal(redirectFor("/overview/acks.html", rs)?.to, "/about/");
  // Both prefixes match "/overview/coredevs/x"; the shorter one would win
  // if length weren't respected, giving the wrong (catch-all) target.
  assert.equal(redirectFor("/overview/coredevs/x", rs)?.to, "/about/core-team/");
  // Suffix-preserving: "/overview$1" behaviour from .htaccess:193.
  assert.equal(redirectFor("/overview/related", rs)?.to, "/about/related");
  assert.equal(redirectFor("/unrelated", rs), null);
});

test("/talks is not redirected: dropped by policy, now a 404 (issue #32)", () => {
  const rs = redirects as Redirects;
  assert.equal(redirectFor("/talks", rs), null);
  assert.equal(redirectFor("/talks/", rs), null);
  // The shape the crawler loop requested.
  assert.equal(redirectFor("/talks/2016/BioC2016/ConcurrentWorkshops1/Sauteraud/2016/BioC2016/", rs), null);
});

test("redirectFor against the generated redirects.json: real .htaccess rules", () => {
  const rs = redirects as Redirects;
  // .htaccess:117 docs/papers.*$ -> fixed target, suffix dropped.
  assert.equal(redirectFor("/docs/papers/some/old/thing", rs)?.to, "/help/publications/");
  // .htaccess:170 pub(.*)$ -> /help/publications$1, suffix kept.
  assert.equal(redirectFor("/pub/RBioinf/foo.pdf", rs)?.to, "/help/publications/books/r-programming-for-bioinformatics/foo.pdf");
  // .htaccess:55+253 -- PT rewrite collapsed with the prefix rule it fed
  // into, into one direct redirect.
  assert.equal(redirectFor("/developers/how-to/git-mirror/", rs)?.to, "/about/mirrors/mirror-how-to.html");
  // .htaccess:287, bare `Redirect` -- prefix match, suffix appended, by the
  // directive's own semantics rather than a wildcard in the pattern.
  assert.equal(redirectFor("/bioc2013/schedule", rs)?.to, "https://secure.bioconductor.org/BioC2013/schedule");
  // .htaccess:112-113 container-binaries -- version reused verbatim in the
  // target, expanded per-version by the generator rather than parsed as a
  // backreference.
  assert.equal(
    redirectFor("/packages/3.20/container-binaries/src/foo.tar.gz", rs)?.to,
    "https://storage.googleapis.com/bioconductor-packages/3.20/container-binaries/bioconductor_docker/src/foo.tar.gz",
  );
  // OSN rules never appear as redirects at all -- they became
  // archiveFallback() key mapping instead.
  assert.equal(redirectFor("/packages/2.10/bioc/src/contrib/foo.tar.gz", rs), null);
});

test("a redirect upstream marks temporary is a 302, every other one a 301 (issue #139)", () => {
  const rs = redirects as Redirects;
  const status = (p: string) => redirectFor(p, rs)?.status;
  // Measured on master, 2026-12-23. .htaccess:112-113, 56-57, and 287, whose
  // `Redirect` names no status: Apache's default is 302.
  for (const p of [
    "/packages/3.23/container-binaries/bioconductor_docker/src/contrib/PACKAGES.gz",
    "/packages/3.10/container-binaries/src/contrib/PACKAGES",
    "/BioC2016/", "/BioC2017/", "/bioc2013", "/bioc2013/schedule",
  ]) assert.equal(status(p), 302, p);
  for (const p of ["/BioC2015/", "/pub/MiMB", "/docs/", "/pub/RBioinf/foo.pdf", "/developers/how-to/git-mirror/"])
    assert.equal(status(p), 301, p);
  // All of them, by path, so that neither status can spread unnoticed.
  const temporary = Object.fromEntries([
    ...Object.entries(rs.exact).flatMap(([from, r]) => typeof r === "string" ? [] : [[from, r.status]]),
    ...rs.prefix.filter((r) => r.status).map((r) => [r.from, r.status]),
  ]);
  const versions = Array.from({ length: 16 }, (_, i) => `3.${i + 10}`); // 3.10 to 3.25, as gen-redirects.ts
  assert.deepEqual(temporary, Object.fromEntries([
    "/BioC2016/", "/BioC2017/", "/bioc2013", "/packages", "/packages/",
    ...versions.flatMap((v) => [`/packages/${v}/container-binaries/`, `/packages/${v}/container-binaries/src/`]),
  ].map((from) => [from, 302])));
});

test("/packages/ redirects to the BiocViews page, like master (issue #140)", () => {
  const to = { to: "/packages/release/BiocViews.html#___Software", status: 302 };
  assert.deepEqual(redirectFor("/packages/", redirects as Redirects), to);
  assert.deepEqual(redirectFor("/packages", redirects as Redirects), to);
  // Exact: nothing below /packages/ goes with it.
  for (const p of ["/packages/limma", "/packages/release/", "/packages/release/bioc/html/limma.html", "/packages/stats"])
    assert.equal(redirectFor(p, redirects as Redirects), null, p);
});

test("redirects.json is what gen-redirects.ts makes of the .htaccess snapshot", () => {
  const dir = mkdtempSync(join(tmpdir(), "redirects-"));
  try {
    const at = (p: string) => new URL(p, import.meta.url).pathname;
    execFileSync(process.execPath, [at("./gen-redirects.ts"), at("../inventory/htaccess-20260730.conf"), join(dir, "r.json")], { stdio: "pipe" });
    assert.equal(readFileSync(join(dir, "r.json"), "utf8"), readFileSync(at("./src/redirects.json"), "utf8"));
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test("query strings are logged bounded, so one crawler cannot blind the log", () => {
  assert.equal(logQuery("?utm_source=twitter&utm_medium=social"), "utm_source=twitter&utm_medium=social");
  assert.equal(logQuery(""), "");
  assert.equal(logQuery("?"), "");
  // No leading ? whichever form arrives.
  assert.equal(logQuery("a=1"), "a=1");

  // The one that matters. Analytics Engine rejects an oversized datapoint,
  // and a rejected write loses the WHOLE row -- path, UA, ASN, everything --
  // not just this field. An unbounded attacker-controlled string here would
  // let a single crawler switch off the logging that exists to catch it.
  const huge = "?x=" + "a".repeat(10000);
  const got = logQuery(huge);
  assert.ok(got.length < 300, `expected bounded, got ${got.length}`);
  assert.match(got, /\.\.\.\[truncated\]$/);
  // Marked, so a clipped value is never read as a complete one.
  assert.notEqual(got, huge.slice(1));
});

test("cache hits honour client validators", () => {
  const res = (h: Record<string, string>) => new Response("x", { headers: h });
  const req = (h: Record<string, string>) => new Request("https://x/", { headers: h });
  const lm = "Mon, 27 Jul 2026 21:42:10 GMT";

  assert.equal(notModified(req({ "if-none-match": '"abc"' }), res({ etag: '"abc"' })), true);
  // Cloudflare weakens ETags when compressing; W/ must still match.
  assert.equal(notModified(req({ "if-none-match": 'W/"abc"' }), res({ etag: '"abc"' })), true);
  assert.equal(notModified(req({ "if-none-match": '"other"' }), res({ etag: '"abc"' })), false);
  assert.equal(notModified(req({ "if-modified-since": lm }), res({ "last-modified": lm })), true);
  assert.equal(
    notModified(req({ "if-modified-since": "Mon, 27 Jul 2026 21:00:00 GMT" }), res({ "last-modified": lm })),
    false,
  );
  assert.equal(notModified(req({}), res({ etag: '"abc"', "last-modified": lm })), false);
});

// ---------------------------------------------------------------------------
// The access record. This exists because the failure mode is not a crash: a
// Logpush job can run for months emitting records that look healthy and are
// missing the one field download statistics needed, and nothing can backfill
// it. See seandavi/bioc-cloudflare#69.

// FIELDS from cloudfront-logs-to-parquet.py, minus date/time -- those are
// derivable from ts and are deliberately not split at ingest.
const CLOUDFRONT_FIELDS = [
  "x_edge_location", "sc_bytes", "c_ip", "cs_method", "cs_host", "cs_uri_stem",
  "sc_status", "cs_referer", "cs_user_agent", "cs_uri_query", "cs_cookie",
  "x_edge_result_type", "x_edge_request_id", "x_host_header", "cs_protocol",
  "cs_bytes", "time_taken", "x_forwarded_for", "ssl_protocol", "ssl_cipher",
  "x_edge_response_result_type", "cs_protocol_version", "fle_status",
  "fle_encrypted_fields", "c_port", "time_to_first_byte",
  "x_edge_detailed_result_type", "sc_content_type", "sc_content_len",
  "sc_range_start", "sc_range_end",
];

const REQ = () =>
  new Request("https://bioconductor.org/packages/3.23/bioc/src/contrib/limma_3.69.2.tar.gz?x=1", {
    headers: {
      "cf-connecting-ip": "203.0.113.7",
      "user-agent": "R (4.6.1 x86_64-pc-linux-gnu)",
      referer: "https://bioconductor.org/packages/limma/",
      cookie: "session=should-not-be-logged",
      "cf-ray": "9a1b2c3d4e5f6789",
      host: "bioconductor.org",
    },
  });

test("the record carries every CloudFront column", () => {
  const rec = accessRecord(REQ(), 200, "MISS", null, null) as Record<string, unknown>;
  const missing = CLOUDFRONT_FIELDS.filter((f) => !(f in rec));
  assert.deepEqual(missing, [], `dropped CloudFront columns: ${missing.join(", ")}`);
});

test("the fields statistics depend on are populated, not null", () => {
  const rec = accessRecord(REQ(), 200, "MISS", null, 1000) as Record<string, unknown>;
  assert.equal(rec.c_ip, "203.0.113.7");
  assert.equal(rec.cs_user_agent, "R (4.6.1 x86_64-pc-linux-gnu)");
  assert.equal(rec.cs_referer, "https://bioconductor.org/packages/limma/");
  assert.equal(rec.cs_uri_stem, "/packages/3.23/bioc/src/contrib/limma_3.69.2.tar.gz");
  assert.equal(rec.cs_uri_query, "?x=1");
  assert.equal(rec.sc_status, 200);
  assert.equal(rec.x_edge_request_id, "9a1b2c3d4e5f6789");
  assert.ok(typeof rec.time_taken === "number");
});

test("cf is logged whole, minus the per-connection fields", () => {
  const req = REQ();
  Object.defineProperty(req, "cf", {
    value: {
      asn: 150436,
      verifiedBotCategory: "",
      tlsClientCiphersSha1: "TkWWX+BVdX+teLUyccOBfetwATE=",
      tlsClientRandom: "xEEtMmf5X19b5Hr8QE2BCIeF8LWXliV4JvyvyrcYPak=",
      tlsExportedAuthenticator: { clientHandshake: "2db9" },
      tlsClientAuth: { certPresented: "0" },
      someFutureField: 1,
    },
  });
  const cf = (accessRecord(req, 200, "MISS", null, null) as Record<string, unknown>).cf;
  assert.deepEqual(cf, {
    asn: 150436,
    verifiedBotCategory: "",
    tlsClientCiphersSha1: "TkWWX+BVdX+teLUyccOBfetwATE=",
    someFutureField: 1,
  });
});

test("cookies are not collected even when sent", () => {
  const rec = accessRecord(REQ(), 200, "MISS", null, null) as Record<string, unknown>;
  assert.equal(rec.cs_cookie, null);
});

test("byte counts come from the response, and null means unknown", () => {
  const sized = new Response(null, { headers: { "content-length": "611924" } });
  assert.equal((accessRecord(REQ(), 200, "MISS", sized, null) as Record<string, unknown>).sc_bytes, 611924);
  // A streamed R2 body carries no Content-Length. Unknown, not zero.
  assert.equal((accessRecord(REQ(), 200, "MISS", new Response(null), null) as Record<string, unknown>).sc_bytes, null);
});

test("range responses record their span", () => {
  const partial = new Response(null, {
    status: 206,
    headers: { "content-range": "bytes 0-65535/611924" },
  });
  const rec = accessRecord(REQ(), 206, "RANGE", partial, null) as Record<string, unknown>;
  assert.equal(rec.sc_range_start, 0);
  assert.equal(rec.sc_range_end, 65535);
  assert.equal(rec.sc_bytes, 65536);
});

test("a full GET records the object size, since R2 bodies carry no length", () => {
  const streamed = new Response("body", { status: 200 });
  const rec = accessRecord(REQ(), 200, "MISS", streamed, null, 611924) as Record<string, unknown>;
  assert.equal(rec.sc_bytes, 611924);
  // HEAD sends no body: charging it the object size would overstate transfer.
  const head = new Response(null, { status: 200 });
  assert.equal((accessRecord(REQ(), 200, "MISS", head, null, 611924) as Record<string, unknown>).sc_bytes, null);
});

test("preview paths map onto the PR's build prefix", () => {
  assert.deepEqual(previewKeys("/_pr/5/"), ["preview/pr-5/index.html"]);
  assert.deepEqual(previewKeys("/_pr/5"), ["preview/pr-5/index.html"]);
  assert.deepEqual(previewKeys("/_pr/5/packages/3.24/bioc/html/limma.html"), [
    "preview/pr-5/packages/3.24/bioc/html/limma.html",
  ]);
  // Extensionless segment = directory URL: page file first, then index.
  assert.deepEqual(previewKeys("/_pr/12/next"), [
    "preview/pr-12/next.html",
    "preview/pr-12/next/index.html",
  ]);
  // Pagefind's index files have underscores in their extensions.
  assert.deepEqual(previewKeys("/_pr/9/pagefind/pagefind.en_869797bfe1.pf_meta"), [
    "preview/pr-9/pagefind/pagefind.en_869797bfe1.pf_meta",
  ]);
  assert.deepEqual(previewKeys("/_pr/12/next/"), [
    "preview/pr-12/next/index.html",
    "preview/pr-12/next.html",
  ]);
  // Not previews: no traversal out of the prefix, no non-numeric ids.
  assert.equal(previewKeys("/packages/3.24/"), null);
  assert.equal(previewKeys("/_pr/abc/x"), null);
  assert.equal(previewKeys("/_pr/5/../secret"), null);
});

test("preview link rewriting: root-absolute only, idempotent", () => {
  assert.equal(previewHref("/packages/3.24/bioc/html/limma.html", "/_pr/1"), "/_pr/1/packages/3.24/bioc/html/limma.html");
  assert.equal(previewHref("/", "/_pr/1"), "/_pr/1/");
  assert.equal(previewHref("//cdn.example.org/x.js", "/_pr/1"), null);
  assert.equal(previewHref("https://bioconductor.org/x", "/_pr/1"), null);
  assert.equal(previewHref("#section", "/_pr/1"), null);
  assert.equal(previewHref("relative/page.html", "/_pr/1"), null);
  assert.equal(previewHref("/_pr/1/already.html", "/_pr/1"), null);
  assert.equal(previewHref("/_pr/1", "/_pr/1"), null);
  assert.equal(previewHref("/_pr/12/other.html", "/_pr/1"), "/_pr/1/_pr/12/other.html");
});

test("preview keys resolve symlink aliases; previewRest strips the prefix", () => {
  assert.deepEqual(
    previewKeys("/_pr/5/packages/release/bioc/html/limma.html", LINKS),
    ["preview/pr-5/packages/3.23/bioc/html/limma.html"],
  );
  assert.equal(previewRest("/_pr/5/news/"), "/news/");
  assert.equal(previewRest("/_pr/5"), "/");
  assert.equal(previewRest("/_pr/5/checkResults/"), "/checkResults/");
});

test("route table: flipped prefixes map onto the build, everything else stays null", () => {
  const routes = { prefixes: ["/help/", "/about/"] };
  assert.deepEqual(routedKeys("/help/", routes, "abc123"), ["site/abc123/help/index.html", "site/abc123/help.html"]);
  // A prefix owns everything beneath it, and the slashless directory form.
  assert.deepEqual(routedKeys("/help/faq", routes, "abc123"), [
    "site/abc123/help/faq.html",
    "site/abc123/help/faq/index.html",
  ]);
  assert.deepEqual(routedKeys("/help", routes, "abc123"), ["site/abc123/help.html", "site/abc123/help/index.html"]);
  // Not flipped: the mirror keeps it.
  assert.equal(routedKeys("/packages/release/", routes, "abc123"), null);
  assert.equal(routedKeys("/helpless", routes, "abc123"), null);
  // No sha, or nothing flipped: nothing routed.
  assert.equal(routedKeys("/help/", routes, ""), null);
  assert.equal(routedKeys("/help/", { prefixes: [] }, "abc123"), null);
  // Symlink aliases resolve before the build prefix, same as previews.
  assert.deepEqual(
    routedKeys("/packages/release/bioc/html/limma.html", { prefixes: ["/packages/"] }, "abc123", LINKS),
    ["site/abc123/packages/3.23/bioc/html/limma.html"],
  );
});

test("staging: /_latest rides the preview machinery", () => {
  assert.equal(stagingPath("/_latest/"), true);
  assert.equal(stagingPath("/_latest"), true);
  assert.equal(stagingPath("/_latest/news/"), true);
  assert.equal(stagingPath("/_latests"), false);
  assert.equal(previewRest("/_latest/news/"), "/news/");
  assert.equal(previewRest("/_latest"), "/");
  assert.deepEqual(buildKeys("/news/", "site/abc123/", {}), [
    "site/abc123/news/index.html",
    "site/abc123/news.html",
  ]);
  assert.equal(buildKeys("/../secret", "site/abc123/", {}), null);
});

test("mirror-only keys: package files, checkResults, repo metadata; never HTML (issue #35)", () => {
  for (const k of [
    "packages/3.23/bioc/src/contrib/PACKAGES",
    "packages/3.23/bioc/src/contrib/PACKAGES.gz",
    "packages/3.23/bioc/VIEWS",
    "packages/3.23/bioc/src/contrib/limma_3.68.5.tar.gz",
    "packages/3.23/bioc/bin/windows/contrib/4.6/PACKAGES.rds",
    "books/3.23/src/contrib/OSCA_1.0.tar.gz",
    "checkResults/3.23/bioc-LATEST/index.html",
    "bioc-version",
    // Old releases come from the archive copy (archiveFallback).
    "archive.bioconductor.org/packages/3.22/bioc/src/contrib/PACKAGES.rds",
  ]) assert.equal(mirrorOnly(k), true, k);
  for (const k of [
    // The build emits package landing pages: a mirror copy must never shadow them.
    "packages/3.23/bioc/html/limma.html",
    "packages/3.14/bioc/html/limma.html",
    "books/3.23/OSCA/index.html",
    // Build-owned assets and pages.
    "js/bioconductor.js",
    "js/versions.js",
    "style/main.css",
    // The build emits these too (Bioconductor/bioconductor.org#446).
    "config.yaml",
    "BiocInstaller.dcf",
    "BioC_mirrors.csv",
    "index.html",
    "help/index.html",
    "site/039eb70b/packages/3.23/bioc/html/limma.html",
    "archive.bioconductor.org/packages/3.18/bioc/html/limma.html",
  ]) assert.equal(mirrorOnly(k), false, k);
});

test("cache lookup under a routed prefix includes mirror-only keys, not mirror HTML", () => {
  const routed = ["site/abc/packages/3.23/bioc/src/contrib/PACKAGES"];
  const mirror = ["packages/3.23/bioc/src/contrib/PACKAGES"];
  assert.deepEqual(cacheKeys(routed, mirror), [...routed, ...mirror]);
  const routedHtml = ["site/abc/packages/3.14/bioc/html/limma.html"];
  const mirrorHtml = ["packages/3.14/bioc/html/limma.html"];
  assert.deepEqual(cacheKeys(routedHtml, mirrorHtml), routedHtml);
  // Unrouted: every mirror candidate, as before.
  assert.deepEqual(cacheKeys(null, mirrorHtml), mirrorHtml);
});

test("404 cache key carries the build sha and the path (issue #38)", () => {
  assert.equal(notFoundCacheKey("/packages/__api__/status", "abc123"), "_404/abc123/packages/__api__/status");
  // A new build is a new key, so a page the build adds can't stay a cached 404.
  assert.notEqual(notFoundCacheKey("/x/", "abc123"), notFoundCacheKey("/x/", "def456"));
  assert.equal(notFoundCacheKey("/x/", null), "_404/-/x/");
});

test("slashless directory requests redirect instead of serving the index in place", () => {
  // The reported case: relative hrefs on /checkResults resolved to /3.24/...
  assert.equal(needsSlash("/checkResults", "checkResults/index.html"), true);
  assert.equal(needsSlash("/help", "site/abc123/help/index.html"), true);
  // Symlinked directories redirect to the requested name, not the target.
  assert.equal(needsSlash("/packages/release", "packages/3.21/index.html"), true);
  // Already the slash form, an explicit index, a page, a file, or no match.
  assert.equal(needsSlash("/checkResults/", "checkResults/index.html"), false);
  assert.equal(needsSlash("/help/index.html", "help/index.html"), false);
  assert.equal(needsSlash("/help/faq", "help/faq.html"), false);
  assert.equal(needsSlash("/books/OSCA", "books/OSCA"), false);
  assert.equal(needsSlash("/checkResults", null), false);
});

test("book short URLs match only a single name under /books/", () => {
  // Reported: /books/OMA 404'd; books/.htaccess never ran from R2.
  assert.equal(bookShortUrl("/books/OMA"), "OMA");
  assert.equal(bookShortUrl("/books/OSCA/"), "OSCA");
  // Real directories, handled by the slash redirect and the mirror.
  assert.equal(bookShortUrl("/books/3.23"), null);
  assert.equal(bookShortUrl("/books/release/"), null);
  assert.equal(bookShortUrl("/books/devel"), null);
  // Deeper paths and the root are not short URLs.
  assert.equal(bookShortUrl("/books/release/OMA/"), null);
  assert.equal(bookShortUrl("/books/"), null);
  assert.equal(bookShortUrl("/packages/OMA"), null);
});

test("version-numbered directories are directories, not dotted files", () => {
  // Reported alongside the books bug: /books/3.23 404'd instead of redirecting.
  assert.deepEqual(candidates("/books/3.23"), ["books/3.23.html", "books/3.23/index.html", "books/3.23"]);
  assert.equal(needsSlash("/books/3.23", "books/3.23/index.html"), true);
  // Real files keep the single direct candidate.
  assert.deepEqual(candidates("/packages/release/bioc/src/contrib/limma_3.60.0.tar.gz"), [
    "packages/release/bioc/src/contrib/limma_3.60.0.tar.gz",
  ]);
});

test("previews answer only on the dev host (#48)", () => {
  const dev = "bioc-dev.cancerdatasci.org";
  for (const host of ["bioconductor.org", "www.bioconductor.org", "next.bioconductor.org"]) {
    assert.equal(previewElsewhere("/_pr/31/", host), true);
    assert.equal(previewElsewhere("/_pr/31", host), true);
    assert.equal(previewElsewhere("/_latest/news/", host), true);
    assert.equal(previewElsewhere("/packages/release/bioc/", host), false);
    assert.equal(previewElsewhere("/_prfoo", host), false);
  }
  assert.equal(previewElsewhere("/_pr/31/", dev), false);
  assert.equal(previewElsewhere("/_latest/", dev), false);
});

test("Linux binaries proxy to the registry for live versions only (ADR 0018)", () => {
  const c = "/packages/3.25/bioc/bin/linux/resolute-x86_64/4.7/src/contrib/";
  for (const f of ["PACKAGES", "PACKAGES.gz", "PACKAGES.rds", "limma_3.67.1.tar.gz"]) {
    assert.equal(linuxBinaryPath(c + f, linuxBinaries), c + f);
  }
  assert.equal(
    linuxBinaryPath("/packages/3.25/data/annotation/bin/linux/resolute-aarch64/4.7/src/contrib/PACKAGES", linuxBinaries),
    "/packages/3.25/data/annotation/bin/linux/resolute-aarch64/4.7/src/contrib/PACKAGES",
  );
  // Versions not in the file, and other trees of a live version, fall through.
  assert.equal(linuxBinaryPath("/packages/3.24/bioc/bin/linux/resolute-x86_64/4.6/src/contrib/PACKAGES", linuxBinaries), null);
  assert.equal(linuxBinaryPath("/packages/3.25/bioc/src/contrib/PACKAGES", linuxBinaries), null);
  assert.equal(linuxBinaryPath("/packages/3.25/bioc/bin/windows/contrib/4.7/PACKAGES", linuxBinaries), null);
  assert.equal(linuxBinaryPath("/packages/3.25/bioc/html/bin/linux/x", linuxBinaries), null);
  assert.equal(linuxBinaryPath("/packages/devel/bioc/bin/linux/resolute-x86_64/4.7/src/contrib/PACKAGES", linuxBinaries), null);
});

test("container-binaries names are aliases to a Linux directory (ADR 0018)", () => {
  const cb = "/packages/3.25/container-binaries/";
  assert.equal(
    linuxBinaryPath(cb + "bioconductor_docker_devel-amd64/src/contrib/PACKAGES.gz", linuxBinaries),
    "/packages/3.25/bioc/bin/linux/resolute-x86_64/4.7/src/contrib/PACKAGES.gz",
  );
  assert.equal(
    linuxBinaryPath(cb + "bioconductor_docker_devel-arm64/src/contrib/S4Vectors_0.49.0.tar.gz", linuxBinaries),
    "/packages/3.25/bioc/bin/linux/resolute-aarch64/4.7/src/contrib/S4Vectors_0.49.0.tar.gz",
  );
  // Unknown names, prototype names and older versions keep the redirect table's answer.
  for (const p of [
    cb + "bioconductor_docker/src/contrib/PACKAGES.gz",
    cb + "constructor/src/contrib/PACKAGES.gz",
    "/packages/constructor/container-binaries/toString/src/contrib/PACKAGES.gz",
    "/packages/3.24/container-binaries/bioconductor_docker_devel-amd64/src/contrib/PACKAGES.gz",
  ]) {
    assert.equal(linuxBinaryPath(p, linuxBinaries), null, p);
  }
  assert.equal(
    redirectFor("/packages/3.24/container-binaries/bioconductor_docker/src/contrib/PACKAGES.gz", redirects as Redirects)?.to,
    "https://storage.googleapis.com/bioconductor-packages/3.24/container-binaries/bioconductor_docker/src/contrib/PACKAGES.gz",
  );
});

test("Linux binary responses pass the registry's caching and range headers", () => {
  const up = new Headers({
    etag: '"abc"',
    "content-type": "application/gzip",
    "cache-control": "public, max-age=30",
    "content-length": "123",
    "accept-ranges": "bytes",
    "content-range": "bytes 0-122/500",
    "set-cookie": "x=1",
    server: "cloudflare",
  });
  assert.deepEqual(Object.fromEntries(linuxResponseHeaders(up)), {
    etag: '"abc"',
    "content-type": "application/gzip",
    "cache-control": "public, max-age=30",
    "content-length": "123",
    "accept-ranges": "bytes",
    "content-range": "bytes 0-122/500",
  });
  // fetch() decoded the body, so the encoded length no longer applies.
  up.set("content-encoding", "gzip");
  assert.equal(linuxResponseHeaders(up).has("content-length"), false);
});

// The dev environment (ADR 0019). Production's route table, as in R2 today.
const PROD_ROUTES = { build: "latest", prefixes: ["/"] };

test("production config: the pointer, mirror fallback and indexing it always had", () => {
  const prod = siteConfig();
  assert.deepEqual(prod, siteConfig("prod"));
  assert.equal(prod.pointerKey, "site/latest");
  assert.equal(prod.routes, null); // no _routes.json still means nothing flipped
  assert.equal(prod.mirrorFallback, true);
  assert.equal(prod.noindex, false);
  assert.equal(prod.registry, false); // the registry's bucket is not bound in production
  assert.throws(() => siteConfig("prdo"), /unknown SITE_ENV/);
  assert.throws(() => siteConfig("constructor"), /unknown SITE_ENV/);
});

test("production config produces the same keys as before the dev environment", () => {
  const prod = siteConfig();
  // The composition index.ts used before requestKeys, verbatim.
  const before = (path: string, routes: { build?: string; prefixes: string[] } | null, sha: string | null) => {
    const mirror = candidates(path, LINKS);
    const routed = routes && sha ? routedKeys(path, routes, sha, LINKS) : null;
    return { routed, mirror, keys: routed ? [...routed, ...mirror] : mirror, lookup: cacheKeys(routed, mirror) };
  };
  const paths = [
    "/", "/help/", "/help/faq", "/about/mirrors/mirror-how-to.html", "/robots.txt", "/checks/devel/bioc/",
    "/packages/release/bioc/html/limma.html", "/packages/3.23/bioc/bin/windows/contrib/4.7/PACKAGES",
    "/packages/3.18/bioc/src/contrib/limma_3.58.1.tar.gz", "/packages/3.24/bioc/src/contrib/Archive/",
    "/checkResults/3.22/bioc-LATEST/", "/checkResults/release/bioc-LATEST/", "/books/3.18", "/config.yaml",
  ];
  for (const path of paths) {
    for (const [routes, sha] of [[PROD_ROUTES, "abc123"], [null, null], [{ prefixes: ["/help/"] }, "abc123"]] as const) {
      assert.deepEqual(requestKeys(path, LINKS, routes, sha, prod), before(path, routes, sha), path);
    }
    assert.deepEqual(probeKeys(path.slice(1), "abc123", prod), [path.slice(1)]);
  }
  // Literal, so this does not only compare the code with itself.
  assert.deepEqual(requestKeys("/packages/3.18/bioc/src/contrib/limma_3.58.1.tar.gz", LINKS, PROD_ROUTES, "abc123", prod).keys, [
    "site/abc123/packages/3.18/bioc/src/contrib/limma_3.58.1.tar.gz",
    "packages/3.18/bioc/src/contrib/limma_3.58.1.tar.gz",
    "archive.bioconductor.org/packages/3.18/bioc/src/contrib/limma_3.58.1.tar.gz",
  ]);
  assert.deepEqual(requestKeys("/help/faq", LINKS, PROD_ROUTES, "abc123", prod).keys, [
    "site/abc123/help/faq.html", "site/abc123/help/faq/index.html", "help/faq.html", "help/faq/index.html", "help/faq",
  ]);
});

test("dev config: follows site/dev, routes every path to the build, no mirror fallback", () => {
  const dev = siteConfig("dev");
  assert.equal(dev.pointerKey, "site/dev");
  assert.deepEqual(dev.routes, PROD_ROUTES);
  // A current page: the build only. Not in the build is a 404, not the mirror.
  assert.deepEqual(requestKeys("/help/faq", LINKS, dev.routes, "abc123", dev).keys, [
    "site/abc123/help/faq.html", "site/abc123/help/faq/index.html",
  ]);
  assert.deepEqual(requestKeys("/packages/release/bioc/html/limma.html", LINKS, dev.routes, "abc123", dev).keys, [
    "site/abc123/packages/3.23/bioc/html/limma.html",
  ]);
  // Repository files of a live release are neither build pages nor archived:
  // the registry serves them (registry.ts), ahead of these keys.
  assert.equal(dev.registry, true);
  assert.deepEqual(requestKeys("/packages/3.23/bioc/src/contrib/PACKAGES", LINKS, dev.routes, "abc123", dev).mirror, []);
  // No pointer yet: nothing at all.
  assert.deepEqual(requestKeys("/help/faq", LINKS, dev.routes, null, dev).keys, []);
});

test("version files: the build's without a mirror fallback, the mirror's copy with one (issue #198)", () => {
  const [prod, dev] = [siteConfig(), siteConfig("dev")];
  for (const f of ["bioc-version", "bioc-devel-version"]) {
    const d = requestKeys(`/${f}`, LINKS, dev.routes, "abc123", dev);
    assert.deepEqual(d.keys, [`site/abc123/${f}`]);
    assert.deepEqual(d.lookup, d.keys); // edge-cached per build
    assert.deepEqual(requestKeys(`/${f}`, LINKS, dev.routes, null, dev).keys, []);
    // The build uploads them without a type, and an extensionless key is otherwise HTML.
    assert.equal(contentType(`site/abc123/${f}`), "text/plain; charset=utf-8");
    // Production: the lookup it had, which never reaches the build's copy.
    const p = requestKeys(`/${f}`, LINKS, PROD_ROUTES, "abc123", prod);
    assert.deepEqual(p.keys, [`site/abc123/${f}.html`, `site/abc123/${f}/index.html`, `${f}.html`, `${f}/index.html`, f]);
    assert.deepEqual(p.lookup, [`site/abc123/${f}.html`, `site/abc123/${f}/index.html`, f]);
  }
  assert.deepEqual(requestKeys("/help/bioc-version", LINKS, dev.routes, "abc123", dev).keys, [
    "site/abc123/help/bioc-version.html", "site/abc123/help/bioc-version/index.html",
  ]);
});

test("dev config: releases up to 3.22 resolve from the archive (ADR 0017)", () => {
  const dev = siteConfig("dev");
  assert.deepEqual(requestKeys("/packages/3.18/bioc/src/contrib/limma_3.58.1.tar.gz", LINKS, dev.routes, "abc123", dev).keys, [
    "site/abc123/packages/3.18/bioc/src/contrib/limma_3.58.1.tar.gz",
    "packages/3.18/bioc/src/contrib/limma_3.58.1.tar.gz",
    "archive.bioconductor.org/packages/3.18/bioc/src/contrib/limma_3.58.1.tar.gz",
  ]);
  assert.deepEqual(requestKeys("/checkResults/3.22/bioc-LATEST/", LINKS, dev.routes, "abc123", dev).mirror, [
    "checkResults/3.22/bioc-LATEST/index.html",
  ]);
  for (const k of ["packages/3.22/bioc/html/a.html", "packages/2.10/bioc/", "packages/1.8/x", "checkResults/3.9/bioc-LATEST/",
    "archive.bioconductor.org/packages/3.0/bioc/src/contrib/a.tar.gz"]) assert.equal(isArchived(k), true, k);
  for (const k of ["packages/3.23/bioc/html/a.html", "packages/3.100/x", "packages/4.0/x", "packages/release/bioc/",
    "checkResults/release/bioc-LATEST/", "books/3.18/OSCA/", "packages/stats/index.html", "help/index.html", "packages/3.22"])
    assert.equal(isArchived(k), false, k);
  // Existence probes (short URLs, books, x.html): the build, then the archive for old releases.
  assert.deepEqual(probeKeys("packages/3.24/bioc/html/limma.html", "abc123", dev), ["site/abc123/packages/3.24/bioc/html/limma.html"]);
  assert.deepEqual(probeKeys("packages/3.20/bioc/html/limma.html", "abc123", dev), [
    "site/abc123/packages/3.20/bioc/html/limma.html", "packages/3.20/bioc/html/limma.html",
  ]);
  assert.deepEqual(probeKeys("packages/3.24/bioc/html/limma.html", null, dev), []);
});

test("builders' keys come from SITE, the mirror and archive from ARCHIVE", () => {
  for (const k of ["site/dev", "site/latest", "site/abc123/index.html", "_routes.json"])
    assert.equal(inSiteBucket(k), true, k);
  for (const k of ["_symlinks.json", "help/404/index.html", "packages/3.18/bioc/", "packages/stats/index.html",
    "archive.bioconductor.org/packages/3.0/", "preview/pr-1/index.html", "sites/x", "checkResults/3.22/"])
    assert.equal(inSiteBucket(k), false, k);
});

test("the checks pages come from the CHECKS Worker; without it their paths are ordinary ones", async (t) => {
  t.mock.method(console, "log", () => {});
  for (const p of ["/checks", "/checks/", "/checks/devel/package/limma/"]) assert.equal(isChecksPath(p), true, p);
  for (const p of ["/checkResults/", "/checksum", "/help/checks/"]) assert.equal(isChecksPath(p), false, p);

  const asked: string[] = [];
  const answers: Record<string, () => Response> = {
    "/checks/": () => new Response("front", { headers: { "content-type": "text/html" } }),
    "/checks/job": () => new Response(null, { status: 307, headers: { location: "/checks/job/?id=5" } }),
  };
  const CHECKS = { fetch: async (u: string) => {
    const { pathname, search } = new URL(u);
    asked.push(pathname + search);
    return answers[pathname]?.() ?? new Response("their 404", { status: 404 });
  } };
  const { send, cache } = await workerOver({}, { SITE_ENV: "dev", CHECKS });
  const put = t.mock.method(cache, "put");
  const front = await send("/checks/");
  assert.equal(await front.text(), "front");
  assert.equal(front.headers.get("cache-control"), "public, max-age=300");
  assert.equal(front.headers.get("x-robots-tag"), "noindex");
  const slash = await send("/checks/job?id=5");
  assert.deepEqual([slash.status, slash.headers.get("location")], [307, "/checks/job/?id=5"]);
  const gone = await send("/checks/nope/");
  assert.deepEqual([gone.status, gone.headers.get("cache-control")], [404, "no-store"]);
  assert.deepEqual(asked, ["/checks/", "/checks/job?id=5", "/checks/nope/"]);
  answers["/checks/"] = () => { throw new Error("unreachable"); };
  const down = await send("/checks/");
  assert.deepEqual([down.status, down.headers.get("cache-control")], [502, "no-store"]);
  assert.equal(put.mock.callCount(), 0);

  // Production: no binding.
  const prod = await workerOver({ "checks/index.html": "mirror" });
  assert.equal(await (await prod.send("/checks/")).text(), "mirror");
});

test("dev is not indexed: X-Robots-Tag on any response, robots.txt disallows all", async () => {
  const res = new Response("body", { status: 404, headers: { "content-type": "text/html", etag: '"x"' } });
  const out = withNoindex(res);
  assert.equal(out.status, 404);
  assert.equal(out.headers.get("x-robots-tag"), "noindex");
  assert.equal(out.headers.get("etag"), '"x"');
  assert.equal(await out.text(), "body");
  // A cached response's headers are immutable; withNoindex must not touch them.
  assert.equal(res.headers.get("x-robots-tag"), null);
  assert.equal(ROBOTS_DISALLOW_ALL, "User-agent: *\nDisallow: /\n");
});

// The registry's repositories in dev (registry.ts, filestore.ts), against the
// pointer contract fixture: a copy of registry-next's, which check-seams.sh
// keeps identical, so these are the objects that registry writes.
const CONTRACT = JSON.parse(readFileSync(new URL("./pointer-contract.json", import.meta.url), "utf8")) as {
  objects: Record<string, { size: number; customMetadata: Record<string, string> }>;
};
const VS = { release: "3.24", devel: "3.25", versions: { "3.22": {}, "3.24": {}, "3.25": {} } };

/** Just enough of R2 for registry.ts: head, get with a range or If-None-Match. */
function fakeBucket(objects: Map<string, { body: Uint8Array; customMetadata?: Record<string, string>; contentType?: string }>) {
  const etag = (k: string) => `e-${k.length}-${objects.get(k)!.body.length}`;
  const meta = (k: string) => {
    const o = objects.get(k)!;
    return {
      key: k, size: o.body.length, etag: etag(k), httpEtag: `"${etag(k)}"`,
      customMetadata: o.customMetadata, httpMetadata: o.contentType ? { contentType: o.contentType } : {},
    };
  };
  const gets: string[] = [];
  const bucket = {
    async head(k: string) { return objects.has(k) ? meta(k) : null; },
    async get(k: string, opts?: { range?: { offset: number; length: number }; onlyIf?: Headers }) {
      gets.push(k);
      if (!objects.has(k)) return null;
      const inm = opts?.onlyIf?.get("if-none-match");
      if (inm && inm.replace(/"/g, "") === etag(k)) return meta(k);
      const r = opts?.range, b = objects.get(k)!.body;
      const bytes = r ? b.slice(r.offset, r.offset + r.length) : b;
      return { ...meta(k), body: new Blob([bytes]).stream() };
    },
  };
  return { bucket: bucket as unknown as R2Bucket, gets };
}

function contractBucket() {
  const objects = new Map<string, { body: Uint8Array; customMetadata?: Record<string, string>; contentType?: string }>();
  for (const [key, o] of Object.entries(CONTRACT.objects)) {
    objects.set(key, { body: new Uint8Array(o.size), customMetadata: o.customMetadata });
    // Bytes of the stated size, distinct per object.
    const m = o.customMetadata;
    objects.set(`cas/${m.sha256}`, { body: new TextEncoder().encode(m.sha256.slice(0, Number(m.size)).padEnd(Number(m.size), "x")) });
  }
  objects.set("packages/3.24/bioc/src/contrib/PACKAGES", { body: new TextEncoder().encode("Package: limma\n"), contentType: "text/plain; charset=utf-8" });
  objects.set("packages/3.24/bioc/VIEWS", { body: new TextEncoder().encode("Package: limma\n"), contentType: "text/plain; charset=utf-8" });
  return fakeBucket(objects);
}

const target = (path: string) => registryTarget(path, VS) as RegistryTarget;
const fetchReg = async (bucket: R2Bucket, path: string, headers: Record<string, string> = {}, method = "GET") => {
  const out = await serveRegistry(new Request(`https://dev.example${path}`, { method, headers }), bucket, target(path));
  return out && { ...out, text: out.res.body ? await out.res.text() : "" };
};

test("registryTarget: repository paths of the registry's versions after the archive", () => {
  assert.deepEqual(registryTarget("/packages/3.24/bioc/src/contrib/limma_3.61.0.tar.gz", VS),
    { path: "3.24/bioc/src/contrib/limma_3.61.0.tar.gz", alias: false, index: false });
  assert.deepEqual(registryTarget("/packages/release/data/experiment/src/contrib/PACKAGES.gz", VS),
    { path: "3.24/data/experiment/src/contrib/PACKAGES.gz", alias: true, index: true });
  assert.deepEqual(registryTarget("/packages/devel/bioc/VIEWS", VS), { path: "3.25/bioc/VIEWS", alias: true, index: true });
  assert.equal(registryTarget("/packages/3.25/books/bin/linux/resolute-x86_64/4.7/src/contrib/x_1.tar.gz", VS)?.path,
    "3.25/books/bin/linux/resolute-x86_64/4.7/src/contrib/x_1.tar.gz");
  for (const p of [
    "/packages/3.22/bioc/src/contrib/PACKAGES",     // the frozen archive's
    "/packages/3.23/bioc/src/contrib/PACKAGES",     // not a version the registry lists
    "/packages/3.24/bioc/html/limma.html",          // a site page
    "/packages/3.24/bioc/src/contrib/",             // a directory
    "/packages/3.24/bioc/src/contrib/../VIEWS",
    "/packages/3.24/other/src/contrib/PACKAGES",
    "/packages/3.24/bioc/index.json",               // the registry's own files stay its own
    "/packages/constructor/bioc/VIEWS",
  ]) assert.equal(registryTarget(p, VS), null, p);
  assert.equal(registryTarget("/packages/devel/bioc/VIEWS", { ...VS, devel: null }), null);
});

test("byteRange: one well-formed byte range, else the whole file", () => {
  assert.deepEqual(byteRange("bytes=2-5", 16), { offset: 2, length: 4 });
  assert.deepEqual(byteRange("bytes=10-", 16), { offset: 10, length: 6 });
  assert.deepEqual(byteRange("bytes=-3", 16), { offset: 13, length: 3 });
  assert.deepEqual(byteRange("bytes=-100", 16), { offset: 0, length: 16 });
  assert.deepEqual(byteRange("bytes=14-99", 16), { offset: 14, length: 2 });
  for (const h of ["bytes=16-", "bytes=99-100", "bytes=-0"]) assert.equal(byteRange(h, 16), "unsatisfiable", h);
  for (const h of [null, "bytes=0-1, 4-5", "items=0-1", "bytes=5-2", "bytes=x-", "bytes="]) assert.equal(byteRange(h, 16), null, String(h));
});

test("pointer contract: every pointer registry-next writes is served from cas/, with its cache rule", async () => {
  const { bucket } = contractBucket();
  assert.ok(Object.keys(CONTRACT.objects).length >= 8);
  for (const [key, o] of Object.entries(CONTRACT.objects)) {
    assert.ok(key.startsWith("pkg/"), key);
    const path = `/packages/${key.slice("pkg/".length)}`;
    const m = o.customMetadata;
    const r = (await fetchReg(bucket, path))!;
    assert.equal(r.res.status, 200, path);
    assert.equal(r.text.length, Number(m.size), path);
    assert.equal(r.res.headers.get("etag"), `"${m.sha256}"`, path);
    assert.equal(r.res.headers.get("cache-control"),
      m.immutable === "true" ? "public, max-age=31536000, immutable" : "public, max-age=300", path);
    assert.equal(r.immutable, m.immutable === "true", path);
  }
  // A seed (origin bioconductor) is the fixture's one mutable file.
  assert.equal((await fetchReg(bucket, "/packages/3.24/bioc/src/contrib/seeded_1.0.tar.gz"))!.immutable, false);
  // release/devel paths move on a roll: never immutable.
  const rel = (await fetchReg(bucket, "/packages/release/bioc/src/contrib/limma_3.61.0.tar.gz"))!;
  assert.equal(rel.res.status, 200);
  assert.equal(rel.immutable, false);
  assert.equal(rel.res.headers.get("cache-control"), "public, max-age=300");
  // No pointer: no file.
  assert.equal(await fetchReg(bucket, "/packages/3.24/bioc/src/contrib/limma_3.60.0.tar.gz"), null);
  assert.equal(await fetchReg(bucket, "/packages/3.24/data/annotation/src/contrib/limma_3.61.0.tar.gz"), null);
});

test("registry files: Range, 304 and HEAD without reading the bytes, index files as stored", async () => {
  const { bucket, gets } = contractBucket();
  const path = "/packages/3.24/bioc/src/contrib/limma_3.61.0.tar.gz";
  const m = CONTRACT.objects["pkg/3.24/bioc/src/contrib/limma_3.61.0.tar.gz"].customMetadata;
  const whole = (await fetchReg(bucket, path))!.text;
  const part = (await fetchReg(bucket, path, { range: "bytes=2-5" }))!;
  assert.equal(part.res.status, 206);
  assert.equal(part.text, whole.slice(2, 6));
  assert.equal(part.res.headers.get("content-range"), `bytes 2-5/${m.size}`);
  assert.equal(part.res.headers.get("content-length"), "4");
  const bad = (await fetchReg(bucket, path, { range: `bytes=${m.size}-` }))!;
  assert.equal(bad.res.status, 416);
  assert.equal(bad.res.headers.get("content-range"), `bytes */${m.size}`);

  gets.length = 0;
  const nm = (await fetchReg(bucket, path, { "if-none-match": `W/"${m.sha256}"` }))!;
  assert.equal(nm.res.status, 304);
  const head = (await fetchReg(bucket, path, {}, "HEAD"))!;
  assert.equal(head.res.status, 200);
  assert.equal(head.res.headers.get("content-length"), m.size);
  assert.deepEqual(gets, [], "the pointer answers both");

  const idx = (await fetchReg(bucket, "/packages/release/bioc/src/contrib/PACKAGES"))!;
  assert.equal(idx.res.status, 200);
  assert.equal(idx.text, "Package: limma\n");
  assert.equal(idx.res.headers.get("content-type"), "text/plain; charset=utf-8");
  assert.equal(idx.res.headers.get("cache-control"), "public, max-age=300");
  assert.equal(idx.immutable, false);
  const idx304 = (await fetchReg(bucket, "/packages/3.24/bioc/src/contrib/PACKAGES", { "if-none-match": idx.res.headers.get("etag")! }))!;
  assert.equal(idx304.res.status, 304);
  assert.equal((await fetchReg(bucket, "/packages/3.24/bioc/VIEWS"))!.res.status, 200);
  assert.equal(await fetchReg(bucket, "/packages/3.24/bioc/bin/windows/contrib/4.6/PACKAGES"), null);
});

// ---------- package documents (src/docs.ts) ----------

test("docsTarget: the paths bioconductor.org has, for the versions the registry publishes", () => {
  assert.deepEqual(docsTarget("/packages/3.24/bioc/vignettes/limma/inst/doc/intro.html", VS),
    { repo: "3.24/bioc", pkg: "limma", files: ["inst/doc/intro.html"], text: false });
  assert.equal(docsTarget("/packages/release/data/experiment/vignettes/x.y/inst/doc/fig/a.png", VS)?.repo, "3.24/data/experiment");
  assert.deepEqual(docsTarget("/packages/devel/bioc/news/limma/NEWS", VS),
    { repo: "3.25/bioc", pkg: "limma", rendered: "NEWS", files: ["NEWS.md", "inst/NEWS.md", "NEWS", "inst/NEWS"], text: true });
  assert.deepEqual(docsTarget("/packages/3.24/bioc/licenses/limma/LICENCE", VS)?.files[0], "LICENCE");
  assert.deepEqual(docsTarget("/packages/release/bioc/manuals/limma/man/limma.pdf", VS),
    { repo: "3.24/bioc", pkg: "limma", rendered: "manual.pdf", files: [], text: false });
  assert.deepEqual(docsTarget("/packages/3.25/data/annotation/citations/org.Hs.eg.db/citation.html", VS),
    { repo: "3.25/data/annotation", pkg: "org.Hs.eg.db", rendered: "citation.html", files: [], text: false });
  for (const p of [
    "/packages/3.22/bioc/vignettes/limma/inst/doc/intro.html",   // the frozen archive
    "/packages/3.22/bioc/manuals/limma/man/limma.pdf",
    "/packages/9.99/bioc/vignettes/limma/inst/doc/intro.html",
    "/packages/3.24/bioc/vignettes/limma/inst/doc/../../DESCRIPTION",
    "/packages/3.24/bioc/vignettes/limma/inst/doc/",
    "/packages/3.24/bioc/vignettes/limma/build/vignette.rds",
    "/packages/3.24/bioc/news/limma/NEWS.Rd",
    "/packages/3.24/bioc/news/limma/constructor",
    "/packages/3.24/bioc/manuals/limma/man/edgeR.pdf",
    "/packages/3.24/bioc/manuals/limma/limma.pdf",
    "/packages/3.24/bioc/citations/limma/render.json",
    "/packages/3.24/bioc/html/limma.html",
  ]) assert.equal(docsTarget(p, VS), null, p);
});

test("docsKeys: by the package's current source, the newest when two are there; none without one", async () => {
  const at = (key: string, sha: string, day: number) => ({ key, uploaded: new Date(2026, 11, day), customMetadata: { sha256: sha } });
  const [A, B] = ["a".repeat(64), "b".repeat(64)];
  const objects = [at("pkg/3.24/bioc/src/contrib/limma_3.61.0.tar.gz", A, 1), at("pkg/3.24/bioc/src/contrib/limma_3.61.1.tar.gz", B, 2),
    at("pkg/3.24/bioc/src/contrib/limmaGUI_1.0.tar.gz", A, 3), at("pkg/3.24/bioc/src/contrib/bad_1.0.tar.gz", "nope", 3)];
  const bucket = { list: async ({ prefix, include }: { prefix: string; include: string[] }) => {
    assert.deepEqual(include, ["customMetadata"], "without it R2 returns no metadata");
    return { objects: objects.filter((o) => o.key.startsWith(prefix)) };
  } } as unknown as R2Bucket;
  const keys = (pkg: string) => docsKeys(bucket, docsTarget(`/packages/3.24/bioc/licenses/${pkg}/LICENSE`, VS)!);
  assert.deepEqual(await keys("limma"), [`docs/${B}/LICENSE`, `docs/${B}/LICENSE.md`, `docs/${B}/LICENCE`]);
  const of = (path: string) => docsKeys(bucket, docsTarget(`/packages/3.24/bioc/${path}`, VS)!);
  assert.deepEqual(await of("manuals/limma/man/limma.pdf"), [`rendered/${B}/manual.pdf`]);
  assert.deepEqual(await of("citations/limma/citation.html"), [`rendered/${B}/citation.html`]);
  assert.deepEqual((await of("news/limma/NEWS")).slice(0, 2), [`rendered/${B}/NEWS`, `docs/${B}/NEWS.md`]);
  assert.deepEqual(await keys("limmaG"), []);
  assert.deepEqual(await keys("bad"), []);
});

test("renderedHeaders: a citation opened by itself runs nothing; files of the tarball are sent as before", () => {
  const nosniff = { "x-content-type-options": "nosniff" };
  assert.deepEqual(renderedHeaders("rendered/ab/citation.html"), { ...nosniff, "content-security-policy": "default-src 'none'; sandbox" });
  assert.deepEqual(renderedHeaders("rendered/ab/manual.pdf"), nosniff);
  assert.deepEqual(renderedHeaders("docs/ab/inst/doc/intro.html"), {});
});

test("unwantedScript: r-universe's own script, its analytics and polyfill.io, by host", () => {
  for (const s of ["https://r-universe.dev/static/article.js", "https://plausible.io/js/x.js", "https://polyfill.io/v3/polyfill.min.js?features=es6",
    "//cdn.polyfill.io/v2/polyfill.min.js"]) assert.equal(unwantedScript(s), true, s);
  for (const s of ["https://cdnjs.cloudflare.com/ajax/libs/jquery/3.6.0/jquery.slim.js", "libs/r-universe.dev/a.js", "https://notpolyfill.io/a.js", "http://["])
    assert.equal(unwantedScript(s), false, s);
});

test("docType: web files the registry stored without a type get theirs; the rest keep what they have", () => {
  const raw = "application/octet-stream";
  assert.equal(docType("/a/inst/doc/x.css", raw), "text/css; charset=utf-8");
  assert.equal(docType("/a/inst/doc/fig.SVG", raw), "image/svg+xml");
  assert.equal(docType("/a/inst/doc/x.jpg", raw), "image/jpeg");
  assert.equal(docType("/a/inst/doc/x.bam", raw), raw);
  assert.equal(docType("/a/inst/doc/x.html", "text/html; charset=utf-8"), "text/html; charset=utf-8");
});
