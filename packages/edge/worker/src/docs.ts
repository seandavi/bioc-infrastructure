/**
 * A package's documents for the versions the registry publishes (dev only,
 * `SiteConfig.registry`): vignettes, NEWS, README, INSTALL and LICENSE, at the
 * paths bioconductor.org has them. registry-next keeps the documents of every
 * source tarball it publishes under `docs/{sha256 of the tarball}/`. Contract:
 * https://seandavi.github.io/bioc-infrastructure/bucket-keys.html#package-documents
 *
 * Not here, because they have to be rendered from the package
 * (seandavi/bioc-infrastructure#353): reference manuals, citation pages, and
 * the NEWS of a package that only has a NEWS.Rd.
 */
import { listSource } from "./filestore.ts";
import { contentType, isArchived } from "./keys.ts";
import type { RegistryVersions } from "./registry.ts";

export interface DocsTarget {
  /** Below /packages/, at the numbered version: "3.24/bioc". */
  repo: string;
  pkg: string;
  /** Paths in the tarball that can answer, best first. */
  files: string[];
  /** Shown as text whatever the file is: NEWS.md at .../NEWS. */
  text: boolean;
}

const DOC_PATH =
  /^\/packages\/([^/]+)\/(bioc|data\/annotation|data\/experiment|workflows|books)\/(vignettes|news|readmes|install|licenses)\/([A-Za-z][A-Za-z0-9.]*)\/(.+)$/;

// The one name each directory has on bioconductor.org, and the files it can be.
// NEWS.md before NEWS, as R's own news() looks.
const TEXTS: Record<string, string[]> = {
  "news/NEWS": ["NEWS.md", "inst/NEWS.md", "NEWS", "inst/NEWS"],
  "readmes/README": ["README", "README.md", "README.org"],
  "install/INSTALL": ["INSTALL", "INSTALL.md"],
  "licenses/LICENSE": ["LICENSE", "LICENSE.md", "LICENCE"],
  "licenses/LICENCE": ["LICENCE", "LICENSE", "LICENSE.md"],
};

/** The document a request path names, or null when it is not one, or not of a version the registry publishes. */
export function docsTarget(path: string, vs: RegistryVersions): DocsTarget | null {
  const m = DOC_PATH.exec(path);
  if (!m) return null;
  const [, asked, repo, kind, pkg, rest] = m;
  if (rest.split("/").some((s) => !s || s === "." || s === "..")) return null;
  const v = asked === "release" || asked === "devel" ? vs[asked] : asked;
  if (!v || !Object.hasOwn(vs.versions, v) || isArchived(`packages/${v}/`)) return null;
  if (kind === "vignettes") {
    return rest.startsWith("inst/doc/") ? { repo: `${v}/${repo}`, pkg, files: [rest], text: false } : null;
  }
  const files = Object.hasOwn(TEXTS, `${kind}/${rest}`) ? TEXTS[`${kind}/${rest}`] : null;
  return files && { repo: `${v}/${repo}`, pkg, files, text: true };
}

/** The bucket keys that can answer a target, best first; none when the package has no source there. */
export async function docsKeys(bucket: R2Bucket, t: DocsTarget): Promise<string[]> {
  const sha256 = await listSource(bucket, t.repo, t.pkg);
  return sha256 ? t.files.map((f) => `docs/${sha256}/${f}`) : [];
}

/**
 * The type to send for a vignette file. The registry names the types of
 * documents only and stores the rest as octet-stream, but browsers refuse a
 * stylesheet or an SVG image under that type.
 */
export function docType(path: string, stored: string | null): string {
  const web = /\.(css|js|json|svg|png|jpe?g|gif|woff2)$/i.test(path);
  return stored && !(web && stored === "application/octet-stream") ? stored : contentType(path);
}

/**
 * Scripts not to pass on in a vignette's HTML. r-universe adds article.js to
 * the vignettes it builds, which starts its analytics (#355). polyfill.io,
 * which older Quarto output loads, was sold and served malware in 2024;
 * browsers no longer need it.
 */
export function unwantedScript(src: string): boolean {
  let host: string;
  try {
    host = new URL(src, "https://bioconductor.org").hostname;
  } catch {
    return false; // no browser loads it either
  }
  return ["r-universe.dev", "plausible.io", "polyfill.io"].some((d) => host === d || host.endsWith(`.${d}`));
}
