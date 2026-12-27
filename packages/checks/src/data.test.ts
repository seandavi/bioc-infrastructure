import assert from "node:assert/strict";
import { test } from "node:test";
import { targets } from "./data.ts";

test("a registry with no checks at all fails the build (#461)", async (t) => {
  t.mock.method(globalThis, "fetch", async (url: string) =>
    String(url).endsWith("versions.json") ? Response.json({ release: "3.24", devel: "3.25" }) : new Response("", { status: 404 }));
  await assert.rejects(targets(), /no package checks/);
});
