// Only report fixed stage labels and HTTP codes. Never log URLs, bodies or errors.
import { readFileSync } from "node:fs";
import { ADMIN_SESSION_COOKIE, createAdminSessionToken } from "../src/lib/admin-auth.ts";

async function probe(port, dir) {
  if (!["3000", "3001"].includes(port)) return "invalid slot";
  let stage = "release marker";
  let timeout;
  try {
    const expected = readFileSync(dir + "/.release-commit", "utf8").trim();
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(expected)) return "invalid release marker";
    stage = "auth configuration";
    process.loadEnvFile(dir + "/.env.local");
    const cookie = ADMIN_SESSION_COOKIE + "=" + createAdminSessionToken();
    const base = "http://127.0.0.1:" + port;
    timeout = AbortSignal.timeout(4000);
    const options = { signal: timeout, redirect: "manual" };
    stage = "version request";
    const response = await fetch(base + "/api/deployment-version", { ...options, headers: { cookie } });
    if (response.status !== 200) return "version HTTP " + response.status;
    stage = "version JSON";
    if ((await response.json())?.version !== expected) return "version mismatch";
    stage = "login request";
    const login = await fetch(base + "/login", options);
    if (login.status !== 200) return "login HTTP " + login.status;
    if (!(await login.text()).includes("</html>")) return "incomplete login HTML";
  } catch {
    return stage + (timeout?.aborted ? " timeout" : " failed");
  }
}
const reason = await probe(process.argv[2], process.argv[3]);
if (reason) {
  console.error("Web probe:", reason);
  process.exitCode = 1;
}
