import { test } from "node:test";
import assert from "node:assert/strict";
import { byMaintainer, checkSections, depsDiff, firstFailure, jobName, landingPage, legacyReport, maintainers, note, onGatingR, onSite, problems, searchPackages, shortConfig, siblingGroups, sortConfigs, sourceVersions, standing, statusLine, tags, withParams, worst } from "./lib.ts";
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
  assert.equal(onGatingR({ config: null, r: null }, "4.7"), true); // a pushed build's setup job
  for (const config of ["source", "bioc-checks", "wasm-release"])
    assert.equal(onGatingR({ config, r: "4.6.2" }, "4.7"), true);
});

test("siblingGroups splits on the version's R, whichever job is open; source, BiocCheck and wasm stay", () => {
  const s = [["windows-devel-x86_64", "4.7.0"], ["linux-devel-x86_64", "4.7.0"], ["linux-release-x86_64", "4.6.2"],
    ["macos-release-arm64", "4.6.2"], ["macos-oldrel-arm64", "4.5.3"], ["source", "4.6.2"], ["bioc-checks", "4.6.2"],
    ["wasm-release", "4.6.0"]].map(([config, r]) => ({ config, r }));
  const names = (r: string | null) => Object.values(siblingGroups(s, r)).map((g) => g.map((x) => x.config));
  assert.deepEqual(names("4.7"), [["bioc-checks", "source", "linux-devel-x86_64", "windows-devel-x86_64", "wasm-release"],
    ["linux-release-x86_64", "macos-oldrel-arm64", "macos-release-arm64"]]);
  assert.deepEqual(names("4.6"), [["bioc-checks", "source", "linux-release-x86_64", "macos-release-arm64", "wasm-release"],
    ["linux-devel-x86_64", "macos-oldrel-arm64", "windows-devel-x86_64"]]);
  assert.deepEqual(names(null)[1], []); // R line unknown: hide nothing
});

test("firstFailure: a failed source build, then the worst gating job, never an advisory one", () => {
  const linux = job("linux-devel-x86_64", "ERROR", { gating: true }), windows = job("windows-devel-x86_64", "FAIL", { gating: true });
  const source = job("source", "ERROR"), bioc = job("bioc-checks", "FAILURE");
  assert.equal(firstFailure(pkg({ jobs: [bioc, linux, windows, source] })), source); // devel's source job does not gate
  assert.equal(firstFailure(pkg({ jobs: [bioc, linux, windows, job("source", "OK")] })), windows);
  assert.equal(firstFailure(pkg({ jobs: [bioc, job("linux-devel-arm64", "ERROR")] })), null);
});

const refused = (...failed: [string, string][]) => ({ version: "1.1.0", propagate: false, archs: [], decided_at: "2026-11-28T03:15:53Z",
  reasons: [{ rule: "version-parse", ok: true, detail: "1.1.0" }, ...failed.map(([rule, detail]) => ({ rule, ok: false, detail }))] });

test("problems: the gate's reason first, and a job of the same version never as that reason", () => {
  // DNAfusion, 3.25: turned down in November, the same version and commit rebuilt in December.
  const rebuilt = problems(pkg({ gate: refused(["build-status", "failure"]), jobs: [job("source", "ERROR", { job: 7 })] }));
  assert.deepEqual(rebuilt, [
    { text: 'The gate turned down 1.1.0 on 2026-11-28: the build\'s status was "failure", not "success".' },
    { text: "Separately, in the results below, the source job failed. The gate may have judged another run.",
      job: 7, link: "Open the source job (ERROR)" }]);
  // Nothing turned down: the failed job stands alone. Nothing failed: nothing to say.
  assert.deepEqual(problems(pkg({ jobs: [job("linux-devel-x86_64", "FAIL", { gating: true, job: 3 })] })).map((x) => x.text),
    ["In the results below, a gating job failed."]);
  assert.deepEqual(problems(pkg({ gate: gate("1.1.0", true), jobs: [job("source", "OK")] })), []);
});

test("problems: each rule says what the gate recorded, not what the results show now", () => {
  const why = (...failed: [string, string][]) => problems(pkg({ gate: refused(...failed),
    // BeadArrayUseCases, 3.24: Linux passed, but its family did not, since source is in it too.
    jobs: [job("source", "ERROR", { gating: true }), job("linux-release-x86_64", "WARNING", { gating: true })] }))[0].text
    .replace("The gate turned down 1.1.0 on 2026-11-28: ", "");
  assert.equal(why(["build-status", "failure"], ["families", "no family passed on R 4.6"]),
    'the build\'s status was "failure", not "success"; no platform family passed on R 4.6.');
  // BamScale, 3.25: the registry has published the dependency since.
  assert.equal(why(["deps", "needs GenomicAlignments, which is not in this repository, CRAN or Bioconductor's data repositories"]),
    "it needed GenomicAlignments, which was not in the new registry, CRAN or Bioconductor's data repositories.");
  assert.equal(why(["deps", "needs x (>= 1.2), published 1.1"]), "it needed x (>= 1.2), published 1.1.");
  assert.equal(why(["manifest-state", "orphaned"]), "manifest-state: orphaned.");
});

