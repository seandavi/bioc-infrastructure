import postgres from "postgres";
import type { Sql, TransactionSql } from "postgres";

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

// ---------- lost connections (#372) ----------

// Hyperdrive closes a session now and then with a statement in flight. Only the driver's own word for it
// counts: its two codes, and a socket's error, which names no database (R2 and fetch() fail with the same
// words) but has the statement on it that the driver was waiting for.
export function lost(e: unknown): boolean {
  if (!(e instanceof Error)) return false;
  const code = String((e as { code?: unknown }).code ?? "");
  return code === "CONNECTION_CLOSED" || code === "CONNECT_TIMEOUT"
    || ("query" in e && (/^E[A-Z]+$/.test(code) || e.message.startsWith("Network connection lost")));
}

// One line per loss, so that they can be counted (scripts/db-loss.py). `colo` is where the request entered
// Cloudflare, not where the Worker ran.
export function logLoss(step: string, colo: string | null, e: unknown, attempt = 1, elapsed_ms = 0, gave_up = true): void {
  console.warn(JSON.stringify({ event: "db_lost", step, attempt, colo, elapsed_ms, gave_up,
    error: (e as { code?: string }).code ?? (e as Error).message })); // the driver's message names the host
}

// The end of a client that lost a connection: what is still running on it fails from here on. postgres.js 3
// would wait out any timeout for the lost one (porsager/postgres#1097). The quarter of a second is for its
// other socket, which the driver never closes when it is told to while still opening it.
export const drop = (sql: Sql): Promise<void> => sql.end({ timeout: 0.25 });

// Retried in vain, and logged.
export class Unavailable extends Error {}

const TRIES = 3;

// run(), on a new client each time, at most twice more when its connection is lost. A lost statement may
// have been applied, so this is only for what may be done twice: reads, and the two push routes (push.ts
// says why). open() makes a client of at most `sockets`: a retry's has one, so that even with one that drop()
// could not close there are never more than DB_SOCKETS.
// ponytail: a session closed before it is ready is none of this: postgres.js 3 opens another by itself, at
// once and without end, for as long as the caller waits. No option of the driver bounds that.
export async function retry<T>(step: string, colo: string | null, open: (sockets: number) => Sql, run: (sql: Sql) => PromiseLike<T>): Promise<T> {
  const start = Date.now();
  for (let attempt = 1; ; attempt++) {
    const sql = open(attempt === 1 ? DB_SOCKETS : 1);
    try {
      return await run(sql);
    } catch (e) {
      if (!lost(e)) throw e;
      logLoss(step, colo, e, attempt, Date.now() - start, attempt === TRIES);
      await drop(sql);
      if (attempt === TRIES) throw new Unavailable(`database unavailable: ${(e as Error).message}`, { cause: e });
      await new Promise((r) => setTimeout(r, 100 * 5 ** (attempt - 1) * (0.5 + Math.random())));
    }
  }
}

// retry() for a read that has no client yet, and closes its own.
export async function read<T>(env: Pick<Env, "HYPERDRIVE">, step: string, colo: string | null, run: (sql: Sql) => PromiseLike<T>): Promise<T> {
  let sql: Sql | undefined;
  try {
    return await retry(step, colo, (sockets) => (sql = connect(env, sockets)), run);
  } finally {
    await sql?.end({ timeout: 5 });
  }
}

// One client per request: Workers cannot share a socket between requests, and Hyperdrive
// does the pooling. fetch_types saves a round trip per connection; no query here needs it.
export function connect(env: Pick<Env, "HYPERDRIVE">, sockets = DB_SOCKETS): Sql {
  const sql = postgres(env.HYPERDRIVE.connectionString, { max: sockets, fetch_types: false, connect_timeout: 5, onnotice() {} });
  // A transaction whose connection is lost ends there: postgres.js 3 would write a rollback to the closed
  // socket, an uncaught error. The server rolls back by itself.
  const begin = sql.begin as (fn: (tx: TransactionSql) => unknown) => Promise<unknown>;
  return Object.assign(sql, { begin: (fn: (tx: TransactionSql) => unknown) => new Promise((resolve, reject) => {
    begin(async (tx) => {
      try {
        return await fn(tx);
      } catch (e) {
        if (!lost(e)) throw e;
        reject(e);
        return new Promise(() => {});
      }
    }).then(resolve, reject);
  }) }) as Sql;
}
