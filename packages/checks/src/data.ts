// Build-time reads from the registry, over HTTP only. Each file is fetched once per build.
import { REGISTRY, REPOS, SITE, branchFor, maintainers, onGatingR, sourceVersions } from "./lib.ts";
import type { Checks } from "./lib.ts";

const base = process.env.REGISTRY ?? REGISTRY;
const memo = new Map<string, Promise<unknown>>();
// Null for a 404. Any other error fails the build, so the pages published before it stay up: a
// repository we could not read must not look like one with no packages.
function get<T>(url: string, read: (r: Response) => Promise<T>): Promise<T | null> {
  if (!memo.has(url))
    memo.set(url, fetch(url).then((r) => {
      if (r.status === 404) return null;
      if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
      return read(r);
    }));
  return memo.get(url) as Promise<T | null>;
}

// checks: null when the registry has no checks.json for the repository.
// live: what bioconductor.org's own source PACKAGES lists, by package; null when it has none.
// people: every maintainer of the version, by package, whichever repository lists it.
export type Target = { branch: string; version: string; repo: string; checks: Checks | null; live: Map<string, string> | null; people: Map<string, string> };

// Every repository of the release and devel versions.
export async function targets(): Promise<Target[]> {
  const v = await get<{ release: string; devel: string }>(`${base}/packages/versions.json`, (r) => r.json());
  if (!v) throw new Error("versions.json: HTTP 404");
  const out: Target[] = [];
  for (const version of [v.devel, v.release]) {
    // bioconductor.org's VIEWS has nearly every package; the registry's adds the books and a few more.
    const views = await Promise.all([base, SITE].flatMap((from) => REPOS.map((repo) =>
      get(`${from}/packages/${version}/${repo}/VIEWS`, async (r) => maintainers(await r.text())))));
    const people = new Map(views.flatMap((m) => [...(m ?? [])]));
    for (const repo of REPOS) {
      const [checks, live] = await Promise.all([
        get<Checks>(`${base}/packages/${version}/${repo}/checks.json`, (r) => r.json()),
        get(`${SITE}/packages/${version}/${repo}/src/contrib/PACKAGES`, async (r) => sourceVersions(await r.text()))]);
      if (checks) for (const p of Object.values(checks.packages)) p.jobs = p.jobs.filter((j) => onGatingR(j, checks.gating_r));
      out.push({ branch: branchFor(version, v.devel), version, repo, checks, live, people });
    }
  }
  // publish.sh deletes the pages a build no longer has, so a registry that lost every checks.json must
  // fail the build, not empty the site (#461).
  if (!out.some((t) => t.checks && Object.keys(t.checks.packages).length)) throw new Error("no package checks in any repository");
  return out;
}

export const builtAt = new Date().toISOString();
