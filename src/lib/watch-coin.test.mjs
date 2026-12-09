import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { getWatchCoin, getWatchCoins, WATCH_COINS } from "./watch-coin-config.ts";
import { autoEntity, classifyTransfer, hourlyFlows, makeResolver } from "./watch-coin-flows.ts";
import { openWatchCoinStore } from "./watch-coin-store.ts";
import { summarizeUnlocks, unlockSchedule, vestingCheck } from "./watch-coin-unlocks.ts";
import { downsample, getWatchCoinData } from "./watch-coin-view.ts";
import { buildWatchPushes } from "./watch-coin-push.ts";
import { earliestAt, poolPrice, pushEnabled, refreshMarket, runWatchCoinCycle } from "./watch-coin-worker.ts";
import { archiveRpc } from "./watch-coin-config.ts";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const coin = getWatchCoin({});
assert.equal(coin.symbol, "BTW");
assert.equal(getWatchCoin({ WATCH_COIN: "btw" }).symbol, "BTW");
assert.equal(getWatchCoin({ WATCH_COIN: "NOPE" }).symbol, "BTW", "unknown coin falls back to the default");
// Multi-coin: WATCH_COINS lists the watched coins; unknown or repeated symbols are skipped, and a symbol picks one.
assert.deepEqual(getWatchCoins({}).map(c => c.symbol), ["BTW"]);
assert.deepEqual(getWatchCoins({ WATCH_COINS: "btw, nope,BTW" }).map(c => c.symbol), ["BTW"]);
assert.deepEqual(getWatchCoins({ WATCH_COINS: "nope" }).map(c => c.symbol), ["BTW"], "nothing known falls back to BTW");
assert.equal(getWatchCoin({}, "btw").symbol, "BTW");
assert.equal(getWatchCoin({}, "nope").symbol, "BTW");
{
  const XYZ = { ...WATCH_COINS.BTW, symbol: "XYZ", name: "Test Coin" };
  WATCH_COINS.XYZ = XYZ;
  try {
    assert.deepEqual(getWatchCoins({ WATCH_COINS: "XYZ,BTW" }).map(c => c.symbol), ["XYZ", "BTW"]);
    assert.equal(getWatchCoin({ WATCH_COINS: "XYZ,BTW" }).symbol, "XYZ", "the first watched coin is the default");
    assert.equal(getWatchCoin({ WATCH_COINS: "XYZ,BTW" }, "btw").symbol, "BTW");
  } finally { delete WATCH_COINS.XYZ; }
}
for (const entry of Object.values(WATCH_COINS)) {
  for (const a of entry.addresses) assert.equal(a.address, a.address.toLowerCase(), `${a.label} address must be lower case`);
  if (entry.vestingContract) assert.equal(entry.vestingContract, entry.vestingContract.toLowerCase());
  for (const l of entry.ethereum?.lockups ?? []) assert.equal(l.address, l.address.toLowerCase(), `${l.label} address must be lower case`);
  assert.equal(new Set(entry.addresses.map(a => a.address)).size, entry.addresses.length, `${entry.symbol}: no duplicate addresses`);
  assert.ok(Math.abs(entry.allocations.reduce((s, a) => s + a.pct, 0) - 100) < 0.01, "allocations add up to 100%");
}

// --- Unlock schedule (read from the Ethereum lockups): the four tranches hold the 78% locked at TGE and accrue on the
// 2nd of each month from April 2026; on 2026-12-05 nine months had accrued (5 claimed on 08-08, 4 claimable).
const schedule = unlockSchedule(coin);
assert.equal(Math.round(schedule.reduce((s, e) => s + e.amount, 0)), 7_800_000_000);
const now = Date.parse("2026-12-05T17:00:00Z");
const summary = summarizeUnlocks(coin, now);
assert.equal(summary.past.length, 9, "Apr–Dec 2026");
assert.equal(summary.releasedByScheduleNow, 9 * 101_628_456);
assert.equal(summary.next.atMs, Date.parse("2027-01-02T08:00:00Z"));
assert.equal(summary.next.amount, 101_628_456);
const march = schedule.find(e => e.atMs === Date.parse("2027-03-02T08:00:00Z"));
assert.deepEqual(march.parts.map(p => p.key), ["community", "ecosystem", "team", "backers"], "team and backers start in March 2027");
assert.equal(coin.ethereum.lockups.length, 4);
assert.equal(vestingCheck(1, null).status, "unknown");
assert.equal(schedule.at(-1).parts.at(-1).amount > 0, true, "last release takes the remainder");

// --- Classification.
const VEST = coin.vestingContract;
const PROJECT = "0x7d455713a6e14967fa145c7f5204122aebfd9256";
const GATE = "0x0d0707963952f2fba59dd06f2b425ace40b492fe";
const MEXC = "0x4982085c9e2f89f2ecb8131eca71afad896e89cb";
const POOL = "0xf7b5a9b7ef764606f900c9c1db39afc682049bc4";
const HOT = "0xed9ab5bc05a0152b9dc2f7902e8369af7bc18771";
const USER = "0x1111111111111111111111111111111111111111";
const DEPOSIT = "0x2222222222222222222222222222222222222222";
const resolve = makeResolver(coin, [{ address: HOT, nonce: 2_625_157, isContract: false }, { address: USER, nonce: 50, isContract: false }]);
const kind = (from, to) => classifyTransfer({ from, to }, resolve);
assert.equal(kind(VEST, PROJECT), "unlock");
assert.equal(kind(PROJECT, GATE), "project_deposit");
assert.equal(kind(PROJECT, USER), "project_out");
assert.equal(kind(USER, GATE), "deposit");
assert.equal(kind(GATE, USER), "withdraw");
assert.equal(kind(GATE, MEXC), "exchange_internal");
assert.equal(kind(USER, HOT), "deposit", "an unlabeled hot wallet (huge nonce) counts as an exchange");
assert.equal(kind(POOL, USER), "dex_buy");
assert.equal(kind(USER, POOL), "dex_sell");
assert.equal(kind(USER, DEPOSIT), "transfer");
assert.equal(autoEntity({ nonce: 5_000_000, isContract: true }), null, "contracts are never hot wallets");
assert.equal(autoEntity({ nonce: 999_999, isContract: false }), null);

