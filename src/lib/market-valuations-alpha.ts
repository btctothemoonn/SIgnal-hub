type Market = { symbol: string; price: number };
type Valuation = { symbol: string; marketCapUsd: number | null; fdvUsd: number | null };
type RecordValue = Record<string, unknown>;

/** Binance Alpha's token list: one public request covers ~700 tokens, many of them perpetual-only coins CoinGecko misses. */
export const BINANCE_ALPHA_TOKEN_LIST_URL =
  "https://www.binance.com/bapi/defi/v1/public/wallet-direct/buw/wallet/cex/alpha/all/token/list";

function positive(value: unknown): number | null {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : null;
}

/** Contracts like 1000PEPEUSDT quote 1000 tokens; compare and scale on the per-token price. */
export function contractUnit(symbol: string) {
  const base = symbol.replace(/USDT$/i, "").toUpperCase();
  const match = base.match(/^(1000000|1000)(?=[A-Z])/);
  return { base: match ? base.slice(match[1].length) : base, multiplier: match ? Number(match[1]) : 1 };
}

/**
 * The candidate priced within 20% of the contract. Several such (bridged copies share a price) resolve only to one whose
 * market cap is at least 10x every other's; otherwise no match.
 */
export function pickByPrice<T>(
  candidates: T[],
  priceOf: (item: T) => number | null,
  expected: number | undefined,
  capOf: (item: T) => number | null = () => null,
): T | null {
  if (!expected || !(expected > 0)) return null;
  const close = candidates.filter((item) => {
    const price = priceOf(item);
    return price !== null && Math.abs(price / expected - 1) <= 0.2;
  });
  if (close.length <= 1) return close[0] ?? null;
  const [top, next] = [...close].sort((a, b) => (capOf(b) ?? 0) - (capOf(a) ?? 0));
  const topCap = capOf(top) ?? 0;
  return topCap > 0 && topCap >= 10 * (capOf(next) ?? 0) ? top : null;
}

// Only fill gaps, and only from a token whose price matches the contract, so a shared ticker cannot borrow another coin's cap.
export async function fillAlphaValuations(
  markets: Market[],
  values: Valuation[],
  options: { fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<Valuation[]> {
  if (!values.some((item) => item.marketCapUsd === null || item.fdvUsd === null)) return values;
  try {
    const response = await (options.fetchImpl ?? fetch)(BINANCE_ALPHA_TOKEN_LIST_URL, {
      headers: { "user-agent": "SignalHubMarketAlerts/1.0" },
      signal: AbortSignal.timeout(options.timeoutMs ?? 10_000),
    });
    if (!response.ok) return values;
    const body = await response.json();
    const tokens: RecordValue[] = Array.isArray(body?.data) ? body.data : [];
    return values.map((value) => {
      if (value.marketCapUsd !== null && value.fdvUsd !== null) return value;
      const { base, multiplier } = contractUnit(value.symbol);
      const contractPrice = markets.find((market) => market.symbol === value.symbol)?.price;
      const token = pickByPrice(
        tokens.filter((item) => String(item.symbol ?? "").toUpperCase() === base),
        (item) => positive(item.price),
        contractPrice ? contractPrice / multiplier : undefined,
        (item) => positive(item.marketCap),
      );
      if (!token) return value;
      return {
        ...value,
        marketCapUsd: value.marketCapUsd ?? positive(token.marketCap),
        fdvUsd: value.fdvUsd ?? positive(token.fdv),
      };
    });
  } catch {
    return values;
  }
}
