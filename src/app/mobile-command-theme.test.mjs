import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("./globals.css", import.meta.url), "utf8");

assert.match(source, /--background:\s*#f2f3ef;/);
assert.match(source, /--panel:\s*#ffffff;/);
assert.match(source, /--accent:\s*#4d7c0f;/);
assert.match(source, /--success:\s*#15803d;/);
assert.match(source, /html\.dark\s*\{[\s\S]*--background:\s*#14161a;/);
assert.match(source, /html\.dark\s*\{[\s\S]*--panel:\s*#1d2026;/);
assert.match(source, /html\.dark\s*\{[\s\S]*--accent:\s*#c6f432;/);
assert.match(source, /html\.dark\s*\{[\s\S]*--success:\s*#4ade80;/);
assert.match(source, /--workspace-canvas:/);
assert.match(source, /--workspace-rail:/);
assert.match(source, /--brand:\s*#c6f432;/);
assert.doesNotMatch(source, /radial-gradient/);
assert.doesNotMatch(source, /#f7f0e6|#111817|#131c1a/);

console.log("ok - mobile command theme tokens");
