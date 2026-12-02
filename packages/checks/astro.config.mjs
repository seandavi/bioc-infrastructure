import { defineConfig } from "astro/config";

// Static pages only; the job page fetches its job from the registry in the browser.
export default defineConfig({ output: "static", trailingSlash: "always", build: { format: "directory" } });
