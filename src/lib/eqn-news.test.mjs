import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const core = await import("./eqn-news-core.ts");
const { openEqnNewsStore } = await import("./eqn-news-store.ts");
const { createEqnClient, fillEqnChannelGap } = await import("./eqn-news-client.ts");
const { resolveEqnAsset, parseEqnMarketQuery, calculateEqnReactions, createEqnMarketClient } = await import("./eqn-news-market.ts");
const raw = (no, time = 1794826821689) => ({ no, time: new Date(time).toISOString(), channels: ["main"], source: "BWENEWS", zh: `Story ${no}`, en: `Original ${no}`, coins: ["BTC"], url: `https://eqn.news/main/${no}`, source_url: `https://example.com/${no}` });
const item = core.normalizeEqnNews(raw(15258), "mcp", 1794826822000);
assert.equal(item.publishedAt, 1794826821689);
assert.equal(item.title, "Story 15258");
assert.equal(item.coins[0].symbol, "BTC");
assert.equal(core.normalizeEqnNews({ news_title: "WS", source_name: "BWENEWS", timestamp: 1794826821, coins_included: [] }, "ws").publishedAt, 1794826821000);
assert.equal(core.normalizeEqnNews({ time: "broken", zh: "bad" }, "mcp"), null);
assert.equal(core.normalizeEqnNews({ news_title: "x".repeat(50000), timestamp: 1794826821 }, "ws").title.length, 16000);
assert.equal(core.normalizeEqnNews({ ...raw(1), images: ["/image/a.jpg", "javascript:bad"] }, "mcp").images[0], "https://eqn.news/image/a.jpg");
const textCoins = (zh, en = zh) => core.normalizeEqnNews({ no: 9, time: "2026-11-17T09:00:00Z", zh, en, source: "Price Monitor", coins: [] }, "mcp").coins.map((coin) => coin.symbol);
assert.deepEqual(textCoins("Bybit.P 监控：LONGXIAUSDT 在过去 10 秒内下跌了 6.5%"), ["LONGXIA"]);
assert.deepEqual(textCoins("币安合约监测：OUSDT (O) 在过去 30 秒内下跌 6%。"), ["O"]);
assert.deepEqual(textCoins("监测ETHUSDT上涨，BTC/USDT、SOL-USDC 同步上涨"), ["ETH", "BTC", "SOL"]);
assert.deepEqual(textCoins("xETHUSDT TESTUSDTOKEN 123USDT USDT"), []);
assert.deepEqual(textCoins("以USDC赚取返现"), []);
assert.deepEqual(textCoins("*英伟达暂停向东南亚发货芯片：金融时报"), ["NVDA"]);
assert.deepEqual(textCoins("輝達發表公告", "NVIDIA updates guidance ($NVDA)"), ["NVDA"]);
assert.deepEqual(textCoins("nvidiacorp and XNVDA are not ticker mentions"), []);
assert.deepEqual(textCoins("价格监测：龙虾USDT (龙虾) 在过去 10 秒内下跌 5.4%。"), ["龙虾"]);
assert.deepEqual(textCoins("🟢 [龙虾USDT] 多头进场", "PREDICTUSDT and 1000PEPEUSDT"), ["龙虾", "PREDICT", "PEPE"]);
assert.deepEqual(textCoins("OKX将上线代币化股票xAVGO的USDC交易对", "USDT rewards for BTC holders"), [], "bare words and lowercase tokens are not guessed");
assert.deepEqual(textCoins("币安将上线新币龙虾USDT永续合约"), [], "long Han prose glued to a pair is not a ticker");
assert.deepEqual(core.normalizeEqnNews({ ...raw(2), zh: "ETHUSDT surges" }, "mcp").coins.map((coin) => coin.symbol), ["BTC"], "exchange-provided coins win");
assert.equal(core.isEqnSymbol("龙虾"), true);
assert.equal(core.isEqnSymbol("BAD/COIN"), false);

