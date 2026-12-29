import { test } from "node:test";
import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { byMaintainer, withParams } from "./lib.ts";

const source = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

test("no page has a control that does nothing without JavaScript", () => {
  const files = globSync("**/*.astro", { cwd: import.meta.dirname });
  assert.ok(files.length > 5);
  for (const file of files) {
    let html = source(file).replace(/^---[^]*?^---$/m, "").replace(/<script>[^]*?<\/script>/g, "");
    // The two search bars, only as long as the page hides them.
    for (const [bar, element] of [["find", /<form class="find"[^]*?<\/form>/], ["filters", /<div class="filters"[^]*?<\/div>/]] as const)
      if (html.includes(`@media (scripting: none) { .${bar} { display: none; } }`)) html = html.replace(element, "");
    assert.doesNotMatch(html, /<(button|input|select|textarea)\b|href="#"/, file);
  }
});

test("the filter script turns the totals into buttons that filter the table", () => {
  const element = (tag: string, dataset: Record<string, string> = {}) => ({ tag, dataset, value: "", textContent: "", hidden: false, open: true,
    childNodes: [], click() {}, append() {}, setAttribute() {}, scrollIntoView() {}, querySelector: () => ({}), closest: () => null,
    addEventListener(type: string, f: () => void) { if (type === "click") this.click = f; },
    replaceWith(other: unknown) { totals = [other as El]; } });
  type El = ReturnType<typeof element>;
  const rows = [element("tr", { t: "blocked", n: "a4", m: "Ann <ann at x.org>" }), element("tr", { t: "", n: "affy", m: "" })];
  let totals: El[] = [element("div", { pick: "blocked" })];
  const byId: Record<string, El> = {};
  const document = {
    getElementById: (id: string) => byId[id] ??= element("div"),
    createElement: (tag: string) => element(tag),
    querySelectorAll: (s: string) => s === "#grid tbody tr" ? rows : s === ".chip" ? [] : totals,
  };
  const script = stripTypeScriptTypes(source("./pages/[branch]/[repo]/index.astro").match(/<script>([^]*)<\/script>/)![1])
    .replace(/^\s*import .*$/gm, "").replaceAll("import.meta.env.BASE_URL", '"/"');
  new Function("document", "location", "history", "byMaintainer", "withParams", script)(
    document, { search: "", pathname: "/", hash: "" }, { replaceState() {} }, byMaintainer, withParams);
  assert.equal(totals[0].tag, "button");
  assert.deepEqual(rows.map((r) => r.hidden), [false, false]);
  totals[0].click();
  assert.deepEqual(rows.map((r) => r.hidden), [false, true]);
});
