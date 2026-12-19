import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";

test("LA one-shot supervisor and validator, isolated fake bridge", {
  skip: process.platform !== "linux",
}, () => {
  const result = spawnSync("python3", ["-I", "-B", "scripts/x-reader-la-once.test.py", process.execPath], {
    encoding: "utf8", timeout: 120_000,
  });
  assert.equal(result.status, 0, result.stderr || String(result.error));
});
