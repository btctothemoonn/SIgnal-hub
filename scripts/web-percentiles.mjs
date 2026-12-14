import { createReadStream, readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { routeLookup } from "../src/lib/web-timing.ts";

const lookup = routeLookup(JSON.parse(readFileSync(".next/server/app-paths-manifest.json", "utf8")));
const groups = new Map();
let skipped = 0;
if (!process.argv[2]) throw new Error("Pass one or more web timing log files");
for (const file of new Set(process.argv.slice(2))) {
  for await (const line of createInterface({ input: createReadStream(file) })) {
    try {
      const { path, ms, status } = JSON.parse(line);
      if (!Number.isFinite(ms) || ms < 0 || !Number.isInteger(status) || status < 200 || status >= 300 ||
          typeof path !== "string" || lookup(path) !== path) { skipped++; continue; }
      if (!groups.has(path)) groups.set(path, []);
      groups.get(path).push(ms);
    } catch { skipped++; }
  }
}
console.log("path\tn\tp50_ms\tp95_ms");
for (const path of [...groups.keys()].sort()) {
  const values = groups.get(path).sort((a, b) => a - b);
  const at = p => values[Math.ceil(values.length * p / 100) - 1];
  console.log([path, values.length, at(50), at(95)].join("\t"));
}
console.error("skipped", skipped);
