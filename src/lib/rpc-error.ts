import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { EnvLike } from "./important-push-types.ts";

function firstLine(path: string) {
  try { return readFileSync(path, "utf8").split(/\r?\n/, 1)[0].trim(); } catch { return ""; }
}

/** Also catch providers echoing just the credential, without its URL. Never used for endpoint selection. */
export function rpcSecrets(env: EnvLike = process.env, endpoints: readonly string[] = []) {
  const dir = join(env.HOME?.trim() || homedir(), ".config", "signal-hub");
  const values = new Set([
    env.ALCHEMY_API_KEY?.trim(), env.DRPC_API_KEY?.trim(), env.DRPC_KEY?.trim(),
    firstLine(env.ONCHAIN_SCAN_ALCHEMY_KEY_FILE?.trim() || env.ALCHEMY_KEY_FILE?.trim() || join(dir, "alchemy-key")),
    firstLine(env.ONCHAIN_SCAN_DRPC_KEY_FILE?.trim() || env.DRPC_KEY_FILE?.trim() || join(dir, "drpc-key")),
  ]);
  const urls = new Set(endpoints);
  for (const [name, value] of Object.entries(env)) {
    if (!value || !/^(WATCH_COIN|PROBE|ONCHAIN_SCAN)_.+_RPC$/.test(name)) continue;
    for (const endpoint of value.trim().split(/[\s,]+/)) urls.add(endpoint);
  }
  for (const endpoint of urls) {
    values.add(endpoint);
    const url = URL.parse(endpoint);
    if (!url) continue;
    values.add(url.username);
    values.add(url.password);
    const tail = url.pathname.split("/").filter(Boolean).at(-1);
    if (tail && !/^(eth|bsc|base|rpc|ogrpc|v\d+)$/i.test(tail)) values.add(tail);
    for (const [key, token] of url.searchParams) {
      if (/key|token|auth|secret/i.test(key)) values.add(token);
    }
  }
  return [...values];
}

// URL lists can be comma-separated. An apostrophe can occur inside userinfo or the path.
const URL_IN_TEXT = /((?:https?|wss?):\/\/(?:(?!,(?:https?|wss?):\/\/)[^\s"<>\x60，。；）】])+)/gi;

/** Sanitize before truncating. Keep URLs separate so token masking cannot destroy a long diagnostic host. */
export function redactRpcError(error: unknown, secrets: readonly (string | null | undefined)[] = rpcSecrets()) {
  const text = error instanceof Error ? error.message : String(error);
  const known = secrets.filter((s): s is string => !!s).sort((a, b) => b.length - a.length);
  return text.split(URL_IN_TEXT).map((part, index) => {
    if (index % 2) {
      const url = URL.parse(part.replace(/['),.;:]+$/, ""));
      return url ? url.origin : "***";
    }
    for (const secret of known) part = part.replaceAll(secret, "***");
    return part
      .replace(/((?:key|token|auth|secret)=)[^&\s"']+/gi, "$1***")
      .replace(/(\/v[23]\/)[A-Za-z0-9_-]+/g, "$1***")
      .replace(/[A-Za-z0-9_+-]{24,}=*/g, "***");
  }).join("");
}
