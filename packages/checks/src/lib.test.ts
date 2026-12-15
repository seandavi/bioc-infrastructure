import { test } from "node:test";
import assert from "node:assert/strict";
import { checkSections, depsDiff, note, onGatingR, shortConfig, sortConfigs, standing, statusLine, tags, worst } from "./lib.ts";
import type { Job, Pkg } from "./lib.ts";

const job = (config: string, check: string, o: Partial<Job> = {}): Job =>
  ({ config, check, version: "1.1.0", r: "4.7.0", time_s: 1, job: 1, commit: "c", gating: false, ...o });
const pkg = (o: Partial<Pkg>): Pkg => ({ package: "p", published: null, gate: null, jobs: [], failure: null, ...o });
const pub = (version: string) => ({ version, origin: "r-universe", published_at: "2026-11-01T00:00:00Z" });
const gate = (version: string, propagate: boolean) => ({ version, propagate, archs: [], reasons: [], decided_at: "" });

test("configs sort BiocCheck, source, linux, macOS, windows by line and arch, then wasm", () => {
  assert.deepEqual(sortConfigs(["wasm-release", "windows-devel-x86_64", "macos-oldrel-arm64", "linux-devel-arm64",
    "linux-release-x86_64", "source", "bioc-checks", "linux-devel-x86_64"]), [
    "bioc-checks", "source", "linux-release-x86_64", "linux-devel-x86_64", "linux-devel-arm64",
    "macos-oldrel-arm64", "windows-devel-x86_64", "wasm-release"]);
  assert.equal(shortConfig("macos-oldrel-arm64"), "mac\nold arm");
});

test("platform jobs count only on the gating R; source, BiocCheck and wasm always", () => {
  assert.equal(onGatingR({ config: "linux-devel-x86_64", r: "4.7.0" }, "4.7"), true);
  assert.equal(onGatingR({ config: "linux-release-x86_64", r: "4.6.2" }, "4.7"), false);
  assert.equal(onGatingR({ config: "macos-oldrel-arm64", r: "4.5.3" }, "4.7"), false);
  assert.equal(onGatingR({ config: "linux-release-x86_64", r: null }, "4.7"), false);
  for (const config of ["source", "bioc-checks", "wasm-release"])
    assert.equal(onGatingR({ config, r: "4.6.2" }, "4.7"), true);
});

test("standing: current, blocked, behind, never; tags and notes follow", () => {
  const blocked = pkg({ published: pub("1.0.0"), gate: gate("1.1.0", false),
    jobs: [job("source", "ERROR", { gating: true })] });
  assert.equal(standing(blocked), "blocked");
  assert.deepEqual(tags(blocked), ["blocked", "gatefail", "srcfail"]);
  assert.equal(note(blocked), "stuck on 1.0.0; 1.1.0 failed the gate");
  assert.equal(standing(pkg({ published: pub("1.1.0"), jobs: [job("source", "OK")] })), "current");
  assert.equal(standing(pkg({ published: pub("1.0.0"), jobs: [job("source", "OK")] })), "behind");
  const never = pkg({ gate: gate("1.1.0", false), jobs: [job("source", "OK")] });
  assert.equal(standing(never), "never");
  assert.equal(note(never), "never propagated here");
  const newer = pkg({ published: pub("1.1.0"), jobs: [job("source", "OK")],
    failure: { version: "1.3.0", commit: "d", job: 9, config: "source" } });
  assert.deepEqual(tags(newer), ["current", "newer"]);
  assert.equal(note(newer), "newer 1.3.0 failed on source");
  assert.equal(worst([job("a", "NOTE"), job("b", "FAILURE"), job("c", "ERROR")]), "FAILURE");
});

test("checkSections reads verdicts on the header line or alone below it, worst first", () => {
  const log = [
    "* using R version 4.7.0",
    "* checking for file 'x/DESCRIPTION' ... OK",
    "* checking R code for possible problems ... NOTE",
    "f: no visible binding for global variable 'REF'",
    "* checking tests ...",
    "  Running 'unit.R'",
    " ERROR",
    "Running the tests in 'tests/unit.R' failed.",
    "* checking examples ... [12s/12s] OK",
    "* checking for unstated dependencies in 'tests' ... [8s/6s] NOTE",
    "  Comparing 'a.Rout' to 'a.Rout.save' ...",
    "* checking package vignettes ... WARNING",
    "Directory 'inst/doc' does not exist.",
    "* DONE",
    "",
    "Status: 1 ERROR, 1 WARNING, 1 NOTE",
  ].join("\n");
  const s = checkSections(log);
  assert.deepEqual(s.map((x) => [x.verdict, x.check]), [
    ["ERROR", "checking tests"], ["WARNING", "checking package vignettes"], ["NOTE", "checking R code for possible problems"],
    ["NOTE", "checking for unstated dependencies in 'tests'"]]);
  assert.equal(s[0].text, "  Running 'unit.R'\nRunning the tests in 'tests/unit.R' failed.");
  assert.equal(statusLine(log), "Status: 1 ERROR, 1 WARNING, 1 NOTE");
});

test("depsDiff puts changed versions first, and changes nothing without a previous pass", () => {
  assert.deepEqual(depsDiff({ b: "2", a: "1" }, { a: "1", b: "1" }).map((d) => [d.name, d.changed]), [["b", true], ["a", false]]);
  assert.deepEqual(depsDiff({ a: "1" }, null), [{ name: "a", v: "1", prev: null, changed: false }]);
});
