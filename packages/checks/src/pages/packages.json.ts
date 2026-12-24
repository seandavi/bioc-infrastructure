// The search index: the name of every package the registry has a record of, by branch and
// repository. The front page reads it on the first search, so it holds names only.
import { targets } from "../data.ts";
import type { PackageIndex } from "../lib.ts";

export async function GET() {
  const index: PackageIndex = (await targets()).flatMap((t) =>
    t.checks ? [{ branch: t.branch, repo: t.repo, packages: Object.keys(t.checks.packages).sort() }] : []);
  return Response.json(index);
}
