// RPC metering for the independent scanner: every JSON-RPC request is priced in compute units before it is sent.
// A UTC-day hard cap and a consecutive-failure breaker stop all calls; block-header lookups have their own daily cap.
// Every call (and every refusal) lands in rpc_usage / usage_events, so a day's spend can be read back at any time.
import type { ProbeChain } from "./altcoin-probe-types.ts";
import type { FetchLike } from "./altcoin-probe-chain.ts";
import { DEFAULT_METHOD_CU, METHOD_CU, USD_PER_MILLION_CU, type ScanBudget } from "./onchain-scan-config.ts";
import { utcDay, type ScanStore } from "./onchain-scan-store.ts";

export class ScanBudgetError extends Error {
  readonly code: "cap" | "breaker" | "header_cap";
  constructor(code: "cap" | "breaker" | "header_cap", message: string) {
    super(message);
    this.code = code;
  }
}

export type BreakerState = { until: number; reason: string; openedAt: number } | null;

const HEADER_METHOD = "eth_getBlockByNumber";
const nextUtcMidnight = (ms: number) => Math.floor(ms / 86_400_000) * 86_400_000 + 86_400_000;

export function methodCu(method: string) {
  return METHOD_CU[method] ?? DEFAULT_METHOD_CU;
}

/** Methods inside one HTTP JSON-RPC body (single call or batch array). Batch items are billed one by one. */
export function rpcMethods(body: unknown): string[] {
  if (typeof body !== "string") return [];
  try {
    const parsed = JSON.parse(body) as { method?: unknown } | { method?: unknown }[];
    const list = Array.isArray(parsed) ? parsed : [parsed];
    return list.map((p) => (typeof p?.method === "string" ? p.method : "unknown"));
  } catch { return []; }
}

export class RpcMeter {
  private store: ScanStore;
  private budget: ScanBudget;
  private now: () => number;
  constructor(store: ScanStore, budget: ScanBudget, now: () => number = Date.now) {
    this.store = store; this.budget = budget; this.now = now;
  }

  breaker(): BreakerState {
    const raw = this.store.meta("breaker");
    const state = raw ? JSON.parse(raw) as BreakerState : null;
    return state && state.until > this.now() ? state : null;
  }

  private event(chain: string, kind: string, detail: string) {
    this.store.db.prepare("INSERT INTO usage_events (at_ms, chain, kind, detail) VALUES (?,?,?,?)").run(this.now(), chain, kind, detail.slice(0, 300));
  }

  private open(chain: string, until: number, reason: string) {
    this.store.setMeta("breaker", JSON.stringify({ until, reason, openedAt: this.now() }));
    this.event(chain, "breaker_open", `${reason}; until ${new Date(until).toISOString()}`);
  }

  private record(chain: string, method: string, calls: number, cu: number, column: "calls" | "blocked") {
    this.store.db.prepare(`INSERT INTO rpc_usage (day, chain, method, calls, cu, blocked) VALUES (?,?,?,?,?,?)
      ON CONFLICT (day, chain, method) DO UPDATE SET calls=calls+excluded.calls, cu=cu+excluded.cu, blocked=blocked+excluded.blocked`)
      .run(utcDay(this.now()), chain, method, column === "calls" ? calls : 0, column === "calls" ? cu : 0, column === "blocked" ? calls : 0);
  }

  todayCu() {
    const r = this.store.db.prepare("SELECT COALESCE(SUM(cu),0) AS cu FROM rpc_usage WHERE day=?").get(utcDay(this.now())) as { cu: number };
    return Number(r.cu);
  }

  todayHeaders() {
    const r = this.store.db.prepare("SELECT COALESCE(SUM(calls),0) AS n FROM rpc_usage WHERE day=? AND method=?").get(utcDay(this.now()), HEADER_METHOD) as { n: number };
    return Number(r.n);
  }

  /** Log (once per UTC day and chain) that exact block times stopped because the header cap was reached. */
  noteHeaderCap(chain: string) {
    const start = Math.floor(this.now() / 86_400_000) * 86_400_000;
    const seen = this.store.db.prepare("SELECT 1 FROM usage_events WHERE kind='header_cap' AND chain=? AND at_ms>=?").get(chain, start);
    if (!seen) this.event(chain, "header_cap", `daily header cap ${this.budget.dailyHeaderCalls} reached; later times are interpolated`);
  }

  /** Headers still allowed today (callers interpolate times once this reaches zero). */
  headersLeft() { return Math.max(0, this.budget.dailyHeaderCalls - this.todayHeaders()); }

