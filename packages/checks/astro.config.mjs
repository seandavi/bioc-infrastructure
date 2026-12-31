import { defineConfig } from "astro/config";

// Static pages only; the job page fetches its job from the registry in the browser.
// CHECKS_BASE is the path the pages are served under, and the folder of dist/ they are built
// into, so that a file's address on the bioc-checks Worker is its address on the site. Pages
// link through import.meta.env.BASE_URL.
const base = process.env.CHECKS_BASE ?? "/checks";
export default defineConfig({
  output: "static",
  base,
  outDir: `./dist${base}`,
  trailingSlash: "always",
  build: { format: "directory" },
});
