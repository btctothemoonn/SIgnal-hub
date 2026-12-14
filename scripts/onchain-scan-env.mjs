// Settings file of the independent scanner (~/.config/signal-hub/onchain-scan.env, or ONCHAIN_SCAN_ENV_FILE), shared
// by the worker and the usage command so both always open the same database. Existing variables win.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export function loadScanEnv(env = process.env) {
  const path = env.ONCHAIN_SCAN_ENV_FILE?.trim() || join(env.HOME?.trim() || homedir(), ".config", "signal-hub", "onchain-scan.env");
  try {
    for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
      const t = line.trim();
      if (!t || t.startsWith("#") || !t.includes("=")) continue;
      const key = t.slice(0, t.indexOf("=")).trim();
      if (!env[key]) env[key] = t.slice(t.indexOf("=") + 1).trim().replace(/^["']|["']$/g, "");
    }
    return path;
  } catch { return null; }
}
