import { test } from "node:test";
import assert from "node:assert/strict";
import { gunzipSync, gzipSync } from "node:zlib";
import { acceptsGzip, captureResponse, gzip, putGzipStream, readHead, readObservation } from "./compress.ts";
import { testBucket } from "./testr2.ts";

const stream = (...chunks: string[]) => new Blob(chunks).stream();

test("readObservation: a .json.gz key is gunzipped, a plain .json key copied in before #182 read as it is", async () => {
  const { bucket } = testBucket();
  const recs = [{ Package: "limma", Version: "3.67.0" }];
  await bucket.put("obs/bioc/dt=2026-12-23/a.json.gz", await gzip(JSON.stringify(recs)));
  await bucket.put("obs/bioc/dt=2026-11-01/b.json", JSON.stringify(recs));
  assert.deepEqual(await readObservation(bucket, "obs/bioc/dt=2026-12-23/a.json.gz"), recs);
  assert.deepEqual(await readObservation(bucket, "obs/bioc/dt=2026-11-01/b.json"), recs);
  assert.equal(await readObservation(bucket, "obs/none.json.gz"), null);
});

test("readHead: the first bytes of a gzipped capture's text and of a plain one", async () => {
  const { bucket } = testBucket();
  const text = "ref: abc\n" + "x".repeat(100_000);
  await bucket.put("logs/bioc/1.txt", await gzip(text), { httpMetadata: { contentEncoding: "gzip" } });
  await bucket.put("logs/bioc/2.txt", text);
  assert.equal(await readHead(bucket, "logs/bioc/1.txt", 9), "ref: abc\n");
  assert.equal(await readHead(bucket, "logs/bioc/2.txt", 9), "ref: abc\n");
  assert.equal(await readHead(bucket, "logs/bioc/1.txt", 1e6), text, "shorter than asked: all of it");
  assert.equal(await readHead(bucket, "logs/bioc/3.txt", 9), null);
});

test("putGzipStream: one put up to a part, equal parts and a short last one past it, marked gzip", async () => {
  const { bucket, objects } = testBucket();
  await putGzipStream(bucket, "small", stream("a little text"), { contentType: "text/plain" }, 1024);
  assert.equal(gunzipSync(objects.get("small")!.bytes).toString(), "a little text");
  assert.deepEqual(objects.get("small")!.httpMetadata, { contentType: "text/plain", contentEncoding: "gzip" });

  // Random-ish text compresses poorly, so it spans several 1 KB parts. The test bucket refuses
  // parts that differ in size but the last, as R2 does.
  let seed = 1;
  const noisy = Array.from({ length: 20_000 }, () => String.fromCharCode(33 + ((seed = (seed * 48271) % 2147483647) % 90))).join("");
  const size = await putGzipStream(bucket, "big", stream(noisy.slice(0, 7000), noisy.slice(7000)), { contentType: "text/plain" }, 1024);
  const o = objects.get("big")!;
  assert.ok(o.bytes.length > 3 * 1024, "more than one part");
  assert.equal(size, o.bytes.length);
  assert.equal(gunzipSync(o.bytes).toString(), noisy);
  assert.equal(o.httpMetadata.contentEncoding, "gzip");

  // Exactly one part of gzip is still one put.
  const one = gzipSync("").length;
  await putGzipStream(bucket, "empty", stream(""), {}, one);
  assert.equal(gunzipSync(objects.get("empty")!.bytes).toString(), "");

  // A failing body stores nothing.
  const broken = new ReadableStream<Uint8Array>({ pull(c) { c.error(new Error("upstream broke")); } });
  await assert.rejects(putGzipStream(bucket, "broken", broken, {}, 1024), /upstream broke/);
  assert.ok(!objects.has("broken"));
});

test("acceptsGzip: by name or *, unless q=0", () => {
  for (const h of ["gzip", "br, gzip", "gzip;q=0.5", "deflate, *", "GZIP", "x-gzip"]) assert.ok(acceptsGzip(h), h);
  for (const h of [undefined, "", "identity", "br", "gzip;q=0", "*;q=0", "gzip;q=0, *"]) assert.ok(!acceptsGzip(h), String(h));
});

test("captureResponse: gzip as stored to a client that takes it, text to one that does not, a plain object as it is", async () => {
  const { bucket } = testBucket();
  await bucket.put("gz", await gzip("the log"), { httpMetadata: { contentEncoding: "gzip" } });
  await bucket.put("plain", "the old log");
  const headers = { "content-type": "text/plain; charset=utf-8" };
  const gz = captureResponse((await bucket.get("gz"))!, "gzip, br", headers);
  assert.equal(gz.headers.get("content-encoding"), "gzip");
  assert.equal(gz.headers.get("vary"), "accept-encoding");
  assert.equal(gunzipSync(new Uint8Array(await gz.arrayBuffer())).toString(), "the log");
  const text = captureResponse((await bucket.get("gz"))!, undefined, headers);
  assert.equal(text.headers.get("content-encoding"), null);
  assert.equal(text.headers.get("vary"), "accept-encoding");
  assert.equal(await text.text(), "the log");
  const plain = captureResponse((await bucket.get("plain"))!, "gzip", headers);
  assert.equal(plain.headers.get("content-encoding"), null);
  assert.equal(plain.headers.get("content-type"), "text/plain; charset=utf-8");
  assert.equal(await plain.text(), "the old log");
});
