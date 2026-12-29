// Build-time reads from the registry, over HTTP only. Each file is fetched once per build.
import { REGISTRY, REPOS, SITE, branchFor, maintainerText, maintainers, onGatingR, sourceVersions } from "./lib.ts";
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

// The maintainers in the registry's newest snapshot of a universe, by package.
async function observedMaintainers(universe: string): Promise<[string, string][]> {
  // The list is oldest first, a page at a time. ponytail: a universe unchanged for 30 days fails the build.
  let since: string | null = new Date(Date.now() - 30 * 86400000).toISOString(), url: string | undefined;
  while (since) {
    const page: { observations: { url: string }[]; next: string | null } | null =
      await get(`${base}/v1/observations?universe=${universe}&limit=1000&since=${since}`, (r) => r.json());
    url = page?.observations.at(-1)?.url ?? url;
    since = page?.next ?? null;
  }
  const records = url && await get<{ Package: string; Maintainer?: string }[]>(url, (r) =>
    new Response(url!.endsWith(".gz") ? r.body!.pipeThrough(new DecompressionStream("gzip")) : r.body).json());
  if (!records) throw new Error(`${universe}: no snapshot in the registry`);
  return records.flatMap((r) => r.Maintainer ? [[r.Package, maintainerText(r.Maintainer)] as [string, string]] : []);
}

// Every repository of the release and devel versions.
export async function targets(): Promise<Target[]> {
  const v = await get<{ release: string; devel: string; versions?: Record<string, { universe: string | null }> }>(`${base}/packages/versions.json`, (r) => r.json());
  if (!v) throw new Error("versions.json: HTTP 404");
  const out: Target[] = [];
  for (const version of [v.devel, v.release]) {
    // The registry's VIEWS has what it has published; its r-universe snapshot has what was only built, or failed to.
    const views = await Promise.all(REPOS.map((repo) =>
      get(`${base}/packages/${version}/${repo}/VIEWS`, async (r) => maintainers(await r.text()))));
    const universe = v.versions?.[version]?.universe;
    const people = new Map([...views.flatMap((m) => [...(m ?? [])]), ...(universe ? await observedMaintainers(universe) : [])]);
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
