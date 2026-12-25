// For CI: writes DIR/datapackage.json, what GET /data/datapackage.json answers when DIR is the bucket, with the
// address of each file made relative, so that a validator reads the files in DIR. DIR is what
// `package_changes.py --selftest DIR` leaves. README, "Data catalog".
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import app, { PUBLIC_HOST } from "../src/index.ts";

const dir = process.argv[2];
const BUCKET = { get: async (key: string) => (existsSync(join(dir, key)) ? new Response(readFileSync(join(dir, key))) : null) };
// Nothing here queries the database.
const res = await app.request("/data/datapackage.json", {}, { BUCKET, HYPERDRIVE: { connectionString: "postgres://localhost/none" } });
if (res.status !== 200) throw new Error(`${res.status} ${await res.text()}`);
writeFileSync(join(dir, "datapackage.json"), (await res.text()).replaceAll(`https://${PUBLIC_HOST}/data/`, ""));
