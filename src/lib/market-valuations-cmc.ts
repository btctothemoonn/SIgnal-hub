import { contractUnit, pickByPrice } from "./market-valuations-alpha.ts";

type Market = { symbol: string; price: number };
type Valuation = { symbol: string; marketCapUsd: number | null; fdvUsd: number | null };
type RecordValue = Record<string, unknown>;

function positive(value: unknown): number | null {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : null;
}

// Only fill gaps. CMC lists many coins under one ticker (six AGTs); keep the single one priced like the contract.
export async function fillCmcValuations(
  markets: Market[],
  values: Valuation[],
  options: { apiKey?: string; fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<Valuation[]> {
  const apiKey = options.apiKey ?? process.env.COINMARKETCAP_API_KEY ?? "";
  const missing = values.filter((item) => item.marketCapUsd === null || item.fdvUsd === null);
  if (!apiKey.trim() || !missing.length) return values;
  try {
    const url = new URL("https://pro-api.coinmarketcap.com/v3/cryptocurrency/quotes/latest");
    url.searchParams.set("symbol", [...new Set(missing.map((item) => contractUnit(item.symbol).base))].join(","));
    url.searchParams.set("convert", "USD");
    const response = await (options.fetchImpl ?? fetch)(url, {
      headers: { "X-CMC_PRO_API_KEY": apiKey },
      signal: AbortSignal.timeout(options.timeoutMs ?? 10_000),
    });
    if (!response.ok) return values;
    const body = await response.json();
    if (Number(body.status?.error_code ?? 0) !== 0 || !Array.isArray(body.data)) return values;
    const usd = (coin: RecordValue) => (coin.quote as RecordValue[] | undefined)?.find((item) => item.symbol === "USD");
    return values.map((value) => {
      if (value.marketCapUsd !== null && value.fdvUsd !== null) return value;
      const { base, multiplier } = contractUnit(value.symbol);
      const expected = markets.find((market) => market.symbol === value.symbol)?.price;
      const coin = pickByPrice(
        body.data.filter((item: RecordValue) => String(item.symbol).toUpperCase() === base),
        (item: RecordValue) => positive(usd(item)?.price),
        expected ? expected / multiplier : undefined,
        (item: RecordValue) => positive(usd(item)?.market_cap),
      );
      if (!coin) return value;
      const quote = usd(coin);
      return {
        ...value,
        marketCapUsd: value.marketCapUsd ?? positive(quote?.market_cap),
        fdvUsd: value.fdvUsd ?? positive(quote?.fully_diluted_market_cap),
      };
    });
  } catch {
    return values;
  }
}
