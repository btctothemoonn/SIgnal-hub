import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { EnvLike } from "./important-push-types.ts";

const MIN_SECRET = 6;
const PUBLIC_SEGMENT = /^(?:eth|ethereum|bsc|bnb|base|mainnet|testnet|api|rpc|jsonrpc|ogrpc|public|ws|wss|v\d+)$/i;

function firstLine(path?: string) {
  try { return path && readFileSync(path, "utf8").split(/\r?\n/, 1)[0].trim(); } catch { return ""; }
}

function decoded(value: string) {
  try { return decodeURIComponent(value); } catch { return value; }
}

// Apply heuristics only to unknown strings. Exact configured credentials take priority.
function looksLikeKey(value: string) {
  if (/^0x[0-9a-f]+$/i.test(value) || /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/.test(value)) return false;
  return (/[A-Za-z]/.test(value) && /\d/.test(value)) || new Set(value).size >= 16;
}

/** Also catch providers echoing just the credential, without its URL. Never used for endpoint selection. */
export function rpcSecrets(env: EnvLike = process.env, endpoints: readonly string[] = []) {
  const values = new Set<string>();
  function add(secret?: string) {
    if (!secret || secret.length < MIN_SECRET) return;
    values.add(secret);
    try { values.add(encodeURIComponent(secret)); } catch { /* malformed Unicode: keep the original */ }
  }
  try {
    add(env.ALCHEMY_API_KEY?.trim());
    add(env.DRPC_API_KEY?.trim());
    add(env.DRPC_KEY?.trim());
    let dir: string | undefined;
    try { dir = join(env.HOME?.trim() || homedir(), ".config", "signal-hub"); } catch { /* no home directory */ }
    add(firstLine(env.ONCHAIN_SCAN_ALCHEMY_KEY_FILE?.trim() || env.ALCHEMY_KEY_FILE?.trim() || (dir && join(dir, "alchemy-key"))));
    add(firstLine(env.ONCHAIN_SCAN_DRPC_KEY_FILE?.trim() || env.DRPC_KEY_FILE?.trim() || (dir && join(dir, "drpc-key"))));

    const urls = new Set(endpoints);
    for (const name of Object.keys(env)) {
      if (!/^(WATCH_COIN|PROBE|ONCHAIN_SCAN)_.+_RPC$/.test(name)) continue;
      const value = env[name];
      if (!value) continue;
      for (const endpoint of value.trim().split(/[\s,]+/)) urls.add(endpoint);
    }
    for (const endpoint of urls) {
      add(endpoint);
      const url = URL.parse(endpoint);
      if (!url) continue;
      add(decoded(url.username));
      add(decoded(url.password));
      const path = url.pathname.split("/").filter(Boolean).map(decoded);
      path.forEach((segment, i) => {
        if (PUBLIC_SEGMENT.test(segment)) return;
        const keyPosition = /^v[23]$/i.test(path[i - 1])
          || (path[i - 2] === "v1" && path[i - 1] === "rpc")
          || (i === 1 && /(?:^|\.)ankr\.com$/i.test(url.hostname));
        if (keyPosition || looksLikeKey(segment)) add(segment);
      });
      for (const [key, token] of url.searchParams) {
        if (/key|token|auth|secret/i.test(key)) add(token);
      }
    }
  } catch { /* Retain what was available. Logging must not interrupt a worker or RPC retry. */ }
  return [...values];
}

// Match an entire URL before decoding: encoded separators in userinfo are not authority boundaries.
// A wrapped path can continue with a token on the next line. Comma-separated endpoint lists keep both hosts.
const SCHEME = /(?:https?|wss?)(?::\/\/|%3a%2f%2f)/i;
const PROVIDER = /(?<![\w.-])(?:[\w-]+\.)*(?:ankr\.com|blockpi\.network|alchemy\.com|drpc\.org|publicnode\.com)(?::\d+)?(?=[/?#]|%2f|%3f)/i;
const URL_IN_TEXT = new RegExp(
  "(?:" + SCHEME.source + "|" + PROVIDER.source + ")" +
  "(?:(?!," + SCHEME.source + ")[^\\s\"<>\\x60，。；）】])+" +
  "(?:\\r?\\n[ \\t]*(?!https?:|wss?:)[\\w+=-]+)*", "gi",
);

function diagnosticUrl(match: string) {
  // An apostrophe may be inside the password. Only strip punctuation at the very end.
  let end = match.length;
  while (end && /['),.;:\]}]/.test(match[end - 1])) end--;
  const raw = match.slice(0, end).split(/\r?\n/, 1)[0];
  const bare = raw.search(SCHEME) !== 0;
  const source = bare ? "https://" + raw : raw;
  let url = URL.parse(/^(?:https?|wss?)%3a/i.test(raw) ? decoded(raw) : source);
  // A portless IPv6 literal ends in its own closing bracket.
  if (!url && match[end] === "]") {
    url = URL.parse(source + "]");
    if (url) end++;
  }
  return (url ? (bare ? url.host : url.origin) : "***") + match.slice(end);
}

function maskText(text: string, known: string[]) {
  for (const secret of known) text = text.replaceAll(secret, "***");
  return text
    .replace(/((?:key|token|auth|secret)(?:=|%3d|\\u003d))[^&\s"']+/gi, "$1***")
    .replace(/(\/(?:v[23]|v1\/rpc)\/)[A-Za-z0-9_-]+/gi, "$1***")
    .replace(/([A-Za-z0-9_+-]{24,})={0,2}/g, (match, token) => looksLikeKey(token) ? "***" : match);
}

/** Sanitize before truncating. Keep diagnostic hosts out of the token matcher. */
export function redactRpcError(error: unknown, secrets?: readonly (string | null | undefined)[]) {
  try {
    const message = error instanceof Error ? error.message : String(error);
    const text = message.replace(/\\(?:\/|u002f)/gi, "/");
    const known = (secrets ?? rpcSecrets()).filter((s): s is string => !!s && s.length >= MIN_SECRET)
      .sort((a, b) => b.length - a.length);
    let result = "", start = 0;
    for (const match of text.matchAll(URL_IN_TEXT)) {
      result += maskText(text.slice(start, match.index), known) + diagnosticUrl(match[0]);
      start = match.index + match[0].length;
    }
    return result + maskText(text.slice(start), known);
  } catch { return "[redaction failed]"; }
}

/** Do not pass on the original stack or cause: either may contain the request URL. */
export function redactedRpcException(error: unknown, env: EnvLike, endpoints: readonly string[]) {
  const secrets = rpcSecrets(env, endpoints);
  const clean = new Error(redactRpcError(error, secrets));
  try {
    if (error instanceof Error && typeof error.name === "string") clean.name = redactRpcError(error.name, secrets);
  } catch { /* keep the default name if the getter fails */ }
  return clean;
}
