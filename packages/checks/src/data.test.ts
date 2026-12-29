import assert from "node:assert/strict";
import { test } from "node:test";
import { targets } from "./data.ts";

test("a registry with no checks at all fails the build (#461)", async (t) => {
  t.mock.method(globalThis, "fetch", async (url: string) =>
    String(url).endsWith("versions.json") ? Response.json({ release: "3.24", devel: "3.25" }) : new Response("", { status: 404 }));
  await assert.rejects(targets(), /no package checks/);
});

test("maintainers come from the registry only: its newest snapshot, then its VIEWS", async (t) => {
  const asked: string[] = [];
  const gz = async (v: unknown) => new Response(new Response(JSON.stringify(v)).body!.pipeThrough(new CompressionStream("gzip")));
  t.mock.method(globalThis, "fetch", async (url: string) => {
    asked.push(url);
    if (url.endsWith("versions.json")) return Response.json({ release: "3.24", devel: "3.25", versions: { "3.25": { universe: "bioc" } } });
    if (url.endsWith("3.25/bioc/checks.json")) return Response.json({ gating_r: "4.7", packages: { a: { jobs: [] } } });
    if (url.endsWith("3.25/bioc/VIEWS")) return new Response("Package: a\nMaintainer: Old <old@x.org>\n\nPackage: b\nMaintainer: Bo <bo@x.org>\n");
    if (url.includes("/v1/observations") && url.endsWith("since=p2")) return Response.json({ observations: [{ url: "https://r/new.json.gz" }], next: null });
    if (url.includes("/v1/observations")) return Response.json({ observations: [{ url: "https://r/old.json" }], next: "p2" });
    if (url === "https://r/new.json.gz") return gz([{ Package: "a", Maintainer: "Ann <ann@x.org>" }]);
    return new Response("", { status: 404 });
  });
  const fresh = "./data.ts?fresh";   // its own copy: data.ts keeps what it fetched
  const { targets } = await import(fresh);
  const devel = (await targets()).find((x: { version: string }) => x.version === "3.25");
  assert.deepEqual(Object.fromEntries(devel.people), { a: "Ann <ann at x.org>", b: "Bo <bo at x.org>" });
  assert.ok(!asked.some((u) => u.startsWith("https://bioconductor.org") && !u.endsWith("/PACKAGES")));
});
