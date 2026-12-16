import { test } from "node:test";
import assert from "node:assert/strict";
import { packagesJson, parseBiocViewsVocab, treeJson } from "./metadata.ts";
import type { RepoRow } from "./store.ts";

const row = (pkg: string, version: string, o: Partial<RepoRow> = {}): RepoRow => ({
  publication_id: 1, repo: "bioc", package: pkg, version, origin: "r-universe", bioccheck: null, archs: ["linux"],
  published_at: "2026-11-23T00:00:00Z",
  description: { Package: pkg, Version: version, Title: "T", License: "MIT" },
  files: {}, meta: {}, git_url: null, git_branch: "RELEASE_3_24", git_commit: null, git_commit_at: null,
  source: { filename: `${pkg}_${version}.tar.gz`, sha256: "a".repeat(64), md5: null, size_bytes: 1 },
  binaries: [], ...o,
});

const ROWS: RepoRow[] = [
  row("limma", "4.0.0", {
    description: {
      Package: "limma", Version: "4.0.0", Title: "Linear Models for\n    Microarray Data", License: "GPL (>=2)",
      Depends: "R (>= 3.6.0)", Imports: "grDevices, graphics,\n    stats", Suggests: "edgeR",
      Description: "Data analysis.  Linear models\n  and more.", biocViews: "Microarray,\n    Software",
      Maintainer: "G <g@x.org>", Author: "G [cre]", NeedsCompilation: "yes", VignetteBuilder: "knitr", URL: "",
    },
    files: { top: ["DESCRIPTION", "NEWS.md", "LICENSE"], other: [], instDoc: ["intro.html", "intro.R", "usersguide.pdf"] },
    meta: { vignettes: [{ filename: "usersguide.pdf", title: "limma User's Guide" }, { filename: "intro.html", title: "A brief intro" }, { title: "no file" }] },
    binaries: [
      { os: "win", r_minor: "4.6", arch: "x86_64", distro: "", filename: "limma_4.0.0.zip", sha256: "b".repeat(64), md5: null, size_bytes: 1 },
      { os: "mac", r_minor: "4.6", arch: "arm64", distro: "", filename: "limma_4.0.0.tgz", sha256: "c".repeat(64), md5: null, size_bytes: 1 },
      { os: "mac", r_minor: "4.6", arch: "x86_64", distro: "", filename: "limma_4.0.0.tgz", sha256: "d".repeat(64), md5: null, size_bytes: 1 },
    ],
  }),
  row("edgeR", "4.8.0", {
    description: { Package: "edgeR", Version: "4.8.0", Title: "E", License: "GPL", Depends: "R (>= 3.6.0), limma (>= 3.63.6)",
      LinkingTo: "Rcpp", URL: "https://bioinf.wehi.edu.au/edgeR" },
    files: { top: ["DESCRIPTION", "README.md"], other: ["inst/NEWS.Rd"], instDoc: [] },
  }),
  row("Biobase", "2.70.0", { description: { Package: "Biobase", Version: "2.70.0", Imports: "limma", Title: "B", License: "Artistic-2.0" } }),
  row("Rcpp", "1.0", { git_branch: null }),
  // A vignette the builder found no title for, as NADfinder's in the published file.
  row("NADfinder", "1.38.0", { meta: { vignettes: [{ filename: "NADfinder.html" }] } }),
  // No DESCRIPTION beyond its name: left out, as VIEWS leaves it out.
  row("bare", "1.0", { description: { Package: "bare", Version: "1.0" } }),
];

test("packagesJson: keyed by package, arrays split, scalars folded, has* booleans, paths, reverse deps", () => {
  const out = packagesJson(ROWS);
  assert.deepEqual(Object.keys(out), ["Biobase", "edgeR", "limma", "NADfinder", "Rcpp"], "sorted ignoring case; 'bare' left out");
  const l = out.limma;
  assert.deepEqual(l.Depends, ["R (>= 3.6.0)"]);
  assert.deepEqual(l.Imports, ["grDevices", "graphics", "stats"]);
  assert.deepEqual(l.biocViews, ["Microarray", "Software"]);
  assert.equal(l.Title, "Linear Models for Microarray Data");
  assert.equal(l.Description, "Data analysis.  Linear models and more.", "line breaks fold, double spaces stay");
  assert.equal("URL" in l, false, "an empty URL is omitted, never null");
  assert.equal(out.edgeR.URL, "https://bioinf.wehi.edu.au/edgeR");
  for (const k of ["NeedsCompilation", "VignetteBuilder", "MD5sum", "Rank", "dependencyCount", "git_url"])
    assert.equal(k in l, false, k);
  assert.deepEqual([l.hasREADME, l.hasNEWS, l.hasINSTALL, l.hasLICENSE], [false, true, false, true]);
  assert.deepEqual([out.edgeR.hasREADME, out.edgeR.hasNEWS], [true, true], "inst/NEWS.Rd counts");
  assert.equal("hasNEWS" in out.Rcpp, false, "no inventory, no has*");
  assert.deepEqual(l.vignettes, ["vignettes/limma/inst/doc/usersguide.pdf", "vignettes/limma/inst/doc/intro.html"]);
  assert.deepEqual(l.vignetteTitles, ["limma User's Guide", "A brief intro"]);
  assert.deepEqual(out.NADfinder.vignettes, ["vignettes/NADfinder/inst/doc/NADfinder.html"], "kept without a title");
  assert.equal("vignetteTitles" in out.NADfinder, false, "as the published file has it");
  assert.deepEqual(l.Rfiles, ["vignettes/limma/inst/doc/intro.R"]);
  assert.equal(l["source.ver"], "src/contrib/limma_4.0.0.tar.gz");
  assert.equal(l["win.binary.ver"], "bin/windows/contrib/4.6/limma_4.0.0.zip");
  assert.equal(l["mac.binary.sonoma-arm64.ver"], "bin/macosx/sonoma-arm64/contrib/4.6/limma_4.0.0.tgz");
  assert.equal(l["mac.binary.big-sur-x86_64.ver"], "bin/macosx/big-sur-x86_64/contrib/4.6/limma_4.0.0.tgz");
  assert.equal(l.git_branch, "RELEASE_3_24");
  assert.equal("git_branch" in out.Rcpp, false);
  assert.deepEqual(l.dependsOnMe, ["edgeR"]);
  assert.deepEqual(l.importsMe, ["Biobase"]);
  assert.equal("suggestsMe" in l, false, "edgeR suggests nothing here; limma suggests edgeR");
  assert.deepEqual(out.edgeR.suggestsMe, ["limma"]);
  assert.deepEqual(out.Rcpp.linksToMe, ["edgeR"]);
});

