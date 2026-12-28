import { createHash, timingSafeEqual } from "node:crypto";
import { OpenAPIHono, createRoute, z } from "@hono/zod-openapi";
import { cors } from "hono/cors";
import { HTTPException } from "hono/http-exception";
import type { Context, Handler, Next } from "hono";
import type { Sql } from "postgres";
import { closeLater, connect, retry } from "./db.ts";
import type { Env } from "./db.ts";
import { ORIGIN, gate } from "./gate.ts";
import type { GateConfig, Origin } from "./gate.ts";
import admin, { cron } from "./admin.ts";
import { UNIVERSES, depOrder } from "./observe.ts";
import { LISTS, REVERSE, SCALARS, packagesJson, treeJson } from "./metadata.ts";
import { linuxDir, normArch } from "./dcf.ts";
import { build, caller, pushBuild, pushFile, pushOutput, readRecord } from "./push.ts";
import { BUILDERS, RecordV2, assignedTo } from "./record.ts";
import repo, { serveBytes } from "./repo.ts";
import { captureResponse } from "./compress.ts";
import {
  CHECK_DISTRO, IMAGE_BY_DIGEST, REPOS, biocVersion, biocViewsVocab, casDoc, changedSince, isObservation, jobDoc, knownExternal, observationsSince,
  packageDoc, pendingBinaryChecks, published, repoRows,
} from "./store.ts";
import { RENDERED, RENDERER, pendingSources } from "./rendered.ts";
import { unresolvable } from "./unresolvable.ts";
import { candidateFiles, candidates, rebuilds } from "./candidates.ts";

