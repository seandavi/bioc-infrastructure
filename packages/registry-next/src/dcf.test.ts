import { test } from "node:test";
import assert from "node:assert/strict";
import {
  linuxDir, linuxListed, macArmDir, matchSel, packagesDcf, packagesFields, packagesRecords, parseDcf, parseRepoDir, rArch, viewsDcf,
} from "./dcf.ts";
import type { Binary, RepoRow } from "./store.ts";

const bin = (o: Partial<Binary>): Binary => ({
  os: "win", r_minor: "4.7", arch: "", distro: "", filename: "", sha256: "s", md5: null, size_bytes: 1, ...o,
});
const row = (o: Partial<RepoRow>): RepoRow => ({
  publication_id: 1, repo: "bioc", package: "X", version: "1.0.0", origin: "r-universe", bioccheck: null, archs: [],
  published_at: "2026-08-09T00:00:00+00:00", description: { License: "MIT" }, files: {}, meta: {},
  git_url: null, git_branch: null, git_commit: null, git_commit_at: null,
  source: { filename: `${o.package ?? "X"}_${o.version ?? "1.0.0"}.tar.gz`, sha256: "src", md5: null, size_bytes: 1 },
  binaries: [], ...o,
});

const S4 = row({
  package: "S4Vectors", version: "0.50.1",
  description: {
    Package: "S4Vectors", Version: "0.50.1", Title: "Foundation of vector-like containers",
    Depends: "R (>= 4.1.0), methods, BiocGenerics (>= 0.53.2)", Imports: "stats",
    License: "Artistic-2.0", NeedsCompilation: "yes",
  },
  source: { filename: "S4Vectors_0.50.1.tar.gz", sha256: "aaa", md5: "0123456789abcdef0123456789abcdef", size_bytes: 9 },
  binaries: [
    bin({ os: "mac", r_minor: "4.7", arch: "aarch64", filename: "S4Vectors_0.50.1.tgz", sha256: "ccc" }),
    // An arm64 Windows build, of an older R: PACKAGES and VIEWS both point at the x86_64 one.
    bin({ os: "win", r_minor: "4.6", arch: "aarch64", filename: "S4Vectors_0.50.1-arm.zip", sha256: "bb2", md5: "b".repeat(32) }),
    bin({ os: "win", r_minor: "4.7", arch: "x86_64", filename: "S4Vectors_0.50.1.zip", sha256: "bbb", md5: "a".repeat(32) }),
    bin({ os: "linux", r_minor: "4.6", arch: "x86_64", filename: "S4Vectors_0.50.1.tar.gz", sha256: "ddd" }),
  ],
});
// Its DESCRIPTION was never captured: it must not reach PACKAGES, where an absent Depends line
// reads as "no dependencies".
const UNDESCRIBED = row({ package: "legacyPkg", description: {} });

test("PACKAGES is DCF in write_PACKAGES field order, with MD5sum when known", () => {
  assert.equal(packagesDcf([UNDESCRIBED, S4], { os: "src" }), [
    "Package: S4Vectors",
    "Version: 0.50.1",
    "Depends: R (>= 4.1.0), methods, BiocGenerics (>= 0.53.2)",
    "Imports: stats",
    "License: Artistic-2.0",
    "MD5sum: 0123456789abcdef0123456789abcdef",
    "NeedsCompilation: yes",
    "File: S4Vectors_0.50.1.tar.gz",
    "",
  ].join("\n"));
  assert.doesNotMatch(packagesDcf([row({})], { os: "src" }), /MD5sum/, "an unknown md5 is left out");
});

test("packagesDcf renders packagesRecords, whose keys follow packagesFields", () => {
  const recs = packagesRecords([S4, row({ package: "A" })], { os: "src" });
  assert.deepEqual(recs.map((r) => r.Package), ["A", "S4Vectors"]);
  for (const r of recs) {
    const keys = Object.keys(r);
    assert.deepEqual(keys, packagesFields.filter((k) => keys.includes(k)));
  }
  assert.deepEqual(parseDcf(packagesDcf([S4, row({ package: "A" })], { os: "src" })), recs);
});