test("problems: a failed build names the results below only when there are some", () => {
  const failure = { version: "1.1.0", commit: "d", job: 9, config: "source" };
  const text = (o: Partial<Pkg>) => problems(pkg({ failure, ...o })).at(-1)!.text;
  const jobs = [job("source", "OK")];
  assert.equal(text({ jobs }), // ORFik, 3.25: a newer commit of the same version
    "A newer commit, 1.1.0 (d), failed on source and left no package to check, so the results below are for 1.1.0 (c).");
  assert.equal(text({ jobs, gate: refused(["deps", "needs x"]), failure: { ...failure, commit: "c" } }),
    "Separately, a later build of the same commit, 1.1.0 (c), failed on source and left no package to check, so the results below are for the build before it.");
  assert.equal(text({ gate: { ...refused(["build-status", "failure"]), version: "1.0.0" } }), // Cepo, 3.25
    "Separately, a build of 1.1.0 (d) failed on source and left no package to check.");
});

test("jobName says the package, platform, verdict and whether the job gates", () => {
  assert.equal(jobName("AMARETTO", job("linux-release-x86_64", "ERROR", { gating: true })), "AMARETTO, Linux x86_64, ERROR, gating");
  assert.equal(jobName("a4", job("bioc-checks", "WARNING")), "a4, BiocCheck, WARNING");
  assert.equal(jobName("a4", { config: "macos-release-arm64", check: null, gating: false }), "a4, macOS arm64, no verdict");
});

test("onSite looks in every repository of the version, its own first, and knows when it can't tell", () => {
  const ix = [{ repo: "bioc", live: new Map([["a", "1"], ["b", "1"]]) }, { repo: "workflows", live: new Map([["b", "2"]]) }];
  assert.deepEqual(onSite(ix, "a", "workflows"), { repo: "bioc", version: "1" });
  assert.deepEqual(onSite(ix, "b", "workflows"), { repo: "workflows", version: "2" });
  assert.equal(onSite(ix, "c", "bioc"), null);
  assert.equal(onSite([...ix, { repo: "books", live: null }], "c", "bioc"), undefined);
  assert.deepEqual(onSite([...ix, { repo: "books", live: null }], "a", "books"), { repo: "bioc", version: "1" });
});

test("searchPackages: exact name, then prefix, then the rest, with a package's branches together", () => {
  const ix = [{ branch: "devel", repo: "bioc", packages: ["AffyRNA", "RNAseqData", "a4", "rna"] },
    { branch: "RELEASE_3_24", repo: "workflows", packages: ["RNAseqData", "rna"] }];
  assert.deepEqual(searchPackages(ix, " RNA ").map((h) => `${h.pkg} ${h.branch} ${h.repo}`), ["rna devel bioc", "rna RELEASE_3_24 workflows",
    "RNAseqData devel bioc", "RNAseqData RELEASE_3_24 workflows", "AffyRNA devel bioc"]);
  assert.deepEqual(searchPackages(ix, "a.").concat(searchPackages(ix, " "), searchPackages([], "a4")), []); // text, not a pattern
});

test("withParams sets, encodes and removes parameters, and keeps the others", () => {
  assert.equal(withParams("?f=never", { f: "never", q: "a&b" }), "?f=never&q=a%26b");
  assert.equal(withParams("?f=never&q=x&utm_source=mail", { f: "", q: "" }), "?utm_source=mail");
  assert.equal(withParams("?q=x", { q: "" }), "");
});

test("landingPage follows bioconductor.org's paths; books have their own", () => {
  assert.equal(landingPage("3.24", "data/experiment", "ALL"), "https://bioconductor.org/packages/3.24/data/experiment/html/ALL.html");
  assert.equal(landingPage("3.24", "books", "OSCA"), "https://bioconductor.org/books/3.24/OSCA/");
});

test("sourceVersions reads a PACKAGES index and refuses one with no packages", () => {
  assert.deepEqual([...sourceVersions("Package: a4\nVersion: 1.63.0\nDepends: R,\n        b\n\nPackage: AMARETTO\nVersion: 1.29.0\n")],
    [["a4", "1.63.0"], ["AMARETTO", "1.29.0"]]);
  assert.throws(() => sourceVersions("<html>sorry</html>"));
  assert.equal(legacyReport("3.24", "data/experiment", "x"), "https://bioconductor.org/checkResults/3.24/data-experiment-LATEST/x/");
});

test("standing: current, blocked, behind, never; tags and notes follow", () => {
  const blocked = pkg({ published: pub("1.0.0"), gate: gate("1.1.0", false),
    jobs: [job("source", "ERROR", { gating: true })] });
  assert.equal(standing(blocked), "blocked");
  assert.deepEqual(tags(blocked), ["blocked", "gatefail", "srcfail"]);
  assert.equal(note(blocked), "new registry keeps 1.0.0; 1.1.0 failed the gate");
  assert.equal(standing(pkg({ published: pub("1.1.0"), jobs: [job("source", "OK")] })), "current");
  assert.equal(standing(pkg({ published: pub("1.0.0"), jobs: [job("source", "OK")] })), "behind");
  const never = pkg({ gate: gate("1.1.0", false), jobs: [job("source", "OK")] });
  assert.equal(standing(never), "never");
  assert.equal(note(never), "1.1.0 failed the gate");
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

test("maintainers: folded lines, and found by name or address, with @ or not", () => {
  const m = maintainers("Package: a4\nMaintainer: Ann Lee\n        <Ann@x.org>\nURL: https://a.org\n\nPackage: b\nTitle: B\n");
  assert.deepEqual([...m], [["a4", "Ann Lee <Ann at x.org>"]]);
  for (const q of ["", "ann lee", "ANN@X.org", "ann@", "@x.org", "ann at x"]) assert.ok(byMaintainer(m.get("a4")!, q), q);
  assert.ok(!byMaintainer(m.get("a4")!, "bob@x.org"));
  assert.ok(!byMaintainer("", "ann"));
});
