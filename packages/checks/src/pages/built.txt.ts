// When these pages were built. The header of every page reads it (layouts/Base.astro).
export const GET = () => new Response(`${new Date().toISOString().slice(0, 19).replace("T", " ")} UTC\n`);
