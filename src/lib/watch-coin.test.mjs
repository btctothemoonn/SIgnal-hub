import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { getWatchCoin, WATCH_COINS } from "./watch-coin-config.ts";
import { autoEntity, classifyTransfer, hourlyFlows, makeResolver } from "./watch-coin-flows.ts";
import { openWatchCoinStore } from "./watch-coin-store.ts";
import { summarizeUnlocks, unlockSchedule, vestingCheck } from "./watch-coin-unlocks.ts";
import { downsample } from "./watch-coin-view.ts";
import { buildWatchPushes } from "./watch-coin-push.ts";
import { pushEnabled, runWatchCoinCycle } from "./watch-coin-worker.ts";

const coin = getWatchCoin({});
assert.equal(coin.symbol, "BTW");
assert.equal(getWatchCoin({ WATCH_COIN: "btw" }).symbol, "BTW");
assert.equal(getWatchCoin({ WATCH_COIN: "NOPE" }).symbol, "BTW", "unknown coin falls back to the default");
for (const entry of Object.values(WATCH_COINS)) {
  for (const a of entry.addresses) assert.equal(a.address, a.address.toLowerCase(), `${a.label} address must be lower case`);
  assert.equal(entry.vestingContract, entry.vestingContract.toLowerCase());
  assert.ok(Math.abs(entry.allocations.reduce((s, a) => s + a.pct, 0) - 100) < 0.01, "allocations add up to 100%");
}

// --- Unlock schedule: tranches add up to the 78% locked at TGE, and match the contract balance seen on 2026-12-05.
const schedule = unlockSchedule(coin);
assert.equal(Math.round(schedule.reduce((s, e) => s + e.amount, 0)), 7_800_000_000);
const now = Date.parse("2026-12-05T17:00:00Z");
const summary = summarizeUnlocks(coin, now);
assert.equal(summary.past.length, 5, "Aug–Dec 2026");
assert.equal(summary.releasedByScheduleNow, 5 * 101_628_456);
assert.equal(summary.next.atMs, Date.parse("2027-01-02T08:00:00Z"));
assert.equal(summary.next.amount, 101_628_456);
const march = schedule.find(e => e.atMs === Date.parse("2027-03-02T08:00:00Z"));
assert.deepEqual(march.parts.map(p => p.key), ["community-ecosystem", "team", "backers"], "team and backer cliffs end in March 2027");
assert.equal(vestingCheck(summary.lockedByScheduleNow, 7_291_857_721.43).status, "match");
assert.equal(vestingCheck(summary.lockedByScheduleNow, 7_190_000_000).status, "mismatch");
assert.equal(vestingCheck(summary.lockedByScheduleNow, null).status, "unknown");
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
function fakeFetch(url, init) {
  const json = body => Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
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
assert.equal(queued.at(-1).title, "BTW：解锁已释放");
assert.equal(second.pushed, 1, "nothing on chain repeats a push");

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

// --- Wiring: page, API, nav, worker loop.
const read = path => readFileSync(new URL(path, import.meta.url), "utf8");
assert.match(read("../app/watch/page.tsx"), /activeNav="watch"/);
assert.match(read("../app/api/watch-coin/route.ts"), /no-store/);
assert.match(read("../components/app-shell.tsx"), /key: "watch", label: "重点币", href: "\/watch"/);
const worker = read("../../scripts/market-opportunity-worker.mjs");
assert.match(worker, /runWatchCoinCycle\(\)/);
assert.match(worker, /await watchCoinTask/);
const page = read("../components/watch-coin-page.tsx");
for (const label of ["尽调", "解锁", "筹码与估值", "交易所链上资金流", "链上大额转账", "前十持仓", "合约安全", "韩元溢价"]) assert.match(page, new RegExp(label));
assert.match(page, /\/api\/watch-coin/);
assert.doesNotMatch(read("./watch-coin-view.ts"), /fetch\(/, "the web process never calls outside APIs");

console.log("ok - watch coin: unlocks, flows, worker cycle and page wiring");
