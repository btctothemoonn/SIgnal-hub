// Direct loopback only. Never forward a session token across a redirect.
import { readFileSync } from "node:fs";
import { ADMIN_SESSION_COOKIE, createAdminSessionToken } from "../src/lib/admin-auth.ts";

const [port, dir] = process.argv.slice(2);
if (!["3000", "3001"].includes(port)) throw new Error("Invalid web slot");
const expected = readFileSync(dir + "/.release-commit", "utf8").trim();
if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(expected)) throw new Error("Invalid release marker");
process.loadEnvFile(dir + "/.env.local");
const cookie = ADMIN_SESSION_COOKIE + "=" + createAdminSessionToken();
const base = "http://127.0.0.1:" + port;
const options = { signal: AbortSignal.timeout(4000), redirect: "error" };
try {
  const response = await fetch(base + "/api/deployment-version", { ...options, headers: { cookie } });
  if (response.status !== 200 || (await response.json()).version !== expected) throw new Error();
  const login = await fetch(base + "/login", options);
  if (login.status !== 200 || !(await login.text()).includes("</html>")) throw new Error();
} catch {
  console.error("Web probe failed", port, expected.slice(0, 12));
  process.exitCode = 1;
}