// The OpenAPI document is generated from these route definitions, so it cannot drift from them.
// A request that fails its schema gets {error} and a 400, as the current registry answers.
type AppEnv = { Bindings: Env; Variables: { sql: Sql } };
const app = new OpenAPIHono<AppEnv>({
  defaultHook: (r, c) => {
    if (!r.success)
      return c.json({ error: r.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; ") }, 400);
  },
});

// registry.bioconductor.org serves data only (#301): maintenance stays on the workers.dev name, and
// repository files stay on bioconductor.org (through the edge, which reads them here by workers.dev).
export const PUBLIC_HOST = "registry.bioconductor.org";
app.use(async (c, next) => {
  if (new URL(c.req.url).hostname === PUBLIC_HOST && /^\/(admin|packages)(\/|$)/.test(c.req.path))
    return c.json({ error: "not found" }, 404);
  await next();
});

// A client per request, closed after the response. Connecting is lazy, so a route that
// never queries costs nothing.
app.use(async (c, next) => {
  const sql = connect(c.env);
  c.set("sql", sql);
  try {
    await next();
  } finally {
    await closeLater(c, sql);
  }
});

// app.openapi() for a route that only reads the database: its handler is run again when the connection is lost
// (retry() in db.ts), with that try's client as `sql`.
const reads: typeof app.openapi = (route, handler, hook) => app.openapi(route, ((c: Context<AppEnv>, next: Next) =>
  retry(c, async (sql) => {
    c.set("sql", sql);
    return (handler as Handler<AppEnv>)(c, next);
  })) as typeof handler, hook);

// Everything that writes needs the maintenance key. Unset means closed, not open.
const sha = (s: string) => createHash("sha256").update(s).digest();
app.use("/admin/*", async (c, next) => {
  const key = c.env.MAINT_KEY;
  if (!key || !timingSafeEqual(sha(c.req.header("x-maint-key") ?? ""), sha(key)))
    return c.json({ error: "forbidden" }, 403);
  await next();
});

// The public routes are readable from any page.
for (const path of ["/", "/openapi.json", "/gate", "/api/*", "/logs/*", "/checks/*", "/builds/*", "/status", "/v1/observations"]) app.use(path, cors());
// A pushed build's state too; pushing one is not for browsers.
app.use("/v1/builds/*", cors({ allowMethods: ["GET"] }));
// Bulk files are read by range from the browser too (DuckDB-WASM), which needs these headers.
for (const path of ["/data/*", "/raw/*"]) app.use(path, cors({ exposeHeaders: ["content-range", "content-length", "etag", "accept-ranges"] }));

// Every error is {error}, as a schema failure is (a malformed JSON body never reaches the
// schema). A 500's message can name internals, so it goes to the log, not the caller.
app.onError((err, c) => {
  if (err instanceof HTTPException) return c.json({ error: err.message }, err.status);
  console.error(err);
  return c.json({ error: "internal server error" }, 500);
});

// The landing page: what this is and where to go. Static; the numbers live on /status.
const HOME = `<!doctype html>
<html lang="en">
  <head>
    <title>bioc-registry-next</title>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <style>
      body { font: 16px/1.55 system-ui, sans-serif; max-width: 46rem; margin: 2rem auto; padding: 0 1rem; color: #12263f; }
      code, pre { background: #eef0f3; border-radius: 4px; padding: 1px 5px; }
      pre { padding: 10px; overflow-x: auto; }
      li { margin: 4px 0; }
    </style>
  </head>
  <body>
    <h1>bioc-registry-next</h1>
    <p>The Bioconductor package registry. It watches the Bioconductor builds on r-universe, decides which
      packages pass (the gate), and publishes them as installable R repositories, with their metadata,
      check results and build logs. This site serves that data; install packages
      from bioconductor.org, with <a href="https://bioconductor.org/install/">BiocManager</a>.</p>
    <h2>Start here</h2>
    <ul>
      <li><a href="/docs">API reference</a>: every route, with examples you can try (<a href="/openapi.json">OpenAPI</a>)</li>
      <li><a href="/data/datapackage.json">Data catalog</a>: the bulk data files, with their columns and when each was last updated,
        as a <a href="https://datapackage.org">Data Package</a></li>
      <li><a href="/status">Status</a>: is it running, is the build record keeping up, how many packages are published or blocked</li>
      <li><a href="/api/v1/packages/release/limma">One package</a>: its publication, history, gate decisions and checks (here, limma in the current release)</li>
      <li><a href="https://bioc-checks.seandavi.workers.dev">Build and check results</a>: pages built from this registry (pilot)</li>
      <li><a href="https://github.com/seandavi/bioc-infrastructure/tree/main/packages/registry-next">Source and README</a>,
        and <a href="https://github.com/seandavi/bioc-infrastructure/issues">issues</a></li>
    </ul>
    <h2>Versions and repositories</h2>
    <p>Versions are numbers (<code>3.24</code>), <code>release</code>, <code>devel</code> or branches (<code>RELEASE_3_24</code>).
      Repositories are <code>bioc</code>, <code>data/annotation</code>, <code>data/experiment</code>, <code>workflows</code> and <code>books</code>.</p>
  </body>
</html>
`;
app.get("/", (c) => c.html(HOME));

// The API reference: Scalar, from its CDN, rendering /openapi.json in the browser.
// ponytail: unpinned CDN script, as the current registry's /docs; pin a version if it ever breaks.
const DOCS = `<!doctype html>
<html>
  <head>
    <title>bioc-registry-next API</title>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
  </head>
  <body>
    <div id="app"></div>
    <script src="https://cdn.jsdelivr.net/npm/@scalar/api-reference"></script>
    <script>Scalar.createApiReference('#app', { url: '/openapi.json', theme: 'default' })</script>
  </body>
</html>
`;
app.get("/docs", (c) => c.html(DOCS));

app.route("/admin", admin);

// Installable repository files at Bioconductor's paths; read from R2, not the database.
app.route("/", repo);
app.route("/candidates", candidateFiles);

app.doc("/openapi.json", {
  openapi: "3.0.0",
  info: { title: "bioc-registry-next", version: "0", description: [
    "The Bioconductor package registry (replaces bioc-registry). It watches r-universe's",
    "Bioconductor builds, gates them, and publishes what passes. Public routes need no key.",
    "",
    "- **Packages:** `/api/v1/packages/{version}/{package}` (one package: publication, history, gate decisions, checks)",
    "  and `/api/v1/metadata/{version}/packages.json?repo=` (every package, in the shape bioconductor.org's pages use),",
    "  and `/api/v1/metadata/{version}/tree.json` (the biocViews category hierarchy).",
    "- **Changes:** `/api/v1/changes/{version}?since=N`, what was published after revision N.",
    "- **Not installable:** `/api/v1/unresolvable/{version}`, the published packages whose hard dependencies cannot be resolved.",
    "- **Builds:** `/api/v1/jobs/{job}`, with links to the job's `/raw/logs/{job}`, `/raw/checks/{job}` and `/raw/builds/{job}`.",
    "- **Snapshots:** `/v1/observations?universe=&since=`, r-universe's package records as archived, each with its `/raw/obs/…` link.",
    "- **Pushed builds:** `GET /v1/builds/{id}`; a builder pushes with `POST /v1/builds` (ADR 0021), and its jobs are at the same",
    "  routes as r-universe's.",
    "- **Bulk data:** [`/data/datapackage.json`](/data/datapackage.json), the catalog of the files under `/data/`: address, columns,",
    "  refresh, size, sha256 and stability of each.",
    "- **Health:** `/status`. **Gate:** `POST /gate` simulates the policy: would such candidates propagate, and why not.",
    "- **Linux binaries:** `/api/v1/binary-checks/pending`, the compiled binaries still to be load-checked in an image (ADR 0018).",
    "- **Rendered documents:** `/api/v1/rendered/pending`, the source packages whose manual, citation and NEWS are still to be made.",
    "",
    "`{version}` is `3.24`, `release`, `devel` or `RELEASE_3_24`. `repo` is a filter: `bioc`, `data/annotation`,",
    "`data/experiment`, `workflows` or `books`. Install packages from bioconductor.org, with BiocManager.",
    "",
    "Any route that reads the database answers 503 `{error}` with `Retry-After` while it cannot be reached.",
  ].join("\n") },
});

const VERSION = z.string().regex(/^(\d+\.\d+|release|devel|RELEASE_\d+_\d+)$/)
  .openapi({ description: "A Bioconductor version, release or devel, or a branch (RELEASE_3_24)", example: "3.24" });
const Err = z.object({ error: z.string() });
const TS = z.string().openapi({ format: "date-time" });
const json = <T extends z.ZodType>(schema: T, description: string) =>
  ({ content: { "application/json": { schema } }, description });

// A numbered version as given, or the one a role currently names; undefined for a role that
// no version holds.
async function resolve(sql: Sql, v: string) {
  const m = /^RELEASE_(\d+)_(\d+)$/.exec(v);
  if (m) v = `${m[1]}.${m[2]}`;
  const row = await biocVersion(sql, v);
  return { bioc_version: row?.bioc_version ?? (/^\d/.test(v) ? v : undefined), r_minor: row?.r_minor };
}

// ---------- POST /gate ----------

// null where the current registry's /gate takes it: r-universe sends "r": null and "check": null
// for jobs such as bioc-checks.
const opt = z.string().nullish().transform((v) => v ?? undefined);
const Job = z.object({ config: z.string(), r: opt, check: opt });
const Candidate = z.object({
  package: z.string().regex(/^[A-Za-z][A-Za-z0-9.]*$/), version: z.string(), jobs: z.array(Job),
  origin: z.string().regex(ORIGIN).default("r-universe").transform((o) => o as Origin)
    .openapi({ description: "Who built it: r-universe, or a builder's id. A package assigned to a builder is published only from its builds" }),
  build_status: z.string().default("success"),
  desc: z.record(z.string(), z.string()).default({})
    .openapi({ description: "DESCRIPTION dependency and license fields" }),
  manifest: z.object({
    state: z.string().optional(), git_url: z.string().optional(), streams: z.array(z.string()).optional(),
    component: z.string().optional(), profile: z.string().optional(),
  }).nullable().optional()
    .openapi({ description: "absent: manifest rules do not run; null: the lookup failed" }),
  source_git_url: opt, stream: opt,
});
const Decision = z.object({
  propagate: z.boolean(), archs: z.array(z.string()),
  reasons: z.array(z.object({ rule: z.string(), ok: z.boolean(), detail: z.string().optional() })),
});

reads(createRoute({
  method: "post", path: "/gate",
  summary: "A simulation of the gate's policy: would candidates with these verdicts propagate, and if not why. Read-only",
  description: "It believes what the body says. It does not look at any build, so it does not say whether a stored one is published: that is GET /v1/builds/{id}.",
  request: {
    body: {
      required: true,
      content: {
        "application/json": {
          schema: z.object({
            bioc_version: VERSION,
            repo: z.enum(REPOS).openapi({ description: "The candidates' repository. The version rule and dependencies are checked against every repository's publications" }),
            // Decisions are keyed by package, so a name given twice would get two contradictory ones.
            candidates: z.array(Candidate).min(1).max(500)
              .refine((cs) => new Set(cs.map((c) => c.package)).size === cs.length, "duplicate package in candidates"),
            config: z.object({
              gating_r: z.string().optional()
                .openapi({ description: "defaults to the R line config.yaml maps the version to" }),
              bioccheck: z.enum(["advisory", "blocking"]).optional(),
              replace_seed: z.boolean().optional(),
            }).optional(),
          }),
        },
      },
    },
  },
  responses: {
    200: json(z.object({
      config: z.object({ gating_r: z.string(), bioccheck: z.enum(["advisory", "blocking"]), replace_seed: z.boolean() }),
      decisions: z.record(z.string(), Decision),
      approved: z.array(z.string()).openapi({ description: "in dependency order" }),
      simulation: z.literal(true).openapi({ description: "always: a policy applied to what was sent, not a decision about a build" }),
    }), "One decision per candidate"),
    400: json(Err, "Malformed body, or a version with no known R line and no config.gating_r"),
  },
}), async (c) => {
  const body = c.req.valid("json");
  const sql = c.get("sql");
  const v = await resolve(sql, body.bioc_version);
  const gating_r = body.config?.gating_r ?? v.r_minor;
  if (!v.bioc_version || !gating_r)
    return c.json({ error: `unknown bioc_version ${body.bioc_version}; pass config.gating_r` }, 400);
  const config: GateConfig = {
    gating_r,
    bioccheck: body.config?.bioccheck ?? "advisory",
    replace_seed: body.config?.replace_seed ?? true,
  };
  const candidates = body.candidates.map((x) => ({ ...x, assigned_to: assignedTo(x.package, v.bioc_version!) }));
  const result = gate(candidates, config, await published(sql, v.bioc_version),
    await knownExternal(sql, v.bioc_version));
  return c.json({ config, ...result, simulation: true as const }, 200);
});

// ---------- /v1/builds ----------

// Builders push finished builds (ADR 0021, #166; push.ts). Bodies and parameters are read by the
// handlers, not by the schema validators: the caller is identified before anything it sent is
// looked at, and a bad record is a 422.
const Receipt = z.object({
  id: z.string().openapi({ description: "<run_id>-<run_attempt>", example: "20412345678-1" }),
  status: z.enum(["incomplete", "stored"]).openapi({ description: "stored: every file the record names is here. This is the receipt; it does not mean published" }),
  missing: z.array(z.string()).openapi({ description: "sha256 of each file still to PUT" }),
  outputs_missing: z.array(z.object({ job_id: z.number(), kind: z.literal("log") }))
    .openapi({ description: "each job of the record whose log has not arrived, jobs taken over from an earlier attempt included. A build is stored without them" }),
  trust: z.enum(["report", "publish"]),
  reasons: z.array(z.string()).openapi({ description: "why trust is below the builder's" }),
  package: z.string().nullable(), version: z.string().nullable(),
});
const Build = Receipt.extend({
  builder: z.string(), gh_repo: z.string(), run_id: z.number(), run_attempt: z.number(),
  received_at: z.string().openapi({ format: "date-time" }), stored_at: z.string().nullable().openapi({ format: "date-time" }),
  publication: z.object({
    outcome: z.enum(["published", "waiting", "superseded", "rejected", "failed"]).nullable()
      .openapi({ description: "null: not decided, for the first rule in reasons that is not ok, or not yet when all are. published: and the repository's files are written. waiting: looked at again by the cron. failed: given up after errors in the registry. A binary/ rule that is not ok leaves out that binary and decides nothing else" }),
    reasons: Decision.shape.reasons, decided_at: z.string().nullable().openapi({ format: "date-time" }),
  }).openapi({ description: "Whether the registry published this build, and every rule it checked" }),
});
app.openAPIRegistry.registerComponent("securitySchemes", "ActionsOidc", {
  type: "http", scheme: "bearer", bearerFormat: "JWT",
  description: "A GitHub Actions OIDC token with audience https://registry.bioconductor.org",
});
app.openAPIRegistry.register("BuildRecordV2", RecordV2);
const ID = z.string().openapi({ description: "<run_id>-<run_attempt>", example: "20412345678-1" });
const pushErrors = {
  401: json(Err, "No token, or one that is invalid or expired"),
  403: json(Err, "Not an allowlisted builder, workflow, branch, event and environment, or a token for another run"),
  503: json(Err, "GitHub's signing keys or the database cannot be reached now; send the same request again"),
};

app.openapi(createRoute({
  method: "post", path: "/v1/builds", security: [{ ActionsOidc: [] }],
  summary: "Push a finished build: its record. Answers with the files still missing, or the receipt once there are none. Idempotent.",
  request: { body: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/BuildRecordV2" } } } } },
  responses: {
    200: json(Receipt, "The build as recorded; status stored is the receipt"),
    ...pushErrors,
    409: json(Err, "This run attempt was recorded with a different record"),
    413: json(Err, "The record names a file over 100 MB; nothing is recorded"),
    422: json(Err, "Not a valid build record v2, or it gives a stored file another size"),
  },
}), async (c) => {
  const who = await caller(c.req.header("authorization"));
  const rec = await readRecord(c.req.raw.body);
  return c.json(await retry(c, (sql) => pushBuild(sql, who, rec)), 200);
});

app.openapi(createRoute({
  method: "put", path: "/v1/builds/{id}/files/{sha256}", security: [{ ActionsOidc: [] }],
  summary: "Push one file the build's record names. Idempotent.",
  request: {
    params: z.object({ id: ID, sha256: z.string() }),
    body: { required: true, content: { "application/octet-stream": { schema: { type: "string", format: "binary" } } } },
  },
  responses: {
    200: json(z.object({ sha256: z.string(), status: z.literal("stored") }), "The file is stored"),
    ...pushErrors,
    404: json(Err, "The build's record was not pushed yet"),
    422: json(Err, "The record names no such file, or the content-length or the bytes do not match it"),
  },
}), async (c) => {
  const who = await caller(c.req.header("authorization"));
  const { id, sha256 } = c.req.valid("param");
  await retry(c, (sql) => pushFile(c.env, sql, who, id, sha256, c.req.header("content-length"), c.req.raw.body));
  return c.json({ sha256, status: "stored" as const }, 200);
});

const OUTPUTS = [
  { kind: "log", what: "its log, plain text", limit: "over 50 MB gzipped, or 1 GB unpacked" },
  { kind: "check", what: "its check output, a JSON object of file name -> text",
    limit: "over 16 MB of text, 4 MB in one file, 10,000 files, or 24 MB as JSON" },
] as const;
for (const { kind, what, limit } of OUTPUTS)
  app.openapi(createRoute({
    method: "put", path: `/v1/builds/{id}/jobs/{job_id}/${kind}`, security: [{ ActionsOidc: [] }],
    summary: `Push what one job of a build wrote: ${what}, gzipped. Once it is stored, sending it again changes nothing.`,
    description: "For any job of the build's record, `inherited` or not. Content-Length is required. "
      + `It is then at /${kind}s/{job}${kind === "log" ? ", and the build environment it names at /builds/{job}" : ""}.`,
    request: {
      params: z.object({ id: ID, job_id: z.string().openapi({ description: "The job's id in the record", example: "157316266141" }) }),
      body: { required: true, content: { "application/gzip": { schema: { type: "string", format: "binary" } } } },
    },
    responses: {
      200: json(z.object({ job_id: z.number(), kind: z.literal(kind), status: z.literal("stored") }), "It is stored"),
      ...pushErrors,
      404: json(Err, "The build's record was not pushed yet"),
      413: json(Err, `Too large: ${limit}`),
      422: json(Err, "The record names no such job, a header is missing or wrong, or the body is not what it should be"),
    },
  }), async (c) => {
    const who = await caller(c.req.header("authorization"));
    const { id, job_id } = c.req.valid("param");
    await pushOutput(c.env, (run) => retry(c, run), who, id, job_id, kind, { type: c.req.header("content-type"), length: c.req.header("content-length") }, c.req.raw.body);
    return c.json({ job_id: Number(job_id), kind, status: "stored" as const }, 200) as never;
  });

reads(createRoute({
  method: "get", path: "/v1/builds/{id}",
  summary: "One pushed build: who built it, what is missing, how far it is trusted, and why it was or was not published",
  request: { params: z.object({ id: ID }) },
  responses: { 200: json(Build, "The build"), 404: json(Err, "No such build was pushed") },
}), async (c) => {
  const doc = await build(c.get("sql"), c.req.valid("param").id);
  if (!doc) return c.json({ error: "not found" }, 404);
  return c.json(doc, 200);
});

// ---------- documents ----------

const Doc = z.object({}).passthrough();

// A package is addressed by version and name; its repository is an attribute, and a filter on
// the routes that list (#259).
reads(createRoute({
  method: "get", path: "/api/v1/packages/{bioc_version}/{package}",
  summary: "One package: its repository, current publication, history, latest gate decisions and its checks.json entry",
  request: { params: z.object({ bioc_version: VERSION, package: z.string().regex(/^[A-Za-z][A-Za-z0-9.]*$/) }) },
  responses: { 200: json(Doc, "The package"), 404: json(Err, "Never published, gated or built in this version") },
}), async (c) => {
  const { bioc_version, package: pkg } = c.req.valid("param");
  const sql = c.get("sql");
  const v = await resolve(sql, bioc_version);
  const doc = v.bioc_version && await packageDoc(sql, v.bioc_version, pkg);
  if (!doc) return c.json({ error: "not found" }, 404);
  return c.json(doc, 200);
});

// ---------- revisions and projections (ADR 0015) ----------

// packages.json's record, the contract the landing pages read (README.md, "packages.json").
// The mac binary keys name their directory (mac.binary.sonoma-arm64.ver), so they are the
// catchall's strings.
const fields = <K extends string, T extends z.ZodType>(keys: readonly K[], t: T) =>
  Object.fromEntries(keys.map((k) => [k, t.optional()])) as Record<K, z.ZodOptional<T>>;
const PackageRecord = z.object({
  Package: z.string(), Version: z.string(),
  ...fields([...LISTS, "vignettes", "vignetteTitles", "Rfiles", ...REVERSE.map(([, k]) => k)], z.array(z.string())),
  ...fields([...SCALARS, "git_branch", "source.ver", "win.binary.ver"], z.string()),
  ...fields(["hasREADME", "hasNEWS", "hasINSTALL", "hasLICENSE"], z.boolean()),
}).catchall(z.string()).openapi("PackageRecord");

const REPO = z.enum(REPOS).optional().openapi({ description: "Only this repository's packages", example: "bioc" });
// Version-wide, with no repo filter: each entry carries its repo, so a move is a changed repo.
const Change = z.object({ package: z.string(), repo: z.string(), version: z.string(), revision: z.number() });
reads(createRoute({
  method: "get", path: "/api/v1/changes/{bioc_version}",
  summary: "The version's current publications whose revision is above since, and the version's revision to resume from",
  request: {
    params: z.object({ bioc_version: VERSION }),
    query: z.object({
      since: z.string().regex(/^\d{1,15}$/).default("0")
        .openapi({ description: "The revision last seen; 0 for every current package", example: "0" }),
    }),
  },
  responses: {
    200: json(z.object({ revision: z.number(), since: z.number(), packages: z.array(Change) }),
      "Changed packages, in revision order"),
    400: json(Err, "since is not a non-negative integer"),
    404: json(Err, "A role no version holds"),
  },
}), async (c) => {
  const sql = c.get("sql");
  const q = c.req.valid("query");
  const since = Number(q.since);
  const v = await resolve(sql, c.req.valid("param").bioc_version);
  if (!v.bioc_version) return c.json({ error: "not found" }, 404);
  const { revision, packages } = await changedSince(sql, v.bioc_version, since);
  return c.json({ revision, since, packages }, 200);
});

reads(createRoute({
  method: "get", path: "/api/v1/candidates/{bioc_version}",
  summary: "What build jobs take dependencies from: per package the newest version from any trusted builder, published or not",
  description: "The repository itself is at /candidates/{bioc_version}/, with a numbered version. Its packages can be broken: install packages from bioconductor.org.",
  request: { params: z.object({ bioc_version: VERSION }) },
  responses: {
    200: json(z.object({ bioc_version: z.string(), packages: z.array(z.object({
      package: z.string(), version: z.string(), builder: z.string(),
      build_id: z.string().nullable().openapi({ description: "a pushed build's (GET /v1/builds/{id}); null for r-universe's" }),
      since: TS.nullable().openapi({ description: "from when the repository had this version; null until it does" }),
    })) }), "By name; none for a version that is not being built"),
    404: json(Err, "No version has that role"),
  },
}), async (c) => {
  const v = await resolve(c.get("sql"), c.req.valid("param").bioc_version);
  if (!v.bioc_version) return c.json({ error: "not found" }, 404);
  return c.json({ bioc_version: v.bioc_version, packages: await candidates(c.get("sql"), v.bioc_version) }, 200, { "cache-control": "public, max-age=60" });
});

reads(createRoute({
  method: "get", path: "/api/v1/rebuilds/{bioc_version}",
  summary: "Pushed builds that failed and may end otherwise now, because a direct dependency has a new version",
  description: "The newest build of each package, when it failed in anything but BiocCheck and a package in its Depends, Imports, LinkingTo or Suggests has "
    + "had another candidate version since it began. A report: whoever builds decides whether to build again.",
  request: { params: z.object({ bioc_version: VERSION }) },
  responses: {
    200: json(z.object({ bioc_version: z.string(), builds: z.array(z.object({
      package: z.string(), version: z.string(), commit: z.string(), build_id: z.string(),
      because: z.array(z.object({ package: z.string(), version: z.string(), since: TS })),
    })) }), "By name"),
    404: json(Err, "No version has that role"),
  },
}), async (c) => {
  const v = await resolve(c.get("sql"), c.req.valid("param").bioc_version);
  if (!v.bioc_version) return c.json({ error: "not found" }, 404);
  return c.json({ bioc_version: v.bioc_version, builds: await rebuilds(c.get("sql"), v.bioc_version) }, 200, { "cache-control": "public, max-age=60" });
});

reads(createRoute({
  method: "get", path: "/api/v1/unresolvable/{bioc_version}",
  summary: "The published packages whose hard dependencies (Depends, Imports, LinkingTo) cannot be resolved",
  description: "The gate's dependency rule over what is published. A report: nothing is withdrawn or hidden for it. A package that needs one of these, "
    + "itself published, is not listed for that. As of the last check, which the cron makes when something was published or the external names were read again.",
  request: { params: z.object({ bioc_version: VERSION }) },
  responses: {
    200: json(z.object({
      bioc_version: z.string(),
      revision: z.number().openapi({ description: "the version's revision that was checked" }),
      checked_at: z.string().openapi({ format: "date-time" }),
      packages: z.array(z.object({
        package: z.string(), version: z.string(), origin: z.string(),
        needs: z.string().openapi({ description: "the first requirement that is not met; there can be more" }),
      })).nullable().openapi({ description: "by name; null: not known, because the version has no list of external package names yet" }),
    }), "What the last check found"),
    404: json(Err, "A version r-universe does not build, or not checked yet"),
  },
}), async (c) => {
  const sql = c.get("sql");
  const v = await resolve(sql, c.req.valid("param").bioc_version);
  const doc = v.bioc_version && await unresolvable(sql, v.bioc_version);
  if (!doc) return c.json({ error: "not found" }, 404);
  return c.json({ ...doc, checked_at: doc.checked_at.toISOString() }, 200);
});

// Under metadata/, not packages/: a package name can contain a dot, so packages.json there
// would be ambiguous.
reads(createRoute({
  method: "get", path: "/api/v1/metadata/{bioc_version}/packages.json",
  summary: "packages.json, the landing pages' metadata, rendered from the current publications",
  request: { params: z.object({ bioc_version: VERSION }), query: z.object({ repo: REPO }) },
  responses: {
    200: json(z.record(z.string(), PackageRecord), "Keyed by package name"),
    400: json(Err, "repo is not a repository"),
    404: json(Err, "A role no version holds"),
  },
}), async (c) => {
  const sql = c.get("sql");
  const { repo } = c.req.valid("query");
  const v = await resolve(sql, c.req.valid("param").bioc_version);
  if (!v.bioc_version) return c.json({ error: "not found" }, 404);
  // Reverse dependencies cross repositories (a data package depends on a bioc one), so the
  // graph is every repository of the version.
  const all = await repoRows(sql, v.bioc_version);
  // The renderer builds records key by key, so its type is looser than the schema; the
  // metadata tests hold it to the same shape.
  const doc = packagesJson(repo ? all.filter((r) => r.repo === repo) : all, v.r_minor ?? null, all) as Record<string, z.infer<typeof PackageRecord>>;
  return c.json(doc, 200);
});

// tree.json's node, the contract the BiocViews pages read (README.md, "tree.json"). A term with
// packages carries attr; one without carries childnum 0.
type TreeNodeSchema = { data: string; attr?: { packageList: string; id: string }; childnum?: number; children: TreeNodeSchema[] };
const TreeNode: z.ZodType<TreeNodeSchema> = z.lazy(() => z.object({
  childnum: z.literal(0).optional(),
  data: z.string().openapi({ description: "The term, with the cumulative package count when it has any: \"GeneExpression (639)\"" }),
  attr: z.object({
    packageList: z.string().openapi({ description: "Comma-separated packages filed directly under the term, else every package below it" }),
    id: z.string(),
  }).optional(),
  children: z.array(TreeNode),
})).openapi("TreeNode");

reads(createRoute({
  method: "get", path: "/api/v1/metadata/{bioc_version}/tree.json",
  summary: "tree.json, the biocViews category hierarchy, rendered from the version's vocabulary and current publications",
  request: { params: z.object({ bioc_version: VERSION }) },
  responses: {
    200: json(z.array(TreeNode), "One root per repository with packages: Software, AnnotationData, ExperimentData, Workflow"),
    404: json(Err, "A role no version holds, or a version with no biocViews vocabulary"),
  },
}), async (c) => {
  const sql = c.get("sql");
  const v = await resolve(sql, c.req.valid("param").bioc_version);
  const vocab = v.bioc_version && await biocViewsVocab(sql, v.bioc_version);
  if (!vocab) return c.json({ error: "not found" }, 404);
  return c.json(treeJson(vocab, await repoRows(sql, v.bioc_version!)), 200);
});

reads(createRoute({
  method: "get", path: "/api/v1/cas/{sha256}",
  summary: "One stored object and every publication that references it",
  request: { params: z.object({ sha256: z.string().regex(/^[0-9a-f]{64}$/) }) },
  responses: { 200: json(Doc, "The object"), 404: json(Err, "Not in the store") },
}), async (c) => {
  const doc = await casDoc(c.get("sql"), c.req.valid("param").sha256);
  if (!doc) return c.json({ error: "not found" }, 404);
  return c.json(doc, 200);
});

// ---------- Linux binary load checks (ADR 0018) ----------

// What the load checker (a GitHub Actions job in the bioconductor_docker image) asks for: compiled
// Linux binaries of a version not yet checked in its image. It downloads each from `path` and
// reports through POST /admin/binary-checks.
const IMAGE = z.string().regex(IMAGE_BY_DIGEST)
  .openapi({ description: "The image by digest", example: `bioconductor/bioconductor_docker@sha256:${"0".repeat(64)}` });
const PendingBinary = z.object({
  package: z.string(), version: z.string(), sha256: z.string(), repo: z.string(),
  path: z.string().openapi({ description: "Where to download it, relative to this Worker", example: "/packages/3.25/bioc/bin/linux/resolute-x86_64/4.7/src/contrib/limma_4.1.3.tar.gz" }),
});
reads(createRoute({
  method: "get", path: "/api/v1/binary-checks/pending",
  summary: "Compiled Linux binaries of a version's current publications not yet load-checked in an image, dependencies first",
  request: {
    query: z.object({
      bioc_version: VERSION,
      arch: z.enum(["x86_64", "aarch64"]).openapi({ description: "As R.version$arch spells it" }),
      image: IMAGE,
      limit: z.string().regex(/^\d{1,3}$/).default("100").refine((v) => Number(v) >= 1 && Number(v) <= 500, "limit must be 1..500")
        .openapi({ description: "1..500", example: "100" }),
    }),
  },
  responses: {
    200: json(z.object({
      bioc_version: z.string(), r_minor: z.string(), arch: z.string(), image: z.string(), binaries: z.array(PendingBinary),
    }), "At most limit binaries, each after its pending dependencies, else by name"),
    400: json(Err, "A malformed parameter"),
    404: json(Err, "A version with no R line"),
  },
}), async (c) => {
  const q = c.req.valid("query");
  const sql = c.get("sql");
  const v = await resolve(sql, q.bioc_version);
  if (!v.bioc_version || !v.r_minor) return c.json({ error: "not found" }, 404);
  // ponytail: every pending row is read and ordered here, then cut to limit: a version has ~1,000
  // compiled packages, a few hundred kB.
  const all = await pendingBinaryChecks(sql, {
    bioc_version: v.bioc_version, r_minor: v.r_minor, arch: normArch(q.arch), distro: CHECK_DISTRO, image: q.image,
  });
  const binaries = depOrder(all).slice(0, Number(q.limit)).map((b) => ({
    package: b.package, version: b.version, sha256: b.sha256, repo: b.repo,
    path: `/packages/${v.bioc_version}/${b.repo}/${linuxDir(CHECK_DISTRO, q.arch, v.r_minor!)}/${b.filename}`,
  }));
  return c.json({ bioc_version: v.bioc_version, r_minor: v.r_minor, arch: q.arch, image: q.image, binaries }, 200);
});

// ---------- rendered documents (#353) ----------

reads(createRoute({
  method: "get", path: "/api/v1/rendered/pending",
  summary: "Source packages whose manual, citation and NEWS a renderer has still to make",
  description: "For the workflow that renders them. The current sources of devel and then of the release, or of one version, whose documents this version of the renderer, or a newer one, has not all tried.",
  request: { query: z.object({
    renderer: z.string().regex(/^[1-9]\d{0,5}$/).optional().openapi({ description: "A version of the renderer; the registry's own by default", example: "1" }),
    bioc_version: VERSION.optional(),
    limit: z.string().regex(/^\d{1,3}$/).default("100").refine((v) => Number(v) >= 1 && Number(v) <= 500, "limit must be 1..500")
      .openapi({ description: "1..500", example: "100" }),
  }) },
  responses: {
    200: json(z.object({ renderer: z.number(), sources: z.array(z.object({
      package: z.string(), version: z.string(), bioc_version: z.string(), repo: z.string(), sha256: z.string(), size_bytes: z.number(),
      path: z.string().openapi({ description: "Where to download it, relative to this Worker", example: "/packages/3.25/bioc/src/contrib/limma_4.1.3.tar.gz" }),
    })) }), "At most limit sources, each once"),
    400: json(Err, "A malformed parameter"),
    404: json(Err, "A role no version holds"),
  },
}), async (c) => {
  const q = c.req.valid("query"), sql = c.get("sql"), renderer = Number(q.renderer ?? RENDERER);
  const v = q.bioc_version === undefined ? undefined : await resolve(sql, q.bioc_version);
  if (v && !v.bioc_version) return c.json({ error: "not found" }, 404);
  const sources = (await pendingSources(sql, { renderer, bioc_version: v?.bioc_version, limit: Number(q.limit) }))
    .map((s) => ({ ...s, path: `/packages/${s.bioc_version}/${s.repo}/src/contrib/${s.package}_${s.version}.tar.gz` }));
  return c.json({ renderer, sources }, 200);
});

// ---------- captured build output ----------

// What capture.ts copied from GitHub and builders pushed (push.ts), from BUCKET only. A job id is unique
// across GitHub, so the path names the job alone; the bucket keeps captures under the universe that saw the
// job, or the builder that pushed it, and each is tried. A capture is written once and never changes. Its
// text is a package's to choose, so a browser must take it as the type it is sent with.
const CAPTURED_UNDER = [...UNIVERSES, ...BUILDERS.map((b) => b.id)];
const CAPTURES = [
  { path: "logs", ext: "txt", type: "text/plain; charset=utf-8", what: "The GitHub Actions log of one build job" },
  { path: "checks", ext: "json", type: "application/json", what: "One job's check output, keyed by file name" },
  { path: "builds", ext: "json", type: "application/json", what: "One job's build environment: {image, repos, deps}" },
] as const;
const JOB = z.string().regex(/^\d{1,15}$/).openapi({ description: "A GitHub Actions job id", example: "142412622371" });
// The first is a route's address; the one without /raw is from before it, and stays (#346).
for (const base of ["/raw", ""]) for (const k of CAPTURES)
  app.openapi(createRoute({
    method: "get", path: `${base}/${k.path}/{job}`, summary: base ? k.what : `${k.what}: the same as /raw/${k.path}/{job}`,
    request: { params: z.object({ job: JOB }) },
    responses: {
      200: { content: { [k.type]: { schema: k.ext === "txt" ? z.string() : Doc } }, description: k.what },
      404: json(Err, "Not captured"),
    },
  }), async (c) => {
    const { job } = c.req.valid("param");
    for (const u of CAPTURED_UNDER) {
      const obj = await c.env.BUCKET.get(`${k.path}/${u}/${job}.${k.ext}`);
      // logs/ and checks/ are gzipped since #182, and sent so to a client that takes gzip.
      if (obj) return captureResponse(obj, c.req.header("accept-encoding"), {
        "content-type": k.type, "cache-control": "public, max-age=31536000, immutable",
        "x-content-type-options": "nosniff",
      }) as never;
    }
    return c.json({ error: "not found" }, 404);
  });

// ---------- observations ----------

const SNAPSHOT = Object.fromEntries(["application/gzip", "application/json"].map((t) => [t, { schema: z.string().openapi({ format: "binary" }) }]));
app.openapi(createRoute({
  method: "get", path: "/raw/obs/{universe}/{day}/{file}",
  summary: "One archived r-universe snapshot, as stored: gzipped when the name ends in .gz, else JSON",
  description: "Take the address from /v1/observations. No Content-Encoding is set for a .gz file: what arrives is a gzip file, also in a browser.",
  request: { params: z.object({
    universe: z.enum(UNIVERSES),
    day: z.string().regex(/^dt=\d{4}-\d\d-\d\d$/).openapi({ example: "dt=2026-12-24" }),
    file: z.string().regex(/^[\w:.-]+\.json(\.gz)?$/).openapi({ example: "2026-12-24T01:45:41.714Z-0123456789ab.json.gz" }),
  }), headers: z.object({
    range: z.string().optional().openapi({ description: "One byte range. Anything else is ignored, and the snapshot sent whole.", example: "bytes=0-1023" }),
  }) },
  responses: {
    200: { content: SNAPSHOT, description: "The whole snapshot" },
    206: { content: SNAPSHOT, description: "The byte range asked for, named in Content-Range" },
    404: json(Err, "Not a snapshot that /v1/observations lists"),
    416: { description: "The range starts past the end; Content-Range has the size. No body" },
  },
}), async (c) => {
  const { universe, day, file } = c.req.valid("param"), key = `obs/${universe}/${day}/${file}`;
  if (!await retry(c, (sql) => isObservation(sql, universe, key))) return c.json({ error: "not found" }, 404);
  const res = await serveBytes(c.req.header("range"), c.env.BUCKET, key, {
    // By name: the stored type of a .gz object is that of what is in it.
    "content-type": file.endsWith(".gz") ? "application/gzip" : "application/json",
    // The bytes never change, but the address is retired when poll() moves the row to a new key.
    "cache-control": "no-store", "x-content-type-options": "nosniff",
  });
  return (res.status === 404 ? c.json({ error: "not found" }, 404) : res) as never;
});

reads(createRoute({
  method: "get", path: "/v1/observations",
  summary: "The archived r-universe snapshots, oldest first, each with where it is served",
  description: "A snapshot is archived when a universe's package records changed. One identical to an earlier one replaces it here, under its new time and address. "
    + "since filters by time and is not a change feed: a snapshot can be listed after a newer one, and a reader already past its time never gets it. "
    + "To keep up, ask again from well before the newest one you have, and leave out each url you have seen.",
  request: { query: z.object({
    universe: z.enum(UNIVERSES).optional().openapi({ description: "Only this r-universe universe's" }),
    since: z.union([z.iso.date(), z.iso.datetime()]).default("1970-01-01")
      .openapi({ description: "Only those after this time (UTC, a date or a timestamp ending in Z)", example: "2026-12-01" }),
    limit: z.string().regex(/^\d{1,4}$/).default("100").refine((v) => Number(v) >= 1 && Number(v) <= 1000, "limit must be 1..1000")
      .openapi({ description: "1..1000", example: "100" }),
  }) },
  responses: {
    200: json(z.object({
      observations: z.array(z.object({
        universe: z.string(), obs_ts: z.string().openapi({ format: "date-time" }),
        digest: z.string().openapi({ description: "sha256 of the snapshot's JSON, uncompressed" }),
        url: z.string().openapi({ format: "uri", description: "The snapshot; gzipped when it ends in .gz" }),
      })),
      next: z.string().nullable().openapi({ format: "date-time", description: "Pass as since for the next page; null when this page was not full" }),
    }), "At most limit snapshots, and any others of the last one's time"),
    400: json(Err, "A malformed parameter"),
  },
}), async (c) => {
  const q = c.req.valid("query"), limit = Number(q.limit);
  // Nothing is from before 1970, and PostgreSQL has no year 0.
  const since = new Date(Math.max(0, Date.parse(q.since)));
  const observations = (await observationsSince(c.get("sql"), { universe: q.universe, since, limit }))
    .map((o) => ({ ...o, obs_ts: o.obs_ts.toISOString() }));
  return c.json({ observations, next: observations.length < limit ? null : observations.at(-1)!.obs_ts }, 200);
});

// ---------- bulk data ----------

// TRANSITIONAL (#343): the current registry's package history, in r-universe's record shape,
// rebuilt daily from obs/ by scripts/package_changes.py. The build history product (#347) replaces it.
// ponytail: the file is replaced whole, so a ranged reader spanning a rewrite can mix two
// versions; readers that care pin the ETag with If-Match (not honored yet; add it if one does).
const HISTORY = "history/package_changes.parquet";
app.openapi(createRoute({
  method: "get", path: `/data/${HISTORY}`,
  summary: "Every change to a package's r-universe record, both universes, one Parquet file (transitional)",
  responses: {
    200: { content: { "application/vnd.apache.parquet": { schema: z.string().openapi({ format: "binary" }) } }, description: "The file, whole or by byte range" },
    404: json(Err, "Not built yet"),
  },
}), (c) => serveBytes(c.req.header("range"), c.env.BUCKET, HISTORY, {
  "content-type": "application/vnd.apache.parquet", "cache-control": "public, max-age=300",
}) as never);

// The catalog (#345): each producer writes its product's entry beside its file, and this only puts them together.
// A new product is a line here; the bucket is never listed.
const ENTRIES = ["history/package_changes.resource.json"];
const DataPackage = z.object({
  $schema: z.string(), name: z.string(), title: z.string(), description: z.string(), homepage: z.string(),
  resources: z.array(z.object({
    name: z.string(), title: z.string(), description: z.string(),
    path: z.string().openapi({ format: "uri", description: "The file's address" }),
    format: z.string(), mediatype: z.string(),
    grain: z.string().openapi({ description: "What one row is" }),
    refresh: z.string(), last_updated: TS.openapi({ description: "When the file was last written" }),
    bytes: z.number(), hash: z.string().openapi({ description: "sha256:<hex> of the file" }),
    stability: z.string().openapi({ description: "transitional: will be replaced by another product" }),
    schema_version: z.number().openapi({ description: "Raised when a column is renamed, removed, or changes its type or meaning" }),
    schema: z.object({ fields: z.array(z.object({ name: z.string(), type: z.string(), description: z.string() })) })
      .openapi({ description: "The columns, as a Table Schema" }),
  }).passthrough()),
}).openapi("DataPackage");
app.openapi(createRoute({
  method: "get", path: "/data/datapackage.json",
  summary: "The catalog of the files under /data/, a Data Package 2.0 descriptor (datapackage.org)",
  description: "A file is described right after it is written, so for a moment, or until the next run when that failed, an entry can be of the file before.",
  responses: { 200: json(DataPackage, "One resource per data product"), 404: json(Err, "No product is described yet") },
}), async (c) => {
  const entries = await Promise.all(ENTRIES.map(async (key) => (await c.env.BUCKET.get(key))?.json<z.infer<typeof DataPackage>["resources"][number]>()));
  const resources = entries.filter((e) => e !== undefined);
  if (!resources.length) return c.json({ error: "not found" }, 404);   // a package without a resource is not a valid one
  return c.json({
    $schema: "https://datapackage.org/profiles/2.0/datapackage.json",
    name: "bioconductor-registry", title: "Bioconductor package registry",
    description: "Bulk data from the Bioconductor package registry.",
    homepage: `https://${PUBLIC_HOST}/`, resources,
  }, 200, { "cache-control": "public, max-age=300" });
});

reads(createRoute({
  method: "get", path: "/api/v1/jobs/{job}",
  summary: "One build job: its verdict, its branch, the other configs of the same version, the last passing job of its config, and what is captured",
  description: "raw has the addresses of the job's log, check output and build environment. They are always given; one with nothing stored answers 404.",
  request: { params: z.object({ job: JOB }) },
  responses: { 200: json(Doc, "The job"), 404: json(Err, "Never seen") },
}), async (c) => {
  const doc = await jobDoc(c.get("sql"), Number(c.req.valid("param").job));
  if (!doc) return c.json({ error: "not found" }, 404);
  // Recent jobs still gain captures and siblings; five minutes is fresh enough for a page.
  return c.json(doc, 200, { "cache-control": "public, max-age=300" });
});

// ---------- GET /status ----------

// Is the registry healthy, and is the build record keeping up (#265). Public: counts, timestamps and
// fixed error codes only. The cron writes the snapshot to status.json once per tick, so a request
// never queries the database. A contract, documented in README.md ("GET /status"); packages/health
// reads it.
const Status = z.object({
  generated_at: TS.openapi({ description: "when the cron computed this snapshot" }),
  cron: z.array(z.object({
    step: z.string().openapi({ description: "assignments, refresh, versions, poll/{universe}, observe/{universe}, candidates, rewrites, dispatch/{workflow}, capture, builds, unresolvable, retention, store-check or copy" }),
    at: TS, ok: z.boolean(),
    code: z.string().nullable().openapi({ description: "null when ok; else http_<status>, timeout, database, rate_limited, no_token, held or error" }),
    counts: z.record(z.string(), z.number()).openapi({ description: "the step's counts, named per step" }),
  })),
  capture: z.object({
    queue: z.array(z.object({
      kind: z.enum(["log", "check"]), status: z.enum(["pending", "done", "gone"]), count: z.number(),
      last_24h: z.number().openapi({ description: "settled (done_at) in the last 24 hours" }),
    })),
    gone_total: z.number().openapi({ description: "captures that expired upstream uncaptured" }),
    gone_last_7d: z.number().openapi({ description: "of those, settled gone in the last 7 days" }),
    oldest_pending_expires_at: TS.nullable(),
    margin_days: z.number().nullable().openapi({ description: "days until the oldest pending capture expires upstream" }),
  }),
  observations: z.array(z.object({ universe: z.string(), obs_ts: TS, processed_at: TS.nullable() })),
  coverage: z.array(z.object({
    role: z.enum(["release", "devel"]), bioc_version: z.string(),
    publications: z.record(z.string(), z.number()).openapi({ description: "current publications by repository" }),
    blocked: z.number().openapi({ description: "packages whose latest gate decision does not propagate" }),
    blocked_by_rule: z.record(z.string(), z.number()).openapi({ description: "blocked packages by failing rule; one can fail several" }),
  })),
  unresolvable: z.array(z.object({
    bioc_version: z.string(), checked_at: TS,
    by_origin: z.record(z.string(), z.number()).nullable()
      .openapi({ description: "by who built it; an origin not listed has none. null: not known, the version has no external names to check against" }),
  })).openapi({ description: "published packages whose hard dependencies cannot be resolved, per version r-universe builds; GET /api/v1/unresolvable/{bioc_version} names them" }),
  origin_bioconductor: z.array(z.object({
    bioc_version: z.string(), repo: z.string(), publications: z.number(),
  })).openapi({ description: "current publications copied from bioconductor.org (origin bioconductor), per version and repository; none listed is zero" }),
  pointers: z.array(z.object({
    bioc_version: z.string(), repo: z.string(),
    pending: z.number().nullable().openapi({ description: "package-file pointer changes the last rewrite left undone; null when not rewritten since pointers existed" }),
    synced_at: TS.nullable(),
  })).openapi({ description: "every version and repository that has published, with its pointer backfill state" }),
  unresolved_failures: z.array(z.object({ universe: z.string(), count: z.number() })).openapi({
    description: "per universe, failed builds in its newest recorded observation whose Bioconductor version is unknown (log not captured, gone, or not naming the failure's commit and a branch); no checks.json lists them",
  }),
  pushed_builds: z.object({
    assigned: z.number().openapi({ description: "packages, per version, assigned to a builder of ours in place of r-universe" }),
    builds: z.array(z.object({ outcome: z.string().nullable(), count: z.number() }))
      .openapi({ description: "stored builds by outcome (GET /v1/builds/{id}, publication.outcome); null: not decided" }),
  }),
  waiting_copies: z.array(z.object({
    bioc_version: z.string(), builds: z.number(),
    builds_copied: z.number().openapi({ description: "of those, with every file copied" }),
    files: z.number(), files_copied: z.number(),
    files_failing: z.number().openapi({ description: "not copied yet, and the last attempt failed; tried again" }),
    bytes_copied: z.number(),
  })).openapi({ description: "r-universe's builds that the gate holds back, per version, and how much of them is copied here" }),
  rendered: z.array(z.object({
    bioc_version: z.string(), sources: z.number().openapi({ description: "current source packages, those without a captured DESCRIPTION left out" }),
    pending: z.number().openapi({ description: "of those, not yet tried for every document by the renderer; one that was missed is pending again after a day" }),
    documents: z.array(z.object({ doc: z.enum(RENDERED), status: z.enum(["ok", "failed", "none", "missed"]), count: z.number() }))
      .openapi({ description: "the last try of each document. none: the package has no NEWS. missed: it could not be fetched or started" }),
  })).openapi({ description: "manuals, citations and NEWS rendered from the source packages of devel and the release; GET /api/v1/packages/{bioc_version}/{package} has a failure's reason" }),
  retention: z.object({
    due: z.object({ at: TS, due: z.array(z.object({
      class: z.enum(["files", "logs"]), builder: z.string(), objects: z.number(), bytes: z.number(),
      unsized: z.number().openapi({ description: "objects whose size is not recorded, which bytes leaves out" }),
    })) }).nullable().openapi({ description: "what the retention policy would delete, by class and builder. A report: nothing is deleted" }),
    store: z.object({
      started_at: TS, finished_at: TS,
      note: z.string().openapi({ description: "what these numbers are: candidates to verify again, never a list to delete" }),
      listed: z.number(),
      orphans: z.object({ objects: z.number(), bytes: z.number() }).openapi({ description: "stored objects that the database did not know when the comparison ended: candidates, not a list to delete" }),
      missing: z.object({ objects: z.number(), bytes: z.number() }).openapi({ description: "objects that the database has and the bucket does not" }),
    }).nullable().openapi({ description: "the last whole comparison of the stored package files with the database" }),
  }).openapi({ description: "the newest report of each kind; null before the first" }),
}).openapi("Status");

app.openapi(createRoute({
  method: "get", path: "/status",
  summary: "The cron's last run per step, the capture queue, observation lag and coverage, as of the last tick. A minute of cache.",
  responses: { 200: json(Status, "Counts and timestamps"), 503: json(Err, "No snapshot yet: the cron has not run") },
}), async (c) => {
  const obj = await c.env.BUCKET.get("status.json");
  if (!obj) return c.json({ error: "no status yet" }, 503);
  // Streamed as stored: the cron wrote it from this schema's shape.
  return c.body(obj.body, 200, { "content-type": "application/json", "cache-control": "public, max-age=60" }) as never;
});

// The Worker's handlers: the app serves fetch, and the cron drives refresh, poll, observe, capture, builds, the check of published dependencies, the retention reports and copy.
export default Object.assign(app, {
  scheduled: (_e: ScheduledController, env: Env, ctx: ExecutionContext) => ctx.waitUntil(cron(env)),
});