const hour = Date.parse("2026-12-05T10:00:00Z");
const flows = hourlyFlows([
  { from: USER, to: GATE, amount: 100, atMs: hour + 1 },
  { from: GATE, to: USER, amount: 30, atMs: hour + 2 },
  { from: POOL, to: USER, amount: 5, atMs: hour + 3_600_000 },
], resolve);
assert.deepEqual(flows.map(f => [f.hourMs, f.exIn, f.exOut, f.dexBuy, f.transfers]), [[hour, 100, 30, 0, 2], [hour + 3_600_000, 0, 0, 5, 1]]);

assert.equal(downsample([{ atMs: 0 }, { atMs: 60_000 }, { atMs: 900_000 }], 900_000).length, 2);

// --- Worker cycle against fake endpoints: chunked logs, sweep attribution, balances, a release event.
const pad = a => a.replace(/^0x/, "").padStart(64, "0");
const wei = tokens => `0x${(BigInt(Math.round(tokens)) * 10n ** 18n).toString(16)}`;
const LATEST = 1_000_000;
const ts = Math.floor(now / 1000);
const log = (block, index, from, to, tokens) => ({
  blockNumber: `0x${block.toString(16)}`, blockTimestamp: `0x${(ts - (LATEST - block)).toString(16)}`,
  transactionHash: `0x${block.toString(16).padStart(64, "0")}`, logIndex: `0x${index.toString(16)}`,
  topics: ["0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef", `0x${pad(from)}`, `0x${pad(to)}`], data: wei(tokens),
});
const LOGS = [
  log(990_000, 0, USER, DEPOSIT, 200_000),  // large: to an unknown address ...
  log(995_000, 1, DEPOSIT, HOT, 200_000),   // ... which then sweeps to a hot wallet
  log(998_000, 0, PROJECT, GATE, 1_000_000),
  log(998_500, 0, USER, GATE, 400_000),          // top-10 holder #2 deposits $1.2M
  log(997_000, 0, POOL, USER, 10),
];
let vestingBalance = 7_291_857_721;
let getLogsCalls = 0;
// Ethereum lockups as read on 2026-12-07: community and ecosystem have 4 months claimable.
const ETH_LOCKUPS = {
  "0x8549f3c2def32734c27c57f16dc188f8c935bf99": { locked: 2_466_766_667, withdrawn: 300_825_205, available: 240_660_164, balance: 2_165_941_462 },
  "0x0f614ec11588e9cb53ad3c45de5dd71adc8f6fde": { locked: 1_700_000_000, withdrawn: 207_317_075, available: 165_853_660, balance: 1_492_682_925 },
  "0x71720ef192f5ae7ff616904feae4a7ec272ab2b4": { locked: 2_000_000_000, withdrawn: 0, available: 0, balance: 2_000_000_000 },
  "0x729d894f658a12b562f372bf5cb6c039a1531436": { locked: 1_633_233_333, withdrawn: 0, available: 0, balance: 1_633_233_333 },
};
let lockupStart = Date.parse("2026-03-02T08:00:00Z") / 1000;
let upbitMarkets = [{ market: "KRW-BTC" }];
let binanceSpot = null;
function fakeFetch(url, init) {
  const json = body => Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
  if (url.includes("ethereum-rpc")) {
    const { method, params } = JSON.parse(init.body);
    assert.equal(method, "eth_call");
    const { to, data } = params[0];
    if (to === coin.ethereum.token) return json({ result: wei(ETH_LOCKUPS[`0x${data.slice(-40)}`].balance) });
    const l = ETH_LOCKUPS[to];
    const value = { "0x6ab28bc8": wei(l.locked), "0x830de4b1": wei(l.withdrawn), "0x7bb476f5": wei(l.available), "0x78e97925": `0x${lockupStart.toString(16)}` }[data];
    return json({ result: value });
  }
  if (url === "https://api.upbit.com/v1/market/all") return json(upbitMarkets);
  if (url.includes("api.binance.com/api/v3/exchangeInfo")) {
    return binanceSpot ? json({ symbols: [{ status: binanceSpot }] }) : Promise.resolve(new Response(JSON.stringify({ code: -1121, msg: "Invalid symbol." }), { status: 400 }));
  }
  if (url.includes("/fapi/v1/premiumIndex")) return json({ markPrice: "3", lastFundingRate: "0.0001", nextFundingTime: now + 1000 });
  if (url.includes("/fapi/v1/ticker/24hr")) return json({ lastPrice: "3", priceChangePercent: "9.1", highPrice: "3.8", lowPrice: "2.6", quoteVolume: "381000000" });
  if (url.includes("openInterestHist")) return json([{ sumOpenInterestValue: "59000000", sumOpenInterest: "19800000", CMCCirculatingSupply: "2911399192" }]);
  if (url.includes("globalLongShortAccountRatio")) return json([{ longShortRatio: "0.48", longAccount: "0.32" }]);
  if (url.includes("topLongShortPositionRatio")) return json([{ longShortRatio: "0.99" }]);
  if (url.includes("takerlongshortRatio")) return json([{ buySellRatio: "1.7" }]);
  if (url.includes("/fapi/v1/klines")) return json([[now - 3_600_000, "2.9", "3.1", "2.8", "3", "1", 0, "1000000"]]);
  if (url.includes("bithumb.com/public/ticker/BTW_KRW")) return json({ status: "0000", data: { closing_price: "4140", prev_closing_price: "4000", acc_trade_value_24H: "138000000000" } });
  if (url.includes("bithumb.com/public/ticker/USDT_KRW")) return json({ status: "0000", data: { closing_price: "1380" } });
  if (url.includes("gopluslabs")) return json({ code: 1, result: { [coin.contract]: {
    holder_count: "43807", is_open_source: "1", is_mintable: "0", is_proxy: "0", hidden_owner: "0", transfer_pausable: "0", is_blacklisted: "0", buy_tax: "0", sell_tax: "0",
    holders: [{ address: VEST, balance: "7291857721", percent: "0.729", is_contract: 1 }, { address: USER, balance: "87509971", percent: "0.0087", is_contract: 0 }],
    dex: [{ liquidity: "110000" }, { liquidity: "83000" }],
  } } });
  if (url.includes("api.llama.fi")) return json({ tvl: [{ date: ts - 86400, totalLiquidityUSD: 24_000_000 }, { date: ts, totalLiquidityUSD: 24_770_000 }] });
  if (url.includes("publicnode")) {
    const { method, params } = JSON.parse(init.body);
    if (method === "eth_blockNumber") return json({ result: `0x${(LATEST + 3).toString(16)}` });
    if (method === "eth_getLogs") {
      getLogsCalls += 1;
      const from = parseInt(params[0].fromBlock, 16), to = parseInt(params[0].toBlock, 16);
      assert.ok(to - from < 5_000, "chunks stay under the node's range limit");
      return json({ result: LOGS.filter(l => parseInt(l.blockNumber, 16) >= from && parseInt(l.blockNumber, 16) <= to) });
    }
    if (method === "eth_getTransactionCount") return json({ result: params[0] === HOT ? "0x280e05" : "0x5" });
    if (method === "eth_getCode") return json({ result: "0x" });
    if (method === "eth_call") {
      const address = `0x${params[0].data.slice(-40)}`;
      return json({ result: wei(address === VEST ? vestingBalance : address === PROJECT ? 508_142_280 : address === "0xcd3e5e5ca176af4958ee33e346cc5ee93eca73d7" ? 1_202_354_766 : 87_509_971) });
    }
  }
  return Promise.resolve(new Response("not found", { status: 404 }));
}

