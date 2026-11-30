import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("./globals.css", import.meta.url), "utf8");

assert.match(source, /--background:\s*#f7f8fb;/);
assert.match(source, /--panel:\s*#ffffff;/);
assert.match(source, /--accent:\s*#4f46e5;/);
assert.match(source, /--success:\s*#059669;/);
assert.match(source, /html\.dark\s*\{[\s\S]*--background:\s*#0d0e12;/);
assert.match(source, /html\.dark\s*\{[\s\S]*--panel:\s*#14161e;/);
assert.match(source, /html\.dark\s*\{[\s\S]*--accent:\s*#818cf8;/);
assert.match(source, /html\.dark\s*\{[\s\S]*--success:\s*#34d399;/);
assert.match(source, /--workspace-canvas:/);
assert.match(source, /--workspace-rail:/);
assert.match(source, /linear-gradient\(180deg,\s*#fbfcfe 0%,\s*#f7f8fb 48%,\s*#f1f3f8 100%\)/);
assert.doesNotMatch(source, /radial-gradient/);
assert.doesNotMatch(source, /#f7f0e6|#111817|#131c1a/);

console.log("ok - mobile command theme tokens");
