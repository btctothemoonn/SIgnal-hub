// 山寨异动一期收窄版复审 (c2f7295, item 56 e806) regression tests. Each block is one of 小三's repros, ported from the
// review package (fixture.mjs / edges.mjs / worker-cases.mjs / upgrade.mjs / amounts.mjs) with the same addresses and
// amounts. Price is 1 USD per token: card threshold $100k, push threshold $1M.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { buildProbeCase, shouldPush } from "./altcoin-probe-case.ts";
import { createLabelLookup } from "./altcoin-probe-labels.ts";
import { traceTransfers } from "./altcoin-probe-trace.ts";
import { PROBE_ATTRIBUTION_VERSION } from "./altcoin-probe-types.ts";
import {
  aiRewrite, betterProbeCard, buildProbePush, openProbeStore, readProbeSnapshot, runAltcoinProbeCycle,
} from "./altcoin-probe-worker.ts";
import { openMarketSignalsStore } from "./market-signals.ts";

const chain = "ethereum";
const baseMs = Date.UTC(2026, 11, 12);
const { rows } = JSON.parse(readFileSync(new URL("./altcoin-probe-exchange-labels.json", import.meta.url), "utf8"));
const hots = (exchange, inferred) =>
  rows.filter(r => r[0] === chain && r[2] === exchange && r[4] === "exchange_hot" && r[5].endsWith(":eoa") === inferred).map(r => r[1]);
const [real, real2] = hots("OKX", false); // OKX hot wallets labelled on Ethereum
const [infer] = hots("OKX", true); // OKX hot wallet known only by cross-chain inference
const [iby] = hots("Bybit", true);
const hot = "0xf89d7b9c864f589bbf53a82105107622b35eaa40"; // Bybit: Hot Wallet (Etherscan)
const dep = "0x5cbd15d48ac85035f57736dffd3f279f923d267d"; // ByBit Deposit (Etherscan)
const ws = "0x7e65bb7ae3e7bf4fc08fbf9ecf06816cb1882320"; // 2/3 WalletSimple multisig
const binance = "0x690c3eebf6ee237f00fc96f9766282f096c191cc"; // Binance 151
const addr = (i) => "0x" + i.toString(16).padStart(40, "0");
const hash = (i) => "0x" + BigInt(i).toString(16).padStart(64, "0");
const hex = (i) => "0x" + i.toString(16);
const u = addr(100), v = addr(101), token = addr(5500);
const tr = (from, to, i, amount) => ({
  chain, from, to, amount, tx: hash(100000 + i), blockNumber: 100000 + i, blockHash: hash(100000 + i), transactionIndex: 7,
  logIndex: i, rawAmount: String(BigInt(amount) * 10n ** 18n), decimals: 18, atMs: baseMs + i * 12000,
});
const input = (trace) => ({
  trace, chain, contract: token, symbol: "DEMO", trigger: "exit", nowMs: baseMs + 3600_000, openedAtMs: baseMs, price: 1,
  change24hPct: 0, totalSupply: 1e9, closes: [],
  positioning: { oiChange24hPct: null, retailLongShort: null, retailLongShortBefore: null, topLongShort: null }, hlPosition: null,
});
const sum = (xs) => xs.reduce((s, x) => s + x.amount, 0);

const labelDb = new DatabaseSync(":memory:");
const lookup = createLabelLookup(labelDb);
test.after(() => labelDb.close());

/** traced external + confirmed internal + pending, against what actually landed on exchange hot wallets. */
function examine(list) {
  const trace = traceTransfers(chain, list, lookup);
  const card = buildProbeCase(input(trace));
  const incoming = sum(list.filter(t => lookup(chain, t.to)?.role === "exchange_hot"));
  const external = sum(trace.flows);
  const confirmed = trace.internalSweeps.reduce((s, f) => s + (f.fromStatus === "已标注" ? f.amount - f.attributed : 0), 0);
  const pending = sum(trace.pending);
  return { trace, card, incoming, external, confirmed, pending, push: !!card && shouldPush(card) };
}

