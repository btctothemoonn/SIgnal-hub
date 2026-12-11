# Market valuation sources

Market cap / FDV for the alert tickers come from three sources, each filling only
the gaps left by the one before:

1. CoinGecko `coins/markets?symbols=` (no key).
2. Binance Alpha token list (`bapi/defi/.../alpha/all/token/list`, no key): one
   request covers ~700 tokens, including perpetual-only coins CoinGecko lacks
   (2026-12-11: BLUAI, AGT, AVAAI, PHAROS).
3. CoinMarketCap v3 quotes (optional): set `COINMARKETCAP_API_KEY` in the
   server-only `.env.local` and restart the market workers. Never place this key
   in a `NEXT_PUBLIC_` variable or commit it. Each refresh with gaps left costs
   one request (at most 50 markets).

Identity check, same for all three: a candidate must be priced within 20% of the
futures price (per token, so `1000PEPEUSDT` compares with PEPE / 1000). Several
such candidates (bridged copies) resolve only to one whose market cap is at least
10x every other's; otherwise the value stays empty rather than guessed.

Refresh: hourly per symbol, at most 50 per scan, for symbols alerted in the last
24h plus every coin on the run board (`readRunnerBoardSymbols`). Run-board coins
outside the REST scan get a quote row from the same `ticker/24hr` response, so
their cards show 24h volume and market cap without extra requests.

Reference: https://coinmarketcap.com/api/documentation/guides/get-latest-crypto-prices