const store = openWatchCoinStore(":memory:");
const queued = [];
const pushSink = events => queued.push(...events);
const first = await runWatchCoinCycle({ env: {}, nowMs: now, store, fetchImpl: fakeFetch, pushSink });
assert.deepEqual(first.errors, []);
assert.equal(first.market && first.bithumb && first.holders && first.tvl, true);
assert.equal(first.chain.fromBlock, LATEST - 200_000 + 1);
assert.equal(first.chain.toBlock, LATEST);
assert.equal(getLogsCalls, 40);
assert.equal(first.chain.transfers, 5);
const stored = store.listTransfers("BTW", 0, 0);
const byTx = Object.fromEntries(stored.map(t => [parseInt(t.block, 10), t]));
assert.equal(byTx[990_000].kind, "deposit_via", "the sweep re-labels the earlier transfer");
assert.equal(byTx[990_000].viaExchange, "未命名交易所热钱包");
assert.equal(byTx[998_000].kind, "project_deposit");
assert.equal(byTx[997_000], undefined, "small transfers only feed the hourly totals");
assert.equal(store.listEvents("BTW", 0).filter(e => e.kind === "project_deposit").length, 1);
const bithumb = store.readSnapshot("BTW", "bithumb").value;
assert.ok(Math.abs(bithumb.premiumPct - 100 * (4140 / 1380 / 3 - 1)) < 1e-9);
assert.equal(store.listPoints("BTW", 0).length, 1);
// Pushes: the project deposit and the holder deposit are fresh (< 1 h); the swept deposit happened 83 min ago.
assert.deepEqual(queued.map(e => e.title), ["BTW：项目方往交易所转币", "BTW：前十大户充值交易所"]);
assert.equal(queued[0].priority, 1);
assert.equal(queued[0].stage, "watch_coin");
assert.equal(queued[0].target, "/watch");
assert.match(queued[0].body, /项目方 · 解锁接收 → Gate：100 万 枚 \$300 万/);
assert.match(queued[1].body, /前十大户 #2 → Gate/);
assert.equal(first.pushed, 2);

// Next cycle: nothing new on chain, but the vesting contract released a tranche.
vestingBalance -= 101_628_456;
const second = await runWatchCoinCycle({ env: {}, nowMs: now + 300_000, store, fetchImpl: fakeFetch, pushSink });
assert.equal(second.chain, null, "cursor already at the head");
const release = store.listEvents("BTW", 0).find(e => e.kind === "vesting_release");
assert.equal(Math.round(release.detail.amount), 101_628_456);
assert.equal(queued.at(-1).title, "BTW：锁仓份额跨链转入 BSC");
assert.equal(second.pushed, 1, "nothing on chain repeats a push");
assert.deepEqual(second.errors, []);
assert.equal(second.lockups, 4);
assert.ok(second.reserves > 0);

// A one-token bridge test moves the adapter balance too, but is not a release.
vestingBalance -= 1;
const bridgeTest = await runWatchCoinCycle({ env: {}, nowMs: now + 360_000, store, fetchImpl: fakeFetch, pushSink });
assert.equal(bridgeTest.pushed, 0, "bridge tests do not push");

// Ethereum lockups: a claim, an admin withdrawal that bypasses the claim, and a changed start time all push.
const community = ETH_LOCKUPS["0x8549f3c2def32734c27c57f16dc188f8c935bf99"];
community.balance -= 240_660_164; community.withdrawn += 240_660_164; community.available = 0;
const ecosystem = ETH_LOCKUPS["0x0f614ec11588e9cb53ad3c45de5dd71adc8f6fde"];
ecosystem.balance -= 50_000_000;  // emergencyWithdraw: withdrawnAmount unchanged
lockupStart -= 30 * 86_400;
const claimed = await runWatchCoinCycle({ env: {}, nowMs: now + 420_000, store, fetchImpl: fakeFetch, pushSink });
assert.deepEqual(claimed.errors, []);
const claimPush = queued.find(e => e.title.startsWith("BTW：以太坊锁仓被领取"));
assert.match(claimPush.title, /×2/);
assert.match(claimPush.body, /社区锁仓被领取 2\.41 亿 枚/);
assert.match(claimPush.body, /生态锁仓被管理员提走（非正常领取） 5000 万 枚/);
assert.equal(claimPush.priority, 1);
assert.ok(queued.some(e => e.title.startsWith("BTW：锁仓合约参数被修改")));

// Listings: the first check is the baseline; a market that appears later pushes once.
upbitMarkets = [...upbitMarkets, { market: "KRW-BTW" }];
binanceSpot = "PRE_TRADING";
const listed = await runWatchCoinCycle({ env: {}, nowMs: now + 420_000 + 16 * 60_000, store, fetchImpl: fakeFetch, pushSink });
assert.equal(listed.listings, true);
const listingPush = queued.find(e => e.title.startsWith("BTW：新交易所上线"));
assert.match(listingPush.body, /Upbit 出现 KRW-BTW/);
assert.match(listingPush.body, /Binance 现货 出现 BTWUSDT（PRE_TRADING）/);

// A long outage beyond the node's log retention records a gap instead of reading empty ranges.
store.commitBlocks("BTW", { toBlock: LATEST - 400_000, nowMs: now, large: [], flows: [] });
const third = await runWatchCoinCycle({ env: {}, nowMs: now + 600_000, store, fetchImpl: fakeFetch, pushSink });
assert.equal(third.chain.gap, true);
assert.equal(store.listGaps("BTW", 0).length, 1);

// A failed source keeps the last good snapshot and records the error.
const failing = (url, init) => (url.includes("bithumb") ? Promise.resolve(new Response("", { status: 503 })) : fakeFetch(url, init));
const fourth = await runWatchCoinCycle({ env: {}, nowMs: now + 900_000, store, fetchImpl: failing, pushSink });
assert.match(fourth.errors.join(";"), /bithumb/);
const kept = store.readSnapshot("BTW", "bithumb");
assert.ok(kept.value && kept.error, "last good value kept, error recorded");
store.close();

// Exchange reserves and the short-risk signals, against a day of stored history.
{
  const riskStore = openWatchCoinStore(":memory:");
  const T = now + 3 * 86_400_000;
  // A day ago Gate held 10M; the fake node now answers 87.5M. A wallet only in today's read does not count.
  riskStore.writeReserves("BTW", T - 24 * 3_600_000 - 60_000, { [GATE]: 10_000_000 });
  // Four hours ago: 10M contracts at $3 and a -4% premium an hour ago; now 19.7M contracts at $3, funding -0.2%.
  const point = (atMs, extra) => ({ atMs, price: 3, oiUsd: 30_000_000, funding: 0.0001, globalLongShort: 1, topLongShort: 1, takerBuySell: 1, premiumPct: 0, vestingBalance: null, ...extra });
  riskStore.writePoint("BTW", point(T - 4 * 3_600_000 - 60_000, {}));
  riskStore.writePoint("BTW", point(T - 3_600_000 - 60_000, { premiumPct: -4 }));
  const negative = (url, init) => (url.includes("premiumIndex")
    ? Promise.resolve(new Response(JSON.stringify({ markPrice: "3", lastFundingRate: "-0.002", nextFundingTime: T + 1000 }), { status: 200 }))
    : fakeFetch(url, init));
  const risks = [];
  const cycle = await runWatchCoinCycle({ env: {}, nowMs: T, store: riskStore, fetchImpl: negative, pushSink: e => risks.push(...e) });
  assert.deepEqual(cycle.errors, []);
  const titles = risks.map(e => e.title);
  const reserve = risks.find(e => e.title === "BTW：交易所储备快速增加");
  assert.match(reserve.body, /24 小时增加 7751 万 枚（\+775\.1%）/);
  assert.match(reserve.body, /Gate \+7751 万/);
  assert.ok(titles.includes("BTW：OI 急升价格不跌（逼空风险）"));
  assert.match(risks.find(e => e.title.startsWith("BTW：OI")).body, /4 小时内合约持仓（张数）\+97%，价格 \+0\.0%/);
  assert.ok(titles.includes("BTW：韩元溢价拉升"), "a 4-point jump within an hour");
  assert.match(risks.find(e => e.title === "BTW：资金费率转负（空头付费）").body, /-0\.200%/);
  const again = await runWatchCoinCycle({ env: {}, nowMs: T + 300_000, store: riskStore, fetchImpl: negative, pushSink: e => risks.push(...e) });
  assert.equal(again.pushed, 0, "each signal pushes once per window");
  riskStore.close();
}

// Unlock reminder: once, inside the 24 h window.
const reminderStore = openWatchCoinStore(":memory:");
const reminders = [];
const beforeUnlock = Date.parse("2027-01-01T12:00:00Z");
await runWatchCoinCycle({ env: {}, nowMs: beforeUnlock, store: reminderStore, fetchImpl: fakeFetch, pushSink: e => reminders.push(...e) });
await runWatchCoinCycle({ env: {}, nowMs: beforeUnlock + 300_000, store: reminderStore, fetchImpl: fakeFetch, pushSink: e => reminders.push(...e) });
const unlockPushes = reminders.filter(e => e.title.includes("解锁临近"));
assert.equal(unlockPushes.length, 1);
assert.match(unlockPushes[0].body, /01\/02 16:00（北京时间）解锁 1\.02 亿 枚/);
reminderStore.close();

// Grouping and freshness of the push builder.
const at = now - 10 * 60_000;
const grouped = buildWatchPushes(coin, [
  ...[1, 2, 3, 4].map(i => ({ atMs: at + i, kind: "big_deposit", key: `t${i}`, detail: { fromLabel: "a", toLabel: "Gate", amount: 400_000, usd: 1_200_000 } })),
  { atMs: now - 2 * 3_600_000, kind: "project_out", key: "old", detail: { amount: 1, usd: 1 } },
  { atMs: at, kind: "dex_buy", key: "x", detail: {} },
], now);
assert.equal(grouped.length, 1, "stale and non-push kinds are dropped");
assert.equal(grouped[0].title, "BTW：大额充值交易所 ×4（合计 $480 万）");
assert.match(grouped[0].body, /另有 1 笔/);
assert.equal(pushEnabled({}), true);
assert.equal(pushEnabled({ WATCH_COIN_PUSH: "false" }), false);

// Web Push accepts the stage only until it expires.
const signalsSource = readFileSync(new URL("./market-signals.ts", import.meta.url), "utf8");
assert.match(signalsSource, /event\.stage === "watch_coin"\) return Date\.parse\(event\.expiresAt\) > nowMs/);