/** The full worker cycle against a mock node, a fresh probe store and a local signals outbox (reviewer harness). */
async function cycle(txs) {
  const dir = mkdtempSync(join(tmpdir(), "probe-round3-"));
  const store = openProbeStore(join(dir, "probe.sqlite"));
  const env = { MARKET_SIGNALS_DB: join(dir, "signals.sqlite"), ALTCOIN_PROBE_PUSH: "1" };
  const previousLabelDb = process.env.PROBE_LABEL_DB;
  process.env.PROBE_LABEL_DB = ":memory:";
  const header = (b) => ({ number: hex(b), timestamp: hex(baseMs / 1000 + 12 * (b - 100000)), hash: hash(b) });
  const topic = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
  const fetchImpl = async (url, request = {}) => {
    if (url.includes("/ticker/24hr") || url.includes("/futures/data/")) return Response.json([]);
    if (url.includes("/klines")) return Response.json([[baseMs, "0", "0", "0", "1"]]);
    if (url.includes("hyperliquid")) return Response.json({});
    const p = JSON.parse(request.body);
    if (Array.isArray(p)) return Response.json(p.map(b => ({ id: b.id, result: header(Number(b.params[0])) })));
    const ok = (result) => Response.json({ id: p.id, result });
    if (p.method === "eth_blockNumber") return ok(hex(100300));
    if (p.method === "eth_getBlockByNumber") return ok(header(Number(p.params[0])));
    if (p.method === "eth_getTransactionCount") return ok("0x0");
    if (p.method === "eth_getLogs") {
      const f = p.params[0];
      return ok(txs.filter(t => t.blockNumber >= Number(f.fromBlock) && t.blockNumber <= Number(f.toBlock)).map(t => ({
        blockNumber: hex(t.blockNumber), blockHash: t.blockHash, transactionHash: t.tx, transactionIndex: hex(t.transactionIndex),
        logIndex: hex(t.logIndex), data: hash(t.rawAmount), topics: [topic, hash(t.from), hash(t.to)],
      })));
    }
    if (p.method === "eth_call") return ok(p.params[0].data === "0x313ce567" ? hex(18) : p.params[0].data === "0x18160ddd" ? hash(10n ** 27n) : "0x");
    throw new Error("unknown mock " + p.method);
  };
  try {
    store.open({ id: "DEMO-" + baseMs, symbol: "DEMO", perp: "DEMOUSDT", trigger: "exit", openedAtMs: baseMs });
    store.saveContracts("DEMO", [{ chain, address: token }], baseMs);
    const nowMs = baseMs + 3600_000;
    const run = await runAltcoinProbeCycle({ env, fetchImpl, nowMs, store });
    const card = readProbeSnapshot(nowMs, store).cases[0] ?? null;
    const signals = openMarketSignalsStore(env.MARKET_SIGNALS_DB);
    try {
      const events = signals.readAfter(0, 20).map(r => r.event);
      assert.deepEqual(run.errors, []);
      assert.equal(events.length, run.pushed);
      return { card, events };
    } finally { signals.close(); }
  } finally {
    if (previousLabelDb === undefined) delete process.env.PROBE_LABEL_DB;
    else process.env.PROBE_LABEL_DB = previousLabelDb;
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test("fixture addresses resolve to the labels the review used", () => {
  for (const a of [real, real2, infer, iby, hot, dep, ws, binance]) assert.ok(lookup(chain, a), a);
  assert.equal(lookup(chain, infer).source, "inferred");
  assert.equal(lookup(chain, real).source, "label_db");
  assert.equal(lookup(chain, dep).role, "exchange_deposit");
});

// ── 阻断 1: 已核实与待核实分开，通知只写已核实金额 ─────────────────────────────────────────────────────────────────
test("B1: 120万 on-chain OKX + 80万 inferred OKX pushes 120万, the card lists 80万 待核实 apart", async () => {
  const txs = [tr(ws, real, 1, 1_200_000), tr(ws, infer, 2, 800_000)];
  const r = examine(txs);
  assert.deepEqual([r.external, r.confirmed, r.pending, r.incoming], [1_200_000, 0, 800_000, 2_000_000]);
  assert.deepEqual(r.trace.pending.map(p => p.reason), ["跨链推断标签"]);
  assert.equal(r.card.amountTokens, 1_200_000);
  assert.deepEqual(r.card.pending, { amount: 800_000, transfers: 1, reasons: ["跨链推断标签"] });
  assert.match(r.card.detail, /另有待核实 80 万枚/);
  assert.equal(r.push, true);

  const { card, events } = await cycle(txs);
  assert.equal(card.amountTokens, 1_200_000);
  assert.equal(card.pending.amount, 800_000);
  assert.equal(events.length, 1);
  assert.match(events[0].body, /打进 OKX 120 万枚/);
  assert.doesNotMatch(events[0].body, /200 万/);
  assert.match(events[0].body, /另有 80 万枚待核实（跨链推断标签），未计入/);
  assert.equal(events[0].ruleVersion, PROBE_ATTRIBUTION_VERSION);
});

test("B1: 90万 + 80万 inferred and inferred-only 120万 never push; all three buckets add up", async () => {
  const below = examine([tr(ws, real, 1, 900_000), tr(ws, infer, 2, 800_000)]);
  assert.deepEqual([below.external, below.pending, below.card.amountTokens, below.card.pending.amount], [900_000, 800_000, 900_000, 800_000]);
  assert.equal(below.push, false);
  const only = examine([tr(ws, infer, 1, 1_200_000)]);
  assert.deepEqual([only.external, only.pending], [0, 1_200_000]);
  assert.equal(only.card.unverifiedSource, true);
  assert.equal(only.push, false);
  assert.equal((await cycle([tr(ws, infer, 1, 1_200_000)])).events.length, 0);
  // 11 amounts straight into an inferred wallet, from a multisig and from another inferred wallet: each is fully pending.
  for (const amount of [20000, 50000, 80000, 100000, 200000, 800000, 1000000, 1000001, 1200000, 1500000, 2100000])
    for (const from of [ws, infer]) {
      const r = examine([tr(from, from === ws ? infer : iby, 1, amount)]);
      assert.deepEqual([r.external, r.confirmed, r.pending], [0, 0, amount], `${from} ${amount}`);
    }
  // Control (unchanged): a relay that forwards more than it received keeps only the received part as external.
  const relay = examine([tr(ws, v, 1, 1_200_000), tr(v, hot, 2, 2_000_000)]);
  assert.deepEqual([relay.external, relay.pending, relay.card.amountTokens], [1_200_000, 800_000, 1_200_000]);
});

// ── 阻断 2: 按已核实金额选卡，待核实大额不能挤掉达标通知 ─────────────────────────────────────────────────────────────
test("B2: 190万 待核实 (inferred Bybit, or an unrelated unlabelled sender) does not hide the 120万 verified push", async () => {
  for (const txs of [
    [tr(ws, real, 1, 1_200_000), tr(ws, iby, 2, 1_900_000)],
    [tr(ws, real, 1, 1_200_000), tr(u, hot, 2, 1_900_000)],
  ]) {
    const r = examine(txs);
    assert.deepEqual(r.trace.flows.map(f => [f.exchange, f.amount]), [["OKX", 1_200_000]]);
    assert.equal(r.pending, 1_900_000);
    assert.equal(r.card.amountTokens, 1_200_000);
    assert.equal(r.card.path.at(-1).to.includes("OKX"), true, "the card path is the selected group's");
    const { events } = await cycle(txs);
    assert.equal(events.length, 1);
    assert.match(events[0].body, /打进 OKX 120 万枚/);
    assert.match(events[0].body, /另有 190 万枚待核实/);
  }
});

test("B2: across chains a pushable card beats a bigger 待核实-only card", () => {
  const verified = buildProbeCase(input(traceTransfers(chain, [tr(ws, real, 1, 1_200_000)], lookup)));
  const pendingOnly = buildProbeCase(input(traceTransfers(chain, [tr(u, hot, 1, 1_900_000)], lookup)));
  assert.equal(pendingOnly.unverifiedSource, true);
  assert.equal(betterProbeCard(verified, pendingOnly), true);
  assert.equal(betterProbeCard(pendingOnly, verified), false);
});

// ── 阻断 3: 跨所判定要求两端都有本链标签；推断等级保留到显示 ───────────────────────────────────────────────────────
test("B3: inferred OKX → on-chain Bybit hot is 待核实, not silently excluded; on-chain Binance → Bybit stays excluded", () => {
  const crossing = examine([tr(infer, hot, 1, 1_200_000)]);
  assert.deepEqual([crossing.external, crossing.confirmed, crossing.pending], [0, 0, 1_200_000]);
  assert.deepEqual(crossing.trace.pending.map(p => p.reason), ["跨链推断标签"]);
  assert.equal(crossing.card.unverifiedSource, true);
  assert.match(crossing.card.headline, /OKX 钱包（跨链推断）/);
  assert.match(crossing.card.why.join(), /跨链推断标签/);
  assert.equal(crossing.push, false);
  const clearing = examine([tr(binance, hot, 1, 1_200_000)]);
  assert.deepEqual([clearing.external, clearing.pending, clearing.card], [0, 0, null]);
});

test("B3: an on-chain Bybit deposit address sending into OKX is cross-exchange business, with or without upstream", async () => {
  const direct = examine([tr(dep, real, 1, 1_200_000)]);
  assert.deepEqual([direct.external, direct.pending, direct.card], [0, 0, null]);
  const withSource = [tr(ws, dep, 1, 1_200_000), tr(dep, real, 2, 1_200_000)];
  const r = examine(withSource);
  assert.deepEqual(r.trace.flows, []);
  assert.equal(r.push, false);
  assert.equal((await cycle(withSource)).events.length, 0);
  // Control: the same deposit address sweeping into its own exchange stays a confirmed internal sweep.
  const own = examine([tr(dep, hot, 1, 1_500_000)]);
  assert.deepEqual([own.confirmed, own.card.tag], [1_500_000, "交易所内部归集"]);
});

test("B3/#8: a withdrawal from an inferred OKX wallet keeps the cross-chain grade on the card", () => {
  const out = examine([tr(infer, u, 1, 1_200_000)]);
  assert.equal(out.trace.withdrawals[0].inferred, true);
  assert.equal(out.card.tag, "提币新地址");
  assert.match(out.card.headline, /OKX（跨链推断）/);
  assert.match(out.card.path[0].from, /跨链推断/);
  assert.match(out.card.why.join(), /跨链推断/);
  assert.equal(out.push, false);
  const local = examine([tr(real, u, 1, 1_200_000)]);
  assert.equal(local.trace.withdrawals[0].inferred, false);
  assert.doesNotMatch(local.card.headline + local.card.why.join(), /跨链推断/);
});

test("display: hot → hot of the same exchange is titled as hot-wallet transfer, not a deposit sweep", () => {
  const same = examine([tr(real, real2, 1, 1_200_000)]);
  assert.equal(same.card.tag, "交易所内部归集");
  assert.match(same.card.headline, /OKX 热钱包之间互转 120 万枚/);
  assert.match(examine([tr(dep, hot, 1, 1_500_000)]).card.headline, /充值地址归集进热钱包/);
});

// ── 阻断 4: 归因版本升级，旧卡和旧待发事件失效 ─────────────────────────────────────────────────────────────────────
test("B4: attribution version is bumped; a queued v2 probe push fails the send check, a v3 one passes", () => {
  assert.equal(PROBE_ATTRIBUTION_VERSION, "altcoin-probe-v3");
  // The reviewer's old-rule card: unlabelled address straight into Binance 151 (pushed under v2, 待核实 now).
  const now = buildProbeCase(input(traceTransfers(chain, [tr(u, binance, 2, 1_200_000)], lookup)));
  assert.equal(shouldPush(now), false);
  const oldCard = { ...now, unverifiedSource: undefined, pending: undefined, tag: "大户充值", attributionVersion: "altcoin-probe-v2",
    headline: "大户 0x0000 1 分钟内打进 Binance 120 万枚", verdict: "DEMO 大户1 分钟内往 Binance 充了 120 万枚（约 120 万美元），留意卖压" };
  const signals = openMarketSignalsStore(":memory:");
  const store = openProbeStore(":memory:");
  try {
    const sentAt = baseMs + 3600_000;
    const oldEvent = { ...buildProbePush(oldCard, sentAt), ruleVersion: "altcoin-probe-v2" };
    signals.queueWatchCoinPush(oldEvent);
    const queued = signals.readAfter(0, 10)[0].event;
    assert.equal(signals.revalidate(queued, sentAt + 20_000), false, "unexpired v2 event is stopped");
    assert.equal(signals.revalidate(buildProbePush(now, sentAt), sentAt + 20_000), true, "a v3 event inside its window still goes");
    // The old card is no longer read; the case's pushed history (dedupe) is kept.
    store.open({ id: now.id, symbol: "DEMO", perp: "DEMOUSDT", trigger: "exit", openedAtMs: baseMs });
    store.saveCard(now.id, oldCard, ["大户充值"]);
    assert.deepEqual(readProbeSnapshot(sentAt + 20_000, store).cases, []);
    assert.deepEqual(store.openCases(sentAt + 20_000)[0].pushed, ["大户充值"]);
  } finally { signals.close(); store.close(); }
});

// ── 阻断 5: 普通提币筛选恢复基线 ──────────────────────────────────────────────────────────────────────────────────
test("B5: three $40k withdrawals make no card; a withdrawal to a labelled multisig makes no card", async () => {
  const small = [0, 1, 2].map(i => tr(binance, addr(400 + i), 1 + i, 40_000));
  assert.equal(examine(small).card, null);
  assert.equal((await cycle(small)).card, null);
  const toMultisig = examine([tr(binance, ws, 1, 1_200_000)]);
  assert.equal(toMultisig.card, null);
  // Control: one $1.2M withdrawal to an unlabelled address still makes the baseline 提币新地址 card.
  const control = examine([tr(binance, u, 1, 1_200_000)]);
  assert.equal(control.card.tag, "提币新地址");
  assert.equal(control.push, false);
  // Baseline per-transfer floor: half the card threshold.
  const pair = examine([tr(binance, addr(410), 1, 49_999), tr(binance, addr(411), 2, 100_000)]);
  assert.equal(pair.card.amountTokens, 100_000);
});

test("待核实-only cards keep their rule text (no model call)", async () => {
  const card = buildProbeCase(input(traceTransfers(chain, [tr(u, v, 1, 50_000), tr(v, hot, 2, 1_500_000)], lookup)));
  assert.equal(card.unverifiedSource, true);
  assert.equal(card.pending.amount, 1_450_000);
  let calls = 0;
  const out = await aiRewrite(card, { AI_SUMMARY_BASE_URL: "https://example.invalid", AI_SUMMARY_API_KEY: "fixture" }, async () => {
    calls++;
    return Response.json({ choices: [{ message: { content: "{}" } }] });
  });
  assert.equal(calls, 0);
  assert.equal(out, card);
});
