// GitHub Actions OIDC tokens (ADR 0021): is this one GitHub's, for this registry, and in date?
// Which repository, workflow and run may do what is the caller's to decide (push.ts).
import { Buffer } from "node:buffer";
import { HTTPException } from "hono/http-exception";

const ISSUER = "https://token.actions.githubusercontent.com";
export const AUDIENCE = "https://registry.bioconductor.org";
const SKEW = 60; // seconds of clock difference allowed

export type Claims = {
  repository: string; repository_id: string; workflow_ref: string; event_name: string;
  run_id: string; run_attempt: string;
};
export type KeyFor = (kid: string) => Promise<CryptoKey | null>;

const RS256 = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
async function loadKeys(f: typeof fetch): Promise<Map<string, CryptoKey>> {
  const res = await f(`${ISSUER}/.well-known/jwks`, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`GitHub JWKS: HTTP ${res.status}`);
  const { keys } = await res.json() as { keys: (JsonWebKey & { kid: string })[] };
  return new Map(await Promise.all(keys.filter((k) => k.kty === "RSA").map(async (k) =>
    [k.kid, await crypto.subtle.importKey("jwk", { kty: "RSA", n: k.n, e: k.e }, RS256, false, ["verify"])] as const)));
}

// GitHub's signing keys, kept an hour and read again for a kid not among them, at most
// MAX_FETCHES times a minute whatever is sent. null: GitHub has no such key. 503 when GitHub's
// answer is not known, so a builder tries again rather than taking its token for a bad one.
// ponytail: one cache per isolate, and requests arriving together may each fetch (a Worker
// cannot await another request's fetch). While GitHub is down, keys already read stay good.
const MAX_AGE = 3_600_000, MAX_FETCHES = 5;
export function jwksCache(f: typeof fetch = (...a) => fetch(...a), now: () => number = Date.now): KeyFor {
  let keys = new Map<string, CryptoKey>(), readAt = 0, lastOk = false, fetches: number[] = [];
  return async (kid) => {
    const hit = keys.get(kid);
    if (hit && now() - readAt < MAX_AGE) return hit;
    fetches = fetches.filter((t) => now() - t < 60_000);
    if (fetches.length < MAX_FETCHES) {
      fetches.push(now());
      try {
        keys = await loadKeys(f);
        readAt = now();
        lastOk = true;
      } catch (e) {
        lastOk = false;
        console.error(e);
      }
    }
    const key = keys.get(kid);
    if (key) return key;
    if (!lastOk) throw new HTTPException(503, { message: "GitHub's signing keys cannot be read now; try again" });
    return null;
  };
}
const githubKey = jwksCache();

const part = (s: string) => JSON.parse(Buffer.from(s, "base64url").toString()) as Record<string, unknown>;

// The claims of the token in an Authorization header, or a 401. The algorithm is fixed here,
// never taken from the token.
export async function verifyToken(
  authorization: string | undefined, keyFor: KeyFor = githubKey, now: number = Date.now(),
): Promise<Claims> {
  const bad = (why: string) => new HTTPException(401, { message: `token: ${why}` });
  const token = /^Bearer +(\S+)$/i.exec(authorization ?? "")?.[1];
  if (!token) throw new HTTPException(401, { message: "send a GitHub Actions OIDC token as Authorization: Bearer" });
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
  if (head.alg !== "RS256" || typeof head.kid !== "string") throw bad("not signed with RS256 by a named key");
  // Cheap checks first, so most junk never reaches the keys.
  if (claims.iss !== ISSUER) throw bad(`issuer is not ${ISSUER}`);
  if (claims.aud !== AUDIENCE) throw bad(`audience is not ${AUDIENCE}`);
  const { exp, nbf, iat } = claims, t = now / 1000;
  if (typeof exp !== "number" || typeof nbf !== "number" || typeof iat !== "number") throw bad("no exp, nbf or iat");
  if (exp <= t - SKEW) throw bad("expired");
  if (nbf > t + SKEW || iat > t + SKEW) throw bad("not valid yet");
  const key = await keyFor(head.kid);
  if (!key) throw bad("signed by an unknown key");
  if (!await crypto.subtle.verify(RS256.name, key, Buffer.from(s, "base64url"), Buffer.from(`${h}.${p}`)))
    throw bad("signature does not match");
  return claims as Claims;
}