// --- Archive node: full history back to deployment, newest first, without double counting.
assert.deepEqual(archiveRpc({ WATCH_COIN_BSC_RPC: " https://a.test/k1, https://b.test/k2\nhttp://plain.test ,," }), ["https://a.test/k1", "https://b.test/k2"]);
assert.deepEqual(archiveRpc({}), []);
// A busy batch (June 2026 had 100k+ transfers per 50k blocks) must not overflow the stack.
assert.equal(earliestAt(Array.from({ length: 300_000 }, (_, i) => ({ atMs: 1e12 - i }))), 1e12 - 299_999);
assert.equal(earliestAt([]), null);
// slot0 of the real BTW/USDT pool: sqrtPriceX96 → USD per BTW.
const slot0 = price => `0x${BigInt(Math.round(Math.sqrt(price) * 2 ** 96)).toString(16).padStart(64, "0")}${"0".repeat(64 * 6)}`;
assert.ok(Math.abs(poolPrice(slot0(2.361), coin.pricePool) - 2.361) < 1e-9);
assert.ok(Math.abs(poolPrice(slot0(4), { ...coin.pricePool, baseIsToken0: false }) - 0.25) < 1e-9, "base as token1 inverts");
assert.equal(poolPrice("0x", coin.pricePool), null, "before the pool existed");
assert.equal(poolPrice(`0x${"0".repeat(64)}`, coin.pricePool), null);
{
  const DEPOSIT2 = "0x3333333333333333333333333333333333333333";
  const ARCHIVE_LOGS = [
    ...LOGS,
    log(760_000, 0, DEPOSIT2, GATE, 1_000_000),  // the sweep, met first when going newest first ...
    log(720_000, 0, USER, DEPOSIT2, 1_000_000),  // ... then the transfer into the deposit address, 11 h earlier
    log(705_000, 0, USER, GATE, 400_000),        // an old direct deposit, priced at that day's close
    log(699_999, 0, USER, GATE, 1),              // before deployment: never read
    log(710_000, 0, PROJECT, GATE, 2_000_000),   // an old project deposit: outside a short window, found by the key scan
    log(701_000, 0, PROJECT, USER, 5_000_000),   // before the pool existed: no price, kept by size
    log(711_000, 0, PROJECT, "0x7d455713a6e14967fa145c7f5204122aebfd9999", 0),  // address-poisoning dust: dropped
  ];
  const archiveCalls = [];
  const poolCalls = [];
  const publicOld = [];
  const archiveFetch = (url, init) => {
    const json = body => Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
    if (url.startsWith("https://archive.test/")) {
      const { method, params } = JSON.parse(init.body);
      if (method === "eth_getLogs") {
        const from = parseInt(params[0].fromBlock, 16), to = parseInt(params[0].toBlock, 16);
        archiveCalls.push([from, to, Boolean(params[0].topics[1] || params[0].topics[2])]);
        // A node cap: wide ranges come back as an error and must be split, not dropped.
        const [, fromTopic, toTopic] = params[0].topics;
        const filtered = Boolean(fromTopic || toTopic);
        // A node cap: wide unfiltered ranges come back as an error and must be split, not dropped.
        if (!filtered && to - from + 1 > 20_000) return json({ error: { message: "query exceeds max results 10000, retry with the range" } });
        return json({ result: ARCHIVE_LOGS.filter(l => {
          const block = parseInt(l.blockNumber, 16);
          return block >= from && block <= to && (!fromTopic || l.topics[1] === fromTopic) && (!toTopic || l.topics[2] === toTopic);
        }) });
      }
      if (method === "eth_getBlockByNumber") {
        // One block per second up to LATEST at `now`.
        return json({ result: { timestamp: `0x${(ts - (LATEST - parseInt(params[0], 16))).toString(16)}` } });
      }
      if (method === "eth_call" && params[0].to === coin.pricePool.address) {
        // The pool's price at that block: $0.5 before block 800k, $2 after; it did not exist before 702k.
        const block = parseInt(params[1], 16);
        poolCalls.push(block);
        return json({ result: block < 702_000 ? "0x" : slot0(block < 800_000 ? 0.5 : 2) });
      }
      return fakeFetch(url.replace("archive.test", "publicnode"), init);
    }
    if (url.includes("publicnode")) {
      const { method, params } = JSON.parse(init.body);
      if (method === "eth_getLogs") {
        const from = parseInt(params[0].fromBlock, 16);
        if (from <= LATEST - 200_000) publicOld.push(from);
        return json({ error: { message: "exceed maximum block range: 5000" } });
      }
    }
    return fakeFetch(url, init);
  };
  const deployBlock = coin.chain.deployBlock;
  coin.chain.deployBlock = 700_000;
  const dir = mkdtempSync(join(tmpdir(), "watch-archive-"));
  const env = { WATCH_COIN_BSC_RPC: "https://archive.test/0123456789abcdef0123456789abcdef", WATCH_COIN_DB: join(dir, "wc.sqlite") };
  const archiveStore = openWatchCoinStore(env.WATCH_COIN_DB);
  const pushes = [];
  try {
    const cycle = await runWatchCoinCycle({ env, nowMs: now, store: archiveStore, fetchImpl: archiveFetch, pushSink: e => pushes.push(...e) });
    assert.deepEqual(cycle.errors, []);
    assert.equal(cycle.history.fromBlock, 700_000);
    assert.equal(cycle.history.done, true);
    assert.ok(poolCalls.length > 0 && poolCalls.every(block => block % 50_000 === 0 || block === LATEST), "one pool price per batch, at its last block");
    assert.ok(archiveCalls.filter(([, , filtered]) => !filtered).every(([from, to]) => to - from + 1 <= 50_000 && from >= 700_000), "batches stay within 50k blocks and above deployment");
    assert.ok(archiveCalls.some(([from, to]) => to - from + 1 > 20_000), "wide batches are tried first");
    assert.deepEqual(publicOld, [], "old ranges never go to the free node, which answers them with nothing");
    // The live range was read twice (live, then the backfill from where live began) yet counts once.
    const flowsTotal = archiveStore.listFlows("BTW", 0).reduce((sum, f) => sum + f.transfers, 0);
    assert.equal(flowsTotal, ARCHIVE_LOGS.length - 1);
    const old = archiveStore.listTransfers("BTW", 0, 0).filter(t => t.block < 800_000);
    const byBlock = Object.fromEntries(old.map(t => [t.block, t]));
    assert.equal(byBlock[705_000].kind, "deposit");
    assert.ok(Math.abs(byBlock[705_000].usd - 400_000 * 0.5) < 0.01, "priced at the pool's price back then, not today's $3");
    assert.equal(byBlock[720_000].kind, "deposit_via", "the later sweep (already stored) marks the earlier transfer");
    assert.equal(byBlock[720_000].viaExchange, "Gate");
    assert.ok(archiveStore.listEvents("BTW", 0).some(e => e.key.startsWith(byBlock[720_000].txHash)), "old events are recorded for the page");
    assert.ok(pushes.every(e => !e.body.includes("Gate：100 万") || e.title.includes("项目方")), "old events never push");
    const again = await runWatchCoinCycle({ env, nowMs: now + 20 * 60_000, store: archiveStore, fetchImpl: archiveFetch, pushSink: e => pushes.push(...e) });
    assert.equal(again.history, null, "a finished backfill does not run again");
    const view = getWatchCoinData(env, now + 20 * 60_000);
    assert.equal(view.history.status, "done");
    assert.deepEqual(view.coins, [{ symbol: "BTW", name: coin.name }], "the switcher lists the watched coins");
    assert.equal(getWatchCoinData(env, now + 20 * 60_000, "nope").coin.symbol, "BTW", "an unwatched symbol falls back");
    // 2026-12-09: today's change belongs to its SGT day; a snapshot from the previous day shows "—" after midnight.
    {
      const at = now + 20 * 60_000;
      const today = Math.floor((at + 8 * 3_600_000) / 86_400_000) * 86_400_000 - 8 * 3_600_000;
      const base = archiveStore.readSnapshot("BTW", "market").value;
      archiveStore.writeSnapshot("BTW", "market", { ...base, changeDayPct: 5, changeDayStartMs: today }, at);
      assert.equal(getWatchCoinData(env, at).market.value.changeDayPct, 5);
      archiveStore.writeSnapshot("BTW", "market", { ...base, changeDayPct: 5, changeDayStartMs: today - 86_400_000 }, at);
      assert.equal(getWatchCoinData(env, at).market.value.changeDayPct, null, "yesterday's change is not shown today");
    }
    // Lockups on the page: claimed + claimable matches the schedule (the admin withdrawal above leaves both unchanged).
    assert.equal(view.lockups.value.length, 4);
    assert.equal(view.unlocks.check.status, "match");
    assert.ok(Math.abs(view.lockups.claimable - 165_853_660) < 1, "community was claimed above; ecosystem still claimable");
    assert.equal(view.position, null, "no holdings snapshot in the test directory");
    assert.ok(view.reserves.total > 0);
    assert.equal(view.history.progressPct, 100);
    assert.equal(view.daily.reduce((sum, d) => sum + d.exIn, 0) > 0, true);
    assert.equal(view.topDeposits[0].kind, "project_deposit", "largest first");
    assert.ok(view.topDeposits.some(t => t.kind === "deposit_via"), "deposit addresses included");
    assert.equal(view.history.days, 90);

    // A 3-day window (~259k fake blocks): older ordinary transfers are skipped, the key scan still finds the project's.
    coin.historyDays = 3;
    const shortEnv = { ...env, WATCH_COIN_DB: join(dir, "short.sqlite") };
    const shortStore = openWatchCoinStore(shortEnv.WATCH_COIN_DB);
    try {
      archiveCalls.length = 0;
      const short = await runWatchCoinCycle({ env: shortEnv, nowMs: now, store: shortStore, fetchImpl: archiveFetch, pushSink: () => {} });
      assert.deepEqual(short.errors, []);
      const floor = shortStore.readHistory("BTW").floorBlock;
      assert.ok(Math.abs(floor - (LATEST - 3 * 86_400)) <= 1, `floor at the block 3 days back, got ${floor}`);
      assert.equal(short.history.done, true);
      assert.ok(archiveCalls.filter(([, , filtered]) => !filtered).every(([from]) => from >= floor - 1), "no unfiltered reads below the window");
      const stored = Object.fromEntries(shortStore.listTransfers("BTW", 0, 0).map(t => [t.block, t]));
      assert.equal(stored[705_000], undefined, "old ordinary deposits are outside the window");
      assert.equal(stored[710_000].kind, "project_deposit", "the key scan reaches back to deployment");
      assert.ok(Math.abs(stored[710_000].usd - 2_000_000 * 0.5) < 0.01, "priced at its own block");
      const inWindow = ARCHIVE_LOGS.filter(l => parseInt(l.blockNumber, 16) >= floor).length;
      assert.equal(shortStore.listFlows("BTW", 0).reduce((sum, f) => sum + f.transfers, 0), inWindow, "the key scan never adds to the flows");
      assert.equal(short.keyHistory, 2, "dust dropped; the unpriced 5M kept");
      assert.equal(stored[701_000].usd, null);
      assert.equal(stored[711_000], undefined);
      const shortView = getWatchCoinData(shortEnv, now + 1000);
      assert.ok(shortView.projectMoves.some(t => t.amount === 5_000_000 && t.usd === null), "unpriced large project moves are listed");
      const rerun = await runWatchCoinCycle({ env: shortEnv, nowMs: now + 300_000, store: shortStore, fetchImpl: archiveFetch, pushSink: () => {} });
      assert.equal(rerun.keyHistory, null, "the key scan runs once");

      // Raising the window resumes below the old floor instead of starting over.
      coin.historyDays = 90;
      const longer = await runWatchCoinCycle({ env: shortEnv, nowMs: now + 600_000, store: shortStore, fetchImpl: archiveFetch, pushSink: () => {} });
      assert.equal(longer.history.toBlock, floor - 1);
      assert.equal(longer.history.done, true);
      assert.equal(shortStore.readHistory("BTW").floorBlock, 700_000);
      assert.equal(shortStore.listTransfers("BTW", 0, 0).find(t => t.block === 705_000).kind, "deposit");
    } finally {
      shortStore.close();
    }
  } finally {
    archiveStore.close();
    coin.chain.deployBlock = deployBlock;
    coin.historyDays = 90;
  }
}