const dir = mkdtempSync(join(tmpdir(), "eqn-news-"));
let store;
try {
  store = openEqnNewsStore(join(dir, "news.sqlite"));
  assert.equal(store.getState("migration:textCoins:v3"), true);
  const placeholder = core.normalizeEqnNews({ news_title: "WS", source_name: "BWENEWS", timestamp: 1794826821, url: "https://example.com/15258" }, "ws");
  store.upsert(placeholder);
  store.upsert(item);
  store.upsert(placeholder);
  assert.equal(store.feed({}).items.length, 1, "WS source URL + seconds merges with millisecond MCP record");
  assert.equal(store.get(placeholder.id).id, item.id, "old SSE/browser id remains resolvable");
  assert.equal(store.get(item.id).title, item.title, "late WS cannot downgrade MCP");
  store.upsert(core.normalizeEqnNews(raw(15259), "mcp"));
  const first = store.feed({ limit: 1 });
  assert.equal(first.items.length, 1);
  const second = store.feed({ limit: 1, before: first.nextCursor });
  assert.notEqual(first.items[0].id, second.items[0].id, "timestamp ties paginate stably");
  assert.equal(store.feed({ coin: "DOGE" }).items.length, 0);
  assert.equal(store.feed({ q: "%" }).items.length, 0, "LIKE wildcards are literal");
  assert.throws(() => store.feed({ before: "nonsense" }), /cursor/i);
  store.augment({ no: 15258, coins: [{ symbol: "BTC", asset_id: "bitcoin", mc_at_publish: 1000 }], data: { announcement_digest: { points: ["point"] } } });
  store.augment({ no: 15258, zh: "must not overwrite", coins: "drift", data: null });
  assert.equal(store.get(item.id).title, item.title);
  assert.deepEqual(store.get(item.id).digest, ["point"]);
  assert.equal(store.get(item.id).coins[0].marketCapAtPublish, 1000);

  // Simulate a historical row missed by the old worker, with v1 already applied.
  const missed = core.normalizeEqnNews({ ...raw(18212), zh: "币安合约监测：OUSDT (O)", coins: [] }, "mcp");
  store.upsert({ ...missed, coins: [] });
  store.setState("migration:textCoins:v1", true);
  store.setState("migration:textCoins:v2", true);
  const nvidia = core.normalizeEqnNews({ ...raw(17499), zh: "*英伟达暂停向东南亚发货芯片：金融时报", coins: [] }, "mcp");
  store.upsert({ ...nvidia, coins: [] });
  store.setState("migration:textCoins:v3", false);
  store.close();
  store = openEqnNewsStore(join(dir, "news.sqlite"));
  assert.deepEqual(store.get("18212").coins.map((coin) => coin.symbol), ["O"]);
  assert.equal(store.feed({ coin: "O" }).items[0].id, "18212");
  assert.deepEqual(store.get("17499").coins.map((coin) => coin.symbol), ["NVDA"]);
  assert.equal(store.feed({ coin: "NVDA" }).items[0].id, "17499");

  store.setState("watermark:main", { no: 2, time: 1794826800000 });
  const calls = [];
  const pages = { latest: { items: [raw(5), raw(4)], next_cursor: "older" }, older: { items: [raw(3), raw(2, 1794826800000)], next_cursor: "oldest" } };
  const client = { listNews: async (args) => { calls.push(args); return pages[args.before ?? "latest"]; } };
  // Keep both pages within the 30-day retention window of the fixed news fixtures.
  const scanNow = Date.parse("2026-11-16T11:01:00Z");
  const partial = await fillEqnChannelGap(store, client, "main", { maxPages: 1, now: scanNow });
  assert.equal(partial.complete, false);
  assert.equal(store.getState("watermark:main").no, 2, "never advance persisted watermark before filling gap");
  await fillEqnChannelGap(store, client, "main", { maxPages: 3, now: scanNow });
  assert.equal(calls[0].before, undefined, "scan starts at newest, NOT old watermark");
  assert.equal(calls[1].before, "older");
  assert.equal(store.getState("watermark:main").no, 5);

  const messages = [];
  let now = 10000;
  let limited = true;
  const rpc = createEqnClient({ now: () => now, sleep: async (ms) => { now += ms; }, fetch: async (_url, opts) => {
    const request = JSON.parse(opts.body); messages.push({ request, headers: opts.headers });
    if (request.method === "initialize") return Response.json({ jsonrpc: "2.0", id: request.id, result: { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "eqn" } } }, { headers: { "mcp-session-id": "session" } });
    if (!request.id) return new Response(null, { status: 202 });
    if (limited) { limited = false; return new Response(null, { status: 429, headers: { "retry-after": "2" } }); }
    return new Response(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: request.id, result: { content: [{ type: "text", text: JSON.stringify(pages.latest) }] } })}\n\n`, { headers: { "content-type": "text/event-stream" } });
  } });
  assert.equal((await rpc.listNews({ channel: "main", limit: 2 })).items.length, 2);
  assert.equal(messages[0].request.method, "initialize");
  assert.equal(messages[1].request.method, "notifications/initialized");
  assert.equal(messages.at(-1).headers["Mcp-Session-Id"], "session");
  assert.ok(now >= 12000, "429 respects global pause");
  assert.equal(messages.filter((x) => x.request.method === "tools/call").length, 2);
  assert.throws(() => core.parseEqnFeedQuery(new URLSearchParams("limit=nan")), /limit/);
  assert.equal(core.parseEqnFeedQuery(new URLSearchParams("limit=999")).limit, 200);
  assert.throws(() => core.parseEqnFeedQuery(new URLSearchParams("channel=invalid")), /channel/);

  const metadata = [{ symbol: "1000PEPEUSDT", baseAsset: "1000PEPE", quoteAsset: "USDT", marginAsset: "USDT", status: "TRADING", contractType: "PERPETUAL" }, { symbol: "BTCUSDT", baseAsset: "BTC", quoteAsset: "USDT", marginAsset: "USDT", status: "TRADING", contractType: "PERPETUAL" }];
  assert.equal(resolveEqnAsset("PEPE", "binance", metadata).pair, "1000PEPEUSDT");
  assert.equal(resolveEqnAsset("PEPE", "binance", metadata).multiplier, 1000);
  assert.equal(resolveEqnAsset("PEPE", "hyperliquid", [{ name: "kPEPE" }]).pair, "kPEPE");
  assert.equal(resolveEqnAsset("PEPE", "binance", metadata, "unrelated-token"), null);
  assert.equal(resolveEqnAsset("BT", "binance", metadata), null);
  const listing = { symbol: "NEWTOKENUSDT", baseAsset: "NEWTOKEN", quoteAsset: "USDT", marginAsset: "USDT", status: "TRADING", contractType: "PERPETUAL" };
  assert.equal(resolveEqnAsset("NEWTOKEN", "binance", [listing]).pair, "NEWTOKENUSDT", "new listing exact exchange metadata is sufficient without aliasing");
  assert.equal(resolveEqnAsset("NEWTOKEN", "hyperliquid", [{ name: "NEWTOKEN" }]).pair, "NEWTOKEN");
  assert.equal(resolveEqnAsset("NEWTOKEN", "binance", [listing], "coingecko:newtoken-project").pair, "NEWTOKENUSDT", "newly listed tokens outside static ASSET_IDS should resolve when exchange metadata is unambiguous");
  const scaledListing = { symbol: "1000NEWMEMEUSDT", baseAsset: "1000NEWMEME", quoteAsset: "USDT", marginAsset: "USDT", status: "TRADING", contractType: "PERPETUAL" };
  assert.deepEqual(resolveEqnAsset("NEWMEME", "binance", [scaledListing], "newmeme-id"), { symbol: "NEWMEME", pair: "1000NEWMEMEUSDT", multiplier: 1000, tradable: true }, "dynamic 1000-scaled perpetual resolves without hardcoded entry");
  assert.equal(resolveEqnAsset("NEWTOKEN", "binance", [listing, listing]), null, "ambiguous metadata fails closed");
  assert.equal(resolveEqnAsset("PEPE", "binance", [{ ...metadata[0], status: "BREAK" }]), null);
  assert.equal(resolveEqnAsset("BTC", "binance", metadata).tradable, true);
  const equity = { symbol: "NVDAUSDT", baseAsset: "NVDA", quoteAsset: "USDT", marginAsset: "USDT", status: "TRADING", contractType: "TRADIFI_PERPETUAL" };
  assert.deepEqual(resolveEqnAsset("NVDA", "binance", [equity]), { symbol: "NVDA", pair: "NVDAUSDT", multiplier: 1, tradable: true }, "TradFi perpetuals are tradable");
  const tradfi = (base) => ({ symbol: `${base}USDT`, baseAsset: base, quoteAsset: "USDT", marginAsset: "USDT", status: "TRADING", contractType: "TRADIFI_PERPETUAL" });
  const commodities = ["XAU", "XAG", "XPT", "XPD", "COPPER", "CL", "BZ", "NATGAS"].map(tradfi);
  for (const [name, pair] of [["黄金", "XAUUSDT"], ["GOLD", "XAUUSDT"], ["XAU", "XAUUSDT"], ["白银", "XAGUSDT"], ["SILVER", "XAGUSDT"], ["原油", "CLUSDT"], ["WTI", "CLUSDT"], ["OIL", "CLUSDT"], ["BRENT", "BZUSDT"], ["布油", "BZUSDT"], ["天然气", "NATGASUSDT"], ["NG", "NATGASUSDT"], ["铂金", "XPTUSDT"], ["钯金", "XPDUSDT"], ["铜", "COPPERUSDT"]]) {
    assert.deepEqual(resolveEqnAsset(name, "binance", commodities), { symbol: name, pair, multiplier: 1, tradable: true }, `${name} resolves to the Binance commodity contract`);
  }
  for (const [name, pair] of [["黄金", "xyz:GOLD"], ["XAU", "xyz:GOLD"], ["XAG", "xyz:SILVER"], ["原油", "xyz:CL"], ["BRENT", "xyz:BRENTOIL"], ["天然气", "xyz:NATGAS"], ["XPT", "xyz:PLATINUM"]]) {
    assert.equal(resolveEqnAsset(name, "hyperliquid", [{ name: "xyz:GOLD" }, { name: "xyz:SILVER" }, { name: "xyz:CL" }, { name: "xyz:BRENTOIL" }, { name: "xyz:NATGAS" }, { name: "xyz:PLATINUM" }]).pair, pair, `${name} resolves to the Hyperliquid xyz commodity`);
  }
  assert.equal(resolveEqnAsset("黄金", "binance", [equity]), null, "an alias never invents an unlisted contract");
  assert.equal(resolveEqnAsset("PAXG", "binance", [{ ...tradfi("XAU") }, { symbol: "PAXGUSDT", baseAsset: "PAXG", quoteAsset: "USDT", marginAsset: "USDT", status: "TRADING", contractType: "PERPETUAL" }]).pair, "PAXGUSDT", "gold tokens are not rerouted to the commodity contract");
  assert.equal(resolveEqnAsset("XAU", "binance", [{ ...tradfi("XAU"), status: "PENDING_TRADING" }]), null, "only TRADING TradFi contracts resolve");
  // Same bare name on Hyperliquid: native STX coin and xyz:STX stock (both listed 2026-12-18).
  const hlStx = [{ name: "STX" }, { name: "xyz:STX" }];
  assert.deepEqual(resolveEqnAsset("STX", "hyperliquid", hlStx), { symbol: "STX", pair: "STX", multiplier: 1, tradable: true, alternatives: ["xyz:STX"] }, "bare name picks the coin and offers the stock");
  assert.deepEqual(resolveEqnAsset("xyz:stx", "hyperliquid", hlStx), { symbol: "xyz:STX", pair: "xyz:STX", multiplier: 1, tradable: true, alternatives: ["STX"] }, "explicit xyz picks the stock");
  assert.deepEqual(resolveEqnAsset("STX", "hyperliquid", [{ name: "STX" }]), { symbol: "STX", pair: "STX", multiplier: 1, tradable: true }, "only the coin listed");
  assert.equal(resolveEqnAsset("xyz:STX", "hyperliquid", [{ name: "STX" }]), null, "explicit xyz never falls back to the coin (also when xyz metadata failed)");
  assert.equal(resolveEqnAsset("xyz:STX", "hyperliquid", [{ name: "STX" }, { name: "xyz:STX", isDelisted: true }]), null);
  assert.equal(resolveEqnAsset("xyz:NVDA", "binance", [equity]).pair, "NVDAUSDT", "on Binance xyz: means the TradFi contract");
  const cryptoStx = { symbol: "STXUSDT", baseAsset: "STX", quoteAsset: "USDT", marginAsset: "USDT", status: "TRADING", contractType: "PERPETUAL" };
  assert.equal(resolveEqnAsset("xyz:STX", "binance", [cryptoStx]), null, "never a crypto perpetual for an explicit TradFi request");
  // Commodity names only ever select TradFi contracts.
  const cryptoGold = { symbol: "GOLDUSDT", baseAsset: "GOLD", quoteAsset: "USDT", marginAsset: "USDT", status: "TRADING", contractType: "PERPETUAL" };
  assert.equal(resolveEqnAsset("黄金", "binance", [cryptoGold, tradfi("XAU")]).pair, "XAUUSDT");
  assert.equal(resolveEqnAsset("黄金", "hyperliquid", [{ name: "GOLD" }, { name: "xyz:GOLD", isDelisted: true }]), null, "a delisted xyz:GOLD never turns 黄金 into a GOLD coin");
  // tradable follows what the trader accepts.
  assert.equal(resolveEqnAsset("XAU", "binance", [{ ...tradfi("XAU"), marginAsset: "USDC" }]).tradable, false, "USDC-margined: chart only");
  const longName = "A".repeat(25);
  assert.equal(resolveEqnAsset(longName, "binance", [{ ...cryptoStx, symbol: `${longName}USDT`, baseAsset: longName }]).tradable, false, "longer than the trader accepts");
  assert.equal(resolveEqnAsset("X.Y", "hyperliquid", [{ name: "X.Y" }]).tradable, false, "a symbol the trader cannot sign");
  assert.deepEqual(resolveEqnAsset("NVDA", "hyperliquid", [{ name: "xyz:NVDA" }]), { symbol: "NVDA", pair: "xyz:NVDA", multiplier: 1, tradable: true }, "HIP-3 xyz equity markets are tradable");
  assert.equal(resolveEqnAsset("NVDA", "hyperliquid", [{ name: "xyz:NVDA", isDelisted: true }]), null, "delisted xyz markets do not resolve");
  assert.equal(resolveEqnAsset("NVDA", "hyperliquid", [{ name: "flx:NVDA" }]), null, "only the xyz builder dex is trusted");
  assert.equal(resolveEqnAsset("BTC", "hyperliquid", [{ name: "BTC" }, { name: "xyz:BTC" }]).pair, "BTC", "main crypto perpetual wins");
  const candles = [0, 60000, 120000, 180000].map((time, i) => ({ time, open: 100 + i * 10, close: 109 + i * 10, high: 120 + i * 10, low: 90 + i * 10, volume: 1 }));
  const reaction = calculateEqnReactions(30000, candles, 190000, [1, 5]);
  assert.equal(reaction[0].change, (120 / 110 - 1) * 100, "uses first candle open at/after publication and target, not pre-publication OHLC");
  assert.equal(reaction[1].change, null, "future target remains pending");
  assert.equal(calculateEqnReactions(30000, [candles[0]], 999999, [1])[0].change, null);
  let marketRequests = 0;
  const market = createEqnMarketClient({ fetch: async (url, opts) => {
    marketRequests++;
    if (String(url).includes("exchangeInfo")) return Response.json({ symbols: metadata });
    if (String(url).includes("klines")) return Response.json([[1794826800000, "100", "120", "90", "110", "4"]]);
    if (String(url).includes("24hr")) return Response.json({ lastPrice: "110", priceChangePercent: "10", quoteVolume: "1000" });
    if (String(url).includes("premiumIndex")) return Response.json({ lastFundingRate: "0.0001" });
    if (String(url).includes("openInterest")) return Response.json({ openInterest: "12" });
    const body = JSON.parse(opts.body);
    if (body.type === "metaAndAssetCtxs" && body.dex === "xyz") return Response.json([{ universe: [{ name: "xyz:NVDA" }] }, [{ markPx: "157", prevDayPx: "150", dayNtlVlm: "1000", funding: "0.0001", openInterest: "2" }]]);
    if (body.type === "metaAndAssetCtxs") return Response.json([{ universe: [{ name: "BTC" }, { name: "kPEPE" }] }, [{ markPx: "110", prevDayPx: "100", dayNtlVlm: "1000", funding: "0.0001", openInterest: "12" }, { markPx: "0.011", prevDayPx: "0.01", dayNtlVlm: "1000", funding: "0.0001", openInterest: "12" }]]);
    if (body.type === "candleSnapshot") return Response.json([{ t: 1794826800000, o: "100", h: "120", l: "90", c: "110", v: "4" }]);
    throw new Error(`unexpected ${url}`);
  }, now: () => 1794826800000, sleep: async () => {}, valuations: () => ({ marketCap: 42, fdv: 84 }), rateLimit: null });
  const binance = await market.getMarket({ symbol: "BTC", venue: "binance", interval: "1m" });
  assert.equal(binance.pair, "BTCUSDT");
  assert.equal(binance.marketCap, 42);
  assert.equal(binance.candles[0].close, 110);
  assert.equal(binance.candles[0].time, 1794826800, "public NewsMarket candle time is UNIX seconds");
  assert.deepEqual(Object.keys(binance).sort(), ["symbol", "pair", "venue", "tradable", "price", "change24h", "changeDayStartMs", "marketCap", "fdv", "volume24h", "fundingRate", "openInterest", "candles", "fetchedAt", "error"].sort());
  const scaled = await market.getMarket({ symbol: "PEPE", venue: "binance", interval: "1m" });
  assert.equal(scaled.symbol, "PEPE");
  assert.equal(scaled.pair, "1000PEPEUSDT");
  assert.equal(scaled.price, 110, "UI limit prices use the native scaled contract price, not per-token prices");
  assert.equal(scaled.candles[0].open, 100);
  assert.equal(scaled.candles[0].volume, 4, "native instrument quantity");
  assert.equal(scaled.openInterest, 1320, "native contract quantity multiplied by native price exactly once");
  assert.equal((await market.getCandles({ symbol: "PEPE", venue: "binance", interval: "1m" }))[0].time, 1794826800000, "internal candle API stays milliseconds");
  const count = marketRequests;
  await market.getMarket({ symbol: "BTC", venue: "binance", interval: "1m" });
  assert.equal(marketRequests, count, "market data is cached");
  const hl = await market.getMarket({ symbol: "BTC", venue: "hyperliquid", interval: "1m" });
  assert.equal(hl.pair, "BTC");
  // 2026-12-09: no prevDayPx; the mock has no 00:00 SGT candle (11:00 UTC only), so today's change is "—".
  assert.equal(hl.change24h, null);
  assert.equal(hl.candles[0].open, 100);
  const hlScaled = await market.getMarket({ symbol: "PEPE", venue: "hyperliquid", interval: "1m" });
  assert.equal(hlScaled.pair, "kPEPE");
  assert.equal(hlScaled.price, 0.011, "Hyperliquid scaled instrument price is native too");
  assert.equal(hlScaled.openInterest, 12 * 0.011);
  assert.equal(hlScaled.candles[0].open, 100);
  const hlEquity = await market.getMarket({ symbol: "NVDA", venue: "hyperliquid", interval: "1m" });
  assert.equal(hlEquity.pair, "xyz:NVDA");
  assert.equal(hlEquity.tradable, true);
  assert.equal(hlEquity.price, 157, "xyz contexts stay aligned after main universe rows");
  assert.equal(hlEquity.candles[0].open, 100);
  assert.equal(hl.tradable, true);
  assert.equal((await market.getMarket({ symbol: "BT", venue: "binance", interval: "1m" })).pair, null);
  const explicitXyz = await market.getMarket({ symbol: "xyz:nvda", venue: "hyperliquid", interval: "1m" });
  assert.deepEqual([explicitXyz.symbol, explicitXyz.pair, explicitXyz.tradable, explicitXyz.price], ["xyz:NVDA", "xyz:NVDA", true, 157]);
  const noStock = await market.getMarket({ symbol: "xyz:BTC", venue: "hyperliquid", interval: "1m" });
  assert.deepEqual([noStock.pair, noStock.tradable], [null, false], "xyz:BTC does not exist and never becomes the BTC coin");
  assert.equal(parseEqnMarketQuery(new URLSearchParams("symbol=xyz:stx&venue=hyperliquid")).symbol, "xyz:STX");
  assert.throws(() => parseEqnMarketQuery(new URLSearchParams("symbol=flx:STX&venue=hyperliquid")));
  // xyz metadata down: xyz:STX shows no market (never the STX coin); bare STX still works.
  const xyzDown = createEqnMarketClient({ fetch: async (url, opts) => {
    const body = JSON.parse(opts.body);
    if (body.type === "metaAndAssetCtxs" && body.dex === "xyz") throw new Error("xyz down");
    if (body.type === "metaAndAssetCtxs") return Response.json([{ universe: [{ name: "STX" }] }, [{ markPx: "0.5", prevDayPx: "0.5", dayNtlVlm: "1", funding: "0", openInterest: "1" }]]);
    if (body.type === "candleSnapshot") return Response.json([]);
    throw new Error(`unexpected ${url}`);
  }, now: () => 1794826800000, sleep: async () => {}, valuations: () => ({}), rateLimit: null });
  const downStock = await xyzDown.getMarket({ symbol: "xyz:STX", venue: "hyperliquid", interval: "1m" });
  assert.deepEqual([downStock.symbol, downStock.pair, downStock.tradable, downStock.price], ["xyz:STX", null, false, null]);
  assert.equal((await xyzDown.getMarket({ symbol: "STX", venue: "hyperliquid", interval: "1m" })).pair, "STX");

  const cjk = { symbol: "龙虾USDT", baseAsset: "龙虾", quoteAsset: "USDT", marginAsset: "USDT", status: "TRADING", contractType: "PERPETUAL" };
  assert.deepEqual(resolveEqnAsset("龙虾", "binance", [cjk]), { symbol: "龙虾", pair: "龙虾USDT", multiplier: 1, tradable: true }, "CJK perpetuals are tradable");
  assert.equal(resolveEqnAsset("LONGXIA", "binance", [cjk]).pair, "龙虾USDT", "explicit Bybit name alias");
  let releaseSlow;
  const slow = new Promise((resolve) => { releaseSlow = resolve; });
  const urls = [];
  const fast = createEqnMarketClient({ fetch: async (url) => {
    urls.push(decodeURIComponent(String(url)));
    if (String(url).includes("exchangeInfo")) return Response.json({ symbols: [cjk] });
    if (String(url).includes("klines")) return Response.json([[1794826800000, "0.01", "0.02", "0.009", "0.0163", "4"]]);
    await slow;
    return Response.json({ lastPrice: "1" });
  }, now: () => 1794826800000, sleep: async () => {}, valuations: () => ({ marketCap: null, fdv: null, ticker: { price: 0.0164, change24h: 18.7, volume24h: 1e8, updatedAt: 1794826800000 } }), rateLimit: null, optionalWaitMs: 20 });
  const started = Date.now();
  const quick = await fast.getMarket({ symbol: "龙虾", venue: "binance", interval: "5m" });
  assert.ok(Date.now() - started < 1500, "slow ticker/funding/OI do not block the chart");
  assert.equal(quick.error, null);
  assert.equal(quick.price, 0.0163, "live candle close is the fallback price");
  // 2026-12-09: the change is from today's 00:00 SGT open (the mock K-line), not the rolling 24h snapshot.
  // 2026-12-09: the mock K-line is not the 00:00 SGT candle and the rolling 24h snapshot is no longer used: "—".
  assert.equal(quick.change24h, null, "no 00:00 SGT candle, no change");
  assert.equal(quick.candles.length, 1);
  assert.ok(urls.some((url) => url.includes("symbol=龙虾USDT") && url.includes("limit=500")), "recent window requests exactly 500 bars");
  releaseSlow();

  const marks = [];
  const limiter = { next: Date.now() + 8000, reserve(nowMs, priority) { marks.push(priority); const ready = Math.max(nowMs, priority ? Math.min(this.next, nowMs + 1000) : this.next); return ready - nowMs; }, defer() {} };
  const waits = [];
  const prioritized = createEqnMarketClient({ fetch: async (url) => String(url).includes("exchangeInfo") ? Response.json({ symbols: metadata }) : Response.json([]), rateLimit: limiter, sleep: async (ms) => { waits.push(ms); }, valuations: () => ({ marketCap: null, fdv: null }), optionalWaitMs: 1 });
  await prioritized.getCandles({ symbol: "BTC", venue: "binance", interval: "1m" });
  assert.ok(marks.every(Boolean), "metadata and candles are interactive requests");
  assert.ok(waits.every((ms) => ms <= 1000), "interactive charts wait at most 1s behind background market-alert work");

  const legacy = { ...core.normalizeEqnNews({ no: 501, time: "2026-11-17T09:00:00Z", zh: "价格监测：龙虾USDT (龙虾) 下跌", source: "Price Monitor" }, "mcp"), coins: [] };
  store.upsert(legacy);
  store.setState("migration:textCoins:v3", null);
  store.close();
  store = openEqnNewsStore(join(dir, "news.sqlite"));
  assert.deepEqual(store.get("501").coins.map((coin) => coin.symbol), ["龙虾"], "stored legacy rows are repaired once");
  assert.equal(store.feed({ coin: "龙虾" }).items[0].id, "501");
  console.log("eqn-news protocol, store, gap fill, mapping, reaction and market tests passed");
} finally {
  store?.close();
  rmSync(dir, { recursive: true, force: true });
}

// 2026-12-09 (PM #34): today's change from 00:00 SGT on both venues; Hyperliquid uses its own 1h candle, not prevDayPx.
{
  const dayStart = Date.parse("2026-12-08T16:00:00Z");
  let clock = dayStart + 3 * 3600000;
  let hlOpen = [{ t: dayStart, o: "100", h: "1", l: "1", c: "1", v: "1" }];
  let bnOpen = [[dayStart, "200", "0", "0", "0", "0"]];
  let quoteAt = null;
  const seen = [];
  const sgt = createEqnMarketClient({ fetch: async (url, opts) => {
    if (String(url).includes("exchangeInfo")) return Response.json({ symbols: [{ symbol: "BTCUSDT", baseAsset: "BTC", quoteAsset: "USDT", marginAsset: "USDT", status: "TRADING", contractType: "PERPETUAL" }] });
    if (String(url).includes("interval=1h&startTime=") && String(url).endsWith("limit=1")) { seen.push("bn-dayopen"); return Response.json(bnOpen); }
    if (String(url).includes("klines")) return Response.json([[clock - 60000, "1", "1", "1", "1", "1"]]);
    if (String(url).includes("24hr")) return Response.json({ lastPrice: "210", priceChangePercent: "-50", quoteVolume: "1", closeTime: quoteAt ?? clock });
    if (String(url).includes("premiumIndex")) return Response.json({ lastFundingRate: "0" });
    if (String(url).includes("openInterest")) return Response.json({ openInterest: "1" });
    const body = JSON.parse(opts.body);
    if (body.type === "metaAndAssetCtxs" && body.dex === "xyz") return Response.json([{ universe: [] }, []]);
    if (body.type === "metaAndAssetCtxs") return Response.json([{ universe: [{ name: "BTC" }] }, [{ markPx: "110", prevDayPx: "50", dayNtlVlm: "1", funding: "0", openInterest: "1" }]]);
    if (body.type === "candleSnapshot" && body.req.interval === "1h" && body.req.startTime === sgtStart()) { seen.push("hl-dayopen"); return Response.json(hlOpen); }
    if (body.type === "candleSnapshot") return Response.json([{ t: clock - 60000, o: "1", h: "1", l: "1", c: "1", v: "1" }]);
    throw new Error(`unexpected ${url}`);
  }, now: () => clock, sleep: async () => {}, valuations: () => ({ marketCap: null, fdv: null }), rateLimit: null });
  function sgtStart() { return Math.floor((clock + 8 * 3600000) / 86400000) * 86400000 - 8 * 3600000; }
  const h = await sgt.getMarket({ symbol: "BTC", venue: "hyperliquid", interval: "1m" });
  assert.equal(h.change24h.toFixed(6), "10.000000", "Hyperliquid: 110 / its own 00:00 SGT open 100, not prevDayPx 50");
  const b = await sgt.getMarket({ symbol: "BTC", venue: "binance", interval: "1m" });
  assert.equal(b.change24h.toFixed(6), "5.000000", "Binance: 210 / 200, not the ticker's rolling -50%");
  // Next SGT day, the 00:00 candle not out yet: "—" at once (no cached yesterday), and the empty result is not cached.
  clock = dayStart + 86400000 + 30000;
  hlOpen = []; bnOpen = [];
  assert.equal((await sgt.getMarket({ symbol: "BTC", venue: "hyperliquid", interval: "1m" })).change24h, null);
  assert.equal((await sgt.getMarket({ symbol: "BTC", venue: "binance", interval: "1m" })).change24h, null);
  const before = seen.length;
  clock += 20000;
  hlOpen = [{ t: dayStart + 86400000, o: "55", h: "1", l: "1", c: "1", v: "1" }];
  bnOpen = [[dayStart + 86400000, "105", "0", "0", "0", "0"]];
  const h2 = await sgt.getMarket({ symbol: "BTC", venue: "hyperliquid", interval: "1m" });
  const b2 = await sgt.getMarket({ symbol: "BTC", venue: "binance", interval: "1m" });
  assert.ok(seen.length > before, "empty day-open results were fetched again, not cached");
  assert.equal(h2.change24h.toFixed(6), "100.000000");
  assert.equal(b2.change24h.toFixed(6), "100.000000");
  assert.equal(b2.changeDayStartMs, dayStart + 86400000, "the change carries its SGT day for the page");
  // Exchange quote time decides the day: a Binance quote stamped 23:59:59 SGT is not compared with today's open.
  clock += 20000; quoteAt = dayStart + 86400000 - 1000;
  const b3 = await sgt.getMarket({ symbol: "BTC", venue: "binance", interval: "5m" });
  assert.equal(b3.change24h, null, "pre-midnight quote → —");
  quoteAt = null;
  // Hyperliquid main and xyz groups each keep the time their own request was sent.
  {
    let t2 = dayStart + 86400000 - 500;
    const groups = createEqnMarketClient({ fetch: async (url, opts) => {
      const body = JSON.parse(opts.body);
      if (body.type === "metaAndAssetCtxs" && body.dex === "xyz") { return Response.json([{ universe: [{ name: "xyz:NVDA" }] }, [{ markPx: "110", prevDayPx: "1", dayNtlVlm: "1", funding: "0", openInterest: "1" }]]); }
      // The main response lands after midnight, so the xyz request is sent after it.
      if (body.type === "metaAndAssetCtxs") { t2 = dayStart + 86400000 + 1000; return Response.json([{ universe: [{ name: "BTC" }] }, [{ markPx: "110", prevDayPx: "1", dayNtlVlm: "1", funding: "0", openInterest: "1" }]]); }
      if (body.type === "candleSnapshot" && body.req.interval === "1h") return Response.json([{ t: dayStart + 86400000, o: "100", h: "1", l: "1", c: "1", v: "1" }]);
      if (body.type === "candleSnapshot") return Response.json([]);
      throw new Error(`unexpected ${url}`);
    }, now: () => t2, sleep: async () => {}, valuations: () => ({ marketCap: null, fdv: null }), rateLimit: null });
    const main = await groups.getMarket({ symbol: "BTC", venue: "hyperliquid", interval: "1m" });
    assert.equal(main.change24h, null, "main group asked before midnight → —");
    const xyz = await groups.getMarket({ symbol: "NVDA", venue: "hyperliquid", interval: "1m" });
    assert.equal(xyz.change24h.toFixed(6), "10.000000", "xyz group asked after midnight → compared");
  }
  // A failing request that started at 23:59:59.900 and answered after 00:00 never falls back to yesterday's +20%.
  {
    const mid = dayStart + 2 * 86400000;
    let t3 = mid - 19000;
    let failing = false;
    const across = createEqnMarketClient({ fetch: async (url) => {
      const u = String(url);
      if (u.includes("exchangeInfo")) return Response.json({ symbols: [{ symbol: "BTCUSDT", baseAsset: "BTC", quoteAsset: "USDT", marginAsset: "USDT", status: "TRADING", contractType: "PERPETUAL" }] });
      if (failing && !u.includes("exchangeInfo")) { t3 = mid + 1000; return new Response("down", { status: 500 }); }
      if (u.includes("interval=1h&startTime=") && u.endsWith("limit=1")) return Response.json([[mid - 86400000, "100", "0", "0", "0", "0"]]);
      if (u.includes("klines")) return Response.json([[t3 - 60000, "120", "120", "120", "120", "1"]]);
      if (u.includes("24hr")) return Response.json({ lastPrice: "120", quoteVolume: "1", closeTime: t3 });
      if (u.includes("premiumIndex")) return Response.json({ lastFundingRate: "0" });
      if (u.includes("openInterest")) return Response.json({ openInterest: "1" });
      throw new Error(`unexpected ${u}`);
    }, now: () => t3, sleep: async () => {}, valuations: () => ({ marketCap: null, fdv: null }), rateLimit: null });
    const before = await across.getMarket({ symbol: "BTC", venue: "binance", interval: "1m" });
    assert.equal(before.change24h.toFixed(4), "20.0000");
    t3 = mid - 100; failing = true;
    const afterFail = await across.getMarket({ symbol: "BTC", venue: "binance", interval: "1m" });
    assert.equal(afterFail.change24h, null, "no stale change across 00:00");
    assert.equal(afterFail.changeDayStartMs ?? null, null);
  }
  console.log("ok - news market today change from 00:00 SGT on Binance and Hyperliquid");
}

