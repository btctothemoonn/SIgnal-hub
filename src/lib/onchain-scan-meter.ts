// RPC metering for the independent scanner: every JSON-RPC request is priced in compute units before it is sent.
// A UTC-day cap, a UTC-month cap and a consecutive-failure breaker stop all calls; block-header lookups have their own
// daily cap. Every call (and every refusal) lands in rpc_usage / usage_events, so a day's spend can be read back.
//
// - The clock is read per request, so a run that crosses UTC midnight bills the new day from its first new request.
// - Check-and-record is one BEGIN IMMEDIATE transaction: two processes on the same DB (a stray `--once` next to the
//   service) cannot both pass the check for the last units of the budget.
// - Failure reasons are categories ("HTTP 429", "rpc 429", "network", "timeout"), never raw error text, and are passed
//   through safeMessage before they are stored.
import type { ProbeChain } from "./altcoin-probe-types.ts";
import { DEFAULT_METHOD_CU, METHOD_CU, safeMessage, USD_PER_MILLION_CU, type ScanBudget } from "./onchain-scan-config.ts";
import { utcDay, type ScanStore } from "./onchain-scan-store.ts";

export class ScanBudgetError extends Error {
  readonly code: "cap" | "month_cap" | "breaker" | "header_cap";
  constructor(code: ScanBudgetError["code"], message: string) {
    super(message);
    this.code = code;
  }
}

export type BreakerState = { until: number; reason: string; openedAt: number } | null;

const HEADER_METHOD = "eth_getBlockByNumber";
const DAY = 86_400_000;
const nextUtcMidnight = (ms: number) => Math.floor(ms / DAY) * DAY + DAY;
const nextUtcMonth = (ms: number) => { const d = new Date(ms); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1); };
const utcMonth = (ms: number) => new Date(ms).toISOString().slice(0, 7);

export function methodCu(method: string) {
  return METHOD_CU[method] ?? DEFAULT_METHOD_CU;
}

export class RpcMeter {
  private store: ScanStore;
  private budget: ScanBudget;
  readonly now: () => number;
  /** Optional second budget every request must also pass (a replay on a paid node bills the production budget too). */
  private parent: RpcMeter | null;
  constructor(store: ScanStore, budget: ScanBudget, now: () => number = Date.now, opts: { parent?: RpcMeter } = {}) {
    this.store = store; this.budget = budget; this.now = now; this.parent = opts.parent ?? null;
  }

  private tx<T>(fn: () => T): T {
    const db = this.store.db;
    db.exec("BEGIN IMMEDIATE");
    try { const out = fn(); db.exec("COMMIT"); return out; } catch (error) { db.exec("ROLLBACK"); throw error; }
  }

  breaker(): BreakerState {
    const raw = this.store.meta("breaker");
    const state = raw ? JSON.parse(raw) as BreakerState : null;
    return state && state.until > this.now() ? state : null;
  }

  private event(chain: string, kind: string, detail: string) {
    this.store.db.prepare("INSERT INTO usage_events (at_ms, chain, kind, detail) VALUES (?,?,?,?)").run(this.now(), chain, kind, safeMessage(detail).slice(0, 300));
  }

