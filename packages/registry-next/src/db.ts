import postgres from "postgres";
import type { Sql, TransactionSql } from "postgres";
import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { routePath } from "hono/route";

// Bindings.
export type Env = {
  HYPERDRIVE: { connectionString: string };
  BUCKET: R2Bucket;
  MAINT_KEY?: string;
  // Read-only GitHub token for job logs and check artifacts (capture.ts). Optional: without it
  // nothing is captured.
  GITHUB_TOKEN?: string;
  // Fine-grained token with Actions write on seandavi/bioc-infrastructure only, to dispatch its
  // workflows (dispatch.ts). Optional: without it nothing is dispatched.
  GITHUB_DISPATCH_TOKEN?: string;
};

// A Worker request may hold six connections open at once, and database sockets, R2 reads and R2
// writes all count. A copy holds its read open while it waits to open its write, so when idle
// sockets and reads in progress fill all six, no write can start and the request never ends.
// Two sockets plus the copies run at once (COPIES in observe.ts) must stay under six, which
// leaves one write its slot; a test holds the sum there.
export const DB_SOCKETS = 2;

// One client per request: Workers cannot share a socket between requests, and Hyperdrive
// does the pooling. fetch_types saves a round trip per connection; no query here needs it.
export const connect = (env: Pick<Env, "HYPERDRIVE">): Sql =>
  postgres(env.HYPERDRIVE.connectionString, { max: DB_SOCKETS, fetch_types: false, onnotice() {} });

// Closes a request's client after the response.
export async function closeLater(c: Context, sql: Sql): Promise<void> {
  const done = sql.end({ timeout: 5 });
  try {
    c.executionCtx.waitUntil(done);
  } catch {
    await done; // no ExecutionContext under app.request() in tests
  }
}

// ---------- lost connections (#372) ----------

// Only the driver's own word for it: its two codes, or a socket's error with the statement on it that the
// driver was waiting for. R2 and fetch() fail with the same words, without one.
export function lost(e: unknown): boolean {
  if (!(e instanceof Error)) return false;
  const code = String((e as { code?: unknown }).code ?? "");
  return code === "CONNECTION_CLOSED" || code === "CONNECT_TIMEOUT"
    || ("query" in e && (/^E[A-Z]+$/.test(code) || e.message.startsWith("Network connection lost")));
}

// The client of one try: one socket, and a begin() that postgres.js 3 gets wrong in two ways when the connection
// is lost. It writes a rollback to the closed socket, an uncaught error (the server rolls back by itself); and
// when the rollback of a failed statement is what is lost, it reports that and not the statement's error.
function connectOnce(env: Pick<Env, "HYPERDRIVE">): Sql {
  const sql = postgres(env.HYPERDRIVE.connectionString, { max: 1, fetch_types: false, connect_timeout: 5, onnotice() {} });
  const begin = sql.begin as (fn: (tx: TransactionSql) => unknown) => Promise<unknown>;
  return Object.assign(sql, { begin: (fn: (tx: TransactionSql) => unknown) => new Promise((resolve, reject) => {
    let failed: { e: unknown } | undefined;
    begin(async (tx) => {
      try {
        return await fn(tx);
      } catch (e) {
        if (lost(e)) return reject(e), new Promise(() => {}); // never settles, so nothing is written
        failed = { e };
        throw e;
      }
    }).then(resolve, (e) => reject(failed && lost(e) ? failed.e : e));
  }) }) as Sql;
}

const TRIES = 3;

// run(), and at most twice more when its connection is lost, each time on a client of its own; then a 503. A lost
// statement may have been applied, so this is only for what may be done twice: reads, and a push (push.ts says why).
// run() must send one statement at a time. Then the lost socket is the only one there was, and nothing waits
// for which the driver would open another, so the client is over before the next one starts. (With a second
// statement waiting, the driver reconnects for it, and end() does not stop that.)
// ponytail: a session closed before it is ready is reopened by postgres.js 3 itself, without end, as ever.
export async function retry<T>(c: Context, run: (sql: Sql) => PromiseLike<T>): Promise<T> {
  const start = Date.now();
  for (let attempt = 1; ; attempt++) {
    const sql = connectOnce(c.env);
    try {
      const r = await run(sql);
      await closeLater(c, sql);
      return r;
    } catch (e) {
      if (!lost(e)) {
        await closeLater(c, sql);
        throw e;
      }
      await sql.end({ timeout: 0 }); // no longer: the driver would wait for the lost statement
      const gave_up = attempt === TRIES;
      // Counted by scripts/db-loss.py. `colo` is where the request entered; the driver's message names the host.
      console.warn(JSON.stringify({ event: "db_lost", step: `${c.req.method} ${routePath(c)}`, attempt,
        colo: c.req.raw.cf?.colo ?? null, elapsed_ms: Date.now() - start, gave_up,
        error: (e as { code?: string }).code ?? (e as Error).message }));
      if (gave_up) {
        c.header("retry-after", "5");
        throw new HTTPException(503, { message: "the database cannot be reached now; try again", cause: e });
      }
      await new Promise((r) => setTimeout(r, 100 * 5 ** (attempt - 1) * (0.5 + Math.random())));
    }
  }
}
