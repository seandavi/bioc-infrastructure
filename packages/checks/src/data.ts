// Build-time reads from the registry, over HTTP only. Each file is fetched once per build.
import { REGISTRY, REPOS, branchFor, onGatingR } from "./lib.ts";
import type { Checks } from "./lib.ts";

const base = process.env.REGISTRY ?? REGISTRY;
const memo = new Map<string, Promise<unknown>>();
function get<T>(path: string): Promise<T> {
  if (!memo.has(path))
    memo.set(path, fetch(base + path).then((r) => {
      if (!r.ok) throw new Error(`${path}: HTTP ${r.status}`);
      return r.json();
    }));
  return memo.get(path) as Promise<T>;
}

export type Target = { branch: string; version: string; repo: string; checks: Checks };

// Every repository of the release and devel versions. A repository with no checks.json yet is
// left out rather than failing the build.
export async function targets(): Promise<Target[]> {
  const v = await get<{ release: string; devel: string }>("/packages/versions.json");
  const out: Target[] = [];
  for (const version of [v.devel, v.release])
    for (const repo of REPOS) {
      const checks = await get<Checks>(`/packages/${version}/${repo}/checks.json`).catch(() => null);
      if (!checks) continue;
      for (const p of Object.values(checks.packages)) p.jobs = p.jobs.filter((j) => onGatingR(j, checks.gating_r));
      out.push({ branch: branchFor(version, v.devel), version, repo, checks });
    }
  return out;
}

export const builtAt = new Date().toISOString();
