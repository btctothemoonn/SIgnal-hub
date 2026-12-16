// JSON-RPC client of the independent scanner: one node URL, every attempt metered before it is sent. Errors are
// classified so callers can tell a node problem (rate limit, HTTP error, network, timeout: these count towards the
// breaker, also when a node answers HTTP 200 with a JSON-RPC error) from an answer about the request itself (range
// too large, no state for that block, call reverted: these are normal results and do not trip the breaker).
// Phase 2's own client: nothing here depends on the phase-1 ChainReader.
import type { ProbeChain } from "./altcoin-probe-types.ts";
import type { EnvLike } from "./important-push-types.ts";
import { rpcSecrets } from "./rpc-error.ts";
import { safeMessage } from "./onchain-scan-config.ts";
import type { RpcMeter } from "./onchain-scan-meter.ts";

export type FetchLike = typeof fetch;

export type RpcErrorKind = "rate_limit" | "http" | "network" | "timeout" | "bad_response" | "rpc" | "range" | "history" | "revert";

export class RpcError extends Error {
  readonly kind: RpcErrorKind;
  readonly code: number | null;
  constructor(kind: RpcErrorKind, message: string, code: number | null = null) {
    super(message);
    this.kind = kind;
    this.code = code;
  }
  /** Node trouble worth a retry later (as opposed to an answer about the request). */
  get transient() { return this.kind === "rate_limit" || this.kind === "http" || this.kind === "network" || this.kind === "timeout" || this.kind === "bad_response" || this.kind === "rpc"; }
}

const RATE = /rate.?limit|too many requests|exceeded its compute units|capacity|throughput|request limit|daily limit/i;
const RANGE = /block range|range is too large|range too large|too many (results|logs|blocks)|more than \d+ (results|logs)|query returned more than|response size|log response|limited to a [\d,]+ (block )?range|max(imum)? (block )?range|exceeds? (the )?(max|limit)|10000|10,000/i;
const HISTORY = /missing trie|header not found|state.*(not available|pruned|unavailable)|historical state|archive|block.*not found|unknown block|old data|requires? a personal token/i;
const REVERT = /revert|invalid opcode|execution error/i;

export function classifyRpcError(code: number | null, message: string): RpcErrorKind {
  if (code === 429 || RATE.test(message)) return "rate_limit";
  if (code === 3 || REVERT.test(message)) return "revert";
  if (HISTORY.test(message)) return "history";
  if (RANGE.test(message)) return "range";
  return "rpc";
}

// Read the code first so a failing message getter cannot erase a 429 or revert.
function rpcErrorFields(error: { code?: unknown; message?: unknown }, httpError = false) {
  let code: number | null = null;
  try {
    const rawCode = error.code;
    if (typeof rawCode === "number") code = rawCode;
    const message = error.message;
    return { code, message: httpError ? String(message ?? "") : typeof message === "string" ? message : "" };
  } catch { return { code, message: "[redaction failed]" }; }
}

export type RpcReader = {
  readonly chain: ProbeChain;
  rpc<T>(method: string, params: unknown[], valid?: (result: unknown) => boolean): Promise<T>;
  latest(): Promise<number>;
};

export type ScanRpcOptions = {
  env?: EnvLike;
  /** Attempts per request for transient failures (production 1: the next tick retries; replays use more). Each is metered. */
  attempts?: number;
  timeoutMs?: number;
  backoffMs?: number;
};

export class ScanRpc implements RpcReader {
  readonly chain: ProbeChain;
  private url: string;
  private fetchImpl: FetchLike;
  private meter: RpcMeter;
  private opts: Required<ScanRpcOptions>;
  constructor(chain: ProbeChain, url: string, fetchImpl: FetchLike, meter: RpcMeter, opts: ScanRpcOptions = {}) {
    this.chain = chain; this.url = url; this.fetchImpl = fetchImpl; this.meter = meter;
    this.opts = { env: opts.env ?? process.env, attempts: Math.max(1, opts.attempts ?? 1), timeoutMs: opts.timeoutMs ?? 20_000, backoffMs: opts.backoffMs ?? 1_500 };
  }

  async latest() {
    // An unusable height counts as a failure (towards the breaker), even though the HTTP exchange itself succeeded.
    const valid = (r: unknown) => typeof r === "string" && Number.isSafeInteger(Number(r)) && Number(r) > 0;
    return Number(await this.rpc<string>("eth_blockNumber", [], valid));
  }

  /** `valid` (optional) checks the result before it counts as a success; a failed check is a bad_response failure. */
  async rpc<T>(method: string, params: unknown[], valid?: (result: unknown) => boolean): Promise<T> {
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method, params });
    let last: RpcError | null = null;
    for (let attempt = 0; attempt < this.opts.attempts; attempt++) {
      if (attempt) await new Promise((r) => setTimeout(r, this.opts.backoffMs * attempt));
      this.meter.reserve(this.chain, [method]);
      try {
        return await this.once<T>(method, body, valid);
      } catch (error) {
        if (!(error instanceof RpcError) || !error.transient) throw error;
        last = error;
      }
    }
    throw last ?? new RpcError("network", `${this.chain} ${method}: no attempt made`);
  }

  private fail(method: string, kind: RpcErrorKind, category: string, code: number | null = null, detail = ""): RpcError {
    this.meter.failure(this.chain, [method], category, kind);
    return new RpcError(kind, `${this.chain} ${method} ${category}${detail ? `: ${detail}` : ""}`, code);
  }

  private answer(method: string, error: { code?: unknown; message?: unknown }): RpcError {
    const { code, message } = rpcErrorFields(error);
    const kind = classifyRpcError(code, message);
    const detail = safeMessage(message, rpcSecrets(this.opts.env, [this.url])).slice(0, 120);
    if (kind === "rate_limit" || kind === "rpc") return this.fail(method, kind, `rpc ${code ?? "error"}`, code, detail);
    this.meter.success();
    return new RpcError(kind, `${this.chain} ${method} ${kind}: ${detail}`, code);
  }

  private async once<T>(method: string, body: string, valid?: (result: unknown) => boolean): Promise<T> {
    let res: Response;
    try {
      res = await this.fetchImpl(this.url, { method: "POST", headers: { "content-type": "application/json" }, body, signal: AbortSignal.timeout(this.opts.timeoutMs) });
    } catch (error) {
      const timeout = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
      throw this.fail(method, timeout ? "timeout" : "network", timeout ? "timeout" : "network error");
    }
    type Body = { result?: unknown; error?: { code?: unknown; message?: unknown } };
    let json: Body | null;
    try { json = await res.json() as Body | null; } catch { json = null; }
    if (!res.ok) {
      // Some nodes answer a range refusal with HTTP 400 and a JSON-RPC error body: that is an answer, not an outage.
      if (json?.error && res.status !== 429) {
        const { code, message } = rpcErrorFields(json.error, true);
        const kind = classifyRpcError(code, message);
        if (kind === "range" || kind === "history" || kind === "revert") throw this.answer(method, json.error);
      }
      throw this.fail(method, res.status === 429 ? "rate_limit" : "http", `HTTP ${res.status}`, res.status);
    }
    if (!json || typeof json !== "object") throw this.fail(method, "bad_response", "bad JSON");
    if (json.error) throw this.answer(method, json.error);
    if (!("result" in json)) throw this.fail(method, "bad_response", "no result");
    if (valid && !valid(json.result)) throw this.fail(method, "bad_response", method === "eth_blockNumber" ? "bad height" : "bad result");
    this.meter.success(this.chain);
    return json.result as T;
  }
}
