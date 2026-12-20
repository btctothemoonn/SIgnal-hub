import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { EnvLike } from "./important-push-types.ts";

const MIN_SECRET = 6;
const PUBLIC_SEGMENT = /^(?:eth|ethereum|bsc|bnb|base|mainnet|testnet|api|rpc|jsonrpc|ogrpc|public|ws|wss|v\d+)$/i;

// A broken env getter, unreadable file or missing home must not disable independent sources.
function available<T>(read: () => T) {
  try { return read(); } catch { return undefined; }
}

function firstLine(path?: string) {
  return path && available(() => readFileSync(path, "utf8").split(/\r?\n/, 1)[0].trim());
}

function decoded(value: string) {
  return available(() => decodeURIComponent(value)) ?? value;
}

// Exact diagnostic names only. Never exempt a path segment from credential discovery.
const DIAGNOSTIC_ERROR_NAMES = new Set([
  "TransactionNotFoundError", "TimeoutError", "AbortError", "TypeError", "RangeError", "SyntaxError", "FetchError", "RpcError",
  "AiProvidersBlockedError", "BinanceConfigError", "BinanceNetworkError", "BinanceUpstreamError", "EqnUpstreamError",
  "MarketAlertDeliveryError", "NewAccountRateLimit", "PushEnrollmentError", "QuotaExceededError", "ScanBudgetError",
  "TigerConfigError", "TigerSdkError", "TigerUpstreamError", "TrackedHoldingUpstreamError", "TradeHttpError",
  "ExchangeFailure", "ReaderStop", "TradeError",
]);

function isDiagnostic(value: string) {
  return /^0x[0-9a-f]+$/i.test(value) || /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/.test(value);
}

// Apply heuristics only to unknown strings. Exact configured credentials take priority.
function looksLikeKey(value: string) {
  if (isDiagnostic(value)) return false;
  if (/^[a-f0-9]{32,}$/i.test(value) || /^\d{24,}$/.test(value)) return true;
  if (value.length >= 24 && /[a-z]/.test(value) && /[A-Z]/.test(value.slice(1))) return true;
  return (/[A-Za-z]/.test(value) && /\d/.test(value)) || new Set(value).size >= 16;
}