// --- Wiring: page, API, nav, worker loop.
const read = path => readFileSync(new URL(path, import.meta.url), "utf8");
assert.match(read("../app/watch/page.tsx"), /activeNav="watch"/);
assert.match(read("../app/api/watch-coin/route.ts"), /no-store/);
assert.match(read("../components/app-shell.tsx"), /key: "watch", label: "重点币", href: "\/watch"/);
const worker = read("../../scripts/market-opportunity-worker.mjs");
assert.match(worker, /runWatchCoinCycles\(\)/);
assert.match(worker, /await watchCoinTask/);
const page = read("../components/watch-coin-page.tsx");
for (const label of ["交易所资金流 · 近", "窗口内最大的充值", "尽调", "解锁", "筹码与估值", "交易所链上资金流", "链上大额转账", "前十持仓", "合约安全", "韩元溢价"]) assert.match(page, new RegExp(label));
assert.match(page, /\/api\/watch-coin/);
assert.doesNotMatch(read("./watch-coin-view.ts"), /fetch\(/, "the web process never calls outside APIs");

console.log("ok - watch coin: unlocks, flows, worker cycle and page wiring");

// PIEVERSE: the unreleased supply sits in plain Safes on Ethereum. Only balances are read, an outflow pushes,
// and circulating supply is total minus what the Safes hold.
{
  const pie = WATCH_COINS.PIEVERSE;
  assert.equal(getWatchCoin({ WATCH_COINS: "BTW,PIEVERSE" }, "pieverse").symbol, "PIEVERSE");
  const schedule = summarizeUnlocks(pie, Date.parse("2026-12-08T00:00:00Z"));
  assert.equal(schedule.next.atMs, Date.parse("2026-12-14T08:00:00Z"));
  assert.equal(schedule.next.amount, 36_190_000);
  assert.ok(Math.abs(schedule.upcoming.reduce((s, e) => s + e.amount, 0) - 632_400_000) < 1, "the estimate releases exactly what is not yet unlocked");
  assert.equal(new Date(schedule.upcoming.at(-1).atMs).toISOString().slice(0, 7), "2028-05");
  assert.equal(pie.ethereum.lockups.length, 8);
  assert.ok(pie.ethereum.lockups.every(l => l.kind === "safe" && l.tranche === null));

  const safeBalances = Object.fromEntries(pie.ethereum.lockups.map(l => [l.address, 100_000_000]));
  const pieFetch = (url, init) => {
    const json = body => Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
    if (url.includes("ethereum-rpc")) {
      const { params } = JSON.parse(init.body);
      const { to, data } = params[0];
      assert.equal(to, pie.ethereum.token, "Safes: only balanceOf on the token, no lockup calls");
      return json({ result: wei(safeBalances[`0x${data.slice(-40)}`]) });
    }
    if (url.includes("bithumb.com/public/ticker/PIEVERSE_KRW")) return json({ status: "0000", data: { closing_price: "5550", prev_closing_price: "5485", acc_trade_value_24H: "8000000000" } });
    if (url.includes("gopluslabs")) return json({ code: 1, result: { [pie.contract]: { holder_count: "348580", holders: [], dex: [] } } });
    return fakeFetch(url, init);
  };
  const pieStore = openWatchCoinStore(":memory:");
  const piePushes = [];
  const run = at => runWatchCoinCycle({ env: { WATCH_COINS: "BTW,PIEVERSE" }, coin: "PIEVERSE", nowMs: at, store: pieStore, fetchImpl: pieFetch, pushSink: e => piePushes.push(...e) });
  const one = await run(now);
  assert.deepEqual(one.errors, []);
  assert.equal(one.lockups, 8);
  assert.equal(pieStore.listTransfers("BTW", 0, 0).length, 0, "coins never share rows");
  safeBalances[pie.ethereum.lockups[1].address] -= 5_000_000;
  safeBalances[pie.ethereum.lockups[2].address] -= 49_000; // below the 50k push threshold
  safeBalances[pie.ethereum.lockups[3].address] -= 50_000; // at the threshold
  await run(now + 300_000);
  const outs = pieStore.listEvents("PIEVERSE", 0).filter(e => e.kind === "vault_out");
  assert.deepEqual(outs.map(e => e.detail.amount).sort((a, b) => a - b), [50_000, 5_000_000]);
  const vaultPush = piePushes.find(p => p.title.startsWith("PIEVERSE：项目 Safe 转出 ×2"));
  assert.ok(vaultPush);
  assert.match(vaultPush.body, /项目 Safe B（初始 1\.5 亿）转出 500 万 枚 \$1500 万，还剩 9500 万/);
  assert.match(vaultPush.body, /项目 Safe D（初始 1 亿）转出 5\.0 万 枚/);
  assert.ok(!pieStore.listEvents("PIEVERSE", 0).some(e => e.kind === "lockup_claim" || e.kind === "lockup_changed"));
  const pieView = getWatchCoinData({ ...process.env, WATCH_COINS: "BTW,PIEVERSE", WATCH_COIN_DB: ":memory:" }, now + 300_000, "PIEVERSE");
  assert.equal(pieView.coin.symbol, "PIEVERSE");
  assert.deepEqual(pieView.coins.map(c => c.symbol), ["BTW", "PIEVERSE"]);
}

// 2026-12-09 (PM #34 round 2): today's change uses Binance's quote time (closeTime) to pick the SGT day.
{
  const midnight = Date.parse("2026-12-09T16:00:00Z");
  const marketFetch = closeTime => async url => {
    const u = String(url);
    const body = u.includes("ticker/24hr") ? { lastPrice: "110", priceChangePercent: "-1", ...(closeTime ? { closeTime } : {}) }
      : u.includes("klines") ? [[midnight - 3_600_000, "90", "1", "1", "1", "1"], [midnight, "100", "1", "1", "1", "1"]]
      : u.includes("premiumIndex") ? { markPrice: "110" } : [];
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  };
  const coin = getWatchCoin("BTW");
  const after = await refreshMarket(coin, marketFetch(midnight + 5_000));
  assert.equal(after.changeDayStartMs, midnight);
  assert.equal(after.changeDayPct.toFixed(6), "10.000000", "110 / 00:00 SGT open 100");
  const before = await refreshMarket(coin, marketFetch(midnight - 1_000));
  assert.equal(before.changeDayStartMs, midnight - 86_400_000, "a 23:59:59 SGT quote belongs to yesterday");
  assert.equal(before.changeDayPct, null, "yesterday's 00:00 candle is not in this window → —, never today's open");
  const unknown = await refreshMarket(coin, marketFetch(null));
  assert.equal(unknown.changeDayPct, null, "no exchange time → —");
  console.log("ok - watch coin today change by exchange quote time");
}

