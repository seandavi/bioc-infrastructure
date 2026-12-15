import { defineConfig } from "astro/config";

// Static pages only; the job page fetches its job from the registry in the browser.
// CHECKS_BASE is the path the pages are served under: "/" on the bioc-checks Worker,
// "/checks" in the site bucket (publish.sh). Pages link through import.meta.env.BASE_URL.
export default defineConfig({
  output: "static",
  base: process.env.CHECKS_BASE ?? "/",
  trailingSlash: "always",
  build: { format: "directory" },
});