  /** Price and admit one HTTP request; throws ScanBudgetError (and records the refusal) when it must not be sent. */
  reserve(chain: ProbeChain, methods: readonly string[]) {
    const list = methods.length ? methods : ["unknown"];
    const block = (code: ScanBudgetError["code"], message: string) => {
      for (const m of list) this.record(chain, m, 1, 0, "blocked");
      throw new ScanBudgetError(code, message);
    };
    const open = this.breaker();
    if (open) block("breaker", `RPC breaker open until ${new Date(open.until).toISOString()} (${open.reason})`);
    const headers = list.filter((m) => m === HEADER_METHOD).length;
    if (headers && this.todayHeaders() + headers > this.budget.dailyHeaderCalls) {
      this.noteHeaderCap(chain);
      block("header_cap", `daily block-header cap ${this.budget.dailyHeaderCalls} reached`);
    }
    const cu = list.reduce((sum, m) => sum + methodCu(m), 0);
    const used = this.todayCu();
    if (used + cu > this.budget.dailyCu) {
      this.open(chain, nextUtcMidnight(this.now()), `daily CU cap ${this.budget.dailyCu} reached (used ${used})`);
      block("cap", `daily RPC budget used up (${used}/${this.budget.dailyCu} CU)`);
    }
    const counts = new Map<string, number>();
    for (const m of list) counts.set(m, (counts.get(m) ?? 0) + 1);
    for (const [m, n] of counts) this.record(chain, m, n, n * methodCu(m), "calls");
  }

  failure(chain: ProbeChain, methods: readonly string[], detail: string) {
    for (const m of methods.length ? methods : ["unknown"]) {
      this.store.db.prepare("UPDATE rpc_usage SET failures=failures+1 WHERE day=? AND chain=? AND method=?").run(utcDay(this.now()), chain, m);
    }
    const streak = Number(this.store.meta("failureStreak") ?? 0) + 1;
    this.store.setMeta("failureStreak", String(streak));
    if (streak >= this.budget.failureThreshold && !this.breaker()) {
      this.open(chain, this.now() + this.budget.cooldownMs, `${streak} consecutive RPC failures (last: ${detail})`);
      this.store.setMeta("failureStreak", "0");
    }
  }

  success() {
    if (this.store.meta("failureStreak") !== "0") this.store.setMeta("failureStreak", "0");
  }

  /** Today's usage for the log command and the pushed status. */
  status() {
    const day = utcDay(this.now());
    const rows = this.store.db.prepare("SELECT chain, method, calls, cu, failures, blocked FROM rpc_usage WHERE day=? ORDER BY chain, method").all(day) as
      { chain: string; method: string; calls: number; cu: number; failures: number; blocked: number }[];
    const byChain: Record<string, { calls: number; cu: number; failures: number; blocked: number }> = {};
    for (const r of rows) {
      const c = byChain[r.chain] ?? { calls: 0, cu: 0, failures: 0, blocked: 0 };
      c.calls += Number(r.calls); c.cu += Number(r.cu); c.failures += Number(r.failures); c.blocked += Number(r.blocked);
      byChain[r.chain] = c;
    }
    const cu = rows.reduce((s, r) => s + Number(r.cu), 0);
    return {
      day, cu, capCu: this.budget.dailyCu, usd: (cu / 1e6) * USD_PER_MILLION_CU,
      headerCalls: this.todayHeaders(), headerCap: this.budget.dailyHeaderCalls,
      byChain, breaker: this.breaker(),
      methods: rows.map((r) => ({ ...r, calls: Number(r.calls), cu: Number(r.cu), failures: Number(r.failures), blocked: Number(r.blocked) })),
    };
  }
}

/** A fetch that goes through the meter. Transport errors, HTTP errors and 429s count towards the breaker. */
export function meteredFetch(base: FetchLike, meter: RpcMeter, chain: ProbeChain): FetchLike {
  return (async (input: Parameters<FetchLike>[0], init?: Parameters<FetchLike>[1]) => {
    const methods = rpcMethods(init?.body);
    meter.reserve(chain, methods);
    let response: Response;
    try {
      response = await base(input, init);
    } catch (error) {
      meter.failure(chain, methods, error instanceof Error ? error.message : String(error));
      throw error;
    }
    if (!response.ok) meter.failure(chain, methods, `HTTP ${response.status}`);
    else meter.success();
    return response;
  }) as FetchLike;
}
