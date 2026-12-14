import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, rmSync, symlinkSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { installWebTiming, rotatingWriter, routeLookup } from "../src/lib/web-timing.ts";
import { physicalUnit } from "../src/lib/web-unit.ts";

const root = mkdtempSync(join(tmpdir(), "timing-"));
const manifest = { "/page": "", "/login/page": "", "/api/eqn-news/[id]/route": "" };
const server = createServer((req, res) => {
  if (req.url.includes("error")) res.statusCode = 500;
  res.write("first");
  setTimeout(() => req.url.includes("abort") ? res.destroy() : res.end("last"), 45);
});
try {
  if (process.platform === "linux") {
    symlinkSync("hub-3001", join(root, "live"));
    assert.equal(physicalUnit("signal-hub-web", join(root, "live")), "signal-hub-web-green");
    assert.equal(physicalUnit("signal-hub-web-push", join(root, "live")), "signal-hub-web-push");
  }
  assert.equal(routeLookup(manifest)("/?token"), "/");
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = String(server.address().port);
  await installWebTiming(root, port, manifest);
  for (const path of ["/login?secret", "/api/eqn-news/secret?key=secret", "/login?error", "/login?abort", "/secret"]) {
    const response = await fetch("http://127.0.0.1:" + port + path, { headers: { Cookie: "secret", Authorization: "secret" } });
    await response.text().catch(() => {});
  }
  const log = readFileSync(join(root, port + ".jsonl"), "utf8");
  assert.doesNotMatch(log, /secret|Cookie|Authorization|\?/);
  const rows = log.trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(rows.map(row => row.path), ["/login", "/api/eqn-news/[id]"]);
  assert.ok(rows.every(row => row.ms >= 35 && row.status === 200));
  const file = join(root, "sample");
  const write = rotatingWriter(file, 6);
  await Promise.all(["11", "22", "33", "44", "55"].map(v => write(v + "\n")));
  assert.equal(readFileSync(file + ".1", "utf8"), "33\n44\n");
  assert.equal(readFileSync(file, "utf8"), "55\n");
  assert.equal(readdirSync(root).filter(s => s.startsWith("sample")).length, 2);
  mkdirSync(join(root, ".next/server"), { recursive: true });
  writeFileSync(join(root, ".next/server/app-paths-manifest.json"), JSON.stringify(manifest));
  const values = Array.from({ length: 20 }, (_, i) => JSON.stringify({ path: "/login", status: 200, ms: 20 - i }));
  writeFileSync(file, [...values, '{"path":"/secret","status":200,"ms":5}', "bad"].join("\n"));
  const run = spawnSync(process.execPath, ["--experimental-strip-types", fileURLToPath(new URL("./web-percentiles.mjs", import.meta.url)), file], { cwd: root, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /\/login\t20\t10\t19/);
  assert.doesNotMatch(run.stdout + run.stderr, /secret/);
  assert.match(run.stderr, /skipped 2/);
} finally {
  server.close();
  rmSync(root, { recursive: true, force: true });
}