test("each binary directory picks its own binary, and its md5", () => {
  const pick = (dir: string[]) => packagesRecords([S4], parseRepoDir(dir)!)[0];
  assert.equal(pick(["bin", "windows", "contrib", "4.7"]).MD5sum, "a".repeat(32)); // x86_64, not arm64
  assert.equal(pick(["bin", "macosx", "sonoma-arm64", "contrib", "4.7"]).File, "S4Vectors_0.50.1.tgz");
  assert.equal(packagesDcf([S4], parseRepoDir(["bin", "windows", "contrib", "4.5"])!), "");
});

test("repo paths parse to selectors; wasm and Linux outside the ADR 0018 layout get none", () => {
  assert.deepEqual(parseRepoDir(["src", "contrib"]), { os: "src" });
  assert.deepEqual(parseRepoDir(["bin", "windows", "contrib", "4.7"]), { os: "win", r: "4.7", arch: "x86_64" });
  assert.deepEqual(parseRepoDir(["bin", "macosx", "big-sur-arm64", "contrib", "4.5"]),
    { os: "mac", arch: "big-sur-arm64", r: "4.5" });
  assert.deepEqual(parseRepoDir(["bin", "macosx", "sonoma-arm64", "contrib", "4.7"]),
    { os: "mac", arch: "sonoma-arm64", r: "4.7" });
  assert.deepEqual(parseRepoDir(["bin", "macosx", "big-sur-x86_64", "contrib", "4.7"]),
    { os: "mac", arch: "big-sur-x86_64", r: "4.7" });
  // Only those depths and directory names.
  for (const p of ["bin/windows/contrib/4.6/foo", "bin/windows/contrib/x", "bin/macosx/anything/contrib/4.6",
    "bin/macosx/big-sur-arm64/contrib/4.7", "bin/macosx/sonoma-arm64/contrib/4.6/x", "src/contrib/x"])
    assert.equal(parseRepoDir(p.split("/")), null, p);
  assert.equal(parseRepoDir(["src"]), null);
  assert.equal(parseRepoDir(["bin", "linux", "resolute", "4.6"]), null);
  assert.equal(parseRepoDir(["bin", "wasm", "contrib", "4.6"]), null);
  assert.deepEqual(parseRepoDir("bin/linux/resolute-x86_64/4.7/src/contrib".split("/")),
    { os: "linux", distro: "resolute", arch: "x86_64", r: "4.7" });
  assert.deepEqual(parseRepoDir("bin/linux/resolute-aarch64/4.7/src/contrib".split("/")),
    { os: "linux", distro: "resolute", arch: "aarch64", r: "4.7" });
  for (const p of ["bin/linux/resolute-arm64/4.7/src/contrib", "bin/linux/resolute-amd64/4.7/src/contrib",
    "bin/linux/resolute/4.7/src/contrib", "bin/linux/resolute-x86_64/4.7.1/src/contrib", "bin/linux/resolute-x86_64/4.7/src",
    "bin/linux/resolute-x86_64/4.7/src/contrib/x", "bin/linux/Resolute-x86_64/4.7/src/contrib", "bin/linux/-x86_64/4.7/src/contrib"])
    assert.equal(parseRepoDir(p.split("/")), null, p);
});

test("Linux paths spell the arch as R does; the store and selectors as CRAN does", () => {
  assert.equal(rArch("arm64"), "aarch64");
  assert.equal(rArch("x86_64"), "x86_64");
  assert.equal(linuxDir("resolute", "arm64", "4.7"), "bin/linux/resolute-aarch64/4.7/src/contrib");
  assert.equal(linuxDir("resolute", "x86_64", "4.7"), "bin/linux/resolute-x86_64/4.7/src/contrib");
  const arm = bin({ os: "linux", r_minor: "4.7", arch: "arm64", distro: "resolute" });
  const sel = (dir: string) => parseRepoDir(dir.split("/"))!;
  assert.ok(matchSel(arm, sel("bin/linux/resolute-aarch64/4.7/src/contrib")));
  assert.ok(!matchSel(arm, sel("bin/linux/resolute-x86_64/4.7/src/contrib")));
  assert.ok(!matchSel(arm, sel("bin/linux/noble-aarch64/4.7/src/contrib")), "another distro");
  assert.ok(!matchSel(arm, sel("bin/linux/resolute-aarch64/4.6/src/contrib")), "another R");
  const noarch = bin({ os: "linux", r_minor: "4.7", distro: "resolute" });
  assert.ok(matchSel(noarch, sel("bin/linux/resolute-aarch64/4.7/src/contrib")));
  assert.ok(matchSel(noarch, sel("bin/linux/resolute-x86_64/4.7/src/contrib")));
});

