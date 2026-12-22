// GitHub Actions OIDC tokens (ADR 0021): is this one GitHub's, for this registry, and in date?
// Which repository, workflow and run may do what is the caller's to decide (push.ts).
import { Buffer } from "node:buffer";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

const ISSUER = "https://token.actions.githubusercontent.com";
export const AUDIENCE = "https://registry.bioconductor.org";
const SKEW = 60; // seconds of clock difference allowed

// GitHub writes ids as strings. Canonical, and small enough for a JS number and for Postgres.
const id = (digits: number) => z.string().regex(new RegExp(`^[1-9]\\d{0,${digits - 1}}$`));
const Claims = z.object({
  exp: z.number(), nbf: z.number(), iat: z.number(),
  repository: z.string(), repository_id: id(15), workflow_ref: z.string(), event_name: z.string(),
  run_id: id(15), run_attempt: id(9),
  // Absent for a job outside any environment; the job's own workflow, which a reusable one changes.
  environment: z.string().optional(), job_workflow_ref: z.string().optional(),
}).refine((c) => c.nbf < c.exp && c.iat < c.exp, "exp is not after nbf and iat");
export type Claims = z.infer<typeof Claims>;
export type KeyFor = (kid: string) => Promise<CryptoKey | null>;

const RS256 = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
const MAX_AGE = 3_600_000, MAX_FETCHES = 5;
const SHARED_AGE = 60; // seconds
async function loadKeys(f: typeof fetch): Promise<Map<string, CryptoKey>> {
  // Cloudflare's cache holds the answer, an error too, for SHARED_AGE, so isolates starting up on
  // junk tokens share one fetch per data center.
  const res = await f(`${ISSUER}/.well-known/jwks`, {
    signal: AbortSignal.timeout(10_000), cf: { cacheTtl: SHARED_AGE, cacheEverything: true },
  });
  if (!res.ok) throw new Error(`GitHub JWKS: HTTP ${res.status}`);
  const { keys } = await res.json() as { keys: (JsonWebKey & { kid: string })[] };
  return new Map(await Promise.all(keys.filter((k) => k.kty === "RSA").map(async (k) =>
    [k.kid, await crypto.subtle.importKey("jwk", { kty: "RSA", n: k.n, e: k.e }, RS256, false, ["verify"])] as const)));
}

// GitHub's signing keys, kept an hour and read again for a kid not among them, at most
// MAX_FETCHES times a minute per isolate whatever is sent. null: GitHub has no such key. 503 when
// GitHub's answer is not known, because it failed or because it was not asked, so a builder tries
// again rather than taking its token for a bad one.
// ponytail: requests arriving together may each fetch (a Worker cannot await another request's
// fetch), and a key GitHub published within SHARED_AGE can be called unknown. While GitHub is down,
// keys already read stay good.
export function jwksCache(f: typeof fetch = (...a) => fetch(...a), now: () => number = Date.now): KeyFor {
  let keys = new Map<string, CryptoKey>(), readAt = 0, fetches: number[] = [];
  return async (kid) => {
    const hit = keys.get(kid);
    if (hit && now() - readAt < MAX_AGE) return hit;
    fetches = fetches.filter((t) => now() - t < 60_000);
    let answered = false;
    if (fetches.length < MAX_FETCHES) {
      fetches.push(now());
      try {
        keys = await loadKeys(f);
        readAt = now();
        answered = true;
      } catch (e) {
        console.error(e);
      }
    }
    const key = keys.get(kid);
    if (key) return key;
    if (!answered) throw new HTTPException(503, { message: "GitHub's signing keys cannot be read now; try again" });
    return null;
  };
}
const githubKey = jwksCache();

// GitHub's tokens are about 2,000 characters and its kids 40; nothing longer is looked at.
const TOKEN_MAX = 8192, KID_MAX = 128;
const part = (s: string) => JSON.parse(Buffer.from(s, "base64url").toString()) as Record<string, unknown>;

// The claims of the token in an Authorization header, or a 401. The algorithm is fixed here,
// never taken from the token.
export async function verifyToken(
  authorization: string | undefined, keyFor: KeyFor = githubKey, now: number = Date.now(),
): Promise<Claims> {
  const bad = (why: string) => new HTTPException(401, { message: `token: ${why}` });
  const token = /^Bearer +(\S+)$/i.exec(authorization ?? "")?.[1];
  if (!token) throw new HTTPException(401, { message: "send a GitHub Actions OIDC token as Authorization: Bearer" });
  if (token.length > TOKEN_MAX) throw bad("too long");
  const [h, p, s, ...rest] = token.split(".");
  let head, claims;
  try {
    if (!s || rest.length) throw new Error();
    head = part(h);
    claims = part(p);
    if (!head || !claims) throw new Error();
  } catch {
    throw bad("not a JWT");
  }
  if (head.alg !== "RS256" || typeof head.kid !== "string" || head.kid.length > KID_MAX) throw bad("not signed with RS256 by a named key");
  // Cheap checks first, so most junk never reaches the keys.
  if (claims.iss !== ISSUER) throw bad(`issuer is not ${ISSUER}`);
  if (claims.aud !== AUDIENCE) throw bad(`audience is not ${AUDIENCE}`);
  const parsed = Claims.safeParse(claims);
  if (!parsed.success) throw bad(parsed.error.issues.map((i) => `${i.path.join(".") || "claims"}: ${i.message}`).join("; "));
  const { exp, nbf, iat } = parsed.data, t = now / 1000;
  if (exp <= t - SKEW) throw bad("expired");
  if (nbf > t + SKEW || iat > t + SKEW) throw bad("not valid yet");
  const key = await keyFor(head.kid);
  if (!key) throw bad("signed by an unknown key");
  if (!await crypto.subtle.verify(RS256.name, key, Buffer.from(s, "base64url"), Buffer.from(`${h}.${p}`)))
    throw bad("signature does not match");
  return parsed.data;
}
