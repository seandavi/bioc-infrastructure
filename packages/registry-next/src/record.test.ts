import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { BUILDERS, RecordV2, judge, parseRecord, recordFiles } from "./record.ts";
import type { Builder } from "./record.ts";

const toy = BUILDERS[0], COMMIT = "a".repeat(40);
const record = (o: Record<string, unknown> = {}) => ({
  schema_version: "2",
  builder: { id: toy.id, trust: "publish", gh_repo: toy.gh_repo, run_id: 1, run_attempt: 1 },
  package: "Toy", version: "1.0.0", status: "ok",
  source: { git_url: "https://git.bioconductor.org/packages/Toy", branch: "devel", commit: COMMIT },
  tarball: { file: "Toy_1.0.0.tar.gz", sha256: "b".repeat(64), size_bytes: 1, artifact: "package-source" },
  jobs: [], binaries: [], ...o,
});

test("judge: the allowlist decides trust, never the record", () => {
  const pub: Builder = { ...toy, trust: "publish" }, run = { id: 1, run_attempt: 1 };
  const rec = RecordV2.parse(record());
  assert.deepEqual(judge(pub, run, rec), { trust: "publish", reasons: [] });
  assert.deepEqual(judge(toy, run, rec), { trust: "report", reasons: [] }, "a report builder's records stay report");
  for (const other of [{ id: 2, run_attempt: 1 }, { id: 1, run_attempt: 2 }])
    assert.deepEqual(judge(pub, other, rec), { refused: "the record names another run" });
  assert.deepEqual(judge({ ...pub, gh_repo: "someone/else" }, run, rec), { refused: "the record names another run" });
  const fork = RecordV2.parse(record({ source: { git_url: "https://github.com/someone/Toy", commit: COMMIT } }));
  assert.deepEqual(judge(pub, run, fork),
    { trust: "report", reasons: ["source is not the package's repository on git.bioconductor.org"] });
});

test("RecordV2: an ok record names its tarball; a failed one may name nothing", () => {
  assert.equal(RecordV2.safeParse(record({ tarball: null })).success, false);
  assert.equal(RecordV2.safeParse(record({ status: "failed:resolve", package: null, version: null, tarball: null,
    source: { git_url: "https://git.bioconductor.org/packages/Toy", commit: null } })).success, true);
  assert.equal(RecordV2.safeParse(record({ schema_version: "1" })).success, false);
});

// What the docs site's build-record page says is accepted on arrival, though a builder writes less and publishing
// needs more. Change the page with this.
test("RecordV2 takes any branch, config and image, and jobs of any shape; not a negative size or a missing git_url", () => {
  const file = { sha256: "c".repeat(64), size_bytes: 0 };
  const binary = { ...file, file: "x", artifact: "x", config: "no such job", os: "", distro: null, arch: "sparc", r_version: "?", check: "?" };
  const source = { git_url: "not a URL", commit: null };
  const ok = (over: object) => RecordV2.safeParse(record({ status: "?", source, tarball: null, binaries: [binary], jobs: [{}], ...over })).success;
  assert.equal(ok({}), true);
  assert.equal(ok({ source: { ...source, branch: "any" }, binaries: [{ ...binary, image: "a tag", source_sha256: null }] }), true);
  assert.equal(ok({ source: { commit: null } }), false);
  assert.equal(ok({ binaries: [{ ...binary, size_bytes: -1 }] }), false);
  assert.deepEqual([2 ** 53 - 1, 2 ** 53].map((size_bytes) => ok({ binaries: [{ ...binary, size_bytes }] })), [true, false]);
  assert.equal(ok({ binaries: [{ ...binary, source_sha256: "?" }] }), false);
  assert.equal(ok({ binaries: [{ ...binary, config: undefined }] }), false);
});

// The docs site's build-record page includes these two files, and says this of them.
test("the build-record page's examples are records v2: one that failed, one that passed", () => {
  const example = (name: string) => {
    const parsed = parseRecord(readFileSync(new URL(`./fixtures/record-${name}.json`, import.meta.url), "utf8"));
    assert.ok("rec" in parsed, `${name}: ${"error" in parsed && parsed.error}`);
    return parsed.rec;
  };
  const failed = example("chevreulPlot"), passed = example("gesel");
  assert.deepEqual([failed.status, failed.tarball, recordFiles(failed).length], ["failed:source", null, 0]);
  assert.deepEqual([passed.status, passed.tarball?.file, passed.binaries.length], ["ok", "gesel_1.1.1.tar.gz", 6]);
});
