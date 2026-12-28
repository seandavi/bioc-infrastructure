/**
 * A package's documents for the versions the registry publishes (dev only,
 * `SiteConfig.registry`): vignettes, NEWS, README, INSTALL and LICENSE, the
 * reference manual and the citation, at the paths bioconductor.org has them.
 * registry-next keeps the documents of every source tarball it publishes under
 * `docs/{sha256 of the tarball}/`, and those rendered from it under
 * `rendered/{the same}/` (seandavi/bioc-infrastructure#353). Contract:
 * https://github.com/seandavi/bioc-infrastructure/blob/main/notes/ops/bucket-keys.md#package-documents
 */
import { listSource } from "./filestore.ts";
import { contentType, isArchived } from "./keys.ts";
import type { RegistryVersions } from "./registry.ts";

export interface DocsTarget {
  /** Below /packages/, at the numbered version: "3.24/bioc". */
  repo: string;
  pkg: string;
  /** The rendered document that answers, before any file of the tarball. */
  rendered?: string;
  /** Paths in the tarball that can answer, best first. */
  files: string[];
  /** Shown as text whatever the file is: NEWS.md at .../NEWS. */
  text: boolean;
}

const DOC_PATH =
  /^\/packages\/([^/]+)\/(bioc|data\/annotation|data\/experiment|workflows|books)\/(vignettes|news|readmes|install|licenses|manuals|citations)\/([A-Za-z][A-Za-z0-9.]*)\/(.+)$/;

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
  const at = { repo: `${v}/${repo}`, pkg };
  if (kind === "vignettes") {
    return rest.startsWith("inst/doc/") ? { ...at, files: [rest], text: false } : null;
  }
  if (kind === "manuals") return rest === `man/${pkg}.pdf` ? { ...at, rendered: "manual.pdf", files: [], text: false } : null;
  if (kind === "citations") return rest === "citation.html" ? { ...at, rendered: "citation.html", files: [], text: false } : null;
  const files = Object.hasOwn(TEXTS, `${kind}/${rest}`) ? TEXTS[`${kind}/${rest}`] : null;
  // As bioconductor.org has it: plain text, whatever the package wrote it in.
  return files && { ...at, ...(kind === "news" && { rendered: "NEWS" }), files, text: true };
}

/** The bucket keys that can answer a target, best first; none when the package has no source there. */
export async function docsKeys(bucket: R2Bucket, t: DocsTarget): Promise<string[]> {
  const sha256 = await listSource(bucket, t.repo, t.pkg);
  if (!sha256) return [];
  return [...(t.rendered ? [`rendered/${sha256}/${t.rendered}`] : []), ...t.files.map((f) => `docs/${sha256}/${f}`)];
}

/**
 * What else to send with a rendered document. Its text is the package's. A
 * citation is cleaned before it is stored, down to R's own markup, since a
 * package page includes it; should that ever let something through, a browser
 * that opens the citation itself still runs nothing of it and keeps it apart
 * from this origin. (Not for the PDF: Chrome shows none in a sandbox.)
 */
export function renderedHeaders(key: string): Record<string, string> {
  if (!key.startsWith("rendered/")) return {};
  return {
    "x-content-type-options": "nosniff",
    ...(key.endsWith(".html") && { "content-security-policy": "default-src 'none'; sandbox" }),
  };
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
