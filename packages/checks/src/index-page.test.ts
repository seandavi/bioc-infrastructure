import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import * as lib from "./lib.ts";

const page = readFileSync(new URL("./pages/index.astro", import.meta.url), "utf8");

// The page's own script, run against the few parts of a browser it uses. fetch is the test's.
function open(fetch: () => Promise<unknown>) {
  const element = () => ({ value: "", textContent: "", on: {} as Record<string, () => void>,
    addEventListener(type: string, f: () => void) { this.on[type] = f; }, replaceChildren() {} });
  const elements: Record<string, ReturnType<typeof element>> = { q: element(), count: element(), results: element(), find: element() };
  const script = stripTypeScriptTypes(page.match(/<script>([^]*)<\/script>/)![1])
    .replace(/^\s*import .*$/gm, "").replaceAll("import.meta.env.BASE_URL", '"/"');
  new Function("document", "location", "history", "fetch", ...Object.keys(lib), script)(
    { getElementById: (id: string) => elements[id] }, { search: "", pathname: "/", hash: "" }, { replaceState() {} }, fetch, ...Object.values(lib));
  return { count: elements.count, type(text: string) { elements.q.value = text; elements.q.on.input(); } };
}
const settled = () => new Promise((r) => setImmediate(r));

test("a package list that fails to load is reported, but not once the search was cleared", async () => {
  let answer!: (r: unknown) => void;
  const { count, type } = open(() => new Promise((r) => { answer = r; }));
  type("a4");
  assert.match(count.textContent, /^Loading/);
  type("");
  answer({ ok: false, status: 503 });
  await settled();
  assert.equal(count.textContent, "");
  type("a4");
  answer({ ok: false, status: 503 });
  await settled();
  assert.match(count.textContent, /could not be loaded/);
});

// Only the rule: what it does to the width needs a browser, which CI does not run.
test("the status message, which repeats the search text, wraps a long word", () => {
  assert.match(page, /#count \{[^}]*overflow-wrap: anywhere/);
});