test("linuxListed: not failed by r-universe, and pure R or loaded in the image", () => {
  const compiled = row({ description: { License: "MIT", NeedsCompilation: "yes" } });
  const pure = row({ description: { License: "MIT", NeedsCompilation: "no" } });
  const lx = (o: Partial<Binary>) => bin({ os: "linux", r_minor: "4.7", arch: "x86_64", distro: "resolute", ...o });
  assert.ok(!linuxListed(compiled, lx({})), "compiled and never checked");
  assert.ok(!linuxListed(compiled, lx({ load_ok: false })), "compiled and failed to load");
  assert.ok(linuxListed(compiled, lx({ load_ok: true })), "compiled and loaded");
  assert.ok(linuxListed(compiled, lx({ check: "WARNING", load_ok: true })));
  assert.ok(linuxListed(compiled, lx({ arch: "" })), "arch-less is pure R");
  assert.ok(linuxListed(pure, lx({})), "NeedsCompilation: no is pure R");
  assert.ok(linuxListed(pure, lx({ check: null })), "an unknown check is allowed");
  for (const check of ["ERROR", "FAIL"]) {
    assert.ok(!linuxListed(pure, lx({ check })), check);
    assert.ok(!linuxListed(compiled, lx({ check, load_ok: true })), check);
  }
  // In PACKAGES: only a listed binary, by its directory.
  const dir = parseRepoDir("bin/linux/resolute-x86_64/4.7/src/contrib".split("/"))!;
  const rows = [
    row({ package: "A", description: compiled.description, binaries: [lx({ filename: "A_1.0.0.tar.gz" })] }),
    row({ package: "B", description: compiled.description, binaries: [lx({ filename: "B_1.0.0.tar.gz", load_ok: true })] }),
    row({ package: "C", description: pure.description, binaries: [lx({ filename: "C_1.0.0.tar.gz", arch: "" })] }),
  ];
  assert.deepEqual(packagesRecords(rows, dir).map((r) => [r.Package, r.File]), [["B", "B_1.0.0.tar.gz"], ["C", "C_1.0.0.tar.gz"]]);
});

test("an arch-less binary is valid for every arch; CRAN arch spelling matches uname", () => {
  const noarch = bin({ os: "mac" });
  assert.ok(matchSel(noarch, { os: "mac", arch: "big-sur-arm64", r: "4.7" }));
  assert.ok(matchSel(noarch, { os: "mac", arch: "big-sur-x86_64", r: "4.7" }));
  const arm = bin({ os: "mac", arch: "aarch64" });
  assert.ok(matchSel(arm, { os: "mac", arch: "big-sur-arm64", r: "4.7" }));
  assert.ok(!matchSel(arm, { os: "mac", arch: "big-sur-x86_64", r: "4.7" }));
});