test("packagesJson: every value is a string, a non-empty array of strings or a boolean, never null", () => {
  const ARRAYS = new Set(["Depends", "Imports", "Suggests", "Enhances", "LinkingTo", "biocViews", "vignettes",
    "vignetteTitles", "Rfiles", "dependsOnMe", "importsMe", "suggestsMe", "linksToMe"]);
  for (const [name, rec] of Object.entries(packagesJson(ROWS))) {
    assert.equal(rec.Package, name);
    for (const [k, v] of Object.entries(rec)) {
      if (ARRAYS.has(k)) assert.ok(Array.isArray(v) && v.length && v.every((x) => typeof x === "string"), `${name}.${k}`);
      else if (k.startsWith("has")) assert.equal(typeof v, "boolean", `${name}.${k}`);
      else assert.ok(typeof v === "string" && v !== "", `${name}.${k}`);
    }
  }
  assert.deepEqual(packagesJson([]), {});
});

test("packagesJson: reverse dependencies come from the graph, the records from the repository's rows", () => {
  const anno = [row("org.Hs.eg.db", "3.22.0", { description: { Package: "org.Hs.eg.db", Version: "3.22.0",
    Title: "O", License: "Artistic-2.0", Depends: "R (>= 2.7.0), limma", Suggests: "edgeR" } })];
  const out = packagesJson(ROWS, [...ROWS, ...anno]);
  assert.equal("org.Hs.eg.db" in out, false, "another repository's package is not rendered");
  assert.deepEqual(out.limma.dependsOnMe, ["edgeR", "org.Hs.eg.db"]);
  assert.deepEqual(out.edgeR.suggestsMe, ["limma", "org.Hs.eg.db"]);
  assert.equal("dependsOnMe" in packagesJson(anno, [...ROWS, ...anno])["org.Hs.eg.db"], false);
});

test("parseBiocViewsVocab: edges in file order, comments and repeats dropped, quotes allowed", () => {
  const dot = `/* header -> not an edge */\ndigraph G {\nBiocViews -> Software;\nSoftware -> Technology;\n` +
    `/* Software -> Commented; */\nSoftware -> "AssayDomain";\nSoftware -> Technology;\nTechnology -> Sequencing;\n}`;
  assert.deepEqual(parseBiocViewsVocab(dot),
    { BiocViews: ["Software"], Software: ["Technology", "AssayDomain"], Technology: ["Sequencing"] });
});

test("treeJson: direct packageList, cumulative count, the cumulative fallback, uncounted terms, sorted children", () => {
  const vocab = {
    Software: ["Technology", "AssayDomain", "ShinyApps"], Technology: ["Sequencing", "Microarray"],
    AnnotationData: ["ChipManufacturer"], ChipManufacturer: ["CodelinkChip"],
    // A cycle ends the branch, not the request.
    Sequencing: ["Technology"],
  };
  const pkg = (p: string, repo: string, biocViews?: string) =>
    row(p, "1.0", { repo, description: { Package: p, Version: "1.0", License: "MIT", ...(biocViews ? { biocViews } : {}) } });
  const rows = [
    pkg("zeta", "bioc", "Sequencing"), pkg("Alpha", "bioc", "Technology, Sequencing"), pkg("beta", "bioc"),
    pkg("chip", "data/annotation", "CodelinkChip"), pkg("book", "books", "Sequencing"),
    row("bare", "1.0", { description: { Package: "bare", Version: "1.0" } }),
  ];
  const [sw, anno, ...rest] = treeJson(vocab, rows);
  assert.equal(rest.length, 0, "no packages in experiment data or workflows: no root; books are not Software");
  assert.deepEqual(sw.data, "Software (3)");
  assert.deepEqual("attr" in sw && sw.attr, { packageList: "Alpha,beta,zeta", id: "Software" });
  assert.deepEqual(sw.children.map((c) => c.data), ["AssayDomain", "ShinyApps", "Technology (2)"], "ignoring case, not file order");
  const tech = sw.children[2];
  assert.deepEqual("attr" in tech && tech.attr.packageList, "Alpha", "direct only, though the count is cumulative");
  assert.deepEqual(tech.children.map((c) => c.data), ["Microarray", "Sequencing (2)"]);
  assert.deepEqual(tech.children[1].children, [], "Technology is already on the path");
  assert.deepEqual(sw.children[0], { childnum: 0, data: "AssayDomain", children: [] });
  assert.deepEqual(Object.keys(sw.children[0]), ["childnum", "data", "children"], "the published key order");
  const mf = anno.children[0];
  assert.deepEqual("attr" in mf && [mf.data, mf.attr.packageList], ["ChipManufacturer (1)", "chip"],
    "nothing filed directly: the cumulative set");
  assert.deepEqual(treeJson({}, []), []);
});