  private open(chain: string, until: number, reason: string) {
    const safe = safeMessage(reason);
    this.store.setMeta("breaker", JSON.stringify({ until, reason: safe, openedAt: this.now() }));
    this.event(chain, "breaker_open", `${safe}; until ${new Date(until).toISOString()}`);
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

  monthCu() {
    const r = this.store.db.prepare("SELECT COALESCE(SUM(cu),0) AS cu FROM rpc_usage WHERE substr(day,1,7)=?").get(utcMonth(this.now())) as { cu: number };
    return Number(r.cu);
  }

  todayHeaders() {
    const r = this.store.db.prepare("SELECT COALESCE(SUM(calls),0) AS n FROM rpc_usage WHERE day=? AND method=?").get(utcDay(this.now()), HEADER_METHOD) as { n: number };
    return Number(r.n);
  }

  /** Log (once per UTC day and chain) that exact block times stopped because the header cap was reached. */
  noteHeaderCap(chain: string) {
    const start = Math.floor(this.now() / DAY) * DAY;
    const seen = this.store.db.prepare("SELECT 1 FROM usage_events WHERE kind='header_cap' AND chain=? AND at_ms>=?").get(chain, start);
    if (!seen) this.event(chain, "header_cap", `daily header cap ${this.budget.dailyHeaderCalls} reached; later times are interpolated`);
  }

  /** Headers still allowed today (callers interpolate times once this reaches zero). */
  headersLeft() { return Math.max(0, this.budget.dailyHeaderCalls - this.todayHeaders()); }

  /**
   * Price and admit one HTTP request atomically; throws ScanBudgetError (and records the refusal) when it must not
   * be sent. Batch bodies are billed item by item.
   */
  reserve(chain: ProbeChain, methods: readonly string[]) {
    this.parent?.reserve(chain, methods);
    const list = methods.length ? methods : ["unknown"];
    const refusal = this.tx((): ScanBudgetError | null => {
      const refuse = (code: ScanBudgetError["code"], message: string) => {
        for (const m of list) this.record(chain, m, 1, 0, "blocked");
        return new ScanBudgetError(code, message);
      };
      const open = this.breaker();
      if (open) return refuse("breaker", `RPC breaker open until ${new Date(open.until).toISOString()} (${open.reason})`);
      const headers = list.filter((m) => m === HEADER_METHOD).length;
      if (headers && this.todayHeaders() + headers > this.budget.dailyHeaderCalls) {
        this.noteHeaderCap(chain);
        return refuse("header_cap", `daily block-header cap ${this.budget.dailyHeaderCalls} reached`);
      }
      const cu = list.reduce((sum, m) => sum + methodCu(m), 0);
      const day = this.todayCu();
      if (day + cu > this.budget.dailyCu) {
        this.open(chain, nextUtcMidnight(this.now()), `daily CU cap ${this.budget.dailyCu} reached (used ${day})`);
        return refuse("cap", `daily RPC budget used up (${day}/${this.budget.dailyCu} CU)`);
      }
      const month = this.monthCu();
      if (month + cu > this.budget.monthlyCu) {
        this.open(chain, nextUtcMonth(this.now()), `monthly CU cap ${this.budget.monthlyCu} reached (used ${month})`);
        return refuse("month_cap", `monthly RPC budget used up (${month}/${this.budget.monthlyCu} CU)`);
      }
      const counts = new Map<string, number>();
      for (const m of list) counts.set(m, (counts.get(m) ?? 0) + 1);
      for (const [m, n] of counts) this.record(chain, m, n, n * methodCu(m), "calls");
      return null;
    });
    if (refusal) throw refusal;
  }

  /**
   * One failed request (`category` is a fixed description such as "HTTP 429" or "rpc 429"; never raw error text). Each
   * failure is also kept in usage_events (kind rpc_failure, detail "<kind> <method> <category>") so a day's 429s can be counted.
   */
  failure(chain: ProbeChain, methods: readonly string[], category: string, kind = "failure") {
    this.parent?.failure(chain, methods, category, kind);
    this.tx(() => {
      this.event(chain, "rpc_failure", `${kind} ${methods.join("+") || "?"} ${category}`);
      for (const m of methods.length ? methods : ["unknown"]) {
        this.store.db.prepare("UPDATE rpc_usage SET failures=failures+1 WHERE day=? AND chain=? AND method=?").run(utcDay(this.now()), chain, m);
      }
      const streak = Number(this.store.meta("failureStreak") ?? 0) + 1;
      this.store.setMeta("failureStreak", String(streak));
      if (streak >= this.budget.failureThreshold && !this.breaker()) {
        this.open(chain, this.now() + this.budget.cooldownMs, `${streak} consecutive RPC failures (last: ${chain} ${methods.join("+") || "?"} ${category})`);
        this.store.setMeta("failureStreak", "0");
      }
    });
  }

  success() {
    this.parent?.success();
    if ((this.store.meta("failureStreak") ?? "0") !== "0") this.store.setMeta("failureStreak", "0");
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
      monthCu: this.monthCu(), monthCapCu: this.budget.monthlyCu,
      headerCalls: this.todayHeaders(), headerCap: this.budget.dailyHeaderCalls,
      byChain, breaker: this.breaker(),
      methods: rows.map((r) => ({ ...r, calls: Number(r.calls), cu: Number(r.cu), failures: Number(r.failures), blocked: Number(r.blocked) })),
    };
  }
}

/** Usage summed over a range of UTC days (replays and the usage command): totals, per day, per method. */
export function usageBetween(store: ScanStore, fromDay: string, toDay: string) {
  const rows = store.db.prepare("SELECT day, chain, method, calls, cu, failures, blocked FROM rpc_usage WHERE day>=? AND day<=? ORDER BY day, chain, method").all(fromDay, toDay) as
    { day: string; chain: string; method: string; calls: number; cu: number; failures: number; blocked: number }[];
  const byDay: Record<string, number> = {};
  const byMethod: Record<string, { calls: number; cu: number }> = {};
  let cu = 0, calls = 0, failures = 0, blocked = 0;
  for (const r of rows) {
    byDay[r.day] = (byDay[r.day] ?? 0) + Number(r.cu);
    const m = byMethod[r.method] ?? { calls: 0, cu: 0 };
    m.calls += Number(r.calls); m.cu += Number(r.cu); byMethod[r.method] = m;
    cu += Number(r.cu); calls += Number(r.calls); failures += Number(r.failures); blocked += Number(r.blocked);
  }
  return { cu, calls, failures, blocked, byDay, byMethod };
}
