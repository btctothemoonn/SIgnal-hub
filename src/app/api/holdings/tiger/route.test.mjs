import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";

const asModule = text => "data:text/javascript;base64," + Buffer.from(text).toString("base64");
const cacheModule = asModule(`
  export const calls = [];
  export const data = { snapshot: { updatedAt: "latest" }, equityHistory: ["snapshot point"] };
  let disk = data, history = [];
  export function setDisk(value) { disk = value; }
  export function setHistory(value) { history = value; }
  export async function readPersistedTigerHoldingData() { calls.push("disk"); return disk; }
  export async function readPersistedTigerEquityHistory() { return history; }
  export async function getCachedTigerHoldingData({force}) { calls.push(force ? "force" : "normal"); return data; }
  export function invalidateCachedTigerHoldingData() {}
`);
const errors = asModule("export class TigerConfigError extends Error {} export class TigerSdkError extends Error {} export class TigerUpstreamError extends Error {}");
const source = readFileSync(new URL("./route.ts", import.meta.url), "utf8");
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText
  .replace('"next/server"', JSON.stringify(asModule("export const NextResponse = Response;")))
  .replace('"@/lib/tiger-holdings"', JSON.stringify(errors))
  .replace('"@/lib/tiger-holdings-cache"', JSON.stringify(cacheModule));
const { GET } = await import(asModule(compiled));
const { calls, data, setDisk, setHistory } = await import(cacheModule);
const get = query => GET(new Request("https://example.test/api/holdings/tiger" + query));

assert.deepEqual(await (await get("?cacheOnly=1")).json(), { success: true, ...data });
assert.deepEqual(calls.splice(0), ["disk"]);
setHistory(["newer history"]);
assert.deepEqual((await (await get("?cacheOnly=1")).json()).equityHistory, ["newer history"]);
setDisk(null);
const missing = await get("?cacheOnly=1");
assert.equal(missing.status, 503);
assert.equal((await missing.json()).success, false);
assert.deepEqual(calls.splice(0), ["disk", "disk"]);
for (const query of ["", "?refresh=1", "?cacheOnly=1&refresh=1"]) assert.equal((await get(query)).status, 200);
assert.deepEqual(calls, ["normal", "force", "force"]);
console.log("ok - Tiger cache-only reads use disk, including on a cache miss");
