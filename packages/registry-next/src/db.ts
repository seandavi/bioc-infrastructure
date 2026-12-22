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

// Hyperdrive closes a session now and then with a statement in flight, sometimes for minutes for some
// callers. What the driver calls that, what Postgres and Hyperdrive say when they are the ones to refuse
// (Hyperdrive's own errors are 58000), and a statement with no answer at all.
const LOST = /^(CONNECTION_(CLOSED|DESTROYED|ENDED)|CONNECT_TIMEOUT|NO_ANSWER|08...|53300|57P0[123]|58000)$/;
export function lost(e: unknown): boolean {
  if (!(e instanceof Error)) return false;
  const code = String((e as { code?: unknown }).code ?? "");
  // A socket's own error names no database, and R2 and fetch() fail with the same words: it is the
  // database's when the driver has noted its query on it.
  return LOST.test(code) || ("query" in e && (/^E[A-Z]+$/.test(code) || e.message.startsWith("Network connection lost")));
}

// Given up on. Not lost() itself, so that a retry() around another does not multiply the tries.
export class Unavailable extends Error {
  code = "CONNECTION_LOST";
  constructor(e: unknown) {
    super(`database unavailable: ${(e as Error).message}`, { cause: e });
  }
}

export type Client = Sql & {
  renew(): void;       // the next statement goes to a new client
  colo: string | null; // where the request entered Cloudflare, for the log
};

// One line per loss, so that they can be counted (scripts/db-loss.py).
export function logLoss(sql: Sql, step: string, e: unknown, attempt = 1, elapsed_ms = 0, gave_up = true): void {
  console.warn(JSON.stringify({ event: "db_lost", step, attempt, colo: (sql as Client).colo ?? null, elapsed_ms, gave_up,
    error: (e as Error).message }));
}

const WAITS = [100, 500, 1500], RETRY_FOR = 5_000, ANSWER_WITHIN = 20_000;

// run(), and again on a new client when its connection is lost: at most three times more, none started
// after five seconds. A statement whose connection is lost may have been applied, so run() must be safe to
// repeat. `limit` is how long a run may take; past it the connection counts as lost.
export async function retry<T>(sql: Sql, step: string, run: () => PromiseLike<T>, limit = ANSWER_WITHIN): Promise<T> {
  const start = Date.now();
  for (let attempt = 1; ; attempt++) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      // postgres.js 3 reconnects without end, connect_timeout or not, when each session is closed before
      // it is ready.
      return limit === Infinity ? await run() : await Promise.race([run(), new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Object.assign(new Error(`no answer in ${limit} ms`), { code: "NO_ANSWER" })), limit);
      })]);
    } catch (e) {
      if (!lost(e)) throw e;
      (sql as Partial<Client>).renew?.();
      const elapsed = Date.now() - start, gave_up = attempt > WAITS.length || elapsed >= RETRY_FOR;
      logLoss(sql, step, e, attempt, elapsed, gave_up);
      if (gave_up) throw new Unavailable(e);
      await new Promise((r) => setTimeout(r, WAITS[attempt - 1]));
    } finally {
      clearTimeout(timer);
    }
  }
}

// One client per request: Workers cannot share a socket between requests, and Hyperdrive
// does the pooling. fetch_types saves a round trip per connection; no query here needs it.
//
// The client opens on first use, and renew() replaces it: after a loss postgres.js 3 can leave a
// connection that takes statements and never sends them, and its end() then waits out its timeout
// (porsager/postgres #1097, #1242, #1358; fixed in 4).
export function connect(env: Pick<Env, "HYPERDRIVE">, colo: string | null = null): Client {
  let cur: Sql | undefined;
  const open = () => cur ??= postgres(env.HYPERDRIVE.connectionString,
    { max: DB_SOCKETS, fetch_types: false, connect_timeout: 5, onnotice() {} });
  const end = async (opts?: { timeout?: number }) => {
    const old = cur;
    cur = undefined;
    await old?.end(opts);
  };
  // Not awaited: what else is in flight on the old client may finish.
  const renew = () => void end({ timeout: 5 }).catch(() => {});
  // As sql.begin(), but a transaction whose connection is lost ends there: postgres.js would send a
  // rollback to the closed socket, an uncaught error. The server rolls back by itself.
  const begin = (fn: (tx: TransactionSql) => unknown) => new Promise((resolve, reject) => {
    const mine = open();
    const fail = (e: unknown) => {
      if (lost(e) && cur === mine) renew();
      reject(e);
    };
    mine.begin(async (tx) => {
      try {
        return await fn(tx);
      } catch (e) {
        if (!lost(e)) throw e;
        fail(e);
        return new Promise(() => {});
      }
    }).then(resolve, fail);
  });
  const own: Record<string | symbol, unknown> = { begin, end, renew, colo };
  return new Proxy(function () {} as unknown as Client, {
    apply: (_target, _this, args) => Reflect.apply(open(), undefined, args),
    get: (_target, p) => (Object.hasOwn(own, p) ? own[p] : Reflect.get(open(), p)),
  });
}