/** Also catch providers echoing just the credential, without its URL. Never used for endpoint selection. */
export function rpcSecrets(env: EnvLike = process.env, endpoints: readonly string[] = []) {
  const values = new Set<string>();
  function add(secret?: string) {
    if (!secret || secret.length < MIN_SECRET) return;
    values.add(secret);
    const encoded = available(() => encodeURIComponent(secret));
    if (encoded && encoded !== secret) {
      values.add(encoded);
      values.add(encodeURIComponent(encoded));
    }
  }
  function addEndpoint(endpoint: string) {
    add(endpoint);
    const url = URL.parse(endpoint.search(PROVIDER) === 0 ? "https://" + endpoint : endpoint);
    if (!url) return;
    add(decoded(url.username));
    add(decoded(url.password));
    const path = url.pathname.split("/").filter(Boolean).map(decoded);
    if (/(?:^|\.)quiknode\.pro$/i.test(url.hostname)) {
      add(path.find(segment => !PUBLIC_SEGMENT.test(segment)));
    }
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

  available(() => {
    for (const endpoint of endpoints) available(() => addEndpoint(endpoint));
  });
  const setting = (name: string) => available(() => env[name]?.trim());
  for (const name of ["ALCHEMY_API_KEY", "DRPC_API_KEY", "DRPC_KEY", "ANKR_API_KEY", "RPC_ANKR_API_KEY", "RPC_LEASE_SECRET"]) add(setting(name));
  const dir = available(() => join(setting("HOME") || homedir(), ".config", "signal-hub"));
  add(firstLine(setting("ONCHAIN_SCAN_ALCHEMY_KEY_FILE") || setting("ALCHEMY_KEY_FILE") || (dir && join(dir, "alchemy-key"))));
  add(firstLine(setting("RPC_DRPC_KEY_FILE") || setting("ONCHAIN_SCAN_DRPC_KEY_FILE") || setting("DRPC_KEY_FILE") || (dir && join(dir, "drpc-key"))));
  add(firstLine(setting("RPC_ANKR_KEY_FILE") || (dir && join(dir, "ankr-key"))));
  add(firstLine(setting("RPC_LEASE_SECRET_FILE") || (dir && join(dir, "rpc-lease-secret"))));
  for (const name of available(() => Object.keys(env)) ?? []) {
    if (!/^(?:(?:WATCH_COIN|PROBE|ONCHAIN_SCAN)_.+_RPC|RPC_(?:BLOCKPI|ANKR|DRPC|PUBLICNODE)_.+_URL|RPC_DRPC_URL_TEMPLATE)$/.test(name)) continue;
    for (const endpoint of setting(name)?.split(/[\s,]+/) ?? []) available(() => addEndpoint(endpoint));
  }
  return [...values];
}

// Match each URL on its own line. Decode only its outer wrapping, never delimiters inside raw userinfo.
const SCHEME = /(?:https?|wss?)(?::\/\/|%3a%2f%2f|%253a%252f%252f)/i;
const PROVIDER = /(?<![\w.-])(?:[\w-]+\.)*(?:ankr\.com|blockpi\.(?:network|io)|alchemy\.com|drpc\.org|publicnode\.com|quiknode\.pro)(?::\d+)?(?=[/?#]|%(?:25)?(?:2f|3f))/i;
const URL_IN_TEXT = new RegExp(
  "(?:" + SCHEME.source + "|" + PROVIDER.source + ")" +
  "(?:(?!," + SCHEME.source + ")[^\\s\"<>\\x60，。；）】])+", "gi",
);

function diagnosticUrl(match: string) {
  // An apostrophe may be inside the password. Only strip punctuation at the very end.
  let end = match.length;
  while (end && /['),.;:\]}]/.test(match[end - 1])) end--;
  let raw = match.slice(0, end);
  const bare = raw.search(SCHEME) !== 0;
  const encodedShell = bare ? /^[\w.:-]+%(?:25)?(?:2f|3f)/i : /^(?:https?|wss?)%(?:25)?3a/i;
  for (let depth = 0; depth < 2 && encodedShell.test(raw); depth++) raw = decoded(raw);
  const source = bare ? "https://" + raw : raw;
  let url = URL.parse(source);
  // A portless IPv6 literal ends in its own closing bracket.
  if (!url && match[end] === "]") {
    url = URL.parse(source + "]");
    if (url) end++;
  }
  const label = (url ? (bare ? url.host : url.origin) : "***") + match.slice(end);
  const possibleWrap = url && end === match.length && (url.pathname !== "/" || url.search !== "");
  return { label, raw: raw + match.slice(end), possibleWrap };
}

// Preserve offsets and case outside percent escapes, including unrelated diagnostics.
function normalizeEscapes(text: string) {
  return text.replace(/%(?:25)?[0-9a-f]{2}/gi, escape => escape.toUpperCase());
}

function maskSecret(text: string, secret: string) {
  if (!secret.includes("%")) return text.replaceAll(secret, "***");
  if (!text.includes("%")) return text;
  const comparable = normalizeEscapes(text);
  let result = "", start = 0;
  for (let at = comparable.indexOf(secret); at >= 0; at = comparable.indexOf(secret, start)) {
    result += text.slice(start, at) + "***";
    start = at + secret.length;
  }
  return result + text.slice(start);
}

function maskText(text: string, known: string[], previous?: ReturnType<typeof diagnosticUrl>) {
  const gap = previous && /^\r?\n[ \t]*/.exec(text)?.[0];
  if (previous && gap) {
    // Only a match crossing the line break counts. Use the longest matching suffix, even
    // when the next character is a colon, period or slash rather than a word boundary.
    const rest = text.slice(gap.length);
    const joined = normalizeEscapes(previous.raw + rest);
    const boundary = previous.raw.length;
    let hidden = 0;
    for (const key of known) {
      const at = joined.lastIndexOf(key, boundary - 1);
      if (at >= 0) hidden = Math.max(hidden, at + key.length - boundary);
    }
    if (hidden > 0) text = gap + "***" + rest.slice(hidden);
    else if (previous.possibleWrap) {
      const token = /^([\w+-]+=*)(?=$|[\s,;)'"\]}])/.exec(rest)?.[0];
      if (token && token.length >= MIN_SECRET && /[a-z][A-Z]/.test(token) && /\d/.test(token)
          && !isDiagnostic(token) && !DIAGNOSTIC_ERROR_NAMES.has(token)) {
        text = gap + "***" + rest.slice(token.length);
      }
    }
  }
  for (const secret of known) text = maskSecret(text, secret);
  return text
    .replace(/((?:key|token|auth|secret)(?:=|%(?:25)?3d|\\u003d))[^&\s"']+/gi, "$1***")
    .replace(/(\/(?:v[23]|v1\/rpc)\/)[A-Za-z0-9_-]+/gi, "$1***")
    .replace(/([A-Za-z0-9_+-]{24,})={0,2}/g, (match, token) =>
      !DIAGNOSTIC_ERROR_NAMES.has(match) && looksLikeKey(token) ? "***" : match);
}

/** Sanitize before truncating. Keep diagnostic hosts out of the token matcher. */
export function redactRpcError(error: unknown, secrets?: readonly (string | null | undefined)[]) {
  try {
    const message = error instanceof Error ? error.message : String(error);
    const text = message.replace(/\\(?:\/|u002f)/gi, "/");
    const known = (secrets ?? rpcSecrets()).filter((s): s is string => !!s && s.length >= MIN_SECRET)
      .map(normalizeEscapes).sort((a, b) => b.length - a.length);
    let result = "", start = 0;
    let previous: ReturnType<typeof diagnosticUrl> | undefined;
    for (const match of text.matchAll(URL_IN_TEXT)) {
      const url = diagnosticUrl(match[0]);
      result += maskText(text.slice(start, match.index), known, previous) + url.label;
      previous = url;
      start = match.index + match[0].length;
    }
    return result + maskText(text.slice(start), known, previous);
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
