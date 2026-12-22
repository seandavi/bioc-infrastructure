// A TCP proxy in front of the test database that loses connections where a test says, as Hyperdrive
// does (#372): the statement whose text matches `at` is not passed on (`before`), or passed on and its
// connection cut at the server's first answer, before it is run when it has parameters (`described`), or
// at its result, once it has been applied (`after`), or where its transaction has been committed (`commit`).
import { connect, createServer } from "node:net";
import type { AddressInfo, Socket } from "node:net";

export type Cut = { at: RegExp; when: "before" | "described" | "after" | "commit" };
export type How = "close" | "reset";

// CommandComplete: C, a length, then the tag.
const COMMITTED = /C\0\0\0.COMMIT/s, RESULT = /C\0\0\0.(SELECT|INSERT|UPDATE|DELETE|BEGIN|COMMIT|ROLLBACK)/s;

export async function cutProxy(url: string) {
  const target = new URL(url), here = new URL(url), sockets = new Set<Socket>();
  // `cuts` are made once each, in order; `always` every time.
  const p = { url: "", cuts: [] as Cut[], always: undefined as Cut | undefined, how: "close" as How, made: 0, sessions: 0, open: 0, peak: 0, close };
  const server = createServer((client) => {
    p.sessions++;
    p.peak = Math.max(p.peak, ++p.open);
    client.on("close", () => { p.open--; });
    const db = connect(Number(target.port), target.hostname);
    const due = () => p.always ?? p.cuts[0];
    let armed: "described" | "after" | "commit" | undefined;
    const cut = () => {
      p.made++;
      if (!p.always) p.cuts.shift();
      armed = undefined;
      if (p.how === "reset") client.resetAndDestroy();
      else client.end();
      db.destroy();
    };
    client.on("data", (d) => {
      const c = due();
      if (c && c.at.test(d.toString("latin1"))) {
        if (c.when === "before") return cut();
        armed = c.when;
      }
      db.write(d);
    });
    db.on("data", (d) => {
      if (armed && (armed === "described" || (armed === "commit" ? COMMITTED : RESULT).test(d.toString("latin1")))) return cut();
      client.write(d);
    });
    for (const [a, b] of [[client, db], [db, client]]) {
      sockets.add(a);
      a.on("error", () => {}).on("close", () => { sockets.delete(a); b.destroy(); });
    }
  });
  async function close() {
    for (const s of sockets) s.destroy();
    await new Promise((r) => server.close(r));
  }
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  here.hostname = "127.0.0.1";
  here.port = String((server.address() as AddressInfo).port);
  p.url = here.href;
  return p;
}

// What the code under test logs about losses, kept quiet.
export function lossLog() {
  const lines: { event: string; step: string; attempt: number; colo: string | null; elapsed_ms: number; gave_up: boolean; error: string }[] = [];
  const real = console.warn;
  console.warn = (s: unknown) => { lines.push(JSON.parse(String(s))); };
  return { lines, restore: () => { console.warn = real; } };
}