test("VIEWS: metadata, provenance, platform paths, reverse deps", () => {
  const s4 = { ...S4,
    description: { ...S4.description, Description: "S4 classes.\nSecond line.", biocViews: "Infrastructure" },
    meta: { vignettes: [{ filename: "S4Vectors.html", title: "An Overview" }] },
    git_url: "https://github.com/bioc/S4Vectors", git_branch: "devel",
    git_commit: "fe0a5fe", git_commit_at: "2026-08-10T01:21:45+00:00",
  };
  const leaf = row({ package: "leaf", version: "2.0.0",
    description: { Depends: "R (>= 4.4), S4Vectors", Suggests: "legacyPkg", License: "MIT" } });
  const stanzas = viewsDcf([leaf, UNDESCRIBED, s4], "4.7").trim().split("\n\n");
  assert.equal(stanzas.length, 2);
  const s = stanzas.find((x) => x.startsWith("Package: S4Vectors"))!;
  assert.match(s, /Title: Foundation of vector-like containers/);
  assert.match(s, /Description: S4 classes\.\n    Second line\./);
  assert.match(s, /^MD5sum: 0123456789abcdef0123456789abcdef$/m);
  assert.match(s, /^git_url: https:\/\/github\.com\/bioc\/S4Vectors$/m);
  assert.match(s, /^git_branch: devel$/m);
  assert.match(s, /git_last_commit: fe0a5fe/);
  assert.match(s, /git_last_commit_date: 2026-08-10/);
  assert.match(s, /source\.ver: src\/contrib\/S4Vectors_0\.50\.1\.tar\.gz/);
  assert.match(s, /win\.binary\.ver: bin\/windows\/contrib\/4\.7\/S4Vectors_0\.50\.1\.zip/);
  // R 4.7 is past CRAN's rename, so arm64 lives in sonoma-arm64.
  assert.match(s, /mac\.binary\.ver: bin\/macosx\/sonoma-arm64\/contrib\/4\.7\/S4Vectors_0\.50\.1\.tgz/);
  assert.match(s, /vignettes: S4Vectors\.html/);
  assert.match(s, /vignetteTitles: An Overview/);
  assert.match(s, /dependsOnMe: leaf/);
  const l = stanzas.find((x) => x.startsWith("Package: leaf"))!;
  assert.doesNotMatch(l, /Title:|vignettes:/);
  assert.match(l, /Depends: R \(>= 4\.4\), S4Vectors/);
});

test("VIEWS mac paths: arm64 tracks the R version, Intel gets its own field", () => {
  const arm = bin({ os: "mac", r_minor: "4.6", arch: "arm64", filename: "X_1.0.0.tgz" });
  const x86 = bin({ os: "mac", r_minor: "4.6", arch: "x86_64", filename: "X_1.0.0.tgz" });
  const both = viewsDcf([row({ binaries: [arm, x86] })], "4.6");
  assert.match(both, /^mac\.binary\.ver: bin\/macosx\/sonoma-arm64\/contrib\/4\.6\/X_1\.0\.0\.tgz$/m);
  assert.match(both, /^mac\.binary\.big-sur-x86_64\.ver: bin\/macosx\/big-sur-x86_64\/contrib\/4\.6\/X_1\.0\.0\.tgz$/m);
  const intelOnly = viewsDcf([row({ binaries: [x86] })], "4.6");
  assert.doesNotMatch(intelOnly, /^mac\.binary\.ver:/m);
  const old = viewsDcf([row({ binaries: [{ ...arm, r_minor: "4.5" }] })], "4.5");
  assert.match(old, /^mac\.binary\.ver: bin\/macosx\/big-sur-arm64\/contrib\/4\.5\/X_1\.0\.0\.tgz$/m);
});

test("VIEWS paths name the version's own R line, and none when it has no binary for it (#300)", () => {
  const r = row({ binaries: [
    bin({ os: "win", r_minor: "4.5", arch: "x86_64", filename: "X_1.0.0.zip" }),
    bin({ os: "win", r_minor: "4.6", arch: "x86_64", filename: "X_1.0.0.zip" }),
    bin({ os: "mac", r_minor: "4.5", arch: "arm64", filename: "X_1.0.0.tgz" }),
    bin({ os: "mac", r_minor: "4.6", arch: "arm64", filename: "X_1.0.0.tgz" }),
    bin({ os: "mac", r_minor: "4.5", arch: "x86_64", filename: "X_1.0.0.tgz" }),
  ] });
  const v = viewsDcf([r], "4.6");
  assert.match(v, /^win\.binary\.ver: bin\/windows\/contrib\/4\.6\/X_1\.0\.0\.zip$/m);
  assert.match(v, /^mac\.binary\.ver: bin\/macosx\/sonoma-arm64\/contrib\/4\.6\/X_1\.0\.0\.tgz$/m);
  assert.doesNotMatch(v, /big-sur-x86_64/, "the Intel binary is R 4.5's only");
  assert.doesNotMatch(viewsDcf([r], "4.7"), /binary/, "no binary for the version's line");
  assert.doesNotMatch(viewsDcf([r], null), /binary/, "a version with no R line names none");
});

test("VIEWS points only at files PACKAGES serves: arch-less Intel mac, no arm64 Windows, no R-less binary", () => {
  const noarch = bin({ os: "mac", r_minor: "4.6", filename: "X_1.0.0.tgz" });
  const v = viewsDcf([row({ binaries: [noarch, bin({ os: "win", r_minor: "", filename: "X_1.0.0.zip" })] })], "4.6");
  assert.match(v, /^mac\.binary\.big-sur-x86_64\.ver: bin\/macosx\/big-sur-x86_64\/contrib\/4\.6\/X_1\.0\.0\.tgz$/m);
  assert.doesNotMatch(v, /win\.binary\.ver/, "a binary with no R minor is in no PACKAGES");
  const armOnly = viewsDcf([row({ binaries: [bin({ os: "win", r_minor: "4.6", arch: "aarch64", filename: "X_1.0.0.zip" })] })], "4.6");
  assert.doesNotMatch(armOnly, /win\.binary\.ver/);
});

test("Package and Version alone are not a DESCRIPTION, and a whitespace-only value is left out", () => {
  const bare = row({ package: "bare", description: { Package: "bare", Version: "1.0.0", License: " " } });
  assert.equal(packagesDcf([bare], { os: "src" }), "");
  assert.equal(viewsDcf([bare], "4.6"), "");
  const blank = row({ description: { License: "MIT", Imports: "  ", Title: "\n" } });
  assert.deepEqual(Object.keys(packagesRecords([blank], { os: "src" })[0]), ["Package", "Version", "License", "File"]);
  assert.doesNotMatch(viewsDcf([blank], "4.6"), /Imports|Title/);
});

test("VIEWS: a dependency named like an Object.prototype member is just a name", () => {
  const v = viewsDcf([row({ package: "a", description: { Depends: "constructor", Imports: "toString", License: "MIT" } })], "4.6");
  assert.match(v, /^Depends: constructor$/m);
});

test("macArmDir tracks CRAN's rename at R 4.6", () => {
  assert.equal(macArmDir("4.5"), "big-sur-arm64");
  assert.equal(macArmDir("4.6"), "sonoma-arm64");
  assert.equal(macArmDir("4.10"), "sonoma-arm64");
});

test("parseDcf: stanzas, continuation lines, trailing record, colons in values", () => {
  const recs = parseDcf("Package: alpha\nVersion: 1.0.0\nDescription: one\n    two\n\nPackage: beta\nURL: https://example.org/x\nmac.binary.ver:\n        bin/beta.tgz");
  assert.equal(recs.length, 2);
  assert.equal(recs[0].Description, "one two");
  assert.equal(recs[1].URL, "https://example.org/x");
  assert.equal(recs[1]["mac.binary.ver"], "bin/beta.tgz");
});

test("packagesDcf lists a lagging binary at its own version and with its own fields; the source at the current", () => {
  const r = row({ package: "L", version: "1.0.1", description: { License: "MIT", Imports: "new.dep" }, binaries: [
    { os: "win", r_minor: "4.6", arch: "", distro: "", filename: "L_1.0.0.zip", sha256: "w", md5: null, size_bytes: 1,
      version: "1.0.0", description: { License: "GPL-2", Imports: "old.dep" } },
  ] });
  assert.match(packagesDcf([r], { os: "src" }), /^Package: L\nVersion: 1\.0\.1\nImports: new\.dep\nLicense: MIT\n/);
  assert.equal(packagesDcf([r], parseRepoDir(["bin", "windows", "contrib", "4.6"])!),
    "Package: L\nVersion: 1.0.0\nImports: old.dep\nLicense: GPL-2\nFile: L_1.0.0.zip\n");
});

